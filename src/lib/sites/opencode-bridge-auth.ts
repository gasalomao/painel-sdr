import crypto from "node:crypto";

export interface OpenCodeBridgeTokenModels {
  build: string;
  repair: string;
  small: string;
  review?: string;
}

export interface OpenCodeBridgeTokenPayload {
  jobId: string;
  clientId: string;
  models: OpenCodeBridgeTokenModels;
  exp: number;
}

export type OpenCodeBridgeAuthResult =
  | { ok: true; kind: "bridge_token"; payload: OpenCodeBridgeTokenPayload }
  | { ok: true; kind: "internal_secret" }
  | { ok: false };

const TOKEN_PREFIX = "ocb1";
const DEFAULT_TTL_MS = 120 * 60_000;
const DEV_FALLBACK_SECRET = "dev-test-opencode-bridge-hmac-secret";

function getOpenCodeBridgeSecret(): string {
  const configured =
    process.env.INTERNAL_SECRET?.trim() ||
    process.env.AUTH_SECRET?.trim() ||
    process.env.SUPABASE_SERVICE_ROLE_KEY?.trim() ||
    "";
  if (configured) return configured;
  if (process.env.NODE_ENV !== "production") {
    return DEV_FALLBACK_SECRET;
  }
  throw new Error(
    "INTERNAL_SECRET, AUTH_SECRET ou SUPABASE_SERVICE_ROLE_KEY ausente — não é possível assinar token do OpenCode bridge em produção.",
  );
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function timingSafeEqualUtf8(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function computeTokenHmacHex(encodedPayload: string, secret: string): string {
  return crypto
    .createHmac("sha256", secret)
    .update(`${TOKEN_PREFIX}.${encodedPayload}`, "utf8")
    .digest("hex");
}

/**
 * Assina um token HMAC-SHA256 efêmero para o OpenCode CLI autenticar contra o bridge interno.
 * Formato: `ocb1.<base64url-json>.<hmac-sha256-hex>`.
 */
export function signOpenCodeBridgeToken(
  payload: Omit<OpenCodeBridgeTokenPayload, "exp">,
  ttlMs: number = DEFAULT_TTL_MS,
): string {
  const secret = getOpenCodeBridgeSecret();
  const effectiveTtl = Number.isFinite(ttlMs) ? ttlMs : DEFAULT_TTL_MS;
  const fullPayload: OpenCodeBridgeTokenPayload = {
    jobId: String(payload.jobId),
    clientId: String(payload.clientId),
    models: {
      build: String(payload.models.build),
      repair: String(payload.models.repair),
      small: String(payload.models.small),
      ...(isNonEmptyString(payload.models.review)
        ? { review: String(payload.models.review).trim() }
        : {}),
    },
    exp: Date.now() + effectiveTtl,
  };
  const encodedPayload = Buffer.from(JSON.stringify(fullPayload), "utf8").toString("base64url");
  const signatureHex = computeTokenHmacHex(encodedPayload, secret);
  return `${TOKEN_PREFIX}.${encodedPayload}.${signatureHex}`;
}

/**
 * Valida um token `ocb1.<base64url-json>.<hmac-sha256-hex>` (assinatura timing-safe, shape e expiração).
 */
export function verifyOpenCodeBridgeToken(token: string): OpenCodeBridgeTokenPayload | null {
  if (typeof token !== "string") return null;
  const trimmed = token.trim();
  if (!trimmed.startsWith(`${TOKEN_PREFIX}.`)) return null;

  const parts = trimmed.split(".");
  if (parts.length !== 3) return null;
  const [prefix, encodedPayload, signatureHex] = parts;
  if (prefix !== TOKEN_PREFIX || !encodedPayload || !signatureHex) return null;
  if (!/^[0-9a-f]{64}$/i.test(signatureHex)) return null;

  let secret: string;
  try {
    secret = getOpenCodeBridgeSecret();
  } catch {
    return null;
  }

  const expectedHex = computeTokenHmacHex(encodedPayload, secret);
  if (!timingSafeEqualUtf8(signatureHex.toLowerCase(), expectedHex)) {
    return null;
  }

  try {
    const rawJson = Buffer.from(encodedPayload, "base64url").toString("utf8");
    const parsed: unknown = JSON.parse(rawJson);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return null;
    }

    const record = parsed as Record<string, unknown>;
    if (!isNonEmptyString(record.jobId) || !isNonEmptyString(record.clientId)) {
      return null;
    }
    if (typeof record.exp !== "number" || !Number.isFinite(record.exp) || Date.now() > record.exp) {
      return null;
    }

    const modelsRaw = record.models;
    if (!modelsRaw || typeof modelsRaw !== "object" || Array.isArray(modelsRaw)) {
      return null;
    }
    const modelsRecord = modelsRaw as Record<string, unknown>;
    if (
      !isNonEmptyString(modelsRecord.build) ||
      !isNonEmptyString(modelsRecord.repair) ||
      !isNonEmptyString(modelsRecord.small)
    ) {
      return null;
    }

    return {
      jobId: record.jobId,
      clientId: record.clientId,
      models: {
        build: modelsRecord.build,
        repair: modelsRecord.repair,
        small: modelsRecord.small,
        ...(isNonEmptyString(modelsRecord.review)
          ? { review: modelsRecord.review.trim() }
          : {}),
      },
      exp: record.exp,
    };
  } catch {
    return null;
  }
}

/**
 * Autentica o header `Authorization: Bearer <token>` aceitando token assinado do bridge ou `INTERNAL_SECRET`.
 */
export function authenticateOpenCodeBridgeHeader(
  authHeader: string | null | undefined,
): OpenCodeBridgeAuthResult {
  if (typeof authHeader !== "string") return { ok: false };
  const match = authHeader.trim().match(/^Bearer\s+(.+)$/i);
  if (!match) return { ok: false };
  const token = match[1].trim();
  if (!token) return { ok: false };

  const payload = verifyOpenCodeBridgeToken(token);
  if (payload) {
    return { ok: true, kind: "bridge_token", payload };
  }

  const internalSecret = process.env.INTERNAL_SECRET?.trim() || "";
  if (internalSecret && timingSafeEqualUtf8(token, internalSecret)) {
    return { ok: true, kind: "internal_secret" };
  }

  return { ok: false };
}
