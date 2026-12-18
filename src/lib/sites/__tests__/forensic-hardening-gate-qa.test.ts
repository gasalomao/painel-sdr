// @vitest-environment node
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import * as zlib from "node:zlib";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EMPTY_KEYS, type AiKeys } from "@/lib/ai-keys";

const hoisted = vi.hoisted(() => ({
  getAiKeys: vi.fn<() => Promise<AiKeys>>(),
  runOpenCodeHeadless: vi.fn(),
  executeOpenCodeBridgeChat: vi.fn(),
  resolveAutonomousPreviewModels: vi.fn(),
}));

vi.mock("@/lib/ai-keys", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/ai-keys")>();
  return {
    ...actual,
    getAiKeys: () => hoisted.getAiKeys(),
  };
});

vi.mock("@/lib/sites/opencode-runner", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/sites/opencode-runner")>();
  return {
    ...actual,
    runOpenCodeHeadless: (...args: unknown[]) => hoisted.runOpenCodeHeadless(...args),
  };
});

vi.mock("@/lib/sites/opencode-bridge", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/sites/opencode-bridge")>();
  return {
    ...actual,
    executeOpenCodeBridgeChat: (...args: unknown[]) => hoisted.executeOpenCodeBridgeChat(...args),
  };
});

vi.mock("@/lib/sites/autonomous-models", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/sites/autonomous-models")>();
  return {
    ...actual,
    resolveAutonomousPreviewModels: (...args: unknown[]) =>
      hoisted.resolveAutonomousPreviewModels(...args),
  };
});

import {
  buildQaReportFromAudits,
  critiqueWithVision,
  findChromeExecutable,
  inspectLocalHtmlGeometry,
  type ViewportAudit,
} from "../qa-inspector";
import {
  detectImpeccableAntiPatterns,
  resolveImpeccableBinary,
  runImpeccableFirstViewport,
  validateHtmlCss,
} from "../impeccable-detector";
import { scanHtmlStatic } from "../site-quality-gate";
import {
  computeViolationWeight,
  correctSiteQuality,
  createQaBrowserSession,
  extractObjectiveDetectorViolations,
  generateSiteWithAutoCorrection,
} from "../site-generation-loop";
import {
  collectFilesForDeploy,
  deployToVercel,
  verifyDeployedSiteSmoke,
} from "../vercel-deployer";
import {
  ensurePreviewNoIndexMeta,
  normalizeOfflineAssetPaths,
  stripHtmlPreviewLocks,
} from "../preview-archive";

/** Gera um PNG RGB válido de dimensões arbitrárias (para testar aspect-ratio real no Chromium). */
function createSolidPngBuffer(width: number, height: number, r = 40, g = 110, b = 170): Buffer {
  const crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    crcTable[n] = c >>> 0;
  }
  const crc32 = (buf: Buffer): number => {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i++) {
      c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
    }
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Buffer): Buffer => {
    const typeBuf = Buffer.from(type, "ascii");
    const lenBuf = Buffer.alloc(4);
    lenBuf.writeUInt32BE(data.length, 0);
    const crcBuf = Buffer.alloc(4);
    crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
    return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
  };

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const rowSize = 1 + width * 3;
  const raw = Buffer.alloc(rowSize * height);
  for (let y = 0; y < height; y++) {
    const rowOff = y * rowSize;
    raw[rowOff] = 0;
    for (let x = 0; x < width; x++) {
      const px = rowOff + 1 + x * 3;
      raw[px] = r;
      raw[px + 1] = g;
      raw[px + 2] = b;
    }
  }
  const idat = zlib.deflateSync(raw);
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  return Buffer.concat([sig, chunk("IHDR", ihdr), chunk("IDAT", idat), chunk("IEND", Buffer.alloc(0))]);
}

function makeCleanViewportAudit(viewport: "desktop" | "mobile", screenshotBase64?: string): ViewportAudit {
  return {
    viewport,
    ok: true,
    violations: [],
    totalImages: 2,
    brokenImages: [],
    whatsappLinks: ["https://wa.me/5511999990000"],
    hasHorizontalOverflow: false,
    title: "Site Teste",
    hasH1: true,
    keyframes: 1,
    ...(screenshotBase64 ? { screenshotBase64 } : {}),
  };
}

describe("Forensic Hardening: Gate, QA Chromium, Detector, Loop, Deploy & Preview Archive", () => {
  const originalFetch = globalThis.fetch;
  const originalEnv = { ...process.env };
  const tmpDirs: string[] = [];

  async function mkTmp(prefix: string): Promise<string> {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
    tmpDirs.push(dir);
    return dir;
  }

  beforeEach(() => {
    vi.clearAllMocks();
    process.env = { ...originalEnv };
    delete process.env.AUTONOMOUS_SITE_WORKER_ENABLED;
    delete process.env.GEMINI_API_KEY;
    hoisted.getAiKeys.mockResolvedValue({ ...EMPTY_KEYS });
    hoisted.resolveAutonomousPreviewModels.mockResolvedValue({
      buildModelRef: "openrouter:google/gemini-2.5-flash",
      repairModelRef: "openrouter:google/gemini-2.5-flash",
      qaModelRef: "openrouter:google/gemini-2.5-flash",
      smallModelRef: "openrouter:google/gemini-2.5-flash",
      providerLabel: "OpenRouter",
      compatible: true,
    });
  });

  afterEach(async () => {
    globalThis.fetch = originalFetch;
    process.env = { ...originalEnv };
    vi.restoreAllMocks();
    for (const dir of tmpDirs.splice(0)) {
      await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  });

  it("Reproduz Site #2954 (União Locação) em Chromium real: CTA coberto por <img>, largura desktop 627px, coluna vazia 699px e dados crus do Maps", async () => {
    if (!findChromeExecutable()) return;

    const ws = await mkTmp("forensic-2954-");
    await fs.mkdir(path.join(ws, "fotos"), { recursive: true });
    await fs.writeFile(path.join(ws, "fotos", "fachada.png"), createSolidPngBuffer(320, 240));

    const site2954Html = `<!doctype html>
<html lang="pt-BR">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <meta name="robots" content="noindex, nofollow">
  <title>União Locação de Máquinas</title>
  <style>
    *, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }
    html, body { width: 100%; overflow-x: clip; font-family: system-ui, sans-serif; color: #111; background: #fff; }
    .container { width: 627px; max-width: 92%; margin: 0 auto; }
    .hero { position: relative; min-height: 520px; padding: 48px 0; }
    .hero-cta { display: inline-block; padding: 14px 28px; background: #0f766e; color: #fff; text-decoration: none; font-weight: 700; position: relative; z-index: 1; }
    .hero-figure { position: absolute; left: 0; top: 0; width: 100%; height: 100%; z-index: 5; }
    .hero-figure img { width: 100%; height: 100%; object-fit: cover; display: block; }
    .local { display: grid; grid-template-columns: 1fr 1fr; padding: 48px 24px; min-height: 360px; }
    .local-inner { background: #f3f4f6; padding: 24px; }
  </style>
</head>
<body>
  <main>
    <section class="hero">
      <div class="container">
        <h1>União Locação de Máquinas</h1>
        <p>Equipamentos profissionais para obra.</p>
        <a class="hero-cta" href="https://wa.me/5527999459631">Solicitar orçamento</a>
      </div>
      <figure class="hero-figure">
        <img src="fotos/fachada.png" alt="Fachada União Locação">
      </figure>
    </section>
    <section class="local">
      <div class="local-inner">
        <h2>Onde estamos</h2>
        <p>· Av. Min. Salgado Filho, 52 — Tel: 5527999459631</p>
      </div>
    </section>
    <section class="sobre">
      <div class="container">
        <h2>Atendimento rápido</h2>
        <p>Entrega ágil em toda a região.</p>
      </div>
    </section>
  </main>
</body>
</html>`;

    const htmlPath = path.join(ws, "index.html");
    await fs.writeFile(htmlPath, site2954Html, "utf-8");

    // Gate estático pega bullet cru "· Av." e telefone cru 5527999459631
    const staticViols = scanHtmlStatic(site2954Html, { buildStage: "preview" });
    expect(staticViols.some((v) => v.code === "internal-meta-copy-leak")).toBe(true);

    // Gate Chromium real pega cta-occluded, collapsed-page-width e empty-grid-column
    const audits = await inspectLocalHtmlGeometry(htmlPath);
    const desktop = audits.find((a) => a.viewport === "desktop");
    expect(desktop).toBeDefined();
    expect(desktop!.ok).toBe(false);
    expect(desktop!.violations.map((v) => v.code)).toEqual(
      expect.arrayContaining(["cta-occluded", "collapsed-page-width", "empty-grid-column"])
    );
  }, 45_000);

  it("Reproduz Site #2904 (VIDRAÇARIA ARAÚJO) em Chromium real: drawer mobile 49px com links width=0, colisão no header mobile e ensurePreviewNoIndexMeta", async () => {
    if (!findChromeExecutable()) return;

    const ws = await mkTmp("forensic-2904-");
    const site2904Html = `<!doctype html>
<html lang="pt-BR">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <meta name="robots" content="noindex, nofollow">
  <title>VIDRAÇARIA ARAÚJO</title>
  <style>
    *, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }
    html, body { width: 100%; overflow-x: clip; font-family: system-ui, sans-serif; color: #111; background: #fff; }
    header { display: flex; align-items: center; justify-content: space-between; padding: 12px 16px; position: relative; background: #fff; }
    .brand { font-size: 20px; font-weight: 800; white-space: nowrap; flex: 0 1 130px; min-width: 0; }
    .btn-wa { display: inline-block; padding: 10px 14px; background: #15803d; color: #fff; text-decoration: none; font-weight: 700; }
    .menu-toggle { padding: 8px 10px; border: 1px solid #111; background: #fff; color: #111; }
    .drawer { position: fixed; inset: 0 100% 0 0; width: 49px; display: none; background: transparent; z-index: 50; }
    .drawer.open { display: block; }
    .drawer a { display: block; width: 0; overflow: visible; white-space: nowrap; padding: 10px 0; color: #111; text-decoration: none; }
    main section { padding: 48px 20px; min-height: 420px; }
    @media (max-width: 640px) {
      .btn-wa { width: 100%; }
    }
  </style>
</head>
<body>
  <header>
    <a class="brand" href="#top">VIDRAÇARIA ARAÚJO</a>
    <a class="btn-wa" href="https://wa.me/5575999990000">WhatsApp</a>
    <button class="menu-toggle" type="button" aria-label="Abrir menu" aria-controls="mobile-drawer">☰</button>
  </header>
  <nav id="mobile-drawer" class="drawer">
    <a href="#sobre">Sobre o negócio</a>
    <a href="#galeria">Galeria de fotos</a>
    <a href="#contato">Contato</a>
  </nav>
  <main>
    <section>
      <h1>Vidros temperados sob medida</h1>
      <p>Qualidade e instalação profissional.</p>
    </section>
    <section id="sobre"><h2>Sobre</h2><p>Atendimento dedicado.</p></section>
  </main>
  <script>
    document.querySelector('.menu-toggle').addEventListener('click', function () {
      document.getElementById('mobile-drawer').classList.toggle('open');
    });
  </script>
</body>
</html>`;

    const htmlPath = path.join(ws, "index.html");
    await fs.writeFile(htmlPath, site2904Html, "utf-8");

    const audits = await inspectLocalHtmlGeometry(htmlPath);
    const mobile = audits.find((a) => a.viewport === "mobile");
    expect(mobile).toBeDefined();
    expect(mobile!.ok).toBe(false);
    expect(mobile!.violations.map((v) => v.code)).toEqual(
      expect.arrayContaining(["header-collision", "broken-mobile-drawer"])
    );

    // Bug real do edit mode após ZIP strip: stripHtmlPreviewLocks remove noindex e ensurePreviewNoIndexMeta restaura de forma idempotente
    const stripped = stripHtmlPreviewLocks(site2904Html);
    expect(scanHtmlStatic(stripped, { buildStage: "preview" }).some((v) => v.code === "missing-noindex")).toBe(true);
    const restored = ensurePreviewNoIndexMeta(stripped);
    expect(scanHtmlStatic(restored, { buildStage: "preview" }).some((v) => v.code === "missing-noindex")).toBe(false);
    expect(ensurePreviewNoIndexMeta(restored)).toBe(restored);
  }, 45_000);

  it("Reproduz Site #2916 (Vidraçaria Conquista) em Chromium real + gate estático: menu morto (0 scripts), card overflow H+V, crop extremo 3.2x e vazamento de prompt", async () => {
    if (!findChromeExecutable()) return;

    const ws = await mkTmp("forensic-2916-");
    await fs.mkdir(path.join(ws, "fotos"), { recursive: true });
    // Portrait 675x1200 em box 340x190 => ratio distortion ~3.18x (> 2.8x)
    await fs.writeFile(path.join(ws, "fotos", "portrait.png"), createSolidPngBuffer(225, 400));

    const site2916Html = `<!doctype html>
<html lang="pt-BR">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <meta name="robots" content="noindex, nofollow">
  <title>Vidraçaria Conquista</title>
  <style>
    *, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }
    html, body { width: 100%; overflow-x: clip; font-family: system-ui, sans-serif; color: #111; background: #fff; }
    header { display: flex; justify-content: space-between; align-items: center; padding: 14px 20px; }
    header nav { display: flex; gap: 16px; }
    .menu-btn { display: none; }
    main section { padding: 40px 20px; min-height: 360px; }
    .review-card { width: 220px; border: 1px solid #cbd5e1; padding: 16px; }
    .rev-author { white-space: nowrap; font-weight: 700; }
    .fixed-item { width: 260px; height: 64px; overflow: hidden; border: 1px solid #cbd5e1; padding: 8px; }
    .gallery-photo { width: 340px; height: 190px; object-fit: cover; display: block; }
    @media (max-width: 768px) {
      header nav { display: none; }
    }
  </style>
</head>
<body>
  <header>
    <a class="logo" href="#top">Vidraçaria Conquista</a>
    <nav><a href="#servicos">Serviços</a><a href="#depoimentos">Depoimentos</a><a href="#contato">Contato</a></nav>
    <button class="menu-btn" type="button">☰</button>
  </header>
  <main>
    <section>
      <h1>Vidraçaria Conquista</h1>
      <a href="https://wa.me/557732027826">Falar no WhatsApp</a>
      <img class="gallery-photo" src="fotos/portrait.png" alt="Box de vidro">
    </section>
    <section id="depoimentos">
      <article class="review-card">
        <p>Ótimo serviço.</p>
        <div class="rev-author">Jair Roberto Rosa Local Guide · 4 anos atrás sem quebra de linha</div>
      </article>
      <div class="service-item fixed-item">
        <p>Linha 1 muito longa de descrição de serviço que certamente ultrapassa os 64px de altura fixa do card e fica cortada verticalmente sem scroll.</p>
      </div>
    </section>
  </main>
  <footer>
    <p>Vidraçaria Conquista — Página de apresentação comercial, sem preço de criação de site. Sem vínculo com plataformas de agendamento terceirizadas.</p>
  </footer>
</body>
</html>`;

    const htmlPath = path.join(ws, "index.html");
    await fs.writeFile(htmlPath, site2916Html, "utf-8");

    const staticViols = scanHtmlStatic(site2916Html, { buildStage: "preview" });
    expect(staticViols.map((v) => v.code)).toEqual(
      expect.arrayContaining(["internal-meta-copy-leak", "dead-interactive-ui"])
    );

    const audits = await inspectLocalHtmlGeometry(htmlPath);
    const mobile = audits.find((a) => a.viewport === "mobile");
    expect(mobile).toBeDefined();
    expect(mobile!.ok).toBe(false);
    expect(mobile!.violations.map((v) => v.code)).toEqual(
      expect.arrayContaining(["missing-mobile-nav", "element-text-overflow", "image-aspect-distortion"])
    );
  }, 45_000);

  it("Reproduz Site #2815 & #2084 em Chromium real: estrelas com contraste 1.17:1 (dom-low-contrast), header sem menu mobile (missing-mobile-menu), overflow mascarado por clip e broken-asset (ignorando favicon)", async () => {
    if (!findChromeExecutable()) return;

    const ws = await mkTmp("forensic-2815-");
    await fs.writeFile(path.join(ws, "FOTOS-CATALOGO.json"), '{"secret":true}', "utf-8");
    const site2815Html = `<!doctype html>
<html lang="pt-BR">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <meta name="robots" content="noindex, nofollow">
  <title>Patinha em Família</title>
  <link rel="stylesheet" href="css/missing-theme.css">
  <style>
    *, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }
    html, body { width: 100%; overflow-x: clip; font-family: system-ui, sans-serif; color: #111; background: #eef3e2; }
    header { display: flex; justify-content: space-between; align-items: center; padding: 14px 20px; background: #eef3e2; }
    .nav-links { display: flex; gap: 16px; }
    .estrelas { color: rgb(205, 235, 139); background: rgb(238, 243, 226); font-size: 20px; padding: 4px 8px; }
    .clipped-spill { width: 640px; height: 48px; background: #1e293b; color: #fff; }
    main section { padding: 40px 20px; min-height: 360px; }
    @media (max-width: 768px) {
      .nav-links { display: none; }
    }
  </style>
</head>
<body>
  <header>
    <a class="brand" href="#top">Patinha em Família</a>
    <div class="nav-links">
      <a href="#creche">Creche</a>
      <a href="#hotel">Hotel</a>
      <a href="#galeria">Galeria</a>
    </div>
    <a class="cta-wa" href="https://wa.me/5511999990000">WhatsApp</a>
  </header>
  <main>
    <section>
      <h1>Creche e Hotel Pet</h1>
      <p>Nota 4,7 <span class="estrelas">★★★★★</span></p>
      <div class="clipped-spill">Bloco largo mascarado por overflow-x: clip no mobile</div>
    </section>
    <section id="creche"><h2>Creche</h2><p>Cuidado diário.</p></section>
  </main>
  <script>
    fetch('./FOTOS-CATALOGO.json').catch(function () {});
  </script>
</body>
</html>`;

    const htmlPath = path.join(ws, "index.html");
    await fs.writeFile(htmlPath, site2815Html, "utf-8");

    const audits = await inspectLocalHtmlGeometry(htmlPath);
    const mobile = audits.find((a) => a.viewport === "mobile");
    expect(mobile).toBeDefined();
    expect(mobile!.ok).toBe(false);
    expect(mobile!.violations.map((v) => v.code)).toEqual(
      expect.arrayContaining(["dom-low-contrast", "missing-mobile-menu", "horizontal-overflow", "broken-asset"])
    );
    // Verifica que FOTOS-CATALOGO.json foi bloqueado (HTTP 404 igual à Vercel) e css/missing-theme.css também entrou em broken-asset
    const brokenAssetMsg = mobile!.violations.find((v) => v.code === "broken-asset")?.message || "";
    expect(brokenAssetMsg).toContain("missing-theme.css");
    expect(brokenAssetMsg).toContain("FOTOS-CATALOGO.json");
    // /favicon.ico 404 NÃO pode aparecer como violação bloqueante
    expect(brokenAssetMsg).not.toContain("favicon.ico");
  }, 45_000);

  it("Menu mobile saudável passa no teste interativo de clique em 390x844, e clique que lança exceção emite runtime-js-error", async () => {
    if (!findChromeExecutable()) return;

    const ws = await mkTmp("forensic-menu-ok-");
    const healthyMenuHtml = `<!doctype html>
<html lang="pt-BR">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <meta name="robots" content="noindex, nofollow">
  <title>Clínica Segura</title>
  <style>
    *, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }
    html, body { width: 100%; overflow-x: clip; font-family: system-ui, sans-serif; color: #111827; background: #ffffff; }
    header { display: flex; justify-content: space-between; align-items: center; padding: 14px 20px; background: #ffffff; border-bottom: 1px solid #e5e7eb; }
    .desktop-nav { display: flex; gap: 16px; }
    .menu-btn { display: none; padding: 8px 12px; background: #111827; color: #ffffff; border: none; border-radius: 6px; }
    .mobile-drawer { display: none; position: fixed; top: 0; right: 0; width: 280px; height: 100vh; background: #111827; color: #ffffff; padding: 24px; z-index: 100; }
    .mobile-drawer.open { display: flex; flex-direction: column; gap: 14px; }
    .mobile-drawer a { display: block; color: #ffffff; padding: 10px 8px; text-decoration: none; }
    main section { padding: 48px 24px; min-height: 360px; }
    @media (max-width: 768px) {
      .desktop-nav { display: none; }
      .menu-btn { display: inline-flex; }
    }
  </style>
</head>
<body>
  <header>
    <a class="brand" href="#top" style="color:#111827;text-decoration:none;font-weight:700;">Clínica Segura</a>
    <nav class="desktop-nav">
      <a href="#servicos" style="color:#111827;">Serviços</a>
      <a href="#contato" style="color:#111827;">Contato</a>
    </nav>
    <button class="menu-btn" type="button" aria-controls="m-drawer" aria-expanded="false">☰</button>
  </header>
  <nav id="m-drawer" class="mobile-drawer" aria-hidden="true">
    <a href="#servicos">Serviços</a>
    <a href="#contato">Contato</a>
    <a href="https://wa.me/5511999990000">WhatsApp</a>
  </nav>
  <main>
    <section>
      <h1>Atendimento Médico Completo</h1>
      <p>Consultas humanizadas com hora marcada.</p>
      <a href="https://wa.me/5511999990000" style="display:inline-block;margin-top:16px;padding:12px 20px;background:#0f766e;color:#ffffff;text-decoration:none;border-radius:8px;">Agendar pelo WhatsApp</a>
    </section>
    <section id="servicos"><h2>Serviços</h2><p>Exames e acompanhamento clínico.</p></section>
  </main>
  <script>
    var btn = document.querySelector('.menu-btn');
    var drawer = document.getElementById('m-drawer');
    btn.addEventListener('click', function () {
      var open = drawer.classList.toggle('open');
      drawer.setAttribute('aria-hidden', open ? 'false' : 'true');
      btn.setAttribute('aria-expanded', open ? 'true' : 'false');
    });
  </script>
</body>
</html>`;

    const okPath = path.join(ws, "ok.html");
    await fs.writeFile(okPath, healthyMenuHtml, "utf-8");
    const okAudits = await inspectLocalHtmlGeometry(okPath);
    for (const a of okAudits) {
      expect(a.violations).toEqual([]);
      expect(a.ok).toBe(true);
    }

    // Clique no menu que lança erro JS em runtime
    const crashMenuHtml = healthyMenuHtml.replace(
      "var open = drawer.classList.toggle('open');",
      "throw new Error('menu-click-crash');"
    );
    const crashPath = path.join(ws, "crash.html");
    await fs.writeFile(crashPath, crashMenuHtml, "utf-8");
    const crashAudits = await inspectLocalHtmlGeometry(crashPath);
    const crashMobile = crashAudits.find((a) => a.viewport === "mobile");
    expect(crashMobile?.violations.map((v) => v.code)).toEqual(
      expect.arrayContaining(["broken-mobile-drawer", "runtime-js-error"])
    );
  }, 45_000);

  it("validateHtmlCss + scanHtmlStatic: detecta <style> não fechado, CSS externo inválido e preload de fonte local mesmo com Google Fonts presente", () => {
    const unclosedStyle = "<!doctype html><html><head><style>body { color: #111; </head><body><h1>Oi</h1></body></html>";
    const resUnclosed = validateHtmlCss(unclosedStyle);
    expect(resUnclosed.valid).toBe(false);
    expect(resUnclosed.errors[0]).toContain("não fechado");

    const validHtmlWithBrokenExtCss = validateHtmlCss(
      "<!doctype html><html><head><link rel='stylesheet' href='css/theme.css'></head><body><h1>Oi</h1></body></html>",
      [{ filename: "css/theme.css", content: ".hero { background: ;;; {" }]
    );
    expect(validHtmlWithBrokenExtCss.valid).toBe(false);
    expect(validHtmlWithBrokenExtCss.errors[0]).toContain("css/theme.css");

    // Preload local quebrado NÃO pode ser mascarado por um <link> do Google Fonts
    const maskedPreloadHtml = `<!doctype html>
<html>
<head>
  <meta name="robots" content="noindex, nofollow">
  <link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Manrope:wght@400;700&display=swap">
  <link rel="preload" href="assets/fonts/custom-display.woff2" as="font" type="font/woff2" crossorigin>
  <style>body { font-family: 'Manrope', sans-serif; }</style>
</head>
<body><h1>Teste</h1></body>
</html>`;
    const viols = scanHtmlStatic(maskedPreloadHtml, { buildStage: "preview" });
    expect(viols.some((v) => v.code === "unloaded-font-preload")).toBe(true);
  });

  it("extractObjectiveDetectorViolations, anti-estagnação por contagem, nota honesta (infraDegraded != 82), requireVision: true e correctSiteQuality ([qa-smoke] + Vision no loop)", async () => {
    // 1. Regras objetivas promovidas + strictMode
    const promoted = extractObjectiveDetectorViolations(
      {
        clean: false,
        issuesCount: 9,
        blockingIssues: 9,
        advisoryIssues: 0,
        issues: [
          "low-contrast",
          "tiny-text",
          "text-occlusion",
          "text-overflow",
          "first-viewport-column-overflow",
          "content-hidden-at-rest",
          "script-error",
          "broken-image",
          "impeccable-detector-failed",
        ],
        findings: [
          { rule: "low-contrast", severity: "error", selector: ".a", message: "1.2:1", advisory: false },
          { rule: "tiny-text", severity: "warning", selector: ".b", message: "8px", advisory: false },
          { rule: "text-occlusion", severity: "error", selector: ".c", message: "occluded", advisory: false },
          { rule: "text-overflow", severity: "warning", selector: ".d", message: "overflow", advisory: false },
          { rule: "first-viewport-column-overflow", severity: "warning", selector: ".e", message: "col", advisory: false },
          { rule: "content-hidden-at-rest", severity: "error", selector: ".f", message: "hidden", advisory: false },
          { rule: "script-error", severity: "error", selector: "window", message: "err", advisory: false },
          { rule: "broken-image", severity: "error", selector: "img", message: "404", advisory: false },
          { rule: "impeccable-detector-failed", severity: "error", selector: "http://127.0.0.1/", message: "fail", advisory: false },
          { rule: "dark-glow", severity: "warning", selector: ".hero", message: "slop", advisory: false },
        ],
        rawOutput: "[]",
      },
      [makeCleanViewportAudit("desktop")],
      { strictMode: true }
    );
    expect(promoted.map((v) => v.code)).toEqual([
      "detector-low-contrast",
      "detector-tiny-text",
      "detector-text-occlusion",
      "detector-text-overflow",
      "detector-first-viewport-column-overflow",
      "detector-content-hidden-at-rest",
      "detector-script-error",
      "detector-broken-image",
      "detector-impeccable-detector-failed",
    ]);

    // 2. Anti-estagnação: corrigir 11 de 12 erros reduz o peso (não dispara rollback destrutivo!)
    const weight12 = computeViolationWeight([
      { code: "detector-low-contrast", message: "[impeccable detect] low-contrast (12×): footer p" },
    ]);
    const weight1 = computeViolationWeight([
      { code: "detector-low-contrast", message: "[impeccable detect] low-contrast (1×): footer p" },
    ]);
    expect(weight12).toBeGreaterThan(weight1);

    // 3. Nota honesta: infraDegraded com achados do detector ou violações NÃO aprova com 82!
    const degradedWithDetector = buildQaReportFromAudits({
      http: { status: 200, responseTimeMs: 10, ok: true },
      css: { valid: true, errors: [] },
      desktop: makeCleanViewportAudit("desktop"),
      mobile: makeCleanViewportAudit("mobile"),
      critique: {
        score: 0,
        strengths: [],
        weaknesses: ["Vision 503"],
        summary: "Degradado",
        infraDegraded: true,
      },
      detector: { clean: false, blockingIssues: 2, advisoryIssues: 1, issues: ["dark-glow", "flat-type-hierarchy"] },
    });
    expect(degradedWithDetector.passed).toBe(false);
    expect(degradedWithDetector.score).toBeLessThan(75);
    expect(degradedWithDetector.score).not.toBe(82);

    // 4. critiqueWithVision passa requireVision: true para executeOpenCodeBridgeChat
    let capturedBridgeOpts: Record<string, unknown> | undefined;
    hoisted.executeOpenCodeBridgeChat.mockImplementationOnce(
      async (_body: Record<string, unknown>, opts: Record<string, unknown>) => {
        capturedBridgeOpts = opts;
        return {
          ok: true,
          stream: false,
          status: 200,
          model: "google/gemini-2.5-flash",
          modelUsed: "google/gemini-2.5-flash",
          provider: "openrouter",
          providerLabel: "OpenRouter",
          modelRef: "openrouter:google/gemini-2.5-flash",
          headers: {},
          json: {
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    score: 88,
                    strengths: ["Bom contraste"],
                    weaknesses: [],
                    summary: "OK",
                  }),
                },
              },
            ],
          },
        };
      }
    );
    await critiqueWithVision({
      desktopScreenshotBase64: "QQ==",
      mobileScreenshotBase64: "Qg==",
      qaModelRef: "openrouter:google/gemini-2.5-flash",
    });
    expect(capturedBridgeOpts?.requireVision).toBe(true);

    // 5. correctSiteQuality NÃO descarta [qa-smoke] e executa Vision dentro do loop de reparo
    const ws = await mkTmp("forensic-correct-");
    const cleanHtml = `<!doctype html><html lang="pt-BR"><head><meta charset="utf-8"><meta name="robots" content="noindex, nofollow"><title>T</title><style>body{margin:0;color:#111;background:#fff;}</style></head><body><main><h1>Oi</h1><a href="https://wa.me/5511999990000">WhatsApp</a></main></body></html>`;
    await fs.writeFile(path.join(ws, "index.html"), cleanHtml, "utf-8");

    const promptsSeen: string[] = [];
    hoisted.runOpenCodeHeadless.mockImplementation(async (opts: { workspaceDir: string; additionalPrompt?: string }) => {
      promptsSeen.push(opts.additionalPrompt || "");
      await fs.writeFile(
        path.join(opts.workspaceDir, "index.html"),
        cleanHtml.replace("<h1>Oi</h1>", "<h1>Oi Corrigido</h1>"),
        "utf-8"
      );
      return { success: true, generatedFiles: ["index.html"], stdout: "", stderr: "", durationMs: 50 };
    });

    const mockSession = {
      getLaunchCount: () => 1,
      close: async () => {},
      auditLocalHtml: async () => [
        makeCleanViewportAudit("desktop", "REVTS1RPUA=="),
        makeCleanViewportAudit("mobile", "TU9CSUxF"),
      ],
    };

    const corrRes = await correctSiteQuality({
      workspaceDir: ws,
      defects: ["[qa-smoke] fotos/foto-01.jpg (HTTP 404)"],
      browserSession: mockSession,
      enableVisionCritique: false,
      maxLoops: 1,
    });
    expect(corrRes.attempts).toBe(1);
    expect(promptsSeen[0]).toContain("[qa-smoke]");

    // 6. generateSiteWithAutoCorrection repassa businessData para runOpenCodeHeadless
    let capturedBusinessData: string | undefined;
    hoisted.runOpenCodeHeadless.mockImplementationOnce(async (opts: { workspaceDir: string; businessData?: string }) => {
      capturedBusinessData = opts.businessData;
      await fs.writeFile(path.join(opts.workspaceDir, "index.html"), cleanHtml, "utf-8");
      return { success: true, generatedFiles: ["index.html"], stdout: "", stderr: "", durationMs: 50 };
    });
    const genRes = await generateSiteWithAutoCorrection({
      workspaceDir: ws,
      businessData: "Empresa Teste — Rua Alfa, 10",
      browserSession: createQaBrowserSession(async () => null),
    });
    expect(capturedBusinessData).toBe("Empresa Teste — Rua Alfa, 10");
    expect(genRes.success).toBe(true);

    // 7. detectImpeccableAntiPatterns em modo strict retorna fail-closed se binário ausente
    const missingBin = await detectImpeccableAntiPatterns("http://127.0.0.1:1/", {
      binaryPath: null,
      strictMode: true,
    });
    expect(missingBin.clean).toBe(false);
    expect(missingBin.issues).toContain("impeccable-binary-missing");
  }, 45_000);

  it("vercel-deployer & preview-archive: effectiveBuildStage noindex, exige readyState=READY, URL-decoded + fotos dinâmicas, smoke rejeita text/html 200 e Content-Length 0, e normalizeOfflineAssetPaths", async () => {
    const ws = await mkTmp("forensic-deploy-");
    await fs.mkdir(path.join(ws, "fotos"), { recursive: true });
    await fs.writeFile(
      path.join(ws, "index.html"),
      `<!doctype html><html><head><link rel="stylesheet" href="/styles.css"></head><body><img src="fotos/fachada%20principal.jpg"><script src="/script.js"></script></body></html>`,
      "utf-8"
    );
    await fs.writeFile(path.join(ws, "styles.css"), `body { background: url('/fonts/a.woff2'); }`, "utf-8");
    await fs.writeFile(
      path.join(ws, "script.js"),
      `const list = [1, 2].map((i) => \`./fotos/foto-\${i}.jpg\`);`,
      "utf-8"
    );
    await fs.writeFile(path.join(ws, "fotos", "fachada principal.jpg"), Buffer.from("img-space"));
    await fs.writeFile(path.join(ws, "fotos", "foto-1.jpg"), Buffer.from("img-1"));
    await fs.writeFile(path.join(ws, "fotos", "foto-2.jpg"), Buffer.from("img-2"));

    // collectFilesForDeploy inclui foto URL-decoded e fotos referenciadas dinamicamente
    const collected = await collectFilesForDeploy(ws, "preview");
    const names = collected.map((f) => f.file).sort();
    expect(names).toEqual([
      "fotos/fachada principal.jpg",
      "fotos/foto-1.jpg",
      "fotos/foto-2.jpg",
      "index.html",
      "script.js",
      "styles.css",
      "vercel.json",
    ]);

    // deployToVercel sem opts.buildStage usa effectiveBuildStage="preview" (injeta vercel.json) e falha se polling não chegar em READY
    let deployedFiles: string[] = [];
    globalThis.fetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const s = String(url);
      if (s.includes("/v2/files")) return new Response("{}", { status: 200 });
      if (s.endsWith("/v13/deployments") && init?.method === "POST") {
        const body = JSON.parse(String(init.body || "{}")) as { files?: Array<{ file: string }> };
        deployedFiles = (body.files || []).map((f) => f.file);
        return new Response(
          JSON.stringify({ id: "dpl_stuck", url: "stuck.vercel.app", readyState: "BUILDING" }),
          { status: 200 }
        );
      }
      if (s.includes("/v13/deployments/dpl_stuck")) {
        return new Response(
          JSON.stringify({ id: "dpl_stuck", url: "stuck.vercel.app", readyState: "BUILDING" }),
          { status: 200 }
        );
      }
      return new Response("{}", { status: 200 });
    }) as unknown as typeof fetch;

    const stuckDeploy = await deployToVercel({
      workspaceDir: ws,
      projectName: "Preview Stuck",
      token: "tok-test",
      pollMaxAttempts: 2,
      pollIntervalMs: 5,
    });
    expect(deployedFiles).toContain("vercel.json");
    expect(stuckDeploy.success).toBe(false);
    expect(stuckDeploy.error).toContain("READY");

    // verifyDeployedSiteSmoke: rejeita rewrite text/html 200 como foto, rejeita Content-Length: 0, e varre css/main.css
    globalThis.fetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const s = String(url);
      const method = (init?.method || "GET").toUpperCase();
      if (method === "GET" && s === "https://rewrite-test.vercel.app") {
        return new Response(
          '<!doctype html><html><head><link rel="stylesheet" href="css/main.css"></head><body><h1>Site</h1></body></html>',
          { status: 200, headers: { "X-Robots-Tag": "noindex, nofollow" } }
        );
      }
      if (method === "GET" && s.endsWith("/css/main.css")) {
        return new Response('.hero{background:url("../fotos/bg-html.jpg")}.card{background:url("../fotos/bg-zero.jpg")}', {
          status: 200,
          headers: { "content-type": "text/css" },
        });
      }
      if (method === "HEAD" && s.endsWith("/fotos/bg-html.jpg")) {
        // Rewrite SPA falso retornando 200 text/html!
        return new Response(null, {
          status: 200,
          headers: { "content-type": "text/html; charset=utf-8", "content-length": "1024" },
        });
      }
      if (method === "HEAD" && s.endsWith("/fotos/bg-zero.jpg")) {
        return new Response(null, {
          status: 200,
          headers: { "content-type": "image/jpeg", "content-length": "0" },
        });
      }
      return new Response(null, { status: 404 });
    }) as unknown as typeof fetch;

    const smokeRes = await verifyDeployedSiteSmoke("https://rewrite-test.vercel.app", [], {
      backoffMs: [1],
    });
    expect(smokeRes.ok).toBe(false);
    expect(smokeRes.brokenPhotos).toHaveLength(2);
    expect(smokeRes.error).toContain("Content-Type");
    expect(smokeRes.error).toContain("Content-Length");

    // normalizeOfflineAssetPaths normaliza /styles.css, /script.js, /fonts/, /fotos/ preservando URLs externas
    const normRoot = normalizeOfflineAssetPaths(
      '<link href="/styles.css"><script src="/script.js"></script><img src="/fotos/a.jpg"><a href="https://cdn.x/styles.css">x</a><link href="//cdn.x/a.css">'
    );
    expect(normRoot).toContain('href="./styles.css"');
    expect(normRoot).toContain('src="./script.js"');
    expect(normRoot).toContain('src="./fotos/a.jpg"');
    expect(normRoot).toContain('href="https://cdn.x/styles.css"');
    expect(normRoot).toContain('href="//cdn.x/a.css"');

    const normSub = normalizeOfflineAssetPaths("url('/fotos/a.jpg') url('/fonts/b.woff2')", "css/main.css");
    expect(normSub).toBe("url('../fotos/a.jpg') url('../fonts/b.woff2')");
  });

  it("Bugfixes E2E (#443): runImpeccableFirstViewport funciona no Windows sem 'Unknown argument: button,', header/menu-btn cortado em right=396px é flaggado, e rollback de repair preserva skillActivated/usage do build", async () => {
    const ws = await mkTmp("forensic-e2e-443-");

    // 1. Bug #1 (#443): runImpeccableFirstViewport no Windows (com default actionSelector sem espaços e quoting seguro)
    if (resolveImpeccableBinary() && findChromeExecutable()) {
      const fvHtml = `<!doctype html><html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>FV</title><style>body{margin:0;padding:24px;font-family:system-ui;background:#fff;color:#111}a{display:inline-block;margin-top:16px;padding:12px 20px;background:#0f766e;color:#fff;text-decoration:none}</style></head><body><h1>Título</h1><a href="https://wa.me/5511999990000">WhatsApp</a></body></html>`;
      const fvHtmlPath = path.join(ws, "fv.html");
      const fvOutDir = path.join(ws, "fv-out");
      await fs.writeFile(fvHtmlPath, fvHtml, "utf-8");
      const fvRes = await runImpeccableFirstViewport(fvHtmlPath, fvOutDir, { timeoutMs: 25_000 });
      expect(fvRes.ok).toBe(true);
      expect(fvRes.rawOutput).not.toContain("Unknown argument: button");
      expect(fvRes.supported).toBe(true);
      expect(fvRes.skipped).toBe(false);
      expect(fvRes.files.length).toBeGreaterThanOrEqual(1);
    }

    // 2. Bug #3 (#443): botão hambúrguer cortado fora da borda direita em 390×844 sob overflow-x: clip
    if (findChromeExecutable()) {
      const clippedHeaderHtml = `<!doctype html>
<html lang="pt-BR">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <meta name="robots" content="noindex, nofollow">
  <title>Header Cortado</title>
  <style>
    *, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }
    html, body { width: 100%; overflow-x: clip; font-family: system-ui, sans-serif; color: #111; background: #fff; }
    header { width: 100%; overflow-x: clip; background: #fff; border-bottom: 1px solid #e5e7eb; }
    .header-wrap { display: flex; align-items: center; gap: 12px; padding: 12px 16px; width: 396px; }
    .brand { flex: 0 0 210px; font-weight: 800; color: #111; text-decoration: none; }
    .wa-btn { flex: 0 0 130px; padding: 8px 10px; background: #0f766e; color: #fff; text-decoration: none; text-align: center; }
    #menu-btn { flex: 0 0 24px; height: 32px; background: #111; color: #fff; border: none; }
    .mobile-drawer { display: none; position: fixed; top: 0; right: 0; width: 280px; height: 100vh; background: #111; color: #fff; padding: 24px; }
    .mobile-drawer.open { display: flex; flex-direction: column; gap: 12px; }
    .mobile-drawer a { display: block; color: #fff; padding: 10px 8px; text-decoration: none; }
    main section { padding: 48px 20px; min-height: 420px; }
  </style>
</head>
<body>
  <header>
    <div class="header-wrap">
      <a class="brand" href="#top">União Locação de Máquinas</a>
      <a class="wa-btn" href="https://wa.me/5527999459631">WhatsApp</a>
      <button id="menu-btn" type="button" aria-label="Abrir menu" aria-controls="m-drawer">☰</button>
    </div>
  </header>
  <nav id="m-drawer" class="mobile-drawer">
    <a href="#servicos">Serviços</a>
    <a href="#contato">Contato</a>
  </nav>
  <main>
    <section>
      <h1>Locação de Máquinas</h1>
      <p>Entrega rápida na obra.</p>
      <a href="https://wa.me/5527999459631" style="display:inline-block;margin-top:12px;padding:12px 20px;background:#0f766e;color:#fff;text-decoration:none;">Solicitar orçamento</a>
    </section>
    <section id="servicos"><h2>Serviços</h2><p>Equipamentos revisados.</p></section>
  </main>
  <script>
    document.getElementById('menu-btn').addEventListener('click', function () {
      document.getElementById('m-drawer').classList.toggle('open');
    });
  </script>
</body>
</html>`;
      const clippedPath = path.join(ws, "clipped-header.html");
      await fs.writeFile(clippedPath, clippedHeaderHtml, "utf-8");
      const audits = await inspectLocalHtmlGeometry(clippedPath);
      const mobile = audits.find((a) => a.viewport === "mobile");
      expect(mobile).toBeDefined();
      expect(mobile!.ok).toBe(false);
      expect(mobile!.violations.map((v) => v.code)).toEqual(
        expect.arrayContaining(["header-collision", "broken-mobile-drawer"])
      );
      expect(mobile!.violations.find((v) => v.code === "header-collision")?.message).toContain("cortado fora da viewport");
      expect(mobile!.violations.find((v) => v.code === "broken-mobile-drawer")?.message).toContain("cortado fora da viewport");
    }

    // 3. Bug #5 (#443): buildRun deu timeout com HTML válido (skillActivated=true, usage presente) e repair 1/2 expirou -> preserva skillActivated e usage no resultado
    const wsLoop = await mkTmp("forensic-telemetry-443-");
    const htmlWithLeak = `<!doctype html><html lang="pt-BR"><head><meta charset="utf-8"><meta name="robots" content="noindex, nofollow"><title>T</title><style>body{margin:0;color:#111;background:#fff;}</style></head><body><main><h1>União</h1><p>wa.me/5527999459631</p></main></body></html>`;
    let callNum = 0;
    hoisted.runOpenCodeHeadless.mockImplementation(async (opts: { workspaceDir: string }) => {
      callNum += 1;
      if (callNum === 1) {
        await fs.writeFile(path.join(opts.workspaceDir, "index.html"), htmlWithLeak, "utf-8");
        return {
          success: false,
          generatedFiles: ["index.html"],
          stdout: "",
          stderr: "timeout",
          durationMs: 480_000,
          error: "OpenCode build timeout após 480000ms",
          skillActivated: true,
          modelUsed: "nvidia/nemotron-3.5-super-vl:free",
          usage: {
            promptTokens: 50_000,
            completionTokens: 4_000,
            totalTokens: 54_000,
            cachedTokens: 12_000,
            costUsd: 0,
          },
        };
      }
      return {
        success: false,
        generatedFiles: [],
        stdout: "",
        stderr: "timeout",
        durationMs: 360_000,
        error: "OpenCode repair timeout após 360000ms",
      };
    });

    const loopRes = await generateSiteWithAutoCorrection({
      workspaceDir: wsLoop,
      maxLoops: 2,
      browserSession: createQaBrowserSession(async () => null),
    });

    expect(loopRes.success).toBe(false);
    expect(loopRes.rolledBack).toBe(true);
    expect(loopRes.hasValidHtml).toBe(true);
    expect(loopRes.run.skillActivated).toBe(true);
    expect(loopRes.run.usage?.totalTokens).toBe(54_000);
    expect(loopRes.run.modelUsed).toBe("nvidia/nemotron-3.5-super-vl:free");
    expect(loopRes.usage?.totalTokens).toBe(54_000);
  }, 60_000);
});
