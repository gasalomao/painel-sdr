import { chromium } from "playwright";
import crypto from "node:crypto";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { createAuthenticatedProxyTunnel } from "./proxy-tunnel.mjs";

const execFileAsync = promisify(execFile);

function getDataDir() {
  return path.resolve(process.env.DATA_DIR || "/data");
}

function getProfilesDir() {
  return path.join(getDataDir(), "profiles");
}

function getExtensionDir() {
  return path.join(getDataDir(), "extensions", "mmzap");
}

const DEFAULT_EXTENSION_DIR = path.resolve(
  process.env.DEFAULT_EXTENSION_DIR || "/opt/mmzap-extension"
);
const RETRYABLE_WIPE_ERROR_CODES = new Set(["EBUSY", "EPERM", "ENOTEMPTY", "EACCES"]);
const DEFAULT_WIPE_MAX_ATTEMPTS = 3;
const DEFAULT_WIPE_RETRY_DELAY_MS = 350;
const GRACEFUL_LOGOUT_TIMEOUT_MS = 5_000;
const MAX_CONCURRENT = Math.max(
  1,
  Math.min(3, Number(process.env.MAX_CONCURRENT_BROWSERS || 2) || 2)
);
const MAX_RSS_MB = Math.max(256, Number(process.env.MAX_RSS_MB || 550) || 550);
const QR_TIMEOUT_MS = 3 * 60 * 1000;
const LOGOUT_GRACE_MS = 5 * 60 * 1000;
const WATCHDOG_INTERVAL_MS = Math.max(
  15_000,
  Number(process.env.MMZAP_WATCHDOG_INTERVAL_MS || 50_000) || 50_000
);
const WATCHDOG_RECOVERY_COOLDOWN_MS = 15 * 60 * 1000;

export const MMZAP_DESKTOP_USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

export const MMZAP_DESKTOP_VIEWPORT = Object.freeze({ width: 1366, height: 768 });

export const MMZAP_STEALTH_LANGUAGES = Object.freeze(["pt-BR", "pt", "en-US", "en"]);

export const MMZAP_VIEWPORT_POOL = Object.freeze([
  Object.freeze({ width: 1366, height: 768 }),
  Object.freeze({ width: 1440, height: 900 }),
  Object.freeze({ width: 1536, height: 864 }),
  Object.freeze({ width: 1920, height: 1080 }),
]);

export const MMZAP_FINGERPRINT_PROFILES = Object.freeze([
  Object.freeze({
    os: "windows",
    platform: "Win32",
    chromeMajor: 131,
    userAgent:
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
    hardwareConcurrency: 4,
    deviceMemory: 8,
    webglVendor: "Google Inc. (Intel)",
    webglRenderer: "ANGLE (Intel, Intel(R) UHD Graphics 620 Direct3D11 vs_5_0 ps_5_0, D3D11)",
  }),
  Object.freeze({
    os: "windows",
    platform: "Win32",
    chromeMajor: 132,
    userAgent:
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/132.0.0.0 Safari/537.36",
    hardwareConcurrency: 8,
    deviceMemory: 8,
    webglVendor: "Google Inc. (Intel)",
    webglRenderer: "ANGLE (Intel, Intel(R) Iris(R) Xe Graphics Direct3D11 vs_5_0 ps_5_0, D3D11)",
  }),
  Object.freeze({
    os: "windows",
    platform: "Win32",
    chromeMajor: 133,
    userAgent:
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/133.0.0.0 Safari/537.36",
    hardwareConcurrency: 6,
    deviceMemory: 8,
    webglVendor: "Google Inc. (AMD)",
    webglRenderer: "ANGLE (AMD, AMD Radeon(TM) Graphics Direct3D11 vs_5_0 ps_5_0, D3D11)",
  }),
  Object.freeze({
    os: "windows",
    platform: "Win32",
    chromeMajor: 134,
    userAgent:
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36",
    hardwareConcurrency: 8,
    deviceMemory: 16,
    webglVendor: "Google Inc. (NVIDIA)",
    webglRenderer: "ANGLE (NVIDIA, NVIDIA GeForce GTX 1650 Direct3D11 vs_5_0 ps_5_0, D3D11)",
  }),
  Object.freeze({
    os: "windows",
    platform: "Win32",
    chromeMajor: 135,
    userAgent:
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/135.0.0.0 Safari/537.36",
    hardwareConcurrency: 12,
    deviceMemory: 16,
    webglVendor: "Google Inc. (NVIDIA)",
    webglRenderer: "ANGLE (NVIDIA, NVIDIA GeForce RTX 3050 Direct3D11 vs_5_0 ps_5_0, D3D11)",
  }),
  Object.freeze({
    os: "macos",
    platform: "MacIntel",
    chromeMajor: 132,
    userAgent:
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/132.0.0.0 Safari/537.36",
    hardwareConcurrency: 8,
    deviceMemory: 8,
    webglVendor: "Google Inc. (Apple)",
    webglRenderer: "ANGLE (Apple, Apple M1, OpenGL 4.1)",
  }),
  Object.freeze({
    os: "macos",
    platform: "MacIntel",
    chromeMajor: 134,
    userAgent:
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36",
    hardwareConcurrency: 8,
    deviceMemory: 16,
    webglVendor: "Google Inc. (Apple)",
    webglRenderer: "ANGLE (Apple, Apple M2, OpenGL 4.1)",
  }),
  Object.freeze({
    os: "macos",
    platform: "MacIntel",
    chromeMajor: 135,
    userAgent:
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/135.0.0.0 Safari/537.36",
    hardwareConcurrency: 10,
    deviceMemory: 16,
    webglVendor: "Google Inc. (Apple)",
    webglRenderer: "ANGLE (Apple, Apple M3, OpenGL 4.1)",
  }),
]);

/**
 * Calcula atraso com cadência reduzida (2x maior) quando `slowMode` está ativo (C5).
 */
export function computeSlowModeDelayMs(baseMs, slowMode = true) {
  const safeBase = Math.max(0, Number(baseMs) || 0);
  return Math.round(safeBase * (slowMode ? 2 : 1));
}

/**
 * Gera fingerprint determinístico e coerente 1:1 por `profileId`/`instanceName` (C5):
 * varia User-Agent realista (Chrome 131-135), viewport desktop realista (1366x768..1920x1080)
 * e hardware/WebGL coerentes sem quebrar identidade entre restarts do mesmo chip.
 */
export function buildChipBrowserFingerprint(profileId, opts = {}) {
  const seed = String(profileId || "default").trim().toLowerCase() || "default";
  const digest = crypto.createHash("sha256").update(`mmzap-fp-v2:${seed}`).digest();
  const profileIdx = digest.readUInt32BE(0) % MMZAP_FINGERPRINT_PROFILES.length;
  const viewportIdx = digest.readUInt32BE(4) % MMZAP_VIEWPORT_POOL.length;
  const base = MMZAP_FINGERPRINT_PROFILES[profileIdx];
  const viewport = MMZAP_VIEWPORT_POOL[viewportIdx];

  return {
    profileId: seed,
    os: base.os,
    platform: base.platform,
    chromeMajor: base.chromeMajor,
    userAgent: base.userAgent,
    viewport: { width: viewport.width, height: viewport.height },
    hardwareConcurrency: base.hardwareConcurrency,
    deviceMemory: base.deviceMemory,
    webglVendor: base.webglVendor,
    webglRenderer: base.webglRenderer,
    languages: [...MMZAP_STEALTH_LANGUAGES],
    slowMode: opts.slowMode !== false,
  };
}

export function buildBrowserLaunchArgs(extStatus) {
  const launchArgs = [
    "--no-sandbox",
    "--disable-setuid-sandbox",
    "--disable-dev-shm-usage",
    "--disable-gpu",
    "--mute-audio",
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-blink-features=AutomationControlled",
    "--disable-features=TranslateUI",
    "--disk-cache-size=33554432",
    "--media-cache-size=16777216",
    "--lang=pt-BR",
    "--disable-background-timer-throttling",
    "--disable-renderer-backgrounding",
    "--disable-backgrounding-occluded-windows",
    "--js-flags=--max-old-space-size=256",
  ];

  if (extStatus?.installed && extStatus?.dir) {
    launchArgs.push(`--disable-extensions-except=${extStatus.dir}`);
    launchArgs.push(`--load-extension=${extStatus.dir}`);
  }

  return launchArgs;
}

/**
 * Hardening anti-detecção in-page por chip (C5):
 * - Mascara `navigator.webdriver`;
 * - Expõe `window.chrome.runtime` e `navigator.languages`;
 * - Aplica `hardwareConcurrency`, `deviceMemory`, `platform` e WebGL vendor/renderer coerentes;
 * - NÃO falsifica `navigator.plugins` como Array simples (mantém PluginArray nativo do Chromium).
 */
export function applyStealthFingerprintInPage(fp) {
  const profile = fp && typeof fp === "object" ? fp : null;

  try {
    Object.defineProperty(navigator, "webdriver", {
      get: () => undefined,
      configurable: true,
    });
  } catch {}

  try {
    if (!window.chrome) {
      Object.defineProperty(window, "chrome", {
        value: { runtime: {} },
        writable: true,
        configurable: true,
      });
    } else if (!window.chrome.runtime) {
      window.chrome.runtime = {};
    }
  } catch {}

  try {
    const langs =
      Array.isArray(profile?.languages) && profile.languages.length > 0
        ? profile.languages
        : ["pt-BR", "pt", "en-US", "en"];
    Object.defineProperty(navigator, "languages", {
      get: () => langs,
      configurable: true,
    });
  } catch {}

  if (profile) {
    try {
      if (typeof profile.hardwareConcurrency === "number" && profile.hardwareConcurrency > 0) {
        Object.defineProperty(navigator, "hardwareConcurrency", {
          get: () => profile.hardwareConcurrency,
          configurable: true,
        });
      }
    } catch {}

    try {
      if (typeof profile.deviceMemory === "number" && profile.deviceMemory > 0) {
        Object.defineProperty(navigator, "deviceMemory", {
          get: () => profile.deviceMemory,
          configurable: true,
        });
      }
    } catch {}

    try {
      if (typeof profile.platform === "string" && profile.platform) {
        Object.defineProperty(navigator, "platform", {
          get: () => profile.platform,
          configurable: true,
        });
      }
    } catch {}

    try {
      const vendor = typeof profile.webglVendor === "string" ? profile.webglVendor : "";
      const renderer = typeof profile.webglRenderer === "string" ? profile.webglRenderer : "";
      if (vendor || renderer) {
        const patchWebGl = (Ctor) => {
          if (!Ctor || !Ctor.prototype || typeof Ctor.prototype.getParameter !== "function") return;
          const origGetParameter = Ctor.prototype.getParameter;
          Ctor.prototype.getParameter = function patchedGetParameter(param) {
            if (param === 37445 && vendor) return vendor;
            if (param === 37446 && renderer) return renderer;
            return origGetParameter.call(this, param);
          };
        };
        patchWebGl(typeof WebGLRenderingContext !== "undefined" ? WebGLRenderingContext : null);
        patchWebGl(typeof WebGL2RenderingContext !== "undefined" ? WebGL2RenderingContext : null);
      }
    } catch {}

    try {
      window.__MMZAP_SLOW_MODE__ = Boolean(profile.slowMode);
    } catch {}
  }
}

const sessions = new Map();
let lastNightlyRecycleDayKey = null;
let lastNightlyRecycleAt = null;
let nightlyRecycleRunning = false;

export function getBrazilDateParts(nowMs = Date.now()) {
  const dt = new Date(nowMs);
  const dayKey = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Sao_Paulo",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(dt);
  const hourStr = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Sao_Paulo",
    hour: "2-digit",
    hour12: false,
  }).format(dt);
  const hourBrt = Number(hourStr) % 24;
  return { dayKey, hourBrt };
}

export function shouldRunDailyRecycleBrt(nowMs = Date.now(), prevDayKey = lastNightlyRecycleDayKey) {
  const { dayKey, hourBrt } = getBrazilDateParts(nowMs);
  return hourBrt === 3 && dayKey !== prevDayKey;
}

export function sanitizeInstanceName(name) {
  const safe = String(name || "")
    .trim()
    .replace(/[^a-zA-Z0-9._-]/g, "_");
  if (!safe || safe === "." || safe === "..") {
    throw new Error("Nome de instância inválido");
  }
  return safe;
}

async function fileExists(targetPath) {
  try {
    await fs.access(targetPath);
    return true;
  } catch {
    return false;
  }
}

export async function getExtensionStatus() {
  const extensionDir = getExtensionDir();
  const candidates = [
    { dir: extensionDir, source: "override" },
    { dir: DEFAULT_EXTENSION_DIR, source: "builtin" },
  ];

  for (const cand of candidates) {
    const manifestPath = path.join(cand.dir, "manifest.json");
    if (!(await fileExists(manifestPath))) continue;
    try {
      const raw = await fs.readFile(manifestPath, "utf8");
      const manifest = JSON.parse(raw);
      const defaultPopup =
        manifest.action?.default_popup || manifest.browser_action?.default_popup || null;
      return {
        installed: true,
        name: String(manifest.name || "MMZap"),
        version: String(manifest.version || ""),
        defaultPopup: defaultPopup ? String(defaultPopup).replace(/^\/+/, "") : null,
        dir: cand.dir,
        source: cand.source,
      };
    } catch {
      /* tenta próximo candidato */
    }
  }

  return {
    installed: false,
    name: null,
    version: null,
    defaultPopup: null,
    dir: extensionDir,
    source: null,
  };
}

async function cleanStaleLocks(profileDir) {
  for (const lockName of ["SingletonLock", "SingletonCookie", "SingletonSocket"]) {
    try {
      await fs.rm(path.join(profileDir, lockName), { force: true });
    } catch {}
  }
}

export async function removeDirectoryWithRetry(
  targetDir,
  {
    maxAttempts = DEFAULT_WIPE_MAX_ATTEMPTS,
    retryDelayMs = DEFAULT_WIPE_RETRY_DELAY_MS,
    rmImpl = fs.rm,
    existsImpl = fileExists,
  } = {}
) {
  const existed = await existsImpl(targetDir);
  if (!existed) {
    return { existed: false, wiped: true, attempts: 0 };
  }

  let lastError = null;
  const totalAttempts = Math.max(1, Number(maxAttempts) || DEFAULT_WIPE_MAX_ATTEMPTS);

  for (let attempt = 1; attempt <= totalAttempts; attempt++) {
    try {
      if (rmImpl === fs.rm) {
        await cleanStaleLocks(targetDir);
      }
      await rmImpl(targetDir, { recursive: true, force: true });
      const stillExists = rmImpl === fs.rm ? await existsImpl(targetDir) : false;
      if (!stillExists) {
        return { existed: true, wiped: true, attempts: attempt };
      }
      lastError = "Diretório ainda existe após remoção";
    } catch (err) {
      const code = err && typeof err === "object" ? String(err.code || "") : "";
      if (code === "ENOENT") {
        return { existed: true, wiped: true, attempts: attempt };
      }
      lastError = err instanceof Error ? err.message : String(err);
      if (attempt >= totalAttempts || !RETRYABLE_WIPE_ERROR_CODES.has(code)) {
        return { existed: true, wiped: false, attempts: attempt, error: lastError };
      }
    }

    if (attempt < totalAttempts && retryDelayMs > 0) {
      await new Promise((r) => setTimeout(r, retryDelayMs));
    }
  }

  return { existed: true, wiped: false, attempts: totalAttempts, error: lastError };
}

async function isSetupDone(profileDir) {
  return fileExists(path.join(profileDir, ".mmzap-setup-done"));
}

async function clearSavedLogoutMarker(profileDir) {
  try {
    await fs.rm(path.join(profileDir, ".mmzap-logged-out"), { force: true });
  } catch {}
}

export async function markSetupDone(instanceName) {
  const safe = sanitizeInstanceName(instanceName);
  const profileDir = path.join(getProfilesDir(), safe);
  await fs.mkdir(profileDir, { recursive: true });
  await fs.writeFile(path.join(profileDir, ".mmzap-setup-done"), new Date().toISOString(), "utf8");
  const current = sessions.get(safe);
  if (current) {
    current.needsExtensionSetup = false;
    current.updatedAt = new Date().toISOString();
  }
  return { ok: true, instanceName: safe, needsExtensionSetup: false };
}

async function withTimeout(promise, timeoutMs, fallbackValue) {
  let timer = null;
  try {
    return await Promise.race([
      promise,
      new Promise((resolve) => {
        timer = setTimeout(() => resolve(fallbackValue), timeoutMs);
        if (typeof timer.unref === "function") timer.unref();
      }),
    ]);
  } catch {
    return fallbackValue;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function readSinglePidRssKb(pid) {
  try {
    const raw = await fs.readFile(`/proc/${pid}/status`, "utf8");
    const match = raw.match(/^VmRSS:\s+(\d+)\s+kB/m);
    return match ? Number(match[1]) : 0;
  } catch {
    return 0;
  }
}

async function collectDescendantPids(rootPid, visited = new Set(), depth = 0) {
  if (!rootPid || visited.has(rootPid) || depth > 4) return visited;
  visited.add(rootPid);
  try {
    const tasksDir = `/proc/${rootPid}/task`;
    const tids = await fs.readdir(tasksDir);
    for (const tid of tids) {
      try {
        const raw = await fs.readFile(`${tasksDir}/${tid}/children`, "utf8");
        const childPids = raw
          .trim()
          .split(/\s+/)
          .map((s) => Number(s))
          .filter((n) => Number.isFinite(n) && n > 0 && !visited.has(n));
        for (const childPid of childPids) {
          await collectDescendantPids(childPid, visited, depth + 1);
        }
      } catch {
        /* thread encerrada */
      }
    }
  } catch {
    /* processo encerrado ou sem acesso */
  }
  return visited;
}

async function readLinuxProcessTreeRssMb(pid) {
  if (!pid || process.platform !== "linux") return null;
  try {
    const pids = await collectDescendantPids(Number(pid));
    if (pids.size === 0) return null;
    let totalKb = 0;
    for (const p of pids) {
      totalKb += await readSinglePidRssKb(p);
    }
    if (totalKb <= 0) return null;
    return Math.round((totalKb / 1024) * 10) / 10;
  } catch {
    return null;
  }
}

async function detectWhatsAppLoggedIn(page, timeoutMs = 4_000) {
  if (!page || page.isClosed()) return false;
  return withTimeout(
    page
      .evaluate(() => {
        return Boolean(
          document.querySelector('[data-testid="chat-list"]') ||
            document.querySelector("#pane-side") ||
            document.querySelector('[aria-label="Lista de conversas"]') ||
            document.querySelector('[aria-label="Chat list"]')
        );
      })
      .then((res) => Boolean(res))
      .catch(() => false),
    timeoutMs,
    false
  );
}

async function detectWhatsAppLoggedOut(page, timeoutMs = 4_000) {
  if (!page || page.isClosed()) return false;
  return withTimeout(
    page
      .evaluate(() => {
        const hasAuthenticatedUi = Boolean(
          document.querySelector('[data-testid="chat-list"]') ||
            document.querySelector("#pane-side") ||
            document.querySelector('[aria-label="Lista de conversas"]') ||
            document.querySelector('[aria-label="Chat list"]')
        );
        if (hasAuthenticatedUi) return false;

        const hasQrCanvas = Boolean(
          document.querySelector('[data-ref] canvas') ||
            document.querySelector('[data-testid="qrcode"] canvas') ||
            document.querySelector('canvas[aria-label*="Scan"]') ||
            document.querySelector('canvas[aria-label*="QR"]') ||
            document.querySelector('canvas[aria-label*="código"]')
        );
        if (hasQrCanvas) return true;

        const hasLandingDom = Boolean(
          document.querySelector(".landing-wrapper") ||
            document.querySelector('[data-testid="intro-md-beta-logo-dark"]') ||
            document.querySelector('[data-testid="intro-md-beta-logo-light"]') ||
            document.querySelector('[data-testid="link-device-qrcode-alt-linking-hint"]')
        );
        if (hasLandingDom) return true;

        const bodyText = String(document.body?.innerText || "").toLowerCase();
        return (
          bodyText.includes("vincule com número de telefone") ||
          bodyText.includes("link with phone number") ||
          bodyText.includes("use o whatsapp no seu computador") ||
          bodyText.includes("use whatsapp on your computer") ||
          bodyText.includes("etapas para conectar") ||
          bodyText.includes("steps to log in")
        );
      })
      .then((res) => Boolean(res))
      .catch(() => false),
    timeoutMs,
    false
  );
}

async function inspectMmzapDom(page, timeoutMs = 3_000) {
  const empty = { mmzapUiDetected: false, mmzapChipState: null, mmzapStatusLabel: null };
  if (!page || page.isClosed()) {
    return empty;
  }
  return withTimeout(
    page
      .evaluate(() => {
        const chip = document.querySelector("#mmzap-chip");
        if (!chip) {
          return { mmzapUiDetected: false, mmzapChipState: null, mmzapStatusLabel: null };
        }
        const cls = chip.className || "";
        const chipState = cls.includes("is-error")
          ? "is-error"
          : cls.includes("is-off")
            ? "is-off"
            : cls.includes("is-on")
              ? "is-on"
              : "connecting";
        const labelEl = chip.querySelector(".mmzap-chip-label");
        const label = labelEl ? String(labelEl.textContent || "").trim() : "";
        return {
          mmzapUiDetected: true,
          mmzapChipState: chipState,
          mmzapStatusLabel: label || null,
        };
      })
      .catch(() => empty),
    timeoutMs,
    empty
  );
}

function isChipStateOff(state) {
  return state === "is-off" || state === "off";
}

function isChipStateError(state) {
  return state === "is-error" || state === "error";
}

function readTunnelTelemetry(session) {
  const health = session?.tunnel?.getHealth?.() || null;
  if (!health) {
    return {
      proxyLatencyMs: session?.proxyLatencyMs ?? null,
      proxyErrorCount: 0,
      proxyHealthy: true,
      consecutiveErrors: 0,
      lastError: null,
    };
  }
  if (typeof health.lastLatencyMs === "number") {
    session.proxyLatencyMs = health.lastLatencyMs;
  }
  return {
    proxyLatencyMs: health.lastLatencyMs ?? session?.proxyLatencyMs ?? null,
    proxyErrorCount: Number(health.errorCount || 0),
    proxyHealthy: Boolean(health.healthy),
    consecutiveErrors: Number(health.consecutiveErrors || 0),
    lastError: health.lastError || null,
  };
}

function serializeSessionStatus(sess, rssMb = null) {
  const tunnel = readTunnelTelemetry(sess);
  return {
    instanceName: sess.instanceName,
    status: sess.status,
    needsExtensionSetup: Boolean(sess.needsExtensionSetup),
    mmzapUiDetected: Boolean(sess.mmzapUiDetected),
    mmzapChipState: sess.mmzapChipState ?? null,
    mmzapStatusLabel: sess.mmzapStatusLabel ?? null,
    sessionLoggedOut: Boolean(sess.sessionLoggedOut),
    mmzapWatchdogRecoveries: Number(sess.mmzapWatchdogRecoveries || 0),
    lastWatchdogCheckAt: sess.lastWatchdogCheckAt ?? null,
    proxyIp: sess.proxyIp ?? null,
    proxyLatencyMs: tunnel.proxyLatencyMs,
    proxyErrorCount: tunnel.proxyErrorCount,
    proxyHealthy: tunnel.proxyHealthy,
    slowMode: Boolean(sess.slowMode),
    rssMb,
    lastError: sess.lastError ?? null,
    uptimeSeconds: Math.round((Date.now() - sess.startedAtMs) / 1000),
    updatedAt: sess.updatedAt,
  };
}

function closeExtraPages(session) {
  if (!session?.context) return;
  try {
    for (const extraPage of session.context.pages()) {
      if (extraPage !== session.page) {
        void extraPage.close().catch(() => {});
      }
    }
  } catch {
    /* ignore */
  }
}

function clearSessionWatchdog(session) {
  if (!session) return;
  if (session.watchdogTimer) {
    clearInterval(session.watchdogTimer);
    session.watchdogTimer = null;
  }
}

function clearSessionTimers(session) {
  if (!session) return;
  if (session.timer) {
    clearTimeout(session.timer);
    session.timer = null;
  }
  clearSessionWatchdog(session);
}

async function runSessionWatchdogTick(session) {
  if (
    !session ||
    session.closing ||
    session.watchdogRunning ||
    session.ensuringMmzap ||
    session.status !== "running" ||
    sessions.get(session.instanceName) !== session
  ) {
    return;
  }

  session.watchdogRunning = true;
  try {
    closeExtraPages(session);

    if (!session.page || session.page.isClosed()) {
      session.lastError = "page_closed";
      await stopSession(session.instanceName, "page_closed");
      return;
    }

    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    session.lastWatchdogCheckAt = nowIso;

    // Atualiza saúde do túnel proxy e sinaliza falhas persistentes sem derrubar o worker
    const tunnel = readTunnelTelemetry(session);
    if (!tunnel.proxyHealthy && tunnel.consecutiveErrors >= 5) {
      if (!session.lastError || String(session.lastError).startsWith("proxy_")) {
        session.lastError = tunnel.lastError ? `proxy_error: ${tunnel.lastError}` : "proxy_unreachable";
      }
    } else if (tunnel.proxyHealthy && session.lastError && String(session.lastError).startsWith("proxy_")) {
      session.lastError = null;
    }

    const isAuthenticated = await detectWhatsAppLoggedIn(session.page);
    if (!isAuthenticated) {
      const isLoggedOutScreen = await detectWhatsAppLoggedOut(session.page);
      if (isLoggedOutScreen) {
        session.loggedOutStreak = (session.loggedOutStreak || 0) + 1;
        session.unhealthyDomStreak = 0;

        if (session.loggedOutStreak >= 2) {
          session.sessionLoggedOut = true;
          session.status = "qr_pending";
          session.lastError = "qr_required";
          session.qrCodeBase64 = null;
          session.mmzapUiDetected = false;
          session.mmzapChipState = null;
          session.mmzapStatusLabel = null;
          session.loggedOutStreak = 0;
          session.unhealthyDomStreak = 0;
          session.updatedAt = nowIso;

          await clearSavedLogoutMarker(path.join(getProfilesDir(), session.instanceName));
          clearSessionWatchdog(session);
          if (session.timer) clearTimeout(session.timer);
          session.timer = setTimeout(() => {
            void stopSession(session.instanceName, "whatsapp_web_logged_out");
          }, LOGOUT_GRACE_MS);
          if (typeof session.timer.unref === "function") session.timer.unref();

          console.warn(
            `[mmzap-worker] Watchdog detectou logout do WhatsApp Web em ${session.instanceName} (2 checks consecutivos) -> qr_pending / qr_required`
          );
        }
      }
      return;
    }

    // Sessão autenticada no WhatsApp Web
    session.loggedOutStreak = 0;
    session.sessionLoggedOut = false;
    if (session.lastError === "qr_required") {
      session.lastError = null;
    }

    const info = await inspectMmzapDom(session.page);
    session.mmzapUiDetected = info.mmzapUiDetected;
    session.mmzapChipState = info.mmzapChipState;
    session.mmzapStatusLabel = info.mmzapStatusLabel;
    session.updatedAt = nowIso;

    const chipOff = isChipStateOff(info.mmzapChipState);
    const chipError = isChipStateError(info.mmzapChipState);
    const isUnhealthy = !info.mmzapUiDetected || chipOff || chipError;

    if (!isUnhealthy) {
      session.unhealthyDomStreak = 0;
      return;
    }

    session.unhealthyDomStreak = (session.unhealthyDomStreak || 0) + 1;
    if (session.unhealthyDomStreak < 2) {
      return;
    }

    const canRecover =
      !session.lastWatchdogRecoveryAtMs ||
      nowMs - session.lastWatchdogRecoveryAtMs >= WATCHDOG_RECOVERY_COOLDOWN_MS;
    if (!canRecover) {
      return;
    }

    session.lastWatchdogRecoveryAtMs = nowMs;
    session.unhealthyDomStreak = 0;

    if (chipOff && info.mmzapUiDetected) {
      const chipLoc = session.page.locator("#mmzap-chip").first();
      const visible = await chipLoc.isVisible().catch(() => false);
      if (visible) {
        await chipLoc.click({ timeout: 5_000 }).catch(() => {});
        await new Promise((r) => setTimeout(r, computeSlowModeDelayMs(3_000, session.slowMode)));
      }

      const afterClick = await inspectMmzapDom(session.page);
      session.mmzapUiDetected = afterClick.mmzapUiDetected;
      session.mmzapChipState = afterClick.mmzapChipState;
      session.mmzapStatusLabel = afterClick.mmzapStatusLabel;
      session.mmzapWatchdogRecoveries = (session.mmzapWatchdogRecoveries || 0) + 1;
      session.lastWatchdogCheckAt = new Date().toISOString();
      session.updatedAt = session.lastWatchdogCheckAt;

      console.log(
        `[mmzap-worker] Watchdog reativou #mmzap-chip em ${session.instanceName} via clique (estado=${afterClick.mmzapChipState}, recuperações=${session.mmzapWatchdogRecoveries})`
      );
      return;
    }

    // !mmzapUiDetected ou is-error: recarrega WhatsApp Web uma vez e aguarda por #mmzap-chip
    await session.page
      .reload({ waitUntil: "domcontentloaded", timeout: 35_000 })
      .catch(() => {});

    let recovered = await inspectMmzapDom(session.page);
    const pollStepMs = computeSlowModeDelayMs(1_000, session.slowMode);
    for (let i = 0; i < 15; i++) {
      if (
        session.closing ||
        sessions.get(session.instanceName) !== session ||
        session.status !== "running"
      ) {
        break;
      }
      if (recovered.mmzapUiDetected && !isChipStateError(recovered.mmzapChipState)) {
        break;
      }
      await new Promise((r) => setTimeout(r, pollStepMs));
      recovered = await inspectMmzapDom(session.page);
    }

    session.mmzapUiDetected = recovered.mmzapUiDetected;
    session.mmzapChipState = recovered.mmzapChipState;
    session.mmzapStatusLabel = recovered.mmzapStatusLabel;
    session.mmzapWatchdogRecoveries = (session.mmzapWatchdogRecoveries || 0) + 1;
    session.lastWatchdogCheckAt = new Date().toISOString();
    session.updatedAt = session.lastWatchdogCheckAt;

    console.log(
      `[mmzap-worker] Watchdog recarregou WhatsApp Web em ${session.instanceName} (mmzapUiDetected=${recovered.mmzapUiDetected}, estado=${recovered.mmzapChipState}, recuperações=${session.mmzapWatchdogRecoveries})`
    );
  } catch (err) {
    console.warn(
      `[mmzap-worker] Erro transitório no watchdog de ${session.instanceName}:`,
      err instanceof Error ? err.message : String(err)
    );
  } finally {
    session.watchdogRunning = false;
  }
}

function startSessionWatchdog(session) {
  if (!session || session.closing) return;
  clearSessionWatchdog(session);
  const intervalMs = computeSlowModeDelayMs(WATCHDOG_INTERVAL_MS, session.slowMode);
  session.watchdogTimer = setInterval(() => {
    void runSessionWatchdogTick(session);
  }, intervalMs);
  if (typeof session.watchdogTimer.unref === "function") {
    session.watchdogTimer.unref();
  }
}

async function ensureMmzapInjected(session) {
  if (!session || session.ensuringMmzap || session.closing) return;
  session.ensuringMmzap = true;
  try {
    let info = await inspectMmzapDom(session.page);
    if (info.mmzapUiDetected) {
      session.mmzapUiDetected = true;
      session.mmzapChipState = info.mmzapChipState;
      session.mmzapStatusLabel = info.mmzapStatusLabel;
      session.updatedAt = new Date().toISOString();
      return;
    }

    // Contorna o limite de 10x2s (20s) do content.js da MMZap quando veio da tela de QR ou proxy lenta
    await session.page
      .reload({ waitUntil: "domcontentloaded", timeout: 35_000 })
      .catch(() => {});

    const injectPollMs = computeSlowModeDelayMs(1_000, session.slowMode);
    for (let i = 0; i < 15; i++) {
      if (session.closing || sessions.get(session.instanceName) !== session) break;
      await new Promise((r) => setTimeout(r, injectPollMs));
      info = await inspectMmzapDom(session.page);
      if (info.mmzapUiDetected) {
        break;
      }
    }

    session.mmzapUiDetected = info.mmzapUiDetected;
    session.mmzapChipState = info.mmzapChipState;
    session.mmzapStatusLabel = info.mmzapStatusLabel;
    session.updatedAt = new Date().toISOString();
  } finally {
    session.ensuringMmzap = false;
  }
}

async function captureQrDataUrl(page) {
  try {
    if (!page || page.isClosed()) return null;
    const qrLoc = page
      .locator('[data-ref] canvas, canvas[aria-label*="Scan"], [data-testid="qrcode"] canvas, canvas')
      .first();
    const visible = await qrLoc.isVisible().catch(() => false);
    if (visible) {
      const box = await qrLoc.boundingBox().catch(() => null);
      if (box && box.width >= 100 && box.height >= 100) {
        const buf = await qrLoc.screenshot({ type: "png" });
        return `data:image/png;base64,${buf.toString("base64")}`;
      }
    }
    const full = await page.screenshot({ type: "png" });
    return `data:image/png;base64,${full.toString("base64")}`;
  } catch {
    return null;
  }
}

async function launchBrowserSession({ safeName, clientId, mode, proxy, shiftDurationMinutes, slowMode = true }) {
  const profilesDir = getProfilesDir();
  await fs.mkdir(profilesDir, { recursive: true });
  const profileDir = path.join(profilesDir, safeName);
  await fs.mkdir(profileDir, { recursive: true });
  await cleanStaleLocks(profileDir);
  await clearSavedLogoutMarker(profileDir);

  const extStatus = await getExtensionStatus();
  const setupCompleted = await isSetupDone(profileDir);
  const requiresManualSetup = Boolean(extStatus.installed && extStatus.defaultPopup && !setupCompleted);

  if (mode === "start" && requiresManualSetup) {
    return {
      ok: false,
      needsExtensionSetup: true,
      error: "Configure a extensão MMZap pela 1ª vez antes de iniciar o turno.",
    };
  }

  let tunnel = null;
  if (proxy && proxy.server) {
    tunnel = await createAuthenticatedProxyTunnel(proxy);
  }

  const effectiveSlowMode = slowMode !== false;
  const fingerprint = buildChipBrowserFingerprint(safeName, { slowMode: effectiveSlowMode });
  const launchArgs = buildBrowserLaunchArgs(extStatus);

  let context;
  try {
    context = await chromium.launchPersistentContext(profileDir, {
      headless: false,
      args: launchArgs,
      userAgent: fingerprint.userAgent,
      viewport: { ...fingerprint.viewport },
      locale: "pt-BR",
      timezoneId: "America/Sao_Paulo",
      proxy: tunnel ? { server: tunnel.localUrl } : undefined,
      ignoreDefaultArgs: ["--disable-extensions", "--enable-automation"],
    });
  } catch (err) {
    if (tunnel) await tunnel.close().catch(() => {});
    throw err;
  }

  // Hardening anti-detecção 1:1 por chip: webdriver, window.chrome, idiomas, hardware/WebGL coerentes
  // (sem falsificação detectável de navigator.plugins como Array simples)
  if (typeof context.addInitScript === "function") {
    await context.addInitScript(applyStealthFingerprintInPage, fingerprint);
  }

  const existingPages = context.pages();
  const page = existingPages[0] || (await context.newPage());
  for (let i = 1; i < existingPages.length; i++) {
    await existingPages[i].close().catch(() => {});
  }

  // Evita aba duplicada ou popups abertos pelo chrome.runtime.onInstalled/window.open (poupa RAM)
  context.on("page", (extraPage) => {
    if (extraPage !== page) {
      void extraPage.close().catch(() => {});
    }
  });
  page.on("popup", (popupPage) => {
    if (popupPage !== page) {
      void popupPage.close().catch(() => {});
    }
  });
  page.on("dialog", (dialog) => {
    void dialog.dismiss().catch(() => {});
  });

  const session = {
    instanceName: safeName,
    clientId: String(clientId || ""),
    status: mode === "pair" ? "qr_pending" : mode === "setup" ? "setup" : "running",
    context,
    page,
    tunnel,
    proxyIp: proxy?.sourceHost || tunnel?.upstreamHost || null,
    proxyLatencyMs: null,
    qrCodeBase64: null,
    needsExtensionSetup: requiresManualSetup,
    shiftDurationMinutes: Math.max(5, Number(shiftDurationMinutes || 40)),
    slowMode: effectiveSlowMode,
    fingerprint,
    mmzapUiDetected: false,
    mmzapChipState: null,
    mmzapStatusLabel: null,
    sessionLoggedOut: false,
    mmzapWatchdogRecoveries: 0,
    lastWatchdogCheckAt: null,
    lastWatchdogRecoveryAtMs: null,
    loggedOutStreak: 0,
    unhealthyDomStreak: 0,
    ensuringMmzap: false,
    watchdogTimer: null,
    watchdogRunning: false,
    closing: false,
    startedAtMs: Date.now(),
    updatedAt: new Date().toISOString(),
    lastError: null,
    timer: null,
    mode,
  };

  sessions.set(safeName, session);

  const timeoutMs =
    mode === "pair"
      ? QR_TIMEOUT_MS
      : mode === "setup"
        ? 10 * 60 * 1000
        : Math.max(5, Number(shiftDurationMinutes || 45)) * 60 * 1000;

  session.timer = setTimeout(() => {
    void stopSession(safeName, mode === "pair" ? "qr_timeout" : "shift_timeout");
  }, timeoutMs);
  if (typeof session.timer.unref === "function") session.timer.unref();

  const cleanupOnUnexpectedExit = (reason) => {
    if (sessions.get(safeName) !== session) return;
    session.lastError = session.lastError || reason;
    clearSessionTimers(session);
    sessions.delete(safeName);
    if (session.tunnel) {
      void session.tunnel.close().catch(() => {});
    }
  };

  context.on("close", () => cleanupOnUnexpectedExit("context_closed"));
  const browser = context.browser?.();
  if (browser && typeof browser.on === "function") {
    browser.on("disconnected", () => cleanupOnUnexpectedExit("browser_disconnected"));
  }

  page.on("crash", () => {
    if (sessions.get(safeName) !== session || session.closing) return;
    console.warn(`[mmzap-worker] Aba do Chromium travou (crash) em ${safeName}; encerrando para liberar RAM.`);
    session.lastError = "page_crashed";
    void stopSession(safeName, "page_crashed");
  });

  page.on("close", () => {
    if (sessions.get(safeName) !== session || session.closing) return;
    session.lastError = session.lastError || "page_closed";
    void stopSession(safeName, "page_closed");
  });

  try {
    await page.goto("https://web.whatsapp.com", {
      waitUntil: "domcontentloaded",
      timeout: 35_000,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    session.lastError = msg;
    session.gotoError = msg;
  }

  return { ok: true, session };
}

export async function startPairingSession({
  instanceName,
  clientId,
  proxy,
  shiftDurationMinutes,
  resetProfile = false,
  slowMode = true,
}) {
  const safeName = sanitizeInstanceName(instanceName);
  const profileDir = path.join(getProfilesDir(), safeName);
  const existing = sessions.get(safeName);
  const existingIsDead = Boolean(
    existing &&
      (existing.sessionLoggedOut ||
        existing.status === "error" ||
        existing.status === "logged_out" ||
        existing.lastError === "qr_required")
  );
  const hasLoggedOutMarker = await fileExists(path.join(profileDir, ".mmzap-logged-out"));
  const shouldWipeBeforeLaunch = Boolean(resetProfile || existingIsDead || hasLoggedOutMarker);

  if (shouldWipeBeforeLaunch) {
    if (existing) {
      await stopSession(safeName, "re_pair_wipe");
    }
    await removeDirectoryWithRetry(profileDir);
  } else if (existing && existing.status !== "qr_pending") {
    await stopSession(safeName, "re_pair");
  } else if (existing) {
    if (existing.timer) clearTimeout(existing.timer);
    existing.timer = setTimeout(() => {
      void stopSession(safeName, "qr_timeout");
    }, QR_TIMEOUT_MS);
    if (typeof existing.timer.unref === "function") existing.timer.unref();
    return getPairingQr(safeName);
  }

  if (sessions.size >= MAX_CONCURRENT) {
    return {
      statusCode: 429,
      body: {
        error: `Limite de ${MAX_CONCURRENT} browser(s) simultâneo(s) atingido na VPS. Aguarde um turno encerrar.`,
        maxConcurrent: MAX_CONCURRENT,
      },
    };
  }

  const profileExistedBeforeLaunch = !shouldWipeBeforeLaunch && (await fileExists(profileDir));

  const launched = await launchBrowserSession({
    safeName,
    clientId,
    mode: "pair",
    proxy,
    shiftDurationMinutes: Number(shiftDurationMinutes || 40),
    slowMode,
  });

  if (!launched.ok) {
    return { statusCode: 400, body: launched };
  }

  await new Promise((r) => setTimeout(r, 2500));

  // Se existia perfil antigo no disco mas abriu deslogado/cookies expirados, limpa perfil e reabre QR limpo uma vez
  if (profileExistedBeforeLaunch && launched.session?.page && !launched.session.page.isClosed()) {
    const alreadyAuth = await detectWhatsAppLoggedIn(launched.session.page, 2_500);
    if (!alreadyAuth) {
      const expiredOnDisk = await detectWhatsAppLoggedOut(launched.session.page, 2_500);
      if (expiredOnDisk) {
        console.warn(
          `[mmzap-worker] Perfil antigo de ${safeName} abriu com sessão expirada; apagando perfil e gerando QR limpo.`
        );
        await stopSession(safeName, "stale_profile_wipe");
        await removeDirectoryWithRetry(profileDir);
        const cleanLaunched = await launchBrowserSession({
          safeName,
          clientId,
          mode: "pair",
          proxy,
          shiftDurationMinutes: Number(shiftDurationMinutes || 40),
          slowMode,
        });
        if (!cleanLaunched.ok) {
          return { statusCode: 400, body: cleanLaunched };
        }
        await new Promise((r) => setTimeout(r, 2500));
      }
    }
  }

  return getPairingQr(safeName);
}

export async function getPairingQr(instanceName) {
  const safeName = sanitizeInstanceName(instanceName);
  const session = sessions.get(safeName);
  if (!session) {
    return {
      statusCode: 200,
      body: {
        instanceName: safeName,
        status: "idle",
        qrCodeBase64: null,
        sessionLoggedOut: false,
        mmzapWatchdogRecoveries: 0,
        lastWatchdogCheckAt: null,
        proxyLatencyMs: null,
        updatedAt: new Date().toISOString(),
      },
    };
  }

  if (session.status === "running") {
    if (!session.ensuringMmzap && !session.watchdogRunning) {
      const info = await inspectMmzapDom(session.page);
      session.mmzapUiDetected = info.mmzapUiDetected;
      session.mmzapChipState = info.mmzapChipState;
      session.mmzapStatusLabel = info.mmzapStatusLabel;
    }
    return {
      statusCode: 200,
      body: {
        ...serializeSessionStatus(session),
        needsExtensionSetup: false,
        qrCodeBase64: null,
      },
    };
  }

  const loggedIn = await detectWhatsAppLoggedIn(session.page);
  if (loggedIn) {
    session.qrCodeBase64 = null;
    session.sessionLoggedOut = false;
    session.loggedOutStreak = 0;
    session.unhealthyDomStreak = 0;
    if (session.lastError === "qr_required") {
      session.lastError = null;
    }
    session.updatedAt = new Date().toISOString();

    if (session.needsExtensionSetup) {
      session.status = "needs_extension_setup";
      session.mode = "setup";
      clearSessionWatchdog(session);
      if (session.timer) clearTimeout(session.timer);
      session.timer = setTimeout(() => {
        void stopSession(safeName, "setup_timeout");
      }, 10 * 60 * 1000);
      if (typeof session.timer.unref === "function") session.timer.unref();
    } else {
      // Mantém o Chromium logado aberto e inicia o 1º turno MMZap automaticamente,
      // recarregando a aba para garantir que o content.js da extensão injete (janela de 20s).
      session.mode = "start";
      session.status = "running";
      if (session.timer) clearTimeout(session.timer);
      session.timer = setTimeout(() => {
        void stopSession(safeName, "shift_timeout");
      }, Math.max(5, session.shiftDurationMinutes || 40) * 60 * 1000);
      if (typeof session.timer.unref === "function") session.timer.unref();
      await ensureMmzapInjected(session);
      startSessionWatchdog(session);
    }

    return {
      statusCode: 200,
      body: {
        ...serializeSessionStatus(session),
        qrCodeBase64: null,
      },
    };
  }

  const qr = await captureQrDataUrl(session.page);
  session.qrCodeBase64 = qr;
  session.updatedAt = new Date().toISOString();

  return {
    statusCode: 200,
    body: {
      ...serializeSessionStatus(session),
      status: "qr_pending",
      qrCodeBase64: qr,
    },
  };
}

export function isAllowedWhatsappNavigationUrl(rawUrl) {
  try {
    const parsed = new URL(String(rawUrl || "").trim());
    return (
      parsed.protocol === "https:" &&
      parsed.hostname.toLowerCase() === "web.whatsapp.com" &&
      !parsed.username &&
      !parsed.password
    );
  } catch {
    return false;
  }
}

export async function openSetupSession({ instanceName, clientId, proxy, setupUrl }) {
  if (setupUrl && !isAllowedWhatsappNavigationUrl(setupUrl)) {
    return {
      statusCode: 400,
      body: { error: "setupUrl não permitida: apenas https://web.whatsapp.com é aceita." },
    };
  }
  const safeName = sanitizeInstanceName(instanceName);
  const existing = sessions.get(safeName);
  if (
    existing &&
    existing.status !== "running" &&
    existing.status !== "setup" &&
    existing.status !== "needs_extension_setup"
  ) {
    await stopSession(safeName, "enter_setup");
  }

  if (!sessions.has(safeName)) {
    if (sessions.size >= MAX_CONCURRENT) {
      return {
        statusCode: 429,
        body: {
          error: `Limite de ${MAX_CONCURRENT} browser(s) simultâneo(s) atingido na VPS.`,
          maxConcurrent: MAX_CONCURRENT,
        },
      };
    }

    const launched = await launchBrowserSession({
      safeName,
      clientId,
      mode: "setup",
      proxy,
      shiftDurationMinutes: 10,
    });
    if (!launched.ok) {
      return { statusCode: 400, body: launched };
    }
  }

  const session = sessions.get(safeName);
  const keepRunning = session.status === "running";
  if (!keepRunning) {
    session.status = "setup";
    session.mode = "setup";
    clearSessionWatchdog(session);
  }
  session.updatedAt = new Date().toISOString();

  if (setupUrl) {
    await session.page.goto(setupUrl, { waitUntil: "domcontentloaded", timeout: 20_000 }).catch(() => {});
  } else if (!keepRunning) {
    const extStatus = await getExtensionStatus();
    const serviceWorkers = session.context.serviceWorkers();
    const bgPages = session.context.backgroundPages();
    const firstUrl = serviceWorkers[0]?.url() || bgPages[0]?.url() || "";
    const extMatch = firstUrl.match(/^chrome-extension:\/\/([^/]+)/);

    if (extStatus.defaultPopup && extMatch?.[1]) {
      const extBase = `chrome-extension://${extMatch[1]}`;
      await session.page.goto(`${extBase}/${extStatus.defaultPopup}`, { timeout: 8000 }).catch(async () => {
        await session.page.goto("https://web.whatsapp.com", { waitUntil: "domcontentloaded", timeout: 20_000 }).catch(() => {});
      });
    } else {
      const curUrl = session.page.url() || "";
      if (!curUrl.startsWith("https://web.whatsapp.com")) {
        await session.page.goto("https://web.whatsapp.com", { waitUntil: "domcontentloaded", timeout: 25_000 }).catch(() => {});
      }
      await new Promise((r) => setTimeout(r, 2000));
    }
  }

  if (!session.ensuringMmzap && !session.watchdogRunning) {
    const info = await inspectMmzapDom(session.page);
    session.mmzapUiDetected = info.mmzapUiDetected;
    session.mmzapChipState = info.mmzapChipState;
    session.mmzapStatusLabel = info.mmzapStatusLabel;
    const isLoggedOut = await detectWhatsAppLoggedOut(session.page);
    if (isLoggedOut) {
      session.sessionLoggedOut = true;
    } else if (await detectWhatsAppLoggedIn(session.page)) {
      session.sessionLoggedOut = false;
    }
  }

  const shot = await session.page.screenshot({ type: "png" }).catch(() => null);
  return {
    statusCode: 200,
    body: {
      ...serializeSessionStatus(session),
      screenshotBase64: shot ? `data:image/png;base64,${shot.toString("base64")}` : null,
      updatedAt: new Date().toISOString(),
    },
  };
}

export async function getSessionScreenshot(instanceName) {
  const safeName = sanitizeInstanceName(instanceName);
  const session = sessions.get(safeName);
  if (!session) {
    return { statusCode: 404, body: { error: "Sessão não está aberta" } };
  }

  if (!session.ensuringMmzap && !session.watchdogRunning) {
    const info = await inspectMmzapDom(session.page);
    session.mmzapUiDetected = info.mmzapUiDetected;
    session.mmzapChipState = info.mmzapChipState;
    session.mmzapStatusLabel = info.mmzapStatusLabel;
    const isLoggedOut = await detectWhatsAppLoggedOut(session.page);
    if (isLoggedOut) {
      session.sessionLoggedOut = true;
    } else if (await detectWhatsAppLoggedIn(session.page)) {
      session.sessionLoggedOut = false;
    }
  }

  const shot = await session.page.screenshot({ type: "png" }).catch(() => null);
  return {
    statusCode: 200,
    body: {
      ...serializeSessionStatus(session),
      screenshotBase64: shot ? `data:image/png;base64,${shot.toString("base64")}` : null,
      updatedAt: new Date().toISOString(),
    },
  };
}

export async function sendSessionInput(instanceName, input) {
  const safeName = sanitizeInstanceName(instanceName);
  const session = sessions.get(safeName);
  if (!session) {
    return { statusCode: 404, body: { error: "Sessão não está aberta" } };
  }

  if (input?.type === "click" && typeof input.x === "number" && typeof input.y === "number") {
    await session.page.mouse.click(input.x, input.y).catch(() => {});
  } else if (input?.type === "text" && typeof input.text === "string") {
    await session.page.keyboard.type(input.text, { delay: computeSlowModeDelayMs(25, session.slowMode) }).catch(() => {});
  } else if (input?.type === "key" && typeof input.key === "string") {
    await session.page.keyboard.press(input.key).catch(() => {});
  } else if (input?.type === "goto" && typeof input.url === "string") {
    if (!isAllowedWhatsappNavigationUrl(input.url)) {
      return {
        statusCode: 400,
        body: { error: "URL não permitida em goto: apenas https://web.whatsapp.com é aceita." },
      };
    }
    await session.page.goto(input.url, { waitUntil: "domcontentloaded", timeout: 20_000 }).catch(() => {});
  }

  await new Promise((r) => setTimeout(r, computeSlowModeDelayMs(350, session.slowMode)));
  return getSessionScreenshot(safeName);
}

export async function startShiftSession({
  instanceName,
  clientId,
  proxy,
  shiftDurationMinutes,
  slowMode = true,
}) {
  const safeName = sanitizeInstanceName(instanceName);
  const effectiveSlowMode = slowMode !== false;
  const existing = sessions.get(safeName);
  if (existing && existing.status === "running" && !existing.sessionLoggedOut) {
    existing.slowMode = effectiveSlowMode;
    startSessionWatchdog(existing);
    return {
      statusCode: 200,
      body: serializeSessionStatus(existing),
    };
  }
  if (existing) {
    await stopSession(safeName, "restart_shift");
  }

  if (sessions.size >= MAX_CONCURRENT) {
    return {
      statusCode: 429,
      body: {
        error: `Limite de ${MAX_CONCURRENT} browser(s) simultâneo(s) atingido`,
        maxConcurrent: MAX_CONCURRENT,
      },
    };
  }

  const launched = await launchBrowserSession({
    safeName,
    clientId,
    mode: "start",
    proxy,
    shiftDurationMinutes: Number(shiftDurationMinutes || 45),
    slowMode: effectiveSlowMode,
  });

  if (!launched.ok) {
    return {
      statusCode: launched.needsExtensionSetup ? 409 : 400,
      body: launched,
    };
  }

  const session = launched.session;

  // Poll de hidratação para distinguir proxy lento de sessão deslogada ou aba morta (chrome-error://)
  let loggedIn = false;
  let qrVisible = false;
  let navigationFailed = Boolean(session.gotoError);
  const hydrationStepMs = computeSlowModeDelayMs(1_000, session.slowMode);

  if (!navigationFailed) {
    for (let attempt = 0; attempt < 20; attempt++) {
      if (session.closing || sessions.get(safeName) !== session) {
        return {
          statusCode: 500,
          body: {
            instanceName: safeName,
            status: "error",
            error: "Sessão do Chromium encerrou durante a inicialização do turno.",
          },
        };
      }

      const currentUrl = session.page.url() || "";
      if (currentUrl.startsWith("chrome-error://")) {
        navigationFailed = true;
        break;
      }

      loggedIn = await detectWhatsAppLoggedIn(session.page);
      if (loggedIn) break;

      qrVisible = await detectWhatsAppLoggedOut(session.page);
      if (qrVisible) break;

      await new Promise((r) => setTimeout(r, hydrationStepMs));
    }
  }

  if (qrVisible && !loggedIn) {
    const tunnel = readTunnelTelemetry(session);
    await stopSession(safeName, "whatsapp_web_logged_out");
    return {
      statusCode: 409,
      body: {
        instanceName: safeName,
        status: "qr_pending",
        sessionLoggedOut: true,
        mmzapWatchdogRecoveries: 0,
        lastWatchdogCheckAt: new Date().toISOString(),
        proxyIp: session.proxyIp,
        proxyLatencyMs: tunnel.proxyLatencyMs,
        lastError: "qr_required",
        error: "Sessão do WhatsApp Web desconectada; escaneie o QR Code novamente.",
      },
    };
  }

  if (!loggedIn) {
    const tunnel = readTunnelTelemetry(session);
    const currentUrl = session.page && !session.page.isClosed() ? session.page.url() || "" : "";
    const isProxyOrNavErr =
      navigationFailed ||
      currentUrl.startsWith("chrome-error://") ||
      currentUrl === "about:blank" ||
      tunnel.consecutiveErrors > 0;
    const reason = isProxyOrNavErr ? "whatsapp_web_proxy_error" : "whatsapp_web_hydration_timeout";
    const errDetail = session.gotoError || tunnel.lastError || null;
    await stopSession(safeName, reason);
    return {
      statusCode: isProxyOrNavErr ? 502 : 503,
      body: {
        instanceName: safeName,
        status: "error",
        sessionLoggedOut: false,
        mmzapWatchdogRecoveries: 0,
        lastWatchdogCheckAt: new Date().toISOString(),
        proxyIp: session.proxyIp,
        proxyLatencyMs: tunnel.proxyLatencyMs,
        lastError: reason,
        error: isProxyOrNavErr
          ? `Falha ao abrir WhatsApp Web pelo proxy${errDetail ? ` (${errDetail})` : ""}.`
          : "WhatsApp Web não concluiu o carregamento em 20s (proxy lento ou página travada).",
      },
    };
  }

  session.sessionLoggedOut = false;
  session.loggedOutStreak = 0;
  session.lastError = null;
  await ensureMmzapInjected(session);

  startSessionWatchdog(session);

  return {
    statusCode: 200,
    body: serializeSessionStatus(session),
  };
}

export async function getSessionStatus(instanceName) {
  const safeName = sanitizeInstanceName(instanceName);
  const sess = sessions.get(safeName);
  if (!sess) {
    return {
      statusCode: 200,
      body: {
        instanceName: safeName,
        status: "idle",
        needsExtensionSetup: false,
        mmzapUiDetected: false,
        mmzapChipState: null,
        mmzapStatusLabel: null,
        sessionLoggedOut: false,
        mmzapWatchdogRecoveries: 0,
        lastWatchdogCheckAt: null,
        proxyIp: null,
        proxyLatencyMs: null,
        rssMb: null,
        lastError: null,
        uptimeSeconds: 0,
        updatedAt: new Date().toISOString(),
      },
    };
  }

  const pid = sess.context?.browser?.()?.process?.()?.pid;
  const rssMb = await readLinuxProcessTreeRssMb(pid);
  if (sess.status === "running" && !sess.ensuringMmzap && !sess.watchdogRunning) {
    const info = await inspectMmzapDom(sess.page);
    sess.mmzapUiDetected = info.mmzapUiDetected;
    sess.mmzapChipState = info.mmzapChipState;
    sess.mmzapStatusLabel = info.mmzapStatusLabel;
  }

  return {
    statusCode: 200,
    body: serializeSessionStatus(sess, rssMb),
  };
}

async function clickFirstVisibleLocator(page, selectors, clickTimeoutMs = 900) {
  if (!page || page.isClosed()) return false;
  for (const selector of selectors) {
    try {
      const loc = page.locator(selector).first();
      const visible = await loc.isVisible().catch(() => false);
      if (visible) {
        await loc.click({ timeout: clickTimeoutMs });
        return true;
      }
    } catch {
      /* tenta próximo seletor */
    }
  }
  return false;
}

export async function attemptGracefulWhatsAppLogout(page, timeoutMs = GRACEFUL_LOGOUT_TIMEOUT_MS) {
  if (!page || page.isClosed()) return false;

  return withTimeout(
    (async () => {
      const authenticated = await detectWhatsAppLoggedIn(page, Math.min(1_500, timeoutMs));
      if (!authenticated) return false;

      const menuClicked = await clickFirstVisibleLocator(
        page,
        [
          '[data-testid="menu"]',
          'button[aria-label="Mais opções"]',
          'button[aria-label="More options"]',
          '[aria-label="Mais opções"]',
          '[aria-label="More options"]',
          'button[aria-label="Menu"]',
          'button[title="Menu"]',
          'span[data-icon="menu"]',
          'span[data-icon="more-refreshed"]',
        ],
        1_000
      );
      if (!menuClicked) return false;

      await new Promise((r) => setTimeout(r, 300));

      const logoutItemClicked = await clickFirstVisibleLocator(
        page,
        [
          '[data-testid="mi-logout"]',
          '[aria-label="Desconectar"]',
          '[aria-label="Log out"]',
          'div[role="button"]:has-text("Desconectar")',
          'div[role="button"]:has-text("Log out")',
          'li:has-text("Desconectar")',
          'li:has-text("Log out")',
          '[role="menuitem"]:has-text("Desconectar")',
          '[role="menuitem"]:has-text("Log out")',
        ],
        1_000
      );
      if (!logoutItemClicked) return false;

      await new Promise((r) => setTimeout(r, 350));

      const confirmed = await clickFirstVisibleLocator(
        page,
        [
          '[data-testid="popup-controls-ok"]',
          '[role="dialog"] button:has-text("Desconectar")',
          '[role="dialog"] button:has-text("Log out")',
          'button:has-text("Desconectar")',
          'button:has-text("Log out")',
        ],
        1_200
      );
      if (!confirmed) return false;

      await new Promise((r) => setTimeout(r, 600));
      return true;
    })().catch(() => false),
    timeoutMs,
    false
  );
}

function resetSessionMemoryState(session) {
  if (!session) return;
  session.qrCodeBase64 = null;
  session.screenshotBase64 = null;
  session.mmzapUiDetected = false;
  session.mmzapChipState = null;
  session.mmzapStatusLabel = null;
  session.needsExtensionSetup = false;
  session.loggedOutStreak = 0;
  session.unhealthyDomStreak = 0;
  session.lastError = null;
}

export async function stopSession(instanceName, reason = "manual_stop") {
  const safeName = sanitizeInstanceName(instanceName);
  const session = sessions.get(safeName);
  const shouldAutoWipeProfile =
    reason === "whatsapp_web_logged_out" || reason === "qr_required";

  if (!session) {
    if (shouldAutoWipeProfile) {
      await removeDirectoryWithRetry(path.join(getProfilesDir(), safeName));
    }
    return { statusCode: 200, body: { instanceName: safeName, status: "idle", reason } };
  }

  session.closing = true;
  clearSessionTimers(session);
  resetSessionMemoryState(session);
  sessions.delete(safeName);

  try {
    await session.context.close();
  } catch {}
  if (session.tunnel) {
    try {
      await session.tunnel.close();
    } catch {}
  }

  let profileWiped = false;
  if (shouldAutoWipeProfile) {
    const wipe = await removeDirectoryWithRetry(path.join(getProfilesDir(), safeName));
    profileWiped = wipe.wiped;
    console.warn(
      `[mmzap-worker] Auto-wipe de perfil executado em ${safeName} (reason=${reason}, wiped=${wipe.wiped}, existed=${wipe.existed}).`
    );
  }

  return {
    statusCode: 200,
    body: {
      instanceName: safeName,
      status: "idle",
      reason,
      profileWiped,
      updatedAt: new Date().toISOString(),
    },
  };
}

export async function logoutSession(instanceName) {
  const safeName = sanitizeInstanceName(instanceName);
  const session = sessions.get(safeName);
  let loggedOutFromWhatsApp = false;

  if (session) {
    session.closing = true;
    clearSessionTimers(session);
    if (session.page && !session.page.isClosed()) {
      loggedOutFromWhatsApp = await attemptGracefulWhatsAppLogout(
        session.page,
        GRACEFUL_LOGOUT_TIMEOUT_MS
      );
    }
    resetSessionMemoryState(session);
    session.sessionLoggedOut = true;
    await stopSession(safeName, "manual_logout");
  }

  const profileDir = path.join(getProfilesDir(), safeName);
  const wipe = await removeDirectoryWithRetry(profileDir);

  return {
    statusCode: 200,
    body: {
      ok: true,
      instanceName: safeName,
      loggedOutFromWhatsApp,
      profileWiped: wipe.wiped,
      profileDirExisted: wipe.existed,
    },
  };
}

export async function stopAllSessions(reason = "worker_shutdown") {
  const names = Array.from(sessions.keys());
  await Promise.allSettled(names.map((name) => stopSession(name, reason)));
}

export async function deleteSessionProfile(instanceName) {
  const safeName = sanitizeInstanceName(instanceName);
  await stopSession(safeName, "delete_profile");
  const wipe = await removeDirectoryWithRetry(path.join(getProfilesDir(), safeName));
  return {
    statusCode: 200,
    body: {
      ok: true,
      instanceName: safeName,
      profileWiped: wipe.wiped,
      profileDirExisted: wipe.existed,
    },
  };
}

const MAX_EXTENSION_ZIP_BYTES = 20 * 1024 * 1024;
const MAX_EXTENSION_UNCOMPRESSED_BYTES = 50 * 1024 * 1024;
const MAX_EXTENSION_ZIP_ENTRIES = 500;

export function validateZipArchiveBuffer(zipBuf, extractRoot = "/tmp/mmzap-extract") {
  if (!Buffer.isBuffer(zipBuf) || zipBuf.length < 22 || zipBuf.length > MAX_EXTENSION_ZIP_BYTES) {
    return { ok: false, error: "Arquivo ZIP inválido ou acima do limite de 20MB." };
  }
  if (zipBuf[0] !== 0x50 || zipBuf[1] !== 0x4b) {
    return { ok: false, error: "Cabeçalho ZIP inválido (assinatura PK ausente)." };
  }

  const minOffset = Math.max(0, zipBuf.length - 65557);
  let eocdOffset = -1;
  for (let i = zipBuf.length - 22; i >= minOffset; i--) {
    if (zipBuf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) {
    return { ok: false, error: "Diretório central do ZIP não encontrado." };
  }

  const totalEntries = zipBuf.readUInt16LE(eocdOffset + 10);
  const cdSize = zipBuf.readUInt32LE(eocdOffset + 12);
  const cdOffset = zipBuf.readUInt32LE(eocdOffset + 16);
  if (totalEntries > MAX_EXTENSION_ZIP_ENTRIES || cdOffset + cdSize > eocdOffset) {
    return { ok: false, error: "Estrutura ou quantidade de arquivos do ZIP inválida." };
  }

  const resolvedRoot = path.resolve(extractRoot);
  let cursor = cdOffset;
  let totalUncompressed = 0;

  for (let i = 0; i < totalEntries; i++) {
    if (cursor + 46 > cdOffset + cdSize || zipBuf.readUInt32LE(cursor) !== 0x02014b50) {
      return { ok: false, error: "Entrada do diretório central ZIP corrompida." };
    }
    const compression = zipBuf.readUInt16LE(cursor + 10);
    const uncompressedSize = zipBuf.readUInt32LE(cursor + 24);
    const nameLen = zipBuf.readUInt16LE(cursor + 28);
    const extraLen = zipBuf.readUInt16LE(cursor + 30);
    const commentLen = zipBuf.readUInt16LE(cursor + 32);
    const externalAttrs = zipBuf.readUInt32LE(cursor + 38);

    if (cursor + 46 + nameLen + extraLen + commentLen > cdOffset + cdSize) {
      return { ok: false, error: "Metadados de entrada ZIP inválidos." };
    }

    const entryName = zipBuf.subarray(cursor + 46, cursor + 46 + nameLen).toString("utf8");
    const unixMode = (externalAttrs >>> 16) & 0o170000;
    if (unixMode === 0o120000) {
      return { ok: false, error: `Link simbólico não permitido no ZIP (${entryName}).` };
    }
    if (
      !entryName ||
      entryName.includes("\0") ||
      entryName.includes("\\") ||
      entryName.startsWith("/") ||
      /^[a-zA-Z]:/.test(entryName) ||
      entryName.split("/").includes("..")
    ) {
      return { ok: false, error: `Caminho inválido no ZIP (Zip Slip bloqueado): ${entryName}` };
    }

    const resolvedTarget = path.resolve(resolvedRoot, entryName);
    if (resolvedTarget !== resolvedRoot && !resolvedTarget.startsWith(resolvedRoot + path.sep)) {
      return { ok: false, error: `Path traversal bloqueado no ZIP: ${entryName}` };
    }

    if (compression !== 0 && compression !== 8) {
      return { ok: false, error: `Método de compressão ZIP não suportado (${compression}).` };
    }
    totalUncompressed += uncompressedSize;
    if (totalUncompressed > MAX_EXTENSION_UNCOMPRESSED_BYTES) {
      return { ok: false, error: "Tamanho descomprimido do ZIP excede o limite de 50MB." };
    }

    cursor += 46 + nameLen + extraLen + commentLen;
  }

  return { ok: true, entries: totalEntries };
}

export async function installExtensionZipBase64(zipBase64) {
  const clean = String(zipBase64 || "").replace(/^data:[^;]+;base64,/, "").trim();
  if (!clean) {
    return { statusCode: 400, body: { error: "ZIP base64 vazio" } };
  }

  const zipBuf = Buffer.from(clean, "base64");
  const dataDir = getDataDir();
  const extensionDir = getExtensionDir();
  const tmpZip = path.join(dataDir, `mmzap-ext-${Date.now()}.zip`);
  const tmpExtract = path.join(dataDir, `mmzap-extract-${Date.now()}`);
  const zipCheck = validateZipArchiveBuffer(zipBuf, tmpExtract);
  if (!zipCheck.ok) {
    return { statusCode: 400, body: { error: zipCheck.error } };
  }

  await fs.mkdir(tmpExtract, { recursive: true });
  await fs.writeFile(tmpZip, zipBuf);

  try {
    await execFileAsync("unzip", ["-o", tmpZip, "-d", tmpExtract]);

    let sourceDir = tmpExtract;
    if (!(await fileExists(path.join(tmpExtract, "manifest.json")))) {
      const entries = await fs.readdir(tmpExtract, { withFileTypes: true });
      const firstDir = entries.find((e) => e.isDirectory());
      if (firstDir && (await fileExists(path.join(tmpExtract, firstDir.name, "manifest.json")))) {
        sourceDir = path.join(tmpExtract, firstDir.name);
      } else {
        return {
          statusCode: 400,
          body: { error: "manifest.json não encontrado no pacote ZIP da extensão." },
        };
      }
    }

    await fs.rm(extensionDir, { recursive: true, force: true });
    await fs.mkdir(path.dirname(extensionDir), { recursive: true });
    await fs.cp(sourceDir, extensionDir, { recursive: true });

    const ext = await getExtensionStatus();
    return { statusCode: 200, body: { ok: true, extension: ext } };
  } finally {
    await fs.rm(tmpZip, { force: true }).catch(() => {});
    await fs.rm(tmpExtract, { recursive: true, force: true }).catch(() => {});
  }
}

export async function runDailyNightlyRecycle(nowMs = Date.now()) {
  if (nightlyRecycleRunning) return { ok: false, reason: "already_running" };
  nightlyRecycleRunning = true;
  try {
    const { dayKey } = getBrazilDateParts(nowMs);
    await stopAllSessions("nightly_03h_brt_recycle");

    try {
      const profilesDir = getProfilesDir();
      const dataDir = getDataDir();
      const profileEntries = await fs.readdir(profilesDir, { withFileTypes: true }).catch(() => []);
      for (const entry of profileEntries) {
        if (entry.isDirectory()) {
          await cleanStaleLocks(path.join(profilesDir, entry.name));
        }
      }
      const dataEntries = await fs.readdir(dataDir, { withFileTypes: true }).catch(() => []);
      for (const entry of dataEntries) {
        if (/^mmzap-(ext|extract)-/.test(entry.name)) {
          await fs.rm(path.join(dataDir, entry.name), { recursive: true, force: true }).catch(() => {});
        }
      }
    } catch {
      /* limpeza best-effort */
    }

    lastNightlyRecycleDayKey = dayKey;
    lastNightlyRecycleAt = new Date(nowMs).toISOString();
    console.log(`[mmzap-worker] Reciclagem noturna 03h BRT concluída (${dayKey}).`);
    return { ok: true, dayKey, recycledAt: lastNightlyRecycleAt };
  } finally {
    nightlyRecycleRunning = false;
  }
}

export async function getHealthSnapshot() {
  const ext = await getExtensionStatus();
  const list = [];
  for (const sess of sessions.values()) {
    const pid = sess.context?.browser?.()?.process?.()?.pid;
    const rssMb = await readLinuxProcessTreeRssMb(pid);
    if (sess.status === "running" && !sess.ensuringMmzap && !sess.watchdogRunning) {
      const info = await inspectMmzapDom(sess.page);
      sess.mmzapUiDetected = info.mmzapUiDetected;
      sess.mmzapChipState = info.mmzapChipState;
      sess.mmzapStatusLabel = info.mmzapStatusLabel;
    }
    list.push(serializeSessionStatus(sess, rssMb));
  }

  return {
    ok: true,
    activeSessions: sessions.size,
    maxConcurrent: MAX_CONCURRENT,
    totalRssMb: Math.round((process.memoryUsage().rss / (1024 * 1024)) * 10) / 10,
    lastNightlyRecycleAt,
    extension: ext,
    sessions: list,
  };
}

// Watchdog de RAM (30s) + Reciclagem limpa agendada às 03h BRT
setInterval(() => {
  void (async () => {
    const nowMs = Date.now();
    if (shouldRunDailyRecycleBrt(nowMs, lastNightlyRecycleDayKey)) {
      await runDailyNightlyRecycle(nowMs);
      return;
    }

    for (const sess of Array.from(sessions.values())) {
      const pid = sess.context?.browser?.()?.process?.()?.pid;
      const rssMb = await readLinuxProcessTreeRssMb(pid);
      if (rssMb && rssMb > MAX_RSS_MB) {
        console.warn(`[mmzap-worker] Reciclando ${sess.instanceName}: RSS ${rssMb}MB > ${MAX_RSS_MB}MB`);
        await stopSession(sess.instanceName, "ram_watchdog_recycle");
      }
    }
  })();
}, 30_000).unref();
