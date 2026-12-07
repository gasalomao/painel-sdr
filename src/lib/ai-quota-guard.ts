import * as saasLimits from "@/lib/saas-limits";

export interface TenantAiQuotaGuardResult {
  allowed: boolean;
  reason?: string;
}

function getOptionalExport<K extends keyof typeof saasLimits>(
  name: K,
): (typeof saasLimits)[K] | undefined {
  try {
    if (!Object.keys(saasLimits).includes(String(name))) {
      return undefined;
    }
    return saasLimits[name];
  } catch {
    return undefined;
  }
}

/**
 * Executa verificação/reserva atômica de cota mensal de IA antes de chamadas LLM.
 * - Usa `reserveTenantAiQuota` (Redis atômico ou mutex + bypassCache no DB).
 * - Preserva compatibilidade com suítes de teste que mockam apenas `checkTenantAiQuota`.
 * - Falha fechado (`{ allowed: false, reason: "quota_check_failed" }`) em qualquer exceção.
 */
export async function guardTenantAiQuota(
  clientId: string,
  isAdmin = false,
  options: { tokens?: number; usd?: number; nowMs?: number } = {},
): Promise<TenantAiQuotaGuardResult> {
  try {
    const reserveFn = getOptionalExport("reserveTenantAiQuota");
    if (typeof reserveFn === "function") {
      const res = await reserveFn(clientId, {
        isAdmin,
        ...(options.tokens !== undefined ? { tokens: options.tokens } : {}),
        ...(options.usd !== undefined ? { usd: options.usd } : {}),
        ...(options.nowMs !== undefined ? { nowMs: options.nowMs } : {}),
      });
      return { allowed: Boolean(res?.allowed), reason: res?.reason };
    }
    const checkFn = getOptionalExport("checkTenantAiQuota");
    if (typeof checkFn === "function") {
      const res = await checkFn(clientId, isAdmin, options.nowMs);
      return { allowed: Boolean(res?.allowed), reason: res?.reason };
    }
    return { allowed: false, reason: "quota_check_failed" };
  } catch {
    return { allowed: false, reason: "quota_check_failed" };
  }
}
