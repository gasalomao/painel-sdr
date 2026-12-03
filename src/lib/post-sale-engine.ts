import { supabaseAdmin } from "@/lib/supabase_admin";
import * as channel from "@/lib/channel";
import { registerAiSend, registerPendingAutomatedSend } from "@/lib/manual-send-registry";
import { maskAddress, maskCnpj, maskCpf, maskEmail, maskJid } from "@/lib/pii";
import {
  getReferralConfig,
  isWithinReferralBusinessWindow,
  type LeadReferralMetadata,
} from "@/lib/referral-engine";
import { buildTenantNichePlaybookAppSettingsKey } from "@/lib/scraper-engine";
import type { TenantNichePlaybookMap } from "@/lib/scraper-lead-enrichment";
import { maskPiiInGuidelineText, normalizeGuidelineNiche } from "@/lib/sites/learned-guidelines";

export const POST_SALE_LOCK_PREFIX = "post_sale_sent:";

export type PostSaleTriggerKey = "d3_testimonial_collab" | "d7_referral_accumulable";

export type PostSaleTriggerStatus =
  | "scheduled"
  | "sent"
  | "completed"
  | "skipped"
  | "blocked";

export interface PostSaleTrigger {
  key: PostSaleTriggerKey;
  dayOffset: number;
  scheduledFor: string;
  status: PostSaleTriggerStatus;
  channel?: string;
  title?: string;
  sentAt?: string | null;
  completedAt?: string | null;
  creditPercent?: number;
  discountPercent?: number;
  rewardMode?: "accumulable_discount";
  skipReason?: string | null;
}

export interface PostSaleSchedule {
  createdAt: string;
  appointmentId?: string | null;
  triggers: PostSaleTrigger[];
}

export interface PostSaleLeadInput {
  id: number | string;
  client_id: string;
  remoteJid?: string | null;
  nome_negocio?: string | null;
  ramo_negocio?: string | null;
  cidade?: string | null;
  estado?: string | null;
  owner_name?: string | null;
  telefone?: string | null;
  email?: string | null;
  cpf?: string | null;
  cnpj?: string | null;
  endereco?: string | null;
  status?: string | null;
  previa_status?: string | null;
  link_previa?: string | null;
  opt_out?: boolean | null;
  updated_at?: string | null;
  is_synthetic?: boolean | null;
  business_details?: Record<string, unknown> | null;
}

export interface ProvenNicheRecord {
  niche: string;
  nicheKey: string;
  city: string | null;
  leadId: number | string;
  lgpdConsent: true;
  consentAt: string;
  proofUrl: string;
  collabType: "testimonial" | "instagram_collab" | "both";
  verifiedAt: string;
}

export interface TenantNichePlaybookDocument extends Record<string, unknown> {
  provenNiches?: ProvenNicheRecord[];
}

export interface PostSaleTickResult {
  evaluated: number;
  d3Sent: number;
  d7Sent: number;
  skipped: number;
  blockedMonetary: number;
  blockedByWindow: boolean;
  windowReason?: string;
}

export interface LgpdD3ConsentParams {
  clientId: string;
  leadId: number | string;
  niche?: string | null;
  city?: string | null;
  lgpdConsent: boolean;
  consentAt?: string | null;
  proofUrl?: string | null;
  testimonialText?: string | null;
  collabType?: "testimonial" | "instagram_collab" | "both";
  now?: Date;
}

export interface LgpdD3ConsentResult {
  ok: boolean;
  provenNicheRegistered: boolean;
  provenNiche?: ProvenNicheRecord;
  provenNiches?: ProvenNicheRecord[];
  error?: string;
}

export interface LgpdPortfolioConsent {
  publicConsent?: boolean;
  consentAt?: string | null;
  proofUrl?: string | null;
  displayTitle?: string | null;
}

export interface LgpdPortfolioEntry {
  leadId: number | string;
  clientId: string;
  niche: string;
  city: string | null;
  state: string | null;
  deliveryUrl: string;
  anonymized: boolean;
  publicConsent: boolean;
  consentAt: string | null;
  proofUrl: string | null;
  displayName: string;
  ownerNameMasked: string;
  phoneMasked: string;
  cpfMasked: string;
  cnpjMasked: string;
  emailMasked: string;
  addressMasked: string;
  summary: string;
}

export type LgpdPortfolioResult =
  | { ok: true; entry: LgpdPortfolioEntry }
  | { ok: false; reason: "missing_real_delivery" | "invalid_lead"; error: string };

const FORBIDDEN_CASH_REWARD_PATTERNS: ReadonlyArray<RegExp> = [
  /\bpix\b/i,
  /\bchave\s*pix\b/i,
  /\bdinheiro\b/i,
  /\bcashback\b/i,
  /\bcash\b/i,
  /\bsaque\b/i,
  /\besp[ée]cie\b/i,
  /\btransfer[êe]ncia\s+banc[áa]ria\b/i,
  /\breembolso\s+em\s+conta\b/i,
  /\bted\b/i,
  /\bdoc\b/i,
];

const _inFlightPostSaleLocks = new Set<string>();

export function __resetPostSaleEngineLocksForTests(): void {
  _inFlightPostSaleLocks.clear();
}

function asRecord(val: unknown): Record<string, unknown> {
  return val && typeof val === "object" && !Array.isArray(val)
    ? (val as Record<string, unknown>)
    : {};
}

function asCleanString(val: unknown): string {
  return typeof val === "string" ? val.trim() : "";
}

function isSafePublicHttpUrl(raw: unknown): boolean {
  if (typeof raw !== "string") return false;
  const trimmed = raw.trim();
  if (!trimmed) return false;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return false;
    const host = parsed.hostname.toLowerCase();
    if (
      host === "localhost" ||
      host === "127.0.0.1" ||
      host === "0.0.0.0" ||
      host === "::1" ||
      host.startsWith("10.") ||
      host.startsWith("192.168.") ||
      host.startsWith("169.254.") ||
      /^172\.(1[6-9]|2\d|3[01])\./.test(host)
    ) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

export function maskPhoneNumber(phone: string | null | undefined): string {
  const clean = String(phone || "").trim();
  if (!clean) return "";
  if (clean.includes("@")) return maskJid(clean);
  const digits = clean.replace(/\D/g, "");
  if (digits.length < 8) return "***";
  return maskJid(digits);
}

export function maskPersonName(name: string | null | undefined): string {
  const clean = String(name || "").replace(/\s+/g, " ").trim();
  if (!clean) return "";
  return clean
    .split(" ")
    .filter(Boolean)
    .map((part) => {
      if (part.length <= 1) return "*";
      return `${part[0]}***`;
    })
    .join(" ");
}

/**
 * Resolve a URL real de entrega vinculada ao lead, retornando "" se não houver entrega real.
 */
export function resolveRealDeliveryUrl(lead: PostSaleLeadInput): string {
  const bd = asRecord(lead.business_details);
  if (lead.is_synthetic === true || bd.is_fake === true) return "";
  const status = asCleanString(lead.status).toLowerCase();
  if (status === "perdido") return "";

  const prodDeployment = asRecord(bd.production_deployment);
  const previewDeployment = asRecord(bd.preview_deployment);
  const prodQueue = Array.isArray(bd.production_build_queue)
    ? bd.production_build_queue.filter(
        (item): item is Record<string, unknown> =>
          Boolean(item && typeof item === "object" && !Array.isArray(item)),
      )
    : [];

  const deliveredQueueJob = prodQueue.find((job) => {
    const jStatus = asCleanString(job.status).toLowerCase();
    return (
      jStatus === "completed" ||
      jStatus === "delivered" ||
      jStatus === "published" ||
      Boolean(asCleanString(job.deliveredAt)) ||
      isSafePublicHttpUrl(job.url)
    );
  });

  const explicitFinalCandidates: unknown[] = [
    bd.final_delivery_url,
    bd.published_url,
    prodDeployment.url,
    deliveredQueueJob?.url,
  ];
  for (const candidate of explicitFinalCandidates) {
    if (isSafePublicHttpUrl(candidate)) {
      return String(candidate).trim();
    }
  }

  const hasDeliveredTimestamp = Boolean(
    asCleanString(bd.delivered_at) || asCleanString(bd.final_delivery_at),
  );
  const hasQueuedUnfinishedProd =
    prodQueue.length > 0 && !deliveredQueueJob && !hasDeliveredTimestamp;
  if (hasQueuedUnfinishedProd) {
    return "";
  }

  const fallbackCandidates: unknown[] = [lead.link_previa, previewDeployment.url];
  for (const candidate of fallbackCandidates) {
    if (isSafePublicHttpUrl(candidate)) {
      return String(candidate).trim();
    }
  }

  return "";
}

export function hasRealFinalDelivery(lead: PostSaleLeadInput): boolean {
  const deliveryUrl = resolveRealDeliveryUrl(lead);
  if (!deliveryUrl) return false;
  const bd = asRecord(lead.business_details);
  const status = asCleanString(lead.status).toLowerCase();
  const previaStatus = asCleanString(lead.previa_status).toUpperCase();
  const hasClosedOrDeliveredState =
    status === "fechado" ||
    previaStatus === "FECHADO" ||
    previaStatus === "ENTREGUE" ||
    previaStatus === "PUBLICADO" ||
    Boolean(asCleanString(bd.closed_at)) ||
    Boolean(asCleanString(bd.delivered_at)) ||
    Boolean(asCleanString(bd.final_delivery_at));

  return hasClosedOrDeliveredState;
}

/**
 * Validação rigorosa do D+7: aceita apenas desconto acumulável em mensalidade ou novos projetos,
 * bloqueando qualquer oferta em dinheiro, Pix, saque, transferência bancária ou cashback.
 */
export function validateAccumulableReferralOffer(input: {
  rewardType?: string | null;
  message?: string | null;
}): { ok: true } | { ok: false; error: string } {
  const rewardType = asCleanString(input.rewardType).toLowerCase();
  if (
    rewardType &&
    rewardType !== "accumulable_discount" &&
    rewardType !== "service_credit"
  ) {
    return {
      ok: false,
      error:
        "Recompensa bloqueada: apenas desconto acumulável em mensalidade ou novos projetos é permitido (proibido dinheiro/Pix/cashback).",
    };
  }

  const message = asCleanString(input.message);
  if (message) {
    for (const pattern of FORBIDDEN_CASH_REWARD_PATTERNS) {
      if (pattern.test(message)) {
        return {
          ok: false,
          error:
            "Mensagem D+7 bloqueada: recompensa em dinheiro, Pix ou cashback não é permitida — use apenas desconto acumulável.",
        };
      }
    }
  }

  return { ok: true };
}

/**
 * Mensagem natural D+3 (Depoimento + convite opt-in para Vídeo Collab / Reel no Instagram).
 */
export function buildD3TestimonialCollabMessage(params: {
  companyName?: string | null;
  contactName?: string | null;
  agencyInstagramHandle?: string | null;
  siteUrl?: string | null;
}): string {
  const company = asCleanString(params.companyName) || "parceiro";
  const greetingName = asCleanString(params.contactName) || company;
  const igHandleRaw = asCleanString(params.agencyInstagramHandle);
  const igHandle = igHandleRaw
    ? igHandleRaw.startsWith("@")
      ? igHandleRaw
      : `@${igHandleRaw}`
    : "nosso perfil";

  const siteMention =
    params.siteUrl && isSafePublicHttpUrl(params.siteUrl)
      ? ` com o novo site (${params.siteUrl.trim()})`
      : "";

  return [
    `Olá, ${greetingName}! Tudo bem?`,
    `Já se passaram 3 dias desde a entrega do projeto da ${company}${siteMention} e queria saber como está sendo a experiência até aqui.`,
    `Se puder compartilhar um depoimento rápido (pode ser em áudio ou texto curto) contando o que achou, ajuda muito nosso trabalho.`,
    `E um convite totalmente opcional: se fizer sentido para vocês, podemos gravar/publicar um Vídeo Collab (Reel no Instagram) marcando ${igHandle} para divulgar a ${company} junto com o novo site — só publicamos com sua autorização expressa por aqui.`,
  ].join(" ");
}

/**
 * Mensagem opt-in D+7 de indicação com desconto acumulável em mensalidade ou novos projetos.
 */
export function buildD7AccumulableReferralMessage(params: {
  companyName?: string | null;
  creditPercent?: number;
  discountPercent?: number;
}): string {
  const company = asCleanString(params.companyName) || "parceiro";
  const creditPct = Math.max(1, Math.min(100, Number(params.creditPercent ?? 20)));
  const discountPct = Math.max(1, Math.min(100, Number(params.discountPercent ?? 10)));

  return (
    `Olá, ${company}! Passando para apresentar nosso programa opcional de indicação: ` +
    `para cada empresa parceira que você indicar e fechar conosco, você ganha ${creditPct}% de desconto acumulável ` +
    `na mensalidade ou em novos projetos, e a empresa indicada recebe ${discountPct}% de desconto no projeto inicial. ` +
    `Se quiser participar e lembrar de alguém que possa se interessar, é só me responder por aqui!`
  );
}

/**
 * Registra resposta do cliente ao D+3 com autorização explícita LGPD e promove o nicho em
 * `tenant_niche_playbook.provenNiches`. Sem `lgpdConsent: true`, `consentAt` e `proofUrl`
 * válidos, NÃO registra o nicho como comprovado.
 */
export async function recordD3LgpdConsentAndProveNiche(
  params: LgpdD3ConsentParams,
): Promise<LgpdD3ConsentResult> {
  const clientId = asCleanString(params.clientId);
  if (!clientId) {
    return { ok: false, provenNicheRegistered: false, error: "client_id obrigatório." };
  }

  if (params.lgpdConsent !== true) {
    return {
      ok: false,
      provenNicheRegistered: false,
      error: "Autorização explícita LGPD (lgpdConsent: true) é obrigatória para comprovar o nicho.",
    };
  }

  const consentAtRaw = asCleanString(params.consentAt);
  const consentMs = consentAtRaw ? Date.parse(consentAtRaw) : NaN;
  if (!consentAtRaw || !Number.isFinite(consentMs)) {
    return {
      ok: false,
      provenNicheRegistered: false,
      error: "consentAt válido em formato ISO é obrigatório pela LGPD.",
    };
  }

  const proofUrl = asCleanString(params.proofUrl);
  if (!isSafePublicHttpUrl(proofUrl)) {
    return {
      ok: false,
      provenNicheRegistered: false,
      error: "proofUrl pública e válida (https://) é obrigatória para comprovar o caso.",
    };
  }

  const nowIso = (params.now || new Date()).toISOString();
  const consentAtIso = new Date(consentMs).toISOString();
  let resolvedNiche = asCleanString(params.niche);
  let resolvedCity = asCleanString(params.city) || null;
  let existingLeadBd: Record<string, unknown> = {};
  let leadFound = false;

  if (supabaseAdmin) {
    const { data: leadRow } = await supabaseAdmin
      .from("leads_extraidos")
      .select("id, ramo_negocio, cidade, business_details")
      .eq("id", params.leadId)
      .eq("client_id", clientId)
      .maybeSingle();

    if (leadRow && typeof leadRow === "object") {
      leadFound = true;
      const rec = leadRow as Record<string, unknown>;
      if (!resolvedNiche) resolvedNiche = asCleanString(rec.ramo_negocio);
      if (!resolvedCity) resolvedCity = asCleanString(rec.cidade) || null;
      existingLeadBd = asRecord(rec.business_details);
    }
  }

  const nicheInfo = normalizeGuidelineNiche(resolvedNiche || "Geral");
  const collabType = params.collabType ?? "instagram_collab";

  const provenRecord: ProvenNicheRecord = {
    niche: nicheInfo.display,
    nicheKey: nicheInfo.key,
    city: resolvedCity,
    leadId: params.leadId,
    lgpdConsent: true,
    consentAt: consentAtIso,
    proofUrl,
    collabType,
    verifiedAt: nowIso,
  };

  const playbookKey = buildTenantNichePlaybookAppSettingsKey(clientId);
  let playbookDoc: TenantNichePlaybookDocument = {};

  if (supabaseAdmin) {
    const { data: existingSetting } = await supabaseAdmin
      .from("app_settings")
      .select("value")
      .eq("key", playbookKey)
      .maybeSingle();

    if (existingSetting && typeof existingSetting === "object") {
      const rawVal = (existingSetting as { value?: unknown }).value;
      if (typeof rawVal === "string" && rawVal.trim()) {
        try {
          const parsed: unknown = JSON.parse(rawVal);
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            playbookDoc = { ...(parsed as TenantNichePlaybookMap) } as TenantNichePlaybookDocument;
          }
        } catch {
          playbookDoc = {};
        }
      }
    }

    const prevProven = Array.isArray(playbookDoc.provenNiches)
      ? playbookDoc.provenNiches.filter(
          (item): item is ProvenNicheRecord =>
            Boolean(item && typeof item === "object" && item.lgpdConsent === true),
        )
      : [];

    const deduped = prevProven.filter(
      (item) => !(item.nicheKey === provenRecord.nicheKey && String(item.leadId) === String(provenRecord.leadId)),
    );
    const nextProvenNiches = [...deduped, provenRecord];
    playbookDoc = {
      ...playbookDoc,
      provenNiches: nextProvenNiches,
    };

    const { error: saveErr } = await supabaseAdmin.from("app_settings").upsert(
      {
        key: playbookKey,
        value: JSON.stringify(playbookDoc),
        updated_at: nowIso,
      },
      { onConflict: "key" },
    );

    if (saveErr) {
      return {
        ok: false,
        provenNicheRegistered: false,
        error: saveErr.message || "Falha ao atualizar tenant_niche_playbook.",
      };
    }

    if (leadFound) {
      const schedule = asRecord(existingLeadBd.post_sale_schedule) as unknown as Partial<PostSaleSchedule>;
      const triggers = Array.isArray(schedule.triggers) ? schedule.triggers : [];
      const updatedTriggers = triggers.map((trigger) =>
        trigger?.key === "d3_testimonial_collab"
          ? { ...trigger, status: "completed" as const, completedAt: nowIso }
          : trigger,
      );

      await supabaseAdmin
        .from("leads_extraidos")
        .update({
          business_details: {
            ...existingLeadBd,
            ...(triggers.length > 0
              ? { post_sale_schedule: { ...schedule, triggers: updatedTriggers } }
              : {}),
            post_sale_d3: {
              lgpdConsent: true,
              consentAt: consentAtIso,
              proofUrl,
              collabType,
              testimonialText: asCleanString(params.testimonialText) || null,
              provenNicheRegistered: true,
              verifiedAt: nowIso,
            },
          },
          updated_at: nowIso,
        })
        .eq("id", params.leadId)
        .eq("client_id", clientId);
    }

    return {
      ok: true,
      provenNicheRegistered: true,
      provenNiche: provenRecord,
      provenNiches: nextProvenNiches,
    };
  }

  return {
    ok: false,
    provenNicheRegistered: false,
    error: "Banco de dados indisponível.",
  };
}

async function acquirePostSaleTriggerLock(
  clientId: string,
  leadId: number | string,
  triggerKey: PostSaleTriggerKey,
  nowIso: string,
): Promise<boolean> {
  const lockKey = `${POST_SALE_LOCK_PREFIX}${clientId}:${leadId}:${triggerKey}`;
  if (_inFlightPostSaleLocks.has(lockKey)) return false;
  _inFlightPostSaleLocks.add(lockKey);

  try {
    if (!supabaseAdmin) return false;
    const { data: existing } = await supabaseAdmin
      .from("app_settings")
      .select("value")
      .eq("key", lockKey)
      .maybeSingle();
    if (existing && (existing as { value?: unknown }).value) {
      return false;
    }

    const { error } = await supabaseAdmin.from("app_settings").upsert(
      {
        key: lockKey,
        value: JSON.stringify({ clientId, leadId, triggerKey, lockedAt: nowIso }),
        updated_at: nowIso,
      },
      { onConflict: "key" },
    );
    return !error;
  } catch {
    return false;
  } finally {
    _inFlightPostSaleLocks.delete(lockKey);
  }
}

async function resolveConnectedInstance(clientId: string): Promise<string | null> {
  if (!supabaseAdmin) return null;
  try {
    const { data: rows } = await supabaseAdmin
      .from("channel_connections")
      .select("instance_name, status")
      .eq("client_id", clientId);
    if (!Array.isArray(rows)) return null;
    const connected = rows.find((r) => {
      const st = asCleanString((r as { status?: unknown }).status).toLowerCase();
      return st === "open" || st === "connected" || st === "online";
    });
    const fallback = connected || rows[0];
    return fallback ? asCleanString((fallback as { instance_name?: unknown }).instance_name) || null : null;
  } catch {
    return null;
  }
}

/**
 * Processa agendamentos `business_details.post_sale_schedule` (D+3 Depoimento/Collab e
 * D+7 Indicação Acumulável) após `close_won` + entrega final.
 */
export async function runPostSaleScheduleTick(params: {
  clientId: string;
  instanceName?: string | null;
  agencyInstagramHandle?: string | null;
  now?: Date;
}): Promise<PostSaleTickResult> {
  const clientId = asCleanString(params.clientId);
  const now = params.now || new Date();
  const nowMs = now.getTime();
  const nowIso = now.toISOString();

  const empty: PostSaleTickResult = {
    evaluated: 0,
    d3Sent: 0,
    d7Sent: 0,
    skipped: 0,
    blockedMonetary: 0,
    blockedByWindow: false,
  };

  if (!clientId || !supabaseAdmin) return empty;

  const referralConfig = await getReferralConfig(clientId);
  const windowCheck = isWithinReferralBusinessWindow(now, {
    allowedStartHour: referralConfig.allowedStartHour,
    allowedEndHour: referralConfig.allowedEndHour,
    weekendGuard: "sunday_only",
  });
  if (!windowCheck.allowed) {
    return {
      ...empty,
      blockedByWindow: true,
      windowReason: windowCheck.reason,
    };
  }

  const instanceName = asCleanString(params.instanceName) || (await resolveConnectedInstance(clientId));
  if (!instanceName) return empty;

  const { data: leads, error } = await supabaseAdmin
    .from("leads_extraidos")
    .select(
      "id, client_id, remoteJid, nome_negocio, ramo_negocio, owner_name, status, previa_status, link_previa, opt_out, updated_at, business_details",
    )
    .eq("client_id", clientId)
    .eq("status", "fechado")
    .limit(100);

  if (error || !Array.isArray(leads)) return empty;

  let evaluated = 0;
  let d3Sent = 0;
  let d7Sent = 0;
  let skipped = 0;
  let blockedMonetary = 0;

  for (const rawLead of leads as PostSaleLeadInput[]) {
    evaluated += 1;
    const remoteJid = asCleanString(rawLead.remoteJid);
    if (!remoteJid || rawLead.opt_out === true || !hasRealFinalDelivery(rawLead)) {
      skipped += 1;
      continue;
    }

    const bd = asRecord(rawLead.business_details);
    const schedule = asRecord(bd.post_sale_schedule);
    const triggers = Array.isArray(schedule.triggers)
      ? (schedule.triggers.filter(
          (t): t is PostSaleTrigger => Boolean(t && typeof t === "object" && !Array.isArray(t)),
        ))
      : [];

    if (triggers.length === 0) {
      skipped += 1;
      continue;
    }

    const deliveryUrl = resolveRealDeliveryUrl(rawLead);
    let leadModified = false;
    let nextBd: Record<string, unknown> = { ...bd };
    const nextTriggers: PostSaleTrigger[] = triggers.map((t) => ({ ...t }));

    for (let i = 0; i < nextTriggers.length; i += 1) {
      const trigger = nextTriggers[i];
      if (trigger.status !== "scheduled") continue;

      const scheduledMs = Date.parse(trigger.scheduledFor);
      if (!Number.isFinite(scheduledMs) || scheduledMs > nowMs) continue;

      if (trigger.key === "d3_testimonial_collab") {
        const acquired = await acquirePostSaleTriggerLock(clientId, rawLead.id, "d3_testimonial_collab", nowIso);
        if (!acquired) continue;

        const message = buildD3TestimonialCollabMessage({
          companyName: rawLead.nome_negocio,
          contactName: rawLead.owner_name,
          agencyInstagramHandle: params.agencyInstagramHandle,
          siteUrl: deliveryUrl,
        });

        registerPendingAutomatedSend(instanceName, remoteJid, message);
        const sendRes = await channel.sendMessage(remoteJid, message, instanceName);
        if (!sendRes?.ok) continue;
        if (sendRes.messageId && typeof registerAiSend === "function") {
          registerAiSend(sendRes.messageId);
        }

        nextTriggers[i] = {
          ...trigger,
          status: "sent",
          sentAt: nowIso,
        };
        nextBd = {
          ...nextBd,
          post_sale_d3: {
            ...asRecord(nextBd.post_sale_d3),
            invitedAt: nowIso,
            lgpdConsent: asRecord(nextBd.post_sale_d3).lgpdConsent === true,
          },
        };
        leadModified = true;
        d3Sent += 1;
        continue;
      }

      if (trigger.key === "d7_referral_accumulable") {
        // Somente quando o programa de indicação estiver habilitado (enabled: true)
        if (!referralConfig.enabled) {
          continue;
        }

        const existingRef = asRecord(nextBd.referral) as LeadReferralMetadata;
        if (existingRef.outreachSentAt) {
          nextTriggers[i] = { ...trigger, status: "skipped", skipReason: "referral_already_sent" };
          leadModified = true;
          continue;
        }

        // Bloqueia se template customizado tentar oferecer Pix/dinheiro/cashback
        const templateCheck = validateAccumulableReferralOffer({
          rewardType: "accumulable_discount",
          message: referralConfig.messageTemplate,
        });
        if (!templateCheck.ok) {
          nextTriggers[i] = { ...trigger, status: "blocked", skipReason: "monetary_reward_forbidden" };
          blockedMonetary += 1;
          leadModified = true;
          continue;
        }

        const creditPct = Number(trigger.creditPercent ?? referralConfig.referrerCreditPct ?? 20);
        const discountPct = Number(trigger.discountPercent ?? referralConfig.referredDiscountPct ?? 10);
        const message = buildD7AccumulableReferralMessage({
          companyName: rawLead.nome_negocio,
          creditPercent: creditPct,
          discountPercent: discountPct,
        });

        const offerCheck = validateAccumulableReferralOffer({
          rewardType: "accumulable_discount",
          message,
        });
        if (!offerCheck.ok) {
          nextTriggers[i] = { ...trigger, status: "blocked", skipReason: "monetary_reward_forbidden" };
          blockedMonetary += 1;
          leadModified = true;
          continue;
        }

        const acquired = await acquirePostSaleTriggerLock(clientId, rawLead.id, "d7_referral_accumulable", nowIso);
        if (!acquired) continue;

        registerPendingAutomatedSend(instanceName, remoteJid, message);
        const sendRes = await channel.sendMessage(remoteJid, message, instanceName);
        if (!sendRes?.ok) continue;
        if (sendRes.messageId && typeof registerAiSend === "function") {
          registerAiSend(sendRes.messageId);
        }

        nextTriggers[i] = {
          ...trigger,
          status: "sent",
          sentAt: nowIso,
          rewardMode: "accumulable_discount",
        };
        nextBd = {
          ...nextBd,
          referral: {
            ...existingRef,
            outreachSentAt: nowIso,
            outreachStatus: "sent",
            referrerCreditPct: creditPct,
            referredDiscountPct: discountPct,
            rewardMode: "accumulable_discount",
          },
        };
        leadModified = true;
        d7Sent += 1;
      }
    }

    if (leadModified) {
      await supabaseAdmin
        .from("leads_extraidos")
        .update({
          business_details: {
            ...nextBd,
            post_sale_schedule: {
              ...schedule,
              triggers: nextTriggers,
            },
          },
          updated_at: nowIso,
        })
        .eq("id", rawLead.id)
        .eq("client_id", clientId);
    }
  }

  return {
    evaluated,
    d3Sent,
    d7Sent,
    skipped,
    blockedMonetary,
    blockedByWindow: false,
  };
}

/**
 * Pipeline Portfólio Anonimizado LGPD.
 * - Mascara dados sensíveis (nome pessoal/CPF/CNPJ/telefone/e-mail/endereço) quando `publicConsent !== true`.
 * - NUNCA fabrica cases falsos: rejeita se não houver entrega real vinculada ao lead.
 */
export function buildLgpdPortfolioEntry(
  lead: PostSaleLeadInput,
  consent?: LgpdPortfolioConsent | null,
): LgpdPortfolioResult {
  if (!lead || lead.id === undefined || lead.id === null || !asCleanString(lead.client_id)) {
    return {
      ok: false,
      reason: "invalid_lead",
      error: "Lead inválido para geração de entrada de portfólio.",
    };
  }

  if (!hasRealFinalDelivery(lead)) {
    return {
      ok: false,
      reason: "missing_real_delivery",
      error: "Case não publicado: nenhuma entrega real vinculada ao lead.",
    };
  }

  const deliveryUrl = resolveRealDeliveryUrl(lead);
  const bd = asRecord(lead.business_details);
  const nicheInfo = normalizeGuidelineNiche(asCleanString(lead.ramo_negocio) || "Serviços Locais");
  const city = asCleanString(lead.cidade) || asCleanString(bd.cidade) || null;
  const state = asCleanString(lead.estado) || asCleanString(bd.estado) || null;

  const rawCpf = asCleanString(lead.cpf) || asCleanString(bd.cpf);
  const rawCnpj = asCleanString(lead.cnpj) || asCleanString(bd.cnpj);
  const rawPhone = asCleanString(lead.telefone) || asCleanString(lead.remoteJid);
  const rawEmail = asCleanString(lead.email) || asCleanString(bd.email);
  const rawAddress = asCleanString(lead.endereco);
  const rawOwner = asCleanString(lead.owner_name);
  const rawCompany = asCleanString(lead.nome_negocio);

  const publicConsent = consent?.publicConsent === true;
  const consentAt = publicConsent ? asCleanString(consent?.consentAt) || null : null;
  const proofUrl =
    publicConsent && isSafePublicHttpUrl(consent?.proofUrl) ? asCleanString(consent?.proofUrl) : null;

  const ownerNameMasked = maskPersonName(rawOwner);
  const phoneMasked = maskPhoneNumber(rawPhone);
  const cpfMasked = maskCpf(rawCpf);
  const cnpjMasked = maskCnpj(rawCnpj);
  const emailMasked = maskEmail(rawEmail);
  const addressMasked = maskAddress(rawAddress);

  const locationSuffix = city ? ` — ${city}${state ? `/${state}` : ""}` : "";
  const displayName = publicConsent
    ? asCleanString(consent?.displayTitle) || rawCompany || `Projeto ${nicheInfo.display}${locationSuffix}`
    : `Case Anonimizado: ${nicheInfo.display}${locationSuffix}`;

  const rawTestimonial = asCleanString(asRecord(bd.post_sale_d3).testimonialText);
  const rawSummary =
    rawTestimonial ||
    `Projeto real entregue no segmento de ${nicheInfo.display}${locationSuffix}.`;

  let scrubbedSummary = maskPiiInGuidelineText(rawSummary).masked;
  if (!publicConsent && rawOwner) {
    const escapedOwner = rawOwner.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    scrubbedSummary = scrubbedSummary.replace(new RegExp(escapedOwner, "gi"), ownerNameMasked || "***");
  }
  if (!publicConsent && rawCompany) {
    const escapedCompany = rawCompany.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    scrubbedSummary = scrubbedSummary.replace(new RegExp(escapedCompany, "gi"), displayName);
  }

  return {
    ok: true,
    entry: {
      leadId: lead.id,
      clientId: asCleanString(lead.client_id),
      niche: nicheInfo.display,
      city,
      state,
      deliveryUrl,
      anonymized: !publicConsent,
      publicConsent,
      consentAt,
      proofUrl,
      displayName,
      ownerNameMasked,
      phoneMasked,
      cpfMasked,
      cnpjMasked,
      emailMasked,
      addressMasked,
      summary: scrubbedSummary,
    },
  };
}
