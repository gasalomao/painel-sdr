/**
 * GET /api/instagram/oauth/callback
 * Callback oficial do OAuth Meta Instagram API with Instagram Login:
 *  1. Valida `state` assinado HMAC-SHA256 + janela de expiração (15 min) + tenant da sessão.
 *  2. Troca `code` -> short-lived token (1h) -> long-lived token (60 dias).
 *  3. Busca perfil próprio (`id, user_id, username, name, account_type`).
 *  4. Assina webhooks da conta (`POST /v22.0/me/subscribed_apps`).
 *  5. Salva em `channel_connections` (`provider: "instagram_official"`, `channel: "instagram"`,
 *     `instance_name: "ig_<username>"`) com fallback gracioso pré-037.
 *  6. Vincula ao agente padrão via `autoLinkAgentOnConnect` (sem desvincular WhatsApp!).
 *  7. Redireciona para `/whatsapp?tab=instagram&connected=1`.
 */

import crypto from "node:crypto";
import { NextRequest, NextResponse } from "next/server";
import { supabaseAdmin } from "@/lib/supabase_admin";
import { requireClientId } from "@/lib/tenant";
import { assertTenantCanCreateInstance, isClientAdminCached } from "@/lib/saas-limits";
import { invalidateChannelCache } from "@/lib/channel";
import { autoLinkAgentOnConnect } from "@/lib/auto-link-agent";
import { getInternalSecret } from "@/lib/internal-auth";
import {
  INSTAGRAM_GRAPH_BASE,
  INSTAGRAM_GRAPH_VERSION,
  exchangeForLongLivedToken,
  exchangeInstagramCodeForToken,
  subscribeInstagramWebhooks,
} from "@/lib/instagram-official";

export const dynamic = "force-dynamic";

const STATE_TTL_MS = 15 * 60 * 1000;

function resolveStateSecret(): string {
  return (
    getInternalSecret() ||
    (process.env.INSTAGRAM_APP_SECRET || "").trim() ||
    (process.env.AUTH_SECRET || "").trim()
  );
}

function verifyOAuthState(
  rawState: string | null,
  secret: string,
): { ok: true; clientId: string } | { ok: false; reason: string } {
  if (!rawState || !secret) return { ok: false, reason: "missing_state" };
  const parts = rawState.split(".");
  if (parts.length !== 2) return { ok: false, reason: "malformed_state" };
  const [encoded, providedSig] = parts;
  if (!encoded || !providedSig) return { ok: false, reason: "malformed_state" };

  const expectedSig = crypto.createHmac("sha256", secret).update(encoded, "utf8").digest("base64url");
  const bufA = Buffer.from(providedSig, "utf8");
  const bufB = Buffer.from(expectedSig, "utf8");
  if (bufA.length !== bufB.length || !crypto.timingSafeEqual(bufA, bufB)) {
    return { ok: false, reason: "invalid_signature" };
  }

  try {
    const parsed = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8")) as {
      clientId?: unknown;
      ts?: unknown;
    };
    const clientId = typeof parsed.clientId === "string" ? parsed.clientId.trim() : "";
    const ts = typeof parsed.ts === "number" ? parsed.ts : 0;
    if (!clientId) return { ok: false, reason: "missing_client_id" };
    if (!Number.isFinite(ts) || Date.now() - ts > STATE_TTL_MS || ts > Date.now() + 60_000) {
      return { ok: false, reason: "state_expired" };
    }
    return { ok: true, clientId };
  } catch {
    return { ok: false, reason: "invalid_payload" };
  }
}

async function resolveRedirectUri(req: NextRequest): Promise<string> {
  const explicit = (process.env.INSTAGRAM_OAUTH_REDIRECT_URI || "").trim();
  if (explicit) return explicit;

  if (supabaseAdmin) {
    try {
      const { data } = await supabaseAdmin
        .from("app_settings")
        .select("value")
        .eq("key", "public_url")
        .maybeSingle();
      const val = typeof data?.value === "string" ? data.value.trim().replace(/\/+$/, "") : "";
      if (val && /^https?:\/\//i.test(val) && !val.includes("localhost")) {
        return `${val}/api/instagram/oauth/callback`;
      }
    } catch {
      // fallback abaixo
    }
  }

  const envUrl = (process.env.NEXT_PUBLIC_APP_URL || "").trim().replace(/\/+$/, "");
  if (envUrl && /^https?:\/\//i.test(envUrl) && !envUrl.includes("localhost")) {
    return `${envUrl}/api/instagram/oauth/callback`;
  }
  return `${req.nextUrl.origin}/api/instagram/oauth/callback`;
}

function redirectWithError(req: NextRequest, code: string, detail?: string): NextResponse {
  const target = new URL("/whatsapp", req.nextUrl.origin);
  target.searchParams.set("tab", "instagram");
  target.searchParams.set("oauth_error", code);
  if (detail) target.searchParams.set("detail", detail.slice(0, 180));
  return NextResponse.redirect(target);
}

function isMissingColumnError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const e = err as { code?: unknown; message?: unknown };
  return String(e.code || "") === "42703" || String(e.code || "") === "PGRST204";
}

function sanitizeUsernameSlug(raw: string): string {
  return String(raw || "")
    .trim()
    .toLowerCase()
    .replace(/^@+/, "")
    .replace(/[^a-z0-9._-]/g, "")
    .slice(0, 40);
}

export async function GET(req: NextRequest): Promise<NextResponse> {
  const sp = req.nextUrl.searchParams;
  const oauthError = sp.get("error");
  if (oauthError) {
    return redirectWithError(req, oauthError, sp.get("error_description") || undefined);
  }

  const code = (sp.get("code") || "").trim();
  const state = sp.get("state");
  const appId = (process.env.INSTAGRAM_APP_ID || "").trim();
  const appSecret = (process.env.INSTAGRAM_APP_SECRET || "").trim();

  if (!appId || !appSecret) {
    return redirectWithError(req, "not_configured");
  }
  if (!code) {
    return redirectWithError(req, "missing_code");
  }
  if (!supabaseAdmin) {
    return redirectWithError(req, "db_unavailable");
  }

  const stateCheck = verifyOAuthState(state, resolveStateSecret());
  if (!stateCheck.ok) {
    return redirectWithError(req, stateCheck.reason);
  }

  // Se houver sessão ativa no navegador, garante que é o mesmo tenant do state
  const currentAuth = await requireClientId(req);
  if (currentAuth.ok && currentAuth.clientId !== stateCheck.clientId) {
    return redirectWithError(req, "tenant_mismatch");
  }

  const clientId = stateCheck.clientId;
  const redirectUri = await resolveRedirectUri(req);

  // 1) Troca code -> short-lived token (1h)
  const shortRes = await exchangeInstagramCodeForToken({
    clientId: appId,
    clientSecret: appSecret,
    redirectUri,
    code,
  });
  if (!shortRes.ok) {
    return redirectWithError(req, "token_exchange_failed", shortRes.error);
  }

  // 2) Troca short-lived -> long-lived token (60 dias)
  const longRes = await exchangeForLongLivedToken({
    shortLivedToken: shortRes.accessToken,
    clientSecret: appSecret,
  });
  if (!longRes.ok) {
    return redirectWithError(req, "long_token_failed", longRes.error);
  }

  // 3) Busca perfil próprio (`id, user_id, username, name`)
  let igAccountId = shortRes.userId;
  let igUsername = "";
  try {
    const meUrl = new URL(`${INSTAGRAM_GRAPH_BASE}/${INSTAGRAM_GRAPH_VERSION}/me`);
    meUrl.searchParams.set("fields", "id,user_id,username,name,account_type");
    const meRes = await fetch(meUrl.toString(), {
      method: "GET",
      headers: { Authorization: `Bearer ${longRes.accessToken}` },
      signal: AbortSignal.timeout(12_000),
    });
    const meJson = (await meRes.json().catch(() => null)) as Record<string, unknown> | null;
    if (meRes.ok && meJson) {
      const userId = typeof meJson.user_id === "string" || typeof meJson.user_id === "number"
        ? String(meJson.user_id).trim()
        : "";
      const id = typeof meJson.id === "string" || typeof meJson.id === "number"
        ? String(meJson.id).trim()
        : "";
      const username = typeof meJson.username === "string" ? meJson.username.trim() : "";
      if (userId) igAccountId = userId;
      else if (id) igAccountId = id;
      if (username) igUsername = sanitizeUsernameSlug(username);
    }
  } catch {
    // Segue com shortRes.userId caso /me oscile
  }

  // 4) Inscreve webhooks da conta no Meta App (não-fatal caso ainda falte review/role)
  await subscribeInstagramWebhooks({
    accessToken: longRes.accessToken,
    graphVersion: INSTAGRAM_GRAPH_VERSION,
  }).catch(() => null);

  // 5) Resolve instance_name estável (`ig_<username>`) preservando config existente do mesmo tenant
  const baseName = igUsername ? `ig_${igUsername}` : `ig_${igAccountId.slice(-10)}`;
  let instanceName = baseName;

  const { data: existingByAccount } = await supabaseAdmin
    .from("channel_connections")
    .select("instance_name, client_id, provider_config, agent_id")
    .eq("client_id", clientId)
    .eq("provider", "instagram_official")
    .eq("provider_config->>ig_account_id", igAccountId)
    .maybeSingle();

  let existingConfig: Record<string, unknown> = {};
  if (existingByAccount?.instance_name) {
    instanceName = existingByAccount.instance_name;
    existingConfig =
      existingByAccount.provider_config && typeof existingByAccount.provider_config === "object"
        ? (existingByAccount.provider_config as Record<string, unknown>)
        : {};
  } else {
    const { data: conflict } = await supabaseAdmin
      .from("channel_connections")
      .select("client_id, provider_config")
      .eq("instance_name", instanceName)
      .maybeSingle();

    if (conflict && conflict.client_id && conflict.client_id !== clientId) {
      instanceName = `${baseName}_${clientId.slice(0, 6)}`;
    } else if (conflict && conflict.client_id === clientId && conflict.provider_config) {
      existingConfig = conflict.provider_config as Record<string, unknown>;
    }
  }

  const isCreatingNewConnection = !existingByAccount && Object.keys(existingConfig).length === 0;
  if (isCreatingNewConnection) {
    const isAdminTenant = await isClientAdminCached(clientId).catch(() => false);
    const instDenied = await assertTenantCanCreateInstance(clientId, isAdminTenant);
    if (instDenied) {
      return redirectWithError(req, "instance_limit");
    }
  }

  const verifyToken =
    typeof existingConfig.verify_token === "string" && existingConfig.verify_token.trim()
      ? existingConfig.verify_token.trim()
      : (process.env.INSTAGRAM_WEBHOOK_VERIFY_TOKEN || "").trim() ||
        `ig_verify_${crypto.randomBytes(12).toString("hex")}`;

  const nextProviderConfig: Record<string, unknown> = {
    ...existingConfig,
    ig_account_id: igAccountId,
    ig_username: igUsername || (typeof existingConfig.ig_username === "string" ? existingConfig.ig_username : null),
    access_token: longRes.accessToken,
    token_issued_at: longRes.issuedAt,
    token_expires_at: longRes.expiresAt,
    verify_token: verifyToken,
    graph_version: INSTAGRAM_GRAPH_VERSION,
    enabled: existingConfig.enabled === false ? false : true,
    outreach_mode:
      existingConfig.outreach_mode === "browser_worker" ? "browser_worker" : "assisted_1click",
  };

  const fullRow: Record<string, unknown> = {
    instance_name: instanceName,
    client_id: clientId,
    provider: "instagram_official",
    channel: "instagram",
    status: "open",
    provider_config: nextProviderConfig,
  };

  let { error: upsertErr } = await supabaseAdmin
    .from("channel_connections")
    .upsert(fullRow, { onConflict: "instance_name" });

  if (upsertErr && isMissingColumnError(upsertErr)) {
    const fallbackRow = { ...fullRow };
    delete fallbackRow.channel;
    const retry = await supabaseAdmin
      .from("channel_connections")
      .upsert(fallbackRow, { onConflict: "instance_name" });
    upsertErr = retry.error;
  }

  if (upsertErr) {
    return redirectWithError(req, "save_failed", upsertErr.message);
  }

  invalidateChannelCache(instanceName);

  // 6) Vincula automaticamente ao agente padrão sem jamais desvincular WhatsApp
  await autoLinkAgentOnConnect(instanceName).catch(() => null);

  const okUrl = new URL("/whatsapp", req.nextUrl.origin);
  okUrl.searchParams.set("tab", "instagram");
  okUrl.searchParams.set("connected", "1");
  return NextResponse.redirect(okUrl);
}
