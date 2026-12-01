/**
 * Cliente oficial da Meta Instagram API with Instagram Login (`https://graph.instagram.com/v22.0`).
 *
 * Pontos técnicos críticos (2025/2026):
 *  - Custo: R$ 0,00 por DM/chamada na API Oficial.
 *  - Não exige Página do Facebook (autentica contas Professional: Business ou Creator).
 *  - Escopos obrigatórios pós-jan/2025:
 *      `instagram_business_basic`, `instagram_business_manage_messages`, `instagram_business_manage_comments`.
 *  - Dois segredos distintos:
 *      - OAuth (troca de código / token): `INSTAGRAM_APP_SECRET`
 *      - Assinatura HMAC-SHA256 do webhook (`X-Hub-Signature-256`): `META_APP_SECRET` (App Secret principal)
 *  - Janela rolante de 24h a partir da última mensagem do cliente (`code: 10, error_subcode: 2534022` fora da janela).
 *  - Limite duro de 1.000 caracteres/mensagem (quebra inteligente automática em <= 950 caracteres).
 */

import crypto from "node:crypto";
import { extractInstagramScopedId, makeInstagramJid } from "@/lib/jid-utils";

export const INSTAGRAM_GRAPH_VERSION = "v22.0" as const;
export const INSTAGRAM_GRAPH_BASE = "https://graph.instagram.com" as const;
export const INSTAGRAM_OAUTH_AUTHORIZE_URL = "https://www.instagram.com/oauth/authorize" as const;
export const INSTAGRAM_OAUTH_TOKEN_URL = "https://api.instagram.com/oauth/access_token" as const;

export const INSTAGRAM_SCOPES = [
  "instagram_business_basic",
  "instagram_business_manage_messages",
  "instagram_business_manage_comments",
] as const;

export const INSTAGRAM_DEFAULT_SUBSCRIBED_FIELDS = [
  "messages",
  "messaging_postbacks",
  "message_reactions",
  "messaging_seen",
  "comments",
] as const;

export const INSTAGRAM_MAX_TEXT_LENGTH = 950;
export const INSTAGRAM_WINDOW_MS = 24 * 60 * 60 * 1000;
export const INSTAGRAM_TOKEN_MIN_REFRESH_AGE_MS = 24 * 60 * 60 * 1000;

export interface InstagramOfficialConfig {
  ig_account_id: string;
  ig_username?: string | null;
  access_token: string;
  token_expires_at?: string | null;
  token_issued_at?: string | null;
  verify_token?: string | null;
  meta_app_secret?: string | null;
  graph_version?: string | null;
  enabled?: boolean;
  outreach_mode?: "assisted_1click" | "browser_worker";
}

export interface InstagramSendResult {
  ok: boolean;
  messageId?: string;
  messageIds?: string[];
  recipientId?: string;
  status?: string;
  error?: string;
  errorCode?: number;
  errorSubcode?: number;
  outsideWindow?: boolean;
  rateLimited?: boolean;
}

export interface InstagramUserProfile {
  id: string;
  username: string | null;
  name: string | null;
  profilePic: string | null;
  isUserFollowBusiness?: boolean;
  isBusinessFollowUser?: boolean;
  followerCount?: number;
}

export interface InstagramWindowStatus {
  open: boolean;
  remainingMs: number;
  expiresAt: string | null;
}

export interface InstagramWebhookAttachment {
  type: string;
  url: string | null;
  title: string | null;
  stickerId: string | null;
  rawPayload: Record<string, unknown>;
}

export interface InstagramStoryReplyRef {
  id: string | null;
  url: string | null;
  linkStickerUrl: string | null;
}

export interface InstagramParsedDmEvent {
  igAccountId: string;
  senderId: string;
  recipientId: string;
  peerId: string;
  remoteJid: string;
  timestamp: number;
  messageId: string;
  text: string;
  attachments: InstagramWebhookAttachment[];
  isEcho: boolean;
  isSelf: boolean;
  isDeleted: boolean;
  isUnsupported: boolean;
  replyToMid: string | null;
  replyToStory: InstagramStoryReplyRef | null;
  hasStoryMention: boolean;
  quickReplyPayload: string | null;
  opensWindow24h: boolean;
}

export interface InstagramParsedReactionEvent {
  igAccountId: string;
  senderId: string;
  recipientId: string;
  peerId: string;
  remoteJid: string;
  timestamp: number;
  messageId: string;
  action: "react" | "unreact";
  reaction: string | null;
  emoji: string | null;
}

export interface InstagramParsedPostbackEvent {
  igAccountId: string;
  senderId: string;
  recipientId: string;
  peerId: string;
  remoteJid: string;
  timestamp: number;
  messageId: string | null;
  title: string | null;
  payload: string | null;
}

export interface InstagramParsedReadEvent {
  igAccountId: string;
  senderId: string;
  recipientId: string;
  peerId: string;
  remoteJid: string;
  timestamp: number;
  messageId: string | null;
  watermark: number | null;
}

export interface InstagramParsedCommentEvent {
  igAccountId: string;
  commentId: string;
  parentId: string | null;
  text: string;
  fromId: string | null;
  fromUsername: string | null;
  mediaId: string | null;
  mediaProductType: string | null;
  timestamp: number;
}

export interface InstagramParsedWebhook {
  object: string | null;
  messages: InstagramParsedDmEvent[];
  reactions: InstagramParsedReactionEvent[];
  postbacks: InstagramParsedPostbackEvent[];
  reads: InstagramParsedReadEvent[];
  comments: InstagramParsedCommentEvent[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readString(value: unknown): string | null {
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : null;
  }
  if (typeof value === "number" && Number.isFinite(value)) {
    return String(value);
  }
  return null;
}

function readNumber(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim()) {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function readBoolean(value: unknown): boolean {
  return value === true;
}

function graphBaseUrl(version?: string | null): string {
  const clean = String(version || INSTAGRAM_GRAPH_VERSION).trim().replace(/^\/+|\/+$/g, "");
  return `${INSTAGRAM_GRAPH_BASE}/${clean || INSTAGRAM_GRAPH_VERSION}`;
}

function extractMetaErrorInfo(payload: unknown, fallbackStatus?: number): {
  message: string;
  code?: number;
  subcode?: number;
  outsideWindow: boolean;
  rateLimited: boolean;
  consentRequired: boolean;
} {
  let code: number | undefined;
  let subcode: number | undefined;
  let rawMsg = "";
  let userMsg = "";

  if (isRecord(payload)) {
    const errObj = isRecord(payload.error) ? payload.error : payload;
    const parsedCode = readNumber(errObj.code);
    const parsedSub = readNumber(errObj.error_subcode);
    if (parsedCode !== null) code = parsedCode;
    if (parsedSub !== null) subcode = parsedSub;
    rawMsg =
      readString(errObj.message) ||
      readString(payload.error_message) ||
      readString(payload.error_description) ||
      "";
    userMsg = readString(errObj.error_user_msg) || "";
  }

  const combined = [
    code !== undefined ? `(#${code}${subcode !== undefined ? `/${subcode}` : ""})` : "",
    rawMsg || (fallbackStatus ? `HTTP ${fallbackStatus}` : "Erro na API do Instagram"),
    userMsg ? `— ${userMsg}` : "",
  ]
    .filter(Boolean)
    .join(" ");

  const lower = `${rawMsg} ${userMsg}`.toLowerCase();
  const outsideWindow =
    (code === 10 && subcode === 2534022) ||
    lower.includes("outside of allowed window") ||
    lower.includes("outside the allowed window");
  const rateLimited =
    code === 4 || code === 32 || code === 613 || fallbackStatus === 429 || lower.includes("rate limit");
  const consentRequired =
    lower.includes("user consent is required") || lower.includes("consent is required");

  return {
    message: combined,
    code,
    subcode,
    outsideWindow,
    rateLimited,
    consentRequired,
  };
}

function timingSafeStringEqual(a: string, b: string): boolean {
  const digestA = crypto.createHash("sha256").update(a, "utf8").digest();
  const digestB = crypto.createHash("sha256").update(b, "utf8").digest();
  return crypto.timingSafeEqual(digestA, digestB) && a.length === b.length;
}

function resolveRecipientIgScopedId(recipientIdOrJid: string): string | null {
  const raw = String(recipientIdOrJid || "").trim();
  if (!raw) return null;
  const extracted = extractInstagramScopedId(raw);
  if (extracted) return extracted;
  if (/^\d{5,30}$/.test(raw)) return raw;
  return null;
}

function normalizeTimestampMs(raw: unknown): number {
  const num = readNumber(raw);
  if (num === null || num <= 0) return Date.now();
  // Meta envia ms em messaging[] (~13 dígitos) e segundos em alguns eventos (~10 dígitos).
  return num < 10_000_000_000 ? Math.round(num * 1000) : Math.round(num);
}

/**
 * Monta a URL de autorização OAuth da Meta Instagram API with Instagram Login.
 */
export function buildInstagramOAuthUrl(params: {
  clientId: string;
  redirectUri: string;
  state: string;
  scopes?: readonly string[];
  enableFbLogin?: boolean;
  forceAuthentication?: boolean;
}): string {
  const clientId = String(params.clientId || "").trim();
  const redirectUri = String(params.redirectUri || "").trim();
  const state = String(params.state || "").trim();
  if (!clientId) throw new Error("clientId do Instagram App é obrigatório.");
  if (!redirectUri) throw new Error("redirectUri OAuth é obrigatório.");
  if (!state) throw new Error("state CSRF é obrigatório.");

  const scopes =
    params.scopes && params.scopes.length > 0
      ? Array.from(new Set(params.scopes.map((s) => s.trim()).filter(Boolean)))
      : [...INSTAGRAM_SCOPES];

  const url = new URL(INSTAGRAM_OAUTH_AUTHORIZE_URL);
  url.searchParams.set("client_id", clientId);
  url.searchParams.set("redirect_uri", redirectUri);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("scope", scopes.join(","));
  url.searchParams.set("state", state);
  if (params.enableFbLogin !== undefined) {
    url.searchParams.set("enable_fb_login", params.enableFbLogin ? "1" : "0");
  }
  if (params.forceAuthentication !== undefined) {
    url.searchParams.set("force_authentication", params.forceAuthentication ? "1" : "0");
  }
  return url.toString();
}

/**
 * Troca o `code` OAuth por um short-lived access token (~1 hora).
 * Usa `INSTAGRAM_APP_SECRET` (segredo do produto Instagram Login).
 */
export async function exchangeInstagramCodeForToken(params: {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  code: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}): Promise<
  | { ok: true; accessToken: string; userId: string; permissions: string[] }
  | { ok: false; error: string; status?: number }
> {
  const fetchFn = params.fetchImpl || fetch;
  const body = new URLSearchParams({
    client_id: params.clientId.trim(),
    client_secret: params.clientSecret.trim(),
    grant_type: "authorization_code",
    redirect_uri: params.redirectUri.trim(),
    code: params.code.trim(),
  });

  try {
    const res = await fetchFn(INSTAGRAM_OAUTH_TOKEN_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: body.toString(),
      signal: AbortSignal.timeout(params.timeoutMs ?? 15_000),
    });

    const json: unknown = await res.json().catch(() => null);
    if (!res.ok) {
      const info = extractMetaErrorInfo(json, res.status);
      return { ok: false, error: info.message, status: res.status };
    }

    let tokenRecord: Record<string, unknown> | null = null;
    if (isRecord(json)) {
      if (Array.isArray(json.data) && json.data.length > 0 && isRecord(json.data[0])) {
        tokenRecord = json.data[0];
      } else {
        tokenRecord = json;
      }
    }

    const accessToken = tokenRecord ? readString(tokenRecord.access_token) : null;
    const userId = tokenRecord ? readString(tokenRecord.user_id) : null;
    if (!accessToken || !userId) {
      return { ok: false, error: "Resposta OAuth do Instagram sem access_token ou user_id.", status: res.status };
    }

    const rawPermissions = tokenRecord?.permissions;
    const permissions = Array.isArray(rawPermissions)
      ? rawPermissions.map((p) => readString(p)).filter((p): p is string => p !== null)
      : typeof rawPermissions === "string"
        ? rawPermissions.split(",").map((p) => p.trim()).filter(Boolean)
        : [];

    return { ok: true, accessToken, userId, permissions };
  } catch (err: unknown) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * Converte um short-lived token (1h) em long-lived token (60 dias).
 */
export async function exchangeForLongLivedToken(params: {
  shortLivedToken: string;
  clientSecret: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  nowMs?: number;
}): Promise<
  | { ok: true; accessToken: string; tokenType: string; expiresIn: number; expiresAt: string; issuedAt: string }
  | { ok: false; error: string; status?: number }
> {
  const fetchFn = params.fetchImpl || fetch;
  const url = new URL(`${INSTAGRAM_GRAPH_BASE}/access_token`);
  url.searchParams.set("grant_type", "ig_exchange_token");
  url.searchParams.set("client_secret", params.clientSecret.trim());
  url.searchParams.set("access_token", params.shortLivedToken.trim());

  try {
    const res = await fetchFn(url.toString(), {
      method: "GET",
      signal: AbortSignal.timeout(params.timeoutMs ?? 15_000),
    });
    const json: unknown = await res.json().catch(() => null);
    if (!res.ok) {
      const info = extractMetaErrorInfo(json, res.status);
      return { ok: false, error: info.message, status: res.status };
    }
    const accessToken = isRecord(json) ? readString(json.access_token) : null;
    if (!accessToken) {
      return { ok: false, error: "Meta não retornou access_token de longa duração.", status: res.status };
    }
    const expiresIn = (isRecord(json) ? readNumber(json.expires_in) : null) ?? 60 * 24 * 3600;
    const tokenType = (isRecord(json) ? readString(json.token_type) : null) ?? "bearer";
    const nowMs = params.nowMs ?? Date.now();
    return {
      ok: true,
      accessToken,
      tokenType,
      expiresIn,
      issuedAt: new Date(nowMs).toISOString(),
      expiresAt: new Date(nowMs + expiresIn * 1000).toISOString(),
    };
  } catch (err: unknown) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * Renova um long-lived token do Instagram por mais 60 dias.
 * Regra rígida da Meta: o token precisa ter >= 24h de vida e ainda NÃO ter expirado.
 */
export async function refreshInstagramLongLivedToken(params: {
  accessToken: string;
  issuedAt?: string | null;
  expiresAt?: string | null;
  nowMs?: number;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}): Promise<
  | {
      ok: true;
      refreshed: boolean;
      accessToken: string;
      expiresIn?: number;
      expiresAt: string | null;
      issuedAt?: string;
      skippedReason?: "token_younger_than_24h";
    }
  | { ok: false; error: string; expired?: boolean; status?: number }
> {
  const token = String(params.accessToken || "").trim();
  if (!token) {
    return { ok: false, error: "accessToken ausente para renovação." };
  }

  const nowMs = params.nowMs ?? Date.now();

  if (params.expiresAt) {
    const expiresMs = Date.parse(params.expiresAt);
    if (Number.isFinite(expiresMs) && expiresMs <= nowMs) {
      return {
        ok: false,
        expired: true,
        error: "Token do Instagram já expirou. É necessário reconectar a conta via OAuth.",
      };
    }
  }

  if (params.issuedAt) {
    const issuedMs = Date.parse(params.issuedAt);
    if (Number.isFinite(issuedMs) && nowMs - issuedMs < INSTAGRAM_TOKEN_MIN_REFRESH_AGE_MS) {
      return {
        ok: true,
        refreshed: false,
        accessToken: token,
        expiresAt: params.expiresAt ?? null,
        issuedAt: params.issuedAt,
        skippedReason: "token_younger_than_24h",
      };
    }
  }

  const fetchFn = params.fetchImpl || fetch;
  const url = new URL(`${INSTAGRAM_GRAPH_BASE}/refresh_access_token`);
  url.searchParams.set("grant_type", "ig_refresh_token");
  url.searchParams.set("access_token", token);

  try {
    const res = await fetchFn(url.toString(), {
      method: "GET",
      signal: AbortSignal.timeout(params.timeoutMs ?? 15_000),
    });
    const json: unknown = await res.json().catch(() => null);
    if (!res.ok) {
      const info = extractMetaErrorInfo(json, res.status);
      const expired = info.code === 190 || info.message.toLowerCase().includes("expired");
      return { ok: false, error: info.message, expired, status: res.status };
    }

    const nextToken = (isRecord(json) ? readString(json.access_token) : null) || token;
    const expiresIn = (isRecord(json) ? readNumber(json.expires_in) : null) ?? 60 * 24 * 3600;
    return {
      ok: true,
      refreshed: true,
      accessToken: nextToken,
      expiresIn,
      issuedAt: new Date(nowMs).toISOString(),
      expiresAt: new Date(nowMs + expiresIn * 1000).toISOString(),
    };
  } catch (err: unknown) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * Inscreve a conta Instagram nos eventos de webhook da Meta (`POST /v22.0/me/subscribed_apps`).
 */
export async function subscribeInstagramWebhooks(params: {
  accessToken: string;
  subscribedFields?: readonly string[];
  graphVersion?: string | null;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}): Promise<{ ok: boolean; subscribedFields: string[]; error?: string; status?: number }> {
  const token = String(params.accessToken || "").trim();
  if (!token) {
    return { ok: false, subscribedFields: [], error: "accessToken obrigatório para inscrever webhooks." };
  }

  const fields =
    params.subscribedFields && params.subscribedFields.length > 0
      ? Array.from(new Set(params.subscribedFields.map((f) => f.trim()).filter(Boolean)))
      : [...INSTAGRAM_DEFAULT_SUBSCRIBED_FIELDS];

  const url = new URL(`${graphBaseUrl(params.graphVersion)}/me/subscribed_apps`);
  url.searchParams.set("subscribed_fields", fields.join(","));

  const fetchFn = params.fetchImpl || fetch;
  try {
    const res = await fetchFn(url.toString(), {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(params.timeoutMs ?? 15_000),
    });
    const json: unknown = await res.json().catch(() => null);
    if (!res.ok) {
      const info = extractMetaErrorInfo(json, res.status);
      return { ok: false, subscribedFields: fields, error: info.message, status: res.status };
    }
    const success = isRecord(json) ? json.success !== false : true;
    return {
      ok: success,
      subscribedFields: fields,
      ...(success ? {} : { error: "Meta retornou success=false ao inscrever webhook." }),
    };
  } catch (err: unknown) {
    return {
      ok: false,
      subscribedFields: fields,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * Valida o handshake GET do webhook da Meta usando `crypto.timingSafeEqual`.
 */
export function verifyInstagramWebhookHandshake(params: {
  mode: string | null | undefined;
  verifyToken: string | null | undefined;
  challenge: string | null | undefined;
  expectedVerifyToken: string | null | undefined;
}): { ok: true; challenge: string } | { ok: false; status: number; error: string } {
  const mode = String(params.mode || "").trim();
  const provided = String(params.verifyToken || "");
  const expected = String(params.expectedVerifyToken || "");
  const challenge = String(params.challenge || "");

  if (mode !== "subscribe") {
    return { ok: false, status: 400, error: "hub.mode inválido (esperado 'subscribe')." };
  }
  if (!expected) {
    return { ok: false, status: 500, error: "verify_token do Instagram não configurado." };
  }
  if (!provided || !challenge) {
    return { ok: false, status: 403, error: "Parâmetros de verificação ausentes." };
  }
  if (!timingSafeStringEqual(provided, expected)) {
    return { ok: false, status: 403, error: "hub.verify_token inválido." };
  }
  return { ok: true, challenge };
}

/**
 * Valida o header `X-Hub-Signature-256` (HMAC-SHA256 sobre os bytes crus do body)
 * usando `crypto.timingSafeEqual`.
 *
 * ATENÇÃO (Gotcha #2 Meta): o `appSecret` aqui é o **Meta App Secret principal**
 * (`META_APP_SECRET`), NÃO o `INSTAGRAM_APP_SECRET` usado no OAuth.
 */
export function verifyInstagramWebhookSignature(params: {
  rawBody: string | Buffer | Uint8Array;
  signatureHeader: string | null | undefined;
  appSecret: string | null | undefined;
}): { ok: boolean; error?: string } {
  const secret = String(params.appSecret || "").trim();
  if (!secret) {
    return { ok: false, error: "Meta App Secret não configurado para validar assinatura do webhook." };
  }

  const header = String(params.signatureHeader || "").trim();
  const match = /^sha256=([0-9a-f]{64})$/i.exec(header);
  if (!match) {
    return { ok: false, error: "Header X-Hub-Signature-256 ausente ou malformado." };
  }

  const bodyBuf =
    typeof params.rawBody === "string"
      ? Buffer.from(params.rawBody, "utf8")
      : Buffer.isBuffer(params.rawBody)
        ? params.rawBody
        : Buffer.from(params.rawBody.buffer, params.rawBody.byteOffset, params.rawBody.byteLength);

  const expectedHex = crypto.createHmac("sha256", secret).update(bodyBuf).digest("hex");
  const providedBuf = Buffer.from(match[1].toLowerCase(), "hex");
  const expectedBuf = Buffer.from(expectedHex, "hex");

  if (providedBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(providedBuf, expectedBuf)) {
    return { ok: false, error: "Assinatura X-Hub-Signature-256 inválida." };
  }

  return { ok: true };
}

/**
 * Quebra texto longo em balões <= `maxLen` (padrão 950 chars, abaixo do teto de 1.000 da Meta)
 * preservando parágrafos, frases e palavras inteiras sempre que possível.
 */
export function splitInstagramMessageText(text: string, maxLen: number = INSTAGRAM_MAX_TEXT_LENGTH): string[] {
  const normalized = String(text || "").replace(/\r\n/g, "\n").trim();
  if (!normalized) return [];

  const limit = Math.max(80, Math.min(1000, Math.floor(maxLen) || INSTAGRAM_MAX_TEXT_LENGTH));
  if (normalized.length <= limit) return [normalized];

  const chunks: string[] = [];
  let buffer = "";

  const flush = () => {
    const trimmed = buffer.trim();
    if (trimmed) chunks.push(trimmed);
    buffer = "";
  };

  const appendUnit = (unit: string, separator: string) => {
    const clean = unit.trim();
    if (!clean) return;
    if (!buffer) {
      if (clean.length <= limit) {
        buffer = clean;
        return;
      }
    } else if (buffer.length + separator.length + clean.length <= limit) {
      buffer = `${buffer}${separator}${clean}`;
      return;
    } else {
      flush();
      if (clean.length <= limit) {
        buffer = clean;
        return;
      }
    }

    // Unidade ainda maior que `limit`: dividir por frases ou palavras.
    const sentences = clean.split(/(?<=[.!?…])\s+/).filter(Boolean);
    if (sentences.length > 1) {
      for (const sentence of sentences) {
        appendUnit(sentence, " ");
      }
      return;
    }

    const words = clean.split(/\s+/).filter(Boolean);
    if (words.length > 1) {
      for (const word of words) {
        if (word.length > limit) {
          flush();
          for (let i = 0; i < word.length; i += limit) {
            chunks.push(word.slice(i, i + limit));
          }
          continue;
        }
        if (!buffer) {
          buffer = word;
        } else if (buffer.length + 1 + word.length <= limit) {
          buffer = `${buffer} ${word}`;
        } else {
          flush();
          buffer = word;
        }
      }
      return;
    }

    // Token único indivisível maior que o limite (ex.: URL muito longa).
    flush();
    for (let i = 0; i < clean.length; i += limit) {
      chunks.push(clean.slice(i, i + limit));
    }
  };

  const paragraphs = normalized.split(/\n{2,}/);
  for (const paragraph of paragraphs) {
    const trimmedPara = paragraph.trim();
    if (!trimmedPara) continue;
    if (trimmedPara.length <= limit) {
      appendUnit(trimmedPara, "\n\n");
      continue;
    }
    const lines = trimmedPara.split(/\n/);
    for (let i = 0; i < lines.length; i++) {
      appendUnit(lines[i], i === 0 && buffer ? "\n\n" : "\n");
    }
  }

  flush();
  return chunks;
}

/**
 * Avalia se a janela rolante de 24h da Meta Instagram Messaging API está aberta.
 */
export function isInstagramWindowOpen(
  windowExpiresAt: string | null | undefined,
  nowMs: number = Date.now(),
): InstagramWindowStatus {
  const raw = String(windowExpiresAt || "").trim();
  if (!raw) {
    return { open: false, remainingMs: 0, expiresAt: null };
  }
  const expiresMs = Date.parse(raw);
  if (!Number.isFinite(expiresMs)) {
    return { open: false, remainingMs: 0, expiresAt: null };
  }
  const remainingMs = Math.max(0, expiresMs - nowMs);
  return {
    open: expiresMs > nowMs,
    remainingMs,
    expiresAt: new Date(expiresMs).toISOString(),
  };
}

async function postInstagramGraphMessage(
  cfg: InstagramOfficialConfig,
  payload: Record<string, unknown>,
  opts?: { fetchImpl?: typeof fetch; timeoutMs?: number },
): Promise<InstagramSendResult> {
  const token = String(cfg.access_token || "").trim();
  if (!token) {
    return { ok: false, error: "access_token do Instagram não configurado nesta conexão." };
  }

  const fetchFn = opts?.fetchImpl || fetch;
  const url = `${graphBaseUrl(cfg.graph_version)}/me/messages`;

  try {
    const res = await fetchFn(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(opts?.timeoutMs ?? 20_000),
    });

    const json: unknown = await res.json().catch(() => null);
    if (!res.ok) {
      const info = extractMetaErrorInfo(json, res.status);
      return {
        ok: false,
        error: info.message,
        errorCode: info.code,
        errorSubcode: info.subcode,
        outsideWindow: info.outsideWindow,
        rateLimited: info.rateLimited,
      };
    }

    const messageId = isRecord(json) ? readString(json.message_id) || undefined : undefined;
    const recipientId = isRecord(json) ? readString(json.recipient_id) || undefined : undefined;
    return {
      ok: true,
      messageId,
      messageIds: messageId ? [messageId] : [],
      recipientId,
      status: "sent",
    };
  } catch (err: unknown) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * Envia mensagem de texto no Instagram via API Oficial (split automático <= 950 chars + respeito à janela 24h).
 */
export async function sendInstagramTextMessage(
  cfg: InstagramOfficialConfig,
  recipientIdOrJid: string,
  text: string,
  opts?: {
    windowExpiresAt?: string | null;
    skipWindowCheck?: boolean;
    maxLen?: number;
    fetchImpl?: typeof fetch;
    timeoutMs?: number;
  },
): Promise<InstagramSendResult> {
  if (cfg.enabled === false) {
    return { ok: false, error: "Canal Instagram desativado nesta conexão." };
  }

  const recipientId = resolveRecipientIgScopedId(recipientIdOrJid);
  if (!recipientId) {
    return {
      ok: false,
      error: "Destinatário Instagram ainda sem IGSID ativo (aguarde a resposta do lead para liberar a API Oficial).",
    };
  }

  if (opts?.windowExpiresAt !== undefined && !opts.skipWindowCheck) {
    const win = isInstagramWindowOpen(opts.windowExpiresAt);
    if (!win.open) {
      return {
        ok: false,
        outsideWindow: true,
        error: "Janela de 24h do Instagram encerrada (política da Meta). Aguarde o cliente responder ou continue no WhatsApp.",
      };
    }
  }

  const chunks = splitInstagramMessageText(text, opts?.maxLen ?? INSTAGRAM_MAX_TEXT_LENGTH);
  if (chunks.length === 0) {
    return { ok: false, error: "Mensagem vazia — nada para enviar no Instagram." };
  }

  const messageIds: string[] = [];
  let lastRecipientId: string | undefined = recipientId;

  for (const chunk of chunks) {
    const res = await postInstagramGraphMessage(
      cfg,
      {
        recipient: { id: recipientId },
        message: { text: chunk },
      },
      { fetchImpl: opts?.fetchImpl, timeoutMs: opts?.timeoutMs },
    );
    if (!res.ok) {
      return {
        ...res,
        ...(messageIds.length > 0 ? { messageIds, messageId: messageIds[messageIds.length - 1] } : {}),
      };
    }
    if (res.messageId) messageIds.push(res.messageId);
    if (res.recipientId) lastRecipientId = res.recipientId;
  }

  return {
    ok: true,
    messageId: messageIds[messageIds.length - 1],
    messageIds,
    recipientId: lastRecipientId,
    status: "sent",
  };
}

/**
 * Envia imagem via URL pública HTTPS no Instagram Direct API Oficial.
 * Caso haja legenda (`caption`), envia em seguida como mensagem de texto (a API da Meta não aceita caption no attachment).
 */
export async function sendInstagramImageMessage(
  cfg: InstagramOfficialConfig,
  recipientIdOrJid: string,
  imageUrl: string,
  opts?: {
    caption?: string | null;
    windowExpiresAt?: string | null;
    skipWindowCheck?: boolean;
    isReusable?: boolean;
    fetchImpl?: typeof fetch;
    timeoutMs?: number;
  },
): Promise<InstagramSendResult> {
  if (cfg.enabled === false) {
    return { ok: false, error: "Canal Instagram desativado nesta conexão." };
  }

  const recipientId = resolveRecipientIgScopedId(recipientIdOrJid);
  if (!recipientId) {
    return {
      ok: false,
      error: "Destinatário Instagram ainda sem IGSID ativo (aguarde a resposta do lead para liberar a API Oficial).",
    };
  }

  if (opts?.windowExpiresAt !== undefined && !opts.skipWindowCheck) {
    const win = isInstagramWindowOpen(opts.windowExpiresAt);
    if (!win.open) {
      return {
        ok: false,
        outsideWindow: true,
        error: "Janela de 24h do Instagram encerrada (política da Meta). Aguarde o cliente responder ou continue no WhatsApp.",
      };
    }
  }

  const cleanUrl = String(imageUrl || "").trim();
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(cleanUrl);
  } catch {
    return { ok: false, error: "URL de imagem inválida para envio no Instagram." };
  }
  if (parsedUrl.protocol !== "https:") {
    return { ok: false, error: "A API do Instagram exige URL HTTPS pública para envio de imagem." };
  }

  const attachmentPayload: Record<string, unknown> = { url: cleanUrl };
  if (opts?.isReusable) attachmentPayload.is_reusable = true;

  const imgRes = await postInstagramGraphMessage(
    cfg,
    {
      recipient: { id: recipientId },
      message: {
        attachment: {
          type: "image",
          payload: attachmentPayload,
        },
      },
    },
    { fetchImpl: opts?.fetchImpl, timeoutMs: opts?.timeoutMs },
  );

  if (!imgRes.ok) return imgRes;

  const messageIds = [...(imgRes.messageIds || [])];
  const cleanCaption = String(opts?.caption || "").trim();
  if (cleanCaption) {
    const captionRes = await sendInstagramTextMessage(cfg, recipientId, cleanCaption, {
      skipWindowCheck: true,
      fetchImpl: opts?.fetchImpl,
      timeoutMs: opts?.timeoutMs,
    });
    if (captionRes.messageIds) messageIds.push(...captionRes.messageIds);
    if (!captionRes.ok) {
      return {
        ...captionRes,
        messageId: messageIds[messageIds.length - 1] || imgRes.messageId,
        messageIds,
      };
    }
  }

  return {
    ok: true,
    messageId: messageIds[messageIds.length - 1] || imgRes.messageId,
    messageIds,
    recipientId: imgRes.recipientId || recipientId,
    status: "sent",
  };
}

/**
 * Envia uma Private Reply (Comment-to-DM) respondendo a um comentário público via API Oficial.
 * Regra da Meta: 1 única mensagem de texto por `comment_id`, dentro de 7 dias do comentário.
 */
export async function sendInstagramPrivateReply(
  cfg: InstagramOfficialConfig,
  commentId: string,
  text: string,
  opts?: { fetchImpl?: typeof fetch; timeoutMs?: number },
): Promise<InstagramSendResult> {
  if (cfg.enabled === false) {
    return { ok: false, error: "Canal Instagram desativado nesta conexão." };
  }

  const cleanCommentId = String(commentId || "").trim();
  if (!cleanCommentId) {
    return { ok: false, error: "comment_id obrigatório para enviar Private Reply." };
  }

  const chunks = splitInstagramMessageText(text, INSTAGRAM_MAX_TEXT_LENGTH);
  if (chunks.length === 0) {
    return { ok: false, error: "Texto da Private Reply não pode ser vazio." };
  }

  // Private Reply aceita exatamente 1 única DM por comentário.
  return postInstagramGraphMessage(
    cfg,
    {
      recipient: { comment_id: cleanCommentId },
      message: { text: chunks[0] },
    },
    { fetchImpl: opts?.fetchImpl, timeoutMs: opts?.timeoutMs },
  );
}

/**
 * Consulta o perfil de um usuário Instagram pelo IGSID (`GET /{igsid}?fields=...`).
 * Nota Meta: só retorna dados após o usuário enviar uma mensagem (consentimento).
 */
export async function fetchInstagramUserProfile(
  cfg: InstagramOfficialConfig,
  igsidOrJid: string,
  opts?: { fields?: readonly string[]; fetchImpl?: typeof fetch; timeoutMs?: number },
): Promise<
  | { ok: true; profile: InstagramUserProfile }
  | { ok: false; error: string; status?: number; consentRequired?: boolean }
> {
  const token = String(cfg.access_token || "").trim();
  if (!token) {
    return { ok: false, error: "access_token do Instagram não configurado." };
  }
  const igsid = resolveRecipientIgScopedId(igsidOrJid);
  if (!igsid) {
    return { ok: false, error: "IGSID inválido para consulta de perfil." };
  }

  const fields =
    opts?.fields && opts.fields.length > 0
      ? opts.fields
      : ["name", "username", "profile_pic", "is_user_follow_business", "is_business_follow_user", "follower_count"];

  const url = new URL(`${graphBaseUrl(cfg.graph_version)}/${igsid}`);
  url.searchParams.set("fields", fields.join(","));

  const fetchFn = opts?.fetchImpl || fetch;
  try {
    const res = await fetchFn(url.toString(), {
      method: "GET",
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(opts?.timeoutMs ?? 12_000),
    });
    const json: unknown = await res.json().catch(() => null);
    if (!res.ok) {
      const info = extractMetaErrorInfo(json, res.status);
      return {
        ok: false,
        error: info.message,
        status: res.status,
        consentRequired: info.consentRequired,
      };
    }

    if (!isRecord(json)) {
      return { ok: false, error: "Resposta inesperada ao consultar perfil Instagram.", status: res.status };
    }

    return {
      ok: true,
      profile: {
        id: readString(json.id) || igsid,
        username: readString(json.username),
        name: readString(json.name),
        profilePic: readString(json.profile_pic),
        isUserFollowBusiness:
          typeof json.is_user_follow_business === "boolean" ? json.is_user_follow_business : undefined,
        isBusinessFollowUser:
          typeof json.is_business_follow_user === "boolean" ? json.is_business_follow_user : undefined,
        followerCount: readNumber(json.follower_count) ?? undefined,
      },
    };
  } catch (err: unknown) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

function parseAttachments(raw: unknown): InstagramWebhookAttachment[] {
  if (!Array.isArray(raw)) return [];
  const out: InstagramWebhookAttachment[] = [];
  for (const item of raw) {
    if (!isRecord(item)) continue;
    const type = (readString(item.type) || "unknown").toLowerCase();
    const payload = isRecord(item.payload) ? item.payload : {};
    out.push({
      type,
      url: readString(payload.url),
      title: readString(payload.title),
      stickerId: readString(payload.sticker_id),
      rawPayload: payload,
    });
  }
  return out;
}

function safeMakeIgJid(id: string): string {
  try {
    return makeInstagramJid(id);
  } catch {
    return `ig:${id}`;
  }
}

/**
 * Faz o parse fortemente tipado (zero `any`) do payload de webhook da Meta Instagram API:
 *  - DMs (texto, áudio, imagem, vídeo, compartilhamento, story_mention)
 *  - Flags `is_echo`, `is_self`, `is_deleted`, `is_unsupported`
 *  - `reply_to.story` e `reply_to.mid`
 *  - `reaction` (`react` / `unreact`)
 *  - `postback` e `read`
 *  - `changes[].field === "comments"` (Comment-to-DM / Private Replies)
 */
export function parseInstagramWebhookPayload(payload: unknown): InstagramParsedWebhook {
  const result: InstagramParsedWebhook = {
    object: null,
    messages: [],
    reactions: [],
    postbacks: [],
    reads: [],
    comments: [],
  };

  if (!isRecord(payload)) return result;
  result.object = readString(payload.object);

  const entries = Array.isArray(payload.entry) ? payload.entry : [];
  for (const entry of entries) {
    if (!isRecord(entry)) continue;
    const igAccountId = readString(entry.id) || "";
    const entryTs = normalizeTimestampMs(entry.time);

    // 1) Eventos de mensageria (DMs, reações, postbacks, leituras)
    const messagingList = Array.isArray(entry.messaging) ? entry.messaging : [];
    for (const ev of messagingList) {
      if (!isRecord(ev)) continue;
      const senderId = isRecord(ev.sender) ? readString(ev.sender.id) || "" : "";
      const recipientId = isRecord(ev.recipient) ? readString(ev.recipient.id) || "" : "";
      const timestamp = ev.timestamp !== undefined ? normalizeTimestampMs(ev.timestamp) : entryTs;

      if (isRecord(ev.message)) {
        const msg = ev.message;
        const messageId = readString(msg.mid) || "";
        const isSelf = readBoolean(msg.is_self);
        const isEcho = readBoolean(msg.is_echo) || isSelf || (Boolean(igAccountId) && senderId === igAccountId);
        const isDeleted = readBoolean(msg.is_deleted);
        const isUnsupported = readBoolean(msg.is_unsupported);
        const peerId = isEcho ? recipientId || senderId : senderId || recipientId;
        if (!peerId) continue;

        const attachments = parseAttachments(msg.attachments);
        const replyTo = isRecord(msg.reply_to) ? msg.reply_to : null;
        const storyObj = replyTo && isRecord(replyTo.story) ? replyTo.story : null;
        const replyToStory: InstagramStoryReplyRef | null = storyObj
          ? {
              id: readString(storyObj.id),
              url: readString(storyObj.url),
              linkStickerUrl: readString(storyObj.link_sticker_url),
            }
          : null;

        const quickReply = isRecord(msg.quick_reply) ? readString(msg.quick_reply.payload) : null;
        const hasStoryMention = attachments.some((a) => a.type === "story_mention");

        result.messages.push({
          igAccountId,
          senderId,
          recipientId,
          peerId,
          remoteJid: safeMakeIgJid(peerId),
          timestamp,
          messageId,
          text: typeof msg.text === "string" ? msg.text : "",
          attachments,
          isEcho,
          isSelf,
          isDeleted,
          isUnsupported,
          replyToMid: replyTo ? readString(replyTo.mid) : null,
          replyToStory,
          hasStoryMention,
          quickReplyPayload: quickReply,
          opensWindow24h: !isEcho && !isDeleted && !isUnsupported,
        });
        continue;
      }

      if (isRecord(ev.reaction)) {
        const react = ev.reaction;
        const peerId = Boolean(igAccountId) && senderId === igAccountId ? recipientId : senderId;
        const messageId = readString(react.mid) || "";
        if (!peerId || !messageId) continue;
        const rawAction = (readString(react.action) || "react").toLowerCase();
        result.reactions.push({
          igAccountId,
          senderId,
          recipientId,
          peerId,
          remoteJid: safeMakeIgJid(peerId),
          timestamp,
          messageId,
          action: rawAction === "unreact" ? "unreact" : "react",
          reaction: readString(react.reaction),
          emoji: readString(react.emoji),
        });
        continue;
      }

      if (isRecord(ev.postback)) {
        const pb = ev.postback;
        const peerId = Boolean(igAccountId) && senderId === igAccountId ? recipientId : senderId;
        if (!peerId) continue;
        result.postbacks.push({
          igAccountId,
          senderId,
          recipientId,
          peerId,
          remoteJid: safeMakeIgJid(peerId),
          timestamp,
          messageId: readString(pb.mid),
          title: readString(pb.title),
          payload: readString(pb.payload),
        });
        continue;
      }

      if (isRecord(ev.read)) {
        const rd = ev.read;
        const peerId = Boolean(igAccountId) && senderId === igAccountId ? recipientId : senderId;
        if (!peerId) continue;
        result.reads.push({
          igAccountId,
          senderId,
          recipientId,
          peerId,
          remoteJid: safeMakeIgJid(peerId),
          timestamp,
          messageId: readString(rd.mid),
          watermark: readNumber(rd.watermark),
        });
      }
    }

    // 2) Eventos `changes[]` (ex.: `field === "comments"` para Comment-to-DM / Private Replies)
    const changesList = Array.isArray(entry.changes) ? entry.changes : [];
    for (const change of changesList) {
      if (!isRecord(change)) continue;
      if (readString(change.field) !== "comments") continue;
      const val = isRecord(change.value) ? change.value : null;
      if (!val) continue;
      const commentId = readString(val.id);
      if (!commentId) continue;
      const fromObj = isRecord(val.from) ? val.from : null;
      const mediaObj = isRecord(val.media) ? val.media : null;
      result.comments.push({
        igAccountId,
        commentId,
        parentId: readString(val.parent_id),
        text: typeof val.text === "string" ? val.text : "",
        fromId: fromObj ? readString(fromObj.id) : null,
        fromUsername: fromObj ? readString(fromObj.username) : null,
        mediaId: mediaObj ? readString(mediaObj.id) : null,
        mediaProductType: mediaObj ? readString(mediaObj.media_product_type) : null,
        timestamp: val.timestamp !== undefined ? normalizeTimestampMs(val.timestamp) : entryTs,
      });
    }
  }

  return result;
}
