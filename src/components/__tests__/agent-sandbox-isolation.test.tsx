import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import AgentePage from "@/app/agente/page";

const testState = vi.hoisted(() => ({
  clientId: "conta-a" as string | null,
  agentByTenant: {
    "conta-a": {
      selectedAgentId: 7001,
      agents: [
        { id: 7001, name: "Agente A1" },
        { id: 7002, name: "Agente A2" },
      ],
    },
    "conta-b": {
      selectedAgentId: 7001,
      agents: [{ id: 7001, name: "Agente B1" }],
    },
  } as Record<
    string,
    { selectedAgentId: number; agents: Array<{ id: number; name: string }> }
  >,
  deferredProcessResolvers: [] as Array<{
    body: Record<string, unknown>;
    resolve: (resp: Response) => void;
  }>,
}));

vi.mock("@/components/layout/header", () => ({ Header: () => <header>Agente IA</header> }));
vi.mock("@/lib/use-session", () => ({
  useClientSession: () => ({ clientId: testState.clientId }),
}));
vi.mock("next/dynamic", async () => {
  const { lazy, Suspense } = await import("react");
  return {
    default: (loader: () => Promise<React.ComponentType<Record<string, unknown>>>) => {
      const Component = lazy(async () => ({ default: await loader() }));
      return function DynamicTab(props: Record<string, unknown>) {
        return (
          <Suspense fallback={<p>Carregando aba</p>}>
            <Component {...props} />
          </Suspense>
        );
      };
    },
  };
});

const { channel, emptyQuery } = vi.hoisted(() => {
  const emptyQuery = {
    select: () => emptyQuery,
    eq: () => emptyQuery,
    neq: () => emptyQuery,
    order: () => emptyQuery,
    limit: () => emptyQuery,
    single: async () => ({ data: null, error: null }),
    maybeSingle: async () => ({ data: null, error: null }),
    then: (resolve: (r: { data: unknown[]; error: null }) => void) =>
      resolve({ data: [], error: null }),
  };
  return {
    channel: { on: vi.fn().mockReturnThis(), subscribe: vi.fn().mockReturnThis() },
    emptyQuery,
  };
});
vi.mock("@/lib/supabase", () => ({
  supabase: {
    from: vi.fn(() => emptyQuery),
    channel: () => channel,
    removeChannel: vi.fn(),
  },
}));

const days = [
  "Segunda-feira",
  "Terça-feira",
  "Quarta-feira",
  "Quinta-feira",
  "Sexta-feira",
  "Sábado",
  "Domingo",
];

function buildAgentRow(id: number, name: string) {
  return {
    id,
    name,
    role: "Atendente",
    personality: "Clara",
    tone: "Profissional",
    main_prompt: `Prompt do ${name}`,
    is_active: true,
    options: { google_connected: false, calendar_enabled: false },
    schedules: days.map((day) => ({
      day,
      active: day !== "Domingo",
      start: "08:00",
      end: "18:00",
    })),
  };
}

beforeEach(() => {
  localStorage.clear();
  testState.clientId = "conta-a";
  testState.deferredProcessResolvers = [];
  channel.on.mockImplementation(() => channel);
  channel.subscribe.mockImplementation(() => channel);
  vi.spyOn(window, "alert").mockImplementation(() => {});
  vi.spyOn(window, "confirm").mockReturnValue(true);

  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const activeTenant = testState.clientId || "conta-a";
      const cfg = testState.agentByTenant[activeTenant];

      if (url.startsWith("/api/agent/settings")) {
        const parsedUrl = new URL(url, "http://localhost");
        const reqAgentId = Number(parsedUrl.searchParams.get("agent_id") || cfg.selectedAgentId);
        const match = cfg.agents.find((a) => a.id === reqAgentId) || cfg.agents[0];
        const row = buildAgentRow(match.id, match.name);
        return new Response(
          JSON.stringify({
            success: true,
            agents: cfg.agents,
            selectedAgentId: match.id,
            instances: [],
            appUrl: "",
            webhookLogs: [],
            agent: row,
            knowledge: [],
            stages: [],
            vinculoInstance: "",
          }),
          { status: 200 },
        );
      }

      if (url === "/api/agent/process") {
        const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
        return new Promise<Response>((resolve) => {
          testState.deferredProcessResolvers.push({ body, resolve });
        });
      }

      const data =
        url === "/api/auth/session"
          ? { authenticated: true, clientId: activeTenant, isAdmin: false }
          : { ok: true, success: true, models: [], columns: [], instances: [] };
      return new Response(JSON.stringify(data), { status: 200 });
    }),
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("Isolamento de Sandbox no componente AgentePage", () => {
  it("nunca vaza mensagens ou chaves legadas entre conta-a e conta-b mesmo compartilhando ID de agente", async () => {
    localStorage.setItem(
      "sdr_test_messages_1",
      JSON.stringify([{ role: "agent", content: "VAZAMENTO_LEGADO_ID_1" }]),
    );
    localStorage.setItem(
      "sdr_test_messages_7001",
      JSON.stringify([{ role: "agent", content: "VAZAMENTO_LEGADO_ID_7001" }]),
    );

    const firstRender = render(<AgentePage />);
    await screen.findByDisplayValue("Agente A1", {}, { timeout: 4000 });

    fireEvent.click(screen.getByRole("button", { name: "Testes", exact: true }));
    await screen.findByRole("log", { name: "Conversa de teste" });

    // Garante que chaves legadas não vazam na conta-a e são limpas
    expect(screen.queryByText(/VAZAMENTO_LEGADO/)).toBeNull();

    // Envia uma mensagem no sandbox da conta-a e responde
    const input = screen.getByRole("textbox", { name: "Mensagem para testar o agente" });
    fireEvent.change(input, { target: { value: "Mensagem privada conta A" } });
    fireEvent.click(screen.getByRole("button", { name: "Enviar mensagem de teste" }));

    await waitFor(() => expect(testState.deferredProcessResolvers.length).toBe(1));
    expect(testState.deferredProcessResolvers[0].body.remoteJid).toBe("sandbox_conta-a_7001");
    testState.deferredProcessResolvers[0].resolve(
      new Response(
        JSON.stringify({ success: true, text: "Resposta exclusiva da Conta A", typingDelaySeconds: 0.01 }),
        { status: 200 },
      ),
    );

    await screen.findByText("Resposta exclusiva da Conta A");
    expect(localStorage.getItem("sdr_test_messages_v2_conta-a_7001")).toContain("Mensagem privada conta A");

    // Troca para conta-b (que também tem agente ID 7001)
    firstRender.unmount();
    testState.clientId = "conta-b";

    render(<AgentePage />);
    await screen.findByDisplayValue("Agente B1", {}, { timeout: 4000 });
    fireEvent.click(screen.getByRole("button", { name: "Testes", exact: true }));
    await screen.findByRole("log", { name: "Conversa de teste" });

    expect(screen.queryByText(/Mensagem privada conta A/)).toBeNull();
    expect(screen.queryByText(/Resposta exclusiva da Conta A/)).toBeNull();
    expect(screen.queryByText(/VAZAMENTO_LEGADO/)).toBeNull();
  });

  it("descarta resposta in-flight de agente A quando o usuário troca para agente B antes da resposta voltar", async () => {
    render(<AgentePage />);
    await screen.findByDisplayValue("Agente A1", {}, { timeout: 4000 });

    fireEvent.click(screen.getByRole("button", { name: "Testes", exact: true }));
    await screen.findByRole("log", { name: "Conversa de teste" });

    const input = screen.getByRole("textbox", { name: "Mensagem para testar o agente" });
    fireEvent.change(input, { target: { value: "Pergunta para agente 7001" } });
    fireEvent.click(screen.getByRole("button", { name: "Enviar mensagem de teste" }));

    await waitFor(() => expect(testState.deferredProcessResolvers.length).toBe(1));

    // Troca de agente ENQUANTO a requisição do 7001 está em andamento
    const switcher = screen.getByRole("combobox", { name: "Agente selecionado" });
    fireEvent.change(switcher, { target: { value: "7002" } });

    await waitFor(() =>
      expect(localStorage.getItem("sdr_active_agent_id_conta-a")).toBe("7002"),
    );

    // Resolve a requisição atrasada do agente 7001
    testState.deferredProcessResolvers[0].resolve(
      new Response(
        JSON.stringify({ success: true, text: "RESPOSTA_ATRASADA_DO_7001", typingDelaySeconds: 0.01 }),
        { status: 200 },
      ),
    );

    // Dá tempo ao event loop e confirma que nada do 7001 entrou no 7002
    await new Promise((r) => setTimeout(r, 40));
    expect(screen.queryByText(/RESPOSTA_ATRASADA_DO_7001/)).toBeNull();
    expect(screen.queryByText(/Pergunta para agente 7001/)).toBeNull();
    expect(localStorage.getItem("sdr_test_messages_v2_conta-a_7002") || "[]").not.toContain(
      "RESPOSTA_ATRASADA_DO_7001",
    );
  });
});
