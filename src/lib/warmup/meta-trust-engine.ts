/**
 * Motor MetaTrustIndex (MTI 0–100) & Máquina de Estados Autônoma (FSM) Meta-Aware.
 *
 * Modela os 4 pilares reais de reputação observados pela Meta/WhatsApp (2025/2026):
 * - InfraStability (20%): estabilidade de socket/IP BR não-datacenter/latência ACK
 * - GraphDiversity (25%): diversidade de peers únicos + arestas externas/âncoras (anti-anel fechado GNN)
 * - ReciprocityHealth (25%): I/O ratio, profundidade multi-turno, resposta fria e opt-out
 * - BehavioralEntropy (15%): coeficiente de variação temporal (CV), variedade de formatos, anti-repetição
 * - ValidAge (15%): dias válidos reais + offset calibrado pelo cohort (virgin / warm_existing / veteran)
 *
 * Persistência durável e isolada por tenant em `app_settings` (`meta_warmup_state:<clientId>`)
 * com espelhamento gracioso nas colunas de `036_meta_aware_warmup.sql` (fallback PGRST204).
 */

import { supabaseAdmin } from "@/lib/supabase_admin";
import type {
  ChipCohort,
  ChipGovernorMode,
  MetaFsmState,
  MetaTrustBreakdown,
  PreflightChecklist,
  WarmupConfig,
  WarmupStage,
} from "./warmup-types";

export const VALID_GOVERNOR_MODES = new Set<ChipGovernorMode>([
  "auto",
  "mature_s6",
  "free",
]);

export const META_STATE_SETTINGS_PREFIX = "meta_warmup_state:";
export const OUTBOUND_RAMP_STEPS = [5, 10, 18, 28, 40, 60] as const;
export const OUTBOUND_RAMP_MIN_STEP_HOURS = 48;
export const PHONE_CHECKIN_WARN_DAY = 10;
export const PHONE_CHECKIN_CRITICAL_DAY = 13;
export const PHONE_CHECKIN_LIMIT_DAY = 14;

export const COHORT_AGE_OFFSET: Record<ChipCohort, number> = {
  virgin: 0,
  warm_existing: 5,
  veteran: 12,
};

export type DefenseMetaState =
  | "D1_THROTTLED"
  | "D2_REHAB"
  | "D3_QUARANTINED"
  | "D4_RETIRED_BANNED";

export interface MetaChipState {
  instanceName: string;
  cohort: ChipCohort;
  governorMode?: ChipGovernorMode;
  governorModeUpdatedAt?: string | null;
  fsmState: MetaFsmState;
  previousProgressionState: Exclude<MetaFsmState, DefenseMetaState>;
  fsmEnteredAt: string;
  qrPairedAt: string | null;
  lastPhoneCheckinAt: string | null;
  preflight: PreflightChecklist;
  defenseUntil: string | null;
  defenseReason: string | null;
  permanentlyBanned: boolean;
  bannedAt: string | null;
  bannedReason: string | null;
  outboundRampStep: number;
  outboundRampStepSince: string | null;
  coldHistory3d: number[];
  coldSent7d: number;
  coldReplies7d: number;
  unansweredCold7d: number;
  hostileOptOuts7d: number;
  uniquePeers7d: string[];
  externalOrAnchorPeers7d: string[];
  savedAnchorPeers7d: string[];
  totalInteractions7d: number;
  inbound7d: number;
  outbound7d: number;
  avgConversationDepth7d: number;
  intervalSamplesMs: number[];
  formatCounts7d: Record<string, number>;
  duplicateTextRatio7d: number;
  validDaysActive: number;
  lastValidDayKey: string | null;
  lastIncidentAt: string | null;
  severeAlerts72h: number;
  lastSocketEventAt: string | null;
  lastAckAt: string | null;
  statusCooldownUntil: string | null;
  lastStatusConfirmedAt: string | null;
  recentTextHashes: string[];
  updatedAt: string;
}

export interface MetaStagePolicy {
  state: MetaFsmState;
  label: string;
  badge: string;
  description: string;
  allowWarmupOutbound: boolean;
  allowWarmupInboundReply: boolean;
  allowAnchorReply: boolean;
  allowAnchorInitiate: boolean;
  allowGroupJoin: boolean;
  allowGroupSend: boolean;
  allowStatusPost: boolean;
  allowVcard: boolean;
  allowMmzap: boolean;
  allowInboundCommercial: boolean;
  allowColdOutreach: boolean;
  dailyWarmupCap: number;
  minIntervalSec: number;
  maxIntervalSec: number;
  hourlyCapMultiplier: number;
}

export interface PhoneCheckinStatus {
  lastCheckinAt: string | null;
  daysSinceCheckin: number | null;
  daysRemaining: number | null;
  level: "ok" | "warning" | "critical" | "unknown";
  message: string;
}

export interface MetaTrustInput {
  config?: Partial<WarmupConfig> | null;
  chipState?: Partial<MetaChipState> | null;
  isConnected?: boolean;
  proxyForeign?: boolean;
  proxyHosting?: boolean;
  flaps24h?: number;
  avgAckMs?: number | null;
  singleTickRatio?: number;
  suspectedShadowban?: boolean;
  banCount?: number;
  nowMs?: number;
}

export interface SafeColdCapEvaluation {
  safeDailyColdCap: number;
  currentStep: number;
  nextStep: number | null;
  canAdvanceStep: boolean;
  stepBlockers: string[];
  maxAccelCap: number;
  coldReplyRate: number;
  unansweredColdRate: number;
  optOutRate: number;
}

export interface MetaFsmEvaluation {
  currentState: MetaFsmState;
  recommendedState: MetaFsmState;
  shouldTransition: boolean;
  transitionReason: string | null;
  policy: MetaStagePolicy;
  mti: MetaTrustBreakdown;
  coldCap: SafeColdCapEvaluation;
  phoneCheckin: PhoneCheckinStatus;
}

const _tenantStateQueues = new Map<string, Promise<unknown>>();
const _stateCacheByTenant = new Map<string, { loadedAt: number; map: Record<string, MetaChipState> }>();
const STATE_CACHE_TTL_MS = 10_000;

export function resetMetaTrustEngineForTests(): void {
  _stateCacheByTenant.clear();
  _tenantStateQueues.clear();
}

function enqueueTenantStateOp<T>(clientId: string, fn: () => Promise<T>): Promise<T> {
  const prev = _tenantStateQueues.get(clientId) || Promise.resolve();
  const next = prev.then(fn, fn);
  _tenantStateQueues.set(clientId, next);
  return next;
}

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, value));
}

function isConnectedStatusLocal(status?: string | null): boolean {
  if (!status) return false;
  const s = String(status).trim().toLowerCase();
  return s === "open" || s === "connected" || s === "connected_open";
}

function isPermanentBanText(text?: string | null): boolean {
  if (!text) return false;
  return /(?:^|\D)403(?:\D|$)|forbidden|permanently.?banned|d4_retired_banned|\bban(?:ned|ido|imento)?\b/i.test(
    String(text)
  );
}

export function isDefenseState(state: MetaFsmState): state is DefenseMetaState {
  return (
    state === "D1_THROTTLED" ||
    state === "D2_REHAB" ||
    state === "D3_QUARANTINED" ||
    state === "D4_RETIRED_BANNED"
  );
}

export function createDefaultPreflightChecklist(
  completed = false,
  nowIso: string = new Date().toISOString()
): PreflightChecklist {
  return {
    cleanDevice: completed,
    twoFactorEnabled: completed,
    profileComplete: completed,
    anchorsSavedInPhone: completed,
    physicalWarmup48h: completed,
    proxyApproved: completed,
    completedAt: completed ? nowIso : null,
  };
}

export function isPreflightCompleteForCohort(
  checklist: PreflightChecklist,
  cohort: ChipCohort
): boolean {
  const baseOk =
    checklist.cleanDevice &&
    checklist.twoFactorEnabled &&
    checklist.profileComplete &&
    checklist.proxyApproved;
  if (!baseOk) return false;
  if (cohort === "virgin") {
    return checklist.anchorsSavedInPhone && checklist.physicalWarmup48h;
  }
  return true;
}

export function getMetaStagePolicy(state: MetaFsmState): MetaStagePolicy {
  switch (state) {
    case "S0_PREFLIGHT":
      return {
        state,
        label: "S0 · Pré-Voo",
        badge: "🛫 Pré-Voo",
        description: "Aguarda conclusão do checklist de aparelho limpo, 2FA, perfil, âncoras e proxy BR aprovado.",
        allowWarmupOutbound: false,
        allowWarmupInboundReply: false,
        allowAnchorReply: true,
        allowAnchorInitiate: false,
        allowGroupJoin: false,
        allowGroupSend: false,
        allowStatusPost: false,
        allowVcard: false,
        allowMmzap: false,
        allowInboundCommercial: false,
        allowColdOutreach: false,
        dailyWarmupCap: 0,
        minIntervalSec: 300,
        maxIntervalSec: 600,
        hourlyCapMultiplier: 0,
      };
    case "S1_QR_QUARANTINE":
      return {
        state,
        label: "S1 · Quarentena Pós-QR",
        badge: "⏳ Quarentena QR",
        description: "Modo passivo (24–48h pós-QR): zero disparo ativo, zero entrada em grupos e zero Status. Apenas mede estabilidade do socket e responde âncoras.",
        allowWarmupOutbound: false,
        allowWarmupInboundReply: false,
        allowAnchorReply: true,
        allowAnchorInitiate: false,
        allowGroupJoin: false,
        allowGroupSend: false,
        allowStatusPost: false,
        allowVcard: false,
        allowMmzap: false,
        allowInboundCommercial: false,
        allowColdOutreach: false,
        dailyWarmupCap: 5,
        minIntervalSec: 240,
        maxIntervalSec: 480,
        hourlyCapMultiplier: 0.3,
      };
    case "S2_SEEDING":
      return {
        state,
        label: "S2 · Berçário (Seeding)",
        badge: "🌱 Berçário",
        description: "Recebe mensagens de âncoras/veteranos com resposta multi-turno (I/O >= 65% inbound) e lurking passivo em grupos (máx. 1/dia, zero envios).",
        allowWarmupOutbound: true,
        allowWarmupInboundReply: true,
        allowAnchorReply: true,
        allowAnchorInitiate: false,
        allowGroupJoin: true,
        allowGroupSend: false,
        allowStatusPost: false,
        allowVcard: false,
        allowMmzap: true,
        allowInboundCommercial: false,
        allowColdOutreach: false,
        dailyWarmupCap: 10,
        minIntervalSec: 180,
        maxIntervalSec: 360,
        hourlyCapMultiplier: 0.6,
      };
    case "S3_EXPANSION":
      return {
        state,
        label: "S3 · Expansão (Morno)",
        badge: "☕ Expansão",
        description: "Inicia conversas leves com âncoras e colmeia esparsa, áudios PTT únicos, reações, quoted replies e Status restrito a mútuos/âncoras.",
        allowWarmupOutbound: true,
        allowWarmupInboundReply: true,
        allowAnchorReply: true,
        allowAnchorInitiate: true,
        allowGroupJoin: true,
        allowGroupSend: false,
        allowStatusPost: true,
        allowVcard: true,
        allowMmzap: true,
        allowInboundCommercial: false,
        allowColdOutreach: false,
        dailyWarmupCap: 25,
        minIntervalSec: 120,
        maxIntervalSec: 240,
        hourlyCapMultiplier: 0.85,
      };
    case "S4_INBOUND_ACTIVE":
      return {
        state,
        label: "S4 · Inbound Ativo",
        badge: "🎯 Inbound Ativo",
        description: "Pronto para receber leads orgânicos e tráfego pago (Ads/Site). Inbound real multi-turno acelera a maturação rumo ao outbound.",
        allowWarmupOutbound: true,
        allowWarmupInboundReply: true,
        allowAnchorReply: true,
        allowAnchorInitiate: true,
        allowGroupJoin: true,
        allowGroupSend: true,
        allowStatusPost: true,
        allowVcard: true,
        allowMmzap: false,
        allowInboundCommercial: true,
        allowColdOutreach: false,
        dailyWarmupCap: 40,
        minIntervalSec: 90,
        maxIntervalSec: 180,
        hourlyCapMultiplier: 1.0,
      };
    case "S5_OUTBOUND_RAMP":
      return {
        state,
        label: "S5 · Rampa Outbound",
        badge: "🚀 Rampa Outbound",
        description: "Prospecção fria escalonada anti-'Degrau Mortal' (5→10→18→28→40→60/dia, mín. 48h por degrau) com diluição dinâmica 4:1.",
        allowWarmupOutbound: true,
        allowWarmupInboundReply: true,
        allowAnchorReply: true,
        allowAnchorInitiate: true,
        allowGroupJoin: true,
        allowGroupSend: true,
        allowStatusPost: true,
        allowVcard: true,
        allowMmzap: false,
        allowInboundCommercial: true,
        allowColdOutreach: true,
        dailyWarmupCap: 50,
        minIntervalSec: 75,
        maxIntervalSec: 165,
        hourlyCapMultiplier: 1.0,
      };
    case "S6_VETERAN_STEADY":
      return {
        state,
        label: "S6 · Veterano Estável",
        badge: "🛡️ Veterano",
        description: "Produção plena com manutenção contínua acoplada pelo governador de reputação.",
        allowWarmupOutbound: true,
        allowWarmupInboundReply: true,
        allowAnchorReply: true,
        allowAnchorInitiate: true,
        allowGroupJoin: true,
        allowGroupSend: true,
        allowStatusPost: true,
        allowVcard: true,
        allowMmzap: false,
        allowInboundCommercial: true,
        allowColdOutreach: true,
        dailyWarmupCap: 70,
        minIntervalSec: 60,
        maxIntervalSec: 150,
        hourlyCapMultiplier: 1.0,
      };
    case "D1_THROTTLED":
      return {
        state,
        label: "D1 · Freio Preventivo",
        badge: "🟡 Freio D1",
        description: "Alerta amarelo: cota reduzida em 50%, intervalos 2x, promoção congelada e disparo frio pausado por 12–36h.",
        allowWarmupOutbound: true,
        allowWarmupInboundReply: true,
        allowAnchorReply: true,
        allowAnchorInitiate: false,
        allowGroupJoin: false,
        allowGroupSend: false,
        allowStatusPost: false,
        allowVcard: false,
        allowMmzap: false,
        allowInboundCommercial: true,
        allowColdOutreach: false,
        dailyWarmupCap: 10,
        minIntervalSec: 240,
        maxIntervalSec: 480,
        hourlyCapMultiplier: 0.5,
      };
    case "D2_REHAB":
      return {
        state,
        label: "D2 · Reabilitação Controlada",
        badge: "🟠 Reabilitação D2",
        description: "48–72h pós-incidente: bloqueia disparo frio, MMZap, grupos e Status; permite apenas responder inbound real e âncoras.",
        allowWarmupOutbound: false,
        allowWarmupInboundReply: true,
        allowAnchorReply: true,
        allowAnchorInitiate: false,
        allowGroupJoin: false,
        allowGroupSend: false,
        allowStatusPost: false,
        allowVcard: false,
        allowMmzap: false,
        allowInboundCommercial: true,
        allowColdOutreach: false,
        dailyWarmupCap: 8,
        minIntervalSec: 300,
        maxIntervalSec: 600,
        hourlyCapMultiplier: 0.4,
      };
    case "D3_QUARANTINED":
      return {
        state,
        label: "D3 · Quarentena Total",
        badge: "🔴 Quarentena D3",
        description: "Parada total de envios (48–72h) por desconexão severa (401/loggedOut) ou surto de erros.",
        allowWarmupOutbound: false,
        allowWarmupInboundReply: false,
        allowAnchorReply: false,
        allowAnchorInitiate: false,
        allowGroupJoin: false,
        allowGroupSend: false,
        allowStatusPost: false,
        allowVcard: false,
        allowMmzap: false,
        allowInboundCommercial: false,
        allowColdOutreach: false,
        dailyWarmupCap: 0,
        minIntervalSec: 600,
        maxIntervalSec: 900,
        hourlyCapMultiplier: 0,
      };
    case "D4_RETIRED_BANNED":
      return {
        state,
        label: "D4 · Banido Permanente",
        badge: "⛔ Banido D4",
        description: "Banimento confirmado (403/Forbidden). Bloqueio permanente inviolável; jamais auto-libera e isola grafo/proxy/campanhas.",
        allowWarmupOutbound: false,
        allowWarmupInboundReply: false,
        allowAnchorReply: false,
        allowAnchorInitiate: false,
        allowGroupJoin: false,
        allowGroupSend: false,
        allowStatusPost: false,
        allowVcard: false,
        allowMmzap: false,
        allowInboundCommercial: false,
        allowColdOutreach: false,
        dailyWarmupCap: 0,
        minIntervalSec: 900,
        maxIntervalSec: 1800,
        hourlyCapMultiplier: 0,
      };
  }
}

/**
 * Watchdog dos 14 dias do aparelho físico primário (regra Linked Devices do WhatsApp):
 * - D+10..D+12: alerta amarelo (`warning`)
 * - D+13+: alerta vermelho (`critical`)
 */
export function getPhoneCheckinStatus(
  lastPhoneCheckinAt: string | null | undefined,
  nowMs: number = Date.now()
): PhoneCheckinStatus {
  if (!lastPhoneCheckinAt) {
    return {
      lastCheckinAt: null,
      daysSinceCheckin: null,
      daysRemaining: null,
      level: "unknown",
      message: "Nenhum check-in do aparelho físico registrado. Confirme o celular online a cada 10 dias para evitar queda no D+14.",
    };
  }

  const parsedMs = new Date(lastPhoneCheckinAt).getTime();
  if (!Number.isFinite(parsedMs)) {
    return {
      lastCheckinAt: null,
      daysSinceCheckin: null,
      daysRemaining: null,
      level: "unknown",
      message: "Data de check-in do aparelho físico inválida.",
    };
  }

  const daysSince = Math.max(0, Math.floor((nowMs - parsedMs) / 86_400_000));
  const daysRemaining = Math.max(0, PHONE_CHECKIN_LIMIT_DAY - daysSince);

  if (daysSince >= PHONE_CHECKIN_CRITICAL_DAY) {
    return {
      lastCheckinAt: lastPhoneCheckinAt,
      daysSinceCheckin: daysSince,
      daysRemaining,
      level: "critical",
      message:
        daysRemaining === 0
          ? `ALERTA VERMELHO (D+${daysSince}): aparelho físico pode desconectar sessões vinculadas hoje! Abra o WhatsApp no celular imediatamente.`
          : `ALERTA VERMELHO (D+${daysSince}): falta ${daysRemaining} dia para o limite de 14 dias offline do celular físico. Abra o WhatsApp no aparelho agora!`,
    };
  }

  if (daysSince >= PHONE_CHECKIN_WARN_DAY) {
    return {
      lastCheckinAt: lastPhoneCheckinAt,
      daysSinceCheckin: daysSince,
      daysRemaining,
      level: "warning",
      message: `Alerta amarelo (D+${daysSince}): restam ${daysRemaining} dias para o limite de 14 dias do celular físico. Faça check-in em breve.`,
    };
  }

  return {
    lastCheckinAt: lastPhoneCheckinAt,
    daysSinceCheckin: daysSince,
    daysRemaining,
    level: "ok",
    message: `Aparelho físico em dia (check-in há ${daysSince} dia(s); ${daysRemaining} dias restantes).`,
  };
}

function computeIntervalCv(samplesMs: number[]): number | null {
  const valid = samplesMs.filter((n) => Number.isFinite(n) && n > 0);
  if (valid.length < 4) return null;
  const mean = valid.reduce((acc, v) => acc + v, 0) / valid.length;
  if (mean <= 0) return null;
  const variance = valid.reduce((acc, v) => acc + (v - mean) ** 2, 0) / valid.length;
  return Math.sqrt(variance) / mean;
}

/**
 * Calcula o MetaTrustIndex (MTI 0–100, janela rolante 7d) com os 5 pilares ponderados:
 * - InfraStability (20%)
 * - GraphDiversity (25%)
 * - ReciprocityHealth (25%)
 * - BehavioralEntropy (15%)
 * - ValidAge (15%, com offset por cohort: virgin 0, warm_existing +5, veteran +12)
 */
export function computeMetaTrustIndex(input: MetaTrustInput): MetaTrustBreakdown {
  const nowMs = input.nowMs ?? Date.now();
  const cfg = input.config || {};
  const st = input.chipState || {};
  const cohort: ChipCohort = st.cohort || cfg.cohort || "virgin";
  const fsmState: MetaFsmState = st.fsmState || cfg.meta_fsm_state || "S2_SEEDING";

  // 1. InfraStability (peso 20%)
  let infra = 100;
  if (input.isConnected === false) infra -= 45;
  if (input.proxyForeign) infra -= 35;
  if (input.proxyHosting) infra -= 20;
  const flaps = Math.max(0, Number(input.flaps24h || 0));
  if (flaps > 2) infra -= Math.min(35, (flaps - 2) * 4);
  if (typeof input.avgAckMs === "number" && input.avgAckMs > 5000) {
    infra -= Math.min(20, Math.round((input.avgAckMs - 5000) / 1000) * 3);
  }
  if (input.suspectedShadowban || (typeof input.singleTickRatio === "number" && input.singleTickRatio > 0.15)) {
    infra -= 30;
  }
  const severeAlerts = Math.max(0, Number(st.severeAlerts72h || 0));
  if (severeAlerts > 0) infra -= Math.min(40, severeAlerts * 25);
  if ((input.banCount || 0) >= 1) infra -= 20;
  if (st.permanentlyBanned || fsmState === "D4_RETIRED_BANNED") infra = 0;
  infra = clamp(Math.round(infra), 0, 100);

  // 2. GraphDiversity (peso 25%)
  const uniquePeersCount = Array.isArray(st.uniquePeers7d) ? st.uniquePeers7d.length : 0;
  const externalPeersCount = Array.isArray(st.externalOrAnchorPeers7d)
    ? st.externalOrAnchorPeers7d.length
    : 0;
  const savedAnchorsCount = Array.isArray(st.savedAnchorPeers7d)
    ? st.savedAnchorPeers7d.length
    : 0;

  let graph: number;
  if (uniquePeersCount === 0 && (cfg.days_active || 0) >= 4) {
    // Fallback gracioso em cold-start para chips pré-existentes sem telemetria 7d ainda gravada
    const extHistory = Number(cfg.external_warmup_inbound_total || 0);
    const vcardPeers = Array.isArray(cfg.vcard_exchanged_peers) ? cfg.vcard_exchanged_peers.length : 0;
    const basePeers = Math.min(12, vcardPeers + Math.min(8, Math.floor(extHistory / 3)));
    graph = clamp(Math.round(35 + basePeers * 4), 25, 80);
  } else {
    const peerPoints = Math.min(50, Math.round((Math.min(uniquePeersCount, 20) / 20) * 50));
    const extRatio = uniquePeersCount > 0 ? externalPeersCount / uniquePeersCount : 0;
    const extPoints =
      extRatio >= 0.35
        ? 30
        : extRatio >= 0.2
          ? 20
          : extRatio > 0
            ? 10
            : uniquePeersCount >= 2
              ? 0 // penaliza câmara de eco 100% fechada
              : 10;
    const anchorBonus = Math.min(20, savedAnchorsCount * 5);
    graph = clamp(peerPoints + extPoints + anchorBonus, 0, 100);
  }

  // 3. ReciprocityHealth (peso 25%)
  const inbound = Number(st.inbound7d ?? 0) + Number(cfg.received_today ?? 0) + Number(cfg.external_warmup_inbound_today ?? 0);
  const outbound = Number(st.outbound7d ?? 0) + Number(cfg.sent_today ?? 0);
  const totalIO = inbound + outbound;
  const ioRatio = totalIO > 0 ? inbound / totalIO : 0.5;
  let reciprocity = 55;
  if (totalIO > 0) {
    // I/O ideal >= 0.45 -> até 55 pts; profundidade >= 4 turnos -> até 25 pts; resposta fria -> até 20 pts
    const ioPts = Math.min(55, Math.round((Math.min(ioRatio, 0.55) / 0.55) * 55));
    const depth = Number(st.avgConversationDepth7d ?? 4);
    const depthPts = Math.min(25, Math.round((Math.min(depth, 5) / 5) * 25));
    reciprocity = ioPts + depthPts + 20;
  } else {
    reciprocity = clamp(Math.round((Number(cfg.health_score ?? 85) / 100) * 80), 20, 85);
  }

  const coldSent = Math.max(0, Number(st.coldSent7d || 0));
  const unansweredCold = Math.max(0, Number(st.unansweredCold7d || 0));
  const hostileOptOuts = Math.max(0, Number(st.hostileOptOuts7d || 0));
  if (coldSent >= 4) {
    const unansweredRate = unansweredCold / coldSent;
    const optOutRate = hostileOptOuts / coldSent;
    if (unansweredRate > 0.65) {
      reciprocity -= Math.min(35, Math.round((unansweredRate - 0.65) * 100));
    }
    if (optOutRate > 0.015) {
      reciprocity -= Math.min(45, Math.round((optOutRate / 0.015) * 20));
    }
  }
  reciprocity = clamp(Math.round(reciprocity), 0, 100);

  // 4. BehavioralEntropy (peso 15%)
  const cv = computeIntervalCv(st.intervalSamplesMs || []);
  let entropy = 72; // neutro quando há poucas amostras
  if (cv !== null) {
    if (cv >= 0.45) entropy = 90;
    else if (cv >= 0.3) entropy = 72;
    else if (cv >= 0.18) entropy = 48;
    else entropy = 20; // padrão mecânico/cron
  }
  const formatKinds = Object.entries(st.formatCounts7d || {}).filter(([, count]) => count > 0).length;
  if (formatKinds >= 3) entropy += 10;
  else if (formatKinds === 2) entropy += 5;
  const dupRatio = Number(st.duplicateTextRatio7d || 0);
  if (dupRatio > 0.15) {
    entropy -= Math.min(40, Math.round((dupRatio - 0.15) * 100));
  }
  entropy = clamp(Math.round(entropy), 0, 100);

  // 5. ValidAge (peso 15%, com offset por cohort)
  const rawValidDays = Math.max(
    0,
    Number(st.validDaysActive ?? cfg.days_active ?? 0)
  );
  const cohortOffset = COHORT_AGE_OFFSET[cohort] ?? 0;
  const effectiveAgeDays = rawValidDays + cohortOffset;
  const validAge = clamp(Math.round((Math.min(effectiveAgeDays, 25) / 25) * 100), 0, 100);

  let total = Math.round(
    infra * 0.2 +
      graph * 0.25 +
      reciprocity * 0.25 +
      entropy * 0.15 +
      validAge * 0.15
  );

  if (st.permanentlyBanned || fsmState === "D4_RETIRED_BANNED") {
    total = Math.min(total, 10);
  } else if (fsmState === "D3_QUARANTINED" || cfg.is_quarantined) {
    total = Math.min(total, 25);
  } else if (fsmState === "D2_REHAB" || cfg.career_mode === "rehab") {
    total = Math.min(total, 45);
  } else if (fsmState === "D1_THROTTLED") {
    total = Math.min(total, 65);
  }

  const checkin = getPhoneCheckinStatus(
    st.lastPhoneCheckinAt ?? cfg.last_phone_checkin_at ?? null,
    nowMs
  );

  const gateBlockers: string[] = [];
  if (input.isConnected === false) gateBlockers.push("Chip desconectado no provedor WhatsApp");
  if (st.permanentlyBanned || fsmState === "D4_RETIRED_BANNED") {
    gateBlockers.push("Chip banido permanentemente (D4_RETIRED_BANNED)");
  }
  if (input.proxyForeign) gateBlockers.push("Proxy estrangeiro em chip +55");
  if (input.proxyHosting) gateBlockers.push("Proxy datacenter/ASN (prefira 4G/residencial BR)");
  if (input.suspectedShadowban) gateBlockers.push("Suspeita de shadowban (alta taxa de 1 tique sem entrega)");
  if (checkin.level === "critical" || checkin.level === "warning") {
    gateBlockers.push(checkin.message);
  }

  return {
    total: clamp(total, 0, 100),
    infraStability: infra,
    graphDiversity: graph,
    reciprocityHealth: reciprocity,
    behavioralEntropy: entropy,
    validAge,
    gateBlockers,
    nextState: null,
    daysToPhoneCheckin: checkin.daysRemaining,
  };
}

/**
 * Rampa anti-"Degrau Mortal" (5 → 10 → 18 → 28 → 40 → 60 envios frios/dia):
 * - Mínimo 48h por degrau
 * - Nunca excede `max(5, Math.round(avgCold3d * 1.35))`
 * - Exige `coldReplyRate >= 0.15`, `unansweredColdRate < 0.65`, `optOutRate < 0.015`, `MTI >= 75`.
 */
export function computeSafeColdCap(params: {
  fsmState: MetaFsmState;
  outboundRampStep?: number;
  outboundRampStepSince?: string | null;
  coldHistory3d?: number[];
  coldSent7d?: number;
  coldReplies7d?: number;
  unansweredCold7d?: number;
  hostileOptOuts7d?: number;
  mti: number;
  nowMs?: number;
}): SafeColdCapEvaluation {
  const nowMs = params.nowMs ?? Date.now();
  const stepIdx = clamp(
    Math.floor(Number(params.outboundRampStep ?? 0)),
    0,
    OUTBOUND_RAMP_STEPS.length - 1
  );
  const coldSent7d = Math.max(0, Number(params.coldSent7d ?? 0));
  const coldReplies7d = Math.max(0, Number(params.coldReplies7d ?? 0));
  const unansweredCold7d = Math.max(0, Number(params.unansweredCold7d ?? 0));
  const hostileOptOuts7d = Math.max(0, Number(params.hostileOptOuts7d ?? 0));

  const coldReplyRate = coldSent7d > 0 ? coldReplies7d / coldSent7d : 1;
  const unansweredColdRate = coldSent7d > 0 ? unansweredCold7d / coldSent7d : 0;
  const optOutRate = coldSent7d > 0 ? hostileOptOuts7d / coldSent7d : 0;

  const history = Array.isArray(params.coldHistory3d)
    ? params.coldHistory3d.filter((n) => Number.isFinite(n) && n >= 0).slice(-3)
    : [];
  const avgCold3d =
    history.length > 0 ? history.reduce((sum, v) => sum + v, 0) / history.length : 0;
  const maxAccelCap = Math.max(5, Math.round(avgCold3d * 1.35));

  if (params.fsmState !== "S5_OUTBOUND_RAMP" && params.fsmState !== "S6_VETERAN_STEADY") {
    return {
      safeDailyColdCap: 0,
      currentStep: stepIdx,
      nextStep: null,
      canAdvanceStep: false,
      stepBlockers: [
        `Estado atual (${params.fsmState}) não permite disparo frio (exige S5_OUTBOUND_RAMP ou S6_VETERAN_STEADY).`,
      ],
      maxAccelCap,
      coldReplyRate,
      unansweredColdRate,
      optOutRate,
    };
  }

  const stepBlockers: string[] = [];
  if (params.mti < 75) {
    stepBlockers.push(`MetaTrustIndex abaixo do mínimo (${params.mti}/75).`);
  }
  if (coldSent7d >= 5 && coldReplyRate < 0.15) {
    stepBlockers.push(
      `Taxa de resposta fria baixa (${Math.round(coldReplyRate * 100)}% < 15%).`
    );
  }
  if (coldSent7d >= 5 && unansweredColdRate >= 0.65) {
    stepBlockers.push(
      `Taxa de não-respondidas frias elevada (${Math.round(unansweredColdRate * 100)}% >= 65%).`
    );
  }
  if (coldSent7d >= 1 && optOutRate >= 0.015) {
    stepBlockers.push(
      `Taxa de opt-out hostil acima do limite (${(optOutRate * 100).toFixed(1)}% >= 1.5%).`
    );
  }

  const sinceMs = params.outboundRampStepSince
    ? new Date(params.outboundRampStepSince).getTime()
    : NaN;
  const hoursOnStep = Number.isFinite(sinceMs) ? (nowMs - sinceMs) / 3_600_000 : 0;
  const minHoursMet = hoursOnStep >= OUTBOUND_RAMP_MIN_STEP_HOURS;
  if (!minHoursMet && stepIdx < OUTBOUND_RAMP_STEPS.length - 1) {
    const rem = Math.max(1, Math.ceil(OUTBOUND_RAMP_MIN_STEP_HOURS - hoursOnStep));
    stepBlockers.push(`Aguardando janela mínima de 48h no degrau atual (faltam ~${rem}h).`);
  }

  const canAdvanceStep =
    stepIdx < OUTBOUND_RAMP_STEPS.length - 1 &&
    stepBlockers.length === 0 &&
    minHoursMet;

  const baseStepCap =
    params.fsmState === "S6_VETERAN_STEADY"
      ? OUTBOUND_RAMP_STEPS[Math.max(stepIdx, OUTBOUND_RAMP_STEPS.length - 1)]
      : OUTBOUND_RAMP_STEPS[stepIdx];

  // Nunca excede a trava de aceleração anti-Degrau Mortal (quando há histórico real nos últimos 3d)
  let safeDailyColdCap =
    history.length > 0 ? Math.min(baseStepCap, maxAccelCap) : Math.min(baseStepCap, OUTBOUND_RAMP_STEPS[stepIdx]);

  // Se houver falha nas métricas de saúde fria (exceto tempo mínimo de degrau), recua para degrau seguro
  const qualityFailed =
    params.mti < 75 ||
    (coldSent7d >= 5 && (coldReplyRate < 0.15 || unansweredColdRate >= 0.65)) ||
    (coldSent7d >= 1 && optOutRate >= 0.015);
  if (qualityFailed) {
    safeDailyColdCap = Math.min(safeDailyColdCap, OUTBOUND_RAMP_STEPS[0]);
  }
  if (coldSent7d >= 1 && optOutRate >= 0.015) {
    safeDailyColdCap = 0;
  }

  return {
    safeDailyColdCap: Math.max(0, safeDailyColdCap),
    currentStep: stepIdx,
    nextStep: stepIdx < OUTBOUND_RAMP_STEPS.length - 1 ? stepIdx + 1 : null,
    canAdvanceStep,
    stepBlockers,
    maxAccelCap,
    coldReplyRate,
    unansweredColdRate,
    optOutRate,
  };
}

interface CohortGates {
  s1Hours: number;
  s2MinDays: number;
  s2MinMti: number;
  s2MinPeers: number;
  s3MinDays: number;
  s3MinMti: number;
  s3MinPeers: number;
  s3MinExternalRatio: number;
  s4MinDays: number;
  s4MinMti: number;
  s4MinPeers: number;
  s5MinDays: number;
  s5MinMti: number;
  s5MinRampStep: number;
  skipToS4AfterS1: boolean;
}

function getCohortGates(cohort: ChipCohort): CohortGates {
  if (cohort === "veteran") {
    return {
      s1Hours: 24,
      s2MinDays: 0,
      s2MinMti: 40,
      s2MinPeers: 0,
      s3MinDays: 0,
      s3MinMti: 60,
      s3MinPeers: 0,
      s3MinExternalRatio: 0,
      s4MinDays: 3,
      s4MinMti: 75,
      s4MinPeers: 5,
      s5MinDays: 7,
      s5MinMti: 80,
      s5MinRampStep: 2,
      skipToS4AfterS1: true,
    };
  }
  if (cohort === "warm_existing") {
    return {
      s1Hours: 24,
      s2MinDays: 1,
      s2MinMti: 45,
      s2MinPeers: 3,
      s3MinDays: 3,
      s3MinMti: 65,
      s3MinPeers: 8,
      s3MinExternalRatio: 0.25,
      s4MinDays: 7,
      s4MinMti: 76,
      s4MinPeers: 15,
      s5MinDays: 14,
      s5MinMti: 80,
      s5MinRampStep: 3,
      skipToS4AfterS1: false,
    };
  }
  // virgin
  return {
    s1Hours: 48,
    s2MinDays: 3,
    s2MinMti: 45,
    s2MinPeers: 5,
    s3MinDays: 7,
    s3MinMti: 65,
    s3MinPeers: 12,
    s3MinExternalRatio: 0.3,
    s4MinDays: 14,
    s4MinMti: 78,
    s4MinPeers: 20,
    s5MinDays: 21,
    s5MinMti: 82,
    s5MinRampStep: 4,
    skipToS4AfterS1: false,
  };
}

/**
 * Avalia o estado autônomo na Máquina de Estados Meta-Aware (FSM) considerando
 * `cohort`, `MTI`, peers únicos, `externalEdgeRatio`, alertas graves e timers de defesa.
 */
export function evaluateMetaFsmState(params: {
  state: MetaChipState;
  config?: Partial<WarmupConfig> | null;
  isConnected?: boolean;
  proxyForeign?: boolean;
  proxyHosting?: boolean;
  flaps24h?: number;
  avgAckMs?: number | null;
  singleTickRatio?: number;
  suspectedShadowban?: boolean;
  banCount?: number;
  nowMs?: number;
}): MetaFsmEvaluation {
  const nowMs = params.nowMs ?? Date.now();
  const st = params.state;
  const cfg = params.config || {};
  const isConnected = params.isConnected !== false;

  const mti = computeMetaTrustIndex({
    config: cfg,
    chipState: st,
    isConnected,
    proxyForeign: params.proxyForeign,
    proxyHosting: params.proxyHosting,
    flaps24h: params.flaps24h,
    avgAckMs: params.avgAckMs,
    singleTickRatio: params.singleTickRatio,
    suspectedShadowban: params.suspectedShadowban,
    banCount: params.banCount,
    nowMs,
  });

  const phoneCheckin = getPhoneCheckinStatus(
    st.lastPhoneCheckinAt ?? cfg.last_phone_checkin_at ?? null,
    nowMs
  );

  const gates = getCohortGates(st.cohort);
  const current = st.permanentlyBanned ? "D4_RETIRED_BANNED" : st.fsmState;
  let recommended: MetaFsmState = current;
  let transitionReason: string | null = null;
  let nextState: MetaFsmState | null = null;
  const blockers: string[] = [...mti.gateBlockers];

  const validDays = Math.max(st.validDaysActive, Number(cfg.days_active || 0));
  const uniquePeers = st.uniquePeers7d.length;
  const externalRatio =
    uniquePeers > 0 ? st.externalOrAnchorPeers7d.length / uniquePeers : 0;
  const severeAlerts = st.severeAlerts72h;
  const defenseUntilMs = st.defenseUntil ? new Date(st.defenseUntil).getTime() : NaN;
  const defenseExpired = Number.isFinite(defenseUntilMs) && nowMs >= defenseUntilMs;

  if (current === "D4_RETIRED_BANNED") {
    // Terminal — nunca auto-libera
    nextState = null;
    blockers.push("Banimento permanente (403). Somente reabilitação manual confirmada pode mover para D2_REHAB.");
  } else if (current === "D3_QUARANTINED") {
    nextState = "D2_REHAB";
    if (!isConnected) {
      blockers.push("Chip precisa estar reconectado antes de sair da quarentena D3.");
    } else if (!defenseExpired) {
      const remH = Number.isFinite(defenseUntilMs)
        ? Math.max(1, Math.ceil((defenseUntilMs - nowMs) / 3_600_000))
        : 48;
      blockers.push(`Quarentena D3 ativa (faltam ~${remH}h para iniciar D2_REHAB).`);
    } else {
      recommended = "D2_REHAB";
      transitionReason = "Janela de quarentena D3 concluída — iniciando reabilitação controlada D2_REHAB (48h).";
    }
  } else if (current === "D2_REHAB") {
    nextState = st.previousProgressionState === "S2_SEEDING" ? "S2_SEEDING" : "S3_EXPANSION";
    if (!isConnected) {
      blockers.push("Chip desconectado durante reabilitação D2.");
    } else if (!defenseExpired) {
      const remH = Number.isFinite(defenseUntilMs)
        ? Math.max(1, Math.ceil((defenseUntilMs - nowMs) / 3_600_000))
        : 48;
      blockers.push(`Reabilitação D2 ativa (faltam ~${remH}h operando só com inbound/âncoras).`);
    } else if (severeAlerts > 0) {
      blockers.push("Alertas graves nas últimas 72h impedem alta da reabilitação.");
    } else if (mti.total < 40) {
      blockers.push(`MTI (${mti.total}) precisa atingir >= 40 para sair de D2_REHAB.`);
    } else {
      recommended = nextState;
      transitionReason = `Reabilitação D2 concluída com estabilidade — retornando para ${recommended}.`;
    }
  } else if (current === "D1_THROTTLED") {
    nextState = st.previousProgressionState;
    if (params.suspectedShadowban) {
      blockers.push("Suspeita de shadowban ainda ativa — mantendo freio D1.");
    } else if (!defenseExpired) {
      const remH = Number.isFinite(defenseUntilMs)
        ? Math.max(1, Math.ceil((defenseUntilMs - nowMs) / 3_600_000))
        : 12;
      blockers.push(`Freio D1 ativo (faltam ~${remH}h).`);
    } else {
      recommended = st.previousProgressionState;
      transitionReason = `Freio D1 encerrado — retomando estágio ${recommended}.`;
    }
  } else if (current === "S0_PREFLIGHT") {
    nextState = "S1_QR_QUARANTINE";
    if (!isPreflightCompleteForCohort(st.preflight, st.cohort)) {
      if (!st.preflight.cleanDevice) blockers.push("Pré-voo: confirmar aparelho físico limpo.");
      if (!st.preflight.twoFactorEnabled) blockers.push("Pré-voo: ativar confirmação em duas etapas (2FA).");
      if (!st.preflight.profileComplete) blockers.push("Pré-voo: completar nome, foto e recado do perfil.");
      if (!st.preflight.proxyApproved) blockers.push("Pré-voo: aprovar proxy BR residencial/4G (não datacenter).");
      if (st.cohort === "virgin" && !st.preflight.anchorsSavedInPhone) {
        blockers.push("Pré-voo (virgem): salvar >= 10 âncoras na agenda do celular físico.");
      }
      if (st.cohort === "virgin" && !st.preflight.physicalWarmup48h) {
        blockers.push("Pré-voo (virgem): cumprir 48h de aquecimento físico antes do QR.");
      }
    } else if (!isConnected) {
      blockers.push("Aguardando pareamento/conexão do chip para iniciar quarentena pós-QR.");
    } else {
      recommended = "S1_QR_QUARANTINE";
      transitionReason = "Pré-voo aprovado — iniciando quarentena passiva pós-QR (S1).";
    }
  } else if (current === "S1_QR_QUARANTINE") {
    nextState = gates.skipToS4AfterS1 ? "S4_INBOUND_ACTIVE" : "S2_SEEDING";
    const qrBaseIso = st.qrPairedAt || st.fsmEnteredAt;
    const qrAgeHours = Math.max(0, (nowMs - new Date(qrBaseIso).getTime()) / 3_600_000);
    if (!isConnected) {
      blockers.push("Chip precisa permanecer conectado durante a quarentena pós-QR.");
    }
    if (severeAlerts > 0) {
      blockers.push("Houve alerta grave durante a quarentena pós-QR.");
    }
    if (qrAgeHours < gates.s1Hours) {
      const rem = Math.max(1, Math.ceil(gates.s1Hours - qrAgeHours));
      blockers.push(
        `Quarentena pós-QR (${st.cohort}): faltam ~${rem}h das ${gates.s1Hours}h obrigatórias.`
      );
    }
    if (isConnected && severeAlerts === 0 && qrAgeHours >= gates.s1Hours) {
      recommended = nextState;
      transitionReason = `Quarentena pós-QR de ${gates.s1Hours}h concluída com 0 incidentes — avançando para ${recommended}.`;
    }
  } else if (current === "S2_SEEDING") {
    nextState = "S3_EXPANSION";
    if (validDays < gates.s2MinDays) {
      blockers.push(`Dias válidos insuficientes (${validDays}/${gates.s2MinDays}).`);
    }
    if (mti.total < gates.s2MinMti) {
      blockers.push(`MTI insuficiente (${mti.total}/${gates.s2MinMti}).`);
    }
    if (uniquePeers < gates.s2MinPeers) {
      blockers.push(`Peers únicos insuficientes em 7d (${uniquePeers}/${gates.s2MinPeers}).`);
    }
    if (severeAlerts > 0) {
      blockers.push("Presença de alertas graves nas últimas 72h.");
    }
    if (
      isConnected &&
      validDays >= gates.s2MinDays &&
      mti.total >= gates.s2MinMti &&
      uniquePeers >= gates.s2MinPeers &&
      severeAlerts === 0
    ) {
      recommended = "S3_EXPANSION";
      transitionReason = `Gate S2→S3 atingido (MTI ${mti.total}, ${validDays}d, ${uniquePeers} peers).`;
    }
  } else if (current === "S3_EXPANSION") {
    nextState = "S4_INBOUND_ACTIVE";
    if (validDays < gates.s3MinDays) {
      blockers.push(`Dias válidos insuficientes (${validDays}/${gates.s3MinDays}).`);
    }
    if (mti.total < gates.s3MinMti) {
      blockers.push(`MTI insuficiente (${mti.total}/${gates.s3MinMti}).`);
    }
    if (uniquePeers < gates.s3MinPeers) {
      blockers.push(`Peers únicos insuficientes em 7d (${uniquePeers}/${gates.s3MinPeers}).`);
    }
    if (externalRatio < gates.s3MinExternalRatio) {
      blockers.push(
        `Diversidade externa baixa (${Math.round(externalRatio * 100)}% < ${Math.round(gates.s3MinExternalRatio * 100)}%): adicione âncoras ou inbound real.`
      );
    }
    if (severeAlerts > 0) {
      blockers.push("Presença de alertas graves nas últimas 72h.");
    }
    if (
      isConnected &&
      validDays >= gates.s3MinDays &&
      mti.total >= gates.s3MinMti &&
      uniquePeers >= gates.s3MinPeers &&
      externalRatio >= gates.s3MinExternalRatio &&
      severeAlerts === 0
    ) {
      recommended = "S4_INBOUND_ACTIVE";
      transitionReason = `Gate S3→S4 atingido (MTI ${mti.total}, ${validDays}d, externo ${Math.round(externalRatio * 100)}%).`;
    }
  } else if (current === "S4_INBOUND_ACTIVE") {
    nextState = "S5_OUTBOUND_RAMP";
    if (validDays < gates.s4MinDays) {
      blockers.push(`Dias válidos insuficientes (${validDays}/${gates.s4MinDays}).`);
    }
    if (mti.total < gates.s4MinMti) {
      blockers.push(`MTI insuficiente (${mti.total}/${gates.s4MinMti}).`);
    }
    if (uniquePeers < gates.s4MinPeers) {
      blockers.push(`Peers únicos insuficientes em 7d (${uniquePeers}/${gates.s4MinPeers}).`);
    }
    if (params.suspectedShadowban) {
      blockers.push("Queda de entrega / suspeita de shadowban bloqueia liberação de outbound.");
    }
    if (severeAlerts > 0) {
      blockers.push("Presença de alertas graves nas últimas 72h.");
    }
    if (
      isConnected &&
      !params.suspectedShadowban &&
      validDays >= gates.s4MinDays &&
      mti.total >= gates.s4MinMti &&
      uniquePeers >= gates.s4MinPeers &&
      severeAlerts === 0
    ) {
      recommended = "S5_OUTBOUND_RAMP";
      transitionReason = `Gate S4→S5 atingido — liberando rampa outbound controlada a partir de 5 frios/dia.`;
    }
  } else if (current === "S5_OUTBOUND_RAMP") {
    nextState = "S6_VETERAN_STEADY";
    if (validDays < gates.s5MinDays) {
      blockers.push(`Dias válidos insuficientes para Veterano (${validDays}/${gates.s5MinDays}).`);
    }
    if (mti.total < gates.s5MinMti) {
      blockers.push(`MTI insuficiente para Veterano (${mti.total}/${gates.s5MinMti}).`);
    }
    if (st.outboundRampStep < gates.s5MinRampStep) {
      blockers.push(
        `Rampa outbound no degrau ${st.outboundRampStep + 1}/${gates.s5MinRampStep + 1} (exige maturação estável nos degraus).`
      );
    }
    if (severeAlerts > 0 || params.suspectedShadowban) {
      blockers.push("Incidentes ativos impedem graduação para S6_VETERAN_STEADY.");
    }
    if (
      isConnected &&
      !params.suspectedShadowban &&
      validDays >= gates.s5MinDays &&
      mti.total >= gates.s5MinMti &&
      st.outboundRampStep >= gates.s5MinRampStep &&
      severeAlerts === 0
    ) {
      recommended = "S6_VETERAN_STEADY";
      transitionReason = `Chip graduado para S6_VETERAN_STEADY (MTI ${mti.total}, ${validDays} dias válidos).`;
    }
  } else {
    // S6_VETERAN_STEADY
    nextState = null;
  }

  const coldCap = computeSafeColdCap({
    fsmState: current,
    outboundRampStep: st.outboundRampStep,
    outboundRampStepSince: st.outboundRampStepSince,
    coldHistory3d: st.coldHistory3d,
    coldSent7d: st.coldSent7d,
    coldReplies7d: st.coldReplies7d,
    unansweredCold7d: st.unansweredCold7d,
    hostileOptOuts7d: st.hostileOptOuts7d,
    mti: mti.total,
    nowMs,
  });

  const uniqueBlockers = Array.from(new Set(blockers));
  mti.gateBlockers = uniqueBlockers;
  mti.nextState = nextState;

  return {
    currentState: current,
    recommendedState: recommended,
    shouldTransition: recommended !== current,
    transitionReason,
    policy: getMetaStagePolicy(current),
    mti,
    coldCap,
    phoneCheckin,
  };
}

/**
 * Auto-hidratação segura para chips pré-existentes sem estado Meta salvo:
 * - Chips com `ban_count >= 1` e `status = close` ou motivo `403` entram diretamente em `D4_RETIRED_BANNED`.
 * - Chips existentes com `days_active >= 1` e conectados NÃO são jogados em `S0_PREFLIGHT` bloqueado;
 *   entram no estágio compatível com seu histórico real.
 */
export function hydrateMetaChipStateFromLegacy(params: {
  instanceName: string;
  config?: Partial<WarmupConfig> | null;
  connectionStatus?: string | null;
  banCount?: number;
  lastBanReason?: string | null;
  nowMs?: number;
}): MetaChipState {
  const nowMs = params.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const cfg = params.config || {};
  const connStatus = String(params.connectionStatus || "").trim().toLowerCase();
  const isClosed = connStatus === "close" || connStatus === "disconnected" || connStatus === "refused";
  const banCount = Math.max(0, Number(params.banCount || 0));

  const bannedByReason =
    Boolean(cfg.permanently_banned) ||
    isPermanentBanText(params.lastBanReason) ||
    isPermanentBanText(cfg.banned_reason) ||
    isPermanentBanText(cfg.quarantine_reason);

  const shouldRetireBanned =
    bannedByReason || (banCount >= 1 && isClosed);

  const daysActive = Math.max(0, Math.floor(Number(cfg.days_active ?? 0)));
  const stage = Math.max(1, Math.min(4, Math.floor(Number(cfg.stage ?? 1)))) as WarmupStage;
  const hasRealHistory =
    daysActive >= 2 ||
    Number(cfg.sent_today || 0) > 0 ||
    Number(cfg.received_today || 0) > 0 ||
    Boolean(cfg.profile_hydrated) ||
    (Array.isArray(cfg.vcard_exchanged_peers) && cfg.vcard_exchanged_peers.length > 0);

  let cohort: ChipCohort = cfg.cohort || "virgin";
  if (!cfg.cohort) {
    if (stage >= 4 && daysActive >= 20) cohort = "veteran";
    else if (daysActive >= 7 || stage >= 3) cohort = "warm_existing";
    else cohort = "virgin";
  }

  let fsmState: MetaFsmState;
  let previousProgressionState: Exclude<MetaFsmState, DefenseMetaState> = "S2_SEEDING";
  let defenseUntil: string | null = null;
  let defenseReason: string | null = null;

  if (shouldRetireBanned) {
    fsmState = "D4_RETIRED_BANNED";
    defenseReason =
      cfg.banned_reason ||
      params.lastBanReason ||
      cfg.quarantine_reason ||
      "Banimento detectado (403 / ban_count >= 1 com sessão fechada)";
  } else if (cfg.meta_fsm_state) {
    fsmState = cfg.meta_fsm_state;
    if (!isDefenseState(fsmState)) previousProgressionState = fsmState;
  } else if (
    cfg.is_quarantined &&
    (!cfg.quarantine_until || new Date(cfg.quarantine_until).getTime() > nowMs)
  ) {
    fsmState = "D3_QUARANTINED";
    defenseUntil = cfg.quarantine_until || new Date(nowMs + 48 * 3_600_000).toISOString();
    defenseReason = cfg.quarantine_reason || "Quarentena preventiva ativa";
  } else if (cfg.career_mode === "rehab") {
    fsmState = "D2_REHAB";
    defenseUntil = cfg.rehab_until || new Date(nowMs + 48 * 3_600_000).toISOString();
    defenseReason = "Reabilitação pós-incidente ativa";
  } else if (daysActive >= 1 && (isConnectedStatusLocal(connStatus) || !connStatus)) {
    // Auto-hidratação segura: chip já conectado com histórico nunca fica travado em S0_PREFLIGHT
    if (stage >= 4 && daysActive >= 21) {
      fsmState = "S6_VETERAN_STEADY";
    } else if (stage >= 3 && daysActive >= 14) {
      fsmState = "S5_OUTBOUND_RAMP";
    } else if (stage >= 3 && daysActive >= 7) {
      fsmState = "S4_INBOUND_ACTIVE";
    } else if (stage >= 2 && daysActive >= 4) {
      fsmState = "S3_EXPANSION";
    } else if (hasRealHistory || daysActive >= 2) {
      fsmState = "S2_SEEDING";
    } else {
      fsmState = "S1_QR_QUARANTINE";
    }
    previousProgressionState = fsmState;
  } else {
    fsmState = "S0_PREFLIGHT";
    previousProgressionState = "S0_PREFLIGHT";
  }

  const preflightDone =
    hasRealHistory ||
    fsmState === "S2_SEEDING" ||
    fsmState === "S3_EXPANSION" ||
    fsmState === "S4_INBOUND_ACTIVE" ||
    fsmState === "S5_OUTBOUND_RAMP" ||
    fsmState === "S6_VETERAN_STEADY";

  const initialRampStep =
    typeof cfg.outbound_ramp_step === "number"
      ? clamp(Math.floor(cfg.outbound_ramp_step), 0, OUTBOUND_RAMP_STEPS.length - 1)
      : fsmState === "S6_VETERAN_STEADY"
        ? 4
        : fsmState === "S5_OUTBOUND_RAMP"
          ? 1
          : 0;

  return {
    instanceName: params.instanceName,
    cohort,
    fsmState,
    previousProgressionState,
    fsmEnteredAt: cfg.created_at || nowIso,
    qrPairedAt: cfg.qr_paired_at || cfg.created_at || nowIso,
    lastPhoneCheckinAt: cfg.last_phone_checkin_at || (isConnectedStatusLocal(connStatus) ? nowIso : null),
    preflight: createDefaultPreflightChecklist(preflightDone, cfg.created_at || nowIso),
    defenseUntil,
    defenseReason,
    permanentlyBanned: shouldRetireBanned,
    bannedAt: shouldRetireBanned ? (cfg.banned_at || nowIso) : null,
    bannedReason: shouldRetireBanned ? defenseReason : null,
    outboundRampStep: initialRampStep,
    outboundRampStepSince: cfg.outbound_ramp_step_since || (fsmState === "S5_OUTBOUND_RAMP" ? nowIso : null),
    coldHistory3d: [],
    coldSent7d: 0,
    coldReplies7d: 0,
    unansweredCold7d: 0,
    hostileOptOuts7d: 0,
    uniquePeers7d: Array.isArray(cfg.vcard_exchanged_peers) ? [...cfg.vcard_exchanged_peers].slice(-30) : [],
    externalOrAnchorPeers7d: [],
    savedAnchorPeers7d: [],
    totalInteractions7d: Number(cfg.sent_today || 0) + Number(cfg.received_today || 0),
    inbound7d: Number(cfg.received_today || 0) + Number(cfg.external_warmup_inbound_today || 0),
    outbound7d: Number(cfg.sent_today || 0),
    avgConversationDepth7d: 4,
    intervalSamplesMs: [],
    formatCounts7d: {},
    duplicateTextRatio7d: 0,
    validDaysActive: Math.max(daysActive, 1),
    lastValidDayKey: null,
    lastIncidentAt: shouldRetireBanned ? nowIso : null,
    severeAlerts72h: shouldRetireBanned ? 1 : 0,
    lastSocketEventAt: isConnectedStatusLocal(connStatus) ? nowIso : null,
    lastAckAt: null,
    statusCooldownUntil: cfg.status_cooldown_until || null,
    lastStatusConfirmedAt: cfg.last_status_post_at || null,
    recentTextHashes: [],
    updatedAt: nowIso,
  };
}

async function readMetaStateMapRaw(clientId: string): Promise<Record<string, MetaChipState>> {
  if (!clientId) return {};
  const cached = _stateCacheByTenant.get(clientId);
  if (cached && Date.now() - cached.loadedAt < STATE_CACHE_TTL_MS) {
    return { ...cached.map };
  }

  try {
    const { data } = await supabaseAdmin
      .from("app_settings")
      .select("value")
      .eq("key", `${META_STATE_SETTINGS_PREFIX}${clientId}`)
      .maybeSingle();

    if (!data?.value) {
      _stateCacheByTenant.set(clientId, { loadedAt: Date.now(), map: {} });
      return {};
    }
    const parsed = JSON.parse(String(data.value)) as Record<string, MetaChipState>;
    const map = parsed && typeof parsed === "object" ? parsed : {};
    _stateCacheByTenant.set(clientId, { loadedAt: Date.now(), map });
    return { ...map };
  } catch {
    return {};
  }
}

async function writeMetaStateMapRaw(
  clientId: string,
  map: Record<string, MetaChipState>
): Promise<void> {
  if (!clientId) return;
  const nowIso = new Date().toISOString();
  _stateCacheByTenant.set(clientId, { loadedAt: Date.now(), map: { ...map } });
  try {
    await supabaseAdmin
      .from("app_settings")
      .upsert(
        {
          key: `${META_STATE_SETTINGS_PREFIX}${clientId}`,
          value: JSON.stringify(map),
          updated_at: nowIso,
        },
        { onConflict: "key" }
      );
  } catch {
    /* persistência best-effort */
  }
}

async function syncMetaColumnsToWarmupConfigBestEffort(
  clientId: string,
  instanceName: string,
  state: MetaChipState,
  mtiScore?: number
): Promise<void> {
  try {
    const payload: Record<string, unknown> = {
      cohort: state.cohort,
      meta_fsm_state: state.fsmState,
      qr_paired_at: state.qrPairedAt,
      last_phone_checkin_at: state.lastPhoneCheckinAt,
      outbound_ramp_step: state.outboundRampStep,
      outbound_ramp_step_since: state.outboundRampStepSince,
      status_cooldown_until: state.statusCooldownUntil,
      permanently_banned: state.permanentlyBanned,
      banned_at: state.bannedAt,
      banned_reason: state.bannedReason,
      updated_at: state.updatedAt,
    };
    if (typeof mtiScore === "number") {
      payload.meta_trust_index = mtiScore;
    }

    const { error } = await supabaseAdmin
      .from("whatsapp_warmup_configs")
      .update(payload)
      .eq("client_id", clientId)
      .eq("instance_name", instanceName);

    // PGRST204 / 42703: colunas da migration 036 ainda não aplicadas -> ignora silenciosamente (dados estão em app_settings)
    if (error) {
      const code = String((error as { code?: string }).code || "");
      if (code === "PGRST204" || code === "42703") return;
    }
  } catch {
    /* fallback gracioso */
  }
}

export async function loadMetaChipStateMap(
  clientId: string
): Promise<Record<string, MetaChipState>> {
  return readMetaStateMapRaw(clientId);
}

export async function loadMetaChipState(
  clientId: string,
  instanceName: string,
  opts?: {
    config?: Partial<WarmupConfig> | null;
    connectionStatus?: string | null;
    banCount?: number;
    lastBanReason?: string | null;
    nowMs?: number;
  }
): Promise<MetaChipState> {
  const map = await readMetaStateMapRaw(clientId);
  const existing = map[instanceName];
  if (existing) {
    // Se detectou ban permanente via banco/Evolution após hidratação prévia, promove imediatamente para D4
    const banCount = Math.max(0, Number(opts?.banCount || 0));
    const connClosed = ["close", "disconnected", "refused"].includes(
      String(opts?.connectionStatus || "").trim().toLowerCase()
    );
    const reasonIndicates403 =
      isPermanentBanText(opts?.lastBanReason) ||
      Boolean(opts?.config?.permanently_banned);
    if (!existing.permanentlyBanned && (reasonIndicates403 || (banCount >= 1 && connClosed))) {
      const retired: MetaChipState = {
        ...existing,
        fsmState: "D4_RETIRED_BANNED",
        permanentlyBanned: true,
        bannedAt: existing.bannedAt || new Date(opts?.nowMs ?? Date.now()).toISOString(),
        bannedReason:
          opts?.lastBanReason ||
          opts?.config?.banned_reason ||
          "Banimento permanente detectado (403 / sessão fechada)",
        defenseReason:
          opts?.lastBanReason ||
          opts?.config?.banned_reason ||
          "Banimento permanente detectado",
        defenseUntil: null,
        updatedAt: new Date(opts?.nowMs ?? Date.now()).toISOString(),
      };
      await saveMetaChipState(clientId, instanceName, retired);
      return retired;
    }
    return existing;
  }

  let cfg = opts?.config ?? null;
  let connStatus = opts?.connectionStatus ?? null;
  if (!cfg && clientId && instanceName) {
    try {
      const { data } = await supabaseAdmin
        .from("whatsapp_warmup_configs")
        .select("*")
        .eq("client_id", clientId)
        .eq("instance_name", instanceName)
        .maybeSingle();
      if (data) cfg = data as Partial<WarmupConfig>;
    } catch {
      /* ignore */
    }
  }
  if (!connStatus && clientId && instanceName) {
    try {
      const { data } = await supabaseAdmin
        .from("channel_connections")
        .select("status")
        .eq("client_id", clientId)
        .eq("instance_name", instanceName)
        .maybeSingle();
      if (data?.status) connStatus = String(data.status);
    } catch {
      /* ignore */
    }
  }

  const hydrated = hydrateMetaChipStateFromLegacy({
    instanceName,
    config: cfg,
    connectionStatus: connStatus,
    banCount: opts?.banCount,
    lastBanReason: opts?.lastBanReason,
    nowMs: opts?.nowMs,
  });

  await saveMetaChipState(clientId, instanceName, hydrated);
  return hydrated;
}

export async function saveMetaChipState(
  clientId: string,
  instanceName: string,
  state: MetaChipState
): Promise<MetaChipState> {
  if (!clientId || !instanceName) return state;
  return enqueueTenantStateOp(clientId, async () => {
    const map = await readMetaStateMapRaw(clientId);
    const updated: MetaChipState = {
      ...state,
      instanceName,
      updatedAt: new Date().toISOString(),
    };
    map[instanceName] = updated;
    await writeMetaStateMapRaw(clientId, map);
    const mti = computeMetaTrustIndex({ chipState: updated });
    await syncMetaColumnsToWarmupConfigBestEffort(clientId, instanceName, updated, mti.total);
    return updated;
  });
}

export async function setChipCohort(
  clientId: string,
  instanceName: string,
  cohort: ChipCohort,
  nowIso: string = new Date().toISOString()
): Promise<MetaChipState> {
  const current = await loadMetaChipState(clientId, instanceName);
  const next: MetaChipState = {
    ...current,
    cohort,
    updatedAt: nowIso,
  };
  return saveMetaChipState(clientId, instanceName, next);
}

export interface SetChipGovernorModeResult {
  ok: boolean;
  status?: number;
  error?: string;
  previousMode: ChipGovernorMode;
  mode: ChipGovernorMode;
  metaState?: MetaChipState;
}

async function syncMatureS6WarmupConfigBestEffort(
  clientId: string,
  instanceName: string,
  nowIso: string
): Promise<void> {
  try {
    let existingDays = 0;
    try {
      const { data: curRow } = await supabaseAdmin
        .from("whatsapp_warmup_configs")
        .select("days_active")
        .eq("client_id", clientId)
        .eq("instance_name", instanceName)
        .maybeSingle();
      existingDays = Math.max(0, Number((curRow as { days_active?: number } | null)?.days_active || 0));
    } catch {
      existingDays = 0;
    }

    const nextDays = Math.max(existingDays, 21);
    const fullPayload: Record<string, unknown> = {
      stage: 4,
      days_active: nextDays,
      is_quarantined: false,
      quarantine_reason: null,
      quarantine_until: null,
      career_mode: "production_light",
      rehab_until: null,
      cold_outreach_locked_until: null,
      cohort: "veteran",
      meta_fsm_state: "S6_VETERAN_STEADY",
      outbound_ramp_step: 4,
      updated_at: nowIso,
    };

    const { error } = await supabaseAdmin
      .from("whatsapp_warmup_configs")
      .update(fullPayload)
      .eq("client_id", clientId)
      .eq("instance_name", instanceName);

    if (error) {
      const code = String((error as { code?: string }).code || "");
      if (code === "PGRST204" || code === "42703") {
        await supabaseAdmin
          .from("whatsapp_warmup_configs")
          .update({
            stage: 4,
            days_active: nextDays,
            is_quarantined: false,
            quarantine_reason: null,
            quarantine_until: null,
            updated_at: nowIso,
          })
          .eq("client_id", clientId)
          .eq("instance_name", instanceName);
      }
    }
  } catch {
    /* persistência best-effort */
  }
}

/**
 * Alterna o modo operacional do Governador Anti-Ban por instância (`auto` | `mature_s6` | `free`).
 * - `auto`: fluxo completo Meta-Aware (S0 -> S6).
 * - `mature_s6`: promove imediatamente para S6_VETERAN_STEADY (Fase 4, 21+ dias) mantendo proteção do governador.
 * - `free`: desativa travas de estágio/cotas no governador preservando apenas proteção D4 banido e mutex/colisão MMZap.
 */
export async function setChipGovernorMode(params: {
  clientId: string;
  instanceName: string;
  mode: ChipGovernorMode;
  nowIso?: string;
}): Promise<SetChipGovernorModeResult> {
  const { clientId, instanceName, mode, nowIso = new Date().toISOString() } = params;
  const current = await loadMetaChipState(clientId, instanceName);
  const previousMode: ChipGovernorMode = current.governorMode || "auto";

  if ((current.permanentlyBanned || current.fsmState === "D4_RETIRED_BANNED") && mode !== "auto") {
    return {
      ok: false,
      status: 409,
      previousMode,
      mode,
      error:
        "Chip banido permanentemente (D4_RETIRED_BANNED). Use primeiro 'Reabilitar chip banido' confirmando o desbanimento na Meta.",
    };
  }

  if (mode === "mature_s6") {
    const promoted = await saveMetaChipState(clientId, instanceName, {
      ...current,
      governorMode: "mature_s6",
      governorModeUpdatedAt: nowIso,
      cohort: "veteran",
      fsmState: "S6_VETERAN_STEADY",
      previousProgressionState: "S6_VETERAN_STEADY",
      fsmEnteredAt: nowIso,
      preflight: createDefaultPreflightChecklist(true, nowIso),
      outboundRampStep: Math.max(current.outboundRampStep || 0, 4),
      outboundRampStepSince: current.outboundRampStepSince || nowIso,
      validDaysActive: Math.max(current.validDaysActive || 0, 21),
      defenseUntil: null,
      defenseReason: null,
      updatedAt: nowIso,
    });
    await syncMatureS6WarmupConfigBestEffort(clientId, instanceName, nowIso);
    return {
      ok: true,
      previousMode,
      mode,
      metaState: promoted,
    };
  }

  const next = await saveMetaChipState(clientId, instanceName, {
    ...current,
    governorMode: mode,
    governorModeUpdatedAt: nowIso,
    updatedAt: nowIso,
  });

  return {
    ok: true,
    previousMode,
    mode,
    metaState: next,
  };
}

export async function updatePreflightChecklist(
  clientId: string,
  instanceName: string,
  patch: Partial<PreflightChecklist>,
  nowIso: string = new Date().toISOString()
): Promise<MetaChipState> {
  const current = await loadMetaChipState(clientId, instanceName);
  const mergedChecklist: PreflightChecklist = {
    ...current.preflight,
    ...patch,
    completedAt: current.preflight.completedAt,
  };
  const complete = isPreflightCompleteForCohort(mergedChecklist, current.cohort);
  mergedChecklist.completedAt = complete ? (mergedChecklist.completedAt || nowIso) : null;

  let nextFsm = current.fsmState;
  let fsmEnteredAt = current.fsmEnteredAt;
  let qrPairedAt = current.qrPairedAt;
  let previousProgressionState = current.previousProgressionState;

  if (current.fsmState === "S0_PREFLIGHT" && complete && !current.permanentlyBanned) {
    nextFsm = "S1_QR_QUARANTINE";
    previousProgressionState = "S1_QR_QUARANTINE";
    fsmEnteredAt = nowIso;
    qrPairedAt = qrPairedAt || nowIso;
  }

  return saveMetaChipState(clientId, instanceName, {
    ...current,
    preflight: mergedChecklist,
    fsmState: nextFsm,
    previousProgressionState,
    fsmEnteredAt,
    qrPairedAt,
    updatedAt: nowIso,
  });
}

export async function confirmPhoneCheckin(
  clientId: string,
  instanceName: string,
  nowIso: string = new Date().toISOString()
): Promise<MetaChipState> {
  const current = await loadMetaChipState(clientId, instanceName);
  return saveMetaChipState(clientId, instanceName, {
    ...current,
    lastPhoneCheckinAt: nowIso,
    updatedAt: nowIso,
  });
}

export async function markChipBannedPermanently(
  clientId: string,
  instanceName: string,
  reason: string,
  nowIso: string = new Date().toISOString()
): Promise<MetaChipState> {
  const current = await loadMetaChipState(clientId, instanceName);
  return saveMetaChipState(clientId, instanceName, {
    ...current,
    fsmState: "D4_RETIRED_BANNED",
    fsmEnteredAt: nowIso,
    permanentlyBanned: true,
    bannedAt: current.bannedAt || nowIso,
    bannedReason: reason || "Banimento permanente (403 Forbidden)",
    defenseUntil: null,
    defenseReason: reason || "Banimento permanente (403 Forbidden)",
    lastIncidentAt: nowIso,
    severeAlerts72h: Math.max(1, current.severeAlerts72h + 1),
    updatedAt: nowIso,
  });
}

export async function enterDefenseState(
  clientId: string,
  instanceName: string,
  state: DefenseMetaState,
  reason: string,
  durationHours?: number,
  nowIso: string = new Date().toISOString()
): Promise<MetaChipState> {
  if (state === "D4_RETIRED_BANNED") {
    return markChipBannedPermanently(clientId, instanceName, reason, nowIso);
  }

  const current = await loadMetaChipState(clientId, instanceName);
  // Nunca rebaixa um chip D4_RETIRED_BANNED para D1/D3 acidentalmente
  if (current.permanentlyBanned && state !== "D2_REHAB") {
    return current;
  }

  const nowMs = new Date(nowIso).getTime();
  const defaultHours =
    state === "D1_THROTTLED" ? 12 : state === "D2_REHAB" ? 48 : 48;
  const effHours = Math.max(1, durationHours ?? defaultHours);
  const untilIso = new Date(nowMs + effHours * 3_600_000).toISOString();

  const prevProg: Exclude<MetaFsmState, DefenseMetaState> = isDefenseState(current.fsmState)
    ? current.previousProgressionState
    : current.fsmState;

  return saveMetaChipState(clientId, instanceName, {
    ...current,
    fsmState: state,
    previousProgressionState: prevProg,
    fsmEnteredAt: nowIso,
    defenseUntil: untilIso,
    defenseReason: reason,
    lastIncidentAt: nowIso,
    severeAlerts72h:
      state === "D3_QUARANTINED"
        ? current.severeAlerts72h + 1
        : current.severeAlerts72h,
    updatedAt: nowIso,
  });
}

export async function recordMetaTelemetryEvent(
  clientId: string,
  instanceName: string,
  event: {
    peerId?: string;
    isExternalOrAnchor?: boolean;
    isSavedAnchor?: boolean;
    direction?: "inbound" | "outbound";
    format?: string;
    intervalMs?: number;
    textHash?: string;
    conversationDepth?: number;
    nowIso?: string;
  }
): Promise<MetaChipState> {
  const nowIso = event.nowIso || new Date().toISOString();
  const current = await loadMetaChipState(clientId, instanceName);

  const uniquePeers = [...current.uniquePeers7d];
  const extPeers = [...current.externalOrAnchorPeers7d];
  const savedAnchors = [...current.savedAnchorPeers7d];

  if (event.peerId) {
    const cleanPeer = event.peerId.trim();
    if (cleanPeer && !uniquePeers.includes(cleanPeer)) {
      uniquePeers.push(cleanPeer);
      if (uniquePeers.length > 100) uniquePeers.shift();
    }
    if (cleanPeer && event.isExternalOrAnchor && !extPeers.includes(cleanPeer)) {
      extPeers.push(cleanPeer);
      if (extPeers.length > 100) extPeers.shift();
    }
    if (cleanPeer && event.isSavedAnchor && !savedAnchors.includes(cleanPeer)) {
      savedAnchors.push(cleanPeer);
      if (savedAnchors.length > 50) savedAnchors.shift();
    }
  }

  const intervals = [...current.intervalSamplesMs];
  if (typeof event.intervalMs === "number" && Number.isFinite(event.intervalMs) && event.intervalMs > 0) {
    intervals.push(Math.round(event.intervalMs));
    if (intervals.length > 40) intervals.shift();
  }

  const formatCounts = { ...current.formatCounts7d };
  if (event.format) {
    formatCounts[event.format] = (formatCounts[event.format] || 0) + 1;
  }

  const textHashes = [...current.recentTextHashes];
  let duplicateTextRatio = current.duplicateTextRatio7d;
  if (event.textHash) {
    const wasDuplicate = textHashes.includes(event.textHash);
    textHashes.push(event.textHash);
    if (textHashes.length > 50) textHashes.shift();
    duplicateTextRatio = Number(
      clamp(duplicateTextRatio * 0.9 + (wasDuplicate ? 0.1 : 0), 0, 1).toFixed(3)
    );
  }

  const nextDepth =
    typeof event.conversationDepth === "number" && event.conversationDepth > 0
      ? Number(((current.avgConversationDepth7d * 4 + event.conversationDepth) / 5).toFixed(2))
      : current.avgConversationDepth7d;

  return saveMetaChipState(clientId, instanceName, {
    ...current,
    uniquePeers7d: uniquePeers,
    externalOrAnchorPeers7d: extPeers,
    savedAnchorPeers7d: savedAnchors,
    totalInteractions7d: current.totalInteractions7d + 1,
    inbound7d: current.inbound7d + (event.direction === "inbound" ? 1 : 0),
    outbound7d: current.outbound7d + (event.direction === "outbound" ? 1 : 0),
    avgConversationDepth7d: nextDepth,
    intervalSamplesMs: intervals,
    formatCounts7d: formatCounts,
    duplicateTextRatio7d: duplicateTextRatio,
    recentTextHashes: textHashes,
    lastSocketEventAt: nowIso,
    updatedAt: nowIso,
  });
}

export async function advanceOutboundRampIfEligible(
  clientId: string,
  instanceName: string,
  mti: number,
  nowMs: number = Date.now()
): Promise<{ state: MetaChipState; evaluation: SafeColdCapEvaluation }> {
  const current = await loadMetaChipState(clientId, instanceName);
  const evaluation = computeSafeColdCap({
    fsmState: current.fsmState,
    outboundRampStep: current.outboundRampStep,
    outboundRampStepSince: current.outboundRampStepSince,
    coldHistory3d: current.coldHistory3d,
    coldSent7d: current.coldSent7d,
    coldReplies7d: current.coldReplies7d,
    unansweredCold7d: current.unansweredCold7d,
    hostileOptOuts7d: current.hostileOptOuts7d,
    mti,
    nowMs,
  });

  if (evaluation.canAdvanceStep && evaluation.nextStep !== null) {
    const nowIso = new Date(nowMs).toISOString();
    const updated = await saveMetaChipState(clientId, instanceName, {
      ...current,
      outboundRampStep: evaluation.nextStep,
      outboundRampStepSince: nowIso,
      updatedAt: nowIso,
    });
    return { state: updated, evaluation };
  }

  return { state: current, evaluation };
}
