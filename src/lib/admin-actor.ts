/**
 * Camada de permissão para configuração de modelos de IA (`isRealAdminActor`).
 *
 * Diferença arquitetural crítica vs `ctx.isAdmin`:
 * - `ctx.isAdmin` (em `tenant.ts`) permanece `false` durante impersonation para
 *   preservar o isolamento de `/admin/*`, `saas-policy.ts`, limites de plano e
 *   o comportamento testado em `admin-impersonation.test.ts`.
 * - `isRealAdminActor(ctx)` identifica quando o ator humano operando a sessão é
 *   um administrador real ativo — tanto em sessão admin normal quanto durante
 *   impersonation de um cliente — permitindo configurar modelos de IA daquele
 *   cliente sem jamais liberar escolha de modelo para clientes comuns.
 */

import { supabaseAdmin } from "@/lib/supabase_admin";
import type { SessionClaims } from "@/lib/auth-edge";

export const ADMIN_ACTOR_CACHE_TTL_MS = 30_000;
const ADMIN_ACTOR_CACHE_MAX_ENTRIES = 500;

export interface AdminActorContext {
  isAdmin?: boolean;
  impersonating?: boolean;
  actorId?: string | null;
  claims?: Partial<Pick<SessionClaims, "actorId" | "isAdmin" | "impersonating">> | null;
}

const ADMIN_ACTOR_CACHE = new Map<string, { allowed: boolean; expiresAt: number }>();

function setAdminActorCache(actorId: string, allowed: boolean, now = Date.now()): void {
  for (const [k, entry] of ADMIN_ACTOR_CACHE.entries()) {
    if (entry.expiresAt <= now) ADMIN_ACTOR_CACHE.delete(k);
  }
  if (ADMIN_ACTOR_CACHE.has(actorId)) {
    ADMIN_ACTOR_CACHE.delete(actorId);
  }
  while (ADMIN_ACTOR_CACHE.size >= ADMIN_ACTOR_CACHE_MAX_ENTRIES) {
    const oldest = ADMIN_ACTOR_CACHE.keys().next().value;
    if (!oldest) break;
    ADMIN_ACTOR_CACHE.delete(oldest);
  }
  ADMIN_ACTOR_CACHE.set(actorId, {
    allowed,
    expiresAt: now + ADMIN_ACTOR_CACHE_TTL_MS,
  });
}

/**
 * Invalida o cache em memória de validação de ator admin.
 * Chamar sempre que `is_admin` ou `is_active` de um cliente/admin for alterado.
 */
export function invalidateAdminActorCache(clientId?: string): void {
  const clean = typeof clientId === "string" ? clientId.trim() : "";
  if (clean) {
    ADMIN_ACTOR_CACHE.delete(clean);
    return;
  }
  ADMIN_ACTOR_CACHE.clear();
}

/**
 * Retorna `true` estritamente quando:
 *   1. `(ctx.isAdmin && !ctx.impersonating)` — admin em sessão normal, OU
 *   2. `(ctx.impersonating && actorId)` confirmado no banco (`clients` onde
 *      `id = actorId`) com `is_admin === true && is_active === true`
 *      (com cache em memória TTL 30s).
 *
 * Falha fechado (`false`) em erro de banco, ausência de `actorId`, admin
 * revogado/inativo ou cliente comum.
 */
export async function isRealAdminActor(
  ctx: AdminActorContext | null | undefined,
): Promise<boolean> {
  if (!ctx) return false;

  const impersonating = Boolean(ctx.impersonating);
  if (Boolean(ctx.isAdmin) && !impersonating) {
    return true;
  }

  if (!impersonating) {
    return false;
  }

  const rawActorId = ctx.claims?.actorId ?? ctx.actorId;
  const actorId = typeof rawActorId === "string" ? rawActorId.trim() : "";
  if (!actorId) {
    return false;
  }

  const now = Date.now();
  const cached = ADMIN_ACTOR_CACHE.get(actorId);
  if (cached && now < cached.expiresAt) {
    return cached.allowed;
  }
  if (cached) {
    ADMIN_ACTOR_CACHE.delete(actorId);
  }

  if (!supabaseAdmin) {
    return false;
  }

  try {
    const { data, error } = await supabaseAdmin
      .from("clients")
      .select("id, is_admin, is_active")
      .eq("id", actorId)
      .maybeSingle();

    if (error) {
      return false;
    }

    const allowed = Boolean(data && data.is_admin === true && data.is_active === true);
    setAdminActorCache(actorId, allowed, now);
    return allowed;
  } catch {
    return false;
  }
}
