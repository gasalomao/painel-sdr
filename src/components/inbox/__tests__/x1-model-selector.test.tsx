import React from "react";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  X1ModelSelector,
  __resetX1ModelSelectorCache,
} from "../x1-model-selector";

const mocks = vi.hoisted(() => ({
  fetch: vi.fn(),
  toast: { success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn() },
}));

vi.mock("sonner", () => ({ toast: mocks.toast }));
vi.mock("@/hooks/use-gateway-accounts", () => ({
  useGatewayAccounts: () => [],
  accountsForFamily: () => [],
  accountsLabelSnippet: () => "",
}));

const SAMPLE_MODELS = [
  {
    id: "gemini-2.5-flash",
    rawId: "gemini-2.5-flash",
    name: "Gemini 2.5 Flash",
    provider: "gemini",
    supportsTools: true,
  },
  {
    id: "openrouter:anthropic/claude-3.5-sonnet",
    rawId: "anthropic/claude-3.5-sonnet",
    name: "Claude 3.5 Sonnet",
    provider: "openrouter",
    supportsTools: true,
  },
];

beforeEach(() => {
  vi.clearAllMocks();
  __resetX1ModelSelectorCache();
  vi.stubGlobal("fetch", mocks.fetch);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("X1ModelSelector", () => {
  it("não renderiza nada e não faz nenhum fetch quando canConfigureAiModels é false", () => {
    const { container } = render(
      <X1ModelSelector canConfigureAiModels={false} impersonating={false} />,
    );

    expect(container.firstChild).toBeNull();
    expect(mocks.fetch).not.toHaveBeenCalled();
  });

  it("permite ao Admin abrir o seletor lazy, escolher modelo real-time e salvar escopo global via PATCH", async () => {
    mocks.fetch.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/inbox/x1-copilot/model" && (!init?.method || init.method === "GET")) {
        return new Response(
          JSON.stringify({
            ok: true,
            scope: "global",
            activeModel: "gemini-2.5-flash-lite",
            source: "agent",
            globalModel: null,
            clientOverrideModel: null,
            inheritedModel: "gemini-2.5-flash-lite",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url === "/api/ai-models") {
        return new Response(
          JSON.stringify({ success: true, models: SAMPLE_MODELS }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url === "/api/inbox/x1-copilot/model" && init?.method === "PATCH") {
        const body = JSON.parse(String(init.body || "{}")) as { model: string | null; scope: string };
        return new Response(
          JSON.stringify({
            ok: true,
            scope: body.scope,
            activeModel: body.model || "gemini-2.5-flash-lite",
            source: body.model ? "global" : "agent",
            globalModel: body.model,
            clientOverrideModel: null,
            inheritedModel: "gemini-2.5-flash-lite",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ ok: false }), { status: 404 });
    });

    render(<X1ModelSelector canConfigureAiModels impersonating={false} />);

    const trigger = await screen.findByRole("button", {
      name: /Modelo do Copiloto X1 \(Global\): Herdar/i,
    });
    expect(trigger).toHaveTextContent("Herdar");
    expect(trigger).toHaveTextContent("Global");

    // Lazy load: ainda não buscou /api/ai-models antes de abrir o popover
    expect(mocks.fetch.mock.calls.some(([u]) => String(u) === "/api/ai-models")).toBe(false);

    fireEvent.click(trigger);

    expect(
      await screen.findByText("Modelo do Copiloto X1 · Padrão Global"),
    ).toBeInTheDocument();
    await waitFor(() =>
      expect(mocks.fetch.mock.calls.some(([u]) => String(u) === "/api/ai-models")).toBe(true),
    );

    const select = (await screen.findByLabelText("Modelo selecionado")) as HTMLSelectElement;
    expect(select.value).toBe("");
    expect(
      screen.getByRole("option", { name: "Automático (herdar modelo do agente/cliente)" }),
    ).toBeInTheDocument();
    expect(await screen.findByRole("option", { name: /gemini-2\.5-flash/i })).toBeInTheDocument();

    fireEvent.change(select, { target: { value: "gemini-2.5-flash" } });

    await waitFor(() => {
      const patchCall = mocks.fetch.mock.calls.find(
        ([url, init]) => url === "/api/inbox/x1-copilot/model" && init?.method === "PATCH",
      );
      expect(patchCall).toBeTruthy();
      expect(JSON.parse(String(patchCall![1]?.body))).toEqual({
        model: "gemini-2.5-flash",
        scope: "global",
      });
    });

    await waitFor(() => {
      expect(mocks.toast.success).toHaveBeenCalledTimes(1);
    });
    expect(
      screen.getByRole("button", { name: /Modelo do Copiloto X1 \(Global\): gemini-2\.5-flash/i }),
    ).toBeInTheDocument();
  });

  it("exibe escopo Cliente ao impersonar e envia scope: client no PATCH", async () => {
    mocks.fetch.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/inbox/x1-copilot/model" && (!init?.method || init.method === "GET")) {
        return new Response(
          JSON.stringify({
            ok: true,
            scope: "client",
            activeModel: "gemini-2.5-flash",
            source: "global",
            globalModel: "gemini-2.5-flash",
            clientOverrideModel: null,
            inheritedModel: "gemini-2.5-flash",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url === "/api/ai-models") {
        return new Response(
          JSON.stringify({ success: true, models: SAMPLE_MODELS }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url === "/api/inbox/x1-copilot/model" && init?.method === "PATCH") {
        const body = JSON.parse(String(init.body || "{}")) as { model: string | null; scope: string };
        return new Response(
          JSON.stringify({
            ok: true,
            scope: "client",
            activeModel: body.model || "gemini-2.5-flash",
            source: body.model ? "client" : "global",
            globalModel: "gemini-2.5-flash",
            clientOverrideModel: body.model,
            inheritedModel: "gemini-2.5-flash",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ ok: false }), { status: 404 });
    });

    render(<X1ModelSelector canConfigureAiModels impersonating />);

    const trigger = await screen.findByRole("button", {
      name: /Modelo do Copiloto X1 \(Cliente\): Herdar/i,
    });
    expect(trigger).toHaveTextContent("Cliente");

    fireEvent.click(trigger);

    expect(
      await screen.findByText("Modelo do Copiloto X1 · Somente este cliente"),
    ).toBeInTheDocument();

    const select = (await screen.findByLabelText("Modelo selecionado")) as HTMLSelectElement;
    await screen.findByRole("option", { name: /Claude 3\.5 Sonnet/i });

    fireEvent.change(select, {
      target: { value: "openrouter:anthropic/claude-3.5-sonnet" },
    });

    await waitFor(() => {
      const patchCall = mocks.fetch.mock.calls.find(
        ([url, init]) => url === "/api/inbox/x1-copilot/model" && init?.method === "PATCH",
      );
      expect(patchCall).toBeTruthy();
      expect(JSON.parse(String(patchCall![1]?.body))).toEqual({
        model: "openrouter:anthropic/claude-3.5-sonnet",
        scope: "client",
      });
    });

    await waitFor(() => {
      expect(
        screen.getByRole("button", {
          name: /Modelo do Copiloto X1 \(Cliente\): claude-3\.5-sonnet/i,
        }),
      ).toBeInTheDocument();
    });
  });

  it("preserva opção fallback para modelo salvo fora do catálogo e reverte em erro de PATCH", async () => {
    mocks.fetch.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/inbox/x1-copilot/model" && (!init?.method || init.method === "GET")) {
        return new Response(
          JSON.stringify({
            ok: true,
            scope: "global",
            activeModel: "legacy-custom-model",
            source: "global",
            globalModel: "legacy-custom-model",
            clientOverrideModel: null,
            inheritedModel: null,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url === "/api/ai-models") {
        return new Response(
          JSON.stringify({ success: true, models: SAMPLE_MODELS }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url === "/api/inbox/x1-copilot/model" && init?.method === "PATCH") {
        return new Response(
          JSON.stringify({ ok: false, error: "Sem permissão" }),
          { status: 403, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ ok: false }), { status: 404 });
    });

    render(<X1ModelSelector canConfigureAiModels impersonating={false} />);

    const trigger = await screen.findByRole("button", {
      name: /Modelo do Copiloto X1 \(Global\): legacy-custom-model/i,
    });
    fireEvent.click(trigger);

    const select = (await screen.findByLabelText("Modelo selecionado")) as HTMLSelectElement;
    expect(
      await screen.findByRole("option", { name: "legacy-custom-model (salvo)" }),
    ).toBeInTheDocument();
    expect(select.value).toBe("legacy-custom-model");

    fireEvent.change(select, { target: { value: "gemini-2.5-flash" } });

    await waitFor(() => {
      expect(mocks.toast.error).toHaveBeenCalledWith("Sem permissão");
    });
    expect(select.value).toBe("legacy-custom-model");
  });

  it("mapeia corretamente source 'global_setting' e 'client_override' da API", async () => {
    mocks.fetch.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/inbox/x1-copilot/model") {
        return new Response(
          JSON.stringify({
            ok: true,
            scope: "client",
            activeModel: "gemini-2.5-flash",
            source: "client_override",
            globalModel: "auto:free-fast",
            clientOverrideModel: "gemini-2.5-flash",
            inheritedModel: "auto:free-fast",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url === "/api/ai-models") {
        return new Response(
          JSON.stringify({ success: true, models: SAMPLE_MODELS }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ ok: false }), { status: 404 });
    });

    const { rerender } = render(<X1ModelSelector canConfigureAiModels impersonating />);
    const triggerClient = await screen.findByRole("button", {
      name: /Modelo do Copiloto X1 \(Cliente\): gemini-2\.5-flash/i,
    });
    fireEvent.click(triggerClient);
    expect(await screen.findByText(/override deste cliente/i)).toBeInTheDocument();

    mocks.fetch.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/inbox/x1-copilot/model") {
        return new Response(
          JSON.stringify({
            ok: true,
            scope: "global",
            activeModel: "auto:free-fast",
            source: "global_setting",
            globalModel: null,
            clientOverrideModel: null,
            inheritedModel: "auto:free-fast",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ success: true, models: SAMPLE_MODELS }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });

    rerender(<X1ModelSelector canConfigureAiModels impersonating={false} />);
    await waitFor(() => {
      expect(screen.getByText(/padrão global X1/i)).toBeInTheDocument();
    });
  });
});
