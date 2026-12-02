/**
 * Security utilities for Website Studio API routes
 */

import { NextRequest } from "next/server";
import { assertMutationOrigin } from "@/lib/sites/server";

/**
 * Valida se a requisição de mutação veio da mesma origem (proteção CSRF).
 */
export function assertWebsiteOrigin(request: NextRequest): void {
  assertMutationOrigin(request);
}

/**
 * Valida se a requisição tem um token válido do Site Studio (fail-closed).
 */
export function validateWebsiteToken(): boolean {
  return false;
}
