import { NextRequest, NextResponse } from "next/server";
import { requireClientId } from "@/lib/tenant";
import { supabaseAdmin } from "@/lib/supabase_admin";
import { checkTenantAiQuota } from "@/lib/saas-limits";
import { generateText } from "@/lib/ai-provider";
import { extractFullLeadCrmDossier } from "@/lib/crm-lead-profile";
import { getBrazilPhoneVariants } from "@/lib/jid-utils";
import { isChatRowInbound } from "@/lib/chat-direction";
import { logTokenUsage } from "@/lib/token-usage";

export const dynamic = "force-dynamic";

interface ChatMessageRow {
  content?: string | null;
  sender_type?: string | null;
  is_from_me?: boolean | null;
  created_at?: string | null;
}

function buildJidCandidates(remoteJid: string): string[] {
  const clean = remoteJid.trim();
  if (!clean) return [];
  const set = new Set<string>([clean]);
  if (!clean.includes("@g.us") && !clean.includes("@lid")) {
    for (const digits of getBrazilPhoneVariants(clean)) {
      if (digits.length >= 10) {
        set.add(`${digits}@s.whatsapp.net`);
      }
    }
  }
  return Array.from(set);
}

export async function POST(req: NextRequest): Promise<NextResponse> {
  try {
    const auth = await requireClientId(req);
    if (!auth.ok) return auth.response;

    const quota = await checkTenantAiQuota(auth.clientId, auth.isAdmin);
    if (!quota.allowed) {
      return NextResponse.json(
        { ok: false, error: quota.reason || "Cota mensal de IA atingida para esta conta." },
        { status: 429 }
      );
    }

    const body: unknown = await req.json().catch(() => null);
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return NextResponse.json({ ok: false, error: "Corpo JSON inválido." }, { status: 400 });
    }

    const input = body as Record<string, unknown>;
    const remoteJid = String(input.remoteJid || input.conversationId || "").trim();
    const currentDraft = String(input.draft || "").trim().slice(0, 600);

    if (!remoteJid) {
      return NextResponse.json({ ok: false, error: "remoteJid é obrigatório." }, { status: 400 });
    }

    const jidCandidates = buildJidCandidates(remoteJid);
    const digits = remoteJid.replace(/@.*$/, "").replace(/\D/g, "");

    // 1. Carrega últimas mensagens da conversa + dossiê do lead + modelo configurado (em paralelo)
    const [msgsRes, leadRes, agentRes] = await Promise.all([
      supabaseAdmin
        .from("chats_dashboard")
        .select("content, sender_type, is_from_me, created_at")
        .eq("client_id", auth.clientId)
        .in("remote_jid", jidCandidates)
        .order("created_at", { ascending: false })
        .limit(15)
        .then(
          (r) => r,
          () => ({ data: [] as ChatMessageRow[], error: null })
        ),
      supabaseAdmin
        .from("leads_extraidos")
        .select("*")
        .eq("client_id", auth.clientId)
        .in("remoteJid", jidCandidates)
        .limit(1)
        .maybeSingle()
        .then(
          (r) => r,
          () => ({ data: null as Record<string, unknown> | null, error: null })
        ),
      supabaseAdmin
        .from("agent_settings")
        .select("model_name")
        .eq("client_id", auth.clientId)
        .order("updated_at", { ascending: false })
        .limit(1)
        .maybeSingle()
        .then(
          (r) => r,
          () => ({ data: null as { model_name?: string | null } | null, error: null })
        ),
    ]);

    let leadRow = (leadRes?.data as Record<string, unknown> | null) ?? null;
    if (!leadRow && digits.length >= 8) {
      const tail8 = digits.slice(-8);
      const { data: fallbackLead } = await supabaseAdmin
        .from("leads_extraidos")
        .select("*")
        .eq("client_id", auth.clientId)
        .ilike("telefone", `%${tail8}%`)
        .limit(1)
        .maybeSingle();
      leadRow = (fallbackLead as Record<string, unknown> | null) ?? null;
    }

    const rawMessages = Array.isArray(msgsRes?.data) ? (msgsRes.data as ChatMessageRow[]) : [];
    const orderedMessages = [...rawMessages]
      .reverse()
      .filter((m) => typeof m.content === "string" && m.content.trim().length > 0)
      .slice(-12);

    const transcript = orderedMessages.length > 0
      ? orderedMessages
          .map((m) => {
            const role = isChatRowInbound(m as { sender_type?: string | null; is_from_me?: boolean | null })
              ? "Lead"
              : "Nós";
            return `${role}: ${String(m.content || "").trim().slice(0, 350)}`;
          })
          .join("\n")
      : "(Sem histórico recente de mensagens)";

    const dossier = leadRow ? extractFullLeadCrmDossier(leadRow) : null;
    const companyName = String(leadRow?.nome_negocio || "Empresa do lead").trim();
    const niche = String(leadRow?.ramo_negocio || leadRow?.categoria || "").trim();
    const rating = leadRow?.rating ?? leadRow?.avaliacao ?? null;
    const reviews = leadRow?.reviews ?? null;
    const previewUrl = String(leadRow?.link_previa || "").trim();
    const valorProposta =
      leadRow?.valor_proposta ??
      (leadRow?.business_details && typeof leadRow.business_details === "object"
        ? (leadRow.business_details as Record<string, unknown>).valor_proposta
        : null);

    const dossierLines = [
      `Empresa: ${companyName}`,
      niche ? `Nicho: ${niche}` : "",
      rating ? `Nota Google: ${rating}${reviews ? ` (${reviews} avaliações)` : ""}` : "",
      dossier?.socioDecisor ? `Sócio/Decisor: ${dossier.socioDecisor}` : "",
      dossier?.siteDiagnostico ? `Diagnóstico site: ${dossier.siteDiagnostico}` : "",
      previewUrl ? `Prévia gerada: ${previewUrl}` : "",
      valorProposta ? `Valor da proposta: R$ ${valorProposta}` : "",
      leadRow?.observacoes ? `Observações CRM: ${String(leadRow.observacoes).slice(0, 200)}` : "",
    ]
      .filter(Boolean)
      .join("\n");

    const systemPrompt = `Você é um especialista sênior em fechamento X1 pelo WhatsApp para venda de sites profissionais para negócios locais no Brasil.
Regras obrigatórias:
- Escreva EXATAMENTE 1 sugestão de resposta pronta para o vendedor enviar agora.
- Máximo de 2 a 3 linhas curtas, tom humano, direto e persuasivo de WhatsApp (PT-BR).
- Contorne qualquer objeção presente na última mensagem do lead (preço, tempo, "vou pensar", "já tenho Instagram", silêncio após prévia) sem pressionar nem soar robótico.
- Termine com 1 pergunta leve de avanço (fechamento ou ajuste).
- Nunca use saudações genéricas repetidas, nem aspas envolvendo toda a resposta, nem explicações fora da mensagem.`;

    const userPrompt = [
      "DOSSIÊ DO LEAD:",
      dossierLines,
      "",
      "ÚLTIMAS MENSAGENS DA CONVERSA:",
      transcript,
      currentDraft ? `\nRASCUNHO ATUAL DO VENDEDOR (melhore se útil): ${currentDraft}` : "",
      "",
      "Escreva apenas a mensagem sugerida para o vendedor enviar:",
    ]
      .filter(Boolean)
      .join("\n");

    const preferredModel =
      String(agentRes?.data?.model_name || "").trim() || "auto-free:fast";

    const aiRes = await generateText({
      modelRef: preferredModel,
      system: systemPrompt,
      prompt: userPrompt,
      temperature: 0.55,
      maxOutputTokens: 220,
      taskProfile: "fast",
    });

    const suggestion = aiRes.text.trim().replace(/^["'“”]+|["'“”]+$/g, "").trim();
    if (!suggestion) {
      return NextResponse.json(
        { ok: false, error: "A IA não retornou sugestão. Tente novamente." },
        { status: 502 }
      );
    }

    if (aiRes.usage) {
      await logTokenUsage({
        source: "agent",
        sourceLabel: "Copiloto X1",
        clientId: auth.clientId,
        model: aiRes.modelUsed || preferredModel,
        provider: aiRes.provider,
        promptTokens: aiRes.usage.promptTokens || 0,
        completionTokens: aiRes.usage.completionTokens || 0,
        totalTokens: aiRes.usage.totalTokens || 0,
      }).catch(() => {});
    }

    return NextResponse.json({
      ok: true,
      suggestion,
      model: aiRes.modelUsed || preferredModel,
    });
  } catch (err: unknown) {
    return NextResponse.json(
      { ok: false, error: err instanceof Error ? err.message : "Erro ao gerar sugestão X1." },
      { status: 500 }
    );
  }
}
