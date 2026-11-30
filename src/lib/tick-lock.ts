/**
 * tick-lock.ts — Lock distribuído para tickers multi-processo (campanhas, follow-ups, etc.).
 *
 * Estratégia:
 * 1) Redis `SET <key> <ownerId> NX PX <ttlMs>` quando `REDIS_URL` está configurada
 *    (implementação RESP nativa sobre net/tls — zero dependência externa).
 * 2) Fallback atômico em `app_settings` (PRIMARY KEY `key` + expiração com CAS)
 *    quando Redis não está disponível ou falha.
 * 3) Fail-open seguro caso nem Redis nem `app_settings` estejam acessíveis.
 */

import net from "node:net";
import tls from "node:tls";
import { randomUUID } from "node:crypto";
import { supabaseAdmin } from "@/lib/supabase_admin";

export interface DistributedTickLockResult {
  acquired: boolean;
  ownerId: string;
  backend: "redis" | "app_settings" | "memory_fallback";
}

export type RedisCommandExecutor = (
  args: string[],
  timeoutMs?: number
) => Promise<string | number | null>;

const REDIS_LOCK_PREFIX = "sdr:tick_lock:";
const DB_LOCK_PREFIX = "dist_tick_lock_";
const REDIS_IO_TIMEOUT_MS = 2_000;

let _customRedisExecutor: RedisCommandExecutor | null = null;

/** Permite injetar executor Redis determinístico em testes automatizados. */
export function setTickLockRedisExecutorForTests(executor: RedisCommandExecutor | null): void {
  _customRedisExecutor = executor;
}

function encodeRespCommand(args: string[]): Buffer {
  const parts: string[] = [`*${args.length}\r\n`];
  for (const arg of args) {
    const str = String(arg);
    parts.push(`$${Buffer.byteLength(str, "utf8")}\r\n${str}\r\n`);
  }
  return Buffer.from(parts.join(""), "utf8");
}

function parseRespReply(raw: string): { complete: boolean; value: string | number | null; error?: string } {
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
  timeoutMs = REDIS_IO_TIMEOUT_MS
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

async function execRedis(args: string[]): Promise<{ available: boolean; value?: string | number | null }> {
  if (_customRedisExecutor) {
    try {
      const value = await _customRedisExecutor(args, REDIS_IO_TIMEOUT_MS);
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

function normalizeLockKey(lockKey: string): string {
  return String(lockKey || "default")
    .trim()
    .replace(/[^a-zA-Z0-9:._-]/g, "_")
    .slice(0, 120);
}

/**
 * Adquire um lock distribuído com TTL em ms.
 * Tenta Redis `SET key owner NX PX ttlMs` primeiro; faz fallback atômico para `app_settings`.
 */
export async function acquireDistributedTickLock(
  lockKey: string,
  ttlMs: number,
  ownerId?: string
): Promise<DistributedTickLockResult> {
  const safeKey = normalizeLockKey(lockKey);
  const safeTtlMs = Math.max(1_000, Math.round(Number(ttlMs) || 60_000));
  const resolvedOwner =
    ownerId && ownerId.trim()
      ? ownerId.trim()
      : `lock-${process.pid}-${randomUUID().slice(0, 12)}`;

  // 1) Tenta Redis SET NX PX
  const redisRes = await execRedis([
    "SET",
    `${REDIS_LOCK_PREFIX}${safeKey}`,
    resolvedOwner,
    "NX",
    "PX",
    String(safeTtlMs),
  ]);

  if (redisRes.available) {
    return {
      acquired: redisRes.value === "OK",
      ownerId: resolvedOwner,
      backend: "redis",
    };
  }

  // 2) Fallback atômico em app_settings (PRIMARY KEY key + CAS para lock expirado)
  const dbKey = `${DB_LOCK_PREFIX}${safeKey}`;
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const nextPayload = JSON.stringify({
    owner: resolvedOwner,
    acquiredAt: nowMs,
    expiresAt: nowMs + safeTtlMs,
  });

  if (!supabaseAdmin || typeof supabaseAdmin.from !== "function") {
    return { acquired: true, ownerId: resolvedOwner, backend: "memory_fallback" };
  }

  try {
    const { error } = await supabaseAdmin.from("app_settings").insert({
      key: dbKey,
      value: nextPayload,
      updated_at: nowIso,
    });

    if (!error) {
      return { acquired: true, ownerId: resolvedOwner, backend: "app_settings" };
    }

    const code = String((error as { code?: string }).code || "");
    if (code !== "23505") {
      // Erro inesperado (ex: tabela ausente em ambiente de teste) -> fail-open
      return { acquired: true, ownerId: resolvedOwner, backend: "memory_fallback" };
    }

    const { data } = await supabaseAdmin
      .from("app_settings")
      .select("value")
      .eq("key", dbKey)
      .maybeSingle();

    const rawExisting = typeof data?.value === "string" ? data.value : "";
    let parsed: { owner?: string; expiresAt?: number } = {};
    try {
      parsed = rawExisting ? (JSON.parse(rawExisting) as { owner?: string; expiresAt?: number }) : {};
    } catch {
      parsed = {};
    }

    if (parsed.owner === resolvedOwner) {
      return { acquired: true, ownerId: resolvedOwner, backend: "app_settings" };
    }

    const expired = !Number.isFinite(Number(parsed.expiresAt)) || Number(parsed.expiresAt) <= nowMs;
    if (!expired) {
      return { acquired: false, ownerId: resolvedOwner, backend: "app_settings" };
    }

    // Lock expirado (processo anterior caiu): tenta assumir via Compare-And-Set no valor anterior
    const casRes = await supabaseAdmin
      .from("app_settings")
      .update({ value: nextPayload, updated_at: nowIso })
      .eq("key", dbKey)
      .eq("value", rawExisting)
      .select("key");

    const claimedRows = Array.isArray(casRes?.data) ? casRes.data.length : 0;
    return {
      acquired: !casRes?.error && claimedRows > 0,
      ownerId: resolvedOwner,
      backend: "app_settings",
    };
  } catch {
    return { acquired: true, ownerId: resolvedOwner, backend: "memory_fallback" };
  }
}

const REDIS_RELEASE_LUA =
  'if redis.call("get", KEYS[1]) == ARGV[1] then return redis.call("del", KEYS[1]) else return 0 end';

/**
 * Libera o lock distribuído apenas se ainda pertencer a `ownerId`.
 */
export async function releaseDistributedTickLock(
  lockKey: string,
  ownerId: string
): Promise<void> {
  if (!ownerId || !ownerId.trim()) return;
  const safeKey = normalizeLockKey(lockKey);
  const resolvedOwner = ownerId.trim();

  // 1) Tenta liberar no Redis (compare-and-delete via Lua)
  const redisRes = await execRedis([
    "EVAL",
    REDIS_RELEASE_LUA,
    "1",
    `${REDIS_LOCK_PREFIX}${safeKey}`,
    resolvedOwner,
  ]);
  if (redisRes.available) {
    return;
  }

  // 2) Fallback app_settings: apaga apenas se o dono conferir
  if (!supabaseAdmin || typeof supabaseAdmin.from !== "function") return;
  const dbKey = `${DB_LOCK_PREFIX}${safeKey}`;
  try {
    const { data } = await supabaseAdmin
      .from("app_settings")
      .select("value")
      .eq("key", dbKey)
      .maybeSingle();

    const rawExisting = typeof data?.value === "string" ? data.value : "";
    if (!rawExisting) return;

    let parsed: { owner?: string } = {};
    try {
      parsed = JSON.parse(rawExisting) as { owner?: string };
    } catch {
      return;
    }

    if (parsed.owner !== resolvedOwner) return;

    await supabaseAdmin
      .from("app_settings")
      .delete()
      .eq("key", dbKey)
      .eq("value", rawExisting);
  } catch {
    /* lock expira automaticamente pelo TTL */
  }
}
