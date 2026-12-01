import crypto from "crypto";
import { BRAND } from "@/lib/brand";
import { supabaseAdmin } from "@/lib/supabase_admin";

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

export interface PublicProposalView {
  token: string;
  status: ProposalStatus;
  selectedPlan: ProposalPlanChoice;
  paymentMode: ProposalPaymentMode;
  applyReferralDiscount: boolean;
  referredByName: string | null;
  clientInfo: {
    contactName: string;
    companyName: string;
    niche: string;
  };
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

export function createDefaultProposalTemplate(): ProposalStudioTemplate {
  return {
    studioName: BRAND.name,
    specialistName: "Especialista Digital",
    studioWhatsapp: "",
    studioDocument: "",
    studioCity: "São Paulo / SP",
    pixKey: "",
    paymentLinkUrl: "",
    optionATitle: "Site Sob Medida (Pagamento Único)",
    optionADescription:
      "Site profissional desenvolvido sob medida para gerar contatos diretos no WhatsApp, sem mensalidade obrigatória e com domínio registrado no seu próprio CPF ou CNPJ.",
    siteBasePrice: 1200,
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
    addons: [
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
    ],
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

export function normalizeProposalTemplate(input: unknown): ProposalStudioTemplate {
  const defaults = createDefaultProposalTemplate();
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

  let addons: ProposalAddonItem[] = defaults.addons;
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

  return {
    studioName: str("studioName", defaults.studioName, 120) || defaults.studioName,
    specialistName: str("specialistName", defaults.specialistName, 120) || defaults.specialistName,
    studioWhatsapp: str("studioWhatsapp", defaults.studioWhatsapp, 40),
    studioDocument: str("studioDocument", defaults.studioDocument, 40),
    studioCity: str("studioCity", defaults.studioCity, 120) || defaults.studioCity,
    pixKey: str("pixKey", defaults.pixKey, 160),
    paymentLinkUrl: sanitizeHttpUrl(raw.paymentLinkUrl),
    optionATitle: str("optionATitle", defaults.optionATitle, 140) || defaults.optionATitle,
    optionADescription: str("optionADescription", defaults.optionADescription, 600),
    siteBasePrice: roundMoney(num("siteBasePrice", defaults.siteBasePrice, 0, 1_000_000)),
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
    optionBTitle: str("optionBTitle", defaults.optionBTitle, 140) || defaults.optionBTitle,
    optionBDescription: str("optionBDescription", defaults.optionBDescription, 600),
    maintenanceMonthlyPrice: roundMoney(
      num("maintenanceMonthlyPrice", defaults.maintenanceMonthlyPrice, 0, 100_000),
    ),
    maintenanceMonthlyRevisionsLimit: Math.round(
      num("maintenanceMonthlyRevisionsLimit", defaults.maintenanceMonthlyRevisionsLimit, 1, 100),
    ),
    maintenanceScopeItems: strList("maintenanceScopeItems", defaults.maintenanceScopeItems),
    addons,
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
}): string {
  const { template, clientInfo, pricing, selectedPlan, paymentMode } = params;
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

  const maintenanceClause =
    selectedPlan === "option_b"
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

  let rendered = template.contractTemplate || DEFAULT_CONTRACT_TEMPLATE;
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
}): string {
  const { template, clientInfo, pricing, selectedPlan, proposalUrl } = params;
  const greetingName = clientInfo.contactName || clientInfo.companyName || "tudo bem";
  const businessLabel = clientInfo.companyName ? ` para a *${clientInfo.companyName}*` : "";
  const selectedPaidAddons = template.addons.filter(
    (addon) => addon.selected && addon.billingCycle !== "credit",
  );
  const referralAddonSelected = template.addons.some(
    (addon) => addon.selected && addon.billingCycle === "credit",
  );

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

  return lines.join("\n");
}

export function generateProposalToken(): string {
  return crypto.randomBytes(12).toString("base64url");
}

export function isValidProposalToken(token: string): boolean {
  return PROPOSAL_TOKEN_REGEX.test(token);
}

export function toPublicProposalView(doc: ProposalDocument): PublicProposalView {
  return {
    token: doc.token,
    status: doc.status,
    selectedPlan: doc.selectedPlan,
    paymentMode: doc.paymentMode,
    applyReferralDiscount: doc.applyReferralDiscount,
    referredByName: doc.referredByName,
    clientInfo: {
      contactName: doc.clientInfo.contactName,
      companyName: doc.clientInfo.companyName,
      niche: doc.clientInfo.niche,
    },
    studio: {
      studioName: doc.template.studioName,
      specialistName: doc.template.specialistName,
      studioWhatsapp: doc.template.studioWhatsapp,
      studioDocument: doc.template.studioDocument,
      studioCity: doc.template.studioCity,
      pixKey: doc.template.pixKey,
      paymentLinkUrl: sanitizeHttpUrl(doc.template.paymentLinkUrl),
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
    },
    pricing: doc.pricing,
    contractText: doc.contractText,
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

function safeJsonParse<T>(raw: unknown): T | null {
  if (typeof raw !== "string" || !raw.trim()) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

export async function getProposalTemplateForClient(clientId: string): Promise<ProposalStudioTemplate> {
  if (!supabaseAdmin || !clientId) {
    return createDefaultProposalTemplate();
  }
  const { data, error } = await supabaseAdmin
    .from("app_settings")
    .select("value")
    .eq("key", proposalTemplateKey(clientId))
    .maybeSingle();

  if (error || !data?.value) {
    return createDefaultProposalTemplate();
  }
  const parsed = safeJsonParse<unknown>(data.value);
  return normalizeProposalTemplate(parsed);
}

export async function saveProposalTemplateForClient(
  clientId: string,
  templateInput: unknown,
): Promise<ProposalStudioTemplate> {
  const normalized = normalizeProposalTemplate(templateInput);
  if (!supabaseAdmin) {
    throw new Error("Banco de dados indisponível");
  }
  const { error } = await supabaseAdmin.from("app_settings").upsert(
    {
      key: proposalTemplateKey(clientId),
      value: JSON.stringify(normalized),
      updated_at: new Date().toISOString(),
    },
    { onConflict: "key" },
  );
  if (error) {
    throw new Error(error.message);
  }
  return normalized;
}

export async function getProposalIndexForClient(clientId: string): Promise<ProposalIndexEntry[]> {
  if (!supabaseAdmin || !clientId) return [];
  const { data, error } = await supabaseAdmin
    .from("app_settings")
    .select("value")
    .eq("key", proposalIndexKey(clientId))
    .maybeSingle();
  if (error || !data?.value) return [];
  const parsed = safeJsonParse<unknown>(data.value);
  if (!Array.isArray(parsed)) return [];
  return parsed.filter(
    (entry): entry is ProposalIndexEntry =>
      Boolean(entry) && typeof entry === "object" && typeof (entry as ProposalIndexEntry).token === "string",
  );
}

async function upsertProposalIndexEntry(clientId: string, doc: ProposalDocument): Promise<void> {
  if (!supabaseAdmin) return;
  const existing = await getProposalIndexForClient(clientId);
  const entry: ProposalIndexEntry = {
    token: doc.token,
    leadId: doc.leadId,
    remoteJid: doc.remoteJid,
    companyName: doc.clientInfo.companyName,
    contactName: doc.clientInfo.contactName,
    selectedPlan: doc.selectedPlan,
    oneTimeTotal: doc.pricing.oneTimeTotal,
    pixCashTotal: doc.pricing.pixCashTotal,
    totalMonthlyRecurring: doc.pricing.totalMonthlyRecurring,
    status: doc.status,
    updatedAt: doc.updatedAt,
  };
  const next = [entry, ...existing.filter((item) => item.token !== doc.token)].slice(0, 200);
  await supabaseAdmin.from("app_settings").upsert(
    {
      key: proposalIndexKey(clientId),
      value: JSON.stringify(next),
      updated_at: doc.updatedAt,
    },
    { onConflict: "key" },
  );
}

export async function getProposalDocumentByToken(token: string): Promise<ProposalDocument | null> {
  if (!isValidProposalToken(token) || !supabaseAdmin) return null;
  const { data, error } = await supabaseAdmin
    .from("app_settings")
    .select("value")
    .eq("key", proposalDocKey(token))
    .maybeSingle();
  if (error || !data?.value) return null;
  const parsed = safeJsonParse<ProposalDocument>(data.value);
  if (!parsed || typeof parsed.token !== "string" || typeof parsed.clientId !== "string") {
    return null;
  }
  return parsed;
}

export async function saveProposalDocument(doc: ProposalDocument): Promise<ProposalDocument> {
  if (!supabaseAdmin) {
    throw new Error("Banco de dados indisponível");
  }
  const { error } = await supabaseAdmin.from("app_settings").upsert(
    {
      key: proposalDocKey(doc.token),
      value: JSON.stringify(doc),
      updated_at: doc.updatedAt,
    },
    { onConflict: "key" },
  );
  if (error) {
    throw new Error(error.message);
  }
  await upsertProposalIndexEntry(doc.clientId, doc);
  return doc;
}

export function buildProposalDocument(params: {
  token?: string;
  clientId: string;
  leadId?: string | number | null;
  remoteJid?: string | null;
  status?: ProposalStatus;
  selectedPlan?: ProposalPlanChoice;
  paymentMode?: ProposalPaymentMode;
  applyReferralDiscount?: boolean;
  referredByName?: string | null;
  clientInfo: ProposalClientInfo;
  template: ProposalStudioTemplate;
  customContractText?: string | null;
  customWhatsappCopy?: string | null;
  proposalUrl?: string | null;
  createdAt?: string;
}): ProposalDocument {
  const now = new Date();
  const nowIso = now.toISOString();
  const token =
    params.token && isValidProposalToken(params.token) ? params.token : generateProposalToken();
  const selectedPlan: ProposalPlanChoice =
    params.selectedPlan === "option_b" ? "option_b" : "option_a";
  const paymentMode: ProposalPaymentMode =
    params.paymentMode === "pix" || params.paymentMode === "installments"
      ? params.paymentMode
      : "split_50_50";
  const status: ProposalStatus =
    params.status === "sent" || params.status === "approved" ? params.status : "draft";

  const template = normalizeProposalTemplate(params.template);
  const clientInfo = normalizeProposalClientInfo(params.clientInfo);
  const applyReferralDiscount = Boolean(params.applyReferralDiscount);
  const pricing = calculateProposalPricing({
    template,
    selectedPlan,
    applyReferralDiscount,
  });

  const createdAt = params.createdAt || nowIso;
  const expiresDate = new Date(Date.parse(createdAt) + template.validityDays * 24 * 60 * 60 * 1000);
  const expiresAt = Number.isFinite(expiresDate.getTime())
    ? expiresDate.toISOString()
    : new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000).toISOString();

  const contractText =
    typeof params.customContractText === "string" && params.customContractText.trim().length > 0
      ? params.customContractText.slice(0, 25000)
      : renderGovBrContract({
          template,
          clientInfo,
          pricing,
          selectedPlan,
          paymentMode,
          issuedAtIso: createdAt,
        });

  const whatsappCopy =
    typeof params.customWhatsappCopy === "string" && params.customWhatsappCopy.trim().length > 0
      ? params.customWhatsappCopy.slice(0, 5000)
      : generateProposalWhatsAppCopy({
          template,
          clientInfo,
          pricing,
          selectedPlan,
          proposalUrl: params.proposalUrl,
        });

  const resolvedLeadId =
    params.leadId !== undefined && params.leadId !== null && String(params.leadId).trim()
      ? String(params.leadId).trim()
      : clientInfo.leadId !== undefined && clientInfo.leadId !== null && String(clientInfo.leadId).trim()
        ? String(clientInfo.leadId).trim()
        : null;

  const resolvedRemoteJid =
    typeof params.remoteJid === "string" && params.remoteJid.trim()
      ? params.remoteJid.trim()
      : clientInfo.remoteJid || null;

  return {
    token,
    clientId: params.clientId,
    leadId: resolvedLeadId,
    remoteJid: resolvedRemoteJid,
    status,
    selectedPlan,
    paymentMode,
    applyReferralDiscount,
    referredByName: params.referredByName?.trim().slice(0, 140) || null,
    clientInfo: {
      ...clientInfo,
      leadId: resolvedLeadId,
      remoteJid: resolvedRemoteJid,
    },
    template,
    pricing,
    contractText,
    whatsappCopy,
    createdAt,
    updatedAt: nowIso,
    expiresAt,
  };
}
