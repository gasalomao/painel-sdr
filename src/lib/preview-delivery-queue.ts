import { supabaseAdmin } from "@/lib/supabase_admin";
import * as channel from "@/lib/channel";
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
  scheduled_for: string;
  status: "pending" | "processing" | "sent" | "cancelled" | "failed";
  sent_at?: string | null;
  last_error?: string | null;
  created_by?: string | null;
  created_at?: string;
}

const SETTINGS_QUEUE_PREFIX = "scheduled_preview_deliveries_";

function getSaoPauloParts(date: Date): { year: number; month: number; day: number; hour: number; minute: number } {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Sao_Paulo",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).formatToParts(date);
  const pick = (type: string) => Number(parts.find((p) => p.type === type)?.value || 0);
  return {
    year: pick("year"),
    month: pick("month"),
    day: pick("day"),
    hour: pick("hour") % 24,
    minute: pick("minute"),
  };
}

function makeSaoPauloDate(year: number, month: number, day: number, hour: number, minute = 0): Date {
  // America/Sao_Paulo é UTC-03:00 fixo (sem horário de verão desde 2019)
  const utcMs = Date.UTC(year, month - 1, day, hour + 3, minute, 0, 0);
  return new Date(utcMs);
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

  const slot = params.deliverySlot || "now";
  const scheduledDate = computeNaturalDeliveryDate(slot, params.now || new Date(), params.scheduledFor);
  const messageText = String(params.messageText || "").trim() || buildDefaultPreviewDeliveryMessage(params.companyName, previewUrl);
  const nowIso = (params.now || new Date()).toISOString();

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
  nowIso: string
): Promise<number | null> {
  try {
    const { data: leadRow } = await supabaseAdmin
      .from("leads_extraidos")
      .select("id")
      .eq("client_id", clientId)
      .eq("remoteJid", remoteJid)
      .maybeSingle();

    const updateRes = await supabaseAdmin
      .from("leads_extraidos")
      .update({
        status: "previa_enviada",
        previa_status: "ENVIADA",
        updated_at: nowIso,
      })
      .eq("client_id", clientId)
      .eq("remoteJid", remoteJid);

    if (updateRes.error) {
      await supabaseAdmin
        .from("leads_extraidos")
        .update({
          status: "previa_enviada",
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

export async function deliverSinglePreviewItem(item: ScheduledPreviewDelivery, nowIso: string): Promise<boolean> {
  let outboundSlot: ReserveSlotResult | null = null;
  try {
    const governedByMeta = await isPreviewInstanceGovernedByMeta(item.client_id, item.instance_name);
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

    const tracked = await createTrackedPreviewUrl({
      clientId: item.client_id,
      targetUrl: item.preview_url,
      remoteJid: item.remote_jid,
      contactId: item.contact_id ?? null,
      instanceName: item.instance_name,
      leadName: item.company_name ?? null,
    });

    const finalMessageText =
      tracked.tracked && tracked.trackedUrl && item.preview_url
        ? item.message_text.includes(item.preview_url)
          ? item.message_text.split(item.preview_url).join(tracked.trackedUrl)
          : `${item.message_text}\n${tracked.trackedUrl}`
        : item.message_text;

    registerPendingAutomatedSend(item.instance_name, item.remote_jid, finalMessageText);
    const sendRes = await channel.sendMessage(item.remote_jid, finalMessageText, item.instance_name);
    if (!sendRes?.ok) {
      throw new Error(sendRes?.error || "Falha no envio da prévia via WhatsApp");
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

    // Garante contato/sessão e MANTÉM IA pausada em `paused_manual` para fechamento X1 pelo dono
    const ensured = await findOrCreateContactSession(
      item.client_id,
      item.remote_jid,
      item.instance_name,
      item.company_name || undefined
    ).catch(() => null);

    if (ensured?.sessionId) {
      await supabaseAdmin
        .from("sessions")
        .update({
          bot_status: "paused_manual",
          paused_by: "manual_preview_delivery",
          paused_at: nowIso,
          updated_at: nowIso,
        })
        .eq("id", ensured.sessionId)
        .eq("client_id", item.client_id);

      await persistOutgoingMessage({
        sessionId: ensured.sessionId,
        remoteJid: item.remote_jid,
        instanceName: item.instance_name,
        msgId: sentId,
        text: finalMessageText,
        clientId: item.client_id,
      }).catch(() => {});
    }

    const contactTargetId = item.contact_id || ensured?.contactId;
    if (contactTargetId) {
      try {
        await supabaseAdmin
          .from("contacts")
          .update({
            preview_delivered_at: nowIso,
            manual_handoff_at: nowIso,
            updated_at: nowIso,
          })
          .eq("id", contactTargetId)
          .eq("client_id", item.client_id);
      } catch { /* col opcional sem 031 */ }
    }

    // Atualiza status do lead para previa_enviada e auto-inscreve na cadência pós-prévia bifurcada
    const leadId = await markLeadPreviewSent(item.client_id, item.remote_jid, nowIso);
    await autoEnrollPostPreviewFollowup({
      clientId: item.client_id,
      remoteJid: item.remote_jid,
      instanceName: item.instance_name,
      companyName: item.company_name ?? null,
      leadId,
      trackToken: tracked.token,
      nowIso,
    });

    return true;
  } catch (err: unknown) {
    item.last_error = err instanceof Error ? err.message : String(err);
    return false;
  } finally {
    outboundSlot?.release();
  }
}

/**
 * Processa entregas de prévias vencidas (`status = 'pending'` AND `scheduled_for <= now`).
 * Ao enviar, mantém a IA explicitamente pausada (`paused_manual`) para fechamento 100% manual no X1.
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
      for (const item of list) {
        if (item.status !== "pending") continue;
        if (new Date(item.scheduled_for).getTime() > nowMs) continue;
        if (sentInBatch > 0 && !isTestEnv) {
          await new Promise((r) => setTimeout(r, computePreviewBatchPacingDelayMs()));
        }
        processed += 1;
        dirty = true;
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
