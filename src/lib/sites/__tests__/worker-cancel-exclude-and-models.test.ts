// @vitest-environment node
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EMPTY_KEYS, type AiKeys } from "@/lib/ai-keys";
import { resetGatewayCooldown } from "@/lib/gateway-cooldown";
import { seedOpenRouterModelsCache } from "@/lib/openrouter-model-discovery";
import { seedNvidiaModelsCache } from "@/lib/nvidia-model-discovery";

const hoisted = vi.hoisted(() => ({
  getAiKeys: vi.fn<() => Promise<AiKeys>>(),
  requireClientId: vi.fn(),
  listAvailableOpenRouterModels: vi.fn(),
  listAvailableGatewayModels: vi.fn(),
  listAvailableNvidiaModels: vi.fn(),
  countActiveTokens: vi.fn(() => 0),
  scrapeGoogleMapsPlaceForKit: vi.fn(),
  runOpenCodeHeadless: vi.fn(),
  deployToVercel: vi.fn(),
  deleteVercelDeploymentAndProject: vi.fn(),
  inspectAutonomousSitePreview: vi.fn(),
  uploadPreviewZipArchive: vi.fn(),
  sendMessage: vi.fn(),
  enqueueScheduledPreviewDelivery: vi.fn(),
  isSitePreviewAllowedForLead: vi.fn(),
  guardTenantAiQuota: vi.fn(),
  isClientAdminCached: vi.fn(),
  logTokenUsage: vi.fn(),
  createTrackedPreviewUrl: vi.fn(),
  promoteLeadBySystemSignal: vi.fn(),
}));

vi.mock("@/lib/ai-keys", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/ai-keys")>();
  return {
    ...actual,
    getAiKeys: () => hoisted.getAiKeys(),
  };
});

vi.mock("@/lib/tenant", () => ({
  requireClientId: (...args: unknown[]) => hoisted.requireClientId(...args),
}));

vi.mock("@/lib/openrouter-model-discovery", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/openrouter-model-discovery")>();
  return {
    ...actual,
    listAvailableOpenRouterModels: (...args: unknown[]) => hoisted.listAvailableOpenRouterModels(...args),
  };
});

vi.mock("@/lib/gateway-model-discovery", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/gateway-model-discovery")>();
  return {
    ...actual,
    listAvailableGatewayModels: (...args: unknown[]) => hoisted.listAvailableGatewayModels(...args),
  };
});

vi.mock("@/lib/nvidia-model-discovery", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/nvidia-model-discovery")>();
  return {
    ...actual,
    listAvailableNvidiaModels: (...args: unknown[]) => hoisted.listAvailableNvidiaModels(...args),
  };
});

vi.mock("@/lib/deepseek-chat-manager", () => ({
  countActiveTokens: () => hoisted.countActiveTokens(),
}));

vi.mock("@/lib/lead-maps-kit", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/lead-maps-kit")>();
  return {
    ...actual,
    scrapeGoogleMapsPlaceForKit: (...args: unknown[]) => hoisted.scrapeGoogleMapsPlaceForKit(...args),
  };
});

vi.mock("@/lib/sites/opencode-runner", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/sites/opencode-runner")>();
  return {
    ...actual,
    runOpenCodeHeadless: (...args: unknown[]) => hoisted.runOpenCodeHeadless(...args),
  };
});

vi.mock("@/lib/sites/vercel-deployer", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/sites/vercel-deployer")>();
  return {
    ...actual,
    deployToVercel: (...args: unknown[]) => hoisted.deployToVercel(...args),
    deleteVercelDeploymentAndProject: (...args: unknown[]) => hoisted.deleteVercelDeploymentAndProject(...args),
  };
});

vi.mock("@/lib/sites/qa-inspector", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/sites/qa-inspector")>();
  return {
    ...actual,
    inspectAutonomousSitePreview: (...args: unknown[]) => hoisted.inspectAutonomousSitePreview(...args),
    inspectLocalHtmlGeometry: vi.fn(async () => []),
  };
});

vi.mock("@/lib/sites/preview-archive", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/sites/preview-archive")>();
  return {
    ...actual,
    uploadPreviewZipArchive: (...args: unknown[]) => hoisted.uploadPreviewZipArchive(...args),
  };
});

vi.mock("@/lib/channel", () => ({
  sendMessage: (...args: unknown[]) => hoisted.sendMessage(...args),
}));

vi.mock("@/lib/preview-delivery-queue", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/preview-delivery-queue")>();
  return {
    ...actual,
    enqueueScheduledPreviewDelivery: (...args: unknown[]) => hoisted.enqueueScheduledPreviewDelivery(...args),
  };
});

vi.mock("@/lib/sites/preview-policy", () => ({
  isSitePreviewAllowedForLead: (...args: unknown[]) => hoisted.isSitePreviewAllowedForLead(...args),
  resolveSitePreviewPolicyForLeads: vi.fn(async () => new Map()),
}));

vi.mock("@/lib/ai-quota-guard", () => ({
  guardTenantAiQuota: (...args: unknown[]) => hoisted.guardTenantAiQuota(...args),
}));

vi.mock("@/lib/saas-limits", () => ({
  isClientAdminCached: (...args: unknown[]) => hoisted.isClientAdminCached(...args),
}));

vi.mock("@/lib/token-usage", () => ({
  logTokenUsage: (...args: unknown[]) => hoisted.logTokenUsage(...args),
}));

vi.mock("@/lib/preview-tracking", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/preview-tracking")>();
  return {
    ...actual,
    createTrackedPreviewUrl: (...args: unknown[]) => hoisted.createTrackedPreviewUrl(...args),
  };
});

vi.mock("@/lib/organizer-realtime", () => ({
  promoteLeadBySystemSignal: (...args: unknown[]) => hoisted.promoteLeadBySystemSignal(...args),
}));

import type { supabaseAdmin } from "@/lib/supabase_admin";
import { GET as aiModelsGet, type UnifiedModel } from "@/app/api/ai-models/route";
import {
  isKnownBrokenOrTextOnlyAutonomousModel,
  isModelCompatibleWithOpenCode,
  resolveAutonomousPreviewModels,
} from "../autonomous-models";
import { executeOpenCodeBridgeChat } from "../opencode-bridge";
import { provisionLeadWorkspace } from "../workspace-provisioner";
import {
  correctSiteQuality,
  createQaBrowserSession,
  generateSiteWithAutoCorrection,
} from "../site-generation-loop";
import {
  cancelSitePreviewJob,
  deleteOrClearSitePreview,
  isJobRunStillActive,
  processSingleLeadPreview,
  retryOrRegenerateSitePreview,
} from "../autonomous-worker-engine";
import { patchLeadBusinessDetails, updatePreviewJobStage } from "../worker-telemetry";
import { PREVIEW_ZIP_BUCKET } from "../preview-archive";
import { PREVIEW_TRACK_PREFIX } from "@/lib/preview-tracking";

function makeKeys(overrides: Partial<AiKeys> = {}): AiKeys {
  return {
    ...EMPTY_KEYS,
    ...overrides,
  };
}

interface MockFilter {
  op: "eq" | "in" | "is" | "not" | "lt";
  col: string;
  val: unknown;
}

function createInMemorySupabase(init?: {
  leads?: Array<Record<string, unknown>>;
  appSettings?: Map<string, string>;
  scheduledDeliveries?: Array<Record<string, unknown>>;
  channelConnections?: Array<Record<string, unknown>>;
  agentSettings?: Array<Record<string, unknown>>;
  storageObjects?: Map<string, Buffer>;
}) {
  const state = {
    leads: init?.leads ?? [],
    appSettings: init?.appSettings ?? new Map<string, string>(),
    scheduledDeliveries: init?.scheduledDeliveries ?? [],
    channelConnections: init?.channelConnections ?? [],
    agentSettings: init?.agentSettings ?? [],
    storageObjects: init?.storageObjects ?? new Map<string, Buffer>(),
    removedStoragePaths: [] as string[],
    deletedAppSettingsKeys: [] as string[],
  };

  function applyFilters(rows: Array<Record<string, unknown>>, filters: MockFilter[]) {
    return rows.filter((row) =>
      filters.every((f) => {
        const val = row[f.col];
        if (f.op === "eq") return String(val ?? "") === String(f.val ?? "");
        if (f.op === "in" && Array.isArray(f.val)) {
          return f.val.map(String).includes(String(val ?? ""));
        }
        if (f.op === "is") return f.val === null ? val == null : val === f.val;
        if (f.op === "not") return f.val === null ? val != null : val !== f.val;
        if (f.op === "lt") return Number(val ?? 0) < Number(f.val);
        return true;
      })
    );
  }

  const client = {
    storage: {
      from(bucketName: string) {
        return {
          async list(prefix: string) {
            const fullPrefix = `${bucketName}/${prefix}/`;
            const items: Array<{ name: string }> = [];
            for (const key of state.storageObjects.keys()) {
              if (key.startsWith(fullPrefix)) {
                const rest = key.slice(fullPrefix.length);
                if (!rest.includes("/")) items.push({ name: rest });
              }
            }
            return { data: items, error: null };
          },
          async remove(paths: string[]) {
            for (const p of paths) {
              state.removedStoragePaths.push(p);
              state.storageObjects.delete(`${bucketName}/${p}`);
            }
            return { data: paths, error: null };
          },
        };
      },
    },
    from(table: string) {
      const filters: MockFilter[] = [];
      let updatePayload: Record<string, unknown> | null = null;
      let insertPayload: Record<string, unknown> | null = null;
      let upsertPayload: Record<string, unknown> | null = null;
      let isDelete = false;

      const exec = () => {
        if (table === "leads_extraidos") {
          const matched = applyFilters(state.leads, filters);
          if (isDelete) {
            const matchedSet = new Set(matched);
            state.leads = state.leads.filter((r) => !matchedSet.has(r));
            return { data: matched, error: null };
          }
          if (updatePayload) {
            for (const row of matched) {
              Object.assign(row, updatePayload);
            }
            return { data: matched[0] ?? null, error: null };
          }
          return { data: matched, error: null };
        }
        if (table === "app_settings") {
          if (upsertPayload) {
            state.appSettings.set(String(upsertPayload.key), String(upsertPayload.value ?? ""));
            return { data: upsertPayload, error: null };
          }
          const eqKey = filters.find((f) => f.op === "eq" && f.col === "key");
          if (isDelete && eqKey) {
            const k = String(eqKey.val);
            state.deletedAppSettingsKeys.push(k);
            state.appSettings.delete(k);
            return { data: null, error: null };
          }
          if (eqKey) {
            const val = state.appSettings.get(String(eqKey.val));
            return { data: val !== undefined ? { key: String(eqKey.val), value: val } : null, error: null };
          }
          return { data: null, error: null };
        }
        if (table === "scheduled_preview_deliveries") {
          const matched = applyFilters(state.scheduledDeliveries, filters);
          if (updatePayload) {
            for (const row of matched) {
              Object.assign(row, updatePayload);
            }
            return { data: matched, error: null };
          }
          return { data: matched, error: null };
        }
        if (table === "channel_connections") {
          return { data: applyFilters(state.channelConnections, filters), error: null };
        }
        if (table === "agent_settings") {
          return { data: applyFilters(state.agentSettings, filters), error: null };
        }
        if (table === "automation_logs" && insertPayload) {
          return { data: insertPayload, error: null };
        }
        return { data: null, error: null };
      };

      const chain = {
        select: () => chain,
        eq: (col: string, val: unknown) => {
          filters.push({ op: "eq", col, val });
          return chain;
        },
        in: (col: string, val: unknown) => {
          filters.push({ op: "in", col, val });
          return chain;
        },
        is: (col: string, val: unknown) => {
          filters.push({ op: "is", col, val });
          return chain;
        },
        not: (col: string, _op2: string, val: unknown) => {
          filters.push({ op: "not", col, val });
          return chain;
        },
        lt: (col: string, val: unknown) => {
          filters.push({ op: "lt", col, val });
          return chain;
        },
        order: () => chain,
        limit: () => chain,
        update: (payload: Record<string, unknown>) => {
          updatePayload = payload;
          return chain;
        },
        delete: () => {
          isDelete = true;
          return chain;
        },
        insert: (payload: Record<string, unknown>) => {
          insertPayload = payload;
          return Promise.resolve(exec());
        },
        upsert: (payload: Record<string, unknown>) => {
          upsertPayload = payload;
          return Promise.resolve(exec());
        },
        maybeSingle: () => {
          const res = exec();
          if (Array.isArray(res.data)) {
            return Promise.resolve({ data: res.data[0] ?? null, error: null });
          }
          return Promise.resolve(res);
        },
        then: (resolve: (v: unknown) => unknown) => Promise.resolve(exec()).then(resolve),
      };
      return chain;
    },
  };

  return {
    state,
    supabase: client as unknown as typeof supabaseAdmin,
  };
}

function buildValidPngBuffer(width = 300, height = 160, fillByte = 0x2a): Buffer {
  const buf = Buffer.alloc(1024, fillByte);
  buf[0] = 0x89;
  buf[1] = 0x50;
  buf[2] = 0x4e;
  buf[3] = 0x47;
  buf[4] = 0x0d;
  buf[5] = 0x0a;
  buf[6] = 0x1a;
  buf[7] = 0x0a;
  buf.writeUInt32BE(13, 8);
  buf.write("IHDR", 12, "ascii");
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  return buf;
}

describe("1. Modelos com visão + tool calling (/api/ai-models, autonomous-models, opencode-bridge)", () => {
  const originalFetch = globalThis.fetch;
  const originalEnv = { ...process.env };

  beforeEach(() => {
    resetGatewayCooldown();
    vi.clearAllMocks();
    process.env = { ...originalEnv };
    delete process.env.OPENCODE_MODEL;
    hoisted.requireClientId.mockResolvedValue({ ok: true, clientId: "tenant-models" });
    hoisted.getAiKeys.mockResolvedValue(makeKeys());
    hoisted.listAvailableOpenRouterModels.mockResolvedValue([]);
    hoisted.listAvailableGatewayModels.mockResolvedValue([]);
    hoisted.listAvailableNvidiaModels.mockResolvedValue([]);
    hoisted.countActiveTokens.mockReturnValue(0);
    seedOpenRouterModelsCache([]);
    seedNvidiaModelsCache([]);
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    process.env = { ...originalEnv };
    vi.restoreAllMocks();
  });

  it("/api/ai-models retorna supportsVision: boolean preciso para OpenRouter, Gemini, NVIDIA, Gateway e combos", async () => {
    hoisted.getAiKeys.mockResolvedValue(
      makeKeys({
        gemini: "gem-key-1",
        openrouter: "or-key-1",
        openrouterKeys: ["or-key-1"],
        nvidia: "nv-key-1",
        gatewayEndpoints: [{ id: "gw-1", label: "Claude", baseUrl: "http://127.0.0.1:8317/v1", apiKey: "k" }],
      })
    );

    globalThis.fetch = vi.fn(async (url: string | URL | Request) => {
      if (String(url).includes("generativelanguage.googleapis.com")) {
        return new Response(
          JSON.stringify({
            models: [
              {
                name: "models/gemini-2.5-pro",
                displayName: "Gemini 2.5 Pro",
                supportedGenerationMethods: ["generateContent"],
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      return new Response("{}", { status: 404 });
    }) as unknown as typeof fetch;

    hoisted.listAvailableOpenRouterModels.mockResolvedValue([
      {
        id: "anthropic/claude-sonnet-4",
        name: "Claude Sonnet 4",
        supportsTools: true,
        isFree: false,
        inputModalities: ["text", "image"],
      },
      {
        id: "qwen/qwen3-coder:free",
        name: "Qwen3 Coder Free",
        supportsTools: true,
        isFree: true,
        inputModalities: ["text"],
      },
      {
        id: "baidu/ernie-5.5-flash-preview:free",
        name: "ERNIE 5.5 Flash Preview",
        supportsTools: true,
        isFree: true,
        inputModalities: ["text", "image"],
      },
    ]);

    hoisted.listAvailableNvidiaModels.mockResolvedValue([
      {
        id: "meta/llama-3.2-11b-vision-instruct",
        name: "Llama 3.2 11B Vision",
        supportsTools: true,
        isFreeEndpoint: true,
      },
      {
        id: "meta/llama-3.3-70b-instruct",
        name: "Llama 3.3 70B",
        supportsTools: true,
        isFreeEndpoint: false,
      },
    ]);

    hoisted.listAvailableGatewayModels.mockResolvedValue([
      {
        id: "claude-sonnet-4",
        name: "Claude Sonnet 4",
        ownedBy: "anthropic",
        supportsTools: true,
        endpointId: "gw-1",
        endpointLabel: "Claude",
      },
      {
        id: "deepseek-chat",
        name: "DeepSeek V3",
        ownedBy: "deepseek",
        supportsTools: true,
        endpointId: "ds_internal",
        endpointLabel: "DeepSeek",
      },
    ]);

    const res = await aiModelsGet(new NextRequest("http://localhost:3000/api/ai-models"));
    expect(res.status).toBe(200);
    const json = (await res.json()) as { success: boolean; models: UnifiedModel[] };
    expect(json.success).toBe(true);

    const byId = new Map(json.models.map((m) => [m.id, m]));
    expect(byId.get("openrouter:anthropic/claude-sonnet-4")?.supportsVision).toBe(true);
    expect(byId.get("openrouter:qwen/qwen3-coder:free")?.supportsVision).toBe(false);
    expect(byId.get("openrouter:baidu/ernie-5.5-flash-preview:free")?.supportsVision).toBe(false);
    expect(byId.get("gemini-2.5-pro")?.supportsVision).toBe(true);
    expect(byId.get("nvidia:meta/llama-3.2-11b-vision-instruct")?.supportsVision).toBe(true);
    expect(byId.get("nvidia:meta/llama-3.3-70b-instruct")?.supportsVision).toBe(false);
    expect(byId.get("gateway:claude-sonnet-4")?.supportsVision).toBe(true);
    expect(byId.get("gateway:deepseek-chat")?.supportsVision).toBe(false);
    expect(byId.get("auto:free")?.supportsVision).toBe(true);
  });

  it("GET /api/ai-models?refresh=1 força atualização dos catálogos e propaga modelos Free multimodais rotacionados da NVIDIA", async () => {
    hoisted.getAiKeys.mockResolvedValue(
      makeKeys({
        nvidiaAccounts: [
          {
            id: "nv-acc-1",
            label: "NVIDIA Principal",
            apiKey: "nvapi-refresh-test",
          },
        ],
        nvidia: "nvapi-refresh-test",
      }),
    );

    hoisted.listAvailableNvidiaModels.mockResolvedValue([
      {
        id: "thinkingmachines/inkling-2-mini",
        name: "Inkling 2 Mini",
        supportsTools: true,
        supportsVision: true,
        inputModalities: ["text", "image"],
        isFreeEndpoint: true,
        available: true,
      },
      {
        id: "z-ai/glm-5.3-flash",
        name: "GLM 5.3 Flash",
        supportsTools: true,
        supportsVision: true,
        inputModalities: ["text", "image"],
        isFreeEndpoint: true,
        available: true,
      },
    ]);

    const res = await aiModelsGet(new NextRequest("http://localhost:3000/api/ai-models?refresh=1"));
    expect(res.status).toBe(200);
    expect(hoisted.listAvailableNvidiaModels).toHaveBeenCalledWith(true);

    const json = (await res.json()) as { success: boolean; models: UnifiedModel[] };
    expect(json.success).toBe(true);

    const inkling = json.models.find((m) => m.id === "nvidia:thinkingmachines/inkling-2-mini");
    const glm = json.models.find((m) => m.id === "nvidia:z-ai/glm-5.3-flash");
    expect(inkling).toMatchObject({ isFreeEndpoint: true, supportsVision: true });
    expect(glm).toMatchObject({ isFreeEndpoint: true, supportsVision: true });
  });

  it("isKnownBrokenOrTextOnlyAutonomousModel e resolveAutonomousPreviewModels bloqueiam baidu/ernie-5.5 e ajustam fallback com reason + repair segue overrideBuildModel", async () => {
    expect(isKnownBrokenOrTextOnlyAutonomousModel("openrouter:baidu/ernie-5.5-flash-preview:free")).toBe(true);
    expect(isKnownBrokenOrTextOnlyAutonomousModel("baidu/ernie-5.5-flash-preview")).toBe(true);
    expect(isKnownBrokenOrTextOnlyAutonomousModel("gateway:deepseek-chat")).toBe(true);
    expect(isKnownBrokenOrTextOnlyAutonomousModel("ds_internal")).toBe(true);
    expect(isKnownBrokenOrTextOnlyAutonomousModel("openrouter:anthropic/claude-sonnet-4")).toBe(false);
    expect(isKnownBrokenOrTextOnlyAutonomousModel("gemini-2.5-pro")).toBe(false);
    expect(isModelCompatibleWithOpenCode("openrouter:baidu/ernie-5.5-flash-preview:free").ok).toBe(false);

    // defaultAiModel quebrado (baidu/ernie) -> não herda silenciosamente; faz fallback e preenche reason
    hoisted.getAiKeys.mockResolvedValue(
      makeKeys({
        openrouterKeys: ["sk-or-1"],
        gemini: "gem-key-1",
        defaultAiModel: "openrouter:baidu/ernie-5.5-flash-preview:free",
      })
    );

    const adjusted = await resolveAutonomousPreviewModels({ websiteSettings: {} });
    expect(adjusted.buildModelRef).toBe("openrouter:anthropic/claude-sonnet-4");
    expect(adjusted.repairModelRef).toBe("openrouter:anthropic/claude-sonnet-4");
    expect(adjusted.compatible).toBe(true);
    expect(adjusted.reason).toContain("baidu/ernie-5.5-flash-preview:free");
    expect(adjusted.reason).toContain("openrouter:anthropic/claude-sonnet-4");

    // Sem OpenRouter, cai em gemini-2.5-pro
    hoisted.getAiKeys.mockResolvedValue(
      makeKeys({
        gemini: "gem-key-1",
        defaultAiModel: "openrouter:baidu/ernie-5.5-flash-preview:free",
      })
    );
    const geminiFallback = await resolveAutonomousPreviewModels({ websiteSettings: {} });
    expect(geminiFallback.buildModelRef).toBe("gemini-2.5-pro");
    expect(geminiFallback.smallModelRef).toBe("gemini-2.5-flash");
    expect(geminiFallback.compatible).toBe(true);
    expect(geminiFallback.reason).toBeTruthy();

    // overrideBuildModel na tentativa manual deve ser respeitado em repairModelRef mesmo se websiteSettings.autonomous_repair_model existir
    const manualSwap = await resolveAutonomousPreviewModels({
      websiteSettings: {
        autonomous_build_model: "openrouter:anthropic/claude-sonnet-4",
        autonomous_repair_model: "openrouter:baidu/ernie-5.5-flash-preview:free",
      },
      overrideBuildModel: "gemini-2.5-pro",
    });
    expect(manualSwap.buildModelRef).toBe("gemini-2.5-pro");
    expect(manualSwap.repairModelRef).toBe("gemini-2.5-pro");
    expect(manualSwap.compatible).toBe(true);

    // Sem overrideBuildModel, mas autonomous_repair_model incompatível -> fallback para buildModelRef compatível
    const brokenRepair = await resolveAutonomousPreviewModels({
      websiteSettings: {
        autonomous_build_model: "openrouter:anthropic/claude-sonnet-4",
        autonomous_repair_model: "openrouter:baidu/ernie-5.5-flash-preview:free",
      },
    });
    expect(brokenRepair.buildModelRef).toBe("openrouter:anthropic/claude-sonnet-4");
    expect(brokenRepair.repairModelRef).toBe("openrouter:anthropic/claude-sonnet-4");
    expect(brokenRepair.compatible).toBe(true);
    expect(brokenRepair.reason).toContain("reparo");
  });

  it("opencode-bridge exige inputModalities.includes('image') em auto:free com imagens e faz failover em HTTP 400 de incompatibilidade", async () => {
    hoisted.getAiKeys.mockResolvedValue(
      makeKeys({
        openrouterKeys: ["sk-or-1", "sk-or-2"],
        gemini: "gem-key-fallback",
        aiCombos: [
          {
            id: "sites-fallback",
            name: "Sites Fallback",
            models: [
              { modelRef: "openrouter:meta-llama/llama-3.3-70b-instruct", enabled: true },
              { modelRef: "gemini-2.5-pro", enabled: true },
            ],
          },
        ],
      })
    );

    seedOpenRouterModelsCache([
      {
        id: "baidu/ernie-5.5-flash-preview:free",
        name: "ERNIE 5.5",
        supportsTools: true,
        isFree: true,
        contextLength: 128000,
        inputModalities: ["text", "image"],
      },
      {
        id: "qwen/qwen3-235b-text-only:free",
        name: "Qwen3 235B Text Only",
        supportsTools: true,
        isFree: true,
        contextLength: 128000,
        inputModalities: ["text"],
      },
      {
        id: "google/gemma-3-27b-it:free",
        name: "Gemma 3 27B Vision",
        supportsTools: true,
        isFree: true,
        contextLength: 128000,
        inputModalities: ["text", "image"],
      },
    ]);

    const calledModels: string[] = [];
    globalThis.fetch = vi.fn(async (input, init) => {
      const body = JSON.parse(String(init?.body || "{}")) as { model?: string };
      calledModels.push(String(body.model || ""));
      if (String(input).includes("openrouter.ai") && body.model === "meta-llama/llama-3.3-70b-instruct") {
        return new Response(
          JSON.stringify({ error: { message: "This model does not support image input." } }),
          { status: 400, headers: { "Content-Type": "application/json" } }
        );
      }
      return new Response(
        JSON.stringify({
          id: "chatcmpl-vision-ok",
          choices: [{ index: 0, message: { role: "assistant", content: "OK" } }],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }) as unknown as typeof fetch;

    // 1. auto:free com imagem -> pula baidu/ernie e qwen3 text-only, escolhe gemma-3-27b-it:free
    const autoFreeRes = await executeOpenCodeBridgeChat(
      {
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: "Analise a folha de contato" },
              { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } },
            ],
          },
        ],
        tools: [{ type: "function", function: { name: "write", parameters: {} } }],
        stream: false,
      },
      { resolvedModelRef: "combo:auto:free" }
    );
    expect(autoFreeRes.ok).toBe(true);
    expect(calledModels).toEqual(["google/gemma-3-27b-it:free"]);

    // 2. HTTP 400 "does not support image input" em combo -> NÃO repete na 2ª chave do mesmo modelo, pula direto para gemini-2.5-pro!
    calledModels.length = 0;
    const failoverRes = await executeOpenCodeBridgeChat(
      {
        messages: [
          {
            role: "user",
            content: [{ type: "image_url", image_url: { url: "data:image/png;base64,BBBB" } }],
          },
        ],
        stream: false,
      },
      { resolvedModelRef: "combo:sites-fallback" }
    );
    expect(failoverRes.ok).toBe(true);
    expect(calledModels).toEqual(["meta-llama/llama-3.3-70b-instruct", "gemini-2.5-pro"]);
    if (failoverRes.ok) {
      expect(failoverRes.modelUsed).toBe("gemini-2.5-pro");
    }

    // 3. HTTP 400 "support tool use" também faz failover para o próximo degrau
    calledModels.length = 0;
    resetGatewayCooldown();
    globalThis.fetch = vi.fn(async (_input, init) => {
      const body = JSON.parse(String(init?.body || "{}")) as { model?: string };
      calledModels.push(String(body.model || ""));
      if (body.model === "meta-llama/llama-3.3-70b-instruct") {
        return new Response(
          JSON.stringify({ error: { message: "No endpoints found that support tool use." } }),
          { status: 400, headers: { "Content-Type": "application/json" } }
        );
      }
      return new Response(
        JSON.stringify({
          id: "chatcmpl-tools-ok",
          choices: [{ index: 0, message: { role: "assistant", content: "Tools OK" } }],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }) as unknown as typeof fetch;

    const toolsFailover = await executeOpenCodeBridgeChat(
      {
        messages: [{ role: "user", content: "Use a ferramenta" }],
        tools: [{ type: "function", function: { name: "write", parameters: {} } }],
        stream: false,
      },
      { resolvedModelRef: "combo:sites-fallback" }
    );
    expect(toolsFailover.ok).toBe(true);
    expect(calledModels).toEqual(["meta-llama/llama-3.3-70b-instruct", "gemini-2.5-pro"]);
  });
});

describe("2. workspace-provisioner: anti-envenenamento de 1 foto e AbortSignal", () => {
  const originalFetch = globalThis.fetch;
  const createdDirs: string[] = [];

  beforeEach(() => {
    vi.clearAllMocks();
    const png = buildValidPngBuffer(280, 160, 0x41);
    globalThis.fetch = vi.fn(async () => {
      return new Response(new Uint8Array(png), {
        status: 200,
        headers: { "content-type": "image/png" },
      });
    }) as unknown as typeof fetch;
  });

  afterEach(async () => {
    globalThis.fetch = originalFetch;
    for (const d of createdDirs.splice(0)) {
      await fs.rm(d, { recursive: true, force: true }).catch(() => {});
    }
  });

  it("re-coleta quando maps_kit_harvested_at existe mas DB só tem <= 1 foto (sem total_photo_count=1), e não envenena quando scraper devolve 1 foto", async () => {
    const tmp1 = await fs.mkdtemp(path.join(os.tmpdir(), "ws-reharvest-1-"));
    const tmp2 = await fs.mkdtemp(path.join(os.tmpdir(), "ws-reharvest-2-"));
    const tmp3 = await fs.mkdtemp(path.join(os.tmpdir(), "ws-reharvest-3-"));
    createdDirs.push(tmp1, tmp2, tmp3);

    // Caso A: lead antigo com maps_kit_harvested_at e apenas 1 foto (total_photo_count=12) -> DEVE re-coletar!
    const poisonedLead: Record<string, unknown> = {
      id: 701,
      client_id: "tenant-fotos",
      nome_negocio: "Consultório Dra. Catarina",
      ramo_negocio: "Odontologia",
      maps_url: "https://www.google.com/maps/place/Dra+Catarina",
      photos: ["https://lh3.googleusercontent.com/p/AF1QipFoto1"],
      total_photo_count: 12,
      business_details: {
        maps_kit_harvested_at: "2026-12-01T10:00:00.000Z",
        _mapsKitEnrichedAt: "2026-12-01T10:00:00.000Z",
      },
    };
    const { supabase: sb1 } = createInMemorySupabase({ leads: [poisonedLead] });

    hoisted.scrapeGoogleMapsPlaceForKit.mockResolvedValue({
      photos: [
        "https://lh3.googleusercontent.com/p/AF1QipFoto1",
        "https://lh3.googleusercontent.com/p/AF1QipFoto2",
        "https://lh3.googleusercontent.com/p/AF1QipFoto3",
      ],
      totalPhotoCount: 12,
    });

    await provisionLeadWorkspace({
      lead: poisonedLead,
      customWorkspaceDir: tmp1,
      supabaseClient: sb1,
      skipLiveScrape: false,
      skipBrandVision: true,
    });

    expect(hoisted.scrapeGoogleMapsPlaceForKit).toHaveBeenCalledTimes(1);
    expect((poisonedLead.photos as string[]).length).toBeGreaterThanOrEqual(3);

    // Caso B: lead já com >= 2 fotos E maps_kit_harvested_at -> pula scrape normalmente
    hoisted.scrapeGoogleMapsPlaceForKit.mockClear();
    await provisionLeadWorkspace({
      lead: poisonedLead,
      customWorkspaceDir: tmp2,
      supabaseClient: sb1,
      skipLiveScrape: false,
      skipBrandVision: true,
    });
    expect(hoisted.scrapeGoogleMapsPlaceForKit).not.toHaveBeenCalled();

    // Caso C: lead novo onde scraper retorna apenas 1 foto sem totalPhotoCount === 1 -> atualiza photos (melhorou de 0 -> 1),
    // mas NÃO grava maps_kit_harvested_at nem _mapsKitEnrichedAt!
    const freshLead: Record<string, unknown> = {
      id: 702,
      client_id: "tenant-fotos",
      nome_negocio: "Clínica Parcial",
      ramo_negocio: "Saúde",
      maps_url: "https://www.google.com/maps/place/Parcial",
      photos: [],
      business_details: {},
    };
    const { supabase: sb2 } = createInMemorySupabase({ leads: [freshLead] });
    hoisted.scrapeGoogleMapsPlaceForKit.mockResolvedValue({
      photos: ["https://lh3.googleusercontent.com/p/AF1QipUnicaTemp"],
      totalPhotoCount: null,
    });

    await provisionLeadWorkspace({
      lead: freshLead,
      customWorkspaceDir: tmp3,
      supabaseClient: sb2,
      skipLiveScrape: false,
      skipBrandVision: true,
    });

    expect(hoisted.scrapeGoogleMapsPlaceForKit).toHaveBeenCalledTimes(1);
    expect((freshLead.photos as string[])).toHaveLength(1);
    const bdFresh = freshLead.business_details as Record<string, unknown>;
    expect(bdFresh.maps_kit_harvested_at).toBeUndefined();
    expect(bdFresh._mapsKitEnrichedAt).toBeUndefined();
  });

  it("provisionLeadWorkspace aborta imediatamente se AbortSignal disparar antes ou durante o scrape", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "ws-abort-"));
    createdDirs.push(tmp);

    const controller = new AbortController();
    const lead: Record<string, unknown> = {
      id: 703,
      client_id: "tenant-abort",
      nome_negocio: "Lead Abortado",
      maps_url: "https://www.google.com/maps/place/Abort",
      previa_status: "PREVIA_CANCELADA",
      business_details: {},
    };
    const { supabase } = createInMemorySupabase({ leads: [lead] });

    hoisted.scrapeGoogleMapsPlaceForKit.mockImplementation(async () => {
      controller.abort(new Error("Cancelado pelo operador"));
      return { photos: ["https://lh3.googleusercontent.com/p/AF1QipA", "https://lh3.googleusercontent.com/p/AF1QipB"] };
    });

    await expect(
      provisionLeadWorkspace({
        lead,
        customWorkspaceDir: tmp,
        supabaseClient: supabase,
        skipLiveScrape: false,
        skipBrandVision: true,
        signal: controller.signal,
      })
    ).rejects.toThrow("Cancelado pelo operador");

    // Não sobrescreveu previa_status para GERANDO_WORKSPACE
    expect(lead.previa_status).toBe("PREVIA_CANCELADA");
  });
});

describe("3. site-generation-loop: propagação de AbortSignal e corte imediato de retries", () => {
  const createdDirs: string[] = [];

  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(async () => {
    for (const d of createdDirs.splice(0)) {
      await fs.rm(d, { recursive: true, force: true }).catch(() => {});
    }
  });

  it("generateSiteWithAutoCorrection e correctSiteQuality propagam signal e interrompem retries ao abortar", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "loop-abort-"));
    createdDirs.push(tmp);
    await fs.writeFile(path.join(tmp, "index.html"), "<html><body><h1>Old</h1></body></html>", "utf-8");

    const genController = new AbortController();
    let seenSignal: AbortSignal | undefined;
    hoisted.runOpenCodeHeadless.mockImplementation(async (opts: { signal?: AbortSignal }) => {
      seenSignal = opts.signal;
      genController.abort(new Error("Abortado durante build"));
      return {
        success: false,
        generatedFiles: [],
        stdout: "",
        stderr: "[Aborted]",
        durationMs: 12,
        error: "Execução do OpenCode abortada via AbortSignal.",
      };
    });

    const genRes = await generateSiteWithAutoCorrection({
      workspaceDir: tmp,
      leadName: "Teste Loop",
      maxLoops: 3,
      signal: genController.signal,
    });
    expect(seenSignal).toBe(genController.signal);
    expect(genRes.success).toBe(false);
    expect(genRes.attempts).toBe(1);
    expect(hoisted.runOpenCodeHeadless).toHaveBeenCalledTimes(1);

    // correctSiteQuality já abortado antes de começar -> 0 chamadas ao OpenCode
    hoisted.runOpenCodeHeadless.mockClear();
    const corrController = new AbortController();
    corrController.abort(new Error("Cancelado antes do reparo"));
    const corrRes = await correctSiteQuality({
      workspaceDir: tmp,
      leadName: "Teste Repair",
      maxLoops: 3,
      defects: ["Contraste baixo"],
      browserSession: createQaBrowserSession(async () => null),
      signal: corrController.signal,
    });
    expect(corrRes.success).toBe(false);
    expect(corrRes.attempts).toBe(0);
    expect(hoisted.runOpenCodeHeadless).not.toHaveBeenCalled();
  });
});

describe("4. autonomous-worker-engine: cancelamento real (race condition), retry com troca de modelo e exclusão CRM-safe", () => {
  const createdDirs: string[] = [];

  beforeEach(() => {
    vi.clearAllMocks();
    hoisted.getAiKeys.mockResolvedValue(makeKeys({ openrouterKeys: ["sk-or-ok"] }));
    hoisted.isSitePreviewAllowedForLead.mockResolvedValue(true);
    hoisted.guardTenantAiQuota.mockResolvedValue({ allowed: true });
    hoisted.isClientAdminCached.mockResolvedValue(true);
    hoisted.logTokenUsage.mockResolvedValue(undefined);
    hoisted.sendMessage.mockResolvedValue({ ok: true, messageId: "msg-1" });
    hoisted.enqueueScheduledPreviewDelivery.mockResolvedValue({ ok: true });
    hoisted.promoteLeadBySystemSignal.mockResolvedValue({ promoted: true });
    hoisted.scrapeGoogleMapsPlaceForKit.mockResolvedValue(null);
    hoisted.deleteVercelDeploymentAndProject.mockResolvedValue({
      success: true,
      deploymentDeleted: true,
      projectDeleted: true,
    });
    hoisted.deployToVercel.mockResolvedValue({
      success: true,
      url: "https://site-teste.vercel.app",
      targetUrl: "https://site-teste.vercel.app",
      deploymentId: "dpl_1",
      projectName: "site-teste",
      buildStage: "preview",
    });
    hoisted.inspectAutonomousSitePreview.mockResolvedValue({
      passed: true,
      score: 92,
      http: { status: 200, responseTimeMs: 50, ok: true },
      dom: { totalImages: 0, brokenImages: [], whatsappLinks: [], hasHorizontalOverflow: false, title: "OK", hasH1: true },
      geometry: { desktop: { ok: true, violations: [] }, mobile: { ok: true, violations: [] } },
      css: { valid: true, errors: [] },
      critique: { score: 92, strengths: ["OK"], weaknesses: [], summary: "Aprovado" },
    });
    hoisted.uploadPreviewZipArchive.mockResolvedValue({
      bucket: PREVIEW_ZIP_BUCKET,
      path: "tenant-1/lead-1/v1.zip",
      fileName: "site.zip",
      sizeBytes: 1000,
      sha256: "abc",
      filesCount: 2,
      photosCount: 0,
      createdAt: new Date().toISOString(),
      source: "worker_upload",
    });
    hoisted.createTrackedPreviewUrl.mockResolvedValue({
      tracked: true,
      token: "tok-1",
      trackedUrl: "https://painel.test/p/tok-1",
      record: { expiresAt: "2026-12-20T00:00:00.000Z" },
    });
  });

  afterEach(async () => {
    for (const d of createdDirs.splice(0)) {
      await fs.rm(d, { recursive: true, force: true }).catch(() => {});
    }
  });

  it("race condition: cancelar durante OpenCode dispara AbortSignal via guardWatcher, NÃO publica Vercel/ZIP/WhatsApp, preserva PREVIA_CANCELADA e registra 'cancelled' no histórico", async () => {
    const leadRow: Record<string, unknown> = {
      id: 801,
      client_id: "tenant-race",
      remoteJid: "5511999998888@s.whatsapp.net",
      telefone: "11999998888",
      nome_negocio: "Clínica Race Test",
      ramo_negocio: "Odontologia",
      previa_status: "PREVIA_SOLICITADA",
      previa_tentativas: 0,
      business_details: {
        preview_job: {
          runId: "run-original-801",
          origin: "manual",
          manualOverride: true,
          testMode: false,
        },
      },
    };
    const { supabase } = createInMemorySupabase({
      leads: [leadRow],
      channelConnections: [
        { client_id: "tenant-race", instance_name: "wa-race", status: "open", provider: "evolution", agent_id: 1 },
      ],
      agentSettings: [
        { id: 1, client_id: "tenant-race", options: { site_preview_delivery_timing: "immediate" } },
      ],
    });

    // isJobRunStillActive verdadeiro antes do cancelamento
    expect(await isJobRunStillActive(801, "tenant-race", "run-original-801", supabase)).toBe(true);
    expect(await isJobRunStillActive(801, "tenant-race", "run-diferente", supabase)).toBe(false);

    let receivedAbortEvent = false;
    hoisted.runOpenCodeHeadless.mockImplementation(
      async (opts: { signal?: AbortSignal }) => {
        return new Promise((resolve) => {
          const finishAborted = () => {
            receivedAbortEvent = true;
            resolve({
              success: false,
              generatedFiles: [],
              stdout: "",
              stderr: "[Aborted]",
              durationMs: 40,
              error: "Execução do OpenCode abortada via AbortSignal.",
            });
          };
          if (opts.signal?.aborted) {
            finishAborted();
            return;
          }
          opts.signal?.addEventListener("abort", finishAborted, { once: true });

          // Simula operador clicando em Parar/Cancelar enquanto OpenCode está rodando!
          setTimeout(() => {
            void cancelSitePreviewJob({ clientId: "tenant-race", leadId: 801, supabase });
          }, 30);
        });
      }
    );

    const ok = await processSingleLeadPreview(leadRow, {
      supabase,
      guardIntervalMs: 20,
    });

    expect(ok).toBe(false);
    expect(receivedAbortEvent).toBe(true);
    expect(leadRow.previa_status).toBe("PREVIA_CANCELADA");
    expect(leadRow.previa_error).toBe("Geração cancelada pelo operador.");
    expect(hoisted.deployToVercel).not.toHaveBeenCalled();
    expect(hoisted.uploadPreviewZipArchive).not.toHaveBeenCalled();
    expect(hoisted.sendMessage).not.toHaveBeenCalled();
    expect(hoisted.enqueueScheduledPreviewDelivery).not.toHaveBeenCalled();

    const bd = leadRow.business_details as {
      preview_retry_after?: unknown;
      preview_job?: { cancelRequested?: boolean; cancelledAt?: string; lease_until?: unknown };
      preview_history?: Array<{ status: string; attempt: number }>;
    };
    expect(bd.preview_retry_after).toBeNull();
    expect(bd.preview_job?.cancelRequested).toBe(true);
    expect(bd.preview_job?.cancelledAt).toBeTruthy();
    expect(bd.preview_job?.lease_until).toBeNull();
    expect(bd.preview_history?.some((h) => h.status === "cancelled")).toBe(true);

    // Chamada idempotente de cancelSitePreviewJob quando já está PREVIA_CANCELADA
    const idempotent = await cancelSitePreviewJob({ clientId: "tenant-race", leadId: 801, supabase });
    expect(idempotent.ok).toBe(true);
    expect(idempotent.alreadyCancelled).toBe(true);
  });

  it("race condition: retryOrRegenerateSitePreview substituindo runId em voo aborta run antigo sem sobrescrever PREVIA_SOLICITADA nem o novo runId", async () => {
    const leadRow: Record<string, unknown> = {
      id: 805,
      client_id: "tenant-swap",
      remoteJid: "5511966661234@s.whatsapp.net",
      telefone: "11966661234",
      nome_negocio: "Clínica Swap Run",
      ramo_negocio: "Estética",
      previa_status: "PREVIA_SOLICITADA",
      previa_tentativas: 0,
      business_details: {
        preview_job: {
          runId: "run-v1-805",
          origin: "manual",
          manualOverride: true,
          testMode: true,
        },
      },
    };
    const { supabase } = createInMemorySupabase({ leads: [leadRow] });

    let replacementRunId = "";
    let oldRunAborted = false;
    hoisted.runOpenCodeHeadless.mockImplementation(
      async (opts: { signal?: AbortSignal }) => {
        return new Promise((resolve) => {
          const onAbort = () => {
            oldRunAborted = true;
            resolve({
              success: false,
              generatedFiles: [],
              stdout: "",
              stderr: "[Aborted]",
              durationMs: 35,
              error: "Abortado",
            });
          };
          opts.signal?.addEventListener("abort", onAbort, { once: true });

          setTimeout(async () => {
            const retried = await retryOrRegenerateSitePreview({
              clientId: "tenant-swap",
              leadId: 805,
              overrideModel: "gemini-2.5-pro",
              testMode: true,
              supabase,
            });
            replacementRunId = retried.runId || "";
          }, 25);
        });
      }
    );

    const ok = await processSingleLeadPreview(leadRow, {
      supabase,
      guardIntervalMs: 15,
    });

    expect(ok).toBe(false);
    expect(oldRunAborted).toBe(true);
    expect(replacementRunId).toBeTruthy();
    expect(replacementRunId).not.toBe("run-v1-805");
    // Status e novo runId NÃO foram sobrescritos pelo run antigo
    expect(leadRow.previa_status).toBe("PREVIA_SOLICITADA");
    expect(leadRow.previa_tentativas).toBe(0);
    const bd = leadRow.business_details as {
      preview_job?: { runId?: string; overrideModel?: string };
      preview_history?: unknown[];
    };
    expect(bd.preview_job?.runId).toBe(replacementRunId);
    expect(bd.preview_job?.overrideModel).toBe("gemini-2.5-pro");
    expect(bd.preview_history).toBeUndefined();
    expect(hoisted.deployToVercel).not.toHaveBeenCalled();
    expect(hoisted.uploadPreviewZipArchive).not.toHaveBeenCalled();
  });

  it("cancelSitePreviewJob valida tenant e rejeita status final (PREVIA_PRONTA) com 409", async () => {
    const readyLead: Record<string, unknown> = {
      id: 802,
      client_id: "tenant-a",
      nome_negocio: "Pronta",
      previa_status: "PREVIA_PRONTA",
      business_details: {},
    };
    const retryLead: Record<string, unknown> = {
      id: 803,
      client_id: "tenant-a",
      nome_negocio: "Retry Pendente",
      previa_status: "PREVIA_RETRY_PENDENTE",
      business_details: { preview_retry_after: "2026-12-10T18:00:00.000Z", preview_job: { runId: "r-803" } },
    };
    const { supabase } = createInMemorySupabase({ leads: [readyLead, retryLead] });

    const crossTenant = await cancelSitePreviewJob({ clientId: "tenant-b", leadId: 803, supabase });
    expect(crossTenant.ok).toBe(false);
    expect(crossTenant.status).toBe(404);

    const conflict = await cancelSitePreviewJob({ clientId: "tenant-a", leadId: 802, supabase });
    expect(conflict.ok).toBe(false);
    expect(conflict.status).toBe(409);

    const cancelledRetry = await cancelSitePreviewJob({ clientId: "tenant-a", leadId: 803, supabase });
    expect(cancelledRetry.ok).toBe(true);
    expect(cancelledRetry.status).toBe(200);
    expect(retryLead.previa_status).toBe("PREVIA_CANCELADA");
    expect((retryLead.business_details as { preview_retry_after?: unknown }).preview_retry_after).toBeNull();
  });

  it("retryOrRegenerateSitePreview gera novo runId, zera tentativas/cancelRequested, troca modelo e força testMode em @local", async () => {
    const localLead: Record<string, unknown> = {
      id: 804,
      client_id: "tenant-retry",
      remoteJid: "test-preview-804@local",
      telefone: "11988887777",
      nome_negocio: "Local Teste",
      previa_status: "PREVIA_CANCELADA",
      previa_tentativas: 3,
      previa_error: "Geração cancelada pelo operador.",
      business_details: {
        preview_retry_after: "2026-12-10T18:00:00.000Z",
        preview_job: {
          runId: "old-run-804",
          cancelRequested: true,
          has_recoverable_html: true,
        },
      },
    };
    const { supabase } = createInMemorySupabase({ leads: [localLead] });

    // Rejeita modelo incompatível (baidu/ernie)
    const badModel = await retryOrRegenerateSitePreview({
      clientId: "tenant-retry",
      leadId: 804,
      overrideModel: "openrouter:baidu/ernie-5.5-flash-preview:free",
      supabase,
    });
    expect(badModel.ok).toBe(false);
    expect(badModel.status).toBe(400);

    // Reenfileira com modelo compatível e tenta testMode=false em @local -> deve forçar testMode=true!
    const retried = await retryOrRegenerateSitePreview({
      clientId: "tenant-retry",
      leadId: 804,
      overrideModel: "gemini-2.5-pro",
      testMode: false,
      themePreference: "dark",
      extraNote: "Priorizar fotos da recepção",
      supabase,
    });
    expect(retried.ok).toBe(true);
    expect(retried.status).toBe(200);
    expect(retried.runId).toBeTruthy();
    expect(retried.runId).not.toBe("old-run-804");
    expect(retried.testMode).toBe(true);
    expect(retried.hasWhatsApp).toBe(false);
    expect(retried.overrideModel).toBe("gemini-2.5-pro");

    expect(localLead.previa_status).toBe("PREVIA_SOLICITADA");
    expect(localLead.previa_tentativas).toBe(0);
    expect(localLead.previa_error).toBeNull();
    const bd = localLead.business_details as {
      preview_retry_after?: unknown;
      preview_job?: Record<string, unknown>;
    };
    expect(bd.preview_retry_after).toBeNull();
    expect(bd.preview_job?.runId).toBe(retried.runId);
    expect(bd.preview_job?.cancelRequested).toBe(false);
    // Com HTML recuperável em status cancelado/falho, retry sem retryMode preserva has_recoverable_html=true (modo repair)
    expect(retried.retryMode).toBe("repair");
    expect(bd.preview_job?.has_recoverable_html).toBe(true);
    expect(bd.preview_job?.priority).toBe("immediate");
    expect(bd.preview_job?.overrideModel).toBe("gemini-2.5-pro");
    expect(bd.preview_job?.themePreference).toBe("dark");
    expect(bd.preview_job?.extraNote).toBe("Priorizar fotos da recepção");

    // runId antigo já foi invalidado imediatamente!
    expect(await isJobRunStillActive(804, "tenant-retry", "old-run-804", supabase)).toBe(false);
    expect(await isJobRunStillActive(804, "tenant-retry", retried.runId!, supabase)).toBe(true);

    // Quando retryMode="rebuild" é solicitado explicitamente, limpa has_recoverable_html=false
    const rebuilt = await retryOrRegenerateSitePreview({
      clientId: "tenant-retry",
      leadId: 804,
      retryMode: "rebuild",
      supabase,
    });
    expect(rebuilt.ok).toBe(true);
    expect(rebuilt.retryMode).toBe("rebuild");
    const bdRebuild = localLead.business_details as {
      preview_job?: Record<string, unknown>;
    };
    expect(bdRebuild.preview_job?.has_recoverable_html).toBe(false);
  });

  it("deleteOrClearSitePreview protege lead fechado/cliente/agendado (409), preserva lead CRM real e apaga lead sintético @local + limpa todos os artefatos externos", async () => {
    const backupRealDir = path.resolve(process.cwd(), "storage", "previews", "810");
    await fs.mkdir(backupRealDir, { recursive: true });
    await fs.writeFile(path.join(backupRealDir, "index.html"), "<html></html>", "utf-8");
    createdDirs.push(backupRealDir);

    const protectedLead: Record<string, unknown> = {
      id: 809,
      client_id: "tenant-del",
      remoteJid: "5511977770001@s.whatsapp.net",
      telefone: "11977770001",
      nome_negocio: "Cliente Fechado",
      status: "fechado",
      previa_status: "PREVIA_ENTREGUE",
      link_previa: "https://painel.test/p/tok-prot",
      business_details: { enrichment: { keep: true } },
    };

    const realCrmLead: Record<string, unknown> = {
      id: 810,
      client_id: "tenant-del",
      remoteJid: "5511977770002@s.whatsapp.net",
      telefone: "11977770002",
      nome_negocio: "Barbearia CRM Real",
      status: "qualificado",
      previa_status: "PREVIA_PRONTA",
      link_previa: "https://painel.test/p/tok-crm-810",
      previa_error: "erro antigo",
      previa_tentativas: 2,
      previa_solicitada_em: "2026-12-08T10:00:00.000Z",
      previa_pronta_em: "2026-12-08T10:10:00.000Z",
      previa_qa_score: 89,
      previa_qa_report: { score: 89 },
      previa_whatsapp_insights: { rawSummary: "PIX" },
      business_details: {
        enrichment: { instagram: "@barbeariareal" },
        _automationCapture: { automationId: "auto-1" },
        preview_job: { runId: "run-810", origin: "whatsapp" },
        preview_brand: { mode: "dark" },
        preview_deployment: {
          deploymentId: "dpl_810",
          projectName: "barbearia-crm-810",
          token: "tok-crm-810",
          trackedUrl: "https://painel.test/p/tok-crm-810",
          targetUrl: "https://barbearia-crm-810.vercel.app",
        },
        preview_archive: {
          bucket: PREVIEW_ZIP_BUCKET,
          path: "tenant-del/lead-810/v1-100.zip",
        },
        preview_history: [{ attempt: 1, status: "ready" }],
      },
    };

    const syntheticLocalLead: Record<string, unknown> = {
      id: 811,
      client_id: "tenant-del",
      remoteJid: "test-preview-811@local",
      telefone: null,
      nome_negocio: "Teste Local Maps",
      status: "novo",
      previa_status: "PREVIA_FALHA_DEFINITIVA",
      link_previa: "https://painel.test/p/tok-local-811",
      business_details: {
        preview_job: { runId: "run-811", origin: "manual", testMode: true },
        preview_deployment: {
          deploymentId: "dpl_811",
          projectName: "teste-local-811",
          token: "tok-local-811",
        },
        preview_archive: {
          bucket: PREVIEW_ZIP_BUCKET,
          path: "tenant-del/lead-811/v1-200.zip",
        },
      },
    };

    const storageObjects = new Map<string, Buffer>([
      [`${PREVIEW_ZIP_BUCKET}/tenant-del/lead-810/v1-100.zip`, Buffer.from("zip-810")],
      [`${PREVIEW_ZIP_BUCKET}/tenant-del/lead-811/v1-200.zip`, Buffer.from("zip-811")],
    ]);
    const appSettings = new Map<string, string>([
      [
        `${PREVIEW_TRACK_PREFIX}tok-crm-810`,
        JSON.stringify({ clientId: "tenant-del", targetUrl: "https://barbearia-crm-810.vercel.app" }),
      ],
      [
        `${PREVIEW_TRACK_PREFIX}tok-local-811`,
        JSON.stringify({ clientId: "tenant-del", targetUrl: "https://teste-local-811.vercel.app" }),
      ],
      [
        "scheduled_preview_deliveries_tenant-del",
        JSON.stringify([
          {
            id: "fb-1",
            remote_jid: "5511977770002@s.whatsapp.net",
            preview_url: "https://painel.test/p/tok-crm-810",
            status: "pending",
          },
        ]),
      ],
    ]);
    const scheduledDeliveries: Array<Record<string, unknown>> = [
      {
        id: "del-db-1",
        client_id: "tenant-del",
        remote_jid: "5511977770002@s.whatsapp.net",
        preview_url: "https://painel.test/p/tok-crm-810",
        status: "pending",
      },
    ];

    const { state, supabase } = createInMemorySupabase({
      leads: [protectedLead, realCrmLead, syntheticLocalLead],
      storageObjects,
      appSettings,
      scheduledDeliveries,
    });

    // 1. Lead protegido sem confirmProtected -> 409 PROTECTED_LEAD
    const blockedProtected = await deleteOrClearSitePreview({
      clientId: "tenant-del",
      leadId: 809,
      supabase,
    });
    expect(blockedProtected.ok).toBe(false);
    expect(blockedProtected.status).toBe(409);
    expect(blockedProtected.code).toBe("PROTECTED_LEAD");
    expect(blockedProtected.deletedRow).toBe(false);
    expect(protectedLead.previa_status).toBe("PREVIA_ENTREGUE");

    // 2. Lead CRM real -> PRESERVA lead (deletedRow: false), limpa somente colunas previa_* e chaves preview_*, remove externos
    const clearedReal = await deleteOrClearSitePreview({
      clientId: "tenant-del",
      leadId: 810,
      supabase,
    });
    expect(clearedReal.ok).toBe(true);
    expect(clearedReal.status).toBe(200);
    expect(clearedReal.deletedRow).toBe(false);
    expect(clearedReal.cleanedExternal).toEqual({
      storageRemovedCount: 1,
      vercelTakenDown: true,
      trackingRemoved: true,
      scheduledDeliveriesCancelled: 2,
      localBackupRemoved: true,
    });

    expect(state.leads.find((l) => l.id === 810)).toBeDefined();
    expect(realCrmLead.status).toBe("qualificado");
    expect(realCrmLead.nome_negocio).toBe("Barbearia CRM Real");
    expect(realCrmLead.telefone).toBe("11977770002");
    expect(realCrmLead.previa_status).toBeNull();
    expect(realCrmLead.link_previa).toBeNull();
    expect(realCrmLead.previa_error).toBeNull();
    expect(realCrmLead.previa_tentativas).toBe(0);
    expect(realCrmLead.previa_qa_score).toBeNull();
    expect(realCrmLead.previa_qa_report).toBeNull();
    expect(realCrmLead.previa_whatsapp_insights).toBeNull();
    const realBdAfter = realCrmLead.business_details as Record<string, unknown>;
    expect(realBdAfter.enrichment).toEqual({ instagram: "@barbeariareal" });
    expect(realBdAfter._automationCapture).toEqual({ automationId: "auto-1" });
    expect(Object.keys(realBdAfter).some((k) => k.startsWith("preview_"))).toBe(false);
    expect(state.removedStoragePaths).toContain("tenant-del/lead-810/v1-100.zip");
    expect(state.deletedAppSettingsKeys).toContain(`${PREVIEW_TRACK_PREFIX}tok-crm-810`);
    expect(scheduledDeliveries[0].status).toBe("cancelled");
    expect(JSON.parse(state.appSettings.get("scheduled_preview_deliveries_tenant-del")!)[0].status).toBe("cancelled");
    expect(await fs.stat(backupRealDir).then(() => true).catch(() => false)).toBe(false);

    // 3. Lead sintético @local -> DELETE da linha (deletedRow: true) + limpeza externa
    const deletedLocal = await deleteOrClearSitePreview({
      clientId: "tenant-del",
      leadId: 811,
      supabase,
    });
    expect(deletedLocal.ok).toBe(true);
    expect(deletedLocal.status).toBe(200);
    expect(deletedLocal.deletedRow).toBe(true);
    expect(deletedLocal.cleanedExternal.storageRemovedCount).toBe(1);
    expect(deletedLocal.cleanedExternal.vercelTakenDown).toBe(true);
    expect(deletedLocal.cleanedExternal.trackingRemoved).toBe(true);
    expect(state.leads.find((l) => l.id === 811)).toBeUndefined();

    // 4. Lead protegido COM confirmProtected: true -> limpa prévia preservando cliente no CRM
    const confirmedProtected = await deleteOrClearSitePreview({
      clientId: "tenant-del",
      leadId: 809,
      confirmProtected: true,
      supabase,
    });
    expect(confirmedProtected.ok).toBe(true);
    expect(confirmedProtected.deletedRow).toBe(false);
    expect(protectedLead.status).toBe("fechado");
    expect(protectedLead.previa_status).toBeNull();

    // 5. Lead manual sem telefone/WhatsApp com deleteSyntheticLead: false -> preserva linha mas limpa prévia
    const manualNoPhoneLead: Record<string, unknown> = {
      id: 812,
      client_id: "tenant-del",
      remoteJid: null,
      telefone: null,
      nome_negocio: "Manual Sem WhatsApp",
      status: "novo",
      previa_status: "PREVIA_CANCELADA",
      business_details: {
        preview_job: { runId: "run-812", origin: "manual", testMode: true },
        custom_crm_tag: "preservar",
      },
    };
    state.leads.push(manualNoPhoneLead);
    const keepSynthetic = await deleteOrClearSitePreview({
      clientId: "tenant-del",
      leadId: 812,
      deleteSyntheticLead: false,
      supabase,
    });
    expect(keepSynthetic.ok).toBe(true);
    expect(keepSynthetic.deletedRow).toBe(false);
    expect(state.leads.find((l) => l.id === 812)).toBeDefined();
    expect(manualNoPhoneLead.previa_status).toBeNull();
    expect((manualNoPhoneLead.business_details as Record<string, unknown>).custom_crm_tag).toBe("preservar");
    expect(await isJobRunStillActive(812, "tenant-del", "run-812", supabase)).toBe(false);
    expect(await isJobRunStillActive(811, "tenant-del", "run-811", supabase)).toBe(false);
  });

  it("auditoria #236: CAS no catch protege PREVIA_CANCELADA, updatePreviewJobStage respeita expectedRunId e provisionLeadWorkspace não sobrescreve PREVIA_CANCELADA", async () => {
    const leadRow: Record<string, unknown> = {
      id: 820,
      client_id: "tenant-cas",
      remoteJid: "5511966660001@s.whatsapp.net",
      telefone: "11966660001",
      nome_negocio: "Clínica CAS Race",
      ramo_negocio: "Odontologia",
      status: "novo",
      previa_status: "PREVIA_RETRY_PENDENTE",
      previa_tentativas: 2,
      business_details: {
        preview_job: {
          runId: "run-cas-820",
          origin: "whatsapp",
          testMode: false,
        },
      },
    };

    const { supabase } = createInMemorySupabase({
      leads: [leadRow],
      channelConnections: [{ client_id: "tenant-cas", instance_name: "inst-cas", status: "open", provider: "evolution", agent_id: 91 }],
      agentSettings: [
        {
          id: 91,
          client_id: "tenant-cas",
          options: { site_preview_delivery_timing: "immediate" },
        },
      ],
    });

    // Simula cancelamento exato no meio do catch antes do CAS para PREVIA_FALHA_DEFINITIVA
    const baseFrom = supabase.from.bind(supabase);
    let cancelledBeforeFailCas = false;
    const racingSupabase = {
      ...supabase,
      from(table: string) {
        const q = baseFrom(table) as Record<string, unknown> & {
          update: (payload: Record<string, unknown>) => unknown;
        };
        if (table !== "leads_extraidos") return q;
        const origUpdate = q.update.bind(q);
        q.update = (payload: Record<string, unknown>) => {
          if (payload.previa_status === "PREVIA_FALHA_DEFINITIVA" && !cancelledBeforeFailCas) {
            cancelledBeforeFailCas = true;
            leadRow.previa_status = "PREVIA_CANCELADA";
            const bd = (leadRow.business_details as Record<string, unknown>) || {};
            leadRow.business_details = {
              ...bd,
              preview_job: {
                ...((bd.preview_job as Record<string, unknown>) || {}),
                cancelRequested: true,
              },
            };
          }
          return origUpdate(payload);
        };
        return q;
      },
    } as unknown as typeof import("@/lib/supabase_admin").supabaseAdmin;

    hoisted.runOpenCodeHeadless.mockResolvedValue({
      success: false,
      generatedFiles: [],
      stdout: "",
      stderr: "erro fatal simulado",
      durationMs: 10,
      error: "Erro fatal simulado na 3a tentativa",
    });

    const ok = await processSingleLeadPreview(leadRow, {
      supabase: racingSupabase,
      guardIntervalMs: 5000,
      nowMs: Date.parse("2026-12-10T10:00:00.000Z"),
    });

    expect(ok).toBe(false);
    expect(leadRow.previa_status).toBe("PREVIA_CANCELADA");
    expect(hoisted.sendMessage).not.toHaveBeenCalled();

    // updatePreviewJobStage com expectedRunId obsoleto/cancelRequested não corrompe stages
    const staleStageRes = await updatePreviewJobStage(
      820,
      "tenant-cas",
      "vercel_deploy",
      { status: "done", detail: "stale write", expectedRunId: "run-cas-820" },
      { supabase, expectedRunId: "run-cas-820" },
    );
    const stagesAfter = ((staleStageRes?.preview_job as Record<string, unknown>)?.stages as Record<string, unknown>) || {};
    expect(stagesAfter.vercel_deploy).toBeUndefined();

    // patchLeadBusinessDetails em lead inexistente (após DELETE) retorna null sem ressuscitar
    const missingRes = await patchLeadBusinessDetails(
      999999,
      "tenant-cas",
      (bd) => ({ ...bd, preview_brand: { ghost: true } }),
      { supabase },
    );
    expect(missingRes).toBeNull();

    // provisionLeadWorkspace nunca sobrescreve PREVIA_CANCELADA de volta para GERANDO_WORKSPACE
    const wsOut = await fs.mkdtemp(path.join(os.tmpdir(), "prov-cas-"));
    createdDirs.push(wsOut);
    await provisionLeadWorkspace({
      lead: {
        id: 820,
        client_id: "tenant-cas",
        nome_negocio: "Clínica CAS Race",
        business_details: {},
      },
      customWorkspaceDir: wsOut,
      skipLiveScrape: true,
      supabaseClient: supabase,
    });
    expect(leadRow.previa_status).toBe("PREVIA_CANCELADA");
  });

  it("auditoria #236: deleteOrClearSitePreview preserva lead CRM real sem telefone (createdForPreview=false ou automation_id) e bloqueia preview_track cross-tenant", async () => {
    const crmNoPhoneExisting: Record<string, unknown> = {
      id: 830,
      client_id: "tenant-crm",
      remoteJid: null,
      telefone: null,
      nome_negocio: "Clínica CRM Sem Telefone",
      status: "qualificado",
      previa_status: "PREVIA_FALHOU",
      link_previa: "https://painel.test/p/tok-other-tenant",
      business_details: {
        enrichment: { email: "contato@clinica.com.br" },
        preview_job: { runId: "run-830", origin: "manual", createdForPreview: false, testMode: true },
        preview_deployment: { token: "tok-other-tenant" },
      },
    };

    const crmCapturedNoPhone: Record<string, unknown> = {
      id: 831,
      client_id: "tenant-crm",
      automation_id: "auto-maps-99",
      remoteJid: null,
      telefone: null,
      nome_negocio: "Escritório Captado Sem Telefone",
      status: "novo",
      previa_status: "PREVIA_CANCELADA",
      business_details: {
        _automationCapture: { automationId: "auto-maps-99" },
        preview_job: { runId: "run-831", origin: "manual", testMode: true },
      },
    };

    const appSettings = new Map<string, string>([
      [
        `${PREVIEW_TRACK_PREFIX}tok-other-tenant`,
        JSON.stringify({ clientId: "tenant-outro", targetUrl: "https://outro.vercel.app" }),
      ],
    ]);

    const { state, supabase } = createInMemorySupabase({
      leads: [crmNoPhoneExisting, crmCapturedNoPhone],
      appSettings,
    });

    const resExisting = await deleteOrClearSitePreview({
      clientId: "tenant-crm",
      leadId: 830,
      supabase,
    });
    expect(resExisting.ok).toBe(true);
    expect(resExisting.deletedRow).toBe(false);
    expect(resExisting.cleanedExternal.trackingRemoved).toBe(false);
    expect(state.leads.find((l) => l.id === 830)).toBeDefined();
    expect(crmNoPhoneExisting.previa_status).toBeNull();
    expect((crmNoPhoneExisting.business_details as Record<string, unknown>).enrichment).toEqual({
      email: "contato@clinica.com.br",
    });
    expect(state.appSettings.has(`${PREVIEW_TRACK_PREFIX}tok-other-tenant`)).toBe(true);

    const resCaptured = await deleteOrClearSitePreview({
      clientId: "tenant-crm",
      leadId: 831,
      supabase,
    });
    expect(resCaptured.ok).toBe(true);
    expect(resCaptured.deletedRow).toBe(false);
    expect(state.leads.find((l) => l.id === 831)).toBeDefined();
    expect(crmCapturedNoPhone.previa_status).toBeNull();
    expect((crmCapturedNoPhone.business_details as Record<string, unknown>)._automationCapture).toEqual({
      automationId: "auto-maps-99",
    });
  });
});
