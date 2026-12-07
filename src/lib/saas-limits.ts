/**
 * Enforcement server-side de feature flags, planos/limites SaaS, cota mensal
 * de IA (tokens/USD) e rate-limit por tenant — zero DB migration via `app_settings`.
 */

import net from "node:net";
import tls from "node:tls";
import { NextResponse } from "next/server";
import { supabaseAdmin } from "@/lib/supabase_admin";
import {
  DEFAULT_LEGACY_TENANT_LIMITS,
  SAAS_PLAN_PRESETS,
  isFeatureEnabledForSession,
  normalizeSaasLimits,
  type SaasTenantLimits,
} from "@/lib/saas-policy";

const LIMITS_KEY_PREFIX = "saas_limits:";
const CACHE_TTL_MS = 60_000;
const NEAR_LIMIT_RATIO = 0.8;
const RATE_LIMIT_MAX_KEYS = 5_000;
const CACHE_MAX_ENTRIES = 2_000;
const REDIS_QUOTA_PREFIX = "sdr:ai_quota:";
const REDIS_IO_TIMEOUT_MS = 2_000;

export type SaasRedisExecutor = (
  args: string[],
  timeoutMs?: number,
) => Promise<string | number | null>;

interface MonthlyUsageCacheEntry {
  monthKey: string;
  tokens: number;
  usd: number;
  dbBaseTokens: number;
  dbBaseUsd: number;
  localDeltaTokens: number;
  localDeltaUsd: number;
  at: number;
}

const limitsCache = new Map<string, { value: SaasTenantLimits; at: number }>();
const adminFlagCache = new Map<string, { isAdmin: boolean; at: number }>();
const activeFlagCache = new Map<string, { isActive: boolean; at: number }>();
const monthlyUsageCache = new Map<string, MonthlyUsageCacheEntry>();
const rateLimitBuckets = new Map<string, { count: number; resetAt: number }>();
const quotaMutexes = new Map<string, Promise<unknown>>();
let _customRedisExecutor: SaasRedisExecutor | null = null;

export function setSaasLimitsRedisExecutorForTests(executor: SaasRedisExecutor | null): void {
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
  return Boolean(_customRedisExecutor || String(process.env.REDIS_URL || "").trim());
}

async function execRedis(
  args: string[],
): Promise<{ available: boolean; value?: string | number | null }> {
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

async function withTenantQuotaMutex<T>(clientId: string, fn: () => Promise<T>): Promise<T> {
  const key = clientId || "__default__";
  const prev = quotaMutexes.get(key) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  quotaMutexes.set(key, current);
  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (quotaMutexes.get(key) === current) {
      quotaMutexes.delete(key);
    }
  }
}

function hasDb(): boolean {
  return Boolean(supabaseAdmin && typeof supabaseAdmin.from === "function");
}

function setBounded<K, V>(map: Map<K, V>, key: K, value: V, max = CACHE_MAX_ENTRIES): void {
  if (map.size >= max && !map.has(key)) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, value);
}

export function saasLimitsKey(clientId: string): string {
  return `${LIMITS_KEY_PREFIX}${clientId}`;
}

export function invalidateTenantLimitsCache(clientId?: string): void {
  if (!clientId) {
    limitsCache.clear();
    return;
  }
  limitsCache.delete(clientId);
}

export function invalidateClientStatusCache(clientId?: string): void {
  if (!clientId) {
    adminFlagCache.clear();
    activeFlagCache.clear();
    return;
  }
  adminFlagCache.delete(clientId);
  activeFlagCache.delete(clientId);
}

export function resetSaasLimitsStateForTests(): void {
  limitsCache.clear();
  adminFlagCache.clear();
  activeFlagCache.clear();
  monthlyUsageCache.clear();
  rateLimitBuckets.clear();
  quotaMutexes.clear();
}

export function invalidateMonthlyUsageCache(clientId?: string): void {
  if (!clientId) {
    monthlyUsageCache.clear();
    return;
  }
  monthlyUsageCache.delete(clientId);
}

const DEFAULT_USAGE_PAGE_SIZE = 1_000;
const MAX_USAGE_PAGES = 50;

type PagedQueryLike = PromiseLike<{ data?: unknown; error?: unknown }> & {
  order?: (col: string, opts?: { ascending?: boolean }) => PagedQueryLike;
  range?: (from: number, to: number) => PromiseLike<{ data?: unknown; error?: unknown }>;
};

async function fetchPagedRows<T>(
  makeQuery: () => unknown,
  pageSize = DEFAULT_USAGE_PAGE_SIZE,
  maxPages = MAX_USAGE_PAGES,
): Promise<{ data: T[]; error: unknown }> {
  const probe = makeQuery() as PagedQueryLike;
  if (typeof probe?.range !== "function") {
    const res = await probe;
    return {
      data: Array.isArray(res?.data) ? (res.data as T[]) : [],
      error: res?.error ?? null,
    };
  }

  const all: T[] = [];
  for (let page = 0; page < maxPages; page++) {
    const from = page * pageSize;
    const to = from + pageSize - 1;
    let q = makeQuery() as PagedQueryLike;
    if (typeof q.order === "function") {
      q = q.order("id", { ascending: true });
    }
    const { data, error } = await q.range!(from, to);
    if (error) {
      return { data: all, error };
    }
    if (!Array.isArray(data) || data.length === 0) break;
    all.push(...(data as T[]));
    if (data.length < pageSize) break;
  }
  return { data: all, error: null };
}

async function assertTenantResourceCap(params: {
  clientId: string;
  isAdmin: boolean;
  table: "channel_connections" | "agent_settings";
  countColumn: string;
  limitSelector: (limits: SaasTenantLimits) => number | null;
  errorMessage: (limit: number) => string;
}): Promise<NextResponse | null> {
  if (params.isAdmin || !params.clientId || !hasDb()) return null;

  const limits = await getTenantSaasLimits(params.clientId, false);
  const maxAllowed = params.limitSelector(limits);
  if (maxAllowed === null) return null;

  let res: { count?: number | null; data?: unknown[] | null; error?: unknown } | null = null;
  let queryFailed = false;
  try {
    res = (await supabaseAdmin
      .from(params.table)
      .select(params.countColumn, { count: "exact", head: true })
      .eq("client_id", params.clientId)) as {
      count?: number | null;
      data?: unknown[] | null;
      error?: unknown;
    } | null;
    if (res?.error) queryFailed = true;
  } catch {
    queryFailed = true;
  }

  if (queryFailed) {
    return NextResponse.json(
      {
        ok: false,
        success: false,
        error: "Não foi possível verificar o limite do plano no momento. Operação bloqueada por segurança.",
      },
      { status: 503 },
    );
  }

  const currentCount =
    typeof res?.count === "number"
      ? res.count
      : Array.isArray(res?.data)
        ? res.data.length
        : 0;

  if (currentCount >= maxAllowed) {
    const message = params.errorMessage(maxAllowed);
    return NextResponse.json(
      { ok: false, success: false, error: message },
      { status: 403 },
    );
  }

  return null;
}

/**
 * Valida se o tenant ainda pode criar/vincular uma nova instância de WhatsApp dentro do plano.
 */
export async function assertTenantCanCreateInstance(
  clientId: string,
  isAdmin = false,
): Promise<NextResponse | null> {
  return assertTenantResourceCap({
    clientId,
    isAdmin,
    table: "channel_connections",
    countColumn: "instance_name",
    limitSelector: (l) => l.max_instances,
    errorMessage: (max) =>
      `Seu plano permite no máximo ${max} conexão(ões) de WhatsApp. Fale com o administrador para ampliar o limite.`,
  });
}

/**
 * Valida se o tenant ainda pode criar um novo agente de IA dentro do plano.
 */
export async function assertTenantCanCreateAgent(
  clientId: string,
  isAdmin = false,
): Promise<NextResponse | null> {
  return assertTenantResourceCap({
    clientId,
    isAdmin,
    table: "agent_settings",
    countColumn: "id",
    limitSelector: (l) => l.max_agents,
    errorMessage: (max) =>
      `Seu plano permite no máximo ${max} agente(s). Fale com o administrador para ampliar o limite.`,
  });
}

/**
 * Valida acesso a uma feature (ou lista de features com semântica OR).
 * Retorna NextResponse 403 se negado, ou null se permitido.
 */
export function requireFeatureAccess(
  ctx: {
    isAdmin?: boolean;
    impersonating?: boolean;
    claims?: { features?: Record<string, boolean> | null } | null;
  },
  feature: string | string[],
): NextResponse | null {
  const candidates = Array.isArray(feature) ? feature : [feature];
  const session = {
    isAdmin: ctx.isAdmin,
    impersonating: ctx.impersonating,
    features: ctx.claims?.features ?? {},
  };
  const allowed = candidates.some((f) => isFeatureEnabledForSession(f, session));
  if (allowed) return null;

  return NextResponse.json(
    {
      ok: false,
      success: false,
      error: "Módulo não liberado no seu plano atual. Fale com o administrador.",
    },
    { status: 403 },
  );
}

/**
 * Valida acesso a TODAS as features informadas (semântica AND).
 * Retorna NextResponse 403 se qualquer uma for negada, ou null se todas estiverem liberadas.
 */
export function requireAllFeatureAccess(
  ctx: {
    isAdmin?: boolean;
    impersonating?: boolean;
    claims?: { features?: Record<string, boolean> | null } | null;
  },
  features: string | string[],
): NextResponse | null {
  const required = Array.isArray(features) ? features : [features];
  if (required.length === 0) return null;
  const session = {
    isAdmin: ctx.isAdmin,
    impersonating: ctx.impersonating,
    features: ctx.claims?.features ?? {},
  };
  const allowed = required.every((f) => isFeatureEnabledForSession(f, session));
  if (allowed) return null;

  return NextResponse.json(
    {
      ok: false,
      success: false,
      error: "Módulo não liberado no seu plano atual. Fale com o administrador.",
    },
    { status: 403 },
  );
}

/**
 * Determina se o tenant/agente atual está autorizado a operar no modo vendedor de sites.
 * Exige sessão admin real ou feature admin-only de sites, além de modo compatível em `options`.
 */
export function isSiteSellerTenant(
  auth:
    | {
        isAdmin?: boolean;
        impersonating?: boolean;
        features?: Record<string, boolean> | null;
        claims?: { features?: Record<string, boolean> | null } | null;
      }
    | null
    | undefined,
  options?: Record<string, unknown> | null,
): boolean {
  if (!auth) return false;
  const session = {
    isAdmin: auth.isAdmin,
    impersonating: auth.impersonating,
    features: auth.claims?.features ?? auth.features ?? {},
  };
  const tenantAuthorized =
    isFeatureEnabledForSession("sarah_sites_closer", session) ||
    isFeatureEnabledForSession("prospeccao_sites", session) ||
    isFeatureEnabledForSession("sites", session);
  if (!tenantAuthorized) return false;

  if (options && typeof options === "object" && !Array.isArray(options)) {
    const mode = options.autonomous_closer_mode;
    if (mode === "off" || mode === "proposal_generic") {
      return false;
    }
  }
  return true;
}

/**
 * Verifica se o tenant é admin no banco (usado por webhooks/workers sem cookie de sessão).
 */
export async function isClientAdminCached(clientId: string): Promise<boolean> {
  const cleanId = String(clientId || "").trim();
  if (!cleanId) return false;

  const cached = adminFlagCache.get(cleanId);
  const now = Date.now();
  if (cached && now - cached.at < CACHE_TTL_MS) {
    return cached.isAdmin;
  }

  try {
    if (!hasDb()) return false;
    const { data, error } = await supabaseAdmin
      .from("clients")
      .select("is_admin, is_active")
      .eq("id", cleanId)
      .maybeSingle();
    if (error || !data) return false;
    const row = data as { is_admin?: boolean | null; is_active?: boolean | null };
    const isAdmin = Boolean(row.is_admin);
    const isActive = row.is_active !== false;
    setBounded(adminFlagCache, cleanId, { isAdmin, at: now });
    setBounded(activeFlagCache, cleanId, { isActive, at: now });
    return isAdmin;
  } catch {
    return false;
  }
}

/**
 * Verifica com cache se o tenant está ativo (`is_active !== false`).
 * Falha fechado (`false`) quando `clientId` é inválido, DB está ausente ou
 * ocorre erro de consulta no banco sem cache válido.
 */
export async function isClientActiveCached(clientId: string): Promise<boolean> {
  const cleanId = String(clientId || "").trim();
  if (!cleanId) return false;

  const cached = activeFlagCache.get(cleanId);
  const now = Date.now();
  if (cached && now - cached.at < CACHE_TTL_MS) {
    return cached.isActive;
  }

  try {
    if (!hasDb()) return false;
    const { data, error } = await supabaseAdmin
      .from("clients")
      .select("is_active, is_admin")
      .eq("id", cleanId)
      .maybeSingle();
    if (error || !data) return false;
    const row = data as { is_active?: boolean | null; is_admin?: boolean | null };
    const isActive = row.is_active !== false;
    setBounded(activeFlagCache, cleanId, { isActive, at: now });
    setBounded(adminFlagCache, cleanId, { isAdmin: Boolean(row.is_admin), at: now });
    return isActive;
  } catch {
    return false;
  }
}

export async function getTenantSaasLimits(
  clientId: string,
  isAdmin = false,
): Promise<SaasTenantLimits> {
  if (isAdmin) {
    return { ...SAAS_PLAN_PRESETS.unlimited };
  }

  const cleanId = String(clientId || "").trim();
  if (!cleanId) return { ...DEFAULT_LEGACY_TENANT_LIMITS };

  const cached = limitsCache.get(cleanId);
  const now = Date.now();
  if (cached && now - cached.at < CACHE_TTL_MS) {
    return { ...cached.value };
  }

  try {
    if (!hasDb()) return { ...DEFAULT_LEGACY_TENANT_LIMITS };
    const { data, error } = await supabaseAdmin
      .from("app_settings")
      .select("value")
      .eq("key", saasLimitsKey(cleanId))
      .maybeSingle();

    if (error) {
      return { ...DEFAULT_LEGACY_TENANT_LIMITS };
    }

    if (!data?.value) {
      setBounded(limitsCache, cleanId, { value: DEFAULT_LEGACY_TENANT_LIMITS, at: now });
      return { ...DEFAULT_LEGACY_TENANT_LIMITS };
    }

    const parsed = JSON.parse(String(data.value));
    const normalized = normalizeSaasLimits(parsed, DEFAULT_LEGACY_TENANT_LIMITS);
    setBounded(limitsCache, cleanId, { value: normalized, at: now });
    return { ...normalized };
  } catch {
    return { ...DEFAULT_LEGACY_TENANT_LIMITS };
  }
}

export async function getAllTenantSaasLimits(
  clientIds: string[],
): Promise<Record<string, SaasTenantLimits>> {
  const out: Record<string, SaasTenantLimits> = {};
  const cleanIds = Array.from(new Set(clientIds.map((id) => String(id || "").trim()).filter(Boolean)));
  for (const id of cleanIds) {
    out[id] = { ...DEFAULT_LEGACY_TENANT_LIMITS };
  }
  if (cleanIds.length === 0 || !hasDb()) return out;

  try {
    const keys = cleanIds.map((id) => saasLimitsKey(id));
    const { data } = await supabaseAdmin
      .from("app_settings")
      .select("key, value")
      .in("key", keys);

    const now = Date.now();
    for (const row of (data || []) as Array<{ key?: string; value?: string }>) {
      const k = String(row.key || "");
      if (!k.startsWith(LIMITS_KEY_PREFIX) || !row.value) continue;
      const cid = k.slice(LIMITS_KEY_PREFIX.length);
      try {
        const parsed = JSON.parse(String(row.value));
        const normalized = normalizeSaasLimits(parsed, DEFAULT_LEGACY_TENANT_LIMITS);
        out[cid] = normalized;
        setBounded(limitsCache, cid, { value: normalized, at: now });
      } catch {
        // mantém fallback
      }
    }
  } catch {
    // non-fatal
  }
  return out;
}

export async function saveTenantSaasLimits(
  clientId: string,
  rawLimits: unknown,
): Promise<SaasTenantLimits> {
  const cleanId = String(clientId || "").trim();
  const normalized = normalizeSaasLimits(rawLimits, DEFAULT_LEGACY_TENANT_LIMITS);
  if (!cleanId) return normalized;

  if (hasDb()) {
    const { error } = await supabaseAdmin
      .from("app_settings")
      .upsert(
        {
          key: saasLimitsKey(cleanId),
          value: JSON.stringify(normalized),
          updated_at: new Date().toISOString(),
        },
        { onConflict: "key" },
      );
    if (error) {
      throw new Error(error.message);
    }
  }

  setBounded(limitsCache, cleanId, { value: normalized, at: Date.now() });
  return normalized;
}

function currentUtcMonthKey(nowMs = Date.now()): string {
  const d = new Date(nowMs);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, "0");
  return `${y}-${m}`;
}

function monthlyQuotaTtlSeconds(nowMs = Date.now()): number {
  const d = new Date(nowMs);
  const nextMonthStartMs = Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1, 0, 0, 0, 0);
  return Math.max(86_400, Math.ceil((nextMonthStartMs - nowMs) / 1000) + 86_400);
}

function redisQuotaKeys(clientId: string, monthKey: string): { tokensKey: string; usdKey: string } {
  return {
    tokensKey: `${REDIS_QUOTA_PREFIX}tokens:${clientId}:${monthKey}`,
    usdKey: `${REDIS_QUOTA_PREFIX}usd:${clientId}:${monthKey}`,
  };
}

async function queryTenantMonthlyAiUsageFromDb(
  cleanId: string,
  monthKey: string,
): Promise<{ tokens: number; usd: number; error?: boolean }> {
  if (!cleanId || !hasDb()) return { tokens: 0, usd: 0, error: true };
  try {
    const monthStartIso = `${monthKey}-01T00:00:00.000Z`;

    // Caminho preferencial (Migration 038): agregação direta no Postgres sem paginar até 50k linhas
    if (typeof supabaseAdmin.rpc === "function") {
      try {
        const rpcRes = (await supabaseAdmin.rpc("get_tenant_monthly_ai_usage_summary", {
          p_client_id: cleanId,
          p_since: monthStartIso,
        })) as { data?: unknown; error?: unknown } | null;

        if (!rpcRes?.error && rpcRes?.data != null) {
          const rawRow = Array.isArray(rpcRes.data) ? rpcRes.data[0] : rpcRes.data;
          if (rawRow && typeof rawRow === "object") {
            const row = rawRow as { total_tokens?: unknown; total_cost_usd?: unknown };
            if (row.total_tokens !== undefined || row.total_cost_usd !== undefined) {
              const t = Number(row.total_tokens || 0);
              const c = Number(row.total_cost_usd || 0);
              return {
                tokens: Number.isFinite(t) && t > 0 ? t : 0,
                usd: Number.isFinite(c) && c > 0 ? c : 0,
              };
            }
          }
        }
      } catch {
        // Fallback transparente para consulta paginada caso RPC ainda não exista no banco
      }
    }

    const { data, error } = await fetchPagedRows<{ total_tokens?: number | null; cost_usd?: number | null }>(() =>
      supabaseAdmin
        .from("ai_token_usage")
        .select("total_tokens, cost_usd")
        .eq("client_id", cleanId)
        .gte("created_at", monthStartIso),
    );

    if (error || !Array.isArray(data)) {
      return { tokens: 0, usd: 0, error: true };
    }

    let tokens = 0;
    let usd = 0;
    for (const row of data) {
      const t = Number(row?.total_tokens || 0);
      if (Number.isFinite(t) && t > 0) tokens += t;
      const c = Number(row?.cost_usd || 0);
      if (Number.isFinite(c) && c > 0) usd += c;
    }

    return { tokens, usd };
  } catch {
    return { tokens: 0, usd: 0, error: true };
  }
}

async function ensureRedisMonthlySeeded(
  cleanId: string,
  monthKey: string,
  ttlSec: number,
): Promise<{ available: boolean; tokens: number; usd: number; error?: boolean }> {
  if (!hasRedisConfigured()) return { available: false, tokens: 0, usd: 0 };
  const { tokensKey, usdKey } = redisQuotaKeys(cleanId, monthKey);
  const [tokGet, usdGet] = await Promise.all([
    execRedis(["GET", tokensKey]),
    execRedis(["GET", usdKey]),
  ]);
  if (!tokGet.available || !usdGet.available) {
    return { available: false, tokens: 0, usd: 0 };
  }
  if (tokGet.value !== null && tokGet.value !== undefined && usdGet.value !== null && usdGet.value !== undefined) {
    const t = Number(tokGet.value || 0);
    const u = Number(usdGet.value || 0);
    return {
      available: true,
      tokens: Number.isFinite(t) && t > 0 ? t : 0,
      usd: Number.isFinite(u) && u > 0 ? u : 0,
    };
  }

  const db = await queryTenantMonthlyAiUsageFromDb(cleanId, monthKey);
  if (db.error) {
    return { available: true, tokens: 0, usd: 0, error: true };
  }

  const seedTokens = Math.max(0, Math.floor(db.tokens));
  const seedUsd = Math.max(0, db.usd);
  if (tokGet.value === null || tokGet.value === undefined) {
    const setRes = await execRedis(["SET", tokensKey, String(seedTokens), "NX", "EX", String(ttlSec)]);
    if (!setRes.available) return { available: false, tokens: 0, usd: 0 };
  }
  if (usdGet.value === null || usdGet.value === undefined) {
    const setRes = await execRedis(["SET", usdKey, String(seedUsd), "NX", "EX", String(ttlSec)]);
    if (!setRes.available) return { available: false, tokens: 0, usd: 0 };
  }

  const [tokAfter, usdAfter] = await Promise.all([
    execRedis(["GET", tokensKey]),
    execRedis(["GET", usdKey]),
  ]);
  if (!tokAfter.available || !usdAfter.available) {
    return { available: false, tokens: 0, usd: 0 };
  }
  const finalT = Number(tokAfter.value ?? seedTokens);
  const finalU = Number(usdAfter.value ?? seedUsd);
  return {
    available: true,
    tokens: Number.isFinite(finalT) && finalT > 0 ? finalT : 0,
    usd: Number.isFinite(finalU) && finalU > 0 ? finalU : 0,
  };
}

function syncMonthlyUsageCache(
  cleanId: string,
  monthKey: string,
  tokens: number,
  usd: number,
  nowMs: number,
): void {
  setBounded(monthlyUsageCache, cleanId, {
    monthKey,
    tokens,
    usd,
    dbBaseTokens: tokens,
    dbBaseUsd: usd,
    localDeltaTokens: 0,
    localDeltaUsd: 0,
    at: nowMs,
  });
}

async function applyRedisUsageDelta(
  cleanId: string,
  monthKey: string,
  addTokens: number,
  addUsd: number,
  nowMs: number,
): Promise<void> {
  if (!hasRedisConfigured()) return;
  const ttlSec = monthlyQuotaTtlSeconds(nowMs);
  const { tokensKey, usdKey } = redisQuotaKeys(cleanId, monthKey);
  const [tokGet, usdGet] = await Promise.all([
    execRedis(["GET", tokensKey]),
    execRedis(["GET", usdKey]),
  ]);
  if (!tokGet.available || !usdGet.available) return;

  if (tokGet.value === null || tokGet.value === undefined || usdGet.value === null || usdGet.value === undefined) {
    // Se Redis ainda não estava semeado, invalida cache local para próxima checagem ler do DB/Redis.
    monthlyUsageCache.delete(cleanId);
    return;
  }

  let nextTokens = Number(tokGet.value || 0);
  let nextUsd = Number(usdGet.value || 0);
  if (addTokens > 0) {
    const incTok = await execRedis(["INCRBY", tokensKey, String(addTokens)]);
    if (incTok.available && incTok.value !== null && incTok.value !== undefined) {
      nextTokens = Number(incTok.value);
      await execRedis(["EXPIRE", tokensKey, String(ttlSec)]);
    }
  }
  if (addUsd > 0) {
    const incUsd = await execRedis(["INCRBYFLOAT", usdKey, String(addUsd)]);
    if (incUsd.available && incUsd.value !== null && incUsd.value !== undefined) {
      nextUsd = Number(incUsd.value);
      await execRedis(["EXPIRE", usdKey, String(ttlSec)]);
    }
  }
  syncMonthlyUsageCache(
    cleanId,
    monthKey,
    Number.isFinite(nextTokens) && nextTokens > 0 ? nextTokens : 0,
    Number.isFinite(nextUsd) && nextUsd > 0 ? nextUsd : 0,
    nowMs,
  );
}

export function recordTenantUsageDelta(
  clientId: string | null | undefined,
  tokens: number,
  costUsd?: number | null,
  nowMs = Date.now(),
): void {
  const cleanId = String(clientId || "").trim();
  if (!cleanId || !Number.isFinite(tokens) || tokens <= 0) return;

  const monthKey = currentUtcMonthKey(nowMs);
  const addTokens = Math.max(0, Math.floor(tokens));
  const addUsd =
    typeof costUsd === "number" && Number.isFinite(costUsd) && costUsd > 0 ? costUsd : 0;

  const existing = monthlyUsageCache.get(cleanId);
  if (existing && existing.monthKey === monthKey) {
    existing.localDeltaTokens += addTokens;
    existing.localDeltaUsd += addUsd;
    existing.tokens += addTokens;
    existing.usd += addUsd;
  }

  if (hasRedisConfigured()) {
    void applyRedisUsageDelta(cleanId, monthKey, addTokens, addUsd, nowMs);
  }
}

export async function getTenantMonthlyAiUsage(
  clientId: string,
  nowMs = Date.now(),
  options?: { bypassCache?: boolean },
): Promise<{ tokens: number; usd: number; error?: boolean }> {
  const cleanId = String(clientId || "").trim();
  if (!cleanId || !hasDb()) return { tokens: 0, usd: 0, error: true };

  const monthKey = currentUtcMonthKey(nowMs);

  if (hasRedisConfigured()) {
    const seeded = await ensureRedisMonthlySeeded(cleanId, monthKey, monthlyQuotaTtlSeconds(nowMs));
    if (seeded.available) {
      if (seeded.error) return { tokens: 0, usd: 0, error: true };
      syncMonthlyUsageCache(cleanId, monthKey, seeded.tokens, seeded.usd, nowMs);
      return { tokens: seeded.tokens, usd: seeded.usd };
    }
  }

  const cached = monthlyUsageCache.get(cleanId);
  if (
    !options?.bypassCache &&
    cached &&
    cached.monthKey === monthKey &&
    nowMs - cached.at < CACHE_TTL_MS
  ) {
    return { tokens: cached.tokens, usd: cached.usd };
  }

  const db = await queryTenantMonthlyAiUsageFromDb(cleanId, monthKey);
  if (db.error) {
    return { tokens: 0, usd: 0, error: true };
  }

  const sameWindow = Boolean(
    cached && cached.monthKey === monthKey && nowMs - cached.at < CACHE_TTL_MS,
  );
  const localTargetTokens = sameWindow ? cached!.dbBaseTokens + cached!.localDeltaTokens : 0;
  const localTargetUsd = sameWindow ? cached!.dbBaseUsd + cached!.localDeltaUsd : 0;
  const preserveLocalTokens = sameWindow && db.tokens < localTargetTokens;
  const preserveLocalUsd = sameWindow && db.usd < localTargetUsd;

  const tokens = preserveLocalTokens ? localTargetTokens : db.tokens;
  const usd = preserveLocalUsd ? localTargetUsd : db.usd;

  setBounded(monthlyUsageCache, cleanId, {
    monthKey,
    tokens,
    usd,
    dbBaseTokens: preserveLocalTokens ? cached!.dbBaseTokens : db.tokens,
    dbBaseUsd: preserveLocalUsd ? cached!.dbBaseUsd : db.usd,
    localDeltaTokens: preserveLocalTokens ? cached!.localDeltaTokens : 0,
    localDeltaUsd: preserveLocalUsd ? cached!.localDeltaUsd : 0,
    at: nowMs,
  });
  return { tokens, usd };
}

export async function getAllTenantsMonthlyUsage(
  clientIds: string[],
  nowMs = Date.now(),
): Promise<Record<string, { tokens: number; usd: number }>> {
  const out: Record<string, { tokens: number; usd: number }> = {};
  const cleanIds = Array.from(new Set(clientIds.map((id) => String(id || "").trim()).filter(Boolean)));
  for (const id of cleanIds) out[id] = { tokens: 0, usd: 0 };
  if (cleanIds.length === 0 || !hasDb()) return out;

  try {
    const monthKey = currentUtcMonthKey(nowMs);
    const monthStartIso = `${monthKey}-01T00:00:00.000Z`;
    const { data, error } = await fetchPagedRows<{ client_id?: string | null; total_tokens?: number | null; cost_usd?: number | null }>(() =>
      supabaseAdmin
        .from("ai_token_usage")
        .select("client_id, total_tokens, cost_usd")
        .in("client_id", cleanIds)
        .gte("created_at", monthStartIso),
    );

    if (error || !Array.isArray(data)) return out;
    for (const row of data) {
      const cid = String(row.client_id || "").trim();
      if (!cid || !out[cid]) continue;
      const t = Number(row.total_tokens || 0);
      if (Number.isFinite(t) && t > 0) out[cid].tokens += t;
      const c = Number(row.cost_usd || 0);
      if (Number.isFinite(c) && c > 0) out[cid].usd += c;
    }
    for (const cid of cleanIds) {
      syncMonthlyUsageCache(cid, monthKey, out[cid].tokens, out[cid].usd, nowMs);
    }
  } catch {
    // non-fatal
  }
  return out;
}

export interface TenantUsageSummary {
  plan: SaasTenantLimits["plan"];
  limits: SaasTenantLimits;
  usage: {
    tokens: number;
    usd: number;
    tokenPercent: number | null;
    usdPercent: number | null;
  };
  resources: {
    agents: number;
    instances: number;
    kbDocs: number;
  };
  status: "ok" | "warning" | "exceeded";
}

export async function getTenantUsageSummary(
  clientId: string,
  isAdmin = false,
): Promise<TenantUsageSummary> {
  const limits = await getTenantSaasLimits(clientId, isAdmin);
  const usage = await getTenantMonthlyAiUsage(clientId);

  let agents = 0;
  let instances = 0;
  let kbDocs = 0;
  if (hasDb() && clientId) {
    try {
      const [agRes, instRes, kbRes] = await Promise.all([
        supabaseAdmin
          .from("agent_settings")
          .select("id", { count: "exact", head: true })
          .eq("client_id", clientId),
        supabaseAdmin
          .from("channel_connections")
          .select("instance_name", { count: "exact", head: true })
          .eq("client_id", clientId),
        supabaseAdmin
          .from("agent_knowledge")
          .select("id", { count: "exact", head: true })
          .eq("client_id", clientId),
      ]);
      agents = Number(agRes.count || 0);
      instances = Number(instRes.count || 0);
      kbDocs = Number(kbRes.count || 0);
    } catch {
      // mantém contagem 0 em erro transitório
    }
  }

  const tokenPercent =
    limits.monthly_token_limit && limits.monthly_token_limit > 0
      ? Math.min(999, Math.round((usage.tokens / limits.monthly_token_limit) * 100))
      : null;
  const usdPercent =
    limits.monthly_usd_limit && limits.monthly_usd_limit > 0
      ? Math.min(999, Math.round((usage.usd / limits.monthly_usd_limit) * 100))
      : null;

  const maxPct = Math.max(tokenPercent ?? 0, usdPercent ?? 0);
  const status: TenantUsageSummary["status"] = isAdmin
    ? "ok"
    : maxPct >= 100
      ? "exceeded"
      : maxPct >= 80
        ? "warning"
        : "ok";

  return {
    plan: limits.plan,
    limits,
    usage: {
      tokens: usage.tokens,
      usd: Math.round(usage.usd * 10_000) / 10_000,
      tokenPercent,
      usdPercent,
    },
    resources: { agents, instances, kbDocs },
    status,
  };
}

export async function logAdminAudit(params: {
  actorId: string;
  targetClientId: string;
  action: string;
  details?: Record<string, unknown>;
}): Promise<void> {
  if (!hasDb()) return;
  try {
    await supabaseAdmin.from("webhook_logs").insert({
      client_id: params.targetClientId,
      instance_name: "admin_panel",
      event: "ADMIN_AUDIT",
      payload: {
        actor_id: params.actorId,
        action: params.action,
        ...(params.details || {}),
      },
      created_at: new Date().toISOString(),
    });
  } catch {
    // auditoria nunca deve quebrar fluxo do admin
  }
}

function buildQuotaExceededReason(
  usage: { tokens: number; usd: number },
  limits: SaasTenantLimits,
  mode: "check" | "reserve",
): string | null {
  if (limits.monthly_token_limit !== null) {
    const exceeded =
      mode === "reserve"
        ? usage.tokens > limits.monthly_token_limit
        : usage.tokens >= limits.monthly_token_limit;
    if (exceeded) {
      return `Cota mensal de tokens IA atingida (${usage.tokens.toLocaleString("pt-BR")} / ${limits.monthly_token_limit.toLocaleString("pt-BR")}).`;
    }
  }
  if (limits.monthly_usd_limit !== null) {
    const exceeded =
      mode === "reserve"
        ? usage.usd > limits.monthly_usd_limit + 1e-9
        : usage.usd >= limits.monthly_usd_limit;
    if (exceeded) {
      return `Limite mensal de consumo IA atingido (\$${usage.usd.toFixed(2)} / \$${limits.monthly_usd_limit.toFixed(2)}).`;
    }
  }
  return null;
}

/**
 * Reserva cota mensal de IA de forma atômica antes da chamada ao provedor.
 * - Com Redis: usa `INCRBY` / `INCRBYFLOAT` + TTL mensal e faz rollback automático se exceder o teto.
 * - Sem Redis: serializa por tenant via mutex e consulta o DB sem depender de cache stale de 60s.
 */
export async function reserveTenantAiQuota(
  clientId: string,
  options: {
    tokens?: number;
    usd?: number;
    isAdmin?: boolean;
    nowMs?: number;
  } = {},
): Promise<{
  allowed: boolean;
  reason?: string;
  usage: { tokens: number; usd: number };
  limits: SaasTenantLimits;
  reserved?: { tokens: number; usd: number };
  backend: "redis" | "db_mutex" | "admin_bypass" | "unlimited";
}> {
  if (options.isAdmin) {
    const unlimited = { ...SAAS_PLAN_PRESETS.unlimited };
    return {
      allowed: true,
      usage: { tokens: 0, usd: 0 },
      limits: unlimited,
      backend: "admin_bypass",
    };
  }

  const cleanId = String(clientId || "").trim();
  const nowMs = options.nowMs ?? Date.now();
  const limits = await getTenantSaasLimits(cleanId, false);
  const needsUsageCheck =
    limits.monthly_token_limit !== null || limits.monthly_usd_limit !== null;
  if (!needsUsageCheck) {
    return {
      allowed: true,
      usage: { tokens: 0, usd: 0 },
      limits,
      backend: "unlimited",
    };
  }

  const reserveTokens = Math.max(0, Math.floor(Number(options.tokens || 0)));
  const rawUsd = Number(options.usd || 0);
  const reserveUsd = Number.isFinite(rawUsd) && rawUsd > 0 ? rawUsd : 0;
  const monthKey = currentUtcMonthKey(nowMs);
  const ttlSec = monthlyQuotaTtlSeconds(nowMs);

  if (cleanId && hasDb() && hasRedisConfigured()) {
    const seeded = await ensureRedisMonthlySeeded(cleanId, monthKey, ttlSec);
    if (seeded.available) {
      if (seeded.error) {
        return {
          allowed: false,
          reason:
            "Não foi possível verificar a cota mensal de IA no momento. Execução bloqueada por segurança.",
          usage: { tokens: 0, usd: 0 },
          limits,
          backend: "redis",
        };
      }

      const { tokensKey, usdKey } = redisQuotaKeys(cleanId, monthKey);
      let currentTokens = seeded.tokens;
      let currentUsd = seeded.usd;
      let incrementedTokens = false;
      let incrementedUsd = false;

      if (reserveTokens > 0) {
        const incTok = await execRedis(["INCRBY", tokensKey, String(reserveTokens)]);
        if (incTok.available && incTok.value !== null && incTok.value !== undefined) {
          currentTokens = Number(incTok.value);
          incrementedTokens = true;
          await execRedis(["EXPIRE", tokensKey, String(ttlSec)]);
        } else {
          incrementedTokens = false;
        }
      }

      if (reserveUsd > 0 && (reserveTokens === 0 || incrementedTokens)) {
        const incUsd = await execRedis(["INCRBYFLOAT", usdKey, String(reserveUsd)]);
        if (incUsd.available && incUsd.value !== null && incUsd.value !== undefined) {
          currentUsd = Number(incUsd.value);
          incrementedUsd = true;
          await execRedis(["EXPIRE", usdKey, String(ttlSec)]);
        }
      }

      if (
        (reserveTokens === 0 || incrementedTokens) &&
        (reserveUsd === 0 || incrementedUsd)
      ) {
        const nextUsage = {
          tokens: Number.isFinite(currentTokens) && currentTokens > 0 ? currentTokens : 0,
          usd: Number.isFinite(currentUsd) && currentUsd > 0 ? currentUsd : 0,
        };
        const mode = reserveTokens > 0 || reserveUsd > 0 ? "reserve" : "check";
        const exceededReason = buildQuotaExceededReason(nextUsage, limits, mode);

        if (exceededReason) {
          let rolledTokens = nextUsage.tokens;
          let rolledUsd = nextUsage.usd;
          if (incrementedTokens) {
            const decTok = await execRedis(["DECRBY", tokensKey, String(reserveTokens)]);
            rolledTokens =
              decTok.available && decTok.value !== null && decTok.value !== undefined
                ? Math.max(0, Number(decTok.value))
                : Math.max(0, nextUsage.tokens - reserveTokens);
          }
          if (incrementedUsd) {
            const decUsd = await execRedis(["INCRBYFLOAT", usdKey, String(-reserveUsd)]);
            rolledUsd =
              decUsd.available && decUsd.value !== null && decUsd.value !== undefined
                ? Math.max(0, Number(decUsd.value))
                : Math.max(0, nextUsage.usd - reserveUsd);
          }
          const rolledUsage = { tokens: rolledTokens, usd: rolledUsd };
          syncMonthlyUsageCache(cleanId, monthKey, rolledUsage.tokens, rolledUsage.usd, nowMs);
          return {
            allowed: false,
            reason: exceededReason,
            usage: rolledUsage,
            limits,
            backend: "redis",
          };
        }

        syncMonthlyUsageCache(cleanId, monthKey, nextUsage.tokens, nextUsage.usd, nowMs);
        return {
          allowed: true,
          usage: nextUsage,
          limits,
          reserved: { tokens: reserveTokens, usd: reserveUsd },
          backend: "redis",
        };
      }

      // Rollback parcial se apenas um comando Redis completou antes de falha transitória
      if (incrementedTokens) {
        await execRedis(["DECRBY", tokensKey, String(reserveTokens)]);
      }
      if (incrementedUsd) {
        await execRedis(["INCRBYFLOAT", usdKey, String(-reserveUsd)]);
      }
      monthlyUsageCache.delete(cleanId);
    }
  }

  return withTenantQuotaMutex(cleanId, async () => {
    const usageResult = await getTenantMonthlyAiUsage(cleanId, nowMs, { bypassCache: true });
    const usage = { tokens: usageResult.tokens, usd: usageResult.usd };
    if (usageResult.error) {
      return {
        allowed: false,
        reason:
          "Não foi possível verificar a cota mensal de IA no momento. Execução bloqueada por segurança.",
        usage,
        limits,
        backend: "db_mutex",
      };
    }

    const projectedUsage = {
      tokens: usage.tokens + reserveTokens,
      usd: usage.usd + reserveUsd,
    };
    const mode = reserveTokens > 0 || reserveUsd > 0 ? "reserve" : "check";
    const exceededReason = buildQuotaExceededReason(projectedUsage, limits, mode);
    if (exceededReason) {
      return {
        allowed: false,
        reason: exceededReason,
        usage,
        limits,
        backend: "db_mutex",
      };
    }

    if (reserveTokens > 0 || reserveUsd > 0) {
      recordTenantUsageDelta(cleanId, reserveTokens, reserveUsd, nowMs);
    }

    return {
      allowed: true,
      usage: projectedUsage,
      limits,
      reserved: { tokens: reserveTokens, usd: reserveUsd },
      backend: "db_mutex",
    };
  });
}

export async function checkTenantAiQuota(
  clientId: string,
  isAdmin = false,
  nowMs = Date.now(),
): Promise<{
  allowed: boolean;
  reason?: string;
  usage: { tokens: number; usd: number };
  limits: SaasTenantLimits;
}> {
  if (isAdmin) {
    const unlimited = { ...SAAS_PLAN_PRESETS.unlimited };
    return { allowed: true, usage: { tokens: 0, usd: 0 }, limits: unlimited };
  }

  const cleanId = String(clientId || "").trim();
  const limits = await getTenantSaasLimits(cleanId, false);
  const needsUsageCheck =
    limits.monthly_token_limit !== null || limits.monthly_usd_limit !== null;
  if (!needsUsageCheck) {
    return { allowed: true, usage: { tokens: 0, usd: 0 }, limits };
  }

  return withTenantQuotaMutex(cleanId, async () => {
    const monthKey = currentUtcMonthKey(nowMs);
    const cached = monthlyUsageCache.get(cleanId);
    const nearTokenCap =
      limits.monthly_token_limit !== null &&
      cached &&
      cached.monthKey === monthKey &&
      cached.tokens >= limits.monthly_token_limit * NEAR_LIMIT_RATIO;
    const nearUsdCap =
      limits.monthly_usd_limit !== null &&
      cached &&
      cached.monthKey === monthKey &&
      cached.usd >= limits.monthly_usd_limit * NEAR_LIMIT_RATIO;

    const usageResult = await getTenantMonthlyAiUsage(cleanId, nowMs, {
      bypassCache: Boolean(nearTokenCap || nearUsdCap),
    });
    const usage = { tokens: usageResult.tokens, usd: usageResult.usd };

    if (usageResult.error) {
      return {
        allowed: false,
        reason:
          "Não foi possível verificar a cota mensal de IA no momento. Execução bloqueada por segurança.",
        usage,
        limits,
      };
    }

    const exceededReason = buildQuotaExceededReason(usage, limits, "check");
    if (exceededReason) {
      return {
        allowed: false,
        reason: exceededReason,
        usage,
        limits,
      };
    }

    return { allowed: true, usage, limits };
  });
}

export function checkTenantRateLimit(
  key: string,
  maxRequests: number,
  windowMs: number,
  nowMs = Date.now(),
): { allowed: boolean; retryAfterSec?: number } {
  if (!key || maxRequests <= 0 || windowMs <= 0) return { allowed: true };

  if (rateLimitBuckets.size >= Math.floor(RATE_LIMIT_MAX_KEYS * 0.9)) {
    for (const [k, entry] of rateLimitBuckets.entries()) {
      if (entry.resetAt <= nowMs) rateLimitBuckets.delete(k);
    }
    while (rateLimitBuckets.size > RATE_LIMIT_MAX_KEYS) {
      const oldest = rateLimitBuckets.keys().next().value;
      if (!oldest) break;
      rateLimitBuckets.delete(oldest);
    }
  }

  const current = rateLimitBuckets.get(key);
  if (!current || current.resetAt <= nowMs) {
    rateLimitBuckets.set(key, { count: 1, resetAt: nowMs + windowMs });
    return { allowed: true };
  }

  if (current.count >= maxRequests) {
    const retryAfterSec = Math.max(1, Math.ceil((current.resetAt - nowMs) / 1000));
    return { allowed: false, retryAfterSec };
  }

  current.count += 1;
  return { allowed: true };
}
