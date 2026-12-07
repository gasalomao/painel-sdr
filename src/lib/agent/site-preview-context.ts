import { cleanShortCompanyName } from "@/lib/lead-name-hygiene";
import { sanitizePromptSignal } from "@/lib/crm-lead-profile";

export interface SitePreviewContextOptions {
  /** Emite apenas estado objetivo compacto no turnContextBlock (regras estáticas vivem no promptMaster). */
  compactForTurnContext?: boolean;
}

const IN_PROGRESS_PREVIEW_STATUSES = new Set<string>([
  "PREVIA_SOLICITADA",
  "GERANDO_WORKSPACE",
  "EXECUTANDO_OPENCODE",
  "FAZENDO_DEPLOY",
  "INSPECIONANDO_QA",
  "PREVIA_RETRY_PENDENTE",
  "GERANDO",
]);

function readRecord(val: unknown): Record<string, unknown> | null {
  return val && typeof val === "object" && !Array.isArray(val) ? (val as Record<string, unknown>) : null;
}

function formatSaoPauloSchedule(raw: unknown): string {
  const clean = sanitizePromptSignal(typeof raw === "string" ? raw.trim() : "", 80);
  if (!clean) return "";
  const parsed = new Date(clean);
  if (Number.isNaN(parsed.getTime())) return clean;
  try {
    return new Intl.DateTimeFormat("pt-BR", {
      timeZone: "America/Sao_Paulo",
      day: "2-digit",
      month: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
    }).format(parsed) + " BRT";
  } catch {
    return clean;
  }
}

function resolveScheduledDeliveryLabel(lead: Record<string, unknown>): string {
  const bd = readRecord(lead.business_details);
  const previewJob = readRecord(bd?.preview_job);
  const previewDelivery = readRecord(bd?.preview_delivery);
  const candidate =
    lead.previa_agendada_para ??
    lead.scheduled_for ??
    previewDelivery?.scheduled_for ??
    previewJob?.scheduled_delivery_at ??
    bd?.scheduled_preview_for;
  return formatSaoPauloSchedule(candidate);
}

/**
 * Anexa apenas fatos objetivos sobre o estado da prévia no `<lead_context>` (Fase 1, em produção ou Fase 2),
 * deixando o roteiro e as frases sob controle total de `<core_instructions>` para manter paridade Sandbox vs Produção.
 */
export function appendSitePreviewContextLines(
  lines: string[],
  lead: Record<string, unknown>,
  agentConfig: Record<string, unknown> | null,
  sitePreviewAutoDetect: boolean,
  opts?: SitePreviewContextOptions,
): void {
  const rawStatus = sanitizePromptSignal(typeof lead.previa_status === "string" ? lead.previa_status.trim() : "", 60);
  const previaStatus = rawStatus.toUpperCase();
  const linkPrevia = sanitizePromptSignal(typeof lead.link_previa === "string" ? lead.link_previa.trim() : "", 260);
  const companyName =
    cleanShortCompanyName(sanitizePromptSignal(typeof lead.nome_negocio === "string" ? lead.nome_negocio : "", 120)) ||
    "sua empresa";
  const scheduledLabel = resolveScheduledDeliveryLabel(lead);
  const reuniaoLabel =
    sanitizePromptSignal(typeof lead.reuniao_horario_confirmado === "string" ? lead.reuniao_horario_confirmado : "", 100) ||
    formatSaoPauloSchedule(lead.reuniao_agendada_em);

  const agentOpts = readRecord(agentConfig?.options) ?? {};
  const pingEnviado = Boolean(lead.previa_ping_enviado_em);
  const confirmBeforeLink = Boolean(agentOpts.site_preview_confirm_before_link ?? true);

  if (opts?.compactForTurnContext) {
    if (IN_PROGRESS_PREVIEW_STATUSES.has(previaStatus)) {
      lines.push(
        `Prévia de Site: ${previaStatus} (em preparação/finalização — não repetir oferta nem inventar link)`,
      );
      return;
    }

    if (previaStatus === "PREVIA_FALHA_DEFINITIVA" || previaStatus === "PREVIA_FALHOU") {
      lines.push(
        `Prévia de Site: ${previaStatus} (proteção anti-vácuo — ajustes visuais sendo finalizados internamente; NÃO re-ofertar prévia do zero)`,
      );
      return;
    }

    if (previaStatus === "PREVIA_AGUARDANDO_ENTREGA") {
      lines.push(
        `Prévia de Site: PREVIA_AGUARDANDO_ENTREGA${linkPrevia ? ` | Link: ${linkPrevia}` : ""}${scheduledLabel ? ` | Agendado: ${scheduledLabel}` : ""}`,
      );
      lines.push(
        "Envio do link da prévia: aguardando janela agendada; se o lead perguntar pela prévia agora, pode entregar imediatamente.",
      );
      return;
    }

    if (previaStatus === "PREVIA_PRONTA") {
      if (linkPrevia) {
        lines.push(`Prévia de Site: PREVIA_PRONTA | Link: ${linkPrevia}`);
        lines.push(
          `Envio do link da prévia: ${
            confirmBeforeLink
              ? pingEnviado
                ? "confirmado_liberar_link"
                : "confirmar_disponibilidade_antes"
              : "envio_direto_liberado"
          }`,
        );
      } else {
        lines.push(
          "Prévia de Site: PREVIA_PRONTA (ping já enviado, aguardando confirmação para entregar o link)",
        );
      }
      return;
    }

    if (previaStatus === "PREVIA_ENTREGUE" || previaStatus === "ENVIADA") {
      lines.push(
        `Prévia de Site: PREVIA_ENTREGUE${previaStatus === "ENVIADA" ? " (legado ENVIADA)" : ""}${linkPrevia ? ` | Link: ${linkPrevia}` : ""}`,
      );
      lines.push("Fase atual: link entregue ao lead — conduzir para fechamento / reunião de 15 min.");
      return;
    }

    if (previaStatus === "REUNIAO_AGENDADA") {
      lines.push(`Prévia de Site: REUNIAO_AGENDADA${reuniaoLabel ? ` | Horário: ${reuniaoLabel}` : ""}`);
      lines.push("Fase atual: reunião já agendada — confirmar presença e tirar dúvidas sem reiniciar funil.");
      return;
    }

    if (previaStatus === "FECHADO") {
      lines.push("Prévia de Site: FECHADO (contrato fechado — acolher pós-venda, sem re-ofertar prévia)");
      return;
    }

    if (previaStatus === "PREVIA_ACEITA_X1") {
      lines.push("Prévia de Site: PREVIA_ACEITA_X1 (aceita para entrega manual X1 — não re-ofertar prévia do zero)");
      return;
    }

    if (previaStatus && previaStatus !== "NAO_SOLICITADA" && previaStatus !== "NOVO") {
      lines.push(`Prévia de Site: ${previaStatus}${linkPrevia ? ` | Link: ${linkPrevia}` : ""}`);
      return;
    }

    if (sitePreviewAutoDetect) {
      lines.push("Prévia de Site: NAO_SOLICITADA");
    }
    return;
  }

  if (previaStatus) lines.push(`Status da Prévia de Site: ${previaStatus}`);
  if (linkPrevia) lines.push(`Link da Prévia: ${linkPrevia}`);

  if (IN_PROGRESS_PREVIEW_STATUSES.has(previaStatus)) {
    lines.push("");
    lines.push("# 🎯 ESTADO DA PRÉVIA DE SITE: EM PREPARAÇÃO / FINALIZAÇÃO.");
    lines.push(
      `- O cliente já aceitou a prévia (${previaStatus}) e ela está sendo preparada/finalizada (ainda sem link publicado). Siga <core_instructions> (sem repetir oferta nem inventar link).`,
    );
    return;
  }

  if (previaStatus === "PREVIA_FALHA_DEFINITIVA" || previaStatus === "PREVIA_FALHOU") {
    lines.push("");
    lines.push("# 🎯 ESTADO DA PRÉVIA DE SITE: EM FINALIZAÇÃO INTERNA (PROTEÇÃO ANTI-VÁCUO).");
    lines.push(
      `- A prévia (${previaStatus}) já foi aceita e está em ajuste visual interno. NÃO re-oferte uma nova prévia do zero.`,
    );
    lines.push(
      `- Responda com elegância que os últimos ajustes visuais da prévia da ${companyName} estão sendo finalizados internamente e que assim que liberar você envia por aqui.`,
    );
    return;
  }

  if (previaStatus === "PREVIA_AGUARDANDO_ENTREGA") {
    lines.push("");
    lines.push("# 🎯 ESTADO DA PRÉVIA DE SITE: PRONTA E AGUARDANDO ENTREGA AGENDADA.");
    lines.push(`- Empresa: ${companyName}`);
    if (linkPrevia) lines.push(`- Link oficial da prévia pronta: ${linkPrevia}`);
    if (scheduledLabel) lines.push(`- Horário agendado para envio: ${scheduledLabel}`);
    lines.push(
      "- Se o lead perguntar pela prévia agora, você PODE entregar imediatamente usando o tom e a estrutura da Fase 2 em <core_instructions>.",
    );
    return;
  }

  if (previaStatus === "PREVIA_PRONTA") {
    lines.push("");
    lines.push("# 🎯 ESTADO DA PRÉVIA DE SITE (PRÉVIA PRONTA NO AR):");
    lines.push(`- Empresa: ${companyName}`);
    if (linkPrevia) {
      lines.push(`- Link oficial da prévia pronta: ${linkPrevia}`);
    }
    lines.push(
      `- Política de envio: ${confirmBeforeLink ? "Confirmar disponibilidade antes de enviar o link (ping já enviado, aguardando confirmação)" : "Envio direto do link permitido"}`,
    );

    if (confirmBeforeLink && !pingEnviado) {
      lines.push(
        "- Pergunta de disponibilidade já enviada: ping pendente ou aguardando confirmação do cliente se pode ver no celular agora (sem vazar o link antes da confirmação).",
      );
    } else if (linkPrevia) {
      lines.push(
        `- Envio do link liberado: compartilhe exatamente ${linkPrevia} pedindo explicitamente para abrir pelo celular e antecipando em 1 frase que a prévia é demonstrativa com fotos, textos e cores 100% personalizáveis após a aprovação, usando o tom, a estrutura e as regras da Fase 2 definidas em <core_instructions>.`,
      );
    } else {
      lines.push(
        "- Ping já enviado: aguarde a confirmação do lead para entregar o link seguindo <core_instructions>.",
      );
    }
    lines.push(
      '- Agendamento: quando o cliente confirmar horário, acione a ferramenta de agenda definida em <core_instructions> (ou "agendar_reuniao_fechamento" se Google Calendar estiver desativado).',
    );
    lines.push(
      "- PRIORIDADE DE ROTEIRO: siga sempre as palavras, regras de preço, duração de reunião e política de domínio/contrato definidas em <core_instructions>.",
    );
    return;
  }

  if (previaStatus === "PREVIA_ENTREGUE" || previaStatus === "ENVIADA") {
    lines.push("");
    lines.push("# 🎯 ESTADO DA PRÉVIA DE SITE: LINK ENTREGUE (CONDUZIR FECHAMENTO).");
    lines.push(`- Empresa: ${companyName}`);
    if (linkPrevia) lines.push(`- Link já entregue: ${linkPrevia}`);
    lines.push(
      "- A prévia já foi entregue ao lead. Conduza para o feedback, contorno de objeções e agendamento da reunião de 15 min seguindo <core_instructions>.",
    );
    return;
  }

  if (previaStatus === "REUNIAO_AGENDADA") {
    lines.push("");
    lines.push("# 🎯 ESTADO DA PRÉVIA DE SITE: REUNIÃO DE 15 MIN AGENDADA.");
    if (reuniaoLabel) lines.push(`- Horário confirmado: ${reuniaoLabel}`);
    lines.push(
      "- Reunião já agendada. Confirme presença e responda dúvidas objetivas sem reiniciar o funil ou re-ofertar prévia.",
    );
    return;
  }

  if (previaStatus === "FECHADO") {
    lines.push("");
    lines.push("# 🎯 ESTADO DA PRÉVIA DE SITE: FECHADO.");
    lines.push("- Cliente já fechou o projeto. Faça acolhimento pós-venda sem re-ofertar prévia.");
    return;
  }

  if (previaStatus === "PREVIA_ACEITA_X1") {
    lines.push("");
    lines.push("# 🎯 ESTADO DA PRÉVIA DE SITE: ACEITA NO MODO X1.");
    lines.push("- A prévia foi aceita para condução manual no X1. Não re-oferte prévia do zero.");
    return;
  }

  if ((!previaStatus || previaStatus === "NAO_SOLICITADA" || previaStatus === "NOVO") && sitePreviewAutoDetect) {
    lines.push("");
    lines.push("# 🎯 ESTADO DA PRÉVIA DE SITE: AINDA NÃO SOLICITADA.");
    lines.push("- Ainda não há prévia gerada nem link publicado para este lead.");
    lines.push(
      '- Quando o cliente aceitar ver a prévia gratuita, chame a tool "solicitar_previa_site" e responda seguindo EXATAMENTE o roteiro, o prazo e as perguntas definidas em <core_instructions> (NÃO pule etapas nem use frases prontas fora de <core_instructions>).',
    );
  }
}
