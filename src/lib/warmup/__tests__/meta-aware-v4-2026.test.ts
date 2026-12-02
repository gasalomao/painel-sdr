import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { PGlite } from "@electric-sql/pglite";

type DbRow = Record<string, unknown>;

const TENANT_A = "00000000-0000-0000-0000-0000000000a1";
const TENANT_B = "00000000-0000-0000-0000-0000000000b2";

vi.hoisted(() => {
  process.env.EVOLUTION_API_URL = "http://evo.local:8080";
  process.env.EVOLUTION_API_KEY = "evo-test-key";
  process.env.EVOLUTION_WEBHOOK_SECRET = "evo-webhook-secret-test";
  process.env.EVOLUTION_GO_URL = "http://evogo.local:4000";
  process.env.EVOLUTION_GO_KEY = "go-test-key";
  process.env.NEXT_PUBLIC_SUPABASE_URL = "http://127.0.0.1:1";
  process.env.SUPABASE_SERVICE_ROLE_KEY = "offline-placeholder";
});

const dbTables = vi.hoisted(
  (): Record<string, DbRow[]> => ({
    app_settings: [],
    whatsapp_warmup_configs: [],
    whatsapp_warmup_logs: [],
    whatsapp_warmup_conversations: [],
    whatsapp_warmup_groups: [],
    whatsapp_warmup_group_members: [],
    whatsapp_anchor_contacts: [],
    phone_wa_validation_cache: [],
    channel_connections: [],
    campaigns: [],
    campaign_targets: [],
    campaign_logs: [],
    followup_campaigns: [],
    followup_targets: [],
    proxy_pool: [],
    clients: [],
    agent_settings: [],
    leads_extraidos: [],
    contacts: [],
    sessions: [],
    messages: [],
    chats_dashboard: [],
    webhook_logs: [],
    ai_organizer_config: [],
  })
);

const authState = vi.hoisted(() => ({
  clientId: "00000000-0000-0000-0000-0000000000a1",
  isAdmin: true,
  impersonating: false,
}));

const rpcHandlers = vi.hoisted(
  () =>
    new Map<
      string,
      (params: Record<string, unknown>) => Promise<{ data: unknown; error: { code?: string; message: string } | null }>
    >()
);

const getRowArray = (table: string): DbRow[] => {
  if (!dbTables[table]) dbTables[table] = [];
  return dbTables[table];
};

function makeQueryBuilder(table: string) {
  const filters: Array<(row: DbRow) => boolean> = [];
  let op: "select" | "insert" | "upsert" | "update" | "delete" = "select";
  let payload: DbRow | DbRow[] | null = null;
  let onConflictCols: string[] = [];
  let orderBy: { col: string; ascending: boolean } | null = null;
  let maxRows = Infinity;
  let headOnly = false;
  let wantCount = false;

  const matches = (row: DbRow): boolean => filters.every((fn) => fn(row));

  const execute = async (): Promise<{
    data: DbRow[] | null;
    error: null;
    count?: number;
  }> => {
    const list = getRowArray(table);

    if (op === "insert" && payload) {
      const items = (Array.isArray(payload) ? payload : [payload]).map((item, idx) => ({
        id: item.id ?? `${table}-${list.length + idx + 1}`,
        created_at: item.created_at ?? new Date().toISOString(),
        ...item,
      }));
      list.push(...items);
      return { data: items, error: null };
    }

    if (op === "upsert" && payload) {
      const items = Array.isArray(payload) ? payload : [payload];
      const saved: DbRow[] = [];
      for (const item of items) {
        const idx = list.findIndex((existing) =>
          onConflictCols.length > 0
            ? onConflictCols.every((c) => existing[c] === item[c])
            : item.key !== undefined && existing.key === item.key
        );
        if (idx >= 0) {
          list[idx] = { ...list[idx], ...item };
          saved.push(list[idx]);
        } else {
          const inserted: DbRow = {
            id: item.id ?? `${table}-${list.length + 1}`,
            created_at: item.created_at ?? new Date().toISOString(),
            ...item,
          };
          list.push(inserted);
          saved.push(inserted);
        }
      }
      return { data: saved, error: null };
    }

    if (op === "update" && payload && !Array.isArray(payload)) {
      const matched = list.filter(matches);
      for (const row of matched) Object.assign(row, payload);
      return { data: matched, error: null };
    }

    if (op === "delete") {
      const removed = list.filter(matches);
      dbTables[table] = list.filter((row) => !matches(row));
      return { data: removed, error: null };
    }

    let rows = list.filter(matches);
    const total = rows.length;
    if (orderBy) {
      const { col, ascending } = orderBy;
      rows = [...rows].sort((a, b) => {
        const av = a[col];
        const bv = b[col];
        if (typeof av === "number" && typeof bv === "number") {
          return ascending ? av - bv : bv - av;
        }
        return ascending
          ? String(av ?? "").localeCompare(String(bv ?? ""))
          : String(bv ?? "").localeCompare(String(av ?? ""));
      });
    }
    if (Number.isFinite(maxRows)) rows = rows.slice(0, maxRows);
    return {
      data: headOnly ? null : rows,
      error: null,
      ...(wantCount ? { count: total } : {}),
    };
  };

  interface QueryBuilder {
    select: (cols?: string, opts?: { count?: string; head?: boolean }) => QueryBuilder;
    insert: (data: DbRow | DbRow[]) => QueryBuilder;
    upsert: (data: DbRow | DbRow[], opts?: { onConflict?: string }) => QueryBuilder;
    update: (data: DbRow) => QueryBuilder;
    delete: () => QueryBuilder;
    eq: (col: string, val: unknown) => QueryBuilder;
    neq: (col: string, val: unknown) => QueryBuilder;
    in: (col: string, vals: unknown[]) => QueryBuilder;
    gte: (col: string, val: unknown) => QueryBuilder;
    lte: (col: string, val: unknown) => QueryBuilder;
    lt: (col: string, val: unknown) => QueryBuilder;
    gt: (col: string, val: unknown) => QueryBuilder;
    is: (col: string, val: unknown) => QueryBuilder;
    order: (col: string, opts?: { ascending?: boolean }) => QueryBuilder;
    limit: (n: number) => QueryBuilder;
    maybeSingle: () => Promise<{ data: DbRow | null; error: null }>;
    single: () => Promise<{ data: DbRow | null; error: null }>;
    then: (onFulfilled: (v: unknown) => unknown, onRejected?: (e: unknown) => unknown) => Promise<unknown>;
  }

  const builder: QueryBuilder = {
    select(_cols?: string, opts?: { count?: string; head?: boolean }) {
      if (opts?.head) headOnly = true;
      if (opts?.count) wantCount = true;
      return builder;
    },
    insert(data: DbRow | DbRow[]) {
      op = "insert";
      payload = data;
      return builder;
    },
    upsert(data: DbRow | DbRow[], opts?: { onConflict?: string }) {
      op = "upsert";
      payload = data;
      onConflictCols = String(opts?.onConflict || "")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      return builder;
    },
    update(data: DbRow) {
      op = "update";
      payload = data;
      return builder;
    },
    delete() {
      op = "delete";
      return builder;
    },
    eq(col: string, val: unknown) {
      filters.push((r) => r[col] === val);
      return builder;
    },
    neq(col: string, val: unknown) {
      filters.push((r) => r[col] !== val);
      return builder;
    },
    in(col: string, vals: unknown[]) {
      filters.push((r) => vals.includes(r[col]));
      return builder;
    },
    gte(col: string, val: unknown) {
      filters.push((r) => String(r[col] ?? "") >= String(val ?? ""));
      return builder;
    },
    lte(col: string, val: unknown) {
      filters.push((r) => String(r[col] ?? "") <= String(val ?? ""));
      return builder;
    },
    lt(col: string, val: unknown) {
      filters.push((r) => String(r[col] ?? "") < String(val ?? ""));
      return builder;
    },
    gt(col: string, val: unknown) {
      filters.push((r) => String(r[col] ?? "") > String(val ?? ""));
      return builder;
    },
    is(col: string, val: unknown) {
      filters.push((r) => (val === null ? r[col] === null || r[col] === undefined : r[col] === val));
      return builder;
    },
    order(col: string, opts?: { ascending?: boolean }) {
      orderBy = { col, ascending: opts?.ascending !== false };
      return builder;
    },
    limit(n: number) {
      maxRows = n;
      return builder;
    },
    async maybeSingle() {
      const res = await execute();
      return { data: Array.isArray(res.data) ? (res.data[0] ?? null) : null, error: null };
    },
    async single() {
      const res = await execute();
      return { data: Array.isArray(res.data) ? (res.data[0] ?? null) : null, error: null };
    },
    then(onFulfilled, onRejected) {
      return execute().then(onFulfilled, onRejected);
    },
  };

  return builder;
}

vi.mock("@/lib/supabase_admin", () => {
  const client = {
    from: (table: string) => makeQueryBuilder(table),
    rpc: async (name: string, params: Record<string, unknown> = {}) => {
      const handler = rpcHandlers.get(name);
      if (handler) return handler(params);
      return { data: null, error: { code: "42883", message: `RPC ${name} not registered in test` } };
    },
  };
  return { supabaseAdmin: client, supabase: client };
});

vi.mock("@/lib/tenant", () => ({
  requireClientId: async () => ({
    ok: true as const,
    clientId: authState.clientId,
    isAdmin: authState.isAdmin,
    impersonating: authState.impersonating,
    userId: "user-admin-test",
  }),
  isInstanceOwnedByClient: async (instanceName: string, clientId: string) => {
    return getRowArray("channel_connections").some(
      (c) => c.instance_name === instanceName && c.client_id === clientId
    );
  },
  invalidateInstanceCache: vi.fn(),
  clientIdFromInstance: async (instanceName: string) => {
    const match = getRowArray("channel_connections").find((c) => c.instance_name === instanceName);
    return match ? String(match.client_id) : null;
  },
}));

vi.mock("@/lib/redis", () => ({
  getRedisClient: () => null,
}));

vi.mock("@/lib/internal-auth", () => ({
  hasInternalSecret: () => true,
  getInternalSecret: () => "test-internal-secret",
  INTERNAL_SECRET_HEADER: "x-internal-secret",
}));

import { evolution } from "@/lib/evolution";
import * as channel from "@/lib/channel";
import { evolutionV2 } from "@/lib/providers/evolution-v2";
import { evolutionGo } from "@/lib/providers/evolution-go";
import {
  __resetCampaignAntiBanStateForTests,
  startCampaign,
  tickRunningCampaigns,
} from "@/lib/campaign-worker";
import {
  confirmPhoneCheckin,
  computeMetaTrustIndex,
  computeSafeColdCap,
  evaluateMetaFsmState,
  getPhoneCheckinStatus,
  loadMetaChipState,
  resetMetaTrustEngineForTests,
  saveMetaChipState,
  setChipCohort,
  advanceOutboundRampIfEligible,
} from "@/lib/warmup/meta-trust-engine";
import {
  canDispatchOnInstance,
  consumeMaintenanceDue,
  deleteAnchorContact,
  evaluateShadowbanRisk,
  getCachedWaValidation,
  listAnchorContacts,
  listTaintedProxies as governorListTaintedProxies,
  pickAnchorForChip,
  recordAnchorInteraction,
  recordCanaryProbeResult,
  recordColdOutcome,
  recordMessageAck,
  reserveOutboundSlot,
  resetGovernorForTests,
  setCachedWaValidation,
  triggerCascadeGraphQuarantine,
  upsertAnchorContact,
} from "@/lib/warmup/chip-reputation-governor";
import {
  confirmStatusPostedFromWebhook,
  evaluateDailyAutoProgress,
  handleWebhookConnectionClosed,
  isTransientDisconnectReason,
  releaseQuarantineManually,
  resetDisconnectAlertCooldownForTests,
  resolveHumanProfileName,
  runIsolatedStatusPost,
} from "@/lib/warmup/warmup-engine";
import {
  filterChipsWithoutActiveCampaign,
  isChipBlockedFromCampaign,
  resetWarmupWorkerRuntimeState,
  tickWarmupWorker,
} from "@/lib/warmup/warmup-worker";
import { runWarmupSelfHealingForTenant } from "@/lib/warmup/warmup-self-healing";
import {
  ensureMmzapWorkerConfigured,
  invalidateMmzapWorkerConfigCache,
} from "@/lib/warmup/mmzap-browser-client";
import {
  evaluateMmzapMetaAwarePolicy,
  resolveAlignedMmzapProxyForInstance,
} from "@/lib/warmup/mmzap-browser-orchestrator";
import {
  evaluateMmzapShiftGovernor,
  invalidateExternalShieldCache,
} from "@/lib/warmup/warmup-external-shield";
import { sanitizeMmzapGovernorPatch } from "@/lib/warmup/warmup-config-service";
import { setTickLockRedisExecutorForTests } from "@/lib/tick-lock";
import { DEFAULT_MMZAP_GOVERNOR_SETTINGS, type WarmupConfig } from "@/lib/warmup/warmup-types";
import {
  ensureProxyForInstance,
  importProxyPoolBatch,
  invalidateProxyPoolCache,
  listTaintedProxies as poolListTaintedProxies,
  saveProxyPoolSettings,
} from "@/lib/proxy-pool";
import {
  measureOggOpusDurationMs,
  varyOggOpusDuration,
  verifyOggPageCrc,
} from "@/lib/warmup/warmup-audio";
import { createDynamicWarmupSticker } from "@/lib/warmup/warmup-media";
import {
  computeAgentFollowupBatchDelayMs,
  computeAgentFollowupComposingMs,
  runFollowUpWorker,
} from "@/workers/agent-followup-worker";
import { GET as warmupGet, POST as warmupPost } from "@/app/api/warmup/route";
import {
  DELETE as anchorsDelete,
  GET as anchorsGet,
  POST as anchorsPost,
} from "@/app/api/warmup/anchors/route";
import { POST as mmzapBrowserPost } from "@/app/api/warmup/mmzap-browser/route";
import { POST as evolutionGoWebhookPost } from "@/app/api/webhooks/evolution-go/route";

const originalFetch = globalThis.fetch;

function makeHealthyWarmupRow(overrides: Partial<WarmupConfig> = {}): WarmupConfig & DbRow {
  return {
    id: `cfg-${Math.random().toString(36).slice(2, 8)}`,
    client_id: TENANT_A,
    instance_name: "chip-01",
    phone_number: "5511999991111",
    enabled: true,
    stage: 3,
    days_active: 14,
    health_score: 95,
    purpose: "outbound",
    daily_target: 40,
    sent_today: 0,
    received_today: 10,
    min_interval_seconds: 120,
    max_interval_seconds: 240,
    is_quarantined: false,
    quarantine_reason: null,
    quarantine_until: null,
    career_mode: "maturing",
    rehab_until: null,
    cold_outreach_locked_until: null,
    permanently_banned: false,
    meta_fsm_state: "S5_OUTBOUND_RAMP",
    outbound_ramp_step: 2,
    allowed_start_hour: 0,
    allowed_end_hour: 24,
    enable_status_posts: false,
    group_auto_join: false,
    mmzap_browser_status: "idle",
    mmzap_browser_enabled: false,
    external_warmup_mode: "off",
    created_at: new Date(Date.now() - 16 * 86_400_000).toISOString(),
    ...overrides,
  };
}

function makeHealthyMetaState(instanceName: string, nowMs: number, overrides: Record<string, unknown> = {}) {
  return {
    instanceName,
    cohort: "virgin" as const,
    fsmState: "S5_OUTBOUND_RAMP" as const,
    previousProgressionState: "S5_OUTBOUND_RAMP" as const,
    fsmEnteredAt: new Date(nowMs - 72 * 3_600_000).toISOString(),
    qrPairedAt: new Date(nowMs - 16 * 86_400_000).toISOString(),
    lastPhoneCheckinAt: new Date(nowMs - 2 * 86_400_000).toISOString(),
    preflight: {
      cleanDevice: true,
      realPhoto: true,
      twoFactorAuth: true,
      cleanBio: true,
      brProxyVerified: true,
      completedAt: new Date(nowMs - 16 * 86_400_000).toISOString(),
    },
    defenseUntil: null,
    defenseReason: null,
    permanentlyBanned: false,
    bannedAt: null,
    bannedReason: null,
    outboundRampStep: 2,
    outboundRampStepSince: new Date(nowMs - 60 * 3_600_000).toISOString(),
    coldHistory3d: [
      { dayKey: "2026-11-27", sent: 10 },
      { dayKey: "2026-11-28", sent: 12 },
    ],
    coldSent7d: 22,
    coldReplies7d: 8,
    unansweredCold7d: 6,
    hostileOptOuts7d: 0,
    uniquePeers7d: ["5511900000001", "5511900000002", "5511900000003", "5511900000004"],
    externalOrAnchorPeers7d: ["5511900000011", "5511900000012"],
    savedAnchorPeers7d: ["5511900000011"],
    totalInteractions7d: 30,
    inbound7d: 18,
    outbound7d: 12,
    avgConversationDepth7d: 5,
    intervalSamplesMs: [90_000, 180_000, 360_000, 620_000],
    formatCounts7d: { text: 10, audio: 4, sticker: 2 },
    duplicateTextRatio7d: 0.05,
    validDaysActive: 16,
    lastValidDayKey: "2026-11-29",
    lastIncidentAt: null,
    severeAlerts72h: 0,
    lastSocketEventAt: new Date(nowMs).toISOString(),
    lastAckAt: new Date(nowMs - 5 * 60_000).toISOString(),
    canaryFailuresConsecutive: 0,
    canaryLastCheckedAt: null,
    ackWindow: [],
    maintenanceDue: false,
    coldSinceLastSymbiosis: 0,
    statusCooldownUntil: null,
    lastStatusConfirmedAt: null,
    proxyIsDatacenter: false,
    proxyIsForeign: false,
    updatedAt: new Date(nowMs).toISOString(),
    ...overrides,
  };
}

describe("Aquecedor Meta-Aware v4 — Suíte QA Completa (C1..C8, M4, A1..A7, Isolamento & PGlite)", () => {
  beforeEach(() => {
    for (const key of Object.keys(dbTables)) {
      dbTables[key] = [];
    }
    rpcHandlers.clear();
    dbTables.clients.push(
      { id: TENANT_A, role: "admin", is_admin: true, is_active: true },
      { id: TENANT_B, role: "admin", is_admin: true, is_active: true }
    );
    authState.clientId = TENANT_A;
    authState.isAdmin = true;
    authState.impersonating = false;
    resetGovernorForTests();
    resetMetaTrustEngineForTests();
    resetWarmupWorkerRuntimeState();
    resetDisconnectAlertCooldownForTests();
    invalidateProxyPoolCache();
    invalidateMmzapWorkerConfigCache();
    invalidateExternalShieldCache();
    __resetCampaignAntiBanStateForTests();
    setTickLockRedisExecutorForTests(null);
    process.env.EVOLUTION_API_URL = "http://evo.local:8080";
    process.env.EVOLUTION_API_KEY = "evo-test-key";
    process.env.EVOLUTION_WEBHOOK_SECRET = "evo-webhook-secret-test";
    process.env.EVOLUTION_GO_URL = "http://evogo.local:4000";
    process.env.EVOLUTION_GO_KEY = "go-test-key";
    delete process.env.MMZAP_WORKER_URL;
    delete process.env.MMZAP_WORKER_SECRET;
    delete process.env.AGENT_FOLLOWUP_WORKER_ENABLED;
    vi.spyOn(evolution, "fetchInstances").mockResolvedValue([]);
    vi.spyOn(evolution, "findProxy").mockResolvedValue(null);
    vi.spyOn(evolution, "findWebhook").mockResolvedValue({
      enabled: true,
      url: "http://localhost:3000/api/webhooks/whatsapp",
      events: ["MESSAGES_UPSERT", "MESSAGES_UPDATE", "CONNECTION_UPDATE"],
    });
    vi.spyOn(evolution, "setWebhook").mockResolvedValue({ ok: true });
    vi.spyOn(evolution, "setSettings").mockResolvedValue({ ok: true });
    vi.spyOn(evolution, "updateProfileStatus").mockResolvedValue(true);
    vi.spyOn(evolution, "markMessageAsRead").mockResolvedValue({ ok: true });
    vi.spyOn(evolution, "restartInstance").mockResolvedValue({ ok: true });
    globalThis.fetch = vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 })) as unknown as typeof fetch;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("C1: runIsolatedStatusPost grava cooldown 6h antes do HTTP em falha/timeout, sendStatus bloqueia lista vazia e webhook confirma Story", async () => {
    const nowMs = Date.parse("2026-11-30T15:00:00Z");
    const chip = makeHealthyWarmupRow({
      instance_name: "chip-c1",
      phone_number: "5511999991111",
      enable_status_posts: true,
      stage: 3,
      days_active: 14,
      meta_fsm_state: "S5_OUTBOUND_RAMP",
      last_status_post_at: null,
    });
    dbTables.whatsapp_warmup_configs.push(chip);

    // 1. evolution.sendStatus nunca faz POST com statusJidList vazio ou inválido
    const fetchSpy = vi.fn(async () => new Response(JSON.stringify({ key: { id: "st-1" } }), { status: 200 }));
    globalThis.fetch = fetchSpy as unknown as typeof fetch;
    const abortedEmpty = await evolution.sendStatus("Bom dia!", "text", "chip-c1", []);
    expect(abortedEmpty).toBeNull();
    expect(fetchSpy).not.toHaveBeenCalled();

    // 2. Timeout / erro em evolution.sendStatus ainda deixa last_status_post_at + status_cooldown_until (+6h) gravados!
    const sendStatusSpy = vi.spyOn(evolution, "sendStatus").mockRejectedValueOnce(new Error("Request timeout 35s"));
    const failRun = await runIsolatedStatusPost({
      clientId: TENANT_A,
      senderConfig: chip,
      peerPhones: ["5511988887777"],
      nowMs,
    });
    expect(failRun.posted).toBe(false);
    expect(chip.last_status_post_at).toBeTruthy();
    expect(chip.status_cooldown_until).toBeTruthy();

    // Loop de 60s em seguida NÃO reenvia porque status_cooldown_active barra por 6h
    const retryAfter1Min = await runIsolatedStatusPost({
      clientId: TENANT_A,
      senderConfig: chip,
      peerPhones: ["5511988887777"],
      nowMs: nowMs + 60_000,
    });
    expect(retryAfter1Min.posted).toBe(false);
    expect(retryAfter1Min.reason).toBe("status_cooldown_active");
    expect(sendStatusSpy).toHaveBeenCalledTimes(1);

    // 3. Confirmação real via webhook status@broadcast (Evolution GO) limpa status_cooldown_until e confirma publicação
    dbTables.channel_connections.push({
      client_id: TENANT_A,
      instance_name: "chip-c1",
      provider: "evolution_go",
      status: "open",
      provider_config: { webhook_secret: "go-secret-123" },
    });
    const webhookRes = await evolutionGoWebhookPost(
      new NextRequest("http://localhost/api/webhooks/evolution-go", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-webhook-secret": "go-secret-123",
        },
        body: JSON.stringify({
          event: "send.message",
          instanceName: "chip-c1",
          data: {
            key: { remoteJid: "status@broadcast", fromMe: true, id: "story-abc" },
            messageTimestamp: Math.floor((nowMs + 120_000) / 1000),
          },
        }),
      })
    );
    expect(webhookRes.status).toBe(200);
    expect(chip.status_cooldown_until).toBeNull();

    // 4. Também valida chamada direta confirmStatusPostedFromWebhook
    await confirmStatusPostedFromWebhook(TENANT_A, "chip-c1", new Date(nowMs + 180_000).toISOString());
    const metaAfter = await loadMetaChipState(TENANT_A, "chip-c1", { config: chip, nowMs });
    expect(metaAfter.statusCooldownUntil).toBeNull();
    expect(metaAfter.lastStatusConfirmedAt).toBeTruthy();
  });

  it("M4 + Circuit Breaker: 403 -> D4 permanente (não reseta em 24h), 401 puro -> D3, 515->401 -> D1, D4 exige confirmUnbanned e força D2_REHAB 48h", async () => {
    const nowMs = Date.parse("2026-11-30T15:00:00Z");

    // 1. isTransientDisconnectReason rejeita 403 e motivo desconhecido
    expect(isTransientDisconnectReason(403)).toBe(false);
    expect(isTransientDisconnectReason("forbidden")).toBe(false);
    expect(isTransientDisconnectReason("")).toBe(false);
    expect(isTransientDisconnectReason("unknown_disconnect_code")).toBe(false);
    expect(isTransientDisconnectReason(428)).toBe(true);
    expect(isTransientDisconnectReason(515)).toBe(true);

    // 2. 403 aposenta chip em D4_RETIRED_BANNED permanente + não é resetado após >24h nem no self-healing
    const chip403 = makeHealthyWarmupRow({ instance_name: "chip-ban-403", enabled: true });
    const chip401 = makeHealthyWarmupRow({ instance_name: "chip-401-pure", enabled: true });
    const chipRace = makeHealthyWarmupRow({ instance_name: "chip-515-401", enabled: true });
    dbTables.whatsapp_warmup_configs.push(chip403, chip401, chipRace);
    dbTables.channel_connections.push(
      { client_id: TENANT_A, instance_name: "chip-ban-403", status: "close" },
      { client_id: TENANT_A, instance_name: "chip-401-pure", status: "close" },
      { client_id: TENANT_A, instance_name: "chip-515-401", status: "open" }
    );
    dbTables.campaigns.push({
      id: "camp-403",
      client_id: TENANT_A,
      instance_name: "chip-ban-403",
      status: "running",
    });

    await handleWebhookConnectionClosed({
      clientId: TENANT_A,
      instanceName: "chip-ban-403",
      statusReason: 403,
      nowMs,
    });
    expect(chip403.permanently_banned).toBe(true);
    expect(chip403.meta_fsm_state).toBe("D4_RETIRED_BANNED");
    expect(dbTables.campaigns[0].status).toBe("paused");

    // Auto-reset / self-healing > 48h depois NÃO desbane D4_RETIRED_BANNED
    chip403.quarantine_until = new Date(nowMs - 48 * 3_600_000).toISOString();
    process.env.EVOLUTION_API_URL = "http://evo.local:8080";
    process.env.EVOLUTION_API_KEY = "evo-test-key";
    vi.spyOn(evolution, "getStatus").mockResolvedValue({ state: "close" } as Awaited<ReturnType<typeof evolution.getStatus>>);
    vi.spyOn(evolution, "findProxy").mockResolvedValue(null);
    vi.spyOn(evolution, "findWebhook").mockResolvedValue({
      enabled: true,
      url: "http://localhost:3000/api/webhooks/whatsapp",
      events: ["MESSAGES_UPSERT", "MESSAGES_UPDATE", "CONNECTION_UPDATE"],
    });
    vi.spyOn(evolution, "setWebhook").mockResolvedValue({ ok: true });
    await runWarmupSelfHealingForTenant(TENANT_A, { force: true, nowMs: nowMs + 48 * 3_600_000 });
    await tickWarmupWorker();
    expect(chip403.permanently_banned).toBe(true);
    expect(chip403.meta_fsm_state).toBe("D4_RETIRED_BANNED");

    // 3. 401 puro entra em D3_QUARANTINED; 515 seguido de 401 (<90s) fica em D1 leve
    const res401 = await handleWebhookConnectionClosed({
      clientId: TENANT_A,
      instanceName: "chip-401-pure",
      statusReason: 401,
      nowMs,
    });
    expect(res401.severe).toBe(true);
    expect(chip401.is_quarantined).toBe(true);
    expect((await loadMetaChipState(TENANT_A, "chip-401-pure")).fsmState).toBe("D3_QUARANTINED");

    await handleWebhookConnectionClosed({
      clientId: TENANT_A,
      instanceName: "chip-515-401",
      statusReason: 515,
      nowMs,
    });
    const resRace = await handleWebhookConnectionClosed({
      clientId: TENANT_A,
      instanceName: "chip-515-401",
      statusReason: 401,
      nowMs: nowMs + 15_000,
    });
    expect(resRace.race515To401).toBe(true);
    expect(resRace.severe).toBe(false);
    expect(chipRace.is_quarantined).toBe(false);
    expect((await loadMetaChipState(TENANT_A, "chip-515-401")).fsmState).toBe("D1_THROTTLED");

    // 4. releaseQuarantineManually e /api/warmup/mmzap-browser bloqueiam D4 sem confirmUnbanned=true
    const blockedLib = await releaseQuarantineManually({
      clientId: TENANT_A,
      instanceName: "chip-ban-403",
      confirmUnbanned: false,
      nowMs,
    });
    expect(blockedLib.ok).toBe(false);

    const routeBlocked = await mmzapBrowserPost(
      new NextRequest("http://localhost/api/warmup/mmzap-browser", {
        method: "POST",
        body: JSON.stringify({ action: "release_quarantine", instance_name: "chip-ban-403" }),
      })
    );
    expect(routeBlocked.status).toBe(409);

    // Com confirmUnbanned=true, força D2_REHAB 48h (health <= 45%) — nunca volta direto para maturing!
    const routeAllowed = await mmzapBrowserPost(
      new NextRequest("http://localhost/api/warmup/mmzap-browser", {
        method: "POST",
        body: JSON.stringify({
          action: "release_quarantine",
          instance_name: "chip-ban-403",
          confirmUnbanned: true,
        }),
      })
    );
    expect(routeAllowed.status).toBe(200);
    const jsonAllowed = (await routeAllowed.json()) as { newState: string; healthScore: number };
    expect(jsonAllowed.newState).toBe("D2_REHAB");
    expect(jsonAllowed.healthScore).toBeLessThanOrEqual(45);
    expect(chip403.career_mode).toBe("rehab");
    expect(chip403.meta_fsm_state).toBe("D2_REHAB");
  });

  it("C2 + C3 + A7: bypassColdShield nunca libera D4/D3/D2/MMZap/<S5, campanha fixa em berçário pausa e followup_campaigns active entra na exclusão", async () => {
    const nowMs = Date.parse("2026-11-30T15:00:00Z");
    const statesToBlock = [
      { inst: "chip-d4", cfg: makeHealthyWarmupRow({ instance_name: "chip-d4", permanently_banned: true, meta_fsm_state: "D4_RETIRED_BANNED" }), state: "D4_RETIRED_BANNED" as const },
      { inst: "chip-d3", cfg: makeHealthyWarmupRow({ instance_name: "chip-d3", is_quarantined: true, meta_fsm_state: "D3_QUARANTINED" }), state: "D3_QUARANTINED" as const },
      { inst: "chip-d2", cfg: makeHealthyWarmupRow({ instance_name: "chip-d2", career_mode: "rehab", meta_fsm_state: "D2_REHAB" }), state: "D2_REHAB" as const },
      { inst: "chip-mmzap", cfg: makeHealthyWarmupRow({ instance_name: "chip-mmzap", mmzap_browser_status: "running" }), state: "S5_OUTBOUND_RAMP" as const },
      { inst: "chip-s4", cfg: makeHealthyWarmupRow({ instance_name: "chip-s4", stage: 3, days_active: 10, meta_fsm_state: "S4_INBOUND_ACTIVE" }), state: "S4_INBOUND_ACTIVE" as const },
    ];
    for (const item of statesToBlock) {
      dbTables.whatsapp_warmup_configs.push(item.cfg);
      dbTables.channel_connections.push({ client_id: TENANT_A, instance_name: item.inst, status: "open" });
      await saveMetaChipState(
        TENANT_A,
        item.inst,
        makeHealthyMetaState(item.inst, nowMs, {
          fsmState: item.state,
          permanentlyBanned: item.state === "D4_RETIRED_BANNED",
        })
      );
      const decision = await canDispatchOnInstance({
        clientId: TENANT_A,
        instanceName: item.inst,
        kind: "cold",
        bypassColdShield: true,
        nowMs,
      });
      expect(decision.allowed).toBe(false);
      expect(decision.hardBlocked).toBe(true);
    }

    // Chip saudável em S5_OUTBOUND_RAMP libera normalmente
    const healthyChip = makeHealthyWarmupRow({ instance_name: "chip-s5-ok" });
    dbTables.whatsapp_warmup_configs.push(healthyChip);
    dbTables.channel_connections.push({ client_id: TENANT_A, instance_name: "chip-s5-ok", status: "open" });
    await saveMetaChipState(TENANT_A, "chip-s5-ok", makeHealthyMetaState("chip-s5-ok", nowMs));
    const okDecision = await canDispatchOnInstance({
      clientId: TENANT_A,
      instanceName: "chip-s5-ok",
      kind: "cold",
      bypassColdShield: true,
      nowMs,
    });
    expect(okDecision.allowed).toBe(true);

    // C3: Campanha fixa apontando para chip berçário pausa automaticamente sem gerar deadlock eterno
    const nurseryChip = makeHealthyWarmupRow({
      instance_name: "chip-bercario",
      stage: 1,
      days_active: 2,
      meta_fsm_state: "S2_SEEDING",
    });
    dbTables.whatsapp_warmup_configs.push(nurseryChip);
    dbTables.channel_connections.push({ client_id: TENANT_A, instance_name: "chip-bercario", status: "open" });
    dbTables.campaigns.push({
      id: "camp-nursery",
      client_id: TENANT_A,
      name: "Campanha Berçário",
      instance_name: "chip-bercario",
      status: "draft",
      min_interval_seconds: 30,
      max_interval_seconds: 60,
      allowed_start_hour: 0,
      allowed_end_hour: 24,
      updated_at: new Date(nowMs - 60 * 60_000).toISOString(),
    });
    dbTables.campaign_targets.push({
      id: "tgt-1",
      campaign_id: "camp-nursery",
      remote_jid: "5511999990001@s.whatsapp.net",
      status: "pending",
    });
    vi.spyOn(channel, "resolveChannel").mockResolvedValue({
      instance_name: "chip-bercario",
      provider: "evolution",
      client_id: TENANT_A,
    });
    vi.spyOn(channel, "getStatus").mockResolvedValue({ state: "open" });
    const startRes = await startCampaign("camp-nursery");
    expect(startRes.ok).toBe(false);
    expect(isChipBlockedFromCampaign(nurseryChip, true)).toBe(true);

    // Simula campanha já em execução (running) apontando para chip berçário -> ticker pausa para "paused" (sem loop eterno)
    const nurseryCamp = dbTables.campaigns.find((c) => c.id === "camp-nursery")!;
    nurseryCamp.status = "running";
    nurseryCamp.updated_at = new Date(nowMs - 60 * 60_000).toISOString();
    vi.useFakeTimers({ now: nowMs });
    try {
      const revived = await tickRunningCampaigns();
      expect(revived).toBe(1);
      await vi.advanceTimersByTimeAsync(5000);
    } finally {
      vi.useRealTimers();
    }
    expect(nurseryCamp.status).toBe("paused");

    // C2: followup_campaigns com status='active' entra na exclusão mútua do warmup-worker
    const filtered = filterChipsWithoutActiveCampaign(
      [healthyChip, nurseryChip],
      new Set(["chip-s5-ok"])
    );
    expect(filtered.skipped.map((c) => c.instance_name)).toEqual(["chip-s5-ok"]);
    expect(filtered.eligible.map((c) => c.instance_name)).toEqual(["chip-bercario"]);

    // Também verifica query real no tickWarmupWorker detectando followup_campaigns status="active"
    dbTables.followup_campaigns.push({
      id: "fc-active-1",
      client_id: TENANT_A,
      instance_name: "chip-s5-ok",
      status: "active",
    });
    dbTables.campaigns.push({
      id: "camp-running-none",
      client_id: TENANT_A,
      instance_name: "outro-chip",
      status: "draft",
    });
    await tickWarmupWorker();
    expect(
      dbTables.whatsapp_warmup_logs.some(
        (l) => l.sender_instance === "chip-s5-ok" && String(l.message_text || "").includes("Campanha em execução")
      )
    ).toBe(false);
  });

  it("C4: evento após 00h00 BRT não trava evaluateDailyAutoProgress e tickWarmupWorker reseta antes de isConnectedStatus", async () => {
    const afterMidnightIso = "2026-11-30T03:05:00.000Z"; // 00:05 BRT de 2026-11-30
    const disconnectedChip = makeHealthyWarmupRow({
      instance_name: "chip-virada",
      sent_today: 18,
      received_today: 12,
      error_count_today: 2,
      external_mmzap_sent_today: 3,
      external_warmup_inbound_today: 5,
      mmzap_shifts_today: 2,
      // Evento MMZap/grupo gravou last_activity_at às 00:02 BRT de hoje antes do ticker rodar
      last_activity_at: "2026-11-30T03:02:00.000Z",
      days_active: 14,
      stage: 3,
      created_at: "2026-11-10T12:00:00.000Z",
    });

    // Como lastResetDay persistido ainda é de ontem ("2026-11-29"), é reconhecido como novo dia!
    const evalProg = evaluateDailyAutoProgress(disconnectedChip, afterMidnightIso, "2026-11-29");
    expect(evalProg.isNewDay).toBe(true);
    expect(evalProg.effectiveResetDay).toBe("2026-11-30");

    // Agora simula o ticker rodando enquanto o chip está temporariamente "close" (desconectado)
    dbTables.whatsapp_warmup_configs.push(disconnectedChip);
    dbTables.channel_connections.push({
      client_id: TENANT_A,
      instance_name: "chip-virada",
      status: "close",
    });
    dbTables.app_settings.push({
      key: `warmup_daily_state_${TENANT_A}`,
      value: JSON.stringify({ "chip-virada": "2026-11-29" }),
    });
    vi.spyOn(evolution, "getStatus").mockResolvedValue({ state: "close" } as Awaited<ReturnType<typeof evolution.getStatus>>);
    vi.useFakeTimers({ now: Date.parse(afterMidnightIso) });
    try {
      await tickWarmupWorker();
    } finally {
      vi.useRealTimers();
    }

    expect(disconnectedChip.sent_today).toBe(0);
    expect(disconnectedChip.received_today).toBe(0);
    expect(disconnectedChip.error_count_today).toBe(0);
    expect(disconnectedChip.mmzap_shifts_today).toBe(0);
  });

  it("C5: MMZap hidrata pós-restart, bloqueia proxy divergente, auto-desliga em >=3 (S4+), teto <=20%, freio=2, HTTP 409 em start_shift e slowMode/fingerprint", async () => {
    // 1. Defaults e persistência do governador
    expect(DEFAULT_MMZAP_GOVERNOR_SETTINGS.auto_disable_stage).toBe(3);
    expect(DEFAULT_MMZAP_GOVERNOR_SETTINGS.unanswered_brake_threshold).toBe(2);
    const patchedGov = sanitizeMmzapGovernorPatch({
      auto_disable_stage: 4,
      unanswered_brake_threshold: 9,
    });
    expect(patchedGov.auto_disable_stage).toBe(3);
    expect(patchedGov.unanswered_brake_threshold).toBe(2);

    // 2. Auto-desliga em estágio >= 3 e cota <= 20%
    const stage3Gov = evaluateMmzapShiftGovernor({
      stage: 3,
      mmzapSentToday: 0,
      mmzapInboundToday: 0,
      internalSentToday: 0,
      dailyTarget: 40,
      governorSettings: DEFAULT_MMZAP_GOVERNOR_SETTINGS,
      nowMs: Date.parse("2026-11-30T15:00:00Z"),
    });
    expect(stage3Gov.shouldStop).toBe(true);
    expect(stage3Gov.reason).toBe("auto_disabled_stage");

    const over20Pct = evaluateMmzapMetaAwarePolicy(
      {
        stage: 2,
        daily_target: 20,
        purpose: "warmup_only",
        sent_today: 0,
        received_today: 0,
        external_mmzap_sent_today: 3,
        external_warmup_inbound_today: 2, // 5 > 20% de 20 (4)
        mmzap_max_sends_override: null,
      },
      DEFAULT_MMZAP_GOVERNOR_SETTINGS
    );
    expect(over20Pct.allowed).toBe(false);
    expect(over20Pct.reason).toBe("mmzap_share_cap_reached");

    // 3. ensureMmzapWorkerConfigured hidrata URL/secret do banco pós-restart sem depender de env em RAM
    dbTables.app_settings.push(
      { key: "mmzap_worker_url", value: "http://mmzap.local:3099" },
      { key: "mmzap_worker_secret", value: "mmzap-secret" }
    );
    const cfgHydrated = await ensureMmzapWorkerConfigured(true);
    expect(cfgHydrated).toBe(true);
    process.env.MMZAP_WORKER_URL = "http://mmzap.local:3099";
    process.env.MMZAP_WORKER_SECRET = "mmzap-secret";

    // 4. Proxy divergente bloqueia alinhamento e start_shift retorna HTTP 409 em quarentena/campanha/janela/proxy divergente
    const chipMmzap = makeHealthyWarmupRow({
      instance_name: "chip-mm-1",
      stage: 1,
      days_active: 3,
      meta_fsm_state: "S2_SEEDING",
      is_quarantined: false,
      mmzap_browser_status: "idle",
      allowed_start_hour: 8,
      allowed_end_hour: 20,
    });
    dbTables.whatsapp_warmup_configs.push(chipMmzap);
    dbTables.channel_connections.push({
      client_id: TENANT_A,
      instance_name: "chip-mm-1",
      status: "open",
      provider_config: { proxy_host: "200.1.1.10" },
    });
    dbTables.proxy_pool.push({
      id: "px-div",
      host: "200.1.1.99",
      port: 8000,
      protocol: "http",
      username: "u",
      password: "p",
      status: "assigned",
      assigned_instance: "chip-mm-1",
      assigned_client_id: TENANT_A,
    });
    vi.spyOn(evolution, "findProxy").mockResolvedValue({
      enabled: true,
      host: "200.1.1.10",
      port: "8000",
      protocol: "http",
    });
    const proxyDiv = await resolveAlignedMmzapProxyForInstance(TENANT_A, "chip-mm-1");
    expect(proxyDiv.ok).toBe(false);

    vi.spyOn(Date, "now").mockReturnValue(Date.parse("2026-11-30T15:00:00Z")); // 12:00 BRT
    const res409Proxy = await mmzapBrowserPost(
      new NextRequest("http://localhost/api/warmup/mmzap-browser", {
        method: "POST",
        body: JSON.stringify({ action: "start_shift", instance_name: "chip-mm-1" }),
      })
    );
    expect(res409Proxy.status).toBe(409);

    // Corrige proxy -> bloqueia em campanha ativa (409)
    dbTables.proxy_pool[0].host = "200.1.1.10";
    dbTables.campaigns.push({
      id: "camp-conflict",
      client_id: TENANT_A,
      instance_name: "chip-mm-1",
      status: "running",
    });
    const res409Camp = await mmzapBrowserPost(
      new NextRequest("http://localhost/api/warmup/mmzap-browser", {
        method: "POST",
        body: JSON.stringify({ action: "start_shift", instance_name: "chip-mm-1" }),
      })
    );
    expect(res409Camp.status).toBe(409);

    // Remove campanha, ativa quarentena -> bloqueia com 409
    dbTables.campaigns = [];
    chipMmzap.is_quarantined = true;
    const res409Quar = await mmzapBrowserPost(
      new NextRequest("http://localhost/api/warmup/mmzap-browser", {
        method: "POST",
        body: JSON.stringify({ action: "start_shift", instance_name: "chip-mm-1" }),
      })
    );
    expect(res409Quar.status).toBe(409);

    // Remove quarentena, simula 23:00 BRT (fora da janela 08..20h) -> bloqueia com 409
    chipMmzap.is_quarantined = false;
    vi.spyOn(Date, "now").mockReturnValue(Date.parse("2026-12-01T02:00:00Z")); // 23:00 BRT
    const res409Window = await mmzapBrowserPost(
      new NextRequest("http://localhost/api/warmup/mmzap-browser", {
        method: "POST",
        body: JSON.stringify({ action: "start_shift", instance_name: "chip-mm-1" }),
      })
    );
    expect(res409Window.status).toBe(409);

    // 5. session-manager.mjs & server.mjs: slowMode ativo e fingerprint único por chip
    const sessPath = resolve("services/mmzap-browser-worker/src/session-manager.mjs");
    const sessMod = (await import(`file://${sessPath.replace(/\\/g, "/")}`)) as {
      buildChipBrowserFingerprint: (id: string) => Record<string, unknown>;
      computeSlowModeDelayMs: (ms: number, slowMode?: boolean) => number;
    };
    const fp1 = sessMod.buildChipBrowserFingerprint("chip-alpha-01");
    const fp2 = sessMod.buildChipBrowserFingerprint("chip-beta-02");
    expect(fp1.slowMode).toBe(true);
    expect(fp1).not.toEqual(fp2);
    expect(sessMod.computeSlowModeDelayMs(2000, true)).toBe(4000);
    const serverSource = readFileSync(resolve("services/mmzap-browser-worker/src/server.mjs"), "utf8");
    expect(serverSource).toContain("slowMode: body.slowMode !== undefined ? Boolean(body.slowMode) : true");
  });

  it("C6 + C7 + C8: agent-followup-worker respeita governador + composing + pacing; evolution-go filtra shield/@g.us/ACK; channel.sendMedia fallback único", async () => {
    const nowMs = Date.parse("2026-11-30T15:00:00Z");
    vi.useFakeTimers({ now: nowMs, toFake: ["Date"] });

    // 1. C6: agent-followup-worker adia chip bloqueado e envia com composing quando saudável
    process.env.AGENT_FOLLOWUP_WORKER_ENABLED = "true";
    expect(computeAgentFollowupComposingMs(25)).toBeGreaterThanOrEqual(1200);
    expect(computeAgentFollowupBatchDelayMs()).toBeGreaterThanOrEqual(3500);

    dbTables.agent_settings.push({
      id: 10,
      client_id: TENANT_A,
      name: "Consultor",
      is_24h: true,
      target_model: "gemini-2.5-flash",
      options: {
        follow_up: {
          follow_up_1h_enabled: true,
          follow_up_1h_template: "Olá {{nome_negocio}}, tudo bem?",
        },
      },
    });
    dbTables.leads_extraidos.push({
      id: 501,
      client_id: TENANT_A,
      nome_negocio: "Clinica Teste",
      telefone: "5511988881234",
      opt_out: false,
    });

    const blockedChip = makeHealthyWarmupRow({
      instance_name: "chip-fu-blocked",
      is_quarantined: true,
      meta_fsm_state: "D3_QUARANTINED",
    });
    const okChip = makeHealthyWarmupRow({ instance_name: "chip-fu-ok" });
    dbTables.whatsapp_warmup_configs.push(blockedChip, okChip);
    dbTables.channel_connections.push(
      { client_id: TENANT_A, instance_name: "chip-fu-blocked", provider: "evolution", status: "open" },
      { client_id: TENANT_A, instance_name: "chip-fu-ok", provider: "evolution", status: "open" }
    );
    await saveMetaChipState(TENANT_A, "chip-fu-blocked", makeHealthyMetaState("chip-fu-blocked", nowMs, { fsmState: "D3_QUARANTINED" }));
    await saveMetaChipState(TENANT_A, "chip-fu-ok", makeHealthyMetaState("chip-fu-ok", nowMs));

    const queue = [
      {
        id: 1,
        client_id: TENANT_A,
        agent_id: 10,
        remote_jid: "5511988881234@s.whatsapp.net",
        instance_name: "chip-fu-blocked",
        current_step: 1,
        claim_id: "c-1",
        lead_id: 501,
      },
      {
        id: 2,
        client_id: TENANT_A,
        agent_id: 10,
        remote_jid: "5511988881234@s.whatsapp.net",
        instance_name: "chip-fu-ok",
        current_step: 1,
        claim_id: "c-2",
        lead_id: 501,
      },
    ];
    const rescheduledIds: number[] = [];
    const finishedIds: number[] = [];
    rpcHandlers.set("claim_agent_followup", async () => ({
      data: queue.length > 0 ? [queue.shift()] : [],
      error: null,
    }));
    rpcHandlers.set("reschedule_agent_followup", async (p) => {
      rescheduledIds.push(Number(p.p_id));
      return { data: true, error: null };
    });
    rpcHandlers.set("prepare_agent_followup", async () => ({
      data: { action: "send" },
      error: null,
    }));
    rpcHandlers.set("finish_agent_followup", async (p) => {
      finishedIds.push(Number(p.p_id));
      return { data: true, error: null };
    });

    const sendPresenceSpy = vi.spyOn(evolution, "sendPresence").mockResolvedValue({ ok: true });
    globalThis.fetch = vi.fn(async (url: string | URL | Request) => {
      if (String(url).includes("/message/sendText/")) {
        return new Response(JSON.stringify({ key: { id: "fu-msg-1" } }), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as unknown as typeof fetch;

    await runFollowUpWorker();
    expect(rescheduledIds).toContain(1);
    expect(finishedIds).toContain(2);
    expect(sendPresenceSpy).toHaveBeenCalledWith(
      "5511988881234@s.whatsapp.net",
      "composing",
      "chip-fu-ok",
      expect.any(Number)
    );

    // 2. C7: webhook evolution-go trata MESSAGES_UPDATE, @g.us e external shield
    dbTables.channel_connections.push({
      client_id: TENANT_A,
      instance_name: "chip-go-c7",
      provider: "evolution_go",
      status: "open",
      provider_config: { webhook_secret: "go-c7-secret" },
    });
    dbTables.whatsapp_warmup_configs.push(
      makeHealthyWarmupRow({
        instance_name: "chip-go-c7",
        external_warmup_mode: "receive_only",
        mmzap_browser_status: "running",
      })
    );
    dbTables.messages.push({
      id: "m-ack-1",
      client_id: TENANT_A,
      message_id: "go-msg-ack-1",
      delivery_status: "sent",
    });

    const ackRes = await evolutionGoWebhookPost(
      new NextRequest("http://localhost/api/webhooks/evolution-go", {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-webhook-secret": "go-c7-secret" },
        body: JSON.stringify({
          event: "MESSAGES_UPDATE",
          instanceName: "chip-go-c7",
          data: {
            keyId: "go-msg-ack-1",
            status: "READ",
            remoteJid: "5511977771111@s.whatsapp.net",
          },
        }),
      })
    );
    expect(ackRes.status).toBe(200);
    expect(dbTables.messages[0].delivery_status).toBe("read");

    const grpRes = await evolutionGoWebhookPost(
      new NextRequest("http://localhost/api/webhooks/evolution-go", {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-webhook-secret": "go-c7-secret" },
        body: JSON.stringify({
          event: "messages.upsert",
          instanceName: "chip-go-c7",
          data: {
            key: { remoteJid: "120363000123@g.us", fromMe: false, id: "grp-msg-1" },
            message: { conversation: "Bom dia grupo" },
          },
        }),
      })
    );
    const grpJson = (await grpRes.json()) as { skipped?: boolean; reason?: string };
    expect(grpJson.skipped).toBe(true);
    expect(dbTables.contacts).toHaveLength(0);

    const extRes = await evolutionGoWebhookPost(
      new NextRequest("http://localhost/api/webhooks/evolution-go", {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-webhook-secret": "go-c7-secret" },
        body: JSON.stringify({
          event: "messages.upsert",
          instanceName: "chip-go-c7",
          data: {
            key: { remoteJid: "5511900001122@s.whatsapp.net", fromMe: false, id: "ext-msg-1" },
            message: { conversation: "Oi tudo bom, como vai você?" },
          },
        }),
      })
    );
    const extJson = (await extRes.json()) as { ignored?: boolean; reason?: string };
    expect(extJson.ignored).toBe(true);
    expect(dbTables.contacts).toHaveLength(0);

    // 3. C8: channel.sendMedia dispara fallback no máximo 1 vez (sem envio duplo!)
    dbTables.channel_connections.push({
      client_id: TENANT_A,
      instance_name: "chip-media-c8",
      provider: "evolution",
      status: "open",
    });
    const v2MediaSpy = vi
      .spyOn(evolutionV2, "sendMedia")
      .mockResolvedValue({ ok: false, error: "v2 failed" });
    const goMediaSpy = vi
      .spyOn(evolutionGo, "sendMedia")
      .mockResolvedValue({ ok: false, error: "go failed" });

    const mediaOut = await channel.sendMedia(
      "5511999998888@s.whatsapp.net",
      "Foto",
      { type: "image", base64: "AQID", mimetype: "image/jpeg", fileName: "foto.jpg" },
      "chip-media-c8"
    );
    expect(mediaOut.ok).toBe(false);
    expect(v2MediaSpy).toHaveBeenCalledTimes(1);
    expect(goMediaSpy).not.toHaveBeenCalled();
  });

  it("Motor Meta-Aware: MTI, Cohort, Rampa, Diluição 4:1, Shadowban/Canário, Anti-Cascata + Proxy Tainted 14d, Âncoras, WA 30d Cache, Watchdog 14d, 3-Strikes & Geo", async () => {
    const nowMs = Date.parse("2026-11-30T15:00:00Z");

    // 1. MTI penaliza câmara de eco vs rede diversificada + cohort virgin vs veteran
    const cfg = makeHealthyWarmupRow({ instance_name: "chip-mti" });
    const echoMti = computeMetaTrustIndex({
      chipState: makeHealthyMetaState("chip-mti", nowMs, {
        cohort: "virgin",
        uniquePeers7d: ["a", "b", "c", "d", "e"],
        externalOrAnchorPeers7d: [],
        savedAnchorPeers7d: [],
      }),
      config: cfg,
      nowMs,
    });
    const diverseMti = computeMetaTrustIndex({
      chipState: makeHealthyMetaState("chip-mti", nowMs, {
        cohort: "veteran",
        uniquePeers7d: ["a", "b", "c", "d", "e", "f", "g", "h"],
        externalOrAnchorPeers7d: ["x1", "x2", "x3", "x4"],
        savedAnchorPeers7d: ["x1", "x2"],
      }),
      config: cfg,
      nowMs,
    });
    expect(diverseMti.total).toBeGreaterThan(echoMti.total);
    expect(diverseMti.graphDiversity).toBeGreaterThan(echoMti.graphDiversity);

    // 2. Rampa controlada (5 -> 10 -> 18 -> 30 -> 50 -> 80) + anti-Degrau Mortal 1.35x
    const capEval = computeSafeColdCap({
      fsmState: "S5_OUTBOUND_RAMP",
      outboundRampStep: 3, // degrau base 28
      outboundRampStepSince: new Date(nowMs - 60 * 3_600_000).toISOString(),
      coldHistory3d: [10, 10], // 10 * 1.35 = 14 (< 28)
      coldSent7d: 25,
      coldReplies7d: 10,
      unansweredCold7d: 5,
      hostileOptOuts7d: 0,
      mti: 85,
      nowMs,
    });
    expect(capEval.safeDailyColdCap).toBe(14);

    dbTables.whatsapp_warmup_configs.push(cfg);
    await setChipCohort(TENANT_A, "chip-mti", "warm_existing", nowMs);
    await saveMetaChipState(
      TENANT_A,
      "chip-mti",
      makeHealthyMetaState("chip-mti", nowMs, {
        outboundRampStep: 0,
        coldHistory3d: [6, 8],
      })
    );
    const advRes = await advanceOutboundRampIfEligible(TENANT_A, "chip-mti", 85, nowMs);
    expect(advRes.evaluation.canAdvanceStep).toBe(true);
    expect(advRes.state.outboundRampStep).toBe(1);

    // 3. Diluição 4:1 exige pulso de manutenção após acúmulo de disparos frios
    const chipDilute = makeHealthyWarmupRow({ instance_name: "chip-dilute" });
    dbTables.whatsapp_warmup_configs.push(chipDilute);
    dbTables.channel_connections.push({ client_id: TENANT_A, instance_name: "chip-dilute", status: "open" });
    await saveMetaChipState(TENANT_A, "chip-dilute", makeHealthyMetaState("chip-dilute", nowMs));
    let lastMaintenanceDue = 0;
    for (let i = 0; i < 4; i++) {
      const stepMs = nowMs + i * 3_700_000;
      const slot = await reserveOutboundSlot({
        clientId: TENANT_A,
        instanceName: "chip-dilute",
        kind: "cold",
        remoteJid: `551190000010${i}@s.whatsapp.net`,
        nowMs: stepMs,
      });
      expect(slot.granted).toBe(true);
      slot.release();
      const out = await recordColdOutcome({
        clientId: TENANT_A,
        instanceName: "chip-dilute",
        remoteJid: `551190000010${i}@s.whatsapp.net`,
        answered: false,
        nowMs: stepMs,
      });
      lastMaintenanceDue = out.maintenanceDue;
    }
    expect(lastMaintenanceDue).toBe(1);
    expect(await consumeMaintenanceDue(TENANT_A, "chip-dilute", 1, nowMs + 3 * 3_700_000)).toBe(0);

    // 4. Shadowban & Sonda Canário bloqueia outbound ao falhar
    const chipShadow = makeHealthyWarmupRow({ instance_name: "chip-shadow" });
    dbTables.whatsapp_warmup_configs.push(chipShadow);
    dbTables.channel_connections.push({ client_id: TENANT_A, instance_name: "chip-shadow", status: "open" });
    await saveMetaChipState(TENANT_A, "chip-shadow", makeHealthyMetaState("chip-shadow", nowMs));
    for (let k = 0; k < 6; k++) {
      await recordMessageAck({
        clientId: TENANT_A,
        instanceName: "chip-shadow",
        messageId: `shadow-msg-${k}`,
        ackLevel: "sent",
        nowMs: nowMs - 20 * 60_000,
      });
    }
    const sbRisk = await evaluateShadowbanRisk(TENANT_A, "chip-shadow", nowMs);
    expect(sbRisk.singleTickRatio).toBeGreaterThan(0.5);
    await recordCanaryProbeResult(TENANT_A, "chip-shadow", false, nowMs);
    const shadowMetricsAfterCanary = await evaluateShadowbanRisk(TENANT_A, "chip-shadow", nowMs + 1000);
    expect(shadowMetricsAfterCanary.canaryLastOk).toBe(false);
    expect(shadowMetricsAfterCanary.suspectedShadowban).toBe(true);
    const shadowGate = await canDispatchOnInstance({
      clientId: TENANT_A,
      instanceName: "chip-shadow",
      kind: "cold",
      nowMs: nowMs + 2000,
    });
    expect(shadowGate.allowed).toBe(false);

    // 5. Anti-Cascata + Proxy Tainted 14d unificado entre governor e proxy-pool
    const chipBan = makeHealthyWarmupRow({ instance_name: "chip-cascade-ban" });
    const chipNeighbor = makeHealthyWarmupRow({ instance_name: "chip-neighbor" });
    dbTables.whatsapp_warmup_configs.push(chipBan, chipNeighbor);
    dbTables.channel_connections.push(
      { client_id: TENANT_A, instance_name: "chip-cascade-ban", status: "open" },
      { client_id: TENANT_A, instance_name: "chip-neighbor", status: "open" }
    );
    dbTables.proxy_pool.push({
      id: "px-taint-403",
      host: "198.51.100.77",
      port: 7070,
      protocol: "http",
      username: "u",
      password: "p",
      status: "assigned",
      assigned_instance: "chip-cascade-ban",
      assigned_client_id: TENANT_A,
      fail_count: 0,
    });
    for (let m = 0; m < 6; m++) {
      dbTables.whatsapp_warmup_logs.push({
        client_id: TENANT_A,
        sender_instance: "chip-cascade-ban",
        receiver_instance: "chip-neighbor",
        action_type: "text",
        created_at: new Date(nowMs - 3_600_000).toISOString(),
      });
    }
    const cascadeOut = await triggerCascadeGraphQuarantine({
      clientId: TENANT_A,
      bannedInstanceName: "chip-cascade-ban",
      reason: "403 ban",
      nowMs,
    });
    expect(cascadeOut.throttledNeighbors).toContain("chip-neighbor");
    expect(cascadeOut.taintedProxyRecorded).toBe(true);
    expect(dbTables.proxy_pool[0].status).toBe("blacklisted");
    expect(dbTables.proxy_pool[0].blacklist_reason).toBe("banned");
    expect((await governorListTaintedProxies(TENANT_A, nowMs)).length).toBeGreaterThanOrEqual(1);
    expect((await poolListTaintedProxies(TENANT_A, nowMs)).length).toBeGreaterThanOrEqual(1);

    // Reimportar mesmo IP tainted dentro de 14 dias é bloqueado pelo proxy-pool!
    const reimportTainted = await importProxyPoolBatch({
      rawText: "198.51.100.77:7070:u:p",
      applyToInstances: false,
      clientId: TENANT_A,
    });
    expect(reimportTainted.addedCount).toBe(0);
    expect(reimportTainted.keptBlacklistedCount).toBeGreaterThanOrEqual(1);

    // 6. Âncoras: prioriza savedInPhonebook e evita repetição consecutiva
    const ancUnsaved = await upsertAnchorContact(TENANT_A, {
      name: "Vendedor Extra",
      phone: "5511977770001",
      savedInPhonebook: false,
      active: true,
    });
    const ancSaved = await upsertAnchorContact(TENANT_A, {
      name: "Dono Agenda",
      phone: "5511977770002",
      savedInPhonebook: true,
      active: true,
    });
    const firstPick = await pickAnchorForChip(TENANT_A, "chip-s5-ok", nowMs);
    expect(firstPick?.id).toBe(ancSaved.id);
    await recordAnchorInteraction(TENANT_A, ancSaved.id, "chip-s5-ok", nowMs);
    expect((await listAnchorContacts(TENANT_A)).find((a) => a.id === ancSaved.id)?.interactions7d).toBe(1);
    expect(await deleteAnchorContact(TENANT_A, ancUnsaved.id)).toBe(true);

    // 7. Cache onWhatsApp 30d
    await setCachedWaValidation(TENANT_A, "5511988887777", true, "5511988887777@s.whatsapp.net", nowMs);
    const cacheHit = await getCachedWaValidation(TENANT_A, "5511988887777", nowMs + 10 * 86_400_000);
    expect(cacheHit.hit).toBe(true);
    expect(cacheHit.exists).toBe(true);
    const cacheExpired = await getCachedWaValidation(TENANT_A, "5511988887777", nowMs + 31 * 86_400_000);
    expect(cacheExpired.hit).toBe(false);

    // 8. Watchdog check-in celular 14d
    expect(getPhoneCheckinStatus(new Date(nowMs - 11 * 86_400_000).toISOString(), nowMs).level).toBe("warning");
    expect(getPhoneCheckinStatus(new Date(nowMs - 15 * 86_400_000).toISOString(), nowMs).level).toBe("critical");
    const afterCheckin = await confirmPhoneCheckin(TENANT_A, "chip-mti", nowMs);
    expect(getPhoneCheckinStatus(afterCheckin.lastPhoneCheckinAt, nowMs).level).toBe("ok");

    // 9. Proxy 3 strikes no preflight & Geo Preflight (US rejeitado, BR OK)
    await saveProxyPoolSettings({ strikeThreshold: 3, verifyBeforeAssign: true, allowVpsFallback: false });
    dbTables.proxy_pool.push({
      id: "px-flaky-br",
      host: "177.10.20.30",
      port: 8080,
      protocol: "http",
      username: "u",
      password: "p",
      status: "available",
      country_code: "BR",
      fail_count: 0,
    });
    const instStrike = "chip-strike-test";
    dbTables.channel_connections.push({
      client_id: TENANT_A,
      instance_name: instStrike,
      provider: "evolution",
      status: "open",
      provider_config: { auto_proxy: true },
    });
    const failProbe = async () => ({ ok: false, error: "ETIMEDOUT" });
    await ensureProxyForInstance({ instanceName: instStrike, clientId: TENANT_A, reason: "connect", probeFn: failProbe, forceProbeInTests: true });
    expect(dbTables.proxy_pool.find((p) => p.id === "px-flaky-br")?.fail_count).toBe(1);
    expect(dbTables.proxy_pool.find((p) => p.id === "px-flaky-br")?.status).toBe("available");
    await ensureProxyForInstance({ instanceName: instStrike, clientId: TENANT_A, reason: "connect", probeFn: failProbe, forceProbeInTests: true });
    await ensureProxyForInstance({ instanceName: instStrike, clientId: TENANT_A, reason: "connect", probeFn: failProbe, forceProbeInTests: true });
    expect(dbTables.proxy_pool.find((p) => p.id === "px-flaky-br")?.status).toBe("blacklisted");

    // Geo preflight rejeita proxy estrangeiro US antes de aplicar
    dbTables.proxy_pool.push({
      id: "px-us",
      host: "45.55.66.77",
      port: 8080,
      protocol: "http",
      username: "u",
      password: "p",
      status: "available",
      country_code: "UNVERIFIED",
      fail_count: 0,
    });
    const usRes = await ensureProxyForInstance({
      instanceName: instStrike,
      clientId: TENANT_A,
      reason: "connect",
      probeFn: async () => ({ ok: true }),
      geoProbeFn: async () => ({ countryCode: "US", country: "United States", hosting: true, isp: "DO", checkedAt: nowMs }),
      forceProbeInTests: true,
      forceGeoInTests: true,
    });
    expect(usRes.ok).toBe(false);
    expect(dbTables.proxy_pool.find((p) => p.id === "px-us")?.status).toBe("blacklisted");

    // Previene unused-variable warning no estado FSM
    const fsmPreview = evaluateMetaFsmState({
      state: makeHealthyMetaState("chip-mti", nowMs),
      config: cfg,
      isConnected: true,
      nowMs,
    });
    expect(fsmPreview.recommendedState).toBeTruthy();
  });

  it("Isolamento Multi-Tenant estrito: /api/warmup/anchors, /api/warmup e meta_warmup_state:<clientId> isolam Tenant A de Tenant B", async () => {
    dbTables.whatsapp_warmup_configs.push(
      makeHealthyWarmupRow({ client_id: TENANT_A, instance_name: "chip-a1", phone_number: "5511999990001" }),
      makeHealthyWarmupRow({ client_id: TENANT_B, instance_name: "chip-b1", phone_number: "5511999990002" })
    );
    dbTables.channel_connections.push(
      { client_id: TENANT_A, instance_name: "chip-a1", status: "open" },
      { client_id: TENANT_B, instance_name: "chip-b1", status: "open" }
    );

    // Tenant A cria âncora
    authState.clientId = TENANT_A;
    const postAncA = await anchorsPost(
      new NextRequest("http://localhost/api/warmup/anchors", {
        method: "POST",
        body: JSON.stringify({ name: "Âncora A", phone: "11998887766", savedInPhonebook: true }),
      })
    );
    expect(postAncA.status).toBe(200);
    const ancBodyA = (await postAncA.json()) as { anchor: { id: string } };

    // Tenant B não enxerga âncora nem chip de A e não pode apagar âncora nem alterar chip de A
    authState.clientId = TENANT_B;
    const getAncB = await anchorsGet(new NextRequest("http://localhost/api/warmup/anchors"));
    expect(getAncB.status).toBe(200);
    expect(((await getAncB.json()) as { anchors: unknown[] }).anchors).toHaveLength(0);

    const delAncB = await anchorsDelete(
      new NextRequest(`http://localhost/api/warmup/anchors?id=${encodeURIComponent(ancBodyA.anchor.id)}`, {
        method: "DELETE",
      })
    );
    expect(delAncB.status).toBe(404);

    const getWarmupB = await warmupGet(new NextRequest("http://localhost/api/warmup"));
    const warmupBJson = (await getWarmupB.json()) as {
      success: boolean;
      data: { instances: Array<{ instance_name: string }> };
    };
    expect(warmupBJson.data.instances.map((i) => i.instance_name)).toEqual(["chip-b1"]);

    const crossMutateB = await warmupPost(
      new NextRequest("http://localhost/api/warmup", {
        method: "POST",
        body: JSON.stringify({ action: "set_cohort", instance_name: "chip-a1", cohort: "veteran" }),
      })
    );
    expect(crossMutateB.status).toBe(403);
  });

  it("Ogg Opus (durationMs > 0 + CRC), Sticker 512x512 (<100KB) e vCard humano (nunca expõe instance_name técnico)", async () => {
    // 1. vCard humano
    dbTables.channel_connections.push(
      { client_id: TENANT_A, instance_name: "00000_DD_11", provider_config: {} },
      { client_id: TENANT_A, instance_name: "chip_02", provider_config: { profile_name: "Mariana Oliveira" } }
    );
    expect(await resolveHumanProfileName(TENANT_A, "00000_DD_11")).toBe("Atendimento Comercial");
    expect(await resolveHumanProfileName(TENANT_A, "chip_02")).toBe("Mariana Oliveira");

    // 2. Sticker WebP 512x512
    const sticker = createDynamicWarmupSticker("meta-v4-test");
    expect(sticker.width).toBe(512);
    expect(sticker.height).toBe(512);
    expect(sticker.mimetype).toBe("image/webp");
    const stickerBytes = Buffer.from(sticker.base64, "base64");
    expect(stickerBytes.subarray(0, 4).toString("ascii")).toBe("RIFF");
    expect(stickerBytes.subarray(8, 12).toString("ascii")).toBe("WEBP");
    expect(stickerBytes.byteLength).toBeLessThan(100 * 1024);

    // 3. Ogg Opus durationMs & CRC
    const sampleBuf = readFileSync(resolve("public/warmup_voice_sample.ogg"));
    const shortBuf = varyOggOpusDuration(sampleBuf, { mode: "short", seed: "v4-short" });
    const normBuf = varyOggOpusDuration(sampleBuf, { mode: "normal", seed: "v4-norm" });
    const shortMs = measureOggOpusDurationMs(shortBuf);
    const normMs = measureOggOpusDurationMs(normBuf);
    expect(shortMs).toBeGreaterThan(0);
    expect(normMs).toBeGreaterThanOrEqual(shortMs);
    expect(verifyOggPageCrc(normBuf, 0)).toBe(true);
  });

  it("PGlite Migration 036_meta_aware_warmup.sql é idempotente e RPC increment_warmup_daily_counters isola por client_id", async () => {
    const db = new PGlite();
    try {
      const sql036 = readFileSync(resolve("migrations/036_meta_aware_warmup.sql"), "utf8");

      // Schema base mínimo antes de aplicar a 036
      await db.exec(`
        CREATE TABLE public.whatsapp_warmup_configs (
          id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
          client_id uuid NOT NULL,
          instance_name text NOT NULL,
          sent_today int NOT NULL DEFAULT 0,
          received_today int NOT NULL DEFAULT 0,
          health_score int NOT NULL DEFAULT 100,
          last_activity_at timestamptz,
          updated_at timestamptz DEFAULT now()
        );
      `);

      // Aplica 2x para provar idempotência real em Postgres 17
      await db.exec(sql036);
      await db.exec(sql036);

      // Valida CHECK constraints da migration 036
      await expect(
        db.query(
          `INSERT INTO public.whatsapp_warmup_configs (client_id, instance_name, meta_fsm_state)
           VALUES ($1, 'bad-fsm', 'INVALID_STATE')`,
          [TENANT_A]
        )
      ).rejects.toThrow();

      // Dois tenants com o MESMO instance_name ("chip-shared") para testar isolamento multi-tenant na RPC!
      // Datas calculadas dinamicamente em relação ao relógio atual (BRT UTC-3) para zero flakiness na virada de dia.
      const brtNowMs = Date.now() - 3 * 3600_000;
      const todayBrt = new Date(brtNowMs).toISOString().slice(0, 10);
      const tomorrowBrt = new Date(brtNowMs + 24 * 3600_000).toISOString().slice(0, 10);
      const sameDayIso = `${todayBrt}T14:00:00Z`;

      await db.query(
        `INSERT INTO public.whatsapp_warmup_configs (client_id, instance_name, sent_today, received_today, health_score, last_activity_at)
         VALUES
           ($1, 'chip-shared', 4, 2, 90, $3::timestamptz),
           ($2, 'chip-shared', 7, 3, 85, $3::timestamptz)`,
        [TENANT_A, TENANT_B, sameDayIso]
      );

      const rpcRes = await db.query<{
        instance_name: string;
        sent_today: number;
        received_today: number;
        health_score: number;
      }>(
        `SELECT instance_name, sent_today, received_today, health_score
         FROM public.increment_warmup_daily_counters('chip-shared', 1, 0, $2, $1)`,
        [TENANT_A, todayBrt]
      );
      expect(rpcRes.rows).toHaveLength(1);
      expect(rpcRes.rows[0]).toEqual({
        instance_name: "chip-shared",
        sent_today: 5,
        received_today: 2,
        health_score: 91,
      });

      // Tenant B deve estar 100% intocado!
      const tenantBRow = await db.query<{ sent_today: number; received_today: number; health_score: number }>(
        `SELECT sent_today, received_today, health_score
         FROM public.whatsapp_warmup_configs
         WHERE client_id = $1 AND instance_name = 'chip-shared'`,
        [TENANT_B]
      );
      expect(tenantBRow.rows[0]).toEqual({ sent_today: 7, received_today: 3, health_score: 85 });

      // Virada de dia BRT na RPC zera corretamente só o Tenant A
      const nextDayRpc = await db.query<{ sent_today: number; received_today: number }>(
        `SELECT sent_today, received_today
         FROM public.increment_warmup_daily_counters('chip-shared', 2, 1, $2, $1)`,
        [TENANT_A, tomorrowBrt]
      );
      expect(nextDayRpc.rows[0]).toEqual({ sent_today: 2, received_today: 1 });

      // Valida tabelas whatsapp_anchor_contacts e phone_wa_validation_cache criadas pela 036
      await db.query(
        `INSERT INTO public.whatsapp_anchor_contacts (id, client_id, name, phone, saved_in_phonebook)
         VALUES ('anc-pg-1', $1, 'Âncora SQL', '5511999990001', true)`,
        [TENANT_A]
      );
      await db.query(
        `INSERT INTO public.phone_wa_validation_cache (client_id, canonical_phone, exists_on_wa, resolved_jid)
         VALUES ($1, '5511999990001', true, '5511999990001@s.whatsapp.net')`,
        [TENANT_A]
      );
    } finally {
      await db.close();
    }
  }, 60_000);
});
