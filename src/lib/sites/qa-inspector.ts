import * as fs from "node:fs";
import * as http from "node:http";
import * as path from "node:path";
import * as os from "node:os";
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
  critique: {
    score: number;
    strengths: string[];
    weaknesses: string[];
    summary: string;
    usage?: {
      model: string;
      provider: string;
      promptTokens: number;
      completionTokens: number;
      totalTokens: number;
    };
  };
  screenshotBase64?: string;
  error?: string;
}

export const QA_VIEWPORTS: Record<QaViewport, { width: number; height: number; isMobile: boolean; hasTouch: boolean }> = {
  desktop: { width: 1440, height: 900, isMobile: false, hasTouch: false },
  mobile: { width: 375, height: 812, isMobile: true, hasTouch: true },
};

function findChromeExecutable(): string | undefined {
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

function failedAudit(viewport: QaViewport, reason: string): ViewportAudit {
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
 * Script executado DENTRO do browser. É string de propósito: o tsx/esbuild injeta
 * `__name(...)` em funções nomeadas e esse helper não existe no contexto da página.
 */
function buildGeometryScript(vw: number, vh: number): string {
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

async function evaluateGeometry(
  page: any,
  spec: { width: number; height: number }
): Promise<GeometryResult> {
  return page.evaluate(buildGeometryScript(spec.width, spec.height));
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
 * Abre o alvo (URL http/https apenas) no Chromium headless e audita os
 * viewports pedidos com a mesma instância de browser.
 */
export async function auditViewports(
  target: string,
  viewports: QaViewport[],
  screenshotFor?: QaViewport,
  signal?: AbortSignal,
): Promise<ViewportAudit[]> {
  signal?.throwIfAborted();
  if (!/^https?:\/\//i.test(target)) {
    console.warn("[qa-inspector] Alvo rejeitado: apenas URLs http(s) são permitidas.");
    return [];
  }

  const executablePath = findChromeExecutable();
  if (!executablePath) {
    console.warn("[qa-inspector] Chrome não encontrado, pulando inspeção geométrica.");
    return [];
  }

  let browser: any = null;
  const audits: ViewportAudit[] = [];
  const onAbort = () => {
    const activeBrowser = browser;
    if (!activeBrowser) return;
    activeBrowser.close().catch(() => {});
    try {
      activeBrowser.process?.()?.kill("SIGKILL");
    } catch {}
  };
  if (signal) {
    signal.addEventListener("abort", onAbort, { once: true });
  }

  try {
    signal?.throwIfAborted();
    const puppeteerExtra = (await import("puppeteer-extra")).default;
    const StealthPlugin = (await import("puppeteer-extra-plugin-stealth")).default;
    puppeteerExtra.use(StealthPlugin());

    browser = await puppeteerExtra.launch({
      headless: true,
      executablePath,
      args: [
        "--no-sandbox",
        "--disable-setuid-sandbox",
        "--disable-dev-shm-usage",
        "--disable-gpu",
      ],
    });
    signal?.throwIfAborted();

    const page = await browser.newPage();

    for (const viewport of viewports) {
      signal?.throwIfAborted();
      const spec = QA_VIEWPORTS[viewport];
      await page.setViewport({
        width: spec.width,
        height: spec.height,
        isMobile: spec.isMobile,
        hasTouch: spec.hasTouch,
        deviceScaleFactor: 1,
      });

      await page.goto(target, { waitUntil: "networkidle2", timeout: 25_000 });
      signal?.throwIfAborted();
      const result = await evaluateGeometry(page, spec);

      let screenshotBase64: string | undefined;
      if (screenshotFor === viewport) {
        const buffer = await page.screenshot({ type: "jpeg", quality: 80, fullPage: false });
        screenshotBase64 = Buffer.from(buffer).toString("base64");
      }

      audits.push({
        viewport,
        ok: result.violations.length === 0,
        ...result,
        screenshotBase64,
      });
    }
  } catch (err: any) {
    if (signal?.aborted) {
      throw err;
    }
    console.warn("[qa-inspector] Falha na inspeção geométrica:", err?.message);
    return [];
  } finally {
    if (signal) {
      signal.removeEventListener("abort", onAbort);
    }
    if (browser) await browser.close().catch(() => {});
  }

  return audits;
}

/**
 * Gate pré-deploy: serve o diretório local sobre um servidor HTTP efêmero em 127.0.0.1
 * (nunca file:// com --allow-file-access-from-files) e inspeciona Desktop e Mobile.
 */
export async function inspectLocalHtmlGeometry(
  htmlPath: string,
  signal?: AbortSignal,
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
    if (!port) return [];
    const targetUrl = `http://127.0.0.1:${port}/${encodeURIComponent(entryName)}`;
    return await auditViewports(targetUrl, ["desktop", "mobile"], undefined, signal);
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
  signal?: AbortSignal,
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
    const res = await fetch(url, { signal: controller.signal, headers: { "User-Agent": "Mozilla/5.0 (compatible; SiteQA/1.0)" } });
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

/**
 * Camada 3: Crítica Estética e Funcional via LLM Vision (Checklist Impeccable).
 * Fail-closed: retorna score 0 se screenshot estiver ausente ou se todos os provedores falharem.
 */
export async function critiqueWithVision(opts: {
  screenshotBase64?: string;
  leadName?: string;
  niche?: string;
  qaModelRef?: string;
  signal?: AbortSignal;
}): Promise<{
  score: number;
  strengths: string[];
  weaknesses: string[];
  summary: string;
  usage?: {
    model: string;
    provider: string;
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
  };
}> {
  const { screenshotBase64, leadName = "Empresa", niche = "Serviços Locais", signal } = opts;
  signal?.throwIfAborted();

  if (!screenshotBase64) {
    return {
      score: 0,
      strengths: [],
      weaknesses: ["Screenshot não disponível para avaliação visual por IA"],
      summary: "Auditoria visual reprovada (fail-closed): screenshot indisponível.",
    };
  }

  const prompt = `Você é um auditor de design de sites profissionais da skill Impeccable (/impeccable critique).
Avalie este screenshot mobile do site criado para "${leadName}" (Nicho: ${niche}).

CRITÉRIOS:
1. Hierarquia visual e clareza do Hero.
2. Contraste e legibilidade (WCAG AA).
3. Adequação da paleta e estilo ao nicho (sem clichês de IA).
4. Destaque dos botões de ação e WhatsApp.

Responda ESTRITAMENTE em formato JSON com o seguinte formato:
{
  "score": 88,
  "strengths": ["ponto forte 1", "ponto forte 2"],
  "weaknesses": ["ponto a melhorar 1"],
  "summary": "Frase resumindo a impressão visual do site"
}`;

  // 1. Bridge interno (OpenRouter/Gemini/NVIDIA/Gateway/Combo) com o modelo de QA resolvido
  try {
    const qaModelRef = opts.qaModelRef?.trim() || (await resolveAutonomousPreviewModels()).qaModelRef;
    if (qaModelRef) {
      const bridgeRes = await executeOpenCodeBridgeChat(
        {
          model: qaModelRef,
          messages: [
            {
              role: "user",
              content: [
                { type: "text", text: prompt },
                {
                  type: "image_url",
                  image_url: { url: `data:image/jpeg;base64,${screenshotBase64}` },
                },
              ],
            },
          ],
          stream: false,
          temperature: 0.2,
        },
        { resolvedModelRef: qaModelRef, signal },
      );

      if (bridgeRes.ok && !bridgeRes.stream) {
        const data = bridgeRes.json as {
          choices?: Array<{ message?: { content?: unknown } }>;
          usage?: { prompt_tokens?: unknown; completion_tokens?: unknown; total_tokens?: unknown };
        };
        const content = data?.choices?.[0]?.message?.content;
        const rawText = typeof content === "string" ? content : "";
        const jsonMatch = rawText.match(/\{[\s\S]*\}/);
        if (jsonMatch) {
          const parsed = JSON.parse(jsonMatch[0]) as {
            score?: unknown;
            strengths?: unknown;
            weaknesses?: unknown;
            summary?: unknown;
          };
          if (typeof parsed.score === "number" && Number.isFinite(parsed.score)) {
            const promptTokens = Number(data?.usage?.prompt_tokens || 0);
            const completionTokens = Number(data?.usage?.completion_tokens || 0);
            const totalTokens = Number(data?.usage?.total_tokens || promptTokens + completionTokens);
            return {
              score: Math.max(0, Math.min(100, parsed.score)),
              strengths: Array.isArray(parsed.strengths) ? (parsed.strengths as string[]) : [],
              weaknesses: Array.isArray(parsed.weaknesses) ? (parsed.weaknesses as string[]) : [],
              summary: typeof parsed.summary === "string" ? parsed.summary : "Site visualmente avaliado.",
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
        }
      }
    }
  } catch (err) {
    if (signal?.aborted) throw err;
    // segue para fallback
  }
  signal?.throwIfAborted();
  // 2. Fallback: Gemini Oficial
  try {
    const keys = await getAiKeys();
    const geminiKey = keys.gemini || process.env.GEMINI_API_KEY;

    if (geminiKey) {
      const { GoogleGenerativeAI } = await import("@google/generative-ai");
      const genAI = new GoogleGenerativeAI(geminiKey);
      const model = genAI.getGenerativeModel({ model: "gemini-2.5-flash" });

      const res = await model.generateContent([
        prompt,
        {
          inlineData: {
            data: screenshotBase64,
            mimeType: "image/jpeg",
          },
        },
      ]);

      const rawText = res.response.text();
      const jsonMatch = rawText.match(/\{[\s\S]*\}/);
      if (jsonMatch) {
        const parsed = JSON.parse(jsonMatch[0]);
        if (typeof parsed.score === "number" && Number.isFinite(parsed.score)) {
          const gUsage = extractGeminiUsage(res.response);
          return {
            score: Math.max(0, Math.min(100, parsed.score)),
            strengths: Array.isArray(parsed.strengths) ? parsed.strengths : [],
            weaknesses: Array.isArray(parsed.weaknesses) ? parsed.weaknesses : [],
            summary: typeof parsed.summary === "string" ? parsed.summary : "Design avaliado.",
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
      }
    }
  } catch (err: any) {
    if (signal?.aborted) throw err;
    console.warn("[qa-inspector] Vision critique fallback falhou:", err?.message);
  }

  return {
    score: 0,
    strengths: [],
    weaknesses: ["Falha na auditoria visual por IA (bridge e Gemini indisponíveis ou resposta inválida)"],
    summary: "Auditoria visual reprovada (fail-closed): provedor de visão falhou.",
  };
}

/** Alias semântico da crítica visual (aceita qaModelRef). */
export const evaluateVisualQuality = critiqueWithVision;

/**
 * Orquestrador central da Auditoria Tripla de Qualidade pós-deploy.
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

  // 1. Healthcheck HTTP
  const httpResult = await checkHttpHealth(url, signal);
  signal?.throwIfAborted();

  // 2. Sintaxe CSS do HTML publicado
  let css: { valid: boolean; errors: string[] } = { valid: false, errors: ["HTML inacessível para validação CSS"] };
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
    // mantém fail-closed
  }

  signal?.throwIfAborted();
  // 3. Geometria real em Desktop 1440x900 e Mobile 375x812
  const audits = await auditViewports(url, ["desktop", "mobile"], "mobile", signal);
  signal?.throwIfAborted();
  const desktop = audits.find((a) => a.viewport === "desktop") || failedAudit("desktop", "Inspeção Chromium indisponível ou falhou no viewport desktop.");
  const mobile = audits.find((a) => a.viewport === "mobile") || failedAudit("mobile", "Inspeção Chromium indisponível ou falhou no viewport mobile.");

  // 4. Avaliação Estética com LLM Vision
  const critiqueResult = await critiqueWithVision({
    screenshotBase64: mobile.screenshotBase64,
    leadName,
    niche,
    qaModelRef,
    signal,
  });

  const browserFailed = audits.length < 2;
  const visionFailed = critiqueResult.score <= 0;

  let finalScore = critiqueResult.score;

  if (!httpResult.ok || browserFailed || visionFailed) finalScore = 0;
  if (!css.valid) finalScore -= 40;
  if (desktop.brokenImages.length > 0) finalScore -= desktop.brokenImages.length * 15;
  if (mobile.brokenImages.length > 0) finalScore -= mobile.brokenImages.length * 15;
  if (desktop.hasHorizontalOverflow || mobile.hasHorizontalOverflow) finalScore -= 20;
  if (mobile.whatsappLinks.length === 0) finalScore -= 10;
  if (!mobile.hasH1) finalScore -= 5;
  finalScore -= Math.min(30, desktop.violations.length * 10);
  finalScore -= Math.min(30, mobile.violations.length * 10);

  if (finalScore < 0) finalScore = 0;
  if (finalScore > 100) finalScore = 100;

  // Gate de aprovação: HTTP 200, CSS válido, geometria limpa nos 2 viewports, Vision OK.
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
    ? "Inspeção de navegador headless (Chrome/Puppeteer) falhou ou está indisponível."
    : visionFailed
      ? critiqueResult.summary
      : undefined;

  return {
    passed,
    score: finalScore,
    http: httpResult,
    dom: {
      totalImages: mobile.totalImages,
      brokenImages: mobile.brokenImages,
      whatsappLinks: mobile.whatsappLinks,
      hasHorizontalOverflow: mobile.hasHorizontalOverflow,
      title: mobile.title,
      hasH1: mobile.hasH1,
    },
    geometry: { desktop, mobile },
    css,
    critique: critiqueResult,
    screenshotBase64: mobile.screenshotBase64,
    ...(errorMessage ? { error: errorMessage } : {}),
  };
}
