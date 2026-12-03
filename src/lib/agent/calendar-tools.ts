import { google } from "googleapis";
import { supabaseAdmin as supabase } from "@/lib/supabase_admin";
import { getOAuthClientForAgentOptions, isInvalidGrantError } from "@/lib/google-calendar";
import {
  calculateFreeSlots,
  hasAgentOverlapConflict,
  isDuplicateSlot,
  parseAgendaDateTime,
  rangesOverlap,
  resolveDayScheduleForDate,
  resolveTimezoneOffsetForDate,
} from "@/lib/agenda-logic";
import { buildLeadJidCandidates } from "@/lib/jid-utils";
import { normalizeBrPhoneDigits, toModern13DigitBrMobile } from "@/lib/br-crm-utils";
import { promoteLeadBySystemSignal } from "@/lib/organizer-realtime";
import { maskAddress, maskCnpj, maskCpf, maskEmail, maskJid } from "@/lib/pii";
import { cancelPendingFollowupsOnInbound } from "@/lib/followup-cancellation";
import { normalizeLeadReferral, normalizeServiceInterestTags, getServiceTagLabel } from "@/lib/proposals-shared";
import type { PreviewTrackRecord } from "@/lib/preview-tracking";
import type { CallLogEntry } from "./rag-tool";

export interface MeetingBriefingMapsDiscrepancy {
  score?: number | null;
  reasons: string[];
  hookText: string | null;
}

export interface MeetingBriefingLeadSection {
  nome: string | null;
  empresa: string | null;
  ramo: string | null;
  cidade: string | null;
  canal: string;
  telefoneMascarado: string;
  contatoMascarado: string;
  socioDecisor: string | null;
  canalWhatsapp: string | null;
}

export interface MeetingBriefingPainSection {
  dorVerbalizada: string | null;
  siteHealth: string | null;
  siteWeaknesses: string[];
  mapsDiscrepancy: MeetingBriefingMapsDiscrepancy | null;
  siteDiagnostico: string | null;
  notaGoogle: number | null;
  avaliacoesGoogle: number | null;
}

export interface MeetingBriefingPreviewSection {
  link_previa: string | null;
  previa_status: string | null;
  openCount: number;
  lastOpenedAt: string | null;
  totalDwellSeconds: number;
}

export interface MeetingBriefingObjectionsSection {
  items: string[];
  partnerPttSent: boolean;
  partnerPttSentAt: string | null;
}

export interface MeetingBriefingCommercialSection {
  recommendedTier: string | null;
  addOns: string[];
  estimatedValueBrl: number | null;
  indicacao: string | null;
}

export interface MeetingBriefingCollectedDataSection {
  cpfMascarado: string | null;
  cnpjMascarado: string | null;
  emailMascarado: string | null;
  enderecoMascarado: string | null;
  telefoneMascarado: string | null;
}

export interface MeetingBriefingQuickAccessSection {
  confirmedDateTime: string | null;
  startAtIso: string | null;
  endAtIso: string | null;
  durationMinutes: number;
  meetLink: string | null;
  chatDeepLink: string;
  appointmentId?: string | null;
}

export interface MeetingBriefing {
  lead: MeetingBriefingLeadSection;
  painDiagnosis: MeetingBriefingPainSection;
  previewEngagement: MeetingBriefingPreviewSection;
  objections: MeetingBriefingObjectionsSection;
  commercialInterest: MeetingBriefingCommercialSection;
  collectedData: MeetingBriefingCollectedDataSection;
  quickAccess: MeetingBriefingQuickAccessSection;
  generatedAtIso: string;
}

export interface BuildMeetingBriefingInput {
  remoteJid: string;
  channel?: string | null;
  leadRow?: Record<string, unknown> | null;
  contactRow?: Record<string, unknown> | null;
  callArgs?: Record<string, unknown>;
  previewTracking?: Partial<PreviewTrackRecord> & { totalDwellSeconds?: number } | null;
  objections?: string[];
  partnerPttSent?: boolean;
  commercialInterest?: {
    recommendedTier?: string | null;
    addOns?: string[];
    estimatedValueBrl?: number | null;
    indicacao?: string | null;
  };
  confirmedDateTime?: string | null;
  startAtIso?: string | null;
  endAtIso?: string | null;
  durationMinutes?: number;
  meetLink?: string | null;
  appointmentId?: string | null;
}

function readRecord(val: unknown): Record<string, unknown> {
  return val && typeof val === "object" && !Array.isArray(val) ? (val as Record<string, unknown>) : {};
}

function asCleanString(val: unknown): string | null {
  if (typeof val !== "string") return null;
  const trimmed = val.trim();
  return trimmed ? trimmed : null;
}

function asStringList(val: unknown): string[] {
  if (!Array.isArray(val)) return [];
  return val
    .map((item) => (typeof item === "string" ? item.trim() : ""))
    .filter((item) => Boolean(item));
}

function asFiniteNumber(val: unknown): number | null {
  if (val === null || val === undefined || val === "") return null;
  const n = typeof val === "number" ? val : Number(val);
  return Number.isFinite(n) ? n : null;
}

function maskPhoneOrJid(raw: string | null | undefined): string {
  const clean = String(raw || "").trim();
  if (!clean) return "";
  if (clean.includes("@")) return maskJid(clean);
  const digits = clean.replace(/\D/g, "");
  if (digits.length >= 8) return maskJid(digits);
  return maskJid(clean);
}

function resolveChannelLabel(remoteJid: string, explicitChannel?: string | null): string {
  const lower = String(explicitChannel || "").trim().toLowerCase();
  if (lower === "instagram" || remoteJid.startsWith("ig:")) return "Instagram";
  if (lower === "whatsapp" || remoteJid.includes("@s.whatsapp.net") || remoteJid.includes("@lid")) {
    return "WhatsApp";
  }
  return explicitChannel ? String(explicitChannel).trim() : "WhatsApp";
}

function extractMapsDiscrepancy(
  enr: Record<string, unknown>,
  bd: Record<string, unknown>,
): MeetingBriefingMapsDiscrepancy | null {
  const raw = enr.mapsDiscrepancy ?? bd.mapsDiscrepancy ?? bd.maps_discrepancy;
  if (!raw) return null;
  if (typeof raw === "string") {
    const clean = raw.trim();
    return clean ? { reasons: [], hookText: clean } : null;
  }
  if (typeof raw === "object" && !Array.isArray(raw)) {
    const obj = raw as Record<string, unknown>;
    const reasons = asStringList(obj.reasons);
    const hookText = asCleanString(obj.hookText) ?? asCleanString(obj.summary);
    const score = asFiniteNumber(obj.score);
    if (!hookText && reasons.length === 0 && score === null) return null;
    return { score, reasons, hookText };
  }
  return null;
}

export function buildMeetingBriefing(input: BuildMeetingBriefingInput): MeetingBriefing {
  const lead = input.leadRow || {};
  const contact = input.contactRow || {};
  const callArgs = input.callArgs || {};
  const bd = readRecord(lead.business_details);
  const enr = readRecord(bd.enrichment);
  const overrides = readRecord(bd.crm_overrides);
  const previewDeploy = readRecord(bd.preview_deployment);
  const previewTrackBd = readRecord(bd.preview_tracking);
  const closerState = readRecord(bd.closer_state);

  const remoteJid = String(input.remoteJid || lead.remoteJid || "").trim();
  const phoneRaw =
    asCleanString(lead.telefone) ||
    asCleanString(contact.phone) ||
    (remoteJid && !remoteJid.startsWith("ig:") ? remoteJid.replace(/@.*$/, "") : null);

  const telefoneMascarado = maskPhoneOrJid(phoneRaw || remoteJid);
  const contatoMascarado = maskJid(remoteJid) || telefoneMascarado;

  const socioDecisor =
    asCleanString(overrides.socioDecisor) ||
    asCleanString(enr.socioDecisor) ||
    asCleanString(lead.owner_name) ||
    asCleanString(callArgs.nome) ||
    asCleanString(contact.push_name) ||
    asCleanString(contact.name);

  const empresa =
    asCleanString(callArgs.empresa) ||
    asCleanString(lead.nome_negocio) ||
    asCleanString(enr.empresaCurta);

  const ramo =
    asCleanString(overrides.servicoPrincipal) ||
    asCleanString(enr.servicoPrincipal) ||
    asCleanString(lead.ramo_negocio) ||
    asCleanString(lead.categoria);

  const cidadeParts = [
    asCleanString(lead.cidade) || asCleanString(enr.cidade),
    asCleanString(lead.uf) || asCleanString(enr.uf),
  ].filter(Boolean);
  const cidade = cidadeParts.length > 0 ? cidadeParts.join("/") : null;

  const dorVerbalizada =
    asCleanString(callArgs.resumo_necessidades) ||
    asCleanString(callArgs.necessidade) ||
    asCleanString(callArgs.dor) ||
    asCleanString(lead.reuniao_resumo) ||
    asCleanString(lead.observacoes);

  const siteHealth = asCleanString(enr.siteHealth) || asCleanString(lead.site_health);
  const siteWeaknesses = asStringList(enr.siteWeaknesses);
  const mapsDiscrepancy = extractMapsDiscrepancy(enr, bd);
  const siteDiagnostico = asCleanString(enr.siteDiagnostico) || asCleanString(enr.siteStatusLabel);

  const track = input.previewTracking;
  const openCount = Math.max(
    0,
    Math.floor(
      asFiniteNumber(track?.openCount) ??
        asFiniteNumber(previewTrackBd.openCount) ??
        asFiniteNumber(bd.preview_open_count) ??
        0,
    ),
  );
  const lastOpenedAt =
    asCleanString(track?.lastOpenedAt) ||
    asCleanString(previewTrackBd.lastOpenedAt) ||
    asCleanString(bd.preview_last_opened_at);
  const dwellMs =
    asFiniteNumber(track?.dwellMs) ??
    asFiniteNumber(previewTrackBd.dwellMs) ??
    asFiniteNumber(bd.preview_dwell_ms);
  const explicitSeconds = asFiniteNumber(track?.totalDwellSeconds) ?? asFiniteNumber(bd.preview_total_dwell_seconds);
  const totalDwellSeconds =
    explicitSeconds !== null
      ? Math.max(0, Math.round(explicitSeconds))
      : dwellMs !== null
        ? Math.max(0, Math.round(dwellMs / 1000))
        : 0;

  const rawObjections = [
    ...(input.objections || []),
    ...asStringList(callArgs.objecoes),
    ...asStringList(callArgs.objections),
    ...asStringList(bd.handled_objections),
    ...asStringList(closerState.handled_objections),
  ];
  const uniqueObjections = Array.from(new Set(rawObjections.filter(Boolean)));
  const partnerPttSentAt =
    asCleanString(bd.partner_ptt_sent_at) ||
    asCleanString(closerState.partner_ptt_sent_at);
  const partnerPttSent = Boolean(
    input.partnerPttSent ||
      partnerPttSentAt ||
      bd.partnerPttSent === true ||
      closerState.partner_ptt_sent === true,
  );

  const rawServiceTags = normalizeServiceInterestTags(bd.servicos_interesse);
  const tagLabels = rawServiceTags.map(getServiceTagLabel);
  const argAddOns = [
    ...asStringList(callArgs.add_ons),
    ...asStringList(callArgs.addOns),
    ...(input.commercialInterest?.addOns || []),
  ];
  const addOns = Array.from(new Set([...argAddOns, ...tagLabels]));

  const recommendedTier =
    asCleanString(input.commercialInterest?.recommendedTier) ||
    asCleanString(callArgs.tier_recomendado) ||
    asCleanString(callArgs.caminho_recomendado) ||
    asCleanString(closerState.recommended_tier) ||
    asCleanString(bd.recommended_tier);

  const estimatedValueBrl =
    input.commercialInterest?.estimatedValueBrl ??
    asFiniteNumber(callArgs.valor_estimado) ??
    asFiniteNumber(lead.valor_proposta) ??
    asFiniteNumber(bd.valor_proposta);

  const referral = normalizeLeadReferral(bd.indicacao ?? bd.indicado_por);
  const indicacao =
    asCleanString(input.commercialInterest?.indicacao) ||
    referral?.indicatedByName ||
    null;

  const cpfRaw = asCleanString(callArgs.cpf) || asCleanString(bd.cpf) || asCleanString(overrides.cpf);
  const cnpjRaw =
    asCleanString(callArgs.cnpj) ||
    asCleanString(overrides.cnpj) ||
    asCleanString(enr.cnpj) ||
    asCleanString(bd.cnpj);
  const emailRaw =
    asCleanString(callArgs.email) ||
    asCleanString(overrides.email) ||
    asCleanString(enr.emailValidado) ||
    asCleanString(lead.email);
  const enderecoRaw =
    asCleanString(callArgs.endereco) ||
    asCleanString(lead.endereco) ||
    asCleanString(enr.endereco);

  const confirmedDateTime =
    asCleanString(input.confirmedDateTime) ||
    asCleanString(callArgs.horario_confirmado) ||
    asCleanString(lead.reuniao_horario_confirmado) ||
    asCleanString(input.startAtIso);

  const chatDeepLink = remoteJid
    ? `/chat?jid=${encodeURIComponent(remoteJid)}`
    : "/chat";

  return {
    lead: {
      nome: asCleanString(callArgs.nome) || socioDecisor,
      empresa,
      ramo,
      cidade,
      canal: resolveChannelLabel(remoteJid, input.channel),
      telefoneMascarado,
      contatoMascarado,
      socioDecisor,
      canalWhatsapp: asCleanString(overrides.canalWhatsapp) || asCleanString(enr.whatsappChannelType),
    },
    painDiagnosis: {
      dorVerbalizada,
      siteHealth,
      siteWeaknesses,
      mapsDiscrepancy,
      siteDiagnostico,
      notaGoogle: asFiniteNumber(lead.avaliacao ?? lead.rating),
      avaliacoesGoogle: asFiniteNumber(lead.reviews),
    },
    previewEngagement: {
      link_previa:
        asCleanString(lead.link_previa) ||
        asCleanString(previewDeploy.trackedUrl) ||
        asCleanString(previewDeploy.url),
      previa_status: asCleanString(lead.previa_status),
      openCount,
      lastOpenedAt,
      totalDwellSeconds,
    },
    objections: {
      items: uniqueObjections,
      partnerPttSent,
      partnerPttSentAt,
    },
    commercialInterest: {
      recommendedTier,
      addOns,
      estimatedValueBrl,
      indicacao,
    },
    collectedData: {
      cpfMascarado: cpfRaw ? maskCpf(cpfRaw) : null,
      cnpjMascarado: cnpjRaw ? maskCnpj(cnpjRaw) : null,
      emailMascarado: emailRaw ? maskEmail(emailRaw) : null,
      enderecoMascarado: enderecoRaw ? maskAddress(enderecoRaw) : null,
      telefoneMascarado: telefoneMascarado || null,
    },
    quickAccess: {
      confirmedDateTime,
      startAtIso: input.startAtIso || null,
      endAtIso: input.endAtIso || null,
      durationMinutes: input.durationMinutes ?? 15,
      meetLink: input.meetLink || null,
      chatDeepLink,
      appointmentId: input.appointmentId ?? null,
    },
    generatedAtIso: new Date().toISOString(),
  };
}

export interface CalendarToolContext {
  callArgs: Record<string, unknown>;
  agentConfig: {
    id?: number;
    name?: string | null;
    role?: string | null;
    schedules?: unknown;
    is_24h?: boolean | null;
    options?: Record<string, unknown> | null;
    scheduler_config?: Record<string, unknown> | null;
  };
  clientId: string;
  remoteJid: string;
  instanceName: string;
  sessionId: string | null;
  isTestMode: boolean;
  calendarDuration: number;
  calendarAutoCapture: {
    empresa?: boolean;
    necessidade?: boolean;
    telefone?: boolean;
  };
  necessidadeLabel: string;
  leadRow: Record<string, unknown> | null;
  callLogs: CallLogEntry[];
  onMeetingScheduled?: (pauseAfterScheduleMinutes?: number) => void;
  meetingBriefing?: MeetingBriefing;
  skipOwnerSummary?: boolean;
}

function parseOAuthTokens(raw: unknown): { refresh_token?: string } | null {
  if (!raw) return null;
  if (typeof raw === "string") {
    try {
      return JSON.parse(raw) as { refresh_token?: string };
    } catch {
      return null;
    }
  }
  return typeof raw === "object" ? (raw as { refresh_token?: string }) : null;
}

function normalizeDigits(v: string | null | undefined): string {
  return (v || "").replace(/\D/g, "");
}

function isValidIsoDate(s: string): boolean {
  const m = String(s || "").match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return false;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return false;
  const dt = new Date(Date.UTC(y, mo - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d;
}

function resolveAgentTimeZone(agentConfig: { options?: Record<string, unknown> | null }): string {
  const opts = agentConfig.options || {};
  const bh = (opts.business_hours && typeof opts.business_hours === "object"
    ? opts.business_hours
    : null) as { tz?: unknown; timezone?: unknown } | null;
  const candidate = String(bh?.tz || bh?.timezone || opts.timezone || "").trim() || "America/Sao_Paulo";
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: candidate });
    return candidate;
  } catch {
    return "America/Sao_Paulo";
  }
}

function resolveCalendarId(agentConfig: { scheduler_config?: Record<string, unknown> | null }): string {
  const raw = agentConfig?.scheduler_config?.calendar_id;
  return typeof raw === "string" && raw.trim() ? raw.trim() : "primary";
}

function collectPhoneVariantsForJid(jidOrDigits: string | null | undefined): {
  exactCandidates: Set<string>;
  digitVariants: Set<string>;
} {
  const exactCandidates = new Set<string>();
  const digitVariants = new Set<string>();
  const raw = String(jidOrDigits || "").trim();
  if (!raw) return { exactCandidates, digitVariants };
  for (const cand of buildLeadJidCandidates(raw)) {
    exactCandidates.add(cand);
  }
  const rawDigits = normalizeDigits(raw);
  if (rawDigits) digitVariants.add(rawDigits);
  const norm = normalizeBrPhoneDigits(raw);
  if (norm) {
    digitVariants.add(norm);
    const m13 = toModern13DigitBrMobile(norm);
    if (m13) digitVariants.add(m13);
  }
  return { exactCandidates, digitVariants };
}

function jidsMatchWithBrVariants(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a || !b) return false;
  if (a === b) return true;
  const va = collectPhoneVariantsForJid(a);
  const vb = collectPhoneVariantsForJid(b);
  for (const c of va.exactCandidates) {
    if (vb.exactCandidates.has(c)) return true;
  }
  for (const d of va.digitVariants) {
    if (vb.digitVariants.has(d)) return true;
  }
  return false;
}

export async function executeScheduleGoogleCalendar(ctx: CalendarToolContext): Promise<Record<string, unknown>> {
  const {
    callArgs,
    agentConfig,
    clientId,
    remoteJid,
    instanceName,
    isTestMode,
    calendarDuration,
    calendarAutoCapture,
    necessidadeLabel,
    leadRow,
    callLogs,
    onMeetingScheduled,
    meetingBriefing,
    skipOwnerSummary,
  } = ctx;

  if (isTestMode) {
    callLogs.push({ role: "system", content: "[TESTE] schedule_google_calendar suprimido" });
    return {
      simulated: true,
      scheduled: false,
      message: "Modo teste: agendamento real suprimido. Confirme que deseja marcar.",
    };
  }

  const tz = resolveAgentTimeZone(agentConfig);
  const jidCandidates = buildLeadJidCandidates(remoteJid);
  console.log("[MCP] Iniciando Agendamento no Google Calendar ->", {
    jid: maskJid(remoteJid),
    start_datetime: callArgs.start_datetime,
    duration_minutes: callArgs.duration_minutes,
    reschedule: Boolean(callArgs.reschedule || callArgs.replace_existing),
  });
  let functionResultRes: Record<string, unknown> = {
    scheduled: false,
    message: "Erro ao agendar no sistema.",
  };

  try {
    const oauthTokens = parseOAuthTokens(agentConfig.options?.google_tokens);
    if (!oauthTokens?.refresh_token) {
      throw new Error("Agente não está conectado ao Google via OAuth. Conecte sua conta do Google Calendar primeiro.");
    }

    const calendarId = resolveCalendarId(agentConfig);
    const auth = await getOAuthClientForAgentOptions(agentConfig.id as number, agentConfig.options || {});
    const calendar = google.calendar({ version: "v3", auth });

    const rawStart = String(callArgs.start_datetime || "").trim();
    if (/^\d{4}-\d{2}-\d{2}/.test(rawStart) && !isValidIsoDate(rawStart.slice(0, 10))) {
      throw new Error(`Data/hora inválida recebida da IA: "${rawStart}"`);
    }
    const startDt = parseAgendaDateTime(rawStart, tz);
    if (isNaN(startDt.getTime())) {
      throw new Error(`Data/hora inválida recebida da IA: "${rawStart}"`);
    }
    const duration = Number(callArgs.duration_minutes) || calendarDuration;
    const endDt = new Date(startDt.getTime() + duration * 60000);

    const { data: dupRows } = await supabase
      .from("appointments")
      .select("id, title, start_at, created_at")
      .eq("client_id", clientId)
      .in("remote_jid", jidCandidates)
      .eq("status", "confirmed")
      .order("created_at", { ascending: false })
      .limit(10);

    const dup = isDuplicateSlot(dupRows as Array<{ start_at: string }>, startDt.getTime())
      ? (dupRows || []).find((r: { start_at: string }) => Math.abs(new Date(r.start_at).getTime() - startDt.getTime()) <= 2 * 60_000)
      : null;

    let slotConflict = false;
    if (agentConfig.id) {
      const { data: slotRows } = await supabase
        .from("appointments")
        .select("id, remote_jid, start_at, end_at")
        .eq("client_id", clientId)
        .eq("agent_id", agentConfig.id)
        .in("status", ["confirmed", "tentative"])
        .lt("start_at", endDt.toISOString())
        .gt("end_at", startDt.toISOString())
        .limit(20);
      const normalizedSlotRows = ((slotRows || []) as Array<{ remote_jid?: string; start_at: string; end_at: string }>).map(
        (r) => ({
          ...r,
          remote_jid: r.remote_jid && jidsMatchWithBrVariants(r.remote_jid, remoteJid) ? remoteJid : r.remote_jid,
        }),
      );
      slotConflict = hasAgentOverlapConflict(
        normalizedSlotRows,
        startDt.getTime(),
        endDt.getTime(),
        remoteJid,
      );
    }

    const calLeadRow = (leadRow ??
      (
        await supabase
          .from("leads_extraidos")
          .select("id, nome_negocio, ramo_negocio, website, email")
          .eq("client_id", clientId)
          .in("remoteJid", jidCandidates)
          .limit(1)
          .maybeSingle()
      ).data) as Record<string, unknown> | null;

    const phoneFromJid = remoteJid.replace(/@.*$/, "").replace(/\D/g, "");
    const clientName = (callArgs.nome as string) || (calLeadRow?.nome_negocio as string) || phoneFromJid;
    const companyName = (callArgs.empresa as string) || (calLeadRow?.nome_negocio as string) || null;
    const attendeeEmail = String(callArgs.email || calLeadRow?.email || "").trim();

    const descLines = [
      `📅 AGENDAMENTO SDR — ${agentConfig.name || "Assistente IA"}`,
      `━━━━━━━━━━━━━━━━━━━━━━━━━━━━━`,
      `👤 Convidado: ${callArgs.nome || clientName || "Não informado"}`,
    ];
    if (calendarAutoCapture.telefone) descLines.push(`📱 WhatsApp: ${phoneFromJid}`);
    if (attendeeEmail) descLines.push(`✉️ E-mail: ${attendeeEmail}`);
    if (companyName) {
      descLines.push(`🏢 Empresa: ${companyName}${calLeadRow?.ramo_negocio ? ` (${String(calLeadRow.ramo_negocio)})` : ""}`);
    }
    if (calendarAutoCapture.necessidade && (callArgs.necessidade || callArgs.summary)) {
      descLines.push(`🎯 ${necessidadeLabel}: ${String(callArgs.necessidade || callArgs.summary)}`);
    }
    if (calLeadRow?.website) descLines.push(`🌐 Website: ${String(calLeadRow.website)}`);

    if (dup) {
      console.log(`[Agent/Schedule] Duplicado evitado (appt ${dup.id}) — NÃO recria.`);
      functionResultRes = {
        scheduled: true,
        already_scheduled: true,
        message: `O cliente JÁ TEM um agendamento confirmado ("${dup.title}"). NÃO crie outro nem chame esta ferramenta de novo — apenas confirme com o cliente que está tudo certo, de forma natural.`,
      };
      callLogs.push({ role: "system", content: `[Google Calendar] Duplicado evitado (appt ${dup.id})` });
    } else if (slotConflict) {
      console.log(`[Agent/Schedule] Slot ${startDt.toISOString()} já ocupado por outro contato — oferecer outro horário.`);
      functionResultRes = {
        scheduled: false,
        slot_taken: true,
        message: "Esse horário acabou de ser ocupado por outro cliente. Chame check_google_calendar_availability e ofereça um horário livre DIFERENTE — não insista nesse mesmo horário.",
      };
      callLogs.push({ role: "system", content: `[Google Calendar] Slot ocupado por outro contato (${startDt.toISOString()})` });
    } else {
      let googleBusyConflict = false;
      if (typeof calendar.freebusy?.query === "function") {
        try {
          const fbRes = await calendar.freebusy.query({
            requestBody: {
              timeMin: startDt.toISOString(),
              timeMax: endDt.toISOString(),
              items: [{ id: calendarId }],
            },
          });
          const busyBlocks = fbRes.data.calendars?.[calendarId]?.busy || [];
          googleBusyConflict = busyBlocks.some((b) => {
            const bStart = new Date(b.start || "").getTime();
            const bEnd = new Date(b.end || "").getTime();
            return Number.isFinite(bStart) && Number.isFinite(bEnd) && rangesOverlap(startDt.getTime(), endDt.getTime(), bStart, bEnd);
          });
        } catch (fbErr: unknown) {
          if (isInvalidGrantError(fbErr) || (fbErr as { code?: number })?.code === 401) {
            throw fbErr;
          }
          console.warn("[Agent/Schedule] freebusy pre-check falhou (seguindo para DB lock):", fbErr instanceof Error ? fbErr.message : String(fbErr));
        }
      }

      if (googleBusyConflict) {
        console.log(`[Agent/Schedule] Horário ${startDt.toISOString()} já ocupado no Google Calendar.`);
        functionResultRes = {
          scheduled: false,
          slot_taken: true,
          message: "Esse horário já está ocupado na agenda do Google Calendar. Chame check_google_calendar_availability e ofereça outro horário livre.",
        };
        callLogs.push({ role: "system", content: `[Google Calendar] Slot ocupado no Google (${startDt.toISOString()})` });
      } else {
      let raceConflict = false;
      const baseSummary = (callArgs.summary as string) || "Reunião";
      const eventSummary =
        companyName && callArgs.nome ? `${baseSummary} — ${callArgs.nome} (${companyName})` : `${baseSummary} — ${clientName}`;

      const eventBody: Record<string, unknown> = {
        summary: eventSummary,
        start: { dateTime: startDt.toISOString(), timeZone: tz },
        end: { dateTime: endDt.toISOString(), timeZone: tz },
        description: descLines.join("\n"),
      };

      if (attendeeEmail && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(attendeeEmail)) {
        eventBody.attendees = [{
          email: attendeeEmail,
          displayName: (callArgs.nome as string) || clientName || undefined,
        }];
      }

      const shouldGenerateMeet = Boolean(agentConfig.options?.calendar_generate_meet);
      if (shouldGenerateMeet) {
        eventBody.conferenceData = {
          createRequest: {
            requestId: `meet-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
            conferenceSolutionKey: { type: "hangoutsMeet" },
          },
        };
      }

      const instRes = await calendar.events.insert({
        calendarId,
        conferenceDataVersion: shouldGenerateMeet ? 1 : 0,
        sendUpdates: Array.isArray(eventBody.attendees) && eventBody.attendees.length > 0 ? "all" : "none",
        requestBody: eventBody,
      });

      const evId = instRes.data.id || null;
      const meetUri =
        instRes.data.conferenceData?.entryPoints?.find((e) => e.entryPointType === "video")?.uri ||
        instRes.data.hangoutLink ||
        null;
      const meetLinkStr = meetUri ? ` Link do Google Meet: ${meetUri}` : "";

      try {
        const sched = (agentConfig.scheduler_config || {}) as Record<string, unknown>;
        if (sched.notify_owner && sched.owner_phone && !sched.owner_summary_enabled) {
          const ownerJid = `${String(sched.owner_phone).replace(/\D/g, "")}@s.whatsapp.net`;
          const startBR = startDt.toLocaleString("pt-BR", {
            weekday: "short",
            day: "2-digit",
            month: "2-digit",
            year: "numeric",
            hour: "2-digit",
            minute: "2-digit",
            timeZone: tz,
          });
          const ownerMsg = [
            "📅 *Novo Agendamento Confirmado via IA!*",
            "━━━━━━━━━━━━━━━━━━━━━━━━━",
            `👤 *Cliente:* ${String(callArgs.nome || clientName || "Não informado")}`,
            `📱 *WhatsApp:* ${phoneFromJid}`,
            attendeeEmail ? `✉️ *E-mail:* ${attendeeEmail}` : "",
            companyName ? `🏢 *Empresa:* ${companyName}` : "",
            `🕒 *Data/Hora:* ${startBR} (${duration} min)`,
            `🎯 *Pauta:* ${String(callArgs.necessidade || callArgs.summary || "Reunião Comercial")}`,
            meetUri ? `🎥 *Google Meet:* ${meetUri}` : "",
            `🤖 *Agente:* ${agentConfig.name || "IA"}`,
          ]
            .filter(Boolean)
            .join("\n");

          try {
            const { registerPendingAutomatedSend } = await import("@/lib/manual-send-registry");
            registerPendingAutomatedSend(instanceName, ownerJid, ownerMsg);
          } catch { /* ignore */ }
          const { sendMessage } = await import("@/lib/channel");
          const ownerRes = await sendMessage(ownerJid, ownerMsg, instanceName).catch((e: unknown) => {
            console.warn("[Agent/NotifyOwner] falhou:", e instanceof Error ? e.message : String(e));
            return null;
          });
          const ownerMsgId =
            (ownerRes as { messageId?: string; key?: { id?: string }; data?: { key?: { id?: string } } } | null)?.messageId ||
            (ownerRes as { key?: { id?: string } } | null)?.key?.id ||
            (ownerRes as { data?: { key?: { id?: string } } } | null)?.data?.key?.id;
          if (ownerMsgId) {
            try {
              const { registerAiSend } = await import("@/lib/manual-send-registry");
              registerAiSend(ownerMsgId);
            } catch { /* ignore */ }
          }
        }
      } catch (notifyErr: unknown) {
        console.warn("[Agent/NotifyOwner] erro inesperado:", notifyErr instanceof Error ? notifyErr.message : String(notifyErr));
      }

      try {
        if (evId) {
          const enrichedBriefing: MeetingBriefing | undefined = meetingBriefing
            ? {
                ...meetingBriefing,
                quickAccess: {
                  ...meetingBriefing.quickAccess,
                  startAtIso: startDt.toISOString(),
                  endAtIso: endDt.toISOString(),
                  durationMinutes: duration,
                  meetLink: meetUri || meetingBriefing.quickAccess.meetLink || null,
                },
              }
            : undefined;
          const insertPayload: Record<string, unknown> = {
            client_id: clientId,
            agent_id: agentConfig.id || null,
            lead_id: calLeadRow?.id || null,
            remote_jid: remoteJid,
            instance_name: instanceName,
            google_event_id: evId,
            calendar_id: calendarId,
            title: String(eventBody.summary || "Reunião"),
            description: eventBody.description || null,
            service_name: (callArgs.necessidade as string) || (callArgs.summary as string) || null,
            start_at: startDt.toISOString(),
            end_at: endDt.toISOString(),
            status: "confirmed",
            created_by: "ia",
            html_link: instRes.data.htmlLink || null,
            conference_data: instRes.data.conferenceData || null,
            location: instRes.data.location || meetUri || null,
            attendees: attendeeEmail ? [{ email: attendeeEmail, displayName: (callArgs.nome as string) || clientName }] : [],
            organizer_email: instRes.data.organizer?.email || null,
            metadata: {
              attendee_name: (callArgs.nome as string) || null,
              attendee_email: attendeeEmail || null,
              meet_link: meetUri,
              ...(enrichedBriefing ? { meeting_briefing: enrichedBriefing } : {}),
            },
          };

          let { error: apptInsErr } = await supabase.from("appointments").insert(insertPayload);
          if (apptInsErr) {
            const msg = String(apptInsErr.message || "");
            const code = (apptInsErr as { code?: string }).code;
            const isSchemaMiss =
              code === "PGRST204" ||
              code === "42703" ||
              /does not exist/i.test(msg) ||
              /column .* of 'appointments'/i.test(msg) ||
              /Could not find the .* column/i.test(msg);

            if (isSchemaMiss) {
              const fallbackPayload = { ...insertPayload };
              delete fallbackPayload.html_link;
              delete fallbackPayload.conference_data;
              delete fallbackPayload.location;
              delete fallbackPayload.attendees;
              delete fallbackPayload.organizer_email;
              ({ error: apptInsErr } = await supabase.from("appointments").insert(fallbackPayload));
            }
          }

          if (apptInsErr) {
            if ((apptInsErr as { code?: string }).code === "23505") {
              raceConflict = true;
              await calendar.events
                .delete({ calendarId, eventId: evId, sendUpdates: "all" })
                .catch((delErr: unknown) =>
                  console.warn("[Agent/Schedule] rollback Google falhou:", delErr instanceof Error ? delErr.message : String(delErr)),
                );
              console.warn(`[Agent/Schedule] Corrida de slot ${startDt.toISOString()} — evento Google desfeito.`);
            } else {
              console.warn("[Agent/Schedule] Falha persistindo em appointments (não-fatal):", apptInsErr.message);
            }
          } else if (Boolean(callArgs.reschedule || callArgs.replace_existing)) {
            try {
              const { data: oldAppts } = await supabase
                .from("appointments")
                .select("id, google_event_id")
                .eq("client_id", clientId)
                .eq("agent_id", agentConfig.id)
                .in("remote_jid", jidCandidates)
                .eq("status", "confirmed")
                .gt("start_at", new Date().toISOString())
                .neq("google_event_id", evId);
              for (const old of (oldAppts || []) as Array<{ id: string; google_event_id?: string | null }>) {
                if (old.google_event_id) {
                  await calendar.events.delete({ calendarId, eventId: old.google_event_id, sendUpdates: "all" }).catch(() => {});
                }
                await supabase
                  .from("appointments")
                  .update({
                    status: "cancelled",
                    cancelled_at: new Date().toISOString(),
                    cancelled_reason: "Remarcado pelo cliente (novo horário)",
                    google_event_id: null,
                  })
                  .eq("client_id", clientId)
                  .eq("id", old.id);
              }
              if ((oldAppts || []).length > 0) {
                console.log(`[Agent/Schedule] Remarcação explícita: ${oldAppts!.length} agendamento(s) antigo(s) cancelado(s) pro contato ${maskJid(remoteJid)}.`);
              }
            } catch (reErr: unknown) {
              console.warn("[Agent/Schedule] cancelamento de agendamento antigo (remarcação) falhou:", reErr instanceof Error ? reErr.message : String(reErr));
            }
          }
        }
      } catch (apptErr: unknown) {
        console.warn("[Agent/Schedule] Falha persistindo em appointments (não-fatal):", apptErr instanceof Error ? apptErr.message : String(apptErr));
      }

      if (raceConflict) {
        functionResultRes = {
          scheduled: false,
          slot_taken: true,
          message: "Esse horário acabou de ser ocupado por outro cliente. Chame check_google_calendar_availability e ofereça um horário livre DIFERENTE — não confirme esse.",
        };
      } else {
        const schedPause = (agentConfig.scheduler_config || {}) as Record<string, unknown>;
        const rawPauseMin = Number(schedPause.pause_after_schedule_minutes);
        const validPauseMin = Number.isFinite(rawPauseMin) && rawPauseMin > 0 ? rawPauseMin : 0;

        // Pausa pós-agendamento só é aplicada em process/route.ts APÓS envio bem-sucedido
        // do link/confirmação ao cliente (evita auto-supressão `paused_before_send`).
        onMeetingScheduled?.(validPauseMin);

        await promoteLeadBySystemSignal({
          clientId,
          remoteJid,
          signal: "calendar_scheduled",
          reason: `Agendamento confirmado no Google Calendar: "${String(callArgs.summary || "")}" (${String(callArgs.start_datetime || "")}).`,
          summary: (callArgs.necessidade as string) || `Reunião agendada para ${String(callArgs.start_datetime || "")}.`,
        }).catch(() => {});

        if (!skipOwnerSummary) {
          try {
            let summaryKind: "agendamento" | "reagendamento" = "agendamento";
            const { data: recentCancel } = await supabase
              .from("appointments")
              .select("id")
              .eq("client_id", clientId)
              .in("remote_jid", jidCandidates)
              .eq("status", "cancelled")
              .gte("cancelled_at", new Date(Date.now() - 10 * 60_000).toISOString())
              .limit(1)
              .maybeSingle();
            if (recentCancel) summaryKind = "reagendamento";
            const { sendOwnerAppointmentSummary } = await import("@/lib/owner-summary");
            await sendOwnerAppointmentSummary({
              kind: summaryKind,
              agentConfig,
              clientId,
              remoteJid,
              instanceName,
              appointment: {
                title: String(eventBody.summary || "Reunião"),
                service_name: (callArgs.necessidade as string) || (callArgs.summary as string) || null,
                start_at: startDt.toISOString(),
              },
              meetingBriefing: meetingBriefing
                ? {
                    ...meetingBriefing,
                    quickAccess: {
                      ...meetingBriefing.quickAccess,
                      startAtIso: startDt.toISOString(),
                      endAtIso: endDt.toISOString(),
                      durationMinutes: duration,
                      meetLink: meetUri || meetingBriefing.quickAccess.meetLink || null,
                    },
                  }
                : undefined,
            });
          } catch (sumErr: unknown) {
            console.warn("[Agent/Schedule] resumo p/ dono falhou (não-fatal):", sumErr instanceof Error ? sumErr.message : String(sumErr));
          }
        }

        const startBRFormatted = startDt.toLocaleDateString("pt-BR", {
          weekday: "long",
          day: "2-digit",
          month: "long",
          timeZone: tz,
        });
        const timeBRFormatted = startDt.toLocaleTimeString("pt-BR", {
          hour: "2-digit",
          minute: "2-digit",
          timeZone: tz,
          hourCycle: "h23",
        });

        const sendMeetLinkToClient = agentConfig.options?.calendar_send_meet_link !== false;
        const meetUrl = meetUri || (meetLinkStr ? meetLinkStr.match(/https?:\/\/\S+/)?.[0] || "" : "");
        const meetDirective =
          meetUrl && sendMeetLinkToClient
            ? ` Link do Google Meet gerado: ${meetUrl}. OBRIGATÓRIO: inclua este link na sua mensagem de confirmação para o cliente.`
            : meetUrl && !sendMeetLinkToClient
              ? " NÃO envie o link do Google Meet para o cliente (envio desativado nas configurações)."
              : "";
        const emailDirective = attendeeEmail
          ? ` Convite oficial do Google Calendar enviado para o e-mail: ${attendeeEmail}.`
          : "";

        functionResultRes = {
          scheduled: true,
          event_id: evId,
          meet_link: sendMeetLinkToClient ? (meetUrl || null) : null,
          raw_meet_link: meetUrl || null,
          title: String(eventBody.summary || "Reunião"),
          start_at: startDt.toISOString(),
          end_at: endDt.toISOString(),
          pause_after_schedule_minutes: validPauseMin,
          start_datetime: callArgs.start_datetime,
          date_formatted: startBRFormatted,
          time_formatted: timeBRFormatted,
          message: `Agendamento CONFIRMADO com sucesso para ${startBRFormatted} às ${timeBRFormatted}.${meetDirective}${emailDirective} Confirme com o cliente com simpatia e informe os detalhes.`,
        };
      }
      }
    }
  } catch (mcpErr: unknown) {
    console.error("[MCP Error]:", isInvalidGrantError(mcpErr) ? "invalid_grant" : mcpErr);
    const errMsg = isInvalidGrantError(mcpErr)
      ? "Token do Google Calendar expirado/revogado (invalid_grant). Reconecte a agenda nas configurações."
      : (mcpErr instanceof Error ? mcpErr.message : String(mcpErr));
    functionResultRes = {
      scheduled: false,
      message: `Falha na integração: ${errMsg}. Peça desculpas ao cliente e avise que o sistema está indisponível.`,
    };
  }

  callLogs.push({
    role: "system",
    content: `[Google Calendar] O Agente tentou agendar: "${String(callArgs.summary || "")}" | Status: ${functionResultRes.scheduled ? "Sucesso" : "Falha"}`,
  });
  return functionResultRes;
}

export async function executeCheckGoogleCalendarAvailability(ctx: {
  callArgs: Record<string, unknown>;
  agentConfig: {
    id?: number;
    schedules?: unknown;
    is_24h?: boolean | null;
    options?: Record<string, unknown> | null;
    scheduler_config?: Record<string, unknown> | null;
  };
  clientId?: string;
  calendarDuration: number;
  callLogs: CallLogEntry[];
}): Promise<Record<string, unknown>> {
  const { callArgs, agentConfig, clientId, calendarDuration, callLogs } = ctx;
  const tz = resolveAgentTimeZone(agentConfig);
  console.log("[MCP] Checando disponibilidade no Google Calendar ->", {
    date: callArgs.date,
    agentId: agentConfig.id,
  });
  let functionResultRes: Record<string, unknown> = { available: false, message: "Erro ao consultar agenda." };

  try {
    const rawDate = String(callArgs.date || "").trim();
    const targetDate = rawDate.slice(0, 10);
    if (!isValidIsoDate(targetDate)) {
      return {
        available: false,
        free_slots: [],
        message: `Data inválida "${rawDate}". Informe a data no formato YYYY-MM-DD.`,
      };
    }

    const calendarId = resolveCalendarId(agentConfig);
    const oauthTokens = parseOAuthTokens(agentConfig.options?.google_tokens);
    if (!oauthTokens?.refresh_token) throw new Error("Agente não autenticado no Google.");
    const auth = await getOAuthClientForAgentOptions(agentConfig.id as number, agentConfig.options || {});
    const calendar = google.calendar({ version: "v3", auth });

    const daySchedule = resolveDayScheduleForDate(
      targetDate,
      agentConfig.schedules,
      Boolean(agentConfig.is_24h),
      tz,
    );

    if (daySchedule.closed) {
      functionResultRes = {
        available: false,
        free_slots: [],
        message: `Na data ${targetDate}${daySchedule.weekdayName ? ` (${daySchedule.weekdayName})` : ""}, não há expediente de atendimento configurado. Pergunte se o cliente prefere outro dia útil.`,
      };
    } else {
      const tzOffset = resolveTimezoneOffsetForDate(targetDate, tz);
      const timeMin = new Date(`${targetDate}T${daySchedule.startTime}:00${tzOffset}`).toISOString();
      const timeMax = new Date(`${targetDate}T${daySchedule.endTime}:00${tzOffset}`).toISOString();

      const freeBusyRes = await calendar.freebusy.query({
        requestBody: { timeMin, timeMax, items: [{ id: calendarId }] },
      });
      const googleBusy = freeBusyRes?.data?.calendars?.[calendarId]?.busy || [];

      let apptQuery = supabase
        .from("appointments")
        .select("start_at, end_at")
        .eq("agent_id", agentConfig.id)
        .in("status", ["confirmed", "tentative"])
        .gte("start_at", `${targetDate}T00:00:00${tzOffset}`)
        .lte("start_at", `${targetDate}T23:59:59${tzOffset}`);
      if (clientId) {
        apptQuery = apptQuery.eq("client_id", clientId);
      }
      const { data: dbAppointments } = await apptQuery;

      const allBusy = [
        ...googleBusy.map((b) => ({ start: b.start || "", end: b.end || "" })),
        ...((dbAppointments || []) as Array<{ start_at: string; end_at: string }>).map((a) => ({
          start: a.start_at,
          end: a.end_at,
        })),
      ];

      const freeSlots = calculateFreeSlots({
        targetDate,
        busyRanges: allBusy,
        durationMinutes: calendarDuration,
        startTime: daySchedule.startTime,
        endTime: daySchedule.endTime,
        stepMinutes: 30,
        nowDate: new Date(),
        minBufferMinutes: 30,
        timeZone: tz,
      });

      if (freeSlots.length > 0) {
        const suggested = freeSlots.slice(0, 8).join(", ");
        functionResultRes = {
          available: true,
          free_slots: freeSlots,
          message: `Na data ${targetDate}, os seguintes horários estão LIVRES para reunião de ${calendarDuration} min: ${suggested}. Sugira 2 opções destes horários livres ao cliente com simpatia.`,
        };
      } else {
        functionResultRes = {
          available: false,
          free_slots: [],
          message: `Na data ${targetDate}, a agenda está sem horários livres no expediente (${daySchedule.startTime} às ${daySchedule.endTime}). Pergunte se o cliente prefere outro dia (como no dia seguinte ou na semana seguinte).`,
        };
      }
    }
  } catch (mcpErr: unknown) {
    console.error("[MCP FreeBusy Error]:", isInvalidGrantError(mcpErr) ? "invalid_grant" : mcpErr);
    const errMsg = isInvalidGrantError(mcpErr)
      ? "Token do Google Calendar expirado/revogado (invalid_grant). Reconecte a agenda nas configurações."
      : (mcpErr instanceof Error ? mcpErr.message : String(mcpErr));
    functionResultRes = { available: false, message: `Falha na consulta de tempo: ${errMsg}` };
  }

  callLogs.push({
    role: "system",
    content: `[Google Calendar] Disponibilidade consultada para ${String(callArgs.date || "")} | Status: ${functionResultRes.available ? "OK" : "Falha"}`,
  });
  return functionResultRes;
}

export async function executeListGoogleCalendarEvents(ctx: {
  callArgs: Record<string, unknown>;
  agentConfig: {
    id?: number;
    options?: Record<string, unknown> | null;
    scheduler_config?: Record<string, unknown> | null;
  };
  clientId: string;
  remoteJid: string;
  callLogs: CallLogEntry[];
}): Promise<Record<string, unknown>> {
  const { callArgs, agentConfig, clientId, remoteJid, callLogs } = ctx;
  const tz = resolveAgentTimeZone(agentConfig);
  console.log("[MCP] Listando eventos do Google Calendar ->", {
    date_from: callArgs.date_from,
    date_to: callArgs.date_to,
    jid: maskJid(remoteJid),
  });
  let functionResultRes: Record<string, unknown> = {
    found: false,
    events: [],
    message: "Erro ao listar eventos.",
  };

  try {
    const dFrom = String(callArgs.date_from || "").trim().slice(0, 10);
    const dTo = String(callArgs.date_to || dFrom).trim().slice(0, 10);
    if (!isValidIsoDate(dFrom) || !isValidIsoDate(dTo)) {
      return {
        found: false,
        events: [],
        message: "Datas inválidas. Informe date_from/date_to no formato YYYY-MM-DD.",
      };
    }

    const calendarId = resolveCalendarId(agentConfig);
    const oauthTokens = parseOAuthTokens(agentConfig.options?.google_tokens);
    if (!oauthTokens?.refresh_token) throw new Error("Agente não autenticado no Google.");
    const auth = await getOAuthClientForAgentOptions(agentConfig.id as number, agentConfig.options || {});
    const calendar = google.calendar({ version: "v3", auth });

    const fromOffset = resolveTimezoneOffsetForDate(dFrom, tz);
    const toOffset = resolveTimezoneOffsetForDate(dTo, tz);
    const timeMin = new Date(`${dFrom}T00:00:00${fromOffset}`).toISOString();
    const timeMax = new Date(`${dTo}T23:59:59${toOffset}`).toISOString();

    const { data: contactAppts } = await supabase
      .from("appointments")
      .select("google_event_id, remote_jid")
      .eq("client_id", clientId)
      .in("status", ["confirmed", "tentative"])
      .gte("start_at", timeMin)
      .lte("start_at", timeMax)
      .not("google_event_id", "is", null);

    const ownedEventIds = new Set(
      ((contactAppts || []) as Array<{ google_event_id?: string | null; remote_jid?: string | null }>)
        .filter((a) => a.google_event_id && jidsMatchWithBrVariants(a.remote_jid, remoteJid))
        .map((a) => String(a.google_event_id)),
    );

    if (ownedEventIds.size === 0) {
      functionResultRes = {
        found: false,
        events: [],
        message: `Nenhum evento deste contato encontrado entre ${dFrom} e ${dTo}. Avise o cliente que não há reunião marcada nesse período.`,
      };
    } else {
      const list = await calendar.events.list({
        calendarId,
        timeMin,
        timeMax,
        singleEvents: true,
        orderBy: "startTime",
        maxResults: 30,
      });

      const events = (list.data.items || [])
        .filter((e) => e?.id && ownedEventIds.has(String(e.id)))
        .map((e) => ({
          id: e.id,
          summary: e.summary || "(sem título)",
          start: e.start?.dateTime || e.start?.date,
          end: e.end?.dateTime || e.end?.date,
        }));

      functionResultRes =
        events.length > 0
          ? { found: true, events, message: `${events.length} evento(s) encontrado(s) entre ${dFrom} e ${dTo}.` }
          : {
              found: false,
              events: [],
              message: `Nenhum evento deste contato encontrado entre ${dFrom} e ${dTo}. Avise o cliente que não tem reunião nesse período.`,
            };
    }
  } catch (mcpErr: unknown) {
    console.error("[MCP List Error]:", mcpErr);
    const errMsg = mcpErr instanceof Error ? mcpErr.message : String(mcpErr);
    functionResultRes = { found: false, events: [], message: `Falha ao listar agenda: ${errMsg}` };
  }

  const eventsList = Array.isArray(functionResultRes.events) ? functionResultRes.events : [];
  callLogs.push({
    role: "system",
    content: `[Google Calendar] List ${String(callArgs.date_from || "")}..${String(callArgs.date_to || callArgs.date_from || "")} | ${eventsList.length} evento(s)`,
  });
  return functionResultRes;
}

export async function executeCancelGoogleCalendarEvent(ctx: {
  callArgs: Record<string, unknown>;
  agentConfig: { id?: number; name?: string | null; options?: Record<string, unknown> | null; scheduler_config?: Record<string, unknown> | null };
  clientId: string;
  remoteJid: string;
  instanceName: string;
  isTestMode?: boolean;
  callLogs: CallLogEntry[];
}): Promise<Record<string, unknown>> {
  const { callArgs, agentConfig, clientId, remoteJid, instanceName, isTestMode, callLogs } = ctx;
  if (isTestMode) {
    callLogs.push({ role: "system", content: "[TESTE] cancel_google_calendar_event suprimido" });
    return {
      simulated: true,
      cancelled: false,
      message: "Modo teste: cancelamento real suprimido.",
    };
  }
  console.log("[MCP] Cancelando evento do Google Calendar ->", {
    event_id: callArgs.event_id,
    jid: maskJid(remoteJid),
  });
  let functionResultRes: Record<string, unknown> = {
    cancelled: false,
    message: "Erro ao cancelar evento.",
  };

  try {
    const calendarId = resolveCalendarId(agentConfig);
    const oauthTokens = parseOAuthTokens(agentConfig.options?.google_tokens);
    if (!oauthTokens?.refresh_token) throw new Error("Agente não autenticado no Google.");
    const auth = await getOAuthClientForAgentOptions(agentConfig.id as number, agentConfig.options || {});
    const calendar = google.calendar({ version: "v3", auth });

    const eventId = String(callArgs.event_id || "").trim();
    if (!eventId) throw new Error("event_id vazio. Chame list_google_calendar_events primeiro.");

    const { data: apptRow, error: apptLookupErr } = await supabase
      .from("appointments")
      .select("id, remote_jid, title, service_name, start_at")
      .eq("client_id", clientId)
      .eq("google_event_id", eventId)
      .maybeSingle();
    if (apptLookupErr) throw new Error("Falha ao validar ownership do evento.");

    const wrongTenant = !apptRow;
    const wrongContact =
      !wrongTenant && !jidsMatchWithBrVariants((apptRow as { remote_jid?: string }).remote_jid, remoteJid);
    if (wrongTenant || wrongContact) {
      functionResultRes = {
        cancelled: false,
        message: wrongTenant
          ? "Evento não pertence a esta conversa/agenda local. Peça ao cliente pra confirmar a data e chame list_google_calendar_events de novo."
          : "Esse evento pertence a outro contato. Só posso cancelar compromissos desta conversa.",
      };
      callLogs.push({
        role: "system",
        content: `[Google Calendar] Cancel ${eventId} | Recusado: ${wrongTenant ? "sem appointment do contato" : "outro contato"}`,
      });
    } else {
      await calendar.events.delete({
        calendarId,
        eventId,
        sendUpdates: "all",
      });

      type CancelledApptRow = { title?: string | null; service_name?: string | null; start_at?: string | null };
      let cancelledAppt: CancelledApptRow | null = null;
      try {
        const { data: cancelledRows } = await supabase
          .from("appointments")
          .update({
            status: "cancelled",
            cancelled_at: new Date().toISOString(),
            cancelled_reason: (callArgs.reason as string) || "Cancelado pela IA via WhatsApp",
            google_event_id: null,
          })
          .eq("client_id", clientId)
          .eq("id", (apptRow as { id: string }).id)
          .select("title, service_name, start_at");
        cancelledAppt = (cancelledRows?.[0] as CancelledApptRow | undefined) ?? null;
      } catch (apptErr: unknown) {
        console.warn("[Agent/Cancel] Falha atualizando appointments:", apptErr instanceof Error ? apptErr.message : String(apptErr));
      }

      try {
        const { sendOwnerAppointmentSummary } = await import("@/lib/owner-summary");
        await sendOwnerAppointmentSummary({
          kind: "cancelamento",
          agentConfig,
          clientId,
          remoteJid,
          instanceName,
          appointment: {
            title: cancelledAppt?.title || null,
            service_name: cancelledAppt?.service_name || null,
            start_at: cancelledAppt?.start_at || null,
          },
        });
      } catch (sumErr: unknown) {
        console.warn("[Agent/Cancel] resumo p/ dono falhou (não-fatal):", sumErr instanceof Error ? sumErr.message : String(sumErr));
      }

      functionResultRes = {
        cancelled: true,
        message: `Evento ${eventId} cancelado com sucesso. Avise o cliente que a reunião foi desmarcada${callArgs.reason ? ` (motivo: ${String(callArgs.reason)})` : ""}.`,
      };
    }
  } catch (mcpErr: unknown) {
    console.error("[MCP Cancel Error]:", mcpErr);
    const errMsg = mcpErr instanceof Error ? mcpErr.message : String(mcpErr);
    const msg = /not found|resource.*not.*exist/i.test(errMsg)
      ? "Esse evento não foi encontrado. Peça ao cliente pra confirmar a data e chame list_google_calendar_events de novo."
      : `Falha ao cancelar: ${errMsg}`;
    functionResultRes = { cancelled: false, message: msg };
  }

  callLogs.push({
    role: "system",
    content: `[Google Calendar] Cancel ${String(callArgs.event_id || "")} | Status: ${functionResultRes.cancelled ? "Sucesso" : "Falha"}`,
  });
  return functionResultRes;
}

export interface ScheduleClosingMeetingInput {
  clientId: string;
  remoteJid: string;
  instanceName: string;
  agentConfig: CalendarToolContext["agentConfig"];
  leadRow?: Record<string, unknown> | null;
  contactRow?: Record<string, unknown> | null;
  callArgs?: Record<string, unknown>;
  sessionId?: string | null;
  isTestMode?: boolean;
  callLogs?: CallLogEntry[];
  onMeetingScheduled?: (pauseAfterScheduleMinutes?: number) => void;
  horarioConfirmado?: string;
  startDatetime?: string;
  resumoNecessidades?: string;
  channel?: string | null;
  previewTracking?: (Partial<PreviewTrackRecord> & { totalDwellSeconds?: number }) | null;
  objections?: string[];
  partnerPttSent?: boolean;
  commercialInterest?: {
    recommendedTier?: string | null;
    addOns?: string[];
    estimatedValueBrl?: number | null;
    indicacao?: string | null;
  };
}

export interface ScheduleClosingMeetingResult {
  scheduled: boolean;
  success: boolean;
  simulated?: boolean;
  slot_taken?: boolean;
  calendar_mode: "google_meet" | "local_fallback" | "simulated" | "blocked";
  event_id: string | null;
  meet_link: string | null;
  start_at: string | null;
  end_at: string | null;
  horario_confirmado: string;
  briefing: MeetingBriefing;
  message: string;
}

const CLOSING_MEETING_DURATION_MINUTES = 15;

async function loadPreviewTrackingForLead(
  lead: Record<string, unknown> | null,
): Promise<Partial<PreviewTrackRecord> | null> {
  if (!lead) return null;
  const bd = readRecord(lead.business_details);
  const deploy = readRecord(bd.preview_deployment);
  const linkStr = asCleanString(lead.link_previa) || asCleanString(deploy.trackedUrl) || "";
  const token =
    asCleanString(deploy.token) ||
    linkStr.match(/\/p\/([A-Za-z0-9_-]+)/)?.[1] ||
    null;
  if (!token) return null;

  try {
    const { data } = await supabase
      .from("app_settings")
      .select("value")
      .eq("key", `preview_track:${token}`)
      .maybeSingle();
    if (!data?.value) return null;
    const parsed = JSON.parse(String(data.value)) as Partial<PreviewTrackRecord>;
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

export async function scheduleClosingMeetingWithBriefing(
  ctx: ScheduleClosingMeetingInput,
): Promise<ScheduleClosingMeetingResult> {
  const {
    clientId,
    remoteJid,
    instanceName,
    agentConfig,
    contactRow,
    sessionId = null,
    isTestMode = false,
    callLogs = [],
    onMeetingScheduled,
  } = ctx;
  const callArgs = ctx.callArgs || {};
  const tz = resolveAgentTimeZone(agentConfig);
  const jidCandidates = buildLeadJidCandidates(remoteJid);

  const horarioConfirmado = String(
    ctx.horarioConfirmado ??
      callArgs.horario_confirmado ??
      ctx.startDatetime ??
      callArgs.start_datetime ??
      "",
  ).trim();
  const resumo = String(
    ctx.resumoNecessidades ??
      callArgs.resumo_necessidades ??
      callArgs.necessidade ??
      "",
  ).trim();

  let effectiveLead = ctx.leadRow ?? null;
  if (!effectiveLead) {
    try {
      const { data: fetchedLead } = await supabase
        .from("leads_extraidos")
        .select("*")
        .eq("client_id", clientId)
        .in("remoteJid", jidCandidates)
        .limit(1)
        .maybeSingle();
      effectiveLead = (fetchedLead as Record<string, unknown> | null) ?? null;
    } catch {
      effectiveLead = null;
    }
  }

  const resolvedTracking =
    ctx.previewTracking ?? (await loadPreviewTrackingForLead(effectiveLead));

  const baseBriefing = buildMeetingBriefing({
    remoteJid,
    channel: ctx.channel,
    leadRow: effectiveLead,
    contactRow,
    callArgs,
    previewTracking: resolvedTracking,
    objections: ctx.objections,
    partnerPttSent: ctx.partnerPttSent,
    commercialInterest: ctx.commercialInterest,
    confirmedDateTime: horarioConfirmado || null,
    durationMinutes: CLOSING_MEETING_DURATION_MINUTES,
  });

  if (isTestMode) {
    callLogs.push({
      role: "system",
      content: `[Reunião Fechamento 15m] Reunião simulada para ${horarioConfirmado || "horário a confirmar"}`,
    });
    return {
      scheduled: true,
      success: true,
      simulated: true,
      calendar_mode: "simulated",
      event_id: null,
      meet_link: null,
      start_at: null,
      end_at: null,
      horario_confirmado: horarioConfirmado,
      briefing: baseBriefing,
      message: `Modo teste: reunião de 15 min para ${horarioConfirmado || "o horário combinado"} simulada com briefing completo.`,
    };
  }

  const rawStartCandidate = String(
    ctx.startDatetime ??
      callArgs.start_datetime ??
      ctx.horarioConfirmado ??
      callArgs.horario_confirmado ??
      "",
  ).trim();

  const looksLikeIsoDate = /^\d{4}-\d{2}-\d{2}/.test(rawStartCandidate);
  const parsedCandidate =
    rawStartCandidate && (!looksLikeIsoDate || isValidIsoDate(rawStartCandidate.slice(0, 10)))
      ? parseAgendaDateTime(rawStartCandidate, tz)
      : new Date(NaN);
  const hasValidDate = !Number.isNaN(parsedCandidate.getTime());

  const leadLabel =
    asCleanString(effectiveLead?.nome_negocio) ||
    asCleanString(contactRow?.push_name) ||
    baseBriefing.lead.empresa ||
    baseBriefing.lead.nome ||
    "Lead";
  const meetingTitle = String(
    callArgs.summary || `Reunião Fechamento (15 min) — ${leadLabel}`,
  ).trim();
  const meetingService =
    resumo ||
    asCleanString(callArgs.necessidade) ||
    "Fechamento / Demonstração 15 min";

  const oauthTokens = parseOAuthTokens(agentConfig.options?.google_tokens);
  const isGoogleConnected = Boolean(oauthTokens?.refresh_token && agentConfig.id);

  let usedGoogle = false;
  let eventId: string | null = null;
  let meetLink: string | null = null;
  let startDt = hasValidDate
    ? parsedCandidate
    : new Date(Date.now() + 24 * 60 * 60 * 1000);
  let endDt = new Date(startDt.getTime() + CLOSING_MEETING_DURATION_MINUTES * 60_000);
  let onMeetingAlreadyFired = false;

  if (isGoogleConnected && hasValidDate) {
    const calendarAgentConfig: CalendarToolContext["agentConfig"] = {
      ...agentConfig,
      options: {
        ...(agentConfig.options || {}),
        calendar_generate_meet: true,
      },
    };
    const calRes = await executeScheduleGoogleCalendar({
      callArgs: {
        ...callArgs,
        start_datetime: rawStartCandidate,
        duration_minutes: CLOSING_MEETING_DURATION_MINUTES,
        summary: meetingTitle,
        necessidade: meetingService,
        nome: baseBriefing.lead.nome || undefined,
        empresa: baseBriefing.lead.empresa || undefined,
      },
      agentConfig: calendarAgentConfig,
      clientId,
      remoteJid,
      instanceName,
      sessionId,
      isTestMode: false,
      calendarDuration: CLOSING_MEETING_DURATION_MINUTES,
      calendarAutoCapture: {
        empresa: true,
        necessidade: true,
        telefone: true,
      },
      necessidadeLabel: "Objetivo / Dor",
      leadRow: effectiveLead,
      callLogs,
      onMeetingScheduled: (pauseMin) => {
        onMeetingAlreadyFired = true;
        onMeetingScheduled?.(pauseMin);
      },
      meetingBriefing: baseBriefing,
      skipOwnerSummary: true,
    });

    if (calRes.slot_taken) {
      return {
        scheduled: false,
        success: false,
        slot_taken: true,
        calendar_mode: "blocked",
        event_id: null,
        meet_link: null,
        start_at: null,
        end_at: null,
        horario_confirmado: horarioConfirmado,
        briefing: baseBriefing,
        message: String(
          calRes.message ||
            "Esse horário já está ocupado na agenda. Ofereça outro horário livre de 15 min.",
        ),
      };
    }

    if (calRes.scheduled) {
      usedGoogle = true;
      eventId = typeof calRes.event_id === "string" ? calRes.event_id : null;
      const rawMeet =
        typeof calRes.raw_meet_link === "string" && calRes.raw_meet_link
          ? calRes.raw_meet_link
          : typeof calRes.meet_link === "string" && calRes.meet_link
            ? calRes.meet_link
            : null;
      meetLink = rawMeet;
      if (typeof calRes.start_at === "string") {
        const parsedResStart = new Date(calRes.start_at);
        if (!Number.isNaN(parsedResStart.getTime())) startDt = parsedResStart;
      }
      if (typeof calRes.end_at === "string") {
        const parsedResEnd = new Date(calRes.end_at);
        if (!Number.isNaN(parsedResEnd.getTime())) endDt = parsedResEnd;
      }
    }
  }

  const finalBriefing: MeetingBriefing = {
    ...baseBriefing,
    quickAccess: {
      ...baseBriefing.quickAccess,
      confirmedDateTime: horarioConfirmado || startDt.toISOString(),
      startAtIso: startDt.toISOString(),
      endAtIso: endDt.toISOString(),
      durationMinutes: CLOSING_MEETING_DURATION_MINUTES,
      meetLink,
    },
  };

  if (!usedGoogle) {
    try {
      await supabase.from("appointments").insert({
        client_id: clientId,
        agent_id: agentConfig.id || null,
        lead_id: effectiveLead?.id || null,
        remote_jid: remoteJid,
        instance_name: instanceName,
        calendar_id: "whatsapp",
        title: meetingTitle,
        description:
          resumo ||
          `Reunião de 15 min confirmada (${agentConfig.name || "IA"}): ${horarioConfirmado || startDt.toISOString()}`,
        service_name: meetingService,
        start_at: startDt.toISOString(),
        end_at: endDt.toISOString(),
        status: "confirmed",
        created_by: "ia",
        metadata: {
          horario_combinado: horarioConfirmado || null,
          link_previa: finalBriefing.previewEngagement.link_previa,
          nome_negocio: finalBriefing.lead.empresa,
          meet_link: null,
          meeting_briefing: finalBriefing,
        },
      });
    } catch (apptErr: unknown) {
      console.warn(
        "[ClosingMeeting] falha ao registrar em appointments (não-fatal):",
        apptErr instanceof Error ? apptErr.message : String(apptErr),
      );
    }
  }

  const nowIso = new Date().toISOString();
  try {
    let leadUpdate = supabase
      .from("leads_extraidos")
      .update({
        previa_status: "REUNIAO_AGENDADA",
        reuniao_agendada_em: nowIso,
        reuniao_horario_confirmado: horarioConfirmado || startDt.toISOString(),
        reuniao_resumo: resumo || null,
      })
      .eq("client_id", clientId);

    if (effectiveLead?.id != null) {
      leadUpdate = leadUpdate.eq("id", effectiveLead.id);
    } else {
      leadUpdate = leadUpdate.in("remoteJid", jidCandidates);
    }
    await leadUpdate;
  } catch (leadErr: unknown) {
    console.warn(
      "[ClosingMeeting] falha ao atualizar leads_extraidos (não-fatal):",
      leadErr instanceof Error ? leadErr.message : String(leadErr),
    );
  }

  await cancelPendingFollowupsOnInbound(supabase, clientId, remoteJid, {
    targetStatus: "skipped",
    reason: "Reunião de 15 min agendada",
    updatedAtIso: nowIso,
  });

  if (!usedGoogle) {
    await promoteLeadBySystemSignal({
      clientId,
      remoteJid,
      signal: "calendar_scheduled",
      reason: `Reunião de 15 min agendada para ${horarioConfirmado || startDt.toISOString()}.`,
      summary: resumo || `Reunião de fechamento de 15 min agendada.`,
    }).catch(() => {});
  }

  if (!onMeetingAlreadyFired) {
    const schedPause = (agentConfig.scheduler_config || {}) as Record<string, unknown>;
    const rawPauseMin = Number(schedPause.pause_after_schedule_minutes);
    const validPauseMin = Number.isFinite(rawPauseMin) && rawPauseMin > 0 ? rawPauseMin : 0;
    onMeetingScheduled?.(validPauseMin);
  }

  try {
    const { sendOwnerAppointmentSummary } = await import("@/lib/owner-summary");
    await sendOwnerAppointmentSummary({
      kind: "agendamento",
      agentConfig,
      clientId,
      remoteJid,
      instanceName,
      appointment: {
        title: meetingTitle,
        service_name: meetingService,
        start_at: startDt.toISOString(),
      },
      meetingBriefing: finalBriefing,
    });
  } catch (sumErr: unknown) {
    console.warn(
      "[ClosingMeeting] resumo p/ dono falhou (não-fatal):",
      sumErr instanceof Error ? sumErr.message : String(sumErr),
    );
  }

  const meetNotice = meetLink
    ? ` Link do Google Meet: ${meetLink}.`
    : "";
  return {
    scheduled: true,
    success: true,
    calendar_mode: usedGoogle ? "google_meet" : "local_fallback",
    event_id: eventId,
    meet_link: meetLink,
    start_at: startDt.toISOString(),
    end_at: endDt.toISOString(),
    horario_confirmado: horarioConfirmado || startDt.toISOString(),
    briefing: finalBriefing,
    message: `Reunião de 15 min confirmada para ${horarioConfirmado || startDt.toISOString()}.${meetNotice} Briefing completo enviado.`,
  };
}

