import { describe, it, expect, vi, beforeEach } from "vitest";
import {
  listAvailableNvidiaModels,
  invalidateNvidiaModelsCache,
  normalizeNvidiaModelKey,
} from "../nvidia-model-discovery";
import { recordModelFailure } from "../ai-smart-free-router";
import * as aiKeysModule from "../ai-keys";

describe("nvidia-model-discovery", () => {
  beforeEach(() => {
    invalidateNvidiaModelsCache();
    vi.restoreAllMocks();
  });

  it("retorna lista vazia se chave NVIDIA não estiver configurada", async () => {
    vi.spyOn(aiKeysModule, "getAiKeys").mockResolvedValue({
      ...aiKeysModule.EMPTY_KEYS,
      gemini: "test",
      nvidia: null,
    });

    const models = await listAvailableNvidiaModels(true);
    expect(models).toEqual([]);
  });

  it("filtra embeddings e rerank e mapeia modelos de chat da NVIDIA", async () => {
    vi.spyOn(aiKeysModule, "getAiKeys").mockResolvedValue({
      ...aiKeysModule.EMPTY_KEYS,
      gemini: "test",
      nvidia: "nvapi-fake-key",
    });

    const fakeResponse = {
      data: [
        { id: "nvidia/llama-3.1-nemotron-70b-instruct", owned_by: "nvidia" },
        { id: "nvidia/nv-embedqa-e5-v5", owned_by: "nvidia" },
        { id: "nvidia/reranking-model", owned_by: "nvidia" },
        { id: "meta/llama-3.3-70b-instruct", owned_by: "meta" },
      ],
    };

    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => fakeResponse,
    });
    vi.stubGlobal("fetch", fetchMock);

    const models = await listAvailableNvidiaModels(true);

    expect(fetchMock).toHaveBeenCalled();
    const ids = models.map((m) => m.id);
    expect(ids).toContain("nvidia/llama-3.1-nemotron-70b-instruct");
    expect(ids).toContain("meta/llama-3.3-70b-instruct");
    expect(ids).not.toContain("nvidia/nv-embedqa-e5-v5");
    expect(ids).not.toContain("nvidia/reranking-model");
  });

  it("usa fallback quando fetch falha mas há chave configurada", async () => {
    vi.spyOn(aiKeysModule, "getAiKeys").mockResolvedValue({
      ...aiKeysModule.EMPTY_KEYS,
      gemini: "test",
      nvidia: "nvapi-fake-key",
    });

    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("Network offline")));

    const models = await listAvailableNvidiaModels(true);
    expect(models.length).toBeGreaterThan(0);
    expect(models.some((m) => m.id.includes("nemotron"))).toBe(true);
  });

  it("preserva modelos Free ativos em /v1/models mesmo com AVAILABLE=false no NGC e extrai visão/reasoning", async () => {
    vi.spyOn(aiKeysModule, "getAiKeys").mockResolvedValue({
      ...aiKeysModule.EMPTY_KEYS,
      nvidia: "nvapi-fake-key",
    });

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: unknown) => {
        const url = String(input);
        if (url.includes("integrate.api.nvidia.com/v1/models")) {
          return {
            ok: true,
            json: async () => ({
              data: [
                {
                  id: "nvidia/nemotron-3.5-super-vl-120b-a12b",
                  owned_by: "nvidia",
                  model_type: "vlm",
                  context_window: 262144,
                  supports_tools: true,
                  supports_structured_output: true,
                  supports_thinking: true,
                  supported_endpoints: ["/v1/chat/completions"],
                },
                {
                  id: "thinkingmachines/inkling-2-mini",
                  owned_by: "thinkingmachines",
                  supported_endpoints: ["/v1/chat/completions"],
                },
              ],
            }),
          };
        }
        return {
          ok: true,
          json: async () => ({
            resultPageTotal: 1,
            results: [
              {
                groupValue: "ENDPOINT",
                resources: [
                  {
                    name: "nvidia/nemotron-3.5-super-vl-120b-a12b",
                    displayName: "Nemotron 3.5 Super VL 120B",
                    labels: [
                      { key: "nimType", values: ["Free Endpoint"] },
                      { key: "general", values: ["Multimodal", "Tool Use", "Reasoning"] },
                    ],
                    attributes: [
                      { key: "AVAILABLE", value: "false" },
                      { key: "PREVIEW", value: "true" },
                      { key: "lastMonthApiInvocationCount", value: "42000" },
                    ],
                  },
                  {
                    name: "thinkingmachines/inkling-2-mini",
                    displayName: "Inkling 2 Mini",
                    labels: [
                      { key: "nimType", values: ["Free Endpoint"] },
                      { key: "usecase", values: ["Image-to-Text"] },
                    ],
                    attributes: [
                      { key: "AVAILABLE", value: "false" },
                      { key: "PREVIEW", value: "true" },
                    ],
                  },
                ],
              },
            ],
          }),
        };
      }) as unknown as typeof fetch,
    );

    const models = await listAvailableNvidiaModels(true);
    const byId = new Map(models.map((m) => [m.id, m]));

    const superVl = byId.get("nvidia/nemotron-3.5-super-vl-120b-a12b");
    expect(superVl).toBeDefined();
    expect(superVl?.available).toBe(true);
    expect(superVl?.isFreeEndpoint).toBe(true);
    expect(superVl?.supportsVision).toBe(true);
    expect(superVl?.supportsStructuredOutputs).toBe(true);
    expect(superVl?.supportsReasoning).toBe(true);
    expect(superVl?.contextLength).toBe(262144);

    const inkling = byId.get("thinkingmachines/inkling-2-mini");
    expect(inkling).toBeDefined();
    expect(inkling?.available).toBe(true);
    expect(inkling?.isFreeEndpoint).toBe(true);
    expect(inkling?.supportsVision).toBe(true);
    expect(inkling?.inputModalities).toEqual(["text", "image"]);
  });

  it("faz matching NGC tolerante a ponto/underscore sem alterar normalizeNvidiaModelKey", async () => {
    expect(normalizeNvidiaModelKey("moonshotai/kimi-k3.1-pro")).toBe("kimi-k3.1-pro");
    expect(normalizeNvidiaModelKey("z-ai/glm-5.3-flash")).toBe("glm-5.3-flash");

    vi.spyOn(aiKeysModule, "getAiKeys").mockResolvedValue({
      ...aiKeysModule.EMPTY_KEYS,
      nvidia: "nvapi-fake-key",
    });

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: unknown) => {
        const url = String(input);
        if (url.includes("integrate.api.nvidia.com/v1/models")) {
          return {
            ok: true,
            json: async () => ({
              data: [
                { id: "moonshotai/kimi-k3.1-pro", owned_by: "moonshotai" },
                { id: "z-ai/glm-5.3-flash", owned_by: "z-ai" },
              ],
            }),
          };
        }
        return {
          ok: true,
          json: async () => ({
            resultPageTotal: 1,
            results: [
              {
                groupValue: "ENDPOINT",
                resources: [
                  {
                    name: "moonshotai/kimi-k3_1-pro",
                    labels: [{ key: "nimType", values: ["Free Endpoint"] }],
                    attributes: [{ key: "PREVIEW", value: "true" }],
                  },
                  {
                    name: "z-ai/glm-5-3-flash",
                    labels: [{ key: "nimType", values: ["Free Endpoint"] }],
                    attributes: [{ key: "PREVIEW", value: "true" }],
                  },
                ],
              },
            ],
          }),
        };
      }) as unknown as typeof fetch,
    );

    const models = await listAvailableNvidiaModels(true);
    const byId = new Map(models.map((m) => [m.id, m]));
    expect(byId.get("moonshotai/kimi-k3.1-pro")?.isFreeEndpoint).toBe(true);
    expect(byId.get("z-ai/glm-5.3-flash")?.isFreeEndpoint).toBe(true);
    expect(byId.get("moonshotai/kimi-k3.1-pro")?.supportsVision).toBe(true);
    expect(byId.get("z-ai/glm-5.3-flash")?.supportsVision).toBe(true);
  });

  it("filtra endpoints não-chat (supported_endpoints /v1/decisions, PII, tradutor), pagina NGC e oculta modelo em quarentena", async () => {
    vi.spyOn(aiKeysModule, "getAiKeys").mockResolvedValue({
      ...aiKeysModule.EMPTY_KEYS,
      nvidia: "nvapi-fake-key",
    });

    recordModelFailure("nvidia", "nvidia/dead-404-model", { status: 404, message: "Not found" });

    const ngcPagesRequested: number[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: unknown) => {
        const url = String(input);
        if (url.includes("integrate.api.nvidia.com/v1/models")) {
          return {
            ok: true,
            json: async () => ({
              data: [
                { id: "perplexity-ai/pplx-decider-v1.3", supported_endpoints: ["/v1/decisions"] },
                { id: "fastino/gliner2-pii", owned_by: "fastino" },
                { id: "nvidia/riva-translate-4b-instruct-v1.1", owned_by: "nvidia" },
                { id: "nvidia/ai-synthetic-video-detector", owned_by: "nvidia" },
                { id: "nvidia/dead-404-model", owned_by: "nvidia", supported_endpoints: ["/v1/chat/completions"] },
                { id: "stepfun-ai/step-5-preview", owned_by: "stepfun-ai", supported_endpoints: ["/v1/chat/completions"] },
              ],
            }),
          };
        }
        const match = decodeURIComponent(url).match(/"page":(\d+)/);
        const page = match ? Number(match[1]) : 0;
        ngcPagesRequested.push(page);
        if (page === 0) {
          return {
            ok: true,
            json: async () => ({
              resultPageTotal: 2,
              results: [{ groupValue: "ENDPOINT", resources: [] }],
            }),
          };
        }
        return {
          ok: true,
          json: async () => ({
            resultPageTotal: 2,
            results: [
              {
                groupValue: "ENDPOINT",
                resources: [
                  {
                    name: "stepfun-ai/step-5-preview",
                    labels: [{ key: "nimType", values: ["Free Endpoint"] }],
                    attributes: [{ key: "AVAILABLE", value: "false" }],
                  },
                ],
              },
            ],
          }),
        };
      }) as unknown as typeof fetch,
    );

    const models = await listAvailableNvidiaModels(true);
    const ids = models.map((m) => m.id);

    expect(ngcPagesRequested).toEqual([0, 1]);
    expect(ids).toEqual(["stepfun-ai/step-5-preview"]);
    expect(models[0].isFreeEndpoint).toBe(true);
    expect(models[0].supportsVision).toBe(true);
  });
});
