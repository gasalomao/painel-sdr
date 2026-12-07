import { NextRequest, NextResponse } from "next/server";
import {
  findClientByEmail,
  verifyPassword,
  signSession,
  createAuthSession,
  SESSION_COOKIE,
  SESSION_TTL,
} from "@/lib/auth";
import {
  clearAuthAttempts,
  isAuthKeyBlocked,
  recordAuthAttempt,
  resolveTrustedClientIp,
} from "@/lib/auth-rate-limit";
import { randomUUID } from "crypto";

// Rate limit login: 10 tentativas por janela de 15 min (independente por email e por IP+email, + teto por IP).
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const LOGIN_MAX_ATTEMPTS = 10;
const LOGIN_IP_MAX_ATTEMPTS = 30;

export const dynamic = "force-dynamic";

/**
 * POST /api/auth/login
 * Body: { email, password }
 * Define cookie httpOnly se sucesso. Retorna { ok, isAdmin } pra UI redirecionar.
 */
export async function POST(req: NextRequest) {
  try {
    const { email, password } = await req.json().catch(() => ({}));
    if (!email || !password) {
      return NextResponse.json({ ok: false, error: "Email e senha obrigatórios." }, { status: 400 });
    }

    const normalizedEmail = String(email).trim().toLowerCase();
    const clientIp = resolveTrustedClientIp(req);
    const emailKey = `login:email:${normalizedEmail}`;
    const pairKey = `login:pair:${clientIp}|${normalizedEmail}`;
    const ipKey = `login:ip:${clientIp}`;
    const now = Date.now();

    const [emailPre, pairPre, ipPre] = await Promise.all([
      isAuthKeyBlocked(emailKey, LOGIN_MAX_ATTEMPTS, LOGIN_WINDOW_MS, now),
      isAuthKeyBlocked(pairKey, LOGIN_MAX_ATTEMPTS, LOGIN_WINDOW_MS, now),
      isAuthKeyBlocked(ipKey, LOGIN_IP_MAX_ATTEMPTS, LOGIN_WINDOW_MS, now),
    ]);
    const preBlocked = [emailPre, pairPre, ipPre].find((r) => r.blocked);
    if (preBlocked) {
      return NextResponse.json(
        { ok: false, error: "Muitas tentativas. Tente novamente em alguns minutos." },
        {
          status: 429,
          headers: preBlocked.retryAfterSec
            ? { "Retry-After": String(preBlocked.retryAfterSec) }
            : undefined,
        },
      );
    }

    const [emailHit, pairHit, ipHit] = await Promise.all([
      recordAuthAttempt(emailKey, LOGIN_MAX_ATTEMPTS, LOGIN_WINDOW_MS, now),
      recordAuthAttempt(pairKey, LOGIN_MAX_ATTEMPTS, LOGIN_WINDOW_MS, now),
      recordAuthAttempt(ipKey, LOGIN_IP_MAX_ATTEMPTS, LOGIN_WINDOW_MS, now),
    ]);
    const hitBlocked = [emailHit, pairHit, ipHit].find((r) => !r.allowed);
    if (hitBlocked) {
      return NextResponse.json(
        { ok: false, error: "Muitas tentativas. Tente novamente em alguns minutos." },
        {
          status: 429,
          headers: hitBlocked.retryAfterSec
            ? { "Retry-After": String(hitBlocked.retryAfterSec) }
            : undefined,
        },
      );
    }

    const client = await findClientByEmail(normalizedEmail);
    // Mensagem genérica de propósito — evita enumeração de emails.
    if (!client || !client.password_hash || !(await verifyPassword(String(password), client.password_hash))) {
      return NextResponse.json({ ok: false, error: "Credenciais inválidas." }, { status: 401 });
    }

    // Sucesso limpa os contadores deste email e par IP+email
    await clearAuthAttempts([emailKey, pairKey]);
    if (!client.is_active) {
      return NextResponse.json({ ok: false, error: "Conta desativada. Fale com o administrador." }, { status: 403 });
    }

    // Cria o ID da sessão e gera o JWT final
    const sessionId = randomUUID();
    const token = await signSession({
      sessionId,
      clientId: client.id,
      actorId: client.id,
      email: client.email,
      name: client.name,
      isAdmin: client.is_admin,
      impersonating: false,
      features: client.features || {},
    });

    // Grava no banco com o Hash do token FINAL
    await createAuthSession({
      id: sessionId,
      clientId: client.id,
      actorId: client.id,
      token: token,
      userAgent: req.headers.get("user-agent") || undefined,
      ip: clientIp !== "local" && clientIp !== "untrusted-proxy" ? clientIp : undefined,
    });

    const res = NextResponse.json({
      ok: true,
      isAdmin: client.is_admin,
      name: client.name,
      features: client.features || {},
    });
    res.cookies.set(SESSION_COOKIE, token, {
      httpOnly: true,
      sameSite: "lax",
      secure: process.env.NODE_ENV === "production",
      path: "/",
      maxAge: SESSION_TTL,
    });
    return res;
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    console.error("[auth/login] erro:", message);
    return NextResponse.json({ ok: false, error: "Erro interno" }, { status: 500 });
  }
}
