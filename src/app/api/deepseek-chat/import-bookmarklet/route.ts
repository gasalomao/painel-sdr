/**
 * POST /api/deepseek-chat/import-bookmarklet
 *
 * Recebe o userToken do chat.deepseek.com vindo de um bookmarklet (cross-
 * origin). Autenticado por `importCode` de uso único e TTL curto (15 min) —
 * é o que substitui o cookie de sessão, já que a request vem da aba do
 * chat.deepseek.com (não compartilha cookies com o painel).
 *
 * CORS: aberto pra qualquer origem. SEGURO porque a request precisa:
 *   1) Conhecer um importCode válido (gerado no painel logado como admin).
 *   2) Antes do TTL expirar.
 *   3) Em uma única tentativa (o code é destruído na PRIMEIRA tentativa).
 *
 * Content-Type: aceita text/plain pra evitar preflight (mode:no-cors do
 * bookmarklet — assim o browser não bloqueia a request por CORS de POST JSON).
 */

import { NextRequest, NextResponse } from "next/server";
import { consumeImportCode, consumeSubscription } from "@/lib/deepseek-chat-manager";
import { checkTenantRateLimit } from "@/lib/saas-limits";

function getAllowedOrigins(req: NextRequest): Set<string> {
  const allowed = new Set<string>(["https://chat.deepseek.com", req.nextUrl.origin]);
  const appUrl = process.env.NEXT_PUBLIC_APP_URL?.trim();
  if (appUrl) {
    try {
      allowed.add(new URL(appUrl).origin);
    } catch {}
  }
  return allowed;
}

function resolveCorsHeaders(req: NextRequest): { allowed: boolean; headers: Record<string, string> } {
  const origin = req.headers.get("origin")?.trim() || "";
  const allowedOrigins = getAllowedOrigins(req);
  const allowed = Boolean(origin && allowedOrigins.has(origin));
  const headers: Record<string, string> = {
    "Vary": "Origin",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
  };
  if (allowed) {
    headers["Access-Control-Allow-Origin"] = origin;
  }
  return { allowed, headers };
}

export async function OPTIONS(req: NextRequest) {
  const cors = resolveCorsHeaders(req);
  if (!cors.allowed) {
    return new Response(null, { status: 403, headers: cors.headers });
  }
  return new Response(null, { status: 204, headers: cors.headers });
}

export async function POST(req: NextRequest) {
  const cors = resolveCorsHeaders(req);
  if (!cors.allowed) {
    return NextResponse.json(
      { success: false, error: "Origem não autorizada." },
      { status: 403, headers: cors.headers }
    );
  }

  const ip =
    req.headers.get("cf-connecting-ip")?.trim() ||
    req.headers.get("x-real-ip")?.trim() ||
    req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ||
    "unknown";
  const rl = checkTenantRateLimit(`ds_import:${ip}`, 15, 60_000);
  if (!rl.allowed) {
    return NextResponse.json(
      { success: false, error: "Muitas tentativas. Aguarde um minuto." },
      {
        status: 429,
        headers: {
          ...cors.headers,
          ...(rl.retryAfterSec ? { "Retry-After": String(rl.retryAfterSec) } : {}),
        },
      }
    );
  }

  try {
    // Aceita text/plain (sem preflight) OU application/json (alguns clientes).
    let parsedBody: unknown;
    try { parsedBody = await req.json(); }
    catch { parsedBody = JSON.parse((await req.text()).trim()); }
    const body =
      parsedBody && typeof parsedBody === "object" && !Array.isArray(parsedBody)
        ? (parsedBody as Record<string, unknown>)
        : {};
    const code = String(body.code || "").trim();
    const subscription = String(body.subscription || "").trim();
    const token = String(body.token || "").trim();

    // Rate limit secundário por recurso (code/subscription), imune à rotação de headers de IP.
    if (subscription) {
      const subLimit = checkTenantRateLimit(`ds_import:sub:${subscription.slice(0, 128)}`, 10, 60_000);
      if (!subLimit.allowed) {
        return NextResponse.json(
          { success: false, error: "Muitas tentativas para esta assinatura. Aguarde um minuto." },
          {
            status: 429,
            headers: {
              ...cors.headers,
              ...(subLimit.retryAfterSec ? { "Retry-After": String(subLimit.retryAfterSec) } : {}),
            },
          },
        );
      }
    } else if (code) {
      const codeLimit = checkTenantRateLimit(`ds_import:code:${code.toUpperCase().slice(0, 64)}`, 10, 60_000);
      if (!codeLimit.allowed) {
        return NextResponse.json(
          { success: false, error: "Muitas tentativas para este código. Aguarde um minuto." },
          {
            status: 429,
            headers: {
              ...cors.headers,
              ...(codeLimit.retryAfterSec ? { "Retry-After": String(codeLimit.retryAfterSec) } : {}),
            },
          },
        );
      }
    }

    if (!token) {
      return NextResponse.json({ success: false, error: "token obrigatório." }, {
        status: 400, headers: cors.headers,
      });
    }
    // Subscription tem precedência (userscript Tampermonkey — multi-uso). Code
    // é fallback pro bookmarklet de uso único.
    if (subscription) {
      const r = consumeSubscription(subscription, token);
      return NextResponse.json({ success: true, added: r.added, tokenId: r.tokenId }, { headers: cors.headers });
    }
    if (!code) {
      return NextResponse.json({ success: false, error: "code ou subscription obrigatório." }, {
        status: 400, headers: cors.headers,
      });
    }
    const t = consumeImportCode(code, token);
    return NextResponse.json({ success: true, added: true, token: t }, { headers: cors.headers });
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    return NextResponse.json(
      { success: false, error: message },
      { status: 400, headers: cors.headers },
    );
  }
}
