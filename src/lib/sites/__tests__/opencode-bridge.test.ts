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
import {
  clearOpenCodeBridgeSession,
  executeOpenCodeBridgeChat,
  FAST_PROFILE_STREAM_CONNECT_TIMEOUT_MS,
  FREE_FALLBACK_STREAM_CONNECT_TIMEOUT_MS,
  FREE_PRIMARY_STREAM_CONNECT_TIMEOUT_MS,
  getOpenCodeBridgeJobActivity,
  getOpenCodeBridgeSessionSummary,
  isFreeModelRef,
  stripImagesFromMessagesForTextOnlyModel,
} from "../opencode-bridge";
import {
  isModelUnavailable,
  markModelTemporaryCooldown,
  rankFreeModelsFromCatalogs,
  recordModelFailure,
  resetSmartRouterHealth,
  scoreFreeModelCandidate,
} from "@/lib/ai-smart-free-router";
import { invalidateNvidiaModelsCache, seedNvidiaModelsCache } from "@/lib/nvidia-model-discovery";
import {
  invalidateOpenRouterModelsCache,
  isNonChatOpenRouterModel,
  listAvailableOpenRouterModels,
  seedOpenRouterModelsCache,
} from "@/lib/openrouter-model-discovery";
import { POST as chatCompletionsPost } from "@/app/api/internal/opencode-ai/v1/chat/completions/route";
import { GET as modelsGet } from "@/app/api/internal/opencode-ai/v1/models/route";
import { GET as statusGet } from "@/app/api/internal/opencode-ai/v1/status/route";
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
    invalidateNvidiaModelsCache();
    invalidateOpenRouterModelsCache();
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

    it("mantém continuidade free->free sem retrabalho com sticky session e higienização cross-model", async () => {
      process.env.INTERNAL_SECRET = "bridge-test-secret";
      mockGetAiKeys.mockResolvedValue(
        makeKeys({
          openrouter: "sk-or-test-1",
          openrouterKeys: ["sk-or-test-1"],
          nvidia: "nvapi-test-1",
          nvidiaAccounts: [{ id: "nv1", label: "NV1", apiKey: "nvapi-test-1" }],
        }),
      );

      seedOpenRouterModelsCache([]);
      seedNvidiaModelsCache([
        {
          id: "nvidia/nemotron-3.5-super-vl-120b-a12b",
          name: "Nemotron 3.5 Super VL 120B",
          contextLength: 131_072,
          supportsTools: true,
          supportsVision: true,
          supportsStructuredOutputs: true,
          inputModalities: ["text", "image"],
          isFreeEndpoint: true,
          available: true,
        },
      ]);

      const token = signOpenCodeBridgeToken({
        jobId: "job-cont-1",
        clientId: "tenant-1",
        models: {
          build: "openrouter:meta/muse-ember-1.1:free",
          repair: "nvidia:nvidia/nemotron-3.5-super-vl-120b-a12b",
          small: "nvidia:nvidia/nemotron-3.5-super-vl-120b-a12b",
        },
      });

      let openRouterCalls = 0;
      const nvidiaPayloads: Array<Record<string, unknown>> = [];

      globalThis.fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        const body = JSON.parse(String(init?.body || "{}")) as Record<string, unknown>;
        if (url.includes("openrouter.ai")) {
          openRouterCalls += 1;
          return new Response(
            JSON.stringify({
              error: {
                message:
                  "This model is unavailable for free. The paid version is available now - use this slug instead: meta/muse-ember-1.1",
              },
            }),
            { status: 400 },
          );
        }
        nvidiaPayloads.push(body);
        return Response.json({
          id: `chatcmpl-nv-${nvidiaPayloads.length}`,
          choices: [{ finish_reason: "stop", message: { role: "assistant", content: "OK" } }],
        });
      }) as typeof fetch;

      // Turno 1: modelo gratuito escolhido saiu do free -> migra automaticamente para VLM gratuito saudável e limpa campos de raciocínio
      const turn1Req = new NextRequest(
        "http://127.0.0.1:3000/api/internal/opencode-ai/v1/chat/completions",
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({
            model: "painel-sdr/build",
            tools: [{ type: "function", function: { name: "write", parameters: {} } }],
            messages: [
              { role: "user", content: "Crie seção hero" },
              {
                role: "assistant",
                content: [{ type: "thinking", text: "raciocínio antigo" }, { type: "text", text: "passo 1" }],
                reasoning_content: "pensamento proprietário",
                reasoning_details: [{ type: "reasoning.text" }],
                thought_signature: "sig-xyz",
              },
              { role: "user", content: "Agora crie serviços" },
            ],
          }),
        },
      );

      const turn1Res = await chatCompletionsPost(turn1Req);
      expect(turn1Res.status).toBe(200);
      expect(turn1Res.headers.get("X-Painel-Model")).toBe(
        "nvidia:nvidia/nemotron-3.5-super-vl-120b-a12b",
      );
      expect(openRouterCalls).toBe(1);
      expect(nvidiaPayloads).toHaveLength(1);

      const sanitizedAssistant = (nvidiaPayloads[0].messages as Array<Record<string, unknown>>)[1];
      expect(sanitizedAssistant.reasoning_content).toBeUndefined();
      expect(sanitizedAssistant.reasoning_details).toBeUndefined();
      expect(sanitizedAssistant.thought_signature).toBeUndefined();
      expect(sanitizedAssistant.content).toEqual([{ type: "text", text: "passo 1" }]);

      // Turno 2 no mesmo jobId: usa sticky model direto, sem repetir chamada ao OpenRouter morto
      const turn2Req = new NextRequest(
        "http://127.0.0.1:3000/api/internal/opencode-ai/v1/chat/completions",
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({
            model: "painel-sdr/build",
            tools: [{ type: "function", function: { name: "write", parameters: {} } }],
            messages: [{ role: "user", content: "Finalize footer" }],
          }),
        },
      );

      const turn2Res = await chatCompletionsPost(turn2Req);
      expect(turn2Res.status).toBe(200);
      expect(openRouterCalls).toBe(1);
      expect(nvidiaPayloads).toHaveLength(2);

      const summary = getOpenCodeBridgeSessionSummary("job-cont-1:build");
      expect(summary?.failoverCount).toBe(1);
      expect(summary?.requestedModelRef).toBe("openrouter:meta/muse-ember-1.1:free");
      expect(summary?.activeModelRef).toBe("nvidia:nvidia/nemotron-3.5-super-vl-120b-a12b");
      clearOpenCodeBridgeSession("job-cont-1:build");
      expect(getOpenCodeBridgeSessionSummary("job-cont-1:build")).toBeNull();
    });

    it("nunca rebaixa modelo pago pinado para gratuito mesmo com allowFreeEmergencyFallback=true", async () => {
      mockGetAiKeys.mockResolvedValue(
        makeKeys({
          openrouter: "sk-or-test-1",
          openrouterKeys: ["sk-or-test-1"],
          nvidia: "nvapi-test-1",
          nvidiaAccounts: [{ id: "nv1", label: "NV1", apiKey: "nvapi-test-1" }],
        }),
      );
      seedNvidiaModelsCache([
        {
          id: "nvidia/nemotron-3.5-super-vl-120b-a12b",
          name: "Nemotron 3.5 Super VL 120B",
          contextLength: 131_072,
          supportsTools: true,
          supportsVision: true,
          supportsStructuredOutputs: true,
          inputModalities: ["text", "image"],
          isFreeEndpoint: true,
          available: true,
        },
      ]);

      expect(isFreeModelRef("openrouter:anthropic/claude-sonnet-4")).toBe(false);
      expect(isFreeModelRef("openrouter:meta/muse-ember-1.1:free")).toBe(true);
      expect(isFreeModelRef("nvidia:nvidia/nemotron-3.5-super-vl-120b-a12b")).toBe(true);
      expect(isFreeModelRef("auto:free")).toBe(true);
      expect(isFreeModelRef("combo:auto-free")).toBe(true);

      const calledUrls: string[] = [];
      globalThis.fetch = vi.fn(async (input: string | URL | Request) => {
        calledUrls.push(String(input));
        return new Response(JSON.stringify({ error: { message: "Overloaded" } }), { status: 503 });
      }) as typeof fetch;

      const res = await executeOpenCodeBridgeChat(
        { messages: [{ role: "user", content: "Olá" }] },
        {
          resolvedModelRef: "openrouter:anthropic/claude-sonnet-4",
          sessionKey: "paid-job:build",
          allowFreeEmergencyFallback: true,
          taskProfile: "site_builder",
        },
      );

      expect(res.ok).toBe(false);
      expect(calledUrls.every((u) => u.includes("openrouter.ai"))).toBe(true);
    });

    it("aborta stream SSE ocioso após OPENCODE_BRIDGE_STREAM_IDLE_MS sem hang eterno", async () => {
      process.env.OPENCODE_BRIDGE_STREAM_IDLE_MS = "60";
      mockGetAiKeys.mockResolvedValue(
        makeKeys({
          nvidia: "nvapi-test-1",
          nvidiaAccounts: [{ id: "nv1", label: "NV1", apiKey: "nvapi-test-1" }],
        }),
      );

      const stalledStream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(": ping\n\n"));
          // Fica ocioso propositalmente sem emitir novos chunks
        },
      });

      globalThis.fetch = vi.fn(
        async () =>
          new Response(stalledStream, {
            status: 200,
            headers: { "Content-Type": "text/event-stream" },
          }),
      ) as typeof fetch;

      const res = await executeOpenCodeBridgeChat(
        { stream: true, messages: [{ role: "user", content: "Stream" }] },
        {
          resolvedModelRef: "nvidia:z-ai/glm-5.3-flash",
          sessionKey: "idle-job:build",
        },
      );

      expect(res.ok).toBe(true);
      if (res.ok && res.stream) {
        await expect(readStreamText(res.body)).rejects.toThrow(/ocioso/i);
      }
      clearOpenCodeBridgeSession("idle-job:build");
    });

    it("não limpa cooldown ao abrir SSE se o stream travar no meio e evita reusar modelo sticky em cooldown", async () => {
      process.env.OPENCODE_BRIDGE_STREAM_IDLE_MS = "60";
      resetSmartRouterHealth();
      mockGetAiKeys.mockResolvedValue(
        makeKeys({
          nvidia: "nvapi-test-1",
          nvidiaAccounts: [{ id: "nv1", label: "NV1", apiKey: "nvapi-test-1" }],
          aiCombos: [
            {
              id: "combo-sticky",
              name: "Combo Sticky",
              models: [
                { modelRef: "nvidia:z-ai/glm-5.3-flash", enabled: true },
                { modelRef: "nvidia:minimaxai/minimax-m3.1-flash", enabled: true },
              ],
            },
          ],
        }),
      );

      let callNum = 0;
      const calledModels: string[] = [];
      globalThis.fetch = vi.fn(async (_url, init) => {
        callNum += 1;
        const body = JSON.parse(String(init?.body || "{}")) as { model?: string };
        calledModels.push(String(body.model || ""));
        if (callNum === 1) {
          const midStallStream = new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(
                new TextEncoder().encode('data: {"choices":[{"delta":{"content":"oi"}}]}\n\n'),
              );
              // Emite primeiro chunk válido e depois trava indefinidamente
            },
          });
          return new Response(midStallStream, {
            status: 200,
            headers: { "Content-Type": "text/event-stream" },
          });
        }
        return new Response(
          'data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n',
          { status: 200, headers: { "Content-Type": "text/event-stream" } },
        );
      }) as typeof fetch;

      try {
        const first = await executeOpenCodeBridgeChat(
          { stream: true, messages: [{ role: "user", content: "Stream" }] },
          {
            resolvedModelRef: "combo:combo-sticky",
            sessionKey: "sticky-cooldown-job:build",
          },
        );
        expect(first.ok).toBe(true);
        expect(isModelUnavailable("nvidia", "z-ai/glm-5.3-flash")).toBe(false);
        if (first.ok && first.stream) {
          await expect(readStreamText(first.body)).rejects.toThrow(/ocioso/i);
        }
        expect(isModelUnavailable("nvidia", "z-ai/glm-5.3-flash")).toBe(true);

        const second = await executeOpenCodeBridgeChat(
          { stream: true, messages: [{ role: "user", content: "Próximo turno" }] },
          {
            resolvedModelRef: "combo:combo-sticky",
            sessionKey: "sticky-cooldown-job:build",
          },
        );
        expect(second.ok).toBe(true);
        expect(second.modelUsed).toBe("nvidia:minimaxai/minimax-m3.1-flash");
        if (second.ok && second.stream) {
          await readStreamText(second.body);
        }
        expect(calledModels).toEqual(["z-ai/glm-5.3-flash", "minimaxai/minimax-m3.1-flash"]);
      } finally {
        clearOpenCodeBridgeSession("sticky-cooldown-job:build");
        resetSmartRouterHealth();
      }
    });

    it("faz failover imediato e aplica cooldown de 15 min para HTTP 400 DEGRADED function cannot be invoked na NVIDIA", async () => {
      resetSmartRouterHealth();
      mockGetAiKeys.mockResolvedValue(
        makeKeys({
          nvidia: "nvapi-key-1",
          nvidiaAccounts: [
            { id: "nv1", label: "NV1", apiKey: "nvapi-key-1" },
            { id: "nv2", label: "NV2", apiKey: "nvapi-key-2" },
          ],
          aiCombos: [
            {
              id: "combo-degraded",
              name: "Combo Degraded",
              models: [
                { modelRef: "nvidia:minimaxai/minimax-m3.1-flash", enabled: true },
                { modelRef: "nvidia:z-ai/glm-5.3-flash", enabled: true },
              ],
            },
          ],
        }),
      );

      const calledModels: string[] = [];
      globalThis.fetch = vi.fn(async (_url, init) => {
        const body = JSON.parse(String(init?.body || "{}")) as { model?: string };
        const model = String(body.model || "");
        calledModels.push(model);
        if (model === "minimaxai/minimax-m3.1-flash") {
          return new Response(
            JSON.stringify({
              status: 400,
              title: "Bad Request",
              detail: "Function id '948fe171-ce7a-4332-8bc0-5e14e90259f9': DEGRADED function cannot be invoked",
            }),
            { status: 400, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({
            id: "chatcmpl-ok",
            choices: [{ index: 0, message: { role: "assistant", content: "ok" } }],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }) as typeof fetch;

      try {
        const res = await executeOpenCodeBridgeChat(
          { messages: [{ role: "user", content: "Gerar site" }] },
          {
            resolvedModelRef: "combo:combo-degraded",
            sessionKey: "degraded-job:build",
          },
        );
        expect(res.ok).toBe(true);
        expect(res.modelUsed).toBe("nvidia:z-ai/glm-5.3-flash");
        // Não deve queimar a 2ª chave NVIDIA na mesma função degradada
        expect(calledModels).toEqual(["minimaxai/minimax-m3.1-flash", "z-ai/glm-5.3-flash"]);
        expect(isModelUnavailable("nvidia", "minimaxai/minimax-m3.1-flash")).toBe(true);
      } finally {
        clearOpenCodeBridgeSession("degraded-job:build");
        resetSmartRouterHealth();
      }
    });

    it("remove anexos de imagem automaticamente quando modelo explícito é somente texto (ex.: openrouter:z-ai/glm-5.3:free) sem quarentena falsa", async () => {
      mockGetAiKeys.mockResolvedValue(
        makeKeys({
          openrouter: "sk-or-text-only",
          openrouterKeys: ["sk-or-text-only"],
        }),
      );
      invalidateOpenRouterModelsCache();

      const seenPayloads: Array<Record<string, unknown>> = [];
      let callCount = 0;
      globalThis.fetch = vi.fn(async (_url, init) => {
        callCount += 1;
        const parsed = JSON.parse(String(init?.body || "{}")) as Record<string, unknown>;
        seenPayloads.push(parsed);
        if (callCount === 1) {
          return new Response(
            JSON.stringify({ error: { message: "No endpoints found that support image input" } }),
            { status: 400, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({
            id: "chatcmpl-text-ok",
            choices: [{ index: 0, message: { role: "assistant", content: "HTML gerado em modo texto" } }],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }) as typeof fetch;

      const res = await executeOpenCodeBridgeChat(
        {
          messages: [
            {
              role: "user",
              content: [
                { type: "text", text: "Crie o site da Vidraçaria" },
                { type: "image_url", image_url: { url: "data:image/jpeg;base64,AAAA" } },
              ],
            },
          ],
        },
        {
          resolvedModelRef: "openrouter:z-ai/glm-5.3:free",
          sessionKey: "text-only-job:build",
          allowFreeEmergencyFallback: true,
        },
      );

      expect(res.ok).toBe(true);
      expect(callCount).toBe(2);
      const retryMessages = seenPayloads[1]?.messages as Array<{ content: Array<{ type: string; text?: string }> }>;
      expect(retryMessages[0].content.some((p) => p.type === "image_url")).toBe(false);
      expect(retryMessages[0].content.some((p) => p.type === "text" && p.text?.includes("modo texto"))).toBe(true);

      const stripped = stripImagesFromMessagesForTextOnlyModel([
        { role: "user", content: [{ type: "text", text: "Oi" }, { type: "image_url", image_url: { url: "x" } }] },
      ]) as Array<{ content: Array<{ type: string }> }>;
      expect(stripped[0].content.every((p) => p.type === "text")).toBe(true);
      clearOpenCodeBridgeSession("text-only-job:build");
    });

    it("OpenRouter discovery filtra modelos não-chat (Lyria, ScaleDown CDM, aliases ~) e usa catálogo público se 1ª chave retornar 401", async () => {
      mockGetAiKeys.mockResolvedValue(
        makeKeys({
          openrouter: "sk-or-revoked",
          openrouterKeys: ["sk-or-revoked"],
        }),
      );
      invalidateOpenRouterModelsCache();

      expect(isNonChatOpenRouterModel({ id: "google/lyria-4", outputModalities: ["text", "audio"] })).toBe(true);
      expect(isNonChatOpenRouterModel({ id: "scaledown/toolcall:free", outputModalities: ["text"] })).toBe(true);
      expect(isNonChatOpenRouterModel({ id: "~z-ai/glm-latest:free", outputModalities: ["text"] })).toBe(true);
      expect(isNonChatOpenRouterModel({ id: "z-ai/glm-5.3:free", outputModalities: ["text"] })).toBe(false);
      expect(isNonChatOpenRouterModel({ id: "recursive/flint-v1.1:free", outputModalities: ["text"] })).toBe(false);
      expect(isNonChatOpenRouterModel({ id: "nvidia/nemotron-3.5-super-vl:free", outputModalities: ["text"] })).toBe(false);

      const authHeadersSeen: Array<string | null> = [];
      globalThis.fetch = vi.fn(async (_url, init) => {
        const headers = new Headers(init?.headers as HeadersInit | undefined);
        const auth = headers.get("authorization");
        authHeadersSeen.push(auth);
        if (auth) {
          return new Response(JSON.stringify({ error: { message: "Invalid API key" } }), { status: 401 });
        }
        return new Response(
          JSON.stringify({
            data: [
              { id: "z-ai/glm-5.3:free", name: "GLM 5.3 (free)", pricing: { prompt: "0", completion: "0" }, supported_parameters: ["tools"], architecture: { input_modalities: ["text"], output_modalities: ["text"] } },
              { id: "~z-ai/glm-latest:free", name: "GLM Latest", pricing: { prompt: "0", completion: "0" }, supported_parameters: ["tools"], architecture: { input_modalities: ["text"], output_modalities: ["text"] } },
              { id: "scaledown/toolcall:free", name: "Toolcall", pricing: { prompt: "0", completion: "0" }, supported_parameters: ["tools"], architecture: { input_modalities: ["text"], output_modalities: ["text"] } },
              { id: "google/lyria-4", name: "Lyria 4", pricing: { prompt: "0", completion: "0" }, supported_parameters: [], architecture: { input_modalities: ["text"], output_modalities: ["text", "audio"] } },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }) as typeof fetch;

      const models = await listAvailableOpenRouterModels(true);
      expect(authHeadersSeen).toEqual(["Bearer sk-or-revoked", null]);
      expect(models.map((m) => m.id)).toEqual(["z-ai/glm-5.3:free"]);
      invalidateOpenRouterModelsCache();
    });

    it("detecta DEGRADED function em metadata.raw.detail do OpenRouter, aplica cooldown e faz failover sem gastar a 2a chave", async () => {
      resetSmartRouterHealth();
      mockGetAiKeys.mockResolvedValue(
        makeKeys({
          openrouter: "sk-or-1",
          openrouterKeys: ["sk-or-1", "sk-or-2"],
          aiCombos: [
            {
              id: "combo-degraded-or",
              name: "Combo Degraded OR",
              models: [
                { modelRef: "openrouter:nvidia/nemotron-3-ultra-550b-a55b:free", enabled: true },
                { modelRef: "openrouter:nvidia/nemotron-3.5-super-vl:free", enabled: true },
              ],
            },
          ],
        }),
      );

      const calledModels: string[] = [];
      globalThis.fetch = vi.fn(async (_url, init) => {
        const body = JSON.parse(String(init?.body || "{}")) as { model?: string };
        calledModels.push(String(body.model || ""));
        if (body.model === "nvidia/nemotron-3-ultra-550b-a55b:free") {
          return new Response(
            JSON.stringify({
              error: {
                message: "Provider returned error",
                code: 400,
                metadata: {
                  raw: JSON.stringify({
                    status: 400,
                    title: "Bad Request",
                    detail: "Function id 'abc-123': DEGRADED function cannot be invoked",
                  }),
                },
              },
            }),
            { status: 400, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({
            id: "chatcmpl-ok",
            choices: [{ index: 0, message: { role: "assistant", content: "OK" }, finish_reason: "stop" }],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }) as typeof fetch;

      const res = await executeOpenCodeBridgeChat(
        { stream: false, messages: [{ role: "user", content: "Teste" }] },
        { resolvedModelRef: "combo:combo-degraded-or", sessionKey: "degraded-or:build" },
      );

      expect(res.ok).toBe(true);
      expect(res.modelRef).toBe("openrouter:nvidia/nemotron-3.5-super-vl:free");
      expect(calledModels).toEqual([
        "nvidia/nemotron-3-ultra-550b-a55b:free",
        "nvidia/nemotron-3.5-super-vl:free",
      ]);
      expect(isModelUnavailable("openrouter", "nvidia/nemotron-3-ultra-550b-a55b:free")).toBe(true);
      clearOpenCodeBridgeSession("degraded-or:build");
    });

    it("aplica cooldown ao detectar erro mid-stream SSE (ex.: content safety screening) sem marcar sucesso no done", async () => {
      process.env.OPENCODE_BRIDGE_STREAM_IDLE_MS = "60";
      resetSmartRouterHealth();
      mockGetAiKeys.mockResolvedValue(
        makeKeys({
          openrouter: "sk-or-1",
          openrouterKeys: ["sk-or-1"],
        }),
      );

      const midErrStream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(": OPENROUTER PROCESSING\n\n"));
          setTimeout(() => {
            controller.enqueue(
              new TextEncoder().encode(
                'data: {"error":{"code":400,"message":"Provider returned error","metadata":{"raw":"content safety screening is temporarily unavailable"}}}\n\n',
              ),
            );
            controller.close();
          }, 35);
        },
      });

      globalThis.fetch = vi.fn(
        async () =>
          new Response(midErrStream, {
            status: 200,
            headers: { "Content-Type": "text/event-stream" },
          }),
      ) as typeof fetch;

      const res = await executeOpenCodeBridgeChat(
        { stream: true, messages: [{ role: "user", content: "Teste mid-stream" }] },
        { resolvedModelRef: "openrouter:z-ai/glm-5.3:free", sessionKey: "mid-err:build" },
      );

      expect(res.ok).toBe(true);
      if (res.ok && res.stream) {
        const text = await readStreamText(res.body);
        expect(text).toContain("content safety screening");
      }
      expect(isModelUnavailable("openrouter", "z-ai/glm-5.3:free")).toBe(true);
      clearOpenCodeBridgeSession("mid-err:build");
    });

    it("auto:free não retorna HTTP 400 quando todos os modelos estão em cooldown temporário (fallback via includeCoolingDown)", async () => {
      resetSmartRouterHealth();
      mockGetAiKeys.mockResolvedValue(
        makeKeys({
          nvidia: "nvapi-cool-1",
          nvidiaAccounts: [{ id: "nv1", label: "NV1", apiKey: "nvapi-cool-1" }],
        }),
      );
      seedNvidiaModelsCache([
        {
          id: "nvidia/nemotron-3.5-super-vl-120b-a12b",
          name: "Nemotron 3.5 Super VL 120B",
          contextLength: 131_072,
          supportsTools: true,
          supportsVision: true,
          supportsStructuredOutputs: true,
          inputModalities: ["text", "image"],
          isFreeEndpoint: true,
          available: true,
        },
      ]);
      markModelTemporaryCooldown("nvidia", "nvidia/nemotron-3.5-super-vl-120b-a12b", 45_000);

      globalThis.fetch = vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              id: "chatcmpl-recover",
              choices: [{ index: 0, message: { role: "assistant", content: "OK" }, finish_reason: "stop" }],
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          ),
      ) as typeof fetch;

      const res = await executeOpenCodeBridgeChat(
        { stream: false, messages: [{ role: "user", content: "Recuperar" }] },
        { resolvedModelRef: "auto:free", sessionKey: "all-cool:build", taskProfile: "site_builder" },
      );

      expect(res.ok).toBe(true);
      expect(res.modelRef).toBe("nvidia:nvidia/nemotron-3.5-super-vl-120b-a12b");
      clearOpenCodeBridgeSession("all-cool:build");
    });

    it("desqualifica meta-router openrouter/free em site_builder e ordena probeFallbacks pelos mais saudáveis", async () => {
      resetSmartRouterHealth();
      expect(
        scoreFreeModelCandidate(
          {
            provider: "openrouter",
            rawId: "openrouter/free",
            name: "Free Models Router",
            contextLength: 200_000,
            supportsTools: true,
            inputModalities: ["text", "image"],
            outputModalities: ["text"],
          },
          { profile: "site_builder" },
        ),
      ).toBe(-1);

      mockGetAiKeys.mockResolvedValue(
        makeKeys({
          nvidia: "nvapi-sort-1",
          nvidiaAccounts: [{ id: "nv1", label: "NV1", apiKey: "nvapi-sort-1" }],
          aiCombos: [
            {
              id: "combo-probe-sort",
              name: "Combo Probe Sort",
              models: [
                { modelRef: "nvidia:stepfun-ai/step-5-preview", enabled: true },
                { modelRef: "nvidia:nvidia/nemotron-3.5-super-vl-120b-a12b", enabled: true },
              ],
            },
          ],
        }),
      );

      // step-5-preview falhou 3x seguidas; nemotron falhou só 1x -> probeFallbacks DEVE tentar nemotron primeiro!
      recordModelFailure("nvidia", "stepfun-ai/step-5-preview", { isTimeout: true, message: "timeout 1" });
      recordModelFailure("nvidia", "stepfun-ai/step-5-preview", { isTimeout: true, message: "timeout 2" });
      recordModelFailure("nvidia", "stepfun-ai/step-5-preview", { isTimeout: true, message: "timeout 3" });
      recordModelFailure("nvidia", "nvidia/nemotron-3.5-super-vl-120b-a12b", { isTimeout: true, message: "timeout 1" });

      const calledModels: string[] = [];
      globalThis.fetch = vi.fn(async (_url, init) => {
        const body = JSON.parse(String(init?.body || "{}")) as { model?: string };
        calledModels.push(String(body.model || ""));
        return new Response(
          JSON.stringify({
            id: "chatcmpl-sorted",
            choices: [{ index: 0, message: { role: "assistant", content: "OK" }, finish_reason: "stop" }],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }) as typeof fetch;

      const res = await executeOpenCodeBridgeChat(
        { stream: false, messages: [{ role: "user", content: "Ordem" }] },
        { resolvedModelRef: "combo:combo-probe-sort", sessionKey: "probe-sort:build" },
      );

      expect(res.ok).toBe(true);
      expect(calledModels).toEqual(["nvidia/nemotron-3.5-super-vl-120b-a12b"]);
      clearOpenCodeBridgeSession("probe-sort:build");
    });

    it("expoe timeouts menores para modelos gratuitos, status autenticado por jobId e switchReason original", async () => {
      resetSmartRouterHealth();
      process.env.INTERNAL_SECRET = "status-secret-123";

      expect(FREE_PRIMARY_STREAM_CONNECT_TIMEOUT_MS).toBe(45_000);
      expect(FREE_FALLBACK_STREAM_CONNECT_TIMEOUT_MS).toBe(30_000);
      expect(FAST_PROFILE_STREAM_CONNECT_TIMEOUT_MS).toBe(20_000);

      // Sem auth -> 401
      const unauth = await statusGet(
        new NextRequest("http://127.0.0.1:3000/api/internal/opencode-ai/v1/status"),
      );
      expect(unauth.status).toBe(401);

      mockGetAiKeys.mockResolvedValue(
        makeKeys({
          openrouter: "sk-or-1",
          openrouterKeys: ["sk-or-1"],
          aiCombos: [
            {
              id: "combo-reason",
              name: "Combo Reason",
              models: [
                { modelRef: "openrouter:z-ai/glm-5.3:free", enabled: true },
                { modelRef: "openrouter:nvidia/nemotron-3.5-super-vl:free", enabled: true },
                { modelRef: "openrouter:google/gemma-4-31b-it:free", enabled: true },
              ],
            },
          ],
        }),
      );

      let callNum = 0;
      globalThis.fetch = vi.fn(async (_url, init) => {
        callNum += 1;
        const body = JSON.parse(String(init?.body || "{}")) as { model?: string };
        if (callNum === 1 && body.model === "z-ai/glm-5.3:free") {
          return new Response(JSON.stringify({ error: { message: "Erro original do titular" } }), {
            status: 429,
          });
        }
        if (callNum === 2 && body.model === "nvidia/nemotron-3.5-super-vl:free") {
          return new Response(JSON.stringify({ error: { message: "Erro intermediario" } }), {
            status: 503,
          });
        }
        return new Response(
          JSON.stringify({
            id: "chatcmpl-reason-ok",
            choices: [{ index: 0, message: { role: "assistant", content: "OK" }, finish_reason: "stop" }],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }) as typeof fetch;

      const res = await executeOpenCodeBridgeChat(
        { stream: false, messages: [{ role: "user", content: "Teste reason" }] },
        { resolvedModelRef: "combo:combo-reason", sessionKey: "job-reason:build" },
      );
      expect(res.ok).toBe(true);
      const summary = getOpenCodeBridgeSessionSummary("job-reason:build");
      expect(summary?.switches[0]?.reason).toContain("Erro original do titular");

      const activity = getOpenCodeBridgeJobActivity("job-reason");
      expect(activity?.activeModelRef).toBe("openrouter:google/gemma-4-31b-it:free");

      // Token de outro job não pode ler activity de job-reason via query string
      const otherToken = signOpenCodeBridgeToken({
        jobId: "job-other",
        clientId: "client-other",
        models: { build: "gemini-2.5-pro", repair: "gemini-2.5-pro", small: "gemini-2.5-flash" },
      });
      const otherRes = await statusGet(
        new NextRequest("http://127.0.0.1:3000/api/internal/opencode-ai/v1/status?jobId=job-reason", {
          headers: { authorization: `Bearer ${otherToken}` },
        }),
      );
      expect(otherRes.status).toBe(200);
      const otherJson = (await otherRes.json()) as { ok: boolean; activity: unknown };
      expect(otherJson.activity).toBeNull();

      const sameToken = signOpenCodeBridgeToken({
        jobId: "job-reason",
        clientId: "client-1",
        models: { build: "gemini-2.5-pro", repair: "gemini-2.5-pro", small: "gemini-2.5-flash" },
      });
      const sameRes = await statusGet(
        new NextRequest("http://127.0.0.1:3000/api/internal/opencode-ai/v1/status", {
          headers: { authorization: `Bearer ${sameToken}` },
        }),
      );
      expect(sameRes.status).toBe(200);
      const sameJson = (await sameRes.json()) as {
        ok: boolean;
        activity: { activeModelRef?: string } | null;
      };
      expect(sameJson.activity?.activeModelRef).toBe("openrouter:google/gemma-4-31b-it:free");

      // interleaveByProvider não promove candidato NVIDIA com liveHealthDelta < 0 no 2º degrau
      resetSmartRouterHealth();
      seedOpenRouterModelsCache([
        {
          id: "nvidia/nemotron-3-ultra-550b-a55b:free",
          name: "Nemotron 3 Ultra",
          supportsTools: true,
          isFree: true,
          contextLength: 1_000_000,
          inputModalities: ["text"],
          outputModalities: ["text"],
        },
        {
          id: "nvidia/nemotron-3.5-super-vl:free",
          name: "Nemotron 3.5 Super VL",
          supportsTools: true,
          isFree: true,
          contextLength: 1_000_000,
          inputModalities: ["text", "image"],
          outputModalities: ["text"],
        },
      ]);
      seedNvidiaModelsCache([
        {
          id: "moonshotai/kimi-k3.1-pro",
          name: "Kimi K3.1 Pro",
          supportsTools: true,
          supportsStructuredOutputs: true,
          inputModalities: ["text", "image"],
          isFreeEndpoint: true,
          available: true,
          contextLength: 128_000,
          usageCount: 150_000,
        },
      ]);
      recordModelFailure("nvidia", "moonshotai/kimi-k3.1-pro", { message: "erro previo" });
      const ranked = await rankFreeModelsFromCatalogs({
        profile: "site_builder",
        requireTools: true,
        maxResults: 3,
        hasOpenRouter: true,
        hasNvidia: true,
        hasGateway: false,
      });
      expect(ranked[0]?.modelRef).toBe("openrouter:nvidia/nemotron-3.5-super-vl:free");
      expect(ranked[1]?.modelRef).toBe("openrouter:nvidia/nemotron-3-ultra-550b-a55b:free");
      clearOpenCodeBridgeSession("job-reason:build");
    });

    it("memoriza modelo text-only em runtime na 1a chave e evita retry 400 repetido nas chaves seguintes", async () => {
      resetSmartRouterHealth();
      invalidateOpenRouterModelsCache();
      mockGetAiKeys.mockResolvedValue(
        makeKeys({
          openrouter: "sk-or-a",
          openrouterKeys: ["sk-or-a", "sk-or-b"],
        }),
      );

      const seenHasImage: boolean[] = [];
      globalThis.fetch = vi.fn(async (_url, init) => {
        const body = JSON.parse(String(init?.body || "{}")) as {
          messages?: Array<{ content?: Array<{ type?: string }> }>;
        };
        const hasImg = Boolean(
          body.messages?.some((m) => Array.isArray(m.content) && m.content.some((p) => p.type === "image_url")),
        );
        seenHasImage.push(hasImg);
        if (hasImg) {
          return new Response(
            JSON.stringify({ error: { message: "No endpoints found that support image input" } }),
            { status: 400 },
          );
        }
        if (seenHasImage.length === 2) {
          return new Response(JSON.stringify({ error: { message: "rate limit" } }), { status: 429 });
        }
        return new Response(
          JSON.stringify({
            id: "chatcmpl-memo-ok",
            choices: [{ index: 0, message: { role: "assistant", content: "OK" }, finish_reason: "stop" }],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }) as typeof fetch;

      const res = await executeOpenCodeBridgeChat(
        {
          messages: [
            {
              role: "user",
              content: [
                { type: "text", text: "Teste memo" },
                { type: "image_url", image_url: { url: "data:image/jpeg;base64,AAAA" } },
              ],
            },
          ],
        },
        {
          resolvedModelRef: "openrouter:prime-intellect/intellect-4:free",
          sessionKey: "memo-text:build",
          allowFreeEmergencyFallback: false,
        },
      );
      expect(res.ok).toBe(true);
      // 1a chave: tenta imagem (400) -> remove e tenta texto (429). 2a chave: ja entra sem imagem!
      expect(seenHasImage).toEqual([true, false, false]);
      clearOpenCodeBridgeSession("memo-text:build");
    });
  });
});
