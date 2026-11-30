import { randomUUID } from "node:crypto";
import { supabaseAdmin } from "@/lib/supabase_admin";
import { renderTemplate } from "@/lib/template-vars";
import { getEvolutionConfig } from "@/lib/evolution";
import { checkSchedulesSync, computeNextBusinessWindowAt } from "@/lib/agent-format";
import { isLeadOptedOut } from "@/lib/opt-out";
import { getBrazilPhoneVariants } from "@/lib/jid-utils";
import { isChatRowOutbound } from "@/lib/chat-direction";
import { personalizeFollowupWithAI } from "@/lib/followup-worker";

export interface ClaimedFollowUp {
  id: number;
  client_id: string;
  agent_id: number;
  remote_jid: string;
  instance_name: string;
  current_step: number;
  claim_id: string;
  lead_id: number | null;
}

const CONTEXTUAL_FOLLOWUP_AI_TIMEOUT_MS = 12_000;

function expandJidVariants(remoteJid: string): string[] {
  if (!remoteJid || remoteJid.includes("@g.us") || remoteJid.includes("@lid")) {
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

export async function messageFor(
  row: ClaimedFollowUp,
): Promise<{ text: string; outsideHours?: boolean; schedules?: unknown; is24h?: boolean; contextualAiUsed?: boolean } | null> {
  if (!supabaseAdmin) throw new Error("Banco de follow-up não configurado.");
  const { data: agent, error } = await supabaseAdmin
    .from("agent_settings")
    .select("name, target_model, options, schedules, is_24h")
    .eq("id", row.agent_id)
    .eq("client_id", row.client_id)
    .maybeSingle();
  if (error || !agent) throw new Error("Configuração de follow-up indisponível.");

  // Respeita expediente do agente (evita disparar follow-up de madrugada quando !is_24h).
  const typedAgent = agent as {
    name?: string | null;
    target_model?: string | null;
    options?: Record<string, unknown>;
    schedules?: unknown;
    is_24h?: boolean;
  };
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
  const key = ["", "1h", "4h", "24h", "48h"][row.current_step];
  const template = options?.[`follow_up_${key}_template`];
  if (options?.[`follow_up_${key}_enabled`] === false) return { text: "" };
  if (typeof template !== "string" || !template.trim() || template.length > 4000) throw new Error("Template de follow-up inválido.");
  let lead: Record<string, unknown> | null = null;
  if (row.lead_id) {
    const result = await supabaseAdmin.from("leads_extraidos").select("nome_negocio,ramo_negocio,categoria,endereco,telefone,opt_out").eq("id", row.lead_id).eq("client_id", row.client_id).maybeSingle();
    if (result.error) throw new Error("Dados de follow-up indisponíveis.");
    lead = result.data;
    if (lead?.opt_out === true) return null;
  } else if (await isLeadOptedOut(row.client_id, row.remote_jid).catch(() => false)) {
    // Mesmo sem lead_id vinculado na fila, respeita opt-out por JID / variantes BR.
    return null;
  }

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

      if (contextualText) {
        return {
          text: contextualText,
          contextualAiUsed: true,
        };
      }
    }
  }

  return {
    text: fallbackText,
    contextualAiUsed: false,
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
    if (!/^[1-9]\d{5,19}@s\.whatsapp\.net$/.test(row.remote_jid) || !row.instance_name) throw new Error("Destino de follow-up inválido.");
    const rendered = await messageFor(row);
    if (rendered === null) {
      await rpc("release_agent_followup", { ...ownership(row), p_status: "cancelled", p_error: "Lead solicitou opt-out." });
      return;
    }
    if (rendered.outsideHours) {
      const nextWindow = computeNextBusinessWindowAt(new Date(), rendered.schedules, rendered.is24h);
      if (nextWindow) {
        try {
          await rpc("reschedule_agent_followup", {
            ...ownership(row),
            p_next_send_at: nextWindow.toISOString(),
          });
          return;
        } catch {
          // Retrocompatibilidade caso a migration 029 ainda não tenha sido aplicada no banco.
        }
      }
      await rpc("release_agent_followup", { ...ownership(row), p_status: "pending", p_error: "Fora do horário comercial do agente." });
      return;
    }
    const message = rendered.text;
    const attempt = randomUUID();
    // Após tentar persistir intenção, uma resposta perdida também é ambígua.
    hasIntent = true;
    const prepared = await rpc("prepare_agent_followup", { ...ownership(row), p_attempt: attempt, p_content: message }) as { action?: string } | null;
    if (prepared?.action === "cancelled" || prepared?.action === "skipped") return;
    if (prepared?.action !== "send") throw new Error("Intenção de follow-up não confirmada.");

    // Registra envio pendente para evitar auto-pausa falsa quando o echo chegar no webhook
    try {
      const { registerPendingAutomatedSend } = await import("@/lib/manual-send-registry");
      registerPendingAutomatedSend(row.instance_name, row.remote_jid, message);
    } catch { /* ignore */ }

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

    let providerId: unknown = null;
    if (connProvider === "whatsapp_cloud" || connProvider === "evolution_go") {
      const { sendMessage } = await import("@/lib/channel");
      const sendRes = await sendMessage(row.remote_jid, message, row.instance_name);
      if (!sendRes.ok) {
        reportFollowupDeliveryFeedback(row.client_id, row.instance_name, "error");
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
    try {
      const { registerAiSend } = await import("@/lib/manual-send-registry");
      registerAiSend(providerId);
    } catch { /* ignore */ }
    const finalized = await rpc("finish_agent_followup", { ...ownership(row), p_attempt: attempt, p_provider_id: providerId });
    if (!finalized) throw new Error("Conclusão de follow-up não confirmada.");
    reportFollowupDeliveryFeedback(row.client_id, row.instance_name, "delivered");
  } catch {
    try {
      await rpc("release_agent_followup", { ...ownership(row), p_status: hasIntent ? "ambiguous" : "failed", p_error: hasIntent ? "Resultado do envio não confirmado; reconciliação necessária antes de qualquer repetição." : "Preparação de follow-up falhou; nenhum envio iniciado." });
    } catch { console.error("[FOLLOWUP WORKER] Não foi possível registrar o bloqueio; claim/intenção permanecem protegidos no banco."); }
    console.error("[FOLLOWUP WORKER] Execução não confirmada. Nenhum retry de envio realizado.");
  }
}

export async function runFollowUpWorker(): Promise<void> {
  if (process.env.AGENT_FOLLOWUP_WORKER_ENABLED !== "true") return;
  for (let count = 0; count < 50; count++) {
    let data: unknown;
    try { data = await rpc("claim_agent_followup", { p_claim: randomUUID(), p_lease_seconds: 120 }); }
    catch { console.error("[FOLLOWUP WORKER] Claim indisponível. Verifique a migration 021 antes de habilitar."); return; }
    const row = Array.isArray(data) ? data[0] as ClaimedFollowUp | undefined : undefined;
    if (!row) return;
    await processClaim(row);
  }
}
