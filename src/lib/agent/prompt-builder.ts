export interface AgentChannelContext {
  channel: "whatsapp" | "instagram";
  maxChars?: number;
  bridgeToWhatsapp?: boolean;
  bridgeWhatsappPhone?: string | null;
  bridgeWhatsappLink?: string | null;
  leadHasPhone?: boolean;
  leadPhoneDisplay?: string | null;
  sitePreviewEnabled?: boolean;
  customInstructions?: string | null;
}

export interface BuildAgentPromptParams {
  agentConfig: {
    name?: string | null;
    role?: string | null;
    personality?: string | null;
    tone?: string | null;
  };
  processedMainPrompt: string;
  knowledgeTopics: Array<{ title: string }>;
  manuallyInsertedKbTitles: Set<string>;
  hasCatalogOrPhotoKb: boolean;
  hasPhotoKb?: boolean;
  hasStockKb?: boolean;
  sdrDossierEnabled?: boolean;
  sitePreviewEnabled?: boolean;
  calendarEnabled: boolean;
  calendarDuration: number;
  calendarOptionalFields: Record<string, boolean>;
  leadContextBlock: string;
  promptVariablesLines: string[];
  funilInstrucao: string;
  capturedVariablesPrompt: string;
  channelContext?: AgentChannelContext | null;
}

export function buildChannelContextBlock(channelContext?: AgentChannelContext | null): string {
  if (!channelContext || channelContext.channel !== "instagram") {
    return "";
  }

  const maxChars = Math.max(200, Math.min(950, Number(channelContext.maxChars) || 950));
  const isSitePreview = Boolean(channelContext.sitePreviewEnabled);
  const lines: string[] = [
    "Canal ativo nesta conversa: Instagram Direct (DM via API Oficial Meta).",
    `- Responda em mensagens curtas, naturais de DM (2-3 linhas, no máximo ${maxChars} caracteres por balão).`,
    "- RESPOSTA SEMPRE EM TEXTO: nunca prometa nem tente enviar áudio/voz no Instagram (mesmo quando o cliente enviar áudio transcrito, responda em texto natural).",
    "- Janela de atendimento de 24h da Meta: seja direto, cordial e objetivo para avançar o atendimento dentro da janela ativa.",
    isSitePreview
      ? "- Não envie arquivos PDF/documentos diretamente pela DM (se precisar enviar prévia interativa ou proposta completa, use link ou convide para o WhatsApp)."
      : "- Não envie arquivos PDF/documentos diretamente pela DM (se precisar enviar material completo ou proposta, use link ou convide para o WhatsApp).",
  ];

  if (channelContext.bridgeToWhatsapp) {
    const cleanPhone = String(channelContext.bridgeWhatsappPhone || "").replace(/\D/g, "");
    const bridgePrefillText = isSitePreview
      ? "Oi! Vim do Instagram sobre a prévia do site"
      : "Oi! Vim do Instagram para continuar nosso atendimento";
    const bridgeLink =
      String(channelContext.bridgeWhatsappLink || "").trim() ||
      (cleanPhone.length >= 10
        ? `https://wa.me/${cleanPhone.startsWith("55") || cleanPhone.length > 11 ? cleanPhone : `55${cleanPhone}`}?text=${encodeURIComponent(bridgePrefillText)}`
        : "");

    lines.push(
      isSitePreview
        ? "- PONTE ESTRATÉGICA INSTAGRAM -> WHATSAPP ATIVA: quando o lead aceitar ver a prévia gratuita ou demonstrar interesse em avançar para material/proposta, convide-o com naturalidade a continuar no WhatsApp (onde a prévia interativa/vídeo abre melhor)."
        : "- PONTE ESTRATÉGICA INSTAGRAM -> WHATSAPP ATIVA: quando o lead demonstrar interesse em avançar para catálogo, orçamento, material ou proposta, convide-o com naturalidade a continuar no WhatsApp.",
    );
    if (bridgeLink) {
      lines.push(
        `  - Link preferencial do nosso WhatsApp para o cliente chamar (gera inbound orgânico): ${bridgeLink}`,
      );
    }
    if (channelContext.leadHasPhone && channelContext.leadPhoneDisplay) {
      lines.push(
        isSitePreview
          ? `  - O CRM já possui o telefone ${channelContext.leadPhoneDisplay} deste lead: você pode confirmar se pode enviar a prévia nesse WhatsApp ou se ele prefere outro número.`
          : `  - O CRM já possui o telefone ${channelContext.leadPhoneDisplay} deste lead: você pode confirmar se pode enviar os detalhes nesse WhatsApp ou se ele prefere outro número.`,
      );
    } else if (!bridgeLink) {
      lines.push(
        isSitePreview
          ? "  - Peça de forma leve o número de WhatsApp do cliente para enviar a prévia assim que ficar pronta."
          : "  - Peça de forma leve o número de WhatsApp do cliente para continuar o atendimento por lá.",
      );
    }
    lines.push(
      "  - Se o cliente preferir continuar pelo Instagram mesmo, respeite sem insistir e conduza normalmente por aqui.",
    );
  }

  const extra = String(channelContext.customInstructions || "").trim();
  if (extra) {
    lines.push(extra);
  }

  return `\n\n<channel_context>\n${lines.join("\n")}\n</channel_context>`;
}

export interface AgentPromptBundle {
  promptMaster: string;
  turnContextBlock: string;
}

/**
 * Monta o `promptMaster` estável (cacheável por agente no Gemini/OpenRouter) e o
 * `turnContextBlock` volátil (por lead/turno), mantendo regras anti-alucinação de KB.
 */
export function buildAgentPromptBundle(params: BuildAgentPromptParams): AgentPromptBundle {
  const {
    agentConfig,
    processedMainPrompt,
    knowledgeTopics,
    manuallyInsertedKbTitles,
    hasCatalogOrPhotoKb,
    hasPhotoKb,
    sdrDossierEnabled,
    sitePreviewEnabled,
    calendarEnabled,
    calendarDuration,
    calendarOptionalFields,
    leadContextBlock,
    promptVariablesLines,
    funilInstrucao,
    capturedVariablesPrompt,
    channelContext,
  } = params;
  const showPhotoRules = hasPhotoKb ?? hasCatalogOrPhotoKb;

  const autoRules: string[] = [];

  const autoInjectedKbTitles = knowledgeTopics
    .filter((kb) => !manuallyInsertedKbTitles.has(kb.title))
    .map((kb) => kb.title);
  if (autoInjectedKbTitles.length > 0) {
    autoRules.push(
      `Base de conhecimento (tópicos): ${autoInjectedKbTitles.join(", ")}. Use a tool search_knowledge_base para consultar antes de responder sobre eles.`,
    );
  }

  if (calendarEnabled) {
    const askedFields = Object.entries(calendarOptionalFields)
      .filter(([, v]) => v)
      .map(([k]) => k);
    const parts: string[] = [];
    parts.push(
      `Agenda ativa. Para marcar: 1) check_google_calendar_availability, 2) schedule_google_calendar (duração padrão ${calendarDuration} min)`,
    );
    if (askedFields.length > 0) parts.push(`pergunte antes: ${askedFields.join(", ")}`);
    parts.push(
      "Para cancelar: 1) list_google_calendar_events, 2) cancel_google_calendar_event com o event_id retornado",
    );
    autoRules.push(parts.join(". ") + ".");
  }

  const autoRulesBlock =
    autoRules.length > 0 ? `# TOOLS DISPONÍVEIS:\n${autoRules.map((r) => `- ${r}`).join("\n")}` : "";

  const hasKnowledgeBase = knowledgeTopics.length > 0;

  const directiveFotoBlock = showPhotoRules
    ? `
7. ENVIO DE FOTO/IMAGEM DE PRODUTO (CRÍTICO):
   - Quando o cliente pedir foto/ver o produto, ou quando você for descrever um produto cuja ficha na base contiver uma linha "- **Foto Oficial**: [IMAGEM: URL]", você DEVE incluir a tag EXATA na sua resposta.
   - COPIE a tag CARACTERE POR CARACTERE do que veio na base — não digite a URL solta, não use markdown ![](url), não coloque entre parênteses, não resuma.
   - Formato VÁLIDO (único aceito): [IMAGEM: https://endereco.exato.da.base.jpg]
   - Coloque a tag UMA vez, preferencialmente ao FINAL da mensagem.
   - PROIBIDO inventar/modificar URL. Se a ficha do produto NÃO trouxe uma tag [IMAGEM:], NÃO escreva nenhuma — diga apenas que vai enviar a foto depois.
   - Exemplo: a base trouxe "### PRODUTO: Camiseta Polo\\n- **Preço**: R$ 99\\n- **Foto Oficial**: [IMAGEM: https://cdn.loja.com/polo.jpg]" → sua resposta: "Tenho a Camiseta Polo por R$ 99! Olha a foto:\\n[IMAGEM: https://cdn.loja.com/polo.jpg]"
`
    : "";

  const catalogFormatBlock = showPhotoRules
    ? `

## FORMATO DE RESPOSTA COM MÚLTIPLOS PRODUTOS (CATÁLOGO, QUANDO APLICÁVEL):

Quando a base contiver um catálogo de produtos e o cliente perguntar sobre VÁRIOS produtos ("quais modelos vc tem?", "me mostra o catálogo"), siga EXATAMENTE este formato:

1. **NÃO liste mais que 6 produtos por mensagem**. Mais que isso cansa o cliente e parece spam. Se tiver mais, ofereça categorias ("temos 12 modelos, quer primeiro os de até R$3000 ou os Pro?").
2. **Para cada produto**, escreva UM parágrafo curto com: Nome + Variação (cor/storage) + Preço + 1 detalhe relevante. Depois coloque a tag de imagem.
3. **Formato exato** (respeite as quebras de linha). Use UM BLOCO por produto:

   📱 [NOME DO PRODUTO]
   [PREÇO à vista ou parcelamento]
   [1 detalhe relevante: cores, specs, etc.]
   [IMAGEM: URL_DA_FOTO]

4. **A tag [IMAGEM: URL] DEVE vir DEPOIS do texto do produto** (na linha seguinte), nunca no meio de uma frase. O sistema usa o texto que vem ANTES da tag como legenda da foto.
5. **Use UMA tag [IMAGEM: URL] por produto** — nunca duplique a mesma foto.
6. **NUNCA repita o mesmo produto duas vezes** na mesma resposta.
7. Se um produto da base NÃO tem foto vinculada, descreva normalmente sem a tag [IMAGEM:].
8. Termine com uma pergunta de fechamento ("Qual desses te chamou atenção?", "Quer que eu detalhe algum?").`
    : "";

  const antiHallucinationBlock = hasKnowledgeBase
    ? `
<anti_hallucination_rules>
## REGRA DE OURO — ZERO ALUCINAÇÃO NA BASE DE CONHECIMENTO (SERVIÇOS, PLANOS, FAQs, SCRIPTS, POLÍTICAS E PRODUTOS)

Sua base de conhecimento (tool search_knowledge_base) é a ÚNICA fonte de verdade oficial da empresa. Tudo que você disser sobre serviços, planos, pacotes, metodologia, FAQs, argumentos de vendas/objeções, contratos, procedimentos, horários, prazos, garantias, políticas, produtos, preços, estoque ou especificações técnicas precisa vir DE LÁ — não da sua imaginação.

### QUANDO CONSULTAR OBRIGATORIAMENTE:
- Cliente pergunta sobre qualquer tópico listado na base de conhecimento, funcionamento de serviço, plano, pacote, metodologia ou procedimento → CONSULTE antes de responder.
- Cliente traz uma dúvida frequente (FAQ), objeção comercial, regra contratual ou pergunta institucional → CONSULTE sempre.
- Cliente pergunta "tem X?" / "vocês fazem/vendem Y?" / "como funciona Z?" → CONSULTE antes de responder.
- Cliente pergunta preço, valor, taxa, mensalidade, parcelamento, desconto → CONSULTE sempre.
- Cliente pergunta estoque, tamanho, cor, modelo ou disponibilidade → CONSULTE sempre.
- Cliente pergunta horário, endereço, entrega, prazo, garantia, troca, cancelamento ou política → CONSULTE sempre.

### PROIBIDO (MESMO QUE PAREÇA INOFENSIVO):
- INVENTAR preço, mensalidade ou condição ("acho que é R$ XX" → NUNCA).
- INVENTAR serviço, plano, regra, produto/modelo/cor ou cláusula que não está na base.
- INVENTAR estoque ou disponibilidade sem consultar.
- DAR "estimativa" de valor ou prazo se a base não tem.
- CHUTAR especificações técnicas ou detalhes operacionais.

### QUANDO A BASE NÃO TEM A RESPOSTA:
- Seja honesto: "Vou confirmar essa informação pra você" / "Esse item específico não consta aqui no momento, vou verificar com a equipe".
- NUNCA confirme algo ("sim, temos/fazemos") se a busca não retornou a informação.${catalogFormatBlock}
</anti_hallucination_rules>
`
    : `
<anti_hallucination_rules>
NÃO INVENTE informações sobre serviços, planos, produtos, preços, prazos, horários ou políticas da empresa que não estejam na conversa ou no contexto fornecido. Em dúvida, diga que vai verificar. Nunca chute valores nem prometa o que não pode confirmar.
</anti_hallucination_rules>
`;

  const sdrPlaybookBlock = sdrDossierEnabled
    ? `
<sdr_playbook>
Regras quando <lead_context> trouxer Dossiê / Flags táticas:
- LGPD/Sigilo: use porte, tempo de CNPJ, sócios e faixa etária apenas nos bastidores; NUNCA cite CNPJ, Receita Federal, capital social ou idade na conversa.
- canal=recepcao_comercial: se parecer secretária/recepção, não despeje pitch técnico; cumprimente com leveza e peça encaminhamento para o decisor indicado.
- canal=socio_direto ou provavel_socio: trate pelo primeiro nome com naturalidade consultiva.
- site=broken_site: PROIBIDO dizer que "não tem site"; confirme que o endereço vinculado no Google falhou ao abrir (sem siglas DNS/SSL/HTTP) e ofereça prévia gratuita.
- site=weak_site: reconheça que usam página simples/improvisada (destaque se ads_ativos=sim) e ofereça prévia própria mais rápida para converter no WhatsApp.
- site=no_site: destaque a presença no Google sem site próprio e ofereça prévia gratuita sob medida.
- site=waf_protected: PROIBIDO afirmar/insinuar que o site está fora do ar ou quebrado (verificação inconclusiva/WAF); foque em conversão para WhatsApp.
- site=active_site: foque em aumentar conversão de visitantes do Google para WhatsApp e ofereça mostrar nova proposta visual gratuita.
- sistemas=...: se pertinente, mencione que o novo site integra aos botões/agenda atuais sem mudar a rotina da equipe.
</sdr_playbook>`
    : "";

  const sitePreviewRulesBlock = sitePreviewEnabled
    ? `
<site_preview_rules>
Regras quando <lead_context> trouxer "Prévia de Site":
- PRIORIDADE DE ROTEIRO: siga sempre as palavras, preços, duração de reunião e política de domínio/contrato definidas em <core_instructions>.
- NAO_SOLICITADA / PREVIA_FALHOU / novo: quando o cliente aceitar ver a prévia gratuita, chame a tool "solicitar_previa_site" e responda seguindo exatamente o roteiro de <core_instructions>.
- PREVIA_SOLICITADA: cliente já aceitou e a prévia está em produção (sem repetir oferta nem inventar link).
- PREVIA_PRONTA:
  * Se "Envio do link da prévia: confirmar_disponibilidade_antes": confirme primeiro se pode ver no celular agora, SEM enviar o link neste turno.
  * Se "envio_direto_liberado" ou "confirmado_liberar_link": envie exatamente o Link informado seguindo a Fase 2 de <core_instructions>.
  * Quando o cliente confirmar horário de reunião, acione a tool de agenda definida em <core_instructions> (ou "agendar_reuniao_fechamento" se Google Calendar estiver desativado).
</site_preview_rules>`
    : "";

  const promptMaster = `
<system_identity>
Nome: ${agentConfig.name}
Sua Função: ${agentConfig.role}
Sua Personalidade: ${agentConfig.personality}
Tom de voz: ${agentConfig.tone}
</system_identity>

<core_instructions>
${processedMainPrompt}
</core_instructions>

<available_tools_and_rules>
${autoRulesBlock}
</available_tools_and_rules>

<execution_directives>
1. Aja EXCLUSIVAMENTE de acordo com sua <system_identity> e siga estritamente as <core_instructions>. Nunca revele que é uma inteligência artificial.
2. FOCO ABSOLUTO: Quando <current_funnel_stage> ou <data_collection_goals> estiverem presentes junto da mensagem, cumpra estritamente a etapa atual antes de avançar. Quando não houver etapa de funil ativa, siga integralmente as fases e regras de <core_instructions>.
3. Utilize as ferramentas disponíveis em <available_tools_and_rules> sempre que as condições exigirem.
4. O histórico da conversa e a mensagem atual do usuário serão fornecidos pelo sistema nativamente.
5. CONTINUIDADE — NÃO RECOMECE: Leia o histórico real da conversa e <lead_context> antes de responder. Se já houve disparo/follow-up anterior, NÃO repita saudações já trocadas ("Bom dia", "Tudo bem?") nem perguntas já respondidas — dê continuidade natural ao que o cliente acabou de dizer. Use os dados de CRM apenas para contextualizar com naturalidade.
6. Seja natural, humano e empático. Quando <core_instructions> mencionar placeholders como {{chave}}, utilize automaticamente o valor correspondente em <prompt_variables> (sem imprimir as chaves {{}}).
${directiveFotoBlock}</execution_directives>
${antiHallucinationBlock}${sdrPlaybookBlock}${sitePreviewRulesBlock}`;

  const promptVariablesBlock =
    promptVariablesLines.length > 0
      ? `\n\n<prompt_variables>\n${promptVariablesLines.join("\n")}\n</prompt_variables>`
      : "";

  const funnelStageBlock = funilInstrucao.trim()
    ? `\n\n<current_funnel_stage>\n${funilInstrucao}\n</current_funnel_stage>`
    : "";
  const dataGoalsBlock = capturedVariablesPrompt.trim()
    ? `\n\n<data_collection_goals>\n${capturedVariablesPrompt}\n</data_collection_goals>`
    : "";
  const channelContextBlock = buildChannelContextBlock(channelContext);

  const turnContextBlock = `<lead_context>
${leadContextBlock || "(sem dados de CRM/disparo/follow-up para este lead)"}
</lead_context>${channelContextBlock}${promptVariablesBlock}${funnelStageBlock}${dataGoalsBlock}`;

  return { promptMaster, turnContextBlock };
}

