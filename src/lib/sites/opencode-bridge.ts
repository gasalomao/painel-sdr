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
  AUTO_FREE_MODEL_REF,
  isAutoFreeModelRef,
  isModelLevelFatalError,
  isModelQuarantined,
  isModelUnavailable,
  markModelQuarantined,
  profileFromAutoModelRef,
  rankFreeModelsFromCatalogs,
  recordModelFailure,
  recordModelSuccess,
  type AiTaskProfile,
} from "@/lib/ai-smart-free-router";
import { getCachedNvidiaModels, invalidateNvidiaModelsCache } from "@/lib/nvidia-model-discovery";
import { getCachedOpenRouterModels, invalidateOpenRouterModelsCache } from "@/lib/openrouter-model-discovery";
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
const DEFAULT_OPENCODE_BRIDGE_TIMEOUT_MS = 45_000;
const FALLBACK_STREAM_CONNECT_TIMEOUT_MS = 20_000;
const DEFAULT_OPENCODE_BRIDGE_STREAM_IDLE_MS = 45_000;

export function getOpenCodeBridgeTimeoutMs(): number {
  const raw = process.env.OPENCODE_BRIDGE_TIMEOUT_MS?.trim();
  if (!raw) return DEFAULT_OPENCODE_BRIDGE_TIMEOUT_MS;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_OPENCODE_BRIDGE_TIMEOUT_MS;
}

export function getOpenCodeBridgeStreamIdleMs(): number {
  const raw = process.env.OPENCODE_BRIDGE_STREAM_IDLE_MS?.trim();
  if (!raw) return DEFAULT_OPENCODE_BRIDGE_STREAM_IDLE_MS;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_OPENCODE_BRIDGE_STREAM_IDLE_MS;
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

export interface OpenCodeBridgeSessionSwitch {
  from: string;
  to: string;
  reason: string;
  at: number;
}

export interface OpenCodeBridgeSessionSummary {
  sessionKey: string;
  requestedModelRef: string;
  activeModelRef: string;
  failoverCount: number;
  switches: OpenCodeBridgeSessionSwitch[];
  lastError?: string;
  updatedAt: number;
}

export interface OpenCodeBridgeSwitchEvent {
  sessionKey: string;
  from: string;
  to: string;
  reason: string;
  at: number;
  failoverCount: number;
}

export interface ExecuteOpenCodeBridgeChatOptions {
  resolvedModelRef: string;
  signal?: AbortSignal;
  sessionKey?: string;
  allowFreeEmergencyFallback?: boolean;
  taskProfile?: AiTaskProfile;
}

interface BridgeSwitchSubscription {
  prefix: string;
  listener: (event: OpenCodeBridgeSwitchEvent) => void;
}

const BRIDGE_SESSION_STATE = new Map<string, OpenCodeBridgeSessionSummary>();
const BRIDGE_SWITCH_SUBSCRIPTIONS = new Set<BridgeSwitchSubscription>();
const BRIDGE_INITIAL_CHOICE_EMITTED = new Set<string>();
const BRIDGE_SESSION_TTL_MS = 2 * 60 * 60 * 1000;

function isComboAutoFreeRef(modelRef: string): boolean {
  const clean = (modelRef || "").trim();
  if (!clean) return false;
  if (isAutoFreeModelRef(clean)) return true;
  const parsed = parseModelRef(clean);
  return (
    parsed.provider === "combo" &&
    (isAutoFreeModelRef(parsed.model) || /^auto-free(?:-fast)?$/i.test(parsed.model.trim()))
  );
}

/**
 * Inscreve um listener para eventos de troca/seleção de modelo do Bridge IA
 * cujo `sessionKey` corresponda exatamente a `jobIdPrefix` ou comece com `${jobIdPrefix}:`.
 */
export function subscribeOpenCodeBridgeSwitch(
  jobIdPrefix: string,
  listener: (event: OpenCodeBridgeSwitchEvent) => void,
): () => void {
  const prefix = (jobIdPrefix || "").trim();
  if (!prefix) {
    return () => {};
  }
  const sub: BridgeSwitchSubscription = { prefix, listener };
  BRIDGE_SWITCH_SUBSCRIPTIONS.add(sub);
  return () => {
    BRIDGE_SWITCH_SUBSCRIPTIONS.delete(sub);
  };
}

function notifyBridgeSwitchListeners(event: OpenCodeBridgeSwitchEvent): void {
  for (const sub of Array.from(BRIDGE_SWITCH_SUBSCRIPTIONS)) {
    if (event.sessionKey === sub.prefix || event.sessionKey.startsWith(`${sub.prefix}:`)) {
      try {
        sub.listener({ ...event });
      } catch {
        // Telemetria nunca deve interromper o fluxo do Bridge IA
      }
    }
  }
}

function pruneExpiredBridgeSessions(): void {
  const now = Date.now();
  for (const [key, entry] of BRIDGE_SESSION_STATE.entries()) {
    if (now - entry.updatedAt > BRIDGE_SESSION_TTL_MS) {
      BRIDGE_SESSION_STATE.delete(key);
      BRIDGE_INITIAL_CHOICE_EMITTED.delete(key);
    }
  }
}

export function getOpenCodeBridgeSessionSummary(
  sessionKey: string,
): OpenCodeBridgeSessionSummary | null {
  const key = (sessionKey || "").trim();
  if (!key) return null;
  const entry = BRIDGE_SESSION_STATE.get(key);
  if (!entry) return null;
  return {
    ...entry,
    switches: entry.switches.map((s) => ({ ...s })),
  };
}

export function clearOpenCodeBridgeSession(sessionKey: string): void {
  const key = (sessionKey || "").trim();
  if (!key) return;
  BRIDGE_SESSION_STATE.delete(key);
  BRIDGE_INITIAL_CHOICE_EMITTED.delete(key);
}

export function resetOpenCodeBridgeSessionsForTests(): void {
  BRIDGE_SESSION_STATE.clear();
  BRIDGE_SWITCH_SUBSCRIPTIONS.clear();
  BRIDGE_INITIAL_CHOICE_EMITTED.clear();
}

const RESET_HOOKS_SYM = Symbol.for("painel_sdr.ai_cooldown_reset_hooks");
const gResetHooks = globalThis as Record<symbol, unknown>;
if (!(gResetHooks[RESET_HOOKS_SYM] instanceof Set)) {
  gResetHooks[RESET_HOOKS_SYM] = new Set<() => void>();
}
(gResetHooks[RESET_HOOKS_SYM] as Set<() => void>).add(resetOpenCodeBridgeSessionsForTests);

/**
 * Indica se a referência de modelo pertence estritamente ao tier gratuito (NVIDIA NIM,
 * OpenRouter `:free`, `combo:auto-free*` ou combo composto apenas por modelos gratuitos).
 * Modelos pagos explicitamente selecionados nunca retornam `true` aqui.
 */
export function isFreeModelRef(
  modelRef: string,
  customCombos: AiKeys["aiCombos"] = [],
): boolean {
  const clean = (modelRef || "").trim();
  if (!clean) return false;
  if (isAutoFreeModelRef(clean)) return true;
  const parsed = parseModelRef(clean);
  if (parsed.provider === "combo") {
    if (
      isAutoFreeModelRef(parsed.model) ||
      /^auto-free(?:-fast)?$/i.test(parsed.model.trim())
    ) {
      return true;
    }
    const steps = resolveComboSteps(parsed.model, customCombos ?? []);
    return steps.length > 0 && steps.every((s) => isFreeModelRef(s, customCombos));
  }
  if (parsed.provider === "nvidia") return true;
  if (parsed.provider === "openrouter") {
    return /:free$/i.test(parsed.model.trim());
  }
  return false;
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
  /(?:^|[\/\-_:])(claude|gpt-4o|gpt-4\.1|gpt-4\.5|gpt-5|o3|o4|gemini|gemma-3|gemma-4|llama-4|pixtral|vision|vl|vlm|omni|multimodal|llava|internvl|molmo|neva|vila|paligemma|kosmos|kimi-k2\.5|mistral-medium-3|mistral-small-3\.1|qwen3-vl|qwen2\.5-vl|nemotron-3\.5-super-vl|glm-4\.5v|glm-4\.6v)(?:$|[\/\-_:.])/i;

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
  profileOverride?: AiTaskProfile,
): Promise<string[]> {
  const parsed = parseModelRef(modelRef);
  const profile =
    profileOverride || profileFromAutoModelRef(parsed.model, requireTools ? "agent" : "general");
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
  taskProfile?: AiTaskProfile,
  allowFreeEmergencyFallback = false,
): Promise<string[]> {
  const parsed = parseModelRef(resolvedModelRef);
  let rawSteps: string[];

  if (parsed.provider === "combo") {
    if (isComboAutoFreeRef(resolvedModelRef)) {
      rawSteps = await expandAutoFreeModelRef(
        resolvedModelRef,
        keys,
        requireTools,
        requireVision,
        taskProfile,
      );
    } else {
      const comboSteps = resolveComboSteps(parsed.model, keys.aiCombos);
      rawSteps = [];
      for (const step of comboSteps) {
        const stepParsed = parseModelRef(step);
        if (stepParsed.provider === "combo" && isComboAutoFreeRef(step)) {
          rawSteps.push(
            ...(await expandAutoFreeModelRef(step, keys, requireTools, requireVision, taskProfile)),
          );
        } else {
          rawSteps.push(step);
        }
      }
    }
  } else {
    rawSteps = [resolvedModelRef];
  }

  if (
    allowFreeEmergencyFallback &&
    isFreeModelRef(resolvedModelRef, keys.aiCombos) &&
    !(parsed.provider === "combo" && isComboAutoFreeRef(resolvedModelRef))
  ) {
    const emergencySteps = await expandAutoFreeModelRef(
      AUTO_FREE_MODEL_REF,
      keys,
      requireTools,
      requireVision,
      taskProfile || "site_builder",
    ).catch(() => []);
    rawSteps.push(...emergencySteps);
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

const CROSS_MODEL_STRIPPED_MSG_FIELDS = [
  "reasoning_content",
  "reasoning_details",
  "reasoning",
  "thinking",
  "thought",
  "thought_signature",
  "thoughtSignature",
  "thinking_blocks",
  "provider_specific_fields",
] as const;

export function sanitizeMessagesForModelSwitch(messages: unknown): unknown {
  if (!Array.isArray(messages)) return messages;

  return messages.map((rawMsg) => {
    if (!rawMsg || typeof rawMsg !== "object" || Array.isArray(rawMsg)) {
      return rawMsg;
    }
    const copy: Record<string, unknown> = { ...(rawMsg as Record<string, unknown>) };
    for (const field of CROSS_MODEL_STRIPPED_MSG_FIELDS) {
      if (field in copy) {
        delete copy[field];
      }
    }

    if (Array.isArray(copy.content)) {
      const filteredParts = copy.content
        .filter((rawPart) => {
          if (!rawPart || typeof rawPart !== "object" || Array.isArray(rawPart)) return true;
          const partType = String((rawPart as Record<string, unknown>).type || "")
            .trim()
            .toLowerCase();
          return (
            partType !== "thinking" &&
            partType !== "redacted_thinking" &&
            partType !== "reasoning"
          );
        })
        .map((rawPart) => {
          if (!rawPart || typeof rawPart !== "object" || Array.isArray(rawPart)) return rawPart;
          const partObj = rawPart as Record<string, unknown>;
          if (
            "thought" in partObj ||
            "thought_signature" in partObj ||
            "thoughtSignature" in partObj
          ) {
            const cleanedPart: Record<string, unknown> = { ...partObj };
            delete cleanedPart.thought;
            delete cleanedPart.thought_signature;
            delete cleanedPart.thoughtSignature;
            return cleanedPart;
          }
          return rawPart;
        });

      copy.content = filteredParts.length > 0 ? filteredParts : "";
    }

    return copy;
  });
}

function isImageContentPart(rawPart: unknown): boolean {
  if (!rawPart || typeof rawPart !== "object" || Array.isArray(rawPart)) return false;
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
  return false;
}

/**
 * Remove partes de imagem de `messages` quando o modelo escolhido pelo operador
 * opera em modo somente texto (ex.: `openrouter:z-ai/glm-5.3:free`,
 * `openrouter:nvidia/nemotron-3-ultra-550b-a55b:free`), preservando todo o briefing textual.
 */
export function stripImagesFromMessagesForTextOnlyModel(messages: unknown): unknown {
  if (!Array.isArray(messages)) return messages;

  return messages.map((rawMsg) => {
    if (!rawMsg || typeof rawMsg !== "object" || Array.isArray(rawMsg)) {
      return rawMsg;
    }
    const copy: Record<string, unknown> = { ...(rawMsg as Record<string, unknown>) };
    if ("attachments" in copy) {
      delete copy.attachments;
    }
    if (Array.isArray(copy.content)) {
      let strippedCount = 0;
      const kept = copy.content.filter((part) => {
        if (isImageContentPart(part)) {
          strippedCount += 1;
          return false;
        }
        return true;
      });
      if (strippedCount > 0) {
        kept.push({
          type: "text",
          text: `[${strippedCount} imagem(ns) anexada(s) omitida(s): modelo em modo texto — use FOTOS-CATALOGO.json e INFORMACOES-DO-NEGOCIO.txt]`,
        });
      }
      copy.content = kept.length > 0 ? kept : "";
    }
    return copy;
  });
}

function isKnownTextOnlyCatalogCandidate(candidate: BridgeUpstreamCandidate): boolean {
  const targetLower = candidate.upstreamModel.trim().toLowerCase();
  if (!targetLower) return false;

  if (candidate.provider === "openrouter") {
    const cached = getCachedOpenRouterModels(true).find(
      (m) => m.id.trim().toLowerCase() === targetLower,
    );
    if (cached && Array.isArray(cached.inputModalities) && cached.inputModalities.length > 0) {
      return !cached.inputModalities.some((mod) => mod.trim().toLowerCase() === "image");
    }
    return false;
  }

  if (candidate.provider === "nvidia") {
    const cached = getCachedNvidiaModels().find(
      (m) => m.id.trim().toLowerCase() === targetLower,
    );
    if (cached) {
      if (Array.isArray(cached.inputModalities) && cached.inputModalities.length > 0) {
        return !cached.inputModalities.some((mod) => mod.trim().toLowerCase() === "image");
      }
      if (typeof cached.supportsVision === "boolean") {
        return !cached.supportsVision;
      }
    }
    return false;
  }

  return false;
}

function buildUpstreamChatPayload(
  reqBody: Record<string, unknown>,
  upstreamModel: string,
  includeAutoStreamOptions: boolean,
  sanitizeCrossModel = false,
  stripImages = false,
): { payload: Record<string, unknown>; hasAutoStreamOptions: boolean } {
  const payload: Record<string, unknown> = {
    model: upstreamModel,
  };

  for (const field of PASSTHROUGH_FIELDS) {
    if (reqBody[field] !== undefined) {
      let value: unknown = reqBody[field];
      if (field === "messages") {
        if (sanitizeCrossModel) value = sanitizeMessagesForModelSwitch(value);
        if (stripImages) value = stripImagesFromMessagesForTextOnlyModel(value);
      }
      payload[field] = value;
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

function isImageUnsupportedHttp400(status: number, message: string): boolean {
  if (status !== 400) return false;
  const msg = (message || "").toLowerCase();
  return /does not support image|image input|images?\s+(?:are|is)\s+not supported|multimodal.*not supported|vision.*not supported/i.test(
    msg,
  );
}

function isModelIncompatibilityHttp400(status: number, message: string): boolean {
  if (status !== 400) return false;
  const msg = (message || "").toLowerCase();
  return (
    isImageUnsupportedHttp400(status, message) ||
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
  timeoutOverrideMs?: number,
): Promise<Response> {
  outerSignal?.throwIfAborted();

  const controller = new AbortController();
  const onOuterAbort = (): void => {
    controller.abort(outerSignal?.reason);
  };
  if (outerSignal) {
    outerSignal.addEventListener("abort", onOuterAbort, { once: true });
  }

  const timeoutMs =
    typeof timeoutOverrideMs === "number" && Number.isFinite(timeoutOverrideMs) && timeoutOverrideMs > 0
      ? timeoutOverrideMs
      : getOpenCodeBridgeTimeoutMs();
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
  timedOut?: boolean;
}

function wrapStreamWithIdleTimeout(
  body: ReadableStream<Uint8Array>,
  idleMs: number,
  candidate: BridgeUpstreamCandidate,
  sessionKey?: string,
  outerSignal?: AbortSignal,
): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  let timer: ReturnType<typeof setTimeout> | null = null;
  let closed = false;

  const clearIdleTimer = (): void => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };

  const cleanupAll = (): void => {
    clearIdleTimer();
    if (outerSignal) {
      outerSignal.removeEventListener("abort", onOuterAbort);
    }
  };

  let onOuterAbort: () => void = () => {};

  return new ReadableStream<Uint8Array>({
    start(controller) {
      onOuterAbort = () => {
        if (closed) return;
        closed = true;
        cleanupAll();
        void reader.cancel(outerSignal?.reason).catch(() => {});
        try {
          controller.error(
            outerSignal?.reason instanceof Error
              ? outerSignal.reason
              : new Error("Requisição SSE abortada."),
          );
        } catch {
          // Stream já encerrado
        }
      };

      if (outerSignal) {
        if (outerSignal.aborted) {
          onOuterAbort();
          return;
        }
        outerSignal.addEventListener("abort", onOuterAbort, { once: true });
      }

      const armIdleTimer = (): void => {
        clearIdleTimer();
        timer = setTimeout(() => {
          if (closed) return;
          closed = true;
          cleanupAll();
          const msg = `${candidate.providerLabel}: Stream SSE ocioso por ${idleMs}ms em ${candidate.modelRef}`;
          recordModelFailure(candidate.provider, candidate.upstreamModel, {
            isTimeout: true,
            message: msg,
          });
          markEndpointCooldown(candidate.coolId);
          if (sessionKey) {
            const existing = BRIDGE_SESSION_STATE.get(sessionKey);
            if (existing) {
              existing.lastError = msg;
              existing.updatedAt = Date.now();
            }
          }
          void reader.cancel(new Error(msg)).catch(() => {});
          try {
            controller.error(new Error(msg));
          } catch {
            // Stream já encerrado
          }
        }, idleMs);
        timer.unref?.();
      };

      const pump = (): void => {
        if (closed) return;
        armIdleTimer();
        reader
          .read()
          .then(({ done, value }) => {
            if (closed) return;
            clearIdleTimer();
            if (done) {
              closed = true;
              cleanupAll();
              controller.close();
              return;
            }
            if (value) {
              controller.enqueue(value);
            }
            pump();
          })
          .catch((err) => {
            if (closed) return;
            closed = true;
            cleanupAll();
            try {
              controller.error(err);
            } catch {
              // Stream já encerrado
            }
          });
      };

      pump();
    },
    cancel(reason) {
      if (closed) return;
      closed = true;
      cleanupAll();
      return reader.cancel(reason).catch(() => {});
    },
  });
}

async function tryCandidate(
  candidate: BridgeUpstreamCandidate,
  reqBody: Record<string, unknown>,
  signal?: AbortSignal,
  sanitizeCrossModel = false,
  sessionKey?: string,
  connectTimeoutMs?: number,
  stripImages = false,
  allowTextOnlyRetry = false,
): Promise<CandidateAttemptOutcome | CandidateAttemptFailure> {
  const isStream = reqBody.stream === true;
  const startedAt = Date.now();
  const { payload, hasAutoStreamOptions } = buildUpstreamChatPayload(
    reqBody,
    candidate.upstreamModel,
    true,
    sanitizeCrossModel,
    stripImages,
  );

  let res: Response;
  try {
    res = await fetchWithConnectTimeout(
      candidate.url,
      candidate.headers,
      payload,
      isStream,
      signal,
      connectTimeoutMs,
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
          connectTimeoutMs,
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
    const isTimeout = /timeout|aborted/i.test(message);
    markEndpointCooldown(candidate.coolId);
    recordModelFailure(candidate.provider, candidate.upstreamModel, {
      isTimeout: true,
      message,
    });
    if (process.env.NODE_ENV !== "test") {
      console.warn(
        `[opencode-bridge] ${isTimeout ? "Timeout/cooldown" : "Erro de rede"} em ${candidate.modelRef}: ${message.slice(0, 160)}`,
      );
    }
    return {
      ok: false,
      error: new ProviderHttpError(502, `${candidate.providerLabel}: ${message}`, candidate.endpointId),
      failoverable: true,
      modelFatal: false,
      timedOut: isTimeout,
    };
  }

  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    const msg = extractUpstreamErrorMessage(errText, res.status);
    if (
      allowTextOnlyRetry &&
      !stripImages &&
      isImageUnsupportedHttp400(res.status, msg) &&
      requestRequiresVision(reqBody)
    ) {
      if (process.env.NODE_ENV !== "test") {
        console.info(
          `[opencode-bridge] Modelo explícito ${candidate.modelRef} é somente texto — reenviando sem anexos de imagem.`,
        );
      }
      return tryCandidate(
        candidate,
        reqBody,
        signal,
        sanitizeCrossModel,
        sessionKey,
        connectTimeoutMs,
        true,
        false,
      );
    }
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
    const watchedBody = wrapStreamWithIdleTimeout(
      res.body,
      getOpenCodeBridgeStreamIdleMs(),
      candidate,
      sessionKey,
      signal,
    );
    const response = new Response(watchedBody, {
      status: res.status,
      headers: sseHeaders,
    });

    return {
      ok: true,
      result: {
        ok: true,
        stream: true,
        status: res.status,
        body: response.body ?? watchedBody,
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
    markModelQuarantined(candidate.provider, candidate.upstreamModel, message);
    recordModelFailure(candidate.provider, candidate.upstreamModel, { status, message });
    markEndpointCooldown(candidate.coolId);
    if (candidate.provider === "openrouter") {
      invalidateOpenRouterModelsCache();
    } else if (candidate.provider === "nvidia") {
      invalidateNvidiaModelsCache();
    }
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

  pruneExpiredBridgeSessions();
  const sessionKey = opts.sessionKey?.trim() || undefined;
  const existingSession = sessionKey ? BRIDGE_SESSION_STATE.get(sessionKey) : undefined;

  const keys = await getAiKeys().catch(() => ({ ...EMPTY_KEYS }));
  const requireTools = Array.isArray(reqBody.tools) && reqBody.tools.length > 0;
  const requireVision = requestRequiresVision(reqBody);
  const expandedSteps = await expandResolvedModelSteps(
    opts.resolvedModelRef,
    keys,
    requireTools,
    requireVision,
    opts.taskProfile,
    Boolean(opts.allowFreeEmergencyFallback),
  );

  // Sticky session: se esta execução já migrou para outro modelo saudável, começa direto por ele
  const steps = [...expandedSteps];
  if (existingSession?.activeModelRef) {
    const stickyRef = existingSession.activeModelRef.trim();
    const stickyParsed = parseModelRef(stickyRef);
    const stickyAllowed =
      stickyRef &&
      !isStepIncompatible(stickyRef) &&
      !isModelQuarantined(stickyParsed.provider, stickyParsed.model);
    if (stickyAllowed) {
      const idx = steps.findIndex((s) => s.toLowerCase() === stickyRef.toLowerCase());
      if (idx > 0) {
        steps.splice(idx, 1);
        steps.unshift(stickyRef);
      } else if (idx === -1) {
        steps.unshift(stickyRef);
      }
    }
  }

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

  const recordSessionSuccess = (chosenRef: string, switchReason?: string): void => {
    if (!sessionKey) return;
    const now = Date.now();
    const current = BRIDGE_SESSION_STATE.get(sessionKey) ?? {
      sessionKey,
      requestedModelRef: opts.resolvedModelRef,
      activeModelRef: steps[0],
      failoverCount: 0,
      switches: [],
      updatedAt: now,
    };
    const prevRef = current.activeModelRef;
    const isAutoFreeRequest = isComboAutoFreeRef(current.requestedModelRef);

    if (prevRef && prevRef.toLowerCase() !== chosenRef.toLowerCase()) {
      if (isComboAutoFreeRef(prevRef)) {
        if (isAutoFreeRequest && !BRIDGE_INITIAL_CHOICE_EMITTED.has(sessionKey)) {
          BRIDGE_INITIAL_CHOICE_EMITTED.add(sessionKey);
          if (process.env.NODE_ENV !== "test") {
            console.info(
              `[opencode-bridge] Seleção inicial (${current.requestedModelRef}) -> ${chosenRef}`,
            );
          }
          notifyBridgeSwitchListeners({
            sessionKey,
            from: current.requestedModelRef,
            to: chosenRef,
            reason: "Seleção inicial automática (auto-free)",
            at: now,
            failoverCount: current.failoverCount,
          });
        }
      } else {
        current.failoverCount += 1;
        const reason = switchReason || "Failover automático entre modelos gratuitos";
        current.switches.push({
          from: prevRef,
          to: chosenRef,
          reason,
          at: now,
        });
        if (current.switches.length > 20) {
          current.switches.splice(0, current.switches.length - 20);
        }
        BRIDGE_INITIAL_CHOICE_EMITTED.add(sessionKey);
        if (process.env.NODE_ENV !== "test") {
          console.info(
            `[opencode-bridge] Failover ${prevRef} -> ${chosenRef} (${reason.slice(0, 140)})`,
          );
        }
        notifyBridgeSwitchListeners({
          sessionKey,
          from: prevRef,
          to: chosenRef,
          reason,
          at: now,
          failoverCount: current.failoverCount,
        });
      }
    } else if (isAutoFreeRequest && !BRIDGE_INITIAL_CHOICE_EMITTED.has(sessionKey)) {
      BRIDGE_INITIAL_CHOICE_EMITTED.add(sessionKey);
      notifyBridgeSwitchListeners({
        sessionKey,
        from: current.requestedModelRef,
        to: chosenRef,
        reason: "Seleção inicial automática (auto-free)",
        at: now,
        failoverCount: current.failoverCount,
      });
    }

    current.activeModelRef = chosenRef;
    current.updatedAt = now;
    BRIDGE_SESSION_STATE.set(sessionKey, current);
  };

  const recordSessionFailure = (errMsg: string): void => {
    if (!sessionKey) return;
    const now = Date.now();
    const current = BRIDGE_SESSION_STATE.get(sessionKey) ?? {
      sessionKey,
      requestedModelRef: opts.resolvedModelRef,
      activeModelRef: opts.resolvedModelRef,
      failoverCount: 0,
      switches: [],
      updatedAt: now,
    };
    current.lastError = errMsg;
    current.updatedAt = now;
    BRIDGE_SESSION_STATE.set(sessionKey, current);
  };

  let lastError: Error | null = null;
  let lastFailProvider: string = formatAutonomousProviderLabel(opts.resolvedModelRef);
  let lastFailModel: string = opts.resolvedModelRef;
  let anyCandidateBuilt = false;
  const probeFallbacks: BridgeUpstreamCandidate[] = [];

  for (let stepIdx = 0; stepIdx < steps.length; stepIdx++) {
    const stepRef = steps[stepIdx];
    opts.signal?.throwIfAborted();
    const parsed = parseModelRef(stepRef);
    const stepCandidates = await buildStepCandidates(stepRef, keys);
    if (stepCandidates.length === 0) continue;
    anyCandidateBuilt = true;

    const quarantined = isModelQuarantined(parsed.provider, parsed.model);
    if (quarantined && steps.length > 1) {
      continue;
    }

    const modelCooledDown = isModelUnavailable(parsed.provider, parsed.model);
    if (modelCooledDown && steps.length > 1) {
      const firstAlive = stepCandidates.find((c) => !isEndpointDead(c.endpointId));
      if (firstAlive) probeFallbacks.push(firstAlive);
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

    const sanitizeCrossModel =
      Boolean(existingSession && existingSession.failoverCount > 0) ||
      stepRef.toLowerCase() !== steps[0].toLowerCase() ||
      (lastError !== null && stepRef.toLowerCase() !== opts.resolvedModelRef.toLowerCase());

    // Em degraus de fallback SSE já após falha do titular, limita espera de headers a 20s para não travar minutos em endpoints mortos.
    const connectTimeoutMs =
      stepIdx > 0 && reqBody.stream === true
        ? Math.min(getOpenCodeBridgeTimeoutMs(), FALLBACK_STREAM_CONNECT_TIMEOUT_MS)
        : undefined;

    // Se o usuário escolheu explicitamente um modelo somente texto (ex.: openrouter:z-ai/glm-5.3:free),
    // removemos os anexos de imagem para ele operar normalmente em modo texto sem HTTP 400 nem quarentena.
    const isExplicitPrimaryStep =
      stepIdx === 0 &&
      !isComboAutoFreeRef(opts.resolvedModelRef) &&
      stepRef.toLowerCase() === opts.resolvedModelRef.trim().toLowerCase();

    for (const candidate of activeCandidates) {
      const stripImagesUpfront =
        isExplicitPrimaryStep && requireVision && isKnownTextOnlyCatalogCandidate(candidate);
      const outcome = await tryCandidate(
        candidate,
        reqBody,
        opts.signal,
        sanitizeCrossModel,
        sessionKey,
        connectTimeoutMs,
        stripImagesUpfront,
        isExplicitPrimaryStep && requireVision,
      );
      if (outcome.ok) {
        recordSessionSuccess(candidate.modelRef, lastError?.message);
        return outcome.result;
      }
      lastError = outcome.error;
      lastFailProvider = candidate.providerLabel;
      lastFailModel = candidate.modelRef;
      if (!outcome.failoverable) {
        const status = outcome.error instanceof ProviderHttpError ? outcome.error.status : 400;
        recordSessionFailure(outcome.error.message);
        return {
          ok: false,
          stream: false,
          status,
          providerLabel: lastFailProvider,
          modelUsed: lastFailModel,
          error: outcome.error.message,
        };
      }
      if (outcome.modelFatal || outcome.timedOut) break;
    }
  }

  if (!lastError && probeFallbacks.length > 0) {
    for (const candidate of probeFallbacks) {
      const sanitizeCrossModel =
        Boolean(existingSession && existingSession.failoverCount > 0) ||
        candidate.modelRef.toLowerCase() !== steps[0].toLowerCase();
      const outcome = await tryCandidate(
        candidate,
        reqBody,
        opts.signal,
        sanitizeCrossModel,
        sessionKey,
      );
      if (outcome.ok) {
        recordSessionSuccess(candidate.modelRef, lastError?.message);
        return outcome.result;
      }
      lastError = outcome.error;
      lastFailProvider = candidate.providerLabel;
      lastFailModel = candidate.modelRef;
      if (!outcome.failoverable) {
        const status = outcome.error instanceof ProviderHttpError ? outcome.error.status : 400;
        recordSessionFailure(outcome.error.message);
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
    recordSessionFailure(lastError.message);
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
    const errMsg = `Nenhuma credencial configurada para o modelo "${opts.resolvedModelRef}".`;
    recordSessionFailure(errMsg);
    return {
      ok: false,
      stream: false,
      status: 503,
      providerLabel: lastFailProvider,
      modelUsed: lastFailModel,
      error: errMsg,
    };
  }

  const errMsg = `Todas as credenciais para "${opts.resolvedModelRef}" estão indisponíveis ou em cooldown.`;
  recordSessionFailure(errMsg);
  return {
    ok: false,
    stream: false,
    status: 503,
    providerLabel: lastFailProvider,
    modelUsed: lastFailModel,
    error: errMsg,
  };
}
