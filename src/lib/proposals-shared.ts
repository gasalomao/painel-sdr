import { BRAND } from "@/lib/brand";
import { maskAddress, maskCnpj, maskCpf, maskEmail, maskJid } from "@/lib/pii";

export const CRM_SERVICE_TAG_OPTIONS = [
  { key: "site", label: "Site" },
  { key: "trafego_pago", label: "Tráfego Pago" },
  { key: "instagram_social", label: "Instagram / Social" },
  { key: "google_meu_negocio", label: "Google Meu Negócio" },
  { key: "manutencao_mensal", label: "Manutenção Mensal" },
] as const;

export type CrmServiceTagKey = (typeof CRM_SERVICE_TAG_OPTIONS)[number]["key"];

const SERVICE_TAG_BY_ALIAS: Record<string, CrmServiceTagKey> = {
  site: "site",
  website: "site",
  "site sob medida": "site",
  trafego_pago: "trafego_pago",
  "trafego pago": "trafego_pago",
  "tráfego pago": "trafego_pago",
  ads: "trafego_pago",
  instagram_social: "instagram_social",
  "instagram / social": "instagram_social",
  instagram: "instagram_social",
  "social media": "instagram_social",
  google_meu_negocio: "google_meu_negocio",
  "google meu negocio": "google_meu_negocio",
  "google meu negócio": "google_meu_negocio",
  gmn: "google_meu_negocio",
  manutencao_mensal: "manutencao_mensal",
  "manutencao mensal": "manutencao_mensal",
  "manutenção mensal": "manutencao_mensal",
  manutencao: "manutencao_mensal",
};

export function normalizeServiceInterestTags(raw: unknown): CrmServiceTagKey[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<CrmServiceTagKey>();
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const key = SERVICE_TAG_BY_ALIAS[item.trim().toLowerCase()];
    if (key) seen.add(key);
  }
  return Array.from(seen);
}

export function getServiceTagLabel(key: CrmServiceTagKey): string {
  const found = CRM_SERVICE_TAG_OPTIONS.find((item) => item.key === key);
  return found ? found.label : key;
}

export interface LeadReferralInfo {
  indicatedByName: string | null;
  indicatedByLeadId: string | null;
  creditPercent: number;
  discountPercent: number;
  notes: string | null;
}

export function normalizeLeadReferral(raw: unknown): LeadReferralInfo | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    if (typeof raw === "string" && raw.trim()) {
      return {
        indicatedByName: raw.trim().slice(0, 140),
        indicatedByLeadId: null,
        creditPercent: 20,
        discountPercent: 10,
        notes: null,
      };
    }
    return null;
  }
  const obj = raw as Record<string, unknown>;
  const nameRaw =
    typeof obj.indicatedByName === "string"
      ? obj.indicatedByName
      : typeof obj.indicado_por === "string"
        ? obj.indicado_por
        : typeof obj.nome === "string"
          ? obj.nome
          : "";
  const leadIdRaw =
    obj.indicatedByLeadId !== undefined && obj.indicatedByLeadId !== null
      ? String(obj.indicatedByLeadId).trim()
      : obj.indicado_por_lead_id !== undefined && obj.indicado_por_lead_id !== null
        ? String(obj.indicado_por_lead_id).trim()
        : "";
  const notesRaw =
    typeof obj.notes === "string"
      ? obj.notes
      : typeof obj.observacao === "string"
        ? obj.observacao
        : "";

  const indicatedByName = nameRaw.trim().slice(0, 140) || null;
  const indicatedByLeadId = leadIdRaw.slice(0, 64) || null;
  const notes = notesRaw.trim().slice(0, 400) || null;

  if (!indicatedByName && !indicatedByLeadId && !notes) {
    return null;
  }

  const creditNum = Number(obj.creditPercent ?? obj.credito_percentual ?? 20);
  const discountNum = Number(obj.discountPercent ?? obj.desconto_percentual ?? 10);

  return {
    indicatedByName,
    indicatedByLeadId,
    creditPercent: Number.isFinite(creditNum) ? clampNumber(creditNum, 0, 100) : 20,
    discountPercent: Number.isFinite(discountNum) ? clampNumber(discountNum, 0, 100) : 10,
    notes,
  };
}

export type ProposalAddonBillingCycle = "monthly" | "one_time" | "credit";

export interface ProposalAddonItem {
  id: string;
  serviceTag?: CrmServiceTagKey;
  title: string;
  description: string;
  price: number;
  billingCycle: ProposalAddonBillingCycle;
  selected: boolean;
}

export type ProposalPlanChoice = "option_a" | "option_b";
export type ProposalPaymentMode = "pix" | "split_50_50" | "installments";
export type ProposalStatus = "draft" | "sent" | "approved";

export interface ProposalTier {
  id: string;
  name: string;
  badge?: string;
  isRecommended?: boolean;
  fullPriceBrl: number;
  summary: string;
  highlights: string[];
}

export interface ProposalStudioTemplate {
  studioName: string;
  specialistName: string;
  studioWhatsapp: string;
  studioDocument: string;
  studioCity: string;
  pixKey: string;
  paymentLinkUrl: string;
  optionATitle: string;
  optionADescription: string;
  siteBasePrice: number;
  pixDiscountPercent: number;
  interestFreeInstallments: number;
  maxInstallments: number;
  maxInstallmentMonthlyRatePercent: number;
  splitEntryPercent: number;
  contractDeliveryBusinessDays: number;
  typicalDeliveryRange: string;
  domainOwnershipNote: string;
  optionAIncludes: string[];
  optionBTitle: string;
  optionBDescription: string;
  maintenanceMonthlyPrice: number;
  maintenanceMonthlyRevisionsLimit: number;
  maintenanceScopeItems: string[];
  addons: ProposalAddonItem[];
  selectedAddonIds?: string[];
  tiers?: ProposalTier[];
  visualMenuImageUrl?: string | null;
  referralReferrerCreditPercent: number;
  referralReferredDiscountPercent: number;
  adjustmentsPolicyNote: string;
  validityDays: number;
  contractTemplate: string;
  whatsappMessageTemplate: string;
}

export interface ProposalClientInfo {
  leadId?: string | number | null;
  remoteJid?: string | null;
  contactName: string;
  companyName: string;
  document: string;
  phone: string;
  email: string;
  address: string;
  niche: string;
}

export interface ProposalPricingSummary {
  siteBasePrice: number;
  oneTimeAddonsTotal: number;
  oneTimeSubtotal: number;
  referralDiscountApplied: boolean;
  referralDiscountPercent: number;
  referralDiscountAmount: number;
  oneTimeTotal: number;
  pixDiscountPercent: number;
  pixDiscountAmount: number;
  pixCashTotal: number;
  splitEntryPercent: number;
  splitEntryAmount: number;
  splitDeliveryAmount: number;
  interestFreeInstallments: number;
  interestFreeInstallmentValue: number;
  maxInstallments: number;
  maxInstallmentMonthlyRatePercent: number;
  maxInstallmentValue: number;
  maxInstallmentsTotal: number;
  includeMaintenance: boolean;
  maintenanceMonthlyPrice: number;
  monthlyAddonsTotal: number;
  totalMonthlyRecurring: number;
  optionBFirstMonthTotal: number;
}

export interface ProposalDocument {
  token: string;
  clientId: string;
  leadId: string | null;
  remoteJid: string | null;
  status: ProposalStatus;
  selectedPlan: ProposalPlanChoice;
  paymentMode: ProposalPaymentMode;
  applyReferralDiscount: boolean;
  referredByName: string | null;
  clientInfo: ProposalClientInfo;
  template: ProposalStudioTemplate;
  pricing: ProposalPricingSummary;
  contractText: string;
  whatsappCopy: string;
  createdAt: string;
  updatedAt: string;
  expiresAt: string;
}

export interface ProposalIndexEntry {
  token: string;
  leadId: string | null;
  remoteJid: string | null;
  companyName: string;
  contactName: string;
  selectedPlan: ProposalPlanChoice;
  oneTimeTotal: number;
  pixCashTotal: number;
  totalMonthlyRecurring: number;
  status: ProposalStatus;
  updatedAt: string;
}

export interface PublicProposalSecurity {
  requiresVerification: boolean;
  contractUnlocked: boolean;
  verificationFailed?: boolean;
}

export interface PublicProposalView {
  token: string;
  status: ProposalStatus;
  expired?: boolean;
  selectedPlan: ProposalPlanChoice;
  paymentMode: ProposalPaymentMode;
  applyReferralDiscount: boolean;
  referredByName: string | null;
  clientInfo: {
    contactName: string;
    companyName: string;
    niche: string;
    document?: string;
    phone?: string;
    email?: string;
    address?: string;
  };
  security?: PublicProposalSecurity;
  studio: {
    studioName: string;
    specialistName: string;
    studioWhatsapp: string;
    studioDocument: string;
    studioCity: string;
    pixKey: string;
    paymentLinkUrl: string;
  };
  offer: {
    optionATitle: string;
    optionADescription: string;
    optionAIncludes: string[];
    optionBTitle: string;
    optionBDescription: string;
    maintenanceMonthlyPrice: number;
    maintenanceMonthlyRevisionsLimit: number;
    maintenanceScopeItems: string[];
    contractDeliveryBusinessDays: number;
    typicalDeliveryRange: string;
    domainOwnershipNote: string;
    adjustmentsPolicyNote: string;
    referralReferrerCreditPercent: number;
    referralReferredDiscountPercent: number;
    addons: ProposalAddonItem[];
    selectedAddonIds?: string[];
    tiers?: ProposalTier[];
    visualMenuImageUrl?: string | null;
  };
  pricing: ProposalPricingSummary;
  contractText: string;
  createdAt: string;
  updatedAt: string;
  expiresAt: string;
}

export const PROPOSAL_TOKEN_REGEX = /^[A-Za-z0-9_-]{12,64}$/;

export const DEFAULT_CONTRACT_TEMPLATE = `CONTRATO DE PRESTAÇÃO DE SERVIÇOS DIGITAIS E DESENVOLVIMENTO DE WEBSITE

1. IDENTIFICAÇÃO DAS PARTES
CONTRATANTE: {{contratante_empresa}}, representada por {{contratante_nome}}, inscrita no CPF/CNPJ sob o nº {{contratante_documento}}, telefone {{contratante_telefone}}, e-mail {{contratante_email}}, localizada em {{contratante_endereco}}.
CONTRATADA: {{contratada_nome}}, representada por {{contratada_responsavel}}, inscrita no CPF/CNPJ sob o nº {{contratada_documento}}, com sede em {{contratada_cidade}}.

2. OBJETO E ESCOPO DO SERVIÇO
2.1. A CONTRATADA compromete-se a desenvolver e publicar o website sob medida para a CONTRATANTE, incluindo:
{{escopo_resumo}}
{{addons_clausula}}

3. INVESTIMENTO E CONDIÇÕES DE PAGAMENTO
3.1. Valor base do projeto (entrega única): {{valor_base}}.
3.2. Condição selecionada nesta proposta: {{condicao_pagamento_escolhida}}.
3.3. Alternativas comerciais disponíveis para aprovação:
- Pagamento à vista via Pix ({{desconto_pix}}% de desconto): {{valor_pix}}.
- Pagamento fracionado ({{percentual_entrada}}% no ato + {{percentual_entrega}}% na entrega): {{valor_entrada_50}} na assinatura e {{valor_entrega_50}} na aprovação final.
- Parcelamento no cartão: {{parcelas_sem_juros}}x de {{valor_parcela_sem_juros}} sem juros (ou em até {{parcelas_max}}x de {{valor_parcela_max}} com taxa da operadora).
3.4. Dados para pagamento: {{dados_pagamento}}.
{{manutencao_clausula}}

4. PRAZO DE ENTREGA
4.1. O prazo formal de entrega em contrato é de até {{prazo_dias_uteis}} dias úteis contados após a assinatura deste instrumento, confirmação do pagamento inicial e envio dos materiais básicos (logotipo, fotos e informações comerciais), com previsão prática de agilidade de {{prazo_agilidade}}.

5. PROPRIEDADE DO DOMÍNIO E TRANSPARÊNCIA
5.1. {{dominio_clausula}}
5.2. Após a quitação integral do projeto, a CONTRATANTE detém 100% de titularidade sobre seu domínio próprio e conteúdo fornecido, sem retenção ou mensalidade obrigatória para manter o direito sobre a marca.

6. POLÍTICA DE AJUSTES E ALTERAÇÕES
6.1. {{alteracoes_clausula}}

7. ASSINATURA DIGITAL COM VALIDADE JURÍDICA (GOV.BR)
7.1. As partes reconhecem a plena validade jurídica deste contrato assinado eletronicamente por meio do Assinador Eletrônico do Governo Federal (assinador.iti.br — conta Gov.br Prata ou Ouro), nos termos da Lei nº 14.063/2020 e da Medida Provisória nº 2.200-2/2001.
7.2. Para assinar gratuitamente: baixe este documento em PDF, acesse https://assinador.iti.br com sua conta Gov.br, selecione o PDF, posicione sua assinatura e devolva o arquivo assinado pelo WhatsApp.

Emitido em {{data_emissao}} — {{contratada_cidade}}.

_________________________________________________
CONTRATANTE: {{contratante_nome}} ({{contratante_empresa}})

_________________________________________________
CONTRATADA: {{contratada_responsavel}} ({{contratada_nome}})`;

export const DEFAULT_GENERIC_CONTRACT_TEMPLATE = `CONTRATO DE PRESTAÇÃO DE SERVIÇOS

1. IDENTIFICAÇÃO DAS PARTES
CONTRATANTE: {{contratante_empresa}}, representada por {{contratante_nome}}, inscrita no CPF/CNPJ sob o nº {{contratante_documento}}, telefone {{contratante_telefone}}, e-mail {{contratante_email}}, localizada em {{contratante_endereco}}.
CONTRATADA: {{contratada_nome}}, representada por {{contratada_responsavel}}, inscrita no CPF/CNPJ sob o nº {{contratada_documento}}, com sede em {{contratada_cidade}}.

2. OBJETO E ESCOPO DO SERVIÇO
2.1. A CONTRATADA compromete-se a entregar o escopo acordado para a CONTRATANTE, incluindo:
{{escopo_resumo}}
{{addons_clausula}}

3. INVESTIMENTO E CONDIÇÕES DE PAGAMENTO
3.1. Valor base da contratação: {{valor_base}}.
3.2. Condição selecionada nesta proposta: {{condicao_pagamento_escolhida}}.
3.3. Dados para pagamento: {{dados_pagamento}}.
{{manutencao_clausula}}

4. PRAZO DE ENTREGA
4.1. Prazo estimado de entrega: até {{prazo_dias_uteis}} dias úteis após confirmação da contratação e envio das informações necessárias.

5. ASSINATURA DIGITAL COM VALIDADE JURÍDICA (GOV.BR)
5.1. As partes reconhecem a validade jurídica deste documento assinado eletronicamente nos termos da Lei nº 14.063/2020.

Emitido em {{data_emissao}} — {{contratada_cidade}}.

_________________________________________________
CONTRATANTE: {{contratante_nome}} ({{contratante_empresa}})

_________________________________________________
CONTRATADA: {{contratada_responsavel}} ({{contratada_nome}})`;

export interface CreateDefaultProposalTemplateOptions {
  studioName?: string;
  isGenericTenant?: boolean;
  siteBasePrice?: number;
}

const STARTING_FROM_REGEX = /\ba\s+partir\s+de\b/i;
const STARTING_FROM_GLOBAL_REGEX = /\ba\s+partir\s+de\s*(?:r\$\s*)?/gi;

export const CONSOLIDATED_PRICING_ERROR_MESSAGE =
  'Valor comercial inválido: utilize sempre o valor cheio consolidado exato, nunca "a partir de".';

export function containsStartingFromPhrase(text: string | null | undefined): boolean {
  if (typeof text !== "string" || !text.trim()) return false;
  return STARTING_FROM_REGEX.test(text);
}

export function stripStartingFromPhrase(text: string): string {
  if (!text) return "";
  return text.replace(STARTING_FROM_GLOBAL_REGEX, "").replace(/\s{2,}/g, " ").trim();
}

export function assertConsolidatedTierPricing(tiers: unknown): ProposalTier[] {
  if (!Array.isArray(tiers) || tiers.length === 0) {
    throw new Error("Informe os 3 Caminhos comerciais com valor cheio consolidado.");
  }

  const validated: ProposalTier[] = [];
  for (let i = 0; i < tiers.length; i++) {
    const item = tiers[i];
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new Error(`Caminho #${i + 1} inválido.`);
    }
    const obj = item as Record<string, unknown>;
    const name = typeof obj.name === "string" ? obj.name.trim() : "";
    const badge = typeof obj.badge === "string" ? obj.badge.trim() : undefined;
    const summary = typeof obj.summary === "string" ? obj.summary.trim() : "";
    const highlights = Array.isArray(obj.highlights)
      ? obj.highlights.filter((h): h is string => typeof h === "string").map((h) => h.trim())
      : [];

    if (
      containsStartingFromPhrase(name) ||
      containsStartingFromPhrase(badge) ||
      containsStartingFromPhrase(summary) ||
      highlights.some((h) => containsStartingFromPhrase(h))
    ) {
      throw new Error(CONSOLIDATED_PRICING_ERROR_MESSAGE);
    }

    const price = Number(obj.fullPriceBrl);
    if (!Number.isFinite(price) || price < 0) {
      throw new Error(
        `Preço inválido no caminho "${name || i + 1}": informe um valor cheio consolidado numérico não negativo.`,
      );
    }

    validated.push({
      id: typeof obj.id === "string" && obj.id.trim() ? obj.id.trim().slice(0, 64) : `tier_${i + 1}`,
      name: name || `Caminho ${i + 1}`,
      ...(badge ? { badge: badge.slice(0, 48) } : {}),
      isRecommended: Boolean(obj.isRecommended),
      fullPriceBrl: roundMoney(price),
      summary: summary.slice(0, 320),
      highlights: highlights.filter(Boolean).slice(0, 10),
    });
  }

  return validated;
}

export function assertNoStartingFromInTemplateInput(raw: unknown): void {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
  const obj = raw as Record<string, unknown>;
  if (obj.tiers !== undefined) {
    assertConsolidatedTierPricing(obj.tiers);
  }
  const fieldsToCheck = [
    obj.optionATitle,
    obj.optionADescription,
    obj.optionBTitle,
    obj.optionBDescription,
  ];
  for (const field of fieldsToCheck) {
    if (typeof field === "string" && containsStartingFromPhrase(field)) {
      throw new Error(CONSOLIDATED_PRICING_ERROR_MESSAGE);
    }
  }
}

export function createDefaultProposalTiers(opts?: {
  isGenericTenant?: boolean;
  siteBasePrice?: number;
}): ProposalTier[] {
  const isGenericTenant = Boolean(opts?.isGenericTenant);
  const basePrice =
    typeof opts?.siteBasePrice === "number" && Number.isFinite(opts.siteBasePrice)
      ? roundMoney(Math.max(0, opts.siteBasePrice))
      : isGenericTenant
        ? 0
        : 1200;

  if (isGenericTenant) {
    return [
      {
        id: "essencial",
        name: "Essencial",
        badge: "Base",
        isRecommended: false,
        fullPriceBrl: basePrice,
        summary: "Escopo essencial sob medida para iniciar com previsibilidade e entrega rápida.",
        highlights: [
          "Escopo principal personalizado para o negócio",
          "Alinhamento comercial e entrega garantida em 7 dias úteis",
          "Pagamento à vista no Pix (-10%) ou parcelamento em até 12x",
        ],
      },
      {
        id: "profissional",
        name: "Profissional",
        badge: "RECOMENDADO",
        isRecommended: true,
        fullPriceBrl: basePrice,
        summary: "Equilíbrio ideal com escopo ampliado, ajustes inclusos e acompanhamento dedicado.",
        highlights: [
          "Tudo do caminho Essencial",
          "Entregáveis complementares e revisão dedicada",
          "Melhor relação custo-benefício com entrega em 7 dias úteis",
        ],
      },
      {
        id: "completo",
        name: "Completo",
        badge: "Escala",
        isRecommended: false,
        fullPriceBrl: basePrice,
        summary: "Solução completa para máxima conversão, suporte prioritário e expansão.",
        highlights: [
          "Tudo do caminho Profissional",
          "Escopo estendido e atendimento prioritário",
          "Condições comerciais consolidadas em contrato",
        ],
      },
    ];
  }

  return [
    {
      id: "essencial",
      name: "Essencial",
      badge: "Entrada",
      isRecommended: false,
      fullPriceBrl: basePrice,
      summary: "Presença profissional imediata para transformar buscas em conversas no WhatsApp.",
      highlights: [
        "Layout exclusivo responsivo para celular e computador",
        "Botões estratégicos de conversão direta para o WhatsApp",
        "Domínio próprio 100% no seu CPF ou CNPJ",
        "Prazo formal em contrato de 7 dias úteis",
      ],
    },
    {
      id: "profissional",
      name: "Profissional",
      badge: "RECOMENDADO",
      isRecommended: true,
      fullPriceBrl: roundMoney(basePrice > 0 ? basePrice + 600 : 1800),
      summary: "Site sob medida completo + Google Meu Negócio otimizado para captação local.",
      highlights: [
        "Tudo do caminho Essencial",
        "Otimização da ficha Google Meu Negócio e SEO local",
        "Copy estratégica focada em autoridade e WhatsApp",
        "2 rodadas completas de ajustes incluídas",
      ],
    },
    {
      id: "completo",
      name: "Completo",
      badge: "Escala",
      isRecommended: false,
      fullPriceBrl: roundMoney(basePrice > 0 ? basePrice + 1500 : 2700),
      summary: "Estrutura completa com páginas dedicadas por serviço, rastreamento e suporte inicial.",
      highlights: [
        "Tudo do caminho Profissional",
        "Páginas dedicadas por especialidade ou serviço",
        "Configuração de Pixel Meta e Google Analytics",
        "Suporte prioritário pós-publicação",
      ],
    },
  ];
}

export function createDefaultProposalTemplate(
  studioNameOrOpts?: string | CreateDefaultProposalTemplateOptions,
): ProposalStudioTemplate {
  const opts: CreateDefaultProposalTemplateOptions =
    typeof studioNameOrOpts === "string"
      ? { studioName: studioNameOrOpts }
      : studioNameOrOpts || {};
  const resolvedStudioName =
    typeof opts.studioName === "string" && opts.studioName.trim()
      ? opts.studioName.trim()
      : BRAND.name;
  const isGenericTenant = Boolean(opts.isGenericTenant);
  const defaultBasePrice =
    typeof opts.siteBasePrice === "number" && Number.isFinite(opts.siteBasePrice)
      ? Math.max(0, opts.siteBasePrice)
      : isGenericTenant
        ? 0
        : 1200;

  const defaultTiers = createDefaultProposalTiers({
    isGenericTenant,
    siteBasePrice: defaultBasePrice,
  });

  if (isGenericTenant) {
    return {
      studioName: resolvedStudioName,
      specialistName: "Especialista Comercial",
      studioWhatsapp: "",
      studioDocument: "",
      studioCity: "Brasil",
      pixKey: "",
      paymentLinkUrl: "",
      optionATitle: "Proposta Comercial (Entrega Única)",
      optionADescription:
        "Escopo personalizado conforme necessidade do cliente, com condições transparentes de investimento e entrega.",
      siteBasePrice: defaultBasePrice,
      pixDiscountPercent: 10,
      interestFreeInstallments: 3,
      maxInstallments: 12,
      maxInstallmentMonthlyRatePercent: 2.49,
      splitEntryPercent: 50,
      contractDeliveryBusinessDays: 7,
      typicalDeliveryRange: "a combinar",
      domainOwnershipNote: "Condições comerciais e entregáveis pertencem integralmente ao contratante após quitação.",
      optionAIncludes: [
        "Escopo principal personalizado para o negócio",
        "Atendimento e alinhamento comercial dedicados",
      ],
      optionBTitle: "Plano com Acompanhamento Mensal Opcional",
      optionBDescription: "Inclui acompanhamento contínuo e suporte recorrente opcional, sem fidelidade.",
      maintenanceMonthlyPrice: 0,
      maintenanceMonthlyRevisionsLimit: 4,
      maintenanceScopeItems: ["Suporte e ajustes mensais conforme escopo contratado"],
      addons: [],
      selectedAddonIds: [],
      tiers: defaultTiers,
      visualMenuImageUrl: null,
      referralReferrerCreditPercent: 10,
      referralReferredDiscountPercent: 10,
      adjustmentsPolicyNote: "Inclui rodadas de alinhamento conforme combinado em proposta.",
      validityDays: 7,
      contractTemplate: DEFAULT_GENERIC_CONTRACT_TEMPLATE,
      whatsappMessageTemplate: "",
    };
  }

  const defaultAddons: ProposalAddonItem[] = [
    {
      id: "trafego_pago",
      serviceTag: "trafego_pago",
      title: "Gestão de Tráfego Pago",
      description:
        "Campanhas no Google Ads e Meta Ads estruturadas para atrair clientes prontos para chamar no WhatsApp.",
      price: 1200,
      billingCycle: "monthly",
      selected: false,
    },
    {
      id: "instagram_social",
      serviceTag: "instagram_social",
      title: "Social Media / Instagram",
      description:
        "Planejamento editorial e produção mensal de 8 posts + 4 reels alinhados ao posicionamento da marca.",
      price: 900,
      billingCycle: "monthly",
      selected: false,
    },
    {
      id: "google_meu_negocio",
      serviceTag: "google_meu_negocio",
      title: "Otimização Google Meu Negócio",
      description:
        "Otimização completa da ficha no Google Maps, categorias, serviços, fotos e roteiro de avaliações 5 estrelas.",
      price: 350,
      billingCycle: "one_time",
      selected: false,
    },
    {
      id: "programa_indicacao",
      title: "Programa de Indicação",
      description:
        "Indique outro empresário: você recebe 20% em crédito e o negócio indicado ganha 10% de desconto na contratação.",
      price: 0,
      billingCycle: "credit",
      selected: true,
    },
  ];

  return {
    studioName: resolvedStudioName,
    specialistName: "Especialista Digital",
    studioWhatsapp: "",
    studioDocument: "",
    studioCity: "São Paulo / SP",
    pixKey: "",
    paymentLinkUrl: "",
    optionATitle: "Site Sob Medida (Pagamento Único)",
    optionADescription:
      "Site profissional desenvolvido sob medida para gerar contatos diretos no WhatsApp, sem mensalidade obrigatória e com domínio registrado no seu próprio CPF ou CNPJ.",
    siteBasePrice: defaultBasePrice,
    pixDiscountPercent: 10,
    interestFreeInstallments: 3,
    maxInstallments: 12,
    maxInstallmentMonthlyRatePercent: 2.49,
    splitEntryPercent: 50,
    contractDeliveryBusinessDays: 7,
    typicalDeliveryRange: "1 a 2 dias úteis",
    domainOwnershipNote:
      "Domínio próprio 100% no CPF ou CNPJ do cliente (Registro.br ~R$ 40/ano ou Hostinger 3 anos ~R$ 130 — contratação direta e transparente, sem retenção).",
    optionAIncludes: [
      "Layout exclusivo responsivo para celular e computador",
      "Botões estratégicos de conversão direta para o seu WhatsApp",
      "Estrutura otimizada para buscas locais no Google (SEO inicial)",
      "Domínio próprio 100% no CPF ou CNPJ do cliente",
      "Contrato digital com validade jurídica via Gov.br",
      "Prazo garantido em contrato de 7 dias úteis (entrega ágil em 1–2 dias)",
    ],
    optionBTitle: "Site + Manutenção Mensal Opcional",
    optionBDescription:
      "Todo o escopo da Opção A acrescido de acompanhamento mensal para alterações recorrentes, monitoramento contínuo e suporte prioritário — sem fidelidade.",
    maintenanceMonthlyPrice: 90,
    maintenanceMonthlyRevisionsLimit: 4,
    maintenanceScopeItems: [
      "Até 4 solicitações mensais de ajustes de textos, fotos, banners ou serviços",
      "Monitoramento de disponibilidade, SSL e backups preventivos",
      "Atendimento prioritário pelo WhatsApp em horário comercial",
      "Opcional e sem fidelidade: cancele quando quiser",
    ],
    addons: defaultAddons,
    selectedAddonIds: defaultAddons.filter((item) => item.selected).map((item) => item.id),
    tiers: defaultTiers,
    visualMenuImageUrl: null,
    referralReferrerCreditPercent: 20,
    referralReferredDiscountPercent: 10,
    adjustmentsPolicyNote:
      "Inclui 2 rodadas completas de ajustes antes da publicação final. Após a entrega, ajustes pontuais podem ser contratados sob demanda ou cobertos pelo plano opcional de manutenção mensal.",
    validityDays: 7,
    contractTemplate: DEFAULT_CONTRACT_TEMPLATE,
    whatsappMessageTemplate: "",
  };
}

export function roundMoney(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

export function clampNumber(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, value));
}

export function formatBrl(value: number): string {
  const safe = Number.isFinite(value) ? value : 0;
  return safe.toLocaleString("pt-BR", {
    style: "currency",
    currency: "BRL",
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
}

export function sanitizeHttpUrl(raw: unknown): string {
  if (typeof raw !== "string") return "";
  const trimmed = raw.trim();
  if (!trimmed) return "";
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === "https:" || parsed.protocol === "http:") {
      return parsed.toString();
    }
    return "";
  } catch {
    return "";
  }
}

export function sanitizePhoneDigits(raw: unknown): string {
  if (typeof raw !== "string") return "";
  return raw.replace(/\D/g, "").slice(0, 15);
}

export function sanitizeVisualMenuImageUrl(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith("/api/proposals/menu-image")) {
    return trimmed.slice(0, 600);
  }
  const safeHttp = sanitizeHttpUrl(trimmed);
  return safeHttp || null;
}

export function normalizeProposalTiers(
  rawTiers: unknown,
  fallbackTiers: ProposalTier[],
): ProposalTier[] {
  const baseDefaults =
    fallbackTiers.length >= 3
      ? fallbackTiers.slice(0, 3)
      : createDefaultProposalTiers({ isGenericTenant: true });

  if (!Array.isArray(rawTiers) || rawTiers.length === 0) {
    return baseDefaults.map((tier, idx) => ({
      ...tier,
      isRecommended: idx === 1,
      highlights: [...tier.highlights],
    }));
  }

  const normalized: ProposalTier[] = [];
  for (let i = 0; i < 3; i++) {
    const entry = rawTiers[i];
    const fallback = baseDefaults[i];
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      normalized.push({
        ...fallback,
        isRecommended: i === 1,
        highlights: [...fallback.highlights],
      });
      continue;
    }

    const obj = entry as Record<string, unknown>;
    const rawName = typeof obj.name === "string" ? stripStartingFromPhrase(obj.name).slice(0, 80) : "";
    const rawBadge = typeof obj.badge === "string" ? stripStartingFromPhrase(obj.badge).slice(0, 40) : "";
    const rawSummary =
      typeof obj.summary === "string" ? stripStartingFromPhrase(obj.summary).slice(0, 320) : "";
    const rawPrice = Number(obj.fullPriceBrl);
    const highlights = Array.isArray(obj.highlights)
      ? obj.highlights
          .filter((item): item is string => typeof item === "string")
          .map((item) => stripStartingFromPhrase(item).slice(0, 180))
          .filter(Boolean)
          .slice(0, 8)
      : [...fallback.highlights];

    normalized.push({
      id:
        typeof obj.id === "string" && obj.id.trim()
          ? obj.id.trim().slice(0, 64)
          : fallback.id,
      name: rawName || fallback.name,
      ...(rawBadge || fallback.badge ? { badge: rawBadge || fallback.badge } : {}),
      isRecommended: Boolean(obj.isRecommended),
      fullPriceBrl: Number.isFinite(rawPrice)
        ? roundMoney(clampNumber(rawPrice, 0, 1_000_000))
        : fallback.fullPriceBrl,
      summary: rawSummary || fallback.summary,
      highlights: highlights.length > 0 ? highlights : [...fallback.highlights],
    });
  }

  const recommendedIndex = normalized.findIndex((tier) => tier.isRecommended);
  const resolvedRecommendedIdx = recommendedIndex === 1 || recommendedIndex === -1 ? 1 : recommendedIndex;
  return normalized.map((tier, idx) => ({
    ...tier,
    isRecommended: idx === resolvedRecommendedIdx,
    ...(idx === resolvedRecommendedIdx && !tier.badge ? { badge: "RECOMENDADO" } : {}),
  }));
}

export function normalizeProposalTemplate(
  input: unknown,
  studioNameOrOpts?: string | CreateDefaultProposalTemplateOptions,
): ProposalStudioTemplate {
  const defaults = createDefaultProposalTemplate(studioNameOrOpts);
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return defaults;
  }
  const raw = input as Record<string, unknown>;

  const str = (key: keyof ProposalStudioTemplate, fallback: string, maxLen = 500): string => {
    const val = raw[key];
    return typeof val === "string" ? val.trim().slice(0, maxLen) : fallback;
  };
  const num = (key: keyof ProposalStudioTemplate, fallback: number, min: number, max: number): number => {
    const val = Number(raw[key]);
    return Number.isFinite(val) ? clampNumber(val, min, max) : fallback;
  };
  const strList = (key: keyof ProposalStudioTemplate, fallback: string[]): string[] => {
    const val = raw[key];
    if (!Array.isArray(val)) return fallback;
    const cleaned = val
      .filter((item): item is string => typeof item === "string")
      .map((item) => item.trim().slice(0, 240))
      .filter(Boolean)
      .slice(0, 20);
    return cleaned.length > 0 ? cleaned : fallback;
  };

  let addons: ProposalAddonItem[] = defaults.addons.map((item) => ({ ...item }));
  if (Array.isArray(raw.addons)) {
    const normalizedAddons: ProposalAddonItem[] = [];
    for (let i = 0; i < Math.min(raw.addons.length, 15); i++) {
      const entry = raw.addons[i];
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
      const obj = entry as Record<string, unknown>;
      const title = typeof obj.title === "string" ? obj.title.trim().slice(0, 120) : "";
      if (!title) continue;
      const id =
        typeof obj.id === "string" && obj.id.trim()
          ? obj.id.trim().slice(0, 64)
          : `addon_${i + 1}`;
      const cycleRaw = String(obj.billingCycle || "monthly");
      const billingCycle: ProposalAddonBillingCycle =
        cycleRaw === "one_time" || cycleRaw === "credit" ? cycleRaw : "monthly";
      const priceVal = Number(obj.price ?? 0);
      const rawTag = typeof obj.serviceTag === "string" ? normalizeServiceInterestTags([obj.serviceTag])[0] : undefined;
      normalizedAddons.push({
        id,
        ...(rawTag ? { serviceTag: rawTag } : {}),
        title,
        description: typeof obj.description === "string" ? obj.description.trim().slice(0, 400) : "",
        price: Number.isFinite(priceVal) ? roundMoney(clampNumber(priceVal, 0, 1_000_000)) : 0,
        billingCycle,
        selected: Boolean(obj.selected),
      });
    }
    if (normalizedAddons.length > 0) {
      addons = normalizedAddons;
    }
  }

  let selectedAddonIds: string[];
  if (Array.isArray(raw.selectedAddonIds)) {
    const cleanedIds = Array.from(
      new Set(
        raw.selectedAddonIds
          .filter((item): item is string => typeof item === "string")
          .map((item) => item.trim().slice(0, 64))
          .filter(Boolean),
      ),
    );
    const idSet = new Set(cleanedIds);
    addons = addons.map((addon) => ({
      ...addon,
      selected: idSet.has(addon.id),
    }));
    selectedAddonIds = addons.filter((addon) => addon.selected).map((addon) => addon.id);
  } else {
    selectedAddonIds = addons.filter((addon) => addon.selected).map((addon) => addon.id);
  }

  const normalizedSiteBasePrice = roundMoney(num("siteBasePrice", defaults.siteBasePrice, 0, 1_000_000));
  const fallbackTiers = createDefaultProposalTiers({
    isGenericTenant:
      typeof studioNameOrOpts === "object" && studioNameOrOpts !== null
        ? Boolean(studioNameOrOpts.isGenericTenant)
        : false,
    siteBasePrice: normalizedSiteBasePrice,
  });
  const tiers = normalizeProposalTiers(raw.tiers, fallbackTiers);
  const visualMenuImageUrl = sanitizeVisualMenuImageUrl(raw.visualMenuImageUrl);

  return {
    studioName: str("studioName", defaults.studioName, 120) || defaults.studioName,
    specialistName: str("specialistName", defaults.specialistName, 120) || defaults.specialistName,
    studioWhatsapp: str("studioWhatsapp", defaults.studioWhatsapp, 40),
    studioDocument: str("studioDocument", defaults.studioDocument, 40),
    studioCity: str("studioCity", defaults.studioCity, 120) || defaults.studioCity,
    pixKey: str("pixKey", defaults.pixKey, 160),
    paymentLinkUrl: sanitizeHttpUrl(raw.paymentLinkUrl),
    optionATitle:
      stripStartingFromPhrase(str("optionATitle", defaults.optionATitle, 140)) || defaults.optionATitle,
    optionADescription: stripStartingFromPhrase(str("optionADescription", defaults.optionADescription, 600)),
    siteBasePrice: normalizedSiteBasePrice,
    pixDiscountPercent: roundMoney(num("pixDiscountPercent", defaults.pixDiscountPercent, 0, 80)),
    interestFreeInstallments: Math.round(
      num("interestFreeInstallments", defaults.interestFreeInstallments, 1, 24),
    ),
    maxInstallments: Math.round(num("maxInstallments", defaults.maxInstallments, 1, 24)),
    maxInstallmentMonthlyRatePercent: roundMoney(
      num("maxInstallmentMonthlyRatePercent", defaults.maxInstallmentMonthlyRatePercent, 0, 15),
    ),
    splitEntryPercent: Math.round(num("splitEntryPercent", defaults.splitEntryPercent, 10, 90)),
    contractDeliveryBusinessDays: Math.round(
      num("contractDeliveryBusinessDays", defaults.contractDeliveryBusinessDays, 1, 90),
    ),
    typicalDeliveryRange:
      str("typicalDeliveryRange", defaults.typicalDeliveryRange, 80) || defaults.typicalDeliveryRange,
    domainOwnershipNote:
      str("domainOwnershipNote", defaults.domainOwnershipNote, 500) || defaults.domainOwnershipNote,
    optionAIncludes: strList("optionAIncludes", defaults.optionAIncludes),
    optionBTitle:
      stripStartingFromPhrase(str("optionBTitle", defaults.optionBTitle, 140)) || defaults.optionBTitle,
    optionBDescription: stripStartingFromPhrase(str("optionBDescription", defaults.optionBDescription, 600)),
    maintenanceMonthlyPrice: roundMoney(
      num("maintenanceMonthlyPrice", defaults.maintenanceMonthlyPrice, 0, 100_000),
    ),
    maintenanceMonthlyRevisionsLimit: Math.round(
      num("maintenanceMonthlyRevisionsLimit", defaults.maintenanceMonthlyRevisionsLimit, 1, 100),
    ),
    maintenanceScopeItems: strList("maintenanceScopeItems", defaults.maintenanceScopeItems),
    addons,
    selectedAddonIds,
    tiers,
    visualMenuImageUrl,
    referralReferrerCreditPercent: roundMoney(
      num("referralReferrerCreditPercent", defaults.referralReferrerCreditPercent, 0, 100),
    ),
    referralReferredDiscountPercent: roundMoney(
      num("referralReferredDiscountPercent", defaults.referralReferredDiscountPercent, 0, 100),
    ),
    adjustmentsPolicyNote:
      str("adjustmentsPolicyNote", defaults.adjustmentsPolicyNote, 600) ||
      defaults.adjustmentsPolicyNote,
    validityDays: Math.round(num("validityDays", defaults.validityDays, 1, 90)),
    contractTemplate:
      typeof raw.contractTemplate === "string" && raw.contractTemplate.trim().length > 0
        ? raw.contractTemplate.slice(0, 20000)
        : defaults.contractTemplate,
    whatsappMessageTemplate:
      typeof raw.whatsappMessageTemplate === "string"
        ? raw.whatsappMessageTemplate.slice(0, 5000)
        : "",
  };
}

export function normalizeProposalClientInfo(input: unknown): ProposalClientInfo {
  const obj =
    input && typeof input === "object" && !Array.isArray(input)
      ? (input as Record<string, unknown>)
      : {};
  const str = (key: string, max = 200): string =>
    typeof obj[key] === "string" ? String(obj[key]).trim().slice(0, max) : "";

  return {
    leadId:
      typeof obj.leadId === "string" || typeof obj.leadId === "number" ? obj.leadId : null,
    remoteJid: typeof obj.remoteJid === "string" ? obj.remoteJid.trim().slice(0, 120) : null,
    contactName: str("contactName", 140),
    companyName: str("companyName", 160),
    document: str("document", 40),
    phone: str("phone", 40),
    email: str("email", 160),
    address: str("address", 260),
    niche: str("niche", 120),
  };
}

export function calculateProposalPricing(params: {
  template: ProposalStudioTemplate;
  selectedPlan: ProposalPlanChoice;
  applyReferralDiscount?: boolean;
}): ProposalPricingSummary {
  const { template, selectedPlan } = params;
  const applyReferralDiscount = Boolean(params.applyReferralDiscount);
  const siteBasePrice = roundMoney(Math.max(0, template.siteBasePrice));

  const selectedAddons = template.addons.filter((addon) => addon.selected);
  const oneTimeAddonsTotal = roundMoney(
    selectedAddons
      .filter((addon) => addon.billingCycle === "one_time")
      .reduce((acc, addon) => acc + Math.max(0, addon.price), 0),
  );
  const monthlyAddonsTotal = roundMoney(
    selectedAddons
      .filter((addon) => addon.billingCycle === "monthly")
      .reduce((acc, addon) => acc + Math.max(0, addon.price), 0),
  );

  const oneTimeSubtotal = roundMoney(siteBasePrice + oneTimeAddonsTotal);
  const referralDiscountPercent = applyReferralDiscount
    ? clampNumber(template.referralReferredDiscountPercent, 0, 100)
    : 0;
  const referralDiscountAmount = applyReferralDiscount
    ? roundMoney(oneTimeSubtotal * (referralDiscountPercent / 100))
    : 0;
  const oneTimeTotal = roundMoney(Math.max(0, oneTimeSubtotal - referralDiscountAmount));

  const pixDiscountPercent = clampNumber(template.pixDiscountPercent, 0, 80);
  const pixDiscountAmount = roundMoney(oneTimeTotal * (pixDiscountPercent / 100));
  const pixCashTotal = roundMoney(Math.max(0, oneTimeTotal - pixDiscountAmount));

  const splitEntryPercent = clampNumber(Math.round(template.splitEntryPercent), 10, 90);
  const splitEntryAmount = roundMoney(oneTimeTotal * (splitEntryPercent / 100));
  const splitDeliveryAmount = roundMoney(Math.max(0, oneTimeTotal - splitEntryAmount));

  const interestFreeInstallments = Math.max(1, Math.round(template.interestFreeInstallments));
  const interestFreeInstallmentValue = roundMoney(oneTimeTotal / interestFreeInstallments);

  const maxInstallments = Math.max(interestFreeInstallments, Math.round(template.maxInstallments));
  const monthlyRate = clampNumber(template.maxInstallmentMonthlyRatePercent, 0, 15) / 100;
  let maxInstallmentValue: number;
  if (monthlyRate <= 0 || maxInstallments <= 1) {
    maxInstallmentValue = roundMoney(oneTimeTotal / maxInstallments);
  } else {
    const factor = Math.pow(1 + monthlyRate, maxInstallments);
    maxInstallmentValue = roundMoney((oneTimeTotal * (monthlyRate * factor)) / (factor - 1));
  }
  const maxInstallmentsTotal = roundMoney(maxInstallmentValue * maxInstallments);

  const includeMaintenance = selectedPlan === "option_b";
  const maintenanceMonthlyPrice = roundMoney(Math.max(0, template.maintenanceMonthlyPrice));
  const totalMonthlyRecurring = roundMoney(
    (includeMaintenance ? maintenanceMonthlyPrice : 0) + monthlyAddonsTotal,
  );
  const optionBFirstMonthTotal = roundMoney(oneTimeTotal + maintenanceMonthlyPrice);

  return {
    siteBasePrice,
    oneTimeAddonsTotal,
    oneTimeSubtotal,
    referralDiscountApplied: applyReferralDiscount,
    referralDiscountPercent,
    referralDiscountAmount,
    oneTimeTotal,
    pixDiscountPercent,
    pixDiscountAmount,
    pixCashTotal,
    splitEntryPercent,
    splitEntryAmount,
    splitDeliveryAmount,
    interestFreeInstallments,
    interestFreeInstallmentValue,
    maxInstallments,
    maxInstallmentMonthlyRatePercent: template.maxInstallmentMonthlyRatePercent,
    maxInstallmentValue,
    maxInstallmentsTotal,
    includeMaintenance,
    maintenanceMonthlyPrice,
    monthlyAddonsTotal,
    totalMonthlyRecurring,
    optionBFirstMonthTotal,
  };
}

export function renderGovBrContract(params: {
  template: ProposalStudioTemplate;
  clientInfo: ProposalClientInfo;
  pricing: ProposalPricingSummary;
  selectedPlan: ProposalPlanChoice;
  paymentMode: ProposalPaymentMode;
  issuedAtIso?: string;
  isGenericTenant?: boolean;
}): string {
  const { template, clientInfo, pricing, selectedPlan, paymentMode, isGenericTenant } = params;
  const issuedDate = params.issuedAtIso ? new Date(params.issuedAtIso) : new Date();
  const formattedDate = Number.isFinite(issuedDate.getTime())
    ? issuedDate.toLocaleDateString("pt-BR")
    : new Date().toLocaleDateString("pt-BR");

  const selectedAddons = template.addons.filter((addon) => addon.selected);
  const escopoBullets = template.optionAIncludes.map((item) => `- ${item}`).join("\n");

  const addonsClause =
    selectedAddons.length > 0
      ? `\n2.2. Serviços adicionais / benefícios selecionados:\n${selectedAddons
          .map((addon) => {
            const suffix =
              addon.billingCycle === "monthly"
                ? `${formatBrl(addon.price)}/mês`
                : addon.billingCycle === "one_time"
                  ? `${formatBrl(addon.price)} (único)`
                  : "Benefício contratual ativo";
            return `- ${addon.title} (${suffix}): ${addon.description}`;
          })
          .join("\n")}`
      : "";

  const paymentChoiceLabel =
    paymentMode === "pix"
      ? `Pagamento integral à vista via Pix com ${pricing.pixDiscountPercent}% de desconto: ${formatBrl(pricing.pixCashTotal)}`
      : paymentMode === "installments"
        ? `Parcelamento no cartão em ${pricing.interestFreeInstallments}x de ${formatBrl(pricing.interestFreeInstallmentValue)} sem juros (total ${formatBrl(pricing.oneTimeTotal)})`
        : `${pricing.splitEntryPercent}% na assinatura (${formatBrl(pricing.splitEntryAmount)}) + ${100 - pricing.splitEntryPercent}% na entrega (${formatBrl(pricing.splitDeliveryAmount)})`;

  const maintenanceClause = isGenericTenant
    ? selectedPlan === "option_b" && template.maintenanceMonthlyPrice > 0
      ? `3.5. Acompanhamento Mensal Opcional ATIVADO: acréscimo de ${formatBrl(template.maintenanceMonthlyPrice)}/mês (${template.maintenanceScopeItems.join("; ")}). Sem fidelidade mínima.`
      : ""
    : selectedPlan === "option_b"
      ? `3.5. Plano de Manutenção Mensal Opcional ATIVADO: acréscimo de ${formatBrl(template.maintenanceMonthlyPrice)}/mês, cobrindo até ${template.maintenanceMonthlyRevisionsLimit} solicitações mensais de alterações (${template.maintenanceScopeItems.join("; ")}). Sem fidelidade mínima.`
      : `3.5. Manutenção Mensal: NÃO contratada nesta opção (projeto sem mensalidade obrigatória). A CONTRATANTE poderá aderir posteriormente por ${formatBrl(template.maintenanceMonthlyPrice)}/mês com até ${template.maintenanceMonthlyRevisionsLimit} ajustes mensais, caso deseje.`;

  const paymentDataParts: string[] = [];
  if (template.pixKey) paymentDataParts.push(`Chave Pix: ${template.pixKey}`);
  if (template.paymentLinkUrl) paymentDataParts.push(`Link de pagamento: ${template.paymentLinkUrl}`);
  const paymentData =
    paymentDataParts.length > 0
      ? paymentDataParts.join(" | ")
      : "Chave Pix ou link de cartão informados na confirmação pelo WhatsApp";

  const replacements: Record<string, string> = {
    contratante_empresa: clientInfo.companyName || "Empresa Contratante",
    contratante_nome: clientInfo.contactName || clientInfo.companyName || "Responsável Legal",
    contratante_documento: clientInfo.document || "a informar no ato da assinatura",
    contratante_telefone: clientInfo.phone || "não informado",
    contratante_email: clientInfo.email || "não informado",
    contratante_endereco: clientInfo.address || "endereço comercial cadastrado",
    contratada_nome: template.studioName || BRAND.name,
    contratada_responsavel: template.specialistName || "Responsável Comercial",
    contratada_documento: template.studioDocument || "a informar",
    contratada_cidade: template.studioCity || "Brasil",
    escopo_resumo: escopoBullets,
    addons_clausula: addonsClause,
    valor_base: formatBrl(pricing.oneTimeTotal),
    valor_pix: formatBrl(pricing.pixCashTotal),
    desconto_pix: String(pricing.pixDiscountPercent),
    percentual_entrada: String(pricing.splitEntryPercent),
    percentual_entrega: String(100 - pricing.splitEntryPercent),
    valor_entrada_50: formatBrl(pricing.splitEntryAmount),
    valor_entrega_50: formatBrl(pricing.splitDeliveryAmount),
    parcelas_sem_juros: String(pricing.interestFreeInstallments),
    valor_parcela_sem_juros: formatBrl(pricing.interestFreeInstallmentValue),
    parcelas_max: String(pricing.maxInstallments),
    valor_parcela_max: formatBrl(pricing.maxInstallmentValue),
    condicao_pagamento_escolhida: paymentChoiceLabel,
    dados_pagamento: paymentData,
    manutencao_clausula: maintenanceClause,
    prazo_dias_uteis: String(template.contractDeliveryBusinessDays),
    prazo_agilidade: template.typicalDeliveryRange,
    dominio_clausula: template.domainOwnershipNote,
    alteracoes_clausula: template.adjustmentsPolicyNote,
    data_emissao: formattedDate,
  };

  let rendered =
    isGenericTenant &&
    (!template.contractTemplate || template.contractTemplate === DEFAULT_CONTRACT_TEMPLATE)
      ? DEFAULT_GENERIC_CONTRACT_TEMPLATE
      : template.contractTemplate || DEFAULT_CONTRACT_TEMPLATE;
  for (const [key, value] of Object.entries(replacements)) {
    rendered = rendered.replaceAll(`{{${key}}}`, value);
  }
  return rendered;
}

export function generateProposalWhatsAppCopy(params: {
  template: ProposalStudioTemplate;
  clientInfo: ProposalClientInfo;
  pricing: ProposalPricingSummary;
  selectedPlan: ProposalPlanChoice;
  proposalUrl?: string | null;
  isGenericTenant?: boolean;
}): string {
  const { template, clientInfo, pricing, selectedPlan, proposalUrl, isGenericTenant } = params;
  const greetingName = clientInfo.contactName || clientInfo.companyName || "tudo bem";
  const businessLabel = clientInfo.companyName ? ` para a *${clientInfo.companyName}*` : "";
  const selectedPaidAddons = template.addons.filter(
    (addon) => addon.selected && addon.billingCycle !== "credit",
  );
  const referralAddonSelected = template.addons.some(
    (addon) => addon.selected && addon.billingCycle === "credit",
  );

  if (template.whatsappMessageTemplate.trim()) {
    return template.whatsappMessageTemplate
      .replaceAll("{{cliente_nome}}", greetingName)
      .replaceAll("{{empresa}}", clientInfo.companyName || "")
      .replaceAll("{{valor_base}}", formatBrl(pricing.oneTimeTotal))
      .replaceAll("{{valor_pix}}", formatBrl(pricing.pixCashTotal))
      .replaceAll("{{valor_entrada}}", formatBrl(pricing.splitEntryAmount))
      .replaceAll("{{parcelas_sem_juros}}", `${pricing.interestFreeInstallments}x de ${formatBrl(pricing.interestFreeInstallmentValue)}`)
      .replaceAll("{{valor_manutencao}}", formatBrl(template.maintenanceMonthlyPrice))
      .replaceAll("{{link_proposta}}", proposalUrl || "");
  }

  if (isGenericTenant) {
    const lines: string[] = [
      `Olá, ${greetingName}! Preparei a proposta comercial${businessLabel} com as condições detalhadas:`,
      "",
      `*Opção A — ${template.optionATitle}*`,
      `• Investimento: *${formatBrl(pricing.oneTimeTotal)}*`,
      `• No Pix à vista (${pricing.pixDiscountPercent}% OFF): *${formatBrl(pricing.pixCashTotal)}*`,
      `• Facilitado: *${pricing.splitEntryPercent}% agora (${formatBrl(pricing.splitEntryAmount)}) + ${100 - pricing.splitEntryPercent}% na entrega (${formatBrl(pricing.splitDeliveryAmount)})*`,
      `• No cartão: *${pricing.interestFreeInstallments}x de ${formatBrl(pricing.interestFreeInstallmentValue)} sem juros* (ou até ${pricing.maxInstallments}x de ${formatBrl(pricing.maxInstallmentValue)})`,
    ];

    if (template.maintenanceMonthlyPrice > 0 || selectedPlan === "option_b") {
      lines.push("");
      lines.push(`*Opção B — ${template.optionBTitle}*`);
      lines.push(
        `• Escopo principal + acompanhamento contínuo por *+ ${formatBrl(template.maintenanceMonthlyPrice)}/mês* (sem fidelidade).`,
      );
      if (selectedPlan === "option_b") {
        lines.push(`• Opção pré-selecionada: *Opção B (acompanhamento mensal)*.`);
      }
    }

    if (selectedPaidAddons.length > 0) {
      lines.push("");
      lines.push("*Itens complementares incluídos:*");
      for (const addon of selectedPaidAddons) {
        const priceText =
          addon.billingCycle === "monthly"
            ? `${formatBrl(addon.price)}/mês`
            : `${formatBrl(addon.price)} (único)`;
        lines.push(`• ${addon.title}: ${priceText}`);
      }
    }

    lines.push("");
    lines.push("*Condições e transparência:*");
    const deliveryRangeSuffix =
      template.typicalDeliveryRange && template.typicalDeliveryRange !== "a combinar"
        ? ` (previsão prática: ${template.typicalDeliveryRange})`
        : "";
    lines.push(`• Prazo estimado: até ${template.contractDeliveryBusinessDays} dias úteis${deliveryRangeSuffix}.`);
    lines.push(`• Condições registradas em proposta digital.`);

    if (referralAddonSelected) {
      lines.push(
        `• Programa de Indicação: ${template.referralReferrerCreditPercent}% de crédito para quem indica e ${template.referralReferredDiscountPercent}% de desconto para o indicado.`,
      );
    }

    if (template.pixKey) {
      lines.push(`• Chave Pix: ${template.pixKey}`);
    }
    if (template.paymentLinkUrl) {
      lines.push(`• Link de pagamento: ${template.paymentLinkUrl}`);
    }
    if (proposalUrl) {
      lines.push("");
      lines.push(`Acesse a proposta completa aqui: ${proposalUrl}`);
    }

    lines.push("");
    lines.push("Qual condição fica melhor para avançarmos?");
    return lines.join("\n");
  }

  const lines: string[] = [
    `Olá, ${greetingName}! Preparei a proposta comercial${businessLabel} com todas as condições transparentes:`,
    "",
    `*Opção A — ${template.optionATitle}* (sem mensalidade obrigatória)`,
    `• Investimento: *${formatBrl(pricing.oneTimeTotal)}*`,
    `• No Pix à vista (${pricing.pixDiscountPercent}% OFF): *${formatBrl(pricing.pixCashTotal)}*`,
    `• Facilitado: *${pricing.splitEntryPercent}% agora (${formatBrl(pricing.splitEntryAmount)}) + ${100 - pricing.splitEntryPercent}% na entrega (${formatBrl(pricing.splitDeliveryAmount)})*`,
    `• No cartão: *${pricing.interestFreeInstallments}x de ${formatBrl(pricing.interestFreeInstallmentValue)} sem juros* (ou até ${pricing.maxInstallments}x de ${formatBrl(pricing.maxInstallmentValue)})`,
    "",
    `*Opção B — ${template.optionBTitle}*`,
    `• Mesmo site + acompanhamento contínuo por *+ ${formatBrl(template.maintenanceMonthlyPrice)}/mês* (até ${template.maintenanceMonthlyRevisionsLimit} alterações/mês, sem fidelidade).`,
  ];

  if (selectedPlan === "option_b") {
    lines.push(`• Opção pré-selecionada: *Opção B (com manutenção mensal)*.`);
  }

  if (selectedPaidAddons.length > 0) {
    lines.push("");
    lines.push("*Serviços complementares incluídos:*");
    for (const addon of selectedPaidAddons) {
      const priceText =
        addon.billingCycle === "monthly"
          ? `${formatBrl(addon.price)}/mês`
          : `${formatBrl(addon.price)} (único)`;
      lines.push(`• ${addon.title}: ${priceText}`);
    }
  }

  lines.push("");
  lines.push("*Garantias e transparência:*");
  lines.push(`• Prazo em contrato: até ${template.contractDeliveryBusinessDays} dias úteis (normalmente entregamos em ${template.typicalDeliveryRange}).`);
  lines.push(`• Domínio 100% no seu CPF/CNPJ (sem retenção).`);
  lines.push(`• Contrato digital gratuito com assinatura via Gov.br (assinador.iti.br).`);

  if (referralAddonSelected) {
    lines.push(
      `• Programa de Indicação: ${template.referralReferrerCreditPercent}% de crédito para quem indica e ${template.referralReferredDiscountPercent}% de desconto para o indicado.`,
    );
  }

  if (template.pixKey) {
    lines.push(`• Chave Pix: ${template.pixKey}`);
  }
  if (template.paymentLinkUrl) {
    lines.push(`• Link de pagamento: ${template.paymentLinkUrl}`);
  }
  if (proposalUrl) {
    lines.push("");
    lines.push(`Acesse a proposta completa e o contrato Gov.br aqui: ${proposalUrl}`);
  }

  lines.push("");
  lines.push("Qual condição fica melhor para começarmos hoje?");

  return lines.join("\n");
}

export function isProposalExpired(
  doc: Pick<ProposalDocument, "expiresAt">,
  nowMs = Date.now(),
): boolean {
  if (!doc?.expiresAt) return false;
  const exp = Date.parse(doc.expiresAt);
  return Number.isFinite(exp) && exp < nowMs;
}

export function isValidProposalToken(token: string): boolean {
  return PROPOSAL_TOKEN_REGEX.test(token);
}

export interface ToPublicProposalViewOptions {
  nowMs?: number;
  verificationCode?: string | null;
}

function maskClientDocument(docValue: string | null | undefined): string {
  if (!docValue) return "";
  const digits = docValue.replace(/\D/g, "");
  if (digits.length > 11) {
    return maskCnpj(docValue);
  }
  return maskCpf(docValue);
}

function maskClientPhone(phoneValue: string | null | undefined): string {
  if (!phoneValue) return "";
  const digits = sanitizePhoneDigits(phoneValue);
  if (digits.length >= 8) {
    return maskJid(digits);
  }
  return digits.length >= 4 ? `***${digits.slice(-2)}` : "***";
}

function maskContractTextPii(
  contractText: string,
  clientInfo: ProposalClientInfo,
  masked: {
    document: string;
    phone: string;
    email: string;
    address: string;
  },
): string {
  if (!contractText) return "";
  let out = contractText;
  const replaceRaw = (raw: string | null | undefined, replacement: string) => {
    const clean = (raw || "").trim();
    if (clean && clean !== replacement) {
      out = out.replaceAll(clean, replacement);
    }
  };
  replaceRaw(clientInfo.document, masked.document);
  const rawDocDigits = (clientInfo.document || "").replace(/\D/g, "");
  if (rawDocDigits.length >= 8) {
    replaceRaw(rawDocDigits, masked.document);
  }
  replaceRaw(clientInfo.phone, masked.phone);
  const rawPhoneDigits = sanitizePhoneDigits(clientInfo.phone);
  if (rawPhoneDigits.length >= 8) {
    replaceRaw(rawPhoneDigits, masked.phone);
  }
  replaceRaw(clientInfo.email, masked.email);
  replaceRaw(clientInfo.address, masked.address);
  return out;
}

export function toPublicProposalView(
  doc: ProposalDocument,
  nowMsOrOpts?: number | ToPublicProposalViewOptions,
): PublicProposalView {
  const nowMs =
    typeof nowMsOrOpts === "number"
      ? nowMsOrOpts
      : typeof nowMsOrOpts?.nowMs === "number"
        ? nowMsOrOpts.nowMs
        : Date.now();
  const rawCode =
    typeof nowMsOrOpts === "object" && nowMsOrOpts !== null
      ? (nowMsOrOpts.verificationCode ?? "")
      : "";
  const cleanCode = String(rawCode).replace(/\D/g, "").slice(-4);
  const expired = isProposalExpired(doc, nowMs);

  const phoneDigits = sanitizePhoneDigits(doc.clientInfo.phone);
  const docDigits = String(doc.clientInfo.document || "").replace(/\D/g, "");
  const phoneLast4 = phoneDigits.length >= 4 ? phoneDigits.slice(-4) : "";
  const docLast4 = docDigits.length >= 4 ? docDigits.slice(-4) : "";
  const hasChallengeTargets = Boolean(phoneLast4 || docLast4);
  const hasAnyPii = Boolean(
    doc.clientInfo.document ||
      doc.clientInfo.phone ||
      doc.clientInfo.email ||
      doc.clientInfo.address,
  );
  const requiresVerification = !expired && (hasChallengeTargets || hasAnyPii);

  let contractUnlocked = false;
  if (!expired) {
    if (!requiresVerification) {
      contractUnlocked = true;
    } else if (hasChallengeTargets && cleanCode.length === 4) {
      contractUnlocked = cleanCode === phoneLast4 || cleanCode === docLast4;
    }
  }
  const verificationFailed = Boolean(requiresVerification && cleanCode.length > 0 && !contractUnlocked);

  const maskedFields = {
    document: maskClientDocument(doc.clientInfo.document),
    phone: maskClientPhone(doc.clientInfo.phone),
    email: maskEmail(doc.clientInfo.email),
    address: maskAddress(doc.clientInfo.address),
  };

  const exposedContractText = expired
    ? ""
    : contractUnlocked
      ? doc.contractText
      : maskContractTextPii(doc.contractText, doc.clientInfo, maskedFields);

  return {
    token: doc.token,
    status: doc.status,
    ...(expired ? { expired: true } : {}),
    selectedPlan: doc.selectedPlan,
    paymentMode: doc.paymentMode,
    applyReferralDiscount: doc.applyReferralDiscount,
    referredByName: doc.referredByName,
    clientInfo: {
      contactName: expired ? "" : doc.clientInfo.contactName,
      companyName: doc.clientInfo.companyName,
      niche: doc.clientInfo.niche,
      document: expired ? "" : contractUnlocked ? doc.clientInfo.document : maskedFields.document,
      phone: expired ? "" : contractUnlocked ? doc.clientInfo.phone : maskedFields.phone,
      email: expired ? "" : contractUnlocked ? doc.clientInfo.email : maskedFields.email,
      address: expired ? "" : contractUnlocked ? doc.clientInfo.address : maskedFields.address,
    },
    security: {
      requiresVerification,
      contractUnlocked,
      ...(verificationFailed ? { verificationFailed: true } : {}),
    },
    studio: {
      studioName: doc.template.studioName,
      specialistName: doc.template.specialistName,
      studioWhatsapp: expired ? "" : doc.template.studioWhatsapp,
      studioDocument: expired ? "" : doc.template.studioDocument,
      studioCity: expired ? "" : doc.template.studioCity,
      pixKey: expired ? "" : doc.template.pixKey,
      paymentLinkUrl: expired ? "" : sanitizeHttpUrl(doc.template.paymentLinkUrl),
    },
    offer: {
      optionATitle: doc.template.optionATitle,
      optionADescription: doc.template.optionADescription,
      optionAIncludes: doc.template.optionAIncludes,
      optionBTitle: doc.template.optionBTitle,
      optionBDescription: doc.template.optionBDescription,
      maintenanceMonthlyPrice: doc.template.maintenanceMonthlyPrice,
      maintenanceMonthlyRevisionsLimit: doc.template.maintenanceMonthlyRevisionsLimit,
      maintenanceScopeItems: doc.template.maintenanceScopeItems,
      contractDeliveryBusinessDays: doc.template.contractDeliveryBusinessDays,
      typicalDeliveryRange: doc.template.typicalDeliveryRange,
      domainOwnershipNote: doc.template.domainOwnershipNote,
      adjustmentsPolicyNote: doc.template.adjustmentsPolicyNote,
      referralReferrerCreditPercent: doc.template.referralReferrerCreditPercent,
      referralReferredDiscountPercent: doc.template.referralReferredDiscountPercent,
      addons: doc.template.addons,
      selectedAddonIds:
        doc.template.selectedAddonIds ??
        doc.template.addons.filter((addon) => addon.selected).map((addon) => addon.id),
      tiers: doc.template.tiers,
      visualMenuImageUrl: doc.template.visualMenuImageUrl ?? null,
    },
    pricing: doc.pricing,
    contractText: exposedContractText,
    createdAt: doc.createdAt,
    updatedAt: doc.updatedAt,
    expiresAt: doc.expiresAt,
  };
}

export function proposalTemplateKey(clientId: string): string {
  return `proposal_template:${clientId}`;
}

export function proposalDocKey(token: string): string {
  return `proposal_doc:${token}`;
}

export function proposalIndexKey(clientId: string): string {
  return `proposal_index:${clientId}`;
}
