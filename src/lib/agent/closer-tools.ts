import { SchemaType } from "@google/generative-ai";
import type { AiFunctionDecl } from "@/lib/ai-provider";
import { supabaseAdmin } from "@/lib/supabase_admin";
import {
  buildProposalDocument,
  getProposalTemplateForClient,
  proposalTemplateKey,
  roundMoney,
  saveProposalDocument,
  type ProposalPaymentMode,
  type ProposalPlanChoice,
  type ProposalStudioTemplate,
} from "@/lib/proposals";
import { formatBrl } from "@/lib/proposals-shared";
import { maskJid } from "@/lib/pii";
import { buildLeadJidCandidates } from "@/lib/jid-utils";
import type { CallLogEntry } from "@/lib/agent/rag-tool";

export interface CloserProposalTier {
  id: string;
  name: string;
  badge?: string;
  isRecommended?: boolean;
  fullPriceBrl: number;
  summary: string;
  highlights: string[];
}

export interface CloserProposalTemplate extends ProposalStudioTemplate {
  tiers?: CloserProposalTier[];
  visualMenuImageUrl?: string | null;
  selectedAddonIds?: string[];
}

export interface BuildCloserToolDeclarationsParams {
  isSiteSeller: boolean;
  autonomousCloserMode?: string | null;
  allowDirectContractInChat?: boolean;
}

const STARTING_FROM_REGEX = /\ba\s+partir\s+de\b/gi;

const CASH_REWARD_FORBIDDEN_REGEX =
  /\b(dinheiro|cashback|cash|money|esp[eé]cie|reais\s+em\s+conta|transfer[eê]ncia\s+banc[aá]ria|dep[oó]sito|saque|comiss[aã]o\s+em\s+dinheiro|valor\s+em\s+dinheiro)\b/i;

const PIX_REWARD_FORBIDDEN_REGEX = /\bpix\b/i;

function sanitizeNoStartingFrom(text: string): string {
  return String(text || "")
    .replace(STARTING_FROM_REGEX, "valor fechado de")
    .replace(/\s{2,}/g, " ")
    .trim();
}

export function resolvePublicAppBaseUrl(): string {
  const explicit =
    process.env.NEXT_PUBLIC_APP_URL?.trim() ||
    process.env.APP_URL?.trim() ||
    process.env.NEXTAUTH_URL?.trim() ||
    "";
  if (explicit) return explicit.replace(/\/$/, "");
  const vercelUrl = process.env.VERCEL_URL?.trim() || "";
  if (vercelUrl) {
    return vercelUrl.startsWith("http") ? vercelUrl.replace(/\/$/, "") : `https://${vercelUrl.replace(/\/$/, "")}`;
  }
  return "";
}

export function resolveVisualMenuImageUrl(rawUrl: unknown): string | null {
  if (typeof rawUrl !== "string") return null;
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  if (trimmed.startsWith("/")) {
    const base = resolvePublicAppBaseUrl();
    return base ? `${base}${trimmed}` : trimmed;
  }
  return null;
}

/**
 * Declarações constantes de ferramentas da Sarah Closer (prefixo cache-friendly).
 * Retorna array vazio para Academia ou qualquer `autonomousCloserMode !== "sites_method"`.
 */
export function buildCloserFunctionDeclarations(
  params: BuildCloserToolDeclarationsParams,
): AiFunctionDecl[] {
  if (!params.isSiteSeller || params.autonomousCloserMode !== "sites_method") {
    return [];
  }

  const declarations: AiFunctionDecl[] = [
    {
      name: "consultar_cardapio_proposta",
      description:
        "Consulta o cardápio comercial oficial do tenant com os 3 Caminhos (valores cheios consolidados, PROIBIDO dizer 'a partir de'), desconto Pix (-10%), parcelamento (2x-3x sem juros, até 12x), prazo de 7 dias úteis e URL da imagem oficial do cardápio quando configurada. Chame SEMPRE antes de falar valores.",
      parameters: {
        type: SchemaType.OBJECT,
        properties: {
          foco_opcional: {
            type: SchemaType.STRING,
            description: "Opcional: dúvida específica do cliente (ex: 'pix', 'parcelamento', 'manutencao', 'prazo').",
          },
        },
      },
    },
    {
      name: "registrar_indicacao",
      description:
        "Registra indicação opt-in feita pelo lead no programa de indicação. A recompensa é EXCLUSIVAMENTE em crédito ou desconto acumulável (NUNCA dinheiro/cashback).",
      parameters: {
        type: SchemaType.OBJECT,
        properties: {
          nome_indicado: {
            type: SchemaType.STRING,
            description: "Nome do contato ou empresa indicada pelo lead.",
          },
          contato_indicado: {
            type: SchemaType.STRING,
            description: "Telefone/WhatsApp ou @instagram da pessoa/empresa indicada (se informado).",
          },
          empresa_indicada: {
            type: SchemaType.STRING,
            description: "Nome da empresa indicada (se informado).",
          },
          tipo_recompensa: {
            type: SchemaType.STRING,
            description: "Modalidade de benefício: 'credito_acumulavel' ou 'desconto_acumulavel'. Nunca dinheiro.",
          },
          observacoes: {
            type: SchemaType.STRING,
            description: "Notas curtas sobre a indicação opt-in.",
          },
        },
        required: ["nome_indicado"],
      },
    },
  ];

  if (params.allowDirectContractInChat === true) {
    declarations.push({
      name: "gerar_proposta_contrato",
      description:
        "Gera link de proposta comercial com contrato Gov.br para envio direto no chat (somente quando habilitado pelo operador; o fluxo padrão é agendar a reunião de 15 min).",
      parameters: {
        type: SchemaType.OBJECT,
        properties: {
          caminho_escolhido: {
            type: SchemaType.STRING,
            enum: ["essencial", "profissional", "completo"],
            description: "Caminho escolhido pelo cliente: 'essencial', 'profissional' ou 'completo'.",
          },
          modo_pagamento: {
            type: SchemaType.STRING,
            description: "Forma de pagamento: 'pix', 'split_50_50' ou 'installments'.",
          },
          observacoes: {
            type: SchemaType.STRING,
            description: "Resumo comercial para constar na proposta.",
          },
        },
      },
    });
  }

  return declarations;
}

async function readRawTenantTemplateFromDb(clientId: string): Promise<Record<string, unknown> | null> {
  if (!clientId || !supabaseAdmin) return null;
  try {
    const { data, error } = await supabaseAdmin
      .from("app_settings")
      .select("value")
      .eq("key", proposalTemplateKey(clientId))
      .maybeSingle();
    if (error || typeof data?.value !== "string" || !data.value.trim()) return null;
    const parsed = JSON.parse(data.value) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function normalizeRawTiers(rawTiers: unknown): CloserProposalTier[] {
  if (!Array.isArray(rawTiers)) return [];
  const tiers: CloserProposalTier[] = [];
  for (let i = 0; i < Math.min(rawTiers.length, 6); i++) {
    const item = rawTiers[i];
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    const name = sanitizeNoStartingFrom(typeof rec.name === "string" ? rec.name : "");
    const price = Number(rec.fullPriceBrl ?? rec.price ?? 0);
    if (!name || !Number.isFinite(price) || price <= 0) continue;
    const highlights = Array.isArray(rec.highlights)
      ? rec.highlights
          .filter((h): h is string => typeof h === "string" && h.trim().length > 0)
          .map((h) => sanitizeNoStartingFrom(h))
      : [];
    tiers.push({
      id: typeof rec.id === "string" && rec.id.trim() ? rec.id.trim() : `caminho_${i + 1}`,
      name,
      badge: typeof rec.badge === "string" && rec.badge.trim() ? sanitizeNoStartingFrom(rec.badge) : undefined,
      isRecommended: typeof rec.isRecommended === "boolean" ? rec.isRecommended : i === 1,
      fullPriceBrl: roundMoney(price),
      summary: sanitizeNoStartingFrom(typeof rec.summary === "string" ? rec.summary : ""),
      highlights,
    });
  }
  if (tiers.length === 3 && !tiers.some((t) => t.isRecommended)) {
    tiers[1].isRecommended = true;
    tiers[1].badge = tiers[1].badge || "RECOMENDADO";
  }
  return tiers;
}

function deriveTiersFromTemplate(template: CloserProposalTemplate): CloserProposalTier[] {
  const explicitTiers = normalizeRawTiers(template.tiers);
  if (explicitTiers.length > 0) return explicitTiers;

  const base = roundMoney(Math.max(0, Number(template.siteBasePrice || 0)));
  if (base <= 0) return [];

  const oneTimeAddons = (template.addons || []).filter(
    (a) => a.billingCycle === "one_time" && Number(a.price) > 0,
  );
  const monthlyAddons = (template.addons || []).filter(
    (a) => a.billingCycle === "monthly" && Number(a.price) > 0,
  );
  const gmnAddon = oneTimeAddons.find((a) => a.serviceTag === "google_meu_negocio") || oneTimeAddons[0];
  const gmnPrice = gmnAddon ? roundMoney(gmnAddon.price) : 0;
  const maintenancePrice = roundMoney(Math.max(0, Number(template.maintenanceMonthlyPrice || 0)));
  const topAddon = monthlyAddons[0];
  const topAddonPrice = topAddon ? roundMoney(topAddon.price) : maintenancePrice;

  const path2Price = roundMoney(base + gmnPrice);
  const path3Price = roundMoney(path2Price + topAddonPrice);

  return [
    {
      id: "essencial",
      name: sanitizeNoStartingFrom(template.optionATitle || "Caminho 1 — Essencial"),
      isRecommended: false,
      fullPriceBrl: base,
      summary: sanitizeNoStartingFrom(
        template.optionADescription ||
          "Site sob medida focado em conversão no WhatsApp, sem mensalidade obrigatória e domínio no seu CPF/CNPJ.",
      ),
      highlights: (template.optionAIncludes || []).slice(0, 4).map(sanitizeNoStartingFrom),
    },
    {
      id: "profissional",
      name: "Caminho 2 — Profissional (Site + Presença Local)",
      badge: "RECOMENDADO",
      isRecommended: true,
      fullPriceBrl: path2Price,
      summary: sanitizeNoStartingFrom(
        gmnAddon
          ? `Inclui ${template.optionATitle} + ${gmnAddon.title}${maintenancePrice > 0 ? ` (manutenção opcional ${formatBrl(maintenancePrice)}/mês sem fidelidade)` : ""}.`
          : template.optionBDescription ||
              "Estrutura completa para dominar buscas locais no Google e converter direto no WhatsApp.",
      ),
      highlights: [
        ...(template.optionAIncludes || []).slice(0, 3).map(sanitizeNoStartingFrom),
        ...(gmnAddon ? [sanitizeNoStartingFrom(gmnAddon.title)] : []),
      ],
    },
    {
      id: "completo",
      name: "Caminho 3 — Completo (Aceleração & Autoridade)",
      isRecommended: false,
      fullPriceBrl: path3Price,
      summary: sanitizeNoStartingFrom(
        topAddon
          ? `Pacote completo com Site Sob Medida${gmnAddon ? ` + ${gmnAddon.title}` : ""} + ${topAddon.title}.`
          : "Pacote completo com máxima presença digital e acompanhamento prioritário.",
      ),
      highlights: [
        ...(template.optionAIncludes || []).slice(0, 2).map(sanitizeNoStartingFrom),
        ...(gmnAddon ? [sanitizeNoStartingFrom(gmnAddon.title)] : []),
        ...(topAddon ? [sanitizeNoStartingFrom(topAddon.title)] : []),
      ],
    },
  ];
}

export interface ConsultarCardapioContext {
  clientId: string;
  onValidImageUrl?: (url: string) => void;
  loadTemplate?: (clientId: string) => Promise<CloserProposalTemplate | null>;
  callLogs?: CallLogEntry[];
}

async function loadCloserTemplateWithTiers(
  clientId: string,
  loadTemplate?: (clientId: string) => Promise<CloserProposalTemplate | null>,
): Promise<CloserProposalTemplate | null> {
  if (loadTemplate) {
    return loadTemplate(clientId);
  }
  const [rawDbObj, baseTemplate] = await Promise.all([
    readRawTenantTemplateFromDb(clientId),
    getProposalTemplateForClient(clientId, { isGenericTenant: false }),
  ]);
  const rawTiers = rawDbObj ? normalizeRawTiers(rawDbObj.tiers) : [];
  const rawVisualUrl =
    rawDbObj && typeof rawDbObj.visualMenuImageUrl === "string"
      ? rawDbObj.visualMenuImageUrl
      : (baseTemplate as CloserProposalTemplate).visualMenuImageUrl ?? null;

  return {
    ...baseTemplate,
    ...(rawTiers.length > 0 ? { tiers: rawTiers } : {}),
    visualMenuImageUrl: rawVisualUrl,
  };
}

export type CloserTierChoice = "essencial" | "profissional" | "completo";

export interface ResolvedCloserTierSelection {
  tierId: CloserTierChoice;
  tierIndex: number;
  matchedTier: CloserProposalTier | null;
  selectedPlan: ProposalPlanChoice;
}

export function resolveCloserTierSelection(
  rawPath: unknown,
  tiers: CloserProposalTier[],
): ResolvedCloserTierSelection {
  const normalized = String(rawPath || "")
    .trim()
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "");

  let tierIndex = 0;
  let tierId: CloserTierChoice = "essencial";

  if (
    normalized === "completo" ||
    normalized.includes("comp") ||
    normalized.includes("autoridade") ||
    normalized.includes("aceleracao") ||
    normalized === "caminho_3" ||
    normalized === "caminho 3" ||
    normalized === "3" ||
    normalized === "option_b"
  ) {
    tierIndex = 2;
    tierId = "completo";
  } else if (
    normalized === "profissional" ||
    normalized.includes("prof") ||
    normalized.includes("recomend") ||
    normalized.includes("presenca") ||
    normalized === "caminho_2" ||
    normalized === "caminho 2" ||
    normalized === "2"
  ) {
    tierIndex = 1;
    tierId = "profissional";
  } else if (normalized) {
    const byIdOrName = tiers.findIndex((t) => {
      const tid = String(t.id || "").toLowerCase();
      const tname = String(t.name || "")
        .toLowerCase()
        .normalize("NFD")
        .replace(/[\u0300-\u036f]/g, "");
      return tid === normalized || (tname && (tname === normalized || tname.includes(normalized)));
    });
    if (byIdOrName === 1) {
      tierIndex = 1;
      tierId = "profissional";
    } else if (byIdOrName >= 2) {
      tierIndex = 2;
      tierId = "completo";
    }
  }

  const matchedTier = tiers[tierIndex] ?? null;
  const selectedPlan: ProposalPlanChoice = tierId === "completo" ? "option_b" : "option_a";
  return { tierId, tierIndex, matchedTier, selectedPlan };
}

export async function executeConsultarCardapioProposta(
  ctx: ConsultarCardapioContext,
): Promise<Record<string, unknown>> {
  const { clientId, onValidImageUrl, loadTemplate, callLogs } = ctx;
  if (!clientId) {
    return {
      success: false,
      configured: false,
      error: "Tenant não identificado para consultar o cardápio comercial.",
    };
  }

  const template = await loadCloserTemplateWithTiers(clientId, loadTemplate);

  if (!template) {
    return {
      success: false,
      configured: false,
      tiers: [],
      message:
        "Cardápio comercial ainda não configurado para este tenant. NÃO invente valores — conduza para a reunião de 15 min.",
    };
  }

  const tiers = deriveTiersFromTemplate(template);
  if (tiers.length === 0) {
    return {
      success: false,
      configured: false,
      tiers: [],
      message:
        "Template sem valores configurados no banco de dados. NÃO chute preços — conduza para a reunião de 15 min.",
    };
  }

  const pixDiscountPercent = Math.max(0, Math.min(80, Number(template.pixDiscountPercent ?? 10)));
  const interestFreeInstallments = Math.max(1, Math.round(Number(template.interestFreeInstallments ?? 3)));
  const maxInstallments = Math.max(interestFreeInstallments, Math.round(Number(template.maxInstallments ?? 12)));
  const deliveryBusinessDays = Math.max(1, Math.round(Number(template.contractDeliveryBusinessDays ?? 7)));

  const formattedTiers = tiers.map((tier) => {
    const fullPrice = roundMoney(tier.fullPriceBrl);
    const pixTotal = roundMoney(fullPrice * (1 - pixDiscountPercent / 100));
    const interestFreeValue = roundMoney(fullPrice / interestFreeInstallments);
    return {
      id: tier.id,
      name: tier.name,
      badge: tier.badge || (tier.isRecommended ? "RECOMENDADO" : undefined),
      isRecommended: Boolean(tier.isRecommended),
      fullPriceBrl: fullPrice,
      fullPriceFormatted: formatBrl(fullPrice),
      pixDiscountPercent,
      pixTotalBrl: pixTotal,
      pixTotalFormatted: formatBrl(pixTotal),
      interestFreeInstallments,
      interestFreeInstallmentFormatted: `${interestFreeInstallments}x de ${formatBrl(interestFreeValue)} sem juros`,
      maxInstallments,
      summary: tier.summary,
      highlights: tier.highlights,
    };
  });

  const resolvedMenuUrl = resolveVisualMenuImageUrl(template.visualMenuImageUrl);
  if (resolvedMenuUrl && onValidImageUrl) {
    onValidImageUrl(resolvedMenuUrl);
  }

  callLogs?.push({
    role: "system",
    content: `[Cardápio Proposta] ${formattedTiers.length} caminho(s) lido(s)${resolvedMenuUrl ? " + imagem cardápio injetada" : ""}`,
  });

  return {
    success: true,
    configured: true,
    studioName: template.studioName,
    pricing_mode: "consolidated_full_price_only",
    forbidden_phrases: ["a partir de", "a partir de R$"],
    delivery_business_days: deliveryBusinessDays,
    delivery_rule: `${deliveryBusinessDays} dias úteis após pagamento/aprovação`,
    pix_discount_percent: pixDiscountPercent,
    interest_free_installments_label: `2x–${interestFreeInstallments}x sem juros`,
    max_installments: maxInstallments,
    domain_ownership_note: template.domainOwnershipNote,
    tiers: formattedTiers,
    visual_menu_image_url: resolvedMenuUrl,
    visual_menu_image_tag: resolvedMenuUrl ? `[IMAGEM: ${resolvedMenuUrl}]` : null,
    rules_summary:
      `Apresente os 3 Caminhos com valor cheio consolidado (destacando o do meio como Recomendado). ` +
      `PROIBIDO dizer "a partir de". Prazo oficial: ${deliveryBusinessDays} dias úteis após pagamento/aprovação. ` +
      `Pix com -${pixDiscountPercent}% e parcelamento em 2x–${interestFreeInstallments}x sem juros (até ${maxInstallments}x).` +
      (resolvedMenuUrl ? ` Inclua a tag exata [IMAGEM: ${resolvedMenuUrl}] ao final para enviar o cardápio visual.` : ""),
  };
}

export interface RegistrarIndicacaoContext {
  clientId: string;
  remoteJid: string;
  alternateJid?: string | null;
  leadId?: number | string | null;
  existingBusinessDetails?: Record<string, unknown> | null;
  isTestMode?: boolean;
  callArgs: Record<string, unknown>;
  callLogs?: CallLogEntry[];
}

export function isCashRewardAttempt(callArgs: Record<string, unknown>): boolean {
  const fieldsToInspect = [
    callArgs.tipo_recompensa,
    callArgs.recompensa,
    callArgs.reward_type,
    callArgs.reward,
    callArgs.forma_recompensa,
    callArgs.observacoes,
  ];
  for (const field of fieldsToInspect) {
    if (typeof field !== "string" || !field.trim()) continue;
    if (CASH_REWARD_FORBIDDEN_REGEX.test(field)) return true;
  }
  const rewardKindFields = [callArgs.tipo_recompensa, callArgs.recompensa, callArgs.reward_type, callArgs.reward];
  for (const field of rewardKindFields) {
    if (typeof field !== "string" || !field.trim()) continue;
    if (PIX_REWARD_FORBIDDEN_REGEX.test(field)) return true;
  }
  return false;
}

export async function executeRegistrarIndicacao(
  ctx: RegistrarIndicacaoContext,
): Promise<Record<string, unknown>> {
  const { clientId, remoteJid, alternateJid, leadId, existingBusinessDetails, isTestMode, callArgs, callLogs } = ctx;

  if (isCashRewardAttempt(callArgs)) {
    callLogs?.push({
      role: "system",
      content: "[Indicação] Bloqueada tentativa de recompensa em dinheiro/cashback",
    });
    return {
      success: false,
      blocked: true,
      reward_model: "credito_desconto_acumulavel",
      error:
        "Recompensa em dinheiro, cashback ou transferência é proibida. O programa de indicação concede exclusivamente crédito ou desconto acumulável.",
    };
  }

  const referredName = String(callArgs.nome_indicado || callArgs.empresa_indicada || "").trim().slice(0, 140);
  const referredContact = String(callArgs.contato_indicado || "").trim().slice(0, 80) || null;
  const referredCompany = String(callArgs.empresa_indicada || "").trim().slice(0, 140) || null;
  const notes = String(callArgs.observacoes || "").trim().slice(0, 400) || null;

  if (!referredName) {
    return {
      success: false,
      error: "Informe o nome ou empresa do contato indicado para registrar a indicação.",
    };
  }

  const nowIso = new Date().toISOString();
  const referrerCreditPercent = 20;
  const referredDiscountPercent = 10;

  const registration = {
    id: `ref_${Date.now().toString(36)}`,
    referredName,
    referredContact,
    referredCompany,
    rewardModel: "credito_desconto_acumulavel" as const,
    cashPayoutAllowed: false,
    referrerCreditPercent,
    referredDiscountPercent,
    optInConfirmed: true,
    notes,
    registeredAt: nowIso,
  };

  if (isTestMode) {
    callLogs?.push({
      role: "system",
      content: `[Indicação] Simulada para ${referredName} (crédito/desconto acumulável)`,
    });
    return {
      success: true,
      simulated: true,
      reward_model: "credito_desconto_acumulavel",
      referrer_credit_percent: referrerCreditPercent,
      referred_discount_percent: referredDiscountPercent,
      registration,
      message: `Modo teste: indicação de ${referredName} registrada como crédito/desconto acumulável (${referrerCreditPercent}% crédito / ${referredDiscountPercent}% desconto).`,
    };
  }

  const baseBd =
    existingBusinessDetails && typeof existingBusinessDetails === "object" && !Array.isArray(existingBusinessDetails)
      ? { ...existingBusinessDetails }
      : {};

  let resolvedLeadId = leadId ?? null;
  let dbBd: Record<string, unknown> = baseBd;

  if (supabaseAdmin && clientId) {
    if (!resolvedLeadId && remoteJid) {
      const jidCandidates = buildLeadJidCandidates(remoteJid, alternateJid);
      const baseLeadQuery = supabaseAdmin
        .from("leads_extraidos")
        .select("id, business_details")
        .eq("client_id", clientId);
      const { data: foundLead } = await (
        jidCandidates.length > 1
          ? baseLeadQuery.in("remoteJid", jidCandidates)
          : baseLeadQuery.eq("remoteJid", jidCandidates[0] || remoteJid)
      )
        .limit(1)
        .maybeSingle();
      if (foundLead?.id) {
        resolvedLeadId = foundLead.id as number | string;
        if (foundLead.business_details && typeof foundLead.business_details === "object") {
          dbBd = { ...(foundLead.business_details as Record<string, unknown>) };
        }
      }
    }

    const existingRegs = Array.isArray(dbBd.referral_registrations)
      ? (dbBd.referral_registrations as Array<Record<string, unknown>>)
      : [];
    const existingRefMeta =
      dbBd.referral && typeof dbBd.referral === "object" && !Array.isArray(dbBd.referral)
        ? (dbBd.referral as Record<string, unknown>)
        : {};

    const nextBd: Record<string, unknown> = {
      ...dbBd,
      referral: {
        ...existingRefMeta,
        rewardModel: "credito_desconto_acumulavel",
        cashPayoutAllowed: false,
        optInAt: nowIso,
        referrerCreditPct: referrerCreditPercent,
        referredDiscountPct: referredDiscountPercent,
      },
      referral_registrations: [...existingRegs.slice(-49), registration],
    };

    if (resolvedLeadId) {
      const { error } = await supabaseAdmin
        .from("leads_extraidos")
        .update({ business_details: nextBd, updated_at: nowIso })
        .eq("id", resolvedLeadId)
        .eq("client_id", clientId);
      if (error) {
        return { success: false, error: error.message };
      }
    }
  }

  callLogs?.push({
    role: "system",
    content: `[Indicação] Registrada (${referredName}) — crédito/desconto acumulável`,
  });

  return {
    success: true,
    reward_model: "credito_desconto_acumulavel",
    referrer_credit_percent: referrerCreditPercent,
    referred_discount_percent: referredDiscountPercent,
    registration,
    message: `Indicação de ${referredName} registrada com sucesso no sistema de crédito/desconto acumulável (${referrerCreditPercent}% de crédito para quem indica e ${referredDiscountPercent}% de desconto para o indicado — nunca dinheiro).`,
  };
}

export interface GerarPropostaContratoContext {
  allowDirectContractInChat: boolean;
  clientId: string;
  remoteJid: string;
  alternateJid?: string | null;
  leadRow: Record<string, unknown> | null;
  contactRow: Record<string, unknown> | null;
  isTestMode?: boolean;
  callArgs: Record<string, unknown>;
  callLogs?: CallLogEntry[];
}

function buildTemplateForCloserTier(
  template: CloserProposalTemplate,
  selection: ResolvedCloserTierSelection,
): ProposalStudioTemplate {
  const { tierId, matchedTier } = selection;
  if (!matchedTier) return template;

  // Isola o valor cheio consolidado do caminho escolhido sem somar addons/manutenção duplicados.
  const sanitizedAddons = (template.addons || []).map((addon) =>
    addon.billingCycle === "credit" ? addon : { ...addon, selected: false },
  );
  const tierIncludes =
    matchedTier.highlights.length > 0 ? matchedTier.highlights : template.optionAIncludes;

  if (tierId === "completo") {
    return {
      ...template,
      siteBasePrice: matchedTier.fullPriceBrl,
      optionBTitle: matchedTier.name,
      optionBDescription: matchedTier.summary || template.optionBDescription,
      optionAIncludes: tierIncludes,
      addons: sanitizedAddons,
    };
  }

  return {
    ...template,
    siteBasePrice: matchedTier.fullPriceBrl,
    optionATitle: matchedTier.name,
    optionADescription: matchedTier.summary || template.optionADescription,
    optionAIncludes: tierIncludes,
    addons: sanitizedAddons,
  };
}

export async function executeGerarPropostaContrato(
  ctx: GerarPropostaContratoContext,
): Promise<Record<string, unknown>> {
  const { allowDirectContractInChat, clientId, remoteJid, leadRow, contactRow, isTestMode, callArgs, callLogs } = ctx;

  if (!allowDirectContractInChat) {
    return {
      success: false,
      blocked: true,
      error:
        "Geração direta de contrato no chat está desativada no modo sites_method. Conduza para a reunião rápida de 15 min via agendar_reuniao_fechamento.",
    };
  }

  const rawPayment = String(callArgs.modo_pagamento || "").trim().toLowerCase();
  const paymentMode: ProposalPaymentMode =
    rawPayment === "pix" || rawPayment === "installments" ? rawPayment : "split_50_50";

  if (isTestMode) {
    const selection = resolveCloserTierSelection(callArgs.caminho_escolhido, []);
    callLogs?.push({
      role: "system",
      content: `[Proposta Contrato] Simulada no modo teste (${selection.tierId})`,
    });
    return {
      success: true,
      simulated: true,
      selected_tier: selection.tierId,
      selected_plan: selection.selectedPlan,
      tier_name: selection.tierId,
      payment_mode: paymentMode,
      message: "Modo teste: geração de proposta/contrato simulada com sucesso.",
    };
  }

  const templateWithTiers =
    (await loadCloserTemplateWithTiers(clientId)) ??
    (await getProposalTemplateForClient(clientId, { isGenericTenant: false }));
  const tiers = deriveTiersFromTemplate(templateWithTiers);
  const selection = resolveCloserTierSelection(callArgs.caminho_escolhido, tiers);
  const effectiveTemplate = buildTemplateForCloserTier(templateWithTiers, selection);

  const baseUrl = resolvePublicAppBaseUrl();
  const doc = buildProposalDocument({
    clientId,
    leadId: (leadRow?.id as string | number | undefined) ?? null,
    remoteJid,
    status: "sent",
    selectedPlan: selection.selectedPlan,
    paymentMode,
    clientInfo: {
      leadId: (leadRow?.id as string | number | undefined) ?? null,
      remoteJid,
      contactName: String(leadRow?.owner_name || contactRow?.push_name || ""),
      companyName: String(leadRow?.nome_negocio || ""),
      document: "",
      phone: String(leadRow?.telefone || remoteJid.replace(/@.*$/, "")),
      email: String(leadRow?.email || ""),
      address: String(leadRow?.endereco || ""),
      niche: String(leadRow?.ramo_negocio || leadRow?.categoria || ""),
    },
    template: effectiveTemplate,
    isGenericTenant: false,
  });

  await saveProposalDocument(doc);
  const proposalUrl = baseUrl ? `${baseUrl}/proposta/${doc.token}` : `/proposta/${doc.token}`;
  callLogs?.push({
    role: "system",
    content: `[Proposta Contrato] Gerada (${doc.token}, caminho=${selection.tierId})`,
  });

  return {
    success: true,
    token: doc.token,
    proposal_url: proposalUrl,
    status: doc.status,
    selected_tier: selection.tierId,
    selected_plan: doc.selectedPlan,
    tier_name: selection.matchedTier?.name ?? selection.tierId,
    full_price_brl: doc.pricing.oneTimeTotal,
    payment_mode: paymentMode,
    message: `Proposta e contrato Gov.br gerados (${selection.tierId}): ${proposalUrl}`,
  };
}

const CUSTOMER_PARTNER_CUE_REGEX =
  /\b(?:falar|conversar|ver|validar|alinhar|decidir|consultar|mostrar|passar|depende|preciso|vou\s+ver)\b[\s\S]{0,45}\b(s[oó]ci[oa]s?|marido|esposa|mulher|c[oô]njuge|companheir[oa]|parceir[oa]|fam[ií]lia)\b|\b(s[oó]ci[oa]s?|marido|esposa|c[oô]njuge)\b/i;

const ASSISTANT_PARTNER_MENTION_REGEX =
  /\b(s[oó]ci[oa]s?|marido|esposa|c[oô]njuge|companheir[oa]|parceir[oa])\b/i;

const ASSISTANT_PARTNER_PITCH_REGEX =
  /\b(?:resum\w*|mostrar|apresentar|alinhar|decidir|conversar|validar|levar|explicar|passar)\b[\s\S]{0,45}\b(s[oó]ci[oa]s?|marido|esposa|c[oô]njuge|companheir[oa]|parceir[oa])\b/i;

export function detectPartnerObjectionForPtt(params: {
  customerText?: string | null;
  assistantText?: string | null;
}): { matched: boolean; reason: string | null } {
  const customer = String(params.customerText || "").trim();
  const assistant = String(params.assistantText || "").trim();

  if (!assistant || !ASSISTANT_PARTNER_MENTION_REGEX.test(assistant)) {
    return { matched: false, reason: null };
  }

  const customerRaisedPartner = customer ? CUSTOMER_PARTNER_CUE_REGEX.test(customer) : false;
  const assistantAddressesPartner = ASSISTANT_PARTNER_PITCH_REGEX.test(assistant);

  if (customerRaisedPartner || assistantAddressesPartner) {
    return {
      matched: true,
      reason: customerRaisedPartner ? "customer_and_assistant_partner_objection" : "assistant_partner_objection_pitch",
    };
  }

  return { matched: false, reason: null };
}

export function hasPartnerPttAlreadySent(
  businessDetails?: Record<string, unknown> | null,
  sessionVariables?: Record<string, unknown> | null,
): boolean {
  const bdSent =
    businessDetails && typeof businessDetails === "object"
      ? Boolean(businessDetails.partner_ptt_sent_at)
      : false;
  const sessSent =
    sessionVariables && typeof sessionVariables === "object"
      ? Boolean(sessionVariables.partner_ptt_sent_at)
      : false;
  return bdSent || sessSent;
}

export interface PartnerObjectionPttDecisionParams {
  isSiteSeller: boolean;
  autonomousCloserMode?: string | null;
  partnerObjectionPttEnabled: boolean;
  isInstagramChannel: boolean;
  isTestMode: boolean;
  answerHasAnyImages: boolean;
  businessDetails?: Record<string, unknown> | null;
  sessionVariables?: Record<string, unknown> | null;
  customerText?: string | null;
  assistantText?: string | null;
}

export function shouldTriggerPartnerObjectionPtt(
  params: PartnerObjectionPttDecisionParams,
): { shouldTrigger: boolean; reason: string } {
  if (!params.partnerObjectionPttEnabled) {
    return { shouldTrigger: false, reason: "flag_disabled" };
  }
  if (!params.isSiteSeller || params.autonomousCloserMode !== "sites_method") {
    return { shouldTrigger: false, reason: "not_sites_method" };
  }
  if (params.isInstagramChannel) {
    return { shouldTrigger: false, reason: "instagram_channel_blocked" };
  }
  if (params.isTestMode) {
    return { shouldTrigger: false, reason: "test_mode" };
  }
  if (params.answerHasAnyImages) {
    return { shouldTrigger: false, reason: "answer_has_images" };
  }
  if (hasPartnerPttAlreadySent(params.businessDetails, params.sessionVariables)) {
    return { shouldTrigger: false, reason: "already_sent_in_session" };
  }

  const detection = detectPartnerObjectionForPtt({
    customerText: params.customerText,
    assistantText: params.assistantText,
  });
  if (!detection.matched) {
    return { shouldTrigger: false, reason: "no_partner_objection_detected" };
  }

  return { shouldTrigger: true, reason: detection.reason || "partner_objection_matched" };
}

/**
 * Fallback leve de briefing quando `calendar-tools.ts` ainda estiver em merge paralelo.
 */
export function buildFallbackClosingMeetingBriefing(params: {
  horario: string;
  resumo: string;
  remoteJid: string;
  isInstagramChannel: boolean;
  leadRow: Record<string, unknown> | null;
  contactRow: Record<string, unknown> | null;
}): Record<string, unknown> {
  const { horario, resumo, remoteJid, isInstagramChannel, leadRow, contactRow } = params;
  const rawPhone = String(leadRow?.telefone || remoteJid.replace(/@.*$/, "") || "");
  const maskedPhone = isInstagramChannel ? maskJid(remoteJid) : maskJid(rawPhone);
  const bd =
    leadRow?.business_details && typeof leadRow.business_details === "object"
      ? (leadRow.business_details as Record<string, unknown>)
      : {};

  return {
    lead: {
      decisor: String(leadRow?.owner_name || contactRow?.push_name || "Decisor"),
      empresa: String(leadRow?.nome_negocio || contactRow?.push_name || "Empresa"),
      ramo: String(leadRow?.ramo_negocio || leadRow?.categoria || ""),
      canal: isInstagramChannel ? "instagram" : "whatsapp",
      contatoMascarado: maskedPhone,
    },
    dorDiagnostico: {
      resumo: resumo || "Alinhamento final e fechamento da proposta.",
      websiteAtual: String(leadRow?.website || ""),
    },
    previaEngajamento: {
      linkPrevia: leadRow?.link_previa || null,
      previaStatus: leadRow?.previa_status || null,
    },
    objecoesTratadas: {
      partnerPttSent: Boolean(bd.partner_ptt_sent_at),
    },
    interesseComercial: {
      servicosInteresse: Array.isArray(bd.servicos_interesse) ? bd.servicos_interesse : [],
      indicacao: bd.referral || null,
    },
    acessoRapido: {
      horarioCombinado: horario,
      duracaoMinutos: 15,
      chatDeepLink: `/chat?jid=${encodeURIComponent(remoteJid)}`,
    },
  };
}
