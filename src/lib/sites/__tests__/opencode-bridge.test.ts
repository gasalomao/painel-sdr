// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { EMPTY_KEYS, type AiKeys } from "@/lib/ai-keys";
import { resetGatewayCooldown } from "@/lib/gateway-cooldown";

const mockGetAiKeys = vi.fn<() => Promise<AiKeys>>();
const mockResolveGatewayCreds = vi.fn();
const mockListEndpointsForModel = vi.fn();
const mockSupabaseFrom = vi.fn();

vi.mock("@/lib/ai-keys", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/ai-keys")>();
  return {
    ...actual,
    getAiKeys: () => mockGetAiKeys(),
  };
});

vi.mock("@/lib/ai-provider", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/ai-provider")>();
  return {
    ...actual,
    resolveGatewayCreds: (...args: unknown[]) => mockResolveGatewayCreds(...args),
  };
});

vi.mock("@/lib/gateway-model-discovery", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/gateway-model-discovery")>();
  return {
    ...actual,
    listEndpointsForModel: (...args: unknown[]) => mockListEndpointsForModel(...args),
  };
});

vi.mock("@/lib/supabase_admin", () => ({
  supabaseAdmin: {
    from: (...args: unknown[]) => mockSupabaseFrom(...args),
  },
}));

import {
  authenticateOpenCodeBridgeHeader,
  signOpenCodeBridgeToken,
  verifyOpenCodeBridgeToken,
} from "../opencode-bridge-auth";
import {
  formatAutonomousProviderLabel,
  isModelCompatibleWithOpenCode,
  resolveAutonomousPreviewModels,
  resolveInternalBridgeBaseUrl,
} from "../autonomous-models";
import { executeOpenCodeBridgeChat } from "../opencode-bridge";
import { POST as chatCompletionsPost } from "@/app/api/internal/opencode-ai/v1/chat/completions/route";
import { GET as modelsGet } from "@/app/api/internal/opencode-ai/v1/models/route";
import { proxy } from "@/proxy";

function makeKeys(overrides: Partial<AiKeys> = {}): AiKeys {
  return {
    ...EMPTY_KEYS,
    ...overrides,
  };
}

function mockWebsiteSettingsRow(value: Record<string, unknown> | null): void {
  mockSupabaseFrom.mockImplementation(() => ({
    select: () => ({
      eq: () => ({
        maybeSingle: async () => ({
          data: value ? { value } : null,
          error: null,
        }),
      }),
    }),
  }));
}

async function readStreamText(body: ReadableStream<Uint8Array>): Promise<string> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let output = "";
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    output += decoder.decode(value, { stream: true });
  }
  output += decoder.decode();
  return output;
}

describe("OpenCode Bridge Core", () => {
  const originalEnv = { ...process.env };
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    resetGatewayCooldown();
    vi.clearAllMocks();
    process.env = { ...originalEnv };
    delete process.env.INTERNAL_SECRET;
    delete process.env.AUTH_SECRET;
    delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    delete process.env.INTERNAL_APP_URL;
    delete process.env.OPENCODE_MODEL;
    delete process.env.PORT;
    delete process.env.GEMINI_API_KEY;
    delete process.env.NVIDIA_API_KEY;
    Object.assign(process.env, { NODE_ENV: "test" });

    mockGetAiKeys.mockResolvedValue(makeKeys());
    mockResolveGatewayCreds.mockResolvedValue({
      baseUrl: "",
      apiKey: null,
      fallbackModelRef: null,
    });
    mockListEndpointsForModel.mockResolvedValue([]);
    mockWebsiteSettingsRow(null);
  });

  afterEach(() => {
    process.env = { ...originalEnv };
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  describe("opencode-bridge-auth", () => {
    it("assina e valida token HMAC ocb1.<payload>.<hex>", () => {
      process.env.INTERNAL_SECRET = "test-internal-secret-123";
      const token = signOpenCodeBridgeToken({
        jobId: "job-1",
        clientId: "client-1",
        models: {
          build: "openrouter:anthropic/claude-sonnet-4",
          repair: "gemini-2.5-pro",
          small: "gemini-2.5-flash",
        },
      });

      expect(token.startsWith("ocb1.")).toBe(true);
      const parts = token.split(".");
      expect(parts).toHaveLength(3);
      expect(parts[2]).toMatch(/^[0-9a-f]{64}$/);

      const verified = verifyOpenCodeBridgeToken(token);
      expect(verified).not.toBeNull();
      expect(verified?.jobId).toBe("job-1");
      expect(verified?.clientId).toBe("client-1");
      expect(verified?.models.build).toBe("openrouter:anthropic/claude-sonnet-4");
      expect(verified?.exp).toBeGreaterThan(Date.now());
    });

    it("rejeita token adulterado, expirado ou com formato inválido", () => {
      process.env.AUTH_SECRET = "auth-secret-xyz";
      const valid = signOpenCodeBridgeToken({
        jobId: "job-2",
        clientId: "client-2",
        models: { build: "gemini-2.5-pro", repair: "gemini-2.5-pro", small: "gemini-2.5-flash" },
      });

      const parts = valid.split(".");
      const tamperedSig = `${parts[0]}.${parts[1]}.${"0".repeat(64)}`;
      expect(verifyOpenCodeBridgeToken(tamperedSig)).toBeNull();

      const tamperedPayload = `${parts[0]}.${Buffer.from('{"jobId":"hack","clientId":"c","models":{"build":"a","repair":"b","small":"c"},"exp":9999999999999}').toString("base64url")}.${parts[2]}`;
      expect(verifyOpenCodeBridgeToken(tamperedPayload)).toBeNull();

      const expired = signOpenCodeBridgeToken(
        {
          jobId: "job-exp",
          clientId: "client-2",
          models: { build: "gemini-2.5-pro", repair: "gemini-2.5-pro", small: "gemini-2.5-flash" },
        },
        -1000,
      );
      expect(verifyOpenCodeBridgeToken(expired)).toBeNull();
      expect(verifyOpenCodeBridgeToken("invalid-token")).toBeNull();
    });

    it("exige segredo explícito em produção e aceita fallback determinístico fora de produção", () => {
      Object.assign(process.env, { NODE_ENV: "production" });
      expect(() =>
        signOpenCodeBridgeToken({
          jobId: "job-prod",
          clientId: "client-prod",
          models: { build: "gemini-2.5-pro", repair: "gemini-2.5-pro", small: "gemini-2.5-flash" },
        }),
      ).toThrow();

      Object.assign(process.env, { NODE_ENV: "test" });
      const devToken = signOpenCodeBridgeToken({
        jobId: "job-dev",
        clientId: "client-dev",
        models: { build: "gemini-2.5-pro", repair: "gemini-2.5-pro", small: "gemini-2.5-flash" },
      });
      expect(verifyOpenCodeBridgeToken(devToken)?.jobId).toBe("job-dev");
    });

    it("autentica Bearer via token assinado ou INTERNAL_SECRET", () => {
      process.env.INTERNAL_SECRET = "super-secret-token";
      const token = signOpenCodeBridgeToken({
        jobId: "job-3",
        clientId: "client-3",
        models: { build: "gemini-2.5-pro", repair: "gemini-2.5-pro", small: "gemini-2.5-flash" },
      });

      const fromToken = authenticateOpenCodeBridgeHeader(`Bearer ${token}`);
      expect(fromToken.ok).toBe(true);
      if (fromToken.ok) {
        expect(fromToken.kind).toBe("bridge_token");
      }

      const fromSecret = authenticateOpenCodeBridgeHeader("Bearer super-secret-token");
      expect(fromSecret).toEqual({ ok: true, kind: "internal_secret" });

      expect(authenticateOpenCodeBridgeHeader("Bearer wrong")).toEqual({ ok: false });
      expect(authenticateOpenCodeBridgeHeader(null)).toEqual({ ok: false });
    });
  });

  describe("autonomous-models", () => {
    it("bloqueia gateway:deepseek-chat, gateway:deepseek-reasoner e ds_internal", () => {
      expect(isModelCompatibleWithOpenCode("gateway:deepseek-chat").ok).toBe(false);
      expect(isModelCompatibleWithOpenCode("gateway:deepseek-reasoner").ok).toBe(false);
      expect(isModelCompatibleWithOpenCode("ds_internal").ok).toBe(false);
      expect(isModelCompatibleWithOpenCode("gateway:ds_internal").ok).toBe(false);

      expect(isModelCompatibleWithOpenCode("openrouter:anthropic/claude-sonnet-4").ok).toBe(true);
      expect(isModelCompatibleWithOpenCode("openrouter:deepseek/deepseek-chat").ok).toBe(true);
      expect(isModelCompatibleWithOpenCode("gemini-2.5-pro").ok).toBe(true);
      expect(isModelCompatibleWithOpenCode("combo:principal").ok).toBe(true);
    });

    it("formata rótulo do provedor e resolve baseUrl interna", () => {
      expect(formatAutonomousProviderLabel("openrouter:anthropic/claude-sonnet-4")).toBe("OpenRouter");
      expect(formatAutonomousProviderLabel("gemini-2.5-pro")).toBe("Gemini");
      expect(formatAutonomousProviderLabel("nvidia:meta/llama-3.3-70b-instruct")).toBe("NVIDIA");
      expect(formatAutonomousProviderLabel("gateway:claude-sonnet-4")).toBe("Gateway");
      expect(formatAutonomousProviderLabel("combo:principal")).toBe("Combo");
      expect(formatAutonomousProviderLabel("9router/combo-principal")).toBe("9Router");

      process.env.PORT = "4123";
      expect(resolveInternalBridgeBaseUrl()).toBe(
        "http://127.0.0.1:4123/api/internal/opencode-ai/v1",
      );

      process.env.INTERNAL_APP_URL = "http://painel.internal:3000///";
      expect(resolveInternalBridgeBaseUrl()).toBe(
        "http://painel.internal:3000/api/internal/opencode-ai/v1",
      );
    });

    it("respeita ordem de prioridade completa e ignora OPENCODE_MODEL 9router/*", async () => {
      process.env.OPENCODE_MODEL = "9router/combo-principal";
      mockGetAiKeys.mockResolvedValue(
        makeKeys({
          openrouterKeys: ["sk-or-1"],
          gemini: "gem-key",
          defaultAiModel: "gateway:deepseek-chat",
        }),
      );

      // Como OPENCODE_MODEL começa com 9router/ e defaultAiModel é gateway:deepseek-chat, cai no 1o provedor (OpenRouter)
      const fallbackResolved = await resolveAutonomousPreviewModels({ websiteSettings: {} });
      expect(fallbackResolved.buildModelRef).toBe("openrouter:anthropic/claude-sonnet-4");
      expect(fallbackResolved.smallModelRef).not.toBe("9router/ag/gemini-3.7-flash-low");
      expect(fallbackResolved.compatible).toBe(true);

      // OPENCODE_MODEL válido (sem 9router/) tem prioridade sobre defaultAiModel
      process.env.OPENCODE_MODEL = "nvidia:meta/llama-3.3-70b-instruct";
      const envResolved = await resolveAutonomousPreviewModels({ websiteSettings: {} });
      expect(envResolved.buildModelRef).toBe("nvidia:meta/llama-3.3-70b-instruct");

      // websiteSettings vence OPENCODE_MODEL
      const wsResolved = await resolveAutonomousPreviewModels({
        websiteSettings: {
          autonomous_build_model: "gemini-2.5-pro",
          autonomous_repair_model: "openrouter:openai/gpt-4o",
        },
      });
      expect(wsResolved.buildModelRef).toBe("gemini-2.5-pro");
      expect(wsResolved.repairModelRef).toBe("openrouter:openai/gpt-4o");
      expect(wsResolved.smallModelRef).toBe("gemini-2.5-flash");

      // agentOptions vence websiteSettings
      const agentResolved = await resolveAutonomousPreviewModels({
        websiteSettings: { autonomous_build_model: "gemini-2.5-pro" },
        agentOptions: { site_preview_build_model: "combo:principal" },
      });
      expect(agentResolved.buildModelRef).toBe("combo:principal");
      expect(agentResolved.providerLabel).toBe("Combo");

      // override vence tudo e sinaliza compatible=false quando bloqueado
      const overrideBlocked = await resolveAutonomousPreviewModels({
        agentOptions: { site_preview_build_model: "combo:principal" },
        overrideBuildModel: "gateway:deepseek-chat",
      });
      expect(overrideBlocked.buildModelRef).toBe("gateway:deepseek-chat");
      expect(overrideBlocked.compatible).toBe(false);
      expect(overrideBlocked.reason).toBeTruthy();
    });

    it("lê website_settings direto do supabaseAdmin quando omitido (fail-soft)", async () => {
      mockWebsiteSettingsRow({ autonomous_build_model: "openrouter:google/gemini-2.5-pro" });
      const fromDb = await resolveAutonomousPreviewModels();
      expect(fromDb.buildModelRef).toBe("openrouter:google/gemini-2.5-pro");

      mockSupabaseFrom.mockImplementation(() => {
        throw new Error("DB offline");
      });
      mockGetAiKeys.mockResolvedValue(makeKeys({ gemini: "gem-1" }));
      const failSoft = await resolveAutonomousPreviewModels();
      expect(failSoft.buildModelRef).toBe("gemini-2.5-pro");
      expect(failSoft.smallModelRef).toBe("gemini-2.5-flash");
    });
  });

  describe("opencode-bridge execution & failover", () => {
    it("faz failover multi-key no OpenRouter e preserva mensagens multimodais/tools", async () => {
      mockGetAiKeys.mockResolvedValue(
        makeKeys({
          openrouterKeys: ["sk-or-rate-limited", "sk-or-healthy"],
        }),
      );

      const seenAuthHeaders: string[] = [];
      const seenPayloads: Array<Record<string, unknown>> = [];

      globalThis.fetch = vi.fn(async (_input, init) => {
        const headers = (init?.headers || {}) as Record<string, string>;
        seenAuthHeaders.push(headers.Authorization || "");
        const parsedBody = JSON.parse(String(init?.body || "{}")) as Record<string, unknown>;
        seenPayloads.push(parsedBody);

        if (headers.Authorization === "Bearer sk-or-rate-limited") {
          return new Response(
            JSON.stringify({ error: { message: "Rate limit exceeded" } }),
            { status: 429, headers: { "Content-Type": "application/json" } },
          );
        }

        return new Response(
          JSON.stringify({
            id: "chatcmpl-ok",
            object: "chat.completion",
            choices: [{ index: 0, message: { role: "assistant", content: "OK" }, finish_reason: "stop" }],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }) as typeof fetch;

      const messages = [
        {
          role: "user",
          content: [
            { type: "text", text: "Analise a imagem" },
            { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } },
          ],
        },
        {
          role: "assistant",
          content: null,
          tool_calls: [{ id: "tc_1", type: "function", function: { name: "read_file", arguments: "{}" } }],
        },
        { role: "tool", tool_call_id: "tc_1", content: "conteudo" },
      ];

      const result = await executeOpenCodeBridgeChat(
        {
          model: "painel-sdr/build",
          messages,
          tools: [{ type: "function", function: { name: "read_file", parameters: {} } }],
          tool_choice: "auto",
          temperature: 0.2,
          max_tokens: 4096,
          stream: false,
        },
        { resolvedModelRef: "openrouter:anthropic/claude-sonnet-4" },
      );

      expect(seenAuthHeaders).toEqual(["Bearer sk-or-rate-limited", "Bearer sk-or-healthy"]);
      expect(seenPayloads[1].model).toBe("anthropic/claude-sonnet-4");
      expect(seenPayloads[1].messages).toEqual(messages);
      expect(seenPayloads[1].tool_choice).toBe("auto");
      expect(seenPayloads[1].temperature).toBe(0.2);

      expect(result.ok).toBe(true);
      expect(result.stream).toBe(false);
      if (result.ok && !result.stream) {
        expect(result.provider).toBe("OpenRouter");
        expect(result.providerLabel).toBe("OpenRouter");
        expect(result.modelUsed).toBe("openrouter:anthropic/claude-sonnet-4");
        expect(result.headers["X-Painel-Provider"]).toBe("OpenRouter");
        expect(result.headers["X-Painel-Model"]).toBe("openrouter:anthropic/claude-sonnet-4");
        expect(result.json.id).toBe("chatcmpl-ok");
      }
    });

    it("faz passthrough de SSE, injeta stream_options e reenvia sem stream_options se HTTP 400", async () => {
      mockGetAiKeys.mockResolvedValue(
        makeKeys({
          gemini: "gem-key-123",
        }),
      );

      const bodiesSent: Array<Record<string, unknown>> = [];
      globalThis.fetch = vi.fn(async (_input, init) => {
        const body = JSON.parse(String(init?.body || "{}")) as Record<string, unknown>;
        bodiesSent.push(body);

        if (body.stream_options) {
          return new Response(
            JSON.stringify({ error: { message: "Unknown field: stream_options" } }),
            { status: 400, headers: { "Content-Type": "application/json" } },
          );
        }

        const encoder = new TextEncoder();
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"Oi"}}]}\n\n'));
            controller.enqueue(encoder.encode("data: [DONE]\n\n"));
            controller.close();
          },
        });

        return new Response(stream, {
          status: 200,
          headers: { "Content-Type": "text/event-stream" },
        });
      }) as typeof fetch;

      const result = await executeOpenCodeBridgeChat(
        {
          model: "painel-sdr/build",
          messages: [{ role: "user", content: "Olá" }],
          stream: true,
        },
        { resolvedModelRef: "gemini-2.5-pro" },
      );

      expect(bodiesSent).toHaveLength(2);
      expect(bodiesSent[0].stream_options).toEqual({ include_usage: true });
      expect(bodiesSent[1].stream_options).toBeUndefined();

      expect(result.ok).toBe(true);
      expect(result.stream).toBe(true);
      if (result.ok && result.stream) {
        expect(result.headers["Content-Type"]).toContain("text/event-stream");
        expect(result.headers["Cache-Control"]).toContain("no-cache");
        expect(result.headers["X-Painel-Provider"]).toBe("Gemini");
        expect(result.headers["X-Painel-Model"]).toBe("gemini-2.5-pro");
        expect(result.response).toBeInstanceOf(Response);
        const text = await readStreamText(result.body);
        expect(text).toContain('"content":"Oi"');
        expect(text).toContain("[DONE]");
      }
    });

    it("expande combo ignorando disabled/deepseek-* e faz failover de rede para próximo degrau", async () => {
      mockGetAiKeys.mockResolvedValue(
        makeKeys({
          openrouterKeys: ["sk-or-1"],
          gemini: "gem-ok",
          aiCombos: [
            {
              id: "site-combo",
              name: "Site Combo",
              models: [
                { modelRef: "gateway:deepseek-chat", enabled: true },
                { modelRef: "nvidia:meta/llama-3.3-70b-instruct", enabled: false },
                { modelRef: "openrouter:anthropic/claude-sonnet-4", enabled: true },
                { modelRef: "gemini-2.5-pro", enabled: true },
              ],
            },
          ],
        }),
      );

      const calledUrls: string[] = [];
      globalThis.fetch = vi.fn(async (input) => {
        const url = String(input);
        calledUrls.push(url);
        if (url.includes("openrouter.ai")) {
          throw new Error("ECONNRESET");
        }
        return new Response(
          JSON.stringify({
            id: "chatcmpl-gem",
            choices: [{ index: 0, message: { role: "assistant", content: "Recovered" } }],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }) as typeof fetch;

      const result = await executeOpenCodeBridgeChat(
        {
          messages: [{ role: "user", content: "Build" }],
          stream: false,
        },
        { resolvedModelRef: "combo:site-combo" },
      );

      expect(calledUrls).toEqual([
        "https://openrouter.ai/api/v1/chat/completions",
        "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions",
      ]);
      expect(result.ok).toBe(true);
      expect(result.stream).toBe(false);
      if (result.ok && !result.stream) {
        expect(result.provider).toBe("Gemini");
        expect(result.providerLabel).toBe("Gemini");
        expect(result.modelUsed).toBe("gemini-2.5-pro");
        expect(result.json.id).toBe("chatcmpl-gem");
      }
    });

    it("ignora endpoint ds_internal/deepseek-chat no gateway e usa endpoint válido + NVIDIA", async () => {
      mockGetAiKeys.mockResolvedValue(
        makeKeys({
          nvidiaAccounts: [{ id: "nv-1", label: "NV1", apiKey: "nvapi-key-1" }],
        }),
      );
      mockResolveGatewayCreds.mockResolvedValue({
        baseUrl: "http://127.0.0.1:3000/api/deepseek-chat/v1",
        apiKey: null,
        endpointId: "ds_internal",
        fallbackModelRef: null,
      });
      mockListEndpointsForModel.mockResolvedValue([
        {
          id: "ds_internal",
          label: "DeepSeek Web",
          baseUrl: "http://127.0.0.1:3000/api/deepseek-chat/v1",
          apiKey: null,
        },
        {
          id: "gw-cli",
          label: "CLIProxyAPI",
          baseUrl: "http://127.0.0.1:8317/v1/",
          apiKey: "gw-key",
        },
      ]);

      const calledUrls: string[] = [];
      globalThis.fetch = vi.fn(async (input) => {
        calledUrls.push(String(input));
        return new Response(
          JSON.stringify({
            id: "chatcmpl-gw",
            choices: [{ index: 0, message: { role: "assistant", content: "GW OK" } }],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }) as typeof fetch;

      const gwResult = await executeOpenCodeBridgeChat(
        { messages: [{ role: "user", content: "Hi" }] },
        { resolvedModelRef: "gateway:claude-sonnet-4" },
      );
      expect(calledUrls).toEqual(["http://127.0.0.1:8317/v1/chat/completions"]);
      expect(gwResult.stream).toBe(false);

      const nvResult = await executeOpenCodeBridgeChat(
        { messages: [{ role: "user", content: "Hi" }] },
        { resolvedModelRef: "nvidia:meta/llama-3.3-70b-instruct" },
      );
      expect(calledUrls).toEqual([
        "http://127.0.0.1:8317/v1/chat/completions",
        "https://integrate.api.nvidia.com/v1/chat/completions",
      ]);
      expect(nvResult.ok).toBe(true);
      expect(nvResult.stream).toBe(false);

      mockGetAiKeys.mockResolvedValue(makeKeys());
      const noKeyResult = await executeOpenCodeBridgeChat(
        { messages: [{ role: "user", content: "Hi" }] },
        { resolvedModelRef: "openrouter:anthropic/claude-sonnet-4" },
      );
      expect(noKeyResult.ok).toBe(false);
      expect(noKeyResult.status).toBe(503);
      if (!noKeyResult.ok) {
        expect(noKeyResult.error).toBeTruthy();
      }
    });
  });

  describe("API routes & proxy", () => {
    it("retorna 401 sem Authorization válido em /models e /chat/completions", async () => {
      const modelsReq = new NextRequest("http://127.0.0.1:3000/api/internal/opencode-ai/v1/models");
      const modelsRes = await modelsGet(modelsReq);
      expect(modelsRes.status).toBe(401);

      const chatReq = new NextRequest(
        "http://127.0.0.1:3000/api/internal/opencode-ai/v1/chat/completions",
        {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: "Bearer invalid" },
          body: JSON.stringify({ model: "painel-sdr/build", messages: [{ role: "user", content: "hi" }] }),
        },
      );
      const chatRes = await chatCompletionsPost(chatReq);
      expect(chatRes.status).toBe(401);
    });

    it("autentica /models e /chat/completions com token HMAC, mapeia aliases e bloqueia ds_internal/deepseek-chat com 400", async () => {
      process.env.INTERNAL_SECRET = "bridge-test-secret";
      mockGetAiKeys.mockResolvedValue(makeKeys({ gemini: "gem-route-key" }));

      globalThis.fetch = vi.fn(async () => {
        return new Response(
          JSON.stringify({
            id: "chatcmpl-route",
            choices: [{ index: 0, message: { role: "assistant", content: "Route OK" } }],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }) as typeof fetch;

      const token = signOpenCodeBridgeToken({
        jobId: "job-route",
        clientId: "client-route",
        models: {
          build: "gemini-2.5-pro",
          repair: "gemini-2.5-pro",
          small: "gemini-2.5-flash",
        },
      });

      const modelsReq = new NextRequest("http://127.0.0.1:3000/api/internal/opencode-ai/v1/models", {
        headers: { Authorization: `Bearer ${token}` },
      });
      const modelsRes = await modelsGet(modelsReq);
      expect(modelsRes.status).toBe(200);
      const modelsJson = (await modelsRes.json()) as { data: Array<{ id: string }> };
      expect(modelsJson.data.map((m) => m.id)).toEqual([
        "painel-sdr/build",
        "painel-sdr/repair",
        "painel-sdr/small",
      ]);

      const chatReq = new NextRequest(
        "http://127.0.0.1:3000/api/internal/opencode-ai/v1/chat/completions",
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({
            model: "painel-sdr/small",
            messages: [{ role: "user", content: "Resumo" }],
          }),
        },
      );
      const chatRes = await chatCompletionsPost(chatReq);
      expect(chatRes.status).toBe(200);
      expect(chatRes.headers.get("X-Painel-Provider")).toBe("Gemini");
      expect(chatRes.headers.get("X-Painel-Model")).toBe("gemini-2.5-flash");

      // INTERNAL_SECRET aceita modelo direto, mas bloqueia ds_internal / gateway:deepseek-chat com 400
      const blockedReq = new NextRequest(
        "http://127.0.0.1:3000/api/internal/opencode-ai/v1/chat/completions",
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: "Bearer bridge-test-secret",
          },
          body: JSON.stringify({
            model: "gateway:deepseek-chat",
            messages: [{ role: "user", content: "Olá" }],
          }),
        },
      );
      const blockedRes = await chatCompletionsPost(blockedReq);
      expect(blockedRes.status).toBe(400);
    });

    it("proxy.ts não bloqueia nem redireciona /api/internal/opencode-ai/*", async () => {
      const req = new NextRequest(
        "http://127.0.0.1:3000/api/internal/opencode-ai/v1/chat/completions",
        {
          method: "POST",
          headers: { Authorization: "Bearer ocb1.fake.sig" },
        },
      );
      const res = await proxy(req);
      expect(res.status).toBe(200);
      expect(res.headers.get("x-middleware-next")).toBe("1");
    });

    it("resolveInternalBridgeBaseUrl normaliza http://localhost e ::1 para 127.0.0.1 no Linux/Docker", () => {
      const prevUrl = process.env.INTERNAL_APP_URL;
      const prevPort = process.env.PORT;
      try {
        process.env.INTERNAL_APP_URL = "http://localhost:3000";
        expect(resolveInternalBridgeBaseUrl()).toBe("http://127.0.0.1:3000/api/internal/opencode-ai/v1");

        process.env.INTERNAL_APP_URL = "http://[::1]:3050/";
        expect(resolveInternalBridgeBaseUrl()).toBe("http://127.0.0.1:3050/api/internal/opencode-ai/v1");

        delete process.env.INTERNAL_APP_URL;
        process.env.PORT = "3000";
        expect(resolveInternalBridgeBaseUrl()).toBe("http://127.0.0.1:3000/api/internal/opencode-ai/v1");
      } finally {
        if (prevUrl === undefined) delete process.env.INTERNAL_APP_URL;
        else process.env.INTERNAL_APP_URL = prevUrl;
        if (prevPort === undefined) delete process.env.PORT;
        else process.env.PORT = prevPort;
      }
    });
  });
});
