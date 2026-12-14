import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { PersonalModePanel, type PersonalExclusionItem } from "../personal-mode-panel";

const toastMocks = vi.hoisted(() => ({
  success: vi.fn(),
  error: vi.fn(),
}));

vi.mock("sonner", () => ({
  toast: {
    success: toastMocks.success,
    error: toastMocks.error,
  },
}));

describe("PersonalModePanel", () => {
  const fetchMock = vi.fn();
  let storedItems: PersonalExclusionItem[];

  beforeEach(() => {
    toastMocks.success.mockReset();
    toastMocks.error.mockReset();
    fetchMock.mockReset();

    storedItems = [
      {
        id: "excl-1",
        canonical_phone: "5511987654321",
        label: "Família",
        created_at: "2026-12-14T12:00:00Z",
      },
    ];

    fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method || "GET").toUpperCase();

      if (url.startsWith("/api/personal-exclusions") && method === "GET") {
        return new Response(JSON.stringify({ ok: true, items: storedItems }), { status: 200 });
      }

      if (url.startsWith("/api/personal-exclusions") && method === "POST") {
        const body = JSON.parse(String(init?.body || "{}")) as { phones?: string; label?: string };
        const addedItem: PersonalExclusionItem = {
          id: `excl-${storedItems.length + 1}`,
          canonical_phone: "5521998877665",
          label: body.label || null,
          created_at: "2026-12-14T12:05:00Z",
        };
        storedItems = [addedItem, ...storedItems];
        return new Response(JSON.stringify({ ok: true, added: 1, items: storedItems }), { status: 200 });
      }

      if (url.startsWith("/api/personal-exclusions") && method === "DELETE") {
        const idParam = new URL(url, "http://localhost").searchParams.get("id");
        storedItems = storedItems.filter((item) => item.id !== idParam);
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }

      if (url.startsWith("/api/instances") && method === "PATCH") {
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }

      return new Response(JSON.stringify({ ok: false, error: "Not found" }), { status: 404 });
    });

    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("alterna entre open e personal_leads_only via callback e teclado com radiogroup acessível", async () => {
    const onChangeInboundMode = vi.fn().mockResolvedValue(undefined);
    const { rerender } = render(
      <PersonalModePanel
        instanceName="cli_comercial"
        inboundMode="open"
        onChangeInboundMode={onChangeInboundMode}
      />,
    );

    const group = screen.getByRole("radiogroup", { name: /Modo de operação do chip/i });
    const openRadio = within(group).getByRole("radio", { name: /Atendimento aberto/i });
    const personalRadio = within(group).getByRole("radio", { name: /Modo número pessoal/i });

    expect(openRadio).toHaveAttribute("aria-checked", "true");
    expect(personalRadio).toHaveAttribute("aria-checked", "false");
    expect(screen.queryByText(/Proteção de número pessoal ativa/i)).not.toBeInTheDocument();

    fireEvent.click(personalRadio);
    await waitFor(() => expect(onChangeInboundMode).toHaveBeenCalledWith("personal_leads_only"));

    rerender(
      <PersonalModePanel
        instanceName="cli_comercial"
        inboundMode="personal_leads_only"
        onChangeInboundMode={onChangeInboundMode}
      />,
    );

    expect(personalRadio).toHaveAttribute("aria-checked", "true");
    expect(openRadio).toHaveAttribute("aria-checked", "false");
    expect(screen.getByText(/Proteção de número pessoal ativa neste chip/i)).toBeInTheDocument();
    expect(screen.getByText(/cadência moderada/i)).toBeInTheDocument();

    fireEvent.keyDown(personalRadio, { key: "ArrowLeft" });
    await waitFor(() => expect(onChangeInboundMode).toHaveBeenCalledWith("open"));
  });

  it("chama PATCH /api/instances quando onChangeInboundMode não é passado", async () => {
    render(<PersonalModePanel instanceName="cli_pessoal" inboundMode="open" />);

    const personalRadio = screen.getByRole("radio", { name: /Modo número pessoal/i });
    fireEvent.click(personalRadio);

    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/instances",
        expect.objectContaining({
          method: "PATCH",
          body: JSON.stringify({
            instance_name: "cli_pessoal",
            inbound_mode: "personal_leads_only",
          }),
        }),
      ),
    );
  });

  it("carrega, adiciona com rótulo e remove números da blacklist via /api/personal-exclusions", async () => {
    render(<PersonalModePanel instanceName="cli_pessoal" inboundMode="personal_leads_only" />);

    const list = await screen.findByRole("list", { name: /Lista de números bloqueados/i });
    expect(within(list).getByText("+55 (11) 98765-4321")).toBeInTheDocument();
    expect(within(list).getByText("Família")).toBeInTheDocument();

    const phonesInput = screen.getByLabelText(/Telefone\(s\) para bloquear/i);
    const labelInput = screen.getByLabelText(/Rótulo \(opcional\)/i);
    fireEvent.change(phonesInput, { target: { value: "(21) 99887-7665" } });
    fireEvent.change(labelInput, { target: { value: "Sócio" } });

    fireEvent.click(screen.getByRole("button", { name: "Adicionar" }));

    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/personal-exclusions",
        expect.objectContaining({
          method: "POST",
          body: JSON.stringify({ phones: "(21) 99887-7665", label: "Sócio" }),
        }),
      ),
    );

    expect(await screen.findByText("+55 (21) 99887-7665")).toBeInTheDocument();
    expect(screen.getByText("Sócio")).toBeInTheDocument();
    expect(within(list).getByText("+55 (11) 98765-4321")).toBeInTheDocument();
    expect(within(list).getByText("Família")).toBeInTheDocument();

    const removeBtn = screen.getByRole("button", {
      name: "Remover +55 (11) 98765-4321 dos números bloqueados",
    });
    fireEvent.click(removeBtn);

    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/personal-exclusions?id=excl-1",
        expect.objectContaining({ method: "DELETE" }),
      ),
    );
    await waitFor(() =>
      expect(screen.queryByText("+55 (11) 98765-4321")).not.toBeInTheDocument(),
    );
  });

  it("sem instância vinculada desabilita o seletor de modo mas mantém Números Bloqueados editáveis", async () => {
    render(<PersonalModePanel instanceName={null} inboundMode="open" />);

    expect(screen.getByRole("radio", { name: /Atendimento aberto/i })).toBeDisabled();
    expect(screen.getByRole("radio", { name: /Modo número pessoal/i })).toBeDisabled();
    expect(screen.getByText(/Sem instância vinculada no momento/i)).toBeInTheDocument();

    await screen.findByText("+55 (11) 98765-4321");

    const phonesInput = screen.getByLabelText(/Telefone\(s\) para bloquear/i);
    expect(phonesInput).not.toBeDisabled();
    fireEvent.change(phonesInput, { target: { value: "21998877665" } });
    fireEvent.click(screen.getByRole("button", { name: "Adicionar" }));

    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/personal-exclusions",
        expect.objectContaining({ method: "POST" }),
      ),
    );
  });

  it("exibe orientação clara sem quebrar quando API retorna migrationRequired ou 409", async () => {
    fetchMock.mockImplementationOnce(
      async () =>
        new Response(JSON.stringify({ ok: false, items: [], migrationRequired: true }), {
          status: 409,
        }),
    );

    render(<PersonalModePanel instanceName="cli_pessoal" inboundMode="open" />);

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(/042_personal_number_mode\.sql/i);
    expect(screen.getByRole("button", { name: "Adicionar" })).toBeDisabled();
  });
});
