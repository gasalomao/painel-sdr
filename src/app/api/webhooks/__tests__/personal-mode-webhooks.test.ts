// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createHmac } from "node:crypto";
import { NextRequest } from "next/server";

type Row = Record<string, unknown>;

const db = vi.hoisted(() => ({
  channel_connections: [] as Row[],
  personal_contact_exclusions: [] as Row[],
  whatsapp_lid_mappings: [] as Row[],
  leads_extraidos: [] as Row[],
  campaign_targets: [] as Row[],
  followup_targets: [] as Row[],
  contacts: [] as Row[],
  sessions: [] as Row[],
  chats_dashboard: [] as Row[],
  messages: [] as Row[],
  webhook_logs: [] as Row[],
  clients: [] as Row[],
  agent_settings: [] as Row[],
}));

const mocks = vi.hoisted(() => ({
  inserts: {
    contacts: [] as Row[],
    sessions: [] as Row[],
    chats_dashboard: [] as Row[],
    messages: [] as Row[],
    webhook_logs: [] as Row[],
  },
  applyHumanAutoPause: vi.fn(async () => ({ paused: true, mode: "snooze", minutes: 30 })),
  scheduleRealtimeLeadEvaluation: vi.fn(),
  agentProcessPost: vi.fn(async (req: NextRequest) => {
    await req.json().catch(() => null);
    return new Response(JSON.stringify({ success: true }), { status: 200 });
  }),
  bulkSyncProfilePics: vi.fn(async () => 5),
  fetchProfilePicture: vi.fn(async () => null),
  findMessages: vi.fn(async () => ({ records: [] })),
  getBase64FromMedia: vi.fn(async () => null),
  requireClientId: vi.fn(async () => ({
    ok: true as const,
    clientId: "tenant-1",
    isAdmin: false,
    impersonating: false,
    claims: {},
  })),
  clientIdFromInstance: vi.fn(async () => "tenant-1"),
}));

function makeBuilder(tableName: keyof typeof db) {
  let op: "select" | "insert" | "update" | "upsert" = "select";
  let payload: Row | Row[] | null = null;
  let onConflictCols: string | null = null;
  const filters: Array<(row: Row) => boolean> = [];
  let limitVal: number | null = null;
  let orderCol: string | null = null;
  let orderAsc = true;
  let headOnly = false;
  let wantCount = false;

  const exec = () => {
    const rows = db[tableName];
    if (op === "select") {
      let res = rows.filter((r) => filters.every((f) => f(r)));
      if (orderCol) {
        const col = orderCol;
        res = [...res].sort((a, b) => {
          const av = String(a[col] ?? "");
          const bv = String(b[col] ?? "");
          if (av < bv) return orderAsc ? -1 : 1;
          if (av > bv) return orderAsc ? 1 : -1;
          return 0;
        });
      }
      const total = res.length;
      if (limitVal != null) {
        res = res.slice(0, limitVal);
      }
      return {
        data: headOnly ? null : res.map((r) => ({ ...r })),
        count: wantCount ? total : undefined,
        error: null,
      };
    }

    if (op === "insert") {
      const items = Array.isArray(payload) ? payload : payload ? [payload] : [];
      const inserted: Row[] = [];
      for (const item of items) {
        const next: Row = {
          id: item.id ?? `${tableName}-${rows.length + 1}`,
          ...item,
        };
        rows.push(next);
        if (tableName in mocks.inserts) {
          mocks.inserts[tableName as keyof typeof mocks.inserts].push(next);
        }
        inserted.push({ ...next });
      }
      return { data: inserted, error: null };
    }

    if (op === "upsert") {
      const items = Array.isArray(payload) ? payload : payload ? [payload] : [];
      const keys = onConflictCols ? onConflictCols.split(",").map((k) => k.trim()) : [];
      const out: Row[] = [];
      for (const item of items) {
        const idx =
          keys.length > 0
            ? rows.findIndex((r) => keys.every((k) => r[k] === item[k]))
            : -1;
        if (idx >= 0) {
          rows[idx] = { ...rows[idx], ...item };
          out.push({ ...rows[idx] });
        } else {
          const next: Row = { id: item.id ?? `${tableName}-${rows.length + 1}`, ...item };
          rows.push(next);
          out.push({ ...next });
        }
      }
      return { data: out, error: null };
    }

    if (op === "update") {
      const updated: Row[] = [];
      const updateObj = Array.isArray(payload) ? {} : (payload ?? {});
      for (let i = 0; i < rows.length; i++) {
        if (filters.every((f) => f(rows[i]))) {
          rows[i] = { ...rows[i], ...updateObj };
          updated.push({ ...rows[i] });
        }
      }
      return { data: updated, error: null };
    }

    return { data: [], error: null };
  };

  interface MockQueryBuilder {
    select: (cols?: string, opts?: { count?: string; head?: boolean }) => MockQueryBuilder;
    insert: (data: Row | Row[]) => MockQueryBuilder;
    upsert: (data: Row | Row[], opts?: { onConflict?: string }) => MockQueryBuilder;
    update: (data: Row) => MockQueryBuilder;
    eq: (col: string, val: unknown) => MockQueryBuilder;
    in: (col: string, vals: unknown[]) => MockQueryBuilder;
    gt: (col: string, val: number | string) => MockQueryBuilder;
    lte: (col: string, val: number | string) => MockQueryBuilder;
    gte: (col: string, val: number | string) => MockQueryBuilder;
    ilike: (col: string, pattern: string) => MockQueryBuilder;
    is: (col: string, val: unknown) => MockQueryBuilder;
    order: (col: string, opts?: { ascending?: boolean }) => MockQueryBuilder;
    limit: (n: number) => MockQueryBuilder;
    maybeSingle: () => Promise<{ data: Row | null; error: null }>;
    single: () => Promise<{ data: Row | null; error: null }>;
    then: <TResult1 = ReturnType<typeof exec>, TResult2 = never>(
      resolve?: ((value: ReturnType<typeof exec>) => TResult1 | PromiseLike<TResult1>) | null,
      reject?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
    ) => Promise<TResult1 | TResult2>;
  }

  const b: MockQueryBuilder = {
    select: (_cols?: string, opts?: { count?: string; head?: boolean }) => {
      if (op === "select") {
        headOnly = Boolean(opts?.head);
        wantCount = Boolean(opts?.count);
      }
      return b;
    },
    insert: (data: Row | Row[]) => {
      op = "insert";
      payload = data;
      return b;
    },
    upsert: (data: Row | Row[], opts?: { onConflict?: string }) => {
      op = "upsert";
      payload = data;
      onConflictCols = opts?.onConflict ?? null;
      return b;
    },
    update: (data: Row) => {
      op = "update";
      payload = data;
      return b;
    },
    eq: (col: string, val: unknown) => {
      filters.push((r) => {
        if (col.includes("->>")) {
          const [jsonCol, key] = col.split("->>");
          return (r[jsonCol] as Record<string, unknown> | undefined)?.[key] === val;
        }
        return r[col] === val;
      });
      return b;
    },
    in: (col: string, vals: unknown[]) => {
      filters.push((r) => {
        if (col.includes("->>")) {
          const [jsonCol, key] = col.split("->>");
          return vals.includes((r[jsonCol] as Record<string, unknown> | undefined)?.[key]);
        }
        return vals.includes(r[col]);
      });
      return b;
    },
    gt: (col: string, val: number | string) => {
      filters.push((r) => (r[col] as number | string) > val);
      return b;
    },
    lte: (col: string, val: number | string) => {
      filters.push((r) => (r[col] as number | string) <= val);
      return b;
    },
    gte: (col: string, val: number | string) => {
      filters.push((r) => (r[col] as number | string) >= val);
      return b;
    },
    ilike: (col: string, pattern: string) => {
      const needle = pattern.replace(/%/g, "").toLowerCase();
      filters.push((r) => String(r[col] ?? "").toLowerCase().includes(needle));
      return b;
    },
    is: (col: string, val: unknown) => {
      filters.push((r) => (r[col] ?? null) === val);
      return b;
    },
    order: (col: string, opts?: { ascending?: boolean }) => {
      orderCol = col;
      orderAsc = opts?.ascending !== false;
      return b;
    },
    limit: (n: number) => {
      limitVal = n;
      return b;
    },
    maybeSingle: async () => {
      const res = exec();
      return { data: res.data?.[0] ?? null, error: null };
    },
    single: async () => {
      const res = exec();
      return { data: res.data?.[0] ?? null, error: null };
    },
    then: (resolve, reject) => Promise.resolve(exec()).then(resolve, reject),
  };
  return b;
}

vi.mock("@/lib/supabase_admin", () => ({
  supabaseAdmin: {
    from: (table: keyof typeof db) => makeBuilder(table),
    storage: {
      getBucket: vi.fn(async () => ({ data: { name: "whatsapp_media" }, error: null })),
      from: vi.fn(() => ({
        upload: vi.fn(async () => ({ error: null })),
        getPublicUrl: vi.fn(() => ({ data: { publicUrl: "https://cdn.local/media" } })),
      })),
    },
  },
}));

vi.mock("@/lib/evolution", () => ({
  evolution: {
    extractPhone: (jid: string) => String(jid || "").replace(/@.*$/, "").replace(/\D/g, ""),
    getBase64FromMedia: mocks.getBase64FromMedia,
    findMessages: mocks.findMessages,
    getStatus: vi.fn(async () => ({ state: "open" })),
  },
}));

vi.mock("@/lib/providers/evolution-go", () => ({
  evolutionGo: { getStatus: vi.fn(async () => ({ state: "open" })) },
  getEvolutionGoServerConfig: vi.fn(async () => null),
}));

vi.mock("@/lib/bot-status", () => ({
  getEffectiveStatus: vi.fn(async (sess: { bot_status?: string } | null) => ({
    status: sess?.bot_status || "bot_active",
    resumeAt: null,
    isActive: (sess?.bot_status || "bot_active") === "bot_active",
    reason: null,
  })),
  shouldSkipGroupActions: vi.fn(async () => false),
  resolveTranscriptionConfig: vi.fn(async () => ({ method: "disabled", models: [] })),
  getTranscriptionMethod: vi.fn(async () => "disabled"),
  getTranscriptionModels: vi.fn(async () => []),
  applyHumanAutoPause: mocks.applyHumanAutoPause,
}));

vi.mock("@/lib/manual-send-registry", () => ({
  isAiSend: () => false,
  isManualSend: () => false,
  isPendingAutomatedSend: () => false,
  isPendingAutomatedMedia: () => false,
}));

vi.mock("@/lib/internal-auth", () => ({
  getInternalSecret: () => "internal-test-secret",
  INTERNAL_SECRET_HEADER: "x-internal-secret",
}));

vi.mock("@/lib/saas-limits", () => ({
  isClientActiveCached: vi.fn(async () => true),
  isClientAdminCached: vi.fn(async () => false),
  checkTenantRateLimit: vi.fn(() => ({ allowed: true })),
}));

vi.mock("@/lib/ai-quota-guard", () => ({
  guardTenantAiQuota: vi.fn(async () => ({ allowed: true })),
}));

vi.mock("@/lib/warmup/warmup-groups", () => ({
  processIncomingGroupMessage: vi.fn(async () => ({ handled: false })),
  processPassiveOrganicGroupMessage: vi.fn(async () => undefined),
}));

vi.mock("@/lib/warmup/warmup-firewall", () => ({
  detectWarmupPeerTraffic: vi.fn(async () => ({ blocked: false })),
}));

vi.mock("@/lib/warmup/warmup-external-shield", () => ({
  checkExternalWarmupInbound: vi.fn(async () => ({ blocked: false, classification: "none" })),
}));

vi.mock("@/lib/warmup/warmup-engine", () => ({
  confirmStatusPostedFromWebhook: vi.fn(async () => undefined),
  isPermanentBanDisconnectReason: vi.fn(() => false),
  recordWebhookDeliveryFeedback: vi.fn(async () => undefined),
  handleWebhookConnectionClosed: vi.fn(async () => undefined),
}));

vi.mock("@/lib/warmup/chip-reputation-governor", () => ({
  isHostileOptOutText: () => false,
  recordColdOutcome: vi.fn(async () => undefined),
  recordMessageAck: vi.fn(async () => undefined),
  triggerCascadeGraphQuarantine: vi.fn(async () => undefined),
}));

vi.mock("@/lib/opt-out", () => ({
  handleIncomingOptOutIfDetected: vi.fn(async () => false),
}));

vi.mock("@/lib/followup-cancellation", () => ({
  cancelPendingFollowupsOnInbound: vi.fn(async () => undefined),
}));

vi.mock("@/lib/organizer-realtime", () => ({
  scheduleRealtimeLeadEvaluation: mocks.scheduleRealtimeLeadEvaluation,
}));

vi.mock("@/lib/appointment-worker", () => ({
  handleInboundAppointmentReply: vi.fn(async () => ({ handled: false })),
}));

vi.mock("@/app/api/agent/process/route", () => ({
  POST: mocks.agentProcessPost,
}));

vi.mock("@/lib/webhook-dispatch", () => ({
  dispatchAgentTurnBounded: async (fn: () => Promise<Response>) => {
    await fn();
    return { timedOut: false };
  },
}));

vi.mock("@/lib/tenant", () => ({
  DEFAULT_CLIENT_ID: "default-client",
  requireClientId: mocks.requireClientId,
  clientIdFromInstance: mocks.clientIdFromInstance,
}));

vi.mock("@/lib/channel", () => ({
  bulkSyncProfilePics: mocks.bulkSyncProfilePics,
  fetchProfilePicture: mocks.fetchProfilePicture,
  resolveChannel: vi.fn(async () => ({ agent_id: 1, cloud: null })),
  resolveConnectionFromPhoneNumberId: vi.fn(async (phoneNumberId: string) => {
    const conn = db.channel_connections.find(
      (c) =>
        c.provider === "whatsapp_cloud" &&
        (c.provider_config as Record<string, unknown> | undefined)?.phone_number_id === phoneNumberId,
    );
    return conn
      ? { instanceName: String(conn.instance_name), clientId: String(conn.client_id) }
      : null;
  }),
}));

vi.mock("@/lib/whatsapp-cloud", () => ({
  whatsappCloud: {
    parseIncoming: (body: { __parsed?: { messages: unknown[]; statuses: unknown[] } }) =>
      body.__parsed || { messages: [], statuses: [] },
    markRead: vi.fn(async () => undefined),
  },
}));

vi.mock("@/lib/realtime-hub", () => ({
  publishTenantRealtimeEvent: vi.fn(),
}));

import {
  invalidateExclusionCache,
  invalidateInstanceInboundModeCache,
} from "@/lib/personal-mode";
import { POST as evoV2Post } from "@/app/api/webhooks/whatsapp/route";
import { POST as evoGoPost } from "@/app/api/webhooks/evolution-go/route";
import { POST as cloudPost } from "@/app/api/webhooks/whatsapp-cloud/route";
import { POST as syncAvatarsPost } from "@/app/api/contacts/sync-avatars/route";
import { POST as syncEvolutionPost } from "@/app/api/chat/sync-evolution/route";

function evoV2Req(body: Record<string, unknown>, secret = "sec-v2"): NextRequest {
  return new NextRequest("http://localhost/api/webhooks/whatsapp", {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-webhook-secret": secret },
    body: JSON.stringify(body),
  });
}

function evoGoReq(body: Record<string, unknown>, secret = "sec-go"): NextRequest {
  return new NextRequest("http://localhost/api/webhooks/evolution-go", {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-webhook-secret": secret },
    body: JSON.stringify(body),
  });
}

function cloudReq(body: Record<string, unknown>, secret = "sec-cloud"): NextRequest {
  const raw = JSON.stringify(body);
  const sig = "sha256=" + createHmac("sha256", secret).update(raw, "utf8").digest("hex");
  return new NextRequest("http://localhost/api/webhooks/whatsapp-cloud", {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-hub-signature-256": sig },
    body: raw,
  });
}

describe("Blindagem Modo Número Pessoal nos Webhooks e Syncs", () => {
  const clientId = "tenant-1";

  beforeEach(() => {
    vi.clearAllMocks();
    for (const key of Object.keys(db) as Array<keyof typeof db>) {
      db[key].length = 0;
    }
    for (const key of Object.keys(mocks.inserts) as Array<keyof typeof mocks.inserts>) {
      mocks.inserts[key].length = 0;
    }
    invalidateExclusionCache(clientId);
    invalidateInstanceInboundModeCache("inst-v2");
    invalidateInstanceInboundModeCache("inst-go");
    invalidateInstanceInboundModeCache("inst-cloud");
    invalidateInstanceInboundModeCache("inst-open");

    db.channel_connections.push(
      {
        client_id: clientId,
        instance_name: "inst-v2",
        provider: "evolution",
        status: "connected",
        agent_id: 1,
        inbound_mode: "personal_leads_only",
        provider_config: { webhook_secret: "sec-v2", webhook_strict: true },
      },
      {
        client_id: clientId,
        instance_name: "inst-go",
        provider: "evolution_go",
        status: "open",
        agent_id: 1,
        inbound_mode: "personal_leads_only",
        provider_config: { webhook_secret: "sec-go", webhook_strict: true },
      },
      {
        client_id: clientId,
        instance_name: "inst-cloud",
        provider: "whatsapp_cloud",
        status: "connected",
        agent_id: 1,
        inbound_mode: "personal_leads_only",
        provider_config: { phone_number_id: "phone-cloud-1", app_secret: "sec-cloud" },
      },
      {
        client_id: clientId,
        instance_name: "inst-open",
        provider: "evolution",
        status: "connected",
        agent_id: 1,
        inbound_mode: "open",
        provider_config: { webhook_secret: "sec-open", webhook_strict: true },
      },
    );
    db.agent_settings.push({ id: 1, client_id: clientId });
  });

  describe("(a) personal_leads_only silencia desconhecidos (fromMe=false e fromMe=true)", () => {
    it("Evo v2: bloqueia desconhecido (fromMe=false) e echo pessoal (fromMe=true) sem gravar PII nem acionar pausa/IA", async () => {
      const r1 = await evoV2Post(
        evoV2Req({
          event: "messages.upsert",
          instance: "inst-v2",
          data: {
            key: { id: "v2-unk-1", remoteJid: "5511977770001@s.whatsapp.net", fromMe: false },
            pushName: "Mãe",
            message: { conversation: "Oi filho, tudo bem?" },
          },
        }),
      );
      expect(r1.status).toBe(200);
      expect(await r1.json()).toEqual({ ok: true, ignored: true, reason: "not_a_crm_lead" });

      const r2 = await evoV2Post(
        evoV2Req({
          event: "messages.upsert",
          instance: "inst-v2",
          data: {
            key: { id: "v2-unk-2", remoteJid: "5511977770001@s.whatsapp.net", fromMe: true },
            message: { conversation: "Tudo ótimo mãe!" },
          },
        }),
      );
      expect(r2.status).toBe(200);
      expect(await r2.json()).toEqual({ ok: true, ignored: true, reason: "not_a_crm_lead" });

      expect(mocks.inserts.webhook_logs).toHaveLength(0);
      expect(mocks.inserts.contacts).toHaveLength(0);
      expect(mocks.inserts.sessions).toHaveLength(0);
      expect(mocks.inserts.chats_dashboard).toHaveLength(0);
      expect(mocks.inserts.messages).toHaveLength(0);
      expect(mocks.applyHumanAutoPause).not.toHaveBeenCalled();
      expect(mocks.scheduleRealtimeLeadEvaluation).not.toHaveBeenCalled();
      expect(mocks.agentProcessPost).not.toHaveBeenCalled();
    });

    it("Evo GO: bloqueia desconhecido (fromMe=false) e echo pessoal (fromMe=true) sem gravar PII nem acionar pausa/IA", async () => {
      const r1 = await evoGoPost(
        evoGoReq({
          event: "MESSAGE",
          instance: "inst-go",
          data: {
            key: { id: "go-unk-1", remoteJid: "5511977770002@s.whatsapp.net", fromMe: false },
            pushName: "Amigo",
            message: { conversation: "Bora almoçar?" },
          },
        }),
      );
      expect(r1.status).toBe(200);
      expect(await r1.json()).toEqual({ ok: true, ignored: true, reason: "not_a_crm_lead" });

      const r2 = await evoGoPost(
        evoGoReq({
          event: "MESSAGE",
          instance: "inst-go",
          data: {
            key: { id: "go-unk-2", remoteJid: "5511977770002@s.whatsapp.net", fromMe: true },
            message: { conversation: "Bora sim!" },
          },
        }),
      );
      expect(r2.status).toBe(200);
      expect(await r2.json()).toEqual({ ok: true, ignored: true, reason: "not_a_crm_lead" });

      expect(mocks.inserts.webhook_logs).toHaveLength(0);
      expect(mocks.inserts.contacts).toHaveLength(0);
      expect(mocks.inserts.sessions).toHaveLength(0);
      expect(mocks.inserts.chats_dashboard).toHaveLength(0);
      expect(mocks.inserts.messages).toHaveLength(0);
      expect(mocks.applyHumanAutoPause).not.toHaveBeenCalled();
      expect(mocks.scheduleRealtimeLeadEvaluation).not.toHaveBeenCalled();
      expect(mocks.agentProcessPost).not.toHaveBeenCalled();
    });

    it("WhatsApp Cloud: bloqueia desconhecido em modo pessoal sem gravar contato/sessão/mensagem", async () => {
      const res = await cloudPost(
        cloudReq({
          object: "whatsapp_business_account",
          __parsed: {
            statuses: [],
            messages: [
              {
                phoneNumberId: "phone-cloud-1",
                messageId: "wamid-unk-1",
                remoteJid: "5511977770003@s.whatsapp.net",
                from: "5511977770003",
                pushName: "Desconhecido Cloud",
                type: "text",
                text: "Oi pessoal",
                timestamp: 1700000000,
              },
            ],
          },
        }),
      );
      expect(res.status).toBe(200);
      expect(mocks.inserts.contacts).toHaveLength(0);
      expect(mocks.inserts.sessions).toHaveLength(0);
      expect(mocks.inserts.chats_dashboard).toHaveLength(0);
      expect(mocks.inserts.messages).toHaveLength(0);
      expect(mocks.agentProcessPost).not.toHaveBeenCalled();
    });
  });

  describe("(b) @newsletter e @broadcast ignorados", () => {
    it("ignora @newsletter e @broadcast em Evo v2 e Evo GO sem tocar no banco", async () => {
      const v2News = await evoV2Post(
        evoV2Req({
          event: "messages.upsert",
          instance: "inst-open",
          data: {
            key: { id: "v2-news-1", remoteJid: "120363999999@newsletter", fromMe: false },
            message: { conversation: "Canal notícia" },
          },
        }, "sec-open"),
      );
      expect(await v2News.json()).toEqual({ ok: true, ignored: true, reason: "non_direct_jid" });

      const v2Bc = await evoV2Post(
        evoV2Req({
          event: "messages.upsert",
          instance: "inst-open",
          data: {
            key: { id: "v2-bc-1", remoteJid: "123456@broadcast", fromMe: false },
            message: { conversation: "Lista transmissão" },
          },
        }, "sec-open"),
      );
      expect(await v2Bc.json()).toEqual({ ok: true, ignored: true, reason: "non_direct_jid" });

      const goNews = await evoGoPost(
        evoGoReq({
          event: "MESSAGE",
          instance: "inst-go",
          data: {
            key: { id: "go-news-1", remoteJid: "120363999999@newsletter", fromMe: false },
            message: { conversation: "Canal" },
          },
        }),
      );
      expect(await goNews.json()).toEqual({ ok: true, ignored: true, reason: "non_direct_jid" });

      const goBc = await evoGoPost(
        evoGoReq({
          event: "MESSAGE",
          instance: "inst-go",
          data: {
            key: { id: "go-bc-1", remoteJid: "123456@broadcast", fromMe: false },
            message: { conversation: "Broadcast" },
          },
        }),
      );
      expect(await goBc.json()).toEqual({ ok: true, ignored: true, reason: "non_direct_jid" });

      expect(mocks.inserts.webhook_logs).toHaveLength(0);
      expect(mocks.inserts.chats_dashboard).toHaveLength(0);
      expect(mocks.agentProcessPost).not.toHaveBeenCalled();
    });
  });

  describe("(c) Lead existente passa via @lid, 9º dígito BR e fromMe=true", () => {
    it("permite lead respondendo via @lid (com remoteJidAlt -> grava cache e depois passa sem remoteJidAlt), canonicaliza JID e evita contato duplicado no 9º dígito", async () => {
      db.leads_extraidos.push({
        id: 101,
        client_id: clientId,
        remoteJid: "5511998887766@s.whatsapp.net",
        telefone: "5511998887766",
        nome_negocio: "Clínica Sorriso",
      });

      // 1. Primeira mensagem vem com @lid + remoteJidAlt
      const lidWithAlt = await evoV2Post(
        evoV2Req({
          event: "messages.upsert",
          instance: "inst-v2",
          data: {
            key: {
              id: "v2-lid-1",
              remoteJid: "9988776655@lid",
              remoteJidAlt: "5511998887766@s.whatsapp.net",
              fromMe: false,
            },
            pushName: "Clínica Sorriso",
            message: { conversation: "Quero agendar" },
          },
        }),
      );
      expect(lidWithAlt.status).toBe(200);
      expect((await lidWithAlt.json()).success).toBe(true);
      expect(mocks.inserts.chats_dashboard).toHaveLength(1);
      expect(mocks.inserts.chats_dashboard[0].remote_jid).toBe("5511998887766@s.whatsapp.net");
      expect(mocks.agentProcessPost).toHaveBeenCalledTimes(1);

      // 2. Segunda mensagem via @lid SEM remoteJidAlt (usa cache whatsapp_lid_mappings)
      const lidNoAlt = await evoGoPost(
        evoGoReq({
          event: "MESSAGE",
          instance: "inst-go",
          data: {
            key: {
              id: "go-lid-2",
              remoteJid: "9988776655@lid",
              fromMe: false,
            },
            message: { conversation: "Horário amanhã?" },
          },
        }),
      );
      expect(lidNoAlt.status).toBe(200);
      expect((await lidNoAlt.json()).ok).toBe(true);
      expect(mocks.inserts.chats_dashboard).toHaveLength(2);
      expect(mocks.inserts.chats_dashboard[1].remote_jid).toBe("5511998887766@s.whatsapp.net");
      expect(mocks.agentProcessPost).toHaveBeenCalledTimes(2);

      // 3. Mensagem sem o 9º dígito BR (551198887766) deve passar e reutilizar contato existente (sem duplicar!)
      const nineDigit = await evoV2Post(
        evoV2Req({
          event: "messages.upsert",
          instance: "inst-v2",
          data: {
            key: {
              id: "v2-br8-3",
              remoteJid: "551198887766@s.whatsapp.net",
              fromMe: false,
            },
            message: { conversation: "Confirmando aqui" },
          },
        }),
      );
      expect(nineDigit.status).toBe(200);
      expect(mocks.inserts.contacts).toHaveLength(1);
      expect(mocks.inserts.chats_dashboard).toHaveLength(3);

      // 4. Dono envia fromMe=true pelo celular para o lead -> passa e aciona auto-pausa
      const ownerFromMe = await evoV2Post(
        evoV2Req({
          event: "messages.upsert",
          instance: "inst-v2",
          data: {
            key: {
              id: "v2-fromme-lead",
              remoteJid: "5511998887766@s.whatsapp.net",
              fromMe: true,
            },
            message: { conversation: "Olá, eu assumo por aqui" },
          },
        }),
      );
      expect(ownerFromMe.status).toBe(200);
      expect(mocks.inserts.chats_dashboard).toHaveLength(4);
      expect(mocks.applyHumanAutoPause).toHaveBeenCalledTimes(1);
    });
  });

  describe("(d) Blacklist pessoal bloqueia até no modo open", () => {
    it("bloqueia telefone da blacklist pessoal mesmo com instância em mode=open", async () => {
      db.personal_contact_exclusions.push({
        id: "excl-1",
        client_id: clientId,
        canonical_phone: "5511955551234",
        label: "Família",
      });

      const res = await evoV2Post(
        evoV2Req(
          {
            event: "messages.upsert",
            instance: "inst-open",
            data: {
              key: { id: "v2-bl-1", remoteJid: "5511955551234@s.whatsapp.net", fromMe: false },
              pushName: "Esposa",
              message: { conversation: "Não esquece o pão" },
            },
          },
          "sec-open",
        ),
      );
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ ok: true, ignored: true, reason: "personal_blacklist" });
      expect(mocks.inserts.webhook_logs).toHaveLength(0);
      expect(mocks.inserts.contacts).toHaveLength(0);
      expect(mocks.inserts.chats_dashboard).toHaveLength(0);
      expect(mocks.agentProcessPost).not.toHaveBeenCalled();
    });

    it("não grava webhook_logs com PII para send.message, messages.update e messages.delete de contatos pessoais", async () => {
      const sendPersonal = await evoV2Post(
        evoV2Req({
          event: "send.message",
          instance: "inst-v2",
          data: {
            key: { id: "v2-send-priv", remoteJid: "5511966660000@s.whatsapp.net", fromMe: true },
            message: { conversation: "Conversa privada do dono" },
          },
        }),
      );
      expect(sendPersonal.status).toBe(200);
      expect(await sendPersonal.json()).toMatchObject({ ok: true, ignored: true, reason: "not_a_crm_lead" });

      const updatePersonal = await evoV2Post(
        evoV2Req({
          event: "messages.update",
          instance: "inst-v2",
          data: {
            key: { id: "v2-upd-priv", remoteJid: "5511966660000@s.whatsapp.net", fromMe: false },
            status: "READ",
          },
        }),
      );
      expect(updatePersonal.status).toBe(200);
      expect(await updatePersonal.json()).toMatchObject({ ok: true, ignored: true, reason: "not_a_crm_lead" });

      const deletePersonal = await evoV2Post(
        evoV2Req({
          event: "messages.delete",
          instance: "inst-v2",
          data: {
            key: { id: "v2-del-priv", remoteJid: "5511966660000@s.whatsapp.net", fromMe: false },
          },
        }),
      );
      expect(deletePersonal.status).toBe(200);
      expect(await deletePersonal.json()).toMatchObject({ ok: true, ignored: true, reason: "not_a_crm_lead" });
      expect(mocks.inserts.webhook_logs).toHaveLength(0);

      // Lead do CRM em send.message ainda é aceito e registrado normalmente
      db.leads_extraidos.push({
        id: 202,
        client_id: clientId,
        remoteJid: "5511998887766@s.whatsapp.net",
        nome_negocio: "Lead Permitido",
      });
      const sendLead = await evoV2Post(
        evoV2Req({
          event: "send.message",
          instance: "inst-v2",
          data: {
            key: { id: "v2-send-lead", remoteJid: "5511998887766@s.whatsapp.net", fromMe: true },
            message: { conversation: "Oi lead" },
          },
        }),
      );
      expect(sendLead.status).toBe(200);
      expect(mocks.inserts.webhook_logs).toHaveLength(1);
    });
  });

  describe("(e) Blindagem de sync-avatars e sync-evolution", () => {
    it("sync-avatars em modo pessoal força escopo leads, não chama bulkSyncProfilePics e devolve restrictedToLeads: true", async () => {
      const req = new NextRequest("http://localhost/api/contacts/sync-avatars", {
        method: "POST",
        body: JSON.stringify({ instance: "inst-v2" }),
      });

      const res = await syncAvatarsPost(req);
      const json = await res.json();

      expect(res.status).toBe(200);
      expect(json.success).toBe(true);
      expect(json.restrictedToLeads).toBe(true);
      expect(mocks.bulkSyncProfilePics).not.toHaveBeenCalled();
    });

    it("sync-avatars sem instance força leads quando tenant tem conexão WhatsApp ativa em personal_leads_only", async () => {
      // Primeira conexão retornada por resolvePhotoConnection seria inst-open (se fosse só ela),
      // mas o tenant possui inst-v2 ativa em personal_leads_only.
      db.channel_connections.unshift({
        client_id: clientId,
        instance_name: "inst-open-first",
        provider: "evolution",
        status: "connected",
        agent_id: 1,
        inbound_mode: "open",
        provider_config: {},
      });
      invalidateInstanceInboundModeCache("inst-open-first");

      const req = new NextRequest("http://localhost/api/contacts/sync-avatars", {
        method: "POST",
        body: JSON.stringify({ scope: "contacts" }),
      });

      const res = await syncAvatarsPost(req);
      const json = await res.json();

      expect(res.status).toBe(200);
      expect(json.restrictedToLeads).toBe(true);
      expect(mocks.bulkSyncProfilePics).not.toHaveBeenCalled();
    });

    it("sync-evolution bloqueia número pessoal com 403 e não chama evolution.findMessages", async () => {
      const req = new NextRequest("http://localhost/api/chat/sync-evolution", {
        method: "POST",
        body: JSON.stringify({
          instanceName: "inst-v2",
          remoteJid: "5511966660000@s.whatsapp.net",
        }),
      });

      const res = await syncEvolutionPost(req);
      const json = await res.json();

      expect(res.status).toBe(403);
      expect(json.reason).toBe("not_a_crm_lead");
      expect(mocks.findMessages).not.toHaveBeenCalled();
      expect(mocks.inserts.chats_dashboard).toHaveLength(0);
    });
  });
});
