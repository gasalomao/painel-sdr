import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ClientSession } from "@/lib/use-session";

const sessionState = vi.hoisted(() => ({
  session: null as ClientSession | null,
  loading: false,
  clientId: null as string | null,
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ replace: vi.fn(), push: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));

vi.mock("next/dynamic", () => ({
  default: () => function DynamicStub() {
    return null;
  },
}));

vi.mock("@/components/layout/header", () => ({ Header: () => null }));

vi.mock("@/lib/use-session", () => ({
  useClientSession: () => sessionState,
}));

vi.mock("@/components/media-uploader", () => ({
  MediaUploader: () => null,
}));

vi.mock("@/components/lead-intelligence-batch", () => ({
  LeadIntelligenceBatch: () => null,
}));

vi.mock("@/lib/supabase", () => ({
  supabase: {
    from: () => {
      const result = { data: [] };
      const query = {
        select: () => query,
        eq: () => query,
        order: () => query,
        in: () => query,
        limit: () => query,
        then: (resolve: (value: typeof result) => unknown) => Promise.resolve(result).then(resolve),
      };
      return query;
    },
    channel: () => {
      const channel = { on: () => channel, subscribe: () => channel };
      return channel;
    },
    removeChannel: vi.fn(),
  },
}));

vi.mock("@/hooks/use-realtime", () => ({
  subscribeTenantStream: () => () => {},
}));

import {
  SAAS_ADMIN_ONLY_FEATURES,
  SAAS_CLIENT_CONFIGURABLE_FEATURES,
  SAAS_CORE_FEATURES,
} from "@/lib/saas-policy";
import DisparoPage from "@/app/disparo/page";
import { InstagramConnectionTab } from "@/components/instagram/instagram-connection-tab";
import { InstagramDmQueueCockpit } from "@/components/instagram/instagram-dm-queue-cockpit";
import { AiThreadBanner } from "@/components/inbox/ai-thread-banner";
import TokensPage from "@/app/tokens/page";
import { InfoTab, type InfoTabProps } from "@/app/agente/_tabs/info-tab";
import WhatsAppPage from "@/app/whatsapp/page";
import AdminClientesPage from "@/app/admin/clientes/page";
import FollowUpPage from "@/app/follow-up/page";
import { ModelOptions } from "@/components/ai-module-shared";
import { resetGatewayAccountsCacheForTests } from "@/hooks/use-gateway-accounts";

const fetchMock = vi.fn<typeof fetch>();

function setMockSession(next: ClientSession | null, loading = false) {
  sessionState.session = next;
  sessionState.loading = loading;
  sessionState.clientId = next?.clientId ?? null;
}

function buildInfoTabProps(overrides: Partial<InfoTabProps> = {}): InfoTabProps {
  return {
    agentId: 1,
    nomeAgente: "Assistente",
    setNomeAgente: vi.fn(),
    funcaoAgente: "Atendimento",
    setFuncaoAgente: vi.fn(),
    personalidadeAgente: "Cordial",
    setPersonalidadeAgente: vi.fn(),
    tomAgente: "Profissional",
    setTomAgente: vi.fn(),
    isActiveAgente: true,
    setIsActiveAgente: vi.fn(),
    targetModel: "",
    setTargetModel: vi.fn(),
    modelOptions: [],
    isAdmin: false,
    canUseSites: false,
    canConfigureAiModels: false,
    defaultAiModel: "gemini-2.5-flash",
    appUrl: "https://app.example.com",
    setAppUrl: vi.fn(),
    vinculoInstance: "",
    setVinculoInstance: vi.fn(),
    allInstances: [],
    savingVinculo: false,
    onSaveVinculo: vi.fn(),
    messageBufferSeconds: 3,
    setMessageBufferSeconds: vi.fn(),
    humanizeMessages: false,
    setHumanizeMessages: vi.fn(),
    splitIntensity: 3,
    setSplitIntensity: vi.fn(),
    typingDelayMode: "fixed",
    setTypingDelayMode: vi.fn(),
    typingDelaySeconds: 2,
    setTypingDelaySeconds: vi.fn(),
    typingDelayMinSeconds: 1,
    setTypingDelayMinSeconds: vi.fn(),
    typingDelayMaxSeconds: 3,
    setTypingDelayMaxSeconds: vi.fn(),
    customGoalEnabled: false,
    setCustomGoalEnabled: vi.fn(),
    customGoalText: "",
    setCustomGoalText: vi.fn(),
    customGoalPauseMode: "timed",
    setCustomGoalPauseMode: vi.fn(),
    customGoalPauseMinutes: 30,
    setCustomGoalPauseMinutes: vi.fn(),
    webSearchEnabled: false,
    setWebSearchEnabled: vi.fn(),
    reasoningMode: 0,
    setReasoningMode: vi.fn(),
    leadIntelligenceEnabled: false,
    setLeadIntelligenceEnabled: vi.fn(),
    saveIdentity: vi.fn(async () => true),
    savingConfig: false,
    toggleAgentActive: vi.fn(),
    calendarEnabled: false,
    setCalendarEnabled: vi.fn(),
    googleJson: "",
    setGoogleJson: vi.fn(),
    onTestGoogle: vi.fn(),
    calendarDefaultDuration: 30,
    setCalendarDefaultDuration: vi.fn(),
    calendarGenerateMeet: false,
    setCalendarGenerateMeet: vi.fn(),
    calendarSendMeetLink: false,
    setCalendarSendMeetLink: vi.fn(),
    calendarOptionalFields: {},
    setCalendarOptionalFields: vi.fn(),
    calendarAutoCapture: { telefone: true, empresa: true, necessidade: true },
    setCalendarAutoCapture: vi.fn(),
    saveCalendarConfig: vi.fn(async () => true),
    isScheduler: false,
    setIsScheduler: vi.fn(),
    reminders: [],
    setReminders: vi.fn(),
    autoPromoteAfter: 0,
    setAutoPromoteAfter: vi.fn(),
    notifyOwner: false,
    setNotifyOwner: vi.fn(),
    ownerPhone: "",
    setOwnerPhone: vi.fn(),
    ownerSummaryEnabled: false,
    setOwnerSummaryEnabled: vi.fn(),
    ownerSummaryPrompt: "",
    setOwnerSummaryPrompt: vi.fn(),
    ownerSummaryModel: "",
    setOwnerSummaryModel: vi.fn(),
    autoPromoteFrom: "",
    setAutoPromoteFrom: vi.fn(),
    autoPromoteTo: "",
    setAutoPromoteTo: vi.fn(),
    autoPromoteDisabled: true,
    setAutoPromoteDisabled: vi.fn(),
    pauseAfterSchedule: 0,
    setPauseAfterSchedule: vi.fn(),
    kanbanColumns: [],
    webhookUrl: "https://app.example.com/api/webhook",
    onSyncWebhook: vi.fn(),
    prompt: "",
    setPrompt: vi.fn(),
    promptRef: { current: null },
    insertVariable: vi.fn(),
    insertKbVariable: vi.fn(),
    savePrompt: vi.fn(async () => true),
    knowledge: [],
    previewSample: {
      nome_empresa: "Clínica Exemplo",
      ramo_negocio: "Saúde",
      telefone: "5511999990000",
    },
    setPreviewSample: vi.fn(),
    previewOpen: false,
    setPreviewOpen: vi.fn(),
    previewLeads: [],
    previewLeadsLoading: false,
    loadPreviewLeads: vi.fn(),
    previewSelectedLeadId: null,
    applyLeadToSample: vi.fn(),
    previewLeadQuery: "",
    setPreviewLeadQuery: vi.fn(),
    sitePreviewAutoDetect: false,
    setSitePreviewAutoDetect: vi.fn(),
    sdrEnrichmentDossierEnabled: false,
    setSdrEnrichmentDossierEnabled: vi.fn(),
    sitePreviewConfirmBeforeLink: false,
    setSitePreviewConfirmBeforeLink: vi.fn(),
    sitePreviewEvalPrompt: "",
    setSitePreviewEvalPrompt: vi.fn(),
    sitePreviewPingMessage: "",
    setSitePreviewPingMessage: vi.fn(),
    sitePreviewEvalModel: "",
    setSitePreviewEvalModel: vi.fn(),
    showNovoK: false,
    setShowNovoK: vi.fn(),
    novoKTitle: "",
    setNovoKTitle: vi.fn(),
    novoKContent: "",
    setNovoKContent: vi.fn(),
    salvarNovoKnowledge: vi.fn(),
    editKId: null,
    editKTitle: "",
    setEditKTitle: vi.fn(),
    editKContent: "",
    setEditKContent: vi.fn(),
    iniciarEdicaoKnowledge: vi.fn(),
    cancelarEdicaoKnowledge: vi.fn(),
    salvarEdicaoKnowledge: vi.fn(),
    deletarKnowledge: vi.fn(),
    ...overrides,
  };
}

function installDefaultFetchMock() {
  fetchMock.mockImplementation(async (input) => {
    const url = String(input);
    if (url === "/api/auth/session") {
      return Response.json(
        sessionState.session ?? { authenticated: false, clientId: null },
      );
    }
    if (url === "/api/campaigns") {
      return Response.json({
        success: true,
        campaigns: [
          {
            id: "camp-ig-1",
            name: "Campanha IG",
            instance_name: "ig_conta",
            channel: "instagram",
            outreach_channel: "instagram",
            message_template: "Olá",
            status: "draft",
            total_targets: 1,
            sent_count: 0,
            failed_count: 0,
            min_interval_seconds: 30,
            max_interval_seconds: 60,
            allowed_start_hour: 9,
            allowed_end_hour: 20,
            created_at: "2026-10-01T10:00:00Z",
          },
        ],
      });
    }
    if (url.startsWith("/api/prospeccao-sites/mentor-metrics")) {
      return Response.json({
        ok: true,
        metrics: {
          overall: {
            sent: 10,
            responded: 4,
            preview_accepted: 2,
            taxa_resposta_1a_msg: 40,
            taxa_aceite_previa: 20,
          },
          by_instance: [{ key: "chip-1", sent: 10, responded: 4, preview_accepted: 2, taxa_resposta_1a_msg: 40 }],
        },
        ab_campaigns: [],
      });
    }
    if (url.startsWith("/api/instagram/connections")) {
      return Response.json({
        ok: true,
        connections: [],
        webhookUrl: "https://app.example.com/api/webhooks/instagram",
        oauthConfigured: false,
      });
    }
    if (url.startsWith("/api/instagram/dm-queue")) {
      return Response.json({
        ok: true,
        items: [
          {
            id: "dm-1",
            company_name: "Clínica Alpha",
            ig_username: "clinicaalpha",
            copy_text: "Oi pessoal da Clínica Alpha!",
            status: url.includes("status=sent") ? "sent" : "pending",
          },
        ],
        stats: { sentToday: 1, dailyCap: 15, pendingCount: 1, repliedCount: 0, skippedCount: 0 },
        governor: { allowed: true, dailyCap: 15, hourlyCap: 5, reason: null, tier: "warm" },
      });
    }
    if (url.startsWith("/api/tokens")) {
      return Response.json({
        success: true,
        notReady: false,
        totals: { prompt: 100, completion: 50, total: 150, cost: 0.01, costBrl: 0.05, calls: 1, brlRate: 5 },
        bySource: [],
        bySourceLabel: [],
        byModel: [],
        byDayStacked: [],
        recent: [],
        pricingState: { source: "fallback", fetchedAt: Date.now(), modelCount: 1 },
        byClient: null,
        isAdminView: Boolean(sessionState.session?.isAdmin && !sessionState.session?.impersonating),
      });
    }
    if (url.startsWith("/api/admin/clients")) {
      return Response.json({ ok: true, clients: [] });
    }
    if (url === "/api/gateway-proxy") {
      return Response.json({
        success: true,
        status: {
          accounts: [
            { name: "acc-1", provider: "gemini", label: "Conta Principal" },
          ],
        },
      });
    }
    if (url.startsWith("/api/leads/lookup")) {
      return Response.json({ ok: true, leads: [] });
    }
    if (url.startsWith("/api/instances")) {
      return Response.json({ ok: true, instances: [] });
    }
    if (url.startsWith("/api/whatsapp")) {
      return Response.json({ success: true, instances: [], connections: [], agents: [] });
    }
    if (url.startsWith("/api/ai-models")) {
      return Response.json({ success: true, models: [] });
    }
    if (url.startsWith("/api/followup") || url.startsWith("/api/kanban-columns") || url.startsWith("/api/system/health") || url.startsWith("/api/agent/settings")) {
      return Response.json({ ok: true, success: true, campaigns: [], columns: [], agents: [] });
    }
    return Response.json({ ok: true, success: true });
  });
}

beforeEach(() => {
  fetchMock.mockReset();
  resetGatewayAccountsCacheForTests();
  installDefaultFetchMock();
  vi.stubGlobal("fetch", fetchMock);
  vi.spyOn(window, "scrollTo").mockImplementation(() => {});
  Element.prototype.scrollIntoView = vi.fn();
});

afterEach(async () => {
  await act(async () => {});
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("Lote 1 UI — Gates de Admin, Feature Matrix & Anti-Vazamento", () => {
  it("BUG-002: DisparoPage bloqueia mentor-metrics, presets Mentor e links /prospeccao-sites e /configuracoes para não-admin e admin impersonando", async () => {
    for (const sessionCase of [
      { authenticated: true, clientId: "tenant-saas", isAdmin: false, impersonating: false },
      { authenticated: true, clientId: "tenant-imp", isAdmin: true, impersonating: true },
    ]) {
      setMockSession(sessionCase);
      fetchMock.mockClear();
      render(<DisparoPage />);

      await screen.findByText("Campanha IG");
      expect(
        fetchMock.mock.calls.some(([url]) => String(url).includes("/api/prospeccao-sites/mentor-metrics")),
      ).toBe(false);
      expect(screen.queryByRole("link", { name: /Fila DM 1-Clique/i })).not.toBeInTheDocument();
      expect(document.querySelector('a[href*="/prospeccao-sites"]')).toBeNull();

      fireEvent.click(screen.getByRole("button", { name: "Nova campanha", exact: true }));
      expect(screen.queryByRole("button", { name: /Abridor 2-Step \(Mentor\)/i })).not.toBeInTheDocument();
      expect(screen.queryByRole("button", { name: /Abridor Vídeo/i })).not.toBeInTheDocument();

      fireEvent.click(screen.getByRole("checkbox", { name: "Personalizar mensagem com IA", exact: true }));
      expect(document.querySelector('a[href="/configuracoes"]')).toBeNull();
      cleanup();
    }

    setMockSession({ authenticated: true, clientId: "admin-1", isAdmin: true, impersonating: false });
    fetchMock.mockClear();
    render(<DisparoPage />);

    await screen.findByText("Campanha IG");
    await waitFor(() =>
      expect(
        fetchMock.mock.calls.some(([url]) => String(url).includes("/api/prospeccao-sites/mentor-metrics")),
      ).toBe(true),
    );
    expect(document.querySelector('a[href*="/prospeccao-sites?tab=fila-ig"]')).not.toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Nova campanha", exact: true }));
    expect(screen.getByRole("button", { name: /Abridor 2-Step \(Mentor\)/i })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Abridor Vídeo/i })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("checkbox", { name: "Personalizar mensagem com IA", exact: true }));
    expect(document.querySelector('a[href="/configuracoes"]')).not.toBeNull();
  });

  it("BUG-003: InstagramConnectionTab oculta link /prospeccao-sites?tab=fila-ig para não-admin/impersonating e InstagramDmQueueCockpit parametriza marca/agente", async () => {
    setMockSession({ authenticated: true, clientId: "tenant-saas", isAdmin: false, impersonating: false });
    render(<InstagramConnectionTab agents={[{ id: 1, name: "Agente" }]} />);
    await screen.findByText("Nenhuma conta oficial conectada ainda");
    expect(document.querySelector('a[href*="/prospeccao-sites?tab=fila-ig"]')).toBeNull();
    cleanup();

    setMockSession({ authenticated: true, clientId: "tenant-imp", isAdmin: true, impersonating: true });
    render(<InstagramConnectionTab agents={[{ id: 1, name: "Agente" }]} />);
    await screen.findByText("Nenhuma conta oficial conectada ainda");
    expect(document.querySelector('a[href*="/prospeccao-sites?tab=fila-ig"]')).toBeNull();
    cleanup();

    setMockSession({ authenticated: true, clientId: "admin-1", isAdmin: true, impersonating: false });
    render(<InstagramConnectionTab agents={[{ id: 1, name: "Agente" }]} />);
    await screen.findByText("Nenhuma conta oficial conectada ainda");
    expect(document.querySelector('a[href="/prospeccao-sites?tab=fila-ig"]')).not.toBeNull();
    cleanup();

    render(<InstagramDmQueueCockpit />);
    await screen.findByText(/Cockpit · Fila DM 1-Clique/i);
    expect(document.body.textContent).not.toContain("Sarah");
    expect(document.body.textContent).not.toContain("Proposta Salomão AI");
    cleanup();

    render(<InstagramDmQueueCockpit agentName="Luna" proposalLabel="Proposta Acme" />);
    await screen.findByText(/copy de Luna pronta/i);
    fireEvent.click(screen.getByRole("tab", { name: /Enviadas/i }));
    fireEvent.click(await screen.findByRole("button", { name: /Registrar Resposta/i }));
    expect(screen.getByText("Proposta Acme")).toBeInTheDocument();
  });

  it("BUG-007: AiThreadBanner falha fechado no loading, TokensPage oculta Diagnosticar, InfoTab oculta /configuracoes e WhatsAppPage oculta Sarah / Sites", async () => {
    // 1. AiThreadBanner com sessão nula (loading) não vaza texto de sites/X1
    setMockSession(null, true);
    render(
      <AiThreadBanner
        conversationId="5511999999999@s.whatsapp.net"
        botStatus="paused_manual"
        resumeAt={null}
        instanceName="inst-1"
      />,
    );
    expect(screen.getByText("Atendimento humano")).toBeInTheDocument();
    expect(screen.queryByText(/Handoff Humano \/ X1/i)).not.toBeInTheDocument();
    cleanup();

    // 2. TokensPage oculta Diagnosticar para não-admin e impersonating
    setMockSession({ authenticated: true, clientId: "tenant-saas", isAdmin: false, impersonating: false });
    render(<TokensPage />);
    await screen.findByText("Tokens IA");
    expect(screen.queryByRole("button", { name: "Diagnosticar" })).not.toBeInTheDocument();
    cleanup();

    setMockSession({ authenticated: true, clientId: "admin-1", isAdmin: true, impersonating: false });
    render(<TokensPage />);
    await screen.findByText("Tokens IA");
    expect(screen.getByRole("button", { name: "Diagnosticar" })).toBeInTheDocument();
    cleanup();

    // 3. InfoTab não exibe link /configuracoes quando isAdmin=false (mesmo com canConfigureAiModels=true)
    render(<InfoTab {...buildInfoTabProps({ isAdmin: false, canConfigureAiModels: true, modelOptions: [] })} />);
    expect(document.querySelector('a[href="/configuracoes"]')).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /Avançado/i }));
    expect(document.querySelector('a[href="/configuracoes"]')).toBeNull();
    cleanup();

    render(<InfoTab {...buildInfoTabProps({ isAdmin: true, canConfigureAiModels: true, modelOptions: [] })} />);
    expect(document.querySelector('a[href="/configuracoes"]')).not.toBeNull();
    cleanup();

    // 4. WhatsAppPage oculta menções a Sarah / Sites para não-admin e impersonating
    setMockSession({ authenticated: true, clientId: "tenant-saas", isAdmin: false, impersonating: false });
    render(<WhatsAppPage />);
    await screen.findByText("Checklist de Canal Confiável");
    expect(document.body.textContent).not.toContain("Sarah");
    expect(document.body.textContent).not.toContain("Sarah / Sites");
    cleanup();

    setMockSession({ authenticated: true, clientId: "admin-1", isAdmin: true, impersonating: false });
    render(<WhatsAppPage />);
    await screen.findByText("Checklist de Canal Confiável");
    expect(document.body.textContent).toContain("Sarah / Sites");
  });

  it("BUG-008: SAAS_CLIENT_CONFIGURABLE_FEATURES e AdminClientesPage excluem admin-only e incluem proposals, referrals e b2b_enrichment", async () => {
    const keys = SAAS_CLIENT_CONFIGURABLE_FEATURES.map((f) => f.key);
    for (const coreKey of SAAS_CORE_FEATURES) {
      expect(keys).toContain(coreKey);
    }
    expect(keys).toContain("proposals");
    expect(keys).toContain("referrals");
    expect(keys).toContain("b2b_enrichment");
    for (const adminKey of SAAS_ADMIN_ONLY_FEATURES) {
      expect(keys).not.toContain(adminKey);
    }

    setMockSession({ authenticated: true, clientId: "admin-1", isAdmin: true, impersonating: false });
    render(<AdminClientesPage />);
    fireEvent.click(await screen.findByRole("button", { name: /Novo cliente/i }));

    expect(await screen.findByLabelText("Propostas Comerciais")).toBeInTheDocument();
    expect(screen.getByLabelText("Indicações")).toBeInTheDocument();
    expect(screen.getByLabelText("Enriquecimento B2B")).toBeInTheDocument();

    expect(screen.queryByLabelText("Sites IA")).not.toBeInTheDocument();
    expect(screen.queryByLabelText("Prospecção Sites IA")).not.toBeInTheDocument();
    expect(screen.queryByLabelText("Closer Sites IA")).not.toBeInTheDocument();
    expect(screen.queryByLabelText("Aquecer Chips")).not.toBeInTheDocument();
    expect(screen.queryByLabelText("Configurações")).not.toBeInTheDocument();
    expect(screen.queryByLabelText("Histórico IA")).not.toBeInTheDocument();
  });

  it("BUG-059: useGatewayAccounts (ModelOptions e FollowUpPage) não chama /api/gateway-proxy para cliente SaaS nem impersonating", async () => {
    const models = [{ id: "gateway:gemini-2.5-pro", rawId: "gemini-2.5-pro", name: "Gemini Pro", provider: "gateway" }];

    for (const sessionCase of [
      { authenticated: true, clientId: "tenant-saas", isAdmin: false, impersonating: false },
      { authenticated: true, clientId: "tenant-imp", isAdmin: true, impersonating: true },
    ]) {
      setMockSession(sessionCase);
      fetchMock.mockClear();
      render(
        <select aria-label="Modelo">
          <ModelOptions models={models} />
        </select>,
      );
      await act(async () => {});
      expect(
        fetchMock.mock.calls.some(([url]) => String(url).includes("/api/gateway-proxy")),
      ).toBe(false);
      cleanup();
    }

    setMockSession({ authenticated: true, clientId: "tenant-saas", isAdmin: false, impersonating: false });
    fetchMock.mockClear();
    render(<FollowUpPage />);
    await act(async () => {});
    expect(
      fetchMock.mock.calls.some(([url]) => String(url).includes("/api/gateway-proxy")),
    ).toBe(false);
    cleanup();

    setMockSession({ authenticated: true, clientId: "admin-1", isAdmin: true, impersonating: false });
    fetchMock.mockClear();
    render(
      <select aria-label="Modelo">
        <ModelOptions models={models} />
      </select>,
    );
    await waitFor(() =>
      expect(
        fetchMock.mock.calls.some(([url]) => String(url).includes("/api/gateway-proxy")),
      ).toBe(true),
    );
  });
});
