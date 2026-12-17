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

export type QaViewport = "desktop" | "mobile";

export interface GeometryViolation {
  code: string;
  message: string;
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

  // 6. Blocker: horizontal-overflow (> vw + 4px) listando top-3 culpados
  var docWidth = document.documentElement ? document.documentElement.scrollWidth : 0;
  var hasHorizontalOverflow = docWidth > vw + 4;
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

  // 10. Blocker objetivo: texto vazando horizontalmente para fora do card/bloco não rolável
  try {
    var cardCandidates = Array.from(
      document.querySelectorAll('article, blockquote, [class*="card"], [class*="review"], [class*="depo"], [class*="testim"], [class*="service"]')
    );
    var textOverflowOffenders = [];
    for (var cc = 0; cc < cardCandidates.length; cc++) {
      var cel = cardCandidates[cc];
      if (!(cel instanceof HTMLElement) || !isVisiblyRendered(cel)) continue;
      var cCs = getComputedStyle(cel);
      if (cCs.overflowX === "auto" || cCs.overflowX === "scroll") continue;
      if (cel.clientWidth < 120 || cel.scrollWidth <= cel.clientWidth + 8) continue;
      var cRect = cel.getBoundingClientRect();
      var descendants = cel.querySelectorAll("*");
      var hasTextSpill = false;
      for (var d = 0; d < descendants.length; d++) {
        var del = descendants[d];
        if (!(del instanceof HTMLElement) || !isVisiblyRendered(del)) continue;
        if (!(del.textContent || "").trim()) continue;
        var dCs = getComputedStyle(del);
        if (dCs.textOverflow === "ellipsis" && (dCs.overflowX === "hidden" || dCs.overflowX === "clip")) continue;
        var dRect = del.getBoundingClientRect();
        if (dRect.right > cRect.right + 6 || (del.clientWidth > 0 && del.scrollWidth > del.clientWidth + 6)) {
          hasTextSpill = true;
          break;
        }
      }
      if (hasTextSpill) {
        var spillPx = Math.round(cel.scrollWidth - cel.clientWidth);
        textOverflowOffenders.push({ el: cel, label: describe(cel) + " (+" + spillPx + "px)" });
      }
    }
    var leafTextOverflow = textOverflowOffenders.filter(function (cand) {
      return !textOverflowOffenders.some(function (other) { return other.el !== cand.el && cand.el.contains(other.el); });
    });
    if (leafTextOverflow.length > 0) {
      add(
        "element-text-overflow",
        "Texto vazando para fora do container em: " + leafTextOverflow.slice(0, 3).map(function (x) { return x.label; }).join(", ") + "."
      );
    }
  } catch (e) {}

  // 11. Blocker objetivo (mobile): <header> esconde links do <nav> sem expor nenhum botão/gatilho de menu visível
  if (vw <= 500) {
    try {
      var siteHeader = document.querySelector("header");
      if (siteHeader && isVisiblyRendered(siteHeader)) {
        var navLinks = Array.from(siteHeader.querySelectorAll("nav a[href]"));
        if (navLinks.length >= 2) {
          var anyNavLinkVisible = navLinks.some(function (lnk) { return isVisiblyRendered(lnk); });
          if (!anyNavLinkVisible) {
            var menuTriggers = Array.from(
              siteHeader.querySelectorAll('button, [role="button"], summary, label[for], [aria-controls], [aria-expanded], a[href="#menu"]')
            );
            var hasVisibleTrigger = menuTriggers.some(function (trg) { return isVisiblyRendered(trg); });
            if (!hasVisibleTrigger) {
              add(
                "missing-mobile-nav",
                "Links do <nav> foram ocultados no mobile (" + vw + "px) sem botão/drawer de menu visível no <header>."
              );
            }
          }
        }
      }
    } catch (e) {}
  }

  // 12. Blocker objetivo (desktop): grid do hero com >=2 colunas mas apenas 1 filho visível deixando coluna vazia
  if (vw >= 1200 && visibleH1) {
    try {
      var heroContainer = visibleH1.closest("section, header, main > div");
      if (heroContainer && heroContainer !== document.body && heroContainer.tagName.toLowerCase() !== "main") {
        var heroCs = getComputedStyle(heroContainer);
        if (heroCs.display === "grid") {
          var gridCols = (heroCs.gridTemplateColumns || "").trim().split(/\\s+/).filter(Boolean);
          if (gridCols.length >= 2) {
            var directChildren = Array.from(heroContainer.children).filter(function (ch) {
              return ch instanceof HTMLElement && isVisiblyRendered(ch);
            });
            if (directChildren.length === 1) {
              var heroRect = heroContainer.getBoundingClientRect();
              var onlyChildRect = directChildren[0].getBoundingClientRect();
              if (heroRect.width >= 900 && onlyChildRect.width < heroRect.width * 0.68) {
                add(
                  "broken-hero-layout",
                  "Hero (" + describe(heroContainer) + ") declara grid com " + gridCols.length +
                    " colunas mas possui apenas 1 filho visível (" + describe(directChildren[0]) +
                    ", " + Math.round(onlyChildRect.width) + "px de " + Math.round(heroRect.width) + "px), deixando coluna vazia."
                );
              }
            }
          }
        }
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

function shouldCaptureScreenshot(
  viewport: QaViewport,
  screenshotFor?: QaViewport | "all" | QaViewport[]
): boolean {
  if (!screenshotFor) return false;
  if (screenshotFor === "all") return true;
  if (Array.isArray(screenshotFor)) return screenshotFor.includes(viewport);
  return screenshotFor === viewport;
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

  const onPageError = (err: unknown) => {
    const msg =
      err instanceof Error ? err.message : typeof err === "string" ? err : String(err ?? "Erro JS");
    const clean = msg.replace(/\s+/g, " ").trim().slice(0, 180);
    if (clean && !runtimeErrors.includes(clean) && runtimeErrors.length < 5) {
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
        if (!resType || resType === "image" || /\.(?:png|jpe?g|webp|gif|svg)(?:\?|$)/i.test(resUrl)) {
          failedImageStatus.set(resUrl, status);
        }
      }
    } catch {}
  };

  page.on?.("pageerror", onPageError);
  page.on?.("response", onResponse);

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

    if (runtimeErrors.length > 0) {
      violations.unshift({
        code: "js-runtime-error",
        message: `Erro(s) JS não tratado(s) em runtime: ${runtimeErrors.slice(0, 3).join(" | ")}`,
      });
    }

    let screenshotBase64: string | undefined;
    if (opts?.captureScreenshot) {
      screenshotBase64 = await captureViewportThumbnail(page, spec).catch(() => undefined);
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
    };
  } finally {
    page.off?.("pageerror", onPageError);
    page.off?.("response", onResponse);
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
            { resolvedModelRef: qaModelRef, signal: linked.signal }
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
 * ou pós-deploy. Quando `critique.infraDegraded` é true e toda a geometria/CSS passou, não derruba o site.
 */
export function buildQaReportFromAudits(params: {
  http: { status: number; responseTimeMs: number; ok: boolean };
  css: { valid: boolean; errors: string[] };
  desktop: ViewportAudit;
  mobile: ViewportAudit;
  critique: VisionCritiqueResult;
  browserFailed?: boolean;
}): TripleQAReport {
  const { http: httpResult, css, desktop, mobile, critique } = params;
  const browserFailed =
    params.browserFailed ??
    (desktop.violations.some((v) => v.code === "qa-browser-failed") ||
      mobile.violations.some((v) => v.code === "qa-browser-failed"));
  const infraDegraded = critique.infraDegraded === true;
  const visionFailed = !infraDegraded && critique.score <= 0;

  // Se Vision degradou por infra (429/503/timeout), parte de base determinística 82 sujeita às penalidades reais.
  let finalScore = infraDegraded ? 82 : critique.score;

  if (!httpResult.ok || browserFailed || visionFailed) finalScore = 0;
  if (!css.valid) finalScore -= 40;
  if (desktop.brokenImages.length > 0) finalScore -= desktop.brokenImages.length * 15;
  if (mobile.brokenImages.length > 0) finalScore -= mobile.brokenImages.length * 15;
  if (desktop.hasHorizontalOverflow || mobile.hasHorizontalOverflow) finalScore -= 20;
  if (!desktop.hasH1 && !mobile.hasH1) finalScore -= 10;
  finalScore -= Math.min(30, desktop.violations.length * 10);
  finalScore -= Math.min(30, mobile.violations.length * 10);

  if (finalScore < 0) finalScore = 0;
  if (finalScore > 100) finalScore = 100;

  const passed =
    httpResult.ok &&
    !browserFailed &&
    !visionFailed &&
    css.valid &&
    desktop.ok &&
    mobile.ok &&
    desktop.brokenImages.length === 0 &&
    mobile.brokenImages.length === 0 &&
    !desktop.hasHorizontalOverflow &&
    !mobile.hasHorizontalOverflow &&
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
