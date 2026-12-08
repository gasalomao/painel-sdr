import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

const navState = vi.hoisted(() => ({
  push: vi.fn(),
  replace: vi.fn(),
  search: "",
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: navState.push, replace: navState.replace }),
  useSearchParams: () => new URLSearchParams(navState.search),
  usePathname: () => "/sites",
}));

vi.mock("sonner", () => ({
  toast: { error: vi.fn(), success: vi.fn(), info: vi.fn() },
}));

vi.mock("@/hooks/use-ai-models", () => ({
  useAiModels: () => ({
    models: [
      { id: "openrouter:anthropic/claude-sonnet-4", name: "Claude Sonnet 4", provider: "openrouter", supportsTools: true },
      { id: "gateway:deepseek-chat", name: "DeepSeek Chat", provider: "gateway", supportsTools: true },
    ],
    loading: false,
    error: null,
  }),
}));

import SitesPage from "./page";

const fetchMock = vi.fn<typeof fetch>();

const samplePreviewItem = {
  id: 42,
  nomeNegocio: "Clínica Sorriso Real",
  ramoNegocio: "Odontologia",
  telefone: "5511999990042",
  previaStatus: "PREVIA_PRONTA",
  linkPrevia: "https://previas.agencia.com.br/p/tok-42",
  targetUrl: "https://clinica-sorriso-42.vercel.app",
  qaScore: 88,
  error: null,
  attempts: 1,
  updatedAt: "2026-12-08T04:00:00Z",
  createdAt: "2026-12-08T03:55:00Z",
  origin: "whatsapp",
  testMode: false,
  whatsappDelivered: false,
  hasWhatsApp: true,
  modelUsed: "openrouter:anthropic/claude-sonnet-4",
  currentStage: null,
  stages: null,
  brand: {
    logoFound: true,
    swatches: ["#14382c", "#d8b468", "#f7f6f2"],
    mode: "light",
  },
  hasZip: true,
  zipBytes: 2_400_000,
};

const samplePreviewDetail = {
  id: 42,
  nomeNegocio: "Clínica Sorriso Real",
  ramoNegocio: "Odontologia",
  telefone: "5511999990042",
  endereco: "Av. Paulista, 1000",
  mapsUrl: "https://maps.app.goo.gl/exemplo",
  previaStatus: "PREVIA_PRONTA",
  targetUrl: "https://clinica-sorriso-42.vercel.app",
  trackedUrl: "https://previas.agencia.com.br/p/tok-42",
  ttlExpiresAt: "2026-12-11T04:00:00Z",
  brand: {
    logoFound: true,
    logoDataUrl: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
    logoTreatment: "bare",
    logoConfidence: 0.94,
    mode: "light",
    source: "logo",
    swatches: ["#14382c", "#d8b468"],
    wcagPasses: true,
  },
  qa: {
    score: 88,
    passed: true,
    summary: "Layout consistente e todas as imagens carregaram corretamente.",
    strengths: ["Hierarquia clara", "Logo integrada"],
    weaknesses: [],
    totalImages: 14,
    brokenImages: [],
    hasHorizontalOverflow: false,
    cssValid: true,
    httpStatus: 200,
    responseTimeMs: 320,
  },
  currentStage: null,
  stages: null,
  history: [],
  archive: {
    fileName: "clinica-sorriso-real.zip",
    sizeBytes: 2_400_000,
    filesCount: 16,
    photosCount: 14,
  },
  whatsapp: {
    hasWhatsApp: true,
    phone: "5511999990042",
    delivered: false,
  },
  testMode: false,
  origin: "whatsapp",
  modelUsed: "openrouter:anthropic/claude-sonnet-4",
  error: null,
  updatedAt: "2026-12-08T04:00:00Z",
  createdAt: "2026-12-08T03:55:00Z",
};

beforeEach(() => {
  navState.push.mockReset();
  navState.replace.mockReset();
  navState.search = "";
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("Sites IA — Central Única de Prévias Autônomas", () => {
  it("renderiza a Central de Prévias com saúde da VPS, paleta, selo de logo e QA tabular", async () => {
    fetchMock.mockResolvedValue(
      Response.json({
        ok: true,
        items: [samplePreviewItem],
        total: 1,
        counts: { all: 1, active: 0, ready: 1, awaitingDelivery: 0, failed: 0, test: 0 },
        workerHealth: { state: "online", hints: ["OpenCode pronto"] },
        activeModels: { build: "openrouter:anthropic/claude-sonnet-4" },
        setupReady: { hasAiProvider: true, hasModel: true, hasVercelToken: true },
      }),
    );

    render(<SitesPage />);

    expect(await screen.findByRole("heading", { name: "Central de Prévias" })).toBeInTheDocument();
    expect(screen.getByText("Worker Online")).toBeInTheDocument();
    expect(screen.getByText("Clínica Sorriso Real")).toBeInTheDocument();
    expect(screen.getByText("Logo real")).toBeInTheDocument();
    expect(screen.getByText("88")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Visualizar/i })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Baixar ZIP de Clínica Sorriso Real/i })).toBeInTheDocument();
  });

  it("exibe estado vazio quando não há prévias geradas e permite filtrar com estado vazio de filtro", async () => {
    fetchMock.mockResolvedValue(
      Response.json({
        ok: true,
        items: [],
        total: 0,
        counts: { all: 0, active: 0, ready: 0, awaitingDelivery: 0, failed: 0, test: 0 },
        workerHealth: { state: "online", hints: [] },
        activeModels: { build: "openrouter:anthropic/claude-sonnet-4" },
        setupReady: { hasAiProvider: true, hasModel: true, hasVercelToken: true },
      }),
    );

    render(<SitesPage />);

    expect(await screen.findByRole("heading", { name: "Nenhuma prévia gerada ainda" })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /Com falha/i }));
    expect(await screen.findByRole("heading", { name: "Nenhuma prévia encontrada com esses filtros" })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Limpar filtros" }));
    expect(await screen.findByRole("heading", { name: "Nenhuma prévia gerada ainda" })).toBeInTheDocument();
  });

  it("abre a Gaveta de Inspeção carregando targetUrl da Vercel no iframe (nunca /p/token) e fecha com Esc", async () => {
    fetchMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url.startsWith("/api/sites/previews/42")) {
        return Response.json({ ok: true, preview: samplePreviewDetail });
      }
      return Response.json({
        ok: true,
        items: [samplePreviewItem],
        total: 1,
        counts: { all: 1, active: 0, ready: 1, awaitingDelivery: 0, failed: 0, test: 0 },
        workerHealth: { state: "online", hints: [] },
        activeModels: { build: "openrouter:anthropic/claude-sonnet-4" },
        setupReady: { hasAiProvider: true, hasModel: true, hasVercelToken: true },
      });
    });

    render(<SitesPage />);
    fireEvent.click(await screen.findByRole("button", { name: /Visualizar/i }));

    const iframe = await screen.findByTitle("Prévia de Clínica Sorriso Real");
    expect(iframe).toHaveAttribute("src", "https://clinica-sorriso-42.vercel.app/");
    expect(iframe.getAttribute("src")).not.toContain("/p/");
    expect(iframe).toHaveAttribute("sandbox", "allow-scripts allow-forms allow-popups");

    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    });
  });

  it("navega para Gerar / Testar ao clicar em Nova prévia e inicia com Modo teste ligado por padrão", async () => {
    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.includes("mode=search-leads")) {
        return Response.json({
          ok: true,
          leads: [
            {
              id: 77,
              nomeNegocio: "Barbearia Dom Pedro",
              ramoNegocio: "Barbearia",
              telefone: "5511988887777",
              hasWhatsApp: true,
            },
          ],
        });
      }
      if (url === "/api/sites/previews/generate" && init?.method === "POST") {
        return Response.json({ ok: true, leadId: 77, testMode: true });
      }
      if (url === "/api/sites/previews/77") {
        return Response.json({
          ok: true,
          preview: {
            ...samplePreviewDetail,
            id: 77,
            nomeNegocio: "Barbearia Dom Pedro",
            previaStatus: "PREVIA_PRONTA",
            testMode: true,
          },
        });
      }
      return Response.json({
        ok: true,
        items: [],
        total: 0,
        counts: { all: 0, active: 0, ready: 0, awaitingDelivery: 0, failed: 0, test: 0 },
        workerHealth: { state: "online", hints: [] },
        setupReady: { hasAiProvider: true, hasModel: true, hasVercelToken: true },
      });
    });

    const { rerender } = render(<SitesPage />);
    fireEvent.click(await screen.findByRole("button", { name: /Nova prévia/i }));
    expect(navState.push).toHaveBeenCalledWith("/sites?tab=gerar");

    navState.search = "tab=gerar";
    rerender(<SitesPage />);

    expect(await screen.findByRole("heading", { name: "Gerar e testar prévia" })).toBeInTheDocument();

    const testSwitch = screen.getByRole("switch", { name: /Modo teste \(não enviar no WhatsApp\)/i });
    expect(testSwitch).toBeChecked();

    fireEvent.click(await screen.findByRole("button", { name: /Barbearia Dom Pedro/i }));

    // Ao desligar Modo teste para lead com WhatsApp, exibe aviso âmbar com o número
    fireEvent.click(testSwitch);
    expect(testSwitch).not.toBeChecked();
    expect(screen.getByRole("alert")).toHaveTextContent("5511988887777");

    // Liga novamente e envia em Modo teste
    fireEvent.click(testSwitch);
    expect(testSwitch).toBeChecked();
    fireEvent.click(screen.getByRole("button", { name: /Gerar prévia de teste/i }));

    await waitFor(() => {
      const genCall = fetchMock.mock.calls.find(
        ([url, init]) => url === "/api/sites/previews/generate" && init?.method === "POST",
      );
      expect(genCall).toBeDefined();
      expect(JSON.parse(String(genCall?.[1]?.body))).toMatchObject({
        mode: "existing_lead",
        leadId: 77,
        testMode: true,
      });
    });
  });

  it("exibe checklist de 1º acesso quando setupReady está incompleto e trava Modo teste sem WhatsApp", async () => {
    fetchMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes("mode=search-leads")) {
        return Response.json({
          ok: true,
          leads: [
            {
              id: 88,
              nomeNegocio: "Padaria Sem Zap",
              ramoNegocio: "Padaria",
              telefone: null,
              hasWhatsApp: false,
            },
          ],
        });
      }
      return Response.json({
        ok: true,
        items: [],
        total: 0,
        counts: { all: 0, active: 0, ready: 0, awaitingDelivery: 0, failed: 0, test: 0 },
        workerHealth: { state: "offline", hints: ["VERCEL_TOKEN ausente"] },
        setupReady: { hasAiProvider: true, hasModel: false, hasVercelToken: false },
      });
    });

    const { rerender } = render(<SitesPage />);
    expect(
      await screen.findByText("Finalize a configuração para gerar prévias sem erros"),
    ).toBeInTheDocument();
    expect(screen.getByText("Worker Offline")).toBeInTheDocument();

    navState.search = "tab=gerar";
    rerender(<SitesPage />);

    fireEvent.click(await screen.findByRole("button", { name: /Padaria Sem Zap/i }));
    const testSwitch = screen.getByRole("switch", { name: /Modo teste \(não enviar no WhatsApp\)/i });
    expect(testSwitch).toBeChecked();
    expect(testSwitch).toBeDisabled();
  });
});
