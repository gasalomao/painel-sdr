/**
 * Worker de Follow-up automático.
 *
 * Fluxo por target:
 *   1. Chega `next_send_at`; se o cliente respondeu desde `last_sent_at`, marca
 *      como "responded" e move o lead para "interessado" (respeita hierarquia).
 *   2. Senão, renderiza o template do passo atual (com variáveis) e, se a IA
 *      estiver ativa, passa pelo agente Gemini com o prompt custom + histórico
 *      da conversa para gerar uma mensagem mais contextual.
 *   3. Envia via Evolution com jitter entre envios (anti-bloqueio).
 *   4. Avança `current_step`; se o próximo passo não existe → target virou
 *      "exhausted": move o lead para "sem_interesse" com motivo e registra no
 *      historico_ia_leads.
 */

import { supabaseAdmin as supabase } from "@/lib/supabase_admin";
import * as channel from "@/lib/channel";
import { leadRowToTemplateContext, renderTemplate } from "@/lib/template-vars";
import { sanitizeAgentAnswer, splitMessage } from "@/lib/agent-format";
import {
  findOrCreateContactSession,
  persistOutgoingMessage,
  isWithinHourWindow,
  jitterMs,
} from "@/lib/campaign-worker";
import { logTokenUsage } from "@/lib/token-usage";
import { registerPendingAutomatedMedia, registerPendingAutomatedSend } from "@/lib/manual-send-registry";
import { isInstanceOwnedByClient } from "@/lib/tenant";
import { isClientActiveCached, isClientAdminCached } from "@/lib/saas-limits";
import { guardTenantAiQuota } from "@/lib/ai-quota-guard";
import {
  evaluateWeekendB2BGuard,
  isAutoPoolInstance,
  parseWeekendB2BGuardMode,
  type WeekendB2BGuardMode,
} from "@/lib/campaign-pool";
import { getBrazilPhoneVariants, isInstagramJid } from "@/lib/jid-utils";
import { isInstagramProvider } from "@/lib/providers/types";
import { isChatRowInbound, isChatRowOutbound } from "@/lib/chat-direction";
import { calculateChunkTypingMs, calculateTypingDelayMs, DEFAULT_TYPING_DELAY_CONFIG } from "@/lib/agent-delay";
import { applyFollowupTextVariation, syncGreetingToCurrentHour } from "@/lib/antiban-mixer";
import {
  detectExternalInstitutionalBot,
  evaluateIntelligentFollowupFull,
  extractPreviewTrackingStatus,
  loadScheduledCallbackForLead,
  normalizeIntelligentFollowupStrategy,
  readIntelligentFollowupDailyCounters,
  recordIntelligentFollowupDailySend,
  type FollowupChipHealthSnapshot,
  type FollowupHistoryMessage,
} from "@/lib/intelligent-followup";
import {
  canDispatchOnInstance,
  recordMessageAck,
  reserveOutboundSlot,
  type ReserveSlotResult,
} from "@/lib/warmup/chip-reputation-governor";
import { loadMetaChipStateMap } from "@/lib/warmup/meta-trust-engine";
import { evaluateInboundAccess } from "@/lib/personal-mode";

async function isFollowupWorkerInstanceGovernedByMeta(
  clientId: string,
  instanceName: string
): Promise<boolean> {
  if (!clientId || !instanceName || isAutoPoolInstance(instanceName)) return false;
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

type FollowupStep = {
  day_offset: number;
  template: string;
};

type FollowupCampaign = {
  id: string;
  client_id: string;
  name: string;
  instance_name: string;
  ai_enabled: boolean;
  ai_model: string | null;
  ai_prompt: string | null;
  steps: FollowupStep[];
  min_interval_seconds: number;
  max_interval_seconds: number;
  allowed_start_hour: number;
  allowed_end_hour: number;
  auto_execute: boolean;
  humanize_messages?: boolean;
  media_url?: string | null;
  media_type?: string | null;
  media_caption?: string | null;
  media_file_name?: string | null;
  media_mimetype?: string | null;
  status: string;
};

type FollowupTarget = {
  id: string;
  client_id: string;
  followup_campaign_id: string;
  lead_id: number | null;
  remote_jid: string;
  nome_negocio: string | null;
  ramo_negocio: string | null;
  current_step: number;
  last_sent_at: string | null;
  next_send_at: string | null;
  status: string;
  error_message?: string | null;
  last_message_id: string | null;
};

// ============================================================
// Helpers
// ============================================================

// Cacheia se a tabela existe pra não poluir log toda vez que insere.
let followupLogsAvailable: boolean | null = null;

export async function addFollowupLog(
  campaignId: string,
  clientId: string,
  message: string,
  level: "info" | "success" | "warning" | "error" = "info"
) {
  console.log(`[FOLLOWUP_LOG][${level.toUpperCase()}] ${campaignId} | ${message}`);

  // Erros também persistem no last_error da campanha (visível no card)
  if (level === "error") {
    supabase.from("followup_campaigns").update({
      last_error: message.slice(0, 500),
      last_error_at: new Date().toISOString(),
    }).eq("id", campaignId).eq("client_id", clientId).then(() => {}, () => {});
  }

  if (followupLogsAvailable === false) return;
  try {
    const { error } = await supabase.from("followup_logs").insert({
      followup_campaign_id: campaignId,
      client_id: clientId,
      message,
      level,
    });
    if (error) {
      if ((error as any).code === "42P01") {
        console.warn("[FOLLOWUP_LOG] tabela followup_logs não existe. Rode criar_followup.sql.");
        followupLogsAvailable = false;
      }
    } else {
      followupLogsAvailable = true;
    }
  } catch {}
}

async function loadCampaign(id: string, clientId: string): Promise<FollowupCampaign | null> {
  const { data } = await supabase
    .from("followup_campaigns")
    .select("*")
    .eq("id", id)
    .eq("client_id", clientId)
    .maybeSingle();
  return (data as FollowupCampaign) || null;
}

async function getApiKey(): Promise<string | null> {
  try {
    const { getAiKeys } = await import("@/lib/ai-keys");
    const keys = await getAiKeys();
    return keys.gemini || null;
  } catch {
    return null;
  }
}

const IG_CAMPAIGN_FOLLOWUP_WINDOW_MS = 24 * 60 * 60 * 1000;
const IG_CAMPAIGN_FOLLOWUP_SAFE_MARGIN_MS = 30 * 60 * 1000;

function isInstagramJidSafe(jid: string | null | undefined): boolean {
  if (!jid) return false;
  if (typeof isInstagramJid === "function") return isInstagramJid(jid);
  return /^(?:ig:\d{5,30}|ig-pending:[a-z0-9._]{1,30})$/i.test(String(jid).trim());
}

function isInstagramProviderSafe(provider: string | null | undefined): boolean {
  return isInstagramProvider(provider);
}

async function isInstagram24hWindowOpenForCampaignFollowup(
  clientId: string,
  remoteJid: string,
): Promise<boolean> {
  if (!supabase || !clientId || !remoteJid) return false;
  if (!/^ig:\d{5,30}$/i.test(remoteJid.trim())) return false; // ig-pending:* não tem janela aberta
  const nowMs = Date.now();
  let expiryMs = NaN;

  try {
    const { data: sess, error } = await supabase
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
        if (Number.isFinite(ms)) expiryMs = ms;
      } else if (s.last_customer_message_at) {
        const ms = new Date(s.last_customer_message_at).getTime();
        if (Number.isFinite(ms)) expiryMs = ms + IG_CAMPAIGN_FOLLOWUP_WINDOW_MS;
      }
    }
  } catch { /* fallback chats_dashboard se 037 não aplicada */ }

  if (!Number.isFinite(expiryMs)) {
    try {
      const { data: rows } = await supabase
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
            expiryMs = ms + IG_CAMPAIGN_FOLLOWUP_WINDOW_MS;
            break;
          }
        }
      }
    } catch { /* ignore */ }
  }

  return Number.isFinite(expiryMs) && nowMs < expiryMs - IG_CAMPAIGN_FOLLOWUP_SAFE_MARGIN_MS;
}

function expandBrazilJidVariants(remoteJid: string, includeBareDigits = false): string[] {
  if (!remoteJid || isInstagramJidSafe(remoteJid) || remoteJid.includes("@g.us") || remoteJid.includes("@lid")) {
    return remoteJid ? [remoteJid] : [];
  }
  const variants = new Set<string>([remoteJid]);
  for (const digits of getBrazilPhoneVariants(remoteJid)) {
    if (digits.length >= 10) {
      if (includeBareDigits) variants.add(digits);
      variants.add(`${digits}@s.whatsapp.net`);
    }
  }
  return Array.from(variants);
}

async function clientRespondedSince(remoteJid: string, sinceIso: string, clientId: string): Promise<boolean> {
  const jidVariants = expandBrazilJidVariants(remoteJid);

  const firstRes = await supabase
    .from("chats_dashboard")
    .select("id, sender_type, is_from_me")
    .in("remote_jid", jidVariants)
    .eq("client_id", clientId)
    .gt("created_at", sinceIso)
    .limit(50);

  let data = firstRes.data;
  if (firstRes.error && /is_from_me|column/i.test(String(firstRes.error.message || ""))) {
    const retry = await supabase
      .from("chats_dashboard")
      .select("id, sender_type")
      .in("remote_jid", jidVariants)
      .eq("client_id", clientId)
      .gt("created_at", sinceIso)
      .limit(50);
    data = retry.data as any;
  }

  return Array.isArray(data) && data.some((row) => isChatRowInbound(row as any));
}

/**
 * Detecta se um operador humano assumiu a conversa manualmente no X1 (`sender_type = 'human'`)
 * após o último disparo de follow-up, evitando envio automático por cima do fechamento humano.
 */
export async function hasHumanRepliedSince(
  remoteJid: string,
  sinceIso: string,
  clientId: string
): Promise<boolean> {
  const jidVariants = expandBrazilJidVariants(remoteJid);
  try {
    const { data } = await supabase
      .from("chats_dashboard")
      .select("id, sender_type")
      .in("remote_jid", jidVariants)
      .eq("client_id", clientId)
      .eq("sender_type", "human")
      .gt("created_at", sinceIso)
      .limit(1);
    return Array.isArray(data) && data.length > 0;
  } catch {
    return false;
  }
}

export async function getConversationHistory(remoteJid: string, clientId: string, limit = 80): Promise<string> {
  // Limit DEFAULT 80 (era 20). Usa variantes BR (8/9 dígitos) para não perder
  // o histórico quando o disparo inicial salvou o JID canônico diferente.
  const jidVariants = expandBrazilJidVariants(remoteJid);
  const firstHist = await supabase
    .from("chats_dashboard")
    .select("content, sender_type, is_from_me, created_at")
    .in("remote_jid", jidVariants)
    .eq("client_id", clientId)
    .order("created_at", { ascending: false })
    .limit(limit);

  let data = firstHist.data;
  if (firstHist.error && /is_from_me|column/i.test(String(firstHist.error.message || ""))) {
    const retry = await supabase
      .from("chats_dashboard")
      .select("content, sender_type, created_at")
      .in("remote_jid", jidVariants)
      .eq("client_id", clientId)
      .order("created_at", { ascending: false })
      .limit(limit);
    data = retry.data as any;
  }

  if (!data || data.length === 0) return "(sem histórico — este é o primeiro contato)";
  return data
    .reverse()
    .map((m) => `[${new Date(m.created_at).toLocaleString("pt-BR")}] ${isChatRowOutbound(m as any) ? "SDR" : "CLIENTE"}: ${m.content || "(mensagem sem texto)"}`)
    .join("\n");
}

/**
 * Move o lead para "sem_interesse" no CRM após esgotar follow-ups sem resposta.
 */
async function moveLeadExhausted(opts: {
  remoteJid: string;
  clientId: string;
  attempts: number;
  campaignName: string;
}) {
  const motivo = `Fiz ${opts.attempts} follow-up${opts.attempts === 1 ? "" : "s"} e 0 resposta. Campanha: "${opts.campaignName}".`;
  const resumo = `Cliente não respondeu após ${opts.attempts} tentativa${opts.attempts === 1 ? "" : "s"} de reengajamento.`;

  const jidVariants = expandBrazilJidVariants(opts.remoteJid, true);
  let { data: lead } = await supabase
    .from("leads_extraidos")
    .select("id, status")
    .eq("remoteJid", opts.remoteJid)
    .eq("client_id", opts.clientId)
    .maybeSingle();

  if (!lead && jidVariants.length > 1) {
    const { data: fallbackLeads } = await supabase
      .from("leads_extraidos")
      .select("id, status")
      .in("remoteJid", jidVariants)
      .eq("client_id", opts.clientId)
      .limit(1);
    lead = Array.isArray(fallbackLeads) ? fallbackLeads[0] || null : null;
  }

  const nowIso = new Date().toISOString();

  if (lead) {
    // Só rebaixa para sem_interesse; estados terminais já setados também são mantidos
    if (lead.status !== "fechado" && lead.status !== "sem_interesse" && lead.status !== "descartado") {
      await supabase
        .from("leads_extraidos")
        .update({
          status: "sem_interesse",
          justificativa_ia: motivo,
          resumo_ia: resumo,
          ia_last_analyzed_at: nowIso,
          updated_at: nowIso,
        })
        .eq("id", lead.id)
        .eq("client_id", opts.clientId);

      await supabase.from("historico_ia_leads").insert({
        client_id: opts.clientId,
        remote_jid: opts.remoteJid,
        nome_negocio: null,
        status_antigo: lead.status || "nenhum",
        status_novo: "sem_interesse",
        razao: motivo,
        resumo,
        batch_id: `followup-exhausted-${Date.now()}`,
      });
    }
  }
}

/**
 * Quando o cliente respondeu, promove o lead para "interessado" (se ainda não
 * estiver num estágio mais alto).
 */
async function moveLeadResponded(remoteJid: string, clientId: string) {
  const jidVariants = expandBrazilJidVariants(remoteJid, true);
  let { data: lead } = await supabase
    .from("leads_extraidos")
    .select("id, status")
    .eq("remoteJid", remoteJid)
    .eq("client_id", clientId)
    .maybeSingle();

  if (!lead && jidVariants.length > 1) {
    const { data: fallbackLeads } = await supabase
      .from("leads_extraidos")
      .select("id, status")
      .in("remoteJid", jidVariants)
      .eq("client_id", clientId)
      .limit(1);
    lead = Array.isArray(fallbackLeads) ? fallbackLeads[0] || null : null;
  }
  if (!lead) return;

  const ordered = ["novo", "primeiro_contato", "interessado", "follow-up", "agendado", "fechado"];
  const atual = ordered.indexOf(lead.status || "novo");
  const alvo = ordered.indexOf("interessado");
  const isTerminal = ["sem_interesse", "descartado"].includes(lead.status || "");
  if (!isTerminal && atual < alvo) {
    await supabase
      .from("leads_extraidos")
      .update({ status: "interessado", updated_at: new Date().toISOString() })
      .eq("id", lead.id)
      .eq("client_id", clientId);
  }
}

// ============================================================
// IA: reescreve a mensagem com base no histórico + prompt custom
// ============================================================

export async function personalizeFollowupWithAI(opts: {
  baseMessage: string;
  customPrompt: string;
  model: string;
  nome_empresa: string;
  ramo: string;
  history: string;
  apiKey?: string | null;
  stepNumber: number;
  campaignId?: string;
  campaignName?: string;
  clientId: string;
  /** remoteJid pra puxar o briefing IA cacheado (lead-intelligence). */
  remoteJid?: string;
}): Promise<string> {
  const { resolveModel } = await import("@/lib/ai-default-model");
  const modelId = await resolveModel(opts.model, opts.clientId);
  if (!modelId) throw new Error("Modelo IA não configurado pelo admin");

  // Briefing cacheado entra antes das instruções pra IA.
  let intelContext = "";
  if (opts.remoteJid) {
    try {
      const { getCachedIntelligence, intelligenceToPromptContext } = await import("@/lib/lead-intelligence");
      const intel = await getCachedIntelligence(opts.remoteJid, opts.clientId);
      if (intel) intelContext = intelligenceToPromptContext(intel) + "\n\n";
    } catch {}
  }

  const prompt = `${opts.customPrompt || "Você é um SDR profissional e cordial que faz follow-up de forma natural, sem ser insistente."}

${intelContext}`;
  // Cap de segurança do histórico no prompt para evitar explosão de tokens em chats muito longos
  const trimmedHistory = opts.history && opts.history.length > 3500
    ? "...[início omitido]...\n" + opts.history.slice(-3500)
    : opts.history;

  const fullPrompt = prompt + `

# DADOS DO LEAD
- Empresa: ${opts.nome_empresa || "(desconhecida)"}
- Ramo: ${opts.ramo || "(desconhecido)"}
- Este é o follow-up número ${opts.stepNumber}.

# HISTÓRICO COMPLETO DA CONVERSA (antigo → recente)
${trimmedHistory}

# MENSAGEM-BASE (escrita pelo operador — adapte mas não copie literal)
"""
${opts.baseMessage}
"""

# COMO ANALISAR A CONVERSA ANTES DE GERAR A MENSAGEM

Antes de escrever, faça essa análise mental (não devolva, é só pra você):

1. **Estágio do lead** — onde a conversa parou? (sem resposta / interesse vago / pediu detalhes / pediu preço / disse "depois entro em contato" / pediu pra parar / agendou / silenciou após detalhes).
2. **Última coisa que o CLIENTE disse** — exata. É a base do gancho.
3. **Quantas vezes o SDR já tentou** sem resposta? Se >2 silêncios consecutivos, tom mais leve / "sem problema se não fizer sentido agora".
4. **Promessas/combinados** já feitos pelo SDR (ex: "te envio amanhã", "te ligo segunda"). Cumpra ou refira-se a eles.
5. **Sinais de saturação** — palavras tipo "obrigado", "depois vejo", "já temos" → sugerem espaçar / fechar elegantemente.
6. **Sinais de interesse latente** — "manda a tabela", "me liga", "qual valor" → vire o foco pra ação concreta.

# REGRAS DE GERAÇÃO

- UMA mensagem curta em PT-BR (até 3 frases, idealmente 1-2).
- NUNCA repita exatamente o que o SDR já escreveu antes.
- Puxe gancho do que o CLIENTE disse por último, se houver.
- Tom humano, sem clichês de vendedor agressivo. Sem "espero que esteja tudo bem".
- Se cliente já pediu pra parar / não tem interesse → escreva algo que ENCERRE com classe ("entendido, fico à disposição se mudar de ideia") em vez de mais um pitch.
- Sem emojis exagerados (no máx 1 emoji se fizer sentido).
- NÃO invente dados (preço, prazo, condições) que não estão no histórico.
- Devolva APENAS a mensagem final. Sem aspas, sem JSON, sem markdown, sem explicação, sem rótulo.`;

  // thinkingBudget=0 + maxOutputTokens=280: follow-up curto economiza tokens de saída em todos os provedores.
  const { generateText, providerOf } = await import("@/lib/ai-provider");
  const { getAiKeys } = await import("@/lib/ai-keys");
  const keys = await getAiKeys();
  const out = await generateText({
    modelRef: modelId,
    prompt: fullPrompt,
    temperature: 0.6,
    reasoningMode: 0,
    thinkingBudget: 0,
    maxOutputTokens: 280,
    geminiApiKey: opts.apiKey || keys.gemini,
    openrouterApiKey: keys.openrouter,
    nvidiaApiKey: keys.nvidia,
  });

  const resolvedProv = out.provider || providerOf(modelId);
  const provLabel =
    resolvedProv === "openrouter"
      ? "OpenRouter"
      : resolvedProv === "nvidia"
        ? "NVIDIA NIM"
        : resolvedProv === "gateway"
          ? "OpenCode Gateway"
          : "Gemini";

  logTokenUsage({
    source: "followup",
    sourceId: opts.campaignId || null,
    sourceLabel: opts.campaignName || "Follow-up",
    model: out.modelUsed,
    provider: provLabel,
    promptTokens: out.usage.promptTokens,
    completionTokens: out.usage.completionTokens,
    totalTokens: out.usage.totalTokens,
    cachedTokens: out.usage.cachedTokens,
    costUsd: out.usage.costUsd,
    clientId: opts.clientId,
    metadata: { stepNumber: opts.stepNumber, nome_empresa: opts.nome_empresa },
  });

  return sanitizeAgentAnswer(out.text).replace(/^["']|["']$/g, "").trim();
}

// ============================================================
// Anti-Spam Hardening para Follow-ups Frios & Controle de Retries
// ============================================================

export const MIN_COLD_FOLLOWUP_SPACING_HOURS = 24;
export const ESCALATED_COLD_FOLLOWUP_SPACING_HOURS = 48;
export const MAX_UNANSWERED_COLD_FOLLOWUPS = 3;
export const MAX_FOLLOWUP_RETRY_ATTEMPTS = 3;

const FOLLOWUP_WARNING_COOLDOWN_MS = 60 * 60 * 1000;
const _lastFollowupWarningMap = new Map<string, { at: number; message: string }>();

export function resetFollowupWarningThrottleForTests(): void {
  _lastFollowupWarningMap.clear();
}

export function shouldEmitFollowupWarning(
  campaignId: string,
  reasonKey: string,
  message: string,
  nowMs = Date.now()
): boolean {
  const key = `${campaignId}:${reasonKey}`;
  const prev = _lastFollowupWarningMap.get(key);
  if (prev && prev.message === message && nowMs - prev.at < FOLLOWUP_WARNING_COOLDOWN_MS) {
    return false;
  }
  _lastFollowupWarningMap.set(key, { at: nowMs, message });
  return true;
}

export function parseFollowupAttemptCount(errorMessage?: string | null): number {
  if (!errorMessage) return 0;
  const m = String(errorMessage).match(/^\[tentativa\s+(\d+)\/\d+\]/i);
  return m?.[1] ? Math.max(0, Number(m[1]) || 0) : 0;
}

export type ColdFollowupSpacingDecision = {
  action: "allow" | "reschedule" | "responded" | "exhaust";
  nextSendAtIso?: string;
  reason?: string;
  unansweredStreak: number;
  requiredHours?: number;
};

/**
 * Blindagem Anti-Spam para follow-ups sem resposta (evita bombardear 3–4 mensagens
 * rápidas no mesmo lead frio, principal gatilho de Spam Report na Meta):
 * - Se no step 0 a última mensagem da conversa já for do CLIENTE, encerra como "responded".
 * - Se já foram enviados >= 3 follow-ups frios sem nenhuma resposta do lead, encerra ("exhaust").
 * - Impõe espaçamento mínimo de 24h após o 1º toque sem resposta e 48h entre toques
 *   frios subsequentes sem resposta.
 */
export function evaluateColdFollowupSpacing(params: {
  currentStep: number;
  lastSentAt: string | null;
  recentMessages: Array<{
    sender_type?: string | null;
    is_from_me?: boolean | null;
    created_at?: string | null;
  }>;
  nowMs?: number;
}): ColdFollowupSpacingDecision {
  const nowMs = params.nowMs ?? Date.now();
  const sorted = [...(params.recentMessages || [])].sort((a, b) => {
    const ta = a.created_at ? new Date(a.created_at).getTime() : 0;
    const tb = b.created_at ? new Date(b.created_at).getTime() : 0;
    return tb - ta;
  });

  const hasAnyInbound = sorted.some((m) => isChatRowInbound(m as any));
  const latest = sorted[0] || null;

  if (!params.lastSentAt && latest && isChatRowInbound(latest as any)) {
    return {
      action: "responded",
      reason: "latest_message_from_customer",
      unansweredStreak: 0,
    };
  }

  let unansweredOutboundCount = 0;
  let newestUnansweredOutboundMs: number | null = null;
  for (const m of sorted) {
    if (isChatRowInbound(m as any)) break;
    if (isChatRowOutbound(m as any)) {
      unansweredOutboundCount++;
      const ts = m.created_at ? new Date(m.created_at).getTime() : NaN;
      if (Number.isFinite(ts) && (newestUnansweredOutboundMs === null || ts > newestUnansweredOutboundMs)) {
        newestUnansweredOutboundMs = ts;
      }
    }
  }

  const lastSentMs = params.lastSentAt ? new Date(params.lastSentAt).getTime() : NaN;
  const effectiveLastOutboundMs =
    Number.isFinite(lastSentMs) && newestUnansweredOutboundMs !== null
      ? Math.max(lastSentMs, newestUnansweredOutboundMs)
      : Number.isFinite(lastSentMs)
        ? lastSentMs
        : newestUnansweredOutboundMs;

  const unansweredStreak = Math.max(
    unansweredOutboundCount,
    !hasAnyInbound ? Math.max(0, Number(params.currentStep || 0)) : 0
  );

  if (!hasAnyInbound && Number(params.currentStep || 0) >= MAX_UNANSWERED_COLD_FOLLOWUPS) {
    return {
      action: "exhaust",
      reason: "max_unanswered_cold_followups_reached",
      unansweredStreak,
    };
  }

  if (effectiveLastOutboundMs !== null && effectiveLastOutboundMs <= nowMs) {
    const requiredHours =
      unansweredStreak >= 2 || Number(params.currentStep || 0) >= 1
        ? ESCALATED_COLD_FOLLOWUP_SPACING_HOURS
        : MIN_COLD_FOLLOWUP_SPACING_HOURS;
    const minSpacingMs = requiredHours * 60 * 60 * 1000;
    const elapsedMs = nowMs - effectiveLastOutboundMs;
    if (elapsedMs < minSpacingMs) {
      return {
        action: "reschedule",
        nextSendAtIso: new Date(effectiveLastOutboundMs + minSpacingMs).toISOString(),
        reason: "cold_followup_min_spacing",
        unansweredStreak,
        requiredHours,
      };
    }
  }

  return { action: "allow", unansweredStreak };
}

async function fetchRecentMessagesForSpacing(
  remoteJid: string,
  clientId: string
): Promise<Array<{ sender_type?: string | null; is_from_me?: boolean | null; created_at?: string | null }>> {
  const jidVariants = expandBrazilJidVariants(remoteJid);
  if (jidVariants.length === 0) return [];
  try {
    const initialRes = await supabase
      .from("chats_dashboard")
      .select("sender_type, is_from_me, created_at")
      .in("remote_jid", jidVariants)
      .eq("client_id", clientId)
      .order("created_at", { ascending: false })
      .limit(12);
    let data = initialRes.data;
    const error = initialRes.error;

    if (error && /is_from_me|column/i.test(String(error.message || ""))) {
      const retry = await supabase
        .from("chats_dashboard")
        .select("sender_type, created_at")
        .in("remote_jid", jidVariants)
        .eq("client_id", clientId)
        .order("created_at", { ascending: false })
        .limit(12);
      data = retry.data as any;
    }
    return Array.isArray(data) ? (data as any) : [];
  } catch {
    return [];
  }
}

// ============================================================
// Core: processa um target
// ============================================================

/**
 * Liga/desliga da Proteção Anti-Ban no follow-up.
 * Fonte: app_settings `followup_cold_shield:<id>`; fallback flag no registro.
 * Chave ausente = proteção LIGADA (comportamento histórico).
 */
async function resolveFollowupColdShield(camp: FollowupCampaign): Promise<boolean> {
  try {
    const { data } = await supabase
      .from("app_settings")
      .select("value")
      .eq("key", `followup_cold_shield:${camp.id}`)
      .maybeSingle();
    if (data?.value !== undefined && data.value !== null) {
      return data.value === "true" || data.value === "1";
    }
  } catch {}
  const flag = (camp as unknown as { cold_shield?: boolean }).cold_shield;
  if (flag !== undefined && flag !== null) return Boolean(flag);
  return true;
}

type BatchSessionSnapshot = {
  bot_status?: string | null;
  paused_by?: string | null;
  paused_at?: string | null;
  resume_at?: string | null;
  last_customer_message_at?: string | null;
  ig_window_expires_at?: string | null;
};

type PostPreviewBranchStep = {
  step?: number;
  day_offset?: number;
  template?: string;
};

type PostPreviewEntrySnapshot = {
  remote_jid: string;
  lead_id: number | null;
  track_token: string | null;
  stepsUnopened: PostPreviewBranchStep[];
  stepsOpened: PostPreviewBranchStep[];
};

type BatchFollowupContext = {
  sessionsByJid: Map<string, BatchSessionSnapshot>;
  activeAppointmentJids: Set<string>;
  channelInfo: {
    provider: string | null;
    status: string | null;
    agentId: number | null;
    isInstagram: boolean;
  } | null;
  chipHealth: FollowupChipHealthSnapshot | null;
  postPreviewByJid: Map<string, PostPreviewEntrySnapshot>;
  postPreviewByLeadId: Map<number, PostPreviewEntrySnapshot>;
};

function normalizePreviewTrackingSafe(
  businessDetails: Record<string, unknown> | null | undefined,
): { opened: boolean; firstOpenedAt: string | null; openCount: number; token: string | null } {
  if (typeof extractPreviewTrackingStatus === "function") {
    return extractPreviewTrackingStatus(businessDetails);
  }
  const tracking =
    businessDetails &&
    typeof businessDetails.preview_tracking === "object" &&
    businessDetails.preview_tracking !== null
      ? (businessDetails.preview_tracking as Record<string, unknown>)
      : null;
  const rawFirst = tracking?.first_opened_at ?? tracking?.firstOpenedAt;
  const firstOpenedAt = typeof rawFirst === "string" && rawFirst.trim() ? rawFirst.trim() : null;
  const openCount = Number(tracking?.open_count ?? tracking?.openCount ?? 0) || 0;
  const token = typeof tracking?.token === "string" && tracking.token.trim() ? tracking.token.trim() : null;
  return { opened: Boolean(firstOpenedAt) || openCount > 0, firstOpenedAt, openCount, token };
}

function buildChipHealthFromWarmupAndConn(
  instanceName: string,
  connStatusRaw: string | null | undefined,
  isInstagram: boolean,
  warmupRow: Record<string, unknown> | null | undefined,
  nowMs: number,
): FollowupChipHealthSnapshot {
  const connStatus = String(connStatusRaw || "open").toLowerCase();
  const connected = connStatus === "open" || connStatus === "connected";
  if (isInstagram) {
    return {
      connected,
      reason: !connected ? `Conexão Instagram "${instanceName}" desconectada (${connStatus}).` : null,
    };
  }
  const w = warmupRow || null;
  const quarantined = Boolean(
    w?.is_quarantined && w?.quarantine_until && new Date(String(w.quarantine_until)).getTime() > nowMs,
  );
  const inRehab =
    w?.career_mode === "rehab" ||
    Boolean(w?.cold_outreach_locked_until && new Date(String(w.cold_outreach_locked_until)).getTime() > nowMs);
  const isNursery = Boolean(
    w && (Number(w.stage ?? 2) <= 1 || (w.days_active != null && Number(w.days_active) < 7)),
  );
  const lowHealth = Boolean(w && Number(w.health_score ?? 100) < 40);
  return {
    connected,
    quarantined,
    inRehab,
    isNursery,
    lowHealth,
    reason: !connected
      ? `Chip "${instanceName}" desconectado (${connStatus}).`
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

async function loadPostPreviewMapsForClient(clientId: string): Promise<{
  byJid: Map<string, PostPreviewEntrySnapshot>;
  byLeadId: Map<number, PostPreviewEntrySnapshot>;
}> {
  const byJid = new Map<string, PostPreviewEntrySnapshot>();
  const byLeadId = new Map<number, PostPreviewEntrySnapshot>();
  try {
    const { data: row } = await supabase
      .from("app_settings")
      .select("value")
      .eq("key", `post_preview_followup:${clientId}`)
      .maybeSingle();
    if (!row?.value) return { byJid, byLeadId };
    const parsed: unknown = JSON.parse(String(row.value));
    if (!Array.isArray(parsed)) return { byJid, byLeadId };
    const toSteps = (val: unknown): PostPreviewBranchStep[] =>
      Array.isArray(val)
        ? val.filter((s): s is PostPreviewBranchStep => Boolean(s && typeof s === "object"))
        : [];
    for (const rawEntry of parsed as Array<Record<string, unknown>>) {
      const remoteJid = typeof rawEntry?.remote_jid === "string" ? rawEntry.remote_jid.trim() : "";
      if (!remoteJid) continue;
      const branches =
        rawEntry.branches && typeof rawEntry.branches === "object"
          ? (rawEntry.branches as Record<string, unknown>)
          : {};
      const entry: PostPreviewEntrySnapshot = {
        remote_jid: remoteJid,
        lead_id: rawEntry.lead_id != null && Number.isFinite(Number(rawEntry.lead_id)) ? Number(rawEntry.lead_id) : null,
        track_token: typeof rawEntry.track_token === "string" && rawEntry.track_token.trim() ? rawEntry.track_token.trim() : null,
        stepsUnopened: toSteps(branches.unopened ?? rawEntry.steps_unopened),
        stepsOpened: toSteps(branches.opened_silent ?? rawEntry.steps_opened),
      };
      for (const variant of expandBrazilJidVariants(remoteJid, true)) {
        byJid.set(variant, entry);
      }
      if (entry.lead_id != null) byLeadId.set(entry.lead_id, entry);
    }
  } catch { /* non-fatal */ }
  return { byJid, byLeadId };
}

async function loadBatchFollowupContext(
  camp: FollowupCampaign,
  targets: FollowupTarget[],
): Promise<BatchFollowupContext> {
  const sessionsByJid = new Map<string, BatchSessionSnapshot>();
  const activeAppointmentJids = new Set<string>();
  const allVariantsSet = new Set<string>();
  for (const t of targets) {
    if (!t.remote_jid) continue;
    for (const v of expandBrazilJidVariants(t.remote_jid, true)) allVariantsSet.add(v);
  }
  const allVariants = Array.from(allVariantsSet);
  const nowIso = new Date().toISOString();
  const nowMs = Date.now();

  const [contactsRes, apptsRes, connRes, warmupRes, postPreviewMaps] = await Promise.all([
    allVariants.length > 0
      ? supabase
          .from("contacts")
          .select("id, remote_jid")
          .eq("client_id", camp.client_id)
          .in("remote_jid", allVariants)
          .then((r) => r, () => ({ data: null }))
      : Promise.resolve({ data: null }),
    allVariants.length > 0
      ? supabase
          .from("appointments")
          .select("remote_jid")
          .eq("client_id", camp.client_id)
          .in("remote_jid", allVariants)
          .in("status", ["confirmed", "scheduled", "pending"])
          .gt("start_at", nowIso)
          .then((r) => r, () => ({ data: null }))
      : Promise.resolve({ data: null }),
    camp.instance_name && !isAutoPoolInstance(camp.instance_name)
      ? supabase
          .from("channel_connections")
          .select("provider, status, agent_id")
          .eq("client_id", camp.client_id)
          .eq("instance_name", camp.instance_name)
          .maybeSingle()
          .then((r) => r, () => ({ data: null }))
      : Promise.resolve({ data: null }),
    camp.instance_name && !isAutoPoolInstance(camp.instance_name)
      ? supabase
          .from("whatsapp_warmup_configs")
          .select("is_quarantined, quarantine_until, health_score, stage, days_active, career_mode, cold_outreach_locked_until")
          .eq("client_id", camp.client_id)
          .eq("instance_name", camp.instance_name)
          .maybeSingle()
          .then((r) => r, () => ({ data: null }))
      : Promise.resolve({ data: null }),
    loadPostPreviewMapsForClient(camp.client_id),
  ]);

  for (const row of (Array.isArray(apptsRes?.data) ? apptsRes.data : []) as Array<{ remote_jid?: string | null }>) {
    if (row?.remote_jid) {
      for (const v of expandBrazilJidVariants(row.remote_jid, true)) activeAppointmentJids.add(v);
    }
  }

  const contacts = (Array.isArray(contactsRes?.data) ? contactsRes.data : []) as Array<{
    id?: string | null;
    remote_jid?: string | null;
  }>;
  const contactIds = contacts.map((c) => c.id).filter((id): id is string => Boolean(id));
  if (contactIds.length > 0) {
    try {
      const contactJidById = new Map<string, string>();
      for (const c of contacts) {
        if (c.id && c.remote_jid) contactJidById.set(c.id, c.remote_jid);
      }
      const { data: sessRows } = await supabase
        .from("sessions")
        .select("contact_id, bot_status, paused_by, paused_at, resume_at, last_message_at, last_customer_message_at, ig_window_expires_at")
        .eq("client_id", camp.client_id)
        .in("contact_id", contactIds)
        .order("last_message_at", { ascending: false, nullsFirst: false });
      for (const s of (Array.isArray(sessRows) ? sessRows : []) as Array<
        BatchSessionSnapshot & { contact_id?: string | null }
      >) {
        if (!s?.contact_id) continue;
        const jid = contactJidById.get(s.contact_id);
        if (!jid) continue;
        if (!sessionsByJid.has(jid)) {
          for (const v of expandBrazilJidVariants(jid, true)) {
            if (!sessionsByJid.has(v)) sessionsByJid.set(v, s);
          }
        }
      }
    } catch { /* fallback por colunas legadas se last_customer_message_at/ig_window_expires_at não existirem */
      try {
        const contactJidById = new Map<string, string>();
        for (const c of contacts) {
          if (c.id && c.remote_jid) contactJidById.set(c.id, c.remote_jid);
        }
        const { data: sessRows } = await supabase
          .from("sessions")
          .select("contact_id, bot_status, paused_by, paused_at, resume_at, last_message_at")
          .eq("client_id", camp.client_id)
          .in("contact_id", contactIds)
          .order("last_message_at", { ascending: false, nullsFirst: false });
        for (const s of (Array.isArray(sessRows) ? sessRows : []) as Array<
          BatchSessionSnapshot & { contact_id?: string | null }
        >) {
          if (!s?.contact_id) continue;
          const jid = contactJidById.get(s.contact_id);
          if (!jid) continue;
          if (!sessionsByJid.has(jid)) {
            for (const v of expandBrazilJidVariants(jid, true)) {
              if (!sessionsByJid.has(v)) sessionsByJid.set(v, s);
            }
          }
        }
      } catch { /* non-fatal */ }
    }
  }

  const connRow = connRes?.data as { provider?: string | null; status?: string | null; agent_id?: number | null } | null;
  const isInstagramConn = isInstagramProviderSafe(connRow?.provider);
  const channelInfo = connRow
    ? {
        provider: connRow.provider ?? null,
        status: connRow.status ?? null,
        agentId: typeof connRow.agent_id === "number" ? connRow.agent_id : null,
        isInstagram: isInstagramConn,
      }
    : null;
  const chipHealth =
    camp.instance_name && !isAutoPoolInstance(camp.instance_name)
      ? buildChipHealthFromWarmupAndConn(
          camp.instance_name,
          connRow?.status,
          isInstagramConn,
          (warmupRes?.data as Record<string, unknown> | null) ?? null,
          nowMs,
        )
      : null;

  return {
    sessionsByJid,
    activeAppointmentJids,
    channelInfo,
    chipHealth,
    postPreviewByJid: postPreviewMaps.byJid,
    postPreviewByLeadId: postPreviewMaps.byLeadId,
  };
}

type ProcessTargetResult = {
  outcome: "sent" | "responded" | "exhausted" | "failed" | "skipped" | "deferred" | "rescheduled";
  minSafeIntervalSec?: number;
};

async function guardFollowupPersonalMode(
  camp: FollowupCampaign,
  target: FollowupTarget,
  instanceName: string | null,
  nomeLead: string,
): Promise<ProcessTargetResult | null> {
  const access = await evaluateInboundAccess({
    clientId: camp.client_id,
    instanceName,
    remoteJid: target.remote_jid,
  });
  if (access.allowed) return null;

  const blockReason =
    access.reason === "personal_blacklist"
      ? "Bloqueado na lista de exceções pessoais"
      : access.reason === "not_a_crm_lead"
        ? "Instância em modo pessoal: contato não é lead do CRM"
        : `Follow-up bloqueado (${access.reason})`;
  await supabase
    .from("followup_targets")
    .update({
      status: "skipped",
      error_message: blockReason,
      updated_at: new Date().toISOString(),
    })
    .eq("id", target.id)
    .eq("client_id", camp.client_id);
  await addFollowupLog(
    camp.id,
    camp.client_id,
    `⊘ ${nomeLead} pulado no follow-up — ${blockReason}.`,
    "warning",
  );
  return { outcome: "skipped" };
}

async function processTarget(
  camp: FollowupCampaign,
  target: FollowupTarget,
  apiKey: string | null,
  hourlyFactor = 1,
  batchCtx?: BatchFollowupContext,
): Promise<ProcessTargetResult> {
  const nomeLead = target.nome_negocio || target.remote_jid.split("@")[0];

  // 0. Busca dados do lead (+ fallback BR 8/9 dígitos) e verifica opt_out ANTES de
  //    clientRespondedSince/exhausted para nunca promover um contato que pediu saída para "interessado".
  let leadFull: any = null;
  const leadJidVariants = expandBrazilJidVariants(target.remote_jid, true);
  {
    const cols = "nome_negocio, ramo_negocio, telefone, endereco, website, instagram, facebook, avaliacao, reviews, status, categoria, resumo_avaliacoes";
    let res = await supabase.from("leads_extraidos").select("*").eq("remoteJid", target.remote_jid).eq("client_id", camp.client_id).maybeSingle();
    if (res.error && res.error.code === "PGRST204") {
      res = await supabase
        .from("leads_extraidos")
        .select(cols.replace(", resumo_avaliacoes", ""))
        .eq("remoteJid", target.remote_jid)
        .eq("client_id", camp.client_id)
        .maybeSingle();
    }
    leadFull = res.data || null;
    if (!leadFull && leadJidVariants.length > 1) {
      let fallbackRes = await supabase
        .from("leads_extraidos")
        .select("*")
        .in("remoteJid", leadJidVariants)
        .eq("client_id", camp.client_id)
        .limit(1);
      if (fallbackRes.error && fallbackRes.error.code === "PGRST204") {
        fallbackRes = await supabase
          .from("leads_extraidos")
          .select(cols.replace(", resumo_avaliacoes", ""))
          .in("remoteJid", leadJidVariants)
          .eq("client_id", camp.client_id)
          .limit(1);
      }
      leadFull = Array.isArray(fallbackRes.data) ? fallbackRes.data[0] || null : null;
    }
  }

  let hasOptOut = Boolean(leadFull?.opt_out);
  if (!hasOptOut && leadJidVariants.length > 1) {
    const { data: optRows } = await supabase
      .from("leads_extraidos")
      .select("opt_out")
      .in("remoteJid", leadJidVariants)
      .eq("client_id", camp.client_id)
      .eq("opt_out", true)
      .limit(1);
    hasOptOut = Array.isArray(optRows) && optRows.length > 0;
  }

  if (hasOptOut) {
    await supabase
      .from("followup_targets")
      .update({
        status: "skipped",
        error_message: "Opt-out (lead pediu para não receber mensagens)",
        updated_at: new Date().toISOString(),
      })
      .eq("id", target.id)
      .eq("client_id", camp.client_id);
    await addFollowupLog(
      camp.id,
      camp.client_id,
      `⊘ ${nomeLead} pulado no follow-up — opt-out ativo.`,
      "warning"
    );
    return { outcome: "skipped" };
  }

  const earlyPersonalBlock = await guardFollowupPersonalMode(
    camp,
    target,
    isAutoPoolInstance(camp.instance_name) ? null : camp.instance_name,
    nomeLead,
  );
  if (earlyPersonalBlock) return earlyPersonalBlock;

  // 1. Cliente respondeu? Se sim, encerra follow-up.
  if (target.last_sent_at) {
    const responded = await clientRespondedSince(target.remote_jid, target.last_sent_at, camp.client_id);
    if (responded) {
      await supabase
        .from("followup_targets")
        .update({ status: "responded", updated_at: new Date().toISOString() })
        .eq("id", target.id)
        .eq("client_id", camp.client_id);
      await moveLeadResponded(target.remote_jid, camp.client_id);
      await supabase
        .from("followup_campaigns")
        .update({ total_responded: (await countByStatus(camp.id, camp.client_id, "responded")) })
        .eq("id", camp.id)
        .eq("client_id", camp.client_id);
      await addFollowupLog(camp.id, camp.client_id, `🎉 ${nomeLead} RESPONDEU ao follow-up — lead movido p/ "interessado" no CRM.`, "success");
      return { outcome: "responded" };
    }

    const humanTookOver = await hasHumanRepliedSince(target.remote_jid, target.last_sent_at, camp.client_id);
    if (humanTookOver) {
      await supabase
        .from("followup_targets")
        .update({ status: "cancelled", updated_at: new Date().toISOString() })
        .eq("id", target.id)
        .eq("client_id", camp.client_id);
      await addFollowupLog(
        camp.id,
        camp.client_id,
        `🛑 Operador humano assumiu X1 manualmente com ${nomeLead} — follow-up automático cancelado.`,
        "info"
      );
      return { outcome: "skipped" };
    }
  }

  // 1.5. Travas determinísticas globais do Motor de Follow-up Inteligente (sempre ANTES da IA/envio)
  {
    const now = new Date();
    const nowIsoGuard = now.toISOString();
    const leadStatusLower = String(leadFull?.status || "").trim().toLowerCase();
    const previaStatusUpper = String(leadFull?.previa_status || "").trim().toUpperCase();
    const bdObj =
      leadFull?.business_details && typeof leadFull.business_details === "object"
        ? (leadFull.business_details as Record<string, unknown>)
        : null;

    // Trava 2: Status terminal no CRM
    if (["sem_interesse", "perdido", "descartado", "fechado", "invalid_number", "numero_invalido"].includes(leadStatusLower)) {
      await supabase
        .from("followup_targets")
        .update({
          status: "skipped",
          error_message: `Lead em status terminal (${leadStatusLower})`,
          updated_at: nowIsoGuard,
        })
        .eq("id", target.id)
        .eq("client_id", camp.client_id);
      await addFollowupLog(camp.id, camp.client_id, `⊘ ${nomeLead} pulado — status terminal "${leadStatusLower}".`, "info");
      return { outcome: "skipped" };
    }

    // Trava 10: Callback agendado (agendar_retorno_followup)
    const scheduledCallback = await loadScheduledCallbackForLead({
      clientId: camp.client_id,
      remoteJid: target.remote_jid,
      leadId: typeof leadFull?.id === "number" ? leadFull.id : target.lead_id,
      businessDetails: bdObj,
    }).catch(() => null);
    const callbackDue = Boolean(
      scheduledCallback && new Date(scheduledCallback.scheduled_at).getTime() <= now.getTime(),
    );
    if (scheduledCallback && !callbackDue) {
      await supabase
        .from("followup_targets")
        .update({
          status: "waiting",
          next_send_at: scheduledCallback.scheduled_at,
          updated_at: nowIsoGuard,
        })
        .eq("id", target.id)
        .eq("client_id", camp.client_id);
      await addFollowupLog(
        camp.id,
        camp.client_id,
        `📅 ${nomeLead} reagendado para retorno combinado em ${new Date(scheduledCallback.scheduled_at).toLocaleDateString("pt-BR")} (${scheduledCallback.reason}).`,
        "info",
      );
      return { outcome: "rescheduled" };
    }

    // Trava 11: Nunca cobrar quando NÓS devemos a entrega da prévia ao lead
    const owesPreview =
      leadStatusLower === "previa_solicitada" ||
      leadStatusLower === "previa_aceita" ||
      previaStatusUpper === "PREVIA_SOLICITADA" ||
      previaStatusUpper === "PREVIA_ACEITA_X1" ||
      previaStatusUpper === "GERANDO";
    if (owesPreview && !leadFull?.previa_link_enviado_em && !callbackDue) {
      const defer24h = new Date(now.getTime() + 24 * 60 * 60 * 1000).toISOString();
      await supabase
        .from("followup_targets")
        .update({
          status: "waiting",
          next_send_at: defer24h,
          error_message: "waiting_our_preview_delivery",
          updated_at: nowIsoGuard,
        })
        .eq("id", target.id)
        .eq("client_id", camp.client_id);
      await addFollowupLog(
        camp.id,
        camp.client_id,
        `🛡️ ${nomeLead} pausado (waiting_our_preview_delivery) — nós ainda devemos a entrega da prévia aceita.`,
        "warning",
      );
      return { outcome: "rescheduled" };
    }

    // Trava 3: Reunião futura confirmada (salvo retorno agendado explícito)
    if (!callbackDue) {
      try {
        const { data: appts } = await supabase
          .from("appointments")
          .select("id")
          .eq("client_id", camp.client_id)
          .in("remote_jid", leadJidVariants)
          .eq("status", "confirmed")
          .gt("start_at", nowIsoGuard)
          .limit(1);
        if (Array.isArray(appts) && appts.length > 0) {
          await supabase
            .from("followup_targets")
            .update({
              status: "skipped",
              error_message: "Lead já possui reunião confirmada futura",
              updated_at: nowIsoGuard,
            })
            .eq("id", target.id)
            .eq("client_id", camp.client_id);
          await addFollowupLog(camp.id, camp.client_id, `📅 ${nomeLead} pulado — reunião futura já confirmada.`, "info");
          return { outcome: "skipped" };
        }
      } catch {
        /* tabela opcional em testes antigos */
      }
    }

    // Trava 5: Bot externo bancário/institucional
    const botCheck = detectExternalInstitutionalBot({
      remoteJid: target.remote_jid,
      pushName: target.nome_negocio || leadFull?.nome_negocio || null,
      isRegisteredActiveLead: Boolean(leadFull?.id),
    });
    if (botCheck.isBot) {
      await supabase
        .from("followup_targets")
        .update({
          status: "skipped",
          error_message: `Bot externo institucional bloqueado (${botCheck.matchedBrand || botCheck.reason})`,
          updated_at: nowIsoGuard,
        })
        .eq("id", target.id)
        .eq("client_id", camp.client_id);
      await addFollowupLog(
        camp.id,
        camp.client_id,
        `🛡️ ${nomeLead} bloqueado — bot externo institucional (${botCheck.matchedBrand || botCheck.reason}).`,
        "warning",
      );
      return { outcome: "skipped" };
    }
  }

  // 2. Tem próximo step?
  const step = camp.steps[target.current_step];
  if (!step) {
    // Esgotou follow-ups
    await supabase
      .from("followup_targets")
      .update({ status: "exhausted", updated_at: new Date().toISOString() })
      .eq("id", target.id)
      .eq("client_id", camp.client_id);
    await moveLeadExhausted({
      remoteJid: target.remote_jid,
      clientId: camp.client_id,
      attempts: target.current_step,
      campaignName: camp.name,
    });
    await supabase
      .from("followup_campaigns")
      .update({ total_exhausted: (await countByStatus(camp.id, camp.client_id, "exhausted")) })
      .eq("id", camp.id)
      .eq("client_id", camp.client_id);
    await addFollowupLog(camp.id, camp.client_id, `⊘ ${nomeLead} ESGOTADO — ${target.current_step} follow-ups sem resposta → CRM "sem_interesse".`, "warning");
    return { outcome: "exhausted" };
  }

  // 2.5. Blindagem Anti-Spam (espaçamento mínimo 24h/48h em leads frios sem resposta + teto de toques frios)
  const coldShieldEnabled = await resolveFollowupColdShield(camp);
  if (!coldShieldEnabled && !target.last_sent_at) {
    // Mesmo com escudo anti-ban desligado, se o cliente já respondeu por último antes do step 0,
    // encerra imediatamente como "responded" para nunca disparar follow-up por cima da resposta.
    const recentMsgs = await fetchRecentMessagesForSpacing(target.remote_jid, camp.client_id);
    const latest = [...recentMsgs].sort((a, b) => {
      const ta = a.created_at ? new Date(a.created_at).getTime() : 0;
      const tb = b.created_at ? new Date(b.created_at).getTime() : 0;
      return tb - ta;
    })[0];
    if (latest && isChatRowInbound(latest as any)) {
      await supabase
        .from("followup_targets")
        .update({ status: "responded", updated_at: new Date().toISOString() })
        .eq("id", target.id)
        .eq("client_id", camp.client_id);
      await moveLeadResponded(target.remote_jid, camp.client_id);
      await supabase
        .from("followup_campaigns")
        .update({ total_responded: (await countByStatus(camp.id, camp.client_id, "responded")) })
        .eq("id", camp.id)
        .eq("client_id", camp.client_id);
      await addFollowupLog(camp.id, camp.client_id, `🎉 ${nomeLead} já respondeu recentemente — follow-up encerrado sem sobreposição.`, "success");
      return { outcome: "responded" };
    }
  }
  if (coldShieldEnabled) {
    const recentMsgs = await fetchRecentMessagesForSpacing(target.remote_jid, camp.client_id);
    const spacing = evaluateColdFollowupSpacing({
      currentStep: target.current_step,
      lastSentAt: target.last_sent_at,
      recentMessages: recentMsgs,
    });
    if (spacing.action === "responded") {
      await supabase
        .from("followup_targets")
        .update({ status: "responded", updated_at: new Date().toISOString() })
        .eq("id", target.id)
        .eq("client_id", camp.client_id);
      await moveLeadResponded(target.remote_jid, camp.client_id);
      await supabase
        .from("followup_campaigns")
        .update({ total_responded: (await countByStatus(camp.id, camp.client_id, "responded")) })
        .eq("id", camp.id)
        .eq("client_id", camp.client_id);
      await addFollowupLog(camp.id, camp.client_id, `🎉 ${nomeLead} já respondeu recentemente — follow-up encerrado sem sobreposição.`, "success");
      return { outcome: "responded" };
    }
    if (spacing.action === "exhaust") {
      await supabase
        .from("followup_targets")
        .update({ status: "exhausted", updated_at: new Date().toISOString() })
        .eq("id", target.id)
        .eq("client_id", camp.client_id);
      await moveLeadExhausted({
        remoteJid: target.remote_jid,
        clientId: camp.client_id,
        attempts: target.current_step,
        campaignName: camp.name,
      });
      await supabase
        .from("followup_campaigns")
        .update({ total_exhausted: (await countByStatus(camp.id, camp.client_id, "exhausted")) })
        .eq("id", camp.id)
        .eq("client_id", camp.client_id);
      await addFollowupLog(
        camp.id,
        camp.client_id,
        `🛡️ Anti-spam: ${nomeLead} já recebeu ${target.current_step} follow-ups frios sem resposta — encerrado para evitar denúncia de spam.`,
        "warning"
      );
      return { outcome: "exhausted" };
    }
    if (spacing.action === "reschedule" && spacing.nextSendAtIso) {
      await supabase
        .from("followup_targets")
        .update({
          status: "waiting",
          next_send_at: spacing.nextSendAtIso,
          updated_at: new Date().toISOString(),
        })
        .eq("id", target.id)
        .eq("client_id", camp.client_id);
      await addFollowupLog(
        camp.id,
        camp.client_id,
        `🛡️ Anti-spam: ${nomeLead} recebeu toque sem resposta há menos de ${spacing.requiredHours || MIN_COLD_FOLLOWUP_SPACING_HOURS}h — reagendado para ${new Date(spacing.nextSendAtIso).toLocaleString("pt-BR")}.`,
        "warning"
      );
      return { outcome: "rescheduled" };
    }
  }

  // 2.6. Blindagem Instagram (Janela 24h Meta) + Anti-Ban do Chip WhatsApp ANTES da personalização por IA
  let sendInstanceName = camp.instance_name;
  let resolvedChipPolicy: { minSafeIntervalSec?: number; zeroReplyThreshold?: number } | null = null;
  let isInstagramCampaignTarget = isInstagramJidSafe(target.remote_jid);

  if (!isInstagramCampaignTarget && sendInstanceName && !isAutoPoolInstance(sendInstanceName)) {
    try {
      const { data: connRow } = await supabase
        .from("channel_connections")
        .select("provider")
        .eq("client_id", camp.client_id)
        .eq("instance_name", sendInstanceName)
        .maybeSingle();
      if (isInstagramProviderSafe((connRow as { provider?: string | null } | null)?.provider)) {
        isInstagramCampaignTarget = true;
      }
    } catch { /* ignore */ }
  }

  if (isInstagramCampaignTarget) {
    const windowOpen = await isInstagram24hWindowOpenForCampaignFollowup(
      camp.client_id,
      target.remote_jid,
    );
    if (!windowOpen) {
      await supabase
        .from("followup_targets")
        .update({
          status: "skipped",
          error_message: "ig_window_24h_expired: envio bloqueado fora da janela de 24h da Meta.",
          updated_at: new Date().toISOString(),
        })
        .eq("id", target.id)
        .eq("client_id", camp.client_id);
      await addFollowupLog(
        camp.id,
        camp.client_id,
        `⏸️ Follow-up IG ignorado (janela 24h encerrada) → ${target.nome_negocio || target.remote_jid}`,
        "info",
      );
      return { outcome: "skipped" };
    }
  }

  if (!isInstagramCampaignTarget) try {
    let resolveChipFn: ((...args: any[]) => Promise<any>) | null = null;
    try {
      const cw: any = await import("@/lib/campaign-worker");
      if (cw && typeof cw.resolveHealthyCampaignChip === "function") {
        resolveChipFn = cw.resolveHealthyCampaignChip;
      }
    } catch {
      resolveChipFn = null;
    }

    if (resolveChipFn) {
      const chipRes = await resolveChipFn(camp.client_id, camp.instance_name, {
        targetRemoteJid: target.remote_jid,
        preferredInstanceName: leadFull?.instance_name || null,
        hourlyFactor,
        mode: "followup",
        bypassColdShield: !coldShieldEnabled,
      });
      if (!chipRes.ok) {
        const retryAt = new Date(Date.now() + 15 * 60 * 1000).toISOString();
        await supabase
          .from("followup_targets")
          .update({
            status: "waiting",
            next_send_at: retryAt,
            updated_at: new Date().toISOString(),
          })
          .eq("id", target.id)
          .eq("client_id", camp.client_id);
        await addFollowupLog(
          camp.id,
          camp.client_id,
          `🛡️ Follow-up adiado 15 min (${chipRes.reason || "anti-ban cooldown"}) para proteger o chip.`,
          "warning"
        );
        return { outcome: "deferred" };
      }
      if (chipRes.instanceName) {
        sendInstanceName = chipRes.instanceName;
      }
      if (chipRes.policy) {
        resolvedChipPolicy = chipRes.policy;
      }
    } else if (coldShieldEnabled && !isAutoPoolInstance(camp.instance_name)) {
      const warmupRes = await supabase
        .from("whatsapp_warmup_configs")
        .select("is_quarantined, quarantine_until, health_score, stage, days_active, career_mode, cold_outreach_locked_until, mmzap_browser_status")
        .eq("client_id", camp.client_id)
        .eq("instance_name", camp.instance_name)
        .maybeSingle();
      let warmupCfg = warmupRes.data;
      const wErr = warmupRes.error;

      if (wErr && (String(wErr.code || "") === "42703" || String(wErr.code || "") === "PGRST204" || /column/i.test(String(wErr.message || "")))) {
        const legacy = await supabase
          .from("whatsapp_warmup_configs")
          .select("is_quarantined, quarantine_until, health_score, stage")
          .eq("client_id", camp.client_id)
          .eq("instance_name", camp.instance_name)
          .maybeSingle();
        warmupCfg = legacy.data as any;
      }

      const nowMs = Date.now();
      const inQuarantine =
        Boolean(warmupCfg?.is_quarantined) &&
        Boolean(warmupCfg?.quarantine_until) &&
        new Date(String(warmupCfg?.quarantine_until)).getTime() > nowMs;
      const inRehab =
        warmupCfg?.career_mode === "rehab" ||
        (Boolean(warmupCfg?.cold_outreach_locked_until) &&
          new Date(String(warmupCfg?.cold_outreach_locked_until)).getTime() > nowMs);
      const isNursery =
        warmupCfg &&
        (Number(warmupCfg.stage ?? 2) <= 1 ||
          (warmupCfg.days_active !== undefined &&
            warmupCfg.days_active !== null &&
            Number(warmupCfg.days_active) < 7));
      const lowHealth = Boolean(warmupCfg && Number(warmupCfg.health_score ?? 100) < 40);

      if (inQuarantine || inRehab || isNursery || lowHealth) {
        const retryAt = new Date(nowMs + 15 * 60 * 1000).toISOString();
        const blockReason = inQuarantine
          ? "quarentena"
          : inRehab
            ? "reabilitação pós-ban"
            : isNursery
              ? "berçário (< 7 dias)"
              : "saúde crítica";
        await supabase
          .from("followup_targets")
          .update({ status: "waiting", next_send_at: retryAt, updated_at: new Date().toISOString() })
          .eq("id", target.id)
          .eq("client_id", camp.client_id);
        await addFollowupLog(
          camp.id,
          camp.client_id,
          `🛡️ Follow-up adiado 15 min: chip "${camp.instance_name}" em ${blockReason}.`,
          "warning"
        );
        return { outcome: "deferred" };
      }

      if (String((warmupCfg as any)?.mmzap_browser_status || "").toLowerCase() === "running") {
        const retryAt = new Date(nowMs + 15 * 60 * 1000).toISOString();
        await supabase
          .from("followup_targets")
          .update({ status: "waiting", next_send_at: retryAt, updated_at: new Date().toISOString() })
          .eq("id", target.id)
          .eq("client_id", camp.client_id);
        await addFollowupLog(
          camp.id,
          camp.client_id,
          `🛡️ Follow-up adiado 15 min: MMZap Browser em execução no chip "${camp.instance_name}".`,
          "warning"
        );
        return { outcome: "deferred" };
      }
    }

    // Trava dura Meta-Aware: mesmo com coldShield desligado, impede follow-up em D4/D3/D2/MMZap/S0/S1
    if (await isFollowupWorkerInstanceGovernedByMeta(camp.client_id, sendInstanceName)) {
      const govCheck = await canDispatchOnInstance({
        clientId: camp.client_id,
        instanceName: sendInstanceName,
        kind: "followup",
        bypassColdShield: !coldShieldEnabled,
      }).catch(() => null);
      if (govCheck && !govCheck.allowed) {
        const retryAt = new Date(
          Date.now() + (govCheck.hardBlocked ? 60 : 15) * 60 * 1000
        ).toISOString();
        await supabase
          .from("followup_targets")
          .update({
            status: "waiting",
            next_send_at: retryAt,
            updated_at: new Date().toISOString(),
          })
          .eq("id", target.id)
          .eq("client_id", camp.client_id);
        await addFollowupLog(
          camp.id,
          camp.client_id,
          `🛡️ Follow-up adiado (${govCheck.fsmState}): ${govCheck.reason || "chip protegido pelo governador"}.`,
          "warning"
        );
        return { outcome: "deferred" };
      }
    }
  } catch {
    /* degradado com segurança se módulo/tabela estiver ausente */
  }

  if (sendInstanceName && !isAutoPoolInstance(sendInstanceName) && (sendInstanceName !== camp.instance_name || isAutoPoolInstance(camp.instance_name))) {
    const resolvedPersonalBlock = await guardFollowupPersonalMode(
      camp,
      target,
      sendInstanceName,
      nomeLead,
    );
    if (resolvedPersonalBlock) return resolvedPersonalBlock;
  }

  await addFollowupLog(camp.id, camp.client_id, `Processando ${nomeLead} — step ${target.current_step + 1}/${camp.steps.length}...`, "info");

  // push_name do contato — vem da tabela contacts (nome do WhatsApp). Necessário
  // pra resolver {{nome}} e {{push_name}} corretamente no follow-up.
  let pushName: string | null = null;
  if (target.remote_jid) {
    const { data: contact } = await supabase
      .from("contacts")
      .select("push_name")
      .eq("remote_jid", target.remote_jid)
      .eq("client_id", camp.client_id)
      .maybeSingle();
    pushName = (contact as any)?.push_name || null;
  }

  // Contexto de render — usado no template AGORA e DE NOVO depois da IA
  // (rede de segurança: nenhuma {{variavel}} ou {variavel} pode chegar ao cliente).
  const renderCtx = leadRowToTemplateContext(leadFull, {
    remoteJid: target.remote_jid,
    nome_negocio: leadFull?.nome_negocio || target.nome_negocio,
    ramo_negocio: leadFull?.ramo_negocio || target.ramo_negocio,
    push_name: pushName,
  });

  // 3. Conecta tracking da prévia + cadência bifurcada `post_preview_followup:${clientId}` (opened_silent/steps_opened)
  const leadBusinessDetails =
    leadFull?.business_details && typeof leadFull.business_details === "object"
      ? (leadFull.business_details as Record<string, unknown>)
      : null;
  const previewTracking = normalizePreviewTrackingSafe(leadBusinessDetails);
  let postPreviewEntry: PostPreviewEntrySnapshot | null = null;
  if (batchCtx) {
    postPreviewEntry =
      batchCtx.postPreviewByJid.get(target.remote_jid) ||
      (typeof leadFull?.id === "number" ? batchCtx.postPreviewByLeadId.get(leadFull.id) : undefined) ||
      (target.lead_id != null ? batchCtx.postPreviewByLeadId.get(target.lead_id) : undefined) ||
      null;
  } else {
    const maps = await loadPostPreviewMapsForClient(camp.client_id);
    postPreviewEntry =
      maps.byJid.get(target.remote_jid) ||
      (typeof leadFull?.id === "number" ? maps.byLeadId.get(leadFull.id) : undefined) ||
      (target.lead_id != null ? maps.byLeadId.get(target.lead_id) : undefined) ||
      null;
  }

  let previewOpenedAt: string | null = previewTracking.firstOpenedAt;
  let previewWasOpened = previewTracking.opened;
  if (!previewWasOpened && (postPreviewEntry?.track_token || previewTracking.token)) {
    try {
      const { getPreviewTrackRecord } = await import("@/lib/preview-tracking");
      if (typeof getPreviewTrackRecord === "function") {
        const trackRec = await getPreviewTrackRecord(
          String(postPreviewEntry?.track_token || previewTracking.token),
        );
        if (trackRec && (trackRec.firstOpenedAt || trackRec.openCount > 0)) {
          previewWasOpened = true;
          previewOpenedAt = trackRec.firstOpenedAt || new Date().toISOString();
        }
      }
    } catch { /* non-fatal */ }
  }

  const openedBranchSteps =
    previewWasOpened && postPreviewEntry && postPreviewEntry.stepsOpened.length > 0
      ? postPreviewEntry.stepsOpened
      : null;
  const effectiveStepTemplate =
    openedBranchSteps && typeof openedBranchSteps[target.current_step]?.template === "string" && openedBranchSteps[target.current_step].template!.trim()
      ? openedBranchSteps[target.current_step].template!.trim()
      : step.template;

  // Renderiza template (+ Spintax)
  let text = renderTemplate(effectiveStepTemplate, renderCtx, { spintax: true });
  let aiInputText: string | null = null;
  let intelligentStrategyHandled = false;

  // 3.5. Estratégia Multi-Agente (12 Travas + Veto IA) quando o agente da instância ativou `options.followup_strategy`
  let intelligentStrategyEnabled = false;
  try {
    let linkedAgentId: number | null =
      sendInstanceName === camp.instance_name && batchCtx?.channelInfo
        ? batchCtx.channelInfo.agentId
        : null;
    let resolvedConnStatus: string | null =
      sendInstanceName === camp.instance_name && batchCtx?.channelInfo
        ? batchCtx.channelInfo.status
        : null;
    let resolvedConnProvider: string | null =
      sendInstanceName === camp.instance_name && batchCtx?.channelInfo
        ? batchCtx.channelInfo.provider
        : null;

    if (linkedAgentId == null || sendInstanceName !== camp.instance_name) {
      const { data: connAgent } = await supabase
        .from("channel_connections")
        .select("agent_id, status, provider")
        .eq("client_id", camp.client_id)
        .eq("instance_name", sendInstanceName)
        .maybeSingle();
      const typedConn = connAgent as { agent_id?: number | null; status?: string | null; provider?: string | null } | null;
      linkedAgentId = typedConn?.agent_id ?? null;
      resolvedConnStatus = typedConn?.status ?? resolvedConnStatus;
      resolvedConnProvider = typedConn?.provider ?? resolvedConnProvider;
    }

    if (linkedAgentId) {
      const { data: agRow } = await supabase
        .from("agent_settings")
        .select("id, name, main_prompt, target_model, options")
        .eq("id", linkedAgentId)
        .eq("client_id", camp.client_id)
        .maybeSingle();
      const rawStrat = (agRow as { options?: Record<string, unknown> } | null)?.options?.followup_strategy;
      if (rawStrat && typeof rawStrat === "object" && (rawStrat as { enabled?: unknown }).enabled === true) {
        intelligentStrategyEnabled = true;

        // Valida cota mensal de IA ANTES de autorizar geração contextual no motor inteligente
        let strategyAiEnabled = Boolean(camp.ai_enabled);
        if (strategyAiEnabled) {
          const adminTenant = await isClientAdminCached(camp.client_id);
          const quota: { allowed: boolean; reason?: string } = adminTenant
            ? { allowed: true }
            : await guardTenantAiQuota(camp.client_id, false);
          if (!quota.allowed) {
            strategyAiEnabled = false;
            await addFollowupLog(
              camp.id,
              camp.client_id,
              `Cota mensal de IA atingida (${quota.reason || "plano"}) — motor inteligente enviará template determinístico sem IA.`,
              "warning",
            );
          }
        }

        const baseStrategy = normalizeIntelligentFollowupStrategy({
          ...(rawStrat as Record<string, unknown>),
          ai_contextual_enabled: strategyAiEnabled,
        });
        const strategy = {
          ...baseStrategy,
          templates: {
            ...baseStrategy.templates,
            ...(postPreviewEntry?.stepsOpened.length
              ? {
                  post_preview_opened: postPreviewEntry.stepsOpened
                    .map((s) => (typeof s.template === "string" ? s.template.trim() : ""))
                    .filter(Boolean),
                }
              : {}),
            ...(postPreviewEntry?.stepsUnopened.length
              ? {
                  post_preview_not_opened: postPreviewEntry.stepsUnopened
                    .map((s) => (typeof s.template === "string" ? s.template.trim() : ""))
                    .filter(Boolean),
                }
              : {}),
          },
        };
        if (strategy.templates.post_preview_opened.length === 0) {
          strategy.templates.post_preview_opened = baseStrategy.templates.post_preview_opened;
        }
        if (strategy.templates.post_preview_not_opened.length === 0) {
          strategy.templates.post_preview_not_opened = baseStrategy.templates.post_preview_not_opened;
        }

        const nowEval = new Date();
        const jidVariants = expandBrazilJidVariants(target.remote_jid);
        const isIgChannel =
          isInstagramCampaignTarget ||
          isInstagramJidSafe(target.remote_jid) ||
          isInstagramProviderSafe(resolvedConnProvider);

        // Usa contexto pré-carregado em lote (com fallback pontual quando chamado fora do batch)
        let sessionSnapshot: BatchSessionSnapshot | null = batchCtx?.sessionsByJid.get(target.remote_jid) ?? null;
        if (!batchCtx && !sessionSnapshot) {
          try {
            const { data: cRow } = await supabase
              .from("contacts")
              .select("id")
              .eq("client_id", camp.client_id)
              .in("remote_jid", jidVariants)
              .limit(1);
            const contactId = Array.isArray(cRow) && cRow[0] ? (cRow[0] as { id?: string }).id : null;
            if (contactId) {
              const { data: sRow } = await supabase
                .from("sessions")
                .select("bot_status, paused_by, paused_at, resume_at, last_customer_message_at, ig_window_expires_at")
                .eq("client_id", camp.client_id)
                .eq("contact_id", contactId)
                .order("last_message_at", { ascending: false, nullsFirst: false })
                .limit(1)
                .maybeSingle();
              sessionSnapshot = (sRow as BatchSessionSnapshot | null) ?? null;
            }
          } catch { /* fallback sem colunas IG */ }
        }

        let hasActiveFutureAppointment = batchCtx
          ? batchCtx.activeAppointmentJids.has(target.remote_jid)
          : false;
        if (!batchCtx) {
          try {
            const { data: appts } = await supabase
              .from("appointments")
              .select("id")
              .eq("client_id", camp.client_id)
              .in("remote_jid", jidVariants)
              .in("status", ["confirmed", "scheduled", "pending"])
              .gt("start_at", nowEval.toISOString())
              .limit(1);
            hasActiveFutureAppointment = Array.isArray(appts) && appts.length > 0;
          } catch { /* opcional */ }
        }

        let chipHealth: FollowupChipHealthSnapshot | null =
          sendInstanceName === camp.instance_name && batchCtx?.chipHealth
            ? batchCtx.chipHealth
            : null;
        if (!chipHealth && sendInstanceName && !isAutoPoolInstance(sendInstanceName)) {
          try {
            const warmupData = isIgChannel
              ? null
              : (
                  await supabase
                    .from("whatsapp_warmup_configs")
                    .select("is_quarantined, quarantine_until, health_score, stage, days_active, career_mode, cold_outreach_locked_until")
                    .eq("client_id", camp.client_id)
                    .eq("instance_name", sendInstanceName)
                    .maybeSingle()
                ).data;
            chipHealth = buildChipHealthFromWarmupAndConn(
              sendInstanceName,
              resolvedConnStatus,
              isIgChannel,
              (warmupData as Record<string, unknown> | null) ?? null,
              nowEval.getTime(),
            );
          } catch { /* opcional */ }
        }

        const recentChatRes = await supabase
          .from("chats_dashboard")
          .select("content, sender_type, is_from_me, created_at, message_id")
          .in("remote_jid", jidVariants)
          .eq("client_id", camp.client_id)
          .order("created_at", { ascending: false })
          .limit(12);
        const recentHistory: FollowupHistoryMessage[] = Array.isArray(recentChatRes.data)
          ? (recentChatRes.data as FollowupHistoryMessage[]).reverse()
          : [];

        // Resolve janela 24h do Instagram a partir da sessão ou última mensagem inbound
        let lastCustomerInboundAt: string | null = sessionSnapshot?.last_customer_message_at ?? null;
        let igWindowExpiresAt: string | null = sessionSnapshot?.ig_window_expires_at ?? null;
        if (isIgChannel && !igWindowExpiresAt) {
          const lastInbound = [...recentHistory]
            .reverse()
            .find((m) => isChatRowInbound(m as { sender_type?: string | null; is_from_me?: boolean | null }));
          if (lastInbound?.created_at) {
            lastCustomerInboundAt = lastInbound.created_at;
            const inMs = new Date(lastInbound.created_at).getTime();
            if (Number.isFinite(inMs)) {
              igWindowExpiresAt = new Date(inMs + 24 * 60 * 60 * 1000).toISOString();
            }
          }
        }

        const channelSettings =
          (agRow as { options?: Record<string, unknown> } | null)?.options?.channel_settings &&
          typeof (agRow as { options?: Record<string, unknown> }).options!.channel_settings === "object"
            ? ((agRow as { options: Record<string, unknown> }).options.channel_settings as Record<string, unknown>)
            : null;

        const [dailyCounters, scheduledCb] = await Promise.all([
          readIntelligentFollowupDailyCounters(camp.client_id, sendInstanceName, nowEval),
          loadScheduledCallbackForLead({
            clientId: camp.client_id,
            remoteJid: target.remote_jid,
            leadId: typeof leadFull?.id === "number" ? leadFull.id : target.lead_id,
            businessDetails: leadBusinessDetails,
          }),
        ]);
        const evalRes = await evaluateIntelligentFollowupFull({
          clientId: camp.client_id,
          agentName: String(agRow?.name || "Agente"),
          agentMainPrompt: String(agRow?.main_prompt || ""),
          agentTargetModel: camp.ai_model || (typeof agRow?.target_model === "string" ? agRow.target_model : null),
          strategy,
          now: nowEval,
          remoteJid: target.remote_jid,
          channel: isIgChannel ? "instagram" : "whatsapp",
          pushName,
          isRegisteredActiveLead: Boolean(leadFull?.id),
          lead: leadFull
            ? {
                id: typeof leadFull.id === "number" ? leadFull.id : null,
                nome_negocio: leadFull.nome_negocio || target.nome_negocio || null,
                ramo_negocio: leadFull.ramo_negocio || target.ramo_negocio || null,
                categoria: leadFull.categoria || null,
                telefone: leadFull.telefone || null,
                status: leadFull.status || null,
                previa_status: leadFull.previa_status || null,
                link_previa: leadFull.link_previa || null,
                previa_link_enviado_em: leadFull.previa_link_enviado_em || null,
                opt_out: Boolean(leadFull.opt_out),
                business_details: leadBusinessDetails,
              }
            : null,
          session: sessionSnapshot,
          messages: recentHistory,
          attemptsSent: target.current_step,
          lastFollowupSentAt: target.last_sent_at,
          hasActiveFutureAppointment,
          scheduledCallback: scheduledCb,
          dailyInstanceCount: dailyCounters.instanceCount,
          dailyTenantCount: dailyCounters.tenantCount,
          chipHealth,
          previewOpenedAt,
          lastCustomerInboundAt,
          igWindowExpiresAt,
          instagramFollowupBefore24h:
            typeof channelSettings?.instagram_followup_before_24h === "boolean"
              ? channelSettings.instagram_followup_before_24h
              : true,
          instagramFollowupWaFallback:
            typeof channelSettings?.instagram_followup_wa_fallback === "boolean"
              ? channelSettings.instagram_followup_wa_fallback
              : true,
        });

        if (evalRes.action === "vetoed" || evalRes.action === "cancel") {
          await supabase
            .from("followup_targets")
            .update({
              status: "skipped",
              error_message: evalRes.reason.slice(0, 300),
              updated_at: nowEval.toISOString(),
            })
            .eq("id", target.id)
            .eq("client_id", camp.client_id);
          await addFollowupLog(
            camp.id,
            camp.client_id,
            `🛡️ ${nomeLead} barrado pelo motor inteligente (${evalRes.action}): ${evalRes.reason}`,
            "warning",
          );
          return { outcome: "skipped" };
        }
        if (evalRes.action === "reschedule" && evalRes.rescheduleAtIso) {
          await supabase
            .from("followup_targets")
            .update({
              status: "waiting",
              next_send_at: evalRes.rescheduleAtIso,
              updated_at: nowEval.toISOString(),
            })
            .eq("id", target.id)
            .eq("client_id", camp.client_id);
          await addFollowupLog(
            camp.id,
            camp.client_id,
            `🕒 ${nomeLead} reagendado pelo motor inteligente: ${evalRes.reason}`,
            "info",
          );
          return { outcome: "rescheduled" };
        }
        if (evalRes.action === "defer" || evalRes.action === "block") {
          const retryAt = new Date(nowEval.getTime() + 30 * 60 * 1000).toISOString();
          await supabase
            .from("followup_targets")
            .update({ status: "waiting", next_send_at: retryAt, updated_at: nowEval.toISOString() })
            .eq("id", target.id)
            .eq("client_id", camp.client_id);
          return { outcome: "deferred" };
        }
        if (evalRes.action === "send" && evalRes.message) {
          aiInputText = text;
          text = evalRes.message;
          intelligentStrategyHandled = true;
        }
      }
    }
  } catch (stratErr: unknown) {
    if (intelligentStrategyEnabled) {
      // Fail-closed: quando a estratégia de travas inteligentes está ativa e uma trava quebra,
      // NUNCA dispara o follow-up — adia o target com segurança.
      const retryAt = new Date(Date.now() + 30 * 60 * 1000).toISOString();
      const errMsg = stratErr instanceof Error ? stratErr.message : String(stratErr);
      await supabase
        .from("followup_targets")
        .update({
          status: "waiting",
          next_send_at: retryAt,
          error_message: `Trava de segurança indisponível (fail-closed): ${errMsg}`.slice(0, 300),
          updated_at: new Date().toISOString(),
        })
        .eq("id", target.id)
        .eq("client_id", camp.client_id);
      await addFollowupLog(
        camp.id,
        camp.client_id,
        `🛡️ ${nomeLead} adiado (fail-closed) por erro ao validar travas inteligentes: ${errMsg}`,
        "warning",
      );
      return { outcome: "deferred" };
    }
    /* campanhas sem agente/estratégia vinculada seguem fluxo legado */
  }

  // 4. Passa pela IA se habilitado (quando não resolvido pelo motor inteligente multi-agente).
  if (!intelligentStrategyHandled && camp.ai_enabled) {
    const adminTenant = await isClientAdminCached(camp.client_id);
    const quota: { allowed: boolean; reason?: string } = adminTenant
      ? { allowed: true }
      : await guardTenantAiQuota(camp.client_id, false);
    if (!quota.allowed) {
      await addFollowupLog(
        camp.id,
        camp.client_id,
        `Cota mensal de IA atingida (${quota.reason || "plano"}) — enviando template direto sem personalização IA.`,
        "warning"
      );
    } else {
      aiInputText = text;
      try {
        await addFollowupLog(camp.id, camp.client_id, `Personalizando mensagem com IA para ${nomeLead}...`, "info");
        const history = await getConversationHistory(target.remote_jid, camp.client_id, 20);
        const ai = await personalizeFollowupWithAI({
          baseMessage: text,
          customPrompt: camp.ai_prompt ? renderTemplate(camp.ai_prompt, renderCtx) : "",
          model: camp.ai_model || "",
          nome_empresa: target.nome_negocio || "",
          ramo: target.ramo_negocio || "",
          history,
          apiKey,
          stepNumber: target.current_step + 1,
          campaignId: camp.id,
          campaignName: camp.name,
          clientId: camp.client_id,
          remoteJid: target.remote_jid,  // ← injeta briefing
        });
        if (ai && ai.trim()) {
          text = ai.trim();
          await addFollowupLog(camp.id, camp.client_id, `IA gerou: "${text.slice(0, 140)}${text.length > 140 ? "…" : ""}"`, "success");
        }
      } catch (e: any) {
        console.warn(`[FOLLOWUP ${camp.name}] IA falhou, usando template: ${e.message}`);
        await addFollowupLog(camp.id, camp.client_id, `IA falhou (${e.message}). Enviando template cru.`, "warning");
      }
    }
  }

  // REDE DE SEGURANÇA — render final. Se a IA deixou/reintroduziu qualquer
  // {{variavel}} ou {variavel}, resolve agora. O cliente NUNCA pode receber chaves cruas.
  text = renderTemplate(text, renderCtx, { spintax: true });
  // BLINDAGEM FINAL — a IA, ao reescrever, às vezes "generaliza" o texto e
  // RE-INTRODUZ {{saudacao}}/{{nome_empresa}} como se montasse um template.
  // Aqui, qualquer {{...}} ou {...} que ainda reste (variável desconhecida)
  // é REMOVIDA. O cliente JAMAIS pode receber chaves cruas no WhatsApp.
  if (/\{\{.*?\}\}|\{.*?\}/.test(text)) {
    await addFollowupLog(camp.id, camp.client_id,
      `⚠️ A mensagem de follow-up continha variável {{...}} ou {...} não preenchida — removida automaticamente antes do envio.`, "warning");
    text = text
      .replace(/\{\{\s*[\w-]+\s*\}\}/g, "")  // remove {{var}} ou {{var-name}}
      .replace(/\{\s*[\w-]+\s*\}/g, "")    // remove {var} ou {var-name}
      .replace(/[ \t]{2,}/g, " ")            // colapsa espaços duplos
      .replace(/\s+([.,!?])/g, "$1")         // tira espaço antes de pontuação
      .trim();
  }

  // Garante que a saudação reflita o horário real do envio (e varia frases triviais sem IA)
  text = !camp.ai_enabled
    ? applyFollowupTextVariation(text, new Date(), `followup:${camp.id}`)
    : syncGreetingToCurrentHour(text, new Date());

  // 5. Envia via Evolution com Single Outbound Mutex Meta-Aware (somente WhatsApp; Instagram usa janela 24h Meta)
  const governedFollowup = isInstagramCampaignTarget
    ? false
    : await isFollowupWorkerInstanceGovernedByMeta(
        camp.client_id,
        sendInstanceName
      );
  let followupSlot: ReserveSlotResult | null = null;
  if (governedFollowup) {
    followupSlot = await reserveOutboundSlot({
      clientId: camp.client_id,
      instanceName: sendInstanceName,
      kind: "followup",
      remoteJid: target.remote_jid,
      bypassColdShield: !coldShieldEnabled,
    }).catch(() => null);
    if (followupSlot && !followupSlot.granted) {
      const retryAt = new Date(
        Date.now() + Math.max(60_000, followupSlot.retryAfterMs || 5 * 60 * 1000)
      ).toISOString();
      await supabase
        .from("followup_targets")
        .update({
          status: "waiting",
          next_send_at: retryAt,
          updated_at: new Date().toISOString(),
        })
        .eq("id", target.id)
        .eq("client_id", camp.client_id);
      await addFollowupLog(
        camp.id,
        camp.client_id,
        `⏸️ Follow-up adiado pelo mutex/orçamento em "${sendInstanceName}": ${followupSlot.reason || "aguardando slot"}.`,
        "warning"
      );
      return { outcome: "deferred" };
    }
  }

  try {
    // Picota a mensagem em chunks se humanize_messages estiver ativo
    // (mesma lógica do campaign-worker e agente de IA).
    const chunks = camp.humanize_messages ? splitMessage(text) : [text];
    if (chunks.length === 0) chunks.push(text);
    let msgId: string = `followup-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

    // Sessão criada uma vez e reusada em todos os chunks.
    const sess = await findOrCreateContactSession(
      camp.client_id,
      target.remote_jid,
      sendInstanceName,
      target.nome_negocio
    );

    // Delay de presença "digitando..." configurado para simular digitação humana e evitar ban
    const typingDelayMs = calculateTypingDelayMs(DEFAULT_TYPING_DELAY_CONFIG);

    for (let i = 0; i < chunks.length; i++) {
      const chunkText = chunks[i];
      if (!chunkText) continue;

      // Delay de digitação entre chunks (2 a 5s em ms inteiro) — pula no primeiro.
      if (i > 0) {
        await new Promise((r) => setTimeout(r, calculateChunkTypingMs(chunkText.length)));
      }

      registerPendingAutomatedSend(sendInstanceName, target.remote_jid, chunkText);
      const result = await channel.sendMessage(target.remote_jid, chunkText, sendInstanceName, {
        delay: typingDelayMs,
        linkPreview: false,
      });
      if (!result || result.ok === false) {
        throw new Error(result?.error || "Provider recusou o envio do follow-up");
      }

      // Persiste cada chunk no chat (pra IA ter contexto de todas as partes).
      const chunkMsgId = (result as any)?.messageId || (result as any)?.key?.id || (result as any)?.data?.key?.id || `followup-${Date.now()}-${i}-${Math.random().toString(36).slice(2, 8)}`;
      msgId = chunkMsgId;
      if (governedFollowup) {
        await recordMessageAck({
          clientId: camp.client_id,
          instanceName: sendInstanceName,
          messageId: chunkMsgId,
          remoteJid: target.remote_jid,
          ackLevel: "sent",
        }).catch(() => null);
      }
      import("@/lib/manual-send-registry")
        .then((m: any) => m.registerAiSend?.(chunkMsgId))
        .catch(() => {});
      try {
        await persistOutgoingMessage({
          sessionId: sess?.sessionId || null,
          remoteJid: target.remote_jid,
          instanceName: sendInstanceName,
          msgId: chunkMsgId,
          text: chunkText,
          clientId: camp.client_id,
        });
      } catch (persistErr: any) {
        const m = `⚠ Follow-up enviado no WhatsApp mas falhou ao salvar no chats_dashboard: ${persistErr?.message}.`;
        console.warn(`[FOLLOWUP ${camp.name}] ${m}`);
        await addFollowupLog(camp.id, camp.client_id, m, "warning");
      }
    }

    // ── Mídia anexa (apenas no último step) ──
    const isLastStep = !camp.steps[target.current_step + 1];
    if (isLastStep && camp.media_url && camp.media_type) {
      try {
        await new Promise((r) => setTimeout(r, 1500));
        let renderedMediaCaption = camp.media_caption
          ? syncGreetingToCurrentHour(
              renderTemplate(String(camp.media_caption), renderCtx, { spintax: true }),
              new Date()
            )
          : "";
        if (renderedMediaCaption && /\{\{.*?\}\}|\{.*?\}/.test(renderedMediaCaption)) {
          renderedMediaCaption = renderedMediaCaption
            .replace(/\{\{\s*[\w-]+\s*\}\}/g, "")
            .replace(/\{\s*[\w-]+\s*\}/g, "")
            .replace(/[ \t]{2,}/g, " ")
            .replace(/\s+([.,!?])/g, "$1")
            .trim();
        }
        if (typeof registerPendingAutomatedMedia === "function") {
          registerPendingAutomatedMedia(sendInstanceName, target.remote_jid);
        }
        if (renderedMediaCaption) {
          registerPendingAutomatedSend(sendInstanceName, target.remote_jid, renderedMediaCaption);
        }
        const mediaResult = await channel.sendMedia(
          target.remote_jid,
          renderedMediaCaption,
          {
            type: camp.media_type as "image" | "video" | "audio" | "document",
            mediaUrl: camp.media_url,
            fileName: camp.media_file_name || undefined,
            mimetype: camp.media_mimetype || undefined,
          },
          sendInstanceName,
          { delay: typingDelayMs },
        );
        if (!mediaResult || mediaResult.ok === false) {
          throw new Error(mediaResult?.error || "Provider recusou o envio da mídia");
        }
        const mediaMsgId = (mediaResult as any)?.messageId || (mediaResult as any)?.key?.id || `media-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
        import("@/lib/manual-send-registry")
          .then((m: any) => m.registerAiSend?.(mediaMsgId))
          .catch(() => {});
        await addFollowupLog(camp.id, camp.client_id, `📎 Mídia enviada → ${target.nome_negocio || target.remote_jid}`, "info");
        try {
          await persistOutgoingMessage({
            sessionId: sess?.sessionId || null,
            remoteJid: target.remote_jid,
            instanceName: sendInstanceName,
            msgId: mediaMsgId,
            text: renderedMediaCaption,
            clientId: camp.client_id,
          });
        } catch { /* best-effort */ }
      } catch (mediaErr: any) {
        console.warn(`[FOLLOWUP ${camp.name}] Mídia falhou: ${mediaErr?.message}`);
        await addFollowupLog(camp.id, camp.client_id, `⚠ Mídia falhou: ${mediaErr?.message}`, "warning");
      }
    }

    recordIntelligentFollowupDailySend(camp.client_id, sendInstanceName).catch(() => {});

    try {
      const cw: any = await import("@/lib/campaign-worker");
      if (typeof cw.recordFollowupOutreachSend === "function") {
        cw.recordFollowupOutreachSend(sendInstanceName, Date.now(), camp.client_id);
      } else if (typeof cw.recordColdOutreachSend === "function") {
        cw.recordColdOutreachSend(sendInstanceName, Date.now(), camp.client_id);
      }
      if (coldShieldEnabled && typeof cw.checkZeroReplyBrakeForInstance === "function") {
        const brakeRes = await cw.checkZeroReplyBrakeForInstance(
          camp.client_id,
          sendInstanceName,
          target.remote_jid,
          Date.now(),
          resolvedChipPolicy?.zeroReplyThreshold
        );
        if (brakeRes?.brakeTriggered) {
          await addFollowupLog(
            camp.id,
            camp.client_id,
            `⚠️ Freio de Vácuo Silencioso: ${brakeRes.checkedCount} abordagens seguidas sem resposta em "${sendInstanceName}" — descansando 25 min.`,
            "warning"
          );
        }
      }
    } catch {}

    const nextStep = target.current_step + 1;
    const hasMore = !!camp.steps[nextStep];
    const nowIso = new Date().toISOString();
    // Quantos dias esperar antes do próximo tick:
    //   - Se tem próximo step: usa day_offset do próximo (mínimo 2 dias a partir do 2º follow-up com escudo ativo)
    //   - Se foi o último envio: espera o day_offset do step que acabou de ser enviado
    //     (dar ao cliente tempo de responder antes de marcar exhausted)
    const minNextStepDays = coldShieldEnabled && nextStep >= 2 ? 2 : 1;
    const nextBranchDayOffset =
      openedBranchSteps && typeof openedBranchSteps[nextStep]?.day_offset === "number"
        ? openedBranchSteps[nextStep].day_offset
        : null;
    const daysToWait = hasMore
      ? Math.max(minNextStepDays, nextBranchDayOffset ?? camp.steps[nextStep].day_offset)
      : Math.max(1, step.day_offset ?? 3);
    const nextSendAt = new Date(Date.now() + daysToWait * 24 * 60 * 60 * 1000).toISOString();

    const updatePayload: Record<string, any> = {
      current_step: nextStep,
      last_sent_at: nowIso,
      next_send_at: nextSendAt,
      status: "waiting",
      last_message_id: msgId,
      last_rendered: text,
      error_message: null,
      updated_at: nowIso,
    };
    if (aiInputText) updatePayload.ai_input = aiInputText;
    const targetScope = {
      id: target.id,
      client_id: camp.client_id,
      current_step: target.current_step,
      status: "processing",
    };
    let upd = await supabase
      .from("followup_targets")
      .update(updatePayload)
      .eq("id", targetScope.id)
      .eq("client_id", targetScope.client_id)
      .eq("current_step", targetScope.current_step)
      .eq("status", targetScope.status);
    if (upd.error && (upd.error as any).code === "PGRST204" && "ai_input" in updatePayload) {
      delete updatePayload.ai_input;
      upd = await supabase
        .from("followup_targets")
        .update(updatePayload)
        .eq("id", targetScope.id)
        .eq("client_id", targetScope.client_id)
        .eq("current_step", targetScope.current_step)
        .eq("status", targetScope.status);
    }
    if (upd.error) {
      console.error(`[FOLLOWUP] falha ao persistir avanço do target ${target.id}:`, upd.error.message);
      return { outcome: "failed" };
    }

    await supabase
      .from("followup_campaigns")
      .update({ total_sent: (await countSentTotal(camp.id, camp.client_id)) })
      .eq("id", camp.id)
      .eq("client_id", camp.client_id);

    // Mantém o lead em "follow-up" no CRM e deixa um rastro no histórico (pra quem
    // olha o kanban ver "1 follow-up feito agora"). Só mexe se estiver em estados
    // anteriores ou no próprio follow-up.
    try {
      const nowIso2 = nowIso;
      let { data: lead } = await supabase
        .from("leads_extraidos")
        .select("id, status")
        .eq("remoteJid", target.remote_jid)
        .eq("client_id", camp.client_id)
        .maybeSingle();
      if (!lead && leadJidVariants.length > 1) {
        const { data: fallbackLeads } = await supabase
          .from("leads_extraidos")
          .select("id, status")
          .in("remoteJid", leadJidVariants)
          .eq("client_id", camp.client_id)
          .limit(1);
        lead = Array.isArray(fallbackLeads) ? fallbackLeads[0] || null : null;
      }
      if (lead) {
        const orderRank: Record<string, number> = {
          "": 0, "novo": 0, "primeiro_contato": 1, "interessado": 2, "follow-up": 3, "agendado": 4, "fechado": 5,
        };
        const cur = orderRank[lead.status || ""] ?? 0;
        const isTerminal = ["sem_interesse", "descartado"].includes(lead.status || "");
        if (!isTerminal && cur <= 3) {
          await supabase.from("leads_extraidos").update({
            status: "follow-up",
            resumo_ia: `Follow-up ${nextStep}/${camp.steps.length} enviado agora ("${camp.name}"). Aguardando resposta do cliente.`,
            ia_last_analyzed_at: nowIso2,
            updated_at: nowIso2,
          }).eq("id", lead.id).eq("client_id", camp.client_id);
        }
      }
      await supabase.from("historico_ia_leads").insert({
        client_id: camp.client_id,
        remote_jid: target.remote_jid,
        nome_negocio: target.nome_negocio,
        status_antigo: "follow-up",
        status_novo: "follow-up",
        razao: `Follow-up step ${nextStep}/${camp.steps.length} enviado via campanha "${camp.name}".`,
        resumo: `Mensagem enviada (${aiInputText ? "IA" : "template"}): "${text.slice(0, 180)}${text.length > 180 ? "…" : ""}"`,
        batch_id: `followup-${camp.id}`,
      });
    } catch (leadErr: any) {
      console.warn(`[FOLLOWUP ${camp.name}] atualização do kanban falhou: ${leadErr?.message}`);
    }

    console.log(`[FOLLOWUP ${camp.name}] ✓ Step ${nextStep} → ${target.remote_jid}`);
    // Inclui a MENSAGEM REAL enviada (truncada). Operador precisa ver o conteúdo.
    const fuPreview = String(text || "").replace(/\s+/g, " ").slice(0, 240);
    await addFollowupLog(
      camp.id,
      camp.client_id,
      `✓ Follow-up ${nextStep}/${camp.steps.length} → ${nomeLead}\n📨 "${fuPreview}${(text || "").length > 240 ? "…" : ""}"\nPróximo: ${new Date(nextSendAt).toLocaleDateString("pt-BR")}`,
      "success",
    );
    return { outcome: "sent", minSafeIntervalSec: resolvedChipPolicy?.minSafeIntervalSec };
  } catch (err: any) {
    const errMsg = String(err?.message || err);
    const numberDoesNotExist =
      /"exists"\s*:\s*false/i.test(errMsg) || /number does not exist|not exists/i.test(errMsg);

    if (numberDoesNotExist) {
      await supabase
        .from("followup_targets")
        .update({
          status: "skipped",
          error_message: "Número não existe no WhatsApp",
          updated_at: new Date().toISOString(),
        })
        .eq("id", target.id)
        .eq("client_id", camp.client_id);
      await addFollowupLog(camp.id, camp.client_id, `⊘ ${nomeLead} pulado — número não existe no WhatsApp.`, "warning");
      return { outcome: "skipped" };
    }

    try {
      if (/429|rate|timeout|timed out|econn|disconnect|closed|50[0-4]/i.test(errMsg)) {
        const { data: cfgRow } = await supabase
          .from("whatsapp_warmup_configs")
          .select("*")
          .eq("client_id", camp.client_id)
          .eq("instance_name", sendInstanceName)
          .maybeSingle();
        if (cfgRow) {
          const { handleInstanceFailure } = await import("@/lib/warmup/warmup-engine");
          await handleInstanceFailure(camp.client_id, cfgRow as any, `[Follow-up] ${errMsg}`);
        }
      }
    } catch {}

    const prevAttempts = parseFollowupAttemptCount(target.error_message);
    const nextAttempt = prevAttempts + 1;
    const exhaustedRetries = nextAttempt >= MAX_FOLLOWUP_RETRY_ATTEMPTS;
    const backoffMinutes = nextAttempt * 30; // 30 min -> 60 min (evita loop infinito por tick!)
    const retryAtIso = new Date(Date.now() + backoffMinutes * 60 * 1000).toISOString();
    const formattedError = `[tentativa ${nextAttempt}/${MAX_FOLLOWUP_RETRY_ATTEMPTS}] ${errMsg}`.slice(0, 300);

    await supabase
      .from("followup_targets")
      .update({
        status: exhaustedRetries ? "skipped" : "failed",
        error_message: exhaustedRetries
          ? `Limite de ${MAX_FOLLOWUP_RETRY_ATTEMPTS} falhas atingido: ${errMsg}`.slice(0, 300)
          : formattedError,
        next_send_at: exhaustedRetries ? target.next_send_at : retryAtIso,
        updated_at: new Date().toISOString(),
      })
      .eq("id", target.id)
      .eq("client_id", camp.client_id);
    console.error(`[FOLLOWUP ${camp.name}] ✗ ${target.remote_jid}: ${errMsg}`);
    await addFollowupLog(
      camp.id,
      camp.client_id,
      exhaustedRetries
        ? `⊘ ${nomeLead} pulado após ${MAX_FOLLOWUP_RETRY_ATTEMPTS} falhas consecutivas (${errMsg}).`
        : `✗ Falha ao enviar p/ ${nomeLead} (${nextAttempt}/${MAX_FOLLOWUP_RETRY_ATTEMPTS}, nova tentativa em ${backoffMinutes} min): ${errMsg}`,
      "error"
    );
    return { outcome: "failed" };
  } finally {
    followupSlot?.release();
  }
}

async function countByStatus(campaignId: string, clientId: string, status: string): Promise<number> {
  const { count } = await supabase
    .from("followup_targets")
    .select("*", { count: "exact", head: true })
    .eq("followup_campaign_id", campaignId)
    .eq("client_id", clientId)
    .eq("status", status);
  return count || 0;
}

async function countSentTotal(campaignId: string, clientId: string): Promise<number> {
  // Sent total = soma dos current_step de todos os targets (cada step == 1 envio feito)
  const { data } = await supabase
    .from("followup_targets")
    .select("current_step")
    .eq("followup_campaign_id", campaignId)
    .eq("client_id", clientId);
  if (!data) return 0;
  return data.reduce((acc, t: any) => acc + (t.current_step || 0), 0);
}

// ============================================================
// tickCampaign: processa todos os targets elegíveis de uma campanha
// ============================================================

export async function tickCampaign(campaignId: string, clientId: string): Promise<{
  ok: boolean;
  processed: number;
  error?: string;
}> {
  if (!clientId?.trim()) return { ok: false, processed: 0, error: "clientId é obrigatório" };
  if (!(await isClientActiveCached(clientId))) {
    return { ok: true, processed: 0 };
  }
  const camp = await loadCampaign(campaignId, clientId);
  if (!camp) return { ok: false, processed: 0, error: "Campanha não encontrada" };
  if (camp.status !== "active" && camp.status !== "draft") {
    return { ok: false, processed: 0, error: `Campanha está ${camp.status}` };
  }
  if (!isAutoPoolInstance(camp.instance_name) && !(await isInstanceOwnedByClient(camp.instance_name, camp.client_id))) {
    const error = `Instância "${camp.instance_name}" não pertence ao cliente da campanha`;
    await addFollowupLog(camp.id, camp.client_id, error, "error");
    await supabase.from("followup_campaigns").update({ status: "paused" }).eq("id", camp.id).eq("client_id", camp.client_id);
    return { ok: false, processed: 0, error };
  }
  if (!isWithinHourWindow(camp.allowed_start_hour, camp.allowed_end_hour)) {
    return { ok: false, processed: 0, error: "Fora da janela permitida" };
  }

  let weekendGuardMode: WeekendB2BGuardMode = parseWeekendB2BGuardMode((camp as any).weekend_guard);
  if (!weekendGuardMode) {
    try {
      const { data: wgCfg } = await supabase
        .from("app_settings")
        .select("value")
        .eq("key", `followup_weekend_guard:${camp.id}`)
        .maybeSingle();
      weekendGuardMode = parseWeekendB2BGuardMode(wgCfg?.value);
    } catch {}
  }
  const weekendGuard = evaluateWeekendB2BGuard(weekendGuardMode);
  if (!weekendGuard.allowed) {
    const msg = "📅 Modo Comercial B2B ativo — follow-up pausado aos domingos para preservar reputação; retoma na segunda-feira.";
    if (shouldEmitFollowupWarning(camp.id, "weekend_b2b", msg)) {
      await addFollowupLog(camp.id, camp.client_id, msg, "warning");
    }
    return { ok: true, processed: 0 };
  }

  const apiKey = camp.ai_enabled ? await getApiKey() : null;

  // Targets elegíveis: status IN (pending, waiting, failed) AND (next_send_at IS NULL OR next_send_at <= now)
  const nowIso = new Date().toISOString();
  const { data: targets } = await supabase
    .from("followup_targets")
    .select("*")
    .eq("followup_campaign_id", campaignId)
    .eq("client_id", clientId)
    .in("status", ["pending", "waiting", "failed"])
    .or(`next_send_at.is.null,next_send_at.lte.${nowIso}`)
    .order("created_at", { ascending: true })
    .limit(200);

  if (!targets || targets.length === 0) {
    return { ok: true, processed: 0 };
  }

  // Pré-carrega em lote sessions, appointments ativos, canal, saúde do chip e tracking/cadência pós-prévia
  const batchCtx = await loadBatchFollowupContext(camp, targets as FollowupTarget[]).catch(() => undefined);

  let processed = 0;
  for (const t of targets as FollowupTarget[]) {
    // Janela pode fechar no meio; re-checa antes de cada envio
    if (!isWithinHourWindow(camp.allowed_start_hour, camp.allowed_end_hour)) break;

    // CLAIM ATÔMICO: vira o status pra "processing" só se ainda estiver elegível.
    // Se 2 ticks rodam concorrentes (ou 2 instâncias), só uma vence o UPDATE.
    // O .select() retorna a linha SE conseguiu atualizar, senão data=[].
    const claim = await supabase
      .from("followup_targets")
      .update({ status: "processing", updated_at: new Date().toISOString() })
      .eq("id", t.id)
      .eq("client_id", clientId)
      .eq("current_step", t.current_step)
      .eq("status", t.status) // CAS: outro ciclo pode ter avançado/pulado depois do SELECT inicial
      .in("status", ["pending", "waiting", "failed"])
      .select("id")
      .maybeSingle();
    if (!claim.data) {
      // Outro tick já pegou esse target — pula sem incrementar processed
      continue;
    }

    const claimedStep = t.current_step;
    let stepResult: ProcessTargetResult = { outcome: "failed" };
    try {
      stepResult = await processTarget(camp, t, apiKey, weekendGuard.hourlyFactor, batchCtx);
    } catch (err: any) {
      // processTarget jogou exception — destrava o claim com coluna real `error_message` e backoff.
      console.error(`[FOLLOWUP] processTarget exception (target ${t.id}):`, err?.message);
      const retryAtIso = new Date(Date.now() + 30 * 60 * 1000).toISOString();
      await supabase
        .from("followup_targets")
        .update({
          status: "failed",
          error_message: (err?.message?.slice(0, 300) || "exception"),
          next_send_at: retryAtIso,
          updated_at: new Date().toISOString(),
        })
        .eq("id", t.id)
        .eq("client_id", clientId)
        .eq("status", "processing");
      stepResult = { outcome: "failed" };
    }

    const r = stepResult.outcome;

    // Confirma posse depois do processamento, antes de contar/agendar o próximo.
    // Se recovery/outro ciclo reassumiu, este resultado é descartado — não se
    // conta como processado nem se sobrescreve o novo estado.
    const { data: stillOwned } = await supabase
      .from("followup_targets")
      .select("id, status, current_step")
      .eq("id", t.id)
      .eq("client_id", clientId)
      .maybeSingle();
    if (!stillOwned) {
      console.warn(`[FOLLOWUP] target ${t.id} desapareceu durante o processamento — resultado descartado.`);
      continue;
    }
    if (r === "sent" && !(stillOwned.status === "waiting" && stillOwned.current_step === claimedStep + 1)) {
      console.warn(`[FOLLOWUP] target ${t.id} mudou de dono durante o envio — resultado desta execução descartado.`);
      continue;
    }
    if (r === "deferred") {
      break;
    }
    if (r === "rescheduled") {
      // Lead individual reagendado por espaçamento anti-spam — segue para os demais targets sem pausar campanha
      continue;
    }
    if (r === "sent" || r === "failed") {
      processed++;
      const minSec = Math.max(Number(camp.min_interval_seconds) || 30, Number(stepResult.minSafeIntervalSec) || 0);
      const maxSec = Math.max(minSec + 10, Number(camp.max_interval_seconds) || 60);
      const wait = jitterMs(minSec, maxSec);
      await new Promise((res) => setTimeout(res, wait));
    } else {
      // responded/exhausted/skipped — sem envio, sem jitter
      processed++;
    }
  }

  await supabase
    .from("followup_campaigns")
    .update({ updated_at: new Date().toISOString() })
    .eq("id", campaignId)
    .eq("client_id", clientId);

  return { ok: true, processed };
}

/**
 * Enroll: adiciona leads em follow-up como targets de uma campanha.
 * Usa upsert para não duplicar.
 */
export async function enrollLeads(opts: {
  campaignId: string;
  leadIds: number[];
  clientId: string;
}): Promise<{ ok: boolean; enrolled: number; error?: string }> {
  const { leadIds, campaignId, clientId } = opts;
  if (!clientId?.trim()) return { ok: false, enrolled: 0, error: "clientId é obrigatório" };

  const { data: campaign } = await supabase
    .from("followup_campaigns")
    .select("id")
    .eq("id", campaignId)
    .eq("client_id", clientId)
    .maybeSingle();
  if (!campaign) return { ok: false, enrolled: 0, error: "Campanha não encontrada" };
  if (leadIds.length === 0) return { ok: true, enrolled: 0 };

  const { data: leads, error } = await supabase
    .from("leads_extraidos")
    .select("id, remoteJid, nome_negocio, ramo_negocio")
    .eq("client_id", clientId)
    .in("id", leadIds);
  if (error) return { ok: false, enrolled: 0, error: error.message };

  const rows = (leads || [])
    .filter((l: any) => l.remoteJid)
    .map((l: any) => ({
      followup_campaign_id: campaignId,
      client_id: clientId,
      lead_id: l.id,
      remote_jid: l.remoteJid,
      nome_negocio: l.nome_negocio,
      ramo_negocio: l.ramo_negocio,
      current_step: 0,
      next_send_at: new Date().toISOString(), // elegível imediatamente
      status: "pending",
    }));

  if (rows.length === 0) return { ok: true, enrolled: 0 };

  const { error: upErr } = await supabase
    .from("followup_targets")
    .upsert(rows, { onConflict: "followup_campaign_id,remote_jid", ignoreDuplicates: true });
  if (upErr) return { ok: false, enrolled: 0, error: upErr.message };

  // Recount
  const { count } = await supabase
    .from("followup_targets")
    .select("*", { count: "exact", head: true })
    .eq("followup_campaign_id", campaignId)
    .eq("client_id", clientId);
  await supabase
    .from("followup_campaigns")
    .update({ total_enrolled: count || 0, updated_at: new Date().toISOString() })
    .eq("id", campaignId)
    .eq("client_id", clientId);

  return { ok: true, enrolled: rows.length };
}

/**
 * Tick global: roda uma vez, processa todas as campanhas active+auto_execute.
 * Chamado pelo scheduler.
 */
export async function tickAllAutoCampaigns(): Promise<number> {
  const { data: camps } = await supabase
    .from("followup_campaigns")
    .select("id, client_id")
    .eq("status", "active")
    .eq("auto_execute", true);
  if (!camps || camps.length === 0) return 0;

  let total = 0;
  for (const c of camps) {
    try {
      const r = await tickCampaign(c.id, c.client_id);
      total += r.processed;
    } catch (e: any) {
      console.error(`[FOLLOWUP TICK-ALL] Campanha ${c.id} falhou:`, e.message);
    }
  }
  return total;
}
