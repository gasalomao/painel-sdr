import React from "react";
import { readFileSync } from "node:fs";
import path from "node:path";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { OmnichannelConversation } from "@/components/instagram/types";

const hoisted = vi.hoisted(() => ({
  toast: {
    success: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
    warning: vi.fn(),
  },
  pathname: "/",
  openrouterModels: [
    {
      id: "paid/audio-pro",
      name: "Paid Audio Pro",
      supportsTools: false,
      pricing: { prompt: "0.001" },
      inputModalities: ["text", "audio"],
    },
    {
      id: "free/audio-mini",
      name: "Free Audio Mini",
      supportsTools: false,
      pricing: { prompt: "0" },
      inputModalities: ["text", "audio"],
    },
  ],
}));

vi.mock("sonner", () => ({ toast: hoisted.toast }));
vi.mock("next/navigation", () => ({
  usePathname: () => hoisted.pathname,
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock("@/components/ui/scroll-area", () => ({
  ScrollArea: React.forwardRef<HTMLDivElement, { children: React.ReactNode }>(
    function MockScrollArea({ children }, ref) {
      return (
        <div ref={ref} data-slot="scroll-area-viewport">
          {children}
        </div>
      );
    },
  ),
}));
vi.mock("@/hooks/use-ai-models", () => ({
  useAiModels: () => ({
    models: [{ id: "gemini-2.5-flash", name: "Gemini 2.5 Flash", provider: "gemini" }],
  }),
}));

const ORIG_ENV = { ...process.env };

function readRepoFile(relPath: string): string {
  return readFileSync(path.resolve(process.cwd(), relPath), "utf8");
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.resetModules();
  vi.doUnmock("@/lib/supabase_admin");
  vi.doUnmock("@/lib/saas-limits");
  vi.doUnmock("@/lib/ai-provider");
  vi.doUnmock("@/lib/ai-keys");
  vi.doUnmock("@/lib/whisper-manager");
  vi.doUnmock("@/lib/openrouter-model-discovery");
  vi.doUnmock("@/lib/organizer-config-cache");
  vi.doUnmock("@/lib/gemini-model-discovery");
  vi.doUnmock("@/lib/use-session");
  process.env = { ...ORIG_ENV };
});

describe("Passada 2 Remediation Regression (BUG-066..BUG-071)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    hoisted.pathname = "/";
    Element.prototype.scrollTo = vi.fn();
  });

  it("BUG-066 (RT2-001): conecta reserveTenantAiQuota nos pontos de IA em produção e falha fechado em erro", async () => {
    for (const rel of [
      "src/app/api/agent/process/route.ts",
      "src/lib/organizer-realtime.ts",
      "src/lib/warmup/warmup-engine.ts",
      "src/lib/sites/autonomous-worker-engine.ts",
      "src/instrumentation.ts",
    ]) {
      const src = readRepoFile(rel);
      expect(src).not.toContain(".catch(() => ({ allowed: true");
      expect(src).not.toContain("checkTenantAiQuota(");
      expect(src).toContain("guardTenantAiQuota");
    }

    const reserveMock = vi.fn(async () => ({
      allowed: false,
      reason: "Cota mensal atingida via reserveTenantAiQuota",
      usage: { tokens: 1000, usd: 1 },
      limits: { plan: "starter" },
      backend: "redis",
    }));
    const checkMock = vi.fn(async () => ({ allowed: true }));

    vi.doMock("@/lib/saas-limits", () => ({
      reserveTenantAiQuota: reserveMock,
      checkTenantAiQuota: checkMock,
    }));

    const { guardTenantAiQuota } = await import("@/lib/ai-quota-guard");
    const blocked = await guardTenantAiQuota("tenant-r2", false);
    expect(blocked).toEqual({
      allowed: false,
      reason: "Cota mensal atingida via reserveTenantAiQuota",
    });
    expect(reserveMock).toHaveBeenCalledWith("tenant-r2", { isAdmin: false });
    expect(checkMock).not.toHaveBeenCalled();

    // Se reserveTenantAiQuota lançar exceção, falha fechado com quota_check_failed
    reserveMock.mockRejectedValueOnce(new Error("redis/db timeout"));
    const failedClosed = await guardTenantAiQuota("tenant-r2", false);
    expect(failedClosed).toEqual({ allowed: false, reason: "quota_check_failed" });

    // Warmup engine deve cair no banco nativo e não chamar generateText quando cota lança erro
    const generateTextSpy = vi.fn();
    vi.doMock("@/lib/ai-provider", () => ({ generateText: generateTextSpy }));
    vi.doMock("@/lib/ai-keys", () => ({
      getAiKeys: vi.fn(async () => ({ gemini: "gem-test", openrouterKeys: [] })),
    }));
    reserveMock.mockRejectedValueOnce(new Error("quota store unavailable"));

    const { generateWarmupMessage } = await import("@/lib/warmup/warmup-engine");
    const warmupRes = await generateWarmupMessage({
      theme: "dia_a_dia",
      speakerRole: "A",
      history: [],
      aiModel: "auto:free",
      clientId: "tenant-r2",
      conversationId: "conv-r2",
    });
    expect(warmupRes.provider).toBe("native_fallback");
    expect(generateTextSpy).not.toHaveBeenCalled();
  });

  it("BUG-067 (RT2-002): isClientActiveCached falha fechado quando !data e assertTenantResourceCap falha fechado em res.error", async () => {
    const dbBehavior = {
      clientsResult: { data: null as unknown, error: null as unknown },
      capResult: {
        count: null as number | null,
        data: null as unknown[] | null,
        error: { message: "db connection reset" } as unknown,
      },
      throwCap: false,
    };

    vi.doMock("@/lib/supabase_admin", () => ({
      supabaseAdmin: {
        from: (table: string) => {
          const chain: Record<string, unknown> = {
            select: () => chain,
            eq: () => chain,
            maybeSingle: async () => {
              if (table === "clients") return dbBehavior.clientsResult;
              if (table === "app_settings") {
                return {
                  data: {
                    value: JSON.stringify({
                      plan: "starter",
                      max_instances: 1,
                      max_agents: 2,
                    }),
                  },
                  error: null,
                };
              }
              return { data: null, error: null };
            },
            then: (
              resolve: (value: unknown) => unknown,
              reject: (reason: unknown) => unknown,
            ) => {
              if (dbBehavior.throwCap) {
                return Promise.reject(new Error("db down")).then(resolve, reject);
              }
              return Promise.resolve(dbBehavior.capResult).then(resolve, reject);
            },
          };
          return chain;
        },
      },
    }));

    const {
      isClientActiveCached,
      assertTenantCanCreateInstance,
      assertTenantCanCreateAgent,
      resetSaasLimitsStateForTests,
    } = await import("@/lib/saas-limits");
    resetSaasLimitsStateForTests();

    // Sem linha em clients (!data) => deve falhar fechado (false)
    expect(await isClientActiveCached("tenant-inexistente")).toBe(false);

    // Com linha ativa => true
    dbBehavior.clientsResult = { data: { is_active: true, is_admin: false }, error: null };
    expect(await isClientActiveCached("tenant-ativo")).toBe(true);

    // Erro em res.error no assertTenantResourceCap => bloqueia com 503 em vez de contar 0
    const instBlocked = await assertTenantCanCreateInstance("tenant-ativo", false);
    expect(instBlocked).not.toBeNull();
    expect(instBlocked?.status).toBe(503);

    // Exceção no driver => também bloqueia com 503
    dbBehavior.throwCap = true;
    const agentBlocked = await assertTenantCanCreateAgent("tenant-ativo", false);
    expect(agentBlocked).not.toBeNull();
    expect(agentBlocked?.status).toBe(503);
  });

  it("BUG-068 (RT2-003): shared-helpers consulta isClientAdminCached e bloqueia modelos pagos customizados para não-admin", async () => {
    const adminIds = new Set<string>(["admin-tenant"]);

    vi.doMock("@/lib/supabase_admin", () => ({
      supabaseAdmin: {
        from: () => ({
          select: () => ({
            eq: () => ({
              maybeSingle: async () => ({ data: null, error: null }),
            }),
          }),
        }),
        storage: { getBucket: vi.fn(), createBucket: vi.fn(), from: vi.fn() },
      },
    }));
    vi.doMock("@/lib/saas-limits", () => ({
      isClientAdminCached: vi.fn(async (clientId: string) => adminIds.has(clientId)),
    }));
    vi.doMock("@/lib/whisper-manager", () => ({
      transcribeAudioWithWhisper: vi.fn(async () => null),
    }));
    vi.doMock("@/lib/organizer-config-cache", () => ({
      getOrganizerConfig: vi.fn(async () => null),
    }));
    vi.doMock("@/lib/gemini-model-discovery", () => ({
      buildFallbackChain: vi.fn(async () => []),
    }));
    vi.doMock("@/lib/ai-keys", () => ({
      getAiKeys: vi.fn(async () => ({
        gemini: null,
        openrouter: "or-key-1",
        openrouterKeys: ["or-key-1"],
      })),
    }));
    vi.doMock("@/lib/openrouter-model-discovery", async (importOriginal) => {
      const mod = await importOriginal<typeof import("@/lib/openrouter-model-discovery")>();
      return {
        ...mod,
        listOpenRouterAudioModels: vi.fn(async () => hoisted.openrouterModels),
      };
    });

    const usedModels: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body || "{}")) as { model?: string };
        if (body.model) usedModels.push(body.model);
        return new Response(
          JSON.stringify({ choices: [{ message: { content: `ok:${body.model}` } }] }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }),
    );

    const { __resetOpenRouterHealthForTests } = await import("@/lib/openrouter-transcription");
    __resetOpenRouterHealthForTests();
    const { transcribeAudioDetailed } = await import("@/app/api/webhooks/shared-helpers");

    // 1) Não-admin tentando ordem customizada com modelo pago -> pago é removido, só gratuito roda
    const nonAdminRes = await transcribeAudioDetailed("dGVzdA==", "audio/ogg", "m-nonadmin", "openrouter", {
      models: ["paid/audio-pro", "free/audio-mini"],
      clientId: "saas-tenant",
    });
    expect(nonAdminRes).toEqual({
      text: "ok:free/audio-mini",
      provider: "openrouter:free/audio-mini",
    });
    expect(usedModels).toEqual(["free/audio-mini"]);

    // 2) Admin real -> ordem customizada com modelo pago é permitida
    usedModels.length = 0;
    const adminRes = await transcribeAudioDetailed("dGVzdA==", "audio/ogg", "m-admin", "openrouter", {
      models: ["paid/audio-pro", "free/audio-mini"],
      clientId: "admin-tenant",
    });
    expect(adminRes).toEqual({
      text: "ok:paid/audio-pro",
      provider: "openrouter:paid/audio-pro",
    });
    expect(usedModels).toEqual(["paid/audio-pro"]);
  });

  it("BUG-069 (RT2-004): remove copy de Sarah/prévia de site no GoalTriggerDialog e na ponte IG->WhatsApp de clientes SaaS padrão", async () => {
    // 1) DashboardGoalTriggerDialog usa exemplo B2B genérico
    const sessionState = {
      session: {
        authenticated: true,
        clientId: "tenant-saas-1",
        isAdmin: false,
        impersonating: false,
        features: { chat: true, whatsapp: true },
      },
      loading: false,
      clientId: "tenant-saas-1",
    };

    vi.doMock("@/lib/use-session", () => ({
      useClientSession: () => sessionState,
    }));

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes("/api/tasks/goal-trigger")) {
          return new Response(
            JSON.stringify({
              ok: true,
              config: {
                enabled: false,
                deadline_value: 2,
                deadline_unit: "business_days",
                model: "",
                prompt: "Resuma o combinado com o cliente.",
              },
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response(JSON.stringify({ ok: true, messages: [] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }),
    );

    const { DashboardGoalTriggerDialog } = await import("@/components/dashboard-goal-trigger-dialog");
    const goalView = render(<DashboardGoalTriggerDialog />);
    fireEvent.click(screen.getByRole("button", { name: /Gatilho IA/i }));

    await waitFor(() => {
      expect(screen.getByText(/\(ex: agendar uma reunião qualificada\)/i)).toBeInTheDocument();
    });
    expect(screen.queryByText(/Sarah/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/prévia do site/i)).not.toBeInTheDocument();
    goalView.unmount();

    // 2) MessageThread: cliente SaaS padrão recebe texto genérico de ponte IG -> WhatsApp (sem prévia/site/Sarah)
    const { MessageThread } = await import("@/components/inbox/message-thread");
    const igConversation: OmnichannelConversation = {
      id: "ig_123456789@instagram.com",
      instance_name: "ig-main",
      user_id: "tenant-saas-1",
      contact_id: "c-ig-1",
      status: "open",
      unread_count: 0,
      created_at: "2026-12-01T10:00:00Z",
      updated_at: "2026-12-01T10:00:00Z",
      channel: "instagram",
      instagram_username: "clinica.alpha",
    };

    const saasThread = render(
      <MessageThread
        conversation={igConversation}
        contact={{
          id: "c-ig-1",
          account_id: "tenant-saas-1",
          user_id: "tenant-saas-1",
          remote_jid: igConversation.id,
          phone: "",
          name: "Clínica Alpha",
          created_at: "2026-12-01T10:00:00Z",
          updated_at: "2026-12-01T10:00:00Z",
        }}
        messages={[]}
        onMessagesLoaded={vi.fn()}
        onNewMessage={vi.fn()}
        onUpdateMessage={vi.fn()}
        onStatusChange={vi.fn()}
        clientId="tenant-saas-1"
      />,
    );

    const bridgeBtnSaas = await screen.findByRole("button", { name: /Puxar p\/ WhatsApp/i });
    fireEvent.click(bridgeBtnSaas);

    const composerSaas = screen.getByRole("textbox") as HTMLTextAreaElement;
    expect(composerSaas.value).toContain("WhatsApp");
    expect(composerSaas.value).not.toMatch(/prévia|site|Sarah/i);
    saasThread.unmount();

    // 3) Admin real / sessão com feature de sites recebe rascunho da Sarah
    sessionState.session = {
      authenticated: true,
      clientId: "admin-tenant",
      isAdmin: true,
      impersonating: false,
      features: { prospeccao_sites: true },
    };
    sessionState.clientId = "admin-tenant";

    render(
      <MessageThread
        conversation={igConversation}
        contact={{
          id: "c-ig-1",
          account_id: "admin-tenant",
          user_id: "admin-tenant",
          remote_jid: igConversation.id,
          phone: "",
          name: "Clínica Alpha",
          created_at: "2026-12-01T10:00:00Z",
          updated_at: "2026-12-01T10:00:00Z",
        }}
        messages={[]}
        onMessagesLoaded={vi.fn()}
        onNewMessage={vi.fn()}
        onUpdateMessage={vi.fn()}
        onStatusChange={vi.fn()}
        clientId="admin-tenant"
      />,
    );

    const bridgeBtnAdmin = await screen.findByRole("button", { name: /Puxar p\/ WhatsApp/i });
    fireEvent.click(bridgeBtnAdmin);

    const composerAdmin = screen.getByRole("textbox") as HTMLTextAreaElement;
    expect(composerAdmin.value).toContain("prévia");
  });

  it("BUG-070 (QA2-001): Dashboard (/) usa useClientSession() sem fetch redundante para /api/auth/session", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/api/auth/session")) {
        return new Response(
          JSON.stringify({
            authenticated: true,
            clientId: "tenant-dash-1",
            name: "Marina Operadora",
            isAdmin: false,
            impersonating: false,
            features: { dashboard: true, leads: true, chat: true, calendario: true, whatsapp: true },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.includes("/api/dashboard/summary")) {
        return new Response(
          JSON.stringify({
            success: true,
            metrics: {
              totalLeads: 10,
              leadsHoje: 2,
              conversasHoje: 3,
              agendamentosHoje: 1,
              instanciasOnline: 1,
              disparosAtivos: 0,
              followUpCampanhas: 0,
              iaInteracoesHoje: 5,
            },
            recentLeads: [],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.includes("/api/account/usage")) {
        return new Response(JSON.stringify({ ok: false }), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true, reminders: [], events: [] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    const { default: DashboardPage } = await import("@/app/page");
    const { ImpersonationBanner } = await import("@/components/layout/impersonation-banner");

    render(
      <>
        <ImpersonationBanner />
        <DashboardPage />
      </>,
    );

    await screen.findByText(/Boa .*?, Marina\.|Bom dia, Marina\.|Boa tarde, Marina\.|Boa noite, Marina\./i);

    const sessionCalls = fetchMock.mock.calls.filter(([u]) => String(u).includes("/api/auth/session"));
    expect(sessionCalls).toHaveLength(1);
  });

  it("BUG-071 (QA2-002): isSessionLiveEdge valida clients.is_active para clientId e actorId (impersonação) sem quebrar modo offline", async () => {
    const { isSessionLiveEdge } = await import("@/lib/auth-edge");

    // 1) Modo offline (placeholder) -> não faz fetch e libera
    process.env.NEXT_PUBLIC_SUPABASE_URL = "https://placeholder.supabase.co";
    process.env.SUPABASE_SERVICE_ROLE_KEY = "test-service-role-secret";
    const offlineFetch = vi.fn();
    vi.stubGlobal("fetch", offlineFetch);

    const offlineStatus = await isSessionLiveEdge("sess-1", "tok-1", {
      clientId: "tenant-off",
      actorId: "tenant-off",
      impersonating: false,
    });
    expect(offlineStatus).toEqual({ checked: false, live: true });
    expect(offlineFetch).not.toHaveBeenCalled();

    // 2) Produção com Supabase real: verifica auth_sessions + clients (clientId e actorId quando impersonando)
    process.env.NEXT_PUBLIC_SUPABASE_URL = "http://127.0.0.1:54321";
    process.env.SUPABASE_SERVICE_ROLE_KEY = "real-service-role-key-for-edge-check";

    const activeMap: Record<string, boolean> = {
      "tenant-target": true,
      "admin-actor": true,
    };

    const restFetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/rest/v1/auth_sessions")) {
        return new Response(
          JSON.stringify([{ id: "sess-1", revoked_at: null, expires_at: "2027-01-01T00:00:00Z" }]),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.includes("/rest/v1/clients")) {
        const match = url.match(/id=eq\.([^&]+)/);
        const id = match ? decodeURIComponent(match[1]) : "";
        return new Response(JSON.stringify([{ is_active: activeMap[id] ?? false }]), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response("not found", { status: 404 });
    });
    vi.stubGlobal("fetch", restFetch);

    // Ativo normal -> live: true
    expect(
      await isSessionLiveEdge("sess-1", "tok-1", {
        clientId: "tenant-target",
        actorId: "tenant-target",
        impersonating: false,
      }),
    ).toEqual({ checked: true, live: true });

    // Tenant alvo desativado -> live: false
    activeMap["tenant-target"] = false;
    expect(
      await isSessionLiveEdge("sess-1", "tok-1", {
        clientId: "tenant-target",
        actorId: "tenant-target",
        impersonating: false,
      }),
    ).toEqual({ checked: true, live: false });

    // Impersonação: tenant alvo ativo, mas actorId (admin) desativado -> live: false
    activeMap["tenant-target"] = true;
    activeMap["admin-actor"] = false;
    expect(
      await isSessionLiveEdge("sess-1", "tok-1", {
        clientId: "tenant-target",
        actorId: "admin-actor",
        impersonating: true,
      }),
    ).toEqual({ checked: true, live: false });
  });
});
