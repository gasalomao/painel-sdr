/**
 * Auth interno pra rotas que são chamadas por:
 *  - Cookie de sessão (user/admin) → validamos com requireClientId
 *  - Outra rota interna (server-to-server) → header X-Internal-Secret
 *  - Webhook externo já validado → também header X-Internal-Secret
 *
 * Use em rotas que NÃO são chamadas direto pelo browser, mas que precisam
 * aceitar tanto disparo via UI (com cookie) quanto disparo programático.
 *
 * O segredo vem de AUTH_SECRET (mesmo do JWT) ou SUPABASE_SERVICE_ROLE_KEY.
 */

import type { NextRequest } from "next/server";
import { createHash, timingSafeEqual } from "crypto";

export const INTERNAL_SECRET_HEADER = "x-internal-secret";

export function getInternalSecret(): string {
  const explicit = process.env.INTERNAL_SECRET || process.env.AUTH_SECRET || "";
  if (explicit) return explicit;

  const serviceRole = process.env.SUPABASE_SERVICE_ROLE_KEY || "";
  if (!serviceRole) return "";

  return createHash("sha256")
    .update(`painel-sdr:internal-auth:v1:${serviceRole}`)
    .digest("hex");
}

/** Confere header X-Internal-Secret. Use server-to-server. */
export function hasInternalSecret(req: NextRequest): boolean {
  const secret = getInternalSecret();
  if (!secret) return false;
  const header = req.headers.get(INTERNAL_SECRET_HEADER);
  if (!header) return false;
  // timing-safe — compara comprimento antes (timingSafeEqual exige mesmo len)
  const a = Buffer.from(header);
  const b = Buffer.from(secret);
  return a.length === b.length && timingSafeEqual(a, b);
}
