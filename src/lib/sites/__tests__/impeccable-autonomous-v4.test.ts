// @vitest-environment node
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EMPTY_KEYS, type AiKeys } from "@/lib/ai-keys";
import { resetGatewayCooldown } from "@/lib/gateway-cooldown";
import { invalidateNvidiaModelsCache } from "@/lib/nvidia-model-discovery";
import { invalidateOpenRouterModelsCache, seedOpenRouterModelsCache } from "@/lib/openrouter-model-discovery";

const hoisted = vi.hoisted(() => ({
  mockGetAiKeys: vi.fn<() => Promise<AiKeys>>(),
  mockResolveGatewayCreds: vi.fn(),
  mockListEndpointsForModel: vi.fn(),
  mockRunOpenCodeHeadless: vi.fn(),
  mockDetectImpeccableAntiPatterns: vi.fn(),
}));

vi.mock("@/lib/ai-keys", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/ai-keys")>();
  return {
    ...actual,
    getAiKeys: () => hoisted.mockGetAiKeys(),
  };
});

vi.mock("@/lib/ai-provider", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/ai-provider")>();
  return {
    ...actual,
    resolveGatewayCreds: (...args: unknown[]) => hoisted.mockResolveGatewayCreds(...args),
  };
});

vi.mock("@/lib/gateway-model-discovery", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/gateway-model-discovery")>();
  return {
    ...actual,
    listEndpointsForModel: (...args: unknown[]) => hoisted.mockListEndpointsForModel(...args),
  };
});

vi.mock("@/lib/supabase_admin", () => ({
  supabaseAdmin: null,
}));

vi.mock("../impeccable-detector", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../impeccable-detector")>();
  return {
    ...actual,
    detectImpeccableAntiPatterns: (...args: unknown[]) =>
      hoisted.mockDetectImpeccableAntiPatterns(...args),
  };
});

vi.mock("../opencode-runner", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../opencode-runner")>();
  return {
    ...actual,
    runOpenCodeHeadless: (...args: unknown[]) => hoisted.mockRunOpenCodeHeadless(...args),
  };
});

import { POST as chatCompletionsPost } from "@/app/api/internal/opencode-ai/v1/chat/completions/route";
import {
  clearOpenCodeBridgeSession,
  executeOpenCodeBridgeChat,
  getBridgeSessionTriedModels,
  resetOpenCodeBridgeSessionsForTests,
} from "../opencode-bridge";
import { signOpenCodeBridgeToken, verifyOpenCodeBridgeToken } from "../opencode-bridge-auth";
import {
  DEFAULT_OPENCODE_BUILD_TIMEOUT_MS,
  DEFAULT_OPENCODE_INACTIVITY_TIMEOUT_MS,
  DEFAULT_OPENCODE_REPAIR_TIMEOUT_MS,
  DEFAULT_OPENCODE_REVIEW_TIMEOUT_MS,
  buildAutonomousSitePrompt,
  buildFinishReviewPrompt,
  buildWorkspaceOpencodeConfig,
  formatOpenCodeJsonEvent,
  parseImpeccableFinishVerdict,
  resolveOpenCodeInactivityTimeoutMs,
  resolveOpenCodeTimeoutMs,
} from "../opencode-runner";
import { evaluateSiteQuality, generateSiteWithAutoCorrection, type QaBrowserSession } from "../site-generation-loop";
import { auditHtmlMotionSignals, buildQualityCorrectionPrompt, scanHtmlStatic } from "../site-quality-gate";
import { generateAgentsMdForWorkspace } from "../workspace-provisioner";

const tempDirs: string[] = [];
const originalFetch = globalThis.fetch;

async function mkTmp(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function buildHealthyAnimatedHtml(extraHead = "", extraBody = "", extraCss = ""): string {
  return `<!doctype html>
<html lang="pt-BR">
<head>
  <meta charset="utf-8" />
  <meta name="robots" content="noindex, nofollow" />
  <title>União Locação de Máquinas</title>
  ${extraHead}
  <style>
    *, *::before, *::after { box-sizing: border-box; }
    html, body { margin: 0; padding: 0; overflow-x: clip; width: 100%; font-family: "Instrument Serif", Georgia, serif; }
    @keyframes heroReveal { from { transform: translateY(12px); } to { transform: translateY(0); } }
    .hero-title { animation: heroReveal 650ms cubic-bezier(0.16, 1, 0.3, 1) both; }
    .card:hover .card-surface { transform: translateY(-3px); transition: transform 220ms cubic-bezier(0.16, 1, 0.3, 1); }
    @media (prefers-reduced-motion: reduce) {
      .hero-title, .card:hover .card-surface { animation: none; transition: none; transform: none; }
    }
    ${extraCss}
  </style>
</head>
<body>
  <header>
    <nav><a href="#servicos">Serviços</a></nav>
    <button id="menu-btn" aria-label="Menu">Menu</button>
  </header>
  <main>
    <h1 class="hero-title">União Locação de Máquinas Pesadas</h1>
    <img src="./fotos/foto-01.jpg" alt="Escavadeira" width="600" height="400" />
    <img src="./fotos/foto-02.jpg" alt="Retroescavadeira" width="600" height="400" />
    <img src="./fotos/foto-03.jpg" alt="Compactador" width="600" height="400" />
    <a href="https://wa.me/5527999999999">Orçamento no WhatsApp</a>
    <a href="https://www.google.com/maps/search/?api=1&query=Vila+Velha">Ver no Maps</a>
    <details><summary>Qual o prazo de entrega?</summary><div>Entregamos no mesmo dia na Grande Vitória.</div></details>
    ${extraBody}
  </main>
  <script>document.getElementById("menu-btn")?.addEventListener("click", function () {});</script>
</body>
</html>`;
}

beforeEach(() => {
  vi.clearAllMocks();
  resetGatewayCooldown();
  resetOpenCodeBridgeSessionsForTests();
  invalidateOpenRouterModelsCache();
  invalidateNvidiaModelsCache();
  hoisted.mockDetectImpeccableAntiPatterns.mockResolvedValue({
    clean: true,
    issuesCount: 0,
    blockingIssues: 0,
    advisoryIssues: 0,
    issues: [],
    findings: [],
    rawOutput: "[]",
  });
});

afterEach(async () => {
  globalThis.fetch = originalFetch;
  delete process.env.OPENCODE_BUILD_TIMEOUT_MS;
  delete process.env.OPENCODE_INACTIVITY_TIMEOUT_MS;
  clearOpenCodeBridgeSession("job-v4");
  await Promise.all(
    tempDirs.splice(0, tempDirs.length).map((dir) => fs.rm(dir, { recursive: true, force: true }).catch(() => {}))
  );
});

describe("Impeccable Autônomo V4 — Timeouts, Animate, Finish Reviewer, Snippets & Bridge", () => {
  it("1. timeouts por relógio fixo são 0 por padrão e watchdog de inatividade usa 360_000ms (aceitando '0' no env)", () => {
    expect(DEFAULT_OPENCODE_BUILD_TIMEOUT_MS).toBe(0);
    expect(DEFAULT_OPENCODE_REPAIR_TIMEOUT_MS).toBe(0);
    expect(DEFAULT_OPENCODE_REVIEW_TIMEOUT_MS).toBe(0);
    expect(DEFAULT_OPENCODE_INACTIVITY_TIMEOUT_MS).toBe(360_000);
    expect(resolveOpenCodeTimeoutMs("build")).toBe(0);
    expect(resolveOpenCodeTimeoutMs("review")).toBe(0);
    expect(resolveOpenCodeInactivityTimeoutMs()).toBe(360_000);

    process.env.OPENCODE_BUILD_TIMEOUT_MS = "0";
    process.env.OPENCODE_INACTIVITY_TIMEOUT_MS = "0";
    expect(resolveOpenCodeTimeoutMs("build")).toBe(0);
    expect(resolveOpenCodeInactivityTimeoutMs()).toBe(0);
  });

  it("2. buildWorkspaceOpencodeConfig libera motion-capture/review/repair-2..4 e trava escrita em mode='review'", () => {
    const buildCfg = buildWorkspaceOpencodeConfig({
      mode: "build",
      bridge: {
        baseUrl: "http://127.0.0.1:3000/api/internal/opencode-ai/v1",
        token: "tok",
        buildModelRef: "openrouter:nvidia/nemotron-3.5-super-vl:free",
        repairModelRef: "openrouter:z-ai/glm-5.3:free",
        reviewModelRef: "openrouter:nvidia/nemotron-3.5-super-vl:free",
        smallModelRef: "openrouter:nvidia/nemotron-3.5-super-vl:free",
      },
    }) as {
      permission: { bash: Record<string, string> };
      provider: { "painel-sdr": { models: Record<string, unknown> } };
    };
    expect(buildCfg.permission.bash["*impeccable motion-capture*"]).toBe("allow");
    expect(Object.keys(buildCfg.provider["painel-sdr"].models)).toEqual(
      expect.arrayContaining(["build", "repair", "repair-2", "repair-3", "repair-4", "review", "small"])
    );

    const reviewCfg = buildWorkspaceOpencodeConfig({ mode: "review" }) as {
      permission: Record<string, unknown>;
    };
    expect(reviewCfg.permission.write).toBe("deny");
    expect(reviewCfg.permission.edit).toBe("deny");
    expect(reviewCfg.permission.bash).toBe("deny");
    expect(reviewCfg.permission.question).toBe("deny");
  });

  it("3. Prompts de build e AGENTS.md incluem reference/animate.md, Focal Moment e conteúdo visível por padrão", () => {
    const prompt = buildAutonomousSitePrompt({
      leadName: "União Locação",
      niche: "Locação de Máquinas",
    });
    expect(prompt).toContain("reference/animate.md");
    expect(prompt).toContain("Focal Moment");
    expect(prompt).toContain("prefers-reduced-motion");
    expect(prompt).toContain("Adendo Headless");
    expect(prompt).toContain("Finish Reviewer");

    const agents = generateAgentsMdForWorkspace(
      "União Locação",
      {
        logo: { found: false, relativePath: null, fileName: null, backgroundType: "unknown", treatment: "none", hasAlpha: false, cornerHex: null, confidence: 0, reason: "" },
        palette: { mode: "light", bg: "#fff", surface: "#f5f5f5", text: "#111", primary: "#c2410c", secondary: "#334155", accent: "#ea580c" },
        visionUsed: false,
      } as never,
      {
        photosCount: 6,
        buildStage: "preview",
      }
    );
    expect(agents).toContain("reference/animate.md");
    expect(agents).toContain("Focal Moment");
  });

  it("4. site-quality-gate detecta <details>/<summary> malformado, audita sinais de motion e extrai snippets L###", () => {
    const badHtml = buildHealthyAnimatedHtml(
      "",
      `<section id="faq"><details><summary>Pergunta aberta</section>`
    );
    const badViolations = scanHtmlStatic(badHtml, { buildStage: "preview", requirePhotos: true });
    expect(badViolations.some((v) => v.code === "malformed-details-summary")).toBe(true);

    const goodHtml = buildHealthyAnimatedHtml();
    const goodViolations = scanHtmlStatic(goodHtml, { buildStage: "preview", requirePhotos: true });
    expect(goodViolations.some((v) => v.code === "malformed-details-summary")).toBe(false);

    const motion = auditHtmlMotionSignals(goodHtml);
    expect(motion.keyframesCount).toBe(1);
    expect(motion.transitionCount).toBeGreaterThanOrEqual(1);
    expect(motion.hasEaseOutBezier).toBe(true);
    expect(motion.hasReducedMotion).toBe(true);

    const repairPrompt = buildQualityCorrectionPrompt(
      badViolations.filter((v) => v.code === "malformed-details-summary"),
      1,
      4,
      badHtml
    );
    expect(repairPrompt).toContain("## Trechos exatos do index.html atual (com número de linha)");
    expect(repairPrompt).toMatch(/L\d{3}:/);
    expect(repairPrompt).toContain("<details>");
  });

  it("5. parseImpeccableFinishVerdict interpreta ship, fix, rebuild, recapture e entradas inválidas", () => {
    const ship = parseImpeccableFinishVerdict(`disposition: ship\n## evidence\nPrints OK\n## material_fixes\nnone\n## keep\n- Hero e paleta`);
    expect(ship.parsed).toBe(true);
    expect(ship.disposition).toBe("ship");
    expect(ship.materialFixes).toEqual([]);
    expect(ship.keep).toEqual(["Hero e paleta"]);

    const fix = parseImpeccableFinishVerdict(
      `**disposition:** fix\n## evidence\nDesktop OK\n## material_fixes\n1. #menu-btn — aumentar contraste para >= 4.5:1\n2. footer — remover texto quebrado\n## keep\n- Foto hero`
    );
    expect(fix.parsed).toBe(true);
    expect(fix.disposition).toBe("fix");
    expect(fix.materialFixes).toHaveLength(2);
    expect(fix.materialFixes[0]).toContain("#menu-btn");

    const invalid = parseImpeccableFinishVerdict("parecer sem linha de veredito");
    expect(invalid.parsed).toBe(false);
    expect(invalid.disposition).toBe("unknown");

    const reviewPrompt = buildFinishReviewPrompt({
      leadName: "União Locação",
      sensorSummary: "CSS válido: sim",
      motionSummary: "@keyframes=1",
      isVerdictPass: true,
      priorMaterialFixes: ["#menu-btn — contraste"],
    });
    expect(reviewPrompt).toContain("VERDICT PASS");
    expect(reviewPrompt).toContain("#menu-btn — contraste");
  });

  it("6. Bridge Auth/Rota: repair injeta reasoning=low com retry sem reasoning em 400, repair-2 rotaciona modelo e review exige visão para free text-only", async () => {
    process.env.INTERNAL_SECRET = "test-v4-bridge-secret";
    hoisted.mockGetAiKeys.mockResolvedValue({
      ...EMPTY_KEYS,
      openrouterKeys: ["sk-or-v4-key"],
    });
    seedOpenRouterModelsCache([
      {
        id: "z-ai/glm-5.3:free",
        name: "GLM 5.3",
        isFree: true,
        supportsTools: true,
        inputModalities: ["text"],
        contextLength: 200_000,
        pricing: { prompt: 0, completion: 0 },
      },
      {
        id: "nvidia/nemotron-3-ultra-550b-a55b:free",
        name: "Nemotron 3 Ultra",
        isFree: true,
        supportsTools: true,
        inputModalities: ["text"],
        contextLength: 256_000,
        pricing: { prompt: 0, completion: 0 },
      },
      {
        id: "nvidia/nemotron-3.5-super-vl:free",
        name: "Nemotron 3.5 Super VL",
        isFree: true,
        supportsTools: true,
        inputModalities: ["text", "image"],
        contextLength: 256_000,
        pricing: { prompt: 0, completion: 0 },
      },
    ]);

    const token = signOpenCodeBridgeToken({
      jobId: "job-v4",
      clientId: "tenant-v4",
      models: {
        build: "openrouter:z-ai/glm-5.3:free",
        repair: "openrouter:z-ai/glm-5.3:free",
        small: "openrouter:z-ai/glm-5.3:free",
        review: "openrouter:z-ai/glm-5.3:free",
      },
    });
    const verified = verifyOpenCodeBridgeToken(token);
    expect(verified?.models.review).toBe("openrouter:z-ai/glm-5.3:free");

    const seenPayloads: Array<Record<string, unknown>> = [];
    globalThis.fetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body || "{}")) as Record<string, unknown>;
      seenPayloads.push(body);
      // 1ª chamada (repair com GLM + reasoning) simula 400 rejecting `reasoning` -> retry imediato sem reasoning funciona
      if (seenPayloads.length === 1) {
        return new Response(JSON.stringify({ error: { message: "Unknown field: reasoning" } }), { status: 400 });
      }
      return new Response(
        JSON.stringify({
          id: "ok",
          choices: [{ message: { role: "assistant", content: "ok" } }],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }) as unknown as typeof fetch;

    // Chamada 1: painel-sdr/repair -> injeta reasoning: { effort: "low" } e recupera de 400 sem reasoning
    const repair1Req = new NextRequest("http://127.0.0.1:3000/api/internal/opencode-ai/v1/chat/completions", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        model: "painel-sdr/repair",
        stream: false,
        messages: [{ role: "user", content: "Fix CSS" }],
      }),
    });
    const repair1Res = await chatCompletionsPost(repair1Req);
    expect(repair1Res.status).toBe(200);
    expect(seenPayloads[0]?.model).toBe("z-ai/glm-5.3:free");
    expect(seenPayloads[0]?.reasoning).toEqual({ effort: "low" });
    expect(seenPayloads[1]?.model).toBe("z-ai/glm-5.3:free");
    expect(seenPayloads[1]?.reasoning).toBeUndefined();
    expect(getBridgeSessionTriedModels("job-v4:repair")).toContain("openrouter:z-ai/glm-5.3:free");

    // Chamada 2: painel-sdr/repair-2 -> deve pular GLM (já tentado) e usar Nemotron 3 Ultra
    const repair2Req = new NextRequest("http://127.0.0.1:3000/api/internal/opencode-ai/v1/chat/completions", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        model: "painel-sdr/repair-2",
        stream: false,
        messages: [{ role: "user", content: "Fix CSS 2" }],
      }),
    });
    const repair2Res = await chatCompletionsPost(repair2Req);
    expect(repair2Res.status).toBe(200);
    expect(seenPayloads[2]?.model).not.toBe("z-ai/glm-5.3:free");

    // Chamada 3: painel-sdr/review com modelo grátis text-only no token -> exige visão e promove para Nemotron 3.5 Super VL
    const reviewReq = new NextRequest("http://127.0.0.1:3000/api/internal/opencode-ai/v1/chat/completions", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        model: "painel-sdr/review",
        stream: false,
        messages: [{ role: "user", content: "Review screenshots" }],
      }),
    });
    const reviewRes = await chatCompletionsPost(reviewReq);
    expect(reviewRes.status).toBe(200);
    expect(seenPayloads[3]?.model).toBe("nvidia/nemotron-3.5-super-vl:free");
    expect(seenPayloads[3]?.reasoning).toEqual({ effort: "low" });
    delete process.env.INTERNAL_SECRET;
  });

  it("7. generateSiteWithAutoCorrection (enableFinishReview=true): fluxo fix -> repair com repairAttemptIndex=2 após falha 1 -> Verdict Pass ship", async () => {
    const ws = await mkTmp("v4-loop-");
    const htmlV1 = buildHealthyAnimatedHtml();
    const htmlV2 = buildHealthyAnimatedHtml("", `<span data-finish-fixed="true"></span>`);
    const calls: Array<{ mode?: string; repairAttemptIndex?: number; reviewIsVerdictPass?: boolean; additionalPrompt?: string }> = [];

    hoisted.mockRunOpenCodeHeadless.mockImplementation(
      async (opts: {
        workspaceDir: string;
        mode?: string;
        repairAttemptIndex?: number;
        reviewIsVerdictPass?: boolean;
        additionalPrompt?: string;
      }) => {
        calls.push({
          mode: opts.mode,
          repairAttemptIndex: opts.repairAttemptIndex,
          reviewIsVerdictPass: opts.reviewIsVerdictPass,
          additionalPrompt: opts.additionalPrompt,
        });

        if (opts.mode === "build") {
          await fs.writeFile(path.join(opts.workspaceDir, "index.html"), htmlV1, "utf-8");
          return {
            success: true,
            generatedFiles: ["index.html"],
            stdout: "",
            stderr: "",
            durationMs: 50,
            skillActivated: true,
          };
        }

        if (opts.mode === "review" && !opts.reviewIsVerdictPass) {
          return {
            success: true,
            generatedFiles: [],
            stdout: "",
            stderr: "",
            durationMs: 30,
            finalText: `disposition: fix\n## evidence\nDesktop OK\n## material_fixes\n- hero-title — ajustar espaçamento superior\n## keep\n- Paleta e fotos`,
          };
        }

        if (opts.mode === "repair" && opts.repairAttemptIndex === 1) {
          return {
            success: false,
            generatedFiles: [],
            stdout: "",
            stderr: "",
            durationMs: 25,
            error: "429 rate limit no primeiro modelo",
          };
        }

        if (opts.mode === "repair" && opts.repairAttemptIndex === 2) {
          await fs.writeFile(path.join(opts.workspaceDir, "index.html"), htmlV2, "utf-8");
          return {
            success: true,
            generatedFiles: ["index.html"],
            stdout: "",
            stderr: "",
            durationMs: 40,
            skillActivated: true,
          };
        }

        // Verdict Pass
        return {
          success: true,
          generatedFiles: [],
          stdout: "",
          stderr: "",
          durationMs: 20,
          finalText: `disposition: ship\n## evidence\nAjuste validado\n## material_fixes\nnone\n## keep\n- Tudo preservado`,
        };
      }
    );

    const fakeShotB64 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).toString("base64");
    const session: QaBrowserSession = {
      auditLocalHtml: async () => [
        {
          viewport: "desktop",
          ok: true,
          violations: [],
          totalImages: 3,
          brokenImages: [],
          whatsappLinks: ["https://wa.me/5527999999999"],
          hasHorizontalOverflow: false,
          title: "União Locação de Máquinas",
          hasH1: true,
          keyframes: 1,
          screenshotBase64: fakeShotB64,
        },
        {
          viewport: "mobile",
          ok: true,
          violations: [],
          totalImages: 3,
          brokenImages: [],
          whatsappLinks: ["https://wa.me/5527999999999"],
          hasHorizontalOverflow: false,
          title: "União Locação de Máquinas",
          hasH1: true,
          keyframes: 1,
          screenshotBase64: fakeShotB64,
        },
      ],
      close: async () => {},
      getLaunchCount: () => 0,
    };

    const result = await generateSiteWithAutoCorrection({
      workspaceDir: ws,
      leadName: "União Locação",
      niche: "Locação de Máquinas",
      enableFinishReview: true,
      maxLoops: 4,
      browserSession: session,
    });

    expect(result.success).toBe(true);
    expect(result.finishVerdict?.disposition).toBe("ship");
    expect(calls.map((c) => `${c.mode}:${c.repairAttemptIndex ?? (c.reviewIsVerdictPass ? "verdict" : "init")}`)).toEqual([
      "build:init",
      "review:init",
      "repair:1",
      "repair:2",
      "review:verdict",
    ]);
    expect(calls[2]?.additionalPrompt).toContain("## Trechos exatos do index.html atual (com número de linha)");
    const reviewDesktopExists = await fs
      .stat(path.join(ws, ".impeccable", "review", "desktop.png"))
      .then((s) => s.size > 0)
      .catch(() => false);
    expect(reviewDesktopExists).toBe(true);
    expect((await evaluateSiteQuality(ws, { browserSession: session })).violations).toEqual([]);
  });

  it("8. Finish Reviewer com erro de infraestrutura degrada fail-soft sem reprovar site fisicamente limpo", async () => {
    const ws = await mkTmp("v4-failsoft-");
    const cleanHtml = buildHealthyAnimatedHtml();

    hoisted.mockRunOpenCodeHeadless.mockImplementation(async (opts: { workspaceDir: string; mode?: string }) => {
      if (opts.mode === "build") {
        await fs.writeFile(path.join(opts.workspaceDir, "index.html"), cleanHtml, "utf-8");
        return {
          success: true,
          generatedFiles: ["index.html"],
          stdout: "",
          stderr: "",
          durationMs: 30,
          skillActivated: true,
        };
      }
      return {
        success: false,
        generatedFiles: [],
        stdout: "",
        stderr: "",
        durationMs: 20,
        error: "Provider 503",
      };
    });

    const session: QaBrowserSession = {
      auditLocalHtml: async () => [
        {
          viewport: "desktop",
          ok: true,
          violations: [],
          totalImages: 3,
          brokenImages: [],
          whatsappLinks: ["https://wa.me/5527999999999"],
          hasHorizontalOverflow: false,
          title: "União Locação de Máquinas",
          hasH1: true,
          keyframes: 1,
        },
        {
          viewport: "mobile",
          ok: true,
          violations: [],
          totalImages: 3,
          brokenImages: [],
          whatsappLinks: ["https://wa.me/5527999999999"],
          hasHorizontalOverflow: false,
          title: "União Locação de Máquinas",
          hasH1: true,
          keyframes: 1,
        },
      ],
      close: async () => {},
      getLaunchCount: () => 0,
    };

    const result = await generateSiteWithAutoCorrection({
      workspaceDir: ws,
      leadName: "União Locação",
      niche: "Locação de Máquinas",
      enableFinishReview: true,
      browserSession: session,
    });

    expect(result.success).toBe(true);
    expect(result.attempts).toBe(2);
    expect(result.finishVerdict).toBeUndefined();
  });

  it("9. SSE keepalives (: OPENROUTER PROCESSING) não zeram idle timeout do bridge e formatOpenCodeJsonEvent expõe error/reasoning", async () => {
    // 9a. formatOpenCodeJsonEvent expõe error e reasoning
    const errEvt = formatOpenCodeJsonEvent(
      JSON.stringify({ type: "error", error: { message: "Rate limit upstream 429" } })
    );
    expect(errEvt?.level).toBe("error");
    expect(errEvt?.message).toContain("Rate limit upstream 429");

    const reasonEvt = formatOpenCodeJsonEvent(
      JSON.stringify({ type: "reasoning", part: { text: "Analisando contraste do hero" } })
    );
    expect(reasonEvt?.level).toBe("step");
    expect(reasonEvt?.message).toContain("Raciocinando");

    // 9b. Keepalives SSE (: OPENROUTER PROCESSING) NÃO resetam o idle timeout
    const prevIdleEnv = process.env.OPENCODE_BRIDGE_STREAM_IDLE_MS;
    process.env.OPENCODE_BRIDGE_STREAM_IDLE_MS = "120";
    hoisted.mockGetAiKeys.mockResolvedValue({
      ...EMPTY_KEYS,
      openrouterKeys: ["sk-or-keepalive-test"],
    });

    const enc = new TextEncoder();
    globalThis.fetch = vi.fn(async () => {
      let interval: ReturnType<typeof setInterval> | null = null;
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(enc.encode(": OPENROUTER PROCESSING\n\n"));
          interval = setInterval(() => {
            try {
              controller.enqueue(enc.encode(": OPENROUTER PROCESSING\n\n"));
            } catch {
              if (interval) clearInterval(interval);
            }
          }, 40);
        },
        cancel() {
          if (interval) clearInterval(interval);
        },
      });
      return new Response(body, {
        status: 200,
        headers: { "Content-Type": "text/event-stream" },
      });
    }) as unknown as typeof fetch;

    try {
      const res = await executeOpenCodeBridgeChat(
        {
          model: "build",
          stream: true,
          messages: [{ role: "user", content: "oi" }],
        },
        {
          resolvedModelRef: "openrouter:z-ai/glm-5.3:free",
          sessionKey: "job-keepalive:build",
        }
      );
      expect(res.ok).toBe(true);
      if (!res.ok || !res.stream || !res.response.body) {
        throw new Error("Expected streaming response");
      }

      const reader = res.response.body.getReader();
      let streamError: unknown = null;
      try {
        while (true) {
          const { done } = await reader.read();
          if (done) break;
        }
      } catch (err) {
        streamError = err;
      }
      expect(streamError).toBeInstanceOf(Error);
      expect(String(streamError)).toContain("Stream SSE ocioso");
    } finally {
      if (prevIdleEnv === undefined) {
        delete process.env.OPENCODE_BRIDGE_STREAM_IDLE_MS;
      } else {
        process.env.OPENCODE_BRIDGE_STREAM_IDLE_MS = prevIdleEnv;
      }
    }
  });

  it("10. Bridge faz failover automático em HTTP 400 safety screening e em erro SSE mid-stream 200 OK (OpenRouter Provider returned error)", async () => {
    hoisted.mockGetAiKeys.mockResolvedValue({
      ...EMPTY_KEYS,
      openrouterKeys: ["sk-or-safety-failover"],
    });
    seedOpenRouterModelsCache([
      {
        id: "z-ai/glm-5.3:free",
        name: "GLM 5.3",
        isFree: true,
        supportsTools: true,
        inputModalities: ["text"],
        contextLength: 200_000,
        pricing: { prompt: 0, completion: 0 },
      },
      {
        id: "recursive/flint-v1.1:free",
        name: "Flint 1.1",
        isFree: true,
        supportsTools: true,
        inputModalities: ["text"],
        contextLength: 262_000,
        pricing: { prompt: 0, completion: 0 },
      },
      {
        id: "nvidia/nemotron-3.5-super-vl:free",
        name: "Nemotron 3.5 Super VL",
        isFree: true,
        supportsTools: true,
        inputModalities: ["text", "image"],
        contextLength: 256_000,
        pricing: { prompt: 0, completion: 0 },
      },
    ]);

    const enc = new TextEncoder();
    const seenModels: string[] = [];
    globalThis.fetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body || "{}")) as { model?: string };
      seenModels.push(String(body.model || ""));
      // 1º modelo: HTTP 200 SSE com keepalive + data: {"error": ... content safety screening}
      if (seenModels.length === 1) {
        const sseErrStream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(enc.encode(": OPENROUTER PROCESSING\n\n"));
            controller.enqueue(
              enc.encode(
                'data: {"error":{"code":400,"message":"Provider returned error","metadata":{"raw":"input rejected by content safety screening"}}}\n\n',
              ),
            );
            controller.close();
          },
        });
        return new Response(sseErrStream, {
          status: 200,
          headers: { "Content-Type": "text/event-stream" },
        });
      }
      // 2º modelo: HTTP 400 direto com content safety screening
      if (seenModels.length === 2) {
        return new Response(
          JSON.stringify({
            error: {
              message: "Provider returned error",
              metadata: { raw: "input rejected by content safety screening" },
            },
          }),
          { status: 400, headers: { "Content-Type": "application/json" } },
        );
      }
      // 3º modelo: SSE saudável
      const okStream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(
            enc.encode('data: {"id":"ok-3","choices":[{"delta":{"content":"Recuperado!"}}]}\n\n'),
          );
          controller.enqueue(enc.encode("data: [DONE]\n\n"));
          controller.close();
        },
      });
      return new Response(okStream, {
        status: 200,
        headers: { "Content-Type": "text/event-stream" },
      });
    }) as unknown as typeof fetch;

    const res = await executeOpenCodeBridgeChat(
      {
        model: "build",
        stream: true,
        messages: [{ role: "user", content: "Gerar site" }],
      },
      {
        resolvedModelRef: "openrouter:z-ai/glm-5.3:free",
        sessionKey: "job-safety-sse:build",
        allowFreeEmergencyFallback: true,
        taskProfile: "site_builder",
      },
    );

    expect(res.ok).toBe(true);
    expect(seenModels.length).toBe(3);
    expect(seenModels[0]).toBe("z-ai/glm-5.3:free");
    if (res.ok && res.stream && res.body) {
      const reader = res.body.getReader();
      let full = "";
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        full += new TextDecoder().decode(value);
      }
      expect(full).toContain("Recuperado!");
    }
    clearOpenCodeBridgeSession("job-safety-sse:build");
  });

  it("11. Failover multimodal não-estrito inclui banco text-only e remove imagem em HTTP 404 (No endpoints found that support image input)", async () => {
    hoisted.mockGetAiKeys.mockResolvedValue({
      ...EMPTY_KEYS,
      openrouterKeys: ["sk-or-mm-fallback"],
    });
    seedOpenRouterModelsCache([
      {
        id: "z-ai/glm-5.3:free",
        name: "GLM 5.3",
        isFree: true,
        supportsTools: true,
        inputModalities: ["text"],
        contextLength: 200_000,
        pricing: { prompt: 0, completion: 0 },
      },
      {
        id: "recursive/flint-v1.1:free",
        name: "Flint 1.1",
        isFree: true,
        supportsTools: true,
        inputModalities: ["text"],
        contextLength: 262_000,
        pricing: { prompt: 0, completion: 0 },
      },
    ]);

    const seen: Array<{ model: string; hasImg: boolean }> = [];
    globalThis.fetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body || "{}")) as {
        model?: string;
        messages?: Array<{ content?: unknown }>;
      };
      const hasImg = JSON.stringify(body.messages || []).includes("image_url");
      seen.push({ model: String(body.model || ""), hasImg });

      if (body.model === "z-ai/glm-5.3:free") {
        return new Response(
          JSON.stringify({
            error: {
              message: "Provider returned error",
              metadata: { raw: JSON.stringify({ error: { message: "input rejected by content safety screening" } }) },
            },
          }),
          { status: 400, headers: { "Content-Type": "application/json" } },
        );
      }

      if (hasImg) {
        return new Response(
          JSON.stringify({ error: { message: "No endpoints found that support image input" } }),
          { status: 404, headers: { "Content-Type": "application/json" } },
        );
      }

      return new Response(
        JSON.stringify({ id: "ok-flint", choices: [{ message: { role: "assistant", content: "Flint OK" } }] }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }) as unknown as typeof fetch;

    const res = await executeOpenCodeBridgeChat(
      {
        model: "build",
        stream: false,
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: "Crie o site" },
              { type: "image_url", image_url: { url: "data:image/jpeg;base64,AAAA" } },
            ],
          },
        ],
      },
      {
        resolvedModelRef: "openrouter:z-ai/glm-5.3:free",
        sessionKey: "job-mm-text-bench:build",
        allowFreeEmergencyFallback: true,
        taskProfile: "site_builder",
      },
    );

    expect(res.ok).toBe(true);
    expect(seen.some((s) => s.model === "recursive/flint-v1.1:free" && s.hasImg === false)).toBe(true);
    clearOpenCodeBridgeSession("job-mm-text-bench:build");
  });

  it("12. Trava de obrigatoriedade da skill + bloqueio de texto vazado do briefing (NÃO invente / Acervo real)", async () => {
    // 12a. scanHtmlStatic bloqueia meta-frases vazadas do briefing
    const leakedHtml = `<!doctype html><html lang="pt-BR"><head><meta charset="utf-8"><meta name="robots" content="noindex"><title>União</title><style>:root{--t:200ms cubic-bezier(0.16,1,0.3,1);}</style></head><body><h1>União Locação</h1><p>Acervo real de 11 fotos — selecionadas 8 para esta composição média.</p><p>Horário de funcionamento: NÃO informado no Google Maps — NÃO invente dias ou horários.</p></body></html>`;
    const leakScan = scanHtmlStatic(leakedHtml, {
      requirePhotos: false,
      buildStage: "preview",
      requireInteractiveModules: false,
    });
    expect(leakScan.some((v) => v.code === "internal-meta-copy-leak")).toBe(true);

    // 12b. requireSkillActivation=true força rebuild com buildAttemptIndex=2 quando 1ª build não ativa skill
    const ws = await mkTmp("v4-mandatory-skill-");
    const healthyHtml = buildHealthyAnimatedHtml();
    const seenCalls: Array<{ mode?: string; buildAttemptIndex?: number }> = [];

    hoisted.mockRunOpenCodeHeadless.mockImplementation(
      async (opts: { workspaceDir: string; mode?: string; buildAttemptIndex?: number }) => {
        seenCalls.push({ mode: opts.mode, buildAttemptIndex: opts.buildAttemptIndex });
        await fs.writeFile(path.join(opts.workspaceDir, "index.html"), healthyHtml, "utf-8");
        // 1ª execução NÃO ativa a skill; 2ª (rebuild build-2) ATIVA!
        const activated = seenCalls.length >= 2;
        return {
          success: true,
          generatedFiles: ["index.html"],
          stdout: "",
          stderr: "",
          durationMs: 40,
          skillActivated: activated,
        };
      }
    );
    hoisted.mockDetectImpeccableAntiPatterns.mockResolvedValue({
      clean: true,
      issuesCount: 0,
      blockingIssues: 0,
      advisoryIssues: 0,
      issues: [],
      findings: [],
      rawOutput: "[]",
    });

    const session: QaBrowserSession = {
      auditLocalHtml: async () => [
        {
          viewport: "desktop",
          ok: true,
          violations: [],
          totalImages: 3,
          brokenImages: [],
          whatsappLinks: ["https://wa.me/5527999999999"],
          hasHorizontalOverflow: false,
          title: "União Locação",
          hasH1: true,
          keyframes: 1,
        },
        {
          viewport: "mobile",
          ok: true,
          violations: [],
          totalImages: 3,
          brokenImages: [],
          whatsappLinks: ["https://wa.me/5527999999999"],
          hasHorizontalOverflow: false,
          title: "União Locação",
          hasH1: true,
          keyframes: 1,
        },
      ],
      close: async () => {},
      getLaunchCount: () => 0,
    };

    const res = await generateSiteWithAutoCorrection({
      workspaceDir: ws,
      leadName: "União Locação",
      niche: "Locação de Máquinas",
      requireSkillActivation: true,
      enableFinishReview: false,
      maxLoops: 2,
      browserSession: session,
    });

    expect(seenCalls[0]).toEqual({ mode: "build", buildAttemptIndex: undefined });
    expect(seenCalls[1]).toEqual({ mode: "build", buildAttemptIndex: 2 });
    expect(res.success).toBe(true);
    expect(res.run.skillActivated).toBe(true);
  });

  it("13. timeout de inatividade sem HTML dispara retry build-2 com rotação de modelo no bridge", async () => {
    const ws = await mkTmp("v4-inactivity-retry-");
    const healthyHtml = buildHealthyAnimatedHtml();
    const seenCalls: Array<{ mode?: string; buildAttemptIndex?: number }> = [];

    hoisted.mockRunOpenCodeHeadless.mockImplementation(
      async (opts: { workspaceDir: string; mode?: string; buildAttemptIndex?: number }) => {
        seenCalls.push({ mode: opts.mode, buildAttemptIndex: opts.buildAttemptIndex });
        if (seenCalls.length === 1) {
          return {
            success: false,
            generatedFiles: [],
            stdout: "",
            stderr: "",
            durationMs: 360_000,
            skillActivated: true,
            error: "Timeout de inatividade (360s sem saída) excedido.",
          };
        }
        await fs.writeFile(path.join(opts.workspaceDir, "index.html"), healthyHtml, "utf-8");
        return {
          success: true,
          generatedFiles: ["index.html"],
          stdout: "",
          stderr: "",
          durationMs: 80,
          skillActivated: true,
        };
      }
    );
    hoisted.mockDetectImpeccableAntiPatterns.mockResolvedValue({
      clean: true,
      issuesCount: 0,
      blockingIssues: 0,
      advisoryIssues: 0,
      issues: [],
      findings: [],
      rawOutput: "[]",
    });

    const session: QaBrowserSession = {
      auditLocalHtml: async () => [
        {
          viewport: "desktop",
          ok: true,
          violations: [],
          totalImages: 3,
          brokenImages: [],
          whatsappLinks: ["https://wa.me/5527999999999"],
          hasHorizontalOverflow: false,
          title: "Vidraçaria Teste",
          hasH1: true,
          keyframes: 1,
        },
        {
          viewport: "mobile",
          ok: true,
          violations: [],
          totalImages: 3,
          brokenImages: [],
          whatsappLinks: ["https://wa.me/5527999999999"],
          hasHorizontalOverflow: false,
          title: "Vidraçaria Teste",
          hasH1: true,
          keyframes: 1,
        },
      ],
      close: async () => {},
      getLaunchCount: () => 0,
    };

    const res = await generateSiteWithAutoCorrection({
      workspaceDir: ws,
      leadName: "Vidraçaria Teste",
      niche: "Vidraçaria",
      requireSkillActivation: true,
      enableFinishReview: false,
      maxLoops: 2,
      browserSession: session,
    });

    expect(seenCalls[0]).toEqual({ mode: "build", buildAttemptIndex: undefined });
    expect(seenCalls[1]).toEqual({ mode: "build", buildAttemptIndex: 2 });
    expect(res.success).toBe(true);
    expect(res.attempts).toBe(2);
    expect(res.run.skillActivated).toBe(true);
  });
});
