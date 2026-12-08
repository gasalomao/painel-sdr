import { EMPTY_KEYS, getAiKeys, type AiKeys } from "@/lib/ai-keys";
import { parseModelRef } from "@/lib/ai-provider";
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
 * Verifica se um `modelRef` é compatível com o fluxo OpenCode (tool calling + multimodalidade).
 * Bloqueia explicitamente `gateway:deepseek-chat`, `gateway:deepseek-reasoner` e `ds_internal`.
 */
export function isModelCompatibleWithOpenCode(modelRef: string): { ok: boolean; reason?: string } {
  const trimmed = (modelRef || "").trim();
  if (!trimmed) {
    return { ok: false, reason: "Nenhum modelo de IA configurado para o OpenCode." };
  }

  if (isDisallowedGatewayDeepSeek(trimmed)) {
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
    return "nvidia:meta/llama-3.3-70b-instruct";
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

  const rawDefaultModel =
    nonEmptyString(keys.defaultAiModel) ||
    nonEmptyString((keys as AiKeys & { defaultModel?: string | null }).defaultModel);
  const compatibleDefaultModel =
    rawDefaultModel && isModelCompatibleWithOpenCode(rawDefaultModel).ok
      ? rawDefaultModel
      : "";

  const buildModelRef =
    nonEmptyString(opts?.overrideBuildModel) ||
    nonEmptyString(agentOptions?.site_preview_build_model) ||
    nonEmptyString(websiteSettings?.autonomous_build_model) ||
    usableEnvModel ||
    compatibleDefaultModel ||
    pickFirstConfiguredProviderModel(keys);

  const repairModelRef =
    nonEmptyString(opts?.overrideRepairModel) ||
    nonEmptyString(agentOptions?.site_preview_repair_model) ||
    nonEmptyString(websiteSettings?.autonomous_repair_model) ||
    buildModelRef;

  const qaModelRef =
    nonEmptyString(opts?.overrideQaModel) ||
    nonEmptyString(agentOptions?.site_preview_qa_model) ||
    nonEmptyString(websiteSettings?.autonomous_qa_model) ||
    buildModelRef;

  let smallModelRef = buildModelRef;
  if (
    buildModelRef &&
    keys.gemini?.trim() &&
    parseModelRef(buildModelRef).provider === "gemini"
  ) {
    smallModelRef = "gemini-2.5-flash";
  }

  const buildCompat = isModelCompatibleWithOpenCode(buildModelRef);
  const repairCompat = isModelCompatibleWithOpenCode(repairModelRef);
  const qaCompat = isModelCompatibleWithOpenCode(qaModelRef);

  const firstFailure = !buildCompat.ok
    ? buildCompat
    : !repairCompat.ok
      ? repairCompat
      : !qaCompat.ok
        ? qaCompat
        : null;

  return {
    buildModelRef,
    repairModelRef,
    qaModelRef,
    smallModelRef,
    providerLabel: formatAutonomousProviderLabel(buildModelRef),
    compatible: firstFailure === null,
    ...(firstFailure?.reason ? { reason: firstFailure.reason } : {}),
  };
}
