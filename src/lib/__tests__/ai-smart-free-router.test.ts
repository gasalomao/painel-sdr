// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AUTO_FREE_FAST_MODEL_REF,
  AUTO_FREE_MODEL_REF,
  areAllOpenRouterKeysFreeOnly,
  extractModelParameterBillions,
  hydrateSiteBuilderHealthFromDb,
  isModelQuarantined,
  rankFreeModelsFromCatalogs,
  recordModelFailure,
  recordModelSuccess,
  recordSiteBuilderOutcome,
  resetSmartRouterHealth,
  scoreFreeModelCandidate,
} from "@/lib/ai-smart-free-router";
import {
  invalidateOpenRouterModelsCache,
  seedOpenRouterModelsCache,
} from "@/lib/openrouter-model-discovery";
import {
  getCachedNvidiaModels,
  invalidateNvidiaModelsCache,
  seedNvidiaModelsCache,
} from "@/lib/nvidia-model-discovery";
import {
  invalidateGatewayModelsCache,
  seedGatewayModelsCache,
} from "@/lib/gateway-model-discovery";
import { generateText, parseModelRef, startAiChat, stitchTruncatedContinuation } from "@/lib/ai-provider";
import { resetGatewayCooldown } from "@/lib/gateway-cooldown";

const mockKeysState = vi.hoisted(() => ({
  keys: {
    gemini: null as string | null,
    openrouter: "sk-or-key-1" as string | null,
    openrouterKeys: ["sk-or-key-1", "sk-or-key-2", "sk-or-key-3"] as string[] | null,
    nvidia: "nvapi-key-1" as string | null,
    nvidiaAccounts: [{ id: "nv1", label: "NV Principal", apiKey: "nvapi-key-1" }] as Array<{
      id: string;
      label: string;
      apiKey: string;
    }> | null,
    gatewayBaseUrl: null as string | null,
    gatewayApiKey: null as string | null,
    gatewayFallbackModel: null as string | null,
    gatewayEndpoints: [] as Array<{ id: string; label: string; baseUrl: string; apiKey: string | null }>,
    aiCombos: [] as unknown[],
  },
}));

vi.mock("@/lib/ai-keys", () => ({
  getAiKeys: async () => mockKeysState.keys,
  invalidateAiKeysCache: () => {},
}));

vi.mock("@/lib/gateway-proxy-manager", () => ({
  ensureProxyRunning: async () => ({ running: false, installed: false }),
}));

const mockAppSettingsStore = vi.hoisted(() => new Map<string, string>());

vi.mock("@/lib/supabase_admin", () => ({
  supabaseAdmin: {
    from: (table: string) => {
      if (table !== "app_settings") {
        throw new Error(`Unexpected table ${table}`);
      }
      return {
        upsert: async (row: { key: string; value: string }) => {
          mockAppSettingsStore.set(row.key, row.value);
          return { data: row, error: null };
        },
        select: () => ({
          eq: (_col: string, key: string) => ({
            maybeSingle: async () => {
              const val = mockAppSettingsStore.get(key);
              return { data: val ? { value: val } : null, error: null };
            },
          }),
        }),
      };
    },
  },
}));

const realFetch = global.fetch;

beforeEach(() => {
  mockAppSettingsStore.clear();
  resetGatewayCooldown();
  resetSmartRouterHealth();
  invalidateOpenRouterModelsCache();
  invalidateNvidiaModelsCache();
  invalidateGatewayModelsCache();
  mockKeysState.keys = {
    gemini: null,
    openrouter: "sk-or-key-1",
    openrouterKeys: ["sk-or-key-1", "sk-or-key-2", "sk-or-key-3"],
    nvidia: "nvapi-key-1",
    nvidiaAccounts: [{ id: "nv1", label: "NV Principal", apiKey: "nvapi-key-1" }],
    gatewayBaseUrl: null,
    gatewayApiKey: null,
    gatewayFallbackModel: null,
    gatewayEndpoints: [],
    aiCombos: [],
  };
});

afterEach(() => {
  global.fetch = realFetch;
  resetGatewayCooldown();
  resetSmartRouterHealth();
});

describe("ai-smart-free-router — Pontuação Future-Proof & Perfis de Tarefa", () => {
  it("pontua automaticamente modelos inéditos futuros (MoE / densos / sem número) acima de modelos pequenos ou roleplay", () => {
    const nowSec = Math.floor(Date.now() / 1000);

    // Modelo fictício lançado hoje ("next-gen-labs/titan-480b-a45b:free")
    const brandNewFrontier = scoreFreeModelCandidate(
      {
        provider: "openrouter",
        rawId: "next-gen-labs/titan-480b-a45b:free",
        name: "Titan 480B A45B (free)",
        contextLength: 262_144,
        maxCompletionTokens: 32_768,
        created: nowSec - 3 * 86_400,
        supportsTools: true,
        supportsStructuredOutputs: true,
      },
      { profile: "agent", requireTools: true, nowSec },
    );

    // Modelo médio antigo sem tools
    const oldSmallNoTools = scoreFreeModelCandidate(
      {
        provider: "openrouter",
        rawId: "legacy/chat-8b:free",
        name: "Legacy Chat 8B",
        contextLength: 8_192,
        created: nowSec - 800 * 86_400,
        supportsTools: false,
      },
      { profile: "agent", requireTools: true, nowSec },
    );

    // Modelo 3B minúsculo (desqualificado para SDR)
    const tinyRejected = scoreFreeModelCandidate(
      {
        provider: "openrouter",
        rawId: "tiny/mini-3b-it:free",
        name: "Mini 3B",
        contextLength: 32_768,
        supportsTools: true,
      },
      { profile: "agent", requireTools: true, nowSec },
    );

    // Modelo roleplay/uncensored (fortemente penalizado)
    const roleplayFineTune = scoreFreeModelCandidate(
      {
        provider: "openrouter",
        rawId: "community/mythomax-roleplay-uncensored-70b:free",
        name: "MythoMax Roleplay Uncensored 70B",
        contextLength: 32_768,
        supportsTools: false,
      },
      { profile: "agent", requireTools: true, nowSec },
    );

    expect(extractModelParameterBillions("next-gen-labs/titan-480b-a45b:free")).toEqual({
      totalBillions: 480,
      activeBillions: 45,
    });
    expect(brandNewFrontier).toBeGreaterThanOrEqual(80);
    expect(brandNewFrontier).toBeGreaterThan(oldSmallNoTools);
    expect(brandNewFrontier).toBeGreaterThan(roleplayFineTune);
    expect(tinyRejected).toBe(-1);
  });

  it("no perfil 'fast' (avaliadores binários e resumos), prioriza modelo instruct rápido sobre modelo reasoning R1", () => {
    const fastInstruct = scoreFreeModelCandidate(
      {
        provider: "openrouter",
        rawId: "meta-llama/llama-3.3-70b-instruct:free",
        name: "Llama 3.3 70B Instruct",
        contextLength: 131_072,
        supportsTools: true,
        supportsReasoning: false,
      },
      { profile: "fast" },
    );

    const heavyReasoner = scoreFreeModelCandidate(
      {
        provider: "openrouter",
        rawId: "deepseek/deepseek-r1:free",
        name: "DeepSeek R1",
        contextLength: 131_072,
        supportsTools: false,
        supportsReasoning: true,
      },
      { profile: "fast" },
    );

    expect(fastInstruct).toBeGreaterThan(heavyReasoner + 20);
  });

  it("intercala provedores no ranking e promove automaticamente quem está mais rápido na telemetria ao vivo", async () => {
    seedOpenRouterModelsCache([
      {
        id: "qwen/qwen3-235b-a22b:free",
        name: "Qwen3 235B A22B",
        contextLength: 131_072,
        supportsTools: true,
        supportsStructuredOutputs: true,
        isFree: true,
        pricing: { prompt: "0", completion: "0" },
      },
      {
        id: "meta-llama/llama-3.3-70b-instruct:free",
        name: "Llama 3.3 70B Instruct",
        contextLength: 131_072,
        supportsTools: true,
        isFree: true,
        pricing: { prompt: "0", completion: "0" },
      },
    ]);
    seedNvidiaModelsCache([
      {
        id: "nvidia/nemotron-3.5-lightning-30b-a3b",
        name: "Nemotron 3.5 Lightning 30B",
        supportsTools: true,
        isFreeEndpoint: true,
        available: true,
        usageCount: 150_000,
        contextLength: 128_000,
      },
    ]);

    const initial = await rankFreeModelsFromCatalogs({
      profile: "agent",
      requireTools: true,
      hasOpenRouter: true,
      hasNvidia: true,
      maxResults: 3,
    });

    // 1º: melhor absoluto (OpenRouter Qwen 235B), 2º: intercalado de outro provedor (NVIDIA Free)
    expect(initial[0].modelRef).toBe("openrouter:qwen/qwen3-235b-a22b:free");
    expect(initial[1].modelRef).toBe("nvidia:nvidia/nemotron-3.5-lightning-30b-a3b");

    // Se Qwen 235B sofrer falha/vazio e Llama 70B responder em 900ms, Llama ultrapassa Qwen
    recordModelFailure("openrouter", "qwen/qwen3-235b-a22b:free", { isEmpty: true });
    recordModelSuccess("openrouter", "meta-llama/llama-3.3-70b-instruct:free", 900);

    const afterTelemetry = await rankFreeModelsFromCatalogs({
      profile: "agent",
      requireTools: true,
      hasOpenRouter: true,
      hasNvidia: false,
      maxResults: 2,
    });
    expect(afterTelemetry[0].modelRef).toBe("openrouter:meta-llama/llama-3.3-70b-instruct:free");
  });
});

describe("ai-provider + Smart Free Router — Soberania do Seletor, Quarentena e Interoperabilidade", () => {
  it("respeita 100% o modelo escolhido no seletor quando ele responde normalmente", async () => {
    seedOpenRouterModelsCache([
      {
        id: "future/super-500b:free",
        name: "Super 500B",
        contextLength: 262_144,
        supportsTools: true,
        isFree: true,
      },
    ]);

    const calledModels: string[] = [];
    global.fetch = vi.fn(async (_url: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body || "{}"));
      calledModels.push(String(body.model));
      return Response.json({
        choices: [{ message: { content: "Titular respondeu!" } }],
        usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 },
      });
    }) as typeof fetch;

    const res = await generateText({
      modelRef: "openrouter:meu-modelo/escolhido:free",
      prompt: "Oi",
    });

    expect(res.text).toBe("Titular respondeu!");
    expect(res.didFallback).toBe(false);
    expect(calledModels).toEqual(["meu-modelo/escolhido:free"]);
  });

  it("quando modelo :free fica indisponível ('unavailable for free'), NÃO queima as outras chaves e pula direto pro melhor :free vivo", async () => {
    seedOpenRouterModelsCache([
      {
        id: "novo-lab/frontier-250b-a25b:free",
        name: "Frontier 250B",
        contextLength: 131_072,
        supportsTools: true,
        isFree: true,
      },
    ]);

    const calls: Array<{ key: string; model: string }> = [];
    global.fetch = vi.fn(async (_url: unknown, init?: RequestInit) => {
      const headers = (init?.headers || {}) as Record<string, string>;
      const key = String(headers.Authorization || "").replace("Bearer ", "");
      const body = JSON.parse(String(init?.body || "{}"));
      calls.push({ key, model: String(body.model) });

      if (body.model === "velho/descontinuado:free") {
        return Response.json(
          { error: { message: "This model is unavailable for free. The paid version is available now." } },
          { status: 404 },
        );
      }
      return Response.json({
        choices: [{ message: { content: "Assumi pelo melhor modelo free novo!" } }],
        usage: { prompt_tokens: 12, completion_tokens: 6, total_tokens: 18 },
      });
    }) as typeof fetch;

    const res = await generateText({
      modelRef: "openrouter:velho/descontinuado:free",
      prompt: "Teste failover inteligente",
    });

    expect(res.text).toBe("Assumi pelo melhor modelo free novo!");
    expect(res.didFallback).toBe(true);
    expect(res.modelUsed).toBe("novo-lab/frontier-250b-a25b:free");
    // Tentou o modelo morto APENAS na 1ª chave (não desperdiçou chave 2 e chave 3!)
    expect(calls.filter((c) => c.model === "velho/descontinuado:free")).toHaveLength(1);
    expect(isModelQuarantined("openrouter", "velho/descontinuado:free")).toBe(true);
  });

  it("assume sessão com tools em outro provedor (OpenRouter -> NVIDIA Free) inclusive em sendToolResults sem repetir a tool", async () => {
    seedNvidiaModelsCache([
      {
        id: "deepseek-ai/deepseek-v4.1-flash",
        name: "DeepSeek V4.1 Flash",
        supportsTools: true,
        isFreeEndpoint: true,
        available: true,
        usageCount: 95_000,
        contextLength: 128_000,
      },
    ]);

    let step = 0;
    const historyModels: Array<{ url: string; model: string }> = [];
    global.fetch = vi.fn(async (input: unknown, init?: RequestInit) => {
      const url = String(input);
      const body = JSON.parse(String(init?.body || "{}"));
      historyModels.push({ url, model: String(body.model) });
      step++;

      // Passo 1: OpenRouter titular chama tool `check_availability`
      if (step === 1) {
        return Response.json({
          choices: [
            {
              message: {
                content: "",
                tool_calls: [
                  {
                    id: "call_1",
                    type: "function",
                    function: { name: "check_availability", arguments: JSON.stringify({ date: "2026-11-19" }) },
                  },
                ],
              },
            },
          ],
          usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 },
        });
      }

      // Passo 2: OpenRouter cai em todas as chaves durante sendToolResults
      if (url.includes("openrouter.ai")) {
        return Response.json({ error: { message: "Rate limit exceeded" } }, { status: 429 });
      }

      // Passo 3: NVIDIA Free Endpoint assume com o resultado da ferramenta já executada!
      const lastMsg = body.messages[body.messages.length - 1]?.content || "";
      expect(lastMsg).toContain("14:30");
      return Response.json({
        choices: [{ message: { content: "Temos horário livre amanhã às 14:30! Quer confirmar?" } }],
        usage: { prompt_tokens: 25, completion_tokens: 12, total_tokens: 37 },
      });
    }) as typeof fetch;

    const session = await startAiChat({
      modelRef: "openrouter:nvidia/nemotron-3-ultra-550b-a55b:free",
      systemInstruction: "Você é a Sarah SDR.",
      history: [],
      tools: [
        {
          name: "check_availability",
          description: "Checa agenda",
          parameters: { type: "OBJECT", properties: { date: { type: "STRING" } } },
        },
      ],
    });

    const firstTurn = await session.sendUser("Quais horários tem amanhã?");
    expect(firstTurn.toolCalls).toHaveLength(1);
    expect(firstTurn.toolCalls[0].name).toBe("check_availability");

    const finalTurn = await session.sendToolResults([
      { name: "check_availability", id: "call_1", response: { freeSlots: ["14:30", "16:00"] } },
    ]);

    expect(finalTurn.text).toContain("14:30");
    expect(session.provider).toBe("nvidia");
    expect(session.modelUsed()).toBe("deepseek-ai/deepseek-v4.1-flash");
  });

  it("degrada jsonMode / geminiResponseSchema automaticamente quando modelo :free rejeita response_format com HTTP 400", async () => {
    let attempts = 0;
    global.fetch = vi.fn(async (_url: unknown, init?: RequestInit) => {
      attempts++;
      const body = JSON.parse(String(init?.body || "{}"));
      if (body.response_format) {
        return Response.json(
          { error: { message: "response_format json_object is not supported by this model" } },
          { status: 400 },
        );
      }
      return Response.json({
        choices: [{ message: { content: '{"status":"qualificado"}' } }],
        usage: { prompt_tokens: 15, completion_tokens: 6, total_tokens: 21 },
      });
    }) as typeof fetch;

    const res = await generateText({
      modelRef: "openrouter:algum/free-sem-json-mode:free",
      prompt: "Classifique o lead",
      jsonMode: true,
      geminiResponseSchema: { type: "object", properties: { status: { type: "string" } } },
    });

    expect(attempts).toBe(2);
    expect(JSON.parse(res.text)).toEqual({ status: "qualificado" });
  });

  it("resgata chamada curta (maxOutputTokens=5) quando modelo reasoning devolve content vazio por truncamento de thinking", async () => {
    let attempts = 0;
    global.fetch = vi.fn(async (_url: unknown, init?: RequestInit) => {
      attempts++;
      const body = JSON.parse(String(init?.body || "{}"));
      if (body.max_tokens === 5) {
        return Response.json({
          choices: [{ finish_reason: "length", message: { content: "" } }],
          usage: {
            prompt_tokens: 30,
            completion_tokens: 5,
            total_tokens: 35,
            completion_tokens_details: { reasoning_tokens: 5 },
          },
        });
      }
      expect(body.max_tokens).toBe(384);
      expect(body.reasoning).toEqual({ effort: "minimal" });
      return Response.json({
        choices: [{ finish_reason: "stop", message: { content: "SIM" } }],
        usage: { prompt_tokens: 30, completion_tokens: 4, total_tokens: 34 },
      });
    }) as typeof fetch;

    const res = await generateText({
      modelRef: "openrouter:modelo/reasoning-obrigatorio:free",
      prompt: "Cumprido? (SIM/NAO):",
      maxOutputTokens: 5,
      reasoningMode: 0,
    });

    expect(attempts).toBe(2);
    expect(res.text).toBe("SIM");
    expect(res.usage.totalTokens).toBe(69);
  });

  it("suporta auto:free e auto:free-fast diretamente e memoriza chaves sem crédito para nunca repetir gpt-4o-mini pago", async () => {
    expect(parseModelRef(AUTO_FREE_MODEL_REF)).toEqual({ provider: "combo", model: "auto:free" });
    expect(parseModelRef(AUTO_FREE_FAST_MODEL_REF)).toEqual({ provider: "combo", model: "auto:free-fast" });

    seedGatewayModelsCache([
      {
        id: "claude-sonnet-4",
        name: "Claude Sonnet 4",
        supportsTools: true,
        endpointId: "gw1",
        endpointLabel: "Gateway Local",
      },
    ]);

    global.fetch = vi.fn(async (input: unknown) => {
      const u = String(input);
      if (u.includes("openrouter.ai")) {
        return Response.json(
          { error: { message: "Insufficient credits. This account never purchased credits." } },
          { status: 402 },
        );
      }
      return Response.json({ error: { message: "offline" } }, { status: 503 });
    }) as typeof fetch;

    await generateText({
      modelRef: "openrouter:openai/gpt-4o-mini",
      prompt: "oi",
      openrouterKeys: ["sk-free-1", "sk-free-2"],
      noGatewayFallback: true,
    }).catch(() => {});

    expect(areAllOpenRouterKeysFreeOnly(["sk-free-1", "sk-free-2"])).toBe(true);
  });

  it("mantém modelo de embeddings do RAG isolado (sem auto:free em /api/ai-models/embeddings)", async () => {
    const fs = await import("fs");
    const embRouteSource = fs.readFileSync("src/app/api/ai-models/embeddings/route.ts", "utf8");
    const ragSource = fs.readFileSync("src/lib/rag.ts", "utf8");
    expect(embRouteSource).not.toContain("auto:free");
    expect(ragSource).not.toContain("ai-smart-free-router");
  });

  it("continua automaticamente quando startAiChat sofre corte no meio da frase (finish_reason === length)", async () => {
    let calls = 0;
    global.fetch = vi.fn(async (_url: unknown, init?: RequestInit) => {
      calls++;
      const body = JSON.parse(String(init?.body || "{}"));
      if (calls === 1) {
        expect(body.max_tokens).toBe(320);
        return Response.json({
          choices: [
            {
              finish_reason: "length",
              message: { content: "Vocês já têm site ou atendem mais pelo Instagram e" },
            },
          ],
          usage: { prompt_tokens: 100, completion_tokens: 320, total_tokens: 420 },
        });
      }
      expect(body.max_tokens).toBeGreaterThanOrEqual(1024);
      expect(body.tools).toBeUndefined();
      return Response.json({
        choices: [
          {
            finish_reason: "stop",
            message: { content: "WhatsApp?" },
          },
        ],
        usage: { prompt_tokens: 140, completion_tokens: 5, total_tokens: 145 },
      });
    }) as typeof fetch;

    const session = await startAiChat({
      modelRef: "openrouter:baidu/ernie-5.5-flash-preview:free",
      systemInstruction: "Você é a Sarah.",
      history: [],
      tools: [{ name: "solicitar_previa_site", description: "Prévia", parameters: { type: "OBJECT", properties: {} } }],
      maxOutputTokens: 320,
      reasoningMode: 0,
      openrouterApiKey: "sk-or-test-key",
    });

    const turn = await session.sendUser("oi");
    expect(calls).toBe(2);
    expect(turn.text).toBe("Vocês já têm site ou atendem mais pelo Instagram e WhatsApp?");
    expect(turn.usage.totalTokens).toBe(565);
    expect(stitchTruncatedContinuation("atendem pelo Instagram e", "e WhatsApp?")).toBe("atendem pelo Instagram e WhatsApp?");
  });

  it("resgata resposta vazia quando reasoning consome 100% do max_tokens no startAiChat", async () => {
    let calls = 0;
    global.fetch = vi.fn(async (_url: unknown, init?: RequestInit) => {
      calls++;
      const body = JSON.parse(String(init?.body || "{}"));
      if (calls === 1) {
        return Response.json({
          choices: [{ finish_reason: "length", message: { content: "" } }],
          usage: { prompt_tokens: 90, completion_tokens: 320, total_tokens: 410 },
        });
      }
      expect(body.max_tokens).toBeGreaterThanOrEqual(1024);
      return Response.json({
        choices: [{ finish_reason: "stop", message: { content: "Oi! Tudo bem? Como posso ajudar?" } }],
        usage: { prompt_tokens: 90, completion_tokens: 12, total_tokens: 102 },
      });
    }) as typeof fetch;

    const session = await startAiChat({
      modelRef: "openrouter:baidu/ernie-5.5-flash-preview:free",
      systemInstruction: "Você é a Sarah.",
      history: [],
      tools: [],
      maxOutputTokens: 320,
      reasoningMode: 1,
      openrouterApiKey: "sk-or-test-key",
    });

    const turn = await session.sendUser("oi");
    expect(calls).toBe(2);
    expect(turn.text).toBe("Oi! Tudo bem? Como posso ajudar?");
  });

  it("invalida o cache NVIDIA imediatamente quando um modelo morre com 404 e promove candidatos Free com metadados ricos", async () => {
    seedNvidiaModelsCache([
      {
        id: "nvidia/modelo-antigo-rotacionado",
        name: "Modelo Antigo",
        supportsTools: true,
        isFreeEndpoint: true,
        available: true,
        contextLength: 128000,
      },
      {
        id: "thinkingmachines/inkling-2-mini",
        name: "Inkling 2 Mini",
        supportsTools: true,
        supportsStructuredOutputs: true,
        supportsReasoning: true,
        supportsVision: true,
        inputModalities: ["text", "image"],
        isFreeEndpoint: true,
        available: true,
        contextLength: 131072,
      },
    ]);
    expect(getCachedNvidiaModels()).toHaveLength(2);

    global.fetch = vi.fn(async (url: unknown, init?: RequestInit) => {
      const target = String(url);
      if (target.includes("integrate.api.nvidia.com/v1/chat/completions")) {
        const body = JSON.parse(String(init?.body || "{}"));
        if (body.model === "nvidia/modelo-antigo-rotacionado") {
          return new Response(
            JSON.stringify({ error: { message: "Model not found" } }),
            { status: 404 },
          );
        }
        return Response.json({
          choices: [{ finish_reason: "stop", message: { content: "Respondido pelo fallback NVIDIA" } }],
        });
      }
      if (target.includes("integrate.api.nvidia.com/v1/models")) {
        return Response.json({
          data: [
            {
              id: "thinkingmachines/inkling-2-mini",
              owned_by: "thinkingmachines",
              model_type: "vlm",
              context_window: 131072,
              supports_tools: true,
              supports_structured_output: true,
              supports_thinking: true,
              supported_endpoints: ["/v1/chat/completions"],
            },
          ],
        });
      }
      if (target.includes("api.ngc.nvidia.com")) {
        return Response.json({
          resultPageTotal: 1,
          results: [
            {
              groupValue: "ENDPOINT",
              resources: [
                {
                  name: "thinkingmachines/inkling-2-mini",
                  labels: [
                    { key: "nimType", values: ["Free Endpoint"] },
                    { key: "general", values: ["Multimodal", "Tool Use", "Reasoning"] },
                  ],
                  attributes: [{ key: "AVAILABLE", value: "false" }],
                },
              ],
            },
          ],
        });
      }
      return Response.json({ data: [] });
    }) as typeof fetch;

    const result = await generateText({
      model: "nvidia:nvidia/modelo-antigo-rotacionado",
      prompt: "Olá",
      systemInstruction: "Responda curto.",
    });

    expect(result.text).toContain("fallback NVIDIA");
    expect(isModelQuarantined("nvidia", "nvidia/modelo-antigo-rotacionado")).toBe(true);
    expect(getCachedNvidiaModels()).toEqual([]);

    const ranked = await rankFreeModelsFromCatalogs({
      profile: "agent",
      requireTools: true,
      hasOpenRouter: false,
      hasNvidia: true,
      hasGateway: false,
      allowLiveFetch: true,
    });
    expect(ranked.some((r) => r.modelRef === "nvidia:thinkingmachines/inkling-2-mini")).toBe(true);
    expect(ranked.find((r) => r.modelRef === "nvidia:thinkingmachines/inkling-2-mini")?.inputModalities).toEqual([
      "text",
      "image",
    ]);
  });

  it("perfil site_builder prioriza VLM + tools + porte grande e persiste histórico QA entre restarts", async () => {
    const nowSec = Math.floor(Date.now() / 1000);

    const vlmSiteScore = scoreFreeModelCandidate(
      {
        provider: "nvidia",
        rawId: "nvidia/nemotron-3.5-super-vl-120b-a12b",
        name: "Nemotron 3.5 Super VL 120B",
        contextLength: 131_072,
        supportsTools: true,
        inputModalities: ["text", "image"],
        outputModalities: ["text"],
        created: nowSec - 10 * 86_400,
      },
      { profile: "site_builder", requireTools: true, nowSec },
    );

    const smallTextScore = scoreFreeModelCandidate(
      {
        provider: "openrouter",
        rawId: "small-labs/mini-text-8b:free",
        name: "Mini Text 8B",
        contextLength: 16_384,
        supportsTools: true,
        inputModalities: ["text"],
        outputModalities: ["text"],
        created: nowSec - 10 * 86_400,
      },
      { profile: "site_builder", requireTools: true, nowSec },
    );

    expect(vlmSiteScore).toBeGreaterThan(smallTextScore + 40);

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
      {
        id: "qwen/qwen3-coder-480b-instruct",
        name: "Qwen3 Coder 480B",
        contextLength: 131_072,
        supportsTools: true,
        supportsVision: true,
        supportsStructuredOutputs: true,
        inputModalities: ["text", "image"],
        isFreeEndpoint: true,
        available: true,
      },
      {
        id: "meta/llama-4-maverick-17b-128e-instruct",
        name: "Llama 4 Maverick 17B",
        contextLength: 131_072,
        supportsTools: true,
        supportsVision: true,
        supportsStructuredOutputs: true,
        inputModalities: ["text", "image"],
        isFreeEndpoint: true,
        available: true,
      },
    ]);

    await recordSiteBuilderOutcome("nvidia:nvidia/nemotron-3.5-super-vl-120b-a12b", {
      ok: true,
      qaScore: 94,
      latencyMs: 2500,
      persist: true,
    });
    await recordSiteBuilderOutcome("nvidia:qwen/qwen3-coder-480b-instruct", {
      ok: false,
      reason: "timeout stream SSE",
      persist: true,
    });

    expect(mockAppSettingsStore.has("site_builder_model_health_v1")).toBe(true);

    // Simula reinício do processo limpando memória e reidratando do banco
    resetSmartRouterHealth();
    await hydrateSiteBuilderHealthFromDb(true);

    const ranked = await rankFreeModelsFromCatalogs({
      profile: "site_builder",
      requireTools: true,
      hasOpenRouter: false,
      hasNvidia: true,
      hasGateway: false,
    });

    expect(ranked[0]?.modelRef).toBe("nvidia:nvidia/nemotron-3.5-super-vl-120b-a12b");
    expect(ranked[0]?.liveHealthDelta).toBeGreaterThan(ranked[1]?.liveHealthDelta ?? -999);
  });

  it("NVIDIA mode=0 envia enable_thinking=false, degrada se rejeitado com 400 e resgata reasoning_content vazio", async () => {
    const { applyReasoning } = await import("@/lib/ai-provider");
    const nvBody: Record<string, unknown> = {};
    applyReasoning(nvBody, 0, "nvidia", "nvidia/nemotron-3.5-lightning-30b-a3b");
    expect(nvBody.chat_template_kwargs).toEqual({ enable_thinking: false });

    const seenPayloads: Array<Record<string, unknown>> = [];
    global.fetch = vi.fn(async (_url: unknown, init?: RequestInit) => {
      const payload = JSON.parse(String(init?.body || "{}")) as Record<string, unknown>;
      seenPayloads.push(payload);
      if (seenPayloads.length === 1) {
        return new Response(
          JSON.stringify({ error: { message: "Extra inputs are not permitted: chat_template_kwargs" } }),
          { status: 400 },
        );
      }
      if (seenPayloads.length === 2) {
        return Response.json({
          choices: [{ finish_reason: "length", message: { content: "", reasoning_content: "Analisando resposta..." } }],
          usage: { prompt_tokens: 40, completion_tokens: 120, total_tokens: 160 },
        });
      }
      return Response.json({
        choices: [{ finish_reason: "stop", message: { content: "Boa tarde! Posso te mandar a prévia?" } }],
        usage: { prompt_tokens: 40, completion_tokens: 14, total_tokens: 54 },
      });
    }) as typeof fetch;

    const res = await generateText({
      modelRef: "nvidia:nvidia/nemotron-3.5-lightning-30b-a3b",
      prompt: "Sugira 1 resposta curta",
      maxOutputTokens: 320,
      reasoningMode: 0,
      noGatewayFallback: true,
    });

    expect(seenPayloads).toHaveLength(3);
    expect(seenPayloads[0].chat_template_kwargs).toEqual({ enable_thinking: false });
    expect(seenPayloads[1].chat_template_kwargs).toBeUndefined();
    expect(seenPayloads[2].max_tokens).toBeGreaterThanOrEqual(1024);
    expect(res.text).toBe("Boa tarde! Posso te mandar a prévia?");
  });

  it("timeout via TimeoutError coloca modelo travado em cooldown e pula nas próximas chamadas, mas abort manual do caller não", async () => {
    const { isModelUnavailable } = await import("@/lib/ai-smart-free-router");
    seedNvidiaModelsCache([
      {
        id: "z-ai/glm-5.3-flash",
        name: "GLM 5.3 Flash",
        supportsTools: true,
        isFreeEndpoint: true,
        available: true,
        contextLength: 128000,
      },
      {
        id: "nvidia/nemotron-3.5-super-vl-120b-a12b",
        name: "Nemotron 3.5 Super VL",
        supportsTools: true,
        isFreeEndpoint: true,
        available: true,
        contextLength: 128000,
      },
    ]);

    const timeoutController = new AbortController();
    global.fetch = vi.fn(async (_url: unknown, init?: RequestInit) => {
      const payload = JSON.parse(String(init?.body || "{}")) as Record<string, unknown>;
      if (payload.model === "z-ai/glm-5.3-flash") {
        const timeoutErr = new DOMException("The operation was aborted due to timeout", "TimeoutError");
        timeoutController.abort(timeoutErr);
        throw timeoutErr;
      }
      return Response.json({
        choices: [{ finish_reason: "stop", message: { content: "SUPERVL-OK" } }],
        usage: { prompt_tokens: 20, completion_tokens: 5, total_tokens: 25 },
      });
    }) as typeof fetch;

    await expect(
      generateText({
        modelRef: "nvidia:z-ai/glm-5.3-flash",
        prompt: "Teste timeout",
        signal: timeoutController.signal,
        noGatewayFallback: true,
      }),
    ).rejects.toThrow(/timeout/i);

    expect(isModelUnavailable("nvidia", "z-ai/glm-5.3-flash")).toBe(true);

    const ranked = await rankFreeModelsFromCatalogs({
      profile: "fast",
      hasOpenRouter: false,
      hasNvidia: true,
      hasGateway: false,
    });
    expect(ranked.some((r) => r.modelRef === "nvidia:z-ai/glm-5.3-flash")).toBe(false);
    expect(ranked[0]?.modelRef).toBe("nvidia:nvidia/nemotron-3.5-super-vl-120b-a12b");

    // Cancelamento explícito pelo caller não deve culpar modelo saudável nem subir escada
    const callerController = new AbortController();
    global.fetch = vi.fn(async () => {
      const cancelErr = new DOMException("User cancelled", "AbortError");
      callerController.abort(cancelErr);
      throw cancelErr;
    }) as typeof fetch;

    await expect(
      generateText({
        modelRef: "nvidia:nvidia/nemotron-3.5-super-vl-120b-a12b",
        prompt: "Cancelado pelo usuário",
        taskProfile: "fast",
        signal: callerController.signal,
      }),
    ).rejects.toThrow(/cancelled/i);
    expect(isModelUnavailable("nvidia", "nvidia/nemotron-3.5-super-vl-120b-a12b")).toBe(false);
  });

  it("perfil site_builder desqualifica modelos mini (< 6B ativos, ex.: Flint 2.5B e Lightning 3B)", () => {
    const flintParsed = extractModelParameterBillions(
      "recursive/flint-v1.1:free",
      "Recursive: Flint 1.1",
      "Flint 1.1 is an open-weight mixture-of-experts model from Recursive, with about 2.5B active parameters out of 39.8B total.",
    );
    expect(flintParsed).toEqual({ totalBillions: 39.8, activeBillions: 2.5 });

    const lightningParsed = extractModelParameterBillions(
      "nvidia/nemotron-3.5-lightning:free",
      "NVIDIA: Nemotron 3.5 Lightning",
      "NVIDIA Nemotron 3.5 Lightning is an open mixture-of-experts model from NVIDIA, with 3B active parameters out of 30B total.",
    );
    expect(lightningParsed).toEqual({ totalBillions: 30, activeBillions: 3 });

    const flintSiteScore = scoreFreeModelCandidate(
      {
        provider: "openrouter",
        rawId: "recursive/flint-v1.1:free",
        name: "Recursive: Flint 1.1",
        description: "with about 2.5B active parameters out of 39.8B total",
        contextLength: 262_000,
        supportsTools: true,
      },
      { profile: "site_builder", requireTools: true },
    );
    expect(flintSiteScore).toBe(-1);

    const lightningSiteScore = scoreFreeModelCandidate(
      {
        provider: "openrouter",
        rawId: "nvidia/nemotron-3.5-lightning:free",
        name: "NVIDIA: Nemotron 3.5 Lightning",
        description: "with 3B active parameters out of 30B total",
        contextLength: 1_000_000,
        supportsTools: true,
      },
      { profile: "site_builder", requireTools: true },
    );
    expect(lightningSiteScore).toBe(-1);

    const boltScore = scoreFreeModelCandidate(
      {
        provider: "nvidia",
        rawId: "nvidia/nemotron-3.5-bolt-e4b",
        name: "Nemotron 3.5 Bolt E4B",
        contextLength: 131_072,
        supportsTools: true,
      },
      { profile: "site_builder", requireTools: true },
    );
    expect(boltScore).toBe(-1);

    const xsScore = scoreFreeModelCandidate(
      {
        provider: "nvidia",
        rawId: "poolside/laguna-xs-2.1",
        name: "Laguna XS 2.1",
        contextLength: 131_072,
        supportsTools: true,
      },
      { profile: "site_builder", requireTools: true },
    );
    expect(xsScore).toBe(-1);

    const calibrationScore = scoreFreeModelCandidate(
      {
        provider: "nvidia",
        rawId: "nvidia/ising-calibration-1.5-31b",
        name: "ising-calibration-1.5-31b (NVIDIA)",
        contextLength: 32_768,
        supportsTools: true,
      },
      { profile: "site_builder", requireTools: true },
    );
    expect(calibrationScore).toBe(-1);

    const superVlScore = scoreFreeModelCandidate(
      {
        provider: "openrouter",
        rawId: "nvidia/nemotron-3.5-super-vl:free",
        name: "NVIDIA: Nemotron 3.5 Super VL",
        description: "with 12B active parameters out of 120B total",
        contextLength: 1_000_000,
        supportsTools: true,
        inputModalities: ["text", "image"],
      },
      { profile: "site_builder", requireTools: true },
    );
    expect(superVlScore).toBeGreaterThanOrEqual(70);
  });
});

