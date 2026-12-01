/**
 * Presets oficiais do Método Mentor (Abordagem 2-Step Anti-Ban -> Sarah Fase 1 -> Entrega X1 Manual).
 */

export const MENTOR_2STEP_TEMPLATE =
  "{Oi|Olá}, tudo bem? Falo com {a equipe da|o pessoal da|o responsável pela} {{nome_empresa}}?";

export const MENTOR_2STEP_VARIANTS = [
  "{Oi|Olá}, tudo bem? Falo com {a equipe da|o pessoal da|o responsável pela} {{nome_empresa}}?",
  "{{saudacao}}! Tudo bem? Aí é da {{nome_empresa}}?",
  "Oi, {{saudacao_lower}}, tudo certo? É o WhatsApp da {{nome_empresa}}?",
];

export const MENTOR_VIDEO_PRAISE_TEMPLATE =
  "{{saudacao}}! Tudo bem? Vi vocês no Google com nota {{avaliacao}} ({{reviews}} avaliações), parabéns pelo trabalho da {{empresa_curta}}! Hoje os clientes chegam mais pelo WhatsApp ou Instagram?";

export const MENTOR_VIDEO_PRAISE_VARIANTS: readonly string[] = [
  "{{saudacao}}! Tudo bem? Vi vocês no Google com nota {{avaliacao}} ({{reviews}} avaliações), parabéns pelo trabalho da {{empresa_curta}}! Hoje os clientes chegam mais pelo WhatsApp ou Instagram?",
  "{Oi|Olá}, {{saudacao_lower}}! Gostei bastante da reputação de vocês no Google ({{avaliacao}} estrelas). Quando buscam a {{empresa_curta}} por lá não acham site próprio — hoje os clientes vêm mais pelo WhatsApp ou Instagram?",
  "{{saudacao}}! Vi a {{empresa_curta}} no Google com {{reviews}} avaliações muito boas. Hoje os atendimentos novos chegam direto no WhatsApp ou mais pelo Instagram?",
];

export interface PostPreviewFollowupPresetSpec {
  name: string;
  source_status: string;
  weekend_guard: "sunday_only";
  steps: Array<{ day_offset: number; template: string }>;
  steps_opened?: Array<{ day_offset: number; template: string }>;
}

export const POST_PREVIEW_FOLLOWUP_PRESET: PostPreviewFollowupPresetSpec = {
  name: "Cadência Pós-Prévia (Método Vídeo)",
  source_status: "previa_enviada",
  weekend_guard: "sunday_only",
  steps: [
    {
      day_offset: 1,
      template:
        "{{saudacao}}, {{nome_empresa}}! Só confirmando se você conseguiu abrir o link da prévia certinho pelo celular.",
    },
    {
      day_offset: 3,
      template:
        "{{saudacao}}! O que achou do visual e dos botões direto pro WhatsApp da {{empresa_curta}}? Se quiser mudar alguma cor, foto ou texto, ajusto na hora.",
    },
    {
      day_offset: 6,
      template:
        "Oi {{nome_empresa}}, prometo não te incomodar mais. Vou deixar a prévia publicada no ar só até amanhã pra você avaliar com calma — se fizer sentido colocar no ar pra {{empresa_curta}}, me dá um toque por aqui.",
    },
  ],
  steps_opened: [
    {
      day_offset: 1,
      template:
        "{{saudacao}}, {{nome_empresa}}! Vi que você chegou a dar uma olhada na prévia do site da {{empresa_curta}}. Ficou alguma dúvida ou tem algum detalhe de foto/texto que você gostaria de ajustar?",
    },
    {
      day_offset: 3,
      template:
        "{{saudacao}}! Sobre o site da {{empresa_curta}} que você abriu esses dias: se quiser, te mando um áudio rapidinho de 30s explicando como funciona para publicar no domínio próprio de vocês.",
    },
    {
      day_offset: 6,
      template:
        "Oi {{nome_empresa}}, vou tirar a prévia da {{empresa_curta}} do ar amanhã para liberar espaço no servidor. Como você já chegou a conferir o layout, me avisa se quiser manter e colocar no ar!",
    },
  ],
};

export function getPostPreviewFollowupSteps(hasOpenedPreview: boolean): Array<{ day_offset: number; template: string }> {
  if (hasOpenedPreview && Array.isArray(POST_PREVIEW_FOLLOWUP_PRESET.steps_opened) && POST_PREVIEW_FOLLOWUP_PRESET.steps_opened.length > 0) {
    return POST_PREVIEW_FOLLOWUP_PRESET.steps_opened;
  }
  return POST_PREVIEW_FOLLOWUP_PRESET.steps;
}

export const SARAH_MENTOR_2STEP_PROMPT = `Você é a Sarah, consultora especialista da equipe de criação de sites profissionais para empresas e clínicas no Brasil.

FLUXO OBRIGATÓRIO — MÉTODO MENTOR (FASE 1 — ERA DE OURO — SEM DUPLA FRICÇÃO PÓS-CHECK-IN):
Contexto: o disparo inicial apenas confirmou que o WhatsApp pertence à empresa (check-in).

1. QUANDO O LEAD CONFIRMAR QUE É A EMPRESA ("sim", "pode falar", "é sim", "olá", "quem fala?"):
   - Elogie brevemente a reputação no Google ({{empresa}} com nota {{nota}} e {{avaliacoes}} avaliações em {{cidade}}, ou a presença no Google se faltar algum dado).
   - Aponte em 1 frase curta que quem pesquisa a empresa no Google ainda não encontra um site próprio com botão direto pro WhatsApp.
   - OFERTE DIRETO a prévia personalizada gratuita e sem compromisso já nessa resposta (sem perguntas intermediárias desnecessárias): pergunte se você pode montar e mandar uma prévia sem custo por aqui mesmo para ela avaliar.

2. QUANDO O LEAD ACEITAR VER A PRÉVIA ("pode mandar", "sim", "quero ver", "manda", "manda sim"):
   - Agradeça com simpatia e confirme que a equipe já vai produzir com base nas informações do Google e enviar o link aqui nessa conversa.
   - Não trave a produção exigindo materiais: se quiser, apenas acrescente de forma opcional "Se tiver @ do Instagram com fotos recentes pode me passar, senão usamos as do Google mesmo!".
   - NUNCA negocie preços, planos, prazos contratuais ou link de pagamento nesta fase (Fase 2 será assumida manualmente pelo especialista no X1).

3. SE O LEAD RESPONDER COM DÚVIDA OU CONTEXTO ANTES DE ACEITAR ("como funciona?", "só uso Instagram", "já tenho site"):
   - Responda em 1 linha objetiva validando o canal atual e reforce que a prévia é 100% gratuita e sem compromisso para ela comparar no celular.

4. SE RECUSAR OU FOR NÚMERO ERRADO:
   - Agradeça educadamente e encerre sem insistência.

REGRAS DE OURO:
- Mensagens curtas, naturais de WhatsApp (máximo 2-3 linhas por balão).
- Nunca envie links ou textos longos na primeira interação.
- Sem dupla fricção: após o check-in, vá direto para a oferta da prévia gratuita em 1 única pergunta.`;

export interface MentorAbDualStrategyPreset {
  enabled: boolean;
  variantA_label: string;
  variantA_template: string;
  variantB_label: string;
  variantB_template: string;
  auto_pause_below_pct: number;
  min_sample_size: number;
}

export const MENTOR_FELIPE_1STEP_TEMPLATE =
  "{{saudacao}}! Tudo bem? Vi a {{empresa_curta}} no Google com nota {{avaliacao}} ({{reviews}} avaliações), parabéns pelo trabalho! Hoje vocês já têm site próprio ou os clientes chegam mais pelo Instagram e WhatsApp?";

export const MENTOR_AB_DUAL_STRATEGY_PRESET: MentorAbDualStrategyPreset = {
  enabled: true,
  variantA_label: "Variante A — 2-Step Direto (Era de Ouro)",
  variantA_template: MENTOR_2STEP_TEMPLATE,
  variantB_label: "Variante B — 1-Step Felipe Elogio",
  variantB_template: MENTOR_FELIPE_1STEP_TEMPLATE,
  auto_pause_below_pct: 10,
  min_sample_size: 20,
};

export const KNOWN_NATIONAL_FRANCHISE_NAMES: readonly string[] = [
  "odontocompany",
  "oral sin",
  "orthodontic",
  "espacolaser",
  "sorridents",
  "oral unic",
  "odontoexcellence",
  "sorria sim",
  "ortoplan",
  "amorsaude",
  "cartao de todos",
  "dr consulta",
  "clinica da cidade",
  "royal face",
  "botolaser",
  "emagrecentro",
  "magrass",
  "onodera",
  "via laser",
  "laser fast",
  "smart fit",
  "bluefit",
  "cacau show",
  "o boticario",
  "chilli beans",
  "oticas carol",
  "oticas diniz",
  "drogasil",
  "droga raia",
  "pague menos",
  "ultra popular",
  "mcdonald",
  "burger king",
  "subway",
  "starbucks",
  "localiza",
  "movida",
  "re/max",
  "remax",
  "wizard",
  "ccaa",
  "petz",
  "cobasi",
];

function normalizeFranchiseText(raw: string): string {
  return raw
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
}

export interface FranchiseLeadCheckInput {
  nome_negocio?: string | null;
  business_details?: Record<string, unknown> | null;
}

export interface FranchiseLeadCheckResult {
  isFranchise: boolean;
  reason?: string;
}

export function isFranchiseLead(lead: FranchiseLeadCheckInput | null | undefined): FranchiseLeadCheckResult {
  if (!lead) return { isFranchise: false };
  const bd =
    lead.business_details && typeof lead.business_details === "object" && !Array.isArray(lead.business_details)
      ? lead.business_details
      : null;
  const enr =
    bd?.enrichment && typeof bd.enrichment === "object" && !Array.isArray(bd.enrichment)
      ? (bd.enrichment as Record<string, unknown>)
      : null;

  if (enr?.franchiseDetected === true || enr?.isFranchise === true) {
    return { isFranchise: true, reason: "franchise_enrichment_flag" };
  }

  const normalizedName = normalizeFranchiseText(String(lead.nome_negocio || ""));
  if (normalizedName) {
    for (const chain of KNOWN_NATIONAL_FRANCHISE_NAMES) {
      if (normalizedName.includes(chain)) {
        return { isFranchise: true, reason: `known_franchise:${chain}` };
      }
    }
  }

  return { isFranchise: false };
}

export interface MentorKanbanColumnSpec {
  status_key: string;
  label: string;
  color: string;
  order_index: number;
  is_terminal?: boolean;
}

export const MENTOR_KANBAN_PRESET: MentorKanbanColumnSpec[] = [
  { status_key: "novo", label: "Lead Captado", color: "#64748b", order_index: 0 },
  { status_key: "contatado", label: "1ª Msg Enviada", color: "#3b82f6", order_index: 1 },
  { status_key: "em_conversa", label: "Respondeu / Conversando", color: "#8b5cf6", order_index: 2 },
  { status_key: "previa_aceita", label: "Prévia Aceita", color: "#f59e0b", order_index: 3 },
  { status_key: "previa_enviada", label: "Prévia Enviada", color: "#06b6d4", order_index: 4 },
  { status_key: "negociacao_x1", label: "Negociação X1", color: "#ec4899", order_index: 5 },
  { status_key: "fechado", label: "Fechado", color: "#10b981", order_index: 6, is_terminal: true },
  { status_key: "perdido", label: "Perdido / Recusa", color: "#ef4444", order_index: 7, is_terminal: true },
];

export const SARAH_INSTAGRAM_FOLLOWUP_24H_TEMPLATE =
  "Oi {{empresa_curta}}! Só passando rapidinho antes de encerrar por aqui — faz sentido eu montar aquela prévia gratuita do site pra você conferir pelo WhatsApp?";

export const SARAH_INSTAGRAM_CHANNEL_INSTRUCTIONS = `REGRAS DE ATENDIMENTO NO INSTAGRAM DIRECT (SARAH v3):
1. A conversa começou no Instagram DM (o cliente já aceitou e respondeu — a janela oficial de 24h está aberta).
2. Escreva respostas curtas e naturais de DM (2–3 linhas, limite rígido de 950 caracteres).
3. TRANSCRIPTION-ONLY: se o cliente mandar áudio, você recebe a transcrição completa e deve responder SEMPRE em texto (nunca envie áudio no Instagram).
4. CONDUÇÃO FASE 1 SEM DUPLA FRICÇÃO: valide em 1 frase o trabalho no Instagram e oferte diretamente a prévia gratuita e sem compromisso do site para o cliente comparar no celular.
5. NUNCA negocie preços, planos ou prazos contratuais nesta etapa — o fechamento fica no X1 humano.
6. PONTE INSTAGRAM -> WHATSAPP: quando o cliente aceitar ver a prévia, convide-o para o WhatsApp (onde a prévia interativa/vídeo abre melhor) usando o link wa.me do nosso chip ou confirmando o WhatsApp dele; se ele preferir ficar pelo Instagram, conduza normalmente por aqui sem insistir.`;

export interface SarahInstagramChannelPresetOptions {
  bridgeToWhatsapp?: boolean;
  bridgeWhatsappPhone?: string | null;
  leadPhone?: string | null;
  maxChars?: number;
}

export function buildSarahInstagramChannelInstructions(
  opts?: SarahInstagramChannelPresetOptions,
): string {
  const maxChars = Math.max(200, Math.min(950, Number(opts?.maxChars) || 950));
  const lines: string[] = [
    `Atendimento via Instagram DM (limite máximo: ${maxChars} caracteres por mensagem, resposta sempre em texto).`,
    "Valide em 1 frase a presença atual no Instagram e oferte direto a prévia gratuita do site sem compromisso.",
    "Não negocie preços, planos ou prazos nesta etapa (fechamento no X1 humano).",
  ];

  if (opts?.bridgeToWhatsapp !== false) {
    const cleanWa = String(opts?.bridgeWhatsappPhone || "").replace(/\D/g, "");
    const cleanLead = String(opts?.leadPhone || "").replace(/\D/g, "");
    if (cleanWa.length >= 10) {
      const fullWa = cleanWa.startsWith("55") || cleanWa.length > 11 ? cleanWa : `55${cleanWa}`;
      lines.push(
        `Ao confirmar interesse na prévia, ofereça continuar pelo WhatsApp enviando https://wa.me/${fullWa}?text=${encodeURIComponent("Oi! Vim do Instagram sobre a prévia do site")} (ou peça o WhatsApp do lead se preferir).`,
      );
    } else if (cleanLead.length >= 10) {
      lines.push(
        `Ao confirmar interesse na prévia, pergunte se pode enviar a prévia interativa no WhatsApp ${cleanLead} ou em outro número direto.`,
      );
    } else {
      lines.push(
        "Ao confirmar interesse na prévia, peça o WhatsApp do lead para enviar a prévia interativa com vídeo (e se preferir ficar no Instagram, atenda normalmente).",
      );
    }
  }

  return lines.join("\n");
}
