import crypto from "crypto";
import { supabaseAdmin } from "@/lib/supabase_admin";
import {
  calculateProposalPricing,
  createDefaultProposalTemplate,
  generateProposalWhatsAppCopy,
  isValidProposalToken,
  normalizeProposalClientInfo,
  normalizeProposalTemplate,
  proposalDocKey,
  proposalIndexKey,
  proposalTemplateKey,
  renderGovBrContract,
  type ProposalClientInfo,
  type ProposalDocument,
  type ProposalIndexEntry,
  type ProposalPaymentMode,
  type ProposalPlanChoice,
  type ProposalStatus,
  type ProposalStudioTemplate,
} from "@/lib/proposals-shared";

export * from "@/lib/proposals-shared";

export function generateProposalToken(): string {
  return crypto.randomBytes(12).toString("base64url");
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
