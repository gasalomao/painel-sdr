/**
 * Rate limiter para rotas de autenticação (`login`, `change-password`).
 *
 * Estratégia multi-camada:
 * 1) Redis (`REDIS_URL`) via RESP nativo com Lua atômico (`INCR` + `PEXPIRE`) quando configurado.
 * 2) Memória local limitada (`Map` com eviction/TTL) como fallback determinístico.
 */

import net from "node:net";
import tls from "node:tls";
import type { NextRequest } from "next/server";

export type RateLimitRedisExecutor = (
  args: string[],
  timeoutMs?: number,
) => Promise<string | number | null>;

interface MemoryBucket {
  count: number;
  windowStart: number;
  blockedUntil: number;
}

const REDIS_PREFIX = "sdr:auth_rl:";
const REDIS_IO_TIMEOUT_MS = 1_500;
const MAX_MEMORY_KEYS = 10_000;

const MEMORY_BUCKETS = new Map<string, MemoryBucket>();
let customRedisExecutor: RateLimitRedisExecutor | null = null;

if (typeof setInterval !== "undefined") {
  const timer = setInterval(() => {
    const now = Date.now();
    for (const [k, v] of MEMORY_BUCKETS) {
      if (now - v.windowStart > 30 * 60_000 && v.blockedUntil < now) {
        MEMORY_BUCKETS.delete(k);
      }
    }
  }, 60_000);
  (timer as { unref?: () => void }).unref?.();
}

export function setAuthRateLimitRedisExecutorForTests(
  executor: RateLimitRedisExecutor | null,
): void {
  customRedisExecutor = executor;
}

export function resetAuthRateLimitsForTests(): void {
  MEMORY_BUCKETS.clear();
}

function pruneMemoryBuckets(now: number, windowMs: number): void {
  if (MEMORY_BUCKETS.size < MAX_MEMORY_KEYS) return;
  for (const [k, v] of MEMORY_BUCKETS) {
    if (now - v.windowStart > windowMs * 2 && v.blockedUntil < now) {
      MEMORY_BUCKETS.delete(k);
    }
  }
  while (MEMORY_BUCKETS.size >= MAX_MEMORY_KEYS) {
    const oldest = MEMORY_BUCKETS.keys().next().value;
    if (!oldest) break;
    MEMORY_BUCKETS.delete(oldest);
  }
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
  return { complete: true, value: null, error: "Unexpected RESP reply" };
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
    timer.unref?.();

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
      stepIdx += 1;
      if (stepIdx >= commands.length) {
        finish(null, reply.value);
      } else {
        sendNext();
      }
    });
  });
}

async function execRedis(
  args: string[],
): Promise<{ available: boolean; value?: string | number | null }> {
  if (customRedisExecutor) {
    try {
      const value = await customRedisExecutor(args, REDIS_IO_TIMEOUT_MS);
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

const REDIS_INCR_WINDOW_LUA =
  'local c = redis.call("INCR", KEYS[1]); if c == 1 then redis.call("PEXPIRE", KEYS[1], ARGV[1]) end; local t = redis.call("PTTL", KEYS[1]); return c .. ":" .. t';

/**
 * Extrai o IP do cliente respeitando configuração de proxy confiável.
 * Quando `TRUST_PROXY_HEADERS=false`, ignora headers manipuláveis (`X-Forwarded-For`, `X-Real-IP`).
 */
export function resolveTrustedClientIp(req: NextRequest): string {
  const directIp = (req as { ip?: string }).ip?.trim();
  if (directIp) return directIp.slice(0, 64);

  if (process.env.TRUST_PROXY_HEADERS === "false") {
    return "untrusted-proxy";
  }

  const realIp = req.headers.get("x-real-ip")?.trim();
  if (realIp) return realIp.slice(0, 64);

  const forwarded = req.headers.get("x-forwarded-for");
  if (forwarded) {
    const parts = forwarded
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    if (parts.length > 0) {
      return parts[0].slice(0, 64);
    }
  }

  return "local";
}

export async function isAuthKeyBlocked(
  key: string,
  maxAttempts: number,
  windowMs: number,
  now = Date.now(),
): Promise<{ blocked: boolean; retryAfterSec?: number }> {
  const redisKey = `${REDIS_PREFIX}${key}`;
  const redisRes = await execRedis(["GET", redisKey]);
  if (redisRes.available) {
    const count = Number(redisRes.value || 0);
    if (Number.isFinite(count) && count >= maxAttempts) {
      const ttlRes = await execRedis(["PTTL", redisKey]);
      const ttlMs = Number(ttlRes.value || windowMs);
      return {
        blocked: true,
        retryAfterSec: Math.max(1, Math.ceil((ttlMs > 0 ? ttlMs : windowMs) / 1000)),
      };
    }
    return { blocked: false };
  }

  const entry = MEMORY_BUCKETS.get(key);
  if (!entry) return { blocked: false };
  if (entry.blockedUntil > now) {
    return {
      blocked: true,
      retryAfterSec: Math.max(1, Math.ceil((entry.blockedUntil - now) / 1000)),
    };
  }
  if (now - entry.windowStart >= windowMs) {
    MEMORY_BUCKETS.delete(key);
  }
  return { blocked: false };
}

/**
 * Incrementa o contador de tentativas para `key` e informa se atingiu/ultrapassou `blockThreshold`.
 */
export async function recordAuthAttempt(
  key: string,
  blockThreshold: number,
  windowMs: number,
  now = Date.now(),
): Promise<{ allowed: boolean; count: number; retryAfterSec?: number }> {
  const redisKey = `${REDIS_PREFIX}${key}`;
  const redisRes = await execRedis([
    "EVAL",
    REDIS_INCR_WINDOW_LUA,
    "1",
    redisKey,
    String(windowMs),
  ]);

  if (redisRes.available && typeof redisRes.value === "string") {
    const [rawCount, rawTtl] = redisRes.value.split(":");
    const count = Number(rawCount);
    const ttlMs = Number(rawTtl);
    if (Number.isFinite(count)) {
      if (count >= blockThreshold) {
        return {
          allowed: false,
          count,
          retryAfterSec: Math.max(1, Math.ceil((ttlMs > 0 ? ttlMs : windowMs) / 1000)),
        };
      }
      return { allowed: true, count };
    }
  }

  pruneMemoryBuckets(now, windowMs);
  const entry = MEMORY_BUCKETS.get(key);
  if (entry && entry.blockedUntil > now) {
    return {
      allowed: false,
      count: entry.count,
      retryAfterSec: Math.max(1, Math.ceil((entry.blockedUntil - now) / 1000)),
    };
  }

  const windowActive = Boolean(entry && now - entry.windowStart < windowMs);
  const nextCount = (windowActive ? entry!.count : 0) + 1;
  const windowStart = windowActive ? entry!.windowStart : now;
  const blocked = nextCount >= blockThreshold;
  const blockedUntil = blocked ? now + windowMs : 0;

  MEMORY_BUCKETS.set(key, { count: nextCount, windowStart, blockedUntil });
  if (blocked) {
    return {
      allowed: false,
      count: nextCount,
      retryAfterSec: Math.max(1, Math.ceil(windowMs / 1000)),
    };
  }
  return { allowed: true, count: nextCount };
}

export async function clearAuthAttempts(keys: string[]): Promise<void> {
  for (const key of keys) {
    MEMORY_BUCKETS.delete(key);
    await execRedis(["DEL", `${REDIS_PREFIX}${key}`]);
  }
}
