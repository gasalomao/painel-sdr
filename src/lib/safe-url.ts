import { lookup } from "node:dns/promises";
import { request as httpRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP, type LookupFunction } from "node:net";
import { Readable } from "node:stream";

const PRIVATE_V4 = [
  { re: /^127\./, name: "loopback" },
  { re: /^10\./, name: "privado" },
  { re: /^192\.168\./, name: "privado" },
  { re: /^172\.(1[6-9]|2\d|3[01])\./, name: "privado" },
  { re: /^169\.254\./, name: "link-local/metadata" },
  { re: /^0\./, name: "reservado" },
  { re: /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./, name: "CGNAT" },
];

export type UrlGuardResult = { ok: true } | { ok: false; reason: string };

function isPrivateOrReservedIp(address: string): boolean {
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

export interface PublicUrlGuardOptions {
  allowPrivate?: boolean;
}

export function assertPublicHttpUrl(
  raw: string,
  opts: PublicUrlGuardOptions = {},
): UrlGuardResult {
  // Segurança: allowPrivate é estritamente false por padrão para qualquer entrada de tenant,
  // independentemente de ALLOW_PRIVATE_WEBHOOK_URLS ou NODE_ENV.
  const allowPrivate = opts.allowPrivate === true;
  let u: URL;
  try {
    u = new URL(String(raw || "").trim());
  } catch {
    return { ok: false, reason: "URL malformada" };
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") {
    return { ok: false, reason: `scheme não permitido: ${u.protocol}` };
  }
  if (u.username || u.password) {
    return { ok: false, reason: "URL com userinfo não permitida" };
  }
  if (allowPrivate) return { ok: true };

  const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, "").split("%")[0];
  if (
    host === "localhost" ||
    host === "localhost." ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal")
  ) {
    return { ok: false, reason: `host interno não permitido: ${host}` };
  }
  if (isIP(host) !== 0) {
    if (isPrivateOrReservedIp(host)) {
      return { ok: false, reason: `IP privado ou reservado bloqueado: ${host}` };
    }
    return { ok: true };
  }
  if (host === "::1" || host.startsWith("fc") || host.startsWith("fd") || host.startsWith("fe80")) {
    return { ok: false, reason: `host IPv6 interno não permitido: ${host}` };
  }
  // IPv4 literal (hostname de URL numérica não resolve pra label)
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host)) {
    for (const p of PRIVATE_V4) {
      if (p.re.test(host)) return { ok: false, reason: `IP ${p.name} bloqueado: ${host}` };
    }
  }
  // Decimal/octal/hex IP encodings (ex: http://2130706433/) — new URL mantém
  // hostname numérico; Node só aceita dotted-quad, mas blinda por garantia.
  if (/^\d{8,}$/.test(host) || /^0x[0-9a-f]+$/i.test(host)) {
    return { ok: false, reason: "IP em formato numérico bloqueado" };
  }
  return { ok: true };
}

type ResolvedAddress = { address: string; family: number };

type SafeResolution =
  | { ok: true; url: URL; addresses: ResolvedAddress[] }
  | { ok: false; reason: string };

async function resolvePublicHttpUrl(
  raw: string,
  opts: PublicUrlGuardOptions = {},
): Promise<SafeResolution> {
  const allowPrivate = opts.allowPrivate === true;
  const basic = assertPublicHttpUrl(raw, { allowPrivate });
  if (!basic.ok) return basic;

  try {
    const url = new URL(raw);
    const hostname = url.hostname.replace(/^\[|\]$/g, "");
    const family = isIP(hostname);
    const addresses = family
      ? [{ address: hostname, family }]
      : await lookup(hostname, { all: true, verbatim: true });
    if (addresses.length === 0) {
      return { ok: false, reason: "host não pôde ser resolvido com segurança" };
    }
    if (
      !allowPrivate &&
      addresses.some(({ address }) => isPrivateOrReservedIp(address))
    ) {
      return { ok: false, reason: "DNS resolveu para IP privado ou reservado" };
    }
    return { ok: true, url, addresses };
  } catch {
    return { ok: false, reason: "host não pôde ser resolvido com segurança" };
  }
}

export async function assertPublicHttpUrlResolved(
  raw: string,
  opts: PublicUrlGuardOptions = {},
): Promise<UrlGuardResult> {
  const resolved = await resolvePublicHttpUrl(raw, opts);
  return resolved.ok ? { ok: true } : resolved;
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

async function normalizeRequestBody(body: BodyInit | null | undefined): Promise<string | Uint8Array | undefined> {
  if (body == null) return undefined;
  if (typeof body === "string") return body;
  if (body instanceof URLSearchParams) return body.toString();
  if (body instanceof ArrayBuffer) return new Uint8Array(body);
  if (ArrayBuffer.isView(body)) return new Uint8Array(body.buffer, body.byteOffset, body.byteLength);
  if (body instanceof Blob) return new Uint8Array(await body.arrayBuffer());
  throw new TypeError("fetchPublicHttpUrl aceita body apenas como string, bytes, URLSearchParams ou Blob");
}

function responseHeaders(response: IncomingMessage): Headers {
  const headers = new Headers();
  for (const [name, value] of Object.entries(response.headers)) {
    if (Array.isArray(value)) value.forEach((item) => headers.append(name, item));
    else if (value !== undefined) headers.set(name, value);
  }
  return headers;
}

function createBoundedWebStream(
  incoming: IncomingMessage,
  maxBytes?: number,
): ReadableStream<Uint8Array> {
  if (maxBytes === undefined) {
    return Readable.toWeb(incoming) as ReadableStream<Uint8Array>;
  }
  let received = 0;
  return new ReadableStream<Uint8Array>({
    start(controller) {
      incoming.on("data", (chunk: Buffer) => {
        if (received >= maxBytes) return;
        const remaining = maxBytes - received;
        if (chunk.byteLength <= remaining) {
          received += chunk.byteLength;
          controller.enqueue(new Uint8Array(chunk));
        } else {
          received += remaining;
          controller.enqueue(new Uint8Array(chunk.subarray(0, remaining)));
          incoming.destroy();
          controller.close();
        }
      });
      incoming.on("end", () => {
        try {
          controller.close();
        } catch {
          // stream já encerrada
        }
      });
      incoming.on("error", (err) => {
        try {
          controller.error(err);
        } catch {
          // stream já encerrada
        }
      });
    },
    cancel() {
      incoming.destroy();
    },
  });
}

function attachResponseUrl(res: Response, url: string): Response {
  try {
    Object.defineProperty(res, "url", {
      value: url,
      configurable: true,
      enumerable: true,
    });
  } catch {
    // non-fatal caso runtime torne url não configurável
  }
  return res;
}

async function performPinnedHttpRequest(params: {
  resolved: Extract<SafeResolution, { ok: true }>;
  method: string;
  headers: Headers;
  body: string | Uint8Array | undefined;
  signal?: AbortSignal | null;
  maxBytes?: number;
  allowRedirectRaw?: boolean;
}): Promise<{ status: number; headers: Headers; response: Response }> {
  const { resolved, method, headers, body, signal, maxBytes, allowRedirectRaw } = params;
  const request = resolved.url.protocol === "https:" ? httpsRequest : httpRequest;

  return new Promise((resolve, reject) => {
    const req = request(
      resolved.url,
      {
        method,
        headers: Object.fromEntries(headers.entries()),
        lookup: pinnedLookup(resolved.addresses),
        servername: resolved.url.hostname.replace(/^\[|\]$/g, ""),
        signal: signal || AbortSignal.timeout(15_000),
      },
      (incoming) => {
        const status = incoming.statusCode || 500;
        const resHeaders = responseHeaders(incoming);
        if (status >= 300 && status < 400) {
          incoming.resume();
          const redirectRes = allowRedirectRaw
            ? new Response(null, { status, statusText: incoming.statusMessage, headers: resHeaders })
            : new Response("Redirect bloqueado por política de segurança", { status: 502 });
          resolve({
            status,
            headers: resHeaders,
            response: attachResponseUrl(redirectRes, resolved.url.toString()),
          });
          return;
        }
        const stream = createBoundedWebStream(incoming, maxBytes);
        const res = new Response(stream, {
          status,
          statusText: incoming.statusMessage,
          headers: resHeaders,
        });
        resolve({
          status,
          headers: resHeaders,
          response: attachResponseUrl(res, resolved.url.toString()),
        });
      },
    );
    req.on("error", reject);
    req.end(body);
  });
}

export async function fetchPublicHttpUrl(raw: string, init: RequestInit = {}): Promise<Response> {
  const resolved = await resolvePublicHttpUrl(raw);
  if (!resolved.ok) throw new Error(`URL bloqueada por política de segurança (${resolved.reason})`);

  const headers = new Headers(init.headers);
  headers.delete("host");
  const body = await normalizeRequestBody(init.body);
  const { response } = await performPinnedHttpRequest({
    resolved,
    method: init.method || "GET",
    headers,
    body,
    signal: init.signal,
    allowRedirectRaw: false,
  });
  return response;
}

export interface FetchPublicRedirectsOptions extends RequestInit {
  maxRedirects?: number;
  maxBytes?: number;
}

/**
 * Executa fetch HTTP/HTTPS seguindo até `maxRedirects` (máximo 4 hops), revalidando
 * URL pública e resolução DNS/IP em cada hop contra SSRF/DNS rebinding e limitando `maxBytes`.
 */
export async function fetchPublicHttpUrlWithRedirects(
  raw: string,
  opts: FetchPublicRedirectsOptions = {},
): Promise<Response> {
  const maxRedirects = Math.min(4, Math.max(0, Math.floor(opts.maxRedirects ?? 4)));
  const maxBytes =
    typeof opts.maxBytes === "number" && Number.isFinite(opts.maxBytes) && opts.maxBytes > 0
      ? Math.floor(opts.maxBytes)
      : undefined;

  let currentUrl = String(raw || "").trim();
  let method = (opts.method || "GET").toUpperCase();
  let body = await normalizeRequestBody(opts.body);

  for (let hop = 0; hop <= maxRedirects; hop++) {
    const basic = assertPublicHttpUrl(currentUrl);
    if (!basic.ok) {
      throw new Error(`URL bloqueada por política de segurança (${basic.reason})`);
    }
    const resolved = await resolvePublicHttpUrl(currentUrl);
    if (!resolved.ok) {
      throw new Error(`URL bloqueada por política de segurança (${resolved.reason})`);
    }

    const headers = new Headers(opts.headers);
    headers.delete("host");

    const { status, headers: resHeaders, response } = await performPinnedHttpRequest({
      resolved,
      method,
      headers,
      body,
      signal: opts.signal,
      maxBytes,
      allowRedirectRaw: true,
    });

    if (status >= 300 && status < 400) {
      const location = resHeaders.get("location");
      if (!location) {
        return response;
      }
      if (hop >= maxRedirects) {
        return attachResponseUrl(
          new Response("Limite de redirects excedido", { status: 502 }),
          currentUrl,
        );
      }
      currentUrl = new URL(location, currentUrl).toString();
      if (status === 301 || status === 302 || status === 303) {
        if (method !== "GET" && method !== "HEAD") {
          method = "GET";
          body = undefined;
        }
      }
      continue;
    }

    return response;
  }

  return attachResponseUrl(
    new Response("Limite de redirects excedido", { status: 502 }),
    currentUrl,
  );
}
