import crypto from "crypto";
import { supabaseAdmin } from "@/lib/supabase_admin";
import { isClientAdminCached } from "@/lib/saas-limits";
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
  return crypto.randomBytes(24).toString("base64url");
}

function getProposalMenuSigningSecret(): string {
  const configured =
    process.env.PROPOSAL_MENU_SECRET ||
    process.env.INTERNAL_SECRET ||
    process.env.AUTH_SECRET ||
    process.env.SUPABASE_SERVICE_ROLE_KEY ||
    "";
  if (configured) return configured;
  if (process.env.NODE_ENV !== "production") {
    return "dev-test-proposal-menu-hmac-secret";
  }
  throw new Error("PROPOSAL_MENU_SECRET ou AUTH_SECRET ausente — não é possível assinar cardápio PNG.");
}

export function signProposalMenuImageParams(clientId: string, version: string): string {
  const secret = getProposalMenuSigningSecret();
  return crypto
    .createHmac("sha256", secret)
    .update(`menu-png:v1:${clientId}:${version}`)
    .digest("hex");
}

export function verifyProposalMenuImageSignature(
  clientId: string,
  version: string,
  sig: string,
): boolean {
  if (!clientId || !version || !sig) return false;
  try {
    const expected = signProposalMenuImageParams(clientId, version);
    const a = Buffer.from(expected, "utf8");
    const b = Buffer.from(sig.trim(), "utf8");
    if (a.length !== b.length) return false;
    return crypto.timingSafeEqual(a, b);
  } catch {
    return false;
  }
}

export function buildSignedProposalMenuImageUrl(
  clientId: string,
  version = String(Date.now()),
): string {
  const sig = signProposalMenuImageParams(clientId, version);
  const params = new URLSearchParams({
    clientId,
    v: version,
    sig,
  });
  return `/api/proposals/menu-image?${params.toString()}`;
}

function safeJsonParse<T>(raw: unknown): T | null {
  if (typeof raw !== "string" || !raw.trim()) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

export async function getProposalTemplateForClient(
  clientId: string,
  opts?: { isGenericTenant?: boolean },
): Promise<ProposalStudioTemplate> {
  const resolveGenericFlag = async (): Promise<boolean> => {
    if (opts?.isGenericTenant !== undefined) return opts.isGenericTenant;
    const isAdmin = clientId ? await isClientAdminCached(clientId).catch(() => false) : false;
    return !isAdmin;
  };

  if (!supabaseAdmin || !clientId) {
    return createDefaultProposalTemplate({ isGenericTenant: await resolveGenericFlag() });
  }
  const { data, error } = await supabaseAdmin
    .from("app_settings")
    .select("value")
    .eq("key", proposalTemplateKey(clientId))
    .maybeSingle();

  const isGenericTenant = await resolveGenericFlag();
  if (error || !data?.value) {
    return createDefaultProposalTemplate({ isGenericTenant });
  }
  const parsed = safeJsonParse<unknown>(data.value);
  return normalizeProposalTemplate(parsed, { isGenericTenant });
}

export async function saveProposalTemplateForClient(
  clientId: string,
  templateInput: unknown,
  opts?: { isGenericTenant?: boolean },
): Promise<ProposalStudioTemplate> {
  const isGenericTenant =
    opts?.isGenericTenant !== undefined
      ? opts.isGenericTenant
      : !(clientId ? await isClientAdminCached(clientId).catch(() => false) : false);
  const normalized = normalizeProposalTemplate(templateInput, { isGenericTenant });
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

function proposalIndexItemKey(clientId: string, token: string): string {
  return `proposal_idx:${clientId}:${token}`;
}

export async function getProposalIndexForClient(clientId: string): Promise<ProposalIndexEntry[]> {
  if (!supabaseAdmin || !clientId) return [];
  const byToken = new Map<string, ProposalIndexEntry>();

  try {
    type LikeChain = {
      order?: (col: string, opts?: { ascending?: boolean }) => LikeChain;
      limit?: (n: number) => Promise<{ data?: Array<{ value?: string }> | null; error?: unknown }>;
      then?: PromiseLike<{ data?: Array<{ value?: string }> | null; error?: unknown }>["then"];
    };
    const baseSelect = supabaseAdmin.from("app_settings").select("key, value") as unknown as {
      like?: (col: string, pat: string) => LikeChain;
    };
    if (typeof baseSelect.like === "function") {
      let q: LikeChain = baseSelect.like("key", `proposal_idx:${clientId}:%`);
      if (typeof q.order === "function") q = q.order("updated_at", { ascending: false });
      const res = typeof q.limit === "function" ? await q.limit(500) : await (q as unknown as Promise<{ data?: Array<{ value?: string }> | null }>);
      for (const row of res?.data || []) {
        const entry = safeJsonParse<ProposalIndexEntry>(row?.value);
        if (entry && typeof entry.token === "string") {
          byToken.set(entry.token, entry);
        }
      }
    }
  } catch {
    // fallback para índice legado abaixo
  }

  const { data, error } = await supabaseAdmin
    .from("app_settings")
    .select("value")
    .eq("key", proposalIndexKey(clientId))
    .maybeSingle();
  if (!error && data?.value) {
    const parsed = safeJsonParse<unknown>(data.value);
    if (Array.isArray(parsed)) {
      for (const entry of parsed) {
        if (entry && typeof entry === "object" && typeof (entry as ProposalIndexEntry).token === "string") {
          if (!byToken.has((entry as ProposalIndexEntry).token)) {
            byToken.set((entry as ProposalIndexEntry).token, entry as ProposalIndexEntry);
          }
        }
      }
    }
  }

  return Array.from(byToken.values()).sort(
    (a, b) => Date.parse(b.updatedAt || "") - Date.parse(a.updatedAt || ""),
  );
}

async function upsertProposalIndexEntry(clientId: string, doc: ProposalDocument): Promise<void> {
  if (!supabaseAdmin) return;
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

  // Grava cada entrada em chave própria (proposal_idx:<clientId>:<token>) evitando
  // race conditions e truncamento silencioso de blobs JSON de 200 itens.
  await supabaseAdmin.from("app_settings").upsert(
    {
      key: proposalIndexItemKey(clientId, doc.token),
      value: JSON.stringify(entry),
      updated_at: doc.updatedAt,
    },
    { onConflict: "key" },
  );

  // Fallback apenas para ambientes/mocks sem suporte a `.like()`
  const probe = supabaseAdmin.from("app_settings").select("key") as unknown as { like?: unknown };
  if (typeof probe.like !== "function") {
    const existing = await getProposalIndexForClient(clientId);
    const next = [entry, ...existing.filter((item) => item.token !== doc.token)];
    await supabaseAdmin.from("app_settings").upsert(
      {
        key: proposalIndexKey(clientId),
        value: JSON.stringify(next),
        updated_at: doc.updatedAt,
      },
      { onConflict: "key" },
    );
  }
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
  isGenericTenant?: boolean;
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

  const isGenericTenant = Boolean(params.isGenericTenant);
  const template = normalizeProposalTemplate(params.template, { isGenericTenant });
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
          isGenericTenant,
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
          isGenericTenant,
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
