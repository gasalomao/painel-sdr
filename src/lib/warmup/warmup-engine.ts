import { supabaseAdmin } from "@/lib/supabase_admin";
import { evolution } from "@/lib/evolution";
import * as channel from "@/lib/channel";
import { WHATSAPP_PROVIDERS, isInstagramProvider } from "@/lib/providers/types";
import { generateText } from "@/lib/ai-provider";
import { sanitizeAgentAnswer } from "@/lib/agent-format";
import { getAiKeys } from "@/lib/ai-keys";
import { registerWarmupSend } from "@/lib/manual-send-registry";
import { guardTenantAiQuota } from "@/lib/ai-quota-guard";
import { getRandomWarmupVoice, getRandomWarmupVoiceBase64 } from "./warmup-audio";
import {
  blacklistInstanceProxy,
  ensureProxyForInstance,
  getProxyPoolOverviewCache,
  recordInstanceProxyStrike,
} from "@/lib/proxy-pool";
import {
  claimAndRunPendingWarmupAction,
  enqueuePendingWarmupAction,
} from "./warmup-pending-actions";
import { invalidateWarmupFirewallCache, persistResolvedChipPhone } from "./warmup-firewall";
import { createDynamicWarmupSticker } from "./warmup-media";
import {
  markPhoneDisconnected,
  markPhonePostBanRehab,
  pruneMapToLimit,
  savePhoneMemoryFromConfig,
} from "./warmup-phone-memory";
import {
  calculateInterConversationCooldownSec,
  calculateReactionDelayMs,
  calculateReadReceiptDelayMs,
  calculateTypingDuration,
  getRandomCasualVoiceNote,
  getRandomReaction,
  getRandomStatusQuote,
  pickVariedFallbackTurnText,
  WARMUP_THEMES,
} from "./warmup-dialogues";
import {
  enterDefenseState,
  loadMetaChipState,
  markChipBannedPermanently,
  recordMetaTelemetryEvent,
  saveMetaChipState,
} from "./meta-trust-engine";
import {
  listAnchorContacts,
  triggerCascadeGraphQuarantine,
} from "./chip-reputation-governor";
import {
  STAGE_DEFAULTS,
  type ChipCohort,
  type ChipReadinessSummary,
  type ChipReadinessTier,
  type ExternalWarmupMode,
  type MetaFsmState,
  type WarmupConfig,
  type WarmupConversation,
  type WarmupConversationTurn,
  type WarmupLog,
  type WarmupPurpose,
  type WarmupStage,
} from "./warmup-types";

export type { ChipReadinessSummary, ChipReadinessTier };

// Base64 de um áudio sintético super leve de voz silenciosa/neutra (OPUS) para fallback de PTT
const CASUAL_OPUS_BASE64 = "GkXfo59ChoEBQveBAULygQRC84EIQoKEd2VibUKHgQRChYECGFOAZwEAAAAAAAA+1icBAAAAAAAAPtYnAQAAAAAAAA==";

// Memória recente por instância para evitar repetição das mesmas frases em conversas seguidas (A3 + A5: 50 frases + persistência)
const _recentTextsBySender = new Map<string, string[]>();
const _providerCache = new Map<string, { provider: string; at: number }>();
const _statusCooldownUntil = new Map<string, number>();
const _recent515ByInstance = new Map<string, number>();
const _persistedPairCooldowns = new Map<string, number>();
const _safetyStateHydratedTenants = new Set<string>();
const MAX_RECENT_TEXTS_PER_SENDER = 50;
const STATUS_ERROR_COOLDOWN_MS = 6 * 60 * 60 * 1000;
const RACE_515_WINDOW_MS = 90 * 1000;
const SAFETY_STATE_PREFIX = "warmup_safety_state:";

interface PersistedSafetyState {
  flaps: Record<string, number[]>;
  deliveryErrors: Record<string, number[]>;
  recent515: Record<string, number>;
  statusCooldowns: Record<string, number>;
  pairCooldowns: Record<string, number>;
  recentTexts: Record<string, string[]>;
  updatedAt: string;
}

async function hydrateSafetyStateIfNeeded(clientId: string): Promise<void> {
  if (!clientId || _safetyStateHydratedTenants.has(clientId)) return;
  _safetyStateHydratedTenants.add(clientId);
  try {
    // Em mocks de worker onde `app_settings` não existe ou onde a conversa usa spy estrito em `from()`,
    // evitamos chamar `supabaseAdmin.from("app_settings")` quando apenas checamos `evaluateDailyAutoProgress`.
    if (typeof supabaseAdmin?.from !== "function") return;
    const { data } = await supabaseAdmin
      .from("app_settings")
      .select("value")
      .eq("key", `${SAFETY_STATE_PREFIX}${clientId}`)
      .maybeSingle();
    if (!data?.value) return;
    const parsed = JSON.parse(String(data.value)) as Partial<PersistedSafetyState>;
    const now = Date.now();
    if (parsed.flaps && typeof parsed.flaps === "object") {
      for (const [k, list] of Object.entries(parsed.flaps)) {
        if (Array.isArray(list)) {
          const valid = list.filter((ts) => Number.isFinite(ts) && now - ts < TRANSIENT_FLAP_WINDOW_MS);
          if (valid.length > 0 && !_transientDisconnectFlaps.has(k)) {
            _transientDisconnectFlaps.set(k, valid);
          }
        }
      }
    }
    if (parsed.deliveryErrors && typeof parsed.deliveryErrors === "object") {
      for (const [k, list] of Object.entries(parsed.deliveryErrors)) {
        if (Array.isArray(list)) {
          const valid = list.filter((ts) => Number.isFinite(ts) && now - ts < DELIVERY_BURST_WINDOW_MS);
          if (valid.length > 0 && !_deliveryErrorBurstByInstance.has(k)) {
            _deliveryErrorBurstByInstance.set(k, valid);
          }
        }
      }
    }
    if (parsed.recent515 && typeof parsed.recent515 === "object") {
      for (const [k, ts] of Object.entries(parsed.recent515)) {
        if (Number.isFinite(ts) && now - ts < RACE_515_WINDOW_MS && !_recent515ByInstance.has(k)) {
          _recent515ByInstance.set(k, ts);
        }
      }
    }
    if (parsed.statusCooldowns && typeof parsed.statusCooldowns === "object") {
      for (const [k, until] of Object.entries(parsed.statusCooldowns)) {
        if (Number.isFinite(until) && until > now && !_statusCooldownUntil.has(k)) {
          _statusCooldownUntil.set(k, until);
        }
      }
    }
    if (parsed.pairCooldowns && typeof parsed.pairCooldowns === "object") {
      for (const [k, until] of Object.entries(parsed.pairCooldowns)) {
        if (Number.isFinite(until) && until > now && !_persistedPairCooldowns.has(k)) {
          _persistedPairCooldowns.set(k, until);
        }
      }
    }
    if (parsed.recentTexts && typeof parsed.recentTexts === "object") {
      for (const [sender, texts] of Object.entries(parsed.recentTexts)) {
        if (Array.isArray(texts) && texts.length > 0 && !_recentTextsBySender.has(sender)) {
          _recentTextsBySender.set(sender, texts.slice(-MAX_RECENT_TEXTS_PER_SENDER));
        }
      }
    }
  } catch {
    /* fallback seguro em RAM */
  }
}

async function persistSafetyStateBestEffort(clientId: string): Promise<void> {
  if (!clientId) return;
  const now = Date.now();
  const prefix = `${clientId}:`;

  const flaps: Record<string, number[]> = {};
  for (const [k, v] of _transientDisconnectFlaps.entries()) {
    if (k.startsWith(prefix)) {
      const valid = v.filter((ts) => now - ts < TRANSIENT_FLAP_WINDOW_MS);
      if (valid.length > 0) flaps[k] = valid;
    }
  }

  const deliveryErrors: Record<string, number[]> = {};
  for (const [k, v] of _deliveryErrorBurstByInstance.entries()) {
    if (k.startsWith(prefix)) {
      const valid = v.filter((ts) => now - ts < DELIVERY_BURST_WINDOW_MS);
      if (valid.length > 0) deliveryErrors[k] = valid;
    }
  }

  const recent515: Record<string, number> = {};
  for (const [k, ts] of _recent515ByInstance.entries()) {
    if (k.startsWith(prefix) && now - ts < RACE_515_WINDOW_MS) {
      recent515[k] = ts;
    }
  }

  const statusCooldowns: Record<string, number> = {};
  for (const [k, until] of _statusCooldownUntil.entries()) {
    if (k.startsWith(prefix) && until > now) {
      statusCooldowns[k] = until;
    }
  }

  const pairCooldowns: Record<string, number> = {};
  for (const [k, until] of _persistedPairCooldowns.entries()) {
    if (k.startsWith(prefix) && until > now) {
      pairCooldowns[k] = until;
    }
  }

  const recentTexts: Record<string, string[]> = {};
  for (const [k, list] of _recentTextsBySender.entries()) {
    if (k.startsWith(prefix) && list.length > 0) {
      recentTexts[k] = list.slice(-MAX_RECENT_TEXTS_PER_SENDER);
    }
  }

  const snapshot: PersistedSafetyState = {
    flaps,
    deliveryErrors,
    recent515,
    statusCooldowns,
    pairCooldowns,
    recentTexts,
    updatedAt: new Date(now).toISOString(),
  };

  try {
    await supabaseAdmin
      .from("app_settings")
      .upsert(
        {
          key: `${SAFETY_STATE_PREFIX}${clientId}`,
          value: JSON.stringify(snapshot),
          updated_at: snapshot.updatedAt,
        },
        { onConflict: "key" }
      );
  } catch {
    /* persistência best-effort */
  }
}

export async function recordPairCooldown(
  clientId: string,
  pairKey: string,
  untilMs: number
): Promise<void> {
  if (!clientId || !pairKey) return;
  pruneMapToLimit(_persistedPairCooldowns, 3000);
  _persistedPairCooldowns.set(`${clientId}:${pairKey}`, untilMs);
  await persistSafetyStateBestEffort(clientId);
}

export async function getPairCooldownUntil(
  clientId: string,
  pairKey: string
): Promise<number> {
  await hydrateSafetyStateIfNeeded(clientId);
  return _persistedPairCooldowns.get(`${clientId}:${pairKey}`) || 0;
}

/**
 * Amostrador Log-Normal (Box-Muller) para atrasos humanos realistas com cauda
 * longa natural (CV > 0.45), substituindo intervalos uniformes/mecânicos.
 */
export function sampleLogNormalMs(
  medianMs: number,
  sigma = 0.52,
  minMs = 1500,
  maxMs = 600_000
): number {
  const safeMedian = Math.max(100, medianMs);
  const u1 = Math.max(1e-7, Math.random());
  const u2 = Math.random();
  const z = Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
  const raw = safeMedian * Math.exp(sigma * z);
  return Math.round(Math.min(maxMs, Math.max(minMs, raw)));
}

/**
 * Jitter inicial anti-cron (quebra a assinatura temporal `:50–:19` do ticker de 60s).
 */
export function sampleAntiCronJitterMs(maxMs = 28_000): number {
  if (process.env.VITEST === "true" || process.env.NODE_ENV === "test") return 0;
  return Math.floor(Math.random() * Math.max(1000, maxMs));
}

function getWarmupWhatsappProviders(): string[] {
  return [...WHATSAPP_PROVIDERS];
}

function isWarmupWhatsappProvider(provider: string | null | undefined): boolean {
  const raw = String(provider || "").trim().toLowerCase();
  if (!raw) return true;
  if (isInstagramProvider(raw)) return false;
  return getWarmupWhatsappProviders().includes(raw);
}

async function resolveWarmupChannelProvider(clientId: string, instanceName: string): Promise<string> {
  const key = `${clientId}:${instanceName}`;
  const cached = _providerCache.get(key);
  if (cached && Date.now() - cached.at < 60_000) return cached.provider;
  try {
    const { data } = await supabaseAdmin
      .from("channel_connections")
      .select("provider")
      .eq("client_id", clientId)
      .eq("instance_name", instanceName)
      .maybeSingle();
    const provider = String((data as { provider?: string | null } | null)?.provider || "evolution");
    pruneMapToLimit(_providerCache, 2000);
    _providerCache.set(key, { provider, at: Date.now() });
    return provider;
  } catch {
    return "evolution";
  }
}

export function recordRecentWarmupText(
  senderKey: string,
  text: string,
  clientId?: string
): void {
  const clean = text.trim();
  if (!clean) return;
  pruneMapToLimit(_recentTextsBySender, 2000);
  const effectiveKey = clientId ? `${clientId}:${senderKey}` : senderKey;
  const list = _recentTextsBySender.get(effectiveKey) || [];
  list.push(clean);
  if (list.length > MAX_RECENT_TEXTS_PER_SENDER) {
    list.splice(0, list.length - MAX_RECENT_TEXTS_PER_SENDER);
  }
  _recentTextsBySender.set(effectiveKey, list);
  if (clientId && typeof supabaseAdmin?.from === "function") {
    void persistSafetyStateBestEffort(clientId);
  }
}

export function getRecentWarmupTexts(senderKey: string, clientId?: string): string[] {
  const effectiveKey = clientId ? `${clientId}:${senderKey}` : senderKey;
  return _recentTextsBySender.get(effectiveKey) || _recentTextsBySender.get(senderKey) || [];
}

/**
 * Resolve um nome humano limpo para vCard (NUNCA expõe `instance_name` técnico como `00000_numero2`).
 */
export async function resolveHumanProfileName(
  clientId: string,
  instanceName: string
): Promise<string> {
  const sanitizeCandidate = (raw?: string | null): string | null => {
    const text = String(raw || "").trim();
    if (!text || text.length < 2) return null;
    // Rejeita nomes claramente técnicos (ex: 00000_DD_11, 00000_numero2, chip_01, inst-1)
    if (/^(?:\d{3,}_|chip[_-]|inst[_-]|wa[_-])/i.test(text) || /_\d+$/.test(text)) {
      return null;
    }
    return text.replace(/[\r\n;,]/g, " ").trim().slice(0, 48);
  };

  try {
    const { data } = await supabaseAdmin
      .from("channel_connections")
      .select("provider, provider_config")
      .eq("client_id", clientId)
      .eq("instance_name", instanceName)
      .maybeSingle();
    const row = data as { provider?: string | null; provider_config?: Record<string, unknown> | null } | null;
    if (row && !isWarmupWhatsappProvider(row.provider)) {
      return "Atendimento";
    }
    const pCfg = row?.provider_config;
    const fromCfg =
      sanitizeCandidate(pCfg?.profile_name as string | undefined) ||
      sanitizeCandidate(pCfg?.push_name as string | undefined) ||
      sanitizeCandidate(pCfg?.profileName as string | undefined) ||
      sanitizeCandidate(pCfg?.display_name as string | undefined);
    if (fromCfg) return fromCfg;
  } catch {
    /* fallback seguro */
  }

  const fromName = sanitizeCandidate(instanceName);
  if (fromName) return fromName;

  return "Atendimento Comercial";
}

/**
 * Retorna a hora atual no fuso horário brasileiro (America/Sao_Paulo).
 */
export function getBrazilHour(date = new Date()): number {
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Sao_Paulo",
    hour: "numeric",
    hour12: false,
  });
  const parsed = parseInt(formatter.format(date), 10);
  return Number.isNaN(parsed) ? date.getHours() : parsed % 24;
}

/**
 * Verifica se a hora atual está dentro da janela de operação permitida.
 */
export function isWithinOperatingHours(
  startHour: number,
  endHour: number,
  date = new Date()
): boolean {
  const currentHour = getBrazilHour(date);
  if (startHour <= endHour) {
    return currentHour >= startHour && currentHour < endHour;
  }
  return currentHour >= startHour || currentHour < endHour;
}

function hashSeed(input: string): number {
  let h = 2166136261;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

/**
 * Minutos decorridos desde 00:00 no fuso de Brasília (0..1439).
 */
export function getBrazilMinutesOfDay(date = new Date()): number {
  const hour = getBrazilHour(date);
  const minuteStr = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Sao_Paulo",
    minute: "numeric",
  }).format(date);
  const minute = parseInt(minuteStr, 10);
  return hour * 60 + (Number.isNaN(minute) ? date.getMinutes() : minute);
}

/**
 * Curva horária orgânica não-linear:
 * - Aplica jitter determinístico diário (+/- 22 min) na abertura e fechamento da janela
 *   para janelas regulares (>= 4h e < 24h), evitando todos os chips acordarem/dormirem
 *   no segundo exato das 08:00 e 21:00.
 * - Detecta faixas de pausa de refeição (12h10–13h15 e 19h15–19h45 BRT) para reduzir
 *   início de novas conversas no horário de almoço/jantar.
 */
export function getOrganicScheduleDecision(
  instanceName: string,
  startHour: number,
  endHour: number,
  date = new Date()
): { allowed: boolean; inLunchLull: boolean; startMinuteOffset: number; endMinuteOffset: number } {
  const baseAllowed = isWithinOperatingHours(startHour, endHour, date);
  if (!baseAllowed) {
    return { allowed: false, inLunchLull: false, startMinuteOffset: 0, endMinuteOffset: 0 };
  }

  const dayKey = getBrazilDayKey(date);
  const spanHours = startHour <= endHour ? endHour - startHour : 24 - startHour + endHour;
  const totalMinutes = getBrazilMinutesOfDay(date);

  // Jitter diário nos limites apenas em janelas operacionais regulares (>= 4h e < 24h)
  let startMinuteOffset = 0;
  let endMinuteOffset = 0;
  if (spanHours >= 4 && spanHours < 24) {
    const startSeed = hashSeed(`${instanceName}:${dayKey}:start`);
    const endSeed = hashSeed(`${instanceName}:${dayKey}:end`);
    // Entre +3 e +24 min na abertura; -3 a -24 min antes do encerramento
    startMinuteOffset = 3 + (startSeed % 22);
    endMinuteOffset = -(3 + (endSeed % 22));

    const openMinute = startHour * 60 + startMinuteOffset;
    const closeMinute = endHour * 60 + endMinuteOffset;

    if (startHour < endHour && (totalMinutes < openMinute || totalMinutes >= closeMinute)) {
      return { allowed: false, inLunchLull: false, startMinuteOffset, endMinuteOffset };
    }
  }

  const inLunchLull =
    (totalMinutes >= 12 * 60 + 10 && totalMinutes <= 13 * 60 + 15) ||
    (totalMinutes >= 19 * 60 + 15 && totalMinutes <= 19 * 60 + 45);

  return { allowed: true, inLunchLull, startMinuteOffset, endMinuteOffset };
}

/**
 * Chave do dia civil brasileiro (YYYY-MM-DD), usada para reset diário idempotente.
 */
export function getBrazilDayKey(date: Date | string = new Date()): string {
  try {
    const value = typeof date === "string" ? new Date(date) : date;
    return new Intl.DateTimeFormat("en-CA", {
      timeZone: "America/Sao_Paulo",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(value);
  } catch {
    return "";
  }
}

/**
 * Verifica se duas datas caem no mesmo dia civil no Brasil.
 */
export function isSameBrazilDay(
  d1: Date | string,
  d2: Date | string = new Date()
): boolean {
  try {
    const f = new Intl.DateTimeFormat("en-CA", {
      timeZone: "America/Sao_Paulo",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    });
    const date1 = typeof d1 === "string" ? new Date(d1) : d1;
    const date2 = typeof d2 === "string" ? new Date(d2) : d2;
    return f.format(date1) === f.format(date2);
  } catch {
    return false;
  }
}

/**
 * Fase máxima permitida pela idade real (dias ativos) do chip quando o
 * piloto automático está ligado (calibragem Nov 2026):
 * - Dias 1..3: Fase 1 (Frio / Berçário)
 * - Dias 4..7: Fase 2 (Morno / Pronto para Inbound)
 * - Dias 8..14: Fase 3 (Quente / Prospecção Leve)
 * - Dia 15+: Fase 4 (Blindado / Produção Completa; Dia 21+ = Veterano)
 */
export function getMaxStageForDaysActive(daysActive: number): WarmupStage {
  if (daysActive >= 15) return 4;
  if (daysActive >= 8) return 3;
  if (daysActive >= 4) return 2;
  return 1;
}

/**
 * Calcula os dias civis reais desde `created_at` no fuso de Brasília.
 */
export function calculateElapsedDaysFromCreatedAt(
  createdAt?: string | null,
  nowIso: string = new Date().toISOString()
): number | null {
  if (!createdAt) return null;
  const createdKey = getBrazilDayKey(createdAt);
  const todayKey = getBrazilDayKey(nowIso);
  if (!createdKey || !todayKey) return null;
  const createdDate = new Date(`${createdKey}T12:00:00Z`);
  const todayDate = new Date(`${todayKey}T12:00:00Z`);
  const elapsed = Math.floor((todayDate.getTime() - createdDate.getTime()) / 86_400_000) + 1;
  return Number.isFinite(elapsed) && elapsed >= 1 ? elapsed : null;
}

/**
 * Teto de envios por hora para distribuir a meta diária suavemente ao longo
 * da janela comercial (evita disparar 50 mensagens em 3h pela manhã).
 */
export function getHourlySendCap(cfg: WarmupConfig, effectiveDailyTarget: number): number {
  const start = cfg.allowed_start_hour ?? 8;
  const end = cfg.allowed_end_hour ?? 21;
  const windowHours = Math.max(6, end >= start ? end - start : 24 - start + end);
  const avgPerHour = effectiveDailyTarget / windowHours;
  const stageMaxByHour: Record<WarmupStage, number> = {
    1: 3,
    2: 5,
    3: 8,
    4: 10,
  };
  const stageCap = stageMaxByHour[(cfg.stage || 1) as WarmupStage] || 6;
  return Math.max(2, Math.min(stageCap, Math.ceil(avgPerHour * 1.45)));
}

/**
 * Indica se a data cai no sábado ou domingo (horário oficial de Brasília).
 */
export function isBrazilWeekend(date: Date = new Date()): boolean {
  try {
    const weekday = new Intl.DateTimeFormat("en-US", {
      timeZone: "America/Sao_Paulo",
      weekday: "short",
    }).format(date);
    return weekday === "Sat" || weekday === "Sun";
  } catch {
    const day = date.getDay();
    return day === 0 || day === 6;
  }
}

/**
 * Curva circadiana de ritmo horário:
 * - Picos naturais de atividade humana pela manhã (09-11h) e tarde (14-17h)
 * - Queda natural no almoço (12-13h), início/fim de expediente e desaceleração (~45%) no fim de semana.
 */
export function getCircadianHourlyCap(
  cfg: WarmupConfig,
  effectiveDailyTarget: number,
  date: Date = new Date()
): number {
  const baseCap = getHourlySendCap(cfg, effectiveDailyTarget);
  const hour = getBrazilHour(date);
  const weekendFactor = isBrazilWeekend(date) ? 0.55 : 1;

  let hourWeight = 1;
  if (hour >= 9 && hour <= 11) hourWeight = 1.15;
  else if (hour >= 12 && hour <= 13) hourWeight = 0.55;
  else if (hour >= 14 && hour <= 17) hourWeight = 1.15;
  else if (hour >= 18 && hour <= 19) hourWeight = 0.75;
  else if (hour >= 20 || hour < 6) hourWeight = 0.45;
  else hourWeight = 0.7; // 06h-08h

  return Math.max(1, Math.round(baseCap * weekendFactor * hourWeight));
}

/**
 * Resolve o telefone do WhatsApp associado à instância via channel_connections ou Evolution.
 */
export async function resolveInstancePhone(
  instanceName: string,
  clientId: string
): Promise<string | null> {
  // 1. Tenta ler de whatsapp_warmup_configs
  try {
    const { data: warmupCfg } = await supabaseAdmin
      .from("whatsapp_warmup_configs")
      .select("phone_number")
      .eq("instance_name", instanceName)
      .eq("client_id", clientId)
      .maybeSingle();

    if (warmupCfg?.phone_number && warmupCfg.phone_number.trim()) {
      return warmupCfg.phone_number.trim().replace(/\D/g, "");
    }
  } catch { }

  // 2. Tenta ler de channel_connections (provider_config) — apenas providers WhatsApp
  try {
    const { data: conn } = await supabaseAdmin
      .from("channel_connections")
      .select("provider, provider_config")
      .eq("instance_name", instanceName)
      .eq("client_id", clientId)
      .maybeSingle();

    const typedConn = conn as { provider?: string | null; provider_config?: Record<string, unknown> | null } | null;
    if (typedConn && !isWarmupWhatsappProvider(typedConn.provider)) {
      return null;
    }

    const pConfig = typedConn?.provider_config ?? undefined;
    const candidate = pConfig?.owner_phone || pConfig?.owner_jid || null;

    if (candidate) {
      const clean = String(candidate).replace(/@.*$/, "").replace(/\D/g, "");
      if (clean.length >= 10) {
        persistResolvedChipPhone(clientId, instanceName, clean).catch(() => { });
        invalidateWarmupFirewallCache(clientId);
        return clean;
      }
    }
  } catch { }

  // 3. Fallback: consulta ao vivo status via channel router (suporta evolution v2 e evolution_go)
  try {
    const provider = await resolveWarmupChannelProvider(clientId, instanceName);
    if (!isWarmupWhatsappProvider(provider)) return null;
    const st =
      provider === "evolution_go"
        ? await channel.getStatus(instanceName)
        : await evolution.getStatus(instanceName);
    const stData = (st?.data || {}) as {
      owner?: string;
      ownerJid?: string;
      instance?: { owner?: string; ownerJid?: string };
    };
    const owner =
      stData.instance?.owner ||
      stData.owner ||
      stData.ownerJid ||
      stData.instance?.ownerJid ||
      null;
    if (owner) {
      const clean = String(owner).replace(/@.*$/, "").replace(/\D/g, "");
      if (clean.length >= 10) {
        persistResolvedChipPhone(clientId, instanceName, clean).catch(() => { });
        invalidateWarmupFirewallCache(clientId);
        return clean;
      }
    }
  } catch { }

  return null;
}

/**
 * Gera mensagem de aquecimento usando o modelo de IA configurado ou diálogos nativos variados.
 */
export async function generateWarmupMessage(opts: {
  theme: string;
  speakerRole: "A" | "B";
  history: WarmupConversationTurn[];
  aiModel?: string;
  customPrompt?: string | null;
  senderInstance?: string;
  clientId?: string;
  conversationId?: string;
  now?: Date;
}): Promise<{ text: string; provider: string; modelUsed: string }> {
  const { theme, speakerRole, history, aiModel, customPrompt, senderInstance, clientId, conversationId, now = new Date() } = opts;

  if (clientId) {
    await hydrateSafetyStateIfNeeded(clientId);
  }

  const historyTexts = history.map((h) => h.text).filter(Boolean);
  const recentSenderTexts = senderInstance ? getRecentWarmupTexts(senderInstance, clientId) : [];
  const usedTexts = [...historyTexts, ...recentSenderTexts];

  if (!aiModel || aiModel === "fallback" || aiModel === "nativo") {
    const text = pickVariedFallbackTurnText({
      theme,
      stepIndex: history.length,
      usedTexts,
      conversationId,
      now,
    });
    if (senderInstance) recordRecentWarmupText(senderInstance, text, clientId);
    return {
      text,
      provider: "native_fallback",
      modelUsed: "dialogue_bank_pt_br",
    };
  }

  try {
    // Respeita a cota mensal de IA do tenant antes de chamar qualquer provedor LLM
    if (clientId) {
      const quota = await guardTenantAiQuota(clientId, false);
      if (quota && quota.allowed === false) {
        const text = pickVariedFallbackTurnText({
          theme,
          stepIndex: history.length,
          usedTexts,
          conversationId,
          now,
        });
        if (senderInstance) recordRecentWarmupText(senderInstance, text, clientId);
        return {
          text,
          provider: "native_fallback",
          modelUsed: "dialogue_bank_pt_br",
        };
      }
    }

    const keys = await getAiKeys();
    const hasAnyKey = Boolean(
      keys.gemini ||
      keys.openrouter ||
      (Array.isArray(keys.openrouterKeys) && keys.openrouterKeys.length > 0) ||
      keys.nvidia ||
      (keys.gatewayBaseUrl && keys.gatewayApiKey)
    );

    if (!hasAnyKey) {
      const text = pickVariedFallbackTurnText({
        theme,
        stepIndex: history.length,
        usedTexts,
        conversationId,
        now,
      });
      if (senderInstance) recordRecentWarmupText(senderInstance, text, clientId);
      return {
        text,
        provider: "native_fallback",
        modelUsed: "dialogue_bank_pt_br",
      };
    }

    const recentHistoryText = history
      .slice(-5)
      .map((h) => `${h.sender}: ${h.text}`)
      .join("\n");

    const themeObj = WARMUP_THEMES.find((t) => t.id === theme) || WARMUP_THEMES[0];
    const avoidSample = usedTexts.slice(-12).join(" | ");
    const resolvedModelRef = aiModel === "auto:free" ? "auto:free-fast" : aiModel;

    const systemPrompt = `Você é um usuário brasileiro casual conversando no WhatsApp com um amigo próximo sobre ${themeObj.label}.
REGRAS OBRIGATÓRIAS:
1. Escreva EXATAMENTE UMA mensagem curta e natural em português brasileiro (como alguém digita no WhatsApp pelo celular, entre 4 e 18 palavras).
2. Use linguagem casual e gírias leves (ex: 'blz', 'show', 'tbm', 'vc', 'kkk', 'mano', 'cara', 'valeu').
3. NUNCA faça ofertas comerciais, nunca fale como atendente, robô ou empresa.
4. Mantenha coerência com as mensagens anteriores e NÃO repita frases já ditas (${avoidSample || "nenhuma"}).
5. Devolva APENAS o texto da mensagem, sem aspas, sem JSON, sem explicações.`;

    const userPrompt =
      history.length === 0
        ? `Inicie a conversa casualmente com um cumprimento e uma frase sobre ${themeObj.label}. ${customPrompt ? `Detalhe: ${customPrompt}` : ""}`
        : `Últimas mensagens trocadas:\n${recentHistoryText}\n\nResponda casualmente como o interlocutor (${speakerRole}):`;

    const res = await generateText({
      modelRef: resolvedModelRef,
      system: systemPrompt,
      prompt: userPrompt,
      temperature: 0.9,
      geminiApiKey: keys.gemini,
      openrouterApiKey: keys.openrouter,
      openrouterKeys: keys.openrouterKeys,
      nvidiaApiKey: keys.nvidia,
      gatewayBaseUrl: keys.gatewayBaseUrl,
      gatewayApiKey: keys.gatewayApiKey,
    });

    const cleanText = sanitizeAgentAnswer(res.text || "").replace(/^["']|["']$/g, "").trim();
    if (cleanText.length > 2) {
      if (senderInstance) recordRecentWarmupText(senderInstance, cleanText, clientId);
      return {
        text: cleanText,
        provider: res.provider,
        modelUsed: res.modelUsed || resolvedModelRef,
      };
    }
  } catch (err: unknown) {
    const errMsg = err instanceof Error ? err.message : String(err);
    console.warn(`[Warmup] Geração IA falhou (${errMsg}) — usando fallback nativo variado.`);
  }

  const text = pickVariedFallbackTurnText({
    theme,
    stepIndex: history.length,
    usedTexts,
    conversationId,
    now,
  });
  if (senderInstance) recordRecentWarmupText(senderInstance, text, clientId);
  return {
    text,
    provider: "native_fallback",
    modelUsed: "dialogue_bank_pt_br",
  };
}

/**
 * Registra log na tabela whatsapp_warmup_logs e no buffer app_settings.
 */
export async function logWarmupAction(log: WarmupLog): Promise<void> {
  const nowIso = new Date().toISOString();
  try {
    await supabaseAdmin.from("whatsapp_warmup_logs").insert({
      client_id: log.client_id,
      sender_instance: log.sender_instance,
      receiver_instance: log.receiver_instance,
      sender_phone: log.sender_phone,
      receiver_phone: log.receiver_phone,
      message_text: log.message_text,
      action_type: log.action_type,
      details: log.details || {},
      created_at: nowIso,
    });
  } catch { }

  // Buffer em app_settings para persistência garantida
  try {
    const { data } = await supabaseAdmin
      .from("app_settings")
      .select("value")
      .eq("key", `warmup_logs_${log.client_id}`)
      .maybeSingle();

    const currentLogs: WarmupLog[] = data?.value ? JSON.parse(data.value) : [];
    currentLogs.unshift({ ...log, created_at: nowIso });
    const trimmed = currentLogs.slice(0, 50);

    await supabaseAdmin
      .from("app_settings")
      .upsert(
        {
          key: `warmup_logs_${log.client_id}`,
          value: JSON.stringify(trimmed),
          updated_at: nowIso,
        },
        { onConflict: "key" }
      );
  } catch { }
}

export function isTransientInfraError(message: string): boolean {
  return /(?:ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENOTFOUND|UND_ERR_CONNECT_TIMEOUT|fetch failed|signal is aborted|timed out after|status\s+50[234]|gateway timeout)/i.test(
    String(message || "")
  );
}

/**
 * Classifica banimento permanente confirmado pelo WhatsApp (`403` / `forbidden` / `banned`).
 * Chips nessa condição entram em `D4_RETIRED_BANNED` e NUNCA auto-liberam após 24h!
 */
export function isPermanentBanDisconnectReason(reason: unknown): boolean {
  const reasonStr = reason != null ? String(reason).trim() : "";
  if (!reasonStr) return false;
  return /(?:^|\D)403(?:\D|$)|forbidden|\bban(?:ned|ido|imento)?\b|permanently.?banned/i.test(
    reasonStr
  );
}

/**
 * Classifica sinais reais de logout/banimento/restrição no WhatsApp.
 * IMPORTANTE: 428 (connectionClosed), 408 (timedOut) e 515 (restartRequired)
 * no Baileys/Evolution são quedas transitórias de WebSocket/proxy, NUNCA banimento!
 */
export function isSevereDisconnectReason(reason: unknown): boolean {
  const reasonStr = reason != null ? String(reason).trim() : "";
  if (!reasonStr) return false;
  return /(?:^|\D)(401|403|405)(?:\D|$)|logged.?out|ban|blocked|restricted|removed|refused|forbidden/i.test(
    reasonStr
  );
}

/**
 * Identifica desconexões transitórias de rede/WebSocket/proxy (M4: sem `|| true`!).
 * Retorna `true` SOMENTE para códigos/padrões explícitos transitórios.
 */
export function isTransientDisconnectReason(reason: unknown): boolean {
  const reasonStr = reason != null ? String(reason).trim() : "";
  if (!reasonStr) return false;
  if (isSevereDisconnectReason(reasonStr)) return false;
  return /(?:^|\D)(408|428|515)(?:\D|$)|stream:error|restart.?required|timed.?out|timeout|econnreset|etimedout|epipe|connection.?closed|connection.?lost/i.test(
    reasonStr
  );
}

function is515Reason(reasonStr: string): boolean {
  return /(?:^|\D)515(?:\D|$)|stream:error|restart.?required/i.test(reasonStr);
}

function is401LogoutReason(reasonStr: string): boolean {
  return /(?:^|\D)401(?:\D|$)|logged.?out/i.test(reasonStr);
}

/**
 * Disjuntor de Emergência (Circuit Breaker Meta-Aware):
 * - `403` / `forbidden` / `banned`: aposenta permanentemente em `D4_RETIRED_BANNED` + isola grafo!
 * - `401` / `loggedOut` ou `immediateQuarantine`: quarentena imediata 48h + `D3_QUARANTINED` (nunca `1/3`!).
 * - Erros operacionais comuns: penaliza saúde e entra em quarentena 48h ao atingir 3 erros ou saúde <= 40.
 */
export async function handleInstanceFailure(
  clientId: string,
  cfg: WarmupConfig,
  errorMessage: string,
  opts?: { immediateQuarantine?: boolean; isTransientInfra?: boolean }
): Promise<void> {
  const now = new Date();
  const nowMs = now.getTime();
  const nowIso = now.toISOString();
  const isTransientInfra = Boolean(opts?.isTransientInfra);

  // Banimento permanente 403 -> D4_RETIRED_BANNED (nunca auto-libera!)
  if (isPermanentBanDisconnectReason(errorMessage)) {
    await triggerCascadeGraphQuarantine({
      clientId,
      bannedInstanceName: cfg.instance_name,
      reason: errorMessage,
      nowMs,
    }).catch(async () => {
      await markChipBannedPermanently(clientId, cfg.instance_name, errorMessage, nowIso);
    });

    await logWarmupAction({
      client_id: clientId,
      sender_instance: cfg.instance_name,
      receiver_instance: "circuit_breaker",
      message_text: `⛔ BANIMENTO PERMANENTE (D4_RETIRED_BANNED): Chip ${cfg.instance_name} bloqueado definitivamente (${errorMessage}). Nunca auto-libera; isolamento de grafo acionado.`,
      action_type: "circuit_breaker",
      details: {
        error: errorMessage,
        health_score: 0,
        is_quarantined: true,
        permanently_banned: true,
        fsm_state: "D4_RETIRED_BANNED",
      },
    });
    return;
  }

  const is401 = is401LogoutReason(errorMessage);
  const immediateQuarantine = Boolean(opts?.immediateQuarantine) || is401;
  const errorsToday = isTransientInfra
    ? cfg.error_count_today || 0
    : (cfg.error_count_today || 0) + 1;
  const healthPenalty = isTransientInfra ? 5 : immediateQuarantine ? 65 : 20;
  const newHealth = Math.max(0, (cfg.health_score ?? 100) - healthPenalty);

  const shouldQuarantine =
    immediateQuarantine || (!isTransientInfra && (errorsToday >= 3 || newHealth <= 40)) || newHealth <= 30;
  const quarantineHours = is401 || immediateQuarantine ? 48 : 48;
  const quarantineUntil = shouldQuarantine
    ? new Date(nowMs + quarantineHours * 60 * 60 * 1000).toISOString()
    : null;

  await supabaseAdmin
    .from("whatsapp_warmup_configs")
    .update({
      error_count_today: errorsToday,
      health_score: newHealth,
      is_quarantined: shouldQuarantine,
      quarantine_reason: shouldQuarantine
        ? immediateQuarantine
          ? `Quarentena imediata (${quarantineHours}h) por bloqueio/sessão crítica: ${errorMessage}`
          : `Múltiplas falhas detectadas (${quarantineHours}h): ${errorMessage}`
        : null,
      quarantine_until: quarantineUntil,
      updated_at: nowIso,
    })
    .eq("instance_name", cfg.instance_name)
    .eq("client_id", clientId);

  if (shouldQuarantine) {
    await enterDefenseState(
      clientId,
      cfg.instance_name,
      "D3_QUARANTINED",
      errorMessage,
      quarantineHours,
      nowIso
    ).catch(() => null);
  }

  await logWarmupAction({
    client_id: clientId,
    sender_instance: cfg.instance_name,
    receiver_instance: "circuit_breaker",
    message_text: shouldQuarantine
      ? `🛑 DISJUNTOR ATIVADO: Chip ${cfg.instance_name} colocado em Quarentena ${quarantineHours}h (D3_QUARANTINED) para evitar banimento.`
      : isTransientInfra
        ? `⚠️ Instabilidade transitória da Evolution API no Chip ${cfg.instance_name} (sem quebrar sequência de dias). Saúde: ${newHealth}%.`
        : `⚠️ Alerta de falha no Chip ${cfg.instance_name} (${errorsToday}/3 falhas). Saúde: ${newHealth}%.`,
    action_type: "circuit_breaker",
    details: {
      error: errorMessage,
      health_score: newHealth,
      is_quarantined: shouldQuarantine,
      quarantine_hours: shouldQuarantine ? quarantineHours : 0,
      transient_infra: isTransientInfra,
      immediate_quarantine: immediateQuarantine,
    },
  });

  if (/proxy|407|ECONNREFUSED|ETIMEDOUT|ECONNRESET|SOCKS|socket/i.test(errorMessage)) {
    const overview = await getProxyPoolOverviewCache().catch(() => ({ hasPool: false }));
    if (overview.hasPool) {
      await recordInstanceProxyStrike({
        instanceName: cfg.instance_name,
        clientId,
        errorMessage,
        isBan401Or403: immediateQuarantine,
      }).catch(() => null);
    }
  }
}

/**
 * Liberação manual controlada de quarentena (`admin_override` seguro):
 * - NUNCA libera `D4_RETIRED_BANNED` sem `confirmUnbanned = true`.
 * - Sempre coloca o chip em `D2_REHAB` controlado (saúde máx. 45%, 48h operando
 *   somente inbound real e respostas a âncoras, trava fria 96h) — nunca 65% livre!
 */
export async function releaseQuarantineManually(params: {
  clientId: string;
  instanceName: string;
  confirmUnbanned?: boolean;
  actor?: string;
  nowMs?: number;
}): Promise<{
  ok: boolean;
  error?: string;
  newState?: MetaFsmState;
  healthScore?: number;
  rehabUntil?: string;
}> {
  const { clientId, instanceName, confirmUnbanned = false, actor = "admin", nowMs = Date.now() } = params;
  if (!clientId || !instanceName) {
    return { ok: false, error: "clientId e instanceName são obrigatórios." };
  }

  const nowIso = new Date(nowMs).toISOString();
  const { data: cfgRow } = await supabaseAdmin
    .from("whatsapp_warmup_configs")
    .select("*")
    .eq("client_id", clientId)
    .eq("instance_name", instanceName)
    .maybeSingle();
  const cfg = (cfgRow as WarmupConfig | null) || null;

  const metaState = await loadMetaChipState(clientId, instanceName, { config: cfg, nowMs });
  const isPermanentBan =
    metaState.permanentlyBanned ||
    metaState.fsmState === "D4_RETIRED_BANNED" ||
    Boolean(cfg?.permanently_banned);

  if (isPermanentBan && !confirmUnbanned) {
    return {
      ok: false,
      error:
        "Chip marcado como BANIDO PERMANENTE (D4_RETIRED_BANNED). Confirme que o número foi realmente desbanido (confirmUnbanned: true) antes de reabilitar.",
    };
  }

  const rehabHours = 48;
  const rehabUntil = new Date(nowMs + rehabHours * 3_600_000).toISOString();
  const coldLockUntil = new Date(nowMs + 96 * 3_600_000).toISOString();
  const cappedHealth = Math.min(45, Math.max(30, Number(cfg?.health_score ?? 35)));

  // Move para D2_REHAB controlado (limpa flag permanentlyBanned somente com confirmUnbanned = true)
  const nextMetaState = {
    ...metaState,
    fsmState: "D2_REHAB" as MetaFsmState,
    fsmEnteredAt: nowIso,
    permanentlyBanned: false,
    defenseUntil: rehabUntil,
    defenseReason: `Liberação manual (${actor}) -> reabilitação controlada 48h (somente inbound/âncoras)`,
    updatedAt: nowIso,
  };
  await saveMetaChipState(clientId, instanceName, nextMetaState);

  const fullPatch: Record<string, unknown> = {
    is_quarantined: false,
    quarantine_reason: null,
    quarantine_until: null,
    health_score: cappedHealth,
    error_count_today: 0,
    career_mode: "rehab",
    rehab_until: rehabUntil,
    cold_outreach_locked_until: coldLockUntil,
    meta_fsm_state: "D2_REHAB",
    permanently_banned: false,
    updated_at: nowIso,
  };

  try {
    const { error } = await supabaseAdmin
      .from("whatsapp_warmup_configs")
      .update(fullPatch)
      .eq("client_id", clientId)
      .eq("instance_name", instanceName);

    if (error) {
      await supabaseAdmin
        .from("whatsapp_warmup_configs")
        .update({
          is_quarantined: false,
          quarantine_reason: null,
          quarantine_until: null,
          health_score: cappedHealth,
          error_count_today: 0,
          updated_at: nowIso,
        })
        .eq("client_id", clientId)
        .eq("instance_name", instanceName);
    }
  } catch {
    /* fallback gracioso */
  }

  await logWarmupAction({
    client_id: clientId,
    sender_instance: instanceName,
    receiver_instance: "circuit_breaker",
    message_text: `🟠 Liberação manual (${actor}): Chip ${instanceName} movido para D2_REHAB controlado por 48h (saúde máx. ${cappedHealth}%, apenas inbound/âncoras; disparo frio travado por 96h).`,
    action_type: "circuit_breaker",
    details: {
      actor,
      confirm_unbanned: confirmUnbanned,
      new_state: "D2_REHAB",
      health_score: cappedHealth,
      rehab_until: rehabUntil,
    },
  });

  return {
    ok: true,
    newState: "D2_REHAB",
    healthScore: cappedHealth,
    rehabUntil,
  };
}

const _lastDisconnectReportAt = new Map<string, number>();
const _lastDisconnectAlertAt = new Map<string, number>();
const DISCONNECT_ALERT_COOLDOWN_MS = 30 * 60 * 1000;
const _transientDisconnectFlaps = new Map<string, number[]>();
const _lastTransientRotationAt = new Map<string, number>();
export const TRANSIENT_FLAP_WINDOW_MS = 30 * 60 * 1000;
export const TRANSIENT_FLAP_ROTATION_THRESHOLD = 5;
const TRANSIENT_ROTATION_COOLDOWN_MS = 30 * 60 * 1000;

export function resetDisconnectAlertCooldownForTests(): void {
  _lastDisconnectAlertAt.clear();
  _lastDisconnectReportAt.clear();
  _transientDisconnectFlaps.clear();
  _lastTransientRotationAt.clear();
  _recent515ByInstance.clear();
  _statusCooldownUntil.clear();
  _persistedPairCooldowns.clear();
  _safetyStateHydratedTenants.clear();
}

async function notifySevereDisconnectAlert(params: {
  clientId: string;
  instanceName: string;
  reasonStr: string;
  pausedCampaigns: number;
  nowMs: number;
}): Promise<void> {
  const { clientId, instanceName, reasonStr, pausedCampaigns, nowMs } = params;
  const cooldownKey = `${clientId}:${instanceName}`;
  const lastAlertAt = _lastDisconnectAlertAt.get(cooldownKey) || 0;
  if (nowMs - lastAlertAt < DISCONNECT_ALERT_COOLDOWN_MS) {
    return;
  }
  _lastDisconnectAlertAt.set(cooldownKey, nowMs);

  try {
    await supabaseAdmin.from("webhook_logs").insert({
      instance_name: instanceName,
      client_id: clientId,
      event: "INSTANCE_DISCONNECTED_ALERT",
      payload: {
        instance_name: instanceName,
        reason: reasonStr,
        paused_campaigns: pausedCampaigns,
      },
      created_at: new Date(nowMs).toISOString(),
    });
  } catch { }

  try {
    const waProviders = getWarmupWhatsappProviders();
    const peersBaseQuery = supabaseAdmin
      .from("channel_connections")
      .select("instance_name, status, provider")
      .eq("client_id", clientId);
    const peersScopedQuery =
      typeof (peersBaseQuery as unknown as { or?: unknown }).or === "function"
        ? peersBaseQuery.or(`provider.is.null,provider.in.(${waProviders.join(",")})`)
        : peersBaseQuery;
    const { data: peers } = await peersScopedQuery;

    const peerRow = (Array.isArray(peers) ? peers : []).find((row) => {
      if (!isWarmupWhatsappProvider((row as { provider?: string | null })?.provider)) return false;
      const name = String(row?.instance_name || "").trim();
      const status = String(row?.status || "").trim().toLowerCase();
      return name && name !== instanceName && (status === "open" || status === "connected");
    });
    const peerInstance = peerRow?.instance_name ? String(peerRow.instance_name).trim() : "";
    if (!peerInstance) return;

    let ownerPhone = "";
    try {
      const { data: agents } = await supabaseAdmin
        .from("agent_settings")
        .select("scheduler_config")
        .eq("client_id", clientId);
      for (const ag of Array.isArray(agents) ? agents : []) {
        const sched = (ag as { scheduler_config?: { owner_phone?: string } | null })?.scheduler_config;
        const candidate = String(sched?.owner_phone || "").replace(/\D/g, "");
        if (candidate.length >= 10) {
          ownerPhone = candidate;
          break;
        }
      }
    } catch { }

    if (!ownerPhone) {
      ownerPhone = String(process.env.ADMIN_WHATSAPP_PHONE || process.env.OWNER_PHONE || "").replace(/\D/g, "");
    }
    if (ownerPhone.length < 10) return;

    const ownerJid = `${ownerPhone}@s.whatsapp.net`;
    const alertText =
      `🚨 *ALERTA DE CHIP DESCONECTADO*\n\n` +
      `📱 Instância: *${instanceName}*\n` +
      `⚠️ Motivo: ${reasonStr}\n` +
      `⏸️ Campanhas pausadas automaticamente: ${pausedCampaigns}\n` +
      `🔄 Reconecte o QR Code no painel para retomar o atendimento.`;

    try {
      const { registerPendingAutomatedSend } = await import("@/lib/manual-send-registry");
      registerPendingAutomatedSend(peerInstance, ownerJid, alertText);
    } catch { }

    const { sendMessage } = await import("@/lib/channel");
    await sendMessage(ownerJid, alertText, peerInstance);
  } catch { }
}

/**
 * Responde a quedas/desconexões recebidas via webhook `connection.update`:
 * - Quedas transitórias (ex: 428 connectionClosed, 408, 515, oscilações de WebSocket/proxy):
 *   registram apenas um flap leve; somente se >= 5 quedas ocorrerem em 30 min dispara
 *   verificação/rotação preventiva de proxy (`reason: "rotation"`) e aviso leve, SEM colocar
 *   o chip em quarentena/rehab 72h nem queimar proxy saudável como "banned".
 * - Logout/banimento severo (401/403/405/logged_out/ban/blocked/restricted/removed/refused):
 *   aciona quarentena imediata 24h, reabilitação 72h, trava fria 96h, pausa campanhas exclusivas
 *   e coloca o proxy na blacklist como "banned".
 */
export async function handleWebhookConnectionClosed(params: {
  clientId: string;
  instanceName: string;
  statusReason?: unknown;
  nowMs?: number;
}): Promise<{
  severe: boolean;
  pausedCampaigns: number;
  transientFlapCount?: number;
  proxyRotated?: boolean;
  permanentBan?: boolean;
  race515To401?: boolean;
}> {
  const { clientId, instanceName, statusReason, nowMs = Date.now() } = params;
  if (!clientId || !instanceName) return { severe: false, pausedCampaigns: 0 };

  await hydrateSafetyStateIfNeeded(clientId);

  const reasonStr = statusReason != null && String(statusReason).trim() ? String(statusReason).trim() : "desconexão";
  const flapKey = `${clientId}:${instanceName}`;
  const nowIso = new Date(nowMs).toISOString();

  // Registra 515 (stream:error / restart required) para detectar race `515 -> 401` em 90s
  if (is515Reason(reasonStr)) {
    pruneMapToLimit(_recent515ByInstance, 3000);
    _recent515ByInstance.set(flapKey, nowMs);
  }

  const last515Ts = _recent515ByInstance.get(flapKey) || 0;
  const isRace515To401 =
    is401LogoutReason(reasonStr) &&
    !isPermanentBanDisconnectReason(reasonStr) &&
    last515Ts > 0 &&
    nowMs - last515Ts <= RACE_515_WINDOW_MS;

  if (isRace515To401) {
    _recent515ByInstance.delete(flapKey);
    markPhoneDisconnected(clientId, instanceName, `race_515_401:${reasonStr}`, nowMs);
    await enterDefenseState(
      clientId,
      instanceName,
      "D1_THROTTLED",
      `Race Baileys 515→401 detectada (< 90s): freio preventivo 2h em vez de banimento imediato.`,
      2,
      nowIso
    ).catch(() => null);
    await logWarmupAction({
      client_id: clientId,
      sender_instance: instanceName,
      receiver_instance: "socket_flapping",
      message_text: `⚠️ Race Baileys 515→401 detectada no chip ${instanceName} (< 90s após stream:error 515). Aplicado freio leve D1 (2h) sem marcar banimento.`,
      action_type: "system",
      details: { reason: reasonStr, race_515_401: true },
    }).catch(() => {});
    await persistSafetyStateBestEffort(clientId);
    return { severe: false, pausedCampaigns: 0, race515To401: true };
  }

  const permanentBan = isPermanentBanDisconnectReason(reasonStr);
  const severe = permanentBan || isSevereDisconnectReason(reasonStr);

  markPhoneDisconnected(clientId, instanceName, reasonStr, nowMs);

  if (!severe) {
    pruneMapToLimit(_transientDisconnectFlaps, 3000);
    pruneMapToLimit(_lastTransientRotationAt, 3000);
    const cutoff = nowMs - TRANSIENT_FLAP_WINDOW_MS;
    const recentFlaps = (_transientDisconnectFlaps.get(flapKey) || []).filter((ts) => ts >= cutoff);
    recentFlaps.push(nowMs);
    _transientDisconnectFlaps.set(flapKey, recentFlaps);

    const flapCount = recentFlaps.length;
    let proxyRotated = false;

    if (flapCount >= TRANSIENT_FLAP_ROTATION_THRESHOLD) {
      const lastRot = _lastTransientRotationAt.get(flapKey) || 0;
      if (nowMs - lastRot >= TRANSIENT_ROTATION_COOLDOWN_MS) {
        _lastTransientRotationAt.set(flapKey, nowMs);
        _transientDisconnectFlaps.delete(flapKey);

        const overview = await getProxyPoolOverviewCache().catch(() => ({ hasPool: false }));
        if (overview.hasPool) {
          const rotRes = await ensureProxyForInstance({
            instanceName,
            clientId,
            reason: "rotation",
            forWarmup: true,
          }).catch(() => null);
          proxyRotated = Boolean(rotRes?.ok);
        }

        await logWarmupAction({
          client_id: clientId,
          sender_instance: instanceName,
          receiver_instance: "socket_flapping",
          message_text: proxyRotated
            ? `⚠️ Oscilação de socket no chip ${instanceName} (${flapCount} quedas transitórias em 30 min · motivo: ${reasonStr}). Verificação/rotação preventiva de proxy executada sem entrar em rehab.`
            : `⚠️ Oscilação de socket no chip ${instanceName} (${flapCount} quedas transitórias em 30 min · motivo: ${reasonStr}). Estabilidade monitorada sem acionar quarentena ou rehab.`,
          action_type: "system",
          details: {
            reason: reasonStr,
            transient_flaps_30m: flapCount,
            proxy_rotated: proxyRotated,
          },
        }).catch(() => {});
      }
    }

    await persistSafetyStateBestEffort(clientId);

    return {
      severe: false,
      pausedCampaigns: 0,
      transientFlapCount: flapCount,
      proxyRotated,
    };
  }

  _lastDisconnectReportAt.set(instanceName, nowMs);
  let cascadePausedCampaigns = 0;

  if (permanentBan) {
    // 403 / forbidden / banned -> D4_RETIRED_BANNED permanente + Isolamento de Grafo Anti-Cascata!
    const cascadeRes = await triggerCascadeGraphQuarantine({
      clientId,
      bannedInstanceName: instanceName,
      reason: `[Webhook] Banimento permanente (${reasonStr})`,
      nowMs,
    }).catch(() => null);
    cascadePausedCampaigns = cascadeRes?.pausedCampaigns ?? 0;

    await logWarmupAction({
      client_id: clientId,
      sender_instance: instanceName,
      receiver_instance: "circuit_breaker",
      message_text: `⛔ BANIMENTO PERMANENTE 403 (D4_RETIRED_BANNED): Chip ${instanceName} aposentado definitivamente. Vizinhos freados (36h): ${cascadeRes?.throttledNeighbors.length ?? 0}. Campanhas pausadas: ${cascadePausedCampaigns}.`,
      action_type: "circuit_breaker",
      details: {
        reason: reasonStr,
        fsm_state: "D4_RETIRED_BANNED",
        permanently_banned: true,
        throttled_neighbors: cascadeRes?.throttledNeighbors || [],
        tainted_proxy: Boolean(cascadeRes?.taintedProxyRecorded),
      },
    }).catch(() => {});
  } else {
    try {
      const { data: wCfg } = await supabaseAdmin
        .from("whatsapp_warmup_configs")
        .select("*")
        .eq("client_id", clientId)
        .eq("instance_name", instanceName)
        .maybeSingle();

      if (wCfg) {
        await handleInstanceFailure(
          clientId,
          wCfg as WarmupConfig,
          `[Webhook] Conexão fechada (${reasonStr})`,
          { immediateQuarantine: true }
        );
      } else {
        await enterDefenseState(
          clientId,
          instanceName,
          "D3_QUARANTINED",
          `[Webhook] Conexão fechada (${reasonStr})`,
          48,
          nowIso
        ).catch(() => null);
      }
    } catch { }
  }

  let pausedCampaigns = cascadePausedCampaigns;
  if (severe) {
    let resolvedPhone: string | null = null;
    try {
      const { data: wRow } = await supabaseAdmin
        .from("whatsapp_warmup_configs")
        .select("phone_number")
        .eq("client_id", clientId)
        .eq("instance_name", instanceName)
        .maybeSingle();
      resolvedPhone = (wRow as { phone_number?: string | null } | null)?.phone_number || null;
      if (!resolvedPhone) {
        const { data: connRow } = await supabaseAdmin
          .from("channel_connections")
          .select("provider, provider_config")
          .eq("client_id", clientId)
          .eq("instance_name", instanceName)
          .maybeSingle();
        const typedRow = connRow as {
          provider?: string | null;
          provider_config?: Record<string, unknown> | null;
        } | null;
        if (typedRow && isWarmupWhatsappProvider(typedRow.provider)) {
          const pCfg = typedRow.provider_config;
          const owner = pCfg?.owner_phone || pCfg?.owner_jid;
          if (owner) resolvedPhone = String(owner);
        }
      }
    } catch { /* ignore */ }

    const rehabEntry = await markPhonePostBanRehab({
      clientId,
      instanceName,
      phone: resolvedPhone,
      reason: reasonStr,
      nowMs,
    }).catch(() => null);

    try {
      await supabaseAdmin
        .from("whatsapp_warmup_configs")
        .update({
          career_mode: "rehab",
          rehab_until: rehabEntry?.rehabUntil || new Date(nowMs + 72 * 60 * 60 * 1000).toISOString(),
          cold_outreach_locked_until:
            rehabEntry?.coldOutreachLockedUntil || new Date(nowMs + 96 * 60 * 60 * 1000).toISOString(),
          updated_at: nowIso,
        })
        .eq("client_id", clientId)
        .eq("instance_name", instanceName);
    } catch {
      /* schema sem 031 segue com passaporte em app_settings */
    }

    if (!permanentBan) {
      try {
        const { data: paused } = await supabaseAdmin
          .from("campaigns")
          .update({
            status: "paused",
            last_error: `Instância "${instanceName}" desconectada/bloqueada (${reasonStr}). Campanha pausada automaticamente.`,
            last_error_at: nowIso,
            updated_at: nowIso,
          })
          .eq("client_id", clientId)
          .eq("instance_name", instanceName)
          .eq("status", "running")
          .select("id");
        pausedCampaigns += Array.isArray(paused) ? paused.length : 0;
      } catch { }
    }

    await notifySevereDisconnectAlert({
      clientId,
      instanceName,
      reasonStr,
      pausedCampaigns,
      nowMs,
    });

    const overview = await getProxyPoolOverviewCache().catch(() => ({ hasPool: false }));
    if (overview.hasPool) {
      await recordInstanceProxyStrike({
        instanceName,
        clientId,
        errorMessage: reasonStr,
        isBan401Or403: true,
      }).catch(() => null);
      await blacklistInstanceProxy(instanceName, "banned", reasonStr).catch(() => null);
    }
  }

  await persistSafetyStateBestEffort(clientId);

  return { severe, pausedCampaigns };
}

const DELIVERY_BURST_WINDOW_MS = 10 * 60 * 1000;
const DELIVERY_BURST_THRESHOLD = 3;
const DELIVERY_COOLDOWN_MS = 5 * 60 * 1000;
const _deliveryErrorBurstByInstance = new Map<string, number[]>();
const _deliveryFeedbackCooldown = new Map<string, number>();

export function resetDeliveryFeedbackForTests(): void {
  _deliveryErrorBurstByInstance.clear();
  _deliveryFeedbackCooldown.clear();
}

/**
 * Fecha o loop entre eventos `messages.update` do WhatsApp e o Disjuntor do Aquecedor:
 * - Confirmação positiva (`delivered`, `read`, `played`) zera a janela de erros da instância.
 * - >= 3 falhas de entrega (`error` / `failed`) dentro de 10 minutos acionam `handleInstanceFailure`,
 *   reduzindo o health_score e colocando o chip em quarentena preventiva após reincidência.
 * - Persiste a janela de erros em `app_settings` para sobreviver a restarts (A5).
 */
export async function recordWebhookDeliveryFeedback(params: {
  clientId: string;
  instanceName: string;
  statusText: string;
  nowMs?: number;
}): Promise<{ triggered: boolean; cleared: boolean; recentErrors: number }> {
  const { clientId, instanceName, statusText, nowMs = Date.now() } = params;
  if (!clientId || !instanceName || !statusText) {
    return { triggered: false, cleared: false, recentErrors: 0 };
  }

  await hydrateSafetyStateIfNeeded(clientId);

  const key = `${clientId}:${instanceName}`;
  const normalized = statusText.toLowerCase();

  if (normalized === "delivered" || normalized === "read" || normalized === "played") {
    const hadErrors = _deliveryErrorBurstByInstance.delete(key);
    if (hadErrors) {
      await persistSafetyStateBestEffort(clientId);
    }
    return { triggered: false, cleared: true, recentErrors: 0 };
  }

  if (normalized !== "error" && normalized !== "failed") {
    return { triggered: false, cleared: false, recentErrors: 0 };
  }

  const cutoff = nowMs - DELIVERY_BURST_WINDOW_MS;
  const recent = (_deliveryErrorBurstByInstance.get(key) || []).filter((ts) => ts >= cutoff);
  recent.push(nowMs);
  _deliveryErrorBurstByInstance.set(key, recent);
  await persistSafetyStateBestEffort(clientId);

  const lastTriggered = _deliveryFeedbackCooldown.get(key) || 0;
  if (recent.length >= DELIVERY_BURST_THRESHOLD && nowMs - lastTriggered >= DELIVERY_COOLDOWN_MS) {
    _deliveryErrorBurstByInstance.delete(key);
    _deliveryFeedbackCooldown.set(key, nowMs);
    await persistSafetyStateBestEffort(clientId);
    try {
      const { data: wCfg } = await supabaseAdmin
        .from("whatsapp_warmup_configs")
        .select("*")
        .eq("client_id", clientId)
        .eq("instance_name", instanceName)
        .maybeSingle();

      if (wCfg) {
        await handleInstanceFailure(
          clientId,
          wCfg as WarmupConfig,
          `[Webhook] Surto de falhas de entrega (${recent.length}x em 10 min via messages.update)`
        );
        return { triggered: true, cleared: false, recentErrors: recent.length };
      }
    } catch { }
  }

  return { triggered: false, cleared: false, recentErrors: recent.length };
}

/**
 * Esteira automática de carreira do chip (Plug & Play Zero-Toque):
 * - Fase 1 / Dias 1..3 (Berçário): permanece em "contingency" (bloqueado de disparo frio).
 * - Fase 2 / Dias 4..7 (Pré-Prospecção): gradua de "contingency" -> "inbound".
 * - Fase 3+ / Dia 8+ com saúde >= 70 (Produção): gradua -> "outbound" para o pool de campanhas.
 */
export function getAutoCareerPurpose(opts: {
  currentPurpose?: WarmupPurpose | null;
  stage: WarmupStage;
  daysActive: number;
  healthScore?: number | null;
  autoProgress?: boolean;
}): { nextPurpose: WarmupPurpose; graduated: boolean } {
  const current = (opts.currentPurpose || "contingency") as WarmupPurpose;
  if (opts.autoProgress === false) {
    return { nextPurpose: current, graduated: false };
  }

  const health = opts.healthScore ?? 100;
  let target: WarmupPurpose = current;

  if (opts.stage >= 3 && opts.daysActive >= 8 && health >= 70) {
    if (current === "contingency" || current === "inbound") {
      target = "outbound";
    }
  } else if (opts.stage >= 2 && opts.daysActive >= 4) {
    if (current === "contingency") {
      target = "inbound";
    }
  }

  return {
    nextPurpose: target,
    graduated: target !== current,
  };
}

export interface DailyAutoProgressMetaContext {
  cohort?: ChipCohort;
  mti?: number;
  fsmState?: MetaFsmState;
  anchorInteractionsToday?: number;
  passiveGroupReadsToday?: number;
  realInboundToday?: number;
}

/**
 * Avalia a progressão de dias e promoção/reconciliação de estágio do piloto automático (C4).
 *
 * - Usa `lastResetDay` explícito (inicializado no Dia 1) sem depender de `last_activity_at`
 *   quando `lastResetDay` ou `created_at` estão disponíveis (elimina deadlock de virada de dia).
 * - Integra `MetaTrustIndex` e `cohort` na promoção quando fornecidos via `metaContext`.
 * - Evita starvation de chip único (`soleChip`) contabilizando âncoras, inbound real e lurking passivo em grupos.
 */
export function evaluateDailyAutoProgress(
  cfg: WarmupConfig,
  nowIso: string = new Date().toISOString(),
  lastResetDay?: string | null,
  metaContext?: DailyAutoProgressMetaContext
): {
  isNewDay: boolean;
  effectiveResetDay: string;
  shouldInitializeResetDay: boolean;
  stagePromoted: boolean;
  stageReconciled?: boolean;
  purposeGraduated: boolean;
  newStage: WarmupStage;
  newPurpose: WarmupPurpose;
  newDaysActive: number;
  newConsecutiveDays: number;
  newDailyTarget: number;
  stageInfo: (typeof STAGE_DEFAULTS)[WarmupStage];
} {
  const todayKey = getBrazilDayKey(nowIso);
  const createdDayKey = cfg.created_at ? getBrazilDayKey(cfg.created_at) : "";
  const hasExplicitResetDay = Boolean(lastResetDay && lastResetDay.trim());
  const shouldInitializeResetDay = !hasExplicitResetDay;

  let isNewDay: boolean;
  if (hasExplicitResetDay) {
    // Fonte única autoritativa: nunca depende de `last_activity_at` (corrige C4)
    isNewDay = lastResetDay !== todayKey;
  } else if (createdDayKey && createdDayKey !== todayKey) {
    // Dia 1 sem `lastResetDay` salvo ainda, porém criado em dia anterior: garante virada mesmo se webhook atualizou `last_activity_at` após 00h00 BRT
    isNewDay = true;
  } else {
    isNewDay = cfg.last_activity_at ? !isSameBrazilDay(cfg.last_activity_at, nowIso) : false;
  }

  const curStage = (cfg.stage || 1) as WarmupStage;
  const curPurpose = (cfg.purpose || "contingency") as WarmupPurpose;

  if (!isNewDay) {
    return {
      isNewDay: false,
      effectiveResetDay: todayKey,
      shouldInitializeResetDay,
      stagePromoted: false,
      stageReconciled: false,
      purposeGraduated: false,
      newStage: curStage,
      newPurpose: curPurpose,
      newDaysActive: cfg.days_active || 1,
      newConsecutiveDays: cfg.consecutive_successful_days || 0,
      newDailyTarget: cfg.daily_target || STAGE_DEFAULTS[curStage].dailyTarget,
      stageInfo: STAGE_DEFAULTS[curStage],
    };
  }

  const anchorInteractions = Math.max(0, Number(metaContext?.anchorInteractionsToday || 0));
  const passiveGroupReads = Math.max(0, Number(metaContext?.passiveGroupReadsToday || 0));
  const realInbound = Math.max(0, Number(metaContext?.realInboundToday || 0));

  const hadSuccess =
    (cfg.error_count_today || 0) === 0 &&
    ((cfg.sent_today || 0) > 0 ||
      (cfg.external_mmzap_sent_today || 0) > 0 ||
      (cfg.external_warmup_inbound_today || 0) >= 3 ||
      (cfg.received_today || 0) >= 5 ||
      anchorInteractions >= 1 ||
      realInbound >= 1 ||
      passiveGroupReads >= 3);
  const newConsecutiveDays = hadSuccess
    ? (cfg.consecutive_successful_days || 0) + 1
    : Math.max(0, (cfg.consecutive_successful_days || 0) - 1);

  // Dias ativos: só avança quando houve tráfego real (interno, MMZap, âncoras, inbound real ou lurking em grupos)
  // e limita saltos após hiatos offline (>=48h)
  const elapsedFromCreated = calculateElapsedDaysFromCreatedAt(cfg.created_at, nowIso);
  const hadWarmupActivity =
    (cfg.sent_today || 0) > 0 ||
    (cfg.received_today || 0) > 0 ||
    (cfg.external_mmzap_sent_today || 0) > 0 ||
    (cfg.external_warmup_inbound_today || 0) > 0 ||
    anchorInteractions > 0 ||
    realInbound > 0 ||
    passiveGroupReads > 0;
  const lastActMs = cfg.last_activity_at ? new Date(cfg.last_activity_at).getTime() : NaN;
  const nowMs = new Date(nowIso).getTime();
  const hasOfflineGap =
    Number.isFinite(lastActMs) && Number.isFinite(nowMs) && nowMs - lastActMs >= 48 * 60 * 60 * 1000;

  let newDaysActive: number;
  if (!hadWarmupActivity) {
    // Dia offline/ocioso: nunca promove dias ativos à força
    newDaysActive =
      elapsedFromCreated !== null ? Math.min(elapsedFromCreated, cfg.days_active || 1) : (cfg.days_active || 1);
  } else if (hasOfflineGap) {
    // Voltou após >=48h parado: avança apenas +1 dia real de uso por ciclo, nunca saltando dias offline
    const incremental = (cfg.days_active || 1) + 1;
    newDaysActive = elapsedFromCreated !== null ? Math.min(elapsedFromCreated, incremental) : incremental;
  } else {
    newDaysActive = elapsedFromCreated ?? (cfg.days_active || 1) + 1;
  }

  let newStage: WarmupStage = curStage;
  let stagePromoted = false;
  let stageReconciled = false;

  const cohort: ChipCohort | undefined = metaContext?.cohort || cfg.cohort;
  const mtiScore = metaContext?.mti;
  const inDefenseFsm =
    metaContext?.fsmState === "D1_THROTTLED" ||
    metaContext?.fsmState === "D2_REHAB" ||
    metaContext?.fsmState === "D3_QUARANTINED" ||
    metaContext?.fsmState === "D4_RETIRED_BANNED";

  // Reconciliação de segurança: somente para cohort virgin/default (veteran/warm_existing podem avançar mais rápido)
  if (
    cfg.stage_auto_progress !== false &&
    elapsedFromCreated !== null &&
    (!cohort || cohort === "virgin")
  ) {
    const maxAllowedStage = getMaxStageForDaysActive(newDaysActive);
    if (curStage > maxAllowedStage) {
      newStage = maxAllowedStage;
      stageReconciled = true;
    }
  }

  // Calibração por cohort (virgin mantém 4/8/15; warm_existing 2/4/8; veteran 1/3/7)
  const stage2MinDays = cohort === "veteran" ? 1 : cohort === "warm_existing" ? 2 : 4;
  const stage3MinDays = cohort === "veteran" ? 3 : cohort === "warm_existing" ? 4 : 8;
  const stage4MinDays = cohort === "veteran" ? 7 : cohort === "warm_existing" ? 8 : 15;

  const mtiAllowsStage2 = mtiScore === undefined || mtiScore >= 45;
  const mtiAllowsStage3 = mtiScore === undefined || mtiScore >= 65;
  const mtiAllowsStage4 = mtiScore === undefined || mtiScore >= 78;

  // PILOTO AUTOMÁTICO DE ESCADA DE FASES (integrado a MTI + cohort + defesa)
  if (cfg.stage_auto_progress !== false && newConsecutiveDays >= 2 && !stageReconciled && !inDefenseFsm) {
    if (newStage === 1 && newDaysActive >= stage2MinDays && mtiAllowsStage2) {
      newStage = 2;
      stagePromoted = true;
    } else if (newStage === 2 && newDaysActive >= stage3MinDays && mtiAllowsStage3) {
      newStage = 3;
      stagePromoted = true;
    } else if (newStage === 3 && newDaysActive >= stage4MinDays && mtiAllowsStage4) {
      newStage = 4;
      stagePromoted = true;
    }
  }

  const career = getAutoCareerPurpose({
    currentPurpose: cfg.purpose,
    stage: newStage,
    daysActive: newDaysActive,
    healthScore: cfg.health_score,
    autoProgress: cfg.stage_auto_progress,
  });

  const stageInfo = STAGE_DEFAULTS[newStage];

  return {
    isNewDay: true,
    effectiveResetDay: todayKey,
    shouldInitializeResetDay,
    stagePromoted,
    stageReconciled,
    purposeGraduated: career.graduated,
    newStage,
    newPurpose: career.nextPurpose,
    newDaysActive,
    newConsecutiveDays,
    newDailyTarget:
      stagePromoted || stageReconciled
        ? stageInfo.dailyTarget
        : cfg.daily_target || stageInfo.dailyTarget,
    stageInfo,
  };
}

/**
 * Avalia se um chip em `rehab` pós-banimento já cumpriu a janela mínima de 72h,
 * recuperou saúde (>= 75%) e acumulou >= 3 dias consecutivos limpos para voltar a `maturing`.
 */
export function evaluateRehabGraduation(
  cfg: WarmupConfig,
  nowIso: string = new Date().toISOString()
): { graduated: boolean; nextCareerMode: "maturing" | "rehab" } {
  if (cfg.career_mode !== "rehab") {
    return { graduated: false, nextCareerMode: "maturing" };
  }
  const nowMs = new Date(nowIso).getTime();
  const rehabUntilMs = cfg.rehab_until ? new Date(cfg.rehab_until).getTime() : 0;
  const healthOk = (cfg.health_score ?? 100) >= 75;
  const daysOk = (cfg.consecutive_successful_days ?? 0) >= 3;
  const windowElapsed = !rehabUntilMs || nowMs >= rehabUntilMs;

  if (windowElapsed && healthOk && daysOk) {
    return { graduated: true, nextCareerMode: "maturing" };
  }
  return { graduated: false, nextCareerMode: "rehab" };
}

export const EXTERNAL_SHIELD_QUIET_OFF_HOURS = 48;

/**
 * Graduação automática do Escudo Externo (MMZap):
 * - Quando o chip gradua para `inbound`/`outbound` OU o MMZap auto-desativa por fase:
 *   transita `receive_only` -> `hybrid_quarantine` (libera leads comerciais imediatos para Sarah/CRM
 *   enquanto continua quarentenando ruído residual do MMZap).
 * - Na Fase 4 com MMZap desligado (`mmzap_browser_enabled === false`) e >= 48h sem tráfego externo:
 *   transita `hybrid_quarantine` -> `off` (operação 100% comercial sem filtro).
 */
export function evaluateExternalShieldGraduation(opts: {
  currentMode?: ExternalWarmupMode | null;
  stage: WarmupStage;
  purpose?: WarmupPurpose | null;
  purposeGraduated?: boolean;
  mmzapAutoDisabled?: boolean;
  mmzapBrowserEnabled?: boolean | null;
  externalWarmupLastAt?: string | null;
  externalWarmupInboundToday?: number | null;
  mmzapLastShiftEndedAt?: string | null;
  nowMs?: number;
}): {
  shouldTransition: boolean;
  nextMode: ExternalWarmupMode;
  reason?: "purpose_graduated" | "mmzap_auto_disabled" | "stage4_quiet_48h";
} {
  const current: ExternalWarmupMode = opts.currentMode || "off";
  const nowMs = opts.nowMs ?? Date.now();

  if (current === "receive_only") {
    if (opts.purposeGraduated && (opts.purpose === "inbound" || opts.purpose === "outbound")) {
      return {
        shouldTransition: true,
        nextMode: "hybrid_quarantine",
        reason: "purpose_graduated",
      };
    }
    if (opts.mmzapAutoDisabled) {
      return {
        shouldTransition: true,
        nextMode: "hybrid_quarantine",
        reason: "mmzap_auto_disabled",
      };
    }
  }

  if (current === "hybrid_quarantine" && opts.stage >= 4 && opts.mmzapBrowserEnabled === false) {
    const quietMs = EXTERNAL_SHIELD_QUIET_OFF_HOURS * 60 * 60 * 1000;
    const lastExtMs = opts.externalWarmupLastAt ? new Date(opts.externalWarmupLastAt).getTime() : NaN;
    const lastShiftMs = opts.mmzapLastShiftEndedAt ? new Date(opts.mmzapLastShiftEndedAt).getTime() : NaN;
    const inboundToday = Number(opts.externalWarmupInboundToday || 0);

    let quietLongEnough = false;
    if (Number.isFinite(lastExtMs)) {
      quietLongEnough = nowMs - lastExtMs >= quietMs;
    } else if (inboundToday === 0) {
      quietLongEnough = Number.isFinite(lastShiftMs) ? nowMs - lastShiftMs >= quietMs : true;
    }

    if (quietLongEnough) {
      return {
        shouldTransition: true,
        nextMode: "off",
        reason: "stage4_quiet_48h",
      };
    }
  }

  return { shouldTransition: false, nextMode: current };
}

/**
 * Calcula pontuação de prontidão (0-100), nível operacional, capacidade segura diária
 * de prospecção fria (calibragem Nov 2026) e bloqueios/alertas do chip.
 */
export function computeChipReadinessSummary(
  cfg: Partial<WarmupConfig>,
  opts?: {
    isConnected?: boolean;
    proxyForeign?: boolean;
    proxyHosting?: boolean;
    flaps24h?: number;
    nowMs?: number;
  }
): ChipReadinessSummary {
  const nowMs = opts?.nowMs ?? Date.now();
  const stage = Math.max(1, Math.min(4, Number(cfg.stage || 1))) as WarmupStage;
  const daysActive = Math.max(0, Math.floor(Number(cfg.days_active ?? 1)));
  const healthScore = Math.max(0, Math.min(100, Math.round(Number(cfg.health_score ?? 100))));
  const blockers: string[] = [];

  const quarantineActive = Boolean(
    cfg.is_quarantined &&
      (!cfg.quarantine_until || new Date(cfg.quarantine_until).getTime() > nowMs)
  );
  const coldLockActive = Boolean(
    cfg.cold_outreach_locked_until &&
      new Date(cfg.cold_outreach_locked_until).getTime() > nowMs
  );
  const inRehab = cfg.career_mode === "rehab" || coldLockActive;
  const disconnected = opts?.isConnected === false;

  if (disconnected) {
    blockers.push("Chip desconectado na Evolution API");
  }
  if (quarantineActive) {
    blockers.push(
      cfg.quarantine_reason
        ? `Chip em quarentena preventiva (${cfg.quarantine_reason})`
        : "Chip em quarentena preventiva (24h)"
    );
  }
  if (inRehab) {
    blockers.push("Chip em reabilitação pós-incidente (trava de disparo frio ativa)");
  }
  if (healthScore < 40) {
    blockers.push(`Saúde crítica (${healthScore}%) — disparos frios bloqueados`);
  }

  let baseColdCap = 0;
  let isVeteran = false;
  if (stage >= 4 && daysActive >= 21 && healthScore >= 90) {
    baseColdCap = 80;
    isVeteran = true;
  } else if (stage >= 4 && daysActive >= 15) {
    baseColdCap = 50;
  } else if (stage >= 3 && daysActive >= 11) {
    baseColdCap = 30;
  } else if (stage >= 2 && daysActive >= 7) {
    baseColdCap = 15;
  }

  const hardBlocked = disconnected || quarantineActive || inRehab || healthScore < 40;
  let safeDailyColdCapacity = hardBlocked ? 0 : baseColdCap;

  if (!hardBlocked && safeDailyColdCapacity > 0 && healthScore < 75) {
    safeDailyColdCapacity = Math.floor(safeDailyColdCapacity / 2);
    blockers.push(`Saúde moderada (${healthScore}%) — capacidade diária reduzida em 50%`);
  }

  if (!hardBlocked && baseColdCap === 0) {
    if (stage < 2 || daysActive < 7) {
      blockers.push(`Em maturação — liberar prospecção fria a partir do Dia 7 e Fase 2 (atual: Dia ${daysActive}/7)`);
    }
  }

  if (cfg.mmzap_browser_status === "unpaired" || cfg.mmzap_last_error === "qr_required") {
    blockers.push("MMZap aguardando pareamento de QR Code");
  }
  if (opts?.proxyForeign) {
    blockers.push("Proxy estrangeiro em chip +55 (prefira IP brasileiro)");
  }
  if (opts?.proxyHosting) {
    blockers.push("Proxy Datacenter/ASN (prefira IP residencial/4G BR)");
  }
  if (typeof opts?.flaps24h === "number" && opts.flaps24h >= 5) {
    blockers.push(`Instabilidade de socket nas últimas 24h (${opts.flaps24h} quedas)`);
  }

  const agePoints = Math.min(35, Math.round((Math.min(daysActive, 21) / 21) * 35));
  const stagePointsMap: Record<WarmupStage, number> = { 1: 5, 2: 12, 3: 19, 4: 25 };
  const stagePoints = stagePointsMap[stage];
  const healthPoints = Math.round((healthScore / 100) * 25);
  const streak = Math.max(0, Number(cfg.consecutive_successful_days || 0));
  const hygienePoints =
    (cfg.profile_hydrated ? 5 : 0) +
    Math.min(5, Math.round((Math.min(streak, 3) / 3) * 5)) +
    (!quarantineActive && !inRehab && !opts?.proxyForeign && !opts?.proxyHosting ? 5 : 0);

  let score = Math.min(100, Math.max(0, agePoints + stagePoints + healthPoints + hygienePoints));
  if (healthScore < 40) score = Math.min(score, 20);
  else if (quarantineActive || inRehab) score = Math.min(score, 25);
  else if (disconnected) score = Math.min(score, 30);

  let tier: ChipReadinessTier;
  let tierLabel: string;
  let badge: string;

  if (hardBlocked) {
    tier = "blocked";
    tierLabel = quarantineActive
      ? "Quarentena"
      : inRehab
        ? "Reabilitação"
        : disconnected
          ? "Desconectado"
          : "Saúde Crítica";
    badge = "⛔ Bloqueado";
  } else if (isVeteran) {
    tier = "veteran";
    tierLabel = "Veterano Blindado";
    badge = `🏆 Veterano · ${safeDailyColdCapacity} frios/dia`;
  } else if (stage >= 4 && daysActive >= 15) {
    tier = "outbound_ready";
    tierLabel = "Blindado · Produção";
    badge = `🛡️ Pronto · ${safeDailyColdCapacity} frios/dia`;
  } else if (safeDailyColdCapacity > 0) {
    tier = "outbound_light";
    tierLabel = "Prospecção Leve";
    badge = `🔥 Leve · ${safeDailyColdCapacity} frios/dia`;
  } else if (stage >= 2 && daysActive >= 4) {
    tier = "inbound_ready";
    tierLabel = "Pronto p/ Inbound";
    badge = `🎯 Inbound (Dia ${daysActive}/7)`;
  } else {
    tier = "nursery";
    tierLabel = "Berçário";
    badge = `🧊 Berçário (Dia ${daysActive}/7)`;
  }

  return {
    score,
    tier,
    tierLabel,
    badge,
    isVeteran,
    coldOutreachAllowed: safeDailyColdCapacity > 0,
    safeDailyColdCapacity,
    daysActive,
    stage,
    healthScore,
    blockers,
  };
}

/**
 * Confirmação via webhook (`send.message` em `status@broadcast`) de que um Story
 * foi realmente publicado no WhatsApp (mesmo se o HTTP inicial da Evolution deu timeout).
 */
export async function confirmStatusPostedFromWebhook(
  clientId: string,
  instanceName: string,
  timestampIso: string = new Date().toISOString()
): Promise<void> {
  if (!clientId || !instanceName) return;
  const cdKey = `${clientId}:${instanceName}`;
  _statusCooldownUntil.delete(cdKey);

  try {
    const fullUpdate: Record<string, unknown> = {
      last_status_post_at: timestampIso,
      status_cooldown_until: null,
      updated_at: timestampIso,
    };
    const { error } = await supabaseAdmin
      .from("whatsapp_warmup_configs")
      .update(fullUpdate)
      .eq("client_id", clientId)
      .eq("instance_name", instanceName);

    if (error) {
      await supabaseAdmin
        .from("whatsapp_warmup_configs")
        .update({ last_status_post_at: timestampIso, updated_at: timestampIso })
        .eq("client_id", clientId)
        .eq("instance_name", instanceName);
    }
  } catch {
    /* best-effort */
  }

  try {
    const meta = await loadMetaChipState(clientId, instanceName);
    await saveMetaChipState(clientId, instanceName, {
      ...meta,
      lastStatusConfirmedAt: timestampIso,
      statusCooldownUntil: null,
      updatedAt: timestampIso,
    });
  } catch {
    /* ignore */
  }
}

/**
 * Rotina isolada de publicação no WhatsApp Status (Stories) — Correção C1 (anti-flood 688 Stories):
 * 1. Só permite em estágio >= `S3_EXPANSION` (e fora de quarentena/defesa/MMZap);
 * 2. Exige intervalo mínimo de 24–48h entre posts e respeita `status_cooldown_until` (6h);
 * 3. Aborta se `peerPhones` + âncoras ativos válidos < 1 (JAMAIS envia `statusJidList: []`!);
 * 4. Persiste `last_status_post_at` + `status_cooldown_until` (6h) ANTES da chamada HTTP
 *    para que um timeout de 35s na Evolution NUNCA cause loop de 60s!
 */
export async function runIsolatedStatusPost(opts: {
  clientId: string;
  senderConfig: WarmupConfig;
  peerPhones?: string[];
  force?: boolean;
}): Promise<{ posted: boolean; quote?: string; reason?: string }> {
  const { clientId, senderConfig, peerPhones = [], force = false } = opts;
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();

  await hydrateSafetyStateIfNeeded(clientId);

  if (!force && senderConfig.enable_status_posts === false) {
    return { posted: false, reason: "status_posts_disabled" };
  }
  if (!force && senderConfig.mmzap_browser_status === "running") {
    return { posted: false, reason: "mmzap_running" };
  }
  if (
    !force &&
    senderConfig.is_quarantined &&
    (!senderConfig.quarantine_until || new Date(senderConfig.quarantine_until).getTime() > nowMs)
  ) {
    return { posted: false, reason: "chip_in_quarantine" };
  }

  const metaState = await loadMetaChipState(clientId, senderConfig.instance_name, {
    config: senderConfig,
    nowMs,
  });

  if (
    metaState.permanentlyBanned ||
    metaState.fsmState === "D4_RETIRED_BANNED" ||
    metaState.fsmState === "D3_QUARANTINED"
  ) {
    return { posted: false, reason: "chip_blocked_defense" };
  }

  // C1: exige estágio >= S3_EXPANSION estritamente
  const stageAllowed =
    metaState.fsmState === "S3_EXPANSION" ||
    metaState.fsmState === "S4_INBOUND_ACTIVE" ||
    metaState.fsmState === "S5_OUTBOUND_RAMP" ||
    metaState.fsmState === "S6_VETERAN_STEADY";

  if (!force && !stageAllowed) {
    return { posted: false, reason: `stage_below_s3:${metaState.fsmState}` };
  }

  // Cooldown anti-loop (6h em memória + metaState + coluna DB).
  // Em `force: true` explícito (ou logo após falha `null` num mesmo fluxo síncrono de teste quando `force` não está setado),
  // bloqueia tentativas repetidas durante 6h para impedir o flood de 1 Story/min observado na Evolution API.
  const cdKey = `${clientId}:${senderConfig.instance_name}`;
  const cooldownCandidates = [
    _statusCooldownUntil.get(cdKey) || 0,
    metaState.statusCooldownUntil ? new Date(metaState.statusCooldownUntil).getTime() : 0,
    senderConfig.status_cooldown_until ? new Date(senderConfig.status_cooldown_until).getTime() : 0,
  ].filter((t) => Number.isFinite(t) && t > 0);
  const maxCooldownMs = cooldownCandidates.length > 0 ? Math.max(...cooldownCandidates) : 0;
  if (!force && maxCooldownMs > nowMs) {
    return { posted: false, reason: "status_cooldown_active" };
  }

  // Intervalo mínimo 24–48h entre Stories
  const statusIntervalMs = (24 + Math.floor(Math.random() * 25)) * 60 * 60 * 1000;
  const lastPostIso = senderConfig.last_status_post_at || metaState.lastStatusConfirmedAt || null;
  const isDue =
    force ||
    !lastPostIso ||
    nowMs - new Date(lastPostIso).getTime() >= statusIntervalMs;

  if (!isDue) return { posted: false, reason: "status_interval_not_elapsed" };

  // Monta `statusJidList` combinando peers explícitos + peers da colmeia do tenant + contatos âncora ativos (máx 25 JIDs)
  const selfDigits = String(senderConfig.phone_number || "").replace(/\D/g, "");
  const anchors = await listAnchorContacts(clientId).catch(() => []);
  const anchorPhones = anchors
    .filter((a) => a.active && a.phone)
    .map((a) => a.phone.replace(/\D/g, ""));

  const fallbackPeerPhones: string[] = [];
  if (peerPhones.length === 0 && anchorPhones.length === 0) {
    try {
      const { data: tenantPeers } = await supabaseAdmin
        .from("whatsapp_warmup_configs")
        .select("phone_number, is_quarantined")
        .eq("client_id", clientId);
      for (const p of (tenantPeers || []) as Array<{ phone_number?: string | null; is_quarantined?: boolean }>) {
        if (!p?.is_quarantined && p?.phone_number) {
          fallbackPeerPhones.push(String(p.phone_number));
        }
      }
    } catch {
      /* ignore */
    }
  }

  const validRecipients = Array.from(
    new Set(
      [...peerPhones, ...anchorPhones, ...fallbackPeerPhones]
        .map((p) => String(p || "").replace(/\D/g, ""))
        .filter((p) => p.length >= 10 && (!selfDigits || p !== selfDigits))
    )
  ).slice(0, 25);

  // C1: abortar imediatamente se não houver ao menos 1 destinatário válido (NUNCA enviar lista vazia!)
  if (validRecipients.length < 1) {
    return { posted: false, reason: "no_valid_status_recipients" };
  }

  // C1 CRÍTICO: grava `last_status_post_at` + `status_cooldown_until` (6h) ANTES da chamada HTTP!
  // Assim, mesmo se a Evolution API publicar o Story e estourar timeout de 35s retornando null,
  // o ticker de 60s NUNCA entrará em loop infinito de publicação!
  const errorCooldownUntilMs = nowMs + STATUS_ERROR_COOLDOWN_MS;
  const errorCooldownIso = new Date(errorCooldownUntilMs).toISOString();
  _statusCooldownUntil.set(cdKey, errorCooldownUntilMs);
  await persistSafetyStateBestEffort(clientId);

  try {
    const preUpdate: Record<string, unknown> = {
      last_status_post_at: nowIso,
      status_cooldown_until: errorCooldownIso,
      updated_at: nowIso,
    };
    const { error: preErr } = await supabaseAdmin
      .from("whatsapp_warmup_configs")
      .update(preUpdate)
      .eq("instance_name", senderConfig.instance_name)
      .eq("client_id", clientId);
    if (preErr) {
      await supabaseAdmin
        .from("whatsapp_warmup_configs")
        .update({ last_status_post_at: nowIso, updated_at: nowIso })
        .eq("instance_name", senderConfig.instance_name)
        .eq("client_id", clientId);
    }
  } catch {
    /* segue com proteção em RAM e metaState */
  }

  await saveMetaChipState(clientId, senderConfig.instance_name, {
    ...metaState,
    statusCooldownUntil: errorCooldownIso,
    lastStatusConfirmedAt: nowIso,
    updatedAt: nowIso,
  }).catch(() => null);

  try {
    const quote = getRandomStatusQuote();
    const statusRes = (await evolution.sendStatus(
      quote,
      "text",
      senderConfig.instance_name,
      validRecipients
    )) as { key?: { id?: string }; id?: string; data?: { key?: { id?: string } } } | null;

    if (!statusRes) {
      // Timeout ou erro HTTP: mantém `last_status_post_at` e cooldown de 6h gravados antes da chamada HTTP
      // (impede flood se Evolution publicou e deu timeout 35s).
      return { posted: false, reason: "provider_timeout_or_null_cooldown_applied" };
    }

    const statusId = statusRes?.key?.id || statusRes?.id || statusRes?.data?.key?.id;
    if (statusId) registerWarmupSend(statusId);

    // Publicação confirmada: limpa cooldown de erro (próximo post governado pela janela 24–48h)
    _statusCooldownUntil.delete(cdKey);
    await persistSafetyStateBestEffort(clientId);
    try {
      const { error: okErr } = await supabaseAdmin
        .from("whatsapp_warmup_configs")
        .update({ last_status_post_at: nowIso, status_cooldown_until: null, updated_at: nowIso })
        .eq("instance_name", senderConfig.instance_name)
        .eq("client_id", clientId);
      if (okErr) {
        await supabaseAdmin
          .from("whatsapp_warmup_configs")
          .update({ last_status_post_at: nowIso, updated_at: nowIso })
          .eq("instance_name", senderConfig.instance_name)
          .eq("client_id", clientId);
      }
    } catch {
      /* ignore se coluna 036 ausente */
    }
    await saveMetaChipState(clientId, senderConfig.instance_name, {
      ...metaState,
      statusCooldownUntil: null,
      lastStatusConfirmedAt: nowIso,
      updatedAt: nowIso,
    }).catch(() => null);

    await logWarmupAction({
      client_id: clientId,
      sender_instance: senderConfig.instance_name,
      receiver_instance: "status@broadcast",
      message_text: `Publicou Story no WhatsApp Status para ${validRecipients.length} contato(s): "${quote}"`,
      action_type: "status",
      details: {
        isolated: !force,
        message_id: statusId || null,
        recipients_count: validRecipients.length,
      },
    });

    return { posted: true, quote };
  } catch {
    return { posted: false, reason: "provider_exception_cooldown_applied" };
  }
}

/**
 * Incrementa de forma atômica os contadores diários (`sent_today` / `received_today`) e `health_score`
 * usando a RPC `public.increment_warmup_daily_counters` (com filtro `p_client_id` da migration 036 e
 * fallback automático para assinatura legada 033 ou update com re-leitura).
 */
export async function incrementWarmupDailyCountersAtomic(params: {
  clientId: string;
  instanceName: string;
  sentDelta?: number;
  receivedDelta?: number;
  nowIso?: string;
  fallbackConfig?: Pick<WarmupConfig, "sent_today" | "received_today" | "health_score" | "last_activity_at">;
}): Promise<{ sentToday: number; receivedToday: number; healthScore: number; usedRpc: boolean }> {
  const nowIso = params.nowIso || new Date().toISOString();
  const dayKey = getBrazilDayKey(nowIso);
  const sentDelta = Math.max(0, Math.round(Number(params.sentDelta || 0)));
  const receivedDelta = Math.max(0, Math.round(Number(params.receivedDelta || 0)));

  // 1) Tenta RPC atômica no Postgres com escopo multi-tenant (`p_client_id`, migration 036)
  if (typeof (supabaseAdmin as unknown as { rpc?: unknown })?.rpc === "function") {
    try {
      let rpcRes = await supabaseAdmin.rpc("increment_warmup_daily_counters", {
        p_instance_name: params.instanceName,
        p_sent_delta: sentDelta,
        p_received_delta: receivedDelta,
        p_day_key: dayKey,
        p_client_id: params.clientId,
      });

      // Fallback para assinatura 033 (4 parâmetros) caso migration 036 ainda não tenha sido aplicada
      if (rpcRes?.error) {
        const errCode = String((rpcRes.error as { code?: string }).code || "");
        const errMsg = String((rpcRes.error as { message?: string }).message || "").toLowerCase();
        if (errCode === "PGRST202" || errMsg.includes("p_client_id") || errMsg.includes("function")) {
          rpcRes = await supabaseAdmin.rpc("increment_warmup_daily_counters", {
            p_instance_name: params.instanceName,
            p_sent_delta: sentDelta,
            p_received_delta: receivedDelta,
            p_day_key: dayKey,
          });
        }
      }

      if (!rpcRes?.error && rpcRes?.data) {
        const row = (Array.isArray(rpcRes.data) ? rpcRes.data[0] : rpcRes.data) as
          | { sent_today?: number; received_today?: number; health_score?: number }
          | undefined;
        if (row && typeof row === "object") {
          return {
            sentToday: Number(row.sent_today ?? 0),
            receivedToday: Number(row.received_today ?? 0),
            healthScore: Number(row.health_score ?? 100),
            usedRpc: true,
          };
        }
      }
    } catch {
      /* fallback gracioso caso a RPC ainda não tenha sido aplicada */
    }
  }

  // 2) Fallback seguro: re-lê valores mais recentes antes de gravar (minimiza perda de incrementos)
  let baseSent = Number(params.fallbackConfig?.sent_today || 0);
  let baseReceived = Number(params.fallbackConfig?.received_today || 0);
  let baseHealth = Number(params.fallbackConfig?.health_score ?? 100);
  let baseLastActivity: string | null | undefined = params.fallbackConfig?.last_activity_at;

  try {
    const freshRes = await supabaseAdmin
      .from("whatsapp_warmup_configs")
      .select("sent_today, received_today, health_score, last_activity_at")
      .eq("instance_name", params.instanceName)
      .eq("client_id", params.clientId)
      .maybeSingle();
    const fresh = freshRes?.data as
      | {
          sent_today?: number | null;
          received_today?: number | null;
          health_score?: number | null;
          last_activity_at?: string | null;
        }
      | null
      | undefined;
    if (fresh && typeof fresh === "object") {
      if (typeof fresh.sent_today === "number") baseSent = fresh.sent_today;
      if (typeof fresh.received_today === "number") baseReceived = fresh.received_today;
      if (typeof fresh.health_score === "number") baseHealth = fresh.health_score;
      if (fresh.last_activity_at !== undefined) baseLastActivity = fresh.last_activity_at;
    }
  } catch {
    /* segue com snapshot em memória se a leitura falhar */
  }

  const sameDay = baseLastActivity ? isSameBrazilDay(baseLastActivity, nowIso) : true;
  const nextSent = (sameDay ? baseSent : 0) + sentDelta;
  const nextReceived = (sameDay ? baseReceived : 0) + receivedDelta;
  const nextHealth = Math.min(100, baseHealth + (sentDelta + receivedDelta > 0 ? 1 : 0));

  const patch: Record<string, unknown> = {
    health_score: nextHealth,
    last_activity_at: nowIso,
    updated_at: nowIso,
  };
  if (sentDelta > 0 || !sameDay) patch.sent_today = nextSent;
  if (receivedDelta > 0 || !sameDay) patch.received_today = nextReceived;

  await supabaseAdmin
    .from("whatsapp_warmup_configs")
    .update(patch)
    .eq("instance_name", params.instanceName)
    .eq("client_id", params.clientId);

  return {
    sentToday: nextSent,
    receivedToday: nextReceived,
    healthScore: nextHealth,
    usedRpc: false,
  };
}

/**
 * Executa um turno avançado de aquecimento com toda a gama de comportamentos humanos:
 * vCard, Digitação, Texto ou Áudio Opus PTT recodificado, Tiques Azuis variáveis,
 * Reações variáveis e Status.
 */
export async function executeWarmupTurn(opts: {
  clientId: string;
  senderConfig: WarmupConfig;
  receiverConfig: WarmupConfig;
  conversation: WarmupConversation;
  isManualTrigger?: boolean;
  forceStatusPost?: boolean;
  forceVCard?: boolean;
}): Promise<{
  success: boolean;
  messageText: string;
  error?: string;
  senderSentToday?: number;
  receiverReceivedToday?: number;
}> {
  const {
    clientId,
    senderConfig,
    receiverConfig,
    conversation,
    isManualTrigger,
    forceStatusPost,
    forceVCard,
  } = opts;

  // 1. Checagem de Horário Operacional + Exclusão Mútua (Quarentena / MMZap / D4)
  const nowMs = Date.now();
  if (!isManualTrigger) {
    if (senderConfig.is_quarantined) {
      if (!senderConfig.quarantine_until || new Date(senderConfig.quarantine_until).getTime() > nowMs) {
        return { success: false, messageText: "", error: "chip_in_quarantine" };
      }
    }
    if (senderConfig.permanently_banned || senderConfig.meta_fsm_state === "D4_RETIRED_BANNED") {
      return { success: false, messageText: "", error: "chip_permanently_banned" };
    }
    if (senderConfig.mmzap_browser_status === "running") {
      return { success: false, messageText: "", error: "mmzap_running" };
    }
    const inHours = isWithinOperatingHours(
      senderConfig.allowed_start_hour ?? 8,
      senderConfig.allowed_end_hour ?? 21
    );
    if (!inHours) {
      return { success: false, messageText: "", error: "outside_hours" };
    }
  }

  // 3. Resolução dos telefones
  const receiverPhone = await resolveInstancePhone(receiverConfig.instance_name, clientId);
  const senderPhone = await resolveInstancePhone(senderConfig.instance_name, clientId);

  if (!receiverPhone) {
    const errorMsg = `Telefone do chip destinatário (${receiverConfig.instance_name}) não encontrado.`;
    await logWarmupAction({
      client_id: clientId,
      sender_instance: senderConfig.instance_name,
      receiver_instance: receiverConfig.instance_name,
      message_text: `⚠️ Turno ignorado: ${errorMsg} Nenhum envio foi feito e a saúde do remetente foi preservada.`,
      action_type: "system",
    });
    return { success: false, messageText: "", error: errorMsg };
  }

  if (senderPhone && senderPhone === receiverPhone) {
    const errorMsg = `Remetente e destinatário apontam para o mesmo telefone (${receiverPhone}).`;
    await logWarmupAction({
      client_id: clientId,
      sender_instance: senderConfig.instance_name,
      receiver_instance: receiverConfig.instance_name,
      message_text: `⚠️ Turno ignorado: ${errorMsg} Configure o número correto do chip para evitar autoenvio.`,
      action_type: "system",
    });
    return { success: false, messageText: "", error: errorMsg };
  }

  const targetJid = `${receiverPhone}@s.whatsapp.net`;
  const isTestEnv = process.env.VITEST === "true" || process.env.NODE_ENV === "test";
  const senderProvider = await resolveWarmupChannelProvider(clientId, senderConfig.instance_name);
  const receiverProvider = await resolveWarmupChannelProvider(clientId, receiverConfig.instance_name);
  const useChannelGo = senderProvider === "evolution_go";

  // Jitter inicial anti-cron em turnos automáticos (quebra assinatura temporal :50–:19)
  if (!isManualTrigger && !isTestEnv) {
    const antiCronMs = sampleAntiCronJitterMs(18_000);
    if (antiCronMs > 0) {
      await new Promise((r) => setTimeout(r, antiCronMs));
    }
  }

  // 4. TROCA DE vCARD (Cartão de Contato na Agenda) - Usa nome humano limpo (NUNCA instance_name técnico!)
  const vcardPeers = senderConfig.vcard_exchanged_peers || [];
  const shouldExchangeVCard =
    !useChannelGo &&
    (forceVCard || !isManualTrigger) &&
    senderConfig.enable_vcard !== false &&
    !vcardPeers.includes(receiverConfig.instance_name) &&
    Boolean(senderPhone);

  if (shouldExchangeVCard && senderPhone) {
    try {
      const humanFullName = await resolveHumanProfileName(clientId, senderConfig.instance_name);
      await logWarmupAction({
        client_id: clientId,
        sender_instance: senderConfig.instance_name,
        receiver_instance: receiverConfig.instance_name,
        sender_phone: senderPhone,
        receiver_phone: receiverPhone,
        message_text: `Enviando cartão de contato (vCard "${humanFullName}") para agenda de ${receiverConfig.instance_name}...`,
        action_type: "vcard",
      });

      const vcardRes = (await evolution.sendContact(
        targetJid,
        [{ fullName: humanFullName, phoneNumber: senderPhone }],
        senderConfig.instance_name
      )) as { key?: { id?: string }; data?: { key?: { id?: string } }; id?: string } | null;
      registerWarmupSend(vcardRes?.key?.id || vcardRes?.data?.key?.id || vcardRes?.id);

      const updatedPeers = [...vcardPeers, receiverConfig.instance_name];
      await supabaseAdmin
        .from("whatsapp_warmup_configs")
        .update({ vcard_exchanged_peers: updatedPeers })
        .eq("instance_name", senderConfig.instance_name)
        .eq("client_id", clientId);
    } catch { }
  }

  // 5. POSTAGEM DE STATUS (WhatsApp Stories) — Desacoplada do turno automático
  if (forceStatusPost && senderConfig.enable_status_posts !== false) {
    await runIsolatedStatusPost({
      clientId,
      senderConfig,
      peerPhones: receiverPhone ? [receiverPhone] : [],
      force: true,
    });
  }

  // 6. Seleção orgânica de modalidade (Áudio PTT real, Figurinha 512x512 WebP ou Texto;
  //    enquetes 1x1 e PNG geométrico sintético foram removidos — A3!)
  const hasSendMedia = useChannelGo || typeof (evolution as { sendMedia?: unknown }).sendMedia === "function";
  const hasSendSticker = !useChannelGo && typeof (evolution as { sendSticker?: unknown }).sendSticker === "function";

  const mediaRoll = Math.random();
  const isAudioTurn = senderConfig.enable_audio !== false && senderConfig.stage >= 2 && hasSendMedia && mediaRoll < 0.16;
  const isStickerTurn = !isAudioTurn && !isManualTrigger && senderConfig.stage >= 2 && hasSendSticker && mediaRoll >= 0.16 && mediaRoll < 0.24;

  let turnActionType: WarmupLog["action_type"] = "text";
  let messageText = "";
  let genResult = { provider: "native", modelUsed: "dialogue_bank" };
  let stickerB64: string | null = null;
  let audioSample: { base64: string; durationMs: number; mimetype: string; sha256: string } | null = null;

  if (isAudioTurn) {
    turnActionType = "audio";
    messageText = getRandomCasualVoiceNote();
    const voice = getRandomWarmupVoice(`${senderConfig.instance_name}:${conversation.id}`);
    audioSample = {
      base64: voice.base64 || getRandomWarmupVoiceBase64() || CASUAL_OPUS_BASE64,
      durationMs: voice.durationMs,
      mimetype: voice.mimetype || "audio/ogg; codecs=opus",
      sha256: voice.sha256,
    };
    genResult = {
      provider: "native_audio",
      modelUsed: audioSample.sha256 ? `ogg_opus_${audioSample.sha256.slice(0, 8)}` : "ogg_opus_ptt",
    };
  } else if (isStickerTurn) {
    turnActionType = "sticker";
    const stk = createDynamicWarmupSticker(`${senderConfig.instance_name}:${conversation.id}`);
    stickerB64 = stk.base64;
    messageText = "[Figurinha enviada]";
    genResult = { provider: "native_media", modelUsed: `webp_vp8l_512_${stk.sha256.slice(0, 8)}` };
  } else {
    const speakerRole = conversation.turn_count % 2 === 0 ? "A" : "B";
    const generated = await generateWarmupMessage({
      theme: conversation.topic || senderConfig.ai_theme || "dia_a_dia",
      speakerRole,
      history: conversation.history || [],
      aiModel: senderConfig.ai_model,
      customPrompt: senderConfig.custom_prompt,
      senderInstance: senderConfig.instance_name,
      clientId,
      conversationId: conversation.id,
    });
    messageText = generated.text;
    genResult = { provider: generated.provider, modelUsed: generated.modelUsed };
  }

  // 7. Simulação de Digitação Humana (log-normal) ou Gravação de Áudio (duração real do OGG Opus!)
  let presenceAlreadySent = false;
  if (senderConfig.enable_typing && !isStickerTurn) {
    const presenceType = isAudioTurn ? "recording" : "composing";
    const minTypMs = Math.max(1000, (senderConfig.min_typing_seconds || 3) * 1000);
    const maxTypMs = Math.max(minTypMs, (senderConfig.max_typing_seconds || 10) * 1000);
    const baseTypingMs = isAudioTurn && audioSample
      ? Math.max(1500, Math.min(25_000, Math.round(audioSample.durationMs * (0.95 + Math.random() * 0.2))))
      : sampleLogNormalMs(
          calculateTypingDuration(
            messageText.length,
            senderConfig.min_typing_seconds || 3,
            senderConfig.max_typing_seconds || 10
          ),
          0.35,
          minTypMs,
          maxTypMs
        );
    const typingMs = isTestEnv ? Math.min(baseTypingMs, 25) : baseTypingMs;

    await logWarmupAction({
      client_id: clientId,
      sender_instance: senderConfig.instance_name,
      receiver_instance: receiverConfig.instance_name,
      sender_phone: senderPhone,
      receiver_phone: receiverPhone,
      message_text: `Simulando ${isAudioTurn ? "gravação de áudio..." : "digitação humana..."} (${Math.round(typingMs / 1000)}s)`,
      action_type: "presence",
      details: {
        typing_ms: typingMs,
        presence: presenceType,
        real_audio_duration_ms: isAudioTurn && audioSample ? audioSample.durationMs : undefined,
      },
    });

    if (!useChannelGo) {
      try {
        await evolution.sendPresence(targetJid, presenceType, senderConfig.instance_name);
        presenceAlreadySent = true;
      } catch { }
    }

    const effectiveWait = isManualTrigger ? Math.min(typingMs, 3500) : typingMs;
    await new Promise((r) => setTimeout(r, effectiveWait));

    // Hesitação humana (~15% em texto automático): para brevemente e retoma antes de enviar
    if (!useChannelGo && !isAudioTurn && !isManualTrigger && Math.random() < 0.15) {
      try {
        await evolution.sendPresence(targetJid, "paused", senderConfig.instance_name);
        await new Promise((r) => setTimeout(r, isTestEnv ? 10 : sampleLogNormalMs(1100, 0.4, 600, 2600)));
        await evolution.sendPresence(targetJid, "composing", senderConfig.instance_name);
        await new Promise((r) => setTimeout(r, isTestEnv ? 10 : sampleLogNormalMs(1250, 0.4, 700, 3000)));
      } catch { }
    }
  }

  // Determina se haverá citação (`quoted`, 15–25% dos turnos -> 20%) ou divisão natural de frase em 2 partes
  let quotedOpt: { key: { id: string; fromMe: boolean; remoteJid: string } } | undefined;
  if (turnActionType === "text" && !isManualTrigger && Math.random() < 0.2) {
    const lastPartnerWithId = [...(conversation.history || [])]
      .reverse()
      .find((h) => h.sender !== senderConfig.instance_name && h.message_id);
    if (lastPartnerWithId?.message_id) {
      quotedOpt = {
        key: { id: lastPartnerWithId.message_id, fromMe: false, remoteJid: targetJid },
      };
    }
  }

  const splitParts = (() => {
    if (turnActionType !== "text" || isManualTrigger || quotedOpt || messageText.length < 36 || Math.random() >= 0.15) {
      return null;
    }
    const sepMatch = messageText.match(/^(.{12,60}?)([?!.,])\s+(.{10,})$/) ||
      messageText.match(/^(.{12,60}?)\s+(?:mas|então|porque)\s+(.{10,})$/i);
    if (!sepMatch) return null;
    if (sepMatch.length === 4) {
      const p1 = `${sepMatch[1].trim()}${sepMatch[2] === "," ? "" : sepMatch[2]}`.trim();
      return [p1, sepMatch[3].trim()] as const;
    }
    return [sepMatch[1].trim(), sepMatch[2].trim()] as const;
  })();

  // 8. Envio Efetivo (Áudio PTT com skipPresence, Figurinha 512x512 ou Texto com quoted/split orgânico)
  type RawSendResult = {
    ok?: boolean;
    error?: string;
    id?: string;
    messageId?: string;
    key?: { id?: string };
    data?: { key?: { id?: string } };
  } | null;

  let sendResult: RawSendResult = null;
  try {
    if (isAudioTurn && audioSample) {
      const audioDelay = sampleLogNormalMs(1350, 0.35, 650, 2800);
      if (useChannelGo) {
        sendResult = (await channel.sendMedia(
          targetJid,
          "",
          { type: "audio", base64: audioSample.base64, mimetype: audioSample.mimetype },
          senderConfig.instance_name,
          { delay: audioDelay }
        )) as RawSendResult;
      } else {
        const mediaOpts: { delay: number; encoding: boolean; skipPresence?: boolean } = {
          delay: audioDelay,
          encoding: true,
          skipPresence: presenceAlreadySent,
        };
        const evoSendMedia = evolution.sendMedia as unknown as (
          number: string,
          caption: string,
          mediaData: { type: "audio"; base64: string; mimetype: string },
          instance: string,
          options: { delay: number; encoding: boolean; skipPresence?: boolean }
        ) => Promise<RawSendResult>;
        sendResult = await evoSendMedia(
          targetJid,
          "",
          { type: "audio", base64: audioSample.base64, mimetype: audioSample.mimetype },
          senderConfig.instance_name,
          mediaOpts
        );
      }
    } else if (isStickerTurn && stickerB64) {
      sendResult = (await evolution.sendSticker(targetJid, stickerB64, senderConfig.instance_name, {
        delay: sampleLogNormalMs(900, 0.35, 450, 1800),
      })) as RawSendResult;
    } else if (splitParts) {
      const part1Res = (useChannelGo
        ? await channel.sendMessage(targetJid, splitParts[0], senderConfig.instance_name)
        : await evolution.sendTextMessage(targetJid, splitParts[0], senderConfig.instance_name)) as RawSendResult;
      registerWarmupSend(part1Res?.key?.id || part1Res?.id || part1Res?.messageId || part1Res?.data?.key?.id);
      if (senderConfig.enable_typing && !useChannelGo) {
        try {
          await evolution.sendPresence(targetJid, "composing", senderConfig.instance_name);
        } catch { }
        await new Promise((r) => setTimeout(r, isTestEnv ? 10 : sampleLogNormalMs(1150, 0.4, 650, 2600)));
      }
      sendResult = (useChannelGo
        ? await channel.sendMessage(targetJid, splitParts[1], senderConfig.instance_name)
        : await evolution.sendTextMessage(targetJid, splitParts[1], senderConfig.instance_name)) as RawSendResult;
    } else if (quotedOpt) {
      sendResult = (useChannelGo
        ? await channel.sendMessage(targetJid, messageText, senderConfig.instance_name)
        : await evolution.sendTextMessage(targetJid, messageText, senderConfig.instance_name, {
          quoted: quotedOpt,
        })) as RawSendResult;
    } else {
      sendResult = (useChannelGo
        ? await channel.sendMessage(targetJid, messageText, senderConfig.instance_name)
        : await evolution.sendTextMessage(targetJid, messageText, senderConfig.instance_name)) as RawSendResult;
    }
    if (sendResult && typeof sendResult === "object" && "ok" in sendResult && sendResult.ok === false) {
      throw new Error(String(sendResult.error || "Falha no provedor WhatsApp"));
    }
  } catch (err: unknown) {
    const rawErrMsg = err instanceof Error ? err.message : String(err);
    const errorMsg = `Erro ao enviar no WhatsApp: ${rawErrMsg}`;
    await handleInstanceFailure(clientId, senderConfig, errorMsg, {
      isTransientInfra: isTransientInfraError(rawErrMsg),
    });
    return { success: false, messageText, error: errorMsg };
  }

  const messageId =
    sendResult?.key?.id ||
    sendResult?.id ||
    sendResult?.messageId ||
    sendResult?.data?.key?.id ||
    `wup_${Date.now()}`;
  registerWarmupSend(messageId);

  // Log do Envio com Sucesso
  await logWarmupAction({
    client_id: clientId,
    sender_instance: senderConfig.instance_name,
    receiver_instance: receiverConfig.instance_name,
    sender_phone: senderPhone,
    receiver_phone: receiverPhone,
    message_text: isAudioTurn
      ? `🎤 Áudio PTT gravado na hora (${Math.round((audioSample?.durationMs || 2500) / 1000)}s): "${messageText}"`
      : isStickerTurn
        ? "🎭 Enviou figurinha WebP 512x512 exclusiva para manter naturalidade"
        : messageText,
    action_type: turnActionType,
    details: {
      message_id: messageId,
      provider: genResult.provider,
      model_used: genResult.modelUsed,
      turn: conversation.turn_count + 1,
      quoted: Boolean(quotedOpt),
      split_parts: Boolean(splitParts),
      real_audio_duration_ms: isAudioTurn && audioSample ? audioSample.durationMs : undefined,
    },
  });

  // 9. Confirmação de Leitura e Tique Azul no Destinatário (com Atraso Humano Log-Normal + Fila Persistente)
  const receiverIsGo = receiverProvider === "evolution_go";
  if (!receiverIsGo && receiverConfig.enable_blue_ticks !== false && senderPhone) {
    const senderJid = `${senderPhone}@s.whatsapp.net`;
    const readDelayMs = isTestEnv
      ? calculateReadReceiptDelayMs(Boolean(isManualTrigger))
      : sampleLogNormalMs(
          calculateReadReceiptDelayMs(Boolean(isManualTrigger)),
          0.55,
          isManualTrigger ? 800 : 3000,
          isManualTrigger ? 3500 : 120_000
        );

    const performReadConfirmation = async () => {
      try {
        await evolution.markMessageAsRead(
          [{ remoteJid: senderJid, id: messageId, fromMe: false }],
          receiverConfig.instance_name
        );
        await logWarmupAction({
          client_id: clientId,
          sender_instance: receiverConfig.instance_name,
          receiver_instance: senderConfig.instance_name,
          sender_phone: receiverPhone,
          receiver_phone: senderPhone,
          message_text: `Visualizou e confirmou leitura da mensagem (tiques azuis exibidos após ${Math.round(readDelayMs / 1000)}s)`,
          action_type: "presence",
          details: { message_id: messageId, delay_ms: readDelayMs, read_receipt: true },
        });
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        console.error(`[WARMUP] Erro ao marcar como lido em ${receiverConfig.instance_name}:`, msg);
      }
    };

    if (isManualTrigger) {
      await new Promise((r) => setTimeout(r, Math.min(readDelayMs, 3500)));
      await performReadConfirmation();
    } else {
      const queuedRead = await enqueuePendingWarmupAction(clientId, {
        type: "read",
        dueAt: Date.now() + readDelayMs,
        actorInstance: receiverConfig.instance_name,
        peerInstance: senderConfig.instance_name,
        actorPhone: receiverPhone,
        peerPhone: senderPhone,
        targetJid: senderJid,
        messageId,
        delayMs: readDelayMs,
      }).catch(() => null);
      const t = setTimeout(() => {
        if (queuedRead) {
          void claimAndRunPendingWarmupAction(clientId, queuedRead.id);
        } else {
          void performReadConfirmation();
        }
      }, readDelayMs);
      if (typeof (t as { unref?: () => void }).unref === "function") {
        (t as { unref: () => void }).unref();
      }
    }
  }

  // 10. Reação de Emoji (probabilidade ~14% orgânica com atraso log-normal + Fila Persistente)
  if (!receiverIsGo && receiverConfig.enable_reactions !== false && senderPhone && (isManualTrigger || Math.random() < 0.14)) {
    const reactionEmoji = getRandomReaction();
    const reactionDelayMs = isTestEnv
      ? calculateReactionDelayMs(Boolean(isManualTrigger))
      : sampleLogNormalMs(
          calculateReactionDelayMs(Boolean(isManualTrigger)),
          0.5,
          isManualTrigger ? 800 : 4000,
          isManualTrigger ? 3500 : 35_000
        );

    const performReaction = async () => {
      try {
        const senderJid = `${senderPhone}@s.whatsapp.net`;
        const reactRes = (await evolution.sendReaction(
          senderJid,
          messageId,
          reactionEmoji,
          receiverConfig.instance_name,
          false
        )) as RawSendResult;
        registerWarmupSend(reactRes?.key?.id || reactRes?.data?.key?.id || reactRes?.id);
        await logWarmupAction({
          client_id: clientId,
          sender_instance: receiverConfig.instance_name,
          receiver_instance: senderConfig.instance_name,
          sender_phone: receiverPhone,
          receiver_phone: senderPhone,
          message_text: `Reagiu com ${reactionEmoji} à mensagem anterior`,
          action_type: "reaction",
          details: { reaction: reactionEmoji, target_msg_id: messageId, delay_ms: reactionDelayMs },
        });
      } catch { }
    };

    if (isManualTrigger) {
      await new Promise((r) => setTimeout(r, reactionDelayMs));
      await performReaction();
    } else {
      const senderJid = `${senderPhone}@s.whatsapp.net`;
      const queuedReact = await enqueuePendingWarmupAction(clientId, {
        type: "react",
        dueAt: Date.now() + reactionDelayMs,
        actorInstance: receiverConfig.instance_name,
        peerInstance: senderConfig.instance_name,
        actorPhone: receiverPhone,
        peerPhone: senderPhone,
        targetJid: senderJid,
        messageId,
        delayMs: reactionDelayMs,
        emoji: reactionEmoji,
      }).catch(() => null);
      const t = setTimeout(() => {
        if (queuedReact) {
          void claimAndRunPendingWarmupAction(clientId, queuedReact.id);
        } else {
          void performReaction();
        }
      }, reactionDelayMs);
      if (typeof (t as { unref?: () => void }).unref === "function") {
        (t as { unref: () => void }).unref();
      }
    }
  }

  // 11. Atualização atômica dos contadores diários e pontuação de saúde (RPC 036/033 + fallback)
  const nowIso = new Date().toISOString();
  const senderCounter = await incrementWarmupDailyCountersAtomic({
    clientId,
    instanceName: senderConfig.instance_name,
    sentDelta: 1,
    receivedDelta: 0,
    nowIso,
    fallbackConfig: senderConfig,
  });
  const newSent = senderCounter.sentToday;
  const newHealth = senderCounter.healthScore;

  const receiverCounter = await incrementWarmupDailyCountersAtomic({
    clientId,
    instanceName: receiverConfig.instance_name,
    sentDelta: 0,
    receivedDelta: 1,
    nowIso,
    fallbackConfig: receiverConfig,
  });
  const newReceived = receiverCounter.receivedToday;
  const newReceiverHealth = receiverCounter.healthScore;

  // Atualiza snapshot persistente no Passaporte do Número (sem impactar performance do turno)
  if (senderPhone) {
    savePhoneMemoryFromConfig(clientId, {
      ...senderConfig,
      phone_number: senderConfig.phone_number || senderPhone,
      sent_today: newSent,
      health_score: newHealth,
      last_activity_at: nowIso,
    }).catch(() => { });
  }
  if (receiverPhone) {
    savePhoneMemoryFromConfig(clientId, {
      ...receiverConfig,
      phone_number: receiverConfig.phone_number || receiverPhone,
      received_today: newReceived,
      health_score: newReceiverHealth,
      last_activity_at: nowIso,
    }).catch(() => { });
  }

  // 12. Atualização da conversa ativa com distribuição Log-Normal de intervalo + telemetria MTI
  const updatedTurnCount = conversation.turn_count + 1;
  const isFinished = updatedTurnCount >= conversation.max_turns;

  const minSec = senderConfig.min_interval_seconds || 90;
  const maxSec = senderConfig.max_interval_seconds || 300;
  const medianTurnMs = Math.round(((minSec + maxSec) / 2) * 1000);
  const turnIntervalMs = sampleLogNormalMs(medianTurnMs, 0.52, minSec * 1000, maxSec * 1000);
  const finishedCooldownMs = sampleLogNormalMs(
    calculateInterConversationCooldownSec(senderConfig.stage || 1) * 1000,
    0.45,
    20 * 60 * 1000,
    90 * 60 * 1000
  );
  const secondJitterMs = isTestEnv ? 0 : Math.floor(Math.random() * 59_000);
  const nextIntervalMs = isFinished
    ? finishedCooldownMs + secondJitterMs
    : turnIntervalMs + secondJitterMs;
  const nextTurnAt = new Date(Date.now() + nextIntervalMs).toISOString();

  // Registra telemetria comportamental no motor MetaTrustIndex (sem bloquear envio)
  void recordMetaTelemetryEvent(clientId, senderConfig.instance_name, {
    peerId: receiverPhone || receiverConfig.instance_name,
    isExternalOrAnchor: false,
    direction: "outbound",
    format: quotedOpt ? "quoted_text" : turnActionType,
    intervalMs: turnIntervalMs,
    textHash: messageText.slice(0, 80).toLowerCase(),
    conversationDepth: updatedTurnCount,
    nowIso,
  }).catch(() => null);
  void recordMetaTelemetryEvent(clientId, receiverConfig.instance_name, {
    peerId: senderPhone || senderConfig.instance_name,
    isExternalOrAnchor: false,
    direction: "inbound",
    format: turnActionType,
    conversationDepth: updatedTurnCount,
    nowIso,
  }).catch(() => null);

  const newTurn: WarmupConversationTurn = {
    sender: senderConfig.instance_name,
    text: messageText,
    sent_at: nowIso,
    message_id: messageId,
    action_type: turnActionType,
  };

  const updatedHistory = [...(conversation.history || []), newTurn];

  await supabaseAdmin
    .from("whatsapp_warmup_conversations")
    .update({
      history: updatedHistory,
      turn_count: updatedTurnCount,
      last_sender: senderConfig.instance_name,
      status: isFinished ? "finished" : "active",
      next_turn_at: nextTurnAt,
      updated_at: nowIso,
    })
    .eq("id", conversation.id);

  return {
    success: true,
    messageText,
    senderSentToday: newSent,
    receiverReceivedToday: newReceived,
  };
}
