import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ClientSession } from "@/lib/use-session";

const hoisted = vi.hoisted(() => ({
  toast: {
    success: vi.fn(),
    error: vi.fn(),
    warning: vi.fn(),
    info: vi.fn(),
  },
  session: {
    authenticated: true,
    clientId: "tenant-l4-ops",
    isAdmin: true,
    impersonating: false,
    canConfigureAiModels: true,
    defaultAiModel: "gemini-2.5-flash",
    features: {
      agente: true,
      whatsapp: true,
      automacao: true,
      captador: true,
      disparo: true,
      followup: true,
      sites: true,
    },
  } as ClientSession,
}));

vi.mock("sonner", () => ({
  Toaster: () => null,
  toast: hoisted.toast,
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
  usePathname: () => "/whatsapp",
}));

vi.mock("@/components/layout/header", () => ({ Header: () => null }));
vi.mock("@/components/media-uploader", () => ({ MediaUploader: () => null }));
vi.mock("@/components/lead-intelligence-batch", () => ({ LeadIntelligenceBatch: () => null }));
vi.mock("@/app/automacao/AutomationLogs", () => ({ AutomationLogs: () => null }));
vi.mock("@/components/mentor-preview-queue-panel", () => ({ MentorPreviewQueuePanel: () => null }));
vi.mock("@/components/instagram/instagram-dm-queue-cockpit", () => ({ InstagramDmQueueCockpit: () => null }));
vi.mock("@/components/ai-module-shared", () => ({
  ModelOptions: () => <option value="gemini-2.5-flash">Gemini 2.5 Flash</option>,
  RadixModelOptions: () => null,
}));

vi.mock("@/lib/use-session", () => ({
  useClientSession: () => ({
    session: hoisted.session,
    loading: false,
    clientId: hoisted.session.clientId ?? "tenant-l4-ops",
  }),
}));

vi.mock("@/hooks/use-realtime", () => ({
  subscribeTenantStream: () => () => {},
}));

import { ConfirmDialogHost } from "@/components/ui/confirm-dialog";
import { WebhookGuide } from "@/app/agente/_components/webhook-guide";
import { AgentSwitcher } from "@/app/agente/_components/agent-switcher";
import WhatsAppPage from "@/app/whatsapp/page";
import { InstagramConnectionTab } from "@/components/instagram/instagram-connection-tab";
import CaptadorPage from "@/app/captador/page";
import DisparoPage from "@/app/disparo/page";
import FollowUpPage from "@/app/follow-up/page";
import ProspeccaoSitesPage from "@/app/prospeccao-sites/page";

function readRepoFile(relPath: string): string {
  return readFileSync(path.resolve(process.cwd(), relPath), "utf8");
}

class MockEventSource {
  static instances: MockEventSource[] = [];
  url: string;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  closed = false;

  constructor(url: string) {
    this.url = url;
    MockEventSource.instances.push(this);
  }

  close() {
    this.closed = true;
  }
}

describe("Lote 4 Wave 4B - Ops, PT-BR, SSE cleanup, hydration e dialogs", () => {
  let fetchMock: ReturnType<typeof vi.fn<typeof fetch>>;

  beforeEach(() => {
    fetchMock = vi.fn<typeof fetch>();
    vi.stubGlobal("fetch", fetchMock);
    vi.stubGlobal("EventSource", MockEventSource as unknown as typeof EventSource);
    MockEventSource.instances = [];
    Element.prototype.scrollIntoView = vi.fn();
    vi.spyOn(window, "scrollTo").mockImplementation(() => {});
    hoisted.toast.success.mockReset();
    hoisted.toast.error.mockReset();
    hoisted.toast.warning.mockReset();
    hoisted.toast.info.mockReset();
  });

  afterEach(async () => {
    await act(async () => {});
    cleanup();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("BUG-039: nenhum arquivo do escopo Wave 4B mantém alert/confirm/prompt nativos", () => {
    const scopedFiles = [
      "src/app/agente/page.tsx",
      "src/app/agente/_components/agent-switcher.tsx",
      "src/app/agente/_tabs/info-tab.tsx",
      "src/app/agente/_components/webhook-guide.tsx",
      "src/app/whatsapp/page.tsx",
      "src/components/instagram/instagram-connection-tab.tsx",
      "src/app/automacao/page.tsx",
      "src/app/captador/page.tsx",
      "src/app/disparo/page.tsx",
      "src/app/follow-up/page.tsx",
      "src/app/prospeccao-sites/page.tsx",
    ];
    for (const file of scopedFiles) {
      const content = readRepoFile(file);
      expect(content, `${file} ainda contém alert/confirm/prompt nativo`).not.toMatch(
        /\b(?:window\.)?(?:alert|confirm|prompt)\s*\(/,
      );
    }
  });

  it("BUG-039: AgentSwitcher usa ConfirmDialogHost ao excluir agente sem window.confirm", async () => {
    const windowConfirmSpy = vi.spyOn(window, "confirm");
    fetchMock.mockResolvedValue(Response.json({ ok: true, success: true }));

    render(
      <>
        <AgentSwitcher
          activeAgentId={1}
          agentsList={[{ id: 1, name: "Agente Principal" }]}
          setAgentsList={vi.fn()}
          setActiveAgentId={vi.fn()}
          loadAgent={vi.fn()}
        />
        <ConfirmDialogHost />
      </>,
    );

    fireEvent.click(screen.getByRole("button", { name: "Excluir agente selecionado" }));
    const dialog = await screen.findByRole("dialog");
    expect(dialog).toHaveTextContent("Deletar agente?");
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancelar" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(fetchMock).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Excluir agente selecionado" }));
    const dialog2 = await screen.findByRole("dialog");
    fireEvent.click(within(dialog2).getByRole("button", { name: "Excluir" }));
    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith("/api/agent/settings?agent_id=1", { method: "DELETE" }),
    );
    expect(windowConfirmSpy).not.toHaveBeenCalled();
  });

  it("BUG-039 & BUG-050: WhatsAppPage deleteCloud usa confirmAction, valida res.ok e trata erro com toast", async () => {
    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.startsWith("/api/instances")) {
        return Response.json({
          ok: true,
          instances: [
            { id: "c1", instance_name: "cloud-vendas", agent_id: 1, status: "open", provider: "whatsapp_cloud" },
          ],
          agents: [{ id: 1, name: "Agente 1" }],
        });
      }
      if (url.startsWith("/api/whatsapp/cloud") && (!init?.method || init.method === "GET")) {
        return Response.json({
          success: true,
          connection: {
            instance_name: "cloud-vendas",
            agent_id: 1,
            config: { phone_number_id: "123", verify_token: "vt" },
          },
        });
      }
      if (url === "/api/whatsapp/cloud" && init?.method === "POST") {
        return Response.json({ success: false, error: "Erro no servidor Cloud" }, { status: 500 });
      }
      if (url === "/api/config/ngrok") return Response.json({ url: "" });
      if (url === "/api/whatsapp/proxy") return Response.json({ proxies: [] });
      return Response.json({ ok: true, success: true, connections: [] });
    });

    render(
      <>
        <WhatsAppPage />
        <ConfirmDialogHost />
      </>,
    );

    const editCloudBtn = await screen.findByRole("button", { name: "Editar" });
    fireEvent.click(editCloudBtn);

    const cloudDialog = await screen.findByRole("dialog");
    fireEvent.click(within(cloudDialog).getByRole("button", { name: "Excluir" }));

    const dialogs = await screen.findAllByRole("dialog");
    const confirmDialog = dialogs[dialogs.length - 1];
    expect(confirmDialog).toHaveTextContent('Apagar a conexão Cloud "cloud-vendas"?');
    fireEvent.click(within(confirmDialog).getByRole("button", { name: "Apagar" }));

    await waitFor(() =>
      expect(hoisted.toast.error).toHaveBeenCalledWith("Erro no servidor Cloud"),
    );
  });

  it("BUG-039: InstagramConnectionTab usa confirmAction para desconectar conta", async () => {
    fetchMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url.startsWith("/api/instagram/connections")) {
        return Response.json({
          ok: true,
          connections: [
            {
              id: "ig-1",
              instance_name: "ig_main",
              provider: "instagram_official",
              status: "open",
              agent_id: 1,
              ig_account_id: "999",
              ig_username: "minhaloja",
              token_expires_at: null,
              enabled: true,
              outreach_mode: "assisted_1click",
              hasAccessToken: true,
              hasWebhookSecret: true,
            },
          ],
          governor: {
            dm_sent_today: 0,
            dm_daily_cap: 10,
            dm_remaining_today: 10,
            dm_last_hour: 0,
            dm_hourly_cap: 5,
            replies_24h: 0,
            queue_pending: 0,
            in_business_hours: true,
          },
          queue_stats: { queued: 0, sent: 0, skipped: 0, failed: 0, replied: 0 },
        });
      }
      if (url.startsWith("/api/agent/settings")) {
        return Response.json({ agents: [{ id: 1, name: "Agente IG" }] });
      }
      return Response.json({ ok: true });
    });

    render(
      <>
        <InstagramConnectionTab agents={[{ id: 1, name: "Agente IG" }]} />
        <ConfirmDialogHost />
      </>,
    );

    const disconnectBtn = await screen.findByRole("button", { name: /Desconectar/i });
    fireEvent.click(disconnectBtn);

    const dialog = await screen.findByRole("dialog");
    expect(dialog).toHaveTextContent("@minhaloja");
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancelar" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  });

  it("BUG-048: WebhookGuide exibe 'Salvar' em PT-BR no lugar de 'Save'", () => {
    render(<WebhookGuide webhookUrl="https://painel.exemplo.com/api/webhooks/whatsapp" />);
    fireEvent.click(screen.getByRole("button", { name: /Como ligar o Webhook/i }));
    expect(screen.getByText("Salvar")).toBeInTheDocument();
    expect(screen.queryByText(/^Save$/)).not.toBeInTheDocument();
  });

  it("BUG-038: CaptadorPage aplica h-full max-h-full e .mobile-safe-bottom", () => {
    fetchMock.mockImplementation(async () => Response.json({ leads: [], instances: [] }));
    const { container } = render(<CaptadorPage />);
    const root = container.firstElementChild as HTMLElement;
    expect(root.className).toContain("h-full");
    expect(root.className).toContain("max-h-full");
    expect(root.className).not.toContain("h-[100dvh]");
    expect(container.querySelector(".mobile-safe-bottom")).not.toBeNull();
  });

  it("BUG-044: CaptadorPage e ProspeccaoSitesPage cancelam timer de reconexão SSE ao desmontar", async () => {
    vi.useFakeTimers();
    fetchMock.mockImplementation(async () =>
      Response.json({ ok: true, success: true, leads: [], total: 0, campaigns: [], automations: [], instances: [] }),
    );

    const captadorView = render(<CaptadorPage />);
    expect(MockEventSource.instances).toHaveLength(1);
    act(() => {
      MockEventSource.instances[0].onerror?.(new Event("error"));
    });
    captadorView.unmount();

    act(() => {
      vi.advanceTimersByTime(6000);
    });
    expect(MockEventSource.instances).toHaveLength(1);

    MockEventSource.instances = [];
    const prospView = render(<ProspeccaoSitesPage />);
    expect(MockEventSource.instances).toHaveLength(1);
    act(() => {
      MockEventSource.instances[0].onerror?.(new Event("error"));
    });
    prospView.unmount();

    act(() => {
      vi.advanceTimersByTime(6000);
    });
    expect(MockEventSource.instances).toHaveLength(1);
  });

  it("BUG-044 & BUG-037: ProspeccaoSitesPage valida res.ok em stop/pause/resume/markOptOut e renderiza SelectValue legível", async () => {
    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.startsWith("/api/prospeccao-sites/leads") && !init?.method) {
        return Response.json({
          ok: true,
          leads: [
            {
              id: 10,
              remoteJid: "5511999990000@s.whatsapp.net",
              nome_negocio: "Clínica Alpha",
              telefone: "11999990000",
              ramo_negocio: "Saúde",
              endereco: "Rua A",
              rating: "4.8",
              reviews: "25",
              website: null,
              maps_url: null,
              place_id: null,
              status: "novo",
              created_at: "2026-12-01T10:00:00Z",
            },
          ],
          total: 1,
          disparoJids: [],
        });
      }
      if (url === "/api/scraper" && init?.method === "POST") {
        const parsed = JSON.parse(String(init.body)) as { action?: string };
        if (parsed.action === "start") {
          return Response.json({ ok: true });
        }
        return Response.json({ ok: false, error: `Falha ao ${parsed.action}` }, { status: 500 });
      }
      if (url === "/api/prospeccao-sites/opt-out" && init?.method === "POST") {
        return Response.json({ ok: false, error: "Falha no opt-out" }, { status: 500 });
      }
      if (url.startsWith("/api/instances")) {
        return Response.json({ ok: true, instances: [{ instance_name: "inst-sp", status: "open" }] });
      }
      return Response.json({ ok: true, success: true, campaigns: [], automations: [], models: [] });
    });

    render(
      <>
        <ProspeccaoSitesPage />
        <ConfirmDialogHost />
      </>,
    );

    // Captura -> start, volta pra aba Captura e testa pause/stop com erro 500
    fireEvent.change(screen.getByPlaceholderText(/pizzaria/i), { target: { value: "clinica" } });
    fireEvent.change(screen.getByPlaceholderText(/São Paulo SP/i), { target: { value: "São Paulo, SP" } });
    fireEvent.click(screen.getByRole("button", { name: /Iniciar captura/i }));

    await waitFor(() => expect(screen.getByText("RODANDO")).toBeInTheDocument());
    fireEvent.click(screen.getByRole("button", { name: /Captura/i }));
    await waitFor(() => expect(screen.getByRole("button", { name: /Pausar/i })).toBeInTheDocument());
    fireEvent.click(screen.getByRole("button", { name: /Pausar/i }));
    await waitFor(() => expect(hoisted.toast.error).toHaveBeenCalledWith("Falha ao pause"));

    fireEvent.click(screen.getByRole("button", { name: /Parar/i }));
    await waitFor(() => expect(hoisted.toast.error).toHaveBeenCalledWith("Falha ao stop"));

    // Leads tab -> markOptOut falha 500 -> toast.error
    fireEvent.click(screen.getByRole("button", { name: /^Leads$/i }));
    const optOutBtn = await screen.findByRole("button", { name: "Marcar descadastro de Clínica Alpha" });
    fireEvent.click(optOutBtn);
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Confirmar" }));
    await waitFor(() => expect(hoisted.toast.error).toHaveBeenCalledWith("Falha no opt-out"));

    // BUG-037: SelectValue explícito na aba Automação (não renderiza slug cru)
    fireEvent.click(screen.getByRole("button", { name: /^Automação$/i }));
    const autoTrigger = await screen.findByRole("combobox", { name: "Instância WhatsApp" });
    expect(autoTrigger).toHaveTextContent("Selecionar…");

    const prospSrc = readRepoFile("src/app/prospeccao-sites/page.tsx");
    expect(prospSrc).toContain("KIT_TTL_LABELS[kitTtlHours]");
    expect(prospSrc).toContain("formatInstanceLabel(autoInstance)");
  });

  it("BUG-044 & BUG-049: FollowUpPage remove termo técnico de env var e usa locale pt-BR", async () => {
    fetchMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url === "/api/system/health") {
        return Response.json({ checks: [{ id: "workers_db", status: "warn", summary: "desligado" }] });
      }
      if (url === "/api/followup") return Response.json({ success: true, campaigns: [] });
      if (url.startsWith("/api/instances")) return Response.json({ instances: [] });
      if (url === "/api/whatsapp?instances=true") return Response.json({ success: true, instances: [] });
      if (url === "/api/kanban-columns") return Response.json({ columns: [] });
      if (url === "/api/ai-models") return Response.json({ success: true, models: [] });
      if (url.startsWith("/api/leads/lookup")) return Response.json({ leads: [] });
      return Response.json({ success: true });
    });

    render(<FollowUpPage />);
    const notice = await screen.findByRole("note");
    expect(notice.textContent).not.toContain("AGENT_FOLLOWUP_WORKER_ENABLED");
    await waitFor(() =>
      expect(notice.textContent).toContain("follow-up automático do agente desativado no servidor"),
    );

    const followUpSrc = readRepoFile("src/app/follow-up/page.tsx");
    expect(followUpSrc).not.toMatch(/\.toLocaleTimeString\(\s*\)/);

    const prospSrc = readRepoFile("src/app/prospeccao-sites/page.tsx");
    expect(prospSrc).not.toMatch(/\.toLocaleTimeString\(\s*\)/);
    const prospJsxPart = prospSrc.split("return (")[1] ?? "";
    expect(prospJsxPart).not.toContain("new Date().getFullYear()");
  });

  it("BUG-050 & BUG-060: DisparoPage sem console.log e com isLateNight calculado pós-montagem", async () => {
    const disparoSrc = readRepoFile("src/app/disparo/page.tsx");
    expect(disparoSrc).not.toContain("console.log(");

    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 11, 7, 2, 30, 0));
    fetchMock.mockImplementation(async () =>
      Response.json({ ok: true, success: true, campaigns: [], instances: [], leads: [], models: [] }),
    );

    render(<DisparoPage />);
    // No render inicial (antes do efeito pós-montagem) não há aviso para evitar mismatch SSR/cliente
    expect(screen.queryByText(/Atenção ao horário\./)).not.toBeInTheDocument();

    await act(async () => {
      vi.advanceTimersByTime(10);
    });
    expect(screen.getByText(/Atenção ao horário\./)).toBeInTheDocument();
  });
});
