/**
 * Downloader seguro Anti-SSRF para mídias recebidas via webhook do Instagram
 * (especialmente notas de voz em `.mp4`/`.m4a`/`.aac` hospedadas no CDN da Meta).
 *
 * Regras invioláveis de segurança (Gotcha #3 Meta + SSRF Hardening):
 *  - Exige exclusivamente `https:`, sem userinfo (`user:pass@`) e sem porta customizada.
 *  - Allowlist estrita de domínios: `lookaside.fbsbx.com`, `*.cdninstagram.com`, `*.fbcdn.net`.
 *  - Validação DNS + bloqueio de IPs privados/loopback/CGNAT/metadata via `src/lib/safe-url.ts`
 *    + DNS pinning na conexão TLS real.
 *  - `redirect: "manual"` seguindo no máximo 2 hops, revalidando allowlist + DNS a cada hop.
 *  - NUNCA envia header `Authorization: Bearer` (URLs pré-assinadas da Meta rejeitam Bearer!).
 *  - Cap de streaming em bytes (padrão 15 MB), timeout 15s e validação estrita de `Content-Type`
 *    (`audio/*`, `video/mp4`, `image/*`).
 */

import { lookup } from "node:dns/promises";
import type { IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP, type LookupFunction } from "node:net";
import { Readable } from "node:stream";
import { assertPublicHttpUrlResolved, type UrlGuardResult } from "@/lib/safe-url";

export const INSTAGRAM_MEDIA_DEFAULT_MAX_BYTES = 15 * 1024 * 1024; // 15 MB
export const INSTAGRAM_MEDIA_DEFAULT_TIMEOUT_MS = 15_000; // 15 s
export const INSTAGRAM_MEDIA_MAX_REDIRECTS = 2;

const INSTAGRAM_MEDIA_UA = "painel-sdr-ig-media/1.0";

export type InstagramMediaDownloadResult =
  | {
      ok: true;
      buffer: Buffer;
      base64: string;
      mimetype: string;
      sizeBytes: number;
      finalUrl: string;
      redirectsFollowed: number;
    }
  | {
      ok: false;
      reason:
        | "invalid_url"
        | "blocked_host"
        | "ssrf_blocked"
        | "too_many_redirects"
        | "http_error"
        | "invalid_content_type"
        | "too_large"
        | "timeout"
        | "network_error";
      error: string;
      status?: number;
    };

export interface DownloadInstagramMediaOptions {
  maxBytes?: number;
  timeoutMs?: number;
  maxRedirects?: number;
  fetchImpl?: typeof fetch;
  resolveUrlImpl?: (rawUrl: string) => Promise<UrlGuardResult>;
}

/**
 * Valida se uma URL pertence estritamente à allowlist HTTPS de CDNs da Meta/Instagram,
 * sem credenciais embutidas, sem porta customizada e sem IP literal.
 */
export function isAllowedInstagramCdnUrl(rawUrl: string): boolean {
  const trimmed = String(rawUrl || "").trim();
  if (!trimmed) return false;

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return false;
  }

  if (parsed.protocol !== "https:") return false;
  if (parsed.username || parsed.password) return false;
  // `new URL("https://host:443/x").port === ""`; qualquer porta diferente de 443 falha aqui.
  if (parsed.port !== "") return false;

  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (!host || isIP(host) !== 0) return false;
  if (!/^[a-z0-9.-]+$/.test(host) || host.includes("..")) return false;

  if (host === "lookaside.fbsbx.com") return true;
  if (host.endsWith(".cdninstagram.com") && host.length > ".cdninstagram.com".length) {
    return true;
  }
  if (host.endsWith(".fbcdn.net") && host.length > ".fbcdn.net".length) {
    return true;
  }

  return false;
}

function isAllowedInstagramMediaContentType(rawContentType: string | null | undefined): string | null {
  const base = String(rawContentType || "")
    .split(";")[0]
    .trim()
    .toLowerCase();
  if (!base) return null;
  if (base.startsWith("audio/")) return base;
  if (base === "video/mp4") return base;
  if (base.startsWith("image/")) return base;
  return null;
}

class MediaSizeLimitError extends Error {
  constructor(maxBytes: number, actualBytes?: number) {
    super(
      actualBytes
        ? `Mídia excedeu o limite de ${(maxBytes / 1024 / 1024).toFixed(1)} MB (${(actualBytes / 1024 / 1024).toFixed(2)} MB).`
        : `Mídia excedeu o limite de ${(maxBytes / 1024 / 1024).toFixed(1)} MB.`,
    );
    this.name = "MediaSizeLimitError";
  }
}

async function readResponseBounded(response: Response, maxBytes: number): Promise<Buffer> {
  const declaredSize = Number(response.headers.get("content-length"));
  if (Number.isFinite(declaredSize) && declaredSize > maxBytes) {
    await response.body?.cancel().catch(() => {});
    throw new MediaSizeLimitError(maxBytes, declaredSize);
  }
  if (!response.body) return Buffer.alloc(0);

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new MediaSizeLimitError(maxBytes, total);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  return Buffer.concat(chunks, total);
}

type ResolvedAddress = { address: string; family: number };

function isPrivateResolvedIp(address: string): boolean {
  const family = isIP(address);
  if (family === 4) {
    const [a, b] = address.split(".").map(Number);
    return (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && (b === 0 || b === 168)) ||
      (a === 198 && (b === 18 || b === 19 || b === 51)) ||
      (a === 203 && b === 0) ||
      a >= 224
    );
  }
  if (family === 6) {
    const normalized = address.toLowerCase();
    return (
      normalized === "::" ||
      normalized === "::1" ||
      normalized.startsWith("fc") ||
      normalized.startsWith("fd") ||
      normalized.startsWith("fe8") ||
      normalized.startsWith("fe9") ||
      normalized.startsWith("fea") ||
      normalized.startsWith("feb") ||
      normalized.startsWith("ff") ||
      normalized.startsWith("2001:db8:") ||
      normalized.startsWith("::ffff:")
    );
  }
  return true;
}

class SsrfBlockedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SsrfBlockedError";
  }
}

function pinnedLookup(addresses: ResolvedAddress[]): LookupFunction {
  return (_hostname, options, callback) => {
    if (options.all) {
      callback(null, addresses);
      return;
    }
    const requestedFamily = Number(options.family) || 0;
    const selected = addresses.find(({ family }) => !requestedFamily || family === requestedFamily) || addresses[0];
    callback(null, selected.address, selected.family);
  };
}

function incomingHeadersToHeaders(incoming: IncomingMessage): Headers {
  const headers = new Headers();
  for (const [name, value] of Object.entries(incoming.headers)) {
    if (Array.isArray(value)) {
      for (const item of value) headers.append(name, item);
    } else if (value !== undefined) {
      headers.set(name, value);
    }
  }
  return headers;
}

/**
 * Executa uma requisição HTTPS única com DNS-pinning e SEM seguir redirects,
 * revalidando os IPs resolvidos no mesmo lookup para eliminar DNS rebinding (TOCTOU)
 * e garantindo que NUNCA seja enviado `Authorization`.
 */
async function singlePinnedHttpsGet(url: URL, signal: AbortSignal): Promise<Response> {
  const hostname = url.hostname.replace(/^\[|\]$/g, "");
  const addresses = await lookup(hostname, { all: true, verbatim: true });
  if (addresses.length === 0) {
    throw new SsrfBlockedError("Host do CDN não resolveu DNS.");
  }
  if (
    process.env.ALLOW_PRIVATE_WEBHOOK_URLS !== "1" &&
    addresses.some(({ address }) => isPrivateResolvedIp(address))
  ) {
    throw new SsrfBlockedError("DNS resolveu para IP privado ou reservado.");
  }

  return new Promise<Response>((resolve, reject) => {
    const req = httpsRequest(
      url,
      {
        method: "GET",
        headers: {
          "User-Agent": INSTAGRAM_MEDIA_UA,
          Accept: "audio/*, video/mp4, image/*;q=0.9, */*;q=0.1",
        },
        lookup: pinnedLookup(addresses),
        servername: hostname,
        signal,
      },
      (incoming) => {
        const status = incoming.statusCode || 500;
        const headers = incomingHeadersToHeaders(incoming);
        if (status >= 300 && status < 400) {
          incoming.resume();
          resolve(new Response(null, { status, statusText: incoming.statusMessage, headers }));
          return;
        }
        const stream = Readable.toWeb(incoming) as ReadableStream<Uint8Array>;
        resolve(
          new Response(stream, {
            status,
            statusText: incoming.statusMessage,
            headers,
          }),
        );
      },
    );
    req.on("error", reject);
    req.end();
  });
}

/**
 * Baixa mídia do CDN oficial do Instagram com blindagem Anti-SSRF completa:
 * allowlist de host + validação DNS (e DNS pinning real) + no máximo 2 redirects
 * revalidados + sem `Authorization: Bearer` + cap de 15 MB + timeout 15s +
 * validação de `Content-Type` (`audio/*`, `video/mp4`, `image/*`).
 */
export async function downloadInstagramMediaSafe(
  rawUrl: string,
  opts: DownloadInstagramMediaOptions = {},
): Promise<InstagramMediaDownloadResult> {
  const maxBytes = Math.max(1024, Math.min(25 * 1024 * 1024, opts.maxBytes ?? INSTAGRAM_MEDIA_DEFAULT_MAX_BYTES));
  const timeoutMs = Math.max(1000, Math.min(60_000, opts.timeoutMs ?? INSTAGRAM_MEDIA_DEFAULT_TIMEOUT_MS));
  const maxRedirects = Math.max(0, Math.min(2, opts.maxRedirects ?? INSTAGRAM_MEDIA_MAX_REDIRECTS));
  const resolveUrlFn = opts.resolveUrlImpl || assertPublicHttpUrlResolved;

  let currentUrl = String(rawUrl || "").trim();
  if (!currentUrl) {
    return { ok: false, reason: "invalid_url", error: "URL de mídia vazia." };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    let redirectsFollowed = 0;

    while (true) {
      let parsed: URL;
      try {
        parsed = new URL(currentUrl);
      } catch {
        return { ok: false, reason: "invalid_url", error: "URL de mídia malformada." };
      }

      if (!isAllowedInstagramCdnUrl(currentUrl)) {
        return {
          ok: false,
          reason: "blocked_host",
          error: `Domínio ou esquema não autorizado para mídia do Instagram (${parsed.hostname}).`,
        };
      }

      const dnsGuard = await resolveUrlFn(currentUrl);
      if (!dnsGuard.ok) {
        return {
          ok: false,
          reason: "ssrf_blocked",
          error: `URL bloqueada por política Anti-SSRF (${dnsGuard.reason}).`,
        };
      }

      const response = opts.fetchImpl
        ? await opts.fetchImpl(currentUrl, {
            method: "GET",
            redirect: "manual",
            headers: {
              "User-Agent": INSTAGRAM_MEDIA_UA,
              Accept: "audio/*, video/mp4, image/*;q=0.9, */*;q=0.1",
            },
            signal: controller.signal,
          })
        : await singlePinnedHttpsGet(parsed, controller.signal);

      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get("location");
        await response.body?.cancel().catch(() => {});
        if (!location) {
          return {
            ok: false,
            reason: "http_error",
            status: response.status,
            error: `Redirect HTTP ${response.status} sem header Location.`,
          };
        }
        if (redirectsFollowed >= maxRedirects) {
          return {
            ok: false,
            reason: "too_many_redirects",
            status: response.status,
            error: `Limite de ${maxRedirects} redirects excedido ao baixar mídia do Instagram.`,
          };
        }
        try {
          currentUrl = new URL(location, parsed).toString();
        } catch {
          return { ok: false, reason: "invalid_url", error: "Header Location inválido no redirect." };
        }
        redirectsFollowed++;
        continue;
      }

      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        return {
          ok: false,
          reason: "http_error",
          status: response.status,
          error: `Falha ao baixar mídia do CDN do Instagram (HTTP ${response.status}).`,
        };
      }

      const mimetype = isAllowedInstagramMediaContentType(response.headers.get("content-type"));
      if (!mimetype) {
        await response.body?.cancel().catch(() => {});
        return {
          ok: false,
          reason: "invalid_content_type",
          error: `Content-Type não permitido para mídia do Instagram (${response.headers.get("content-type") || "ausente"}).`,
        };
      }

      const buffer = await readResponseBounded(response, maxBytes);
      return {
        ok: true,
        buffer,
        base64: buffer.toString("base64"),
        mimetype,
        sizeBytes: buffer.byteLength,
        finalUrl: currentUrl,
        redirectsFollowed,
      };
    }
  } catch (err: unknown) {
    if (err instanceof SsrfBlockedError) {
      return { ok: false, reason: "ssrf_blocked", error: `URL bloqueada por política Anti-SSRF (${err.message}).` };
    }
    if (err instanceof MediaSizeLimitError) {
      return { ok: false, reason: "too_large", error: err.message };
    }
    if (err instanceof Error && (err.name === "AbortError" || err.name === "TimeoutError")) {
      return { ok: false, reason: "timeout", error: `Timeout de ${timeoutMs}ms ao baixar mídia do Instagram.` };
    }
    return {
      ok: false,
      reason: "network_error",
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    clearTimeout(timer);
  }
}
