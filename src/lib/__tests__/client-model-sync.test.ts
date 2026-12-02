// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

type Row = Record<string, any>;

const state = vi.hoisted(() => ({
  tables: {
    clients: [] as Row[],
    agent_settings: [] as Row[],
    agent_stages: [] as Row[],
    agent_knowledge: [] as Row[],
    campaigns: [] as Row[],
    followup_campaigns: [] as Row[],
    automations: [] as Row[],
    ai_organizer_config: [] as Row[],
    dashboard_tasks: [] as Row[],
    leads_extraidos: [] as Row[],
    webhook_logs: [] as Row[],
  } as Record<string, Row[]>,
  touchedTables: new Set<string>(),
  writesByTable: {} as Record<string, Array<{ op: string; payload: any; filters: Array<[string, any]> }>>,
  clientSelectCount: 0,
  dbErrorOnTable: null as string | null,
  authCtx: {
    ok: true as const,
    clientId: "tenant-1",
    isAdmin: false,
    impersonating: false,
    claims: {
      clientId: "tenant-1",
      actorId: "tenant-1",
      email: "user@tenant.test",
      name: "Cliente",
      isAdmin: false,
      impersonating: false,
      features: { agente: true, followup: true },
      sessionId: "sess-1",
    },
  },
  isAdminRequest: vi.fn(async () => true),
  verifySession: vi.fn(),
  isSessionLiveStrict: vi.fn(async () => true),
  generateText: vi.fn(async () => ({ text: "Tarefa gerada com sucesso", modelUsed: "mock", provider: "nvidia" })),
  invalidateAgentConfigCache: vi.fn(),
  invalidateClientStatusCache: vi.fn(),
  invalidateTenantLimitsCache: vi.fn(),
  logAdminAudit: vi.fn(async () => {}),
  revokeAllClientSessions: vi.fn(async () => {}),
}));

function matchesFilters(row: Row, filters: Array<[string, any]>): boolean {
  return filters.every(([k, v]) => row[k] === v);
}

vi.mock("@/lib/supabase_admin", () => {
  const from = vi.fn((table: string) => {
    state.touchedTables.add(table);
    let op: "select" | "update" | "insert" | "delete" = "select";
    let payload: any = null;
    const filters: Array<[string, any]> = [];

    const execute = () => {
      if (state.dbErrorOnTable === table) {
        return { data: null, error: { message: `Simulated DB error on ${table}` } };
      }

      const rows = state.tables[table] || [];

      if (op === "select") {
        if (table === "clients") state.clientSelectCount += 1;
        return { data: rows.filter((r) => matchesFilters(r, filters)).map((r) => ({ ...r })), error: null };
      }

      if (op === "update") {
        if (!state.writesByTable[table]) state.writesByTable[table] = [];
        state.writesByTable[table].push({ op, payload: { ...payload }, filters: [...filters] });
        const matched: Row[] = [];
        state.tables[table] = rows.map((r) => {
          if (matchesFilters(r, filters)) {
            const next = { ...r, ...payload };
            matched.push({ ...next });
            return next;
          }
          return r;
        });
        return { data: matched, error: null };
      }

      if (op === "insert") {
        if (!state.writesByTable[table]) state.writesByTable[table] = [];
        state.writesByTable[table].push({ op, payload, filters: [...filters] });
        const inserted = Array.isArray(payload) ? payload : [{ id: `ins-${rows.length + 1}`, ...payload }];
        if (!state.tables[table]) state.tables[table] = [];
        state.tables[table].push(...inserted);
        return { data: inserted, error: null };
      }

      if (op === "delete") {
        if (!state.writesByTable[table]) state.writesByTable[table] = [];
        state.writesByTable[table].push({ op, payload: null, filters: [...filters] });
        const matched = rows.filter((r) => matchesFilters(r, filters));
        state.tables[table] = rows.filter((r) => !matchesFilters(r, filters));
        return { data: matched, error: null };
      }

      return { data: [], error: null };
    };

    const builder: any = {
      select: () => builder,
      update: (p: any) => {
        op = "update";
        payload = p;
        return builder;
      },
      insert: (p: any) => {
        op = "insert";
        payload = p;
        return builder;
      },
      delete: () => {
        op = "delete";
        return builder;
      },
      eq: (col: string, val: any) => {
        filters.push([col, val]);
        return builder;
      },
      neq: () => builder,
      in: () => builder,
      is: () => builder,
      gte: () => builder,
      gt: () => builder,
      lt: () => builder,
      order: () => builder,
      limit: () => builder,
      single: async () => {
        const res = execute();
        if (res.error) return res;
        const first = Array.isArray(res.data) ? res.data[0] ?? null : res.data;
        return { data: first, error: first ? null : { message: "Not found" } };
      },
      maybeSingle: async () => {
        const res = execute();
        if (res.error) return res;
        const first = Array.isArray(res.data) ? res.data[0] ?? null : res.data;
        return { data: first, error: null };
      },
      then: (resolve: (val: any) => any, reject?: (err: any) => any) =>
        Promise.resolve(execute()).then(resolve, reject),
    };

    return builder;
  });

  return { supabaseAdmin: { from } };
});

vi.mock("@/lib/tenant", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/tenant")>();
  return {
    ...actual,
    requireClientId: vi.fn(async () => state.authCtx),
  };
});

vi.mock("@/lib/auth", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/auth")>();
  return {
    ...actual,
    isAdminRequest: (...args: any[]) => state.isAdminRequest(...args),
    verifySession: (...args: any[]) => state.verifySession(...args),
    isSessionLiveStrict: (...args: any[]) => state.isSessionLiveStrict(...args),
    revokeAllClientSessions: (...args: any[]) => state.revokeAllClientSessions(...args),
  };
});

vi.mock("@/lib/agent-config-cache", () => ({
  invalidateAgentConfigCache: (...args: any[]) => state.invalidateAgentConfigCache(...args),
}));

vi.mock("@/lib/saas-limits", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/saas-limits")>();
  return {
    ...actual,
    invalidateClientStatusCache: (...args: any[]) => state.invalidateClientStatusCache(...args),
    invalidateTenantLimitsCache: (...args: any[]) => state.invalidateTenantLimitsCache(...args),
    getTenantSaasLimits: vi.fn(async () => ({
      plan: "starter",
      max_agents: 5,
      max_instances: 2,
      max_prompt_chars: 10000,
      max_output_tokens: 1024,
      monthly_token_limit: 500000,
      monthly_usd_limit: 10,
    })),
    saveTenantSaasLimits: vi.fn(async (_id: string, lim: any) => ({ plan: "starter", ...lim })),
    logAdminAudit: (...args: any[]) => state.logAdminAudit(...args),
    requireFeatureAccess: vi.fn(() => null),
    checkTenantRateLimit: vi.fn(() => ({ allowed: true })),
    checkTenantAiQuota: vi.fn(async () => ({ allowed: true })),
  };
});

vi.mock("@/lib/ai-provider", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/ai-provider")>();
  return {
    ...actual,
    generateText: (...args: any[]) => state.generateText(...args),
  };
});

vi.mock("@/lib/token-usage", () => ({
  logTokenUsage: vi.fn(async () => {}),
}));

vi.mock("@/lib/campaign-worker", () => ({
  startCampaign: vi.fn(),
  pauseCampaign: vi.fn(),
  cancelCampaign: vi.fn(),
  isCampaignActive: vi.fn(() => false),
}));

vi.mock("@/lib/campaign-instance-access", () => ({
  validateCampaignInstanceAccess: vi.fn(async () => ({ ok: true })),
  validateClientAgentAccess: vi.fn(async (_cid: string, id: unknown) => ({ ok: true, agentId: id })),
}));

import { isRealAdminActor, invalidateAdminActorCache } from "@/lib/admin-actor";
import { isRealAdminActor as isRealAdminActorFromTenant } from "@/lib/tenant";
import { syncClientAiModels, resolveModelSupportsTools } from "@/lib/client-model-sync";
import { enforceClientDefaultModel } from "@/lib/enforce-model";
import { triggerGoalTaskGeneration } from "@/lib/goal-task-generator";
import { AUTO_FREE_FAST_MODEL_REF } from "@/lib/ai-smart-free-router";
import { seedOpenRouterModelsCache } from "@/lib/openrouter-model-discovery";
import { invalidateOrganizerConfigCache } from "@/lib/organizer-config-cache";
import { GET as getAuthSession } from "@/app/api/auth/session/route";
import { PATCH as patchAdminClient } from "@/app/api/admin/clients/[id]/route";
import { POST as postGoalTrigger } from "@/app/api/tasks/goal-trigger/route";
import { PATCH as patchAgentSettings } from "@/app/api/agent/settings/route";
import { PUT as putFollowupPreview } from "@/app/api/agent/followup-preview/route";
import { PATCH as patchCampaignById } from "@/app/api/campaigns/[id]/route";
import { PATCH as patchFollowupById } from "@/app/api/followup/[id]/route";

describe("isRealAdminActor + /api/auth/session + cache TTL", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    invalidateAdminActorCache();
    invalidateOrganizerConfigCache();
    state.touchedTables.clear();
    state.writesByTable = {};
    state.clientSelectCount = 0;
    state.dbErrorOnTable = null;
    state.tables = {
      clients: [
        {
          id: "admin-1",
          name: "Super Admin",
          email: "admin@test.dev",
          is_admin: true,
          is_active: true,
          default_ai_model: "gemini-2.5-flash",
          features: {},
        },
        {
          id: "admin-revoked",
          name: "Ex Admin",
          email: "ex@test.dev",
          is_admin: false,
          is_active: true,
          default_ai_model: null,
          features: {},
        },
        {
          id: "admin-inactive",
          name: "Inactive Admin",
          email: "inactive@test.dev",
          is_admin: true,
          is_active: false,
          default_ai_model: null,
          features: {},
        },
        {
          id: "tenant-1",
          name: "Cliente Comum",
          email: "c1@test.dev",
          is_admin: false,
          is_active: true,
          default_ai_model: "nvidia:meta/llama-3.3-70b-instruct",
          features: {},
        },
      ],
      agent_settings: [],
      agent_stages: [],
      agent_knowledge: [],
      campaigns: [],
      followup_campaigns: [],
      automations: [],
      ai_organizer_config: [{ id: 1, model: "gemini-2.5-flash", enabled: true }],
      dashboard_tasks: [],
      leads_extraidos: [],
      webhook_logs: [],
    };
  });

  it("re-exporta isRealAdminActor em src/lib/tenant.ts", () => {
    expect(isRealAdminActorFromTenant).toBe(isRealAdminActor);
  });

  it("retorna true para admin normal e false para cliente comum sem consultar banco", async () => {
    expect(await isRealAdminActor({ isAdmin: true, impersonating: false })).toBe(true);
    expect(await isRealAdminActor({ isAdmin: false, impersonating: false })).toBe(false);
    expect(await isRealAdminActor(null)).toBe(false);
    expect(state.clientSelectCount).toBe(0);
  });

  it("valida actorId no banco durante impersonation, respeita cache 30s e invalida corretamente", async () => {
    const impCtx = {
      isAdmin: false,
      impersonating: true,
      claims: { actorId: "admin-1", isAdmin: false, impersonating: true },
    };

    expect(await isRealAdminActor(impCtx)).toBe(true);
    expect(state.clientSelectCount).toBe(1);

    // Segunda chamada usa cache (não consulta o banco)
    expect(await isRealAdminActor(impCtx)).toBe(true);
    expect(state.clientSelectCount).toBe(1);

    // Revoga admin no banco + invalida cache → imediatamente retorna false
    state.tables.clients[0].is_admin = false;
    invalidateAdminActorCache("admin-1");
    expect(await isRealAdminActor(impCtx)).toBe(false);
    expect(state.clientSelectCount).toBe(2);
  });

  it("bloqueia impersonation quando ator foi revogado, desativado, ausente ou DB falha", async () => {
    expect(
      await isRealAdminActor({
        isAdmin: false,
        impersonating: true,
        claims: { actorId: "admin-revoked" },
      }),
    ).toBe(false);

    expect(
      await isRealAdminActor({
        isAdmin: false,
        impersonating: true,
        claims: { actorId: "admin-inactive" },
      }),
    ).toBe(false);

    expect(
      await isRealAdminActor({
        isAdmin: false,
        impersonating: true,
        claims: {},
      }),
    ).toBe(false);

    state.dbErrorOnTable = "clients";
    expect(
      await isRealAdminActor({
        isAdmin: false,
        impersonating: true,
        claims: { actorId: "admin-1" },
      }),
    ).toBe(false);
  });

  it("GET /api/auth/session expõe canConfigureAiModels mantendo isAdmin=false durante impersonation", async () => {
    const makeSessionReq = () =>
      new NextRequest("http://localhost/api/auth/session", {
        headers: { cookie: "sdr_session=tok-123" },
      });

    // 1) Admin impersonando ativo → isAdmin=false, impersonating=true, canConfigureAiModels=true
    state.verifySession.mockResolvedValueOnce({
      clientId: "tenant-1",
      actorId: "admin-1",
      name: "Cliente Comum",
      email: "c1@test.dev",
      isAdmin: false,
      impersonating: true,
      features: { chat: true },
      sessionId: "sess-imp",
    });
    const impRes = await getAuthSession(makeSessionReq());
    const impJson = await impRes.json();
    expect(impJson.authenticated).toBe(true);
    expect(impJson.isAdmin).toBe(false);
    expect(impJson.impersonating).toBe(true);
    expect(impJson.canConfigureAiModels).toBe(true);

    // 2) Cliente comum → canConfigureAiModels=false
    state.verifySession.mockResolvedValueOnce({
      clientId: "tenant-1",
      actorId: "tenant-1",
      name: "Cliente Comum",
      email: "c1@test.dev",
      isAdmin: false,
      impersonating: false,
      features: { chat: true },
      sessionId: "sess-client",
    });
    const clientRes = await getAuthSession(makeSessionReq());
    const clientJson = await clientRes.json();
    expect(clientJson.authenticated).toBe(true);
    expect(clientJson.canConfigureAiModels).toBe(false);

    // 3) Admin impersonando revogado → canConfigureAiModels=false
    state.verifySession.mockResolvedValueOnce({
      clientId: "tenant-1",
      actorId: "admin-revoked",
      name: "Cliente Comum",
      email: "c1@test.dev",
      isAdmin: false,
      impersonating: true,
      features: { chat: true },
      sessionId: "sess-rev",
    });
    const revRes = await getAuthSession(makeSessionReq());
    const revJson = await revRes.json();
    expect(revJson.canConfigureAiModels).toBe(false);
  });
});

describe("syncClientAiModels — sincronia global, blindagem, fallback_model e tool-calling", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    invalidateAdminActorCache();
    state.touchedTables.clear();
    state.writesByTable = {};
    state.dbErrorOnTable = null;
    state.tables = {
      clients: [
        {
          id: "tenant-A",
          name: "Tenant A",
          email: "a@test.dev",
          is_admin: false,
          is_active: true,
          default_ai_model: "gemini-2.5-flash",
          features: {
            chat: true,
            agente: true,
            goal_task_trigger: {
              enabled: true,
              deadline_value: 2,
              deadline_unit: "business_days",
              model: "openrouter:openai/gpt-4o",
              prompt: "Prompt custom",
            },
          },
        },
        {
          id: "tenant-B",
          name: "Tenant B",
          email: "b@test.dev",
          is_admin: false,
          is_active: true,
          default_ai_model: "openrouter:anthropic/claude-3.5-sonnet",
          features: {
            goal_task_trigger: { enabled: true, model: "openrouter:anthropic/claude-3.5-sonnet" },
          },
        },
      ],
      agent_settings: [
        {
          id: 1,
          client_id: "tenant-A",
          name: "Agente Simples",
          target_model: "openrouter:openai/gpt-4o",
          transcription_method: "whisper-local",
          options: {
            fallback_model: "openrouter:google/gemini-2.5-flash-lite",
            site_preview_eval_model: "openrouter:openai/gpt-4o-mini",
            custom_goal_eval_model: "openrouter:openai/gpt-4o-mini",
            followup_strategy: { enabled: true, ai_model: "openrouter:openai/gpt-4o-mini" },
            follow_up: { enabled: true, contextual_ai_model: "openrouter:openai/gpt-4o-mini" },
            transcription_models: ["whisper-1", "gemini-2.5-flash"],
            google_tokens: { refresh_token: "keep-secret" },
          },
          scheduler_config: {
            owner_summary_enabled: true,
            owner_summary_model: "openrouter:openai/gpt-4o",
          },
        },
        {
          id: 2,
          client_id: "tenant-A",
          name: "Agente Duplicado Fallback",
          target_model: "gemini-2.5-pro",
          transcription_method: "auto",
          options: {
            fallback_model: "nvidia:meta/llama-3.3-70b-instruct",
            transcription_models: ["groq-whisper"],
          },
          scheduler_config: null,
        },
        {
          id: 99,
          client_id: "tenant-B",
          name: "Agente Outro Tenant",
          target_model: "openrouter:anthropic/claude-3.5-sonnet",
          options: { fallback_model: "gemini-2.5-flash" },
          scheduler_config: { owner_summary_model: "gemini-2.5-pro" },
        },
      ],
      agent_stages: [],
      agent_knowledge: [],
      campaigns: [
        { id: "camp-a1", client_id: "tenant-A", ai_model: "openrouter:openai/gpt-4o" },
        { id: "camp-b1", client_id: "tenant-B", ai_model: "openrouter:anthropic/claude-3.5-sonnet" },
      ],
      followup_campaigns: [
        { id: "fup-a1", client_id: "tenant-A", ai_model: "openrouter:openai/gpt-4o" },
        { id: "fup-b1", client_id: "tenant-B", ai_model: "openrouter:anthropic/claude-3.5-sonnet" },
      ],
      automations: [
        {
          id: "auto-a1",
          client_id: "tenant-A",
          dispatch_ai_model: "openrouter:openai/gpt-4o",
          followup_ai_model: "openrouter:openai/gpt-4o-mini",
        },
        {
          id: "auto-b1",
          client_id: "tenant-B",
          dispatch_ai_model: "gemini-2.5-pro",
          followup_ai_model: "gemini-2.5-pro",
        },
      ],
      ai_organizer_config: [{ id: 1, model: "gemini-2.5-flash" }],
      dashboard_tasks: [],
      leads_extraidos: [],
      webhook_logs: [],
    };
  });

  it("sincroniza todos os módulos de IA de texto do tenant, preserva fallback distinto, limpa fallback duplicado e blinda RAG/áudio/warmup/sites", async () => {
    const res = await syncClientAiModels({
      clientId: "tenant-A",
      newModel: "nvidia:meta/llama-3.3-70b-instruct",
      modelSupportsTools: true,
    });

    expect(res.ok).toBe(true);
    expect(res.updatedAgents).toBe(2);
    expect(res.skippedToolAgents).toEqual([]);
    expect(res.updatedCampaigns).toBe(1);
    expect(res.updatedFollowupCampaigns).toBe(1);
    expect(res.updatedAutomations).toBe(1);
    expect(res.clearedGoalTaskTriggerModel).toBe(true);

    // clients atualizado e goal_task_trigger.model limpo mantendo demais features
    const clientA = state.tables.clients.find((c) => c.id === "tenant-A")!;
    expect(clientA.default_ai_model).toBe("nvidia:meta/llama-3.3-70b-instruct");
    expect(clientA.features.chat).toBe(true);
    expect(clientA.features.goal_task_trigger.enabled).toBe(true);
    expect(clientA.features.goal_task_trigger.prompt).toBe("Prompt custom");
    expect(clientA.features.goal_task_trigger.model).toBe("");

    // Agente 1: target_model=null, avaliadores/followups/owner_summary limpos, fallback distinto preservado, áudio e segredos intocados
    const ag1 = state.tables.agent_settings.find((a) => a.id === 1)!;
    expect(ag1.target_model).toBeNull();
    expect(ag1.transcription_method).toBe("whisper-local");
    expect(ag1.options.transcription_models).toEqual(["whisper-1", "gemini-2.5-flash"]);
    expect(ag1.options.google_tokens).toEqual({ refresh_token: "keep-secret" });
    expect(ag1.options.fallback_model).toBe("openrouter:google/gemini-2.5-flash-lite");
    expect(ag1.options.site_preview_eval_model).toBeUndefined();
    expect(ag1.options.custom_goal_eval_model).toBeUndefined();
    expect(ag1.options.followup_strategy.ai_model).toBeUndefined();
    expect(ag1.options.followup_strategy.enabled).toBe(true);
    expect(ag1.options.follow_up.contextual_ai_model).toBeUndefined();
    expect(ag1.options.follow_up.enabled).toBe(true);
    expect(ag1.scheduler_config.owner_summary_model).toBeNull();
    expect(ag1.scheduler_config.owner_summary_enabled).toBe(true);

    // Payload de update em agent_settings NUNCA inclui `transcription_method`
    for (const w of state.writesByTable.agent_settings || []) {
      expect(Object.prototype.hasOwnProperty.call(w.payload, "transcription_method")).toBe(false);
    }

    // Agente 2: fallback igual ao newModel foi limpo para "" (evita duplicação no buildLadder)
    const ag2 = state.tables.agent_settings.find((a) => a.id === 2)!;
    expect(ag2.target_model).toBeNull();
    expect(ag2.options.fallback_model).toBe("");
    expect(ag2.options.transcription_models).toEqual(["groq-whisper"]);

    // Campaigns / Followups / Automations de tenant-A limpos
    expect(state.tables.campaigns.find((c) => c.id === "camp-a1")!.ai_model).toBeNull();
    expect(state.tables.followup_campaigns.find((c) => c.id === "fup-a1")!.ai_model).toBeNull();
    const autoA = state.tables.automations.find((a) => a.id === "auto-a1")!;
    expect(autoA.dispatch_ai_model).toBeNull();
    expect(autoA.followup_ai_model).toBeNull();

    // Isolamento cross-tenant: tenant-B 100% intacto!
    expect(state.tables.clients.find((c) => c.id === "tenant-B")!.default_ai_model).toBe(
      "openrouter:anthropic/claude-3.5-sonnet",
    );
    expect(state.tables.agent_settings.find((a) => a.id === 99)!.target_model).toBe(
      "openrouter:anthropic/claude-3.5-sonnet",
    );
    expect(state.tables.campaigns.find((c) => c.id === "camp-b1")!.ai_model).toBe(
      "openrouter:anthropic/claude-3.5-sonnet",
    );
    expect(state.tables.automations.find((a) => a.id === "auto-b1")!.dispatch_ai_model).toBe("gemini-2.5-pro");

    // Blindagem absoluta: NUNCA toca em tabelas proibidas!
    for (const forbidden of [
      "app_settings",
      "agent_knowledge_chunks",
      "whatsapp_warmup_configs",
      "website_settings",
      "website_projects",
      "ai_organizer_config",
    ]) {
      expect(state.touchedTables.has(forbidden)).toBe(false);
    }

    // Invalidação de caches chamada
    expect(state.invalidateAgentConfigCache).toHaveBeenCalledTimes(1);
    expect(state.invalidateClientStatusCache).toHaveBeenCalledWith("tenant-A");
    expect(state.invalidateTenantLimitsCache).toHaveBeenCalledWith("tenant-A");
  });

  it("protege agentes com ferramentas ativas quando novo modelo NÃO suporta tools e permite forçar com forceIncompatibleTools=true", async () => {
    seedOpenRouterModelsCache([
      {
        id: "vendor/no-tools-model:free",
        name: "No Tools Model",
        supportsTools: false,
        isFree: true,
      },
    ]);
    expect(resolveModelSupportsTools("openrouter:vendor/no-tools-model:free")).toBe(false);
    expect(resolveModelSupportsTools("openrouter:deepseek/deepseek-r1:free")).toBe(false);
    expect(resolveModelSupportsTools("auto:free")).toBe(true);

    state.tables.agent_settings = [
      {
        id: 10,
        client_id: "tenant-A",
        name: "Agente Calendar",
        target_model: "gemini-2.5-flash",
        options: { calendar_enabled: true },
        scheduler_config: null,
      },
      {
        id: 11,
        client_id: "tenant-A",
        name: "Agente CustomTools + Preview",
        target_model: "openrouter:openai/gpt-4o",
        options: {
          custom_tools: [{ name: "crm", description: "CRM", webhook_url: "https://example.com" }],
          site_preview_auto_detect: true,
        },
        scheduler_config: null,
      },
      {
        id: 12,
        client_id: "tenant-A",
        name: "Agente Stages + KB",
        target_model: "nvidia:meta/llama-3.3-70b-instruct",
        options: {},
        scheduler_config: null,
      },
      {
        id: 13,
        client_id: "tenant-A",
        name: "Agente Texto Puro",
        target_model: "gemini-2.5-pro",
        options: {},
        scheduler_config: null,
      },
    ];
    state.tables.agent_stages = [{ id: "st-1", client_id: "tenant-A", agent_id: 12 }];
    state.tables.agent_knowledge = [{ id: "kb-1", client_id: "tenant-A", agent_id: 12 }];

    // 1) Sem forceIncompatibleTools: preserva agentes 10, 11 e 12; sincroniza apenas 13
    const safeRes = await syncClientAiModels({
      clientId: "tenant-A",
      newModel: "openrouter:vendor/no-tools-model:free",
    });

    expect(safeRes.modelSupportsTools).toBe(false);
    expect(safeRes.updatedAgents).toBe(1);
    expect(safeRes.skippedToolAgents).toHaveLength(3);
    expect(safeRes.skippedToolAgents.map((a) => a.id)).toEqual([10, 11, 12]);
    expect(safeRes.skippedToolAgents[0]).toMatchObject({
      id: 10,
      name: "Agente Calendar",
      currentModel: "gemini-2.5-flash",
      reasons: ["Google Calendar"],
    });
    expect(safeRes.skippedToolAgents[1].reasons).toEqual([
      "Ferramentas customizadas",
      "Prévia de site automática",
    ]);
    expect(safeRes.skippedToolAgents[2].reasons).toEqual([
      "Etapas de funil",
      "Base de conhecimento",
    ]);

    expect(state.tables.agent_settings.find((a) => a.id === 10)!.target_model).toBe("gemini-2.5-flash");
    expect(state.tables.agent_settings.find((a) => a.id === 11)!.target_model).toBe("openrouter:openai/gpt-4o");
    expect(state.tables.agent_settings.find((a) => a.id === 12)!.target_model).toBe("nvidia:meta/llama-3.3-70b-instruct");
    expect(state.tables.agent_settings.find((a) => a.id === 13)!.target_model).toBeNull();

    // 2) Com forceIncompatibleTools=true: sincroniza TODOS os agentes
    const forcedRes = await syncClientAiModels({
      clientId: "tenant-A",
      newModel: "openrouter:vendor/no-tools-model:free",
      forceIncompatibleTools: true,
    });
    expect(forcedRes.forcedIncompatibleTools).toBe(true);
    expect(forcedRes.skippedToolAgents).toEqual([]);
    expect(forcedRes.updatedAgents).toBe(4);
    for (const ag of state.tables.agent_settings) {
      expect(ag.target_model).toBeNull();
    }
  });

  it("PATCH /api/admin/clients/[id] dispara syncClientAiModels e devolve model_sync preservando { ok, client }", async () => {
    state.isAdminRequest.mockResolvedValueOnce(true);
    state.verifySession.mockResolvedValueOnce({ clientId: "admin-1", actorId: "admin-1", isAdmin: true });

    const req = new NextRequest("http://localhost/api/admin/clients/tenant-A", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        default_ai_model: "nvidia:meta/llama-3.3-70b-instruct",
        model_supports_tools: true,
      }),
    });

    const res = await patchAdminClient(req, { params: Promise.resolve({ id: "tenant-A" }) });
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.ok).toBe(true);
    expect(json.client.id).toBe("tenant-A");
    expect(json.client.default_ai_model).toBe("nvidia:meta/llama-3.3-70b-instruct");
    expect(json.model_sync).toMatchObject({
      ok: true,
      updatedAgents: 2,
      updatedCampaigns: 1,
      updatedFollowupCampaigns: 1,
      updatedAutomations: 1,
      clearedGoalTaskTriggerModel: true,
    });
  });
});

describe("Fechamento de brechas de modelo + liberação para Admin impersonando", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    invalidateAdminActorCache();
    invalidateOrganizerConfigCache();
    state.touchedTables.clear();
    state.writesByTable = {};
    state.dbErrorOnTable = null;
    state.tables = {
      clients: [
        {
          id: "admin-1",
          name: "Admin",
          email: "admin@test.dev",
          is_admin: true,
          is_active: true,
          default_ai_model: "gemini-2.5-flash",
          features: {},
        },
        {
          id: "admin-revoked",
          name: "Ex Admin",
          email: "ex@test.dev",
          is_admin: false,
          is_active: true,
          default_ai_model: null,
          features: {},
        },
        {
          id: "tenant-1",
          name: "Cliente 1",
          email: "c1@test.dev",
          is_admin: false,
          is_active: true,
          default_ai_model: "nvidia:meta/llama-3.3-70b-instruct",
          features: {
            goal_task_trigger: {
              enabled: true,
              deadline_value: 2,
              deadline_unit: "business_days",
              model: "openrouter:google/gemini-2.5-flash",
              prompt: "Prompt original",
            },
          },
        },
      ],
      agent_settings: [
        {
          id: 50,
          client_id: "tenant-1",
          name: "SDR 1",
          target_model: "gemini-2.5-flash",
          options: {
            fallback_model: "gemini-2.5-flash-lite",
            site_preview_eval_model: "locked-eval",
            reasoning_mode: 0,
            thinking_budget: 0,
            web_search_enabled: false,
            follow_up: {
              enabled: true,
              contextual_ai_model: "locked-followup-model",
            },
            followup_strategy: {
              enabled: true,
              ai_model: "openrouter:google/gemini-2.5-flash",
            },
          },
          scheduler_config: {
            owner_summary_model: "locked-owner-model",
          },
        },
      ],
      agent_stages: [],
      agent_knowledge: [],
      campaigns: [],
      followup_campaigns: [],
      automations: [],
      ai_organizer_config: [{ id: 1, model: "gemini-2.5-flash", enabled: true }],
      dashboard_tasks: [],
      leads_extraidos: [{ id: 77, client_id: "tenant-1", nome_negocio: "Clinica Alpha" }],
      webhook_logs: [],
    };
  });

  it("POST /api/tasks/goal-trigger bloqueia troca de model por cliente comum e libera Admin impersonando", async () => {
    // 1) Cliente comum tenta forjar modelo caro → preservado valor anterior
    state.authCtx = {
      ok: true,
      clientId: "tenant-1",
      isAdmin: false,
      impersonating: false,
      claims: {
        clientId: "tenant-1",
        actorId: "tenant-1",
        email: "c1@test.dev",
        name: "Cliente 1",
        isAdmin: false,
        impersonating: false,
        features: {},
        sessionId: "s-client",
      },
    };
    const resClient = await postGoalTrigger(
      new NextRequest("http://localhost/api/tasks/goal-trigger", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          enabled: true,
          deadline_value: 3,
          model: "openrouter:anthropic/claude-3-opus",
        }),
      }),
    );
    expect(resClient.status).toBe(200);
    const jsonClient = await resClient.json();
    expect(jsonClient.config.deadline_value).toBe(3);
    expect(jsonClient.config.model).toBe("openrouter:google/gemini-2.5-flash");

    // 2) Admin ativo impersonando pode alterar model
    state.authCtx = {
      ok: true,
      clientId: "tenant-1",
      isAdmin: false,
      impersonating: true,
      claims: {
        clientId: "tenant-1",
        actorId: "admin-1",
        email: "c1@test.dev",
        name: "Cliente 1",
        isAdmin: false,
        impersonating: true,
        features: {},
        sessionId: "s-imp",
      },
    };
    const resImp = await postGoalTrigger(
      new NextRequest("http://localhost/api/tasks/goal-trigger", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          enabled: true,
          model: "nvidia:meta/llama-3.3-70b-instruct",
        }),
      }),
    );
    expect(resImp.status).toBe(200);
    const jsonImp = await resImp.json();
    expect(jsonImp.config.model).toBe("nvidia:meta/llama-3.3-70b-instruct");
  });

  it("goal-task-generator herda default_ai_model quando config.model é null (pós-sync) e honra override explícito salvo por Admin", async () => {
    // (a) Sem override (ou limpo pelo syncClientAiModels) → resolveModel(null, clientId) usa clients.default_ai_model
    state.tables.clients.find((c) => c.id === "tenant-1")!.features.goal_task_trigger.model = null;

    const resInherited = await triggerGoalTaskGeneration({
      clientId: "tenant-1",
      leadId: 77,
      remoteJid: "5511999990000@s.whatsapp.net",
      goalText: "Aceitar proposta",
      businessName: "Clinica Alpha",
    });

    expect(resInherited.created).toBe(true);
    expect(state.generateText).toHaveBeenCalledWith(
      expect.objectContaining({
        modelRef: "nvidia:meta/llama-3.3-70b-instruct",
      }),
    );

    // (b) Override explícito salvo pelo Admin (protegido na escrita em POST /api/tasks/goal-trigger) é honrado
    state.generateText.mockClear();
    state.tables.clients.find((c) => c.id === "tenant-1")!.features.goal_task_trigger.model =
      "openrouter:anthropic/claude-3.5-sonnet";

    const resExplicit = await triggerGoalTaskGeneration({
      clientId: "tenant-1",
      leadId: 78,
      remoteJid: "5511999990001@s.whatsapp.net",
      goalText: "Fechar contrato",
      businessName: "Clinica Beta",
    });

    expect(resExplicit.created).toBe(true);
    expect(state.generateText).toHaveBeenCalledWith(
      expect.objectContaining({
        modelRef: "openrouter:anthropic/claude-3.5-sonnet",
      }),
    );
  });

  it("PATCH /api/agent/settings protege contextual_ai_model para cliente comum e libera campos de modelo para Admin impersonando", async () => {
    // 1) Cliente comum tenta injetar contextual_ai_model na section follow_up → bloqueado
    state.authCtx = {
      ok: true,
      clientId: "tenant-1",
      isAdmin: false,
      impersonating: false,
      claims: {
        clientId: "tenant-1",
        actorId: "tenant-1",
        email: "c1@test.dev",
        name: "Cliente 1",
        isAdmin: false,
        impersonating: false,
        features: { agente: true },
        sessionId: "s-client",
      },
    };
    const resFollowupClient = await patchAgentSettings(
      new NextRequest("http://localhost/api/agent/settings", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          agent_id: 50,
          section: "follow_up",
          follow_up: {
            enabled: true,
            contextual_ai_model: "openrouter:openai/gpt-4o",
          },
        }),
      }),
    );
    expect(resFollowupClient.status).toBe(200);
    expect(state.tables.agent_settings[0].options.follow_up.contextual_ai_model).toBe("locked-followup-model");

    // 2) Se não havia contextual_ai_model anterior, cliente comum tem campo removido
    delete state.tables.agent_settings[0].options.follow_up.contextual_ai_model;
    const resFollowupClean = await patchAgentSettings(
      new NextRequest("http://localhost/api/agent/settings", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          agent_id: 50,
          section: "follow_up",
          follow_up: {
            enabled: true,
            contextual_ai_model: "openrouter:openai/gpt-4o",
          },
        }),
      }),
    );
    expect(resFollowupClean.status).toBe(200);
    expect(state.tables.agent_settings[0].options.follow_up.contextual_ai_model).toBeUndefined();

    // 3) Admin ativo impersonando (isAdmin=false, impersonating=true, actorId=admin-1) consegue alterar modelos, mas NÃO web_search_enabled
    state.authCtx = {
      ok: true,
      clientId: "tenant-1",
      isAdmin: false,
      impersonating: true,
      claims: {
        clientId: "tenant-1",
        actorId: "admin-1",
        email: "c1@test.dev",
        name: "Cliente 1",
        isAdmin: false,
        impersonating: true,
        features: { agente: true },
        sessionId: "s-imp",
      },
    };
    const resImpIdentity = await patchAgentSettings(
      new NextRequest("http://localhost/api/agent/settings", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          agent_id: 50,
          section: "identity",
          name: "SDR 1",
          target_model: "nvidia:meta/llama-3.3-70b-instruct",
          options: {
            fallback_model: "openrouter:google/gemini-2.5-flash",
            site_preview_eval_model: "auto:free-fast",
            reasoning_mode: 2,
            thinking_budget: 1,
            web_search_enabled: true, // não-modelo: segue auth.isAdmin === false
          },
        }),
      }),
    );
    expect(resImpIdentity.status).toBe(200);
    expect(state.tables.agent_settings[0].target_model).toBe("nvidia:meta/llama-3.3-70b-instruct");
    expect(state.tables.agent_settings[0].options.fallback_model).toBe("openrouter:google/gemini-2.5-flash");
    expect(state.tables.agent_settings[0].options.site_preview_eval_model).toBe("auto:free-fast");
    expect(state.tables.agent_settings[0].options.reasoning_mode).toBe(2);
    expect(state.tables.agent_settings[0].options.thinking_budget).toBe(1);
    expect(state.tables.agent_settings[0].options.web_search_enabled).toBe(false);

    const resImpCalendar = await patchAgentSettings(
      new NextRequest("http://localhost/api/agent/settings", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          agent_id: 50,
          section: "calendar",
          is_scheduler: true,
          options: { calendar_enabled: true },
          scheduler_config: { owner_summary_model: "auto:free-fast" },
        }),
      }),
    );
    expect(resImpCalendar.status).toBe(200);
    expect(state.tables.agent_settings[0].scheduler_config.owner_summary_model).toBe("auto:free-fast");
  });

  it("PUT /api/agent/followup-preview remove override de modelo para cliente comum e normaliza auto-free:fast para Admin", async () => {
    // 1) Cliente comum envia ai_model pago → removido (herda padrão)
    state.authCtx = {
      ok: true,
      clientId: "tenant-1",
      isAdmin: false,
      impersonating: false,
      claims: {
        clientId: "tenant-1",
        actorId: "tenant-1",
        email: "c1@test.dev",
        name: "Cliente 1",
        isAdmin: false,
        impersonating: false,
        features: { followup: true },
        sessionId: "s-client",
      },
    };
    const resClient = await putFollowupPreview(
      new NextRequest("http://localhost/api/agent/followup-preview", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          agent_id: 50,
          followup_strategy: { enabled: true, ai_model: "openrouter:openai/gpt-4o-mini" },
        }),
      }),
    );
    expect(resClient.status).toBe(200);
    const jsonClient = await resClient.json();
    expect(jsonClient.followup_strategy.ai_model).toBeUndefined();
    expect(state.tables.agent_settings[0].options.follow_up.contextual_ai_model).toBeUndefined();

    // 2) Admin impersonando envia typo legado "auto-free:fast" → salvo normalizado como AUTO_FREE_FAST_MODEL_REF ("auto:free-fast")
    state.authCtx = {
      ok: true,
      clientId: "tenant-1",
      isAdmin: false,
      impersonating: true,
      claims: {
        clientId: "tenant-1",
        actorId: "admin-1",
        email: "c1@test.dev",
        name: "Cliente 1",
        isAdmin: false,
        impersonating: true,
        features: { followup: true },
        sessionId: "s-imp",
      },
    };
    const resImp = await putFollowupPreview(
      new NextRequest("http://localhost/api/agent/followup-preview", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          agent_id: 50,
          followup_strategy: { enabled: true, ai_model: "auto-free:fast" },
        }),
      }),
    );
    expect(resImp.status).toBe(200);
    const jsonImp = await resImp.json();
    expect(jsonImp.followup_strategy.ai_model).toBe(AUTO_FREE_FAST_MODEL_REF);
    expect(jsonImp.followup_strategy.ai_model).toBe("auto:free-fast");
  });

  it("enforceClientDefaultModel libera Admin ativo impersonando e bloqueia cliente comum e admin revogado", async () => {
    const bodyClient = { ai_model: "openrouter:openai/gpt-4o", name: "Camp" };
    await enforceClientDefaultModel(
      bodyClient,
      { clientId: "tenant-1", isAdmin: false, impersonating: false },
      ["ai_model"],
    );
    expect(bodyClient.ai_model).toBe("nvidia:meta/llama-3.3-70b-instruct");

    const bodyImpAdmin = { dispatch_ai_model: "openrouter:openai/gpt-4o", followup_ai_model: "auto:free-fast" };
    await enforceClientDefaultModel(
      bodyImpAdmin,
      {
        clientId: "tenant-1",
        isAdmin: false,
        impersonating: true,
        claims: { actorId: "admin-1" },
      },
      ["dispatch_ai_model", "followup_ai_model"],
    );
    expect(bodyImpAdmin.dispatch_ai_model).toBe("openrouter:openai/gpt-4o");
    expect(bodyImpAdmin.followup_ai_model).toBe("auto:free-fast");

    const bodyImpRevoked = { ai_model: "openrouter:openai/gpt-4o" };
    await enforceClientDefaultModel(
      bodyImpRevoked,
      {
        clientId: "tenant-1",
        isAdmin: false,
        impersonating: true,
        claims: { actorId: "admin-revoked" },
      },
      ["ai_model"],
    );
    expect(bodyImpRevoked.ai_model).toBe("nvidia:meta/llama-3.3-70b-instruct");
  });

  it("PATCH /api/campaigns/[id] e PATCH /api/followup/[id] liberam troca de ai_model para Admin impersonando e bloqueiam cliente comum", async () => {
    state.tables.campaigns.push({
      id: "camp-imp-1",
      client_id: "tenant-1",
      name: "Disparo 1",
      ai_model: "nvidia:meta/llama-3.3-70b-instruct",
    });
    state.tables.followup_campaigns.push({
      id: "fup-imp-1",
      client_id: "tenant-1",
      name: "Follow-up 1",
      ai_model: "nvidia:meta/llama-3.3-70b-instruct",
      min_interval_seconds: 40,
      max_interval_seconds: 90,
    });

    // 1) Admin impersonando preserva ai_model escolhido no PATCH
    state.authCtx = {
      ok: true,
      clientId: "tenant-1",
      isAdmin: false,
      impersonating: true,
      claims: {
        clientId: "tenant-1",
        actorId: "admin-1",
        email: "c1@test.dev",
        name: "Cliente 1",
        isAdmin: false,
        impersonating: true,
        features: { disparo: true, followup: true },
        sessionId: "s-imp",
      },
    };

    const resCampImp = await patchCampaignById(
      new NextRequest("http://localhost/api/campaigns/camp-imp-1", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ai_model: "openrouter:anthropic/claude-3.5-sonnet" }),
      }),
      { params: Promise.resolve({ id: "camp-imp-1" }) },
    );
    expect(resCampImp.status).toBe(200);
    expect(state.tables.campaigns[0].ai_model).toBe("openrouter:anthropic/claude-3.5-sonnet");

    const resFupImp = await patchFollowupById(
      new NextRequest("http://localhost/api/followup/fup-imp-1", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ai_model: "openrouter:openai/gpt-4o-mini" }),
      }),
      { params: Promise.resolve({ id: "fup-imp-1" }) },
    );
    expect(resFupImp.status).toBe(200);
    expect(state.tables.followup_campaigns[0].ai_model).toBe("openrouter:openai/gpt-4o-mini");

    // 2) Cliente comum sofre enforceClientDefaultModel de volta para default_ai_model
    state.authCtx = {
      ok: true,
      clientId: "tenant-1",
      isAdmin: false,
      impersonating: false,
      claims: {
        clientId: "tenant-1",
        actorId: "tenant-1",
        email: "c1@test.dev",
        name: "Cliente 1",
        isAdmin: false,
        impersonating: false,
        features: { disparo: true, followup: true },
        sessionId: "s-cli",
      },
    };

    const resCampCli = await patchCampaignById(
      new NextRequest("http://localhost/api/campaigns/camp-imp-1", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ai_model: "openrouter:anthropic/claude-3-opus" }),
      }),
      { params: Promise.resolve({ id: "camp-imp-1" }) },
    );
    expect(resCampCli.status).toBe(200);
    expect(state.tables.campaigns[0].ai_model).toBe("nvidia:meta/llama-3.3-70b-instruct");

    const resFupCli = await patchFollowupById(
      new NextRequest("http://localhost/api/followup/fup-imp-1", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ai_model: "openrouter:anthropic/claude-3-opus" }),
      }),
      { params: Promise.resolve({ id: "fup-imp-1" }) },
    );
    expect(resFupCli.status).toBe(200);
    expect(state.tables.followup_campaigns[0].ai_model).toBe("nvidia:meta/llama-3.3-70b-instruct");
  });
});
