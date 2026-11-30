import { describe, expect, it, vi } from "vitest";
import {
  buildLegacyFollowUpConfigFromStrategy,
  buildScheduledCallbackRecord,
  detectCrossSellInterestSignals,
  detectExternalInstitutionalBot,
  evaluateIntelligentFollowupFull,
  evaluateIntelligentFollowupLocks,
  FELIPE_CONSULTIVE_FOLLOWUP_STRATEGY,
  getScheduledCallbackAppSettingKey,
  mergeCrossSellInterests,
  normalizeIntelligentFollowupStrategy,
  type EvaluateFollowupLocksInput,
} from "@/lib/intelligent-followup";
import {
  cleanShortCompanyName,
  isPlausibleHumanPersonName,
  NON_PERSON_NOISE_TOKENS,
  sanitizeHumanFirstName,
  sanitizeHumanPersonName,
} from "@/lib/lead-name-hygiene";
import { buildReviewPraisePhrase, leadRowToTemplateContext, renderTemplate } from "@/lib/template-vars";
import { resolveMirrorAudioPttConfig } from "@/lib/agent/tts-mirror";

// Segunda-feira 11:00 BRT (14:00 UTC) — dentro da janela 08:30–19:30 BRT
const MON_11_BRT = new Date("2026-11-30T14:00:00.000Z");
// Segunda-feira 06:00 BRT (09:00 UTC) — fora do expediente
const MON_06_BRT = new Date("2026-11-30T09:00:00.000Z");
// Domingo 11:00 BRT (14:00 UTC) — bloqueado por sunday_only
const SUN_11_BRT = new Date("2026-11-29T14:00:00.000Z");
// Sábado 11:00 BRT (14:00 UTC) — liberado em sunday_only, bloqueado em sat_sun
const SAT_11_BRT = new Date("2026-11-28T14:00:00.000Z");

function makeBaseInput(overrides: Partial<EvaluateFollowupLocksInput> = {}): EvaluateFollowupLocksInput {
  return {
    strategy: { ...FELIPE_CONSULTIVE_FOLLOWUP_STRATEGY },
    now: MON_11_BRT,
    remoteJid: "5511975066484@s.whatsapp.net",
    pushName: "Rudge Climatização",
    isRegisteredActiveLead: true,
    lead: {
      id: 2767,
      nome_negocio: "Rudge Climatização",
      ramo_negocio: "Climatização",
      status: "follow-up",
      previa_status: null,
      opt_out: false,
      business_details: null,
    },
    session: {
      bot_status: "bot_active",
      paused_by: null,
      paused_at: null,
    },
    messages: [
      {
        sender_type: "ai",
        is_from_me: true,
        content: "Oi! Tudo bem? Vi a Rudge Climatização no Google com ótimas avaliações!",
        created_at: new Date(MON_11_BRT.getTime() - 72 * 3600_000).toISOString(),
      },
    ],
    attemptsSent: 0,
    lastFollowupSentAt: null,
    hasActiveFutureAppointment: false,
    scheduledCallback: null,
    dailyInstanceCount: 2,
    dailyTenantCount: 10,
    chipHealth: { connected: true },
    ...overrides,
  };
}

describe("intelligent-followup — 12 Travas de Segurança + Multi-Agente", () => {
  it("Trava 1: bloqueia quando a última mensagem é do lead aguardando nossa resposta (stop-on-reply)", () => {
    const res = evaluateIntelligentFollowupLocks(
      makeBaseInput({
        messages: [
          {
            sender_type: "ai",
            is_from_me: true,
            content: "Oi! Posso preparar uma prévia gratuita?",
            created_at: new Date(MON_11_BRT.getTime() - 48 * 3600_000).toISOString(),
          },
          {
            sender_type: "customer",
            is_from_me: false,
            content: "Pode sim, como funciona?",
            created_at: new Date(MON_11_BRT.getTime() - 3600_000).toISOString(),
          },
        ],
      }),
    );
    expect(res.allowed).toBe(false);
    expect(res.action).toBe("cancel");
    expect(res.blockingLock?.lockNumber).toBe(1);
    expect(res.blockingLock?.code).toBe("stop_on_reply");
  });

  it("Trava 2: bloqueia opt-out, status terminal e palavras de recusa no histórico", () => {
    const optOut = evaluateIntelligentFollowupLocks(
      makeBaseInput({ lead: { id: 1, nome_negocio: "Teste", opt_out: true, status: "follow-up" } }),
    );
    expect(optOut.allowed).toBe(false);
    expect(optOut.blockingLock?.lockNumber).toBe(2);

    for (const status of ["sem_interesse", "perdido", "descartado", "fechado", "invalid_number"]) {
      const term = evaluateIntelligentFollowupLocks(
        makeBaseInput({ lead: { id: 1, nome_negocio: "Teste", opt_out: false, status } }),
      );
      expect(term.allowed, `status ${status} deve bloquear`).toBe(false);
      expect(term.blockingLock?.lockNumber).toBe(2);
    }

    const refusal = evaluateIntelligentFollowupLocks(
      makeBaseInput({
        messages: [
          {
            sender_type: "customer",
            is_from_me: false,
            content: "Não tenho interesse, obrigado.",
            created_at: new Date(MON_11_BRT.getTime() - 50 * 3600_000).toISOString(),
          },
          {
            sender_type: "ai",
            is_from_me: true,
            content: "Sem problema, obrigada pelo retorno!",
            created_at: new Date(MON_11_BRT.getTime() - 49 * 3600_000).toISOString(),
          },
        ],
      }),
    );
    expect(refusal.allowed).toBe(false);
    expect(refusal.blockingLock?.lockNumber).toBe(2);
  });

  it("Trava 3: bloqueia quando há reunião confirmada futura (exceto callback agendado explícito)", () => {
    const blocked = evaluateIntelligentFollowupLocks(
      makeBaseInput({ hasActiveFutureAppointment: true }),
    );
    expect(blocked.allowed).toBe(false);
    expect(blocked.blockingLock?.lockNumber).toBe(3);

    const callbackAllowed = evaluateIntelligentFollowupLocks(
      makeBaseInput({
        hasActiveFutureAppointment: true,
        scheduledCallback: {
          scheduled_at: new Date(MON_11_BRT.getTime() - 60_000).toISOString(),
          reason: "Confirmar documento antes da reunião",
          created_at: new Date(MON_11_BRT.getTime() - 48 * 3600_000).toISOString(),
          remote_jid: "5511975066484@s.whatsapp.net",
          client_id: "c1",
        },
      }),
    );
    expect(callbackAllowed.allowed).toBe(true);
    expect(callbackAllowed.stage).toBe("scheduled_callback");
  });

  it("Trava 4: bloqueia handoff humano recente (<24h) e respeita flag opcional pós-prévia", () => {
    const paused = evaluateIntelligentFollowupLocks(
      makeBaseInput({
        session: {
          bot_status: "paused_manual",
          paused_by: "human",
          paused_at: new Date(MON_11_BRT.getTime() - 2 * 3600_000).toISOString(),
        },
      }),
    );
    expect(paused.allowed).toBe(false);
    expect(paused.blockingLock?.lockNumber).toBe(4);

    // Com flag allow_after_human_handoff_post_preview=true + estágio pós-prévia sem msg humana recente
    const allowedPostPreview = evaluateIntelligentFollowupLocks(
      makeBaseInput({
        strategy: {
          ...FELIPE_CONSULTIVE_FOLLOWUP_STRATEGY,
          allow_after_human_handoff_post_preview: true,
        },
        lead: {
          id: 10,
          nome_negocio: "Clínica Exemplo",
          status: "previa_enviada",
          previa_link_enviado_em: new Date(MON_11_BRT.getTime() - 30 * 3600_000).toISOString(),
          link_previa: "https://exemplo.vercel.app",
          opt_out: false,
        },
        session: {
          bot_status: "paused_manual",
          paused_by: "human",
          paused_at: new Date(MON_11_BRT.getTime() - 5 * 3600_000).toISOString(),
        },
      }),
    );
    expect(allowedPostPreview.allowed).toBe(true);
    expect(allowedPostPreview.stage).toBe("preview_sent_not_opened");
  });

  it("Trava 5 + Anti-Bot Externo: bloqueia Bradesco BIA, bancos/operadoras e conta verificada fora do CRM sem falso positivo em Bia Torres", () => {
    const bradesco = detectExternalInstitutionalBot({
      pushName: "Bradesco",
      messageText: "Olá! Sou a BIA, inteligência artificial do Bradesco. Como posso ajudar?",
    });
    expect(bradesco.isBot).toBe(true);

    const claro = detectExternalInstitutionalBot({
      pushName: "Claro Empresas",
      messageText: "Digite 1 para segunda via de fatura.",
    });
    expect(claro.isBot).toBe(true);

    const verifiedUnregistered = detectExternalInstitutionalBot({
      pushName: "Empresa Verificada Qualquer",
      verifiedName: "Empresa Verificada",
      isVerifiedBusiness: true,
      isRegisteredActiveLead: false,
      messageText: "Olá!",
    });
    expect(verifiedUnregistered.isBot).toBe(true);

    // Lead real chamado Bia Torres NÃO deve ser bloqueado como BIA do Bradesco
    const biaTorres = detectExternalInstitutionalBot({
      pushName: "Bia Torres Corporal Bronze",
      isVerifiedBusiness: false,
      isRegisteredActiveLead: true,
      messageText: "Oi, pode me mandar mais informações?",
    });
    expect(biaTorres.isBot).toBe(false);

    // Na avaliação das 12 travas
    const lockRes = evaluateIntelligentFollowupLocks(
      makeBaseInput({
        pushName: "Bradesco",
        messages: [
          {
            sender_type: "customer",
            is_from_me: false,
            content: "Sou a BIA, inteligência artificial do Bradesco.",
            created_at: new Date(MON_11_BRT.getTime() - 50 * 3600_000).toISOString(),
          },
          {
            sender_type: "ai",
            is_from_me: true,
            content: "Oi!",
            created_at: new Date(MON_11_BRT.getTime() - 48 * 3600_000).toISOString(),
          },
        ],
      }),
    );
    expect(lockRes.allowed).toBe(false);
    expect(lockRes.blockingLock?.lockNumber).toBe(5);
  });

  it("Trava 6: bloqueia ao atingir max_attempts e reagenda se min_interval_hours não passou", () => {
    const maxed = evaluateIntelligentFollowupLocks(makeBaseInput({ attemptsSent: 3 }));
    expect(maxed.allowed).toBe(false);
    expect(maxed.action).toBe("cancel");
    expect(maxed.blockingLock?.lockNumber).toBe(6);

    const tooSoon = evaluateIntelligentFollowupLocks(
      makeBaseInput({
        attemptsSent: 1,
        lastFollowupSentAt: new Date(MON_11_BRT.getTime() - 6 * 3600_000).toISOString(),
      }),
    );
    expect(tooSoon.allowed).toBe(false);
    expect(tooSoon.action).toBe("reschedule");
    expect(tooSoon.blockingLock?.lockNumber).toBe(6);
    expect(tooSoon.rescheduleAtIso).toBeTruthy();
  });

  it("Trava 7: respeita janela comercial (08:30–19:30 BRT) e guarda sunday_only", () => {
    const early = evaluateIntelligentFollowupLocks(makeBaseInput({ now: MON_06_BRT }));
    expect(early.allowed).toBe(false);
    expect(early.action).toBe("reschedule");
    expect(early.blockingLock?.lockNumber).toBe(7);

    const sunday = evaluateIntelligentFollowupLocks(makeBaseInput({ now: SUN_11_BRT }));
    expect(sunday.allowed).toBe(false);
    expect(sunday.action).toBe("reschedule");
    expect(sunday.blockingLock?.code).toBe("weekend_guard_blocked");

    const saturday = evaluateIntelligentFollowupLocks(makeBaseInput({ now: SAT_11_BRT }));
    expect(saturday.allowed).toBe(true);
  });

  it("Trava 8: adia quando teto diário por chip ou tenant é atingido", () => {
    const instCap = evaluateIntelligentFollowupLocks(makeBaseInput({ dailyInstanceCount: 25 }));
    expect(instCap.allowed).toBe(false);
    expect(instCap.action).toBe("defer");
    expect(instCap.blockingLock?.lockNumber).toBe(8);

    const tenantCap = evaluateIntelligentFollowupLocks(makeBaseInput({ dailyTenantCount: 80 }));
    expect(tenantCap.allowed).toBe(false);
    expect(tenantCap.action).toBe("defer");
    expect(tenantCap.blockingLock?.lockNumber).toBe(8);
  });

  it("Trava 9: adia quando chip está desconectado, em quarentena, rehab ou external shield", () => {
    const offline = evaluateIntelligentFollowupLocks(
      makeBaseInput({ chipHealth: { connected: false, reason: "Instância fechada" } }),
    );
    expect(offline.allowed).toBe(false);
    expect(offline.action).toBe("defer");
    expect(offline.blockingLock?.lockNumber).toBe(9);

    const shielded = evaluateIntelligentFollowupLocks(
      makeBaseInput({ chipHealth: { connected: true, externalShieldBlocked: true } }),
    );
    expect(shielded.allowed).toBe(false);
    expect(shielded.blockingLock?.lockNumber).toBe(9);
  });

  it("Trava 10: callback agendado bloqueia antes da data exata e libera com contexto no dia", () => {
    const futureCb = buildScheduledCallbackRecord({
      clientId: "c1",
      remoteJid: "5511975066484@s.whatsapp.net",
      daysFromNow: 7,
      reason: "Cliente viaja e volta semana que vem",
      now: MON_11_BRT,
    });
    expect(getScheduledCallbackAppSettingKey("c1", 2767)).toBe("scheduled_callback:c1:2767");

    const beforeDate = evaluateIntelligentFollowupLocks(
      makeBaseInput({ scheduledCallback: futureCb }),
    );
    expect(beforeDate.allowed).toBe(false);
    expect(beforeDate.action).toBe("reschedule");
    expect(beforeDate.blockingLock?.lockNumber).toBe(10);
    expect(beforeDate.rescheduleAtIso).toBe(futureCb.scheduled_at);

    const dueCb = {
      ...futureCb,
      scheduled_at: new Date(MON_11_BRT.getTime() - 10 * 60_000).toISOString(),
    };
    const onDate = evaluateIntelligentFollowupLocks(makeBaseInput({ scheduledCallback: dueCb }));
    expect(onDate.allowed).toBe(true);
    expect(onDate.stage).toBe("scheduled_callback");
    expect(onDate.callbackContext?.reason).toContain("viaja");
  });

  it("Trava 11: NUNCA cobra quando NÓS devemos a entrega da prévia (previa_solicitada / previa_aceita)", () => {
    for (const status of ["previa_solicitada", "previa_aceita"]) {
      const res = evaluateIntelligentFollowupLocks(
        makeBaseInput({
          lead: {
            id: 2678,
            nome_negocio: "Clínica Brasil Sorriso - Itanhaém",
            status,
            previa_status: "PREVIA_SOLICITADA",
            previa_link_enviado_em: null,
            opt_out: false,
          },
        }),
      );
      expect(res.allowed).toBe(false);
      expect(res.action).toBe("block");
      expect(res.blockingLock?.lockNumber).toBe(11);
      expect(res.blockingLock?.code).toBe("waiting_our_preview_delivery");
    }
  });

  it("Trava 12: Veto da IA (should_send: false) NUNCA envia fallback; erro técnico usa fallback com travas 1–11 verdes", async () => {
    const vetoRunner = vi.fn(async () => ({
      stage: "do_not_send" as const,
      should_send: false,
      veto_reason: "Lead demonstrou desinteresse implícito e conversa já foi encerrada.",
      message: null,
    }));

    const vetoed = await evaluateIntelligentFollowupFull({
      ...makeBaseInput(),
      clientId: "tenant-1",
      agentName: "Sarah SDR",
      agentMainPrompt: "Prompt da Sarah",
      aiRunner: vetoRunner,
    });
    expect(vetoRunner).toHaveBeenCalledOnce();
    expect(vetoed.allowed).toBe(false);
    expect(vetoed.action).toBe("vetoed");
    expect(vetoed.message).toBeNull();
    expect(vetoed.usedFallbackTemplate).toBe(false);
    expect(vetoed.blockingLock?.lockNumber).toBe(12);

    // Erro técnico (runner retorna null) com travas 1–11 verdes -> usa fallback seguro
    const techFailRunner = vi.fn(async () => null);
    const fallbackRes = await evaluateIntelligentFollowupFull({
      ...makeBaseInput(),
      clientId: "tenant-1",
      agentName: "Sarah SDR",
      agentMainPrompt: "Prompt da Sarah",
      aiRunner: techFailRunner,
    });
    expect(fallbackRes.allowed).toBe(true);
    expect(fallbackRes.action).toBe("send");
    expect(fallbackRes.usedFallbackTemplate).toBe(true);
    expect(fallbackRes.message).toContain("Rudge Climatização");
  });

  it("Isolamento Multi-Agente: dois agentes diferentes aplicam estratégias distintas sem hardcode na Sarah", async () => {
    const agentAConfig = normalizeIntelligentFollowupStrategy({
      ...FELIPE_CONSULTIVE_FOLLOWUP_STRATEGY,
      weekend_guard: "sunday_only",
      max_attempts: 3,
      ai_contextual_enabled: false,
      templates: {
        ...FELIPE_CONSULTIVE_FOLLOWUP_STRATEGY.templates,
        cold: ["Agente A (Consultivo): oi {{empresa_curta}}!"],
      },
    });
    const agentBConfig = normalizeIntelligentFollowupStrategy({
      enabled: true,
      preset: "custom",
      cold_delays_days: [2, 5],
      post_preview_delays_days: [1, 2],
      max_attempts: 2,
      min_interval_hours: 24,
      business_hours: { start: "09:00", end: "17:00", timezone: "America/Sao_Paulo" },
      weekend_guard: "sat_sun",
      daily_cap_per_instance: 10,
      daily_cap_per_tenant: 30,
      ai_contextual_enabled: false,
      templates: {
        cold: ["Agente B (B2B Jurídico): contato formal para {{empresa_curta}}."],
      },
    });

    // Sábado 11h BRT: Agente A (sunday_only) envia; Agente B (sat_sun) reagenda
    const resA = await evaluateIntelligentFollowupFull({
      ...makeBaseInput({ now: SAT_11_BRT, strategy: agentAConfig }),
      clientId: "tenant-1",
      agentName: "Agente A",
    });
    const resB = await evaluateIntelligentFollowupFull({
      ...makeBaseInput({ now: SAT_11_BRT, strategy: agentBConfig }),
      clientId: "tenant-1",
      agentName: "Agente B",
    });

    expect(resA.allowed).toBe(true);
    expect(resA.message).toContain("Agente A (Consultivo)");
    expect(resB.allowed).toBe(false);
    expect(resB.action).toBe("reschedule");
    expect(resB.blockingLock?.code).toBe("weekend_guard_blocked");

    // Compatibilidade com RPC legado options.follow_up
    const legacy = buildLegacyFollowUpConfigFromStrategy(agentAConfig);
    expect(legacy.enabled).toBe(true);
    expect(legacy.follow_up_1h_delay_minutes).toBe(4320);
  });
});

describe("Cross-Sell, Higiene de Nomes, {{elogio_reviews}} e Áudio Somente Transcrição", () => {
  it("detecta sinais claros de cross-sell sem sobrescrever interesses anteriores", () => {
    const signals = detectCrossSellInterestSignals(
      "Além do site, vocês também fazem tráfego pago no Google Ads e cuidam do nosso Google Meu Negócio?",
    );
    expect(signals).toEqual(["trafego_pago", "gmn"]);

    const merged = mergeCrossSellInterests(["social_media"], signals);
    expect(merged).toEqual(["social_media", "trafego_pago", "gmn"]);

    const maint = detectCrossSellInterestSignals("Vocês têm plano de manutenção mensal do site e social media?");
    expect(maint).toContain("manutencao_mensal");
    expect(maint).toContain("social_media");
  });

  it("higiene cirúrgica bloqueia Praia, Proteses, Clinic, Dental, OdontoCompany, Implante e limpa SEO do Maps", () => {
    for (const token of ["clinic", "dental", "odontocompany", "implante", "protese", "proteses", "ribeirao", "praia"]) {
      expect(NON_PERSON_NOISE_TOKENS.has(token), `token "${token}" deve estar na blacklist`).toBe(true);
    }

    for (const badName of ["o Praia", "Praia", "Proteses", "Dental Clinic", "OdontoCompany", "Implante Ribeirao"]) {
      expect(sanitizeHumanFirstName(badName)).toBe("");
      expect(sanitizeHumanPersonName(badName)).toBe("");
      expect(isPlausibleHumanPersonName(badName)).toBe(false);
    }

    expect(
      cleanShortCompanyName("Instalador de ar condicionado Diego luz em Guarulhos", "Guarulhos"),
    ).toBe("Diego Luz");
    expect(
      cleanShortCompanyName("OdontoCompany Rio Grande da Serra - Implantes e Proteses Dentarias"),
    ).toBe("OdontoCompany");
    expect(cleanShortCompanyName("Clínica Brasil Sorriso - Itanhaém")).toBe("Clínica Brasil Sorriso");
    expect(cleanShortCompanyName("Clínica Sorriso, Implantes em Praia Grande", "Praia Grande")).toBe(
      "Clínica Sorriso",
    );
  });

  it("expõe {{elogio_reviews}} com frase natural curta e fallback vazio seguro", () => {
    const fromTopics = buildReviewPraisePhrase({
      review_topics: { atendimento: 18, pontualidade: 9 },
    });
    expect(fromTopics).toContain("atendimento");
    expect(fromTopics).toContain("pontualidade");

    const fromFeatured = buildReviewPraisePhrase({
      featured_reviews: ["Excelente atendimento e muita agilidade na instalação!"],
    });
    expect(fromFeatured).toContain("atendimento");

    const negativeOnly = buildReviewPraisePhrase({
      featured_reviews: ["Péssimo serviço, muita demora e não recomendo."],
      resumo_avaliacoes: "Reclamações: atraso constante.",
    });
    expect(negativeOnly).toBe("");

    const rendered = renderTemplate(
      "Oi {{empresa_curta}}, {{elogio_reviews}}",
      leadRowToTemplateContext({
        nome_negocio: "Rudge Climatização",
        review_topics: ["atendimento", "profissionalismo"],
      }),
    );
    expect(rendered).toContain("Rudge Climatização");
    expect(rendered).toContain("atendimento");
  });

  it("confirma mirror_audio_ptt: false como padrão estrito (áudio somente transcrição)", async () => {
    const defaultCfg = await resolveMirrorAudioPttConfig("", {});
    expect(defaultCfg.enabled).toBe(false);

    const sarahCfg = await resolveMirrorAudioPttConfig("", { mirror_audio_ptt: false });
    expect(sarahCfg.enabled).toBe(false);

    const optInCfg = await resolveMirrorAudioPttConfig("", { mirror_audio_ptt: true });
    expect(optInCfg.enabled).toBe(true);
  });
});
