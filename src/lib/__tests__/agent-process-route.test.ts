import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  rows: {} as Record<string, unknown>,
  writes: [] as Array<{ table: string; payload: Record<string, unknown> }>,
  queries: [] as Array<{ table: string; filters: Array<[string, unknown]> }>,
  hasInternalSecret: vi.fn(),
  from: vi.fn(),
  requireClientId: vi.fn(),
  startAiChat: vi.fn(),
  logTokenUsage: vi.fn(),
  sendMessage: vi.fn(),
  sendMedia: vi.fn(),
}));

function queryFor(table: string) {
  const filters: Array<[string, unknown]> = [];
  state.queries.push({ table, filters });
  const result = () => {
    const rows = state.rows[table] ?? null;
    if (table !== "agent_settings") return { data: rows, error: null };
    const agents = Array.isArray(rows) ? rows : rows ? [rows] : [];
    return {
      data: agents.find((row: Record<string, unknown>) => filters.every(([column, value]) => row[column] === value)) ?? null,
      error: null,
    };
  };
  const query: Record<string, unknown> = {};
  for (const method of ["select", "order", "limit", "in", "gte", "gt", "lt", "neq", "ilike", "or"]) {
    query[method] = vi.fn(() => query);
  }
  query.eq = vi.fn((column: string, value: unknown) => {
    filters.push([column, value]);
    return query;
  });
  query.single = vi.fn(async () => result());
  query.maybeSingle = vi.fn(async () => result());
  query.insert = vi.fn((payload: Record<string, unknown>) => {
    state.writes.push({ table, payload });
    return Promise.resolve({ data: null, error: null });
  });
  query.update = vi.fn((payload: Record<string, unknown>) => {
    state.writes.push({ table, payload });
    return query;
  });
  query.then = (
    resolve: (value: unknown) => unknown,
    reject: (reason: unknown) => unknown,
  ) => Promise.resolve(result()).then(resolve, reject);
  return query;
}

vi.mock("@/lib/supabase_admin", () => ({
  supabaseAdmin: { from: state.from },
}));
vi.mock("@/lib/tenant", () => ({ requireClientId: state.requireClientId }));
vi.mock("@/lib/internal-auth", () => ({ hasInternalSecret: state.hasInternalSecret }));
vi.mock("@/lib/evolution", () => ({
  getEvolutionConfig: vi.fn(async () => ({ instance: "fallback-instance" })),
}));
vi.mock("@/lib/ai-keys", () => ({
  getAiKeys: vi.fn(async () => ({ gemini: "test-key", openrouter: null })),
}));
vi.mock("@/lib/ai-default-model", () => ({
  resolveModel: vi.fn(async () => "gemini-test"),
  mapModelAsync: vi.fn(async (model: string) => model),
}));
vi.mock("@/lib/ai-provider", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../ai-provider")>();
  return { ...actual, startAiChat: state.startAiChat };
});
vi.mock("@/lib/token-usage", () => ({ logTokenUsage: state.logTokenUsage }));
vi.mock("@/lib/channel", () => ({
  sendMessage: state.sendMessage,
  sendMedia: state.sendMedia,
}));

import { POST } from "../../app/api/agent/process/route";
import { AiEmptyResponseError } from "../ai-provider";
import { resetSaasLimitsStateForTests } from "../saas-limits";

const CLIENT_A = "00000000-0000-0000-0000-00000000a001";
const CLIENT_B = "00000000-0000-0000-0000-00000000b002";
const REMOTE_JID = "5511999999999@s.whatsapp.net";

function agentConfig(options: Record<string, unknown> = {}) {
  return {
    id: 7,
    client_id: CLIENT_A,
    name: "Agente Teste",
    is_active: true,
    disable_groups: false,
    main_prompt: "Atenda o cliente.",
    role: "SDR",
    personality: "objetiva",
    tone: "natural",
    target_model: "gemini-test",
    options,
  };
}

function request(instanceName = "inst-a") {
  return new Request("http://localhost/api/agent/process", {
    method: "POST",
    headers: { "content-type": "application/json", "x-test-agent-id": "7" },
    body: JSON.stringify({
      instanceName,
      remoteJid: REMOTE_JID,
      text: "oi",
      isTestMode: true,
    }),
  });
}

function webhookEvents() {
  return state.writes
    .filter((write) => write.table === "webhook_logs")
    .map((write) => write.payload.event);
}

beforeEach(() => {
  resetSaasLimitsStateForTests();
  state.rows = {
    channel_connections: { agent_id: 7, client_id: CLIENT_A },
    agent_settings: agentConfig(),
    agent_stages: [],
    agent_knowledge: [],
  };
  state.writes = [];
  state.queries = [];
  state.hasInternalSecret.mockReturnValue(false);
  state.from.mockImplementation((table: string) => queryFor(table));
  state.requireClientId.mockResolvedValue({ ok: true, clientId: CLIENT_A });
  state.sendMessage.mockResolvedValue({ ok: true, messageId: "unexpected-send" });
  state.sendMedia.mockResolvedValue({ ok: true, messageId: "unexpected-media" });
});

afterEach(() => vi.unstubAllEnvs());

function sandboxRequest(agentId: string | null = "7", body: Record<string, unknown> = {}) {
  return new Request("http://localhost/api/agent/process", {
    method: "POST",
    headers: { "content-type": "application/json", ...(agentId !== null ? { "x-test-agent-id": agentId } : {}) },
    body: JSON.stringify({ remoteJid: "sandbox_teste", text: "oi", isTestMode: true, ...body }),
  });
}

describe("POST /api/agent/process", () => {
  describe("sandbox autenticado em produção", () => {
    beforeEach(() => {
      vi.stubEnv("NODE_ENV", "production");
      state.rows.agent_settings = [agentConfig(), { ...agentConfig(), id: 1, client_id: CLIENT_B }];
      state.startAiChat.mockResolvedValue({
        provider: "gemini",
        modelUsed: () => "gemini-test",
        sendUser: vi.fn().mockResolvedValue({
          text: "User Safety: safe\nResponse Safety: safe",
          toolCalls: [],
          usage: { promptTokens: 10, completionTokens: 8, totalTokens: 18 },
        }),
        sendToolResults: vi.fn(),
      });
    });

    it.each([null, { agent_id: 1, client_id: CLIENT_B }])("usa o agente selecionado e o tenant da sessão sem depender de canal (%j)", async (channel) => {
      state.rows.channel_connections = channel;

      const response = await POST(sandboxRequest() as never);

      expect(await response.json()).toMatchObject({ success: true, suppressed: "safety_classification" });
      expect(state.queries).toContainEqual({ table: "agent_settings", filters: [["id", 7], ["client_id", CLIENT_A]] });
      expect(state.queries.some((query) => query.table === "channel_connections")).toBe(false);
      expect(state.logTokenUsage).toHaveBeenCalledWith(expect.objectContaining({ clientId: CLIENT_A, sourceId: 7 }));
      expect(state.writes.filter((write) => write.table === "webhook_logs").every((write) => write.payload.client_id === CLIENT_A)).toBe(true);
      expect(state.sendMessage).not.toHaveBeenCalled();
      expect(state.sendMedia).not.toHaveBeenCalled();
    });

    it("retorna a conversa da Sarah selecionada sem conexão WhatsApp", async () => {
      state.rows.channel_connections = null;
      state.startAiChat.mockResolvedValue({
        provider: "gemini",
        modelUsed: () => "gemini-test",
        sendUser: vi.fn().mockResolvedValue({
          text: "Olá! Posso apresentar a proposta?",
          toolCalls: [],
          usage: { promptTokens: 10, completionTokens: 8, totalTokens: 18 },
        }),
        sendToolResults: vi.fn(),
      });

      const response = await POST(sandboxRequest("7", { clientId: CLIENT_B }) as never);

      expect(await response.json()).toMatchObject({ success: true, ai_responded: true, text: "Olá! Posso apresentar a proposta?" });
      expect(state.logTokenUsage).toHaveBeenCalledWith(expect.objectContaining({ clientId: CLIENT_A, sourceId: 7 }));
      expect(state.sendMessage).not.toHaveBeenCalled();
      expect(state.sendMedia).not.toHaveBeenCalled();
    });

    it.each([CLIENT_B, null])("rejeita agente de outro tenant ou sem proprietário (%s) antes de ler contexto", async (owner) => {
      state.rows.agent_settings = { ...agentConfig(), client_id: owner };

      const response = await POST(sandboxRequest() as never);

      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({ error: "Agente não encontrado neste cliente." });
      expect(state.queries).toContainEqual({ table: "agent_settings", filters: [["id", 7], ["client_id", CLIENT_A]] });
      expect(state.queries.some((query) => ["agent_stages", "agent_knowledge", "leads_extraidos", "contacts"].includes(query.table))).toBe(false);
      expect(state.startAiChat).not.toHaveBeenCalled();
      expect(state.writes).toEqual([]);
    });

    it.each([null, "", "abc", "7.5", "0", "-7", "Infinity", "9007199254740992"])("rejeita seleção inválida sem cair no agente 1 (%s)", async (agentId) => {
      const response = await POST(sandboxRequest(agentId) as never);

      expect(response.status).toBe(400);
      expect(state.queries.some((query) => query.table === "agent_settings")).toBe(false);
      expect(state.startAiChat).not.toHaveBeenCalled();
      expect(state.writes).toEqual([]);
    });

    it.each(["true", "false", 1, null])("rejeita modo teste não booleano (%j)", async (isTestMode) => {
      const response = await POST(sandboxRequest("7", { isTestMode }) as never);

      expect(response.status).toBe(400);
      expect(state.queries).toEqual([]);
      expect(state.startAiChat).not.toHaveBeenCalled();
    });

    it("mantém a validação de posse de instância explicitamente informada", async () => {
      state.rows.channel_connections = { agent_id: 1, client_id: CLIENT_B };

      const response = await POST(sandboxRequest("7", { instanceName: "inst-b" }) as never);

      expect(response.status).toBe(403);
      expect(state.startAiChat).not.toHaveBeenCalled();
    });

    it("ignora override do navegador fora do sandbox", async () => {
      const response = await POST(sandboxRequest("1", { instanceName: "inst-a", isTestMode: false }) as never);

      expect(await response.json()).toMatchObject({ success: true, suppressed: "safety_classification" });
      expect(state.queries.find((query) => query.table === "agent_settings")?.filters).toContainEqual(["id", 7]);
      expect(state.logTokenUsage).toHaveBeenCalledWith(expect.objectContaining({ clientId: CLIENT_A, sourceId: 7 }));
    });

    it("preserva override de chamada interna autenticada", async () => {
      state.hasInternalSecret.mockReturnValue(true);
      state.rows.channel_connections = { agent_id: 7, client_id: CLIENT_A };
      state.rows.agent_settings = [agentConfig(), { ...agentConfig(), id: 8 }];

      const response = await POST(sandboxRequest("8", { instanceName: "inst-a", isTestMode: false }) as never);

      expect(await response.json()).toMatchObject({ success: true, suppressed: "safety_classification" });
      expect(state.requireClientId).not.toHaveBeenCalled();
      expect(state.queries.find((query) => query.table === "agent_settings")?.filters).toContainEqual(["id", 8]);
      expect(state.logTokenUsage).toHaveBeenCalledWith(expect.objectContaining({ sourceId: 8 }));
    });
  });

  it("bloqueia instância de outro tenant antes de gravar logs", async () => {
    state.rows.channel_connections = { agent_id: 7, client_id: CLIENT_B };

    const response = await POST(request("inst-b") as never);

    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({
      success: false,
      error: "Instância não vinculada a este cliente.",
    });
    expect(state.writes).toEqual([]);
    expect(state.startAiChat).not.toHaveBeenCalled();
    expect(state.logTokenUsage).not.toHaveBeenCalled();
  });

  it("suprime resposta vazia sem envio e espera a contabilização", async () => {
    const usage = { promptTokens: 10, completionTokens: 0, totalTokens: 10 };
    let finishUsage!: () => void;
    const usagePersisted = new Promise<void>((resolve) => { finishUsage = resolve; });
    state.logTokenUsage.mockReturnValueOnce(usagePersisted);
    state.startAiChat.mockResolvedValue({
      provider: "gemini",
      modelUsed: () => "gemini-test",
      sendUser: vi.fn().mockRejectedValue(new AiEmptyResponseError("gemini", "gemini-test", usage)),
      sendToolResults: vi.fn(),
    });

    let settled = false;
    const responsePromise = POST(request() as never).then((response) => {
      settled = true;
      return response;
    });
    await vi.waitFor(() => expect(state.logTokenUsage).toHaveBeenCalledTimes(1));

    expect(settled).toBe(false);
    finishUsage();
    const response = await responsePromise;

    expect(await response.json()).toEqual({
      success: true,
      ai_responded: false,
      suppressed: "empty_output",
    });
    expect(webhookEvents()).toContain("AGENT_EMPTY_OUTPUT");
    expect(webhookEvents()).not.toContain("AGENT_SEND_SUCCESS");
    expect(webhookEvents()).not.toContain("AGENT_CRITICAL_ERROR");
    expect(state.sendMessage).not.toHaveBeenCalled();
    expect(state.sendMedia).not.toHaveBeenCalled();
    expect(state.logTokenUsage).toHaveBeenCalledTimes(1);
    expect(state.logTokenUsage).toHaveBeenCalledWith(expect.objectContaining({
      clientId: CLIENT_A,
      model: "gemini-test",
      promptTokens: 10,
      completionTokens: 0,
      totalTokens: 10,
    }));
  });

  it("suprime tool loop esgotado sem envio e contabiliza todos os turnos uma vez", async () => {
    state.rows.agent_settings = agentConfig({
      custom_tools: [{ name: "noop", description: "Teste", webhook_url: "https://example.com/noop" }],
    });
    const usage = { promptTokens: 10, completionTokens: 2, totalTokens: 12 };
    const pendingTurn = (index: number) => ({
      text: "",
      toolCalls: [{ id: `call-${index}`, name: "noop", args: { query: "continue" } }],
      usage,
    });
    const sendToolResults = vi.fn();
    for (let index = 1; index <= 5; index++) {
      sendToolResults.mockResolvedValueOnce(pendingTurn(index));
    }
    state.startAiChat.mockResolvedValue({
      provider: "gemini",
      modelUsed: () => "gemini-test",
      sendUser: vi.fn().mockResolvedValue(pendingTurn(0)),
      sendToolResults,
    });

    const response = await POST(request() as never);

    expect(await response.json()).toEqual({
      success: true,
      ai_responded: false,
      suppressed: "tool_loop_exhausted",
    });
    // OTIMIZAÇÃO: MAX_TOOL_ROUNDS = 3 + 1 turno final forçado com tools: []
    expect(sendToolResults).toHaveBeenCalledTimes(3);
    expect(state.startAiChat).toHaveBeenCalledTimes(2);
    expect(state.startAiChat.mock.calls[1][0]).toMatchObject({ tools: [], reasoningMode: 0 });
    expect(webhookEvents()).toContain("AGENT_TOOL_LOOP_EXHAUSTED");
    expect(webhookEvents()).not.toContain("AGENT_EMPTY_OUTPUT");
    expect(webhookEvents()).not.toContain("AGENT_SEND_SUCCESS");
    expect(state.sendMessage).not.toHaveBeenCalled();
    expect(state.sendMedia).not.toHaveBeenCalled();
    expect(state.logTokenUsage).toHaveBeenCalledTimes(1);
    // 1 inicial + 3 tool rounds + 1 síntese final sem tools (também vazia) = 5 turnos
    expect(state.logTokenUsage).toHaveBeenCalledWith(expect.objectContaining({
      promptTokens: 50,
      completionTokens: 10,
      totalTokens: 60,
    }));
    expect(state.writes.find((write) => write.payload.event === "AGENT_TOOL_LOOP_EXHAUSTED")?.payload).toMatchObject({
      payload: { tool_iterations: 3, pending_tool_calls: 1 },
    });
  });

  it("sintetiza resposta final com turno forçado sem tools quando MAX_TOOL_ROUNDS esgota com pendência", async () => {
    state.rows.agent_settings = agentConfig({
      custom_tools: [{ name: "noop", description: "Teste", webhook_url: "https://example.com/noop" }],
    });
    const usage = { promptTokens: 10, completionTokens: 2, totalTokens: 12 };
    const pendingTurn = (index: number) => ({
      text: "",
      toolCalls: [{ id: `call-${index}`, name: "noop", args: { query: "continue" } }],
      usage,
    });
    const sendToolResults = vi.fn();
    for (let index = 1; index <= 3; index++) {
      sendToolResults.mockResolvedValueOnce(pendingTurn(index));
    }
    state.startAiChat
      .mockResolvedValueOnce({
        provider: "gemini",
        modelUsed: () => "gemini-test",
        sendUser: vi.fn().mockResolvedValue(pendingTurn(0)),
        sendToolResults,
      })
      .mockResolvedValueOnce({
        provider: "gemini",
        modelUsed: () => "gemini-test",
        sendUser: vi.fn().mockResolvedValue({
          text: "Conferi aqui e já tenho os dados prontos para você.",
          toolCalls: [],
          usage: { promptTokens: 15, completionTokens: 6, totalTokens: 21 },
        }),
        sendToolResults: vi.fn(),
      });

    const req = new Request("http://localhost/api/agent/process", {
      method: "POST",
      headers: { "content-type": "application/json", "x-test-agent-id": "7" },
      body: JSON.stringify({ instanceName: "inst-a", remoteJid: REMOTE_JID, text: "oi", isTestMode: false }),
    });
    const response = await POST(req as never);
    const json = await response.json();

    expect(json).toMatchObject({
      success: true,
      ai_responded: true,
    });
    expect(state.startAiChat).toHaveBeenCalledTimes(2);
    expect(state.startAiChat.mock.calls[1][0]).toMatchObject({ tools: [], reasoningMode: 0 });
    expect(state.sendMessage).toHaveBeenCalledWith(
      REMOTE_JID,
      expect.stringContaining("Conferi aqui e já tenho os dados prontos para você."),
      "inst-a",
      expect.any(Object),
    );
    expect(webhookEvents()).not.toContain("AGENT_TOOL_LOOP_EXHAUSTED");
  });

  it.each([true, false])("bloqueia classificação de segurança antes de enviar (sandbox=%s)", async (isTestMode) => {
    state.startAiChat.mockResolvedValue({
      provider: "openrouter",
      modelUsed: () => "openrouter/free",
      sendUser: vi.fn().mockResolvedValue({
        text: "User Safety: safe\nResponse Safety: safe",
        toolCalls: [],
        usage: { promptTokens: 10, completionTokens: 8, totalTokens: 18 },
      }),
      sendToolResults: vi.fn(),
    });
    const req = new Request("http://localhost/api/agent/process", {
      method: "POST",
      headers: { "content-type": "application/json", "x-test-agent-id": "7" },
      body: JSON.stringify({ instanceName: "inst-a", remoteJid: REMOTE_JID, text: "poder", isTestMode }),
    });

    const response = await POST(req as never);

    expect(await response.json()).toEqual({ success: true, ai_responded: false, suppressed: "safety_classification" });
    expect(webhookEvents()).toContain("AGENT_SAFETY_CLASSIFICATION");
    expect(state.sendMessage).not.toHaveBeenCalled();
    expect(state.sendMedia).not.toHaveBeenCalled();
    expect(state.logTokenUsage).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(state.writes)).not.toContain("User Safety");
  });

  it("não persiste fallback Gemini transitório como modelo do agente", async () => {
    state.startAiChat.mockResolvedValue({
      provider: "gemini",
      modelUsed: () => "gemini-fallback",
      sendUser: vi.fn().mockResolvedValue({
        text: "Resposta válida",
        toolCalls: [],
        usage: { promptTokens: 10, completionTokens: 2, totalTokens: 12 },
      }),
      sendToolResults: vi.fn(),
    });

    const response = await POST(request() as never);

    expect(await response.json()).toMatchObject({ success: true, ai_responded: true });
    expect(state.writes).not.toContainEqual(expect.objectContaining({
      table: "agent_settings",
      payload: { target_model: "gemini-fallback" },
    }));
  });

  it("detecta aceite de prévia de site automaticamente e atualiza testStateUpdate para PREVIA_SOLICITADA", async () => {
    state.requireClientId.mockResolvedValueOnce({
      ok: true,
      clientId: CLIENT_A,
      isAdmin: true,
      features: { sites: true, prospeccao_sites: true },
    });
    state.rows.agent_settings = {
      ...agentConfig(7, CLIENT_A),
      options: {
        site_preview_auto_detect: true,
      },
    };

    state.startAiChat.mockResolvedValue({
      provider: "gemini",
      modelUsed: () => "gemini-test",
      sendUser: vi.fn().mockResolvedValue({
        text: "Perfeito! Já passei para nossa equipe preparar a prévia da sua empresa.",
        toolCalls: [],
        usage: { promptTokens: 20, completionTokens: 15, totalTokens: 35 },
      }),
      sendToolResults: vi.fn(),
    });

    const req = new Request("http://localhost/api/agent/process", {
      method: "POST",
      headers: { "content-type": "application/json", "x-test-agent-id": "7" },
      body: JSON.stringify({
        instanceName: "inst-a",
        remoteJid: REMOTE_JID,
        text: "Pode sim, pode fazer uma prévia do site pra minha oficina!",
        isTestMode: true,
        testHistory: [
          { role: "agent", content: "Podemos montar uma prévia gratuita do seu site?" },
        ],
      }),
    });

    const response = await POST(req as never);
    const json = await response.json();

    expect(json.success).toBe(true);
    expect(json.ai_responded).toBe(true);
    expect(json.testStateUpdate?.previa_status).toBe("PREVIA_SOLICITADA");
  });

  it("NÃO detecta e NÃO atualiza para PREVIA_SOLICITADA quando site_preview_auto_detect estiver desativado", async () => {
    state.rows.agent_settings = {
      ...agentConfig(7, CLIENT_A),
      options: {
        site_preview_auto_detect: false,
      },
    };

    state.startAiChat.mockResolvedValue({
      provider: "gemini",
      modelUsed: () => "gemini-test",
      sendUser: vi.fn().mockResolvedValue({
        text: "Entendido! Como posso te ajudar?",
        toolCalls: [],
        usage: { promptTokens: 20, completionTokens: 15, totalTokens: 35 },
      }),
      sendToolResults: vi.fn(),
    });

    const req = new Request("http://localhost/api/agent/process", {
      method: "POST",
      headers: { "content-type": "application/json", "x-test-agent-id": "7" },
      body: JSON.stringify({
        instanceName: "inst-a",
        remoteJid: REMOTE_JID,
        text: "Pode sim, pode fazer uma prévia do site pra minha oficina!",
        isTestMode: true,
        testHistory: [
          { role: "agent", content: "Podemos montar uma prévia gratuita do seu site?" },
        ],
      }),
    });

    const response = await POST(req as never);
    const json = await response.json();

    expect(json.success).toBe(true);
    expect(json.ai_responded).toBe(true);
    expect(json.testStateUpdate?.previa_status).toBeUndefined();
  });

  it("executa a tool agendar_reuniao_fechamento e retorna confirmação simulada em modo teste", async () => {
    state.startAiChat.mockResolvedValue({
      provider: "gemini",
      modelUsed: () => "gemini-test",
      sendUser: vi.fn().mockResolvedValue({
        text: "",
        toolCalls: [
          {
            id: "call_reuniao_1",
            name: "agendar_reuniao_fechamento",
            args: {
              horario_confirmado: "Quarta-feira às 14h",
              resumo_necessidades: "Cliente quer ver como colocar fotos da loja",
            },
          },
        ],
        usage: { promptTokens: 40, completionTokens: 10, totalTokens: 50 },
      }),
      sendToolResults: vi.fn().mockResolvedValue({
        text: "Excelente! Reunião agendada para Quarta-feira às 14h. Te chamo por aqui!",
        toolCalls: [],
        usage: { promptTokens: 30, completionTokens: 15, totalTokens: 45 },
      }),
    });

    const req = new Request("http://localhost/api/agent/process", {
      method: "POST",
      headers: { "content-type": "application/json", "x-test-agent-id": "7" },
      body: JSON.stringify({
        instanceName: "inst-a",
        remoteJid: REMOTE_JID,
        text: "Combinado, quarta às 14h fica ótimo!",
        isTestMode: true,
      }),
    });

    const response = await POST(req as never);
    const json = await response.json();

    expect(json.success).toBe(true);
    expect(json.ai_responded).toBe(true);
    expect(json.text).toContain("Reunião agendada para Quarta-feira às 14h");
  });

  it("suprime loop de URA com 0 chamadas à IA e registra AGENT_URA_LOOP_PAUSED", async () => {
    state.startAiChat.mockClear();

    const req = new Request("http://localhost/api/agent/process", {
      method: "POST",
      headers: { "content-type": "application/json", "x-test-agent-id": "7" },
      body: JSON.stringify({
        instanceName: "inst-a",
        remoteJid: REMOTE_JID,
        text: "Não entendemos sua mensagem. Digite uma opção válida:\n*1* - Recepção\n*2* - Comercial\nSeu ID: 88210",
        isTestMode: true,
        testHistory: [
          { role: "agent", content: "Oi! Posso mostrar uma prévia do site da clínica?" },
          {
            role: "user",
            content: "Seja bem-vindo! Escolha uma das seguintes opções:\n1 - Recepção\n2 - Comercial\nSeu ID: 11002",
          },
          { role: "agent", content: "Consegue encaminhar para o responsável?" },
        ],
      }),
    });

    const response = await POST(req as never);
    const json = await response.json();

    expect(json.success).toBe(true);
    expect(json.ai_responded).toBe(false);
    expect(json.suppressed).toBe("ura_loop_detected");
    expect(json.reason).toBe("ura_or_auto_reply_repeated");
    expect(state.startAiChat).not.toHaveBeenCalled();
    expect(webhookEvents()).toContain("AGENT_URA_LOOP_PAUSED");
  });

  it("marca closingAutoPaused em testStateUpdate após despedida sem pergunta depois de recusa", async () => {
    state.startAiChat.mockResolvedValue({
      provider: "gemini",
      modelUsed: () => "gemini-test",
      sendUser: vi.fn().mockResolvedValue({
        text: "Compreendo perfeitamente! Respeito totalmente sua decisão e não incomodaremos mais. Muito sucesso para vocês!",
        toolCalls: [],
        usage: { promptTokens: 25, completionTokens: 22, totalTokens: 47 },
      }),
      sendToolResults: vi.fn(),
    });

    const req = new Request("http://localhost/api/agent/process", {
      method: "POST",
      headers: { "content-type": "application/json", "x-test-agent-id": "7" },
      body: JSON.stringify({
        instanceName: "inst-a",
        remoteJid: REMOTE_JID,
        text: "Não tenho interesse no momento, obrigado.",
        isTestMode: true,
      }),
    });

    const response = await POST(req as never);
    const json = await response.json();

    expect(json.success).toBe(true);
    expect(json.ai_responded).toBe(true);
    expect(json.testStateUpdate?.closingAutoPaused).toBe(true);
    expect(json.testStateUpdate?.closingAutoPauseReason).toBe("explicit_closing");
  });

  it("não marca closingAutoPaused quando lead diz 'ainda não temos site' ou IA faz pergunta", async () => {
    state.startAiChat.mockResolvedValue({
      provider: "gemini",
      modelUsed: () => "gemini-test",
      sendUser: vi.fn().mockResolvedValue({
        text: "Combinado! Vou montar uma prévia gratuita para vocês. Posso enviar por aqui ainda hoje?",
        toolCalls: [],
        usage: { promptTokens: 22, completionTokens: 18, totalTokens: 40 },
      }),
      sendToolResults: vi.fn(),
    });

    const req = new Request("http://localhost/api/agent/process", {
      method: "POST",
      headers: { "content-type": "application/json", "x-test-agent-id": "7" },
      body: JSON.stringify({
        instanceName: "inst-a",
        remoteJid: REMOTE_JID,
        text: "Ainda não temos site",
        isTestMode: true,
      }),
    });

    const response = await POST(req as never);
    const json = await response.json();

    expect(json.success).toBe(true);
    expect(json.ai_responded).toBe(true);
    expect(json.testStateUpdate?.closingAutoPaused).toBe(false);
    expect(json.testStateUpdate?.closingAutoPauseReason).toBeNull();
  });

  describe("blindagem contra resposta JSON estruturada (baidu/ernie e modelos preview)", () => {
    const ernieJsonReply = JSON.stringify({
      greeting: "Oi! Tudo bem? Aqui é a Sarah, da equipe do Salomão.",
      contextual_hook:
        "Vi as avaliações de vocês e os comentários positivos sobre o pão francês e o atendimento — parabéns! O site da padaria está no ar e com anúncios ativos, o que é ótimo. Posso enviar uma nova proposta visual e funcional para você dar uma olhadinha? Leva menos de 2 minutos para ler.",
      cta: "Posso enviar a proposta agora?",
    });

    it("Sandbox converte resposta JSON da baidu/ernie em balões humanos limpos e injeta regra anti-JSON no prompt", async () => {
      state.rows.agent_settings = agentConfig({ humanize_messages: true, split_intensity: 3 });
      state.startAiChat.mockResolvedValue({
        provider: "openrouter",
        modelUsed: () => "baidu/ernie-5.5-flash-preview:free",
        sendUser: vi.fn().mockResolvedValue({
          text: ernieJsonReply,
          toolCalls: [],
          usage: { promptTokens: 120, completionTokens: 90, totalTokens: 210 },
        }),
        sendToolResults: vi.fn(),
      });

      const response = await POST(sandboxRequest("7", { text: "oi" }) as never);
      const json = await response.json();

      expect(response.status).toBe(200);
      expect(json.success).toBe(true);
      expect(json.ai_responded).toBe(true);
      expect(json.text).not.toContain("{");
      expect(json.text).not.toContain("}");
      expect(json.text).not.toContain('"greeting"');
      expect(json.text).not.toContain('"contextual_hook"');
      expect(json.text).not.toContain('"cta"');
      expect(Array.isArray(json.chunks)).toBe(true);
      expect(json.chunks.length).toBeGreaterThanOrEqual(3);
      expect(json.chunks[0]).toBe("Oi! Tudo bem? Aqui é a Sarah, da equipe do Salomão.");
      expect(json.chunks[json.chunks.length - 1]).toBe("Posso enviar a proposta agora?");
      expect(
        Array.isArray(json.logs) &&
          json.logs.some((entry: { content?: string }) => String(entry?.content || "").includes("[Sanitizer]")),
      ).toBe(true);

      const startOpts = state.startAiChat.mock.calls[0]?.[0] as { systemInstruction?: string } | undefined;
      expect(startOpts?.systemInstruction).toContain("PROIBIDO responder em formato JSON");
    });

    it("Produção WhatsApp envia somente balões limpos quando o modelo responde JSON estruturado", async () => {
      state.rows.agent_settings = agentConfig({ humanize_messages: true, split_intensity: 3 });
      state.startAiChat.mockResolvedValue({
        provider: "openrouter",
        modelUsed: () => "baidu/ernie-5.5-flash-preview:free",
        sendUser: vi.fn().mockResolvedValue({
          text: ernieJsonReply,
          toolCalls: [],
          usage: { promptTokens: 120, completionTokens: 90, totalTokens: 210 },
        }),
        sendToolResults: vi.fn(),
      });

      const req = new Request("http://localhost/api/agent/process", {
        method: "POST",
        headers: { "content-type": "application/json", "x-test-agent-id": "7" },
        body: JSON.stringify({ instanceName: "inst-a", remoteJid: REMOTE_JID, text: "oi", isTestMode: false }),
      });
      const response = await POST(req as never);
      const json = await response.json();

      expect(json).toMatchObject({ success: true, ai_responded: true });
      expect(state.sendMessage).toHaveBeenCalled();
      const sentTexts = state.sendMessage.mock.calls.map((c) => String(c[1] || ""));
      expect(sentTexts[0]).toBe("Oi! Tudo bem? Aqui é a Sarah, da equipe do Salomão.");
      expect(sentTexts[sentTexts.length - 1]).toBe("Posso enviar a proposta agora?");
      for (const sent of sentTexts) {
        expect(sent).not.toContain("{");
        expect(sent).not.toContain("}");
        expect(sent).not.toContain('"greeting"');
        expect(sent).not.toContain('"cta"');
      }
    });

    it("Suprime tool-call JSON alucinada antes do envio e registra AGENT_STRUCTURED_PAYLOAD", async () => {
      state.startAiChat.mockResolvedValue({
        provider: "openrouter",
        modelUsed: () => "baidu/ernie-5.5-flash-preview:free",
        sendUser: vi.fn().mockResolvedValue({
          text: '{"name": "solicitar_previa_site", "arguments": {"empresa": "Padaria Centro"}}',
          toolCalls: [],
          usage: { promptTokens: 50, completionTokens: 25, totalTokens: 75 },
        }),
        sendToolResults: vi.fn(),
      });

      const req = new Request("http://localhost/api/agent/process", {
        method: "POST",
        headers: { "content-type": "application/json", "x-test-agent-id": "7" },
        body: JSON.stringify({ instanceName: "inst-a", remoteJid: REMOTE_JID, text: "oi", isTestMode: false }),
      });
      const response = await POST(req as never);

      expect(await response.json()).toEqual({
        success: true,
        ai_responded: false,
        suppressed: "structured_payload",
      });
      expect(webhookEvents()).toContain("AGENT_STRUCTURED_PAYLOAD");
      expect(state.sendMessage).not.toHaveBeenCalled();
      expect(state.sendMedia).not.toHaveBeenCalled();
    });
  });
});
