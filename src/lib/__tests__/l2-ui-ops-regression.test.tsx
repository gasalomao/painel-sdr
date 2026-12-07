import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { ConfirmDialogHost } from "@/components/ui/confirm-dialog";
import type { ClientSession } from "@/lib/use-session";

const hoisted = vi.hoisted(() => ({
  toastError: vi.fn(),
  toastSuccess: vi.fn(),
  toastWarning: vi.fn(),
  toastInfo: vi.fn(),
  subscribeTenantStream: vi.fn<
    (opts: {
      topics?: string[];
      enabled?: boolean;
      onEvent?: (ev: { topic?: string; eventType?: string; ts?: string; record?: Record<string, unknown> }) => void;
      onStatusChange?: (connected: boolean) => void;
    }) => () => void
  >(),
  session: {
    authenticated: true,
    clientId: "tenant-l2-test",
    isAdmin: true,
    impersonating: false,
    canConfigureAiModels: true,
    defaultAiModel: "gemini-2.5-flash",
    features: { automacao: true, disparo: true, followup: true },
  } as ClientSession,
}));

vi.mock("sonner", () => ({
  Toaster: () => null,
  toast: {
    error: hoisted.toastError,
    success: hoisted.toastSuccess,
    warning: hoisted.toastWarning,
    info: hoisted.toastInfo,
  },
}));

vi.mock("@/components/layout/header", () => ({ Header: () => null }));
vi.mock("@/components/media-uploader", () => ({ MediaUploader: () => null }));
vi.mock("@/components/lead-intelligence-batch", () => ({ LeadIntelligenceBatch: () => null }));
vi.mock("@/app/automacao/AutomationLogs", () => ({ AutomationLogs: () => null }));
vi.mock("@/components/ai-module-shared", () => ({
  ModelOptions: () => <option value="modelo-teste">Modelo Teste</option>,
  RadixModelOptions: () => null,
}));
vi.mock("@/lib/use-session", () => ({
  useClientSession: () => ({
    session: hoisted.session,
    loading: false,
    clientId: hoisted.session.clientId ?? "tenant-l2-test",
  }),
}));
vi.mock("@/hooks/use-realtime", () => ({
  subscribeTenantStream: (opts: {
    topics?: string[];
    enabled?: boolean;
    onEvent?: (ev: { topic?: string; eventType?: string; ts?: string; record?: Record<string, unknown> }) => void;
    onStatusChange?: (connected: boolean) => void;
  }) => hoisted.subscribeTenantStream(opts),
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

import AquecerChipsPage from "@/app/aquecer-chips/page";
import { AnchorContactsManager } from "@/components/warmup/anchor-contacts-manager";
import { MmzapLiveMonitor } from "@/components/warmup/mmzap-live-monitor";
import { MmzapPairModal } from "@/components/warmup/mmzap-pair-modal";
import AutomacaoPage from "@/app/automacao/page";
import DisparoPage from "@/app/disparo/page";
import FollowUpPage from "@/app/follow-up/page";
import { SaveButton } from "@/app/agente/_components/save-button";
import { AgentSwitcher } from "@/app/agente/_components/agent-switcher";
import { InfoTab, type InfoTabProps } from "@/app/agente/_tabs/info-tab";
import AgentePage from "@/app/agente/page";

const fetchMock = vi.fn<typeof fetch>();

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
    autoPromoteAfter: 30,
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
    autoPromoteDisabled: false,
    setAutoPromoteDisabled: vi.fn(),
    pauseAfterSchedule: 120,
    setPauseAfterSchedule: vi.fn(),
    kanbanColumns: [],
    webhookUrl: "https://app.example.com/api/webhooks/whatsapp?agentId=1",
    onSyncWebhook: vi.fn(),
    prompt: "",
    setPrompt: vi.fn(),
    promptRef: { current: null },
    insertVariable: vi.fn(),
    insertKbVariable: vi.fn(),
    savePrompt: vi.fn(async () => true),
    knowledge: [],
    previewSample: { nome_negocio: "Padaria Teste", ramo_negocio: "Alimentação", remoteJid: "5511999999999@s.whatsapp.net" },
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
    sitePreviewConfirmBeforeLink: true,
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

function buildWarmupChip(name: string, connectionStatus: "open" | "close", quarantined = false) {
  return {
    instance_name: name,
    connection_status: connectionStatus,
    phone_number: connectionStatus === "open" ? "5511999990002" : "5511999990001",
    orphan: false,
    config: {
      instance_name: name,
      enabled: true,
      stage: 2,
      daily_target: 20,
      sent_today: 0,
      received_today: 0,
      days_active: 5,
      health_score: 100,
      is_quarantined: quarantined,
      permanently_banned: false,
    },
  };
}

beforeEach(() => {
  fetchMock.mockReset();
  hoisted.toastError.mockReset();
  hoisted.toastSuccess.mockReset();
  hoisted.toastWarning.mockReset();
  hoisted.toastInfo.mockReset();
  hoisted.subscribeTenantStream.mockReset();
  hoisted.subscribeTenantStream.mockReturnValue(() => {});
  localStorage.clear();
  vi.stubGlobal("fetch", fetchMock);
  vi.spyOn(window, "alert").mockImplementation(() => {});
  vi.spyOn(window, "confirm").mockReturnValue(true);
  vi.spyOn(window, "scrollTo").mockImplementation(() => {});
  Element.prototype.scrollIntoView = vi.fn();
});

afterEach(async () => {
  await act(async () => {});
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("Lote 2 UI Ops — Regressão BUG-016, BUG-020, BUG-021, BUG-022, BUG-023", () => {
  describe("BUG-016: Hotswap alinhado ao contrato real de POST /api/whatsapp/hotswap", () => {
    it("exibe contagens reais (migrated_agent_ids, migrated_campaigns, migrated_followups, migrated_automations) e fecha modal", async () => {
      fetchMock.mockImplementation(async (input, init) => {
        const url = String(input);
        if (url === "/api/whatsapp/hotswap" && init?.method === "POST") {
          return Response.json({
            success: true,
            migrated_agent_ids: [10, 20],
            migrated_campaigns: 3,
            migrated_followups: 4,
            migrated_automations: 5,
          });
        }
        if (url === "/api/warmup") {
          return Response.json({
            success: true,
            data: {
              instances: [buildWarmupChip("chip-caido", "close", true), buildWarmupChip("chip-estepe", "open")],
              logs: [],
              anchors: [],
              self_healing_log: [],
              stats: { totalChips: 2, activeWarmup: 2, totalSentToday: 0, totalReceivedToday: 0, mmzapInboundToday: 0 },
            },
          });
        }
        if (url.startsWith("/api/warmup/external-shield")) return Response.json({ ok: true, diagnostics: [], self_healing_log: [] });
        if (url === "/api/warmup/groups") return Response.json({ success: true, groups: [], queue: null });
        if (url === "/api/warmup/mmzap-browser") return Response.json({ success: true, data: {} });
        if (url === "/api/ai-models") return Response.json({ success: true, models: [] });
        return Response.json({ success: true });
      });

      render(<AquecerChipsPage />);
      const openBtn = await screen.findByRole("button", { name: /Substituir \(Hotswap\)/i });
      fireEvent.click(openBtn);

      const confirmBtn = await screen.findByRole("button", { name: "Confirmar Hotswap" });
      fireEvent.click(confirmBtn);

      await waitFor(() => {
        expect(hoisted.toastSuccess).toHaveBeenCalledWith(
          expect.stringMatching(/2 agente\(s\).*3 campanha\(s\).*4 follow-up\(s\).*5 automação/),
        );
      });
      await waitFor(() => {
        expect(screen.queryByRole("button", { name: "Confirmar Hotswap" })).not.toBeInTheDocument();
      });
    });

    it("trata falha HTTP e exceção de rede no catch sem fechar o modal", async () => {
      let rejectNext = false;
      fetchMock.mockImplementation(async (input, init) => {
        const url = String(input);
        if (url === "/api/whatsapp/hotswap" && init?.method === "POST") {
          if (rejectNext) throw new Error("network down");
          return Response.json({ success: false, error: "Estepe desconectado" }, { status: 400 });
        }
        if (url === "/api/warmup") {
          return Response.json({
            success: true,
            data: {
              instances: [buildWarmupChip("chip-caido", "close", true), buildWarmupChip("chip-estepe", "open")],
              logs: [],
              anchors: [],
              self_healing_log: [],
              stats: { totalChips: 2, activeWarmup: 2, totalSentToday: 0, totalReceivedToday: 0, mmzapInboundToday: 0 },
            },
          });
        }
        if (url.startsWith("/api/warmup/external-shield")) return Response.json({ ok: true, diagnostics: [], self_healing_log: [] });
        if (url === "/api/warmup/groups") return Response.json({ success: true, groups: [], queue: null });
        if (url === "/api/warmup/mmzap-browser") return Response.json({ success: true, data: {} });
        if (url === "/api/ai-models") return Response.json({ success: true, models: [] });
        return Response.json({ success: true });
      });

      render(<AquecerChipsPage />);
      fireEvent.click(await screen.findByRole("button", { name: /Substituir \(Hotswap\)/i }));

      const confirmBtn = await screen.findByRole("button", { name: "Confirmar Hotswap" });
      fireEvent.click(confirmBtn);
      await waitFor(() => expect(hoisted.toastError).toHaveBeenCalledWith("Estepe desconectado"));
      expect(screen.getByRole("button", { name: "Confirmar Hotswap" })).toBeInTheDocument();

      rejectNext = true;
      fireEvent.click(screen.getByRole("button", { name: "Confirmar Hotswap" }));
      await waitFor(() => expect(hoisted.toastError).toHaveBeenCalledWith("Erro de rede ao executar Hotswap."));
    });
  });

  describe("BUG-023: Warmup handlers com catch + toast.error e trava busyId", () => {
    it("aplica busyId e catch com toast.error em handleDeleteGroup", async () => {
      let resolveDelete!: (r: Response) => void;
      let deleteMode: "pending" | "reject" = "pending";
      let deleteCalls = 0;

      fetchMock.mockImplementation(async (input, init) => {
        const url = String(input);
        if (url.startsWith("/api/warmup/groups?id=") && init?.method === "DELETE") {
          deleteCalls += 1;
          if (deleteMode === "reject") throw new Error("offline");
          return new Promise<Response>((resolve) => {
            resolveDelete = resolve;
          });
        }
        if (url === "/api/warmup/groups") {
          return Response.json({
            success: true,
            groups: [{ id: "grp-1", name: "Grupo Teste", invite_code: "ABC123", member_count: 10, status: "active" }],
            queue: null,
          });
        }
        if (url === "/api/warmup") {
          return Response.json({
            success: true,
            data: { instances: [], logs: [], anchors: [], self_healing_log: [], stats: { totalChips: 0, activeWarmup: 0, totalSentToday: 0, totalReceivedToday: 0, mmzapInboundToday: 0 } },
          });
        }
        if (url.startsWith("/api/warmup/external-shield")) return Response.json({ ok: true, diagnostics: [], self_healing_log: [] });
        if (url === "/api/warmup/mmzap-browser") return Response.json({ success: true, data: {} });
        if (url === "/api/ai-models") return Response.json({ success: true, models: [] });
        return Response.json({ success: true });
      });

      render(<AquecerChipsPage />);
      fireEvent.click(await screen.findByRole("tab", { name: /Grupos/i }));

      const deleteBtn = await screen.findByRole("button", { name: "Remover grupo Grupo Teste" });
      fireEvent.click(deleteBtn);
      expect(deleteBtn).toBeDisabled();
      fireEvent.click(deleteBtn);
      expect(deleteCalls).toBe(1);

      await act(async () => {
        resolveDelete(Response.json({ success: false, error: "Erro ao remover" }, { status: 500 }));
      });
      await waitFor(() => expect(hoisted.toastError).toHaveBeenCalledWith("Erro ao remover"));
      expect(deleteBtn).not.toBeDisabled();

      deleteMode = "reject";
      fireEvent.click(deleteBtn);
      await waitFor(() => expect(hoisted.toastError).toHaveBeenCalledWith("Erro de rede ao remover grupo."));
    });

    it("aplica busyId e catch com toast.error em handlePromote no MmzapLiveMonitor", async () => {
      let rejectPromote!: (err: Error) => void;
      let promoteCalls = 0;

      fetchMock.mockImplementation(async (input, init) => {
        const url = String(input);
        if (url.startsWith("/api/warmup/external-shield") && (!init || !init.method)) {
          return Response.json({
            ok: true,
            entries: [
              {
                id: "q-1",
                instance_name: "chip-1",
                canonical_sender_phone: "5511988887777",
                seen_count: 2,
                last_seen_at: "2026-10-21T12:00:00Z",
                message_preview: "Oi!",
                promoted_to_crm_at: null,
              },
            ],
          });
        }
        if (url === "/api/warmup/external-shield" && init?.method === "POST") {
          promoteCalls += 1;
          return new Promise<Response>((_resolve, reject) => {
            rejectPromote = reject;
          });
        }
        return Response.json({ ok: true });
      });

      render(
        <MmzapLiveMonitor
          chips={[]}
          diagnostics={[]}
          selfHealingLog={[]}
          styles={{}}
          selfHealingBusy={false}
          onRunSelfHealing={vi.fn(async () => {})}
          onRefreshAll={vi.fn(async () => {})}
        />,
      );

      const promoteBtn = await screen.findByRole("button", { name: /Promover p\/ CRM/i });
      fireEvent.click(promoteBtn);
      expect(promoteBtn).toBeDisabled();
      fireEvent.click(promoteBtn);
      expect(promoteCalls).toBe(1);

      await act(async () => {
        rejectPromote(new Error("offline"));
      });
      await waitFor(() => expect(hoisted.toastError).toHaveBeenCalledWith("Erro de rede ao promover o contato."));
      expect(promoteBtn).not.toBeDisabled();
    });

    it("captura rejeições com toast.error em AnchorContactsManager e MmzapPairModal", async () => {
      fetchMock.mockRejectedValue(new Error("offline"));

      render(
        <AnchorContactsManager
          anchors={[]}
          styles={{}}
          onChanged={vi.fn(async () => {})}
        />,
      );

      fireEvent.change(screen.getByLabelText("Nome da âncora"), { target: { value: "Âncora João" } });
      fireEvent.change(screen.getByLabelText(/Número WhatsApp/), { target: { value: "11999998888" } });
      fireEvent.click(screen.getByRole("button", { name: /Adicionar âncora/i }));

      await waitFor(() => {
        expect(hoisted.toastError).toHaveBeenCalledWith("Erro de rede ao salvar contato âncora.");
      });

      cleanup();
      hoisted.toastError.mockReset();

      render(
        <MmzapPairModal
          open
          instanceName="chip-1"
          initialMode="pair"
          styles={{}}
          onOpenChange={vi.fn()}
          onCompleted={vi.fn(async () => {})}
        />,
      );

      await waitFor(() => {
        expect(hoisted.toastError).toHaveBeenCalledWith("Erro de rede ao abrir o navegador do worker.");
      });
    });
  });

  describe("BUG-020: Automação — typing_delay default, pauseAutomation e deleteAutomation", () => {
    it("inclui typing_delay e typing_delay_mode ao criar, checa res.ok em pauseAutomation e remove item em deleteAutomation", async () => {
      let pauseStatus = 500;
      fetchMock.mockImplementation(async (input, init) => {
        const url = String(input);
        if (url === "/api/auth/session") return Response.json({ authenticated: true });
        if (url === "/api/automations" && !init?.method) {
          return Response.json({
            success: true,
            automations: [
              {
                id: "auto-run",
                name: "Automação Ativa",
                agent_id: 1,
                instance_name: "inst-1",
                niches: ["clínica"],
                regions: ["SP"],
                scrape_filters: {},
                scrape_max_leads: 50,
                dispatch_template: "Oi",
                dispatch_min_interval: 60,
                dispatch_max_interval: 180,
                dispatch_personalize: false,
                dispatch_humanize: false,
                dispatch_ai_model: null,
                dispatch_ai_prompt: null,
                dispatch_media_url: null,
                dispatch_media_type: null,
                dispatch_media_caption: null,
                dispatch_media_file_name: null,
                dispatch_media_mimetype: null,
                lead_intelligence_enabled: false,
                followup_enabled: false,
                followup_steps: [],
                followup_min_interval: 60,
                followup_max_interval: 240,
                followup_ai_enabled: false,
                followup_ai_model: null,
                followup_ai_prompt: null,
                allowed_start_hour: 9,
                allowed_end_hour: 20,
                phase: "dispatching",
                status: "running",
                scraped_count: 0,
                last_error: null,
                started_at: null,
                finished_at: null,
                campaign_id: null,
                followup_campaign_id: null,
              },
            ],
          });
        }
        if (url === "/api/automations/auto-run/pause" && init?.method === "POST") {
          return Response.json({ success: pauseStatus === 200, error: "Erro servidor" }, { status: pauseStatus });
        }
        if (url === "/api/automations/auto-run" && init?.method === "DELETE") {
          return Response.json({ success: true });
        }
        if (url === "/api/automations" && init?.method === "POST") {
          return Response.json({ success: true, automation: { id: "auto-new" } });
        }
        if (url === "/api/instances?scope=tenant&channel=all") {
          return Response.json({ success: true, instances: [{ instance_name: "inst-1" }] });
        }
        return Response.json({ success: true, agents: [], instances: [], models: [] });
      });

      render(
        <>
          <AutomacaoPage />
          <ConfirmDialogHost />
        </>,
      );

      // 1. pauseAutomation falha com 500 -> não muda para "Pausada"
      const pauseBtn = await screen.findByRole("button", { name: /Pausar/i });
      fireEvent.click(pauseBtn);
      await waitFor(() => expect(hoisted.toastError).toHaveBeenCalledWith(expect.stringContaining("Erro ao pausar automação")));
      expect(screen.getByText("Disparando")).toBeInTheDocument();

      // pauseAutomation com 200 -> muda para "Pausada"
      pauseStatus = 200;
      fireEvent.click(screen.getByRole("button", { name: /Pausar/i }));
      await waitFor(() => expect(screen.getByText("Pausada")).toBeInTheDocument());

      // 2. Criar nova automação -> envia typing_delay e typing_delay_mode
      fireEvent.click(screen.getByRole("button", { name: "Nova automação" }));
      fireEvent.change(screen.getByLabelText("Nome da automação"), { target: { value: "Nova Auto" } });
      fireEvent.change(screen.getByLabelText("Instância WhatsApp"), { target: { value: "inst-1" } });
      fireEvent.click(screen.getByRole("button", { name: "Salvar Rascunho" }));

      await waitFor(() => expect(fetchMock.mock.calls.some(([u, i]) => u === "/api/automations" && i?.method === "POST")).toBe(true));
      const postCall = fetchMock.mock.calls.find(([u, i]) => u === "/api/automations" && i?.method === "POST")!;
      const body = JSON.parse(String(postCall[1]?.body));
      expect(body.scrape_filters).toMatchObject({
        typing_delay_mode: "random",
        typing_delay: { mode: "random", seconds: 10, min_seconds: 5, max_seconds: 25 },
      });

      // 3. deleteAutomation -> confirma no diálogo e remove imediatamente da lista em memória
      const deleteBtn = screen.getByRole("button", { name: "Apagar automação Automação Ativa" });
      fireEvent.click(deleteBtn);
      const deleteDialog = await screen.findByRole("dialog");
      fireEvent.click(within(deleteDialog).getByRole("button", { name: "Apagar" }));
      await waitFor(() => {
        expect(screen.queryByText("Automação Ativa")).not.toBeInTheDocument();
      });
    });
  });

  describe("BUG-021: Disparo & Follow-up — chave estável SSE + busyCampaignId + try/catch/res.ok", () => {
    it("DisparoPage não reconecta SSE quando sent_count muda e bloqueia duplo clique com busyCampaignId", async () => {
      let sentCount = 1;
      let resolvePause!: (r: Response) => void;
      let controlCalls = 0;

      fetchMock.mockImplementation(async (input, init) => {
        const url = String(input);
        if (url === "/api/campaigns" && !init?.method) {
          return Response.json({
            success: true,
            campaigns: [
              {
                id: "camp-1",
                name: "Campanha SSE",
                instance_name: "inst-1",
                message_template: "Oi",
                status: "running",
                total_targets: 10,
                sent_count: sentCount,
                failed_count: 0,
                min_interval_seconds: 30,
                max_interval_seconds: 60,
                allowed_start_hour: 9,
                allowed_end_hour: 20,
                created_at: "2026-10-21T12:00:00Z",
              },
            ],
          });
        }
        if (url === "/api/campaigns/camp-1" && init?.method === "POST") {
          controlCalls += 1;
          return new Promise<Response>((resolve) => {
            resolvePause = resolve;
          });
        }
        if (url === "/api/auth/session") return Response.json({ authenticated: true, clientId: "tenant-l2-test", isAdmin: false });
        if (url.startsWith("/api/instances")) return Response.json({ ok: true, instances: [{ instance_name: "inst-1" }] });
        if (url.startsWith("/api/leads/lookup")) return Response.json({ ok: true, leads: [] });
        if (url.startsWith("/api/campaigns/logs")) return Response.json({ success: true, logs: [], latestById: {} });
        if (url === "/api/ai-models") return Response.json({ success: true, models: [] });
        return Response.json({ success: true, instances: [{ instanceName: "inst-1" }] });
      });

      render(<DisparoPage />);
      await screen.findByText("Campanha SSE");
      await waitFor(() => expect(hoisted.subscribeTenantStream).toHaveBeenCalledTimes(1));

      // Simula atualização de progresso (sent_count muda, mas IDs rodando permanecem iguais)
      sentCount = 4;
      await act(async () => {
        document.dispatchEvent(new Event("visibilitychange"));
      });
      await waitFor(() => expect(screen.getByText("Ver mensagens enviadas (4/10)")).toBeInTheDocument());
      expect(hoisted.subscribeTenantStream).toHaveBeenCalledTimes(1);

      // Bloqueio busyCampaignId + erro tratado
      const pauseBtn = screen.getByRole("button", { name: "Pausar" });
      fireEvent.click(pauseBtn);
      expect(pauseBtn).toBeDisabled();
      fireEvent.click(pauseBtn);
      expect(controlCalls).toBe(1);

      await act(async () => {
        resolvePause(Response.json({ success: false, error: "Falha ao pausar" }, { status: 500 }));
      });
      await waitFor(() => expect(hoisted.toastError).toHaveBeenCalledWith(expect.stringContaining("Falha ao pausar")));
      expect(pauseBtn).not.toBeDisabled();
    });

    it("FollowUpPage usa busyCampaignId, checa res.ok e trata rejeição de rede", async () => {
      let resolvePatch!: (r: Response) => void;
      let patchCalls = 0;

      fetchMock.mockImplementation(async (input, init) => {
        const url = String(input);
        if (url === "/api/followup" && !init?.method) {
          return Response.json({
            success: true,
            campaigns: [
              {
                id: "fup-1",
                name: "Follow-up 1",
                instance_name: "inst-1",
                ai_enabled: false,
                ai_model: null,
                ai_prompt: null,
                steps: [{ day_offset: 2, template: "Oi" }],
                min_interval_seconds: 40,
                max_interval_seconds: 90,
                allowed_start_hour: 9,
                allowed_end_hour: 20,
                auto_execute: true,
                status: "active",
                total_enrolled: 5,
                total_sent: 1,
                total_responded: 0,
                total_exhausted: 0,
                created_at: "2026-10-21T12:00:00Z",
              },
            ],
          });
        }
        if (url === "/api/followup/fup-1" && init?.method === "PATCH") {
          patchCalls += 1;
          return new Promise<Response>((resolve) => {
            resolvePatch = resolve;
          });
        }
        if (url.startsWith("/api/followup/logs")) return Response.json({ success: true, logs: [], latestById: {} });
        if (url === "/api/auth/session") return Response.json({ authenticated: true, clientId: "tenant-l2-test" });
        if (url.startsWith("/api/instances")) return Response.json({ instances: [] });
        if (url === "/api/whatsapp?instances=true") return Response.json({ success: true, instances: [] });
        if (url === "/api/kanban-columns") return Response.json({ columns: [] });
        if (url === "/api/ai-models") return Response.json({ success: true, models: [] });
        if (url.startsWith("/api/leads/lookup")) return Response.json({ leads: [] });
        if (url === "/api/system/health") return Response.json({ checks: [] });
        return Response.json({ success: true });
      });

      render(<FollowUpPage />);
      const pauseBtn = await screen.findByRole("button", { name: "Pausar Follow-up 1" });
      await waitFor(() => expect(hoisted.subscribeTenantStream).toHaveBeenCalledTimes(1));

      fireEvent.click(pauseBtn);
      expect(pauseBtn).toBeDisabled();
      fireEvent.click(pauseBtn);
      expect(patchCalls).toBe(1);

      await act(async () => {
        resolvePatch(Response.json({ success: false, error: "Erro banco" }, { status: 500 }));
      });
      await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("Erro banco"));
      expect(pauseBtn).not.toBeDisabled();
    });
  });

  describe("BUG-022: SaveButton, AgentSwitcher, InfoTab e AgentePage", () => {
    it("SaveButton não marca como Salvo quando onSave retorna false ou rejeita", async () => {
      const onSaveFalse = vi.fn(async () => false);
      const { rerender } = render(<SaveButton label="Salvar Algo" onSave={onSaveFalse} />);

      fireEvent.click(screen.getByRole("button", { name: "Salvar Algo" }));
      await waitFor(() => expect(onSaveFalse).toHaveBeenCalledTimes(1));
      expect(await screen.findByRole("button", { name: "Salvar Algo" })).toBeInTheDocument();
      expect(screen.queryByText("Salvo")).not.toBeInTheDocument();

      const onSaveReject = vi.fn(async () => {
        throw new Error("boom");
      });
      rerender(<SaveButton label="Salvar Algo" onSave={onSaveReject} />);
      fireEvent.click(screen.getByRole("button", { name: "Salvar Algo" }));
      await waitFor(() => expect(onSaveReject).toHaveBeenCalledTimes(1));
      expect(await screen.findByRole("button", { name: "Salvar Algo" })).toBeInTheDocument();
      expect(screen.queryByText("Salvo")).not.toBeInTheDocument();

      const onSaveTrue = vi.fn(async () => true);
      rerender(<SaveButton label="Salvar Algo" onSave={onSaveTrue} />);
      fireEvent.click(screen.getByRole("button", { name: "Salvar Algo" }));
      await waitFor(() => expect(screen.getByText("Salvo")).toBeInTheDocument());
    });

    it("InfoTab saveAll retorna false quando saveIdentity falha, mantendo SaveButton em idle", async () => {
      const saveIdentity = vi.fn(async () => false);
      render(<InfoTab {...buildInfoTabProps({ saveIdentity })} />);

      const saveAllBtn = screen.getByRole("button", { name: "Salvar Tudo" });
      fireEvent.click(saveAllBtn);

      await waitFor(() => expect(saveIdentity).toHaveBeenCalledWith(true));
      expect(hoisted.toastError).toHaveBeenCalledWith("Erro ao salvar — verifique os campos e tente novamente.");
      expect(screen.queryByText("Salvo")).not.toBeInTheDocument();
    });

    it("AgentSwitcher trava botões durante criar/deletar e trata erros de rede", async () => {
      let rejectCreate!: (err: Error) => void;
      let createCalls = 0;

      fetchMock.mockImplementation(async () => {
        createCalls += 1;
        return new Promise<Response>((_resolve, reject) => {
          rejectCreate = reject;
        });
      });

      render(
        <AgentSwitcher
          activeAgentId={1}
          agentsList={[{ id: 1, name: "Agente 1" }]}
          setAgentsList={vi.fn()}
          setActiveAgentId={vi.fn()}
          loadAgent={vi.fn()}
        />,
      );

      const createBtn = screen.getByRole("button", { name: /Criar Novo/i });
      fireEvent.click(createBtn);
      expect(createBtn).toBeDisabled();
      fireEvent.click(createBtn);
      expect(createCalls).toBe(1);

      await act(async () => {
        rejectCreate(new Error("offline"));
      });
      await waitFor(() => expect(hoisted.toastError).toHaveBeenCalledWith("Erro de rede ao criar agente."));
      expect(createBtn).not.toBeDisabled();
    });

    it("AgentePage reverte toggleAgentActive com toast.error quando PATCH falha", async () => {
      fetchMock.mockImplementation(async (input, init) => {
        const url = String(input);
        if (url === "/api/agent/settings" && init?.method === "PATCH") {
          return Response.json({ error: "Falha ao atualizar" }, { status: 500 });
        }
        if (url.startsWith("/api/agent/settings?include_boot=1")) {
          return Response.json({
            agents: [{ id: 1, name: "Sarah" }],
            selectedAgentId: 1,
            agent: { name: "Sarah", is_active: true },
            instances: [],
            knowledge: [],
            stages: [],
          });
        }
        if (url === "/api/auth/session") return Response.json({ authenticated: true, clientId: "tenant-l2-test", isAdmin: false });
        if (url === "/api/kanban-columns") return Response.json({ ok: true, columns: [] });
        if (url === "/api/whatsapp") return Response.json({ instances: [] });
        if (url === "/api/ai-models") return Response.json({ success: true, models: [] });
        if (url === "/api/config/ngrok") return Response.json({ url: "" });
        if (url === "/api/instagram/connections") return Response.json({ ok: true, connections: [] });
        return Response.json({ success: true });
      });

      render(<AgentePage />);
      const toggle = await screen.findByRole("switch", { name: "Ativar agente" });
      expect(toggle).toHaveAttribute("aria-checked", "true");

      fireEvent.click(toggle);
      await waitFor(() => expect(hoisted.toastError).toHaveBeenCalledWith("Falha ao atualizar"));
      expect(toggle).toHaveAttribute("aria-checked", "true");
    });
  });
});
