import { supabaseAdmin } from "@/lib/supabase_admin";
import * as channel from "@/lib/channel";
import { isInstagramProvider } from "@/lib/providers/types";
import { isInstagramJid } from "@/lib/jid-utils";
import { withSessionLock } from "@/lib/session-lock";
import { registerAiSend, registerPendingAutomatedSend } from "@/lib/manual-send-registry";
import { findOrCreateContactSession, persistOutgoingMessage } from "@/lib/campaign-worker";
import { createTrackedPreviewUrl } from "@/lib/preview-tracking";
import { getPostPreviewFollowupSteps, POST_PREVIEW_FOLLOWUP_PRESET } from "@/lib/mentor-presets";
import {
  canDispatchOnInstance,
  recordMessageAck,
  reserveOutboundSlot,
  type ReserveSlotResult,
} from "@/lib/warmup/chip-reputation-governor";
import { loadMetaChipStateMap } from "@/lib/warmup/meta-trust-engine";

export function computePreviewBatchPacingDelayMs(): number {
  return 4000 + Math.floor(Math.random() * 3501);
}

async function isPreviewInstanceGovernedByMeta(
  clientId: string,
  instanceName: string
): Promise<boolean> {
  if (!clientId || !instanceName) return false;
  try {
    const metaMap = await loadMetaChipStateMap(clientId).catch(() => null);
    if (metaMap && metaMap[instanceName]) return true;
  } catch {}
  try {
    const { data } = await supabaseAdmin
      .from("whatsapp_warmup_configs")
      .select("instance_name")
      .eq("client_id", clientId)
      .eq("instance_name", instanceName)
      .maybeSingle();
    const row = Array.isArray(data) ? data[0] : data;
    return Boolean((row as { instance_name?: string | null } | null)?.instance_name);
  } catch {
    return false;
  }
}

export type NaturalDeliverySlot =
  | "now"
  | "plus_3h"
  | "evening_18h"
  | "next_morning_09h"
  | "prime_0845"
  | "prime_1300"
  | "prime_1800"
  | "custom";

export interface PrimeTimeDeliverySlotSpec {
  slot: "prime_0845" | "prime_1300" | "prime_1800";
  time: "08:45" | "13:00" | "18:00";
  label: string;
  description: string;
}

export const PRIME_TIME_DELIVERY_SLOTS: readonly PrimeTimeDeliverySlotSpec[] = [
  {
    slot: "prime_0845",
    time: "08:45",
    label: "Manhã Nobre (08h45)",
    description: "Antes do pico de atendimentos — maior abertura no celular.",
  },
  {
    slot: "prime_1300",
    time: "13:00",
    label: "Almoço Nobre (13h00)",
    description: "Pausa do almoço — dono verifica WhatsApp com calma.",
  },
  {
    slot: "prime_1800",
    time: "18:00",
    label: "Fim de Tarde Nobre (18h00)",
    description: "Fechamento do expediente — ideal para ver o vídeo da prévia.",
  },
];

export type PreviewDeliveryTiming = "immediate" | "same_day_afternoon" | "next_day" | "d_plus_2";

export type PreviewDeliveryMode = "direct_link" | "ping_confirm";

export interface PreviewPreferredSlotsOptions {
  afternoonWindowMinutes?: [number, number];
  morningWindowMinutes?: [number, number];
  jitterMinutes?: number;
  deterministicJitterMinutes?: number;
  preferredTimes?: string[];
}

export interface PreviewDeliveryScheduleResult {
  scheduledFor: Date;
  scheduledForIso: string;
  timing: PreviewDeliveryTiming;
  deliverySlot: NaturalDeliverySlot;
  windowLabel: string;
}

export interface ScheduledPreviewDelivery {
  id: string;
  client_id: string;
  contact_id?: string | null;
  campaign_id?: string | null;
  remote_jid: string;
  instance_name: string;
  company_name?: string | null;
  preview_url: string;
  message_text: string;
  delivery_slot: NaturalDeliverySlot;
  delivery_mode?: PreviewDeliveryMode | null;
  keep_ai_active?: boolean | null;
  scheduled_for: string;
  status: "pending" | "processing" | "sent" | "cancelled" | "failed";
  sent_at?: string | null;
  last_error?: string | null;
  created_by?: string | null;
  created_at?: string;
  updated_at?: string;
}

const SETTINGS_QUEUE_PREFIX = "scheduled_preview_deliveries_";
const STALE_PROCESSING_TIMEOUT_MS = 10 * 60 * 1000;
const MAX_REAPER_ATTEMPTS = 3;

function getSaoPauloParts(date: Date): {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  weekday: number;
} {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Sao_Paulo",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    weekday: "short",
    hour12: false,
  }).formatToParts(date);
  const pick = (type: string) => Number(parts.find((p) => p.type === type)?.value || 0);
  const wdMap: Record<string, number> = {
    sun: 0,
    mon: 1,
    tue: 2,
    wed: 3,
    thu: 4,
    fri: 5,
    sat: 6,
  };
  const wdStr = (parts.find((p) => p.type === "weekday")?.value || "mon").toLowerCase();
  return {
    year: pick("year"),
    month: pick("month"),
    day: pick("day"),
    hour: pick("hour") % 24,
    minute: pick("minute"),
    weekday: wdMap[wdStr] ?? 1,
  };
}

function makeSaoPauloDate(year: number, month: number, day: number, hour: number, minute = 0): Date {
  // America/Sao_Paulo é UTC-03:00 fixo (sem horário de verão desde 2019)
  const utcMs = Date.UTC(year, month - 1, day, hour + 3, minute, 0, 0);
  return new Date(utcMs);
}

function addBusinessDaysBrt(
  year: number,
  month: number,
  day: number,
  businessDaysToAdd: number,
): { year: number; month: number; day: number } {
  const cursor = new Date(Date.UTC(year, month - 1, day));
  let remaining = Math.max(0, businessDaysToAdd);
  while (remaining > 0) {
    cursor.setUTCDate(cursor.getUTCDate() + 1);
    const wd = cursor.getUTCDay();
    if (wd !== 0 && wd !== 6) {
      remaining -= 1;
    }
  }
  return {
    year: cursor.getUTCFullYear(),
    month: cursor.getUTCMonth() + 1,
    day: cursor.getUTCDate(),
  };
}

function resolveJitterMinutes(opts?: PreviewPreferredSlotsOptions): number {
  const maxJitter = Math.max(0, Math.min(30, opts?.jitterMinutes ?? 15));
  if (typeof opts?.deterministicJitterMinutes === "number" && Number.isFinite(opts.deterministicJitterMinutes)) {
    return Math.max(-maxJitter, Math.min(maxJitter, Math.round(opts.deterministicJitterMinutes)));
  }
  if (maxJitter === 0) return 0;
  return Math.floor(Math.random() * (maxJitter * 2 + 1)) - maxJitter;
}

function pickMinuteInWindow(
  minStart: number,
  minEnd: number,
  jitterMinutes: number,
  deterministicMidpoint = false,
): { hour: number; minute: number } {
  const span = Math.max(0, minEnd - minStart);
  const baseMin = deterministicMidpoint
    ? minStart + Math.floor(span / 2)
    : minStart + Math.floor(Math.random() * (span + 1));
  const totalMin = Math.max(8 * 60, Math.min(20 * 60, baseMin + jitterMinutes));
  return {
    hour: Math.floor(totalMin / 60),
    minute: totalMin % 60,
  };
}

function parsePreferredSlotsInput(
  preferredSlots?: string[] | PreviewPreferredSlotsOptions | null,
): PreviewPreferredSlotsOptions {
  if (!preferredSlots) return {};
  if (Array.isArray(preferredSlots)) {
    return {
      preferredTimes: preferredSlots.filter(
        (s): s is string => typeof s === "string" && /^\d{1,2}:\d{2}$/.test(s.trim()),
      ),
    };
  }
  return preferredSlots;
}

/**
 * Calcula a data/hora ideal de entrega da prévia conforme `site_preview_delivery_timing`:
 * - `"immediate"`: imediato em horário comercial (08h–20h BRT, seg–sáb); fora do horário, próximo dia útil 09h30–11h00 BRT
 * - `"same_day_afternoon"` (default): se aceito antes das 12h BRT em dia útil -> hoje 15h00–17h30 BRT (±15 min); após 12h BRT ou fim de semana -> próximo dia útil 09h30–11h00 BRT (±15 min)
 * - `"next_day"`: próximo dia útil 09h30–11h00 BRT (±15 min)
 * - `"d_plus_2"`: 2 dias úteis à frente 09h30–11h00 BRT (±15 min)
 */
export function calculatePreviewDeliverySchedule(
  timing?: PreviewDeliveryTiming | string | null,
  nowInput: Date | string | number = new Date(),
  preferredSlots?: string[] | PreviewPreferredSlotsOptions | null,
): PreviewDeliveryScheduleResult {
  const normalizedTiming: PreviewDeliveryTiming =
    timing === "immediate" || timing === "next_day" || timing === "d_plus_2" || timing === "same_day_afternoon"
      ? timing
      : "same_day_afternoon";
  const now = nowInput instanceof Date ? new Date(nowInput.getTime()) : new Date(nowInput);
  const safeNow = Number.isFinite(now.getTime()) ? now : new Date();
  const sp = getSaoPauloParts(safeNow);
  const opts = parsePreferredSlotsInput(preferredSlots);
  const hasDeterministicJitter = typeof opts.deterministicJitterMinutes === "number";
  const jitter = resolveJitterMinutes(opts);

  const afternoonWindow = opts.afternoonWindowMinutes ?? [15 * 60, 17 * 60 + 30];
  const morningWindow = opts.morningWindowMinutes ?? [9 * 60 + 30, 11 * 60];

  const parsePreferredTimeMinutes = (preferAfternoon: boolean): [number, number] | null => {
    const times = opts.preferredTimes;
    if (!times || times.length === 0) return null;
    const parsed = times
      .map((t) => {
        const m = t.trim().match(/^([01]?\d|2[0-3]):([0-5]\d)$/);
        return m ? Number(m[1]) * 60 + Number(m[2]) : null;
      })
      .filter((v): v is number => v !== null);
    if (parsed.length === 0) return null;
    const filtered = preferAfternoon
      ? parsed.filter((m) => m >= 12 * 60)
      : parsed.filter((m) => m < 12 * 60);
    const chosen = filtered.length > 0 ? filtered[0] : parsed[0];
    return [chosen, chosen];
  };

  if (normalizedTiming === "immediate") {
    const isCommercialHour = sp.weekday !== 0 && sp.hour >= 8 && sp.hour < 20;
    if (isCommercialHour) {
      return {
        scheduledFor: safeNow,
        scheduledForIso: safeNow.toISOString(),
        timing: "immediate",
        deliverySlot: "now",
        windowLabel: "imediato_horario_comercial",
      };
    }
    const nextBiz = addBusinessDaysBrt(sp.year, sp.month, sp.day, 1);
    const pref = parsePreferredTimeMinutes(false) ?? morningWindow;
    const hm = pickMinuteInWindow(pref[0], pref[1], jitter, hasDeterministicJitter);
    const target = makeSaoPauloDate(nextBiz.year, nextBiz.month, nextBiz.day, hm.hour, hm.minute);
    return {
      scheduledFor: target,
      scheduledForIso: target.toISOString(),
      timing: "immediate",
      deliverySlot: "next_morning_09h",
      windowLabel: "proximo_dia_util_09h30_11h00",
    };
  }

  if (normalizedTiming === "same_day_afternoon") {
    const isBusinessDay = sp.weekday !== 0 && sp.weekday !== 6;
    if (isBusinessDay && sp.hour < 12) {
      const pref = parsePreferredTimeMinutes(true) ?? afternoonWindow;
      const hm = pickMinuteInWindow(pref[0], pref[1], jitter, hasDeterministicJitter);
      const target = makeSaoPauloDate(sp.year, sp.month, sp.day, hm.hour, hm.minute);
      return {
        scheduledFor: target,
        scheduledForIso: target.toISOString(),
        timing: "same_day_afternoon",
        deliverySlot: "custom",
        windowLabel: "hoje_tarde_15h00_17h30",
      };
    }
    const nextBiz = addBusinessDaysBrt(sp.year, sp.month, sp.day, 1);
    const pref = parsePreferredTimeMinutes(false) ?? morningWindow;
    const hm = pickMinuteInWindow(pref[0], pref[1], jitter, hasDeterministicJitter);
    const target = makeSaoPauloDate(nextBiz.year, nextBiz.month, nextBiz.day, hm.hour, hm.minute);
    return {
      scheduledFor: target,
      scheduledForIso: target.toISOString(),
      timing: "same_day_afternoon",
      deliverySlot: "next_morning_09h",
      windowLabel: "proximo_dia_util_09h30_11h00",
    };
  }

  const businessDaysOffset = normalizedTiming === "d_plus_2" ? 2 : 1;
  const targetDay = addBusinessDaysBrt(sp.year, sp.month, sp.day, businessDaysOffset);
  const pref = parsePreferredTimeMinutes(false) ?? morningWindow;
  const hm = pickMinuteInWindow(pref[0], pref[1], jitter, hasDeterministicJitter);
  const target = makeSaoPauloDate(targetDay.year, targetDay.month, targetDay.day, hm.hour, hm.minute);
  return {
    scheduledFor: target,
    scheduledForIso: target.toISOString(),
    timing: normalizedTiming,
    deliverySlot: businessDaysOffset === 1 ? "next_morning_09h" : "custom",
    windowLabel: businessDaysOffset === 2 ? "d_plus_2_09h30_11h00" : "proximo_dia_util_09h30_11h00",
  };
}

/**
 * Calcula o próximo horário nobre do vídeo no fuso America/Sao_Paulo (`08:45`, `13:00`, `18:00` ou `HH:MM`).
 * Se o horário de hoje já passou (ou está a menos de 5 min), agenda para o mesmo horário amanhã.
 */
export function computePrimeTimeDeliveryDate(
  slotOrTime: "prime_0845" | "prime_1300" | "prime_1800" | string,
  now: Date = new Date()
): Date {
  const slotMap: Record<string, [number, number]> = {
    prime_0845: [8, 45],
    prime_1300: [13, 0],
    prime_1800: [18, 0],
  };
  let hour = 18;
  let minute = 0;

  if (slotMap[slotOrTime]) {
    [hour, minute] = slotMap[slotOrTime];
  } else {
    const match = String(slotOrTime || "").trim().match(/^([01]\d|2[0-3]):([0-5]\d)$/);
    if (match) {
      hour = Number(match[1]);
      minute = Number(match[2]);
    }
  }

  const sp = getSaoPauloParts(now);
  const candidate = makeSaoPauloDate(sp.year, sp.month, sp.day, hour, minute);
  if (candidate.getTime() > now.getTime() + 5 * 60 * 1000) {
    return candidate;
  }
  const tomorrow = new Date(Date.UTC(sp.year, sp.month - 1, sp.day + 1));
  return makeSaoPauloDate(
    tomorrow.getUTCFullYear(),
    tomorrow.getUTCMonth() + 1,
    tomorrow.getUTCDate(),
    hour,
    minute
  );
}

/**
 * Calcula a data/hora natural de envio da prévia no fuso America/Sao_Paulo:
 * - `now`: envia imediatamente no próximo tick
 * - `plus_3h`: +3 horas (se cair após 21h SP, avança para 09h15 do próximo dia)
 * - `evening_18h`: hoje às 18h15 SP (se já passou 18h15, amanhã às 18h15)
 * - `next_morning_09h`: amanhã às 09h15 SP (ou hoje se ainda antes das 09h)
 * - `prime_0845` | `prime_1300` | `prime_1800`: horários nobres do vídeo (08:45, 13:00, 18:00 BRT)
 */
export function computeNaturalDeliveryDate(
  slot: NaturalDeliverySlot,
  now: Date = new Date(),
  customIso?: string | null
): Date {
  if (slot === "now") return now;
  if (slot === "prime_0845" || slot === "prime_1300" || slot === "prime_1800") {
    return computePrimeTimeDeliveryDate(slot, now);
  }
  if (slot === "custom" && customIso) {
    const parsed = new Date(customIso);
    if (Number.isFinite(parsed.getTime())) return parsed;
  }

  const sp = getSaoPauloParts(now);

  if (slot === "plus_3h") {
    const target = new Date(now.getTime() + 3 * 60 * 60 * 1000);
    const spTarget = getSaoPauloParts(target);
    if (spTarget.hour >= 21 || spTarget.hour < 8) {
      const nextDay = new Date(Date.UTC(spTarget.year, spTarget.month - 1, spTarget.day + (spTarget.hour >= 21 ? 1 : 0)));
      return makeSaoPauloDate(
        nextDay.getUTCFullYear(),
        nextDay.getUTCMonth() + 1,
        nextDay.getUTCDate(),
        9,
        15
      );
    }
    return target;
  }

  if (slot === "evening_18h") {
    const candidate = makeSaoPauloDate(sp.year, sp.month, sp.day, 18, 15);
    if (candidate.getTime() > now.getTime() + 5 * 60 * 1000) return candidate;
    const tomorrow = new Date(Date.UTC(sp.year, sp.month - 1, sp.day + 1));
    return makeSaoPauloDate(tomorrow.getUTCFullYear(), tomorrow.getUTCMonth() + 1, tomorrow.getUTCDate(), 18, 15);
  }

  // next_morning_09h
  const todayMorning = makeSaoPauloDate(sp.year, sp.month, sp.day, 9, 15);
  if (todayMorning.getTime() > now.getTime() + 5 * 60 * 1000) return todayMorning;
  const tomorrow = new Date(Date.UTC(sp.year, sp.month - 1, sp.day + 1));
  return makeSaoPauloDate(tomorrow.getUTCFullYear(), tomorrow.getUTCMonth() + 1, tomorrow.getUTCDate(), 9, 15);
}

export function buildDefaultPreviewDeliveryMessage(companyName: string | null | undefined, previewUrl: string): string {
  const cleanCompany = String(companyName || "").trim();
  const intro = cleanCompany
    ? `Oi! Finalizei a prévia personalizada do site da *${cleanCompany}* conforme combinamos.`
    : `Oi! Finalizei a prévia personalizada do seu site conforme combinamos.`;
  return `${intro}\n\nVocê pode abrir e testar no celular por este link:\n${previewUrl}\n\nMe conta o que achou do visual e da estrutura!`;
}

async function readFallbackQueue(clientId: string): Promise<ScheduledPreviewDelivery[]> {
  try {
    const { data } = await supabaseAdmin
      .from("app_settings")
      .select("value")
      .eq("key", `${SETTINGS_QUEUE_PREFIX}${clientId}`)
      .maybeSingle();
    if (!data?.value) return [];
    const parsed = JSON.parse(String(data.value));
    return Array.isArray(parsed) ? (parsed as ScheduledPreviewDelivery[]) : [];
  } catch {
    return [];
  }
}

async function writeFallbackQueue(clientId: string, items: ScheduledPreviewDelivery[]): Promise<void> {
  try {
    await supabaseAdmin
      .from("app_settings")
      .upsert(
        {
          key: `${SETTINGS_QUEUE_PREFIX}${clientId}`,
          value: JSON.stringify(items.slice(-200)),
          updated_at: new Date().toISOString(),
        },
        { onConflict: "key" }
      );
  } catch { /* ignore */ }
}

export async function enqueueScheduledPreviewDelivery(params: {
  clientId: string;
  contactId?: string | null;
  campaignId?: string | null;
  remoteJid: string;
  instanceName: string;
  companyName?: string | null;
  previewUrl: string;
  messageText?: string | null;
  deliverySlot?: NaturalDeliverySlot;
  deliveryTiming?: PreviewDeliveryTiming | null;
  deliveryMode?: PreviewDeliveryMode | null;
  keepAiActive?: boolean | null;
  scheduledFor?: string | null;
  createdBy?: string | null;
  now?: Date;
}): Promise<{ ok: boolean; delivery?: ScheduledPreviewDelivery; error?: string }> {
  const clientId = String(params.clientId || "").trim();
  const remoteJid = String(params.remoteJid || "").trim();
  const instanceName = String(params.instanceName || "").trim();
  const previewUrl = String(params.previewUrl || "").trim();
  if (!clientId || !remoteJid || !instanceName || !previewUrl) {
    return { ok: false, error: "client_id, remote_jid, instance_name e preview_url são obrigatórios." };
  }

  const nowDate = params.now || new Date();
  let slot: NaturalDeliverySlot = params.deliverySlot || "now";
  let scheduledDate: Date;
  if (!params.deliverySlot && !params.scheduledFor && params.deliveryTiming) {
    const calc = calculatePreviewDeliverySchedule(params.deliveryTiming, nowDate);
    slot = calc.deliverySlot;
    scheduledDate = calc.scheduledFor;
  } else {
    scheduledDate = computeNaturalDeliveryDate(slot, nowDate, params.scheduledFor);
  }
  const messageText = String(params.messageText || "").trim() || buildDefaultPreviewDeliveryMessage(params.companyName, previewUrl);
  const nowIso = nowDate.toISOString();

  const rowPayload = {
    client_id: clientId,
    contact_id: params.contactId ?? null,
    campaign_id: params.campaignId ?? null,
    remote_jid: remoteJid,
    instance_name: instanceName,
    company_name: params.companyName ?? null,
    preview_url: previewUrl,
    message_text: messageText,
    delivery_slot: slot,
    scheduled_for: scheduledDate.toISOString(),
    status: "pending" as const,
    created_by: params.createdBy ?? null,
    updated_at: nowIso,
  };

  try {
    const { data, error } = await supabaseAdmin
      .from("scheduled_preview_deliveries")
      .insert(rowPayload)
      .select("*")
      .single();

    if (!error && data) {
      return { ok: true, delivery: data as ScheduledPreviewDelivery };
    }
  } catch { /* fallback below */ }

  const fallbackItem: ScheduledPreviewDelivery = {
    id: `prev-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`,
    ...rowPayload,
    ...(params.deliveryMode ? { delivery_mode: params.deliveryMode } : {}),
    ...(typeof params.keepAiActive === "boolean" ? { keep_ai_active: params.keepAiActive } : {}),
    created_at: nowIso,
  };
  const existing = await readFallbackQueue(clientId);
  existing.push(fallbackItem);
  await writeFallbackQueue(clientId, existing);
  return { ok: true, delivery: fallbackItem };
}

export async function listScheduledPreviewDeliveries(
  clientId: string,
  status?: string | null
): Promise<ScheduledPreviewDelivery[]> {
  try {
    let q = supabaseAdmin
      .from("scheduled_preview_deliveries")
      .select("*")
      .eq("client_id", clientId)
      .order("scheduled_for", { ascending: true })
      .limit(100);
    if (status) q = q.eq("status", status);
    const { data, error } = await q;
    if (!error && Array.isArray(data)) return data as ScheduledPreviewDelivery[];
  } catch { /* fallback */ }

  const fb = await readFallbackQueue(clientId);
  return status ? fb.filter((x) => x.status === status) : fb;
}

export async function cancelScheduledPreviewDelivery(clientId: string, id: string): Promise<{ ok: boolean }> {
  const nowIso = new Date().toISOString();
  try {
    const { error } = await supabaseAdmin
      .from("scheduled_preview_deliveries")
      .update({ status: "cancelled", updated_at: nowIso })
      .eq("client_id", clientId)
      .eq("id", id)
      .eq("status", "pending");
    if (!error) return { ok: true };
  } catch { /* fallback */ }

  const fb = await readFallbackQueue(clientId);
  const item = fb.find((x) => x.id === id && x.status === "pending");
  if (!item) return { ok: false };
  item.status = "cancelled";
  await writeFallbackQueue(clientId, fb);
  return { ok: true };
}

const POST_PREVIEW_FOLLOWUP_FALLBACK_PREFIX = "post_preview_followup:";

async function markLeadPreviewSent(
  clientId: string,
  remoteJid: string,
  nowIso: string,
  deliveryMode: PreviewDeliveryMode = "direct_link",
): Promise<number | null> {
  const isPing = deliveryMode === "ping_confirm";
  const nextPreviaStatus = isPing ? "PREVIA_PRONTA" : "PREVIA_ENTREGUE";
  try {
    const { data: leadRow } = await supabaseAdmin
      .from("leads_extraidos")
      .select("id")
      .eq("client_id", clientId)
      .eq("remoteJid", remoteJid)
      .maybeSingle();

    const fullPayload: Record<string, unknown> = isPing
      ? {
          previa_status: nextPreviaStatus,
          previa_ping_enviado_em: nowIso,
          updated_at: nowIso,
        }
      : {
          status: "previa_enviada",
          previa_status: nextPreviaStatus,
          previa_link_enviado_em: nowIso,
          updated_at: nowIso,
        };

    const updateRes = await supabaseAdmin
      .from("leads_extraidos")
      .update(fullPayload)
      .eq("client_id", clientId)
      .eq("remoteJid", remoteJid);

    if (updateRes.error) {
      await supabaseAdmin
        .from("leads_extraidos")
        .update({
          ...(isPing ? {} : { status: "previa_enviada" }),
          previa_status: nextPreviaStatus,
          updated_at: nowIso,
        })
        .eq("client_id", clientId)
        .eq("remoteJid", remoteJid);
    }

    return leadRow?.id ? Number(leadRow.id) : null;
  } catch {
    return null;
  }
}

async function autoEnrollPostPreviewFollowup(params: {
  clientId: string;
  remoteJid: string;
  instanceName: string;
  companyName?: string | null;
  leadId?: number | null;
  trackToken?: string | null;
  nowIso: string;
}): Promise<void> {
  const { clientId, remoteJid, instanceName, companyName, leadId, trackToken, nowIso } = params;
  const nextSendAt = new Date(Date.parse(nowIso) + 24 * 60 * 60 * 1000).toISOString();
  const stepsUnopened = getPostPreviewFollowupSteps(false);
  const stepsOpened = getPostPreviewFollowupSteps(true);

  let enrolledInDb = false;
  try {
    const { data: existingCamp } = await supabaseAdmin
      .from("followup_campaigns")
      .select("id")
      .eq("client_id", clientId)
      .eq("name", POST_PREVIEW_FOLLOWUP_PRESET.name)
      .maybeSingle();

    let campaignId: string | null = existingCamp?.id ? String(existingCamp.id) : null;

    if (!campaignId) {
      const { data: createdCamp } = await supabaseAdmin
        .from("followup_campaigns")
        .insert({
          client_id: clientId,
          name: POST_PREVIEW_FOLLOWUP_PRESET.name,
          instance_name: instanceName,
          steps: stepsUnopened,
          min_interval_seconds: 45,
          max_interval_seconds: 120,
          allowed_start_hour: 8,
          allowed_end_hour: 20,
          auto_execute: true,
          status: "active",
        })
        .select("id")
        .maybeSingle();
      if (createdCamp?.id) campaignId = String(createdCamp.id);
    }

    if (campaignId) {
      const { data: existingTarget } = await supabaseAdmin
        .from("followup_targets")
        .select("id")
        .eq("client_id", clientId)
        .eq("followup_campaign_id", campaignId)
        .eq("remote_jid", remoteJid)
        .maybeSingle();

      if (!existingTarget?.id) {
        const { error: targetErr } = await supabaseAdmin.from("followup_targets").insert({
          client_id: clientId,
          followup_campaign_id: campaignId,
          lead_id: leadId ?? null,
          remote_jid: remoteJid,
          nome_negocio: companyName ?? null,
          current_step: 0,
          next_send_at: nextSendAt,
          status: "pending",
        });
        if (!targetErr) enrolledInDb = true;
      } else {
        enrolledInDb = true;
      }
    }
  } catch {
    /* fallback app_settings abaixo */
  }

  // Persiste metadados da cadência bifurcada (não abriu vs abriu e silenciou) em app_settings
  try {
    const key = `${POST_PREVIEW_FOLLOWUP_FALLBACK_PREFIX}${clientId}`;
    const { data: existingRow } = await supabaseAdmin
      .from("app_settings")
      .select("value")
      .eq("key", key)
      .maybeSingle();
    const list: Array<Record<string, unknown>> = existingRow?.value
      ? (JSON.parse(String(existingRow.value)) as Array<Record<string, unknown>>)
      : [];
    const filtered = Array.isArray(list)
      ? list.filter((entry) => entry.remote_jid !== remoteJid)
      : [];
    filtered.push({
      remote_jid: remoteJid,
      lead_id: leadId ?? null,
      company_name: companyName ?? null,
      instance_name: instanceName,
      track_token: trackToken ?? null,
      enrolled_in_db: enrolledInDb,
      enrolled_at: nowIso,
      next_send_at: nextSendAt,
      preset_name: POST_PREVIEW_FOLLOWUP_PRESET.name,
      weekend_guard: POST_PREVIEW_FOLLOWUP_PRESET.weekend_guard,
      branches: {
        unopened: stepsUnopened,
        opened_silent: stepsOpened,
      },
      steps_unopened: stepsUnopened,
      steps_opened: stepsOpened,
    });
    await supabaseAdmin.from("app_settings").upsert(
      {
        key,
        value: JSON.stringify(filtered.slice(-300)),
        updated_at: nowIso,
      },
      { onConflict: "key" }
    );
  } catch {
    /* non-fatal */
  }
}

async function resolveDeliveryChannelAndAgentOptions(
  clientId: string,
  instanceName: string,
  remoteJid: string,
): Promise<{
  isInstagram: boolean;
  agentOptions: Record<string, unknown> | null;
}> {
  let isInstagram = typeof isInstagramJid === "function" ? isInstagramJid(remoteJid) : /^ig:\d+/i.test(remoteJid);
  let agentId: number | null = null;

  try {
    const { data: conn } = await supabaseAdmin
      .from("channel_connections")
      .select("provider, agent_id")
      .eq("client_id", clientId)
      .eq("instance_name", instanceName)
      .maybeSingle();
    const typedConn = conn as { provider?: string | null; agent_id?: number | null } | null;
    if (typedConn?.provider && isInstagramProvider(typedConn.provider)) {
      isInstagram = true;
    }
    if (typeof typedConn?.agent_id === "number") {
      agentId = typedConn.agent_id;
    }
  } catch {
    /* non-fatal */
  }

  let agentOptions: Record<string, unknown> | null = null;
  if (agentId !== null) {
    try {
      const { data: agentRow } = await supabaseAdmin
        .from("agent_settings")
        .select("options")
        .eq("client_id", clientId)
        .eq("id", agentId)
        .maybeSingle();
      const opts = (agentRow as { options?: unknown } | null)?.options;
      if (opts && typeof opts === "object" && !Array.isArray(opts)) {
        agentOptions = opts as Record<string, unknown>;
      }
    } catch {
      /* non-fatal */
    }
  }

  return { isInstagram, agentOptions };
}

export async function deliverSinglePreviewItem(item: ScheduledPreviewDelivery, nowIso: string): Promise<boolean> {
  const lockSessionId = `${item.client_id}:${item.remote_jid}`;
  return withSessionLock(lockSessionId, async () => {
    let outboundSlot: ReserveSlotResult | null = null;
    try {
      const { isInstagram: isInstagramTarget, agentOptions } = await resolveDeliveryChannelAndAgentOptions(
        item.client_id,
        item.instance_name,
        item.remote_jid,
      );

      const governedByMeta = isInstagramTarget
        ? false
        : await isPreviewInstanceGovernedByMeta(item.client_id, item.instance_name);
      if (governedByMeta) {
        const govDecision = await canDispatchOnInstance({
          clientId: item.client_id,
          instanceName: item.instance_name,
          kind: "followup",
        });
        if (!govDecision.allowed) {
          const prefix = govDecision.hardBlocked ? "" : "DEFER:";
          item.last_error = `${prefix}${govDecision.reason || "Chip bloqueado pelo governador Anti-Ban"}`;
          return false;
        }
        outboundSlot = await reserveOutboundSlot({
          clientId: item.client_id,
          instanceName: item.instance_name,
          kind: "followup",
          remoteJid: item.remote_jid,
        });
        if (!outboundSlot.granted) {
          item.last_error = `DEFER:${outboundSlot.reason || "Mutex/orçamento indisponível"}`;
          return false;
        }
      }

      const deliveryMode: PreviewDeliveryMode =
        item.delivery_mode === "ping_confirm"
          ? "ping_confirm"
          : item.delivery_mode === "direct_link"
            ? "direct_link"
            : agentOptions?.site_preview_delivery_mode === "ping_confirm"
              ? "ping_confirm"
              : "direct_link";

      const keepAiActive =
        item.keep_ai_active === true ||
        agentOptions?.keep_ai_active === true ||
        agentOptions?.autonomous_closer_enabled === true ||
        agentOptions?.autonomous_closer_mode === "sites_method";

      const tracked =
        deliveryMode === "ping_confirm"
          ? { tracked: false, trackedUrl: null, token: null }
          : await createTrackedPreviewUrl({
              clientId: item.client_id,
              targetUrl: item.preview_url,
              remoteJid: item.remote_jid,
              contactId: item.contact_id ?? null,
              instanceName: item.instance_name,
              leadName: item.company_name ?? null,
            });

      const finalMessageText =
        deliveryMode === "ping_confirm"
          ? item.message_text
          : tracked.tracked && tracked.trackedUrl && item.preview_url
            ? item.message_text.includes(item.preview_url)
              ? item.message_text.split(item.preview_url).join(tracked.trackedUrl)
              : `${item.message_text}\n${tracked.trackedUrl}`
            : item.message_text;

      registerPendingAutomatedSend(item.instance_name, item.remote_jid, finalMessageText);
      const sendRes = await channel.sendMessage(item.remote_jid, finalMessageText, item.instance_name);
      if (!sendRes?.ok) {
        throw new Error(sendRes?.error || "Falha no envio da prévia");
      }
      const sentId = sendRes.messageId || `prev-${Date.now()}`;
      if (governedByMeta) {
        await recordMessageAck({
          clientId: item.client_id,
          instanceName: item.instance_name,
          messageId: sentId,
          remoteJid: item.remote_jid,
          ackLevel: "sent",
        }).catch(() => null);
      }
      if (typeof registerAiSend === "function") {
        registerAiSend(sentId);
      }

      // Garante contato/sessão e pausa com `bot_paused` apenas se `keep_ai_active !== true`
      const ensured = await findOrCreateContactSession(
        item.client_id,
        item.remote_jid,
        item.instance_name,
        item.company_name || undefined
      ).catch(() => null);

      if (ensured?.sessionId) {
        if (!keepAiActive) {
          await supabaseAdmin
            .from("sessions")
            .update({
              bot_status: "bot_paused",
              paused_by: "manual_preview_delivery",
              paused_at: nowIso,
              updated_at: nowIso,
            })
            .eq("id", ensured.sessionId)
            .eq("client_id", item.client_id);
        }

        await persistOutgoingMessage({
          sessionId: ensured.sessionId,
          remoteJid: item.remote_jid,
          instanceName: item.instance_name,
          msgId: sentId,
          text: finalMessageText,
          clientId: item.client_id,
        }).catch(() => {});

        try {
          await supabaseAdmin
            .from("chats_dashboard")
            .update({
              is_from_me: true,
              ...(isInstagramTarget ? { channel: "instagram" } : {}),
            })
            .eq("message_id", sentId)
            .eq("client_id", item.client_id);
        } catch { /* non-fatal */ }
      } else {
        try {
          await supabaseAdmin.from("chats_dashboard").insert({
            client_id: item.client_id,
            instance_name: item.instance_name,
            message_id: sentId,
            remote_jid: item.remote_jid,
            sender_type: "ai",
            is_from_me: true,
            ...(isInstagramTarget ? { channel: "instagram" } : {}),
            content: finalMessageText,
            status_envio: "sent",
            created_at: nowIso,
          });
        } catch { /* non-fatal */ }
      }

      const contactTargetId = item.contact_id || ensured?.contactId;
      if (contactTargetId) {
        try {
          await supabaseAdmin
            .from("contacts")
            .update({
              preview_delivered_at: nowIso,
              ...(keepAiActive ? {} : { manual_handoff_at: nowIso }),
              updated_at: nowIso,
            })
            .eq("id", contactTargetId)
            .eq("client_id", item.client_id);
        } catch { /* col opcional sem 031 */ }
      }

      // Atualiza status canônico do lead (PREVIA_ENTREGUE ou PREVIA_PRONTA) e auto-inscreve pós-prévia
      const leadId = await markLeadPreviewSent(item.client_id, item.remote_jid, nowIso, deliveryMode);
      if (deliveryMode === "direct_link") {
        await autoEnrollPostPreviewFollowup({
          clientId: item.client_id,
          remoteJid: item.remote_jid,
          instanceName: item.instance_name,
          companyName: item.company_name ?? null,
          leadId,
          trackToken: tracked.token,
          nowIso,
        });
      }

      return true;
    } catch (err: unknown) {
      item.last_error = err instanceof Error ? err.message : String(err);
      return false;
    } finally {
      outboundSlot?.release();
    }
  });
}

function parseReapCount(lastError: unknown): number {
  if (typeof lastError !== "string") return 0;
  const match = lastError.match(/\[reap:(\d+)\]/);
  return match ? Number(match[1]) || 0 : 0;
}

async function reapStaleProcessingDeliveries(nowMs: number, nowIso: string): Promise<void> {
  const staleCutoffIso = new Date(nowMs - STALE_PROCESSING_TIMEOUT_MS).toISOString();
  try {
    const { data: stuckRows, error } = await supabaseAdmin
      .from("scheduled_preview_deliveries")
      .select("id, last_error, updated_at")
      .eq("status", "processing")
      .lt("updated_at", staleCutoffIso)
      .limit(50);

    if (!error && Array.isArray(stuckRows)) {
      for (const row of stuckRows as Array<{ id?: string; last_error?: string | null; updated_at?: string | null }>) {
        if (!row?.id) continue;
        if (row.updated_at && new Date(row.updated_at).getTime() >= nowMs - STALE_PROCESSING_TIMEOUT_MS) {
          continue;
        }
        const nextAttempts = parseReapCount(row.last_error) + 1;
        if (nextAttempts > MAX_REAPER_ATTEMPTS) {
          await supabaseAdmin
            .from("scheduled_preview_deliveries")
            .update({
              status: "failed",
              last_error: `[reap:${nextAttempts}] Excedeu tentativas após ficar preso em processing (>10min).`,
              updated_at: nowIso,
            })
            .eq("id", row.id)
            .eq("status", "processing");
        } else {
          await supabaseAdmin
            .from("scheduled_preview_deliveries")
            .update({
              status: "pending",
              last_error: `[reap:${nextAttempts}] Recuperado de processing travado (>10min).`,
              updated_at: nowIso,
            })
            .eq("id", row.id)
            .eq("status", "processing");
        }
      }
    }
  } catch {
    /* non-fatal */
  }
}

/**
 * Processa entregas de prévias vencidas (`status = 'pending'` AND `scheduled_for <= now`).
 * Executa reaper para linhas presas em `'processing'` há > 10 minutos e envolve cada entrega no `withSessionLock`.
 * Pausa a IA com `bot_paused` salvo quando `keep_ai_active === true` (closer autônomo).
 */
export async function tickScheduledPreviewDeliveries(nowMs = Date.now()): Promise<{
  processed: number;
  sent: number;
  failed: number;
}> {
  const nowIso = new Date(nowMs).toISOString();
  const isTestEnv = process.env.VITEST === "true" || process.env.NODE_ENV === "test";
  let processed = 0;
  let sent = 0;
  let failed = 0;
  let sentInBatch = 0;

  await reapStaleProcessingDeliveries(nowMs, nowIso);

  try {
    const { data: dueRows, error } = await supabaseAdmin
      .from("scheduled_preview_deliveries")
      .select("*")
      .eq("status", "pending")
      .lte("scheduled_for", nowIso)
      .order("scheduled_for", { ascending: true })
      .limit(20);

    if (!error && Array.isArray(dueRows)) {
      for (const item of dueRows as ScheduledPreviewDelivery[]) {
        // Claim atômico CAS: evita envio duplicado se 2 ticks concorrerem pela mesma prévia
        const { data: claimed } = await supabaseAdmin
          .from("scheduled_preview_deliveries")
          .update({ status: "processing", updated_at: nowIso })
          .eq("id", item.id)
          .eq("status", "pending")
          .select("id")
          .maybeSingle();
        if (!claimed) continue;

        if (sentInBatch > 0 && !isTestEnv) {
          await new Promise((r) => setTimeout(r, computePreviewBatchPacingDelayMs()));
        }

        processed += 1;
        const ok = await deliverSinglePreviewItem(item, nowIso);
        if (ok) {
          sent += 1;
          sentInBatch += 1;
          await supabaseAdmin
            .from("scheduled_preview_deliveries")
            .update({ status: "sent", sent_at: nowIso, updated_at: nowIso })
            .eq("id", item.id);
        } else if (item.last_error && item.last_error.startsWith("DEFER:")) {
          const retryIso = new Date(nowMs + 10 * 60 * 1000).toISOString();
          await supabaseAdmin
            .from("scheduled_preview_deliveries")
            .update({
              status: "pending",
              scheduled_for: retryIso,
              last_error: item.last_error.slice(6),
              updated_at: nowIso,
            })
            .eq("id", item.id);
        } else {
          failed += 1;
          await supabaseAdmin
            .from("scheduled_preview_deliveries")
            .update({ status: "failed", last_error: item.last_error || "Falha ao enviar prévia", updated_at: nowIso })
            .eq("id", item.id);
        }
      }
      return { processed, sent, failed };
    }
  } catch { /* fallback app_settings */ }

  try {
    const { data: settingRows } = await supabaseAdmin
      .from("app_settings")
      .select("key, value")
      .like("key", `${SETTINGS_QUEUE_PREFIX}%`);
    for (const sRow of (settingRows || []) as Array<{ key?: string; value?: string }>) {
      if (!sRow?.key || !sRow.value) continue;
      const clientId = sRow.key.replace(SETTINGS_QUEUE_PREFIX, "");
      const list = JSON.parse(sRow.value) as ScheduledPreviewDelivery[];
      let dirty = false;

      // Reaper no fallback app_settings para itens presos em 'processing' > 10min
      for (const item of list) {
        if (item.status !== "processing") continue;
        const updatedMs = item.updated_at
          ? new Date(item.updated_at).getTime()
          : item.created_at
            ? new Date(item.created_at).getTime()
            : 0;
        if (updatedMs > 0 && nowMs - updatedMs > STALE_PROCESSING_TIMEOUT_MS) {
          const nextAttempts = parseReapCount(item.last_error) + 1;
          dirty = true;
          item.updated_at = nowIso;
          if (nextAttempts > MAX_REAPER_ATTEMPTS) {
            item.status = "failed";
            item.last_error = `[reap:${nextAttempts}] Excedeu tentativas após ficar preso em processing (>10min).`;
          } else {
            item.status = "pending";
            item.last_error = `[reap:${nextAttempts}] Recuperado de processing travado (>10min).`;
          }
        }
      }

      for (const item of list) {
        if (item.status !== "pending") continue;
        if (new Date(item.scheduled_for).getTime() > nowMs) continue;
        if (sentInBatch > 0 && !isTestEnv) {
          await new Promise((r) => setTimeout(r, computePreviewBatchPacingDelayMs()));
        }
        processed += 1;
        dirty = true;
        item.updated_at = nowIso;
        const ok = await deliverSinglePreviewItem(item, nowIso);
        if (ok) {
          sent += 1;
          sentInBatch += 1;
          item.status = "sent";
          item.sent_at = nowIso;
        } else if (item.last_error && item.last_error.startsWith("DEFER:")) {
          item.status = "pending";
          item.scheduled_for = new Date(nowMs + 10 * 60 * 1000).toISOString();
          item.last_error = item.last_error.slice(6);
        } else {
          failed += 1;
          item.status = "failed";
        }
      }
      if (dirty) await writeFallbackQueue(clientId, list);
    }
  } catch { /* ignore */ }

  return { processed, sent, failed };
}
