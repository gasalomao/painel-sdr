import { detectBotOrUraLoop, isExplicitOptOutRequest, type GuardHistoryMessage } from "@/lib/agent-guards";
import { isChatRowInbound, isChatRowOutbound } from "@/lib/chat-direction";
import { getBrazilPhoneVariants, isInstagramJid } from "@/lib/jid-utils";
import { leadRowToTemplateContext, renderTemplate, type TemplateContext } from "@/lib/template-vars";
import { supabaseAdmin } from "@/lib/supabase_admin";

const IG_WINDOW_24H_MS = 24 * 60 * 60 * 1000;
const IG_WINDOW_SAFE_MARGIN_MS = 30 * 60 * 1000; // 30 min de segurança (23.5h)
const IG_SOFT_TOUCH_BEFORE_EXPIRY_MS = 6 * 60 * 60 * 1000; // T+18h (6h antes de fechar 24h)

function isInstagramJidSafe(jid: string | null | undefined): boolean {
  if (!jid) return false;
  if (typeof isInstagramJid === "function") return isInstagramJid(jid);
  return /^(?:ig:\d{5,30}|ig-pending:[a-z0-9._]{1,30})$/i.test(String(jid).trim());
}

export type WeekendGuardSetting = "sunday_only" | "sat_sun" | "none";

export type FollowupStage =
  | "no_reply_after_open"
  | "replied_no_offer"
  | "preview_sent_not_opened"
  | "preview_opened_silent"
  | "proposal_sent_silent"
  | "scheduled_callback"
  | "do_not_send";

export type FollowupDecisionAction =
  | "send"
  | "cancel"
  | "block"
  | "reschedule"
  | "defer"
  | "vetoed";

export type CrossSellServiceTag =
  | "trafego_pago"
  | "social_media"
  | "gmn"
  | "manutencao_mensal";

export interface IntelligentFollowupBusinessHours {
  start: string; // HH:MM
  end: string; // HH:MM
  timezone: string; // America/Sao_Paulo
}

export interface IntelligentFollowupTemplates {
  cold: string[];
  post_preview_not_opened: string[];
  post_preview_opened: string[];
  proposal_sent: string[];
  scheduled_callback: string;
}

export type FollowupStrategyPreset =
  | "felipe_consultive"
  | "sites_closer_aula"
  | "generic_neutral"
  | "custom";

export interface NicheSaturdayRules {
  mode: "agent_default" | "smart_by_niche";
  saturday_morning_start?: string; // default "09:00"
  saturday_morning_end?: string; // default "13:00"
  allow_saturday_niches?: string[];
  block_saturday_niches?: string[];
}

export interface IntelligentFollowupStrategyConfig {
  enabled: boolean;
  preset: FollowupStrategyPreset;
  cold_delays_days: number[];
  post_preview_delays_days: number[];
  max_attempts: number;
  max_attempts_cold?: number;
  max_attempts_post_preview?: number;
  min_interval_hours: number;
  business_hours: IntelligentFollowupBusinessHours;
  weekend_guard: WeekendGuardSetting;
  niche_saturday_rules?: NicheSaturdayRules;
  allow_same_day_for_secretary?: boolean;
  secretary_same_day_delay_hours?: number;
  use_initial_hook?: boolean;
  daily_cap_per_instance: number;
  daily_cap_per_tenant: number;
  allow_after_human_handoff_post_preview: boolean;
  human_handoff_cooldown_hours: number;
  breakup_on_last_step: boolean;
  ai_contextual_enabled: boolean;
  ai_model?: string;
  tone_instructions: string;
  templates: IntelligentFollowupTemplates;
}

export interface ScheduledCallbackRecord {
  scheduled_at: string;
  reason: string;
  created_at: string;
  remote_jid: string;
  client_id: string;
  agent_id?: number | null;
}

export interface ExternalBotCheckInput {
  remoteJid?: string | null;
  pushName?: string | null;
  verifiedName?: string | null;
  isVerifiedBusiness?: boolean;
  isRegisteredActiveLead?: boolean;
  messageText?: string | null;
  recentInboundTexts?: string[];
}

export interface ExternalBotCheckResult {
  isBot: boolean;
  reason: string | null;
  matchedBrand?: string | null;
}

export interface FollowupHistoryMessage {
  content?: string | null;
  sender_type?: string | null;
  sender?: string | null;
  is_from_me?: boolean | null;
  created_at?: string | null;
  message_id?: string | null;
}

export interface FollowupChipHealthSnapshot {
  connected: boolean;
  quarantined?: boolean;
  inRehab?: boolean;
  isNursery?: boolean;
  lowHealth?: boolean;
  externalShieldBlocked?: boolean;
  reason?: string | null;
}

export interface FollowupGuardCheck {
  lockNumber: number;
  code: string;
  passed: boolean;
  action?: FollowupDecisionAction;
  reason: string;
  rescheduleAtIso?: string;
}

export interface EvaluateFollowupLocksInput {
  strategy: IntelligentFollowupStrategyConfig;
  now?: Date;
  remoteJid: string;
  channel?: "whatsapp" | "instagram";
  pushName?: string | null;
  verifiedName?: string | null;
  isVerifiedBusiness?: boolean;
  isRegisteredActiveLead?: boolean;
  lead?: {
    id?: number | null;
    nome_negocio?: string | null;
    ramo_negocio?: string | null;
    categoria?: string | null;
    telefone?: string | null;
    status?: string | null;
    previa_status?: string | null;
    link_previa?: string | null;
    previa_link_enviado_em?: string | null;
    opt_out?: boolean | null;
    business_details?: Record<string, unknown> | null;
  } | null;
  session?: {
    bot_status?: string | null;
    paused_by?: string | null;
    paused_at?: string | null;
    resume_at?: string | null;
    last_customer_message_at?: string | null;
    ig_window_expires_at?: string | null;
  } | null;
  messages: FollowupHistoryMessage[];
  attemptsSent: number;
  lastFollowupSentAt?: string | null;
  hasActiveFutureAppointment?: boolean;
  scheduledCallback?: ScheduledCallbackRecord | null;
  dailyInstanceCount?: number;
  dailyTenantCount?: number;
  chipHealth?: FollowupChipHealthSnapshot | null;
  previewOpenedAt?: string | null;
  lastCustomerInboundAt?: string | null;
  igWindowExpiresAt?: string | null;
  instagramFollowupBefore24h?: boolean;
  instagramFollowupWaFallback?: boolean;
}

export interface EvaluateFollowupLocksResult {
  allowed: boolean;
  action: FollowupDecisionAction;
  stage: FollowupStage;
  blockingLock: FollowupGuardCheck | null;
  checks: FollowupGuardCheck[];
  rescheduleAtIso?: string;
  reason: string;
  isBreakupStep: boolean;
  callbackContext?: ScheduledCallbackRecord | null;
  igWindowExpiresAt?: string | null;
  whatsappFallbackRecommended?: boolean;
}

export interface ContextualClassifierOutput {
  stage: FollowupStage;
  should_send: boolean;
  veto_reason?: string | null;
  message?: string | null;
}

export type ContextualAiRunner = (input: {
  prompt: string;
  modelRef: string;
  clientId: string;
}) => Promise<ContextualClassifierOutput | null>;

export interface EvaluateFollowupFullResult extends EvaluateFollowupLocksResult {
  message: string | null;
  usedAi: boolean;
  usedFallbackTemplate: boolean;
  vetoReason?: string | null;
}

export const FELIPE_CONSULTIVE_FOLLOWUP_STRATEGY: IntelligentFollowupStrategyConfig = {
  enabled: true,
  preset: "felipe_consultive",
  cold_delays_days: [3, 6, 9],
  post_preview_delays_days: [1, 3, 6],
  max_attempts: 3,
  min_interval_hours: 24,
  business_hours: {
    start: "08:30",
    end: "19:30",
    timezone: "America/Sao_Paulo",
  },
  weekend_guard: "sunday_only",
  daily_cap_per_instance: 25,
  daily_cap_per_tenant: 80,
  allow_after_human_handoff_post_preview: false,
  human_handoff_cooldown_hours: 24,
  breakup_on_last_step: true,
  ai_contextual_enabled: true,
  tone_instructions:
    "Escreva em português natural do Brasil, máximo de 2 linhas curtas de WhatsApp, tom consultivo e respeitoso sem parecer vendedor insistente. Sem emojis excessivos, sem asteriscos e sem pressão. No último toque, faça um encerramento elegante deixando a porta aberta.",
  templates: {
    cold: [
      "{{saudacao}}! Passando rapidinho só pra ver se você chegou a ver minha mensagem sobre a {{empresa_curta}}. Faz sentido conversarmos rapidinho por aqui?",
      "{{saudacao}}! Sei que a rotina aí é corrida, então vou ser breve: ainda vale te mostrar aquela ideia de presença no Google pra {{empresa_curta}}?",
      "{{saudacao}}! Prometo não te incomodar mais por aqui. Se em algum momento fizer sentido revisarmos o site da {{empresa_curta}}, é só me dar um toque. Bom trabalho!",
    ],
    post_preview_not_opened: [
      "{{saudacao}}! Só confirmando se você conseguiu abrir a prévia da {{empresa_curta}} certinho pelo celular.",
      "{{saudacao}}! Queria saber o que achou da ideia da prévia da {{empresa_curta}}. Se quiser ajustar fotos, cores ou textos, me fala que alinhamos certinho.",
      "{{saudacao}}! Prometo não insistir mais por aqui. Vou deixar a prévia da {{empresa_curta}} disponível só até amanhã caso queira dar uma olhada com calma.",
    ],
    post_preview_opened: [
      "{{saudacao}}! Vi que você chegou a dar uma olhada na prévia da {{empresa_curta}}. Ficou alguma dúvida ou tem algum detalhe que você mudaria?",
      "{{saudacao}}! Sobre a prévia da {{empresa_curta}} que você conferiu: se quiser, te explico rapidinho como funciona pra colocar no ar no domínio próprio de vocês.",
      "{{saudacao}}! Vou liberar o espaço da prévia da {{empresa_curta}} amanhã, então deixo o convite aberto: se quiser colocar no ar, me avisa por aqui. Sucesso!",
    ],
    proposal_sent: [
      "{{saudacao}}! Conseguiu dar uma olhada na proposta da {{empresa_curta}}? Se tiver qualquer dúvida sobre prazo ou forma de pagamento, me chama aqui.",
      "{{saudacao}}! Passando só pra saber se a proposta da {{empresa_curta}} fez sentido ou se prefere ajustar alguma condição antes de avançarmos.",
      "{{saudacao}}! Sem pressão por aqui — vou encerrar o acompanhamento pra não te incomodar, mas se quiser retomar a proposta da {{empresa_curta}}, continuo à disposição.",
    ],
    scheduled_callback:
      "{{saudacao}}! Conforme combinamos de falar hoje ({{callback_reason}}), passando por aqui pra retomarmos sobre a {{empresa_curta}}. Tudo certo por aí?",
  },
};

export const PREVIEW_OWED_STATUSES = [
  "PREVIA_SOLICITADA",
  "GERANDO_WORKSPACE",
  "EXECUTANDO_OPENCODE",
  "FAZENDO_DEPLOY",
  "INSPECIONANDO_QA",
  "PREVIA_RETRY_PENDENTE",
  "PREVIA_AGUARDANDO_ENTREGA",
  "PREVIA_FALHA_DEFINITIVA",
] as const;

const PREVIEW_OWED_STATUS_SET = new Set<string>(PREVIEW_OWED_STATUSES);

export const SITES_CLOSER_AULA_FOLLOWUP_STRATEGY: IntelligentFollowupStrategyConfig = {
  enabled: true,
  preset: "sites_closer_aula",
  cold_delays_days: [3, 7],
  post_preview_delays_days: [1, 4, 7, 14],
  max_attempts: 3,
  max_attempts_cold: 2,
  max_attempts_post_preview: 3,
  min_interval_hours: 24,
  business_hours: {
    start: "08:30",
    end: "19:30",
    timezone: "America/Sao_Paulo",
  },
  weekend_guard: "sunday_only",
  niche_saturday_rules: {
    mode: "smart_by_niche",
    saturday_morning_start: "09:00",
    saturday_morning_end: "13:00",
  },
  allow_same_day_for_secretary: true,
  secretary_same_day_delay_hours: 5,
  use_initial_hook: true,
  daily_cap_per_instance: 25,
  daily_cap_per_tenant: 80,
  allow_after_human_handoff_post_preview: true,
  human_handoff_cooldown_hours: 24,
  breakup_on_last_step: true,
  ai_contextual_enabled: true,
  tone_instructions:
    "Escreva em português natural do Brasil, máximo de 2 linhas curtas de WhatsApp, tom consultivo, humano e direto. Sem asteriscos, sem emojis excessivos, sem pressão. NUNCA ofereça ajustes grátis nem prometa áudios de 30s. Após entrega da prévia, conduza para ver o material e marcar a conversa rápida de 15 minutos.",
  templates: {
    cold: [
      "{{saudacao}}! {{gancho_inicial}} Faz sentido te mostrar uma prévia personalizada para a {{empresa_curta}} sem compromisso?",
      "{{saudacao}}! Sei que a rotina é corrida, então vou encerrar por aqui para não incomodar. Se quiser ver a ideia de presença digital da {{empresa_curta}}, me avisa. Bom trabalho!",
    ],
    post_preview_not_opened: [
      "{{saudacao}}! Passando só para confirmar se você conseguiu abrir a prévia da {{empresa_curta}} certinho aí no celular.",
      "{{saudacao}}! Deixei a prévia da {{empresa_curta}} separada aqui pra você dar uma olhada rápida. Consegue conferir hoje e alinharmos em 15 minutos?",
      "{{saudacao}}! Vou liberar o espaço da prévia da {{empresa_curta}} amanhã para não ocupar sua agenda. Se quiser ver ainda hoje, é só chamar por aqui!",
    ],
    post_preview_opened: [
      "{{saudacao}}! Vi que você chegou a abrir a prévia da {{empresa_curta}}. O que achou da estrutura inicial?",
      "{{saudacao}}! Sobre a prévia da {{empresa_curta}} que você conferiu: consigo te mostrar em 15 minutos como colocamos ela no ar no domínio próprio de vocês. Qual melhor horário amanhã?",
      "{{saudacao}}! Sem pressão por aqui — vou encerrar o acompanhamento da prévia da {{empresa_curta}}, mas se quiser colocar no ar quando for melhor, continuo à disposição. Sucesso!",
    ],
    proposal_sent: [
      "{{saudacao}}! Conseguiu dar uma olhada nas condições da {{empresa_curta}}? Se tiver qualquer dúvida sobre prazo de entrega ou pagamento, me chama aqui.",
      "{{saudacao}}! Passando só para saber se as condições da {{empresa_curta}} fizeram sentido ou se prefere tirar alguma dúvida em 15 minutos.",
      "{{saudacao}}! Para não insistir demais, vou encerrar o acompanhamento por aqui. Se quiser retomar o projeto da {{empresa_curta}}, continuo à disposição!",
    ],
    scheduled_callback:
      "{{saudacao}}! Conforme combinamos de falar hoje ({{callback_reason}}), passando por aqui para retomarmos sobre a {{empresa_curta}}. Tudo certo por aí?",
  },
};

export const GENERIC_NEUTRAL_FOLLOWUP_STRATEGY: IntelligentFollowupStrategyConfig = {
  enabled: true,
  preset: "generic_neutral",
  cold_delays_days: [3, 6, 9],
  post_preview_delays_days: [1, 3, 6],
  max_attempts: 3,
  min_interval_hours: 24,
  business_hours: {
    start: "08:30",
    end: "19:30",
    timezone: "America/Sao_Paulo",
  },
  weekend_guard: "sunday_only",
  daily_cap_per_instance: 25,
  daily_cap_per_tenant: 80,
  allow_after_human_handoff_post_preview: false,
  human_handoff_cooldown_hours: 24,
  breakup_on_last_step: true,
  ai_contextual_enabled: true,
  tone_instructions:
    "Escreva em português natural do Brasil, máximo de 2 linhas curtas de WhatsApp, tom atencioso, consultivo e respeitoso sem parecer insistente. Sem emojis excessivos, sem asteriscos e sem pressão. No último toque, faça um encerramento elegante deixando a porta aberta.",
  templates: {
    cold: [
      "{{saudacao}}! Passando rapidinho só para saber se você chegou a ver minha última mensagem. Faz sentido conversarmos por aqui?",
      "{{saudacao}}! Sei que a rotina é corrida, então vou ser breve: ainda vale retomarmos nosso atendimento por aqui?",
      "{{saudacao}}! Prometo não te incomodar mais por aqui. Se em algum momento quiser retomar a conversa, é só me dar um toque. Bom trabalho!",
    ],
    post_preview_not_opened: [
      "{{saudacao}}! Passando só para confirmar se você recebeu as informações que enviei anteriormente.",
      "{{saudacao}}! Se tiver qualquer dúvida sobre o que conversamos, fico à disposição por aqui.",
      "{{saudacao}}! Para não te incomodar, vou encerrar o acompanhamento por aqui, mas continuo à disposição se precisar.",
    ],
    post_preview_opened: [
      "{{saudacao}}! Vi que você conferiu o material enviado. Ficou alguma dúvida ou ponto que gostaria de alinhar?",
      "{{saudacao}}! Se quiser conversar sobre os próximos passos, me avisa por aqui que alinhamos tudo certinho.",
      "{{saudacao}}! Deixo o convite aberto: se quiser avançar quando for melhor para você, é só chamar por aqui. Sucesso!",
    ],
    proposal_sent: [
      "{{saudacao}}! Conseguiu dar uma olhada nas condições que te enviei? Se tiver qualquer dúvida, me chama aqui.",
      "{{saudacao}}! Passando só para saber se as condições enviadas fizeram sentido ou se prefere alinhar algum ponto antes de avançarmos.",
      "{{saudacao}}! Sem pressão por aqui — vou encerrar o acompanhamento para não incomodar, mas se quiser retomar a conversa, continuo à disposição.",
    ],
    scheduled_callback:
      "{{saudacao}}! Conforme combinamos de falar hoje ({{callback_reason}}), passando por aqui para retomarmos nossa conversa. Tudo certo por aí?",
  },
};

const TERMINAL_LEAD_STATUSES = new Set([
  "sem_interesse",
  "perdido",
  "descartado",
  "fechado",
  "invalid_number",
  "numero_invalido",
  "cancelado",
]);

const IMPLICIT_OR_EXPLICIT_REFUSAL_RE =
  /(?:^|\b)(?:n[aã]o\s+tenho\s+interesse|n[aã]o\s+me\s+interesso|sem\s+interesse|n[aã]o\s+quero\b|n[aã]o\s+precis(?:o|amos)|n[aã]o\s+obrigad[oa]|j[aá]\s+temos\s+(?:um\s+)?site|n[aã]o\s+(?:me\s+)?(?:mande|envie|chame)\s+mais|par[ae]\s+de\s+(?:mandar|enviar|chamar)|tir[ae]\s+meu\s+n[uú]mero|remov[ae]\s+meu\s+(?:n[uú]mero|contato)|n[uú]mero\s+errado)(?:\b|$)/i;

const INSTITUTIONAL_BOT_BRAND_PATTERNS: Array<{ brand: string; pattern: RegExp }> = [
  { brand: "Bradesco/BIA", pattern: /\b(?:bradesco|bia\s+(?:do\s+)?bradesco|banco\s+bradesco|bradesco\s+cart[oõ]es|sou\s+a\s+bia\b.*\b(?:bradesco|banco|intelig[êe]ncia\s+artificial|conta|cart[aã]o))\b/i },
  { brand: "Itaú", pattern: /\b(?:banco\s+ita[uú]|ita[uú]\s+unibanco|ita[uú]\s+empresas|ita[uú]\s+cart[oõ]es|ita[uú]\s+personnalit[ée]|atendimento\s+(?:virtual\s+)?(?:do\s+)?ita[uú])\b/i },
  { brand: "Santander", pattern: /\b(?:banco\s+santander|santander\s+brasil|santander\s+empresas|atendimento\s+santander|g[êe]nte\s+santander)\b/i },
  { brand: "Nubank", pattern: /\b(?:nubank|nu\s+pagamentos|conta\s+do\s+nu)\b/i },
  { brand: "Banco do Brasil", pattern: /\b(?:banco\s+do\s+brasil|bb\s+empresas|whatsapp\s+do\s+bb)\b/i },
  { brand: "Caixa", pattern: /\b(?:caixa\s+econ[oô]mica|caixa\s+tem|loterias\s+caixa|atendimento\s+caixa)\b/i },
  { brand: "Claro", pattern: /\b(?:claro\s+brasil|claro\s+empresas|claro\s+m[oó]vel|claro\s+residencial|minha\s+claro|atendimento\s+claro)\b/i },
  { brand: "Vivo", pattern: /\b(?:vivo\s+empresas|vivo\s+fibra|meu\s+vivo|aura\s+(?:da\s+)?vivo|telef[oô]nica\s+vivo)\b/i },
  { brand: "TIM", pattern: /\b(?:tim\s+brasil|tim\s+empresas|meu\s+tim|tim\s+ultrafibra|atendimento\s+tim)\b/i },
  { brand: "Oi", pattern: /\b(?:oi\s+fibra|oi\s+empresas|minha\s+oi|joice\s+(?:da\s+)?oi)\b/i },
  { brand: "Correios", pattern: /\b(?:correios\s+brasil|atendimento\s+correios|rastreamento\s+correios|sedex\s+correios)\b/i },
];

const INSTITUTIONAL_EXACT_NAME_RE =
  /^(?:bradesco|bia\s*[-–|]?\s*bradesco|bia\s+do\s+bradesco|ita[uú]|santander|nubank|banco\s+do\s+brasil|caixa|caixa\s+econ[oô]mica|claro|vivo|tim|oi|correios)(?:\s+(?:oficial|atendimento|empresas|brasil|cart[oõ]es|bank))?$/i;

const BANK_URA_CONTENT_RE =
  /(?:sou\s+a\s+bia\b.*(?:bradesco|banco|intelig[êe]ncia)|(?:digite|informe)\s+(?:o\s+)?(?:seu\s+)?(?:cpf|cnpj|n[uú]mero\s+da\s+ag[êe]ncia|conta\s+corrente)|segunda\s+via\s+(?:de\s+|da\s+)?(?:fatura|boleto)|protocolo\s+de\s+atendimento\s*[:#]?\s*\d{6,}|banco\s+(?:bradesco|ita[uú]|santander|do\s+brasil)|caixa\s+econ[oô]mica\s+federal)/i;

/**
 * Detecta bots institucionais (bancos, operadoras, Correios) e contas comerciais verificadas
 * fora do CRM para impedir que a IA ou o follow-up conversem com robôs como a BIA do Bradesco.
 */
export function detectExternalInstitutionalBot(input: ExternalBotCheckInput): ExternalBotCheckResult {
  const pushName = String(input.pushName || "").trim();
  const verifiedName = String(input.verifiedName || "").trim();
  const combinedNames = [pushName, verifiedName].filter(Boolean).join(" | ");
  const texts = [
    String(input.messageText || "").trim(),
    ...(Array.isArray(input.recentInboundTexts) ? input.recentInboundTexts.map((t) => String(t || "").trim()) : []),
  ].filter(Boolean);
  const combinedTexts = texts.join("\n");

  for (const label of [pushName, verifiedName]) {
    if (label && INSTITUTIONAL_EXACT_NAME_RE.test(label)) {
      return {
        isBot: true,
        reason: "institutional_bot_exact_name",
        matchedBrand: label,
      };
    }
  }

  for (const rule of INSTITUTIONAL_BOT_BRAND_PATTERNS) {
    if (combinedNames && rule.pattern.test(combinedNames)) {
      return {
        isBot: true,
        reason: "institutional_bot_name_match",
        matchedBrand: rule.brand,
      };
    }
    if (combinedTexts && rule.pattern.test(combinedTexts)) {
      return {
        isBot: true,
        reason: "institutional_bot_message_match",
        matchedBrand: rule.brand,
      };
    }
  }

  if (combinedTexts && BANK_URA_CONTENT_RE.test(combinedTexts)) {
    return {
      isBot: true,
      reason: "institutional_bank_ura_content",
      matchedBrand: "Institucional/Banco",
    };
  }

  if (input.isVerifiedBusiness === true && input.isRegisteredActiveLead === false) {
    return {
      isBot: true,
      reason: "verified_account_not_registered_lead",
      matchedBrand: verifiedName || pushName || "Conta Verificada",
    };
  }

  return { isBot: false, reason: null, matchedBrand: null };
}

/**
 * Detecta sinais explícitos de interesse em cross-sell / upsell na conversa do lead.
 */
export function detectCrossSellInterestSignals(text: string | null | undefined): CrossSellServiceTag[] {
  const raw = String(text || "").trim();
  if (!raw) return [];
  const tags: CrossSellServiceTag[] = [];

  if (
    /\b(?:tr[aá]fego\s+pago|google\s+ads|meta\s+ads|facebook\s+ads|instagram\s+ads|an[uú]ncio(?:s)?\s+(?:pago|online|no\s+google|no\s+insta|patrocinado)|impulsionar|patrocinad[oa])\b/i.test(
      raw,
    )
  ) {
    tags.push("trafego_pago");
  }
  if (
    /\b(?:social\s+media|gest[aã]o\s+de\s+(?:redes?\s+sociais?|instagram)|cuidar\s+do\s+(?:meu\s+|nosso\s+)?insta(?:gram)?|postar\s+no\s+insta|posts?\s+e\s+reels|produ[cç][aã]o\s+de\s+conte[uú]do\s+(?:pro|para\s+o)\s+insta)\b/i.test(
      raw,
    )
  ) {
    tags.push("social_media");
  }
  if (
    /\b(?:google\s+meu\s+neg[oó]cio|gmn|otimiza[cç][aã]o\s+(?:do\s+)?(?:perfil\s+no\s+)?google\s+maps|ficha\s+(?:do|no)\s+google\s+maps|ranquear\s+no\s+google\s+maps)\b/i.test(
      raw,
    )
  ) {
    tags.push("gmn");
  }
  if (
    /\b(?:manuten[cç][aã]o\s+mensal|suporte\s+mensal|plano\s+mensal\s+(?:de\s+)?(?:manuten[cç][aã]o|atualiza[cç][aã]o)|altera[cç][õo]es\s+mensais|cuidar\s+das\s+atualiza[cç][õo]es\s+do\s+site)\b/i.test(
      raw,
    )
  ) {
    tags.push("manutencao_mensal");
  }

  return tags;
}

/**
 * Mescla tags de cross-sell sem sobrescrever interesses já registrados no lead.
 */
export function mergeCrossSellInterests(existing: unknown, detected: CrossSellServiceTag[]): string[] {
  const base = Array.isArray(existing)
    ? existing.filter((item): item is string => typeof item === "string" && item.trim().length > 0)
    : [];
  const merged = new Set<string>(base);
  for (const tag of detected) {
    merged.add(tag);
  }
  return Array.from(merged);
}

function clampNumber(val: unknown, fallback: number, min: number, max: number): number {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

function normalizeDelayArray(raw: unknown, fallback: number[]): number[] {
  if (!Array.isArray(raw)) return [...fallback];
  const parsed = raw
    .map((v) => clampNumber(v, 0, 1, 30))
    .filter((v) => v >= 1);
  return parsed.length > 0 ? parsed.slice(0, 6) : [...fallback];
}

function normalizeHhMm(raw: unknown, fallback: string): string {
  const str = String(raw || "").trim();
  const m = str.match(/^(\d{1,2}):(\d{2})$/);
  if (!m) return fallback;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (h < 0 || h > 23 || min < 0 || min > 59) return fallback;
  return `${String(h).padStart(2, "0")}:${String(min).padStart(2, "0")}`;
}

/**
 * Normaliza a configuração `options.followup_strategy` de qualquer agente da plataforma.
 */
export function normalizeIntelligentFollowupStrategy(
  raw: unknown,
  opts?: { isGenericTenant?: boolean },
): IntelligentFollowupStrategyConfig {
  const src = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const isGenericTenant = Boolean(opts?.isGenericTenant);
  const rawPreset = typeof src.preset === "string" ? src.preset.trim() : "";
  const preset: FollowupStrategyPreset = isGenericTenant
    ? rawPreset === "custom"
      ? "custom"
      : "generic_neutral"
    : rawPreset === "sites_closer_aula"
      ? "sites_closer_aula"
      : rawPreset === "felipe_consultive"
        ? "felipe_consultive"
        : rawPreset === "generic_neutral" || rawPreset === "neutral"
          ? "generic_neutral"
          : "custom";
  const base =
    !isGenericTenant && preset === "sites_closer_aula"
      ? SITES_CLOSER_AULA_FOLLOWUP_STRATEGY
      : !isGenericTenant && preset === "felipe_consultive"
        ? FELIPE_CONSULTIVE_FOLLOWUP_STRATEGY
        : GENERIC_NEUTRAL_FOLLOWUP_STRATEGY;

  const bhRaw = src.business_hours && typeof src.business_hours === "object"
    ? (src.business_hours as Record<string, unknown>)
    : {};

  const tplRaw = src.templates && typeof src.templates === "object"
    ? (src.templates as Record<string, unknown>)
    : {};

  const normalizeTplList = (val: unknown, fallback: string[]): string[] => {
    if (!Array.isArray(val)) return [...fallback];
    const cleaned = val
      .filter((item): item is string => typeof item === "string" && item.trim().length > 0)
      .map((item) => item.trim());
    return cleaned.length > 0 ? cleaned : [...fallback];
  };

  const wgRaw = String(src.weekend_guard || "").trim().toLowerCase();
  const weekendGuard: WeekendGuardSetting =
    wgRaw === "sat_sun" || wgRaw === "none" || wgRaw === "sunday_only"
      ? wgRaw
      : base.weekend_guard;

  const rawSatRules =
    !isGenericTenant && src.niche_saturday_rules && typeof src.niche_saturday_rules === "object"
      ? (src.niche_saturday_rules as Record<string, unknown>)
      : null;
  const nicheSaturdayRules: NicheSaturdayRules | undefined = !isGenericTenant
    ? rawSatRules
      ? {
          mode: rawSatRules.mode === "smart_by_niche" ? "smart_by_niche" : "agent_default",
          saturday_morning_start: normalizeHhMm(rawSatRules.saturday_morning_start, "09:00"),
          saturday_morning_end: normalizeHhMm(rawSatRules.saturday_morning_end, "13:00"),
          ...(Array.isArray(rawSatRules.allow_saturday_niches)
            ? {
                allow_saturday_niches: rawSatRules.allow_saturday_niches.filter(
                  (v): v is string => typeof v === "string" && v.trim().length > 0,
                ),
              }
            : {}),
          ...(Array.isArray(rawSatRules.block_saturday_niches)
            ? {
                block_saturday_niches: rawSatRules.block_saturday_niches.filter(
                  (v): v is string => typeof v === "string" && v.trim().length > 0,
                ),
              }
            : {}),
        }
      : base.niche_saturday_rules
        ? { ...base.niche_saturday_rules }
        : undefined
    : undefined;

  const maxAttemptsCold =
    src.max_attempts_cold !== undefined
      ? clampNumber(src.max_attempts_cold, base.max_attempts_cold ?? base.max_attempts, 1, 6)
      : base.max_attempts_cold;
  const maxAttemptsPostPreview =
    src.max_attempts_post_preview !== undefined
      ? clampNumber(src.max_attempts_post_preview, base.max_attempts_post_preview ?? base.max_attempts, 1, 6)
      : base.max_attempts_post_preview;

  return {
    enabled: Boolean(src.enabled),
    preset,
    cold_delays_days: normalizeDelayArray(src.cold_delays_days, base.cold_delays_days),
    post_preview_delays_days: normalizeDelayArray(src.post_preview_delays_days, base.post_preview_delays_days),
    max_attempts: clampNumber(src.max_attempts, base.max_attempts, 1, 6),
    ...(maxAttemptsCold !== undefined ? { max_attempts_cold: maxAttemptsCold } : {}),
    ...(maxAttemptsPostPreview !== undefined ? { max_attempts_post_preview: maxAttemptsPostPreview } : {}),
    min_interval_hours: clampNumber(src.min_interval_hours, base.min_interval_hours, 4, 168),
    business_hours: {
      start: normalizeHhMm(bhRaw.start, base.business_hours.start),
      end: normalizeHhMm(bhRaw.end, base.business_hours.end),
      timezone:
        typeof bhRaw.timezone === "string" && bhRaw.timezone.trim()
          ? bhRaw.timezone.trim()
          : base.business_hours.timezone,
    },
    weekend_guard: weekendGuard,
    ...(nicheSaturdayRules ? { niche_saturday_rules: nicheSaturdayRules } : {}),
    ...(src.allow_same_day_for_secretary !== undefined || base.allow_same_day_for_secretary !== undefined
      ? {
          allow_same_day_for_secretary:
            src.allow_same_day_for_secretary !== undefined
              ? Boolean(src.allow_same_day_for_secretary)
              : Boolean(base.allow_same_day_for_secretary),
        }
      : {}),
    ...(src.secretary_same_day_delay_hours !== undefined || base.secretary_same_day_delay_hours !== undefined
      ? {
          secretary_same_day_delay_hours: clampNumber(
            src.secretary_same_day_delay_hours,
            base.secretary_same_day_delay_hours ?? 5,
            2,
            8,
          ),
        }
      : {}),
    ...(src.use_initial_hook !== undefined || base.use_initial_hook !== undefined
      ? {
          use_initial_hook:
            src.use_initial_hook !== undefined ? Boolean(src.use_initial_hook) : Boolean(base.use_initial_hook),
        }
      : {}),
    daily_cap_per_instance: clampNumber(src.daily_cap_per_instance, base.daily_cap_per_instance, 1, 200),
    daily_cap_per_tenant: clampNumber(src.daily_cap_per_tenant, base.daily_cap_per_tenant, 1, 1000),
    allow_after_human_handoff_post_preview: Boolean(src.allow_after_human_handoff_post_preview),
    human_handoff_cooldown_hours: clampNumber(
      src.human_handoff_cooldown_hours,
      base.human_handoff_cooldown_hours,
      1,
      168,
    ),
    breakup_on_last_step: src.breakup_on_last_step !== false,
    ai_contextual_enabled: src.ai_contextual_enabled !== false,
    ai_model: typeof src.ai_model === "string" && src.ai_model.trim() ? src.ai_model.trim() : undefined,
    tone_instructions:
      typeof src.tone_instructions === "string" && src.tone_instructions.trim()
        ? src.tone_instructions.trim()
        : base.tone_instructions,
    templates: {
      cold: normalizeTplList(tplRaw.cold, base.templates.cold),
      post_preview_not_opened: normalizeTplList(
        tplRaw.post_preview_not_opened,
        base.templates.post_preview_not_opened,
      ),
      post_preview_opened: normalizeTplList(
        tplRaw.post_preview_opened,
        base.templates.post_preview_opened,
      ),
      proposal_sent: normalizeTplList(tplRaw.proposal_sent, base.templates.proposal_sent),
      scheduled_callback:
        typeof tplRaw.scheduled_callback === "string" && tplRaw.scheduled_callback.trim()
          ? tplRaw.scheduled_callback.trim()
          : base.templates.scheduled_callback,
    },
  };
}

export interface PreviewTrackingStatus {
  opened: boolean;
  firstOpenedAt: string | null;
  openCount: number;
  token: string | null;
}

/**
 * Normaliza leitura de `business_details.preview_tracking` aceitando tanto
 * snake_case (`first_opened_at`, `open_count`) quanto camelCase (`firstOpenedAt`, `openCount`).
 */
export function extractPreviewTrackingStatus(
  businessDetails: Record<string, unknown> | null | undefined,
): PreviewTrackingStatus {
  const tracking =
    businessDetails &&
    typeof businessDetails === "object" &&
    typeof businessDetails.preview_tracking === "object" &&
    businessDetails.preview_tracking !== null
      ? (businessDetails.preview_tracking as Record<string, unknown>)
      : null;

  if (!tracking) {
    return { opened: false, firstOpenedAt: null, openCount: 0, token: null };
  }

  const rawFirst = tracking.first_opened_at ?? tracking.firstOpenedAt;
  const firstOpenedAt =
    typeof rawFirst === "string" && rawFirst.trim().length > 0 ? rawFirst.trim() : null;
  const rawCount = tracking.open_count ?? tracking.openCount;
  const openCount = Number.isFinite(Number(rawCount)) ? Math.max(0, Number(rawCount)) : 0;
  const token =
    typeof tracking.token === "string" && tracking.token.trim().length > 0
      ? tracking.token.trim()
      : null;

  return {
    opened: Boolean(firstOpenedAt) || openCount > 0,
    firstOpenedAt,
    openCount,
    token,
  };
}

/**
 * Calcula o intervalo incremental (em dias) para um passo de follow-up (1..6),
 * respeitando `post_preview_delays_days` em estágios pós-prévia e `cold_delays_days` nos demais.
 */
export function computeFollowupStepDelayDays(
  strategy: IntelligentFollowupStrategyConfig,
  stepNumber: number,
  stage?: FollowupStage | null,
): number {
  const clampedStep = Math.min(6, Math.max(1, Math.floor(stepNumber || 1)));
  const isPostPreviewStage =
    stage === "preview_sent_not_opened" ||
    stage === "preview_opened_silent" ||
    stage === "proposal_sent_silent";
  const schedule = isPostPreviewStage
    ? strategy.post_preview_delays_days
    : strategy.cold_delays_days;
  const safeSchedule = Array.isArray(schedule) && schedule.length > 0 ? schedule : [3, 6, 9];

  if (clampedStep === 1) {
    return Math.min(30, Math.max(1, Number(safeSchedule[0]) || 1));
  }
  if (clampedStep <= safeSchedule.length) {
    const prev = Number(safeSchedule[clampedStep - 2]) || 0;
    const curr = Number(safeSchedule[clampedStep - 1]) || prev + 3;
    const diff = curr - prev;
    return Math.min(30, Math.max(1, diff > 0 ? diff : curr));
  }
  const last = Number(safeSchedule[safeSchedule.length - 1]) || 3;
  const prevLast = safeSchedule.length >= 2 ? Number(safeSchedule[safeSchedule.length - 2]) || 0 : 0;
  const fallbackDelta = last - prevLast > 0 ? last - prevLast : Math.max(1, last);
  return Math.min(30, Math.max(1, fallbackDelta));
}

/**
 * Converte a estratégia inteligente para o formato legado `options.follow_up`
 * exigido pelas RPCs SQL `enqueue_agent_followup` / `prepare_agent_followup` (sem migration).
 * Suporta até 6 passos + `post_preview_delays_days`, mantendo compatibilidade com campanhas de 4 passos.
 */
export function buildLegacyFollowUpConfigFromStrategy(
  strategy: IntelligentFollowupStrategyConfig,
  opts?: { stage?: FollowupStage | null },
): Record<string, unknown> {
  const stage = opts?.stage ?? null;
  const isPostPreview =
    stage === "preview_sent_not_opened" ||
    stage === "preview_opened_silent" ||
    stage === "proposal_sent_silent";
  const tplPool =
    stage === "preview_opened_silent"
      ? strategy.templates.post_preview_opened
      : stage === "preview_sent_not_opened"
        ? strategy.templates.post_preview_not_opened
        : stage === "proposal_sent_silent"
          ? strategy.templates.proposal_sent
          : strategy.templates.cold;
  const fallbackColdPool =
    strategy.preset === "sites_closer_aula"
      ? SITES_CLOSER_AULA_FOLLOWUP_STRATEGY.templates.cold
      : strategy.preset === "felipe_consultive"
        ? FELIPE_CONSULTIVE_FOLLOWUP_STRATEGY.templates.cold
        : GENERIC_NEUTRAL_FOLLOWUP_STRATEGY.templates.cold;
  const pickTpl = (idx: number): string =>
    tplPool[idx] ||
    tplPool[tplPool.length - 1] ||
    fallbackColdPool[Math.min(idx, fallbackColdPool.length - 1)];

  const toSafeMinutes = (days: number): number => Math.min(43200, Math.max(60, Math.round(days * 1440)));
  const d1 = computeFollowupStepDelayDays(strategy, 1, stage);
  const d2 = computeFollowupStepDelayDays(strategy, 2, stage);
  const d3 = computeFollowupStepDelayDays(strategy, 3, stage);
  const d4 = computeFollowupStepDelayDays(strategy, 4, stage);
  const d5 = computeFollowupStepDelayDays(strategy, 5, stage);
  const d6 = computeFollowupStepDelayDays(strategy, 6, stage);

  return {
    enabled: strategy.enabled,
    contextual_ai_enabled: strategy.ai_contextual_enabled,
    contextual_ai_prompt: strategy.tone_instructions,
    ...(strategy.ai_model ? { contextual_ai_model: strategy.ai_model } : {}),
    max_attempts: Math.min(6, Math.max(1, strategy.max_attempts)),
    cold_delays_days: [...strategy.cold_delays_days],
    post_preview_delays_days: [...strategy.post_preview_delays_days],
    ...(isPostPreview ? { is_post_preview_schedule: true } : {}),
    follow_up_1h_enabled: strategy.max_attempts >= 1,
    follow_up_1h_delay_minutes: toSafeMinutes(d1),
    follow_up_1h_template: pickTpl(0),
    follow_up_4h_enabled: strategy.max_attempts >= 2,
    follow_up_4h_delay_minutes: toSafeMinutes(d2),
    follow_up_4h_template: pickTpl(1),
    follow_up_24h_enabled: strategy.max_attempts >= 3,
    follow_up_24h_delay_minutes: toSafeMinutes(d3),
    follow_up_24h_template: pickTpl(2),
    follow_up_48h_enabled: strategy.max_attempts >= 4,
    follow_up_48h_delay_minutes: toSafeMinutes(d4),
    follow_up_48h_template: pickTpl(3),
    follow_up_step5_enabled: strategy.max_attempts >= 5,
    follow_up_step5_delay_minutes: toSafeMinutes(d5),
    follow_up_step5_template: pickTpl(4),
    follow_up_step6_enabled: strategy.max_attempts >= 6,
    follow_up_step6_delay_minutes: toSafeMinutes(d6),
    follow_up_step6_template: pickTpl(5),
  };
}

export function getScheduledCallbackAppSettingKey(
  clientId: string,
  leadIdOrJid: number | string,
): string {
  const cleanId =
    typeof leadIdOrJid === "number"
      ? String(leadIdOrJid)
      : String(leadIdOrJid || "").replace(/@.*$/, "").replace(/[^\w.-]/g, "");
  return `scheduled_callback:${clientId}:${cleanId}`;
}

export function buildScheduledCallbackRecord(params: {
  clientId: string;
  remoteJid: string;
  agentId?: number | null;
  daysFromNow?: number | null;
  targetDateIso?: string | null;
  reason: string;
  now?: Date;
}): ScheduledCallbackRecord {
  const now = params.now ?? new Date();
  let scheduledDate: Date | null = null;

  if (params.targetDateIso && typeof params.targetDateIso === "string") {
    const raw = params.targetDateIso.trim();
    if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
      // Data pura -> 09:30 BRT (12:30 UTC)
      const parsed = new Date(`${raw}T12:30:00.000Z`);
      if (!Number.isNaN(parsed.getTime()) && parsed.getTime() > now.getTime()) {
        scheduledDate = parsed;
      }
    } else {
      const parsed = new Date(raw);
      if (!Number.isNaN(parsed.getTime()) && parsed.getTime() > now.getTime()) {
        scheduledDate = parsed;
      }
    }
  }

  if (!scheduledDate) {
    const days = clampNumber(params.daysFromNow ?? 3, 3, 1, 180);
    scheduledDate = new Date(now.getTime() + days * 24 * 60 * 60 * 1000);
  }

  return {
    scheduled_at: scheduledDate.toISOString(),
    reason: String(params.reason || "Retorno combinado com o lead").trim().slice(0, 280),
    created_at: now.toISOString(),
    remote_jid: params.remoteJid,
    client_id: params.clientId,
    agent_id: params.agentId ?? null,
  };
}

export function extractScheduledCallbackFromLead(
  businessDetails: Record<string, unknown> | null | undefined,
): ScheduledCallbackRecord | null {
  if (!businessDetails || typeof businessDetails !== "object") return null;
  const raw = businessDetails.scheduled_callback;
  if (!raw || typeof raw !== "object") return null;
  const rec = raw as Record<string, unknown>;
  if (typeof rec.scheduled_at !== "string" || !rec.scheduled_at.trim()) return null;
  const parsed = new Date(rec.scheduled_at);
  if (Number.isNaN(parsed.getTime())) return null;
  return {
    scheduled_at: parsed.toISOString(),
    reason: typeof rec.reason === "string" && rec.reason.trim() ? rec.reason.trim() : "Retorno combinado",
    created_at: typeof rec.created_at === "string" ? rec.created_at : parsed.toISOString(),
    remote_jid: typeof rec.remote_jid === "string" ? rec.remote_jid : "",
    client_id: typeof rec.client_id === "string" ? rec.client_id : "",
    agent_id: typeof rec.agent_id === "number" ? rec.agent_id : null,
  };
}

function getZonedParts(date: Date, timeZone: string): {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  weekday: number; // 0 = Sun ... 6 = Sat
} {
  const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    weekday: "short",
    hour12: false,
  });
  const parts = fmt.formatToParts(date);
  const get = (type: string) => parts.find((p) => p.type === type)?.value || "0";
  const wdStr = get("weekday").toLowerCase();
  const wdMap: Record<string, number> = {
    sun: 0,
    mon: 1,
    tue: 2,
    wed: 3,
    thu: 4,
    fri: 5,
    sat: 6,
  };
  const rawHour = Number(get("hour"));
  return {
    year: Number(get("year")),
    month: Number(get("month")),
    day: Number(get("day")),
    hour: rawHour === 24 ? 0 : rawHour,
    minute: Number(get("minute")),
    weekday: wdMap[wdStr] ?? 1,
  };
}

function parseHhMmToMinutes(hhmm: string): number {
  const [h, m] = hhmm.split(":").map((n) => Number(n));
  return (Number.isFinite(h) ? h : 8) * 60 + (Number.isFinite(m) ? m : 30);
}

const GATEKEEPER_SECRETARY_PATTERNS: ReadonlyArray<RegExp> = [
  /\b(?:sou\s+(?:a\s+|o\s+)?(?:secret[aá]ri[ao]|recepcionista|atendente|assistente)|aqui\s+[eé]\s+(?:da\s+|do\s+)?(?:recep[cç][aã]o|secretaria|atendimento))\b/i,
  /\b(?:vou\s+(?:passar|encaminhar|repassar|transferir|anotar|avisar)|posso\s+(?:anotar|repassar)\s+(?:o\s+)?recado|deix[ae]\s+(?:o\s+)?(?:seu\s+)?recado)\b/i,
  /\b(?:o\s+dr\.?|a\s+dra\.?|o\s+respons[aá]vel|a\s+respons[aá]vel|o\s+dono|a\s+dona|o\s+gerente|a\s+gerente|o\s+m[eé]dico|a\s+m[eé]dica|o\s+doutor|a\s+doutora|ele|ela)\s+(?:est[aá]\s+(?:em\s+(?:atendimento|consulta|reuni[aã]o|cirurgia|procedimento)|ocupad[oa]|ausente|fora)|n[aã]o\s+(?:pode\s+atender|est[aá]\s+no\s+momento)|j[aá]\s+te\s+retorna|assim\s+que\s+(?:ele|ela)\s+voltar)\b/i,
];

/**
 * Detecta deterministicamente se o interlocutor na conversa é uma secretária/recepcionista
 * atuando como filtro (exceção de follow-up no mesmo dia permitida uma única vez).
 */
export function detectGatekeeperSecretary(
  input: string | ReadonlyArray<FollowupHistoryMessage>,
): { isSecretary: boolean; reason: string | null } {
  const texts =
    typeof input === "string"
      ? [input]
      : input
          .filter((m) => isChatRowInbound(m as { sender_type?: string | null; is_from_me?: boolean | null }))
          .slice(-6)
          .map((m) => String(m.content || "").trim())
          .filter(Boolean);

  for (const txt of texts) {
    for (const rx of GATEKEEPER_SECRETARY_PATTERNS) {
      if (rx.test(txt)) {
        return { isSecretary: true, reason: "secretary_gatekeeper_detected" };
      }
    }
  }
  return { isSecretary: false, reason: null };
}

const STRICT_B2B_SATURDAY_BLOCKED_RE =
  /\b(?:contabil(?:idade)?|cont[aá]bil|contador(?:es)?|advocacia|escrit[oó]rio\s+de\s+advocacia|ind[uú]stri(?:a|al)|metal[uú]rgica|f[aá]brica|manufatura|distribuidora|atacad(?:o|ista)|log[ií]stica|transportadora|consultoria\s+empresarial|engenharia\s+corporativa|ti\s+corporativo|software\s+b2b|b2b|holding)\b/i;

const SATURDAY_MORNING_ALLOWED_RE =
  /\b(?:m[eé]dic[oa]?|cl[ií]nica|sa[uú]de|odonto(?:logia)?|dentista|psic[oó]log|fisioterap|nutricion|veterin[aá]r|pet\s*shop|est[eé]tica|sal[aã]o|barbearia|beleza|manicure|spa|com[eé]rcio|loja|servi[cç]o|assist[eê]ncia|oficina|climatiza|ar\s+condicionado|academia|pilates|crossfit|personal|gastronomia|restaurante|pizzaria|hamburgueria|padaria|cafeteria|lanchonete|doceria|confeitaria|imobili[aá]ria|corretor)\b/i;

export function classifySaturdayPolicyForLead(
  lead: EvaluateFollowupLocksInput["lead"] | null | undefined,
  rules?: NicheSaturdayRules | null,
): "saturday_morning_allowed" | "saturday_blocked" {
  const haystack = [lead?.ramo_negocio, lead?.categoria, lead?.nome_negocio]
    .filter((v): v is string => typeof v === "string" && v.trim().length > 0)
    .join(" ")
    .toLowerCase();

  if (rules?.block_saturday_niches?.length) {
    for (const kw of rules.block_saturday_niches) {
      if (kw && haystack.includes(kw.toLowerCase())) return "saturday_blocked";
    }
  }
  if (rules?.allow_saturday_niches?.length) {
    for (const kw of rules.allow_saturday_niches) {
      if (kw && haystack.includes(kw.toLowerCase())) return "saturday_morning_allowed";
    }
  }

  if (haystack && STRICT_B2B_SATURDAY_BLOCKED_RE.test(haystack) && !SATURDAY_MORNING_ALLOWED_RE.test(haystack)) {
    return "saturday_blocked";
  }
  return "saturday_morning_allowed";
}

/**
 * Avalia expediente (ex: 08:30–19:30 BRT) + guarda de fim de semana (`sunday_only` / `sat_sun` / `niche_saturday_rules`)
 * e calcula o próximo timestamp exato de abertura da janela comercial.
 */
export function evaluateBusinessWindow(
  now: Date,
  businessHours: IntelligentFollowupBusinessHours,
  weekendGuard: WeekendGuardSetting,
  opts?: {
    nicheSaturdayRules?: NicheSaturdayRules | null;
    lead?: EvaluateFollowupLocksInput["lead"] | null;
  },
): { allowed: boolean; reason: string; nextWindowIso?: string } {
  const tz = businessHours.timezone || "America/Sao_Paulo";
  const startMin = parseHhMmToMinutes(businessHours.start || "08:30");
  const endMin = parseHhMmToMinutes(businessHours.end || "19:30");
  const cur = getZonedParts(now, tz);
  const curMin = cur.hour * 60 + cur.minute;

  const smartNicheMode = opts?.nicheSaturdayRules?.mode === "smart_by_niche";
  const satStartMin = parseHhMmToMinutes(opts?.nicheSaturdayRules?.saturday_morning_start || "09:00");
  const satEndMin = parseHhMmToMinutes(opts?.nicheSaturdayRules?.saturday_morning_end || "13:00");
  const satPolicy = smartNicheMode ? classifySaturdayPolicyForLead(opts?.lead, opts?.nicheSaturdayRules) : null;

  const getDayBounds = (weekday: number): { blocked: boolean; dayStartMin: number; dayEndMin: number } => {
    if (smartNicheMode && weekday === 6) {
      if (weekendGuard === "sat_sun" || satPolicy === "saturday_blocked") {
        return { blocked: true, dayStartMin: startMin, dayEndMin: endMin };
      }
      return { blocked: false, dayStartMin: satStartMin, dayEndMin: satEndMin };
    }
    if (weekendGuard === "sunday_only") {
      return { blocked: weekday === 0, dayStartMin: startMin, dayEndMin: endMin };
    }
    if (weekendGuard === "sat_sun") {
      return { blocked: weekday === 0 || weekday === 6, dayStartMin: startMin, dayEndMin: endMin };
    }
    return { blocked: false, dayStartMin: startMin, dayEndMin: endMin };
  };

  const todayBounds = getDayBounds(cur.weekday);
  if (!todayBounds.blocked && curMin >= todayBounds.dayStartMin && curMin < todayBounds.dayEndMin) {
    return { allowed: true, reason: "within_business_hours" };
  }

  // Avança minuto a minuto em saltos de dia até achar a próxima abertura exata na timezone
  const probe = new Date(now.getTime());
  for (let dayOffset = 0; dayOffset <= 8; dayOffset++) {
    const candidateDay = new Date(now.getTime() + dayOffset * 24 * 60 * 60 * 1000);
    const p = getZonedParts(candidateDay, tz);
    const b = getDayBounds(p.weekday);
    if (b.blocked) continue;
    if (dayOffset === 0 && curMin >= b.dayEndMin) continue;

    // Aproxima o horário de abertura nessa data
    const targetMin = b.dayStartMin;
    const diffMinutes = dayOffset === 0 ? Math.max(1, targetMin - curMin) : targetMin - curMin + dayOffset * 1440;
    probe.setTime(now.getTime() + diffMinutes * 60 * 1000);
    // Ajuste fino caso haja diferença de DST
    const check = getZonedParts(probe, tz);
    const delta = targetMin - (check.hour * 60 + check.minute);
    probe.setTime(probe.getTime() + delta * 60 * 1000);
    if (probe.getTime() <= now.getTime()) {
      probe.setTime(now.getTime() + 60 * 1000);
    }
    return {
      allowed: false,
      reason: todayBounds.blocked || (smartNicheMode && cur.weekday === 6 && curMin >= todayBounds.dayEndMin)
        ? "weekend_guard_blocked"
        : "outside_business_hours",
      nextWindowIso: probe.toISOString(),
    };
  }

  return {
    allowed: false,
    reason: "outside_business_hours",
    nextWindowIso: new Date(now.getTime() + 12 * 60 * 60 * 1000).toISOString(),
  };
}

function hasPreviewLinkInHistory(messages: FollowupHistoryMessage[], linkPrevia?: string | null): boolean {
  const cleanLink = String(linkPrevia || "").trim().toLowerCase().replace(/^https?:\/\//, "").replace(/\/$/, "");
  for (const m of messages) {
    if (!isChatRowOutbound(m as { sender_type?: string | null; is_from_me?: boolean | null })) continue;
    const text = String(m.content || "").toLowerCase();
    if (!text) continue;
    if (cleanLink && text.includes(cleanLink)) return true;
    if (/\.vercel\.app|\/p\/[a-z0-9_-]{4,}/i.test(text)) return true;
  }
  return false;
}

function hasProposalLinkInHistory(messages: FollowupHistoryMessage[]): boolean {
  for (const m of messages) {
    if (!isChatRowOutbound(m as { sender_type?: string | null; is_from_me?: boolean | null })) continue;
    const text = String(m.content || "").toLowerCase();
    if (/\/proposta\/[a-z0-9_-]{4,}|proposta\s+comercial|contrato\s+gov\.br/i.test(text)) return true;
  }
  return false;
}

function hasPreviewOfferInHistory(messages: FollowupHistoryMessage[]): boolean {
  for (const m of messages) {
    if (!isChatRowOutbound(m as { sender_type?: string | null; is_from_me?: boolean | null })) continue;
    const text = String(m.content || "").toLowerCase();
    if (/\b(?:pr[eé]via\s+gratuita|montar\s+uma\s+pr[eé]via|preparar\s+uma\s+pr[eé]via|pr[eé]via\s+sem\s+compromisso)\b/i.test(text)) {
      return true;
    }
  }
  return false;
}

/**
 * Classificação determinística do estágio da conversa para direcionar o follow-up.
 */
export function classifyFollowupStage(params: {
  lead?: EvaluateFollowupLocksInput["lead"];
  messages: FollowupHistoryMessage[];
  previewOpenedAt?: string | null;
  isScheduledCallbackDue?: boolean;
}): FollowupStage {
  if (params.isScheduledCallbackDue) return "scheduled_callback";

  const status = String(params.lead?.status || "").trim().toLowerCase();
  const previaStatus = String(params.lead?.previa_status || "").trim().toUpperCase();
  const previewDelivered =
    Boolean(params.lead?.previa_link_enviado_em) ||
    status === "previa_enviada" ||
    hasPreviewLinkInHistory(params.messages, params.lead?.link_previa);

  if (
    status === "negociacao_x1" ||
    status === "proposta_enviada" ||
    hasProposalLinkInHistory(params.messages)
  ) {
    return "proposal_sent_silent";
  }

  if (previewDelivered) {
    const bd = params.lead?.business_details;
    const trackingStatus = extractPreviewTrackingStatus(bd);
    const opened = Boolean(params.previewOpenedAt) || trackingStatus.opened;
    return opened ? "preview_opened_silent" : "preview_sent_not_opened";
  }

  if (
    status === "previa_solicitada" ||
    status === "previa_aceita" ||
    PREVIEW_OWED_STATUS_SET.has(previaStatus) ||
    previaStatus === "PREVIA_ACEITA_X1" ||
    previaStatus === "GERANDO" ||
    previaStatus === "PREVIA_FALHOU"
  ) {
    return "do_not_send";
  }

  const hasCustomerMessage = params.messages.some((m) =>
    isChatRowInbound(m as { sender_type?: string | null; is_from_me?: boolean | null }),
  );
  if (hasCustomerMessage && !hasPreviewOfferInHistory(params.messages)) {
    return "replied_no_offer";
  }

  return "no_reply_after_open";
}

/**
 * Avaliador determinístico das Travas 1 a 11 (SEMPRE roda ANTES de chamar IA ou enviar WhatsApp).
 */
export function evaluateIntelligentFollowupLocks(
  input: EvaluateFollowupLocksInput,
): EvaluateFollowupLocksResult {
  const now = input.now ?? new Date();
  const nowMs = now.getTime();
  const checks: FollowupGuardCheck[] = [];

  const sortedChrono = [...(input.messages || [])].sort((a, b) => {
    const ta = a.created_at ? new Date(a.created_at).getTime() : 0;
    const tb = b.created_at ? new Date(b.created_at).getTime() : 0;
    return ta - tb;
  });
  const latestMsg = sortedChrono.length > 0 ? sortedChrono[sortedChrono.length - 1] : null;

  const callbackRecord =
    input.scheduledCallback ??
    extractScheduledCallbackFromLead(input.lead?.business_details);
  const callbackScheduledMs = callbackRecord ? new Date(callbackRecord.scheduled_at).getTime() : NaN;
  const isScheduledCallbackDue =
    Boolean(callbackRecord) && Number.isFinite(callbackScheduledMs) && callbackScheduledMs <= nowMs;

  const stage = classifyFollowupStage({
    lead: input.lead,
    messages: sortedChrono,
    previewOpenedAt: input.previewOpenedAt,
    isScheduledCallbackDue,
  });

  const isInstagramChannel =
    input.channel === "instagram" || isInstagramJidSafe(input.remoteJid);

  const lastInboundMsg = [...sortedChrono]
    .reverse()
    .find((m) => isChatRowInbound(m as { sender_type?: string | null; is_from_me?: boolean | null }));
  const inboundCandidatesMs = [
    lastInboundMsg?.created_at ? new Date(lastInboundMsg.created_at).getTime() : NaN,
    input.lastCustomerInboundAt ? new Date(input.lastCustomerInboundAt).getTime() : NaN,
    input.session?.last_customer_message_at
      ? new Date(input.session.last_customer_message_at).getTime()
      : NaN,
  ].filter((ms) => Number.isFinite(ms));
  const lastCustomerInboundMs =
    inboundCandidatesMs.length > 0 ? Math.max(...inboundCandidatesMs) : NaN;

  const explicitIgExpiryMs = (() => {
    const raw = input.igWindowExpiresAt || input.session?.ig_window_expires_at || null;
    if (!raw) return NaN;
    const ms = new Date(raw).getTime();
    return Number.isFinite(ms) ? ms : NaN;
  })();

  const igWindowExpiresMs = isInstagramChannel
    ? Number.isFinite(explicitIgExpiryMs)
      ? explicitIgExpiryMs
      : Number.isFinite(lastCustomerInboundMs)
        ? lastCustomerInboundMs + IG_WINDOW_24H_MS
        : NaN
    : NaN;
  const igWindowExpiresAtIso =
    isInstagramChannel && Number.isFinite(igWindowExpiresMs)
      ? new Date(igWindowExpiresMs).toISOString()
      : null;

  const leadHasPhone =
    String(input.lead?.telefone || "").replace(/\D/g, "").length >= 10;
  const waFallbackEnabled = input.instagramFollowupWaFallback !== false;

  const isColdStage = stage === "no_reply_after_open" || stage === "replied_no_offer";
  const isPostPreviewStageForLimits =
    stage === "preview_sent_not_opened" ||
    stage === "preview_opened_silent" ||
    stage === "proposal_sent_silent";
  const stageMaxAttempts = isColdStage
    ? input.strategy.max_attempts_cold ?? input.strategy.max_attempts
    : isPostPreviewStageForLimits
      ? input.strategy.max_attempts_post_preview ?? input.strategy.max_attempts
      : input.strategy.max_attempts;

  const isBreakupStep =
    input.strategy.breakup_on_last_step &&
    input.attemptsSent + 1 >= stageMaxAttempts;

  const finish = (
    blocking: FollowupGuardCheck | null,
    extra?: { whatsappFallbackRecommended?: boolean },
  ): EvaluateFollowupLocksResult => ({
    allowed: blocking === null,
    action: blocking?.action ?? "send",
    stage: blocking ? (blocking.code === "waiting_our_preview_delivery" ? "do_not_send" : stage) : stage,
    blockingLock: blocking,
    checks,
    rescheduleAtIso: blocking?.rescheduleAtIso,
    reason: blocking ? blocking.reason : "all_deterministic_locks_passed",
    isBreakupStep,
    callbackContext: isScheduledCallbackDue ? callbackRecord : null,
    ...(isInstagramChannel ? { igWindowExpiresAt: igWindowExpiresAtIso } : {}),
    ...(extra?.whatsappFallbackRecommended ? { whatsappFallbackRecommended: true } : {}),
  });

  // TRAVA 1: Stop-on-reply / última mensagem é do lead aguardando nossa resposta
  {
    const lastFollowupMs = input.lastFollowupSentAt ? new Date(input.lastFollowupSentAt).getTime() : NaN;
    const repliedSinceFollowup =
      Number.isFinite(lastFollowupMs) &&
      sortedChrono.some(
        (m) =>
          isChatRowInbound(m as { sender_type?: string | null; is_from_me?: boolean | null }) &&
          m.created_at &&
          new Date(m.created_at).getTime() > lastFollowupMs,
      );
    const latestIsCustomer =
      Boolean(latestMsg) &&
      isChatRowInbound(latestMsg as { sender_type?: string | null; is_from_me?: boolean | null });

    if (latestIsCustomer || repliedSinceFollowup) {
      const check: FollowupGuardCheck = {
        lockNumber: 1,
        code: "stop_on_reply",
        passed: false,
        action: "cancel",
        reason: latestIsCustomer
          ? "Última mensagem é do cliente aguardando resposta nossa."
          : "Cliente já respondeu desde o último follow-up.",
      };
      checks.push(check);
      return finish(check);
    }
    checks.push({ lockNumber: 1, code: "stop_on_reply", passed: true, reason: "OK" });
  }

  // TRAVA 2: Opt-out / status terminal / recusa no chat
  {
    const leadStatus = String(input.lead?.status || "").trim().toLowerCase();
    const recentCustomerTexts = sortedChrono
      .filter((m) => isChatRowInbound(m as { sender_type?: string | null; is_from_me?: boolean | null }))
      .slice(-6)
      .map((m) => String(m.content || "").trim())
      .filter(Boolean);
    const refusalInChat = recentCustomerTexts.some(
      (txt) => isExplicitOptOutRequest(txt) || IMPLICIT_OR_EXPLICIT_REFUSAL_RE.test(txt),
    );
    if (input.lead?.opt_out === true || TERMINAL_LEAD_STATUSES.has(leadStatus) || refusalInChat) {
      const check: FollowupGuardCheck = {
        lockNumber: 2,
        code: "opt_out_or_terminal",
        passed: false,
        action: "cancel",
        reason:
          input.lead?.opt_out === true
            ? "Lead marcou opt-out."
            : TERMINAL_LEAD_STATUSES.has(leadStatus)
              ? `Lead em status terminal (${leadStatus}).`
              : "Recusa ou pedido de saída detectado no histórico.",
      };
      checks.push(check);
      return finish(check);
    }
    checks.push({ lockNumber: 2, code: "opt_out_or_terminal", passed: true, reason: "OK" });
  }

  // TRAVA 3: Reunião ativa futura (salvo retorno agendado explícito)
  {
    if (input.hasActiveFutureAppointment && !isScheduledCallbackDue) {
      const check: FollowupGuardCheck = {
        lockNumber: 3,
        code: "active_future_appointment",
        passed: false,
        action: "cancel",
        reason: "Lead já possui reunião confirmada futura.",
      };
      checks.push(check);
      return finish(check);
    }
    checks.push({ lockNumber: 3, code: "active_future_appointment", passed: true, reason: "OK" });
  }

  // TRAVA 4: Handoff humano ativo (paused_manual recente < cooldown), respeitando flag pós-prévia
  {
    const cooldownMs = Math.max(1, input.strategy.human_handoff_cooldown_hours) * 60 * 60 * 1000;
    const botStatus = String(input.session?.bot_status || "").toLowerCase();
    const pausedBy = String(input.session?.paused_by || "").toLowerCase();
    const pausedAtMs = input.session?.paused_at ? new Date(input.session.paused_at).getTime() : NaN;
    const isPausedManual =
      botStatus === "paused_manual" ||
      botStatus === "human_takeover" ||
      pausedBy === "paused_manual" ||
      pausedBy === "bot_paused" ||
      (botStatus === "bot_paused" &&
        (pausedBy === "human" ||
          pausedBy === "manual" ||
          pausedBy === "manual_preview_delivery" ||
          pausedBy === "sarah_preview_accepted"));
    const recentManualPause =
      isPausedManual && (!Number.isFinite(pausedAtMs) || nowMs - pausedAtMs < cooldownMs);

    const lastHumanMsg = [...sortedChrono]
      .reverse()
      .find((m) => String(m.sender_type || m.sender || "").toLowerCase() === "human");
    const lastHumanMs = lastHumanMsg?.created_at ? new Date(lastHumanMsg.created_at).getTime() : NaN;
    const recentHumanReply = Number.isFinite(lastHumanMs) && nowMs - lastHumanMs < cooldownMs;

    const isPostPreviewStage =
      stage === "preview_sent_not_opened" || stage === "preview_opened_silent";
    const bypassedByPostPreviewFlag =
      input.strategy.allow_after_human_handoff_post_preview &&
      isPostPreviewStage &&
      !recentHumanReply;

    if ((recentManualPause || recentHumanReply) && !bypassedByPostPreviewFlag && !isScheduledCallbackDue) {
      const check: FollowupGuardCheck = {
        lockNumber: 4,
        code: "human_handoff_active",
        passed: false,
        action: "block",
        reason: "Atendimento humano (paused_manual/X1) ativo nas últimas horas.",
      };
      checks.push(check);
      return finish(check);
    }
    checks.push({ lockNumber: 4, code: "human_handoff_active", passed: true, reason: "OK" });
  }

  // TRAVA 5: Bot externo bancário/institucional ou URA em loop
  {
    const recentInbound = sortedChrono
      .filter((m) => isChatRowInbound(m as { sender_type?: string | null; is_from_me?: boolean | null }))
      .slice(-8)
      .map((m) => String(m.content || "").trim())
      .filter(Boolean);
    const botCheck = detectExternalInstitutionalBot({
      remoteJid: input.remoteJid,
      pushName: input.pushName,
      verifiedName: input.verifiedName,
      isVerifiedBusiness: input.isVerifiedBusiness,
      isRegisteredActiveLead: input.isRegisteredActiveLead ?? Boolean(input.lead?.id),
      recentInboundTexts: recentInbound,
    });
    const lastInboundText = recentInbound.length > 0 ? recentInbound[recentInbound.length - 1] : "";
    const guardHistory: GuardHistoryMessage[] = sortedChrono.map((m) => ({
      sender_type: m.sender_type,
      sender: m.sender,
      content: m.content,
      message_id: m.message_id,
    }));
    const uraCheck = lastInboundText
      ? detectBotOrUraLoop({ currentText: lastInboundText, history: guardHistory })
      : { isLoop: false, reason: null };

    if (botCheck.isBot || uraCheck.isLoop) {
      const check: FollowupGuardCheck = {
        lockNumber: 5,
        code: "external_bot_or_ura_loop",
        passed: false,
        action: "cancel",
        reason: botCheck.isBot
          ? `Bot externo institucional detectado (${botCheck.matchedBrand || botCheck.reason}).`
          : `Loop de URA/bot detectado (${uraCheck.reason}).`,
      };
      checks.push(check);
      return finish(check);
    }
    checks.push({ lockNumber: 5, code: "external_bot_or_ura_loop", passed: true, reason: "OK" });
  }

  // TRAVA 6: Limite máximo de tentativas + intervalo mínimo real entre follow-ups
  // No Instagram (janela 24h Meta): máx. 1 toque suave dentro da janela (T+18h..20h).
  {
    const effectiveMaxAttempts = isInstagramChannel ? 1 : stageMaxAttempts;
    if (!isScheduledCallbackDue && input.attemptsSent >= effectiveMaxAttempts) {
      const check: FollowupGuardCheck = {
        lockNumber: 6,
        code: isInstagramChannel ? "ig_window_24h_max_attempts" : "max_attempts_reached",
        passed: false,
        action: "cancel",
        reason: isInstagramChannel
          ? "Limite de 1 toque suave na janela de 24h do Instagram já atingido."
          : `Limite máximo de ${effectiveMaxAttempts} tentativas atingido.`,
      };
      checks.push(check);
      return finish(check, {
        whatsappFallbackRecommended: isInstagramChannel && leadHasPhone && waFallbackEnabled,
      });
    }

    const lastOutboundMsg = [...sortedChrono]
      .reverse()
      .find((m) => isChatRowOutbound(m as { sender_type?: string | null; is_from_me?: boolean | null }));
    const lastOutboundMs = Math.max(
      input.lastFollowupSentAt ? new Date(input.lastFollowupSentAt).getTime() : 0,
      lastOutboundMsg?.created_at ? new Date(lastOutboundMsg.created_at).getTime() : 0,
    );
    const hasInboundMessage = sortedChrono.some((m) =>
      isChatRowInbound(m as { sender_type?: string | null; is_from_me?: boolean | null }),
    );
    const isSecretaryGatekeeper =
      input.strategy.allow_same_day_for_secretary === true &&
      input.attemptsSent === 0 &&
      hasInboundMessage &&
      !isPostPreviewStageForLimits &&
      (input.lead?.business_details?.interlocutor_role === "secretary_gatekeeper" ||
        detectGatekeeperSecretary(sortedChrono).isSecretary);
    const secretaryDelayHours = Math.min(8, Math.max(2, Number(input.strategy.secretary_same_day_delay_hours ?? 5)));

    const effectiveMinIntervalHours = isInstagramChannel
      ? Math.min(Math.max(1, input.strategy.min_interval_hours), 18)
      : isSecretaryGatekeeper
        ? Math.min(Math.max(1, input.strategy.min_interval_hours), secretaryDelayHours)
        : Math.max(1, input.strategy.min_interval_hours);
    const minIntervalMs = effectiveMinIntervalHours * 60 * 60 * 1000;
    if (!isScheduledCallbackDue && !isInstagramChannel && lastOutboundMs > 0 && nowMs - lastOutboundMs < minIntervalMs) {
      const nextAt = new Date(lastOutboundMs + minIntervalMs).toISOString();
      const check: FollowupGuardCheck = {
        lockNumber: 6,
        code: "min_interval_not_elapsed",
        passed: false,
        action: "reschedule",
        rescheduleAtIso: nextAt,
        reason: `Intervalo mínimo real de ${effectiveMinIntervalHours}h ainda não atingido.`,
      };
      checks.push(check);
      return finish(check);
    }
    checks.push({
      lockNumber: 6,
      code: "max_attempts_and_interval",
      passed: true,
      reason: isSecretaryGatekeeper ? "OK (exceção secretária mesmo dia)" : "OK",
    });
  }

  // TRAVA 9-IG (Pré-check de expiração): se canal Instagram e janela 24h já venceu (ou < 30 min),
  // cancela imediatamente antes de reagendar pelo expediente, sinalizando fallback WhatsApp.
  if (isInstagramChannel) {
    if (input.instagramFollowupBefore24h === false) {
      const check: FollowupGuardCheck = {
        lockNumber: 9,
        code: "ig_window_24h_disabled",
        passed: false,
        action: "cancel",
        reason: "Follow-up automático na janela de 24h do Instagram desativado no agente.",
      };
      checks.push(check);
      return finish(check, { whatsappFallbackRecommended: leadHasPhone && waFallbackEnabled });
    }

    const safeExpiryMs = Number.isFinite(igWindowExpiresMs)
      ? igWindowExpiresMs - IG_WINDOW_SAFE_MARGIN_MS
      : NaN;
    if (!Number.isFinite(safeExpiryMs) || nowMs >= safeExpiryMs) {
      const check: FollowupGuardCheck = {
        lockNumber: 9,
        code: "ig_window_24h_expired",
        passed: false,
        action: "cancel",
        reason: "ig_window_24h_expired: janela de 24h da Meta no Instagram encerrada (ou margem < 30 min).",
      };
      checks.push(check);
      return finish(check, { whatsappFallbackRecommended: leadHasPhone && waFallbackEnabled });
    }
  }

  // TRAVA 7: Expediente (08:30–19:30 BRT configurável) + guarda sunday_only / sat_sun / niche_saturday_rules
  {
    const win = evaluateBusinessWindow(now, input.strategy.business_hours, input.strategy.weekend_guard, {
      nicheSaturdayRules: input.strategy.niche_saturday_rules ?? null,
      lead: input.lead ?? null,
    });
    if (!win.allowed) {
      if (isInstagramChannel && Number.isFinite(igWindowExpiresMs)) {
        const safeExpiryMs = igWindowExpiresMs - IG_WINDOW_SAFE_MARGIN_MS;
        const nextWinMs = win.nextWindowIso ? new Date(win.nextWindowIso).getTime() : NaN;
        if (!Number.isFinite(nextWinMs) || nextWinMs >= safeExpiryMs) {
          const check: FollowupGuardCheck = {
            lockNumber: 9,
            code: "ig_window_24h_expired",
            passed: false,
            action: "cancel",
            reason:
              "ig_window_24h_expired: janela de 24h do Instagram expira antes do próximo expediente comercial.",
          };
          checks.push(check);
          return finish(check, { whatsappFallbackRecommended: leadHasPhone && waFallbackEnabled });
        }
      }
      const check: FollowupGuardCheck = {
        lockNumber: 7,
        code: win.reason,
        passed: false,
        action: "reschedule",
        rescheduleAtIso: win.nextWindowIso,
        reason:
          win.reason === "weekend_guard_blocked"
            ? "Guarda de fim de semana ativa — reagendado para próximo dia útil."
            : `Fora da janela comercial (${input.strategy.business_hours.start}–${input.strategy.business_hours.end}).`,
      };
      checks.push(check);
      return finish(check);
    }
    checks.push({ lockNumber: 7, code: "business_hours_and_weekend", passed: true, reason: "OK" });
  }

  // TRAVA 8: Teto diário por chip / tenant
  {
    const instCount = Number(input.dailyInstanceCount ?? 0);
    const tenantCount = Number(input.dailyTenantCount ?? 0);
    if (instCount >= input.strategy.daily_cap_per_instance) {
      const check: FollowupGuardCheck = {
        lockNumber: 8,
        code: "daily_cap_instance_reached",
        passed: false,
        action: "defer",
        reason: `Teto diário do chip atingido (${instCount}/${input.strategy.daily_cap_per_instance}).`,
      };
      checks.push(check);
      return finish(check);
    }
    if (tenantCount >= input.strategy.daily_cap_per_tenant) {
      const check: FollowupGuardCheck = {
        lockNumber: 8,
        code: "daily_cap_tenant_reached",
        passed: false,
        action: "defer",
        reason: `Teto diário do tenant atingido (${tenantCount}/${input.strategy.daily_cap_per_tenant}).`,
      };
      checks.push(check);
      return finish(check);
    }
    checks.push({ lockNumber: 8, code: "daily_caps", passed: true, reason: "OK" });
  }

  // TRAVA 9: Chip desconectado / quarentena / rehab / berçário / external shield
  // + TRAVA 9-IG (ig_window_24h): no Instagram permite no máx. 1 toque suave em T+18h..20h clampado ao expediente.
  if (isInstagramChannel) {
    const safeExpiryMs = igWindowExpiresMs - IG_WINDOW_SAFE_MARGIN_MS;
    const softTouchStartMs = igWindowExpiresMs - IG_SOFT_TOUCH_BEFORE_EXPIRY_MS; // T+18h

    if (input.chipHealth && !input.chipHealth.connected) {
      const check: FollowupGuardCheck = {
        lockNumber: 9,
        code: "ig_channel_disconnected",
        passed: false,
        action: "defer",
        reason: input.chipHealth.reason || "Conexão Instagram desconectada.",
      };
      checks.push(check);
      return finish(check);
    }

    if (!isScheduledCallbackDue && nowMs < softTouchStartMs) {
      const idealDate = new Date(softTouchStartMs);
      const idealWin = evaluateBusinessWindow(
        idealDate,
        input.strategy.business_hours,
        input.strategy.weekend_guard,
      );
      let targetMs = softTouchStartMs;

      if (!idealWin.allowed) {
        const nextWinMs = idealWin.nextWindowIso ? new Date(idealWin.nextWindowIso).getTime() : NaN;
        if (Number.isFinite(nextWinMs) && nextWinMs < safeExpiryMs) {
          targetMs = nextWinMs;
        } else {
          // T+18h cai fora do expediente e o próximo expediente já excederia 23.5h:
          // antecipa para perto do fechamento do expediente atual (ou libera agora se já próximo).
          const [endH, endM] = input.strategy.business_hours.end.split(":").map(Number);
          const brtNow = new Date(nowMs - 3 * 60 * 60 * 1000);
          const currentMins = brtNow.getUTCHours() * 60 + brtNow.getUTCMinutes();
          const endMins = (Number.isFinite(endH) ? endH : 19) * 60 + (Number.isFinite(endM) ? endM : 30);
          const minsUntilClose = endMins - currentMins;
          if (minsUntilClose > 45) {
            targetMs = nowMs + (minsUntilClose - 30) * 60 * 1000;
          } else {
            targetMs = nowMs;
          }
        }
      }

      if (targetMs > nowMs && targetMs < safeExpiryMs) {
        const check: FollowupGuardCheck = {
          lockNumber: 9,
          code: "ig_window_24h",
          passed: false,
          action: "reschedule",
          rescheduleAtIso: new Date(targetMs).toISOString(),
          reason: "Aguardando janela ideal de toque suave (T+18h..20h) antes do encerramento das 24h no Instagram.",
        };
        checks.push(check);
        return finish(check);
      }
    }

    checks.push({
      lockNumber: 9,
      code: "ig_window_24h",
      passed: true,
      reason: "OK (toque suave dentro da janela 24h do Instagram)",
    });
  } else {
    const health = input.chipHealth;
    if (
      health &&
      (!health.connected ||
        health.quarantined ||
        health.inRehab ||
        health.isNursery ||
        health.lowHealth ||
        health.externalShieldBlocked)
    ) {
      const check: FollowupGuardCheck = {
        lockNumber: 9,
        code: "chip_unhealthy_or_shielded",
        passed: false,
        action: "defer",
        reason: health.reason || "Chip desconectado, em quarentena/rehab ou protegido pelo escudo externo.",
      };
      checks.push(check);
      return finish(check);
    }
    checks.push({ lockNumber: 9, code: "chip_health_and_shield", passed: true, reason: "OK" });
  }

  // TRAVA 10: Callback agendado (agendar_retorno_followup)
  {
    if (callbackRecord && Number.isFinite(callbackScheduledMs) && callbackScheduledMs > nowMs) {
      const check: FollowupGuardCheck = {
        lockNumber: 10,
        code: "scheduled_callback_not_due",
        passed: false,
        action: "reschedule",
        rescheduleAtIso: callbackRecord.scheduled_at,
        reason: `Retorno agendado para ${new Date(callbackRecord.scheduled_at).toLocaleDateString("pt-BR")} (${callbackRecord.reason}).`,
      };
      checks.push(check);
      return finish(check);
    }
    checks.push({
      lockNumber: 10,
      code: "scheduled_callback",
      passed: true,
      reason: isScheduledCallbackDue ? `Callback liberado (${callbackRecord?.reason})` : "OK",
    });
  }

  // TRAVA 11: Nunca cobrar se NÓS devemos algo ao lead (prévia aceita/solicitada ainda não entregue)
  {
    const leadStatus = String(input.lead?.status || "").trim().toLowerCase();
    const previaStatus = String(input.lead?.previa_status || "").trim().toUpperCase();
    const owesPreview =
      leadStatus === "previa_solicitada" ||
      leadStatus === "previa_aceita" ||
      PREVIEW_OWED_STATUS_SET.has(previaStatus) ||
      previaStatus === "PREVIA_ACEITA_X1" ||
      previaStatus === "GERANDO" ||
      previaStatus === "PREVIA_FALHOU";
    const alreadyDelivered =
      Boolean(input.lead?.previa_link_enviado_em) ||
      hasPreviewLinkInHistory(sortedChrono, input.lead?.link_previa);

    if (owesPreview && !alreadyDelivered && !isScheduledCallbackDue) {
      const check: FollowupGuardCheck = {
        lockNumber: 11,
        code: "waiting_our_preview_delivery",
        passed: false,
        action: "block",
        reason: "Nós ainda devemos a entrega da prévia aceita pelo lead (waiting_our_preview_delivery).",
      };
      checks.push(check);
      return finish(check);
    }
    checks.push({ lockNumber: 11, code: "never_chase_when_we_owe_delivery", passed: true, reason: "OK" });
  }

  return finish(null);
}

export function extractOutreachHookFromBusinessDetails(
  businessDetails: Record<string, unknown> | null | undefined,
): string {
  if (!businessDetails || typeof businessDetails !== "object") return "";
  const raw = businessDetails.outreach_hook;
  if (typeof raw === "string") return raw.trim();
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    const obj = raw as Record<string, unknown>;
    const candidate = obj.hookText ?? obj.snippet ?? obj.text ?? obj.hook ?? obj.reason;
    if (typeof candidate === "string") return candidate.trim();
  }
  return "";
}

/**
 * Seleciona e renderiza o template fallback seguro para o estágio e passo atual.
 */
export function renderFollowupFallbackTemplate(params: {
  strategy: IntelligentFollowupStrategyConfig;
  stage: FollowupStage;
  attemptIndex: number;
  lead?: Record<string, unknown> | null;
  remoteJid: string;
  pushName?: string | null;
  callbackReason?: string | null;
  now?: Date;
}): string {
  const { strategy, stage, attemptIndex } = params;
  const idx = Math.max(0, attemptIndex);
  let rawTemplate: string;

  if (stage === "scheduled_callback") {
    rawTemplate = strategy.templates.scheduled_callback;
  } else if (stage === "preview_opened_silent") {
    const arr = strategy.templates.post_preview_opened;
    rawTemplate = arr[Math.min(idx, arr.length - 1)] || arr[0] || "";
  } else if (stage === "preview_sent_not_opened") {
    const arr = strategy.templates.post_preview_not_opened;
    rawTemplate = arr[Math.min(idx, arr.length - 1)] || arr[0] || "";
  } else if (stage === "proposal_sent_silent") {
    const arr = strategy.templates.proposal_sent;
    rawTemplate = arr[Math.min(idx, arr.length - 1)] || arr[0] || "";
  } else {
    const arr = strategy.templates.cold;
    rawTemplate = arr[Math.min(idx, arr.length - 1)] || arr[0] || "";
  }

  const bd =
    params.lead?.business_details && typeof params.lead.business_details === "object"
      ? (params.lead.business_details as Record<string, unknown>)
      : null;
  const outreachHook = strategy.use_initial_hook === false ? "" : extractOutreachHookFromBusinessDetails(bd);

  const dynamicVars: Record<string, string | number | boolean | null | undefined> = {};
  if (params.callbackReason) dynamicVars.callback_reason = params.callbackReason;
  if (outreachHook) dynamicVars.gancho_inicial = outreachHook;

  const ctx: TemplateContext = leadRowToTemplateContext(params.lead ?? null, {
    remoteJid: params.remoteJid,
    push_name: params.pushName ?? null,
    now: params.now,
    variables: Object.keys(dynamicVars).length > 0 ? dynamicVars : undefined,
  });

  let rendered = renderTemplate(rawTemplate, ctx, { spintax: true });
  rendered = rendered
    .replace(/\{\{\s*[\w-]+\s*\}\}/g, "")
    .replace(/\{\s*[\w-]+\s*\}/g, "")
    .replace(/[ \t]{2,}/g, " ")
    .replace(/\s+([.,!?])/g, "$1")
    .trim();
  return rendered;
}

function buildContextualClassifierPrompt(params: {
  agentName: string;
  agentMainPrompt: string;
  strategy: IntelligentFollowupStrategyConfig;
  stageHint: FollowupStage;
  attemptNumber: number;
  maxAttempts: number;
  isBreakupStep: boolean;
  leadName: string;
  historyLines: string;
  callbackContext?: ScheduledCallbackRecord | null;
  outreachHook?: string | null;
  fallbackDraft: string;
}): string {
  const promptExcerpt = params.agentMainPrompt.trim().slice(0, 1200);
  const callbackBlock = params.callbackContext
    ? `\nRETORNO AGENDADO PELO LEAD: Combinado para ${params.callbackContext.scheduled_at}. Motivo: "${params.callbackContext.reason}".\n`
    : "";
  const hookBlock =
    params.outreachHook && params.stageHint === "no_reply_after_open"
      ? `\nGANCHO INICIAL DO DISPARO (reaproveite com naturalidade se ajudar): "${params.outreachHook}"\n`
      : "";

  return `Você é o módulo classificador e redator de Follow-up Inteligente do agente "${params.agentName}".
Sua função é analisar as últimas mensagens reais da conversa e decidir se DEVEMOS enviar um follow-up agora ou VETAR o envio.

# IDENTIDADE / PROMPT DO AGENTE (RESUMO)
${promptExcerpt || "(Agente comercial consultivo padrão)"}

# ESTRATÉGIA DE FOLLOW-UP DESTE AGENTE
- Tom: ${params.strategy.tone_instructions}
- Estágio pré-classificado: ${params.stageHint}
- Tentativa atual: ${params.attemptNumber} de ${params.maxAttempts}${params.isBreakupStep ? " (ÚLTIMO TOQUE — faça break-up elegante sem pressão)" : ""}
${callbackBlock}${hookBlock}
# EMPRESA / LEAD
${params.leadName || "Cliente"}

# ÚLTIMAS 12 MENSAGENS DA CONVERSA (antigo -> recente)
${params.historyLines || "(sem histórico anterior)"}

# RASCUNHO-BASE DE REFERÊNCIA
${params.fallbackDraft}

# REGRAS DE VETO OBRIGATÓRIO (responda should_send: false)
1. Se o cliente já recusou explicitamente ou implicitamente ("obrigado mas não", "já fechamos com outro", "não tenho interesse", "agora não vou mexer nisso").
2. Se NÓS prometemos entregar algo (prévia, orçamento, arquivo, retorno do especialista) e ainda não entregamos.
3. Se a conversa já foi encerrada educadamente com despedida final.
4. Se o último texto parece bot/URA bancária/automática.

# REGRAS DE MENSAGEM (quando should_send: true)
- Máximo 2 linhas curtas e naturais de WhatsApp em PT-BR, no tom exato do agente.
- Sem asteriscos, sem markdown, sem emojis exagerados, sem clichês ("espero que esteja bem").
- Nunca repita literalmente uma mensagem já enviada pelo SDR.

Responda ESTRITAMENTE em JSON válido:
{
  "stage": "no_reply_after_open" | "replied_no_offer" | "preview_sent_not_opened" | "preview_opened_silent" | "proposal_sent_silent" | "scheduled_callback" | "do_not_send",
  "should_send": true | false,
  "veto_reason": "motivo curto se should_send=false, senão null",
  "message": "mensagem final pronta de até 2 linhas se should_send=true, senão null"
}`;
}

const VALID_STAGES = new Set<FollowupStage>([
  "no_reply_after_open",
  "replied_no_offer",
  "preview_sent_not_opened",
  "preview_opened_silent",
  "proposal_sent_silent",
  "scheduled_callback",
  "do_not_send",
]);

function parseClassifierJson(rawText: string): ContextualClassifierOutput | null {
  const cleaned = String(rawText || "").trim();
  if (!cleaned) return null;
  const jsonMatch = cleaned.match(/\{[\s\S]*\}/);
  if (!jsonMatch) return null;
  try {
    const parsed = JSON.parse(jsonMatch[0]) as Record<string, unknown>;
    if (typeof parsed.should_send !== "boolean") return null;
    const rawStage = String(parsed.stage || "").trim() as FollowupStage;
    const stage: FollowupStage = VALID_STAGES.has(rawStage) ? rawStage : "no_reply_after_open";
    return {
      stage,
      should_send: parsed.should_send,
      veto_reason: typeof parsed.veto_reason === "string" ? parsed.veto_reason.trim() : null,
      message: typeof parsed.message === "string" ? parsed.message.trim() : null,
    };
  } catch {
    return null;
  }
}

async function defaultContextualAiRunner(input: {
  prompt: string;
  modelRef: string;
  clientId: string;
}): Promise<ContextualClassifierOutput | null> {
  try {
    const { resolveModel } = await import("@/lib/ai-default-model");
    const { generateText } = await import("@/lib/ai-provider");
    const { getAiKeys } = await import("@/lib/ai-keys");
    const modelId = await resolveModel(input.modelRef || null, input.clientId);
    if (!modelId) return null;
    const keys = await getAiKeys();
    const out = await generateText({
      modelRef: modelId,
      prompt: input.prompt,
      temperature: 0.4,
      reasoningMode: 0,
      thinkingBudget: 0,
      maxOutputTokens: 280,
      geminiApiKey: keys.gemini,
      openrouterApiKey: keys.openrouter,
      nvidiaApiKey: keys.nvidia,
    });
    if (out.usage && (out.usage.totalTokens > 0 || out.usage.promptTokens > 0)) {
      import("@/lib/token-usage")
        .then(({ logTokenUsage }) =>
          logTokenUsage({
            source: "followup",
            sourceLabel: "Follow-up Contextual IA",
            clientId: input.clientId,
            model: out.modelUsed || modelId,
            provider: out.provider,
            promptTokens: out.usage?.promptTokens || 0,
            completionTokens: out.usage?.completionTokens || 0,
            totalTokens: out.usage?.totalTokens || 0,
          }),
        )
        .catch(() => {});
    }
    return parseClassifierJson(out.text);
  } catch {
    return null;
  }
}

/**
 * Avalia TODAS as 12 travas (1–11 determinísticas + 12 Classificador Contextual com Veto IA).
 * Se a IA vetar (`should_send: false`), NUNCA envia fallback!
 * Fallback template só é usado em caso de falha técnica/timeout da IA (com travas 1–11 verdes).
 */
export async function evaluateIntelligentFollowupFull(
  input: EvaluateFollowupLocksInput & {
    clientId: string;
    agentName?: string | null;
    agentMainPrompt?: string | null;
    agentTargetModel?: string | null;
    aiRunner?: ContextualAiRunner;
    aiTimeoutMs?: number;
  },
): Promise<EvaluateFollowupFullResult> {
  const lockResult = evaluateIntelligentFollowupLocks(input);
  if (!lockResult.allowed) {
    return {
      ...lockResult,
      message: null,
      usedAi: false,
      usedFallbackTemplate: false,
    };
  }

  const fallbackText = renderFollowupFallbackTemplate({
    strategy: input.strategy,
    stage: lockResult.stage,
    attemptIndex: input.attemptsSent,
    lead: (input.lead as Record<string, unknown> | null) ?? null,
    remoteJid: input.remoteJid,
    pushName: input.pushName,
    callbackReason: lockResult.callbackContext?.reason ?? null,
    now: input.now,
  });

  if (!input.strategy.ai_contextual_enabled) {
    return {
      ...lockResult,
      checks: [
        ...lockResult.checks,
        { lockNumber: 12, code: "contextual_ai_disabled", passed: true, reason: "IA contextual desativada; usando template." },
      ],
      message: fallbackText,
      usedAi: false,
      usedFallbackTemplate: true,
    };
  }

  const last12 = [...(input.messages || [])]
    .sort((a, b) => {
      const ta = a.created_at ? new Date(a.created_at).getTime() : 0;
      const tb = b.created_at ? new Date(b.created_at).getTime() : 0;
      return ta - tb;
    })
    .slice(-12);

  const historyLines = last12
    .map((m) => {
      const role = isChatRowOutbound(m as { sender_type?: string | null; is_from_me?: boolean | null })
        ? "SDR"
        : "CLIENTE";
      const when = m.created_at ? new Date(m.created_at).toLocaleString("pt-BR") : "";
      return `${when ? `[${when}] ` : ""}${role}: ${String(m.content || "").trim()}`;
    })
    .filter((line) => line.length > 5)
    .join("\n");

  const outreachHook =
    input.strategy.use_initial_hook === false
      ? ""
      : extractOutreachHookFromBusinessDetails(
          input.lead?.business_details && typeof input.lead.business_details === "object"
            ? (input.lead.business_details as Record<string, unknown>)
            : null,
        );

  const stageMaxAttemptsForPrompt =
    lockResult.stage === "no_reply_after_open" || lockResult.stage === "replied_no_offer"
      ? input.strategy.max_attempts_cold ?? input.strategy.max_attempts
      : lockResult.stage === "preview_sent_not_opened" ||
          lockResult.stage === "preview_opened_silent" ||
          lockResult.stage === "proposal_sent_silent"
        ? input.strategy.max_attempts_post_preview ?? input.strategy.max_attempts
        : input.strategy.max_attempts;

  const prompt = buildContextualClassifierPrompt({
    agentName: String(input.agentName || "Agente Comercial"),
    agentMainPrompt: String(input.agentMainPrompt || ""),
    strategy: input.strategy,
    stageHint: lockResult.stage,
    attemptNumber: input.attemptsSent + 1,
    maxAttempts: stageMaxAttemptsForPrompt,
    isBreakupStep: lockResult.isBreakupStep,
    leadName: String(input.lead?.nome_negocio || input.pushName || "Lead"),
    historyLines,
    callbackContext: lockResult.callbackContext,
    outreachHook,
    fallbackDraft: fallbackText,
  });

  const runner = input.aiRunner ?? defaultContextualAiRunner;
  const timeoutMs = input.aiTimeoutMs ?? 12_000;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let aiResult: ContextualClassifierOutput | null = null;

  try {
    const modelRef = input.strategy.ai_model || input.agentTargetModel || "";
    const racePromise = Promise.race([
      runner({ prompt, modelRef, clientId: input.clientId }),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), timeoutMs);
      }),
    ]);
    aiResult = await racePromise;
  } catch {
    aiResult = null;
  } finally {
    if (timer) clearTimeout(timer);
  }

  // REGRA CRÍTICA TRAVA 12: Se a IA vetou (should_send === false), NUNCA mandar fallback!
  if (aiResult && (aiResult.should_send === false || aiResult.stage === "do_not_send")) {
    const vetoReason = aiResult.veto_reason || "Veto contextual da IA (should_send=false).";
    const vetoCheck: FollowupGuardCheck = {
      lockNumber: 12,
      code: "ai_contextual_veto",
      passed: false,
      action: "vetoed",
      reason: vetoReason,
    };
    return {
      ...lockResult,
      allowed: false,
      action: "vetoed",
      stage: aiResult.stage,
      blockingLock: vetoCheck,
      checks: [...lockResult.checks, vetoCheck],
      reason: vetoReason,
      message: null,
      usedAi: true,
      usedFallbackTemplate: false,
      vetoReason,
    };
  }

  if (aiResult && aiResult.should_send === true && aiResult.message && aiResult.message.trim().length >= 5) {
    const cleanMsg = aiResult.message
      .replace(/^["']|["']$/g, "")
      .replace(/\{\{\s*[\w-]+\s*\}\}/g, "")
      .replace(/\{\s*[\w-]+\s*\}/g, "")
      .trim();
    if (cleanMsg.length >= 5) {
      return {
        ...lockResult,
        stage: aiResult.stage,
        checks: [
          ...lockResult.checks,
          { lockNumber: 12, code: "ai_contextual_approved", passed: true, reason: `Aprovado no estágio ${aiResult.stage}.` },
        ],
        message: cleanMsg,
        usedAi: true,
        usedFallbackTemplate: false,
      };
    }
  }

  // Timeout ou falha técnica da IA com travas 1–11 verdes -> usa fallback seguro
  return {
    ...lockResult,
    checks: [
      ...lockResult.checks,
      {
        lockNumber: 12,
        code: "ai_contextual_fallback_after_tech_error",
        passed: true,
        reason: "Timeout/erro técnico da IA; usando template seguro com travas 1–11 aprovadas.",
      },
    ],
    message: fallbackText,
    usedAi: false,
    usedFallbackTemplate: true,
  };
}

function getBrtDayKey(now: Date = new Date()): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Sao_Paulo",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(now);
}

/**
 * Lê contadores diários de follow-up por chip e por tenant em `app_settings` (zero migrations).
 */
export async function readIntelligentFollowupDailyCounters(
  clientId: string,
  instanceName: string,
  now: Date = new Date(),
): Promise<{ instanceCount: number; tenantCount: number }> {
  if (!supabaseAdmin || !clientId) return { instanceCount: 0, tenantCount: 0 };
  const day = getBrtDayKey(now);
  const instKey = `followup_daily_inst:${clientId}:${instanceName}:${day}`;
  const tenantKey = `followup_daily_tenant:${clientId}:${day}`;
  try {
    const { data } = await supabaseAdmin
      .from("app_settings")
      .select("key, value")
      .in("key", [instKey, tenantKey]);
    const rows = Array.isArray(data) ? (data as Array<{ key?: string; value?: string }>) : [];
    const instVal = Number(rows.find((r) => r.key === instKey)?.value || 0);
    const tenantVal = Number(rows.find((r) => r.key === tenantKey)?.value || 0);
    return {
      instanceCount: Number.isFinite(instVal) ? Math.max(0, instVal) : 0,
      tenantCount: Number.isFinite(tenantVal) ? Math.max(0, tenantVal) : 0,
    };
  } catch {
    return { instanceCount: 0, tenantCount: 0 };
  }
}

/**
 * Incrementa contadores diários de follow-up em `app_settings` (best-effort pós-envio).
 */
export async function recordIntelligentFollowupDailySend(
  clientId: string,
  instanceName: string,
  now: Date = new Date(),
): Promise<void> {
  if (!supabaseAdmin || !clientId) return;
  const day = getBrtDayKey(now);
  const instKey = `followup_daily_inst:${clientId}:${instanceName}:${day}`;
  const tenantKey = `followup_daily_tenant:${clientId}:${day}`;
  try {
    const cur = await readIntelligentFollowupDailyCounters(clientId, instanceName, now);
    await supabaseAdmin.from("app_settings").upsert(
      [
        { key: instKey, value: String(cur.instanceCount + 1) },
        { key: tenantKey, value: String(cur.tenantCount + 1) },
      ],
      { onConflict: "key" },
    );
  } catch {
    // best-effort
  }
}

/**
 * Busca callback agendado em `leads_extraidos.business_details.scheduled_callback` ou `app_settings`.
 */
export async function loadScheduledCallbackForLead(params: {
  clientId: string;
  remoteJid: string;
  leadId?: number | null;
  businessDetails?: Record<string, unknown> | null;
}): Promise<ScheduledCallbackRecord | null> {
  const fromBd = extractScheduledCallbackFromLead(params.businessDetails);
  if (fromBd) return fromBd;
  if (!supabaseAdmin || !params.clientId) return null;

  const keys: string[] = [];
  if (params.leadId) {
    keys.push(getScheduledCallbackAppSettingKey(params.clientId, params.leadId));
  }
  keys.push(getScheduledCallbackAppSettingKey(params.clientId, params.remoteJid));
  if (!isInstagramJidSafe(params.remoteJid)) {
    for (const digits of getBrazilPhoneVariants(params.remoteJid)) {
      if (digits.length >= 10) {
        keys.push(getScheduledCallbackAppSettingKey(params.clientId, digits));
      }
    }
  }

  try {
    const { data } = await supabaseAdmin
      .from("app_settings")
      .select("value")
      .in("key", Array.from(new Set(keys)))
      .limit(1);
    const raw = Array.isArray(data) && data[0] ? (data[0] as { value?: unknown }).value : null;
    if (typeof raw === "string" && raw.trim().startsWith("{")) {
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      return extractScheduledCallbackFromLead({ scheduled_callback: parsed });
    }
  } catch {
    // best-effort
  }
  return null;
}

/**
 * Persiste retorno agendado (`agendar_retorno_followup`) em `leads_extraidos.business_details`
 * e índice leve em `app_settings`, silenciando follow-ups genéricos pendentes até a data exata.
 */
export async function persistScheduledFollowupCallback(params: {
  clientId: string;
  remoteJid: string;
  agentId?: number | null;
  leadId?: number | null;
  existingBusinessDetails?: Record<string, unknown> | null;
  daysFromNow?: number | null;
  targetDateIso?: string | null;
  reason: string;
  now?: Date;
}): Promise<ScheduledCallbackRecord> {
  const record = buildScheduledCallbackRecord(params);
  if (!supabaseAdmin) return record;

  const jidVariants = new Set<string>([params.remoteJid]);
  if (!isInstagramJidSafe(params.remoteJid)) {
    for (const digits of getBrazilPhoneVariants(params.remoteJid)) {
      if (digits.length >= 10) {
        jidVariants.add(digits);
        jidVariants.add(`${digits}@s.whatsapp.net`);
      }
    }
  }
  const jidList = Array.from(jidVariants);

  // 1. Atualiza leads_extraidos.business_details.scheduled_callback sem sobrescrever demais campos
  try {
    let baseBd =
      params.existingBusinessDetails && typeof params.existingBusinessDetails === "object"
        ? { ...params.existingBusinessDetails }
        : null;
    let resolvedLeadId = params.leadId ?? null;

    if (!baseBd || !resolvedLeadId) {
      const { data: leadRow } = await supabaseAdmin
        .from("leads_extraidos")
        .select("id, business_details")
        .eq("client_id", params.clientId)
        .in("remoteJid", jidList)
        .limit(1)
        .maybeSingle();
      if (leadRow) {
        resolvedLeadId = (leadRow as { id?: number }).id ?? resolvedLeadId;
        const dbBd = (leadRow as { business_details?: unknown }).business_details;
        baseBd = dbBd && typeof dbBd === "object" ? { ...(dbBd as Record<string, unknown>) } : {};
      }
    }

    if (resolvedLeadId) {
      await supabaseAdmin
        .from("leads_extraidos")
        .update({
          business_details: {
            ...(baseBd || {}),
            scheduled_callback: record,
          },
          updated_at: record.created_at,
        })
        .eq("id", resolvedLeadId)
        .eq("client_id", params.clientId);
    }

    // 2. Índice leve em app_settings
    const settingKey = getScheduledCallbackAppSettingKey(
      params.clientId,
      resolvedLeadId ?? params.remoteJid,
    );
    await supabaseAdmin.from("app_settings").upsert(
      {
        key: settingKey,
        value: JSON.stringify(record),
      },
      { onConflict: "key" },
    );

    // 3. Reagenda / silencia follow-ups genéricos pendentes até a data exata combinada
    await Promise.all([
      supabaseAdmin
        .from("agent_followups")
        .update({ next_send_at: record.scheduled_at, updated_at: record.created_at })
        .eq("client_id", params.clientId)
        .in("remote_jid", jidList)
        .eq("status", "pending"),
      supabaseAdmin
        .from("followup_targets")
        .update({ next_send_at: record.scheduled_at, updated_at: record.created_at })
        .eq("client_id", params.clientId)
        .in("remote_jid", jidList)
        .in("status", ["pending", "waiting"]),
    ]);
  } catch {
    // best-effort persistence
  }

  return record;
}
