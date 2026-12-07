/**
 * ig-browser-worker — Gerenciador de sessão Playwright (Fase 3 Opt-In · Contas Secundárias)
 *
 * REGRAS INVIOLÁVEIS DE SEGURANÇA E ANTI-BAN:
 * 1. BLOQUEIO DURO sem proxy residencial/4G BR dedicado (rejeita direct, localhost, RFC1918 e datacenter).
 * 2. Fingerprint único determinístico 1:1 por conta (User-Agent, viewport, hardware, WebGL, timezone BRT).
 * 3. Abre `https://www.instagram.com/<handle>/` (NUNCA `ig.me/m/` em desktop — evita 404).
 * 4. Pré-interação humana leve opcional + digitação caractere-a-caractere com jitter + `slowMode` (2x).
 * 5. Circuit Breaker imediato ao detectar `Action Blocked` / `Try Again Later` / `checkpoint_required` / `challenge` / `selfie`.
 * 6. REGRA DE OURO: envia SOMENTE a 1ª DM fria (texto puro, ZERO link) e encerra — ZERO polling de inbox!
 *    Toda conversa pós-resposta acontece 100% na API Oficial Meta Gratuita (`/api/webhooks/instagram`).
 */

import crypto from "node:crypto";
import dns from "node:dns/promises";
import fs from "node:fs/promises";
import net from "node:net";
import path from "node:path";

const DEFAULT_DATA_DIR = path.resolve(process.env.DATA_DIR || "./data-ig-worker");
const MAX_CONCURRENT_BROWSERS = Math.max(
  1,
  Math.min(2, Number(process.env.IG_MAX_CONCURRENT_BROWSERS || 1) || 1),
);
const ACTION_BLOCKED_COOLDOWN_MS = 48 * 60 * 60 * 1000; // 48h

const VIEWPORT_POOL = Object.freeze([
  Object.freeze({ width: 1366, height: 768 }),
  Object.freeze({ width: 1440, height: 900 }),
  Object.freeze({ width: 1536, height: 864 }),
  Object.freeze({ width: 1920, height: 1080 }),
]);

const FINGERPRINT_PROFILES = Object.freeze([
  Object.freeze({
    os: "windows",
    platform: "Win32",
    chromeMajor: 132,
    userAgent:
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/132.0.0.0 Safari/537.36",
    hardwareConcurrency: 4,
    deviceMemory: 8,
    webglVendor: "Google Inc. (Intel)",
    webglRenderer: "ANGLE (Intel, Intel(R) UHD Graphics 620 Direct3D11 vs_5_0 ps_5_0, D3D11)",
  }),
  Object.freeze({
    os: "windows",
    platform: "Win32",
    chromeMajor: 133,
    userAgent:
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/133.0.0.0 Safari/537.36",
    hardwareConcurrency: 8,
    deviceMemory: 8,
    webglVendor: "Google Inc. (Intel)",
    webglRenderer: "ANGLE (Intel, Intel(R) Iris(R) Xe Graphics Direct3D11 vs_5_0 ps_5_0, D3D11)",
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
]);

const ALLOWED_PROXY_TYPES = new Set([
  "residential",
  "residential_br",
  "mobile",
  "mobile_br",
  "4g",
  "4g_br",
  "isp_br",
]);

const DATACENTER_HOST_RE =
  /(?:amazonaws|compute\.internal|digitalocean|hetzner|vultr|linode|akamai|ovh\.|contabo|oraclecloud|googleusercontent|cloudapp\.azure|datacenter|vps\.|hostinger|locaweb|kinghost|direct)/i;

const URL_OR_DOMAIN_RE =
  /(?:https?:\/\/|www\.|wa\.me\/|ig\.me\/|bit\.ly\/|linktr\.ee\/|\b[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.(?:com\.br|com|net|org|gov\.br|br|io|app|site|me|co|dev|online|store|shop|ai)\b)/i;

const SELFIE_PATTERNS = [
  /video\s+selfie/i,
  /selfie\s+em\s+v[ií]deo/i,
  /take\s+a\s+video\s+selfie/i,
  /confirm\s+your\s+identity/i,
  /reconhecimento\s+facial/i,
  /submit\s+a\s+selfie/i,
];

const CHECKPOINT_PATTERNS = [
  /checkpoint_required/i,
  /challenge_required/i,
  /\/challenge\//i,
  /\/accounts\/suspended/i,
  /suspicious\s+login/i,
  /tentativa\s+de\s+login\s+suspeita/i,
  /confirm\s+it'?s\s+you/i,
  /confirme\s+que\s+[eé]\s+voc[eê]/i,
  /we\s+detected\s+unusual\s+activity/i,
  /detectamos\s+atividade\s+incomum/i,
  /security\s+code/i,
  /c[oó]digo\s+de\s+seguran[cç]a/i,
];

const ACTION_BLOCKED_PATTERNS = [
  /action\s+blocked/i,
  /a[cç][aã]o\s+bloqueada/i,
  /try\s+again\s+later/i,
  /tente\s+novamente\s+mais\s+tarde/i,
  /feedback_required/i,
  /we\s+restrict\s+certain\s+activity/i,
  /limitamos\s+a\s+frequ[eê]ncia/i,
  /you\s+can'?t\s+send\s+messages\s+right\s+now/i,
  /temporarily\s+blocked/i,
  /bloqueado\s+temporariamente/i,
];

const ACCOUNT_STATE_IDLE_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_TRACKED_ACCOUNT_STATES = 500;
const BRT_DAY_FORMATTER = new Intl.DateTimeFormat("en-CA", {
  timeZone: "America/Sao_Paulo",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

export function getBrtDayKey(now = new Date()) {
  return BRT_DAY_FORMATTER.format(now);
}

/** @type {Map<string, any>} */
const accountStates = new Map();
/** @type {Map<string, any>} */
const activeBrowsers = new Map();

function sanitizeAccountId(raw) {
  const clean = String(raw || "")
    .trim()
    .replace(/[^a-zA-Z0-9._-]/g, "_")
    .slice(0, 80);
  if (!clean) throw new Error("accountId inválido.");
  return clean;
}

export function pruneAccountStates(nowMs = Date.now()) {
  for (const [id, entry] of accountStates.entries()) {
    if (!entry || entry.inFlight || activeBrowsers.has(id)) continue;
    if (entry.status === "stopped") {
      accountStates.delete(id);
      continue;
    }
    const lastAccessAt = Number(entry.lastAccessAt || 0);
    const expiredIdle = entry.status === "idle" && lastAccessAt > 0 && nowMs - lastAccessAt > ACCOUNT_STATE_IDLE_TTL_MS;
    const actionBlockExpired =
      entry.status === "paused_action_blocked" &&
      entry.actionBlockedUntil &&
      new Date(entry.actionBlockedUntil).getTime() <= nowMs &&
      lastAccessAt > 0 &&
      nowMs - lastAccessAt > ACCOUNT_STATE_IDLE_TTL_MS;
    if (expiredIdle || actionBlockExpired) {
      accountStates.delete(id);
    }
  }
  while (accountStates.size > MAX_TRACKED_ACCOUNT_STATES) {
    let evicted = false;
    for (const [id, entry] of accountStates.entries()) {
      if (!entry?.inFlight && !activeBrowsers.has(id)) {
        accountStates.delete(id);
        evicted = true;
        break;
      }
    }
    if (!evicted) break;
  }
}

function getOrCreateAccountState(accountId, now = new Date()) {
  const nowMs = now.getTime();
  pruneAccountStates(nowMs);
  const id = sanitizeAccountId(accountId);
  const todayKey = getBrtDayKey(now);
  let state = accountStates.get(id);
  if (!state) {
    state = {
      accountId: id,
      status: "idle", // idle | sending | paused_action_blocked | stopped_checkpoint | retired_selfie | stopped
      sentToday: 0,
      sentLastHour: 0,
      dayKey: todayKey,
      hourTimestamps: [],
      lastSentAt: null,
      lastHandle: null,
      lastCode: null,
      lastError: null,
      actionBlockedUntil: null,
      checkpointTriggeredAt: null,
      selfieBlocked: false,
      inFlight: false,
      lastAccessAt: nowMs,
      fingerprint: buildAccountBrowserFingerprint(id),
    };
    accountStates.set(id, state);
  }
  state.lastAccessAt = nowMs;
  if (state.dayKey !== todayKey) {
    state.dayKey = todayKey;
    state.sentToday = 0;
  }
  const oneHourAgo = nowMs - 60 * 60 * 1000;
  state.hourTimestamps = state.hourTimestamps.filter((ts) => ts >= oneHourAgo);
  state.sentLastHour = state.hourTimestamps.length;
  return state;
}

function isPrivateOrLoopbackHost(hostname) {
  const lower = String(hostname || "").trim().toLowerCase();
  if (!lower || lower === "localhost" || lower.endsWith(".local") || lower.endsWith(".internal")) {
    return true;
  }
  const cleanIp = lower.replace(/^\[|\]$/g, "");
  const ipVer = net.isIP(cleanIp);
  if (ipVer === 4) {
    const parts = cleanIp.split(".").map(Number);
    if (parts[0] === 10 || parts[0] === 127 || parts[0] === 0) return true;
    if (parts[0] === 169 && parts[1] === 254) return true;
    if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return true;
    if (parts[0] === 192 && parts[1] === 168) return true;
    if (parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127) return true;
  } else if (ipVer === 6) {
    if (cleanIp === "::1" || cleanIp.startsWith("fc") || cleanIp.startsWith("fd") || cleanIp.startsWith("fe80")) {
      return true;
    }
  }
  return false;
}

/**
 * BLOQUEIO DURO DE PROXY:
 * Rejeita conexão direta (sem proxy), localhost/RFC1918 e proxies de datacenter.
 * Exige proxy residencial ou 4G BR dedicado.
 */
export function validateDedicatedBrProxy(proxyUrl, proxyType) {
  const rawUrl = String(proxyUrl || "").trim();
  if (!rawUrl || /^direct$/i.test(rawUrl) || /^none$/i.test(rawUrl)) {
    return {
      ok: false,
      code: "proxy_required",
      error: "Proxy residencial ou 4G BR dedicado é obrigatório no ig-browser-worker (conexão direta bloqueada).",
    };
  }

  const normalizedType = String(proxyType || "").trim().toLowerCase();
  if (normalizedType === "datacenter" || normalizedType === "direct" || normalizedType === "vps") {
    return {
      ok: false,
      code: "proxy_required",
      error: "Proxy de datacenter/VPS rejeitado — configure um proxy residencial ou 4G BR dedicado.",
    };
  }
  if (normalizedType && !ALLOWED_PROXY_TYPES.has(normalizedType)) {
    return {
      ok: false,
      code: "proxy_required",
      error: `Tipo de proxy "${normalizedType}" não aceito. Use residential_br, mobile_br ou 4g_br.`,
    };
  }

  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return {
      ok: false,
      code: "proxy_required",
      error: "URL de proxy inválida. Informe http://user:pass@host:porta ou socks5://...",
    };
  }

  if (!["http:", "https:", "socks5:"].includes(parsed.protocol)) {
    return {
      ok: false,
      code: "proxy_required",
      error: `Protocolo de proxy não suportado (${parsed.protocol}).`,
    };
  }

  if (isPrivateOrLoopbackHost(parsed.hostname)) {
    return {
      ok: false,
      code: "proxy_required",
      error: "Host de proxy local/privado rejeitado por segurança.",
    };
  }

  if (DATACENTER_HOST_RE.test(parsed.hostname)) {
    return {
      ok: false,
      code: "proxy_required",
      error: "Hostname de proxy identificado como datacenter/nuvem — bloqueado pelo Anti-Ban IG.",
    };
  }

  return {
    ok: true,
    proxy: {
      server: `${parsed.protocol}//${parsed.hostname}${parsed.port ? `:${parsed.port}` : ""}`,
      ...(parsed.username ? { username: decodeURIComponent(parsed.username) } : {}),
      ...(parsed.password ? { password: decodeURIComponent(parsed.password) } : {}),
    },
  };
}

export async function resolveAndPinDedicatedBrProxy(proxyUrl, proxyType, lookupFn = dns.lookup) {
  const base = validateDedicatedBrProxy(proxyUrl, proxyType);
  if (!base.ok) return base;

  const parsed = new URL(base.proxy.server);
  const host = parsed.hostname;
  if (net.isIP(host.replace(/^\[|\]$/g, "")) !== 0) {
    return base;
  }

  let resolved;
  try {
    resolved = await lookupFn(host, { all: true });
  } catch {
    return {
      ok: false,
      code: "proxy_required",
      error: `Falha ao resolver DNS do proxy ${host}.`,
    };
  }

  if (!Array.isArray(resolved) || resolved.length === 0) {
    return {
      ok: false,
      code: "proxy_required",
      error: `DNS do proxy ${host} não retornou endereços.`,
    };
  }

  for (const addr of resolved) {
    if (isPrivateOrLoopbackHost(addr.address)) {
      return {
        ok: false,
        code: "proxy_required",
        error: `DNS do proxy resolveu para IP privado/loopback bloqueado (${addr.address}).`,
      };
    }
  }

  // Proxies HTTPS exigem hostname original para handshake TLS/SNI válido.
  if (parsed.protocol === "https:") {
    return base;
  }

  const pinnedIp = resolved[0].address;
  const formattedIp = net.isIP(pinnedIp) === 6 ? `[${pinnedIp}]` : pinnedIp;
  return {
    ok: true,
    proxy: {
      ...base.proxy,
      server: `${parsed.protocol}//${formattedIp}${parsed.port ? `:${parsed.port}` : ""}`,
    },
  };
}

/**
 * Fingerprint determinístico 1:1 por conta (preservado entre reinícios da mesma conta).
 */
export function buildAccountBrowserFingerprint(accountId, opts = {}) {
  const seed = String(accountId || "default").trim().toLowerCase() || "default";
  const digest = crypto.createHash("sha256").update(`ig-worker-fp-v1:${seed}`).digest();
  const profileIdx = digest.readUInt32BE(0) % FINGERPRINT_PROFILES.length;
  const viewportIdx = digest.readUInt32BE(4) % VIEWPORT_POOL.length;
  const base = FINGERPRINT_PROFILES[profileIdx];
  const viewport = VIEWPORT_POOL[viewportIdx];

  return {
    accountId: seed,
    os: base.os,
    platform: base.platform,
    chromeMajor: base.chromeMajor,
    userAgent: base.userAgent,
    viewport: { width: viewport.width, height: viewport.height },
    hardwareConcurrency: base.hardwareConcurrency,
    deviceMemory: base.deviceMemory,
    webglVendor: base.webglVendor,
    webglRenderer: base.webglRenderer,
    locale: "pt-BR",
    timezoneId: "America/Sao_Paulo",
    languages: ["pt-BR", "pt", "en-US", "en"],
    slowMode: opts.slowMode !== false,
  };
}

export function normalizeTargetHandle(rawHandle) {
  const clean = String(rawHandle || "")
    .trim()
    .replace(/^https?:\/\/(?:www\.)?instagram\.com\/(?:_u\/)?/i, "")
    .replace(/^ig-pending:/i, "")
    .replace(/^@+/, "")
    .replace(/[/?#].*$/, "")
    .trim()
    .toLowerCase();
  if (!/^[a-z0-9._]{1,30}$/.test(clean) || clean.startsWith(".") || clean.endsWith(".") || clean.includes("..")) {
    return null;
  }
  return clean;
}

export function validateFirstDmMessage(rawMessage) {
  const text = String(rawMessage || "").trim();
  if (!text) {
    return { ok: false, code: "invalid_message", error: "Mensagem da 1ª DM fria não pode estar vazia." };
  }
  if (text.length > 280) {
    return {
      ok: false,
      code: "invalid_message",
      error: "1ª DM fria excedeu 280 caracteres (mantenha curta, 1-2 linhas, para evitar spam/Action Blocked).",
    };
  }
  if (URL_OR_DOMAIN_RE.test(text)) {
    return {
      ok: false,
      code: "invalid_message",
      error: "Links e domínios são proibidos na 1ª DM fria (Regra do Convite Único do Instagram).",
    };
  }
  return { ok: true, text };
}

/**
 * Avalia os limites do Reputation Governor Anti-Ban do worker (alinhado ao dossiê #115).
 */
export function evaluateWorkerGovernor(params) {
  const nowMs = params.nowMs ?? Date.now();
  const ageDays = Math.max(0, Number(params.accountAgeDays || 0));
  const sentToday = Math.max(0, Number(params.sentToday || 0));
  const sentLastHour = Math.max(0, Number(params.sentLastHour || 0));

  const tier = ageDays < 30 ? "new" : ageDays < 90 ? "warm" : "mature";
  const dailyCap = tier === "new" ? 0 : tier === "warm" ? 12 : 25;
  const hourlyCap = tier === "new" ? 0 : tier === "warm" ? 4 : 6;

  if (params.selfieBlocked) {
    return {
      allowed: false,
      code: "selfie_required",
      tier,
      dailyCap,
      hourlyCap,
      error: "Conta retirada permanentemente do browser worker após pedido de Selfie em Vídeo.",
    };
  }
  if (params.checkpointTriggeredAt) {
    return {
      allowed: false,
      code: "checkpoint_required",
      tier,
      dailyCap,
      hourlyCap,
      error: "Conta pausada por checkpoint/challenge de segurança — intervenção manual obrigatória.",
    };
  }
  if (params.actionBlockedUntil && new Date(params.actionBlockedUntil).getTime() > nowMs) {
    return {
      allowed: false,
      code: "action_blocked",
      tier,
      dailyCap,
      hourlyCap,
      error: `Conta em pausa de segurança (Action Blocked) até ${params.actionBlockedUntil}.`,
    };
  }
  if (tier === "new") {
    return {
      allowed: false,
      code: "governor_blocked",
      tier,
      dailyCap,
      hourlyCap,
      error: "Conta nova (< 30 dias): 0 DMs automatizadas permitidas pelo Governor. Use a Fila DM 1-Clique.",
    };
  }
  if (sentToday >= dailyCap) {
    return {
      allowed: false,
      code: "governor_blocked",
      tier,
      dailyCap,
      hourlyCap,
      error: `Limite diário seguro atingido (${sentToday}/${dailyCap}) para conta ${tier}.`,
    };
  }
  if (sentLastHour >= hourlyCap) {
    return {
      allowed: false,
      code: "governor_blocked",
      tier,
      dailyCap,
      hourlyCap,
      error: `Limite horário seguro atingido (${sentLastHour}/${hourlyCap}) para conta ${tier}.`,
    };
  }

  return { allowed: true, code: null, tier, dailyCap, hourlyCap, error: null };
}

/**
 * Classifica sinais de bloqueio / challenge / selfie no DOM ou URL do Instagram.
 */
export function detectInstagramSafetyBlock(pageUrl, bodyText) {
  const combined = `${String(pageUrl || "")}\n${String(bodyText || "")}`;
  for (const re of SELFIE_PATTERNS) {
    if (re.test(combined)) {
      return { blocked: true, code: "selfie_required", detail: "Solicitação de selfie/biometria detectada." };
    }
  }
  for (const re of CHECKPOINT_PATTERNS) {
    if (re.test(combined)) {
      return { blocked: true, code: "checkpoint_required", detail: "Checkpoint/challenge de segurança detectado." };
    }
  }
  for (const re of ACTION_BLOCKED_PATTERNS) {
    if (re.test(combined)) {
      return { blocked: true, code: "action_blocked", detail: "Action Blocked / Try Again Later detectado." };
    }
  }
  return { blocked: false, code: null, detail: null };
}

function randomBetween(minMs, maxMs, slowMode = true) {
  const factor = slowMode ? 1.8 : 1;
  const lo = Math.round(minMs * factor);
  const hi = Math.round(maxMs * factor);
  return lo + Math.floor(Math.random() * Math.max(1, hi - lo + 1));
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function applyStealthInitScript(fp) {
  try {
    Object.defineProperty(navigator, "webdriver", { get: () => undefined, configurable: true });
  } catch {}
  try {
    if (!window.chrome) {
      Object.defineProperty(window, "chrome", { value: { runtime: {} }, writable: true, configurable: true });
    }
  } catch {}
  try {
    Object.defineProperty(navigator, "languages", { get: () => fp.languages, configurable: true });
    Object.defineProperty(navigator, "platform", { get: () => fp.platform, configurable: true });
    Object.defineProperty(navigator, "hardwareConcurrency", { get: () => fp.hardwareConcurrency, configurable: true });
    Object.defineProperty(navigator, "deviceMemory", { get: () => fp.deviceMemory, configurable: true });
  } catch {}
}

function applyCircuitBreaker(state, code, detail) {
  const nowIso = new Date().toISOString();
  state.lastCode = code;
  state.lastError = detail;
  if (code === "selfie_required") {
    state.selfieBlocked = true;
    state.status = "retired_selfie";
  } else if (code === "checkpoint_required") {
    state.checkpointTriggeredAt = nowIso;
    state.status = "stopped_checkpoint";
  } else if (code === "action_blocked") {
    state.actionBlockedUntil = new Date(Date.now() + ACTION_BLOCKED_COOLDOWN_MS).toISOString();
    state.status = "paused_action_blocked";
  }
}

async function closeAccountBrowser(accountId) {
  const id = sanitizeAccountId(accountId);
  const entry = activeBrowsers.get(id);
  activeBrowsers.delete(id);
  if (entry?.context) {
    try {
      await entry.context.close();
    } catch {}
  }
}

async function dismissInstagramModals(page) {
  const dismissSelectors = [
    'button:has-text("Agora não")',
    'button:has-text("Not Now")',
    'button:has-text("Recusar cookies opcionais")',
    'button:has-text("Decline optional cookies")',
  ];
  for (const sel of dismissSelectors) {
    try {
      const loc = page.locator(sel).first();
      if (await loc.isVisible({ timeout: 1200 })) {
        await loc.click({ timeout: 2000 });
        await sleep(600);
      }
    } catch {}
  }
}

async function typeHumanCharByChar(page, text, slowMode) {
  for (const ch of text) {
    const charDelay = randomBetween(45, 135, slowMode);
    await page.keyboard.type(ch, { delay: charDelay });
    if (ch === "." || ch === "," || ch === "?" || ch === "!") {
      await sleep(randomBetween(180, 420, slowMode));
    }
  }
}

/**
 * Envia SOMENTE a 1ª DM fria para `https://www.instagram.com/<handle>/` com todas as travas Anti-Ban.
 * ZERO polling de inbox — toda resposta do lead é recebida via Webhook Oficial Meta Gratuita.
 */
export async function sendFirstColdDm(params) {
  const accountId = sanitizeAccountId(params.accountId);
  const slowMode = params.slowMode !== false;
  const preInteract = params.preInteract !== false;

  // 1. BLOQUEIO DURO: exige proxy residencial/4G BR dedicado + DNS pinning
  const proxyCheck = await resolveAndPinDedicatedBrProxy(params.proxyUrl, params.proxyType);
  if (!proxyCheck.ok) {
    return {
      statusCode: 400,
      body: { ok: false, code: proxyCheck.code, error: proxyCheck.error },
    };
  }

  // 2. Valida handle destino e copy da 1ª DM (texto puro, ZERO link)
  const handle = normalizeTargetHandle(params.handle);
  if (!handle) {
    return {
      statusCode: 400,
      body: { ok: false, code: "invalid_handle", error: "Handle do Instagram inválido." },
    };
  }
  const msgCheck = validateFirstDmMessage(params.message);
  if (!msgCheck.ok) {
    return {
      statusCode: 400,
      body: { ok: false, code: msgCheck.code, error: msgCheck.error },
    };
  }

  const state = getOrCreateAccountState(accountId);
  if (state.inFlight) {
    return {
      statusCode: 429,
      body: { ok: false, code: "account_busy", error: "Esta conta já está enviando uma 1ª DM no momento." },
    };
  }

  // 3. Reputation Governor (combina estado local + contadores enviados pelo painel)
  const effectiveSentToday = Math.max(state.sentToday, Number(params.sentToday || 0));
  const effectiveSentLastHour = Math.max(state.sentLastHour, Number(params.sentLastHour || 0));
  const gov = evaluateWorkerGovernor({
    accountAgeDays: params.accountAgeDays,
    sentToday: effectiveSentToday,
    sentLastHour: effectiveSentLastHour,
    actionBlockedUntil: state.actionBlockedUntil || params.actionBlockedUntil || null,
    checkpointTriggeredAt: state.checkpointTriggeredAt || null,
    selfieBlocked: state.selfieBlocked || Boolean(params.selfieBlocked),
  });
  if (!gov.allowed) {
    return {
      statusCode: 429,
      body: {
        ok: false,
        code: gov.code,
        error: gov.error,
        governor: { tier: gov.tier, dailyCap: gov.dailyCap, hourlyCap: gov.hourlyCap },
      },
    };
  }

  if (activeBrowsers.size >= MAX_CONCURRENT_BROWSERS) {
    return {
      statusCode: 429,
      body: {
        ok: false,
        code: "concurrency_limit",
        error: `Limite de ${MAX_CONCURRENT_BROWSERS} navegador(es) simultâneo(s) atingido.`,
      },
    };
  }

  state.inFlight = true;
  state.status = "sending";
  state.lastHandle = handle;

  const profileDir = path.join(DEFAULT_DATA_DIR, "profiles", accountId);
  await fs.mkdir(profileDir, { recursive: true });
  const fp = buildAccountBrowserFingerprint(accountId, { slowMode });
  state.fingerprint = fp;

  let context = null;
  try {
    const { chromium } = await import("playwright");
    context = await chromium.launchPersistentContext(profileDir, {
      headless: process.env.IG_WORKER_HEADLESS !== "false",
      proxy: proxyCheck.proxy,
      userAgent: fp.userAgent,
      viewport: fp.viewport,
      locale: fp.locale,
      timezoneId: fp.timezoneId,
      args: [
        "--no-sandbox",
        "--disable-setuid-sandbox",
        "--disable-dev-shm-usage",
        "--disable-blink-features=AutomationControlled",
        "--lang=pt-BR",
        "--mute-audio",
      ],
    });
    activeBrowsers.set(accountId, { context, startedAt: Date.now() });
    await context.addInitScript(applyStealthInitScript, fp);

    const page = context.pages()[0] || (await context.newPage());
    page.setDefaultTimeout(20_000);

    // Abre diretamente o perfil desktop (https://www.instagram.com/<handle>/) — NUNCA ig.me/m/!
    const profileUrl = `https://www.instagram.com/${encodeURIComponent(handle)}/`;
    await page.goto(profileUrl, { waitUntil: "domcontentloaded", timeout: 30_000 });
    await sleep(randomBetween(1800, 3400, slowMode));
    await dismissInstagramModals(page);

    // Checa login / challenge / selfie / action blocked imediatamente
    const initialBody = await page.evaluate(() => document.body?.innerText?.slice(0, 3000) || "");
    const initialUrl = page.url();
    if (/\/accounts\/login/i.test(initialUrl)) {
      state.status = "idle";
      state.lastCode = "login_required";
      state.lastError = "Sessão do Instagram não autenticada neste perfil persistente.";
      return {
        statusCode: 401,
        body: { ok: false, code: "login_required", error: state.lastError },
      };
    }

    const initialSafety = detectInstagramSafetyBlock(initialUrl, initialBody);
    if (initialSafety.blocked) {
      applyCircuitBreaker(state, initialSafety.code, initialSafety.detail);
      return {
        statusCode: 403,
        body: { ok: false, code: initialSafety.code, error: initialSafety.detail },
      };
    }

    // Pré-interação humana leve opcional (leitura de bio + rolagem suave)
    if (preInteract) {
      await sleep(randomBetween(1400, 2800, slowMode));
      await page.mouse.wheel(0, randomBetween(180, 420, false)).catch(() => {});
      await sleep(randomBetween(1200, 2400, slowMode));
      await page.mouse.wheel(0, -randomBetween(120, 300, false)).catch(() => {});
      await sleep(randomBetween(800, 1600, slowMode));
    }

    // Localiza botão "Enviar mensagem" / "Message" no perfil
    const msgButtonSelectors = [
      'div[role="button"]:has-text("Enviar mensagem")',
      'button:has-text("Enviar mensagem")',
      'div[role="button"]:has-text("Message")',
      'button:has-text("Message")',
    ];
    let clickedMessageBtn = false;
    for (const sel of msgButtonSelectors) {
      try {
        const btn = page.locator(sel).first();
        if (await btn.isVisible({ timeout: 2500 })) {
          await btn.click({ timeout: 5000 });
          clickedMessageBtn = true;
          break;
        }
      } catch {}
    }

    if (!clickedMessageBtn) {
      state.status = "idle";
      state.lastCode = "dm_unavailable";
      state.lastError = "Botão 'Enviar mensagem' indisponível no perfil (conta privada ou bloqueia DMs).";
      return {
        statusCode: 422,
        body: { ok: false, code: "dm_unavailable", error: state.lastError },
      };
    }

    await sleep(randomBetween(2200, 4000, slowMode));
    await dismissInstagramModals(page);

    const dmBody = await page.evaluate(() => document.body?.innerText?.slice(0, 3000) || "");
    const dmSafety = detectInstagramSafetyBlock(page.url(), dmBody);
    if (dmSafety.blocked) {
      applyCircuitBreaker(state, dmSafety.code, dmSafety.detail);
      return {
        statusCode: 403,
        body: { ok: false, code: dmSafety.code, error: dmSafety.detail },
      };
    }

    // Foca caixa de texto da DM e digita caractere-a-caractere (NUNCA .fill()!)
    const composer = page.locator('div[role="textbox"][contenteditable="true"], textarea').first();
    const visibleComposer = await composer.isVisible({ timeout: 8000 }).catch(() => false);
    if (!visibleComposer) {
      state.status = "idle";
      state.lastCode = "dm_unavailable";
      state.lastError = "Caixa de mensagem não abriu (conta pode não aceitar solicitações de DM).";
      return {
        statusCode: 422,
        body: { ok: false, code: "dm_unavailable", error: state.lastError },
      };
    }

    await composer.click({ timeout: 4000 });
    await sleep(randomBetween(500, 1200, slowMode));
    await typeHumanCharByChar(page, msgCheck.text, slowMode);
    await sleep(randomBetween(700, 1500, slowMode));
    await page.keyboard.press("Enter");
    await sleep(randomBetween(2500, 4200, slowMode));

    // Verifica imediatamente se o envio gerou Action Blocked / Challenge / Selfie
    const postBody = await page.evaluate(() => document.body?.innerText?.slice(0, 3000) || "");
    const postSafety = detectInstagramSafetyBlock(page.url(), postBody);
    if (postSafety.blocked) {
      applyCircuitBreaker(state, postSafety.code, postSafety.detail);
      return {
        statusCode: 403,
        body: { ok: false, code: postSafety.code, error: postSafety.detail },
      };
    }

    const nowMs = Date.now();
    state.sentToday += 1;
    state.hourTimestamps.push(nowMs);
    state.sentLastHour = state.hourTimestamps.length;
    state.lastSentAt = new Date(nowMs).toISOString();
    state.lastCode = "sent";
    state.lastError = null;
    state.status = "idle";

    return {
      statusCode: 200,
      body: {
        ok: true,
        code: "sent",
        accountId,
        handle,
        profileUrl,
        sentAt: state.lastSentAt,
        sentToday: state.sentToday,
        sentLastHour: state.sentLastHour,
        governor: { tier: gov.tier, dailyCap: gov.dailyCap, hourlyCap: gov.hourlyCap },
      },
    };
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    const errSafety = detectInstagramSafetyBlock("", errMsg);
    if (errSafety.blocked) {
      applyCircuitBreaker(state, errSafety.code, errSafety.detail);
      return {
        statusCode: 403,
        body: { ok: false, code: errSafety.code, error: errSafety.detail },
      };
    }
    state.status = "idle";
    state.lastCode = "worker_error";
    state.lastError = errMsg;
    return {
      statusCode: 500,
      body: { ok: false, code: "worker_error", error: errMsg },
    };
  } finally {
    state.inFlight = false;
    state.lastAccessAt = Date.now();
    // Fecha o browser imediatamente após a 1ª DM fria — ZERO polling de inbox!
    await closeAccountBrowser(accountId);
    if (state.status === "stopped") {
      accountStates.delete(accountId);
    } else {
      pruneAccountStates();
    }
  }
}

export function getAccountStatus(accountId) {
  const id = sanitizeAccountId(accountId);
  const state = getOrCreateAccountState(id);
  return {
    statusCode: 200,
    body: {
      ok: true,
      accountId: state.accountId,
      status: state.status,
      inFlight: state.inFlight,
      browserActive: activeBrowsers.has(id),
      sentToday: state.sentToday,
      sentLastHour: state.sentLastHour,
      lastSentAt: state.lastSentAt,
      lastHandle: state.lastHandle,
      lastCode: state.lastCode,
      lastError: state.lastError,
      actionBlockedUntil: state.actionBlockedUntil,
      checkpointTriggeredAt: state.checkpointTriggeredAt,
      selfieBlocked: state.selfieBlocked,
      fingerprint: {
        os: state.fingerprint.os,
        chromeMajor: state.fingerprint.chromeMajor,
        viewport: state.fingerprint.viewport,
        timezoneId: state.fingerprint.timezoneId,
      },
    },
  };
}

export async function stopAccount(accountId, reason = "manual_stop") {
  const id = sanitizeAccountId(accountId);
  await closeAccountBrowser(id);
  const existing = accountStates.get(id);
  const nextStatus =
    existing && existing.status !== "sending" && existing.status !== "idle"
      ? existing.status
      : "stopped";
  accountStates.delete(id);
  return {
    statusCode: 200,
    body: { ok: true, accountId: id, status: nextStatus, reason },
  };
}

export async function stopAllAccounts(reason = "shutdown") {
  const ids = new Set([...activeBrowsers.keys(), ...accountStates.keys()]);
  for (const id of ids) {
    await stopAccount(id, reason);
  }
}

export function getWorkerHealthSnapshot() {
  pruneAccountStates();
  return {
    ok: true,
    service: "ig-browser-worker",
    mode: "first_cold_dm_only_no_inbox_polling",
    maxConcurrentBrowsers: MAX_CONCURRENT_BROWSERS,
    activeBrowsers: activeBrowsers.size,
    trackedAccounts: accountStates.size,
    uptimeSeconds: Math.round(process.uptime()),
  };
}
