import { NextRequest, NextResponse } from "next/server";
import { supabaseAdmin as supabase } from "@/lib/supabase_admin";
import { startCampaign, pauseCampaign, cancelCampaign, isCampaignActive } from "@/lib/campaign-worker";
import { requireClientId } from "@/lib/tenant";
import { requireFeatureAccess } from "@/lib/saas-limits";
import { enforceClientDefaultModel } from "@/lib/enforce-model";
import { validateCampaignInstanceAccess, validateClientAgentAccess } from "@/lib/campaign-instance-access";
import { serializeWeekendB2BGuardMode } from "@/lib/campaign-pool";
import { saveCampaignAbConfig } from "@/lib/campaign-ab-testing";

export const dynamic = "force-dynamic";

/**
 * Helper: confirma que a campanha pertence ao tenant atual.
 * Retorna `true` se OK ou se for admin (ignora filtro pra dar visão global).
 * Sem isso, cliente A passa id da campanha do cliente B e edita/apaga/dispara.
 */
async function ownsCampaign(req: NextRequest, id: string) {
  const tenant = await requireClientId(req);
  if (!tenant.ok) return { ok: false as const, res: tenant.response };
  const denied = requireFeatureAccess(tenant, "disparo");
  if (denied) return { ok: false as const, res: denied };
  const { data } = await supabase.from("campaigns").select("client_id").eq("id", id).maybeSingle();
  if (!data) return { ok: false as const, res: NextResponse.json({ success: false, error: "Não encontrada" }, { status: 404 }) };
  if (!tenant.isAdmin && data.client_id !== tenant.clientId) {
    return { ok: false as const, res: NextResponse.json({ success: false, error: "Sem permissão" }, { status: 403 }) };
  }
  return {
    ok: true as const,
    isAdmin: tenant.isAdmin,
    impersonating: tenant.impersonating,
    claims: tenant.claims,
    clientId: data.client_id,
  };
}

const CAMPAIGN_DETAIL_COLUMNS =
  "id, client_id, name, instance_name, agent_id, message_template, min_interval_seconds, max_interval_seconds, allowed_start_hour, allowed_end_hour, status, total_targets, sent_count, failed_count, skipped_count, personalize_with_ai, use_web_search, ai_model, ai_prompt, last_error, last_error_at, started_at, finished_at, created_at, updated_at, automation_id, lead_intelligence_enabled, humanize_messages, media_url, media_type, media_caption, media_file_name, media_mimetype";

const CAMPAIGN_TARGET_LIST_COLUMNS =
  "id, campaign_id, client_id, remote_jid, nome_negocio, ramo_negocio, status, rendered_message, ai_input, error_message, attempts, sent_at, next_send_at, message_id, created_at";

const DEFAULT_TARGETS_LIMIT = 500;
const MAX_TARGETS_LIMIT = 1000;

function applySafeRange<T>(query: T, offset: number, limit: number): T {
  const q = query as unknown as {
    range?: (from: number, to: number) => T;
    limit?: (n: number) => T;
  };
  if (typeof q.range === "function") return q.range(offset, offset + limit - 1);
  if (typeof q.limit === "function") return q.limit(offset + limit);
  return query;
}

/** GET /api/campaigns/:id — detalhes + targets + progresso */
export async function GET(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const own = await ownsCampaign(req, id);
  if (!own.ok) return own.res;

  const rawLimit = Number(req.nextUrl.searchParams.get("limit"));
  const rawOffset = Number(req.nextUrl.searchParams.get("offset"));
  const limit = Number.isFinite(rawLimit) && rawLimit > 0
    ? Math.min(MAX_TARGETS_LIMIT, Math.floor(rawLimit))
    : DEFAULT_TARGETS_LIMIT;
  const offset = Number.isFinite(rawOffset) && rawOffset >= 0 ? Math.floor(rawOffset) : 0;

  const { data: campaign } = await supabase
    .from("campaigns")
    .select(CAMPAIGN_DETAIL_COLUMNS)
    .eq("id", id)
    .eq("client_id", own.clientId)
    .single();
  if (!campaign) return NextResponse.json({ success: false, error: "Não encontrada" }, { status: 404 });
  const targetsQuery = supabase
    .from("campaign_targets")
    .select(CAMPAIGN_TARGET_LIST_COLUMNS)
    .eq("campaign_id", id)
    .eq("client_id", own.clientId)
    .order("created_at");
  const { data: targets } = await applySafeRange(targetsQuery, offset, limit);
  return NextResponse.json({
    success: true,
    campaign,
    targets,
    active_in_memory: isCampaignActive(id),
    pagination: {
      limit,
      offset,
      returned: Array.isArray(targets) ? targets.length : 0,
      hasMore: Array.isArray(targets) && targets.length === limit,
    },
  });
}

/** POST /api/campaigns/:id — ações: start | pause | cancel */
export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const own = await ownsCampaign(req, id);
  if (!own.ok) return own.res;
  const { action } = await req.json();
  if (action === "start") {
    const r = await startCampaign(id);
    if (!r.ok) return NextResponse.json({ success: false, error: r.error }, { status: 400 });
    return NextResponse.json({ success: true, status: "running" });
  }
  if (action === "pause")  { await pauseCampaign(id);  return NextResponse.json({ success: true, status: "paused" }); }
  if (action === "cancel") { await cancelCampaign(id); return NextResponse.json({ success: true, status: "cancelled" }); }
  return NextResponse.json({ success: false, error: "Ação inválida" }, { status: 400 });
}

/** PATCH /api/campaigns/:id — edita campos da campanha (não mexe nos targets) */
export async function PATCH(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const own = await ownsCampaign(req, id);
  if (!own.ok) return own.res;
  const body = await req.json();
  // SaaS guard: cliente comum não pode mudar modelo no PATCH (Admin real e Admin impersonando podem).
  await enforceClientDefaultModel(
    body,
    {
      clientId: own.clientId,
      isAdmin: own.isAdmin,
      impersonating: own.impersonating,
      claims: own.claims,
    },
    ["ai_model"],
  );
  if ("instance_name" in body) {
    const access = await validateCampaignInstanceAccess(own.clientId, String(body.instance_name));
    if (!access.ok) {
      return NextResponse.json({ success: false, error: access.error }, { status: access.status });
    }
  }
  if ("agent_id" in body) {
    const agentAccess = await validateClientAgentAccess(own.clientId, body.agent_id);
    if (!agentAccess.ok) {
      return NextResponse.json({ success: false, error: agentAccess.error }, { status: agentAccess.status });
    }
    body.agent_id = agentAccess.agentId;
  }

  const ALLOWED_FIELDS = [
    "name", "instance_name", "message_template", "agent_id",
    "min_interval_seconds", "max_interval_seconds",
    "allowed_start_hour", "allowed_end_hour",
    "personalize_with_ai", "use_web_search", "humanize_messages", "ai_prompt", "ai_model",
    "media_url", "media_type", "media_caption", "media_file_name", "media_mimetype",
    "max_daily_previews", "approach_strategy",
  ];
  const update: Record<string, any> = { updated_at: new Date().toISOString() };
  for (const k of ALLOWED_FIELDS) {
    if (k in body) update[k] = body[k];
  }
  if (!own.isAdmin && "use_web_search" in update) {
    update.use_web_search = false;
  }

  if ("min_interval_seconds" in update || "max_interval_seconds" in update) {
    const min = Number(update.min_interval_seconds);
    if (!own.isAdmin && Number.isFinite(min) && min < 15) {
      return NextResponse.json(
        { success: false, error: "Intervalo mínimo permitido para disparo é de 15 segundos." },
        { status: 400 }
      );
    }
    const max = Number(update.max_interval_seconds);
    if (min && min < 1) return NextResponse.json({ success: false, error: "Intervalo mínimo: 1s" }, { status: 400 });
    if (min && max && min > max) return NextResponse.json({ success: false, error: "min > max" }, { status: 400 });
  }

  let { data, error } = await supabase
    .from("campaigns")
    .update(update)
    .eq("id", id)
    .eq("client_id", own.clientId)
    .select()
    .single();
  if (error && ((error as any).code === "PGRST204" || (error as any).code === "42703")) {
    delete update.max_daily_previews;
    delete update.approach_strategy;
    const retry = await supabase
      .from("campaigns")
      .update(update)
      .eq("id", id)
      .eq("client_id", own.clientId)
      .select()
      .single();
    data = retry.data;
    error = retry.error;
  }
  if (error) {
    console.error("[campaigns/PATCH] Erro:", error.message);
    return NextResponse.json({ success: false, error: "Falha ao atualizar campanha" }, { status: 500 });
  }

  if ("antiban_mixer" in body) {
    await supabase
      .from("app_settings")
      .upsert(
        { key: `campaign_antiban:${id}`, value: body.antiban_mixer !== false ? "true" : "false" },
        { onConflict: "key" }
      )
      .then(() => undefined, () => undefined);
  }
  if ("weekend_guard" in body) {
    await supabase
      .from("app_settings")
      .upsert(
        { key: `campaign_weekend_guard:${id}`, value: serializeWeekendB2BGuardMode(body.weekend_guard) },
        { onConflict: "key" }
      )
      .then(() => undefined, () => undefined);
  }
  if ("cold_shield" in body) {
    await supabase
      .from("app_settings")
      .upsert(
        { key: `campaign_cold_shield:${id}`, value: body.cold_shield !== false ? "true" : "false" },
        { onConflict: "key" }
      )
      .then(() => undefined, () => undefined);
  }
  if (body.ab_test && typeof body.ab_test === "object") {
    const abObj = body.ab_test as Record<string, unknown>;
    await saveCampaignAbConfig(id, {
      enabled: Boolean(abObj.enabled),
      variantA_label: typeof abObj.variantA_label === "string" ? abObj.variantA_label : undefined,
      variantA_template:
        typeof body.message_template === "string" ? body.message_template : (data?.message_template ?? ""),
      variantB_label: typeof abObj.variantB_label === "string" ? abObj.variantB_label : undefined,
      variantB_template: typeof abObj.variantB_template === "string" ? abObj.variantB_template : "",
      paused_variant: abObj.reset_pause ? null : undefined,
      paused_reason: abObj.reset_pause ? null : undefined,
    }).catch(() => undefined);
  }

  return NextResponse.json({ success: true, campaign: data });
}

/** DELETE /api/campaigns/:id — apaga campanha (cascade nos targets) */
export async function DELETE(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const own = await ownsCampaign(req, id);
  if (!own.ok) return own.res;
  await cancelCampaign(id).catch(() => {});
  await supabase.from("campaigns").delete().eq("id", id).eq("client_id", own.clientId);
  return NextResponse.json({ success: true });
}
