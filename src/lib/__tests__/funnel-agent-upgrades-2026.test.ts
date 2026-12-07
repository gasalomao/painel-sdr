import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const dbState: Record<string, Array<Record<string, unknown>>> = {
  agent_settings: [],
  appointments: [],
  app_settings: [],
  channel_connections: [],
  chats_dashboard: [],
  clients: [],
  contacts: [],
  historico_ia_leads: [],
  kanban_columns: [],
  leads_extraidos: [],
  messages: [],
  sessions: [],
  webhook_logs: [],
};

const dbFlags = {
  rejectAttendanceColumns: false,
  rejectNotesColumn: false,
};

const sendMessageMock = vi.hoisted(() =>
  vi.fn(async () => ({ ok: true, messageId: "MSG-TEXT-1" })),
);
const sendMediaMock = vi.hoisted(() =>
  vi.fn(async () => ({ ok: true, messageId: "MSG-AUDIO-1" })),
);
const checkWhatsAppNumbersDetailedMock = vi.hoisted(() =>
  vi.fn(async (): Promise<Record<string, { exists: boolean; jid: string | null }>> => ({})),
);
const registerAiSendMock = vi.hoisted(() => vi.fn());
const registerPendingAutomatedSendMock = vi.hoisted(() => vi.fn());
const registerPendingAutomatedMediaMock = vi.hoisted(() => vi.fn());
const personalizeFollowupWithAIMock = vi.hoisted(() =>
  vi.fn(async () => "Oi João, sobre o prazo que você comentou, conseguimos entregar em 48h. Faz sentido avançarmos?"),
);
const isSitePreviewAllowedForLeadMock = vi.hoisted(() => vi.fn(async () => false));
const evaluatePreviewAgreementMock = vi.hoisted(() =>
  vi.fn(async () => ({
    agreed: true,
    confidence: "high",
    evaluatorMethod: "llm",
    reason: "Lead disse sim, pode mandar a prévia",
    usage: { promptTokens: 50, completionTokens: 10, totalTokens: 60 },
    modelUsed: "gemini-2.5-flash-lite",
    provider: "gemini" as const,
  })),
);
const notifyOwnerPreviewAcceptedMock = vi.hoisted(() =>
  vi.fn(async () => ({ notified: true, ownerJid: "5511999990000@s.whatsapp.net", viaInstance: "chip_1" })),
);
const startAiChatMock = vi.hoisted(() =>
  vi.fn(async () => ({
    provider: "gemini" as const,
    modelUsed: () => "gemini-2.5-flash",
    sendUser: async () => ({
      text: "Combinado! Vou preparar a prévia gratuita da sua clínica e mando aqui.",
      calls: [],
      usage: { promptTokens: 100, completionTokens: 20, totalTokens: 120 },
    }),
  })),
);
const getCachedAgentStaticBundleMock = vi.hoisted(() =>
  vi.fn(async () => ({
    agentConfig: {
      id: 1,
      name: "Sarah Mentor",
      client_id: "tenant-1",
      is_active: true,
      is_24h: true,
      disable_groups: true,
      target_model: "gemini-2.5-flash",
      main_prompt: "Você é a Sarah.",
      options: {
        site_preview_auto_detect: true,
        typing_delay_mode: "fixed",
        typing_delay_seconds: 0,
        humanize_messages: false,
      } as Record<string, unknown>,
    },
    leadStages: [],
    knowledgeTopics: [],
    hasCatalogOrPhotoKb: false,
  })),
);

vi.mock("@/lib/supabase_admin", () => {
  function makeBuilder(table: string) {
    const filters: Array<(r: Record<string, unknown>) => boolean> = [];
    let op: "select" | "insert" | "upsert" | "update" | "delete" = "select";
    let payload: Record<string, unknown> | Array<Record<string, unknown>> | null = null;
    let onConflictCols: string[] = [];
    let selectCols = "*";
    let orderCol: string | null = null;
    let orderAsc = true;
    let limitNum: number | null = null;

    const execute = async () => {
      if (!dbState[table]) dbState[table] = [];

      if (table === "appointments") {
        if (
          dbFlags.rejectAttendanceColumns &&
          ((op === "select" && selectCols.includes("attendance_confirmed_at")) ||
            (op === "update" &&
              payload &&
              !Array.isArray(payload) &&
              ("attendance_confirmed_at" in payload || "attendance_status" in payload)))
        ) {
          return {
            data: null,
            error: { code: "PGRST204", message: "Could not find attendance_status column" },
          };
        }
        if (
          dbFlags.rejectNotesColumn &&
          op === "update" &&
          payload &&
          !Array.isArray(payload) &&
          "notes" in payload
        ) {
          return {
            data: null,
            error: { code: "PGRST204", message: "Could not find notes column" },
          };
        }
      }

      if (op === "insert" && payload) {
        const items = (Array.isArray(payload) ? payload : [payload]).map((it, idx) => ({
          id: it.id ?? `${table}-${dbState[table].length + idx + 1}`,
          ...it,
        }));
        dbState[table].push(...items);
        return { data: items, error: null };
      }

      if (op === "upsert" && payload) {
        const items = Array.isArray(payload) ? payload : [payload];
        for (const it of items) {
          const idx = dbState[table].findIndex(
            (r) => onConflictCols.length > 0 && onConflictCols.every((c) => r[c] === it[c]),
          );
          if (idx >= 0) dbState[table][idx] = { ...dbState[table][idx], ...it };
          else dbState[table].push({ id: `${table}-${dbState[table].length + 1}`, ...it });
        }
        return { data: items, error: null };
      }

      if (op === "update" && payload && !Array.isArray(payload)) {
        const matches = dbState[table].filter((r) => filters.every((f) => f(r)));
        for (const row of matches) Object.assign(row, payload);
        return { data: matches, error: null };
      }

      if (op === "delete") {
        const removed = dbState[table].filter((r) => filters.every((f) => f(r)));
        dbState[table] = dbState[table].filter((r) => !filters.every((f) => f(r)));
        return { data: removed, error: null };
      }

      let rows = dbState[table].filter((r) => filters.every((f) => f(r)));
      if (orderCol) {
        const col = orderCol;
        rows = [...rows].sort((a, b) => {
          const av = String(a[col] ?? "");
          const bv = String(b[col] ?? "");
          return orderAsc ? av.localeCompare(bv) : bv.localeCompare(av);
        });
      }
      if (limitNum !== null) rows = rows.slice(0, limitNum);
      return { data: rows, error: null };
    };

    const builder: Record<string, unknown> = {
      select: (cols = "*") => {
        selectCols = cols;
        return builder;
      },
      insert: (data: Record<string, unknown> | Array<Record<string, unknown>>) => {
        op = "insert";
        payload = data;
        return builder;
      },
      upsert: (
        data: Record<string, unknown> | Array<Record<string, unknown>>,
        opts?: { onConflict?: string },
      ) => {
        op = "upsert";
        payload = data;
        onConflictCols = String(opts?.onConflict || "")
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean);
        return builder;
      },
      update: (data: Record<string, unknown>) => {
        op = "update";
        payload = data;
        return builder;
      },
      delete: () => {
        op = "delete";
        return builder;
      },
      eq: (col: string, val: unknown) => {
        filters.push((r) => {
          if (Array.isArray(r[col]) && typeof val === "string") {
            return JSON.stringify(r[col]) === val;
          }
          return r[col] === val;
        });
        return builder;
      },
      neq: (col: string, val: unknown) => {
        filters.push((r) => r[col] !== val);
        return builder;
      },
      in: (col: string, vals: unknown[]) => {
        filters.push((r) => vals.includes(r[col]));
        return builder;
      },
      gt: (col: string, val: unknown) => {
        filters.push((r) => String(r[col] ?? "") > String(val ?? ""));
        return builder;
      },
      gte: (col: string, val: unknown) => {
        filters.push((r) => String(r[col] ?? "") >= String(val ?? ""));
        return builder;
      },
      lt: (col: string, val: unknown) => {
        filters.push((r) => String(r[col] ?? "") < String(val ?? ""));
        return builder;
      },
      lte: (col: string, val: unknown) => {
        filters.push((r) => String(r[col] ?? "") <= String(val ?? ""));
        return builder;
      },
      not: (col: string, operator: string, val: unknown) => {
        if (operator === "cs" && typeof val === "string") {
          try {
            const parsed = JSON.parse(val) as unknown[];
            filters.push((r) => {
              const arr = Array.isArray(r[col]) ? (r[col] as unknown[]) : [];
              return !parsed.every((p) => arr.includes(p));
            });
          } catch {
            // ignore
          }
        }
        return builder;
      },
      order: (col: string, opts?: { ascending?: boolean }) => {
        orderCol = col;
        orderAsc = opts?.ascending !== false;
        return builder;
      },
      limit: (n: number) => {
        limitNum = n;
        return builder;
      },
      maybeSingle: async () => {
        const r = await execute();
        return { data: Array.isArray(r.data) ? r.data[0] ?? null : null, error: r.error };
      },
      single: async () => {
        const r = await execute();
        return { data: Array.isArray(r.data) ? r.data[0] ?? null : null, error: r.error };
      },
      then: (res: (v: unknown) => void, rej: (e: unknown) => void) => execute().then(res, rej),
    };

    return builder;
  }

  const client = { from: (table: string) => makeBuilder(table) };
  return { supabaseAdmin: client, supabase: client };
});

vi.mock("@/lib/channel", () => ({
  sendMessage: (...args: unknown[]) => sendMessageMock(...args),
  sendMedia: (...args: unknown[]) => sendMediaMock(...args),
  checkWhatsAppNumbersDetailed: (...args: unknown[]) => checkWhatsAppNumbersDetailedMock(...args),
  resolveChannel: vi.fn(async () => ({ provider: "evolution" })),
  getStatus: vi.fn(async () => ({ state: "open" })),
}));

vi.mock("@/lib/manual-send-registry", () => ({
  registerAiSend: (...args: unknown[]) => registerAiSendMock(...args),
  registerPendingAutomatedSend: (...args: unknown[]) => registerPendingAutomatedSendMock(...args),
  registerPendingAutomatedMedia: (...args: unknown[]) => registerPendingAutomatedMediaMock(...args),
}));

vi.mock("@/lib/tenant", () => ({
  requireClientId: vi.fn(async () => ({ ok: true, clientId: "tenant-1", isAdmin: false })),
  isInstanceOwnedByClient: vi.fn(async () => true),
}));

vi.mock("@/lib/internal-auth", () => ({
  hasInternalSecret: vi.fn(() => true),
  getInternalSecret: vi.fn(() => "test-secret"),
  INTERNAL_SECRET_HEADER: "x-internal-secret",
}));

vi.mock("@/lib/bot-status", () => ({
  getEffectiveStatus: vi.fn(async () => ({ isActive: true, reason: "active", resumeAt: null })),
  isGroupJid: vi.fn((j: string) => j.includes("@g.us")),
  pauseSession: vi.fn(async () => {}),
  snoozeSession: vi.fn(async () => {}),
  setSessionPauseReason: vi.fn(async () => {}),
}));

vi.mock("@/lib/saas-limits", () => ({
  checkTenantAiQuota: vi.fn(async () => ({ allowed: true })),
  checkTenantRateLimit: vi.fn(() => ({ allowed: true })),
  isClientActiveCached: vi.fn(async () => true),
  isClientAdminCached: vi.fn(async () => false),
}));

vi.mock("@/lib/opt-out", () => ({
  isLeadOptedOut: vi.fn(async () => false),
  recordLeadOptOut: vi.fn(async () => {}),
}));

vi.mock("@/lib/ai-keys", () => ({
  getAiKeys: vi.fn(async () => ({ gemini: "g-key", openrouter: null, nvidia: null })),
}));

vi.mock("@/lib/ai-provider", async (orig) => {
  const actual = await orig<typeof import("@/lib/ai-provider")>();
  return {
    ...actual,
    startAiChat: (...args: unknown[]) => startAiChatMock(...args),
  };
});

vi.mock("@/lib/token-usage", () => ({
  logTokenUsage: vi.fn(async () => {}),
}));

vi.mock("@/lib/session-lock", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/session-lock")>();
  return {
    ...actual,
    acquireSessionLock: vi.fn(async () => () => {}),
    hasActiveSessionLock: vi.fn(() => false),
    markSessionMessagesHandled: vi.fn(),
    isSessionMessageAlreadyHandled: vi.fn(() => false),
    isSessionMessageHandled: vi.fn(() => false),
  };
});

vi.mock("@/lib/agent-config-cache", () => ({
  getCachedAgentStaticBundle: (...args: unknown[]) => getCachedAgentStaticBundleMock(...args),
}));

vi.mock("@/lib/sites/preview-policy", () => ({
  isSitePreviewAllowedForLead: (...args: unknown[]) => isSitePreviewAllowedForLeadMock(...args),
}));

vi.mock("@/lib/sites/agreement-detector", () => ({
  evaluatePreviewAgreement: (...args: unknown[]) => evaluatePreviewAgreementMock(...args),
  DEFAULT_SITE_PREVIEW_PING_MESSAGE: "Ping padrão",
}));

vi.mock("@/lib/mentor-handoff", () => ({
  notifyOwnerPreviewAccepted: (...args: unknown[]) => notifyOwnerPreviewAcceptedMock(...args),
}));

vi.mock("@/lib/organizer-realtime", () => ({
  promoteLeadBySystemSignal: vi.fn(async () => ({ moved: true, newStatus: "previa_solicitada" })),
  scheduleRealtimeLeadEvaluation: vi.fn(),
}));

vi.mock("@/lib/followup-worker", () => ({
  personalizeFollowupWithAI: (...args: unknown[]) => personalizeFollowupWithAIMock(...args),
}));

vi.mock("@/lib/history-summary", () => ({
  cheapModelForSummary: vi.fn(async () => ({ modelRef: "gemini-2.5-flash-lite" })),
  loadOrRefreshHistorySummary: vi.fn(async () => null),
}));

import { POST as agentProcessPost } from "@/app/api/agent/process/route";
import {
  extractAlternativePhoneCandidatesFromLead,
  tryAlternativePhoneFailover,
} from "@/lib/campaign-worker";
import { messageFor } from "@/workers/agent-followup-worker";
import {
  prepareTextForTts,
  resolveMirrorAudioPttConfig,
  synthesizePttAudioOggOpus,
  wasLastInboundMessageAudio,
} from "@/lib/agent/tts-mirror";
import { createWhatsAppDeliveryHelpers } from "@/lib/agent/delivery";
import {
  classifyAppointmentReplyIntent,
  ensureReminderConfirmationPrompt,
  handleInboundAppointmentReply,
  isAppointmentConfirmedByLead,
  tickAutoPromote,
  tickReminders,
} from "@/lib/appointment-worker";
import { resetGovernorForTests } from "@/lib/warmup/chip-reputation-governor";

const CLIENT_ID = "tenant-1";

describe("Funnel & Agent Upgrades 2026 (#1, #4, #5, #9, #10)", () => {
  beforeEach(() => {
    resetGovernorForTests();
    for (const k of Object.keys(dbState)) dbState[k] = [];
    dbFlags.rejectAttendanceColumns = false;
    dbFlags.rejectNotesColumn = false;
    vi.clearAllMocks();
    isSitePreviewAllowedForLeadMock.mockResolvedValue(false);
    evaluatePreviewAgreementMock.mockResolvedValue({
      agreed: true,
      confidence: "high",
      evaluatorMethod: "llm",
      reason: "Lead disse sim, pode mandar a prévia",
      usage: { promptTokens: 50, completionTokens: 10, totalTokens: 60 },
      modelUsed: "gemini-2.5-flash-lite",
      provider: "gemini",
    });
    getCachedAgentStaticBundleMock.mockResolvedValue({
      agentConfig: {
        id: 1,
        name: "Sarah Mentor",
        client_id: CLIENT_ID,
        is_active: true,
        is_24h: true,
        disable_groups: true,
        target_model: "gemini-2.5-flash",
        main_prompt: "Você é a Sarah.",
        options: {
          site_preview_auto_detect: true,
          typing_delay_mode: "fixed",
          typing_delay_seconds: 0,
          humanize_messages: false,
        },
      },
      leadStages: [],
      knowledgeTopics: [],
      hasCatalogOrPhotoKb: false,
    });
  });

  it("#1: desacopla prospeccao_sites — bloqueia geração automática mas detecta aceite, move para previa_aceita e dispara handoff X1", async () => {
    const remoteJid = "5511988881111@s.whatsapp.net";
    dbState.clients.push({
      id: CLIENT_ID,
      is_admin: false,
      is_active: true,
      features: { sites: true, prospeccao_sites: true },
    });
    dbState.channel_connections.push({
      instance_name: "sarah_01",
      agent_id: 1,
      client_id: CLIENT_ID,
      status: "open",
    });
    dbState.contacts.push({
      id: "contact-99",
      client_id: CLIENT_ID,
      remote_jid: remoteJid,
      push_name: "Dr. Carlos",
      phone_number: "5511988881111",
    });
    dbState.sessions.push({
      id: "sess-99",
      client_id: CLIENT_ID,
      contact_id: "contact-99",
      instance_name: "sarah_01",
      bot_status: "bot_active",
    });
    dbState.leads_extraidos.push({
      id: 42,
      client_id: CLIENT_ID,
      remoteJid,
      nome_negocio: "Clínica Sorriso",
      status: "em_conversa",
      previa_status: null,
    });
    dbState.chats_dashboard.push({
      message_id: "m-1",
      client_id: CLIENT_ID,
      remote_jid: remoteJid,
      sender_type: "ai",
      content: "Posso te enviar uma prévia gratuita do site da Clínica Sorriso?",
      created_at: new Date(Date.now() - 5000).toISOString(),
    });

    // Lead veio de prospeccao_sites -> preview-policy bloqueia geração automática
    isSitePreviewAllowedForLeadMock.mockResolvedValue(false);

    const req = new NextRequest("http://localhost/api/agent/process", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-internal-secret": "test-secret",
      },
      body: JSON.stringify({
        instanceName: "sarah_01",
        remoteJid,
        text: "Sim, pode mandar a prévia!",
        sessionId: "sess-99",
        messageId: "m-2",
      }),
    });

    const res = await agentProcessPost(req);
    const json = await res.json();

    expect(json.success).toBe(true);
    // Avaliador de aceite rodou mesmo com isSitePreviewAllowedForLead === false
    expect(evaluatePreviewAgreementMock).toHaveBeenCalledTimes(1);
    // NÃO enfileirou geração automática na VPS (previa_status !== PREVIA_SOLICITADA)
    expect(dbState.leads_extraidos[0].previa_status).not.toBe("PREVIA_SOLICITADA");
    // Moveu lead para previa_aceita
    expect(dbState.leads_extraidos[0].status).toBe("previa_aceita");
    expect(dbState.leads_extraidos[0].previa_solicitada_em).toBeTruthy();
    // Disparou notifyOwnerPreviewAccepted com contactId e sessionId
    expect(notifyOwnerPreviewAcceptedMock).toHaveBeenCalledWith(
      expect.objectContaining({
        clientId: CLIENT_ID,
        contactId: "contact-99",
        remoteJid,
        sessionId: "sess-99",
        instanceName: "sarah_01",
      }),
    );
  });

  it("#4: faz failover automático para telefoneSocio / telefonesAlternativos quando número primário não tem WhatsApp", async () => {
    const lead = {
      id: 77,
      client_id: CLIENT_ID,
      remoteJid: "551133334444@s.whatsapp.net",
      business_details: {
        enrichment: {
          telefoneSocio: "(11) 99988-7766",
          telefonesAlternativos: [
            "1133334444", // igual ao primário -> ignorado
            { telefone: "11 97766-5544", label: "Comercial 2" },
          ],
        },
      },
    };
    dbState.leads_extraidos.push(lead);

    const candidates = extractAlternativePhoneCandidatesFromLead(lead, "551133334444");
    expect(candidates).toEqual([
      { digits: "5511999887766", label: "sócio" },
      { digits: "5511977665544", label: "Comercial 2" },
    ]);

    checkWhatsAppNumbersDetailedMock.mockResolvedValueOnce({
      "5511999887766": { exists: false, jid: null },
      "5511977665544": { exists: true, jid: "5511977665544@s.whatsapp.net" },
    });

    const failover = await tryAlternativePhoneFailover({
      clientId: CLIENT_ID,
      targetRemoteJid: "551133334444@s.whatsapp.net",
      primaryPhone: "551133334444",
      instanceName: "chip_1",
      leadId: 77,
    });

    expect(failover).toEqual({
      found: true,
      jid: "5511977665544@s.whatsapp.net",
      digits: "5511977665544",
      label: "Comercial 2",
    });

    // Segunda chamada imediata usa o cache 30d onWhatsApp sem disparar nova consulta na Evolution
    const cachedFailover = await tryAlternativePhoneFailover({
      clientId: CLIENT_ID,
      targetRemoteJid: "551133334444@s.whatsapp.net",
      primaryPhone: "551133334444",
      instanceName: "chip_1",
      leadId: 77,
    });
    expect(cachedFailover.found).toBe(true);
    expect(checkWhatsAppNumbersDetailedMock).toHaveBeenCalledTimes(1);

    // Quando o cache (tabela phone_wa_validation_cache + app_settings) é limpo e nenhum alternativo tem WhatsApp -> found: false
    resetGovernorForTests();
    dbState.app_settings = [];
    dbState.phone_wa_validation_cache = [];
    checkWhatsAppNumbersDetailedMock.mockResolvedValueOnce({
      "5511999887766": { exists: false, jid: null },
      "5511977665544": { exists: false, jid: null },
    });
    const noMatch = await tryAlternativePhoneFailover({
      clientId: CLIENT_ID,
      targetRemoteJid: "551133334444@s.whatsapp.net",
      primaryPhone: "551133334444",
      instanceName: "chip_1",
      leadId: 77,
    });
    expect(noMatch.found).toBe(false);
  });

  it("#5: gera follow-up contextual via IA com histórico recente do lead e mantém fallback estático em caso de erro", async () => {
    const remoteJid = "5511912345678@s.whatsapp.net";
    dbState.agent_settings.push({
      id: 5,
      client_id: CLIENT_ID,
      name: "Consultor SDR",
      target_model: "gemini-2.5-flash-lite",
      is_24h: true,
      schedules: [],
      options: {
        follow_up: {
          follow_up_1h_enabled: true,
          follow_up_1h_template: "Oi {{nome_negocio}}, conseguiu dar uma olhada?",
        },
      },
    });
    dbState.leads_extraidos.push({
      id: 50,
      client_id: CLIENT_ID,
      nome_negocio: "Odonto Prime",
      ramo_negocio: "Dentistas",
      categoria: "Clínica",
      endereco: "SP",
      telefone: "5511912345678",
      opt_out: false,
    });
    dbState.chats_dashboard.push(
      {
        client_id: CLIENT_ID,
        remote_jid: remoteJid,
        sender_type: "ai",
        content: "Conseguimos entregar o site completo em 48 horas.",
        created_at: new Date(Date.now() - 120_000).toISOString(),
      },
      {
        client_id: CLIENT_ID,
        remote_jid: remoteJid,
        sender_type: "customer",
        content: "Legal, mas preciso confirmar o prazo com meu sócio primeiro.",
        created_at: new Date(Date.now() - 60_000).toISOString(),
      },
    );

    const claim = {
      id: 101,
      client_id: CLIENT_ID,
      agent_id: 5,
      remote_jid: remoteJid,
      instance_name: "chip_1",
      current_step: 1,
      claim_id: "claim-1",
      lead_id: 50,
    };

    const contextual = await messageFor(claim);
    expect(contextual?.contextualAiUsed).toBe(true);
    expect(contextual?.text).toContain("prazo");
    expect(personalizeFollowupWithAIMock).toHaveBeenCalledWith(
      expect.objectContaining({
        clientId: CLIENT_ID,
        remoteJid,
        history: expect.stringContaining("confirmar o prazo com meu sócio"),
      }),
    );

    // Erro na IA -> fallback garantido para o template estático
    personalizeFollowupWithAIMock.mockRejectedValueOnce(new Error("AI timeout"));
    const fallback = await messageFor(claim);
    expect(fallback?.contextualAiUsed).toBe(false);
    expect(fallback?.text).toBe("Oi Odonto Prime, conseguiu dar uma olhada?");
  });

  it("#9: sintetiza áudio PTT (ogg/opus), aplica teto diário, persiste via sendAndPersistAudioPtt e faz fallback silencioso para texto", async () => {
    // Config via app_settings sem exigir migration
    dbState.app_settings.push({
      key: `agent_mirror_audio_ptt:${CLIENT_ID}`,
      value: JSON.stringify({ enabled: true, max_chars: 200, daily_cap: 1, voice: "nova" }),
    });
    const cfg = await resolveMirrorAudioPttConfig(CLIENT_ID, {});
    expect(cfg).toMatchObject({ enabled: true, maxChars: 200, dailyCap: 1, voice: "nova" });

    expect(wasLastInboundMessageAudio({ inboundMessageType: "audio" })).toBe(true);
    expect(wasLastInboundMessageAudio({ inboundText: "🎤 Quero saber o preço" })).toBe(true);
    expect(wasLastInboundMessageAudio({ inboundText: "Texto comum" })).toBe(false);
    // Links não viram áudio
    expect(prepareTextForTts("Veja em https://exemplo.com", 420)).toBeNull();

    const fakeFetch = vi.fn(async () => ({
      ok: true,
      status: 200,
      arrayBuffer: async () => new Uint8Array([79, 103, 103, 83]).buffer,
    })) as unknown as typeof fetch;

    const now = new Date("2026-11-26T15:00:00.000Z");
    const ttsOk = await synthesizePttAudioOggOpus({
      clientId: CLIENT_ID,
      text: "Oi! Tudo certo, consigo te enviar a prévia ainda hoje.",
      dailyCap: 1,
      apiKey: "sk-test-key",
      now,
      fetchImpl: fakeFetch,
    });
    expect(ttsOk.ok).toBe(true);
    if (ttsOk.ok) {
      expect(ttsOk.mimetype).toBe("audio/ogg; codecs=opus");
      expect(ttsOk.dailyCount).toBe(1);
    }

    // 2ª chamada no mesmo dia ultrapassa teto diário -> fallback para texto
    const ttsCapped = await synthesizePttAudioOggOpus({
      clientId: CLIENT_ID,
      text: "Segunda resposta do dia.",
      dailyCap: 1,
      apiKey: "sk-test-key",
      now,
      fetchImpl: fakeFetch,
    });
    expect(ttsCapped).toEqual({ ok: false, reason: "daily_tts_cap_exceeded" });

    // Sem API key -> fail-open para texto
    const ttsNoKey = await synthesizePttAudioOggOpus({
      clientId: CLIENT_ID,
      text: "Resposta sem chave.",
      apiKey: "",
      now,
    });
    expect(ttsNoKey).toEqual({ ok: false, reason: "missing_tts_api_key" });

    // Delivery helper envia type="audio", registra anti-eco e persiste no chats_dashboard
    const delivery = createWhatsAppDeliveryHelpers({
      channelMod: {
        sendMessage: sendMessageMock,
        sendMedia: sendMediaMock,
      },
      remoteJid: "5511999992222@s.whatsapp.net",
      clientId: CLIENT_ID,
      initialInstanceName: "chip_1",
      sessionId: "sess-ptt",
      isTestMode: false,
      typingDelaySeconds: 1,
      customerInboundCount: 2,
      sentMediaRecently: new Map(),
    });

    const pttId = await delivery.sendAndPersistAudioPtt({
      base64: "T2dnUw==",
      transcriptText: "Oi! Tudo certo, mando já.",
    });
    expect(pttId).toBe("MSG-AUDIO-1");
    expect(sendMediaMock).toHaveBeenCalledWith(
      "5511999992222@s.whatsapp.net",
      "",
      expect.objectContaining({ type: "audio", base64: "T2dnUw==", mimetype: "audio/ogg; codecs=opus" }),
      "chip_1",
      expect.any(Object),
    );
    expect(registerPendingAutomatedMediaMock).toHaveBeenCalled();
    expect(registerAiSendMock).toHaveBeenCalledWith("MSG-AUDIO-1");
    expect(dbState.chats_dashboard.some((m) => m.media_type === "audio" && m.message_id === "MSG-AUDIO-1")).toBe(true);
  });

  it("#10: anti-no-show — lembrete pede confirmação, resposta 1/2 confirma ou oferece 2 horários, alerta dono 2h antes e não promove no-show como fechado", async () => {
    // 1. Lembrete de 24h e 3h sempre incluem pedido de confirmação 1/2
    const rem24 = ensureReminderConfirmationPrompt("Oi Ana, sua reunião é amanhã às 10:00.", 1440);
    expect(rem24).toContain("Responda 1 para confirmar presença ou 2 para remarcar");
    const rem3 = ensureReminderConfirmationPrompt("Oi Ana, falta 3h para nossa call.", 180);
    expect(rem3).toContain("Responda 1 para confirmar presença ou 2 para remarcar");
    expect(classifyAppointmentReplyIntent("1")).toBe("confirm");
    expect(classifyAppointmentReplyIntent("Confirmo!")).toBe("confirm");
    expect(classifyAppointmentReplyIntent("2")).toBe("reschedule");
    expect(classifyAppointmentReplyIntent("Quero remarcar")).toBe("reschedule");
    expect(classifyAppointmentReplyIntent("Qual o valor do site?")).toBeNull();

    // 2. Resposta "1" sem awaiting_reply_type NÃO intercepta; com awaiting_reply_type confirma presença com fallback seguro
    dbFlags.rejectAttendanceColumns = true;
    const now = new Date("2026-11-26T13:00:00.000Z"); // 10:00 BRT
    const upcomingStart = new Date(now.getTime() + 4 * 3600_000).toISOString();
    const upcomingEnd = new Date(now.getTime() + 4.5 * 3600_000).toISOString();
    dbState.appointments.push({
      id: "appt-unprompted",
      client_id: CLIENT_ID,
      agent_id: 10,
      lead_id: 79,
      remote_jid: "5511944440000@s.whatsapp.net",
      instance_name: "chip_1",
      title: "Sem pergunta pendente",
      service_name: "Apresentação",
      start_at: upcomingStart,
      end_at: upcomingEnd,
      status: "confirmed",
      reminders_sent: [],
      google_event_id: null,
      metadata: {},
      notes: null,
    });
    const unpromptedRes = await handleInboundAppointmentReply({
      clientId: CLIENT_ID,
      remoteJid: "5511944440000@s.whatsapp.net",
      instanceName: "chip_1",
      text: "1",
      nowDate: now,
    });
    expect(unpromptedRes.handled).toBe(false);

    dbState.appointments.push({
      id: "appt-1",
      client_id: CLIENT_ID,
      agent_id: 10,
      lead_id: 80,
      remote_jid: "5511955551111@s.whatsapp.net",
      instance_name: "chip_1",
      title: "Reunião Comercial",
      service_name: "Apresentação",
      start_at: upcomingStart,
      end_at: upcomingEnd,
      status: "confirmed",
      reminders_sent: ["1440min"],
      google_event_id: null,
      metadata: { awaiting_reply_type: "confirm_or_reschedule" },
      notes: null,
    });

    const confirmRes = await handleInboundAppointmentReply({
      clientId: CLIENT_ID,
      remoteJid: "5511955551111@s.whatsapp.net",
      instanceName: "chip_1",
      text: "1",
      nowDate: now,
    });
    expect(confirmRes.handled).toBe(true);
    expect(confirmRes.action).toBe("confirmed");
    expect(isAppointmentConfirmedByLead(dbState.appointments[1])).toBe(true);
    expect(String(dbState.appointments[1].notes || "")).toContain("[CONFIRMADO_LEAD]");

    // 3. Resposta "2" oferece imediatamente 2 horários livres e resposta "1" seguinte remarca pro 1º horário oferecido
    dbFlags.rejectAttendanceColumns = false;
    dbState.appointments.push({
      id: "appt-2",
      client_id: CLIENT_ID,
      agent_id: 10,
      lead_id: 81,
      remote_jid: "5511955552222@s.whatsapp.net",
      instance_name: "chip_1",
      title: "Reunião 2",
      service_name: "Consultoria",
      start_at: upcomingStart,
      end_at: upcomingEnd,
      status: "confirmed",
      reminders_sent: ["1440min"],
      google_event_id: null,
      metadata: { awaiting_reply_type: "confirm_or_reschedule" },
    });

    const rescheduleRes = await handleInboundAppointmentReply({
      clientId: CLIENT_ID,
      remoteJid: "5511955552222@s.whatsapp.net",
      instanceName: "chip_1",
      text: "2",
      nowDate: now,
    });
    expect(rescheduleRes.handled).toBe(true);
    expect(rescheduleRes.action).toBe("reschedule_offered");
    expect(rescheduleRes.slots?.length).toBe(2);
    expect(rescheduleRes.replyText).toContain("1)");
    expect(rescheduleRes.replyText).toContain("2)");

    const slotPickRes = await handleInboundAppointmentReply({
      clientId: CLIENT_ID,
      remoteJid: "5511955552222@s.whatsapp.net",
      instanceName: "chip_1",
      text: "1",
      nowDate: now,
    });
    expect(slotPickRes.handled).toBe(true);
    expect(slotPickRes.action).toBe("confirmed");
    expect(dbState.appointments.find((a) => a.id === "appt-2")?.start_at).not.toBe(upcomingStart);

    // 4. Alerta no WhatsApp do dono se faltam <= 2h e o lead não confirmou
    dbState.appointments = [
      {
        id: "appt-soon",
        client_id: CLIENT_ID,
        agent_id: 10,
        lead_id: null,
        remote_jid: "5511955553333@s.whatsapp.net",
        instance_name: "chip_1",
        title: "Call Urgente",
        service_name: "Diagnóstico",
        start_at: new Date(Date.now() + 90 * 60_000).toISOString(),
        end_at: new Date(Date.now() + 120 * 60_000).toISOString(),
        status: "confirmed",
        reminders_sent: [],
        google_event_id: null,
        metadata: { attendee_name: "Marcos" },
      },
    ];
    dbState.agent_settings.push({
      id: 10,
      client_id: CLIENT_ID,
      scheduler_config: { owner_phone: "5511999990000", reminders: [] },
    });
    sendMessageMock.mockClear();
    const remTick = await tickReminders();
    expect(remTick.ownerAlerts).toBe(1);
    expect(sendMessageMock).toHaveBeenCalledWith(
      "5511999990000@s.whatsapp.net",
      expect.stringContaining("SEM CONFIRMAÇÃO"),
      "chip_1",
    );

    // 5. tickAutoPromote(): NÃO promove não-confirmado para "fechado", mas promove confirmado normalmente
    dbState.kanban_columns.push(
      { client_id: CLIENT_ID, status_key: "agendado", label: "Agendado", order_index: 1 },
      { client_id: CLIENT_ID, status_key: "fechado", label: "Fechado", order_index: 2 },
    );
    dbState.leads_extraidos = [
      { id: 90, client_id: CLIENT_ID, remoteJid: "5511900000001@s.whatsapp.net", status: "agendado" },
      { id: 91, client_id: CLIENT_ID, remoteJid: "5511900000002@s.whatsapp.net", status: "agendado" },
    ];
    const pastStart = new Date(Date.now() - 120 * 60_000).toISOString();
    const pastEnd = new Date(Date.now() - 90 * 60_000).toISOString();
    dbState.appointments = [
      {
        id: "appt-unconfirmed",
        client_id: CLIENT_ID,
        agent_id: 10,
        lead_id: 90,
        remote_jid: "5511900000001@s.whatsapp.net",
        instance_name: "chip_1",
        title: "Sem confirmação",
        service_name: "Call",
        start_at: pastStart,
        end_at: pastEnd,
        status: "confirmed",
        reminders_sent: [],
        google_event_id: null,
        metadata: {},
      },
      {
        id: "appt-confirmed",
        client_id: CLIENT_ID,
        agent_id: 10,
        lead_id: 91,
        remote_jid: "5511900000002@s.whatsapp.net",
        instance_name: "chip_1",
        title: "Confirmado",
        service_name: "Call",
        start_at: pastStart,
        end_at: pastEnd,
        status: "confirmed",
        reminders_sent: [],
        google_event_id: null,
        metadata: { attendance_status: "confirmed_by_lead", attendance_confirmed_at: pastStart },
      },
    ];

    sendMessageMock.mockClear();
    const promo = await tickAutoPromote();
    expect(promo.promoted).toBe(1);
    expect(promo.pendingReview).toBe(1);

    // Lead NÃO confirmado permanece em "agendado", recebe mensagem de recuperação com 2 horários e appt fica pending_review
    expect(dbState.leads_extraidos.find((l) => l.id === 90)?.status).toBe("agendado");
    expect(dbState.appointments.find((a) => a.id === "appt-unconfirmed")?.status).toBe("confirmed");
    expect(dbState.appointments.find((a) => a.id === "appt-unconfirmed")?.attendance_status).toBe("pending_review");
    expect(sendMessageMock).toHaveBeenCalledWith(
      "5511900000001@s.whatsapp.net",
      expect.stringContaining("reagendar"),
      "chip_1",
    );

    // Lead CONFIRMADO é promovido normalmente para "fechado" e appt marcado como "completed"
    expect(dbState.leads_extraidos.find((l) => l.id === 91)?.status).toBe("fechado");
    expect(dbState.appointments.find((a) => a.id === "appt-confirmed")?.status).toBe("completed");
  });
});
