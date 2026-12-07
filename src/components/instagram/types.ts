/**
 * Tipos e helpers 100% client-safe para toda a UI Omnichannel Instagram.
 * ZERO importação de módulos Node/server-only (supabaseAdmin, crypto, etc.).
 */

import {
  isInstagramJid,
  isInstagramPendingJid,
  extractInstagramPendingHandle,
  extractInstagramScopedId,
} from "@/lib/jid-utils";
import type { Conversation } from "@/types";

export {
  isInstagramJid,
  isInstagramPendingJid,
  extractInstagramPendingHandle,
  extractInstagramScopedId,
};

export type ChannelFamily = "whatsapp" | "instagram";
export type ChannelFilterValue = "all" | "whatsapp" | "instagram";
export type OutreachChannelStrategy = "whatsapp" | "instagram" | "cascade";
export type InstagramOutreachMode = "assisted_1click" | "browser_worker";
export type InstagramCopyArchetype =
  | "google_praise"
  | "missing_google"
  | "linktree_upgrade"
  | "site_modernize";
export type InstagramDmQueueStatus = "pending" | "sent" | "skipped" | "replied";

export interface InstagramConnectionSummary {
  id: string;
  instance_name: string;
  provider: string;
  status: string;
  agent_id: number | null;
  ig_account_id: string | null;
  ig_username: string | null;
  token_expires_at: string | null;
  enabled: boolean;
  outreach_mode: InstagramOutreachMode;
  hasAccessToken: boolean;
  hasWebhookSecret: boolean;
}

export interface InstagramConnectionsResponse {
  ok: boolean;
  connections: InstagramConnectionSummary[];
  webhookUrl: string;
  oauthConfigured: boolean;
  verifyTokenHint?: string | null;
  error?: string;
}

export interface InstagramDmQueueItemClient {
  id: string;
  lead_id?: string | number | null;
  campaign_id?: string | null;
  company_name?: string | null;
  ig_username: string;
  copy_text: string;
  archetype?: InstagramCopyArchetype | null;
  status: InstagramDmQueueStatus;
  confidence?: number | null;
  source?: string | null;
  rating?: number | null;
  reviews_count?: number | null;
  category?: string | null;
  city?: string | null;
  website?: string | null;
  phone?: string | null;
  skip_reason?: string | null;
  sent_at?: string | null;
  replied_at?: string | null;
  created_at?: string | null;
}

export interface InstagramDmQueueStatsClient {
  sentToday: number;
  dailyCap: number;
  pendingCount: number;
  repliedCount?: number;
  repliedToday?: number;
  skippedCount?: number;
  skippedToday?: number;
  sentLastHour?: number;
  remainingToday?: number;
}

export interface InstagramGovernorClient {
  allowed: boolean;
  dailyCap: number;
  hourlyCap: number;
  reason: string | null;
  tier: "new" | "warm" | "mature";
}

export interface InstagramInviteCopyValidationClient {
  ok: boolean;
  warnings: string[];
  blockingErrors: string[];
  charCount: number;
  lineCount: number;
}

export interface AgentChannelSettings {
  whatsapp_enabled: boolean;
  instagram_enabled: boolean;
  instagram_audio_transcription: boolean;
  instagram_to_whatsapp_bridge: boolean;
  instagram_bridge_whatsapp_phone: string;
  instagram_comment_to_dm: boolean;
  instagram_comment_keywords: string;
  instagram_comment_reply_text: string;
  instagram_followup_before_24h: boolean;
  instagram_followup_wa_fallback: boolean;
}

export const DEFAULT_AGENT_CHANNEL_SETTINGS: AgentChannelSettings = {
  whatsapp_enabled: true,
  instagram_enabled: false,
  instagram_audio_transcription: true,
  instagram_to_whatsapp_bridge: true,
  instagram_bridge_whatsapp_phone: "",
  instagram_comment_to_dm: false,
  instagram_comment_keywords: "site, quero, orçamento, previa, prévia",
  instagram_comment_reply_text:
    "Oi! Vi seu comentário agora — te chamei aqui na DM pra te mostrar os detalhes rapidinho.",
  instagram_followup_before_24h: true,
  instagram_followup_wa_fallback: true,
};

export interface OmnichannelConversationExtra {
  channel?: ChannelFamily;
  ig_window_expires_at?: string | null;
  last_customer_message_at?: string | null;
  instagram_username?: string | null;
}

export type OmnichannelConversation = Conversation & OmnichannelConversationExtra;

export interface CopyArchetypeOption {
  id: InstagramCopyArchetype;
  label: string;
  hint: string;
}

export const SARAH_INSTAGRAM_ARCHETYPES: readonly CopyArchetypeOption[] = [
  {
    id: "google_praise",
    label: "Elogio Google",
    hint: "Elogia avaliações e pergunta se clientes chegam pelo Insta ou site",
  },
  {
    id: "missing_google",
    label: "Ausência no Google",
    hint: "Aponta que não achou site próprio no Google de forma leve",
  },
  {
    id: "linktree_upgrade",
    label: "Upgrade Linktree",
    hint: "Para quem usa só agregador/link na bio sem site próprio",
  },
  {
    id: "site_modernize",
    label: "Modernizar Site",
    hint: "Para empresas com site antigo ou que não converte bem",
  },
];

const URL_OR_DOMAIN_RE =
  /(?:https?:\/\/|www\.|wa\.me\/|ig\.me\/|bit\.ly\/|linktr\.ee\/|\b[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.(?:com\.br|com|net|org|gov\.br|edu\.br|br|io|app|site|me|co|dev|online|store|shop|ai)\b)/i;

const FORBIDDEN_AI_DISCLOSURE_RE =
  /\b(?:intelig[êe]ncia\s+artificial|rob[ôo]|chatbot|bot\s+autom[áa]tico|sou\s+(?:uma?|o)\s+(?:ia|ai|bot)|\bai\b)\b/i;

export function isInstagramProviderClient(provider?: string | null): boolean {
  const norm = String(provider || "").trim().toLowerCase();
  return norm === "instagram_official" || norm === "instagram_browser" || norm.startsWith("instagram");
}

export function isInstagramConversationClient(conv?: {
  id?: string | null;
  channel?: string | null;
  instance_name?: string | null;
  last_instance?: string | null;
} | null): boolean {
  if (!conv) return false;
  if (conv.channel === "instagram") return true;
  if (isInstagramJid(conv.id)) return true;
  const inst = String(conv.instance_name || conv.last_instance || "").toLowerCase();
  return inst.startsWith("ig_");
}

export function cleanInstagramHandleClient(raw?: string | null): string {
  const trimmed = String(raw || "").trim();
  if (!trimmed) return "";
  const fromUrl = trimmed.match(/instagram\.com\/(?:_u\/)?([a-zA-Z0-9._]{1,30})/i);
  const candidate = (fromUrl ? fromUrl[1] : trimmed)
    .replace(/^ig-pending:/i, "")
    .replace(/^@+/, "")
    .replace(/\/+$/, "")
    .trim()
    .toLowerCase();
  return /^[a-z0-9._]{1,30}$/.test(candidate) ? candidate : "";
}

/**
 * Monta a URL correta para abrir o perfil/DM na Fila 1-Clique (Gotcha #4 Meta):
 * - Desktop: `https://www.instagram.com/<handle>/` (evita 404 do ig.me em contas privadas/pessoais)
 * - Mobile: `https://ig.me/m/<handle>`
 */
export function buildInstagramOpenUrlClient(
  handle: string,
  mode: "auto" | "desktop" | "mobile" = "auto",
): string {
  const clean = cleanInstagramHandleClient(handle);
  if (!clean) return "https://www.instagram.com/";

  let resolvedMode: "desktop" | "mobile" = mode === "auto" ? "desktop" : mode;
  if (mode === "auto" && typeof navigator !== "undefined") {
    const ua = navigator.userAgent || "";
    if (/Android|iPhone|iPad|iPod|Mobile/i.test(ua)) {
      resolvedMode = "mobile";
    }
  }

  return resolvedMode === "mobile"
    ? `https://ig.me/m/${clean}`
    : `https://www.instagram.com/${clean}/`;
}

/**
 * Valida a 1ª DM fria segundo a Regra do Convite Único do Instagram:
 * - Bloqueante: texto vazio, URL/domínio, menção a AI/robô, > 1000 chars.
 * - Aviso: > 240 chars ou > 2 linhas.
 */
export function validateInstagramInviteCopyClient(text: string): InstagramInviteCopyValidationClient {
  const trimmed = String(text || "").trim();
  const charCount = trimmed.length;
  const lineCount = trimmed
    ? trimmed
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line.length > 0).length
    : 0;

  const blockingErrors: string[] = [];
  const warnings: string[] = [];

  if (charCount === 0) {
    blockingErrors.push("A mensagem não pode estar vazia.");
  }
  if (URL_OR_DOMAIN_RE.test(trimmed)) {
    blockingErrors.push(
      "Remova links ou domínios da 1ª DM — o Instagram filtra URLs no convite inicial.",
    );
  }
  if (FORBIDDEN_AI_DISCLOSURE_RE.test(trimmed)) {
    blockingErrors.push(
      'Remova menções a "AI", "IA" ou "robô" para manter abordagem humana natural.',
    );
  }
  if (charCount > 1000) {
    blockingErrors.push("Mensagem excede o limite de 1.000 caracteres do Instagram.");
  }

  if (charCount > 240 && charCount <= 1000) {
    warnings.push("Acima de 240 caracteres — convites mais curtos convertem melhor.");
  }
  if (lineCount > 2) {
    warnings.push("Mais de 2 linhas — prefira 1 a 2 linhas diretas.");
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
 * Gera uma prévia client-side da copy Sarah v3 (usada apenas como fallback imediato).
 */
export function generateSarahInviteFallbackClient(params: {
  companyName?: string | null;
  archetype: InstagramCopyArchetype;
  rating?: number | null;
  reviewsCount?: number | null;
}): string {
  const name = String(params.companyName || "").trim() || "vocês";
  const ratingStr =
    typeof params.rating === "number" && Number.isFinite(params.rating) && params.rating > 0
      ? params.rating.toFixed(1).replace(/\.0$/, "")
      : "";
  const reviews =
    typeof params.reviewsCount === "number" && Number.isFinite(params.reviewsCount) && params.reviewsCount > 0
      ? Math.round(params.reviewsCount)
      : null;

  const praiseTag =
    ratingStr && reviews
      ? `com ${ratingStr}★ (${reviews} avaliações)`
      : ratingStr
        ? `com nota ${ratingStr}★`
        : reviews
          ? `com ${reviews} avaliações`
          : "super bem avaliada";

  switch (params.archetype) {
    case "missing_google":
      return `Oi pessoal da ${name}! Vi vocês no Google ${praiseTag}, mas não achei site próprio lá — hoje vocês atendem mais por aqui e WhatsApp?`;
    case "linktree_upgrade":
      return `Oi! Vi a ${name} no Google ${praiseTag} e o link aqui da bio — hoje vocês já têm site próprio no Google ou o pessoal agenda mais pelo Insta?`;
    case "site_modernize":
      return `Oi! Vi a ${name} no Google ${praiseTag} e dei uma olhada no site atual — hoje o grosso dos clientes novos chega pelo Insta ou pelo site mesmo?`;
    case "google_praise":
    default:
      return `Oi! Vi a ${name} no Google ${praiseTag}, parabéns pelo trabalho! Hoje os clientes novos chegam mais pelo Insta ou vocês já têm site próprio?`;
  }
}

function formatBrazilLeadPhoneClient(rawPhone?: string | null): string | null {
  const leadDigits = String(rawPhone || "").replace(/\D/g, "");
  if (leadDigits.length < 10) return null;
  const local = leadDigits.startsWith("55") && leadDigits.length >= 12 ? leadDigits.slice(2) : leadDigits;
  if (local.length === 11) {
    return `(${local.slice(0, 2)}) ${local.slice(2, 7)}-${local.slice(7)}`;
  }
  if (local.length === 10) {
    return `(${local.slice(0, 2)}) ${local.slice(2, 6)}-${local.slice(6)}`;
  }
  return leadDigits;
}

export function buildGenericWhatsappBridgeDraftClient(params: {
  companyName?: string | null;
  leadPhone?: string | null;
}): string {
  const name = String(params.companyName || "").trim();
  const greeting = name ? `Perfeito, ${name}!` : "Perfeito!";
  const formatted = formatBrazilLeadPhoneClient(params.leadPhone);
  if (formatted) {
    return `${greeting} Para continuarmos o atendimento com mais agilidade, posso te chamar no WhatsApp ${formatted} ou prefere outro número direto seu?`;
  }
  return `${greeting} Para continuarmos nosso atendimento com mais agilidade pelo WhatsApp, qual número com DDD você prefere que eu te chame?`;
}

export function buildSarahBridgeDraftClient(params: {
  companyName?: string | null;
  leadPhone?: string | null;
  whatsappChipPhone?: string | null;
}): string {
  const name = String(params.companyName || "").trim() || "vocês";
  const chipDigits = String(params.whatsappChipPhone || "").replace(/\D/g, "");
  if (chipDigits.length >= 10) {
    const full = chipDigits.startsWith("55") || chipDigits.length > 11 ? chipDigits : `55${chipDigits}`;
    const text = `Oi! Vim do Instagram sobre a prévia gratuita da ${name}`;
    return `Perfeito! Já vou pedir pro time montar a prévia da ${name}. Como a versão interativa com vídeo abre melhor no WhatsApp, me dá um "oi" lá que já te envio assim que ficar pronta: https://wa.me/${full}?text=${encodeURIComponent(text)} (ou se preferir, me passa seu número aqui que eu te chamo!).`;
  }

  const formatted = formatBrazilLeadPhoneClient(params.leadPhone);
  if (formatted) {
    return `Perfeito! Já vou preparar a prévia gratuita da ${name}. Como ela tem versão interativa no celular, posso te enviar no WhatsApp ${formatted} assim que ficar pronta, ou prefere outro número direto seu?`;
  }

  return `Perfeito! Já vou preparar a prévia gratuita da ${name}. Como a prévia interativa com vídeo abre muito melhor no celular pelo WhatsApp, qual número com DDD eu te envio assim que ficar pronta?`;
}

export interface InstagramWindowStatus {
  state: "open" | "expiring" | "expired" | "unknown";
  label: string;
  shortLabel: string;
  remainingMs: number;
}

export function getInstagramWindowStatus(
  expiresAt?: string | null,
  nowMs?: number,
): InstagramWindowStatus {
  if (!expiresAt) {
    return {
      state: "unknown",
      label: "Aguardando resposta",
      shortLabel: "Aguardando",
      remainingMs: 0,
    };
  }
  const ts = Date.parse(expiresAt);
  if (!Number.isFinite(ts)) {
    return {
      state: "unknown",
      label: "Aguardando resposta",
      shortLabel: "Aguardando",
      remainingMs: 0,
    };
  }
  const now = nowMs ?? Date.now();
  const remainingMs = ts - now;
  if (remainingMs <= 0) {
    return {
      state: "expired",
      label: "Janela 24h fechada",
      shortLabel: "Encerrada",
      remainingMs: 0,
    };
  }

  const totalMinutes = Math.max(1, Math.floor(remainingMs / 60_000));
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;

  if (remainingMs < 4 * 60 * 60 * 1000) {
    const timeText = hours > 0 ? `${hours}h${String(minutes).padStart(2, "0")}m` : `${minutes}m`;
    return {
      state: "expiring",
      label: `Fecha em ${timeText}`,
      shortLabel: `Fecha em ${timeText}`,
      remainingMs,
    };
  }

  return {
    state: "open",
    label: `Janela ${hours}h`,
    shortLabel: `${hours}h`,
    remainingMs,
  };
}

export function formatInstagramSourceBadge(
  source?: string | null,
  confidence?: number | null,
): { label: string; tone: "high" | "medium" | "neutral" } {
  const norm = String(source || "").trim().toLowerCase();
  const conf = typeof confidence === "number" && Number.isFinite(confidence) ? Math.round(confidence) : null;

  let base = "IG";
  if (norm === "maps") base = "Maps";
  else if (norm === "site") base = "Site";
  else if (norm === "aggregator") base = "Bio";
  else if (norm === "web") base = "Web";
  else if (norm === "manual") base = "Manual";

  const label = conf !== null && norm === "web" ? `${base} ${conf}%` : conf !== null && conf > 0 ? `${base} ${conf}%` : base;
  const tone: "high" | "medium" | "neutral" =
    norm === "maps" || norm === "site" || (conf !== null && conf >= 75)
      ? "high"
      : conf !== null && conf >= 50
        ? "medium"
        : "neutral";

  return { label, tone };
}

export function normalizeAgentChannelSettings(raw: unknown): AgentChannelSettings {
  const src = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  return {
    whatsapp_enabled: src.whatsapp_enabled !== false,
    instagram_enabled: src.instagram_enabled === true,
    instagram_audio_transcription: src.instagram_audio_transcription !== false,
    instagram_to_whatsapp_bridge: src.instagram_to_whatsapp_bridge !== false,
    instagram_bridge_whatsapp_phone:
      typeof src.instagram_bridge_whatsapp_phone === "string"
        ? src.instagram_bridge_whatsapp_phone
        : "",
    instagram_comment_to_dm: src.instagram_comment_to_dm === true,
    instagram_comment_keywords: Array.isArray(src.instagram_comment_keywords)
      ? src.instagram_comment_keywords
          .filter((k): k is string => typeof k === "string" && k.trim().length > 0)
          .join(", ")
      : typeof src.instagram_comment_keywords === "string"
        ? src.instagram_comment_keywords
        : DEFAULT_AGENT_CHANNEL_SETTINGS.instagram_comment_keywords,
    instagram_comment_reply_text:
      typeof src.instagram_comment_reply_text === "string"
        ? src.instagram_comment_reply_text
        : DEFAULT_AGENT_CHANNEL_SETTINGS.instagram_comment_reply_text,
    instagram_followup_before_24h: src.instagram_followup_before_24h !== false,
    instagram_followup_wa_fallback: src.instagram_followup_wa_fallback !== false,
  };
}
