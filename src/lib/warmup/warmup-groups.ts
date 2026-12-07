import { supabaseAdmin } from "@/lib/supabase_admin";
import { evolution } from "@/lib/evolution";
import * as channel from "@/lib/channel";
import { registerWarmupSend } from "@/lib/manual-send-registry";
import {
  getBrazilDayKey,
  getBrazilHour,
  isWithinOperatingHours,
  logWarmupAction,
  sampleLogNormalMs,
} from "./warmup-engine";
import { loadMetaChipStateMap, type MetaChipState } from "./meta-trust-engine";
import { listAnchorContacts } from "./chip-reputation-governor";
import {
  claimAndRunPendingWarmupAction,
  enqueuePendingWarmupAction,
} from "./warmup-pending-actions";
import {
  canonicalBrazilPhoneKey,
  getPersistedFlapCount24h,
  getRecentSocketFlapCount,
  isChipInSoftRecovery,
  pruneMapToLimit,
  type WarmupPhoneMemoryEntry,
} from "./warmup-phone-memory";
import type { MetaFsmState, WarmupConfig, WarmupGroup } from "./warmup-types";

// Anti-flood para grupos orgânicos passivos e de aquecimento
const _organicGroupChipCache = new Map<
  string,
  { eligible: boolean; cachedAt: number }
>();
const _lastPassiveReadPerGroup = new Map<string, number>();
const _lastWarmupGroupReadAt = new Map<string, number>();
const _lastInternalSwarmGroupPostAt = new Map<string, number>();
const _lastPassiveTouchPerChip = new Map<string, number>();
const _lastGroupJoinPerChip = new Map<string, number>();
const _dailyGroupReactionsPerChip = new Map<string, number>();
const _dailyGroupLeavesPerChip = new Map<string, number>();
const PASSIVE_GROUP_READ_COOLDOWN_MS = 45 * 1000;
const WARMUP_GROUP_READ_COOLDOWN_MS = 120 * 1000;
const INTERNAL_SWARM_GROUP_POST_COOLDOWN_MS = 4 * 60 * 60 * 1000;
const PASSIVE_CHIP_TOUCH_COOLDOWN_MS = 3 * 60 * 1000;
const GROUP_JOIN_COOLDOWN_MS = 6 * 60 * 60 * 1000;
const PASSIVE_GROUP_LURKING_DAYS = 10;
const GROUP_RECEIVE_FLUSH_MS = 12 * 1000;

export const GROUP_JOIN_MIN_AGE_DAYS = 4;
export const GROUP_HARD_MAX_PER_CHIP = 15;
export const GROUP_JOIN_MIN_HEALTH = 70;
export const GROUP_PREVIEW_MIN_MEMBERS = 20;
export const GROUP_PREVIEW_MAX_MEMBERS = 900;
export const GROUP_LEAVE_MAX_PER_CHIP_PER_DAY = 1;

const BLOCKED_GROUP_META_STATES = new Set<MetaFsmState>([
  "S0_PREFLIGHT",
  "S1_QR_QUARANTINE",
  "D2_REHAB",
  "D3_QUARANTINED",
  "D4_RETIRED_BANNED",
]);

const WARMUP_GROUP_SYNC_CONFIG_COLUMNS =
  "instance_name, enabled, is_quarantined, stage, group_auto_join, mmzap_browser_status, career_mode, meta_fsm_state, permanently_banned, allowed_start_hour, allowed_end_hour, days_active, max_groups_per_chip, health_score, error_count_today, quarantine_until";

const WARMUP_GROUP_INTERNAL_CONFIG_COLUMNS =
  "instance_name, phone_number, internal_groups_enabled, mmzap_browser_status, career_mode, permanently_banned, meta_fsm_state, allowed_start_hour, allowed_end_hour, stage, days_active";

const WARMUP_GROUP_HYDRATE_CONFIG_COLUMNS =
  "is_quarantined, career_mode, permanently_banned, meta_fsm_state, mmzap_browser_status, allowed_start_hour, allowed_end_hour, phone_number";

const WARMUP_GROUP_SYNC_COLUMNS =
  "id, client_id, invite_url, invite_code, group_jid, name, status, last_error, total_messages_received, total_reactions_sent, last_activity_at, created_at";

const WARMUP_GROUP_SUMMARY_COLUMNS =
  "id, client_id, invite_code, group_jid, name, status, last_error";

const WARMUP_GROUP_DEAD_COLUMNS =
  "id, group_jid, name, status, last_activity_at, created_at, total_messages_received";

const WARMUP_GROUP_INTERNAL_COLUMNS =
  "id, client_id, invite_url, invite_code, group_jid, name, member_count, status, last_activity_at, created_at, updated_at";

const WARMUP_QUERY_SAFE_LIMIT = 500;
const WARMUP_MEMBERS_QUERY_SAFE_LIMIT = 2000;

function withSafeLimit<T>(query: T, maxRows: number): T {
  const q = query as unknown as { limit?: (n: number) => T; range?: (from: number, to: number) => T };
  if (typeof q.limit === "function") return q.limit(maxRows);
  if (typeof q.range === "function") return q.range(0, maxRows - 1);
  return query;
}

async function fetchWarmupGroupsForClient(
  clientId: string,
  baseColumns: string,
  statusFilter?: string
): Promise<{ data: WarmupGroup[] | null; error: { code?: string; message?: string } | null }> {
  const runSelect = async (columns: string) => {
    const baseQ = supabaseAdmin
      .from("whatsapp_warmup_groups")
      .select(columns)
      .eq("client_id", clientId);
    const filteredQ = statusFilter ? baseQ.eq("status", statusFilter) : baseQ;
    return (await withSafeLimit(filteredQ, WARMUP_QUERY_SAFE_LIMIT)) as unknown as {
      data: WarmupGroup[] | null;
      error: { code?: string; message?: string } | null;
    };
  };

  const res = await runSelect(`${baseColumns}, origin`);
  if (
    res.error &&
    (res.error.code === "PGRST204" || res.error.code === "42703")
  ) {
    return await runSelect(baseColumns);
  }
  return res;
}

function isBlockedMetaStateForGroups(state?: MetaFsmState | string | null): boolean {
  if (!state) return false;
  return BLOCKED_GROUP_META_STATES.has(state as MetaFsmState);
}

async function loadActiveCampaignInstancesForGroups(clientId: string): Promise<Set<string>> {
  const active = new Set<string>();
  try {
    const { data: camps } = await supabaseAdmin
      .from("campaigns")
      .select("instance_name")
      .eq("client_id", clientId)
      .eq("status", "running");
    for (const row of (camps || []) as Array<{ instance_name?: string | null }>) {
      const n = String(row?.instance_name || "").trim().toLowerCase();
      if (n) active.add(n);
    }
  } catch {
    /* ignore */
  }
  try {
    const { data: followups } = await supabaseAdmin
      .from("followup_campaigns")
      .select("instance_name")
      .eq("client_id", clientId)
      .in("status", ["active", "running"]);
    for (const row of (followups || []) as Array<{ instance_name?: string | null }>) {
      const n = String(row?.instance_name || "").trim().toLowerCase();
      if (n) active.add(n);
    }
  } catch {
    /* ignore */
  }
  return active;
}

const DEFAULT_WHATSAPP_PROVIDERS = ["evolution", "evolution_go", "whatsapp_cloud"] as const;

function getGroupWhatsappProviders(): string[] {
  try {
    const fromMod = (channel as { WHATSAPP_PROVIDERS?: readonly string[] }).WHATSAPP_PROVIDERS;
    if (Array.isArray(fromMod) && fromMod.length > 0) return [...fromMod];
  } catch { /* mock parcial de @/lib/channel em testes */ }
  return [...DEFAULT_WHATSAPP_PROVIDERS];
}

function isGroupWhatsappProvider(provider: string | null | undefined): boolean {
  const raw = String(provider || "").trim().toLowerCase();
  if (!raw) return true;
  try {
    const checkIg = (channel as { isInstagramProvider?: (p: string | null | undefined) => boolean })
      .isInstagramProvider;
    if (typeof checkIg === "function" && checkIg(raw)) return false;
  } catch { /* mock parcial de @/lib/channel em testes */ }
  if (raw.startsWith("instagram")) return false;
  return getGroupWhatsappProviders().includes(raw);
}

interface GroupConnInfo {
  status: string;
  provider: string;
}

async function loadConnectionInfoMapForGroups(clientId: string): Promise<Map<string, GroupConnInfo>> {
  const map = new Map<string, GroupConnInfo>();
  try {
    const waProviders = getGroupWhatsappProviders();
    const baseQuery = supabaseAdmin
      .from("channel_connections")
      .select("instance_name, status, provider")
      .eq("client_id", clientId);
    const scopedQuery =
      typeof (baseQuery as unknown as { or?: unknown }).or === "function"
        ? baseQuery.or(`provider.is.null,provider.in.(${waProviders.join(",")})`)
        : baseQuery;
    const { data } = await scopedQuery;
    for (const row of (data || []) as Array<{
      instance_name?: string | null;
      status?: string | null;
      provider?: string | null;
    }>) {
      if (!isGroupWhatsappProvider(row?.provider)) continue;
      if (row?.instance_name) {
        map.set(String(row.instance_name), {
          status: String(row.status || "").trim().toLowerCase(),
          provider: String(row.provider || "").trim().toLowerCase(),
        });
      }
    }
  } catch {
    /* ignore */
  }
  return map;
}

function isConnOpenIfKnown(connMap: Map<string, GroupConnInfo>, instanceName: string): boolean {
  const info = connMap.get(instanceName);
  if (!info || !info.status) return true; // tabela sem linha para esta instância (ex.: testes legados)
  return info.status === "open" || info.status === "connected" || info.status === "connected_open";
}

function isInviteUnsupportedProvider(connMap: Map<string, GroupConnInfo>, instanceName: string): boolean {
  const provider = connMap.get(instanceName)?.provider;
  return provider === "evolution_go" || provider === "whatsapp_cloud";
}

function hasActiveCampaignForChip(
  activeCampaigns: Set<string>,
  instanceName: string
): boolean {
  const lower = instanceName.trim().toLowerCase();
  return activeCampaigns.has(lower);
}

const _groupReceivePending = new Map<string, number>();
const _groupReceiveLastFlushAt = new Map<string, number>();
const _groupReceiveTimers = new Map<string, ReturnType<typeof setTimeout>>();
const _groupReceiveQueue = new Map<string, Promise<void>>();
const _seenGroupMessageIds = new Set<string>();

export function resetGroupReceiveBufferForTests(): void {
  for (const timer of _groupReceiveTimers.values()) clearTimeout(timer);
  _groupReceiveTimers.clear();
  _groupReceivePending.clear();
  _groupReceiveLastFlushAt.clear();
  _groupReceiveQueue.clear();
  _seenGroupMessageIds.clear();
  _organicGroupChipCache.clear();
  _groupJidCache.clear();
  _lastPassiveReadPerGroup.clear();
  _lastWarmupGroupReadAt.clear();
  _lastInternalSwarmGroupPostAt.clear();
  _lastPassiveTouchPerChip.clear();
  _lastReactionPerChipGroup.clear();
  _lastGroupJoinPerChip.clear();
  _dailyGroupReactionsPerChip.clear();
  _dailyGroupLeavesPerChip.clear();
}

async function flushChipGroupReceive(clientId: string, instanceName: string): Promise<void> {
  const key = `${clientId}:${instanceName}`;
  const run = async () => {
    const pendingDelta = _groupReceivePending.get(key) || 0;
    if (pendingDelta <= 0) return;
    _groupReceivePending.delete(key);
    _groupReceiveLastFlushAt.set(key, Date.now());
    try {
      const { data: cfg } = await supabaseAdmin
        .from("whatsapp_warmup_configs")
        .select("received_today")
        .eq("client_id", clientId)
        .eq("instance_name", instanceName)
        .maybeSingle();

      if (!cfg) return;
      const nowIso = new Date().toISOString();
      const nextReceived = Math.max(0, Number(cfg.received_today || 0)) + pendingDelta;
      await supabaseAdmin
        .from("whatsapp_warmup_configs")
        .update({
          received_today: nextReceived,
          last_activity_at: nowIso,
          updated_at: nowIso,
        })
        .eq("client_id", clientId)
        .eq("instance_name", instanceName);
    } catch {
      /* atualização incremental best-effort */
    }
  };

  const prev = _groupReceiveQueue.get(key) || Promise.resolve();
  const next = prev.then(run, run);
  _groupReceiveQueue.set(key, next);
  await next;
}

/**
 * Contabiliza no `received_today` do chip mensagens reais recebidas em grupos
 * (de aquecimento ou orgânicos), deduplicando `messageId` repetido de webhooks e
 * consolidando rajadas em lote sem perder contagem.
 */
export async function recordChipGroupMessageReceived(
  clientId: string,
  instanceName: string,
  messageId?: string | null
): Promise<boolean> {
  if (!clientId || !instanceName) return false;
  if (messageId) {
    const dedupKey = `${instanceName}:${messageId}`;
    if (_seenGroupMessageIds.has(dedupKey)) return false;
    _seenGroupMessageIds.add(dedupKey);
    if (_seenGroupMessageIds.size > 500) {
      const oldest = _seenGroupMessageIds.values().next().value;
      if (oldest) _seenGroupMessageIds.delete(oldest);
    }
  }

  const key = `${clientId}:${instanceName}`;
  _groupReceivePending.set(key, (_groupReceivePending.get(key) || 0) + 1);

  const isTestEnv = process.env.VITEST === "true" || process.env.NODE_ENV === "test";
  const lastFlush = _groupReceiveLastFlushAt.get(key) || 0;
  const elapsed = Date.now() - lastFlush;

  if (isTestEnv || elapsed >= GROUP_RECEIVE_FLUSH_MS) {
    const existingTimer = _groupReceiveTimers.get(key);
    if (existingTimer) {
      clearTimeout(existingTimer);
      _groupReceiveTimers.delete(key);
    }
    await flushChipGroupReceive(clientId, instanceName);
    return true;
  }

  if (!_groupReceiveTimers.has(key)) {
    const delay = Math.max(200, GROUP_RECEIVE_FLUSH_MS - elapsed);
    const timer = setTimeout(() => {
      _groupReceiveTimers.delete(key);
      flushChipGroupReceive(clientId, instanceName).catch(() => { });
    }, delay);
    if (typeof (timer as { unref?: () => void }).unref === "function") {
      (timer as { unref: () => void }).unref();
    }
    _groupReceiveTimers.set(key, timer);
  }
  return true;
}

export function getDailyGroupJoinLimitForStage(stage?: number | null): number {
  const normalized = Math.max(1, Math.min(4, Math.floor(Number(stage) || 1)));
  if (normalized === 1) return 2;
  if (normalized === 2) return 3;
  return 4;
}

export interface GroupJoinPolicyInput {
  cfg: Partial<WarmupConfig>;
  totalJoined: number;
  joinedToday: number;
  lastJoinMs: number;
  flapCount24h: number;
  softRecovery: boolean;
  nowMs: number;
}

export interface GroupJoinPolicyResult {
  allowed: boolean;
  reason: string | null;
  maxTotal: number;
}

/**
 * Política anti-banimento de entrada em grupos por idade e saúde do chip.
 */
export function getGroupJoinPolicyForChip(input: GroupJoinPolicyInput): GroupJoinPolicyResult {
  const { cfg, totalJoined, joinedToday, lastJoinMs, flapCount24h, softRecovery, nowMs } = input;
  const days = Math.max(0, Math.floor(Number(cfg.days_active ?? 1)));

  if (days < GROUP_JOIN_MIN_AGE_DAYS) {
    return { allowed: false, reason: "chip_muito_novo", maxTotal: 0 };
  }

  let maxTotal: number;
  let minIntervalMs: number;
  if (days <= 7) {
    maxTotal = 2;
    minIntervalMs = 48 * 60 * 60 * 1000;
  } else if (days <= 14) {
    maxTotal = 5;
    minIntervalMs = 20 * 60 * 60 * 1000;
  } else {
    const configuredMax = Number(cfg.max_groups_per_chip ?? 10);
    maxTotal = Math.max(0, Math.min(Number.isFinite(configuredMax) ? Math.floor(configuredMax) : 10, GROUP_HARD_MAX_PER_CHIP));
    minIntervalMs = 20 * 60 * 60 * 1000;
  }

  if (flapCount24h > 0) {
    return { allowed: false, reason: "conexao_instavel", maxTotal };
  }
  if (softRecovery) {
    return { allowed: false, reason: "recuperacao_suave", maxTotal };
  }
  if (Number(cfg.health_score ?? 100) < GROUP_JOIN_MIN_HEALTH) {
    return { allowed: false, reason: "saude_baixa", maxTotal };
  }
  if (Number(cfg.error_count_today ?? 0) > 0) {
    return { allowed: false, reason: "erros_hoje", maxTotal };
  }
  if (totalJoined >= maxTotal) {
    return { allowed: false, reason: "limite_total", maxTotal };
  }
  if (joinedToday >= 1) {
    return { allowed: false, reason: "limite_diario", maxTotal };
  }
  if (lastJoinMs > 0 && nowMs - lastJoinMs < minIntervalMs) {
    return { allowed: false, reason: "intervalo_minimo", maxTotal };
  }

  return { allowed: true, reason: null, maxTotal };
}

/**
 * Calcula um horário diário determinístico (epoch ms em Brasília) para o chip
 * tentar entrar em grupo dentro de [startHour, endHour - 1), evitando rajadas no início da janela.
 */
export function computeDailyGroupJoinSlotMs(
  instanceName: string,
  dayKey: string,
  startHour: number,
  endHour: number,
  now = new Date()
): number {
  const validWindow =
    Number.isFinite(startHour) &&
    Number.isFinite(endHour) &&
    startHour >= 0 &&
    startHour <= 23 &&
    endHour > startHour &&
    endHour <= 24;
  const effStart = validWindow ? Math.floor(startHour) : 8;
  const effEndRaw = validWindow ? Math.floor(endHour) : 21;
  const effEnd = effEndRaw - effStart >= 2 ? effEndRaw - 1 : effEndRaw;
  const spanMinutes = Math.max(1, (effEnd - effStart) * 60);

  const resolvedDayKey = /^\d{4}-\d{2}-\d{2}$/.test(dayKey) ? dayKey : getBrazilDayKey(now);
  const brtMidnightMs = new Date(`${resolvedDayKey}T00:00:00-03:00`).getTime();
  const baseMidnightMs = Number.isFinite(brtMidnightMs) ? brtMidnightMs : now.getTime();

  let h = 2166136261;
  const seed = `${instanceName}:${resolvedDayKey}`;
  for (let i = 0; i < seed.length; i++) {
    h ^= seed.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  const offsetMin = (h >>> 0) % spanMinutes;
  return baseMidnightMs + (effStart * 60 + offsetMin) * 60 * 1000;
}

export function isExternalWarmupGroup(g: Partial<WarmupGroup>): boolean {
  return g.origin !== "internal_swarm" && !String(g.invite_code || "").startsWith("internal_");
}

/**
 * Escolhe o próximo grupo externo livre (sem nenhum chip da colmeia dentro),
 * priorizando pendentes e os mais antigos da fila.
 */
export function pickExternalGroupForChip(
  groups: WarmupGroup[],
  occupiedGroupIds: Set<string>
): WarmupGroup | null {
  const candidates = groups.filter(
    (g) =>
      isExternalWarmupGroup(g) &&
      (g.status === "pending" || g.status === "active") &&
      !occupiedGroupIds.has(g.id)
  );
  if (candidates.length === 0) return null;

  candidates.sort((a, b) => {
    const aPend = a.status === "pending" ? 0 : 1;
    const bPend = b.status === "pending" ? 0 : 1;
    if (aPend !== bPend) return aPend - bPend;
    const aTime = a.created_at ? new Date(a.created_at).getTime() : 0;
    const bTime = b.created_at ? new Date(b.created_at).getTime() : 0;
    return (Number.isFinite(aTime) ? aTime : 0) - (Number.isFinite(bTime) ? bTime : 0);
  });

  return candidates[0] ?? null;
}

/**
 * Avalia a prévia de um link de convite antes do chip entrar para evitar grupos-armadilha.
 */
export function evaluateGroupInvitePreview(
  info: { size?: number; announce?: boolean } | null | undefined
): { ok: boolean; status?: "full" | "restricted"; reason?: string; retryLater?: boolean } {
  if (!info) return { ok: false, retryLater: true };
  if (typeof info.size === "number" && info.size >= GROUP_PREVIEW_MAX_MEMBERS) {
    return { ok: false, status: "full", reason: "grupo_grande_demais" };
  }
  if (typeof info.size === "number" && info.size < GROUP_PREVIEW_MIN_MEMBERS) {
    return { ok: false, status: "restricted", reason: "grupo_pequeno_demais" };
  }
  if (info.announce === true) {
    return { ok: false, status: "restricted", reason: "somente_admins" };
  }
  return { ok: true };
}

export function getDailyGroupReactionCapForChip(daysActive: number): number {
  const days = Math.floor(Number(daysActive) || 0);
  if (days < PASSIVE_GROUP_LURKING_DAYS) return 0;
  if (days <= 14) return 3;
  if (days <= 30) return 6;
  return 10;
}

// Cache em memória de curta duração (60 segundos) para validação ultrarrápida no Webhook (<1ms)
interface GroupCacheItem {
  isWarmup: boolean;
  groupId?: string;
  clientId?: string;
  totalMessages?: number;
  totalReactions?: number;
  cachedAt: number;
}
const _groupJidCache = new Map<string, GroupCacheItem>();
const CACHE_TTL_MS = 60 * 1000;

// Anti-flood de reações: guarda timestamp da última reação enviada por chip/grupo
const _lastReactionPerChipGroup = new Map<string, number>();

/**
 * Expressões regulares para heurística de sentimentos zero-token em grupos pt-BR.
 */
const ZERO_TOKEN_HEURISTICS: Array<{ regex: RegExp; emojis: string[] }> = [
  {
    regex: /\b(bom dia|diaa+|bom diaa+|dia abençoado|ótimo dia)\b/i,
    emojis: ["👍", "☀️", "☕", "👋", "🙏"],
  },
  {
    regex: /\b(boa tarde|boa tardee+|ótima tarde)\b/i,
    emojis: ["👍", "☕", "👋"],
  },
  {
    regex: /\b(boa noite|boa noitee+|ótima noite|bom descanso)\b/i,
    emojis: ["🌙", "💤", "👍", "🙏"],
  },
  {
    regex: /\b(parab[eé]ns|felicidades|sucesso|meta batida|consegui|fechou|fechado|bora pra cima|pra cima)\b/i,
    emojis: ["👏", "🚀", "🎉", "💪", "🔥"],
  },
  {
    regex: /\b(kkk+|hahaha+|rsrs+|rs+|engraçado|morrendo de rir|kk)\b/i,
    emojis: ["😂", "🤣"],
  },
  {
    regex: /\b(obrigad[oa]|valeu|gratid[aã]o|am[eé]m|show|top|sensacional|muito bom|excelente)\b/i,
    emojis: ["🙏", "❤️", "👍", "🤝", "👏"],
  },
  {
    regex: /\b(link|not[ií]cia|olhem isso|vejam|dica|novidade)\b/i,
    emojis: ["💡", "👀", "👍"],
  },
];

/**
 * Extrai todos os códigos de convite válidos de uma string com múltiplos links de WhatsApp.
 */
export function parseGroupInviteCodes(
  rawInput: string
): Array<{ url: string; code: string }> {
  if (!rawInput || typeof rawInput !== "string") return [];

  const lines = rawInput
    .split(/[\r\n,;]+/)
    .map((l) => l.trim())
    .filter(Boolean);

  const seenCodes = new Set<string>();
  const results: Array<{ url: string; code: string }> = [];

  const linkRegex = /(?:https?:\/\/)?(?:chat\.whatsapp\.com\/)([a-zA-Z0-9_-]{20,26})/i;
  const bareCodeRegex = /^[a-zA-Z0-9_-]{20,26}$/;

  for (const item of lines) {
    let code: string | null = null;
    const match = item.match(linkRegex);

    if (match && match[1]) {
      code = match[1];
    } else if (bareCodeRegex.test(item)) {
      code = item;
    }

    if (code && !seenCodes.has(code)) {
      seenCodes.add(code);
      results.push({
        url: `https://chat.whatsapp.com/${code}`,
        code,
      });
    }
  }

  return results;
}

/**
 * Importa múltiplos links de grupos no banco e obtém metadados via Evolution API se houver instância ativa.
 */
export async function importWarmupGroups(
  clientId: string,
  rawInput: string,
  preferredInstance?: string
): Promise<{
  added: number;
  existing: number;
  totalParsed: number;
  errors: string[];
}> {
  const parsed = parseGroupInviteCodes(rawInput);
  if (parsed.length === 0) {
    return { added: 0, existing: 0, totalParsed: 0, errors: ["Nenhum link ou código de grupo válido encontrado."] };
  }

  let added = 0;
  let existing = 0;
  const errors: string[] = [];

  for (const { url, code } of parsed) {
    try {
      // 1. Verifica se já existe para este tenant
      const { data: existingGroup } = await supabaseAdmin
        .from("whatsapp_warmup_groups")
        .select("id, status")
        .eq("client_id", clientId)
        .eq("invite_code", code)
        .maybeSingle();

      if (existingGroup) {
        existing++;
        continue;
      }

      // 2. Consulta metadados do grupo na Evolution API (se houver instância ativa)
      let name: string | null = null;
      let description: string | null = null;
      let memberCount = 0;
      let groupJid: string | null = null;
      let initialStatus: "pending" | "active" | "full" | "invalid" = "pending";

      if (preferredInstance) {
        try {
          const info = await evolution.getGroupInviteInfo(code, preferredInstance);
          if (info) {
            name = info.subject || null;
            description = info.desc || null;
            memberCount = info.size || 0;
            if (info.id) {
              groupJid = info.id.includes("@g.us") ? info.id : `${info.id}@g.us`;
            }
            if (memberCount >= 1024) {
              initialStatus = "full";
            }
          }
        } catch {
          // Não fatal: salva como pendente para tentar entrar depois
        }
      }

      // 3. Salva no banco de dados
      const { error: insertError } = await supabaseAdmin
        .from("whatsapp_warmup_groups")
        .insert({
          client_id: clientId,
          invite_url: url,
          invite_code: code,
          group_jid: groupJid,
          name: name || `Grupo WhatsApp (${code.slice(0, 6)}...)`,
          description,
          member_count: memberCount,
          status: initialStatus,
        });

      if (insertError) {
        errors.push(`Erro ao salvar grupo ${code}: ${insertError.message}`);
      } else {
        added++;
        if (groupJid) {
          _groupJidCache.set(groupJid, {
            isWarmup: true,
            clientId,
            totalMessages: 0,
            totalReactions: 0,
            cachedAt: Date.now(),
          });
        }
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      errors.push(`Falha no processamento de ${code}: ${msg}`);
    }
  }

  return { added, existing, totalParsed: parsed.length, errors };
}

/**
 * Verifica se um JID pertence a um grupo de aquecimento registrado (com cache de alta performance).
 */
export async function isWarmupGroupJid(
  groupJid: string,
  clientId?: string
): Promise<{
  isWarmup: boolean;
  groupId?: string;
  clientId?: string;
  totalMessages?: number;
  totalReactions?: number;
}> {
  if (!groupJid || !groupJid.includes("@g.us")) {
    return { isWarmup: false };
  }

  const cached = _groupJidCache.get(groupJid);
  if (cached && Date.now() - cached.cachedAt < CACHE_TTL_MS) {
    if (!clientId || cached.clientId === clientId) {
      return {
        isWarmup: cached.isWarmup,
        groupId: cached.groupId,
        clientId: cached.clientId,
        totalMessages: cached.totalMessages,
        totalReactions: cached.totalReactions,
      };
    }
  }

  try {
    let query = supabaseAdmin
      .from("whatsapp_warmup_groups")
      .select("id, client_id, status, total_messages_received, total_reactions_sent")
      .eq("group_jid", groupJid);

    if (clientId) {
      query = query.eq("client_id", clientId);
    }

    const { data } = await query.maybeSingle();

    if (data) {
      const item: GroupCacheItem = {
        isWarmup: true,
        groupId: data.id,
        clientId: data.client_id,
        totalMessages: Number(data.total_messages_received || 0),
        totalReactions: Number(data.total_reactions_sent || 0),
        cachedAt: Date.now(),
      };
      _groupJidCache.set(groupJid, item);
      return {
        isWarmup: true,
        groupId: data.id,
        clientId: data.client_id,
        totalMessages: item.totalMessages,
        totalReactions: item.totalReactions,
      };
    }

    _groupJidCache.set(groupJid, {
      isWarmup: false,
      cachedAt: Date.now(),
    });
    return { isWarmup: false };
  } catch {
    return { isWarmup: false };
  }
}

/**
 * Processa mensagens recebidas de grupos no webhook via Camada Zero-Token.
 * 1. Simula leitura humana (ticks azuis).
 * 2. Avalia heurísticas de sentimentos para reações com emoji naturais.
 * 3. Atualiza contadores incrementais do grupo sem poluir o CRM.
 */
export async function processIncomingGroupMessage(params: {
  clientId: string;
  instanceName: string;
  groupJid: string;
  messageId: string;
  messageText: string;
  participant?: string;
  fromMe?: boolean;
}): Promise<{ handled: boolean; action?: string; reaction?: string }> {
  const { clientId, instanceName, groupJid, messageId, messageText, participant, fromMe } = params;

  if (fromMe) {
    return { handled: true, action: "ignored_from_me" };
  }

  const warmupCheck = await isWarmupGroupJid(groupJid, clientId);
  if (!warmupCheck.isWarmup) {
    return { handled: false };
  }

  const nowIso = new Date().toISOString();
  const nextMessagesCount = (warmupCheck.totalMessages || 0) + 1;
  const cachedEntry = _groupJidCache.get(groupJid);
  if (cachedEntry) {
    cachedEntry.totalMessages = nextMessagesCount;
  }

  // 1. Atualiza métricas do grupo (incrementando total_messages_received) e received_today do chip
  supabaseAdmin
    .from("whatsapp_warmup_groups")
    .update({
      total_messages_received: nextMessagesCount,
      last_activity_at: nowIso,
      updated_at: nowIso,
    })
    .eq("group_jid", groupJid)
    .then(() => { }, () => { });

  await recordChipGroupMessageReceived(clientId, instanceName, messageId);

  // Checa estado de segurança do chip (C5: MMZap rodando, quarentena, D2/D3/D4, S0/S1 ou lurking < 10 dias)
  let chipMmzapRunning = false;
  let chipInPassiveLurking = false;
  let chipHardBlocked = false;
  let chipDaysActive: number | null = null;
  try {
    const [{ data: chipCfg }, metaMap] = await Promise.all([
      supabaseAdmin
        .from("whatsapp_warmup_configs")
        .select("days_active, is_quarantined, career_mode, mmzap_browser_status, meta_fsm_state")
        .eq("client_id", clientId)
        .eq("instance_name", instanceName)
        .maybeSingle(),
      loadMetaChipStateMap(clientId).catch(() => ({} as Record<string, MetaChipState>)),
    ]);
    const typedCfg = chipCfg as Partial<WarmupConfig> | null;
    const metaState = metaMap[instanceName];
    const effectiveFsm = metaState?.fsmState || typedCfg?.meta_fsm_state;
    chipMmzapRunning = typedCfg?.mmzap_browser_status === "running";
    chipHardBlocked = Boolean(
      chipMmzapRunning ||
      typedCfg?.is_quarantined ||
      typedCfg?.career_mode === "rehab" ||
      metaState?.permanentlyBanned ||
      isBlockedMetaStateForGroups(effectiveFsm)
    );
    if (typeof typedCfg?.days_active === "number") {
      chipDaysActive = typedCfg.days_active;
      if (typedCfg.days_active < PASSIVE_GROUP_LURKING_DAYS) {
        chipInPassiveLurking = true;
      }
    }
  } catch {
    /* best-effort */
  }

  // Se MMZap estiver rodando ou chip estiver em D3/D4/quarentena, não dispara nenhuma stanza na Evolution!
  if (chipMmzapRunning) {
    return { handled: true, action: "read_passive" };
  }

  // 2. Leitura com marcação de tique azul humana (atraso orgânico + cooldown de 120s + fila persistente)
  const nowMs = Date.now();
  const readKey = `${instanceName}:${groupJid}`;
  const lastReadAt = _lastWarmupGroupReadAt.get(readKey) || 0;
  if (!chipHardBlocked && nowMs - lastReadAt >= WARMUP_GROUP_READ_COOLDOWN_MS) {
    _lastWarmupGroupReadAt.set(readKey, nowMs);
    pruneMapToLimit(_lastWarmupGroupReadAt, 3000);
    const readDelayMs =
      process.env.VITEST === "true" || process.env.NODE_ENV === "test"
        ? 10
        : sampleLogNormalMs(5500, 0.5, 2000, 22_000);
    const readAction = await enqueuePendingWarmupAction(clientId, {
      type: "read",
      dueAt: nowMs + readDelayMs,
      actorInstance: instanceName,
      peerInstance: groupJid,
      actorPhone: "",
      peerPhone: groupJid,
      targetJid: groupJid,
      messageId,
      delayMs: readDelayMs,
    }).catch(() => null);
    if (readAction?.id) {
      const t = setTimeout(() => {
        void claimAndRunPendingWarmupAction(clientId, readAction.id);
      }, readDelayMs);
      if (typeof (t as { unref?: () => void }).unref === "function") (t as { unref: () => void }).unref();
    } else {
      const t = setTimeout(() => {
        evolution
          .markMessageAsRead([{ remoteJid: groupJid, id: messageId, fromMe: false }], instanceName)
          .catch(() => { });
      }, readDelayMs);
      if (typeof (t as { unref?: () => void }).unref === "function") (t as { unref: () => void }).unref();
    }
  }

  // 3. Carência de 72h pós-entrada em grupos recém-ingressados + modo lurking passivo nos 10 primeiros dias
  let inNewJoinGrace = chipInPassiveLurking || chipHardBlocked;
  if (!inNewJoinGrace && warmupCheck.groupId) {
    try {
      const { data: memRow } = await supabaseAdmin
        .from("whatsapp_warmup_group_members")
        .select("joined_at, status")
        .eq("client_id", clientId)
        .eq("group_id", warmupCheck.groupId)
        .eq("instance_name", instanceName)
        .maybeSingle();

      if (memRow?.joined_at) {
        const joinedAgeMs = Date.now() - new Date(String(memRow.joined_at)).getTime();
        if (Number.isFinite(joinedAgeMs) && joinedAgeMs >= 0 && joinedAgeMs < 72 * 60 * 60 * 1000) {
          inNewJoinGrace = true;
        }
      }
    } catch { }
  }

  // 4. Heurística de Reação com Emoji (Zero-Token Tier + teto diário por idade)
  const antiFloodKey = `${instanceName}:${groupJid}`;
  const lastReaction = _lastReactionPerChipGroup.get(antiFloodKey) || 0;
  const cooldownPassed = Date.now() - lastReaction > 90 * 1000; // Mínimo de 90s entre reações no mesmo grupo
  const dailyReactionCap = chipDaysActive !== null ? getDailyGroupReactionCapForChip(chipDaysActive) : 10;

  let reactionChosen: string | null = null;
  const dayKey = getBrazilDayKey(new Date(nowMs));
  const dailyReactionKey = `${clientId}:${instanceName}:${dayKey}`;
  let sentReactionsToday = _dailyGroupReactionsPerChip.get(dailyReactionKey);

  if (!inNewJoinGrace && cooldownPassed && dailyReactionCap > 0 && messageText && messageText.trim()) {
    if (sentReactionsToday === undefined) {
      let seedCount = 0;
      try {
        const dayStartIso = new Date(`${dayKey}T00:00:00-03:00`).toISOString();
        const baseLogQ = supabaseAdmin
          .from("whatsapp_warmup_logs")
          .select("created_at")
          .eq("client_id", clientId)
          .eq("sender_instance", instanceName)
          .eq("action_type", "reaction");
        const scopedLogQ =
          typeof (baseLogQ as unknown as { gte?: (col: string, val: string) => unknown }).gte === "function"
            ? (baseLogQ as unknown as { gte: (col: string, val: string) => Promise<{ data?: Array<{ created_at?: string | null }> | null }> }).gte("created_at", dayStartIso)
            : (baseLogQ as unknown as Promise<{ data?: Array<{ created_at?: string | null }> | null }>);
        const { data: reactionRows } = await scopedLogQ;
        for (const r of reactionRows || []) {
          if (!r?.created_at || getBrazilDayKey(String(r.created_at)) === dayKey) {
            seedCount++;
          }
        }
      } catch {
        seedCount = 0;
      }
      sentReactionsToday = seedCount;
      _dailyGroupReactionsPerChip.set(dailyReactionKey, sentReactionsToday);
      pruneMapToLimit(_dailyGroupReactionsPerChip, 3000);
    }

    if (sentReactionsToday < dailyReactionCap) {
      const textLower = messageText.toLowerCase();

      for (const rule of ZERO_TOKEN_HEURISTICS) {
        if (rule.regex.test(textLower)) {
          // Probabilidade de 25% para simular comportamento humano casual
          if (Math.random() < 0.25) {
            const randomIndex = Math.floor(Math.random() * rule.emojis.length);
            reactionChosen = rule.emojis[randomIndex];
          }
          break;
        }
      }
    }
  }

  if (reactionChosen) {
    _lastReactionPerChipGroup.set(antiFloodKey, Date.now());
    _dailyGroupReactionsPerChip.set(dailyReactionKey, (sentReactionsToday || 0) + 1);
    pruneMapToLimit(_dailyGroupReactionsPerChip, 3000);
    const nextReactionsCount = (warmupCheck.totalReactions || 0) + 1;
    if (cachedEntry) {
      cachedEntry.totalReactions = nextReactionsCount;
    }

    // Dispara reação com delay orgânico persistida em fila de ações pendentes
    const delayMs =
      process.env.VITEST === "true" || process.env.NODE_ENV === "test"
        ? 15
        : Math.floor(Math.random() * 6000) + 3000;
    const reactAction = await enqueuePendingWarmupAction(clientId, {
      type: "react",
      dueAt: Date.now() + delayMs,
      actorInstance: instanceName,
      peerInstance: groupJid,
      actorPhone: "",
      peerPhone: groupJid,
      targetJid: groupJid,
      messageId,
      delayMs,
      emoji: reactionChosen,
      participant,
    }).catch(() => null);

    const reactTimer = setTimeout(async () => {
      try {
        if (reactAction?.id) {
          const ran = await claimAndRunPendingWarmupAction(clientId, reactAction.id);
          if (!ran) return;
        } else {
          await evolution.sendReaction(
            groupJid,
            messageId,
            reactionChosen!,
            instanceName,
            false,
            participant
          );
          await logWarmupAction({
            client_id: clientId,
            sender_instance: instanceName,
            receiver_instance: groupJid,
            message_text: `Reagiu com ${reactionChosen} a mensagem no grupo de aquecimento`,
            action_type: "reaction",
            details: { groupJid, participant, emoji: reactionChosen },
          });
        }

        let syncedReactionCount = nextReactionsCount;
        try {
          const { data: latestGroup } = await supabaseAdmin
            .from("whatsapp_warmup_groups")
            .select("total_reactions_sent")
            .eq("group_jid", groupJid)
            .maybeSingle();
          if (typeof latestGroup?.total_reactions_sent === "number") {
            syncedReactionCount = Math.max(nextReactionsCount, latestGroup.total_reactions_sent + 1);
          }
        } catch { }

        await supabaseAdmin
          .from("whatsapp_warmup_groups")
          .update({
            total_reactions_sent: syncedReactionCount,
            updated_at: new Date().toISOString(),
          })
          .eq("group_jid", groupJid);
      } catch { }
    }, delayMs);
    if (typeof (reactTimer as { unref?: () => void }).unref === "function") {
      (reactTimer as { unref: () => void }).unref();
    }

    return { handled: true, action: "reacted", reaction: reactionChosen };
  }

  return { handled: true, action: "read_passive" };
}

/**
 * Aproveita grupos orgânicos reais (não cadastrados em `whatsapp_warmup_groups`)
 * onde o chip já participa para gerar sinal passivo de leitura humana e receita de
 * tráfego Inbound sem nunca enviar mensagens no grupo e sem poluir o CRM.
 */
export async function processPassiveOrganicGroupMessage(params: {
  clientId: string;
  instanceName: string;
  groupJid: string;
  messageId: string;
  fromMe?: boolean;
}): Promise<{ handled: boolean; action: "ignored" | "read_scheduled" | "throttled" }> {
  const { clientId, instanceName, groupJid, messageId, fromMe } = params;
  if (fromMe || !groupJid || !groupJid.includes("@g.us") || !clientId || !instanceName) {
    return { handled: false, action: "ignored" };
  }

  const cacheKey = `${clientId}:${instanceName}`;
  const nowMs = Date.now();
  let chipInfo = _organicGroupChipCache.get(cacheKey);

  if (!chipInfo || nowMs - chipInfo.cachedAt > CACHE_TTL_MS) {
    try {
      const { data: cfg } = await supabaseAdmin
        .from("whatsapp_warmup_configs")
        .select("enabled, is_quarantined, enable_blue_ticks")
        .eq("client_id", clientId)
        .eq("instance_name", instanceName)
        .maybeSingle();

      const eligible = Boolean(
        cfg?.enabled && !cfg?.is_quarantined && cfg?.enable_blue_ticks !== false
      );
      chipInfo = { eligible, cachedAt: nowMs };
      _organicGroupChipCache.set(cacheKey, chipInfo);
    } catch {
      return { handled: false, action: "ignored" };
    }
  }

  if (!chipInfo.eligible) {
    return { handled: false, action: "ignored" };
  }

  await recordChipGroupMessageReceived(clientId, instanceName, messageId);

  const readKey = `${instanceName}:${groupJid}`;
  const lastRead = _lastPassiveReadPerGroup.get(readKey) || 0;
  if (nowMs - lastRead < PASSIVE_GROUP_READ_COOLDOWN_MS) {
    return { handled: true, action: "throttled" };
  }
  _lastPassiveReadPerGroup.set(readKey, nowMs);

  const delayMs =
    process.env.VITEST === "true" || process.env.NODE_ENV === "test"
      ? 10
      : 2500 + Math.floor(Math.random() * 6000);

  const readTimer = setTimeout(() => {
    Promise.resolve(
      evolution.markMessageAsRead([{ remoteJid: groupJid, id: messageId, fromMe: false }], instanceName),
    ).catch(() => { });
  }, delayMs);
  if (typeof (readTimer as { unref?: () => void }).unref === "function") {
    (readTimer as { unref: () => void }).unref();
  }

  // Atualiza last_activity_at no máximo a cada 3 minutos por chip para não sobrecarregar o banco
  const lastTouch = _lastPassiveTouchPerChip.get(cacheKey) || 0;
  if (nowMs - lastTouch >= PASSIVE_CHIP_TOUCH_COOLDOWN_MS) {
    _lastPassiveTouchPerChip.set(cacheKey, nowMs);
    supabaseAdmin
      .from("whatsapp_warmup_configs")
      .update({ last_activity_at: new Date(nowMs).toISOString() })
      .eq("client_id", clientId)
      .eq("instance_name", instanceName)
      .then(() => { }, () => { });
  }

  return { handled: true, action: "read_scheduled" };
}

/**
 * Classifica falhas definitivas ao tentar ingressar em um grupo via convite para
 * evitar tentativas repetidas contra links mortos/revogados na Evolution API.
 */
export function classifyGroupJoinError(errMsg: string): "full" | "invalid" | "restricted" | null {
  const msg = String(errMsg || "");
  if (!msg) return null;
  if (/\bfull\b|lotad[oa]|max.?participants|invite.?limit/i.test(msg)) return "full";
  if (/not.?authorized|restricted|admin.?only|permission/i.test(msg)) return "restricted";
  if (/invalid|revoked|expired|\b404\b|\b410\b|gone|not.?found|does.?not.?exist|bad.?invite/i.test(msg)) {
    return "invalid";
  }
  return null;
}

interface GroupMemberStats {
  occupiedGroupIds: Set<string>;
  totalJoinedByChip: Map<string, number>;
  joinedTodayByChip: Map<string, number>;
  lastJoinMsByChip: Map<string, number>;
}

function collectGroupMemberStats(
  members: Array<{ group_id?: string | null; instance_name?: string | null; status?: string | null; joined_at?: string | null }>,
  todayKey: string
): GroupMemberStats {
  const occupiedGroupIds = new Set<string>();
  const totalJoinedByChip = new Map<string, number>();
  const joinedTodayByChip = new Map<string, number>();
  const lastJoinMsByChip = new Map<string, number>();

  for (const m of members) {
    if (!m?.group_id || !m?.instance_name) continue;
    if (m.status === "joined" || m.status === "joining" || m.status === "pending") {
      occupiedGroupIds.add(m.group_id);
    }
    if (m.status === "joined") {
      totalJoinedByChip.set(
        m.instance_name,
        (totalJoinedByChip.get(m.instance_name) || 0) + 1
      );
      if (m.joined_at) {
        const joinedMs = new Date(String(m.joined_at)).getTime();
        if (Number.isFinite(joinedMs)) {
          const prev = lastJoinMsByChip.get(m.instance_name) || 0;
          if (joinedMs > prev) lastJoinMsByChip.set(m.instance_name, joinedMs);
        }
        if (getBrazilDayKey(String(m.joined_at)) === todayKey) {
          joinedTodayByChip.set(
            m.instance_name,
            (joinedTodayByChip.get(m.instance_name) || 0) + 1
          );
        }
      }
    }
  }

  return { occupiedGroupIds, totalJoinedByChip, joinedTodayByChip, lastJoinMsByChip };
}

interface ChipJoinEvaluation {
  eligible: boolean;
  reason: string | null;
  totalGroups: number;
  slotMs: number | null;
}

function evaluateChipForGroupJoin(params: {
  clientId: string;
  cfg: WarmupConfig;
  activeCampaigns: Set<string>;
  connInfoMap: Map<string, GroupConnInfo>;
  metaMap: Record<string, MetaChipState>;
  stats: GroupMemberStats;
  now: Date;
  todayKey: string;
}): ChipJoinEvaluation {
  const { clientId, cfg, activeCampaigns, connInfoMap, metaMap, stats, now, todayKey } = params;
  const nowMs = now.getTime();
  const chip = cfg.instance_name;
  const totalGroups = stats.totalJoinedByChip.get(chip) || 0;

  if (!cfg.enabled) {
    return { eligible: false, reason: "chip_pausado", totalGroups, slotMs: null };
  }
  if (cfg.is_quarantined) {
    return { eligible: false, reason: "em_quarentena", totalGroups, slotMs: null };
  }
  if (cfg.group_auto_join === false) {
    return { eligible: false, reason: "auto_join_desligado", totalGroups, slotMs: null };
  }
  if (cfg.mmzap_browser_status === "running") {
    return { eligible: false, reason: "mmzap_ativo", totalGroups, slotMs: null };
  }
  if (cfg.career_mode === "rehab") {
    return { eligible: false, reason: "em_reabilitacao", totalGroups, slotMs: null };
  }
  const metaState = metaMap[chip];
  const fsm = metaState?.fsmState || cfg.meta_fsm_state;
  if (cfg.permanently_banned || metaState?.permanentlyBanned) {
    return { eligible: false, reason: "banido", totalGroups, slotMs: null };
  }
  if (!isConnOpenIfKnown(connInfoMap, chip)) {
    return { eligible: false, reason: "desconectado", totalGroups, slotMs: null };
  }
  if (hasActiveCampaignForChip(activeCampaigns, chip)) {
    return { eligible: false, reason: "campanha_ativa", totalGroups, slotMs: null };
  }
  if (isBlockedMetaStateForGroups(fsm)) {
    return { eligible: false, reason: "estado_meta_bloqueado", totalGroups, slotMs: null };
  }
  if (isInviteUnsupportedProvider(connInfoMap, chip)) {
    return { eligible: false, reason: "provedor_sem_suporte_a_convite", totalGroups, slotMs: null };
  }

  const joinedToday = stats.joinedTodayByChip.get(chip) || 0;
  const lastJoinMs = Math.max(
    stats.lastJoinMsByChip.get(chip) || 0,
    _lastGroupJoinPerChip.get(`${clientId}:${chip}`) || 0
  );
  const policy = getGroupJoinPolicyForChip({
    cfg,
    totalJoined: totalGroups,
    joinedToday,
    lastJoinMs,
    flapCount24h: getRecentSocketFlapCount(clientId, chip, nowMs),
    softRecovery: isChipInSoftRecovery(cfg, null, nowMs),
    nowMs,
  });

  const startH = cfg.allowed_start_hour ?? 8;
  const endH = cfg.allowed_end_hour ?? 21;
  const slotMs = computeDailyGroupJoinSlotMs(chip, todayKey, startH, endH, now);

  if (!policy.allowed) {
    return { eligible: false, reason: policy.reason, totalGroups, slotMs };
  }
  if (!isWithinOperatingHours(startH, endH, now)) {
    return { eligible: false, reason: "fora_do_horario", totalGroups, slotMs };
  }
  if (nowMs < slotMs) {
    return { eligible: false, reason: "aguardando_horario", totalGroups, slotMs };
  }

  return { eligible: true, reason: null, totalGroups, slotMs };
}

/**
 * Fila de entrada cadenciada anti-banimento:
 * - Só 1 chip da colmeia por grupo externo (evita correlação entre contas)
 * - Respeita idade do chip (bloqueia <= 3d), saúde, flaps, soft recovery e horário sorteado por chip/dia
 * - Pré-valida convite via `getGroupInviteInfo` antes de entrar
 * - Máximo 1 adesão por execução (`MAX_JOINS_PER_RUN = 1`)
 */
export async function syncGroupMembershipForChips(
  clientId: string
): Promise<{ joinedCount: number; errors: string[] }> {
  let joinedCount = 0;
  const errors: string[] = [];

  try {
    const now = new Date();
    const nowMs = now.getTime();
    const todayKey = getBrazilDayKey(now);

    const [{ data: allConfigs }, activeCampaigns, connInfoMap, metaMap] = await Promise.all([
      withSafeLimit(
        supabaseAdmin
          .from("whatsapp_warmup_configs")
          .select(WARMUP_GROUP_SYNC_CONFIG_COLUMNS)
          .eq("client_id", clientId),
        WARMUP_QUERY_SAFE_LIMIT
      ),
      loadActiveCampaignInstancesForGroups(clientId),
      loadConnectionInfoMapForGroups(clientId),
      loadMetaChipStateMap(clientId).catch(() => ({} as Record<string, MetaChipState>)),
    ]);

    const activeConfigs = ((allConfigs || []) as WarmupConfig[]).filter(
      (c) => c.enabled === true && !c.is_quarantined
    );
    if (activeConfigs.length === 0) {
      return { joinedCount: 0, errors: ["Nenhum chip ativo elegível para entrada em grupos."] };
    }

    const [{ data: allGroups }, { data: existingMembers }] = await Promise.all([
      fetchWarmupGroupsForClient(clientId, WARMUP_GROUP_SYNC_COLUMNS),
      withSafeLimit(
        supabaseAdmin
          .from("whatsapp_warmup_group_members")
          .select("group_id, instance_name, status, joined_at")
          .eq("client_id", clientId),
        WARMUP_MEMBERS_QUERY_SAFE_LIMIT
      ),
    ]);

    const externalGroups = ((allGroups || []) as WarmupGroup[]).filter(
      (g) => isExternalWarmupGroup(g) && (g.status === "pending" || g.status === "active")
    );
    if (externalGroups.length === 0) {
      return { joinedCount: 0, errors: [] };
    }

    const stats = collectGroupMemberStats(
      (existingMembers || []) as Array<{
        group_id?: string | null;
        instance_name?: string | null;
        status?: string | null;
        joined_at?: string | null;
      }>,
      todayKey
    );

    const prioritizedChips = [...activeConfigs].sort((a, b) => {
      const stageDiff = Number(a.stage ?? 1) - Number(b.stage ?? 1);
      if (stageDiff !== 0) return stageDiff;
      return (stats.totalJoinedByChip.get(a.instance_name) || 0) - (stats.totalJoinedByChip.get(b.instance_name) || 0);
    });

    const MAX_JOINS_PER_RUN = 1;
    const unsupportedLogged = new Set<string>();

    for (const chipCfg of prioritizedChips) {
      if (joinedCount >= MAX_JOINS_PER_RUN) break;
      const chip = chipCfg.instance_name;

      const evalRes = evaluateChipForGroupJoin({
        clientId,
        cfg: chipCfg,
        activeCampaigns,
        connInfoMap,
        metaMap,
        stats,
        now,
        todayKey,
      });

      if (!evalRes.eligible) {
        if (evalRes.reason === "provedor_sem_suporte_a_convite" && !unsupportedLogged.has(chip)) {
          unsupportedLogged.add(chip);
          errors.push(`Chip ${chip} ignorado: provedor_sem_suporte_a_convite`);
        }
        continue;
      }

      let previewAttemptsForChip = 0;
      while (previewAttemptsForChip < 2 && joinedCount < MAX_JOINS_PER_RUN) {
        const group = pickExternalGroupForChip(externalGroups, stats.occupiedGroupIds);
        if (!group) break;

        if (typeof evolution.getGroupInviteInfo === "function") {
          let info: { size?: number; announce?: boolean } | null = null;
          try {
            info = await evolution.getGroupInviteInfo(group.invite_code, chip);
          } catch {
            info = null;
          }
          const preview = evaluateGroupInvitePreview(info);
          if (!preview.ok) {
            if (preview.retryLater) {
              break;
            }
            const nextStatus = preview.status || "restricted";
            const reasonText = `preview:${preview.reason || nextStatus}`;
            group.status = nextStatus;
            group.last_error = reasonText;
            await supabaseAdmin
              .from("whatsapp_warmup_groups")
              .update({
                status: nextStatus,
                last_error: reasonText,
                updated_at: new Date(nowMs).toISOString(),
              })
              .eq("id", group.id);
            await logWarmupAction({
              client_id: clientId,
              sender_instance: chip,
              receiver_instance: group.name || group.invite_code,
              message_text: `⊘ Grupo descartado na prévia (${nextStatus} — ${preview.reason})`,
              action_type: "system",
            });
            previewAttemptsForChip++;
            continue;
          }
        }

        try {
          const joinRes = await evolution.acceptGroupInvite(group.invite_code, chip);

          if (joinRes.success) {
            const groupJid = joinRes.groupJid || group.group_jid;

            await supabaseAdmin.from("whatsapp_warmup_group_members").upsert(
              {
                client_id: clientId,
                group_id: group.id,
                instance_name: chip,
                status: "joined",
                joined_at: new Date(nowMs).toISOString(),
              },
              { onConflict: "group_id,instance_name" }
            );

            if (groupJid && (!group.group_jid || group.status !== "active")) {
              await supabaseAdmin
                .from("whatsapp_warmup_groups")
                .update({
                  group_jid: groupJid,
                  status: "active",
                  updated_at: new Date(nowMs).toISOString(),
                })
                .eq("id", group.id);

              _groupJidCache.set(groupJid, {
                isWarmup: true,
                groupId: group.id,
                clientId,
                totalMessages: group.total_messages_received || 0,
                totalReactions: group.total_reactions_sent || 0,
                cachedAt: nowMs,
              });
            }

            await logWarmupAction({
              client_id: clientId,
              sender_instance: chip,
              receiver_instance: group.name || group.invite_code,
              message_text: `🤝 Chip ${chip} ingressou em modo lurking passivo (10 dias) no grupo: "${group.name || group.invite_code}"`,
              action_type: "system",
            });

            joinedCount++;
            stats.occupiedGroupIds.add(group.id);
            stats.totalJoinedByChip.set(chip, evalRes.totalGroups + 1);
            stats.joinedTodayByChip.set(chip, (stats.joinedTodayByChip.get(chip) || 0) + 1);
            _lastGroupJoinPerChip.set(`${clientId}:${chip}`, nowMs);
            pruneMapToLimit(_lastGroupJoinPerChip, 2000);
            break;
          }

          const errMsg = joinRes.error || "Não foi possível entrar no grupo";
          const terminalStatus = classifyGroupJoinError(errMsg);
          errors.push(`Chip ${chip} não conseguiu entrar no grupo ${group.invite_code}: ${errMsg}`);
          if (terminalStatus) {
            group.status = terminalStatus;
            group.last_error = errMsg.slice(0, 300);
            await supabaseAdmin
              .from("whatsapp_warmup_groups")
              .update({
                status: terminalStatus,
                last_error: errMsg.slice(0, 300),
                updated_at: new Date(nowMs).toISOString(),
              })
              .eq("id", group.id);
            await logWarmupAction({
              client_id: clientId,
              sender_instance: chip,
              receiver_instance: group.name || group.invite_code,
              message_text: `⊘ Link de grupo marcado como "${terminalStatus}" (${group.invite_code}): ${errMsg.slice(0, 140)}`,
              action_type: "system",
            });
          }
          break;
        } catch (err: unknown) {
          const msg = err instanceof Error ? err.message : String(err);
          errors.push(`Erro ao ingressar ${chip}: ${msg}`);
          break;
        }
      }
    }
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    errors.push(`Erro geral na sincronização de grupos: ${msg}`);
  }

  return { joinedCount, errors };
}

export interface GroupJoinQueueSummary {
  pendingLinks: number;
  activeGroups: number;
  discarded: Array<{ id: string; name: string | null; status: string; reason: string | null }>;
  chips: Array<{
    instance_name: string;
    eligible: boolean;
    reason: string | null;
    days_active: number;
    total_groups: number;
    next_slot_at: string | null;
  }>;
  autoJoinOff: string[];
}

/**
 * Monta o resumo da fila de entrada de grupos (sem chamar a Evolution API).
 */
export async function buildGroupJoinQueueSummary(
  clientId: string,
  nowMs = Date.now()
): Promise<GroupJoinQueueSummary> {
  const now = new Date(nowMs);
  const todayKey = getBrazilDayKey(now);

  const [{ data: allConfigs }, activeCampaigns, connInfoMap, metaMap, { data: allGroups }, { data: existingMembers }] =
    await Promise.all([
      withSafeLimit(
        supabaseAdmin
          .from("whatsapp_warmup_configs")
          .select(WARMUP_GROUP_SYNC_CONFIG_COLUMNS)
          .eq("client_id", clientId),
        WARMUP_QUERY_SAFE_LIMIT
      ),
      loadActiveCampaignInstancesForGroups(clientId),
      loadConnectionInfoMapForGroups(clientId),
      loadMetaChipStateMap(clientId).catch(() => ({} as Record<string, MetaChipState>)),
      fetchWarmupGroupsForClient(clientId, WARMUP_GROUP_SUMMARY_COLUMNS),
      withSafeLimit(
        supabaseAdmin
          .from("whatsapp_warmup_group_members")
          .select("group_id, instance_name, status, joined_at")
          .eq("client_id", clientId),
        WARMUP_MEMBERS_QUERY_SAFE_LIMIT
      ),
    ]);

  const externalGroups = ((allGroups || []) as WarmupGroup[]).filter(isExternalWarmupGroup);
  const pendingLinks = externalGroups.filter((g) => g.status === "pending").length;
  const activeGroups = externalGroups.filter((g) => g.status === "active").length;
  const discarded = externalGroups
    .filter((g) => g.status === "invalid" || g.status === "full" || g.status === "restricted" || g.status === "left")
    .slice(0, 50)
    .map((g) => ({
      id: g.id,
      name: g.name ?? null,
      status: g.status,
      reason: g.last_error ?? null,
    }));

  const stats = collectGroupMemberStats(
    (existingMembers || []) as Array<{
      group_id?: string | null;
      instance_name?: string | null;
      status?: string | null;
      joined_at?: string | null;
    }>,
    todayKey
  );

  const configs = (allConfigs || []) as WarmupConfig[];
  const autoJoinOff = configs
    .filter((c) => c.group_auto_join === false)
    .map((c) => c.instance_name);

  const chips = configs.map((cfg) => {
    const ev = evaluateChipForGroupJoin({
      clientId,
      cfg,
      activeCampaigns,
      connInfoMap,
      metaMap,
      stats,
      now,
      todayKey,
    });
    return {
      instance_name: cfg.instance_name,
      eligible: ev.eligible,
      reason: ev.reason,
      days_active: Math.max(0, Math.floor(Number(cfg.days_active ?? 1))),
      total_groups: ev.totalGroups,
      next_slot_at: ev.slotMs !== null ? new Date(ev.slotMs).toISOString() : null,
    };
  });

  return {
    pendingLinks,
    activeGroups,
    discarded,
    chips,
    autoJoinOff,
  };
}

/**
 * Hidratação Automática de Perfil (Anti-Ban Nível 1 — A1 + C1 + C5):
 * - Bloqueia fora do horário operacional, durante MMZap, campanha ativa ou em S0/S1/D2/D3/D4/quarentena;
 * - Define configurações seguras (`groupsIgnore: false, alwaysOnline: false`), recado e foto de perfil;
 * - NÃO chama `evolution.sendStatus` (removido por C1: evita HTTP 400 / flood de Stories).
 */
export async function hydrateChipProfile(
  clientId: string,
  instanceName: string
): Promise<{ success: boolean; error?: string }> {
  try {
    const now = new Date();
    const [{ data: chipCfgRaw }, activeCampaigns, metaMap] = await Promise.all([
      supabaseAdmin
        .from("whatsapp_warmup_configs")
        .select(WARMUP_GROUP_HYDRATE_CONFIG_COLUMNS)
        .eq("client_id", clientId)
        .eq("instance_name", instanceName)
        .maybeSingle(),
      loadActiveCampaignInstancesForGroups(clientId),
      loadMetaChipStateMap(clientId).catch(() => ({} as Record<string, MetaChipState>)),
    ]);

    const chipCfg = chipCfgRaw as Partial<WarmupConfig> | null;
    const metaState = metaMap[instanceName];
    const effectiveFsm = metaState?.fsmState || chipCfg?.meta_fsm_state;

    if (chipCfg?.is_quarantined || chipCfg?.career_mode === "rehab" || chipCfg?.permanently_banned) {
      return { success: false, error: "chip_blocked_quarantine_or_rehab" };
    }
    if (metaState?.permanentlyBanned || isBlockedMetaStateForGroups(effectiveFsm)) {
      return { success: false, error: `chip_blocked_meta_state:${effectiveFsm || "blocked"}` };
    }
    if (chipCfg?.mmzap_browser_status === "running") {
      return { success: false, error: "mmzap_running" };
    }
    if (hasActiveCampaignForChip(activeCampaigns, instanceName)) {
      return { success: false, error: "active_campaign_running" };
    }

    const startH = chipCfg?.allowed_start_hour ?? 8;
    const endH = chipCfg?.allowed_end_hour ?? 21;
    if (!isWithinOperatingHours(startH, endH, now)) {
      return { success: false, error: "outside_operating_hours" };
    }

    const defaultStatuses = [
      "Atendimento comercial e consultoria",
      "Disponível para contato",
      "Foco em resultados e eficiência",
      "Conectado via WhatsApp",
      "Consultoria e soluções digitais",
      "Atendimento de segunda a sexta",
    ];
    const pickedStatus = defaultStatuses[Math.floor(Math.random() * defaultStatuses.length)];

    if (typeof (evolution as { setSettings?: unknown }).setSettings === "function") {
      await evolution.setSettings(instanceName, { groupsIgnore: false, alwaysOnline: false }).catch(() => { });
    }
    await evolution.updateProfileStatus(pickedStatus, instanceName).catch(() => { });

    // Foto de perfil Dia-0 automática (se pool global configurado e chip estiver sem foto)
    let avatarUpdated = false;
    try {
      const { getGlobalWarmupSettings } = await import("./warmup-config-service");
      const globalCfg = await getGlobalWarmupSettings(clientId);
      const avatarUrls = String(globalCfg.default_profile_avatar_urls || "")
        .split(/[\n,]/)
        .map((u) => u.trim())
        .filter((u) => /^https:\/\/[^\s]+$/i.test(u));

      if (
        avatarUrls.length > 0 &&
        typeof (evolution as { updateProfilePicture?: unknown }).updateProfilePicture === "function"
      ) {
        let hasExistingPhoto = false;
        try {
          const cleanPhone = String(chipCfg?.phone_number || "").replace(/\D/g, "");
          if (cleanPhone && typeof (evolution as { fetchProfilePicture?: unknown }).fetchProfilePicture === "function") {
            const pic = await evolution.fetchProfilePicture(cleanPhone, instanceName).catch(() => null);
            hasExistingPhoto = Boolean(pic);
          }
        } catch {
          /* ignore */
        }

        if (!hasExistingPhoto) {
          const pickedAvatar = avatarUrls[Math.floor(Math.random() * avatarUrls.length)];
          avatarUpdated = await (
            evolution as { updateProfilePicture: (url: string, inst?: string) => Promise<boolean> }
          )
            .updateProfilePicture(pickedAvatar, instanceName)
            .catch(() => false);
        }
      }
    } catch {
      /* fail-open */
    }

    // C1: `evolution.sendStatus` REMOVIDO de `hydrateChipProfile` (Stories só rodam via `runIsolatedStatusPost` em S3+ com peers válidos!)
    await supabaseAdmin
      .from("whatsapp_warmup_configs")
      .update({
        profile_hydrated: true,
        updated_at: now.toISOString(),
      })
      .eq("instance_name", instanceName)
      .eq("client_id", clientId);

    await logWarmupAction({
      client_id: clientId,
      sender_instance: instanceName,
      receiver_instance: "profile_hydration",
      message_text: `✨ Perfil hidratado automaticamente: Recado "${pickedStatus}"${avatarUpdated ? " e foto de perfil" : ""} (sem Story no Dia 0).`,
      action_type: "system",
    });

    await auditChipDay0Hygiene(clientId, instanceName);

    return { success: true };
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    return { success: false, error: msg };
  }
}

/**
 * Auditoria Dia-0 (higiene do número e proxy): verifica foto de perfil e país do proxy.
 * Loga alertas quando há pendências ou marca como resolvido ("✓ Auditoria Dia-0 OK")
 * para limpar avisos antigos automaticamente na interface.
 */
export async function auditChipDay0Hygiene(
  clientId: string,
  instanceName: string,
  opts?: { forceInTests?: boolean }
): Promise<{ ok: boolean; warnings: string[] }> {
  const warnings: string[] = [];
  if (!opts?.forceInTests && (process.env.VITEST === "true" || process.env.NODE_ENV === "test")) {
    return { ok: true, warnings };
  }

  try {
    const { data: chipRow } = await supabaseAdmin
      .from("whatsapp_warmup_configs")
      .select("phone_number")
      .eq("client_id", clientId)
      .eq("instance_name", instanceName)
      .maybeSingle();

    const phone = chipRow?.phone_number ? String(chipRow.phone_number).replace(/\D/g, "") : "";
    if (phone && typeof (evolution as { fetchProfilePicture?: unknown }).fetchProfilePicture === "function") {
      const picUrl = await evolution.fetchProfilePicture(phone, instanceName).catch(() => null);
      if (!picUrl) {
        warnings.push("chip sem foto de perfil configurada no WhatsApp (adicione uma foto antes de prospectar)");
      }
    }
  } catch { }

  try {
    if (typeof (evolution as { findProxy?: unknown }).findProxy === "function") {
      const pr: { enabled?: boolean; host?: string | null } | null = await evolution
        .findProxy(instanceName)
        .catch(() => null);
      if (pr?.enabled && pr.host) {
        const cleanHost = String(pr.host).trim().toLowerCase();
        // Verifica SEMPRE país real (BR) e ASN/hosting via ip-api (cache 6h), inclusive para hosts no proxy_pool
        const geoRes = await checkProxyIpIntel(cleanHost, { forceInTests: opts?.forceInTests });
        if (geoRes?.countryCode && geoRes.countryCode !== "BR") {
          warnings.push(
            `proxy estrangeiro (${geoRes.country || geoRes.countryCode}) em chip +55 — recomendado proxy BR ou conexão direta`
          );
        }
        if (geoRes?.hosting) {
          warnings.push(
            `proxy em servidor datacenter/ASN (${geoRes.isp || pr.host}) — risco elevado de flapping e bloqueio 401; prefira IP residencial/4G`
          );
        }
      }
    }
  } catch { }

  if (warnings.length > 0) {
    await logWarmupAction({
      client_id: clientId,
      sender_instance: instanceName,
      receiver_instance: "day0_hygiene",
      message_text: `⚠️ Auditoria Dia-0 (${instanceName}): ${warnings.join(" | ")}.`,
      action_type: "system",
    });
    return { ok: false, warnings };
  }

  await logWarmupAction({
    client_id: clientId,
    sender_instance: instanceName,
    receiver_instance: "day0_hygiene",
    message_text: `✓ Auditoria Dia-0 OK (${instanceName}): foto de perfil e proxy validados.`,
    action_type: "system",
  });
  return { ok: true, warnings: [] };
}

/**
 * Extrai avisos pendentes de Auditoria Dia-0 a partir dos logs (mais recentes primeiro).
 * Um registro recente marcado com "✓" / "Auditoria Dia-0 OK" limpa avisos anteriores da instância.
 */
export function extractDay0WarningsByInstance(
  logs: Array<{ receiver_instance?: string | null; sender_instance?: string | null; message_text?: string | null }>
): Map<string, string[]> {
  const map = new Map<string, string[]>();
  for (const log of logs) {
    if (log?.receiver_instance !== "day0_hygiene" || !log?.sender_instance) continue;
    if (map.has(log.sender_instance)) continue;
    const raw = String(log.message_text || "").trim();
    if (/^[✓✔]|Auditoria Dia-0 OK/i.test(raw)) {
      map.set(log.sender_instance, []);
      continue;
    }
    const cleaned = raw
      .replace(/^⚠️?\s*Auditoria Dia-0\s*\([^)]*\):\s*/i, "")
      .replace(/\.$/, "")
      .trim();
    if (!cleaned) continue;
    const parts = cleaned.split(/\s*\|\s*/).map((s) => s.trim()).filter(Boolean);
    if (parts.length > 0) map.set(log.sender_instance, parts);
  }
  return map;
}

export interface ProxyIpIntel {
  countryCode: string | null;
  country: string | null;
  hosting: boolean;
  isp: string | null;
  checkedAt: number;
}

const _proxyIntelCache = new Map<string, ProxyIpIntel>();
const PROXY_INTEL_TTL_MS = 6 * 60 * 60 * 1000;

export function resetProxyIntelCacheForTests(): void {
  _proxyIntelCache.clear();
}

/**
 * Verifica reputação geográfica e ASN de um host de proxy (com cache em RAM de 6h).
 */
export async function checkProxyIpIntel(
  host: string,
  opts?: { forceInTests?: boolean }
): Promise<ProxyIpIntel | null> {
  const cleanHost = String(host || "").trim().toLowerCase();
  if (!cleanHost) return null;

  const now = Date.now();
  const cached = _proxyIntelCache.get(cleanHost);
  if (cached && now - cached.checkedAt < PROXY_INTEL_TTL_MS) {
    return cached;
  }

  if (!opts?.forceInTests && (process.env.VITEST === "true" || process.env.NODE_ENV === "test")) {
    return null;
  }

  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 2500);
    const geoRes = (await fetch(
      `http://ip-api.com/json/${encodeURIComponent(cleanHost)}?fields=status,countryCode,country,hosting,isp`,
      { signal: ctrl.signal }
    )
      .then((r) => r.json())
      .catch(() => null)) as {
        status?: string;
        countryCode?: string;
        country?: string;
        hosting?: boolean;
        isp?: string;
      } | null;
    clearTimeout(timer);

    if (geoRes?.status === "success") {
      const entry: ProxyIpIntel = {
        countryCode: geoRes.countryCode ? String(geoRes.countryCode) : null,
        country: geoRes.country ? String(geoRes.country) : null,
        hosting: Boolean(geoRes.hosting),
        isp: geoRes.isp ? String(geoRes.isp) : null,
        checkedAt: now,
      };
      pruneMapToLimit(_proxyIntelCache, 500);
      _proxyIntelCache.set(cleanHost, entry);
      return entry;
    }
  } catch { }
  return null;
}

/**
 * Sinaliza grupos silenciosos há > 72h que não estão gerando aquecimento passivo real.
 */
export function isWarmupGroupDead(
  group: Pick<WarmupGroup, "status" | "last_activity_at" | "created_at" | "total_messages_received">,
  nowMs = Date.now(),
  deadHours = 72
): boolean {
  if (!group || group.status !== "active") return false;
  const thresholdMs = Math.max(1, deadHours) * 60 * 60 * 1000;
  if (group.last_activity_at) {
    const lastMs = new Date(group.last_activity_at).getTime();
    return Number.isFinite(lastMs) && nowMs - lastMs > thresholdMs;
  }
  if (group.created_at && (group.total_messages_received || 0) === 0) {
    const createdMs = new Date(group.created_at).getTime();
    return Number.isFinite(createdMs) && nowMs - createdMs > thresholdMs;
  }
  return false;
}

const INTERNAL_GROUP_SUBJECTS = [
  "Comunidade Empreendedores BR",
  "Networking & Negócios Locais",
  "Grupo Dicas do Dia",
  "Troca de Ideias & Café",
  "Rotina & Produtividade",
  "Café com Empreendedores",
  "Agenda & Projetos da Semana",
  "Resenha de Negócios",
];

function pickTimeCoherentGroupLine(date: Date): string {
  const hour = getBrazilHour(date);
  if (hour >= 6 && hour < 12) {
    const morningLines = [
      "Bom dia pessoal! Tudo tranquilo por aí hoje?",
      "Bom dia turma, café já tá na mão por aqui ☕",
      "Ótima manhã pra todos! Como começou o dia por aí?",
      "Bom dia galera, foco total nas entregas de hoje!",
    ];
    return morningLines[Math.floor(Math.random() * morningLines.length)];
  }
  if (hour >= 12 && hour < 18) {
    const afternoonLines = [
      "Boa tarde galera, semana corrida mas produtiva!",
      "Passando só pra desejar uma excelente tarde pra turma!",
      "Boa tarde pessoal! Alguém já garantiu o café da tarde? ☕",
      "Tarde bem movimentada por aqui, tudo fluindo bem aí?",
    ];
    return afternoonLines[Math.floor(Math.random() * afternoonLines.length)];
  }
  const eveningLines = [
    "Boa noite turma! Fechando as últimas pendências do dia por aqui.",
    "Boa noite pessoal, dia puxado mas valeu a pena!",
    "Alguém aí acompanhou as novidades de hoje?",
    "Excelente noite de descanso pra todos por aqui!",
  ];
  return eveningLines[Math.floor(Math.random() * eveningLines.length)];
}

/**
 * Descobre grupos em que o chip já participa via Evolution `fetchAllGroups`,
 * registrando-os como grupos de aquecimento para leitura/reação sem depender de links manuais.
 */
export async function discoverExistingGroupsForChip(
  clientId: string,
  instanceName: string
): Promise<{ discovered: number; errors: string[] }> {
  const errors: string[] = [];
  let discovered = 0;
  if (!clientId || !instanceName) return { discovered: 0, errors };

  try {
    const fetched = await evolution.fetchAllGroups(instanceName, false);
    if (!Array.isArray(fetched) || fetched.length === 0) return { discovered: 0, errors };

    const { data: existingGroups } = await supabaseAdmin
      .from("whatsapp_warmup_groups")
      .select("id, group_jid")
      .eq("client_id", clientId);

    const groupIdByJid = new Map<string, string>();
    for (const row of existingGroups || []) {
      if (row?.group_jid && row?.id) groupIdByJid.set(String(row.group_jid), String(row.id));
    }

    const nowIso = new Date().toISOString();
    for (const g of fetched.slice(0, 15)) {
      if (!g?.id || !g.id.includes("@g.us")) continue;
      if (g.restrict || g.announce) continue;

      let groupId = groupIdByJid.get(g.id);
      if (!groupId) {
        const pseudoCode = `discovered_${g.id.replace(/[^a-z0-9]/gi, "").slice(0, 24)}`;
        const insertPayload: Record<string, unknown> = {
          client_id: clientId,
          invite_url: `https://chat.whatsapp.com/${pseudoCode}`,
          invite_code: pseudoCode,
          group_jid: g.id,
          name: g.subject || "Grupo Descoberto",
          member_count: g.size || 2,
          status: "active",
          origin: "external",
          last_activity_at: nowIso,
          updated_at: nowIso,
        };
        let { data: inserted, error: insErr } = await supabaseAdmin
          .from("whatsapp_warmup_groups")
          .insert(insertPayload)
          .select("id")
          .maybeSingle();
        if (insErr && (String(insErr.code || "") === "42703" || String(insErr.code || "") === "PGRST204")) {
          const { origin: _orig, ...legacyPayload } = insertPayload;
          const retry = await supabaseAdmin
            .from("whatsapp_warmup_groups")
            .insert(legacyPayload)
            .select("id")
            .maybeSingle();
          inserted = retry.data;
          insErr = retry.error;
        }
        if (insErr) {
          errors.push(`Falha ao importar ${g.id}: ${insErr.message}`);
          continue;
        }
        groupId = (inserted as { id?: string } | null)?.id;
        if (groupId) {
          groupIdByJid.set(g.id, groupId);
          discovered += 1;
        }
      }

      if (groupId) {
        await supabaseAdmin
          .from("whatsapp_warmup_group_members")
          .upsert(
            {
              client_id: clientId,
              group_id: groupId,
              instance_name: instanceName,
              status: "joined",
              joined_at: nowIso,
            },
            { onConflict: "group_id,instance_name" }
          );
      }
    }
  } catch (err: unknown) {
    errors.push(err instanceof Error ? err.message : String(err));
  }
  return { discovered, errors };
}

/**
 * Remove chips de grupos ativos silenciosos há mais de `deadHours` (padrão 5 dias = 120h)
 * e marca o grupo como `left` para não manter peso morto na sessão.
 */
export async function cleanupDeadWarmupGroups(
  clientId: string,
  nowMs = Date.now(),
  deadHours = 120
): Promise<{ leftGroups: number }> {
  let leftGroups = 0;
  try {
    const { data: activeGroups } = await withSafeLimit(
      supabaseAdmin
        .from("whatsapp_warmup_groups")
        .select(WARMUP_GROUP_DEAD_COLUMNS)
        .eq("client_id", clientId)
        .eq("status", "active"),
      WARMUP_QUERY_SAFE_LIMIT
    );

    if (!Array.isArray(activeGroups) || activeGroups.length === 0) return { leftGroups: 0 };

    const nowIso = new Date(nowMs).toISOString();
    const dayKey = getBrazilDayKey(new Date(nowMs));
    for (const g of activeGroups as WarmupGroup[]) {
      if (!isWarmupGroupDead(g, nowMs, deadHours)) continue;

      let allMembersLeft = true;
      if (g.group_jid) {
        const { data: members } = await supabaseAdmin
          .from("whatsapp_warmup_group_members")
          .select("instance_name, status")
          .eq("client_id", clientId)
          .eq("group_id", g.id)
          .eq("status", "joined");

        for (const m of members || []) {
          if (!m?.instance_name) continue;
          const leaveKey = `${clientId}:${m.instance_name}:${dayKey}`;
          let leavesToday = _dailyGroupLeavesPerChip.get(leaveKey);
          if (leavesToday === undefined) {
            let seedLeaves = 0;
            try {
              const dayStartIso = new Date(`${dayKey}T00:00:00-03:00`).toISOString();
              const baseLogQ = supabaseAdmin
                .from("whatsapp_warmup_logs")
                .select("action_type, message_text, details, created_at")
                .eq("client_id", clientId)
                .eq("sender_instance", m.instance_name);
              const scopedLogQ =
                typeof (baseLogQ as unknown as { gte?: (col: string, val: string) => unknown }).gte === "function"
                  ? (
                      baseLogQ as unknown as {
                        gte: (
                          col: string,
                          val: string
                        ) => Promise<{
                          data?: Array<{
                            action_type?: string | null;
                            message_text?: string | null;
                            details?: Record<string, unknown> | null;
                            created_at?: string | null;
                          }> | null;
                        }>;
                      }
                    ).gte("created_at", dayStartIso)
                  : (baseLogQ as unknown as Promise<{
                      data?: Array<{
                        action_type?: string | null;
                        message_text?: string | null;
                        details?: Record<string, unknown> | null;
                        created_at?: string | null;
                      }> | null;
                    }>);
              const { data: leaveRows } = await scopedLogQ;
              for (const r of leaveRows || []) {
                const isLeaveLog =
                  r?.action_type === "group_leave" ||
                  (r?.action_type === "system" &&
                    ((r?.details && typeof r.details === "object" && r.details.kind === "group_leave") ||
                      /saiu do grupo|group_leave/i.test(String(r?.message_text || ""))));
                if (!isLeaveLog) continue;
                if (!r?.created_at || getBrazilDayKey(String(r.created_at)) === dayKey) {
                  seedLeaves++;
                }
              }
            } catch {
              seedLeaves = 0;
            }
            leavesToday = seedLeaves;
            _dailyGroupLeavesPerChip.set(leaveKey, leavesToday);
            pruneMapToLimit(_dailyGroupLeavesPerChip, 3000);
          }
          if (leavesToday >= GROUP_LEAVE_MAX_PER_CHIP_PER_DAY) {
            allMembersLeft = false;
            continue;
          }

          let leftOk = false;
          try {
            const res = await evolution.leaveGroup(g.group_jid, m.instance_name);
            leftOk = res !== false;
          } catch {
            leftOk = false;
          }

          if (leftOk) {
            _dailyGroupLeavesPerChip.set(leaveKey, leavesToday + 1);
            pruneMapToLimit(_dailyGroupLeavesPerChip, 3000);
            await supabaseAdmin
              .from("whatsapp_warmup_group_members")
              .update({ status: "left" })
              .eq("group_id", g.id)
              .eq("instance_name", m.instance_name)
              .eq("client_id", clientId);
            await logWarmupAction({
              client_id: clientId,
              sender_instance: m.instance_name,
              receiver_instance: g.name || g.group_jid,
              message_text: `🚪 Chip ${m.instance_name} saiu do grupo silencioso (${g.group_jid})`,
              action_type: "system",
              details: { kind: "group_leave", group_id: g.id, group_jid: g.group_jid },
            }).catch(() => {});
          } else {
            allMembersLeft = false;
          }
        }
      }

      if (!allMembersLeft) continue;

      await supabaseAdmin
        .from("whatsapp_warmup_groups")
        .update({
          status: "left",
          last_error: `auto_cleanup_dead_group_${deadHours}h`,
          updated_at: nowIso,
        })
        .eq("id", g.id);

      if (!g.group_jid) {
        await supabaseAdmin
          .from("whatsapp_warmup_group_members")
          .update({ status: "left" })
          .eq("group_id", g.id)
          .eq("client_id", clientId);
      }

      if (g.group_jid) _groupJidCache.delete(g.group_jid);
      leftGroups += 1;
    }
  } catch { /* best-effort */ }
  return { leftGroups };
}

/**
 * Ciclo autônomo de grupos internos da Colmeia (Meta-Aware — A1 + C5):
 * - Bloqueia fora do horário operacional, durante MMZap, campanha ativa, desconectado ou S0/S1/D2/D3/D4;
 * - Só opera se houver âncoras reais cadastradas OU chips em estágio >= S3 (e >= 10 dias de lurking passivo);
 * - Rotaciona o remetente aleatoriamente, envia `composing` antes e usa saudação coerente com a hora BRT.
 */
export async function runInternalSwarmGroupCycle(
  clientId: string,
  nowMs = Date.now()
): Promise<{ created: number; posted: number }> {
  let created = 0;
  let posted = 0;

  try {
    const now = new Date(nowMs);
    const isTestEnv = process.env.VITEST === "true" || process.env.NODE_ENV === "test";

    const [{ data: rawConfigs }, activeCampaigns, connStatusMap, metaMap, anchors] = await Promise.all([
      withSafeLimit(
        supabaseAdmin
          .from("whatsapp_warmup_configs")
          .select(WARMUP_GROUP_INTERNAL_CONFIG_COLUMNS)
          .eq("client_id", clientId)
          .eq("enabled", true)
          .eq("is_quarantined", false),
        WARMUP_QUERY_SAFE_LIMIT
      ),
      loadActiveCampaignInstancesForGroups(clientId),
      loadConnectionInfoMapForGroups(clientId),
      loadMetaChipStateMap(clientId).catch(() => ({} as Record<string, MetaChipState>)),
      listAnchorContacts(clientId).catch(() => []),
    ]);

    const activeAnchors = anchors.filter((a) => a.active && a.phone && a.phone.length >= 10);
    const hasAnchors = activeAnchors.length > 0;

    const eligible = ((rawConfigs || []) as WarmupConfig[]).filter((c) => {
      if (c.internal_groups_enabled === false || !c.phone_number) return false;
      if (c.mmzap_browser_status === "running") return false;
      if (c.career_mode === "rehab" || c.permanently_banned) return false;
      if (!isConnOpenIfKnown(connStatusMap, c.instance_name)) return false;
      if (hasActiveCampaignForChip(activeCampaigns, c.instance_name)) return false;

      const metaState = metaMap[c.instance_name];
      const fsm = metaState?.fsmState || c.meta_fsm_state;
      if (metaState?.permanentlyBanned || isBlockedMetaStateForGroups(fsm)) return false;

      const startH = c.allowed_start_hour ?? 8;
      const endH = c.allowed_end_hour ?? 21;
      if (!isWithinOperatingHours(startH, endH, now)) return false;

      return true;
    });

    if (eligible.length < 3) return { created: 0, posted: 0 };

    // Regra Meta-Aware: exige âncoras reais OU ao menos um chip em estágio >= S3 (stage >= 3)
    const stage3OrHigher = eligible.filter((c) => (c.stage || 1) >= 3);
    if (!hasAnchors && stage3OrHigher.length === 0) {
      return { created: 0, posted: 0 };
    }

    const { data: activeGroups } = await fetchWarmupGroupsForClient(
      clientId,
      WARMUP_GROUP_INTERNAL_COLUMNS,
      "active"
    );

    const allActive = (activeGroups || []) as WarmupGroup[];
    const internalGroups = allActive.filter(
      (g) => g.origin === "internal_swarm" || String(g.invite_code || "").startsWith("internal_")
    );

    const nowIso = now.toISOString();

    if (internalGroups.length < 2) {
      const sorted = [...eligible].sort(
        (a, b) => (b.stage || 1) - (a.stage || 1) || (b.days_active || 1) - (a.days_active || 1)
      );
      const creator = sorted[0];
      const peers = sorted.slice(1, Math.min(4, sorted.length));
      const participantPhones = Array.from(
        new Set([
          ...peers.map((p) => String(p.phone_number || "").replace(/\D/g, "")),
          ...activeAnchors.slice(0, 3).map((a) => a.phone.replace(/\D/g, "")),
        ])
      ).filter((p) => p.length >= 10);

      if (creator && participantPhones.length >= 2) {
        const subject =
          INTERNAL_GROUP_SUBJECTS[Math.floor(Math.random() * INTERNAL_GROUP_SUBJECTS.length)];
        const createdRes = await evolution.createGroup({
          subject,
          participants: participantPhones,
          description: "Troca diária saudável",
          instance: creator.instance_name,
        });

        if (createdRes.success && createdRes.groupJid) {
          const code =
            (await evolution.getGroupInviteCode(createdRes.groupJid, creator.instance_name)) ||
            `internal_${Date.now().toString(36)}`;
          const inviteCode = code.startsWith("internal_") ? code : `internal_${code}`;

          const insertPayload: Record<string, unknown> = {
            client_id: clientId,
            invite_url: `https://chat.whatsapp.com/${code}`,
            invite_code: inviteCode,
            group_jid: createdRes.groupJid,
            name: createdRes.subject || subject,
            member_count: 1 + participantPhones.length,
            status: "active",
            origin: "internal_swarm",
            last_activity_at: nowIso,
            updated_at: nowIso,
          };
          const firstRes = await supabaseAdmin
            .from("whatsapp_warmup_groups")
            .insert(insertPayload)
            .select(`${WARMUP_GROUP_INTERNAL_COLUMNS}, origin`)
            .maybeSingle();
          let insertedGrp = firstRes.data as Partial<WarmupGroup> | null;
          let insErr = firstRes.error;
          if (insErr && (String(insErr.code || "") === "42703" || String(insErr.code || "") === "PGRST204")) {
            const { origin: _orig, ...legacyPayload } = insertPayload;
            void _orig;
            const retry = await supabaseAdmin
              .from("whatsapp_warmup_groups")
              .insert(legacyPayload)
              .select(WARMUP_GROUP_INTERNAL_COLUMNS)
              .maybeSingle();
            insertedGrp = retry.data as Partial<WarmupGroup> | null;
            insErr = retry.error;
          }

          if (!insErr && insertedGrp?.id) {
            created += 1;
            const groupId = String(insertedGrp.id);
            for (const memberChip of [creator, ...peers]) {
              await supabaseAdmin.from("whatsapp_warmup_group_members").upsert(
                {
                  client_id: clientId,
                  group_id: groupId,
                  instance_name: memberChip.instance_name,
                  status: "joined",
                  joined_at: nowIso,
                },
                { onConflict: "group_id,instance_name" }
              );
            }
            internalGroups.push(insertedGrp as WarmupGroup);
          }
        }
      }
    }

    // Somente chips com >= 10 dias de maturação (ou estágio >= 3 com âncoras) podem postar no grupo (lurking 10d!)
    const eligiblePosters = eligible.filter(
      (c) =>
        c.career_mode !== "rehab" &&
        ((c.days_active ?? 1) >= PASSIVE_GROUP_LURKING_DAYS || (hasAnchors && (c.stage || 1) >= 3))
    );
    if (eligiblePosters.length === 0) {
      return { created, posted: 0 };
    }

    for (const grp of internalGroups) {
      if (!grp.group_jid) continue;
      const lastPost = _lastInternalSwarmGroupPostAt.get(grp.group_jid) || 0;
      if (nowMs - lastPost < INTERNAL_SWARM_GROUP_POST_COOLDOWN_MS) continue;

      // Rotaciona remetente aleatoriamente (nunca sempre eligible[0]!)
      const poster = eligiblePosters[Math.floor(Math.random() * eligiblePosters.length)];
      if (!poster) continue;

      const line = pickTimeCoherentGroupLine(now);
      try {
        // Envia presença `composing` + pausa humana antes de postar no grupo
        if (typeof (evolution as { sendPresence?: unknown }).sendPresence === "function") {
          await evolution.sendPresence(grp.group_jid, "composing", poster.instance_name).catch(() => null);
          const pauseMs = isTestEnv ? 10 : sampleLogNormalMs(2800, 0.4, 1500, 6500);
          await new Promise((r) => setTimeout(r, pauseMs));
        }

        // Suporte M3 (evolution_go via channel.sendMessage) + proteção contra canal Instagram
        let isGo = false;
        let isNonWhatsapp = false;
        try {
          const { data: connRow } = await supabaseAdmin
            .from("channel_connections")
            .select("provider")
            .eq("client_id", clientId)
            .eq("instance_name", poster.instance_name)
            .maybeSingle();
          const providerStr = String((connRow as { provider?: string } | null)?.provider || "");
          if (!isGroupWhatsappProvider(providerStr)) {
            isNonWhatsapp = true;
          }
          isGo = providerStr === "evolution_go";
        } catch {
          /* default evolution */
        }
        if (isNonWhatsapp) {
          continue;
        }

        const sentRes = (isGo
          ? await channel.sendMessage(grp.group_jid, line, poster.instance_name)
          : await evolution.sendTextMessage(grp.group_jid, line, poster.instance_name)) as {
            key?: { id?: string };
            id?: string;
            messageId?: string;
            data?: { key?: { id?: string } };
          } | null;

        registerWarmupSend(
          sentRes?.key?.id || sentRes?.data?.key?.id || sentRes?.messageId || sentRes?.id
        );
        _lastInternalSwarmGroupPostAt.set(grp.group_jid, nowMs);
        pruneMapToLimit(_lastInternalSwarmGroupPostAt, 1000);
        posted += 1;

        await logWarmupAction({
          client_id: clientId,
          sender_instance: poster.instance_name,
          receiver_instance: grp.group_jid,
          message_text: line,
          action_type: "text",
          details: { internal_swarm_group: true, group_name: grp.name, has_anchors: hasAnchors },
        });
      } catch { /* non-fatal */ }
      break; // Máximo 1 post interno por ciclo para naturalidade
    }
  } catch { /* best-effort */ }

  return { created, posted };
}

export interface ClusterNetworkAnalysis {
  warnings: string[];
  flaps24h: number;
  softRecovery: boolean;
  sharedProxyPeers: string[];
  proxyHosting: boolean;
  proxyForeign: boolean;
}

/**
 * Analisa saúde de rede/proxy e estabilidade do chip em relação à frota:
 * - Colisão de IP de proxy entre múltiplas instâncias
 * - Proxy em datacenter (`hosting`) ou estrangeiro (`!= BR`)
 * - Oscilações excessivas (> 8 desconexões em 24h)
 * - Estado de Retomada Suave (50% pós-hiato/quarentena)
 */
export function analyzeChipClusterHealth(params: {
  clientId: string;
  instanceName: string;
  config: WarmupConfig;
  proxyByInstance: Map<string, { enabled: boolean; host: string | null }>;
  proxyIntelByHost?: Map<string, ProxyIpIntel | null>;
  managedBrPoolHosts?: Set<string>;
  phoneMemoryMap?: Record<string, WarmupPhoneMemoryEntry>;
  nowMs?: number;
}): ClusterNetworkAnalysis {
  const {
    clientId,
    instanceName,
    config,
    proxyByInstance,
    proxyIntelByHost,
    managedBrPoolHosts,
    phoneMemoryMap = {},
    nowMs = Date.now(),
  } = params;

  const warnings: string[] = [];
  const pKey = canonicalBrazilPhoneKey(config.phone_number);
  const memEntry =
    (pKey && phoneMemoryMap[pKey]) ||
    Object.values(phoneMemoryMap).find((e) => e.lastInstanceName === instanceName) ||
    null;

  const flaps24h = Math.max(
    getRecentSocketFlapCount(clientId, instanceName, nowMs),
    getPersistedFlapCount24h(memEntry, nowMs)
  );

  if (flaps24h > 8) {
    warnings.push(
      `Instabilidade severa: ${flaps24h} quedas/reconexões em 24h — troque o proxy ou rede antes de ganhar banimento 401.`
    );
  }

  const ownProxy = proxyByInstance.get(instanceName);
  const sharedProxyPeers: string[] = [];
  let proxyHosting = false;
  let proxyForeign = false;

  if (ownProxy?.enabled && ownProxy.host) {
    const ownHost = ownProxy.host.trim().toLowerCase();
    for (const [peerName, peerProxy] of proxyByInstance.entries()) {
      if (peerName === instanceName) continue;
      if (peerProxy.enabled && peerProxy.host && peerProxy.host.trim().toLowerCase() === ownHost) {
        sharedProxyPeers.push(peerName);
      }
    }
    if (sharedProxyPeers.length > 0) {
      warnings.push(
        `Colisão de proxy (${ownProxy.host}): compartilhado com ${sharedProxyPeers.join(", ")} — risco de banimento em dominó.`
      );
    }

    // Sempre avalia geo/ASN real — nunca ignora hosts do pool (Webshare/datacenter pode ter IP estrangeiro ou hosting)
    void managedBrPoolHosts;
    const intel = proxyIntelByHost?.get(ownHost) || _proxyIntelCache.get(ownHost) || null;
    if (intel?.hosting) {
      proxyHosting = true;
      warnings.push(
        `Proxy em servidor Datacenter/ASN (${intel.isp || ownProxy.host}) — prefira IP residencial/4G brasileiro.`
      );
    }
    if (intel?.countryCode && intel.countryCode !== "BR") {
      proxyForeign = true;
      warnings.push(
        `Proxy localizado fora do Brasil (${intel.country || intel.countryCode}) — divergência geográfica para chip +55.`
      );
    }
  }

  const softRecovery = isChipInSoftRecovery(config, memEntry, nowMs);

  return {
    warnings,
    flaps24h,
    softRecovery,
    sharedProxyPeers,
    proxyHosting,
    proxyForeign,
  };
}

/**
 * Gera conteúdo vCard 3.0 único com todos os chips válidos e deduplicados por telefone canônico,
 * permitindo importar toda a colmeia na agenda do celular em 1 clique.
 */
export function buildClusterVcfContent(
  chips: Array<{ instanceName: string; phoneNumber?: string | null }>
): string {
  const seenKeys = new Set<string>();
  const cards: string[] = [];

  for (const chip of chips) {
    const rawDigits = String(chip.phoneNumber || "").replace(/\D/g, "");
    if (rawDigits.length < 10) continue;

    const canonical = canonicalBrazilPhoneKey(rawDigits) || rawDigits;
    if (seenKeys.has(canonical)) continue;
    seenKeys.add(canonical);

    const e164 = rawDigits.startsWith("55") || rawDigits.length >= 12 ? `+${rawDigits}` : `+55${rawDigits}`;
    const safeName = String(chip.instanceName || `Chip ${rawDigits.slice(-4)}`)
      .replace(/[\r\n;,]/g, " ")
      .trim();

    cards.push(
      [
        "BEGIN:VCARD",
        "VERSION:3.0",
        `FN:${safeName}`,
        `N:${safeName};;;;`,
        `TEL;TYPE=CELL:${e164}`,
        "NOTE:Contato Colmeia Aquecimento WhatsApp",
        "END:VCARD",
      ].join("\r\n")
    );
  }

  return cards.length > 0 ? `${cards.join("\r\n")}\r\n` : "";
}
