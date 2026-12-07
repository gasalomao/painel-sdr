/**
 * Enforcement server-side de feature flags, planos/limites SaaS, cota mensal
 * de IA (tokens/USD) e rate-limit por tenant — zero DB migration via `app_settings`.
 */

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
const RATE_LIMIT_MAX_KEYS = 5_000;
const CACHE_MAX_ENTRIES = 2_000;

const limitsCache = new Map<string, { value: SaasTenantLimits; at: number }>();
const adminFlagCache = new Map<string, { isAdmin: boolean; at: number }>();
const activeFlagCache = new Map<string, { isActive: boolean; at: number }>();
const monthlyUsageCache = new Map<
  string,
  { monthKey: string; tokens: number; usd: number; at: number }
>();
const rateLimitBuckets = new Map<string, { count: number; resetAt: number }>();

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

  const res = (await supabaseAdmin
    .from(params.table)
    .select(params.countColumn, { count: "exact", head: true })
    .eq("client_id", params.clientId)) as { count?: number | null; data?: unknown[] | null };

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
    if (error) return false;
    if (!data) return true;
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

export function recordTenantUsageDelta(
  clientId: string | null | undefined,
  tokens: number,
  costUsd?: number | null,
  nowMs = Date.now(),
): void {
  const cleanId = String(clientId || "").trim();
  if (!cleanId || !Number.isFinite(tokens) || tokens <= 0) return;

  const monthKey = currentUtcMonthKey(nowMs);
  const existing = monthlyUsageCache.get(cleanId);
  if (!existing || existing.monthKey !== monthKey) {
    return;
  }

  existing.tokens += Math.max(0, Math.floor(tokens));
  if (typeof costUsd === "number" && Number.isFinite(costUsd) && costUsd > 0) {
    existing.usd += costUsd;
  }
}

export async function getTenantMonthlyAiUsage(
  clientId: string,
  nowMs = Date.now(),
): Promise<{ tokens: number; usd: number; error?: boolean }> {
  const cleanId = String(clientId || "").trim();
  if (!cleanId || !hasDb()) return { tokens: 0, usd: 0, error: true };

  const monthKey = currentUtcMonthKey(nowMs);
  const cached = monthlyUsageCache.get(cleanId);
  if (cached && cached.monthKey === monthKey && nowMs - cached.at < CACHE_TTL_MS) {
    return { tokens: cached.tokens, usd: cached.usd };
  }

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
              const tokens = Number.isFinite(t) && t > 0 ? t : 0;
              const usd = Number.isFinite(c) && c > 0 ? c : 0;
              setBounded(monthlyUsageCache, cleanId, { monthKey, tokens, usd, at: nowMs });
              return { tokens, usd };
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

    setBounded(monthlyUsageCache, cleanId, { monthKey, tokens, usd, at: nowMs });
    return { tokens, usd };
  } catch {
    return { tokens: 0, usd: 0, error: true };
  }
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
      setBounded(monthlyUsageCache, cid, {
        monthKey,
        tokens: out[cid].tokens,
        usd: out[cid].usd,
        at: nowMs,
      });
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

  const limits = await getTenantSaasLimits(clientId, false);
  const needsUsageCheck =
    limits.monthly_token_limit !== null || limits.monthly_usd_limit !== null;
  if (!needsUsageCheck) {
    return { allowed: true, usage: { tokens: 0, usd: 0 }, limits };
  }

  const usageResult = await getTenantMonthlyAiUsage(clientId, nowMs);
  const usage = { tokens: usageResult.tokens, usd: usageResult.usd };

  if (usageResult.error) {
    return {
      allowed: false,
      reason: "Não foi possível verificar a cota mensal de IA no momento. Execução bloqueada por segurança.",
      usage,
      limits,
    };
  }

  if (limits.monthly_token_limit !== null && usage.tokens >= limits.monthly_token_limit) {
    return {
      allowed: false,
      reason: `Cota mensal de tokens IA atingida (${usage.tokens.toLocaleString("pt-BR")} / ${limits.monthly_token_limit.toLocaleString("pt-BR")}).`,
      usage,
      limits,
    };
  }

  if (limits.monthly_usd_limit !== null && usage.usd >= limits.monthly_usd_limit) {
    return {
      allowed: false,
      reason: `Limite mensal de consumo IA atingido (\$${usage.usd.toFixed(2)} / \$${limits.monthly_usd_limit.toFixed(2)}).`,
      usage,
      limits,
    };
  }

  return { allowed: true, usage, limits };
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
