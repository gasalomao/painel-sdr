import { NextRequest, NextResponse } from "next/server";
import { supabaseAdmin } from "@/lib/supabase_admin";
import { requireClientId } from "@/lib/tenant";
import { listAvailableOpenRouterModels, invalidateOpenRouterModelsCache } from "@/lib/openrouter-model-discovery";
import { listAvailableGatewayModels } from "@/lib/gateway-model-discovery";
import { listAvailableNvidiaModels, invalidateNvidiaModelsCache } from "@/lib/nvidia-model-discovery";
import { formatModelRef } from "@/lib/ai-provider";
import {
  AUTO_FREE_FAST_MODEL_REF,
  AUTO_FREE_MODEL_REF,
  isModelQuarantined,
  scoreFreeModelCandidate,
} from "@/lib/ai-smart-free-router";

// Lê com service role pra contornar RLS (mesmo motivo que ai-organize).
const adminClient = supabaseAdmin;

/**
 * Modelo unificado exibido nos seletores. `id` é o valor STORABLE (com prefixo
 * de provedor pro OpenRouter/Gateway/NVIDIA; "bare" pro Gemini — retrocompatível).
 * `rawId` é o id puro do provedor (pra exibição). `provider` permite agrupar.
 */
export type UnifiedModel = {
  id: string;          // valor salvo no banco (ex: "gemini-2.5-flash", "openrouter:...", "gateway:gpt-5", "combo:principal", "nvidia:meta/llama-3.1-70b-instruct")
  rawId: string;       // id puro do provedor (ex: "anthropic/claude-3.5-sonnet", "gpt-5", "principal")
  name: string;
  description?: string;
  provider: "gemini" | "openrouter" | "gateway" | "combo" | "nvidia";
  supportsTools: boolean;
  supportsVision: boolean;
  isFreeEndpoint?: boolean;
};

const KNOWN_MULTIMODAL_MODEL_RE =
  /(?:^|[\/\-_:])(claude|gpt-4o|gpt-4\.1|gpt-4\.5|gpt-5|o3|o4|gemini|gemma-3|gemma-4|llama-4|pixtral|vision|vl|vlm|omni|multimodal|llava|internvl|molmo|neva|vila|paligemma|kosmos|kimi-k[2-9]|inkling-2|glm-5|step-5|super-vl|cosmos-reason|mistral-medium-3|mistral-small-3\.1)(?:$|[\/\-_:.])/i;

const KNOWN_NON_VISION_MODEL_RE =
  /(?:baidu\/ernie-5\.5-flash-preview|\b(embedding|embed|rerank|aqa|tts|stt|whisper|deepseek-chat|deepseek-reasoner|ds_internal)\b)/i;

function extractRawInputModalities(model: unknown): string[] | undefined {
  if (!model || typeof model !== "object") return undefined;
  const rec = model as {
    inputModalities?: unknown;
    architecture?: { input_modalities?: unknown };
  };
  const direct = rec.inputModalities;
  if (Array.isArray(direct)) return direct.map(String);
  const arch = rec.architecture?.input_modalities;
  if (Array.isArray(arch)) return arch.map(String);
  return undefined;
}

function resolveSupportsVision(
  provider: UnifiedModel["provider"],
  rawId: string,
  inputModalities?: string[],
): boolean {
  const cleanId = (rawId || "").trim();
  if (!cleanId) return false;
  if (KNOWN_NON_VISION_MODEL_RE.test(cleanId)) return false;

  if (Array.isArray(inputModalities) && inputModalities.length > 0) {
    return inputModalities.some((mod) => mod.trim().toLowerCase() === "image");
  }

  if (provider === "gemini") {
    return true;
  }

  if (provider === "combo") {
    return true;
  }

  if (provider === "openrouter") {
    return KNOWN_MULTIMODAL_MODEL_RE.test(cleanId);
  }

  // Gateway e NVIDIA nem sempre expõem `architecture.input_modalities` em `/models`
  return KNOWN_MULTIMODAL_MODEL_RE.test(cleanId);
}

async function listGemini(apiKey: string): Promise<UnifiedModel[]> {
  try {
    const res = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models?key=${apiKey}`,
      { signal: AbortSignal.timeout(12000) }
    );
    const json = await res.json();
    if (!res.ok || !Array.isArray(json?.models)) return [];
    return json.models
      .filter((m: any) =>
        m.name?.includes("gemini") &&
        Array.isArray(m.supportedGenerationMethods) &&
        m.supportedGenerationMethods.includes("generateContent"))
      .map((m: any) => {
        const rawId = String(m.name).replace("models/", "");
        return {
          id: rawId,                 // Gemini fica "bare" (retrocompatível).
          rawId,
          name: m.displayName || rawId,
          description: m.description,
          provider: "gemini" as const,
          supportsTools: true,       // todos os Gemini generateContent suportam tools.
          supportsVision: resolveSupportsVision("gemini", rawId),
        };
      });
  } catch {
    return [];
  }
}

export async function GET(req: NextRequest) {
  try {
    const auth = await requireClientId(req);
    if (!auth.ok) return auth.response;

    if (!adminClient) {
      return NextResponse.json({ success: false, error: "DB indisponível", models: [] }, { status: 500 });
    }

    const searchParams = req.nextUrl?.searchParams ?? new URL(req.url).searchParams;
    const forceRefresh =
      searchParams.get("refresh") === "1" || searchParams.get("refresh") === "true";

    const { getAiKeys, invalidateAiKeysCache } = await import("@/lib/ai-keys");
    if (forceRefresh) {
      invalidateAiKeysCache();
      invalidateNvidiaModelsCache();
      invalidateOpenRouterModelsCache();
    }
    const aiKeys = await getAiKeys();
    const configuredCombos = aiKeys.aiCombos;
    const geminiKey = aiKeys.gemini;
    const nvidiaKey = aiKeys.nvidia;
    const openrouterKey = aiKeys.openrouter || aiKeys.openrouterKeys[0] || null;
    const { countActiveTokens } = await import("@/lib/deepseek-chat-manager");
    const hasDeepSeekTokens = countActiveTokens() > 0;
    const gatewayConfigured = aiKeys.gatewayEndpoints.length > 0 || hasDeepSeekTokens;

    if (!geminiKey && !openrouterKey && !gatewayConfigured && !nvidiaKey) {
      return NextResponse.json({
        success: false,
        error: "Nenhuma fonte de IA configurada. Salve sua chave Gemini/OpenRouter/NVIDIA ou conecte o Gateway de Assinatura em Configurações.",
        models: [],
      });
    }

    // Busca em paralelo as fontes configuradas (real-time, sem hardcode).
    const [gemini, openrouter, gateway, nvidia] = await Promise.all([
      geminiKey ? listGemini(geminiKey) : Promise.resolve([] as UnifiedModel[]),
      openrouterKey
        ? listAvailableOpenRouterModels(forceRefresh).then((list) => {
            const healthy = list.filter((m) => !isModelQuarantined("openrouter", m.id));
            const sorted = [...healthy].sort((a, b) => {
              const aFree = Boolean(a.isFree);
              const bFree = Boolean(b.isFree);
              if (aFree && bFree) {
                const sA = scoreFreeModelCandidate(
                  {
                    provider: "openrouter",
                    rawId: a.id,
                    name: a.name,
                    description: a.description,
                    contextLength: a.contextLength,
                    maxCompletionTokens: a.maxCompletionTokens,
                    created: a.created,
                    supportsTools: a.supportsTools,
                    supportsStructuredOutputs: a.supportsStructuredOutputs,
                    supportsReasoning: a.supportsReasoning,
                    inputModalities: a.inputModalities,
                    outputModalities: a.outputModalities,
                  },
                  { profile: "agent", requireTools: true },
                );
                const sB = scoreFreeModelCandidate(
                  {
                    provider: "openrouter",
                    rawId: b.id,
                    name: b.name,
                    description: b.description,
                    contextLength: b.contextLength,
                    maxCompletionTokens: b.maxCompletionTokens,
                    created: b.created,
                    supportsTools: b.supportsTools,
                    supportsStructuredOutputs: b.supportsStructuredOutputs,
                    supportsReasoning: b.supportsReasoning,
                    inputModalities: b.inputModalities,
                    outputModalities: b.outputModalities,
                  },
                  { profile: "agent", requireTools: true },
                );
                if (sB !== sA) return sB - sA;
              }
              if (aFree !== bFree) return aFree ? -1 : 1;
              return a.name.localeCompare(b.name, "pt-BR");
            });
            return sorted.map((m): UnifiedModel => {
              const modalities = extractRawInputModalities(m);
              return {
                id: formatModelRef("openrouter", m.id),
                rawId: m.id,
                name: m.name,
                description: m.description,
                provider: "openrouter",
                supportsTools: m.supportsTools,
                supportsVision: resolveSupportsVision("openrouter", m.id, modalities),
                isFreeEndpoint: m.isFree,
              };
            });
          })
        : Promise.resolve([] as UnifiedModel[]),
      gatewayConfigured
        ? listAvailableGatewayModels().then((list) => {
            // Com mais de uma conta conectada, mostra de qual conexão é o modelo.
            const multi = new Set(list.map((m) => m.endpointId)).size > 1;
            return list.map((m): UnifiedModel => {
              const modalities = extractRawInputModalities(m);
              return {
                id: formatModelRef("gateway", m.id),
                rawId: m.id,
                name: m.name,
                description: [
                  m.ownedBy ? `Conta/assinatura · ${m.ownedBy}` : "Conta/assinatura",
                  multi && m.endpointLabel ? m.endpointLabel : null,
                ].filter(Boolean).join(" · "),
                provider: "gateway",
                supportsTools: m.supportsTools,
                supportsVision: resolveSupportsVision("gateway", m.id, modalities),
              };
            });
          })
        : Promise.resolve([] as UnifiedModel[]),
      nvidiaKey
        ? listAvailableNvidiaModels(forceRefresh).then((list) =>
            list
              .filter((m) => m.available !== false && !isModelQuarantined("nvidia", m.id))
              .map((m): UnifiedModel => {
                const modalities = extractRawInputModalities(m);
                const supportsVision =
                  typeof m.supportsVision === "boolean"
                    ? m.supportsVision
                    : resolveSupportsVision("nvidia", m.id, modalities);
                return {
                  id: formatModelRef("nvidia", m.id),
                  rawId: m.id,
                  name: m.name,
                  description: m.description || "NVIDIA NIM AI Foundation Endpoint",
                  provider: "nvidia",
                  supportsTools: m.supportsTools,
                  supportsVision,
                  isFreeEndpoint: m.isFreeEndpoint,
                };
              }),
          )
        : Promise.resolve([] as UnifiedModel[]),
    ]);

    const autoFreeModels: UnifiedModel[] = [
      {
        id: AUTO_FREE_MODEL_REF,
        rawId: AUTO_FREE_MODEL_REF,
        name: "🧠 Automático Inteligente (Melhor Free em Tempo Real)",
        description:
          "Avalia sozinho o catálogo ao vivo (OpenRouter + NVIDIA + Gateway) e escolhe o modelo gratuito mais inteligente e saudável",
        provider: "combo",
        supportsTools: true,
        supportsVision: true,
        isFreeEndpoint: true,
      },
      {
        id: AUTO_FREE_FAST_MODEL_REF,
        rawId: AUTO_FREE_FAST_MODEL_REF,
        name: "⚡ Automático Ultra-Rápido (Avaliadores & Resumos Free)",
        description:
          "Escolhe em tempo real o modelo gratuito instruct mais rápido e econômico, sem gasto oculto com thinking",
        provider: "combo",
        supportsTools: true,
        supportsVision: true,
        isFreeEndpoint: true,
      },
    ];

    const comboModels: UnifiedModel[] = [
      ...autoFreeModels,
      ...configuredCombos.map((c) => ({
        id: formatModelRef("combo", c.id),
        rawId: c.id,
        name: c.name,
        description: c.description || `${c.models.length} modelos em cascata resiliente`,
        provider: "combo" as const,
        supportsTools: true,
        supportsVision: resolveSupportsVision("combo", c.id),
      })),
    ];

    // NVIDIA NIM tem prioridade máxima nos seletores, seguido por combo, gateway, openrouter e gemini.
    const models = [...nvidia, ...comboModels, ...gateway, ...openrouter, ...gemini];
    return NextResponse.json({
      success: true,
      models,
      providers: {
        combo: { configured: comboModels.length > 0, count: comboModels.length },
        gemini: { configured: !!geminiKey, count: gemini.length },
        nvidia: { configured: !!nvidiaKey, count: nvidia.length },
        openrouter: { configured: !!openrouterKey, count: openrouter.length },
        gateway: { configured: gatewayConfigured, count: gateway.length },
      },
    });
  } catch (err: any) {
    return NextResponse.json({ success: false, error: err.message, models: [] }, { status: 500 });
  }
}
