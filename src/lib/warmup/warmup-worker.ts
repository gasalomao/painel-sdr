import { supabaseAdmin } from "@/lib/supabase_admin";
import { isClientActiveCached } from "@/lib/saas-limits";
import { isTenantWarmupAdmin } from "./warmup-admin-guard";
import { runWarmupSelfHealingForTenant } from "./warmup-self-healing";
import {
  calculateElapsedDaysFromCreatedAt,
  evaluateDailyAutoProgress,
  evaluateExternalShieldGraduation,
  evaluateRehabGraduation,
  executeWarmupTurn,
  generateWarmupMessage,
  getAutoCareerPurpose,
  getCircadianHourlyCap,
  getMaxStageForDaysActive,
  getOrganicScheduleDecision,
  incrementWarmupDailyCountersAtomic,
  isBrazilWeekend,
  isWithinOperatingHours,
  logWarmupAction,
  runIsolatedStatusPost,
} from "./warmup-engine";
import {
  calculateInterConversationCooldownSec,
  pickEffectiveConversationTheme,
} from "./warmup-dialogues";
import {
  STAGE_DEFAULTS,
  type AnchorContact,
  type WarmupConfig,
  type WarmupConversation,
  type WarmupStage,
} from "./warmup-types";
import {
  cleanupDeadWarmupGroups,
  hydrateChipProfile,
  runInternalSwarmGroupCycle,
  syncGroupMembershipForChips,
} from "./warmup-groups";
import { ensureProxyForInstance, getProxyPoolOverviewCache } from "@/lib/proxy-pool";
import {
  ensureWarmupConfigsForTenant,
  listWarmupTenantIds,
  readTenantConnections,
  readTenantWarmupConfigs,
  isConnectedStatus,
  getEffectiveDailyTarget,
  readDailyResetState,
  writeDailyResetState,
  acquireWarmupTickLock,
  releaseWarmupTickLock,
  type TenantConnection,
} from "./warmup-config-service";
import {
  canonicalBrazilPhoneKey,
  isChipInSoftRecovery,
  mapWithConcurrency,
  pruneMapToLimit,
  readPhoneMemoryMap,
} from "./warmup-phone-memory";
import {
  drainDuePendingWarmupActions,
  shouldCheckPendingWarmupActions,
} from "./warmup-pending-actions";
import {
  isNonRecoverableMmzapError,
  stopMmzapSessionForChip,
  tickMmzapBrowserOrchestrator,
} from "./mmzap-browser-orchestrator";
import { maybeSendDailyWarmupOwnerSummary } from "./warmup-owner-report";
import { ensureMmzapWorkerConfigured, isMmzapWorkerConfigured } from "./mmzap-browser-client";
import { invalidateExternalShieldCache } from "./warmup-external-shield";
import {
  advanceOutboundRampIfEligible,
  enterDefenseState,
  evaluateMetaFsmState,
  loadMetaChipState,
  loadMetaChipStateMap,
  recordMetaTelemetryEvent,
  resetMetaTrustEngineForTests,
  saveMetaChipState,
  type MetaChipState,
} from "./meta-trust-engine";
import {
  consumeMaintenanceDue,
  evaluateShadowbanRisk,
  getGovernorBudgetSnapshot,
  listAnchorContacts,
  pickAnchorForChip,
  recordAnchorInteraction,
  recordCanaryProbeResult,
  reserveOutboundSlot,
  resetGovernorForTests,
} from "./chip-reputation-governor";
import * as channel from "@/lib/channel";

const _lastWarningLogged: Record<string, number> = {};

// A entrada em grupos é custosa e sensível a banimento: no máximo 1 sincronização
// por tenant a cada 10 minutos, sem chamadas concorrentes.
const GROUP_SYNC_INTERVAL_MS = 10 * 60 * 1000;
const _lastGroupSyncAt: Record<string, number> = {};
const _groupSyncInFlight = new Set<string>();

// Controle em memória de pacing por hora, descanso entre conversas e pulsos simbióticos
const _hourlySendTimestamps = new Map<string, number[]>();
const _pairCooldownUntil = new Map<string, number>();
const _lastSymbioticPulseAt = new Map<string, number>();
const _hydratedWarmupTenants = new Set<string>();
const SYMBIOTIC_PULSE_COOLDOWN_MS = 4 * 60 * 1000;

export function resetWarmupWorkerRuntimeState(): void {
  _hourlySendTimestamps.clear();
  _pairCooldownUntil.clear();
  _lastSymbioticPulseAt.clear();
  _hydratedWarmupTenants.clear();
  _lastCampaignSkipWarnAt.clear();
  if (process.env.VITEST === "true" || process.env.NODE_ENV === "test") {
    resetMetaTrustEngineForTests();
    resetGovernorForTests();
  }
}

async function hydrateWarmupHourlyCountsIfNeeded(clientId: string, nowMs = Date.now()): Promise<void> {
  if (_hydratedWarmupTenants.has(clientId)) return;
  _hydratedWarmupTenants.add(clientId);

  try {
    const oneHourAgoIso = new Date(nowMs - 60 * 60 * 1000).toISOString();
    const q = supabaseAdmin
      .from("whatsapp_warmup_logs")
      .select("sender_instance, action_type, created_at")
      .eq("client_id", clientId) as unknown as {
        gte?: (col: string, val: string) => Promise<{
          data?: Array<{ sender_instance?: string; action_type?: string; created_at?: string }> | null;
        }>;
      };

    if (typeof q?.gte !== "function") return;
    const { data } = await q.gte("created_at", oneHourAgoIso);
    if (!Array.isArray(data)) return;

    // M2: contabiliza todos os envios reais (text, audio, sticker, image, poll, anchor, vcard, status),
    // ignorando apenas logs internos/não-envio.
    const nonOutboundActionTypes = new Set(["system", "circuit_breaker", "presence", "reaction"]);
    for (const row of data) {
      if (!row?.sender_instance) continue;
      const actionType = String(row.action_type || "").trim().toLowerCase();
      if (!actionType || nonOutboundActionTypes.has(actionType)) continue;
      const ts = row.created_at ? new Date(String(row.created_at)).getTime() : 0;
      if (!Number.isFinite(ts) || ts <= nowMs - 60 * 60 * 1000) continue;
      const prev = _hourlySendTimestamps.get(row.sender_instance) || [];
      prev.push(ts);
      _hourlySendTimestamps.set(row.sender_instance, prev);
    }
  } catch {
    /* opcional se banco/mock não suportar query temporal */
  }
}

/**
 * Seleciona par assimétrico para novas conversas na Colmeia:
 * - Quem INICIA: prefere chip mais veterano (maior estágio/dias), maior saúde, e que
 *   tenha menor razão `sent_today / max(1, received_today)`, evitando que chips novos
 *   ou marcados como "inbound" iniciem conversas contra chips maduros.
 */
/**
 * Seleciona múltiplos pares assimétricos disjuntos para novas conversas simultâneas na Colmeia,
 * permitindo escalabilidade horizontal para qualquer quantidade N de chips sem sobreposição.
 */
export function selectAsymmetricWarmupPairs(
  idleChips: WarmupConfig[],
  activePairs: Set<string>,
  maxPairs: number = 1,
  nowMs = Date.now()
): Array<{ initiator: WarmupConfig; partner: WarmupConfig }> {
  if (idleChips.length < 2 || maxPairs <= 0) return [];

  const initiatorScore = (c: WarmupConfig): number => {
    const stageScore = (c.stage || 1) * 100;
    const daysScore = Math.min(30, c.days_active || 1) * 3;
    const healthScore = Math.round((c.health_score ?? 100) * 0.5);
    const inboundSurplus = ((c.received_today || 0) - (c.sent_today || 0)) * 4;
    const purposeBias = c.purpose === "inbound" ? -35 : c.purpose === "outbound" ? 15 : 0;
    const rehabBias = c.career_mode === "rehab" ? -180 : 0;
    return stageScore + daysScore + healthScore + inboundSurplus + purposeBias + rehabBias;
  };

  const sortedForInitiator = [...idleChips].sort(
    (a, b) => initiatorScore(b) - initiatorScore(a)
  );
  const usedInTick = new Set<string>();
  const picked: Array<{ initiator: WarmupConfig; partner: WarmupConfig }> = [];

  for (const initiator of sortedForInitiator) {
    if (picked.length >= maxPairs) break;
    if (usedInTick.has(initiator.instance_name)) continue;

    const candidates = idleChips.filter((c) => {
      if (c.instance_name === initiator.instance_name) return false;
      if (usedInTick.has(c.instance_name)) return false;
      const pairKey = [initiator.instance_name, c.instance_name].sort().join("::");
      if (activePairs.has(pairKey)) return false;
      const cooldownUntil = _pairCooldownUntil.get(pairKey) || 0;
      return nowMs >= cooldownUntil;
    });

    if (candidates.length === 0) continue;

    // Prefere parceiro em reabilitação (70%+ inbound) ou que mais precisa de mensagens recebidas
    const partnerSorted = [...candidates].sort((a, b) => {
      const aRehab = a.career_mode === "rehab" ? 1 : 0;
      const bRehab = b.career_mode === "rehab" ? 1 : 0;
      if (bRehab !== aRehab) return bRehab - aRehab;
      const recDiff = (a.received_today || 0) - (b.received_today || 0);
      if (recDiff !== 0) return recDiff;
      return (a.stage || 1) - (b.stage || 1);
    });
    const topSlice = partnerSorted.slice(0, Math.min(2, partnerSorted.length));
    const partner = topSlice[Math.floor(Math.random() * topSlice.length)];
    if (partner) {
      usedInTick.add(initiator.instance_name);
      usedInTick.add(partner.instance_name);
      picked.push({ initiator, partner });
    }
  }

  return picked;
}

export function selectAsymmetricWarmupPair(
  idleChips: WarmupConfig[],
  activePairs: Set<string>,
  nowMs = Date.now()
): { initiator: WarmupConfig; partner: WarmupConfig } | null {
  return selectAsymmetricWarmupPairs(idleChips, activePairs, 1, nowMs)[0] || null;
}

function recordChipHourSend(instanceName: string, nowMs = Date.now()): void {
  pruneMapToLimit(_hourlySendTimestamps, 3000);
  const oneHourAgo = nowMs - 60 * 60 * 1000;
  const current = (_hourlySendTimestamps.get(instanceName) || []).filter((ts) => ts > oneHourAgo);
  current.push(nowMs);
  _hourlySendTimestamps.set(instanceName, current);
}

function isChipWithinHourlyPace(
  cfg: WarmupConfig,
  nowMs = Date.now(),
  softRecovery = false
): boolean {
  const oneHourAgo = nowMs - 60 * 60 * 1000;
  const recent = (_hourlySendTimestamps.get(cfg.instance_name) || []).filter((ts) => ts > oneHourAgo);
  _hourlySendTimestamps.set(cfg.instance_name, recent);
  const now = new Date(nowMs);
  const target = effectiveTargetWithContext(cfg, now, softRecovery);
  const cap = getCircadianHourlyCap(cfg, target, now);
  return recent.length < cap;
}

function scheduleGroupSync(clientId: string): void {
  const last = _lastGroupSyncAt[clientId] || 0;
  if (Date.now() - last < GROUP_SYNC_INTERVAL_MS) return;
  if (_groupSyncInFlight.has(clientId)) return;

  _lastGroupSyncAt[clientId] = Date.now();
  _groupSyncInFlight.add(clientId);
  Promise.all([
    syncGroupMembershipForChips(clientId),
    cleanupDeadWarmupGroups(clientId),
    runInternalSwarmGroupCycle(clientId),
  ])
    .catch(() => {})
    .finally(() => _groupSyncInFlight.delete(clientId));
}

// Máximo de turnos por chip dentro do mesmo tick, para não gerar rajada.
const MAX_TURNS_PER_CHIP_PER_TICK = 1;
const _lastCampaignSkipWarnAt = new Map<string, number>();
const CAMPAIGN_SKIP_WARN_COOLDOWN_MS = 30 * 60 * 1000;

const _lastShadowbanCanaryAt = new Map<string, number>();
const SHADOWBAN_CANARY_COOLDOWN_MS = 15 * 60 * 1000;

/**
 * C3: Identifica se o chip está bloqueado/imaturo para campanha (berçário, rehab, quarentena ou < S5 em disparo frio),
 * impedindo que uma campanha fixa apontando para chip inapto cause deadlock no aquecedor.
 */
export function isChipBlockedFromCampaign(
  cfg: WarmupConfig,
  isColdCampaign: boolean
): boolean {
  if (cfg.is_quarantined || cfg.permanently_banned || cfg.meta_fsm_state === "D4_RETIRED_BANNED") {
    return true;
  }
  if (cfg.career_mode === "rehab" || cfg.meta_fsm_state === "D2_REHAB") {
    return true;
  }
  if ((cfg.stage ?? 1) <= 1) {
    return true;
  }
  if (isColdCampaign) {
    if (
      cfg.meta_fsm_state &&
      cfg.meta_fsm_state !== "S5_OUTBOUND_RAMP" &&
      cfg.meta_fsm_state !== "S6_VETERAN_STEADY"
    ) {
      return true;
    }
    if ((cfg.stage ?? 1) < 3 && (cfg.days_active ?? 0) < 7) {
      return true;
    }
    return false;
  }
  if (
    cfg.meta_fsm_state &&
    ["S0_PREFLIGHT", "S1_QR_QUARANTINE", "S2_SEEDING", "D3_QUARANTINED"].includes(cfg.meta_fsm_state)
  ) {
    return true;
  }
  return false;
}

function buildEffectiveRunningInstancesForChip(
  cfg: WarmupConfig,
  runningColdInstances: string[],
  runningFollowupInstances: string[]
): string[] {
  const chipKey = String(cfg.instance_name || "").trim().toLowerCase();
  const out: string[] = [];

  for (const inst of runningColdInstances) {
    const k = String(inst || "").trim().toLowerCase();
    if (!k) continue;
    if (k === "__auto_pool__") {
      out.push(inst);
      continue;
    }
    if (k === chipKey && isChipBlockedFromCampaign(cfg, true)) {
      continue;
    }
    out.push(inst);
  }

  for (const inst of runningFollowupInstances) {
    const k = String(inst || "").trim().toLowerCase();
    if (!k) continue;
    if (k === "__auto_pool__") {
      out.push(inst);
      continue;
    }
    if (k === chipKey && isChipBlockedFromCampaign(cfg, false)) {
      continue;
    }
    out.push(inst);
  }

  return out;
}

async function runShadowbanCanaryProbeIfNeeded(params: {
  clientId: string;
  cfg: WarmupConfig;
  nowMs: number;
}): Promise<boolean> {
  const { clientId, cfg, nowMs } = params;
  if (cfg.mmzap_browser_status === "running" || cfg.is_quarantined || cfg.permanently_banned) {
    return false;
  }
  const metrics = await evaluateShadowbanRisk(clientId, cfg.instance_name, nowMs).catch(() => null);
  if (!metrics || !metrics.suspectedShadowban) return false;

  const lastAt =
    _lastShadowbanCanaryAt.get(`${clientId}:${cfg.instance_name}`) ||
    (metrics.canaryLastRunAt ? new Date(metrics.canaryLastRunAt).getTime() : 0);
  if (lastAt && nowMs - lastAt < SHADOWBAN_CANARY_COOLDOWN_MS) {
    return false;
  }

  const anchor = await pickAnchorForChip(clientId, cfg.instance_name, nowMs).catch(() => null);
  if (!anchor) return false;
  const anchorDigits = anchor.phone.replace(/\D/g, "");
  if (anchorDigits.length < 10) return false;
  const anchorJid = `${anchorDigits}@s.whatsapp.net`;

  const slot = await reserveOutboundSlot({
    clientId,
    instanceName: cfg.instance_name,
    kind: "anchor_reply",
    remoteJid: anchorJid,
    nowMs,
  }).catch(() => null);
  if (!slot || !slot.granted) return false;

  _lastShadowbanCanaryAt.set(`${clientId}:${cfg.instance_name}`, nowMs);
  pruneMapToLimit(_lastShadowbanCanaryAt, 2000);

  let ok = false;
  try {
    const probeOptions = [
      "Oi! Tudo certo por aí?",
      "Bom dia, conseguiu ver aquela mensagem?",
      "E aí, tudo bem?",
      "Oi! Só passando pra dar um oi rápido 😊",
    ];
    const probeText = probeOptions[Math.floor(Math.random() * probeOptions.length)];
    const sendRes = await channel.sendMessage(anchorJid, probeText, cfg.instance_name);
    ok = Boolean(sendRes?.ok);
    await recordCanaryProbeResult(clientId, cfg.instance_name, ok, nowMs).catch(() => null);
    if (ok) {
      await recordAnchorInteraction(clientId, anchor.id, cfg.instance_name, nowMs).catch(() => null);
      await recordMetaTelemetryEvent(clientId, cfg.instance_name, {
        peerId: `anchor:${anchor.id}`,
        isExternalOrAnchor: true,
        isSavedAnchor: anchor.savedInPhonebook,
        direction: "outbound",
        format: "anchor",
        nowIso: new Date(nowMs).toISOString(),
      }).catch(() => null);
    }
    await logWarmupAction({
      client_id: clientId,
      sender_instance: cfg.instance_name,
      receiver_instance: `anchor:${anchor.name || anchor.id}`,
      receiver_phone: anchorDigits,
      message_text: ok
        ? `🐤 Sonda Canário enviada para âncora ${anchor.name || anchorDigits} (entrega ok=${ok}; aguardando ACK).`
        : `⚠️ Sonda Canário falhou ao enviar para âncora ${anchor.name || anchorDigits}: chip rebaixado para D1_THROTTLED.`,
      action_type: ok ? "text" : "circuit_breaker",
    });
  } catch {
    await recordCanaryProbeResult(clientId, cfg.instance_name, false, nowMs).catch(() => null);
  } finally {
    slot.release();
  }
  return ok;
}

async function tryExecuteAnchorWarmupTurn(params: {
  clientId: string;
  chip: WarmupConfig;
  nowMs: number;
  consumeMaintenance?: boolean;
}): Promise<boolean> {
  const { clientId, chip, nowMs, consumeMaintenance = false } = params;
  if (chip.mmzap_browser_status === "running" || chip.is_quarantined || chip.permanently_banned) {
    return false;
  }

  const anchor: AnchorContact | null = await pickAnchorForChip(clientId, chip.instance_name, nowMs).catch(
    () => null
  );
  if (!anchor) return false;
  const anchorDigits = anchor.phone.replace(/\D/g, "");
  if (anchorDigits.length < 10) return false;
  const anchorJid = `${anchorDigits}@s.whatsapp.net`;

  const slot = await reserveOutboundSlot({
    clientId,
    instanceName: chip.instance_name,
    kind: "anchor_reply",
    remoteJid: anchorJid,
    nowMs,
  }).catch(() => null);
  if (!slot || !slot.granted) return false;

  try {
    const generated = await generateWarmupMessage({
      theme: pickEffectiveConversationTheme(chip.ai_theme),
      speakerRole: "A",
      history: [],
      aiModel: chip.ai_model,
      customPrompt: chip.custom_prompt,
      senderInstance: chip.instance_name,
      clientId,
      now: new Date(nowMs),
    });
    const text = String(generated?.text || "").trim();
    if (!text) return false;

    const sendRes = await channel.sendMessage(anchorJid, text, chip.instance_name);
    if (!sendRes?.ok) return false;

    const nowIso = new Date(nowMs).toISOString();
    await recordAnchorInteraction(clientId, anchor.id, chip.instance_name, nowMs).catch(() => null);
    if (consumeMaintenance) {
      await consumeMaintenanceDue(clientId, chip.instance_name, 1, nowMs).catch(() => null);
    }
    await recordMetaTelemetryEvent(clientId, chip.instance_name, {
      peerId: `anchor:${anchor.id}`,
      isExternalOrAnchor: true,
      isSavedAnchor: anchor.savedInPhonebook,
      direction: "outbound",
      format: "anchor",
      nowIso,
    }).catch(() => null);

    const counters = await incrementWarmupDailyCountersAtomic({
      clientId,
      instanceName: chip.instance_name,
      sentDelta: 1,
      nowIso,
      fallbackConfig: {
        sent_today: chip.sent_today || 0,
        received_today: chip.received_today || 0,
        health_score: chip.health_score ?? 100,
        last_activity_at: chip.last_activity_at ?? null,
      },
    }).catch(() => null);
    chip.sent_today = counters?.sentToday ?? (chip.sent_today || 0) + 1;
    chip.last_activity_at = nowIso;
    recordChipHourSend(chip.instance_name, nowMs);

    await logWarmupAction({
      client_id: clientId,
      sender_instance: chip.instance_name,
      receiver_instance: `anchor:${anchor.name || anchor.id}`,
      receiver_phone: anchorDigits,
      message_text: `⚓ Âncora (${anchor.name || anchorDigits}): ${text}`,
      action_type: "text",
      details: { anchor_id: anchor.id, saved_in_phonebook: anchor.savedInPhonebook },
    });
    return true;
  } catch {
    return false;
  } finally {
    slot.release();
  }
}

/**
 * Exclui do tick de aquecimento/MMZap chips que possuem campanha fria ou follow-up ativo (`running`),
 * incluindo campanhas em modo `__auto_pool__` (excluindo chips aptos a outbound, preservando berçário/rehab),
 * para preservar 100% da reputação e impedir colisão Evolution + MMZap.
 */
export function filterChipsWithoutActiveCampaign<
  T extends {
    instance_name: string;
    stage?: number;
    days_active?: number;
    career_mode?: string;
  },
>(
  configs: T[],
  runningInstances: Iterable<string>,
): { eligible: T[]; skipped: T[] } {
  const activeSet = new Set<string>();
  for (const inst of runningInstances) {
    const clean = String(inst || "").trim().toLowerCase();
    if (clean) activeSet.add(clean);
  }
  const hasAutoPoolActive = activeSet.has("__auto_pool__");

  const eligible: T[] = [];
  const skipped: T[] = [];
  for (const cfg of configs) {
    const key = String(cfg.instance_name || "").trim().toLowerCase();
    const isDirectMatch = Boolean(key && activeSet.has(key));
    const isPoolParticipant =
      hasAutoPoolActive &&
      cfg.career_mode !== "rehab" &&
      (typeof cfg.stage !== "number" ||
        (cfg.stage >= 2 && (typeof cfg.days_active !== "number" || cfg.days_active >= 7)));

    if (isDirectMatch || isPoolParticipant) {
      skipped.push(cfg);
    } else {
      eligible.push(cfg);
    }
  }
  return { eligible, skipped };
}

function effectiveTarget(config: WarmupConfig): number {
  return getEffectiveDailyTarget(config);
}

export function effectiveTargetWithContext(
  config: WarmupConfig,
  now: Date = new Date(),
  softRecovery: boolean = false
): number {
  const base = effectiveTarget(config);
  const afterWeekend = isBrazilWeekend(now) ? Math.max(Math.min(4, base), Math.floor(base * 0.55)) : base;
  return softRecovery ? Math.max(Math.min(3, afterWeekend), Math.floor(afterWeekend * 0.5)) : afterWeekend;
}

function getEffectiveOperatingWindow(cfg: WarmupConfig, now: Date, isTestEnv: boolean): { start: number; end: number } {
  const rawStart = cfg.allowed_start_hour ?? 8;
  const rawEnd = cfg.allowed_end_hour ?? 21;
  if (isTestEnv || !isBrazilWeekend(now)) {
    return { start: rawStart, end: rawEnd };
  }
  const shiftedStart = rawStart < rawEnd ? Math.min(rawStart + 1, Math.max(rawStart, rawEnd - 1), 10) : rawStart;
  return { start: shiftedStart, end: rawEnd };
}

/**
 * Garante que todos os chips ativos no Aquecedor tenham proxy exclusivo do pool
 * (sem colisão e com fail-open automático para o IP padrão da VPS se esgotar).
 */
async function ensureWarmupClusterProxies(clientId: string, chips: WarmupConfig[]): Promise<void> {
  if (!chips || chips.length === 0) return;
  try {
    const poolOverview = await getProxyPoolOverviewCache();
    if (!poolOverview.hasPool) return;
    const { data: assignedPoolRows } = await supabaseAdmin
      .from("proxy_pool")
      .select("assigned_instance")
      .eq("status", "assigned");
    const hasAssignedSet = new Set(
      ((assignedPoolRows || []) as Array<{ assigned_instance?: string | null }>)
        .map((r) => r.assigned_instance)
        .filter((x): x is string => Boolean(x)),
    );
    for (const cfg of chips) {
      if (!hasAssignedSet.has(cfg.instance_name)) {
        await ensureProxyForInstance({
          instanceName: cfg.instance_name,
          clientId,
          reason: "warmup",
          forWarmup: true,
        }).catch(() => null);
      }
    }
  } catch {
    // non-fatal se tabela proxy_pool não existir
  }
}

/**
 * Agendador principal de maturação.
 * Executado a cada 60s pelo instrumentation / worker pool.
 */
export async function tickWarmupWorker(): Promise<{
  processedTenants: number;
  exchangesCount: number;
}> {
  let processedTenants = 0;
  let exchangesCount = 0;

  try {
    // 1. Lista tenants com configuração de warmup ou conexão WhatsApp.
    const tenantIds = await listWarmupTenantIds();
    const now = new Date();
    const nowMs = now.getTime();
    const nowIso = now.toISOString();

    if (tenantIds.length === 0) {
      return { processedTenants, exchangesCount };
    }

    const lockOwner = `warmup-${process.pid}-${Math.random().toString(36).slice(2, 10)}`;

    for (const clientId of tenantIds) {
      if (!(await isTenantWarmupAdmin(clientId))) {
        continue;
      }
      processedTenants++;

      // Lock por tenant: evita dois processos enviando no mesmo minuto.
      const locked = await acquireWarmupTickLock(clientId, lockOwner);
      if (!locked) {
        console.log(`[WarmupWorker] Tenant ${clientId} já está sendo processado por outro processo. Pulando tick.`);
        continue;
      }

      try {
        // 1.9 Ciclo autônomo de Auto-Cura (throttled 10min): repara webhook, proxy e status preso
        await runWarmupSelfHealingForTenant(clientId).catch(() => null);

        // 2. Cadastro automático de chip conectado + leitura com precedência tabela > settings
        const ensured = await ensureWarmupConfigsForTenant(clientId);
        const connections: TenantConnection[] = ensured.connections;
        const { configs: configMap } = await readTenantWarmupConfigs(clientId);

        if (ensured.created.length > 0) {
          await logWarmupAction({
            client_id: clientId,
            sender_instance: "swarm_orchestrator",
            receiver_instance: "auto_enroll",
            message_text: `🆕 ${ensured.created.length} chip(s) conectado(s) cadastrado(s) automaticamente no aquecimento: ${ensured.created.join(", ")}.`,
            action_type: "system",
          });
        }

        const enabledConfigs = Object.values(configMap).filter((c) => c.enabled);
        if (enabledConfigs.length === 0) continue;

        // 2.0 Liberação de quarentena vencida ANTES do filtro de conexão
        // (impede que um chip fique preso em quarentena eterna caso tenha oscilado para "connecting").
        // Chips banidos permanentemente (D4_RETIRED_BANNED) NUNCA auto-liberam.
        for (const cfg of enabledConfigs) {
          if (cfg.permanently_banned || cfg.meta_fsm_state === "D4_RETIRED_BANNED") {
            continue;
          }
          if (cfg.is_quarantined && cfg.quarantine_until && new Date(cfg.quarantine_until) <= now) {
            const rehabUntilIso = new Date(nowMs + 48 * 3_600_000).toISOString();
            cfg.is_quarantined = false;
            cfg.quarantine_reason = null;
            cfg.health_score = 60;
            cfg.error_count_today = 0;
            cfg.career_mode = "rehab";
            cfg.rehab_until = rehabUntilIso;
            cfg.meta_fsm_state = "D2_REHAB";

            const unqPatch: Record<string, unknown> = {
              is_quarantined: false,
              quarantine_reason: null,
              health_score: 60,
              error_count_today: 0,
              career_mode: "rehab",
              rehab_until: rehabUntilIso,
              meta_fsm_state: "D2_REHAB",
              updated_at: nowIso,
            };
            const { error: unqErr } = await supabaseAdmin
              .from("whatsapp_warmup_configs")
              .update(unqPatch)
              .eq("id", cfg.id)
              .eq("client_id", clientId);
            if (unqErr) {
              await supabaseAdmin
                .from("whatsapp_warmup_configs")
                .update({
                  is_quarantined: false,
                  quarantine_reason: null,
                  health_score: 60,
                  error_count_today: 0,
                  updated_at: nowIso,
                })
                .eq("id", cfg.id)
                .eq("client_id", clientId);
            }

            await loadMetaChipState(clientId, cfg.instance_name, {
              config: { ...cfg, is_quarantined: false, career_mode: "rehab", rehab_until: rehabUntilIso },
              nowMs,
            }).catch(() => null);
            await enterDefenseState(
              clientId,
              cfg.instance_name,
              "D2_REHAB",
              "Retorno pós-quarentena em reabilitação controlada (48h).",
              48,
              nowIso
            ).catch(() => null);

            await logWarmupAction({
              client_id: clientId,
              sender_instance: cfg.instance_name,
              receiver_instance: "circuit_breaker",
              message_text: `✅ Quarentena preventiva de 24h concluída para o Chip ${cfg.instance_name}. Tráfego reativado em reabilitação D2_REHAB / marcha reduzida (50%, saúde inicial 60%).`,
              action_type: "circuit_breaker",
            });
          }
        }

        const statusByInstance = new Map(connections.map((c) => [c.instance_name, c.status]));

        // 2.1 C4: Reset diário idempotente (uma vez por dia civil) ANTES do filtro de conexão
        // Garante virada de dia e inicialização de lastResetDay no Dia 1 mesmo se o chip oscilou offline.
        const dailyState = await readDailyResetState(clientId);
        const nextDailyState = { ...dailyState };
        let dailyStateDirty = false;
        let lazyMetaStateMap: Record<string, MetaChipState> | null = null;

        for (const cfg of enabledConfigs) {
          // Reconciliação imediata caso o chip virgin tenha herdado stage inflado (ex: stage 4 com 5 dias de vida)
          // ou tenha idade suficiente para graduar automaticamente sua carreira (contingency -> inbound -> outbound)
          if (cfg.stage_auto_progress !== false && cfg.created_at) {
            const realDays = calculateElapsedDaysFromCreatedAt(cfg.created_at, nowIso);
            if (realDays !== null) {
              const maxAllowedStage = getMaxStageForDaysActive(realDays);
              const isVirginCohort = !cfg.cohort || cfg.cohort === "virgin";
              if (isVirginCohort && cfg.stage > maxAllowedStage) {
                const targetInfo = STAGE_DEFAULTS[maxAllowedStage];
                cfg.stage = maxAllowedStage;
                cfg.days_active = realDays;
                cfg.daily_target = targetInfo.dailyTarget;
                cfg.min_interval_seconds = targetInfo.minInterval;
                cfg.max_interval_seconds = targetInfo.maxInterval;

                await supabaseAdmin
                  .from("whatsapp_warmup_configs")
                  .update({
                    stage: maxAllowedStage,
                    days_active: realDays,
                    daily_target: targetInfo.dailyTarget,
                    min_interval_seconds: targetInfo.minInterval,
                    max_interval_seconds: targetInfo.maxInterval,
                    updated_at: nowIso,
                  })
                  .eq("id", cfg.id)
                  .eq("client_id", clientId);

                await logWarmupAction({
                  client_id: clientId,
                  sender_instance: cfg.instance_name,
                  receiver_instance: "auto_ramp",
                  message_text: `🛡️ Calibração Anti-Ban: Chip ${cfg.instance_name} ajustado para ${targetInfo.name} (${realDays} dias de idade real). Meta segura: ${targetInfo.dailyTarget} msgs/dia.`,
                  action_type: "system",
                });
              }

              const careerCheck = getAutoCareerPurpose({
                currentPurpose: cfg.purpose,
                stage: cfg.stage,
                daysActive: realDays,
                healthScore: cfg.health_score,
                autoProgress: cfg.stage_auto_progress,
              });
              if (careerCheck.graduated) {
                cfg.purpose = careerCheck.nextPurpose;
                const shieldGrad = evaluateExternalShieldGraduation({
                  currentMode: cfg.external_warmup_mode,
                  stage: cfg.stage,
                  purpose: careerCheck.nextPurpose,
                  purposeGraduated: true,
                  mmzapBrowserEnabled: cfg.mmzap_browser_enabled,
                  nowMs,
                });
                const careerPatch: Record<string, unknown> = {
                  purpose: careerCheck.nextPurpose,
                  updated_at: nowIso,
                };
                if (shieldGrad.shouldTransition) {
                  careerPatch.external_warmup_mode = shieldGrad.nextMode;
                  cfg.external_warmup_mode = shieldGrad.nextMode;
                }
                const { error: careerErr } = await supabaseAdmin
                  .from("whatsapp_warmup_configs")
                  .update(careerPatch)
                  .eq("id", cfg.id)
                  .eq("client_id", clientId);
                if (careerErr && "external_warmup_mode" in careerPatch) {
                  await supabaseAdmin
                    .from("whatsapp_warmup_configs")
                    .update({ purpose: careerCheck.nextPurpose, updated_at: nowIso })
                    .eq("id", cfg.id)
                    .eq("client_id", clientId);
                }
                if (shieldGrad.shouldTransition) {
                  invalidateExternalShieldCache(clientId, cfg.instance_name);
                }

                await logWarmupAction({
                  client_id: clientId,
                  sender_instance: cfg.instance_name,
                  receiver_instance: "auto_career",
                  message_text: shieldGrad.shouldTransition
                    ? `🎓 Esteira Autônoma: Chip ${cfg.instance_name} graduou para "${careerCheck.nextPurpose}" (${realDays} dias) e o Escudo Externo mudou automaticamente para "${shieldGrad.nextMode}" (leads comerciais liberados).`
                    : `🎓 Esteira Autônoma: Chip ${cfg.instance_name} graduou automaticamente para finalidade "${careerCheck.nextPurpose}" (${realDays} dias de maturação).`,
                  action_type: "system",
                });
              }
            }
          }

          // Graduação automática do Escudo Externo em Fase 4 após >= 48h sem tráfego externo (hybrid_quarantine -> off)
          if (
            cfg.external_warmup_mode === "hybrid_quarantine" &&
            cfg.stage >= 4 &&
            cfg.mmzap_browser_enabled === false
          ) {
            const quietGrad = evaluateExternalShieldGraduation({
              currentMode: cfg.external_warmup_mode,
              stage: cfg.stage,
              purpose: cfg.purpose,
              mmzapBrowserEnabled: false,
              externalWarmupLastAt: cfg.external_warmup_last_at ?? null,
              externalWarmupInboundToday: cfg.external_warmup_inbound_today ?? 0,
              mmzapLastShiftEndedAt: cfg.mmzap_last_shift_ended_at ?? null,
              nowMs,
            });
            if (quietGrad.shouldTransition && quietGrad.nextMode === "off") {
              cfg.external_warmup_mode = "off";
              try {
                await supabaseAdmin
                  .from("whatsapp_warmup_configs")
                  .update({ external_warmup_mode: "off", updated_at: nowIso })
                  .eq("id", cfg.id)
                  .eq("client_id", clientId);
              } catch {}
              invalidateExternalShieldCache(clientId, cfg.instance_name);
              await logWarmupAction({
                client_id: clientId,
                sender_instance: cfg.instance_name,
                receiver_instance: "external_shield",
                message_text: `🛡️ Escudo Externo desativado automaticamente no chip ${cfg.instance_name} (Fase 4 + MMZap desligado + >= 48h sem tráfego externo).`,
                action_type: "system",
              });
            }
          }

          const quickProgress = evaluateDailyAutoProgress(
            cfg,
            nowIso,
            dailyState[cfg.instance_name] ?? null
          );
          if (!quickProgress.isNewDay) {
            if (quickProgress.shouldInitializeResetDay && !dailyState[cfg.instance_name]) {
              nextDailyState[cfg.instance_name] = quickProgress.effectiveResetDay;
              dailyStateDirty = true;
            }
            continue;
          }

          if (!lazyMetaStateMap) {
            lazyMetaStateMap = await loadMetaChipStateMap(clientId).catch(() => ({}));
          }
          const rawConnStatus = statusByInstance.get(cfg.instance_name) ?? null;
          const isConnForDay = rawConnStatus ? isConnectedStatus(rawConnStatus) : true;
          const metaChip =
            lazyMetaStateMap[cfg.instance_name] ||
            (await loadMetaChipState(clientId, cfg.instance_name, {
              config: cfg,
              connectionStatus: rawConnStatus,
              nowMs,
            }).catch(() => null));
          const shadowForDay = await evaluateShadowbanRisk(clientId, cfg.instance_name, nowMs).catch(
            () => null
          );
          const metaEval = metaChip
            ? evaluateMetaFsmState({
                state: metaChip,
                config: cfg,
                isConnected: isConnForDay,
                avgAckMs: shadowForDay?.avgAckMs ?? null,
                singleTickRatio: shadowForDay?.singleTickRatio ?? 0,
                suspectedShadowban: Boolean(shadowForDay?.suspectedShadowban),
                nowMs,
              })
            : null;

          const progress = evaluateDailyAutoProgress(
            cfg,
            nowIso,
            dailyState[cfg.instance_name] ?? null,
            metaEval && metaChip
              ? {
                  cohort: metaChip.cohort,
                  mti: metaEval.mti.total,
                  fsmState: metaEval.recommendedState,
                  anchorInteractionsToday:
                    metaChip.externalOrAnchorPeers7d.length > 0 && Number(cfg.received_today || 0) > 0
                      ? 1
                      : 0,
                  realInboundToday: Number(cfg.received_today || 0),
                }
              : undefined
          );
          if (!progress.isNewDay) continue;

          const {
            stagePromoted,
            stageReconciled,
            purposeGraduated,
            newStage,
            newPurpose,
            newDaysActive,
            newConsecutiveDays,
            newDailyTarget,
          } = progress;

          const update: Record<string, unknown> = {
            sent_today: 0,
            received_today: 0,
            error_count_today: 0,
            external_warmup_inbound_today: 0,
            external_mmzap_sent_today: 0,
            mmzap_minutes_today: 0,
            mmzap_shifts_today: 0,
            days_active: newDaysActive,
            consecutive_successful_days: newConsecutiveDays,
            updated_at: nowIso,
          };

          if (metaEval && metaChip) {
            update.meta_fsm_state = metaEval.recommendedState;
            update.meta_trust_index = metaEval.mti.total;
            update.cohort = metaChip.cohort;
            cfg.meta_fsm_state = metaEval.recommendedState;
            cfg.meta_trust_index = metaEval.mti.total;
            cfg.cohort = metaChip.cohort;
          }

          // Auto-descongelamento diário do MMZap: libera "paused_safety" e "error" transitório (nunca "qr_required"/unpaired)
          const prevMmzapStatus = cfg.mmzap_browser_status;
          const shouldAutoResetMmzapStatus =
            prevMmzapStatus === "paused_safety" ||
            (prevMmzapStatus === "error" && !isNonRecoverableMmzapError(cfg.mmzap_last_error));
          if (shouldAutoResetMmzapStatus) {
            update.mmzap_browser_status = "idle";
            update.mmzap_last_error = null;
            cfg.mmzap_browser_status = "idle";
            cfg.mmzap_last_error = null;
          }

          cfg.sent_today = 0;
          cfg.received_today = 0;
          cfg.error_count_today = 0;
          cfg.external_warmup_inbound_today = 0;
          cfg.external_mmzap_sent_today = 0;
          cfg.mmzap_minutes_today = 0;
          cfg.mmzap_shifts_today = 0;
          cfg.days_active = newDaysActive;
          cfg.consecutive_successful_days = newConsecutiveDays;

          if (stagePromoted || stageReconciled) {
            update.stage = newStage;
            update.daily_target = newDailyTarget;
            update.min_interval_seconds = progress.stageInfo.minInterval;
            update.max_interval_seconds = progress.stageInfo.maxInterval;

            cfg.stage = newStage;
            cfg.daily_target = newDailyTarget;
            cfg.min_interval_seconds = progress.stageInfo.minInterval;
            cfg.max_interval_seconds = progress.stageInfo.maxInterval;
          }

          if (purposeGraduated) {
            update.purpose = newPurpose;
            cfg.purpose = newPurpose;
          }

          const dailyShieldGrad = evaluateExternalShieldGraduation({
            currentMode: cfg.external_warmup_mode,
            stage: newStage,
            purpose: newPurpose,
            purposeGraduated,
            mmzapBrowserEnabled: cfg.mmzap_browser_enabled,
            externalWarmupLastAt: cfg.external_warmup_last_at ?? null,
            externalWarmupInboundToday: 0,
            mmzapLastShiftEndedAt: cfg.mmzap_last_shift_ended_at ?? null,
            nowMs,
          });
          if (dailyShieldGrad.shouldTransition) {
            update.external_warmup_mode = dailyShieldGrad.nextMode;
            cfg.external_warmup_mode = dailyShieldGrad.nextMode;
          }

          const rehabCheck = evaluateRehabGraduation(cfg, nowIso);
          if (rehabCheck.graduated) {
            update.career_mode = rehabCheck.nextCareerMode;
            update.rehab_until = null;
            cfg.career_mode = rehabCheck.nextCareerMode;
            cfg.rehab_until = null;
          }

          const { error: updErr } = await supabaseAdmin
            .from("whatsapp_warmup_configs")
            .update(update)
            .eq("id", cfg.id)
            .eq("client_id", clientId);
          if (updErr) {
            const {
              career_mode: _c,
              rehab_until: _r,
              external_warmup_mode: _ewm,
              external_warmup_inbound_today: _ei,
              external_mmzap_sent_today: _ems,
              mmzap_minutes_today: _mm,
              mmzap_shifts_today: _ms,
              mmzap_browser_status: _mbs,
              mmzap_last_error: _mle,
              meta_fsm_state: _mfs,
              meta_trust_index: _mti,
              cohort: _coh,
              ...fallbackUpd
            } = update;
            void _c;
            void _r;
            void _ewm;
            void _ei;
            void _ems;
            void _mm;
            void _ms;
            void _mbs;
            void _mle;
            void _mfs;
            void _mti;
            void _coh;
            await supabaseAdmin
              .from("whatsapp_warmup_configs")
              .update(fallbackUpd)
              .eq("id", cfg.id)
              .eq("client_id", clientId);
          }

          if (metaChip && metaEval) {
            const shouldSaveMeta =
              metaEval.shouldTransition ||
              metaChip.validDaysActive !== newDaysActive ||
              metaChip.lastValidDayKey !== progress.effectiveResetDay;
            if (shouldSaveMeta) {
              const prevProg: MetaChipState["previousProgressionState"] =
                metaEval.recommendedState === "D1_THROTTLED" ||
                metaEval.recommendedState === "D2_REHAB" ||
                metaEval.recommendedState === "D3_QUARANTINED" ||
                metaEval.recommendedState === "D4_RETIRED_BANNED"
                  ? metaChip.previousProgressionState
                  : metaEval.recommendedState;
              await saveMetaChipState(clientId, cfg.instance_name, {
                ...metaChip,
                fsmState: metaEval.recommendedState,
                previousProgressionState: prevProg,
                fsmEnteredAt: metaEval.shouldTransition ? nowIso : metaChip.fsmEnteredAt,
                validDaysActive: Math.max(metaChip.validDaysActive, newDaysActive),
                lastValidDayKey: progress.effectiveResetDay,
                updatedAt: nowIso,
              }).catch(() => null);
            }
            if (
              metaEval.recommendedState === "S5_OUTBOUND_RAMP" ||
              metaEval.recommendedState === "S6_VETERAN_STEADY"
            ) {
              await advanceOutboundRampIfEligible(
                clientId,
                cfg.instance_name,
                metaEval.mti.total,
                nowMs
              ).catch(() => null);
            }
          }

          if (shouldAutoResetMmzapStatus || dailyShieldGrad.shouldTransition) {
            invalidateExternalShieldCache(clientId, cfg.instance_name);
          }

          nextDailyState[cfg.instance_name] = progress.effectiveResetDay;
          dailyStateDirty = true;

          if (shouldAutoResetMmzapStatus) {
            await logWarmupAction({
              client_id: clientId,
              sender_instance: cfg.instance_name,
              receiver_instance: "mmzap_governor",
              message_text: `🔄 Virada de dia: MMZap do chip ${cfg.instance_name} liberado automaticamente de "${prevMmzapStatus}" para "idle".`,
              action_type: "system",
            });
          }

          if (stagePromoted) {
            await logWarmupAction({
              client_id: clientId,
              sender_instance: cfg.instance_name,
              receiver_instance: "auto_ramp",
              message_text: `🎉 PILOTO AUTOMÁTICO: Chip ${cfg.instance_name} promovido para a ${progress.stageInfo.name} (${newDaysActive} dias de maturação). Nova meta: ${newDailyTarget} msgs/dia!`,
              action_type: "system",
            });
          }

          if (purposeGraduated) {
            await logWarmupAction({
              client_id: clientId,
              sender_instance: cfg.instance_name,
              receiver_instance: "auto_career",
              message_text: dailyShieldGrad.shouldTransition
                ? `🎓 Esteira Autônoma: Chip ${cfg.instance_name} liberado para "${newPurpose}" (${newDaysActive} dias) e Escudo Externo ajustado automaticamente para "${dailyShieldGrad.nextMode}".`
                : `🎓 Esteira Autônoma: Chip ${cfg.instance_name} liberado automaticamente para "${newPurpose}" após atingir ${newDaysActive} dias saudáveis.`,
              action_type: "system",
            });
          } else if (dailyShieldGrad.shouldTransition) {
            await logWarmupAction({
              client_id: clientId,
              sender_instance: cfg.instance_name,
              receiver_instance: "external_shield",
              message_text: `🛡️ Escudo Externo do chip ${cfg.instance_name} graduado automaticamente para "${dailyShieldGrad.nextMode}".`,
              action_type: "system",
            });
          }
        }

        if (dailyStateDirty) {
          await writeDailyResetState(clientId, nextDailyState);
        }

        // Chip desconectado não recebe envio. Config sem linha de conexão mantém
        // comportamento legado (evita parar tenants antigos sem channel_connections).
        const configs = enabledConfigs.filter((c) => {
          const status = statusByInstance.get(c.instance_name);
          return status ? isConnectedStatus(status) : true;
        });
        if (configs.length === 0) continue;

        // Drena ações comportamentais pendentes (tique azul/reação) apenas se houver fila ou recuperação pós-boot
        if (shouldCheckPendingWarmupActions(clientId)) {
          await drainDuePendingWarmupActions(clientId, nowMs).catch(() => 0);
        }

        // Validação de chips não em quarentena e não aposentados (D4)
        let nonQuarantined = configs.filter(
          (c) => !c.is_quarantined && !c.permanently_banned && c.meta_fsm_state !== "D4_RETIRED_BANNED"
        );
        if (nonQuarantined.length === 0) continue;

        // Loader memoizado de campanhas frias e follow-ups ativos (`running`/`active`) para exclusão mútua estrita
        // ANTES do orquestrador MMZap e ANTES dos turnos internos 1x1 (incluindo __auto_pool__ e C3).
        let runningCampaignsLoaded = false;
        let runningColdInstances: string[] = [];
        let runningFollowupInstances: string[] = [];
        let runningInstances: string[] = [];
        const loadRunningCampaignInstances = async (): Promise<string[]> => {
          if (runningCampaignsLoaded) return runningInstances;
          runningCampaignsLoaded = true;
          const coldFound = new Set<string>();
          const followupFound = new Set<string>();
          try {
            const { data: runningCamps } = await supabaseAdmin
              .from("campaigns")
              .select("instance_name")
              .eq("client_id", clientId)
              .eq("status", "running");
            if (Array.isArray(runningCamps)) {
              for (const row of runningCamps) {
                const name = String((row as { instance_name?: string | null })?.instance_name || "").trim();
                if (name) coldFound.add(name);
              }
            }
          } catch {}
          try {
            const fq = supabaseAdmin
              .from("followup_campaigns")
              .select("instance_name")
              .eq("client_id", clientId) as unknown as {
                in?: (col: string, vals: string[]) => Promise<{ data?: Array<{ instance_name?: string | null }> | null }>;
                eq?: (col: string, val: string) => Promise<{ data?: Array<{ instance_name?: string | null }> | null }>;
              };
            const followupRes =
              typeof fq?.in === "function"
                ? await fq.in("status", ["running", "active"])
                : typeof fq?.eq === "function"
                  ? await fq.eq("status", "running")
                  : { data: [] };
            const runningFollowups = followupRes?.data;
            if (Array.isArray(runningFollowups)) {
              for (const row of runningFollowups) {
                const name = String((row as { instance_name?: string | null })?.instance_name || "").trim();
                if (name) followupFound.add(name);
              }
            }
          } catch {}
          runningColdInstances = Array.from(coldFound);
          runningFollowupInstances = Array.from(followupFound);
          runningInstances = Array.from(new Set([...runningColdInstances, ...runningFollowupInstances]));
          return runningInstances;
        };

        const applyCampaignFilter = (
          chips: WarmupConfig[]
        ): { eligible: WarmupConfig[]; skipped: WarmupConfig[] } => {
          if (runningInstances.length === 0) {
            return { eligible: [...chips], skipped: [] };
          }
          const eligible: WarmupConfig[] = [];
          const skipped: WarmupConfig[] = [];
          for (const cfg of chips) {
            const effectiveRunning = buildEffectiveRunningInstancesForChip(
              cfg,
              runningColdInstances,
              runningFollowupInstances
            );
            const res = filterChipsWithoutActiveCampaign([cfg], effectiveRunning);
            if (res.skipped.length > 0) skipped.push(cfg);
            else eligible.push(cfg);
          }
          return { eligible, skipped };
        };

        let _mmzapWorkerConfigured: boolean | null = null;
        const checkMmzapConfiguredAsync = async (): Promise<boolean> => {
          if (_mmzapWorkerConfigured === null) {
            _mmzapWorkerConfigured = await ensureMmzapWorkerConfigured().catch(() =>
              isMmzapWorkerConfigured()
            );
          }
          return _mmzapWorkerConfigured;
        };

        const runMmzapWithCampaignExclusion = async (
          candidateChips: WarmupConfig[]
        ): Promise<{ excludedByCampaign: Set<string> }> => {
          const workerConfigured = await checkMmzapConfiguredAsync();
          const hasMmzapActivity =
            workerConfigured ||
            candidateChips.some(
              (c) => Boolean(c.mmzap_browser_enabled) || c.mmzap_browser_status === "running"
            );

          if (!hasMmzapActivity) {
            return { excludedByCampaign: new Set() };
          }

          await loadRunningCampaignInstances();
          const campaignSplit = applyCampaignFilter(candidateChips);
          const excludedByCampaign = new Set(
            campaignSplit.skipped.map((c) => c.instance_name.trim().toLowerCase())
          );

          // Se qualquer chip com campanha rodando estiver com MMZap "running", encerra imediatamente
          for (const campChip of campaignSplit.skipped) {
            if (campChip.mmzap_browser_status === "running") {
              await stopMmzapSessionForChip(clientId, campChip.instance_name, "campaign_active").catch(
                () => null
              );
              campChip.mmzap_browser_status = "idle";
              campChip.mmzap_last_shift_ended_at = nowIso;
            }
          }

          if (campaignSplit.eligible.length > 0) {
            await tickMmzapBrowserOrchestrator({
              clientId,
              configs: campaignSplit.eligible,
              connectedInstanceNames: new Set(campaignSplit.eligible.map((c) => c.instance_name)),
              activeCampaignInstances: new Set(runningInstances),
              nowMs,
            }).catch(() => null);
          }

          return { excludedByCampaign };
        };

        const isTestEnv = process.env.VITEST === "true" || process.env.NODE_ENV === "test";

        // Se temos apenas 1 chip: aquece via Rede de Âncoras Reais, grupos da colmeia, MMZap e Status (dentro do horário)
        if (nonQuarantined.length < 2) {
          const soleChip = nonQuarantined[0];
          if (!soleChip) continue;

          const soleWin = getEffectiveOperatingWindow(soleChip, now, isTestEnv);
          if (!isWithinOperatingHours(soleWin.start, soleWin.end)) {
            continue;
          }

          if (!(await isClientActiveCached(clientId))) {
            continue;
          }

          const { excludedByCampaign } = await runMmzapWithCampaignExclusion(nonQuarantined);
          if (excludedByCampaign.has(soleChip.instance_name.trim().toLowerCase())) {
            continue;
          }
          if (!runningCampaignsLoaded) {
            await loadRunningCampaignInstances();
            if (applyCampaignFilter([soleChip]).skipped.length > 0) {
              continue;
            }
          }

          // C5: Exclusão total Evolution quando MMZap estiver em execução neste chip
          if (soleChip.mmzap_browser_status === "running") {
            continue;
          }

          // A1 + C5: Hidratação e sincronização de grupos somente em horário comercial e fora de sessão MMZap
          if (!soleChip.profile_hydrated) {
            hydrateChipProfile(clientId, soleChip.instance_name).catch(() => {});
          }

          await ensureWarmupClusterProxies(clientId, [soleChip]);

          scheduleGroupSync(clientId);

          await loadMetaChipState(clientId, soleChip.instance_name, {
            config: soleChip,
            connectionStatus: statusByInstance.get(soleChip.instance_name),
            nowMs,
          }).catch(() => null);
          await runShadowbanCanaryProbeIfNeeded({ clientId, cfg: soleChip, nowMs });

          const activeAnchors = await listAnchorContacts(clientId).catch(() => []);
          const activeAnchorPhones = activeAnchors
            .filter((a) => a.active && a.phone.replace(/\D/g, "").length >= 10)
            .map((a) => a.phone.replace(/\D/g, ""));

          // Publica Status apenas se houver >= 1 âncora ativo (C1: nunca passa peerPhones vazio)
          if (soleChip.enable_status_posts !== false && activeAnchorPhones.length > 0) {
            await runIsolatedStatusPost({
              clientId,
              senderConfig: soleChip,
              peerPhones: activeAnchorPhones,
            });
          }

          // Meta-Aware: Chip único aquece proativamente via Rede de Âncoras Reais sem starvation!
          if (
            activeAnchorPhones.length > 0 &&
            (soleChip.sent_today || 0) + (soleChip.external_mmzap_sent_today || 0) <
              effectiveTargetWithContext(soleChip, now) &&
            isChipWithinHourlyPace(soleChip, nowMs)
          ) {
            const soleBudget = await getGovernorBudgetSnapshot(
              clientId,
              soleChip.instance_name,
              nowMs
            ).catch(() => null);
            const anchorSent = await tryExecuteAnchorWarmupTurn({
              clientId,
              chip: soleChip,
              nowMs,
              consumeMaintenance: Boolean(soleBudget && soleBudget.maintenanceDue > 0),
            });
            if (anchorSent) {
              exchangesCount++;
            }
          }

          if (activeAnchorPhones.length === 0) {
            const lastWarn = _lastWarningLogged[clientId] || 0;
            if (nowMs - lastWarn > 4 * 60 * 60 * 1000) {
              _lastWarningLogged[clientId] = nowMs;
              await logWarmupAction({
                client_id: clientId,
                sender_instance: soleChip.instance_name,
                receiver_instance: "grupos_colmeia",
                message_text:
                  "ℹ️ Chip único ativo: aquecendo passivamente via grupos da colmeia. Cadastre contatos Âncora ou mantenha ao menos 2 chips para trocas 1x1.",
                action_type: "system",
              });
            }
          }
          continue;
        }

        // Pré-filtra pelo ritmo em RAM ANTES de consultar campanhas/MMZap/Meta (preserva early-exit em teto atingido)
        let availableChips = nonQuarantined.filter(
          (c) =>
            c.mmzap_browser_status !== "running" &&
            (c.sent_today || 0) + (c.external_mmzap_sent_today || 0) <
              effectiveTargetWithContext(c, now) &&
            isChipWithinHourlyPace(c, nowMs)
        );
        const hasExplicitMmzapInterest = nonQuarantined.some(
          (c) => Boolean(c.mmzap_browser_enabled) || c.mmzap_browser_status === "running"
        );

        if (availableChips.length === 0 && !hasExplicitMmzapInterest) {
          continue;
        }

        // A1: Verifica plano ativo do tenant ANTES de MMZap, hidratação de perfil ou sync de grupos
        if (!(await isClientActiveCached(clientId))) {
          continue;
        }

        // Orquestrador MMZap com exclusão mútua estrita contra campanhas ativas (C5 async check)
        await runMmzapWithCampaignExclusion(nonQuarantined);

        // C5: Qualquer chip com MMZap rodando fica totalmente bloqueado para ações Evolution neste tick
        const evolutionChips = nonQuarantined.filter((c) => c.mmzap_browser_status !== "running");

        // A1 + C5: Hidratação de perfil e sincronização de grupos apenas em horário operacional para chips fora do MMZap
        const chipsInOperatingHours = evolutionChips.filter((c) => {
          const w = getEffectiveOperatingWindow(c, now, isTestEnv);
          return isWithinOperatingHours(w.start, w.end);
        });
        for (const cfg of chipsInOperatingHours) {
          if (!cfg.profile_hydrated) {
            hydrateChipProfile(clientId, cfg.instance_name).catch(() => {});
          }
        }
        if (chipsInOperatingHours.length > 0) {
          scheduleGroupSync(clientId);
        }

        availableChips = evolutionChips.filter(
          (c) =>
            (c.sent_today || 0) + (c.external_mmzap_sent_today || 0) <
              effectiveTargetWithContext(c, now) &&
            isChipWithinHourlyPace(c, nowMs)
        );
        if (availableChips.length === 0) {
          continue;
        }

        await ensureWarmupClusterProxies(clientId, availableChips);

        // Identifica chips em Retomada Suave (50% da meta por 24h pós-hiato >= 48h ou quarentena)
        const softRecoverySet = new Set<string>();
        try {
          const phoneMemMap = await readPhoneMemoryMap(clientId);
          for (const chip of evolutionChips) {
            const pKey = canonicalBrazilPhoneKey(chip.phone_number);
            const memEntry =
              (pKey && phoneMemMap[pKey]) ||
              Object.values(phoneMemMap).find((e) => e.lastInstanceName === chip.instance_name);
            if (isChipInSoftRecovery(chip, memEntry, nowMs)) {
              softRecoverySet.add(chip.instance_name);
            }
          }
        } catch {}

        await hydrateWarmupHourlyCountsIfNeeded(clientId, nowMs);
        availableChips = evolutionChips.filter((c) => {
          const inSoft = softRecoverySet.has(c.instance_name);
          return (
            (c.sent_today || 0) + (c.external_mmzap_sent_today || 0) <
              effectiveTargetWithContext(c, now, inSoft) &&
            isChipWithinHourlyPace(c, nowMs, inSoft)
          );
        });
        if (availableChips.length === 0) {
          continue;
        }

        // C2 + C3: Não pausa aquecimento por campanha fixa presa em berçário/rehab/<S5;
        // exclui apenas chips realmente elegíveis com campanha/followup ativo.
        await loadRunningCampaignInstances();

        if (runningInstances.length > 0) {
          const availSplit = applyCampaignFilter(availableChips);
          availableChips = availSplit.eligible;
          nonQuarantined = applyCampaignFilter(evolutionChips).eligible;
          for (const skippedChip of availSplit.skipped) {
            const warnKey = `${clientId}:${skippedChip.instance_name}`;
            const prevWarnAt = _lastCampaignSkipWarnAt.get(warnKey) || 0;
            if (nowMs - prevWarnAt >= CAMPAIGN_SKIP_WARN_COOLDOWN_MS) {
              _lastCampaignSkipWarnAt.set(warnKey, nowMs);
              pruneMapToLimit(_lastCampaignSkipWarnAt, 2000);
              await logWarmupAction({
                client_id: clientId,
                sender_instance: skippedChip.instance_name,
                receiver_instance: "campaign_guard",
                message_text: `⏸️ Aquecimento pausado temporariamente para ${skippedChip.instance_name} enquanto há disparo ativo em andamento.`,
                action_type: "system",
              });
            }
          }
          if (availableChips.length === 0) {
            continue;
          }
        } else {
          nonQuarantined = evolutionChips;
        }

        // Hidratação Meta FSM + Sonda Canário + Orçamento de Diluição 4:1 + Âncoras Reais
        const hasAvailableWithinHours = availableChips.some((c) => {
          const w = getEffectiveOperatingWindow(c, now, isTestEnv);
          return isWithinOperatingHours(w.start, w.end);
        });
        const maintenanceDueSet = new Set<string>();
        let activeAnchorPhones: string[] = [];

        if (hasAvailableWithinHours) {
          const activeAnchors = await listAnchorContacts(clientId).catch(() => []);
          activeAnchorPhones = activeAnchors
            .filter((a) => a.active && a.phone.replace(/\D/g, "").length >= 10)
            .map((a) => a.phone.replace(/\D/g, ""));

          for (const cfg of availableChips) {
            const w = getEffectiveOperatingWindow(cfg, now, isTestEnv);
            if (!isWithinOperatingHours(w.start, w.end)) continue;

            await loadMetaChipState(clientId, cfg.instance_name, {
              config: cfg,
              connectionStatus: statusByInstance.get(cfg.instance_name),
              nowMs,
            }).catch(() => null);

            if (!isTestEnv) {
              await runShadowbanCanaryProbeIfNeeded({ clientId, cfg, nowMs });
            }

            const chipBudget = await getGovernorBudgetSnapshot(
              clientId,
              cfg.instance_name,
              nowMs
            ).catch(() => null);
            if (chipBudget && chipBudget.maintenanceDue > 0) {
              maintenanceDueSet.add(cfg.instance_name);
            }
          }
        }

        // 3. Consolida conversas ativas duplicadas do mesmo par e limpa conversas zumbis (> 12h sem atualizar)
        let activePairs = new Set<string>();
        try {
          const { data: activeAll } = await supabaseAdmin
            .from("whatsapp_warmup_conversations")
            .select("id, instance_a, instance_b")
            .eq("client_id", clientId)
            .eq("status", "active")
            .order("created_at", { ascending: true });

          const keptPairs = new Set<string>();
          const duplicateIds: string[] = [];
          for (const conv of activeAll || []) {
            const pairKey = [conv.instance_a, conv.instance_b].filter(Boolean).sort().join("::");
            if (!pairKey) continue;
            if (keptPairs.has(pairKey)) duplicateIds.push(conv.id);
            else keptPairs.add(pairKey);
          }

          // Reap opcional de conversas zumbis > 12h (somente quando o client Postgres suportar .lt)
          try {
            const cutoff12hIso = new Date(nowMs - 12 * 60 * 60 * 1000).toISOString();
            const qZombie = supabaseAdmin
              .from("whatsapp_warmup_conversations")
              .select("id, instance_a, instance_b")
              .eq("client_id", clientId)
              .eq("status", "active") as unknown as {
                lt?: (col: string, val: string) => Promise<{ data?: Array<{ id: string; instance_a?: string; instance_b?: string }> | null }>;
              };
            if (typeof qZombie?.lt === "function") {
              const { data: zombies } = await qZombie.lt("updated_at", cutoff12hIso);
              for (const z of zombies || []) {
                if (z?.id && !duplicateIds.includes(z.id)) {
                  duplicateIds.push(z.id);
                  const zKey = [z.instance_a, z.instance_b].filter(Boolean).sort().join("::");
                  if (zKey) keptPairs.delete(zKey);
                }
              }
            }
          } catch {}

          if (duplicateIds.length > 0) {
            await supabaseAdmin
              .from("whatsapp_warmup_conversations")
              .update({ status: "finished", updated_at: nowIso })
              .in("id", duplicateIds);
          }

          activePairs = keptPairs;
        } catch {}

        // 4. Processa conversas ativas pendentes em paralelo com limite escalável por quantidade N de chips
        const dynamicDueLimit = Math.min(Math.max(6, availableChips.length), 30);
        const { data: dueConvs } = await supabaseAdmin
          .from("whatsapp_warmup_conversations")
          .select("*")
          .eq("client_id", clientId)
          .eq("status", "active")
          .lte("next_turn_at", nowIso)
          .order("next_turn_at", { ascending: true })
          .limit(dynamicDueLimit);

        const busyChips = new Set<string>(
          configs
            .filter((c) => c.mmzap_browser_status === "running")
            .map((c) => c.instance_name)
        );
        const sentThisTick = new Map<string, number>();

        if (dueConvs && dueConvs.length > 0) {
          const runnableDue: Array<{
            activeConv: WarmupConversation;
            instA: WarmupConfig;
            instB: WarmupConfig;
            senderCfg: WarmupConfig;
            receiverCfg: WarmupConfig;
          }> = [];
          const staleOrCappedIds: string[] = [];

          for (const activeConv of dueConvs as WarmupConversation[]) {
            if (
              activeConv.updated_at &&
              nowMs - new Date(activeConv.updated_at).getTime() > 12 * 60 * 60 * 1000
            ) {
              staleOrCappedIds.push(activeConv.id);
              continue;
            }

            const instA = nonQuarantined.find((c) => c.instance_name === activeConv.instance_a);
            const instB = nonQuarantined.find((c) => c.instance_name === activeConv.instance_b);
            if (!instA || !instB) continue;

            busyChips.add(instA.instance_name);
            busyChips.add(instB.instance_name);

            const senderCfg = activeConv.last_sender === instA.instance_name ? instB : instA;
            const receiverCfg = senderCfg.instance_name === instA.instance_name ? instB : instA;
            const inSoft = softRecoverySet.has(senderCfg.instance_name);

            if (
              senderCfg.mmzap_browser_status === "running" ||
              receiverCfg.mmzap_browser_status === "running" ||
              (senderCfg.sent_today || 0) + (senderCfg.external_mmzap_sent_today || 0) >=
                effectiveTargetWithContext(senderCfg, now, inSoft)
            ) {
              staleOrCappedIds.push(activeConv.id);
              continue;
            }

            if (
              (sentThisTick.get(senderCfg.instance_name) || 0) >= MAX_TURNS_PER_CHIP_PER_TICK ||
              !isChipWithinHourlyPace(senderCfg, nowMs, inSoft)
            ) {
              continue;
            }

            const win = getEffectiveOperatingWindow(senderCfg, now, isTestEnv);
            if (!isWithinOperatingHours(win.start, win.end)) {
              continue;
            }

            // Garante que dois turnos concorrentes no mesmo tick não usem o mesmo chip
            if (
              runnableDue.some(
                (t) =>
                  t.instA.instance_name === instA.instance_name ||
                  t.instA.instance_name === instB.instance_name ||
                  t.instB.instance_name === instA.instance_name ||
                  t.instB.instance_name === instB.instance_name
              )
            ) {
              continue;
            }

            sentThisTick.set(senderCfg.instance_name, (sentThisTick.get(senderCfg.instance_name) || 0) + 1);
            runnableDue.push({ activeConv, instA, instB, senderCfg, receiverCfg });
          }

          if (staleOrCappedIds.length > 0) {
            await supabaseAdmin
              .from("whatsapp_warmup_conversations")
              .update({ status: "finished", updated_at: nowIso })
              .in("id", staleOrCappedIds);
          }

          if (runnableDue.length > 0) {
            await mapWithConcurrency(runnableDue, 4, async (task, idx) => {
              // Dessincroniza o segundo exato do disparo (quebra metrônomo :10/:11 entre múltiplos pares)
              if (!isTestEnv) {
                const microJitterMs = Math.floor(Math.random() * 4500) + idx * 350;
                await new Promise((r) => setTimeout(r, Math.min(microJitterMs, 6500)));
              }

              const receiverDigits = task.receiverCfg.phone_number?.replace(/\D/g, "") || "";
              const slot = await reserveOutboundSlot({
                clientId,
                instanceName: task.senderCfg.instance_name,
                kind: "warmup_1x1",
                remoteJid: receiverDigits ? `${receiverDigits}@s.whatsapp.net` : undefined,
                nowMs,
              }).catch(() => null);
              if (slot && !slot.granted) return;

              try {
                const turnRes = await executeWarmupTurn({
                  clientId,
                  senderConfig: task.senderCfg,
                  receiverConfig: task.receiverCfg,
                  conversation: task.activeConv,
                });
                if (turnRes.success) {
                  exchangesCount++;
                  task.senderCfg.sent_today = turnRes.senderSentToday ?? (task.senderCfg.sent_today || 0) + 1;
                  task.receiverCfg.received_today =
                    turnRes.receiverReceivedToday ?? (task.receiverCfg.received_today || 0) + 1;
                  recordChipHourSend(task.senderCfg.instance_name, nowMs);

                  if (maintenanceDueSet.has(task.senderCfg.instance_name)) {
                    await consumeMaintenanceDue(clientId, task.senderCfg.instance_name, 1, nowMs).catch(
                      () => null
                    );
                    maintenanceDueSet.delete(task.senderCfg.instance_name);
                  }

                  if ((task.activeConv.turn_count || 0) + 1 >= (task.activeConv.max_turns || 6)) {
                    const pairKey = [task.instA.instance_name, task.instB.instance_name].sort().join("::");
                    const cooldownSec = calculateInterConversationCooldownSec(
                      Math.min(task.instA.stage || 1, task.instB.stage || 1)
                    );
                    pruneMapToLimit(_pairCooldownUntil, 3000);
                    _pairCooldownUntil.set(pairKey, nowMs + cooldownSec * 1000);
                  }
                }
              } finally {
                slot?.release();
              }
            });
          }
        }

        // 4.5 Diluição 4:1 prioritária via Rede de Âncoras Reais para chips ociosos com maintenanceDue > 0
        if (activeAnchorPhones.length > 0) {
          for (const chip of availableChips) {
            if (!maintenanceDueSet.has(chip.instance_name)) continue;
            if (busyChips.has(chip.instance_name) || sentThisTick.has(chip.instance_name)) continue;
            const win = getEffectiveOperatingWindow(chip, now, isTestEnv);
            if (!isWithinOperatingHours(win.start, win.end)) continue;

            const anchorOk = await tryExecuteAnchorWarmupTurn({
              clientId,
              chip,
              nowMs,
              consumeMaintenance: true,
            });
            if (anchorOk) {
              exchangesCount++;
              sentThisTick.set(chip.instance_name, 1);
              busyChips.add(chip.instance_name);
              maintenanceDueSet.delete(chip.instance_name);
            }
          }
        }

        // 5. Se houver chips ociosos disponíveis, cria novas conversas em malha escalável (Mesh Swarm Assimétrico N-Chips)
        const idleChips = availableChips.filter(
          (c) => !busyChips.has(c.instance_name) && !sentThisTick.has(c.instance_name)
        );
        const orderedIdleChips =
          maintenanceDueSet.size > 0
            ? [...idleChips].sort(
                (a, b) =>
                  (maintenanceDueSet.has(b.instance_name) ? 1 : 0) -
                  (maintenanceDueSet.has(a.instance_name) ? 1 : 0)
              )
            : idleChips;

        const maxNewPairs = Math.min(Math.max(1, Math.floor(orderedIdleChips.length / 2)), 20);
        const pickedPairs = selectAsymmetricWarmupPairs(orderedIdleChips, activePairs, maxNewPairs, nowMs);

        if (pickedPairs.length > 0) {
          await mapWithConcurrency(pickedPairs, 4, async ({ initiator, partner }, idx) => {
            const win = getEffectiveOperatingWindow(initiator, now, isTestEnv);
            const scheduleDecision = isTestEnv
              ? {
                  allowed: isWithinOperatingHours(win.start, win.end),
                  inLunchLull: false,
                }
              : getOrganicScheduleDecision(initiator.instance_name, win.start, win.end, now);

            // Durante a pausa orgânica do almoço/jantar, reduz em 65% o início de novas conversas
            const skipForLunch = scheduleDecision.inLunchLull && Math.random() < 0.65;
            if (!scheduleDecision.allowed || skipForLunch) return;

            if (!isTestEnv) {
              const microJitterMs = Math.floor(Math.random() * 5000) + idx * 400;
              await new Promise((r) => setTimeout(r, Math.min(microJitterMs, 7000)));
            }

            const partnerDigits = partner.phone_number?.replace(/\D/g, "") || "";
            const slot = await reserveOutboundSlot({
              clientId,
              instanceName: initiator.instance_name,
              kind: "warmup_1x1",
              remoteJid: partnerDigits ? `${partnerDigits}@s.whatsapp.net` : undefined,
              nowMs,
            }).catch(() => null);
            if (slot && !slot.granted) return;

            try {
              const effectiveTheme = pickEffectiveConversationTheme(initiator.ai_theme);
              const maxTurns = Math.floor(Math.random() * 4) + 4; // 4 a 7 turnos

              const { data: newConvData, error: convErr } = await supabaseAdmin
                .from("whatsapp_warmup_conversations")
                .insert({
                  client_id: clientId,
                  instance_a: initiator.instance_name,
                  instance_b: partner.instance_name,
                  topic: effectiveTheme,
                  history: [],
                  turn_count: 0,
                  max_turns: maxTurns,
                  status: "active",
                  next_turn_at: nowIso,
                })
                .select()
                .single();

              if (!convErr && newConvData) {
                const turnRes = await executeWarmupTurn({
                  clientId,
                  senderConfig: initiator,
                  receiverConfig: partner,
                  conversation: newConvData as WarmupConversation,
                });
                if (turnRes.success) {
                  exchangesCount++;
                  initiator.sent_today = turnRes.senderSentToday ?? (initiator.sent_today || 0) + 1;
                  partner.received_today = turnRes.receiverReceivedToday ?? (partner.received_today || 0) + 1;
                  sentThisTick.set(initiator.instance_name, 1);
                  recordChipHourSend(initiator.instance_name, nowMs);

                  if (maintenanceDueSet.has(initiator.instance_name)) {
                    await consumeMaintenanceDue(clientId, initiator.instance_name, 1, nowMs).catch(
                      () => null
                    );
                    maintenanceDueSet.delete(initiator.instance_name);
                  }
                }
              }
            } finally {
              slot?.release();
            }
          });
        }

        // 5.5 Rede de Âncoras Reais para chips excedentes/ímpares no multi-chip (diversidade de grafo externo)
        if (activeAnchorPhones.length > 0 && !isTestEnv) {
          const leftoverIdle = orderedIdleChips.filter(
            (c) =>
              !sentThisTick.has(c.instance_name) &&
              !busyChips.has(c.instance_name) &&
              c.mmzap_browser_status !== "running"
          );
          if (leftoverIdle.length > 0) {
            const candidate = leftoverIdle[0];
            const w = getEffectiveOperatingWindow(candidate, now, false);
            if (isWithinOperatingHours(w.start, w.end)) {
              const sentExtraAnchor = await tryExecuteAnchorWarmupTurn({
                clientId,
                chip: candidate,
                nowMs,
                consumeMaintenance: maintenanceDueSet.has(candidate.instance_name),
              });
              if (sentExtraAnchor) {
                exchangesCount++;
                sentThisTick.set(candidate.instance_name, 1);
              }
            }
          }
        }

        // 6. Rotina isolada de Stories (Status): roda apenas em chips ociosos (fora do MMZap) com >= 1 peer/âncora
        if (!isTestEnv) {
          const peerPhoneSet = new Set<string>(activeAnchorPhones);
          for (const c of nonQuarantined) {
            const digits = c.phone_number?.replace(/\D/g, "");
            if (digits && digits.length >= 10) peerPhoneSet.add(digits);
          }
          const allPeerPhones = Array.from(peerPhoneSet);

          const statusDueChips = nonQuarantined
            .filter((c) => {
              if (
                c.mmzap_browser_status === "running" ||
                sentThisTick.has(c.instance_name) ||
                c.enable_status_posts === false
              ) {
                return false;
              }
              const win = getEffectiveOperatingWindow(c, now, false);
              if (!isWithinOperatingHours(win.start, win.end)) return false;
              return (
                !c.last_status_post_at ||
                nowMs - new Date(c.last_status_post_at).getTime() > 24 * 60 * 60 * 1000
              );
            })
            .slice(0, 2);

          if (statusDueChips.length > 0) {
            await mapWithConcurrency(statusDueChips, 2, async (cfg) => {
              const cleanSelf = cfg.phone_number?.replace(/\D/g, "");
              const peers = allPeerPhones.filter((p) => p !== cleanSelf);
              if (peers.length === 0) return;
              await runIsolatedStatusPost({
                clientId,
                senderConfig: cfg,
                peerPhones: peers,
              });
            });
          }
        }

        if (!isTestEnv) {
          void maybeSendDailyWarmupOwnerSummary(clientId, { now }).catch(() => {});
        }
      } catch (tenantErr) {
        const message = tenantErr instanceof Error ? tenantErr.message : String(tenantErr);
        console.error(`[WarmupWorker] Falha no tenant ${clientId}:`, message);
      } finally {
        await releaseWarmupTickLock(clientId, lockOwner);
      }
    }
  } catch (err: any) {
    console.error("[WarmupWorker] Erro no tick do worker:", err.message);
  }

  return { processedTenants, exchangesCount };
}

/**
 * Disparo manual imediato de teste entre 2 chips.
 */
export async function triggerManualWarmup(
  clientId: string,
  instanceA: string,
  instanceB: string,
  forceStatusPost: boolean = false
): Promise<{ success: boolean; message: string; error?: string }> {
  const { data: configs } = await supabaseAdmin
    .from("whatsapp_warmup_configs")
    .select("*")
    .eq("client_id", clientId)
    .in("instance_name", [instanceA, instanceB]);

  const cfgA = configs?.find((c) => c.instance_name === instanceA);
  const cfgB = configs?.find((c) => c.instance_name === instanceB);

  const defaultCfg = (inst: string): WarmupConfig => ({
    client_id: clientId,
    instance_name: inst,
    enabled: true,
    stage: 2,
    stage_auto_progress: true,
    days_active: 1,
    consecutive_successful_days: 1,
    health_score: 100,
    is_quarantined: false,
    daily_target: 25,
    sent_today: 0,
    received_today: 0,
    error_count_today: 0,
    min_interval_seconds: 60,
    max_interval_seconds: 180,
    min_typing_seconds: 3,
    max_typing_seconds: 8,
    allowed_start_hour: 0,
    allowed_end_hour: 24,
    ai_model: "fallback",
    ai_theme: "dia_a_dia",
    enable_typing: true,
    enable_blue_ticks: true,
    enable_reactions: true,
    enable_audio: true,
    enable_vcard: true,
    enable_status_posts: true,
    continuous_warmup: true,
  });

  const finalA: WarmupConfig = cfgA || defaultCfg(instanceA);
  const finalB: WarmupConfig = cfgB || defaultCfg(instanceB);

  const syntheticConv: WarmupConversation = {
    id: `manual_${Date.now()}`,
    client_id: clientId,
    instance_a: instanceA,
    instance_b: instanceB,
    topic: pickEffectiveConversationTheme(finalA.ai_theme),
    history: [],
    turn_count: 0,
    max_turns: 4,
    status: "active",
    next_turn_at: new Date().toISOString(),
  };

  const res = await executeWarmupTurn({
    clientId,
    senderConfig: finalA,
    receiverConfig: finalB,
    conversation: syntheticConv,
    isManualTrigger: true,
    forceStatusPost,
  });

  if (!res.success) {
    return {
      success: false,
      message: `Falha no teste: ${res.error || "Desconhecido"}`,
      error: res.error,
    };
  }

  return {
    success: true,
    message: `Mensagem enviada com sucesso de ${instanceA} para ${instanceB}: "${res.messageText}"`,
  };
}

/**
 * Disparo mútuo simultâneo: Chip A envia para Chip B e Chip B responde para Chip A,
 * ativando todas as funcionalidades automáticas de aquecimento bilateral de 2026.
 */
export async function triggerMutualWarmup(
  clientId: string,
  instanceA: string,
  instanceB: string,
  forceStatusPost: boolean = false
): Promise<{ success: boolean; message: string; details?: { turnA: string; turnB: string }; error?: string }> {
  const { data: configs } = await supabaseAdmin
    .from("whatsapp_warmup_configs")
    .select("*")
    .eq("client_id", clientId)
    .in("instance_name", [instanceA, instanceB]);

  const cfgA = configs?.find((c) => c.instance_name === instanceA);
  const cfgB = configs?.find((c) => c.instance_name === instanceB);

  const defaultCfg = (inst: string): WarmupConfig => ({
    client_id: clientId,
    instance_name: inst,
    enabled: true,
    stage: 2,
    stage_auto_progress: true,
    days_active: 1,
    consecutive_successful_days: 1,
    health_score: 100,
    is_quarantined: false,
    daily_target: 25,
    sent_today: 0,
    received_today: 0,
    error_count_today: 0,
    min_interval_seconds: 60,
    max_interval_seconds: 180,
    min_typing_seconds: 3,
    max_typing_seconds: 8,
    allowed_start_hour: 0,
    allowed_end_hour: 24,
    ai_model: "fallback",
    ai_theme: "dia_a_dia",
    enable_typing: true,
    enable_blue_ticks: true,
    enable_reactions: true,
    enable_audio: true,
    enable_vcard: true,
    enable_status_posts: true,
    continuous_warmup: true,
  });

  const finalA: WarmupConfig = cfgA || defaultCfg(instanceA);
  const finalB: WarmupConfig = cfgB || defaultCfg(instanceB);

  // Turno 1: Chip A -> Chip B
  const convId = `mutual_${Date.now()}`;
  const conversation: WarmupConversation = {
    id: convId,
    client_id: clientId,
    instance_a: instanceA,
    instance_b: instanceB,
    topic: pickEffectiveConversationTheme(finalA.ai_theme),
    history: [],
    turn_count: 0,
    max_turns: 6,
    status: "active",
    next_turn_at: new Date().toISOString(),
  };

  const resA = await executeWarmupTurn({
    clientId,
    senderConfig: finalA,
    receiverConfig: finalB,
    conversation,
    isManualTrigger: true,
    forceStatusPost,
    forceVCard: true,
  });

  if (!resA.success) {
    return {
      success: false,
      message: `Falha no envio de ${instanceA} para ${instanceB}: ${resA.error || "Desconhecido"}`,
      error: resA.error,
    };
  }

  conversation.history.push({
    sender: instanceA,
    text: resA.messageText,
    sent_at: new Date().toISOString(),
  });
  conversation.turn_count = 1;
  conversation.last_sender = instanceA;

  // Pequena pausa humana entre mensagens mútuas (1.5s)
  await new Promise((resolve) => setTimeout(resolve, 1500));

  // Turno 2: Chip B -> Chip A (Resposta Simultânea)
  const resB = await executeWarmupTurn({
    clientId,
    senderConfig: finalB,
    receiverConfig: finalA,
    conversation,
    isManualTrigger: true,
    forceStatusPost,
    forceVCard: true,
  });

  if (!resB.success) {
    return {
      success: true,
      message: `Primeiro envio de ${instanceA} concluído, mas resposta de ${instanceB} falhou: ${resB.error}`,
      details: { turnA: resA.messageText, turnB: "" },
    };
  }

  conversation.history.push({
    sender: instanceB,
    text: resB.messageText,
    sent_at: new Date().toISOString(),
  });
  conversation.turn_count = 2;
  conversation.last_sender = instanceB;

  try {
    await supabaseAdmin
      .from("whatsapp_warmup_conversations")
      .upsert(
        {
          id: convId,
          client_id: clientId,
          instance_a: instanceA,
          instance_b: instanceB,
          topic: conversation.topic,
          history: conversation.history,
          turn_count: 2,
          max_turns: 6,
          last_sender: instanceB,
          status: "active",
          next_turn_at: new Date(Date.now() + 180 * 1000).toISOString(),
          updated_at: new Date().toISOString(),
        },
        { onConflict: "id" }
      );
  } catch {}

  await logWarmupAction({
    client_id: clientId,
    sender_instance: instanceA,
    receiver_instance: instanceB,
    message_text: `🔄 Rodada mútua concluída entre ${instanceA} e ${instanceB}. Ambos trocaram mensagens e contatos.`,
    action_type: "system",
  });

  return {
    success: true,
    message: `Aquecimento mútuo concluído! ${instanceA} enviou: "${resA.messageText}" ⇄ ${instanceB} respondeu: "${resB.messageText}".`,
    details: { turnA: resA.messageText, turnB: resB.messageText },
  };
}

/**
 * Ativa o Piloto Automático 100% autônomo entre duas instâncias,
 * preservando modelo/tema já configurados e respeitando a fase real de cada chip.
 */
export async function enablePairAutopilot(
  clientId: string,
  instanceA: string,
  instanceB: string
): Promise<{ success: boolean; message: string; error?: string }> {
  const nowIso = new Date().toISOString();

  const { data: existingRows } = await supabaseAdmin
    .from("whatsapp_warmup_configs")
    .select("*")
    .eq("client_id", clientId)
    .in("instance_name", [instanceA, instanceB]);

  const existingByInst = new Map<string, WarmupConfig>();
  for (const row of (existingRows || []) as WarmupConfig[]) {
    if (row?.instance_name) existingByInst.set(row.instance_name, row);
  }

  const nowMs = Date.now();
  const pairConfigs = [instanceA, instanceB].map((name) => {
    const prev = existingByInst.get(name);
    const realDays = calculateElapsedDaysFromCreatedAt(prev?.created_at, nowIso);
    const effectiveDays =
      prev?.days_active && realDays !== null
        ? Math.min(prev.days_active, realDays)
        : (prev?.days_active ?? 1);
    const maxStage = getMaxStageForDaysActive(effectiveDays);
    const prevStage = Math.max(1, Math.min(4, Number(prev?.stage || 1))) as WarmupStage;
    const stage: WarmupStage = (Math.min(prevStage, maxStage) || 1) as WarmupStage;
    const stageDefaults = STAGE_DEFAULTS[stage];
    const hasActiveQuarantine = Boolean(
      prev?.is_quarantined &&
        (!prev.quarantine_until || new Date(prev.quarantine_until).getTime() > nowMs)
    );

    return {
      client_id: clientId,
      instance_name: name,
      enabled: true,
      stage,
      daily_target: stageDefaults.dailyTarget,
      stage_auto_progress: true,
      enable_vcard: true,
      enable_audio: true,
      enable_blue_ticks: true,
      enable_reactions: true,
      enable_status_posts: true,
      continuous_warmup: true,
      is_quarantined: hasActiveQuarantine,
      quarantine_reason: hasActiveQuarantine ? (prev?.quarantine_reason ?? null) : null,
      min_interval_seconds: stageDefaults.minInterval,
      max_interval_seconds: stageDefaults.maxInterval,
      min_typing_seconds: prev?.min_typing_seconds || 3,
      max_typing_seconds: prev?.max_typing_seconds || 8,
      allowed_start_hour: prev?.allowed_start_hour ?? 8,
      allowed_end_hour: prev?.allowed_end_hour ?? 21,
      ai_model: prev?.ai_model || "fallback",
      ai_theme: prev?.ai_theme || "dia_a_dia",
      updated_at: nowIso,
    };
  });

  for (const cfg of pairConfigs) {
    try {
      await supabaseAdmin
        .from("whatsapp_warmup_configs")
        .upsert(cfg, { onConflict: "client_id,instance_name" });
    } catch {}
  }

  try {
    await supabaseAdmin
      .from("whatsapp_warmup_conversations")
      .insert({
        client_id: clientId,
        instance_a: instanceA,
        instance_b: instanceB,
        topic: pickEffectiveConversationTheme(pairConfigs[0]?.ai_theme),
        history: [],
        turn_count: 0,
        max_turns: 6,
        status: "active",
        next_turn_at: nowIso,
        created_at: nowIso,
        updated_at: nowIso,
      });
  } catch {}

  await logWarmupAction({
    client_id: clientId,
    sender_instance: instanceA,
    receiver_instance: instanceB,
    message_text: `🚀 Piloto Automático Mútuo ATIVADO para ${instanceA} ⇄ ${instanceB}. Ambos aquecem sozinhos com todas as proteções anti-ban.`,
    action_type: "system",
  });

  return {
    success: true,
    message: `Piloto Automático Mútuo ativado com sucesso para ${instanceA} e ${instanceB}! Ambos estão aquecendo sozinhos 24/7 com proteção máxima.`,
  };
}

/**
 * Ativa o Piloto Automático para TODOS os chips (ou lista de chips) na Colmeia:
 * 1. Habilita todas as proteções anti-ban e modo malha aberta.
 * 2. Hidrata perfis dos chips (nome comercial, status/recado, Stories iniciais).
 * 3. Sincroniza adesão nos grupos de aquecimento cadastrados.
 * 4. Inicia conversas em malha entre os chips disponíveis.
 */
export async function enableSwarmAutopilot(
  clientId: string,
  instanceNames?: string[]
): Promise<{ success: boolean; message: string; chipsActivated: number; error?: string }> {
  try {
    let targetInstances = instanceNames || [];

    const { data: existingConfigs } = await supabaseAdmin
      .from("whatsapp_warmup_configs")
      .select("*")
      .eq("client_id", clientId);

    const existingByInst = new Map<string, WarmupConfig>();
    for (const row of (existingConfigs || []) as WarmupConfig[]) {
      if (row?.instance_name) existingByInst.set(row.instance_name, row);
    }

    if (targetInstances.length === 0 && existingConfigs && existingConfigs.length > 0) {
      targetInstances = existingConfigs.map((c: WarmupConfig) => c.instance_name);
    }

    if (targetInstances.length === 0) {
      return {
        success: false,
        chipsActivated: 0,
        message: "Nenhuma instância encontrada para ativar na colmeia.",
      };
    }

    const nowIso = new Date().toISOString();
    const nowMs = Date.now();

    for (const instName of targetInstances) {
      const prev = existingByInst.get(instName);
      const realDays = calculateElapsedDaysFromCreatedAt(prev?.created_at, nowIso);
      const effectiveDays =
        prev?.days_active && realDays !== null
          ? Math.min(prev.days_active, realDays)
          : (prev?.days_active ?? 1);
      const maxStage = getMaxStageForDaysActive(effectiveDays);
      const prevStage = Math.max(1, Math.min(4, Number(prev?.stage || 1))) as WarmupStage;
      const stage: WarmupStage = (Math.min(prevStage, maxStage) || 1) as WarmupStage;
      const stageDefaults = STAGE_DEFAULTS[stage];
      const hasActiveQuarantine = Boolean(
        prev?.is_quarantined &&
          (!prev.quarantine_until || new Date(prev.quarantine_until).getTime() > nowMs)
      );

      await supabaseAdmin
        .from("whatsapp_warmup_configs")
        .upsert(
          {
            client_id: clientId,
            instance_name: instName,
            enabled: true,
            stage,
            daily_target: stageDefaults.dailyTarget,
            swarm_active: true,
            group_auto_join: true,
            stage_auto_progress: true,
            enable_vcard: true,
            enable_audio: true,
            enable_blue_ticks: true,
            enable_reactions: true,
            enable_status_posts: true,
            continuous_warmup: true,
            is_quarantined: hasActiveQuarantine,
            quarantine_reason: hasActiveQuarantine ? (prev?.quarantine_reason ?? null) : null,
            min_interval_seconds: stageDefaults.minInterval,
            max_interval_seconds: stageDefaults.maxInterval,
            min_typing_seconds: prev?.min_typing_seconds || 3,
            max_typing_seconds: prev?.max_typing_seconds || 8,
            allowed_start_hour: prev?.allowed_start_hour ?? 8,
            allowed_end_hour: prev?.allowed_end_hour ?? 21,
            ai_model: prev?.ai_model || "fallback",
            ai_theme: prev?.ai_theme || "dia_a_dia",
            updated_at: nowIso,
          },
          { onConflict: "client_id,instance_name" }
        );

      hydrateChipProfile(clientId, instName).catch(() => {});
    }

    syncGroupMembershipForChips(clientId).catch(() => {});

    if (targetInstances.length >= 2) {
      const instA = targetInstances[0];
      const instB = targetInstances[1];
      try {
        await supabaseAdmin.from("whatsapp_warmup_conversations").insert({
          client_id: clientId,
          instance_a: instA,
          instance_b: instB,
          topic: pickEffectiveConversationTheme(existingByInst.get(instA)?.ai_theme),
          history: [],
          turn_count: 0,
          max_turns: 6,
          status: "active",
          next_turn_at: nowIso,
          created_at: nowIso,
          updated_at: nowIso,
        });
      } catch {}
    }

    await logWarmupAction({
      client_id: clientId,
      sender_instance: "swarm_orchestrator",
      receiver_instance: "colmeia",
      message_text: `🐝 Colmeia Autônoma ATIVADA para ${targetInstances.length} chips. Rede em malha e grupos ativados.`,
      action_type: "system",
    });

    return {
      success: true,
      chipsActivated: targetInstances.length,
      message: `Colmeia Autônoma ativada com sucesso para ${targetInstances.length} chip(s)! Todos estão aquecendo sozinhos com proteção máxima.`,
    };
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    return { success: false, chipsActivated: 0, message: msg, error: msg };
  }
}

/**
 * Dispara uma rodada completa de aquecimento na colmeia inteira:
 * Executa trocas mútuas entre os pares disponíveis e sincroniza grupos.
 */
export async function triggerSwarmCycle(
  clientId: string,
  instanceNames?: string[]
): Promise<{ success: boolean; message: string; roundsExecuted: number; error?: string }> {
  try {
    let targetInstances = instanceNames || [];

    if (targetInstances.length === 0) {
      const { data: configs } = await supabaseAdmin
        .from("whatsapp_warmup_configs")
        .select("instance_name")
        .eq("client_id", clientId)
        .eq("enabled", true)
        .eq("is_quarantined", false);

      if (configs && configs.length > 0) {
        targetInstances = configs.map((c) => c.instance_name);
      }
    }

    if (targetInstances.length < 2) {
      if (targetInstances.length === 1) {
        await syncGroupMembershipForChips(clientId);
        await hydrateChipProfile(clientId, targetInstances[0]);
        return {
          success: true,
          roundsExecuted: 1,
          message: `Chip ${targetInstances[0]} sincronizado com os grupos da colmeia e perfil hidratado!`,
        };
      }
      return {
        success: false,
        roundsExecuted: 0,
        message: "Necessário ao menos 1 chip ativo para rodada na colmeia.",
      };
    }

    let roundsExecuted = 0;
    for (let i = 0; i < targetInstances.length - 1; i += 2) {
      const instA = targetInstances[i];
      const instB = targetInstances[i + 1];
      const res = await triggerMutualWarmup(clientId, instA, instB);
      if (res.success) {
        roundsExecuted++;
      }
    }

    if (targetInstances.length % 2 !== 0 && targetInstances.length >= 3) {
      const last = targetInstances[targetInstances.length - 1];
      const first = targetInstances[0];
      await triggerMutualWarmup(clientId, last, first).catch(() => {});
      roundsExecuted++;
    }

    syncGroupMembershipForChips(clientId).catch(() => {});

    return {
      success: true,
      roundsExecuted,
      message: `Rodada da colmeia concluída com sucesso! ${roundsExecuted} pares interagiram mutuamente.`,
    };
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    return { success: false, roundsExecuted: 0, message: msg, error: msg };
  }
}

/**
 * Diluição Simbiótica Anti-Ban durante Prospecção Fria:
 * Quando um chip (`coldSenderInstance`) dispara mensagens frias no `campaign-worker`,
 * esta função seleciona um chip irmão conectado e saudável (`peerInstance`) para
 * iniciar uma troca bidirecional rápida (`peer -> coldSender -> peer`).
 *
 * Efeito no classificador da Meta:
 * 1. O chip de prospecção RECEBE uma mensagem (`inbound`) de um contato conhecido.
 * 2. O chip de prospecção RESPONDE (`reply_rate` sobe) e tem sua resposta lida/reagida.
 * 3. Dilui a sequência de conversas iniciadas no vácuo (Unanswered Out-Degree Spike).
 */
function isChipQuarantinedNow(cfg: Partial<WarmupConfig> | undefined, nowMs = Date.now()): boolean {
  if (!cfg?.is_quarantined) return false;
  if (!cfg.quarantine_until) return true;
  const untilMs = new Date(cfg.quarantine_until).getTime();
  return Number.isNaN(untilMs) || untilMs > nowMs;
}

export async function triggerSymbioticWarmupPulse(
  clientId: string,
  coldSenderInstance: string,
  nowMs = Date.now()
): Promise<{ triggered: boolean; peerInstance?: string; reason?: string }> {
  try {
    if (!clientId || !coldSenderInstance) {
      return { triggered: false, reason: "missing_params" };
    }

    const lastPulse = _lastSymbioticPulseAt.get(coldSenderInstance) || 0;
    if (nowMs - lastPulse < SYMBIOTIC_PULSE_COOLDOWN_MS) {
      return { triggered: false, reason: "cooldown_active" };
    }

    const [connections, { configs: configMap }] = await Promise.all([
      readTenantConnections(clientId),
      readTenantWarmupConfigs(clientId),
    ]);

    const coldCfg = configMap[coldSenderInstance];
    if (isChipQuarantinedNow(coldCfg, nowMs)) {
      return { triggered: false, reason: "cold_chip_quarantined" };
    }

    const statusByInstance = new Map(connections.map((c) => [c.instance_name, c.status]));
    const candidatePeers = Object.values(configMap)
      .filter((c) => {
        if (!c || c.instance_name === coldSenderInstance) return false;
        if (isChipQuarantinedNow(c, nowMs)) return false;
        if ((c.health_score ?? 100) < 45) return false;
        const connStatus = statusByInstance.get(c.instance_name);
        return connStatus ? isConnectedStatus(connStatus) : true;
      })
      .sort((a, b) => (b.health_score ?? 100) - (a.health_score ?? 100));

    let peerConfig: WarmupConfig | null = candidatePeers[0] || null;
    if (!peerConfig) {
      // Fallback seguro: somente conexões abertas que NÃO estão em quarentena/degradadas no configMap
      const openConnPeer = connections.find((c) => {
        if (c.instance_name === coldSenderInstance || !isConnectedStatus(c.status)) return false;
        const cfg = configMap[c.instance_name];
        return !cfg || (!isChipQuarantinedNow(cfg, nowMs) && (cfg.health_score ?? 100) >= 45);
      });
      if (!openConnPeer) {
        return { triggered: false, reason: "no_peer_available" };
      }
      peerConfig = {
        client_id: clientId,
        instance_name: openConnPeer.instance_name,
        enabled: true,
        stage: 2,
        stage_auto_progress: true,
        days_active: 4,
        consecutive_successful_days: 1,
        health_score: 100,
        is_quarantined: false,
        daily_target: 25,
        sent_today: 0,
        received_today: 0,
        error_count_today: 0,
        min_interval_seconds: 150,
        max_interval_seconds: 420,
        min_typing_seconds: 3,
        max_typing_seconds: 8,
        allowed_start_hour: 8,
        allowed_end_hour: 21,
        ai_model: "fallback",
        ai_theme: "dia_a_dia",
        enable_typing: true,
        enable_blue_ticks: true,
        enable_reactions: true,
        enable_audio: true,
        enable_vcard: true,
        enable_status_posts: true,
        continuous_warmup: true,
      };
    }

    const receiverConfig: WarmupConfig = coldCfg || {
      client_id: clientId,
      instance_name: coldSenderInstance,
      enabled: true,
      stage: 2,
      stage_auto_progress: true,
      days_active: 4,
      consecutive_successful_days: 1,
      health_score: 100,
      is_quarantined: false,
      daily_target: 25,
      sent_today: 0,
      received_today: 0,
      error_count_today: 0,
      min_interval_seconds: 150,
      max_interval_seconds: 420,
      min_typing_seconds: 3,
      max_typing_seconds: 8,
      allowed_start_hour: 8,
      allowed_end_hour: 21,
      ai_model: "fallback",
      ai_theme: "dia_a_dia",
      enable_typing: true,
      enable_blue_ticks: true,
      enable_reactions: true,
      enable_audio: true,
      enable_vcard: true,
      enable_status_posts: true,
      continuous_warmup: true,
    };

    // Agenda 1 turno assíncrono não-manual (peer -> coldSender); o retorno acontece em 3–7 min no worker,
    // eliminando rajadas síncronas de 24 segundos detectáveis por heurística anti-spam.
    const nowIso = new Date(nowMs).toISOString();
    const convId = `symbiotic_${[peerConfig.instance_name, coldSenderInstance].sort().join("_")}_${Math.floor(nowMs / (60 * 60 * 1000))}`;
    const convPayload: WarmupConversation = {
      id: convId,
      client_id: clientId,
      instance_a: peerConfig.instance_name,
      instance_b: coldSenderInstance,
      topic: pickEffectiveConversationTheme(peerConfig.ai_theme),
      history: [],
      turn_count: 0,
      max_turns: 4,
      status: "active",
      next_turn_at: new Date(nowMs + 180 * 1000).toISOString(),
    };

    try {
      await supabaseAdmin
        .from("whatsapp_warmup_conversations")
        .upsert(
          {
            ...convPayload,
            created_at: nowIso,
            updated_at: nowIso,
          },
          { onConflict: "id" }
        );
    } catch {}

    _lastSymbioticPulseAt.set(coldSenderInstance, nowMs);
    pruneMapToLimit?.(_lastSymbioticPulseAt, 2000);

    const res = await executeWarmupTurn({
      clientId,
      senderConfig: peerConfig,
      receiverConfig,
      conversation: convPayload,
      isManualTrigger: false,
    });

    if (res.success) {
      await logWarmupAction({
        client_id: clientId,
        sender_instance: peerConfig.instance_name,
        receiver_instance: coldSenderInstance,
        message_text: `🛡️ Escudo Simbiótico: turno orgânico assíncrono (${peerConfig.instance_name} → ${coldSenderInstance}) intercalado na prospecção fria.`,
        action_type: "system",
      });
    }

    return {
      triggered: res.success,
      peerInstance: peerConfig.instance_name,
      reason: res.success ? "ok" : res.error || "turn_failed",
    };
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    return { triggered: false, reason: msg };
  }
}

