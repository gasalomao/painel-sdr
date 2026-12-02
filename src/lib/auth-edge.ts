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
