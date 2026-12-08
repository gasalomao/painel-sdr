import { NextRequest, NextResponse } from "next/server";
import { requireClientId, type TenantContext } from "@/lib/tenant";
import { requireFeatureAccess } from "@/lib/saas-limits";
import { isPrivateOrLocalHost } from "@/lib/url-guard";

export const NO_STORE_HEADERS = {
  "Cache-Control": "private, no-store",
} as const;

export type AuthorizedSitesTenant = Extract<TenantContext, { ok: true }>;

export type SitesAdminAuthResult =
  | { ok: true; ctx: AuthorizedSitesTenant }
  | { ok: false; response: NextResponse };

export interface RequireSitesAdminOptions {
  mutation?: boolean;
}

const MUTATION_SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);
const MODEL_REF_SYNTAX_RE = /^[a-zA-Z0-9][a-zA-Z0-9/_.:+-]{0,199}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const POSITIVE_INT_RE = /^\d{1,15}$/;
const DEFAULT_MAX_JSON_BYTES = 64 * 1024;

const ALLOWED_MAPS_DIRECT_HOSTS = new Set([
  "maps.google.com",
  "maps.google.com.br",
  "maps.app.goo.gl",
]);

const ALLOWED_MAPS_ROOT_HOSTS = new Set([
  "google.com",
  "www.google.com",
  "google.com.br",
  "www.google.com.br",
  "goo.gl",
]);

function withNoStoreHeader(response: NextResponse): NextResponse {
  response.headers.set("Cache-Control", NO_STORE_HEADERS["Cache-Control"]);
  return response;
}

export function jsonNoStore(body: unknown, status = 200): NextResponse {
  return NextResponse.json(body, { status, headers: NO_STORE_HEADERS });
}

export function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

export function asNullableRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

export function nonEmptyString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

export function isValidUuid(value: unknown): value is string {
  return typeof value === "string" && UUID_RE.test(value.trim());
}

export function isValidModelRefSyntax(value: string): boolean {
  return MODEL_REF_SYNTAX_RE.test(value);
}

export function parsePositiveLeadId(raw: unknown): number | null {
  if (typeof raw === "number") {
    return Number.isSafeInteger(raw) && raw > 0 ? raw : null;
  }
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!POSITIVE_INT_RE.test(trimmed)) return null;
  const parsed = Number(trimmed);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}

export function hasRealWhatsApp(lead: {
  telefone?: unknown;
  remoteJid?: unknown;
}): boolean {
  const remoteJid = typeof lead.remoteJid === "string" ? lead.remoteJid.trim() : "";
  if (remoteJid) {
    if (remoteJid.toLowerCase().endsWith("@local")) return false;
    if (/^ig(?:-pending)?:/i.test(remoteJid)) return false;
  }

  const phone = typeof lead.telefone === "string" ? lead.telefone.trim() : "";
  const phoneDigits = phone.replace(/\D/g, "");
  if (phoneDigits.length >= 10) return true;

  return Boolean(remoteJid);
}

export function normalizeBrazilianWhatsAppJid(rawPhone: string): string | null {
  const digits = rawPhone.replace(/\D/g, "");
  if (digits.length < 10 || digits.length > 15) return null;
  const full = digits.startsWith("55") || digits.length > 11 ? digits : `55${digits}`;
  return `${full}@s.whatsapp.net`;
}

/**
 * Valida URL do Google Maps contra SSRF:
 * exige HTTPS, sem credenciais/porta customizada e apenas hosts oficiais do Google Maps.
 */
export function validateGoogleMapsUrl(
  raw: unknown,
): { ok: true; url: string } | { ok: false; error: string } {
  if (typeof raw !== "string") {
    return { ok: false, error: "Informe uma URL válida do Google Maps." };
  }
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 2048 || /[\x00-\x1f\x7f]/.test(trimmed)) {
    return { ok: false, error: "URL do Google Maps inválida ou acima do limite permitido." };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, error: "URL do Google Maps malformada." };
  }

  if (parsed.protocol !== "https:") {
    return { ok: false, error: "A URL do Google Maps deve usar HTTPS." };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, error: "A URL do Google Maps não pode conter credenciais." };
  }
  if (parsed.port) {
    return { ok: false, error: "A URL do Google Maps não pode conter porta personalizada." };
  }

  const host = parsed.hostname.toLowerCase().replace(/\.$/, "");
  if (!host || isPrivateOrLocalHost(host)) {
    return { ok: false, error: "Domínio da URL do Google Maps não permitido." };
  }

  if (ALLOWED_MAPS_DIRECT_HOSTS.has(host)) {
    return { ok: true, url: parsed.toString() };
  }

  if (ALLOWED_MAPS_ROOT_HOSTS.has(host)) {
    const pathnameLower = parsed.pathname.toLowerCase();
    if (pathnameLower === "/maps" || pathnameLower.startsWith("/maps/")) {
      return { ok: true, url: parsed.toString() };
    }
    return {
      ok: false,
      error: "A URL do Google deve apontar para uma página do Google Maps (/maps/...).",
    };
  }

  return {
    ok: false,
    error:
      "Domínio não permitido. Use apenas links https:// do Google Maps (google.com, google.com.br, maps.app.goo.gl ou goo.gl).",
  };
}

/**
 * Valida domínio base customizado para links de prévia:
 * vazio ou origem HTTPS pública sem caminho, query, fragmento ou credenciais.
 */
export function validateCustomBaseUrl(
  raw: unknown,
): { ok: true; value: string } | { ok: false; error: string } {
  if (raw === null) {
    return { ok: true, value: "" };
  }
  if (typeof raw !== "string") {
    return { ok: false, error: "customBaseUrl deve ser uma string." };
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: true, value: "" };
  }
  if (trimmed.length > 255 || /[\x00-\x1f\x7f\s]/.test(trimmed)) {
    return { ok: false, error: "customBaseUrl inválido." };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return {
      ok: false,
      error: "customBaseUrl inválido. Use https://previas.seudominio.com.br (sem caminho).",
    };
  }

  if (parsed.protocol !== "https:") {
    return { ok: false, error: "customBaseUrl deve usar HTTPS." };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, error: "customBaseUrl não pode conter credenciais." };
  }
  if (parsed.port) {
    return { ok: false, error: "customBaseUrl não pode conter porta personalizada." };
  }
  if ((parsed.pathname && parsed.pathname !== "/") || parsed.search || parsed.hash) {
    return {
      ok: false,
      error: "customBaseUrl deve conter apenas o domínio (sem caminho, query ou fragmento).",
    };
  }

  const host = parsed.hostname.toLowerCase().replace(/\.$/, "");
  if (!host || !host.includes(".") || isPrivateOrLocalHost(host)) {
    return { ok: false, error: "customBaseUrl deve apontar para um domínio público válido." };
  }

  return { ok: true, value: parsed.origin };
}

export async function readJsonObject(
  req: NextRequest,
  maxBytes = DEFAULT_MAX_JSON_BYTES,
): Promise<
  | { ok: true; body: Record<string, unknown> }
  | { ok: false; response: NextResponse }
> {
  const contentLengthHeader = req.headers.get("content-length");
  if (
    contentLengthHeader &&
    (!/^\d+$/.test(contentLengthHeader) || Number(contentLengthHeader) > maxBytes)
  ) {
    return {
      ok: false,
      response: jsonNoStore({ ok: false, error: "Corpo da requisição excede o limite permitido." }, 413),
    };
  }

  let rawText: string;
  try {
    rawText = await req.text();
  } catch {
    return {
      ok: false,
      response: jsonNoStore({ ok: false, error: "Não foi possível ler o corpo da requisição." }, 400),
    };
  }

  if (Buffer.byteLength(rawText, "utf8") > maxBytes) {
    return {
      ok: false,
      response: jsonNoStore({ ok: false, error: "Corpo da requisição excede o limite permitido." }, 413),
    };
  }

  if (!rawText.trim()) {
    return {
      ok: false,
      response: jsonNoStore({ ok: false, error: "Corpo JSON obrigatório." }, 400),
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return {
      ok: false,
      response: jsonNoStore({ ok: false, error: "Corpo JSON inválido." }, 400),
    };
  }

  const obj = asNullableRecord(parsed);
  if (!obj) {
    return {
      ok: false,
      response: jsonNoStore({ ok: false, error: "O corpo da requisição deve ser um objeto JSON." }, 400),
    };
  }

  return { ok: true, body: obj };
}

function toOrigin(rawUrl: string | undefined): string | null {
  const trimmed = (rawUrl || "").trim();
  if (!trimmed) return null;
  try {
    return new URL(trimmed).origin;
  } catch {
    return null;
  }
}

function firstHeaderToken(raw: string | null): string {
  return (raw || "").split(",")[0]?.trim() || "";
}

/**
 * Valida proteção CSRF em mutações, considerando reverse proxy (EasyPanel/Traefik/Nginx)
 * onde `req.nextUrl.origin` pode vir como `http://0.0.0.0:3000` enquanto o browser envia
 * o domínio público em `Origin`, `x-forwarded-host` ou `NEXT_PUBLIC_APP_URL`.
 */
export function assertSameOriginMutation(req: NextRequest): NextResponse | null {
  const secFetchSite = req.headers.get("sec-fetch-site");
  if (secFetchSite === "cross-site") {
    return jsonNoStore({ ok: false, error: "Origem cross-site não permitida." }, 403);
  }

  const originHeader = req.headers.get("origin");
  if (!originHeader) return null;

  const requestOrigin = toOrigin(originHeader);
  if (!requestOrigin) {
    return jsonNoStore({ ok: false, error: "Origem da requisição não permitida." }, 403);
  }

  const allowedOrigins = new Set<string>([req.nextUrl.origin]);

  const configuredAppOrigin = toOrigin(process.env.NEXT_PUBLIC_APP_URL);
  if (configuredAppOrigin) allowedOrigins.add(configuredAppOrigin);

  const fwdProto = firstHeaderToken(req.headers.get("x-forwarded-proto"));
  const fwdHost = firstHeaderToken(req.headers.get("x-forwarded-host"));
  if (fwdHost) {
    const proto = fwdProto || req.nextUrl.protocol.replace(/:$/, "") || "https";
    const fwdOrigin = toOrigin(`${proto}://${fwdHost}`);
    if (fwdOrigin) allowedOrigins.add(fwdOrigin);
  }

  const hostHeader = firstHeaderToken(req.headers.get("host"));
  if (hostHeader && !hostHeader.startsWith("0.0.0.0")) {
    const proto = fwdProto || req.nextUrl.protocol.replace(/:$/, "") || "https";
    const hostOrigin = toOrigin(`${proto}://${hostHeader}`);
    if (hostOrigin) allowedOrigins.add(hostOrigin);
  }

  if (!allowedOrigins.has(requestOrigin)) {
    return jsonNoStore({ ok: false, error: "Origem da requisição não permitida." }, 403);
  }

  return null;
}

/**
 * Guard unificado da Central Sites IA:
 * - Autenticação via `requireClientId(req)`
 * - Exige administrador real (`ctx.isAdmin && !ctx.impersonating`)
 * - Exige feature `sites` ou `prospeccao_sites`
 * - Em mutações, bloqueia CSRF cross-site e `origin` divergente
 */
export async function requireSitesAdmin(
  req: NextRequest,
  opts?: RequireSitesAdminOptions,
): Promise<SitesAdminAuthResult> {
  const ctx = await requireClientId(req);
  if (!ctx.ok) {
    return { ok: false, response: withNoStoreHeader(ctx.response) };
  }

  if (!ctx.isAdmin || ctx.impersonating) {
    return {
      ok: false,
      response: jsonNoStore(
        { ok: false, error: "Acesso restrito ao administrador da Central Sites IA." },
        403,
      ),
    };
  }

  const featureDenied = requireFeatureAccess(ctx, ["sites", "prospeccao_sites"]);
  if (featureDenied) {
    return { ok: false, response: withNoStoreHeader(featureDenied) };
  }

  const shouldCheckMutation =
    opts?.mutation ?? !MUTATION_SAFE_METHODS.has(req.method.toUpperCase());

  if (shouldCheckMutation) {
    const csrfErr = assertSameOriginMutation(req);
    if (csrfErr) {
      return { ok: false, response: csrfErr };
    }
  }

  return { ok: true, ctx };
}
