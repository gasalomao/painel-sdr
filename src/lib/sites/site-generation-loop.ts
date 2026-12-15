import * as fsSync from "node:fs";
import * as fs from "node:fs/promises";
import * as http from "node:http";
import * as path from "node:path";
import postcss from "postcss";
import {
  runOpenCodeHeadless,
  type OpenCodeRunOptions,
  type OpenCodeRunResult,
  type OpenCodeTokenUsage,
  type SiteBuildStage,
} from "./opencode-runner";
import {
  detectImpeccableAntiPatterns,
  validateHtmlCss,
  type ImpeccableDetectResult,
} from "./impeccable-detector";
import {
  auditSingleViewportOnPage,
  buildQaReportFromAudits,
  closeBrowserWithTimeout,
  critiqueWithVision,
  failedAudit,
  getBrowserMaxConcurrency,
  inspectLocalHtmlGeometry,
  launchHardenedChromium,
  withBrowserSemaphore,
  type GeometryViolation,
  type HardenedChromiumLaunchResult,
  type QaBrowserLike,
  type QaPageLike,
  type QaViewport,
  type TripleQAReport,
  type ViewportAudit,
  type VisionCritiqueResult,
} from "./qa-inspector";
import {
  buildQualityCorrectionPrompt,
  scanHtmlStatic,
  type QualityViolation,
} from "./site-quality-gate";

export { getBrowserMaxConcurrency, withBrowserSemaphore };

export const DEFAULT_LOCAL_QA_MAX_LOOPS = 2;
export const DEFAULT_LOCAL_BUILD_TIMEOUT_MS = 480_000;
export const DEFAULT_LOCAL_REPAIR_TIMEOUT_MS = 360_000;

export interface GenerateSiteOptions {
  /** Bridge interno OpenAI-compatible para o OpenCode CLI. */
  bridge?: OpenCodeRunOptions["bridge"];
  /** Exige ativação da skill impeccable no build (default false). */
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
  /** Tentativas extras de correção cirúrgica. Default: 2 (env SITE_QA_MAX_LOOPS). */
  maxLoops?: number;
  /** Timeout genérico opcional (sobrescreve build e repair quando informado). */
  timeoutMs?: number;
  /** Timeout dedicado do build (default: OPENCODE_BUILD_TIMEOUT_MS || 480_000). */
  buildTimeoutMs?: number;
  /** Timeout dedicado do repair cirúrgico (default: OPENCODE_REPAIR_TIMEOUT_MS || 360_000). */
  repairTimeoutMs?: number;
  /** Modelo usado na crítica visual local (Desktop + Mobile). */
  qaModelRef?: string;
  /** Ativa crítica visual local (Desktop + Mobile) 1× antes do deploy. Default: false (opt-in explícito). */
  enableVisionCritique?: boolean;
  /** Sessão Chromium customizada (útil para testes). */
  browserSession?: QaBrowserSession;
  /** Sinal de abortamento externo para interromper OpenCode e encerrar o loop imediatamente. */
  signal?: AbortSignal;
  onLog?: (line: string) => void;
}

export type GenerateSiteWithAutoCorrectionOptions = GenerateSiteOptions;

export interface SiteQualityEvaluation {
  violations: QualityViolation[];
  detector: ImpeccableDetectResult;
  cssValid: boolean;
  cssErrors?: string[];
  geometryPassed: boolean;
  audits?: ViewportAudit[];
}

export interface GenerateSiteResult {
  success: boolean;
  /** Total de execuções do OpenCode (1 geração + N correções). */
  attempts: number;
  violations: QualityViolation[];
  detector?: ImpeccableDetectResult;
  run: OpenCodeRunResult;
  usage?: OpenCodeTokenUsage & { model?: string };
  /** Crítica visual local (Desktop + Mobile) quando habilitada. */
  visionCritique?: VisionCritiqueResult;
  /** Relatório consolidado do QA local pré-deploy (evita duplicar Puppeteer pós-deploy). */
  localQaReport?: TripleQAReport;
  /** True quando houve rollback para o melhor snapshot por regressão ou estagnação. */
  rolledBack?: boolean;
  /** True quando `index.html` permanece íntegro no disco (mesmo se um repair falhar/expirar). */
  hasValidHtml?: boolean;
  /** Mensagem do último repair que falhou ou expirou após o build inicial. */
  lastRepairError?: string;
}

export type QaBrowserPage = QaPageLike;
export type QaBrowserInstance = QaBrowserLike;

export interface QaBrowserSession {
  auditLocalHtml(
    htmlPath: string,
    opts?: { captureScreenshots?: boolean; signal?: AbortSignal }
  ): Promise<ViewportAudit[]>;
  close(): Promise<void>;
  getLaunchCount(): number;
}

export interface EvaluateSiteQualityOptions {
  buildStage?: SiteBuildStage;
  browserSession?: QaBrowserSession;
  requireMapLinks?: boolean;
  captureScreenshots?: boolean;
  runFirstViewport?: boolean;
  signal?: AbortSignal;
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

function parsePositiveIntEnv(raw: string | undefined, fallback: number): number {
  const parsed = Number.parseInt(raw || "", 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

export function resolveLocalQaTimeouts(opts?: {
  timeoutMs?: number;
  buildTimeoutMs?: number;
  repairTimeoutMs?: number;
}): { buildTimeoutMs: number; repairTimeoutMs: number } {
  const buildTimeoutMs =
    opts?.buildTimeoutMs ??
    opts?.timeoutMs ??
    parsePositiveIntEnv(process.env.OPENCODE_BUILD_TIMEOUT_MS, DEFAULT_LOCAL_BUILD_TIMEOUT_MS);
  const repairTimeoutMs =
    opts?.repairTimeoutMs ??
    opts?.timeoutMs ??
    parsePositiveIntEnv(process.env.OPENCODE_REPAIR_TIMEOUT_MS, DEFAULT_LOCAL_REPAIR_TIMEOUT_MS);
  return { buildTimeoutMs, repairTimeoutMs };
}

/**
 * Calcula peso agregado das violações para detectar regressão ou estagnação entre repairs.
 */
export function computeViolationWeight(violations: QualityViolation[]): number {
  let total = 0;
  for (const v of violations) {
    const code = v.code || "";
    if (code === "css-invalid" || code === "missing-index-html") {
      total += 50;
    } else if (
      code.endsWith("-js-runtime-error") ||
      code.endsWith("-stuck-invisible-content") ||
      code.endsWith("-broken-images") ||
      code.endsWith("-missing-hero-or-cta") ||
      code.endsWith("-horizontal-overflow") ||
      code.endsWith("-qa-browser-failed")
    ) {
      total += 10;
    } else if (code === "impeccable-detector") {
      const countMatch = v.message.match(/(\d+)\s+(?:anti-pattern|bloqueante)/i);
      const count = countMatch ? Math.max(1, Number.parseInt(countMatch[1], 10)) : 1;
      total += 5 + Math.min(15, count * 2);
    } else if (
      code === "banned-font" ||
      code === "universal-padding" ||
      code === "missing-real-photos" ||
      code === "missing-noindex" ||
      code === "unlocked-preview-form" ||
      code === "preview-pricing-leak" ||
      code === "missing-map-links" ||
      code === "missing-interactive-modules" ||
      code === "missing-reduced-motion" ||
      code === "missing-motion"
    ) {
      total += 4;
    } else if (code === "impeccable-skill-not-activated") {
      total += 2;
    } else {
      total += 3;
    }
  }
  return total;
}

function violationSignature(violations: QualityViolation[]): string {
  return Array.from(new Set(violations.map((v) => v.code)))
    .sort()
    .join("|");
}

/**
 * Cria uma sessão reutilizável de Chromium hardened (`puppeteer-core` puro, sem StealthPlugin,
 * 1 única instância por loop QA) protegida pelo semáforo global `withBrowserSemaphore`.
 */
export function createQaBrowserSession(
  launchBrowser?: () => Promise<QaBrowserInstance | null>
): QaBrowserSession {
  const isCustomLauncher = typeof launchBrowser === "function";
  let hardenedHandle: HardenedChromiumLaunchResult | null = null;
  let browser: QaBrowserInstance | null = null;
  let page: QaBrowserPage | null = null;
  let launchCount = 0;

  const ensurePage = async (signal?: AbortSignal): Promise<QaBrowserPage | null> => {
    signal?.throwIfAborted();
    if (!browser) {
      if (isCustomLauncher) {
        browser = await launchBrowser();
        if (!browser) return null;
      } else {
        hardenedHandle = await launchHardenedChromium({ signal });
        browser = hardenedHandle.browser;
      }
      launchCount += 1;
    }
    if (!page) {
      page = await browser.newPage();
      page.setDefaultTimeout?.(25_000);
    }
    return page;
  };

  const resetInstance = async () => {
    if (page) {
      await page.close().catch(() => {});
      page = null;
    }
    if (hardenedHandle) {
      await hardenedHandle.close().catch(() => {});
      hardenedHandle = null;
      browser = null;
    } else if (browser) {
      await closeBrowserWithTimeout(browser, 5_000);
      browser = null;
    }
  };

  return {
    getLaunchCount: () => launchCount,
    async auditLocalHtml(
      htmlPath: string,
      opts?: { captureScreenshots?: boolean; signal?: AbortSignal }
    ): Promise<ViewportAudit[]> {
      opts?.signal?.throwIfAborted();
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
        if (!port) {
          return [
            failedAudit("desktop", "Servidor HTTP local não atribuiu porta."),
            failedAudit("mobile", "Servidor HTTP local não atribuiu porta."),
          ];
        }
        const targetUrl = `http://127.0.0.1:${port}/${encodeURIComponent(entryName)}`;

        return await withBrowserSemaphore(async () => {
          try {
            const activePage = await ensurePage(opts?.signal);
            if (!activePage) {
              // Launcher customizado retornando null em testes offline mantém []
              return [];
            }

            const audits: ViewportAudit[] = [];
            for (const viewport of ["desktop", "mobile"] as QaViewport[]) {
              opts?.signal?.throwIfAborted();
              const audit = await auditSingleViewportOnPage(activePage, targetUrl, viewport, {
                captureScreenshot: opts?.captureScreenshots === true,
                signal: opts?.signal,
              });
              audits.push(audit);
            }
            await activePage
              .goto("about:blank", { waitUntil: "domcontentloaded", timeout: 5_000 })
              .catch(() => {});
            return audits;
          } catch (err) {
            await resetInstance();
            if (opts?.signal?.aborted) {
              throw err;
            }
            const reason =
              err instanceof Error ? err.message : typeof err === "string" ? err : "Falha no Chromium local";
            return [
              failedAudit("desktop", `Falha na inspeção Chromium local (desktop): ${reason}`),
              failedAudit("mobile", `Falha na inspeção Chromium local (mobile): ${reason}`),
            ];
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
 * Gera um `DESIGN.md` leve resumindo os tokens reais (`:root` CSS custom properties),
 * fontes carregadas e estrutura de seções do `index.html` aprovado (para futuras edições pós-venda).
 */
export function generateApprovedDesignMdFromHtml(
  html: string,
  opts?: { leadName?: string; niche?: string }
): string {
  const css = Array.from(html.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/gi))
    .map((m) => m[1])
    .join("\n");

  const rootTokens: Array<[string, string]> = [];
  const declaredFonts = new Set<string>();

  try {
    const root = postcss.parse(css);
    root.walkRules((rule) => {
      const isRoot = /:root\b/i.test(rule.selector);
      rule.walkDecls((decl) => {
        if (isRoot && decl.prop.startsWith("--") && rootTokens.length < 40) {
          rootTokens.push([decl.prop, decl.value.trim()]);
        }
        if (decl.prop.toLowerCase() === "font-family") {
          const primary = decl.value.split(",")[0]?.replace(/^["']+|["']+$/g, "").trim();
          if (primary && !/^var\(/i.test(primary)) {
            declaredFonts.add(primary);
          }
        }
      });
    });
  } catch {
    // fallback silencioso caso CSS esteja vazio
  }

  const fontLinks = Array.from(
    html.matchAll(/<link\b[^>]*href=["'](https:\/\/fonts\.googleapis\.com\/[^"']+)["'][^>]*>/gi)
  ).map((m) => m[1]);

  const h1Match = html.match(/<h1\b[^>]*>([\s\S]*?)<\/h1>/i)?.[1]?.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
  const sectionIds = Array.from(html.matchAll(/<section\b[^>]*\bid=["']([^"']+)["']/gi)).map((m) => m[1]);

  const title = opts?.leadName ? `DESIGN.md — ${opts.leadName}` : "DESIGN.md — Sistema Visual Aprovado";
  const lines: string[] = [
    `# ${title}`,
    "",
    "> Gerado automaticamente após aprovação do QA V3 a partir dos tokens reais do `index.html`.",
    "> Use este documento como autoridade visual em edições pós-venda para preservar a identidade aprovada.",
    "",
  ];

  if (opts?.niche) {
    lines.push(`- **Nicho:** ${opts.niche}`);
  }
  if (h1Match) {
    lines.push(`- **Headline principal (H1):** ${h1Match.slice(0, 140)}`);
  }
  if (sectionIds.length > 0) {
    lines.push(`- **Seções principais:** ${sectionIds.slice(0, 12).join(", ")}`);
  }

  lines.push("", "## Tipografia");
  if (declaredFonts.size > 0) {
    for (const font of declaredFonts) {
      lines.push(`- \`${font}\``);
    }
  } else {
    lines.push("- Tipografia herdada das variáveis CSS abaixo.");
  }
  if (fontLinks.length > 0) {
    lines.push("", "### Fontes importadas");
    for (const link of Array.from(new Set(fontLinks))) {
      lines.push(`- ${link}`);
    }
  }

  lines.push("", "## Tokens CSS (`:root`)");
  if (rootTokens.length > 0) {
    lines.push("```css", ":root {");
    for (const [k, v] of rootTokens) {
      lines.push(`  ${k}: ${v};`);
    }
    lines.push("}", "```");
  } else {
    lines.push("- Sem variáveis `:root` explícitas no bloco `<style>`.");
  }

  lines.push("");
  return lines.join("\n");
}

/**
 * Pós-aprovação: se o workspace ainda não tiver `DESIGN.md`, grava um `DESIGN.md` leve
 * resumindo os tokens e fontes reais do `index.html` aprovado.
 */
export async function writeApprovedDesignMdIfMissing(
  workspaceDir: string,
  opts?: { leadName?: string; niche?: string }
): Promise<boolean> {
  const designMdPath = path.join(workspaceDir, "DESIGN.md");
  const alreadyExists = await fs
    .stat(designMdPath)
    .then((s) => s.isFile() && s.size > 0)
    .catch(() => false);
  if (alreadyExists) return false;

  const htmlPath = path.join(workspaceDir, "index.html");
  const html = await fs.readFile(htmlPath, "utf-8").catch(() => null);
  if (!html) return false;

  const content = generateApprovedDesignMdFromHtml(html, opts);
  await fs.writeFile(designMdPath, content, "utf-8");
  return true;
}

/**
 * Camadas 1 + 2 + 3 sobre o index.html local (antes de qualquer deploy):
 * detector oficial (`--json`), scanner estático e geometria real em Chromium hardened
 * (Desktop 1440×900 + Mobile 390×844) protegido pelo semáforo global.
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
        advisoryIssues: 0,
        issues: ["missing-index-html"],
        findings: [
          {
            rule: "missing-index-html",
            severity: "error",
            selector: htmlPath,
            message: "index.html ausente",
            advisory: false,
          },
        ],
        rawOutput: "index.html ausente",
      },
      cssValid: false,
      cssErrors: ["index.html ausente"],
      geometryPassed: false,
      audits: [],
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

  const detector: ImpeccableDetectResult = await detectImpeccableAntiPatterns(htmlPath).catch(
    (err: unknown): ImpeccableDetectResult => ({
      clean: true,
      issuesCount: 0,
      blockingIssues: 0,
      advisoryIssues: 0,
      issues: [],
      findings: [],
      rawOutput: err instanceof Error ? err.message : "detector telemetry error",
    })
  );

  const cssValidation = validateHtmlCss(html);
  const staticViolations = scanHtmlStatic(html, {
    requirePhotos: photosCount > 0,
    availablePhotosCount: photosCount,
    logoFileName,
    buildStage: options.buildStage ?? "preview",
    requireInteractiveModules: true,
    requireMapLinks,
    extraSources,
  });

  // Note: `inspectLocalHtmlGeometry` -> `auditViewports` já adquire `withBrowserSemaphore` (sem deadlock!).
  const audits = options.browserSession
    ? await options.browserSession.auditLocalHtml(htmlPath, {
        captureScreenshots: options.captureScreenshots,
        signal: options.signal,
      })
    : await inspectLocalHtmlGeometry(htmlPath, options.signal, {
        captureScreenshots: options.captureScreenshots,
      });

  const geometryViolations: QualityViolation[] = audits.flatMap((audit: ViewportAudit) =>
    audit.violations.map((violation: GeometryViolation) => ({
      code: `geometry-${audit.viewport}-${violation.code}`,
      message: `[${audit.viewport}] ${violation.message}`,
    }))
  );

  return {
    violations: [...staticViolations, ...geometryViolations],
    detector,
    cssValid: cssValidation.valid,
    cssErrors: cssValidation.errors,
    geometryPassed: geometryViolations.length === 0,
    audits,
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

function buildLocalReportFromEvaluation(
  evaluation: SiteQualityEvaluation,
  critique?: VisionCritiqueResult
): TripleQAReport {
  const desktop =
    evaluation.audits?.find((a) => a.viewport === "desktop") ?? {
      viewport: "desktop" as const,
      ok: evaluation.geometryPassed,
      violations: [],
      totalImages: 0,
      brokenImages: [],
      whatsappLinks: [],
      hasHorizontalOverflow: false,
      title: "",
      hasH1: true,
      keyframes: 0,
    };
  const mobile =
    evaluation.audits?.find((a) => a.viewport === "mobile") ?? {
      viewport: "mobile" as const,
      ok: evaluation.geometryPassed,
      violations: [],
      totalImages: 0,
      brokenImages: [],
      whatsappLinks: [],
      hasHorizontalOverflow: false,
      title: "",
      hasH1: true,
      keyframes: 0,
    };

  const effectiveCritique: VisionCritiqueResult = critique ?? {
    score: evaluation.violations.length === 0 ? 90 : 0,
    strengths:
      evaluation.violations.length === 0
        ? ["Site gerado com Impeccable e aprovado no check físico (HTML/CSS/Desktop/Mobile)."]
        : [],
    weaknesses: evaluation.violations.map((v) => `[${v.code}] ${v.message}`).slice(0, 5),
    summary:
      evaluation.violations.length === 0
        ? "Aprovado no check físico (HTML/CSS/Desktop/Mobile) + Impeccable."
        : "Site reprovado no check físico (HTML/CSS/Desktop/Mobile).",
  };

  return buildQaReportFromAudits({
    http: { status: 200, responseTimeMs: 0, ok: true },
    css: { valid: evaluation.cssValid, errors: evaluation.cssErrors ?? [] },
    desktop,
    mobile,
    critique: effectiveCritique,
    browserFailed:
      desktop.violations.some((v) => v.code === "qa-browser-failed") ||
      mobile.violations.some((v) => v.code === "qa-browser-failed"),
  });
}

function buildVisionViolation(critique: VisionCritiqueResult): QualityViolation {
  const details = [
    `Nota visual ${critique.score}/100 (< 75)`,
    typeof critique.designSpecificityScore === "number"
      ? `Especificidade de design: ${critique.designSpecificityScore}/100 (${critique.designSpecificityVerdict || "avaliado"})`
      : null,
    critique.summary,
    ...(critique.weaknesses || []).slice(0, 4),
  ]
    .filter(Boolean)
    .join(" | ");
  return {
    code: "vision-critique",
    message: details,
  };
}

async function hasValidHtmlOnDisk(htmlPath: string): Promise<boolean> {
  try {
    const content = await fs.readFile(htmlPath, "utf-8");
    const trimmed = content.trim();
    // Exige abertura E fechamento (</html> ou </body>) para não aceitar HTML truncado por timeout.
    return (
      trimmed.length > 0 &&
      /<(?:!doctype\s+html|html\b|body\b)/i.test(trimmed) &&
      /<\/(?:html|body)\s*>/i.test(trimmed)
    );
  } catch {
    return false;
  }
}

/**
 * Gera o site e, se o gate local reprovar, executa até `maxLoops` (padrão 2) reparos cirúrgicos
 * com proteção anti-regressão/estagnação via snapshot `index.html.prev` + rollback,
 * crítica visual local 1× (Desktop + Mobile, opt-in) antes do deploy e geração pós-aprovação de `DESIGN.md`.
 */
export async function generateSiteWithAutoCorrection(
  opts: GenerateSiteOptions
): Promise<GenerateSiteResult> {
  const envLoops = Number.parseInt(process.env.SITE_QA_MAX_LOOPS || "", 10);
  const maxLoops = Math.max(
    0,
    opts.maxLoops ?? (Number.isFinite(envLoops) && envLoops >= 0 ? envLoops : DEFAULT_LOCAL_QA_MAX_LOOPS)
  );
  const buildStage = opts.buildStage ?? "preview";
  const shouldRunVision = opts.enableVisionCritique === true;
  const requireSkillActivation = opts.requireSkillActivation === true;
  const { buildTimeoutMs, repairTimeoutMs } = resolveLocalQaTimeouts({
    timeoutMs: opts.timeoutMs,
    buildTimeoutMs: opts.buildTimeoutMs,
    repairTimeoutMs: opts.repairTimeoutMs,
  });

  const htmlPath = path.join(opts.workspaceDir, "index.html");
  const snapshotPath = path.join(opts.workspaceDir, "index.html.prev");

  if (opts.signal?.aborted) {
    return {
      success: false,
      attempts: 0,
      violations: [],
      run: makeAbortedOpenCodeRun(opts.signal.reason),
      hasValidHtml: await hasValidHtmlOnDisk(htmlPath),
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
      timeoutMs: mode === "repair" ? repairTimeoutMs : buildTimeoutMs,
      additionalPrompt,
      bridge: opts.bridge,
      signal: opts.signal,
      onLog: opts.onLog,
    });

  let attempts = 1;
  const buildRun = await runOnce("build");
  let run = buildRun;
  accumulateUsage(buildRun);
  let everSkillActivated = buildRun.skillActivated === true;
  if (buildRun.skillActivated === false) {
    opts.onLog?.(
      "[Quality Gate] ℹ️ Skill impeccable não reportada via tool-calling no build (seguindo sem bloqueio)."
    );
  }

  if (opts.signal?.aborted || !buildRun.success) {
    return {
      success: false,
      attempts,
      violations: [],
      run: opts.signal?.aborted && buildRun.success ? makeAbortedOpenCodeRun(opts.signal.reason) : buildRun,
      usage: totalUsage.totalTokens > 0 ? totalUsage : undefined,
      hasValidHtml: await hasValidHtmlOnDisk(htmlPath),
    };
  }

  const skillNotActivatedViolation: QualityViolation = {
    code: "impeccable-skill-not-activated",
    message:
      'O agente não ativou a skill `impeccable` durante a geração. Ative-a com skill({ name: "impeccable" }) (ou /impeccable), siga seu craft floor e aplique-o ao index.html existente.',
  };

  const withSkillViolationIfMissing = (evalResult: SiteQualityEvaluation): SiteQualityEvaluation => {
    if (everSkillActivated || !requireSkillActivation) {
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

  const ownsSession = !opts.browserSession;
  const browserSession = opts.browserSession ?? createQaBrowserSession();

  let visionCritique: VisionCritiqueResult | undefined;
  let rolledBack = false;
  let lastRepairError: string | undefined;

  const maybeEvaluateLocalVision = async (
    evalResult: SiteQualityEvaluation
  ): Promise<SiteQualityEvaluation> => {
    if (!shouldRunVision || evalResult.violations.length > 0) return evalResult;
    const desktopShot = evalResult.audits?.find((a) => a.viewport === "desktop")?.screenshotBase64;
    const mobileShot = evalResult.audits?.find((a) => a.viewport === "mobile")?.screenshotBase64;
    if (!desktopShot && !mobileShot) return evalResult;

    opts.onLog?.("[Quality Gate] 👁️ Executando crítica visual local (Desktop 1440×900 + Mobile 390×844)...");
    const critique = await critiqueWithVision({
      desktopScreenshotBase64: desktopShot,
      mobileScreenshotBase64: mobileShot,
      leadName: opts.leadName,
      niche: opts.niche,
      qaModelRef: opts.qaModelRef,
      signal: opts.signal,
    });
    visionCritique = critique;

    if (critique.infraDegraded) {
      opts.onLog?.(
        `[Quality Gate] ⚠️ Vision API degradada por infraestrutura (${critique.infraError || "429/503/timeout"}) — seguindo sem disparar reparo cego.`
      );
      return evalResult;
    }

    if (critique.score < 75) {
      return {
        ...evalResult,
        violations: [...evalResult.violations, buildVisionViolation(critique)],
      };
    }

    return evalResult;
  };

  try {
    if (opts.signal?.aborted) {
      return {
        success: false,
        attempts,
        violations: [],
        run: makeAbortedOpenCodeRun(opts.signal.reason),
        usage: totalUsage.totalTokens > 0 ? totalUsage : undefined,
        hasValidHtml: await hasValidHtmlOnDisk(htmlPath),
      };
    }

    let evaluation = withSkillViolationIfMissing(
      await evaluateSiteQuality(opts.workspaceDir, {
        buildStage,
        browserSession,
        captureScreenshots: shouldRunVision,
        signal: opts.signal,
      })
    );
    evaluation = await maybeEvaluateLocalVision(evaluation);

    let bestHtml = await fs.readFile(htmlPath, "utf-8").catch(() => null);
    let bestEvaluation = evaluation;
    let bestWeight = computeViolationWeight(evaluation.violations);

    let repairCount = 0;
    while (evaluation.violations.length > 0 && repairCount < maxLoops) {
      if (opts.signal?.aborted) {
        return {
          success: false,
          attempts,
          violations: evaluation.violations,
          detector: evaluation.detector,
          run: makeAbortedOpenCodeRun(opts.signal.reason),
          usage: totalUsage.totalTokens > 0 ? totalUsage : undefined,
          ...(visionCritique ? { visionCritique } : {}),
          hasValidHtml: await hasValidHtmlOnDisk(htmlPath),
          ...(lastRepairError ? { lastRepairError } : {}),
        };
      }

      repairCount += 1;
      const prevHtml = await fs.readFile(htmlPath, "utf-8").catch(() => bestHtml);
      if (prevHtml !== null) {
        await fs.writeFile(snapshotPath, prevHtml, "utf-8").catch(() => {});
      }
      const prevWeight = computeViolationWeight(evaluation.violations);
      const prevSig = violationSignature(evaluation.violations);

      opts.onLog?.(
        `[Quality Gate] 🔧 Reparo cirúrgico ${repairCount}/${maxLoops} — ${evaluation.violations.length} violação(ões) (peso ${prevWeight}): ${evaluation.violations.map((v) => v.code).join(", ")}`
      );

      // Nunca forçar nextMode="build" por falso negativo de skillActivated — sempre repair cirúrgico!
      const repairRun = await runOnce(
        "repair",
        buildQualityCorrectionPrompt(evaluation.violations, repairCount, maxLoops)
      );
      run = repairRun;
      accumulateUsage(repairRun);
      everSkillActivated = everSkillActivated || repairRun.skillActivated === true;
      attempts += 1;
      if (repairRun.skillActivated === false) {
        opts.onLog?.(
          "[Quality Gate] ℹ️ Skill impeccable não reportada via tool-calling no repair (seguindo sem bloqueio)."
        );
      }

      if (opts.signal?.aborted || !repairRun.success) {
        if (!repairRun.success) {
          lastRepairError = repairRun.error || "Repair do OpenCode falhou ou excedeu timeout.";
          if (bestHtml !== null) {
            await fs.writeFile(htmlPath, bestHtml, "utf-8").catch(() => {});
            evaluation = bestEvaluation;
            rolledBack = true;
            opts.onLog?.(
              `[Quality Gate] ↩️ Repair falhou/expirou (${lastRepairError}). Melhor index.html restaurado no disco.`
            );
          }
        }
        break;
      }

      let nextEval = withSkillViolationIfMissing(
        await evaluateSiteQuality(opts.workspaceDir, {
          buildStage,
          browserSession,
          captureScreenshots: shouldRunVision,
          signal: opts.signal,
        })
      );
      nextEval = await maybeEvaluateLocalVision(nextEval);

      const nextWeight = computeViolationWeight(nextEval.violations);
      const nextSig = violationSignature(nextEval.violations);

      const isRegression = nextWeight > bestWeight;
      const isStagnation =
        nextEval.violations.length > 0 &&
        nextWeight >= prevWeight &&
        nextEval.violations.length >= evaluation.violations.length &&
        nextSig === prevSig;

      if (isRegression || isStagnation) {
        if (bestHtml !== null) {
          await fs.writeFile(htmlPath, bestHtml, "utf-8").catch(() => {});
        }
        evaluation = bestEvaluation;
        rolledBack = true;
        opts.onLog?.(
          `[Quality Gate] ↩️ Rollback aplicado (${isRegression ? "regressão" : "estagnação"}: peso ${prevWeight} → ${nextWeight}). Melhor snapshot restaurado e loop encerrado.`
        );
        break;
      }

      evaluation = nextEval;
      if (nextWeight < bestWeight) {
        bestWeight = nextWeight;
        bestEvaluation = nextEval;
        bestHtml = await fs.readFile(htmlPath, "utf-8").catch(() => bestHtml);
      }
    }

    const diskHtmlValid = await hasValidHtmlOnDisk(htmlPath);

    if (opts.signal?.aborted) {
      return {
        success: false,
        attempts,
        violations: evaluation.violations,
        detector: evaluation.detector,
        run: run.success ? makeAbortedOpenCodeRun(opts.signal.reason) : run,
        usage: totalUsage.totalTokens > 0 ? totalUsage : undefined,
        ...(visionCritique ? { visionCritique } : {}),
        ...(rolledBack ? { rolledBack } : {}),
        hasValidHtml: diskHtmlValid,
        ...(lastRepairError ? { lastRepairError } : {}),
      };
    }

    const passed = evaluation.violations.length === 0;
    if (passed) {
      await writeApprovedDesignMdIfMissing(opts.workspaceDir, {
        leadName: opts.leadName,
        niche: opts.niche,
      }).catch(() => false);
      opts.onLog?.(
        `[Quality Gate] ✅ Aprovado em ${attempts} execução(ões): check físico Desktop/Mobile${visionCritique ? (visionCritique.infraDegraded ? " (Vision degradada por infra)" : ` e Vision ${visionCritique.score}/100`) : ""} OK.`
      );
    } else {
      opts.onLog?.(
        `[Quality Gate] ❌ Reprovado após ${attempts} execução(ões): ${evaluation.violations.map((v) => `[${v.code}] ${v.message}`).join(" | ")}`
      );
    }

    const localQaReport = buildLocalReportFromEvaluation(evaluation, visionCritique);
    const effectiveRun =
      !run.success && buildRun.success && diskHtmlValid
        ? buildRun
        : run;

    return {
      success: passed,
      attempts,
      violations: evaluation.violations,
      detector: evaluation.detector,
      run: effectiveRun,
      usage: totalUsage.totalTokens > 0 ? totalUsage : undefined,
      ...(visionCritique ? { visionCritique } : {}),
      localQaReport,
      ...(rolledBack ? { rolledBack } : {}),
      hasValidHtml: diskHtmlValid,
      ...(lastRepairError ? { lastRepairError } : {}),
    };
  } finally {
    await fs.rm(snapshotPath, { force: true }).catch(() => {});
    if (ownsSession) {
      await browserSession.close();
    }
  }
}

export interface CorrectSiteQualityOptions {
  bridge?: OpenCodeRunOptions["bridge"];
  requireSkillActivation?: boolean;
  workspaceDir: string;
  leadName?: string;
  niche?: string;
  buildStage?: SiteBuildStage;
  /** Defeitos exatos vindos do QA ou Vision para orientar o reparo antes de descartar o HTML. */
  defects?: Array<string | QualityViolation>;
  browserSession?: QaBrowserSession;
  maxLoops?: number;
  timeoutMs?: number;
  qaModelRef?: string;
  enableVisionCritique?: boolean;
  signal?: AbortSignal;
  onLog?: (line: string) => void;
}

/**
 * Códigos operacionais/transitórios (smoke HTTP, falha de provider/OpenCode, repair abortado) não descrevem
 * defeitos no HTML; repassá-los ao reparo dispararia um OpenCode repair inútil (até 360s) em HTML limpo.
 */
const NON_HTML_DEFECT_CODES = new Set(["qa-smoke", "opencode", "repair-failed"]);

function normalizeExternalDefects(defects?: Array<string | QualityViolation>): QualityViolation[] {
  if (!Array.isArray(defects) || defects.length === 0) return [];
  const normalized: QualityViolation[] = [];
  for (const item of defects) {
    if (typeof item === "string") {
      const trimmed = item.trim();
      if (trimmed) {
        const coded = trimmed.match(/^\[([a-z0-9_-]+)\]\s*(.+)$/i);
        if (coded && coded[1] && coded[2]?.trim()) {
          if (NON_HTML_DEFECT_CODES.has(coded[1].toLowerCase())) continue;
          normalized.push({ code: coded[1], message: coded[2].trim() });
        } else {
          normalized.push({ code: "qa-vision-defect", message: trimmed });
        }
      }
    } else if (item && typeof item.code === "string" && typeof item.message === "string") {
      if (NON_HTML_DEFECT_CODES.has(item.code.toLowerCase())) continue;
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
 * Corrige um site JÁ EXISTENTE no workspace até o gate passar (com snapshot/rollback anti-regressão).
 */
export async function correctSiteQuality(opts: CorrectSiteQualityOptions): Promise<{
  success: boolean;
  attempts: number;
  violations: QualityViolation[];
  detector?: ImpeccableDetectResult;
  run?: OpenCodeRunResult;
  usage?: OpenCodeTokenUsage & { model?: string };
  visionCritique?: VisionCritiqueResult;
  localQaReport?: TripleQAReport;
  rolledBack?: boolean;
  hasValidHtml: boolean;
  lastRepairError?: string;
}> {
  const envLoops = Number.parseInt(process.env.SITE_QA_MAX_LOOPS || "", 10);
  const maxLoops = Math.max(
    1,
    opts.maxLoops ?? (Number.isFinite(envLoops) && envLoops >= 1 ? envLoops : DEFAULT_LOCAL_QA_MAX_LOOPS)
  );
  const buildStage = opts.buildStage ?? "preview";
  const shouldRunVision = opts.enableVisionCritique === true;
  const { repairTimeoutMs } = resolveLocalQaTimeouts({ timeoutMs: opts.timeoutMs });
  const externalDefects = normalizeExternalDefects(opts.defects);
  const htmlPath = path.join(opts.workspaceDir, "index.html");

  if (opts.signal?.aborted) {
    return {
      success: false,
      attempts: 0,
      violations: externalDefects,
      run: makeAbortedOpenCodeRun(opts.signal.reason),
      hasValidHtml: await hasValidHtmlOnDisk(htmlPath),
    };
  }

  const totalUsage: OpenCodeTokenUsage & { model?: string } = {
    promptTokens: 0,
    completionTokens: 0,
    totalTokens: 0,
    cachedTokens: 0,
    costUsd: 0,
  };

  const snapshotPath = path.join(opts.workspaceDir, "index.html.prev");
  const ownsSession = !opts.browserSession;
  const browserSession = opts.browserSession ?? createQaBrowserSession();

  let visionCritique: VisionCritiqueResult | undefined;
  let rolledBack = false;
  let lastRepairError: string | undefined;

  try {
    let evaluation = await evaluateSiteQuality(opts.workspaceDir, {
      buildStage,
      browserSession,
      captureScreenshots: shouldRunVision,
      signal: opts.signal,
    });
    let activeViolations = mergeViolations(evaluation.violations, externalDefects);

    let bestHtml = await fs.readFile(htmlPath, "utf-8").catch(() => null);
    let bestViolations = activeViolations;
    let bestEvaluation = evaluation;
    let bestWeight = computeViolationWeight(activeViolations);

    let attempts = 0;
    let run: OpenCodeRunResult | undefined;

    while (activeViolations.length > 0 && attempts < maxLoops) {
      if (opts.signal?.aborted) break;
      attempts += 1;

      const prevHtml = await fs.readFile(htmlPath, "utf-8").catch(() => bestHtml);
      if (prevHtml !== null) {
        await fs.writeFile(snapshotPath, prevHtml, "utf-8").catch(() => {});
      }
      const prevWeight = computeViolationWeight(activeViolations);
      const prevSig = violationSignature(activeViolations);

      opts.onLog?.(
        `[Quality Gate] 🔧 Correção ${attempts}/${maxLoops} — ${activeViolations.length} violação(ões) (peso ${prevWeight}): ${activeViolations.map((v) => v.code).join(", ")}`
      );

      const repairPrompt = buildQualityCorrectionPrompt(activeViolations, attempts, maxLoops);

      run = await runOpenCodeHeadless({
        workspaceDir: opts.workspaceDir,
        leadName: opts.leadName,
        niche: opts.niche,
        mode: "repair",
        buildStage,
        timeoutMs: repairTimeoutMs,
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

      if (opts.signal?.aborted || !run.success) {
        if (!run.success) {
          lastRepairError = run.error || "Repair do OpenCode falhou ou excedeu timeout.";
          if (bestHtml !== null) {
            await fs.writeFile(htmlPath, bestHtml, "utf-8").catch(() => {});
            evaluation = bestEvaluation;
            activeViolations = bestViolations;
            rolledBack = true;
          }
        }
        break;
      }

      const nextEval = await evaluateSiteQuality(opts.workspaceDir, {
        buildStage,
        browserSession,
        captureScreenshots: shouldRunVision,
        signal: opts.signal,
      });
      const nextViolations = nextEval.violations;
      const nextWeight = computeViolationWeight(nextViolations);
      const nextSig = violationSignature(nextViolations);

      const isRegression = nextWeight > bestWeight;
      const isStagnation =
        nextViolations.length > 0 &&
        nextWeight >= prevWeight &&
        nextViolations.length >= activeViolations.length &&
        nextSig === prevSig;

      if (isRegression || isStagnation) {
        if (bestHtml !== null) {
          await fs.writeFile(htmlPath, bestHtml, "utf-8").catch(() => {});
        }
        evaluation = bestEvaluation;
        activeViolations = bestViolations;
        rolledBack = true;
        opts.onLog?.(
          `[Quality Gate] ↩️ Rollback na correção (${isRegression ? "regressão" : "estagnação"}: peso ${prevWeight} → ${nextWeight}).`
        );
        break;
      }

      evaluation = nextEval;
      activeViolations = nextViolations;
      if (nextWeight < bestWeight) {
        bestWeight = nextWeight;
        bestEvaluation = nextEval;
        bestViolations = nextViolations;
        bestHtml = await fs.readFile(htmlPath, "utf-8").catch(() => bestHtml);
      }
    }

    if (!opts.signal?.aborted && activeViolations.length === 0 && shouldRunVision) {
      const desktopShot = evaluation.audits?.find((a) => a.viewport === "desktop")?.screenshotBase64;
      const mobileShot = evaluation.audits?.find((a) => a.viewport === "mobile")?.screenshotBase64;
      if (desktopShot || mobileShot) {
        visionCritique = await critiqueWithVision({
          desktopScreenshotBase64: desktopShot,
          mobileScreenshotBase64: mobileShot,
          leadName: opts.leadName,
          niche: opts.niche,
          qaModelRef: opts.qaModelRef,
          signal: opts.signal,
        });
        if (!visionCritique.infraDegraded && visionCritique.score < 75) {
          activeViolations = [buildVisionViolation(visionCritique)];
        }
      }
    }

    const diskHtmlValid = await hasValidHtmlOnDisk(htmlPath);

    if (opts.signal?.aborted) {
      return {
        success: false,
        attempts,
        violations: activeViolations,
        detector: evaluation.detector,
        run: run && !run.success ? run : makeAbortedOpenCodeRun(opts.signal.reason),
        usage: totalUsage.totalTokens > 0 ? totalUsage : undefined,
        ...(visionCritique ? { visionCritique } : {}),
        ...(rolledBack ? { rolledBack } : {}),
        hasValidHtml: diskHtmlValid,
        ...(lastRepairError ? { lastRepairError } : {}),
      };
    }

    const passed = activeViolations.length === 0;
    if (passed) {
      await writeApprovedDesignMdIfMissing(opts.workspaceDir, {
        leadName: opts.leadName,
        niche: opts.niche,
      }).catch(() => false);
      opts.onLog?.(`[Quality Gate] ✅ Aprovado após ${attempts} correção(ões).`);
    } else {
      opts.onLog?.(
        `[Quality Gate] ❌ Reprovado após ${attempts} correção(ões): ${activeViolations.map((v) => `[${v.code}] ${v.message}`).join(" | ")}`
      );
    }

    const localQaReport = buildLocalReportFromEvaluation(
      { ...evaluation, violations: activeViolations },
      visionCritique
    );

    return {
      success: passed,
      attempts,
      violations: activeViolations,
      detector: evaluation.detector,
      run,
      usage: totalUsage.totalTokens > 0 ? totalUsage : undefined,
      ...(visionCritique ? { visionCritique } : {}),
      localQaReport,
      ...(rolledBack ? { rolledBack } : {}),
      hasValidHtml: diskHtmlValid,
      ...(lastRepairError ? { lastRepairError } : {}),
    };
  } finally {
    await fs.rm(snapshotPath, { force: true }).catch(() => {});
    if (ownsSession) {
      await browserSession.close();
    }
  }
}
