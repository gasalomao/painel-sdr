import { isAutoPoolInstance } from "@/lib/campaign-pool";
import { WHATSAPP_PROVIDERS, isInstagramProvider } from "@/lib/providers/types";
import { supabaseAdmin as supabase } from "@/lib/supabase_admin";
import { isInstanceOwnedByClient } from "@/lib/tenant";

const DEFAULT_WHATSAPP_PROVIDERS = ["evolution", "evolution_go", "whatsapp_cloud"] as const;

function getWhatsappProviderList(): string[] {
  return Array.isArray(WHATSAPP_PROVIDERS) && WHATSAPP_PROVIDERS.length > 0
    ? [...WHATSAPP_PROVIDERS]
    : [...DEFAULT_WHATSAPP_PROVIDERS];
}

function isWhatsappProviderSafe(provider: string | null | undefined): boolean {
  const raw = String(provider || "").trim().toLowerCase();
  if (!raw) return true;
  if (typeof isInstagramProvider === "function" && isInstagramProvider(raw)) return false;
  if (raw.startsWith("instagram")) return false;
  return getWhatsappProviderList().includes(raw);
}

export type InstanceAccessResult =
  | { ok: true }
  | { ok: false; status: 400 | 403; error: string };

export type AgentAccessResult =
  | { ok: true; agentId: number | null }
  | { ok: false; status: 400 | 403; error: string };

/**
 * Valida se o agent_id informado pertence ao tenant autenticado.
 * Quando omitido/null, retorna ok com agentId=null sem acessar o banco.
 */
export async function validateClientAgentAccess(
  clientId: string,
  rawAgentId: unknown
): Promise<AgentAccessResult> {
  if (rawAgentId === undefined || rawAgentId === null || String(rawAgentId).trim() === "") {
    return { ok: true, agentId: null };
  }

  const parsed = Number(rawAgentId);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    return { ok: false, status: 400, error: "agent_id inválido" };
  }

  const { data } = await supabase
    .from("agent_settings")
    .select("id")
    .eq("id", parsed)
    .eq("client_id", clientId)
    .maybeSingle();

  if (!data) {
    return { ok: false, status: 403, error: "Agente não pertence a este cliente" };
  }

  return { ok: true, agentId: parsed };
}

/**
 * Valida se o cliente pode usar a instância informada ou o Pool Automático
 * (`__auto_pool__`), garantindo isolamento multi-tenant no servidor.
 */
export async function validateCampaignInstanceAccess(
  clientId: string,
  instanceName: string
): Promise<InstanceAccessResult> {
  if (isAutoPoolInstance(instanceName)) {
    // Trap #25: filtrar estritamente WHATSAPP_PROVIDERS no __auto_pool__ WA
    // (nunca relatar pool WA disponível quando o tenant só possui conta Instagram).
    const waProviders = getWhatsappProviderList();
    const baseQuery = supabase
      .from("channel_connections")
      .select("instance_name, provider", { count: "exact" })
      .eq("client_id", clientId);
    const scopedQuery =
      typeof (baseQuery as unknown as { or?: unknown }).or === "function"
        ? baseQuery.or(`provider.is.null,provider.in.(${waProviders.join(",")})`)
        : baseQuery;
    const { data, count } = await scopedQuery;

    const validCount = Array.isArray(data)
      ? data.filter((row) =>
          isWhatsappProviderSafe((row as { provider?: string | null }).provider),
        ).length
      : Number(count || 0);

    if (validCount <= 0) {
      return {
        ok: false,
        status: 400,
        error: "Conecte pelo menos uma conta WhatsApp para usar o Pool Automático",
      };
    }
    return { ok: true };
  }

  const owned = await isInstanceOwnedByClient(instanceName, clientId);
  if (!owned) {
    return {
      ok: false,
      status: 403,
      error: "Instância não pertence a este cliente",
    };
  }

  return { ok: true };
}

