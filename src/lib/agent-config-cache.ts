/**
 * Cache TTL curto (20s) para dados estáticos do agente no hot-path de IA:
 *   - agent_settings
 *   - agent_stages (ordenadas por order_index)
 *   - metadados da agent_knowledge (títulos + flag se há catálogo/foto/estoque)
 *
 * Invalidado imediatamente pelas rotas de escrita (`/api/agent/settings`,
 * `/api/agent/knowledge/save`, `/api/agent/knowledge/reindex`, `/api/agent/reindex-kb`).
 * Em ambiente de teste (VITEST / NODE_ENV === "test") é contornado por padrão
 * para não vazar fixtures entre casos de teste, salvo opt-in explícito em testes
 * específicos do próprio cache (`forceCacheInTests: true`).
 */
import { supabaseAdmin as supabase } from "@/lib/supabase_admin";

export const AGENT_CONFIG_CACHE_TTL_MS = 20_000;
const BUNDLE_CACHE_MAX_ENTRIES = 500;

export interface AgentOptionsConfig extends Record<string, unknown> {
  site_preview_auto_detect?: boolean;
  site_preview_acceptance_detect?: boolean;
  site_preview_eval_prompt?: string;
  site_preview_eval_model?: string;
  custom_goal_eval_model?: string;
  channel_settings?: Record<string, unknown>;
  message_buffer_seconds?: number | string;
  gemini_api_key?: string | null;
  openrouter_api_key?: string | null;
  nvidia_api_key?: string | null;
  lead_intelligence_enabled?: boolean;
  calendar_enabled?: boolean;
  calendar_default_duration?: number | string;
  calendar_optional_fields?: Record<string, boolean>;
  calendar_auto_capture?: {
    telefone?: boolean;
    empresa?: boolean;
    necessidade?: boolean;
    necessidade_label?: string;
  };
  calendar_generate_meet?: boolean;
  calendar_send_meet_link?: boolean;
  web_search_enabled?: boolean;
  custom_tools?: Array<{ name: string; description: string; webhook_url?: string }>;
  fallback_model?: string | null;
  reasoning_mode?: number;
  thinking_budget?: number | string;
  temperature?: number | string;
  max_output_tokens?: number | string;
  typing_delay_mode?: import("@/lib/agent-delay").TypingDelayMode;
  typing_delay_seconds?: number;
  typing_delay_min_seconds?: number;
  typing_delay_max_seconds?: number;
  humanize_messages?: boolean;
  split_intensity?: string;
  dedup_product_media?: boolean;
  dedup_media_window_minutes?: number;
  mirror_audio_ptt?: boolean;
  follow_up?: { enabled?: boolean };
}

export interface AgentSettingsConfig extends Record<string, unknown> {
  id?: number;
  name?: string | null;
  is_active?: boolean | null;
  client_id?: string | null;
  target_model?: string | null;
  main_prompt?: string | null;
  away_message?: string | null;
  disable_groups?: boolean | null;
  is_24h?: boolean | null;
  schedules?: unknown;
  lead_intelligence_enabled?: boolean | null;
  options?: AgentOptionsConfig | null;
  scheduler_config?: Record<string, unknown> | null;
}

export interface AgentStaticBundle {
  agentConfig: AgentSettingsConfig | null;
  leadStages: Array<Record<string, unknown>>;
  knowledgeTopics: Array<{ id: string; title: string }>;
  hasPhotoKb: boolean;
  hasStockKb: boolean;
  hasCatalogOrPhotoKb: boolean;
}

const bundleCache = new Map<string, { value: AgentStaticBundle; expiresAt: number }>();

function cacheKeyFor(agentId: number, clientId: string): string {
  return `${agentId}:${clientId}`;
}

function setBoundedBundleCache(key: string, value: AgentStaticBundle, now = Date.now()): void {
  for (const [k, entry] of bundleCache.entries()) {
    if (entry.expiresAt <= now) bundleCache.delete(k);
  }
  if (bundleCache.has(key)) bundleCache.delete(key);
  while (bundleCache.size >= BUNDLE_CACHE_MAX_ENTRIES) {
    const oldest = bundleCache.keys().next().value;
    if (!oldest) break;
    bundleCache.delete(oldest);
  }
  bundleCache.set(key, {
    value,
    expiresAt: now + AGENT_CONFIG_CACHE_TTL_MS,
  });
}

export function detectPhotoKb(
  docs: Array<{ title?: string | null; content?: string | null }>,
): boolean {
  return docs.some(
    (k) =>
      typeof k.content === "string" &&
      /\[(?:IMAGEM|IMAGE|MEDIA|FOTO):|Foto\s+Oficial/i.test(k.content),
  );
}

export function detectStockKb(
  docs: Array<{ title?: string | null; content?: string | null }>,
): boolean {
  return docs.some(
    (k) =>
      typeof k.content === "string" &&
      /###\s*PRODUTO:|Estoque(?:\s*Dispon[ií]vel)?:/i.test(k.content),
  );
}

export function detectCatalogOrPhotoKb(
  docs: Array<{ title?: string | null; content?: string | null }>,
): boolean {
  return detectPhotoKb(docs) || detectStockKb(docs);
}

/**
 * Invalida o cache estático de um agente específico (ou de todos, sem argumento).
 */
export function invalidateAgentConfigCache(agentId?: number | null): void {
  if (agentId == null) {
    bundleCache.clear();
    return;
  }
  const prefix = `${agentId}:`;
  for (const k of [...bundleCache.keys()]) {
    if (k.startsWith(prefix)) bundleCache.delete(k);
  }
}

export function clearAgentConfigCache(): void {
  bundleCache.clear();
}

/**
 * Carrega `agent_settings`, `agent_stages` e metadados de `agent_knowledge`
 * usando cache em memória com TTL de 20s em produção.
 */
export async function getCachedAgentStaticBundle(opts: {
  agentId: number;
  clientId: string;
  preloadedAgentConfig?: AgentSettingsConfig | Record<string, unknown> | null;
  forceCacheInTests?: boolean;
}): Promise<AgentStaticBundle> {
  const { agentId, clientId, preloadedAgentConfig = null, forceCacheInTests = false } = opts;
  const isTestEnv = process.env.VITEST === "true" || process.env.NODE_ENV === "test";
  const cacheEnabled = !isTestEnv || forceCacheInTests;
  const key = cacheKeyFor(agentId, clientId);

  if (cacheEnabled) {
    const hit = bundleCache.get(key);
    if (hit && Date.now() < hit.expiresAt) {
      // Refresh LRU recency
      bundleCache.delete(key);
      bundleCache.set(key, hit);
      return preloadedAgentConfig
        ? { ...hit.value, agentConfig: preloadedAgentConfig as AgentSettingsConfig }
        : hit.value;
    }
    if (hit) bundleCache.delete(key);
  }

  const [agentRes, stagesRes, kbRes] = await Promise.all([
    preloadedAgentConfig
      ? Promise.resolve({ data: preloadedAgentConfig })
      : supabase.from("agent_settings").select("*").eq("id", agentId).eq("client_id", clientId).single(),
    supabase.from("agent_stages").select("*").eq("agent_id", agentId).eq("client_id", clientId).order("order_index"),
    supabase
      .from("agent_knowledge")
      .select("id, title, content")
      .eq("agent_id", agentId)
      .eq("client_id", clientId)
      .order("title"),
  ]);

  const kbDocsRaw: Array<{ id: string; title?: string | null; content?: string | null }> =
    (kbRes.data || []) as Array<{ id: string; title?: string | null; content?: string | null }>;
  const knowledgeTopics = kbDocsRaw
    .filter((k) => Boolean(k.title))
    .map((k) => ({ id: k.id, title: String(k.title) }));
  const hasPhotoKb = detectPhotoKb(kbDocsRaw);
  const hasStockKb = detectStockKb(kbDocsRaw);
  const hasCatalogOrPhotoKb = hasPhotoKb || hasStockKb;

  const rawAgent = (agentRes.data as AgentSettingsConfig | null) ?? null;
  const ownerMatchesTenant = Boolean(rawAgent && rawAgent.client_id === clientId);

  const bundle: AgentStaticBundle = {
    agentConfig: ownerMatchesTenant ? rawAgent : null,
    leadStages: (stagesRes.data || []) as Array<Record<string, unknown>>,
    knowledgeTopics,
    hasPhotoKb,
    hasStockKb,
    hasCatalogOrPhotoKb,
  };

  if (cacheEnabled && bundle.agentConfig && ownerMatchesTenant) {
    setBoundedBundleCache(key, bundle);
  }

  return bundle;
}

