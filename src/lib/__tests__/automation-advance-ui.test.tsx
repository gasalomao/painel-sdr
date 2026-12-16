import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";

const hoisted = vi.hoisted(() => ({
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
  toastWarning: vi.fn(),
  toastInfo: vi.fn(),
}));

vi.mock("sonner", () => ({
  Toaster: () => null,
  toast: {
    success: hoisted.toastSuccess,
    error: hoisted.toastError,
    warning: hoisted.toastWarning,
    info: hoisted.toastInfo,
  },
}));

vi.mock("@/components/layout/header", () => ({ Header: () => null }));
vi.mock("@/app/automacao/AutomationLogs", () => ({ AutomationLogs: () => <div data-testid="automation-logs" /> }));
vi.mock("@/components/media-uploader", () => ({ MediaUploader: () => null }));
vi.mock("@/components/lead-intelligence-batch", () => ({ LeadIntelligenceBatch: () => null }));
vi.mock("@/components/ai-module-shared", () => ({ ModelOptions: () => null }));
vi.mock("@/hooks/use-realtime", () => ({
  subscribeTenantStream: () => () => {},
}));
vi.mock("@/lib/use-session", () => ({
  useClientSession: () => ({
    session: { authenticated: true, clientId: "tenant-1", isAdmin: false },
    loading: false,
    clientId: "tenant-1",
  }),
}));

import AutomacaoPage from "@/app/automacao/page";

const fetchMock = vi.fn<typeof fetch>();

function buildAutomation(overrides: Record<string, unknown> = {}) {
  return {
    id: "auto-1",
    name: "Locação de Máquinas",
    agent_id: 7,
    instance_name: "whatsapp-principal",
    niches: ["locação de máquinas"],
    regions: ["Espírito Santo"],
    scrape_filters: {},
    scrape_max_leads: 30,
    dispatch_template: "Olá {{nome_empresa}}",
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
    followup_enabled: true,
    followup_steps: [{ day_offset: 2, template: "Oi novamente" }],
    followup_min_interval: 60,
    followup_max_interval: 240,
    followup_ai_enabled: false,
    followup_ai_model: null,
    followup_ai_prompt: null,
    allowed_start_hour: 8,
    allowed_end_hour: 19,
    phase: "scraping",
    status: "running",
    scraped_count: 24,
    last_error: null,
    started_at: "2026-12-16T10:00:00Z",
    finished_at: null,
    campaign_id: null,
    followup_campaign_id: null,
    ...overrides,
  };
}

function mockRequests(
  automations: Record<string, unknown>[],
  onAdvance?: (url: string, init?: RequestInit) => Promise<Response> | Response,
) {
  let currentAutomations = automations;
  fetchMock.mockImplementation(async (input, init) => {
    const url = String(input);
    if (url.endsWith("/advance-to-dispatch") && init?.method === "POST") {
      if (onAdvance) return await onAdvance(url, init);
      return Response.json({ ok: true, phase: "dispatching", leadCount: 24, originalGoal: 30 });
    }
    if (url === "/api/auth/session") return Response.json({ authenticated: true, clientId: "tenant-1" });
    if (url === "/api/automations" && !init?.method) {
      return Response.json({ success: true, automations: currentAutomations });
    }
    return Response.json({ success: true, agents: [], instances: [], models: [] });
  });
  return {
    setAutomations(next: Record<string, unknown>[]) {
      currentAutomations = next;
    },
  };
}

beforeEach(() => {
  fetchMock.mockReset();
  hoisted.toastSuccess.mockReset();
  hoisted.toastError.mockReset();
  hoisted.toastWarning.mockReset();
  hoisted.toastInfo.mockReset();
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

describe("Avanço manual da captação para disparo na tela /automacao", () => {
  it("exibe o botão Avançar (X) e progresso X/Y em phase='scraping' tanto running quanto paused", async () => {
    mockRequests([
      buildAutomation({ id: "auto-run", name: "Captação Ativa", status: "running", phase: "scraping", scraped_count: 24, scrape_max_leads: 30 }),
      buildAutomation({ id: "auto-paused", name: "Captação Pausada", status: "paused", phase: "scraping", scraped_count: 11, scrape_max_leads: 50 }),
    ]);

    render(<AutomacaoPage />);

    const runBtn = await screen.findByRole("button", {
      name: "Encerrar captação e avançar para disparo com 24 leads",
    });
    expect(runBtn).toHaveTextContent("Avançar (24)");
    expect(runBtn).toHaveAttribute("title", "Encerrar captação e avançar para disparo com 24 leads");

    const pausedBtn = screen.getByRole("button", {
      name: "Encerrar captação e avançar para disparo com 11 leads",
    });
    expect(pausedBtn).toHaveTextContent("Avançar (11)");

    expect(screen.getByText("24/30")).toBeInTheDocument();
    expect(screen.getByText("11/50")).toBeInTheDocument();
  });

  it("não exibe o botão quando scraped_count === 0, phase='dispatching' ou campaign_id já preenchido", async () => {
    mockRequests([
      buildAutomation({ id: "auto-zero", name: "Sem Leads", status: "running", phase: "scraping", scraped_count: 0 }),
      buildAutomation({ id: "auto-disp", name: "Já Disparando", status: "running", phase: "dispatching", scraped_count: 24 }),
      buildAutomation({ id: "auto-camp", name: "Com Campanha", status: "running", phase: "scraping", scraped_count: 24, campaign_id: "camp-123" }),
    ]);

    render(<AutomacaoPage />);

    await screen.findByText("Sem Leads");
    expect(screen.getByText("Já Disparando")).toBeInTheDocument();
    expect(screen.getByText("Com Campanha")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Encerrar captação e avançar para disparo/i })).not.toBeInTheDocument();
  });

  it("abre diálogo acessível sem window.confirm, fecha com Escape e confirma chamando POST /api/automations/:id/advance-to-dispatch", async () => {
    const confirmSpy = vi.spyOn(window, "confirm");
    let resolveAdvance!: (res: Response) => void;

    const controller = mockRequests(
      [buildAutomation({ id: "auto-24", name: "Locação ES", status: "running", phase: "scraping", scraped_count: 24, scrape_max_leads: 30, allowed_start_hour: 8, allowed_end_hour: 19 })],
      () =>
        new Promise<Response>((resolve) => {
          resolveAdvance = resolve;
        }),
    );

    render(<AutomacaoPage />);

    const advanceBtn = await screen.findByRole("button", {
      name: "Encerrar captação e avançar para disparo com 24 leads",
    });
    fireEvent.click(advanceBtn);

    // Verifica conteúdo do diálogo
    const dialog = screen.getByRole("dialog");
    expect(dialog).toHaveAttribute("aria-modal", "true");
    expect(within(dialog).getByText("Encerrar captação e iniciar disparo?")).toBeInTheDocument();
    expect(within(dialog).getByText("Locação ES")).toBeInTheDocument();
    expect(within(dialog).getByText("24 de 30 leads captados")).toBeInTheDocument();
    expect(within(dialog).getByText("08h–19h")).toBeInTheDocument();
    expect(within(dialog).getByText(/disparo e follow-up/i)).toBeInTheDocument();
    expect(confirmSpy).not.toHaveBeenCalled();

    // Fecha com Escape sem chamar POST
    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(fetchMock.mock.calls.some(([u]) => String(u).includes("/advance-to-dispatch"))).toBe(false);

    // Reabre e confirma
    fireEvent.click(advanceBtn);
    const reopenedDialog = screen.getByRole("dialog");
    const confirmBtn = within(reopenedDialog).getByRole("button", { name: "Disparar 24 leads" });
    fireEvent.click(confirmBtn);

    // Estado de carregamento: botão desabilitado
    expect(confirmBtn).toBeDisabled();
    expect(within(reopenedDialog).getByRole("button", { name: "Continuar captando" })).toBeDisabled();

    // Atualiza resposta do reload após avanço com meta original registrada
    controller.setAutomations([
      buildAutomation({
        id: "auto-24",
        name: "Locação ES",
        status: "running",
        phase: "dispatching",
        scraped_count: 24,
        scrape_max_leads: 24,
        campaign_id: "camp-99",
        scrape_filters: {
          _captureClosedEarly: true,
          _originalScrapeMaxLeads: 30,
        },
      }),
    ]);

    await act(async () => {
      resolveAdvance(Response.json({ ok: true, phase: "dispatching", leadCount: 24, originalGoal: 30 }));
    });

    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(fetchMock).toHaveBeenCalledWith("/api/automations/auto-24/advance-to-dispatch", {
      method: "POST",
    });
    expect(hoisted.toastSuccess).toHaveBeenCalledWith(expect.stringContaining("24 leads"));
    await waitFor(() => expect(screen.getByText(/\(meta original: 30\)/)).toBeInTheDocument());
  });

  it("exibe erro legível no diálogo e no toast quando o endpoint retorna erro", async () => {
    mockRequests(
      [buildAutomation({ id: "auto-err", name: "Clínicas SP", status: "paused", phase: "scraping", scraped_count: 10, scrape_max_leads: 30 })],
      () => Response.json({ ok: false, error: "Instância WhatsApp desconectada." }, { status: 409 }),
    );

    render(<AutomacaoPage />);

    fireEvent.click(await screen.findByRole("button", {
      name: "Encerrar captação e avançar para disparo com 10 leads",
    }));

    const dialog = screen.getByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Disparar 10 leads" }));

    await waitFor(() => {
      expect(within(dialog).getByRole("alert")).toHaveTextContent("Instância WhatsApp desconectada.");
    });
    expect(hoisted.toastError).toHaveBeenCalledWith("Instância WhatsApp desconectada.");
    expect(screen.getByRole("dialog")).toBeInTheDocument();
  });

  it("exibe selo âmbar e faixa contextual de Território esgotado com ação direta de avanço ao expandir", async () => {
    mockRequests([
      buildAutomation({
        id: "auto-exh",
        name: "Locação de Máquinas ES",
        status: "paused",
        phase: "scraping",
        scraped_count: 24,
        scrape_max_leads: 30,
        scrape_filters: {
          _captureLastOutcome: "territory_exhausted",
          _captureTerritoryExhaustedAt: "2026-12-16T15:00:00Z",
        },
      }),
    ]);

    render(<AutomacaoPage />);

    // Selo visível no cabeçalho
    expect(await screen.findByText("Território esgotado")).toBeInTheDocument();

    // Expande o card para ver a faixa contextual acima dos logs
    const toggleBtn = screen.getByRole("button", { expanded: false });
    fireEvent.click(toggleBtn);

    const statusBanner = screen.getByRole("status");
    expect(statusBanner).toHaveTextContent("Território esgotado");
    expect(statusBanner).toHaveTextContent("24/30 leads captados");
    expect(statusBanner).toHaveTextContent(/cidades, bairros e regiões do entorno/i);

    // Clicar no botão do banner abre o diálogo de confirmação
    const bannerAdvanceBtn = within(statusBanner).getByRole("button", { name: "Avançar para disparo" });
    fireEvent.click(bannerAdvanceBtn);

    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByText("Encerrar captação e iniciar disparo?")).toBeInTheDocument();
    expect(within(dialog).getByText("24 de 30 leads captados")).toBeInTheDocument();
  });
});
