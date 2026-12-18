import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";

const navState = vi.hoisted(() => ({
  push: vi.fn(),
  replace: vi.fn(),
  search: "",
  useAiModelsSpy: vi.fn(),
  refreshAiModelsSpy: vi.fn(),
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
  useAiModels: (opts?: { enabled?: boolean }) => {
    navState.useAiModelsSpy(opts);
    return {
      models: [
        {
          id: "openrouter:anthropic/claude-sonnet-4",
          name: "Claude Sonnet 4",
          provider: "openrouter",
          supportsTools: true,
          supportsVision: true,
        },
        {
          id: "gemini-2.5-pro",
          name: "Gemini 2.5 Pro",
          provider: "gemini",
          supportsTools: true,
          supportsVision: true,
        },
        {
          id: "openrouter:baidu/ernie-5.5-flash-preview:free",
          name: "Ernie Preview",
          provider: "openrouter",
          supportsTools: true,
          supportsVision: true,
        },
        {
          id: "openrouter:meta/text-only-model",
          name: "Text Only",
          provider: "openrouter",
          supportsTools: true,
          supportsVision: false,
        },
        {
          id: "gateway:deepseek-chat",
          name: "DeepSeek Chat",
          provider: "gateway",
          supportsTools: true,
        },
      ],
      loading: false,
      error: null,
      refresh: navState.refreshAiModelsSpy,
    };
  },
}));

import SitesPage from "./page";
import { SitesSettingsHub } from "@/components/sites/previews/sites-settings-hub";
import {
  filterCompatibleAutonomousModels,
  normalizeCounts,
  type PreviewListItem,
} from "@/components/sites/previews/types";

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
  navState.useAiModelsSpy.mockReset();
  navState.refreshAiModelsSpy.mockReset();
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

  it("exibe alerta de modelo incompatível, badges corretos para PREVIA_FALHA_DEFINITIVA/PREVIA_CANCELADA e filtra modelos sem visão/quebrados", async () => {
    const failedDefItem: PreviewListItem = {
      ...samplePreviewItem,
      id: 61,
      nomeNegocio: "Odonto Falha Definitiva",
      previaStatus: "PREVIA_FALHA_DEFINITIVA",
      error: "OpenCode falhou após 3 tentativas",
      targetUrl: null,
      linkPrevia: null,
    };
    const cancelledItem: PreviewListItem = {
      ...samplePreviewItem,
      id: 62,
      nomeNegocio: "Studio Cancelado",
      previaStatus: "PREVIA_CANCELADA",
      isSyntheticLocal: true,
      error: "Geração cancelada pelo operador.",
      targetUrl: null,
      linkPrevia: null,
    };

    // normalizeCounts fallback conta todos os FAILED_PREVIEW_STATUSES (incl. PREVIA_FALHA_DEFINITIVA e PREVIA_CANCELADA)
    const fallbackCounts = normalizeCounts(undefined, [failedDefItem, cancelledItem]);
    expect(fallbackCounts.failed).toBe(2);
    expect(fallbackCounts.ready).toBe(0);

    // filterCompatibleAutonomousModels remove ernie-5.5, deepseek-chat e sem tools;
    // libera modelos text-only p/ Build/Reparo e exige visão quando requireVision=true (QA Visual)
    const sampleCatalog = [
      { id: "openrouter:anthropic/claude-sonnet-4", name: "Claude", supportsTools: true, supportsVision: true },
      { id: "openrouter:baidu/ernie-5.5-flash-preview:free", name: "Ernie", supportsTools: true, supportsVision: true },
      { id: "openrouter:meta/text-only-model", name: "Text", supportsTools: true, supportsVision: false },
      { id: "openrouter:google/no-tools-model", name: "NoTools", supportsTools: false, supportsVision: true },
      { id: "gateway:deepseek-chat", name: "DS", supportsTools: true },
    ];
    expect(filterCompatibleAutonomousModels(sampleCatalog).map((m) => m.id)).toEqual([
      "openrouter:anthropic/claude-sonnet-4",
      "openrouter:meta/text-only-model",
    ]);
    expect(filterCompatibleAutonomousModels(sampleCatalog, { requireVision: true }).map((m) => m.id)).toEqual([
      "openrouter:anthropic/claude-sonnet-4",
    ]);

    fetchMock.mockResolvedValue(
      Response.json({
        ok: true,
        items: [failedDefItem, cancelledItem],
        total: 2,
        counts: { all: 2, active: 0, ready: 0, awaitingDelivery: 0, failed: 2, test: 0 },
        workerHealth: { state: "online", hints: [] },
        activeModels: {
          build: "openrouter:baidu/ernie-5.5-flash-preview:free",
          compatible: false,
          reason: "Modelo incompatível com visão",
        },
        setupReady: { hasAiProvider: true, hasModel: false, hasVercelToken: true },
      }),
    );

    render(<SitesPage />);

    expect(await screen.findByText("Modelo incompatível")).toBeInTheDocument();
    const chooseLink = screen.getByRole("link", { name: /Escolher modelo compatível/i });
    expect(chooseLink).toHaveAttribute("href", "/sites/settings#motor");

    const defBadge = screen.getByText("Falha definitiva");
    expect(defBadge.className).toContain("statusFailed");
    expect(defBadge.className).not.toContain("statusReady");

    const cancelBadge = screen.getByText("Cancelada");
    expect(cancelBadge.className).toContain("statusCancelled");
    expect(cancelBadge.className).not.toContain("statusReady");
  });

  it("permite Parar, Trocar modelo/Regerar e Excluir (CRM-safe + confirmação 409 protegido) em PREVIA_RETRY_PENDENTE no Hub", async () => {
    const retryAfterIso = new Date(Date.now() + 4 * 60 * 1000).toISOString();
    const retryItem = {
      ...samplePreviewItem,
      id: 51,
      nomeNegocio: "Clínica Dra. Catarina",
      previaStatus: "PREVIA_RETRY_PENDENTE",
      previewRetryAfter: retryAfterIso,
      isSyntheticLocal: false,
      attempts: 1,
      error: "OpenCode falhou: modelo sem visão",
      targetUrl: null,
      linkPrevia: null,
    };

    let deleteCalls = 0;
    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input);
      if (url === "/api/sites/previews/51" && init?.method === "POST") {
        const body = JSON.parse(String(init.body || "{}"));
        if (body.action === "cancel") {
          return Response.json({ ok: true, action: "cancel", leadId: 51, message: "Geração parada." });
        }
        return Response.json({ ok: true, action: "retry", leadId: 51, message: "Regeração iniciada." });
      }
      if (url.startsWith("/api/sites/previews/51") && init?.method === "DELETE") {
        deleteCalls += 1;
        if (deleteCalls === 1) {
          return Response.json(
            {
              ok: false,
              code: "PROTECTED_LEAD",
              error: "Lead possui reunião agendada. Confirme para limpar apenas a prévia.",
            },
            { status: 409 },
          );
        }
        return Response.json({ ok: true, leadId: 51, deletedRow: false });
      }
      return Response.json({
        ok: true,
        items: [retryItem],
        total: 1,
        counts: { all: 1, active: 1, ready: 0, awaitingDelivery: 0, failed: 0, test: 0 },
        workerHealth: { state: "online", hints: [] },
        activeModels: { build: "openrouter:anthropic/claude-sonnet-4", compatible: true },
        setupReady: { hasAiProvider: true, hasModel: true, hasVercelToken: true },
      });
    });

    render(<SitesPage />);

    // Bloco "Em andamento agora" exibe status de retry + contagem regressiva
    expect(await screen.findByText(/Em andamento agora \(1\)/i)).toBeInTheDocument();
    expect(screen.getAllByText(/Próxima tentativa em ~4 min/i).length).toBeGreaterThanOrEqual(1);

    // 1. Parar geração
    const stopButtons = screen.getAllByRole("button", { name: /Parar geração de Clínica Dra\. Catarina/i });
    fireEvent.click(stopButtons[0]);
    await waitFor(() => {
      const cancelCall = fetchMock.mock.calls.find(
        ([url, init]) =>
          url === "/api/sites/previews/51" &&
          init?.method === "POST" &&
          JSON.parse(String(init.body)).action === "cancel",
      );
      expect(cancelCall).toBeDefined();
    });

    // 2. Trocar modelo e regerar direto inline
    const swapButtons = screen.getAllByRole("button", {
      name: /Trocar modelo(?: e regerar)?(?: de)? Clínica Dra\. Catarina/i,
    });
    fireEvent.click(swapButtons[0]);

    const modelSelect = await screen.findByLabelText(/Modelo para regeração de Clínica Dra\. Catarina/i);
    // Verifica que modelos quebrados/sem tools não aparecem e texto-only aparece sinalizado
    expect(modelSelect.innerHTML).not.toContain("ernie-5.5");
    expect(modelSelect.innerHTML).not.toContain("deepseek-chat");
    expect(modelSelect.innerHTML).toContain("openrouter:meta/text-only-model");
    expect(modelSelect.innerHTML).toContain("· sem visão");

    fireEvent.change(modelSelect, { target: { value: "gemini-2.5-pro" } });
    fireEvent.click(screen.getByRole("button", { name: /Regerar agora/i }));

    await waitFor(() => {
      const retryCall = fetchMock.mock.calls.find(
        ([url, init]) =>
          url === "/api/sites/previews/51" &&
          init?.method === "POST" &&
          JSON.parse(String(init.body)).action === "retry",
      );
      expect(retryCall).toBeDefined();
      expect(JSON.parse(String(retryCall?.[1]?.body))).toMatchObject({
        action: "retry",
        overrideModel: "gemini-2.5-pro",
      });
    });

    // 3. Excluir prévia (CRM-safe + confirmação explícita após 409 PROTECTED_LEAD)
    const deleteButtons = screen.getAllByRole("button", {
      name: /Excluir prévia de Clínica Dra\. Catarina/i,
    });
    fireEvent.click(deleteButtons[0]);

    expect(
      await screen.findByText(/Remove a prévia, ZIP e URL da Vercel mantendo o cliente intacto no CRM/i),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /^Confirmar exclusão$/i }));

    // Após 409 PROTECTED_LEAD, oferece confirmação explícita
    const confirmProtectedBtn = await screen.findByRole("button", {
      name: /Confirmar exclusão \(lead protegido\)/i,
    });
    fireEvent.click(confirmProtectedBtn);

    await waitFor(() => {
      const confirmedDelete = fetchMock.mock.calls.find(
        ([url, init]) =>
          String(url) === "/api/sites/previews/51?confirmProtected=true" &&
          init?.method === "DELETE",
      );
      expect(confirmedDelete).toBeDefined();
    });
  });

  it("permite trocar modelo e excluir direto no Monitor ao vivo do Gerador quando falha com PREVIA_FALHA_DEFINITIVA", async () => {
    navState.search = "tab=gerar";
    let detailStatus = "PREVIA_FALHA_DEFINITIVA";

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
      if (url === "/api/sites/previews/77" && init?.method === "POST") {
        const body = JSON.parse(String(init.body || "{}"));
        detailStatus = body.action === "cancel" ? "PREVIA_CANCELADA" : "EXECUTANDO_OPENCODE";
        return Response.json({ ok: true, action: body.action, leadId: 77 });
      }
      if (url === "/api/sites/previews/77") {
        return Response.json({
          ok: true,
          preview: {
            ...samplePreviewDetail,
            id: 77,
            nomeNegocio: "Barbearia Dom Pedro",
            previaStatus: detailStatus,
            isSyntheticLocal: false,
            error: detailStatus === "PREVIA_FALHA_DEFINITIVA" ? "Modelo falhou 3x" : null,
            testMode: true,
          },
        });
      }
      return Response.json({ ok: true, items: [], total: 0 });
    });

    render(<SitesPage />);

    fireEvent.click(await screen.findByRole("button", { name: /Barbearia Dom Pedro/i }));
    fireEvent.click(screen.getByRole("button", { name: /Gerar prévia de teste/i }));

    // Em PREVIA_FALHA_DEFINITIVA exibe seletor inline de troca de modelo e botão de tentar novamente
    const monitorSelect = await screen.findByLabelText(/^Trocar modelo$/i);
    fireEvent.change(monitorSelect, { target: { value: "gemini-2.5-pro" } });
    fireEvent.click(screen.getByRole("button", { name: /Tentar novamente com este modelo/i }));

    await waitFor(() => {
      const retryCall = fetchMock.mock.calls.find(
        ([url, init]) =>
          url === "/api/sites/previews/77" &&
          init?.method === "POST" &&
          JSON.parse(String(init.body)).action === "retry",
      );
      expect(retryCall).toBeDefined();
      expect(JSON.parse(String(retryCall?.[1]?.body))).toMatchObject({
        action: "retry",
        overrideModel: "gemini-2.5-pro",
      });
    });

    // Agora em EXECUTANDO_OPENCODE exibe botão "Parar geração"
    const stopBtn = await screen.findByRole("button", { name: /Parar geração/i });
    fireEvent.click(stopBtn);

    await waitFor(() => {
      const cancelCall = fetchMock.mock.calls.find(
        ([url, init]) =>
          url === "/api/sites/previews/77" &&
          init?.method === "POST" &&
          JSON.parse(String(init.body)).action === "cancel",
      );
      expect(cancelCall).toBeDefined();
    });
  });

  it("na Gaveta de Inspeção exibe Parar geração quando ativo, seletor de modelo ao regerar e Excluir prévia CRM-safe", async () => {
    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input);
      if (url === "/api/sites/previews/42" && init?.method === "POST") {
        const body = JSON.parse(String(init.body || "{}"));
        return Response.json({ ok: true, action: body.action, leadId: 42 });
      }
      if (url.startsWith("/api/sites/previews/42") && init?.method === "DELETE") {
        return Response.json({ ok: true, leadId: 42, deletedRow: false });
      }
      if (url === "/api/sites/previews/42") {
        return Response.json({
          ok: true,
          preview: {
            ...samplePreviewDetail,
            previaStatus: "EXECUTANDO_OPENCODE",
            isSyntheticLocal: false,
            targetUrl: null,
          },
        });
      }
      return Response.json({
        ok: true,
        items: [
          {
            ...samplePreviewItem,
            previaStatus: "EXECUTANDO_OPENCODE",
            isSyntheticLocal: false,
            targetUrl: null,
          },
        ],
        total: 1,
        counts: { all: 1, active: 1, ready: 0, awaitingDelivery: 0, failed: 0, test: 0 },
        workerHealth: { state: "online", hints: [] },
        activeModels: { build: "openrouter:anthropic/claude-sonnet-4", compatible: true },
        setupReady: { hasAiProvider: true, hasModel: true, hasVercelToken: true },
      });
    });

    render(<SitesPage />);
    fireEvent.click(await screen.findByRole("button", { name: /Visualizar/i }));

    const dialog = await screen.findByRole("dialog");
    const drawer = within(dialog);

    // 1. Parar geração dentro da Gaveta
    const stopDrawerBtn = await drawer.findByRole("button", { name: /^Parar geração$/i });
    fireEvent.click(stopDrawerBtn);
    await waitFor(() => {
      const call = fetchMock.mock.calls.find(
        ([url, init]) =>
          url === "/api/sites/previews/42" &&
          init?.method === "POST" &&
          JSON.parse(String(init.body)).action === "cancel",
      );
      expect(call).toBeDefined();
    });

    // 2. Regerar prévia com troca de modelo na hora
    fireEvent.click(drawer.getByRole("button", { name: /^Regerar prévia$/i }));
    const drawerModelSelect = await drawer.findByLabelText(/Modelo para esta regeração/i);
    fireEvent.change(drawerModelSelect, { target: { value: "gemini-2.5-pro" } });
    fireEvent.click(drawer.getByRole("button", { name: /Regerar \(Modo teste\)/i }));

    await waitFor(() => {
      const retryCall = fetchMock.mock.calls.find(
        ([url, init]) =>
          url === "/api/sites/previews/42" &&
          init?.method === "POST" &&
          JSON.parse(String(init.body)).action === "retry",
      );
      expect(retryCall).toBeDefined();
      expect(JSON.parse(String(retryCall?.[1]?.body))).toMatchObject({
        action: "retry",
        overrideModel: "gemini-2.5-pro",
        testMode: true,
      });
    });

    // 3. Excluir prévia CRM-safe na Gaveta
    fireEvent.click(drawer.getByRole("button", { name: /^Excluir prévia$/i }));
    expect(
      await drawer.findByText(/Remove a prévia, ZIP e URL da Vercel mantendo o cliente intacto no CRM/i),
    ).toBeInTheDocument();
    fireEvent.click(drawer.getByRole("button", { name: /^Confirmar exclusão$/i }));

    await waitFor(() => {
      const delCall = fetchMock.mock.calls.find(
        ([url, init]) => url === "/api/sites/previews/42" && init?.method === "DELETE",
      );
      expect(delCall).toBeDefined();
    });
  });

  it("em SitesSettingsHub exibe aviso claro quando Automático herda fallback incompatível, libera texto-only no Build/Reparo e exige visão no QA", async () => {
    fetchMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url === "/api/sites/settings") {
        return Response.json({
          ok: true,
          models: {
            autonomous_build_model: "",
            autonomous_repair_model: "",
            autonomous_qa_model: "",
          },
          resolvedModels: {
            build: "openrouter:baidu/ernie-5.5-flash-preview:free",
            repair: "openrouter:baidu/ernie-5.5-flash-preview:free",
            qa: "openrouter:baidu/ernie-5.5-flash-preview:free",
            providerLabel: "OpenRouter",
            compatible: false,
            reason: "Modelo padrão global não suporta visão multimodal.",
          },
          previewKit: { ttlHours: 72, watermarkEnabled: true, customBaseUrl: "" },
          workerHealth: { state: "online", hints: [] },
          integrations: {
            aiProviders: { configured: true, labels: ["OpenRouter"] },
            vercel: { configured: true },
            opencode: { ok: true, version: "2.4.4" },
            impeccable: { ok: true },
            chromium: { ok: true },
          },
          agents: [],
          automations: [],
        });
      }
      if (url.startsWith("/api/sites/preview-domains")) {
        return Response.json({ ok: true, domains: [] });
      }
      if (url.startsWith("/api/sites/guidelines")) {
        return Response.json({ ok: true, guidelines: [] });
      }
      return Response.json({ ok: true });
    });

    render(<SitesSettingsHub />);

    expect(
      await screen.findByText(/herdando um fallback incompatível ou desatualizado/i),
    ).toBeInTheDocument();
    expect(
      screen.getByText(/Geração\/Reparo exibem todos os modelos com ferramentas.*Auditoria Visual QA exige visão multimodal/i),
    ).toBeInTheDocument();

    const buildSelect = screen.getByLabelText(/Geração \/ Build \(OpenCode\)/i);
    expect(buildSelect.innerHTML).toContain("openrouter:anthropic/claude-sonnet-4");
    expect(buildSelect.innerHTML).toContain("gemini-2.5-pro");
    expect(buildSelect.innerHTML).toContain("openrouter:meta/text-only-model");
    expect(buildSelect.innerHTML).toContain("· sem visão");
    expect(buildSelect.innerHTML).not.toContain("ernie-5.5");
    expect(buildSelect.innerHTML).not.toContain("deepseek-chat");

    const qaSelect = screen.getByLabelText(/Auditoria Visual QA \/ Logo/i);
    expect(qaSelect.innerHTML).toContain("openrouter:anthropic/claude-sonnet-4");
    expect(qaSelect.innerHTML).toContain("gemini-2.5-pro");
    expect(qaSelect.innerHTML).not.toContain("text-only-model");
    expect(qaSelect.innerHTML).not.toContain("ernie-5.5");
    expect(qaSelect.innerHTML).not.toContain("deepseek-chat");
  });

  it("seletor rápido de Modelo Geral faz lazy load de useAiModels, testa com role='general', cancela teste em voo ao trocar select e salva unificado", async () => {
    let firstTestSignal: AbortSignal | null = null;
    let testCalls = 0;
    let persistedBuild = "openrouter:anthropic/claude-sonnet-4";

    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input);
      if (url === "/api/sites/test-model" && init?.method === "POST") {
        testCalls += 1;
        if (testCalls === 1) {
          firstTestSignal = (init.signal as AbortSignal | undefined) ?? null;
          return new Promise<Response>((_resolve, reject) => {
            init.signal?.addEventListener("abort", () => {
              reject(new DOMException("Aborted", "AbortError"));
            });
          });
        }
        return Response.json({
          ok: true,
          latencyMs: 420,
          provider: "Gemini",
          supportsTools: true,
          supportsVision: true,
        });
      }
      if (url === "/api/sites/settings" && init?.method === "PATCH") {
        const body = JSON.parse(String(init.body || "{}"));
        persistedBuild = body.models?.autonomous_build_model ?? persistedBuild;
        return Response.json({
          ok: true,
          models: {
            autonomous_build_model: persistedBuild,
            autonomous_repair_model: "",
            autonomous_qa_model: "",
          },
          resolvedModels: {
            build: persistedBuild,
            repair: persistedBuild,
            qa: persistedBuild,
            providerLabel: "Gemini",
            compatible: true,
          },
        });
      }
      return Response.json({
        ok: true,
        items: [samplePreviewItem],
        total: 1,
        counts: { all: 1, active: 0, ready: 1, awaitingDelivery: 0, failed: 0, test: 0 },
        workerHealth: { state: "online", hints: [] },
        activeModels: {
          build: persistedBuild,
          repair: persistedBuild,
          qa: persistedBuild,
          configured: {
            build: persistedBuild,
            repair: "",
            qa: "",
          },
          agentOverrides: [],
          providerLabel: "OpenRouter",
          compatible: true,
        },
        setupReady: { hasAiProvider: true, hasModel: true, hasVercelToken: true },
      });
    });

    render(<SitesPage />);
    expect(await screen.findByText("Clínica Sorriso Real")).toBeInTheDocument();

    // No load inicial de /sites, nenhum componente pede /api/ai-models (lazy enabled: false)
    expect(navState.useAiModelsSpy).toHaveBeenCalled();
    expect(
      navState.useAiModelsSpy.mock.calls.every(
        ([opts]) => (opts as { enabled?: boolean } | undefined)?.enabled === false,
      ),
    ).toBe(true);

    // Abre o popover no chip do topo
    const triggerBtn = screen.getByRole("button", { name: /Alterar modelo geral de Sites IA/i });
    expect(triggerBtn).toHaveTextContent("openrouter:anthropic/claude-sonnet-4");
    fireEvent.click(triggerBtn);

    // Ao abrir o popover, habilita carregamento lazy de useAiModels
    await waitFor(() => {
      expect(
        navState.useAiModelsSpy.mock.calls.some(
          ([opts]) => (opts as { enabled?: boolean } | undefined)?.enabled === true,
        ),
      ).toBe(true);
    });

    const unifySwitch = await screen.findByRole("switch", {
      name: /Usar o mesmo para Build, Reparo e QA/i,
    });
    expect(unifySwitch).toBeChecked();

    const modelSelect = screen.getByLabelText(/Modelo padrão/i);
    expect(modelSelect.innerHTML).not.toContain("ernie-5.5");
    expect(modelSelect.innerHTML).not.toContain("deepseek-chat");
    expect(modelSelect.innerHTML).toContain("openrouter:meta/text-only-model");
    expect(modelSelect.innerHTML).toContain("· sem visão");

    // Botão de atualização em tempo real do catálogo de modelos
    fireEvent.click(screen.getByRole("button", { name: /Atualizar catálogo de modelos/i }));
    expect(navState.refreshAiModelsSpy).toHaveBeenCalledTimes(1);

    // Seleciona novo modelo e inicia teste que fica pendente, depois troca o select para validar AbortController
    fireEvent.change(modelSelect, { target: { value: "gemini-2.5-pro" } });
    fireEvent.click(screen.getByRole("button", { name: /^Testar$/i }));
    await waitFor(() => expect(firstTestSignal).not.toBeNull());

    fireEvent.change(modelSelect, { target: { value: "" } });
    expect((firstTestSignal as AbortSignal | null)?.aborted).toBe(true);

    // Seleciona novamente gemini-2.5-pro e conclui teste unificado (role: "general")
    fireEvent.change(modelSelect, { target: { value: "gemini-2.5-pro" } });
    fireEvent.click(screen.getByRole("button", { name: /^Testar$/i }));

    expect(await screen.findByText(/Tools ✓ · Visão ✓/i)).toBeInTheDocument();
    expect(screen.getByText(/420ms/i)).toBeInTheDocument();

    const testCall = fetchMock.mock.calls.filter(
      ([url, init]) => url === "/api/sites/test-model" && init?.method === "POST",
    )[1];
    expect(JSON.parse(String(testCall?.[1]?.body))).toEqual({
      modelRef: "gemini-2.5-pro",
      role: "general",
    });

    // Salvar unificado limpa repair/qa para ""
    fireEvent.click(screen.getByRole("button", { name: /Aplicar como padrão geral/i }));

    await waitFor(() => {
      const patchCall = fetchMock.mock.calls.find(
        ([url, init]) => url === "/api/sites/settings" && init?.method === "PATCH",
      );
      expect(patchCall).toBeDefined();
      expect(JSON.parse(String(patchCall?.[1]?.body))).toEqual({
        models: {
          autonomous_build_model: "gemini-2.5-pro",
          autonomous_repair_model: "",
          autonomous_qa_model: "",
        },
      });
    });

    await waitFor(() => {
      expect(triggerBtn).toHaveTextContent("gemini-2.5-pro");
    });
  });

  it("seletor rápido exibe badge split, testa com role='build', preserva split ao salvar e permite limpar agentOverrides com Seguir global", async () => {
    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input);
      if (url === "/api/sites/test-model" && init?.method === "POST") {
        return Response.json({
          ok: true,
          latencyMs: 310,
          provider: "OpenRouter",
          supportsTools: true,
          supportsVision: false,
        });
      }
      if (url === "/api/sites/settings" && init?.method === "PATCH") {
        const body = JSON.parse(String(init.body || "{}"));
        if (body.agentToggle) {
          return Response.json({ ok: true });
        }
        return Response.json({
          ok: true,
          models: {
            autonomous_build_model: "gemini-2.5-pro",
            autonomous_repair_model: "",
            autonomous_qa_model: "gemini-2.5-flash",
          },
          resolvedModels: {
            build: "gemini-2.5-pro",
            repair: "gemini-2.5-pro",
            qa: "gemini-2.5-flash",
            providerLabel: "Gemini",
            compatible: true,
          },
        });
      }
      return Response.json({
        ok: true,
        items: [samplePreviewItem],
        total: 1,
        counts: { all: 1, active: 1, ready: 1, awaitingDelivery: 0, failed: 0, test: 0 },
        workerHealth: { state: "online", hints: [] },
        activeModels: {
          build: "openrouter:anthropic/claude-sonnet-4",
          repair: "openrouter:anthropic/claude-sonnet-4",
          qa: "gemini-2.5-flash",
          configured: {
            build: "openrouter:anthropic/claude-sonnet-4",
            repair: "",
            qa: "gemini-2.5-flash",
          },
          agentOverrides: [
            {
              agentId: 10,
              name: "Sarah Closer",
              buildModel: "gemini-2.5-pro",
            },
          ],
          providerLabel: "OpenRouter",
          compatible: true,
        },
        setupReady: { hasAiProvider: true, hasModel: true, hasVercelToken: true },
      });
    });

    render(<SitesPage />);
    expect(await screen.findByText("Clínica Sorriso Real")).toBeInTheDocument();

    const triggerBtn = screen.getByRole("button", { name: /Alterar modelo geral de Sites IA/i });
    expect(within(triggerBtn).getByText("split")).toBeInTheDocument();
    expect(
      within(triggerBtn).getByLabelText(/Há agente com modelo próprio diferente do global/i),
    ).toBeInTheDocument();

    fireEvent.click(triggerBtn);

    const unifySwitch = await screen.findByRole("switch", {
      name: /Usar o mesmo para Build, Reparo e QA/i,
    });
    expect(unifySwitch).not.toBeChecked();
    expect(screen.getByText(/gemini-2\.5-flash/i)).toBeInTheDocument();
    expect(screen.getByText("Vale para próximas gerações")).toBeInTheDocument();
    expect(screen.getByText("Sarah Closer")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /Abrir \/agente/i })).toHaveAttribute("href", "/agente");

    // Testar com toggle desligado envia role: "build"
    fireEvent.click(screen.getByRole("button", { name: /^Testar$/i }));
    expect(await screen.findByText(/Tools ✓/i)).toBeInTheDocument();
    const testCall = fetchMock.mock.calls.find(
      ([url, init]) => url === "/api/sites/test-model" && init?.method === "POST",
    );
    expect(JSON.parse(String(testCall?.[1]?.body))).toEqual({
      modelRef: "openrouter:anthropic/claude-sonnet-4",
      role: "build",
    });

    // Clicar em "Seguir global" dispara PATCH agentToggle com sitePreviewBuildModel: ""
    fireEvent.click(screen.getByRole("button", { name: /Seguir global/i }));
    await waitFor(() => {
      const toggleCall = fetchMock.mock.calls.find(
        ([url, init]) =>
          url === "/api/sites/settings" &&
          init?.method === "PATCH" &&
          Boolean(JSON.parse(String(init.body || "{}")).agentToggle),
      );
      expect(toggleCall).toBeDefined();
      expect(JSON.parse(String(toggleCall?.[1]?.body))).toEqual({
        agentToggle: { agentId: 10, sitePreviewBuildModel: "" },
      });
    });

    // Salvar mantendo split envia apenas autonomous_build_model
    fireEvent.change(screen.getByLabelText(/Modelo padrão/i), {
      target: { value: "gemini-2.5-pro" },
    });
    fireEvent.click(screen.getByRole("button", { name: /Aplicar como padrão geral/i }));

    await waitFor(() => {
      const saveCall = fetchMock.mock.calls.find(
        ([url, init]) =>
          url === "/api/sites/settings" &&
          init?.method === "PATCH" &&
          Boolean(JSON.parse(String(init.body || "{}")).models),
      );
      expect(saveCall).toBeDefined();
      expect(JSON.parse(String(saveCall?.[1]?.body))).toEqual({
        models: { autonomous_build_model: "gemini-2.5-pro" },
      });
    });
  });

  it("useAiModels({ enabled: false }) não dispara fetch('/api/ai-models') até enabled virar true", async () => {
    const actualMod =
      await vi.importActual<typeof import("@/hooks/use-ai-models")>("@/hooks/use-ai-models");
    actualMod.resetAiModelsCacheForTests();

    fetchMock.mockResolvedValue(
      Response.json({
        success: true,
        models: [{ id: "gemini-2.5-pro", name: "Gemini 2.5 Pro", provider: "gemini" }],
      }),
    );

    function Harness({ enabled }: { enabled: boolean }) {
      const { models, loading } = actualMod.useAiModels({ enabled });
      return (
        <div>
          <span data-testid="count">{models.length}</span>
          <span data-testid="loading">{String(loading)}</span>
        </div>
      );
    }

    const { rerender } = render(<Harness enabled={false} />);
    expect(screen.getByTestId("count")).toHaveTextContent("0");
    expect(screen.getByTestId("loading")).toHaveTextContent("false");
    expect(fetchMock).not.toHaveBeenCalled();

    rerender(<Harness enabled={true} />);
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith("/api/ai-models", { cache: "no-store" });
      expect(screen.getByTestId("count")).toHaveTextContent("1");
    });
  });

  it("oculta erro fantasma em prévias prontas/aguardando entrega na tabela e na gaveta, e exibe violações desktop/mobile/detector no QA", async () => {
    const readyWithStaleError: PreviewListItem = {
      ...samplePreviewItem,
      id: 91,
      nomeNegocio: "Era do Gelo",
      previaStatus: "PREVIA_PRONTA",
      error: "Reprovado no QA: Desktop: qa-browser-failed",
    };
    const awaitingWithStaleError: PreviewListItem = {
      ...samplePreviewItem,
      id: 92,
      nomeNegocio: "Dra. Catarina",
      previaStatus: "PREVIA_AGUARDANDO_ENTREGA",
      error: "Timeout antigo fantasma",
    };

    fetchMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url === "/api/sites/previews/91") {
        return Response.json({
          ok: true,
          preview: {
            ...samplePreviewDetail,
            id: 91,
            nomeNegocio: "Era do Gelo",
            previaStatus: "PREVIA_PRONTA",
            targetUrl: null,
            error: "Reprovado no QA: Desktop: qa-browser-failed",
            qa: {
              ...samplePreviewDetail.qa,
              geometry: {
                desktop: {
                  viewport: "desktop",
                  ok: false,
                  violations: [
                    { code: "stuck-invisible-content", message: "2 blocos presos em opacity: 0" },
                  ],
                },
                mobile: {
                  viewport: "mobile",
                  ok: false,
                  violations: [
                    { code: "horizontal-overflow", message: "scrollWidth excedeu 390px" },
                  ],
                },
              },
              detector: {
                clean: false,
                issuesCount: 1,
                findings: [
                  {
                    rule: "overused-font",
                    severity: "warning",
                    selector: "h1",
                    message: "Fonte genérica detectada",
                  },
                ],
              },
            },
          },
        });
      }
      return Response.json({
        ok: true,
        items: [readyWithStaleError, awaitingWithStaleError],
        total: 2,
        counts: { all: 2, active: 0, ready: 1, awaitingDelivery: 1, failed: 0, test: 0 },
        workerHealth: { state: "online", hints: [] },
        activeModels: { build: "openrouter:anthropic/claude-sonnet-4", compatible: true },
        setupReady: { hasAiProvider: true, hasModel: true, hasVercelToken: true },
      });
    });

    render(<SitesPage />);
    expect(await screen.findByText("Era do Gelo")).toBeInTheDocument();
    expect(screen.getByText("Dra. Catarina")).toBeInTheDocument();

    // Nenhum erro fantasma na tabela para PREVIA_PRONTA ou PREVIA_AGUARDANDO_ENTREGA
    expect(screen.queryByText(/qa-browser-failed/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/Timeout antigo fantasma/i)).not.toBeInTheDocument();

    // Abre a gaveta para Era do Gelo
    fireEvent.click(screen.getByRole("button", { name: "Era do Gelo" }));
    const dialog = await screen.findByRole("dialog");
    const drawer = within(dialog);

    // Erro fantasma oculto mesmo no fallback de visualização sem URL
    expect(await drawer.findByText("Visualização direta indisponível")).toBeInTheDocument();
    expect(drawer.queryByText(/qa-browser-failed/i)).not.toBeInTheDocument();

    // Violações desktop, mobile e detector exibidas na seção Check físico + Impeccable
    expect(drawer.getByText("Check físico + Impeccable")).toBeInTheDocument();
    expect(drawer.getByText("Violações Desktop (1)")).toBeInTheDocument();
    expect(drawer.getByText("stuck-invisible-content")).toBeInTheDocument();
    expect(drawer.getByText("Violações Mobile (1)")).toBeInTheDocument();
    expect(drawer.getByText("horizontal-overflow")).toBeInTheDocument();
    expect(drawer.getByText("Detector Impeccable (1)")).toBeInTheDocument();
    expect(drawer.getByText("overused-font")).toBeInTheDocument();
  });

  it("exibe seletor 'Corrigir site atual' vs 'Recriar do zero' no Hub quando hasRecoverableHtml=true e envia retryMode correto no POST", async () => {
    const recoverableFailedItem: PreviewListItem = {
      ...samplePreviewItem,
      id: 105,
      nomeNegocio: "Café Floresta",
      previaStatus: "PREVIA_FALHOU",
      hasRecoverableHtml: true,
      error: "Check físico detectou overflow horizontal no mobile",
      targetUrl: null,
      linkPrevia: null,
    };
    const plainFailedItem: PreviewListItem = {
      ...samplePreviewItem,
      id: 106,
      nomeNegocio: "Padaria Sem HTML",
      previaStatus: "PREVIA_FALHOU",
      hasRecoverableHtml: false,
      error: "Falha antes de criar index.html",
      targetUrl: null,
      linkPrevia: null,
    };

    const retryBodies: Array<Record<string, unknown>> = [];
    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input);
      if (url === "/api/sites/previews/105" && init?.method === "POST") {
        retryBodies.push(JSON.parse(String(init.body || "{}")));
        return Response.json({ ok: true, action: "retry", leadId: 105, message: "OK" });
      }
      return Response.json({
        ok: true,
        items: [recoverableFailedItem, plainFailedItem],
        total: 2,
        counts: { all: 2, active: 0, ready: 0, awaitingDelivery: 0, failed: 2, test: 0 },
        workerHealth: { state: "online", hints: [] },
        activeModels: { build: "openrouter:anthropic/claude-sonnet-4", compatible: true },
        setupReady: { hasAiProvider: true, hasModel: true, hasVercelToken: true },
      });
    });

    render(<SitesPage />);

    // Badge discreto aparece apenas no item com hasRecoverableHtml=true
    expect(await screen.findByText("Café Floresta")).toBeInTheDocument();
    expect(screen.getAllByText("HTML salvo para reparo")).toHaveLength(1);

    // Item sem hasRecoverableHtml mantém o fluxo direto sem poluir com o seletor
    fireEvent.click(screen.getByRole("button", { name: /Trocar modelo e regerar Padaria Sem HTML/i }));
    expect(screen.queryByRole("button", { name: /Corrigir site atual/i })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Recriar do zero/i })).not.toBeInTheDocument();

    // Abre painel de retry do item com hasRecoverableHtml=true
    fireEvent.click(screen.getByRole("button", { name: /Trocar modelo e regerar Café Floresta/i }));

    const repairOption = await screen.findByRole("button", { name: /Corrigir site atual/i });
    const rebuildOption = screen.getByRole("button", { name: /Recriar do zero/i });

    expect(repairOption).toHaveAttribute("aria-pressed", "true");
    expect(rebuildOption).toHaveAttribute("aria-pressed", "false");
    expect(
      screen.getByText("Mantém o site já gerado e corrige apenas os defeitos detectados."),
    ).toBeInTheDocument();
    expect(
      screen.getByText("Descarta o HTML atual e gera uma nova versão completa."),
    ).toBeInTheDocument();

    // Submete com padrão selecionado -> envia retryMode: "repair"
    fireEvent.click(screen.getByRole("button", { name: /Corrigir com este modelo/i }));

    await waitFor(() => {
      expect(retryBodies).toHaveLength(1);
      expect(retryBodies[0]).toMatchObject({
        action: "retry",
        retryMode: "repair",
      });
    });

    // Reabre painel e troca para "Recriar do zero" -> envia retryMode: "rebuild"
    fireEvent.click(screen.getByRole("button", { name: /Trocar modelo e regerar Café Floresta/i }));
    const rebuildOptionAgain = await screen.findByRole("button", { name: /Recriar do zero/i });
    fireEvent.click(rebuildOptionAgain);

    expect(screen.getByRole("button", { name: /Corrigir site atual/i })).toHaveAttribute(
      "aria-pressed",
      "false",
    );
    expect(rebuildOptionAgain).toHaveAttribute("aria-pressed", "true");

    fireEvent.click(screen.getByRole("button", { name: /Recriar agora/i }));

    await waitFor(() => {
      expect(retryBodies).toHaveLength(2);
      expect(retryBodies[1]).toMatchObject({
        action: "retry",
        retryMode: "rebuild",
      });
    });
  });

  it("na Gaveta de Inspeção exibe seletor de reparo vs recriar quando hasRecoverableHtml=true e envia retryMode correto", async () => {
    const retryBodies: Array<Record<string, unknown>> = [];
    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input);
      if (url === "/api/sites/previews/42" && init?.method === "POST") {
        retryBodies.push(JSON.parse(String(init.body || "{}")));
        return Response.json({ ok: true, action: "retry", leadId: 42 });
      }
      if (url === "/api/sites/previews/42") {
        return Response.json({
          ok: true,
          preview: {
            ...samplePreviewDetail,
            previaStatus: "PREVIA_FALHOU",
            hasRecoverableHtml: true,
            targetUrl: null,
            error: "Falha no check físico: imagem quebrada no hero",
            qa: {
              ...samplePreviewDetail.qa,
              score: 45,
              passed: false,
              summary: "Check físico encontrou 1 imagem quebrada.",
            },
          },
        });
      }
      return Response.json({
        ok: true,
        items: [
          {
            ...samplePreviewItem,
            previaStatus: "PREVIA_FALHOU",
            hasRecoverableHtml: true,
            targetUrl: null,
          },
        ],
        total: 1,
        counts: { all: 1, active: 0, ready: 0, awaitingDelivery: 0, failed: 1, test: 0 },
        workerHealth: { state: "online", hints: [] },
        activeModels: { build: "openrouter:anthropic/claude-sonnet-4", compatible: true },
        setupReady: { hasAiProvider: true, hasModel: true, hasVercelToken: true },
      });
    });

    render(<SitesPage />);
    fireEvent.click(await screen.findByRole("button", { name: /Visualizar/i }));

    const dialog = await screen.findByRole("dialog");
    const drawer = within(dialog);

    expect(await drawer.findByText("Reprovado no check físico")).toBeInTheDocument();
    expect(drawer.queryByText(/Reprovado na nota Vision/i)).not.toBeInTheDocument();

    const repairOption = await drawer.findByRole("button", { name: /Corrigir site atual/i });
    const rebuildOption = drawer.getByRole("button", { name: /Recriar do zero/i });
    expect(repairOption).toHaveAttribute("aria-pressed", "true");
    expect(rebuildOption).toHaveAttribute("aria-pressed", "false");

    // Padrão envia retryMode: "repair"
    fireEvent.click(drawer.getByRole("button", { name: /Corrigir \(Modo teste\)/i }));
    await waitFor(() => {
      expect(retryBodies).toHaveLength(1);
      expect(retryBodies[0]).toMatchObject({
        action: "retry",
        retryMode: "repair",
        testMode: true,
      });
    });

    // Selecionar "Recriar do zero" envia retryMode: "rebuild"
    fireEvent.click(drawer.getByRole("button", { name: /Recriar do zero/i }));
    expect(drawer.getByRole("button", { name: /Recriar do zero/i })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    fireEvent.click(drawer.getByRole("button", { name: /Recriar \(Modo teste\)/i }));

    await waitFor(() => {
      expect(retryBodies).toHaveLength(2);
      expect(retryBodies[1]).toMatchObject({
        action: "retry",
        retryMode: "rebuild",
        testMode: true,
      });
    });
  });

  it("no Hub exibe snippet de log ao vivo, badge Ajuste /impeccable e abre gaveta direto na aba Logs ao vivo", async () => {
    const activeEditItem: PreviewListItem = {
      ...samplePreviewItem,
      id: 201,
      nomeNegocio: "Studio Aurora",
      previaStatus: "EXECUTANDO_OPENCODE",
      activeMode: "edit",
      liveModelUsed: "gemini-2.5-pro",
      liveLogLast: {
        ts: "2026-12-16T21:10:05Z",
        source: "impeccable",
        level: "step",
        message: "Aplicando /polish no hero desktop",
      },
      versionsCount: 2,
    };

    fetchMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url === "/api/sites/previews/201") {
        return Response.json({
          ok: true,
          preview: {
            ...samplePreviewDetail,
            id: 201,
            nomeNegocio: "Studio Aurora",
            previaStatus: "EXECUTANDO_OPENCODE",
            activeMode: "edit",
            modelUsed: "openrouter:anthropic/claude-sonnet-4",
            liveModelUsed: "gemini-2.5-pro",
            lastEditRequest: {
              command: "polish",
              scope: "both",
              instruction: "Melhorar espaçamento dos cards",
              requestedAt: "2026-12-16T21:10:00Z",
            },
            liveLogs: [
              {
                seq: 1,
                ts: "2026-12-16T21:10:01Z",
                source: "pipeline",
                level: "info",
                message: "Iniciando edição cirúrgica",
              },
              {
                seq: 2,
                ts: "2026-12-16T21:10:03Z",
                source: "opencode",
                level: "tool",
                message: "Lendo src/index.html",
              },
              {
                seq: 3,
                ts: "2026-12-16T21:10:05Z",
                source: "impeccable",
                level: "warn",
                message: "Contraste limítrofe ajustado no botão primário",
              },
            ],
          },
        });
      }
      return Response.json({
        ok: true,
        items: [activeEditItem],
        total: 1,
        counts: { all: 1, active: 1, ready: 0, awaitingDelivery: 0, failed: 0, test: 0 },
        workerHealth: { state: "online", hints: [] },
        activeModels: { build: "openrouter:anthropic/claude-sonnet-4", compatible: true },
        setupReady: { hasAiProvider: true, hasModel: true, hasVercelToken: true },
      });
    });

    render(<SitesPage />);

    expect(await screen.findByText(/Ajuste \/impeccable/i)).toBeInTheDocument();
    expect(screen.getByText(/Aplicando \/polish no hero desktop/i)).toBeInTheDocument();
    expect(screen.getAllByText("gemini-2.5-pro").length).toBeGreaterThanOrEqual(1);

    fireEvent.click(screen.getByRole("button", { name: /^Logs ao vivo$/i }));

    const dialog = await screen.findByRole("dialog");
    const drawer = within(dialog);

    const logsToggleBtn = await drawer.findByRole("button", { name: /Logs ao vivo \(3\)/i });
    expect(logsToggleBtn).toHaveAttribute("aria-pressed", "true");
    expect(drawer.getByText("Failover ativo")).toBeInTheDocument();
    expect(drawer.getByText("Lendo src/index.html")).toBeInTheDocument();
    expect(
      drawer.getByText("Contraste limítrofe ajustado no botão primário"),
    ).toBeInTheDocument();

    // Filtro Alertas mostra apenas warn/error
    fireEvent.click(drawer.getByRole("button", { name: /Alertas \(1\)/i }));
    expect(drawer.queryByText("Lendo src/index.html")).not.toBeInTheDocument();
    expect(
      drawer.getByText("Contraste limítrofe ajustado no botão primário"),
    ).toBeInTheDocument();

    // Alterna para Prévia e exibe faixa superior fina com Ver logs ao vivo
    fireEvent.click(drawer.getByRole("button", { name: /^Prévia$/i }));
    expect(await drawer.findByTitle("Prévia de Studio Aurora")).toBeInTheDocument();
    expect(drawer.getByRole("button", { name: /Ver logs ao vivo/i })).toBeInTheDocument();
  });

  it("na Gaveta permite editar site com IA (/impeccable) e restaurar versão anterior (rollback em 2 cliques)", async () => {
    const postPayloads: Array<Record<string, unknown>> = [];
    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input);
      if (url === "/api/sites/previews/42" && init?.method === "POST") {
        const parsed = JSON.parse(String(init.body || "{}")) as Record<string, unknown>;
        postPayloads.push(parsed);
        if (parsed.action === "edit") {
          return Response.json({
            ok: true,
            action: "edit",
            leadId: 42,
            runId: "edit-run-1",
            previaStatus: "EXECUTANDO_OPENCODE",
            message: "Ajuste enfileirado.",
          });
        }
        return Response.json({
          ok: true,
          action: "rollback",
          leadId: 42,
          versionId: "v-1",
          targetUrl: "https://clinica-sorriso-42-v1.vercel.app",
          trackedUrl: "https://previas.agencia.com.br/p/tok-42",
          qaScore: 91,
          message: "Versão v1 restaurada.",
        });
      }
      if (url === "/api/sites/previews/42") {
        return Response.json({
          ok: true,
          preview: {
            ...samplePreviewDetail,
            lastEditError: "Timeout no deploy da tentativa anterior",
            liveLogs: [
              {
                seq: 1,
                ts: "2026-12-16T20:00:00Z",
                source: "qa",
                level: "success",
                message: "Check físico aprovado com 88/100",
              },
            ],
            versions: [
              {
                versionId: "v-1",
                createdAt: "2026-12-16T19:00:00Z",
                label: "Versão 1 (Original)",
                archivePath: "sites/42/v1.zip",
                targetUrl: "https://clinica-sorriso-42-v1.vercel.app",
                deploymentId: "dpl_1",
                qaScore: 91,
                modelUsed: "openrouter:anthropic/claude-sonnet-4",
                command: "polish",
                instruction: "Refinar espaçamento inicial",
              },
            ],
          },
        });
      }
      return Response.json({
        ok: true,
        items: [samplePreviewItem],
        total: 1,
        counts: { all: 1, active: 0, ready: 1, awaitingDelivery: 0, failed: 0, test: 0 },
        workerHealth: { state: "online", hints: [] },
        activeModels: { build: "openrouter:anthropic/claude-sonnet-4", compatible: true },
        setupReady: { hasAiProvider: true, hasModel: true, hasVercelToken: true },
      });
    });

    render(<SitesPage />);
    fireEvent.click(await screen.findByRole("button", { name: /Visualizar/i }));

    const dialog = await screen.findByRole("dialog");
    const drawer = within(dialog);

    // Exibe alerta discreto de lastEditError confirmando que versão anterior ficou no ar
    expect(
      await drawer.findByText(/A versão anterior do site permaneceu no ar/i),
    ).toBeInTheDocument();
    expect(drawer.getByText(/Timeout no deploy da tentativa anterior/i)).toBeInTheDocument();

    // Botão começa desabilitado em "Livre" sem texto
    const applyBtn = drawer.getByRole("button", { name: /Aplicar ajuste com IA/i });
    expect(applyBtn).toBeDisabled();

    // Seleciona /polish, mobile, preenche instrução e escolhe modelo
    fireEvent.click(drawer.getByRole("button", { name: "/polish" }));
    const scopeGroup = drawer.getByRole("group", { name: "Escopo da alteração" });
    fireEvent.click(within(scopeGroup).getByRole("button", { name: "Mobile" }));
    fireEvent.change(drawer.getByLabelText(/Instrução cirúrgica/i), {
      target: { value: "Ajustar padding do header no celular" },
    });
    expect(drawer.getByText("36/1500")).toBeInTheDocument();

    fireEvent.change(drawer.getByLabelText(/Modelo para este ajuste/i), {
      target: { value: "gemini-2.5-pro" },
    });
    expect(applyBtn).not.toBeDisabled();
    fireEvent.click(applyBtn);

    await waitFor(() => {
      const editPayload = postPayloads.find((p) => p.action === "edit");
      expect(editPayload).toEqual({
        action: "edit",
        instruction: "Ajustar padding do header no celular",
        command: "polish",
        scope: "mobile",
        includeVisualContext: true,
        overrideModel: "gemini-2.5-pro",
      });
    });

    // Versões anteriores + rollback em 2 cliques
    expect(drawer.getByText("Versões anteriores (1)")).toBeInTheDocument();
    expect(drawer.getByText("Versão 1 (Original)")).toBeInTheDocument();

    fireEvent.click(drawer.getByRole("button", { name: /^Restaurar$/i }));
    fireEvent.click(drawer.getByRole("button", { name: /^Confirmar$/i }));

    await waitFor(() => {
      const rollbackPayload = postPayloads.find((p) => p.action === "rollback");
      expect(rollbackPayload).toEqual({
        action: "rollback",
        versionId: "v-1",
      });
    });
  });

  it("permite colar imagem com Ctrl+V ou anexar na Instrução cirúrgica, alerta modelo sem visão e envia referenceImages", async () => {
    const postPayloads: Array<Record<string, unknown>> = [];

    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input);
      if (url === "/api/sites/previews/42" && init?.method === "POST") {
        const payload = JSON.parse(String(init.body || "{}")) as Record<string, unknown>;
        postPayloads.push(payload);
        return Response.json({
          ok: true,
          action: "edit",
          leadId: 42,
          runId: "run-edit-img-1",
          previaStatus: "PREVIA_SOLICITADA",
          referenceImagesCount: 1,
          message: "Edição (/freeform) enfileirada imediatamente.",
        });
      }
      if (url === "/api/sites/previews/42") {
        return Response.json({
          ok: true,
          preview: samplePreviewDetail,
        });
      }
      return Response.json({
        ok: true,
        items: [samplePreviewItem],
        total: 1,
        counts: { all: 1, active: 0, ready: 1, awaitingDelivery: 0, failed: 0, test: 0 },
        workerHealth: { state: "online", hints: [] },
        activeModels: { build: "openrouter:anthropic/claude-sonnet-4", compatible: true },
        setupReady: { hasAiProvider: true, hasModel: true, hasVercelToken: true },
      });
    });

    render(<SitesPage />);
    fireEvent.click(await screen.findByRole("button", { name: /Visualizar/i }));

    const dialog = await screen.findByRole("dialog");
    const drawer = within(dialog);

    const textarea = await drawer.findByLabelText(/Instrução cirúrgica/i);
    const applyBtn = drawer.getByRole("button", { name: /Aplicar ajuste com IA/i });
    expect(applyBtn).toBeDisabled();

    // Simula Ctrl+V com print PNG no textarea
    const pngBytes = new Uint8Array([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
      0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
    ]);
    const pastedFile = new File([pngBytes], "bug-hero.png", { type: "image/png" });

    fireEvent.paste(textarea, {
      clipboardData: {
        items: [
          {
            kind: "file",
            type: "image/png",
            getAsFile: () => pastedFile,
          },
        ],
      },
    });

    // Miniatura aparece + aviso de que é apenas referência visual + botão habilita mesmo sem texto
    expect(await drawer.findByAltText(/Referência visual: bug-hero\.png/i)).toBeInTheDocument();
    expect(
      drawer.getByText(/Somente referência visual para a IA — não entra no site publicado nem no ZIP/i),
    ).toBeInTheDocument();
    expect(applyBtn).not.toBeDisabled();

    // Selecionar modelo sem visão exibe aviso imediato
    fireEvent.change(drawer.getByLabelText(/Modelo para este ajuste/i), {
      target: { value: "openrouter:meta/text-only-model" },
    });
    expect(await drawer.findByText(/Modelo selecionado não tem visão/i)).toBeInTheDocument();

    // Troca de volta para modelo com visão e envia
    fireEvent.change(drawer.getByLabelText(/Modelo para este ajuste/i), {
      target: { value: "gemini-2.5-pro" },
    });
    expect(drawer.queryByText(/Modelo selecionado não tem visão/i)).not.toBeInTheDocument();

    fireEvent.click(applyBtn);

    await waitFor(() => {
      const editPayload = postPayloads.find((p) => p.action === "edit");
      expect(editPayload).toBeDefined();
      expect(editPayload?.overrideModel).toBe("gemini-2.5-pro");
      const refs = editPayload?.referenceImages as Array<{ name: string; dataUrl: string }>;
      expect(Array.isArray(refs)).toBe(true);
      expect(refs).toHaveLength(1);
      expect(refs[0].name).toBe("bug-hero.png");
      expect(refs[0].dataUrl).toMatch(/^data:image\/png;base64,/);
    });
  });
});
