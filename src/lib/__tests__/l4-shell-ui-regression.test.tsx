import React from "react";
import { readFileSync } from "node:fs";
import path from "node:path";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const hoisted = vi.hoisted(() => ({
  pathname: "/admin/backup",
  toast: {
    success: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
    warning: vi.fn(),
  },
  session: {
    authenticated: true,
    clientId: "tenant-l4-shell",
    name: "Admin Teste",
    email: "admin@teste.local",
    isAdmin: true,
    impersonating: false,
    features: { dashboard: true, sites: true, followup: true, leads: true, chat: true, agente: true },
  },
}));

vi.mock("sonner", () => ({
  Toaster: (props: Record<string, unknown>) => (
    <div data-testid="sonner-toaster" data-position={String(props.position ?? "")} />
  ),
  toast: hoisted.toast,
}));

vi.mock("next/font/google", () => ({
  Inter: () => ({ variable: "--font-inter" }),
}));

vi.mock("next/navigation", () => ({
  usePathname: () => hoisted.pathname,
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));

vi.mock("@/lib/use-session", () => ({
  useClientSession: () => ({
    session: hoisted.session,
    loading: false,
    clientId: hoisted.session.clientId,
  }),
}));

vi.mock("@/hooks/use-gateway-accounts", () => ({
  useGatewayAccounts: () => [],
  accountsForFamily: () => [],
  accountsLabelSnippet: () => "",
}));

vi.mock("@/hooks/use-ai-models", () => ({
  useAiModels: () => ({
    models: [{ id: "gemini-2.5-flash", name: "Gemini 2.5 Flash", provider: "gemini" }],
  }),
}));

vi.mock("@/components/dashboard-calendar-widget", () => ({
  DashboardCalendarWidget: () => <div data-testid="dashboard-calendar-widget" />,
}));

vi.mock("@/components/dashboard-reminders-widget", () => ({
  DashboardRemindersWidget: () => <div data-testid="dashboard-reminders-widget" />,
}));

import RootLayout from "@/app/layout";
import DashboardPage from "@/app/page";
import FollowUpControlPage from "@/app/follow-up-control/page";
import { Header } from "@/components/layout/header";
import { Sidebar } from "@/components/layout/sidebar";
import { ConfirmDialogHost, confirmAction, promptAction } from "@/components/ui/confirm-dialog";
import { Dialog, DialogContent, DialogFooter, DialogTitle } from "@/components/ui/dialog";
import { Sheet, SheetContent, SheetTitle } from "@/components/ui/sheet";
import { AddLeadDialog } from "@/components/add-lead-dialog";
import { CalendarStatusBar } from "@/components/calendar-status-bar";
import { SendFollowupDialog } from "@/components/send-followup-dialog";
import { AiCombosManager } from "@/components/ai-combos-manager";
import { NgrokQuickConnect } from "@/components/ngrok-quick-connect";

function readRepoFile(relPath: string): string {
  return readFileSync(path.resolve(process.cwd(), relPath), "utf8");
}

describe("Lote 4A — Shell, Diálogos Acessíveis, Mobile Safe Bottom, SelectValue e PT-BR", () => {
  beforeEach(() => {
    hoisted.pathname = "/admin/backup";
    hoisted.toast.success.mockReset();
    hoisted.toast.error.mockReset();
    hoisted.toast.info.mockReset();
    hoisted.toast.warning.mockReset();
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("BUG-039: ConfirmDialogHost resolve confirmAction e promptAction com suporte a PT-BR e ESC", async () => {
    render(<ConfirmDialogHost />);

    let confirmedPromise!: Promise<boolean>;
    act(() => {
      confirmedPromise = confirmAction({
        title: "Excluir item",
        description: "Deseja realmente continuar?",
        confirmLabel: "Confirmar",
        cancelLabel: "Cancelar",
        variant: "destructive",
      });
    });

    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("Excluir item")).toBeInTheDocument();
    expect(within(dialog).getByText("Deseja realmente continuar?")).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole("button", { name: "Confirmar" }));
    expect(await confirmedPromise).toBe(true);

    let cancelledPromise!: Promise<boolean>;
    act(() => {
      cancelledPromise = confirmAction("Confirmar cancelamento?");
    });
    const cancelDialog = await screen.findByRole("dialog");
    fireEvent.keyDown(cancelDialog, { key: "Escape" });
    expect(await cancelledPromise).toBe(false);

    let promptPromise!: Promise<string | null>;
    act(() => {
      promptPromise = promptAction({
        title: "Motivo da pausa",
        label: "Motivo",
        placeholder: "Descreva o motivo",
        required: true,
      });
    });

    const promptDialog = await screen.findByRole("dialog");
    fireEvent.click(within(promptDialog).getByRole("button", { name: "Confirmar" }));
    expect(await within(promptDialog).findByRole("alert")).toHaveTextContent("Preencha este campo");

    fireEvent.change(within(promptDialog).getByLabelText("Motivo"), {
      target: { value: "Cliente solicitou retorno" },
    });
    fireEvent.click(within(promptDialog).getByRole("button", { name: "Confirmar" }));
    expect(await promptPromise).toBe("Cliente solicitou retorno");
  });

  it("BUG-039: RootLayout monta ConfirmDialogHost e Toaster com padding mobile seguro", () => {
    const layoutSource = readRepoFile("src/app/layout.tsx");
    expect(layoutSource).toContain("<ConfirmDialogHost />");
    expect(layoutSource).toContain("<Toaster");
    expect(layoutSource).toContain("pb-[calc(4rem+env(safe-area-inset-bottom,0px))] lg:pb-0");
    expect(typeof RootLayout).toBe("function");
  });

  it("BUG-039: nenhum arquivo do escopo Wave 4A mantém alert/confirm/prompt nativos", () => {
    const scopedFiles = [
      "src/components/ui/confirm-dialog.tsx",
      "src/app/layout.tsx",
      "src/components/ui/dialog.tsx",
      "src/components/ui/sheet.tsx",
      "src/components/layout/header.tsx",
      "src/components/layout/sidebar.tsx",
      "src/components/layout/impersonation-banner.tsx",
      "src/app/page.tsx",
      "src/app/calendario/page.tsx",
      "src/app/calendario/_components/CalendarGrid.tsx",
      "src/app/admin/clientes/page.tsx",
      "src/app/follow-up-control/page.tsx",
      "src/app/configuracoes/page.tsx",
      "src/components/add-lead-dialog.tsx",
      "src/components/calendar-status-bar.tsx",
      "src/components/send-followup-dialog.tsx",
      "src/components/ngrok-quick-connect.tsx",
      "src/components/ai-combos-manager.tsx",
    ];
    for (const file of scopedFiles) {
      const content = readRepoFile(file);
      expect(content, `${file} ainda contém alert/confirm/prompt nativo`).not.toMatch(
        /\b(?:window\.)?(?:alert|confirm|prompt)\s*\(/
      );
    }
  });

  it("BUG-039: NgrokQuickConnect e AiCombosManager usam toast e confirmAction sem window.alert/confirm", async () => {
    const fetchMock = vi.fn().mockImplementation(async (url: string) => {
      if (url === "/api/config/ngrok") return { ok: true, json: async () => ({ url: "" }) };
      if (url === "/api/config/ngrok?detect=true") {
        return { ok: true, json: async () => ({ success: false, detected: false }) };
      }
      if (url === "/api/ai-combos") {
        return {
          ok: true,
          json: async () => ({
            success: true,
            combos: [{ id: "combo-1", name: "Combo Principal", description: "Teste", models: [] }],
          }),
        };
      }
      return { ok: true, json: async () => ({ success: true }) };
    });
    vi.stubGlobal("fetch", fetchMock);

    const { unmount } = render(
      <>
        <ConfirmDialogHost />
        <NgrokQuickConnect />
      </>
    );

    fireEvent.click(screen.getByTitle("Configurar URL pública (ngrok local ou produção VPS)"));
    fireEvent.click(await screen.findByRole("button", { name: "Auto-detectar" }));
    await waitFor(() => {
      expect(hoisted.toast.error).toHaveBeenCalledWith(
        expect.stringContaining("Não detectei nenhum túnel ngrok")
      );
    });
    unmount();

    render(
      <>
        <ConfirmDialogHost />
        <AiCombosManager />
      </>
    );

    await screen.findByText("Combo Principal");
    const deleteComboButton = screen.getByRole("button", { name: "Excluir combo Combo Principal" });
    fireEvent.click(deleteComboButton);
    const dialog = await screen.findByRole("dialog");
    expect(dialog).toHaveTextContent('Excluir o combo "Combo Principal"');
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancelar" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  });

  it("BUG-037: SelectValue exibe rótulos legíveis em AddLeadDialog, SendFollowupDialog, CalendarStatusBar e FollowUpControlPage", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation(async (url: string) => {
        if (url === "/api/instances") {
          return { ok: true, json: async () => ({ ok: true, instances: [{ instance_name: "inst-sp", status: "open" }] }) };
        }
        if (url === "/api/ai-models") {
          return { ok: true, json: async () => ({ success: true, models: [{ id: "gemini-2.5-flash", name: "Gemini 2.5 Flash", provider: "gemini" }] }) };
        }
        if (url === "/api/organizer") {
          return { ok: true, json: async () => ({ ok: true, model: "gemini-2.5-flash" }) };
        }
        if (url === "/api/agent/settings") {
          return { ok: true, json: async () => ({ agents: [{ id: 42, name: "Agente Comercial", client_id: "tenant-l4-shell" }] }) };
        }
        if (String(url).startsWith("/api/agent/settings?agent_id=42")) {
          return { ok: true, json: async () => ({ agent: { id: 42, name: "Agente Comercial", options: { follow_up: { enabled: true } } } }) };
        }
        if (String(url).startsWith("/api/followup/stats")) {
          return { ok: true, json: async () => ({ success: true, stats: { total: 0, pending: 0, completed: 0, conversionRate: "0%", nextScheduled: 0, cancelled: 0, failed: 0 } }) };
        }
        if (url === "/api/system/health") {
          return { ok: true, json: async () => ({ checks: [] }) };
        }
        return { ok: true, json: async () => ({ ok: true }) };
      })
    );

    const addLeadView = render(<AddLeadDialog open onOpenChange={vi.fn()} defaultStatus="primeiro_contato" />);
    expect(await screen.findByText("Primeiro contato")).toBeInTheDocument();
    expect(screen.queryByText("primeiro_contato")).not.toBeInTheDocument();
    addLeadView.unmount();

    const sendFollowupView = render(
      <SendFollowupDialog
        open
        onOpenChange={vi.fn()}
        isAdmin
        appointment={{
          id: "apt-1",
          remote_jid: "5511999998888@s.whatsapp.net",
          instance_name: "inst-sp",
          title: "Reunião",
          service_name: "Consultoria",
          start_at: "2026-12-10T14:00:00.000Z",
        }}
      />
    );
    expect(await screen.findByText("Default do organizer (não trocar)")).toBeInTheDocument();
    expect(screen.queryByText("_default")).not.toBeInTheDocument();
    sendFollowupView.unmount();

    hoisted.pathname = "/follow-up-control";
    render(
      <>
        <CalendarStatusBar agents={[]} isAdmin />
        <FollowUpControlPage />
      </>
    );

    await waitFor(() => {
      const modelCombo = screen.getByRole("combobox", { name: "Modelo IA da agenda" });
      expect(modelCombo).toHaveTextContent(/Gemini 2\.5 Flash/);
    });
    expect(await screen.findByRole("heading", { name: "Follow-up do Agente" })).toBeInTheDocument();

    await waitFor(() => {
      const comboboxes = screen.getAllByRole("combobox");
      expect(comboboxes.some((el) => el.textContent?.includes("Agente Comercial"))).toBe(true);
      expect(comboboxes.some((el) => el.textContent?.trim() === "42")).toBe(false);
    });
  });

  it("BUG-038: globals.css define .mobile-safe-bottom e configuracoes/follow-up-control usam h-full", () => {
    const css = readRepoFile("src/app/globals.css");
    expect(css).toContain(".mobile-safe-bottom");
    expect(css).toMatch(/max-width:\s*1023px/);

    const configSrc = readRepoFile("src/app/configuracoes/page.tsx");
    expect(configSrc).toContain("mobile-safe-bottom");
    expect(configSrc).toContain("h-full max-h-full");
    expect(configSrc).not.toContain("h-[100dvh]");

    const followUpSrc = readRepoFile("src/app/follow-up-control/page.tsx");
    expect(followUpSrc).toContain("<Header />");
    expect(followUpSrc).toContain("h-full");
    expect(followUpSrc).not.toContain("min-h-screen");
  });

  it("BUG-040: Header resolve /admin/backup e /sites/* e Sidebar marca link ativo em subrotas", () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: true, json: async () => ({ url: "" }) }));

    hoisted.pathname = "/admin/backup";
    const { rerender } = render(<Header />);
    expect(screen.getByRole("heading", { name: "Backup & Restauração" })).toBeInTheDocument();

    hoisted.pathname = "/sites/projeto-123";
    rerender(<Header />);
    expect(screen.getByRole("heading", { name: "Editor de Site IA" })).toBeInTheDocument();

    hoisted.pathname = "/sites/settings";
    rerender(<Header />);
    expect(screen.getByRole("heading", { name: "Configurações · Sites IA" })).toBeInTheDocument();

    hoisted.pathname = "/sites/skills";
    rerender(<Header />);
    expect(screen.getByRole("heading", { name: "Diretrizes de IA · Sites" })).toBeInTheDocument();

    cleanup();
    hoisted.pathname = "/sites/projeto-123";
    render(<Sidebar />);
    const sitesLinks = screen.getAllByRole("link", { name: "Sites IA" });
    expect(sitesLinks[0]).toHaveAttribute("aria-current", "page");
  });

  it("BUG-048: Dialog, Sheet e configuracoes usam textos acessíveis em PT-BR sem Close/never", () => {
    render(
      <>
        <Dialog open onOpenChange={vi.fn()}>
          <DialogContent>
            <DialogTitle>Modal teste</DialogTitle>
            <DialogFooter showCloseButton />
          </DialogContent>
        </Dialog>
        <Sheet open onOpenChange={vi.fn()}>
          <SheetContent>
            <SheetTitle>Painel teste</SheetTitle>
          </SheetContent>
        </Sheet>
      </>
    );

    expect(screen.queryByText("Close")).not.toBeInTheDocument();
    expect(screen.getAllByText("Fechar").length).toBeGreaterThanOrEqual(3);

    const configSrc = readRepoFile("src/app/configuracoes/page.tsx");
    expect(configSrc).not.toContain('"never"');
    expect(configSrc).toContain('"nunca"');
  });

  it("BUG-050: Dashboard desacopla /api/auth/session do polling de 30s, formata BlockedFeatureBanner e CalendarGrid remove any", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    window.history.replaceState({}, "", "/?blocked=chave_nova");

    const fetchMock = vi.fn().mockImplementation(async (url: string) => {
      if (url === "/api/auth/session") {
        return {
          ok: true,
          json: async () => ({
            authenticated: true,
            name: "Admin Teste",
            isAdmin: true,
            impersonating: false,
            clientId: "tenant-l4-shell",
            features: { dashboard: true },
          }),
        };
      }
      if (url === "/api/dashboard/summary") {
        return {
          ok: true,
          json: async () => ({
            success: true,
            metrics: {
              totalLeads: 1,
              leadsHoje: 1,
              conversasHoje: 0,
              agendamentosHoje: 0,
              instanciasOnline: 1,
              disparosAtivos: 0,
              followUpCampanhas: 0,
              iaInteracoesHoje: 0,
            },
            recentLeads: [],
          }),
        };
      }
      return { ok: true, json: async () => ({ ok: false }) };
    });
    vi.stubGlobal("fetch", fetchMock);

    render(<DashboardPage />);

    await waitFor(() => {
      expect(screen.getByText("Módulo indisponível")).toBeInTheDocument();
    });
    expect(screen.getByText("Este módulo não está liberado para esta conta.")).toBeInTheDocument();
    expect(screen.queryByText(/chave_nova/)).not.toBeInTheDocument();

    const sessionCallsInitial = fetchMock.mock.calls.filter(([u]) => u === "/api/auth/session").length;
    const summaryCallsInitial = fetchMock.mock.calls.filter(([u]) => u === "/api/dashboard/summary").length;
    expect(sessionCallsInitial).toBe(1);
    expect(summaryCallsInitial).toBe(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(30500);
    });

    const sessionCallsAfter = fetchMock.mock.calls.filter(([u]) => u === "/api/auth/session").length;
    const summaryCallsAfter = fetchMock.mock.calls.filter(([u]) => u === "/api/dashboard/summary").length;
    expect(sessionCallsAfter).toBe(1);
    expect(summaryCallsAfter).toBeGreaterThanOrEqual(2);

    const gridSrc = readRepoFile("src/app/calendario/_components/CalendarGrid.tsx");
    expect(gridSrc).not.toMatch(/\bany\b/);
  });
});
