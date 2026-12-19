// @vitest-environment node
import { EventEmitter } from "node:events";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EMPTY_KEYS, type AiKeys } from "@/lib/ai-keys";
import { resetGatewayCooldown } from "@/lib/gateway-cooldown";
import { isModelQuarantined } from "@/lib/ai-smart-free-router";
import { invalidateNvidiaModelsCache, seedNvidiaModelsCache } from "@/lib/nvidia-model-discovery";
import { invalidateOpenRouterModelsCache, seedOpenRouterModelsCache } from "@/lib/openrouter-model-discovery";

const spawnMockState = vi.hoisted(() => ({
  handler: null as null | ((cmd: string, args: string[], opts: unknown) => unknown),
}));

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return {
    ...actual,
    spawn: (...args: Parameters<typeof actual.spawn>) => {
      if (spawnMockState.handler) {
        return spawnMockState.handler(args[0], args[1] ?? [], args[2]) as ReturnType<typeof actual.spawn>;
      }
      return actual.spawn(...args);
    },
  };
});

const mockGetAiKeys = vi.fn<() => Promise<AiKeys>>();
const mockResolveGatewayCreds = vi.fn();
const mockListEndpointsForModel = vi.fn();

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

import {
  buildAutonomousSitePrompt,
  buildEditPrompt,
  buildOpenCodeRunArgs,
  buildOpenCodeSpawnEnv,
  buildWorkspaceOpencodeConfig,
  formatOpenCodeJsonEvent,
  resolveImpeccableCliCommand,
  runOpenCodeHeadless,
} from "../opencode-runner";
import {
  DEFAULT_OPENCODE_BRIDGE_STREAM_IDLE_MS,
  FALLBACK_STREAM_CONNECT_TIMEOUT_MS,
  candidateSupportsVision,
  clearOpenCodeBridgeSession,
  executeOpenCodeBridgeChat,
  getOpenCodeBridgeStreamIdleMs,
  isBridgeFailoverableStatus,
  modelRefSupportsVision,
  type OpenCodeBridgeChatOptions,
} from "../opencode-bridge";

function makeKeys(overrides: Partial<AiKeys> = {}): AiKeys {
  return {
    ...EMPTY_KEYS,
    ...overrides,
  };
}

function createFakeChildProcess(opts: { exitCode: number; stdout?: string; stderr?: string; onStart?: () => void }) {
  const child = new EventEmitter() as EventEmitter & {
    pid: number;
    stdout: EventEmitter;
    stderr: EventEmitter;
    kill: ReturnType<typeof vi.fn>;
  };
  child.pid = 99999;
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.kill = vi.fn(() => true);

  queueMicrotask(() => {
    opts.onStart?.();
    if (opts.stdout) child.stdout.emit("data", Buffer.from(opts.stdout, "utf-8"));
    if (opts.stderr) child.stderr.emit("data", Buffer.from(opts.stderr, "utf-8"));
    child.emit("close", opts.exitCode);
  });

  return child;
}

describe("Forensic Hardening — Docker, OpenCode Runner & Bridge", () => {
  const originalEnv = { ...process.env };
  const originalFetch = globalThis.fetch;
  const createdDirs: string[] = [];

  beforeEach(() => {
    resetGatewayCooldown();
    vi.clearAllMocks();
    spawnMockState.handler = null;
    process.env = { ...originalEnv };
    delete process.env.OPENCODE_BRIDGE_STREAM_IDLE_MS;
    delete process.env.OPENCODE_BRIDGE_TIMEOUT_MS;
    Object.assign(process.env, { NODE_ENV: "test" });

    mockGetAiKeys.mockResolvedValue(makeKeys());
    mockResolveGatewayCreds.mockResolvedValue({ baseUrl: "", apiKey: null, fallbackModelRef: null });
    mockListEndpointsForModel.mockResolvedValue([]);
  });

  afterEach(async () => {
    spawnMockState.handler = null;
    invalidateNvidiaModelsCache();
    invalidateOpenRouterModelsCache();
    process.env = { ...originalEnv };
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
    for (const dir of createdDirs.splice(0)) {
      await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  });

  describe("1. Dockerfile e docker-compose.yml — PUPPETEER_DANGEROUS_NO_SANDBOX=1", () => {
    it("exporta PUPPETEER_DANGEROUS_NO_SANDBOX=1 no Dockerfile (stage runner e worker) e libera review jpg/jpeg/webp", async () => {
      const dockerfile = await fs.readFile(path.join(process.cwd(), "Dockerfile"), "utf-8");

      const runnerIdx = dockerfile.indexOf("FROM runtime-base AS runner");
      expect(runnerIdx).toBeGreaterThan(-1);
      const runnerStage = dockerfile.slice(runnerIdx);
      expect(runnerStage).toContain("PUPPETEER_DANGEROUS_NO_SANDBOX=1");
      expect(runnerStage).toContain('".impeccable/review/*.jpg": "allow"');
      expect(runnerStage).toContain('".impeccable/review/*.jpeg": "allow"');
      expect(runnerStage).toContain('".impeccable/review/*.webp": "allow"');

      const workerIdx = dockerfile.indexOf("FROM runtime-base AS autonomous-site-worker");
      expect(workerIdx).toBeGreaterThan(-1);
      const workerStage = dockerfile.slice(workerIdx, runnerIdx);
      expect(workerStage).toContain("PUPPETEER_DANGEROUS_NO_SANDBOX=1");
    });

    it("exporta PUPPETEER_DANGEROUS_NO_SANDBOX=1 em app e autonomous-site-worker no docker-compose.yml sem duplicação", async () => {
      const compose = await fs.readFile(path.join(process.cwd(), "docker-compose.yml"), "utf-8");

      const appStart = compose.indexOf("  app:");
      const workerStart = compose.indexOf("  autonomous-site-worker:");
      const mmzapStart = compose.indexOf("  mmzap-browser-worker:");
      expect(appStart).toBeGreaterThan(-1);
      expect(workerStart).toBeGreaterThan(appStart);
      expect(mmzapStart).toBeGreaterThan(workerStart);

      const appBlock = compose.slice(appStart, workerStart);
      const workerBlock = compose.slice(workerStart, mmzapStart);

      expect(appBlock.match(/PUPPETEER_DANGEROUS_NO_SANDBOX=1/g)).toHaveLength(1);
      expect(workerBlock.match(/PUPPETEER_DANGEROUS_NO_SANDBOX=1/g)).toHaveLength(1);
    });
  });

  describe("2. opencode-runner — env, config soberana, permissões, prompts e exit code", () => {
    it("buildOpenCodeSpawnEnv libera PUPPETEER_DANGEROUS_NO_SANDBOX e IMPECCABLE_BROWSER, aplica default no Linux e apaga OPENCODE_CONFIG externo quando workspaceDir é definido", () => {
      const linuxEnv = buildOpenCodeSpawnEnv(
        {
          PATH: "/usr/bin",
          HOME: "/home/worker",
          OPENCODE_CONFIG: "/app/.opencode/opencode.json",
          IMPECCABLE_BROWSER: "/usr/bin/chromium",
        },
        { baseUrl: "http://127.0.0.1:3000/api/internal/opencode-ai/v1", token: "ocb1.tok" },
        { workspaceDir: "/tmp/ws-lead-1", platform: "linux" },
      );

      expect(linuxEnv.PUPPETEER_DANGEROUS_NO_SANDBOX).toBe("1");
      expect(linuxEnv.IMPECCABLE_BROWSER).toBe("/usr/bin/chromium");
      expect(linuxEnv.OPENCODE_CONFIG).toBeUndefined();
      expect(linuxEnv.OPENCODE_CONFIG_DIR).toBe(path.join("/tmp/ws-lead-1", ".opencode"));
      expect(linuxEnv.OPENCODE_TEST_HOME).toBe("/tmp/ws-lead-1");
      expect(linuxEnv.PATH).toContain(path.join("/tmp/ws-lead-1", ".opencode", "skills", "impeccable", "scripts"));

      // No Windows não força default PUPPETEER_DANGEROUS_NO_SANDBOX se não vier do sourceEnv, mas repassa se vier
      const winDefault = buildOpenCodeSpawnEnv(
        { PATH: "C:\\Windows", OPENCODE_CONFIG: "C:\\global\\opencode.json" },
        undefined,
        { workspaceDir: "C:\\tmp\\ws-win", platform: "win32" },
      );
      expect(winDefault.PUPPETEER_DANGEROUS_NO_SANDBOX).toBeUndefined();
      expect(winDefault.OPENCODE_CONFIG).toBeUndefined();

      const winExplicit = buildOpenCodeSpawnEnv(
        { PUPPETEER_DANGEROUS_NO_SANDBOX: "1", IMPECCABLE_BROWSER: "C:\\chrome.exe" },
        undefined,
        { platform: "win32" },
      );
      expect(winExplicit.PUPPETEER_DANGEROUS_NO_SANDBOX).toBe("1");
      expect(winExplicit.IMPECCABLE_BROWSER).toBe("C:\\chrome.exe");
    });

    it("buildWorkspaceOpencodeConfig define limit { context: 200000, output: 24576 } no bridge (evita compactação prematura) e libera .impeccable/review/*.{jpg,jpeg,webp}", () => {
      const cfg = buildWorkspaceOpencodeConfig({
        bridge: {
          baseUrl: "http://127.0.0.1:3000/api/internal/opencode-ai/v1",
          token: "ocb1.tok",
          buildModelRef: "openrouter:nvidia/nemotron-3.5-super-vl:free",
        },
      });

      const provider = cfg.provider as Record<
        string,
        { models?: Record<string, { limit?: { context: number; output: number } }> }
      >;
      for (const slot of ["build", "repair", "small"]) {
        expect(provider["painel-sdr"]?.models?.[slot]?.limit).toEqual({
          context: 200000,
          output: 24576,
        });
      }

      const readPerm = (cfg.permission as { read: Record<string, string> }).read;
      expect(readPerm[".impeccable/review/*"]).toBe("allow");
      expect(readPerm[".impeccable/review/**"]).toBe("allow");
      expect(readPerm[".impeccable/review/*.jpg"]).toBe("allow");
      expect(readPerm[".impeccable/review/*.jpeg"]).toBe("allow");
      expect(readPerm[".impeccable/review/*.webp"]).toBe("allow");
      expect(readPerm["fotos/**"]).toBe("deny");

      const jpgReviewLog = formatOpenCodeJsonEvent(
        JSON.stringify({
          type: "tool_use",
          part: { tool: "read", state: { input: { filePath: ".impeccable/review/mobile.webp" } } },
        }),
      );
      expect(jpgReviewLog?.source).toBe("impeccable");
      expect(jpgReviewLog?.message).toContain("mobile.webp");
    });

    it("corrige impCmd no Windows (sem '& ') e remove path POSIX hardcoded em buildEditPrompt", () => {
      const winCmd = resolveImpeccableCliCommand("win32");
      expect(winCmd).not.toContain("& ");
      expect(winCmd).not.toContain('"');
      expect(winCmd).toContain("impeccable.cmd");

      const linuxCmd = resolveImpeccableCliCommand("linux");
      expect(linuxCmd).toBe("./.opencode/skills/impeccable/scripts/impeccable");

      const winBuildPrompt = buildAutonomousSitePrompt({
        leadName: "Vidraçaria Araújo",
        niche: "Vidraçaria",
        platform: "win32",
      });
      expect(winBuildPrompt).not.toContain('& "');
      expect(winBuildPrompt).toContain(winCmd);

      const winEditPrompt = buildEditPrompt({
        leadName: "Vidraçaria Araújo",
        instruction: "Corrigir menu mobile",
        platform: "win32",
      });
      expect(winEditPrompt).not.toContain('& "');
      expect(winEditPrompt).toContain(`${winCmd} detect --json index.html`);

      const linuxEditPrompt = buildEditPrompt({
        leadName: "Vidraçaria Araújo",
        instruction: "Corrigir menu mobile",
        platform: "linux",
      });
      expect(linuxEditPrompt).toContain(`${linuxCmd} detect --json index.html`);
    });

    it("buildAutonomousSitePrompt exige caminhos literais ./fotos/, favicon inline, higiene de dados e soberania headless; buildOpenCodeRunArgs(repair) remove 'até zerar'", () => {
      const prompt = buildAutonomousSitePrompt({
        leadName: "União Locação",
        niche: "Locação de Equipamentos",
        buildStage: "preview",
      });

      // Caminhos literais e proibição de interpolação dinâmica
      expect(prompt).toContain("caminhos literais explícitos");
      expect(prompt).toContain("./fotos/<nome>");
      expect(prompt).toMatch(/PROIBIDO.*interpola[çc][ãa]o din[âa]mica/i);

      // Favicon SVG inline
      expect(prompt).toContain('<link rel="icon" href="data:image/svg+xml,...">');
      expect(prompt).toContain("favicon.ico");

      // Higiene de dados e veracidade
      expect(prompt).toContain("· ");
      expect(prompt).toContain("55...");
      expect(prompt).toContain("Fundada em 2026");
      expect(prompt).toContain("1★");
      expect(prompt).toContain("horários de funcionamento");
      expect(prompt).toContain("mix-blend-mode: multiply");
      expect(prompt).toContain("sem preço de criação");
      expect(prompt).toContain("estágio preview");
      expect(prompt).toContain("Sem vínculo com plataformas");

      // Sobrescrita explícita de passos interativos de new-work.md
      expect(prompt).toMatch(/sobrescreve qualquer passo interativo.*new-work\.md/i);
      expect(prompt).toContain("serve-question");
      expect(prompt).toContain("impeccable-finish-reviewer");

      // Modo repair alinhado com REPAIR_AGENTS_MD (sem "até zerar")
      const repairArgs = buildOpenCodeRunArgs({
        mode: "repair",
        attachments: {
          docFiles: [],
          imageFiles: [],
          contactSheetsCount: 0,
          individualPhotosCount: 0,
          hasCatalog: false,
        },
        cliModelArg: "painel-sdr/repair",
      });
      const repairInstruction = repairArgs[repairArgs.length - 1];
      expect(repairInstruction).not.toMatch(/at[ée]\s+zerar/i);
      expect(repairInstruction).toContain("SOMENTE os defeitos");
      expect(repairInstruction).toContain("PROMPT.md");
    });

    it("runOpenCodeHeadless no modo build NÃO promove exit code !== 0 para success: true mesmo com index.html no disco", async () => {
      const ws = await fs.mkdtemp(path.join(os.tmpdir(), "forensic-runner-exit-"));
      createdDirs.push(ws);
      const validHtml = "<!doctype html><html lang=\"pt-BR\"><head><title>X</title></head><body><h1>Parcial</h1></body></html>";
      await fs.writeFile(path.join(ws, "index.html"), validHtml, "utf-8");

      spawnMockState.handler = () =>
        createFakeChildProcess({
          exitCode: 1,
          stderr: "Processo encerrado abruptamente no meio da execução",
        });

      const failedRun = await runOpenCodeHeadless({
        workspaceDir: ws,
        mode: "build",
        leadName: "Teste Crash",
        niche: "Serviços",
        bridge: {
          baseUrl: "http://127.0.0.1:3000/api/internal/opencode-ai/v1",
          token: "ocb1.tok",
          buildModelRef: "gemini-2.5-pro",
        },
      });

      expect(failedRun.success).toBe(false);
      expect(failedRun.generatedFiles).toContain("index.html");
      expect(failedRun.error).toContain("código 1");

      // Quando code === 0 e index.html existe, retorna success: true
      spawnMockState.handler = () =>
        createFakeChildProcess({
          exitCode: 0,
          stdout: JSON.stringify({ type: "tool_use", part: { tool: "skill", state: { input: { name: "impeccable" } } } }) + "\n",
        });

      const okRun = await runOpenCodeHeadless({
        workspaceDir: ws,
        mode: "build",
        leadName: "Teste Ok",
        niche: "Serviços",
        bridge: {
          baseUrl: "http://127.0.0.1:3000/api/internal/opencode-ai/v1",
          token: "ocb1.tok",
          buildModelRef: "gemini-2.5-pro",
        },
      });

      expect(okRun.success).toBe(true);
      expect(okRun.error).toBeUndefined();
    });
  });

  describe("3. opencode-bridge — requireVision, stickyRef multimodal, timeouts SSE e HTTP 400 context_length", () => {
    it("eleva FALLBACK_STREAM_CONNECT_TIMEOUT_MS para 90_000 e DEFAULT_OPENCODE_BRIDGE_STREAM_IDLE_MS para 120_000", () => {
      expect(FALLBACK_STREAM_CONNECT_TIMEOUT_MS).toBe(90_000);
      expect(DEFAULT_OPENCODE_BRIDGE_STREAM_IDLE_MS).toBe(120_000);
      expect(getOpenCodeBridgeStreamIdleMs()).toBe(120_000);
    });

    it("requireVision: true nunca remove imagens, falha com erro claro se só houver modelo text-only", async () => {
      mockGetAiKeys.mockResolvedValue(
        makeKeys({
          openrouter: "sk-or-only-text",
          openrouterKeys: ["sk-or-only-text"],
        }),
      );
      seedOpenRouterModelsCache([
        {
          id: "z-ai/glm-5.3:free",
          name: "GLM 5.3 Free",
          supportsTools: true,
          isFree: true,
          inputModalities: ["text"],
          outputModalities: ["text"],
        },
      ]);

      const fetchSpy = vi.fn();
      globalThis.fetch = fetchSpy as unknown as typeof fetch;

      const options: OpenCodeBridgeChatOptions = {
        resolvedModelRef: "openrouter:z-ai/glm-5.3:free",
        requireVision: true,
      };
      const res = await executeOpenCodeBridgeChat(
        {
          messages: [
            {
              role: "user",
              content: [
                { type: "text", text: "Detecte a logo" },
                { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } },
              ],
            },
          ],
          stream: false,
        },
        options,
      );

      expect(res.ok).toBe(false);
      expect(res.status).toBe(400);
      expect(fetchSpy).not.toHaveBeenCalled();
      if (!res.ok) {
        expect(res.error).toMatch(/vis[ãa]o|requireVision/i);
      }
    });

    it("requireVision: true pula degrau text-only em combo e faz failover para candidato com visão preservando imagens", async () => {
      mockGetAiKeys.mockResolvedValue(
        makeKeys({
          openrouterKeys: ["sk-or-1"],
          gemini: "gem-vision-key",
          aiCombos: [
            {
              id: "vision-combo",
              name: "Vision Combo",
              models: [
                { modelRef: "openrouter:z-ai/glm-5.3:free", enabled: true },
                { modelRef: "openrouter:anthropic/claude-sonnet-4", enabled: true },
                { modelRef: "gemini-2.5-pro", enabled: true },
              ],
            },
          ],
        }),
      );

      const seenModels: string[] = [];
      const seenPayloads: Array<Record<string, unknown>> = [];

      globalThis.fetch = vi.fn(async (_url, init) => {
        const body = JSON.parse(String(init?.body || "{}")) as Record<string, unknown>;
        seenModels.push(String(body.model || ""));
        seenPayloads.push(body);

        // Simula 1º candidato com nome de visão rejeitando imagem em runtime:
        // com requireVision=true, NÃO pode remover imagens e reenviar para o mesmo candidato; deve ir ao próximo!
        if (body.model === "anthropic/claude-sonnet-4") {
          return new Response(
            JSON.stringify({ error: { message: "No endpoints found that support image input" } }),
            { status: 400, headers: { "Content-Type": "application/json" } },
          );
        }

        return new Response(
          JSON.stringify({
            id: "chatcmpl-vision-ok",
            choices: [{ index: 0, message: { role: "assistant", content: '{"logo":{"found":true}}' } }],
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
                { type: "text", text: "Analise os screenshots" },
                { type: "image_url", image_url: { url: "data:image/jpeg;base64,BBBB" } },
              ],
            },
          ],
          stream: false,
        },
        {
          resolvedModelRef: "combo:vision-combo",
          requireVision: true,
        },
      );

      expect(res.ok).toBe(true);
      // Pulou z-ai/glm-5.3:free direto, tentou claude-sonnet-4 UMA vez (sem strip retry) e migrou para gemini-2.5-pro
      expect(seenModels).toEqual(["anthropic/claude-sonnet-4", "gemini-2.5-pro"]);
      for (const payload of seenPayloads) {
        const msgs = payload.messages as Array<{ content: Array<{ type: string }> }>;
        expect(msgs[0].content.some((p) => p.type === "image_url")).toBe(true);
      }
      if (res.ok && !res.stream) {
        expect(res.modelUsed).toBe("gemini-2.5-pro");
      }
    });

    it("nunca reutiliza stickyRef text-only em turno multimodal (ex.: leitura de .impeccable/review/*.png)", async () => {
      mockGetAiKeys.mockResolvedValue(
        makeKeys({
          openrouter: "sk-or-1",
          openrouterKeys: ["sk-or-1"],
          nvidia: "nvapi-1",
          nvidiaAccounts: [{ id: "nv1", label: "NV1", apiKey: "nvapi-1" }],
        }),
      );

      // Seed: GLM 5.3 text-only com maior score de texto (para ser eleito no turno 1 sem imagem),
      // e Nemotron 3.5 VL com visão (para ser eleito no turno 2 com screenshot .impeccable/review/*.png).
      seedOpenRouterModelsCache([
        {
          id: "z-ai/glm-5.3:free",
          name: "GLM 5.3 Ultra 550B",
          contextLength: 131_072,
          supportsTools: true,
          isFree: true,
          inputModalities: ["text"],
          outputModalities: ["text"],
        },
      ]);
      seedNvidiaModelsCache([
        {
          id: "nvidia/nemotron-3.5-super-vl-120b-a12b",
          name: "Nemotron 3.5 Super VL 120B",
          contextLength: 131_072,
          supportsTools: true,
          supportsVision: true,
          inputModalities: ["text", "image"],
          isFreeEndpoint: true,
          available: true,
        },
      ]);

      expect(candidateSupportsVision({ provider: "openrouter", rawId: "z-ai/glm-5.3:free" })).toBe(false);
      expect(modelRefSupportsVision("openrouter:z-ai/glm-5.3:free")).toBe(false);
      expect(modelRefSupportsVision("nvidia:nvidia/nemotron-3.5-super-vl-120b-a12b")).toBe(true);

      const calledModels: string[] = [];
      globalThis.fetch = vi.fn(async (_url, init) => {
        const body = JSON.parse(String(init?.body || "{}")) as Record<string, unknown>;
        calledModels.push(String(body.model || ""));
        return new Response(
          JSON.stringify({
            id: `chatcmpl-${calledModels.length}`,
            choices: [{ index: 0, message: { role: "assistant", content: "OK" } }],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }) as typeof fetch;

      const sessionKey = "sticky-multimodal-job:build";

      // Turno 1: apenas texto -> seleciona e fixa stickyRef no modelo text-only
      const turn1 = await executeOpenCodeBridgeChat(
        {
          tools: [{ type: "function", function: { name: "write", parameters: {} } }],
          messages: [{ role: "user", content: "Gere o HTML inicial" }],
          stream: false,
        },
        { resolvedModelRef: "auto:free", sessionKey },
      );
      expect(turn1.ok).toBe(true);
      expect(calledModels[0]).toBe("z-ai/glm-5.3:free");

      // Turno 2: agente leu .impeccable/review/desktop.png (turno multimodal) -> NÃO pode reutilizar stickyRef text-only!
      const turn2 = await executeOpenCodeBridgeChat(
        {
          tools: [{ type: "function", function: { name: "edit", parameters: {} } }],
          messages: [
            {
              role: "user",
              content: [
                { type: "text", text: "Inspecione .impeccable/review/desktop.png" },
                { type: "image_url", image_url: { url: "data:image/png;base64,CCCC" } },
              ],
            },
          ],
          stream: false,
        },
        { resolvedModelRef: "auto:free", sessionKey },
      );
      expect(turn2.ok).toBe(true);
      expect(calledModels).toEqual(["z-ai/glm-5.3:free", "nvidia/nemotron-3.5-super-vl-120b-a12b"]);
      expect(isModelQuarantined("openrouter", "z-ai/glm-5.3:free")).toBe(false);

      clearOpenCodeBridgeSession(sessionKey);
    });

    it("trata HTTP 400 de context_length_exceeded / maximum context length / context window como failoverável sem quarentena falsa", async () => {
      expect(isBridgeFailoverableStatus(400, "context_length_exceeded: max 128000 tokens")).toBe(true);
      expect(isBridgeFailoverableStatus(400, "This model's maximum context length is 128000 tokens")).toBe(true);
      expect(isBridgeFailoverableStatus(400, "Input exceeds context window limit")).toBe(true);
      expect(isBridgeFailoverableStatus(400, "Invalid temperature parameter")).toBe(false);

      mockGetAiKeys.mockResolvedValue(
        makeKeys({
          openrouterKeys: ["sk-or-key-1", "sk-or-key-2"],
          gemini: "gem-1m-key",
          aiCombos: [
            {
              id: "ctx-combo",
              name: "Context Failover Combo",
              models: [
                { modelRef: "openrouter:anthropic/claude-sonnet-4", enabled: true },
                { modelRef: "gemini-2.5-pro", enabled: true },
              ],
            },
          ],
        }),
      );

      const calledAuthAndModels: Array<{ auth: string; model: string }> = [];
      globalThis.fetch = vi.fn(async (_url, init) => {
        const headers = (init?.headers || {}) as Record<string, string>;
        const body = JSON.parse(String(init?.body || "{}")) as Record<string, unknown>;
        const model = String(body.model || "");
        calledAuthAndModels.push({ auth: headers.Authorization || "", model });

        if (model === "anthropic/claude-sonnet-4") {
          return new Response(
            JSON.stringify({
              error: {
                message: "This model's maximum context length is 128000 tokens (context_length_exceeded).",
              },
            }),
            { status: 400, headers: { "Content-Type": "application/json" } },
          );
        }

        return new Response(
          JSON.stringify({
            id: "chatcmpl-large-ctx",
            choices: [{ index: 0, message: { role: "assistant", content: "Sucesso com 1M context" } }],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }) as typeof fetch;

      const res = await executeOpenCodeBridgeChat(
        {
          messages: [{ role: "user", content: "Prompt grande com histórico" }],
          stream: false,
        },
        { resolvedModelRef: "combo:ctx-combo", sessionKey: "ctx-failover:build" },
      );

      expect(res.ok).toBe(true);
      // Deve pular direto da 1ª chave do modelo 128k para o próximo candidato (sem gastar a 2ª chave do mesmo modelo)
      expect(calledAuthAndModels).toEqual([
        { auth: "Bearer sk-or-key-1", model: "anthropic/claude-sonnet-4" },
        { auth: "Bearer gem-1m-key", model: "gemini-2.5-pro" },
      ]);
      // Não coloca o modelo menor em quarentena permanente
      expect(isModelQuarantined("openrouter", "anthropic/claude-sonnet-4")).toBe(false);
      if (res.ok && !res.stream) {
        expect(res.modelUsed).toBe("gemini-2.5-pro");
      }

      clearOpenCodeBridgeSession("ctx-failover:build");
    });
  });
});
