/**
 * Leitura centralizada das API Keys de IA (Gemini + OpenRouter + Gateway de
 * Assinatura) salvas em ai_organizer_config (id=1). Cache curto (30s) pra não
 * bater no banco a cada chamada de IA. As chaves são compartilhadas por todo o
 * sistema e configuradas em /configuracoes (apenas admin).
 */

import { supabaseAdmin } from "@/lib/supabase_admin";
import { sanitizeCombos, type AiCombo } from "@/lib/ai-combos";

const adminClient = supabaseAdmin;

/**
 * Uma CONEXÃO de gateway = uma conta/assinatura conectada via proxy local. Dá
 * pra ter várias ao mesmo tempo (ex: Gemini, Claude e ChatGPT). Cada uma aponta
 * pra um proxy OpenAI-compatible (pode ser o MESMO proxy multiplexando contas,
 * ou proxies separados).
 */
export interface GatewayEndpoint {
  id: string;
  label: string;
  baseUrl: string;
  apiKey: string | null;
}

/**
 * Uma CONTA NVIDIA = uma API key da NVIDIA (build.nvidia.com) com um apelido.
 * Várias contas podem estar conectadas ao mesmo tempo; quando uma esgota
 * crédito (429/quota) o roteador tenta a próxima (failover multi-conta).
 */
export interface NvidiaAccount {
  id: string;
  label: string;
  apiKey: string;
}

export interface AiKeys {
  /** Chave Google Gemini (ai_organizer_config.api_key). */
  gemini: string | null;
  /** Chave OpenRouter principal/legada (ai_organizer_config.openrouter_api_key). Sempre = openrouterKeys[0]. */
  openrouter: string | null;
  /**
   * TODAS as chaves OpenRouter (multi-conta, rotação 9Router-style quando uma
   * bate 429/quota). Cola: ai_organizer_config.openrouter_keys (JSON array).
   * A chave legada (openrouter_api_key) é sempre a primeira da lista.
   */
  openrouterKeys: string[];
  /**
   * Gateway de ASSINATURA (LEGADO/1ª conexão) — baseURL do proxy local
   * OpenAI-compatible. Mantido por retrocompat; a fonte canônica agora é
   * `gatewayEndpoints`. (ai_organizer_config.gateway_base_url)
   */
  gatewayBaseUrl: string | null;
  /** Management key opcional do proxy gateway legado (ai_organizer_config.gateway_api_key). */
  gatewayApiKey: string | null;
  /**
   * modelRef de RESERVA (API key) usado quando o gateway falha — garante "nunca
   * quebra". (ai_organizer_config.gateway_fallback_model)
   */
  gatewayFallbackModel: string | null;
  /**
   * TODAS as conexões de gateway (várias contas). Se o banco só tiver os campos
   * legados (gateway_base_url), sintetizamos uma única conexão aqui.
   * (ai_organizer_config.gateway_endpoints)
   */
  gatewayEndpoints: GatewayEndpoint[];
  /** Combos/Filas de IA salvas em ai_organizer_config.ai_combos */
  aiCombos: AiCombo[];
  /** Chave NVIDIA NIM (ai_organizer_config.nvidia_api_key). */
  nvidia: string | null;
  /**
   * TODAS as contas NVIDIA (multi-conta, failover 9Router-style quando uma
   * esgota crédito). Cola: ai_organizer_config.nvidia_accounts (JSON array).
   * A chave legada (nvidia_api_key) é sempre a primeira da lista.
   */
  nvidiaAccounts: NvidiaAccount[];
  /** Modelo padrão configurado em ai_organizer_config.model (opcional). */
  defaultAiModel?: string | null;
}

export const EMPTY_KEYS: AiKeys = {
  gemini: null,
  openrouter: null,
  openrouterKeys: [],
  gatewayBaseUrl: null,
  gatewayApiKey: null,
  gatewayFallbackModel: null,
  gatewayEndpoints: [],
  aiCombos: [],
  nvidia: null,
  nvidiaAccounts: [],
  defaultAiModel: null,
};

/** Normaliza um valor de coluna texto pra string-ou-null (trim, vazio→null). */
function txt(v: unknown): string | null {
  const s = (v == null ? "" : String(v)).trim();
  return s ? s : null;
}

/**
 * Lê a lista de conexões do JSON `gateway_endpoints` (defensivo: aceita array já
 * parseado ou string). Se vier vazia mas existir o campo legado base_url,
 * sintetiza uma conexão única. Garante id/label/baseUrl válidos.
 */
export function parseGatewayEndpoints(
  raw: unknown,
  legacyBaseUrl: string | null,
  legacyApiKey: string | null
): GatewayEndpoint[] {
  let arr: any[] = [];
  if (Array.isArray(raw)) arr = raw;
  else if (typeof raw === "string" && raw.trim()) {
    try { const p = JSON.parse(raw); if (Array.isArray(p)) arr = p; } catch { /* ignora */ }
  }
  const out: GatewayEndpoint[] = [];
  for (const e of arr) {
    const baseUrl = txt(e?.base_url ?? e?.baseUrl);
    if (!baseUrl) continue; // sem URL não é uma conexão válida
    out.push({
      id: txt(e?.id) || `g_${out.length + 1}`,
      label: txt(e?.label) || baseUrl,
      baseUrl,
      apiKey: txt(e?.api_key ?? e?.apiKey),
    });
  }
  // Retrocompat: nenhuma conexão na lista, mas existe a config single legada.
  if (out.length === 0 && legacyBaseUrl) {
    out.push({ id: "legacy", label: "Gateway", baseUrl: legacyBaseUrl, apiKey: legacyApiKey });
  }
  return out;
}

let CACHE: { keys: AiKeys; at: number } | null = null;
const TTL_MS = 30 * 1000;

/**
 * Lê a lista de CONTAS NVIDIA (multi-conta) do JSON `nvidia_accounts`.
 * Aceita array de strings ou de objetos `{ id, label, api_key|apiKey }`,
 * parseado ou em string JSON. A chave LEGADA (nvidia_api_key) entra como
 * conta "Principal" quando a lista está vazia (retrocompat).
 */
export function parseNvidiaAccounts(raw: unknown, legacyKey: string | null): NvidiaAccount[] {
  let arr: any[] = [];
  if (Array.isArray(raw)) arr = raw;
  else if (typeof raw === "string" && raw.trim()) {
    try { const p = JSON.parse(raw); if (Array.isArray(p)) arr = p; } catch { /* ignora */ }
  }
  const out: NvidiaAccount[] = [];
  const seen = new Set<string>();
  for (const e of arr) {
    const apiKey = typeof e === "string" ? txt(e) : txt(e?.api_key ?? e?.apiKey ?? e?.key);
    if (!apiKey || seen.has(apiKey)) continue;
    seen.add(apiKey);
    const id = typeof e === "string" ? "" : txt(e?.id);
    const label = typeof e === "string" ? "" : txt(e?.label);
    out.push({
      id: id || `nv_${out.length + 1}`,
      label: label || `Conta ${out.length + 1}`,
      apiKey,
    });
  }
  // Retrocompat: sem lista, mas com a chave single legada → uma conta só.
  if (out.length === 0) {
    const legacy = txt(legacyKey);
    if (legacy) out.push({ id: "primary", label: "Principal", apiKey: legacy });
  }
  return out;
}

/**
 * Lê a lista de chaves OpenRouter (multi-conta) do JSON `openrouter_keys`.
 * Aceita array de strings ou de objetos `{ key }`, parseado ou em string JSON.
 * A chave LEGADA (openrouter_api_key) entra sempre como primeira (dedup).
 */
export function parseOpenRouterKeys(raw: unknown, legacyKey: string | null): string[] {
  let arr: any[] = [];
  if (Array.isArray(raw)) arr = raw;
  else if (typeof raw === "string" && raw.trim()) {
    try { const p = JSON.parse(raw); if (Array.isArray(p)) arr = p; } catch { /* ignora */ }
  }
  const out: string[] = [];
  const seen = new Set<string>();
  const push = (v: unknown) => {
    const k = (v == null ? "" : String(v)).trim();
    if (k && !seen.has(k)) { seen.add(k); out.push(k); }
  };
  push(legacyKey);
  for (const e of arr) {
    const k = typeof e === "string" ? e : e?.key ?? e?.api_key;
    push(k);
  }
  return out;
}

export async function getAiKeys(force = false): Promise<AiKeys> {
  if (!force && CACHE && Date.now() - CACHE.at < TTL_MS) return CACHE.keys;
  if (!adminClient) return CACHE?.keys || { ...EMPTY_KEYS };
  try {
    // Tenta com as colunas do gateway; se ainda não existirem (migração não
    // rodada), o select falha e caímos no fallback só-Gemini/OpenRouter abaixo.
    // Garante retrocompatibilidade com bancos antigos.
    let d: Record<string, unknown>;
    const full = await adminClient
      .from("ai_organizer_config")
      .select("model, api_key, openrouter_api_key, openrouter_keys, gateway_base_url, gateway_api_key, gateway_fallback_model, gateway_endpoints, ai_combos, nvidia_api_key, nvidia_accounts")
      .eq("id", 1)
      .maybeSingle();
    if (full.error) {
      // Pode faltar nvidia_api_key / nvidia_accounts / ai_combos: tenta sem eles
      const withCombos = await adminClient
        .from("ai_organizer_config")
        .select("model, api_key, openrouter_api_key, openrouter_keys, gateway_base_url, gateway_api_key, gateway_fallback_model, gateway_endpoints, ai_combos")
        .eq("id", 1)
        .maybeSingle();
      if (withCombos.error) {
        const mid2 = await adminClient
          .from("ai_organizer_config")
          .select("model, api_key, openrouter_api_key, openrouter_keys, gateway_base_url, gateway_api_key, gateway_fallback_model, gateway_endpoints")
          .eq("id", 1)
          .maybeSingle();
        if (mid2.error) {
          const mid = await adminClient
            .from("ai_organizer_config")
            .select("model, api_key, openrouter_api_key, gateway_base_url, gateway_api_key, gateway_fallback_model")
            .eq("id", 1)
            .maybeSingle();
          if (mid.error) {
            const base = await adminClient
              .from("ai_organizer_config")
              .select("model, api_key, openrouter_api_key")
              .eq("id", 1)
              .maybeSingle();
            if (base.error) {
              const legacy = await adminClient
                .from("ai_organizer_config")
                .select("api_key, openrouter_api_key")
                .eq("id", 1)
                .maybeSingle();
              d = (legacy.data || {}) as Record<string, unknown>;
            } else {
              d = (base.data || {}) as Record<string, unknown>;
            }
          } else {
            d = (mid.data || {}) as Record<string, unknown>;
          }
        } else {
          d = (mid2.data || {}) as Record<string, unknown>;
        }
      } else {
        d = (withCombos.data || {}) as Record<string, unknown>;
      }
    } else {
      d = (full.data || {}) as Record<string, unknown>;
    }
    const gatewayBaseUrl = txt(d.gateway_base_url);
    const gatewayApiKey = txt(d.gateway_api_key);
    const openrouter = txt(d.openrouter_api_key);
    let nvidiaLegacy = txt(d.nvidia_api_key) || process.env.NVIDIA_API_KEY || null;
    if (!nvidiaLegacy) {
      try {
        const appSet = await adminClient.from("app_settings").select("value").eq("key", "nvidia_api_key").maybeSingle();
        if (appSet.data?.value) {
          nvidiaLegacy = txt(appSet.data.value);
        }
      } catch { /* fallback */ }
    }
    const nvidiaAccounts = parseNvidiaAccounts((d as any).nvidia_accounts, nvidiaLegacy);
    const nvidiaKey = nvidiaAccounts[0]?.apiKey ?? null;
    const keys: AiKeys = {
      gemini: txt(d.api_key),
      openrouter,
      openrouterKeys: parseOpenRouterKeys(d.openrouter_keys, openrouter),
      gatewayBaseUrl,
      gatewayApiKey,
      gatewayFallbackModel: txt(d.gateway_fallback_model),
      gatewayEndpoints: parseGatewayEndpoints(d.gateway_endpoints, gatewayBaseUrl, gatewayApiKey),
      aiCombos: sanitizeCombos(d.ai_combos),
      nvidia: nvidiaKey,
      nvidiaAccounts,
      defaultAiModel: txt(d.model),
    };
    CACHE = { keys, at: Date.now() };
    return keys;
  } catch {
    return CACHE?.keys || { ...EMPTY_KEYS };
  }
}

export function invalidateAiKeysCache() {
  CACHE = null;
}
