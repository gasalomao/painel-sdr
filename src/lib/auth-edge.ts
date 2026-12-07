/**
 * Auth helpers compatíveis com Edge Runtime (middleware.ts).
 *
 * Por que existe: middleware Next.js roda em V8 isolate (edge runtime) que
 * NÃO suporta `node:crypto` (pbkdf2, randomBytes etc). Aqui ficam só as
 * funções que dependem exclusivamente de Web APIs (jose usa Web Crypto).
 *
 * Coisas que NÃO podem entrar aqui:
 *   - import "crypto" (Node-only)
 *   - import "@/lib/supabase" (carrega @supabase/supabase-js que pode usar Buffer)
 *   - hashPassword / verifyPassword (precisam de pbkdf2)
 *
 * O arquivo Node-only (lib/auth.ts) RE-EXPORTA tudo daqui + adiciona o
 * resto. Use:
 *   - middleware.ts → "@/lib/auth-edge"
 *   - rotas API     → "@/lib/auth" (tudo)
 */

import { SignJWT, jwtVerify } from "jose";

export const SESSION_COOKIE = "sdr_session";
export const SESSION_TTL = 60 * 60 * 24 * 30; // 30 dias em segundos
const JWT_ALG = "HS256";

export type SessionClaims = {
  clientId: string;
  actorId: string;
  email: string;
  name: string;
  isAdmin: boolean;
  impersonating: boolean;
  features: Record<string, boolean>;
  sessionId: string;
};

async function deriveDomainSecret(raw: string, domain: string): Promise<Uint8Array> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(`painel-sdr:${domain}:v1:${raw}`),
  );
  return new Uint8Array(digest);
}

async function getSecret(): Promise<Uint8Array> {
  const authSecret = process.env.AUTH_SECRET;
  if (authSecret) return new TextEncoder().encode(authSecret);

  const serviceRole = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (serviceRole) return deriveDomainSecret(serviceRole, "jwt-session");

  throw new Error("AUTH_SECRET ou SUPABASE_SERVICE_ROLE_KEY ausente — não posso assinar/verificar JWTs.");
}

export async function getInternalSecretEdge(): Promise<string> {
  const explicit = process.env.INTERNAL_SECRET || process.env.AUTH_SECRET || "";
  if (explicit) return explicit;

  const serviceRole = process.env.SUPABASE_SERVICE_ROLE_KEY || "";
  if (!serviceRole) return "";

  const bytes = await deriveDomainSecret(serviceRole, "internal-auth");
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

export async function signSession(claims: SessionClaims): Promise<string> {
  const secret = await getSecret();
  return new SignJWT(claims as any)
    .setProtectedHeader({ alg: JWT_ALG })
    .setIssuedAt()
    .setExpirationTime(`${SESSION_TTL}s`)
    .sign(secret);
}

export function timingSafeEqualEdge(a: string, b: string): boolean {
  const enc = new TextEncoder();
  const ab = enc.encode(a);
  const bb = enc.encode(b);
  const len = Math.max(ab.length, bb.length);
  let diff = ab.length ^ bb.length;
  for (let i = 0; i < len; i++) {
    diff |= (ab[i] ?? 0) ^ (bb[i] ?? 0);
  }
  return diff === 0;
}

export async function verifySession(token: string): Promise<SessionClaims | null> {
  try {
    const secret = await getSecret();
    const { payload } = await jwtVerify(token, secret, { algorithms: [JWT_ALG] });
    return payload as unknown as SessionClaims;
  } catch {
    return null;
  }
}

function isPlaceholderSupabaseUrl(url: string): boolean {
  if (!url || (!url.startsWith("http://") && !url.startsWith("https://"))) return true;
  if (url === "url_aqui") return true;
  const lower = url.toLowerCase();
  return lower.includes("placeholder") || lower.includes("example.supabase");
}

function isPlaceholderServiceRoleKey(key: string): boolean {
  if (!key) return true;
  const lower = key.toLowerCase();
  return (
    lower.includes("placeholder") ||
    lower === "test-service-role-secret" ||
    lower === "service_role_key_aqui" ||
    lower === "your-service-role-key"
  );
}

export async function hashTokenEdge(token: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

async function fetchSupabaseRestRows<T>(
  queryUrl: string,
  serviceRoleKey: string,
  signal: AbortSignal,
): Promise<{ ok: boolean; rows: T[] }> {
  const res = await fetch(queryUrl, {
    method: "GET",
    headers: {
      apikey: serviceRoleKey,
      Authorization: `Bearer ${serviceRoleKey}`,
      Accept: "application/json",
    },
    cache: "no-store",
    signal,
  });
  if (!res.ok) {
    return { ok: false, rows: [] };
  }
  const rows = (await res.json()) as unknown;
  if (!Array.isArray(rows)) {
    return { ok: false, rows: [] };
  }
  return { ok: true, rows: rows as T[] };
}

/**
 * Edge-safe check against Supabase REST (`auth_sessions` e `clients.is_active`) to verify that
 * the session has not been revoked/expired and the tenant (plus impersonating actor) is active
 * when a non-placeholder DB is configured.
 * Fails closed (`live: false`) on revoked, expired, deactivated, missing row, HTTP error or timeout.
 */
export async function isSessionLiveEdge(
  sessionId: string | undefined,
  token: string,
  claims?: {
    clientId?: string | null;
    actorId?: string | null;
    impersonating?: boolean;
  } | null,
): Promise<{ checked: boolean; live: boolean }> {
  const supabaseUrl = (process.env.NEXT_PUBLIC_SUPABASE_URL || "").trim();
  const serviceRoleKey = (process.env.SUPABASE_SERVICE_ROLE_KEY || "").trim();

  if (
    isPlaceholderSupabaseUrl(supabaseUrl) ||
    isPlaceholderServiceRoleKey(serviceRoleKey) ||
    typeof fetch !== "function"
  ) {
    return { checked: false, live: true };
  }

  const cleanSessionId = typeof sessionId === "string" ? sessionId.trim() : "";
  if (!cleanSessionId || !token) {
    return { checked: true, live: false };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 2_500);

  try {
    const tokenHash = await hashTokenEdge(token);
    const baseUrl = supabaseUrl.replace(/\/+$/, "");
    const sessionQueryUrl =
      `${baseUrl}/rest/v1/auth_sessions?select=id,revoked_at,expires_at` +
      `&id=eq.${encodeURIComponent(cleanSessionId)}` +
      `&token_hash=eq.${encodeURIComponent(tokenHash)}` +
      `&limit=1`;

    const cleanClientId = typeof claims?.clientId === "string" ? claims.clientId.trim() : "";
    const cleanActorId =
      claims?.impersonating && typeof claims?.actorId === "string" ? claims.actorId.trim() : "";
    const clientIdsToCheck = Array.from(new Set([cleanClientId, cleanActorId].filter(Boolean)));

    const [sessionRes, ...clientResults] = await Promise.all([
      fetchSupabaseRestRows<{ id?: string; revoked_at?: string | null; expires_at?: string | null }>(
        sessionQueryUrl,
        serviceRoleKey,
        controller.signal,
      ),
      ...clientIdsToCheck.map((id) =>
        fetchSupabaseRestRows<{ is_active?: boolean | null }>(
          `${baseUrl}/rest/v1/clients?id=eq.${encodeURIComponent(id)}&select=is_active`,
          serviceRoleKey,
          controller.signal,
        ),
      ),
    ]);

    if (!sessionRes.ok || sessionRes.rows.length === 0) {
      return { checked: true, live: false };
    }

    const row = sessionRes.rows[0];
    if (row.revoked_at) {
      return { checked: true, live: false };
    }
    if (row.expires_at && new Date(row.expires_at).getTime() < Date.now()) {
      return { checked: true, live: false };
    }

    for (const clientRes of clientResults) {
      if (!clientRes.ok || clientRes.rows.length === 0) {
        return { checked: true, live: false };
      }
      if (clientRes.rows[0]?.is_active === false) {
        return { checked: true, live: false };
      }
    }

    return { checked: true, live: true };
  } catch {
    return { checked: true, live: false };
  } finally {
    clearTimeout(timer);
  }
}
