import type { MmzapWorkerSessionStatus } from "@/lib/warmup/mmzap-browser-client";
import type {
  AnchorContact,
  ChipCohort,
  ChipGovernorMode,
  ExternalWarmupMode,
  GovernorBudgetSnapshot,
  MetaFsmState,
  MetaTrustBreakdown,
  MmzapBrowserStatus,
  MmzapGovernorSettings,
  PreflightChecklist,
  ShadowbanMetrics,
  WarmupConfig,
  WarmupLog,
  WarmupPurpose,
  WarmupStage,
} from "@/lib/warmup/warmup-types";

export type { ChipGovernorMode };

export interface MmzapWorkerSessionView extends MmzapWorkerSessionStatus {
  sessionLoggedOut?: boolean;
  mmzapWatchdogRecoveries?: number;
  lastWatchdogCheckAt?: string | null;
}

export function toMmzapSessionView(
  session?: MmzapWorkerSessionStatus | null
): MmzapWorkerSessionView | null {
  if (!session) return null;
  return session as MmzapWorkerSessionView;
}

export interface PhoneCheckinStatus {
  lastCheckinAt: string | null;
  daysSinceCheckin: number | null;
  daysRemaining: number | null;
  level: "ok" | "warning" | "critical" | "unknown";
  message: string;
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

export interface ChipMetaStateView {
  cohort: ChipCohort;
  governorMode?: ChipGovernorMode;
  governorModeUpdatedAt?: string | null;
  fsmState: MetaFsmState;
  recommendedState?: MetaFsmState;
  shouldTransition?: boolean;
  transitionReason?: string | null;
  policyLabel?: string;
  policyDescription?: string;
  allowColdOutreach?: boolean;
  allowInboundCommercial?: boolean;
  mti: MetaTrustBreakdown;
  coldCap: SafeColdCapEvaluation;
  phoneCheckin: PhoneCheckinStatus;
  preflight: PreflightChecklist;
  shadowban: ShadowbanMetrics;
  budget: GovernorBudgetSnapshot;
  validDaysActive?: number;
  uniquePeers7dCount?: number;
  externalOrAnchorPeers7dCount?: number;
  savedAnchorPeers7dCount?: number;
  defenseUntil?: string | null;
  defenseReason?: string | null;
  permanentlyBanned?: boolean;
  bannedAt?: string | null;
  bannedReason?: string | null;
  outboundRampStep?: number;
  qrPairedAt?: string | null;
  proxyHosting?: boolean;
  proxyForeign?: boolean;
}

export const META_FSM_UI: Record<
  MetaFsmState,
  {
    shortLabel: string;
    description: string;
    tone: "neutral" | "info" | "success" | "warning" | "danger";
  }
> = {
  S0_PREFLIGHT: {
    shortLabel: "S0 Pré-Voo",
    description: "Aguardando checklist físico (aparelho limpo, 2FA, perfil e proxy BR).",
    tone: "neutral",
  },
  S1_QR_QUARANTINE: {
    shortLabel: "S1 Quarentena QR",
    description: "Modo passivo pós-pareamento (24–48h): zero envio ativo, grupo ou Status.",
    tone: "danger",
  },
  S2_SEEDING: {
    shortLabel: "S2 Berçário",
    description: "Recebimento de âncoras/veteranos e lurking passivo em grupos.",
    tone: "info",
  },
  S3_EXPANSION: {
    shortLabel: "S3 Expansão",
    description: "Conversas leves com âncoras, áudios únicos, reações e Status restrito.",
    tone: "info",
  },
  S4_INBOUND_ACTIVE: {
    shortLabel: "S4 Inbound",
    description: "Pronto para receber leads orgânicos e tráfego pago sem disparo frio.",
    tone: "success",
  },
  S5_OUTBOUND_RAMP: {
    shortLabel: "S5 Rampa Fria",
    description: "Prospecção fria escalonada (5→10→18→28→40→60/dia) com diluição 4:1.",
    tone: "success",
  },
  S6_VETERAN_STEADY: {
    shortLabel: "S6 Veterano",
    description: "Operação plena com manutenção contínua e monitoramento de entrega.",
    tone: "success",
  },
  D1_THROTTLED: {
    shortLabel: "D1 Freio",
    description: "Alerta amarelo: cota reduzida pela metade e disparo frio pausado.",
    tone: "warning",
  },
  D2_REHAB: {
    shortLabel: "D2 Reabilitação",
    description: "48h controlado: responde apenas inbound real e âncoras (frio travado).",
    tone: "danger",
  },
  D3_QUARANTINED: {
    shortLabel: "D3 Quarentena",
    description: "Parada total preventiva após desconexão severa ou surto de erros.",
    tone: "danger",
  },
  D4_RETIRED_BANNED: {
    shortLabel: "D4 Banido (403)",
    description: "Banimento confirmado (403). Nunca auto-libera; exige revisão ou hotswap.",
    tone: "danger",
  },
};

export const COHORT_UI: Record<
  ChipCohort,
  {
    shortLabel: string;
    label: string;
    hint: string;
  }
> = {
  virgin: {
    shortLabel: "Virgem",
    label: "Virgem (SIM novo)",
    hint: "48h pós-QR passivo e maturação completa de 14–21 dias.",
  },
  warm_existing: {
    shortLabel: "Usado",
    label: "Usado (1–6 meses)",
    hint: "24h pós-QR passivo e rampa intermediária (7–14 dias).",
  },
  veteran: {
    shortLabel: "Veterano",
    label: "Veterano (6+ meses)",
    hint: "24h estável pós-QR para liberar inbound e rampa em 3–7 dias.",
  },
};

export const GOVERNOR_MODE_UI: Record<
  ChipGovernorMode,
  {
    label: string;
    shortLabel: string;
    description: string;
  }
> = {
  auto: {
    label: "Automático",
    shortLabel: "Automático (Anti-Ban)",
    description: "Segue os estágios S0→S6 e quarentena automática para proteger números novos.",
  },
  mature_s6: {
    label: "Maduro (S6)",
    shortLabel: "Maduro S6",
    description: "Promove na hora para Veterano S6 (Fase 4), liberando disparos com proteção de ritmo.",
  },
  free: {
    label: "Livre",
    shortLabel: "Modo Livre",
    description: "Desativa travas de estágio e cotas do aquecedor para disparos livres neste chip.",
  },
};

export type ColdReadinessTier =
  | "offline"
  | "quarantined"
  | "rehab"
  | "low_health"
  | "cold_locked"
  | "nursery"
  | "reduced"
  | "ready"
  | "veteran";

export interface ChipColdReadiness {
  safeDailyCold: number;
  baseDailyCold: number;
  tier: ColdReadinessTier;
  isConnected: boolean;
  isEligibleForCold: boolean;
  isMaturing: boolean;
  pillLabel: string;
  detailLabel: string;
  daysActive: number;
  stage: WarmupStage;
  healthScore: number;
}

export interface FleetColdReadinessSummary {
  totalSafeDailyCold: number;
  benchmarkMin: number;
  benchmarkMax: number;
  readyChipsCount: number;
  veteranChipsCount: number;
  maturingChipsCount: number;
  blockedChipsCount: number;
  offlineChipsCount: number;
  connectedChipsCount: number;
}

export const FLEET_COLD_BENCHMARK_MIN = 120;
export const FLEET_COLD_BENCHMARK_MAX = 150;

export function isInstanceConnected(status?: string | null): boolean {
  return status === "open" || status === "connected";
}

export function hasChipDatacenterWarning(item: InstanceItem): boolean {
  if (item.metaState?.proxyHosting) return true;
  return [...(item.day0_warnings || []), ...(item.network_warnings || [])].some((warn) =>
    /datacenter|hosting|asn|hospedagem/i.test(warn)
  );
}

export function hasChipForeignProxyWarning(item: InstanceItem): boolean {
  if (item.metaState?.proxyForeign) return true;
  return [...(item.day0_warnings || []), ...(item.network_warnings || [])].some((warn) =>
    /estrangeir|fora do brasil|country/i.test(warn)
  );
}

export function isChipMmzapQrRequired(
  config?: WarmupConfig | null,
  workerSession?: MmzapWorkerSessionView | null
): boolean {
  const lastErr = String(config?.mmzap_last_error || "").toLowerCase();
  return Boolean(
    workerSession?.sessionLoggedOut ||
      lastErr === "qr_required" ||
      lastErr.includes("qr_required") ||
      config?.mmzap_browser_status === "qr_pending"
  );
}

export function isChipMmzapNeedsPairing(
  item: InstanceItem,
  workerSession?: MmzapWorkerSessionView | null
): boolean {
  if (!isInstanceConnected(item.connection_status) || item.orphan) return false;
  const status = item.config?.mmzap_browser_status || "unpaired";
  return status === "unpaired" || isChipMmzapQrRequired(item.config, workerSession);
}

export function computeChipColdReadiness(
  item: InstanceItem,
  nowMs: number = Date.now()
): ChipColdReadiness {
  const cfg = item.config;
  const isConnected = isInstanceConnected(item.connection_status);
  const daysActive = Math.max(1, Math.floor(Number(cfg?.days_active || 1)));
  const stage = Math.min(4, Math.max(1, Math.floor(Number(cfg?.stage || 1)))) as WarmupStage;
  const healthScore =
    typeof cfg?.health_score === "number" && Number.isFinite(cfg.health_score)
      ? Math.round(cfg.health_score)
      : 100;
  const meta = item.metaState;

  // Se o backend retornou estado Meta-Aware completo, respeita a FSM e a Rampa Segura
  if (meta) {
    if (meta.fsmState === "D4_RETIRED_BANNED" || meta.permanentlyBanned) {
      return {
        safeDailyCold: 0,
        baseDailyCold: 0,
        tier: "low_health",
        isConnected,
        isEligibleForCold: false,
        isMaturing: false,
        pillLabel: "Banido D4 · 0 frios/dia",
        detailLabel: meta.bannedReason || "Chip aposentado por banimento 403.",
        daysActive,
        stage,
        healthScore,
      };
    }

    if (!isConnected) {
      return {
        safeDailyCold: 0,
        baseDailyCold: 0,
        tier: "offline",
        isConnected: false,
        isEligibleForCold: false,
        isMaturing: false,
        pillLabel: "Offline · 0 frios/dia",
        detailLabel: "Reconecte o chip no WhatsApp para liberar a cota de prospecção.",
        daysActive,
        stage,
        healthScore,
      };
    }

    if (meta.governorMode === "free") {
      const freeCap = Math.max(meta.coldCap?.safeDailyColdCap || 0, 60);
      return {
        safeDailyCold: freeCap,
        baseDailyCold: freeCap,
        tier: "veteran",
        isConnected: true,
        isEligibleForCold: true,
        isMaturing: false,
        pillLabel: "Modo livre · Sem trava",
        detailLabel:
          "Travas do aquecedor desativadas manualmente para este chip (mantém apenas proteção contra ban D4 e colisão MMZap).",
        daysActive,
        stage,
        healthScore,
      };
    }

    if (meta.fsmState === "D3_QUARANTINED" || cfg?.is_quarantined) {
      return {
        safeDailyCold: 0,
        baseDailyCold: 0,
        tier: "quarantined",
        isConnected: true,
        isEligibleForCold: false,
        isMaturing: false,
        pillLabel: "Quarentena D3 · 0 frios/dia",
        detailLabel: meta.defenseReason || "Chip em quarentena preventiva; prospecção pausada.",
        daysActive,
        stage,
        healthScore,
      };
    }

    if (meta.fsmState === "D2_REHAB" || cfg?.career_mode === "rehab") {
      return {
        safeDailyCold: 0,
        baseDailyCold: 0,
        tier: "rehab",
        isConnected: true,
        isEligibleForCold: false,
        isMaturing: false,
        pillLabel: "Reabilitação D2 · 0 frios/dia",
        detailLabel: "48h operando apenas com inbound real e âncoras; frio bloqueado.",
        daysActive,
        stage,
        healthScore,
      };
    }

    if (meta.fsmState === "D1_THROTTLED") {
      return {
        safeDailyCold: 0,
        baseDailyCold: 0,
        tier: "cold_locked",
        isConnected: true,
        isEligibleForCold: false,
        isMaturing: false,
        pillLabel: "Freio D1 · 0 frios/dia",
        detailLabel: meta.defenseReason || "Alerta amarelo ativo; disparos frios pausados.",
        daysActive,
        stage,
        healthScore,
      };
    }

    if (meta.fsmState !== "S5_OUTBOUND_RAMP" && meta.fsmState !== "S6_VETERAN_STEADY") {
      const fsmLabel = META_FSM_UI[meta.fsmState]?.shortLabel || meta.fsmState;
      return {
        safeDailyCold: 0,
        baseDailyCold: 0,
        tier: "nursery",
        isConnected: true,
        isEligibleForCold: false,
        isMaturing: true,
        pillLabel: `${fsmLabel} · 0 frios/dia`,
        detailLabel:
          meta.mti.gateBlockers[0] ||
          `Aguardando progressão para S5 Rampa Fria (MTI ${meta.mti.total}/100).`,
        daysActive,
        stage,
        healthScore,
      };
    }

    const safeCap = Math.max(0, meta.coldCap.safeDailyColdCap);
    const isVet = meta.fsmState === "S6_VETERAN_STEADY";
    return {
      safeDailyCold: safeCap,
      baseDailyCold: safeCap,
      tier: safeCap === 0 ? "cold_locked" : isVet ? "veteran" : "ready",
      isConnected: true,
      isEligibleForCold: safeCap > 0,
      isMaturing: false,
      pillLabel:
        safeCap === 0
          ? "Trava fria · 0 frios/dia"
          : isVet
            ? `Veterano: ${safeCap} frios/dia`
            : `Rampa S5: ${safeCap} frios/dia`,
      detailLabel:
        meta.coldCap.stepBlockers[0] ||
        `MTI ${meta.mti.total}/100 · Degrau ${meta.coldCap.currentStep + 1} da rampa segura.`,
      daysActive,
      stage,
      healthScore,
    };
  }

  const isQuarantined = Boolean(cfg?.is_quarantined);
  const isRehab = cfg?.career_mode === "rehab";
  const coldLockMs = cfg?.cold_outreach_locked_until
    ? Date.parse(cfg.cold_outreach_locked_until)
    : Number.NaN;
  const isColdLocked = Number.isFinite(coldLockMs) && coldLockMs > nowMs;

  let baseDailyCold = 0;
  let isVeteran = false;
  if (daysActive >= 21 && stage >= 4 && healthScore >= 90) {
    baseDailyCold = 80;
    isVeteran = true;
  } else if (daysActive >= 15 && stage >= 4) {
    baseDailyCold = 50;
  } else if (daysActive >= 11 && stage >= 3) {
    baseDailyCold = 30;
  } else if (daysActive >= 7 && stage >= 2) {
    baseDailyCold = 15;
  }

  if (!isConnected) {
    return {
      safeDailyCold: 0,
      baseDailyCold,
      tier: "offline",
      isConnected: false,
      isEligibleForCold: false,
      isMaturing: false,
      pillLabel: "Offline · 0 frios/dia",
      detailLabel: "Reconecte o chip no WhatsApp para liberar a cota de prospecção.",
      daysActive,
      stage,
      healthScore,
    };
  }

  if (isQuarantined) {
    return {
      safeDailyCold: 0,
      baseDailyCold,
      tier: "quarantined",
      isConnected: true,
      isEligibleForCold: false,
      isMaturing: false,
      pillLabel: "Quarentena · 0 frios/dia",
      detailLabel: "Chip em quarentena preventiva; prospecção fria pausada.",
      daysActive,
      stage,
      healthScore,
    };
  }

  if (isRehab) {
    return {
      safeDailyCold: 0,
      baseDailyCold,
      tier: "rehab",
      isConnected: true,
      isEligibleForCold: false,
      isMaturing: false,
      pillLabel: "Reabilitação · 0 frios/dia",
      detailLabel: "Chip em reabilitação após incidente; somente aquecimento.",
      daysActive,
      stage,
      healthScore,
    };
  }

  if (healthScore < 40) {
    return {
      safeDailyCold: 0,
      baseDailyCold,
      tier: "low_health",
      isConnected: true,
      isEligibleForCold: false,
      isMaturing: false,
      pillLabel: "Saúde crítica · 0 frios/dia",
      detailLabel: `Saúde em ${healthScore}% (<40%); prospecção bloqueada até recuperar.`,
      daysActive,
      stage,
      healthScore,
    };
  }

  if (isColdLocked) {
    return {
      safeDailyCold: 0,
      baseDailyCold,
      tier: "cold_locked",
      isConnected: true,
      isEligibleForCold: false,
      isMaturing: false,
      pillLabel: "Trava fria · 0 frios/dia",
      detailLabel: "Prospecção fria temporariamente travada por segurança.",
      daysActive,
      stage,
      healthScore,
    };
  }

  if (baseDailyCold === 0) {
    const label =
      daysActive < 7
        ? `Berçário (Dia ${daysActive}/7)`
        : `Maturação (Fase ${stage} · Dia ${daysActive})`;
    return {
      safeDailyCold: 0,
      baseDailyCold: 0,
      tier: "nursery",
      isConnected: true,
      isEligibleForCold: false,
      isMaturing: true,
      pillLabel: label,
      detailLabel:
        daysActive < 7
          ? `Dias 1–6 são exclusivos de maturação (faltam ${Math.max(1, 7 - daysActive)} dia(s) para liberar 15 frios/dia na Fase 2).`
          : "Aguardando evolução para Fase 2+ para liberar envios frios.",
      daysActive,
      stage,
      healthScore,
    };
  }

  if (healthScore < 75) {
    const halved = Math.floor(baseDailyCold / 2);
    return {
      safeDailyCold: halved,
      baseDailyCold,
      tier: "reduced",
      isConnected: true,
      isEligibleForCold: halved > 0,
      isMaturing: false,
      pillLabel: `Reduzido: ${halved} frios/dia`,
      detailLabel: `Saúde em ${healthScore}% (40–74%): cota segura reduzida à metade de ${baseDailyCold}/dia.`,
      daysActive,
      stage,
      healthScore,
    };
  }

  if (isVeteran) {
    return {
      safeDailyCold: 80,
      baseDailyCold: 80,
      tier: "veteran",
      isConnected: true,
      isEligibleForCold: true,
      isMaturing: false,
      pillLabel: "Veterano: 80 frios/dia",
      detailLabel: `Dia ${daysActive} · Fase 4 · Saúde ${healthScore}% (≥90%). Capacidade máxima segura.`,
      daysActive,
      stage,
      healthScore,
    };
  }

  return {
    safeDailyCold: baseDailyCold,
    baseDailyCold,
    tier: "ready",
    isConnected: true,
    isEligibleForCold: true,
    isMaturing: false,
    pillLabel: `Pronto: ${baseDailyCold} frios/dia`,
    detailLabel: `Dia ${daysActive} · Fase ${stage} · Saúde ${healthScore}%. Liberado para prospecção fria.`,
    daysActive,
    stage,
    healthScore,
  };
}

export function computeFleetColdReadiness(
  items: InstanceItem[],
  nowMs: number = Date.now()
): FleetColdReadinessSummary {
  const managed = items.filter((item) => !item.orphan);
  let totalSafeDailyCold = 0;
  let readyChipsCount = 0;
  let veteranChipsCount = 0;
  let maturingChipsCount = 0;
  let blockedChipsCount = 0;
  let offlineChipsCount = 0;
  let connectedChipsCount = 0;

  for (const item of managed) {
    const r = computeChipColdReadiness(item, nowMs);
    if (r.isConnected) connectedChipsCount += 1;
    if (r.tier === "offline") {
      offlineChipsCount += 1;
    } else if (r.isMaturing) {
      maturingChipsCount += 1;
    } else if (r.isEligibleForCold) {
      totalSafeDailyCold += r.safeDailyCold;
      readyChipsCount += 1;
      if (r.tier === "veteran") veteranChipsCount += 1;
    } else {
      blockedChipsCount += 1;
    }
  }

  return {
    totalSafeDailyCold,
    benchmarkMin: FLEET_COLD_BENCHMARK_MIN,
    benchmarkMax: FLEET_COLD_BENCHMARK_MAX,
    readyChipsCount,
    veteranChipsCount,
    maturingChipsCount,
    blockedChipsCount,
    offlineChipsCount,
    connectedChipsCount,
  };
}

export interface ChipDeliveryMetrics {
  outbound: number;
  deliveredRate: number;
  readRate: number;
  replyRate: number;
  failed: number;
}

export interface InstanceItem {
  instance_name: string;
  connection_status: string;
  phone_number: string | null;
  orphan?: boolean;
  config: WarmupConfig;
  day0_warnings?: string[];
  day0_status?: "pending" | "warning" | "ok";
  network_warnings?: string[];
  flaps_24h?: number;
  soft_recovery?: boolean;
  metrics?: ChipDeliveryMetrics | null;
  passport?: {
    ban_count?: number;
    last_ban_at?: string | null;
    last_ban_reason?: string | null;
    previous_instances?: string[];
  } | null;
  proxy: {
    enabled: boolean;
    host: string | null;
    port: string | null;
    protocol: string;
  };
  metaState?: ChipMetaStateView | null;
}

export interface ExternalDiagnostic {
  instance_name: string;
  shield_mode: ExternalWarmupMode;
  inbound_today: number;
  inbound_total: number;
  last_received_at: string | null;
  webhook_ok: boolean;
  webhook_url: string | null;
  recent_webhook_upsert_at: string | null;
}

export interface SelfHealingActionRecord {
  id: string;
  instance_name: string;
  issue: string;
  resolution: string;
  status: "fixed" | "needs_attention";
  created_at: string;
}

export interface QuarantineEntry {
  id?: string;
  instance_name: string;
  canonical_sender_phone: string;
  sender_name: string | null;
  message_preview: string | null;
  classification: string;
  seen_count: number;
  last_seen_at: string;
  promoted_to_crm_at: string | null;
}

export interface WarmupStats {
  totalChips: number;
  activeWarmup: number;
  connectedChips?: number;
  orphanChips?: number;
  totalSentToday: number;
  totalReceivedToday: number;
  totalGroups?: number;
  mmzapInboundToday?: number;
  mmzapSentToday?: number;
}

export type GlobalSettings = {
  ai_model: string;
  ai_theme: string;
  allowed_start_hour: number;
  allowed_end_hour: number;
  min_interval_seconds: number;
  max_interval_seconds: number;
  min_typing_seconds: number;
  max_typing_seconds: number;
  enable_typing: boolean;
  enable_blue_ticks: boolean;
  enable_reactions: boolean;
  enable_audio: boolean;
  enable_vcard: boolean;
  enable_status_posts: boolean;
  stage_auto_progress: boolean;
  continuous_warmup: boolean;
  auto_warmup_new_chips: boolean;
  custom_prompt: string;
  daily_owner_summary_enabled?: boolean;
  daily_owner_summary_phone?: string;
  default_profile_avatar_urls?: string;
};

export type {
  AnchorContact,
  ChipCohort,
  ExternalWarmupMode,
  GovernorBudgetSnapshot,
  MetaFsmState,
  MetaTrustBreakdown,
  MmzapBrowserStatus,
  MmzapGovernorSettings,
  PreflightChecklist,
  ShadowbanMetrics,
  WarmupConfig,
  WarmupLog,
  WarmupPurpose,
  WarmupStage,
};
