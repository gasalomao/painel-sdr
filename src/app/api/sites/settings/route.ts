import { NextRequest, NextResponse } from "next/server";
import { supabaseAdmin } from "@/lib/supabase_admin";
import { EMPTY_KEYS, getAiKeys, type AiKeys } from "@/lib/ai-keys";
import { invalidateAgentConfigCache } from "@/lib/agent-config-cache";
import {
  DEFAULT_PREVIEW_KIT_CONFIG,
  PREVIEW_KIT_CONFIG_PREFIX,
} from "@/lib/preview-tracking";
import {
  getSiteBuilderLiveHealthSnapshot,
  hydrateSiteBuilderHealthFromDb,
} from "@/lib/ai-smart-free-router";
import {
  isModelCompatibleWithOpenCode,
  resolveAutonomousPreviewModels,
} from "@/lib/sites/autonomous-models";
import {
  readAutonomousWorkerHealth,
  type WorkerHealthSummary,
} from "@/lib/sites/worker-telemetry";
import {
  asNullableRecord,
  asRecord,
  isValidModelRefSyntax,
  isValidUuid,
  jsonNoStore,
  nonEmptyString,
  parsePositiveLeadId,
  readJsonObject,
  requireSitesAdmin,
  validateCustomBaseUrl,
} from "@/lib/sites/sites-auth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type AllowedTtlHours = 0 | 24 | 72 | 168;

interface AutonomousModelsConfig {
  autonomous_build_model: string;
  autonomous_repair_model: string;
  autonomous_qa_model: string;
}

interface PreviewKitSettingsResponse {
  ttlHours: AllowedTtlHours;
  watermarkEnabled: boolean;
  customBaseUrl: string;
}

interface SitesAgentSummary {
  id: number;
  name: string;
  instanceName: string | null;
  sitePreviewAutoDetect: boolean;
  sitePreviewConfirmBeforeLink: boolean;
  sitePreviewEvalModel: string;
  sitePreviewBuildModel: string;
}

interface SitesAutomationSummary {
  id: string;
  name: string;
  isProspeccaoSites: boolean;
  previewEnabled: boolean;
  status: string;
}

const ALLOWED_TOP_LEVEL_PATCH_KEYS = new Set([
  "models",
  "previewKit",
  "agentToggle",
  "automationToggle",
]);

const ALLOWED_MODEL_KEYS = [
  "autonomous_build_model",
  "autonomous_repair_model",
  "autonomous_qa_model",
] as const;

const ALLOWED_PREVIEW_KIT_KEYS = new Set([
  "ttlHours",
  "watermarkEnabled",
  "customBaseUrl",
]);

const ALLOWED_TTL_VALUES = new Set<number>([0, 24, 72, 168]);

const ALLOWED_AGENT_TOGGLE_KEYS = new Set([
  "agentId",
  "sitePreviewAutoDetect",
  "sitePreviewConfirmBeforeLink",
  "sitePreviewEvalModel",
  "sitePreviewBuildModel",
  "site_preview_auto_detect",
  "site_preview_confirm_before_link",
  "site_preview_eval_model",
  "site_preview_build_model",
]);

const ALLOWED_AUTOMATION_TOGGLE_KEYS = new Set([
  "automationId",
  "previewEnabled",
]);

function normalizeTtlHoursValue(raw: unknown): AllowedTtlHours {
  if (raw === 0 || raw === "0" || raw === null || raw === "null") return 0;
  const num = Number(raw);
  if (num === 24 || num === 72 || num === 168) return num;
  return 72;
}

function extractModelsConfig(rawValue: Record<string, unknown>): AutonomousModelsConfig {
  return {
    autonomous_build_model: nonEmptyString(rawValue.autonomous_build_model),
    autonomous_repair_model: nonEmptyString(rawValue.autonomous_repair_model),
    autonomous_qa_model: nonEmptyString(rawValue.autonomous_qa_model),
  };
}

function summarizeAiProviders(keys: AiKeys): { configured: boolean; labels: string[] } {
  const labels: string[] = [];
  if (keys.openrouterKeys.length > 0 || Boolean(keys.openrouter?.trim())) {
    labels.push("OpenRouter");
  }
  if (Boolean(keys.gemini?.trim() || process.env.GEMINI_API_KEY?.trim())) {
    labels.push("Gemini");
  }
  if (
    keys.nvidiaAccounts.length > 0 ||
    Boolean(keys.nvidia?.trim() || process.env.NVIDIA_API_KEY?.trim())
  ) {
    labels.push("NVIDIA");
  }
  const hasCompatibleGateway =
    keys.gatewayEndpoints.some(
      (ep) =>
        Boolean(ep.baseUrl?.trim()) &&
        ep.id !== "ds_internal" &&
        !ep.baseUrl.toLowerCase().includes("deepseek-chat"),
    ) ||
    Boolean(
      keys.gatewayBaseUrl?.trim() &&
        !keys.gatewayBaseUrl.toLowerCase().includes("deepseek-chat"),
    );
  if (hasCompatibleGateway) {
    labels.push("Gateway");
  }
  return { configured: labels.length > 0, labels };
}

function parseOverrideBool(raw: string | undefined): boolean | undefined {
  if (raw === undefined) return undefined;
  const v = raw.trim().toLowerCase();
  if (v === "true" || v === "1") return true;
  if (v === "false" || v === "0") return false;
  return undefined;
}

function isConnectedStatus(status: unknown): boolean {
  const lower = typeof status === "string" ? status.trim().toLowerCase() : "";
  return lower === "open" || lower === "connected" || lower === "online" || lower === "active";
}

async function readRawWebsiteSettingsValue(): Promise<Record<string, unknown>> {
  try {
    const { data, error } = await supabaseAdmin
      .from("website_settings")
      .select("value")
      .eq("id", 1)
      .maybeSingle();
    if (error || !data) return {};
    return asRecord((data as { value?: unknown }).value);
  } catch {
    return {};
  }
}

async function readPreviewKitStoredRaw(clientId: string): Promise<Record<string, unknown>> {
  try {
    const { data, error } = await supabaseAdmin
      .from("app_settings")
      .select("value")
      .eq("key", `${PREVIEW_KIT_CONFIG_PREFIX}${clientId}`)
      .maybeSingle();
    if (error || !data) return {};
    const raw = (data as { value?: unknown }).value;
    if (typeof raw !== "string" || !raw.trim()) return {};
    const parsed: unknown = JSON.parse(raw);
    return asRecord(parsed);
  } catch {
    return {};
  }
}

function toPreviewKitResponse(raw: Record<string, unknown>): PreviewKitSettingsResponse {
  const ttlSource =
    raw.ttlHours !== undefined
      ? raw.ttlHours
      : raw.defaultTtlHours !== undefined
        ? raw.defaultTtlHours
        : 72;

  return {
    ttlHours: normalizeTtlHoursValue(ttlSource),
    watermarkEnabled:
      typeof raw.watermarkEnabled === "boolean" ? raw.watermarkEnabled : true,
    customBaseUrl: typeof raw.customBaseUrl === "string" ? raw.customBaseUrl.trim() : "",
  };
}

async function readTenantAgents(clientId: string): Promise<SitesAgentSummary[]> {
  try {
    const [agentsRes, connsRes] = await Promise.all([
      supabaseAdmin
        .from("agent_settings")
        .select("id, name, options")
        .eq("client_id", clientId)
        .order("id", { ascending: true }),
      supabaseAdmin
        .from("channel_connections")
        .select("agent_id, instance_name, status")
        .eq("client_id", clientId),
    ]);

    if (agentsRes.error || !Array.isArray(agentsRes.data)) return [];

    const instanceByAgentId = new Map<number, { instanceName: string; connected: boolean }>();
    if (!connsRes.error && Array.isArray(connsRes.data)) {
      for (const row of connsRes.data) {
        const rec = asRecord(row);
        const aid = parsePositiveLeadId(rec.agent_id);
        const inst = nonEmptyString(rec.instance_name);
        if (!aid || !inst) continue;
        const connected = isConnectedStatus(rec.status);
        const existing = instanceByAgentId.get(aid);
        if (!existing || (connected && !existing.connected)) {
          instanceByAgentId.set(aid, { instanceName: inst, connected });
        }
      }
    }

    const out: SitesAgentSummary[] = [];
    for (const row of agentsRes.data) {
      const rec = asRecord(row);
      const id = parsePositiveLeadId(rec.id);
      if (!id) continue;
      const opts = asRecord(rec.options);
      const mappedInstance = instanceByAgentId.get(id)?.instanceName ?? null;
      const fallbackInstance = nonEmptyString(opts.instance_name) || null;
      out.push({
        id,
        name: nonEmptyString(rec.name) || `Agente #${id}`,
        instanceName: mappedInstance || fallbackInstance,
        sitePreviewAutoDetect: Boolean(opts.site_preview_auto_detect ?? false),
        sitePreviewConfirmBeforeLink:
          opts.site_preview_confirm_before_link !== undefined
            ? Boolean(opts.site_preview_confirm_before_link)
            : true,
        sitePreviewEvalModel: nonEmptyString(opts.site_preview_eval_model),
        sitePreviewBuildModel: nonEmptyString(opts.site_preview_build_model),
      });
    }
    return out;
  } catch {
    return [];
  }
}

async function readTenantAutomations(clientId: string): Promise<SitesAutomationSummary[]> {
  try {
    let rows: Record<string, unknown>[] = [];
    const primary = await supabaseAdmin
      .from("automations")
      .select("id, name, status, scrape_filters, site_generation_enabled")
      .eq("client_id", clientId)
      .order("created_at", { ascending: false });

    if (primary.error) {
      const fallback = await supabaseAdmin
        .from("automations")
        .select("id, name, status, scrape_filters")
        .eq("client_id", clientId)
        .order("created_at", { ascending: false });
      if (fallback.error || !Array.isArray(fallback.data)) return [];
      rows = fallback.data.map((r) => asRecord(r));
    } else if (Array.isArray(primary.data)) {
      rows = primary.data.map((r) => asRecord(r));
    }

    const automationIds = rows
      .map((r) => nonEmptyString(r.id))
      .filter((id) => Boolean(id));

    const overrides = new Map<string, string>();
    if (automationIds.length > 0) {
      const keys = automationIds.map((id) => `site_preview_enabled:${id}`);
      const { data: settingRows } = await supabaseAdmin
        .from("app_settings")
        .select("key, value")
        .in("key", keys);

      if (Array.isArray(settingRows)) {
        for (const item of settingRows) {
          const rec = asRecord(item);
          const k = nonEmptyString(rec.key);
          if (k) overrides.set(k, String(rec.value ?? ""));
        }
      }
    }

    return rows
      .map((row): SitesAutomationSummary | null => {
        const id = nonEmptyString(row.id);
        if (!id) return null;
        const filters = asRecord(row.scrape_filters);
        const isProspeccaoSites = filters._source === "prospeccao-sites";
        const explicitOverride = parseOverrideBool(
          overrides.get(`site_preview_enabled:${id}`),
        );
        const previewEnabled =
          explicitOverride !== undefined
            ? explicitOverride
            : isProspeccaoSites
              ? false
              : row.site_generation_enabled !== false;

        return {
          id,
          name: nonEmptyString(row.name) || "Automação sem nome",
          isProspeccaoSites,
          previewEnabled,
          status: nonEmptyString(row.status) || "draft",
        };
      })
      .filter((item): item is SitesAutomationSummary => item !== null);
  } catch {
    return [];
  }
}

async function readWorkerHealthSafe(): Promise<WorkerHealthSummary> {
  try {
    return await readAutonomousWorkerHealth();
  } catch {
    return {
      state: "offline",
      ageSeconds: null,
      hints: ["Não foi possível consultar o status do worker autônomo."],
      heartbeat: null,
    };
  }
}

export async function GET(req: NextRequest): Promise<NextResponse> {
  const auth = await requireSitesAdmin(req, { mutation: false });
  if (!auth.ok) return auth.response;

  const { clientId } = auth.ctx;

  const [rawWebsiteSettings, rawPreviewKit, workerHealth, aiKeys, agents, automations] =
    await Promise.all([
      readRawWebsiteSettingsValue(),
      readPreviewKitStoredRaw(clientId),
      readWorkerHealthSafe(),
      getAiKeys().catch(() => ({ ...EMPTY_KEYS })),
      readTenantAgents(clientId),
      readTenantAutomations(clientId),
      hydrateSiteBuilderHealthFromDb().catch(() => {}),
    ]);
  const modelTelemetry = getSiteBuilderLiveHealthSnapshot();

  const models = extractModelsConfig(rawWebsiteSettings);
  const resolved = await resolveAutonomousPreviewModels({
    clientId,
    websiteSettings: rawWebsiteSettings,
  });

  const previewKit = toPreviewKitResponse(rawPreviewKit);
  const aiProviders = summarizeAiProviders(aiKeys);

  return jsonNoStore({
    ok: true,
    models,
    resolvedModels: {
      build: resolved.buildModelRef,
      repair: resolved.repairModelRef,
      qa: resolved.qaModelRef,
      small: resolved.smallModelRef,
      providerLabel: resolved.providerLabel,
      compatible: resolved.compatible,
      ...(resolved.reason ? { reason: resolved.reason } : {}),
    },
    previewKit,
    workerHealth,
    integrations: {
      aiProviders,
      vercel: { configured: Boolean(process.env.VERCEL_TOKEN?.trim()) },
      opencode: workerHealth.heartbeat?.preflight.opencode ?? { ok: false },
      impeccable: workerHealth.heartbeat?.preflight.impeccable ?? { ok: false },
      chromium: workerHealth.heartbeat?.preflight.chromium ?? { ok: false },
    },
    agents,
    automations,
    modelTelemetry,
  });
}

interface ValidatedModelsPatch {
  autonomous_build_model?: string;
  autonomous_repair_model?: string;
  autonomous_qa_model?: string;
}

interface ValidatedPreviewKitPatch {
  ttlHours?: AllowedTtlHours;
  watermarkEnabled?: boolean;
  customBaseUrl?: string;
}

interface ValidatedAgentTogglePatch {
  agentId: number;
  optionsPatch: Record<string, unknown>;
}

interface ValidatedAutomationTogglePatch {
  automationId: string;
  previewEnabled: boolean;
}

function validateModelsPatch(
  raw: unknown,
): { ok: true; value: ValidatedModelsPatch } | { ok: false; error: string } {
  const obj = asNullableRecord(raw);
  if (!obj) return { ok: false, error: "Campo models deve ser um objeto JSON." };

  const allowedSet = new Set<string>(ALLOWED_MODEL_KEYS);
  for (const key of Object.keys(obj)) {
    if (!allowedSet.has(key)) {
      return { ok: false, error: `Campo não permitido em models: ${key.slice(0, 40)}.` };
    }
  }

  const patch: ValidatedModelsPatch = {};
  for (const key of ALLOWED_MODEL_KEYS) {
    if (!Object.hasOwn(obj, key)) continue;
    const rawVal = obj[key];
    if (typeof rawVal !== "string") {
      return { ok: false, error: `${key} deve ser uma string.` };
    }
    const trimmed = rawVal.trim();
    if (trimmed) {
      if (!isValidModelRefSyntax(trimmed)) {
        return { ok: false, error: `Referência de modelo inválida em ${key}.` };
      }
      const compat = isModelCompatibleWithOpenCode(trimmed);
      if (!compat.ok) {
        return {
          ok: false,
          error: compat.reason || `Modelo "${trimmed}" incompatível com o OpenCode.`,
        };
      }
    }
    patch[key] = trimmed;
  }

  if (Object.keys(patch).length === 0) {
    return { ok: false, error: "Informe ao menos um campo em models." };
  }

  return { ok: true, value: patch };
}

function validatePreviewKitPatch(
  raw: unknown,
): { ok: true; value: ValidatedPreviewKitPatch } | { ok: false; error: string } {
  const obj = asNullableRecord(raw);
  if (!obj) return { ok: false, error: "Campo previewKit deve ser um objeto JSON." };

  for (const key of Object.keys(obj)) {
    if (!ALLOWED_PREVIEW_KIT_KEYS.has(key)) {
      return { ok: false, error: `Campo não permitido em previewKit: ${key.slice(0, 40)}.` };
    }
  }

  const patch: ValidatedPreviewKitPatch = {};

  if (Object.hasOwn(obj, "ttlHours")) {
    const ttl = obj.ttlHours;
    if (typeof ttl !== "number" || !ALLOWED_TTL_VALUES.has(ttl)) {
      return {
        ok: false,
        error: "ttlHours inválido. Use apenas 0, 24, 72 ou 168.",
      };
    }
    patch.ttlHours = ttl as AllowedTtlHours;
  }

  if (Object.hasOwn(obj, "watermarkEnabled")) {
    if (typeof obj.watermarkEnabled !== "boolean") {
      return { ok: false, error: "watermarkEnabled deve ser booleano." };
    }
    patch.watermarkEnabled = obj.watermarkEnabled;
  }

  if (Object.hasOwn(obj, "customBaseUrl")) {
    const validatedUrl = validateCustomBaseUrl(obj.customBaseUrl);
    if (!validatedUrl.ok) return validatedUrl;
    patch.customBaseUrl = validatedUrl.value;
  }

  if (Object.keys(patch).length === 0) {
    return { ok: false, error: "Informe ao menos um campo em previewKit." };
  }

  return { ok: true, value: patch };
}

function validateAgentTogglePatch(
  raw: unknown,
): { ok: true; value: ValidatedAgentTogglePatch } | { ok: false; error: string } {
  const obj = asNullableRecord(raw);
  if (!obj) return { ok: false, error: "Campo agentToggle deve ser um objeto JSON." };

  for (const key of Object.keys(obj)) {
    if (!ALLOWED_AGENT_TOGGLE_KEYS.has(key)) {
      return { ok: false, error: `Campo não permitido em agentToggle: ${key.slice(0, 40)}.` };
    }
  }

  const agentId = parsePositiveLeadId(obj.agentId);
  if (!agentId) {
    return { ok: false, error: "agentId inválido em agentToggle." };
  }

  const optionsPatch: Record<string, unknown> = {};

  const autoDetect = Object.hasOwn(obj, "sitePreviewAutoDetect")
    ? obj.sitePreviewAutoDetect
    : Object.hasOwn(obj, "site_preview_auto_detect")
      ? obj.site_preview_auto_detect
      : undefined;
  if (autoDetect !== undefined) {
    if (typeof autoDetect !== "boolean") {
      return { ok: false, error: "sitePreviewAutoDetect deve ser booleano." };
    }
    optionsPatch.site_preview_auto_detect = autoDetect;
  }

  const confirmBeforeLink = Object.hasOwn(obj, "sitePreviewConfirmBeforeLink")
    ? obj.sitePreviewConfirmBeforeLink
    : Object.hasOwn(obj, "site_preview_confirm_before_link")
      ? obj.site_preview_confirm_before_link
      : undefined;
  if (confirmBeforeLink !== undefined) {
    if (typeof confirmBeforeLink !== "boolean") {
      return { ok: false, error: "sitePreviewConfirmBeforeLink deve ser booleano." };
    }
    optionsPatch.site_preview_confirm_before_link = confirmBeforeLink;
  }

  const evalModel = Object.hasOwn(obj, "sitePreviewEvalModel")
    ? obj.sitePreviewEvalModel
    : Object.hasOwn(obj, "site_preview_eval_model")
      ? obj.site_preview_eval_model
      : undefined;
  if (evalModel !== undefined) {
    if (typeof evalModel !== "string") {
      return { ok: false, error: "sitePreviewEvalModel deve ser uma string." };
    }
    const trimmed = evalModel.trim();
    if (trimmed && !isValidModelRefSyntax(trimmed)) {
      return { ok: false, error: "Modelo avaliador inválido em sitePreviewEvalModel." };
    }
    optionsPatch.site_preview_eval_model = trimmed;
  }

  const buildModel = Object.hasOwn(obj, "sitePreviewBuildModel")
    ? obj.sitePreviewBuildModel
    : Object.hasOwn(obj, "site_preview_build_model")
      ? obj.site_preview_build_model
      : undefined;
  if (buildModel !== undefined) {
    if (typeof buildModel !== "string") {
      return { ok: false, error: "sitePreviewBuildModel deve ser uma string." };
    }
    const trimmed = buildModel.trim();
    if (trimmed) {
      if (!isValidModelRefSyntax(trimmed)) {
        return { ok: false, error: "Modelo de geração inválido em sitePreviewBuildModel." };
      }
      const compat = isModelCompatibleWithOpenCode(trimmed);
      if (!compat.ok) {
        return {
          ok: false,
          error: compat.reason || `Modelo "${trimmed}" incompatível com o OpenCode.`,
        };
      }
    }
    optionsPatch.site_preview_build_model = trimmed;
  }

  if (Object.keys(optionsPatch).length === 0) {
    return { ok: false, error: "Informe ao menos uma opção em agentToggle." };
  }

  return { ok: true, value: { agentId, optionsPatch } };
}

function validateAutomationTogglePatch(
  raw: unknown,
): { ok: true; value: ValidatedAutomationTogglePatch } | { ok: false; error: string } {
  const obj = asNullableRecord(raw);
  if (!obj) return { ok: false, error: "Campo automationToggle deve ser um objeto JSON." };

  for (const key of Object.keys(obj)) {
    if (!ALLOWED_AUTOMATION_TOGGLE_KEYS.has(key)) {
      return {
        ok: false,
        error: `Campo não permitido em automationToggle: ${key.slice(0, 40)}.`,
      };
    }
  }

  if (!isValidUuid(obj.automationId)) {
    return { ok: false, error: "automationId inválido em automationToggle." };
  }
  if (typeof obj.previewEnabled !== "boolean") {
    return { ok: false, error: "previewEnabled deve ser booleano." };
  }

  return {
    ok: true,
    value: {
      automationId: obj.automationId.trim(),
      previewEnabled: obj.previewEnabled,
    },
  };
}

export async function PATCH(req: NextRequest): Promise<NextResponse> {
  const auth = await requireSitesAdmin(req, { mutation: true });
  if (!auth.ok) return auth.response;

  const parsedBody = await readJsonObject(req, 32 * 1024);
  if (!parsedBody.ok) return parsedBody.response;

  const body = parsedBody.body;
  const topKeys = Object.keys(body);
  if (topKeys.length === 0) {
    return jsonNoStore({ ok: false, error: "Nenhuma configuração informada para atualização." }, 400);
  }
  for (const key of topKeys) {
    if (!ALLOWED_TOP_LEVEL_PATCH_KEYS.has(key)) {
      return jsonNoStore({ ok: false, error: `Seção não permitida: ${key.slice(0, 40)}.` }, 400);
    }
  }

  let modelsPatch: ValidatedModelsPatch | null = null;
  if (Object.hasOwn(body, "models")) {
    const res = validateModelsPatch(body.models);
    if (!res.ok) return jsonNoStore({ ok: false, error: res.error }, 400);
    modelsPatch = res.value;
  }

  let previewKitPatch: ValidatedPreviewKitPatch | null = null;
  if (Object.hasOwn(body, "previewKit")) {
    const res = validatePreviewKitPatch(body.previewKit);
    if (!res.ok) return jsonNoStore({ ok: false, error: res.error }, 400);
    previewKitPatch = res.value;
  }

  let agentTogglePatch: ValidatedAgentTogglePatch | null = null;
  if (Object.hasOwn(body, "agentToggle")) {
    const res = validateAgentTogglePatch(body.agentToggle);
    if (!res.ok) return jsonNoStore({ ok: false, error: res.error }, 400);
    agentTogglePatch = res.value;
  }

  let automationTogglePatch: ValidatedAutomationTogglePatch | null = null;
  if (Object.hasOwn(body, "automationToggle")) {
    const res = validateAutomationTogglePatch(body.automationToggle);
    if (!res.ok) return jsonNoStore({ ok: false, error: res.error }, 400);
    automationTogglePatch = res.value;
  }

  const { clientId } = auth.ctx;
  const nowIso = new Date().toISOString();
  const responsePayload: Record<string, unknown> = { ok: true };

  if (modelsPatch) {
    const { data: currentRow, error: readErr } = await supabaseAdmin
      .from("website_settings")
      .select("value")
      .eq("id", 1)
      .maybeSingle();

    if (readErr) {
      return jsonNoStore(
        { ok: false, error: "Não foi possível ler website_settings para atualização." },
        503,
      );
    }

    const existingValue = asRecord((currentRow as { value?: unknown } | null)?.value);
    const mergedValue: Record<string, unknown> = {
      ...existingValue,
      ...modelsPatch,
    };

    const { error: upsertErr } = await supabaseAdmin
      .from("website_settings")
      .upsert({ id: 1, value: mergedValue, updated_at: nowIso }, { onConflict: "id" });

    if (upsertErr) {
      return jsonNoStore(
        { ok: false, error: "Não foi possível salvar os modelos em website_settings." },
        500,
      );
    }

    const updatedModels = extractModelsConfig(mergedValue);
    const resolved = await resolveAutonomousPreviewModels({
      clientId,
      websiteSettings: mergedValue,
    });
    responsePayload.models = updatedModels;
    responsePayload.resolvedModels = {
      build: resolved.buildModelRef,
      repair: resolved.repairModelRef,
      qa: resolved.qaModelRef,
      small: resolved.smallModelRef,
      providerLabel: resolved.providerLabel,
      compatible: resolved.compatible,
      ...(resolved.reason ? { reason: resolved.reason } : {}),
    };
  }

  if (previewKitPatch) {
    const existingRaw = await readPreviewKitStoredRaw(clientId);
    const currentView = toPreviewKitResponse(existingRaw);

    const nextTtlHours =
      previewKitPatch.ttlHours !== undefined ? previewKitPatch.ttlHours : currentView.ttlHours;
    const nextWatermarkEnabled =
      previewKitPatch.watermarkEnabled !== undefined
        ? previewKitPatch.watermarkEnabled
        : currentView.watermarkEnabled;
    const nextCustomBaseUrl =
      previewKitPatch.customBaseUrl !== undefined
        ? previewKitPatch.customBaseUrl
        : currentView.customBaseUrl;

    const storedPayload: Record<string, unknown> = {
      ...existingRaw,
      ttlHours: nextTtlHours,
      defaultTtlHours: nextTtlHours === 0 ? null : nextTtlHours,
      watermarkEnabled: nextWatermarkEnabled,
      customBaseUrl: nextCustomBaseUrl || null,
      watermarkText:
        nonEmptyString(existingRaw.watermarkText) || DEFAULT_PREVIEW_KIT_CONFIG.watermarkText,
      primeTimeSlots: Array.isArray(existingRaw.primeTimeSlots)
        ? existingRaw.primeTimeSlots
        : [...DEFAULT_PREVIEW_KIT_CONFIG.primeTimeSlots],
    };

    const { error: upsertKitErr } = await supabaseAdmin
      .from("app_settings")
      .upsert(
        {
          key: `${PREVIEW_KIT_CONFIG_PREFIX}${clientId}`,
          value: JSON.stringify(storedPayload),
          updated_at: nowIso,
        },
        { onConflict: "key" },
      );

    if (upsertKitErr) {
      return jsonNoStore(
        { ok: false, error: "Não foi possível salvar configurações do Kit de Prévia." },
        500,
      );
    }

    responsePayload.previewKit = {
      ttlHours: nextTtlHours,
      watermarkEnabled: nextWatermarkEnabled,
      customBaseUrl: nextCustomBaseUrl,
    } satisfies PreviewKitSettingsResponse;
  }

  if (agentTogglePatch) {
    const { data: agentRow, error: agentReadErr } = await supabaseAdmin
      .from("agent_settings")
      .select("id, name, options")
      .eq("id", agentTogglePatch.agentId)
      .eq("client_id", clientId)
      .maybeSingle();

    if (agentReadErr) {
      return jsonNoStore({ ok: false, error: "Erro ao consultar agente." }, 503);
    }
    if (!agentRow) {
      return jsonNoStore({ ok: false, error: "Agente não encontrado neste tenant." }, 404);
    }

    const rowRec = asRecord(agentRow);
    const existingOptions = asRecord(rowRec.options);
    const mergedOptions: Record<string, unknown> = {
      ...existingOptions,
      ...agentTogglePatch.optionsPatch,
    };

    const { error: agentUpdateErr } = await supabaseAdmin
      .from("agent_settings")
      .update({ options: mergedOptions, updated_at: nowIso })
      .eq("id", agentTogglePatch.agentId)
      .eq("client_id", clientId);

    if (agentUpdateErr) {
      return jsonNoStore({ ok: false, error: "Não foi possível atualizar opções do agente." }, 500);
    }

    invalidateAgentConfigCache(agentTogglePatch.agentId);

    responsePayload.agent = {
      id: agentTogglePatch.agentId,
      name: nonEmptyString(rowRec.name) || `Agente #${agentTogglePatch.agentId}`,
      sitePreviewAutoDetect: Boolean(mergedOptions.site_preview_auto_detect ?? false),
      sitePreviewConfirmBeforeLink:
        mergedOptions.site_preview_confirm_before_link !== undefined
          ? Boolean(mergedOptions.site_preview_confirm_before_link)
          : true,
      sitePreviewEvalModel: nonEmptyString(mergedOptions.site_preview_eval_model),
      sitePreviewBuildModel: nonEmptyString(mergedOptions.site_preview_build_model),
    };
  }

  if (automationTogglePatch) {
    const { data: autoRow, error: autoReadErr } = await supabaseAdmin
      .from("automations")
      .select("id, name, status, scrape_filters")
      .eq("id", automationTogglePatch.automationId)
      .eq("client_id", clientId)
      .maybeSingle();

    if (autoReadErr) {
      return jsonNoStore({ ok: false, error: "Erro ao consultar automação." }, 503);
    }
    if (!autoRow) {
      return jsonNoStore({ ok: false, error: "Automação não encontrada neste tenant." }, 404);
    }

    const { error: autoUpsertErr } = await supabaseAdmin
      .from("app_settings")
      .upsert(
        {
          key: `site_preview_enabled:${automationTogglePatch.automationId}`,
          value: String(Boolean(automationTogglePatch.previewEnabled)),
          updated_at: nowIso,
        },
        { onConflict: "key" },
      );

    if (autoUpsertErr) {
      return jsonNoStore(
        { ok: false, error: "Não foi possível salvar a política de prévia da automação." },
        500,
      );
    }

    const autoRec = asRecord(autoRow);
    const filters = asRecord(autoRec.scrape_filters);
    responsePayload.automation = {
      id: automationTogglePatch.automationId,
      name: nonEmptyString(autoRec.name) || "Automação sem nome",
      isProspeccaoSites: filters._source === "prospeccao-sites",
      previewEnabled: Boolean(automationTogglePatch.previewEnabled),
      status: nonEmptyString(autoRec.status) || "draft",
    };
  }

  return jsonNoStore(responsePayload);
}
