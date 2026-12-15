export type WarmupStage = 1 | 2 | 3 | 4;
export type WarmupPurpose = "contingency" | "inbound" | "outbound";
export type WarmupCareerMode = "maturing" | "production_light" | "maintenance" | "rehab";
export type ExternalWarmupMode = "off" | "receive_only" | "hybrid_quarantine";
export type ChipCohort = "virgin" | "warm_existing" | "veteran";
export type ChipGovernorMode = "auto" | "mature_s6" | "free";
export type MetaFsmState =
  | "S0_PREFLIGHT"
  | "S1_QR_QUARANTINE"
  | "S2_SEEDING"
  | "S3_EXPANSION"
  | "S4_INBOUND_ACTIVE"
  | "S5_OUTBOUND_RAMP"
  | "S6_VETERAN_STEADY"
  | "D1_THROTTLED"
  | "D2_REHAB"
  | "D3_QUARANTINED"
  | "D4_RETIRED_BANNED";

export interface MetaTrustBreakdown {
  total: number;
  infraStability: number;
  graphDiversity: number;
  reciprocityHealth: number;
  behavioralEntropy: number;
  validAge: number;
  gateBlockers: string[];
  nextState: MetaFsmState | null;
  daysToPhoneCheckin: number | null;
}

export interface PreflightChecklist {
  cleanDevice: boolean;
  twoFactorEnabled: boolean;
  profileComplete: boolean;
  anchorsSavedInPhone: boolean;
  physicalWarmup48h: boolean;
  proxyApproved: boolean;
  completedAt: string | null;
}

export interface AnchorContact {
  id: string;
  name: string;
  phone: string;
  savedInPhonebook: boolean;
  active: boolean;
  lastInteractionAt: string | null;
  interactions7d: number;
  notes: string | null;
}

export interface ShadowbanMetrics {
  sent2h: number;
  delivered2h: number;
  singleTickRatio: number;
  avgAckMs: number | null;
  canaryLastRunAt: string | null;
  canaryLastOk: boolean | null;
  suspectedShadowban: boolean;
}

export interface GovernorBudgetSnapshot {
  coldUsed: number;
  coldCap: number;
  followupUsed: number;
  followupCap: number;
  maintenanceUsed: number;
  maintenanceDue: number;
  unansweredColdStreak: number;
  hourlyUsed: number;
  hourlyCap: number;
  safeDailyColdCapacity: number;
}

export type MmzapBrowserStatus =
  | "unpaired"
  | "qr_pending"
  | "needs_extension_setup"
  | "idle"
  | "running"
  | "paused_safety"
  | "error";

export interface MmzapGovernorSettings {
  enabled: boolean;
  max_concurrent_browsers: number;
  shift_duration_minutes: number;
  min_rest_minutes: number;
  max_shifts_stage1: number;
  max_shifts_stage2: number;
  max_shifts_stage3: number;
  max_sends_stage1: number;
  max_sends_stage2: number;
  max_sends_stage3: number;
  max_sends_stage4: number;
  unanswered_brake_threshold: number;
  daily_inbound_target: number;
  auto_disable_stage: 3 | 4;
  day0_cooldown_hours: number;
  allowed_start_hour: number;
  allowed_end_hour: number;
}

export const DEFAULT_MMZAP_GOVERNOR_SETTINGS: MmzapGovernorSettings = {
  enabled: true,
  max_concurrent_browsers: 2,
  shift_duration_minutes: 40,
  min_rest_minutes: 90,
  max_shifts_stage1: 1,
  max_shifts_stage2: 2,
  max_shifts_stage3: 1,
  max_sends_stage1: 4,
  max_sends_stage2: 8,
  max_sends_stage3: 6,
  max_sends_stage4: 0,
  unanswered_brake_threshold: 2,
  daily_inbound_target: 15,
  auto_disable_stage: 3,
  day0_cooldown_hours: 12,
  allowed_start_hour: 8,
  allowed_end_hour: 20,
};

export interface WarmupConfig {
  id?: string;
  client_id: string;
  instance_name: string;
  phone_number?: string | null;
  enabled: boolean;
  stage: WarmupStage; // 1: Frio, 2: Morno, 3: Quente, 4: Blindado
  stage_auto_progress: boolean; // Piloto Automático de subida de fase
  days_active: number;
  consecutive_successful_days: number;
  health_score: number; // 0 a 100%
  is_quarantined: boolean; // Circuit Breaker ativado (quarentena preventiva)
  quarantine_reason?: string | null;
  quarantine_until?: string | null;
  purpose?: WarmupPurpose; // Finalidade: Contingência (7-10d), Inbound (15-21d), Outbound (30-60d)
  profile_hydrated?: boolean; // Se nome, recado e status inicial foram aplicados
  group_auto_join?: boolean; // Se deve entrar automaticamente nos grupos cadastrados
  swarm_active?: boolean; // Se participa da malha aberta com todos os chips da colmeia
  max_groups_per_chip?: number;
  daily_target: number;
  sent_today: number;
  received_today: number;
  error_count_today: number;
  last_activity_at?: string | null;
  last_status_post_at?: string | null;
  vcard_exchanged_peers?: string[]; // Lista de instâncias com as quais já trocou vCard
  min_interval_seconds: number;
  max_interval_seconds: number;
  min_typing_seconds: number;
  max_typing_seconds: number;
  allowed_start_hour: number;
  allowed_end_hour: number;
  ai_model: string;
  ai_theme: string;
  enable_typing: boolean;
  enable_blue_ticks: boolean;
  enable_reactions: boolean;
  enable_audio: boolean;
  enable_vcard: boolean;
  enable_status_posts: boolean;
  continuous_warmup: boolean; // Continua rodando em segundo plano mesmo durante disparos comerciais
  career_mode?: WarmupCareerMode;
  rehab_until?: string | null;
  cold_outreach_locked_until?: string | null;
  external_warmup_mode?: ExternalWarmupMode;
  external_warmup_inbound_today?: number;
  external_warmup_inbound_total?: number;
  external_warmup_last_at?: string | null;
  external_mmzap_sent_today?: number;
  external_mmzap_sent_total?: number;
  mmzap_browser_enabled?: boolean;
  mmzap_browser_status?: MmzapBrowserStatus;
  mmzap_shift_started_at?: string | null;
  mmzap_last_shift_ended_at?: string | null;
  mmzap_minutes_today?: number;
  mmzap_shifts_today?: number;
  mmzap_max_sends_override?: number | null;
  mmzap_proxy_endpoint?: string | null;
  mmzap_last_error?: string | null;
  internal_groups_enabled?: boolean;
  custom_prompt?: string | null;
  cohort?: ChipCohort;
  meta_fsm_state?: MetaFsmState;
  meta_trust_index?: number;
  qr_paired_at?: string | null;
  last_phone_checkin_at?: string | null;
  outbound_ramp_step?: number;
  outbound_ramp_step_since?: string | null;
  status_cooldown_until?: string | null;
  permanently_banned?: boolean;
  banned_at?: string | null;
  banned_reason?: string | null;
  created_at?: string;
  updated_at?: string;
}

export interface WarmupGroup {
  id: string;
  client_id: string;
  invite_url: string;
  invite_code: string;
  group_jid?: string | null;
  name?: string | null;
  description?: string | null;
  origin?: "external" | "internal_swarm";
  member_count: number;
  status: "pending" | "active" | "invalid" | "full" | "restricted" | "left";
  last_error?: string | null;
  total_messages_received: number;
  total_reactions_sent: number;
  last_activity_at?: string | null;
  created_at?: string;
  updated_at?: string;
  members?: WarmupGroupMember[];
}

export interface WarmupGroupMember {
  id?: string;
  client_id: string;
  group_id: string;
  instance_name: string;
  status: "pending" | "joining" | "joined" | "left" | "error";
  joined_at?: string | null;
  last_error?: string | null;
  created_at?: string;
}

export const PURPOSE_METADATA: Record<
  WarmupPurpose,
  {
    name: string;
    badge: string;
    recommendedDays: string;
    minDays: number;
    dailyCap: number;
    description: string;
    targetUse: string;
  }
> = {
  contingency: {
    name: "Contingência / Gaveta",
    badge: "🛡️ Contingência",
    recommendedDays: "7 a 10 dias",
    minDays: 7,
    dailyCap: 20,
    description: "Chip reserva para troca rápida caso um número principal caia. Foco em grupos passivos e maturação básica.",
    targetUse: "Ficar pronto como estepe para ativação imediata.",
  },
  inbound: {
    name: "Tráfego Pago / Inbound",
    badge: "🎯 Tráfego & Leads",
    recommendedDays: "15 a 21 dias",
    minDays: 15,
    dailyCap: 40,
    description: "Para receber mensagens de campanhas (Meta Ads, Google). Foco em alta taxa de resposta, áudios e agenda.",
    targetUse: "Receber mensagens de leads desconhecidos sem tomar bloqueio.",
  },
  outbound: {
    name: "Disparo Ativo / Outbound",
    badge: "🚀 Prospecção Ativa",
    recommendedDays: "30 a 60 dias",
    minDays: 30,
    dailyCap: 70,
    description: "O aquecimento mais robusto. Para iniciar conversas frias em massa sem ter o número salvo na agenda do lead.",
    targetUse: "Disparos comerciais, SDR ativo e prospecção em escala.",
  },
};

export interface WarmupLog {
  id?: string;
  client_id: string;
  sender_instance: string;
  receiver_instance: string;
  sender_phone?: string | null;
  receiver_phone?: string | null;
  message_text: string;
  action_type: "text" | "reaction" | "audio" | "sticker" | "image" | "poll" | "presence" | "vcard" | "status" | "circuit_breaker" | "system";
  details?: Record<string, unknown> | null;
  created_at?: string;
}

export interface WarmupConversationTurn {
  sender: string;
  text: string;
  sent_at: string;
  action_type?: string;
  message_id?: string;
}

export interface WarmupConversation {
  id: string;
  client_id: string;
  instance_a: string;
  instance_b: string;
  topic: string;
  history: WarmupConversationTurn[];
  turn_count: number;
  max_turns: number;
  last_sender?: string | null;
  status: "active" | "finished";
  next_turn_at: string;
  created_at?: string;
  updated_at?: string;
}

export type ChipReadinessTier =
  | "blocked"
  | "nursery"
  | "inbound_ready"
  | "outbound_light"
  | "outbound_ready"
  | "veteran";

export interface ChipReadinessSummary {
  score: number;
  tier: ChipReadinessTier;
  tierLabel: string;
  badge: string;
  isVeteran: boolean;
  coldOutreachAllowed: boolean;
  safeDailyColdCapacity: number;
  daysActive: number;
  stage: WarmupStage;
  healthScore: number;
  blockers: string[];
}

export const STAGE_DEFAULTS: Record<
  WarmupStage,
  {
    name: string;
    badge: string;
    description: string;
    recommendedDays: string;
    dailyTarget: number;
    minInterval: number;
    maxInterval: number;
    readiness: "Iniciante" | "Em Aquecimento" | "Quase Pronto" | "Blindado / Pronto para Vendas";
  }
> = {
  1: {
    name: "Fase 1 · Frio",
    badge: "🧊 Frio",
    description: "Berçário para chip novo ou recém-ativado (dias 1 a 3). Prioriza receber mensagens (MMZap + grupos) com intervalos longos e troca de vCards para criar raiz na agenda.",
    recommendedDays: "Dias 1 a 3",
    dailyTarget: 10,
    minInterval: 180,
    maxInterval: 360,
    readiness: "Iniciante",
  },
  2: {
    name: "Fase 2 · Morno",
    badge: "☕ Morno",
    description: "Chip com primeiros dias concluídos com sucesso (dias 4 a 7). Pronto para tráfego inbound, com áudios PTT Opus, reações com emoji e tiques azuis.",
    recommendedDays: "Dias 4 a 7",
    dailyTarget: 25,
    minInterval: 120,
    maxInterval: 240,
    readiness: "Em Aquecimento",
  },
  3: {
    name: "Fase 3 · Quente",
    badge: "🔥 Quente",
    description: "Volume operacional saudável (dias 8 a 14). Pronto para prospecção leve gradual, postagem de status (Stories) e participação em grupos internos.",
    recommendedDays: "Dias 8 a 14",
    dailyTarget: 50,
    minInterval: 90,
    maxInterval: 180,
    readiness: "Quase Pronto",
  },
  4: {
    name: "Fase 4 · Blindado",
    badge: "🛡️ Blindado",
    description: "Chip maturado com alta reputação (dia 15+; selo Veterano a partir do dia 21+). Liberado com segurança para campanhas comerciais de escala com aquecimento contínuo.",
    recommendedDays: "Dia 15 em diante",
    dailyTarget: 70,
    minInterval: 60,
    maxInterval: 150,
    readiness: "Blindado / Pronto para Vendas",
  },
};
