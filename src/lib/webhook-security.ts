import { timingSafeEqual } from "crypto";

/**
 * Comparação timing-safe de segredos de webhook.
 * Strings de tamanhos diferentes → false imediato (não vaza prefixo).
 */
export function safeSecretEqual(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a || !b) return false;
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

const LOGGED_ONCE = new Set<string>();

/**
 * Log-1x-por-processo por (bucket, key) — evita inundar webhook_logs com uma
 * linha por mensagem em instâncias legadas sem secret configurado.
 */
export function shouldLogOnce(bucket: string, key: string): boolean {
  const k = `${bucket}:${key}`;
  if (LOGGED_ONCE.has(k)) return false;
  if (LOGGED_ONCE.size >= 1024) LOGGED_ONCE.clear();
  LOGGED_ONCE.add(k);
  return true;
}

export type BoundedRawBodyResult =
  | { ok: true; rawBuf: Buffer; rawText: string }
  | { ok: false; status: 400 | 413; error: string };

export const DEFAULT_MAX_WEBHOOK_BODY_BYTES = 5 * 1024 * 1024;

/**
 * Reads a request body up to maxBytes before JSON parsing to prevent pre-auth memory DoS.
 * Checks Content-Length upfront and enforces the limit incrementally on the stream.
 */
export async function readBoundedRawBody(
  req: Request,
  maxBytes: number = DEFAULT_MAX_WEBHOOK_BODY_BYTES
): Promise<BoundedRawBodyResult> {
  const limit =
    Number.isFinite(maxBytes) && maxBytes > 0 ? Math.floor(maxBytes) : DEFAULT_MAX_WEBHOOK_BODY_BYTES;
  const contentLengthHeader = req.headers?.get?.("content-length");
  if (contentLengthHeader) {
    const declaredBytes = Number(contentLengthHeader);
    if (Number.isFinite(declaredBytes) && declaredBytes > limit) {
      return { ok: false, status: 413, error: "Payload muito grande" };
    }
  }

  try {
    const bodyStream = req.body;
    if (bodyStream && typeof bodyStream.getReader === "function") {
      const reader = bodyStream.getReader();
      const chunks: Buffer[] = [];
      let totalBytes = 0;
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!value || value.byteLength === 0) continue;
          totalBytes += value.byteLength;
          if (totalBytes > limit) {
            await reader.cancel().catch(() => {});
            return { ok: false, status: 413, error: "Payload muito grande" };
          }
          chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
        }
      } finally {
        reader.releaseLock();
      }
      const rawBuf = Buffer.concat(chunks, totalBytes);
      return { ok: true, rawBuf, rawText: rawBuf.toString("utf8") };
    }

    if (typeof req.arrayBuffer === "function") {
      const ab = await req.arrayBuffer();
      if (ab.byteLength > limit) {
        return { ok: false, status: 413, error: "Payload muito grande" };
      }
      const rawBuf = Buffer.from(ab);
      return { ok: true, rawBuf, rawText: rawBuf.toString("utf8") };
    }

    const rawText = await req.text();
    const rawBuf = Buffer.from(rawText, "utf8");
    if (rawBuf.byteLength > limit) {
      return { ok: false, status: 413, error: "Payload muito grande" };
    }
    return { ok: true, rawBuf, rawText };
  } catch {
    return { ok: false, status: 400, error: "Falha ao ler corpo da requisição" };
  }
}
