/**
 * GET /api/instagram/oauth
 * Inicia o fluxo oficial Meta Instagram API with Instagram Login (1-Clique).
 *
 * - Exige sessão autenticada (`requireClientId`).
 * - Gera `state` assinado HMAC-SHA256 com `{ clientId, nonce, ts }`.
 * - Com `?mode=json` devolve `{ ok, configured, authorizeUrl?, error? }`.
 * - Sem `?mode=json` redireciona direto para `https://www.instagram.com/oauth/authorize`.
 */

import crypto from "node:crypto";
import { NextRequest, NextResponse } from "next/server";
import { requireClientId } from "@/lib/tenant";
import { assertTenantCanCreateInstance } from "@/lib/saas-limits";
import { supabaseAdmin } from "@/lib/supabase_admin";
import { buildInstagramOAuthUrl } from "@/lib/instagram-official";
import { getInternalSecret } from "@/lib/internal-auth";

export const dynamic = "force-dynamic";

function resolveStateSecret(): string {
  return (
    getInternalSecret() ||
    (process.env.INSTAGRAM_APP_SECRET || "").trim() ||
    (process.env.AUTH_SECRET || "").trim()
  );
}

function signOAuthState(payload: { clientId: string; nonce: string; ts: number }, secret: string): string {
  const encoded = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const sig = crypto.createHmac("sha256", secret).update(encoded, "utf8").digest("base64url");
  return `${encoded}.${sig}`;
}

async function resolvePublicOrigin(req: NextRequest): Promise<string> {
  const explicitRedirect = (process.env.INSTAGRAM_OAUTH_REDIRECT_URI || "").trim();
  if (explicitRedirect) {
    try {
      return new URL(explicitRedirect).origin;
    } catch {
      // ignora URL inválida
    }
  }

  if (supabaseAdmin) {
    try {
      const { data } = await supabaseAdmin
        .from("app_settings")
        .select("value")
        .eq("key", "public_url")
        .maybeSingle();
      const val = typeof data?.value === "string" ? data.value.trim().replace(/\/+$/, "") : "";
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

export async function GET(req: NextRequest): Promise<NextResponse> {
  const auth = await requireClientId(req);
  if (!auth.ok) return auth.response;

  const isJsonMode = req.nextUrl.searchParams.get("mode") === "json";

  if (supabaseAdmin) {
    const { data: existingIg } = await supabaseAdmin
      .from("channel_connections")
      .select("id")
      .eq("client_id", auth.clientId)
      .eq("provider", "instagram_official")
      .limit(1);
    if (!Array.isArray(existingIg) || existingIg.length === 0) {
      const instDenied = await assertTenantCanCreateInstance(auth.clientId, auth.isAdmin);
      if (instDenied) {
        if (isJsonMode) return instDenied;
        const limitUrl = new URL("/whatsapp?tab=instagram&oauth_error=instance_limit", req.nextUrl.origin);
        return NextResponse.redirect(limitUrl);
      }
    }
  }
  const appId = (process.env.INSTAGRAM_APP_ID || "").trim();
  const appSecret = (process.env.INSTAGRAM_APP_SECRET || "").trim();

  if (!appId || !appSecret) {
    const errorMsg =
      "Configure INSTAGRAM_APP_ID e INSTAGRAM_APP_SECRET no ambiente para usar o Login Oficial 1-Clique, ou conecte manualmente via credenciais Dev/Tester.";
    if (isJsonMode) {
      return NextResponse.json({
        ok: false,
        configured: false,
        error: errorMsg,
      });
    }
    const fallbackUrl = new URL("/whatsapp?tab=instagram&oauth_error=not_configured", req.nextUrl.origin);
    return NextResponse.redirect(fallbackUrl);
  }

  const stateSecret = resolveStateSecret();
  if (!stateSecret) {
    return NextResponse.json(
      { ok: false, configured: false, error: "Segredo de assinatura OAuth indisponível no servidor." },
      { status: 500 },
    );
  }

  const explicitRedirectUri = (process.env.INSTAGRAM_OAUTH_REDIRECT_URI || "").trim();
  const origin = await resolvePublicOrigin(req);
  const redirectUri = explicitRedirectUri || `${origin}/api/instagram/oauth/callback`;

  const state = signOAuthState(
    {
      clientId: auth.clientId,
      nonce: crypto.randomBytes(16).toString("hex"),
      ts: Date.now(),
    },
    stateSecret,
  );

  const authorizeUrl = buildInstagramOAuthUrl({
    clientId: appId,
    redirectUri,
    state,
  });

  if (isJsonMode) {
    return NextResponse.json({
      ok: true,
      configured: true,
      authorizeUrl,
      redirectUri,
    });
  }

  return NextResponse.redirect(authorizeUrl);
}
