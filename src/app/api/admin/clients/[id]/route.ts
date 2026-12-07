import { NextRequest, NextResponse } from "next/server";
import { supabaseAdmin } from "@/lib/supabase_admin";
import { hashPassword, isAdminRequest, revokeAllClientSessions, verifySession } from "@/lib/auth";
import {
  getTenantSaasLimits,
  invalidateClientStatusCache,
  invalidateTenantLimitsCache,
  logAdminAudit,
  saasLimitsKey,
  saveTenantSaasLimits,
} from "@/lib/saas-limits";
import { invalidateAdminActorCache } from "@/lib/admin-actor";
import { syncClientAiModels, type SyncClientAiModelsResult } from "@/lib/client-model-sync";

export const dynamic = "force-dynamic";

function canonicalFeaturesJson(raw: unknown): string {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return "{}";
  const obj = raw as Record<string, unknown>;
  const sorted: Record<string, boolean> = {};
  for (const key of Object.keys(obj).sort()) {
    sorted[key] = Boolean(obj[key]);
  }
  return JSON.stringify(sorted);
}

/**
 * GET    /api/admin/clients/[id]        → detalhes do cliente
 * PATCH  /api/admin/clients/[id]        → atualiza campos { name?, email?, features?, default_ai_model?, is_active?, organizer_prompt?, notes? }
 *                                        Se `password` vier, reseta a senha (e revoga TODAS as sessões do cliente).
 * DELETE /api/admin/clients/[id]        → apaga cliente (CASCADE leva todos os dados tenant — confirmação na UI)
 */

export async function GET(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  if (!(await isAdminRequest(req))) {
    return NextResponse.json({ ok: false, error: "Apenas admin" }, { status: 403 });
  }
  const { id } = await params;
  if (!supabaseAdmin) return NextResponse.json({ ok: false, error: "DB indisponível" }, { status: 500 });
  const { data, error } = await supabaseAdmin
    .from("clients")
    .select("id, name, email, is_admin, is_active, default_ai_model, features, organizer_prompt, organizer_enabled, notes, created_at, updated_at")
    .eq("id", id)
    .maybeSingle();
  if (error) return NextResponse.json({ ok: false, error: error.message }, { status: 500 });
  if (!data) return NextResponse.json({ ok: false, error: "Cliente não encontrado" }, { status: 404 });
  const limits = await getTenantSaasLimits(data.id, data.is_admin);
  return NextResponse.json({ ok: true, client: { ...data, limits } });
}

export async function PATCH(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  if (!(await isAdminRequest(req))) {
    return NextResponse.json({ ok: false, error: "Apenas admin" }, { status: 403 });
  }
  const { id } = await params;
  if (!supabaseAdmin) return NextResponse.json({ ok: false, error: "DB indisponível" }, { status: 500 });
  const body = await req.json().catch(() => ({}));
  const { data: prevClient } = await supabaseAdmin
    .from("clients")
    .select("id, is_admin, is_active, features")
    .eq("id", id)
    .maybeSingle();
  const prevLimits = await getTenantSaasLimits(id, Boolean(prevClient?.is_admin));

  const patch: Record<string, any> = { updated_at: new Date().toISOString() };

  // Campos editáveis. Strings vazias viram null em campos opcionais pra UI poder limpar.
  if (typeof body.name === "string")                patch.name = body.name.trim();
  if (typeof body.email === "string")               patch.email = body.email.trim().toLowerCase();
  if (typeof body.is_active === "boolean")          patch.is_active = body.is_active;
  if (typeof body.is_admin === "boolean")           patch.is_admin = body.is_admin;
  if (typeof body.default_ai_model !== "undefined") patch.default_ai_model = body.default_ai_model || null;
  if (typeof body.features !== "undefined")         patch.features = body.features;
  if (typeof body.organizer_prompt !== "undefined") patch.organizer_prompt = body.organizer_prompt || null;
  if (typeof body.organizer_enabled === "boolean")  patch.organizer_enabled = body.organizer_enabled;
  if (typeof body.notes !== "undefined")            patch.notes = body.notes || null;

  // Reset de senha — só admin pode (rota é admin-only)
  let revokeAfter = false;
  if (typeof body.password === "string" && body.password.length > 0) {
    if (body.password.length < 8) {
      return NextResponse.json({ ok: false, error: "Nova senha precisa ter no mínimo 8 caracteres" }, { status: 400 });
    }
    patch.password_hash = await hashPassword(body.password);
    revokeAfter = true;
  }

  const isAdminChanged = typeof patch.is_admin === "boolean" && Boolean(prevClient?.is_admin) !== patch.is_admin;
  const isActiveChanged = typeof patch.is_active === "boolean" && (prevClient ? prevClient.is_active !== false : true) !== patch.is_active;
  const featuresChanged =
    typeof patch.features !== "undefined" &&
    canonicalFeaturesJson(patch.features) !== canonicalFeaturesJson(prevClient?.features);

  if (patch.is_active === false || isAdminChanged || isActiveChanged || featuresChanged) {
    revokeAfter = true;
  }

  const { data, error } = await supabaseAdmin
    .from("clients")
    .update(patch)
    .eq("id", id)
    .select("id, name, email, is_admin, is_active, default_ai_model, features, organizer_enabled")
    .single();
  if (error) {
    if (error.code === "23505") return NextResponse.json({ ok: false, error: "Email já em uso" }, { status: 409 });
    return NextResponse.json({ ok: false, error: error.message }, { status: 500 });
  }

  if ("is_active" in patch || "is_admin" in patch) {
    invalidateClientStatusCache(id);
    invalidateAdminActorCache(id);
  }
  if (isAdminChanged) {
    invalidateTenantLimitsCache(id);
  }

  let modelSync: SyncClientAiModelsResult | undefined;
  const shouldSyncModels =
    typeof body.default_ai_model !== "undefined" && body.sync_all_models !== false;
  if (shouldSyncModels) {
    modelSync = await syncClientAiModels({
      clientId: id,
      newModel: data.default_ai_model ?? null,
      forceIncompatibleTools: Boolean(body.force_incompatible_tools),
      modelSupportsTools:
        typeof body.model_supports_tools === "boolean"
          ? body.model_supports_tools
          : undefined,
    });
    if (
      modelSync.clearedGoalTaskTriggerModel &&
      data.features &&
      typeof data.features === "object" &&
      !Array.isArray(data.features) &&
      (data.features as Record<string, unknown>).goal_task_trigger &&
      typeof (data.features as Record<string, unknown>).goal_task_trigger === "object"
    ) {
      const curFeatures = data.features as Record<string, unknown>;
      data.features = {
        ...curFeatures,
        goal_task_trigger: {
          ...(curFeatures.goal_task_trigger as Record<string, unknown>),
          model: "",
        },
      };
    }
  }

  let limits = await getTenantSaasLimits(id, data.is_admin);
  if (body.limits && typeof body.limits === "object") {
    limits = await saveTenantSaasLimits(id, body.limits);
    if (limits.plan !== prevLimits.plan) {
      revokeAfter = true;
    }
  }
  if (revokeAfter) await revokeAllClientSessions(id).catch(() => {});

  const actorClaims = await verifySession(req).catch(() => null);
  const actorId = actorClaims?.actorId || actorClaims?.clientId || id;
  await logAdminAudit({
    actorId,
    targetClientId: id,
    action: "client_updated",
    details: {
      changed_keys: Object.keys(patch).filter((k) => k !== "password_hash" && k !== "updated_at"),
      limits_updated: Boolean(body.limits),
      plan: limits.plan,
      sessions_revoked: revokeAfter,
      ...(modelSync
        ? {
            model_sync: {
              updated_agents: modelSync.updatedAgents,
              skipped_tool_agents: modelSync.skippedToolAgents.length,
              updated_campaigns: modelSync.updatedCampaigns,
              updated_followup_campaigns: modelSync.updatedFollowupCampaigns,
              updated_automations: modelSync.updatedAutomations,
            },
          }
        : {}),
    },
  });
  return NextResponse.json({
    ok: true,
    client: { ...data, limits },
    ...(modelSync ? { model_sync: modelSync } : {}),
  });
}

export async function DELETE(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  if (!(await isAdminRequest(req))) {
    return NextResponse.json({ ok: false, error: "Apenas admin" }, { status: 403 });
  }
  const { id } = await params;
  if (!supabaseAdmin) return NextResponse.json({ ok: false, error: "DB indisponível" }, { status: 500 });
  // Bloqueia delete do cliente Default
  if (id === "00000000-0000-0000-0000-000000000001") {
    return NextResponse.json({ ok: false, error: "Cliente Default não pode ser apagado" }, { status: 400 });
  }

  const actorClaims = await verifySession(req).catch(() => null);
  const actorId = actorClaims?.actorId || actorClaims?.clientId || null;
  if (actorId && actorId === id) {
    return NextResponse.json({ ok: false, error: "Não é permitido excluir a própria conta enquanto está logado" }, { status: 400 });
  }

  const { data: targetClient } = await supabaseAdmin
    .from("clients")
    .select("id, is_admin, is_active")
    .eq("id", id)
    .maybeSingle();
  if (!targetClient) {
    return NextResponse.json({ ok: false, error: "Cliente não encontrado" }, { status: 404 });
  }

  if (targetClient.is_admin && targetClient.is_active) {
    const { count: otherAdmins } = await supabaseAdmin
      .from("clients")
      .select("id", { count: "exact", head: true })
      .eq("is_admin", true)
      .eq("is_active", true)
      .neq("id", id);
    if ((otherAdmins ?? 0) === 0) {
      return NextResponse.json(
        { ok: false, error: "Não é possível excluir o último administrador ativo do sistema" },
        { status: 400 },
      );
    }
  }

  // Auditoria gravada ANTES da exclusão para preservar a referência enquanto o registro existe
  await logAdminAudit({ actorId: actorId || id, targetClientId: id, action: "client_deleted" });
  await revokeAllClientSessions(id).catch(() => {});
  invalidateClientStatusCache(id);
  invalidateAdminActorCache(id);

  const { error } = await supabaseAdmin.from("clients").delete().eq("id", id);
  if (error) return NextResponse.json({ ok: false, error: error.message }, { status: 500 });

  try {
    await supabaseAdmin.from("app_settings").delete().eq("key", saasLimitsKey(id));
  } catch { /* não-fatal */ }
  invalidateTenantLimitsCache(id);
  invalidateClientStatusCache(id);
  invalidateAdminActorCache(id);
  return NextResponse.json({ ok: true });
}
