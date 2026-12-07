import { NextRequest, NextResponse } from "next/server";
import {
  SESSION_COOKIE,
  verifySession,
  isSessionLiveStrict,
  findClientById,
  hashPassword,
  verifyPassword,
  revokeAllClientSessions,
} from "@/lib/auth";
import {
  clearAuthAttempts,
  isAuthKeyBlocked,
  recordAuthAttempt,
  resolveTrustedClientIp,
} from "@/lib/auth-rate-limit";
import { supabaseAdmin } from "@/lib/supabase_admin";

const CHANGE_PW_WINDOW_MS = 15 * 60 * 1000;
const CHANGE_PW_MAX_FAILURES = 5;

export const dynamic = "force-dynamic";

/**
 * POST /api/auth/change-password
 * Body: { currentPassword, newPassword }
 * Usuário troca a própria senha. Revoga todas as outras sessões — força
 * relogin em outros devices se a senha foi mudada por motivo de segurança.
 */
export async function POST(req: NextRequest) {
  const token = req.cookies.get(SESSION_COOKIE)?.value;
  if (!token) return NextResponse.json({ ok: false, error: "Não autenticado" }, { status: 401 });
  const claims = await verifySession(token);
  if (!claims || !(await isSessionLiveStrict(claims.sessionId, token))) {
    return NextResponse.json({ ok: false, error: "Sessão inválida" }, { status: 401 });
  }

  if (claims.impersonating) {
    return NextResponse.json({ ok: false, error: "Encerre o modo apresentação antes de alterar a senha." }, { status: 403 });
  }

  const actorId = (claims.actorId || claims.clientId || "").trim();
  if (!actorId) {
    return NextResponse.json({ ok: false, error: "Sessão inválida" }, { status: 401 });
  }

  const { currentPassword, newPassword } = await req.json().catch(() => ({}));
  if (!currentPassword || !newPassword) {
    return NextResponse.json({ ok: false, error: "Senha atual e nova senha obrigatórias." }, { status: 400 });
  }
  if (String(newPassword).length < 8) {
    return NextResponse.json({ ok: false, error: "Nova senha precisa ter no mínimo 8 caracteres." }, { status: 400 });
  }

  const clientIp = resolveTrustedClientIp(req);
  const actorKey = `chpw:actor:${actorId}`;
  const ipKey = `chpw:ip:${clientIp}`;
  const now = Date.now();

  const [actorPre, ipPre] = await Promise.all([
    isAuthKeyBlocked(actorKey, CHANGE_PW_MAX_FAILURES, CHANGE_PW_WINDOW_MS, now),
    isAuthKeyBlocked(ipKey, CHANGE_PW_MAX_FAILURES, CHANGE_PW_WINDOW_MS, now),
  ]);
  const blocked = actorPre.blocked ? actorPre : ipPre.blocked ? ipPre : null;
  if (blocked) {
    await revokeAllClientSessions(actorId).catch(() => {});
    return NextResponse.json(
      { ok: false, error: "Muitas tentativas incorretas. Sessões revogadas por segurança; tente novamente em alguns minutos." },
      {
        status: 429,
        headers: blocked.retryAfterSec
          ? { "Retry-After": String(blocked.retryAfterSec) }
          : undefined,
      },
    );
  }

  const client = await findClientById(actorId);
  if (!client || !client.password_hash || !(await verifyPassword(String(currentPassword), client.password_hash))) {
    await Promise.all([
      recordAuthAttempt(actorKey, CHANGE_PW_MAX_FAILURES, CHANGE_PW_WINDOW_MS, now),
      recordAuthAttempt(ipKey, CHANGE_PW_MAX_FAILURES, CHANGE_PW_WINDOW_MS, now),
    ]);
    return NextResponse.json({ ok: false, error: "Senha atual incorreta." }, { status: 403 });
  }

  await clearAuthAttempts([actorKey, ipKey]);

  if (!supabaseAdmin) return NextResponse.json({ ok: false, error: "DB indisponível" }, { status: 500 });
  const nextHash = await hashPassword(String(newPassword));
  const { error } = await supabaseAdmin
    .from("clients")
    .update({ password_hash: nextHash, updated_at: new Date().toISOString() })
    .eq("id", actorId);
  if (error) return NextResponse.json({ ok: false, error: error.message }, { status: 500 });

  // Revoga todas as outras sessões — preserva a sessão atual para não deslogar o usuário
  const jti = (claims as { jti?: string }).jti || claims.sessionId;
  await revokeAllClientSessions(actorId, { exceptJti: jti });

  return NextResponse.json({ ok: true });
}
