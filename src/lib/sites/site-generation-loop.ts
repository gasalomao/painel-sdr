import * as fsSync from "node:fs";
import * as fs from "node:fs/promises";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import {
  runOpenCodeHeadless,
  type OpenCodeRunOptions,
  type OpenCodeRunResult,
  type OpenCodeTokenUsage,
  type SiteBuildStage,
} from "./opencode-runner";
import { detectImpeccableAntiPatterns, type ImpeccableDetectResult } from "./impeccable-detector";
import {
  QA_VIEWPORTS,
  inspectLocalHtmlGeometry,
  type GeometryViolation,
  type QaViewport,
  type ViewportAudit,
} from "./qa-inspector";
import {
  buildQualityCorrectionPrompt,
  scanHtmlStatic,
  summarizeDetectorFindings,
  type QualityViolation,
} from "./site-quality-gate";

export interface GenerateSiteOptions {
  /** Bridge interno OpenAI-compatible para o OpenCode CLI. */
  bridge?: OpenCodeRunOptions["bridge"];
  /** Exige ativação da skill impeccable no build (default true). */
  requireSkillActivation?: boolean;
  workspaceDir: string;
  leadName?: string;
  niche?: string;
  /** Estágio de build: "preview" (default) ou "production". */
  buildStage?: SiteBuildStage;
  /** Diretrizes aprendidas do tenant (.md 2.0). */
  learnedDesignGuidelines?: string;
  /** Folhas de contato explícitas para envio ao OpenCode. */
  contactSheets?: string[];
  /** Tentativas extras de correção. Default: 3 (env SITE_QA_MAX_LOOPS). */
  maxLoops?: number;
  timeoutMs?: number;
  /** Sinal de abortamento externo para interromper OpenCode e encerrar o loop imediatamente. */
  signal?: AbortSignal;
  onLog?: (line: string) => void;
}

export type GenerateSiteWithAutoCorrectionOptions = GenerateSiteOptions;

export interface SiteQualityEvaluation {
  violations: QualityViolation[];
  detector: ImpeccableDetectResult;
  cssValid: boolean;
  geometryPassed: boolean;
}

export interface GenerateSiteResult {
  success: boolean;
  /** Total de execuções do OpenCode (1 geração + N correções). */
  attempts: number;
  violations: QualityViolation[];
  detector?: ImpeccableDetectResult;
  run: OpenCodeRunResult;
  usage?: OpenCodeTokenUsage & { model?: string };
}

export interface QaBrowserPage {
  setViewport(viewport: {
    width: number;
    height: number;
    isMobile: boolean;
    hasTouch: boolean;
    deviceScaleFactor: number;
  }): Promise<void>;
  goto(url: string, options: { waitUntil: string; timeout: number }): Promise<unknown>;
  evaluate<T>(script: string): Promise<T>;
  close(): Promise<void>;
}

export interface QaBrowserInstance {
  newPage(): Promise<QaBrowserPage>;
  close(): Promise<void>;
}

export interface QaBrowserSession {
  auditLocalHtml(htmlPath: string): Promise<ViewportAudit[]>;
  close(): Promise<void>;
  getLaunchCount(): number;
}

export interface EvaluateSiteQualityOptions {
  buildStage?: SiteBuildStage;
  browserSession?: QaBrowserSession;
  requireMapLinks?: boolean;
}

export function getBrowserMaxConcurrency(): number {
  const parsed = Number.parseInt(process.env.BROWSER_MAX_CONCURRENCY || "1", 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 1;
}

let activeBrowserTasks = 0;
const browserWaitQueue: Array<() => void> = [];

/**
 * Semáforo global de concorrência para avaliações Chromium (`BROWSER_MAX_CONCURRENCY`, padrão 1),
 * evitando picos de memória na VPS de 7.8 GB RAM.
 */
export async function withBrowserSemaphore<T>(fn: () => Promise<T>): Promise<T> {
  const limit = getBrowserMaxConcurrency();
  if (activeBrowserTasks >= limit) {
    await new Promise<void>((resolve) => {
      browserWaitQueue.push(resolve);
    });
  }
  activeBrowserTasks += 1;
  try {
    return await fn();
  } finally {
    activeBrowserTasks = Math.max(0, activeBrowserTasks - 1);
    const next = browserWaitQueue.shift();
    if (next) next();
  }
}

const STATIC_MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
};

function findChromeExecutable(): string | undefined {
  if (process.env.PUPPETEER_EXECUTABLE_PATH && fsSync.existsSync(process.env.PUPPETEER_EXECUTABLE_PATH)) {
    return process.env.PUPPETEER_EXECUTABLE_PATH;
  }
  if (os.platform() === "win32") {
    const winPaths = [
      "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
      "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
      path.join(process.env.LOCALAPPDATA || "", "Google", "Chrome", "Application", "chrome.exe"),
      "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
      "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
    ];
    for (const p of winPaths) {
      if (p && fsSync.existsSync(/*turbopackIgnore: true*/ p)) return p;
    }
  } else {
    const linuxPaths = [
      "/usr/bin/chromium",
      "/usr/bin/chromium-browser",
      "/usr/bin/google-chrome-stable",
      "/usr/bin/google-chrome",
    ];
    for (const p of linuxPaths) {
      if (p && fsSync.existsSync(/*turbopackIgnore: true*/ p)) return p;
    }
  }
  return undefined;
}

function buildGeometryEvalScript(vw: number, vh: number): string {
  return `(() => {
  var vw = ${vw}, vh = ${vh};
  var violations = [];
  function add(code, message) { if (violations.length < 40) violations.push({ code: code, message: message }); }
  function num(value) { return parseFloat(value) || 0; }
  function describe(el) {
    var tag = el.tagName.toLowerCase();
    var id = el.id ? "#" + el.id : "";
    var cls = typeof el.className === "string" && el.className.trim()
      ? "." + el.className.trim().split(/\\s+/).slice(0, 2).join(".")
      : "";
    return tag + id + cls;
  }

  var docWidth = document.documentElement ? document.documentElement.scrollWidth : 0;
  if (docWidth > vw + 10) add("horizontal-overflow", "Largura do documento " + docWidth + "px excede a viewport " + vw + "px.");

  if (document.body) {
    var bodyStyle = getComputedStyle(document.body);
    var bodyPad = Math.max(num(bodyStyle.paddingTop), num(bodyStyle.paddingRight), num(bodyStyle.paddingBottom), num(bodyStyle.paddingLeft));
    if (bodyPad > 16) add("body-padding", "body com padding " + bodyStyle.padding + " (máximo aceitável: 16px).");
    var bodyFont = num(bodyStyle.fontSize);
    if (bodyFont > 0 && bodyFont < 12) add("tiny-text", "body com font-size " + bodyFont + "px (mínimo 12px).");
    if (bodyFont > 24) add("oversized-text", "body com font-size " + bodyFont + "px (máximo 24px).");
  }

  var heavyText = [];
  var textNodes = document.querySelectorAll("p,h1,h2,h3,h4,h5,h6,li,span,small,blockquote,figcaption,strong,em");
  for (var i = 0; i < textNodes.length; i++) {
    var el = textNodes[i];
    if (!(el instanceof HTMLElement)) continue;
    if (el.closest('[hidden],[aria-hidden="true"]')) continue;
    if (el.offsetParent === null && getComputedStyle(el).position !== "fixed") continue;
    var rect = el.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0) continue;
    var cs = getComputedStyle(el);
    var pad = Math.max(num(cs.paddingTop), num(cs.paddingRight), num(cs.paddingBottom), num(cs.paddingLeft));
    if (pad > 32) { heavyText.push(describe(el) + " (" + Math.round(pad) + "px)"); if (heavyText.length >= 5) break; }
  }
  if (heavyText.length > 0) add("text-padding", "Elementos de texto com padding > 32px: " + heavyText.join(", ") + ".");

  var controls = document.querySelectorAll("a[href],button,[role=button],input[type=submit],summary");
  for (var c = 0; c < controls.length; c++) {
    var control = controls[c];
    if (!(control instanceof HTMLElement)) continue;
    var cr = control.getBoundingClientRect();
    if (cr.width === 0 || cr.height === 0) continue;
    var ccs = getComputedStyle(control);
    var cpad = Math.max(num(ccs.paddingTop), num(ccs.paddingRight), num(ccs.paddingBottom), num(ccs.paddingLeft));
    if (cpad > 48) add("control-padding", "Controle " + describe(control) + " com padding " + Math.round(cpad) + "px (máximo 48px).");
    if (cr.height > Math.max(140, vh * 0.3)) add("oversized-control", "Controle " + describe(control) + " com " + Math.round(cr.width) + "x" + Math.round(cr.height) + "px.");
  }

  var brokenImages = [];
  var images = document.querySelectorAll("img");
  for (var m = 0; m < images.length; m++) {
    var img = images[m];
    var rawSrc = img.getAttribute("src") || "";
    if (!rawSrc || rawSrc === "#") continue;
    if (img.complete && img.naturalWidth === 0) brokenImages.push(img.src || rawSrc);
  }
  if (brokenImages.length > 0) add("broken-images", brokenImages.length + " imagem(ns) quebrada(s): " + brokenImages.slice(0, 3).join(", "));

  var keyframes = 0;
  var sheets = Array.from(document.styleSheets);
  for (var s = 0; s < sheets.length; s++) {
    try {
      var rules = Array.from(sheets[s].cssRules);
      for (var r = 0; r < rules.length; r++) { if (rules[r] instanceof CSSKeyframesRule) keyframes += 1; }
    } catch (e) {}
  }
  if (keyframes === 0) add("missing-keyframes", "Nenhum @keyframes carregado na página.");

  var outerHtml = document.documentElement ? document.documentElement.outerHTML : "";
  if (outerHtml.indexOf("IntersectionObserver") === -1) add("missing-scroll-reveal", "Sem IntersectionObserver para revelação por scroll.");

  var waLinks = [];
  var anchors = document.querySelectorAll("a");
  for (var a = 0; a < anchors.length; a++) {
    var href = anchors[a].getAttribute("href") || "";
    if (href.indexOf("wa.me") !== -1 || href.indexOf("whatsapp.com") !== -1) waLinks.push(href);
  }

  return {
    violations: violations,
    totalImages: images.length,
    brokenImages: brokenImages,
    whatsappLinks: waLinks,
    hasHorizontalOverflow: docWidth > vw + 10,
    title: document.title || "",
    hasH1: document.querySelectorAll("h1").length > 0,
    keyframes: keyframes
  };
})()`;
}

type EvaluatedGeometry = Omit<ViewportAudit, "viewport" | "ok" | "screenshotBase64">;

async function defaultLaunchBrowser(): Promise<QaBrowserInstance | null> {
  const executablePath = findChromeExecutable();
  if (!executablePath) return null;

  const puppeteerExtra = (await import("puppeteer-extra")).default;
  const StealthPlugin = (await import("puppeteer-extra-plugin-stealth")).default;
  puppeteerExtra.use(StealthPlugin());

  const launched = await puppeteerExtra.launch({
    headless: true,
    executablePath,
    args: [
      "--no-sandbox",
      "--disable-setuid-sandbox",
      "--disable-dev-shm-usage",
      "--disable-gpu",
    ],
  });
  return launched as unknown as QaBrowserInstance;
}

/**
 * Cria uma sessão reutilizável de Chromium (1 única instância de browser/página
 * por loop QA) protegida pelo semáforo `BROWSER_MAX_CONCURRENCY`.
 */
export function createQaBrowserSession(
  launchBrowser: () => Promise<QaBrowserInstance | null> = defaultLaunchBrowser
): QaBrowserSession {
  let browser: QaBrowserInstance | null = null;
  let page: QaBrowserPage | null = null;
  let launchCount = 0;

  const ensurePage = async (): Promise<QaBrowserPage | null> => {
    if (!browser) {
      browser = await launchBrowser();
      if (!browser) return null;
      launchCount += 1;
    }
    if (!page) {
      page = await browser.newPage();
    }
    return page;
  };

  const resetInstance = async () => {
    if (page) {
      await page.close().catch(() => {});
      page = null;
    }
    if (browser) {
      await browser.close().catch(() => {});
      browser = null;
    }
  };

  return {
    getLaunchCount: () => launchCount,
    async auditLocalHtml(htmlPath: string): Promise<ViewportAudit[]> {
      const resolvedEntry = path.resolve(htmlPath);
      const baseDir = path.dirname(resolvedEntry);
      const entryName = path.basename(resolvedEntry);

      const server = http.createServer((req, res) => {
        res.setHeader("Connection", "close");
        try {
          const rawUrl = (req.url || "/").split("?")[0] || "/";
          const decoded = decodeURIComponent(rawUrl);
          const rel = decoded === "/" ? entryName : decoded.replace(/^\/+/, "");
          const candidate = path.resolve(baseDir, rel);
          const insideBase = candidate === resolvedEntry || candidate.startsWith(baseDir + path.sep);
          if (!insideBase) {
            res.statusCode = 403;
            res.end("Forbidden");
            return;
          }
          const ext = path.extname(candidate).toLowerCase();
          const contentType = STATIC_MIME_TYPES[ext];
          if (!contentType || path.basename(candidate).startsWith(".")) {
            res.statusCode = 404;
            res.end("Not found");
            return;
          }
          const data = fsSync.readFileSync(candidate);
          res.statusCode = 200;
          res.setHeader("Content-Type", contentType);
          res.end(data);
        } catch {
          res.statusCode = 404;
          res.end("Not found");
        }
      });

      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", () => resolve());
      });

      try {
        const address = server.address();
        const port = typeof address === "object" && address ? address.port : 0;
        if (!port) return [];
        const targetUrl = `http://127.0.0.1:${port}/${encodeURIComponent(entryName)}`;

        return await withBrowserSemaphore(async () => {
          try {
            const activePage = await ensurePage();
            if (!activePage) return [];

            const audits: ViewportAudit[] = [];
            for (const viewport of ["desktop", "mobile"] as QaViewport[]) {
              const spec = QA_VIEWPORTS[viewport];
              await activePage.setViewport({
                width: spec.width,
                height: spec.height,
                isMobile: spec.isMobile,
                hasTouch: spec.hasTouch,
                deviceScaleFactor: 1,
              });
              await activePage.goto(targetUrl, { waitUntil: "networkidle2", timeout: 25_000 });
              const result = await activePage.evaluate<EvaluatedGeometry>(
                buildGeometryEvalScript(spec.width, spec.height)
              );
              audits.push({
                viewport,
                ok: result.violations.length === 0,
                ...result,
              });
            }
            await activePage.goto("about:blank", { waitUntil: "load", timeout: 5_000 }).catch(() => {});
            return audits;
          } catch {
            await resetInstance();
            return [];
          }
        });
      } finally {
        server.closeIdleConnections?.();
        server.closeAllConnections?.();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    },
    async close(): Promise<void> {
      await resetInstance();
    },
  };
}

async function countPhotos(workspaceDir: string): Promise<number> {
  try {
    const files = await fs.readdir(path.join(workspaceDir, "fotos"));
    return files.filter((f) => /\.(png|jpe?g|webp)$/i.test(f) && !/^contact[-_]?sheet/i.test(f)).length;
  } catch {
    return 0;
  }
}

async function readExtraStaticSources(workspaceDir: string): Promise<Array<{ filename: string; content: string }>> {
  const results: Array<{ filename: string; content: string }> = [];
  try {
    const entries = await fs.readdir(workspaceDir);
    for (const entry of entries) {
      if (!/\.(css|m?js)$/i.test(entry)) continue;
      const fullPath = path.join(workspaceDir, entry);
      const st = await fs.stat(fullPath).catch(() => null);
      if (!st || !st.isFile() || st.size > 512_000) continue;
      const content = await fs.readFile(fullPath, "utf-8").catch(() => null);
      if (content !== null) {
        results.push({ filename: entry, content });
      }
    }
  } catch {}
  return results;
}

async function detectBriefLocationData(workspaceDir: string): Promise<boolean> {
  try {
    const txt = await fs.readFile(path.join(workspaceDir, "INFORMACOES-DO-NEGOCIO.txt"), "utf-8");
    const addressLine = txt.match(/(?:endere[çc]o|localiza[çc][aã]o)\s*:\s*([^\r\n]+)/i)?.[1]?.trim() || "";
    const hasAddress =
      addressLine.length >= 6 &&
      !/^(?:n[aã]o\s+informado|indispon[ií]vel|n\/a|-+)$/i.test(addressLine);
    const hasCoords = /(?:coordenadas|lat(?:itude)?|lng|longitude)\s*:\s*-?\d+\.\d+/i.test(txt);
    return hasAddress || hasCoords;
  } catch {
    return false;
  }
}

/**
 * Camadas 1 + 2 + 3 sobre o index.html local (antes de qualquer deploy):
 * detector oficial, scanner estático (sintaxe CSS + movimento + estágio + interatividade + fotos em CSS/JS)
 * e geometria real em Chromium protegido por semáforo.
 */
export async function evaluateSiteQuality(
  workspaceDir: string,
  options: EvaluateSiteQualityOptions = {}
): Promise<SiteQualityEvaluation> {
  const htmlPath = path.join(workspaceDir, "index.html");
  const photosCount = await countPhotos(workspaceDir);

  let html: string;
  try {
    html = await fs.readFile(htmlPath, "utf-8");
  } catch {
    return {
      violations: [{ code: "missing-index-html", message: "index.html não foi gerado no workspace." }],
      detector: {
        clean: false,
        issuesCount: 1,
        blockingIssues: 1,
        issues: ["missing-index-html"],
        rawOutput: "index.html ausente",
      },
      cssValid: false,
      geometryPassed: false,
    };
  }

  const extraSources = await readExtraStaticSources(workspaceDir);
  const requireMapLinks = options.requireMapLinks ?? (await detectBriefLocationData(workspaceDir));
  let logoFileName: string | null = null;
  try {
    const rawBrand = await fs.readFile(path.join(workspaceDir, "BRAND-IDENTITY.json"), "utf-8");
    const parsedBrand = JSON.parse(rawBrand) as { logo?: { found?: unknown; fileName?: unknown } };
    if (parsedBrand?.logo?.found === true && typeof parsedBrand.logo.fileName === "string") {
      logoFileName = parsedBrand.logo.fileName;
    }
  } catch {
    // BRAND-IDENTITY.json é opcional
  }

  const detector = await detectImpeccableAntiPatterns(htmlPath);
  const staticViolations = scanHtmlStatic(html, {
    requirePhotos: photosCount > 0,
    availablePhotosCount: photosCount,
    logoFileName,
    buildStage: options.buildStage ?? "preview",
    requireInteractiveModules: true,
    requireMapLinks,
    extraSources,
  });

  const audits = options.browserSession
    ? await options.browserSession.auditLocalHtml(htmlPath)
    : await withBrowserSemaphore(() => inspectLocalHtmlGeometry(htmlPath));
  const geometryViolations: QualityViolation[] = audits.flatMap((audit: ViewportAudit) =>
    audit.violations.map((violation: GeometryViolation) => ({
      code: `geometry-${audit.viewport}-${violation.code}`,
      message: `[${audit.viewport}] ${violation.message}`,
    }))
  );

  const detectorDetails = summarizeDetectorFindings(detector.rawOutput);
  const detectorViolations: QualityViolation[] = detector.blockingIssues > 0
    ? [
        {
          code: "impeccable-detector",
          message: `Detector oficial Impeccable: ${detector.issuesCount} anti-pattern(s) — ${detector.issues.join(", ")}${detectorDetails ? `\n${detectorDetails}` : ""}`,
        },
      ]
    : [];

  return {
    violations: [...detectorViolations, ...staticViolations, ...geometryViolations],
    detector,
    cssValid: !staticViolations.some((v) => v.code === "css-invalid"),
    geometryPassed: geometryViolations.length === 0,
  };
}

function makeAbortedOpenCodeRun(reason?: unknown): OpenCodeRunResult {
  const detail =
    reason instanceof Error
      ? reason.message
      : typeof reason === "string" && reason.trim()
        ? reason.trim()
        : "Execução do OpenCode abortada via AbortSignal.";
  return {
    success: false,
    generatedFiles: [],
    stdout: "",
    stderr: `[Aborted] ${detail}`,
    durationMs: 0,
    error: detail,
  };
}

/**
 * Gera o site e, se o gate reprovar, reexecuta o OpenCode com a lista de
 * violações antes de liberar o deploy. Deploy só acontece com `success: true`.
 */
export async function generateSiteWithAutoCorrection(
  opts: GenerateSiteOptions
): Promise<GenerateSiteResult> {
  const envLoops = Number.parseInt(process.env.SITE_QA_MAX_LOOPS || "", 10);
  const maxLoops = Math.max(0, opts.maxLoops ?? (Number.isFinite(envLoops) ? envLoops : 3));
  const buildStage = opts.buildStage ?? "preview";

  if (opts.signal?.aborted) {
    return {
      success: false,
      attempts: 0,
      violations: [],
      run: makeAbortedOpenCodeRun(opts.signal.reason),
    };
  }

  const totalUsage: OpenCodeTokenUsage & { model?: string } = {
    promptTokens: 0,
    completionTokens: 0,
    totalTokens: 0,
    cachedTokens: 0,
    costUsd: 0,
  };
  const accumulateUsage = (r: OpenCodeRunResult) => {
    if (r.modelUsed && !totalUsage.model) totalUsage.model = r.modelUsed;
    if (!r.usage) return;
    totalUsage.promptTokens += r.usage.promptTokens;
    totalUsage.completionTokens += r.usage.completionTokens;
    totalUsage.totalTokens += r.usage.totalTokens;
    totalUsage.cachedTokens = (totalUsage.cachedTokens ?? 0) + (r.usage.cachedTokens ?? 0);
    totalUsage.costUsd = (totalUsage.costUsd ?? 0) + (r.usage.costUsd ?? 0);
  };

  const runOnce = (mode: "build" | "repair", additionalPrompt?: string) =>
    runOpenCodeHeadless({
      workspaceDir: opts.workspaceDir,
      leadName: opts.leadName,
      niche: opts.niche,
      mode,
      buildStage,
      learnedDesignGuidelines: opts.learnedDesignGuidelines,
      contactSheets: opts.contactSheets,
      timeoutMs: opts.timeoutMs,
      additionalPrompt,
      bridge: opts.bridge,
      signal: opts.signal,
      onLog: opts.onLog,
    });

  let attempts = 1;
  let run = await runOnce("build");
  accumulateUsage(run);
  let everSkillActivated = run.skillActivated === true;

  if (opts.signal?.aborted || !run.success) {
    return {
      success: false,
      attempts,
      violations: [],
      run: opts.signal?.aborted && run.success ? makeAbortedOpenCodeRun(opts.signal.reason) : run,
      usage: totalUsage.totalTokens > 0 ? totalUsage : undefined,
    };
  }

  const skillNotActivatedViolation: QualityViolation = {
    code: "impeccable-skill-not-activated",
    message:
      'O agente não ativou a skill `impeccable` durante a geração. Ative-a com skill({ name: "impeccable" }) (ou /impeccable), siga seu craft floor e aplique-o ao index.html existente.',
  };

  const withSkillViolationIfMissing = (evalResult: SiteQualityEvaluation): SiteQualityEvaluation => {
    if (everSkillActivated || opts.requireSkillActivation === false) {
      return evalResult;
    }
    if (evalResult.violations.some((v) => v.code === "impeccable-skill-not-activated")) {
      return evalResult;
    }
    return {
      ...evalResult,
      violations: [skillNotActivatedViolation, ...evalResult.violations],
    };
  };

  const browserSession = createQaBrowserSession();
  try {
    if (opts.signal?.aborted) {
      return {
        success: false,
        attempts,
        violations: [],
        run: makeAbortedOpenCodeRun(opts.signal.reason),
        usage: totalUsage.totalTokens > 0 ? totalUsage : undefined,
      };
    }

    let evaluation = withSkillViolationIfMissing(
      await evaluateSiteQuality(opts.workspaceDir, { buildStage, browserSession })
    );

    while (evaluation.violations.length > 0 && attempts <= maxLoops) {
      if (opts.signal?.aborted) {
        return {
          success: false,
          attempts,
          violations: evaluation.violations,
          detector: evaluation.detector,
          run: makeAbortedOpenCodeRun(opts.signal.reason),
          usage: totalUsage.totalTokens > 0 ? totalUsage : undefined,
        };
      }

      opts.onLog?.(
        `[Quality Gate] 🔁 Tentativa ${attempts}/${maxLoops} de correção — ${evaluation.violations.length} violação(ões): ${evaluation.violations.map((v) => v.code).join(", ")}`
      );

      const nextMode: "build" | "repair" = evaluation.violations.some(
        (v) => v.code === "impeccable-skill-not-activated"
      )
        ? "build"
        : "repair";
      run = await runOnce(nextMode, buildQualityCorrectionPrompt(evaluation.violations, attempts, maxLoops));
      accumulateUsage(run);
      everSkillActivated = everSkillActivated || run.skillActivated === true;
      attempts += 1;

      if (opts.signal?.aborted || !run.success) break;
      evaluation = withSkillViolationIfMissing(
        await evaluateSiteQuality(opts.workspaceDir, { buildStage, browserSession })
      );
    }

    if (opts.signal?.aborted) {
      return {
        success: false,
        attempts,
        violations: evaluation.violations,
        detector: evaluation.detector,
        run: run.success ? makeAbortedOpenCodeRun(opts.signal.reason) : run,
        usage: totalUsage.totalTokens > 0 ? totalUsage : undefined,
      };
    }

    if (evaluation.violations.length === 0) {
      opts.onLog?.(`[Quality Gate] ✅ Aprovado em ${attempts} execução(ões): CSS válido, geometria Desktop/Mobile e movimento OK.`);
    } else {
      opts.onLog?.(
        `[Quality Gate] ❌ Reprovado após ${attempts} execução(ões): ${evaluation.violations.map((v) => `[${v.code}] ${v.message}`).join(" | ")}`
      );
    }

    return {
      success: evaluation.violations.length === 0,
      attempts,
      violations: evaluation.violations,
      detector: evaluation.detector,
      run,
      usage: totalUsage.totalTokens > 0 ? totalUsage : undefined,
    };
  } finally {
    await browserSession.close();
  }
}

export interface CorrectSiteQualityOptions {
  bridge?: OpenCodeRunOptions["bridge"];
  requireSkillActivation?: boolean;
  workspaceDir: string;
  leadName?: string;
  niche?: string;
  buildStage?: SiteBuildStage;
  /** Defeitos exatos vindos do QA pós-deploy ou Vision para orientar o reparo antes de descartar o HTML. */
  defects?: Array<string | QualityViolation>;
  browserSession?: QaBrowserSession;
  maxLoops?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
  onLog?: (line: string) => void;
}

function normalizeExternalDefects(defects?: Array<string | QualityViolation>): QualityViolation[] {
  if (!Array.isArray(defects) || defects.length === 0) return [];
  const normalized: QualityViolation[] = [];
  for (const item of defects) {
    if (typeof item === "string") {
      const trimmed = item.trim();
      if (trimmed) {
        normalized.push({ code: "qa-vision-defect", message: trimmed });
      }
    } else if (item && typeof item.code === "string" && typeof item.message === "string") {
      normalized.push({ code: item.code, message: item.message });
    }
  }
  return normalized;
}

function mergeViolations(
  primary: QualityViolation[],
  extra: QualityViolation[]
): QualityViolation[] {
  const seen = new Set(primary.map((v) => `${v.code}::${v.message}`));
  const merged = [...primary];
  for (const v of extra) {
    const key = `${v.code}::${v.message}`;
    if (!seen.has(key)) {
      seen.add(key);
      merged.push(v);
    }
  }
  return merged;
}

/**
 * Corrige um site JÁ EXISTENTE no workspace até o gate passar.
 * Usado quando a geração terminou (ou estourou o tempo) ou quando o QA/Vision pós-deploy
 * reprovou: o agente edita o index.html existente com os defeitos exatos antes de descartar.
 */
export async function correctSiteQuality(opts: CorrectSiteQualityOptions): Promise<{
  success: boolean;
  attempts: number;
  violations: QualityViolation[];
  detector?: ImpeccableDetectResult;
  run?: OpenCodeRunResult;
  usage?: OpenCodeTokenUsage & { model?: string };
}> {
  const envLoops = Number.parseInt(process.env.SITE_QA_MAX_LOOPS || "", 10);
  const maxLoops = Math.max(1, opts.maxLoops ?? (Number.isFinite(envLoops) ? envLoops : 3));
  const buildStage = opts.buildStage ?? "preview";
  const externalDefects = normalizeExternalDefects(opts.defects);

  if (opts.signal?.aborted) {
    return {
      success: false,
      attempts: 0,
      violations: externalDefects,
      run: makeAbortedOpenCodeRun(opts.signal.reason),
    };
  }

  const totalUsage: OpenCodeTokenUsage & { model?: string } = {
    promptTokens: 0,
    completionTokens: 0,
    totalTokens: 0,
    cachedTokens: 0,
    costUsd: 0,
  };

  const ownsSession = !opts.browserSession;
  const browserSession = opts.browserSession ?? createQaBrowserSession();
  try {
    let evaluation = await evaluateSiteQuality(opts.workspaceDir, { buildStage, browserSession });
    let activeViolations = mergeViolations(evaluation.violations, externalDefects);
    let attempts = 0;
    let run: OpenCodeRunResult | undefined;

    while (activeViolations.length > 0 && attempts < maxLoops) {
      if (opts.signal?.aborted) break;
      attempts += 1;
      opts.onLog?.(
        `[Quality Gate] 🔧 Correção ${attempts}/${maxLoops} — ${activeViolations.length} violação(ões): ${activeViolations.map((v) => v.code).join(", ")}`
      );

      const repairPrompt = buildQualityCorrectionPrompt(activeViolations, attempts, maxLoops);

      run = await runOpenCodeHeadless({
        workspaceDir: opts.workspaceDir,
        leadName: opts.leadName,
        niche: opts.niche,
        mode: "repair",
        buildStage,
        timeoutMs: opts.timeoutMs,
        additionalPrompt: repairPrompt,
        bridge: opts.bridge,
        signal: opts.signal,
        onLog: opts.onLog,
      });

      if (run.modelUsed && !totalUsage.model) totalUsage.model = run.modelUsed;
      if (run.usage) {
        totalUsage.promptTokens += run.usage.promptTokens;
        totalUsage.completionTokens += run.usage.completionTokens;
        totalUsage.totalTokens += run.usage.totalTokens;
        totalUsage.cachedTokens = (totalUsage.cachedTokens ?? 0) + (run.usage.cachedTokens ?? 0);
        totalUsage.costUsd = (totalUsage.costUsd ?? 0) + (run.usage.costUsd ?? 0);
      }

      if (opts.signal?.aborted || !run.success) break;
      evaluation = await evaluateSiteQuality(opts.workspaceDir, { buildStage, browserSession });
      activeViolations = evaluation.violations;
    }

    if (opts.signal?.aborted) {
      return {
        success: false,
        attempts,
        violations: activeViolations,
        detector: evaluation.detector,
        run: run && !run.success ? run : makeAbortedOpenCodeRun(opts.signal.reason),
        usage: totalUsage.totalTokens > 0 ? totalUsage : undefined,
      };
    }

    if (activeViolations.length === 0) {
      opts.onLog?.(`[Quality Gate] ✅ Aprovado após ${attempts} correção(ões).`);
    } else {
      opts.onLog?.(
        `[Quality Gate] ❌ Reprovado após ${attempts} correção(ões): ${activeViolations.map((v) => `[${v.code}] ${v.message}`).join(" | ")}`
      );
    }

    return {
      success: activeViolations.length === 0,
      attempts,
      violations: activeViolations,
      detector: evaluation.detector,
      run,
      usage: totalUsage.totalTokens > 0 ? totalUsage : undefined,
    };
  } finally {
    if (ownsSession) {
      await browserSession.close();
    }
  }
}
