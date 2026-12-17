import crypto from "crypto";
import { supabaseAdmin } from "@/lib/supabase_admin";
import { isPrivateOrLocalUrl } from "@/lib/url-guard";
import { getVerifiedPreviewDomainOriginForClient } from "@/lib/preview-domains";

export const PREVIEW_TRACK_PREFIX = "preview_track:";
export const PREVIEW_KIT_CONFIG_PREFIX = "preview_kit_config:";
export const PREVIEW_REOPEN_DEBOUNCE_MS = 15 * 60 * 1000;
const MAX_DWELL_MS = 60 * 60 * 1000;

export type PreviewTtlHours = 24 | 72 | 168 | null;

export interface PreviewKitConfig {
  customBaseUrl: string | null;
  defaultTtlHours: PreviewTtlHours;
  watermarkEnabled: boolean;
  watermarkText: string;
  primeTimeSlots: string[];
  reactivationPhone?: string | null;
}

export const DEFAULT_PREVIEW_KIT_CONFIG: PreviewKitConfig = {
  customBaseUrl: null,
  defaultTtlHours: 72,
  watermarkEnabled: true,
  watermarkText: "PRÉVIA EXCLUSIVA — EM APROVAÇÃO",
  primeTimeSlots: ["08:45", "13:00", "18:00"],
  reactivationPhone: null,
};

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
  expiresAt?: string | null;
  watermarkEnabled?: boolean;
  watermarkText?: string | null;
  reactivationPhone?: string | null;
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
  ttlHours?: PreviewTtlHours;
  watermarkEnabled?: boolean;
  watermarkText?: string | null;
  reactivationPhone?: string | null;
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
  reason?: "invalid_token" | "not_found" | "unsafe_url" | "expired";
  record?: PreviewTrackRecord;
  shouldNotify?: boolean;
  isReopen?: boolean;
}

export interface UpdateTrackedPreviewTargetParams {
  token: string;
  clientId: string;
  newTargetUrl: string;
  refreshTtl?: boolean;
  now?: Date;
}

export interface UpdateTrackedPreviewTargetResult {
  ok: boolean;
  record?: PreviewTrackRecord;
  error?: string;
}

const DEFAULT_PREVIEW_TTL_MS = 72 * 60 * 60 * 1000;

/**
 * Valida URLs de destino contra open-redirect e SSRF (aceita apenas http/https públicos).
 */
export function isSafePreviewTargetUrl(raw: string | null | undefined): boolean {
  const value = String(raw || "").trim();
  if (!value) return false;
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return false;
    if (!parsed.hostname) return false;
    if (isPrivateOrLocalUrl(parsed.toString())) return false;
    return true;
  } catch {
    return false;
  }
}

export function isValidPreviewToken(token: string | null | undefined): boolean {
  const clean = String(token || "").trim();
  return /^[A-Za-z0-9_-]{4,80}$/.test(clean);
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

function normalizeTtlHours(raw: unknown): PreviewTtlHours {
  if (raw === null || raw === "" || raw === "null" || raw === 0 || raw === "0") return null;
  const n = Number(raw);
  if (n === 24 || n === 72 || n === 168) return n;
  return DEFAULT_PREVIEW_KIT_CONFIG.defaultTtlHours;
}

function normalizePrimeTimeSlots(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [...DEFAULT_PREVIEW_KIT_CONFIG.primeTimeSlots];
  const valid = raw
    .map((item) => String(item || "").trim())
    .filter((slot) => /^([01]\d|2[0-3]):[0-5]\d$/.test(slot));
  return valid.length > 0 ? valid.slice(0, 6) : [...DEFAULT_PREVIEW_KIT_CONFIG.primeTimeSlots];
}

async function getStoredPreviewKitConfig(clientId: string): Promise<PreviewKitConfig | null> {
  const cleanClient = String(clientId || "").trim();
  if (!cleanClient) return null;
  try {
    const { data, error } = await supabaseAdmin
      .from("app_settings")
      .select("value")
      .eq("key", `${PREVIEW_KIT_CONFIG_PREFIX}${cleanClient}`)
      .maybeSingle();
    if (error || !data?.value) return null;
    const parsed = JSON.parse(String(data.value)) as Partial<PreviewKitConfig>;
    if (!parsed || typeof parsed !== "object") return null;
    const customBase =
      typeof parsed.customBaseUrl === "string" && isSafePreviewTargetUrl(parsed.customBaseUrl)
        ? parsed.customBaseUrl.trim().replace(/\/+$/, "")
        : null;
    return {
      customBaseUrl: customBase,
      defaultTtlHours: parsed.defaultTtlHours === undefined ? DEFAULT_PREVIEW_KIT_CONFIG.defaultTtlHours : normalizeTtlHours(parsed.defaultTtlHours),
      watermarkEnabled: parsed.watermarkEnabled !== undefined ? Boolean(parsed.watermarkEnabled) : DEFAULT_PREVIEW_KIT_CONFIG.watermarkEnabled,
      watermarkText:
        typeof parsed.watermarkText === "string" && parsed.watermarkText.trim()
          ? parsed.watermarkText.trim().slice(0, 120)
          : DEFAULT_PREVIEW_KIT_CONFIG.watermarkText,
      primeTimeSlots: normalizePrimeTimeSlots(parsed.primeTimeSlots),
      reactivationPhone:
        typeof parsed.reactivationPhone === "string" && parsed.reactivationPhone.trim()
          ? parsed.reactivationPhone.trim()
          : null,
    };
  } catch {
    return null;
  }
}

export async function getPreviewKitConfig(clientId: string): Promise<PreviewKitConfig> {
  const stored = await getStoredPreviewKitConfig(clientId);
  return stored || { ...DEFAULT_PREVIEW_KIT_CONFIG, primeTimeSlots: [...DEFAULT_PREVIEW_KIT_CONFIG.primeTimeSlots] };
}

export async function savePreviewKitConfig(
  clientId: string,
  patch: Partial<PreviewKitConfig>
): Promise<{ ok: boolean; config: PreviewKitConfig; error?: string }> {
  const cleanClient = String(clientId || "").trim();
  if (!cleanClient) {
    return { ok: false, config: { ...DEFAULT_PREVIEW_KIT_CONFIG }, error: "clientId obrigatório." };
  }
  const current = await getPreviewKitConfig(cleanClient);
  const rawBase = patch.customBaseUrl !== undefined ? patch.customBaseUrl : current.customBaseUrl;
  const trimmedBase = typeof rawBase === "string" ? rawBase.trim().replace(/\/+$/, "") : "";
  if (trimmedBase && !isSafePreviewTargetUrl(trimmedBase)) {
    return { ok: false, config: current, error: "Domínio próprio inválido. Use https://seu-dominio.com.br." };
  }

  const next: PreviewKitConfig = {
    customBaseUrl: trimmedBase || null,
    defaultTtlHours:
      patch.defaultTtlHours !== undefined ? normalizeTtlHours(patch.defaultTtlHours) : current.defaultTtlHours,
    watermarkEnabled:
      patch.watermarkEnabled !== undefined ? Boolean(patch.watermarkEnabled) : current.watermarkEnabled,
    watermarkText:
      typeof patch.watermarkText === "string" && patch.watermarkText.trim()
        ? patch.watermarkText.trim().slice(0, 120)
        : current.watermarkText,
    primeTimeSlots:
      patch.primeTimeSlots !== undefined ? normalizePrimeTimeSlots(patch.primeTimeSlots) : current.primeTimeSlots,
    reactivationPhone:
      patch.reactivationPhone !== undefined
        ? (typeof patch.reactivationPhone === "string" && patch.reactivationPhone.trim()
            ? patch.reactivationPhone.trim()
            : null)
        : (current.reactivationPhone ?? null),
  };

  try {
    const { error } = await supabaseAdmin
      .from("app_settings")
      .upsert(
        {
          key: `${PREVIEW_KIT_CONFIG_PREFIX}${cleanClient}`,
          value: JSON.stringify(next),
          updated_at: new Date().toISOString(),
        },
        { onConflict: "key" }
      );
    if (error) return { ok: false, config: current, error: error.message };
    return { ok: true, config: next };
  } catch (err: unknown) {
    return { ok: false, config: current, error: err instanceof Error ? err.message : "Erro ao salvar configuração." };
  }
}

export function slugifyCompanyForPreviewToken(companyName: string | null | undefined): string {
  const clean = String(companyName || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32)
    .replace(/-+$/g, "");
  return clean;
}

export function generatePreviewTrackToken(companyName?: string | null): string {
  const suffix = crypto.randomBytes(16).toString("base64url");
  const slug = slugifyCompanyForPreviewToken(companyName);
  if (slug.length >= 2) {
    return `${slug}-${suffix}`;
  }
  return suffix;
}

export function isPreviewExpired(record: Pick<PreviewTrackRecord, "expiresAt">, nowMs = Date.now()): boolean {
  if (!record.expiresAt) return false;
  const expiresMs = Date.parse(record.expiresAt);
  return Number.isFinite(expiresMs) && expiresMs < nowMs;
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
      expiresAt: typeof parsed.expiresAt === "string" ? parsed.expiresAt : null,
      watermarkEnabled: typeof parsed.watermarkEnabled === "boolean" ? parsed.watermarkEnabled : undefined,
      watermarkText: typeof parsed.watermarkText === "string" ? parsed.watermarkText : null,
      reactivationPhone: typeof parsed.reactivationPhone === "string" ? parsed.reactivationPhone : null,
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

  const [storedKit, verifiedDomainOrigin] = await Promise.all([
    getStoredPreviewKitConfig(params.clientId),
    getVerifiedPreviewDomainOriginForClient(params.clientId),
  ]);
  const baseUrl = resolvePreviewTrackingBaseUrl(
    params.baseUrl || verifiedDomainOrigin || storedKit?.customBaseUrl || null
  );
  if (!baseUrl) {
    return { trackedUrl: targetUrl, token: null, tracked: false };
  }

  // Evita envelopar duas vezes uma URL que já é /p/<token>
  if (targetUrl.startsWith(`${baseUrl}/p/`)) {
    return { trackedUrl: targetUrl, token: null, tracked: false };
  }

  const nowDate = params.now || new Date();
  const nowIso = nowDate.toISOString();
  const effectiveTtl =
    params.ttlHours !== undefined
      ? params.ttlHours
      : storedKit
        ? storedKit.defaultTtlHours
        : null;
  const expiresAt =
    effectiveTtl !== null && Number.isFinite(Number(effectiveTtl)) && Number(effectiveTtl) > 0
      ? new Date(nowDate.getTime() + Number(effectiveTtl) * 60 * 60 * 1000).toISOString()
      : null;

  const watermarkEnabled =
    params.watermarkEnabled !== undefined
      ? Boolean(params.watermarkEnabled)
      : storedKit
        ? Boolean(storedKit.watermarkEnabled)
        : false;
  const watermarkText =
    params.watermarkText !== undefined
      ? params.watermarkText
      : storedKit?.watermarkText || DEFAULT_PREVIEW_KIT_CONFIG.watermarkText;
  const reactivationPhone =
    params.reactivationPhone !== undefined
      ? params.reactivationPhone
      : (storedKit?.reactivationPhone ?? null);

  const token = generatePreviewTrackToken(params.leadName);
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
    expiresAt,
    watermarkEnabled,
    watermarkText,
    reactivationPhone,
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
        open_count: record.openCount,
        firstOpenedAt: record.firstOpenedAt,
        first_opened_at: record.firstOpenedAt,
        lastOpenedAt: record.lastOpenedAt,
        last_opened_at: record.lastOpenedAt,
        dwellMs: record.dwellMs,
        dwell_ms: record.dwellMs,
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

  if (isPreviewExpired(record, nowMs)) {
    return { ok: false, reason: "expired", record };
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

/**
 * Atualiza a URL de destino de um link rastreado `/p/<token>` mantendo token,
 * métricas (`openCount`, `firstOpenedAt`, `lastOpenedAt`, `lastNotifiedAt`, `dwellMs`)
 * e demais campos intactos, com validação estrita multi-tenant e anti-SSRF.
 */
export async function updateTrackedPreviewTarget(
  params: UpdateTrackedPreviewTargetParams
): Promise<UpdateTrackedPreviewTargetResult> {
  const cleanToken = String(params.token || "").trim();
  if (!isValidPreviewToken(cleanToken)) {
    return { ok: false, error: "Token de prévia inválido." };
  }

  const cleanClientId = String(params.clientId || "").trim();
  if (!cleanClientId) {
    return { ok: false, error: "clientId obrigatório para atualizar link rastreado." };
  }

  const cleanTargetUrl = String(params.newTargetUrl || "").trim();
  if (!isSafePreviewTargetUrl(cleanTargetUrl)) {
    return {
      ok: false,
      error: "URL de destino inválida ou bloqueada por política de segurança.",
    };
  }

  const record = await getPreviewTrackRecord(cleanToken);
  if (!record || record.clientId !== cleanClientId) {
    return {
      ok: false,
      error: "Link rastreado não encontrado para este tenant.",
    };
  }

  const nowDate = params.now ?? new Date();
  let nextExpiresAt: string | null = record.expiresAt ?? null;

  if (params.refreshTtl !== false && record.expiresAt) {
    const existingExpiresMs = Date.parse(record.expiresAt);
    if (Number.isFinite(existingExpiresMs)) {
      const createdMs = Date.parse(record.createdAt);
      const originalTtlMs =
        Number.isFinite(createdMs) && existingExpiresMs > createdMs
          ? existingExpiresMs - createdMs
          : DEFAULT_PREVIEW_TTL_MS;
      const extendedMs = nowDate.getTime() + originalTtlMs;
      nextExpiresAt = new Date(Math.max(existingExpiresMs, extendedMs)).toISOString();
    }
  }

  const updated: PreviewTrackRecord = {
    ...record,
    targetUrl: cleanTargetUrl,
    expiresAt: nextExpiresAt,
  };

  const saved = await savePreviewTrackRecord(updated);
  if (!saved) {
    return {
      ok: false,
      error: "Falha ao persistir atualização do link rastreado.",
    };
  }

  return { ok: true, record: updated };
}
