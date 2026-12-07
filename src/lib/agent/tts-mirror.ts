import net from "node:net";
import tls from "node:tls";
import { supabaseAdmin as supabase } from "@/lib/supabase_admin";

export const DEFAULT_TTS_MAX_CHARS = 420;
export const DEFAULT_TTS_DAILY_CAP = 30;
export const DEFAULT_TTS_MODEL = "tts-1";
export const DEFAULT_TTS_VOICE = "nova";

const REDIS_TTS_PREFIX = "sdr:tts_daily:";
const REDIS_TTS_TTL_SEC = 48 * 60 * 60;
const REDIS_IO_TIMEOUT_MS = 2_000;
const CAS_MAX_ATTEMPTS = 5;

export type TtsRedisExecutor = (
  args: string[],
  timeoutMs?: number,
) => Promise<string | number | null>;

let _customTtsRedisExecutor: TtsRedisExecutor | null = null;
const ttsMutexes = new Map<string, Promise<unknown>>();
const memoryDailyUsage = new Map<string, DailyTtsUsagePayload>();

export function setTtsMirrorRedisExecutorForTests(executor: TtsRedisExecutor | null): void {
  _customTtsRedisExecutor = executor;
}

export function resetTtsMirrorStateForTests(): void {
  ttsMutexes.clear();
  memoryDailyUsage.clear();
}

function encodeRespCommand(args: string[]): Buffer {
  const parts: string[] = [`*${args.length}\r\n`];
  for (const arg of args) {
    const str = String(arg);
    parts.push(`$${Buffer.byteLength(str, "utf8")}\r\n${str}\r\n`);
  }
  return Buffer.from(parts.join(""), "utf8");
}

function parseRespReply(raw: string): {
  complete: boolean;
  value: string | number | null;
  error?: string;
} {
  if (!raw) return { complete: false, value: null };
  const firstCrlf = raw.indexOf("\r\n");
  if (firstCrlf === -1) return { complete: false, value: null };

  const prefix = raw[0];
  const line = raw.slice(1, firstCrlf);

  if (prefix === "+") return { complete: true, value: line };
  if (prefix === "-") return { complete: true, value: null, error: line };
  if (prefix === ":") return { complete: true, value: Number(line) };
  if (prefix === "$") {
    const len = Number(line);
    if (len === -1) return { complete: true, value: null };
    const bodyStart = firstCrlf + 2;
    if (raw.length < bodyStart + len + 2) return { complete: false, value: null };
    return { complete: true, value: raw.slice(bodyStart, bodyStart + len) };
  }
  return { complete: true, value: null, error: `Unexpected RESP reply: ${raw.slice(0, 40)}` };
}

async function runNativeRedisCommand(
  redisUrl: string,
  args: string[],
  timeoutMs = REDIS_IO_TIMEOUT_MS,
): Promise<string | number | null> {
  const parsed = new URL(redisUrl);
  const useTls = parsed.protocol === "rediss:";
  const host = parsed.hostname || "127.0.0.1";
  const port = Number(parsed.port || (useTls ? 6380 : 6379));
  const password = parsed.password ? decodeURIComponent(parsed.password) : "";
  const username = parsed.username ? decodeURIComponent(parsed.username) : "";
  const dbIndex =
    parsed.pathname && parsed.pathname.length > 1 ? Number(parsed.pathname.slice(1)) : 0;

  return new Promise((resolve, reject) => {
    let settled = false;
    const socket = useTls
      ? tls.connect({ host, port, servername: host })
      : net.createConnection({ host, port });

    const finish = (err: Error | null, value?: string | number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      if (err) reject(err);
      else resolve(value ?? null);
    };

    const timer = setTimeout(() => {
      finish(new Error(`Redis timeout (${timeoutMs}ms)`));
    }, timeoutMs);
    if (typeof timer.unref === "function") timer.unref();

    const commands: string[][] = [];
    if (password) {
      commands.push(username ? ["AUTH", username, password] : ["AUTH", password]);
    }
    if (Number.isInteger(dbIndex) && dbIndex > 0) {
      commands.push(["SELECT", String(dbIndex)]);
    }
    commands.push(args);

    let stepIdx = 0;
    let buffer = "";

    const sendNext = () => {
      const cmd = commands[stepIdx];
      if (!cmd) {
        finish(null, null);
        return;
      }
      buffer = "";
      socket.write(encodeRespCommand(cmd));
    };

    socket.once("error", (err) => finish(err));
    socket.once(useTls ? "secureConnect" : "connect", () => {
      sendNext();
    });

    socket.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      const reply = parseRespReply(buffer);
      if (!reply.complete) return;
      if (reply.error) {
        finish(new Error(`Redis error: ${reply.error}`));
        return;
      }
      stepIdx++;
      if (stepIdx >= commands.length) {
        finish(null, reply.value);
      } else {
        sendNext();
      }
    });
  });
}

function hasRedisConfigured(): boolean {
  return Boolean(_customTtsRedisExecutor || String(process.env.REDIS_URL || "").trim());
}

async function execRedis(
  args: string[],
): Promise<{ available: boolean; value?: string | number | null }> {
  if (_customTtsRedisExecutor) {
    try {
      const value = await _customTtsRedisExecutor(args, REDIS_IO_TIMEOUT_MS);
      return { available: true, value };
    } catch {
      return { available: false };
    }
  }

  const redisUrl = String(process.env.REDIS_URL || "").trim();
  if (!redisUrl) return { available: false };

  try {
    const value = await runNativeRedisCommand(redisUrl, args, REDIS_IO_TIMEOUT_MS);
    return { available: true, value };
  } catch {
    return { available: false };
  }
}

async function withTtsMutex<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = ttsMutexes.get(key) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  ttsMutexes.set(key, current);
  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (ttsMutexes.get(key) === current) {
      ttsMutexes.delete(key);
    }
  }
}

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

interface TtsSlotReservation {
  reserved: boolean;
  backend: "redis" | "app_settings" | "memory";
  dailyCount: number;
  redisKey?: string;
}

function parseDailyTtsPayload(raw: unknown, fallbackIso: string): DailyTtsUsagePayload {
  if (typeof raw === "string" && raw.trim()) {
    try {
      const parsed = JSON.parse(raw) as Partial<DailyTtsUsagePayload>;
      return {
        count: Number.isFinite(Number(parsed.count)) ? Math.max(0, Math.floor(Number(parsed.count))) : 0,
        chars: Number.isFinite(Number(parsed.chars)) ? Math.max(0, Math.floor(Number(parsed.chars))) : 0,
        updated_at: typeof parsed.updated_at === "string" ? parsed.updated_at : fallbackIso,
      };
    } catch {
      // ignore invalid JSON
    }
  }
  return { count: 0, chars: 0, updated_at: fallbackIso };
}

async function readDailyTtsUsage(clientId: string, now: Date): Promise<DailyTtsUsagePayload> {
  const fallbackIso = now.toISOString();
  if (!clientId || !supabase) {
    return { count: 0, chars: 0, updated_at: fallbackIso };
  }
  try {
    const { data } = await supabase
      .from("app_settings")
      .select("value, updated_at")
      .eq("key", getTtsDailyUsageKey(clientId, now))
      .maybeSingle();
    return parseDailyTtsPayload(data?.value, fallbackIso);
  } catch {
    // ignore parse/db error
  }
  return { count: 0, chars: 0, updated_at: fallbackIso };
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
          updated_at: usage.updated_at,
        },
        { onConflict: "key" },
      );
  } catch {
    // best-effort persistence
  }
}

async function reserveDailyTtsSlot(
  clientId: string,
  now: Date,
  dailyCap: number,
  charDelta: number,
): Promise<TtsSlotReservation> {
  const usageKey = getTtsDailyUsageKey(clientId, now);
  const dateKey = getBrtDateKey(now);
  const redisKey = `${REDIS_TTS_PREFIX}${clientId}:${dateKey}`;

  return withTtsMutex(usageKey, async () => {
    if (hasRedisConfigured()) {
      const existing = await execRedis(["GET", redisKey]);
      if (existing.available) {
        if (existing.value === null || existing.value === undefined) {
          const initial = await readDailyTtsUsage(clientId, now);
          await execRedis(["SET", redisKey, String(initial.count), "NX", "EX", String(REDIS_TTS_TTL_SEC)]);
        }
        const inc = await execRedis(["INCR", redisKey]);
        if (inc.available && inc.value !== null && inc.value !== undefined) {
          await execRedis(["EXPIRE", redisKey, String(REDIS_TTS_TTL_SEC)]);
          const nextCount = Number(inc.value);
          if (nextCount > dailyCap) {
            await execRedis(["DECR", redisKey]);
            return { reserved: false, backend: "redis", dailyCount: nextCount - 1, redisKey };
          }
          return { reserved: true, backend: "redis", dailyCount: nextCount, redisKey };
        }
      }
    }

    if (clientId && supabase) {
      for (let attempt = 0; attempt < CAS_MAX_ATTEMPTS; attempt++) {
        try {
          const { data, error } = await supabase
            .from("app_settings")
            .select("value, updated_at")
            .eq("key", usageKey)
            .maybeSingle();

          if (error) break;

          const nowIso = new Date().toISOString();
          if (!data) {
            if (dailyCap <= 0) {
              return { reserved: false, backend: "app_settings", dailyCount: 0 };
            }
            const nextPayload: DailyTtsUsagePayload = {
              count: 1,
              chars: Math.max(0, charDelta),
              updated_at: nowIso,
            };
            const { error: insertErr } = await supabase.from("app_settings").insert({
              key: usageKey,
              value: JSON.stringify(nextPayload),
              updated_at: nowIso,
            });
            if (!insertErr) {
              return { reserved: true, backend: "app_settings", dailyCount: 1 };
            }
            const code = String((insertErr as { code?: string }).code || "");
            if (code === "23505") {
              continue;
            }
            break;
          }

          const row = data as { value?: string | null; updated_at?: string | null };
          const rawExisting = typeof row.value === "string" ? row.value : "";
          const parsed = parseDailyTtsPayload(rawExisting, nowIso);
          if (parsed.count >= dailyCap) {
            return { reserved: false, backend: "app_settings", dailyCount: parsed.count };
          }

          const nextPayload: DailyTtsUsagePayload = {
            count: parsed.count + 1,
            chars: parsed.chars + Math.max(0, charDelta),
            updated_at: nowIso,
          };

          let casQuery = supabase
            .from("app_settings")
            .update({
              value: JSON.stringify(nextPayload),
              updated_at: nowIso,
            })
            .eq("key", usageKey)
            .eq("value", rawExisting);

          if (typeof row.updated_at === "string" && row.updated_at) {
            casQuery = casQuery.eq("updated_at", row.updated_at);
          }

          const casRes = (await casQuery.select("key")) as {
            data?: unknown;
            error?: unknown;
          };
          if (!casRes?.error && Array.isArray(casRes?.data) && casRes.data.length > 0) {
            return { reserved: true, backend: "app_settings", dailyCount: nextPayload.count };
          }
        } catch {
          break;
        }
      }
    }

    const mem = memoryDailyUsage.get(usageKey) ?? {
      count: 0,
      chars: 0,
      updated_at: now.toISOString(),
    };
    if (mem.count >= dailyCap) {
      return { reserved: false, backend: "memory", dailyCount: mem.count };
    }
    const nextMem: DailyTtsUsagePayload = {
      count: mem.count + 1,
      chars: mem.chars + Math.max(0, charDelta),
      updated_at: new Date().toISOString(),
    };
    memoryDailyUsage.set(usageKey, nextMem);
    return { reserved: true, backend: "memory", dailyCount: nextMem.count };
  });
}

async function releaseDailyTtsSlot(
  clientId: string,
  now: Date,
  charDelta: number,
  reservation: TtsSlotReservation,
): Promise<void> {
  const usageKey = getTtsDailyUsageKey(clientId, now);
  await withTtsMutex(usageKey, async () => {
    if (reservation.backend === "redis" && reservation.redisKey) {
      const dec = await execRedis(["DECR", reservation.redisKey]);
      if (dec.available && Number(dec.value) < 0) {
        await execRedis(["SET", reservation.redisKey, "0", "EX", String(REDIS_TTS_TTL_SEC)]);
      }
      return;
    }

    if (reservation.backend === "app_settings" && clientId && supabase) {
      for (let attempt = 0; attempt < CAS_MAX_ATTEMPTS; attempt++) {
        try {
          const { data } = await supabase
            .from("app_settings")
            .select("value, updated_at")
            .eq("key", usageKey)
            .maybeSingle();
          if (!data) return;
          const row = data as { value?: string | null; updated_at?: string | null };
          const rawExisting = typeof row.value === "string" ? row.value : "";
          const nowIso = new Date().toISOString();
          const parsed = parseDailyTtsPayload(rawExisting, nowIso);
          const nextPayload: DailyTtsUsagePayload = {
            count: Math.max(0, parsed.count - 1),
            chars: Math.max(0, parsed.chars - Math.max(0, charDelta)),
            updated_at: nowIso,
          };
          let casQuery = supabase
            .from("app_settings")
            .update({ value: JSON.stringify(nextPayload), updated_at: nowIso })
            .eq("key", usageKey)
            .eq("value", rawExisting);
          if (typeof row.updated_at === "string" && row.updated_at) {
            casQuery = casQuery.eq("updated_at", row.updated_at);
          }
          const casRes = (await casQuery.select("key")) as { data?: unknown; error?: unknown };
          if (!casRes?.error && Array.isArray(casRes?.data) && casRes.data.length > 0) {
            return;
          }
        } catch {
          return;
        }
      }
      return;
    }

    const mem = memoryDailyUsage.get(usageKey);
    if (mem) {
      memoryDailyUsage.set(usageKey, {
        count: Math.max(0, mem.count - 1),
        chars: Math.max(0, mem.chars - Math.max(0, charDelta)),
        updated_at: new Date().toISOString(),
      });
    }
  });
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

  const reservation = await reserveDailyTtsSlot(
    params.clientId,
    now,
    dailyCap,
    cleanText.length,
  );
  if (!reservation.reserved) {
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
      await releaseDailyTtsSlot(params.clientId, now, cleanText.length, reservation);
      return { ok: false, reason: `tts_http_${response.status}` };
    }

    const arrayBuf = await response.arrayBuffer();
    if (!arrayBuf || arrayBuf.byteLength === 0) {
      await releaseDailyTtsSlot(params.clientId, now, cleanText.length, reservation);
      return { ok: false, reason: "tts_empty_audio" };
    }

    const base64 = Buffer.from(arrayBuf).toString("base64");
    if (reservation.backend === "redis") {
      const prev = await readDailyTtsUsage(params.clientId, now);
      await writeDailyTtsUsage(params.clientId, now, {
        count: reservation.dailyCount,
        chars: prev.chars + cleanText.length,
        updated_at: now.toISOString(),
      });
    }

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
      dailyCount: reservation.dailyCount,
      dailyCap,
    };
  } catch (err: unknown) {
    await releaseDailyTtsSlot(params.clientId, now, cleanText.length, reservation);
    return {
      ok: false,
      reason: err instanceof Error ? err.message : "tts_request_failed",
    };
  }
}
