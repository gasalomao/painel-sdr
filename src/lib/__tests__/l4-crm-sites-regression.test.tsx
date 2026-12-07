// @vitest-environment jsdom
import React from "react";
import { readFileSync } from "node:fs";
import path from "node:path";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Contact, Message } from "@/types";
import { createDefaultProposalTemplate } from "@/lib/proposals-shared";

const mocks = vi.hoisted(() => ({
  toast: {
    success: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
    warning: vi.fn(),
  },
  routerReplace: vi.fn(),
  routerPush: vi.fn(),
  clientId: "tenant-l4-crm" as string | null,
}));

vi.mock("sonner", () => ({
  toast: mocks.toast,
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ replace: mocks.routerReplace, push: mocks.routerPush }),
  useSearchParams: () => new URLSearchParams(),
  usePathname: () => "/leads",
}));

vi.mock("next/link", () => ({
  default: ({
    href,
    children,
    ...rest
  }: {
    href: string;
    children: React.ReactNode;
  } & React.AnchorHTMLAttributes<HTMLAnchorElement>) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));

vi.mock("@/lib/use-session", () => ({
  useClientSession: () => ({
    clientId: mocks.clientId,
    loading: false,
    session: {
      authenticated: true,
      isAdmin: true,
      impersonating: false,
      clientId: mocks.clientId,
      features: { proposals: true, prospeccao_sites: true },
    },
  }),
}));

vi.mock("@/components/layout/header", () => ({
  Header: () => <header data-testid="header" />,
}));

vi.mock("@/components/ui/scroll-area", () => ({
  ScrollArea: React.forwardRef<
    HTMLDivElement,
    { children: React.ReactNode; className?: string }
  >(function MockScrollArea({ children, className }, ref) {
    return (
      <div ref={ref} data-testid="scroll-area" className={className}>
        {children}
      </div>
    );
  }),
}));

vi.mock("@/components/sites/create-site-dialog", () => ({
  CreateSiteDialog: () => null,
}));

vi.mock("@/components/sites/download-zip-button", () => ({
  DownloadZipButton: () => <button type="button">Baixar ZIP</button>,
}));

import { ConfirmDialogHost } from "@/components/ui/confirm-dialog";
import KanbanBoard from "@/app/leads/_components/KanbanBoard";
import OrganizadorPage from "@/app/organizador/page";
import { LeadDrawer } from "@/components/leads/lead-drawer";
import { ProposalGeneratorDrawer } from "@/components/proposals/proposal-generator-drawer";
import { ContactSidebar } from "@/components/inbox/contact-sidebar";
import { AiThreadBanner } from "@/components/inbox/ai-thread-banner";
import { MessageBubble } from "@/components/inbox/message-bubble";
import { RealtimeFilesViewer } from "@/components/sites/realtime-files-viewer";
import { MentorPreviewQueuePanel } from "@/components/mentor-preview-queue-panel";
import SitesPage from "@/app/sites/page";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function formatLocalDateTime(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.clientId = "tenant-l4-crm";
  Element.prototype.scrollTo = vi.fn();
  if (!globalThis.IntersectionObserver) {
    globalThis.IntersectionObserver = class IntersectionObserverMock {
      observe() {}
      unobserve() {}
      disconnect() {}
      takeRecords() {
        return [];
      }
      root = null;
      rootMargin = "";
      thresholds = [];
    } as unknown as typeof IntersectionObserver;
  }
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("BUG-039 & BUG-050: Zero alert/confirm/prompt e zero console.log", () => {
  it("remove todos os alert/confirm/prompt dos arquivos do escopo 4B e console.log de leads/page.tsx", () => {
    const dialogFiles = [
      "src/app/leads/_components/KanbanBoard.tsx",
      "src/app/organizador/page.tsx",
      "src/app/chat/page.tsx",
      "src/components/inbox/ai-thread-banner.tsx",
      "src/components/inbox/message-bubble.tsx",
      "src/components/inbox/message-thread.tsx",
      "src/app/sites/[projectId]/page.tsx",
      "src/components/sites/sites-settings.tsx",
      "src/components/sites/site-project-panel.tsx",
      "src/components/sites/site-files-panel.tsx",
    ];

    for (const relPath of dialogFiles) {
      const content = readFileSync(path.resolve(process.cwd(), relPath), "utf8");
      const matches = content.match(/\b(?:window\.)?(?:alert|confirm|prompt)\s*\(/g) ?? [];
      expect(matches, `Encontrado dialog nativo em ${relPath}`).toEqual([]);
    }

    const leadsPage = readFileSync(path.resolve(process.cwd(), "src/app/leads/page.tsx"), "utf8");
    expect(leadsPage).not.toMatch(/console\.log\s*\(/);
  });

  it("MessageBubble confirma deleção via ConfirmDialogHost antes de chamar onDelete", async () => {
    const onDelete = vi.fn();
    const message: Message = {
      id: "msg-1",
      conversation_id: "5511999990001@s.whatsapp.net",
      sender_type: "agent",
      content_type: "text",
      content_text: "Olá",
      status: "sent",
      created_at: "2026-12-01T12:00:00Z",
    };

    render(
      <>
        <ConfirmDialogHost />
        <MessageBubble message={message} onDelete={onDelete} />
      </>,
    );

    fireEvent.click(screen.getByRole("button", { name: "Deletar mensagem" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("Deletar esta mensagem do painel?")).toBeTruthy();

    fireEvent.click(within(dialog).getByRole("button", { name: "Deletar" }));
    await waitFor(() => {
      expect(onDelete).toHaveBeenCalledWith("msg-1");
    });
  });

  it("AiThreadBanner abre promptAction para tempo customizado e envia snooze ao confirmar", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      jsonResponse({ success: true, bot_status: "human_takeover" }),
    );
    vi.stubGlobal("fetch", fetchMock);

    render(
      <>
        <ConfirmDialogHost />
        <AiThreadBanner
          conversationId="5511999990002@s.whatsapp.net"
          botStatus="bot_active"
          resumeAt={null}
          instanceName="inst-1"
        />
      </>,
    );

    fireEvent.pointerDown(screen.getByRole("button", { name: /Silenciar Robô/i }));
    fireEvent.click(screen.getByRole("button", { name: /Silenciar Robô/i }));
    const customItem = await screen.findByText(/Definir tempo em minutos/i);
    fireEvent.click(customItem);

    const dialog = await screen.findByRole("dialog");
    const input = within(dialog).getByRole("textbox");
    fireEvent.change(input, { target: { value: "45" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Silenciar" }));

    await waitFor(() => {
      const controlCall = fetchMock.mock.calls.find(([url]) =>
        String(url).includes("/api/agent/control"),
      );
      expect(controlCall).toBeTruthy();
      const body = JSON.parse(String((controlCall?.[1] as RequestInit).body));
      expect(body).toMatchObject({
        action: "snooze",
        remoteJid: "5511999990002@s.whatsapp.net",
        durationMinutes: 45,
      });
    });
  });
});

describe("BUG-042: Sanitização de acentos no KanbanBoard", () => {
  it("normaliza 'Orçamento' para status_key 'orcamento' via promptAction", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      jsonResponse({
        ok: true,
        column: {
          id: "col-orc",
          status_key: "orcamento",
          label: "Orçamento",
          color: "#3b82f6",
          is_terminal: false,
        },
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    render(
      <>
        <ConfirmDialogHost />
        <KanbanBoard
          leads={[]}
          columns={[
            { id: "novo", uuid: "col-1", label: "Novo", color: "#3b82f6" },
          ]}
          onLeadClick={vi.fn()}
          formatPhone={(j) => j}
        />
      </>,
    );

    fireEvent.click(screen.getByRole("button", { name: /Nova Coluna/i }));
    const dialog = await screen.findByRole("dialog");
    const input = within(dialog).getByRole("textbox");
    fireEvent.change(input, { target: { value: "Orçamento" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Criar coluna" }));

    await waitFor(() => {
      const postCall = fetchMock.mock.calls.find(
        ([url, init]) =>
          String(url) === "/api/kanban-columns" &&
          (init as RequestInit | undefined)?.method === "POST",
      );
      expect(postCall).toBeTruthy();
      const body = JSON.parse(String((postCall?.[1] as RequestInit).body));
      expect(body.status_key).toBe("orcamento");
      expect(body.label).toBe("Orçamento");
    });
  });
});

describe("BUG-041: encodeURIComponent em URLs /chat e dependência instances", () => {
  it("LeadDrawer codifica remoteJid com encodeURIComponent no link do chat", async () => {
    const openSpy = vi.fn();
    vi.stubGlobal("open", openSpy);
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(jsonResponse({ ok: true, capabilities: {} })),
    );

    render(
      <LeadDrawer
        open
        onOpenChange={vi.fn()}
        lead={{
          id: 42,
          nome_negocio: "Clínica & Saúde",
          telefone: "5511988887777",
          remoteJid: "ig-pending:clinica+vip@ig",
          status: "novo",
        }}
      />,
    );

    const openChatBtn = await screen.findByRole("button", { name: /Abrir no WhatsApp/i });
    fireEvent.click(openChatBtn);
    expect(openSpy).toHaveBeenCalledWith(
      expect.stringContaining(`c=${encodeURIComponent("ig-pending:clinica+vip@ig")}`),
      "_blank",
    );
  });

  it("chat/page.tsx usa encodeURIComponent(conv.id) e inclui instances no callback de proposta", () => {
    const chatPageSrc = readFileSync(path.resolve(process.cwd(), "src/app/chat/page.tsx"), "utf8");
    expect(chatPageSrc).toContain("router.replace(`/chat?c=${encodeURIComponent(conv.id)}`");
    expect(chatPageSrc).toMatch(/\[clientId,\s*activeInstance,\s*instances,\s*handleNewMessage\]/);
  });
});

describe("BUG-043: Organizador — catches com toast.error, input controlado, busy lock e Link /agente", () => {
  function setupOrganizerFetch(overrides?: {
    moveFail?: boolean;
    deleteHistFail?: boolean;
    addColFail?: boolean;
  }) {
    return vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method || "GET";
      if (url === "/api/organizer" && method === "GET") {
        return jsonResponse({
          ok: true,
          enabled: true,
          prompt: "",
          defaultPrompt: "Manual",
          effectivePrompt: "Manual",
          globalEnabled: true,
          lastRun: null,
          executionHour: 20,
          model: "gemini-2.5-flash",
          provider: "Gemini",
          isAdmin: true,
          agents: [],
        });
      }
      if (url === "/api/kanban-columns" && method === "GET") {
        return jsonResponse({
          ok: true,
          columns: [
            {
              id: "c1",
              status_key: "novo",
              label: "Novo",
              color: "#3b82f6",
              order_index: 0,
              is_system: false,
              is_terminal: false,
            },
            {
              id: "c2",
              status_key: "fechado",
              label: "Fechado",
              color: "#22c55e",
              order_index: 1,
              is_system: false,
              is_terminal: true,
            },
          ],
        });
      }
      if (url.startsWith("/api/organizer/history") && method === "GET") {
        return jsonResponse({
          ok: true,
          history: [
            {
              id: 77,
              remote_jid: "5511999990001@s.whatsapp.net",
              nome_negocio: "Lead Teste",
              status_antigo: "novo",
              status_novo: "fechado",
              razao: "Confirmou",
              resumo: "Resumo",
              batch_id: null,
              created_at: "2026-12-01T10:00:00Z",
            },
          ],
          runs: [],
        });
      }
      if (url === "/api/organizer/effective-prompt") {
        return jsonResponse({
          ok: true,
          fullPrompt: "Prompt completo",
          customPrompt: null,
          defaultBasePrompt: "Base",
          kanbanAppendix: "",
          dateContext: "Hoje",
        });
      }
      if (url === "/api/auth/session") {
        return jsonResponse({ defaultAiModel: "gemini-2.5-flash" });
      }
      if (url === "/api/ai-models") {
        return jsonResponse({ success: true, models: [] });
      }
      if (url === "/api/kanban-columns" && method === "PATCH") {
        if (overrides?.moveFail) return jsonResponse({ ok: false, error: "Erro ao reordenar" }, 500);
        return jsonResponse({ ok: true });
      }
      if (url === "/api/kanban-columns/c1" && method === "PATCH") {
        return jsonResponse({ ok: true });
      }
      if (url.startsWith("/api/organizer/history") && method === "DELETE") {
        if (overrides?.deleteHistFail) {
          return jsonResponse({ ok: false, error: "Erro ao deletar log" }, 500);
        }
        return jsonResponse({ ok: true });
      }
      if (url === "/api/kanban-columns" && method === "POST") {
        if (overrides?.addColFail) {
          return jsonResponse({ ok: false, error: "Falha ao criar" }, 400);
        }
        return jsonResponse({ ok: true });
      }
      return jsonResponse({ ok: true });
    });
  }

  it("renderiza Link /agente, input controlado de coluna e toast.error em falha de moveColumn/deleteHistory", async () => {
    const fetchMock = setupOrganizerFetch({ moveFail: true, deleteHistFail: true });
    vi.stubGlobal("fetch", fetchMock);

    render(
      <>
        <ConfirmDialogHost />
        <OrganizadorPage />
      </>,
    );

    const suggestTab = await screen.findByRole("button", { name: "Sugestões IA" });
    fireEvent.click(suggestTab);

    const agentLink = await screen.findByRole("link", { name: "/agente" });
    expect(agentLink.getAttribute("href")).toBe("/agente");

    fireEvent.click(screen.getByRole("button", { name: "Kanban" }));
    const colInput = screen.getByLabelText("Nome da coluna Novo") as HTMLInputElement;
    fireEvent.change(colInput, { target: { value: "Em Contato" } });
    expect(colInput.value).toBe("Em Contato");
    fireEvent.blur(colInput);

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/kanban-columns/c1",
        expect.objectContaining({
          method: "PATCH",
          body: JSON.stringify({ label: "Em Contato" }),
        }),
      );
    });

    // Falha em moveColumn dispara toast.error e faz rollback
    fireEvent.click(screen.getByRole("button", { name: "Mover coluna Em Contato para baixo" }));
    await waitFor(() => {
      expect(mocks.toast.error).toHaveBeenCalledWith("Erro ao reordenar");
    });

    // deleteHistoryItem confirma via dialog e dispara toast.error quando backend falha
    fireEvent.click(screen.getByRole("button", { name: "Histórico" }));
    const historyRow = screen.getByText("Lead Teste").closest("button");
    expect(historyRow).toBeTruthy();
    fireEvent.click(historyRow!);
    fireEvent.click(await screen.findByRole("button", { name: "Apagar" }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Apagar" }));

    await waitFor(() => {
      expect(mocks.toast.error).toHaveBeenCalledWith("Erro: Erro ao deletar log");
    });
  });
});

describe("BUG-045: ProposalGeneratorDrawer persiste e marca sent mesmo com existingToken", () => {
  it("chama PATCH /api/proposals com token e status 'sent' antes de onSendToWhatsApp", async () => {
    const template = createDefaultProposalTemplate();
    const callOrder: string[] = [];
    const onSendToWhatsApp = vi.fn(async () => {
      callOrder.push("whatsapp");
    });
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/proposals/template") {
        return jsonResponse({ ok: true, template });
      }
      if (url.startsWith("/api/proposals?")) {
        return jsonResponse({
          ok: true,
          latestProposal: {
            token: "tok-existing",
            leadId: 10,
            remoteJid: "5511999990001@s.whatsapp.net",
            clientInfo: {
              leadId: 10,
              remoteJid: "5511999990001@s.whatsapp.net",
              contactName: "Ana",
              companyName: "Empresa X",
              document: "",
              phone: "5511999990001",
              email: "",
              address: "",
              niche: "",
            },
            template,
            selectedPlan: "essential",
            paymentMode: "pix",
            applyReferralDiscount: false,
            referredByName: null,
          },
        });
      }
      if (url === "/api/proposals" && init?.method === "PATCH") {
        callOrder.push("patch");
        return jsonResponse({
          ok: true,
          proposal: {
            token: "tok-existing",
            status: "sent",
          },
          publicUrl: "/proposta/tok-existing",
          fullUrl: "https://app.test/proposta/tok-existing",
        });
      }
      return jsonResponse({ ok: true });
    });
    vi.stubGlobal("fetch", fetchMock);

    render(
      <ProposalGeneratorDrawer
        open
        onOpenChange={vi.fn()}
        lead={{
          leadId: 10,
          remoteJid: "5511999990001@s.whatsapp.net",
          companyName: "Empresa X",
          phone: "5511999990001",
        }}
        onSendToWhatsApp={onSendToWhatsApp}
      />,
    );

    const sendBtn = await screen.findByRole("button", { name: /Enviar no WhatsApp/i });
    await waitFor(() => {
      expect((sendBtn as HTMLButtonElement).disabled).toBe(false);
    });
    fireEvent.click(sendBtn);

    await waitFor(() => {
      expect(onSendToWhatsApp).toHaveBeenCalledTimes(1);
    });

    const patchCall = fetchMock.mock.calls.find(
      ([url, init]) => url === "/api/proposals" && (init as RequestInit)?.method === "PATCH",
    );
    expect(patchCall).toBeTruthy();
    const patchBody = JSON.parse(String((patchCall?.[1] as RequestInit).body));
    expect(patchBody.token).toBe("tok-existing");
    expect(patchBody.status).toBe("sent");
    expect(callOrder).toEqual(["patch", "whatsapp"]);
  });
});

describe("BUG-046: ContactSidebar min local e clipboard com try/catch", () => {
  it("usa horário local no atributo min e exibe toast.error se clipboard falhar", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(jsonResponse({ ok: true, lead: null, appointments: [], tags: [] })),
    );
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: vi.fn().mockRejectedValue(new Error("Permissão negada")),
      },
    });

    const contact: Contact = {
      id: "11111111-1111-4111-8111-111111111111",
      user_id: "tenant-l4-crm",
      account_id: "tenant-l4-crm",
      remote_jid: "5511999991111@s.whatsapp.net",
      phone: "5511999991111",
      name: "Contato Teste",
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:00:00Z",
      tags: [],
    };

    render(<ContactSidebar contact={contact} clientId="tenant-l4-crm" />);

    const scheduleBtn = await screen.findByRole("button", { name: /Agendar Reunião/i });
    fireEvent.click(scheduleBtn);
    const dateInput = await screen.findByLabelText("Data e Horário");
    const minVal = dateInput.getAttribute("min");
    const expectedLocalPrefix = formatLocalDateTime(new Date()).slice(0, 13);
    expect(minVal).toBeTruthy();
    expect(minVal?.startsWith(expectedLocalPrefix)).toBe(true);

    const copyBtn = screen.getByTitle("Clique para copiar telefone");
    fireEvent.click(copyBtn);

    await waitFor(() => {
      expect(mocks.toast.error).toHaveBeenCalledWith("Não foi possível copiar o telefone.");
    });
  });
});

describe("BUG-047 & BUG-064: Sites & MentorPreviewQueuePanel", () => {
  it("RealtimeFilesViewer usa layout empilhado responsivo no mobile", () => {
    const { container } = render(
      <RealtimeFilesViewer
        files={{ "src/App.tsx": "export default function App() { return null; }" }}
        projectName="Site Teste"
      />,
    );

    const layoutWrapper = container.querySelector(".flex-col.md\\:flex-row");
    expect(layoutWrapper).toBeTruthy();
    const scrollArea = screen.getByTestId("scroll-area");
    expect(scrollArea.className).toContain("w-full");
    expect(scrollArea.className).toContain("md:w-48");
  });

  it("MentorPreviewQueuePanel usa cancelingId e toast.error quando cancelamento falha", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.startsWith("/api/prospeccao-sites/mentor-metrics")) {
        return jsonResponse({ ok: false });
      }
      if (url === "/api/prospeccao-sites/preview-queue" && !init?.method) {
        return jsonResponse({
          ok: true,
          deliveries: [
            {
              id: "del-1",
              remote_jid: "5511999992222@s.whatsapp.net",
              instance_name: "inst-1",
              company_name: "Clinica Sul",
              preview_url: "https://previa.test/1",
              delivery_slot: "plus_3h",
              scheduled_for: "2026-12-07T15:00:00Z",
              status: "pending",
            },
          ],
        });
      }
      if (url === "/api/prospeccao-sites/preview-queue" && init?.method === "POST") {
        return jsonResponse({ ok: false, error: "Erro ao cancelar na fila" }, 500);
      }
      return jsonResponse({ ok: true });
    });
    vi.stubGlobal("fetch", fetchMock);

    render(<MentorPreviewQueuePanel instances={["inst-1"]} />);

    const cancelBtn = await screen.findByRole("button", { name: "Cancelar entrega" });
    fireEvent.click(cancelBtn);

    await waitFor(() => {
      expect(mocks.toast.error).toHaveBeenCalledWith("Erro ao cancelar na fila");
    });
  });

  it("SitesPage renderiza 'Sem cliente vinculado' quando client_context está ausente", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        jsonResponse({
          projects: [
            {
              id: "proj-1",
              client_id: "tenant-l4-crm",
              name: "Projeto Sem Contexto",
              slug: "projeto-sem-contexto",
              status: "draft",
              model_mode: "auto",
              model_id: null,
              published_url: null,
              last_published_at: null,
              updated_at: "2026-12-01T10:00:00Z",
              client_context: undefined,
            },
          ],
        }),
      ),
    );

    render(<SitesPage />);
    expect(await screen.findByText("Sem cliente vinculado")).toBeTruthy();
  });
});
