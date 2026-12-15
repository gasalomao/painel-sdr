/**
 * ChipReputationGovernor — Governador Unificado de Reputação, Orçamento, Shadowban,
 * Isolamento Anti-Cascata, Pool de Âncoras e Cache de Validação `onWhatsApp`.
 *
 * Unifica todas as superfícies de disparo (warmup, campanhas, follow-ups, prévias,
 * agendamentos e IA) sob um único ledger multi-tenant com:
 * - Travas duras invioláveis (D4/D3/D2/MMZap/<S5 em cold mesmo com bypassColdShield)
 * - Single Outbound Mutex + Token Bucket Horário + Orçamento Composto Diário
 * - Diluição Dinâmica 4:1 (a cada 4 frios sem resposta, agenda 1 manutenção multi-turno)
 * - Detector de Shadowban (ACK delta 1 tique vs 2 tiques em janela de 2h)
 * - Isolamento de Grafo Anti-Cascata (D4 + vizinhos >20%/72h em D1 36h + proxy tainted 14d + pausa campanhas)
 * - Pool de Contatos Âncora Reais (`whatsapp_anchor_contacts` + fallback `app_settings`)
 * - Cache de `onWhatsApp` TTL 30d (`phone_wa_validation_cache` + fallback `app_settings` LRU 5000)
 */

import crypto from "crypto";
import net from "node:net";
import tls from "node:tls";
import { supabaseAdmin } from "@/lib/supabase_admin";
import { canonicalBrazilPhoneKey } from "./warmup-phone-memory";
import {
  computeMetaTrustIndex,
  computeSafeColdCap,
  enterDefenseState,
  getMetaStagePolicy,
  loadMetaChipState,
  markChipBannedPermanently,
  saveMetaChipState,
  type MetaChipState,
} from "./meta-trust-engine";
import type {
  AnchorContact,
  GovernorBudgetSnapshot,
  MetaFsmState,
  ShadowbanMetrics,
  WarmupConfig,
} from "./warmup-types";

export type GovernorDispatchKind =
  | "cold"
  | "followup"
  | "inbound_reply"
  | "anchor_reply"
  | "warmup_1x1"
  | "warmup_group"
  | "warmup_status"
  | "preview"
  | "appointment"
  | "ai_reply";

export type MessageAckLevel = "sent" | "server_ack" | "delivery_ack" | "read" | "error";

export interface CanDispatchParams {
  clientId: string;
  instanceName: string;
  kind: GovernorDispatchKind;
  bypassColdShield?: boolean;
  nowMs?: number;
}

export interface CanDispatchDecision {
  allowed: boolean;
  reason: string | null;
  fsmState: MetaFsmState;
  mti: number;
  safeDailyColdCapacity: number;
  hardBlocked: boolean;
  governorBypassed?: boolean;
  budget: GovernorBudgetSnapshot;
}

export interface ReserveSlotParams {
  clientId: string;
  instanceName: string;
  kind: GovernorDispatchKind;
  remoteJid?: string | null;
  bypassColdShield?: boolean;
  nowMs?: number;
}

export interface ReserveSlotResult {
  granted: boolean;
  reason: string | null;
  retryAfterMs: number;
  slotId: string | null;
  release: () => void;
  budget: GovernorBudgetSnapshot;
}

export interface TaintedProxyRecord {
  key: string;
  proxyId: string | null;
  proxyHost: string | null;
  bannedInstanceName: string;
  reason: string;
  taintedAt: string;
  taintedUntil: string;
}

export interface CachedWaValidationResult {
  hit: boolean;
  exists: boolean;
  jid: string | null;
  cachedAt: string | null;
}

export interface CascadeQuarantineResult {
  retiredInstance: string;
  throttledNeighbors: string[];
  taintedProxyRecorded: boolean;
  pausedCampaigns: number;
}

interface ChipLedgerRecord {
  dayKey: string;
  coldUsed: number;
  followupUsed: number;
  maintenanceUsed: number;
  maintenanceDue: number;
  unansweredColdStreak: number;
  hourlyTimestamps: number[];
  lastDispatchAtMs: number;
  updatedAt: string;
}

interface TrackedAckEntry {
  messageId: string;
  remoteJid: string | null;
  sentAtMs: number;
  deliveredAtMs: number | null;
  errored: boolean;
}

interface ShadowbanChipStore {
  entries: TrackedAckEntry[];
  canaryLastRunAt: string | null;
  canaryLastOk: boolean | null;
  lastAckAtMs: number | null;
}

interface WaValidationCacheEntry {
  phone: string;
  exists: boolean;
  jid: string | null;
  cachedAtMs: number;
}

const GOVERNOR_LEDGER_PREFIX = "governor_ledger:";
const GOVERNOR_REDIS_MUTEX_PREFIX = "governor_mutex:";
const GOVERNOR_REDIS_LEDGER_PREFIX = "governor_ledger_v1:";
const GOVERNOR_REDIS_LEDGER_TTL_MS = 48 * 60 * 60 * 1000;
const GOVERNOR_REDIS_TIMEOUT_MS = 2_000;
const GOVERNOR_SHADOWBAN_PREFIX = "governor_shadowban:";
const TAINTED_PROXIES_PREFIX = "tainted_proxies:";
const ANCHOR_POOL_PREFIX = "warmup_anchors:";
const WA_VALIDATION_CACHE_PREFIX = "wa_validation_cache:";

export type GovernorRedisExecutor = (
  args: string[],
  timeoutMs?: number,
) => Promise<string | number | null>;

let _customGovernorRedisExecutor: GovernorRedisExecutor | null = null;

export function setGovernorRedisExecutorForTests(executor: GovernorRedisExecutor | null): void {
  _customGovernorRedisExecutor = executor;
}

function encodeGovernorRespCommand(args: string[]): Buffer {
  const parts: string[] = [`*${args.length}\r\n`];
  for (const arg of args) {
    const str = String(arg);
    parts.push(`$${Buffer.byteLength(str, "utf8")}\r\n${str}\r\n`);
  }
  return Buffer.from(parts.join(""), "utf8");
}

function parseGovernorRespReply(raw: string): {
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

async function runGovernorNativeRedisCommand(
  redisUrl: string,
  args: string[],
  timeoutMs = GOVERNOR_REDIS_TIMEOUT_MS,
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
      socket.write(encodeGovernorRespCommand(cmd));
    };

    socket.once("error", (err) => finish(err));
    socket.once(useTls ? "secureConnect" : "connect", () => {
      sendNext();
    });

    socket.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      const reply = parseGovernorRespReply(buffer);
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

async function execGovernorRedis(
  args: string[],
): Promise<{ available: boolean; value?: string | number | null }> {
  if (_customGovernorRedisExecutor) {
    try {
      const value = await _customGovernorRedisExecutor(args, GOVERNOR_REDIS_TIMEOUT_MS);
      return { available: true, value };
    } catch {
      return { available: false };
    }
  }

  const redisUrl = String(process.env.REDIS_URL || "").trim();
  if (!redisUrl) return { available: false };

  try {
    const value = await runGovernorNativeRedisCommand(redisUrl, args, GOVERNOR_REDIS_TIMEOUT_MS);
    return { available: true, value };
  } catch {
    return { available: false };
  }
}

const GOVERNOR_REDIS_RELEASE_LUA =
  'if redis.call("get", KEYS[1]) == ARGV[1] then return redis.call("del", KEYS[1]) else return 0 end';

const MUTEX_TTL_MS = 90_000;
const SHADOWBAN_WINDOW_MS = 2 * 60 * 60 * 1000;
const SHADOWBAN_MIN_SAMPLES = 6;
const SHADOWBAN_SINGLE_TICK_THRESHOLD = 0.15;
const TAINTED_PROXY_TTL_MS = 14 * 24 * 60 * 60 * 1000;
const WA_CACHE_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const WA_CACHE_LRU_LIMIT = 5000;
const ANCHOR_MAX_WEEKLY_INTERACTIONS = 2;
const ANCHOR_MIN_SPACING_MS = 48 * 60 * 60 * 1000;
const CASCADE_WINDOW_MS = 72 * 60 * 60 * 1000;
const CASCADE_NEIGHBOR_SHARE_THRESHOLD = 0.2;
const CASCADE_NEIGHBOR_THROTTLE_HOURS = 36;

// Estado volátil em RAM espelhado de/para app_settings
const _activeMutexByInstance = new Map<string, { slotId: string; acquiredAtMs: number; expiresAtMs: number }>();
const _ledgerCacheByTenant = new Map<string, Record<string, ChipLedgerRecord>>();
const _shadowbanCacheByTenant = new Map<string, Record<string, ShadowbanChipStore>>();
const _lastAnchorByChip = new Map<string, string>();
const _waCacheByTenant = new Map<string, Record<string, WaValidationCacheEntry>>();

export function resetGovernorForTests(): void {
  _activeMutexByInstance.clear();
  _ledgerCacheByTenant.clear();
  _shadowbanCacheByTenant.clear();
  _lastAnchorByChip.clear();
  _waCacheByTenant.clear();
}

function getBrazilDayKeyLocal(ms: number = Date.now()): string {
  try {
    return new Intl.DateTimeFormat("en-CA", {
      timeZone: "America/Sao_Paulo",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(new Date(ms));
  } catch {
    return new Date(ms).toISOString().slice(0, 10);
  }
}

function getBrazilHourLocal(ms: number = Date.now()): number {
  try {
    const parsed = parseInt(
      new Intl.DateTimeFormat("en-US", {
        timeZone: "America/Sao_Paulo",
        hour: "numeric",
        hour12: false,
      }).format(new Date(ms)),
      10
    );
    return Number.isNaN(parsed) ? new Date(ms).getHours() : parsed;
  } catch {
    return new Date(ms).getHours();
  }
}

function isMissingTableOrColError(error: unknown): boolean {
  const code = String((error as { code?: string } | null)?.code || "");
  if (["42P01", "PGRST205", "42703", "PGRST204"].includes(code)) return true;
  const msg = String((error as { message?: string } | null)?.message || "").toLowerCase();
  return (
    msg.includes("does not exist") ||
    msg.includes("could not find the table") ||
    msg.includes("could not find")
  );
}

function createEmptyLedger(dayKey: string, nowIso: string): ChipLedgerRecord {
  return {
    dayKey,
    coldUsed: 0,
    followupUsed: 0,
    maintenanceUsed: 0,
    maintenanceDue: 0,
    unansweredColdStreak: 0,
    hourlyTimestamps: [],
    lastDispatchAtMs: 0,
    updatedAt: nowIso,
  };
}

async function readTenantLedgerMap(clientId: string): Promise<Record<string, ChipLedgerRecord>> {
  const mem = _ledgerCacheByTenant.get(clientId);
  if (mem) return mem;
  try {
    const { data } = await supabaseAdmin
      .from("app_settings")
      .select("value")
      .eq("key", `${GOVERNOR_LEDGER_PREFIX}${clientId}`)
      .maybeSingle();
    const parsed = data?.value ? (JSON.parse(String(data.value)) as Record<string, ChipLedgerRecord>) : {};
    const safe = parsed && typeof parsed === "object" ? parsed : {};
    _ledgerCacheByTenant.set(clientId, safe);
    return safe;
  } catch {
    const empty: Record<string, ChipLedgerRecord> = {};
    _ledgerCacheByTenant.set(clientId, empty);
    return empty;
  }
}

async function saveTenantLedgerMap(
  clientId: string,
  map: Record<string, ChipLedgerRecord>
): Promise<void> {
  _ledgerCacheByTenant.set(clientId, map);
  try {
    await supabaseAdmin
      .from("app_settings")
      .upsert(
        {
          key: `${GOVERNOR_LEDGER_PREFIX}${clientId}`,
          value: JSON.stringify(map),
          updated_at: new Date().toISOString(),
        },
        { onConflict: "key" }
      );
  } catch {
    /* best-effort */
  }
}

async function readRedisChipLedger(
  clientId: string,
  instanceName: string,
): Promise<{ available: boolean; record: ChipLedgerRecord | null }> {
  const res = await execGovernorRedis(["GET", `${GOVERNOR_REDIS_LEDGER_PREFIX}${clientId}:${instanceName}`]);
  if (!res.available) return { available: false, record: null };
  if (typeof res.value !== "string" || !res.value.trim()) {
    return { available: true, record: null };
  }
  try {
    const parsed = JSON.parse(res.value) as ChipLedgerRecord;
    return { available: true, record: parsed && typeof parsed === "object" ? parsed : null };
  } catch {
    return { available: true, record: null };
  }
}

async function writeRedisChipLedger(
  clientId: string,
  instanceName: string,
  record: ChipLedgerRecord,
): Promise<void> {
  await execGovernorRedis([
    "SET",
    `${GOVERNOR_REDIS_LEDGER_PREFIX}${clientId}:${instanceName}`,
    JSON.stringify(record),
    "PX",
    String(GOVERNOR_REDIS_LEDGER_TTL_MS),
  ]);
}

async function getChipLedger(
  clientId: string,
  instanceName: string,
  nowMs: number
): Promise<{ map: Record<string, ChipLedgerRecord>; record: ChipLedgerRecord }> {
  const map = await readTenantLedgerMap(clientId);
  const redisLedger = await readRedisChipLedger(clientId, instanceName);
  const today = getBrazilDayKeyLocal(nowMs);
  const nowIso = new Date(nowMs).toISOString();
  let rec = redisLedger.available && redisLedger.record ? redisLedger.record : map[instanceName];
  if (rec) {
    map[instanceName] = rec;
  }
  if (!rec) {
    rec = createEmptyLedger(today, nowIso);
    map[instanceName] = rec;
  } else if (rec.dayKey !== today) {
    // Virada de dia: zera usados diários, preserva maintenanceDue residual (máx 3) e streak recente
    rec = {
      ...rec,
      dayKey: today,
      coldUsed: 0,
      followupUsed: 0,
      maintenanceUsed: 0,
      maintenanceDue: Math.min(3, rec.maintenanceDue || 0),
      hourlyTimestamps: (rec.hourlyTimestamps || []).filter((ts) => nowMs - ts < 3_600_000),
      updatedAt: nowIso,
    };
    map[instanceName] = rec;
  } else {
    rec.hourlyTimestamps = (rec.hourlyTimestamps || []).filter((ts) => nowMs - ts < 3_600_000);
  }
  return { map, record: rec };
}

async function readWarmupConfigRow(
  clientId: string,
  instanceName: string
): Promise<Partial<WarmupConfig> | null> {
  try {
    const { data } = await supabaseAdmin
      .from("whatsapp_warmup_configs")
      .select("*")
      .eq("client_id", clientId)
      .eq("instance_name", instanceName)
      .maybeSingle();
    return (data as Partial<WarmupConfig> | null) || null;
  } catch {
    return null;
  }
}

function buildBudgetSnapshot(params: {
  metaState: MetaChipState;
  cfg: Partial<WarmupConfig> | null;
  ledger: ChipLedgerRecord;
  mti: number;
  nowMs: number;
}): GovernorBudgetSnapshot {
  const { metaState, cfg, ledger, mti, nowMs } = params;
  const policy = getMetaStagePolicy(metaState.fsmState);
  const coldEval = computeSafeColdCap({
    fsmState: metaState.fsmState,
    outboundRampStep: metaState.outboundRampStep,
    outboundRampStepSince: metaState.outboundRampStepSince,
    coldHistory3d: metaState.coldHistory3d,
    coldSent7d: metaState.coldSent7d,
    coldReplies7d: metaState.coldReplies7d,
    unansweredCold7d: metaState.unansweredCold7d,
    hostileOptOuts7d: metaState.hostileOptOuts7d,
    mti,
    nowMs,
  });

  const safeDailyColdCapacity = coldEval.safeDailyColdCap;
  const coldCap = policy.allowColdOutreach ? safeDailyColdCapacity : 0;

  // Follow-up cap: proporcional ao estágio e freado quando unansweredColdRate está alto
  let followupCap = 0;
  if (policy.allowInboundCommercial) {
    const baseFollowup =
      metaState.fsmState === "S6_VETERAN_STEADY"
        ? 45
        : metaState.fsmState === "S5_OUTBOUND_RAMP"
          ? 30
          : metaState.fsmState === "S4_INBOUND_ACTIVE"
            ? 20
            : metaState.fsmState === "D1_THROTTLED"
              ? 8
              : 5;
    followupCap =
      coldEval.unansweredColdRate >= 0.55
        ? Math.max(3, Math.floor(baseFollowup * 0.5))
        : baseFollowup;
  }

  // Cap horário composto distribuído ao longo da janela comercial (ex.: 10h)
  const startH = cfg?.allowed_start_hour ?? 8;
  const endH = cfg?.allowed_end_hour ?? 21;
  const windowHours = Math.max(6, endH >= startH ? endH - startH : 24 - startH + endH);
  const totalDailyAllowance = Math.max(
    policy.dailyWarmupCap,
    coldCap + Math.ceil(followupCap * 0.5) + policy.dailyWarmupCap
  );
  const brHour = getBrazilHourLocal(nowMs);
  const lunchFactor = brHour === 12 || brHour === 13 ? 0.6 : 1;
  const baseHourlyCap = Math.max(
    1,
    Math.ceil((totalDailyAllowance / windowHours) * 1.4 * policy.hourlyCapMultiplier * lunchFactor)
  );
  const hourlyCap =
    policy.hourlyCapMultiplier <= 0
      ? 0
      : Math.min(12, Math.max(2, baseHourlyCap));

  const hourlyUsed = (ledger.hourlyTimestamps || []).filter((ts) => nowMs - ts < 3_600_000).length;

  return {
    coldUsed: ledger.coldUsed,
    coldCap,
    followupUsed: ledger.followupUsed,
    followupCap,
    maintenanceUsed: ledger.maintenanceUsed,
    maintenanceDue: ledger.maintenanceDue,
    unansweredColdStreak: ledger.unansweredColdStreak,
    hourlyUsed,
    hourlyCap,
    safeDailyColdCapacity,
  };
}

export async function getGovernorBudgetSnapshot(
  clientId: string,
  instanceName: string,
  nowMs: number = Date.now()
): Promise<GovernorBudgetSnapshot> {
  const [cfg, { record }] = await Promise.all([
    readWarmupConfigRow(clientId, instanceName),
    getChipLedger(clientId, instanceName, nowMs),
  ]);
  const metaState = await loadMetaChipState(clientId, instanceName, { config: cfg, nowMs });
  const mti = computeMetaTrustIndex({ config: cfg, chipState: metaState, nowMs }).total;
  return buildBudgetSnapshot({ metaState, cfg, ledger: record, mti, nowMs });
}

/**
 * Gate unificado de despacho por instância (usado por warmup, campanhas, follow-ups,
 * prévias, agendamentos e IA).
 *
 * Travas DURAS e INVIOLÁVEIS:
 * - `D4_RETIRED_BANNED`: bloqueio absoluto permanente
 * - `D3_QUARANTINED` ou `is_quarantined` ativo: bloqueio absoluto
 * - `mmzap_browser_status === "running"`: bloqueio absoluto (exclusão mútua estrita)
 * - `D2_REHAB` ou `career_mode === "rehab"`: permite APENAS `inbound_reply` e `anchor_reply`
 * - `kind === "cold"`: bloqueia `< S5_OUTBOUND_RAMP` (e `D1_THROTTLED`) MESMO se `bypassColdShield = true`!
 */
export async function canDispatchOnInstance(
  params: CanDispatchParams
): Promise<CanDispatchDecision> {
  const { clientId, instanceName, kind, bypassColdShield = false, nowMs = Date.now() } = params;

  const [cfg, { record }] = await Promise.all([
    readWarmupConfigRow(clientId, instanceName),
    getChipLedger(clientId, instanceName, nowMs),
  ]);

  const metaState = await loadMetaChipState(clientId, instanceName, {
    config: cfg,
    nowMs,
  });
  const shadowMetrics = await evaluateShadowbanRisk(clientId, instanceName, nowMs);
  const mtiBreakdown = computeMetaTrustIndex({
    config: cfg,
    chipState: metaState,
    singleTickRatio: shadowMetrics.singleTickRatio,
    avgAckMs: shadowMetrics.avgAckMs,
    suspectedShadowban: shadowMetrics.suspectedShadowban,
    nowMs,
  });

  const budget = buildBudgetSnapshot({
    metaState,
    cfg,
    ledger: record,
    mti: mtiBreakdown.total,
    nowMs,
  });

  const fsmState = metaState.permanentlyBanned ? "D4_RETIRED_BANNED" : metaState.fsmState;
  const deny = (reason: string, hardBlocked: boolean): CanDispatchDecision => ({
    allowed: false,
    reason,
    fsmState,
    mti: mtiBreakdown.total,
    safeDailyColdCapacity: hardBlocked ? 0 : budget.safeDailyColdCapacity,
    hardBlocked,
    budget,
  });

  // 1. Trava dura inviolável: D4 Banido Permanente
  if (fsmState === "D4_RETIRED_BANNED" || metaState.permanentlyBanned || cfg?.permanently_banned) {
    return deny("Chip aposentado por banimento permanente (D4_RETIRED_BANNED).", true);
  }

  // 2. Trava dura inviolável: MMZap Browser rodando (evita colisão dupla sessão Evolution + Chromium)
  if (cfg?.mmzap_browser_status === "running") {
    return deny("Sessão MMZap Browser ativa no chip (exclusão mútua estrita).", true);
  }

  // Modo Livre manual por chip: libera estágio, quarentena/rehab e cotas, mantendo apenas D4 e exclusão mútua MMZap
  if (metaState.governorMode === "free") {
    return {
      allowed: true,
      reason: null,
      fsmState,
      mti: mtiBreakdown.total,
      safeDailyColdCapacity: Math.max(budget.safeDailyColdCapacity, 1000),
      hardBlocked: false,
      governorBypassed: true,
      budget: {
        ...budget,
        coldCap: Math.max(budget.coldCap, 1000),
        followupCap: Math.max(budget.followupCap, 1000),
        hourlyCap: 0,
        safeDailyColdCapacity: Math.max(budget.safeDailyColdCapacity, 1000),
      },
    };
  }

  // 3. Trava dura inviolável: D3 Quarentena Total ou is_quarantined ativo
  const quarantineActive = Boolean(
    cfg?.is_quarantined &&
      (!cfg.quarantine_until || new Date(cfg.quarantine_until).getTime() > nowMs)
  );
  if (fsmState === "D3_QUARANTINED" || quarantineActive) {
    return deny("Chip em quarentena total (D3_QUARANTINED).", true);
  }

  // 4. Trava dura inviolável: D2 Rehab só permite inbound_reply e anchor_reply
  const rehabActive =
    fsmState === "D2_REHAB" ||
    (cfg?.career_mode === "rehab" &&
      (!cfg.rehab_until || new Date(cfg.rehab_until).getTime() > nowMs));
  if (rehabActive) {
    if (kind !== "inbound_reply" && kind !== "anchor_reply") {
      return deny(
        "Chip em reabilitação controlada (D2_REHAB): somente respostas a inbound real e âncoras são permitidas.",
        true
      );
    }
    return {
      allowed: true,
      reason: null,
      fsmState,
      mti: mtiBreakdown.total,
      safeDailyColdCapacity: 0,
      hardBlocked: false,
      budget,
    };
  }

  // 5. Trava dura inviolável para disparo frio (`cold`): bloqueia < S5 mesmo se bypassColdShield = true!
  if (kind === "cold") {
    if (fsmState !== "S5_OUTBOUND_RAMP" && fsmState !== "S6_VETERAN_STEADY") {
      return deny(
        `Disparo frio bloqueado: estágio atual (${fsmState}) é inferior a S5_OUTBOUND_RAMP (trava inviolável). Para liberar este número agora, acesse Aquecer Chips e altere o Modo do Governador.`,
        true
      );
    }
    if (
      cfg?.cold_outreach_locked_until &&
      new Date(cfg.cold_outreach_locked_until).getTime() > nowMs
    ) {
      return deny("Trava fria pós-incidente ativa neste chip.", true);
    }
    if (budget.coldCap <= 0) {
      return deny("Capacidade segura diária de prospecção fria zerada pelo governador.", true);
    }
    if (!bypassColdShield && budget.coldUsed >= budget.coldCap) {
      return deny(
        `Orçamento diário de disparos frios atingido (${budget.coldUsed}/${budget.coldCap}).`,
        false
      );
    }
    return {
      allowed: true,
      reason: null,
      fsmState,
      mti: mtiBreakdown.total,
      safeDailyColdCapacity: budget.safeDailyColdCapacity,
      hardBlocked: false,
      budget,
    };
  }

  const policy = getMetaStagePolicy(fsmState);

  if (kind === "warmup_status") {
    if (!policy.allowStatusPost) {
      return deny(`Publicação de Status bloqueada no estágio ${fsmState} (exige >= S3_EXPANSION).`, false);
    }
    const cdIso = metaState.statusCooldownUntil || cfg?.status_cooldown_until || null;
    if (cdIso && new Date(cdIso).getTime() > nowMs) {
      return deny("Cooldown de Status ativo após tentativa/timeout recente.", false);
    }
  } else if (kind === "warmup_group") {
    if (!policy.allowGroupJoin && !policy.allowGroupSend) {
      return deny(`Ações em grupos bloqueadas no estágio ${fsmState}.`, false);
    }
  } else if (kind === "warmup_1x1") {
    if (!policy.allowWarmupOutbound) {
      return deny(`Warmup ativo 1x1 bloqueado no estágio ${fsmState}.`, false);
    }
  } else if (kind === "anchor_reply") {
    if (!policy.allowAnchorReply) {
      return deny(`Resposta a âncora bloqueada no estágio ${fsmState}.`, false);
    }
  } else if (kind === "followup" || kind === "preview" || kind === "appointment") {
    if (fsmState === "S0_PREFLIGHT" || fsmState === "S1_QR_QUARANTINE") {
      return deny(`Envio comercial (${kind}) bloqueado em ${fsmState}.`, true);
    }
    if (kind === "followup" && budget.followupCap > 0 && budget.followupUsed >= budget.followupCap) {
      return deny(
        `Orçamento diário de follow-up atingido (${budget.followupUsed}/${budget.followupCap}).`,
        false
      );
    }
  } else if (kind === "inbound_reply" || kind === "ai_reply") {
    if (fsmState === "S0_PREFLIGHT") {
      return deny("Chip ainda em S0_PREFLIGHT (pré-voo incompleto).", false);
    }
  }

  return {
    allowed: true,
    reason: null,
    fsmState,
    mti: mtiBreakdown.total,
    safeDailyColdCapacity: budget.safeDailyColdCapacity,
    hardBlocked: false,
    budget,
  };
}

/**
 * Reserva um slot de envio unificado com:
 * 1. Validação completa via `canDispatchOnInstance`
 * 2. Single Outbound Mutex por instância (impede sobreposição no mesmo instante)
 * 3. Token Bucket horário (evita rajadas na mesma hora)
 * 4. Contabilização no orçamento diário composto (`cold`, `followup`, `maintenance`)
 */
export async function reserveOutboundSlot(
  params: ReserveSlotParams
): Promise<ReserveSlotResult> {
  const { clientId, instanceName, kind, bypassColdShield = false, nowMs = Date.now() } = params;
  const noop = (): void => {};

  const decision = await canDispatchOnInstance({
    clientId,
    instanceName,
    kind,
    bypassColdShield,
    nowMs,
  });

  if (!decision.allowed) {
    return {
      granted: false,
      reason: decision.reason || "dispatch_blocked",
      retryAfterMs: decision.hardBlocked ? 60 * 60 * 1000 : 10 * 60 * 1000,
      slotId: null,
      release: noop,
      budget: decision.budget,
    };
  }

  // Single Outbound Mutex por instância
  const mutexKey = `${clientId}:${instanceName}`;
  const currentMutex = _activeMutexByInstance.get(mutexKey);
  if (currentMutex && currentMutex.expiresAtMs > nowMs) {
    return {
      granted: false,
      reason: "Instância já possui um envio em andamento (single outbound mutex ativo).",
      retryAfterMs: Math.max(3000, currentMutex.expiresAtMs - nowMs),
      slotId: null,
      release: noop,
      budget: decision.budget,
    };
  }

  // Token Bucket horário (não bloqueia inbound_reply / anchor_reply críticos)
  const exemptFromHourlyBucket = kind === "inbound_reply" || kind === "anchor_reply";
  if (
    !exemptFromHourlyBucket &&
    decision.budget.hourlyCap > 0 &&
    decision.budget.hourlyUsed >= decision.budget.hourlyCap
  ) {
    return {
      granted: false,
      reason: `Teto horário atingido (${decision.budget.hourlyUsed}/${decision.budget.hourlyCap} envios na última hora).`,
      retryAfterMs: 10 * 60 * 1000,
      slotId: null,
      release: noop,
      budget: decision.budget,
    };
  }

  const slotId = `slot_${nowMs.toString(36)}_${crypto.randomBytes(4).toString("hex")}`;
  const redisMutexKey = `${GOVERNOR_REDIS_MUTEX_PREFIX}${clientId}:${instanceName}`;
  const redisLockRes = await execGovernorRedis([
    "SET",
    redisMutexKey,
    slotId,
    "NX",
    "PX",
    String(MUTEX_TTL_MS),
  ]);
  const hasRedisMutex = redisLockRes.available && redisLockRes.value === "OK";
  if (redisLockRes.available && redisLockRes.value !== "OK") {
    return {
      granted: false,
      reason: "Instância já possui um envio em andamento (governor_mutex distribuído ativo).",
      retryAfterMs: 5000,
      slotId: null,
      release: noop,
      budget: decision.budget,
    };
  }

  _activeMutexByInstance.set(mutexKey, {
    slotId,
    acquiredAtMs: nowMs,
    expiresAtMs: nowMs + MUTEX_TTL_MS,
  });

  const releaseDistributedAndLocal = (): void => {
    const held = _activeMutexByInstance.get(mutexKey);
    if (held && held.slotId === slotId) {
      _activeMutexByInstance.delete(mutexKey);
    }
    if (hasRedisMutex) {
      void execGovernorRedis(["EVAL", GOVERNOR_REDIS_RELEASE_LUA, "1", redisMutexKey, slotId]);
    }
  };

  const { map, record } = await getChipLedger(clientId, instanceName, nowMs);
  const freshHourlyUsed = (record.hourlyTimestamps || []).filter((ts) => nowMs - ts < 3_600_000).length;

  // Revalida cotas após adquirir mutex distribuído (impede corrida entre web e autonomous-site-worker)
  if (
    !decision.governorBypassed &&
    kind === "cold" &&
    !bypassColdShield &&
    decision.budget.coldCap > 0 &&
    record.coldUsed >= decision.budget.coldCap
  ) {
    releaseDistributedAndLocal();
    return {
      granted: false,
      reason: `Orçamento diário de disparos frios atingido (${record.coldUsed}/${decision.budget.coldCap}).`,
      retryAfterMs: 10 * 60 * 1000,
      slotId: null,
      release: noop,
      budget: { ...decision.budget, coldUsed: record.coldUsed, hourlyUsed: freshHourlyUsed },
    };
  }
  if (
    !decision.governorBypassed &&
    kind === "followup" &&
    decision.budget.followupCap > 0 &&
    record.followupUsed >= decision.budget.followupCap
  ) {
    releaseDistributedAndLocal();
    return {
      granted: false,
      reason: `Orçamento diário de follow-up atingido (${record.followupUsed}/${decision.budget.followupCap}).`,
      retryAfterMs: 10 * 60 * 1000,
      slotId: null,
      release: noop,
      budget: { ...decision.budget, followupUsed: record.followupUsed, hourlyUsed: freshHourlyUsed },
    };
  }
  if (
    !decision.governorBypassed &&
    !exemptFromHourlyBucket &&
    decision.budget.hourlyCap > 0 &&
    freshHourlyUsed >= decision.budget.hourlyCap
  ) {
    releaseDistributedAndLocal();
    return {
      granted: false,
      reason: `Teto horário atingido (${freshHourlyUsed}/${decision.budget.hourlyCap} envios na última hora).`,
      retryAfterMs: 10 * 60 * 1000,
      slotId: null,
      release: noop,
      budget: { ...decision.budget, hourlyUsed: freshHourlyUsed },
    };
  }

  record.hourlyTimestamps.push(nowMs);
  record.lastDispatchAtMs = nowMs;
  record.updatedAt = new Date(nowMs).toISOString();

  if (kind === "cold") {
    record.coldUsed += 1;
  } else if (kind === "followup") {
    record.followupUsed += 1;
  } else if (kind === "warmup_1x1" || kind === "anchor_reply") {
    record.maintenanceUsed += 1;
    if (record.maintenanceDue > 0) {
      record.maintenanceDue = Math.max(0, record.maintenanceDue - 1);
    }
  }

  await Promise.all([
    writeRedisChipLedger(clientId, instanceName, record),
    saveTenantLedgerMap(clientId, map),
  ]);

  const updatedBudget: GovernorBudgetSnapshot = {
    ...decision.budget,
    coldUsed: record.coldUsed,
    followupUsed: record.followupUsed,
    maintenanceUsed: record.maintenanceUsed,
    maintenanceDue: record.maintenanceDue,
    hourlyUsed: record.hourlyTimestamps.length,
  };

  let released = false;
  const release = (): void => {
    if (released) return;
    released = true;
    releaseDistributedAndLocal();
  };

  return {
    granted: true,
    reason: null,
    retryAfterMs: 0,
    slotId,
    release,
    budget: updatedBudget,
  };
}

// ============================================================================
// DILUIÇÃO DINÂMICA (4:1) & DETECÇÃO DE HOSTILIDADE / OPT-OUT
// ============================================================================

const HOSTILE_OPT_OUT_PATTERNS: ReadonlyArray<RegExp> = [
  /\bpare\b/i,
  /\bparar?\s+de\s+(mandar|enviar|chamar|incomodar)\b/i,
  /\bn[aã]o\s+(manda|mande|envia|envie|quero\s+receber|me\s+chame)\s*(mais)?\b/i,
  /\bspam\b/i,
  /\bbloquea(r|do|da|ndo)?\b/i,
  /\bdenuncia(r|do|da|ndo)?\b/i,
  /\btir[ae]\s+(meu\s+)?n[uú]mero\b/i,
  /\bremov(a|er)\s+(da\s+lista|meu\s+n[uú]mero)\b/i,
  /\bsair\s+da\s+lista\b/i,
  /\b(golpe|fraude|procon|lgpd)\b/i,
];

/**
 * Helper puro testável para detectar sinais de hostilidade, pedido de bloqueio
 * ou ameaça de denúncia em respostas recebidas no webhook.
 */
export function isHostileOptOutText(text: string): boolean {
  const clean = String(text || "").trim();
  if (!clean) return false;
  return HOSTILE_OPT_OUT_PATTERNS.some((rx) => rx.test(clean));
}

/**
 * Contabiliza resultado de disparo frio:
 * - A cada 4 disparos frios sem resposta, incrementa `maintenanceDue` para o
 *   `warmup-worker` agendar 1 interação multi-turno com âncora/colmeia (Diluição 4:1).
 * - Se `hostileOptOut` (ou texto hostil), contabiliza `optOutRate` e freia em
 *   `D1_THROTTLED` por 12h caso ultrapasse 1,5%.
 */
export async function recordColdOutcome(params: {
  clientId: string;
  instanceName: string;
  answered: boolean;
  hostileOptOut?: boolean;
  messageText?: string;
  remoteJid?: string;
  nowMs?: number;
}): Promise<{
  maintenanceDue: number;
  unansweredColdStreak: number;
  optOutRate: number;
  throttled: boolean;
  budget: GovernorBudgetSnapshot;
}> {
  const { clientId, instanceName, answered, nowMs = Date.now() } = params;
  const isHostile = Boolean(params.hostileOptOut) || isHostileOptOutText(params.messageText || "");
  const nowIso = new Date(nowMs).toISOString();

  const { map, record } = await getChipLedger(clientId, instanceName, nowMs);
  const metaState = await loadMetaChipState(clientId, instanceName, { nowMs });

  const nextColdSent = metaState.coldSent7d + 1;
  let nextColdReplies = metaState.coldReplies7d;
  let nextUnanswered = metaState.unansweredCold7d;
  let nextHostile = metaState.hostileOptOuts7d;

  if (answered) {
    nextColdReplies += 1;
    record.unansweredColdStreak = 0;
  } else {
    nextUnanswered += 1;
    record.unansweredColdStreak += 1;
    if (record.unansweredColdStreak % 4 === 0) {
      record.maintenanceDue += 1;
    }
  }

  if (isHostile) {
    nextHostile += 1;
  }

  record.updatedAt = nowIso;
  await saveTenantLedgerMap(clientId, map);

  const optOutRate = nextHostile / Math.max(1, nextColdSent);
  const updatedState = await saveMetaChipState(clientId, instanceName, {
    ...metaState,
    coldSent7d: nextColdSent,
    coldReplies7d: nextColdReplies,
    unansweredCold7d: nextUnanswered,
    hostileOptOuts7d: nextHostile,
    updatedAt: nowIso,
  });

  let throttled = false;
  if (isHostile && optOutRate > 0.015) {
    await enterDefenseState(
      clientId,
      instanceName,
      "D1_THROTTLED",
      `Taxa de opt-out hostil (${(optOutRate * 100).toFixed(1)}%) ultrapassou limite de 1.5%`,
      12,
      nowIso
    );
    throttled = true;
  }

  const cfg = await readWarmupConfigRow(clientId, instanceName);
  const finalState = throttled ? await loadMetaChipState(clientId, instanceName, { nowMs }) : updatedState;
  const mti = computeMetaTrustIndex({ config: cfg, chipState: finalState, nowMs }).total;
  const budget = buildBudgetSnapshot({ metaState: finalState, cfg, ledger: record, mti, nowMs });

  return {
    maintenanceDue: record.maintenanceDue,
    unansweredColdStreak: record.unansweredColdStreak,
    optOutRate,
    throttled,
    budget,
  };
}

export async function consumeMaintenanceDue(
  clientId: string,
  instanceName: string,
  count = 1,
  nowMs: number = Date.now()
): Promise<number> {
  const { map, record } = await getChipLedger(clientId, instanceName, nowMs);
  record.maintenanceDue = Math.max(0, record.maintenanceDue - Math.max(1, count));
  record.maintenanceUsed += Math.max(1, count);
  record.updatedAt = new Date(nowMs).toISOString();
  await saveTenantLedgerMap(clientId, map);
  return record.maintenanceDue;
}

// ============================================================================
// DETECTOR DE SHADOWBAN (ACK DELTA 1 TIQUE vs 2 TIQUES)
// ============================================================================

async function readShadowbanMap(clientId: string): Promise<Record<string, ShadowbanChipStore>> {
  const mem = _shadowbanCacheByTenant.get(clientId);
  if (mem) return mem;
  try {
    const { data } = await supabaseAdmin
      .from("app_settings")
      .select("value")
      .eq("key", `${GOVERNOR_SHADOWBAN_PREFIX}${clientId}`)
      .maybeSingle();
    const parsed = data?.value ? (JSON.parse(String(data.value)) as Record<string, ShadowbanChipStore>) : {};
    const safe = parsed && typeof parsed === "object" ? parsed : {};
    _shadowbanCacheByTenant.set(clientId, safe);
    return safe;
  } catch {
    const empty: Record<string, ShadowbanChipStore> = {};
    _shadowbanCacheByTenant.set(clientId, empty);
    return empty;
  }
}

async function saveShadowbanMap(
  clientId: string,
  map: Record<string, ShadowbanChipStore>
): Promise<void> {
  _shadowbanCacheByTenant.set(clientId, map);
  try {
    await supabaseAdmin
      .from("app_settings")
      .upsert(
        {
          key: `${GOVERNOR_SHADOWBAN_PREFIX}${clientId}`,
          value: JSON.stringify(map),
          updated_at: new Date().toISOString(),
        },
        { onConflict: "key" }
      );
  } catch {
    /* best-effort */
  }
}

function computeShadowbanMetrics(store: ShadowbanChipStore | undefined, nowMs: number): ShadowbanMetrics {
  const cutoff = nowMs - SHADOWBAN_WINDOW_MS;
  const recent = (store?.entries || []).filter((e) => e.sentAtMs >= cutoff);
  const sent2h = recent.length;
  const deliveredEntries = recent.filter((e) => e.deliveredAtMs !== null);
  const delivered2h = deliveredEntries.length;
  const singleTickCount = Math.max(0, sent2h - delivered2h);
  const singleTickRatio = sent2h > 0 ? Number((singleTickCount / sent2h).toFixed(4)) : 0;

  let avgAckMs: number | null = null;
  if (deliveredEntries.length > 0) {
    const sumMs = deliveredEntries.reduce(
      (acc, e) => acc + Math.max(0, (e.deliveredAtMs || e.sentAtMs) - e.sentAtMs),
      0
    );
    avgAckMs = Math.round(sumMs / deliveredEntries.length);
  }

  const suspectedShadowban =
    (sent2h >= SHADOWBAN_MIN_SAMPLES && singleTickRatio > SHADOWBAN_SINGLE_TICK_THRESHOLD) ||
    store?.canaryLastOk === false;

  return {
    sent2h,
    delivered2h,
    singleTickRatio,
    avgAckMs,
    canaryLastRunAt: store?.canaryLastRunAt ?? null,
    canaryLastOk: store?.canaryLastOk ?? null,
    suspectedShadowban,
  };
}

/**
 * Registra progressão de ACK (`sent` -> `server_ack` -> `delivery_ack` -> `read` | `error`)
 * para detectar shadowban / silent drop (alta taxa de 1 tique sem entrega em 2h).
 */
export async function recordMessageAck(params: {
  clientId: string;
  instanceName: string;
  messageId: string;
  remoteJid?: string | null;
  ackLevel: MessageAckLevel;
  nowMs?: number;
}): Promise<ShadowbanMetrics> {
  const { clientId, instanceName, messageId, remoteJid = null, ackLevel, nowMs = Date.now() } = params;
  const map = await readShadowbanMap(clientId);
  const cutoff = nowMs - SHADOWBAN_WINDOW_MS;

  const store: ShadowbanChipStore = map[instanceName] || {
    entries: [],
    canaryLastRunAt: null,
    canaryLastOk: null,
    lastAckAtMs: null,
  };

  store.entries = store.entries.filter((e) => e.sentAtMs >= cutoff).slice(-200);

  let entry = store.entries.find((e) => e.messageId === messageId);
  if (!entry) {
    entry = {
      messageId,
      remoteJid,
      sentAtMs: nowMs,
      deliveredAtMs: null,
      errored: false,
    };
    store.entries.push(entry);
  }

  if (ackLevel === "delivery_ack" || ackLevel === "read") {
    if (entry.deliveredAtMs === null) {
      entry.deliveredAtMs = nowMs;
    }
    store.lastAckAtMs = nowMs;
  } else if (ackLevel === "error") {
    entry.errored = true;
  } else if (ackLevel === "server_ack") {
    store.lastAckAtMs = Math.max(store.lastAckAtMs || 0, nowMs);
  }

  map[instanceName] = store;
  await saveShadowbanMap(clientId, map);

  return computeShadowbanMetrics(store, nowMs);
}

export async function evaluateShadowbanRisk(
  clientId: string,
  instanceName: string,
  nowMs: number = Date.now()
): Promise<ShadowbanMetrics> {
  const map = await readShadowbanMap(clientId);
  return computeShadowbanMetrics(map[instanceName], nowMs);
}

export async function recordCanaryProbeResult(
  clientId: string,
  instanceName: string,
  ok: boolean,
  nowMs: number = Date.now()
): Promise<ShadowbanMetrics> {
  const map = await readShadowbanMap(clientId);
  const nowIso = new Date(nowMs).toISOString();
  const store: ShadowbanChipStore = map[instanceName] || {
    entries: [],
    canaryLastRunAt: null,
    canaryLastOk: null,
    lastAckAtMs: null,
  };
  store.canaryLastRunAt = nowIso;
  store.canaryLastOk = ok;
  if (ok) store.lastAckAtMs = nowMs;
  map[instanceName] = store;
  await saveShadowbanMap(clientId, map);

  if (!ok) {
    await enterDefenseState(
      clientId,
      instanceName,
      "D1_THROTTLED",
      "Sonda Canário sem confirmação DELIVERY_ACK em 30s (suspeita de shadowban/throttling Meta).",
      12,
      nowIso
    );
  }

  return computeShadowbanMetrics(store, nowMs);
}

export async function getLastAckTimestampMs(
  clientId: string,
  instanceName: string
): Promise<number | null> {
  const map = await readShadowbanMap(clientId);
  return map[instanceName]?.lastAckAtMs ?? null;
}

// ============================================================================
// ISOLAMENTO DE GRAFO ANTI-CASCATA (D4 + VIZINHOS >20%/72H + PROXY TAINTED 14D)
// ============================================================================

export async function listTaintedProxies(
  clientId: string,
  nowMs: number = Date.now()
): Promise<TaintedProxyRecord[]> {
  if (!clientId) return [];
  try {
    const { data } = await supabaseAdmin
      .from("app_settings")
      .select("value")
      .eq("key", `${TAINTED_PROXIES_PREFIX}${clientId}`)
      .maybeSingle();
    if (!data?.value) return [];
    const parsed = JSON.parse(String(data.value)) as TaintedProxyRecord[];
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item) => {
      const untilMs = new Date(item.taintedUntil).getTime();
      return Number.isFinite(untilMs) && untilMs > nowMs;
    });
  } catch {
    return [];
  }
}

export async function isProxyTainted(
  clientId: string,
  proxyHostOrId: string,
  nowMs: number = Date.now()
): Promise<boolean> {
  const needle = String(proxyHostOrId || "").trim().toLowerCase();
  if (!needle) return false;
  const active = await listTaintedProxies(clientId, nowMs);
  return active.some(
    (item) =>
      item.key.toLowerCase() === needle ||
      String(item.proxyHost || "").toLowerCase() === needle ||
      String(item.proxyId || "").toLowerCase() === needle
  );
}

async function markProxyTainted(params: {
  clientId: string;
  bannedInstanceName: string;
  reason: string;
  proxyId?: string | null;
  proxyHost?: string | null;
  nowMs: number;
}): Promise<boolean> {
  const { clientId, bannedInstanceName, reason, nowMs } = params;
  const nowIso = new Date(nowMs).toISOString();
  let proxyId = params.proxyId ? String(params.proxyId).trim() : null;
  let proxyHost = params.proxyHost ? String(params.proxyHost).trim().toLowerCase() : null;

  // Resolve proxyId/proxyHost em `proxy_pool` por `assigned_instance` (ou `host` / `id` se parcial)
  if (!proxyId || !proxyHost) {
    try {
      if (!proxyId) {
        const { data: byInst } = await supabaseAdmin
          .from("proxy_pool")
          .select("id, host")
          .eq("assigned_instance", bannedInstanceName)
          .maybeSingle();
        if (byInst) {
          proxyId = byInst.id ? String(byInst.id) : proxyId;
          proxyHost = byInst.host ? String(byInst.host).trim().toLowerCase() : proxyHost;
        }
      }
      if (!proxyId && proxyHost) {
        const { data: byHost } = await supabaseAdmin
          .from("proxy_pool")
          .select("id, host")
          .eq("host", proxyHost)
          .limit(1)
          .maybeSingle();
        if (byHost?.id) {
          proxyId = String(byHost.id);
        }
      } else if (proxyId && !proxyHost) {
        const { data: byId } = await supabaseAdmin
          .from("proxy_pool")
          .select("id, host")
          .eq("id", proxyId)
          .maybeSingle();
        if (byId?.host) {
          proxyHost = String(byId.host).trim().toLowerCase();
        }
      }
    } catch {
      /* tabela proxy_pool opcional */
    }
  }

  // Fallback opcional: provider_config.proxy_pool_id / proxy_host em channel_connections
  if (!proxyId) {
    try {
      const { data: conn } = await supabaseAdmin
        .from("channel_connections")
        .select("provider_config")
        .eq("client_id", clientId)
        .eq("instance_name", bannedInstanceName)
        .maybeSingle();
      const pCfg = (conn?.provider_config as Record<string, unknown> | null) || null;
      if (pCfg) {
        if (!proxyId && typeof pCfg.proxy_pool_id === "string" && pCfg.proxy_pool_id.trim()) {
          proxyId = pCfg.proxy_pool_id.trim();
        }
        if (!proxyHost && typeof pCfg.proxy_host === "string" && pCfg.proxy_host.trim()) {
          proxyHost = pCfg.proxy_host.trim().toLowerCase();
        }
      }
    } catch {
      /* ignore */
    }
  }

  // Bloqueia também no pool global (`proxy_pool` status='blacklisted', blacklist_reason='banned' + quarentena 14d)
  let quarantinedViaPool = false;
  if (proxyId) {
    try {
      const proxyPoolMod = await import("@/lib/proxy-pool");
      if (typeof proxyPoolMod.quarantineProxyForBan === "function") {
        const qRes = await proxyPoolMod.quarantineProxyForBan(clientId || null, proxyId, reason);
        if (qRes?.host && !proxyHost) {
          proxyHost = String(qRes.host).trim().toLowerCase();
        }
        quarantinedViaPool = Boolean(qRes?.quarantined);
      }
    } catch {
      /* fallback direto em proxy_pool abaixo se mock parcial ou indisponível */
    }

    if (!quarantinedViaPool) {
      try {
        await supabaseAdmin
          .from("proxy_pool")
          .update({
            status: "blacklisted",
            blacklist_reason: "banned",
            blacklisted_at: nowIso,
            assigned_instance: null,
            assigned_client_id: null,
            last_error: `[TAINTED_14D] ${reason}`.slice(0, 300),
            last_checked_at: nowIso,
            updated_at: nowIso,
          })
          .eq("id", proxyId);
      } catch {
        /* ignore */
      }
    }
  } else if (proxyHost) {
    try {
      await supabaseAdmin
        .from("proxy_pool")
        .update({
          status: "blacklisted",
          blacklist_reason: "banned",
          blacklisted_at: nowIso,
          assigned_instance: null,
          assigned_client_id: null,
          last_error: `[TAINTED_14D] ${reason}`.slice(0, 300),
          last_checked_at: nowIso,
          updated_at: nowIso,
        })
        .eq("host", proxyHost);
    } catch {
      /* ignore */
    }
  }

  const key = (proxyHost || proxyId || "").trim().toLowerCase();
  if (!key) return quarantinedViaPool;

  const existing = await listTaintedProxies(clientId, nowMs);
  const filtered = existing.filter((p) => p.key.toLowerCase() !== key);
  filtered.push({
    key,
    proxyId,
    proxyHost,
    bannedInstanceName,
    reason,
    taintedAt: nowIso,
    taintedUntil: new Date(nowMs + TAINTED_PROXY_TTL_MS).toISOString(),
  });

  try {
    await supabaseAdmin
      .from("app_settings")
      .upsert(
        {
          key: `${TAINTED_PROXIES_PREFIX}${clientId}`,
          value: JSON.stringify(filtered.slice(-200)),
          updated_at: nowIso,
        },
        { onConflict: "key" }
      );
    return true;
  } catch {
    return quarantinedViaPool;
  }
}

/**
 * Isolamento de Grafo Anti-Cascata em caso de banimento confirmado (`403` / `D4`):
 * 1. Coloca `bannedInstanceName` em `D4_RETIRED_BANNED` permanente;
 * 2. Busca vizinhos internos com > 20% de interação nas últimas 72h e aplica `D1_THROTTLED` por 36h;
 * 3. Marca o proxy como tainted por 14 dias em `app_settings` (`tainted_proxies:<clientId>`);
 * 4. Pausa campanhas `running` (e follow-ups `active`/`running`) vinculadas ao chip banido.
 */
export async function triggerCascadeGraphQuarantine(params: {
  clientId: string;
  bannedInstanceName: string;
  reason: string;
  proxyId?: string | null;
  proxyHost?: string | null;
  nowMs?: number;
}): Promise<CascadeQuarantineResult> {
  const { clientId, bannedInstanceName, reason, proxyId, proxyHost, nowMs = Date.now() } = params;
  const nowIso = new Date(nowMs).toISOString();

  // 1. Marca chip banido como D4_RETIRED_BANNED permanente (nunca auto-libera!)
  await markChipBannedPermanently(clientId, bannedInstanceName, reason, nowIso);

  try {
    const fullUpdate: Record<string, unknown> = {
      is_quarantined: true,
      quarantine_until: null,
      quarantine_reason: `[D4 BAN PERMANENTE] ${reason}`,
      health_score: 0,
      enabled: false,
      meta_fsm_state: "D4_RETIRED_BANNED",
      permanently_banned: true,
      banned_at: nowIso,
      banned_reason: reason,
      updated_at: nowIso,
    };
    const { error } = await supabaseAdmin
      .from("whatsapp_warmup_configs")
      .update(fullUpdate)
      .eq("client_id", clientId)
      .eq("instance_name", bannedInstanceName);

    if (error && isMissingTableOrColError(error)) {
      await supabaseAdmin
        .from("whatsapp_warmup_configs")
        .update({
          is_quarantined: true,
          quarantine_until: null,
          quarantine_reason: `[D4 BAN PERMANENTE] ${reason}`,
          health_score: 0,
          enabled: false,
          updated_at: nowIso,
        })
        .eq("client_id", clientId)
        .eq("instance_name", bannedInstanceName);
    }
  } catch {
    /* best-effort */
  }

  // 2. Identifica vizinhos internos com > 20% de interação com o chip banido nas últimas 72h
  const throttledNeighbors: string[] = [];
  try {
    const cutoffIso = new Date(nowMs - CASCADE_WINDOW_MS).toISOString();
    const { data: tenantChips } = await supabaseAdmin
      .from("whatsapp_warmup_configs")
      .select("instance_name")
      .eq("client_id", clientId);
    const knownInternalSet = new Set<string>(
      ((tenantChips || []) as Array<{ instance_name?: string | null }>)
        .map((r) => String(r.instance_name || "").trim())
        .filter((n) => n && n !== bannedInstanceName)
    );

    const logQuery = supabaseAdmin
      .from("whatsapp_warmup_logs")
      .select("sender_instance, receiver_instance, action_type, created_at")
      .eq("client_id", clientId) as unknown as {
        gte?: (col: string, val: string) => Promise<{
          data?: Array<{
            sender_instance?: string;
            receiver_instance?: string;
            action_type?: string;
            created_at?: string;
          }> | null;
        }>;
      };

    const logsRes =
      typeof logQuery?.gte === "function"
        ? await logQuery.gte("created_at", cutoffIso)
        : await (logQuery as unknown as Promise<{
            data?: Array<{
              sender_instance?: string;
              receiver_instance?: string;
              action_type?: string;
              created_at?: string;
            }> | null;
          }>);

    const rows = Array.isArray(logsRes?.data) ? logsRes.data : [];
    const totalByNeighbor = new Map<string, number>();
    const withBannedByNeighbor = new Map<string, number>();

    for (const row of rows) {
      if (row.created_at && new Date(row.created_at).getTime() < nowMs - CASCADE_WINDOW_MS) continue;
      if (row.action_type === "system" || row.action_type === "circuit_breaker") continue;
      const sender = String(row.sender_instance || "").trim();
      const receiver = String(row.receiver_instance || "").trim();
      if (!sender || !receiver) continue;

      if (knownInternalSet.has(sender)) {
        totalByNeighbor.set(sender, (totalByNeighbor.get(sender) || 0) + 1);
        if (receiver === bannedInstanceName) {
          withBannedByNeighbor.set(sender, (withBannedByNeighbor.get(sender) || 0) + 1);
        }
      }
      if (knownInternalSet.has(receiver)) {
        totalByNeighbor.set(receiver, (totalByNeighbor.get(receiver) || 0) + 1);
        if (sender === bannedInstanceName) {
          withBannedByNeighbor.set(receiver, (withBannedByNeighbor.get(receiver) || 0) + 1);
        }
      }
    }

    for (const [neighbor, sharedCount] of withBannedByNeighbor.entries()) {
      const total = totalByNeighbor.get(neighbor) || 0;
      const share = total > 0 ? sharedCount / total : 0;
      if (sharedCount >= 1 && share > CASCADE_NEIGHBOR_SHARE_THRESHOLD) {
        await enterDefenseState(
          clientId,
          neighbor,
          "D1_THROTTLED",
          `Isolamento anti-cascata (36h): ${Math.round(share * 100)}% das interações em 72h foram com o chip banido ${bannedInstanceName}.`,
          CASCADE_NEIGHBOR_THROTTLE_HOURS,
          nowIso
        );
        throttledNeighbors.push(neighbor);
      }
    }
  } catch {
    /* isolamento de vizinhos best-effort */
  }

  // 3. Marca proxy como tainted por 14 dias
  const taintedProxyRecorded = await markProxyTainted({
    clientId,
    bannedInstanceName,
    reason,
    proxyId,
    proxyHost,
    nowMs,
  });

  // 4. Pausa campanhas `running` (e follow-ups ativos) vinculadas ao chip banido
  let pausedCampaigns = 0;
  try {
    const { data: paused } = await supabaseAdmin
      .from("campaigns")
      .update({
        status: "paused",
        last_error: `Chip "${bannedInstanceName}" banido permanentemente (D4). Campanha pausada automaticamente para evitar cascata.`,
        last_error_at: nowIso,
        updated_at: nowIso,
      })
      .eq("client_id", clientId)
      .eq("instance_name", bannedInstanceName)
      .eq("status", "running")
      .select("id");
    pausedCampaigns += Array.isArray(paused) ? paused.length : 0;
  } catch {
    /* ignore */
  }

  try {
    const { data: pausedFu } = await supabaseAdmin
      .from("followup_campaigns")
      .update({
        status: "paused",
        updated_at: nowIso,
      })
      .eq("client_id", clientId)
      .eq("instance_name", bannedInstanceName)
      .in("status", ["active", "running"])
      .select("id");
    pausedCampaigns += Array.isArray(pausedFu) ? pausedFu.length : 0;
  } catch {
    /* ignore */
  }

  return {
    retiredInstance: bannedInstanceName,
    throttledNeighbors,
    taintedProxyRecorded,
    pausedCampaigns,
  };
}

// ============================================================================
// REDE DE ÂNCORAS REAIS (AnchorContactPool)
// ============================================================================

async function readAnchorsFromSettings(clientId: string): Promise<AnchorContact[]> {
  try {
    const { data } = await supabaseAdmin
      .from("app_settings")
      .select("value")
      .eq("key", `${ANCHOR_POOL_PREFIX}${clientId}`)
      .maybeSingle();
    if (!data?.value) return [];
    const parsed = JSON.parse(String(data.value)) as AnchorContact[];
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

async function writeAnchorsToSettings(clientId: string, anchors: AnchorContact[]): Promise<void> {
  try {
    await supabaseAdmin
      .from("app_settings")
      .upsert(
        {
          key: `${ANCHOR_POOL_PREFIX}${clientId}`,
          value: JSON.stringify(anchors),
          updated_at: new Date().toISOString(),
        },
        { onConflict: "key" }
      );
  } catch {
    /* best-effort */
  }
}

export async function listAnchorContacts(clientId: string): Promise<AnchorContact[]> {
  if (!clientId) return [];
  try {
    const { data, error } = await supabaseAdmin
      .from("whatsapp_anchor_contacts")
      .select("*")
      .eq("client_id", clientId);
    if (!error && Array.isArray(data)) {
      return (data as Array<Record<string, unknown>>).map((row) => ({
        id: String(row.id || ""),
        name: String(row.name || ""),
        phone: String(row.phone || ""),
        savedInPhonebook: Boolean(row.saved_in_phonebook ?? row.savedInPhonebook),
        active: row.active !== false,
        lastInteractionAt: row.last_interaction_at ? String(row.last_interaction_at) : null,
        interactions7d: Math.max(0, Number(row.interactions_7d ?? 0)),
        notes: row.notes ? String(row.notes) : null,
      }));
    }
  } catch {
    /* fallback app_settings */
  }
  return readAnchorsFromSettings(clientId);
}

export async function upsertAnchorContact(
  clientId: string,
  anchor: Omit<AnchorContact, "id" | "lastInteractionAt" | "interactions7d"> & {
    id?: string;
    lastInteractionAt?: string | null;
    interactions7d?: number;
  }
): Promise<AnchorContact> {
  const cleanPhone = canonicalBrazilPhoneKey(anchor.phone) || String(anchor.phone || "").replace(/\D/g, "");
  const id = anchor.id || `anc_${crypto.randomBytes(6).toString("hex")}`;
  const normalized: AnchorContact = {
    id,
    name: String(anchor.name || "Âncora").trim(),
    phone: cleanPhone,
    savedInPhonebook: Boolean(anchor.savedInPhonebook),
    active: anchor.active !== false,
    lastInteractionAt: anchor.lastInteractionAt ?? null,
    interactions7d: Math.max(0, Number(anchor.interactions7d ?? 0)),
    notes: anchor.notes ? String(anchor.notes).trim() : null,
  };

  let savedToTable = false;
  try {
    const { error } = await supabaseAdmin.from("whatsapp_anchor_contacts").upsert(
      {
        id: normalized.id,
        client_id: clientId,
        name: normalized.name,
        phone: normalized.phone,
        saved_in_phonebook: normalized.savedInPhonebook,
        active: normalized.active,
        last_interaction_at: normalized.lastInteractionAt,
        interactions_7d: normalized.interactions7d,
        notes: normalized.notes,
        updated_at: new Date().toISOString(),
      },
      { onConflict: "client_id,phone" }
    );
    if (!error) savedToTable = true;
  } catch {
    /* fallback app_settings */
  }

  if (!savedToTable) {
    const list = await readAnchorsFromSettings(clientId);
    const idx = list.findIndex((a) => a.id === normalized.id || a.phone === normalized.phone);
    if (idx >= 0) {
      list[idx] = { ...list[idx], ...normalized, id: list[idx].id };
      normalized.id = list[idx].id;
    } else {
      list.push(normalized);
    }
    await writeAnchorsToSettings(clientId, list);
  }

  return normalized;
}

export async function deleteAnchorContact(clientId: string, id: string): Promise<boolean> {
  if (!clientId || !id) return false;
  try {
    const { data, error } = await supabaseAdmin
      .from("whatsapp_anchor_contacts")
      .delete()
      .eq("client_id", clientId)
      .eq("id", id)
      .select("id");
    if (!error) {
      return Boolean(Array.isArray(data) && data.length > 0);
    }
  } catch {
    /* fallback app_settings */
  }
  const list = await readAnchorsFromSettings(clientId);
  const next = list.filter((a) => a.id !== id);
  if (next.length === list.length) return false;
  await writeAnchorsToSettings(clientId, next);
  return true;
}

/**
 * Seleciona a melhor âncora elegível para um chip:
 * - Respeita limite de máx. 1–2 interações/semana por âncora e espaçamento mínimo de 48h
 * - Prioriza `savedInPhonebook: true` (contatos salvos na agenda física / IPLS)
 * - Evita repetir a última âncora usada pelo mesmo chip.
 */
export async function pickAnchorForChip(
  clientId: string,
  instanceName: string,
  nowMs: number = Date.now()
): Promise<AnchorContact | null> {
  const anchors = await listAnchorContacts(clientId);
  const eligible = anchors.filter((a) => {
    if (!a.active || !a.phone || a.phone.length < 10) return false;
    if (a.interactions7d >= ANCHOR_MAX_WEEKLY_INTERACTIONS) return false;
    if (a.lastInteractionAt) {
      const lastMs = new Date(a.lastInteractionAt).getTime();
      if (Number.isFinite(lastMs) && nowMs - lastMs < ANCHOR_MIN_SPACING_MS) {
        return false;
      }
    }
    return true;
  });

  if (eligible.length === 0) return null;

  const lastAnchorId = _lastAnchorByChip.get(`${clientId}:${instanceName}`);
  const sorted = [...eligible].sort((a, b) => {
    // 1. Prioriza contatos salvos na agenda do celular (IPLS)
    if (a.savedInPhonebook !== b.savedInPhonebook) {
      return a.savedInPhonebook ? -1 : 1;
    }
    // 2. Evita repetir mesma âncora consecutiva
    const aWasLast = a.id === lastAnchorId ? 1 : 0;
    const bWasLast = b.id === lastAnchorId ? 1 : 0;
    if (aWasLast !== bWasLast) return aWasLast - bWasLast;
    // 3. Menos interações na semana
    if (a.interactions7d !== b.interactions7d) return a.interactions7d - b.interactions7d;
    // 4. Interação mais antiga primeiro
    const aTime = a.lastInteractionAt ? new Date(a.lastInteractionAt).getTime() : 0;
    const bTime = b.lastInteractionAt ? new Date(b.lastInteractionAt).getTime() : 0;
    return aTime - bTime;
  });

  return sorted[0] || null;
}

export async function recordAnchorInteraction(
  clientId: string,
  anchorId: string,
  instanceName?: string,
  nowMs: number = Date.now()
): Promise<AnchorContact | null> {
  const anchors = await listAnchorContacts(clientId);
  const target = anchors.find((a) => a.id === anchorId);
  if (!target) return null;

  const nowIso = new Date(nowMs).toISOString();
  const updated: AnchorContact = {
    ...target,
    lastInteractionAt: nowIso,
    interactions7d: Math.max(0, target.interactions7d) + 1,
  };

  if (instanceName) {
    _lastAnchorByChip.set(`${clientId}:${instanceName}`, anchorId);
  }

  return upsertAnchorContact(clientId, updated);
}

// ============================================================================
// CACHE GLOBAL DE `onWhatsApp` (`phone_wa_validation_cache`, TTL 30d, LRU 5000)
// ============================================================================

async function readWaCacheFromSettings(
  clientId: string
): Promise<Record<string, WaValidationCacheEntry>> {
  const mem = _waCacheByTenant.get(clientId);
  if (mem) return mem;
  try {
    const { data } = await supabaseAdmin
      .from("app_settings")
      .select("value")
      .eq("key", `${WA_VALIDATION_CACHE_PREFIX}${clientId}`)
      .maybeSingle();
    const parsed = data?.value
      ? (JSON.parse(String(data.value)) as Record<string, WaValidationCacheEntry>)
      : {};
    const safe = parsed && typeof parsed === "object" ? parsed : {};
    _waCacheByTenant.set(clientId, safe);
    return safe;
  } catch {
    const empty: Record<string, WaValidationCacheEntry> = {};
    _waCacheByTenant.set(clientId, empty);
    return empty;
  }
}

async function writeWaCacheToSettings(
  clientId: string,
  cache: Record<string, WaValidationCacheEntry>
): Promise<void> {
  // Evicção LRU limitada a 5000 entradas por tenant
  const entries = Object.entries(cache);
  if (entries.length > WA_CACHE_LRU_LIMIT) {
    entries.sort((a, b) => (b[1].cachedAtMs || 0) - (a[1].cachedAtMs || 0));
    const trimmed: Record<string, WaValidationCacheEntry> = {};
    for (let i = 0; i < WA_CACHE_LRU_LIMIT; i++) {
      trimmed[entries[i][0]] = entries[i][1];
    }
    cache = trimmed;
  }
  _waCacheByTenant.set(clientId, cache);
  try {
    await supabaseAdmin
      .from("app_settings")
      .upsert(
        {
          key: `${WA_VALIDATION_CACHE_PREFIX}${clientId}`,
          value: JSON.stringify(cache),
          updated_at: new Date().toISOString(),
        },
        { onConflict: "key" }
      );
  } catch {
    /* best-effort */
  }
}

export async function getCachedWaValidation(
  clientId: string,
  phone: string,
  nowMs: number = Date.now()
): Promise<CachedWaValidationResult> {
  const canonical = canonicalBrazilPhoneKey(phone) || String(phone || "").replace(/\D/g, "");
  if (!clientId || !canonical) {
    return { hit: false, exists: false, jid: null, cachedAt: null };
  }

  // 1. Tenta tabela dedicada `phone_wa_validation_cache` (migration 036)
  try {
    const { data, error } = await supabaseAdmin
      .from("phone_wa_validation_cache")
      .select("exists_on_wa, resolved_jid, checked_at, expires_at")
      .eq("client_id", clientId)
      .eq("canonical_phone", canonical)
      .maybeSingle();

    if (!error && data) {
      const row = data as {
        exists_on_wa?: boolean;
        resolved_jid?: string | null;
        checked_at?: string | null;
        expires_at?: string | null;
      };
      const expiresMs = row.expires_at ? new Date(row.expires_at).getTime() : NaN;
      const checkedMs = row.checked_at ? new Date(row.checked_at).getTime() : NaN;
      const stillValid = Number.isFinite(expiresMs)
        ? expiresMs > nowMs
        : Number.isFinite(checkedMs) && nowMs - checkedMs < WA_CACHE_TTL_MS;
      if (stillValid) {
        return {
          hit: true,
          exists: Boolean(row.exists_on_wa),
          jid: row.resolved_jid ?? null,
          cachedAt: row.checked_at ?? null,
        };
      }
    }
  } catch {
    /* fallback app_settings */
  }

  // 2. Fallback em app_settings com TTL 30d
  const cache = await readWaCacheFromSettings(clientId);
  const entry = cache[canonical];
  if (entry && nowMs - entry.cachedAtMs < WA_CACHE_TTL_MS) {
    return {
      hit: true,
      exists: entry.exists,
      jid: entry.jid,
      cachedAt: new Date(entry.cachedAtMs).toISOString(),
    };
  }

  return { hit: false, exists: false, jid: null, cachedAt: null };
}

export async function setCachedWaValidation(
  clientId: string,
  phone: string,
  exists: boolean,
  jid: string | null = null,
  nowMs: number = Date.now()
): Promise<void> {
  const canonical = canonicalBrazilPhoneKey(phone) || String(phone || "").replace(/\D/g, "");
  if (!clientId || !canonical) return;

  const checkedIso = new Date(nowMs).toISOString();
  const expiresIso = new Date(nowMs + WA_CACHE_TTL_MS).toISOString();

  // 1. Grava na tabela dedicada `phone_wa_validation_cache` se disponível
  try {
    await supabaseAdmin.from("phone_wa_validation_cache").upsert(
      {
        client_id: clientId,
        canonical_phone: canonical,
        exists_on_wa: Boolean(exists),
        resolved_jid: jid,
        checked_at: checkedIso,
        expires_at: expiresIso,
      },
      { onConflict: "client_id,canonical_phone" }
    );
  } catch {
    /* tabela 036 ainda não aplicada — segue para app_settings */
  }

  // 2. Mantém espelho/fallback em app_settings (LRU cap 5000)
  const cache = await readWaCacheFromSettings(clientId);
  cache[canonical] = {
    phone: canonical,
    exists: Boolean(exists),
    jid,
    cachedAtMs: nowMs,
  };
  await writeWaCacheToSettings(clientId, cache);
}
