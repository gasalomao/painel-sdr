import { NextRequest, NextResponse } from "next/server";
import { supabaseAdmin } from "@/lib/supabase_admin";
import {
  getPreviewTrackRecord,
  isSafePreviewTargetUrl,
} from "@/lib/preview-tracking";
import {
  isKnownBrokenOrTextOnlyAutonomousModel,
  isModelCompatibleWithOpenCode,
} from "@/lib/sites/autonomous-models";
import {
  cancelSitePreviewJob,
  deleteOrClearSitePreview,
  requestSitePreviewEdit,
  retryOrRegenerateSitePreview,
  rollbackSitePreviewVersion,
} from "@/lib/sites/autonomous-worker-engine";
import { isSafeTenantArchivePath } from "@/lib/sites/preview-archive";
import {
  MAX_EDIT_REQUEST_JSON_BYTES,
  parseEditReferenceImagesInput,
} from "@/lib/sites/edit-reference-images";
import {
  PREVIEW_EDIT_COMMANDS,
  sanitizePreviewLiveLogArchives,
  sanitizePreviewLiveLogEntries,
  type PreviewArchiveMetadata,
  type PreviewBrandSummary,
  type PreviewEditCommand,
  type PreviewEditRequest,
  type PreviewEditScope,
  type PreviewHistoryEntry,
  type PreviewStageEntry,
  type PreviewStageKey,
  type PreviewVersionSnapshot,
} from "@/lib/sites/worker-telemetry";
import {
  asNullableRecord,
  asRecord,
  hasRealWhatsApp,
  isValidModelRefSyntax,
  jsonNoStore,
  nonEmptyString,
  parsePositiveLeadId,
  readJsonObject,
  requireSitesAdmin,
} from "@/lib/sites/sites-auth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type RouteContext = { params: Promise<{ leadId: string }> };
type ThemePreference = "auto" | "light" | "dark";
type RetryMode = "repair" | "rebuild";

const VALID_THEME_PREFERENCES = new Set<ThemePreference>(["auto", "light", "dark"]);
const VALID_RETRY_MODES = new Set<RetryMode>(["repair", "rebuild"]);
const VALID_EDIT_COMMANDS = new Set<PreviewEditCommand>(PREVIEW_EDIT_COMMANDS);
const VALID_EDIT_SCOPES = new Set<PreviewEditScope>(["both", "desktop", "mobile"]);
const VALID_VERSION_ID_RE = /^[a-zA-Z0-9_-]{4,64}$/;
const ACTIVE_PREVIA_STATUSES = new Set([
  "PREVIA_SOLICITADA",
  "GERANDO_WORKSPACE",
  "EXECUTANDO_OPENCODE",
  "FAZENDO_DEPLOY",
  "INSPECIONANDO_QA",
  "PREVIA_RETRY_PENDENTE",
]);
const MAX_DELETE_BODY_BYTES = 8 * 1024;

function stripControlChars(raw: string): string {
  return raw.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, "").trim();
}

function isKnownBrokenAutonomousModelRef(modelRef: string): boolean {
  return (
    isKnownBrokenOrTextOnlyAutonomousModel(modelRef) ||
    /baidu\/ernie-5\.5-flash-preview|ernie-5\.5/i.test(modelRef)
  );
}

function resolveHttpStatus(status: unknown, ok: boolean): number {
  return typeof status === "number" && status >= 200 && status < 600
    ? status
    : ok
      ? 200
      : 400;
}

const VALID_STAGE_KEYS = new Set<PreviewStageKey>([
  "maps_photos",
  "brand_palette",
  "opencode",
  "vercel_deploy",
  "qa_audit",
  "whatsapp_delivery",
]);

const CLEAN_ERROR_PREVIA_STATUSES = new Set([
  "PREVIA_PRONTA",
  "PREVIA_AGUARDANDO_ENTREGA",
  "PREVIA_ENVIADA",
  "PREVIA_ENTREGUE",
  "PREVIA_ACEITA_X1",
  "REUNIAO_AGENDADA",
]);

const DETAIL_COLUMNS =
  "id, client_id, nome_negocio, ramo_negocio, telefone, remoteJid, endereco, maps_url, previa_status, link_previa, previa_qa_score, previa_qa_report, previa_error, previa_tentativas, previa_solicitada_em, previa_pronta_em, previa_ping_enviado_em, previa_link_enviado_em, previa_fup_3h_enviado_em, previa_fup_24h_enviado_em, reuniao_agendada_em, business_details, updated_at, created_at";

function extractTrackedToken(rawUrl: string | null): string | null {
  if (!rawUrl) return null;
  try {
    const parsed = new URL(rawUrl);
    const match = /^\/p\/([A-Za-z0-9_-]{4,120})\/?$/.exec(parsed.pathname);
    return match ? match[1] : null;
  } catch {
    return null;
  }
}

function isTrackedWrapperUrl(rawUrl: string): boolean {
  return extractTrackedToken(rawUrl) !== null;
}

function stripViewportScreenshot(rawViewport: unknown): Record<string, unknown> | null {
  const rec = asNullableRecord(rawViewport);
  if (!rec) return null;
  const sanitized: Record<string, unknown> = { ...rec };
  delete sanitized.screenshotBase64;
  return sanitized;
}

function sanitizeQaReport(
  rawReport: unknown,
  fallbackScore: number | null,
): Record<string, unknown> | null {
  const rec = asNullableRecord(rawReport);
  if (!rec && fallbackScore === null) return null;
  if (!rec) {
    return {
      score: fallbackScore,
      passed: null,
      http: null,
      dom: null,
      css: null,
      geometry: null,
      critique: null,
      error: null,
    };
  }

  const rawGeometry = asNullableRecord(rec.geometry);
  const geometry = rawGeometry
    ? {
        desktop: stripViewportScreenshot(rawGeometry.desktop),
        mobile: stripViewportScreenshot(rawGeometry.mobile),
      }
    : null;

  const rawCritique = asNullableRecord(rec.critique);
  const critique = rawCritique
    ? {
        score:
          typeof rawCritique.score === "number" && Number.isFinite(rawCritique.score)
            ? rawCritique.score
            : fallbackScore,
        summary: nonEmptyString(rawCritique.summary) || null,
        strengths: Array.isArray(rawCritique.strengths)
          ? rawCritique.strengths.filter((s): s is string => typeof s === "string")
          : [],
        weaknesses: Array.isArray(rawCritique.weaknesses)
          ? rawCritique.weaknesses.filter((s): s is string => typeof s === "string")
          : [],
      }
    : null;

  const rawDetector = asNullableRecord(rec.detector);
  const detector = rawDetector
    ? {
        clean: typeof rawDetector.clean === "boolean" ? rawDetector.clean : null,
        issuesCount:
          typeof rawDetector.issuesCount === "number" && Number.isFinite(rawDetector.issuesCount)
            ? rawDetector.issuesCount
            : null,
        blockingIssues: Array.isArray(rawDetector.blockingIssues)
          ? rawDetector.blockingIssues.filter((s): s is string => typeof s === "string")
          : Array.isArray(rawDetector.issues)
            ? rawDetector.issues.filter((s): s is string => typeof s === "string")
            : [],
        advisoryIssues: Array.isArray(rawDetector.advisoryIssues)
          ? rawDetector.advisoryIssues.filter((s): s is string => typeof s === "string")
          : [],
        findings: Array.isArray(rawDetector.findings)
          ? rawDetector.findings
              .map((entry) => {
                const fRec = asNullableRecord(entry);
                if (!fRec) return null;
                const rule = nonEmptyString(fRec.rule) || nonEmptyString(fRec.code);
                const message = nonEmptyString(fRec.message);
                if (!rule && !message) return null;
                return {
                  rule: rule || "detector",
                  ...(nonEmptyString(fRec.severity) ? { severity: nonEmptyString(fRec.severity) } : {}),
                  ...(nonEmptyString(fRec.selector) ? { selector: nonEmptyString(fRec.selector) } : {}),
                  message: message || rule,
                };
              })
              .filter((entry): entry is NonNullable<typeof entry> => entry !== null)
              .slice(0, 20)
          : [],
      }
    : null;

  const score =
    typeof rec.score === "number" && Number.isFinite(rec.score)
      ? rec.score
      : fallbackScore;

  return {
    passed: typeof rec.passed === "boolean" ? rec.passed : null,
    score,
    http: asNullableRecord(rec.http),
    dom: asNullableRecord(rec.dom),
    css: asNullableRecord(rec.css),
    geometry,
    critique,
    ...(detector ? { detector } : {}),
    error: nonEmptyString(rec.error) || null,
  };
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

function extractFullBrand(rawBrand: unknown): PreviewBrandSummary | null {
  const rec = asNullableRecord(rawBrand);
  if (!rec) return null;
  const rawSwatches = Array.isArray(rec.swatches)
    ? rec.swatches.filter((item): item is string => typeof item === "string" && item.trim().length > 0).slice(0, 12)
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

  const logoDataUrlRaw = typeof rec.logoDataUrl === "string" ? rec.logoDataUrl.trim() : "";
  const safeLogoDataUrl =
    logoDataUrlRaw.startsWith("data:image/") && logoDataUrlRaw.length <= 60_000
      ? logoDataUrlRaw
      : null;

  const rawAudit = asNullableRecord(rec.wcagAudit);
  const wcagAudit =
    rawAudit &&
    typeof rawAudit.primaryOnCanvas === "number" &&
    typeof rawAudit.secondaryOnCanvas === "number" &&
    typeof rawAudit.mutedOnCanvas === "number" &&
    typeof rawAudit.inkOnAccent === "number" &&
    typeof rawAudit.inkOnAccentHover === "number"
      ? {
          primaryOnCanvas: rawAudit.primaryOnCanvas,
          secondaryOnCanvas: rawAudit.secondaryOnCanvas,
          mutedOnCanvas: rawAudit.mutedOnCanvas,
          inkOnAccent: rawAudit.inkOnAccent,
          inkOnAccentHover: rawAudit.inkOnAccentHover,
          passes: Boolean(rawAudit.passes),
        }
      : undefined;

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
    logoDataUrl: safeLogoDataUrl,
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
    ...(wcagAudit ? { wcagAudit } : {}),
    rationale: nonEmptyString(rec.rationale) || undefined,
  };
}

function extractHistory(rawHistory: unknown): PreviewHistoryEntry[] {
  if (!Array.isArray(rawHistory)) return [];
  const entries: PreviewHistoryEntry[] = [];
  for (const item of rawHistory.slice(0, 10)) {
    const rec = asNullableRecord(item);
    if (!rec) continue;
    const sanitized: Record<string, unknown> = { ...rec };
    delete sanitized.screenshotBase64;
    entries.push(sanitized as unknown as PreviewHistoryEntry);
  }
  return entries;
}

function extractSafeVersions(
  rawVersions: unknown,
  clientId: string,
  leadId: number,
): PreviewVersionSnapshot[] {
  if (!Array.isArray(rawVersions)) return [];
  const leadPrefix = `${clientId}/lead-${leadId}/`;
  const versions: PreviewVersionSnapshot[] = [];
  const seenIds = new Set<string>();
  for (const item of rawVersions) {
    const rec = asNullableRecord(item);
    if (!rec) continue;
    const versionId = nonEmptyString(rec.versionId);
    const archivePath = nonEmptyString(rec.archivePath);
    if (!VALID_VERSION_ID_RE.test(versionId) || seenIds.has(versionId)) continue;
    if (!isSafeTenantArchivePath(archivePath, clientId) || !archivePath.startsWith(leadPrefix)) {
      continue;
    }
    seenIds.add(versionId);
    const rawTarget = nonEmptyString(rec.targetUrl);
    const cmd = nonEmptyString(rec.command);
    versions.push({
      versionId,
      createdAt: nonEmptyString(rec.createdAt) || new Date(0).toISOString(),
      label: nonEmptyString(rec.label) || "Versão salva",
      archivePath,
      targetUrl: rawTarget && isSafePreviewTargetUrl(rawTarget) ? rawTarget : null,
      deploymentId: nonEmptyString(rec.deploymentId) || null,
      projectName: nonEmptyString(rec.projectName) || null,
      qaScore: typeof rec.qaScore === "number" && Number.isFinite(rec.qaScore) ? rec.qaScore : null,
      modelUsed: nonEmptyString(rec.modelUsed) || null,
      ...(VALID_EDIT_COMMANDS.has(cmd as PreviewEditCommand)
        ? { command: cmd as PreviewEditCommand }
        : {}),
      ...(nonEmptyString(rec.instruction)
        ? { instruction: nonEmptyString(rec.instruction).slice(0, 200) }
        : {}),
    });
  }
  return versions;
}

function extractLastEditRequest(rawReq: unknown): PreviewEditRequest | null {
  const rec = asNullableRecord(rawReq);
  if (!rec) return null;
  const cmdRaw = nonEmptyString(rec.command);
  const command: PreviewEditCommand = VALID_EDIT_COMMANDS.has(cmdRaw as PreviewEditCommand)
    ? (cmdRaw as PreviewEditCommand)
    : "freeform";
  const scopeRaw = nonEmptyString(rec.scope);
  const scope: PreviewEditScope = VALID_EDIT_SCOPES.has(scopeRaw as PreviewEditScope)
    ? (scopeRaw as PreviewEditScope)
    : "both";
  const refCount =
    typeof rec.referenceImagesCount === "number" &&
    Number.isFinite(rec.referenceImagesCount) &&
    rec.referenceImagesCount > 0
      ? Math.min(3, Math.trunc(rec.referenceImagesCount))
      : undefined;
  return {
    instruction: stripControlChars(typeof rec.instruction === "string" ? rec.instruction : "").slice(0, 1500),
    command,
    scope,
    ...(typeof rec.includeVisualContext === "boolean"
      ? { includeVisualContext: rec.includeVisualContext }
      : {}),
    ...(refCount !== undefined ? { referenceImagesCount: refCount } : {}),
    requestedAt: nonEmptyString(rec.requestedAt) || "",
  };
}

function resolveActiveMode(
  job: Record<string, unknown>,
  previaStatus: string | null,
): "build" | "repair" | "rebuild" | "edit" | null {
  if (job.retry_mode === "edit") return "edit";
  if (job.retry_mode === "repair") return "repair";
  if (job.retry_mode === "rebuild") return "rebuild";
  if (previaStatus && ACTIVE_PREVIA_STATUSES.has(previaStatus)) return "build";
  return null;
}

function extractSafeArchive(
  rawArchive: unknown,
  clientId: string,
): PreviewArchiveMetadata | null {
  const rec = asNullableRecord(rawArchive);
  if (!rec) return null;
  const archivePath = nonEmptyString(rec.path);
  if (!archivePath || !archivePath.startsWith(`${clientId}/`)) return null;
  return {
    bucket: nonEmptyString(rec.bucket),
    path: archivePath,
    fileName: nonEmptyString(rec.fileName) || "site-previa.zip",
    sizeBytes:
      typeof rec.sizeBytes === "number" && Number.isFinite(rec.sizeBytes) ? rec.sizeBytes : 0,
    sha256: nonEmptyString(rec.sha256),
    filesCount:
      typeof rec.filesCount === "number" && Number.isFinite(rec.filesCount) ? rec.filesCount : 0,
    photosCount:
      typeof rec.photosCount === "number" && Number.isFinite(rec.photosCount) ? rec.photosCount : 0,
    createdAt: nonEmptyString(rec.createdAt),
    source: rec.source === "vercel_backfill" ? "vercel_backfill" : "worker_upload",
    ...(rec.buildStage === "preview" ||
    rec.buildStage === "production" ||
    rec.buildStage === "final"
      ? { buildStage: rec.buildStage }
      : {}),
  };
}

export async function GET(req: NextRequest, context: RouteContext): Promise<NextResponse> {
  const auth = await requireSitesAdmin(req, { mutation: false });
  if (!auth.ok) return auth.response;

  const { leadId: rawLeadId } = await context.params;
  const leadId = parsePositiveLeadId(rawLeadId);
  if (!leadId) {
    return jsonNoStore({ ok: false, error: "Identificador de lead inválido." }, 400);
  }

  const { clientId } = auth.ctx;

  const { data, error } = await supabaseAdmin
    .from("leads_extraidos")
    .select(DETAIL_COLUMNS)
    .eq("id", leadId)
    .eq("client_id", clientId)
    .maybeSingle();

  if (error) {
    return jsonNoStore({ ok: false, error: "Erro ao carregar detalhes da prévia." }, 500);
  }
  if (!data) {
    return jsonNoStore({ ok: false, error: "Prévia não encontrada." }, 404);
  }

  const row = asRecord(data);
  const bd = asRecord(row.business_details);
  const job = asRecord(bd.preview_job);
  const deployment = asRecord(bd.preview_deployment);
  const delivery = asRecord(bd.preview_delivery);
  const tracking = asNullableRecord(bd.preview_tracking);

  const trackedUrl =
    nonEmptyString(row.link_previa) || nonEmptyString(deployment.trackedUrl) || null;

  const candidateTargets = [
    nonEmptyString(deployment.targetUrl),
    nonEmptyString(job.staging_url),
    trackedUrl && !isTrackedWrapperUrl(trackedUrl) ? trackedUrl : "",
  ];
  let targetUrl: string | null = null;
  for (const candidate of candidateTargets) {
    if (candidate && isSafePreviewTargetUrl(candidate)) {
      targetUrl = candidate;
      break;
    }
  }

  let ttlExpiresAt = nonEmptyString(deployment.expiresAt) || null;

  // Fallback para prévias antigas sem preview_deployment: resolve targetUrl + expiresAt via token rastreado
  const token = nonEmptyString(deployment.token) || extractTrackedToken(trackedUrl);
  if ((!targetUrl || !ttlExpiresAt) && token) {
    const trackRecord = await getPreviewTrackRecord(token).catch(() => null);
    if (trackRecord && trackRecord.clientId === clientId) {
      if (!targetUrl && isSafePreviewTargetUrl(trackRecord.targetUrl)) {
        targetUrl = trackRecord.targetUrl;
      }
      if (!ttlExpiresAt && trackRecord.expiresAt) {
        ttlExpiresAt = trackRecord.expiresAt;
      }
    }
  }

  const qaScore =
    typeof row.previa_qa_score === "number" && Number.isFinite(row.previa_qa_score)
      ? row.previa_qa_score
      : null;

  const rawCurrentStage = nonEmptyString(job.current_stage);
  const currentStage = VALID_STAGE_KEYS.has(rawCurrentStage as PreviewStageKey)
    ? (rawCurrentStage as PreviewStageKey)
    : null;

  const attempts =
    typeof row.previa_tentativas === "number" && Number.isFinite(row.previa_tentativas)
      ? Math.max(0, Math.trunc(row.previa_tentativas))
      : 0;

  const pingSentAt = nonEmptyString(row.previa_ping_enviado_em) || null;
  const linkSentAt = nonEmptyString(row.previa_link_enviado_em) || null;
  const deliveredAt = linkSentAt || pingSentAt || nonEmptyString(job.deliveredAt) || null;

  const previaStatus = nonEmptyString(row.previa_status) || null;
  const errorMessage =
    previaStatus && CLEAN_ERROR_PREVIA_STATUSES.has(previaStatus)
      ? nonEmptyString(row.previa_error) || null
      : nonEmptyString(row.previa_error) || nonEmptyString(job.last_error) || null;

  return jsonNoStore({
    ok: true,
    preview: {
      id: leadId,
      nomeNegocio: nonEmptyString(row.nome_negocio) || `Lead #${leadId}`,
      ramoNegocio: nonEmptyString(row.ramo_negocio),
      endereco: nonEmptyString(row.endereco) || null,
      mapsUrl: nonEmptyString(row.maps_url) || null,
      previaStatus,
      previewRetryAfter: nonEmptyString(bd.preview_retry_after) || null,
      isSyntheticLocal: nonEmptyString(row.remoteJid).toLowerCase().endsWith("@local"),
      runId: nonEmptyString(job.runId) || null,
      cancelRequested: Boolean(job.cancelRequested),
      attempts,
      requestedAt: nonEmptyString(row.previa_solicitada_em) || nonEmptyString(job.requestedAt) || null,
      readyAt: nonEmptyString(row.previa_pronta_em) || nonEmptyString(job.completed_at) || null,
      updatedAt: nonEmptyString(row.updated_at) || null,
      createdAt: nonEmptyString(row.created_at) || null,
      targetUrl,
      trackedUrl,
      ttlExpiresAt,
      brand: extractFullBrand(bd.preview_brand),
      qa: sanitizeQaReport(row.previa_qa_report, qaScore),
      currentStage,
      stages: extractStages(job.stages),
      history: extractHistory(bd.preview_history),
      archive: extractSafeArchive(bd.preview_archive, clientId),
      whatsapp: {
        hasWhatsApp: hasRealWhatsApp({ telefone: row.telefone, remoteJid: row.remoteJid }),
        telefone: nonEmptyString(row.telefone) || null,
        remoteJid: nonEmptyString(row.remoteJid) || null,
        pingSentAt,
        linkSentAt,
        deliveredAt,
        fup3hSentAt: nonEmptyString(row.previa_fup_3h_enviado_em) || null,
        fup24hSentAt: nonEmptyString(row.previa_fup_24h_enviado_em) || null,
        deliveryMode: nonEmptyString(delivery.mode) || null,
        scheduledFor: nonEmptyString(delivery.scheduledFor) || null,
      },
      tracking: tracking
        ? {
            openCount:
              typeof tracking.openCount === "number" ? tracking.openCount : Number(tracking.open_count || 0),
            firstOpenedAt: nonEmptyString(tracking.firstOpenedAt) || nonEmptyString(tracking.first_opened_at) || null,
            lastOpenedAt: nonEmptyString(tracking.lastOpenedAt) || nonEmptyString(tracking.last_opened_at) || null,
            dwellMs:
              typeof tracking.dwellMs === "number" ? tracking.dwellMs : Number(tracking.dwell_ms || 0),
          }
        : null,
      testMode: Boolean(job.testMode),
      origin: job.origin === "manual" ? "manual" : "whatsapp",
      modelUsed: nonEmptyString(job.modelUsed) || nonEmptyString(job.overrideModel) || null,
      liveModelUsed: nonEmptyString(job.live_model_used) || nonEmptyString(job.modelUsed) || null,
      activeMode: resolveActiveMode(job, previaStatus),
      liveLogs: sanitizePreviewLiveLogEntries(job.live_logs),
      liveLogsHistory: sanitizePreviewLiveLogArchives(job.live_logs_history),
      lastEditError: nonEmptyString(job.last_edit_error) || null,
      lastEditRequest: extractLastEditRequest(job.edit_request),
      versions: extractSafeVersions(bd.preview_versions, clientId, leadId),
      hasRecoverableHtml: Boolean(job.has_recoverable_html),
      error: errorMessage,
    },
  });
}

export async function POST(req: NextRequest, context: RouteContext): Promise<NextResponse> {
  const auth = await requireSitesAdmin(req, { mutation: true });
  if (!auth.ok) return auth.response;

  const { leadId: rawLeadId } = await context.params;
  const leadId = parsePositiveLeadId(rawLeadId);
  if (!leadId) {
    return jsonNoStore({ ok: false, error: "Identificador de lead inválido." }, 400);
  }

  const parsedBody = await readJsonObject(req, MAX_EDIT_REQUEST_JSON_BYTES);
  if (!parsedBody.ok) return parsedBody.response;

  const body = parsedBody.body;
  const action = nonEmptyString(body.action).toLowerCase();

  if (action !== "edit" && Buffer.byteLength(JSON.stringify(body), "utf8") > 32 * 1024) {
    return jsonNoStore({ ok: false, error: "Corpo da requisição excede o limite permitido." }, 413);
  }

  if (action === "cancel") {
    try {
      const result = await cancelSitePreviewJob({
        clientId: auth.ctx.clientId,
        leadId,
      });
      const httpStatus = resolveHttpStatus(result.status, Boolean(result.ok));
      return jsonNoStore(
        {
          ok: Boolean(result.ok),
          action: "cancel",
          leadId,
          ...(result.previaStatus !== undefined ? { previaStatus: result.previaStatus } : {}),
          ...(typeof result.alreadyCancelled === "boolean"
            ? { alreadyCancelled: result.alreadyCancelled }
            : {}),
          ...(result.message ? { message: result.message } : {}),
          ...(result.error ? { error: result.error } : {}),
        },
        httpStatus,
      );
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : "Erro ao cancelar geração da prévia.";
      return jsonNoStore({ ok: false, action: "cancel", leadId, error: msg }, 500);
    }
  }

  if (action === "retry") {
    let overrideModel: string | undefined;
    if (body.overrideModel !== undefined && body.overrideModel !== null) {
      if (typeof body.overrideModel !== "string") {
        return jsonNoStore({ ok: false, error: "overrideModel deve ser uma string." }, 400);
      }
      const trimmedModel = body.overrideModel.trim();
      if (trimmedModel) {
        if (!isValidModelRefSyntax(trimmedModel)) {
          return jsonNoStore({ ok: false, error: "Referência de overrideModel inválida." }, 400);
        }
        if (isKnownBrokenAutonomousModelRef(trimmedModel)) {
          return jsonNoStore(
            {
              ok: false,
              error: `Modelo "${trimmedModel}" não é compatível com o OpenCode (sem suporte confiável a visão/ferramentas).`,
            },
            400,
          );
        }
        const compat = isModelCompatibleWithOpenCode(trimmedModel);
        if (!compat.ok) {
          return jsonNoStore(
            {
              ok: false,
              error: compat.reason || `Modelo "${trimmedModel}" não é compatível com o OpenCode.`,
            },
            400,
          );
        }
        overrideModel = trimmedModel;
      }
    }

    let testMode: boolean | undefined;
    if (body.testMode !== undefined && body.testMode !== null) {
      if (typeof body.testMode !== "boolean") {
        return jsonNoStore({ ok: false, error: "testMode deve ser booleano." }, 400);
      }
      testMode = body.testMode;
    }

    let themePreference: ThemePreference | undefined;
    if (
      body.themePreference !== undefined &&
      body.themePreference !== null &&
      body.themePreference !== ""
    ) {
      if (
        typeof body.themePreference !== "string" ||
        !VALID_THEME_PREFERENCES.has(body.themePreference.trim() as ThemePreference)
      ) {
        return jsonNoStore(
          { ok: false, error: "themePreference inválido. Use 'auto', 'light' ou 'dark'." },
          400,
        );
      }
      themePreference = body.themePreference.trim() as ThemePreference;
    }

    let extraNote: string | undefined;
    if (body.extraNote !== undefined && body.extraNote !== null) {
      if (typeof body.extraNote !== "string") {
        return jsonNoStore({ ok: false, error: "extraNote deve ser uma string." }, 400);
      }
      const cleaned = stripControlChars(body.extraNote).slice(0, 1000);
      if (cleaned) extraNote = cleaned;
    }

    let retryMode: RetryMode | undefined;
    if (body.retryMode !== undefined && body.retryMode !== null && body.retryMode !== "") {
      if (
        typeof body.retryMode !== "string" ||
        !VALID_RETRY_MODES.has(body.retryMode.trim() as RetryMode)
      ) {
        return jsonNoStore(
          { ok: false, error: "retryMode inválido. Use 'repair' ou 'rebuild'." },
          400,
        );
      }
      retryMode = body.retryMode.trim() as RetryMode;
    }

    try {
      const result = await retryOrRegenerateSitePreview({
        clientId: auth.ctx.clientId,
        leadId,
        ...(overrideModel ? { overrideModel } : {}),
        ...(typeof testMode === "boolean" ? { testMode } : {}),
        ...(themePreference ? { themePreference } : {}),
        ...(extraNote ? { extraNote } : {}),
        ...(retryMode ? { retryMode } : {}),
      });
      const httpStatus = resolveHttpStatus(result.status, Boolean(result.ok));
      return jsonNoStore(
        {
          ok: Boolean(result.ok),
          action: "retry",
          leadId,
          ...(result.runId ? { runId: result.runId } : {}),
          ...(result.previaStatus ? { previaStatus: result.previaStatus } : {}),
          ...(typeof result.testMode === "boolean" ? { testMode: result.testMode } : {}),
          ...(typeof result.hasWhatsApp === "boolean" ? { hasWhatsApp: result.hasWhatsApp } : {}),
          ...(result.overrideModel !== undefined ? { overrideModel: result.overrideModel } : {}),
          ...(result.retryMode ? { retryMode: result.retryMode } : {}),
          ...(result.requestedAt ? { requestedAt: result.requestedAt } : {}),
          ...(result.message ? { message: result.message } : {}),
          ...(result.error ? { error: result.error } : {}),
        },
        httpStatus,
      );
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : "Erro ao regerar prévia.";
      return jsonNoStore({ ok: false, action: "retry", leadId, error: msg }, 500);
    }
  }

  if (action === "edit") {
    let command: PreviewEditCommand = "freeform";
    if (body.command !== undefined && body.command !== null && body.command !== "") {
      if (
        typeof body.command !== "string" ||
        !VALID_EDIT_COMMANDS.has(body.command.trim() as PreviewEditCommand)
      ) {
        return jsonNoStore({ ok: false, error: "Comando de edição inválido." }, 400);
      }
      command = body.command.trim() as PreviewEditCommand;
    }

    let scope: PreviewEditScope = "both";
    if (body.scope !== undefined && body.scope !== null && body.scope !== "") {
      if (
        typeof body.scope !== "string" ||
        !VALID_EDIT_SCOPES.has(body.scope.trim() as PreviewEditScope)
      ) {
        return jsonNoStore(
          { ok: false, error: "scope inválido. Use 'desktop', 'mobile' ou 'both'." },
          400,
        );
      }
      scope = body.scope.trim() as PreviewEditScope;
    }

    let instruction = "";
    if (body.instruction !== undefined && body.instruction !== null) {
      if (typeof body.instruction !== "string") {
        return jsonNoStore({ ok: false, error: "instruction deve ser uma string." }, 400);
      }
      instruction = stripControlChars(body.instruction).slice(0, 1500);
    }
    const parsedRefs = parseEditReferenceImagesInput(body.referenceImages);
    if (!parsedRefs.ok) {
      return jsonNoStore({ ok: false, error: parsedRefs.error }, 400);
    }

    if (command === "freeform" && !instruction && parsedRefs.images.length === 0) {
      return jsonNoStore(
        { ok: false, error: "Informe uma instrução ou anexe uma imagem de referência quando command='freeform'." },
        400,
      );
    }

    let includeVisualContext = false;
    if (body.includeVisualContext !== undefined && body.includeVisualContext !== null) {
      if (typeof body.includeVisualContext !== "boolean") {
        return jsonNoStore(
          { ok: false, error: "includeVisualContext deve ser booleano." },
          400,
        );
      }
      includeVisualContext = body.includeVisualContext;
    }

    let overrideModel: string | null | undefined;
    if (body.overrideModel !== undefined) {
      if (body.overrideModel === null) {
        overrideModel = null;
      } else if (typeof body.overrideModel !== "string") {
        return jsonNoStore({ ok: false, error: "overrideModel deve ser uma string." }, 400);
      } else {
        const trimmedModel = body.overrideModel.trim();
        if (!trimmedModel) {
          overrideModel = "";
        } else {
          if (!isValidModelRefSyntax(trimmedModel)) {
            return jsonNoStore({ ok: false, error: "Referência de overrideModel inválida." }, 400);
          }
          if (isKnownBrokenAutonomousModelRef(trimmedModel)) {
            return jsonNoStore(
              {
                ok: false,
                error: `Modelo "${trimmedModel}" não é compatível com o OpenCode (sem suporte confiável a visão/ferramentas).`,
              },
              400,
            );
          }
          const compat = isModelCompatibleWithOpenCode(trimmedModel);
          if (!compat.ok) {
            return jsonNoStore(
              {
                ok: false,
                error: compat.reason || `Modelo "${trimmedModel}" não é compatível com o OpenCode.`,
              },
              400,
            );
          }
          overrideModel = trimmedModel;
        }
      }
    }

    try {
      const result = await requestSitePreviewEdit({
        clientId: auth.ctx.clientId,
        leadId,
        instruction,
        command,
        scope,
        includeVisualContext,
        ...(parsedRefs.images.length > 0 ? { referenceImages: parsedRefs.images } : {}),
        ...(overrideModel !== undefined ? { overrideModel } : {}),
      });
      const httpStatus = resolveHttpStatus(result.status, Boolean(result.ok));
      return jsonNoStore(
        {
          ok: Boolean(result.ok),
          action: "edit",
          leadId,
          ...(result.runId ? { runId: result.runId } : {}),
          ...(result.previaStatus ? { previaStatus: result.previaStatus } : {}),
          ...(typeof result.referenceImagesCount === "number" && result.referenceImagesCount > 0
            ? { referenceImagesCount: result.referenceImagesCount }
            : {}),
          ...(result.message ? { message: result.message } : {}),
          ...(result.error ? { error: result.error } : {}),
        },
        httpStatus,
      );
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : "Erro ao enfileirar edição da prévia.";
      return jsonNoStore({ ok: false, action: "edit", leadId, error: msg }, 500);
    }
  }

  if (action === "rollback") {
    if (typeof body.versionId !== "string" || !VALID_VERSION_ID_RE.test(body.versionId.trim())) {
      return jsonNoStore(
        { ok: false, error: "versionId obrigatório e válido para rollback." },
        400,
      );
    }
    const versionId = body.versionId.trim();

    try {
      const result = await rollbackSitePreviewVersion({
        clientId: auth.ctx.clientId,
        leadId,
        versionId,
      });
      const httpStatus = resolveHttpStatus(result.status, Boolean(result.ok));
      return jsonNoStore(
        {
          ok: Boolean(result.ok),
          action: "rollback",
          leadId,
          ...(result.versionId ? { versionId: result.versionId } : {}),
          ...(result.targetUrl !== undefined ? { targetUrl: result.targetUrl } : {}),
          ...(result.trackedUrl !== undefined ? { trackedUrl: result.trackedUrl } : {}),
          ...(result.qaScore !== undefined ? { qaScore: result.qaScore } : {}),
          ...(result.message ? { message: result.message } : {}),
          ...(result.error ? { error: result.error } : {}),
        },
        httpStatus,
      );
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : "Erro ao restaurar versão da prévia.";
      return jsonNoStore({ ok: false, action: "rollback", leadId, error: msg }, 500);
    }
  }

  return jsonNoStore(
    { ok: false, error: "Ação inválida. Use 'cancel', 'retry', 'edit' ou 'rollback'." },
    400,
  );
}

export async function DELETE(req: NextRequest, context: RouteContext): Promise<NextResponse> {
  const auth = await requireSitesAdmin(req, { mutation: true });
  if (!auth.ok) return auth.response;

  const { leadId: rawLeadId } = await context.params;
  const leadId = parsePositiveLeadId(rawLeadId);
  if (!leadId) {
    return jsonNoStore({ ok: false, error: "Identificador de lead inválido." }, 400);
  }

  let confirmProtected = false;
  const queryConfirm = req.nextUrl.searchParams.get("confirmProtected");
  if (queryConfirm !== null) {
    const normalized = queryConfirm.trim().toLowerCase();
    if (normalized === "true" || normalized === "1") {
      confirmProtected = true;
    } else if (normalized === "false" || normalized === "0" || normalized === "") {
      confirmProtected = false;
    } else {
      return jsonNoStore(
        { ok: false, error: "Parâmetro confirmProtected inválido. Use 'true' ou 'false'." },
        400,
      );
    }
  }

  const rawText = await req.text().catch(() => "");
  if (Buffer.byteLength(rawText, "utf8") > MAX_DELETE_BODY_BYTES) {
    return jsonNoStore({ ok: false, error: "Corpo da requisição excede o limite permitido." }, 413);
  }

  if (rawText.trim()) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawText);
    } catch {
      return jsonNoStore({ ok: false, error: "Corpo JSON inválido." }, 400);
    }
    const obj = asNullableRecord(parsed);
    if (!obj) {
      return jsonNoStore({ ok: false, error: "Corpo deve ser um objeto JSON." }, 400);
    }
    if (obj.confirmProtected !== undefined && obj.confirmProtected !== null) {
      if (typeof obj.confirmProtected !== "boolean") {
        return jsonNoStore({ ok: false, error: "confirmProtected deve ser booleano." }, 400);
      }
      confirmProtected = obj.confirmProtected;
    }
  }

  try {
    const result = await deleteOrClearSitePreview({
      clientId: auth.ctx.clientId,
      leadId,
      confirmProtected,
    });
    const httpStatus = resolveHttpStatus(result.status, Boolean(result.ok));
    return jsonNoStore(
      {
        ok: Boolean(result.ok),
        leadId,
        deletedRow: Boolean(result.deletedRow),
        cleanedExternal: result.cleanedExternal ?? null,
        ...(result.code ? { code: result.code } : {}),
        ...(result.message ? { message: result.message } : {}),
        ...(result.error ? { error: result.error } : {}),
      },
      httpStatus,
    );
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : "Erro ao excluir prévia.";
    return jsonNoStore({ ok: false, leadId, error: msg }, 500);
  }
}
