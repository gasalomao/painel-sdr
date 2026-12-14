// @vitest-environment node
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

type Row = Record<string, unknown>;

const state = vi.hoisted(() => ({
  clientId: "11111111-1111-4111-8111-111111111111",
  isAdmin: false,
  impersonating: false,
  internalSecret: false,
  missingExclusionsTable: false,
  missingInboundModeCol: false,
  tables: {
    channel_connections: [] as Row[],
    personal_contact_exclusions: [] as Row[],
    whatsapp_lid_mappings: [] as Row[],
    leads_extraidos: [] as Row[],
    campaign_targets: [] as Row[],
    campaigns: [] as Row[],
    followup_campaigns: [] as Row[],
    followup_targets: [] as Row[],
    agent_settings: [] as Row[],
    agent_knowledge: [] as Row[],
    agent_stages: [] as Row[],
    sessions: [] as Row[],
    contacts: [] as Row[],
    chats_dashboard: [] as Row[],
    kanban_columns: [] as Row[],
    historico_ia_leads: [] as Row[],
    ai_organizer_config: [] as Row[],
    ai_organizer_runs: [] as Row[],
    app_settings: [] as Row[],
    clients: [] as Row[],
    webhook_logs: [] as Row[],
    appointments: [] as Row[],
    whatsapp_warmup_configs: [] as Row[],
    campaign_logs: [] as Row[],
    followup_logs: [] as Row[],
  } as Record<string, Row[]>,
  rpcCalls: [] as Array<{ fn: string; params: Record<string, unknown> }>,
  agentFollowupClaimRow: null as Row | null,
  sentMessages: [] as Array<{ jid: string; text: string; instance?: string }>,
  llmCalls: 0,
  evoSetSettingsCalls: [] as Array<{ instance?: string; overrides?: Record<string, unknown> }>,
  evoGoAdvancedCalls: [] as Array<{ url: string; body: Record<string, unknown> }>,
}));

function matchRow(row: Row, filters: Array<{ op: string; col: string; val: unknown }>): boolean {
  for (const f of filters) {
    const v = row[f.col];
    if (f.op === "eq") {
      if (v !== f.val) return false;
    } else if (f.op === "neq") {
      if (v === f.val) return false;
    } else if (f.op === "in") {
      if (!Array.isArray(f.val) || !f.val.includes(v)) return false;
    } else if (f.op === "is") {
      if (f.val === null && v !== null && v !== undefined) return false;
      if (f.val !== null && v !== f.val) return false;
    } else if (f.op === "not_is") {
      if (v === null || v === undefined) return false;
    } else if (f.op === "ilike") {
      const needle = String(f.val || "").replace(/%/g, "").toLowerCase();
      if (!String(v || "").toLowerCase().includes(needle)) return false;
    } else if (f.op === "lte") {
      if (v == null || String(v) > String(f.val)) return false;
    } else if (f.op === "gte") {
      if (v == null || String(v) < String(f.val)) return false;
    } else if (f.op === "gt") {
      if (v == null || String(v) <= String(f.val)) return false;
    } else if (f.op === "lt") {
      if (v == null || String(v) >= String(f.val)) return false;
    }
  }
  return true;
}

function makeQuery(table: string) {
  const filters: Array<{ op: string; col: string; val: unknown }> = [];
  let op: "select" | "insert" | "update" | "upsert" | "delete" = "select";
  let selectCols = "*";
  let selectHead = false;
  let payload: unknown = null;
  let onConflictCols: string[] = [];
  let orderCol: string | null = null;
  let orderAsc = true;
  let limitN: number | null = null;
  let wantSingle = false;

  const exec = async (): Promise<{ data: unknown; error: { code?: string; message: string } | null; count?: number }> => {
    if (table === "personal_contact_exclusions" && state.missingExclusionsTable) {
      return {
        data: null,
        error: { code: "42P01", message: 'relation "personal_contact_exclusions" does not exist' },
      };
    }
    if (
      table === "channel_connections" &&
      state.missingInboundModeCol &&
      ((op === "select" && selectCols.includes("inbound_mode")) ||
        ((op === "update" || op === "upsert") &&
          payload &&
          typeof payload === "object" &&
          "inbound_mode" in (payload as Row)))
    ) {
      return {
        data: null,
        error: { code: "42703", message: 'column "inbound_mode" does not exist' },
      };
    }

    const rows = state.tables[table] || (state.tables[table] = []);

    if (op === "select") {
      let matched = rows.filter((r) => matchRow(r, filters)).map((r) => ({ ...r }));
      if (orderCol) {
        matched.sort((a, b) => {
          const av = String(a[orderCol!] ?? "");
          const bv = String(b[orderCol!] ?? "");
          return orderAsc ? av.localeCompare(bv) : bv.localeCompare(av);
        });
      }
      const total = matched.length;
      if (limitN !== null) matched = matched.slice(0, limitN);
      if (selectHead) {
        return { data: null, error: null, count: total };
      }
      if (wantSingle) {
        return { data: matched[0] ?? null, error: null };
      }
      return { data: matched, error: null };
    }

    if (op === "insert") {
      const items = (Array.isArray(payload) ? payload : [payload]) as Row[];
      const inserted: Row[] = [];
      for (const item of items) {
        const copy: Row = {
          id: item.id ?? `${table}-${rows.length + 1}`,
          created_at: item.created_at ?? new Date().toISOString(),
          ...item,
        };
        rows.push(copy);
        inserted.push({ ...copy });
      }
      return { data: wantSingle ? inserted[0] ?? null : inserted, error: null };
    }

    if (op === "update") {
      const patch = payload as Row;
      const updated: Row[] = [];
      for (const r of rows) {
        if (matchRow(r, filters)) {
          Object.assign(r, patch);
          updated.push({ ...r });
        }
      }
      return { data: wantSingle ? updated[0] ?? null : updated, error: null };
    }

    if (op === "upsert") {
      const items = (Array.isArray(payload) ? payload : [payload]) as Row[];
      const result: Row[] = [];
      for (const item of items) {
        const idx =
          onConflictCols.length > 0
            ? rows.findIndex((r) => onConflictCols.every((c) => r[c] === item[c]))
            : -1;
        if (idx >= 0) {
          Object.assign(rows[idx], item);
          result.push({ ...rows[idx] });
        } else {
          const copy: Row = {
            id: item.id ?? `00000000-0000-4000-8000-${String(rows.length + 1).padStart(12, "0")}`,
            created_at: item.created_at ?? new Date().toISOString(),
            ...item,
          };
          rows.push(copy);
          result.push({ ...copy });
        }
      }
      return { data: wantSingle ? result[0] ?? null : result, error: null };
    }

    if (op === "delete") {
      const kept: Row[] = [];
      const removed: Row[] = [];
      for (const r of rows) {
        if (matchRow(r, filters)) {
          removed.push({ ...r });
        } else {
          kept.push(r);
        }
      }
      state.tables[table] = kept;
      return { data: wantSingle ? removed[0] ?? null : removed, error: null };
    }

    return { data: null, error: null };
  };

  const chain: Record<string, unknown> = {
    select: (cols = "*", opts?: { count?: string; head?: boolean }) => {
      if (op === "select") selectCols = cols;
      if (opts?.head) selectHead = true;
      return chain;
    },
    insert: (p: unknown) => {
      op = "insert";
      payload = p;
      return chain;
    },
    update: (p: unknown) => {
      op = "update";
      payload = p;
      return chain;
    },
    upsert: (p: unknown, opts?: { onConflict?: string }) => {
      op = "upsert";
      payload = p;
      onConflictCols = opts?.onConflict ? opts.onConflict.split(",").map((s) => s.trim()) : [];
      return chain;
    },
    delete: () => {
      op = "delete";
      return chain;
    },
    eq: (col: string, val: unknown) => {
      filters.push({ op: "eq", col, val });
      return chain;
    },
    neq: (col: string, val: unknown) => {
      filters.push({ op: "neq", col, val });
      return chain;
    },
    in: (col: string, val: unknown) => {
      filters.push({ op: "in", col, val });
      return chain;
    },
    is: (col: string, val: unknown) => {
      filters.push({ op: "is", col, val });
      return chain;
    },
    not: (col: string, opName: string, val: unknown) => {
      if (opName === "is" && val === null) {
        filters.push({ op: "not_is", col, val });
      }
      return chain;
    },
    ilike: (col: string, val: unknown) => {
      filters.push({ op: "ilike", col, val });
      return chain;
    },
    lte: (col: string, val: unknown) => {
      filters.push({ op: "lte", col, val });
      return chain;
    },
    gte: (col: string, val: unknown) => {
      filters.push({ op: "gte", col, val });
      return chain;
    },
    gt: (col: string, val: unknown) => {
      filters.push({ op: "gt", col, val });
      return chain;
    },
    lt: (col: string, val: unknown) => {
      filters.push({ op: "lt", col, val });
      return chain;
    },
    or: () => chain,
    order: (col: string, opts?: { ascending?: boolean }) => {
      orderCol = col;
      orderAsc = opts?.ascending !== false;
      return chain;
    },
    limit: (n: number) => {
      limitN = n;
      return chain;
    },
    range: () => chain,
    maybeSingle: () => {
      wantSingle = true;
      return exec();
    },
    single: () => {
      wantSingle = true;
      return exec();
    },
    then: (onFulfilled: (v: unknown) => unknown, onRejected?: (e: unknown) => unknown) =>
      exec().then(onFulfilled, onRejected),
  };

  return chain;
}

vi.mock("@/lib/supabase_admin", () => ({
  supabaseAdmin: {
    from: (table: string) => makeQuery(table),
    rpc: vi.fn(async (fn: string, params: Record<string, unknown>) => {
      state.rpcCalls.push({ fn, params });
      if (fn === "claim_agent_followup") {
        const row = state.agentFollowupClaimRow;
        state.agentFollowupClaimRow = null;
        return { data: row ? [row] : [], error: null };
      }
      if (fn === "release_agent_followup") {
        return { data: true, error: null };
      }
      return { data: null, error: null };
    }),
  },
}));

vi.mock("@/lib/tenant", () => ({
  requireClientId: vi.fn(async () => ({
    ok: true,
    clientId: state.clientId,
    isAdmin: state.isAdmin,
    impersonating: state.impersonating,
    claims: {
      features: {
        organizador: true,
        whatsapp: true,
        agente: true,
      },
    },
  })),
  isInstanceOwnedByClient: vi.fn(async () => true),
}));

vi.mock("@/lib/internal-auth", () => ({
  hasInternalSecret: vi.fn(() => state.internalSecret),
  getInternalSecret: vi.fn(() => "internal-secret"),
  INTERNAL_SECRET_HEADER: "x-internal-secret",
}));

vi.mock("@/lib/saas-limits", () => ({
  checkTenantRateLimit: vi.fn(() => ({ allowed: true })),
  isClientActiveCached: vi.fn(async () => true),
  isClientAdminCached: vi.fn(async () => state.isAdmin),
  requireFeatureAccess: vi.fn(() => null),
  assertTenantCanCreateAgent: vi.fn(async () => null),
  assertTenantCanCreateInstance: vi.fn(async () => null),
  getTenantSaasLimits: vi.fn(async () => ({ max_agents: 10, max_instances: 10 })),
  recordTenantUsageDelta: vi.fn(async () => undefined),
}));

vi.mock("@/lib/ai-quota-guard", () => ({
  guardTenantAiQuota: vi.fn(async () => ({ allowed: true })),
}));

vi.mock("@/lib/ai-keys", () => ({
  getAiKeys: vi.fn(async () => ({
    gemini: "gem-key",
    openrouter: "",
    nvidia: "",
    defaultAiModel: "gemini-2.5-flash",
  })),
}));

vi.mock("@/lib/ai-provider", () => ({
  providerDisplayName: vi.fn(() => "Google"),
  providerOf: vi.fn(() => "gemini"),
  parseModelRef: vi.fn((m: string) => ({ provider: "gemini", model: m })),
  generateText: vi.fn(async () => {
    state.llmCalls++;
    return {
      text: "[]",
      modelUsed: "gemini-2.5-flash",
      provider: "gemini",
      usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
    };
  }),
  startAiChat: vi.fn(async () => {
    state.llmCalls++;
    throw new Error("LLM não deveria ser chamado");
  }),
  addAiUsage: vi.fn(),
  aiUsageFromError: vi.fn(() => null),
  prependAiErrorUsage: vi.fn(),
  AiEmptyResponseError: class extends Error {},
}));

vi.mock("@/lib/evolution", () => ({
  getEvolutionConfig: vi.fn(async () => ({ url: "http://evo.local", apiKey: "k", instance: "default" })),
  evolution: {
    setSettings: vi.fn(async (instance?: string, overrides?: Record<string, unknown>) => {
      state.evoSetSettingsCalls.push({ instance, overrides });
      return { ok: true };
    }),
    ensureInstanceConfigured: vi.fn(async () => ({ qrcode: { base64: "qr" } })),
    setWebhook: vi.fn(async () => ({ ok: true })),
  },
}));

vi.mock("@/lib/providers/evolution-go", () => ({
  getEvolutionGoServerConfig: vi.fn(async () => ({ url: "http://evogo.local", key: "go-srv-key" })),
}));

vi.mock("@/lib/channel", () => ({
  sendMessage: vi.fn(async (jid: string, text: string, instance?: string) => {
    state.sentMessages.push({ jid, text, instance });
    return { ok: true, messageId: "msg-1" };
  }),
  sendMedia: vi.fn(async () => ({ ok: true, messageId: "media-1" })),
  sendPresence: vi.fn(async () => true),
  getStatus: vi.fn(async () => ({ state: "close", data: null })),
  invalidateChannelCache: vi.fn(),
  checkWhatsAppNumbersDetailed: vi.fn(async () => ({})),
  getChannelFamily: vi.fn((provider?: string | null) =>
    String(provider || "").trim().toLowerCase().startsWith("instagram") ? "instagram" : "whatsapp",
  ),
}));

vi.mock("@/lib/agent-config-cache", () => ({
  invalidateAgentConfigCache: vi.fn(),
  getCachedAgentStaticBundle: vi.fn(async () => ({
    agentConfig: { id: 1, name: "Agente", is_active: true, disable_groups: true, options: {} },
    leadStages: [],
  })),
}));

vi.mock("@/lib/proxy-pool", () => ({
  buildSafeProxySummary: vi.fn(() => null),
  ensureProxyForInstance: vi.fn(async () => null),
  hasAvailablePoolProxies: vi.fn(async () => false),
  recordInstanceProxyStrike: vi.fn(async () => null),
  retireInstanceProxyAsUsed: vi.fn(async () => null),
}));

import {
  invalidateExclusionCache,
  invalidateInstanceInboundModeCache,
} from "@/lib/personal-mode";

const TENANT_A = "11111111-1111-4111-8111-111111111111";
const TENANT_B = "22222222-2222-4222-8222-222222222222";

function resetState() {
  state.clientId = TENANT_A;
  state.isAdmin = false;
  state.impersonating = false;
  state.internalSecret = false;
  state.missingExclusionsTable = false;
  state.missingInboundModeCol = false;
  for (const key of Object.keys(state.tables)) {
    state.tables[key] = [];
  }
  state.rpcCalls = [];
  state.agentFollowupClaimRow = null;
  state.sentMessages = [];
  state.llmCalls = 0;
  state.evoSetSettingsCalls = [];
  state.evoGoAdvancedCalls = [];
  invalidateExclusionCache(TENANT_A);
  invalidateExclusionCache(TENANT_B);
  invalidateInstanceInboundModeCache("chip-pessoal");
  invalidateInstanceInboundModeCache("chip-aberto");
}

describe("Personal Mode — Workers & APIs", () => {
  beforeAll(async () => {
    await import("@/app/api/agent/process/route");
  }, 120_000);

  beforeEach(() => {
    resetState();
    vi.clearAllMocks();
  });

  it("(a) /api/agent/process barra blacklist e not_a_crm_lead antes de LLM ou gravação", async () => {
    state.internalSecret = true;
    state.tables.channel_connections.push({
      id: "cc-1",
      client_id: TENANT_A,
      instance_name: "chip-pessoal",
      provider: "evolution",
      inbound_mode: "personal_leads_only",
      agent_id: 1,
    });
    state.tables.personal_contact_exclusions.push({
      id: "ex-1",
      client_id: TENANT_A,
      canonical_phone: "5511999990001",
      label: "Família",
    });
    state.tables.leads_extraidos.push({
      id: 99,
      client_id: TENANT_A,
      remoteJid: "5511999990001@s.whatsapp.net",
      nome_negocio: "Contato Pessoal",
    });

    const { POST } = await import("@/app/api/agent/process/route");

    // 1. Bloqueio por blacklist pessoal (mesmo se existir algo parecido)
    const resBlacklisted = await POST(
      new NextRequest("http://localhost/api/agent/process", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          instanceName: "chip-pessoal",
          remoteJid: "5511999990001@s.whatsapp.net",
          text: "Oi!",
        }),
      }),
    );
    expect(resBlacklisted.status).toBe(200);
    const jsonBlack = await resBlacklisted.json();
    expect(jsonBlack).toEqual({ ok: true, skipped: true, reason: "personal_blacklist" });
    expect(state.llmCalls).toBe(0);
    expect(state.tables.webhook_logs).toHaveLength(0);

    // 2. Bloqueio por not_a_crm_lead em instância personal_leads_only
    const resUnknown = await POST(
      new NextRequest("http://localhost/api/agent/process", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          instanceName: "chip-pessoal",
          remoteJid: "5511988887777@s.whatsapp.net",
          text: "Oi tudo bem?",
        }),
      }),
    );
    expect(resUnknown.status).toBe(200);
    const jsonUnknown = await resUnknown.json();
    expect(jsonUnknown).toEqual({ ok: true, skipped: true, reason: "not_a_crm_lead" });
    expect(state.llmCalls).toBe(0);
    expect(state.tables.webhook_logs).toHaveLength(0);
  });

  it("(b) ai-organize e organizer-realtime não criam Lead Via Chat em instância personal_leads_only", async () => {
    state.internalSecret = true;
    state.tables.channel_connections.push({
      id: "cc-p",
      client_id: TENANT_A,
      instance_name: "chip-pessoal",
      provider: "evolution",
      inbound_mode: "personal_leads_only",
    });
    state.tables.kanban_columns.push(
      { client_id: TENANT_A, status_key: "primeiro_contato", label: "Primeiro Contato", order_index: 0 },
      { client_id: TENANT_A, status_key: "interessado", label: "Interessado", order_index: 1 },
    );
    // Contato pessoal desconhecido (não está no CRM)
    state.tables.chats_dashboard.push({
      id: 1,
      client_id: TENANT_A,
      instance_name: "chip-pessoal",
      remote_jid: "5511977771111@s.whatsapp.net",
      content: "E aí mano, bora almoçar?",
      sender_type: "customer",
      is_from_me: false,
      created_at: new Date().toISOString(),
    });
    // Lead real do CRM (deve continuar sendo atualizado se não estiver na blacklist)
    state.tables.leads_extraidos.push({
      id: 50,
      client_id: TENANT_A,
      remoteJid: "5511966662222@s.whatsapp.net",
      nome_negocio: "Clínica Alpha",
      status: "primeiro_contato",
    });
    state.tables.chats_dashboard.push({
      id: 2,
      client_id: TENANT_A,
      instance_name: "chip-pessoal",
      remote_jid: "5511966662222@s.whatsapp.net",
      content: "Oi, quero saber mais sobre o serviço.",
      sender_type: "customer",
      is_from_me: false,
      created_at: new Date().toISOString(),
    });

    const { generateText } = await import("@/lib/ai-provider");
    vi.mocked(generateText).mockResolvedValueOnce({
      text: JSON.stringify([
        {
          jid: "5511977771111@s.whatsapp.net",
          status: "interessado",
          razao: "Injetado",
          resumo: "Não deve ser criado",
        },
        {
          jid: "5511966662222@s.whatsapp.net",
          status: "interessado",
          razao: "Pediu orçamento",
          resumo: "Interessado",
        },
      ]),
      modelUsed: "gemini-2.5-flash",
      provider: "gemini",
      usage: { promptTokens: 10, completionTokens: 10, totalTokens: 20 },
    } as never);

    const { POST: organizePost } = await import("@/app/api/ai-organize/route");
    const orgRes = await organizePost(
      new NextRequest("http://localhost/api/ai-organize", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ clientId: TENANT_A }),
      }),
    );
    expect(orgRes.status).toBe(200);

    // O contato pessoal nunca virou "Lead Via Chat"
    const createdPersonal = state.tables.leads_extraidos.find(
      (l) => l.remoteJid === "5511977771111@s.whatsapp.net",
    );
    expect(createdPersonal).toBeUndefined();
    // O lead existente no CRM foi atualizado
    const existingLead = state.tables.leads_extraidos.find(
      (l) => l.remoteJid === "5511966662222@s.whatsapp.net",
    );
    expect(existingLead?.status).toBe("interessado");

    // organizer-realtime: promoteLeadBySystemSignal também não promove/cria Lead (...) fora do CRM
    const { promoteLeadBySystemSignal } = await import("@/lib/organizer-realtime");
    const promoted = await promoteLeadBySystemSignal({
      clientId: TENANT_A,
      instanceName: "chip-pessoal",
      remoteJid: "5511977771111@s.whatsapp.net",
      signal: "calendar_scheduled",
      reason: "Reunião",
    });
    expect(promoted).toEqual({ moved: false, newStatus: null });
    expect(
      state.tables.leads_extraidos.find((l) => l.remoteJid === "5511977771111@s.whatsapp.net"),
    ).toBeUndefined();
  });

  it("(c) campaign-worker pula telefone na blacklist pessoal com status failed", async () => {
    state.tables.channel_connections.push({
      id: "cc-open",
      client_id: TENANT_A,
      instance_name: "chip-aberto",
      provider: "evolution",
      status: "open",
      inbound_mode: "open",
    });
    state.tables.personal_contact_exclusions.push({
      id: "ex-camp",
      client_id: TENANT_A,
      canonical_phone: "5511955554444",
      label: "Sócio",
    });
    state.tables.campaigns.push({
      id: "camp-1",
      client_id: TENANT_A,
      name: "Campanha Teste",
      instance_name: "chip-aberto",
      status: "running",
      allowed_start_hour: 0,
      allowed_end_hour: 24,
      min_interval_seconds: 5,
      updated_at: new Date(Date.now() - 60_000).toISOString(),
      failed_count: 0,
      skipped_count: 0,
      sent_count: 0,
    });
    state.tables.campaign_targets.push({
      id: "tgt-1",
      campaign_id: "camp-1",
      client_id: TENANT_A,
      remote_jid: "5511955554444@s.whatsapp.net",
      nome_negocio: "Sócio",
      status: "pending",
      attempts: 0,
      priority: 0,
    });

    const { processNextTarget } = await import("@/lib/campaign-worker");
    const outcome = await processNextTarget("camp-1");
    expect(outcome).toBe("continue");
    expect(state.sentMessages).toHaveLength(0);
    expect(state.tables.campaign_targets[0].status).toBe("failed");
    expect(state.tables.campaign_targets[0].error_message).toBe(
      "Bloqueado na lista de exceções pessoais",
    );
  });

  it("(d) followup-worker e agent-followup-worker pulam contatos bloqueados", async () => {
    state.tables.channel_connections.push({
      id: "cc-fup",
      client_id: TENANT_A,
      instance_name: "chip-pessoal",
      provider: "evolution",
      status: "open",
      inbound_mode: "personal_leads_only",
      agent_id: 1,
    });
    state.tables.personal_contact_exclusions.push({
      id: "ex-fup",
      client_id: TENANT_A,
      canonical_phone: "5511944443333",
      label: "Irmão",
    });
    state.tables.followup_campaigns.push({
      id: "fup-1",
      client_id: TENANT_A,
      name: "FUP Teste",
      instance_name: "chip-pessoal",
      status: "active",
      ai_enabled: false,
      steps: [{ day_offset: 1, template: "Oi!" }],
      allowed_start_hour: 0,
      allowed_end_hour: 24,
      min_interval_seconds: 1,
      max_interval_seconds: 2,
      auto_execute: true,
    });
    state.tables.followup_targets.push({
      id: "ftgt-1",
      followup_campaign_id: "fup-1",
      client_id: TENANT_A,
      remote_jid: "5511944443333@s.whatsapp.net",
      current_step: 0,
      status: "pending",
      next_send_at: null,
    });

    const { tickCampaign } = await import("@/lib/followup-worker");
    const fupRes = await tickCampaign("fup-1", TENANT_A);
    expect(fupRes.ok).toBe(true);
    expect(state.sentMessages).toHaveLength(0);
    expect(state.tables.followup_targets[0].status).toBe("skipped");
    expect(String(state.tables.followup_targets[0].error_message)).toContain("exceções pessoais");

    // agent-followup-worker: not_a_crm_lead em instância personal_leads_only
    process.env.AGENT_FOLLOWUP_WORKER_ENABLED = "true";
    state.agentFollowupClaimRow = {
      id: 77,
      client_id: TENANT_A,
      agent_id: 1,
      remote_jid: "5511933332222@s.whatsapp.net",
      instance_name: "chip-pessoal",
      current_step: 1,
      claim_id: "claim-77",
      lead_id: null,
    };

    const { runFollowUpWorker } = await import("@/workers/agent-followup-worker");
    await runFollowUpWorker();
    expect(state.sentMessages).toHaveLength(0);
    const releaseCall = state.rpcCalls.find((c) => c.fn === "release_agent_followup");
    expect(releaseCall?.params.p_status).toBe("cancelled");
    expect(String(releaseCall?.params.p_error)).toContain("não é lead do CRM");
  });

  it("(e) GET/POST/DELETE /api/personal-exclusions valida tenant, batch parsing e fail-safe 42P01", async () => {
    const { GET, POST, DELETE } = await import("@/app/api/personal-exclusions/route");

    // Fail-safe 42P01 no GET
    state.missingExclusionsTable = true;
    const missingGet = await GET(new NextRequest("http://localhost/api/personal-exclusions"));
    expect(missingGet.status).toBe(200);
    expect(await missingGet.json()).toEqual({ ok: true, items: [], migrationRequired: true });

    state.missingExclusionsTable = false;

    // POST em lote normaliza dígitos BR e deduplica
    const postRes = await POST(
      new NextRequest("http://localhost/api/personal-exclusions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          phones: "(11) 98888-1111, +55 11 98888-1111\n21 97777-2222",
          label: "Família",
        }),
      }),
    );
    expect(postRes.status).toBe(200);
    const postJson = await postRes.json();
    expect(postJson.ok).toBe(true);
    expect(postJson.added).toBe(2);
    expect(postJson.items).toHaveLength(2);
    expect(state.tables.personal_contact_exclusions).toHaveLength(2);

    // Segundo POST adiciona novo número mas retorna a lista completa do tenant (sem apagar os pré-existentes)
    const postRes2 = await POST(
      new NextRequest("http://localhost/api/personal-exclusions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          phones: "11955554444",
          label: "Amigo",
        }),
      }),
    );
    expect(postRes2.status).toBe(200);
    const postJson2 = await postRes2.json();
    expect(postJson2.ok).toBe(true);
    expect(postJson2.added).toBe(1);
    expect(postJson2.items).toHaveLength(3);
    expect(state.tables.personal_contact_exclusions).toHaveLength(3);

    // Registro de outro tenant não vaza no GET nem pode ser deletado pelo TENANT_A
    state.tables.personal_contact_exclusions.push({
      id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      client_id: TENANT_B,
      canonical_phone: "5531966663333",
      label: "Outro",
      created_at: new Date().toISOString(),
    });

    const getRes = await GET(new NextRequest("http://localhost/api/personal-exclusions"));
    const getJson = await getRes.json();
    expect(getJson.items).toHaveLength(3);
    expect(getJson.items.every((i: Row) => i.canonical_phone !== "5531966663333")).toBe(true);

    const crossDelete = await DELETE(
      new NextRequest(
        "http://localhost/api/personal-exclusions?id=aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        { method: "DELETE" },
      ),
    );
    expect(crossDelete.status).toBe(200);
    // O registro do TENANT_B continua intacto
    expect(
      state.tables.personal_contact_exclusions.some(
        (r) => r.id === "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      ),
    ).toBe(true);

    // Remoção legítima por ?phone= do próprio tenant
    const ownDelete = await DELETE(
      new NextRequest("http://localhost/api/personal-exclusions?phone=21977772222", {
        method: "DELETE",
      }),
    );
    expect(ownDelete.status).toBe(200);
    expect(
      state.tables.personal_contact_exclusions.some((r) => r.canonical_phone === "5521977772222"),
    ).toBe(false);
  });

  it("(f) PATCH /api/instances e PATCH /api/agent/settings alternam inbound_mode e sincronizam provider", async () => {
    state.tables.agent_settings.push({
      id: 10,
      client_id: TENANT_A,
      name: "Agente 10",
      options: {},
    });
    state.tables.channel_connections.push({
      id: "cc-10",
      client_id: TENANT_A,
      instance_name: "chip-aberto",
      provider: "evolution",
      status: "open",
      agent_id: 10,
      inbound_mode: "open",
      provider_config: {},
    });

    const { PATCH: patchInstance } = await import("@/app/api/instances/route");
    const instRes = await patchInstance(
      new NextRequest("http://localhost/api/instances", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          instance_name: "chip-aberto",
          inbound_mode: "personal_leads_only",
        }),
      }),
    );
    expect(instRes.status).toBe(200);
    const instJson = await instRes.json();
    expect(instJson.ok).toBe(true);
    expect(instJson.providerSynced).toBe(true);
    expect(instJson.instance.inbound_mode).toBe("personal_leads_only");
    expect(instJson.instance.is_personal_mode).toBe(true);
    expect(state.evoSetSettingsCalls.at(-1)?.overrides).toMatchObject({
      alwaysOnline: false,
      readMessages: false,
      rejectCall: false,
      groupsIgnore: true,
    });

    // PATCH /api/agent/settings section: channel_settings volta para "open"
    const { PATCH: patchSettings, GET: getSettings } = await import("@/app/api/agent/settings/route");
    const settingsRes = await patchSettings(
      new NextRequest("http://localhost/api/agent/settings", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          agent_id: 10,
          section: "channel_settings",
          inbound_mode: "open",
          channel_settings: { whatsapp_enabled: true },
        }),
      }),
    );
    expect(settingsRes.status).toBe(200);
    expect(state.tables.channel_connections[0].inbound_mode).toBe("open");
    expect(state.evoSetSettingsCalls.at(-1)?.overrides).toMatchObject({
      rejectCall: true,
    });

    const getRes = await getSettings(
      new NextRequest("http://localhost/api/agent/settings?agent_id=10"),
    );
    expect(getRes.status).toBe(200);
    const getJson = await getRes.json();
    expect(getJson.vinculoInboundMode).toBe("open");
    expect(getJson.personalExclusionsCount).toBe(0);

    // 409 se coluna inbound_mode faltar no DB
    state.missingInboundModeCol = true;
    const missingColRes = await patchInstance(
      new NextRequest("http://localhost/api/instances", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          instance_name: "chip-aberto",
          inbound_mode: "personal_leads_only",
        }),
      }),
    );
    expect(missingColRes.status).toBe(409);
  });

  it("(g) autonomous-worker-engine, /api/whatsapp connect e whatsapp-hotswap respeitam modo pessoal e blacklist", async () => {
    state.tables.personal_contact_exclusions.push({
      id: "ex-site",
      client_id: TENANT_A,
      canonical_phone: "5511922221111",
      label: "Pessoal",
    });
    state.tables.channel_connections.push(
      {
        id: "cc-site",
        client_id: TENANT_A,
        instance_name: "chip-pessoal",
        provider: "evolution",
        status: "close",
        agent_id: 10,
        inbound_mode: "personal_leads_only",
        provider_config: {},
      },
      {
        id: "cc-estepe",
        client_id: TENANT_A,
        instance_name: "chip-estepe",
        provider: "evolution",
        status: "open",
        agent_id: null,
        inbound_mode: "open",
        provider_config: {},
      },
    );
    state.tables.leads_extraidos.push({
      id: 301,
      client_id: TENANT_A,
      remoteJid: "5511922221111@s.whatsapp.net",
      nome_negocio: "Lead Bloqueado",
      previa_status: "PREVIA_PRONTA",
      link_previa: "https://preview.example.com",
      business_details: {},
    });

    const { sendPingActiveMessage, deliverApprovedPreviewToLead } = await import(
      "@/lib/sites/autonomous-worker-engine"
    );
    const pingSent = await sendPingActiveMessage(state.tables.leads_extraidos[0]);
    expect(pingSent).toBe(false);
    const deliverRes = await deliverApprovedPreviewToLead({
      leadId: 301,
      clientId: TENANT_A,
      mode: "ping",
    });
    expect(deliverRes.ok).toBe(false);
    expect(state.sentMessages).toHaveLength(0);
    expect(state.tables.chats_dashboard).toHaveLength(0);

    const { POST: whatsappConnect } = await import("@/app/api/whatsapp/route");
    const connRes = await whatsappConnect(
      new NextRequest("http://localhost/api/whatsapp", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "connect", instanceName: "chip-pessoal" }),
      }),
    );
    expect(connRes.status).toBe(200);
    expect(state.evoSetSettingsCalls.at(-1)?.overrides).toMatchObject({
      alwaysOnline: false,
      readMessages: false,
      rejectCall: false,
      groupsIgnore: true,
    });

    const { hotswapBannedInstance } = await import("@/lib/whatsapp-hotswap");
    const swap = await hotswapBannedInstance({
      clientId: TENANT_A,
      oldInstanceName: "chip-pessoal",
      newInstanceName: "chip-estepe",
    });
    expect(swap.ok).toBe(true);
    const destConn = state.tables.channel_connections.find(
      (c) => c.instance_name === "chip-estepe",
    );
    expect(destConn?.inbound_mode).toBe("personal_leads_only");
  });
});
