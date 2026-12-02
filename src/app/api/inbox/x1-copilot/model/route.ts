import { NextRequest, NextResponse } from "next/server";
import { requireClientId, type TenantContext } from "@/lib/tenant";
import { supabaseAdmin } from "@/lib/supabase_admin";
import {
  invalidateX1CopilotModelCache,
  resolveX1CopilotModel,
  resolveX1InheritedModel,
  saveX1CopilotModel,
  validateX1CopilotModelInput,
  type X1CopilotModelScope,
} from "@/lib/x1-copilot-model";

export const dynamic = "force-dynamic";

type AuthenticatedTenantContext = Extract<TenantContext, { ok: true }>;

/**
 * Confirma no banco se o ator real da requisição (admin direto ou admin em
 * impersonation via `claims.actorId`) é um administrador ativo (`is_admin = true`
 * e `is_active = true`). Fail-closed.
 */
async function isVerifiedRealAdminActor(auth: AuthenticatedTenantContext): Promise<boolean> {
  const isDirectAdmin = Boolean(auth.isAdmin && !auth.impersonating);
  const isImpersonatingActor = Boolean(auth.impersonating && auth.claims?.actorId);
  if (!isDirectAdmin && !isImpersonatingActor) {
    return false;
  }

  const actorId = String(
    auth.impersonating ? auth.claims?.actorId || "" : auth.claims?.actorId || auth.clientId || "",
  ).trim();

  if (!actorId || !supabaseAdmin || typeof supabaseAdmin.from !== "function") {
    return false;
  }

  try {
    const { data, error } = await supabaseAdmin
      .from("clients")
      .select("id, is_admin, is_active")
      .eq("id", actorId)
      .maybeSingle();

    if (error || !data) return false;
    const row = data as { is_admin?: boolean | null; is_active?: boolean | null };
    return row.is_admin === true && row.is_active === true;
  } catch {
    return false;
  }
}

async function fetchFirstAgentTargetModel(clientId: string): Promise<string | null> {
  if (!clientId || !supabaseAdmin || typeof supabaseAdmin.from !== "function") {
    return null;
  }
  try {
    const { data } = await supabaseAdmin
      .from("agent_settings")
      .select("target_model")
      .eq("client_id", clientId)
      .order("id", { ascending: true })
      .limit(1)
      .maybeSingle();
    const raw = (data as { target_model?: string | null } | null)?.target_model;
    return typeof raw === "string" && raw.trim() ? raw.trim() : null;
  } catch {
    return null;
  }
}

async function buildModelStatePayload(clientId: string, scope: X1CopilotModelScope) {
  const firstAgentModel = await fetchFirstAgentTargetModel(clientId);
  const resolved = await resolveX1CopilotModel({
    clientId,
    agentTargetModel: firstAgentModel,
  });
  const inheritedModel = await resolveX1InheritedModel({
    clientId,
    scope,
    globalModel: resolved.globalModel,
    agentTargetModel: firstAgentModel,
  });

  return {
    ok: true as const,
    scope,
    activeModel: resolved.modelRef,
    source: resolved.source,
    globalModel: resolved.globalModel,
    clientOverrideModel: resolved.clientOverrideModel,
    inheritedModel,
  };
}

export async function GET(req: NextRequest): Promise<NextResponse> {
  try {
    const auth = await requireClientId(req);
    if (!auth.ok) return auth.response;

    const allowed = await isVerifiedRealAdminActor(auth);
    if (!allowed) {
      return NextResponse.json(
        { ok: false, error: "Acesso restrito a administradores." },
        { status: 403 },
      );
    }

    const scope: X1CopilotModelScope = auth.impersonating ? "client" : "global";
    const payload = await buildModelStatePayload(auth.clientId, scope);
    return NextResponse.json(payload);
  } catch (err: unknown) {
    return NextResponse.json(
      { ok: false, error: err instanceof Error ? err.message : "Erro ao carregar modelo do Copiloto X1." },
      { status: 500 },
    );
  }
}

export async function PATCH(req: NextRequest): Promise<NextResponse> {
  try {
    const auth = await requireClientId(req);
    if (!auth.ok) return auth.response;

    const allowed = await isVerifiedRealAdminActor(auth);
    if (!allowed) {
      return NextResponse.json(
        { ok: false, error: "Acesso restrito a administradores." },
        { status: 403 },
      );
    }

    const body: unknown = await req.json().catch(() => null);
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return NextResponse.json({ ok: false, error: "Corpo JSON inválido." }, { status: 400 });
    }

    const input = body as Record<string, unknown>;

    // Segurança de escopo: em impersonation, SEMPRE força escopo "client" para
    // impedir alteração do padrão global que afeta todos os clientes.
    let scope: X1CopilotModelScope;
    if (auth.impersonating) {
      scope = "client";
    } else if (input.scope === undefined || input.scope === null || input.scope === "") {
      scope = "global";
    } else if (input.scope === "global" || input.scope === "client") {
      scope = input.scope;
    } else {
      return NextResponse.json(
        { ok: false, error: "Escopo inválido. Use 'global' ou 'client'." },
        { status: 400 },
      );
    }

    const validated = validateX1CopilotModelInput(input.model);
    if (!validated.ok) {
      return NextResponse.json({ ok: false, error: validated.error }, { status: 400 });
    }

    await saveX1CopilotModel({
      scope,
      clientId: auth.clientId,
      model: validated.model,
    });
    invalidateX1CopilotModelCache(scope === "client" ? auth.clientId : undefined);

    const payload = await buildModelStatePayload(auth.clientId, scope);
    return NextResponse.json(payload);
  } catch (err: unknown) {
    return NextResponse.json(
      { ok: false, error: err instanceof Error ? err.message : "Erro ao salvar modelo do Copiloto X1." },
      { status: 500 },
    );
  }
}
