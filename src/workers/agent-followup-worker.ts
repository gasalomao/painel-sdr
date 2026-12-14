import { randomUUID } from "node:crypto";
import { supabaseAdmin } from "@/lib/supabase_admin";
import { renderTemplate } from "@/lib/template-vars";
import { getEvolutionConfig } from "@/lib/evolution";
import { checkSchedulesSync, computeNextBusinessWindowAt } from "@/lib/agent-format";
import { isLeadOptedOut } from "@/lib/opt-out";
import { getBrazilPhoneVariants, isInstagramJid } from "@/lib/jid-utils";
import { isInstagramProvider } from "@/lib/providers/types";
import { isChatRowInbound, isChatRowOutbound } from "@/lib/chat-direction";
import { personalizeFollowupWithAI } from "@/lib/followup-worker";
import {
  computeFollowupStepDelayDays,
  evaluateIntelligentFollowupFull,
  extractPreviewTrackingStatus,
  loadScheduledCallbackForLead,
  normalizeIntelligentFollowupStrategy,
  readIntelligentFollowupDailyCounters,
  recordIntelligentFollowupDailySend,
  type FollowupChipHealthSnapshot,
  type FollowupHistoryMessage,
  type FollowupStage,
} from "@/lib/intelligent-followup";
import {
  canDispatchOnInstance,
  recordMessageAck,
  reserveOutboundSlot,
  type ReserveSlotResult,
} from "@/lib/warmup/chip-reputation-governor";
import { loadMetaChipStateMap } from "@/lib/warmup/meta-trust-engine";
import { evaluateInboundAccess } from "@/lib/personal-mode";

export function computeAgentFollowupComposingMs(messageLength: number): number {
  const safeLen = Math.max(1, Math.floor(Number(messageLength || 0)));
  const baseMs = Math.round(safeLen * 52);
  const jitterMs = 400 + Math.floor(Math.random() * 801);
  return Math.max(1200, Math.min(6500, baseMs + jitterMs));
}

export function computeAgentFollowupBatchDelayMs(): number {
  return 3500 + Math.floor(Math.random() * 5001);
}

export interface PostPreviewFollowupStep {
  step?: number;
  day_offset?: number;
  template?: string;
}

export interface PostPreviewFollowupBranchConfig {
  trackToken: string | null;
  stepsUnopened: PostPreviewFollowupStep[];
  stepsOpened: PostPreviewFollowupStep[];
}

function normalizeTrackingStatusSafe(
  bd: Record<string, unknown> | null | undefined,
): { opened: boolean; firstOpenedAt: string | null; openCount: number; token: string | null } {
  if (typeof extractPreviewTrackingStatus === "function") {
    return extractPreviewTrackingStatus(bd);
  }
  const tracking =
    bd && typeof bd.preview_tracking === "object" && bd.preview_tracking !== null
      ? (bd.preview_tracking as Record<string, unknown>)
      : null;
  const rawFirst = tracking?.first_opened_at ?? tracking?.firstOpenedAt;
  const firstOpenedAt = typeof rawFirst === "string" && rawFirst.trim() ? rawFirst.trim() : null;
  const openCount = Number(tracking?.open_count ?? tracking?.openCount ?? 0) || 0;
  const token = typeof tracking?.token === "string" && tracking.token.trim() ? tracking.token.trim() : null;
  return { opened: Boolean(firstOpenedAt) || openCount > 0, firstOpenedAt, openCount, token };
}

async function loadPostPreviewFollowupBranch(
  clientId: string,
  remoteJid: string,
  leadId?: number | null,
): Promise<PostPreviewFollowupBranchConfig | null> {
  if (!supabaseAdmin || !clientId || !remoteJid) return null;
  try {
    const { data: row } = await supabaseAdmin
      .from("app_settings")
      .select("value")
      .eq("key", `post_preview_followup:${clientId}`)
      .maybeSingle();
    if (!row?.value) return null;
    const parsed: unknown = JSON.parse(String(row.value));
    if (!Array.isArray(parsed)) return null;

    const jidVariants = new Set<string>([remoteJid]);
    for (const digits of getBrazilPhoneVariants(remoteJid)) {
      if (digits.length >= 10) {
        jidVariants.add(digits);
        jidVariants.add(`${digits}@s.whatsapp.net`);
      }
    }

    const match = (parsed as Array<Record<string, unknown>>).find((entry) => {
      const entryJid = typeof entry?.remote_jid === "string" ? entry.remote_jid.trim() : "";
      if (entryJid && jidVariants.has(entryJid)) return true;
      if (leadId != null && entry?.lead_id != null && Number(entry.lead_id) === Number(leadId)) return true;
      return false;
    });
    if (!match) return null;

    const branches =
      match.branches && typeof match.branches === "object"
        ? (match.branches as Record<string, unknown>)
        : {};
    const rawUnopened = branches.unopened ?? match.steps_unopened;
    const rawOpened = branches.opened_silent ?? match.steps_opened;
    const toSteps = (val: unknown): PostPreviewFollowupStep[] =>
      Array.isArray(val)
        ? val.filter((s): s is PostPreviewFollowupStep => Boolean(s && typeof s === "object"))
        : [];
    const trackToken =
      typeof match.track_token === "string" && match.track_token.trim() ? match.track_token.trim() : null;
    return {
      trackToken,
      stepsUnopened: toSteps(rawUnopened),
      stepsOpened: toSteps(rawOpened),
    };
  } catch {
    return null;
  }
}

/**
 * Calcula o atraso (em minutos) para o passo `stepNumber` (1..6),
 * suportando `post_preview_delays_days`, `cold_delays_days` e campanhas legadas de 4 passos.
 */
export function computeAgentFollowupStepDelayMinutes(
  agentOptions: Record<string, unknown> | null | undefined,
  stepNumber: number,
  stage?: FollowupStage | null,
): number {
  const clampedStep = Math.min(6, Math.max(1, Math.floor(stepNumber || 1)));
  const rawStrategy = agentOptions?.followup_strategy;
  if (rawStrategy && typeof rawStrategy === "object" && (rawStrategy as { enabled?: unknown }).enabled === true) {
    const strategy = normalizeIntelligentFollowupStrategy(rawStrategy);
    const days =
      typeof computeFollowupStepDelayDays === "function"
        ? computeFollowupStepDelayDays(strategy, clampedStep, stage)
        : 3;
    return Math.min(43200, Math.max(60, Math.round(days * 1440)));
  }

  const followUpOpts =
    agentOptions?.follow_up && typeof agentOptions.follow_up === "object"
      ? (agentOptions.follow_up as Record<string, unknown>)
      : {};
  const isPostPreview =
    stage === "preview_sent_not_opened" ||
    stage === "preview_opened_silent" ||
    stage === "proposal_sent_silent";
  if (isPostPreview && Array.isArray(followUpOpts.post_preview_delays_days)) {
    const strategy = normalizeIntelligentFollowupStrategy({
      post_preview_delays_days: followUpOpts.post_preview_delays_days,
      cold_delays_days: followUpOpts.cold_delays_days,
    });
    const days =
      typeof computeFollowupStepDelayDays === "function"
        ? computeFollowupStepDelayDays(strategy, clampedStep, stage)
        : 2;
    return Math.min(43200, Math.max(60, Math.round(days * 1440)));
  }

  const key = ["", "1h", "4h", "24h", "48h", "step5", "step6"][clampedStep];
  const configured = Number(followUpOpts[`follow_up_${key}_delay_minutes`]);
  if (Number.isFinite(configured) && configured > 0) {
    return Math.min(43200, Math.max(1, Math.round(configured)));
  }
  const fallbackMinutes = [0, 60, 240, 1440, 2880, 4320, 7200];
  return fallbackMinutes[clampedStep] || 1440;
}

async function isAgentFollowupInstanceGovernedByMeta(
  clientId: string,
  instanceName: string
): Promise<boolean> {
  if (!clientId || !instanceName) return false;
  try {
    const metaMap = await loadMetaChipStateMap(clientId).catch(() => null);
    if (metaMap && metaMap[instanceName]) return true;
  } catch {}
  if (!supabaseAdmin) return false;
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

export interface ClaimedFollowUp {
  id: number;
  client_id: string;
  agent_id: number;
  remote_jid: string;
  instance_name: string;
  current_step: number;
  claim_id: string;
  lead_id: number | null;
  session_uuid?: string | null;
  last_sent_at?: string | null;
}

const CONTEXTUAL_FOLLOWUP_AI_TIMEOUT_MS = 12_000;

const IG_FOLLOWUP_WINDOW_MS = 24 * 60 * 60 * 1000;
const IG_FOLLOWUP_SAFE_MARGIN_MS = 30 * 60 * 1000;

function isInstagramJidSafe(jid: string | null | undefined): boolean {
  if (!jid) return false;
  if (typeof isInstagramJid === "function") return isInstagramJid(jid);
  return /^(?:ig:\d{5,30}|ig-pending:[a-z0-9._]{1,30})$/i.test(String(jid).trim());
}

function isInstagramProviderSafe(provider: string | null | undefined): boolean {
  if (!provider) return false;
  if (typeof isInstagramProvider === "function") return isInstagramProvider(provider);
  return String(provider).trim().toLowerCase().startsWith("instagram");
}

export function isValidFollowupJid(remoteJid: string | null | undefined): boolean {
  const clean = String(remoteJid || "").trim();
  if (!clean) return false;
  return /^[1-9]\d{5,19}@s\.whatsapp\.net$/.test(clean) || /^ig:\d{5,30}$/i.test(clean);
}

async function resolveInstagramWindowStatus(
  clientId: string,
  remoteJid: string,
  nowMs = Date.now(),
): Promise<{ open: boolean; lastInboundIso: string | null; expiresAtIso: string | null }> {
  if (!supabaseAdmin || !clientId || !remoteJid) {
    return { open: false, lastInboundIso: null, expiresAtIso: null };
  }
  let explicitExpiryMs = NaN;
  let lastInboundMs = NaN;

  try {
    const { data: sess, error } = await supabaseAdmin
      .from("sessions")
      .select("last_customer_message_at, ig_window_expires_at")
      .eq("client_id", clientId)
      .eq("remote_jid", remoteJid)
      .order("last_message_at", { ascending: false, nullsFirst: false })
      .limit(1)
      .maybeSingle();
    if (!error && sess) {
      const s = sess as { last_customer_message_at?: string | null; ig_window_expires_at?: string | null };
      if (s.ig_window_expires_at) {
        const ms = new Date(s.ig_window_expires_at).getTime();
        if (Number.isFinite(ms)) explicitExpiryMs = ms;
      }
      if (s.last_customer_message_at) {
        const ms = new Date(s.last_customer_message_at).getTime();
        if (Number.isFinite(ms)) lastInboundMs = ms;
      }
    }
  } catch { /* coluna pode não existir antes da migration 037 */ }

  if (!Number.isFinite(explicitExpiryMs) && !Number.isFinite(lastInboundMs)) {
    try {
      const { data: rows } = await supabaseAdmin
        .from("chats_dashboard")
        .select("sender_type, is_from_me, created_at")
        .eq("client_id", clientId)
        .eq("remote_jid", remoteJid)
        .order("created_at", { ascending: false })
        .limit(20);
      for (const r of (rows || []) as Array<{ sender_type?: string | null; is_from_me?: boolean | null; created_at?: string | null }>) {
        if (isChatRowInbound(r) && r.created_at) {
          const ms = new Date(r.created_at).getTime();
          if (Number.isFinite(ms)) {
            lastInboundMs = ms;
            break;
          }
        }
      }
    } catch { /* ignore */ }
  }

  const expiryMs = Number.isFinite(explicitExpiryMs)
    ? explicitExpiryMs
    : Number.isFinite(lastInboundMs)
      ? lastInboundMs + IG_FOLLOWUP_WINDOW_MS
      : NaN;

  const open = Number.isFinite(expiryMs) && nowMs < expiryMs - IG_FOLLOWUP_SAFE_MARGIN_MS;
  return {
    open,
    lastInboundIso: Number.isFinite(lastInboundMs) ? new Date(lastInboundMs).toISOString() : null,
    expiresAtIso: Number.isFinite(expiryMs) ? new Date(expiryMs).toISOString() : null,
  };
}

function expandJidVariants(remoteJid: string): string[] {
  if (!remoteJid || isInstagramJidSafe(remoteJid) || remoteJid.includes("@g.us") || remoteJid.includes("@lid")) {
    return remoteJid ? [remoteJid] : [];
  }
  const variants = new Set<string>([remoteJid]);
  for (const digits of getBrazilPhoneVariants(remoteJid)) {
    if (digits.length >= 10) {
      variants.add(`${digits}@s.whatsapp.net`);
    }
  }
  return Array.from(variants);
}

interface RecentChatRow {
  content?: string | null;
  sender_type?: string | null;
  is_from_me?: boolean | null;
  created_at?: string | null;
}

async function fetchRecentConversationHistory(
  clientId: string,
  remoteJid: string,
  limit = 12,
): Promise<{ formatted: string; messageCount: number }> {
  if (!supabaseAdmin) return { formatted: "", messageCount: 0 };
  const jidVariants = expandJidVariants(remoteJid);
  if (jidVariants.length === 0) return { formatted: "", messageCount: 0 };

  try {
    const first = await supabaseAdmin
      .from("chats_dashboard")
      .select("content, sender_type, is_from_me, created_at")
      .eq("client_id", clientId)
      .in("remote_jid", jidVariants)
      .order("created_at", { ascending: false })
      .limit(limit);

    let rows: RecentChatRow[] = [];
    if (first.error && /is_from_me|column/i.test(String(first.error.message || ""))) {
      const retry = await supabaseAdmin
        .from("chats_dashboard")
        .select("content, sender_type, created_at")
        .eq("client_id", clientId)
        .in("remote_jid", jidVariants)
        .order("created_at", { ascending: false })
        .limit(limit);
      rows = (retry.data as RecentChatRow[] | null) || [];
    } else if (!first.error) {
      rows = (first.data as RecentChatRow[] | null) || [];
    }

    const valid = rows.filter((r) => typeof r.content === "string" && r.content.trim().length > 0);
    if (valid.length === 0) return { formatted: "", messageCount: 0 };

    const formatted = [...valid]
      .reverse()
      .map((m) => {
        const when = m.created_at ? new Date(m.created_at).toLocaleString("pt-BR") : "";
        const role = isChatRowOutbound({
          sender_type: m.sender_type ?? undefined,
          is_from_me: m.is_from_me ?? undefined,
        })
          ? "SDR"
          : "CLIENTE";
        return `${when ? `[${when}] ` : ""}${role}: ${String(m.content || "").trim()}`;
      })
      .join("\n");

    return { formatted, messageCount: valid.length };
  } catch {
    return { formatted: "", messageCount: 0 };
  }
}

async function generateContextualFollowupWithTimeout(opts: {
  baseMessage: string;
  customPrompt: string;
  model: string;
  nomeEmpresa: string;
  ramo: string;
  history: string;
  stepNumber: number;
  clientId: string;
  remoteJid: string;
  agentId: number;
  timeoutMs?: number;
}): Promise<string | null> {
  const timeoutMs = opts.timeoutMs ?? CONTEXTUAL_FOLLOWUP_AI_TIMEOUT_MS;
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    const aiPromise = personalizeFollowupWithAI({
      baseMessage: opts.baseMessage,
      customPrompt: opts.customPrompt,
      model: opts.model,
      nome_empresa: opts.nomeEmpresa,
      ramo: opts.ramo,
      history: opts.history,
      stepNumber: opts.stepNumber,
      campaignId: `agent-${opts.agentId}`,
      campaignName: "Follow-up Contextual Agente",
      clientId: opts.clientId,
      remoteJid: opts.remoteJid,
    });

    const timeoutPromise = new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), timeoutMs);
    });

    const result = await Promise.race([aiPromise, timeoutPromise]);
    if (typeof result !== "string") return null;
    const cleaned = result.trim();
    if (cleaned.length < 5 || cleaned.length > 2000) return null;
    return cleaned;
  } catch {
    return null;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function rpc(name: string, args: Record<string, unknown>): Promise<unknown> {
  if (!supabaseAdmin) throw new Error("Banco de follow-up não configurado.");
  const { data, error } = await supabaseAdmin.rpc(name, args);
  if (error) throw new Error("Operação persistida de follow-up não confirmada.");
  return data;
}

function ownership(row: ClaimedFollowUp): Record<string, unknown> {
  return { p_id: row.id, p_client: row.client_id, p_agent: row.agent_id, p_step: row.current_step, p_claim: row.claim_id };
}

async function fetchRecentMessagesRaw(
  clientId: string,
  remoteJid: string,
  limit = 12,
): Promise<FollowupHistoryMessage[]> {
  if (!supabaseAdmin) return [];
  const jidVariants = expandJidVariants(remoteJid);
  if (jidVariants.length === 0) return [];
  try {
    const first = await supabaseAdmin
      .from("chats_dashboard")
      .select("content, sender_type, is_from_me, created_at, message_id")
      .eq("client_id", clientId)
      .in("remote_jid", jidVariants)
      .order("created_at", { ascending: false })
      .limit(limit);
    if (!first.error && Array.isArray(first.data)) {
      return (first.data as FollowupHistoryMessage[]).reverse();
    }
    if (first.error && /is_from_me|column/i.test(String(first.error.message || ""))) {
      const retry = await supabaseAdmin
        .from("chats_dashboard")
        .select("content, sender_type, created_at")
        .eq("client_id", clientId)
        .in("remote_jid", jidVariants)
        .order("created_at", { ascending: false })
        .limit(limit);
      return Array.isArray(retry.data) ? (retry.data as FollowupHistoryMessage[]).reverse() : [];
    }
  } catch {
    /* ignore */
  }
  return [];
}

export interface AgentFollowupMessageDecision {
  text: string;
  outsideHours?: boolean;
  schedules?: unknown;
  is24h?: boolean;
  contextualAiUsed?: boolean;
  intelligentFollowupUsed?: boolean;
  cancelReason?: string;
  rescheduleAtIso?: string;
  deferReason?: string;
  nextDelayMinutes?: number;
}

export async function messageFor(
  row: ClaimedFollowUp,
): Promise<AgentFollowupMessageDecision | null> {
  if (!supabaseAdmin) throw new Error("Banco de follow-up não configurado.");
  const { data: agent, error } = await supabaseAdmin
    .from("agent_settings")
    .select("name, main_prompt, target_model, options, schedules, is_24h")
    .eq("id", row.agent_id)
    .eq("client_id", row.client_id)
    .maybeSingle();
  if (error || !agent) throw new Error("Configuração de follow-up indisponível.");

  const typedAgent = agent as {
    name?: string | null;
    main_prompt?: string | null;
    target_model?: string | null;
    options?: Record<string, unknown>;
    schedules?: unknown;
    is_24h?: boolean;
  };

  // === MOTOR MULTI-AGENTE DE 12 TRAVAS (opt-in via options.followup_strategy.enabled) ===
  const rawStrategy = typedAgent.options?.followup_strategy;
  if (rawStrategy && typeof rawStrategy === "object" && (rawStrategy as { enabled?: unknown }).enabled === true) {
    const strategy = normalizeIntelligentFollowupStrategy(rawStrategy);
    const jidVariants = expandJidVariants(row.remote_jid);

    let lead: Record<string, unknown> | null = null;
    if (row.lead_id) {
      const result = await supabaseAdmin
        .from("leads_extraidos")
        .select("*")
        .eq("id", row.lead_id)
        .eq("client_id", row.client_id)
        .maybeSingle();
      if (result.error) throw new Error("Dados de follow-up indisponíveis.");
      lead = result.data as Record<string, unknown> | null;
    } else if (jidVariants.length > 0) {
      try {
        const res = await supabaseAdmin
          .from("leads_extraidos")
          .select("*")
          .eq("client_id", row.client_id)
          .in("remoteJid", jidVariants)
          .limit(1);
        if (Array.isArray(res.data) && res.data[0]) {
          lead = res.data[0] as Record<string, unknown>;
        }
      } catch {
        /* ignore */
      }
    }

    const now = new Date();
    const [messages, dailyCounters, scheduledCallback] = await Promise.all([
      fetchRecentMessagesRaw(row.client_id, row.remote_jid, 12),
      readIntelligentFollowupDailyCounters(row.client_id, row.instance_name, now),
      loadScheduledCallbackForLead({
        clientId: row.client_id,
        remoteJid: row.remote_jid,
        leadId: typeof lead?.id === "number" ? lead.id : row.lead_id,
        businessDetails:
          lead?.business_details && typeof lead.business_details === "object"
            ? (lead.business_details as Record<string, unknown>)
            : null,
      }),
    ]);

    let pushName: string | null = null;
    let hasActiveFutureAppointment = false;
    let sessionData: {
      bot_status?: string | null;
      paused_by?: string | null;
      paused_at?: string | null;
      resume_at?: string | null;
      last_customer_message_at?: string | null;
      ig_window_expires_at?: string | null;
    } | null = null;
    let chipHealth: FollowupChipHealthSnapshot | null = null;
    let isInstagramChannel = isInstagramJidSafe(row.remote_jid);

    try {
      const [contactRes, apptRes, connRes] = await Promise.all([
        supabaseAdmin
          .from("contacts")
          .select("id, push_name")
          .eq("client_id", row.client_id)
          .in("remote_jid", jidVariants)
          .limit(1),
        supabaseAdmin
          .from("appointments")
          .select("id")
          .eq("client_id", row.client_id)
          .in("remote_jid", jidVariants)
          .eq("status", "confirmed")
          .gt("start_at", now.toISOString())
          .limit(1),
        supabaseAdmin
          .from("channel_connections")
          .select("status, provider")
          .eq("client_id", row.client_id)
          .eq("instance_name", row.instance_name)
          .maybeSingle(),
      ]);

      const connRow = connRes.data as { status?: string | null; provider?: string | null } | null;
      if (isInstagramProviderSafe(connRow?.provider)) {
        isInstagramChannel = true;
      }

      const warmupRes = isInstagramChannel
        ? { data: null }
        : await supabaseAdmin
            .from("whatsapp_warmup_configs")
            .select("is_quarantined, quarantine_until, health_score, stage, days_active, career_mode, cold_outreach_locked_until")
            .eq("client_id", row.client_id)
            .eq("instance_name", row.instance_name)
            .maybeSingle();

      const cRow = Array.isArray(contactRes.data) ? (contactRes.data[0] as { id?: string; push_name?: string | null } | undefined) : undefined;
      if (cRow?.push_name) pushName = cRow.push_name;
      hasActiveFutureAppointment = Array.isArray(apptRes.data) && apptRes.data.length > 0;

      if (row.session_uuid || cRow?.id) {
        const sessQuery = row.session_uuid
          ? supabaseAdmin
              .from("sessions")
              .select("bot_status, paused_by, paused_at, resume_at")
              .eq("id", row.session_uuid)
              .eq("client_id", row.client_id)
              .maybeSingle()
          : supabaseAdmin
              .from("sessions")
              .select("bot_status, paused_by, paused_at, resume_at")
              .eq("contact_id", cRow!.id!)
              .eq("client_id", row.client_id)
              .order("last_message_at", { ascending: false, nullsFirst: false })
              .limit(1)
              .maybeSingle();
        const sessRes = await sessQuery;
        if (sessRes.data) {
          sessionData = sessRes.data as {
            bot_status?: string | null;
            paused_by?: string | null;
            paused_at?: string | null;
            resume_at?: string | null;
            last_customer_message_at?: string | null;
            ig_window_expires_at?: string | null;
          };
        }
      }

      const connStatus = String(connRow?.status || "open").toLowerCase();
      if (isInstagramChannel) {
        chipHealth = {
          connected: connStatus === "open" || connStatus === "connected",
          reason:
            connStatus !== "open" && connStatus !== "connected"
              ? `Conexão Instagram "${row.instance_name}" desconectada (${connStatus}).`
              : null,
        };
      } else {
        const w = warmupRes.data as Record<string, unknown> | null;
        const nowMs = now.getTime();
        const quarantined = Boolean(w?.is_quarantined && w?.quarantine_until && new Date(String(w.quarantine_until)).getTime() > nowMs);
        const inRehab =
          w?.career_mode === "rehab" ||
          Boolean(w?.cold_outreach_locked_until && new Date(String(w.cold_outreach_locked_until)).getTime() > nowMs);
        const isNursery = Boolean(w && (Number(w.stage ?? 2) <= 1 || (w.days_active != null && Number(w.days_active) < 7)));
        const lowHealth = Boolean(w && Number(w.health_score ?? 100) < 40);
        chipHealth = {
          connected: connStatus === "open" || connStatus === "connected",
          quarantined,
          inRehab,
          isNursery,
          lowHealth,
          reason:
            connStatus !== "open" && connStatus !== "connected"
              ? `Chip "${row.instance_name}" desconectado (${connStatus}).`
              : quarantined
                ? "Chip em quarentena."
                : inRehab
                  ? "Chip em reabilitação."
                  : isNursery
                    ? "Chip em berçário."
                    : lowHealth
                      ? "Saúde do chip crítica."
                      : null,
        };
      }
    } catch {
      /* degradação segura se mocks/tabelas opcionais faltarem */
    }

    const igWindow = isInstagramChannel
      ? await resolveInstagramWindowStatus(row.client_id, row.remote_jid, now.getTime())
      : null;
    const channelSettings =
      typedAgent.options?.channel_settings && typeof typedAgent.options.channel_settings === "object"
        ? (typedAgent.options.channel_settings as Record<string, unknown>)
        : null;

    const bd = lead?.business_details && typeof lead.business_details === "object"
      ? (lead.business_details as Record<string, unknown>)
      : null;
    const trackingStatus = normalizeTrackingStatusSafe(bd);
    const postPreviewBranch = await loadPostPreviewFollowupBranch(
      row.client_id,
      row.remote_jid,
      typeof lead?.id === "number" ? lead.id : row.lead_id,
    );

    let resolvedPreviewOpenedAt = trackingStatus.firstOpenedAt;
    if (!trackingStatus.opened && (postPreviewBranch?.trackToken || trackingStatus.token)) {
      try {
        const { getPreviewTrackRecord } = await import("@/lib/preview-tracking");
        if (typeof getPreviewTrackRecord === "function") {
          const trackRec = await getPreviewTrackRecord(
            String(postPreviewBranch?.trackToken || trackingStatus.token),
          );
          if (trackRec && (trackRec.firstOpenedAt || trackRec.openCount > 0)) {
            resolvedPreviewOpenedAt = trackRec.firstOpenedAt || new Date().toISOString();
          }
        }
      } catch {
        /* non-fatal */
      }
    }

    const effectiveStrategy = {
      ...strategy,
      templates: {
        ...strategy.templates,
        ...(postPreviewBranch?.stepsOpened.length
          ? {
              post_preview_opened: postPreviewBranch.stepsOpened
                .map((s) => (typeof s.template === "string" ? s.template.trim() : ""))
                .filter(Boolean),
            }
          : {}),
        ...(postPreviewBranch?.stepsUnopened.length
          ? {
              post_preview_not_opened: postPreviewBranch.stepsUnopened
                .map((s) => (typeof s.template === "string" ? s.template.trim() : ""))
                .filter(Boolean),
            }
          : {}),
      },
    };
    if (effectiveStrategy.templates.post_preview_opened.length === 0) {
      effectiveStrategy.templates.post_preview_opened = strategy.templates.post_preview_opened;
    }
    if (effectiveStrategy.templates.post_preview_not_opened.length === 0) {
      effectiveStrategy.templates.post_preview_not_opened = strategy.templates.post_preview_not_opened;
    }

    const evalRes = await evaluateIntelligentFollowupFull({
      clientId: row.client_id,
      agentName: typedAgent.name,
      agentMainPrompt: typedAgent.main_prompt,
      agentTargetModel: typedAgent.target_model,
      strategy: effectiveStrategy,
      now,
      remoteJid: row.remote_jid,
      channel: isInstagramChannel ? "instagram" : "whatsapp",
      pushName,
      isRegisteredActiveLead: Boolean(lead?.id),
      lead: lead
        ? {
            id: typeof lead.id === "number" ? lead.id : null,
            nome_negocio: typeof lead.nome_negocio === "string" ? lead.nome_negocio : null,
            ramo_negocio: typeof lead.ramo_negocio === "string" ? lead.ramo_negocio : null,
            categoria: typeof lead.categoria === "string" ? lead.categoria : null,
            telefone: typeof lead.telefone === "string" ? lead.telefone : null,
            status: typeof lead.status === "string" ? lead.status : null,
            previa_status: typeof lead.previa_status === "string" ? lead.previa_status : null,
            link_previa: typeof lead.link_previa === "string" ? lead.link_previa : null,
            previa_link_enviado_em:
              typeof lead.previa_link_enviado_em === "string" ? lead.previa_link_enviado_em : null,
            opt_out: Boolean(lead.opt_out),
            business_details: bd,
          }
        : null,
      session: sessionData,
      messages,
      attemptsSent: Math.max(0, row.current_step - 1),
      lastFollowupSentAt: row.last_sent_at ?? null,
      hasActiveFutureAppointment,
      scheduledCallback,
      dailyInstanceCount: dailyCounters.instanceCount,
      dailyTenantCount: dailyCounters.tenantCount,
      chipHealth,
      previewOpenedAt: resolvedPreviewOpenedAt,
      lastCustomerInboundAt: igWindow?.lastInboundIso ?? null,
      igWindowExpiresAt: igWindow?.expiresAtIso ?? null,
      instagramFollowupBefore24h:
        typeof channelSettings?.instagram_followup_before_24h === "boolean"
          ? channelSettings.instagram_followup_before_24h
          : true,
      instagramFollowupWaFallback:
        typeof channelSettings?.instagram_followup_wa_fallback === "boolean"
          ? channelSettings.instagram_followup_wa_fallback
          : true,
    });

    if (evalRes.action === "cancel" || evalRes.action === "vetoed") {
      return { text: "", cancelReason: evalRes.reason, intelligentFollowupUsed: true };
    }
    if (evalRes.action === "reschedule") {
      return {
        text: "",
        outsideHours: true,
        rescheduleAtIso: evalRes.rescheduleAtIso,
        deferReason: evalRes.reason,
        schedules: typedAgent.schedules,
        is24h: typedAgent.is_24h,
        intelligentFollowupUsed: true,
      };
    }
    if (evalRes.action === "block" || evalRes.action === "defer") {
      const deferMs = evalRes.blockingLock?.code === "waiting_our_preview_delivery" || evalRes.blockingLock?.code === "human_handoff_active"
        ? 24 * 60 * 60 * 1000
        : 30 * 60 * 1000;
      return {
        text: "",
        outsideHours: true,
        rescheduleAtIso: new Date(now.getTime() + deferMs).toISOString(),
        deferReason: evalRes.reason,
        schedules: typedAgent.schedules,
        is24h: typedAgent.is_24h,
        intelligentFollowupUsed: true,
      };
    }

    const nextDelayMinutes = computeAgentFollowupStepDelayMinutes(
      typedAgent.options,
      row.current_step + 1,
      evalRes.stage,
    );

    return {
      text: evalRes.message || "",
      contextualAiUsed: evalRes.usedAi,
      intelligentFollowupUsed: true,
      nextDelayMinutes,
    };
  }

  // Modo legado: se for Instagram, exige janela 24h da Meta aberta (23.5h margem) e máx. 1 toque
  if (isInstagramJidSafe(row.remote_jid)) {
    const igWindow = await resolveInstagramWindowStatus(row.client_id, row.remote_jid);
    if (!igWindow.open) {
      return {
        text: "",
        cancelReason: "ig_window_24h_expired: janela de 24h do Instagram encerrada.",
      };
    }
    if (row.current_step > 1) {
      return {
        text: "",
        cancelReason: "ig_window_24h_single_touch_used: máximo de 1 follow-up por janela de 24h no Instagram.",
      };
    }
  }

  // Respeita expediente do agente (evita disparar follow-up de madrugada quando !is_24h).
  if (typedAgent.is_24h === false && Array.isArray(typedAgent.schedules) && typedAgent.schedules.length > 0) {
    if (checkSchedulesSync(typedAgent.schedules)) {
      return {
        text: "",
        outsideHours: true,
        schedules: typedAgent.schedules,
        is24h: typedAgent.is_24h,
      };
    }
  }

  const options = typedAgent.options?.follow_up as Record<string, unknown> | undefined;
  const stepKey = ["", "1h", "4h", "24h", "48h", "step5", "step6"][row.current_step];
  if (stepKey && options?.[`follow_up_${stepKey}_enabled`] === false) return { text: "" };

  let lead: Record<string, unknown> | null = null;
  if (row.lead_id) {
    const result = await supabaseAdmin
      .from("leads_extraidos")
      .select("id,nome_negocio,ramo_negocio,categoria,endereco,telefone,opt_out,business_details")
      .eq("id", row.lead_id)
      .eq("client_id", row.client_id)
      .maybeSingle();
    if (result.error) throw new Error("Dados de follow-up indisponíveis.");
    lead = result.data;
    if (lead?.opt_out === true) return null;
  } else if (await isLeadOptedOut(row.client_id, row.remote_jid).catch(() => false)) {
    // Mesmo sem lead_id vinculado na fila, respeita opt-out por JID / variantes BR.
    return null;
  }

  let template: unknown = stepKey ? options?.[`follow_up_${stepKey}_template`] : undefined;
  // Conecta cadência bifurcada pós-prévia (app_settings post_preview_followup:${clientId}) também no modo legado
  const legacyPostPreview = await loadPostPreviewFollowupBranch(
    row.client_id,
    row.remote_jid,
    typeof lead?.id === "number" ? lead.id : row.lead_id,
  );
  if (legacyPostPreview) {
    const legacyBd =
      lead?.business_details && typeof lead.business_details === "object"
        ? (lead.business_details as Record<string, unknown>)
        : null;
    const legacyTrack = normalizeTrackingStatusSafe(legacyBd);
    let opened = legacyTrack.opened;
    if (!opened && (legacyPostPreview.trackToken || legacyTrack.token)) {
      try {
        const { getPreviewTrackRecord } = await import("@/lib/preview-tracking");
        if (typeof getPreviewTrackRecord === "function") {
          const rec = await getPreviewTrackRecord(String(legacyPostPreview.trackToken || legacyTrack.token));
          if (rec && (rec.firstOpenedAt || rec.openCount > 0)) opened = true;
        }
      } catch { /* non-fatal */ }
    }
    const branchSteps = opened ? legacyPostPreview.stepsOpened : legacyPostPreview.stepsUnopened;
    const stepIdx = Math.max(0, row.current_step - 1);
    const branchTemplate = branchSteps[stepIdx]?.template;
    if (typeof branchTemplate === "string" && branchTemplate.trim()) {
      template = branchTemplate.trim();
    }
  }
  if ((typeof template !== "string" || !template.trim()) && row.current_step >= 5 && row.current_step <= 6) {
    const fallback4 = options?.follow_up_48h_template;
    if (typeof fallback4 === "string" && fallback4.trim()) template = fallback4;
  }
  if (typeof template !== "string" || !template.trim() || template.length > 4000) throw new Error("Template de follow-up inválido.");

  const nomeEmpresa = String(lead?.nome_negocio || "sua empresa");
  const ramoNegocio = String(lead?.ramo_negocio || lead?.categoria || "seu ramo");
  const fallbackText = renderTemplate(template, {
    remoteJid: row.remote_jid,
    nome_negocio: nomeEmpresa,
    ramo_negocio: ramoNegocio,
    categoria: String(lead?.categoria || ""),
    endereco: String(lead?.endereco || ""),
    telefone: String(lead?.telefone || row.remote_jid.split("@")[0]),
  }, { spintax: true });

  const contextualEnabled = options?.contextual_ai_enabled !== false;
  if (contextualEnabled) {
    const recent = await fetchRecentConversationHistory(row.client_id, row.remote_jid, 12);
    if (recent.messageCount > 0 && recent.formatted) {
      const customPrompt =
        typeof options?.contextual_ai_prompt === "string" && options.contextual_ai_prompt.trim()
          ? options.contextual_ai_prompt.trim()
          : `Você é ${typedAgent.name || "o assistente comercial"}. Retome a conversa com naturalidade considerando a última objeção, dúvida ou assunto falado pelo lead, usando a mensagem-base apenas como direção de intenção.`;
      const preferredModel =
        typeof options?.contextual_ai_model === "string" && options.contextual_ai_model.trim()
          ? options.contextual_ai_model.trim()
          : String(typedAgent.target_model || "").trim();

      const contextualText = await generateContextualFollowupWithTimeout({
        baseMessage: fallbackText,
        customPrompt,
        model: preferredModel,
        nomeEmpresa,
        ramo: ramoNegocio,
        history: recent.formatted,
        stepNumber: row.current_step,
        clientId: row.client_id,
        remoteJid: row.remote_jid,
        agentId: row.agent_id,
      });

      const legacyNextDelayMinutes = computeAgentFollowupStepDelayMinutes(
        typedAgent.options,
        row.current_step + 1,
        null,
      );

      if (contextualText) {
        return {
          text: contextualText,
          contextualAiUsed: true,
          nextDelayMinutes: legacyNextDelayMinutes,
        };
      }
    }
  }

  return {
    text: fallbackText,
    contextualAiUsed: false,
    nextDelayMinutes: computeAgentFollowupStepDelayMinutes(
      typedAgent.options,
      row.current_step + 1,
      null,
    ),
  };
}

function reportFollowupDeliveryFeedback(
  clientId: string,
  instanceName: string,
  statusText: "error" | "delivered"
): void {
  if (!clientId || !instanceName) return;
  import("@/lib/warmup/warmup-engine")
    .then((m) => m.recordWebhookDeliveryFeedback?.({ clientId, instanceName, statusText }))
    .catch(() => {});
}

async function processClaim(row: ClaimedFollowUp): Promise<void> {
  let hasIntent = false;
  try {
    // Trap #2: aceitar JID WhatsApp válido + Instagram ativo (`ig:<digits>`)
    if (!isValidFollowupJid(row.remote_jid) || !row.instance_name) throw new Error("Destino de follow-up inválido.");
    const access = await evaluateInboundAccess({
      clientId: row.client_id,
      instanceName: row.instance_name,
      remoteJid: row.remote_jid,
    });
    if (!access.allowed) {
      const blockReason =
        access.reason === "personal_blacklist"
          ? "Bloqueado na lista de exceções pessoais."
          : access.reason === "not_a_crm_lead"
            ? "Instância em modo pessoal: contato não é lead do CRM."
            : `Follow-up bloqueado (${access.reason}).`;
      await rpc("release_agent_followup", {
        ...ownership(row),
        p_status: "cancelled",
        p_error: blockReason,
      });
      return;
    }
    const rendered = await messageFor(row);
    if (rendered === null) {
      await rpc("release_agent_followup", { ...ownership(row), p_status: "cancelled", p_error: "Lead solicitou opt-out." });
      return;
    }
    if (rendered.cancelReason) {
      await rpc("release_agent_followup", { ...ownership(row), p_status: "cancelled", p_error: rendered.cancelReason });
      return;
    }
    if (rendered.outsideHours || rendered.rescheduleAtIso) {
      const nextWindowIso =
        rendered.rescheduleAtIso ||
        computeNextBusinessWindowAt(new Date(), rendered.schedules, rendered.is24h)?.toISOString() ||
        null;
      if (nextWindowIso) {
        try {
          await rpc("reschedule_agent_followup", {
            ...ownership(row),
            p_next_send_at: nextWindowIso,
          });
          return;
        } catch {
          // Retrocompatibilidade caso a migration 029 ainda não tenha sido aplicada no banco.
        }
      }
      await rpc("release_agent_followup", {
        ...ownership(row),
        p_status: "pending",
        p_error: rendered.deferReason || "Fora do horário comercial do agente.",
      });
      return;
    }
    const message = rendered.text;

    let connProvider: string | null = null;
    try {
      const { data: conn } = await supabaseAdmin!
        .from("channel_connections")
        .select("provider")
        .eq("instance_name", row.instance_name)
        .eq("client_id", row.client_id)
        .maybeSingle();
      connProvider = conn?.provider || null;
    } catch { /* fallback para Evolution HTTP */ }

    const isInstagramSend =
      isInstagramJidSafe(row.remote_jid) || isInstagramProviderSafe(connProvider);

    // Defesa em profundidade (Trap #4): checa janela 24h da Meta antes de enviar no Instagram
    if (isInstagramSend) {
      const igWin = await resolveInstagramWindowStatus(row.client_id, row.remote_jid);
      if (!igWin.open) {
        await rpc("release_agent_followup", {
          ...ownership(row),
          p_status: "cancelled",
          p_error: "ig_window_24h_expired: janela de 24h da Meta encerrada.",
        });
        return;
      }
    }

    const deferFollowupForGovernor = async (waitMs: number, reason: string): Promise<void> => {
      const nextIso = new Date(Date.now() + Math.max(60_000, waitMs)).toISOString();
      try {
        await rpc("reschedule_agent_followup", {
          ...ownership(row),
          p_next_send_at: nextIso,
        });
        return;
      } catch {
        // fallback caso migration 029 ainda não tenha sido aplicada
      }
      await rpc("release_agent_followup", {
        ...ownership(row),
        p_status: "pending",
        p_error: reason,
      });
    };

    const governedByMeta = isInstagramSend
      ? false
      : await isAgentFollowupInstanceGovernedByMeta(row.client_id, row.instance_name);
    let outboundSlot: ReserveSlotResult | null = null;
    if (governedByMeta) {
      const govDecision = await canDispatchOnInstance({
        clientId: row.client_id,
        instanceName: row.instance_name,
        kind: "followup",
      });
      if (!govDecision.allowed) {
        const waitMs = govDecision.hardBlocked ? 60 * 60 * 1000 : 15 * 60 * 1000;
        await deferFollowupForGovernor(
          waitMs,
          govDecision.reason || `Chip ${row.instance_name} bloqueado pelo governador Anti-Ban.`
        );
        return;
      }
      outboundSlot = await reserveOutboundSlot({
        clientId: row.client_id,
        instanceName: row.instance_name,
        kind: "followup",
        remoteJid: row.remote_jid,
      });
      if (!outboundSlot.granted) {
        await deferFollowupForGovernor(
          outboundSlot.retryAfterMs || 5 * 60 * 1000,
          outboundSlot.reason || `Mutex/orçamento indisponível em ${row.instance_name}.`
        );
        return;
      }
    }

    try {
      const attempt = randomUUID();
      // Após tentar persistir intenção, uma resposta perdida também é ambígua.
      hasIntent = true;
      const basePrepareArgs: Record<string, unknown> = {
        ...ownership(row),
        p_attempt: attempt,
        p_content: message,
      };
      const hasNextDelay =
        typeof rendered.nextDelayMinutes === "number" &&
        Number.isFinite(rendered.nextDelayMinutes) &&
        rendered.nextDelayMinutes > 0;

      let prepared: { action?: string } | null = null;
      if (hasNextDelay && supabaseAdmin) {
        const { data: prepData, error: prepErr } = await supabaseAdmin.rpc("prepare_agent_followup", {
          ...basePrepareArgs,
          p_next_delay_minutes: Math.round(rendered.nextDelayMinutes!),
        });
        if (prepErr) {
          const errCode = String((prepErr as { code?: string }).code || "");
          const errMsg = String((prepErr as { message?: string }).message || "");
          const isSignatureFallback =
            errCode === "42883" ||
            errCode === "PGRST202" ||
            /could not find the function|prepare_agent_followup/i.test(errMsg);
          if (isSignatureFallback) {
            prepared = (await rpc("prepare_agent_followup", basePrepareArgs)) as { action?: string } | null;
          } else {
            throw new Error("Operação persistida de follow-up não confirmada.");
          }
        } else {
          prepared = prepData as { action?: string } | null;
        }
      } else {
        prepared = (await rpc("prepare_agent_followup", basePrepareArgs)) as { action?: string } | null;
      }
      if (prepared?.action === "cancelled" || prepared?.action === "skipped") return;
      if (prepared?.action !== "send") throw new Error("Intenção de follow-up não confirmada.");

      // Registra envio pendente para evitar auto-pausa falsa quando o echo chegar no webhook
      try {
        const { registerPendingAutomatedSend } = await import("@/lib/manual-send-registry");
        registerPendingAutomatedSend(row.instance_name, row.remote_jid, message);
      } catch { /* ignore */ }

      // C6: Envia presença "digitando..." proporcional ao texto antes do disparo real (somente WhatsApp!)
      if (!isInstagramSend) {
        const composingMs = computeAgentFollowupComposingMs(message.length);
        try {
          if (connProvider === "evolution_go") {
            const { sendPresence } = await import("@/lib/channel");
            await sendPresence(row.remote_jid, "composing", row.instance_name, composingMs).catch(() => false);
          } else if (connProvider !== "whatsapp_cloud") {
            const evoMod = (await import("@/lib/evolution")) as {
              evolution?: {
                sendPresence?: (
                  remoteJid: string,
                  presence: "composing" | "recording" | "paused",
                  instanceName: string,
                  delayMs?: number
                ) => Promise<unknown>;
              };
            };
            if (evoMod.evolution && typeof evoMod.evolution.sendPresence === "function") {
              await evoMod.evolution
                .sendPresence(row.remote_jid, "composing", row.instance_name, composingMs)
                .catch(() => false);
            }
          }
        } catch { /* presença é best-effort */ }
      }

      let providerId: unknown = null;
      if (isInstagramSend || connProvider === "whatsapp_cloud" || connProvider === "evolution_go") {
        const { sendMessage } = await import("@/lib/channel");
        const sendRes = await sendMessage(row.remote_jid, message, row.instance_name);
        if (!sendRes.ok) {
          if (!isInstagramSend) {
            reportFollowupDeliveryFeedback(row.client_id, row.instance_name, "error");
          }
          throw new Error(sendRes.error || "Resultado de follow-up não confirmado pelo provider.");
        }
        providerId = sendRes.messageId || null;
      } else {
        const config = await getEvolutionConfig();
        const endpoint = new URL(`${config.url.replace(/\/$/, "")}/message/sendText/${encodeURIComponent(row.instance_name)}`);
        if (!["http:", "https:"].includes(endpoint.protocol) || !config.apiKey) throw new Error("Transporte de follow-up inválido.");
        const response = await fetch(endpoint, { method: "POST", headers: { "Content-Type": "application/json", apikey: config.apiKey }, body: JSON.stringify({ number: row.remote_jid, text: message }), signal: AbortSignal.timeout(30_000) });
        if (!response.ok) {
          reportFollowupDeliveryFeedback(row.client_id, row.instance_name, "error");
          throw new Error("Resultado de follow-up não confirmado pelo provider.");
        }
        const result: unknown = await response.json();
        providerId = result && typeof result === "object" && "key" in result && result.key && typeof result.key === "object" && "id" in result.key ? result.key.id : null;
      }

      if (typeof providerId !== "string" || !providerId.trim() || providerId.length > 500) throw new Error("Envio de follow-up sem identificação confirmada.");
      if (governedByMeta) {
        await recordMessageAck({
          clientId: row.client_id,
          instanceName: row.instance_name,
          messageId: providerId,
          remoteJid: row.remote_jid,
          ackLevel: "sent",
        }).catch(() => null);
      }
      try {
        const { registerAiSend } = await import("@/lib/manual-send-registry");
        registerAiSend(providerId);
      } catch { /* ignore */ }
      const finalized = await rpc("finish_agent_followup", { ...ownership(row), p_attempt: attempt, p_provider_id: providerId });
      if (!finalized) throw new Error("Conclusão de follow-up não confirmada.");
      if (rendered.intelligentFollowupUsed) {
        recordIntelligentFollowupDailySend(row.client_id, row.instance_name).catch(() => {});
      }
      reportFollowupDeliveryFeedback(row.client_id, row.instance_name, "delivered");
    } finally {
      outboundSlot?.release();
    }
  } catch {
    try {
      await rpc("release_agent_followup", { ...ownership(row), p_status: hasIntent ? "ambiguous" : "failed", p_error: hasIntent ? "Resultado do envio não confirmado; reconciliação necessária antes de qualquer repetição." : "Preparação de follow-up falhou; nenhum envio iniciado." });
    } catch { console.error("[FOLLOWUP WORKER] Não foi possível registrar o bloqueio; claim/intenção permanecem protegidos no banco."); }
    console.error("[FOLLOWUP WORKER] Execução não confirmada. Nenhum retry de envio realizado.");
  }
}

export async function runFollowUpWorker(): Promise<void> {
  if (process.env.AGENT_FOLLOWUP_WORKER_ENABLED !== "true") return;
  const isTestEnv = process.env.VITEST === "true" || process.env.NODE_ENV === "test";
  let processedInBatch = 0;
  for (let count = 0; count < 50; count++) {
    let data: unknown;
    try { data = await rpc("claim_agent_followup", { p_claim: randomUUID(), p_lease_seconds: 120 }); }
    catch { console.error("[FOLLOWUP WORKER] Claim indisponível. Verifique a migration 021 antes de habilitar."); return; }
    const row = Array.isArray(data) ? data[0] as ClaimedFollowUp | undefined : undefined;
    if (!row) return;
    if (processedInBatch > 0 && !isTestEnv) {
      await new Promise((r) => setTimeout(r, computeAgentFollowupBatchDelayMs()));
    }
    await processClaim(row);
    processedInBatch++;
  }
}
