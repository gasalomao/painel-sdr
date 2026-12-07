// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

type QueryOp = "select" | "insert" | "update" | "upsert" | "delete";

interface MockDbOp {
  table: string;
  op: QueryOp;
  payload?: unknown;
  filters: Array<[string, string, unknown]>;
}

type MockDbResolver = (
  op: MockDbOp,
) => { data: unknown; error: unknown; count?: number | null };

const activeDoMocks = new Set<string>();

function mockModule(moduleId: string, factory: Parameters<typeof vi.doMock>[1]): void {
  activeDoMocks.add(moduleId);
  vi.doMock(moduleId, factory);
}

function clearModuleMocks(): void {
  for (const id of activeDoMocks) {
    vi.doUnmock(id);
  }
  activeDoMocks.clear();
  vi.resetModules();
}

function createMockSupabase(resolver: MockDbResolver) {
  const ops: MockDbOp[] = [];

  const from = (table: string) => {
    let op: QueryOp = "select";
    let payload: unknown;
    const filters: Array<[string, string, unknown]> = [];
    let committed = false;

    const commit = () => {
      const entry: MockDbOp = {
        table,
        op,
        ...(payload !== undefined ? { payload } : {}),
        filters: [...filters],
      };
      if (!committed) {
        committed = true;
        ops.push(entry);
      }
      return resolver(entry);
    };

    const chain: Record<string, unknown> = {
      select() {
        return chain;
      },
      insert(p: unknown) {
        op = "insert";
        payload = p;
        return chain;
      },
      update(p: unknown) {
        op = "update";
        payload = p;
        return chain;
      },
      upsert(p: unknown) {
        op = "upsert";
        payload = p;
        return chain;
      },
      delete() {
        op = "delete";
        return chain;
      },
      eq(col: string, val: unknown) {
        filters.push(["eq", col, val]);
        return chain;
      },
      neq(col: string, val: unknown) {
        filters.push(["neq", col, val]);
        return chain;
      },
      in(col: string, val: unknown) {
        filters.push(["in", col, val]);
        return chain;
      },
      is(col: string, val: unknown) {
        filters.push(["is", col, val]);
        return chain;
      },
      gt(col: string, val: unknown) {
        filters.push(["gt", col, val]);
        return chain;
      },
      gte(col: string, val: unknown) {
        filters.push(["gte", col, val]);
        return chain;
      },
      lt(col: string, val: unknown) {
        filters.push(["lt", col, val]);
        return chain;
      },
      lte(col: string, val: unknown) {
        filters.push(["lte", col, val]);
        return chain;
      },
      ilike(col: string, val: unknown) {
        filters.push(["ilike", col, val]);
        return chain;
      },
      not(col: string, operator: string, val: unknown) {
        filters.push([`not:${operator}`, col, val]);
        return chain;
      },
      or(expr: string) {
        filters.push(["or", "or", expr]);
        return chain;
      },
      order() {
        return chain;
      },
      limit() {
        return chain;
      },
      single: async () => commit(),
      maybeSingle: async () => commit(),
      then(onFulfilled?: (v: unknown) => unknown, onRejected?: (e: unknown) => unknown) {
        return Promise.resolve(commit()).then(onFulfilled, onRejected);
      },
    };
    return chain;
  };

  return { client: { from }, ops };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  clearModuleMocks();
});

describe("Lote 1 API Security Regression (BUG-009, BUG-010, BUG-012, BUG-013, BUG-014)", () => {
  describe("BUG-009: Restrição de modelos pagos de transcrição e método openrouter", () => {
    it("POST /api/agent/transcription-models bloqueia modelo pago para não-admin (403) e libera :free e admin real", async () => {
      let authCtx: Record<string, unknown> = {
        ok: true,
        clientId: "tenant-1",
        isAdmin: false,
        impersonating: false,
        claims: { clientId: "tenant-1", isAdmin: false, impersonating: false },
      };

      const db = createMockSupabase((entry) => {
        if (entry.table === "agent_settings" && entry.op === "select") {
          return { data: { id: 10, client_id: "tenant-1", options: { gemini_api_key: "g" } }, error: null };
        }
        if (entry.table === "clients" && entry.op === "select") {
          return { data: { id: "admin-actor", is_admin: true, is_active: true }, error: null };
        }
        return { data: null, error: null };
      });

      mockModule("@/lib/supabase_admin", () => ({ supabaseAdmin: db.client }));
      mockModule("@/lib/tenant", () => ({
        requireClientId: vi.fn(async () => authCtx),
      }));
      mockModule("@/lib/bot-status", () => ({
        getTranscriptionModels: vi.fn(async () => []),
        invalidateTranscriptionModelsCache: vi.fn(),
      }));
      mockModule("@/lib/agent-config-cache", () => ({
        invalidateAgentConfigCache: vi.fn(),
      }));

      const { POST } = await import("@/app/api/agent/transcription-models/route");

      // Não-admin tentando salvar modelo pago -> 403
      const paidDenied = await POST(
        new NextRequest("http://localhost/api/agent/transcription-models", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ agent_id: 10, models: ["openai/gpt-4o-audio-preview"] }),
        }),
      );
      expect(paidDenied.status).toBe(403);
      expect(db.ops.some((o) => o.table === "agent_settings" && o.op === "update")).toBe(false);

      // Não-admin salvando somente modelo :free -> 200
      const freeAllowed = await POST(
        new NextRequest("http://localhost/api/agent/transcription-models", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ agent_id: 10, models: ["google/gemini-2.0-flash-exp:free"] }),
        }),
      );
      expect(freeAllowed.status).toBe(200);

      // Admin real em impersonation -> pode configurar modelo pago (200)
      authCtx = {
        ok: true,
        clientId: "tenant-1",
        isAdmin: false,
        impersonating: true,
        actorId: "admin-actor",
        claims: { clientId: "tenant-1", isAdmin: false, impersonating: true, actorId: "admin-actor" },
      };
      const impAdminAllowed = await POST(
        new NextRequest("http://localhost/api/agent/transcription-models", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ agent_id: 10, models: ["openai/gpt-4o-audio-preview"] }),
        }),
      );
      expect(impAdminAllowed.status).toBe(200);
    });

    it("PATCH/POST /api/agent/settings bloqueia transcription_method='openrouter' para não-admin", async () => {
      const db = createMockSupabase((entry) => {
        if (entry.table === "agent_settings" && entry.op === "select") {
          return {
            data: {
              id: 10,
              client_id: "tenant-1",
              target_model: "google/gemini-2.5-flash",
              disable_groups: true,
              transcription_method: "auto",
              options: {},
              scheduler_config: {},
            },
            error: null,
          };
        }
        return { data: null, error: null };
      });

      mockModule("@/lib/supabase_admin", () => ({ supabaseAdmin: db.client }));
      mockModule("@/lib/tenant", () => ({
        requireClientId: vi.fn(async () => ({
          ok: true,
          clientId: "tenant-1",
          isAdmin: false,
          impersonating: false,
          claims: { clientId: "tenant-1", isAdmin: false, impersonating: false },
        })),
      }));
      mockModule("@/lib/saas-limits", () => ({
        assertTenantCanCreateAgent: vi.fn(async () => null),
        assertTenantCanCreateInstance: vi.fn(async () => null),
        getTenantSaasLimits: vi.fn(async () => ({ max_prompt_chars: 15000, max_output_tokens: 1024 })),
      }));
      mockModule("@/lib/agent-config-cache", () => ({
        invalidateAgentConfigCache: vi.fn(),
      }));

      const { PATCH, POST } = await import("@/app/api/agent/settings/route");

      const patchRes = await PATCH(
        new NextRequest("http://localhost/api/agent/settings", {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            agent_id: 10,
            section: "schedules",
            transcription_method: "openrouter",
            schedules: [],
            is_24h: true,
          }),
        }),
      );
      expect(patchRes.status).toBe(403);

      const postRes = await POST(
        new NextRequest("http://localhost/api/agent/settings", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "create_agent",
            name: "Agente SaaS",
            transcription_method: "openrouter",
          }),
        }),
      );
      expect(postRes.status).toBe(403);
      expect(db.ops.some((o) => o.table === "agent_settings" && (o.op === "update" || o.op === "insert"))).toBe(false);
    });

    it("buildAudioAttemptChain filtra customOrder para apenas :free quando freeOnlyCustomOrder=true", async () => {
      const { buildAudioAttemptChain } = await import("@/lib/openrouter-transcription");
      const models = [
        { id: "paid/audio-pro", pricing: { prompt: "0.01" } },
        { id: "google/gemini-2.0-flash:free", pricing: { prompt: "0" } },
      ];
      expect(
        buildAudioAttemptChain(models, 8, ["paid/audio-pro", "google/gemini-2.0-flash:free"], {
          freeOnlyCustomOrder: true,
        }),
      ).toEqual(["google/gemini-2.0-flash:free"]);
    });
  });

  describe("BUG-010: Gate estrito de site seller e purga de chaves legadas", () => {
    it("PATCH /api/agent/settings purga sarah_sites_closer, site_preview_enabled e mode de sites de existingOpts", async () => {
      const db = createMockSupabase((entry) => {
        if (entry.table === "agent_settings" && entry.op === "select") {
          return {
            data: {
              id: 10,
              client_id: "tenant-1",
              target_model: "google/gemini-2.5-flash",
              disable_groups: true,
              transcription_method: "auto",
              options: {
                sarah_sites_closer: true,
                site_preview_enabled: true,
                site_preview_auto_detect: true,
                mode: "sarah_sites_closer",
                agent_mode: "sites",
                autonomous_closer_mode: "sites_method",
              },
              scheduler_config: {},
            },
            error: null,
          };
        }
        if (entry.table === "agent_settings" && entry.op === "update") {
          return { data: { id: 10, options: (entry.payload as { options?: unknown })?.options }, error: null };
        }
        return { data: null, error: null };
      });

      mockModule("@/lib/supabase_admin", () => ({ supabaseAdmin: db.client }));
      mockModule("@/lib/tenant", () => ({
        requireClientId: vi.fn(async () => ({
          ok: true,
          clientId: "tenant-1",
          isAdmin: false,
          impersonating: false,
          claims: { clientId: "tenant-1", isAdmin: false, impersonating: false, features: {} },
        })),
      }));
      mockModule("@/lib/saas-limits", () => ({
        assertTenantCanCreateAgent: vi.fn(async () => null),
        assertTenantCanCreateInstance: vi.fn(async () => null),
        getTenantSaasLimits: vi.fn(async () => ({ max_prompt_chars: 15000, max_output_tokens: 1024 })),
      }));
      mockModule("@/lib/agent-config-cache", () => ({
        invalidateAgentConfigCache: vi.fn(),
      }));

      const { PATCH } = await import("@/app/api/agent/settings/route");
      const res = await PATCH(
        new NextRequest("http://localhost/api/agent/settings", {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            agent_id: 10,
            section: "identity",
            name: "Agente Academia",
            options: {},
          }),
        }),
      );
      expect(res.status).toBe(200);
      const upd = db.ops.find((o) => o.table === "agent_settings" && o.op === "update");
      const savedOpts = (upd?.payload as { options: Record<string, unknown> }).options;
      expect(savedOpts.sarah_sites_closer).toBeUndefined();
      expect(savedOpts.site_preview_enabled).toBeUndefined();
      expect(savedOpts.mode).toBeUndefined();
      expect(savedOpts.agent_mode).toBeUndefined();
      expect(savedOpts.site_preview_auto_detect).toBe(false);
      expect(savedOpts.autonomous_closer_mode).toBe("off");
    });

    it("POST /api/agent/process não ativa isSiteSeller sem hasSiteTenantFeature mesmo com flags legadas", async () => {
      const evaluatePreviewSpy = vi.fn(async () => ({
        agreed: true,
        confidence: "high",
        reason: "Aceitou",
        evaluatorMethod: "llm",
      }));
      const startAiChatSpy = vi.fn(async () => ({
        provider: "openrouter",
        modelUsed: () => "openrouter:nvidia/nemotron-3-ultra-550b-a55b:free",
        sendUser: vi.fn(async () => ({
          text: "Olá! Como posso ajudar?",
          toolCalls: [],
          usage: { promptTokens: 20, completionTokens: 10, totalTokens: 30 },
        })),
        sendToolResults: vi.fn(),
      }));

      const db = createMockSupabase((entry) => {
        if (entry.table === "channel_connections" && entry.op === "select") {
          return { data: { instance_name: "inst-saas", agent_id: 2, client_id: "tenant-saas" }, error: null };
        }
        if (entry.table === "agent_settings" && entry.op === "select") {
          return {
            data: {
              id: 2,
              client_id: "tenant-saas",
              name: "Bot Academia",
              is_active: true,
              target_model: "openrouter:nvidia/nemotron-3-ultra-550b-a55b:free",
              main_prompt: "Atenda alunos.",
              options: {
                sarah_sites_closer: true,
                site_preview_enabled: true,
                site_preview_auto_detect: true,
                mode: "sarah_sites_closer",
                autonomous_closer_mode: "sites_method",
              },
            },
            error: null,
          };
        }
        if (entry.table === "clients" && entry.op === "select") {
          return { data: { is_admin: false, is_active: true, features: { chat: true, agente: true } }, error: null };
        }
        return { data: [], error: null };
      });

      mockModule("@/lib/supabase_admin", () => ({ supabaseAdmin: db.client }));
      mockModule("@/lib/tenant", () => ({
        requireClientId: vi.fn(async () => ({
          ok: true,
          clientId: "tenant-saas",
          isAdmin: false,
          impersonating: false,
          claims: {
            clientId: "tenant-saas",
            isAdmin: false,
            impersonating: false,
            features: { chat: true, agente: true },
          },
        })),
      }));
      mockModule("@/lib/internal-auth", () => ({ hasInternalSecret: vi.fn(() => false) }));
      mockModule("@/lib/agent-config-cache", () => ({
        getCachedAgentStaticBundle: vi.fn(async () => ({
          agentConfig: {
            id: 2,
            client_id: "tenant-saas",
            name: "Bot Academia",
            is_active: true,
            target_model: "openrouter:nvidia/nemotron-3-ultra-550b-a55b:free",
            main_prompt: "Atenda alunos.",
            options: {
              sarah_sites_closer: true,
              site_preview_enabled: true,
              site_preview_auto_detect: true,
              mode: "sarah_sites_closer",
              autonomous_closer_mode: "sites_method",
            },
          },
          leadStages: [],
          knowledgeTopics: [],
          hasCatalogOrPhotoKb: false,
        })),
      }));
      mockModule("@/lib/ai-keys", () => ({
        getAiKeys: vi.fn(async () => ({ gemini: null, openrouter: "or-key", nvidia: null })),
      }));
      mockModule("@/lib/ai-default-model", () => ({
        resolveModel: vi.fn(async () => "openrouter:nvidia/nemotron-3-ultra-550b-a55b:free"),
        mapModelAsync: vi.fn(async (m: string) => m),
      }));
      mockModule("@/lib/ai-provider", async (importOriginal) => {
        const actual = await importOriginal<typeof import("@/lib/ai-provider")>();
        return { ...actual, startAiChat: startAiChatSpy };
      });
      mockModule("@/lib/sites/agreement-detector", async (importOriginal) => {
        const actual = await importOriginal<typeof import("@/lib/sites/agreement-detector")>();
        return { ...actual, evaluatePreviewAgreement: evaluatePreviewSpy };
      });
      mockModule("@/lib/token-usage", () => ({ logTokenUsage: vi.fn(async () => {}) }));
      mockModule("@/lib/channel", () => ({ sendMessage: vi.fn(), sendMedia: vi.fn() }));
      mockModule("@/lib/evolution", () => ({ getEvolutionConfig: vi.fn(async () => ({ instance: "inst-saas" })) }));
      mockModule("@/lib/organizer-realtime", () => ({
        promoteLeadBySystemSignal: vi.fn(async () => {}),
        scheduleRealtimeLeadEvaluation: vi.fn(),
      }));

      const { POST } = await import("@/app/api/agent/process/route");
      const res = await POST(
        new NextRequest("http://localhost/api/agent/process", {
          method: "POST",
          headers: { "content-type": "application/json", "x-test-agent-id": "2" },
          body: JSON.stringify({
            instanceName: "inst-saas",
            remoteJid: "5511999991111@s.whatsapp.net",
            text: "Pode mandar a prévia do meu site sim!",
            isTestMode: true,
            testHistory: [{ role: "agent", content: "Quer ver uma prévia do site?" }],
          }),
        }),
      );
      expect(res.status).toBe(200);
      expect(evaluatePreviewSpy).not.toHaveBeenCalled();
      const chatCallArgs = startAiChatSpy.mock.calls[0]?.[0] as
        | { tools?: Array<{ name?: string }> }
        | undefined;
      const toolNames = (chatCallArgs?.tools || []).map((t) => t.name);
      expect(toolNames).not.toContain("gerar_proposta_contrato");
      expect(toolNames).not.toContain("consultar_cardapio_proposta");
    });
  });

  describe("BUG-012: sync-evolution exige instância válida do tenant sem fallback global", () => {
    it("retorna 404 sem chamar evolution.findMessages quando tenant não possui instância em channel_connections", async () => {
      const findMessages = vi.fn(async () => ({ records: [] }));
      const db = createMockSupabase((entry) => {
        if (entry.table === "channel_connections" && entry.op === "select") {
          return { data: null, error: null };
        }
        return { data: [], error: null };
      });

      mockModule("@/lib/supabase_admin", () => ({ supabaseAdmin: db.client }));
      mockModule("@/lib/tenant", () => ({
        requireClientId: vi.fn(async () => ({
          ok: true,
          clientId: "tenant-sem-inst",
          isAdmin: false,
          impersonating: false,
          claims: {},
        })),
        clientIdFromInstance: vi.fn(async () => null),
      }));
      mockModule("@/lib/evolution", () => ({
        evolution: { findMessages },
      }));

      const { POST } = await import("@/app/api/chat/sync-evolution/route");
      const res = await POST(
        new NextRequest("http://localhost/api/chat/sync-evolution", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ remoteJid: "5511999990000@s.whatsapp.net", count: 20 }),
        }),
      );
      expect(res.status).toBe(404);
      expect(findMessages).not.toHaveBeenCalled();
    });

    it("encaminha instância do próprio tenant quando cadastrada em channel_connections", async () => {
      const findMessages = vi.fn(async () => ({ records: [] }));
      const db = createMockSupabase((entry) => {
        if (entry.table === "channel_connections" && entry.op === "select") {
          return { data: { instance_name: "inst-do-tenant" }, error: null };
        }
        return { data: [], error: null };
      });

      mockModule("@/lib/supabase_admin", () => ({ supabaseAdmin: db.client }));
      mockModule("@/lib/tenant", () => ({
        requireClientId: vi.fn(async () => ({
          ok: true,
          clientId: "tenant-com-inst",
          isAdmin: false,
          impersonating: false,
          claims: {},
        })),
        clientIdFromInstance: vi.fn(async () => "tenant-com-inst"),
      }));
      mockModule("@/lib/evolution", () => ({
        evolution: { findMessages },
      }));

      const { POST } = await import("@/app/api/chat/sync-evolution/route");
      const res = await POST(
        new NextRequest("http://localhost/api/chat/sync-evolution", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ remoteJid: "5511999990000@s.whatsapp.net", count: 10 }),
        }),
      );
      expect(res.status).toBe(200);
      expect(findMessages).toHaveBeenCalledWith("5511999990000@s.whatsapp.net", 10, "inst-do-tenant");
    });
  });

  describe("BUG-013: Anti-SSRF estrito independente de ALLOW_PRIVATE_WEBHOOK_URLS=1 ou NODE_ENV", () => {
    it("safe-url e url-guard bloqueiam 127.0.0.1, 169.254.169.254 e RFC1918 mesmo com env bypass", async () => {
      vi.stubEnv("ALLOW_PRIVATE_WEBHOOK_URLS", "1");
      vi.stubEnv("NODE_ENV", "development");

      const { assertPublicHttpUrl, assertPublicHttpUrlResolved, fetchPublicHttpUrl } = await import("@/lib/safe-url");
      const { isPrivateOrLocalUrl, isUrlSafeForProd } = await import("@/lib/url-guard");

      const blockedUrls = [
        "http://127.0.0.1/webhook",
        "http://169.254.169.254/latest/meta-data",
        "http://10.0.0.1/internal",
        "http://172.16.0.1/internal",
        "http://192.168.1.50/hook",
        "http://localhost:5678/webhook",
      ];

      for (const target of blockedUrls) {
        expect(assertPublicHttpUrl(target).ok).toBe(false);
        expect((await assertPublicHttpUrlResolved(target)).ok).toBe(false);
        await expect(fetchPublicHttpUrl(target)).rejects.toThrow(/bloqueada/i);
        expect(isPrivateOrLocalUrl(target)).toBe(true);
        expect(isUrlSafeForProd(target)).toBe(false);
      }

      expect(isUrlSafeForProd("https://webhook.cliente.example.com/hook")).toBe(true);
      expect(assertPublicHttpUrl("https://webhook.cliente.example.com/hook")).toEqual({ ok: true });
    });
  });

  describe("BUG-014: Rate limit secundário por recurso em rotas públicas", () => {
    it("GET /p/[token] bloqueia com 429 por token mesmo rotacionando X-Forwarded-For/X-Real-IP/CF-Connecting-IP", async () => {
      const { resetSaasLimitsStateForTests } = await import("@/lib/saas-limits");
      resetSaasLimitsStateForTests();

      mockModule("@/lib/preview-tracking", () => ({
        DEFAULT_PREVIEW_KIT_CONFIG: { watermarkText: "PRÉVIA" },
        getPreviewTrackRecord: vi.fn(async () => null),
        isPreviewExpired: vi.fn(() => false),
        isSafePreviewTargetUrl: vi.fn(() => true),
        isValidPreviewToken: vi.fn(() => true),
        recordPreviewOpen: vi.fn(async () => ({ ok: false, reason: "not_found" })),
      }));
      mockModule("@/lib/preview-domains", () => ({
        getAdminAppHostnames: vi.fn(() => new Set(["localhost"])),
        getVerifiedPreviewDomainOriginForClient: vi.fn(async () => null),
      }));
      mockModule("@/lib/mentor-handoff", () => ({
        notifyOwnerPreviewOpened: vi.fn(async () => {}),
      }));

      const { GET } = await import("@/app/p/[token]/route");
      const token = "AbCdEfGhIjKlMnOpQr12";

      let lastStatus = 0;
      for (let i = 0; i < 31; i++) {
        const res = await GET(
          new NextRequest(`https://painel.exemplo.com/p/${token}`, {
            headers: {
              "x-forwarded-for": `198.51.100.${i + 1}`,
              "x-real-ip": `198.51.101.${i + 1}`,
              "cf-connecting-ip": `198.51.102.${i + 1}`,
            },
          }),
          { params: Promise.resolve({ token }) },
        );
        lastStatus = res.status;
        if (i < 30) expect(res.status).toBe(404);
      }
      expect(lastStatus).toBe(429);
    });

    it("POST /api/prospeccao-sites/preview-track bloqueia com 429 por token mesmo rotacionando headers de IP", async () => {
      const { resetSaasLimitsStateForTests } = await import("@/lib/saas-limits");
      resetSaasLimitsStateForTests();

      mockModule("@/lib/preview-tracking", () => ({
        isValidPreviewToken: vi.fn(() => true),
        recordPreviewDwell: vi.fn(async () => ({ ok: true, dwellMs: 5000 })),
      }));

      const { POST } = await import("@/app/api/prospeccao-sites/preview-track/route");
      const token = "TrackToken1234567890";

      let lastStatus = 0;
      for (let i = 0; i < 31; i++) {
        const res = await POST(
          new NextRequest("https://painel.exemplo.com/api/prospeccao-sites/preview-track", {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "x-forwarded-for": `203.0.113.${i + 1}`,
              "x-real-ip": `203.0.114.${i + 1}`,
              "cf-connecting-ip": `203.0.115.${i + 1}`,
            },
            body: JSON.stringify({ token, dwellMs: 5000 }),
          }),
        );
        lastStatus = res.status;
        if (i < 30) expect(res.status).toBe(200);
      }
      expect(lastStatus).toBe(429);
    });

    it("POST /api/deepseek-chat/import-bookmarklet bloqueia com 429 por code mesmo rotacionando headers de IP", async () => {
      const { resetSaasLimitsStateForTests } = await import("@/lib/saas-limits");
      resetSaasLimitsStateForTests();

      mockModule("@/lib/deepseek-chat-manager", () => ({
        consumeImportCode: vi.fn(() => ({ id: "tok-1" })),
        consumeSubscription: vi.fn(() => ({ added: true, tokenId: "tok-1" })),
      }));

      const { POST } = await import("@/app/api/deepseek-chat/import-bookmarklet/route");

      let lastStatus = 0;
      for (let i = 0; i < 11; i++) {
        const res = await POST(
          new NextRequest("https://painel.exemplo.com/api/deepseek-chat/import-bookmarklet", {
            method: "POST",
            headers: {
              origin: "https://chat.deepseek.com",
              "content-type": "application/json",
              "x-forwarded-for": `192.0.2.${i + 1}`,
              "x-real-ip": `192.0.3.${i + 1}`,
              "cf-connecting-ip": `192.0.4.${i + 1}`,
            },
            body: JSON.stringify({ code: "CODE999", token: "tok-valid-secret" }),
          }),
        );
        lastStatus = res.status;
        if (i < 10) expect(res.status).toBe(200);
      }
      expect(lastStatus).toBe(429);
    });
  });
});
