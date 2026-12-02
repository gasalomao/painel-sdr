import { INTERNAL_SECRET_HEADER } from "@/lib/internal-auth";
import { supabaseAdmin } from "@/lib/supabase_admin";
import { isPrivateOrLocalHost } from "@/lib/url-guard";

export interface MmzapWorkerProxyInput {
  server: string;
  username?: string | null;
  password?: string | null;
  sourceHost?: string | null;
}

export interface MmzapWorkerSessionStatus {
  instanceName: string;
  status: string;
  qrCodeBase64?: string | null;
  screenshotBase64?: string | null;
  needsExtensionSetup?: boolean;
  mmzapUiDetected?: boolean;
  mmzapChipState?: string | null;
  mmzapStatusLabel?: string | null;
  sessionLoggedOut?: boolean;
  mmzapWatchdogRecoveries?: number;
  lastWatchdogCheckAt?: string | null;
  proxyLatencyMs?: number | null;
  proxyIp?: string | null;
  slowMode?: boolean;
  rssMb?: number | null;
  lastError?: string | null;
  uptimeSeconds?: number;
  updatedAt?: string;
}

export interface MmzapWorkerExtensionInfo {
  installed: boolean;
  name: string | null;
  version: string | null;
  source?: "builtin" | "override" | null;
}

export interface MmzapWorkerHealth {
  configured: boolean;
  reachable: boolean;
  activeSessions: number;
  maxConcurrent: number;
  totalRssMb?: number;
  extension?: MmzapWorkerExtensionInfo;
  sessions: MmzapWorkerSessionStatus[];
  error?: string;
}

export interface MmzapWorkerCallResult<T> {
  configured: boolean;
  ok: boolean;
  data?: T;
  error?: string;
  statusCode?: number;
}

export interface MmzapWorkerLogoutResult {
  ok: boolean;
  instanceName: string;
  loggedOutFromWhatsApp: boolean;
  profileWiped: boolean;
  profileDirExisted?: boolean;
  usedFallbackDelete?: boolean;
}

const MMZAP_CFG_TTL_MS = 15_000;
let _dbWorkerUrl: string | null = null;
let _dbWorkerSecret: string | null = null;
let _cfgLoadedAt = 0;
let _cfgInFlight: Promise<void> | null = null;

const METADATA_HOSTS = new Set([
  "169.254.169.254",
  "metadata.google.internal",
  "metadata",
  "100.100.100.200",
]);

function isAllowedWorkerUrl(parsed: URL): boolean {
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
  if (parsed.username || parsed.password) return false;
  const host = parsed.hostname.toLowerCase().trim().replace(/^\[|\]$/g, "");
  if (!host || METADATA_HOSTS.has(host)) return false;
  if (isPrivateOrLocalHost(host)) {
    // Permite `.local`/`.internal` apenas em suítes Vitest/testes unitários (ex: http://mmzap.local:3099, http://worker.internal:3099)
    const isTestEnv = process.env.VITEST === "true" || process.env.NODE_ENV === "test";
    if (isTestEnv && (host.endsWith(".local") || host.endsWith(".internal"))) return true;
    return false;
  }
  return true;
}

function normalizeWorkerUrl(raw: string | null | undefined): string | null {
  const clean = String(raw || "").trim();
  if (!clean) return null;
  try {
    const parsed = new URL(clean);
    if (!isAllowedWorkerUrl(parsed)) return null;
    return `${parsed.origin}${parsed.pathname}`.replace(/\/+$/, "");
  } catch {
    return null;
  }
}

function getEnvWorkerBaseUrl(): string | null {
  return normalizeWorkerUrl(
    process.env.MMZAP_WORKER_URL || process.env.MMZAP_BROWSER_WORKER_URL || ""
  );
}

function getEnvWorkerSecret(): string {
  const explicit = String(
    process.env.MMZAP_WORKER_SECRET ||
      process.env.MMZAP_BROWSER_WORKER_SECRET ||
      process.env.INTERNAL_SECRET ||
      ""
  ).trim();
  if (!explicit) return "";
  const serviceRole = String(process.env.SUPABASE_SERVICE_ROLE_KEY || "").trim();
  if (serviceRole && explicit === serviceRole) return "";
  return explicit;
}

/**
 * Invalida o cache em memória de `mmzap_worker_url` e `mmzap_worker_secret`
 * (ex: após o Admin atualizar as configurações sem rebuild).
 */
export function invalidateMmzapWorkerConfigCache(): void {
  _dbWorkerUrl = null;
  _dbWorkerSecret = null;
  _cfgLoadedAt = 0;
  _cfgInFlight = null;
}

async function loadMmzapWorkerCfg(force = false): Promise<void> {
  if (!force && _cfgLoadedAt > 0 && Date.now() - _cfgLoadedAt < MMZAP_CFG_TTL_MS) {
    return;
  }
  if (!force && _cfgInFlight) {
    return _cfgInFlight;
  }

  const run = async (): Promise<void> => {
    try {
      if (supabaseAdmin && typeof supabaseAdmin.from === "function") {
        const res = await supabaseAdmin
          .from("app_settings")
          .select("key,value")
          .in("key", ["mmzap_worker_url", "mmzap_worker_secret"]);
        const rows = Array.isArray(res?.data) ? res.data : [];
        let nextUrl: string | null = null;
        let nextSecret: string | null = null;
        for (const r of rows as Array<{ key?: string; value?: string | null }>) {
          const val = String(r?.value ?? "").trim();
          if (!val) continue;
          if (r.key === "mmzap_worker_url") nextUrl = normalizeWorkerUrl(val);
          if (r.key === "mmzap_worker_secret") nextSecret = val;
        }
        _dbWorkerUrl = nextUrl;
        _dbWorkerSecret = nextSecret;
      }
    } catch {
      /* mantém fallback de variáveis de ambiente */
    } finally {
      _cfgLoadedAt = Date.now();
      _cfgInFlight = null;
    }
  };

  _cfgInFlight = run();
  return _cfgInFlight;
}

/**
 * Lê configuração dinâmica do MMZap Browser Worker (`app_settings` com TTL 15s + fallback env).
 */
export async function getMmzapWorkerConfig(
  force = false
): Promise<{ url: string | null; secret: string; source: "db" | "env" | "none" }> {
  await loadMmzapWorkerCfg(force);
  const envUrl = getEnvWorkerBaseUrl();
  const url = _dbWorkerUrl || envUrl;
  const secret = _dbWorkerSecret || getEnvWorkerSecret();
  const source: "db" | "env" | "none" = _dbWorkerUrl ? "db" : envUrl ? "env" : "none";
  return { url, secret, source };
}

function getWorkerBaseUrl(): string | null {
  return _dbWorkerUrl || getEnvWorkerBaseUrl();
}

/**
 * Garante carregamento assíncrono da configuração do worker no banco (`app_settings`)
 * antes de verificar se o MMZap Browser Worker está configurado (corrige C5 pós-restart).
 */
export async function ensureMmzapWorkerConfigured(force = false): Promise<boolean> {
  await loadMmzapWorkerCfg(force);
  return Boolean(getWorkerBaseUrl());
}

/**
 * Snapshot síncrono de configuração em RAM/env.
 * Se o container acabou de reiniciar (`_cfgLoadedAt === 0`) e não há env, dispara
 * hidratação em background via `loadMmzapWorkerCfg()` para aquecer o cache.
 * Para decisões críticas (orquestrador/API), use `await ensureMmzapWorkerConfigured()`.
 */
export function isMmzapWorkerConfigured(): boolean {
  const configured = Boolean(getWorkerBaseUrl());
  if (!configured && _cfgLoadedAt === 0 && !_cfgInFlight) {
    void loadMmzapWorkerCfg(false).catch(() => {});
  }
  return configured;
}

export async function isMmzapWorkerConfiguredAsync(force = false): Promise<boolean> {
  return ensureMmzapWorkerConfigured(force);
}

async function callMmzapWorker<T>(
  path: string,
  method: "GET" | "POST" | "DELETE",
  body?: Record<string, unknown>,
  timeoutMs = 15_000
): Promise<MmzapWorkerCallResult<T>> {
  const { url: baseUrl, secret } = await getMmzapWorkerConfig();
  if (!baseUrl) {
    return { configured: false, ok: false, error: "MMZAP_WORKER_URL não configurada ou bloqueada (SSRF)" };
  }
  const serviceRole = String(process.env.SUPABASE_SERVICE_ROLE_KEY || "").trim();
  if (!secret || (serviceRole && secret === serviceRole)) {
    return { configured: true, ok: false, error: "MMZAP_WORKER_SECRET não configurado" };
  }

  const headers: Record<string, string> = {
    Accept: "application/json",
    [INTERNAL_SECRET_HEADER]: secret,
  };
  if (body) headers["Content-Type"] = "application/json";

  try {
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers,
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await res.text().catch(() => "");
    let parsed: T | undefined;
    if (text) {
      try {
        parsed = JSON.parse(text) as T;
      } catch {
        parsed = undefined;
      }
    }
    if (!res.ok) {
      const errMsg =
        (parsed as { error?: string } | undefined)?.error ||
        text.slice(0, 200) ||
        `HTTP ${res.status}`;
      return {
        configured: true,
        ok: false,
        statusCode: res.status,
        data: parsed,
        error: errMsg,
      };
    }
    return { configured: true, ok: true, statusCode: res.status, data: parsed };
  } catch (err) {
    return {
      configured: true,
      ok: false,
      error: err instanceof Error ? err.message : "Falha ao conectar no mmzap-browser-worker",
    };
  }
}

export async function getMmzapWorkerHealth(): Promise<MmzapWorkerHealth> {
  const cfg = await getMmzapWorkerConfig();
  if (!cfg.url) {
    return {
      configured: false,
      reachable: false,
      activeSessions: 0,
      maxConcurrent: 0,
      sessions: [],
    };
  }
  const res = await callMmzapWorker<{
    ok?: boolean;
    activeSessions?: number;
    maxConcurrent?: number;
    totalRssMb?: number;
    extension?: MmzapWorkerExtensionInfo;
    sessions?: MmzapWorkerSessionStatus[];
  }>("/health", "GET", undefined, 8000);

  if (!res.ok || !res.data) {
    return {
      configured: true,
      reachable: false,
      activeSessions: 0,
      maxConcurrent: 0,
      sessions: [],
      error: res.error || "Worker offline",
    };
  }

  return {
    configured: true,
    reachable: true,
    activeSessions: Number(res.data.activeSessions || 0),
    maxConcurrent: Number(res.data.maxConcurrent || 2),
    totalRssMb: typeof res.data.totalRssMb === "number" ? res.data.totalRssMb : undefined,
    extension: res.data.extension,
    sessions: Array.isArray(res.data.sessions) ? res.data.sessions : [],
  };
}

export async function startMmzapWorkerPairing(params: {
  instanceName: string;
  clientId: string;
  proxy?: MmzapWorkerProxyInput | null;
  shiftDurationMinutes?: number;
  resetProfile?: boolean;
  slowMode?: boolean;
}): Promise<MmzapWorkerCallResult<MmzapWorkerSessionStatus>> {
  return callMmzapWorker<MmzapWorkerSessionStatus>(
    `/sessions/${encodeURIComponent(params.instanceName)}/pair`,
    "POST",
    {
      clientId: params.clientId,
      proxy: params.proxy || null,
      shiftDurationMinutes: params.shiftDurationMinutes,
      resetProfile: Boolean(params.resetProfile),
      slowMode: params.slowMode !== false,
    },
    25_000
  );
}

export async function getMmzapWorkerPairingQr(
  instanceName: string
): Promise<MmzapWorkerCallResult<MmzapWorkerSessionStatus>> {
  return callMmzapWorker<MmzapWorkerSessionStatus>(
    `/sessions/${encodeURIComponent(instanceName)}/qr`,
    "GET",
    undefined,
    12_000
  );
}

export async function openMmzapWorkerSetupWindow(params: {
  instanceName: string;
  clientId: string;
  proxy?: MmzapWorkerProxyInput | null;
  setupUrl?: string;
}): Promise<MmzapWorkerCallResult<MmzapWorkerSessionStatus>> {
  return callMmzapWorker<MmzapWorkerSessionStatus>(
    `/sessions/${encodeURIComponent(params.instanceName)}/setup`,
    "POST",
    {
      clientId: params.clientId,
      proxy: params.proxy || null,
      setupUrl: params.setupUrl || undefined,
    },
    25_000
  );
}

export async function startMmzapWorkerShift(params: {
  instanceName: string;
  clientId: string;
  proxy?: MmzapWorkerProxyInput | null;
  shiftDurationMinutes: number;
  slowMode?: boolean;
}): Promise<MmzapWorkerCallResult<MmzapWorkerSessionStatus>> {
  return callMmzapWorker<MmzapWorkerSessionStatus>(
    `/sessions/${encodeURIComponent(params.instanceName)}/start`,
    "POST",
    {
      clientId: params.clientId,
      proxy: params.proxy || null,
      shiftDurationMinutes: params.shiftDurationMinutes,
      slowMode: params.slowMode !== false,
    },
    25_000
  );
}

export async function stopMmzapWorkerSession(
  instanceName: string,
  reason = "governor_stop"
): Promise<MmzapWorkerCallResult<MmzapWorkerSessionStatus>> {
  return callMmzapWorker<MmzapWorkerSessionStatus>(
    `/sessions/${encodeURIComponent(instanceName)}/stop`,
    "POST",
    { reason },
    15_000
  );
}

export async function deleteMmzapWorkerSession(
  instanceName: string
): Promise<MmzapWorkerCallResult<{ ok: boolean }>> {
  return callMmzapWorker<{ ok: boolean }>(
    `/sessions/${encodeURIComponent(instanceName)}`,
    "DELETE",
    undefined,
    15_000
  );
}

export async function logoutMmzapWorkerSession(
  instanceName: string
): Promise<MmzapWorkerCallResult<MmzapWorkerLogoutResult>> {
  const res = await callMmzapWorker<Partial<MmzapWorkerLogoutResult>>(
    `/sessions/${encodeURIComponent(instanceName)}/logout`,
    "POST",
    {},
    20_000
  );

  if (!res.configured) {
    return { configured: false, ok: false, error: res.error };
  }

  if (res.ok) {
    return {
      configured: true,
      ok: true,
      statusCode: res.statusCode ?? 200,
      data: {
        ok: true,
        instanceName: String(res.data?.instanceName || instanceName),
        loggedOutFromWhatsApp: Boolean(res.data?.loggedOutFromWhatsApp),
        profileWiped: res.data?.profileWiped !== false,
        profileDirExisted: res.data?.profileDirExisted,
        usedFallbackDelete: false,
      },
    };
  }

  if (res.statusCode === 404) {
    const fallback = await deleteMmzapWorkerSession(instanceName);
    if (fallback.ok || fallback.statusCode === 404) {
      return {
        configured: true,
        ok: true,
        statusCode: fallback.statusCode ?? 200,
        data: {
          ok: true,
          instanceName,
          loggedOutFromWhatsApp: false,
          profileWiped: true,
          profileDirExisted: fallback.statusCode !== 404,
          usedFallbackDelete: true,
        },
      };
    }
    return {
      configured: true,
      ok: false,
      statusCode: fallback.statusCode,
      error: fallback.error || "Falha ao remover perfil no worker (fallback DELETE).",
    };
  }

  return {
    configured: true,
    ok: false,
    statusCode: res.statusCode,
    error: res.error || "Falha ao desconectar sessão MMZap no worker.",
  };
}

export async function markMmzapWorkerSetupDone(
  instanceName: string
): Promise<MmzapWorkerCallResult<{ ok: boolean; needsExtensionSetup: boolean }>> {
  return callMmzapWorker<{ ok: boolean; needsExtensionSetup: boolean }>(
    `/sessions/${encodeURIComponent(instanceName)}/setup-complete`,
    "POST",
    {},
    10_000
  );
}

export async function getMmzapWorkerSessionStatus(
  instanceName: string
): Promise<MmzapWorkerCallResult<MmzapWorkerSessionStatus>> {
  return callMmzapWorker<MmzapWorkerSessionStatus>(
    `/sessions/${encodeURIComponent(instanceName)}/status`,
    "GET",
    undefined,
    10_000
  );
}

export async function getMmzapWorkerScreenshot(
  instanceName: string
): Promise<
  MmzapWorkerCallResult<
    Partial<MmzapWorkerSessionStatus> & { screenshotBase64?: string | null; status?: string }
  >
> {
  return callMmzapWorker<
    Partial<MmzapWorkerSessionStatus> & { screenshotBase64?: string | null; status?: string }
  >(
    `/sessions/${encodeURIComponent(instanceName)}/screenshot`,
    "GET",
    undefined,
    12_000
  );
}

export async function sendMmzapWorkerInput(
  instanceName: string,
  input: { type: "click" | "text" | "key" | "goto"; x?: number; y?: number; text?: string; key?: string; url?: string }
): Promise<
  MmzapWorkerCallResult<
    Partial<MmzapWorkerSessionStatus> & { screenshotBase64?: string | null; status?: string }
  >
> {
  return callMmzapWorker<
    Partial<MmzapWorkerSessionStatus> & { screenshotBase64?: string | null; status?: string }
  >(
    `/sessions/${encodeURIComponent(instanceName)}/input`,
    "POST",
    input as Record<string, unknown>,
    15_000
  );
}

export async function uploadMmzapExtensionZip(
  zipBase64: string
): Promise<MmzapWorkerCallResult<{ ok: boolean; extension?: { installed: boolean; name: string | null; version: string | null } }>> {
  return callMmzapWorker(
    "/extensions/upload",
    "POST",
    { zipBase64 },
    30_000
  );
}
