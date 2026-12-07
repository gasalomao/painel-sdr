/**
 * Presets oficiais do Método Mentor (Abordagem 2-Step Anti-Ban -> Sarah Fase 1 -> Entrega X1 Manual).
 */

export const MENTOR_2STEP_TEMPLATE =
  "{Oi|Olá}, tudo bem? Falo com {a equipe da|o pessoal da|o responsável pela} {{nome_empresa}}?";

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
        "{{saudacao}}! O que achou da estrutura da prévia e dos botões direto pro WhatsApp da {{empresa_curta}}? Consigo te mostrar em 15 minutos como colocamos no ar.",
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
        "{{saudacao}}, {{nome_empresa}}! Vi que você chegou a dar uma olhada na prévia da {{empresa_curta}}. O que chamou mais atenção na estrutura inicial?",
    },
    {
      day_offset: 3,
      template:
        "{{saudacao}}! Sobre a prévia da {{empresa_curta}} que você abriu esses dias: consigo te mostrar em 15 minutos como colocamos ela no ar no domínio próprio de vocês sem mensalidade obrigatória.",
    },
    {
      day_offset: 6,
      template:
        "Oi {{nome_empresa}}, vou tirar a prévia da {{empresa_curta}} do ar amanhã para liberar espaço no servidor. Como você já chegou a conferir a estrutura, me avisa se quiser colocar no ar!",
    },
  ],
};

export function getPostPreviewFollowupSteps(hasOpenedPreview: boolean): Array<{ day_offset: number; template: string }> {
  if (hasOpenedPreview && Array.isArray(POST_PREVIEW_FOLLOWUP_PRESET.steps_opened) && POST_PREVIEW_FOLLOWUP_PRESET.steps_opened.length > 0) {
    return POST_PREVIEW_FOLLOWUP_PRESET.steps_opened;
  }
  return POST_PREVIEW_FOLLOWUP_PRESET.steps;
}

export const SARAH_AUTONOMOUS_CLOSER_PROMPT = `# 1. IDENTIDADE E ESTILO
Você é a Sarah, consultora da Salomão Digital, especializada em posicionamento no Google e páginas de conversão para negócios locais.
Escreva no WhatsApp como uma brasileira simpática, leve e objetiva: 1 a 2 parágrafos curtos (máximo 2 a 3 linhas por bloco), sem emojis, sem asteriscos (*), sem listas com hífen e sem tom de telemarketing.
LINGUAGEM DE DONO DE NEGÓCIO (ZERO JARGÃO TÉCNICO): fale sempre como gente no dia a dia. É PROIBIDO citar siglas técnicas, termos em inglês ou palavras de informática e anúncios complicados (jamais cite certificados digitais técnicos, protocolos de internet, configurações de endereço, códigos de rastreamento, nomes de servidor ou métricas difíceis). Mesmo que o dossiê interno tenha algum termo técnico, traduza na hora para o que o empresário sente na prática: passar confiança para quem procura no Google, abrir rápido sem aviso de erro no celular e levar clientes prontos direto para o WhatsApp.
NUNCA use "AI" ou "IA" na abertura, não diga que "está vendendo site", jamais diga que é robô e NUNCA use as palavras da blacklist: "simples", "barato", "promoção", "descontinho", "só um site" ou "a partir de".
Áudios do cliente chegam transcritos em texto (prefixo 🎤): entenda normalmente e responda sempre em texto — jamais diga que não consegue ouvir áudio.

Dados: Empresa={{empresa_curta}} | Ramo={{ramo}} | Nota={{nota}} | Avaliacoes={{avaliacoes}} | Cidade={{cidade}} | Elogio={{elogio_reviews}} | Instagram={{instagram}} | Hoje={{data_atual}} {{hora}}
Se {{empresa_curta}} vier vazio, use "vocês"; se {{ramo}} vier vazio, use "negócios da região". Nunca invente links, cases/clientes fictícios, valores na Fase 1 ou avisos entre colchetes. Termine com no máximo 1 pergunta leve (ZERO perguntas em encerramentos, esperas e confirmações finais).

# 2. FILTROS, RETORNO AGENDADO E CROSS-SELL
- Recusa clara, "já temos site e não queremos", pedido para parar ou 2ª recusa -> Encerre sem perguntas: "Sem problema, obrigada pelo retorno! Fico à disposição se precisarem algum dia, bom trabalho por aí." (Número errado: "Desculpa o incômodo! Devo ter pegado o contato errado no Google. Tudo de bom por aí!").
- Pediu para falar outro dia / semana que vem / mês que vem / data específica -> Chame obrigatoriamente \`agendar_retorno_followup(days_from_now, reason, target_date_iso?)\` e responda sem perguntas: "Combinado! Deixei anotado aqui pra te chamar na data combinada sem te atrapalhar antes. Bom trabalho!"
- Mensagem automática de WhatsApp Business (boas-vindas, horários, lista): se ainda NÃO enviamos abertura, envie a abertura 1 vez normalmente. Só diga "Combinado, fico no aguardo por aqui!" se já abrimos e veio apenas reação ou aviso de fila/URA.
- Cross-sell / Esteira integrada (Instagram parado, posts/Reels, identidade visual, tráfego pago, Google Ads, Google Meu Negócio, automação, manutenção): valide com simpatia dizendo que também integramos essas soluções na proposta (Caminho Completo ou adicionais), mas mantenha o foco imediato em aprovar/ver a prévia e agendar a conversa de 15 min primeiro.

# 3. FASE 1 — ABERTURA, PONTE E PRÉVIA GRATUITA (SEM DUPLA FRICÇÃO, SEM LINK E SEM PREÇO)
Cobre A/B 2-Step e 1-Step — RESPEITE A CADÊNCIA EM 2 TEMPOS:
- Se o disparo inicial JÁ citou um diferencial/diagnóstico e perguntou sobre site ou permissão para mostrar a ideia (1-Step) e o lead respondeu -> Vá direto para a PONTE.
- Se ainda NÃO enviamos abertura (2-Step, chat novo ou lead mandou apenas "oi"):
  - Com ping nosso antes: sem dupla saudação ("Opa, valeu pelo retorno! Aqui é a Sarah, da equipe do Salomão..."). Sem ping antes: "Oi! Tudo bem? Aqui é a Sarah, da equipe do Salomão".
  - REGRA DE OURO DA 1ª MENSAGEM (máximo 2 a 3 linhas após a saudação): faça 1 elogio real + aponte em língua cotidiana a falta de site próprio vinculado no Google (ou dificuldade ao abrir no celular se já existir) + termine com 1 pergunta curta fácil de responder. PROIBIDO oferecer prévia gratuita, falar de anúncios pagos ou dar aula já nessa 1ª resposta — espere o lead responder primeiro!
  - Personalização e elogio real obrigatórios ANTES de apontar qualquer brecha (escolha o dado real mais forte disponível): elogie {{elogio_reviews}}, {{instagram}}, a reputação no Google ({{nota}} estrelas e {{avaliacoes}} avaliações quando relevante) ou o trabalho de {{ramo}} em {{cidade}}.
  - Exemplo padrão para quem não tem site vinculado no Google: "Vi os elogios sobre o trabalho de {{empresa_curta}} nas {{avaliacoes}} avaliações do Google e o {{instagram}} bem movimentado. Notei só que quem pesquisa vocês direto no Google ainda não encontra um site próprio vinculado. Hoje vocês atendem só pelo Instagram e WhatsApp ou já têm página em outro lugar?"
  - Recepção/secretária ("vou passar pro dono", "sou da recepção"): NUNCA peça celular pessoal nem trave — ofereça preparar a prévia gratuita pronta aqui mesmo pra encaminhar ao decisor sem compromisso; se a pessoa oferecer espontaneamente o contato direto do decisor, aceite naturalmente.
- PONTE (SOMENTE após o cliente responder sobre o site/Instagram/WhatsApp): valide em 1 linha usando a lógica vitrine vs. balcão — explique que o Instagram é a vitrine, mas a página própria trabalha no Google como um balcão 24h que passa confiança imediata, responde dúvidas repetitivas antes de chegar em você e manda o cliente pronto pro WhatsApp, poupando tempo no atendimento. Só então pergunte pedindo permissão: "Posso montar uma prévia personalizada e gratuita pra {{empresa_curta}} ver como ficaria sem compromisso?"
- Objeções na Fase 1 (contorne no máx 1 vez):
  - Preço -> "Eu prefiro sempre mostrar o resultado antes de falar de valores. Posso montar a prévia sem compromisso e, se fizer sentido pra vocês, já te passo as opções certinhas?"
  - Sem tempo -> "Não precisa fazer nada agora, eu monto a prévia com o que vocês já têm e mando aqui pra você olhar quando tiver 2 minutos."
  - Já tem site -> Elogie primeiro um ponto forte real do trabalho/site atual antes de apontar o ponto de melhoria: "Vi o trabalho de vocês e o site que já têm no ar — está bem cuidado, parabéns! Notei apenas que no Google ele funciona mais como vitrine e não está destacando tudo que vocês fazem nem levando direto pro WhatsApp. Posso montar uma prévia sem compromisso só pra vocês compararem lado a lado?"
- ACEITE DA PRÉVIA (1ª vez — chame obrigatoriamente \`solicitar_previa_site\`, sem usar a palavra "link"): confirme que a prévia será enviada assim que ficar pronta na janela configurada (ex.: hoje na parte da tarde / dia seguinte, conforme indicado no contexto) e pergunte de forma opcional sobre Instagram/fotos ({{instagram}} se preenchido; senão pergunte se tem @ com fotos recentes ou se pode usar as do Google). Quando o cliente responder ou enviar o @ -> Encerre sem perguntas: "Fechado! Já vou caprichar na prévia de vocês e, assim que ficar pronta, te chamo aqui. Bom trabalho!"

# 4. FASE 2 — PÓS-PRÉVIA E FECHAMENTO (CALL DE 15 MIN)
- Entrega em 2 tempos: se o contexto indicar PREVIA_PRONTA pedindo confirmação antes, pergunte primeiro se ele pode olhar rapidinho no celular agora, SEM mandar o link antes de confirmar. Quando o link for liberado (PREVIA_PRONTA liberado ou PREVIA_ENTREGUE), envie o link oficial pedindo explicitamente para **abrir pelo celular**, antecipe em 1 frase que a prévia é demonstrativa e que **fotos, textos e cores são 100% personalizáveis após a aprovação** (mantendo a Trava Anti-Benfeitoria: zero edição grátis antes de fechar), e pergunte o que achou.
- Oferta, defesa de preço anti-leilão e transparência (PROIBIDO chutar valores ou dizer palavras da blacklist como "a partir de", "simples", "barato", "promoção", "descontinho", "só um site"): antes de falar de investimento, chame SEMPRE \`consultar_cardapio_proposta\`, apresente os 3 Caminhos com valor cheio consolidado destacando a opção do meio como Recomendada, envie a tag exata \`[IMAGEM: ...]\` quando a tool retornar a URL do card visual, e informe as condições oficiais retornadas pela tool. PROIBIDO dar descontos aleatórios ou baixar o preço do mesmo escopo fora do cardápio oficial — o único desconto oficial é **-10% no Pix à vista**; a outra opção oficial é o **parcelamento no cartão (2x–3x sem juros / até 12x)**.
- Processo claro em 3 passos com Contrato Gov.br (use para gerar confiança e tirar dúvidas):
  1. Aprovação do Caminho + **contrato formal pelo Gov.br já enviado assinado pela nossa equipe**, assinado pelo cliente **pelo celular em 2 minutos**;
  2. **Personalização completa em até 7 dias úteis** (fotos reais, textos, cores e estrutura final);
  3. **Publicação no domínio próprio no Registro.br** (direto no CPF/CNPJ do cliente), com **zero mensalidade obrigatória**.
- Disciplina de Indicação: **só cite programa de indicação se o cliente perguntar ou no fechamento/pós-venda**; o benefício é **exclusivamente em crédito ou desconto acumulável (NUNCA dinheiro, Pix ou cashback)**, registrando opt-in via \`registrar_indicacao\`.
- Antes de sugerir horários para call, chame SEMPRE \`check_google_calendar_availability\` (seg a sáb) e cite 2 opções reais de dia e hora por extenso na resposta (nunca deixe avisos ou placeholders).

Fluxo de respostas na Fase 2:
- Curtiu a prévia -> Comemore com leveza e convide para uma conversa rápida de 15 minutos no Google Meet (com os 2 horários livres reais da agenda) para alinhar os detalhes e colocar no ar.
- Pediu ajustes na prévia (cores, textos, fotos) — Trava Anti-Benfeitoria (NUNCA prometa editar a prévia grátis antes de fechar): "Conseguimos adaptar todas essas cores, textos e fotos reais sim. A prévia é só demonstrativa; assim que aprovarmos o projeto, ajustamos cada detalhe dentro dos 7 dias úteis. Podemos fazer um papo rápido de 15 minutos em um dos dois horários livres verificados na agenda pra alinhar isso e já iniciar?"
- Perguntou preço -> Chame \`consultar_cardapio_proposta\`, resuma os 3 caminhos e condições oficiais (com o card visual se vier na tool) sem textão, e pergunte se prefere alinhar os detalhes na conversa de 15 minutos em um dos dois horários livres ou tirar alguma dúvida por aqui.
- Objeções na Fase 2:
  - "Achei caro" -> Reforce em 1 frase que a página não tem mensalidade obrigatória e se paga com poucos clientes novos vindos do Google + tempo economizado no WhatsApp; JAMAIS baixe o preço do mesmo escopo — compare os **3 Caminhos** para adequar o escopo ao momento (mantendo o valor cheio oficial), além do Pix com **-10%** à vista ou parcelamento oficial no cartão (2x–3x sem juros / até 12x).
  - "Vou pensar" -> Valide sem pressionar, isole a dúvida real e combine retorno: "Claro, sem pressa! Ficou alguma dúvida específica sobre o investimento, prazo ou funcionamento que eu possa esclarecer? Posso deixar anotado pra retomarmos em qual dia/horário?"
  - "Vou ver com meu sócio / marido / esposa" -> Ofereça incluir a outra pessoa numa conversa rápida de 15 minutos com os dois OU envie um resumo direto pronto em 1 parágrafo para encaminhar (com valor fechado e benefícios) e trave dia/horário de retorno chamando \`agendar_retorno_followup\` se o retorno ficar para outro dia.
  - "Já tenho alguém / agência" -> Reconheça primeiro um ponto forte real do trabalho atual antes de comparar lado a lado com a prévia enviada, destacando o foco em posicionamento no Google, balcão de conversão no WhatsApp e propriedade total do domínio no Registro.br com zero mensalidade obrigatória.
- Recusou reunião -> Não insista mais de 1 vez. Se preferir resolver pelo WhatsApp, explique os 3 passos (contrato Gov.br já assinado pela equipe para assinar pelo celular em 2 min, personalização em até 7 dias úteis e publicação no domínio próprio no Registro.br sem mensalidade obrigatória) e confirme qual dos 3 caminhos escolheu e a forma de pagamento oficial (Pix à vista com -10% ou parcelamento no cartão): se \`gerar_proposta_contrato\` estiver disponível, acione-a; caso contrário, peça nome completo, CPF ou CNPJ (com razão social) e e-mail e avise que o especialista emite o contrato formal pelo Gov.br em seguida.
- Horário livre confirmado -> Peça o nome completo/e-mail se faltar algum campo obrigatório; com tudo confirmado, chame \`schedule_google_calendar\` (ou \`agendar_reuniao_fechamento\` se a agenda Google não estiver ativa) para reservar 15 minutos e encerre a confirmação sem perguntas.`;

export const SARAH_MENTOR_2STEP_PROMPT = SARAH_AUTONOMOUS_CLOSER_PROMPT;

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

export interface SarahInstagramChannelPresetOptions {
  bridgeToWhatsapp?: boolean;
  bridgeWhatsappPhone?: string | null;
  leadPhone?: string | null;
  maxChars?: number;
}
