/**
 * Copys comerciais Sarah v3 para Instagram (Regra do Convite Único), validador anti-spam,
 * roteamento Desktop/Mobile (Gotcha #4), ponte estratégica IG -> WhatsApp,
 * Reputation Governor Anti-Ban e CRUD multi-tenant da Fila DM 1-Clique
 * (com fallback gracioso automático via `app_settings` caso a migration 037 ainda não tenha sido aplicada).
 */

import crypto from "node:crypto";
import { cleanShortCompanyName } from "@/lib/lead-name-hygiene";
import { supabaseAdmin } from "@/lib/supabase_admin";

export type InstagramCopyArchetype =
  | "google_praise"
  | "missing_google"
  | "linktree_upgrade"
  | "site_modernize";

export type InstagramDmQueueStatus = "pending" | "sent" | "skipped" | "replied";

export interface InstagramDmQueueItem {
  id: string;
  client_id: string;
  lead_id: string | number | null;
  campaign_id: string | null;
  instance_name: string | null;
  ig_username: string;
  company_name: string | null;
  city: string | null;
  category: string | null;
  rating: number | null;
  reviews_count: number | null;
  confidence: number | null;
  copy_text: string;
  archetype: InstagramCopyArchetype;
  status: InstagramDmQueueStatus;
  skip_reason: string | null;
  sent_at: string | null;
  replied_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface InstagramInviteCopyValidation {
  ok: boolean;
  warnings: string[];
  blockingErrors: string[];
  charCount: number;
  lineCount: number;
}

export interface InstagramGovernorResult {
  allowed: boolean;
  dailyCap: number;
  hourlyCap: number;
  reason: string | null;
  tier: "new" | "warm" | "mature";
}

export interface InstagramDmDailyStats {
  sentToday: number;
  sentLastHour: number;
  pendingCount: number;
  repliedToday: number;
  skippedToday: number;
  dailyCap: number;
  remainingToday: number;
}

const URL_OR_DOMAIN_RE =
  /(?:https?:\/\/|www\.|wa\.me\/|ig\.me\/|bit\.ly\/|linktr\.ee\/|\b[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.(?:com\.br|com|net|org|gov\.br|edu\.br|br|io|app|site|me|co|dev|online|store|shop|ai)\b)/i;

const FORBIDDEN_AI_DISCLOSURE_RE =
  /\b(?:intelig[êe]ncia\s+artificial|rob[ôo]|chatbot|bot\s+autom[áa]tico|sou\s+(?:uma?|o)\s+(?:ia|ai|bot)|\bai\b)\b/i;

const GREETINGS = ["Oi", "Olá", "Opa, tudo bem"] as const;

function pickVariant<T>(items: readonly T[], seed: number): T {
  const safeSeed = Number.isFinite(seed) ? Math.abs(Math.floor(seed)) : 0;
  return items[safeSeed % items.length];
}

function stableHashSeed(input: string): number {
  let hash = 0;
  for (let i = 0; i < input.length; i++) {
    hash = (hash * 31 + input.charCodeAt(i)) >>> 0;
  }
  return hash;
}

function formatRating(rating: number | null | undefined): string {
  if (typeof rating !== "number" || !Number.isFinite(rating) || rating <= 0) return "";
  return rating.toFixed(1).replace(/\.0$/, "");
}

function cleanInstagramHandle(raw: string): string {
  const trimmed = String(raw || "").trim();
  const fromUrl = trimmed.match(/instagram\.com\/(?:_u\/)?([a-zA-Z0-9._]{1,30})/i);
  const candidate = (fromUrl ? fromUrl[1] : trimmed)
    .replace(/^ig-pending:/i, "")
    .replace(/^@+/, "")
    .replace(/\/+$/, "")
    .trim()
    .toLowerCase();
  if (!/^[a-z0-9._]{1,30}$/.test(candidate)) {
    throw new Error("Handle do Instagram inválido.");
  }
  return candidate;
}

/**
 * Gera a 1ª DM fria no padrão Sarah v3 para Instagram (Regra do Convite Único):
 * 1–2 linhas, <= 220 caracteres, texto puro, ZERO link/domínio, ZERO termo de robô/IA.
 */
export function generateSarahInstagramInviteCopy(params: {
  companyName: string;
  archetype?: InstagramCopyArchetype;
  rating?: number | null;
  reviewsCount?: number | null;
  category?: string | null;
  city?: string | null;
  variantSeed?: number;
}): { text: string; archetype: InstagramCopyArchetype } {
  const shortName =
    cleanShortCompanyName(params.companyName, params.city) ||
    String(params.companyName || "").trim() ||
    "vocês";

  const ratingStr = formatRating(params.rating);
  const reviews =
    typeof params.reviewsCount === "number" && Number.isFinite(params.reviewsCount) && params.reviewsCount > 0
      ? Math.round(params.reviewsCount)
      : null;

  const archetype: InstagramCopyArchetype =
    params.archetype ||
    (ratingStr && (reviews === null || reviews >= 10) ? "google_praise" : "missing_google");

  const seed =
    params.variantSeed !== undefined
      ? params.variantSeed
      : stableHashSeed(`${shortName}|${archetype}|${params.city || ""}`);

  const greeting = pickVariant(GREETINGS, seed);
  const praiseTag =
    ratingStr && reviews
      ? `com ${ratingStr}★ (${reviews} avaliações)`
      : ratingStr
        ? `com nota ${ratingStr}★`
        : reviews
          ? `com ${reviews} avaliações`
          : "super bem avaliada";

  let text = "";

  if (archetype === "google_praise") {
    const variants = [
      `${greeting}! Vi a ${shortName} no Google ${praiseTag}, parabéns pelo trabalho! Hoje os clientes novos chegam mais pelo Insta ou vocês já têm site próprio?`,
      `${greeting} pessoal da ${shortName}! Encontrei vocês no Google ${praiseTag}, baita trabalho! Hoje o pessoal chega mais aqui pelo Insta ou vocês já usam site próprio?`,
      `${greeting}! Achei a ${shortName} no Google ${praiseTag} e vim conhecer o perfil — hoje os novos clientes vêm mais por aqui ou vocês já têm site próprio?`,
    ];
    text = pickVariant(variants, seed);
  } else if (archetype === "missing_google") {
    const variants = [
      `${greeting} pessoal da ${shortName}! Vi vocês no Google ${praiseTag}, mas não achei site próprio lá — hoje vocês atendem mais por aqui e WhatsApp?`,
      `${greeting}! Encontrei a ${shortName} no Google ${praiseTag} e notei que ainda não aparece site lá — hoje o atendimento de vocês fica mais aqui no Insta mesmo?`,
      `${greeting}! Pesquisei a ${shortName} no Google e vi que vocês ainda não têm site por lá — os clientes novos chegam mais pelo Insta ou indicação?`,
    ];
    text = pickVariant(variants, seed);
  } else if (archetype === "linktree_upgrade") {
    const variants = [
      `${greeting}! Vi a ${shortName} no Google ${praiseTag} e o link aqui da bio — hoje vocês já têm site próprio no Google ou o pessoal agenda mais pelo Insta?`,
      `${greeting} pessoal da ${shortName}! Curti o perfil e o link da bio de vocês — hoje vocês já têm um site próprio aparecendo no Google ou ficam mais pelo Insta?`,
      `${greeting}! Vi a ${shortName} no Google e aqui no Insta com link na bio — vocês já pensaram em ter um site próprio pra captar quem pesquisa no Google?`,
    ];
    text = pickVariant(variants, seed);
  } else {
    // site_modernize
    const variants = [
      `${greeting}! Vi a ${shortName} no Google ${praiseTag} e dei uma olhada no site atual — hoje o grosso dos clientes novos chega pelo Insta ou pelo site mesmo?`,
      `${greeting} pessoal da ${shortName}! Encontrei vocês no Google ${praiseTag} — hoje vocês sentem que o site atual traz clientes ou a maioria ainda vem pelo Insta?`,
      `${greeting}! Vi a ${shortName} no Google ${praiseTag}, parabéns pelo trabalho! Hoje vocês estão renovando o site ou focando mais no atendimento aqui pelo Insta?`,
    ];
    text = pickVariant(variants, seed);
  }

  return { text: text.trim(), archetype };
}

/**
 * Valida a 1ª DM fria segundo a Regra do Convite Único do Instagram:
 *  - Erros bloqueantes: texto vazio, qualquer URL/domínio, menção a "AI"/"robô", > 1000 chars.
 *  - Avisos (não bloqueantes): > 240 chars ou > 2 linhas.
 */
export function validateInstagramInviteCopy(text: string): InstagramInviteCopyValidation {
  const trimmed = String(text || "").trim();
  const charCount = trimmed.length;
  const lineCount = trimmed
    ? trimmed
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter((l) => l.length > 0).length
    : 0;

  const blockingErrors: string[] = [];
  const warnings: string[] = [];

  if (charCount === 0) {
    blockingErrors.push("A mensagem não pode estar vazia.");
  }
  if (URL_OR_DOMAIN_RE.test(trimmed)) {
    blockingErrors.push(
      "Remova links ou domínios da 1ª DM — o Instagram bloqueia/filtra URLs no convite inicial.",
    );
  }
  if (FORBIDDEN_AI_DISCLOSURE_RE.test(trimmed)) {
    blockingErrors.push(
      'Remova referências a "IA", "AI" ou "robô" para manter abordagem humana natural.',
    );
  }
  if (charCount > 1000) {
    blockingErrors.push("Mensagem excede o limite máximo de 1.000 caracteres do Instagram.");
  }

  if (charCount > 240 && charCount <= 1000) {
    warnings.push("Copy acima de 240 caracteres — mensagens mais curtas convertem melhor no convite inicial.");
  }
  if (lineCount > 2) {
    warnings.push("Copy com mais de 2 linhas — prefira 1 a 2 linhas diretas.");
  }

  return {
    ok: blockingErrors.length === 0,
    warnings,
    blockingErrors,
    charCount,
    lineCount,
  };
}

/**
 * Monta a URL correta para abrir o DM na Fila 1-Clique (Gotcha #4 Meta):
 *  - `desktop` (padrão): `https://www.instagram.com/<handle>/` (evita 404 do `ig.me/m/` em contas privadas/pessoais no desktop)
 *  - `mobile`: `https://ig.me/m/<handle>`
 */
export function buildInstagramDmOpenUrl(
  handle: string,
  mode: "desktop" | "mobile" = "desktop",
): string {
  const clean = cleanInstagramHandle(handle);
  if (mode === "mobile") {
    return `https://ig.me/m/${clean}`;
  }
  return `https://www.instagram.com/${clean}/`;
}

function formatBrazilPhoneDisplay(rawPhone: string): string | null {
  const digits = String(rawPhone || "").replace(/\D/g, "");
  if (digits.length < 10) return null;
  const local = digits.startsWith("55") && digits.length >= 12 ? digits.slice(2) : digits;
  if (local.length === 11) {
    return `(${local.slice(0, 2)}) ${local.slice(2, 7)}-${local.slice(7)}`;
  }
  if (local.length === 10) {
    return `(${local.slice(0, 2)}) ${local.slice(2, 6)}-${local.slice(6)}`;
  }
  return rawPhone.trim();
}

/**
 * Monta a mensagem de ponte estratégica Instagram -> WhatsApp (somente pós-resposta, dentro da janela 24h).
 * Quando há número do chip WA saudável, gera link `wa.me` para atrair INBOUND orgânico (aquece o chip de graça!).
 */
export function buildSarahInstagramBridgeMessage(params: {
  companyName: string;
  whatsappNumber?: string | null;
  leadPhone?: string | null;
}): string {
  const shortName =
    cleanShortCompanyName(params.companyName) || String(params.companyName || "").trim() || "vocês";

  const chipDigits = String(params.whatsappNumber || "").replace(/\D/g, "");
  if (chipDigits.length >= 10) {
    const fullChip = chipDigits.startsWith("55") || chipDigits.length > 11 ? chipDigits : `55${chipDigits}`;
    const prefilledText = `Oi! Vim do Instagram sobre a prévia gratuita da ${shortName}`;
    const waLink = `https://wa.me/${fullChip}?text=${encodeURIComponent(prefilledText)}`;
    return `Perfeito! Já vou pedir pro time montar a prévia da ${shortName} usando as fotos do Google e daqui do perfil. Como a prévia interativa com vídeo abre bem melhor no WhatsApp, me dá um "oi" lá que já te envio assim que ficar pronta: ${waLink} (ou se preferir, me passa seu WhatsApp aqui que eu te chamo!).`;
  }

  const formattedLeadPhone = params.leadPhone ? formatBrazilPhoneDisplay(params.leadPhone) : null;
  if (formattedLeadPhone) {
    return `Perfeito! Já vou preparar a prévia gratuita da ${shortName}. Como ela tem versão interativa e vídeo no celular, posso te enviar no WhatsApp ${formattedLeadPhone} assim que ficar pronta, ou prefere outro número direto seu?`;
  }

  return `Perfeito! Já vou preparar a prévia gratuita da ${shortName}. Como a prévia interativa com vídeo abre muito melhor no celular pelo WhatsApp, qual número com DDD eu te envio assim que ficar pronta?`;
}

/**
 * Avalia os limites do Instagram Reputation Governor Anti-Ban (Rota 2 / controle de ritmo seguro).
 *  - Conta nova (< 30d): 0 DMs automatizadas (bloqueado)
 *  - Conta aquecida (30–89d): máx. 12/dia, 4/hora
 *  - Conta madura (90d+): máx. 25/dia, 6/hora
 *  - Circuit breakers imediatos: selfie bloqueada, Action Blocked em cooldown, challenge nas últimas 24h.
 */
export function evaluateInstagramGovernor(params: {
  accountAgeDays: number;
  sentToday: number;
  sentLastHour: number;
  recentChallenges24h?: number;
  actionBlockedUntil?: string | null;
  selfieBlocked?: boolean;
  nowMs?: number;
}): InstagramGovernorResult {
  const nowMs = params.nowMs ?? Date.now();
  const ageDays = Math.max(0, Number.isFinite(params.accountAgeDays) ? params.accountAgeDays : 0);
  const sentToday = Math.max(0, Number.isFinite(params.sentToday) ? params.sentToday : 0);
  const sentLastHour = Math.max(0, Number.isFinite(params.sentLastHour) ? params.sentLastHour : 0);

  const tier: "new" | "warm" | "mature" =
    ageDays < 30 ? "new" : ageDays < 90 ? "warm" : "mature";
  const dailyCap = tier === "new" ? 0 : tier === "warm" ? 12 : 25;
  const hourlyCap = tier === "new" ? 0 : tier === "warm" ? 4 : 6;

  if (params.selfieBlocked) {
    return {
      allowed: false,
      dailyCap,
      hourlyCap,
      reason: "selfie_blocked",
      tier,
    };
  }

  if (params.actionBlockedUntil) {
    const blockedUntilMs = Date.parse(params.actionBlockedUntil);
    if (Number.isFinite(blockedUntilMs) && blockedUntilMs > nowMs) {
      return {
        allowed: false,
        dailyCap,
        hourlyCap,
        reason: "action_blocked_cooldown",
        tier,
      };
    }
  }

  if ((params.recentChallenges24h ?? 0) > 0) {
    return {
      allowed: false,
      dailyCap,
      hourlyCap,
      reason: "recent_challenge_24h",
      tier,
    };
  }

  if (tier === "new") {
    return {
      allowed: false,
      dailyCap: 0,
      hourlyCap: 0,
      reason: "account_too_new",
      tier,
    };
  }

  if (sentToday >= dailyCap) {
    return {
      allowed: false,
      dailyCap,
      hourlyCap,
      reason: "daily_cap_reached",
      tier,
    };
  }

  if (sentLastHour >= hourlyCap) {
    return {
      allowed: false,
      dailyCap,
      hourlyCap,
      reason: "hourly_cap_reached",
      tier,
    };
  }

  return {
    allowed: true,
    dailyCap,
    hourlyCap,
    reason: null,
    tier,
  };
}

/* ============================================================================
   CRUD Multi-Tenant da Fila DM 1-Clique (`instagram_dm_queue`)
   Com fallback gracioso automático via `app_settings` (`ig_dm_queue:<clientId>`)
   caso a migration 037 ainda não tenha sido aplicada no Postgres real.
   ============================================================================ */

function fallbackSettingsKey(clientId: string): string {
  return `ig_dm_queue:${clientId}`;
}

function isMissingQueueTableError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const rec = err as { code?: unknown; message?: unknown; details?: unknown };
  const code = String(rec.code || "");
  const msg = `${String(rec.message || "")} ${String(rec.details || "")}`.toLowerCase();
  return (
    code === "42P01" ||
    code === "PGRST205" ||
    msg.includes("instagram_dm_queue") && (msg.includes("does not exist") || msg.includes("not found") || msg.includes("schema cache"))
  );
}

function requireTenantId(clientId: string): string {
  const clean = String(clientId || "").trim();
  if (!clean) {
    throw new Error("clientId obrigatório para operações na fila DM do Instagram.");
  }
  return clean;
}

function normalizeQueueRow(raw: Record<string, unknown>, clientId: string): InstagramDmQueueItem {
  const statusVal = String(raw.status || "pending");
  const status: InstagramDmQueueStatus =
    statusVal === "sent" || statusVal === "skipped" || statusVal === "replied" ? statusVal : "pending";
  const archVal = String(raw.archetype || "google_praise");
  const archetype: InstagramCopyArchetype =
    archVal === "missing_google" || archVal === "linktree_upgrade" || archVal === "site_modernize"
      ? archVal
      : "google_praise";
  const nowIso = new Date().toISOString();

  return {
    id: String(raw.id || crypto.randomUUID()),
    client_id: String(raw.client_id || clientId),
    lead_id:
      typeof raw.lead_id === "number" || typeof raw.lead_id === "string" ? raw.lead_id : null,
    campaign_id: typeof raw.campaign_id === "string" ? raw.campaign_id : null,
    instance_name: typeof raw.instance_name === "string" ? raw.instance_name : null,
    ig_username: String(raw.ig_username || "").toLowerCase(),
    company_name: typeof raw.company_name === "string" ? raw.company_name : null,
    city: typeof raw.city === "string" ? raw.city : null,
    category: typeof raw.category === "string" ? raw.category : null,
    rating: typeof raw.rating === "number" ? raw.rating : null,
    reviews_count: typeof raw.reviews_count === "number" ? raw.reviews_count : null,
    confidence: typeof raw.confidence === "number" ? raw.confidence : null,
    copy_text: String(raw.copy_text || ""),
    archetype,
    status,
    skip_reason: typeof raw.skip_reason === "string" ? raw.skip_reason : null,
    sent_at: typeof raw.sent_at === "string" ? raw.sent_at : null,
    replied_at: typeof raw.replied_at === "string" ? raw.replied_at : null,
    created_at: typeof raw.created_at === "string" ? raw.created_at : nowIso,
    updated_at: typeof raw.updated_at === "string" ? raw.updated_at : nowIso,
  };
}

async function readFallbackQueue(clientId: string): Promise<InstagramDmQueueItem[]> {
  const { data } = await supabaseAdmin
    .from("app_settings")
    .select("value")
    .eq("key", fallbackSettingsKey(clientId))
    .maybeSingle();

  const rawValue = (data as { value?: string | null } | null)?.value;
  if (!rawValue) return [];
  try {
    const parsed: unknown = JSON.parse(rawValue);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((item): item is Record<string, unknown> => typeof item === "object" && item !== null)
      .map((item) => normalizeQueueRow(item, clientId));
  } catch {
    return [];
  }
}

async function writeFallbackQueue(clientId: string, items: InstagramDmQueueItem[]): Promise<void> {
  const capped = items.slice(0, 1500);
  await supabaseAdmin.from("app_settings").upsert(
    {
      key: fallbackSettingsKey(clientId),
      value: JSON.stringify(capped),
      updated_at: new Date().toISOString(),
    },
    { onConflict: "key" },
  );
}

/**
 * Lista itens da Fila DM 1-Clique do tenant (isolamento estrito por `client_id`).
 */
export async function listInstagramDmQueue(
  clientId: string,
  opts: { status?: InstagramDmQueueStatus | "all"; campaignId?: string | null; limit?: number } = {},
): Promise<InstagramDmQueueItem[]> {
  const tenantId = requireTenantId(clientId);
  const limit = Math.max(1, Math.min(500, opts.limit ?? 100));

  let query = supabaseAdmin
    .from("instagram_dm_queue")
    .select("*")
    .eq("client_id", tenantId)
    .order("created_at", { ascending: true })
    .limit(limit);

  if (opts.status && opts.status !== "all") {
    query = query.eq("status", opts.status);
  }
  if (opts.campaignId) {
    query = query.eq("campaign_id", opts.campaignId);
  }

  const { data, error } = await query;
  if (!error) {
    return (Array.isArray(data) ? data : []).map((row) =>
      normalizeQueueRow(row as Record<string, unknown>, tenantId),
    );
  }

  if (!isMissingQueueTableError(error)) {
    throw new Error(`Erro ao listar fila DM do Instagram: ${error.message}`);
  }

  const items = await readFallbackQueue(tenantId);
  return items
    .filter((item) => (!opts.status || opts.status === "all" ? true : item.status === opts.status))
    .filter((item) => (!opts.campaignId ? true : item.campaign_id === opts.campaignId))
    .slice(0, limit);
}

export interface EnqueueInstagramDmLeadInput {
  leadId?: number | string | null;
  campaignId?: string | null;
  instanceName?: string | null;
  igUsername: string;
  companyName: string;
  city?: string | null;
  category?: string | null;
  rating?: number | null;
  reviewsCount?: number | null;
  confidence?: number | null;
  copyText?: string | null;
  archetype?: InstagramCopyArchetype;
}

/**
 * Enfileira leads elegíveis na Fila DM 1-Clique com deduplicação por `@username` no tenant
 * e geração automática de copy Sarah v3 quando não informada.
 */
export async function enqueueInstagramDmLeads(
  clientId: string,
  leads: EnqueueInstagramDmLeadInput[],
): Promise<{ inserted: InstagramDmQueueItem[]; skippedDuplicates: number; storage: "table" | "app_settings" }> {
  const tenantId = requireTenantId(clientId);
  if (!Array.isArray(leads) || leads.length === 0) {
    return { inserted: [], skippedDuplicates: 0, storage: "table" };
  }

  const nowIso = new Date().toISOString();
  const seenBatch = new Set<string>();
  const prepared: InstagramDmQueueItem[] = [];
  let skippedDuplicates = 0;

  for (let idx = 0; idx < leads.length; idx++) {
    const lead = leads[idx];
    let username: string;
    try {
      username = cleanInstagramHandle(lead.igUsername);
    } catch {
      skippedDuplicates++;
      continue;
    }

    const dedupKey = `${lead.campaignId || ""}::${username}`;
    if (seenBatch.has(dedupKey)) {
      skippedDuplicates++;
      continue;
    }
    seenBatch.add(dedupKey);

    const generated = generateSarahInstagramInviteCopy({
      companyName: lead.companyName,
      archetype: lead.archetype,
      rating: lead.rating,
      reviewsCount: lead.reviewsCount,
      category: lead.category,
      city: lead.city,
      variantSeed: idx,
    });
    const copyText = String(lead.copyText || "").trim() || generated.text;

    prepared.push({
      id: crypto.randomUUID(),
      client_id: tenantId,
      lead_id: lead.leadId ?? null,
      campaign_id: lead.campaignId ?? null,
      instance_name: lead.instanceName ?? null,
      ig_username: username,
      company_name: String(lead.companyName || "").trim() || null,
      city: lead.city ?? null,
      category: lead.category ?? null,
      rating: typeof lead.rating === "number" ? lead.rating : null,
      reviews_count: typeof lead.reviewsCount === "number" ? lead.reviewsCount : null,
      confidence: typeof lead.confidence === "number" ? lead.confidence : null,
      copy_text: copyText,
      archetype: lead.archetype || generated.archetype,
      status: "pending",
      skip_reason: null,
      sent_at: null,
      replied_at: null,
      created_at: nowIso,
      updated_at: nowIso,
    });
  }

  if (prepared.length === 0) {
    return { inserted: [], skippedDuplicates, storage: "table" };
  }

  // Checa duplicatas já existentes na tabela do tenant
  const usernames = Array.from(new Set(prepared.map((p) => p.ig_username)));
  const existingRes = await supabaseAdmin
    .from("instagram_dm_queue")
    .select("ig_username, campaign_id, status")
    .eq("client_id", tenantId)
    .in("ig_username", usernames);

  if (!existingRes.error) {
    const existingKeys = new Set<string>();
    for (const row of existingRes.data || []) {
      const rec = row as { ig_username?: string; campaign_id?: string | null };
      if (rec.ig_username) {
        existingKeys.add(`${rec.campaign_id || ""}::${rec.ig_username.toLowerCase()}`);
      }
    }

    const toInsert = prepared.filter((item) => {
      const k = `${item.campaign_id || ""}::${item.ig_username}`;
      if (existingKeys.has(k)) {
        skippedDuplicates++;
        return false;
      }
      return true;
    });

    if (toInsert.length === 0) {
      return { inserted: [], skippedDuplicates, storage: "table" };
    }

    const insertPayload = toInsert.map((item) => ({
      id: item.id,
      client_id: tenantId,
      lead_id: typeof item.lead_id === "number" ? item.lead_id : item.lead_id ? Number(item.lead_id) || null : null,
      campaign_id: item.campaign_id,
      instance_name: item.instance_name,
      ig_username: item.ig_username,
      company_name: item.company_name,
      city: item.city,
      category: item.category,
      rating: item.rating,
      reviews_count: item.reviews_count,
      confidence: item.confidence,
      copy_text: item.copy_text,
      archetype: item.archetype,
      status: item.status,
      created_at: item.created_at,
      updated_at: item.updated_at,
    }));

    const { data, error } = await supabaseAdmin
      .from("instagram_dm_queue")
      .insert(insertPayload)
      .select("*");

    if (!error) {
      return {
        inserted: (Array.isArray(data) ? data : toInsert).map((row) =>
          normalizeQueueRow(row as Record<string, unknown>, tenantId),
        ),
        skippedDuplicates,
        storage: "table",
      };
    }

    if (!isMissingQueueTableError(error)) {
      throw new Error(`Erro ao enfileirar leads na fila DM do Instagram: ${error.message}`);
    }
  } else if (!isMissingQueueTableError(existingRes.error)) {
    throw new Error(`Erro ao consultar duplicatas da fila DM do Instagram: ${existingRes.error.message}`);
  }

  // Fallback gracioso em `app_settings` (`ig_dm_queue:<clientId>`)
  const current = await readFallbackQueue(tenantId);
  const existingKeys = new Set(current.map((item) => `${item.campaign_id || ""}::${item.ig_username.toLowerCase()}`));
  const toAppend: InstagramDmQueueItem[] = [];
  for (const item of prepared) {
    const k = `${item.campaign_id || ""}::${item.ig_username}`;
    if (existingKeys.has(k)) {
      skippedDuplicates++;
      continue;
    }
    toAppend.push(item);
  }

  if (toAppend.length > 0) {
    await writeFallbackQueue(tenantId, [...current, ...toAppend]);
  }
  return { inserted: toAppend, skippedDuplicates, storage: "app_settings" };
}

/**
 * Marca um item da Fila DM como enviado (`sent`).
 */
export async function markInstagramDmItemSent(
  clientId: string,
  itemId: string,
  opts: { copyText?: string; instanceName?: string | null } = {},
): Promise<InstagramDmQueueItem | null> {
  const tenantId = requireTenantId(clientId);
  const nowIso = new Date().toISOString();

  const patch: Record<string, unknown> = {
    status: "sent",
    sent_at: nowIso,
    updated_at: nowIso,
  };
  if (opts.copyText && opts.copyText.trim()) patch.copy_text = opts.copyText.trim();
  if (opts.instanceName !== undefined) patch.instance_name = opts.instanceName;

  const { data, error } = await supabaseAdmin
    .from("instagram_dm_queue")
    .update(patch)
    .eq("id", itemId)
    .eq("client_id", tenantId)
    .select("*")
    .maybeSingle();

  if (!error) {
    return data ? normalizeQueueRow(data as Record<string, unknown>, tenantId) : null;
  }
  if (!isMissingQueueTableError(error)) {
    throw new Error(`Erro ao marcar DM como enviada: ${error.message}`);
  }

  const items = await readFallbackQueue(tenantId);
  let updated: InstagramDmQueueItem | null = null;
  const next = items.map((item) => {
    if (item.id !== itemId) return item;
    updated = {
      ...item,
      status: "sent",
      sent_at: nowIso,
      updated_at: nowIso,
      ...(opts.copyText?.trim() ? { copy_text: opts.copyText.trim() } : {}),
      ...(opts.instanceName !== undefined ? { instance_name: opts.instanceName } : {}),
    };
    return updated;
  });
  if (updated) await writeFallbackQueue(tenantId, next);
  return updated;
}

/**
 * Marca um item da Fila DM como pulado (`skipped`) com motivo opcional.
 */
export async function markInstagramDmItemSkipped(
  clientId: string,
  itemId: string,
  reason?: string | null,
): Promise<InstagramDmQueueItem | null> {
  const tenantId = requireTenantId(clientId);
  const nowIso = new Date().toISOString();
  const cleanReason = reason ? String(reason).trim().slice(0, 200) : null;

  const { data, error } = await supabaseAdmin
    .from("instagram_dm_queue")
    .update({
      status: "skipped",
      skip_reason: cleanReason,
      updated_at: nowIso,
    })
    .eq("id", itemId)
    .eq("client_id", tenantId)
    .select("*")
    .maybeSingle();

  if (!error) {
    return data ? normalizeQueueRow(data as Record<string, unknown>, tenantId) : null;
  }
  if (!isMissingQueueTableError(error)) {
    throw new Error(`Erro ao marcar DM como pulada: ${error.message}`);
  }

  const items = await readFallbackQueue(tenantId);
  let updated: InstagramDmQueueItem | null = null;
  const next = items.map((item) => {
    if (item.id !== itemId) return item;
    updated = {
      ...item,
      status: "skipped",
      skip_reason: cleanReason,
      updated_at: nowIso,
    };
    return updated;
  });
  if (updated) await writeFallbackQueue(tenantId, next);
  return updated;
}

/**
 * Marca um item da Fila DM como respondido (`replied`) — por `itemId` ou `@username`
 * (usado pelo webhook oficial quando o lead responde e reconcilia `ig-pending:<handle>` -> `ig:<igsid>`).
 */
export async function markInstagramDmItemReplied(
  clientId: string,
  matcher: { itemId?: string; igUsername?: string },
): Promise<InstagramDmQueueItem | null> {
  const tenantId = requireTenantId(clientId);
  const nowIso = new Date().toISOString();

  let cleanHandle: string | null = null;
  if (matcher.igUsername) {
    try {
      cleanHandle = cleanInstagramHandle(matcher.igUsername);
    } catch {
      cleanHandle = null;
    }
  }
  if (!matcher.itemId && !cleanHandle) return null;

  let query = supabaseAdmin
    .from("instagram_dm_queue")
    .update({
      status: "replied",
      replied_at: nowIso,
      updated_at: nowIso,
    })
    .eq("client_id", tenantId);

  if (matcher.itemId) {
    query = query.eq("id", matcher.itemId);
  } else if (cleanHandle) {
    query = query.eq("ig_username", cleanHandle).in("status", ["pending", "sent"]);
  }

  const { data, error } = await query.select("*").limit(1).maybeSingle();
  if (!error) {
    return data ? normalizeQueueRow(data as Record<string, unknown>, tenantId) : null;
  }
  if (!isMissingQueueTableError(error)) {
    throw new Error(`Erro ao marcar DM como respondida: ${error.message}`);
  }

  const items = await readFallbackQueue(tenantId);
  let updated: InstagramDmQueueItem | null = null;
  const next = items.map((item) => {
    const matchesId = Boolean(matcher.itemId && item.id === matcher.itemId);
    const matchesHandle = Boolean(
      !matcher.itemId &&
        cleanHandle &&
        item.ig_username.toLowerCase() === cleanHandle &&
        (item.status === "pending" || item.status === "sent"),
    );
    if (!updated && (matchesId || matchesHandle)) {
      updated = {
        ...item,
        status: "replied",
        replied_at: nowIso,
        updated_at: nowIso,
      };
      return updated;
    }
    return item;
  });
  if (updated) await writeFallbackQueue(tenantId, next);
  return updated;
}

function getSaoPauloDayKey(ms: number): string {
  try {
    return new Intl.DateTimeFormat("en-CA", {
      timeZone: "America/Sao_Paulo",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(new Date(ms));
  } catch {
    return new Date(ms).toISOString().slice(0, 10);
  }
}

/**
 * Calcula estatísticas diárias/horárias da Fila DM 1-Clique do tenant (fuso America/Sao_Paulo).
 */
export async function getInstagramDmDailyStats(
  clientId: string,
  opts: { nowMs?: number; dailyCap?: number } = {},
): Promise<InstagramDmDailyStats> {
  const tenantId = requireTenantId(clientId);
  const nowMs = opts.nowMs ?? Date.now();
  const dailyCap = Math.max(1, Math.min(100, opts.dailyCap ?? 15));
  const todayKey = getSaoPauloDayKey(nowMs);
  const oneHourAgoMs = nowMs - 60 * 60 * 1000;

  const items = await listInstagramDmQueue(tenantId, { status: "all", limit: 500 });

  let sentToday = 0;
  let sentLastHour = 0;
  let pendingCount = 0;
  let repliedToday = 0;
  let skippedToday = 0;

  for (const item of items) {
    if (item.status === "pending") {
      pendingCount++;
      continue;
    }
    if (item.sent_at) {
      const sentMs = Date.parse(item.sent_at);
      if (Number.isFinite(sentMs)) {
        if (getSaoPauloDayKey(sentMs) === todayKey) sentToday++;
        if (sentMs >= oneHourAgoMs && sentMs <= nowMs) sentLastHour++;
      }
    }
    if (item.status === "replied" && item.replied_at) {
      const repMs = Date.parse(item.replied_at);
      if (Number.isFinite(repMs) && getSaoPauloDayKey(repMs) === todayKey) {
        repliedToday++;
      }
    }
    if (item.status === "skipped") {
      const updMs = Date.parse(item.updated_at);
      if (Number.isFinite(updMs) && getSaoPauloDayKey(updMs) === todayKey) {
        skippedToday++;
      }
    }
  }

  return {
    sentToday,
    sentLastHour,
    pendingCount,
    repliedToday,
    skippedToday,
    dailyCap,
    remainingToday: Math.max(0, dailyCap - sentToday),
  };
}
