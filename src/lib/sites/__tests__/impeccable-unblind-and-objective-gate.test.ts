// @vitest-environment node
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  OFFICIAL_WHATSAPP_SVG_SNIPPET,
  buildAutonomousSitePrompt,
  buildWorkspaceOpencodeConfig,
  formatOpenCodeJsonEvent,
} from "../opencode-runner";
import {
  buildWorkspaceBrandIdentityPayload,
  generateAgentsMdForWorkspace,
  generateProductMdForLead,
} from "../workspace-provisioner";
import { analyzeBrandIdentity } from "../brand-analyzer";
import { scanHtmlStatic } from "../site-quality-gate";
import { extractObjectiveDetectorViolations } from "../site-generation-loop";
import { findChromeExecutable, inspectLocalHtmlGeometry } from "../qa-inspector";
import { mergeMapsKitData } from "@/lib/lead-maps-kit";
import {
  getSiteBuilderLiveHealthSnapshot,
  recordSiteBuilderOutcome,
  resetSmartRouterHealth,
} from "@/lib/ai-smart-free-router";
import { formatLiveModelSignalPt } from "@/components/sites/previews/types";

describe("5 Pilares Sites IA (Impeccable puro + desbloqueio visual + gate objetivo + telemetria neutra + Docker)", () => {
  const tmpDirs: string[] = [];

  async function mkTmp(prefix: string): Promise<string> {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
    tmpDirs.push(dir);
    return dir;
  }

  afterEach(async () => {
    resetSmartRouterHealth();
    for (const dir of tmpDirs.splice(0)) {
      await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  });

  it("Pilar 1: OpenCode config, .opencode/opencode.json e Dockerfile liberam .impeccable/review/*.png mantendo fotos/** e contact-sheets/** bloqueados", async () => {
    const cfg = buildWorkspaceOpencodeConfig({
      bridge: {
        baseUrl: "http://127.0.0.1:3000/api/internal/opencode-ai/v1",
        token: "ocb1.test",
        buildModelRef: "nvidia:z-ai/glm-5.3-flash",
      },
    });
    const readPerm = (cfg.permission as { read: Record<string, string> }).read;
    expect(readPerm["*.png"]).toBeUndefined();
    expect(readPerm[".impeccable/review/*"]).toBe("allow");
    expect(readPerm[".impeccable/review/**"]).toBe("allow");
    expect(readPerm["fotos/*"]).toBe("deny");
    expect(readPerm["fotos/**"]).toBe("deny");
    expect(readPerm["contact-sheets/**"]).toBe("deny");
    expect(readPerm["contact-sheet*"]).toBe("deny");

    const repoOpencode = JSON.parse(
      await fs.readFile(path.join(process.cwd(), ".opencode", "opencode.json"), "utf-8")
    ) as { permission: { read: Record<string, string> } };
    expect(repoOpencode.permission.read["*.png"]).toBeUndefined();
    expect(repoOpencode.permission.read[".impeccable/review/**"]).toBe("allow");
    expect(repoOpencode.permission.read["fotos/**"]).toBe("deny");

    const dockerfile = await fs.readFile(path.join(process.cwd(), "Dockerfile"), "utf-8");
    expect(dockerfile).not.toContain('"*.png": "deny"');
    expect(dockerfile).toContain('".impeccable/review/**": "allow"');
    expect(dockerfile).toContain("--maxsockets=6");
    expect(dockerfile).toContain("--fetch-retries=5");
    expect(dockerfile).toContain("for attempt in 1 2 3");

    const reviewLog = formatOpenCodeJsonEvent(
      JSON.stringify({
        type: "tool_use",
        part: { tool: "read", state: { input: { filePath: ".impeccable/review/desktop.png" } } },
      })
    );
    expect(reviewLog).toEqual({
      source: "impeccable",
      level: "tool",
      message: "Inspecionando captura visual desktop.png (.impeccable/review)",
    });

    // OpenCode 2.5.1 usa ferramenta "shell" (especialmente no Windows) — deve ser reconhecida igualmente ao "bash"
    const permShell = (cfg.permission as { shell?: Record<string, string> }).shell ?? {};
    expect(permShell["*serve-question*"]).toBe("deny");
    expect(permShell["*impeccable detect*"]).toBe("allow");

    const shellShotLog = formatOpenCodeJsonEvent(
      JSON.stringify({
        type: "tool_use",
        part: {
          tool: "shell",
          state: { input: { command: '& ".opencode\\skills\\impeccable\\scripts\\impeccable.cmd" first-viewport index.html' } },
        },
      })
    );
    expect(shellShotLog).toEqual({
      source: "impeccable",
      level: "tool",
      message: "Capturando viewport com Impeccable",
    });
  });

  it("Pilar 2: BRAND-IDENTITY.json omite tokens CSS e brandSwatches pré-cozidos sem logo/tema travado; PRODUCT.md limpa PUA; AGENTS.md e PROMPT.md incluem SVG WhatsApp oficial e auto-inspeção visual", async () => {
    const brandNoLogo = await analyzeBrandIdentity({
      photos: [],
      skipVision: true,
      useChromium: false,
      niche: "Vidraçaria",
    });

    const openPayload = buildWorkspaceBrandIdentityPayload(brandNoLogo, "auto");
    expect(openPayload.paletteMode).toBe("open_visual_world");
    expect(openPayload.palette).toBeUndefined();
    expect(openPayload.brandSwatches).toEqual([]);
    expect(openPayload.swatches).toEqual([]);
    expect(openPayload.colorGuidance.brandSwatches).toEqual([]);
    expect(openPayload.observedColorHints).toBeDefined();
    expect(openPayload.logo.found).toBe(false);

    // Quando operador escolhe tema explícito, mantém referência ancorada
    const explicitPayload = buildWorkspaceBrandIdentityPayload(brandNoLogo, "dark");
    expect(explicitPayload.paletteMode).toBe("anchored");
    expect(explicitPayload.palette).toBeDefined();

    const productMd = generateProductMdForLead({
      leadData: mergeMapsKitData({
        id: 2904,
        nome_negocio: "VIDRAÇARIA ARAÚJO",
        ramo_negocio: "Vidraçaria",
        business_details: { description: "\uE88E" },
      }),
      photosCount: 10,
      buildStage: "preview",
      brandIdentity: brandNoLogo,
    });
    expect(productMd).not.toContain("sem restrições extras registradas no histórico");
    expect(productMd).not.toContain("\uE88E");
    expect(productMd).not.toContain("Swatches reais extraídos da logo/fotos");
    expect(productMd).toContain("Paleta visual: livre");
    expect(productMd).toContain("nunca mencione estágio, prévia ou políticas internas no HTML visível");

    const agentsMd = generateAgentsMdForWorkspace("VIDRAÇARIA ARAÚJO", brandNoLogo, {
      photosCount: 10,
      buildStage: "preview",
    });
    expect(agentsMd).toContain(OFFICIAL_WHATSAPP_SVG_SNIPPET);
    expect(agentsMd).toContain(".impeccable/review/desktop.png");
    expect(agentsMd).toContain('type="application/ld+json"');

    const prompt = buildAutonomousSitePrompt({
      leadName: "VIDRAÇARIA ARAÚJO",
      niche: "Vidraçaria",
      buildStage: "preview",
    });
    expect(prompt).toContain(OFFICIAL_WHATSAPP_SVG_SNIPPET);
    expect(prompt).toContain(".impeccable/review/desktop.png");
    expect(prompt).toContain(".impeccable/review/mobile.png");
    expect(prompt).toContain('type="application/ld+json"');
  });

  it("Pilar 3a (Estático + Detector objetivo): captura <json-ld>, preload sem @font-face, vazamento de meta-copy e low-contrast/undersized-ui-text sem bloquear estética", () => {
    const brokenAraujoLikeHtml = `<!doctype html>
<html lang="pt-BR">
<head>
  <meta charset="utf-8">
  <meta name="robots" content="noindex, nofollow">
  <link rel="preload" href="assets/fonts/syne-latin.woff2" as="font" type="font/woff2" crossorigin>
  <style>body { font-family: 'Syne', sans-serif; color: #111; background: #fff; }</style>
</head>
<body>
  <main><h1>VIDRAÇARIA ARAÚJO</h1></main>
  <footer><p>Prévia do site — estágio preview. Não há preço de criação, desenvolvimento ou mensalidade de site.</p></footer>
  <json-ld type="application/ld+json">{"@type":"LocalBusiness"}</json-ld>
</body>
</html>`;

    const violations = scanHtmlStatic(brokenAraujoLikeHtml, { buildStage: "preview" });
    const codes = violations.map((v) => v.code);
    expect(codes).toContain("invalid-json-ld-tag");
    expect(codes).toContain("unloaded-font-preload");
    expect(codes).toContain("internal-meta-copy-leak");

    // Detector promove APENAS low-contrast e undersized-ui-text (nunca slop estético como hero-eyebrow-chip/dark-glow)
    const promoted = extractObjectiveDetectorViolations(
      {
        clean: false,
        issuesCount: 4,
        blockingIssues: 4,
        advisoryIssues: 0,
        issues: ["low-contrast", "undersized-ui-text", "hero-eyebrow-chip", "dark-glow"],
        findings: [
          { rule: "low-contrast", severity: "error", selector: "footer p", message: "1.1:1 contrast", advisory: false },
          { rule: "undersized-ui-text", severity: "warning", selector: ".caption", message: "9.28px", advisory: false },
          { rule: "hero-eyebrow-chip", severity: "warning", selector: ".badge", message: "chip", advisory: false },
          { rule: "dark-glow", severity: "warning", selector: ".hero", message: "glow", advisory: false },
        ],
        rawOutput: "[]",
      },
      []
    );
    expect(promoted.map((v) => v.code)).toEqual(["detector-low-contrast", "detector-undersized-ui-text"]);
  });

  it("Pilar 3b (Geometria real em Chromium): detecta hero grid quebrado, header/wordmark cortado no topo, texto vazando de card e menu mobile ausente", async () => {
    if (!findChromeExecutable()) return;

    const ws = await mkTmp("qa-objective-geom-");
    const brokenHtml = `<!doctype html>
<html lang="pt-BR">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <meta name="robots" content="noindex, nofollow">
  <title>Vidraçaria Quebrada</title>
  <style>
    *, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }
    html, body { width: 100%; overflow-x: clip; font-family: system-ui, sans-serif; color: #111; background: #fff; }
    header { display: flex; justify-content: space-between; align-items: center; padding: 8px 20px; }
    .wordmark { display: inline-block; font-size: 28px; font-weight: 800; transform: translateY(-20px) rotate(-6deg); }
    nav.main-nav { display: flex; gap: 16px; }
    .broken-drawer { position: fixed; inset: 0 100% 0 0; z-index: 200; transform: translateX(100%); }
    .broken-drawer a { display: block; width: 140px; padding: 8px 0; color: #111; }
    .menu-btn { display: none; }
    .hero { display: grid; grid-template-columns: 1.2fr 1fr; padding: 48px 24px; min-height: 700px; }
    .hero-wrap { display: block; }
    .reviews { padding: 40px 24px; }
    .review-card { width: 220px; border: 1px solid #ddd; padding: 16px; }
    .review-author { white-space: nowrap; font-weight: 700; }
    @media (max-width: 768px) {
      nav.main-nav { display: none; }
    }
  </style>
</head>
<body>
  <header>
    <a class="wordmark" href="#top">Vidraçaria Conquista</a>
    <nav class="main-nav"><a href="#servicos">Serviços</a><a href="#avaliacoes">Avaliações</a><a href="#contato">Contato</a></nav>
    <button class="menu-btn" type="button">Menu</button>
  </header>
  <nav class="broken-drawer"><a href="#servicos">Serviços</a><a href="#contato">Contato</a></nav>
  <main>
    <section class="hero">
      <div class="hero-wrap">
        <h1>Box de Vidro Sob Medida</h1>
        <p>Instalação limpa e segura.</p>
        <a href="https://wa.me/5577999999999">Orçamento no WhatsApp</a>
      </div>
    </section>
    <section id="avaliacoes" class="reviews">
      <article class="review-card">
        <p>Excelente atendimento.</p>
        <div class="review-author">Cliente Muito Longo Sem Quebra De Linha Que Vaza Do Card Facilmente</div>
      </article>
    </section>
  </main>
</body>
</html>`;
    const htmlPath = path.join(ws, "index.html");
    await fs.writeFile(htmlPath, brokenHtml, "utf-8");

    const audits = await inspectLocalHtmlGeometry(htmlPath);
    const desktop = audits.find((a) => a.viewport === "desktop");
    const mobile = audits.find((a) => a.viewport === "mobile");

    expect(desktop).toBeDefined();
    expect(mobile).toBeDefined();
    expect(desktop!.violations.map((v) => v.code)).toEqual(
      expect.arrayContaining(["clipped-top-element", "element-text-overflow", "broken-hero-layout", "broken-mobile-drawer"])
    );
    expect(mobile!.violations.map((v) => v.code)).toEqual(
      expect.arrayContaining(["missing-mobile-nav", "element-text-overflow", "broken-mobile-drawer"])
    );
  }, 45_000);

  it("Pilar 4: telemetria real em tempo real (sem hardcode/juízo de valor) funciona para qualquer modelo novo ou existente", async () => {
    await recordSiteBuilderOutcome("nvidia:z-ai/glm-5.3-flash", {
      ok: true,
      qaScore: 92,
      latencyMs: 38_000,
      persist: false,
    });
    await recordSiteBuilderOutcome("openrouter:future-lab/brand-new-model-2027:free", {
      ok: false,
      reason: "Timeout de 600s excedido.",
      persist: false,
    });

    const snap = getSiteBuilderLiveHealthSnapshot();
    expect(snap["nvidia:z-ai/glm-5.3-flash"]).toMatchObject({
      siteSuccessCount: 1,
      siteFailureCount: 0,
      siteLastQaScore: 92,
    });
    expect(snap["openrouter:future-lab/brand-new-model-2027:free"]).toMatchObject({
      siteSuccessCount: 0,
      siteFailureCount: 1,
    });

    const signalOk = formatLiveModelSignalPt(
      "nvidia:z-ai/glm-5.3-flash",
      [{ id: "nvidia:z-ai/glm-5.3-flash", name: "GLM 5.3 Flash", supportsVision: true }],
      snap
    );
    expect(signalOk).toContain("Visão multimodal ativa");
    expect(signalOk).toContain("1 OK");
    expect(signalOk).toContain("último QA 92/100");
  });
});
