import { EMPTY_KEYS, getAiKeys, type AiKeys } from "@/lib/ai-keys";
import { parseModelRef } from "@/lib/ai-provider";
import { getCachedNvidiaModels } from "@/lib/nvidia-model-discovery";
import { supabaseAdmin } from "@/lib/supabase_admin";

export interface ResolvedAutonomousModels {
  buildModelRef: string;
  repairModelRef: string;
  qaModelRef: string;
  smallModelRef: string;
  providerLabel: string;
  compatible: boolean;
  reason?: string;
}

export interface ResolveAutonomousPreviewModelsOptions {
  clientId?: string;
  agentOptions?: Record<string, unknown> | null;
  websiteSettings?: Record<string, unknown> | null;
  overrideBuildModel?: string;
  overrideRepairModel?: string;
  overrideQaModel?: string;
}

export type AutonomousProviderLabel =
  | "OpenRouter"
  | "Gemini"
  | "NVIDIA"
  | "Gateway"
  | "Combo"
  | "9Router";

function nonEmptyString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

const KNOWN_BROKEN_OR_TEXT_ONLY_PATTERNS = [
  /baidu\/ernie-5\.5-flash-preview/i,
  /\bernie-5\.5-flash-preview\b/i,
  /\b(embed|embedding|rerank|whisper|tts|stt|moderation|guard|shield)\b/i,
] as const;

function isDisallowedGatewayDeepSeek(modelRef: string): boolean {
  const trimmed = modelRef.trim();
  const lower = trimmed.toLowerCase();
  if (!trimmed) return false;
  if (lower.includes("ds_internal")) return true;

  const parsed = parseModelRef(trimmed);
  const parsedModelLower = parsed.model.trim().toLowerCase();

  if (
    parsed.provider === "gateway" &&
    (parsedModelLower === "deepseek-chat" ||
      parsedModelLower === "deepseek-reasoner" ||
      parsedModelLower === "ds_internal")
  ) {
    return true;
  }

  // Sem prefixo (bare) "deepseek-chat" ou "deepseek-reasoner" cai no alias legado Gemini e também não é válido.
  if (parsedModelLower === "deepseek-chat" || parsedModelLower === "deepseek-reasoner") {
    return true;
  }

  return false;
}

/**
 * Sinaliza modelos sabidamente quebrados ou text-only incompatíveis com o fluxo
 * autônomo do OpenCode (visão + tool calling), incluindo `baidu/ernie-5.5-flash-preview`
 * e endpoints DeepSeek internos/gateway.
 */
export function isKnownBrokenOrTextOnlyAutonomousModel(modelRef: string): boolean {
  const trimmed = (modelRef || "").trim();
  if (!trimmed) return false;
  if (isDisallowedGatewayDeepSeek(trimmed)) return true;

  const parsed = parseModelRef(trimmed);
  const modelPart = parsed.model.trim();
  return KNOWN_BROKEN_OR_TEXT_ONLY_PATTERNS.some(
    (re) => re.test(trimmed) || (modelPart.length > 0 && re.test(modelPart)),
  );
}

/**
 * Verifica se um `modelRef` é compatível com o fluxo OpenCode (tool calling + multimodalidade).
 * Bloqueia explicitamente `gateway:deepseek-chat`, `gateway:deepseek-reasoner`, `ds_internal`
 * e modelos sabidamente quebrados/text-only como `baidu/ernie-5.5-flash-preview`.
 */
export function isModelCompatibleWithOpenCode(modelRef: string): { ok: boolean; reason?: string } {
  const trimmed = (modelRef || "").trim();
  if (!trimmed) {
    return { ok: false, reason: "Nenhum modelo de IA configurado para o OpenCode." };
  }

  if (isKnownBrokenOrTextOnlyAutonomousModel(trimmed)) {
    return {
      ok: false,
      reason: `Modelo "${trimmed}" não é compatível com o OpenCode (sem suporte confiável a tool calling/visão).`,
    };
  }

  const parsed = parseModelRef(trimmed);
  if (!parsed.model.trim()) {
    return { ok: false, reason: `Referência de modelo inválida: "${trimmed}".` };
  }

  return { ok: true };
}

/**
 * Retorna o rótulo amigável do provedor correspondente ao `modelRef` para telemetria e logs.
 */
export function formatAutonomousProviderLabel(modelRef: string): AutonomousProviderLabel {
  const trimmed = (modelRef || "").trim();
  if (trimmed.toLowerCase().startsWith("9router/")) return "9Router";
  const { provider } = parseModelRef(trimmed);
  if (provider === "openrouter") return "OpenRouter";
  if (provider === "nvidia") return "NVIDIA";
  if (provider === "gateway") return "Gateway";
  if (provider === "combo") return "Combo";
  return "Gemini";
}

/**
 * Resolve a baseURL interna do Next.js para o OpenCode CLI apontar para o bridge OpenAI-compatible.
 */
export function resolveInternalBridgeBaseUrl(): string {
  const appUrl = process.env.INTERNAL_APP_URL?.trim();
  const port = process.env.PORT?.trim() || "3000";
  const rawOrigin = (appUrl || `http://127.0.0.1:${port}`).replace(/\/+$/, "");
  const normalizedOrigin = rawOrigin.replace(
    /^http:\/\/(?:localhost|\[::1\])(?::(\d+))?$/i,
    (_m, explicitPort?: string) => `http://127.0.0.1${explicitPort ? `:${explicitPort}` : ""}`,
  );
  return `${normalizedOrigin}/api/internal/opencode-ai/v1`;
}

async function readWebsiteSettingsFailSoft(): Promise<Record<string, unknown> | null> {
  if (!supabaseAdmin) return null;
  try {
    const { data, error } = await supabaseAdmin
      .from("website_settings")
      .select("value")
      .eq("id", 1)
      .maybeSingle();
    if (error || !data) return null;
    const rawValue = (data as { value?: unknown }).value;
    if (rawValue && typeof rawValue === "object" && !Array.isArray(rawValue)) {
      return rawValue as Record<string, unknown>;
    }
    return null;
  } catch {
    return null;
  }
}

function pickFirstConfiguredProviderModel(keys: AiKeys): string {
  const hasOpenRouter = keys.openrouterKeys.length > 0 || Boolean(keys.openrouter?.trim());
  if (hasOpenRouter) {
    return "openrouter:anthropic/claude-sonnet-4";
  }
  if (keys.gemini?.trim()) {
    return "gemini-2.5-pro";
  }
  const hasNvidia = keys.nvidiaAccounts.length > 0 || Boolean(keys.nvidia?.trim());
  if (hasNvidia) {
    const cachedLive = getCachedNvidiaModels().find(
      (m) => m.available !== false && m.supportsVision && m.isFreeEndpoint,
    ) ?? getCachedNvidiaModels().find((m) => m.available !== false && m.supportsVision);
    return cachedLive ? `nvidia:${cachedLive.id}` : "nvidia:nvidia/nemotron-3.5-super-vl-120b-a12b";
  }
  const hasCompatibleGateway = keys.gatewayEndpoints.some(
    (ep) =>
      ep.id !== "ds_internal" &&
      !ep.baseUrl.toLowerCase().includes("deepseek-chat"),
  );
  if (hasCompatibleGateway) {
    return "gateway:claude-sonnet-4";
  }
  return "";
}

/**
 * Resolve os modelos autônomos (`build`, `repair`, `qa`, `small`) seguindo a prioridade do painel e overrides.
 */
export async function resolveAutonomousPreviewModels(
  opts?: ResolveAutonomousPreviewModelsOptions,
): Promise<ResolvedAutonomousModels> {
  const websiteSettings =
    opts?.websiteSettings !== undefined && opts.websiteSettings !== null
      ? opts.websiteSettings
      : await readWebsiteSettingsFailSoft();

  const keys = await getAiKeys().catch(() => ({ ...EMPTY_KEYS }));
  const agentOptions = opts?.agentOptions ?? null;

  const envOpenCodeModel = nonEmptyString(process.env.OPENCODE_MODEL);
  const usableEnvModel =
    envOpenCodeModel && !envOpenCodeModel.toLowerCase().startsWith("9router/")
      ? envOpenCodeModel
      : "";

  const explicitOverrideBuild = nonEmptyString(opts?.overrideBuildModel);
  const agentBuild = nonEmptyString(agentOptions?.site_preview_build_model);
  const settingsBuild = nonEmptyString(websiteSettings?.autonomous_build_model);

  const rawDefaultModel =
    nonEmptyString(keys.defaultAiModel) ||
    nonEmptyString((keys as AiKeys & { defaultModel?: string | null }).defaultModel);
  const isDefaultBrokenOrIncompatible = Boolean(
    rawDefaultModel &&
      (isKnownBrokenOrTextOnlyAutonomousModel(rawDefaultModel) ||
        !isModelCompatibleWithOpenCode(rawDefaultModel).ok),
  );
  const compatibleDefaultModel =
    rawDefaultModel && !isDefaultBrokenOrIncompatible ? rawDefaultModel : "";

  const providerFallback = pickFirstConfiguredProviderModel(keys);
  const hasExplicitBuild = Boolean(
    explicitOverrideBuild || agentBuild || settingsBuild || usableEnvModel,
  );
  const adjustmentReasons: string[] = [];

  const buildModelRef =
    explicitOverrideBuild ||
    agentBuild ||
    settingsBuild ||
    usableEnvModel ||
    compatibleDefaultModel ||
    providerFallback;

  if (!hasExplicitBuild && isDefaultBrokenOrIncompatible && providerFallback) {
    adjustmentReasons.push(
      `Modelo padrão "${rawDefaultModel}" ignorado por ser incompatível com visão/tool calling no OpenCode; ajustado automaticamente para "${providerFallback}".`,
    );
  }

  const buildCompat = isModelCompatibleWithOpenCode(buildModelRef);

  const explicitOverrideRepair = nonEmptyString(opts?.overrideRepairModel);
  const agentRepair = nonEmptyString(agentOptions?.site_preview_repair_model);
  const settingsRepair = nonEmptyString(websiteSettings?.autonomous_repair_model);

  let repairModelRef: string;
  if (explicitOverrideRepair) {
    repairModelRef = explicitOverrideRepair;
  } else if (explicitOverrideBuild) {
    // Quando o operador trocou o modelo manualmente na tentativa, o reparo acompanha o override escolhido.
    repairModelRef = buildModelRef;
  } else if (agentRepair) {
    if (isModelCompatibleWithOpenCode(agentRepair).ok || !buildCompat.ok) {
      repairModelRef = agentRepair;
    } else {
      repairModelRef = buildModelRef;
      adjustmentReasons.push(
        `Modelo de reparo do agente "${agentRepair}" incompatível; usando "${buildModelRef}".`,
      );
    }
  } else if (settingsRepair) {
    if (isModelCompatibleWithOpenCode(settingsRepair).ok || !buildCompat.ok) {
      repairModelRef = settingsRepair;
    } else {
      repairModelRef = buildModelRef;
      adjustmentReasons.push(
        `Modelo de reparo configurado "${settingsRepair}" incompatível; usando "${buildModelRef}".`,
      );
    }
  } else {
    repairModelRef = buildModelRef;
  }

  const explicitOverrideQa = nonEmptyString(opts?.overrideQaModel);
  const agentQa = nonEmptyString(agentOptions?.site_preview_qa_model);
  const settingsQa = nonEmptyString(websiteSettings?.autonomous_qa_model);

  let qaModelRef: string;
  if (explicitOverrideQa) {
    qaModelRef = explicitOverrideQa;
  } else if (agentQa) {
    if (isModelCompatibleWithOpenCode(agentQa).ok || !buildCompat.ok) {
      qaModelRef = agentQa;
    } else {
      qaModelRef = buildModelRef;
      adjustmentReasons.push(
        `Modelo de QA do agente "${agentQa}" incompatível; usando "${buildModelRef}".`,
      );
    }
  } else if (settingsQa) {
    if (isModelCompatibleWithOpenCode(settingsQa).ok || !buildCompat.ok) {
      qaModelRef = settingsQa;
    } else {
      qaModelRef = buildModelRef;
      adjustmentReasons.push(
        `Modelo de QA configurado "${settingsQa}" incompatível; usando "${buildModelRef}".`,
      );
    }
  } else {
    qaModelRef = buildModelRef;
  }

  let smallModelRef = buildModelRef;
  if (
    buildModelRef &&
    keys.gemini?.trim() &&
    parseModelRef(buildModelRef).provider === "gemini"
  ) {
    smallModelRef = "gemini-2.5-flash";
  }

  const repairCompat = isModelCompatibleWithOpenCode(repairModelRef);
  const qaCompat = isModelCompatibleWithOpenCode(qaModelRef);

  const firstFailure = !buildCompat.ok
    ? buildCompat
    : !repairCompat.ok
      ? repairCompat
      : !qaCompat.ok
        ? qaCompat
        : null;

  const resolvedReason =
    firstFailure?.reason || (adjustmentReasons.length > 0 ? adjustmentReasons.join(" ") : undefined);

  return {
    buildModelRef,
    repairModelRef,
    qaModelRef,
    smallModelRef,
    providerLabel: formatAutonomousProviderLabel(buildModelRef),
    compatible: firstFailure === null,
    ...(resolvedReason ? { reason: resolvedReason } : {}),
  };
}
