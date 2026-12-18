import { execFile } from "node:child_process";
import { statSync } from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import postcss from "postcss";

const execFileAsync = promisify(execFile);

export type ImpeccableFindingSeverity = "error" | "warning" | "advisory";

export interface ImpeccableFinding {
  rule: string;
  severity: ImpeccableFindingSeverity;
  selector: string;
  message: string;
  advisory: boolean;
  file?: string;
  line?: number;
}

export interface ImpeccableDetectResult {
  clean: boolean;
  issuesCount: number;
  /** Issues reportadas como error/warning pelo detector; uso exclusivamente de telemetria/diagnóstico (não bloqueiam o build). */
  blockingIssues: number;
  /** Issues consultivos (`advisory === true` ou `severity === "advisory"`), não-bloqueantes. */
  advisoryIssues: number;
  /** Lista de regras únicas detectadas (telemetria e auto-inspeção dentro da sessão). */
  issues: string[];
  /** Achados estruturados extraídos do JSON oficial (`impeccable detect --json`). */
  findings: ImpeccableFinding[];
  /** Indica explicitamente que os achados estilísticos servem apenas para telemetria/diagnóstico e não bloqueiam o pipeline. */
  diagnosticOnly?: boolean;
  rawOutput: string;
}

export interface ImpeccableDetectOptions {
  /** Força modo fail-closed quando o binário não existe ou falha na execução. */
  strictMode?: boolean;
  /** Timeout da execução assíncrona em ms (padrão: 15_000 para arquivo, 25_000 para URL HTTP). */
  timeoutMs?: number;
  /** Override opcional do caminho do binário (útil para testes). */
  binaryPath?: string | null;
  /** Impede que comentários inline `impeccable-disable*` silenciem regras (padrão: true). */
  noInlineIgnores?: boolean;
}

export interface ImpeccableFirstViewportOptions {
  /** Timeout em ms (padrão: 25_000). */
  timeoutMs?: number;
  /** Override opcional do caminho do binário (útil para testes). */
  binaryPath?: string | null;
  /** Viewport opcional no formato WxH (ex.: "1440x900"). */
  viewport?: string;
  /** Seletor CSS da tese/hero principal para `--thesis` (padrão: "h1"). */
  thesisSelector?: string;
  /** Seletor CSS do CTA principal para `--action` (padrão: "a[href], button, [role='button']"). */
  actionSelector?: string;
  signal?: AbortSignal;
}

export interface ImpeccableFirstViewportResult {
  ok: boolean;
  supported: boolean;
  skipped: boolean;
  outDir: string;
  files: string[];
  rawOutput: string;
  reason?: string;
}

export interface CssValidationResult {
  valid: boolean;
  errors: string[];
  styleBlocks: number;
}

/**
 * Localiza o script ou binário do launcher oficial do Impeccable.
 */
export function resolveImpeccableBinary(): string | null {
  const isWin = process.platform === "win32";
  const scriptName = isWin ? "impeccable.cmd" : "impeccable";
  const envBin = process.env.IMPECCABLE_BIN?.trim();

  const candidates = [
    ...(envBin ? [envBin] : []),
    path.resolve(process.cwd(), ".opencode", "skills", "impeccable", "scripts", scriptName),
    path.join(os.homedir(), ".config", "opencode", "skills", "impeccable", "scripts", scriptName),
    path.join(os.homedir(), ".claude", "skills", "impeccable", "scripts", scriptName),
    "/home/worker/.config/opencode/skills/impeccable/scripts/impeccable",
    "/app/.opencode/skills/impeccable/scripts/impeccable",
    "/root/.config/opencode/skills/impeccable/scripts/impeccable",
    "/home/nextjs/.config/opencode/skills/impeccable/scripts/impeccable",
  ];

  for (const c of candidates) {
    try {
      if (statSync(/*turbopackIgnore: true*/ c).isFile()) return c;
    } catch {}
  }

  return null;
}

export interface ParsedDetectorOutput {
  issuesCount: number;
  blockingIssues: number;
  advisoryIssues: number;
  issues: string[];
  findings: ImpeccableFinding[];
}

function nonEmptyStr(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function firstSentence(text: string, maxLen = 180): string {
  const normalized = text.replace(/\s+/g, " ").trim();
  if (!normalized) return "";
  const dotIdx = normalized.indexOf(". ");
  const candidate = dotIdx > 10 && dotIdx < maxLen ? normalized.slice(0, dotIdx + 1) : normalized;
  return candidate.length > maxLen ? `${candidate.slice(0, maxLen - 1)}…` : candidate;
}

function parseJsonItems(raw: string): unknown[] | null {
  const text = raw.trim();
  if (!text) return null;

  const tryParse = (slice: string): unknown[] | null => {
    try {
      const parsed: unknown = JSON.parse(slice);
      if (Array.isArray(parsed)) return parsed;
      if (parsed && typeof parsed === "object") {
        const obj = parsed as Record<string, unknown>;
        if (Array.isArray(obj.findings)) return obj.findings;
        if (Array.isArray(obj.issues)) return obj.issues;
      }
    } catch {
      // ignora e tenta heurística de delimitação abaixo
    }
    return null;
  };

  const direct = tryParse(text);
  if (direct) return direct;

  const arrayStart = text.indexOf("[");
  const arrayEnd = text.lastIndexOf("]");
  if (arrayStart >= 0 && arrayEnd > arrayStart) {
    const arr = tryParse(text.slice(arrayStart, arrayEnd + 1));
    if (arr) return arr;
  }

  const objStart = text.indexOf("{");
  const objEnd = text.lastIndexOf("}");
  if (objStart >= 0 && objEnd > objStart) {
    const wrapped = tryParse(text.slice(objStart, objEnd + 1));
    if (wrapped) return wrapped;
  }

  return null;
}

function normalizeJsonFinding(item: unknown): ImpeccableFinding | null {
  if (!item || typeof item !== "object") return null;
  const rec = item as Record<string, unknown>;

  const rule =
    nonEmptyStr(rec.antipattern) ||
    nonEmptyStr(rec.rule) ||
    nonEmptyStr(rec.id) ||
    nonEmptyStr(rec.name);
  if (!rule) return null;

  const rawSeverity = nonEmptyStr(rec.severity).toLowerCase();
  const isAdvisory =
    rec.advisory === true ||
    rawSeverity === "advisory" ||
    rawSeverity === "info";

  const severity: ImpeccableFindingSeverity = isAdvisory
    ? "advisory"
    : rawSeverity === "error"
      ? "error"
      : "warning";

  const file = nonEmptyStr(rec.file) || undefined;
  const lineNum =
    typeof rec.line === "number" && Number.isFinite(rec.line) && rec.line > 0
      ? rec.line
      : undefined;

  const explicitSelector =
    nonEmptyStr(rec.selector) ||
    nonEmptyStr(rec.element) ||
    nonEmptyStr(rec.target);
  const snippet = nonEmptyStr(rec.snippet);
  const selector =
    explicitSelector ||
    snippet ||
    (file ? `${path.basename(file)}${lineNum ? `:${lineNum}` : ""}` : "");

  const explicitMessage =
    nonEmptyStr(rec.message) ||
    nonEmptyStr(rec.reason) ||
    nonEmptyStr(rec.detail);
  const description = nonEmptyStr(rec.description);
  const fallbackName = nonEmptyStr(rec.name);

  let message = explicitMessage;
  if (!message) {
    if (snippet && explicitSelector) {
      message = `${snippet}${description ? ` — ${firstSentence(description)}` : ""}`;
    } else if (snippet && description) {
      message = `${snippet} — ${firstSentence(description)}`;
    } else if (description) {
      message = firstSentence(description);
    } else if (snippet) {
      message = snippet;
    } else {
      message = fallbackName || rule;
    }
  }

  return {
    rule,
    severity,
    selector,
    message,
    advisory: isAdvisory,
    ...(file ? { file } : {}),
    ...(lineNum ? { line: lineNum } : {}),
  };
}

/**
 * Interpreta a saída JSON oficial do `impeccable detect --json` (versões 0.1.18–0.1.42):
 * - Itens com `advisory === true` ou `severity === "advisory"` são NÃO-bloqueantes (`advisoryIssues`).
 * - Itens com `severity === "error"` ou `severity === "warning"` (e `!advisory`) são BLOQUEANTES (`blockingIssues`).
 * Mantém fallback legado de texto `[rule]` para outputs não-JSON.
 */
export function parseImpeccableDetectOutput(raw: string): ParsedDetectorOutput {
  const jsonItems = parseJsonItems(raw);
  if (jsonItems !== null) {
    const findings: ImpeccableFinding[] = [];
    for (const item of jsonItems) {
      const normalized = normalizeJsonFinding(item);
      if (normalized) findings.push(normalized);
    }

    const blockingFindings = findings.filter(
      (f) => !f.advisory && (f.severity === "error" || f.severity === "warning")
    );
    const advisoryFindings = findings.filter((f) => f.advisory || f.severity === "advisory");
    const issues = Array.from(new Set(blockingFindings.map((f) => f.rule)));

    return {
      issuesCount: findings.length,
      blockingIssues: blockingFindings.length,
      advisoryIssues: advisoryFindings.length,
      issues,
      findings,
    };
  }

  // Fallback legado para formato textual `[rule] <seletor>`
  const text = raw.trim();
  const lines = text.split(/\r?\n/);
  const findings: ImpeccableFinding[] = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    const match = line.match(/^\[([a-z0-9-]+)\]\s*(.*)$/i);
    if (!match) continue;
    const [, rule, rest] = match;
    const nextLine = (lines[i + 1] || "").trim();
    const isAdvisory = /\badvisory\b/i.test(rest) || /\badvisory\b/i.test(nextLine);
    const selector = rest.split(/[:—]/)[0]?.trim() || rest.trim();
    const message = nextLine.startsWith("→") ? nextLine.replace(/^→\s*/, "") : rest.trim() || rule;
    findings.push({
      rule,
      severity: isAdvisory ? "advisory" : "warning",
      selector,
      message,
      advisory: isAdvisory,
    });
  }

  if (findings.length > 0) {
    const blockingFindings = findings.filter((f) => !f.advisory);
    const advisoryFindings = findings.filter((f) => f.advisory);
    return {
      issuesCount: findings.length,
      blockingIssues: blockingFindings.length,
      advisoryIssues: advisoryFindings.length,
      issues: Array.from(new Set(blockingFindings.map((f) => f.rule))),
      findings,
    };
  }

  const issueMatches = text.match(/\[([a-z0-9-]+)\]/gi) || [];
  const issues = Array.from(new Set<string>(issueMatches.map((i: string) => i.replace(/[\[\]]/g, ""))));
  const countMatch = text.match(/(\d+)\s+anti-patterns?\s+found/i);
  const issuesCount = countMatch ? parseInt(countMatch[1], 10) : issues.length;
  return {
    issuesCount,
    blockingIssues: issuesCount,
    advisoryIssues: 0,
    issues,
    findings: issues.map((rule) => ({
      rule,
      severity: "warning" as const,
      selector: "",
      message: rule,
      advisory: false,
    })),
  };
}

/**
 * Define se o detector deve operar em modo fail-closed (bloquear quando binário
 * está ausente ou falha). Ativo quando `AUTONOMOUS_SITE_WORKER_ENABLED === "true"`,
 * `strictMode === true`, ou em produção (a menos que `strictMode === false` explícito sem worker).
 */
export function isImpeccableStrictMode(options?: ImpeccableDetectOptions): boolean {
  if (options?.strictMode === true) return true;
  if (process.env.AUTONOMOUS_SITE_WORKER_ENABLED === "true") return true;
  if (options?.strictMode === false) return false;
  if (process.env.NODE_ENV === "production") return true;
  return false;
}

function extractExecFailureOutput(err: unknown): string {
  if (!err || typeof err !== "object") return String(err ?? "");
  const rec = err as { stdout?: unknown; stderr?: unknown; message?: unknown };
  const stdout =
    typeof rec.stdout === "string" || Buffer.isBuffer(rec.stdout) ? rec.stdout.toString("utf-8") : "";
  const stderr =
    typeof rec.stderr === "string" || Buffer.isBuffer(rec.stderr) ? rec.stderr.toString("utf-8") : "";
  const message = typeof rec.message === "string" ? rec.message : "";
  return (stdout.trim() || stderr.trim() || message.trim() || "").trim();
}

function quoteWindowsCmdArg(arg: string): string {
  if (!arg) return '""';
  // Se já estiver envolto em aspas duplas ou não tiver caracteres especiais de cmd.exe, não precisa mexer
  if (!/[\s"&|<>^()%!;,=]/.test(arg)) {
    return arg;
  }
  return `"${arg.replace(/"/g, '\\"')}"`;
}

function normalizeExecArgsForShell(args: string[], useWinShell: boolean): string[] {
  return useWinShell ? args.map(quoteWindowsCmdArg) : args;
}

function buildImpeccableSpawnEnv(): NodeJS.ProcessEnv {
  return {
    ...process.env,
    PUPPETEER_DANGEROUS_NO_SANDBOX: process.env.PUPPETEER_DANGEROUS_NO_SANDBOX?.trim() || "1",
  };
}

function isUnknownNoInlineIgnoresFlagError(rawOutput: string): boolean {
  return /(?:unknown|unrecognized|invalid)\s+(?:option|flag|argument)[^\n]*no-inline-ignores|no-inline-ignores[^\n]*(?:unknown|unrecognized|not supported)/i.test(
    rawOutput
  );
}

/**
 * Executa o detector oficial do Impeccable de forma assíncrona sempre com `--json`.
 * Aceita tanto caminho de arquivo local quanto URL HTTP local (`http://127.0.0.1:...` em modo browser).
 * Passa `--no-inline-ignores` por padrão (com fallback caso versão antiga rejeite a flag)
 * e exporta `PUPPETEER_DANGEROUS_NO_SANDBOX=1` para rodar em container/VPS.
 */
export async function detectImpeccableAntiPatterns(
  htmlPathOrUrl: string,
  options?: ImpeccableDetectOptions
): Promise<ImpeccableDetectResult> {
  const strict = isImpeccableStrictMode(options);
  const bin = options?.binaryPath !== undefined ? options.binaryPath : resolveImpeccableBinary();
  const isHttpTarget = /^https?:\/\//i.test(htmlPathOrUrl.trim());
  const timeoutMs = options?.timeoutMs ?? (isHttpTarget ? 25_000 : 15_000);
  const useNoInlineIgnores = options?.noInlineIgnores !== false;

  if (!bin) {
    if (strict) {
      return {
        clean: false,
        issuesCount: 1,
        blockingIssues: 1,
        advisoryIssues: 0,
        issues: ["impeccable-binary-missing"],
        findings: [
          {
            rule: "impeccable-binary-missing",
            severity: "error",
            selector: htmlPathOrUrl,
            message: "Detector binary not found in system (fail-closed).",
            advisory: false,
          },
        ],
        diagnosticOnly: true,
        rawOutput: "Detector binary not found in system (fail-closed).",
      };
    }
    return {
      clean: true,
      issuesCount: 0,
      blockingIssues: 0,
      advisoryIssues: 0,
      issues: [],
      findings: [],
      diagnosticOnly: true,
      rawOutput: "Detector binary not found in system; skipped.",
    };
  }

  const runExec = async (withNoInlineIgnores: boolean): Promise<string> => {
    const rawArgs = withNoInlineIgnores
      ? ["detect", "--json", "--no-inline-ignores", htmlPathOrUrl]
      : ["detect", "--json", htmlPathOrUrl];
    const useWinShell = process.platform === "win32";
    const args = normalizeExecArgsForShell(rawArgs, useWinShell);
    const { stdout } = await execFileAsync(/*turbopackIgnore: true*/ bin, args, {
      encoding: "utf-8",
      shell: useWinShell,
      timeout: timeoutMs,
      windowsHide: true,
      maxBuffer: 4 * 1024 * 1024,
      env: buildImpeccableSpawnEnv(),
    });
    return typeof stdout === "string" ? stdout : String(stdout ?? "");
  };

  try {
    const text = await runExec(useNoInlineIgnores);
    const parsed = parseImpeccableDetectOutput(text);
    return {
      clean: parsed.blockingIssues === 0,
      ...parsed,
      diagnosticOnly: true,
      rawOutput: text.trim(),
    };
  } catch (err: unknown) {
    let rawOutput = extractExecFailureOutput(err);

    // Fallback seguro caso versão antiga do binário não suporte `--no-inline-ignores`
    if (useNoInlineIgnores && isUnknownNoInlineIgnoresFlagError(rawOutput)) {
      try {
        const retryText = await runExec(false);
        const parsedRetry = parseImpeccableDetectOutput(retryText);
        return {
          clean: parsedRetry.blockingIssues === 0,
          ...parsedRetry,
          diagnosticOnly: true,
          rawOutput: retryText.trim(),
        };
      } catch (retryErr: unknown) {
        rawOutput = extractExecFailureOutput(retryErr);
      }
    }

    const parsed = parseImpeccableDetectOutput(rawOutput);

    if (parsed.findings.length > 0 || parsed.issuesCount > 0) {
      return {
        clean: parsed.blockingIssues === 0,
        ...parsed,
        diagnosticOnly: true,
        rawOutput,
      };
    }

    if (strict) {
      const msg = rawOutput || "Detector execution failed without diagnostic output (fail-closed).";
      return {
        clean: false,
        issuesCount: 1,
        blockingIssues: 1,
        advisoryIssues: 0,
        issues: ["impeccable-detector-failed"],
        findings: [
          {
            rule: "impeccable-detector-failed",
            severity: "error",
            selector: htmlPathOrUrl,
            message: msg,
            advisory: false,
          },
        ],
        diagnosticOnly: true,
        rawOutput: msg,
      };
    }

    return {
      clean: true,
      issuesCount: 0,
      blockingIssues: 0,
      advisoryIssues: 0,
      issues: [],
      findings: [],
      diagnosticOnly: true,
      rawOutput,
    };
  }
}

/** Alias assíncrono canônico para compatibilidade com callers externos. */
export const runImpeccableDetector = detectImpeccableAntiPatterns;

/**
 * Executa `impeccable first-viewport <url> --thesis <sel> --action <sel> [--capture <dir>]`
 * compatível com Impeccable 0.1.42+. Sempre fail-open silencioso de diagnóstico se o binário
 * não existir, não suportar o subcomando, não encontrar Chromium ou estourar o timeout (padrão: 25s).
 */
export async function runImpeccableFirstViewport(
  htmlPath: string,
  outDir: string,
  opts?: ImpeccableFirstViewportOptions
): Promise<ImpeccableFirstViewportResult> {
  opts?.signal?.throwIfAborted();
  const bin = opts?.binaryPath !== undefined ? opts.binaryPath : resolveImpeccableBinary();

  if (!bin) {
    return {
      ok: true,
      supported: false,
      skipped: true,
      outDir,
      files: [],
      rawOutput: "",
      reason: "impeccable binary not found",
    };
  }

  try {
    await fs.mkdir(outDir, { recursive: true });
    const targetUrl = /^(?:https?|file):\/\//i.test(htmlPath)
      ? htmlPath
      : pathToFileURL(path.resolve(htmlPath)).href;
    const thesisSelector = opts?.thesisSelector?.trim() || "h1";
    const actionSelector = opts?.actionSelector?.trim() || "a[href],button,[role=button]";
    const rawArgs = [
      "first-viewport",
      targetUrl,
      "--thesis",
      thesisSelector,
      "--action",
      actionSelector,
      "--capture",
      outDir,
    ];
    if (opts?.viewport?.trim()) {
      rawArgs.push("--viewport", opts.viewport.trim());
    }

    const useWinShell = process.platform === "win32";
    const args = normalizeExecArgsForShell(rawArgs, useWinShell);
    const { stdout, stderr } = await execFileAsync(/*turbopackIgnore: true*/ bin, args, {
      encoding: "utf-8",
      shell: useWinShell,
      timeout: opts?.timeoutMs ?? 25_000,
      windowsHide: true,
      maxBuffer: 4 * 1024 * 1024,
      env: buildImpeccableSpawnEnv(),
      ...(opts?.signal ? { signal: opts.signal } : {}),
    });

    const entries = await fs.readdir(outDir).catch(() => [] as string[]);
    return {
      ok: true,
      supported: true,
      skipped: false,
      outDir,
      files: entries.map((name) => path.join(outDir, name)),
      rawOutput: `${stdout || ""}\n${stderr || ""}`.trim(),
    };
  } catch (err: unknown) {
    if (opts?.signal?.aborted) {
      throw err;
    }
    const rawOutput = extractExecFailureOutput(err);
    const unsupported = /unknown command|not a recognized|unrecognized subcommand|no such command|unknown option|unknown argument/i.test(
      rawOutput
    );
    const entries = await fs.readdir(outDir).catch(() => [] as string[]);
    if (!unsupported && entries.length > 0) {
      return {
        ok: true,
        supported: true,
        skipped: false,
        outDir,
        files: entries.map((name) => path.join(outDir, name)),
        rawOutput,
      };
    }
    return {
      ok: true,
      supported: !unsupported,
      skipped: true,
      outDir,
      files: [],
      rawOutput,
      reason: unsupported
        ? "Subcomando ou flags de first-viewport incompatíveis nesta versão do Impeccable (fail-open)."
        : rawOutput || "impeccable first-viewport indisponível ou sem Chromium (fail-open).",
    };
  }
}

function formatPostcssError(label: string, err: unknown): string {
  const cssErr =
    err && typeof err === "object"
      ? (err as { line?: unknown; column?: unknown; reason?: unknown; message?: unknown })
      : {};
  const location = cssErr.line ? ` (linha ${String(cssErr.line)}:${String(cssErr.column ?? 0)})` : "";
  const reason =
    typeof cssErr.reason === "string"
      ? cssErr.reason
      : typeof cssErr.message === "string"
        ? cssErr.message
        : "CSS inválido";
  return `${label}${location}: ${reason}`;
}

/**
 * Valida a sintaxe dos blocos `<style>` (incluindo `<style>` não fechado) e de arquivos CSS externos
 * com o parser real do CSS (postcss).
 */
export function validateHtmlCss(
  html: string,
  extraCssSources?: Array<{ filename: string; content: string }>
): CssValidationResult {
  const htmlWithoutScriptsAndComments = html
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ");
  const blocks = Array.from(htmlWithoutScriptsAndComments.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/gi)).map(
    (m) => m[1]
  );
  const errors: string[] = [];

  // Detecta tag `<style>` aberta sem fechamento `</style>` (navegador engole o resto do documento como CSS!)
  const remainderAfterClosedStyles = htmlWithoutScriptsAndComments.replace(
    /<style\b[^>]*>[\s\S]*?<\/style>/gi,
    " "
  );
  if (/<style\b[^>]*>/i.test(remainderAfterClosedStyles)) {
    errors.push("<style> não fechado (falta </style> no HTML)");
  }

  blocks.forEach((css, index) => {
    try {
      postcss.parse(css);
    } catch (err: unknown) {
      errors.push(formatPostcssError(`<style> bloco ${index + 1}`, err));
    }
  });

  const externalCssList = Array.isArray(extraCssSources)
    ? extraCssSources.filter((src) => src && typeof src.content === "string" && /\.css$/i.test(src.filename))
    : [];

  for (const extCss of externalCssList) {
    try {
      postcss.parse(extCss.content);
    } catch (err: unknown) {
      errors.push(formatPostcssError(extCss.filename, err));
    }
  }

  return {
    valid: errors.length === 0,
    errors,
    styleBlocks: blocks.length + externalCssList.length,
  };
}

/**
 * Mantido apenas por retrocompatibilidade (no-op seguro).
 * A reescrita forçada de fontes para Syne/DM Sans foi aposentada no QA V3 —
 * qualquer ajuste tipográfico deve ser feito pelo agente na fase de reparo cirúrgico.
 */
export function replaceCensoredFontTokens(value: string): string {
  return value;
}

/**
 * Normalização estritamente inofensiva (retrocompatibilidade).
 *
 * O antigo sanitizador regex que reescrevia fontes para Syne/DM Sans, fundia
 * `.service-card[hidden] { display: none }` em `.service-card`, alterava `border-left`,
 * `text-shadow` e `padding` de cards e removia marcação HTML foi **aposentado no QA V3**.
 * Correções reais agora acontecem via loop de reparo cirúrgico do OpenCode com rollback.
 */
export function sanitizeHtmlForImpeccable(html: string): string {
  if (!html) return html;
  return html.replace(/^\uFEFF/, "").replace(/\0/g, "");
}
