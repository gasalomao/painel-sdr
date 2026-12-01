import { supabaseAdmin as supabase } from "@/lib/supabase_admin";

export const DEFAULT_TTS_MAX_CHARS = 420;
export const DEFAULT_TTS_DAILY_CAP = 30;
export const DEFAULT_TTS_MODEL = "tts-1";
export const DEFAULT_TTS_VOICE = "nova";

export interface MirrorAudioPttConfig {
  enabled: boolean;
  maxChars: number;
  dailyCap: number;
  voice: string;
  model: string;
}

export interface InboundAudioCheckInput {
  inboundMessageType?: string | null;
  inboundText?: string | null;
  historico?: Array<{
    sender_type?: string | null;
    sender?: string | null;
    media_type?: string | null;
    message_type?: string | null;
    content?: string | null;
  }>;
}

export interface TtsSynthesisResult {
  ok: true;
  base64: string;
  mimetype: "audio/ogg; codecs=opus";
  fileName: string;
  chars: number;
  dailyCount: number;
  dailyCap: number;
}

export interface TtsSynthesisFailure {
  ok: false;
  reason: string;
}

export type SynthesizePttOutcome = TtsSynthesisResult | TtsSynthesisFailure;

interface DailyTtsUsagePayload {
  count: number;
  chars: number;
  updated_at: string;
}

function getBrtDateKey(now: Date = new Date()): string {
  const fmt = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Sao_Paulo",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });
  return fmt.format(now);
}

export function getTtsDailyUsageKey(clientId: string, now: Date = new Date()): string {
  return `tts_mirror_daily_usage:${clientId}:${getBrtDateKey(now)}`;
}

function clampPositiveInt(value: unknown, fallback: number, min: number, max: number): number {
  const num = Number(value);
  if (!Number.isFinite(num) || num <= 0) return fallback;
  return Math.max(min, Math.min(max, Math.floor(num)));
}

/**
 * Resolve configuração de espelhamento de áudio (PTT) do agente.
 * Aceita toggle na config do agente (`options.mirror_audio_ptt`) ou fallback em
 * `app_settings` (`agent_mirror_audio_ptt:<clientId>`), sem exigir migration.
 */
export async function resolveMirrorAudioPttConfig(
  clientId: string,
  agentOptions?: Record<string, unknown> | null,
): Promise<MirrorAudioPttConfig> {
  const opts = agentOptions || {};
  let enabled: boolean | null =
    typeof opts.mirror_audio_ptt === "boolean" ? opts.mirror_audio_ptt : null;
  let maxChars = clampPositiveInt(opts.mirror_audio_ptt_max_chars, DEFAULT_TTS_MAX_CHARS, 80, 900);
  let dailyCap = clampPositiveInt(opts.mirror_audio_ptt_daily_cap, DEFAULT_TTS_DAILY_CAP, 1, 500);
  let voice =
    typeof opts.mirror_audio_ptt_voice === "string" && opts.mirror_audio_ptt_voice.trim()
      ? opts.mirror_audio_ptt_voice.trim()
      : process.env.OPENAI_TTS_VOICE?.trim() || DEFAULT_TTS_VOICE;
  let model =
    typeof opts.mirror_audio_ptt_model === "string" && opts.mirror_audio_ptt_model.trim()
      ? opts.mirror_audio_ptt_model.trim()
      : process.env.OPENAI_TTS_MODEL?.trim() || DEFAULT_TTS_MODEL;

  if (clientId && supabase) {
    try {
      const { data } = await supabase
        .from("app_settings")
        .select("value")
        .eq("key", `agent_mirror_audio_ptt:${clientId}`)
        .maybeSingle();

      const raw = data?.value;
      if (typeof raw === "string" && raw.trim()) {
        const trimmed = raw.trim();
        if (trimmed === "true" || trimmed === "1") {
          if (enabled === null) enabled = true;
        } else if (trimmed === "false" || trimmed === "0") {
          if (enabled === null) enabled = false;
        } else if (trimmed.startsWith("{")) {
          const parsed = JSON.parse(trimmed) as {
            enabled?: unknown;
            max_chars?: unknown;
            daily_cap?: unknown;
            voice?: unknown;
            model?: unknown;
          };
          if (enabled === null && typeof parsed.enabled === "boolean") {
            enabled = parsed.enabled;
          }
          if (parsed.max_chars !== undefined) {
            maxChars = clampPositiveInt(parsed.max_chars, maxChars, 80, 900);
          }
          if (parsed.daily_cap !== undefined) {
            dailyCap = clampPositiveInt(parsed.daily_cap, dailyCap, 1, 500);
          }
          if (typeof parsed.voice === "string" && parsed.voice.trim()) {
            voice = parsed.voice.trim();
          }
          if (typeof parsed.model === "string" && parsed.model.trim()) {
            model = parsed.model.trim();
          }
        }
      }
    } catch {
      // Fail-safe: mantém defaults/config do agente
    }
  }

  return {
    enabled: enabled === true,
    maxChars,
    dailyCap,
    voice,
    model,
  };
}

/**
 * Detecta se a última mensagem recebida do lead foi um áudio / PTT transcrito.
 */
export function wasLastInboundMessageAudio(input: InboundAudioCheckInput): boolean {
  const msgType = String(input.inboundMessageType || "").trim().toLowerCase();
  if (msgType === "audio" || msgType === "audiomessage" || msgType === "pttmessage" || msgType === "ptt") {
    return true;
  }

  const text = String(input.inboundText || "").trim();
  if (text.startsWith("🎤") || text.startsWith("[🎤")) {
    return true;
  }

  const history = Array.isArray(input.historico) ? input.historico : [];
  for (const row of history) {
    const sender = String(row?.sender_type || row?.sender || "").trim().toLowerCase();
    if (sender !== "customer") continue;
    const mediaType = String(row?.media_type || "").trim().toLowerCase();
    const messageType = String(row?.message_type || "").trim().toLowerCase();
    const content = String(row?.content || "").trim();
    if (
      mediaType === "audio" ||
      messageType === "audiomessage" ||
      messageType === "pttmessage" ||
      content.startsWith("🎤") ||
      content.startsWith("[🎤")
    ) {
      return true;
    }
    // Verifica apenas a última mensagem recebida do cliente (histórico vem em ordem desc)
    return false;
  }

  return false;
}

/**
 * Limpa markdown e valida se o texto é adequado para virar áudio curto (10-25s).
 * Mensagens com URLs, tags de imagem ou acima do limite de caracteres retornam null
 * para cair automaticamente no envio normal por texto.
 */
export function prepareTextForTts(rawText: string, maxChars: number = DEFAULT_TTS_MAX_CHARS): string | null {
  const source = String(rawText || "").trim();
  if (!source) return null;

  // Links e tags de imagem não devem ser lidos em voz alta em PTT.
  if (/https?:\/\/\S+/i.test(source) || /\[IMAGEM\s*:/i.test(source)) {
    return null;
  }

  const cleaned = source
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/[*_~`#>]/g, "")
    .replace(/\s+/g, " ")
    .trim();

  if (!cleaned || cleaned.length < 4 || cleaned.length > maxChars) {
    return null;
  }

  return cleaned;
}

async function readDailyTtsUsage(clientId: string, now: Date): Promise<DailyTtsUsagePayload> {
  if (!clientId || !supabase) {
    return { count: 0, chars: 0, updated_at: now.toISOString() };
  }
  try {
    const { data } = await supabase
      .from("app_settings")
      .select("value")
      .eq("key", getTtsDailyUsageKey(clientId, now))
      .maybeSingle();
    if (typeof data?.value === "string" && data.value.trim()) {
      const parsed = JSON.parse(data.value) as Partial<DailyTtsUsagePayload>;
      return {
        count: Number.isFinite(Number(parsed.count)) ? Math.max(0, Math.floor(Number(parsed.count))) : 0,
        chars: Number.isFinite(Number(parsed.chars)) ? Math.max(0, Math.floor(Number(parsed.chars))) : 0,
        updated_at: typeof parsed.updated_at === "string" ? parsed.updated_at : now.toISOString(),
      };
    }
  } catch {
    // ignore parse/db error
  }
  return { count: 0, chars: 0, updated_at: now.toISOString() };
}

async function writeDailyTtsUsage(
  clientId: string,
  now: Date,
  usage: DailyTtsUsagePayload,
): Promise<void> {
  if (!clientId || !supabase) return;
  try {
    await supabase
      .from("app_settings")
      .upsert(
        {
          key: getTtsDailyUsageKey(clientId, now),
          value: JSON.stringify(usage),
        },
        { onConflict: "key" },
      );
  } catch {
    // best-effort persistence
  }
}

/**
 * Sintetiza áudio curto natural (OGG/Opus) para envio como PTT no WhatsApp.
 * Faz fail-open gracioso para texto se faltar OPENAI_API_KEY, se ultrapassar o teto
 * diário do tenant, se o texto tiver link/exceder o limite, ou se houver erro HTTP.
 */
export async function synthesizePttAudioOggOpus(params: {
  clientId: string;
  text: string;
  maxChars?: number;
  dailyCap?: number;
  voice?: string;
  model?: string;
  apiKey?: string | null;
  now?: Date;
  fetchImpl?: typeof fetch;
}): Promise<SynthesizePttOutcome> {
  const now = params.now ?? new Date();
  const maxChars = clampPositiveInt(params.maxChars, DEFAULT_TTS_MAX_CHARS, 80, 900);
  const dailyCap = clampPositiveInt(params.dailyCap, DEFAULT_TTS_DAILY_CAP, 1, 500);
  const voice = (params.voice || process.env.OPENAI_TTS_VOICE || DEFAULT_TTS_VOICE).trim();
  const model = (params.model || process.env.OPENAI_TTS_MODEL || DEFAULT_TTS_MODEL).trim();
  const apiKey = (params.apiKey !== undefined ? params.apiKey : process.env.OPENAI_API_KEY) || "";

  if (!apiKey.trim()) {
    return { ok: false, reason: "missing_tts_api_key" };
  }

  const cleanText = prepareTextForTts(params.text, maxChars);
  if (!cleanText) {
    return { ok: false, reason: "text_not_eligible_for_ptt" };
  }

  const currentUsage = await readDailyTtsUsage(params.clientId, now);
  if (currentUsage.count >= dailyCap) {
    return { ok: false, reason: "daily_tts_cap_exceeded" };
  }

  const doFetch = params.fetchImpl ?? fetch;
  try {
    const response = await doFetch("https://api.openai.com/v1/audio/speech", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey.trim()}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model,
        voice,
        input: cleanText,
        response_format: "opus",
      }),
      signal: AbortSignal.timeout(15_000),
    });

    if (!response.ok) {
      return { ok: false, reason: `tts_http_${response.status}` };
    }

    const arrayBuf = await response.arrayBuffer();
    if (!arrayBuf || arrayBuf.byteLength === 0) {
      return { ok: false, reason: "tts_empty_audio" };
    }

    const base64 = Buffer.from(arrayBuf).toString("base64");
    const nextUsage: DailyTtsUsagePayload = {
      count: currentUsage.count + 1,
      chars: currentUsage.chars + cleanText.length,
      updated_at: now.toISOString(),
    };
    await writeDailyTtsUsage(params.clientId, now, nextUsage);

    const usdPerChar = /tts-1-hd/i.test(model) ? 30e-6 : 15e-6;
    const estimatedUsd = Math.round(cleanText.length * usdPerChar * 1e10) / 1e10;
    try {
      const { logTokenUsage } = await import("@/lib/token-usage");
      await logTokenUsage({
        source: "agent",
        sourceLabel: "Espelhamento Áudio PTT (TTS)",
        model,
        provider: "OpenAI",
        promptTokens: cleanText.length,
        completionTokens: 0,
        totalTokens: cleanText.length,
        costUsd: estimatedUsd,
        clientId: params.clientId || undefined,
        metadata: {
          kind: "tts_mirror",
          voice,
          chars: cleanText.length,
          estimated: true,
        },
      });
    } catch {
      // Telemetry never blocks PTT delivery
    }

    return {
      ok: true,
      base64,
      mimetype: "audio/ogg; codecs=opus",
      fileName: `ptt-${Date.now()}.ogg`,
      chars: cleanText.length,
      dailyCount: nextUsage.count,
      dailyCap,
    };
  } catch (err: unknown) {
    return {
      ok: false,
      reason: err instanceof Error ? err.message : "tts_request_failed",
    };
  }
}
