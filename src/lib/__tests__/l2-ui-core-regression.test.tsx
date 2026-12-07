import React from "react";
import { readFileSync } from "node:fs";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Contact, Conversation } from "@/types";

const state = vi.hoisted(() => ({
  toast: { success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn() },
  toasterProps: [] as Array<Record<string, unknown>>,
  onMessageEvent: null as ((event: {
    eventType: "INSERT" | "UPDATE" | "DELETE";
    new: Record<string, unknown>;
    old: Record<string, unknown>;
  }) => void) | null,
  replace: vi.fn(),
  clientId: "tenant-l2-core" as string | null,
}));

vi.mock("sonner", () => ({
  Toaster: (props: Record<string, unknown>) => {
    state.toasterProps.push(props);
    return <div data-testid="sonner-toaster" />;
  },
  toast: state.toast,
}));

vi.mock("next/font/google", () => ({
  Inter: () => ({ variable: "--font-inter" }),
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ replace: state.replace, push: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
  usePathname: () => "/sites",
}));

vi.mock("@/lib/use-session", () => ({
  useClientSession: () => ({
    clientId: state.clientId,
    loading: false,
    session: { authenticated: true, isAdmin: true, impersonating: false, clientId: state.clientId },
  }),
}));

vi.mock("@/hooks/use-realtime", () => ({
  useRealtime: (opts: {
    onMessageEvent?: (event: {
      eventType: "INSERT" | "UPDATE" | "DELETE";
      new: Record<string, unknown>;
      old: Record<string, unknown>;
    }) => void;
  }) => {
    state.onMessageEvent = opts.onMessageEvent ?? null;
    return { isConnected: true };
  },
}));

vi.mock("@/components/layout/header", () => ({
  Header: () => <header data-testid="header" />,
}));

vi.mock("@/components/layout/sidebar", () => ({
  Sidebar: () => <aside data-testid="sidebar" />,
}));

vi.mock("@/components/layout/impersonation-banner", () => ({
  ImpersonationBanner: () => null,
}));

vi.mock("@/components/ui/tooltip", () => ({
  TooltipProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

vi.mock("@/components/ui/scroll-area", () => ({
  ScrollArea: React.forwardRef<HTMLDivElement, { children: React.ReactNode }>(function MockScrollArea(
    { children },
    ref,
  ) {
    return (
      <div ref={ref} data-slot="scroll-area-viewport">
        {children}
      </div>
    );
  }),
}));

vi.mock("next/dynamic", () => ({
  default: () => {
    const Component = () => <div data-testid="kanban-dynamic" />;
    Component.displayName = "DynamicKanban";
    return Component;
  },
}));

vi.mock("@/components/leads/lead-drawer", () => ({
  LeadDrawer: ({ open, lead }: { open: boolean; lead: { nome_negocio: string } | null }) =>
    open && lead ? <div role="dialog" aria-label="Ficha do cliente">{lead.nome_negocio}</div> : null,
}));

vi.mock("@/components/add-lead-dialog", () => ({
  AddLeadDialog: () => null,
}));

import RootLayout from "@/app/layout";
import SitesLayout from "@/app/sites/layout";
import FollowUpControlPage from "@/app/follow-up-control/page";
import ChatPage from "@/app/chat/page";
import LeadsPage from "@/app/leads/page";
import { MessageComposer } from "@/components/inbox/message-composer";
import { MessageThread } from "@/components/inbox/message-thread";
import { ConversationList } from "@/components/inbox/conversation-list";
import { ContactSidebar } from "@/components/inbox/contact-sidebar";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

const sampleJid = "5511999991001@s.whatsapp.net";
const sampleContact: Contact = {
  id: "11111111-1111-4111-8111-111111111111",
  user_id: "tenant-l2-core",
  account_id: "tenant-l2-core",
  remote_jid: sampleJid,
  phone: "5511999991001",
  name: "Empresa Alpha",
  created_at: "2026-01-01T00:00:00Z",
  updated_at: "2026-01-01T00:00:00Z",
  tags: [],
};

const sampleConversation: Conversation = {
  id: sampleJid,
  instance_name: "own",
  user_id: "tenant-l2-core",
  contact_id: sampleContact.id,
  status: "open",
  unread_count: 0,
  created_at: "2026-01-01T00:00:00Z",
  updated_at: "2026-01-01T00:00:00Z",
  contact: sampleContact,
};

beforeEach(() => {
  vi.clearAllMocks();
  state.toasterProps = [];
  state.onMessageEvent = null;
  state.clientId = "tenant-l2-core";
  Element.prototype.scrollTo = vi.fn();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("BUG-015: Toaster global único em layout.tsx", () => {
  it("monta Toaster com richColors, position top-right e theme dark em layout.tsx e remove duplicados em sites e follow-up-control", async () => {
    const rootSrc = readFileSync("src/app/layout.tsx", "utf8");
    const sitesSrc = readFileSync("src/app/sites/layout.tsx", "utf8");
    const followUpSrc = readFileSync("src/app/follow-up-control/page.tsx", "utf8");

    expect(rootSrc).toContain("<Toaster");
    expect(sitesSrc).not.toContain("<Toaster");
    expect(followUpSrc).not.toContain("<Toaster");

    render(
      <RootLayout>
        <main>Conteúdo</main>
      </RootLayout>,
    );
    expect(state.toasterProps).toHaveLength(1);
    expect(state.toasterProps[0]).toMatchObject({
      richColors: true,
      position: "top-right",
      theme: "dark",
    });

    state.toasterProps = [];
    render(
      <SitesLayout>
        <div>Sites</div>
      </SitesLayout>,
    );
    expect(state.toasterProps).toHaveLength(0);

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === "/api/agent/settings") {
          return jsonResponse({ agents: [{ id: 1, name: "Agente 1", client_id: "tenant-l2-core" }] });
        }
        if (url.startsWith("/api/agent/settings?agent_id=")) {
          return jsonResponse({ agent: { id: 1, name: "Agente 1", options: { follow_up: {} } } });
        }
        if (url.startsWith("/api/followup/stats")) {
          return jsonResponse({ success: false });
        }
        return jsonResponse({ ok: true });
      }),
    );

    render(<FollowUpControlPage />);
    await screen.findByText("Controle de Follow-ups Automáticos");
    expect(state.toasterProps).toHaveLength(0);
  });
});

describe("BUG-017: Handler SSE UPDATE alinhado ao payload normalizado de use-realtime.ts", () => {
  it("atualiza status, content_text, content_type e media_url usando campos normalizados sem depender de campos legados", async () => {
    const date = "2026-10-20T12:00:00Z";
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.startsWith("/api/instances")) {
          return jsonResponse({
            ok: true,
            instances: [{ id: "i1", instance_name: "own", status: "open" }],
            agents: [{ id: 1, name: "Assistente" }],
          });
        }
        if (url.startsWith("/api/inbox/conversations")) {
          return jsonResponse({
            ok: true,
            sessions: [
              {
                id: "sess-1",
                client_id: "tenant-l2-core",
                contact_id: sampleContact.id,
                contact: {
                  id: sampleContact.id,
                  client_id: "tenant-l2-core",
                  remote_jid: sampleJid,
                  phone_number: "5511999991001",
                  push_name: "Empresa Alpha",
                  tags: [],
                  created_at: date,
                },
                instance_name: "own",
                bot_status: "bot_paused",
                unread_count: 0,
                last_message_at: date,
                created_at: date,
              },
            ],
            messages: [],
            columns: [],
            leads: [],
          });
        }
        if (url.startsWith("/api/inbox/messages")) {
          return jsonResponse({
            ok: true,
            rows: [
              {
                id: "m1",
                remote_jid: sampleJid,
                content: "Mensagem original",
                sender_type: "human",
                status_envio: "sent",
                created_at: date,
              },
            ],
          });
        }
        if (url.startsWith("/api/inbox/sessions")) {
          return jsonResponse({ ok: true, session: { agent_id: 1, instance_name: "own" } });
        }
        if (url.startsWith("/api/leads/lookup")) {
          return jsonResponse({ ok: true, lead: null });
        }
        if (url.startsWith("/api/contacts/")) {
          return jsonResponse({ ok: true, tags: [] });
        }
        if (url.startsWith("/api/appointments")) {
          return jsonResponse({ ok: true, appointments: [] });
        }
        return jsonResponse({ ok: true, avatars: {} });
      }),
    );

    const { container } = render(<ChatPage />);
    await screen.findByText("Empresa Alpha");
    fireEvent.click(screen.getByRole("button", { name: /Empresa Alpha/ }));
    await screen.findByText("Mensagem original");
    expect(state.onMessageEvent).not.toBeNull();

    // Dispara evento UPDATE no formato exato de MappedRealtimeMessage (sem content, media_type ou status_envio)
    act(() => {
      state.onMessageEvent?.({
        eventType: "UPDATE",
        new: {
          id: "m1",
          remote_jid: sampleJid,
          conversation_id: sampleJid,
          client_id: "tenant-l2-core",
          sender_type: "agent",
          content_type: "image",
          content_text: "Legenda atualizada via SSE",
          media_url: "https://cdn.example.com/foto.jpg",
          status: "read",
          created_at: date,
        },
        old: {},
      });
    });

    expect(await screen.findByText("Legenda atualizada via SSE")).toBeInTheDocument();
    expect(container.querySelector("svg.text-blue-400")).not.toBeNull();
    expect(container.querySelector('img[src="https://cdn.example.com/foto.jpg"]')).not.toBeNull();
  });
});

describe("BUG-018: Envio de mídia preserva rascunho em falha e limpa apenas após sucesso", () => {
  it("preserva anexo em MessageThread quando /api/send-message falha e limpa após sucesso confirmado", async () => {
    let shouldFail = true;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.startsWith("/api/inbox/messages")) {
          return jsonResponse({ ok: true, rows: [] });
        }
        if (url === "/api/send-message") {
          if (shouldFail) {
            return jsonResponse({ error: "Falha no gateway de mídia" }, 502);
          }
          return jsonResponse({ success: true, msgId: "media-ok-1" });
        }
        return jsonResponse({ ok: true });
      }),
    );

    const onNewMessage = vi.fn();
    const { container } = render(
      <MessageThread
        conversation={sampleConversation}
        contact={sampleContact}
        messages={[]}
        onMessagesLoaded={vi.fn()}
        onNewMessage={onNewMessage}
        onUpdateMessage={vi.fn()}
        onStatusChange={vi.fn()}
        clientId="tenant-l2-core"
        realtimeConnected
      />,
    );

    const picker = container.querySelector("#composer-picker-image") as HTMLInputElement;
    const imgFile = new File(["fake-image"], "catalogo.png", { type: "image/png" });
    fireEvent.change(picker, { target: { files: [imgFile] } });

    expect(await screen.findByText("catalogo.png")).toBeInTheDocument();
    expect(screen.getByText("Pronto para enviar")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Enviar Anexo" }));

    await waitFor(() => expect(state.toast.error).toHaveBeenCalledWith("Falha no gateway de mídia"));
    expect(onNewMessage).not.toHaveBeenCalled();
    // O arquivo permanece no preview para o operador tentar novamente sem perder o anexo
    expect(screen.getByText("catalogo.png")).toBeInTheDocument();

    shouldFail = false;
    fireEvent.click(screen.getByRole("button", { name: "Enviar Anexo" }));

    await waitFor(() => expect(onNewMessage).toHaveBeenCalledTimes(1));
    expect(state.toast.success).toHaveBeenCalledWith("Arquivo enviado!");
    await waitFor(() => expect(screen.queryByText("catalogo.png")).toBeNull());
  });

  it("preserva áudio/anexo em MessageComposer quando onSendMedia retorna false ou rejeita", async () => {
    const onSendMedia = vi
      .fn()
      .mockResolvedValueOnce(false)
      .mockRejectedValueOnce(new Error("Timeout na rede"))
      .mockResolvedValueOnce(true);

    const { container } = render(
      <MessageComposer
        conversationId={sampleJid}
        onSend={vi.fn()}
        onSendMedia={onSendMedia}
      />,
    );

    const picker = container.querySelector("#composer-picker-audio") as HTMLInputElement;
    const audioFile = new File(["fake-audio"], "nota-voz.mp3", { type: "audio/mpeg" });
    fireEvent.change(picker, { target: { files: [audioFile] } });

    expect((await screen.findAllByText("nota-voz.mp3")).length).toBeGreaterThanOrEqual(1);

    fireEvent.click(screen.getByRole("button", { name: "Enviar como Áudio Gravado" }));
    await waitFor(() => expect(onSendMedia).toHaveBeenCalledTimes(1));
    expect(screen.getAllByText("nota-voz.mp3").length).toBeGreaterThanOrEqual(1);

    fireEvent.click(screen.getByRole("button", { name: "Enviar como Áudio Gravado" }));
    await waitFor(() => expect(state.toast.error).toHaveBeenCalledWith("Timeout na rede"));
    expect(screen.getAllByText("nota-voz.mp3").length).toBeGreaterThanOrEqual(1);

    fireEvent.click(screen.getByRole("button", { name: "Enviar como Áudio Gravado" }));
    await waitFor(() => expect(screen.queryByText("nota-voz.mp3")).toBeNull());
  });
});

describe("BUG-019: Validação e rollback na exclusão de leads e conversas", () => {
  it("mantém o lead na lista e exibe toast.error quando DELETE /api/leads/delete falha (individual e em massa)", async () => {
    const leadItem = {
      id: 42,
      remoteJid: sampleJid,
      nome_negocio: "Padaria Central",
      telefone: "11999991001",
      ramo_negocio: "Alimentação",
      endereco: "Rua A, 10",
      rating: "4.9",
      reviews: "12",
      website: "",
      instagram: "",
      facebook: "",
      maps_url: "",
      status: "novo",
      next_follow_up: null,
      created_at: "2026-10-18T10:00:00.000Z",
      primeiro_contato_source: null,
      primeiro_contato_at: null,
    };

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.startsWith("/api/leads/delete") && init?.method === "DELETE") {
          return jsonResponse({ ok: false, error: "Falha ao excluir no banco" }, 200);
        }
        if (url.startsWith("/api/leads?") || url === "/api/leads") {
          return jsonResponse({ leads: [leadItem], totalCount: 1, sentJids: [] });
        }
        if (url.includes("/api/kanban-columns")) {
          return jsonResponse({ ok: true, columns: [] });
        }
        if (url.includes("/api/contacts/avatars")) {
          return jsonResponse({ success: true, avatars: {} });
        }
        return jsonResponse({});
      }),
    );

    render(<LeadsPage />);
    await waitFor(() => expect(screen.getAllByText("Padaria Central").length).toBeGreaterThan(0));

    // 1. Exclusão individual com ok: false
    fireEvent.click(screen.getByRole("button", { name: "Excluir Padaria Central" }));
    fireEvent.click(screen.getByRole("button", { name: "Apenas Lead" }));

    await waitFor(() => expect(state.toast.error).toHaveBeenCalledWith("Falha ao excluir no banco"));
    expect(screen.getAllByText("Padaria Central").length).toBeGreaterThan(0);

    // Fecha modal de confirmação individual
    fireEvent.click(screen.getByRole("button", { name: "Cancelar" }));

    // 2. Exclusão em massa com ok: false
    fireEvent.click(screen.getByRole("checkbox", { name: "Selecionar Padaria Central" }));
    fireEvent.click(screen.getByRole("button", { name: "Excluir selecionados" }));
    fireEvent.click(screen.getByRole("button", { name: "Apenas Leads" }));

    await waitFor(() => expect(state.toast.error).toHaveBeenCalledTimes(2));
    expect(screen.getAllByText("Padaria Central").length).toBeGreaterThan(0);
  });

  it("faz rollback do snapshot e exibe toast.error em ConversationList quando onDeleteConversation falha", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.startsWith("/api/inbox/conversations")) {
          return jsonResponse({ ok: true, sessions: [], messages: [], columns: [], leads: [] });
        }
        return jsonResponse({ ok: true });
      }),
    );

    const onConversationsLoaded = vi.fn();
    const onDeleteConversation = vi.fn().mockRejectedValueOnce(new Error("Erro 500 no servidor"));

    render(
      <ConversationList
        activeConversationId={null}
        onSelect={vi.fn()}
        conversations={[sampleConversation]}
        onConversationsLoaded={onConversationsLoaded}
        onDeleteConversation={onDeleteConversation}
        clientId="tenant-l2-core"
      />,
    );

    await waitFor(() => expect(onConversationsLoaded).toHaveBeenCalled());
    onConversationsLoaded.mockClear();

    fireEvent.click(screen.getByRole("button", { name: "Mais opções" }));
    fireEvent.click(await screen.findByText("Apagar conversa"));
    fireEvent.click(await screen.findByRole("button", { name: "Sim, apagar conversa" }));

    await waitFor(() =>
      expect(state.toast.error).toHaveBeenCalledWith("Falha ao apagar conversa: Erro 500 no servidor"),
    );
    expect(onConversationsLoaded).toHaveBeenNthCalledWith(1, []);
    expect(onConversationsLoaded).toHaveBeenNthCalledWith(2, [sampleConversation]);
  });
});

describe("BUG-024: ContactSidebar loading cleanup e estados de erro com retry em Inbox", () => {
  it("encerra crmLoading quando clientId ou remote_jid/phone faltam em ContactSidebar", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => jsonResponse({ ok: true, tags: [], appointments: [] })),
    );

    const contactWithoutIds: Contact = {
      ...sampleContact,
      id: "temp-id",
      phone: "",
      remote_jid: "",
    };

    const { rerender } = render(<ContactSidebar contact={contactWithoutIds} clientId="tenant-l2-core" />);
    await waitFor(() => expect(screen.queryByText("Consultando CRM...")).toBeNull());
    expect(screen.getByText(/Não foi possível identificar este contato no CRM/)).toBeInTheDocument();

    rerender(<ContactSidebar contact={sampleContact} clientId={null} />);
    await waitFor(() => expect(screen.queryByText("Consultando CRM...")).toBeNull());
  });

  it("exibe erro visível e botão Tentar novamente em ConversationList quando fetch falha e recupera no retry", async () => {
    let failLoad = true;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.startsWith("/api/inbox/conversations")) {
          if (failLoad) {
            return jsonResponse({ ok: false, error: "Serviço de conversas indisponível" }, 500);
          }
          return jsonResponse({
            ok: true,
            sessions: [
              {
                id: "sess-1",
                client_id: "tenant-l2-core",
                contact_id: sampleContact.id,
                contact: {
                  id: sampleContact.id,
                  client_id: "tenant-l2-core",
                  remote_jid: sampleJid,
                  phone_number: "5511999991001",
                  push_name: "Empresa Alpha",
                  tags: [],
                  created_at: "2026-01-01T00:00:00Z",
                },
                instance_name: "own",
                bot_status: "bot_paused",
                unread_count: 0,
                last_message_at: "2026-01-01T00:00:00Z",
                created_at: "2026-01-01T00:00:00Z",
              },
            ],
            messages: [],
            columns: [],
            leads: [],
          });
        }
        return jsonResponse({ ok: true });
      }),
    );

    const onConversationsLoaded = vi.fn();
    render(
      <ConversationList
        activeConversationId={null}
        onSelect={vi.fn()}
        conversations={[]}
        onConversationsLoaded={onConversationsLoaded}
        clientId="tenant-l2-core"
      />,
    );

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Serviço de conversas indisponível");
    const retryBtn = screen.getByRole("button", { name: "Tentar novamente" });

    failLoad = false;
    fireEvent.click(retryBtn);

    await waitFor(() => expect(onConversationsLoaded).toHaveBeenCalledTimes(1));
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("exibe erro visível e botão Tentar novamente em MessageThread quando fetch falha e recupera no retry", async () => {
    let failMessages = true;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.startsWith("/api/inbox/messages")) {
          if (failMessages) {
            return jsonResponse({ ok: false, error: "Banco temporariamente indisponível" }, 500);
          }
          return jsonResponse({
            ok: true,
            rows: [
              {
                id: "m1",
                remote_jid: sampleJid,
                content: "Histórico recuperado",
                sender_type: "customer",
                created_at: "2026-01-01T00:00:00Z",
              },
            ],
          });
        }
        return jsonResponse({ ok: true });
      }),
    );

    const onMessagesLoaded = vi.fn();
    render(
      <MessageThread
        conversation={sampleConversation}
        contact={sampleContact}
        messages={[]}
        onMessagesLoaded={onMessagesLoaded}
        onNewMessage={vi.fn()}
        onUpdateMessage={vi.fn()}
        onStatusChange={vi.fn()}
        clientId="tenant-l2-core"
        realtimeConnected
      />,
    );

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Banco temporariamente indisponível");
    const retryBtn = screen.getByRole("button", { name: "Tentar novamente" });

    failMessages = false;
    fireEvent.click(retryBtn);

    await waitFor(() =>
      expect(onMessagesLoaded).toHaveBeenCalledWith([
        expect.objectContaining({ id: "m1", content_text: "Histórico recuperado" }),
      ]),
    );
    expect(screen.queryByRole("alert")).toBeNull();
  });
});
