// @vitest-environment node
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

const settingsStore = new Map<string, string>();
const leadsStore = new Map<string, Record<string, unknown>>();

function createMockBuilder(table: string) {
  const filters: Array<{ op: "eq" | "in"; col: string; val: unknown }> = [];
  let updatePayload: Record<string, unknown> | null = null;
  let upsertPayload: Record<string, unknown> | null = null;

  const exec = (): { data: unknown; error: null } => {
    if (table === "app_settings") {
      if (upsertPayload && upsertPayload.key) {
        settingsStore.set(String(upsertPayload.key), String(upsertPayload.value ?? ""));
        return { data: upsertPayload, error: null };
      }
      const eqKey = filters.find((f) => f.op === "eq" && f.col === "key");
      if (eqKey) {
        const val = settingsStore.get(String(eqKey.val));
        return { data: val !== undefined ? { key: String(eqKey.val), value: val } : null, error: null };
      }
      return { data: null, error: null };
    }

    if (table === "leads_extraidos") {
      const rows = Array.from(leadsStore.values()).filter((row) =>
        filters.every((f) => {
          if (f.op === "eq") return String(row[f.col] ?? "") === String(f.val ?? "");
          if (f.op === "in" && Array.isArray(f.val)) {
            return f.val.map(String).includes(String(row[f.col] ?? ""));
          }
          return true;
        }),
      );
      if (updatePayload) {
        for (const row of rows) {
          Object.assign(row, updatePayload);
        }
        return { data: rows[0] ?? null, error: null };
      }
      return { data: rows[0] ?? null, error: null };
    }

    return { data: null, error: null };
  };

  const builder: Record<string, unknown> = {
    select: () => builder,
    eq: (col: string, val: unknown) => {
      filters.push({ op: "eq", col, val });
      return builder;
    },
    in: (col: string, val: unknown) => {
      filters.push({ op: "in", col, val });
      return builder;
    },
    limit: () => builder,
    update: (payload: Record<string, unknown>) => {
      updatePayload = payload;
      return builder;
    },
    upsert: (payload: Record<string, unknown>) => {
      upsertPayload = payload;
      return Promise.resolve(exec());
    },
    maybeSingle: () => Promise.resolve(exec()),
    then: (resolveFn: (v: unknown) => unknown) => Promise.resolve(exec()).then(resolveFn),
  };

  return builder;
}

vi.mock("@/lib/supabase_admin", () => ({
  supabaseAdmin: {
    from: (table: string) => createMockBuilder(table),
  },
}));

vi.mock("@/lib/saas-limits", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/saas-limits")>();
  return {
    ...actual,
    isClientAdminCached: vi.fn().mockResolvedValue(true),
  };
});

import {
  buildAgentPromptBundle,
  CLOSER_PLAYBOOK_BLOCK,
} from "@/lib/agent/prompt-builder";
import {
  buildCloserFunctionDeclarations,
  executeConsultarCardapioProposta,
  executeGerarPropostaContrato,
  executeRegistrarIndicacao,
  shouldTriggerPartnerObjectionPtt,
} from "@/lib/agent/closer-tools";
import { SARAH_AUTONOMOUS_CLOSER_PROMPT } from "@/lib/mentor-presets";
import { SITES_CLOSER_AULA_FOLLOWUP_STRATEGY } from "@/lib/followup-presets";
import { buildSdrLeadDossierBlock } from "@/lib/agent/sdr-enrichment-dossier";
import { sanitizeHallucinatedImages } from "@/lib/agent/image-whitelist";
import { proposalTemplateKey } from "@/lib/proposals-shared";
import {
  DEFAULT_PREVIEW_SAMPLE,
  applySandboxScenarioPreset,
} from "@/app/agente/_components/lead-selector";

function basePromptParams() {
  return {
    agentConfig: {
      name: "Assistente",
      role: "Atendimento",
      personality: "Consultiva",
      tone: "Natural",
    },
    processedMainPrompt: "Instrução base da empresa.",
    knowledgeTopics: [{ title: "Planos" }],
    manuallyInsertedKbTitles: new Set<string>(),
    hasCatalogOrPhotoKb: false,
    calendarEnabled: false,
    calendarDuration: 15,
    calendarOptionalFields: {},
    leadContextBlock: "Empresa: Teste",
    promptVariablesLines: [],
    funilInstrucao: "",
    capturedVariablesPrompt: "",
  };
}

describe("Wave 4 — <closer_playbook> Estático, Tools Constantes & Áudio PTT Único Sócio", () => {
  beforeEach(() => {
    settingsStore.clear();
    leadsStore.clear();
    process.env.NEXT_PUBLIC_APP_URL = "https://painel.exemplo.com";
  });

  it("Academia (isSiteSeller: false) recebe 0 bytes de <closer_playbook> e ZERO closer tools", () => {
    const baseline = buildAgentPromptBundle({
      ...basePromptParams(),
      isSiteSeller: false,
      autonomousCloserMode: null,
    });
    const academiaWithFlagOff = buildAgentPromptBundle({
      ...basePromptParams(),
      isSiteSeller: false,
      autonomousCloserMode: "sites_method",
    });
    const sitesWithGenericMode = buildAgentPromptBundle({
      ...basePromptParams(),
      isSiteSeller: true,
      autonomousCloserMode: "proposal_generic",
    });

    expect(baseline.promptMaster).not.toContain("<closer_playbook>");
    expect(academiaWithFlagOff.promptMaster).not.toContain("<closer_playbook>");
    expect(sitesWithGenericMode.promptMaster).not.toContain("<closer_playbook>");
    expect(Buffer.byteLength(academiaWithFlagOff.promptMaster, "utf8")).toBe(
      Buffer.byteLength(baseline.promptMaster, "utf8"),
    );

    expect(
      buildCloserFunctionDeclarations({
        isSiteSeller: false,
        autonomousCloserMode: "sites_method",
        allowDirectContractInChat: true,
      }),
    ).toEqual([]);

    expect(
      buildCloserFunctionDeclarations({
        isSiteSeller: true,
        autonomousCloserMode: "off",
        allowDirectContractInChat: true,
      }),
    ).toEqual([]);
  });

  it("Sarah (sites_method) injeta <closer_playbook> estático com 6+1 objeções, Portfólio NUNCA Fake, 7 dias úteis e zero 'a partir de'", () => {
    const sarahLeadA = buildAgentPromptBundle({
      ...basePromptParams(),
      isSiteSeller: true,
      autonomousCloserMode: "sites_method",
      leadContextBlock: "Empresa: Clínica Alfa",
    });
    const sarahLeadB = buildAgentPromptBundle({
      ...basePromptParams(),
      isSiteSeller: true,
      autonomousCloserMode: "sites_method",
      leadContextBlock: "Empresa: Odontologia Beta",
    });

    // Prefixo cacheável idêntico entre leads distintos
    expect(sarahLeadA.promptMaster).toBe(sarahLeadB.promptMaster);
    expect(sarahLeadA.promptMaster).toContain("<closer_playbook>");
    expect(sarahLeadA.promptMaster).toContain("</closer_playbook>");

    const pb = sarahLeadA.promptMaster;
    expect(pb).toContain("Vitrine vs Balcão");
    expect(pb).toContain("4 Pilares de Valor");
    expect(pb).toContain("3 Caminhos com valor cheio consolidado");
    expect(pb).toContain("consultar_cardapio_proposta");
    expect(pb).toContain('PROIBIDO dizer "a partir de R$ X"');
    expect(pb).toContain("7 dias úteis");
    expect(pb).toContain("-10%");
    expect(pb).toContain("2x–3x sem juros");
    expect(pb).toContain("12x");

    // 6 objeções + Bônus #7
    expect(pb).toContain("Achei caro");
    expect(pb).toContain("Vou pensar");
    expect(pb).toContain("marido/esposa/sócio");
    expect(pb).toContain("Já tenho alguém / já tenho site");
    expect(pb).toContain("Agora não");
    expect(pb).toContain("agendar_retorno");
    expect(pb).toContain("Trava Anti-Benfeitoria");
    expect(pb).toContain("Bônus #7");
    expect(pb).toContain("Registro.br");
    expect(pb).toContain("zero mensalidade obrigatória");

    // Portfólio nunca fake & Handoff único
    expect(pb).toContain("PORTFÓLIO NUNCA FAKE");
    expect(pb).toContain("agendar_reuniao_fechamento");
    expect(pb).toContain("15 min");

    // Tools constantes da Sarah (sem gerar_proposta_contrato por padrão)
    const defaultTools = buildCloserFunctionDeclarations({
      isSiteSeller: true,
      autonomousCloserMode: "sites_method",
      allowDirectContractInChat: false,
    });
    expect(defaultTools.map((t) => t.name)).toEqual([
      "consultar_cardapio_proposta",
      "registrar_indicacao",
    ]);

    const withContractTools = buildCloserFunctionDeclarations({
      isSiteSeller: true,
      autonomousCloserMode: "sites_method",
      allowDirectContractInChat: true,
    });
    expect(withContractTools.map((t) => t.name)).toEqual([
      "consultar_cardapio_proposta",
      "registrar_indicacao",
      "gerar_proposta_contrato",
    ]);
  });

  it("consultar_cardapio_proposta lê template real do tenant, retorna 3 Caminhos sem 'a partir de' e injeta visualMenuImageUrl em validImageUrls", async () => {
    const clientId = "tenant-sarah-1";
    settingsStore.set(
      proposalTemplateKey(clientId),
      JSON.stringify({
        studioName: "Studio Digital Real",
        siteBasePrice: 1800,
        pixDiscountPercent: 10,
        interestFreeInstallments: 3,
        maxInstallments: 12,
        contractDeliveryBusinessDays: 7,
        visualMenuImageUrl: "/api/proposals/menu-image?clientId=tenant-sarah-1&v=2&sig=abc123",
        tiers: [
          {
            id: "essencial",
            name: "Essencial",
            fullPriceBrl: 1800,
            summary: "Site rápido focado em WhatsApp a partir de valores fixos",
            highlights: ["Domínio no seu CPF/CNPJ", "Entrega em 7 dias úteis"],
          },
          {
            id: "profissional",
            name: "Profissional",
            badge: "RECOMENDADO",
            isRecommended: true,
            fullPriceBrl: 2450,
            summary: "Site + Google Meu Negócio otimizado",
            highlights: ["SEO local completo", "Botões de conversão WhatsApp"],
          },
          {
            id: "completo",
            name: "Completo",
            fullPriceBrl: 3600,
            summary: "Site + GMN + Tráfego inicial",
            highlights: ["Aceleração Google Ads", "Painel completo"],
          },
        ],
      }),
    );

    const validImageUrls = new Set<string>();
    const res = await executeConsultarCardapioProposta({
      clientId,
      onValidImageUrl: (url) => validImageUrls.add(url),
    });

    expect(res.success).toBe(true);
    expect(res.configured).toBe(true);
    expect(res.delivery_business_days).toBe(7);
    expect(res.pix_discount_percent).toBe(10);
    expect(res.pricing_mode).toBe("consolidated_full_price_only");

    const tiers = res.tiers as Array<{
      id: string;
      fullPriceBrl: number;
      isRecommended: boolean;
      summary: string;
    }>;
    expect(tiers).toHaveLength(3);
    expect(tiers[0].fullPriceBrl).toBe(1800);
    expect(tiers[1].fullPriceBrl).toBe(2450);
    expect(tiers[1].isRecommended).toBe(true);
    expect(tiers[2].fullPriceBrl).toBe(3600);
    // Garante que nenhuma string "a partir de" vaza nos tiers
    expect(JSON.stringify(tiers).toLowerCase()).not.toContain("a partir de");

    const expectedUrl = "https://painel.exemplo.com/api/proposals/menu-image?clientId=tenant-sarah-1&v=2&sig=abc123";
    expect(res.visual_menu_image_url).toBe(expectedUrl);
    expect(validImageUrls.has(expectedUrl)).toBe(true);

    // Garante que sanitizeHallucinatedImages preserva a tag do Cardápio e remove URL inventada
    const sanitized = sanitizeHallucinatedImages(
      `Aqui estão as opções:\n[IMAGEM: ${expectedUrl}]\n[IMAGEM: https://evil.example.com/fake.png]`,
      validImageUrls,
    );
    expect(sanitized).toContain(`[IMAGEM: ${expectedUrl}]`);
    expect(sanitized).not.toContain("evil.example.com");

    // Garante que closer-tools.ts não contém hardcoded 1200
    const closerToolsSrc = readFileSync(resolve("src/lib/agent/closer-tools.ts"), "utf8");
    expect(closerToolsSrc).not.toMatch(/\b1200\b/);
  });

  it("registrar_indicacao persiste crédito/desconto acumulável e bloqueia recompensa em dinheiro/cashback", async () => {
    const clientId = "tenant-sarah-2";
    leadsStore.set("lead-1", {
      id: 77,
      client_id: clientId,
      remoteJid: "5511999990001@s.whatsapp.net",
      business_details: { site_health: "ok" },
    });

    const blockedCash = await executeRegistrarIndicacao({
      clientId,
      remoteJid: "5511999990001@s.whatsapp.net",
      leadId: 77,
      callArgs: {
        nome_indicado: "Clínica Parceira",
        tipo_recompensa: "dinheiro",
      },
    });
    expect(blockedCash.success).toBe(false);
    expect(blockedCash.blocked).toBe(true);

    const blockedCashback = await executeRegistrarIndicacao({
      clientId,
      remoteJid: "5511999990001@s.whatsapp.net",
      leadId: 77,
      callArgs: {
        nome_indicado: "Clínica Parceira",
        observacoes: "cliente pediu cashback em pix",
      },
    });
    expect(blockedCashback.success).toBe(false);
    expect(blockedCashback.blocked).toBe(true);

    const okRes = await executeRegistrarIndicacao({
      clientId,
      remoteJid: "5511999990001@s.whatsapp.net",
      leadId: 77,
      existingBusinessDetails: { site_health: "ok" },
      callArgs: {
        nome_indicado: "Dra. Juliana",
        empresa_indicada: "Odonto Vida",
        contato_indicado: "11988887777",
        tipo_recompensa: "credito_acumulavel",
      },
    });
    expect(okRes.success).toBe(true);
    expect(okRes.reward_model).toBe("credito_desconto_acumulavel");

    const updatedLead = leadsStore.get("lead-1");
    const bd = updatedLead?.business_details as Record<string, unknown>;
    expect(bd.site_health).toBe("ok");
    expect((bd.referral as Record<string, unknown>).rewardModel).toBe("credito_desconto_acumulavel");
    expect((bd.referral as Record<string, unknown>).cashPayoutAllowed).toBe(false);
    expect(Array.isArray(bd.referral_registrations)).toBe(true);
    expect((bd.referral_registrations as Array<Record<string, unknown>>)).toHaveLength(1);
  });

  it("gerar_proposta_contrato bloqueia execução quando closer_allow_direct_contract_in_chat !== true", async () => {
    const blocked = await executeGerarPropostaContrato({
      allowDirectContractInChat: false,
      clientId: "tenant-sarah-2",
      remoteJid: "5511999990001@s.whatsapp.net",
      leadRow: null,
      contactRow: null,
      callArgs: {},
    });
    expect(blocked.success).toBe(false);
    expect(blocked.blocked).toBe(true);
  });

  it("trava PTT único para objeção de sócio/cônjuge: máximo 1x por sessão, bloqueado no Instagram e preserva explicitMirrorAudioPtt", () => {
    // Dispara 1x no WhatsApp quando habilitado e sem envio prévio
    const firstTrigger = shouldTriggerPartnerObjectionPtt({
      isSiteSeller: true,
      autonomousCloserMode: "sites_method",
      partnerObjectionPttEnabled: true,
      isInstagramChannel: false,
      isTestMode: false,
      answerHasAnyImages: false,
      businessDetails: {},
      sessionVariables: {},
      customerText: "Vou precisar conversar com minha esposa antes de fechar.",
      assistantText:
        "Perfeito! Decisão com sua esposa é super importante. Gravei um resumo rápido de como o site gera clientes no WhatsApp sem mensalidade para você mostrar para ela.",
    });
    expect(firstTrigger.shouldTrigger).toBe(true);

    // Bloqueia na 2ª vez dentro da mesma sessão (business_details OU sessionVariables)
    const secondViaBusinessDetails = shouldTriggerPartnerObjectionPtt({
      isSiteSeller: true,
      autonomousCloserMode: "sites_method",
      partnerObjectionPttEnabled: true,
      isInstagramChannel: false,
      isTestMode: false,
      answerHasAnyImages: false,
      businessDetails: { partner_ptt_sent_at: "2026-12-03T05:00:00Z" },
      sessionVariables: {},
      customerText: "Meu sócio pediu mais detalhes.",
      assistantText: "Claro, vou resumir aqui para o seu sócio.",
    });
    expect(secondViaBusinessDetails.shouldTrigger).toBe(false);
    expect(secondViaBusinessDetails.reason).toBe("already_sent_in_session");

    const secondViaSessionVars = shouldTriggerPartnerObjectionPtt({
      isSiteSeller: true,
      autonomousCloserMode: "sites_method",
      partnerObjectionPttEnabled: true,
      isInstagramChannel: false,
      isTestMode: false,
      answerHasAnyImages: false,
      businessDetails: {},
      sessionVariables: { partner_ptt_sent_at: "2026-12-03T05:00:00Z" },
      customerText: "Meu sócio pediu mais detalhes.",
      assistantText: "Claro, vou resumir aqui para o seu sócio.",
    });
    expect(secondViaSessionVars.shouldTrigger).toBe(false);
    expect(secondViaSessionVars.reason).toBe("already_sent_in_session");

    // Bloqueia no Instagram
    const blockedIg = shouldTriggerPartnerObjectionPtt({
      isSiteSeller: true,
      autonomousCloserMode: "sites_method",
      partnerObjectionPttEnabled: true,
      isInstagramChannel: true,
      isTestMode: false,
      answerHasAnyImages: false,
      businessDetails: {},
      sessionVariables: {},
      customerText: "Preciso falar com meu sócio.",
      assistantText: "Sem problemas! Segue um resumo para o seu sócio.",
    });
    expect(blockedIg.shouldTrigger).toBe(false);
    expect(blockedIg.reason).toBe("instagram_channel_blocked");

    // Bloqueia para Academia / fora do sites_method
    const blockedAcademia = shouldTriggerPartnerObjectionPtt({
      isSiteSeller: false,
      autonomousCloserMode: null,
      partnerObjectionPttEnabled: true,
      isInstagramChannel: false,
      isTestMode: false,
      answerHasAnyImages: false,
      businessDetails: {},
      sessionVariables: {},
      customerText: "Preciso falar com meu marido.",
      assistantText: "Perfeito, pode conversar com seu marido.",
    });
    expect(blockedAcademia.shouldTrigger).toBe(false);

    // Verifica estaticamente preservação da linha explicitMirrorAudioPtt e unificação em process/route.ts -> calendar-tools.ts
    const routeSrc = readFileSync(resolve("src/app/api/agent/process/route.ts"), "utf8");
    const calendarSrc = readFileSync(resolve("src/lib/agent/calendar-tools.ts"), "utf8");
    expect(routeSrc).toContain(
      "const explicitMirrorAudioPtt = agentConfig?.options?.mirror_audio_ptt === true && !isInstagramChannel;",
    );
    expect(routeSrc).toContain("scheduleClosingMeetingWithBriefing");
    expect(calendarSrc).toContain("meeting_briefing");
  });

  it("itens 2–7 e trava anti-50/50: valida blacklist, defesa anti-leilão, Gov.br em 3 passos, prévia mobile editável pós-aprovação, recepção/sócio, esteira e indicação sem dinheiro", async () => {
    const bundle = buildAgentPromptBundle({
      ...basePromptParams(),
      sdrDossierEnabled: true,
      sitePreviewEnabled: true,
      isSiteSeller: true,
      autonomousCloserMode: "sites_method",
    });

    // Item 2: Blacklist explícita e zero 'simples/improvisada' ou 'pergunta simples'
    for (const word of ["simples", "barato", "promoção", "descontinho", "só um site", "a partir de"]) {
      expect(SARAH_AUTONOMOUS_CLOSER_PROMPT.toLowerCase()).toContain(word);
      expect(CLOSER_PLAYBOOK_BLOCK.toLowerCase()).toContain(word);
    }
    expect(SARAH_AUTONOMOUS_CLOSER_PROMPT.toLowerCase()).not.toContain("pergunta simples");
    expect(bundle.promptMaster.toLowerCase()).not.toContain("simples/improvisada");
    expect(bundle.promptMaster).toContain("reconheça primeiro um ponto forte real");

    // Item 3 & 4: Defesa anti-leilão + processo claro em 3 passos + Gov.br em 2 min
    expect(CLOSER_PLAYBOOK_BLOCK).toContain("Trava Anti-Leilão");
    expect(CLOSER_PLAYBOOK_BLOCK).toContain("Gov.br");
    expect(CLOSER_PLAYBOOK_BLOCK).toContain("2 min");
    expect(SARAH_AUTONOMOUS_CLOSER_PROMPT).toContain("Gov.br");
    expect(SARAH_AUTONOMOUS_CLOSER_PROMPT).toContain("2 minutos");

    // Item 5: Entrega mobile + 100% personalizável pós-aprovação
    expect(SARAH_AUTONOMOUS_CLOSER_PROMPT).toContain("abrir pelo celular");
    expect(SARAH_AUTONOMOUS_CLOSER_PROMPT).toContain("100% personalizáveis após a aprovação");
    expect(bundle.promptMaster).toContain("abrir pelo celular");
    expect(bundle.promptMaster).toContain("100% personalizáveis após aprovação");

    // Item 6: Recepção/secretária e sócio/cônjuge
    expect(bundle.promptMaster).toContain("nem peça celular pessoal do decisor");
    expect(bundle.promptMaster).toContain("call rápida de 15 min com os dois");
    expect(SARAH_AUTONOMOUS_CLOSER_PROMPT).toContain("NUNCA peça celular pessoal");
    expect(SARAH_AUTONOMOUS_CLOSER_PROMPT).toContain("conversa rápida de 15 minutos com os dois");

    // Item 7: Esteira ("Instagram parado") + disciplina de indicação sem dinheiro/Pix/cashback
    expect(SARAH_AUTONOMOUS_CLOSER_PROMPT).toContain("Instagram parado");
    expect(CLOSER_PLAYBOOK_BLOCK).toContain("Instagram parado");
    expect(CLOSER_PLAYBOOK_BLOCK).toContain("Disciplina de Indicação");

    // Ausência TOTAL de 50%, 50/50 e split_50_50
    for (const surface of [
      SARAH_AUTONOMOUS_CLOSER_PROMPT,
      CLOSER_PLAYBOOK_BLOCK,
      JSON.stringify(SITES_CLOSER_AULA_FOLLOWUP_STRATEGY),
    ]) {
      expect(surface).not.toMatch(/50%|50\/50|split_50_50/i);
    }

    // Tool declarations sem split_50_50 e fallback padrão para installments
    const contractDecl = buildCloserFunctionDeclarations({
      isSiteSeller: true,
      autonomousCloserMode: "sites_method",
      allowDirectContractInChat: true,
    }).find((d) => d.name === "gerar_proposta_contrato");
    expect(JSON.stringify(contractDecl)).not.toMatch(/50%|50\/50|split_50_50/i);

    const simContract = await executeGerarPropostaContrato({
      allowDirectContractInChat: true,
      clientId: "tenant-sarah-2",
      remoteJid: "5511999990001@s.whatsapp.net",
      leadRow: null,
      contactRow: null,
      isTestMode: true,
      callArgs: { caminho_escolhido: "profissional" },
    });
    expect(simContract.payment_mode).toBe("installments");

    // consultar_cardapio_proposta com forbidden_phrases expandidas e rules_summary sem 50/50
    settingsStore.set(
      proposalTemplateKey("tenant-sarah-menu"),
      JSON.stringify({ studioName: "Studio", siteBasePrice: 1800 }),
    );
    const menuRes = await executeConsultarCardapioProposta({ clientId: "tenant-sarah-menu" });
    expect(menuRes.forbidden_phrases).toEqual(
      expect.arrayContaining(["a partir de", "a partir de R$", "simples", "barato", "promoção", "descontinho", "só um site"]),
    );
    expect(String(menuRes.rules_summary || "")).not.toMatch(/50%|50\/50|split_50_50/i);
    expect(String(menuRes.rules_summary || "")).toContain("Gov.br");

    // registrar_indicacao bloqueia recompensa via Pix em observacoes
    const blockedPixObs = await executeRegistrarIndicacao({
      clientId: "tenant-sarah-2",
      remoteJid: "5511999990001@s.whatsapp.net",
      callArgs: {
        nome_indicado: "Clínica Pix",
        observacoes: "cliente quer receber via pix pela indicação",
      },
    });
    expect(blockedPixObs.success).toBe(false);
    expect(blockedPixObs.blocked).toBe(true);
  });

  it("humaniza jargões técnicos no dossiê SDR e blinda promptMaster + SARAH contra SSL/DNS/Pixel na abertura fria", () => {
    const stripUrls = (text: string) => text.replace(/https?:\/\/\S+/gi, "");
    const rawDossier = buildSdrLeadDossierBlock(
      {
        nome_negocio: "Clínica Alpha",
        website: "clinicaalpha.com.br",
        reviews: 95,
        avaliacao: 4.9,
        business_details: {
          enrichment: {
            siteHealth: "broken_site",
            siteStatusLabel: "Site lento / SSL vencido",
            siteDiagnostico: "Certificado SSL expirado e erro DNS com HTTP 500 sob WAF",
            siteWeaknesses: ["Meta Pixel mal configurado", "GTM pesado"],
            hasPaidTrafficTag: true,
            trafficTags: ["Meta Pixel", "Google Ads/GTM"],
            managementTools: ["Trinks"],
            whatsappChannelType: "socio_direto",
            primeiroNomeSocio: "Rafael",
          },
        },
      },
      "full",
    );

    expect(stripUrls(rawDossier)).not.toMatch(
      /\b(?:SSL|TLS|DNS|HTTPS?|WAF|GTM|SEO|GEO|CRM|Meta Pixel)\b/i,
    );
    expect(rawDossier).toContain("aviso de página não segura no celular");
    expect(rawDossier).toContain("Anúncios pagos detectados (Google/Instagram)");
    expect(rawDossier).toContain("Trinks");

    const noSiteDossier = buildSdrLeadDossierBlock(
      {
        nome_negocio: "Padaria Centro",
        website: "",
        reviews: 127,
        avaliacao: 4.8,
        business_details: {
          enrichment: {
            siteHealth: "no_site",
            whatsappChannelType: "socio_direto",
            primeiroNomeSocio: "Carlos",
          },
        },
      },
      "strategic",
    );
    expect(noSiteDossier).toContain("ÂNGULO OBRIGATÓRIO (SEM SITE)");
    expect(noSiteDossier).toContain("CADÊNCIA EM 2 TEMPOS");

    const bundle = buildAgentPromptBundle({
      ...basePromptParams(),
      sdrDossierEnabled: true,
      sitePreviewEnabled: true,
      isSiteSeller: true,
      autonomousCloserMode: "sites_method",
    });
    for (const surface of [bundle.promptMaster, SARAH_AUTONOMOUS_CLOSER_PROMPT]) {
      expect(stripUrls(surface)).not.toMatch(
        /\b(?:SSL|TLS|DNS|HTTPS?|WAF|GTM|SEO|GEO|Meta Pixel|50\/50)\b/i,
      );
      expect(surface).not.toMatch(/50%/i);
      expect(surface.toLowerCase()).toContain("zero jargão técnico");
    }
    expect(bundle.promptMaster).toContain("CADÊNCIA EM 2 TEMPOS");
    expect(SARAH_AUTONOMOUS_CLOSER_PROMPT).toContain("PROIBIDO oferecer prévia gratuita");
  });

  it("Sandbox padrão foca prospecção fria sem site no Google e alterna cenário sem jargão técnico", () => {
    const defaultEnr = (DEFAULT_PREVIEW_SAMPLE.business_details?.enrichment || {}) as Record<
      string,
      unknown
    >;
    expect(defaultEnr.siteHealth).toBe("no_site");
    expect(JSON.stringify(DEFAULT_PREVIEW_SAMPLE)).not.toMatch(
      /\b(?:SSL|DNS|Meta Pixel|GTM)\b/i,
    );

    const weakSample = applySandboxScenarioPreset(DEFAULT_PREVIEW_SAMPLE, "weak_site");
    const weakEnr = (weakSample.business_details?.enrichment || {}) as Record<string, unknown>;
    expect(weakEnr.siteHealth).toBe("weak_site");
    expect(weakSample.website).toBe("padariacentro.com.br");
    expect(JSON.stringify(weakSample)).not.toMatch(/\b(?:SSL|DNS|Meta Pixel|GTM)\b/i);
  });
});
