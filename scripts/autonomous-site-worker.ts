import { execFile } from "node:child_process";
import * as fsSync from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { config } from "dotenv";
import { resolveImpeccableBinary } from "../src/lib/sites/impeccable-detector";

config({ path: ".env.local", quiet: true });
config({ quiet: true });

export interface PreflightCheckItem {
  ok: boolean;
  path?: string;
  detail?: string;
  error?: string;
}

export interface RouterConnectivityItem {
  checked: boolean;
  url: string;
  reachable: boolean;
  statusCode?: number;
  latencyMs?: number;
  error?: string;
}

export interface WorkerPreflightReport {
  ok: boolean;
  opencode: PreflightCheckItem & { version?: string };
  impeccable: PreflightCheckItem & { engineVersion?: string };
  chromium: PreflightCheckItem;
  router: RouterConnectivityItem;
  errors: string[];
}

export interface ExecCommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export interface WorkerPreflightDeps {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  execCommand?: (
    command: string,
    args: string[],
    opts?: { timeoutMs?: number; env?: NodeJS.ProcessEnv },
  ) => Promise<ExecCommandResult>;
  fileExists?: (filePath: string) => boolean;
  resolveImpeccable?: () => string | null;
  fetchFn?: (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
  logger?: {
    info: (msg: string) => void;
    warn: (msg: string) => void;
    error: (msg: string) => void;
  };
}

function defaultExecCommand(
  command: string,
  args: string[],
  opts?: { timeoutMs?: number; env?: NodeJS.ProcessEnv },
): Promise<ExecCommandResult> {
  return new Promise((resolve) => {
    execFile(
      /*turbopackIgnore: true*/ command,
      args,
      {
        encoding: "utf-8",
        timeout: opts?.timeoutMs ?? 10_000,
        env: opts?.env ?? process.env,
        shell: process.platform === "win32" && /\.(cmd|bat)$/i.test(command),
      },
      (error, stdout, stderr) => {
        if (!error) {
          resolve({
            exitCode: 0,
            stdout: String(stdout ?? ""),
            stderr: String(stderr ?? ""),
          });
          return;
        }
        const errWithCode = error as NodeJS.ErrnoException & { status?: number; code?: unknown };
        const numericCode =
          typeof errWithCode.code === "number"
            ? errWithCode.code
            : typeof errWithCode.status === "number"
              ? errWithCode.status
              : 1;
        resolve({
          exitCode: numericCode,
          stdout: String(stdout ?? ""),
          stderr: String(stderr ?? error.message ?? ""),
        });
      },
    );
  });
}

function defaultFileExists(filePath: string): boolean {
  try {
    return fsSync.statSync(/*turbopackIgnore: true*/ filePath).isFile();
  } catch {
    return false;
  }
}

function resolveOpenCodeCommand(
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
  fileExists: (filePath: string) => boolean,
): string {
  if (platform !== "win32") {
    return "opencode";
  }

  const exeCandidates = [
    path.join(path.dirname(process.execPath), "node_modules/@opencode/cli/bin/opencode.exe"),
    path.join(process.cwd(), "node_modules/@opencode/cli/bin/opencode.exe"),
    path.join(process.cwd(), "node_modules/opencode-windows-x64/bin/opencode.exe"),
    ...(env.APPDATA
      ? [
          path.join(env.APPDATA, "npm/node_modules/@opencode/cli/bin/opencode.exe"),
          path.join(
            env.APPDATA,
            "npm/node_modules/opencode-ai/node_modules/opencode-windows-x64/bin/opencode.exe",
          ),
        ]
      : []),
    ...(env.PATH || "")
      .split(path.delimiter)
      .filter(Boolean)
      .map((dir) => path.join(dir, "opencode.exe")),
  ];

  for (const candidate of exeCandidates) {
    if (candidate && fileExists(candidate)) {
      return candidate;
    }
  }
  return "opencode";
}

function resolveChromiumPath(
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
  fileExists: (filePath: string) => boolean,
): PreflightCheckItem {
  const configured = env.PUPPETEER_EXECUTABLE_PATH?.trim();
  if (configured) {
    if (fileExists(configured)) {
      return { ok: true, path: configured, detail: "PUPPETEER_EXECUTABLE_PATH" };
    }
    return {
      ok: false,
      path: configured,
      error: `Chromium não encontrado em PUPPETEER_EXECUTABLE_PATH=${configured}.`,
    };
  }

  const candidates =
    platform === "win32"
      ? [
          "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
          "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
          path.join(env.LOCALAPPDATA || "", "Google", "Chrome", "Application", "chrome.exe"),
          "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
          "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
        ]
      : [
          "/usr/bin/chromium",
          "/usr/bin/chromium-browser",
          "/usr/bin/google-chrome-stable",
          "/usr/bin/google-chrome",
          "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
        ];

  for (const candidate of candidates) {
    if (candidate && fileExists(candidate)) {
      return { ok: true, path: candidate, detail: "default-path" };
    }
  }

  return {
    ok: false,
    error: "Chromium/Chrome indisponível (nem PUPPETEER_EXECUTABLE_PATH nem caminho padrão encontrado).",
  };
}

/**
 * Preflight fail-fast antes do loop de fila do Autonomous Site Worker.
 * Verifica OpenCode CLI, binário Impeccable (`engine-probe`), Chromium e conectividade opcional do 9Router.
 */
export async function runWorkerPreflightCheck(
  deps: WorkerPreflightDeps = {},
): Promise<WorkerPreflightReport> {
  const env = deps.env ?? process.env;
  const platform = deps.platform ?? process.platform;
  const execCommand = deps.execCommand ?? defaultExecCommand;
  const fileExists = deps.fileExists ?? defaultFileExists;
  const resolveImpeccable = deps.resolveImpeccable ?? resolveImpeccableBinary;
  const fetchFn = deps.fetchFn ?? fetch;
  const logger = deps.logger ?? {
    info: (msg: string) => console.info(msg),
    warn: (msg: string) => console.warn(msg),
    error: (msg: string) => console.error(msg),
  };

  const errors: string[] = [];

  // (a) OpenCode CLI (`opencode --version`)
  const openCodeCmd = resolveOpenCodeCommand(platform, env, fileExists);
  let opencode: WorkerPreflightReport["opencode"];
  try {
    const ocRes = await execCommand(openCodeCmd, ["--version"], { timeoutMs: 10_000, env });
    const versionText = (ocRes.stdout || ocRes.stderr).trim().split(/\r?\n/)[0] || "";
    if (ocRes.exitCode === 0 && versionText.length > 0) {
      opencode = { ok: true, path: openCodeCmd, version: versionText };
    } else {
      const msg = `OpenCode CLI falhou em '${openCodeCmd} --version' (exit=${ocRes.exitCode}): ${ocRes.stderr.trim() || ocRes.stdout.trim() || "sem saída"}`;
      opencode = { ok: false, path: openCodeCmd, error: msg };
      errors.push(msg);
    }
  } catch (err: unknown) {
    const msg = `OpenCode CLI indisponível (${openCodeCmd}): ${err instanceof Error ? err.message : String(err)}`;
    opencode = { ok: false, path: openCodeCmd, error: msg };
    errors.push(msg);
  }

  // (b) Binário Impeccable (`engine-probe`)
  const impeccableBin = resolveImpeccable();
  let impeccable: WorkerPreflightReport["impeccable"];
  if (!impeccableBin) {
    const msg = "Binário Impeccable não encontrado em .opencode/skills/impeccable/scripts.";
    impeccable = { ok: false, error: msg };
    errors.push(msg);
  } else {
    try {
      const probeEnv: NodeJS.ProcessEnv = { ...env, IMPECCABLE_LAUNCHER_PROBE: "1" };
      const probeRes = await execCommand(impeccableBin, ["engine-probe"], {
        timeoutMs: 10_000,
        env: probeEnv,
      });
      const probeOut = probeRes.stdout.trim();
      if (probeRes.exitCode === 0 && /^impeccable-engine\b/i.test(probeOut)) {
        const engineVersion = probeOut.replace(/^impeccable-engine\s*/i, "").trim() || "unknown";
        impeccable = { ok: true, path: impeccableBin, engineVersion };
      } else {
        const msg = `Impeccable falhou em 'engine-probe' (exit=${probeRes.exitCode}): ${probeRes.stderr.trim() || probeOut || "handshake inválido"}`;
        impeccable = { ok: false, path: impeccableBin, error: msg };
        errors.push(msg);
      }
    } catch (err: unknown) {
      const msg = `Erro ao executar Impeccable engine-probe: ${err instanceof Error ? err.message : String(err)}`;
      impeccable = { ok: false, path: impeccableBin, error: msg };
      errors.push(msg);
    }
  }

  // (c) Chromium disponível (`PUPPETEER_EXECUTABLE_PATH` ou path padrão)
  const chromium = resolveChromiumPath(platform, env, fileExists);
  if (!chromium.ok && chromium.error) {
    errors.push(chromium.error);
  }

  // (d) Conectividade opcional / ROUTER_BASE_URL logada de forma estruturada
  const rawRouterUrl = env.ROUTER_BASE_URL?.trim() || "http://127.0.0.1:20128/v1";
  const normalizedRouterUrl = rawRouterUrl.replace(/\/+$/, "");
  const probeUrl = `${normalizedRouterUrl}/models`;
  const startedAt = Date.now();
  let router: RouterConnectivityItem;
  try {
    const res = await fetchFn(probeUrl, {
      method: "GET",
      signal: AbortSignal.timeout(3_000),
    });
    const latencyMs = Date.now() - startedAt;
    const reachable = res.status < 500;
    router = {
      checked: true,
      url: normalizedRouterUrl,
      reachable,
      statusCode: res.status,
      latencyMs,
      ...(reachable ? {} : { error: `HTTP ${res.status}` }),
    };
  } catch (err: unknown) {
    router = {
      checked: true,
      url: normalizedRouterUrl,
      reachable: false,
      latencyMs: Date.now() - startedAt,
      error: err instanceof Error ? err.message : String(err),
    };
  }

  if (env.PREFLIGHT_REQUIRE_ROUTER === "true" && !router.reachable) {
    errors.push(`ROUTER_BASE_URL inacessível em ${probeUrl}: ${router.error || "offline"}`);
  }

  const ok = errors.length === 0;
  const structuredPayload = {
    event: "autonomous-worker-preflight",
    ok,
    opencode: {
      ok: opencode.ok,
      version: opencode.version ?? null,
      error: opencode.error ?? null,
    },
    impeccable: {
      ok: impeccable.ok,
      engineVersion: impeccable.engineVersion ?? null,
      path: impeccable.path ?? null,
      error: impeccable.error ?? null,
    },
    chromium: {
      ok: chromium.ok,
      path: chromium.path ?? null,
      error: chromium.error ?? null,
    },
    router: {
      url: router.url,
      reachable: router.reachable,
      statusCode: router.statusCode ?? null,
      latencyMs: router.latencyMs ?? null,
      error: router.error ?? null,
    },
  };

  if (ok) {
    if (!router.reachable) {
      logger.warn(`[autonomous-site-worker] preflight_router_offline ${JSON.stringify(structuredPayload)}`);
    } else {
      logger.info(`[autonomous-site-worker] preflight_ok ${JSON.stringify(structuredPayload)}`);
    }
  } else {
    logger.error(`[autonomous-site-worker] preflight_failed ${JSON.stringify(structuredPayload)}`);
  }

  return {
    ok,
    opencode,
    impeccable,
    chromium,
    router,
    errors,
  };
}

async function main(): Promise<void> {
  if (process.env.AUTONOMOUS_SITE_WORKER_ENABLED !== "true") {
    throw new Error("AUTONOMOUS_SITE_WORKER_ENABLED deve ser 'true'.");
  }
  if (!process.env.NEXT_PUBLIC_SUPABASE_URL || !process.env.SUPABASE_SERVICE_ROLE_KEY) {
    throw new Error(
      "Credenciais do Supabase não encontradas no ambiente (NEXT_PUBLIC_SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY).",
    );
  }

  const preflight = await runWorkerPreflightCheck();
  if (!preflight.ok) {
    throw new Error(`Preflight fail-fast abortou o boot: ${preflight.errors.join(" | ")}`);
  }

  const controller = new AbortController();
  const stop = () => controller.abort();
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);

  try {
    const { startAutonomousSiteWorker } = await import("../src/lib/sites/autonomous-worker-engine");
    await startAutonomousSiteWorker(controller.signal);
  } finally {
    process.removeListener("SIGINT", stop);
    process.removeListener("SIGTERM", stop);
  }
}

const isTestEnv = process.env.NODE_ENV === "test" || Boolean(process.env.VITEST);
const isDirectEntry =
  !isTestEnv &&
  typeof process.argv[1] === "string" &&
  path.resolve(process.argv[1]).toLowerCase() === fileURLToPath(import.meta.url).toLowerCase();

if (isDirectEntry) {
  void main().catch((err: unknown) => {
    console.error(
      "[autonomous-site-worker] Falha crítica de inicialização:",
      err instanceof Error ? err.message : String(err),
    );
    process.exitCode = 1;
  });
}
