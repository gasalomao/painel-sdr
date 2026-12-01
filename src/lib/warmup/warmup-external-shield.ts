import { supabaseAdmin } from "@/lib/supabase_admin";
import { extractDigits, getBrazilPhoneVariants } from "@/lib/jid-utils";
import {
  isAiSend,
  isManualSend,
  isPendingAutomatedSend,
  isWarmupSend,
} from "@/lib/manual-send-registry";
import { enqueuePendingWarmupAction } from "./warmup-pending-actions";
import { calculateReadReceiptDelayMs } from "./warmup-dialogues";
import {
  canonicalBrazilPhoneKey,
  savePhoneMemoryFromConfig,
} from "./warmup-phone-memory";
import type {
  ExternalWarmupMode,
  MmzapGovernorSettings,
  WarmupConfig,
} from "./warmup-types";
import { isTenantWarmupAdmin } from "./warmup-admin-guard";
import { getMmzapGovernorSettings } from "./warmup-config-service";
import { getBrazilHour } from "./warmup-engine";

export interface ExternalShieldConfigSnapshot {
  external_warmup_mode: ExternalWarmupMode;
  enable_blue_ticks: boolean;
  phone_number?: string | null;
  stage?: number;
  daily_target?: number;
  sent_today?: number;
  received_today?: number;
  external_warmup_inbound_today?: number;
  external_warmup_inbound_total?: number;
  external_mmzap_sent_today?: number;
  external_mmzap_sent_total?: number;
  mmzap_browser_status?: string | null;
  mmzap_max_sends_override?: number | null;
  mmzap_shift_started_at?: string | null;
}

export interface EvaluateMmzapGovernorInput {
  stage: number;
  mmzapSentToday: number;
  mmzapInboundToday: number;
  internalSentToday: number;
  receivedToday?: number;
  dailyTarget: number;
  mmzapMaxSendsOverride?: number | null;
  mmzapShiftStartedAt?: string | null;
  mmzapBrowserStatus?: string | null;
  consecutiveUnansweredSends?: number;
  governorSettings: MmzapGovernorSettings;
  nowMs?: number;
}

export type MmzapStopReason =
  | "max_sends_reached"
  | "inbound_target_reached"
  | "unanswered_brake"
  | "shift_timeout"
  | "daily_budget_reached"
  | "mmzap_share_cap_reached"
  | "auto_disabled_stage"
  | "outside_window";

export interface EvaluateMmzapGovernorResult {
  shouldStop: boolean;
  reason?: MmzapStopReason;
  maxSendsCap: number;
}

export function resolveMmzapMaxSendsCap(
  stage: number,
  governorSettings: MmzapGovernorSettings,
  override?: number | null
): number {
  if (typeof override === "number" && Number.isFinite(override) && override >= 0) {
    return Math.round(override);
  }
  if (stage <= 1) return governorSettings.max_sends_stage1;
  if (stage === 2) return governorSettings.max_sends_stage2;
  if (stage === 3) return governorSettings.max_sends_stage3;
  return governorSettings.max_sends_stage4;
}

/** Janela real de graça reduzida para 3 min (substitui ponto cego de 15 min — C5). */
export const MMZAP_UNANSWERED_GRACE_MS = 3 * 60_000;
/** Freio duro: 2 envios consecutivos do MMZap sem resposta disparam kill-switch imediato. */
export const MMZAP_CONSECUTIVE_UNANSWERED_BRAKE_THRESHOLD = 2;
/** Política Meta-Aware: auto-desliga MMZap em estágios avançados (Fase >= 3). */
export const MMZAP_EFFECTIVE_AUTO_DISABLE_STAGE = 3;

export function evaluateMmzapShiftGovernor(
  input: EvaluateMmzapGovernorInput
): EvaluateMmzapGovernorResult {
  const {
    stage,
    mmzapSentToday,
    mmzapInboundToday,
    internalSentToday,
    dailyTarget,
    mmzapMaxSendsOverride = null,
    mmzapShiftStartedAt = null,
    consecutiveUnansweredSends,
    governorSettings,
    nowMs = Date.now(),
  } = input;

  const maxSendsCap = resolveMmzapMaxSendsCap(
    stage,
    governorSettings,
    mmzapMaxSendsOverride
  );

  const effectiveAutoDisableStage = Math.min(
    MMZAP_EFFECTIVE_AUTO_DISABLE_STAGE,
    Math.max(1, Number(governorSettings.auto_disable_stage || MMZAP_EFFECTIVE_AUTO_DISABLE_STAGE))
  );

  if (
    stage >= effectiveAutoDisableStage &&
    (mmzapMaxSendsOverride === null || mmzapMaxSendsOverride === undefined)
  ) {
    return { shouldStop: true, reason: "auto_disabled_stage", maxSendsCap };
  }

  const currentHour = getBrazilHour(new Date(nowMs));
  if (
    currentHour < governorSettings.allowed_start_hour ||
    currentHour >= governorSettings.allowed_end_hour
  ) {
    return { shouldStop: true, reason: "outside_window", maxSendsCap };
  }

  if (dailyTarget > 0 && internalSentToday + mmzapSentToday >= dailyTarget) {
    return { shouldStop: true, reason: "daily_budget_reached", maxSendsCap };
  }

  if (mmzapInboundToday >= governorSettings.daily_inbound_target) {
    return { shouldStop: true, reason: "inbound_target_reached", maxSendsCap };
  }

  if (mmzapSentToday >= maxSendsCap) {
    return { shouldStop: true, reason: "max_sends_reached", maxSendsCap };
  }

  const effectiveUnansweredThreshold = Math.min(
    MMZAP_CONSECUTIVE_UNANSWERED_BRAKE_THRESHOLD,
    Math.max(1, Number(governorSettings.unanswered_brake_threshold || MMZAP_CONSECUTIVE_UNANSWERED_BRAKE_THRESHOLD))
  );

  // Kill-switch imediato: 2 envios consecutivos do MMZap sem resposta disparam freio sem esperar grace!
  if (
    typeof consecutiveUnansweredSends === "number" &&
    Number.isFinite(consecutiveUnansweredSends) &&
    consecutiveUnansweredSends >= effectiveUnansweredThreshold
  ) {
    return { shouldStop: true, reason: "unanswered_brake", maxSendsCap };
  }

  const startedMs = mmzapShiftStartedAt ? new Date(mmzapShiftStartedAt).getTime() : NaN;
  const elapsedShiftMs = Number.isFinite(startedMs) ? nowMs - startedMs : NaN;
  const withinUnansweredGrace =
    Number.isFinite(elapsedShiftMs) &&
    elapsedShiftMs >= 0 &&
    elapsedShiftMs < MMZAP_UNANSWERED_GRACE_MS;

  if (
    !withinUnansweredGrace &&
    mmzapSentToday > 0 &&
    mmzapSentToday - mmzapInboundToday >= effectiveUnansweredThreshold
  ) {
    return { shouldStop: true, reason: "unanswered_brake", maxSendsCap };
  }

  if (Number.isFinite(elapsedShiftMs)) {
    const limitMs = Math.max(1, governorSettings.shift_duration_minutes) * 60_000;
    if (elapsedShiftMs >= limitMs) {
      return { shouldStop: true, reason: "shift_timeout", maxSendsCap };
    }
  }

  return { shouldStop: false, maxSendsCap };
}

export interface CheckExternalWarmupInboundInput {
  clientId: string;
  instanceName: string;
  remoteJid: string;
  remoteJidAlt?: string | null;
  senderName?: string | null;
  messageId?: string | null;
  messageText?: string | null;
  fromMe?: boolean;
  source?: "evolution" | "evolution_go" | string;
  nowMs?: number;
}

export interface CheckExternalWarmupInboundResult {
  blocked: boolean;
  classification: "none" | "external_warmup_inbound" | "self_echo" | "quarantined_unknown";
  reason?: string;
  mode?: ExternalWarmupMode;
  canonicalPhone?: string | null;
  duplicate?: boolean;
  consecutiveUnansweredSends?: number;
}

export interface MmzapShieldRuntimeState {
  dayKey: string;
  consecutiveUnansweredSends: number;
  mmzapSentToday: number;
  mmzapInboundToday: number;
  lastSendAt: string | null;
  lastInboundAt: string | null;
  recentMessageIds: string[];
  updatedAt: string;
}

export interface ExternalQuarantineEntry {
  id?: string;
  client_id: string;
  instance_name: string;
  canonical_sender_phone: string;
  remote_jid: string;
  sender_name: string | null;
  message_id: string | null;
  message_preview: string | null;
  source_tag: string;
  classification: "external_warmup_inbound" | "self_echo" | "quarantined_unknown";
  seen_count: number;
  first_seen_at: string;
  last_seen_at: string;
  promoted_to_crm_at: string | null;
}

const CONFIG_CACHE_TTL_MS = 10_000;
const MAX_RECENT_MESSAGE_IDS = 120;
const _shieldConfigCache = new Map<
  string,
  { expiresAt: number; data: ExternalShieldConfigSnapshot | null }
>();
const _runtimeStateCache = new Map<string, MmzapShieldRuntimeState>();
const _shieldOpQueue = new Map<string, Promise<unknown>>();

function getBrazilDayKey(nowMs: number): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Sao_Paulo",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date(nowMs));
}

function shieldStateSettingsKey(clientId: string, instanceName: string): string {
  return `mmzap_shield_state:${clientId}:${instanceName}`;
}

function createEmptyRuntimeState(nowMs: number): MmzapShieldRuntimeState {
  return {
    dayKey: getBrazilDayKey(nowMs),
    consecutiveUnansweredSends: 0,
    mmzapSentToday: 0,
    mmzapInboundToday: 0,
    lastSendAt: null,
    lastInboundAt: null,
    recentMessageIds: [],
    updatedAt: new Date(nowMs).toISOString(),
  };
}

function normalizeWebhookRemoteJid(raw: string): string {
  const clean = String(raw || "").replace(/^phone:/i, "").trim();
  if (!clean) return "";
  if (clean.endsWith("@c.us")) {
    return clean.replace(/@c\.us$/i, "@s.whatsapp.net");
  }
  if (clean.includes("@")) return clean;
  const digits = clean.replace(/\D/g, "");
  return digits ? `${digits}@s.whatsapp.net` : clean;
}

async function withShieldInstanceLock<T>(
  cacheKey: string,
  fn: () => Promise<T>
): Promise<T> {
  const prev = _shieldOpQueue.get(cacheKey) || Promise.resolve();
  let release!: () => void;
  const next = new Promise<void>((resolve) => {
    release = resolve;
  });
  const chained = prev.then(() => next);
  _shieldOpQueue.set(cacheKey, chained);

  await prev.catch(() => {});
  try {
    return await fn();
  } finally {
    release();
    if (_shieldOpQueue.get(cacheKey) === chained) {
      _shieldOpQueue.delete(cacheKey);
    }
  }
}

/**
 * Carrega estado durável do freio de não-respondidas e idempotência do MMZap em `app_settings`
 * (sobrevive a restarts de container e evita perda de dados do cache RAM).
 */
export async function loadMmzapShieldRuntimeState(
  clientId: string,
  instanceName: string,
  nowMs: number = Date.now()
): Promise<MmzapShieldRuntimeState> {
  const dayKey = getBrazilDayKey(nowMs);
  const key = shieldStateSettingsKey(clientId, instanceName);
  const mem = _runtimeStateCache.get(key);

  let loaded: MmzapShieldRuntimeState | null = null;
  try {
    if (supabaseAdmin && typeof supabaseAdmin.from === "function") {
      const { data } = await supabaseAdmin
        .from("app_settings")
        .select("value")
        .eq("key", key)
        .maybeSingle();
      const raw = (data as { value?: string | null } | null)?.value;
      if (typeof raw === "string" && raw.trim().startsWith("{")) {
        const parsed = JSON.parse(raw) as Partial<MmzapShieldRuntimeState>;
        if (parsed.dayKey === dayKey) {
          loaded = {
            dayKey,
            consecutiveUnansweredSends: Math.max(0, Number(parsed.consecutiveUnansweredSends || 0)),
            mmzapSentToday: Math.max(0, Number(parsed.mmzapSentToday || 0)),
            mmzapInboundToday: Math.max(0, Number(parsed.mmzapInboundToday || 0)),
            lastSendAt: typeof parsed.lastSendAt === "string" ? parsed.lastSendAt : null,
            lastInboundAt: typeof parsed.lastInboundAt === "string" ? parsed.lastInboundAt : null,
            recentMessageIds: Array.isArray(parsed.recentMessageIds)
              ? parsed.recentMessageIds.map((id) => String(id)).filter(Boolean).slice(-MAX_RECENT_MESSAGE_IDS)
              : [],
            updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : new Date(nowMs).toISOString(),
          };
        }
      }
    }
  } catch {
    /* fallback seguro para RAM ou estado limpo */
  }

  const base = loaded || (mem && mem.dayKey === dayKey ? { ...mem, recentMessageIds: [...mem.recentMessageIds] } : createEmptyRuntimeState(nowMs));
  if (mem && mem.dayKey === dayKey) {
    // Mescla IDs recentes em RAM para não perder deduplicação mesmo se app_settings falhou momentaneamente
    const mergedIds = Array.from(new Set([...base.recentMessageIds, ...mem.recentMessageIds])).slice(-MAX_RECENT_MESSAGE_IDS);
    base.recentMessageIds = mergedIds;
    base.mmzapSentToday = Math.max(base.mmzapSentToday, mem.mmzapSentToday);
    base.mmzapInboundToday = Math.max(base.mmzapInboundToday, mem.mmzapInboundToday);
  }
  _runtimeStateCache.set(key, base);
  return base;
}

async function saveMmzapShieldRuntimeState(
  clientId: string,
  instanceName: string,
  state: MmzapShieldRuntimeState
): Promise<void> {
  const key = shieldStateSettingsKey(clientId, instanceName);
  const trimmed: MmzapShieldRuntimeState = {
    ...state,
    recentMessageIds: state.recentMessageIds.slice(-MAX_RECENT_MESSAGE_IDS),
  };
  _runtimeStateCache.set(key, trimmed);

  try {
    if (supabaseAdmin && typeof supabaseAdmin.from === "function") {
      await supabaseAdmin
        .from("app_settings")
        .upsert(
          {
            key,
            value: JSON.stringify(trimmed),
            updated_at: trimmed.updatedAt,
          },
          { onConflict: "key" }
        );
    }
  } catch {
    /* persistência best-effort */
  }
}

/** Zera a sequência de envios consecutivos sem resposta ao iniciar um novo turno limpo ou virar o dia. */
export async function resetMmzapShieldConsecutiveStreak(
  clientId: string,
  instanceName: string,
  nowMs: number = Date.now()
): Promise<void> {
  const cacheKey = `${clientId}:${instanceName}`;
  await withShieldInstanceLock(cacheKey, async () => {
    const state = await loadMmzapShieldRuntimeState(clientId, instanceName, nowMs);
    state.consecutiveUnansweredSends = 0;
    state.updatedAt = new Date(nowMs).toISOString();
    await saveMmzapShieldRuntimeState(clientId, instanceName, state);
  });
}

const COMMERCIAL_LEAD_KEYWORDS =
  /\b(site|website|or[cç]amento|pre[cç]o|valor|valores|proposta|pr[eé]via|instagram|google|meu neg[oó]cio|card[aá]pio|agendamento|atendimento|cl[ií]nica|empresa|loja|consult[oó]rio|contrato|pagamento|pix|reuni[aã]o|call|sim,?\s*pode|manda|quero ver)\b/i;

const EXTERNAL_WARMUP_PATTERNS = [
  /^\s*(oi+|ol[aá]+|bom dia|boa tarde|boa noite|tudo bem\??|blz\??|beleza\??|fala|e a[ií]|show|top|ok+|sim|👍|🙏|👏|🤝|😊|🔥)\s*[!?.]*\s*$/i,
  /^(bom dia|boa tarde|boa noite|oi+|ol[aá]+)[!,. ]/i,
  /\b(not[ií]cia|previs[aã]o do tempo|cot[aã][cç][aã]o|futebol|brasileir[aã]o|caf[eé]|almo[cç]o|bom descanso|boa semana|fique com deus|reflex[aã]o|frase do dia|dica do dia|receita|[oó]tima (segunda|ter[cç]a|quarta|quinta|sexta)|ótimo (s[aá]bado|domingo|fim de semana))\b/i,
];

export function invalidateExternalShieldCache(clientId?: string, instanceName?: string): void {
  if (!clientId) {
    _shieldConfigCache.clear();
    _runtimeStateCache.clear();
    return;
  }
  if (instanceName) {
    _shieldConfigCache.delete(`${clientId}:${instanceName}`);
    _runtimeStateCache.delete(shieldStateSettingsKey(clientId, instanceName));
    return;
  }
  const prefix = `${clientId}:`;
  for (const key of _shieldConfigCache.keys()) {
    if (key.startsWith(prefix)) _shieldConfigCache.delete(key);
  }
  const statePrefix = `mmzap_shield_state:${clientId}:`;
  for (const key of _runtimeStateCache.keys()) {
    if (key.startsWith(statePrefix)) _runtimeStateCache.delete(key);
  }
}

export function looksLikeExternalWarmupText(text?: string | null): boolean {
  const clean = String(text || "").trim();
  if (!clean) return true;
  if (COMMERCIAL_LEAD_KEYWORDS.test(clean)) return false;
  if (clean.length <= 28) return true;
  return EXTERNAL_WARMUP_PATTERNS.some((rx) => rx.test(clean));
}

function resolveSenderPhoneVariants(remoteJid: string, remoteJidAlt?: string | null): {
  canonical: string;
  variants: string[];
} {
  const primaryDigits = extractDigits(remoteJid);
  const altDigits = extractDigits(remoteJidAlt || "");
  const picked =
    altDigits && altDigits.length >= 10 && altDigits.length <= 13
      ? altDigits
      : primaryDigits;
  const canonical = canonicalBrazilPhoneKey(picked || primaryDigits) || picked || primaryDigits;
  const variants = Array.from(
    new Set([
      ...getBrazilPhoneVariants(canonical),
      ...getBrazilPhoneVariants(primaryDigits),
      ...getBrazilPhoneVariants(altDigits),
      canonical,
      primaryDigits,
      altDigits,
    ].filter(Boolean))
  );
  return { canonical, variants };
}

async function loadExternalShieldConfig(
  clientId: string,
  instanceName: string,
  nowMs = Date.now(),
  forceFresh = false
): Promise<ExternalShieldConfigSnapshot | null> {
  const cacheKey = `${clientId}:${instanceName}`;
  const cached = _shieldConfigCache.get(cacheKey);
  if (!forceFresh && cached && cached.expiresAt > nowMs) {
    return cached.data;
  }

  let snap: ExternalShieldConfigSnapshot | null = null;
  try {
    let { data, error } = await supabaseAdmin
      .from("whatsapp_warmup_configs")
      .select(
        "external_warmup_mode, enable_blue_ticks, phone_number, stage, daily_target, sent_today, received_today, external_warmup_inbound_today, external_warmup_inbound_total, external_mmzap_sent_today, external_mmzap_sent_total, mmzap_browser_status, mmzap_max_sends_override, mmzap_shift_started_at"
      )
      .eq("client_id", clientId)
      .eq("instance_name", instanceName)
      .maybeSingle();

    if (
      error &&
      (String(error.code || "") === "42703" ||
        String(error.code || "") === "PGRST204" ||
        String(error.message || "").includes("mmzap_"))
    ) {
      const legacyRes = await supabaseAdmin
        .from("whatsapp_warmup_configs")
        .select(
          "external_warmup_mode, enable_blue_ticks, phone_number, sent_today, received_today, external_warmup_inbound_today, external_warmup_inbound_total"
        )
        .eq("client_id", clientId)
        .eq("instance_name", instanceName)
        .maybeSingle();
      data = legacyRes.data as typeof data;
      error = legacyRes.error;
    }

    if (!error && data) {
      const row = data as Record<string, unknown>;
      snap = {
        external_warmup_mode: (["off", "receive_only", "hybrid_quarantine"].includes(
          String(row.external_warmup_mode || "")
        )
          ? row.external_warmup_mode
          : "off") as ExternalWarmupMode,
        enable_blue_ticks: row.enable_blue_ticks !== false,
        phone_number: (row.phone_number as string | null) ?? null,
        stage: row.stage !== undefined ? Number(row.stage) : undefined,
        daily_target: row.daily_target !== undefined ? Number(row.daily_target) : undefined,
        sent_today: Number(row.sent_today || 0),
        received_today: Number(row.received_today || 0),
        external_warmup_inbound_today: Number(row.external_warmup_inbound_today || 0),
        external_warmup_inbound_total: Number(row.external_warmup_inbound_total || 0),
        external_mmzap_sent_today: Number(row.external_mmzap_sent_today || 0),
        external_mmzap_sent_total: Number(row.external_mmzap_sent_total || 0),
        mmzap_browser_status: (row.mmzap_browser_status as string | null) ?? null,
        mmzap_max_sends_override:
          typeof row.mmzap_max_sends_override === "number" ? row.mmzap_max_sends_override : null,
        mmzap_shift_started_at: (row.mmzap_shift_started_at as string | null) ?? null,
      };
    }
  } catch {
    /* fallback to app_settings */
  }

  if (!snap || snap.external_warmup_mode === "off") {
    try {
      const { data: settingsRow } = await supabaseAdmin
        .from("app_settings")
        .select("value")
        .eq("key", `warmup_configs_${clientId}`)
        .maybeSingle();
      if (settingsRow?.value) {
        const map = JSON.parse(String(settingsRow.value)) as Record<string, WarmupConfig>;
        const cfg = map?.[instanceName];
        if (cfg?.external_warmup_mode && cfg.external_warmup_mode !== "off") {
          snap = {
            external_warmup_mode: cfg.external_warmup_mode,
            enable_blue_ticks: cfg.enable_blue_ticks !== false,
            phone_number: cfg.phone_number ?? null,
            stage: cfg.stage,
            daily_target: cfg.daily_target,
            sent_today: Number(cfg.sent_today || 0),
            received_today: Number(cfg.received_today || 0),
            external_warmup_inbound_today: Number(cfg.external_warmup_inbound_today || 0),
            external_warmup_inbound_total: Number(cfg.external_warmup_inbound_total || 0),
            external_mmzap_sent_today: Number(cfg.external_mmzap_sent_today || 0),
            external_mmzap_sent_total: Number(cfg.external_mmzap_sent_total || 0),
            mmzap_browser_status: cfg.mmzap_browser_status ?? null,
            mmzap_max_sends_override: cfg.mmzap_max_sends_override ?? null,
            mmzap_shift_started_at: cfg.mmzap_shift_started_at ?? null,
          };
        }
      }
    } catch {
      /* ignore */
    }
  }

  _shieldConfigCache.set(cacheKey, {
    expiresAt: nowMs + CONFIG_CACHE_TTL_MS,
    data: snap,
  });
  return snap;
}

async function isKnownCrmOrCampaignSender(
  clientId: string,
  remoteJid: string,
  variants: string[]
): Promise<boolean> {
  if (!clientId) return false;
  const jidCandidates = Array.from(
    new Set([
      remoteJid,
      ...variants.map((v) => `${v}@s.whatsapp.net`),
    ].filter(Boolean))
  );

  try {
    const { data: contactRows } = await supabaseAdmin
      .from("contacts")
      .select("id")
      .eq("client_id", clientId)
      .in("remote_jid", jidCandidates)
      .limit(1);
    if (Array.isArray(contactRows) && contactRows.length > 0) return true;
  } catch { /* ignore */ }

  if (variants.length > 0) {
    try {
      const { data: contactPhoneRows } = await supabaseAdmin
        .from("contacts")
        .select("id")
        .eq("client_id", clientId)
        .in("phone_number", variants)
        .limit(1);
      if (Array.isArray(contactPhoneRows) && contactPhoneRows.length > 0) return true;
    } catch { /* ignore */ }
  }

  try {
    const { data: targetRows } = await supabaseAdmin
      .from("campaign_targets")
      .select("id")
      .eq("client_id", clientId)
      .in("remote_jid", jidCandidates)
      .in("status", ["sent", "delivered", "replied"])
      .limit(1);
    if (Array.isArray(targetRows) && targetRows.length > 0) return true;
  } catch { /* ignore */ }

  // Leads extraídos (Maps/importação) — garante que lead comercial que chama primeiro nunca seja engolido
  try {
    const { data: leadJidRows } = await supabaseAdmin
      .from("leads_extraidos")
      .select("id")
      .eq("client_id", clientId)
      .in("remoteJid", jidCandidates)
      .limit(1);
    if (Array.isArray(leadJidRows) && leadJidRows.length > 0) return true;
  } catch { /* ignore */ }

  if (variants.length > 0) {
    try {
      const { data: leadPhoneRows } = await supabaseAdmin
        .from("leads_extraidos")
        .select("id")
        .eq("client_id", clientId)
        .in("telefone", variants)
        .limit(1);
      if (Array.isArray(leadPhoneRows) && leadPhoneRows.length > 0) return true;
    } catch { /* ignore */ }
  }

  // Alvos ativos/enviados de campanhas de follow-up
  try {
    const { data: fuRows } = await supabaseAdmin
      .from("followup_targets")
      .select("id")
      .eq("client_id", clientId)
      .in("remote_jid", jidCandidates)
      .limit(1);
    if (Array.isArray(fuRows) && fuRows.length > 0) return true;
  } catch { /* ignore */ }

  return false;
}

async function isPromotedFromQuarantine(
  clientId: string,
  instanceName: string,
  canonicalPhone: string
): Promise<boolean> {
  if (!canonicalPhone) return false;
  try {
    const { data } = await supabaseAdmin
      .from("warmup_external_quarantine")
      .select("promoted_to_crm_at")
      .eq("client_id", clientId)
      .eq("instance_name", instanceName)
      .eq("canonical_sender_phone", canonicalPhone)
      .maybeSingle();
    if (data && (data as { promoted_to_crm_at?: string | null }).promoted_to_crm_at) {
      return true;
    }
  } catch {
    /* tabela pode não existir antes da 031 */
  }
  return false;
}

async function recordQuarantineAndStats(params: {
  clientId: string;
  instanceName: string;
  canonicalPhone: string;
  remoteJid: string;
  senderName?: string | null;
  messageId?: string | null;
  messageText?: string | null;
  classification: "external_warmup_inbound" | "self_echo" | "quarantined_unknown";
  snap: ExternalShieldConfigSnapshot;
  runtimeState: MmzapShieldRuntimeState;
  nowMs: number;
}): Promise<{ consecutiveUnansweredSends: number }> {
  const {
    clientId,
    instanceName,
    canonicalPhone,
    remoteJid,
    senderName,
    messageId,
    messageText,
    classification,
    snap,
    runtimeState,
    nowMs,
  } = params;
  const nowIso = new Date(nowMs).toISOString();
  const preview = messageText ? String(messageText).trim().slice(0, 180) : null;

  // Marca messageId no estado durável imediatamente para garantir idempotência entre retries/webhooks
  const cleanMsgId = messageId ? String(messageId).trim() : "";
  if (cleanMsgId && !runtimeState.recentMessageIds.includes(cleanMsgId)) {
    runtimeState.recentMessageIds.push(cleanMsgId);
  }

  try {
    const { data: existing, error: selErr } = await supabaseAdmin
      .from("warmup_external_quarantine")
      .select("id, seen_count")
      .eq("client_id", clientId)
      .eq("instance_name", instanceName)
      .eq("canonical_sender_phone", canonicalPhone || remoteJid)
      .maybeSingle();
    if (selErr) throw selErr;

    if (existing?.id) {
      const { error: updErr } = await supabaseAdmin
        .from("warmup_external_quarantine")
        .update({
          remote_jid: remoteJid,
          sender_name: senderName || null,
          message_id: messageId || null,
          message_preview: preview,
          classification,
          seen_count: Number((existing as { seen_count?: number }).seen_count || 1) + 1,
          last_seen_at: nowIso,
        })
        .eq("id", existing.id);
      if (updErr) throw updErr;
    } else {
      const { error: insErr } = await supabaseAdmin.from("warmup_external_quarantine").insert({
        client_id: clientId,
        instance_name: instanceName,
        canonical_sender_phone: canonicalPhone || remoteJid,
        remote_jid: remoteJid,
        sender_name: senderName || null,
        message_id: messageId || null,
        message_preview: preview,
        source_tag: "mmzap",
        classification,
        seen_count: 1,
        first_seen_at: nowIso,
        last_seen_at: nowIso,
      });
      if (insErr) throw insErr;
    }
  } catch {
    // Fallback em app_settings se migration 031 ainda não rodou
    try {
      const key = `warmup_ext_quarantine_${clientId}`;
      const { data: sRow } = await supabaseAdmin
        .from("app_settings")
        .select("value")
        .eq("key", key)
        .maybeSingle();
      const list = sRow?.value ? (JSON.parse(String(sRow.value)) as ExternalQuarantineEntry[]) : [];
      const idx = list.findIndex(
        (e) => e.instance_name === instanceName && e.canonical_sender_phone === (canonicalPhone || remoteJid)
      );
      if (idx >= 0) {
        list[idx] = {
          ...list[idx],
          remote_jid: remoteJid,
          sender_name: senderName || list[idx].sender_name,
          message_id: messageId || list[idx].message_id,
          message_preview: preview || list[idx].message_preview,
          classification,
          seen_count: Number(list[idx].seen_count || 1) + 1,
          last_seen_at: nowIso,
        };
      } else {
        list.unshift({
          id: `${instanceName}:${canonicalPhone || remoteJid}`,
          client_id: clientId,
          instance_name: instanceName,
          canonical_sender_phone: canonicalPhone || remoteJid,
          remote_jid: remoteJid,
          sender_name: senderName || null,
          message_id: messageId || null,
          message_preview: preview,
          source_tag: "mmzap",
          classification,
          seen_count: 1,
          first_seen_at: nowIso,
          last_seen_at: nowIso,
          promoted_to_crm_at: null,
        });
      }
      await supabaseAdmin
        .from("app_settings")
        .upsert({ key, value: JSON.stringify(list.slice(0, 200)), updated_at: nowIso }, { onConflict: "key" });
    } catch { /* ignore */ }
  }

  if (classification === "self_echo") {
    const baseMmzapSentToday = Math.max(snap.external_mmzap_sent_today || 0, runtimeState.mmzapSentToday || 0);
    const nextMmzapSentToday = baseMmzapSentToday + 1;
    const nextMmzapSentTotal = (snap.external_mmzap_sent_total || 0) + 1;
    snap.external_mmzap_sent_today = nextMmzapSentToday;
    snap.external_mmzap_sent_total = nextMmzapSentTotal;

    runtimeState.consecutiveUnansweredSends = Math.max(0, runtimeState.consecutiveUnansweredSends || 0) + 1;
    runtimeState.mmzapSentToday = nextMmzapSentToday;
    runtimeState.lastSendAt = nowIso;
    runtimeState.updatedAt = nowIso;
    await saveMmzapShieldRuntimeState(clientId, instanceName, runtimeState);

    try {
      const { error } = await supabaseAdmin
        .from("whatsapp_warmup_configs")
        .update({
          external_mmzap_sent_today: nextMmzapSentToday,
          external_mmzap_sent_total: nextMmzapSentTotal,
          external_warmup_last_at: nowIso,
          last_activity_at: nowIso,
          updated_at: nowIso,
        })
        .eq("client_id", clientId)
        .eq("instance_name", instanceName);

      if (error && (String(error.code || "") === "42703" || String(error.code || "") === "PGRST204")) {
        await supabaseAdmin
          .from("whatsapp_warmup_configs")
          .update({
            last_activity_at: nowIso,
            updated_at: nowIso,
          })
          .eq("client_id", clientId)
          .eq("instance_name", instanceName);
      }
    } catch { /* ignore */ }

    if (snap.phone_number) {
      await savePhoneMemoryFromConfig(
        clientId,
        {
          instance_name: instanceName,
          phone_number: snap.phone_number,
          last_activity_at: nowIso,
          external_warmup_mode: snap.external_warmup_mode,
          external_mmzap_sent_today: nextMmzapSentToday,
          external_mmzap_sent_total: nextMmzapSentTotal,
          external_warmup_last_at: nowIso,
        }
      ).catch(() => null);
    }
  } else {
    const baseExtToday = Math.max(snap.external_warmup_inbound_today || 0, runtimeState.mmzapInboundToday || 0);
    const nextReceived = (snap.received_today || 0) + 1;
    const nextExtToday = baseExtToday + 1;
    const nextExtTotal = (snap.external_warmup_inbound_total || 0) + 1;
    snap.received_today = nextReceived;
    snap.external_warmup_inbound_today = nextExtToday;
    snap.external_warmup_inbound_total = nextExtTotal;

    // Resposta recebida zera imediatamente a sequência de envios sem resposta!
    runtimeState.consecutiveUnansweredSends = 0;
    runtimeState.mmzapInboundToday = nextExtToday;
    runtimeState.lastInboundAt = nowIso;
    runtimeState.updatedAt = nowIso;
    await saveMmzapShieldRuntimeState(clientId, instanceName, runtimeState);

    try {
      const { error } = await supabaseAdmin
        .from("whatsapp_warmup_configs")
        .update({
          received_today: nextReceived,
          external_warmup_inbound_today: nextExtToday,
          external_warmup_inbound_total: nextExtTotal,
          external_warmup_last_at: nowIso,
          last_activity_at: nowIso,
          updated_at: nowIso,
        })
        .eq("client_id", clientId)
        .eq("instance_name", instanceName);

      if (error && (String(error.code || "") === "42703" || String(error.code || "") === "PGRST204")) {
        await supabaseAdmin
          .from("whatsapp_warmup_configs")
          .update({
            received_today: nextReceived,
            last_activity_at: nowIso,
            updated_at: nowIso,
          })
          .eq("client_id", clientId)
          .eq("instance_name", instanceName);
      }
    } catch { /* ignore */ }

    if (snap.phone_number) {
      await savePhoneMemoryFromConfig(
        clientId,
        {
          instance_name: instanceName,
          phone_number: snap.phone_number,
          last_activity_at: nowIso,
          external_warmup_mode: snap.external_warmup_mode,
          external_warmup_inbound_today: nextExtToday,
          external_warmup_inbound_total: nextExtTotal,
          external_warmup_last_at: nowIso,
        }
      ).catch(() => null);
    }
  }

  // Kill-switch em tempo real (C5): avalia imediatamente após cada eco/inbound usando estado durável
  // (inclusive freio de 2 envios consecutivos sem resposta -> stop imediato sem esperar próximo tick!).
  if (snap.mmzap_browser_status === "running") {
    try {
      const governor = await getMmzapGovernorSettings(clientId);
      const decision = evaluateMmzapShiftGovernor({
        stage: snap.stage || 1,
        mmzapSentToday: snap.external_mmzap_sent_today || 0,
        mmzapInboundToday: snap.external_warmup_inbound_today || 0,
        internalSentToday: snap.sent_today || 0,
        receivedToday: snap.received_today || 0,
        dailyTarget: snap.daily_target || 20,
        mmzapMaxSendsOverride: snap.mmzap_max_sends_override ?? null,
        mmzapShiftStartedAt: snap.mmzap_shift_started_at ?? null,
        mmzapBrowserStatus: snap.mmzap_browser_status,
        consecutiveUnansweredSends: runtimeState.consecutiveUnansweredSends,
        governorSettings: governor,
        nowMs,
      });

      if (decision.shouldStop) {
        snap.mmzap_browser_status =
          decision.reason === "unanswered_brake" ? "paused_safety" : "idle";
        const { stopMmzapSessionForChip } = await import("./mmzap-browser-orchestrator");
        await stopMmzapSessionForChip(
          clientId,
          instanceName,
          decision.reason || "governor_stop"
        ).catch(() => null);
      }
    } catch {
      /* fail-open para nunca travar o webhook */
    }
  }

  return { consecutiveUnansweredSends: runtimeState.consecutiveUnansweredSends };
}

/**
 * Escudo de Compatibilidade Externa (ex: extensão MMZap no WhatsApp Web em multi-dispositivo).
 * Idempotente por `messageId` e compatível com webhooks `whatsapp` (Evolution v2) e `evolution-go`.
 */
export async function checkExternalWarmupInbound(
  input: CheckExternalWarmupInboundInput
): Promise<CheckExternalWarmupInboundResult> {
  const {
    clientId,
    instanceName,
    remoteJid: rawRemoteJid,
    remoteJidAlt: rawRemoteJidAlt,
    senderName,
    messageId,
    messageText,
    fromMe = false,
    nowMs = Date.now(),
  } = input;

  if (!clientId || !instanceName || !rawRemoteJid) {
    return { blocked: false, classification: "none" };
  }

  const remoteJid = normalizeWebhookRemoteJid(rawRemoteJid);
  const remoteJidAlt = rawRemoteJidAlt ? normalizeWebhookRemoteJid(rawRemoteJidAlt) : null;

  if (remoteJid.includes("@g.us") || remoteJid === "status@broadcast" || remoteJid.includes("@newsletter")) {
    return { blocked: false, classification: "none" };
  }

  if (!(await isTenantWarmupAdmin(clientId))) {
    return { blocked: false, classification: "none" };
  }

  const lockKey = `${clientId}:${instanceName}`;
  return withShieldInstanceLock(lockKey, async () => {
    // Em fromMe=true, sempre lê estado fresco do DB (evita race com cache RAM de 10s/30s)
    const snap = await loadExternalShieldConfig(clientId, instanceName, nowMs, Boolean(fromMe));
    if (!snap || snap.external_warmup_mode === "off") {
      return { blocked: false, classification: "none" };
    }

    const { canonical, variants } = resolveSenderPhoneVariants(remoteJid, remoteJidAlt);
    const runtimeState = await loadMmzapShieldRuntimeState(clientId, instanceName, nowMs);
    const cleanMsgId = messageId ? String(messageId).trim() : "";

    // Idempotência entre retries do webhook whatsapp e evolution-go
    if (cleanMsgId && runtimeState.recentMessageIds.includes(cleanMsgId)) {
      return {
        blocked: true,
        classification: fromMe ? "self_echo" : "external_warmup_inbound",
        reason: "external_warmup_duplicate_ignored",
        mode: snap.external_warmup_mode,
        canonicalPhone: canonical,
        duplicate: true,
        consecutiveUnansweredSends: runtimeState.consecutiveUnansweredSends,
      };
    }

    if (fromMe) {
      // Só classifica fromMe como self_echo do MMZap quando houver turno MMZap realmente ativo;
      // caso contrário, mensagens manuais do operador no celular para novos leads passam livremente.
      if (snap.mmzap_browser_status !== "running") {
        return { blocked: false, classification: "none", mode: snap.external_warmup_mode, canonicalPhone: canonical };
      }
      if (
        (cleanMsgId && (isAiSend(cleanMsgId) || isWarmupSend(cleanMsgId) || isManualSend(cleanMsgId))) ||
        isPendingAutomatedSend(instanceName, remoteJid, messageText || "")
      ) {
        return { blocked: false, classification: "none", mode: snap.external_warmup_mode, canonicalPhone: canonical };
      }
      const isCrmLead = await isKnownCrmOrCampaignSender(clientId, remoteJid, variants);
      if (isCrmLead) {
        return { blocked: false, classification: "none", mode: snap.external_warmup_mode, canonicalPhone: canonical };
      }
      if (snap.external_warmup_mode === "receive_only" || looksLikeExternalWarmupText(messageText)) {
        const stats = await recordQuarantineAndStats({
          clientId,
          instanceName,
          canonicalPhone: canonical,
          remoteJid,
          senderName,
          messageId: cleanMsgId || null,
          messageText,
          classification: "self_echo",
          snap,
          runtimeState,
          nowMs,
        });
        return {
          blocked: true,
          classification: "self_echo",
          reason: "external_warmup_self_echo",
          mode: snap.external_warmup_mode,
          canonicalPhone: canonical,
          consecutiveUnansweredSends: stats.consecutiveUnansweredSends,
        };
      }
      return { blocked: false, classification: "none", mode: snap.external_warmup_mode, canonicalPhone: canonical };
    }

    // Leads reais do CRM ou alvos ativos de campanha NUNCA são interceptados
    const isKnownLead = await isKnownCrmOrCampaignSender(clientId, remoteJid, variants);
    if (isKnownLead) {
      return { blocked: false, classification: "none", mode: snap.external_warmup_mode, canonicalPhone: canonical };
    }

    const promoted = await isPromotedFromQuarantine(clientId, instanceName, canonical);
    if (promoted) {
      return { blocked: false, classification: "none", mode: snap.external_warmup_mode, canonicalPhone: canonical };
    }

    // Em hybrid_quarantine, mensagens com intenção comercial clara passam direto para a Sarah/CRM
    if (snap.external_warmup_mode === "hybrid_quarantine" && !looksLikeExternalWarmupText(messageText)) {
      return { blocked: false, classification: "none", mode: snap.external_warmup_mode, canonicalPhone: canonical };
    }

    const classification: "external_warmup_inbound" | "quarantined_unknown" =
      looksLikeExternalWarmupText(messageText) ? "external_warmup_inbound" : "quarantined_unknown";

    const stats = await recordQuarantineAndStats({
      clientId,
      instanceName,
      canonicalPhone: canonical,
      remoteJid,
      senderName,
      messageId: cleanMsgId || null,
      messageText,
      classification,
      snap,
      runtimeState,
      nowMs,
    });

    // Marca leitura passiva (tick azul) com atraso humano, mas JAMAIS responde de volta
    if (snap.enable_blue_ticks && cleanMsgId) {
      const readDelayMs = calculateReadReceiptDelayMs(false);
      await enqueuePendingWarmupAction(clientId, {
        type: "read",
        dueAt: nowMs + readDelayMs,
        actorInstance: instanceName,
        peerInstance: "external_mmzap",
        actorPhone: snap.phone_number || "",
        peerPhone: canonical,
        targetJid: remoteJid,
        messageId: cleanMsgId,
        delayMs: readDelayMs,
      }).catch(() => {});
    }

    return {
      blocked: true,
      classification,
      reason:
        snap.external_warmup_mode === "receive_only"
          ? "external_warmup_receive_only"
          : "external_warmup_hybrid_quarantine",
      mode: snap.external_warmup_mode,
      canonicalPhone: canonical,
      consecutiveUnansweredSends: stats.consecutiveUnansweredSends,
    };
  });
}

export async function listExternalQuarantineEntries(
  clientId: string,
  opts?: { instanceName?: string | null; limit?: number }
): Promise<ExternalQuarantineEntry[]> {
  const limit = Math.max(1, Math.min(200, opts?.limit ?? 50));
  try {
    let q = supabaseAdmin
      .from("warmup_external_quarantine")
      .select("*")
      .eq("client_id", clientId)
      .order("last_seen_at", { ascending: false })
      .limit(limit);
    if (opts?.instanceName) {
      q = q.eq("instance_name", opts.instanceName);
    }
    const { data, error } = await q;
    if (!error && Array.isArray(data)) {
      return data as ExternalQuarantineEntry[];
    }
  } catch { /* fallback */ }

  try {
    const { data: sRow } = await supabaseAdmin
      .from("app_settings")
      .select("value")
      .eq("key", `warmup_ext_quarantine_${clientId}`)
      .maybeSingle();
    if (!sRow?.value) return [];
    let list = JSON.parse(String(sRow.value)) as ExternalQuarantineEntry[];
    if (opts?.instanceName) {
      list = list.filter((e) => e.instance_name === opts.instanceName);
    }
    return list.slice(0, limit);
  } catch {
    return [];
  }
}

export async function promoteQuarantineEntryToCrm(
  clientId: string,
  entryIdOrPhone: string,
  instanceName?: string | null
): Promise<{ ok: boolean }> {
  const nowIso = new Date().toISOString();
  try {
    let q = supabaseAdmin
      .from("warmup_external_quarantine")
      .update({ promoted_to_crm_at: nowIso })
      .eq("client_id", clientId);
    if (/^[0-9a-f-]{36}$/i.test(entryIdOrPhone)) {
      q = q.eq("id", entryIdOrPhone);
    } else {
      q = q.eq("canonical_sender_phone", canonicalBrazilPhoneKey(entryIdOrPhone) || entryIdOrPhone);
      if (instanceName) q = q.eq("instance_name", instanceName);
    }
    const { error } = await q;
    if (!error) return { ok: true };
  } catch { /* fallback */ }

  try {
    const key = `warmup_ext_quarantine_${clientId}`;
    const { data: sRow } = await supabaseAdmin
      .from("app_settings")
      .select("value")
      .eq("key", key)
      .maybeSingle();
    if (!sRow?.value) return { ok: false };
    const list = JSON.parse(String(sRow.value)) as ExternalQuarantineEntry[];
    let found = false;
    for (const item of list) {
      if (
        item.id === entryIdOrPhone ||
        item.canonical_sender_phone === (canonicalBrazilPhoneKey(entryIdOrPhone) || entryIdOrPhone)
      ) {
        item.promoted_to_crm_at = nowIso;
        found = true;
      }
    }
    if (found) {
      await supabaseAdmin
        .from("app_settings")
        .upsert({ key, value: JSON.stringify(list), updated_at: nowIso }, { onConflict: "key" });
    }
    return { ok: found };
  } catch {
    return { ok: false };
  }
}
