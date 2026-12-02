/**
 * /api/instagram/connections — GET | POST
 *
 * Gerencia conexões Instagram do tenant (`provider IN ('instagram_official', 'instagram_browser')`):
 *  - GET: lista conexões sanitizadas (NUNCA devolve `access_token`, `meta_app_secret` ou `verify_token`),
 *    + `webhookUrl`, `oauthConfigured` e `verifyTokenHint`.
 *  - POST:
 *      - `save_manual`: cadastra/atualiza conexão Dev/Tester ou credenciais manuais
 *      - `toggle_enabled`: liga/desliga Master Switch `provider_config.enabled` sem apagar tokens
 *      - `set_outreach_mode`: alterna `"assisted_1click" | "browser_worker"` (exigindo opt-in consciente)
 *      - `test_connection`: valida token via `graph.instagram.com/v22.0/me?fields=id,username`
 *      - `refresh_token`: renova token 60d via `refreshInstagramLongLivedToken`
 *      - `disconnect`: marca `disconnected` (ou apaga se `delete: true`)
 */

import crypto from "node:crypto";
import { NextRequest, NextResponse } from "next/server";
import { supabaseAdmin } from "@/lib/supabase_admin";
import { requireClientId } from "@/lib/tenant";
import { assertTenantCanCreateInstance } from "@/lib/saas-limits";
import { invalidateChannelCache } from "@/lib/channel";
import { INSTAGRAM_PROVIDERS } from "@/lib/providers/types";
import { invalidateAgentConfigCache } from "@/lib/agent-config-cache";
import { autoLinkAgentOnConnect } from "@/lib/auto-link-agent";
import {
  INSTAGRAM_GRAPH_BASE,
  INSTAGRAM_GRAPH_VERSION,
  refreshInstagramLongLivedToken,
} from "@/lib/instagram-official";

export const dynamic = "force-dynamic";

interface RawConnectionRow {
  id: string;
  instance_name: string;
  client_id?: string | null;
  provider?: string | null;
  status?: string | null;
  agent_id?: number | null;
  created_at?: string | null;
  provider_config?: Record<string, unknown> | null;
}

export interface SanitizedInstagramConnection {
  id: string;
  instance_name: string;
  provider: string;
  status: string;
  agent_id: number | null;
  ig_account_id: string | null;
  ig_username: string | null;
  token_expires_at: string | null;
  token_issued_at: string | null;
  enabled: boolean;
  outreach_mode: "assisted_1click" | "browser_worker";
  hasAccessToken: boolean;
  hasWebhookSecret: boolean;
  hasVerifyToken: boolean;
  created_at: string | null;
}

function readStr(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function sanitizeHandle(raw: string | null): string | null {
  if (!raw) return null;
  const cleaned = raw
    .trim()
    .replace(/^@+/, "")
    .replace(/^https?:\/\/(?:www\.)?instagram\.com\/(?:_u\/)?/i, "")
    .replace(/[/?#].*$/, "")
    .trim()
    .toLowerCase();
  if (!/^[a-z0-9._]{1,30}$/.test(cleaned)) return null;
  return cleaned;
}

function maskTokenHint(token: string | null | undefined): string | null {
  const clean = String(token || "").trim();
  if (!clean) return null;
  if (clean.length <= 8) return `${clean.slice(0, 2)}••••`;
  return `${clean.slice(0, 6)}••••${clean.slice(-4)}`;
}

function sanitizeInstagramConnection(row: RawConnectionRow): SanitizedInstagramConnection {
  const cfg =
    row.provider_config && typeof row.provider_config === "object" && !Array.isArray(row.provider_config)
      ? row.provider_config
      : {};

  const accessToken = readStr(cfg.access_token);
  const webhookSecret = readStr(cfg.meta_app_secret);
  const verifyToken = readStr(cfg.verify_token);

  return {
    id: row.id,
    instance_name: row.instance_name,
    provider: row.provider || "instagram_official",
    status: row.status || "disconnected",
    agent_id: typeof row.agent_id === "number" ? row.agent_id : null,
    ig_account_id: readStr(cfg.ig_account_id),
    ig_username: readStr(cfg.ig_username),
    token_expires_at: readStr(cfg.token_expires_at),
    token_issued_at: readStr(cfg.token_issued_at),
    enabled: cfg.enabled === false ? false : true,
    outreach_mode: cfg.outreach_mode === "browser_worker" ? "browser_worker" : "assisted_1click",
    hasAccessToken: Boolean(accessToken),
    hasWebhookSecret: Boolean(webhookSecret) || Boolean((process.env.META_APP_SECRET || "").trim()),
    hasVerifyToken: Boolean(verifyToken) || Boolean((process.env.INSTAGRAM_WEBHOOK_VERIFY_TOKEN || "").trim()),
    created_at: row.created_at ?? null,
  };
}

function isMissingColumnError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const e = err as { code?: unknown };
  return String(e.code || "") === "42703" || String(e.code || "") === "PGRST204";
}

async function resolvePublicOrigin(req: NextRequest): Promise<string> {
  if (supabaseAdmin) {
    try {
      const { data } = await supabaseAdmin
        .from("app_settings")
        .select("value")
        .eq("key", "public_url")
        .maybeSingle();
      const val = readStr(data?.value)?.replace(/\/+$/, "");
      if (val && /^https?:\/\//i.test(val) && !val.includes("localhost")) {
        return val;
      }
    } catch {
      // fallback abaixo
    }
  }
  const envUrl = (process.env.NEXT_PUBLIC_APP_URL || "").trim().replace(/\/+$/, "");
  if (envUrl && /^https?:\/\//i.test(envUrl) && !envUrl.includes("localhost")) {
    return envUrl;
  }
  return req.nextUrl.origin;
}

async function findOwnedInstagramConnection(
  clientId: string,
  selector: { id?: string | null; instanceName?: string | null },
): Promise<RawConnectionRow | null> {
  if (!supabaseAdmin) return null;
  let query = supabaseAdmin
    .from("channel_connections")
    .select("id, instance_name, client_id, provider, status, agent_id, created_at, provider_config")
    .eq("client_id", clientId)
    .in("provider", [...INSTAGRAM_PROVIDERS]);

  if (selector.id) {
    query = query.eq("id", selector.id);
  } else if (selector.instanceName) {
    query = query.eq("instance_name", selector.instanceName);
  } else {
    query = query.order("created_at", { ascending: true }).limit(1);
  }

  const { data } = await query.maybeSingle();
  return (data as RawConnectionRow | null) || null;
}

export async function GET(req: NextRequest): Promise<NextResponse> {
  const auth = await requireClientId(req);
  if (!auth.ok) return auth.response;
  if (!supabaseAdmin) {
    return NextResponse.json({ ok: false, error: "Banco de dados indisponível" }, { status: 500 });
  }

  const { data, error } = await supabaseAdmin
    .from("channel_connections")
    .select("id, instance_name, client_id, provider, status, agent_id, created_at, provider_config")
    .eq("client_id", auth.clientId)
    .in("provider", [...INSTAGRAM_PROVIDERS])
    .order("created_at", { ascending: true });

  if (error) {
    return NextResponse.json({ ok: false, error: error.message }, { status: 500 });
  }

  const rows = (data || []) as RawConnectionRow[];
  const origin = await resolvePublicOrigin(req);
  const webhookUrl = `${origin}/api/webhooks/instagram`;
  const oauthConfigured = Boolean(
    (process.env.INSTAGRAM_APP_ID || "").trim() && (process.env.INSTAGRAM_APP_SECRET || "").trim(),
  );

  const firstVerifyToken =
    rows
      .map((r) => readStr(r.provider_config?.verify_token))
      .find((t): t is string => t !== null) ||
    readStr(process.env.INSTAGRAM_WEBHOOK_VERIFY_TOKEN);

  return NextResponse.json({
    ok: true,
    connections: rows.map(sanitizeInstagramConnection),
    webhookUrl,
    oauthConfigured,
    verifyTokenHint: maskTokenHint(firstVerifyToken),
  });
}

export async function POST(req: NextRequest): Promise<NextResponse> {
  const auth = await requireClientId(req);
  if (!auth.ok) return auth.response;
  if (!supabaseAdmin) {
    return NextResponse.json({ ok: false, error: "Banco de dados indisponível" }, { status: 500 });
  }

  const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
  if (!body || typeof body !== "object") {
    return NextResponse.json({ ok: false, error: "Payload JSON inválido." }, { status: 400 });
  }

  const action = readStr(body.action);
  if (!action) {
    return NextResponse.json({ ok: false, error: "Campo action é obrigatório." }, { status: 400 });
  }

  const selector = {
    id: readStr(body.id),
    instanceName: readStr(body.instance_name) || readStr(body.instanceName),
  };

  try {
    if (action === "save_manual") {
      const isRealAdmin = Boolean(auth.isAdmin) && !auth.impersonating;
      const igAccountId = readStr(body.ig_account_id);
      const igUsername = sanitizeHandle(readStr(body.ig_username));
      const accessTokenInput = readStr(body.access_token);
      const verifyTokenInput = readStr(body.verify_token);
      const metaAppSecretInput = readStr(body.meta_app_secret);
      if (body.outreach_mode === "browser_worker" && !isRealAdmin) {
        return NextResponse.json(
          { ok: false, error: "O modo Browser Worker é exclusivo para administradores." },
          { status: 403 },
        );
      }
      const outreachMode: "assisted_1click" | "browser_worker" =
        isRealAdmin && body.outreach_mode === "browser_worker" ? "browser_worker" : "assisted_1click";
      const enabledInput = typeof body.enabled === "boolean" ? body.enabled : undefined;

      // Valida agent_id se informado
      let parsedAgentId: number | null | undefined = undefined;
      if (body.agent_id !== undefined && body.agent_id !== null && String(body.agent_id).trim() !== "") {
        const candidateId = Number(body.agent_id);
        if (!Number.isInteger(candidateId) || candidateId <= 0) {
          return NextResponse.json({ ok: false, error: "agent_id inválido." }, { status: 400 });
        }
        const { data: ownedAgent } = await supabaseAdmin
          .from("agent_settings")
          .select("id")
          .eq("id", candidateId)
          .eq("client_id", auth.clientId)
          .maybeSingle();
        if (!ownedAgent) {
          return NextResponse.json({ ok: false, error: "Agente não pertence a este cliente." }, { status: 403 });
        }
        parsedAgentId = candidateId;
      }

      // Busca conexão existente (por id/instance_name ou ig_account_id)
      let existing =
        selector.id || selector.instanceName
          ? await findOwnedInstagramConnection(auth.clientId, selector)
          : null;

      if (!existing && igAccountId) {
        const { data: byAcc } = await supabaseAdmin
          .from("channel_connections")
          .select("id, instance_name, client_id, provider, status, agent_id, created_at, provider_config")
          .eq("client_id", auth.clientId)
          .eq("provider", "instagram_official")
          .eq("provider_config->>ig_account_id", igAccountId)
          .maybeSingle();
        existing = (byAcc as RawConnectionRow | null) || null;
      }

      if (!existing) {
        const instDenied = await assertTenantCanCreateInstance(auth.clientId, auth.isAdmin);
        if (instDenied) return instDenied;
      }

      const prevCfg =
        existing?.provider_config && typeof existing.provider_config === "object"
          ? existing.provider_config
          : {};

      const finalAccountId = igAccountId || readStr(prevCfg.ig_account_id);
      const finalUsername = igUsername || readStr(prevCfg.ig_username);
      if (!finalAccountId && !finalUsername) {
        return NextResponse.json(
          { ok: false, error: "Informe ao menos o @usuário ou o ID da conta Instagram (ig_account_id)." },
          { status: 400 },
        );
      }

      const finalAccessToken = accessTokenInput || readStr(prevCfg.access_token) || "";
      let generatedVerifyToken: string | null = null;
      let finalVerifyToken = verifyTokenInput || readStr(prevCfg.verify_token);
      if (!finalVerifyToken) {
        generatedVerifyToken = `ig_verify_${crypto.randomBytes(12).toString("hex")}`;
        finalVerifyToken = generatedVerifyToken;
      }
      const finalMetaSecret = metaAppSecretInput || readStr(prevCfg.meta_app_secret) || null;

      let instanceName = existing?.instance_name || selector.instanceName || "";
      if (!instanceName) {
        const slug = finalUsername || (finalAccountId ? finalAccountId.slice(-10) : crypto.randomBytes(4).toString("hex"));
        instanceName = `ig_${slug}`;
        const { data: conflict } = await supabaseAdmin
          .from("channel_connections")
          .select("client_id")
          .eq("instance_name", instanceName)
          .maybeSingle();
        if (conflict && conflict.client_id && conflict.client_id !== auth.clientId) {
          instanceName = `${instanceName}_${auth.clientId.slice(0, 6)}`;
        }
      }

      const nowIso = new Date().toISOString();
      const nextCfg: Record<string, unknown> = {
        ...prevCfg,
        ig_account_id: finalAccountId || "",
        ig_username: finalUsername,
        access_token: finalAccessToken,
        verify_token: finalVerifyToken,
        ...(finalMetaSecret ? { meta_app_secret: finalMetaSecret } : {}),
        graph_version: INSTAGRAM_GRAPH_VERSION,
        enabled: enabledInput !== undefined ? enabledInput : prevCfg.enabled === false ? false : true,
        outreach_mode: outreachMode,
        ...(accessTokenInput
          ? {
              token_issued_at: nowIso,
              token_expires_at: new Date(Date.now() + 60 * 24 * 60 * 60 * 1000).toISOString(),
            }
          : {}),
      };

      const nextStatus = finalAccessToken ? "open" : "disconnected";
      const upsertRow: Record<string, unknown> = {
        instance_name: instanceName,
        client_id: auth.clientId,
        provider: "instagram_official",
        channel: "instagram",
        status: nextStatus,
        provider_config: nextCfg,
        ...(parsedAgentId !== undefined ? { agent_id: parsedAgentId } : {}),
      };

      let { data: saved, error: saveErr } = await supabaseAdmin
        .from("channel_connections")
        .upsert(upsertRow, { onConflict: "instance_name" })
        .select("id, instance_name, client_id, provider, status, agent_id, created_at, provider_config")
        .single();

      if (saveErr && isMissingColumnError(saveErr)) {
        const fallbackRow = { ...upsertRow };
        delete fallbackRow.channel;
        const retry = await supabaseAdmin
          .from("channel_connections")
          .upsert(fallbackRow, { onConflict: "instance_name" })
          .select("id, instance_name, client_id, provider, status, agent_id, created_at, provider_config")
          .single();
        saved = retry.data;
        saveErr = retry.error;
      }

      if (saveErr || !saved) {
        return NextResponse.json({ ok: false, error: saveErr?.message || "Falha ao salvar conexão Instagram." }, { status: 500 });
      }

      invalidateChannelCache(instanceName);

      let finalSaved: RawConnectionRow = saved as RawConnectionRow;
      if (parsedAgentId === undefined && !finalSaved.agent_id) {
        await autoLinkAgentOnConnect(instanceName).catch(() => null);
        const reloaded = await findOwnedInstagramConnection(auth.clientId, { instanceName });
        if (reloaded) finalSaved = reloaded;
      } else if (parsedAgentId !== undefined && parsedAgentId !== null) {
        invalidateAgentConfigCache(parsedAgentId);
      }

      return NextResponse.json({
        ok: true,
        connection: sanitizeInstagramConnection(finalSaved),
        ...(generatedVerifyToken ? { generatedVerifyToken } : {}),
      });
    }

    if (action === "toggle_enabled") {
      const existing = await findOwnedInstagramConnection(auth.clientId, selector);
      if (!existing) {
        return NextResponse.json({ ok: false, error: "Conexão Instagram não encontrada." }, { status: 404 });
      }
      const nextEnabled = typeof body.enabled === "boolean" ? body.enabled : existing.provider_config?.enabled === false;
      const nextCfg = {
        ...(existing.provider_config || {}),
        enabled: nextEnabled,
      };
      const { data: updated, error: updErr } = await supabaseAdmin
        .from("channel_connections")
        .update({ provider_config: nextCfg })
        .eq("id", existing.id)
        .eq("client_id", auth.clientId)
        .select("id, instance_name, client_id, provider, status, agent_id, created_at, provider_config")
        .single();
      if (updErr || !updated) {
        return NextResponse.json({ ok: false, error: updErr?.message || "Falha ao atualizar status." }, { status: 500 });
      }
      invalidateChannelCache(existing.instance_name);
      return NextResponse.json({
        ok: true,
        connection: sanitizeInstagramConnection(updated as RawConnectionRow),
      });
    }

    if (action === "set_outreach_mode") {
      const existing = await findOwnedInstagramConnection(auth.clientId, selector);
      if (!existing) {
        return NextResponse.json({ ok: false, error: "Conexão Instagram não encontrada." }, { status: 404 });
      }
      const mode = readStr(body.outreach_mode);
      if (mode !== "assisted_1click" && mode !== "browser_worker") {
        return NextResponse.json(
          { ok: false, error: 'outreach_mode inválido. Use "assisted_1click" ou "browser_worker".' },
          { status: 400 },
        );
      }
      if (mode === "browser_worker" && (!auth.isAdmin || auth.impersonating)) {
        return NextResponse.json(
          { ok: false, error: "O modo Browser Worker é exclusivo para administradores." },
          { status: 403 },
        );
      }
      if (mode === "browser_worker" && body.confirm_opt_in !== true) {
        return NextResponse.json(
          {
            ok: false,
            error:
              "Confirme o opt-in consciente (confirm_opt_in: true) ciente dos requisitos de proxy residencial/4G BR e risco de contas secundárias antes de ativar o Browser Worker.",
          },
          { status: 400 },
        );
      }
      const nextCfg: Record<string, unknown> = {
        ...(existing.provider_config || {}),
        outreach_mode: mode,
        ...(mode === "browser_worker" ? { browser_worker_opt_in_at: new Date().toISOString() } : {}),
      };
      const { data: updated, error: updErr } = await supabaseAdmin
        .from("channel_connections")
        .update({ provider_config: nextCfg })
        .eq("id", existing.id)
        .eq("client_id", auth.clientId)
        .select("id, instance_name, client_id, provider, status, agent_id, created_at, provider_config")
        .single();
      if (updErr || !updated) {
        return NextResponse.json({ ok: false, error: updErr?.message || "Falha ao atualizar modo." }, { status: 500 });
      }
      invalidateChannelCache(existing.instance_name);
      return NextResponse.json({
        ok: true,
        connection: sanitizeInstagramConnection(updated as RawConnectionRow),
      });
    }

    if (action === "test_connection") {
      const existing = await findOwnedInstagramConnection(auth.clientId, selector);
      if (!existing) {
        return NextResponse.json({ ok: false, error: "Conexão Instagram não encontrada." }, { status: 404 });
      }
      const cfg = existing.provider_config || {};
      const token = readStr(cfg.access_token);
      if (!token) {
        return NextResponse.json({
          ok: false,
          connected: false,
          error: "access_token ausente nesta conexão. Conecte via OAuth ou informe o token Dev/Tester.",
        });
      }
      const version = readStr(cfg.graph_version) || INSTAGRAM_GRAPH_VERSION;
      const url = new URL(`${INSTAGRAM_GRAPH_BASE}/${version}/me`);
      url.searchParams.set("fields", "id,user_id,username,name,account_type");

      const res = await fetch(url.toString(), {
        method: "GET",
        headers: { Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(12_000),
      });
      const json = (await res.json().catch(() => null)) as Record<string, unknown> | null;
      if (!res.ok || !json) {
        const errObj = json?.error as { message?: string; code?: number } | undefined;
        const errMsg = errObj?.message || `Meta Graph retornou HTTP ${res.status}.`;
        await supabaseAdmin
          .from("channel_connections")
          .update({ status: "disconnected" })
          .eq("id", existing.id)
          .eq("client_id", auth.clientId);
        invalidateChannelCache(existing.instance_name);
        return NextResponse.json({
          ok: false,
          connected: false,
          error: `Falha na validação do token Instagram: ${errMsg}`,
        });
      }

      const resolvedAccountId =
        readStr(json.user_id) || readStr(json.id) || readStr(cfg.ig_account_id) || "";
      const resolvedUsername = sanitizeHandle(readStr(json.username)) || readStr(cfg.ig_username);
      const nextCfg: Record<string, unknown> = {
        ...cfg,
        ...(resolvedAccountId ? { ig_account_id: resolvedAccountId } : {}),
        ...(resolvedUsername ? { ig_username: resolvedUsername } : {}),
      };
      const { data: updated } = await supabaseAdmin
        .from("channel_connections")
        .update({ status: "open", provider_config: nextCfg })
        .eq("id", existing.id)
        .eq("client_id", auth.clientId)
        .select("id, instance_name, client_id, provider, status, agent_id, created_at, provider_config")
        .single();
      invalidateChannelCache(existing.instance_name);

      return NextResponse.json({
        ok: true,
        connected: true,
        profile: {
          id: readStr(json.id),
          user_id: readStr(json.user_id),
          username: resolvedUsername,
          name: readStr(json.name),
          account_type: readStr(json.account_type),
        },
        connection: sanitizeInstagramConnection((updated || existing) as RawConnectionRow),
      });
    }

    if (action === "refresh_token") {
      const existing = await findOwnedInstagramConnection(auth.clientId, selector);
      if (!existing) {
        return NextResponse.json({ ok: false, error: "Conexão Instagram não encontrada." }, { status: 404 });
      }
      const cfg = existing.provider_config || {};
      const token = readStr(cfg.access_token);
      if (!token) {
        return NextResponse.json(
          { ok: false, error: "Conexão sem access_token para renovar." },
          { status: 400 },
        );
      }

      const refreshRes = await refreshInstagramLongLivedToken({
        accessToken: token,
        issuedAt: readStr(cfg.token_issued_at),
        expiresAt: readStr(cfg.token_expires_at),
      });
      if (!refreshRes.ok) {
        return NextResponse.json({
          ok: false,
          expired: Boolean(refreshRes.expired),
          error: refreshRes.error,
        });
      }

      if (refreshRes.refreshed) {
        const nextCfg: Record<string, unknown> = {
          ...cfg,
          access_token: refreshRes.accessToken,
          token_issued_at: refreshRes.issuedAt || new Date().toISOString(),
          token_expires_at: refreshRes.expiresAt,
        };
        const { data: updated } = await supabaseAdmin
          .from("channel_connections")
          .update({ status: "open", provider_config: nextCfg })
          .eq("id", existing.id)
          .eq("client_id", auth.clientId)
          .select("id, instance_name, client_id, provider, status, agent_id, created_at, provider_config")
          .single();
        invalidateChannelCache(existing.instance_name);
        return NextResponse.json({
          ok: true,
          refreshed: true,
          token_expires_at: refreshRes.expiresAt,
          connection: sanitizeInstagramConnection((updated || existing) as RawConnectionRow),
        });
      }

      return NextResponse.json({
        ok: true,
        refreshed: false,
        skippedReason: refreshRes.skippedReason || "token_younger_than_24h",
        token_expires_at: refreshRes.expiresAt,
        message: "Token emitido há menos de 24h — a Meta só permite renovação após 24h de emissão.",
        connection: sanitizeInstagramConnection(existing),
      });
    }

    if (action === "disconnect") {
      const existing = await findOwnedInstagramConnection(auth.clientId, selector);
      if (!existing) {
        return NextResponse.json({ ok: false, error: "Conexão Instagram não encontrada." }, { status: 404 });
      }
      const shouldDelete = body.delete === true;
      if (shouldDelete) {
        const { error: delErr } = await supabaseAdmin
          .from("channel_connections")
          .delete()
          .eq("id", existing.id)
          .eq("client_id", auth.clientId);
        if (delErr) {
          return NextResponse.json({ ok: false, error: delErr.message }, { status: 500 });
        }
      } else {
        const nextCfg = {
          ...(existing.provider_config || {}),
          enabled: false,
        };
        const { error: updErr } = await supabaseAdmin
          .from("channel_connections")
          .update({ status: "disconnected", provider_config: nextCfg })
          .eq("id", existing.id)
          .eq("client_id", auth.clientId);
        if (updErr) {
          return NextResponse.json({ ok: false, error: updErr.message }, { status: 500 });
        }
      }
      invalidateChannelCache(existing.instance_name);
      if (existing.agent_id) invalidateAgentConfigCache(existing.agent_id);
      return NextResponse.json({ ok: true, deleted: shouldDelete });
    }

    return NextResponse.json({ ok: false, error: `Ação desconhecida: ${action}` }, { status: 400 });
  } catch (err) {
    return NextResponse.json(
      { ok: false, error: err instanceof Error ? err.message : "Erro ao processar conexão Instagram." },
      { status: 500 },
    );
  }
}
