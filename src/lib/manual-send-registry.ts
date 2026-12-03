/**
 * Registro in-memory de IDs de mensagens enviadas MANUALMENTE pelo painel.
 *
 * Problema: quando /api/send-message envia via Evolution, a Evolution
 * dispara um webhook com fromMe=true. O webhook não sabe se o envio veio
 * do painel ou da IA, e por padrão rotula como 'ai' quando o bot está
 * ativo — fazendo tuas mensagens aparecerem como mensagens da IA.
 *
 * Solução: quando o painel envia, registra o msgId aqui por 2 min.
 * O webhook consulta — se bate, rotula como 'human' em vez de 'ai'.
 */
import net from "node:net";
import tls from "node:tls";
import { getBrazilPhoneVariants } from "@/lib/jid-utils";

export type ManualSendRedisExecutor = (
  args: string[],
  timeoutMs?: number,
) => Promise<string | number | null>;

const REDIS_PENDING_AUTO_PREFIX = "sdr:pending_auto_send:";
const REDIS_PENDING_MEDIA_PREFIX = "sdr:pending_auto_media:";
const REDIS_AI_SEND_PREFIX = "sdr:ai_send:";
const REDIS_IO_TIMEOUT_MS = 1_500;
const REDIS_CONSUME_GET_DEL_LUA =
  'local v = redis.call("get", KEYS[1]); if v then redis.call("del", KEYS[1]); return 1; else return 0; end';

let _customManualSendRedisExecutor: ManualSendRedisExecutor | null = null;

export function setManualSendRegistryRedisExecutorForTests(
  executor: ManualSendRedisExecutor | null,
): void {
  _customManualSendRedisExecutor = executor;
}

function encodeManualRespCommand(args: string[]): Buffer {
  const parts: string[] = [`*${args.length}\r\n`];
  for (const arg of args) {
    const str = String(arg);
    parts.push(`$${Buffer.byteLength(str, "utf8")}\r\n${str}\r\n`);
  }
  return Buffer.from(parts.join(""), "utf8");
}

function parseManualRespReply(raw: string): {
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

async function runManualNativeRedisCommand(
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
  const dbIndex = parsed.pathname && parsed.pathname.length > 1 ? Number(parsed.pathname.slice(1)) : 0;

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
      socket.write(encodeManualRespCommand(cmd));
    };

    socket.once("error", (err) => finish(err));
    socket.once(useTls ? "secureConnect" : "connect", () => {
      sendNext();
    });

    socket.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      const reply = parseManualRespReply(buffer);
      if (!reply.complete) return;
      if (reply.error) {
        finish(new Error(`Redis error: ${reply.error}`));
        return;
      }
      stepIdx += 1;
      if (stepIdx >= commands.length) {
        finish(null, reply.value);
      } else {
        sendNext();
      }
    });
  });
}

async function execManualRedis(
  args: string[],
): Promise<{ available: boolean; value?: string | number | null }> {
  if (_customManualSendRedisExecutor) {
    try {
      const value = await _customManualSendRedisExecutor(args, REDIS_IO_TIMEOUT_MS);
      return { available: true, value };
    } catch {
      return { available: false };
    }
  }

  const redisUrl = String(process.env.REDIS_URL || "").trim();
  if (!redisUrl) return { available: false };

  try {
    const value = await runManualNativeRedisCommand(redisUrl, args, REDIS_IO_TIMEOUT_MS);
    return { available: true, value };
  } catch {
    return { available: false };
  }
}

declare global {
   
  var __manualSendRegistry: Map<string, number> | undefined;
}

const TTL_MS = 5 * 60 * 1000; // 5 min — cobre delays de digitação (até 120s) + múltiplos balões/fotos

function getStore(): Map<string, number> {
  if (!globalThis.__manualSendRegistry) {
    globalThis.__manualSendRegistry = new Map();
  }
  return globalThis.__manualSendRegistry;
}

function prune(store: Map<string, number>) {
  const now = Date.now();
  for (const [k, expiresAt] of store) {
    if (expiresAt <= now) store.delete(k);
  }
}

export function registerManualSend(msgId: string) {
  if (!msgId) return;
  const store = getStore();
  prune(store);
  store.set(msgId, Date.now() + TTL_MS);
}

export function isManualSend(msgId: string): boolean {
  if (!msgId) return false;
  const store = getStore();
  prune(store);
  return store.has(msgId);
}

/* ============================================================
   REGISTRO DE ENVIOS DA IA
   ------------------------------------------------------------
   Mesma ideia, pro caminho oposto: quando o AGENTE de IA envia
   uma mensagem, registra o msgId aqui. O webhook, ao receber o
   echo fromMe, usa isto pra saber se foi a PRÓPRIA IA (não
   pausa) ou um HUMANO digitando no celular/painel (aí sim
   pausa a IA, pra não responderem juntos).
   ============================================================ */
declare global {

  var __aiSendRegistry: Map<string, number> | undefined;
}

function getAiStore(): Map<string, number> {
  if (!globalThis.__aiSendRegistry) {
    globalThis.__aiSendRegistry = new Map();
  }
  return globalThis.__aiSendRegistry;
}

export function registerAiSend(msgId: string) {
  if (!msgId) return;
  const store = getAiStore();
  prune(store);
  store.set(msgId, Date.now() + TTL_MS);
  void execManualRedis(["SET", `${REDIS_AI_SEND_PREFIX}${msgId}`, "1", "PX", String(TTL_MS)]);
}

export async function registerAiSendAsync(msgId: string): Promise<boolean> {
  if (!msgId) return false;
  const store = getAiStore();
  prune(store);
  store.set(msgId, Date.now() + TTL_MS);
  const res = await execManualRedis(["SET", `${REDIS_AI_SEND_PREFIX}${msgId}`, "1", "PX", String(TTL_MS)]);
  return res.available && res.value === "OK";
}

export function isAiSend(msgId: string): boolean {
  if (!msgId) return false;
  const store = getAiStore();
  prune(store);
  return store.has(msgId);
}

export async function isAiSendAsync(msgId: string): Promise<boolean> {
  if (!msgId) return false;
  if (isAiSend(msgId)) return true;
  const res = await execManualRedis(["GET", `${REDIS_AI_SEND_PREFIX}${msgId}`]);
  return res.available && res.value === "1";
}

/* ============================================================
   REGISTRO DE ENVIOS AUTOMÁTICOS PENDENTES (EVITA RACE CONDITION)
   ------------------------------------------------------------
   Quando a Evolution envia a mensagem, o webhook echo com fromMe=true
   pode chegar ANTES de salvarmos a mensagem no banco (e chamarmos
   registerAiSend). Para evitar que esse lag temporário seja rotulado
   como envio humano (o que pausaria a IA), registramos a intenção
   de envio pendente antes de disparar o sendMessage.
   ============================================================ */
declare global {
  var __pendingAutomatedSends: Map<string, number> | undefined;
}

function getPendingAutomatedStore(): Map<string, number> {
  if (!globalThis.__pendingAutomatedSends) {
    globalThis.__pendingAutomatedSends = new Map();
  }
  return globalThis.__pendingAutomatedSends;
}

function getNormText(t: string): string {
  return (t || "").replace(/[^a-zA-Z0-9]/g, "").toLowerCase().slice(0, 30);
}

function jidVariantsForPending(remoteJid: string): string[] {
  const clean = remoteJid.replace("@s.whatsapp.net", "");
  if (remoteJid.includes("@lid") || remoteJid.includes("@g.us")) {
    return [clean];
  }
  const set = new Set<string>([clean]);
  for (const digits of getBrazilPhoneVariants(remoteJid)) {
    if (digits) set.add(digits);
  }
  return Array.from(set);
}

export function registerPendingAutomatedSend(instanceName: string, remoteJid: string, text: string) {
  if (!instanceName || !remoteJid || !text) return;
  const store = getPendingAutomatedStore();
  prune(store);
  const norm = getNormText(text);
  const expiresAt = Date.now() + TTL_MS;
  for (const jidKey of jidVariantsForPending(remoteJid)) {
    const entryKey = `${instanceName}:${jidKey}:${norm}`;
    store.set(entryKey, expiresAt);
    void execManualRedis(["SET", `${REDIS_PENDING_AUTO_PREFIX}${entryKey}`, "1", "PX", String(TTL_MS)]);
  }
}

export async function registerPendingAutomatedSendAsync(
  instanceName: string,
  remoteJid: string,
  text: string,
): Promise<boolean> {
  if (!instanceName || !remoteJid || !text) return false;
  const store = getPendingAutomatedStore();
  prune(store);
  const norm = getNormText(text);
  const expiresAt = Date.now() + TTL_MS;
  const redisWrites: Promise<{ available: boolean; value?: string | number | null }>[] = [];
  for (const jidKey of jidVariantsForPending(remoteJid)) {
    const entryKey = `${instanceName}:${jidKey}:${norm}`;
    store.set(entryKey, expiresAt);
    redisWrites.push(
      execManualRedis(["SET", `${REDIS_PENDING_AUTO_PREFIX}${entryKey}`, "1", "PX", String(TTL_MS)]),
    );
  }
  const results = await Promise.all(redisWrites);
  return results.some((r) => r.available && r.value === "OK");
}

export function isPendingAutomatedSend(instanceName: string, remoteJid: string, text: string): boolean {
  if (!instanceName || !remoteJid || !text) return false;
  const store = getPendingAutomatedStore();
  prune(store);
  const norm = getNormText(text);
  const variants = jidVariantsForPending(remoteJid);
  let matched = false;
  for (const jidKey of variants) {
    const key = `${instanceName}:${jidKey}:${norm}`;
    if (store.has(key)) {
      store.delete(key);
      matched = true;
      void execManualRedis(["DEL", `${REDIS_PENDING_AUTO_PREFIX}${key}`]);
    }
  }
  return matched;
}

export async function isPendingAutomatedSendAsync(
  instanceName: string,
  remoteJid: string,
  text: string,
): Promise<boolean> {
  if (!instanceName || !remoteJid || !text) return false;
  if (isPendingAutomatedSend(instanceName, remoteJid, text)) return true;

  const norm = getNormText(text);
  const variants = jidVariantsForPending(remoteJid);
  let matched = false;
  for (const jidKey of variants) {
    const redisKey = `${REDIS_PENDING_AUTO_PREFIX}${instanceName}:${jidKey}:${norm}`;
    const res = await execManualRedis(["EVAL", REDIS_CONSUME_GET_DEL_LUA, "1", redisKey]);
    if (res.available && Number(res.value) === 1) {
      matched = true;
    }
  }
  return matched;
}

/* ============================================================
   REGISTRO DE MÍDIAS AUTOMÁTICAS PENDENTES (fotos de produto/catálogo)
   ============================================================ */
declare global {
  var __pendingAutomatedMedia: Map<string, number> | undefined;
}

function getPendingMediaStore(): Map<string, number> {
  if (!globalThis.__pendingAutomatedMedia) {
    globalThis.__pendingAutomatedMedia = new Map();
  }
  return globalThis.__pendingAutomatedMedia;
}

export function registerPendingAutomatedMedia(instanceName: string, remoteJid: string): void {
  if (!instanceName || !remoteJid) return;
  const store = getPendingMediaStore();
  prune(store);
  const expiresAt = Date.now() + TTL_MS;
  for (const jidKey of jidVariantsForPending(remoteJid)) {
    const entryKey = `${instanceName}:${jidKey}`;
    store.set(entryKey, expiresAt);
    void execManualRedis(["SET", `${REDIS_PENDING_MEDIA_PREFIX}${entryKey}`, "1", "PX", String(TTL_MS)]);
  }
}

export function isPendingAutomatedMedia(instanceName: string, remoteJid: string): boolean {
  if (!instanceName || !remoteJid) return false;
  const store = getPendingMediaStore();
  prune(store);
  let matched = false;
  for (const jidKey of jidVariantsForPending(remoteJid)) {
    const key = `${instanceName}:${jidKey}`;
    if (store.has(key)) {
      store.delete(key);
      matched = true;
      void execManualRedis(["DEL", `${REDIS_PENDING_MEDIA_PREFIX}${key}`]);
    }
  }
  return matched;
}

export async function isPendingAutomatedMediaAsync(
  instanceName: string,
  remoteJid: string,
): Promise<boolean> {
  if (!instanceName || !remoteJid) return false;
  if (isPendingAutomatedMedia(instanceName, remoteJid)) return true;

  let matched = false;
  for (const jidKey of jidVariantsForPending(remoteJid)) {
    const redisKey = `${REDIS_PENDING_MEDIA_PREFIX}${instanceName}:${jidKey}`;
    const res = await execManualRedis(["EVAL", REDIS_CONSUME_GET_DEL_LUA, "1", redisKey]);
    if (res.available && Number(res.value) === 1) {
      matched = true;
    }
  }
  return matched;
}

/* ============================================================
   REGISTRO DE ENVIOS DO AQUECEDOR (Warmup)
   ------------------------------------------------------------
   Garante que mensagens, áudios, vCards e reações disparados pelo
   motor de aquecimento sejam reconhecidos imediatamente no webhook
   mesmo que o chip ainda não tenha phone_number persistido no DB.
   ============================================================ */
declare global {
  var __warmupSendRegistry: Map<string, number> | undefined;
}

const WARMUP_TTL_MS = 10 * 60 * 1000;

function getWarmupStore(): Map<string, number> {
  if (!globalThis.__warmupSendRegistry) {
    globalThis.__warmupSendRegistry = new Map();
  }
  return globalThis.__warmupSendRegistry;
}

export function registerWarmupSend(msgId?: string | null): void {
  if (!msgId) return;
  const store = getWarmupStore();
  prune(store);
  store.set(msgId, Date.now() + WARMUP_TTL_MS);
}

export function isWarmupSend(msgId?: string | null): boolean {
  if (!msgId) return false;
  const store = getWarmupStore();
  prune(store);
  return store.has(msgId);
}

