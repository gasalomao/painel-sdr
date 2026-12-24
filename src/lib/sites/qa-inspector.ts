import * as fs from "node:fs";
import * as fsPromises from "node:fs/promises";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { getAiKeys } from "@/lib/ai-keys";
import { extractGeminiUsage } from "@/lib/token-usage";
import { validateHtmlCss } from "./impeccable-detector";
import { executeOpenCodeBridgeChat } from "./opencode-bridge";
import { formatAutonomousProviderLabel, resolveAutonomousPreviewModels } from "./autonomous-models";
import { isAllowedDeployRelativePath } from "./vercel-deployer";

export type QaViewport = "desktop" | "mobile";

export interface GeometryViolation {
  code: string;
  message: string;
}

export interface ScrollMotionProbeResult {
  scrollHeight: number;
  viewportHeight: number;
  sampledNodes: number;
  changedNodes: number;
  transformChanges: number;
  clipChanges: number;
  opacityChanges: number;
  filterChanges: number;
  letterSpacingChanges: number;
  widthChanges: number;
  classChanges: number;
  distinctBandsChanged: number;
  /** Verdadeiro quando a página tem altura rolável suficiente e apresentou movimento real em múltiplas faixas ou nós. */
  passed: boolean;
}

export interface ViewportAudit {
  viewport: QaViewport;
  ok: boolean;
  violations: GeometryViolation[];
  totalImages: number;
  brokenImages: string[];
  whatsappLinks: string[];
  hasHorizontalOverflow: boolean;
  title: string;
  hasH1: boolean;
  keyframes: number;
  screenshotBase64?: string;
  /** Print capturado próximo de 45% do scroll no desktop (para inspecionar galeria, meio da página e animações). */
  midScrollScreenshotBase64?: string;
  /** Telemetria real de movimento durante a rolagem no Chromium desktop (1440×900). */
  scrollMotion?: ScrollMotionProbeResult;
  /** Avisos não bloqueantes coletados no viewport (ex.: /favicon.ico 404). */
  warnings?: string[];
}

export interface VisionCritiqueResult {
  score: number;
  strengths: string[];
  weaknesses: string[];
  summary: string;
  designSpecificityScore?: number;
  designSpecificityVerdict?: string;
  /** True quando a falha foi de infraestrutura da API de Vision (429/503/timeout/rede) após retry curto. */
  infraDegraded?: boolean;
  infraError?: string;
  usage?: {
    model: string;
    provider: string;
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
  };
}

export interface TripleQAReport {
  passed: boolean;
  score: number;
  http: {
    status: number;
    responseTimeMs: number;
    ok: boolean;
  };
  dom: {
    totalImages: number;
    brokenImages: string[];
    whatsappLinks: string[];
    hasHorizontalOverflow: boolean;
    title: string;
    hasH1: boolean;
  };
  geometry: {
    desktop: ViewportAudit;
    mobile: ViewportAudit;
  };
  css: {
    valid: boolean;
    errors: string[];
  };
  critique: VisionCritiqueResult;
  screenshotBase64?: string;
  desktopScreenshotBase64?: string;
  infraDegraded?: boolean;
  error?: string;
}

export interface QaPageLike {
  setViewport(viewport: {
    width: number;
    height: number;
    isMobile: boolean;
    hasTouch: boolean;
    deviceScaleFactor: number;
  }): Promise<void>;
  goto(url: string, options: { waitUntil: string; timeout: number }): Promise<unknown>;
  evaluate<T>(script: string): Promise<T>;
  screenshot?(options?: {
    type?: "jpeg" | "png" | "webp";
    quality?: number;
    fullPage?: boolean;
    clip?: { x: number; y: number; width: number; height: number; scale?: number };
  }): Promise<Uint8Array | Buffer | string>;
  on?(event: string, handler: (...args: unknown[]) => void): unknown;
  off?(event: string, handler: (...args: unknown[]) => void): unknown;
  setDefaultTimeout?(timeout: number): void;
  close(): Promise<void>;
}

export interface QaBrowserLike {
  newPage(): Promise<QaPageLike>;
  close(): Promise<void>;
  process?(): { pid?: number; kill?: (signal?: NodeJS.Signals | number) => boolean } | null;
}

export interface HardenedChromiumLaunchResult {
  browser: QaBrowserLike;
  userDataDir: string;
  close: () => Promise<void>;
}

export const QA_VIEWPORTS: Record<
  QaViewport,
  { width: number; height: number; isMobile: boolean; hasTouch: boolean }
> = {
  desktop: { width: 1440, height: 900, isMobile: false, hasTouch: false },
  mobile: { width: 390, height: 844, isMobile: true, hasTouch: true },
};

export const HARDENED_CHROMIUM_ARGS: readonly string[] = [
  "--no-sandbox",
  "--disable-setuid-sandbox",
  "--disable-dev-shm-usage",
  "--no-zygote",
  "--no-first-run",
  "--disable-crash-reporter",
  "--disable-extensions",
  "--disable-background-networking",
  "--disable-gpu",
];

const CHROMIUM_LAUNCH_TIMEOUT_MS = 35_000;
const CHROMIUM_PROTOCOL_TIMEOUT_MS = 45_000;
export const CHROMIUM_PAGE_DEFAULT_TIMEOUT_MS = 25_000;
const CHROMIUM_CLOSE_TIMEOUT_MS = 5_000;
const VISION_REQUEST_TIMEOUT_MS = 25_000;
const VISION_MAX_TOKENS = 700;
const THUMBNAIL_JPEG_QUALITY = 72;
const THUMBNAIL_MAX_WIDTH = 1024;

export function getBrowserMaxConcurrency(): number {
  const parsed = Number.parseInt(process.env.BROWSER_MAX_CONCURRENCY || "1", 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 1;
}

let activeBrowserTasks = 0;
const browserWaitQueue: Array<() => void> = [];

/**
 * Semáforo global único para TODA abertura de Chromium (local e QA),
 * serializando execuções conforme `BROWSER_MAX_CONCURRENCY` (padrão 1).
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

export function findChromeExecutable(): string | undefined {
  if (process.env.PUPPETEER_EXECUTABLE_PATH && fs.existsSync(process.env.PUPPETEER_EXECUTABLE_PATH)) {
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
      if (p && fs.existsSync(/*turbopackIgnore: true*/ p)) return p;
    }
  } else {
    const linuxPaths = [
      "/usr/bin/chromium",
      "/usr/bin/chromium-browser",
      "/usr/bin/google-chrome-stable",
      "/usr/bin/google-chrome",
    ];
    for (const p of linuxPaths) {
      if (p && fs.existsSync(/*turbopackIgnore: true*/ p)) return p;
    }
  }
  return undefined;
}

export function buildHardenedChromiumEnv(tmpDir: string, baseEnv: NodeJS.ProcessEnv = process.env): Record<string, string | undefined> {
  return {
    ...baseEnv,
    HOME: tmpDir,
    XDG_CONFIG_HOME: tmpDir,
    XDG_CACHE_HOME: tmpDir,
    CHROME_CRASHPAD_PIPE_NAME: "",
  };
}

/**
 * Encerra o browser com fallback `SIGKILL` caso `browser.close()` trave além de `timeoutMs` (padrão 5s).
 */
export async function closeBrowserWithTimeout(
  browser: QaBrowserLike | null | undefined,
  timeoutMs = CHROMIUM_CLOSE_TIMEOUT_MS
): Promise<void> {
  if (!browser) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let closed = false;
  try {
    await Promise.race([
      browser
        .close()
        .catch(() => {})
        .finally(() => {
          closed = true;
        }),
      new Promise<void>((resolve) => {
        timer = setTimeout(() => {
          if (!closed) {
            try {
              browser.process?.()?.kill?.("SIGKILL");
            } catch {}
          }
          resolve();
        }, timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Lança Chromium headless usando `puppeteer-core` puro (ZERO `puppeteer-extra` / `StealthPlugin`)
 * endurecido para Docker Bookworm: `userDataDir` temporário isolado, `HOME`/`XDG_*` efêmeros,
 * `CHROME_CRASHPAD_PIPE_NAME=""`, `timeout: 35_000`, `protocolTimeout: 45_000` e cleanup garantido.
 */
export async function launchHardenedChromium(opts?: {
  executablePath?: string;
  signal?: AbortSignal;
}): Promise<HardenedChromiumLaunchResult> {
  opts?.signal?.throwIfAborted();
  const executablePath = opts?.executablePath ?? findChromeExecutable();
  if (!executablePath) {
    throw new Error("Executável do Chromium/Chrome não encontrado no sistema.");
  }

  const userDataDir = await fsPromises.mkdtemp(path.join(os.tmpdir(), "qa-chromium-"));
  let browser: QaBrowserLike | null = null;

  const cleanupDir = async () => {
    await fsPromises
      .rm(userDataDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 150 })
      .catch(() => {});
  };

  try {
    opts?.signal?.throwIfAborted();
    const puppeteerCore = (await import("puppeteer-core")).default;
    const launched = await puppeteerCore.launch({
      headless: true,
      executablePath,
      userDataDir,
      env: buildHardenedChromiumEnv(userDataDir),
      args: [...HARDENED_CHROMIUM_ARGS],
      timeout: CHROMIUM_LAUNCH_TIMEOUT_MS,
      protocolTimeout: CHROMIUM_PROTOCOL_TIMEOUT_MS,
    });
    browser = launched as unknown as QaBrowserLike;

    if (opts?.signal?.aborted) {
      await closeBrowserWithTimeout(browser);
      await cleanupDir();
      opts.signal.throwIfAborted();
    }

    let closedOnce = false;
    return {
      browser,
      userDataDir,
      close: async () => {
        if (closedOnce) return;
        closedOnce = true;
        try {
          await closeBrowserWithTimeout(browser, CHROMIUM_CLOSE_TIMEOUT_MS);
        } finally {
          await cleanupDir();
        }
      },
    };
  } catch (err) {
    if (browser) {
      await closeBrowserWithTimeout(browser, CHROMIUM_CLOSE_TIMEOUT_MS);
    }
    await cleanupDir();
    throw err;
  }
}

export function failedAudit(viewport: QaViewport, reason: string): ViewportAudit {
  return {
    viewport,
    ok: false,
    violations: [{ code: "qa-browser-failed", message: reason }],
    totalImages: 0,
    brokenImages: [],
    whatsappLinks: [],
    hasHorizontalOverflow: false,
    title: "",
    hasH1: false,
    keyframes: 0,
  };
}

type GeometryResult = Omit<ViewportAudit, "viewport" | "ok" | "screenshotBase64">;

/**
 * Script assíncrono executado DENTRO do browser (string de propósito para evitar `__name` do tsx/esbuild):
 * 1. Aguarda `document.fonts.ready` com limite <= 3s;
 * 2. Força `loading="eager"` em imagens visíveis + auto-scroll completo até o fundo + 700ms de assentamento;
 * 3. Detecta APENAS hard blockers físicos objetivos (`stuck-invisible-content`, `broken-images`,
 *    `horizontal-overflow` > 4px, e presença básica de `<h1>` visível + CTA/WhatsApp no documento).
 */
export function buildGeometryScript(vw: number, vh: number): string {
  return `(async () => {
  var vw = ${vw}, vh = ${vh};
  var violations = [];
  function add(code, message) { if (violations.length < 40) violations.push({ code: code, message: message }); }
  function sleep(ms) { return new Promise(function (resolve) { setTimeout(resolve, ms); }); }
  function describe(el) {
    var tag = el.tagName ? el.tagName.toLowerCase() : "el";
    var id = el.id ? "#" + el.id : "";
    var cls = typeof el.className === "string" && el.className.trim()
      ? "." + el.className.trim().split(/\\s+/).slice(0, 2).join(".")
      : "";
    return tag + id + cls;
  }
  function isIntentionallyHidden(el) {
    if (!el || !(el instanceof Element)) return true;
    if (el.closest('[hidden], [aria-hidden="true"], template, noscript, dialog:not([open]), details:not([open])')) {
      return true;
    }
    var cur = el;
    while (cur && cur.nodeType === 1) {
      var cs = getComputedStyle(cur);
      if (cs.display === "none") return true;
      cur = cur.parentElement;
    }
    return false;
  }

  // 1. Espera limitada (<= 3s) por fontes
  try {
    if (document.fonts && document.fonts.ready) {
      await Promise.race([document.fonts.ready, sleep(3000)]);
    }
  } catch (e) {}

  // 2. Força carregamento eager em imagens não ocultas
  var allImgs = Array.from(document.querySelectorAll("img"));
  for (var ii = 0; ii < allImgs.length; ii++) {
    var im = allImgs[ii];
    if (!isIntentionallyHidden(im) && im.loading === "lazy") {
      try { im.loading = "eager"; } catch (e) {}
    }
  }

  // 3. Auto-scroll completo até o fundo da página para disparar reveals e lazy assets
  try {
    var step = Math.max(240, Math.round(vh * 0.72));
    var maxSteps = 45;
    var y = 0;
    for (var st = 0; st < maxSteps; st++) {
      var shNow = Math.max(
        document.documentElement ? document.documentElement.scrollHeight : 0,
        document.body ? document.body.scrollHeight : 0
      );
      window.scrollTo(0, y);
      if (y + vh >= shNow) break;
      y = Math.min(shNow, y + step);
      await sleep(45);
    }
    var finalBottom = Math.max(
      document.documentElement ? document.documentElement.scrollHeight : 0,
      document.body ? document.body.scrollHeight : 0
    );
    window.scrollTo(0, finalBottom);
  } catch (e) {}

  // 4. Assentamento de 700ms após scroll completo
  await sleep(700);

  // Espera extra curta (<= 1200ms) para imagens visíveis terminarem de decodificar
  try {
    var pendingImgs = allImgs.filter(function (im) {
      var raw = im.getAttribute("src") || "";
      return raw && raw !== "#" && !isIntentionallyHidden(im) && !im.complete;
    });
    if (pendingImgs.length > 0) {
      await Promise.race([
        Promise.all(pendingImgs.map(function (im) {
          return new Promise(function (resolve) {
            im.addEventListener("load", resolve, { once: true });
            im.addEventListener("error", resolve, { once: true });
          });
        })),
        sleep(1200)
      ]);
    }
  } catch (e) {}

  // 5. Blocker: stuck-invisible-content (após scroll completo + 700ms)
  var totalScrollHeight = Math.max(
    document.documentElement ? document.documentElement.scrollHeight : 0,
    document.body ? document.body.scrollHeight : 0
  );
  if (totalScrollHeight < 600) {
    add("stuck-invisible-content", "Página colapsada com scrollHeight=" + totalScrollHeight + "px (< 600px).");
  }

  var stuckCandidates = Array.from(document.querySelectorAll("[data-reveal], section, img, iframe"));
  var stuckNodes = [];
  for (var k = 0; k < stuckCandidates.length; k++) {
    var node = stuckCandidates[k];
    if (!(node instanceof HTMLElement)) continue;
    if (isIntentionallyHidden(node)) continue;
    var nRect = node.getBoundingClientRect();
    if (nRect.width < 20 || nRect.height < 20) continue;
    var nCs = getComputedStyle(node);
    var op = parseFloat(nCs.opacity);
    if (!Number.isNaN(op) && op < 0.1) {
      // Evita duplicar filhos quando o ancestral já foi reportado como preso em opacity < 0.1
      var coveredByParent = stuckNodes.some(function (prev) { return prev.contains(node); });
      if (!coveredByParent) stuckNodes.push(node);
    }
  }
  if (stuckNodes.length > 0) {
    var stuckList = stuckNodes.slice(0, 5).map(describe).join(", ");
    add(
      "stuck-invisible-content",
      stuckNodes.length + " elemento(s) preso(s) em opacity < 0.1 após scroll completo + 700ms: " + stuckList + "."
    );
  }

  // Volta ao topo para avaliar 1ª dobra (Hero + CTA) e preparar screenshot
  try {
    window.scrollTo(0, 0);
    await sleep(80);
  } catch (e) {}

  // 6. Blocker: horizontal-overflow (> vw + 4px) OU elementos visíveis vazando sob overflow-x: clip/hidden (> vw + 12px ou < -12px)
  var docWidth = document.documentElement ? document.documentElement.scrollWidth : 0;
  var hasHorizontalOverflow = docWidth > vw + 4;
  function hasScrollableXAncestor(el) {
    var cur = el.parentElement;
    while (cur && cur !== document.body && cur !== document.documentElement) {
      var pcs = getComputedStyle(cur);
      if (pcs.overflowX === "auto" || pcs.overflowX === "scroll") return true;
      cur = cur.parentElement;
    }
    return false;
  }
  function hasNonRootClipAncestor(el) {
    var cur = el.parentElement;
    while (cur && cur !== document.body && cur !== document.documentElement) {
      var pcs = getComputedStyle(cur);
      if (pcs.overflowX === "hidden" || pcs.overflowX === "clip") return true;
      cur = cur.parentElement;
    }
    return false;
  }
  if (hasHorizontalOverflow) {
    var offenders = [];
    var allEls = document.querySelectorAll("body *");
    for (var o = 0; o < allEls.length; o++) {
      var oe = allEls[o];
      if (!(oe instanceof HTMLElement)) continue;
      var oTag = oe.tagName.toLowerCase();
      if (oTag === "script" || oTag === "style" || oTag === "noscript" || oTag === "template") continue;
      if (isIntentionallyHidden(oe)) continue;
      var oRect = oe.getBoundingClientRect();
      if (oRect.width === 0 || oRect.height === 0) continue;
      var spillRight = oRect.right - vw;
      var spillLeft = -oRect.left;
      var spill = Math.max(spillRight, spillLeft);
      if (spill > 4) {
        offenders.push({ el: oe, label: describe(oe) + " (+" + Math.round(spill) + "px)", spill: spill });
      }
    }
    // Prefere elementos folha / mais específicos entre os culpados
    var leafOffenders = offenders.filter(function (cand) {
      return !offenders.some(function (other) { return other.el !== cand.el && cand.el.contains(other.el); });
    });
    var ranked = (leafOffenders.length > 0 ? leafOffenders : offenders)
      .sort(function (a, b) { return b.spill - a.spill; })
      .slice(0, 3)
      .map(function (x) { return x.label; });
    add(
      "horizontal-overflow",
      "Overflow horizontal (" + docWidth + "px > " + vw + "px)" +
        (ranked.length > 0 ? ". Top culpados: " + ranked.join(", ") : ".")
    );
  } else {
    // Mesmo quando html/body usam overflow-x: clip/hidden, detecta elementos visíveis saindo > vw + 12px ou < -12px
    try {
      var clippedOffenders = [];
      var bodyEls = document.querySelectorAll("body *");
      for (var co = 0; co < bodyEls.length; co++) {
        var coe = bodyEls[co];
        if (!(coe instanceof HTMLElement)) continue;
        var coTag = coe.tagName.toLowerCase();
        if (coTag === "script" || coTag === "style" || coTag === "noscript" || coTag === "template") continue;
        if (isIntentionallyHidden(coe)) continue;
        var coCs = getComputedStyle(coe);
        if (coCs.visibility === "hidden" || parseFloat(coCs.opacity || "1") < 0.1) continue;
        if (hasScrollableXAncestor(coe) || hasNonRootClipAncestor(coe)) continue;
        var coRect = coe.getBoundingClientRect();
        if (coRect.width < 24 || coRect.height < 14) continue;
        // Ignora drawers/modais off-canvas intencionalmente ocultos fora da tela
        var coIdCls = ((coe.id || "") + " " + (typeof coe.className === "string" ? coe.className : "")).toLowerCase();
        if (
          coCs.position === "fixed" &&
          (coRect.left >= vw - 2 || coRect.right <= 2) &&
          (coCs.pointerEvents === "none" || /(?:drawer|modal|mobile-nav|mobile-menu|off-canvas|lightbox)/.test(coIdCls))
        ) {
          continue;
        }
        var coSpillRight = coRect.right - vw;
        var coSpillLeft = -coRect.left;
        var coSpill = Math.max(coSpillRight, coSpillLeft);
        // Só acusa quando parte do elemento intersecta/pertence à área da página ou excede > 12px fora de clip
        if (coSpill > 12 && (coRect.left < vw || coRect.right > 0)) {
          clippedOffenders.push({ el: coe, label: describe(coe) + " (+" + Math.round(coSpill) + "px)", spill: coSpill });
        }
      }
      var leafClipped = clippedOffenders.filter(function (cand) {
        return !clippedOffenders.some(function (other) { return other.el !== cand.el && cand.el.contains(other.el); });
      });
      if (leafClipped.length > 0) {
        hasHorizontalOverflow = true;
        var rankedClipped = leafClipped
          .sort(function (a, b) { return b.spill - a.spill; })
          .slice(0, 3)
          .map(function (x) { return x.label; });
        add(
          "horizontal-overflow",
          "Overflow horizontal mascarado por overflow-x: clip/hidden (> " + vw + "px + 12px). Top culpados: " +
            rankedClipped.join(", ") + "."
        );
      }
    } catch (e) {}
  }

  // 7. Blocker: broken-images (ignorando containers intencionalmente ocultos; inclui <img src=""> visível)
  var brokenImages = [];
  for (var m = 0; m < allImgs.length; m++) {
    var img = allImgs[m];
    if (isIntentionallyHidden(img)) continue;
    var rawSrc = (img.getAttribute("src") || "").trim();
    if (!rawSrc || rawSrc === "#") {
      brokenImages.push(describe(img) + " (src vazio)");
      continue;
    }
    if (img.naturalWidth === 0) {
      brokenImages.push(img.currentSrc || img.src || rawSrc);
    }
  }
  if (brokenImages.length > 0) {
    add("broken-images", brokenImages.length + " imagem(ns) quebrada(s): " + brokenImages.slice(0, 5).join(", "));
  }

  // 8. Blocker: missing-hero-or-cta (presença básica de <h1> visível e CTA/WhatsApp no documento;
  // relaxa cortes rígidos de pixel de dobra mobile y > 844 para layouts editoriais válidos)
  function isVisiblyRendered(el) {
    if (!(el instanceof HTMLElement)) return false;
    if (isIntentionallyHidden(el)) return false;
    var cs = getComputedStyle(el);
    if (cs.visibility === "hidden") return false;
    var opVal = parseFloat(cs.opacity);
    if (!Number.isNaN(opVal) && opVal < 0.1) return false;
    var r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  }

  var h1Nodes = Array.from(document.querySelectorAll("h1"));
  var visibleH1 = null;
  for (var hi = 0; hi < h1Nodes.length; hi++) {
    if (isVisiblyRendered(h1Nodes[hi])) {
      visibleH1 = h1Nodes[hi];
      break;
    }
  }

  var heroIssues = [];
  if (!visibleH1) {
    heroIssues.push("Sem <h1> visível no documento (" + vw + "x" + vh + ")");
  } else {
    var h1Rect = visibleH1.getBoundingClientRect();
    if (h1Rect.height > vh * 0.75) {
      heroIssues.push(
        "<h1> gigante ocupa " + Math.round(h1Rect.height) + "px (" +
        Math.round((h1Rect.height / vh) * 100) + "% da altura de " + vh + "px), cortando o CTA"
      );
    }
  }

  var ctaCandidates = Array.from(document.querySelectorAll('a[href], button:not([disabled]), [role="button"], input[type="submit"]:not([disabled])'));
  var hasActionCta = false;
  for (var ci = 0; ci < ctaCandidates.length; ci++) {
    var cta = ctaCandidates[ci];
    if (!isVisiblyRendered(cta)) continue;
    var ctaCs = getComputedStyle(cta);
    if (ctaCs.pointerEvents === "none") continue;
    var ctaRect = cta.getBoundingClientRect();
    if (ctaRect.width < 36 || ctaRect.height < 24) continue;

    // Evita confundir link simples de menu <nav> sem ação com CTA ou link de WhatsApp
    var inNav = Boolean(cta.closest("nav"));
    if (inNav && cta.tagName.toLowerCase() === "a") {
      var hrefAttr = (cta.getAttribute("href") || "").toLowerCase();
      var clsAttr = typeof cta.className === "string" ? cta.className.toLowerCase() : "";
      var isActionNavLink =
        hrefAttr.indexOf("wa.me") !== -1 ||
        hrefAttr.indexOf("whatsapp") !== -1 ||
        hrefAttr.indexOf("tel:") === 0 ||
        /(?:btn|cta|button|action|whatsapp|agendar|orcamento)/.test(clsAttr);
      if (!isActionNavLink) continue;
    }
    hasActionCta = true;
    break;
  }

  if (!hasActionCta) {
    var waFallback = document.querySelectorAll('a[href*="wa.me"], a[href*="whatsapp.com"]');
    for (var wi = 0; wi < waFallback.length; wi++) {
      if (isVisiblyRendered(waFallback[wi])) {
        hasActionCta = true;
        break;
      }
    }
  }

  if (!hasActionCta) {
    heroIssues.push("Sem botão/link CTA ou WhatsApp visível e clicável no documento (" + vw + "x" + vh + ")");
  }
  if (heroIssues.length > 0) {
    add("missing-hero-or-cta", heroIssues.join("; ") + ".");
  }

  // Volta ao topo para inspecionar geometria acima da dobra (header, h1, hero e drawer inicial)
  try { window.scrollTo(0, 0); } catch (e) {}

  // 9. Blocker objetivo: elemento de topo (header/logo/wordmark/h1) cortado acima da viewport (top < -4px)
  try {
    var topCandidates = Array.from(
      document.querySelectorAll('header a, header img, header h1, header span, header [class*="logo"], header [class*="brand"], header [class*="wordmark"], h1')
    );
    var clippedTop = [];
    for (var tc = 0; tc < topCandidates.length; tc++) {
      var tel = topCandidates[tc];
      if (!isVisiblyRendered(tel)) continue;
      var tCls = typeof tel.className === "string" ? tel.className : "";
      if (/(?:sr-only|visually-hidden|skip)/i.test(tCls)) continue;
      var tRect = tel.getBoundingClientRect();
      if (tRect.width < 20 || tRect.height < 14) continue;
      if (tRect.top < -4 && tRect.bottom > 0) {
        var labelTop = describe(tel) + " (top=" + Math.round(tRect.top) + "px)";
        if (clippedTop.indexOf(labelTop) === -1) clippedTop.push(labelTop);
      }
    }
    if (clippedTop.length > 0) {
      add(
        "clipped-top-element",
        "Elemento(s) cortado(s) acima do topo da viewport: " + clippedTop.slice(0, 3).join(", ") + "."
      );
    }
  } catch (e) {}

  // 10. Blocker objetivo: texto vazando horizontal ou verticalmente para fora do card/bloco não rolável
  try {
    var cardCandidates = Array.from(
      document.querySelectorAll('article, blockquote, [class*="card"], [class*="review"], [class*="depo"], [class*="testim"], [class*="service"], [class*="item"]')
    );
    var textOverflowOffenders = [];
    for (var cc = 0; cc < cardCandidates.length; cc++) {
      var cel = cardCandidates[cc];
      if (!(cel instanceof HTMLElement) || !isVisiblyRendered(cel)) continue;
      var cCs = getComputedStyle(cel);
      var cRect = cel.getBoundingClientRect();
      var descendants = cel.querySelectorAll("*");
      var hasHorizSpill = false;
      var hasVertSpill = false;

      if (cCs.overflowX !== "auto" && cCs.overflowX !== "scroll" && cel.clientWidth >= 80) {
        if (cel.scrollWidth > cel.clientWidth + 6) {
          for (var d = 0; d < descendants.length; d++) {
            var del = descendants[d];
            if (!(del instanceof HTMLElement) || !isVisiblyRendered(del)) continue;
            if (!(del.textContent || "").trim()) continue;
            var dCs = getComputedStyle(del);
            if (dCs.textOverflow === "ellipsis" && (dCs.overflowX === "hidden" || dCs.overflowX === "clip")) continue;
            var dRect = del.getBoundingClientRect();
            if (dRect.right > cRect.right + 6 || (del.clientWidth > 0 && del.scrollWidth > del.clientWidth + 6)) {
              hasHorizSpill = true;
              break;
            }
          }
          if (!hasHorizSpill && (cel.textContent || "").trim()) {
            // Caso o texto esteja diretamente no card sem wrapper filho
            if (!(cCs.textOverflow === "ellipsis" && (cCs.overflowX === "hidden" || cCs.overflowX === "clip"))) {
              hasHorizSpill = true;
            }
          }
        }
      }

      if (cCs.overflowY !== "auto" && cCs.overflowY !== "scroll" && cel.clientHeight >= 40) {
        var clippedY = cCs.overflowY === "hidden" || cCs.overflowY === "clip";
        if (cel.scrollHeight > cel.clientHeight + 10) {
          for (var dv = 0; dv < descendants.length; dv++) {
            var dvel = descendants[dv];
            if (!(dvel instanceof HTMLElement) || !isVisiblyRendered(dvel)) continue;
            if (!(dvel.textContent || "").trim()) continue;
            var dvTag = dvel.tagName.toLowerCase();
            if (dvTag === "img" || dvTag === "svg" || dvTag === "picture" || dvTag === "figure") continue;
            var dvCs = getComputedStyle(dvel);
            if (dvCs.webkitLineClamp && dvCs.webkitLineClamp !== "none" && dvCs.display === "-webkit-box") continue;
            var dvRect = dvel.getBoundingClientRect();
            if (dvRect.bottom > cRect.bottom + 8 || (clippedY && dvel.clientHeight > 0 && dvel.scrollHeight > dvel.clientHeight + 10)) {
              hasVertSpill = true;
              break;
            }
          }
        }
      }

      if (hasHorizSpill || hasVertSpill) {
        var spillParts = [];
        if (hasHorizSpill) spillParts.push("X +" + Math.max(0, Math.round(cel.scrollWidth - cel.clientWidth)) + "px");
        if (hasVertSpill) spillParts.push("Y +" + Math.max(0, Math.round(cel.scrollHeight - cel.clientHeight)) + "px");
        textOverflowOffenders.push({ el: cel, label: describe(cel) + " (" + spillParts.join(", ") + ")" });
      }
    }
    var leafTextOverflow = textOverflowOffenders.filter(function (cand) {
      return !textOverflowOffenders.some(function (other) { return other.el !== cand.el && cand.el.contains(other.el); });
    });
    if (leafTextOverflow.length > 0) {
      add(
        "element-text-overflow",
        leafTextOverflow.length + " container(es) com texto vazando da borda: " +
          leafTextOverflow.slice(0, 3).map(function (x) { return x.label; }).join(", ") + "."
      );
    }
  } catch (e) {}

  // Helper: identifica gatilho real de menu mobile (ignorando botões CTA / WhatsApp no header)
  function isMobileMenuTriggerEl(el) {
    if (!(el instanceof HTMLElement)) return false;
    var tag = el.tagName.toLowerCase();
    var href = (el.getAttribute("href") || "").toLowerCase();
    var txt = (el.textContent || "").replace(/\\s+/g, " ").trim().toLowerCase();
    var attrs = (
      (el.id || "") + " " +
      (typeof el.className === "string" ? el.className : "") + " " +
      (el.getAttribute("aria-label") || "") + " " +
      (el.getAttribute("title") || "")
    ).toLowerCase();
    if (
      href.indexOf("wa.me") !== -1 ||
      href.indexOf("whatsapp") !== -1 ||
      href.indexOf("tel:") === 0 ||
      /(?:whatsapp|or[çc]amento|agendar|solicitar|chamar|ligar|falar\\s+conosco|fale\\s+conosco)/.test(txt + " " + attrs)
    ) {
      return false;
    }
    if (
      el.hasAttribute("aria-controls") ||
      el.hasAttribute("aria-expanded") ||
      href === "#menu" ||
      tag === "summary" ||
      (tag === "label" && el.hasAttribute("for")) ||
      /(?:menu|hambur|burger|drawer|nav-toggle|mobile-nav|mobile-menu|toggle-nav|bars)/.test(attrs) ||
      /[☰≡]/.test(el.textContent || "") ||
      txt === "menu"
    ) {
      return true;
    }
    if (tag === "button" || el.getAttribute("role") === "button") {
      if (txt.length <= 12 && (el.querySelector("svg") || el.querySelectorAll("span").length >= 2)) {
        return true;
      }
    }
    return false;
  }

  // 11. Blocker objetivo (mobile): <header> esconde links de navegação sem expor botão funcional de menu visível
  if (vw <= 500) {
    try {
      var siteHeader = document.querySelector("header");
      if (siteHeader && isVisiblyRendered(siteHeader)) {
        var navTagLinks = Array.from(siteHeader.querySelectorAll("nav a[href]"));
        var extraMenuLinks = Array.from(
          siteHeader.querySelectorAll('ul a[href], [class*="nav"] a[href], [class*="menu"] a[href]')
        ).filter(function (lnk) {
          var h = (lnk.getAttribute("href") || "").toLowerCase();
          var cls = typeof lnk.className === "string" ? lnk.className.toLowerCase() : "";
          if (h.indexOf("wa.me") !== -1 || h.indexOf("whatsapp") !== -1 || h.indexOf("tel:") === 0) return false;
          if (/(?:logo|brand|wordmark|cta|btn-wa|whatsapp)/.test(cls)) return false;
          return true;
        });
        var navLinks = navTagLinks.length >= 2 ? navTagLinks : extraMenuLinks;
        if (navLinks.length >= 2) {
          var anyNavLinkVisible = navLinks.some(function (lnk) { return isVisiblyRendered(lnk); });
          if (!anyNavLinkVisible) {
            var rawTriggers = Array.from(
              siteHeader.querySelectorAll('button, [role="button"], summary, label[for], [aria-controls], [aria-expanded], a[href="#menu"]')
            );
            var menuTriggers = rawTriggers.filter(isMobileMenuTriggerEl);
            var hasVisibleTrigger = menuTriggers.some(function (trg) { return isVisiblyRendered(trg); });
            if (!hasVisibleTrigger) {
              var hasHiddenMenuBtn = menuTriggers.length > 0;
              var codeMobileNav = navTagLinks.length >= 2 ? "missing-mobile-nav" : "missing-mobile-menu";
              add(
                codeMobileNav,
                "Links de navegação foram ocultados no mobile (" + vw + "px) sem botão de menu visível no <header>" +
                  (hasHiddenMenuBtn ? " (botão de menu preso em display:none/oculto)." : ".")
              );
            }
          }
        }
      }
    } catch (e) {}
  }

  // Helper para contar colunas reais (> 40px) em grid-template-columns computado
  function countRealGridTracks(gridTemplateColumns) {
    var parts = (gridTemplateColumns || "").trim().split(/\\s+/).filter(Boolean);
    var real = 0;
    for (var gi = 0; gi < parts.length; gi++) {
      var val = parseFloat(parts[gi]);
      if (!Number.isNaN(val) && val > 40) real += 1;
    }
    return real;
  }

  function getVisibleInFlowChildren(container) {
    return Array.from(container.children).filter(function (ch) {
      if (!(ch instanceof HTMLElement) || !isVisiblyRendered(ch)) return false;
      var chTag = ch.tagName.toLowerCase();
      if (chTag === "script" || chTag === "style" || chTag === "noscript" || chTag === "template") return false;
      var chCs = getComputedStyle(ch);
      if (chCs.position === "absolute" || chCs.position === "fixed") return false;
      return true;
    });
  }

  // 12a. Blocker objetivo (desktop): grid ou flex-row do hero (inclusive wrapper interno) com 1 filho deixando coluna vazia
  var flaggedHeroGrid = null;
  if (vw >= 1200 && visibleH1) {
    try {
      var heroSection = visibleH1.closest("section, header");
      var curHero = visibleH1.parentElement;
      var depthHero = 0;
      while (curHero && curHero !== document.body && curHero.tagName.toLowerCase() !== "main" && depthHero < 5) {
        var hCs = getComputedStyle(curHero);
        var hRect = curHero.getBoundingClientRect();
        var hChildren = getVisibleInFlowChildren(curHero);
        if ((hCs.display === "grid" || hCs.display === "inline-grid") && countRealGridTracks(hCs.gridTemplateColumns) >= 2) {
          if (hChildren.length === 1 && hRect.width >= 760) {
            var onlyRect = hChildren[0].getBoundingClientRect();
            if (onlyRect.width < hRect.width * 0.68) {
              flaggedHeroGrid = curHero;
              add(
                "broken-hero-layout",
                "Hero (" + describe(curHero) + ") declara grid com " + countRealGridTracks(hCs.gridTemplateColumns) +
                  " colunas mas possui apenas 1 filho visível (" + describe(hChildren[0]) +
                  ", " + Math.round(onlyRect.width) + "px de " + Math.round(hRect.width) + "px), deixando coluna vazia."
              );
              break;
            }
          }
        } else if (
          (hCs.display === "flex" || hCs.display === "inline-flex") &&
          (hCs.flexDirection === "row" || hCs.flexDirection === "row-reverse") &&
          hCs.justifyContent !== "center" &&
          hChildren.length === 1 &&
          hRect.width >= 900
        ) {
          var flexChildRect = hChildren[0].getBoundingClientRect();
          if (flexChildRect.width < hRect.width * 0.58 && (flexChildRect.left - hRect.left) < 120) {
            flaggedHeroGrid = curHero;
            add(
              "broken-hero-layout",
              "Hero flex-row (" + describe(curHero) + ") possui apenas 1 filho visível (" + describe(hChildren[0]) +
                ", " + Math.round(flexChildRect.width) + "px de " + Math.round(hRect.width) + "px), deixando metade vazia."
            );
            break;
          }
        }
        if (heroSection && curHero === heroSection) break;
        curHero = curHero.parentElement;
        depthHero += 1;
      }
    } catch (e) {}
  }

  // 12b. Blocker objetivo (desktop): largura da página colapsada (< 760px no <main> ou na maioria das seções)
  if (vw >= 1200) {
    try {
      var mainEl = document.querySelector("main");
      var mainCollapsed = false;
      if (mainEl && isVisiblyRendered(mainEl)) {
        var mainRect = mainEl.getBoundingClientRect();
        if (mainRect.height >= 350 && mainRect.width < 760) {
          mainCollapsed = true;
          add(
            "collapsed-page-width",
            "Largura desktop colapsada: <main> renderiza com apenas " + Math.round(mainRect.width) + "px (< 760px em viewport " + vw + "px)."
          );
        }
      }
      if (!mainCollapsed) {
        var visibleSections = Array.from(document.querySelectorAll("main > section, body > section, section")).filter(function (sec) {
          if (!(sec instanceof HTMLElement) || !isVisiblyRendered(sec)) return false;
          if (sec.closest("header, footer, nav")) return false;
          var r = sec.getBoundingClientRect();
          return r.height >= 120 && r.width > 0;
        });
        // Deduplica seções aninhadas mantendo apenas seções de topo
        var topSections = visibleSections.filter(function (sec) {
          return !visibleSections.some(function (other) { return other !== sec && other.contains(sec); });
        });
        if (topSections.length >= 2) {
          var narrowSections = [];
          for (var si = 0; si < topSections.length; si++) {
            var secEl = topSections[si];
            var secRect = secEl.getBoundingClientRect();
            var effectiveWidth = secRect.width;
            if (effectiveWidth >= 760) {
              var inFlowKids = getVisibleInFlowChildren(secEl);
              if (inFlowKids.length > 0) {
                var minL = Infinity;
                var maxR = -Infinity;
                for (var ki = 0; ki < inFlowKids.length; ki++) {
                  var kr = inFlowKids[ki].getBoundingClientRect();
                  if (kr.width < 10 || kr.height < 10) continue;
                  if (kr.left < minL) minL = kr.left;
                  if (kr.right > maxR) maxR = kr.right;
                }
                if (Number.isFinite(minL) && Number.isFinite(maxR) && maxR > minL) {
                  effectiveWidth = Math.min(effectiveWidth, maxR - minL);
                }
              }
            }
            if (effectiveWidth < 760) {
              narrowSections.push(describe(secEl) + " (" + Math.round(effectiveWidth) + "px)");
            }
          }
          if (narrowSections.length > topSections.length / 2) {
            add(
              "collapsed-page-width",
              narrowSections.length + " de " + topSections.length + " seções principais colapsadas em < 760px no desktop (" +
                vw + "px): " + narrowSections.slice(0, 3).join(", ") + "."
            );
          }
        }
      }
    } catch (e) {}
  }

  // 12c. Blocker objetivo (desktop): coluna vazia em grid multi-coluna em qualquer <section> ou container interno
  if (vw >= 1200) {
    try {
      var gridCandidates = Array.from(
        document.querySelectorAll("section, section > div, section > div > div, main > div")
      );
      var emptyGridOffenders = [];
      for (var gc = 0; gc < gridCandidates.length; gc++) {
        var gEl = gridCandidates[gc];
        if (!(gEl instanceof HTMLElement) || !isVisiblyRendered(gEl)) continue;
        if (gEl === flaggedHeroGrid) continue;
        if (gEl.closest("header, footer, nav")) continue;
        var gCs = getComputedStyle(gEl);
        if (gCs.display !== "grid" && gCs.display !== "inline-grid") continue;
        var tracks = countRealGridTracks(gCs.gridTemplateColumns);
        if (tracks < 2) continue;
        var gRect = gEl.getBoundingClientRect();
        if (gRect.width < 700 || gRect.height < 100) continue;
        var gChildren = getVisibleInFlowChildren(gEl);
        if (gChildren.length === 1) {
          var gChildRect = gChildren[0].getBoundingClientRect();
          var emptyFrac = (gRect.width - gChildRect.width) / gRect.width;
          if (emptyFrac >= 0.40) {
            emptyGridOffenders.push(
              describe(gEl) + " (" + tracks + " colunas, 1 filho ocupa " + Math.round(gChildRect.width) +
              "px de " + Math.round(gRect.width) + "px, " + Math.round(emptyFrac * 100) + "% vazio)"
            );
          }
        }
      }
      if (emptyGridOffenders.length > 0) {
        add(
          "empty-grid-column",
          emptyGridOffenders.length + " grid(s) multi-coluna com apenas 1 filho deixando >= 40% vazio: " +
            emptyGridOffenders.slice(0, 3).join("; ") + "."
        );
      }
    } catch (e) {}
  }

  // 13. Blocker objetivo: drawer/menu mobile fechado vazando links visíveis sobre a página (ex.: inset: 0 100% 0 0) ou cobrindo o <h1>
  try {
    var drawerNodes = Array.from(
      document.querySelectorAll('nav, [class*="drawer"], [id*="drawer"], [class*="mobile-nav"], [id*="mobile-nav"], [class*="mobile-menu"], [id*="mobile-menu"]')
    );
    var h1Box = visibleH1 ? visibleH1.getBoundingClientRect() : null;
    var brokenDrawers = [];
    for (var dr = 0; dr < drawerNodes.length; dr++) {
      var dNode = drawerNodes[dr];
      if (!(dNode instanceof HTMLElement) || isIntentionallyHidden(dNode)) continue;
      var drCs = getComputedStyle(dNode);
      if (drCs.position !== "fixed" && drCs.position !== "absolute") continue;
      if (drCs.visibility === "hidden" || parseFloat(drCs.opacity || "1") <= 0.1) continue;
      var drRect = dNode.getBoundingClientRect();
      var drLinks = Array.from(dNode.querySelectorAll("a[href], button"));
      if (drLinks.length < 2) continue;

      // Caso A: caixa colapsada (width <= 4px, ex.: inset: 0 100% 0 0) com overflow visível vazando links dentro da viewport
      if (
        drRect.width <= 4 &&
        (drCs.overflowX === "visible" || drCs.overflow === "visible") &&
        drRect.right >= -4 &&
        drRect.left < vw &&
        dNode.scrollWidth > 20
      ) {
        var visibleSpilled = drLinks.some(function (lnk) {
          if (isIntentionallyHidden(lnk)) return false;
          var lCs = getComputedStyle(lnk);
          if (lCs.visibility === "hidden" || parseFloat(lCs.opacity || "1") <= 0.1) return false;
          var lr = lnk.getBoundingClientRect();
          var renderedW = Math.max(lr.width, lnk.scrollWidth || 0);
          var renderedH = Math.max(lr.height, lnk.scrollHeight || 0);
          return (
            (lnk.textContent || "").trim().length > 0 &&
            renderedW >= 16 &&
            renderedH >= 12 &&
            lr.left + renderedW > 0 &&
            lr.left < vw &&
            lr.bottom > 0 &&
            lr.top < vh
          );
        });
        if (visibleSpilled) {
          var lblA = describe(dNode) + " (width=" + Math.round(drRect.width) + "px com overflow visível vazando links na viewport)";
          if (brokenDrawers.indexOf(lblA) === -1) brokenDrawers.push(lblA);
          continue;
        }
      }

      // Caso B: drawer fechado em position:fixed com links visíveis sobrepondo diretamente o <h1> no carregamento inicial
      if (drCs.position === "fixed" && h1Box && h1Box.width > 0 && h1Box.height > 0) {
        var overlapsH1 = drLinks.some(function (lnk) {
          if (!isVisiblyRendered(lnk)) return false;
          var lr = lnk.getBoundingClientRect();
          var ox = Math.max(0, Math.min(lr.right, h1Box.right) - Math.max(lr.left, h1Box.left));
          var oy = Math.max(0, Math.min(lr.bottom, h1Box.bottom) - Math.max(lr.top, h1Box.top));
          return ox * oy >= 120;
        });
        if (overlapsH1) {
          var lblB = describe(dNode) + " (drawer/menu fixo visível sobrepondo o <h1> no carregamento inicial)";
          if (brokenDrawers.indexOf(lblB) === -1) brokenDrawers.push(lblB);
        }
      }
    }
    if (brokenDrawers.length > 0) {
      add(
        "broken-mobile-drawer",
        "Drawer/menu mobile vazando ou sobrepondo a página sem estar aberto: " + brokenDrawers.slice(0, 2).join(", ") + "."
      );
    }
  } catch (e) {}

  // 14. Blocker objetivo: CTA primário coberto/ocluído por <img> ou elemento irmão (elementsFromPoint)
  try {
    var primaryCtas = [];
    var heroScope = visibleH1 ? visibleH1.closest("section, main > div") : null;
    var waCtas = Array.from(document.querySelectorAll('a[href*="wa.me"], a[href*="whatsapp.com"]'));
    var heroActionCtas = heroScope
      ? Array.from(heroScope.querySelectorAll('a[href], button:not([disabled]), [role="button"]'))
      : [];
    var mergedCtas = heroActionCtas.concat(waCtas);
    for (var pc = 0; pc < mergedCtas.length && primaryCtas.length < 8; pc++) {
      var ctaEl = mergedCtas[pc];
      if (!(ctaEl instanceof HTMLElement) || !isVisiblyRendered(ctaEl)) continue;
      if (primaryCtas.indexOf(ctaEl) !== -1) continue;
      if (ctaEl.closest("nav") && !(ctaEl.getAttribute("href") || "").match(/wa\\.me|whatsapp/i)) continue;
      var ctaB = ctaEl.getBoundingClientRect();
      if (ctaB.width < 44 || ctaB.height < 24) continue;
      primaryCtas.push(ctaEl);
    }
    var occludedCtas = [];
    var didScrollForCta = false;
    for (var oc = 0; oc < primaryCtas.length; oc++) {
      var targetCta = primaryCtas[oc];
      var rCta = targetCta.getBoundingClientRect();
      if (rCta.top < 4 || rCta.bottom > vh - 4 || rCta.left < 0 || rCta.right > vw) {
        try {
          targetCta.scrollIntoView({ block: "center", inline: "nearest", behavior: "instant" });
          didScrollForCta = true;
          rCta = targetCta.getBoundingClientRect();
        } catch (e) {}
      }
      if (rCta.bottom <= 0 || rCta.top >= vh || rCta.right <= 0 || rCta.left >= vw) continue;
      var samplePoints = [
        [Math.max(1, Math.min(vw - 2, rCta.left + rCta.width * 0.5)), Math.max(1, Math.min(vh - 2, rCta.top + rCta.height * 0.5))],
        [Math.max(1, Math.min(vw - 2, rCta.left + rCta.width * 0.78)), Math.max(1, Math.min(vh - 2, rCta.top + rCta.height * 0.5))]
      ];
      var blockerLabel = null;
      for (var sp = 0; sp < samplePoints.length && !blockerLabel; sp++) {
        var stack = document.elementsFromPoint(samplePoints[sp][0], samplePoints[sp][1]);
        for (var si2 = 0; si2 < stack.length; si2++) {
          var hit = stack[si2];
          if (hit === targetCta || targetCta.contains(hit)) break;
          if (hit.contains(targetCta)) continue;
          if (!(hit instanceof HTMLElement)) continue;
          var hitCs = getComputedStyle(hit);
          if (hitCs.visibility === "hidden" || parseFloat(hitCs.opacity || "1") <= 0.15) continue;
          var hitTag = hit.tagName.toLowerCase();
          var hasOpaquePaint =
            hitTag === "img" ||
            hitTag === "picture" ||
            hitTag === "figure" ||
            hitTag === "svg" ||
            hitTag === "video" ||
            hitTag === "iframe" ||
            (hitCs.backgroundImage && hitCs.backgroundImage !== "none") ||
            (hitCs.backgroundColor && hitCs.backgroundColor !== "rgba(0, 0, 0, 0)" && hitCs.backgroundColor !== "transparent");
          if (hasOpaquePaint || (hit.textContent || "").trim().length > 0) {
            blockerLabel = describe(targetCta) + " coberto por " + describe(hit);
            break;
          }
        }
      }
      if (blockerLabel && occludedCtas.indexOf(blockerLabel) === -1) {
        occludedCtas.push(blockerLabel);
      }
    }
    if (didScrollForCta) {
      try { window.scrollTo(0, 0); } catch (e) {}
    }
    if (occludedCtas.length > 0) {
      add(
        "cta-occluded",
        occludedCtas.length + " CTA(s) primário(s) ocluído(s)/coberto(s) por outro elemento: " +
          occludedCtas.slice(0, 3).join("; ") + "."
      );
    }
  } catch (e) {}

  // 15. Blocker objetivo: colisão/sobreposição (> 8px em X e Y) entre logo/marca e CTA/menu dentro de <header>
  try {
    var hdr = document.querySelector("header");
    if (hdr && isVisiblyRendered(hdr)) {
      var brandCandidates = Array.from(
        hdr.querySelectorAll('[class*="logo"], [class*="brand"], [class*="wordmark"], h1, a:first-of-type')
      ).filter(function (el) {
        if (!(el instanceof HTMLElement) || !isVisiblyRendered(el)) return false;
        var h = (el.getAttribute("href") || "").toLowerCase();
        if (h.indexOf("wa.me") !== -1 || h.indexOf("whatsapp") !== -1) return false;
        var br = el.getBoundingClientRect();
        return br.width >= 24 && br.height >= 14;
      });
      // Prefere o primeiro candidato de marca mais específico (que não contém outro candidato de marca)
      var brandEl = brandCandidates.find(function (cand) {
        return !brandCandidates.some(function (other) { return other !== cand && cand.contains(other); });
      }) || brandCandidates[0] || null;

      function paintedBox(el) {
        var b = el.getBoundingClientRect();
        var left = b.left, right = b.right, top = b.top, bottom = b.bottom;
        var cs = getComputedStyle(el);
        if (cs.overflowX !== "hidden" && cs.overflowX !== "clip") {
          if (el.scrollWidth > el.clientWidth + 2) {
            right = Math.max(right, left + el.scrollWidth);
          }
          try {
            var rng = document.createRange();
            rng.selectNodeContents(el);
            var tr = rng.getBoundingClientRect();
            if (tr.width > 0 && tr.height > 0) {
              right = Math.max(right, tr.right);
              left = Math.min(left, tr.left);
            }
          } catch (e) {}
        }
        return { left: left, right: right, top: top, bottom: bottom };
      }

      var headerCtrls = Array.from(hdr.querySelectorAll('a[href], button, [role="button"]')).filter(function (el) {
        if (!(el instanceof HTMLElement) || !isVisiblyRendered(el)) return false;
        var r = el.getBoundingClientRect();
        return r.width >= 20 && r.height >= 16;
      });

      var headerCollisions = [];
      if (brandEl) {
        var bBox = paintedBox(brandEl);
        for (var hc = 0; hc < headerCtrls.length; hc++) {
          var ctrl = headerCtrls[hc];
          if (ctrl === brandEl || brandEl.contains(ctrl) || ctrl.contains(brandEl)) continue;
          var cBox = paintedBox(ctrl);
          var oxH = Math.min(bBox.right, cBox.right) - Math.max(bBox.left, cBox.left);
          var oyH = Math.min(bBox.bottom, cBox.bottom) - Math.max(bBox.top, cBox.top);
          if (oxH > 8 && oyH > 8) {
            headerCollisions.push(
              describe(brandEl) + " x " + describe(ctrl) + " (sobreposição " + Math.round(oxH) + "x" + Math.round(oyH) + "px)"
            );
          }
        }
      }
      // Também verifica colisão entre controles irmãos dentro do <header> (ex.: botão WhatsApp x botão menu)
      for (var c1 = 0; c1 < headerCtrls.length; c1++) {
        for (var c2 = c1 + 1; c2 < headerCtrls.length; c2++) {
          var e1 = headerCtrls[c1], e2 = headerCtrls[c2];
          if (e1.contains(e2) || e2.contains(e1)) continue;
          var r1 = paintedBox(e1), r2 = paintedBox(e2);
          var oxC = Math.min(r1.right, r2.right) - Math.max(r1.left, r2.left);
          var oyC = Math.min(r1.bottom, r2.bottom) - Math.max(r1.top, r2.top);
          if (oxC > 8 && oyC > 8) {
            var lblC = describe(e1) + " x " + describe(e2) + " (" + Math.round(oxC) + "x" + Math.round(oyC) + "px)";
            if (headerCollisions.indexOf(lblC) === -1) headerCollisions.push(lblC);
          }
        }
      }
      // Também verifica clipping horizontal de filhos visíveis do <header> (mesmo sob html/body overflow-x: clip)
      var headerVisibleItems = [];
      if (brandEl) headerVisibleItems.push(brandEl);
      for (var hci = 0; hci < headerCtrls.length; hci++) {
        if (headerVisibleItems.indexOf(headerCtrls[hci]) === -1) headerVisibleItems.push(headerCtrls[hci]);
      }
      for (var hvi = 0; hvi < headerVisibleItems.length; hvi++) {
        var hvEl = headerVisibleItems[hvi];
        var hvRect = hvEl.getBoundingClientRect();
        if (hvRect.width < 12 || hvRect.height < 12) continue;
        if (hvRect.right > vw + 2 || hvRect.left < -2) {
          var clipDetail =
            describe(hvEl) +
            " cortado fora da viewport (" +
            (hvRect.right > vw + 2
              ? "right=" + Math.round(hvRect.right) + "px > " + vw + "px"
              : "left=" + Math.round(hvRect.left) + "px < 0px") +
            ")";
          if (headerCollisions.indexOf(clipDetail) === -1) headerCollisions.push(clipDetail);
        }
      }
      // Também verifica se <header> fixed/sticky no topo está cobrindo o <h1> principal (scrollY=0)
      var hdrCs = getComputedStyle(hdr);
      var hdrRect = hdr.getBoundingClientRect();
      if ((hdrCs.position === "fixed" || hdrCs.position === "sticky") && hdrRect.top <= 4 && hdrRect.height >= 24) {
        var primaryH1 = document.querySelector("h1");
        if (primaryH1 && !hdr.contains(primaryH1) && isVisiblyRendered(primaryH1)) {
          var h1Rect = primaryH1.getBoundingClientRect();
          var oxHdrH1 = Math.min(hdrRect.right, h1Rect.right) - Math.max(hdrRect.left, h1Rect.left);
          var oyHdrH1 = Math.min(hdrRect.bottom, h1Rect.bottom) - Math.max(hdrRect.top, h1Rect.top);
          if (h1Rect.top < vh && oxHdrH1 > 20 && oyHdrH1 > 12) {
            var occHdrMsg =
              describe(hdr) +
              " fixo/sticky sobrepondo o <h1> principal (" +
              Math.round(oyHdrH1) +
              "px cobertos no topo; adicione padding-top ao hero/main)";
            if (headerCollisions.indexOf(occHdrMsg) === -1) headerCollisions.push(occHdrMsg);
          }
        }
      }
      if (headerCollisions.length > 0) {
        add(
          "header-collision",
          "Colisão ou corte horizontal no <header>: " + headerCollisions.slice(0, 3).join("; ") + "."
        );
      }
    }
  } catch (e) {}

  // 16. Blocker objetivo: contraste computado real no DOM (dom-low-contrast) sobre fundos sólidos computáveis
  try {
    function parseCssColor(raw) {
      if (!raw || raw === "transparent") return { r: 0, g: 0, b: 0, a: 0 };
      var m = raw.match(/rgba?\\(\\s*([\\d.]+)[,\\s]+([\\d.]+)[,\\s]+([\\d.]+)(?:\\s*[,/]\\s*([\\d.]+))?\\s*\\)/i);
      if (m) {
        return {
          r: Math.max(0, Math.min(255, parseFloat(m[1]))),
          g: Math.max(0, Math.min(255, parseFloat(m[2]))),
          b: Math.max(0, Math.min(255, parseFloat(m[3]))),
          a: m[4] !== undefined ? Math.max(0, Math.min(1, parseFloat(m[4]))) : 1
        };
      }
      var ms = raw.match(/color\\(srgb\\s+([\\d.]+)\\s+([\\d.]+)\\s+([\\d.]+)(?:\\s*\\/\\s*([\\d.]+))?\\s*\\)/i);
      if (ms) {
        return {
          r: Math.max(0, Math.min(255, parseFloat(ms[1]) * 255)),
          g: Math.max(0, Math.min(255, parseFloat(ms[2]) * 255)),
          b: Math.max(0, Math.min(255, parseFloat(ms[3]) * 255)),
          a: ms[4] !== undefined ? Math.max(0, Math.min(1, parseFloat(ms[4]))) : 1
        };
      }
      return null;
    }
    function compositeOver(fg, bg) {
      var a = fg.a + bg.a * (1 - fg.a);
      if (a <= 0) return { r: 255, g: 255, b: 255, a: 0 };
      return {
        r: (fg.r * fg.a + bg.r * bg.a * (1 - fg.a)) / a,
        g: (fg.g * fg.a + bg.g * bg.a * (1 - fg.a)) / a,
        b: (fg.b * fg.a + bg.b * bg.a * (1 - fg.a)) / a,
        a: a
      };
    }
    function relLuminance(c) {
      var vals = [c.r / 255, c.g / 255, c.b / 255].map(function (v) {
        return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
      });
      return 0.2126 * vals[0] + 0.7152 * vals[1] + 0.0722 * vals[2];
    }
    function contrastRatio(c1, c2) {
      var l1 = relLuminance(c1);
      var l2 = relLuminance(c2);
      var hi = Math.max(l1, l2);
      var lo = Math.min(l1, l2);
      return (hi + 0.05) / (lo + 0.05);
    }
    function resolveSolidBackground(el) {
      var layers = [];
      var cur = el;
      var reachedOpaque = false;
      while (cur && cur.nodeType === 1) {
        var cs = getComputedStyle(cur);
        var bgCol = parseCssColor(cs.backgroundColor);
        var hasBgImg = cs.backgroundImage && cs.backgroundImage !== "none";
        if (hasBgImg && (!bgCol || bgCol.a < 0.95)) {
          return null;
        }
        if (bgCol && bgCol.a > 0) {
          layers.push(bgCol);
          if (bgCol.a >= 0.95) {
            reachedOpaque = true;
            break;
          }
        }
        cur = cur.parentElement;
      }
      var acc = { r: 255, g: 255, b: 255, a: 1 };
      for (var li = layers.length - 1; li >= 0; li--) {
        acc = compositeOver(layers[li], acc);
      }
      if (!reachedOpaque) {
        var rect = el.getBoundingClientRect();
        if (rect.top >= 0 && rect.bottom <= vh && rect.left >= 0 && rect.right <= vw) {
          var hitStack = document.elementsFromPoint(rect.left + rect.width * 0.5, rect.top + rect.height * 0.5);
          for (var hi2 = 0; hi2 < hitStack.length; hi2++) {
            var hEl = hitStack[hi2];
            if (hEl === el || el.contains(hEl)) continue;
            var hTag = hEl.tagName ? hEl.tagName.toLowerCase() : "";
            if (hTag === "img" || hTag === "video" || hTag === "picture" || hTag === "canvas") {
              return null;
            }
            var hCs = getComputedStyle(hEl);
            if (hCs.backgroundImage && hCs.backgroundImage !== "none") return null;
            var hBg = parseCssColor(hCs.backgroundColor);
            if (hBg && hBg.a >= 0.95) break;
          }
        }
      }
      return acc;
    }
    function hasDirectText(el) {
      for (var cn = 0; cn < el.childNodes.length; cn++) {
        var ch = el.childNodes[cn];
        if (ch.nodeType === 3 && (ch.nodeValue || "").trim().length > 0) return true;
      }
      return false;
    }
    var contrastNodes = Array.from(
      document.querySelectorAll('h1, h2, h3, h4, p, a, button, [role="button"], span, small, strong, li, label, blockquote, figcaption, [class*="star"], [class*="estrel"], [class*="rating"], [class*="avaliac"]')
    );
    var lowContrastIssues = [];
    var checkedContrast = 0;
    for (var cn2 = 0; cn2 < contrastNodes.length && checkedContrast < 250; cn2++) {
      var cel2 = contrastNodes[cn2];
      if (!(cel2 instanceof HTMLElement) || !isVisiblyRendered(cel2)) continue;
      if (!hasDirectText(cel2)) continue;
      var cCls2 = typeof cel2.className === "string" ? cel2.className : "";
      if (/(?:sr-only|visually-hidden)/i.test(cCls2)) continue;
      var txtVal = (cel2.textContent || "").trim();
      if (!txtVal) continue;
      var r2c = cel2.getBoundingClientRect();
      if (r2c.width < 8 || r2c.height < 8) continue;
      var cs2 = getComputedStyle(cel2);
      var fontSizePx = parseFloat(cs2.fontSize || "16");
      if (Number.isNaN(fontSizePx) || fontSizePx < 6) continue;
      var fgParsed = parseCssColor(cs2.color);
      if (!fgParsed) continue;
      var effBg = resolveSolidBackground(cel2);
      if (!effBg) continue;
      checkedContrast += 1;
      // Compõe opacidade efetiva da cadeia ancestral sobre a cor do texto
      var effOpacity = 1;
      var opCur = cel2;
      while (opCur && opCur.nodeType === 1) {
        var opv = parseFloat(getComputedStyle(opCur).opacity || "1");
        if (!Number.isNaN(opv)) effOpacity *= opv;
        opCur = opCur.parentElement;
      }
      var fgEff = compositeOver({ r: fgParsed.r, g: fgParsed.g, b: fgParsed.b, a: fgParsed.a * effOpacity }, effBg);
      var ratio = contrastRatio(fgEff, effBg);
      var weightNum = parseInt(cs2.fontWeight || "400", 10) || 400;
      var isStarOrRating = /[★☆]/.test(txtVal) || /(?:star|estrel|rating|avaliac)/i.test(cCls2 + " " + (cel2.id || ""));
      var isLarge = fontSizePx >= 24 || (fontSizePx >= 18.66 && weightNum >= 700);
      var minRequired = (isStarOrRating || isLarge) ? 2.5 : 4.0;
      if (ratio < minRequired) {
        lowContrastIssues.push({
          ratio: ratio,
          label: describe(cel2) + " (" + ratio.toFixed(2) + ":1 < " + minRequired.toFixed(1) + ":1)"
        });
      }
    }
    if (lowContrastIssues.length > 0) {
      lowContrastIssues.sort(function (a, b) { return a.ratio - b.ratio; });
      add(
        "dom-low-contrast",
        lowContrastIssues.length + " elemento(s) com contraste baixo no DOM: " +
          lowContrastIssues.slice(0, 4).map(function (x) { return x.label; }).join(", ") + "."
      );
    }
  } catch (e) {}

  // 17. Blocker objetivo: distorção extrema de aspect-ratio em imagens visíveis (esticadas > 1.8x ou crop > 2.8x)
  try {
    var distortedImgs = [];
    for (var di = 0; di < allImgs.length; di++) {
      var dImg = allImgs[di];
      if (!isVisiblyRendered(dImg)) continue;
      if (dImg.naturalWidth < 80 || dImg.naturalHeight < 80) continue;
      var dSrc = (dImg.currentSrc || dImg.getAttribute("src") || "").toLowerCase();
      if (/\\.svg(?:\\?|$)|^data:image\\/svg/.test(dSrc)) continue;
      var dAltCls = ((dImg.getAttribute("alt") || "") + " " + (typeof dImg.className === "string" ? dImg.className : "")).toLowerCase();
      if (dImg.closest("header") && /(?:logo|brand|marca)/.test(dAltCls)) continue;
      var iRect = dImg.getBoundingClientRect();
      if (iRect.width < 60 || iRect.height < 40) continue;
      var natRatio = dImg.naturalWidth / dImg.naturalHeight;
      var renRatio = iRect.width / iRect.height;
      var ratioFactor = Math.max(natRatio / renRatio, renRatio / natRatio);
      var iCs = getComputedStyle(dImg);
      var fit = (iCs.objectFit || "fill").toLowerCase();
      if (fit !== "cover" && fit !== "contain" && fit !== "scale-down") {
        if (ratioFactor > 1.8) {
          distortedImgs.push(
            describe(dImg) + " (esticada " + ratioFactor.toFixed(2) + "x sem object-fit: cover/contain)"
          );
        }
      } else if (fit === "cover" && ratioFactor > 2.8) {
        distortedImgs.push(
          describe(dImg) + " (crop extremo " + ratioFactor.toFixed(2) + "x em box " +
            Math.round(iRect.width) + "x" + Math.round(iRect.height) + ")"
        );
      }
    }
    if (distortedImgs.length > 0) {
      add(
        "image-aspect-distortion",
        distortedImgs.length + " imagem(ns) com distorção extrema de proporção: " +
          distortedImgs.slice(0, 3).join("; ") + "."
      );
    }
  } catch (e) {}

  var keyframes = 0;
  var sheets = Array.from(document.styleSheets);
  for (var s = 0; s < sheets.length; s++) {
    try {
      var rules = Array.from(sheets[s].cssRules);
      for (var r = 0; r < rules.length; r++) {
        if (rules[r] instanceof CSSKeyframesRule) keyframes += 1;
      }
    } catch (e) {}
  }

  var waLinks = [];
  var anchors = document.querySelectorAll("a");
  for (var a = 0; a < anchors.length; a++) {
    var href = anchors[a].getAttribute("href") || "";
    if (href.indexOf("wa.me") !== -1 || href.indexOf("whatsapp.com") !== -1) waLinks.push(href);
  }

  return {
    violations: violations,
    totalImages: allImgs.length,
    brokenImages: brokenImages,
    whatsappLinks: waLinks,
    hasHorizontalOverflow: hasHorizontalOverflow,
    title: document.title || "",
    hasH1: h1Nodes.length > 0,
    keyframes: keyframes
  };
})()`;
}

/**
 * Script assíncrono executado APÓS o screenshot inicial no viewport mobile (390×844):
 * clica no botão hambúrguer/menu mobile visível e valida que um drawer/menu legível abre
 * com `width >= 180px`, `height >= 100px`, fundo legível (não totalmente transparente sobre o hero)
 * e pelo menos 2 links clicáveis com `width > 20px && height > 16px`.
 */
export function buildMobileMenuInteractionScript(vw: number, vh: number): string {
  return `(async () => {
  var vw = ${vw}, vh = ${vh};
  function sleep(ms) { return new Promise(function (resolve) { setTimeout(resolve, ms); }); }
  function describe(el) {
    var tag = el.tagName ? el.tagName.toLowerCase() : "el";
    var id = el.id ? "#" + el.id : "";
    var cls = typeof el.className === "string" && el.className.trim()
      ? "." + el.className.trim().split(/\\s+/).slice(0, 2).join(".")
      : "";
    return tag + id + cls;
  }
  function isIntentionallyHidden(el) {
    if (!el || !(el instanceof Element)) return true;
    if (el.closest('[hidden], [aria-hidden="true"], template, noscript, dialog:not([open]), details:not([open])')) {
      return true;
    }
    var cur = el;
    while (cur && cur.nodeType === 1) {
      if (getComputedStyle(cur).display === "none") return true;
      cur = cur.parentElement;
    }
    return false;
  }
  function isVisiblyRendered(el) {
    if (!(el instanceof HTMLElement)) return false;
    if (isIntentionallyHidden(el)) return false;
    var cs = getComputedStyle(el);
    if (cs.visibility === "hidden") return false;
    var opVal = parseFloat(cs.opacity || "1");
    if (!Number.isNaN(opVal) && opVal < 0.1) return false;
    var r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  }
  function isMobileMenuTriggerEl(el) {
    if (!(el instanceof HTMLElement) || !isVisiblyRendered(el)) return false;
    var tag = el.tagName.toLowerCase();
    var href = (el.getAttribute("href") || "").toLowerCase();
    var txt = (el.textContent || "").replace(/\\s+/g, " ").trim().toLowerCase();
    var attrs = (
      (el.id || "") + " " +
      (typeof el.className === "string" ? el.className : "") + " " +
      (el.getAttribute("aria-label") || "") + " " +
      (el.getAttribute("title") || "")
    ).toLowerCase();
    if (
      href.indexOf("wa.me") !== -1 ||
      href.indexOf("whatsapp") !== -1 ||
      href.indexOf("tel:") === 0 ||
      /(?:whatsapp|or[çc]amento|agendar|solicitar|chamar|ligar|falar\\s+conosco|fale\\s+conosco)/.test(txt + " " + attrs)
    ) {
      return false;
    }
    if (
      el.hasAttribute("aria-controls") ||
      el.hasAttribute("aria-expanded") ||
      href === "#menu" ||
      tag === "summary" ||
      (tag === "label" && el.hasAttribute("for")) ||
      /(?:menu|hambur|burger|drawer|nav-toggle|mobile-nav|mobile-menu|toggle-nav|bars)/.test(attrs) ||
      /[☰≡]/.test(el.textContent || "") ||
      txt === "menu"
    ) {
      return true;
    }
    if (tag === "button" || el.getAttribute("role") === "button") {
      if (txt.length <= 12 && (el.querySelector("svg") || el.querySelectorAll("span").length >= 2)) {
        return true;
      }
    }
    return false;
  }
  function parseAlpha(raw) {
    if (!raw || raw === "transparent") return 0;
    var m = raw.match(/rgba?\\(\\s*[\\d.]+[,\\s]+[\\d.]+[,\\s]+[\\d.]+(?:\\s*[,/]\\s*([\\d.]+))?\\s*\\)/i);
    if (m) return m[1] !== undefined ? parseFloat(m[1]) : 1;
    var ms = raw.match(/color\\(srgb\\s+[\\d.]+\\s+[\\d.]+\\s+[\\d.]+(?:\\s*\\/\\s*([\\d.]+))?\\s*\\)/i);
    if (ms) return ms[1] !== undefined ? parseFloat(ms[1]) : 1;
    return 0;
  }
  function hasReadableBackground(el) {
    var cs = getComputedStyle(el);
    if (parseAlpha(cs.backgroundColor) >= 0.45) return true;
    if (cs.backgroundImage && cs.backgroundImage !== "none") return true;
    if (cs.backdropFilter && cs.backdropFilter !== "none") return true;
    // Também aceita painel filho interno de tamanho válido com fundo sólido
    var kids = Array.from(el.children);
    for (var i = 0; i < kids.length; i++) {
      var k = kids[i];
      if (!(k instanceof HTMLElement) || !isVisiblyRendered(k)) continue;
      var kr = k.getBoundingClientRect();
      if (kr.width >= 180 && kr.height >= 100) {
        var kCs = getComputedStyle(k);
        if (parseAlpha(kCs.backgroundColor) >= 0.45 || (kCs.backgroundImage && kCs.backgroundImage !== "none") || (kCs.backdropFilter && kCs.backdropFilter !== "none")) {
          return true;
        }
      }
    }
    return false;
  }

  try { window.scrollTo(0, 0); } catch (e) {}
  var header = document.querySelector("header");
  var scope = header && isVisiblyRendered(header) ? header : document.body;
  var candidates = Array.from(
    scope.querySelectorAll('button, [role="button"], summary, label[for], [aria-controls], [aria-expanded], a[href="#menu"]')
  ).filter(function (el) {
    if (!isMobileMenuTriggerEl(el)) return false;
    var r = el.getBoundingClientRect();
    return r.top >= -4 && r.top <= 160;
  });

  if (candidates.length === 0) {
    return { menuInteractionTested: false, violations: [] };
  }

  var trigger = candidates[0];
  var triggerRect = trigger.getBoundingClientRect();
  var preClickViolations = [];
  if (triggerRect.right > vw + 2 || triggerRect.left < -2) {
    preClickViolations.push({
      code: "broken-mobile-drawer",
      message:
        "Botão de menu mobile (" +
        describe(trigger) +
        ") está cortado fora da viewport (" +
        (triggerRect.right > vw + 2
          ? "right=" + Math.round(triggerRect.right) + "px > " + vw + "px"
          : "left=" + Math.round(triggerRect.left) + "px < 0px") +
        ")."
    });
  }
  var beforeVisibleLinks = new Set();
  var allAnchorsBefore = Array.from(document.querySelectorAll("a[href]"));
  for (var ab = 0; ab < allAnchorsBefore.length; ab++) {
    var lnkB = allAnchorsBefore[ab];
    if (isVisiblyRendered(lnkB)) {
      var rb = lnkB.getBoundingClientRect();
      if (rb.width > 20 && rb.height > 16 && rb.right > 0 && rb.left < vw && rb.bottom > 0 && rb.top < vh) {
        beforeVisibleLinks.add(lnkB);
      }
    }
  }

  try {
    trigger.click();
  } catch (e) {
    return {
      menuInteractionTested: true,
      violations: [{ code: "broken-mobile-drawer", message: "Erro ao clicar no botão de menu mobile (" + describe(trigger) + "): " + String(e) }]
    };
  }
  await sleep(280);

  var drawerSelectors = 'nav, [role="dialog"], [role="menu"], [class*="drawer"], [id*="drawer"], [class*="mobile-nav"], [id*="mobile-nav"], [class*="mobile-menu"], [id*="mobile-menu"], [class*="nav-menu"], [class*="menu-panel"], [class*="nav-links"], header ul, aside';
  var controlledId = trigger.getAttribute("aria-controls") || "";
  var panelCandidates = [];
  if (controlledId) {
    var ctrlTarget = document.getElementById(controlledId);
    if (ctrlTarget) panelCandidates.push(ctrlTarget);
  }
  var matchedDrawers = Array.from(document.querySelectorAll(drawerSelectors));
  for (var md = 0; md < matchedDrawers.length; md++) {
    if (panelCandidates.indexOf(matchedDrawers[md]) === -1) panelCandidates.push(matchedDrawers[md]);
  }

  var newlyVisibleLinks = Array.from(document.querySelectorAll("a[href]")).filter(function (lnk) {
    if (beforeVisibleLinks.has(lnk) || !isVisiblyRendered(lnk)) return false;
    var r = lnk.getBoundingClientRect();
    return r.right > 0 && r.left < vw && r.bottom > 0 && r.top < vh;
  });
  for (var nl = 0; nl < newlyVisibleLinks.length; nl++) {
    var anc = newlyVisibleLinks[nl].closest("nav, ul, div, aside, section, header");
    if (anc && anc !== document.body && panelCandidates.indexOf(anc) === -1) {
      panelCandidates.push(anc);
    }
  }

  var bestPanel = null;
  var bestScore = -1;
  var bestIssues = [];

  for (var pc = 0; pc < panelCandidates.length; pc++) {
    var panel = panelCandidates[pc];
    if (!(panel instanceof HTMLElement) || !isVisiblyRendered(panel)) continue;
    var pRect = panel.getBoundingClientRect();
    if (pRect.right <= 0 || pRect.left >= vw || pRect.bottom <= 0 || pRect.top >= vh) continue;

    var panelLinks = Array.from(panel.querySelectorAll('a[href], button:not([disabled])')).filter(function (el) {
      if (el === trigger || el.contains(trigger)) return false;
      if (!isVisiblyRendered(el)) return false;
      var csL = getComputedStyle(el);
      if (csL.pointerEvents === "none") return false;
      return true;
    });
    var clickableLinks = panelLinks.filter(function (el) {
      var lr = el.getBoundingClientRect();
      return lr.width > 20 && lr.height > 16 && lr.right > 0 && lr.left < vw && lr.bottom > 0 && lr.top < vh;
    });
    var hasAnyNewLink = panelLinks.some(function (el) { return !beforeVisibleLinks.has(el); });
    var isControlledOrExpanded =
      (controlledId && panel.id === controlledId) ||
      panel.classList.contains("open") ||
      panel.classList.contains("active") ||
      panel.classList.contains("is-open") ||
      panel.getAttribute("data-open") === "true" ||
      panel.getAttribute("aria-hidden") === "false";

    if (!hasAnyNewLink && !isControlledOrExpanded) continue;

    var sizeOk = pRect.width >= 180 && pRect.height >= 100;
    var bgOk = hasReadableBackground(panel);
    var linksOk = clickableLinks.length >= 2;
    var score = (sizeOk ? 4 : 0) + (bgOk ? 2 : 0) + (linksOk ? 4 : 0) + Math.min(3, clickableLinks.length);

    if (score > bestScore) {
      bestScore = score;
      bestPanel = panel;
      bestIssues = [];
      if (!sizeOk) bestIssues.push("dimensões insuficientes (" + Math.round(pRect.width) + "x" + Math.round(pRect.height) + "px, mínimo 180x100px)");
      if (!bgOk) bestIssues.push("fundo totalmente transparente sobre o hero");
      if (!linksOk) bestIssues.push("apenas " + clickableLinks.length + " link(s) clicável(is) com >20x16px (mínimo 2)");
    }
  }

  if (!bestPanel) {
    return {
      menuInteractionTested: true,
      violations: preClickViolations.concat([
        {
          code: "broken-mobile-drawer",
          message: "Botão de menu mobile (" + describe(trigger) + ") foi clicado em " + vw + "x" + vh + ", mas nenhum drawer/menu válido abriu (0 links revelados)."
        }
      ])
    };
  }

  if (bestIssues.length > 0) {
    return {
      menuInteractionTested: true,
      violations: preClickViolations.concat([
        {
          code: "broken-mobile-drawer",
          message: "Drawer mobile (" + describe(bestPanel) + ") abriu quebrado ao clicar em " + describe(trigger) + ": " + bestIssues.join("; ") + "."
        }
      ])
    };
  }

  return { menuInteractionTested: true, violations: preClickViolations };
})()`;
}

function shouldCaptureScreenshot(
  viewport: QaViewport,
  screenshotFor?: QaViewport | "all" | QaViewport[]
): boolean {
  if (!screenshotFor) return false;
  if (screenshotFor === "all") return true;
  if (Array.isArray(screenshotFor)) return screenshotFor.includes(viewport);
  return screenshotFor === viewport;
}

/**
 * Sonda real de movimento durante a rolagem (executada no desktop 1440×900 após o screenshot da 1ª dobra).
 * Rola 0% → 25% → 50% → 75% → 92%, mede mudanças em propriedades visuais animáveis e agrupa por faixa vertical.
 * Restaura o scroll para `y = 0` no final.
 */
export function buildScrollMotionProbeScript(vw: number, vh: number): string {
  return `(async function() {
  var docEl = document.documentElement;
  var body = document.body;
  var scrollHeight = Math.max(docEl ? docEl.scrollHeight : 0, body ? body.scrollHeight : 0);
  var maxScroll = Math.max(0, scrollHeight - ${vh});
  if (maxScroll < ${Math.round(vh * 0.45)}) {
    return {
      scrollHeight: scrollHeight,
      viewportHeight: ${vh},
      sampledNodes: 0,
      changedNodes: 0,
      transformChanges: 0,
      clipChanges: 0,
      opacityChanges: 0,
      filterChanges: 0,
      letterSpacingChanges: 0,
      widthChanges: 0,
      classChanges: 0,
      distinctBandsChanged: 0,
      passed: true
    };
  }

  var selector = "section, section > *, article, figure, img, h1, h2, header, nav, [id*='prog'], [id*='scroll'], [id*='bar'], [data-scroll], [data-reveal], [data-parallax], [class*='prog'], [class*='parallax'], [class*='reveal'], [class*='progress'], [class*='scroll'], [class*='shot'], [class*='hero-'], [class*='sec-photo'], [class*='sec-head'] > *, [style*='--'], [style*='transform']";
  var rawNodes = Array.prototype.slice.call(document.querySelectorAll(selector));
  var seen = [];
  var nodes = [];
  for (var i = 0; i < rawNodes.length && nodes.length < 140; i++) {
    var el = rawNodes[i];
    if (!el || seen.indexOf(el) !== -1) continue;
    var r = el.getBoundingClientRect();
    if (r.width < 20 && r.height < 2) continue;
    if (r.width === 0 && r.height === 0) continue;
    seen.push(el);
    nodes.push({
      el: el,
      band: Math.max(0, Math.floor((r.top + (window.scrollY || 0)) / Math.max(300, Math.round(${vh} * 0.7))))
    });
  }

  function snapshot() {
    var out = [];
    for (var j = 0; j < nodes.length; j++) {
      var cs = window.getComputedStyle(nodes[j].el);
      out.push({
        t: cs.transform || "",
        c: cs.clipPath || "",
        o: cs.opacity || "",
        f: cs.filter || "",
        l: cs.letterSpacing || "",
        w: cs.width || "",
        bp: cs.backgroundPosition || "",
        cl: String(nodes[j].el.className || "")
      });
    }
    return out;
  }

  function waitSettle() {
    return new Promise(function(resolve) {
      setTimeout(function() {
        requestAnimationFrame(function() {
          requestAnimationFrame(resolve);
        });
      }, 140);
    });
  }

  window.scrollTo({ top: 0, behavior: "instant" });
  await waitSettle();
  var base = snapshot();

  var stops = [0.25, 0.5, 0.75, 0.92];
  var nodeChanged = {};
  var transformChanges = 0;
  var clipChanges = 0;
  var opacityChanges = 0;
  var filterChanges = 0;
  var letterSpacingChanges = 0;
  var widthChanges = 0;
  var classChanges = 0;
  var bandMap = {};

  for (var s = 0; s < stops.length; s++) {
    var y = Math.round(maxScroll * stops[s]);
    window.scrollTo({ top: y, behavior: "instant" });
    await waitSettle();
    var cur = snapshot();
    for (var k = 0; k < cur.length; k++) {
      var b = base[k];
      var c = cur[k];
      var diff = false;
      if (c.t !== b.t) { transformChanges++; diff = true; }
      if (c.c !== b.c) { clipChanges++; diff = true; }
      if (c.o !== b.o) { opacityChanges++; diff = true; }
      if (c.f !== b.f) { filterChanges++; diff = true; }
      if (c.l !== b.l) { letterSpacingChanges++; diff = true; }
      if (c.bp !== b.bp) { diff = true; }
      if (Math.abs((parseFloat(c.w) || 0) - (parseFloat(b.w) || 0)) >= 4 && nodes[k].el.getBoundingClientRect().height <= 24) {
        widthChanges++;
        diff = true;
      }
      if (c.cl !== b.cl) { classChanges++; diff = true; }
      if (diff && !nodeChanged[k]) {
        nodeChanged[k] = true;
        bandMap[String(nodes[k].band)] = true;
      }
    }
  }

  window.scrollTo({ top: 0, behavior: "instant" });
  await waitSettle();

  var changedNodes = Object.keys(nodeChanged).length;
  var distinctBandsChanged = Object.keys(bandMap).length;
  var passed = distinctBandsChanged >= 2 || changedNodes >= 3;
  return {
    scrollHeight: scrollHeight,
    viewportHeight: ${vh},
    sampledNodes: nodes.length,
    changedNodes: changedNodes,
    transformChanges: transformChanges,
    clipChanges: clipChanges,
    opacityChanges: opacityChanges,
    filterChanges: filterChanges,
    letterSpacingChanges: letterSpacingChanges,
    widthChanges: widthChanges,
    classChanges: classChanges,
    distinctBandsChanged: distinctBandsChanged,
    passed: passed
  };
})()`;
}

export async function captureViewportThumbnail(
  page: QaPageLike,
  spec: { width: number; height: number }
): Promise<string | undefined> {
  if (typeof page.screenshot !== "function") return undefined;
  const scale = spec.width > THUMBNAIL_MAX_WIDTH ? THUMBNAIL_MAX_WIDTH / spec.width : 1;
  const raw = await page.screenshot({
    type: "jpeg",
    quality: THUMBNAIL_JPEG_QUALITY,
    clip: { x: 0, y: 0, width: spec.width, height: spec.height, scale },
  });
  if (typeof raw === "string") return raw;
  return Buffer.from(raw).toString("base64");
}

function enrichBrokenImageWithStatus(src: string, statusByUrl: Map<string, number>): string {
  const status = statusByUrl.get(src);
  if (typeof status === "number" && status > 0) {
    return `${src} (HTTP ${status})`;
  }
  for (const [url, code] of statusByUrl.entries()) {
    if (url.endsWith(src) || src.endsWith(url)) {
      return `${src} (HTTP ${code})`;
    }
  }
  return src;
}

/**
 * Executa a auditoria completa de um viewport numa página já aberta (reutilizado por `auditViewports`
 * e `createQaBrowserSession`), coletando `pageerror`, status HTTP de imagens quebradas, geometria e thumbnail.
 */
export async function auditSingleViewportOnPage(
  page: QaPageLike,
  targetUrl: string,
  viewport: QaViewport,
  opts?: { captureScreenshot?: boolean; signal?: AbortSignal }
): Promise<ViewportAudit> {
  opts?.signal?.throwIfAborted();
  const spec = QA_VIEWPORTS[viewport];
  const runtimeErrors: string[] = [];
  const failedImageStatus = new Map<string, number>();
  const failedSameOriginAssets = new Map<string, string>();
  const nonBlockingWarnings: string[] = [];

  let targetOrigin = "";
  try {
    targetOrigin = new URL(targetUrl).origin;
  } catch {}

  const isFaviconPath = (rawUrl: string): boolean => {
    try {
      const p = new URL(rawUrl).pathname.toLowerCase();
      return p === "/favicon.ico" || p.endsWith("/favicon.ico");
    } catch {
      return /\/favicon\.ico(?:\?|$)/i.test(rawUrl);
    }
  };

  const isSameOriginUrl = (rawUrl: string): boolean => {
    if (!targetOrigin) return false;
    try {
      return new URL(rawUrl).origin === targetOrigin;
    } catch {
      return false;
    }
  };

  const formatAssetLabel = (rawUrl: string): string => {
    try {
      const u = new URL(rawUrl);
      return u.pathname + (u.search || "");
    } catch {
      return rawUrl;
    }
  };

  const onPageError = (err: unknown) => {
    const msg =
      err instanceof Error ? err.message : typeof err === "string" ? err : String(err ?? "Erro JS");
    const clean = msg.replace(/\s+/g, " ").trim().slice(0, 180);
    if (clean && !runtimeErrors.includes(clean) && runtimeErrors.length < 8) {
      runtimeErrors.push(clean);
    }
  };

  const onResponse = (resp: unknown) => {
    try {
      const r = resp as { status?: () => number; url?: () => string; request?: () => { resourceType?: () => string } };
      const status = typeof r?.status === "function" ? r.status() : 0;
      if (status >= 400 && typeof r?.url === "function") {
        const resUrl = r.url();
        const resType = typeof r?.request === "function" ? r.request()?.resourceType?.() : "";
        if (isFaviconPath(resUrl)) {
          const warnMsg = `favicon.ico retornou HTTP ${status}`;
          if (!nonBlockingWarnings.includes(warnMsg)) nonBlockingWarnings.push(warnMsg);
          return;
        }
        const isImg = resType === "image" || /\.(?:png|jpe?g|webp|gif|svg|avif)(?:\?|$)/i.test(resUrl);
        if (!resType || isImg) {
          failedImageStatus.set(resUrl, status);
        }
        if (isSameOriginUrl(resUrl) && resType !== "document") {
          failedSameOriginAssets.set(resUrl, `${formatAssetLabel(resUrl)} (HTTP ${status})`);
        }
      }
    } catch {}
  };

  const onRequestFailed = (req: unknown) => {
    try {
      const rq = req as { url?: () => string; resourceType?: () => string; failure?: () => { errorText?: string } | null };
      const resUrl = typeof rq?.url === "function" ? rq.url() : "";
      if (!resUrl || isFaviconPath(resUrl) || !isSameOriginUrl(resUrl)) return;
      const resType = typeof rq?.resourceType === "function" ? rq.resourceType() : "";
      if (resType === "document") return;
      const errText = rq?.failure?.()?.errorText || "request failed";
      if (/aborted/i.test(errText)) return;
      if (!failedSameOriginAssets.has(resUrl)) {
        failedSameOriginAssets.set(resUrl, `${formatAssetLabel(resUrl)} (${errText})`);
      }
    } catch {}
  };

  page.on?.("pageerror", onPageError);
  page.on?.("response", onResponse);
  page.on?.("requestfailed", onRequestFailed);

  try {
    await page.setViewport({
      width: spec.width,
      height: spec.height,
      isMobile: spec.isMobile,
      hasTouch: spec.hasTouch,
      deviceScaleFactor: 1,
    });

    await page.goto(targetUrl, { waitUntil: "domcontentloaded", timeout: CHROMIUM_PAGE_DEFAULT_TIMEOUT_MS });
    opts?.signal?.throwIfAborted();

    const result = await page.evaluate<GeometryResult>(buildGeometryScript(spec.width, spec.height));
    opts?.signal?.throwIfAborted();

    const violations: GeometryViolation[] = Array.isArray(result.violations) ? [...result.violations] : [];
    const enrichedBrokenImages = (result.brokenImages || []).map((src) =>
      enrichBrokenImageWithStatus(src, failedImageStatus)
    );

    if (enrichedBrokenImages.length > 0) {
      const idx = violations.findIndex((v) => v.code === "broken-images");
      const msg = `${enrichedBrokenImages.length} imagem(ns) quebrada(s): ${enrichedBrokenImages.slice(0, 5).join(", ")}`;
      if (idx >= 0) {
        violations[idx] = { code: "broken-images", message: msg };
      } else {
        violations.push({ code: "broken-images", message: msg });
      }
    }

    // Recursos same-origin quebrados (CSS, JS, fontes, JSON ou background-image 404 não cobertos por brokenImages)
    const unmatchedBrokenAssets: string[] = [];
    for (const [assetUrl, label] of failedSameOriginAssets.entries()) {
      const alreadyInBrokenImgs = (result.brokenImages || []).some(
        (b) => b === assetUrl || assetUrl.endsWith(b) || b.endsWith(formatAssetLabel(assetUrl))
      );
      if (!alreadyInBrokenImgs) {
        unmatchedBrokenAssets.push(label);
      }
    }
    if (unmatchedBrokenAssets.length > 0) {
      violations.push({
        code: "broken-asset",
        message: `${unmatchedBrokenAssets.length} recurso(s) same-origin falhou(aram) ao carregar: ${unmatchedBrokenAssets.slice(0, 5).join(", ")}`,
      });
    }

    const loadRuntimeErrorsCount = runtimeErrors.length;
    if (loadRuntimeErrorsCount > 0) {
      violations.unshift({
        code: "js-runtime-error",
        message: `Erro(s) JS não tratado(s) em runtime: ${runtimeErrors.slice(0, 3).join(" | ")}`,
      });
    }

    let screenshotBase64: string | undefined;
    let midScrollScreenshotBase64: string | undefined;
    let scrollMotion: ScrollMotionProbeResult | undefined;
    if (opts?.captureScreenshot) {
      screenshotBase64 = await captureViewportThumbnail(page, spec).catch(() => undefined);
    }

    // Sonda real de scroll-motion + print do meio da página no desktop (1440×900)
    if (viewport === "desktop") {
      if (opts?.captureScreenshot) {
        try {
          const midY = await page.evaluate<number>(
            `(function(){ var sh = Math.max(document.documentElement ? document.documentElement.scrollHeight : 0, document.body ? document.body.scrollHeight : 0); var maxS = Math.max(0, sh - ${spec.height}); if (maxS < ${Math.round(spec.height * 0.5)}) return 0; var y = Math.round(maxS * 0.45); window.scrollTo({ top: y, behavior: "instant" }); return y; })()`
          );
          if (typeof midY === "number" && midY > 0) {
            await page.evaluate<void>(`new Promise(function(r){ setTimeout(function(){ requestAnimationFrame(function(){ requestAnimationFrame(r); }); }, 220); })`).catch(() => {});
            midScrollScreenshotBase64 = await captureViewportThumbnail(page, spec).catch(() => undefined);
            await page.evaluate<void>(`window.scrollTo({ top: 0, behavior: "instant" })`).catch(() => {});
          }
        } catch (err: unknown) {
          if (opts?.signal?.aborted) throw err;
        }
      }
      try {
        const probe = await page.evaluate<ScrollMotionProbeResult>(
          buildScrollMotionProbeScript(spec.width, spec.height)
        );
        if (
          probe &&
          typeof probe === "object" &&
          typeof probe.changedNodes === "number" &&
          typeof probe.distinctBandsChanged === "number"
        ) {
          scrollMotion = probe;
        }
      } catch (err: unknown) {
        if (opts?.signal?.aborted) throw err;
      }
    }

    // Teste interativo real do menu mobile (390×844) APÓS capturar o screenshot em repouso
    if (viewport === "mobile") {
      try {
        const menuRes = await page.evaluate<{
          menuInteractionTested?: boolean;
          violations?: GeometryViolation[];
        }>(buildMobileMenuInteractionScript(spec.width, spec.height));
        opts?.signal?.throwIfAborted();
        if (menuRes && menuRes.menuInteractionTested === true && Array.isArray(menuRes.violations)) {
          for (const mv of menuRes.violations) {
            if (!violations.some((existing) => existing.code === mv.code && existing.message === mv.message)) {
              violations.push(mv);
            }
          }
        }
        if (runtimeErrors.length > loadRuntimeErrorsCount) {
          const interactionErrors = runtimeErrors.slice(loadRuntimeErrorsCount);
          violations.push({
            code: "runtime-js-error",
            message: `Erro(s) JS ao interagir com o menu mobile: ${interactionErrors.slice(0, 3).join(" | ")}`,
          });
        }
      } catch (err: unknown) {
        if (opts?.signal?.aborted) throw err;
      }
    }

    return {
      viewport,
      ok: violations.length === 0,
      violations,
      totalImages: result.totalImages ?? 0,
      brokenImages: enrichedBrokenImages,
      whatsappLinks: result.whatsappLinks ?? [],
      hasHorizontalOverflow: Boolean(result.hasHorizontalOverflow),
      title: result.title ?? "",
      hasH1: Boolean(result.hasH1),
      keyframes: result.keyframes ?? 0,
      ...(screenshotBase64 ? { screenshotBase64 } : {}),
      ...(midScrollScreenshotBase64 ? { midScrollScreenshotBase64 } : {}),
      ...(scrollMotion ? { scrollMotion } : {}),
      ...(nonBlockingWarnings.length > 0 ? { warnings: nonBlockingWarnings } : {}),
    };
  } finally {
    page.off?.("pageerror", onPageError);
    page.off?.("response", onResponse);
    page.off?.("requestfailed", onRequestFailed);
  }
}

const QA_STATIC_MIME_TYPES: Record<string, string> = {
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

/**
 * Abre o alvo (URL http/https apenas) no Chromium headless hardened (`puppeteer-core` puro),
 * serializado via `withBrowserSemaphore`, e audita os viewports pedidos na mesma sessão.
 * Nunca engole erros retornando `[]` silenciosamente para alvos http(s) válidos.
 */
export async function auditViewports(
  target: string,
  viewports: QaViewport[],
  screenshotFor?: QaViewport | "all" | QaViewport[],
  signal?: AbortSignal
): Promise<ViewportAudit[]> {
  signal?.throwIfAborted();
  if (!/^https?:\/\//i.test(target)) {
    console.warn("[qa-inspector] Alvo rejeitado: apenas URLs http(s) são permitidas.");
    return [];
  }

  return withBrowserSemaphore(async () => {
    signal?.throwIfAborted();
    let handle: HardenedChromiumLaunchResult | null = null;
    const onAbort = () => {
      if (handle) {
        void handle.close().catch(() => {});
      }
    };
    if (signal) {
      signal.addEventListener("abort", onAbort, { once: true });
    }

    try {
      handle = await launchHardenedChromium({ signal });
      const page = await handle.browser.newPage();
      page.setDefaultTimeout?.(CHROMIUM_PAGE_DEFAULT_TIMEOUT_MS);

      const audits: ViewportAudit[] = [];
      for (const viewport of viewports) {
        signal?.throwIfAborted();
        const audit = await auditSingleViewportOnPage(page, target, viewport, {
          captureScreenshot: shouldCaptureScreenshot(viewport, screenshotFor),
          signal,
        });
        audits.push(audit);
      }
      return audits;
    } catch (err: unknown) {
      if (signal?.aborted) {
        throw err;
      }
      const reason =
        err instanceof Error ? err.message : typeof err === "string" ? err : "Falha desconhecida no Chromium";
      console.warn("[qa-inspector] Falha na inspeção geométrica:", reason);
      return viewports.map((vp) => failedAudit(vp, `Falha no Chromium QA (${vp}): ${reason}`));
    } finally {
      if (signal) {
        signal.removeEventListener("abort", onAbort);
      }
      if (handle) {
        await handle.close().catch(() => {});
      }
    }
  });
}

/**
 * Gate pré-deploy: serve o diretório local sobre um servidor HTTP efêmero em 127.0.0.1
 * (nunca file://) e inspeciona Desktop (1440×900) e Mobile (390×844) na mesma sessão Chromium.
 */
export async function inspectLocalHtmlGeometry(
  htmlPath: string,
  signal?: AbortSignal,
  opts?: { captureScreenshots?: boolean }
): Promise<ViewportAudit[]> {
  signal?.throwIfAborted();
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
      if (!isAllowedDeployRelativePath(rel, { excludeVercelJson: true })) {
        res.statusCode = 404;
        res.end("Not found");
        return;
      }
      const ext = path.extname(candidate).toLowerCase();
      const contentType = QA_STATIC_MIME_TYPES[ext];
      if (!contentType || path.basename(candidate).startsWith(".")) {
        res.statusCode = 404;
        res.end("Not found");
        return;
      }
      const data = fs.readFileSync(candidate);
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
    if (!port) {
      return [
        failedAudit("desktop", "Servidor HTTP local efêmero não atribuiu porta."),
        failedAudit("mobile", "Servidor HTTP local efêmero não atribuiu porta."),
      ];
    }
    const targetUrl = `http://127.0.0.1:${port}/${encodeURIComponent(entryName)}`;
    return await auditViewports(
      targetUrl,
      ["desktop", "mobile"],
      opts?.captureScreenshots ? "all" : undefined,
      signal
    );
  } finally {
    server.closeIdleConnections?.();
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

/**
 * Camada 1: Healthcheck HTTP (Status 200 e resposta rápida).
 */
export async function checkHttpHealth(
  url: string,
  signal?: AbortSignal
): Promise<{ status: number; responseTimeMs: number; ok: boolean }> {
  const start = Date.now();
  signal?.throwIfAborted();
  const controller = new AbortController();
  const onOuterAbort = () => controller.abort(signal?.reason);
  if (signal) {
    signal.addEventListener("abort", onOuterAbort, { once: true });
  }
  const timeout = setTimeout(() => controller.abort(), 8000);
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      headers: { "User-Agent": "Mozilla/5.0 (compatible; SiteQA/1.0)" },
    });
    return {
      status: res.status,
      responseTimeMs: Date.now() - start,
      ok: res.status >= 200 && res.status < 400,
    };
  } catch (err) {
    if (signal?.aborted) throw err;
    return {
      status: 0,
      responseTimeMs: Date.now() - start,
      ok: false,
    };
  } finally {
    clearTimeout(timeout);
    if (signal) {
      signal.removeEventListener("abort", onOuterAbort);
    }
  }
}

function createLinkedTimeoutSignal(
  outerSignal: AbortSignal | undefined,
  timeoutMs: number
): { signal: AbortSignal; didTimeout: () => boolean; cleanup: () => void } {
  const controller = new AbortController();
  let timedOut = false;
  const onOuterAbort = () => controller.abort(outerSignal?.reason);
  if (outerSignal) {
    if (outerSignal.aborted) {
      controller.abort(outerSignal.reason);
    } else {
      outerSignal.addEventListener("abort", onOuterAbort, { once: true });
    }
  }
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new Error(`Vision request timed out after ${timeoutMs}ms`));
  }, timeoutMs);
  timer.unref?.();

  return {
    signal: controller.signal,
    didTimeout: () => timedOut,
    cleanup: () => {
      clearTimeout(timer);
      if (outerSignal) {
        outerSignal.removeEventListener("abort", onOuterAbort);
      }
    },
  };
}

function isVisionProviderHttpFailure(status: number): boolean {
  return (
    status === 0 ||
    status === 400 ||
    status === 401 ||
    status === 402 ||
    status === 403 ||
    status === 404 ||
    status === 408 ||
    status === 429 ||
    status >= 500
  );
}

function isTransientVisionInfraError(statusOrErr: unknown): boolean {
  if (typeof statusOrErr === "number") {
    return statusOrErr === 0 || statusOrErr === 408 || statusOrErr === 429 || statusOrErr >= 500;
  }
  const msg =
    statusOrErr instanceof Error
      ? statusOrErr.message
      : typeof statusOrErr === "string"
        ? statusOrErr
        : String(statusOrErr ?? "");
  return /(?:429|500|502|503|504|timeout|timed out|abort|econnreset|etimedout|enotfound|fetch failed|unavailable|overloaded|rate.?limit|quota)/i.test(
    msg
  );
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new Error("Aborted"));
      return;
    }
    const timer = setTimeout(() => {
      if (signal) signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new Error("Aborted"));
    };
    if (signal) signal.addEventListener("abort", onAbort, { once: true });
  });
}

function parseVisionCritiqueJson(rawText: string): {
  score: number;
  strengths: string[];
  weaknesses: string[];
  summary: string;
  designSpecificityScore?: number;
  designSpecificityVerdict?: string;
} | null {
  const jsonMatch = rawText.match(/\{[\s\S]*\}/);
  if (!jsonMatch) return null;
  try {
    const parsed = JSON.parse(jsonMatch[0]) as {
      score?: unknown;
      strengths?: unknown;
      weaknesses?: unknown;
      summary?: unknown;
      designSpecificityScore?: unknown;
      designSpecificityVerdict?: unknown;
    };
    if (typeof parsed.score !== "number" || !Number.isFinite(parsed.score)) {
      return null;
    }
    const designSpecificityScore =
      typeof parsed.designSpecificityScore === "number" && Number.isFinite(parsed.designSpecificityScore)
        ? Math.max(0, Math.min(100, Math.round(parsed.designSpecificityScore)))
        : undefined;
    const designSpecificityVerdict =
      typeof parsed.designSpecificityVerdict === "string" && parsed.designSpecificityVerdict.trim()
        ? parsed.designSpecificityVerdict.trim()
        : undefined;
    return {
      score: Math.max(0, Math.min(100, Math.round(parsed.score))),
      strengths: Array.isArray(parsed.strengths)
        ? parsed.strengths.filter((s): s is string => typeof s === "string").slice(0, 6)
        : [],
      weaknesses: Array.isArray(parsed.weaknesses)
        ? parsed.weaknesses.filter((s): s is string => typeof s === "string").slice(0, 6)
        : [],
      summary:
        typeof parsed.summary === "string" && parsed.summary.trim()
          ? parsed.summary.trim()
          : "Site visualmente avaliado.",
      ...(designSpecificityScore !== undefined ? { designSpecificityScore } : {}),
      ...(designSpecificityVerdict ? { designSpecificityVerdict } : {}),
    };
  } catch {
    return null;
  }
}

/**
 * Camada 3: Crítica Estética e Funcional via LLM Vision (Desktop 1440×900 + Mobile 390×844).
 * - Envia ambos os thumbnails quando presentes, com `max_tokens: 700` e timeout de 25s (inclusive no fallback Gemini).
 * - Avalia também Design Specificity ("parece criado sob medida para este negócio ou template genérico?").
 * - Se falhar por infraestrutura (429/503/timeout) após retry curto, retorna `score: 0` + `infraDegraded: true`
 *   para evitar disparo cego de reparo no OpenCode.
 */
export async function critiqueWithVision(opts: {
  desktopScreenshotBase64?: string;
  mobileScreenshotBase64?: string;
  /** Alias retrocompatível para screenshot mobile único. */
  screenshotBase64?: string;
  leadName?: string;
  niche?: string;
  qaModelRef?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
}): Promise<VisionCritiqueResult> {
  const {
    desktopScreenshotBase64,
    mobileScreenshotBase64,
    screenshotBase64,
    leadName = "Empresa",
    niche = "Serviços Locais",
    signal,
  } = opts;
  signal?.throwIfAborted();

  const resolvedMobile = mobileScreenshotBase64 || screenshotBase64;
  const resolvedDesktop = desktopScreenshotBase64;
  const images: Array<{ label: string; base64: string }> = [];
  if (resolvedDesktop) images.push({ label: "Desktop (1440x900)", base64: resolvedDesktop });
  if (resolvedMobile) images.push({ label: "Mobile (390x844)", base64: resolvedMobile });

  if (images.length === 0) {
    return {
      score: 0,
      strengths: [],
      weaknesses: ["Screenshot não disponível para avaliação visual por IA"],
      summary: "Auditoria visual reprovada (fail-closed): screenshot indisponível.",
      infraDegraded: false,
    };
  }

  const timeoutMs = opts.timeoutMs ?? VISION_REQUEST_TIMEOUT_MS;
  const retryDelayMs = process.env.NODE_ENV === "test" ? 15 : 1200;
  const viewportsDesc = images.map((img) => img.label).join(" e ");

  const prompt = `Você é um auditor sênior de design web da skill Impeccable (/impeccable critique).
Avalie os screenshots (${viewportsDesc}) do site criado para "${leadName}" (Nicho: ${niche}).

CRITÉRIOS OBRIGATÓRIOS:
1. Hierarquia visual e clareza da primeira dobra (H1 legível e proporcional + CTA principal visível e clicável em Desktop e Mobile).
2. Contraste e legibilidade (WCAG AA), ausência de texto cortado, sobreposição ou blocos pretos/invisíveis.
3. Design Specificity: este site parece criado sob medida para "${leadName}" (${niche}) ou parece um template genérico reaproveitado?
4. Integração das fotos reais, paleta coerente com a marca e destaque claro dos botões de ação / WhatsApp.

Responda ESTRITAMENTE em JSON válido (sem markdown extra):
{
  "score": 88,
  "designSpecificityScore": 86,
  "designSpecificityVerdict": "bespoke",
  "strengths": ["ponto forte objetivo 1", "ponto forte objetivo 2"],
  "weaknesses": ["defeito visual objetivo 1 (se houver)"],
  "summary": "Frase direta resumindo a qualidade visual e especificidade do design"
}`;

  let sawInfraFailure = false;
  let lastInfraError = "";

  // 1. Bridge interno (OpenRouter/Gemini/NVIDIA/Gateway/Combo) com 1 retry curto em erro transitório de infra
  try {
    const qaModelRef = opts.qaModelRef?.trim() || (await resolveAutonomousPreviewModels()).qaModelRef;
    if (qaModelRef) {
      for (let attempt = 0; attempt < 2; attempt++) {
        signal?.throwIfAborted();
        const linked = createLinkedTimeoutSignal(signal, timeoutMs);
        try {
          const contentParts: Array<
            { type: "text"; text: string } | { type: "image_url"; image_url: { url: string } }
          > = [{ type: "text", text: prompt }];
          for (const img of images) {
            contentParts.push({
              type: "image_url",
              image_url: { url: `data:image/jpeg;base64,${img.base64}` },
            });
          }

          const bridgeRes = await executeOpenCodeBridgeChat(
            {
              model: qaModelRef,
              messages: [{ role: "user", content: contentParts }],
              stream: false,
              temperature: 0.2,
              max_tokens: VISION_MAX_TOKENS,
            },
            { resolvedModelRef: qaModelRef, signal: linked.signal, requireVision: true }
          );

          if (bridgeRes.ok && !bridgeRes.stream) {
            const data = bridgeRes.json as {
              choices?: Array<{ message?: { content?: unknown } }>;
              usage?: { prompt_tokens?: unknown; completion_tokens?: unknown; total_tokens?: unknown };
            };
            const content = data?.choices?.[0]?.message?.content;
            const rawText = typeof content === "string" ? content : "";
            const parsed = parseVisionCritiqueJson(rawText);
            if (parsed) {
              const promptTokens = Number(data?.usage?.prompt_tokens || 0);
              const completionTokens = Number(data?.usage?.completion_tokens || 0);
              const totalTokens = Number(data?.usage?.total_tokens || promptTokens + completionTokens);
              return {
                ...parsed,
                infraDegraded: false,
                ...(totalTokens > 0
                  ? {
                      usage: {
                        model: bridgeRes.modelUsed || bridgeRes.model || qaModelRef,
                        provider: bridgeRes.providerLabel || formatAutonomousProviderLabel(qaModelRef),
                        promptTokens,
                        completionTokens,
                        totalTokens,
                      },
                    }
                  : {}),
              };
            }
            sawInfraFailure = true;
            lastInfraError = "Bridge Vision retornou resposta não-JSON ou truncada.";
            break;
          }

          if (!bridgeRes.ok) {
            const transient =
              isTransientVisionInfraError(bridgeRes.status) ||
              isTransientVisionInfraError(bridgeRes.error);
            if (transient || isVisionProviderHttpFailure(bridgeRes.status)) {
              sawInfraFailure = true;
              lastInfraError = `Bridge Vision HTTP ${bridgeRes.status}: ${bridgeRes.error || "indisponível"}`;
              if (transient && attempt === 0) {
                await sleepAbortable(retryDelayMs, signal);
                continue;
              }
            } else {
              sawInfraFailure = true;
              lastInfraError = `Bridge Vision HTTP ${bridgeRes.status}: ${bridgeRes.error || "falha do provedor"}`;
            }
            break;
          }
        } catch (err) {
          if (signal?.aborted) throw err;
          sawInfraFailure = true;
          lastInfraError = err instanceof Error ? err.message : String(err);
          if (linked.didTimeout() || isTransientVisionInfraError(err)) {
            if (attempt === 0) {
              await sleepAbortable(retryDelayMs, signal);
              continue;
            }
          }
          break;
        } finally {
          linked.cleanup();
        }
      }
    }
  } catch (err) {
    if (signal?.aborted) throw err;
    sawInfraFailure = true;
    lastInfraError = err instanceof Error ? err.message : String(err);
  }

  signal?.throwIfAborted();

  // 2. Fallback: Gemini Oficial (com timeout de 25s + AbortSignal + thinkingBudget: 0 + retry curto)
  try {
    const keys = await getAiKeys();
    const geminiKey = keys.gemini || process.env.GEMINI_API_KEY;

    if (geminiKey) {
      const { GoogleGenerativeAI } = await import("@google/generative-ai");
      const genAI = new GoogleGenerativeAI(geminiKey);
      const generationConfig = {
        maxOutputTokens: VISION_MAX_TOKENS,
        temperature: 0.2,
        thinkingConfig: { thinkingBudget: 0 },
      } as import("@google/generative-ai").GenerationConfig;
      const model = genAI.getGenerativeModel({
        model: "gemini-2.5-flash",
        generationConfig,
      });

      const geminiParts: Array<string | { inlineData: { data: string; mimeType: string } }> = [
        prompt,
        ...images.map((img) => ({
          inlineData: {
            data: img.base64,
            mimeType: "image/jpeg",
          },
        })),
      ];

      for (let attempt = 0; attempt < 2; attempt++) {
        signal?.throwIfAborted();
        const linked = createLinkedTimeoutSignal(signal, timeoutMs);
        try {
          const res = await model.generateContent(geminiParts, {
            signal: linked.signal,
            timeout: timeoutMs,
          });
          const rawText = res.response.text();
          const parsed = parseVisionCritiqueJson(rawText);
          if (parsed) {
            const gUsage = extractGeminiUsage(res.response);
            return {
              ...parsed,
              infraDegraded: false,
              ...(gUsage.totalTokens > 0
                ? {
                    usage: {
                      model: "gemini-2.5-flash",
                      provider: "Gemini",
                      ...gUsage,
                    },
                  }
                : {}),
            };
          }
          sawInfraFailure = true;
          lastInfraError = "Gemini Vision retornou resposta não-JSON ou truncada.";
          break;
        } catch (err) {
          if (signal?.aborted) throw err;
          sawInfraFailure = true;
          lastInfraError = err instanceof Error ? err.message : String(err);
          if (linked.didTimeout() || isTransientVisionInfraError(err)) {
            if (attempt === 0) {
              await sleepAbortable(retryDelayMs, signal);
              continue;
            }
          }
          console.warn("[qa-inspector] Vision critique fallback falhou:", lastInfraError);
          break;
        } finally {
          linked.cleanup();
        }
      }
    } else if (!sawInfraFailure) {
      sawInfraFailure = true;
      lastInfraError = "Nenhum provedor de Vision configurado/disponível.";
    }
  } catch (err: unknown) {
    if (signal?.aborted) throw err;
    sawInfraFailure = true;
    lastInfraError = err instanceof Error ? err.message : String(err);
    console.warn("[qa-inspector] Vision critique fallback falhou:", lastInfraError);
  }

  return {
    score: 0,
    strengths: [],
    weaknesses: [
      `Auditoria visual indisponível por infraestrutura (${lastInfraError || "provedor/parse falhou"})`,
    ],
    summary: `Auditoria visual degradada por infraestrutura (${lastInfraError || "API indisponível"}).`,
    infraDegraded: true,
    ...(lastInfraError ? { infraError: lastInfraError } : {}),
  };
}

/** Alias semântico da crítica visual (aceita qaModelRef). */
export const evaluateVisualQuality = critiqueWithVision;

/**
 * Monta um `TripleQAReport` canônico a partir da auditoria local pré-deploy (Desktop + Mobile + Vision)
 * ou pós-deploy. Penaliza violações físicas, achados do Impeccable Detector e avisos de forma honesta;
 * quando `critique.infraDegraded` ocorre mas há violações ou achados bloqueantes do detector, NÃO aprova com 82.
 */
export function buildQaReportFromAudits(params: {
  http: { status: number; responseTimeMs: number; ok: boolean };
  css: { valid: boolean; errors: string[] };
  desktop: ViewportAudit;
  mobile: ViewportAudit;
  critique: VisionCritiqueResult;
  browserFailed?: boolean;
  detector?: {
    clean?: boolean;
    blockingIssues?: number;
    advisoryIssues?: number;
    issues?: string[];
  };
  /** Violações adicionais fora da geometria (ex.: estáticas ou regras objetivas do detector). */
  extraViolationsCount?: number;
  /** Avisos não bloqueantes extras (ex.: favicon 404). */
  warningsCount?: number;
}): TripleQAReport {
  const { http: httpResult, css, desktop, mobile, critique, detector } = params;
  const browserFailed =
    params.browserFailed ??
    (desktop.violations.some((v) => v.code === "qa-browser-failed") ||
      mobile.violations.some((v) => v.code === "qa-browser-failed"));
  const infraDegraded = critique.infraDegraded === true;
  const visionFailed = !infraDegraded && critique.score <= 0;
  const extraViolationsCount = Math.max(0, params.extraViolationsCount ?? 0);
  const detectorBlocking = Math.max(
    detector?.clean === false ? 1 : 0,
    Math.max(0, detector?.blockingIssues ?? 0)
  );
  const detectorAdvisory = Math.max(0, detector?.advisoryIssues ?? 0);
  const viewportWarnings =
    (desktop.warnings?.length ?? 0) + (mobile.warnings?.length ?? 0);
  const totalWarnings = Math.max(viewportWarnings, Math.max(0, params.warningsCount ?? 0));
  const hasAnyViolations =
    !css.valid ||
    desktop.violations.length > 0 ||
    mobile.violations.length > 0 ||
    extraViolationsCount > 0 ||
    desktop.brokenImages.length > 0 ||
    mobile.brokenImages.length > 0 ||
    desktop.hasHorizontalOverflow ||
    mobile.hasHorizontalOverflow;
  const hasDetectorFindings = detector?.clean === false || detectorBlocking > 0;

  // Se Vision degradou por infra (429/503/timeout), parte de base 82 somente quando limpo;
  // se houver violações ou achados do detector, nunca aprova com 82!
  let finalScore = infraDegraded ? 82 : critique.score;

  if (!httpResult.ok || browserFailed || visionFailed) finalScore = 0;
  if (!css.valid) finalScore -= 40;
  if (desktop.brokenImages.length > 0) finalScore -= desktop.brokenImages.length * 15;
  if (mobile.brokenImages.length > 0) finalScore -= mobile.brokenImages.length * 15;
  if (desktop.hasHorizontalOverflow || mobile.hasHorizontalOverflow) finalScore -= 20;
  if (!desktop.hasH1 && !mobile.hasH1) finalScore -= 10;
  finalScore -= Math.min(40, desktop.violations.length * 12);
  finalScore -= Math.min(40, mobile.violations.length * 12);
  finalScore -= Math.min(40, extraViolationsCount * 12);
  if (detectorBlocking > 0) {
    finalScore -= Math.min(18, detectorBlocking * 4);
  }
  if (detectorAdvisory > 0) {
    finalScore -= Math.min(6, detectorAdvisory * 2);
  }
  if (totalWarnings > 0) {
    finalScore -= Math.min(4, totalWarnings * 2);
  }

  // Quando Vision está degradada e existem violações ou achados do detector, bloqueia aprovação fake com 82
  if (infraDegraded && (hasAnyViolations || hasDetectorFindings)) {
    finalScore = Math.min(finalScore, hasAnyViolations ? 60 : 72);
  }

  if (finalScore < 0) finalScore = 0;
  if (finalScore > 100) finalScore = 100;

  const passed =
    httpResult.ok &&
    !browserFailed &&
    !visionFailed &&
    css.valid &&
    desktop.ok &&
    mobile.ok &&
    extraViolationsCount === 0 &&
    desktop.brokenImages.length === 0 &&
    mobile.brokenImages.length === 0 &&
    !desktop.hasHorizontalOverflow &&
    !mobile.hasHorizontalOverflow &&
    !(infraDegraded && (hasAnyViolations || hasDetectorFindings)) &&
    finalScore >= 75;

  const errorMessage = browserFailed
    ? desktop.violations.find((v) => v.code === "qa-browser-failed")?.message ||
      mobile.violations.find((v) => v.code === "qa-browser-failed")?.message ||
      "Inspeção de navegador headless (Chromium/puppeteer-core) falhou."
    : visionFailed
      ? critique.summary
      : undefined;

  return {
    passed,
    score: finalScore,
    http: httpResult,
    dom: {
      totalImages: Math.max(desktop.totalImages, mobile.totalImages),
      brokenImages: Array.from(new Set([...desktop.brokenImages, ...mobile.brokenImages])),
      whatsappLinks: Array.from(new Set([...desktop.whatsappLinks, ...mobile.whatsappLinks])),
      hasHorizontalOverflow: desktop.hasHorizontalOverflow || mobile.hasHorizontalOverflow,
      title: desktop.title || mobile.title,
      hasH1: desktop.hasH1 || mobile.hasH1,
    },
    geometry: { desktop, mobile },
    css,
    critique,
    screenshotBase64: mobile.screenshotBase64,
    ...(desktop.screenshotBase64 ? { desktopScreenshotBase64: desktop.screenshotBase64 } : {}),
    ...(infraDegraded ? { infraDegraded: true } : {}),
    ...(errorMessage ? { error: errorMessage } : {}),
  };
}

/**
 * Orquestrador da Auditoria Tripla de Qualidade sobre uma URL (HTTP + Geometria Desktop/Mobile + Vision).
 * Mantido para auditorias sob demanda; o worker autônomo agora executa o QA completo 1× local
 * antes do deploy e usa `verifyDeployedSiteSmoke` pós-deploy na Vercel.
 */
export async function inspectAutonomousSitePreview(opts: {
  url: string;
  leadName?: string;
  niche?: string;
  qaModelRef?: string;
  signal?: AbortSignal;
}): Promise<TripleQAReport> {
  const { url, leadName, niche, qaModelRef, signal } = opts;
  signal?.throwIfAborted();

  const httpResult = await checkHttpHealth(url, signal);
  signal?.throwIfAborted();

  let css: { valid: boolean; errors: string[] } = {
    valid: false,
    errors: ["HTML inacessível para validação CSS"],
  };
  try {
    const res = await fetch(url, {
      signal,
      headers: { "User-Agent": "Mozilla/5.0 (compatible; SiteQA/1.0)" },
    });
    if (res.ok) {
      const html = await res.text();
      const validation = validateHtmlCss(html);
      css = { valid: validation.valid, errors: validation.errors };
    } else {
      css = { valid: false, errors: [`HTTP ${res.status} ao buscar HTML`] };
    }
  } catch (err) {
    if (signal?.aborted) throw err;
  }

  signal?.throwIfAborted();
  const audits = await auditViewports(url, ["desktop", "mobile"], "all", signal);
  signal?.throwIfAborted();
  const desktop =
    audits.find((a) => a.viewport === "desktop") ||
    failedAudit("desktop", "Inspeção Chromium indisponível ou falhou no viewport desktop.");
  const mobile =
    audits.find((a) => a.viewport === "mobile") ||
    failedAudit("mobile", "Inspeção Chromium indisponível ou falhou no viewport mobile.");

  const critiqueResult = await critiqueWithVision({
    desktopScreenshotBase64: desktop.screenshotBase64,
    mobileScreenshotBase64: mobile.screenshotBase64,
    leadName,
    niche,
    qaModelRef,
    signal,
  });

  const browserFailed =
    audits.length < 2 ||
    desktop.violations.some((v) => v.code === "qa-browser-failed") ||
    mobile.violations.some((v) => v.code === "qa-browser-failed");

  return buildQaReportFromAudits({
    http: httpResult,
    css,
    desktop,
    mobile,
    critique: critiqueResult,
    browserFailed,
  });
}
