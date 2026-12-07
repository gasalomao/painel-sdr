/**
 * Transcrição de áudio via OpenRouter (modelos multimodal com input de áudio).
 *
 * Estratégia de fallback 9Router-style:
 *   1. Cadeia de modelos: GRÁTIS primeiro (listOpenRouterAudioModels), cap em 8.
 *   2. Pra cada modelo, tenta TODAS as chaves salvas (rotação em 429/402/401).
 *   3. Falhou modelo+chave → próximo modelo. Nenhum funcionou → null
 *      (o caller cai pro whisper/gemini, espelho do "falhou Gemini → Whisper").
 *
 * API: POST https://openrouter.ai/api/v1/chat/completions (OpenAI-compatible)
 * com content part { type: "input_audio", input_audio: { data, format } }.
 */

import { getAiKeys } from "@/lib/ai-keys";
import {
  listOpenRouterAudioModels,
  isCompletelyFreePricing,
  type OpenRouterModel,
} from "@/lib/openrouter-model-discovery";

const MAX_MODELS = 8;

// ============================================================================
// SAÚDE (escalabilidade): não re-tentar o que já sabemos que está quebrado.
//
// Visto ao vivo na OpenRouter:
//   - Modelos :free de áudio exigem saldo ≥ US$0.50 (402 "requires at least
//     $0.50 in balance for audio") e alguns só liberam pra harnesses
//     aprovados (403). Sem depósito, TODA tentativa falha — e cada áudio do
//     WhatsApp pagaria segundos de tentativas fúteis antes do fallback.
//   - Cache por modelo bloqueado (403/400/404): pula sem rede por 30min.
//   - Circuit breaker global: se NENHUM modelo respondeu, OpenRouter fica
//     marcada indisponível por 10min — áudios vão direto whisper→Gemini.
// ============================================================================
const BLOCKED_MODEL_TTL_MS = 30 * 60_000;
const OR_UNAVAILABLE_TTL_MS = 10 * 60_000;
const blockedModels = new Map<string, number>(); // id → timestamp-limite
let orUnavailableUntil = 0;

/** Reset do estado de saúde — uso em testes. */
export function __resetOpenRouterHealthForTests(): void {
  blockedModels.clear();
  orUnavailableUntil = 0;
}

function pruneBlockedModels(now = Date.now()): void {
  for (const [id, until] of blockedModels) {
    if (until <= now) blockedModels.delete(id);
  }
}
/**
 * Webhook do WhatsApp tem ~30s de janela (Evolution). Orçamento total da
 * cadeia OpenRouter: 15s hard cap — o timeout por chamada é encurtado pro que
 * sobrar do orçamento, então nunca estoura.
 */
const BUDGET_MS = 15_000;
const PER_CALL_MS = 12_000;

const PROMPT =
  "Transcreva esse áudio em Português (BR). Devolva APENAS o texto transcrito, sem aspas, sem prefixo, sem explicação. Se não entender, devolva '[áudio inaudível]'.";

/** Deriva o `format` exigido pelo input_audio do mimetype (WhatsApp manda ogg/opus). */
export function audioFormatFromMime(mime: string | null | undefined): string {
  const sub = (mime || "").split(";")[0].split("/")[1]?.toLowerCase() || "";
  if (sub === "mpeg" || sub === "mp3") return "mp3";
  if (sub === "oga" || sub === "opus") return "ogg";
  if (sub === "wav" || sub === "wave" || sub === "x-wav") return "wav";
  if (sub === "flac" || sub === "x-flac") return "flac";
  if (sub === "aac") return "aac";
  if (sub === "webm") return "webm";
  if (sub === "m4a" || sub === "x-m4a" || sub === "mp4") return "m4a";
  return "ogg";
}

/**
 * Constrói a cadeia de tentativas.
 * - COM customOrder (escolhido na UI): usa exatamente essa ordem, descartando
 *   ids que não estão na lista de modelos de áudio atuais ou duplicados.
 * - SEM customOrder: grátis primeiro, depois pagos; no máx MAX_MODELS.
 * Pura — testável sem rede.
 */
export function buildAudioAttemptChain(
  models: Array<Pick<OpenRouterModel, "id" | "pricing">>,
  max = MAX_MODELS,
  customOrder?: string[],
  opts?: { freeOnlyCustomOrder?: boolean },
): string[] {
  const modelById = new Map(models.map((m) => [m.id, m]));
  if (customOrder?.length) {
    const seenCustom = new Set<string>();
    const ordered: string[] = [];
    for (const id of customOrder) {
      const matched = modelById.get(id);
      if (!matched || seenCustom.has(id)) continue;
      if (opts?.freeOnlyCustomOrder && !isCompletelyFreePricing(matched.pricing, matched.id)) {
        continue;
      }
      seenCustom.add(id);
      ordered.push(id);
      if (ordered.length >= max) break;
    }
    return ordered;
  }

  const free = models.filter((m) => isCompletelyFreePricing(m.pricing, m.id)).map((m) => m.id);
  const paid = models.filter((m) => !isCompletelyFreePricing(m.pricing, m.id)).map((m) => m.id);
  const seen = new Set<string>();
  const out: string[] = [];
  for (const id of [...free, ...paid]) {
    if (!seen.has(id)) { seen.add(id); out.push(id); }
    if (out.length >= max) break;
  }
  return out;
}

export type OpenRouterTranscriptionUsage = {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  costUsd?: number;
};

export type OpenRouterTranscription = {
  text: string;
  model: string;
  usage?: OpenRouterTranscriptionUsage;
};

class OpenRouterAttemptError extends Error {
  keyLevel?: boolean;
  modelLevel?: boolean;
  constructor(message: string, opts?: { keyLevel?: boolean; modelLevel?: boolean }) {
    super(message);
    this.keyLevel = opts?.keyLevel;
    this.modelLevel = opts?.modelLevel;
  }
}

function isInaudibleSentinel(text: string): boolean {
  const cleaned = text.trim();
  if (!cleaned) return true;
  return /^\[?\s*(?:(?:á|a)udio\s+)?inaud[ií]vel\s*\]?[.!]*$/i.test(cleaned);
}

type CallOnceResult = {
  text: string | null;
  responded: boolean;
  usage?: OpenRouterTranscriptionUsage;
};

async function callOnce(
  modelId: string,
  apiKey: string,
  cleanBase64: string,
  format: string,
  timeoutMs: number,
): Promise<CallOnceResult> {
  const res = await fetch("https://openrouter.ai/api/v1/chat/completions", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
      "HTTP-Referer": "https://painel-sdr.local",
      "X-Title": "Painel SDR",
    },
    body: JSON.stringify({
      model: modelId,
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: PROMPT },
            { type: "input_audio", input_audio: { data: cleanBase64, format } },
          ],
        },
      ],
    }),
    signal: AbortSignal.timeout(timeoutMs),
  });

  // 401/402/429 = problema de CHAVE (próxima chave pode resolver).
  if (res.status === 401 || res.status === 402 || res.status === 429) {
    throw new OpenRouterAttemptError(`openrouter ${res.status}`, { keyLevel: true });
  }
  // 400/403/404 = problema de MODELO (bloqueado/não existe/rejeitou o payload)
  // — trocar chave não resolve nenhum pouco. Visto ao vivo: ":free" responde
  // 403 "only available on agentic harnesses".
  if (res.status === 400 || res.status === 403 || res.status === 404) {
    throw new OpenRouterAttemptError(
      `openrouter ${res.status}: ${(await res.text()).slice(0, 200)}`,
      { modelLevel: true },
    );
  }
  if (!res.ok) {
    throw new OpenRouterAttemptError(`openrouter ${res.status}: ${(await res.text()).slice(0, 200)}`);
  }
  const json = (await res.json()) as {
    choices?: Array<{ message?: { content?: unknown } }>;
    usage?: { prompt_tokens?: unknown; completion_tokens?: unknown; total_tokens?: unknown; cost?: unknown };
  };
  const rawText = String(json?.choices?.[0]?.message?.content ?? "").trim();
  const promptTokens = Number(json?.usage?.prompt_tokens) || 0;
  const completionTokens = Number(json?.usage?.completion_tokens) || 0;
  const totalTokens = Number(json?.usage?.total_tokens) || promptTokens + completionTokens;
  const costUsd = typeof json?.usage?.cost === "number" ? json.usage.cost : undefined;
  const usage =
    totalTokens > 0
      ? {
          promptTokens,
          completionTokens,
          totalTokens,
          ...(costUsd !== undefined ? { costUsd } : {}),
        }
      : undefined;

  if (!rawText || isInaudibleSentinel(rawText)) {
    return { text: null, responded: true, usage };
  }
  return { text: rawText, responded: true, usage };
}

/**
 * Tenta transcrever com a cadeia completa (modelo × chave). Retorna na 1ª
 * sucesso; null se tudo falhar ou não houver chave/modelo configurado.
 *
 * @param opts.models Ordem escolhida pelo usuário na UI (se presente, VENCE a
 *                    ordenação grátis-primeiro; ids desconhecidos são ignorados).
 */
export async function transcribeAudioWithOpenRouter(
  base64: string,
  mimetype: string,
  opts?: { models?: string[]; allowPaidCustomOrder?: boolean },
): Promise<OpenRouterTranscription | null> {
  // Circuit breaker aberto → nem consulta catálogo; caller cai pro fallback.
  if (Date.now() < orUnavailableUntil) return null;

  try {
    const [keysInfo, audioModels] = await Promise.all([
      getAiKeys(),
      listOpenRouterAudioModels(),
    ]);
    const keys = keysInfo.openrouterKeys.filter(Boolean);
    pruneBlockedModels();
    const chain = buildAudioAttemptChain(audioModels, MAX_MODELS, opts?.models, {
      freeOnlyCustomOrder: opts?.allowPaidCustomOrder === false,
    }).filter((id) => !blockedModels.has(id));
    if (!keys.length || !chain.length) return null;

    const cleanBase64 = base64.replace(/^data:.*?;base64,/, "");
    const format = audioFormatFromMime(mimetype);
    const start = Date.now();
    let attempted = 0;
    let anyModelResponded = false;

    for (const modelId of chain) {
      for (const apiKey of keys) {
        // Orçamento global: não começa nova chamada sem tempo restante mínimo.
        const remaining = BUDGET_MS - (Date.now() - start);
        if (remaining < 500) return null;
        attempted++;
        try {
          const result = await callOnce(modelId, apiKey, cleanBase64, format, Math.min(PER_CALL_MS, remaining));
          if (result.responded) anyModelResponded = true;
          if (result.text) {
            return {
              text: result.text,
              model: modelId,
              ...(result.usage ? { usage: result.usage } : {}),
            };
          }
          // Resposta válida vazia ou "[áudio inaudível]": não desperdiça outras chaves no mesmo modelo
          // e libera fallback para próximo modelo / Whisper / Gemini.
          if (result.responded) break;
        } catch (err: unknown) {
          const attemptErr = err instanceof OpenRouterAttemptError ? attemptErrOr(err) : null;
          const errMsg = err instanceof Error ? err.message : String(err);
          console.warn(
            `[openrouter-transcribe] ${modelId} falhou${attemptErr?.keyLevel ? " (chave)" : attemptErr?.modelLevel ? " (modelo bloqueado)" : ""}:`,
            errMsg.slice(0, 160),
          );
          // Erro de modelo → nenhuma chave vai resolve; pula pro próximo modelo
          // e memoriza pra não re-tentar nos próximos áudios.
          if (attemptErr?.modelLevel) {
            blockedModels.set(modelId, Date.now() + BLOCKED_MODEL_TTL_MS);
            break;
          }
        }
      }
    }
    // Tentou e nenhum modelo respondeu — abre o breaker por um tempo.
    if (attempted > 0 && !anyModelResponded) orUnavailableUntil = Date.now() + OR_UNAVAILABLE_TTL_MS;
    return null;
  } catch (err: unknown) {
    console.warn("[openrouter-transcribe] Erro geral:", err instanceof Error ? err.message : String(err));
    return null;
  }
}

function attemptErrOr(err: OpenRouterAttemptError): OpenRouterAttemptError {
  return err;
}
