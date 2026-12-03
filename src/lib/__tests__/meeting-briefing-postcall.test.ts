// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { DEFAULT_SAAS_CLIENT_FEATURES } from "@/lib/saas-policy";

const TENANT_ADMIN = "aaaa0000-0000-4000-8000-000000000001";
const TENANT_ACADEMIA = "bbbb0000-0000-4000-8000-000000000002";
const APPT_ID = "cccc0000-0000-4000-8000-000000000003";

const mocks = vi.hoisted(() => {
  const rows: Record<string, Array<Record<string, unknown>>> = {
    appointments: [],
    leads_extraidos: [],
    followup_targets: [],
    agent_followups: [],
    app_settings: [],
    chats_dashboard: [],
    clients: [],
  };

  const auth = vi.fn();
  const calendarInsert = vi.fn();
  const calendarFreebusy = vi.fn();
  const sendMessage = vi.fn();
  const generateText = vi.fn();
  const getAiKeys = vi.fn();
  const resolveModel = vi.fn();
  const logTokenUsage = vi.fn();
  const registerPendingAutomatedSend = vi.fn();
  const registerAiSend = vi.fn();
  const promoteLeadBySystemSignal = vi.fn();
  const getOAuthClientForAgentOptions = vi.fn();

  class Query implements PromiseLike<{ data: unknown; error: null }> {
    private op: "select" | "insert" | "update" | "upsert" | "delete" = "select";
    private payload: unknown = null;
    private filters: Array<(row: Record<string, unknown>) => boolean> = [];
    private singleMode: "none" | "single" | "maybeSingle" = "none";
    private limitNum: number | null = null;

    constructor(private readonly table: string) {}

    select() {
      return this;
    }
    insert(payload: unknown) {
      this.op = "insert";
      this.payload = payload;
      return this;
    }
    update(payload: unknown) {
      this.op = "update";
      this.payload = payload;
      return this;
    }
    upsert(payload: unknown) {
      this.op = "upsert";
      this.payload = payload;
      return this;
    }
    delete() {
      this.op = "delete";
      return this;
    }
    eq(col: string, val: unknown) {
      this.filters.push((r) => String(r[col]) === String(val) && r[col] !== null && val !== null ? r[col] == val : r[col] === val);
      return this;
    }
    neq(col: string, val: unknown) {
      this.filters.push((r) => String(r[col]) !== String(val));
      return this;
    }
    in(col: string, vals: unknown[]) {
      const set = new Set(vals.map((v) => String(v)));
      this.filters.push((r) => set.has(String(r[col])));
      return this;
    }
    lt() {
      return this;
    }
    gt() {
      return this;
    }
    gte() {
      return this;
    }
    lte() {
      return this;
    }
    not(col: string, _op: string, val: unknown) {
      if (val === null) this.filters.push((r) => r[col] !== null && r[col] !== undefined);
      return this;
    }
    order() {
      return this;
    }
    limit(n: number) {
      this.limitNum = n;
      return this;
    }
    single() {
      this.singleMode = "single";
      return this;
    }
    maybeSingle() {
      this.singleMode = "maybeSingle";
      return this;
    }

    then<TResult1 = { data: unknown; error: null }, TResult2 = never>(
      onfulfilled?: ((v: { data: unknown; error: null }) => TResult1 | PromiseLike<TResult1>) | null,
      onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
    ): PromiseLike<TResult1 | TResult2> {
      return Promise.resolve(this.exec()).then(onfulfilled, onrejected);
    }

    private exec(): { data: unknown; error: null } {
      const tableRows = (rows[this.table] ||= []);
      const matching = tableRows.filter((r) => this.filters.every((fn) => fn(r)));

      if (this.op === "insert") {
        const items = Array.isArray(this.payload) ? this.payload : [this.payload];
        const inserted = items.map((item, idx) => {
          const rec = { id: `gen-${this.table}-${tableRows.length + idx + 1}`, ...(item as Record<string, unknown>) };
          tableRows.push(rec);
          return rec;
        });
        return {
          data: this.singleMode !== "none" ? (inserted[0] ?? null) : inserted,
          error: null,
        };
      }

      if (this.op === "update") {
        for (const r of matching) {
          Object.assign(r, this.payload as Record<string, unknown>);
        }
        return {
          data: this.singleMode !== "none" ? (matching[0] ?? null) : matching,
          error: null,
        };
      }

      if (this.op === "upsert") {
        const items = Array.isArray(this.payload) ? this.payload : [this.payload];
        for (const item of items) {
          const rec = item as Record<string, unknown>;
          const idx = tableRows.findIndex((r) => r.key && r.key === rec.key);
          if (idx >= 0) tableRows[idx] = { ...tableRows[idx], ...rec };
          else tableRows.push({ ...rec });
        }
        return { data: items, error: null };
      }

      if (this.op === "delete") {
        rows[this.table] = tableRows.filter((r) => !matching.includes(r));
        return { data: null, error: null };
      }

      const sliced = this.limitNum ? matching.slice(0, this.limitNum) : matching;
      return {
        data: this.singleMode !== "none" ? (sliced[0] ?? null) : sliced,
        error: null,
      };
    }
  }

  return {
    rows,
    auth,
    calendarInsert,
    calendarFreebusy,
    sendMessage,
    generateText,
    getAiKeys,
    resolveModel,
    logTokenUsage,
    registerPendingAutomatedSend,
    registerAiSend,
    promoteLeadBySystemSignal,
    getOAuthClientForAgentOptions,
    from: vi.fn((table: string) => new Query(table)),
  };
});

vi.mock("@/lib/supabase_admin", () => ({
  supabaseAdmin: { from: mocks.from },
}));

vi.mock("@/lib/tenant", () => ({
  requireClientId: mocks.auth,
}));

vi.mock("@/lib/google-calendar", () => ({
  getOAuthClientForAgentOptions: mocks.getOAuthClientForAgentOptions,
  isInvalidGrantError: () => false,
}));

vi.mock("googleapis", () => ({
  google: {
    calendar: () => ({
      freebusy: { query: mocks.calendarFreebusy },
      events: {
        insert: mocks.calendarInsert,
        delete: vi.fn().mockResolvedValue({}),
      },
    }),
  },
}));

vi.mock("@/lib/channel", () => ({
  sendMessage: mocks.sendMessage,
}));

vi.mock("@/lib/ai-provider", () => ({
  generateText: mocks.generateText,
  providerOf: () => "gemini",
  providerDisplayName: () => "Google Gemini",
}));

vi.mock("@/lib/ai-keys", () => ({
  getAiKeys: mocks.getAiKeys,
}));

vi.mock("@/lib/ai-default-model", () => ({
  resolveModel: mocks.resolveModel,
}));

vi.mock("@/lib/history-summary", () => ({
  cheapModelForSummary: vi.fn().mockResolvedValue({ modelRef: "gemini-2.5-flash" }),
}));

vi.mock("@/lib/token-usage", () => ({
  logTokenUsage: mocks.logTokenUsage,
}));

vi.mock("@/lib/manual-send-registry", () => ({
  registerPendingAutomatedSend: mocks.registerPendingAutomatedSend,
  registerAiSend: mocks.registerAiSend,
}));

vi.mock("@/lib/organizer-realtime", () => ({
  promoteLeadBySystemSignal: mocks.promoteLeadBySystemSignal,
}));

import {
  buildMeetingBriefing,
  scheduleClosingMeetingWithBriefing,
} from "@/lib/agent/calendar-tools";
import { sendOwnerAppointmentSummary } from "@/lib/owner-summary";
import { POST as postCallRoute } from "@/app/api/appointments/[id]/post-call/route";

function makePostCallReq(body: Record<string, unknown>, id = APPT_ID): NextRequest {
  return new NextRequest(`http://localhost/api/appointments/${id}/post-call`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

describe("Wave 4 — Meeting Briefing, Google Meet 15 min, Owner Summary & Post-Call 1-Click", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.rows.appointments = [];
    mocks.rows.leads_extraidos = [];
    mocks.rows.followup_targets = [];
    mocks.rows.agent_followups = [];
    mocks.rows.app_settings = [];
    mocks.rows.chats_dashboard = [];

    mocks.auth.mockResolvedValue({
      ok: true,
      clientId: TENANT_ADMIN,
      isAdmin: true,
      impersonating: false,
      claims: { isAdmin: true, impersonating: false, features: {} },
    });
    mocks.getOAuthClientForAgentOptions.mockResolvedValue({});
    mocks.calendarFreebusy.mockResolvedValue({ data: { calendars: {} } });
    mocks.calendarInsert.mockResolvedValue({
      data: {
        id: "gcal-meet-15m",
        htmlLink: "https://calendar.google.com/event?eid=gcal-meet-15m",
        hangoutLink: "https://meet.google.com/sar-ahw-415",
        conferenceData: {
          entryPoints: [{ entryPointType: "video", uri: "https://meet.google.com/sar-ahw-415" }],
        },
        organizer: { email: "agenda@estudio.com.br" },
      },
    });
    mocks.getAiKeys.mockResolvedValue({ gemini: "fake-gemini-key", openrouter: "", nvidia: "" });
    mocks.resolveModel.mockResolvedValue("gemini-2.5-flash");
    mocks.generateText.mockResolvedValue({
      text: "Dr. Carlos confirmou interesse no Caminho Profissional após ver a prévia.",
      modelUsed: "gemini-2.5-flash",
      provider: "gemini",
      usage: { promptTokens: 100, completionTokens: 20, totalTokens: 120, cachedTokens: 0, costUsd: 0 },
    });
    mocks.sendMessage.mockResolvedValue({ ok: true, messageId: "wpp-owner-1" });
    mocks.promoteLeadBySystemSignal.mockResolvedValue({ promoted: true });
  });

  it("buildMeetingBriefing estrutura as 7 seções e mascara PII com src/lib/pii.ts", () => {
    const briefing = buildMeetingBriefing({
      remoteJid: "5511998877665@s.whatsapp.net",
      channel: "whatsapp",
      leadRow: {
        id: 42,
        nome_negocio: "Clínica Sorriso Real",
        ramo_negocio: "Odontologia",
        cidade: "Campinas",
        uf: "SP",
        telefone: "5511998877665",
        email: "carlos@sorrisoreal.com.br",
        endereco: "Av. Brasil, 1450, Centro",
        avaliacao: 4.8,
        reviews: 124,
        link_previa: "https://painel.exemplo.com/p/clinica-sorriso-tok99",
        previa_status: "PREVIA_ENTREGUE",
        valor_proposta: 2400,
        business_details: {
          partner_ptt_sent_at: "2026-12-03T01:00:00.000Z",
          indicacao: { indicatedByName: "Dr. Roberto Mendes" },
          servicos_interesse: ["site", "google_meu_negocio"],
          enrichment: {
            socioDecisor: "Dr. Carlos Andrade",
            whatsappChannelType: "socio_direto",
            cnpj: "12.345.678/0001-95",
            siteHealth: "weak_site",
            siteWeaknesses: ["Sem CTA WhatsApp acima da dobra", "Lento no celular"],
            mapsDiscrepancy: {
              score: 82,
              reasons: ["Nota alta no Maps, site defasado"],
              hookText: "4.8★ no Google com 124 avaliações, mas site sem botão direto",
            },
          },
        },
      },
      callArgs: {
        resumo_necessidades: "Quer aumentar agendamentos de implantes pelo WhatsApp",
        cpf: "529.982.247-25",
        tier_recomendado: "Profissional",
        objecoes: ["Preciso alinhar com meu sócio", "Achei o investimento alto no início"],
      },
      previewTracking: {
        openCount: 3,
        lastOpenedAt: "2026-12-03T01:30:00.000Z",
        dwellMs: 95_000,
      },
      confirmedDateTime: "2026-12-05T14:00:00-03:00",
      meetLink: "https://meet.google.com/sar-ahw-415",
    });

    // 1) Lead & Decisor (mascarado)
    expect(briefing.lead.empresa).toBe("Clínica Sorriso Real");
    expect(briefing.lead.nome).toBe("Dr. Carlos Andrade");
    expect(briefing.lead.ramo).toBe("Odontologia");
    expect(briefing.lead.cidade).toBe("Campinas/SP");
    expect(briefing.lead.canal).toBe("WhatsApp");
    expect(briefing.lead.telefoneMascarado).toBe("5511***65");
    expect(briefing.lead.telefoneMascarado).not.toContain("998877");

    // 2) Dor & Diagnóstico
    expect(briefing.painDiagnosis.dorVerbalizada).toContain("implantes");
    expect(briefing.painDiagnosis.siteHealth).toBe("weak_site");
    expect(briefing.painDiagnosis.siteWeaknesses).toEqual(["Sem CTA WhatsApp acima da dobra", "Lento no celular"]);
    expect(briefing.painDiagnosis.mapsDiscrepancy?.hookText).toContain("4.8★");

    // 3) Prévia & Engajamento
    expect(briefing.previewEngagement.link_previa).toBe("https://painel.exemplo.com/p/clinica-sorriso-tok99");
    expect(briefing.previewEngagement.previa_status).toBe("PREVIA_ENTREGUE");
    expect(briefing.previewEngagement.openCount).toBe(3);
    expect(briefing.previewEngagement.lastOpenedAt).toBe("2026-12-03T01:30:00.000Z");
    expect(briefing.previewEngagement.totalDwellSeconds).toBe(95);

    // 4) Objeções Tratadas
    expect(briefing.objections.items).toHaveLength(2);
    expect(briefing.objections.partnerPttSent).toBe(true);

    // 5) Interesse Comercial
    expect(briefing.commercialInterest.recommendedTier).toBe("Profissional");
    expect(briefing.commercialInterest.addOns).toEqual(["Site", "Google Meu Negócio"]);
    expect(briefing.commercialInterest.estimatedValueBrl).toBe(2400);
    expect(briefing.commercialInterest.indicacao).toBe("Dr. Roberto Mendes");

    // 6) Dados Coletados mascarados
    expect(briefing.collectedData.cpfMascarado).toBe("529.***.***-25");
    expect(briefing.collectedData.cnpjMascarado).toBe("12.***.***/****-95");
    expect(briefing.collectedData.emailMascarado).toBe("ca***@sorrisoreal.com.br");
    expect(briefing.collectedData.enderecoMascarado).not.toContain("1450");

    // 7) Acesso Rápido
    expect(briefing.quickAccess.durationMinutes).toBe(15);
    expect(briefing.quickAccess.meetLink).toBe("https://meet.google.com/sar-ahw-415");
    expect(briefing.quickAccess.chatDeepLink).toBe("/chat?jid=5511998877665%40s.whatsapp.net");
  });

  it("scheduleClosingMeetingWithBriefing agenda 15 min com Google Meet, atualiza lead, cancela follow-ups e envia owner-summary rico", async () => {
    mocks.rows.leads_extraidos.push({
      id: 77,
      client_id: TENANT_ADMIN,
      remoteJid: "5511998877665@s.whatsapp.net",
      nome_negocio: "Clínica Alpha",
      owner_name: "Dra. Marina",
      link_previa: "https://painel.exemplo.com/p/alpha-tok77",
      previa_status: "PREVIA_ENTREGUE",
      valor_proposta: 1900,
      business_details: {
        partner_ptt_sent_at: "2026-12-03T00:10:00.000Z",
        enrichment: {
          siteHealth: "no_site",
          siteWeaknesses: ["Sem site próprio"],
        },
      },
    });
    mocks.rows.app_settings.push({
      key: "preview_track:alpha-tok77",
      value: JSON.stringify({
        openCount: 4,
        lastOpenedAt: "2026-12-03T01:45:00.000Z",
        dwellMs: 120_000,
      }),
    });
    mocks.rows.followup_targets.push({
      id: "ft-1",
      client_id: TENANT_ADMIN,
      remote_jid: "5511998877665@s.whatsapp.net",
      status: "pending",
    });
    mocks.rows.agent_followups.push({
      id: "af-1",
      client_id: TENANT_ADMIN,
      remote_jid: "5511998877665@s.whatsapp.net",
      status: "pending",
    });

    const result = await scheduleClosingMeetingWithBriefing({
      clientId: TENANT_ADMIN,
      remoteJid: "5511998877665@s.whatsapp.net",
      instanceName: "inst-sarah",
      agentConfig: {
        id: 9,
        name: "Sarah Closer",
        options: {
          google_tokens: { refresh_token: "1//valid-refresh" },
          calendar_send_meet_link: true,
        },
        scheduler_config: {
          owner_summary_enabled: true,
          owner_phone: "5511977776666",
        },
      },
      startDatetime: "2026-12-10T14:00:00-03:00",
      horarioConfirmado: "10/12 às 14:00",
      resumoNecessidades: "Quer site novo com agendamento rápido",
      objections: ["Preciso falar com meu sócio"],
      commercialInterest: { recommendedTier: "Profissional" },
    });

    expect(result.scheduled).toBe(true);
    expect(result.calendar_mode).toBe("google_meet");
    expect(result.meet_link).toBe("https://meet.google.com/sar-ahw-415");
    expect(mocks.calendarInsert).toHaveBeenCalledTimes(1);

    const appt = mocks.rows.appointments[0];
    expect(appt).toBeDefined();
    const diffMinutes = Math.round(
      (Date.parse(String(appt.end_at)) - Date.parse(String(appt.start_at))) / 60_000,
    );
    expect(diffMinutes).toBe(15);
    const meta = appt.metadata as Record<string, unknown>;
    const savedBriefing = meta.meeting_briefing as {
      previewEngagement: { openCount: number; totalDwellSeconds: number };
      quickAccess: { meetLink: string; chatDeepLink: string };
    };
    expect(savedBriefing.previewEngagement.openCount).toBe(4);
    expect(savedBriefing.previewEngagement.totalDwellSeconds).toBe(120);
    expect(savedBriefing.quickAccess.meetLink).toBe("https://meet.google.com/sar-ahw-415");

    const updatedLead = mocks.rows.leads_extraidos[0];
    expect(updatedLead.previa_status).toBe("REUNIAO_AGENDADA");
    expect(updatedLead.reuniao_horario_confirmado).toBe("10/12 às 14:00");
    expect(updatedLead.reuniao_resumo).toBe("Quer site novo com agendamento rápido");

    expect(mocks.rows.followup_targets[0].status).toBe("skipped");
    expect(mocks.rows.agent_followups[0].status).toBe("cancelled");

    expect(mocks.sendMessage).toHaveBeenCalledTimes(1);
    const sentMsg = String(mocks.sendMessage.mock.calls[0]?.[1] || "");
    expect(sentMsg).toContain("https://meet.google.com/sar-ahw-415");
    expect(sentMsg).toContain("4 abertura(s)");
    expect(sentMsg).toContain("Áudio sócio/cônjuge enviado");
    expect(sentMsg).toContain("Caminho: Profissional");
    expect(sentMsg).toContain("/chat?jid=5511998877665%40s.whatsapp.net");
  });

  it("scheduleClosingMeetingWithBriefing segue graciosamente sem Google Calendar conectado", async () => {
    mocks.rows.leads_extraidos.push({
      id: 88,
      client_id: TENANT_ADMIN,
      remoteJid: "5511912345678@s.whatsapp.net",
      nome_negocio: "Barbearia Corte Fino",
      previa_status: "PREVIA_ENTREGUE",
      business_details: {},
    });

    const result = await scheduleClosingMeetingWithBriefing({
      clientId: TENANT_ADMIN,
      remoteJid: "5511912345678@s.whatsapp.net",
      instanceName: "inst-sarah",
      agentConfig: {
        id: 10,
        name: "Sarah Closer",
        options: {},
        scheduler_config: { owner_summary_enabled: false },
      },
      horarioConfirmado: "amanhã às 15h",
      resumoNecessidades: "Quer agenda e site rápido",
    });

    expect(result.scheduled).toBe(true);
    expect(result.calendar_mode).toBe("local_fallback");
    expect(result.meet_link).toBeNull();
    expect(mocks.calendarInsert).not.toHaveBeenCalled();
    expect(mocks.rows.appointments).toHaveLength(1);
    expect(mocks.rows.appointments[0].calendar_id).toBe("whatsapp");
    expect(mocks.rows.leads_extraidos[0].previa_status).toBe("REUNIAO_AGENDADA");
  });

  it("sendOwnerAppointmentSummary mantém retrocompatibilidade sem meetingBriefing e enriquece quando presente", async () => {
    const briefing = buildMeetingBriefing({
      remoteJid: "5511998877665@s.whatsapp.net",
      leadRow: { nome_negocio: "Padaria Central", previa_status: "PREVIA_ENTREGUE", valor_proposta: 1500 },
      objections: ["Vou pensar"],
      commercialInterest: { recommendedTier: "Essencial" },
      meetLink: "https://meet.google.com/pad-aria-123",
      confirmedDateTime: "12/12 às 10:00",
    });

    await sendOwnerAppointmentSummary({
      kind: "agendamento",
      agentConfig: {
        scheduler_config: { owner_summary_enabled: true, owner_phone: "5511977776666" },
      },
      clientId: TENANT_ADMIN,
      remoteJid: "5511998877665@s.whatsapp.net",
      instanceName: "inst-sarah",
      appointment: { title: "Reunião 15 min", start_at: "2026-12-12T13:00:00.000Z" },
      meetingBriefing: briefing,
    });

    expect(mocks.sendMessage).toHaveBeenCalledTimes(1);
    const msg = String(mocks.sendMessage.mock.calls[0]?.[1] || "");
    expect(msg).toContain("https://meet.google.com/pad-aria-123");
    expect(msg).toContain("Vou pensar");
    expect(msg).toContain("Caminho: Essencial");
  });

  it("POST /api/appointments/[id]/post-call rejeita CPF inválido com 400 e enfileira Gov.br + buildStage='production' + D+3/D+7 com CPF válido", async () => {
    mocks.rows.appointments.push({
      id: APPT_ID,
      client_id: TENANT_ADMIN,
      lead_id: 501,
      remote_jid: "5511998877665@s.whatsapp.net",
      status: "confirmed",
      metadata: {
        meeting_briefing: buildMeetingBriefing({
          remoteJid: "5511998877665@s.whatsapp.net",
          commercialInterest: { recommendedTier: "Profissional", estimatedValueBrl: 2200 },
        }),
      },
    });
    mocks.rows.leads_extraidos.push({
      id: 501,
      client_id: TENANT_ADMIN,
      remoteJid: "5511998877665@s.whatsapp.net",
      nome_negocio: "Estética Lumina",
      owner_name: "Ana Paula",
      status: "reuniao_agendada",
      previa_status: "REUNIAO_AGENDADA",
      link_previa: "https://painel.exemplo.com/p/lumina-1",
      valor_proposta: 2200,
      business_details: {
        preview_deployment: {
          buildStage: "preview",
          expiresAt: "2026-12-06T00:00:00.000Z",
        },
      },
    });

    const badRes = await postCallRoute(
      makePostCallReq({ action: "close_won", cpf: "111.111.111-11" }),
      { params: Promise.resolve({ id: APPT_ID }) },
    );
    expect(badRes.status).toBe(400);

    const okRes = await postCallRoute(
      makePostCallReq({ action: "close_won", cpf: "52998224725" }),
      { params: Promise.resolve({ id: APPT_ID }) },
    );
    expect(okRes.status).toBe(200);
    const body = await okRes.json();
    expect(body.ok).toBe(true);
    expect(body.status).toBe("fechado");
    expect(body.previa_status).toBe("FECHADO");

    const lead = mocks.rows.leads_extraidos[0];
    expect(lead.status).toBe("fechado");
    expect(lead.previa_status).toBe("FECHADO");
    const bd = lead.business_details as Record<string, unknown>;
    const govbrQueue = bd.human_govbr_queue as Array<Record<string, unknown>>;
    const prodQueue = bd.production_build_queue as Array<Record<string, unknown>>;
    const postSale = bd.post_sale_schedule as { triggers: Array<{ key: string; dayOffset: number }> };
    const deployment = bd.preview_deployment as Record<string, unknown>;

    expect(govbrQueue).toHaveLength(1);
    expect(govbrQueue[0].status).toBe("queued_for_human");
    expect(govbrQueue[0].documentValidated).toBe(true);
    expect(govbrQueue[0].documentMasked).toBe("529.***.***-25");

    expect(prodQueue).toHaveLength(1);
    expect(prodQueue[0].buildStage).toBe("production");
    expect(prodQueue[0].unlockForm).toBe(true);
    expect(prodQueue[0].fullSeo).toBe(true);
    expect(prodQueue[0].cancelExpirationTakedown).toBe(true);
    expect(deployment.expiresAt).toBeNull();
    expect(deployment.takedownProtectedReason).toBe("closed_won");

    expect(postSale.triggers.map((t) => t.key)).toEqual([
      "d3_testimonial_collab",
      "d7_referral_accumulable",
    ]);
    expect(postSale.triggers[0].dayOffset).toBe(3);
    expect(postSale.triggers[1].dayOffset).toBe(7);
  });

  it("POST /api/appointments/[id]/post-call aplica guarda multi-tenant e bloqueia admin-only para Academia (403)", async () => {
    mocks.rows.appointments.push({
      id: APPT_ID,
      client_id: TENANT_ACADEMIA,
      lead_id: 601,
      remote_jid: "5511900001111@s.whatsapp.net",
      status: "confirmed",
      metadata: {},
    });
    mocks.rows.leads_extraidos.push({
      id: 601,
      client_id: TENANT_ACADEMIA,
      remoteJid: "5511900001111@s.whatsapp.net",
      nome_negocio: "Aluno Fit",
      business_details: {},
    });

    // 1) Academia sem feature "proposals" -> 403
    mocks.auth.mockResolvedValue({
      ok: true,
      clientId: TENANT_ACADEMIA,
      isAdmin: false,
      impersonating: false,
      claims: { isAdmin: false, impersonating: false, features: { ...DEFAULT_SAAS_CLIENT_FEATURES } },
    });
    const deniedAcademia = await postCallRoute(
      makePostCallReq({ action: "close_won" }),
      { params: Promise.resolve({ id: APPT_ID }) },
    );
    expect(deniedAcademia.status).toBe(403);

    // 2) Não-admin com proposals=true tentando promover produção/Gov.br sites -> 403
    mocks.auth.mockResolvedValue({
      ok: true,
      clientId: TENANT_ACADEMIA,
      isAdmin: false,
      impersonating: false,
      claims: {
        isAdmin: false,
        impersonating: false,
        features: { ...DEFAULT_SAAS_CLIENT_FEATURES, proposals: true },
      },
    });
    const deniedSiteProd = await postCallRoute(
      makePostCallReq({ action: "close_won", promoteToProduction: true, sendGovBr: true }),
      { params: Promise.resolve({ id: APPT_ID }) },
    );
    expect(deniedSiteProd.status).toBe(403);

    // 3) Outro tenant tentando acessar agendamento do TENANT_ACADEMIA -> 404 (isolamento multi-tenant)
    mocks.auth.mockResolvedValue({
      ok: true,
      clientId: "99999999-9999-4999-8999-999999999999",
      isAdmin: false,
      impersonating: false,
      claims: { isAdmin: false, impersonating: false, features: { ...DEFAULT_SAAS_CLIENT_FEATURES, proposals: true } },
    });
    const crossTenantRes = await postCallRoute(
      makePostCallReq({ action: "reschedule" }),
      { params: Promise.resolve({ id: APPT_ID }) },
    );
    expect(crossTenantRes.status).toBe(404);
  });

  it("POST /api/appointments/[id]/post-call executa reschedule e lost_takedown corretamente", async () => {
    mocks.rows.appointments.push({
      id: APPT_ID,
      client_id: TENANT_ADMIN,
      lead_id: 701,
      remote_jid: "5511955554444@s.whatsapp.net",
      status: "confirmed",
      metadata: {},
    });
    mocks.rows.leads_extraidos.push({
      id: 701,
      client_id: TENANT_ADMIN,
      remoteJid: "5511955554444@s.whatsapp.net",
      nome_negocio: "Ótica Visão",
      status: "reuniao_agendada",
      previa_status: "REUNIAO_AGENDADA",
      reuniao_agendada_em: "2026-12-04T15:00:00.000Z",
      link_previa: "https://painel.exemplo.com/p/otica-1",
      business_details: {
        preview_deployment: { buildStage: "preview", expiresAt: "2026-12-08T00:00:00.000Z" },
      },
    });

    const reschedRes = await postCallRoute(
      makePostCallReq({ action: "reschedule", reason: "Imprevisto na clínica" }),
      { params: Promise.resolve({ id: APPT_ID }) },
    );
    expect(reschedRes.status).toBe(200);
    expect(mocks.rows.appointments[0].status).toBe("no_show");
    expect(mocks.rows.leads_extraidos[0].status).toBe("reagendar");
    expect(mocks.rows.leads_extraidos[0].reuniao_agendada_em).toBeNull();
    const logsAfterResched = (mocks.rows.leads_extraidos[0].business_details as Record<string, unknown>)
      .post_call_logs as Array<Record<string, unknown>>;
    expect(logsAfterResched).toHaveLength(1);
    expect(logsAfterResched[0].recoveryMode).toBe("gentle");

    const lostRes = await postCallRoute(
      makePostCallReq({ action: "lost_takedown", reason: "Optou por não seguir" }),
      { params: Promise.resolve({ id: APPT_ID }) },
    );
    expect(lostRes.status).toBe(200);
    const lostBody = await lostRes.json();
    expect(lostBody.status).toBe("perdido");
    expect(typeof lostBody.preview_takedown_requested_at).toBe("string");
    expect(mocks.rows.leads_extraidos[0].status).toBe("perdido");
    const bdAfterLost = mocks.rows.leads_extraidos[0].business_details as Record<string, unknown>;
    expect(typeof bdAfterLost.preview_takedown_requested_at).toBe("string");
  });
});
