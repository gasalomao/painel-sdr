import { NextRequest, NextResponse } from "next/server";
import { supabaseAdmin } from "@/lib/supabase_admin";
import {
  getPreviewTrackRecord,
  isSafePreviewTargetUrl,
} from "@/lib/preview-tracking";
import type {
  PreviewArchiveMetadata,
  PreviewBrandSummary,
  PreviewHistoryEntry,
  PreviewStageEntry,
  PreviewStageKey,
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

type RouteContext = { params: Promise<{ leadId: string }> };

const VALID_STAGE_KEYS = new Set<PreviewStageKey>([
  "maps_photos",
  "brand_palette",
  "opencode",
  "vercel_deploy",
  "qa_audit",
  "whatsapp_delivery",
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

  return jsonNoStore({
    ok: true,
    preview: {
      id: leadId,
      nomeNegocio: nonEmptyString(row.nome_negocio) || `Lead #${leadId}`,
      ramoNegocio: nonEmptyString(row.ramo_negocio),
      endereco: nonEmptyString(row.endereco) || null,
      mapsUrl: nonEmptyString(row.maps_url) || null,
      previaStatus: nonEmptyString(row.previa_status) || null,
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
      error: nonEmptyString(row.previa_error) || nonEmptyString(job.last_error) || null,
    },
  });
}
