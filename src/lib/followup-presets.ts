export type WeekendGuardSetting = "sunday_only" | "sat_sun" | "none";

export type FollowupStrategyPreset =
  | "felipe_consultive"
  | "sites_closer_aula"
  | "generic_neutral"
  | "custom";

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
    "Escreva em português natural do Brasil, máximo de 2 linhas curtas de WhatsApp, tom consultivo, humano e direto. Sem asteriscos, sem emojis excessivos, sem pressão. Blacklist: NUNCA use 'simples', 'barato', 'promoção', 'descontinho', 'só um site' ou 'a partir de'. PROIBIDO dar descontos fora do cardápio oficial (único desconto oficial é -10% no Pix à vista). NUNCA ofereça ajustes grátis nem prometa áudios de 30s — a prévia é demonstrativa e fotos/textos/cores são editáveis apenas pós-aprovação. Com secretária/recepção, NUNCA peça celular pessoal do decisor. Após entrega da prévia, conduza para abrir pelo celular, ver o material e marcar a conversa rápida de 15 minutos.",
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

export const GENERIC_IDLE_FOLLOWUP_STRATEGY: IntelligentFollowupStrategyConfig = {
  ...GENERIC_NEUTRAL_FOLLOWUP_STRATEGY,
  enabled: false,
  preset: "custom",
};

function normalizeUiHhMm(raw: unknown, fallback: string): string {
  const s = typeof raw === "string" ? raw.trim() : "";
  return /^\d{2}:\d{2}$/.test(s) ? s : fallback;
}

/**
 * Normalizador client-safe para preservar 100% dos presets e regras estendidas
 * (`sites_closer_aula`, `niche_saturday_rules`, `max_attempts_cold`, etc.) na UI de `/agente`.
 */
export function normalizeUiFollowupStrategy(
  raw: unknown,
  allowSitePreset = false,
): IntelligentFollowupStrategyConfig {
  const src = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const rawPreset = typeof src.preset === "string" ? src.preset.trim() : "";
  const preset: FollowupStrategyPreset = !allowSitePreset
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
    allowSitePreset && preset === "sites_closer_aula"
      ? SITES_CLOSER_AULA_FOLLOWUP_STRATEGY
      : allowSitePreset && preset === "felipe_consultive"
        ? FELIPE_CONSULTIVE_FOLLOWUP_STRATEGY
        : GENERIC_IDLE_FOLLOWUP_STRATEGY;

  const bh = src.business_hours && typeof src.business_hours === "object"
    ? (src.business_hours as Record<string, unknown>)
    : {};
  const tpl = src.templates && typeof src.templates === "object"
    ? (src.templates as Record<string, unknown>)
    : {};
  const wg = String(src.weekend_guard || "").trim().toLowerCase();
  const weekendGuard: WeekendGuardSetting =
    wg === "sat_sun" || wg === "none" || wg === "sunday_only" ? wg : base.weekend_guard;

  const toDays = (val: unknown, fb: number[]) =>
    Array.isArray(val) && val.length > 0
      ? val.map((n) => Math.max(1, Math.min(30, Math.round(Number(n) || 1)))).slice(0, 6)
      : [...fb];
  const toStrings = (val: unknown, fb: string[]) =>
    Array.isArray(val) && val.some((s) => typeof s === "string" && s.trim())
      ? val.filter((s): s is string => typeof s === "string" && s.trim().length > 0)
      : [...fb];

  const rawSat = allowSitePreset && src.niche_saturday_rules && typeof src.niche_saturday_rules === "object"
    ? (src.niche_saturday_rules as Record<string, unknown>)
    : null;
  const nicheSaturdayRules: NicheSaturdayRules | undefined = allowSitePreset
    ? rawSat
      ? {
          mode: rawSat.mode === "smart_by_niche" ? "smart_by_niche" : "agent_default",
          saturday_morning_start: normalizeUiHhMm(rawSat.saturday_morning_start, "09:00"),
          saturday_morning_end: normalizeUiHhMm(rawSat.saturday_morning_end, "13:00"),
          ...(Array.isArray(rawSat.allow_saturday_niches)
            ? { allow_saturday_niches: rawSat.allow_saturday_niches.filter((v): v is string => typeof v === "string") }
            : {}),
          ...(Array.isArray(rawSat.block_saturday_niches)
            ? { block_saturday_niches: rawSat.block_saturday_niches.filter((v): v is string => typeof v === "string") }
            : {}),
        }
      : base.niche_saturday_rules
        ? { ...base.niche_saturday_rules }
        : undefined
    : undefined;

  const clampNum = (v: unknown, fb: number, min: number, max: number) => {
    const n = Number(v);
    return Number.isFinite(n) && v !== null && v !== "" ? Math.max(min, Math.min(max, Math.round(n))) : fb;
  };

  return {
    enabled: Boolean(src.enabled),
    preset,
    cold_delays_days: toDays(src.cold_delays_days, base.cold_delays_days),
    post_preview_delays_days: toDays(src.post_preview_delays_days, base.post_preview_delays_days),
    max_attempts: clampNum(src.max_attempts, base.max_attempts, 1, 6),
    ...(allowSitePreset && (src.max_attempts_cold !== undefined || base.max_attempts_cold !== undefined)
      ? { max_attempts_cold: clampNum(src.max_attempts_cold, base.max_attempts_cold ?? base.max_attempts, 1, 6) }
      : {}),
    ...(allowSitePreset && (src.max_attempts_post_preview !== undefined || base.max_attempts_post_preview !== undefined)
      ? {
          max_attempts_post_preview: clampNum(
            src.max_attempts_post_preview,
            base.max_attempts_post_preview ?? base.max_attempts,
            1,
            6,
          ),
        }
      : {}),
    min_interval_hours: clampNum(src.min_interval_hours, base.min_interval_hours, 4, 168),
    business_hours: {
      start: normalizeUiHhMm(bh.start, base.business_hours.start),
      end: normalizeUiHhMm(bh.end, base.business_hours.end),
      timezone: typeof bh.timezone === "string" && bh.timezone.trim() ? bh.timezone.trim() : base.business_hours.timezone,
    },
    weekend_guard: weekendGuard,
    ...(nicheSaturdayRules ? { niche_saturday_rules: nicheSaturdayRules } : {}),
    ...(allowSitePreset && (src.allow_same_day_for_secretary !== undefined || base.allow_same_day_for_secretary !== undefined)
      ? {
          allow_same_day_for_secretary:
            src.allow_same_day_for_secretary !== undefined
              ? Boolean(src.allow_same_day_for_secretary)
              : Boolean(base.allow_same_day_for_secretary),
        }
      : {}),
    ...(allowSitePreset && (src.secretary_same_day_delay_hours !== undefined || base.secretary_same_day_delay_hours !== undefined)
      ? {
          secretary_same_day_delay_hours: clampNum(
            src.secretary_same_day_delay_hours,
            base.secretary_same_day_delay_hours ?? 5,
            2,
            8,
          ),
        }
      : {}),
    ...(allowSitePreset && (src.use_initial_hook !== undefined || base.use_initial_hook !== undefined)
      ? {
          use_initial_hook:
            src.use_initial_hook !== undefined ? Boolean(src.use_initial_hook) : Boolean(base.use_initial_hook),
        }
      : {}),
    daily_cap_per_instance: clampNum(src.daily_cap_per_instance, base.daily_cap_per_instance, 1, 200),
    daily_cap_per_tenant: clampNum(src.daily_cap_per_tenant, base.daily_cap_per_tenant, 1, 1000),
    allow_after_human_handoff_post_preview:
      allowSitePreset &&
      (src.allow_after_human_handoff_post_preview !== undefined
        ? Boolean(src.allow_after_human_handoff_post_preview)
        : Boolean(base.allow_after_human_handoff_post_preview)),
    human_handoff_cooldown_hours: clampNum(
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
      cold: toStrings(tpl.cold, base.templates.cold),
      post_preview_not_opened: toStrings(tpl.post_preview_not_opened, base.templates.post_preview_not_opened),
      post_preview_opened: toStrings(tpl.post_preview_opened, base.templates.post_preview_opened),
      proposal_sent: toStrings(tpl.proposal_sent, base.templates.proposal_sent),
      scheduled_callback:
        typeof tpl.scheduled_callback === "string" && tpl.scheduled_callback.trim()
          ? tpl.scheduled_callback.trim()
          : base.templates.scheduled_callback,
    },
  };
}
