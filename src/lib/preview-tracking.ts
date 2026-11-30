import crypto from "crypto";
import { supabaseAdmin } from "@/lib/supabase_admin";

export const PREVIEW_TRACK_PREFIX = "preview_track:";
export const PREVIEW_REOPEN_DEBOUNCE_MS = 15 * 60 * 1000;
const MAX_DWELL_MS = 60 * 60 * 1000;

export interface PreviewTrackRecord {
  token: string;
  clientId: string;
  leadId?: number | string | null;
  contactId?: string | null;
  remoteJid: string;
  instanceName?: string | null;
  targetUrl: string;
  leadName?: string | null;
  openCount: number;
  firstOpenedAt: string | null;
  lastOpenedAt: string | null;
  lastNotifiedAt?: string | null;
  dwellMs: number;
  createdAt: string;
}

export interface CreateTrackedPreviewUrlParams {
  clientId: string;
  targetUrl: string;
  remoteJid: string;
  leadId?: number | string | null;
  contactId?: string | null;
  instanceName?: string | null;
  leadName?: string | null;
  baseUrl?: string | null;
  now?: Date;
}

export interface CreateTrackedPreviewUrlResult {
  trackedUrl: string;
  token: string | null;
  tracked: boolean;
  record?: PreviewTrackRecord;
}

export interface RecordPreviewOpenResult {
  ok: boolean;
  reason?: "invalid_token" | "not_found" | "unsafe_url";
  record?: PreviewTrackRecord;
  shouldNotify?: boolean;
  isReopen?: boolean;
}

/**
 * Valida URLs de destino contra open-redirect (aceita apenas http: ou https:).
 */
export function isSafePreviewTargetUrl(raw: string | null | undefined): boolean {
  const value = String(raw || "").trim();
  if (!value) return false;
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return false;
    if (!parsed.hostname) return false;
    return true;
  } catch {
    return false;
  }
}

export function isValidPreviewToken(token: string | null | undefined): boolean {
  const clean = String(token || "").trim();
  return /^[A-Za-z0-9_-]{4,64}$/.test(clean);
}

export function resolvePreviewTrackingBaseUrl(explicitBaseUrl?: string | null): string | null {
  const candidates = [
    explicitBaseUrl,
    process.env.NEXT_PUBLIC_APP_URL,
    process.env.APP_URL,
    process.env.SITE_URL,
    process.env.VERCEL_URL ? `https://${process.env.VERCEL_URL.replace(/^https?:\/\//i, "")}` : null,
  ];

  for (const raw of candidates) {
    const clean = String(raw || "").trim().replace(/\/+$/, "");
    if (!clean) continue;
    if (isSafePreviewTargetUrl(clean)) return clean;
  }
  return null;
}

export function generatePreviewTrackToken(): string {
  return crypto.randomBytes(8).toString("base64url");
}

export async function getPreviewTrackRecord(token: string): Promise<PreviewTrackRecord | null> {
  if (!isValidPreviewToken(token)) return null;
  try {
    const { data, error } = await supabaseAdmin
      .from("app_settings")
      .select("value")
      .eq("key", `${PREVIEW_TRACK_PREFIX}${token}`)
      .maybeSingle();

    if (error || !data?.value) return null;
    const parsed = JSON.parse(String(data.value)) as Partial<PreviewTrackRecord>;
    if (!parsed || typeof parsed !== "object" || !parsed.targetUrl || !parsed.clientId) {
      return null;
    }
    return {
      token: String(parsed.token || token),
      clientId: String(parsed.clientId),
      leadId: parsed.leadId ?? null,
      contactId: parsed.contactId ?? null,
      remoteJid: String(parsed.remoteJid || ""),
      instanceName: parsed.instanceName ?? null,
      targetUrl: String(parsed.targetUrl),
      leadName: parsed.leadName ?? null,
      openCount: Number.isFinite(Number(parsed.openCount)) ? Math.max(0, Number(parsed.openCount)) : 0,
      firstOpenedAt: typeof parsed.firstOpenedAt === "string" ? parsed.firstOpenedAt : null,
      lastOpenedAt: typeof parsed.lastOpenedAt === "string" ? parsed.lastOpenedAt : null,
      lastNotifiedAt: typeof parsed.lastNotifiedAt === "string" ? parsed.lastNotifiedAt : null,
      dwellMs: Number.isFinite(Number(parsed.dwellMs)) ? Math.max(0, Number(parsed.dwellMs)) : 0,
      createdAt: typeof parsed.createdAt === "string" ? parsed.createdAt : new Date().toISOString(),
    };
  } catch {
    return null;
  }
}

async function savePreviewTrackRecord(record: PreviewTrackRecord): Promise<boolean> {
  try {
    const { error } = await supabaseAdmin
      .from("app_settings")
      .upsert(
        {
          key: `${PREVIEW_TRACK_PREFIX}${record.token}`,
          value: JSON.stringify(record),
          updated_at: new Date().toISOString(),
        },
        { onConflict: "key" }
      );
    return !error;
  } catch {
    return false;
  }
}

/**
 * Cria token curto persistido em `app_settings` e retorna `${baseUrl}/p/${token}`.
 * Caso não haja `baseUrl` válida ou falhe ao persistir, faz fallback seguro para `targetUrl`.
 */
export async function createTrackedPreviewUrl(
  params: CreateTrackedPreviewUrlParams
): Promise<CreateTrackedPreviewUrlResult> {
  const targetUrl = String(params.targetUrl || "").trim();
  if (!isSafePreviewTargetUrl(targetUrl)) {
    return { trackedUrl: targetUrl, token: null, tracked: false };
  }

  const baseUrl = resolvePreviewTrackingBaseUrl(params.baseUrl);
  if (!baseUrl) {
    return { trackedUrl: targetUrl, token: null, tracked: false };
  }

  // Evita envelopar duas vezes uma URL que já é /p/<token>
  if (targetUrl.startsWith(`${baseUrl}/p/`)) {
    return { trackedUrl: targetUrl, token: null, tracked: false };
  }

  const token = generatePreviewTrackToken();
  const nowIso = (params.now || new Date()).toISOString();
  const record: PreviewTrackRecord = {
    token,
    clientId: String(params.clientId || "").trim(),
    leadId: params.leadId ?? null,
    contactId: params.contactId ?? null,
    remoteJid: String(params.remoteJid || "").trim(),
    instanceName: params.instanceName ?? null,
    targetUrl,
    leadName: params.leadName ?? null,
    openCount: 0,
    firstOpenedAt: null,
    lastOpenedAt: null,
    lastNotifiedAt: null,
    dwellMs: 0,
    createdAt: nowIso,
  };

  const saved = await savePreviewTrackRecord(record);
  if (!saved) {
    return { trackedUrl: targetUrl, token: null, tracked: false };
  }

  return {
    trackedUrl: `${baseUrl}/p/${token}`,
    token,
    tracked: true,
    record,
  };
}

async function syncTrackingToContactAndLead(
  record: PreviewTrackRecord,
  nowIso: string
): Promise<void> {
  // 1. Fail-open em contacts (colunas opcionais sem exigir migration)
  try {
    const contactPayload = {
      preview_opened_at: record.firstOpenedAt || nowIso,
      preview_open_count: record.openCount,
      updated_at: nowIso,
    };
    if (record.contactId) {
      await supabaseAdmin
        .from("contacts")
        .update(contactPayload)
        .eq("id", record.contactId)
        .eq("client_id", record.clientId);
    } else if (record.remoteJid) {
      await supabaseAdmin
        .from("contacts")
        .update(contactPayload)
        .eq("remote_jid", record.remoteJid)
        .eq("client_id", record.clientId);
    }
  } catch {
    /* fail-open sem migration */
  }

  // 2. Fail-open em leads_extraidos.business_details.preview_tracking
  try {
    let query = supabaseAdmin
      .from("leads_extraidos")
      .select("id, business_details")
      .eq("client_id", record.clientId);

    if (record.leadId !== null && record.leadId !== undefined && String(record.leadId).trim() !== "") {
      query = query.eq("id", record.leadId);
    } else if (record.remoteJid) {
      query = query.eq("remoteJid", record.remoteJid);
    } else {
      return;
    }

    const { data: leadRow } = await query.maybeSingle();
    if (!leadRow?.id) return;

    const currentBd =
      leadRow.business_details &&
      typeof leadRow.business_details === "object" &&
      !Array.isArray(leadRow.business_details)
        ? (leadRow.business_details as Record<string, unknown>)
        : {};

    const nextBd: Record<string, unknown> = {
      ...currentBd,
      preview_tracking: {
        token: record.token,
        openCount: record.openCount,
        firstOpenedAt: record.firstOpenedAt,
        lastOpenedAt: record.lastOpenedAt,
        dwellMs: record.dwellMs,
      },
    };

    await supabaseAdmin
      .from("leads_extraidos")
      .update({ business_details: nextBd, updated_at: nowIso })
      .eq("id", leadRow.id)
      .eq("client_id", record.clientId);
  } catch {
    /* non-fatal */
  }
}

/**
 * Registra abertura de prévia e calcula se deve disparar alerta imediato no WhatsApp do dono
 * (1ª abertura sempre dispara; reaberturas 2ª+ respeitam debounce de 15 min).
 */
export async function recordPreviewOpen(
  token: string,
  nowMs: number = Date.now()
): Promise<RecordPreviewOpenResult> {
  if (!isValidPreviewToken(token)) {
    return { ok: false, reason: "invalid_token" };
  }

  const record = await getPreviewTrackRecord(token);
  if (!record) {
    return { ok: false, reason: "not_found" };
  }

  if (!isSafePreviewTargetUrl(record.targetUrl)) {
    return { ok: false, reason: "unsafe_url" };
  }

  const nowIso = new Date(nowMs).toISOString();
  const prevOpenCount = record.openCount;
  const isReopen = prevOpenCount >= 1;
  const lastNotifiedMs = record.lastNotifiedAt ? Date.parse(record.lastNotifiedAt) : NaN;
  const shouldNotify =
    !isReopen ||
    !Number.isFinite(lastNotifiedMs) ||
    nowMs - lastNotifiedMs >= PREVIEW_REOPEN_DEBOUNCE_MS;

  const updated: PreviewTrackRecord = {
    ...record,
    openCount: prevOpenCount + 1,
    firstOpenedAt: record.firstOpenedAt || nowIso,
    lastOpenedAt: nowIso,
    lastNotifiedAt: shouldNotify ? nowIso : (record.lastNotifiedAt ?? null),
  };

  await savePreviewTrackRecord(updated);
  await syncTrackingToContactAndLead(updated, nowIso);

  return {
    ok: true,
    record: updated,
    shouldNotify,
    isReopen,
  };
}

/**
 * Registra beacon leve de tempo na página (dwellMs) da prévia.
 */
export async function recordPreviewDwell(
  token: string,
  dwellMs: number,
  nowMs: number = Date.now()
): Promise<{ ok: boolean; dwellMs?: number; reason?: string }> {
  if (!isValidPreviewToken(token)) {
    return { ok: false, reason: "invalid_token" };
  }
  const numericDwell = Number(dwellMs);
  if (!Number.isFinite(numericDwell) || numericDwell < 0) {
    return { ok: false, reason: "invalid_dwell" };
  }

  const record = await getPreviewTrackRecord(token);
  if (!record) {
    return { ok: false, reason: "not_found" };
  }

  const clamped = Math.min(MAX_DWELL_MS, Math.round(numericDwell));
  const nextDwell = Math.max(record.dwellMs || 0, clamped);
  const nowIso = new Date(nowMs).toISOString();

  const updated: PreviewTrackRecord = {
    ...record,
    dwellMs: nextDwell,
    lastOpenedAt: record.lastOpenedAt || nowIso,
    firstOpenedAt: record.firstOpenedAt || nowIso,
  };

  await savePreviewTrackRecord(updated);
  await syncTrackingToContactAndLead(updated, nowIso);

  return { ok: true, dwellMs: nextDwell };
}
