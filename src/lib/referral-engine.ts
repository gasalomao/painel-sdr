import { supabaseAdmin } from "@/lib/supabase_admin";
import * as channel from "@/lib/channel";
import { evaluateWeekendB2BGuard } from "@/lib/campaign-pool";
import { registerAiSend, registerPendingAutomatedSend } from "@/lib/manual-send-registry";

export const REFERRAL_CONFIG_PREFIX = "referral_config:";
export const REFERRAL_LOCK_PREFIX = "referral_sent:";

export interface ReferralConfig {
  enabled: boolean;
  delayDays: number;
  referrerCreditPct: number;
  referredDiscountPct: number;
  messageTemplate: string;
  allowedStartHour: number;
  allowedEndHour: number;
  weekendGuard: "sunday_only";
}

export const DEFAULT_REFERRAL_CONFIG: ReferralConfig = {
  enabled: true,
  delayDays: 7,
  referrerCreditPct: 20,
  referredDiscountPct: 10,
  messageTemplate:
    "Olá, {{nome_empresa}}! Agora que o site novo está rodando há uma semana, queria te apresentar nosso programa de indicação: para cada empresa parceira que você indicar e fechar o site, você ganha {{credito_pct}}% de crédito e o indicado ainda recebe {{desconto_pct}}% de desconto. Se lembrar de algum colega ou clínica, é só me passar o contato por aqui!",
  allowedStartHour: 9,
  allowedEndHour: 19,
  weekendGuard: "sunday_only",
};

export interface ReferralIncentiveCalculation {
  dealValueBrl: number;
  referrerCreditPct: number;
  referredDiscountPct: number;
  referrerCreditBrl: number;
  referredDiscountBrl: number;
  netReferredValueBrl: number;
}

export interface LeadReferralMetadata {
  outreachSentAt?: string | null;
  outreachStatus?: "sent" | "skipped_opt_out" | "skipped_window" | "failed";
  referredByLeadId?: number | string | null;
  attributedAt?: string | null;
  referrerCreditPct?: number;
  referredDiscountPct?: number;
  referrerCreditBrl?: number;
  referredDiscountBrl?: number;
  referredLeadIds?: Array<number | string>;
  totalCreditsBrl?: number;
}

export interface ReferralTickResult {
  evaluated: number;
  sent: number;
  skipped: number;
  blockedByWindow: boolean;
  windowReason?: string;
}

const _inFlightReferralLocks = new Set<string>();

export function __resetReferralEngineLocksForTests(): void {
  _inFlightReferralLocks.clear();
}

function getBrtHour(date: Date): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Sao_Paulo",
    hour: "2-digit",
    hour12: false,
  }).formatToParts(date);
  const hour = Number(parts.find((p) => p.type === "hour")?.value || 0);
  return hour % 24;
}

export function isWithinReferralBusinessWindow(
  now: Date,
  config: Pick<ReferralConfig, "allowedStartHour" | "allowedEndHour" | "weekendGuard">
): { allowed: boolean; reason?: string } {
  const weekendCheck = evaluateWeekendB2BGuard(config.weekendGuard || "sunday_only", now);
  if (!weekendCheck.allowed) {
    return { allowed: false, reason: "sunday_guard" };
  }
  const hour = getBrtHour(now);
  const start = Math.max(0, Math.min(23, Number(config.allowedStartHour ?? 9)));
  const end = Math.max(start + 1, Math.min(24, Number(config.allowedEndHour ?? 19)));
  if (hour < start || hour >= end) {
    return { allowed: false, reason: `outside_business_hours:${hour}h` };
  }
  return { allowed: true };
}

export async function getReferralConfig(clientId: string): Promise<ReferralConfig> {
  const cleanClient = String(clientId || "").trim();
  if (!cleanClient) return { ...DEFAULT_REFERRAL_CONFIG };
  try {
    const { data, error } = await supabaseAdmin
      .from("app_settings")
      .select("value")
      .eq("key", `${REFERRAL_CONFIG_PREFIX}${cleanClient}`)
      .maybeSingle();
    if (error || !data?.value) return { ...DEFAULT_REFERRAL_CONFIG };
    const parsed = JSON.parse(String(data.value)) as Partial<ReferralConfig>;
    return {
      enabled: parsed.enabled !== undefined ? Boolean(parsed.enabled) : DEFAULT_REFERRAL_CONFIG.enabled,
      delayDays: Math.max(1, Math.min(90, Number(parsed.delayDays ?? DEFAULT_REFERRAL_CONFIG.delayDays))),
      referrerCreditPct: Math.max(0, Math.min(100, Number(parsed.referrerCreditPct ?? DEFAULT_REFERRAL_CONFIG.referrerCreditPct))),
      referredDiscountPct: Math.max(0, Math.min(100, Number(parsed.referredDiscountPct ?? DEFAULT_REFERRAL_CONFIG.referredDiscountPct))),
      messageTemplate:
        typeof parsed.messageTemplate === "string" && parsed.messageTemplate.trim()
          ? parsed.messageTemplate.trim()
          : DEFAULT_REFERRAL_CONFIG.messageTemplate,
      allowedStartHour: Math.max(0, Math.min(23, Number(parsed.allowedStartHour ?? DEFAULT_REFERRAL_CONFIG.allowedStartHour))),
      allowedEndHour: Math.max(1, Math.min(24, Number(parsed.allowedEndHour ?? DEFAULT_REFERRAL_CONFIG.allowedEndHour))),
      weekendGuard: "sunday_only",
    };
  } catch {
    return { ...DEFAULT_REFERRAL_CONFIG };
  }
}

export async function saveReferralConfig(
  clientId: string,
  patch: Partial<ReferralConfig>
): Promise<{ ok: boolean; config: ReferralConfig; error?: string }> {
  const cleanClient = String(clientId || "").trim();
  if (!cleanClient) {
    return { ok: false, config: { ...DEFAULT_REFERRAL_CONFIG }, error: "clientId obrigatório." };
  }
  const current = await getReferralConfig(cleanClient);
  const next: ReferralConfig = {
    enabled: patch.enabled !== undefined ? Boolean(patch.enabled) : current.enabled,
    delayDays: patch.delayDays !== undefined ? Math.max(1, Math.min(90, Math.floor(Number(patch.delayDays) || 7))) : current.delayDays,
    referrerCreditPct:
      patch.referrerCreditPct !== undefined
        ? Math.max(0, Math.min(100, Number(patch.referrerCreditPct)))
        : current.referrerCreditPct,
    referredDiscountPct:
      patch.referredDiscountPct !== undefined
        ? Math.max(0, Math.min(100, Number(patch.referredDiscountPct)))
        : current.referredDiscountPct,
    messageTemplate:
      typeof patch.messageTemplate === "string" && patch.messageTemplate.trim()
        ? patch.messageTemplate.trim()
        : current.messageTemplate,
    allowedStartHour:
      patch.allowedStartHour !== undefined
        ? Math.max(0, Math.min(23, Math.floor(Number(patch.allowedStartHour))))
        : current.allowedStartHour,
    allowedEndHour:
      patch.allowedEndHour !== undefined
        ? Math.max(1, Math.min(24, Math.floor(Number(patch.allowedEndHour))))
        : current.allowedEndHour,
    weekendGuard: "sunday_only",
  };

  try {
    const { error } = await supabaseAdmin
      .from("app_settings")
      .upsert(
        {
          key: `${REFERRAL_CONFIG_PREFIX}${cleanClient}`,
          value: JSON.stringify(next),
          updated_at: new Date().toISOString(),
        },
        { onConflict: "key" }
      );
    if (error) return { ok: false, config: current, error: error.message };
    return { ok: true, config: next };
  } catch (err: unknown) {
    return { ok: false, config: current, error: err instanceof Error ? err.message : "Erro ao salvar referral_config." };
  }
}

/**
 * Calcula créditos do indicador (padrão 20%) e desconto do indicado (padrão 10%).
 */
export function calculateReferralIncentives(
  dealValueBrl: number,
  config: Pick<ReferralConfig, "referrerCreditPct" | "referredDiscountPct"> = DEFAULT_REFERRAL_CONFIG
): ReferralIncentiveCalculation {
  const safeDeal = Math.max(0, Number.isFinite(dealValueBrl) ? Number(dealValueBrl) : 0);
  const referrerCreditPct = Math.max(0, Math.min(100, Number(config.referrerCreditPct ?? 20)));
  const referredDiscountPct = Math.max(0, Math.min(100, Number(config.referredDiscountPct ?? 10)));
  const referrerCreditBrl = Number(((safeDeal * referrerCreditPct) / 100).toFixed(2));
  const referredDiscountBrl = Number(((safeDeal * referredDiscountPct) / 100).toFixed(2));
  const netReferredValueBrl = Number(Math.max(0, safeDeal - referredDiscountBrl).toFixed(2));

  return {
    dealValueBrl: Number(safeDeal.toFixed(2)),
    referrerCreditPct,
    referredDiscountPct,
    referrerCreditBrl,
    referredDiscountBrl,
    netReferredValueBrl,
  };
}

export function renderReferralMessage(
  template: string,
  params: { companyName?: string | null; referrerCreditPct: number; referredDiscountPct: number }
): string {
  const company = String(params.companyName || "parceiro").trim() || "parceiro";
  return template
    .replace(/\{\{\s*nome_empresa\s*\}\}/gi, company)
    .replace(/\{\{\s*credito_pct\s*\}\}/gi, String(params.referrerCreditPct))
    .replace(/\{\{\s*desconto_pct\s*\}\}/gi, String(params.referredDiscountPct));
}

function readBusinessDetailsObject(raw: unknown): Record<string, unknown> {
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    return raw as Record<string, unknown>;
  }
  return {};
}

function getClosedAtMs(lead: { updated_at?: string | null; business_details?: Record<string, unknown> | null }): number {
  const bd = readBusinessDetailsObject(lead.business_details);
  const candidates = [bd.closed_at, bd.fechado_em, lead.updated_at];
  for (const raw of candidates) {
    if (typeof raw === "string" && raw.trim()) {
      const parsed = Date.parse(raw);
      if (Number.isFinite(parsed)) return parsed;
    }
  }
  return NaN;
}

async function acquireIdempotentReferralLock(clientId: string, leadId: number | string, nowIso: string): Promise<boolean> {
  const lockKey = `${REFERRAL_LOCK_PREFIX}${clientId}:${leadId}`;
  if (_inFlightReferralLocks.has(lockKey)) return false;
  _inFlightReferralLocks.add(lockKey);

  try {
    const { data: existing } = await supabaseAdmin
      .from("app_settings")
      .select("value")
      .eq("key", lockKey)
      .maybeSingle();
    if (existing?.value) {
      return false;
    }

    const { error } = await supabaseAdmin
      .from("app_settings")
      .upsert(
        {
          key: lockKey,
          value: JSON.stringify({ clientId, leadId, lockedAt: nowIso }),
          updated_at: nowIso,
        },
        { onConflict: "key" }
      );
    return !error;
  } catch {
    return false;
  } finally {
    _inFlightReferralLocks.delete(lockKey);
  }
}

async function resolveConnectedInstance(clientId: string): Promise<string | null> {
  try {
    const { data: rows } = await supabaseAdmin
      .from("channel_connections")
      .select("instance_name, status")
      .eq("client_id", clientId);
    if (!Array.isArray(rows)) return null;
    const connected = rows.find((r) => {
      const st = String((r as { status?: string }).status || "").toLowerCase();
      return st === "open" || st === "connected" || st === "online";
    });
    const fallback = connected || rows[0];
    return fallback ? String((fallback as { instance_name?: string }).instance_name || "").trim() || null : null;
  } catch {
    return null;
  }
}

/**
 * Avalia leads que entraram em `fechado` há `>= delayDays` e dispara o convite de indicação
 * com trava atômica idempotente, respeitando opt-out, horário comercial e `sunday_only`.
 */
export async function runPostClosureReferralTick(params: {
  clientId: string;
  instanceName?: string | null;
  now?: Date;
}): Promise<ReferralTickResult> {
  const clientId = String(params.clientId || "").trim();
  const now = params.now || new Date();
  const nowMs = now.getTime();
  const nowIso = now.toISOString();

  if (!clientId) {
    return { evaluated: 0, sent: 0, skipped: 0, blockedByWindow: false };
  }

  const config = await getReferralConfig(clientId);
  if (!config.enabled) {
    return { evaluated: 0, sent: 0, skipped: 0, blockedByWindow: false };
  }

  const windowCheck = isWithinReferralBusinessWindow(now, config);
  if (!windowCheck.allowed) {
    return {
      evaluated: 0,
      sent: 0,
      skipped: 0,
      blockedByWindow: true,
      windowReason: windowCheck.reason,
    };
  }

  const instanceName = String(params.instanceName || "").trim() || (await resolveConnectedInstance(clientId));
  if (!instanceName) {
    return { evaluated: 0, sent: 0, skipped: 0, blockedByWindow: false };
  }

  const { data: leads, error } = await supabaseAdmin
    .from("leads_extraidos")
    .select("id, remoteJid, nome_negocio, status, opt_out, updated_at, business_details")
    .eq("client_id", clientId)
    .eq("status", "fechado")
    .limit(100);

  if (error || !Array.isArray(leads)) {
    return { evaluated: 0, sent: 0, skipped: 0, blockedByWindow: false };
  }

  const minElapsedMs = config.delayDays * 24 * 60 * 60 * 1000;
  let evaluated = 0;
  let sent = 0;
  let skipped = 0;

  for (const rawLead of leads as Array<{
    id: number | string;
    remoteJid?: string | null;
    nome_negocio?: string | null;
    opt_out?: boolean | null;
    updated_at?: string | null;
    business_details?: Record<string, unknown> | null;
  }>) {
    evaluated += 1;
    const remoteJid = String(rawLead.remoteJid || "").trim();
    if (!remoteJid || rawLead.opt_out === true) {
      skipped += 1;
      continue;
    }

    const bd = readBusinessDetailsObject(rawLead.business_details);
    const existingRef = readBusinessDetailsObject(bd.referral) as LeadReferralMetadata;
    if (existingRef.outreachSentAt) {
      skipped += 1;
      continue;
    }

    const closedMs = getClosedAtMs(rawLead);
    if (!Number.isFinite(closedMs) || nowMs - closedMs < minElapsedMs) {
      skipped += 1;
      continue;
    }

    const acquired = await acquireIdempotentReferralLock(clientId, rawLead.id, nowIso);
    if (!acquired) {
      skipped += 1;
      continue;
    }

    const text = renderReferralMessage(config.messageTemplate, {
      companyName: rawLead.nome_negocio,
      referrerCreditPct: config.referrerCreditPct,
      referredDiscountPct: config.referredDiscountPct,
    });

    registerPendingAutomatedSend(instanceName, remoteJid, text);
    const sendRes = await channel.sendMessage(remoteJid, text, instanceName);
    if (!sendRes?.ok) {
      skipped += 1;
      continue;
    }
    if (sendRes.messageId && typeof registerAiSend === "function") {
      registerAiSend(sendRes.messageId);
    }

    const nextReferral: LeadReferralMetadata = {
      ...existingRef,
      outreachSentAt: nowIso,
      outreachStatus: "sent",
      referrerCreditPct: config.referrerCreditPct,
      referredDiscountPct: config.referredDiscountPct,
    };

    await supabaseAdmin
      .from("leads_extraidos")
      .update({
        business_details: { ...bd, referral: nextReferral },
        updated_at: nowIso,
      })
      .eq("id", rawLead.id)
      .eq("client_id", clientId);

    sent += 1;
  }

  return { evaluated, sent, skipped, blockedByWindow: false };
}

/**
 * Registra atribuição `referredByLeadId` + cálculo de créditos `20%` (indicador) / `10%` (indicado)
 * em `leads_extraidos.business_details.referral`.
 */
export async function registerReferralAttribution(params: {
  clientId: string;
  referredLeadId: number | string;
  referredByLeadId: number | string;
  dealValueBrl?: number;
  now?: Date;
}): Promise<{
  ok: boolean;
  incentives?: ReferralIncentiveCalculation;
  error?: string;
}> {
  const clientId = String(params.clientId || "").trim();
  if (!clientId) return { ok: false, error: "clientId obrigatório." };
  if (String(params.referredLeadId) === String(params.referredByLeadId)) {
    return { ok: false, error: "Um lead não pode indicar a si mesmo." };
  }

  const config = await getReferralConfig(clientId);
  const incentives = calculateReferralIncentives(Number(params.dealValueBrl ?? 0), config);
  const nowIso = (params.now || new Date()).toISOString();

  const { data: referredRow, error: refErr } = await supabaseAdmin
    .from("leads_extraidos")
    .select("id, business_details")
    .eq("id", params.referredLeadId)
    .eq("client_id", clientId)
    .maybeSingle();

  if (refErr || !referredRow?.id) {
    return { ok: false, error: "Lead indicado não encontrado para este tenant." };
  }

  const referredBd = readBusinessDetailsObject(referredRow.business_details);
  const existingReferredMeta = readBusinessDetailsObject(referredBd.referral) as LeadReferralMetadata;
  const nextReferredMeta: LeadReferralMetadata = {
    ...existingReferredMeta,
    referredByLeadId: params.referredByLeadId,
    attributedAt: nowIso,
    referrerCreditPct: incentives.referrerCreditPct,
    referredDiscountPct: incentives.referredDiscountPct,
    referrerCreditBrl: incentives.referrerCreditBrl,
    referredDiscountBrl: incentives.referredDiscountBrl,
  };

  const { error: updReferredErr } = await supabaseAdmin
    .from("leads_extraidos")
    .update({
      business_details: { ...referredBd, referral: nextReferredMeta },
      updated_at: nowIso,
    })
    .eq("id", referredRow.id)
    .eq("client_id", clientId);

  if (updReferredErr) {
    return { ok: false, error: updReferredErr.message };
  }

  // Atualiza também o saldo acumulado no lead indicador (best-effort no mesmo tenant)
  try {
    const { data: referrerRow } = await supabaseAdmin
      .from("leads_extraidos")
      .select("id, business_details")
      .eq("id", params.referredByLeadId)
      .eq("client_id", clientId)
      .maybeSingle();

    if (referrerRow?.id) {
      const referrerBd = readBusinessDetailsObject(referrerRow.business_details);
      const existingReferrerMeta = readBusinessDetailsObject(referrerBd.referral) as LeadReferralMetadata;
      const existingIds = Array.isArray(existingReferrerMeta.referredLeadIds)
        ? existingReferrerMeta.referredLeadIds
        : [];
      const alreadyCounted = existingIds.some((id) => String(id) === String(params.referredLeadId));
      const nextIds = alreadyCounted ? existingIds : [...existingIds, params.referredLeadId];
      const prevCredits = Number(existingReferrerMeta.totalCreditsBrl || 0);
      const nextCredits = alreadyCounted
        ? prevCredits
        : Number((prevCredits + incentives.referrerCreditBrl).toFixed(2));

      await supabaseAdmin
        .from("leads_extraidos")
        .update({
          business_details: {
            ...referrerBd,
            referral: {
              ...existingReferrerMeta,
              referredLeadIds: nextIds,
              totalCreditsBrl: nextCredits,
              referrerCreditPct: incentives.referrerCreditPct,
              referredDiscountPct: incentives.referredDiscountPct,
            },
          },
          updated_at: nowIso,
        })
        .eq("id", referrerRow.id)
        .eq("client_id", clientId);
    }
  } catch {
    /* non-fatal */
  }

  return { ok: true, incentives };
}
