/**
 * owner-summary — gera, com IA, um RESUMO do agendamento a partir da conversa
 * com o cliente e envia pro DONO no WhatsApp, em tempo real.
 *
 * Dispara em 3 momentos do ciclo do agendamento:
 *   - agendamento   (a IA marcou uma reunião)
 *   - cancelamento  (a IA cancelou)
 *   - reagendamento (a IA cancelou e remarcou)
 *
 * O PROMPT do resumo é configurável por agente
 * (`scheduler_config.owner_summary_prompt`) — porque o que o dono precisa
 * saber muda por nicho: um COMERCIAL quer objeções e orçamento; um SALÃO
 * quer serviço e profissional. Por isso o dono escreve o próprio prompt.
 *
 * O MODELO de IA: só o ADMIN pode fixar um (`owner_summary_model`). Cliente
 * comum sempre usa o modelo padrão da conta — isso é garantido pelo próprio
 * `resolveModel()`, que ignora o override quando o cliente não é admin.
 */

import { supabaseAdmin as supabase } from "@/lib/supabase_admin";
import { sendMessage } from "@/lib/channel";
import { resolveModel } from "@/lib/ai-default-model";
import { logTokenUsage } from "@/lib/token-usage";
import { generateText, providerOf, providerDisplayName } from "@/lib/ai-provider";
import { getAiKeys } from "@/lib/ai-keys";
import type { MeetingBriefing } from "@/lib/agent/calendar-tools";

export type SummaryKind = "agendamento" | "cancelamento" | "reagendamento";

interface SchedulerConfigLike {
  owner_summary_enabled?: boolean;
  owner_phone?: string | null;
  owner_summary_model?: string | null;
  owner_summary_prompt?: string | null;
}

interface AgentConfigSummaryInput {
  scheduler_config?: SchedulerConfigLike | Record<string, unknown> | null;
}

interface ChatDashboardRow {
  sender_type?: string | null;
  content?: string | null;
}

interface SendMessageResponseLike {
  messageId?: string;
  key?: { id?: string };
  data?: { key?: { id?: string } };
}

const KIND_HEADER: Record<SummaryKind, string> = {
  agendamento:   "✅ NOVO AGENDAMENTO — resumo do atendimento",
  cancelamento:  "❌ AGENDAMENTO CANCELADO — resumo do atendimento",
  reagendamento: "🔄 AGENDAMENTO REMARCADO — resumo do atendimento",
};

const DEFAULT_PROMPT =
  "Você resume, para o DONO do negócio, o atendimento que a IA fez com o " +
  "cliente e que terminou neste agendamento. Leia a conversa e escreva um " +
  "resumo CURTO e direto (até 6 linhas): quem é o cliente, o que ele quer/" +
  "precisa, observações ou objeções relevantes, e o que ficou combinado. " +
  "Tom profissional, em português, sem enrolação.";

function formatCurrencyBrl(value: number): string {
  return value.toLocaleString("pt-BR", { style: "currency", currency: "BRL" });
}

export function formatMeetingBriefingForOwner(briefing: MeetingBriefing): string {
  const lines: string[] = ["📋 *BRIEFING EXECUTIVO DA REUNIÃO (15 MIN)*"];

  const leadBits = [
    briefing.lead.empresa,
    briefing.lead.nome && briefing.lead.nome !== briefing.lead.empresa
      ? `Decisor: ${briefing.lead.nome}`
      : null,
    briefing.lead.ramo,
    briefing.lead.cidade,
  ].filter(Boolean);
  if (leadBits.length > 0) {
    lines.push(`🏢 *Lead:* ${leadBits.join(" · ")}`);
  }
  if (briefing.lead.telefoneMascarado || briefing.lead.canal) {
    lines.push(
      `📲 *Canal:* ${briefing.lead.canal}${briefing.lead.telefoneMascarado ? ` (${briefing.lead.telefoneMascarado})` : ""}`,
    );
  }

  if (briefing.quickAccess.confirmedDateTime) {
    lines.push(
      `🕒 *Horário (${briefing.quickAccess.durationMinutes} min):* ${briefing.quickAccess.confirmedDateTime}`,
    );
  }
  if (briefing.quickAccess.meetLink) {
    lines.push(`🎥 *Google Meet:* ${briefing.quickAccess.meetLink}`);
  }

  const painBits = [
    briefing.painDiagnosis.dorVerbalizada,
    briefing.painDiagnosis.siteHealth ? `Site: ${briefing.painDiagnosis.siteHealth}` : null,
    briefing.painDiagnosis.siteWeaknesses.length > 0
      ? `Fraquezas: ${briefing.painDiagnosis.siteWeaknesses.slice(0, 3).join(", ")}`
      : null,
    briefing.painDiagnosis.mapsDiscrepancy?.hookText
      ? `Maps: ${briefing.painDiagnosis.mapsDiscrepancy.hookText}`
      : null,
  ].filter(Boolean);
  if (painBits.length > 0) {
    lines.push(`🎯 *Dor & Diagnóstico:* ${painBits.join(" | ")}`);
  }

  const hasPreviewInfo =
    Boolean(briefing.previewEngagement.link_previa) ||
    Boolean(briefing.previewEngagement.previa_status) ||
    briefing.previewEngagement.openCount > 0;
  if (hasPreviewInfo) {
    const prevParts = [
      briefing.previewEngagement.previa_status || null,
      `${briefing.previewEngagement.openCount} abertura(s)`,
      briefing.previewEngagement.totalDwellSeconds > 0
        ? `${briefing.previewEngagement.totalDwellSeconds}s na página`
        : null,
    ].filter(Boolean);
    lines.push(`🌐 *Engajamento da Prévia:* ${prevParts.join(" · ")}`);
    if (briefing.previewEngagement.link_previa) {
      lines.push(`🔗 *Prévia:* ${briefing.previewEngagement.link_previa}`);
    }
  }

  if (briefing.objections.items.length > 0 || briefing.objections.partnerPttSent) {
    const objLabel =
      briefing.objections.items.length > 0
        ? briefing.objections.items.join("; ")
        : "Sem objeções registradas";
    const pttNote = briefing.objections.partnerPttSent ? " (Áudio sócio/cônjuge enviado)" : "";
    lines.push(`🛡️ *Objeções vencidas:* ${objLabel}${pttNote}`);
  }

  const commBits = [
    briefing.commercialInterest.recommendedTier
      ? `Caminho: ${briefing.commercialInterest.recommendedTier}`
      : null,
    briefing.commercialInterest.estimatedValueBrl !== null
      ? `Valor est.: ${formatCurrencyBrl(briefing.commercialInterest.estimatedValueBrl)}`
      : null,
    briefing.commercialInterest.addOns.length > 0
      ? `Add-ons: ${briefing.commercialInterest.addOns.join(", ")}`
      : null,
    briefing.commercialInterest.indicacao
      ? `Indicado por: ${briefing.commercialInterest.indicacao}`
      : null,
  ].filter(Boolean);
  if (commBits.length > 0) {
    lines.push(`💼 *Interesse Comercial:* ${commBits.join(" · ")}`);
  }

  if (briefing.quickAccess.chatDeepLink) {
    lines.push(`💬 *Abrir chat:* ${briefing.quickAccess.chatDeepLink}`);
  }

  return lines.join("\n");
}

/**
 * Gera o resumo via IA e envia pro dono. NUNCA lança — falha aqui não pode
 * derrubar o fluxo do agendamento. Idempotência fica a cargo do chamador.
 */
export async function sendOwnerAppointmentSummary(opts: {
  kind: SummaryKind;
  /** agent_settings do agente — precisa ter scheduler_config. */
  agentConfig: AgentConfigSummaryInput | null | undefined;
  clientId: string;
  remoteJid: string;
  instanceName: string;
  appointment: { title?: string | null; service_name?: string | null; start_at?: string | null };
  meetingBriefing?: MeetingBriefing;
}): Promise<void> {
  try {
    const sched = (opts.agentConfig?.scheduler_config || {}) as SchedulerConfigLike;
    if (!sched.owner_summary_enabled) return; // recurso desligado
    const ownerPhone = String(sched.owner_phone || "").replace(/\D/g, "");
    if (!ownerPhone) {
      console.warn("[OWNER-SUMMARY] resumo ligado mas sem owner_phone — pulando.");
      return;
    }
    if (!opts.instanceName) return;

    const briefingSection = opts.meetingBriefing
      ? formatMeetingBriefingForOwner(opts.meetingBriefing)
      : "";

    // API keys centrais — as mesmas do resto do sistema (Configurações).
    const keys = await getAiKeys();

    // Se o agente não fixou owner_summary_model, prioriza modelo leve via cheapModelForSummary
    // antes de cair no default global da conta (pode ser caro/flagship).
    let model = "";
    if (sched.owner_summary_model) {
      model = (await resolveModel(sched.owner_summary_model, opts.clientId)) || "";
    }
    if (!model) {
      const { cheapModelForSummary } = await import("@/lib/history-summary");
      const cheap = await cheapModelForSummary({
        geminiApiKey: keys.gemini,
        openrouterApiKey: keys.openrouter,
        nvidiaApiKey: keys.nvidia,
      });
      model = cheap?.modelRef || (await resolveModel(null, opts.clientId)) || "gemini-2.5-flash";
    }

    const provider = providerOf(model);
    const hasProviderKey =
      (provider === "gemini" && Boolean(keys.gemini)) ||
      (provider === "openrouter" && Boolean(keys.openrouter)) ||
      (provider === "nvidia" && (Boolean(keys.nvidia) || Boolean(keys.nvidiaAccounts?.length)));

    let summary = "";
    if (!hasProviderKey) {
      if (!briefingSection) {
        console.warn(`[OWNER-SUMMARY] sem API key ${provider} configurada — pulando.`);
        return;
      }
    } else {
      // Conversa recente com o cliente (últimas 16 msgs enxutas) — estritamente escopada por tenant.
      let convQuery = supabase
        .from("chats_dashboard")
        .select("sender_type, content, created_at")
        .eq("remote_jid", opts.remoteJid)
        .eq("client_id", opts.clientId)
        .order("created_at", { ascending: false })
        .limit(16);
      if (opts.instanceName) convQuery = convQuery.eq("instance_name", opts.instanceName);
      const { data: msgs } = await convQuery;
      const conversa = ((msgs || []) as ChatDashboardRow[])
        .slice()
        .reverse()
        .map((m) => `${m.sender_type === "customer" ? "CLIENTE" : "AGENTE"}: ${String(m.content || "").slice(0, 280)}`)
        .join("\n");

      const customPrompt = String(sched.owner_summary_prompt || "").trim() || DEFAULT_PROMPT;
      const apptInfo = [
        opts.appointment.title && `Título: ${opts.appointment.title}`,
        opts.appointment.service_name && `Serviço: ${opts.appointment.service_name}`,
        opts.appointment.start_at &&
          `Horário: ${new Date(opts.appointment.start_at).toLocaleString("pt-BR", { timeZone: "America/Sao_Paulo" })}`,
      ].filter(Boolean).join("\n");

      const sys = `${customPrompt}

CONTEXTO: este resumo é sobre um ${opts.kind.toUpperCase()}.

DADOS DO AGENDAMENTO:
${apptInfo || "(sem dados estruturados)"}
${briefingSection ? `\nBRIEFING ESTRUTURADO:\n${briefingSection}\n` : ""}
CONVERSA COM O CLIENTE (mais antiga em cima):
"""
${conversa || "(sem histórico de conversa registrado)"}
"""

Escreva APENAS o resumo final, em PT-BR, pronto pra mandar no WhatsApp do dono.
Sem aspas, sem títulos, sem markdown.`;

      // thinkingBudget=0 + maxOutputTokens=350: resumo curto pro dono economiza tokens de saída.
      const out = await generateText({
        modelRef: model,
        prompt: sys,
        reasoningMode: 0,
        thinkingBudget: 0,
        maxOutputTokens: 350,
        geminiApiKey: keys.gemini,
        openrouterApiKey: keys.openrouter,
        nvidiaApiKey: keys.nvidia,
      });
      summary = out.text.replace(/^["']|["']$/g, "");

      // Telemetria de tokens — best-effort.
      try {
        await logTokenUsage({
          source: "other",
          sourceId: null,
          sourceLabel: "Resumo de agendamento p/ dono",
          model: out.modelUsed,
          provider: providerDisplayName(out.provider || provider),
          promptTokens: out.usage.promptTokens,
          completionTokens: out.usage.completionTokens,
          totalTokens: out.usage.totalTokens,
          cachedTokens: out.usage.cachedTokens,
          costUsd: out.usage.costUsd,
          clientId: opts.clientId || undefined,
          metadata: { kind: opts.kind },
        });
      } catch { /* não-fatal */ }
    }

    if (!summary && !briefingSection) {
      console.warn("[OWNER-SUMMARY] IA devolveu resumo vazio — pulando envio.");
      return;
    }

    const ownerJid = `${ownerPhone}@s.whatsapp.net`;
    const bodyParts = [summary, briefingSection].filter(Boolean).join("\n\n");
    const finalMsg = `${KIND_HEADER[opts.kind]}\n\n${bodyParts}`;
    try {
      const { registerPendingAutomatedSend } = await import("@/lib/manual-send-registry");
      registerPendingAutomatedSend(opts.instanceName, ownerJid, finalMsg);
    } catch { /* ignore */ }
    const sendRes = (await sendMessage(ownerJid, finalMsg, opts.instanceName)) as SendMessageResponseLike | null;
    const sentId = sendRes?.messageId || sendRes?.key?.id || sendRes?.data?.key?.id;
    if (sentId) {
      try {
        const { registerAiSend } = await import("@/lib/manual-send-registry");
        registerAiSend(String(sentId));
      } catch { /* ignore */ }
    }
    console.log(`[OWNER-SUMMARY] resumo "${opts.kind}" enviado pro dono ${ownerPhone}.`);
  } catch (e: unknown) {
    console.warn("[OWNER-SUMMARY] falhou (não-fatal):", e instanceof Error ? e.message : String(e));
  }
}
