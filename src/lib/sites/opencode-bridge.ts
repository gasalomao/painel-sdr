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
  getModelHealthSnapshot,
  isAutoFreeModelRef,
  isModelLevelFatalError,
  isModelQuarantined,
  isModelUnavailable,
  markModelQuarantined,
  markModelTemporaryCooldown,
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
const DEFAULT_OPENCODE_BRIDGE_TIMEOUT_MS = 120_000;
export const FALLBACK_STREAM_CONNECT_TIMEOUT_MS = 90_000;
export const FREE_PRIMARY_STREAM_CONNECT_TIMEOUT_MS = 45_000;
export const FREE_FALLBACK_STREAM_CONNECT_TIMEOUT_MS = 30_000;
export const FAST_PROFILE_STREAM_CONNECT_TIMEOUT_MS = 20_000;
export const DEFAULT_OPENCODE_BRIDGE_STREAM_IDLE_MS = 120_000;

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
  /**
   * Quando `true`, exige obrigatoriamente candidato com suporte real a visão (imagens).
   * Nunca remove imagens via `stripImagesFromMessagesForTextOnlyModel`; pula modelos
   * somente texto, faz failover para candidatos com visão e falha com erro claro se
   * nenhum candidato com visão estiver disponível.
   */
  requireVision?: boolean;
  /** Esforço de raciocínio preferencial (aplicado em OpenRouter/NVIDIA quando suportado, com fallback automático). */
  reasoningEffort?: "low" | "medium" | "high";
  /** Modelos já tentados que devem ser evitados quando houver outra opção saudável disponível. */
  excludeModelRefs?: string[];
}

export type OpenCodeBridgeChatOptions = ExecuteOpenCodeBridgeChatOptions;

interface BridgeSwitchSubscription {
  prefix: string;
  listener: (event: OpenCodeBridgeSwitchEvent) => void;
}

export interface OpenCodeBridgeJobActivity {
  jobId: string;
  lastActivityAt: number;
  lastEventLabel: string;
  activeModelRef?: string;
  failoverCount: number;
  lastError?: string;
}

const BRIDGE_SESSION_STATE = new Map<string, OpenCodeBridgeSessionSummary>();
const BRIDGE_JOB_ACTIVITY = new Map<string, OpenCodeBridgeJobActivity>();
const RUNTIME_TEXT_ONLY_MODELS = new Set<string>();
const BRIDGE_SWITCH_SUBSCRIPTIONS = new Set<BridgeSwitchSubscription>();
const BRIDGE_INITIAL_CHOICE_EMITTED = new Set<string>();
const BRIDGE_SESSION_TTL_MS = 2 * 60 * 60 * 1000;

function extractBridgeJobId(sessionKey?: string): string {
  const clean = (sessionKey || "").trim();
  if (!clean) return "";
  const colonIdx = clean.indexOf(":");
  return (colonIdx > 0 ? clean.slice(0, colonIdx) : clean).trim();
}

function recordBridgeActivity(
  sessionKey: string | undefined,
  update: {
    lastEventLabel: string;
    activeModelRef?: string;
    failoverCount?: number;
    lastError?: string;
  },
): void {
  const jobId = extractBridgeJobId(sessionKey);
  if (!jobId) return;
  const now = Date.now();
  const prev = BRIDGE_JOB_ACTIVITY.get(jobId);
  BRIDGE_JOB_ACTIVITY.set(jobId, {
    jobId,
    lastActivityAt: now,
    lastEventLabel: update.lastEventLabel.slice(0, 120),
    activeModelRef: update.activeModelRef ?? prev?.activeModelRef,
    failoverCount:
      typeof update.failoverCount === "number" ? update.failoverCount : (prev?.failoverCount ?? 0),
    ...(update.lastError !== undefined
      ? { lastError: update.lastError.slice(0, 200) }
      : prev?.lastError
        ? { lastError: prev.lastError }
        : {}),
  });
}

export function getOpenCodeBridgeJobActivity(jobId: string): OpenCodeBridgeJobActivity | null {
  const key = (jobId || "").trim();
  if (!key) return null;
  const entry = BRIDGE_JOB_ACTIVITY.get(key);
  if (!entry) return null;
  if (Date.now() - entry.lastActivityAt > BRIDGE_SESSION_TTL_MS) {
    BRIDGE_JOB_ACTIVITY.delete(key);
    return null;
  }
  return { ...entry };
}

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
  for (const [jobId, entry] of BRIDGE_JOB_ACTIVITY.entries()) {
    if (now - entry.lastActivityAt > BRIDGE_SESSION_TTL_MS) {
      BRIDGE_JOB_ACTIVITY.delete(jobId);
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

/**
 * Retorna os `modelRef` já utilizados em sessões cujo `sessionKey` corresponde
 * a `sessionKeyPrefix` ou começa com `${sessionKeyPrefix}-` (ex.: `${jobId}:repair` e `:repair-2`).
 */
export function getBridgeSessionTriedModels(sessionKeyPrefix: string): string[] {
  const prefix = (sessionKeyPrefix || "").trim();
  if (!prefix) return [];

  const tried: string[] = [];
  const seen = new Set<string>();
  const addRef = (rawRef: string | undefined): void => {
    const clean = (rawRef || "").trim();
    if (!clean) return;
    const key = clean.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    tried.push(clean);
  };

  for (const [key, entry] of BRIDGE_SESSION_STATE.entries()) {
    if (key !== prefix && !key.startsWith(`${prefix}-`)) continue;
    addRef(entry.activeModelRef);
    for (const sw of entry.switches) {
      addRef(sw.from);
      addRef(sw.to);
    }
  }

  return tried;
}

export function resetOpenCodeBridgeSessionsForTests(): void {
  BRIDGE_SESSION_STATE.clear();
  BRIDGE_JOB_ACTIVITY.clear();
  RUNTIME_TEXT_ONLY_MODELS.clear();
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

function lookupCatalogVisionSupport(provider: string, upstreamModel: string): boolean | null {
  const targetLower = upstreamModel.trim().toLowerCase();
  if (!targetLower) return null;

  if (provider === "openrouter") {
    const cached = getCachedOpenRouterModels(true).find(
      (m) => m.id.trim().toLowerCase() === targetLower,
    );
    if (cached && Array.isArray(cached.inputModalities) && cached.inputModalities.length > 0) {
      return cached.inputModalities.some((mod) => mod.trim().toLowerCase() === "image");
    }
    return null;
  }

  if (provider === "nvidia") {
    const cached = getCachedNvidiaModels().find(
      (m) => m.id.trim().toLowerCase() === targetLower,
    );
    if (cached) {
      if (Array.isArray(cached.inputModalities) && cached.inputModalities.length > 0) {
        return cached.inputModalities.some((mod) => mod.trim().toLowerCase() === "image");
      }
      if (typeof cached.supportsVision === "boolean") {
        return cached.supportsVision;
      }
    }
    return null;
  }

  return null;
}

export function candidateSupportsVision(candidate: {
  provider: string;
  rawId: string;
  inputModalities?: string[];
  supportsVision?: boolean;
}): boolean {
  if (Array.isArray(candidate.inputModalities) && candidate.inputModalities.length > 0) {
    return candidate.inputModalities.some((m) => m.trim().toLowerCase() === "image");
  }
  if (typeof candidate.supportsVision === "boolean") {
    return candidate.supportsVision;
  }
  const catalogKnown = lookupCatalogVisionSupport(candidate.provider, candidate.rawId);
  if (catalogKnown !== null) {
    return catalogKnown;
  }
  return KNOWN_VISION_MODEL_RE.test(candidate.rawId);
}

export function modelRefSupportsVision(modelRef: string): boolean {
  const trimmed = (modelRef || "").trim();
  if (!trimmed) return false;
  const parsed = parseModelRef(trimmed);
  return candidateSupportsVision({
    provider: parsed.provider,
    rawId: parsed.model.trim(),
  });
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

  let filtered = ranked.filter((candidate) => {
    if (isStepIncompatible(candidate.modelRef)) return false;
    if (requireVision && !candidateSupportsVision(candidate)) return false;
    return true;
  });

  // Se todos os modelos gratuitos estiverem em cooldown temporário simultâneo (ex.: pico de 429),
  // inclui candidatos não-quarentenados para o bridge sondar/aguardar com probeFallbacks (25s) e retry wave.
  if (filtered.length === 0) {
    const fallbackRanked = await rankFreeModelsFromCatalogs({
      profile,
      requireTools,
      maxResults: 12,
      hasOpenRouter,
      hasNvidia,
      hasGateway,
      includeCoolingDown: true,
    });
    filtered = fallbackRanked.filter((candidate) => {
      if (isStepIncompatible(candidate.modelRef)) return false;
      if (requireVision && !candidateSupportsVision(candidate)) return false;
      return true;
    });
  }

  return filtered.slice(0, 8).map((candidate) => candidate.modelRef);
}

async function expandResolvedModelSteps(
  resolvedModelRef: string,
  keys: AiKeys,
  requireTools: boolean,
  requireVision: boolean,
  taskProfile?: AiTaskProfile,
  allowFreeEmergencyFallback = false,
  strictRequireVision = false,
): Promise<string[]> {
  const parsed = parseModelRef(resolvedModelRef);
  let rawSteps: string[];

  if (parsed.provider === "combo") {
    if (isComboAutoFreeRef(resolvedModelRef)) {
      rawSteps = await expandAutoFreeModelRef(
        resolvedModelRef,
        keys,
        requireTools,
        requireVision || strictRequireVision,
        taskProfile,
      );
      if (requireVision && !strictRequireVision) {
        const textOnlyBench = await expandAutoFreeModelRef(
          resolvedModelRef,
          keys,
          requireTools,
          false,
          taskProfile,
        ).catch(() => []);
        rawSteps.push(...textOnlyBench);
      }
    } else {
      const comboSteps = resolveComboSteps(parsed.model, keys.aiCombos);
      rawSteps = [];
      for (const step of comboSteps) {
        const stepParsed = parseModelRef(step);
        if (stepParsed.provider === "combo" && isComboAutoFreeRef(step)) {
          rawSteps.push(
            ...(await expandAutoFreeModelRef(
              step,
              keys,
              requireTools,
              requireVision || strictRequireVision,
              taskProfile,
            )),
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
    (allowFreeEmergencyFallback || strictRequireVision) &&
    isFreeModelRef(resolvedModelRef, keys.aiCombos) &&
    !(parsed.provider === "combo" && isComboAutoFreeRef(resolvedModelRef))
  ) {
    const emergencySteps = await expandAutoFreeModelRef(
      AUTO_FREE_MODEL_REF,
      keys,
      requireTools,
      requireVision || strictRequireVision,
      taskProfile || "site_builder",
    ).catch(() => []);
    rawSteps.push(...emergencySteps);
    // Quando visão NÃO é estrita (ex.: build/repair com contact-sheet opcional e FOTOS-CATALOGO.json em texto),
    // inclui também o banco de modelos gratuitos de código text-only após os modelos com visão.
    if (requireVision && !strictRequireVision) {
      const textOnlyBench = await expandAutoFreeModelRef(
        AUTO_FREE_MODEL_REF,
        keys,
        requireTools,
        false,
        taskProfile || "site_builder",
      ).catch(() => []);
      rawSteps.push(...textOnlyBench);
    }
  }

  const deduped: string[] = [];
  const seen = new Set<string>();
  for (const step of rawSteps) {
    const trimmed = (step || "").trim();
    if (!trimmed || isStepIncompatible(trimmed)) continue;
    if (strictRequireVision && !modelRefSupportsVision(trimmed)) continue;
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
  if (RUNTIME_TEXT_ONLY_MODELS.has(`${candidate.provider}::${candidate.upstreamModel.trim().toLowerCase()}`)) {
    return true;
  }
  return lookupCatalogVisionSupport(candidate.provider, candidate.upstreamModel) === false;
}

function buildUpstreamChatPayload(
  reqBody: Record<string, unknown>,
  upstreamModel: string,
  includeAutoStreamOptions: boolean,
  sanitizeCrossModel = false,
  stripImages = false,
  reasoningEffort?: "low" | "medium" | "high",
  provider?: BridgeProviderKind,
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

  if (
    reasoningEffort &&
    reqBody.reasoning === undefined &&
    (provider === "openrouter" || provider === "nvidia")
  ) {
    payload.reasoning = { effort: reasoningEffort };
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
        const errRec = errObj as Record<string, unknown>;
        const msg = typeof errRec.message === "string" ? errRec.message.trim() : "";
        const metadata =
          errRec.metadata && typeof errRec.metadata === "object" && !Array.isArray(errRec.metadata)
            ? (errRec.metadata as Record<string, unknown>)
            : null;
        const rawDetailRaw = typeof metadata?.raw === "string" ? metadata.raw.trim() : "";
        let rawDetail = rawDetailRaw;
        if (rawDetailRaw.startsWith("{")) {
          try {
            const inner = JSON.parse(rawDetailRaw) as Record<string, unknown>;
            const innerErr =
              inner.error && typeof inner.error === "object" && !Array.isArray(inner.error)
                ? (inner.error as Record<string, unknown>)
                : null;
            const innerMsg =
              (typeof innerErr?.message === "string" && innerErr.message.trim()) ||
              (typeof innerErr?.detail === "string" && innerErr.detail.trim()) ||
              (typeof inner.message === "string" && inner.message.trim()) ||
              (typeof inner.detail === "string" && inner.detail.trim()) ||
              (typeof inner.title === "string" && inner.title.trim()) ||
              "";
            if (innerMsg) rawDetail = innerMsg;
          } catch {
            // mantém rawDetailRaw
          }
        }
        if (msg && rawDetail && !msg.toLowerCase().includes(rawDetail.slice(0, 40).toLowerCase())) {
          return `${msg} (${rawDetail.slice(0, 220)})`;
        }
        if (msg) return msg;
        if (rawDetail) return rawDetail.slice(0, 300);
      }
      if (typeof errObj === "string" && errObj.trim()) return errObj.trim();
      if (typeof rec.message === "string" && rec.message.trim()) return rec.message.trim();
    }
  } catch {
    // Texto simples não-JSON
  }
  return trimmed.slice(0, 500);
}

function isReasoningUnsupportedHttp400(status: number, message: string): boolean {
  if (status !== 400) return false;
  const msg = (message || "").toLowerCase();
  return /reasoning|unrecognized|extra_forbidden|unknown field|additional properties/i.test(msg);
}

function isImageUnsupportedHttp400(status: number, message: string): boolean {
  if (status !== 400 && status !== 404) return false;
  const msg = (message || "").toLowerCase();
  return /no endpoints found that support image|does not support image|image input|images?\s+(?:are|is)\s+not supported|multimodal.*not supported|vision.*not supported/i.test(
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

function isContextLengthHttp400(status: number, message: string): boolean {
  if (status !== 400) return false;
  const msg = (message || "").toLowerCase();
  return /context_length_exceeded|maximum context length|context window|too many tokens|exceeds? (?:the )?(?:max(?:imum)? )?(?:context|token) (?:length|limit|window)/i.test(
    msg,
  );
}

function isDegradedFunctionHttp400(status: number, message: string): boolean {
  if (status !== 400 && status !== 404 && status !== 422 && status !== 502 && status !== 503) return false;
  const msg = (message || "").toLowerCase();
  return /degraded function|function cannot be invoked|function .* is degraded|function id .* degraded|function .* not found for account/i.test(
    msg,
  );
}

function isProviderErrorOrSafetyFilterHttp400(status: number, message: string): boolean {
  if (status !== 400 && status !== 422 && status !== 451) return false;
  const msg = (message || "").toLowerCase();
  return /provider returned error|content safety|safety screening|content_filter|content moderation|moderation|flagged by safety|blocked by safety|upstream error|upstream provider/i.test(
    msg,
  );
}

export function isBridgeFailoverableStatus(status: number, message: string): boolean {
  if (
    status === 401 ||
    status === 402 ||
    status === 403 ||
    status === 404 ||
    status === 408 ||
    status === 429 ||
    status === 451 ||
    status >= 500
  ) {
    return true;
  }
  if (
    isModelIncompatibilityHttp400(status, message) ||
    isContextLengthHttp400(status, message) ||
    isProviderErrorOrSafetyFilterHttp400(status, message) ||
    isDegradedFunctionHttp400(status, message)
  ) {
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
  contextExceeded?: boolean;
  providerRejected?: boolean;
}

const INITIAL_SSE_ERROR_PEEK_MAX_MS = 45_000;

function parseSseDataLineError(line: string): { status: number; message: string } | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith("data:")) return null;
  const payload = trimmed.slice(5).trim();
  if (!payload || payload === "[DONE]") return null;
  try {
    const parsed: unknown = JSON.parse(payload);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const rec = parsed as Record<string, unknown>;
    if (!rec.error || rec.choices) return null;
    const errObj =
      rec.error && typeof rec.error === "object" && !Array.isArray(rec.error)
        ? (rec.error as Record<string, unknown>)
        : null;
    const rawCode = Number(errObj?.code ?? rec.status ?? 502);
    const status = Number.isFinite(rawCode) && rawCode >= 400 && rawCode < 600 ? rawCode : 502;
    const message = extractUpstreamErrorMessage(payload, status);
    return { status, message };
  } catch {
    return null;
  }
}

async function peekInitialSseStream(
  body: ReadableStream<Uint8Array>,
  idleMs: number,
  outerSignal?: AbortSignal,
): Promise<
  | { ok: true; stream: ReadableStream<Uint8Array> }
  | { ok: false; status: number; message: string }
> {
  const reader = body.getReader();
  const buffered: Uint8Array[] = [];
  const decoder = new TextDecoder("utf-8");
  let sseLineBuf = "";
  const peekWindowMs = Math.min(Math.max(15, Math.floor(idleMs / 3)), INITIAL_SSE_ERROR_PEEK_MAX_MS);
  const deadline = Date.now() + peekWindowMs;
  let streamEnded = false;
  let pendingRead: Promise<ReadableStreamReadResult<Uint8Array>> | null = null;

  const makeReplayStream = (): ReadableStream<Uint8Array> =>
    new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of buffered) {
          controller.enqueue(chunk);
        }
        if (streamEnded) {
          controller.close();
          return;
        }
        const consumeRead = (
          readPromise: Promise<ReadableStreamReadResult<Uint8Array>>,
        ): void => {
          readPromise
            .then(({ done, value }) => {
              if (done) {
                controller.close();
                return;
              }
              if (value) controller.enqueue(value);
              consumeRead(reader.read());
            })
            .catch((err) => {
              try {
                controller.error(err);
              } catch {
                // Stream já encerrado
              }
            });
        };
        const firstRead = pendingRead ?? reader.read();
        pendingRead = null;
        consumeRead(firstRead);
      },
      cancel(reason) {
        return reader.cancel(reason).catch(() => {});
      },
    });

  while (true) {
    if (outerSignal?.aborted) {
      void reader.cancel(outerSignal.reason).catch(() => {});
      throw outerSignal.reason instanceof Error
        ? outerSignal.reason
        : new Error("Requisição SSE abortada.");
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;

    if (!pendingRead) {
      pendingRead = reader.read();
    }

    let timer: ReturnType<typeof setTimeout> | null = null;
    let onAbort: (() => void) | null = null;
    const raceResult = await Promise.race<
      | { kind: "read"; res: ReadableStreamReadResult<Uint8Array> }
      | { kind: "timeout" }
      | { kind: "error"; err: unknown }
    >([
      pendingRead.then(
        (res) => ({ kind: "read" as const, res }),
        (err) => ({ kind: "error" as const, err }),
      ),
      new Promise<{ kind: "timeout" }>((resolve) => {
        timer = setTimeout(() => resolve({ kind: "timeout" }), remaining);
        timer.unref?.();
        if (outerSignal) {
          onAbort = () => resolve({ kind: "timeout" });
          outerSignal.addEventListener("abort", onAbort, { once: true });
        }
      }),
    ]).finally(() => {
      if (timer !== null) clearTimeout(timer);
      if (outerSignal && onAbort) {
        outerSignal.removeEventListener("abort", onAbort);
      }
    });

    if (raceResult.kind === "timeout") {
      break;
    }
    pendingRead = null;
    if (raceResult.kind === "error") {
      void reader.cancel().catch(() => {});
      return {
        ok: false,
        status: 502,
        message:
          raceResult.err instanceof Error ? raceResult.err.message : String(raceResult.err),
      };
    }

    const { done, value } = raceResult.res;
    if (done) {
      streamEnded = true;
      break;
    }
    if (!value || value.byteLength === 0) continue;
    buffered.push(value);

    const text = sseLineBuf + decoder.decode(value, { stream: true });
    const lines = text.split("\n");
    sseLineBuf = lines.pop() ?? "";

    let sawSubstantiveLine = false;
    for (const rawLine of lines) {
      const trimmed = rawLine.trim();
      if (!trimmed || trimmed.startsWith(":")) continue;
      const sseErr = parseSseDataLineError(trimmed);
      if (sseErr) {
        void reader.cancel().catch(() => {});
        return { ok: false, status: sseErr.status, message: sseErr.message };
      }
      sawSubstantiveLine = true;
    }

    if (sawSubstantiveLine) {
      break;
    }

    const trimmedTail = sseLineBuf.trim();
    if (trimmedTail.length > 0 && !trimmedTail.startsWith(":")) {
      const tailErr = parseSseDataLineError(trimmedTail);
      if (tailErr) {
        void reader.cancel().catch(() => {});
        return { ok: false, status: tailErr.status, message: tailErr.message };
      }
      // Se o tail já tem JSON completo sem `error` ou não é SSE `data:`, libera logo.
      if (!trimmedTail.startsWith("data:") || trimmedTail.includes('"choices"')) {
        break;
      }
    }
  }

  return { ok: true, stream: makeReplayStream() };
}

function wrapStreamWithIdleTimeout(
  body: ReadableStream<Uint8Array>,
  idleMs: number,
  candidate: BridgeUpstreamCandidate,
  startedAt: number,
  sessionKey?: string,
  outerSignal?: AbortSignal,
): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  let timer: ReturnType<typeof setTimeout> | null = null;
  let closed = false;
  let sawSubstantiveChunk = false;
  let sawStreamError = false;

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

      const decoder = new TextDecoder("utf-8");
      let sseLineBuf = "";

      const recordInStreamError = (sseErr: { status: number; message: string }): void => {
        if (sawStreamError) return;
        sawStreamError = true;
        const msg = sseErr.message || `Stream SSE error HTTP ${sseErr.status}`;
        const isDegraded = isDegradedFunctionHttp400(sseErr.status, msg);
        const isRateLimit =
          sseErr.status === 429 || /temporarily rate-limited|rate limit/i.test(msg);
        const isSafetyOrUnavailable =
          /content safety|safety screening|temporarily unavailable/i.test(msg);
        recordModelFailure(candidate.provider, candidate.upstreamModel, {
          status: sseErr.status,
          message: msg,
        });
        const isNotFoundForAccount = /function .* not found for account/i.test(msg);
        if (isNotFoundForAccount || isModelLevelFatalError(sseErr.status, msg)) {
          markModelQuarantined(candidate.provider, candidate.upstreamModel, msg);
          markEndpointCooldown(candidate.coolId);
          if (candidate.provider === "openrouter") {
            invalidateOpenRouterModelsCache();
          } else if (candidate.provider === "nvidia") {
            invalidateNvidiaModelsCache();
          }
        } else if (isDegraded) {
          markModelTemporaryCooldown(candidate.provider, candidate.upstreamModel, 15 * 60_000);
          markEndpointCooldown(candidate.coolId);
        } else if (isRateLimit) {
          markModelTemporaryCooldown(candidate.provider, candidate.upstreamModel, 45_000);
          markEndpointCooldown(candidate.coolId, 45_000);
        } else if (isSafetyOrUnavailable) {
          markModelTemporaryCooldown(candidate.provider, candidate.upstreamModel, 90_000);
          markEndpointCooldown(candidate.coolId, 90_000);
        } else {
          markEndpointCooldown(candidate.coolId);
        }
        if (sessionKey) {
          const existing = BRIDGE_SESSION_STATE.get(sessionKey);
          if (existing) {
            existing.lastError = msg;
            existing.updatedAt = Date.now();
          }
        }
        if (process.env.NODE_ENV !== "test") {
          console.warn(
            `[opencode-bridge] Erro mid-stream SSE em ${candidate.modelRef} (HTTP ${sseErr.status}): ${msg.slice(0, 160)}`,
          );
        }
      };

      const chunkHasSubstantiveSsePayload = (chunk: Uint8Array): boolean => {
        const text = sseLineBuf + decoder.decode(chunk, { stream: true });
        const lines = text.split("\n");
        const tail = lines.pop() ?? "";
        sseLineBuf = tail.length > 2048 ? tail.slice(0, 2048) : tail;

        let hasContentLine = false;
        for (const rawLine of lines) {
          const trimmed = rawLine.trim();
          if (!trimmed || trimmed.startsWith(":")) continue;
          const sseErr = parseSseDataLineError(trimmed);
          if (sseErr) {
            recordInStreamError(sseErr);
            continue;
          }
          hasContentLine = true;
        }
        const trimmedTail = sseLineBuf.trim();
        if (trimmedTail.length > 0 && !trimmedTail.startsWith(":")) {
          const tailErr = parseSseDataLineError(trimmedTail);
          if (tailErr) {
            recordInStreamError(tailErr);
          } else {
            hasContentLine = true;
          }
        }
        return hasContentLine;
      };

      let lastChunkActivityReportAt = 0;
      let streamBytes = 0;

      const pump = (): void => {
        if (closed) return;
        reader
          .read()
          .then(({ done, value }) => {
            if (closed) return;
            if (done) {
              clearIdleTimer();
              closed = true;
              cleanupAll();
              if (sawSubstantiveChunk && !sawStreamError) {
                clearEndpointCooldown(candidate.endpointId);
                clearEndpointCooldown(candidate.coolId);
                recordModelSuccess(
                  candidate.provider,
                  candidate.upstreamModel,
                  Date.now() - startedAt,
                );
                const kbDone = Math.max(1, Math.round(streamBytes / 1024));
                recordBridgeActivity(sessionKey, {
                  lastEventLabel: `stream concluído (${candidate.modelRef}, ${kbDone} KB)`,
                  activeModelRef: candidate.modelRef,
                });
              }
              controller.close();
              return;
            }
            if (value) {
              streamBytes += value.byteLength;
              if (chunkHasSubstantiveSsePayload(value) && !sawStreamError) {
                sawSubstantiveChunk = true;
                armIdleTimer();
                const nowMs = Date.now();
                if (nowMs - lastChunkActivityReportAt >= 5_000) {
                  lastChunkActivityReportAt = nowMs;
                  const kbNow = Math.max(1, Math.round(streamBytes / 1024));
                  recordBridgeActivity(sessionKey, {
                    lastEventLabel: `streaming SSE ativo (${candidate.modelRef}, ${kbNow} KB)`,
                    activeModelRef: candidate.modelRef,
                  });
                }
              }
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

      armIdleTimer();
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
  reasoningEffort?: "low" | "medium" | "high",
  isExplicitPrimaryLabel = true,
): Promise<CandidateAttemptOutcome | CandidateAttemptFailure> {
  const isStream = reqBody.stream === true;
  const startedAt = Date.now();
  const { payload, hasAutoStreamOptions } = buildUpstreamChatPayload(
    reqBody,
    candidate.upstreamModel,
    true,
    sanitizeCrossModel,
    stripImages,
    reasoningEffort,
    candidate.provider,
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

    if (!res.ok && res.status === 400 && (hasAutoStreamOptions || payload.stream_options !== undefined || payload.reasoning !== undefined)) {
      const firstErrText = await res.text().catch(() => "");
      const shouldStripStreamOptions =
        (hasAutoStreamOptions || payload.stream_options !== undefined) && /stream_options/i.test(firstErrText);
      const shouldStripReasoning =
        payload.reasoning !== undefined && isReasoningUnsupportedHttp400(res.status, firstErrText);
      if (shouldStripStreamOptions || shouldStripReasoning) {
        const retryPayload = { ...payload };
        if (shouldStripStreamOptions) delete retryPayload.stream_options;
        if (shouldStripReasoning) delete retryPayload.reasoning;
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
    const isImageUnsupported = isImageUnsupportedHttp400(res.status, msg);
    const isSafetyInputRejected =
      /input rejected by content safety|content safety screening/i.test(msg) &&
      !/temporarily unavailable/i.test(msg);
    if (isImageUnsupported) {
      RUNTIME_TEXT_ONLY_MODELS.add(`${candidate.provider}::${candidate.upstreamModel.trim().toLowerCase()}`);
    }
    if (
      allowTextOnlyRetry &&
      !stripImages &&
      (isImageUnsupported || isSafetyInputRejected) &&
      requestRequiresVision(reqBody)
    ) {
      if (process.env.NODE_ENV !== "test") {
        console.info(
          isImageUnsupported
            ? `[opencode-bridge] ${isExplicitPrimaryLabel ? "Modelo explícito" : "Modelo fallback"} ${candidate.modelRef} é somente texto — reenviando sem anexos de imagem.`
            : `[opencode-bridge] Filtro de segurança rejeitou payload com imagem em ${candidate.modelRef} — tentando 1x sem anexos de imagem.`,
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
        reasoningEffort,
        isExplicitPrimaryLabel,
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

    const idleMs = getOpenCodeBridgeStreamIdleMs();
    const peeked = await peekInitialSseStream(res.body, idleMs, signal);
    if (!peeked.ok) {
      return handleHttpFailure(candidate, peeked.status, peeked.message);
    }

    const sseHeaders: Record<string, string> = {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Painel-Provider": candidate.providerLabel,
      "X-Painel-Model": candidate.modelRef,
    };
    const watchedBody = wrapStreamWithIdleTimeout(
      peeked.stream,
      idleMs,
      candidate,
      startedAt,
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
  const contextExceeded = isContextLengthHttp400(status, message);
  const degradedFunction = isDegradedFunctionHttp400(status, message);
  const providerRejected = isProviderErrorOrSafetyFilterHttp400(status, message) || degradedFunction;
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
  } else if (degradedFunction) {
    recordModelFailure(candidate.provider, candidate.upstreamModel, { status, message });
    markModelTemporaryCooldown(candidate.provider, candidate.upstreamModel, 15 * 60_000);
    markEndpointCooldown(candidate.coolId);
    if (process.env.NODE_ENV !== "test") {
      console.warn(
        `[opencode-bridge] DEGRADED cooldown (15m) em ${candidate.modelRef}: ${message.slice(0, 160)}`,
      );
    }
  } else if (
    !contextExceeded &&
    (status === 402 ||
      status === 408 ||
      status === 429 ||
      status === 451 ||
      status >= 500 ||
      providerRejected ||
      isFailoverableStatus(status, message))
  ) {
    recordModelFailure(candidate.provider, candidate.upstreamModel, { status, message });
    const isRateLimit =
      status === 429 || /temporarily rate-limited|rate limit/i.test(message);
    const isSafetyInputRejected =
      /input rejected by content safety|content safety screening/i.test(message) &&
      !/temporarily unavailable/i.test(message);
    const isSafetyOrUnavailable =
      /content safety|safety screening|temporarily unavailable/i.test(message);
    if (isRateLimit) {
      markModelTemporaryCooldown(candidate.provider, candidate.upstreamModel, 45_000);
      markEndpointCooldown(candidate.coolId, 45_000);
    } else if (isSafetyInputRejected) {
      markModelTemporaryCooldown(candidate.provider, candidate.upstreamModel, 5 * 60_000);
      markEndpointCooldown(candidate.coolId, 5 * 60_000);
    } else if (isSafetyOrUnavailable) {
      markModelTemporaryCooldown(candidate.provider, candidate.upstreamModel, 90_000);
      markEndpointCooldown(candidate.coolId, 90_000);
    } else {
      markEndpointCooldown(candidate.coolId);
    }
  }

  return {
    ok: false,
    error: new ProviderHttpError(status, message, candidate.endpointId),
    failoverable: isBridgeFailoverableStatus(status, message),
    modelFatal,
    ...(contextExceeded ? { contextExceeded: true } : {}),
    ...(providerRejected ? { providerRejected: true } : {}),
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
  const strictRequireVision = opts.requireVision === true;
  const hasImages = requestRequiresVision(reqBody);
  const requireVision = strictRequireVision || hasImages;
  const expandedSteps = await expandResolvedModelSteps(
    opts.resolvedModelRef,
    keys,
    requireTools,
    requireVision,
    opts.taskProfile,
    Boolean(opts.allowFreeEmergencyFallback),
    strictRequireVision,
  );

  const excludedSet = new Set(
    (opts.excludeModelRefs ?? [])
      .map((r) => (typeof r === "string" ? r.trim().toLowerCase() : ""))
      .filter(Boolean),
  );

  // Sticky session: se esta execução já migrou para outro modelo saudável, começa direto por ele,
  // mas NUNCA reutiliza um stickyRef text-only em turno multimodal (ex.: .impeccable/review/*.png)
  // ou quando `requireVision === true`, nem stickyRef excluído por rotação.
  const steps = [...expandedSteps];
  if (excludedSet.size > 0) {
    const remainingAfterExclude = steps.filter((s) => !excludedSet.has(s.toLowerCase()));
    if (remainingAfterExclude.length > 0) {
      steps.splice(0, steps.length, ...remainingAfterExclude);
    }
  }

  if (existingSession?.activeModelRef) {
    const stickyRef = existingSession.activeModelRef.trim();
    const stickyParsed = parseModelRef(stickyRef);
    const stickyVisionOk = !requireVision || modelRefSupportsVision(stickyRef);
    const stickyExcluded = excludedSet.has(stickyRef.toLowerCase());
    const stickyAllowed =
      stickyRef &&
      !stickyExcluded &&
      !isStepIncompatible(stickyRef) &&
      !isModelUnavailable(stickyParsed.provider, stickyParsed.model) &&
      stickyVisionOk;
    if (stickyAllowed) {
      const idx = steps.findIndex((s) => s.toLowerCase() === stickyRef.toLowerCase());
      if (idx > 0) {
        steps.splice(idx, 1);
        steps.unshift(stickyRef);
      } else if (idx === -1) {
        steps.unshift(stickyRef);
      }
    } else if (requireVision && stickyRef && !stickyVisionOk) {
      // Se o stickyRef text-only já estiver na lista e houver candidato com visão,
      // remove o text-only para o turno multimodal ir direto ao modelo com visão.
      const idx = steps.findIndex((s) => s.toLowerCase() === stickyRef.toLowerCase());
      if (idx !== -1 && steps.some((s, i) => i !== idx && modelRefSupportsVision(s))) {
        steps.splice(idx, 1);
      }
    }
  }

  if (steps.length === 0) {
    const errMsg = strictRequireVision
      ? `Nenhum modelo com suporte a visão (requireVision=true) disponível para "${opts.resolvedModelRef}".`
      : `Nenhum modelo compatível encontrado para "${opts.resolvedModelRef}".`;
    return {
      ok: false,
      stream: false,
      status: isComboAutoFreeRef(opts.resolvedModelRef) ? 503 : 400,
      providerLabel: formatAutonomousProviderLabel(opts.resolvedModelRef),
      modelUsed: opts.resolvedModelRef,
      error: errMsg,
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
    recordBridgeActivity(sessionKey, {
      lastEventLabel: `conectado (${chosenRef})`,
      activeModelRef: chosenRef,
      failoverCount: current.failoverCount,
    });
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
    recordBridgeActivity(sessionKey, {
      lastEventLabel: "falha no bridge",
      activeModelRef: current.activeModelRef,
      failoverCount: current.failoverCount,
      lastError: errMsg,
    });
  };

  recordBridgeActivity(sessionKey, {
    lastEventLabel: `iniciando requisição (${steps[0]})`,
    activeModelRef: existingSession?.activeModelRef ?? steps[0],
    failoverCount: existingSession?.failoverCount ?? 0,
  });

  let lastError: Error | null = null;
  let firstFailReason: string | null = null;
  let lastFailProvider: string = formatAutonomousProviderLabel(opts.resolvedModelRef);
  let lastFailModel: string = opts.resolvedModelRef;
  let anyCandidateBuilt = false;
  const probeFallbacks: BridgeUpstreamCandidate[] = [];
  const transientRetryEntries: Array<{ candidate: BridgeUpstreamCandidate; timedOut: boolean }> = [];
  const retrySeenRefs = new Set<string>();
  const bridgeRequestStartedAt = Date.now();
  const isFreeRequest = isFreeModelRef(opts.resolvedModelRef, keys.aiCombos);
  const MAX_SINGLE_REQUEST_CONNECT_BUDGET_MS = isFreeRequest ? 150_000 : 240_000;
  let postBudgetQuickProbes = 0;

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

    // Em modelos gratuitos / fallback SSE, limita a espera apenas dos HEADERS HTTP
    // (a geração streaming em si segue livre enquanto o SSE entregar chunks dentro de idleMs).
    let connectTimeoutMs: number | undefined;
    if (reqBody.stream === true) {
      const isFreeStep = isFreeRequest || isFreeModelRef(stepRef, keys.aiCombos);
      if (opts.taskProfile === "fast" && isFreeStep) {
        connectTimeoutMs = Math.min(getOpenCodeBridgeTimeoutMs(), FAST_PROFILE_STREAM_CONNECT_TIMEOUT_MS);
      } else if (modelCooledDown) {
        connectTimeoutMs = Math.min(getOpenCodeBridgeTimeoutMs(), isFreeStep ? 20_000 : 25_000);
      } else if (stepIdx === 0 && isFreeStep) {
        connectTimeoutMs = Math.min(getOpenCodeBridgeTimeoutMs(), FREE_PRIMARY_STREAM_CONNECT_TIMEOUT_MS);
      } else if (stepIdx > 0) {
        const baseFallbackMs = Math.min(
          getOpenCodeBridgeTimeoutMs(),
          isFreeStep ? FREE_FALLBACK_STREAM_CONNECT_TIMEOUT_MS : FALLBACK_STREAM_CONNECT_TIMEOUT_MS,
        );
        const elapsedMs = Date.now() - bridgeRequestStartedAt;
        const remainingBudgetMs = MAX_SINGLE_REQUEST_CONNECT_BUDGET_MS - elapsedMs;
        if (remainingBudgetMs <= 0) {
          if (postBudgetQuickProbes >= 2) break;
          postBudgetQuickProbes += 1;
          connectTimeoutMs = Math.min(baseFallbackMs, 15_000);
        } else {
          connectTimeoutMs = Math.min(baseFallbackMs, Math.max(15_000, remainingBudgetMs));
        }
      }
    }

    // Quando a chamada NÃO exige visão estrita (`strictRequireVision !== true`), permite operar em modo texto:
    // - no titular explícito text-only (ex.: openrouter:z-ai/glm-5.3:free); ou
    // - nos degraus finais text-only do failover de emergência quando não resta nenhum degrau com visão adiante.
    // Quando há um modelo com visão mais adiante no combo/auto:free, preserva as imagens e faz failover para ele.
    const isExplicitPrimaryStep =
      stepIdx === 0 &&
      !isComboAutoFreeRef(opts.resolvedModelRef) &&
      stepRef.toLowerCase() === opts.resolvedModelRef.trim().toLowerCase();
    const hasLaterVisionStep = steps.slice(stepIdx + 1).some((s) => modelRefSupportsVision(s));
    const allowTextOnlyStrip =
      !strictRequireVision &&
      hasImages &&
      (isExplicitPrimaryStep || (!hasLaterVisionStep && Boolean(opts.allowFreeEmergencyFallback)));

    for (const candidate of activeCandidates) {
      recordBridgeActivity(sessionKey, {
        lastEventLabel: `tentando ${candidate.modelRef}`,
        activeModelRef: candidate.modelRef,
      });
      const stripImagesUpfront =
        allowTextOnlyStrip && isKnownTextOnlyCatalogCandidate(candidate);
      const outcome = await tryCandidate(
        candidate,
        reqBody,
        opts.signal,
        sanitizeCrossModel,
        sessionKey,
        connectTimeoutMs,
        stripImagesUpfront,
        allowTextOnlyStrip,
        opts.reasoningEffort,
        isExplicitPrimaryStep,
      );
      if (outcome.ok) {
        recordSessionSuccess(candidate.modelRef, firstFailReason ?? lastError?.message);
        return outcome.result;
      }
      if (!firstFailReason) {
        firstFailReason = outcome.error.message;
      }
      lastError = outcome.error;
      lastFailProvider = candidate.providerLabel;
      lastFailModel = candidate.modelRef;
      recordBridgeActivity(sessionKey, {
        lastEventLabel: `falha em ${candidate.modelRef}`,
        activeModelRef: candidate.modelRef,
        lastError: outcome.error.message,
      });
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
      if (outcome.modelFatal || outcome.timedOut || outcome.contextExceeded || outcome.providerRejected) {
        const errMsgLower = outcome.error.message.toLowerCase();
        const isRetryableTransient =
          !outcome.modelFatal &&
          !outcome.contextExceeded &&
          !/degraded function|function cannot be invoked|input rejected by content safety/i.test(errMsgLower) &&
          (outcome.timedOut ||
            /429|rate[- ]?limit|temporarily unavailable|content safety|safety screening|overloaded/i.test(
              errMsgLower,
            ));
        if (isRetryableTransient && !retrySeenRefs.has(candidate.modelRef.toLowerCase())) {
          retrySeenRefs.add(candidate.modelRef.toLowerCase());
          transientRetryEntries.push({ candidate, timedOut: Boolean(outcome.timedOut) });
        }
        break;
      }
      const errStatus = outcome.error instanceof ProviderHttpError ? outcome.error.status : 0;
      if (
        (errStatus === 429 || errStatus === 502 || errStatus === 503 || errStatus === 504) &&
        !retrySeenRefs.has(candidate.modelRef.toLowerCase())
      ) {
        retrySeenRefs.add(candidate.modelRef.toLowerCase());
        transientRetryEntries.push({ candidate, timedOut: false });
      }
    }
  }

  if (!lastError && probeFallbacks.length > 0) {
    // Prioriza o modelo ativo da sessão e candidatos com menos falhas seguidas / mais sucessos / cooldown mais curto,
    // evitando queimar 25s por turno em endpoints que já deram múltiplos timeouts seguidos.
    const activeLower = existingSession?.activeModelRef?.trim().toLowerCase() || "";
    probeFallbacks.sort((a, b) => {
      const aActive = activeLower && a.modelRef.toLowerCase() === activeLower ? 1 : 0;
      const bActive = activeLower && b.modelRef.toLowerCase() === activeLower ? 1 : 0;
      if (aActive !== bActive) return bActive - aActive;

      const ah = getModelHealthSnapshot(a.provider, a.upstreamModel);
      const bh = getModelHealthSnapshot(b.provider, b.upstreamModel);
      // Erros rápidos (429/safety) recuperam em segundos; prioriza-os antes de sockets que deram timeout travado.
      if (ah.lastFailureWasTimeout !== bh.lastFailureWasTimeout) {
        return ah.lastFailureWasTimeout ? 1 : -1;
      }
      if (ah.consecutiveFailures !== bh.consecutiveFailures) {
        return ah.consecutiveFailures - bh.consecutiveFailures;
      }
      if (ah.successCount !== bh.successCount) {
        return bh.successCount - ah.successCount;
      }
      if (ah.cooldownUntil !== bh.cooldownUntil) {
        return ah.cooldownUntil - bh.cooldownUntil;
      }
      const aLat = ah.ewmaLatencyMs ?? Number.MAX_SAFE_INTEGER;
      const bLat = bh.ewmaLatencyMs ?? Number.MAX_SAFE_INTEGER;
      return aLat - bLat;
    });
    const maxProbes = reqBody.stream === true && isFreeRequest ? 4 : probeFallbacks.length;
    const limitedProbes = probeFallbacks.slice(0, maxProbes);
    if (process.env.NODE_ENV !== "test") {
      console.info(
        `[opencode-bridge] probeFallbacks=${limitedProbes.map((c) => c.modelRef).join(",")} (total=${probeFallbacks.length}, steps=${steps.length}, session=${sessionKey ?? "none"})`,
      );
    }
    for (let probeIdx = 0; probeIdx < limitedProbes.length; probeIdx++) {
      const candidate = limitedProbes[probeIdx];
      recordBridgeActivity(sessionKey, {
        lastEventLabel: `sondando ${candidate.modelRef}`,
        activeModelRef: candidate.modelRef,
      });
      const sanitizeCrossModel =
        Boolean(existingSession && existingSession.failoverCount > 0) ||
        candidate.modelRef.toLowerCase() !== steps[0].toLowerCase();
      const elapsedMs = Date.now() - bridgeRequestStartedAt;
      const remainingBudgetMs = MAX_SINGLE_REQUEST_CONNECT_BUDGET_MS - elapsedMs;
      const probeCapMs = isFreeRequest ? 20_000 : 25_000;
      const probeConnectTimeoutMs =
        reqBody.stream === true
          ? Math.min(
              getOpenCodeBridgeTimeoutMs(),
              probeCapMs,
              remainingBudgetMs > 0 ? Math.max(15_000, remainingBudgetMs) : 15_000,
            )
          : undefined;
      if (reqBody.stream === true && remainingBudgetMs <= 0 && probeIdx >= 2) break;
      const probeHasLaterVision = limitedProbes
        .slice(probeIdx + 1)
        .some((c) => modelRefSupportsVision(c.modelRef));
      const probeAllowTextOnlyStrip =
        !strictRequireVision &&
        hasImages &&
        (!probeHasLaterVision && Boolean(opts.allowFreeEmergencyFallback));
      const probeStripUpfront =
        probeAllowTextOnlyStrip && isKnownTextOnlyCatalogCandidate(candidate);
      const outcome = await tryCandidate(
        candidate,
        reqBody,
        opts.signal,
        sanitizeCrossModel,
        sessionKey,
        probeConnectTimeoutMs,
        probeStripUpfront,
        probeAllowTextOnlyStrip,
        opts.reasoningEffort,
        false,
      );
      if (outcome.ok) {
        recordSessionSuccess(candidate.modelRef, firstFailReason ?? lastError?.message);
        return outcome.result;
      }
      if (!firstFailReason) {
        firstFailReason = outcome.error.message;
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

  // Última onda rápida de retry (4s backoff) priorizando falhas rápidas (429/safety/5xx);
  // evita queimar outro timeout longo em modelos que já estouraram o relógio nesta requisição.
  const nonTimeoutRetry = transientRetryEntries.filter((e) => !e.timedOut).map((e) => e.candidate);
  const retryCandidatesToRun =
    nonTimeoutRetry.length > 0
      ? nonTimeoutRetry.slice(0, 4)
      : transientRetryEntries.slice(0, 1).map((e) => e.candidate);

  if (
    lastError &&
    process.env.VITEST !== "true" &&
    !opts.signal?.aborted &&
    retryCandidatesToRun.length > 0 &&
    Date.now() - bridgeRequestStartedAt < (isFreeRequest ? 160_000 : 200_000)
  ) {
    const lastMsg = lastError.message || "";
    const lastStatus = lastError instanceof ProviderHttpError ? lastError.status : 502;
    const isTransientWave =
      lastStatus === 429 ||
      lastStatus === 408 ||
      lastStatus === 502 ||
      lastStatus === 503 ||
      lastStatus === 504 ||
      /rate[- ]?limit|temporarily unavailable|content safety|safety screening|upstream timeout|overloaded/i.test(
        lastMsg,
      );
    if (isTransientWave) {
      if (process.env.NODE_ENV !== "test") {
        console.info(
          `[opencode-bridge] Onda de retry rápido (4s backoff) em ${retryCandidatesToRun.length} modelo(s) transitórios...`,
        );
      }
      recordBridgeActivity(sessionKey, {
        lastEventLabel: `retry rápido (${retryCandidatesToRun.length} modelo(s))`,
        activeModelRef: retryCandidatesToRun[0]?.modelRef,
      });
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 4_000);
        timer.unref?.();
        opts.signal?.addEventListener("abort", () => {
          clearTimeout(timer);
          resolve();
        }, { once: true });
      });
      if (!opts.signal?.aborted) {
        for (const candidate of retryCandidatesToRun) {
          if (opts.signal?.aborted) break;
          if (isEndpointDead(candidate.endpointId)) continue;
          const retryOutcome = await tryCandidate(
            candidate,
            reqBody,
            opts.signal,
            true,
            sessionKey,
            isFreeRequest ? 20_000 : 25_000,
            !strictRequireVision && hasImages && isKnownTextOnlyCatalogCandidate(candidate),
            !strictRequireVision && hasImages && Boolean(opts.allowFreeEmergencyFallback),
            opts.reasoningEffort,
            false,
          );
          if (retryOutcome.ok) {
            recordSessionSuccess(candidate.modelRef, firstFailReason ?? lastError?.message);
            return retryOutcome.result;
          }
          lastError = retryOutcome.error;
          lastFailProvider = retryOutcome.error instanceof ProviderHttpError ? candidate.providerLabel : lastFailProvider;
          lastFailModel = candidate.modelRef;
        }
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
