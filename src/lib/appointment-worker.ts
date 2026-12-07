/**
 * Worker de lembrete + auto-promote do kanban pós-agendamento.
 *
 * Roda em duas tarefas (chamadas pelo scheduler em instrumentation.ts):
 *
 *   1. tickReminders()       — Lê appointments com start_at no futuro próximo
 *                              (até 25h) e status='confirmed'. Pra cada um,
 *                              consulta o `scheduler_config.reminders` do
 *                              agente dono e dispara mensagens WhatsApp X min
 *                              antes do start_at, usando o template do reminder
 *                              renderizado com template-vars do lead.
 *                              Idempotente: grava em reminders_sent[] os
 *                              offsets já disparados.
 *
 *   2. tickAutoPromote()    — Lê appointments com end_at no passado (>=
 *                              auto_promote_kanban_after_minutes), status=
 *                              'confirmed' e sem completed_at. Marca como
 *                              'completed' e move o lead vinculado pro estágio
 *                              terminal positivo do kanban do cliente
 *                              (R17 do organizer aplicado de forma estrutural).
 *
 * Claim atômico via UPDATE...RETURNING dentro de transação implícita pra
 * race-condition safe quando 2 workers concorrentes.
 */

import { supabaseAdmin as supabase } from "@/lib/supabase_admin";
import * as channel from "@/lib/channel";
import { renderTemplate } from "@/lib/template-vars";
import { findOrCreateContactSession, persistOutgoingMessage } from "@/lib/campaign-worker";
import { registerPendingAutomatedSend } from "@/lib/manual-send-registry";

async function safeRegisterAiSend(msgId: string): Promise<void> {
  try {
    const mod = await import("@/lib/manual-send-registry");
    if (typeof mod.registerAiSend === "function") {
      mod.registerAiSend(msgId);
    }
  } catch {
    // best-effort anti-eco
  }
}
import {
  calculateFreeSlots,
  parseAgendaDateTime,
  reminderKey,
  resolveDayScheduleForDate,
  shouldSendReminder,
} from "@/lib/agenda-logic";
import { isInstanceOwnedByClient } from "@/lib/tenant";
import { buildLeadJidCandidates } from "@/lib/jid-utils";
import { isClientActiveCached } from "@/lib/saas-limits";
import { isLeadOptedOut } from "@/lib/opt-out";
import {
  canDispatchOnInstance,
  recordMessageAck,
  reserveOutboundSlot,
} from "@/lib/warmup/chip-reputation-governor";
import { loadMetaChipStateMap } from "@/lib/warmup/meta-trust-engine";

async function isAppointmentInstanceGovernedByMeta(
  clientId: string,
  instanceName: string
): Promise<boolean> {
  if (!clientId || !instanceName) return false;
  try {
    const metaMap = await loadMetaChipStateMap(clientId).catch(() => null);
    if (metaMap && metaMap[instanceName]) return true;
  } catch {}
  try {
    const { data } = await supabase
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

async function acquireAppointmentDispatchSlot(params: {
  clientId: string;
  instanceName: string;
  kind: "followup" | "inbound_reply";
  remoteJid?: string;
}): Promise<{ governed: boolean; allowed: boolean; reason?: string; release: () => void }> {
  const noop = (): void => {};
  const governed = await isAppointmentInstanceGovernedByMeta(params.clientId, params.instanceName);
  if (!governed) {
    return { governed: false, allowed: true, release: noop };
  }
  const govDecision = await canDispatchOnInstance({
    clientId: params.clientId,
    instanceName: params.instanceName,
    kind: params.kind,
  });
  if (!govDecision.allowed) {
    return {
      governed: true,
      allowed: false,
      reason: govDecision.reason || `Chip ${params.instanceName} bloqueado pelo governador Anti-Ban.`,
      release: noop,
    };
  }
  const slot = await reserveOutboundSlot({
    clientId: params.clientId,
    instanceName: params.instanceName,
    kind: params.kind,
    remoteJid: params.remoteJid,
  });
  if (!slot.granted) {
    return {
      governed: true,
      allowed: false,
      reason: slot.reason || `Slot ocupado/esgotado em ${params.instanceName}.`,
      release: noop,
    };
  }
  return { governed: true, allowed: true, release: slot.release };
}

type ReminderSpec = {
  offset_minutes: number;
  message: string;
};

type SchedulerConfig = {
  reminders?: ReminderSpec[];
  notify_owner?: boolean;
  owner_phone?: string | null;
  auto_promote_kanban_after_minutes?: number;
  auto_promote_disabled?: boolean;
  auto_promote_to_status?: string | null;
  auto_promote_from_status?: string | null;
  business_hours?: { tz?: string };
};

interface ConferenceEntryPoint {
  entryPointType?: string;
  uri?: string;
}

interface ConferenceDataLike {
  entryPoints?: ConferenceEntryPoint[];
  hangoutLink?: string;
}

export type AppointmentRow = {
  id: string;
  client_id: string;
  agent_id: number | null;
  lead_id: number | null;
  remote_jid: string;
  instance_name: string | null;
  title: string;
  service_name: string | null;
  start_at: string;
  end_at: string;
  status: string;
  reminders_sent: string[]; // ["1440min", "60min"]
  google_event_id: string | null;
  metadata: Record<string, unknown> | null;
  description?: string | null;
  location?: string | null;
  html_link?: string | null;
  conference_data?: ConferenceDataLike | null;
  attendance_confirmed_at?: string | null;
  attendance_status?: string | null;
  notes?: string | null;
};

export interface SuggestedSlot {
  date: string;
  time: string;
  label: string;
}

export interface InboundAppointmentReplyResult {
  handled: boolean;
  action?: "confirmed" | "reschedule_offered";
  appointmentId?: string;
  replyText?: string;
  slots?: SuggestedSlot[];
}

export const CONFIRMATION_PROMPT_LINE =
  "Responda 1 para confirmar presença ou 2 para remarcar.";

const OWNER_UNCONFIRMED_2H_KEY = "owner_unconfirmed_2h";
const CONFIRMATION_WINDOW_MIN_MINUTES = 120; // cobre lembretes de 3h (180min) e 24h (1440min)
const CONFIRMATION_WINDOW_MAX_MINUTES = 1500;

function fmtTimeBR(iso: string, tz = "America/Sao_Paulo"): string {
  return new Date(iso).toLocaleTimeString("pt-BR", { hour: "2-digit", minute: "2-digit", timeZone: tz });
}

function fmtDateBR(iso: string, tz = "America/Sao_Paulo"): string {
  return new Date(iso).toLocaleDateString("pt-BR", { day: "2-digit", month: "2-digit", year: "numeric", timeZone: tz });
}

function fmtShortDateBR(ymd: string): string {
  const parts = ymd.split("-");
  if (parts.length !== 3) return ymd;
  return `${parts[2]}/${parts[1]}`;
}

function toBrtDateYmd(date: Date): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Sao_Paulo",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(date);
}

function normalizeOwnerJid(raw?: string | null): string | null {
  const digits = String(raw || "").replace(/@.*$/, "").replace(/\D/g, "");
  if (digits.length < 10) return null;
  const full = digits.startsWith("55") || digits.length > 11 ? digits : `55${digits}`;
  return `${full}@s.whatsapp.net`;
}

/**
 * Garante que lembretes de 24h e 3h peçam confirmação ativa anti-no-show
 * ("Responda 1 para confirmar presença ou 2 para remarcar").
 */
export function ensureReminderConfirmationPrompt(message: string, offsetMinutes: number): string {
  const clean = String(message || "").trim();
  if (!clean) return CONFIRMATION_PROMPT_LINE;
  if (offsetMinutes < CONFIRMATION_WINDOW_MIN_MINUTES || offsetMinutes > CONFIRMATION_WINDOW_MAX_MINUTES) {
    return clean;
  }
  if (/responda\s*1|confirmar\s+presen[cç]a|2\s+para\s+remarcar/i.test(clean)) {
    return clean;
  }
  return `${clean}\n\n${CONFIRMATION_PROMPT_LINE}`;
}

/**
 * Verifica se o lead confirmou presença (suporta colunas dedicadas, fallback em
 * `metadata` JSONB ou marcador em `notes`/`description`, sem exigir migration).
 */
export function isAppointmentConfirmedByLead(appt: {
  attendance_confirmed_at?: string | null;
  attendance_status?: string | null;
  metadata?: Record<string, unknown> | null;
  notes?: string | null;
  description?: string | null;
}): boolean {
  if (appt.attendance_confirmed_at) return true;
  if (appt.attendance_status === "confirmed_by_lead") return true;
  const meta = appt.metadata && typeof appt.metadata === "object" ? appt.metadata : null;
  if (meta?.attendance_confirmed_at) return true;
  if (meta?.attendance_status === "confirmed_by_lead") return true;
  const noteText = `${String(appt.notes || "")} ${String(appt.description || "")}`;
  return /\[CONFIRMADO_LEAD/i.test(noteText);
}

export function isAppointmentPendingReview(appt: {
  attendance_status?: string | null;
  metadata?: Record<string, unknown> | null;
  notes?: string | null;
}): boolean {
  if (appt.attendance_status === "pending_review") return true;
  const meta = appt.metadata && typeof appt.metadata === "object" ? appt.metadata : null;
  if (meta?.attendance_status === "pending_review") return true;
  return /\[PENDING_REVIEW/i.test(String(appt.notes || ""));
}

/**
 * Classifica respostas curtas do lead aos lembretes anti-no-show.
 */
export function classifyAppointmentReplyIntent(rawText: string): "confirm" | "reschedule" | null {
  const normalized = String(rawText || "")
    .trim()
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[!?.:,;]+$/g, "")
    .replace(/\s+/g, " ")
    .trim();

  if (!normalized || normalized.length > 48) return null;

  if (
    /^(?:1|sim|s|confirmo|confirmado|confirmada|confirmar|ok confirmo|pode confirmar|estarei la|vou sim|presenca confirmada|1 - confirmar|1 confirmar)$/.test(
      normalized,
    )
  ) {
    return "confirm";
  }

  if (
    /^(?:2|remarcar|reagendar|quero remarcar|preciso remarcar|mudar horario|trocar horario|outro horario|nao consigo|nao vou conseguir|2 - remarcar|2 remarcar)$/.test(
      normalized,
    )
  ) {
    return "reschedule";
  }

  return null;
}

async function persistAppointmentAttendanceState(params: {
  appointmentId: string;
  clientId: string;
  existingMetadata?: Record<string, unknown> | null;
  existingNotes?: string | null;
  attendanceStatus: string;
  attendanceConfirmedAt?: string | null;
  noteTag: string;
  extraMetadata?: Record<string, unknown>;
  extraColumns?: Record<string, unknown>;
}): Promise<void> {
  if (!supabase) return;
  const nowIso = new Date().toISOString();
  const baseMeta =
    params.existingMetadata && typeof params.existingMetadata === "object"
      ? { ...params.existingMetadata }
      : {};
  const mergedMeta: Record<string, unknown> = {
    ...baseMeta,
    attendance_status: params.attendanceStatus,
    attendance_updated_at: nowIso,
    ...(params.attendanceConfirmedAt
      ? { attendance_confirmed_at: params.attendanceConfirmedAt }
      : {}),
    ...(params.extraMetadata || {}),
  };

  const fullPayload: Record<string, unknown> = {
    attendance_status: params.attendanceStatus,
    metadata: mergedMeta,
    updated_at: nowIso,
    ...(params.attendanceConfirmedAt
      ? { attendance_confirmed_at: params.attendanceConfirmedAt }
      : {}),
    ...(params.extraColumns || {}),
  };

  const first = await supabase
    .from("appointments")
    .update(fullPayload)
    .eq("id", params.appointmentId)
    .eq("client_id", params.clientId);

  if (!first.error) return;

  // Fallback 1: colunas attendance_* ainda não existem -> tenta `notes` + `metadata`
  const prevNotes = String(params.existingNotes || "").trim();
  const noteEntry = `${params.noteTag} ${nowIso}`;
  const mergedNotes = prevNotes ? `${prevNotes}\n${noteEntry}` : noteEntry;
  const second = await supabase
    .from("appointments")
    .update({
      notes: mergedNotes,
      metadata: mergedMeta,
      updated_at: nowIso,
      ...(params.extraColumns || {}),
    })
    .eq("id", params.appointmentId)
    .eq("client_id", params.clientId);

  if (!second.error) return;

  // Fallback 2: `notes` também não existe -> persiste apenas em `metadata` JSONB
  await supabase
    .from("appointments")
    .update({
      metadata: mergedMeta,
      updated_at: nowIso,
      ...(params.extraColumns || {}),
    })
    .eq("id", params.appointmentId)
    .eq("client_id", params.clientId);
}

function parseRescheduleSlotChoice(rawText: string): 0 | 1 | null {
  const normalized = String(rawText || "")
    .trim()
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[!?.:,;]+$/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (/^(?:1|1\)|opcao 1|primeiro|primeiro horario|horario 1)$/.test(normalized)) {
    return 0;
  }
  if (/^(?:2|2\)|opcao 2|segundo|segundo horario|horario 2)$/.test(normalized)) {
    return 1;
  }
  return null;
}

/**
 * Calcula até 2 próximos horários livres usando `agenda-logic.ts` e os agendamentos
 * ativos do tenant/agente (sem depender de chamada obrigatória ao Google).
 */
export async function suggestTwoFreeSlotsForAppointment(params: {
  clientId: string;
  agentId?: number | null;
  durationMinutes?: number;
  schedules?: unknown;
  is24h?: boolean;
  nowDate?: Date;
}): Promise<SuggestedSlot[]> {
  const nowDate = params.nowDate ?? new Date();
  let schedules = params.schedules;
  let is24h = params.is24h;
  let durationMinutes = params.durationMinutes ?? 30;

  if (supabase && params.agentId && schedules === undefined) {
    try {
      const { data: ag } = await supabase
        .from("agent_settings")
        .select("schedules, is_24h, options")
        .eq("id", params.agentId)
        .eq("client_id", params.clientId)
        .maybeSingle();
      if (ag) {
        const typedAg = ag as {
          schedules?: unknown;
          is_24h?: boolean | null;
          options?: Record<string, unknown> | null;
        };
        schedules = typedAg.schedules;
        is24h = typedAg.is_24h ?? undefined;
        const cfgDur = Number(typedAg.options?.calendar_default_duration);
        if (Number.isFinite(cfgDur) && cfgDur >= 15) {
          durationMinutes = cfgDur;
        }
      }
    } catch {
      // mantém defaults
    }
  }

  const busyRanges: Array<{ start: string; end: string }> = [];
  if (supabase) {
    try {
      const horizonEnd = new Date(nowDate.getTime() + 7 * 24 * 3600_000).toISOString();
      let query = supabase
        .from("appointments")
        .select("start_at, end_at, status")
        .eq("client_id", params.clientId)
        .in("status", ["confirmed", "tentative"])
        .gte("end_at", nowDate.toISOString())
        .lte("start_at", horizonEnd);
      if (params.agentId) {
        query = query.eq("agent_id", params.agentId);
      }
      const { data: busyRows } = await query;
      for (const row of (busyRows || []) as Array<{ start_at?: string; end_at?: string }>) {
        if (row.start_at && row.end_at) {
          busyRanges.push({ start: row.start_at, end: row.end_at });
        }
      }
    } catch {
      // sem busyRows continua com expediente padrão
    }
  }

  const suggested: SuggestedSlot[] = [];
  const todayYmd = toBrtDateYmd(nowDate);

  for (let dayOffset = 0; dayOffset <= 6 && suggested.length < 2; dayOffset++) {
    const refDate = new Date(nowDate.getTime() + dayOffset * 24 * 3600_000);
    const targetDate = toBrtDateYmd(refDate);
    const daySched = resolveDayScheduleForDate(targetDate, schedules, is24h);
    if (daySched.closed) continue;

    const slots = calculateFreeSlots({
      targetDate,
      busyRanges,
      durationMinutes,
      startTime: daySched.startTime,
      endTime: daySched.endTime,
      stepMinutes: 30,
      nowDate,
      minBufferMinutes: 60,
    });
    if (slots.length === 0) continue;

    const dayPrefix =
      targetDate === todayYmd
        ? `Hoje (${fmtShortDateBR(targetDate)})`
        : dayOffset === 1
          ? `Amanhã (${fmtShortDateBR(targetDate)})`
          : `${daySched.weekdayName ? `${daySched.weekdayName}, ` : ""}${fmtShortDateBR(targetDate)}`;

    // Escolhe o primeiro horário livre do dia; se ainda precisar do 2º no mesmo dia, tenta um com >= 2h de distância
    const firstTime = slots[0];
    suggested.push({
      date: targetDate,
      time: firstTime,
      label: `${dayPrefix} às ${firstTime}`,
    });

    if (suggested.length < 2 && slots.length > 1) {
      const firstMinutes = Number(firstTime.slice(0, 2)) * 60 + Number(firstTime.slice(3, 5));
      const spaced =
        slots.find((t) => {
          const m = Number(t.slice(0, 2)) * 60 + Number(t.slice(3, 5));
          return m - firstMinutes >= 120;
        }) || slots[1];
      if (spaced && spaced !== firstTime) {
        suggested.push({
          date: targetDate,
          time: spaced,
          label: `${dayPrefix} às ${spaced}`,
        });
      }
    }
  }

  return suggested.slice(0, 2);
}

async function resolveOwnerPhoneForAppointment(
  clientId: string,
  schedulerCfg: SchedulerConfig,
): Promise<string | null> {
  if (schedulerCfg.owner_phone) {
    const normalized = normalizeOwnerJid(schedulerCfg.owner_phone);
    if (normalized) return normalized;
  }
  if (!supabase) return null;

  try {
    const { data: cfgRow } = await supabase
      .from("app_settings")
      .select("value")
      .eq("key", `mentor_handoff_config_${clientId}`)
      .maybeSingle();
    if (typeof cfgRow?.value === "string" && cfgRow.value.trim()) {
      const parsed = JSON.parse(cfgRow.value) as { owner_phone?: string; enabled?: boolean };
      if (parsed.enabled !== false && parsed.owner_phone) {
        const normalized = normalizeOwnerJid(parsed.owner_phone);
        if (normalized) return normalized;
      }
    }
  } catch {
    // ignore
  }

  try {
    const { data: conns } = await supabase
      .from("channel_connections")
      .select("provider_config")
      .eq("client_id", clientId);
    for (const c of (conns || []) as Array<{ provider_config?: Record<string, unknown> | null }>) {
      const raw = c.provider_config?.owner_alert_phone || c.provider_config?.alert_phone;
      if (typeof raw === "string" && raw.trim()) {
        const normalized = normalizeOwnerJid(raw);
        if (normalized) return normalized;
      }
    }
  } catch {
    // ignore
  }

  return null;
}

/**
 * Intercepta respostas curtas do lead ("1"/"sim"/"confirmo" ou "2"/"remarcar")
 * quando existe agendamento `confirmed` nas próximas 36h para este tenant.
 */
export async function handleInboundAppointmentReply(params: {
  clientId: string;
  remoteJid: string;
  alternateJid?: string | null;
  instanceName: string;
  text: string;
  sessionId?: string | null;
  nowDate?: Date;
}): Promise<InboundAppointmentReplyResult> {
  if (!supabase || !params.clientId || !params.remoteJid) {
    return { handled: false };
  }

  const slotChoice = parseRescheduleSlotChoice(params.text);
  const intent = classifyAppointmentReplyIntent(params.text);
  if (slotChoice === null && !intent) {
    return { handled: false };
  }

  const nowDate = params.nowDate ?? new Date();
  const nowMs = nowDate.getTime();
  const minStartIso = new Date(nowMs - 24 * 3600_000).toISOString();
  const maxStartIso = new Date(nowMs + 36 * 3600_000).toISOString();
  const jidCandidates = buildLeadJidCandidates(params.remoteJid, params.alternateJid);

  let appt: AppointmentRow | null = null;
  const fullSelect =
    "id, client_id, agent_id, lead_id, remote_jid, instance_name, title, service_name, start_at, end_at, status, reminders_sent, google_event_id, metadata, description, attendance_confirmed_at, attendance_status, notes";
  const baseSelect =
    "id, client_id, agent_id, lead_id, remote_jid, instance_name, title, service_name, start_at, end_at, status, reminders_sent, google_event_id, metadata, description";

  const firstQuery = await supabase
    .from("appointments")
    .select(fullSelect)
    .eq("client_id", params.clientId)
    .in("remote_jid", jidCandidates)
    .eq("status", "confirmed")
    .gte("start_at", minStartIso)
    .lte("start_at", maxStartIso)
    .order("start_at", { ascending: true })
    .limit(5);

  let candidates: AppointmentRow[] = [];
  if (firstQuery.error) {
    const fallbackQuery = await supabase
      .from("appointments")
      .select(baseSelect)
      .eq("client_id", params.clientId)
      .in("remote_jid", jidCandidates)
      .eq("status", "confirmed")
      .gte("start_at", minStartIso)
      .lte("start_at", maxStartIso)
      .order("start_at", { ascending: true })
      .limit(5);
    candidates = Array.isArray(fallbackQuery.data) ? (fallbackQuery.data as AppointmentRow[]) : [];
  } else {
    candidates = Array.isArray(firstQuery.data) ? (firstQuery.data as AppointmentRow[]) : [];
  }

  // Somente intercepta respostas curtas ("1", "2", "sim", etc.) quando há
  // expectativa explícita (`metadata.awaiting_reply_type`) pendente.
  appt =
    candidates.find((row) => {
      const meta = row.metadata && typeof row.metadata === "object" ? row.metadata : null;
      const awaiting = typeof meta?.awaiting_reply_type === "string" ? meta.awaiting_reply_type.trim() : "";
      if (!awaiting) return false;
      if (awaiting === "reschedule_slot") return true;
      return new Date(row.start_at).getTime() >= nowMs - 15 * 60_000;
    }) || null;

  if (!appt) {
    return { handled: false };
  }

  const metaObj = appt.metadata && typeof appt.metadata === "object" ? appt.metadata : {};
  const awaitingType = typeof metaObj.awaiting_reply_type === "string" ? metaObj.awaiting_reply_type.trim() : "";
  const targetInstance = params.instanceName || appt.instance_name || "";
  const nowIso = nowDate.toISOString();

  if (awaitingType === "reschedule_slot") {
    const offeredSlots = Array.isArray(metaObj.offered_slots)
      ? (metaObj.offered_slots as SuggestedSlot[])
      : [];
    const chosenSlot = slotChoice !== null ? offeredSlots[slotChoice] : undefined;
    if (!chosenSlot || !chosenSlot.date || !chosenSlot.time) {
      return { handled: false };
    }

    const newStartDate = parseAgendaDateTime(`${chosenSlot.date}T${chosenSlot.time}:00`);
    const prevDurationMs = new Date(appt.end_at).getTime() - new Date(appt.start_at).getTime();
    const durationMs = Number.isFinite(prevDurationMs) && prevDurationMs >= 15 * 60_000 ? prevDurationMs : 30 * 60_000;
    const newStartIso = newStartDate.toISOString();
    const newEndIso = new Date(newStartDate.getTime() + durationMs).toISOString();

    await persistAppointmentAttendanceState({
      appointmentId: appt.id,
      clientId: params.clientId,
      existingMetadata: appt.metadata,
      existingNotes: appt.notes,
      attendanceStatus: "confirmed_by_lead",
      attendanceConfirmedAt: nowIso,
      noteTag: "[REMARCADO_LEAD]",
      extraMetadata: {
        awaiting_reply_type: null,
        offered_slots: null,
        rescheduled_from: appt.start_at,
        rescheduled_at: nowIso,
      },
      extraColumns: {
        start_at: newStartIso,
        end_at: newEndIso,
        reminders_sent: [],
      },
    });

    const dataBr = fmtDateBR(newStartIso);
    const horaBr = fmtTimeBR(newStartIso);
    const replyText = `Perfeito! Remarcado e confirmado para ${dataBr} às ${horaBr}. Te esperamos lá!`;

    if (targetInstance) {
      const slot = await acquireAppointmentDispatchSlot({
        clientId: params.clientId,
        instanceName: targetInstance,
        kind: "inbound_reply",
        remoteJid: params.remoteJid,
      });
      if (slot.allowed) {
        try {
          registerPendingAutomatedSend(targetInstance, params.remoteJid, replyText);
          const sendRes = await channel.sendMessage(params.remoteJid, replyText, targetInstance);
          const msgId =
            sendRes?.messageId ||
            `appt-rescheduled-${appt.id}-${Date.now()}`;
          if (slot.governed && sendRes?.ok !== false) {
            await recordMessageAck({
              clientId: params.clientId,
              instanceName: targetInstance,
              messageId: msgId,
              remoteJid: params.remoteJid,
              ackLevel: "sent",
            }).catch(() => null);
          }
          await safeRegisterAiSend(msgId);
          const sess = params.sessionId
            ? { sessionId: params.sessionId }
            : await findOrCreateContactSession(params.clientId, params.remoteJid, targetInstance);
          await persistOutgoingMessage({
            sessionId: sess?.sessionId || null,
            remoteJid: params.remoteJid,
            instanceName: targetInstance,
            msgId,
            text: replyText,
            clientId: params.clientId,
          });
        } catch (err: unknown) {
          console.warn("[appointment-worker] falha ao responder remarcação confirmada:", err instanceof Error ? err.message : String(err));
        } finally {
          slot.release();
        }
      }
    }

    return {
      handled: true,
      action: "confirmed",
      appointmentId: appt.id,
      replyText,
    };
  }

  if (!intent) {
    return { handled: false };
  }

  if (intent === "confirm") {
    await persistAppointmentAttendanceState({
      appointmentId: appt.id,
      clientId: params.clientId,
      existingMetadata: appt.metadata,
      existingNotes: appt.notes,
      attendanceStatus: "confirmed_by_lead",
      attendanceConfirmedAt: nowIso,
      noteTag: "[CONFIRMADO_LEAD]",
      extraMetadata: {
        awaiting_reply_type: null,
        offered_slots: null,
      },
    });

    const dataBr = fmtDateBR(appt.start_at);
    const horaBr = fmtTimeBR(appt.start_at);
    const replyText = `Perfeito! Presença confirmada para ${dataBr} às ${horaBr}. Te esperamos lá!`;

    if (targetInstance) {
      const slot = await acquireAppointmentDispatchSlot({
        clientId: params.clientId,
        instanceName: targetInstance,
        kind: "inbound_reply",
        remoteJid: params.remoteJid,
      });
      if (slot.allowed) {
        try {
          registerPendingAutomatedSend(targetInstance, params.remoteJid, replyText);
          const sendRes = await channel.sendMessage(params.remoteJid, replyText, targetInstance);
          const msgId =
            sendRes?.messageId ||
            `appt-confirm-${appt.id}-${Date.now()}`;
          if (slot.governed && sendRes?.ok !== false) {
            await recordMessageAck({
              clientId: params.clientId,
              instanceName: targetInstance,
              messageId: msgId,
              remoteJid: params.remoteJid,
              ackLevel: "sent",
            }).catch(() => null);
          }
          await safeRegisterAiSend(msgId);
          const sess = params.sessionId
            ? { sessionId: params.sessionId }
            : await findOrCreateContactSession(params.clientId, params.remoteJid, targetInstance);
          await persistOutgoingMessage({
            sessionId: sess?.sessionId || null,
            remoteJid: params.remoteJid,
            instanceName: targetInstance,
            msgId,
            text: replyText,
            clientId: params.clientId,
          });
        } catch (err: unknown) {
          console.warn("[appointment-worker] falha ao responder confirmação:", err instanceof Error ? err.message : String(err));
        } finally {
          slot.release();
        }
      } else {
        console.warn("[appointment-worker] resposta de confirmação adiada pelo governador:", slot.reason);
      }
    }

    return {
      handled: true,
      action: "confirmed",
      appointmentId: appt.id,
      replyText,
    };
  }

  // intent === "reschedule"
  const slots = await suggestTwoFreeSlotsForAppointment({
    clientId: params.clientId,
    agentId: appt.agent_id,
    nowDate,
  });

  await persistAppointmentAttendanceState({
    appointmentId: appt.id,
    clientId: params.clientId,
    existingMetadata: appt.metadata,
    existingNotes: appt.notes,
    attendanceStatus: "reschedule_requested",
    noteTag: "[REMARCAR_SOLICITADO]",
    extraMetadata: {
      awaiting_reply_type: slots.length > 0 ? "reschedule_slot" : null,
      offered_slots: slots,
    },
  });

  const replyText =
    slots.length >= 2
      ? `Sem problemas, vamos remarcar! Tenho estes 2 horários livres:\n1) ${slots[0].label}\n2) ${slots[1].label}\n\nQual deles fica melhor pra você? (Ou me fale outro dia e horário de preferência.)`
      : slots.length === 1
        ? `Sem problemas, vamos remarcar! Tenho este horário livre:\n1) ${slots[0].label}\n\nFica bom pra você ou prefere outro dia/horário?`
        : "Sem problemas, vamos remarcar! Qual dia e horário ficam melhores pra você?";

  if (targetInstance) {
    const slot = await acquireAppointmentDispatchSlot({
      clientId: params.clientId,
      instanceName: targetInstance,
      kind: "inbound_reply",
      remoteJid: params.remoteJid,
    });
    if (slot.allowed) {
      try {
        registerPendingAutomatedSend(targetInstance, params.remoteJid, replyText);
        const sendRes = await channel.sendMessage(params.remoteJid, replyText, targetInstance);
        const msgId =
          sendRes?.messageId ||
          `appt-reschedule-${appt.id}-${Date.now()}`;
        if (slot.governed && sendRes?.ok !== false) {
          await recordMessageAck({
            clientId: params.clientId,
            instanceName: targetInstance,
            messageId: msgId,
            remoteJid: params.remoteJid,
            ackLevel: "sent",
          }).catch(() => null);
        }
        await safeRegisterAiSend(msgId);
        const sess = params.sessionId
          ? { sessionId: params.sessionId }
          : await findOrCreateContactSession(params.clientId, params.remoteJid, targetInstance);
        await persistOutgoingMessage({
          sessionId: sess?.sessionId || null,
          remoteJid: params.remoteJid,
          instanceName: targetInstance,
          msgId,
          text: replyText,
          clientId: params.clientId,
        });
      } catch (err: unknown) {
        console.warn("[appointment-worker] falha ao responder remarcação:", err instanceof Error ? err.message : String(err));
      } finally {
        slot.release();
      }
    } else {
      console.warn("[appointment-worker] resposta de remarcação adiada pelo governador:", slot.reason);
    }
  }

  return {
    handled: true,
    action: "reschedule_offered",
    appointmentId: appt.id,
    replyText,
    slots,
  };
}

/**
 * Variáveis disponíveis no template do reminder, além das padrão de
 * template-vars (renderTemplate suporta `{nome}`, etc se passado em vars).
 */
async function buildReminderVars(appt: AppointmentRow, tz: string): Promise<Record<string, string>> {
  const conf = appt.conference_data || {};
  const meta = (appt.metadata || {}) as Record<string, unknown>;
  const meetLink: string =
    conf.entryPoints?.find((e) => e?.entryPointType === "video")?.uri ||
    conf.hangoutLink ||
    (typeof meta.meet_link === "string" ? meta.meet_link : "") ||
    "";

  const vars: Record<string, string> = {
    hora_agendamento: fmtTimeBR(appt.start_at, tz),
    data_agendamento: fmtDateBR(appt.start_at, tz),
    servico: appt.service_name || appt.title || "seu atendimento",
    titulo: appt.title,
    meet_link: meetLink,
    local: appt.location || "",
    google_link: appt.html_link || "",
  };

  const attendeeName = typeof meta.attendee_name === "string" ? meta.attendee_name.trim() : "";
  if (attendeeName) vars["nome"] = attendeeName;

  if (appt.lead_id) {
    let r = await supabase
      .from("leads_extraidos")
      .select("nome_negocio, ramo_negocio, telefone, email, endereco, website, observacoes, instagram, facebook")
      .eq("id", appt.lead_id)
      .eq("client_id", appt.client_id)
      .maybeSingle();
    if (r.error) {
      r = await supabase
        .from("leads_extraidos")
        .select("nome_negocio, ramo_negocio, telefone")
        .eq("id", appt.lead_id)
        .eq("client_id", appt.client_id)
        .maybeSingle();
    }
    const lead = r.data as Record<string, string | null> | null;
    if (lead) {
      if (!vars["nome"]) vars["nome"] = lead.nome_negocio || "";
      vars["nome_negocio"] = lead.nome_negocio || "";
      vars["ramo_negocio"] = lead.ramo_negocio || "";
      vars["telefone"] = lead.telefone || appt.remote_jid.replace(/@.*$/, "");
      if (lead.email) vars["email"] = lead.email;
      if (lead.endereco) vars["endereco"] = lead.endereco;
      if (lead.website) vars["website"] = lead.website;
      if (lead.observacoes) vars["observacoes"] = lead.observacoes;
      if (lead.instagram) vars["instagram"] = lead.instagram;
      if (lead.facebook) vars["facebook"] = lead.facebook;
    }
  }
  if (!vars["nome"]) {
    const { data: ct } = await supabase
      .from("contacts")
      .select("push_name")
      .eq("remote_jid", appt.remote_jid)
      .eq("client_id", appt.client_id)
      .maybeSingle();
    if (ct?.push_name) vars["nome"] = ct.push_name;
  }
  if (!vars["nome"]) vars["nome"] = "";
  if (!vars["telefone"]) vars["telefone"] = appt.remote_jid.replace(/@.*$/, "");
  return vars;
}

type BoundedAppointmentResult = {
  data: unknown;
  error: { message: string } | null;
};

type BoundedAppointmentQuery = PromiseLike<BoundedAppointmentResult> & {
  order?: (column: string, options?: { ascending?: boolean }) => BoundedAppointmentQuery;
  limit?: (count: number) => BoundedAppointmentQuery;
};

const APPOINTMENT_WORKER_TICK_LIMIT = 200;

async function applyDeterministicBounds(
  query: BoundedAppointmentQuery,
  orderColumn: string,
): Promise<BoundedAppointmentResult> {
  let bounded = query;
  if (typeof bounded.order === "function") {
    bounded = bounded.order(orderColumn, { ascending: true });
  }
  if (typeof bounded.limit === "function") {
    bounded = bounded.limit(APPOINTMENT_WORKER_TICK_LIMIT);
  }
  return bounded;
}

/**
 * Tick principal de lembretes. Roda em loop a cada 60s.
 */
export async function tickReminders(): Promise<{ checked: number; sent: number; ownerAlerts?: number; errors: number }> {
  if (!supabase) return { checked: 0, sent: 0, errors: 0 };

  const nowMs = Date.now();
  const lookahead = new Date(nowMs + 25 * 3600 * 1000).toISOString();
  const minStart = new Date(nowMs - 60_000).toISOString();

  const fullSelect =
    "id, client_id, agent_id, lead_id, remote_jid, instance_name, title, service_name, start_at, end_at, status, reminders_sent, google_event_id, metadata, description, attendance_confirmed_at, attendance_status, notes";
  const baseSelect =
    "id, client_id, agent_id, lead_id, remote_jid, instance_name, title, service_name, start_at, end_at, status, reminders_sent, google_event_id, metadata, description";

  let appts: AppointmentRow[] | null = null;
  let error: { message: string } | null = null;

  const firstQuery = supabase
    .from("appointments")
    .select(fullSelect)
    .eq("status", "confirmed")
    .gt("start_at", minStart)
    .lt("start_at", lookahead) as unknown as BoundedAppointmentQuery;
  const firstRes = await applyDeterministicBounds(firstQuery, "start_at");

  if (firstRes.error) {
    const fallbackQuery = supabase
      .from("appointments")
      .select(baseSelect)
      .eq("status", "confirmed")
      .gt("start_at", minStart)
      .lt("start_at", lookahead) as unknown as BoundedAppointmentQuery;
    const fallbackRes = await applyDeterministicBounds(fallbackQuery, "start_at");
    appts = (fallbackRes.data as AppointmentRow[] | null) || null;
    error = fallbackRes.error;
  } else {
    appts = (firstRes.data as AppointmentRow[] | null) || null;
  }

  if (error) {
    console.error("[appointment-worker] erro lendo appointments:", error.message);
    return { checked: 0, sent: 0, errors: 1 };
  }

  let sent = 0;
  let ownerAlerts = 0;
  let errors = 0;
  const checked = appts?.length || 0;
  const agentCfgCache = new Map<number, SchedulerConfig>();
  const activeClientCache = new Map<string, boolean>();

  for (const appt of appts || []) {
    if (!appt.remote_jid || appt.remote_jid.startsWith("google:")) continue;
    if (!appt.instance_name) continue;
    if (appt.client_id) {
      let active = activeClientCache.get(appt.client_id);
      if (active === undefined) {
        active = await isClientActiveCached(appt.client_id);
        activeClientCache.set(appt.client_id, active);
      }
      if (!active) continue;
    }
    if (!(await isInstanceOwnedByClient(appt.instance_name, appt.client_id))) {
      errors++;
      console.error(`[appointment-worker] instância "${appt.instance_name}" não pertence ao client_id do appointment ${appt.id}`);
      continue;
    }
    if (await isLeadOptedOut(appt.client_id, appt.remote_jid)) {
      continue;
    }

    let cfg: SchedulerConfig = {};
    if (appt.agent_id) {
      if (agentCfgCache.has(appt.agent_id)) {
        cfg = agentCfgCache.get(appt.agent_id)!;
      } else {
        const { data: ag } = await supabase
          .from("agent_settings")
          .select("scheduler_config")
          .eq("id", appt.agent_id)
          .eq("client_id", appt.client_id)
          .maybeSingle();
        cfg = (ag?.scheduler_config || {}) as SchedulerConfig;
        agentCfgCache.set(appt.agent_id, cfg);
      }
    }

    const customReminders = appt.metadata?.custom_reminders;
    const reminders: ReminderSpec[] = Array.isArray(customReminders)
      ? (customReminders as ReminderSpec[])
      : (cfg.reminders || []);

    const tz = cfg.business_hours?.tz || "America/Sao_Paulo";
    const sentAlready = new Set(appt.reminders_sent || []);
    const startMs = new Date(appt.start_at).getTime();

    for (const rem of reminders) {
      const key = reminderKey(rem.offset_minutes);
      if (!shouldSendReminder({
        status: appt.status,
        startMs,
        nowMs,
        offsetMinutes: rem.offset_minutes,
        alreadySent: sentAlready.has(key),
      })) continue;

      const previousSent = [...(appt.reminders_sent || [])];
      const newSent = [...previousSent, key];
      const { data: claimed, error: claimErr } = await supabase
        .from("appointments")
        .update({ reminders_sent: newSent })
        .eq("id", appt.id)
        .eq("client_id", appt.client_id)
        .eq("status", "confirmed")
        .eq("reminders_sent", JSON.stringify(previousSent))
        .not("reminders_sent", "cs", JSON.stringify([key]))
        .select("id")
        .maybeSingle();

      if (claimErr || !claimed) {
        continue;
      }

      try {
        const slot = await acquireAppointmentDispatchSlot({
          clientId: appt.client_id,
          instanceName: appt.instance_name,
          kind: "followup",
          remoteJid: appt.remote_jid,
        });
        if (!slot.allowed) {
          throw new Error(slot.reason || "Lembrete bloqueado pelo governador Anti-Ban");
        }
        try {
          const vars = await buildReminderVars(appt, tz);
          const renderedBase = renderTemplate(
            rem.message || "{nome}, lembrete do seu agendamento às {hora_agendamento}.",
            { variables: vars, nome_negocio: vars.nome_negocio, telefone: vars.telefone, push_name: vars.nome }
          );
          const message = ensureReminderConfirmationPrompt(renderedBase, rem.offset_minutes);
          registerPendingAutomatedSend(appt.instance_name, appt.remote_jid, message);

          const result = await channel.sendMessage(appt.remote_jid, message, appt.instance_name);
          if (!result || result.ok === false) {
            throw new Error(result?.error || "Provider recusou o envio do lembrete");
          }
          appt.reminders_sent = newSent;
          sentAlready.add(key);
          sent++;
          if (
            rem.offset_minutes >= CONFIRMATION_WINDOW_MIN_MINUTES &&
            rem.offset_minutes <= CONFIRMATION_WINDOW_MAX_MINUTES
          ) {
            const nextMeta = {
              ...(appt.metadata && typeof appt.metadata === "object" ? appt.metadata : {}),
              awaiting_reply_type: "confirm_or_reschedule",
            };
            appt.metadata = nextMeta;
            await supabase
              .from("appointments")
              .update({ metadata: nextMeta })
              .eq("id", appt.id)
              .eq("client_id", appt.client_id)
              .then(() => {}, () => {});
          }
          console.log(`[REMINDER] enviado ${key} pra ${appt.remote_jid} (appt ${appt.id})`);

          try {
            const msgId =
              result.messageId ||
              `reminder-${appt.id}-${key}-${Date.now()}`;
            if (slot.governed) {
              await recordMessageAck({
                clientId: appt.client_id,
                instanceName: appt.instance_name,
                messageId: msgId,
                remoteJid: appt.remote_jid,
                ackLevel: "sent",
              }).catch(() => null);
            }
            await safeRegisterAiSend(msgId);
            const sess = await findOrCreateContactSession(appt.client_id, appt.remote_jid, appt.instance_name);
            await persistOutgoingMessage({
              sessionId: sess?.sessionId || null,
              remoteJid: appt.remote_jid,
              instanceName: appt.instance_name,
              msgId,
              text: message,
              clientId: appt.client_id,
            });
          } catch (persistErr: unknown) {
            console.warn(
              `[REMINDER] enviado mas falhou ao salvar no histórico (appt ${appt.id}):`,
              persistErr instanceof Error ? persistErr.message : String(persistErr),
            );
          }
        } finally {
          slot.release();
        }
      } catch (e: unknown) {
        errors++;
        console.error(`[REMINDER] falha enviando ${key} pra ${appt.id}:`, e instanceof Error ? e.message : String(e));
        const { data: rolledBack } = await supabase
          .from("appointments")
          .update({ reminders_sent: previousSent })
          .eq("id", appt.id)
          .eq("client_id", appt.client_id)
          .eq("reminders_sent", JSON.stringify(newSent))
          .select("id")
          .maybeSingle();
        if (!rolledBack) {
          console.warn(`[REMINDER] rollback ignorado para ${appt.id}/${key}: estado mudou após a falha; mantendo fail-closed.`);
        }
      }
    }

    // Alerta anti-no-show no WhatsApp do dono se faltam <= 2h e o lead ainda não confirmou presença
    const msUntilStart = startMs - nowMs;
    if (
      msUntilStart > 0 &&
      msUntilStart <= 2 * 3600_000 &&
      !isAppointmentConfirmedByLead(appt) &&
      !sentAlready.has(OWNER_UNCONFIRMED_2H_KEY)
    ) {
      const ownerJid = await resolveOwnerPhoneForAppointment(appt.client_id, cfg);
      if (ownerJid) {
        const prevSentOwner = [...(appt.reminders_sent || [])];
        const nextSentOwner = [...prevSentOwner, OWNER_UNCONFIRMED_2H_KEY];
        const { data: claimedOwner } = await supabase
          .from("appointments")
          .update({ reminders_sent: nextSentOwner })
          .eq("id", appt.id)
          .eq("client_id", appt.client_id)
          .eq("status", "confirmed")
          .eq("reminders_sent", JSON.stringify(prevSentOwner))
          .not("reminders_sent", "cs", JSON.stringify([OWNER_UNCONFIRMED_2H_KEY]))
          .select("id")
          .maybeSingle();

        if (claimedOwner) {
          try {
            const ownerSlot = await acquireAppointmentDispatchSlot({
              clientId: appt.client_id,
              instanceName: appt.instance_name,
              kind: "followup",
              remoteJid: ownerJid,
            });
            if (!ownerSlot.allowed) {
              throw new Error(ownerSlot.reason || "Alerta de no-show bloqueado pelo governador Anti-Ban");
            }
            try {
              const vars = await buildReminderVars(appt, tz);
              const leadLabel = vars.nome || vars.nome_negocio || vars.telefone;
              const alertText = [
                `⚠️ *AGENDAMENTO SEM CONFIRMAÇÃO (menos de 2h)*`,
                `👤 Lead: *${leadLabel}*`,
                `📱 WhatsApp: ${vars.telefone}`,
                `📅 Horário: ${vars.data_agendamento} às ${vars.hora_agendamento}`,
                `👉 O lead ainda não respondeu confirmando presença. Vale um toque rápido para evitar no-show!`,
              ].join("\n");

              registerPendingAutomatedSend(appt.instance_name, ownerJid, alertText);
              const alertRes = await channel.sendMessage(ownerJid, alertText, appt.instance_name);
              if (!alertRes || alertRes.ok === false) {
                throw new Error(alertRes?.error || "Falha ao alertar dono");
              }
              if (ownerSlot.governed && alertRes.messageId) {
                await recordMessageAck({
                  clientId: appt.client_id,
                  instanceName: appt.instance_name,
                  messageId: alertRes.messageId,
                  remoteJid: ownerJid,
                  ackLevel: "sent",
                }).catch(() => null);
              }
              if (alertRes.messageId) await safeRegisterAiSend(alertRes.messageId);
              appt.reminders_sent = nextSentOwner;
              sentAlready.add(OWNER_UNCONFIRMED_2H_KEY);
              ownerAlerts++;
            } finally {
              ownerSlot.release();
            }
          } catch (ownerErr: unknown) {
            errors++;
            console.warn(
              `[REMINDER] falha ao alertar dono sobre no-show iminente (appt ${appt.id}):`,
              ownerErr instanceof Error ? ownerErr.message : String(ownerErr),
            );
            await supabase
              .from("appointments")
              .update({ reminders_sent: prevSentOwner })
              .eq("id", appt.id)
              .eq("client_id", appt.client_id)
              .eq("reminders_sent", JSON.stringify(nextSentOwner));
          }
        }
      }
    }
  }

  return ownerAlerts > 0
    ? { checked, sent, ownerAlerts, errors }
    : { checked, sent, errors };
}

/**
 * Tick de auto-promote do kanban. Roda a cada 5min.
 * - Agendamentos CONFIRMADOS pelo lead: promove para estágio terminal positivo normalmente.
 * - Agendamentos NÃO CONFIRMADOS: NÃO promove para "Fechado/Ganho"; marca `pending_review`
 *   e envia mensagem amigável de recuperação de no-show oferecendo 2 horários livres.
 */
export async function tickAutoPromote(): Promise<{ promoted: number; pendingReview: number; errors: number }> {
  if (!supabase) return { promoted: 0, pendingReview: 0, errors: 0 };

  const nowMs = Date.now();
  const minPast = new Date(nowMs - 24 * 3600 * 1000).toISOString();
  const maxPast = new Date(nowMs - 30 * 60_000).toISOString();

  const fullSelect =
    "id, client_id, agent_id, lead_id, remote_jid, instance_name, title, service_name, start_at, end_at, status, metadata, description, attendance_confirmed_at, attendance_status, notes";
  const baseSelect =
    "id, client_id, agent_id, lead_id, remote_jid, instance_name, title, service_name, start_at, end_at, status, metadata, description";

  let appts: AppointmentRow[] | null = null;
  const firstQuery = supabase
    .from("appointments")
    .select(fullSelect)
    .eq("status", "confirmed")
    .gte("end_at", minPast)
    .lte("end_at", maxPast) as unknown as BoundedAppointmentQuery;
  const firstRes = await applyDeterministicBounds(firstQuery, "end_at");

  if (firstRes.error) {
    const fallbackQuery = supabase
      .from("appointments")
      .select(baseSelect)
      .eq("status", "confirmed")
      .gte("end_at", minPast)
      .lte("end_at", maxPast) as unknown as BoundedAppointmentQuery;
    const fallbackRes = await applyDeterministicBounds(fallbackQuery, "end_at");
    appts = (fallbackRes.data as AppointmentRow[] | null) || null;
  } else {
    appts = (firstRes.data as AppointmentRow[] | null) || null;
  }

  let promoted = 0;
  let pendingReview = 0;
  let errors = 0;
  const schedCache = new Map<number, SchedulerConfig>();
  const colsCache = new Map<string, Array<{ status_key: string; label: string; order_index: number }>>();
  const activeClientCache = new Map<string, boolean>();

  for (const appt of appts || []) {
    try {
      if (isAppointmentPendingReview(appt)) continue;
      if (appt.client_id) {
        let active = activeClientCache.get(appt.client_id);
        if (active === undefined) {
          active = await isClientActiveCached(appt.client_id);
          activeClientCache.set(appt.client_id, active);
        }
        if (!active) continue;
      }

      let sched: SchedulerConfig = {};
      if (appt.agent_id) {
        if (schedCache.has(appt.agent_id)) {
          sched = schedCache.get(appt.agent_id)!;
        } else {
          const { data: ag } = await supabase
            .from("agent_settings")
            .select("scheduler_config")
            .eq("id", appt.agent_id)
            .eq("client_id", appt.client_id)
            .maybeSingle();
          sched = (ag?.scheduler_config || {}) as SchedulerConfig;
          schedCache.set(appt.agent_id, sched);
        }
      }
      const promoteAfterMin = sched.auto_promote_kanban_after_minutes ?? 30;
      if (sched.auto_promote_disabled) continue;
      const dueAt = new Date(appt.end_at).getTime() + promoteAfterMin * 60_000;
      if (nowMs < dueAt) continue;

      // Proteção Anti-No-Show: NÃO promove cegamente agendamentos não confirmados para "Fechado/Ganho"
      if (!isAppointmentConfirmedByLead(appt)) {
        const claimNowIso = new Date(nowMs).toISOString();
        const baseMeta =
          appt.metadata && typeof appt.metadata === "object" ? { ...appt.metadata } : {};
        const claimMeta: Record<string, unknown> = {
          ...baseMeta,
          attendance_status: "pending_review",
          attendance_updated_at: claimNowIso,
        };

        // Claim atômico para impedir recuperação duplicada por workers concorrentes
        let claimedRecovery = false;
        const claimBase = supabase
          .from("appointments")
          .update({
            attendance_status: "pending_review",
            metadata: claimMeta,
            updated_at: claimNowIso,
          })
          .eq("id", appt.id)
          .eq("client_id", appt.client_id)
          .eq("status", "confirmed");
        interface GuardedClaimChain {
          or?: (expr: string) => GuardedClaimChain;
          neq?: (col: string, val: unknown) => GuardedClaimChain;
          select: (cols: string) => {
            maybeSingle: () => Promise<{
              data?: { id?: unknown } | null;
              error?: { message?: string } | null;
            }>;
          };
        }
        const claimChain = claimBase as unknown as GuardedClaimChain;
        const claimGuarded =
          typeof claimChain.or === "function"
            ? claimChain.or("attendance_status.is.null,attendance_status.neq.pending_review")
            : typeof claimChain.neq === "function"
              ? claimChain.neq("attendance_status", "pending_review")
              : claimChain;
        const claimRes = await claimGuarded.select("id").maybeSingle();
        if (!claimRes.error) {
          claimedRecovery = Boolean(claimRes.data);
        } else {
          // Fallback quando coluna `attendance_status` ainda não existe
          const prevNotes = String(appt.notes || "").trim();
          if (/\[PENDING_REVIEW/i.test(prevNotes) || baseMeta.attendance_status === "pending_review") {
            claimedRecovery = false;
          } else {
            const noteEntry = `[PENDING_REVIEW] ${claimNowIso}`;
            const mergedNotes = prevNotes ? `${prevNotes}\n${noteEntry}` : noteEntry;
            const fb1 = await supabase
              .from("appointments")
              .update({ notes: mergedNotes, metadata: claimMeta, updated_at: claimNowIso })
              .eq("id", appt.id)
              .eq("client_id", appt.client_id)
              .eq("status", "confirmed")
              .select("id")
              .maybeSingle();
            if (!fb1.error) {
              claimedRecovery = Boolean(fb1.data);
            } else {
              const fb2 = await supabase
                .from("appointments")
                .update({ metadata: claimMeta, updated_at: claimNowIso })
                .eq("id", appt.id)
                .eq("client_id", appt.client_id)
                .eq("status", "confirmed")
                .select("id")
                .maybeSingle();
              claimedRecovery = !fb2.error && Boolean(fb2.data);
            }
          }
        }
        if (!claimedRecovery) continue;

        if (appt.remote_jid && !appt.remote_jid.startsWith("google:") && appt.instance_name) {
          const optedOut = await isLeadOptedOut(appt.client_id, appt.remote_jid);
          const owned = !optedOut && (await isInstanceOwnedByClient(appt.instance_name, appt.client_id));
          if (owned) {
            const slots = await suggestTwoFreeSlotsForAppointment({
              clientId: appt.client_id,
              agentId: appt.agent_id,
              nowDate: new Date(nowMs),
            });
            if (slots.length > 0) {
              await supabase
                .from("appointments")
                .update({
                  metadata: {
                    ...claimMeta,
                    awaiting_reply_type: "reschedule_slot",
                    offered_slots: slots,
                  },
                })
                .eq("id", appt.id)
                .eq("client_id", appt.client_id)
                .then(() => {}, () => {});
            }
            const tz = sched.business_hours?.tz || "America/Sao_Paulo";
            const horaOriginal = fmtTimeBR(appt.start_at, tz);
            const recoveryMsg =
              slots.length >= 2
                ? `Oi! Vi que não conseguimos confirmar nosso horário de ${horaOriginal}. Sem problemas — se quiser reagendar, separei estes 2 horários livres:\n1) ${slots[0].label}\n2) ${slots[1].label}\n\nQual funciona melhor pra você?`
                : slots.length === 1
                  ? `Oi! Vi que não conseguimos confirmar nosso horário de ${horaOriginal}. Sem problemas — tenho este horário livre: ${slots[0].label}. Quer remarcar ou prefere outro dia?`
                  : `Oi! Vi que não conseguimos confirmar nosso horário de ${horaOriginal}. Sem problemas — quer escolher um novo dia e horário para reagendarmos?`;

            try {
              const recSlot = await acquireAppointmentDispatchSlot({
                clientId: appt.client_id,
                instanceName: appt.instance_name,
                kind: "followup",
                remoteJid: appt.remote_jid,
              });
              if (!recSlot.allowed) {
                console.warn(`[auto-promote] recuperação no-show adiada pelo governador (appt ${appt.id}): ${recSlot.reason}`);
              } else {
                try {
                  registerPendingAutomatedSend(appt.instance_name, appt.remote_jid, recoveryMsg);
                  const sendRes = await channel.sendMessage(appt.remote_jid, recoveryMsg, appt.instance_name);
                  if (sendRes && sendRes.ok !== false) {
                    const msgId = sendRes.messageId || `noshow-recovery-${appt.id}-${Date.now()}`;
                    if (recSlot.governed) {
                      await recordMessageAck({
                        clientId: appt.client_id,
                        instanceName: appt.instance_name,
                        messageId: msgId,
                        remoteJid: appt.remote_jid,
                        ackLevel: "sent",
                      }).catch(() => null);
                    }
                    await safeRegisterAiSend(msgId);
                    const sess = await findOrCreateContactSession(appt.client_id, appt.remote_jid, appt.instance_name);
                    await persistOutgoingMessage({
                      sessionId: sess?.sessionId || null,
                      remoteJid: appt.remote_jid,
                      instanceName: appt.instance_name,
                      msgId,
                      text: recoveryMsg,
                      clientId: appt.client_id,
                    });
                  }
                } finally {
                  recSlot.release();
                }
              }
            } catch (recErr: unknown) {
              console.warn(
                `[auto-promote] falha ao enviar recuperação de no-show (appt ${appt.id}):`,
                recErr instanceof Error ? recErr.message : String(recErr),
              );
            }
          }
        }

        pendingReview++;
        continue;
      }

      // Agendamento confirmado pelo lead -> promove normalmente
      const { data: claimedAppt } = await supabase
        .from("appointments")
        .update({ status: "completed", completed_at: new Date().toISOString() })
        .eq("id", appt.id)
        .eq("client_id", appt.client_id)
        .eq("status", "confirmed")
        .select("id")
        .maybeSingle();
      if (!claimedAppt) continue;

      if (appt.lead_id) {
        let cols = colsCache.get(appt.client_id);
        if (!cols) {
          const { data: fetchedCols } = await supabase
            .from("kanban_columns")
            .select("status_key, label, order_index")
            .eq("client_id", appt.client_id)
            .order("order_index", { ascending: true });
          cols = (fetchedCols || []) as Array<{ status_key: string; label: string; order_index: number }>;
          colsCache.set(appt.client_id, cols);
        }

        let targetKey: string | null = null;
        const configuredTo = String(sched.auto_promote_to_status || "").trim();
        const configuredFrom = String(sched.auto_promote_from_status || "").trim();

        if (configuredTo) {
          const toCol = (cols || []).find((c) => c.status_key === configuredTo);
          if (!toCol) {
            console.warn(`[auto-promote] coluna destino "${configuredTo}" não existe no kanban do cliente ${appt.client_id}`);
          } else if (configuredFrom) {
            const { data: leadNow } = await supabase
              .from("leads_extraidos")
              .select("status")
              .eq("id", appt.lead_id)
              .eq("client_id", appt.client_id)
              .maybeSingle();
            if ((leadNow?.status || "") === configuredFrom) targetKey = configuredTo;
          } else {
            targetKey = configuredTo;
          }
        } else {
          const positiveRegex = /atendido|fechado|concluido|realizado|comprou|completed|contratado|ganho/i;
          const negativeRegex = /sem_interesse|descartado|perdido|cancelado|recusou|no_show/i;
          const positives = (cols || []).filter((c) =>
            positiveRegex.test(c.status_key) && !negativeRegex.test(c.status_key),
          );
          const target = positives.sort((a, b) => b.order_index - a.order_index)[0];
          targetKey = target?.status_key || null;
        }

        if (targetKey) {
          await supabase
            .from("leads_extraidos")
            .update({ status: targetKey })
            .eq("id", appt.lead_id)
            .eq("client_id", appt.client_id);

          const reasonText = `Auto-movido pós-atendimento confirmado (appointment ${appt.id} concluído ${promoteAfterMin}min após end_at).`;
          await supabase.from("historico_ia_leads").insert({
            client_id: appt.client_id,
            remote_jid: appt.remote_jid || null,
            status_antigo: configuredFrom || null,
            status_novo: targetKey,
            razao: reasonText,
            resumo: reasonText,
            batch_id: `appt-promote-${appt.id}`,
          }).then(({ error: histErr }) => {
            if (histErr) console.warn("[auto-promote] hist insert falhou:", histErr.message);
          });
        }
      }

      promoted++;
    } catch (e: unknown) {
      errors++;
      console.error(`[auto-promote] falha em appt ${appt.id}:`, e instanceof Error ? e.message : String(e));
    }
  }

  return { promoted, pendingReview, errors };
}
