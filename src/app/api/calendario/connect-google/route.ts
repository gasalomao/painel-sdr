/**
 * /api/calendario/connect-google  GET / POST
 *
 * Conecta, sincroniza entre agentes da mesma conta ou desconecta o Google Calendar
 * em 1 clique tanto pelo /calendario quanto pelo /agente.
 *
 * Multi-tenant: cliente comum (e admin impersonando) só opera nos agentes do próprio client_id.
 */

import { NextRequest, NextResponse } from "next/server";
import { supabaseAdmin } from "@/lib/supabase_admin";
import { requireClientId } from "@/lib/tenant";
import { assertTenantCanCreateAgent } from "@/lib/saas-limits";
import {
  buildConnectedCalendarUpdate,
  buildGoogleCalendarAuthUrl,
  getSafeRequestOrigin,
  hasCalendarConnected,
  resolveAppRedirectUri,
  resolveGoogleCredentials,
  sanitizeGoogleReturnTo,
} from "@/lib/google-calendar";
import { invalidateAgentConfigCache } from "@/lib/agent-config-cache";

export const dynamic = "force-dynamic";

function isValidCustomGoogleJson(raw: string): { ok: true } | { ok: false; error: string } {
  let parsed: { web?: Record<string, unknown>; installed?: Record<string, unknown> };
  try {
    parsed = JSON.parse(raw) as { web?: Record<string, unknown>; installed?: Record<string, unknown> };
  } catch {
    return { ok: false, error: "JSON inválido" };
  }
  const creds = parsed?.web || parsed?.installed;
  if (
    !creds?.client_id ||
    !creds?.client_secret ||
    !Array.isArray(creds?.redirect_uris) ||
    creds.redirect_uris.length === 0
  ) {
    return {
      ok: false,
      error: "JSON precisa ter web.client_id, web.client_secret e web.redirect_uris",
    };
  }
  const validRedirectUris = creds.redirect_uris.every((uri: unknown) => {
    if (typeof uri !== "string" || !uri.trim()) return false;
    try {
      const u = new URL(uri.trim());
      const isLocalDev =
        process.env.NODE_ENV !== "production" &&
        (u.hostname === "localhost" || u.hostname === "127.0.0.1");
      if (u.protocol !== "https:" && !(u.protocol === "http:" && isLocalDev)) {
        return false;
      }
      return u.pathname.endsWith("/api/auth/callback/google");
    } catch {
      return false;
    }
  });
  if (!validRedirectUris) {
    return {
      ok: false,
      error:
        "web.redirect_uris deve conter apenas URLs HTTPS válidas apontando para /api/auth/callback/google",
    };
  }
  return { ok: true };
}

export async function GET(req: NextRequest) {
  const auth = await requireClientId(req);
  if (!auth.ok) return auth.response;
  if (!supabaseAdmin) return NextResponse.json({ ok: false, error: "DB indisponível" }, { status: 500 });

  const requestOrigin = getSafeRequestOrigin(req);
  const redirectUri = await resolveAppRedirectUri(requestOrigin);
  const agentId = req.nextUrl.searchParams.get("agent_id");

  if (!agentId) {
    const platformCreds = await resolveGoogleCredentials(null, { requestOrigin });
    return NextResponse.json({
      ok: true,
      has_platform_credentials: Boolean(platformCreds && !platformCreds.isCustom),
      can_connect: Boolean(platformCreds),
      redirect_uri: redirectUri,
    });
  }

  const { data: agent } = await supabaseAdmin
    .from("agent_settings")
    .select("id, client_id, name, is_scheduler, options")
    .eq("id", Number(agentId))
    .maybeSingle();

  if (!agent) return NextResponse.json({ ok: false, error: "Agente não encontrado" }, { status: 404 });
  if (!auth.isAdmin && agent.client_id !== auth.clientId) {
    return NextResponse.json({ ok: false, error: "Agente não pertence a este cliente" }, { status: 403 });
  }

  const conn = await hasCalendarConnected(agent.id);
  const resolved = await resolveGoogleCredentials(agent.options, { requestOrigin });
  const opts = (agent.options || {}) as { calendar_enabled?: boolean };

  return NextResponse.json({
    ok: true,
    agent_id: agent.id,
    agent_name: agent.name,
    connected: conn.connected,
    email: conn.email || null,
    calendar_enabled: Boolean(opts.calendar_enabled),
    is_scheduler: Boolean(agent.is_scheduler),
    has_platform_credentials: !resolved?.isCustom && Boolean(resolved),
    has_custom_credentials: Boolean(resolved?.isCustom),
    can_connect: Boolean(resolved),
    redirect_uri: redirectUri,
  });
}

export async function POST(req: NextRequest) {
  const auth = await requireClientId(req);
  if (!auth.ok) return auth.response;
  if (!supabaseAdmin) return NextResponse.json({ ok: false, error: "DB indisponível" }, { status: 500 });

  const requestOrigin = getSafeRequestOrigin(req);
  const body = (await req.json().catch(() => ({}))) as {
    agent_id?: number | string | null;
    google_credentials_json?: string;
    action?: string;
    apply_all_agents?: boolean;
    return_to?: string;
    auto_create_agent?: boolean;
    source_agent_id?: number | string | null;
  };

  const {
    agent_id,
    google_credentials_json,
    action,
    apply_all_agents,
    return_to,
    auto_create_agent,
    source_agent_id,
  } = body || {};

  // Ação 1: Reaproveitar conta Google já conectada em outro agente da MESMA conta (sem abrir OAuth novamente)
  if (action === "sync_account") {
    const { data: clientAgents, error: listErr } = await supabaseAdmin
      .from("agent_settings")
      .select("id, client_id, name, options, scheduler_config")
      .eq("client_id", auth.clientId)
      .order("id", { ascending: true });

    if (listErr) {
      return NextResponse.json({ ok: false, error: listErr.message }, { status: 500 });
    }

    const agents = (clientAgents || []) as Array<{
      id: number;
      client_id: string | null;
      name: string | null;
      options?: Record<string, unknown> | null;
      scheduler_config?: Record<string, unknown> | null;
    }>;

    const sourceAgent = source_agent_id
      ? agents.find((a) => a.id === Number(source_agent_id))
      : agents.find((a) => {
          const toks = a.options?.google_tokens as { refresh_token?: string } | undefined;
          return Boolean(toks?.refresh_token);
        });

    const sourceTokens = sourceAgent?.options?.google_tokens as
      | { refresh_token?: string }
      | undefined;
    if (!sourceAgent || !sourceTokens?.refresh_token) {
      return NextResponse.json(
        { ok: false, error: "Nenhum agente conectado ao Google encontrado nesta conta." },
        { status: 400 },
      );
    }

    const sourceEmail =
      typeof sourceAgent.options?.calendar_connected_email === "string"
        ? sourceAgent.options.calendar_connected_email
        : null;

    const targetAgents = apply_all_agents
      ? agents
      : agent_id
        ? agents.filter((a) => a.id === Number(agent_id))
        : [];

    if (targetAgents.length === 0) {
      return NextResponse.json(
        { ok: false, error: "Agente de destino não encontrado nesta conta." },
        { status: 404 },
      );
    }

    const syncedIds: number[] = [];
    for (const target of targetAgents) {
      const upd = buildConnectedCalendarUpdate(
        {
          options: target.options || null,
          scheduler_config: target.scheduler_config || null,
        },
        sourceTokens as Record<string, unknown>,
        sourceEmail,
      );
      const { error: updErr } = await supabaseAdmin
        .from("agent_settings")
        .update({
          options: upd.options,
          is_scheduler: true,
          scheduler_config: upd.scheduler_config,
        })
        .eq("id", target.id)
        .eq("client_id", auth.clientId);
      if (updErr) {
        return NextResponse.json({ ok: false, error: updErr.message }, { status: 500 });
      }
      invalidateAgentConfigCache(target.id);
      syncedIds.push(target.id);
    }

    return NextResponse.json({
      ok: true,
      synced_account: true,
      synced_agent_ids: syncedIds,
      email: sourceEmail,
    });
  }

  // Ação 2: Desconectar agente (ou toda a conta se apply_all_agents=true)
  if (action === "disconnect") {
    if (apply_all_agents) {
      const { data: clientAgents, error: listErr } = await supabaseAdmin
        .from("agent_settings")
        .select("id, client_id, options")
        .eq("client_id", auth.clientId);
      if (listErr) {
        return NextResponse.json({ ok: false, error: listErr.message }, { status: 500 });
      }
      for (const row of (clientAgents || []) as Array<{ id: number; options?: Record<string, unknown> | null }>) {
        const updated = { ...(row.options || {}) };
        delete updated.google_tokens;
        delete updated.calendar_connected_email;
        updated.calendar_enabled = false;
        const { error: discErr } = await supabaseAdmin
          .from("agent_settings")
          .update({ options: updated })
          .eq("id", row.id)
          .eq("client_id", auth.clientId);
        if (discErr) {
          return NextResponse.json({ ok: false, error: discErr.message }, { status: 500 });
        }
        invalidateAgentConfigCache(row.id);
      }
      return NextResponse.json({ ok: true, disconnected: true, disconnected_all: true });
    }

    if (!agent_id) {
      return NextResponse.json({ ok: false, error: "agent_id obrigatório" }, { status: 400 });
    }

    const { data: agent } = await supabaseAdmin
      .from("agent_settings")
      .select("id, client_id, options")
      .eq("id", Number(agent_id))
      .maybeSingle();
    if (!agent) return NextResponse.json({ ok: false, error: "Agente não encontrado" }, { status: 404 });
    if (!auth.isAdmin && agent.client_id !== auth.clientId) {
      return NextResponse.json({ ok: false, error: "Agente não pertence a este cliente" }, { status: 403 });
    }

    const targetClientId = agent.client_id || auth.clientId;
    const updated = { ...((agent.options as Record<string, unknown>) || {}) };
    delete updated.google_tokens;
    delete updated.calendar_connected_email;
    updated.calendar_enabled = false;

    const { error: discErr } = await supabaseAdmin
      .from("agent_settings")
      .update({ options: updated })
      .eq("id", agent.id)
      .eq("client_id", targetClientId);

    if (discErr) return NextResponse.json({ ok: false, error: discErr.message }, { status: 500 });
    invalidateAgentConfigCache(agent.id);
    return NextResponse.json({ ok: true, disconnected: true, agent_id: agent.id });
  }

  // Resolve ou cria agente alvo quando acionado com 1 clique sem agente ainda
  type ConnectAgentRow = {
    id: number;
    client_id: string | null;
    name: string | null;
    options?: Record<string, unknown> | null;
  };
  let agent: ConnectAgentRow | null = null;

  if (agent_id) {
    const { data: found } = await supabaseAdmin
      .from("agent_settings")
      .select("id, client_id, name, options")
      .eq("id", Number(agent_id))
      .maybeSingle();
    agent = (found as ConnectAgentRow | null) ?? null;
    if (!agent) {
      return NextResponse.json({ ok: false, error: "Agente não encontrado" }, { status: 404 });
    }
    if (!auth.isAdmin && agent.client_id !== auth.clientId) {
      return NextResponse.json({ ok: false, error: "Agente não pertence a este cliente" }, { status: 403 });
    }
  } else if (auto_create_agent) {
    const { data: existingFirst } = await supabaseAdmin
      .from("agent_settings")
      .select("id, client_id, name, options")
      .eq("client_id", auth.clientId)
      .order("id", { ascending: true })
      .limit(1)
      .maybeSingle();

    if (existingFirst) {
      agent = existingFirst as ConnectAgentRow;
    } else {
      const denied = await assertTenantCanCreateAgent(auth.clientId, auth.isAdmin);
      if (denied) return denied;
      const { data: created, error: createErr } = await supabaseAdmin
        .from("agent_settings")
        .insert({
          name: "Agente Principal",
          role: "Assistente Virtual",
          personality: "Educado e direto",
          tone: "Profissional",
          main_prompt:
            "Seja muito prestativo e use a base de conhecimento para responder dúvidas.",
          is_active: true,
          is_24h: false,
          disable_groups: true,
          transcription_method: "auto",
          is_scheduler: true,
          client_id: auth.clientId,
          schedules: [],
          options: { calendar_enabled: true, calendar_default_duration: 30 },
          scheduler_config: { calendar_id: "primary", default_duration_minutes: 30 },
        })
        .select("id, client_id, name, options")
        .single();
      if (createErr || !created) {
        return NextResponse.json(
          { ok: false, error: createErr?.message || "Não foi possível criar o agente inicial." },
          { status: 500 },
        );
      }
      agent = created as ConnectAgentRow;
      invalidateAgentConfigCache(agent.id);
    }
  } else {
    return NextResponse.json({ ok: false, error: "agent_id obrigatório" }, { status: 400 });
  }

  if (!agent) {
    return NextResponse.json({ ok: false, error: "Agente não encontrado" }, { status: 404 });
  }

  let effectiveOptions = (agent.options as Record<string, unknown>) || {};

  // Se o usuário passou JSON customizado
  if (google_credentials_json && typeof google_credentials_json === "string" && google_credentials_json.trim()) {
    const trimmedJson = google_credentials_json.trim();
    const check = isValidCustomGoogleJson(trimmedJson);
    if (!check.ok) {
      return NextResponse.json({ ok: false, error: check.error }, { status: 400 });
    }

    const newOptions = {
      ...effectiveOptions,
      google_credentials: trimmedJson,
    };
    const targetClientId = agent.client_id || auth.clientId;
    const { error: updErr } = await supabaseAdmin
      .from("agent_settings")
      .update({ options: newOptions })
      .eq("id", agent.id)
      .eq("client_id", targetClientId);

    if (updErr) return NextResponse.json({ ok: false, error: updErr.message }, { status: 500 });
    invalidateAgentConfigCache(agent.id);
    effectiveOptions = newOptions;
  }

  const returnTo = sanitizeGoogleReturnTo(return_to);
  const built = await buildGoogleCalendarAuthUrl({
    agentId: agent.id,
    clientId: agent.client_id || auth.clientId,
    agentOptions: effectiveOptions,
    applyAllAgents: Boolean(apply_all_agents),
    returnTo,
    requestOrigin,
  });

  if (!built) {
    const redirectUri = await resolveAppRedirectUri(requestOrigin);
    return NextResponse.json(
      {
        ok: false,
        needs_platform_setup: true,
        redirect_uri: redirectUri,
        error:
          "Credenciais do Google não configuradas no servidor (defina GOOGLE_CLIENT_ID e GOOGLE_CLIENT_SECRET) nem no agente.",
      },
      { status: 400 },
    );
  }

  return NextResponse.json({
    ok: true,
    agent_id: agent.id,
    agent_name: agent.name,
    auth_url: built.url,
    redirect_uri: built.redirectUri,
    next_url: `/api/auth/google/url?agentId=${agent.id}&applyAll=${apply_all_agents ? "1" : "0"}&returnTo=${encodeURIComponent(returnTo)}`,
  });
}
