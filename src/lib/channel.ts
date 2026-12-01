/**
 * Channel router — unifica envio entre Evolution API v2 (Node.js/Baileys),
 * Evolution API GO (Go/whatsmeow) e WhatsApp Cloud API (oficial Meta).
 *
 * Como decide:
 *  - Lê `channel_connections` por instance_name.
 *  - provider === "whatsapp_cloud"  → usa lib/whatsapp-cloud.ts com config em provider_config (JSONB).
 *  - provider === "evolution_go"    → tenta lib/providers/evolution-go.ts com fallback para evolution-v2.ts.
 *  - provider === "evolution" (def) → usa lib/providers/evolution-v2.ts com fallback para evolution-go.ts.
 *
 * O resto do sistema (agent/process, send-message, follow-up, disparo, workers) chama estes helpers
 * sem se importar com o provider. A chave estável é "instanceName".
 */

import { supabaseAdmin as supabase } from "@/lib/supabase_admin";
import { whatsappCloud, type WhatsAppCloudConfig } from "@/lib/whatsapp-cloud";
import {
  fetchInstagramUserProfile,
  sendInstagramImageMessage,
  sendInstagramTextMessage,
  type InstagramOfficialConfig,
} from "@/lib/instagram-official";
import { isInstagramJid } from "@/lib/jid-utils";
import { evolutionGo } from "@/lib/providers/evolution-go";
import { evolutionV2 } from "@/lib/providers/evolution-v2";
import {
  WHATSAPP_PROVIDERS,
  INSTAGRAM_PROVIDERS,
  isInstagramProvider,
  isWhatsAppProvider,
  getChannelFamily,
  type ChannelProviderType,
  type WhatsAppProvider,
  type SendResult,
  type MediaData,
  type ConnectionStatus,
  type QRCodeResult,
} from "@/lib/providers/types";
import { fetchPublicHttpUrl } from "@/lib/safe-url";

export {
  WHATSAPP_PROVIDERS,
  INSTAGRAM_PROVIDERS,
  isInstagramProvider,
  isWhatsAppProvider,
  getChannelFamily,
};

export type ResolvedChannel = {
  instance_name: string;
  provider: ChannelProviderType | string;
  agent_id?: number | null;
  client_id?: string | null;
  status?: string | null;
  cloud?: WhatsAppCloudConfig | null;
  instagram?: InstagramOfficialConfig | null;
  provider_config?: Record<string, unknown> | null;
};

const channelCache = new Map<string, { value: ResolvedChannel; ts: number }>();
const CACHE_TTL_MS = 30_000;
const CHANNEL_CACHE_MAX_ENTRIES = 500;

function setChannelCache(instanceName: string, value: ResolvedChannel): void {
  const now = Date.now();
  for (const [k, entry] of channelCache) {
    if (now - entry.ts >= CACHE_TTL_MS) {
      channelCache.delete(k);
    }
  }
  if (channelCache.has(instanceName)) {
    channelCache.delete(instanceName);
  }
  while (channelCache.size >= CHANNEL_CACHE_MAX_ENTRIES) {
    const oldestKey = channelCache.keys().next().value;
    if (oldestKey === undefined) break;
    channelCache.delete(oldestKey);
  }
  channelCache.set(instanceName, { value, ts: now });
}

function extractInstagramConfig(
  raw: Record<string, unknown> | null | undefined,
): InstagramOfficialConfig {
  const cfg = raw && typeof raw === "object" ? raw : {};
  const str = (key: string): string | null =>
    typeof cfg[key] === "string" && (cfg[key] as string).trim()
      ? (cfg[key] as string).trim()
      : null;

  return {
    ig_account_id: str("ig_account_id") || "",
    ig_username: str("ig_username"),
    access_token: str("access_token") || "",
    token_expires_at: str("token_expires_at"),
    token_issued_at: str("token_issued_at"),
    verify_token: str("verify_token"),
    meta_app_secret: str("meta_app_secret"),
    graph_version: str("graph_version"),
    enabled: cfg.enabled === false ? false : true,
    outreach_mode: cfg.outreach_mode === "browser_worker" ? "browser_worker" : "assisted_1click",
  };
}

export async function resolveChannel(instanceName: string, opts: { fresh?: boolean } = {}): Promise<ResolvedChannel> {
  if (!opts.fresh) {
    const cached = channelCache.get(instanceName);
    if (cached) {
      if (Date.now() - cached.ts < CACHE_TTL_MS) {
        channelCache.delete(instanceName);
        channelCache.set(instanceName, cached);
        return cached.value;
      }
      channelCache.delete(instanceName);
    }
  }

  const res = await supabase
    .from("channel_connections")
    .select("instance_name, provider, agent_id, client_id, status, provider_config")
    .eq("instance_name", instanceName)
    .maybeSingle();
  const data = res?.data ?? null;

  const provider = (data?.provider || "evolution") as ResolvedChannel["provider"];
  const rawConfig =
    data?.provider_config && typeof data.provider_config === "object"
      ? (data.provider_config as Record<string, unknown>)
      : null;
  let cloud: WhatsAppCloudConfig | null = null;
  let instagram: InstagramOfficialConfig | null = null;

  if (provider === "whatsapp_cloud") {
    const cfg = data?.provider_config || {};
    cloud = {
      phone_number_id:     cfg.phone_number_id,
      access_token:        cfg.access_token,
      business_account_id: cfg.business_account_id,
      verify_token:        cfg.verify_token,
      app_secret:          cfg.app_secret,
      graph_version:       cfg.graph_version,
    };
  } else if (isInstagramProvider(provider)) {
    instagram = extractInstagramConfig(rawConfig);
  }

  const value: ResolvedChannel = {
    instance_name: instanceName,
    provider,
    agent_id: data?.agent_id ?? null,
    client_id: data?.client_id ?? null,
    status: data?.status ?? null,
    cloud,
    instagram,
    provider_config: rawConfig,
  };
  setChannelCache(instanceName, value);
  return value;
}

export function invalidateChannelCache(instanceName?: string) {
  if (instanceName) channelCache.delete(instanceName);
  else channelCache.clear();
}

export async function resolveConnectionFromPhoneNumberId(
  phoneNumberId: string,
): Promise<{ instanceName: string; clientId: string } | null> {
  const res = await supabase
    .from("channel_connections")
    .select("instance_name, client_id")
    .eq("provider", "whatsapp_cloud")
    .eq("provider_config->>phone_number_id", phoneNumberId)
    .maybeSingle();
  const data = res?.data ?? null;
  if (!data?.instance_name || !data?.client_id) return null;
  return { instanceName: data.instance_name, clientId: data.client_id };
}

export async function resolveConnectionFromIgAccountId(
  igAccountId: string,
): Promise<{
  instanceName: string;
  clientId: string;
  agentId: number | null;
  config: InstagramOfficialConfig;
} | null> {
  const cleanId = String(igAccountId || "").trim();
  if (!cleanId) return null;
  const res = await supabase
    .from("channel_connections")
    .select("instance_name, client_id, agent_id, provider_config")
    .eq("provider", "instagram_official")
    .eq("provider_config->>ig_account_id", cleanId)
    .maybeSingle();
  const data = res?.data ?? null;
  if (!data?.instance_name || !data?.client_id) return null;
  const rawConfig =
    data.provider_config && typeof data.provider_config === "object"
      ? (data.provider_config as Record<string, unknown>)
      : null;
  return {
    instanceName: data.instance_name,
    clientId: data.client_id,
    agentId: data.agent_id ?? null,
    config: extractInstagramConfig(rawConfig),
  };
}

export async function resolveInstanceFromPhoneNumberId(phoneNumberId: string): Promise<string | null> {
  return (await resolveConnectionFromPhoneNumberId(phoneNumberId))?.instanceName || null;
}

function ensureCloudConfig(ch: ResolvedChannel): WhatsAppCloudConfig {
  if (ch.provider !== "whatsapp_cloud" || !ch.cloud?.phone_number_id || !ch.cloud?.access_token) {
    throw new Error(
      `Conexão "${ch.instance_name}" está marcada como WhatsApp Cloud mas não tem phone_number_id/access_token configurado.`
    );
  }
  return ch.cloud;
}

/**
 * Busca `ig_window_expires_at` da sessão Instagram quando disponível no Postgres.
 * Falha de forma graciosa (retorna `undefined`) caso a migration 037 ainda não tenha sido aplicada.
 */
async function resolveInstagramSessionWindowExpiresAt(
  ch: ResolvedChannel,
  remoteJid: string,
): Promise<string | undefined> {
  if (!ch.client_id || !isInstagramJid(remoteJid)) return undefined;
  try {
    const contactRes = await supabase
      .from("contacts")
      .select("id")
      .eq("client_id", ch.client_id)
      .eq("remote_jid", remoteJid)
      .maybeSingle();
    const contact = contactRes?.data ?? null;
    if (!contact?.id) return undefined;

    const sessionRes = await supabase
      .from("sessions")
      .select("ig_window_expires_at")
      .eq("client_id", ch.client_id)
      .eq("contact_id", contact.id)
      .eq("instance_name", ch.instance_name)
      .maybeSingle();
    if (!sessionRes || sessionRes.error) return undefined;
    const raw = (sessionRes.data as { ig_window_expires_at?: unknown } | null)?.ig_window_expires_at;
    return typeof raw === "string" && raw.trim() ? raw.trim() : undefined;
  } catch {
    return undefined;
  }
}

/** Helper para obter os provedores primário e secundário (fallback) para a instância. */
export async function getProvider(instanceName: string): Promise<{ primary: WhatsAppProvider; fallback?: WhatsAppProvider }> {
  const ch = await resolveChannel(instanceName);
  if (ch.provider === "evolution_go") {
    return { primary: evolutionGo, fallback: evolutionV2 };
  }
  return { primary: evolutionV2, fallback: evolutionGo };
}

/* ============================================================
   API pública unificada: sendMessage / sendMedia / getStatus / checkNumbers
============================================================ */

/**
 * Baixa uma URL pública (Supabase Storage, etc) e devolve como base64.
 *
 * POR QUE EXISTE: o Evolution GO exige SEMPRE base64 no payload (não suporta
 * URL direta). O Evolution V2 aceita URL, mas se a URL tiver redirect, auth
 * privada, ou se a Evolution não conseguir baixar (CORS/timeout), ela envia
 * o LINK da imagem como texto em vez da imagem em si — é o bug que o usuário
 * reportou ("envia o link da imagem, não a imagem").
 *
 * Solução robusta: baixamos server-side e SEMPRE enviamos base64 pro provider.
 * Nunca mais o cliente recebe link no lugar da imagem.
 *
 * Cache em memória com ORÇAMENTO EM BYTES (48MB total) pra não baixar a mesma
 * foto de produto 100x por dia (produtos do catálogo são re-enviados a cada
 * pergunta). Antes era "LRU de 50 itens" — 50 × base64 grande = OOM.
 */
const mediaBase64Cache = new Map<string, { base64: string; mimetype: string; ts: number }>();
const MEDIA_CACHE_TTL_MS = 6 * 3600 * 1000; // 6h — produtos mudam raramente
/**
 * Orçamento em BYTES (não em itens): 50 itens × base64 de até 100MB = OOM.
 * 48MB total cobre dezenas de fotos de produto; mídia >8MB nem entra no cache
 * (um vídeo só despejaria todo o resto).
 */
const MEDIA_CACHE_MAX_BYTES = 48 * 1024 * 1024;
const MEDIA_CACHE_ITEM_MAX_BYTES = 8 * 1024 * 1024;
const REMOTE_MEDIA_MAX_BYTES = 100 * 1024 * 1024;
let mediaCacheBytes = 0;

class MediaTooLargeError extends Error {
  constructor(size?: number) {
    super(size
      ? `Mídia remota excede o limite de 100MB (${(size / 1024 / 1024).toFixed(1)}MB)`
      : "Mídia remota excede o limite de 100MB");
    this.name = "MediaTooLargeError";
  }
}

async function readBodyBounded(response: Response, maxBytes: number): Promise<Buffer> {
  const declaredSize = Number(response.headers.get("content-length"));
  if (Number.isFinite(declaredSize) && declaredSize > maxBytes) {
    await response.body?.cancel().catch(() => {});
    throw new MediaTooLargeError(declaredSize);
  }
  if (!response.body) return Buffer.alloc(0);

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new MediaTooLargeError(total);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total);
}

function cachePutBounded(url: string, entry: { base64: string; mimetype: string; ts: number }) {
  const size = entry.base64.length;
  if (size > MEDIA_CACHE_ITEM_MAX_BYTES) return;
  while (mediaCacheBytes + size > MEDIA_CACHE_MAX_BYTES && mediaBase64Cache.size > 0) {
    // Evicta o mais antigo (FIFO por ts).
    let oldestUrl: string | null = null;
    let oldestTs = Infinity;
    for (const [k, v] of mediaBase64Cache) {
      if (v.ts < oldestTs) { oldestTs = v.ts; oldestUrl = k; }
    }
    if (!oldestUrl) break;
    mediaCacheBytes -= mediaBase64Cache.get(oldestUrl)!.base64.length;
    mediaBase64Cache.delete(oldestUrl);
  }
  mediaBase64Cache.set(url, entry);
  mediaCacheBytes += size;
}

async function fetchUrlAsBase64(url: string): Promise<{ base64: string; mimetype: string } | null> {
  if (!url || !/^https?:\/\//.test(url)) return null;

  // Cache hit?
  const cached = mediaBase64Cache.get(url);
  if (cached && Date.now() - cached.ts < MEDIA_CACHE_TTL_MS) {
    return { base64: cached.base64, mimetype: cached.mimetype };
  }

  try {
    const res = await fetchPublicHttpUrl(url, {
      signal: AbortSignal.timeout(60000), // 60s — arquivos até 100MB em conexões lentas
      headers: { "User-Agent": "painel-sdr-media/1.0" },
    });
    if (!res.ok) {
      console.warn(`[channel] fetchUrlAsBase64 falhou pra ${url}: HTTP ${res.status}`);
      return null;
    }
    const mimetype = res.headers.get("content-type") || "image/jpeg";
    // Limita durante o streaming. Validar só após arrayBuffer() permitia que uma
    // resposta sem Content-Length consumisse memória sem limite antes do check.
    const buf = await readBodyBounded(res, REMOTE_MEDIA_MAX_BYTES);
    const base64 = buf.toString("base64");

    // Cache com orçamento em bytes (ver MEDIA_CACHE_MAX_BYTES acima).
    cachePutBounded(url, { base64, mimetype, ts: Date.now() });

    return { base64, mimetype };
  } catch (err: any) {
    console.warn(`[channel] fetchUrlAsBase64 erro pra ${url}:`, err?.message);
    if (err instanceof MediaTooLargeError) throw err;
    return null;
  }
}

/**
 * Garante que mediaData tenha base64. Se só vier URL, baixa e converte.
 * Retorna uma NOVA MediaData completa (não muta a original).
 */
async function ensureBase64(media: MediaData): Promise<MediaData> {
  // Já tem base64 direto → segue.
  if (media.base64 && media.base64.length > 100) {
    return media;
  }

  const url = media.mediaUrl || media.url;
  if (!url) return media;

  const fetched = await fetchUrlAsBase64(url);
  if (!fetched) {
    // Não conseguiu baixar — retorna como veio (provider pode tentar URL direta).
    return media;
  }

  return {
    ...media,
    base64: fetched.base64,
    mimetype: media.mimetype || fetched.mimetype,
    // Mantém URL pra fallback do provider, mas base64 é a via principal agora.
  };
}

export async function sendMessage(
  remoteJid: string,
  text: string,
  instanceName: string,
  options?: { delay?: number; linkPreview?: boolean; windowExpiresAt?: string | null; skipWindowCheck?: boolean }
): Promise<SendResult> {
  const ch = await resolveChannel(instanceName);
  if (isInstagramProvider(ch.provider)) {
    if (ch.instagram?.enabled === false) {
      return {
        ok: false,
        error: `Conexão Instagram "${ch.instance_name}" está desativada.`,
      };
    }
    if (ch.provider !== "instagram_official") {
      return {
        ok: false,
        error: "A conexão instagram_browser é exclusiva para 1ª DM fria via worker; respostas devem usar instagram_official.",
      };
    }
    if (!ch.instagram?.access_token) {
      return {
        ok: false,
        error: `Conexão Instagram "${ch.instance_name}" sem access_token configurado.`,
      };
    }
    const windowExpiresAt =
      options?.windowExpiresAt !== undefined
        ? options.windowExpiresAt
        : await resolveInstagramSessionWindowExpiresAt(ch, remoteJid);
    const igRes = await sendInstagramTextMessage(ch.instagram, remoteJid, text, {
      windowExpiresAt,
      skipWindowCheck: options?.skipWindowCheck,
    });
    return {
      ok: igRes.ok,
      messageId: igRes.messageId,
      status: igRes.status,
      error: igRes.error,
    };
  }
  if (ch.provider === "whatsapp_cloud") {
    const cfg = ensureCloudConfig(ch);
    return whatsappCloud.sendText(cfg, remoteJid, text);
  }

  const { primary, fallback } = await getProvider(instanceName);
  const res = options !== undefined
    ? await primary.sendText(remoteJid, text, instanceName, options)
    : await primary.sendText(remoteJid, text, instanceName);
  if (res.ok) return res;

  if (fallback) {
    const fallbackRes = options !== undefined
      ? await fallback.sendText(remoteJid, text, instanceName, options)
      : await fallback.sendText(remoteJid, text, instanceName);
    if (fallbackRes.ok) return fallbackRes;
  }

  return res;
}

export async function sendMedia(
  remoteJid: string,
  caption: string,
  mediaData: MediaData,
  instanceName: string,
  options?: {
    delay?: number;
    encoding?: boolean;
    skipPresence?: boolean;
    presenceDelayMs?: number;
    windowExpiresAt?: string | null;
    skipWindowCheck?: boolean;
  }
): Promise<SendResult> {
  const ch = await resolveChannel(instanceName);
  if (isInstagramProvider(ch.provider)) {
    if (ch.instagram?.enabled === false) {
      return {
        ok: false,
        error: `Conexão Instagram "${ch.instance_name}" está desativada.`,
      };
    }
    if (ch.provider !== "instagram_official") {
      return {
        ok: false,
        error: "Envio de mídia não é suportado em conexões instagram_browser.",
      };
    }
    if (!ch.instagram?.access_token) {
      return {
        ok: false,
        error: `Conexão Instagram "${ch.instance_name}" sem access_token configurado.`,
      };
    }
    if (mediaData.type === "document") {
      return {
        ok: false,
        error: "O Instagram Direct não suporta envio de documentos/PDF. Envie o link da prévia ou puxe a conversa para o WhatsApp.",
      };
    }
    if (mediaData.type === "audio") {
      return {
        ok: false,
        error: "O canal Instagram opera em modo texto (Transcription-Only). Envie a resposta em texto.",
      };
    }
    if (mediaData.type !== "image") {
      return {
        ok: false,
        error: "Envio direto desse tipo de mídia não é suportado no Instagram Direct. Envie o link ou continue no WhatsApp.",
      };
    }
    const imageUrl = String(mediaData.mediaUrl || mediaData.url || "").trim();
    if (!imageUrl) {
      return {
        ok: false,
        error: "O envio de imagem no Instagram exige uma URL pública HTTPS.",
      };
    }
    const windowExpiresAt =
      options?.windowExpiresAt !== undefined
        ? options.windowExpiresAt
        : await resolveInstagramSessionWindowExpiresAt(ch, remoteJid);
    const igRes = await sendInstagramImageMessage(ch.instagram, remoteJid, imageUrl, {
      caption,
      windowExpiresAt,
      skipWindowCheck: options?.skipWindowCheck,
    });
    return {
      ok: igRes.ok,
      messageId: igRes.messageId,
      status: igRes.status,
      error: igRes.error,
    };
  }

  // GARANTIA ANTI-LINK: baixa a URL server-side e converte pra base64 ANTES
  // de chamar o provider. Sem isso, quando o agente IA envia uma foto de
  // produto do catálogo via tag [IMAGEM: url], a Evolution API (especialmente
  // a GO) recebe `base64: undefined` e acaba mostrando o link como texto
  // em vez da imagem propriamente dita.
  const resolvedMedia = await ensureBase64(mediaData);

  if (ch.provider === "whatsapp_cloud") {
    const cfg = ensureCloudConfig(ch);
    return whatsappCloud.sendMedia(cfg, remoteJid, {
      type: resolvedMedia.type,
      base64: resolvedMedia.base64,
      fileName: resolvedMedia.fileName,
      mimetype: resolvedMedia.mimetype,
      caption,
    });
  }

  const { primary, fallback } = await getProvider(instanceName);
  const res = options !== undefined
    ? await primary.sendMedia(remoteJid, caption, resolvedMedia, instanceName, options)
    : await primary.sendMedia(remoteJid, caption, resolvedMedia, instanceName);
  if (res.ok) return res;

  if (fallback) {
    const fallbackRes = options !== undefined
      ? await fallback.sendMedia(remoteJid, caption, resolvedMedia, instanceName, options)
      : await fallback.sendMedia(remoteJid, caption, resolvedMedia, instanceName);
    if (fallbackRes.ok) return fallbackRes;
  }

  return res;
}

interface EvolutionGoConnectionCreds {
  url: string;
  apiKey: string;
  token: string;
}

async function resolveEvolutionGoCredentials(instanceName: string): Promise<EvolutionGoConnectionCreds | null> {
  let goUrl = process.env.EVOLUTION_GO_URL || "";
  let goKey = process.env.EVOLUTION_GO_KEY || "";

  try {
    const settingsQuery = supabase.from("app_settings").select("key, value");
    if (settingsQuery && typeof settingsQuery.in === "function") {
      const { data: settings } = await settingsQuery.in("key", ["evolution_go_url", "evolution_go_key"]);
      for (const r of (settings || []) as Array<{ key?: string; value?: string | null }>) {
        if (r.key === "evolution_go_url" && r.value) goUrl = r.value;
        if (r.key === "evolution_go_key" && r.value) goKey = r.value;
      }
    }
  } catch {
    /* fallback para env */
  }

  const cleanUrl = goUrl.trim().replace(/\/+$/, "");
  if (!cleanUrl) return null;

  let token = goKey;
  try {
    const { data: connData } = await supabase
      .from("channel_connections")
      .select("provider_config")
      .eq("instance_name", instanceName)
      .maybeSingle();
    const cfg = (connData as { provider_config?: Record<string, unknown> } | null)?.provider_config;
    const dedicated = typeof cfg?.evo_go_token === "string" ? cfg.evo_go_token.trim() : "";
    if (dedicated) token = dedicated;
  } catch {
    /* fallback para goKey */
  }

  return { url: cleanUrl, apiKey: goKey, token: token || goKey };
}

function formatGoNumberTarget(remoteJid: string): string {
  const cleaned = String(remoteJid || "").replace(/^phone:/i, "").trim();
  if (!cleaned) return "";
  if (cleaned.includes("@g.us") || cleaned.includes("@lid")) return cleaned;
  return cleaned.replace(/@.*$/, "").replace(/\D/g, "");
}

async function postEvolutionGoAction(
  instanceName: string,
  path: string,
  payload: Record<string, unknown>,
  timeoutMs: number = 8000
): Promise<{ ok: boolean; data?: unknown }> {
  const creds = await resolveEvolutionGoCredentials(instanceName);
  if (!creds) return { ok: false };
  try {
    const res = await fetch(`${creds.url}${path}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        apikey: creds.apiKey,
        token: creds.token,
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return { ok: false };
    const data: unknown = await res.json().catch(() => ({}));
    return { ok: true, data };
  } catch {
    return { ok: false };
  }
}

/**
 * Envia estado de presença ("composing" | "recording" | "paused") de forma consistente
 * para `evolution` e `evolution_go`, com fallback limpo e fail-safe (nunca lança erro fatal).
 */
export async function sendPresence(
  remoteJid: string,
  presence: "composing" | "recording" | "paused",
  instanceName: string,
  delayMs?: number
): Promise<boolean> {
  const ch = await resolveChannel(instanceName);
  if (isInstagramProvider(ch.provider) || ch.provider === "whatsapp_cloud") return false;

  const resolvedDelay =
    delayMs !== undefined && Number.isFinite(delayMs) && delayMs > 0
      ? Math.max(400, Math.min(30_000, Math.round(delayMs)))
      : 900 + Math.floor(Math.random() * 1600);

  const tryGo = async (): Promise<boolean> => {
    const target = formatGoNumberTarget(remoteJid);
    if (!target) return false;
    const res = await postEvolutionGoAction(
      instanceName,
      "/message/presence",
      {
        instance: instanceName,
        number: target,
        presence,
        state: presence,
        delay: resolvedDelay,
      },
      Math.max(6000, Math.min(15_000, resolvedDelay + 3000))
    );
    return res.ok;
  };

  const tryV2 = async (): Promise<boolean> => {
    try {
      const { evolution } = await import("@/lib/evolution");
      const res = await evolution.sendPresence(remoteJid, presence, instanceName, resolvedDelay);
      return Boolean(res);
    } catch {
      return false;
    }
  };

  if (ch.provider === "evolution_go") {
    if (await tryGo()) return true;
    return tryV2();
  }

  if (await tryV2()) return true;
  return tryGo();
}

/**
 * Marca mensagens como lidas (tiques azuis) de forma consistente para `evolution` e `evolution_go`,
 * com fallback limpo sem quebrar o chamador.
 */
export async function markAsRead(
  messages: Array<{ remoteJid: string; id: string; fromMe?: boolean }>,
  instanceName: string
): Promise<boolean> {
  if (!messages || messages.length === 0) return false;
  const ch = await resolveChannel(instanceName);
  if (isInstagramProvider(ch.provider) || ch.provider === "whatsapp_cloud") return false;

  const tryGo = async (): Promise<boolean> => {
    let anyOk = false;
    for (const msg of messages) {
      const target = formatGoNumberTarget(msg.remoteJid);
      if (!target || !msg.id) continue;
      const res = await postEvolutionGoAction(
        instanceName,
        "/message/markread",
        {
          instance: instanceName,
          number: target,
          remoteJid: msg.remoteJid,
          id: msg.id,
          messageId: msg.id,
          messageIds: [msg.id],
          fromMe: Boolean(msg.fromMe),
        },
        6000
      );
      if (res.ok) anyOk = true;
    }
    return anyOk;
  };

  const tryV2 = async (): Promise<boolean> => {
    try {
      const { evolution } = await import("@/lib/evolution");
      const res = await evolution.markMessageAsRead(messages, instanceName);
      return Boolean(res);
    } catch {
      return false;
    }
  };

  if (ch.provider === "evolution_go") {
    if (await tryGo()) return true;
    return tryV2();
  }

  if (await tryV2()) return true;
  return tryGo();
}

/**
 * Envia reação com emoji em uma mensagem de forma consistente para `evolution` e `evolution_go`,
 * com fallback limpo sem quebrar o chamador.
 */
export async function sendReaction(
  remoteJid: string,
  messageId: string,
  reaction: string,
  instanceName: string,
  options?: { fromMe?: boolean; participant?: string }
): Promise<boolean> {
  if (!remoteJid || !messageId) return false;
  const ch = await resolveChannel(instanceName);
  if (isInstagramProvider(ch.provider) || ch.provider === "whatsapp_cloud") return false;

  const tryGo = async (): Promise<boolean> => {
    const target = formatGoNumberTarget(remoteJid);
    if (!target) return false;
    const payload: Record<string, unknown> = {
      instance: instanceName,
      number: target,
      remoteJid,
      id: messageId,
      messageId,
      reaction,
      emoji: reaction,
      fromMe: Boolean(options?.fromMe),
    };
    if (options?.participant) {
      payload.participant = options.participant;
    }
    const res = await postEvolutionGoAction(instanceName, "/message/react", payload, 8000);
    return res.ok;
  };

  const tryV2 = async (): Promise<boolean> => {
    try {
      const { evolution } = await import("@/lib/evolution");
      const res = await evolution.sendReaction(
        remoteJid,
        messageId,
        reaction,
        instanceName,
        Boolean(options?.fromMe),
        options?.participant
      );
      return Boolean(res);
    } catch {
      return false;
    }
  };

  if (ch.provider === "evolution_go") {
    if (await tryGo()) return true;
    return tryV2();
  }

  if (await tryV2()) return true;
  return tryGo();
}

/**
 * Envia áudio PTT nativo do WhatsApp de forma consistente para `evolution`, `evolution_go`
 * e `whatsapp_cloud`, respeitando `skipPresence` e com fallback limpo entre providers Evolution.
 */
export async function sendWhatsAppAudio(
  remoteJid: string,
  audio: {
    base64?: string;
    url?: string;
    mediaUrl?: string;
    fileName?: string;
    mimetype?: string;
  },
  instanceName: string,
  options?: { delay?: number; encoding?: boolean; skipPresence?: boolean; presenceDelayMs?: number }
): Promise<SendResult> {
  const ch = await resolveChannel(instanceName);
  if (isInstagramProvider(ch.provider)) {
    return {
      ok: false,
      error: "Envio de áudio PTT do WhatsApp não é suportado no canal Instagram (responda em texto).",
    };
  }

  const resolvedMedia = await ensureBase64({
    type: "audio",
    base64: audio.base64,
    url: audio.url,
    mediaUrl: audio.mediaUrl,
    fileName: audio.fileName || "audio.ogg",
    mimetype: audio.mimetype || "audio/ogg; codecs=opus",
  });

  if (ch.provider === "whatsapp_cloud") {
    const cfg = ensureCloudConfig(ch);
    return whatsappCloud.sendMedia(cfg, remoteJid, {
      type: "audio",
      base64: resolvedMedia.base64,
      fileName: resolvedMedia.fileName,
      mimetype: resolvedMedia.mimetype,
      caption: "",
    });
  }

  const audioSource = resolvedMedia.base64 || resolvedMedia.mediaUrl || resolvedMedia.url || "";
  if (!audioSource) {
    return { ok: false, error: "Áudio sem base64 nem URL — nada para enviar." };
  }

  const sendViaV2 = async (): Promise<SendResult> => {
    try {
      const { evolution } = await import("@/lib/evolution");
      const res = await evolution.sendWhatsAppAudio(remoteJid, audioSource, instanceName, options);
      const dataObj = res as { key?: { id?: string }; messageId?: string; id?: string; data?: { key?: { id?: string } } } | null;
      const msgId = dataObj?.key?.id || dataObj?.messageId || dataObj?.id || dataObj?.data?.key?.id;
      return { ok: true, messageId: msgId, status: "sent" };
    } catch (err: unknown) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  };

  const sendViaGo = async (): Promise<SendResult> => {
    if (!options?.skipPresence) {
      await postEvolutionGoAction(
        instanceName,
        "/message/presence",
        {
          instance: instanceName,
          number: formatGoNumberTarget(remoteJid),
          presence: "recording",
          state: "recording",
          delay: options?.presenceDelayMs ?? 1500,
        },
        6000
      ).catch(() => {});
    }
    return evolutionGo.sendMedia(remoteJid, "", resolvedMedia, instanceName, options);
  };

  if (ch.provider === "evolution_go") {
    const primaryRes = await sendViaGo();
    if (primaryRes.ok) return primaryRes;
    const fallbackRes = await sendViaV2();
    return fallbackRes.ok ? fallbackRes : primaryRes;
  }

  const primaryRes = await sendViaV2();
  if (primaryRes.ok) return primaryRes;
  const fallbackRes = await sendViaGo();
  return fallbackRes.ok ? fallbackRes : primaryRes;
}

export async function checkWhatsAppNumbers(numbers: string[], instanceName: string): Promise<Record<string, boolean>> {
  const ch = await resolveChannel(instanceName);
  if (isInstagramProvider(ch.provider)) {
    return {};
  }
  if (ch.provider === "whatsapp_cloud") {
    const map: Record<string, boolean> = {};
    for (const n of numbers) map[n.replace(/\D/g, "")] = true;
    return map;
  }

  const { primary, fallback } = await getProvider(instanceName);
  const map = await primary.checkNumbers(numbers, instanceName);
  if (Object.keys(map).length > 0) return map;
  if (fallback) {
    const fallMap = await fallback.checkNumbers(numbers, instanceName);
    if (Object.keys(fallMap).length > 0) return fallMap;
  }
  return map;
}

export async function checkNumbersDetailed(
  numbers: string[],
  instanceName: string
): Promise<Record<string, { exists: boolean; jid: string | null }>> {
  const ch = await resolveChannel(instanceName);
  if (isInstagramProvider(ch.provider)) {
    return {};
  }
  if (ch.provider === "whatsapp_cloud") {
    const map: Record<string, { exists: boolean; jid: string | null }> = {};
    for (const n of numbers) {
      const d = n.replace(/\D/g, "");
      if (d) map[d] = { exists: true, jid: `${d}@s.whatsapp.net` };
    }
    return map;
  }

  const { primary, fallback } = await getProvider(instanceName);
  const map = await primary.checkNumbersDetailed(numbers, instanceName);
  if (Object.keys(map).length > 0) return map;
  if (fallback) {
    return fallback.checkNumbersDetailed(numbers, instanceName);
  }
  return map;
}

export const checkWhatsAppNumbersDetailed = checkNumbersDetailed;

export interface WhatsAppProfileInfo {
  isBusiness: boolean;
  description?: string;
  category?: string;
  websites?: string[];
  email?: string;
}

/**
 * Consulta se um número possui perfil WhatsApp Business vs. Pessoal na Evolution API v2.
 */
export async function fetchWhatsAppProfileInfo(
  numberOrJid: string,
  instanceName?: string
): Promise<WhatsAppProfileInfo | null> {
  try {
    if (instanceName) {
      const ch = await resolveChannel(instanceName);
      if (ch.provider !== "evolution" && ch.provider !== "evolution_v2") {
        return null;
      }
    }
    const { evolution } = await import("@/lib/evolution");
    return await evolution.fetchWhatsAppProfileInfo(numberOrJid, instanceName);
  } catch {
    return null;
  }
}

export function extractPhone(jid: string): string {
  if (!jid || isInstagramJid(jid)) return "";
  const match = jid.match(/(\d+)/);
  return match ? match[1] : "";
}

export async function getStatus(instanceName: string): Promise<ConnectionStatus> {
  const ch = await resolveChannel(instanceName);
  if (isInstagramProvider(ch.provider)) {
    if (ch.provider === "instagram_official") {
      const cfg = ch.instagram;
      if (!cfg || cfg.enabled === false || !cfg.access_token) {
        return {
          state: "close",
          data: {
            provider: ch.provider,
            enabled: cfg?.enabled ?? false,
            ig_account_id: cfg?.ig_account_id || null,
            ig_username: cfg?.ig_username || null,
          },
        };
      }
      const expiresMs = cfg.token_expires_at ? Date.parse(cfg.token_expires_at) : NaN;
      const isExpired = Number.isFinite(expiresMs) && expiresMs <= Date.now();
      return {
        state: isExpired || ch.status === "disconnected" ? "close" : "open",
        data: {
          provider: ch.provider,
          ig_account_id: cfg.ig_account_id || null,
          ig_username: cfg.ig_username || null,
          token_expires_at: cfg.token_expires_at || null,
          token_expired: isExpired,
        },
      };
    }

    const isOpen = ch.status === "open" || ch.status === "connected";
    return {
      state: isOpen ? "open" : "close",
      data: { provider: ch.provider, status: ch.status || "disconnected" },
    };
  }
  if (ch.provider === "whatsapp_cloud") {
    return { state: "open" as const, data: null };
  }

  const { primary, fallback } = await getProvider(instanceName);
  const res = await primary.getStatus(instanceName);
  if (res.state !== "unknown" && res.state !== "not_found") return res;
  if (fallback) {
    const fallRes = await fallback.getStatus(instanceName);
    if (fallRes.state !== "unknown" && fallRes.state !== "not_found") return fallRes;
  }
  return res;
}

export async function fetchProfilePicture(
  remoteJid: string,
  instanceName: string,
  clientId?: string
): Promise<string | null> {
  if (isInstagramJid(remoteJid)) {
    const ch = await resolveChannel(instanceName, { fresh: Boolean(clientId) });
    if (
      ch.provider === "instagram_official" &&
      ch.instagram?.access_token &&
      (!clientId || ch.client_id === clientId)
    ) {
      const profileRes = await fetchInstagramUserProfile(ch.instagram, remoteJid, {
        fields: ["profile_pic"],
      });
      return profileRes.ok ? profileRes.profile.profilePic : null;
    }
    return null;
  }

  // Fotos autenticadas resolvem o tenant novamente sem cache/fallback global.
  if (clientId) {
    const { PhotoError, resolvePhotoConnection } = await import("@/lib/whatsapp-photos");
    const connection = await resolvePhotoConnection(clientId, instanceName);
    if (connection.client_id !== clientId) throw new PhotoError("Conexão não pertence a este cliente.", 404);
    if (isInstagramProvider(connection.provider)) return null;
    if (connection.provider.toLowerCase() === "evolution_go") {
      return evolutionGo.fetchProfilePicture(remoteJid, instanceName);
    }
    return evolutionV2.fetchProfilePicture(remoteJid, instanceName);
  }

  const ch = await resolveChannel(instanceName);
  if (isInstagramProvider(ch.provider) || ch.provider === "whatsapp_cloud") return null;

  // Modo compatibilidade para chamadas legadas
  const { primary, fallback } = await getProvider(instanceName);
  const pic = await primary.fetchProfilePicture(remoteJid, instanceName);
  if (pic) return pic;
  if (fallback) {
    return fallback.fetchProfilePicture(remoteJid, instanceName);
  }
  return null;
}

async function tryBulkContactsV2(instanceName: string, strict = false): Promise<Array<{ remoteJid: string; profilePicUrl: string | null }> | null> {
  const { getEvolutionConfig } = await import("@/lib/evolution");
  const cfg = await getEvolutionConfig({ resolve: false });
  if (!cfg?.url) return null;

  try {
    const res = await fetch(
      `${cfg.url.replace(/\/+$/, "")}/chat/findContacts/${instanceName}`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          apikey: cfg.apiKey,
        },
        body: JSON.stringify({ take: 500, skip: 0 }),
        signal: AbortSignal.timeout(15000),
      }
    );
    if (!res.ok) throw new Error(`findContacts: HTTP ${res.status}`);
    const data = await res.json();
    const list = Array.isArray(data) ? data : data?.data || (strict ? null : []);
    if (strict && (!Array.isArray(list) || data?.success === false || data?.error || data?.partial || data?.failed > 0 || data?.cancelled)) {
      throw new Error("Resposta inválida ou parcial de findContacts.");
    }
    const contacts: Array<{ remoteJid: string; profilePicUrl: string | null }> = [];
    for (const c of list) {
      const jid = c.id || (c.number ? `${c.number.replace(/\D/g, "")}@s.whatsapp.net` : null);
      if (jid) {
        contacts.push({
          remoteJid: jid,
          profilePicUrl: c.profilePictureUrl || null,
        });
      }
    }
    return contacts;
  } catch (error) {
    if (strict) {
      const { PhotoError } = await import("@/lib/whatsapp-photos");
      throw new PhotoError("Não foi possível obter as fotos da conexão.", 502);
    }
    console.warn(`[bulkSync] findContacts failed:`, error instanceof Error ? error.message : error);
    return null;
  }
}

async function tryBulkContactsGo(instanceName: string, strict = false): Promise<Array<{ remoteJid: string; profilePicUrl: string | null }> | null> {
  const { data: settings } = await supabase
    .from("app_settings")
    .select("key, value")
    .in("key", ["evolution_go_url", "evolution_go_key"]);
  let goUrl = process.env.EVOLUTION_GO_URL || "";
  let goKey = process.env.EVOLUTION_GO_KEY || "";
  for (const r of settings || []) {
    if (r.key === "evolution_go_url" && r.value) goUrl = r.value;
    if (r.key === "evolution_go_key" && r.value) goKey = r.value;
  }
  if (!goUrl) return null;

  const { data: connData } = await supabase
    .from("channel_connections")
    .select("provider_config")
    .eq("instance_name", instanceName)
    .maybeSingle();

  const token = connData?.provider_config?.evo_go_token;
  if (!token || !token.trim() || token === goKey) {
    console.warn(`[bulkSync] GO instância "${instanceName}" sem evo_go_token dedicado ou usando chave global.`);
    return null;
  }

  try {
    const res = await fetch(`${goUrl.replace(/\/+$/, "")}/message/contacts`, {
      method: "GET",
      headers: {
        "Content-Type": "application/json",
        apikey: goKey,
        token,
      },
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) throw new Error(`GO contacts: HTTP ${res.status}`);
    const data = await res.json();
    const list = Array.isArray(data) ? data : data?.contacts || data?.data || (strict ? null : []);
    if (strict && (!Array.isArray(list) || data?.success === false || data?.error || data?.partial || data?.failed > 0 || data?.cancelled)) {
      throw new Error("Resposta inválida ou parcial de GO contacts.");
    }
    const contacts: Array<{ remoteJid: string; profilePicUrl: string | null }> = [];
    for (const c of list) {
      const jid = c.id || (c.number ? `${c.number.replace(/\D/g, "")}@s.whatsapp.net` : null);
      if (jid) {
        const pic = c.pictureUrl || c.profilePictureUrl || c.url || null;
        contacts.push({
          remoteJid: jid,
          profilePicUrl: pic && typeof pic === "string" && pic.startsWith("http") ? pic : null,
        });
      }
    }
    return contacts;
  } catch (error) {
    if (strict) {
      const { PhotoError } = await import("@/lib/whatsapp-photos");
      throw new PhotoError("Não foi possível obter as fotos da conexão.", 502);
    }
    console.warn(`[bulkSync] GO contacts failed:`, error instanceof Error ? error.message : error);
    return null;
  }
}

/**
 * Sincroniza TODAS as fotos de perfil de uma instância em bulk.
 *
 * Usa os endpoints de contatos de cada provedor:
 *   - Evolution API v2: POST /chat/findContacts/{instance} → retorna [{ id, pushName, number, profilePictureUrl }]
 *   - Evolution GO: GET /message/contacts → retorna lista de contatos com foto
 *
 * Atualiza a tabela `contacts` com as URLs encontradas. Muito mais eficiente
 * que buscar foto por foto (1 request vs N requests).
 *
 * Retorna o número de contatos atualizados. A API manual usa strict para reportar
 * falhas; chamadas legadas mantêm o retorno tolerante.
 */
export async function bulkSyncProfilePics(instanceName: string, targetClientId?: string, options: { strict?: boolean } = {}): Promise<number> {
  const { PhotoError, resolvePhotoConnection } = await import("@/lib/whatsapp-photos");
  const ch = options.strict
    ? await resolvePhotoConnection(targetClientId || "", instanceName)
    : await resolveChannel(instanceName);
  if (isInstagramProvider(ch.provider) || ch.provider === "whatsapp_cloud") return 0;
  if (targetClientId && ch.client_id && ch.client_id !== targetClientId) {
    console.warn(`[bulkSync] instância "${instanceName}" pertence a outro cliente (${ch.client_id} != ${targetClientId}).`);
    return 0;
  }

  const clientId = targetClientId || ch.client_id;
  if (!clientId) {
    console.error(`[bulkSync] instância "${instanceName}" sem client_id — abortando para não misturar tenants.`);
    return 0;
  }

  let contacts: Array<{ remoteJid: string; profilePicUrl: string | null }> | null = null;

  // Strict provider: nunca faz fallback cruzado entre provedores na busca de fotos
  if (ch.provider === "evolution_go") {
    contacts = await tryBulkContactsGo(instanceName, options.strict);
  } else if (ch.provider === "evolution" || ch.provider === "evolution_v2") {
    contacts = await tryBulkContactsV2(instanceName, options.strict);
  } else {
    const { primary, fallback } = await getProvider(instanceName);
    try {
      contacts = await tryBulkContacts(primary, instanceName);
    } catch {
      if (fallback) {
        try {
          contacts = await tryBulkContacts(fallback, instanceName);
        } catch {}
      }
    }
  }

  if (!contacts && options.strict) {
    throw new PhotoError("Não foi possível obter as fotos da conexão.", 502);
  }
  if (!contacts || contacts.length === 0) return 0;

  const { safePhotoUrl, getPhotoJid } = await import("@/lib/whatsapp-photo-utils");

  // Atualiza o banco em paralelo por chunks de 25 com Promise.all
  let updated = 0;
  const now = new Date().toISOString();
  const validUpdates = contacts
    .map((c) => {
      const validJid = getPhotoJid(c.remoteJid);
      const safe = safePhotoUrl(c.profilePicUrl);
      if (!validJid || !safe) return null;
      return {
        client_id: clientId,
        remote_jid: validJid,
        phone_number: validJid.replace(/@.*$/, "").replace(/\D/g, ""),
        profile_pic_url: safe,
        profile_pic_fetched_at: now,
      };
    })
    .filter((u): u is NonNullable<typeof u> => u !== null);

  const CHUNK = 25;
  for (let i = 0; i < validUpdates.length; i += CHUNK) {
    const batch = validUpdates.slice(i, i + CHUNK);
    const results = await Promise.allSettled(
      batch.map((u) =>
        supabase
          .from("contacts")
          .upsert(
            {
              client_id: clientId,
              remote_jid: u.remote_jid,
              phone_number: u.phone_number,
              profile_pic_url: u.profile_pic_url,
              profile_pic_fetched_at: now,
            },
            { onConflict: "client_id,remote_jid" }
          )
      )
    );
    if (options.strict && results.some((r) => r.status === "rejected" || r.value?.error)) {
      throw new PhotoError("Não foi possível salvar todas as fotos. A sincronização ficou incompleta.", 500);
    }
    results.forEach((r) => {
      if (r.status === "fulfilled" && (!r.value || !r.value.error)) updated++;
    });
  }

  return updated;
}

/**
 * Fallback para provedores genéricos
 */
async function tryBulkContacts(
  provider: WhatsAppProvider,
  instanceName: string
): Promise<Array<{ remoteJid: string; profilePicUrl: string | null }> | null> {
  if (provider.name === "evolution" || provider.name === "evolution_v2") {
    return tryBulkContactsV2(instanceName);
  }
  if (provider.name === "evolution_go") {
    return tryBulkContactsGo(instanceName);
  }
  return null;
}
