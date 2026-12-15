import crypto from "node:crypto";
import { resolveComboSteps } from "@/lib/ai-combos";
import { EMPTY_KEYS, getAiKeys, type AiKeys } from "@/lib/ai-keys";
import {
  NVIDIA_BASE,
  ProviderHttpError,
  isFailoverableStatus,
  normalizeGatewayBaseUrl,
  parseModelRef,
  resolveGatewayCreds,
} from "@/lib/ai-provider";
import {
  isAutoFreeModelRef,
  isModelLevelFatalError,
  isModelQuarantined,
  profileFromAutoModelRef,
  rankFreeModelsFromCatalogs,
  recordModelFailure,
  recordModelSuccess,
} from "@/lib/ai-smart-free-router";
import {
  clearEndpointCooldown,
  isEndpointDead,
  isEndpointUnavailable,
  markEndpointCooldown,
  markEndpointDead,
} from "@/lib/gateway-cooldown";
import { listEndpointsForModel } from "@/lib/gateway-model-discovery";
import {
  formatAutonomousProviderLabel,
  isKnownBrokenOrTextOnlyAutonomousModel,
  isModelCompatibleWithOpenCode,
} from "@/lib/sites/autonomous-models";

const OPENROUTER_CHAT_URL = "https://openrouter.ai/api/v1/chat/completions";
const GEMINI_OPENAI_CHAT_URL =
  "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions";
const DEFAULT_OPENCODE_BRIDGE_TIMEOUT_MS = 90_000;

export function getOpenCodeBridgeTimeoutMs(): number {
  const raw = process.env.OPENCODE_BRIDGE_TIMEOUT_MS?.trim();
  if (!raw) return DEFAULT_OPENCODE_BRIDGE_TIMEOUT_MS;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_OPENCODE_BRIDGE_TIMEOUT_MS;
}

const PASSTHROUGH_FIELDS = [
  "messages",
  "tools",
  "tool_choice",
  "temperature",
  "top_p",
  "max_tokens",
  "max_completion_tokens",
  "response_format",
  "stream",
  "stream_options",
  "stop",
  "seed",
  "parallel_tool_calls",
] as const;

export type OpenCodeBridgeUpstreamResult =
  | {
      ok: true;
      stream: true;
      status: number;
      body: ReadableStream<Uint8Array>;
      response: Response;
      headers: Record<string, string>;
      provider: string;
      providerLabel: string;
      model: string;
      modelUsed: string;
      modelRef: string;
    }
  | {
      ok: true;
      stream: false;
      status: number;
      json: Record<string, unknown>;
      headers: Record<string, string>;
      provider: string;
      providerLabel: string;
      model: string;
      modelUsed: string;
      modelRef: string;
    }
  | {
      ok: false;
      stream: false;
      status: number;
      providerLabel: string;
      modelUsed: string;
      error: string;
    };

export interface ExecuteOpenCodeBridgeChatOptions {
  resolvedModelRef: string;
  signal?: AbortSignal;
}

type BridgeProviderKind = "openrouter" | "gemini" | "nvidia" | "gateway";

interface BridgeUpstreamCandidate {
  provider: BridgeProviderKind;
  providerLabel: string;
  modelRef: string;
  upstreamModel: string;
  url: string;
  headers: Record<string, string>;
  endpointId: string;
  coolId: string;
}

function sha256Hex(value: string): string {
  return crypto.createHash("sha256").update(value, "utf8").digest("hex");
}

function isDeepSeekInternalEndpoint(endpointId: string | undefined, baseUrl: string): boolean {
  const idLower = (endpointId || "").trim().toLowerCase();
  const urlLower = baseUrl.trim().toLowerCase();
  return (
    idLower === "ds_internal" ||
    urlLower.includes("/api/deepseek-chat") ||
    urlLower.includes("deepseek-chat")
  );
}

const KNOWN_VISION_MODEL_RE =
  /(?:^|[\/\-_:])(claude|gpt-4o|gpt-4\.1|gpt-4\.5|gpt-5|o3|o4|gemini|gemma-3|gemma-4|llama-4|pixtral|vision|vl|vlm|omni|multimodal|llava|internvl|molmo|neva|vila|paligemma|kosmos|kimi-k2\.5|mistral-medium-3|mistral-small-3\.1)(?:$|[\/\-_:.])/i;

function isStepIncompatible(stepRef: string): boolean {
  if (isKnownBrokenOrTextOnlyAutonomousModel(stepRef)) return true;
  if (!isModelCompatibleWithOpenCode(stepRef).ok) return true;
  const parsed = parseModelRef(stepRef);
  const modelLower = parsed.model.trim().toLowerCase();
  if (parsed.provider === "gateway" && modelLower.startsWith("deepseek-")) {
    return true;
  }
  if (modelLower === "deepseek-chat" || modelLower === "deepseek-reasoner") {
    return true;
  }
  return false;
}

function requestRequiresVision(reqBody: Record<string, unknown>): boolean {
  if (Array.isArray(reqBody.attachments) && reqBody.attachments.length > 0) {
    return true;
  }
  const messages = reqBody.messages;
  if (!Array.isArray(messages)) return false;

  for (const rawMsg of messages) {
    if (!rawMsg || typeof rawMsg !== "object") continue;
    const msg = rawMsg as Record<string, unknown>;
    if (Array.isArray(msg.attachments) && msg.attachments.length > 0) {
      return true;
    }
    if (!Array.isArray(msg.content)) continue;
    for (const rawPart of msg.content) {
      if (!rawPart || typeof rawPart !== "object") continue;
      const part = rawPart as Record<string, unknown>;
      const typeLower = typeof part.type === "string" ? part.type.trim().toLowerCase() : "";
      if (
        typeLower === "image_url" ||
        typeLower === "image" ||
        typeLower === "input_image" ||
        part.image_url !== undefined
      ) {
        return true;
      }
      if (typeLower === "file") {
        const fileObj =
          part.file && typeof part.file === "object"
            ? (part.file as Record<string, unknown>)
            : null;
        const mime = String(
          part.mime_type ?? part.media_type ?? fileObj?.mime_type ?? fileObj?.media_type ?? "",
        ).toLowerCase();
        const filename = String(part.filename ?? fileObj?.filename ?? "").toLowerCase();
        if (mime.startsWith("image/") || /\.(png|jpe?g|webp|gif|bmp)$/i.test(filename)) {
          return true;
        }
      }
    }
  }
  return false;
}

function candidateSupportsVision(candidate: {
  provider: string;
  rawId: string;
  inputModalities?: string[];
}): boolean {
  if (Array.isArray(candidate.inputModalities)) {
    return candidate.inputModalities.some((m) => m.trim().toLowerCase() === "image");
  }
  if (candidate.provider === "openrouter") {
    return false;
  }
  return KNOWN_VISION_MODEL_RE.test(candidate.rawId);
}

function hasUsableGatewayEndpoint(keys: AiKeys): boolean {
  return keys.gatewayEndpoints.some(
    (ep) => Boolean(normalizeGatewayBaseUrl(ep.baseUrl)) && !isDeepSeekInternalEndpoint(ep.id, ep.baseUrl),
  );
}

async function expandAutoFreeModelRef(
  modelRef: string,
  keys: AiKeys,
  requireTools: boolean,
  requireVision: boolean,
): Promise<string[]> {
  const parsed = parseModelRef(modelRef);
  const profile = profileFromAutoModelRef(parsed.model, requireTools ? "agent" : "general");
  const hasOpenRouter = keys.openrouterKeys.length > 0 || Boolean(keys.openrouter?.trim());
  const hasNvidia = keys.nvidiaAccounts.length > 0 || Boolean(keys.nvidia?.trim());
  const hasGateway = hasUsableGatewayEndpoint(keys);

  const ranked = await rankFreeModelsFromCatalogs({
    profile,
    requireTools,
    maxResults: 12,
    hasOpenRouter,
    hasNvidia,
    hasGateway,
  });

  const filtered = ranked.filter((candidate) => {
    if (isStepIncompatible(candidate.modelRef)) return false;
    if (requireVision && !candidateSupportsVision(candidate)) return false;
    return true;
  });

  return filtered.slice(0, 8).map((candidate) => candidate.modelRef);
}

async function expandResolvedModelSteps(
  resolvedModelRef: string,
  keys: AiKeys,
  requireTools: boolean,
  requireVision: boolean,
): Promise<string[]> {
  const parsed = parseModelRef(resolvedModelRef);
  let rawSteps: string[];

  if (parsed.provider === "combo") {
    if (isAutoFreeModelRef(parsed.model)) {
      rawSteps = await expandAutoFreeModelRef(resolvedModelRef, keys, requireTools, requireVision);
    } else {
      const comboSteps = resolveComboSteps(parsed.model, keys.aiCombos);
      rawSteps = [];
      for (const step of comboSteps) {
        const stepParsed = parseModelRef(step);
        if (stepParsed.provider === "combo" && isAutoFreeModelRef(stepParsed.model)) {
          rawSteps.push(...(await expandAutoFreeModelRef(step, keys, requireTools, requireVision)));
        } else {
          rawSteps.push(step);
        }
      }
    }
  } else {
    rawSteps = [resolvedModelRef];
  }

  const deduped: string[] = [];
  const seen = new Set<string>();
  for (const step of rawSteps) {
    const trimmed = (step || "").trim();
    if (!trimmed || isStepIncompatible(trimmed)) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(trimmed);
  }

  return deduped;
}

function buildOpenRouterHeaders(apiKey: string): Record<string, string> {
  return {
    Authorization: `Bearer ${apiKey}`,
    "Content-Type": "application/json",
    "HTTP-Referer": process.env.NEXT_PUBLIC_APP_URL?.trim() || "https://painel-sdr.local",
    "X-Title": "Painel SDR",
  };
}

async function buildStepCandidates(
  stepRef: string,
  keys: AiKeys,
): Promise<BridgeUpstreamCandidate[]> {
  const parsed = parseModelRef(stepRef);
  const upstreamModel = parsed.model.trim();
  const providerLabel = formatAutonomousProviderLabel(stepRef);
  const candidates: BridgeUpstreamCandidate[] = [];

  if (!upstreamModel) return candidates;

  if (parsed.provider === "openrouter") {
    const rawKeys =
      keys.openrouterKeys.length > 0
        ? keys.openrouterKeys
        : keys.openrouter?.trim()
          ? [keys.openrouter.trim()]
          : [];
    const seenKeys = new Set<string>();
    for (const rawKey of rawKeys) {
      const apiKey = rawKey.trim();
      if (!apiKey || seenKeys.has(apiKey)) continue;
      seenKeys.add(apiKey);
      const endpointId = `openrouter:${sha256Hex(apiKey)}`;
      candidates.push({
        provider: "openrouter",
        providerLabel,
        modelRef: stepRef,
        upstreamModel,
        url: OPENROUTER_CHAT_URL,
        headers: buildOpenRouterHeaders(apiKey),
        endpointId,
        coolId: `${endpointId}::${upstreamModel}`,
      });
    }
    return candidates;
  }

  if (parsed.provider === "gemini") {
    const apiKey = keys.gemini?.trim() || process.env.GEMINI_API_KEY?.trim() || "";
    if (!apiKey) return candidates;
    const endpointId = `gemini:${sha256Hex(apiKey)}`;
    candidates.push({
      provider: "gemini",
      providerLabel,
      modelRef: stepRef,
      upstreamModel,
      url: GEMINI_OPENAI_CHAT_URL,
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      endpointId,
      coolId: `${endpointId}::${upstreamModel}`,
    });
    return candidates;
  }

  if (parsed.provider === "nvidia") {
    const accounts =
      keys.nvidiaAccounts.length > 0
        ? keys.nvidiaAccounts
        : keys.nvidia?.trim()
          ? [{ id: "primary", label: "Principal", apiKey: keys.nvidia.trim() }]
          : process.env.NVIDIA_API_KEY?.trim()
            ? [{ id: "env", label: "Env", apiKey: process.env.NVIDIA_API_KEY.trim() }]
            : [];
    const seenKeys = new Set<string>();
    for (const account of accounts) {
      const apiKey = account.apiKey.trim();
      if (!apiKey || seenKeys.has(apiKey)) continue;
      seenKeys.add(apiKey);
      const endpointId = `nvidia:${sha256Hex(apiKey)}`;
      candidates.push({
        provider: "nvidia",
        providerLabel,
        modelRef: stepRef,
        upstreamModel,
        url: `${NVIDIA_BASE}/chat/completions`,
        headers: {
          Authorization: `Bearer ${apiKey}`,
          "Content-Type": "application/json",
        },
        endpointId,
        coolId: `${endpointId}::${upstreamModel}`,
      });
    }
    return candidates;
  }

  if (parsed.provider === "gateway") {
    const primary = await resolveGatewayCreds({ noGatewayFallback: true }, upstreamModel).catch(
      () => null,
    );
    const alts = await listEndpointsForModel(upstreamModel).catch(() => []);

    const rawEndpoints: Array<{ baseUrl: string; apiKey: string | null; endpointId?: string }> = [];
    if (primary?.baseUrl) {
      rawEndpoints.push({
        baseUrl: primary.baseUrl,
        apiKey: primary.apiKey,
        endpointId: primary.endpointId,
      });
    }
    for (const ep of alts) {
      rawEndpoints.push({
        baseUrl: ep.baseUrl,
        apiKey: ep.apiKey,
        endpointId: ep.id,
      });
    }

    const seen = new Set<string>();
    for (const ep of rawEndpoints) {
      const baseUrl = normalizeGatewayBaseUrl(ep.baseUrl);
      if (!baseUrl || isDeepSeekInternalEndpoint(ep.endpointId, baseUrl)) continue;
      const dedupeKey = ep.endpointId || baseUrl;
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);

      const endpointId = ep.endpointId || `gateway:${baseUrl}`;
      const headers: Record<string, string> = {
        "Content-Type": "application/json",
      };
      if (ep.apiKey?.trim()) {
        headers.Authorization = `Bearer ${ep.apiKey.trim()}`;
      }
      candidates.push({
        provider: "gateway",
        providerLabel,
        modelRef: stepRef,
        upstreamModel,
        url: `${baseUrl}/chat/completions`,
        headers,
        endpointId,
        coolId: `${endpointId}::${upstreamModel}`,
      });
    }
  }

  return candidates;
}

function buildUpstreamChatPayload(
  reqBody: Record<string, unknown>,
  upstreamModel: string,
  includeAutoStreamOptions: boolean,
): { payload: Record<string, unknown>; hasAutoStreamOptions: boolean } {
  const payload: Record<string, unknown> = {
    model: upstreamModel,
  };

  for (const field of PASSTHROUGH_FIELDS) {
    if (reqBody[field] !== undefined) {
      payload[field] = reqBody[field];
    }
  }

  const isStream = reqBody.stream === true;
  const hasAutoStreamOptions =
    isStream && reqBody.stream_options === undefined && includeAutoStreamOptions;
  if (hasAutoStreamOptions) {
    payload.stream_options = { include_usage: true };
  }

  return { payload, hasAutoStreamOptions };
}

function extractUpstreamErrorMessage(rawText: string, status: number): string {
  const trimmed = rawText.trim();
  if (!trimmed) return `Upstream HTTP ${status}`;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const rec = parsed as Record<string, unknown>;
      const errObj = rec.error;
      if (errObj && typeof errObj === "object" && !Array.isArray(errObj)) {
        const msg = (errObj as Record<string, unknown>).message;
        if (typeof msg === "string" && msg.trim()) return msg.trim();
      }
      if (typeof errObj === "string" && errObj.trim()) return errObj.trim();
      if (typeof rec.message === "string" && rec.message.trim()) return rec.message.trim();
    }
  } catch {
    // Texto simples não-JSON
  }
  return trimmed.slice(0, 500);
}

function isModelIncompatibilityHttp400(status: number, message: string): boolean {
  if (status !== 400) return false;
  const msg = (message || "").toLowerCase();
  return (
    /does not support image|image input|images?\s+(?:are|is)\s+not supported|multimodal.*not supported|vision.*not supported/i.test(
      msg,
    ) ||
    /no endpoints found|no available providers|not a valid model/i.test(msg) ||
    /support tool use|does not support tools|tools?\s+(?:are|is)\s+not supported|tool calling.*not supported|function calling.*not supported/i.test(
      msg,
    )
  );
}

function isBridgeFailoverableStatus(status: number, message: string): boolean {
  if (
    status === 401 ||
    status === 402 ||
    status === 403 ||
    status === 404 ||
    status === 408 ||
    status === 429 ||
    status >= 500
  ) {
    return true;
  }
  if (isModelIncompatibilityHttp400(status, message)) {
    return true;
  }
  return isFailoverableStatus(status, message) || isModelLevelFatalError(status, message);
}

async function fetchWithConnectTimeout(
  url: string,
  headers: Record<string, string>,
  body: Record<string, unknown>,
  isStream: boolean,
  outerSignal?: AbortSignal,
): Promise<Response> {
  outerSignal?.throwIfAborted();

  const controller = new AbortController();
  const onOuterAbort = (): void => {
    controller.abort(outerSignal?.reason);
  };
  if (outerSignal) {
    outerSignal.addEventListener("abort", onOuterAbort, { once: true });
  }

  const timeoutMs = getOpenCodeBridgeTimeoutMs();
  const timer = setTimeout(() => {
    controller.abort(new Error(`Upstream timeout após ${timeoutMs}ms`));
  }, timeoutMs);
  timer.unref?.();

  try {
    return await fetch(url, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timer);
    if (!isStream && outerSignal) {
      outerSignal.removeEventListener("abort", onOuterAbort);
    }
  }
}

interface CandidateAttemptOutcome {
  ok: true;
  result: OpenCodeBridgeUpstreamResult;
}

interface CandidateAttemptFailure {
  ok: false;
  error: Error;
  failoverable: boolean;
  modelFatal: boolean;
}

async function tryCandidate(
  candidate: BridgeUpstreamCandidate,
  reqBody: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<CandidateAttemptOutcome | CandidateAttemptFailure> {
  const isStream = reqBody.stream === true;
  const startedAt = Date.now();
  const { payload, hasAutoStreamOptions } = buildUpstreamChatPayload(
    reqBody,
    candidate.upstreamModel,
    true,
  );

  let res: Response;
  try {
    res = await fetchWithConnectTimeout(
      candidate.url,
      candidate.headers,
      payload,
      isStream,
      signal,
    );

    if (!res.ok && res.status === 400 && (hasAutoStreamOptions || payload.stream_options !== undefined)) {
      const firstErrText = await res.text().catch(() => "");
      if (/stream_options/i.test(firstErrText)) {
        const retryPayload = { ...payload };
        delete retryPayload.stream_options;
        res = await fetchWithConnectTimeout(
          candidate.url,
          candidate.headers,
          retryPayload,
          isStream,
          signal,
        );
      } else {
        const msg = extractUpstreamErrorMessage(firstErrText, res.status);
        return handleHttpFailure(candidate, res.status, msg);
      }
    }
  } catch (err) {
    if (signal?.aborted) {
      throw signal.reason instanceof Error ? signal.reason : new Error("Requisição abortada.");
    }
    const message = err instanceof Error ? err.message : String(err);
    recordModelFailure(candidate.provider, candidate.upstreamModel, {
      isTimeout: true,
      message,
    });
    return {
      ok: false,
      error: new ProviderHttpError(502, `${candidate.providerLabel}: ${message}`, candidate.endpointId),
      failoverable: true,
      modelFatal: false,
    };
  }

  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    const msg = extractUpstreamErrorMessage(errText, res.status);
    return handleHttpFailure(candidate, res.status, msg);
  }

  if (isStream) {
    if (!res.body) {
      return {
        ok: false,
        error: new ProviderHttpError(
          502,
          `${candidate.providerLabel} retornou resposta SSE sem body.`,
          candidate.endpointId,
        ),
        failoverable: true,
        modelFatal: false,
      };
    }

    clearEndpointCooldown(candidate.endpointId);
    clearEndpointCooldown(candidate.coolId);
    recordModelSuccess(candidate.provider, candidate.upstreamModel, Date.now() - startedAt);

    const sseHeaders: Record<string, string> = {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Painel-Provider": candidate.providerLabel,
      "X-Painel-Model": candidate.modelRef,
    };
    const response = new Response(res.body, {
      status: res.status,
      headers: sseHeaders,
    });

    return {
      ok: true,
      result: {
        ok: true,
        stream: true,
        status: res.status,
        body: response.body ?? res.body,
        response,
        headers: sseHeaders,
        provider: candidate.providerLabel,
        providerLabel: candidate.providerLabel,
        model: candidate.upstreamModel,
        modelUsed: candidate.modelRef,
        modelRef: candidate.modelRef,
      },
    };
  }

  let json: unknown;
  try {
    json = await res.json();
  } catch {
    return {
      ok: false,
      error: new ProviderHttpError(
        502,
        `${candidate.providerLabel} retornou JSON inválido.`,
        candidate.endpointId,
      ),
      failoverable: true,
      modelFatal: false,
    };
  }

  if (!json || typeof json !== "object" || Array.isArray(json)) {
    return {
      ok: false,
      error: new ProviderHttpError(
        502,
        `${candidate.providerLabel} retornou payload não-objeto.`,
        candidate.endpointId,
      ),
      failoverable: true,
      modelFatal: false,
    };
  }

  clearEndpointCooldown(candidate.endpointId);
  clearEndpointCooldown(candidate.coolId);
  recordModelSuccess(candidate.provider, candidate.upstreamModel, Date.now() - startedAt);

  return {
    ok: true,
    result: {
      ok: true,
      stream: false,
      status: res.status,
      json: json as Record<string, unknown>,
      headers: {
        "X-Painel-Provider": candidate.providerLabel,
        "X-Painel-Model": candidate.modelRef,
      },
      provider: candidate.providerLabel,
      providerLabel: candidate.providerLabel,
      model: candidate.upstreamModel,
      modelUsed: candidate.modelRef,
      modelRef: candidate.modelRef,
    },
  };
}

function handleHttpFailure(
  candidate: BridgeUpstreamCandidate,
  status: number,
  message: string,
): CandidateAttemptFailure {
  const modelIncompat = isModelIncompatibilityHttp400(status, message);
  const modelFatal =
    status === 404 ||
    modelIncompat ||
    isModelLevelFatalError(status, message);

  if ((status === 401 || status === 403) && !modelFatal) {
    markEndpointDead(candidate.endpointId);
  } else if (modelFatal) {
    recordModelFailure(candidate.provider, candidate.upstreamModel, { status, message });
    markEndpointCooldown(candidate.coolId);
  } else if (status === 402 || status === 408 || status === 429 || status >= 500 || isFailoverableStatus(status, message)) {
    recordModelFailure(candidate.provider, candidate.upstreamModel, { status, message });
    markEndpointCooldown(candidate.coolId);
  }

  return {
    ok: false,
    error: new ProviderHttpError(status, message, candidate.endpointId),
    failoverable: isBridgeFailoverableStatus(status, message),
    modelFatal,
  };
}

/**
 * Executa uma chamada `/v1/chat/completions` OpenAI-compatible para o OpenCode com
 * expansão de combos/`auto:free`, rotação multi-chave/conta e SSE passthrough.
 */
export async function executeOpenCodeBridgeChat(
  reqBody: Record<string, unknown>,
  opts: ExecuteOpenCodeBridgeChatOptions,
): Promise<OpenCodeBridgeUpstreamResult> {
  opts.signal?.throwIfAborted();

  const keys = await getAiKeys().catch(() => ({ ...EMPTY_KEYS }));
  const requireTools = Array.isArray(reqBody.tools) && reqBody.tools.length > 0;
  const requireVision = requestRequiresVision(reqBody);
  const steps = await expandResolvedModelSteps(
    opts.resolvedModelRef,
    keys,
    requireTools,
    requireVision,
  );

  if (steps.length === 0) {
    return {
      ok: false,
      stream: false,
      status: 400,
      providerLabel: formatAutonomousProviderLabel(opts.resolvedModelRef),
      modelUsed: opts.resolvedModelRef,
      error: `Nenhum modelo compatível encontrado para "${opts.resolvedModelRef}".`,
    };
  }

  let lastError: Error | null = null;
  let lastFailProvider: string = formatAutonomousProviderLabel(opts.resolvedModelRef);
  let lastFailModel: string = opts.resolvedModelRef;
  let anyCandidateBuilt = false;
  const probeFallbacks: BridgeUpstreamCandidate[] = [];

  for (const stepRef of steps) {
    opts.signal?.throwIfAborted();
    const parsed = parseModelRef(stepRef);
    const stepCandidates = await buildStepCandidates(stepRef, keys);
    if (stepCandidates.length === 0) continue;
    anyCandidateBuilt = true;

    const quarantined = isModelQuarantined(parsed.provider, parsed.model);
    if (quarantined && steps.length > 1) {
      continue;
    }

    const activeCandidates = stepCandidates.filter(
      (c) =>
        !isEndpointDead(c.endpointId) &&
        !isEndpointUnavailable(c.endpointId) &&
        !isEndpointUnavailable(c.coolId),
    );

    if (activeCandidates.length === 0) {
      const firstAlive = stepCandidates.find((c) => !isEndpointDead(c.endpointId));
      if (firstAlive) probeFallbacks.push(firstAlive);
      continue;
    }

    for (const candidate of activeCandidates) {
      const outcome = await tryCandidate(candidate, reqBody, opts.signal);
      if (outcome.ok) return outcome.result;
      lastError = outcome.error;
      lastFailProvider = candidate.providerLabel;
      lastFailModel = candidate.modelRef;
      if (!outcome.failoverable) {
        const status = outcome.error instanceof ProviderHttpError ? outcome.error.status : 400;
        return {
          ok: false,
          stream: false,
          status,
          providerLabel: lastFailProvider,
          modelUsed: lastFailModel,
          error: outcome.error.message,
        };
      }
      if (outcome.modelFatal) break;
    }
  }

  if (!lastError && probeFallbacks.length > 0) {
    for (const candidate of probeFallbacks) {
      const outcome = await tryCandidate(candidate, reqBody, opts.signal);
      if (outcome.ok) return outcome.result;
      lastError = outcome.error;
      lastFailProvider = candidate.providerLabel;
      lastFailModel = candidate.modelRef;
      if (!outcome.failoverable) {
        const status = outcome.error instanceof ProviderHttpError ? outcome.error.status : 400;
        return {
          ok: false,
          stream: false,
          status,
          providerLabel: lastFailProvider,
          modelUsed: lastFailModel,
          error: outcome.error.message,
        };
      }
    }
  }

  if (lastError) {
    const status = lastError instanceof ProviderHttpError ? lastError.status : 502;
    return {
      ok: false,
      stream: false,
      status: status >= 400 && status < 600 ? status : 502,
      providerLabel: lastFailProvider,
      modelUsed: lastFailModel,
      error: lastError.message,
    };
  }

  if (!anyCandidateBuilt) {
    return {
      ok: false,
      stream: false,
      status: 503,
      providerLabel: lastFailProvider,
      modelUsed: lastFailModel,
      error: `Nenhuma credencial configurada para o modelo "${opts.resolvedModelRef}".`,
    };
  }

  return {
    ok: false,
    stream: false,
    status: 503,
    providerLabel: lastFailProvider,
    modelUsed: lastFailModel,
    error: `Todas as credenciais para "${opts.resolvedModelRef}" estão indisponíveis ou em cooldown.`,
  };
}
