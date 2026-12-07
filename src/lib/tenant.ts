/**
 * Helpers de multi-tenancy — usados em TODAS as rotas API pra obter o
 * `client_id` do request e blindar queries do Supabase contra cross-tenant
 * leak.
 *
 * Padrão de uso numa rota:
 *
 *   import { requireClientId } from "@/lib/tenant";
 *
 *   export async function GET(req: NextRequest) {
 *     const ctx = await requireClientId(req);
 *     if (!ctx.ok) return ctx.response;
 *     const { clientId } = ctx;
 *     // ... .from("leads").select("*").eq("client_id", clientId)
 *   }
 *
 * Pra webhooks (sem cookie de sessão), usa `clientIdFromInstance(name)`
 * que faz lookup em channel_connections.
 */

import { NextRequest, NextResponse } from "next/server";
import { SESSION_COOKIE, verifySession, type SessionClaims } from "@/lib/auth-edge";
import { isSessionLiveStrict } from "@/lib/auth";
import { supabaseAdmin } from "@/lib/supabase_admin";
export {
  isRealAdminActor,
  invalidateAdminActorCache,
  type AdminActorContext,
} from "@/lib/admin-actor";

export type TenantContext =
  | { ok: true; clientId: string; isAdmin: boolean; impersonating: boolean; claims: SessionClaims }
  | { ok: false; response: NextResponse };

async function isClientRowActiveStrict(clientId: string, requireAdmin = false): Promise<boolean> {
  const cleanId = clientId.trim();
  if (!cleanId || !supabaseAdmin) return false;
  try {
    const { data, error } = await supabaseAdmin
      .from("clients")
      .select("id, is_active, is_admin")
      .eq("id", cleanId)
      .maybeSingle();
    if (error || !data) return false;
    const row = data as { is_active?: boolean | null; is_admin?: boolean | null };
    if (row.is_active !== true) return false;
    if (requireAdmin && row.is_admin !== true) return false;
    return true;
  } catch {
    return false;
  }
}

/**
 * Obtém o `client_id` da sessão. Retorna `{ ok: false, response }` com 401/403
 * se não autenticado, sessão revogada, ou conta/ator desativado (fail-closed).
 */
export async function requireClientId(req: NextRequest): Promise<TenantContext> {
  const token = req.cookies.get(SESSION_COOKIE)?.value;
  if (!token) {
    return { ok: false, response: NextResponse.json({ error: "Não autenticado" }, { status: 401 }) };
  }
  const claims = await verifySession(token);
  const clientId = typeof claims?.clientId === "string" ? claims.clientId.trim() : "";
  const sessionId = typeof claims?.sessionId === "string" ? claims.sessionId.trim() : "";
  if (!claims || !clientId || !sessionId) {
    return { ok: false, response: NextResponse.json({ error: "Sessão inválida" }, { status: 401 }) };
  }

  const impersonating = Boolean(claims.impersonating);
  const actorId = typeof claims.actorId === "string" ? claims.actorId.trim() : "";

  if (impersonating && !actorId) {
    return { ok: false, response: NextResponse.json({ error: "Sessão de impersonação inválida" }, { status: 401 }) };
  }

  const [sessionLive, clientActive, actorActive] = await Promise.all([
    isSessionLiveStrict(sessionId, token),
    isClientRowActiveStrict(clientId, false),
    impersonating
      ? isClientRowActiveStrict(actorId, true)
      : actorId && actorId !== clientId
        ? isClientRowActiveStrict(actorId, false)
        : Promise.resolve(true),
  ]);

  if (!sessionLive) {
    return { ok: false, response: NextResponse.json({ error: "Sessão inválida" }, { status: 401 }) };
  }
  if (!actorActive) {
    return { ok: false, response: NextResponse.json({ error: "Sessão revogada ou ator inválido" }, { status: 401 }) };
  }
  if (!clientActive) {
    return { ok: false, response: NextResponse.json({ error: "Conta desativada" }, { status: 403 }) };
  }

  return {
    ok: true,
    clientId,
    isAdmin: !!claims.isAdmin && !impersonating,
    impersonating,
    claims,
  };
}

/**
 * Versão soft de requireClientId — retorna null se não autenticado em vez de
 * erro. Útil pra rotas que aceitam request anônimo mas QUEREM filtrar se
 * autenticado (ex: dashboards públicos).
 */
export async function getClientIdFromRequest(req: NextRequest): Promise<string | null> {
  const ctx = await requireClientId(req);
  return ctx.ok ? ctx.clientId : null;
}

/**
 * Lookup do client_id pelo nome da instância de WhatsApp. Usado em webhooks
 * (Evolution não manda cookie da sessão — só o nome da instância). Cache
 * leve em memória pra evitar 1 query Supabase por mensagem.
 */
const INSTANCE_CACHE = new Map<string, { clientId: string | null; at: number }>();
const INSTANCE_CACHE_TTL = 60_000; // 1 minuto

export async function isInstanceOwnedByClient(instanceName: string, clientId: string): Promise<boolean> {
  if (!instanceName?.trim() || !clientId?.trim() || !supabaseAdmin) return false;
  const { data, error } = await supabaseAdmin
    .from("channel_connections")
    .select("instance_name")
    .eq("instance_name", instanceName.trim())
    .eq("client_id", clientId)
    .maybeSingle();
  return !error && !!data?.instance_name;
}

export async function clientIdFromInstance(instanceName: string): Promise<string | null> {
  if (!instanceName || !supabaseAdmin) return null;
  const cached = INSTANCE_CACHE.get(instanceName);
  if (cached && Date.now() - cached.at < INSTANCE_CACHE_TTL) return cached.clientId;

  const { data } = await supabaseAdmin
    .from("channel_connections")
    .select("client_id")
    .eq("instance_name", instanceName)
    .maybeSingle();
  const clientId = (data?.client_id as string) || null;
  INSTANCE_CACHE.set(instanceName, { clientId, at: Date.now() });
  return clientId;
}

/** Invalida o cache (chamado quando a UI faz vínculo/troca de instância). */
export function invalidateInstanceCache(instanceName?: string) {
  if (instanceName) INSTANCE_CACHE.delete(instanceName);
  else INSTANCE_CACHE.clear();
}

/** Cliente "Default" — onde caem dados pré-multi-tenant e fallback. */
export const DEFAULT_CLIENT_ID = "00000000-0000-0000-0000-000000000001";
