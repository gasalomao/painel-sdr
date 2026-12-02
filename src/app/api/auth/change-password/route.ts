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
import { supabaseAdmin } from "@/lib/supabase_admin";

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

  const { currentPassword, newPassword } = await req.json().catch(() => ({}));
  if (!currentPassword || !newPassword) {
    return NextResponse.json({ ok: false, error: "Senha atual e nova senha obrigatórias." }, { status: 400 });
  }
  if (String(newPassword).length < 8) {
    return NextResponse.json({ ok: false, error: "Nova senha precisa ter no mínimo 8 caracteres." }, { status: 400 });
  }

  const client = await findClientById(claims.actorId);
  if (!client || !client.password_hash || !(await verifyPassword(String(currentPassword), client.password_hash))) {
    return NextResponse.json({ ok: false, error: "Senha atual incorreta." }, { status: 403 });
  }

  if (!supabaseAdmin) return NextResponse.json({ ok: false, error: "DB indisponível" }, { status: 500 });
  const nextHash = await hashPassword(String(newPassword));
  const { error } = await supabaseAdmin
    .from("clients")
    .update({ password_hash: nextHash, updated_at: new Date().toISOString() })
    .eq("id", claims.actorId);
  if (error) return NextResponse.json({ ok: false, error: error.message }, { status: 500 });

  // Revoga todas as outras sessões — preserva a sessão atual para não deslogar o usuário
  const jti = (claims as { jti?: string }).jti || claims.sessionId;
  await revokeAllClientSessions(claims.actorId, { exceptJti: jti });

  return NextResponse.json({ ok: true });
}
