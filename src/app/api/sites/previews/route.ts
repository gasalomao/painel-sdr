import { NextRequest, NextResponse } from "next/server";
import { supabaseAdmin } from "@/lib/supabase_admin";
import { EMPTY_KEYS, getAiKeys, type AiKeys } from "@/lib/ai-keys";
import { isSafePreviewTargetUrl } from "@/lib/preview-tracking";
import {
  getSiteBuilderLiveHealthSnapshot,
  hydrateSiteBuilderHealthFromDb,
} from "@/lib/ai-smart-free-router";
import {
  isKnownBrokenOrTextOnlyAutonomousModel,
  resolveAutonomousPreviewModels,
} from "@/lib/sites/autonomous-models";
import { isSafeTenantArchivePath } from "@/lib/sites/preview-archive";
import {
  readAutonomousWorkerHealth,
  sanitizePreviewLiveLogEntries,
  type PreviewArchiveMetadata,
  type PreviewBrandSummary,
  type PreviewLiveLogLevel,
  type PreviewLiveLogSource,
  type PreviewStageEntry,
  type PreviewStageKey,
  type WorkerHealthSummary,
} from "@/lib/sites/worker-telemetry";
import {
  asNullableRecord,
  asRecord,
  hasRealWhatsApp,
  jsonNoStore,
  nonEmptyString,
  parsePositiveLeadId,
  requireSitesAdmin,
} from "@/lib/sites/sites-auth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type PreviewStatusFilter =
  | "all"
  | "active"
  | "ready"
  | "awaiting_delivery"
  | "failed"
  | "cancelled"
  | "test";

type PreviewOriginFilter = "all" | "whatsapp" | "manual";

const ACTIVE_PREVIA_STATUSES = new Set([
  "PREVIA_SOLICITADA",
  "GERANDO_WORKSPACE",
  "EXECUTANDO_OPENCODE",
  "FAZENDO_DEPLOY",
  "INSPECIONANDO_QA",
  "PREVIA_RETRY_PENDENTE",
]);

const READY_PREVIA_STATUSES = new Set([
  "PREVIA_PRONTA",
  "PREVIA_ENTREGUE",
  "PREVIA_ACEITA_X1",
  "REUNIAO_AGENDADA",
]);

const AWAITING_DELIVERY_STATUSES = new Set(["PREVIA_AGUARDANDO_ENTREGA"]);

const CLEAN_ERROR_PREVIA_STATUSES = new Set([
  "PREVIA_PRONTA",
  "PREVIA_AGUARDANDO_ENTREGA",
  "PREVIA_ENVIADA",
  "PREVIA_ENTREGUE",
  "PREVIA_ACEITA_X1",
  "REUNIAO_AGENDADA",
]);

const FAILED_PREVIA_STATUSES = new Set([
  "PREVIA_FALHOU",
  "PREVIA_FALHA_DEFINITIVA",
  "PREVIA_EXPIRADA",
  "PREVIA_CANCELADA",
]);

const CANCELLED_PREVIA_STATUSES = new Set(["PREVIA_CANCELADA"]);

const VALID_STAGE_KEYS = new Set<PreviewStageKey>([
  "maps_photos",
  "brand_palette",
  "opencode",
  "vercel_deploy",
  "qa_audit",
  "whatsapp_delivery",
]);

const VALID_STATUS_FILTERS = new Set<PreviewStatusFilter>([
  "all",
  "active",
  "ready",
  "awaiting_delivery",
  "failed",
  "cancelled",
  "test",
]);

const VALID_ORIGIN_FILTERS = new Set<PreviewOriginFilter>(["all", "whatsapp", "manual"]);

const SEARCH_LEADS_COLUMNS =
  "id, nome_negocio, ramo_negocio, telefone, remoteJid, endereco, maps_url, previa_status, link_previa, updated_at";

// NUNCA incluir previa_qa_report na listagem (evita trafegar screenshotBase64 pesado)
const LIST_PREVIEWS_COLUMNS =
  "id, nome_negocio, ramo_negocio, telefone, remoteJid, maps_url, previa_status, link_previa, previa_qa_score, previa_error, previa_tentativas, previa_solicitada_em, previa_pronta_em, previa_ping_enviado_em, previa_link_enviado_em, business_details, updated_at, created_at";

interface PreviewListItem {
  id: number;
  nomeNegocio: string;
  ramoNegocio: string;
  telefone: string | null;
  hasWhatsApp: boolean;
  isSyntheticLocal: boolean;
  previaStatus: string | null;
  previewRetryAfter: string | null;
  linkPrevia: string | null;
  targetUrl: string | null;
  qaScore: number | null;
  error: string | null;
  attempts: number;
  updatedAt: string | null;
  createdAt: string | null;
  origin: "whatsapp" | "manual";
  testMode: boolean;
  whatsappDelivered: boolean;
  modelUsed: string | null;
  currentStage: PreviewStageKey | null;
  stages: Partial<Record<PreviewStageKey, PreviewStageEntry>>;
  brand: PreviewBrandSummary | null;
  hasZip: boolean;
  zipBytes: number | null;
  hasRecoverableHtml: boolean;
  liveLogLast: {
    ts: string;
    source: PreviewLiveLogSource;
    level: PreviewLiveLogLevel;
    message: string;
  } | null;
  activeMode: "build" | "repair" | "rebuild" | "edit" | null;
  liveModelUsed: string | null;
  versionsCount: number;
}

function sanitizePostgrestSearchTerm(raw: string): string {
  return raw
    .replace(/[,()%*\\'"`]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 80);
}

function normalizeSearchText(raw: string): string {
  return raw
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .trim();
}

function isTrackedWrapperUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return /^\/p\/[A-Za-z0-9_-]{4,120}\/?$/.test(parsed.pathname);
  } catch {
    return false;
  }
}

function extractSafeIframeTargetUrl(
  deployment: Record<string, unknown>,
  job: Record<string, unknown>,
  linkPrevia: string | null,
): string | null {
  const candidates = [
    nonEmptyString(deployment.targetUrl),
    nonEmptyString(job.staging_url),
    linkPrevia && !isTrackedWrapperUrl(linkPrevia) ? linkPrevia : "",
  ];
  for (const candidate of candidates) {
    if (candidate && isSafePreviewTargetUrl(candidate)) {
      return candidate;
    }
  }
  return null;
}

function extractStages(
  rawStages: unknown,
): Partial<Record<PreviewStageKey, PreviewStageEntry>> {
  const rec = asNullableRecord(rawStages);
  if (!rec) return {};
  const out: Partial<Record<PreviewStageKey, PreviewStageEntry>> = {};
  for (const [key, value] of Object.entries(rec)) {
    if (!VALID_STAGE_KEYS.has(key as PreviewStageKey)) continue;
    const entry = asNullableRecord(value);
    if (!entry || typeof entry.status !== "string") continue;
    out[key as PreviewStageKey] = entry as unknown as PreviewStageEntry;
  }
  return out;
}

function extractLightBrand(rawBrand: unknown): PreviewBrandSummary | null {
  const rec = asNullableRecord(rawBrand);
  if (!rec) return null;
  const rawSwatches = Array.isArray(rec.swatches)
    ? rec.swatches.filter((item): item is string => typeof item === "string" && item.trim().length > 0).slice(0, 8)
    : [];
  const rawTokens = asRecord(rec.tokens);
  const mode = rec.mode === "light" ? "light" : "dark";
  const source =
    rec.source === "logo" || rec.source === "environment" || rec.source === "preset"
      ? rec.source
      : "preset";
  const logoTreatment =
    rec.logoTreatment === "bare" ||
    rec.logoTreatment === "light_multiply" ||
    rec.logoTreatment === "badge_surface" ||
    rec.logoTreatment === "none"
      ? rec.logoTreatment
      : "none";

  return {
    logoFound: Boolean(rec.logoFound),
    logoFileName: typeof rec.logoFileName === "string" ? rec.logoFileName : null,
    logoKind: typeof rec.logoKind === "string" ? rec.logoKind : null,
    logoConfidence:
      typeof rec.logoConfidence === "number" && Number.isFinite(rec.logoConfidence)
        ? rec.logoConfidence
        : undefined,
    logoBackgroundType:
      typeof rec.logoBackgroundType === "string" ? rec.logoBackgroundType : null,
    logoTreatment,
    logoCornerHex: typeof rec.logoCornerHex === "string" ? rec.logoCornerHex : null,
    // Na listagem omitimos logoDataUrl base64 para manter o payload leve (disponível no detalhe /[leadId])
    logoDataUrl: null,
    mode,
    source,
    seedHex: nonEmptyString(rec.seedHex) || rawSwatches[0] || "#6ee7b7",
    secondaryHex: nonEmptyString(rec.secondaryHex) || undefined,
    swatches: rawSwatches,
    tokens: {
      canvas: nonEmptyString(rawTokens.canvas),
      elevated: nonEmptyString(rawTokens.elevated),
      inkPrimary: nonEmptyString(rawTokens.inkPrimary),
      inkSecondary: nonEmptyString(rawTokens.inkSecondary),
      accentPrimary: nonEmptyString(rawTokens.accentPrimary),
      accentHover: nonEmptyString(rawTokens.accentHover),
      inkOnAccent: nonEmptyString(rawTokens.inkOnAccent),
    },
    wcagPasses: Boolean(rec.wcagPasses),
    rationale: nonEmptyString(rec.rationale) || undefined,
  };
}

function extractLiveLogLast(rawLast: unknown): PreviewListItem["liveLogLast"] {
  const rec = asNullableRecord(rawLast);
  if (!rec) return null;
  const sanitized = sanitizePreviewLiveLogEntries([rec]);
  if (sanitized.length === 0) return null;
  const entry = sanitized[0];
  return {
    ts: entry.ts,
    source: entry.source,
    level: entry.level,
    message: entry.message,
  };
}

function resolveActiveMode(
  job: Record<string, unknown>,
  previaStatus: string | null
): PreviewListItem["activeMode"] {
  if (job.retry_mode === "edit") return "edit";
  if (job.retry_mode === "repair") return "repair";
  if (job.retry_mode === "rebuild") return "rebuild";
  if (previaStatus && ACTIVE_PREVIA_STATUSES.has(previaStatus)) return "build";
  return null;
}

function countValidPreviewVersions(
  rawVersions: unknown,
  clientId: string,
  leadId: number
): number {
  if (!Array.isArray(rawVersions)) return 0;
  const prefix = `${clientId}/lead-${leadId}/`;
  let count = 0;
  for (const item of rawVersions) {
    const rec = asNullableRecord(item);
    if (!rec) continue;
    const versionId = nonEmptyString(rec.versionId);
    const archivePath = nonEmptyString(rec.archivePath);
    if (
      versionId &&
      archivePath &&
      isSafeTenantArchivePath(archivePath, clientId) &&
      archivePath.startsWith(prefix)
    ) {
      count += 1;
    }
  }
  return count;
}

function mapLeadRowToPreviewListItem(
  row: Record<string, unknown>,
  clientId: string,
): PreviewListItem | null {
  const id = parsePositiveLeadId(row.id);
  if (!id) return null;

  const bd = asRecord(row.business_details);
  const job = asRecord(bd.preview_job);
  const deployment = asRecord(bd.preview_deployment);
  const archive = asNullableRecord(bd.preview_archive) as PreviewArchiveMetadata | null;

  const linkPrevia = nonEmptyString(row.link_previa) || nonEmptyString(deployment.trackedUrl) || null;
  const targetUrl = extractSafeIframeTargetUrl(deployment, job, linkPrevia);
  const rawCurrentStage = nonEmptyString(job.current_stage);
  const currentStage = VALID_STAGE_KEYS.has(rawCurrentStage as PreviewStageKey)
    ? (rawCurrentStage as PreviewStageKey)
    : null;

  const hasValidArchive = Boolean(
    archive &&
      typeof archive.path === "string" &&
      archive.path.trim().startsWith(`${clientId}/`),
  );

  const zipBytes =
    hasValidArchive && typeof archive?.sizeBytes === "number" && Number.isFinite(archive.sizeBytes)
      ? archive.sizeBytes
      : null;

  const qaScore =
    typeof row.previa_qa_score === "number" && Number.isFinite(row.previa_qa_score)
      ? row.previa_qa_score
      : null;

  const attempts =
    typeof row.previa_tentativas === "number" && Number.isFinite(row.previa_tentativas)
      ? Math.max(0, Math.trunc(row.previa_tentativas))
      : 0;

  const previaStatus = nonEmptyString(row.previa_status) || null;
  const errorMessage =
    previaStatus && CLEAN_ERROR_PREVIA_STATUSES.has(previaStatus)
      ? nonEmptyString(row.previa_error) || null
      : nonEmptyString(row.previa_error) || nonEmptyString(job.last_error) || null;

  return {
    id,
    nomeNegocio: nonEmptyString(row.nome_negocio) || `Lead #${id}`,
    ramoNegocio: nonEmptyString(row.ramo_negocio),
    telefone: nonEmptyString(row.telefone) || null,
    hasWhatsApp: hasRealWhatsApp({ telefone: row.telefone, remoteJid: row.remoteJid }),
    isSyntheticLocal: nonEmptyString(row.remoteJid).toLowerCase().endsWith("@local"),
    previaStatus,
    previewRetryAfter: nonEmptyString(bd.preview_retry_after) || null,
    linkPrevia,
    targetUrl,
    qaScore,
    error: errorMessage,
    attempts,
    updatedAt: nonEmptyString(row.updated_at) || null,
    createdAt: nonEmptyString(row.created_at) || null,
    origin: job.origin === "manual" ? "manual" : "whatsapp",
    testMode: Boolean(job.testMode),
    whatsappDelivered: Boolean(
      nonEmptyString(row.previa_link_enviado_em) ||
        nonEmptyString(row.previa_ping_enviado_em) ||
        nonEmptyString(job.deliveredAt),
    ),
    modelUsed: nonEmptyString(job.modelUsed) || nonEmptyString(job.overrideModel) || null,
    currentStage,
    stages: extractStages(job.stages),
    brand: extractLightBrand(bd.preview_brand),
    hasZip: hasValidArchive,
    zipBytes,
    hasRecoverableHtml: Boolean(job.has_recoverable_html),
    liveLogLast: extractLiveLogLast(job.live_log_last),
    activeMode: resolveActiveMode(job, previaStatus),
    liveModelUsed: nonEmptyString(job.live_model_used) || nonEmptyString(job.modelUsed) || null,
    versionsCount: countValidPreviewVersions(bd.preview_versions, clientId, id),
  };
}

function hasAnyConfiguredAiProvider(keys: AiKeys): boolean {
  if (keys.openrouterKeys.length > 0 || Boolean(keys.openrouter?.trim())) return true;
  if (Boolean(keys.gemini?.trim() || process.env.GEMINI_API_KEY?.trim())) return true;
  if (
    keys.nvidiaAccounts.length > 0 ||
    Boolean(keys.nvidia?.trim() || process.env.NVIDIA_API_KEY?.trim())
  ) {
    return true;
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
  return hasCompatibleGateway;
}

interface AgentModelOverride {
  agentId: number;
  name: string;
  buildModel: string;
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

async function readTenantAgentModelOverrides(clientId: string): Promise<AgentModelOverride[]> {
  try {
    const { data, error } = await supabaseAdmin
      .from("agent_settings")
      .select("id, name, options")
      .eq("client_id", clientId)
      .order("id", { ascending: true });
    if (error || !Array.isArray(data)) return [];
    const overrides: AgentModelOverride[] = [];
    for (const row of data) {
      const rec = asRecord(row);
      const agentId = parsePositiveLeadId(rec.id);
      if (!agentId) continue;
      const opts = asRecord(rec.options);
      const buildModel = nonEmptyString(opts.site_preview_build_model);
      if (!buildModel) continue;
      overrides.push({
        agentId,
        name: nonEmptyString(rec.name) || `Agente #${agentId}`,
        buildModel,
      });
    }
    return overrides;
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

async function handleSearchLeads(
  clientId: string,
  rawQuery: string,
): Promise<NextResponse> {
  const safeQ = sanitizePostgrestSearchTerm(rawQuery);
  let query = supabaseAdmin
    .from("leads_extraidos")
    .select(SEARCH_LEADS_COLUMNS)
    .eq("client_id", clientId);

  if (safeQ) {
    query = query.or(
      `nome_negocio.ilike.%${safeQ}%,telefone.ilike.%${safeQ}%,ramo_negocio.ilike.%${safeQ}%`,
    );
  }

  const { data, error } = await query
    .order("updated_at", { ascending: false })
    .limit(25);

  if (error) {
    return jsonNoStore({ ok: false, error: "Erro ao buscar leads do tenant." }, 500);
  }

  const leads = (Array.isArray(data) ? data : [])
    .map((item) => {
      const rec = asRecord(item);
      const id = parsePositiveLeadId(rec.id);
      if (!id) return null;
      return {
        id,
        nomeNegocio: nonEmptyString(rec.nome_negocio) || `Lead #${id}`,
        ramoNegocio: nonEmptyString(rec.ramo_negocio),
        telefone: nonEmptyString(rec.telefone) || null,
        remoteJid: nonEmptyString(rec.remoteJid) || null,
        endereco: nonEmptyString(rec.endereco) || null,
        mapsUrl: nonEmptyString(rec.maps_url) || null,
        previaStatus: nonEmptyString(rec.previa_status) || null,
        linkPrevia: nonEmptyString(rec.link_previa) || null,
        hasWhatsApp: hasRealWhatsApp({ telefone: rec.telefone, remoteJid: rec.remoteJid }),
      };
    })
    .filter((entry): entry is NonNullable<typeof entry> => entry !== null);

  return jsonNoStore({ ok: true, leads });
}

export async function GET(req: NextRequest): Promise<NextResponse> {
  const auth = await requireSitesAdmin(req, { mutation: false });
  if (!auth.ok) return auth.response;

  const { clientId } = auth.ctx;
  const searchParams = req.nextUrl.searchParams;

  if (searchParams.get("mode") === "search-leads") {
    return handleSearchLeads(clientId, searchParams.get("q") || "");
  }

  const rawLeadId = searchParams.get("leadId");
  let specificLeadId: number | null = null;
  if (rawLeadId !== null && rawLeadId.trim() !== "") {
    specificLeadId = parsePositiveLeadId(rawLeadId);
    if (!specificLeadId) {
      return jsonNoStore({ ok: false, error: "Parâmetro leadId inválido." }, 400);
    }
  }

  const rawStatus = (searchParams.get("status") || "all").trim().toLowerCase();
  const statusFilter: PreviewStatusFilter = VALID_STATUS_FILTERS.has(
    rawStatus as PreviewStatusFilter,
  )
    ? (rawStatus as PreviewStatusFilter)
    : "all";

  const rawOrigin = (searchParams.get("origin") || "all").trim().toLowerCase();
  const originFilter: PreviewOriginFilter = VALID_ORIGIN_FILTERS.has(
    rawOrigin as PreviewOriginFilter,
  )
    ? (rawOrigin as PreviewOriginFilter)
    : "all";

  const rawLimit = Number(searchParams.get("limit"));
  const limit =
    Number.isFinite(rawLimit) && rawLimit > 0
      ? Math.min(100, Math.max(1, Math.trunc(rawLimit)))
      : 30;

  const rawOffset = Number(searchParams.get("offset"));
  const offset =
    Number.isFinite(rawOffset) && rawOffset >= 0 ? Math.trunc(rawOffset) : 0;

  const searchTerm = normalizeSearchText(searchParams.get("q") || "");

  let query = supabaseAdmin
    .from("leads_extraidos")
    .select(LIST_PREVIEWS_COLUMNS)
    .eq("client_id", clientId);

  if (specificLeadId) {
    query = query.eq("id", specificLeadId);
  } else {
    query = query.not("previa_status", "is", null);
  }

  const [leadsResult, workerHealth, rawWebsiteSettings, agentOverrides, aiKeys] = await Promise.all([
    query.order("updated_at", { ascending: false }).limit(500),
    readWorkerHealthSafe(),
    readRawWebsiteSettingsValue(),
    readTenantAgentModelOverrides(clientId),
    getAiKeys().catch(() => ({ ...EMPTY_KEYS })),
  ]);

  const resolvedModels = await resolveAutonomousPreviewModels({
    clientId,
    websiteSettings: rawWebsiteSettings,
  });

  if (leadsResult.error) {
    return jsonNoStore({ ok: false, error: "Erro ao listar prévias de sites." }, 500);
  }

  const allItems: PreviewListItem[] = (Array.isArray(leadsResult.data) ? leadsResult.data : [])
    .map((row) => mapLeadRowToPreviewListItem(asRecord(row), clientId))
    .filter((item): item is PreviewListItem => item !== null);

  const counts = {
    all: allItems.length,
    active: 0,
    ready: 0,
    awaiting_delivery: 0,
    failed: 0,
    cancelled: 0,
    test: 0,
  };

  for (const item of allItems) {
    const st = item.previaStatus || "";
    if (ACTIVE_PREVIA_STATUSES.has(st)) counts.active += 1;
    if (READY_PREVIA_STATUSES.has(st)) counts.ready += 1;
    if (AWAITING_DELIVERY_STATUSES.has(st)) counts.awaiting_delivery += 1;
    if (FAILED_PREVIA_STATUSES.has(st)) counts.failed += 1;
    if (CANCELLED_PREVIA_STATUSES.has(st)) counts.cancelled += 1;
    if (item.testMode) counts.test += 1;
  }

  const filtered = allItems.filter((item) => {
    const st = item.previaStatus || "";
    if (statusFilter === "active" && !ACTIVE_PREVIA_STATUSES.has(st)) return false;
    if (statusFilter === "ready" && !READY_PREVIA_STATUSES.has(st)) return false;
    if (statusFilter === "awaiting_delivery" && !AWAITING_DELIVERY_STATUSES.has(st)) return false;
    if (statusFilter === "failed" && !FAILED_PREVIA_STATUSES.has(st)) return false;
    if (statusFilter === "cancelled" && !CANCELLED_PREVIA_STATUSES.has(st)) return false;
    if (statusFilter === "test" && !item.testMode) return false;

    if (originFilter !== "all" && item.origin !== originFilter) return false;

    if (searchTerm) {
      const haystack = normalizeSearchText(
        `${item.nomeNegocio} ${item.ramoNegocio} ${item.telefone ?? ""}`,
      );
      if (!haystack.includes(searchTerm)) return false;
    }

    return true;
  });

  const total = filtered.length;
  const items = filtered.slice(offset, offset + limit);

  const buildModelRef = resolvedModels.buildModelRef || "";
  const isKnownBrokenBuild =
    !buildModelRef.trim() ||
    isKnownBrokenOrTextOnlyAutonomousModel(buildModelRef) ||
    /baidu\/ernie-5\.5-flash-preview|ernie-5\.5/i.test(buildModelRef);
  const activeModelsCompatible = resolvedModels.compatible && !isKnownBrokenBuild;
  const activeModelsReason =
    resolvedModels.reason ||
    (!buildModelRef.trim()
      ? "Nenhum modelo compatível configurado para o OpenCode."
      : isKnownBrokenBuild
        ? `Modelo "${buildModelRef}" não é compatível com ferramentas e visão no OpenCode.`
        : undefined);

  const hasAiProvider = hasAnyConfiguredAiProvider(aiKeys);
  const hasModel = Boolean(buildModelRef && activeModelsCompatible);
  const hasVercelToken = Boolean(process.env.VERCEL_TOKEN?.trim());

  const configuredModels = {
    build: nonEmptyString(rawWebsiteSettings.autonomous_build_model),
    repair: nonEmptyString(rawWebsiteSettings.autonomous_repair_model),
    qa: nonEmptyString(rawWebsiteSettings.autonomous_qa_model),
  };

  await hydrateSiteBuilderHealthFromDb().catch(() => {});
  const modelTelemetry = getSiteBuilderLiveHealthSnapshot();

  return jsonNoStore({
    ok: true,
    items,
    total,
    limit,
    offset,
    counts,
    workerHealth,
    activeModels: {
      build: buildModelRef,
      repair: resolvedModels.repairModelRef,
      qa: resolvedModels.qaModelRef,
      configured: configuredModels,
      agentOverrides,
      providerLabel: resolvedModels.providerLabel,
      compatible: activeModelsCompatible,
      ...(activeModelsReason ? { reason: activeModelsReason } : {}),
    },
    modelTelemetry,
    setupReady: {
      hasAiProvider,
      hasModel,
      hasVercelToken,
      workerOnline: workerHealth.state === "online",
      ready: hasAiProvider && hasModel && hasVercelToken,
    },
  });
}
