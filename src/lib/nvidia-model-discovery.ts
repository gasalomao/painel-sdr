/**
 * Descoberta DINÂMICA de modelos NVIDIA NIM / AI Foundation Endpoints.
 *
 * Server-side. Consulta a API de modelos da NVIDIA (`/v1/models`) + catálogo NGC
 * de endpoints (em paralelo, com paginação) para identificar em tempo real:
 *   - Modelos ativos de chat / geração (filtrando não-chat por supported_endpoints e regex)
 *   - Flag "isFreeEndpoint" (Free Endpoint / Preview gratuito no catálogo NGC)
 *   - Capacidades reais (VLM / visão, tool calling, structured outputs, reasoning, context_window)
 *   - Estatísticas de invocação (popularidade)
 *
 * Cacheia 10 min (invalidável sob demanda via `?refresh=1` ou erro 404/morte em runtime).
 */

import { getAiKeys } from "@/lib/ai-keys";

export type NvidiaModel = {
  id: string; // ex: "nvidia/nemotron-3.5-lightning-30b-a3b"
  name: string;
  description?: string;
  contextLength?: number;
  supportsTools: boolean;
  supportsStructuredOutputs?: boolean;
  supportsReasoning?: boolean;
  supportsVision?: boolean;
  inputModalities?: string[];
  supportedEndpoints?: string[];
  ownedBy?: string;
  isFreeEndpoint?: boolean;
  available?: boolean;
  usageCount?: number;
};

type Cache = { models: NvidiaModel[]; at: number };
let CACHE: Cache | null = null;
let IN_FLIGHT_REFRESH: Promise<NvidiaModel[] | null> | null = null;
const TTL_MS = 10 * 60 * 1000;
const STALE_REFRESH_MS = 8 * 60 * 1000;

async function hashNvidiaKeyId(key: string): Promise<string> {
  const digest = await globalThis.crypto.subtle.digest("SHA-256", new TextEncoder().encode(key));
  return `nvidia:${Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("")}`;
}

async function getKey(): Promise<string | null> {
  try {
    const keys = await getAiKeys();
    const candidates: string[] = [];
    if (Array.isArray(keys.nvidiaAccounts)) {
      for (const acc of keys.nvidiaAccounts) {
        const k = acc?.apiKey ? String(acc.apiKey).trim() : "";
        if (k && !candidates.includes(k)) candidates.push(k);
      }
    }
    if (keys.nvidia && String(keys.nvidia).trim()) {
      const primary = String(keys.nvidia).trim();
      if (!candidates.includes(primary)) candidates.unshift(primary);
    }
    let checkDead: ((id: string) => boolean) | null = null;
    try {
      const mod = await import("@/lib/gateway-cooldown");
      if ("isEndpointDead" in mod && typeof mod.isEndpointDead === "function") {
        checkDead = mod.isEndpointDead;
      }
    } catch {
      checkDead = null;
    }
    for (const candidate of candidates) {
      const id = await hashNvidiaKeyId(candidate).catch(() => "");
      if (!id || !checkDead || !checkDead(id)) return candidate;
    }
    return candidates[0] || null;
  } catch {
    return null;
  }
}

export function getCachedNvidiaModels(): NvidiaModel[] {
  return CACHE?.models ? [...CACHE.models] : [];
}

export function seedNvidiaModelsCache(models: NvidiaModel[]): void {
  CACHE = { models: [...models], at: Date.now() };
}

/**
 * Normaliza o nome/id do modelo para matching tolerante com o catálogo NGC:
 * lowercase, `_` -> `-`, remove prefixo de publisher (ex: `nvidia/` -> ``).
 */
export function normalizeNvidiaModelKey(idOrName: string): string {
  let s = String(idOrName || "").toLowerCase().replace(/_/g, "-").trim();
  const slash = s.indexOf("/");
  if (slash > 0) {
    const prefix = s.slice(0, slash);
    // Só remove prefixo se não parecer parte do nome da família (ex: remove "nvidia", "meta", "google", "openai")
    if (!/-\d/.test(prefix)) {
      s = s.slice(slash + 1);
    }
  }
  return s;
}

/**
 * Chave tolerante a pontuação (`.`, `_`, `-`) usada apenas no matching interno contra o NGC.
 * Ex: `kimi-k3.1-pro` e `kimi-k3_1-pro` viram `kimi-k3-1-pro`; `glm-5.3-flash` vira `glm-5-3-flash`.
 */
export function normalizeNvidiaLookupKey(idOrName: string): string {
  return normalizeNvidiaModelKey(idOrName)
    .replace(/[.\s]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
}

function compactNvidiaLookupKey(idOrName: string): string {
  return normalizeNvidiaLookupKey(idOrName).replace(/[^a-z0-9]/g, "");
}

function formatDisplayName(id: string, catalogDisplayName?: string): string {
  if (catalogDisplayName && catalogDisplayName.trim()) {
    const parts = id.split("/");
    const vendor = parts.length > 1 ? parts[0] : "";
    const vendorTag = vendor ? ` (${vendor.toUpperCase()})` : "";
    return `${catalogDisplayName.trim()}${vendorTag}`;
  }
  const parts = id.split("/");
  const vendor = parts.length > 1 ? parts[0] : "";
  const modelName = parts.length > 1 ? parts.slice(1).join("/") : id;

  const prettyModel = modelName
    .replace(/-/g, " ")
    .replace(/\b([a-z])/g, (c) => c.toUpperCase())
    .replace(/Nemotron/i, "Nemotron")
    .replace(/Llama/i, "Llama")
    .replace(/Instruct/i, "Instruct");

  const vendorTag = vendor ? ` (${vendor.toUpperCase()})` : "";
  return `${prettyModel}${vendorTag}`;
}

/**
 * Modelos de referência (atualizados com modelos reais e modernos da NVIDIA NIM).
 */
export const FALLBACK_NVIDIA_MODELS: NvidiaModel[] = [
  { id: "nvidia/nemotron-3.5-lightning-30b-a3b", name: "Nemotron 3.5 Lightning 30B (NVIDIA)", supportsTools: true, isFreeEndpoint: true, available: true, contextLength: 128000 },
  { id: "nvidia/nemotron-3.5-super-vl-120b-a12b", name: "Nemotron 3.5 Super VL 120B (NVIDIA)", supportsTools: true, supportsVision: true, inputModalities: ["text", "image"], isFreeEndpoint: true, available: true, contextLength: 128000 },
  { id: "nvidia/nemotron-3.5-bolt-e4b", name: "Nemotron 3.5 Bolt E4B (NVIDIA)", supportsTools: true, isFreeEndpoint: true, available: true, contextLength: 128000 },
  { id: "nvidia/nemotron-3-nano-omni-30b-a3b-reasoning", name: "Nemotron 3 Nano Omni 30B Reasoning (NVIDIA)", supportsTools: true, supportsVision: true, supportsReasoning: true, inputModalities: ["text", "image"], isFreeEndpoint: true, available: true, contextLength: 128000 },
  { id: "thinkingmachines/inkling-2-mini", name: "Inkling 2 Mini (THINKINGMACHINES)", supportsTools: true, supportsVision: true, inputModalities: ["text", "image"], isFreeEndpoint: true, available: true, contextLength: 128000 },
  { id: "thinkingmachines/inkling-2-small", name: "Inkling 2 Small (THINKINGMACHINES)", supportsTools: true, supportsVision: true, inputModalities: ["text", "image"], isFreeEndpoint: true, available: true, contextLength: 128000 },
  { id: "z-ai/glm-5.3-flash", name: "GLM 5.3 Flash (Z-AI)", supportsTools: true, supportsVision: true, supportsReasoning: true, inputModalities: ["text", "image"], isFreeEndpoint: true, available: true, contextLength: 128000 },
  { id: "minimaxai/minimax-m3.1-flash", name: "MiniMax M3.1 Flash (MINIMAXAI)", supportsTools: true, supportsReasoning: true, isFreeEndpoint: true, available: true, contextLength: 128000 },
  { id: "moonshotai/kimi-k3.1-pro", name: "Kimi K3.1 Pro (MOONSHOTAI)", supportsTools: true, supportsVision: true, supportsReasoning: true, inputModalities: ["text", "image"], isFreeEndpoint: true, available: true, contextLength: 128000 },
  { id: "meta/llama-3.3-70b-instruct", name: "Llama 3.3 70B Instruct (META)", supportsTools: true, supportsVision: false, isFreeEndpoint: false, available: true, contextLength: 128000 },
];

const FALLBACK_FREE_IDS = new Set(
  FALLBACK_NVIDIA_MODELS.filter((m) => m.isFreeEndpoint).map((m) => m.id),
);

interface CatalogResource {
  name: string;
  displayName?: string;
  isFree: boolean;
  ngcAvailable: boolean;
  usageCount: number;
  supportsVision?: boolean;
  supportsTools?: boolean;
  supportsReasoning?: boolean;
  playgroundType?: string;
}

const NGC_MAX_PAGES = 5;
const NGC_PAGE_SIZE = 100;

function readLabelValues(labels: unknown[], key: string): string[] {
  for (const raw of labels) {
    if (!raw || typeof raw !== "object") continue;
    const item = raw as { key?: unknown; values?: unknown };
    if (String(item.key || "") === key && Array.isArray(item.values)) {
      return item.values.map((v) => String(v));
    }
  }
  return [];
}

/**
 * Consulta o catálogo NGC público de recursos ENDPOINT (com paginação) para
 * enriquecer Free Endpoints, multimodalidade/visão, tool use e popularidade.
 */
async function fetchNgcCatalogMap(): Promise<Map<string, CatalogResource>> {
  const map = new Map<string, CatalogResource>();
  try {
    for (let page = 0; page < NGC_MAX_PAGES; page++) {
      const q = { page, pageSize: NGC_PAGE_SIZE };
      const url = `https://api.ngc.nvidia.com/v2/search/catalog/resources?q=${encodeURIComponent(JSON.stringify(q))}&group-labels-by-labelset=true&resource-type=ENDPOINT`;
      const res = await fetch(url, { signal: AbortSignal.timeout(10000) });
      if (!res.ok) break;
      const json = (await res.json().catch(() => ({}))) as {
        results?: Array<{ groupValue?: unknown; resultCount?: unknown; resources?: unknown[] }>;
        resultPageTotal?: unknown;
      };
      const groups = Array.isArray(json?.results) ? [...json.results] : [];
      if (groups.length === 0) break;

      // Prioriza o grupo ENDPOINT (completo) sobre _scored para não duplicar nem perder labels.
      groups.sort((a, b) => {
        const aEnd = a?.groupValue === "ENDPOINT" ? 0 : 1;
        const bEnd = b?.groupValue === "ENDPOINT" ? 0 : 1;
        return aEnd - bEnd;
      });

      let pageItemCount = 0;
      for (const group of groups) {
        const list = Array.isArray(group?.resources) ? group.resources : [];
        if (group?.groupValue === "ENDPOINT" || groups.length === 1) {
          pageItemCount = Math.max(pageItemCount, list.length);
        }
        for (const rawR of list) {
          const r = (rawR && typeof rawR === "object" ? rawR : {}) as Record<string, unknown>;
          const name = String(r.name || "").trim();
          if (!name) continue;

          const labels = Array.isArray(r.labels) ? r.labels : [];
          const nimValues = readLabelValues(labels, "nimType");
          const generalValues = readLabelValues(labels, "general").map((v) => v.toLowerCase());
          const usecaseValues = readLabelValues(labels, "usecase").map((v) => v.toLowerCase());
          const playgroundValues = readLabelValues(labels, "playgroundType").map((v) => v.toLowerCase());

          const hasFreeEndpoint = nimValues.some((v) => /free\s*endpoint/i.test(v));
          const hasPartnerOnly =
            nimValues.some((v) => /partner\s*endpoint/i.test(v)) && !hasFreeEndpoint;

          const attrs = Array.isArray(r.attributes) ? r.attributes : [];
          const findAttr = (k: string): unknown => {
            for (const a of attrs) {
              if (a && typeof a === "object" && (a as { key?: unknown }).key === k) {
                return (a as { value?: unknown }).value;
              }
            }
            return undefined;
          };

          const avVal = findAttr("AVAILABLE");
          const ngcAvailable = avVal !== undefined ? String(avVal).toLowerCase() !== "false" : true;
          const isPreview = String(findAttr("PREVIEW") ?? "").toLowerCase() === "true";
          const isFree = hasFreeEndpoint || (isPreview && !hasPartnerOnly);
          const usageCount = Number(findAttr("lastMonthApiInvocationCount")) || 0;

          const joinedCaps = [...generalValues, ...usecaseValues, ...playgroundValues];
          const supportsVision = joinedCaps.some((v) =>
            /multimodal|\bvlm\b|image-to-text|image-text-to-text|vision|\bomni\b/i.test(v),
          );
          const supportsTools = joinedCaps.some((v) => /tool\s*use|function\s*calling/i.test(v))
            ? true
            : undefined;
          const supportsReasoning = joinedCaps.some((v) => /\breasoning\b/i.test(v))
            ? true
            : undefined;

          const item: CatalogResource = {
            name,
            displayName: typeof r.displayName === "string" ? r.displayName : undefined,
            isFree,
            ngcAvailable,
            usageCount,
            supportsVision: supportsVision || undefined,
            supportsTools,
            supportsReasoning,
            playgroundType: playgroundValues[0],
          };

          const keys = [normalizeNvidiaModelKey(name), normalizeNvidiaLookupKey(name)];
          const compact = compactNvidiaLookupKey(name);
          if (compact.length >= 6) keys.push(compact);

          for (const key of keys) {
            if (!key) continue;
            const existing = map.get(key);
            if (!existing || (item.isFree && !existing.isFree) || (item.usageCount > existing.usageCount && item.isFree === existing.isFree)) {
              map.set(key, item);
            }
          }
        }
      }

      const totalPages = Number(json?.resultPageTotal);
      if (Number.isFinite(totalPages) && totalPages > 0) {
        if (page + 1 >= totalPages) break;
      } else if (pageItemCount < NGC_PAGE_SIZE) {
        break;
      }
    }
  } catch (err) {
    console.warn("[nvidia-discovery] NGC Catalog indisponível:", (err as Error)?.message);
  }
  return map;
}

const NON_CHAT_NVIDIA_ID_RE =
  /embed|rerank|ranking|reward|guard|topic-control|clip|whisper|stt|tts|transcribe|bge-|voicechat|gliner2|synthetic-video-detector|riva-translate|trellis|nemotron-.*-decision|pplx-decider/i;

const NON_CHAT_NVIDIA_TYPE_RE =
  /^(embedding|rerank|classifier|classification|detector|asr|tts|stt|diffusion|3d|image-gen|audio)$/i;

const NVIDIA_VISION_ID_RE =
  /(?:^|[\/\-_:])(vlm|vl|vision|omni|gemma-3|gemma-4|llama-4|pixtral|llava|internvl|molmo|neva|vila|paligemma|kosmos|kimi-k[2-9]|inkling-2|glm-5|step-5|super-vl|cosmos-reason)(?:$|[\/\-_:.])/i;

/** Determina se um item bruto retornado por `/v1/models` é endpoint de chat utilizável. */
export function isNvidiaChatModelPayload(raw: unknown): boolean {
  const m = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const id = String(m.id || "").trim();
  if (!id) return false;

  if (Array.isArray(m.supported_endpoints) && m.supported_endpoints.length > 0) {
    const hasChat = m.supported_endpoints.some((ep) => /chat\/completions/i.test(String(ep)));
    if (!hasChat) return false;
  }

  const modelType = typeof m.model_type === "string" ? m.model_type.trim() : "";
  if (modelType && NON_CHAT_NVIDIA_TYPE_RE.test(modelType)) {
    return false;
  }

  return !NON_CHAT_NVIDIA_ID_RE.test(id);
}

async function fetchNvidiaModelsCatalog(timeoutMs = 12000): Promise<NvidiaModel[] | null> {
  const apiKey = await getKey();
  if (!apiKey) return null;

  const [modelsRes, catalogMap] = await Promise.all([
    fetch("https://integrate.api.nvidia.com/v1/models", {
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      signal: AbortSignal.timeout(timeoutMs),
    }).catch(() => null),
    fetchNgcCatalogMap(),
  ]);

  const json = modelsRes && modelsRes.ok ? await modelsRes.json().catch(() => ({})) : null;
  const list: unknown[] = Array.isArray(json?.data) ? json.data : [];

  if (!list.length) {
    return CACHE?.models?.length ? CACHE.models : FALLBACK_NVIDIA_MODELS;
  }

  const prevById = new Map((CACHE?.models || []).map((m) => [m.id, m]));
  let checkQuarantined: ((provider: string, rawModel: string) => boolean) | null = null;
  try {
    const mod = await import("@/lib/ai-smart-free-router");
    if ("isModelQuarantined" in mod && typeof mod.isModelQuarantined === "function") {
      checkQuarantined = mod.isModelQuarantined;
    }
  } catch {
    checkQuarantined = null;
  }

    // Filtra modelos não-chat (embeddings, rerank, decisions, PII/video detectors, translate, etc.)
  // Observação crítica: estar presente em `/v1/models` já prova que o endpoint está vivo no gateway;
  // nunca descartamos modelos vivos por `AVAILABLE="false"` do NGC (usado por modelos Free Preview novos).
  const models: NvidiaModel[] = list
    .filter((raw: unknown) => {
      if (!isNvidiaChatModelPayload(raw)) return false;
      const m = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
      const id = String(m.id || "").trim();
      if (checkQuarantined && checkQuarantined("nvidia", id)) {
        return false;
      }
      return true;
    })
    .map((raw: unknown) => {
      const m = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
      const id = String(m.id || "");
      const ownedBy = typeof m.owned_by === "string" ? m.owned_by : undefined;
      const cat =
        catalogMap.get(normalizeNvidiaModelKey(id)) ??
        catalogMap.get(normalizeNvidiaLookupKey(id)) ??
        catalogMap.get(compactNvidiaLookupKey(id));

      const isFreeEndpoint = cat
        ? cat.isFree
        : catalogMap.size === 0
          ? Boolean(prevById.get(id)?.isFreeEndpoint ?? FALLBACK_FREE_IDS.has(id))
          : false;
      const usageCount = cat ? cat.usageCount : undefined;
      const name = formatDisplayName(id, cat?.displayName);

      const rawModelType = typeof m.model_type === "string" ? m.model_type.toLowerCase() : "";
      const supportsVision = Boolean(
        cat?.supportsVision || rawModelType === "vlm" || NVIDIA_VISION_ID_RE.test(id),
      );
      const inputModalities = supportsVision ? ["text", "image"] : ["text"];

      const rawSupportsTools = typeof m.supports_tools === "boolean" ? m.supports_tools : undefined;
      const supportsTools =
        rawSupportsTools ?? cat?.supportsTools ?? !/reward|math|code-only|r1\b/i.test(id);

      const supportsStructuredOutputs =
        typeof m.supports_structured_output === "boolean"
          ? m.supports_structured_output
          : typeof m.supports_structured_outputs === "boolean"
            ? m.supports_structured_outputs
            : undefined;

      const rawSupportsThinking =
        typeof m.supports_thinking === "boolean" ? m.supports_thinking : undefined;
      const supportsReasoning =
        rawSupportsThinking ??
        cat?.supportsReasoning ??
        (/thinking|reasoning|\br1\b|qwen3|qwq|kimi-k[23]/i.test(id) ? true : undefined);

      const rawContext =
        typeof m.context_window === "number" && Number.isFinite(m.context_window) && m.context_window > 0
          ? m.context_window
          : typeof m.context_length === "number" && Number.isFinite(m.context_length) && m.context_length > 0
            ? m.context_length
            : undefined;
      const contextLength =
        rawContext ?? (/405b|70b|nemotron|kimi|glm-5|inkling|minimax|laguna|step-5/i.test(id) ? 128000 : 32768);

      const supportedEndpoints = Array.isArray(m.supported_endpoints)
        ? m.supported_endpoints.map((ep) => String(ep))
        : undefined;

      return {
        id,
        name,
        description: isFreeEndpoint
          ? `NVIDIA NIM · Free Endpoint (${ownedBy || "system"})`
          : `NVIDIA NIM (${ownedBy || "system"})`,
        supportsTools,
        supportsStructuredOutputs,
        supportsReasoning,
        supportsVision,
        inputModalities,
        supportedEndpoints,
        ownedBy,
        isFreeEndpoint,
        available: true,
        usageCount,
        contextLength,
      };
    });

  // Ordena: Free Endpoints primeiro, depois por popularidade/invocações
  models.sort((a, b) => {
    if (a.isFreeEndpoint && !b.isFreeEndpoint) return -1;
    if (!a.isFreeEndpoint && b.isFreeEndpoint) return 1;
    const uA = a.usageCount || 0;
    const uB = b.usageCount || 0;
    if (uA !== uB) return uB - uA;
    return a.name.localeCompare(b.name, "pt-BR");
  });

  const finalModels = models.length > 0 ? models : FALLBACK_NVIDIA_MODELS;
  CACHE = { models: finalModels, at: Date.now() };
  return finalModels;
}

/**
 * Lista modelos NVIDIA NIM que suportam chat e geração de texto em tempo real.
 * Cruza a API com o catálogo NGC para marcar Free Endpoint e disponibilidade.
 * Retorna [] se nenhuma API key NVIDIA estiver configurada.
 */
export async function listAvailableNvidiaModels(force = false, timeoutMs = 12000): Promise<NvidiaModel[]> {
  const age = CACHE ? Date.now() - CACHE.at : Infinity;
  if (!force && CACHE && age < TTL_MS) {
    if (age >= STALE_REFRESH_MS && !IN_FLIGHT_REFRESH) {
      IN_FLIGHT_REFRESH = fetchNvidiaModelsCatalog(timeoutMs)
        .then((m) => m || CACHE?.models || [])
        .catch(() => CACHE?.models || [])
        .finally(() => {
          IN_FLIGHT_REFRESH = null;
        });
    }
    return CACHE.models;
  }

  try {
    if (!IN_FLIGHT_REFRESH || force) {
      IN_FLIGHT_REFRESH = fetchNvidiaModelsCatalog(timeoutMs).finally(() => {
        IN_FLIGHT_REFRESH = null;
      });
    }
    const fresh = await IN_FLIGHT_REFRESH;
    if (!fresh) return [];
    return fresh;
  } catch (err) {
    console.warn("[nvidia-discovery] Falha ao listar modelos:", (err as Error)?.message);
    return CACHE?.models?.length ? CACHE.models : FALLBACK_NVIDIA_MODELS;
  }
}

/** Invalida o cache — usar quando o admin trocar a API key. */
export function invalidateNvidiaModelsCache() {
  CACHE = null;
}
