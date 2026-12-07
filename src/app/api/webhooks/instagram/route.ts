/**
 * Webhook oficial da Meta Instagram API with Instagram Login.
 *
 * GET  → Handshake Meta (`hub.mode=subscribe`, `hub.verify_token`, `hub.challenge`)
 *        validado com `timingSafeEqual` contra `channel_connections` (`provider='instagram_official'`)
 *        e fallback `process.env.INSTAGRAM_WEBHOOK_VERIFY_TOKEN`.
 * POST → Eventos de DM, áudio (download Anti-SSRF + Storage + Whisper R$ 0),
 *        Story Reply/Mention, Reações, Leitura e Comment-to-DM (Private Replies 7d).
 *
 * Segurança:
 *  - Lê raw bytes (`await req.arrayBuffer()`) ANTES de `JSON.parse`.
 *  - Valida `X-Hub-Signature-256` usando `meta_app_secret` da conexão ou `META_APP_SECRET`
 *    (NUNCA `INSTAGRAM_APP_SECRET` do OAuth).
 *  - Isolamento estrito por tenant (`resolveConnectionFromIgAccountId`).
 *  - Dedup idempotente por `mid` (`chats_dashboard` `client_id + message_id`).
 *  - Anti-loop estrito (`is_echo` / `is_self` nunca dispara IA).
 */

import { NextRequest, NextResponse } from "next/server";
import { supabaseAdmin as supabase } from "@/lib/supabase_admin";
import { resolveConnectionFromIgAccountId } from "@/lib/channel";
import {
  INSTAGRAM_WINDOW_MS,
  fetchInstagramUserProfile,
  parseInstagramWebhookPayload,
  sendInstagramPrivateReply,
  verifyInstagramWebhookHandshake,
  verifyInstagramWebhookSignature,
  type InstagramOfficialConfig,
  type InstagramParsedCommentEvent,
  type InstagramParsedDmEvent,
  type InstagramParsedReactionEvent,
} from "@/lib/instagram-official";
import { downloadInstagramMediaSafe } from "@/lib/instagram-media";
import { markInstagramDmItemReplied } from "@/lib/instagram-outreach";
import { normalizeInstagramProfile } from "@/lib/scraper-instagram";
import { makeInstagramJid, makeInstagramPendingJid } from "@/lib/jid-utils";
import {
  getEffectiveStatus,
  getTranscriptionMethod,
  getTranscriptionModels,
  type SessionRow,
} from "@/lib/bot-status";
import { isAiSend, isManualSend, isPendingAutomatedSend } from "@/lib/manual-send-registry";
import { getInternalSecret, INTERNAL_SECRET_HEADER } from "@/lib/internal-auth";
import * as webhookSecurity from "@/lib/webhook-security";
import { isClientActiveCached, isClientAdminCached } from "@/lib/saas-limits";
import { guardTenantAiQuota } from "@/lib/ai-quota-guard";
import { maskJid } from "@/lib/pii";
import { cancelPendingFollowupsOnInbound } from "@/lib/followup-cancellation";
import { encodeTranscriptionMime } from "@/lib/transcription-label";
import {
  describeImage,
  transcribeAudioDetailed,
  uploadMediaBase64,
} from "@/app/api/webhooks/shared-helpers";

export const dynamic = "force-dynamic";

function getEnvVerifyToken(): string {
  return (process.env.INSTAGRAM_WEBHOOK_VERIFY_TOKEN || "").trim();
}

function getEnvMetaAppSecret(): string {
  return (process.env.META_APP_SECRET || "").trim();
}

interface ResolvedIgConnection {
  instanceName: string;
  clientId: string;
  agentId: number | null;
  config: InstagramOfficialConfig;
}

interface AgentChannelSettings {
  whatsapp_enabled?: boolean;
  instagram_enabled?: boolean;
  instagram_audio_transcription?: boolean;
  instagram_to_whatsapp_bridge?: boolean;
  instagram_bridge_whatsapp_phone?: string;
  instagram_comment_to_dm?: boolean;
  instagram_comment_keywords?: string[];
  instagram_comment_reply_text?: string;
  instagram_followup_before_24h?: boolean;
  instagram_followup_wa_fallback?: boolean;
}

interface AgentRowMinimal {
  id: number;
  name?: string | null;
  is_active?: boolean | null;
  options?: Record<string, unknown> | null;
}

interface ContactMinimal {
  id: string;
  remote_jid?: string | null;
  push_name?: string | null;
  lead_id?: number | null;
  profile_pic_url?: string | null;
}

interface SessionMinimal extends SessionRow {
  agent_id?: number | null;
  unread_count?: number | null;
  variables?: Record<string, unknown> | null;
}

function isMissingColumnError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const e = err as { code?: unknown; message?: unknown };
  const code = String(e.code || "");
  const msg = String(e.message || "").toLowerCase();
  return code === "42703" || code === "PGRST204" || msg.includes("does not exist") || msg.includes("schema cache");
}

function isUniqueViolation(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  return String((err as { code?: unknown }).code || "") === "23505";
}

function normalizeForKeywordMatch(text: string): string {
  return String(text || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .trim();
}

function extractHandleFromInstagramValue(raw: string | null | undefined): string | null {
  const url = normalizeInstagramProfile(raw || "");
  if (!url) return null;
  const match = url.match(/instagram\.com\/([a-z0-9._]{1,30})/i);
  return match?.[1] ? match[1].toLowerCase() : null;
}

function parseChannelSettings(options: Record<string, unknown> | null | undefined): AgentChannelSettings {
  const raw = options?.channel_settings;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return {};
  }
  return raw as AgentChannelSettings;
}

async function loadAgentForConnection(
  agentId: number | null,
  clientId: string,
): Promise<AgentRowMinimal | null> {
  if (!supabase || !agentId) return null;
  const { data } = await supabase
    .from("agent_settings")
    .select("id, name, is_active, options")
    .eq("id", agentId)
    .eq("client_id", clientId)
    .maybeSingle();
  return (data as AgentRowMinimal | null) || null;
}

async function logWebhookEvent(params: {
  clientId?: string | null;
  instanceName: string;
  event: string;
  payload: Record<string, unknown>;
}): Promise<void> {
  if (!supabase) return;
  try {
    await supabase.from("webhook_logs").insert({
      ...(params.clientId ? { client_id: params.clientId } : {}),
      instance_name: params.instanceName,
      event: params.event,
      payload: params.payload,
      created_at: new Date().toISOString(),
    });
  } catch {
    // Logging best-effort — nunca derruba webhook
  }
}

/**
 * Reconcilia `ig-pending:<username>` -> `ig:<igsid>` quando o lead responde pela primeira vez.
 * Atualiza `contacts`, `sessions`, `chats_dashboard`, `messages`, `leads_extraidos.ig_scoped_id`
 * e marca o item correspondente em `instagram_dm_queue` como `replied`.
 */
async function reconcilePendingInstagramLead(params: {
  clientId: string;
  instanceName: string;
  igsid: string;
  remoteJid: string;
  config: InstagramOfficialConfig;
}): Promise<{ username: string | null; displayName: string | null; profilePic: string | null }> {
  const { clientId, instanceName, igsid, remoteJid, config } = params;
  let username: string | null = null;
  let displayName: string | null = null;
  let profilePic: string | null = null;

  try {
    const profileRes = await fetchInstagramUserProfile(config, igsid, { timeoutMs: 6_000 });
    if (profileRes.ok) {
      username = profileRes.profile.username
        ? profileRes.profile.username.replace(/^@+/, "").trim().toLowerCase()
        : null;
      displayName =
        profileRes.profile.name?.trim() ||
        (username ? `@${username}` : null);
      profilePic = profileRes.profile.profilePic || null;
    }
  } catch {
    // Consentimento ou timeout na Graph API — segue sem bloquear DM
  }

  if (!username || !supabase) {
    return { username, displayName, profilePic };
  }

  let pendingJid: string;
  try {
    pendingJid = makeInstagramPendingJid(username);
  } catch {
    return { username, displayName, profilePic };
  }

  try {
    const [{ data: pendingContact }, { data: activeContact }] = await Promise.all([
      supabase
        .from("contacts")
        .select("id, remote_jid, push_name, lead_id, profile_pic_url")
        .eq("client_id", clientId)
        .eq("remote_jid", pendingJid)
        .maybeSingle(),
      supabase
        .from("contacts")
        .select("id, remote_jid, push_name, lead_id, profile_pic_url")
        .eq("client_id", clientId)
        .eq("remote_jid", remoteJid)
        .maybeSingle(),
    ]);

    const pContact = pendingContact as ContactMinimal | null;
    const aContact = activeContact as ContactMinimal | null;

    if (pContact) {
      if (!aContact) {
        const contactPatch: Record<string, unknown> = {
          remote_jid: remoteJid,
          phone_number: null,
          ...(displayName ? { push_name: displayName } : {}),
          ...(profilePic ? { profile_pic_url: profilePic, profile_pic_fetched_at: new Date().toISOString() } : {}),
        };
        await supabase
          .from("contacts")
          .update(contactPatch)
          .eq("id", pContact.id)
          .eq("client_id", clientId);
      } else {
        // Ambos existem: consolida lead_id e sessões para o contato ativo
        if (pContact.lead_id && !aContact.lead_id) {
          await supabase
            .from("contacts")
            .update({ lead_id: pContact.lead_id })
            .eq("id", aContact.id)
            .eq("client_id", clientId);
        }
        const { data: activeSess } = await supabase
          .from("sessions")
          .select("id")
          .eq("client_id", clientId)
          .eq("contact_id", aContact.id)
          .eq("instance_name", instanceName)
          .maybeSingle();

        if (!activeSess) {
          await supabase
            .from("sessions")
            .update({ contact_id: aContact.id, instance_name: instanceName })
            .eq("client_id", clientId)
            .eq("contact_id", pContact.id);
        }
      }

      // Migra histórico da 1ª DM enviada (ig-pending:<handle> -> ig:<igsid>)
      await Promise.all([
        supabase
          .from("chats_dashboard")
          .update({ remote_jid: remoteJid })
          .eq("client_id", clientId)
          .eq("remote_jid", pendingJid),
        supabase
          .from("messages")
          .update({ remote_jid: remoteJid })
          .eq("client_id", clientId)
          .eq("remote_jid", pendingJid)
          .then(() => {}, () => {}),
      ]);
    }
  } catch (err) {
    console.warn(
      "[IG Webhook] Falha ao reconciliar contato/sessão pendente:",
      err instanceof Error ? err.message : String(err),
    );
  }

  // Atualiza leads_extraidos.ig_scoped_id (com fallback pré-037) sem jamais sobrescrever remoteJid de WhatsApp
  try {
    const { data: candidateLeads } = await supabase
      .from("leads_extraidos")
      .select("id, remoteJid, instagram")
      .eq("client_id", clientId)
      .or(`remoteJid.eq.${pendingJid},instagram.ilike.%${username}%`)
      .limit(20);

    const matchedLead = ((candidateLeads || []) as Array<{ id: number; remoteJid?: string | null; instagram?: string | null }>).find(
      (lead) => {
        if (String(lead.remoteJid || "").toLowerCase() === pendingJid) return true;
        return extractHandleFromInstagramValue(lead.instagram) === username;
      },
    );

    if (matchedLead) {
      const leadPatch: Record<string, unknown> = { ig_scoped_id: igsid };
      if (String(matchedLead.remoteJid || "").toLowerCase() === pendingJid) {
        leadPatch.remoteJid = remoteJid;
      }
      const { error: leadUpdErr } = await supabase
        .from("leads_extraidos")
        .update(leadPatch)
        .eq("id", matchedLead.id)
        .eq("client_id", clientId);

      if (leadUpdErr && isMissingColumnError(leadUpdErr) && leadPatch.remoteJid) {
        await supabase
          .from("leads_extraidos")
          .update({ remoteJid: leadPatch.remoteJid })
          .eq("id", matchedLead.id)
          .eq("client_id", clientId);
      }
    }
  } catch {
    // Best-effort — não bloqueia DM
  }

  // Marca item correspondente na Fila DM 1-Clique como replied
  try {
    await markInstagramDmItemReplied(clientId, { igUsername: username });
  } catch {
    // Não-fatal
  }

  return { username, displayName, profilePic };
}

/**
 * Busca ou cria contato Instagram sempre com `phone_number: null` e fallback pré-037.
 */
async function findOrCreateInstagramContact(params: {
  clientId: string;
  remoteJid: string;
  pushName: string | null;
  profilePic: string | null;
}): Promise<ContactMinimal | null> {
  if (!supabase) return null;
  const { clientId, remoteJid, pushName, profilePic } = params;

  const { data: existing } = await supabase
    .from("contacts")
    .select("id, remote_jid, push_name, lead_id, profile_pic_url")
    .eq("client_id", clientId)
    .eq("remote_jid", remoteJid)
    .maybeSingle();

  if (existing) {
    const rec = existing as ContactMinimal;
    const patch: Record<string, unknown> = {};
    if (pushName && pushName !== rec.push_name) patch.push_name = pushName;
    if (profilePic && profilePic !== rec.profile_pic_url) {
      patch.profile_pic_url = profilePic;
      patch.profile_pic_fetched_at = new Date().toISOString();
    }
    if (Object.keys(patch).length > 0) {
      await supabase.from("contacts").update(patch).eq("id", rec.id).eq("client_id", clientId);
    }
    return rec;
  }

  const fullPayload: Record<string, unknown> = {
    client_id: clientId,
    remote_jid: remoteJid,
    phone_number: null,
    push_name: pushName,
    channel: "instagram",
    ...(profilePic ? { profile_pic_url: profilePic, profile_pic_fetched_at: new Date().toISOString() } : {}),
  };

  let { data: created, error } = await supabase
    .from("contacts")
    .insert(fullPayload)
    .select("id, remote_jid, push_name, lead_id, profile_pic_url")
    .single();

  if (error && isMissingColumnError(error)) {
    const fallbackPayload = { ...fullPayload };
    delete fallbackPayload.channel;
    const retry = await supabase
      .from("contacts")
      .insert(fallbackPayload)
      .select("id, remote_jid, push_name, lead_id, profile_pic_url")
      .single();
    created = retry.data;
    error = retry.error;
  }

  if (error) {
    const { data: healed } = await supabase
      .from("contacts")
      .select("id, remote_jid, push_name, lead_id, profile_pic_url")
      .eq("client_id", clientId)
      .eq("remote_jid", remoteJid)
      .maybeSingle();
    return (healed as ContactMinimal | null) || null;
  }

  return (created as ContactMinimal | null) || null;
}

/**
 * Busca ou cria sessão Instagram (com `agent_id` da conexão e fallback pré-037).
 */
async function findOrCreateInstagramSession(params: {
  clientId: string;
  contactId: string;
  instanceName: string;
  agentId: number | null;
}): Promise<SessionMinimal | null> {
  if (!supabase) return null;
  const { clientId, contactId, instanceName, agentId } = params;

  const { data: existing } = await supabase
    .from("sessions")
    .select("id, contact_id, instance_name, bot_status, paused_by, paused_at, resume_at, agent_id, unread_count, variables")
    .eq("client_id", clientId)
    .eq("contact_id", contactId)
    .eq("instance_name", instanceName)
    .maybeSingle();

  if (existing) {
    const sess = existing as SessionMinimal;
    if (!sess.agent_id && agentId) {
      sess.agent_id = agentId;
      await supabase
        .from("sessions")
        .update({ agent_id: agentId })
        .eq("id", sess.id)
        .eq("client_id", clientId);
    }
    return sess;
  }

  const fullInsert: Record<string, unknown> = {
    client_id: clientId,
    contact_id: contactId,
    instance_name: instanceName,
    bot_status: "bot_active",
    agent_id: agentId,
    channel: "instagram",
  };

  let { data: created, error } = await supabase
    .from("sessions")
    .insert(fullInsert)
    .select("id, contact_id, instance_name, bot_status, paused_by, paused_at, resume_at, agent_id, unread_count, variables")
    .single();

  if (error && isMissingColumnError(error)) {
    const fallbackInsert = { ...fullInsert };
    delete fallbackInsert.channel;
    const retry = await supabase
      .from("sessions")
      .insert(fallbackInsert)
      .select("id, contact_id, instance_name, bot_status, paused_by, paused_at, resume_at, agent_id, unread_count, variables")
      .single();
    created = retry.data;
    error = retry.error;
  }

  if (error) {
    const { data: healed } = await supabase
      .from("sessions")
      .select("id, contact_id, instance_name, bot_status, paused_by, paused_at, resume_at, agent_id, unread_count, variables")
      .eq("client_id", clientId)
      .eq("contact_id", contactId)
      .eq("instance_name", instanceName)
      .maybeSingle();
    return (healed as SessionMinimal | null) || null;
  }

  return (created as SessionMinimal | null) || null;
}

/**
 * Atualiza a janela rolante de 24h na sessão (colunas 037 + espelho em `variables` p/ fallback pré-037).
 */
async function updateSessionInstagramWindow(params: {
  clientId: string;
  session: SessionMinimal;
  eventTimestampMs: number;
  opensWindow24h: boolean;
  incrementUnread: boolean;
  username: string | null;
  lastMessagePreview: string;
}): Promise<void> {
  if (!supabase) return;
  const { clientId, session, eventTimestampMs, opensWindow24h, incrementUnread, username, lastMessagePreview } = params;
  const eventIso = new Date(eventTimestampMs).toISOString();
  const expiresIso = new Date(eventTimestampMs + INSTAGRAM_WINDOW_MS).toISOString();
  const existingVars =
    session.variables && typeof session.variables === "object" && !Array.isArray(session.variables)
      ? session.variables
      : {};

  const nextVars: Record<string, unknown> = {
    ...existingVars,
    channel: "instagram",
    ...(username ? { instagram_username: username } : {}),
    ...(opensWindow24h
      ? {
          last_customer_message_at: eventIso,
          ig_window_expires_at: expiresIso,
        }
      : {}),
  };

  const fullPatch: Record<string, unknown> = {
    last_message_at: eventIso,
    variables: nextVars,
    ...(lastMessagePreview ? { last_message: lastMessagePreview.slice(0, 500) } : {}),
    ...(incrementUnread ? { unread_count: (Number(session.unread_count) || 0) + 1 } : {}),
    ...(username ? { instagram_username: username } : {}),
    ...(opensWindow24h
      ? {
          last_customer_message_at: eventIso,
          ig_window_expires_at: expiresIso,
        }
      : {}),
  };

  const { error } = await supabase
    .from("sessions")
    .update(fullPatch)
    .eq("id", session.id)
    .eq("client_id", clientId);

  if (error && isMissingColumnError(error)) {
    const safePatch: Record<string, unknown> = {
      last_message_at: eventIso,
      variables: nextVars,
      ...(incrementUnread ? { unread_count: (Number(session.unread_count) || 0) + 1 } : {}),
    };
    await supabase
      .from("sessions")
      .update(safePatch)
      .eq("id", session.id)
      .eq("client_id", clientId);
  }
}

async function insertChatDashboardSafe(payload: Record<string, unknown>): Promise<{ duplicate: boolean; error: string | null; id?: unknown }> {
  if (!supabase) return { duplicate: false, error: "DB indisponível" };
  const query = supabase.from("chats_dashboard").insert(payload);
  let res = typeof (query as { select?: unknown }).select === "function"
    ? await query.select("id").maybeSingle()
    : await query;
  let error = res.error;
  if (error && isMissingColumnError(error)) {
    const fallback = { ...payload };
    delete fallback.channel;
    delete fallback.is_from_me;
    const retryQ = supabase.from("chats_dashboard").insert(fallback);
    res = typeof (retryQ as { select?: unknown }).select === "function"
      ? await retryQ.select("id").maybeSingle()
      : await retryQ;
    error = res.error;
  }
  if (error) {
    if (isUniqueViolation(error)) return { duplicate: true, error: null };
    return { duplicate: false, error: error.message };
  }
  return { duplicate: false, error: null, id: (res.data as { id?: unknown } | null)?.id ?? null };
}

/**
 * Valida a assinatura `X-Hub-Signature-256` sobre os bytes crus recebidos da Meta.
 * Usa `provider_config.meta_app_secret` por conta OU `process.env.META_APP_SECRET`
 * (NUNCA o `INSTAGRAM_APP_SECRET` do OAuth).
 */
function verifyWebhookRequestSignature(params: {
  rawBuf: Buffer;
  sigHeader: string | null;
  connectionsByAccount: Map<string, ResolvedIgConnection | null>;
}): { ok: boolean; status?: number; reason?: string } {
  const { rawBuf, sigHeader, connectionsByAccount } = params;
  const resolved = Array.from(connectionsByAccount.values()).filter(
    (c): c is ResolvedIgConnection => c !== null,
  );

  const envMetaAppSecret = getEnvMetaAppSecret();
  const anySecretConfigured =
    Boolean(envMetaAppSecret) ||
    resolved.some((c) => Boolean(c.config.meta_app_secret && c.config.meta_app_secret.trim()));

  const requireSignature = process.env.NODE_ENV === "production" || anySecretConfigured;
  if (!requireSignature) {
    return { ok: true, reason: "dev_no_secret" };
  }

  if (!anySecretConfigured) {
    return { ok: false, status: 401, reason: "missing_meta_app_secret_in_production" };
  }
  if (!sigHeader) {
    return { ok: false, status: 401, reason: "missing_signature_header" };
  }

  if (resolved.length === 0) {
    if (!envMetaAppSecret) {
      return { ok: false, status: 401, reason: "no_connection_and_no_env_secret" };
    }
    const check = verifyInstagramWebhookSignature({
      rawBody: rawBuf,
      signatureHeader: sigHeader,
      appSecret: envMetaAppSecret,
    });
    return check.ok ? { ok: true } : { ok: false, status: 401, reason: check.error };
  }

  // Cada conta envolvida no payload precisa validar contra seu próprio meta_app_secret ou o META_APP_SECRET global.
  for (const conn of resolved) {
    const candidates = [conn.config.meta_app_secret, envMetaAppSecret]
      .map((s) => String(s || "").trim())
      .filter(Boolean);
    if (candidates.length === 0) {
      return { ok: false, status: 401, reason: "connection_without_meta_app_secret" };
    }
    const matched = candidates.some(
      (secret) =>
        verifyInstagramWebhookSignature({
          rawBody: rawBuf,
          signatureHeader: sigHeader,
          appSecret: secret,
        }).ok,
    );
    if (!matched) {
      return { ok: false, status: 401, reason: "invalid_signature" };
    }
  }

  return { ok: true };
}

async function handleIncomingDmEvent(
  msg: InstagramParsedDmEvent,
  conn: ResolvedIgConnection,
): Promise<void> {
  if (!supabase) return;
  const { clientId, instanceName } = conn;
  const messageId = msg.messageId || `ig_${msg.timestamp}_${msg.peerId}`;

  // 1. Dedup idempotente por (client_id, message_id)
  if (msg.messageId) {
    const { data: dupDash } = await supabase
      .from("chats_dashboard")
      .select("id")
      .eq("client_id", clientId)
      .eq("message_id", msg.messageId)
      .maybeSingle();
    if (dupDash) return;
  }

  // 2. Mensagem apagada no Instagram
  if (msg.isDeleted) {
    if (msg.messageId) {
      await supabase
        .from("chats_dashboard")
        .update({ content: "[Mensagem apagada no Instagram]" })
        .eq("client_id", clientId)
        .eq("message_id", msg.messageId);
    }
    return;
  }

  // 3. Echo / mensagem enviada pela própria conta (app mobile ou painel):
  //    NUNCA dispara IA — apenas sincroniza em chats_dashboard como is_from_me: true se ainda não existir.
  if (msg.isEcho || msg.isSelf) {
    if (msg.messageId && (isAiSend(msg.messageId) || isManualSend(msg.messageId))) {
      return;
    }
    if (msg.text && isPendingAutomatedSend(instanceName, msg.remoteJid, msg.text)) {
      return;
    }
    const echoContent =
      msg.text.trim() ||
      (msg.attachments[0]?.type === "image"
        ? "[📷 Imagem]"
        : msg.attachments[0]?.type === "audio"
          ? "[🎤 Áudio]"
          : "[Mídia Instagram]");

    const contact = await findOrCreateInstagramContact({
      clientId,
      remoteJid: msg.remoteJid,
      pushName: null,
      profilePic: null,
    });
    const session = contact
      ? await findOrCreateInstagramSession({
          clientId,
          contactId: contact.id,
          instanceName,
          agentId: conn.agentId,
        })
      : null;

    const echoDashRes = await insertChatDashboardSafe({
      client_id: clientId,
      instance_name: instanceName,
      message_id: messageId,
      remote_jid: msg.remoteJid,
      sender_type: "human",
      is_from_me: true,
      channel: "instagram",
      content: echoContent,
      status_envio: "sent",
      created_at: new Date(msg.timestamp).toISOString(),
    });

    if (session) {
      await updateSessionInstagramWindow({
        clientId,
        session,
        eventTimestampMs: msg.timestamp,
        opensWindow24h: false,
        incrementUnread: false,
        username: null,
        lastMessagePreview: echoContent,
      });

      // Paridade com WhatsApp: eco humano (app mobile / IG Direct) dispara auto-pausa humana,
      // exceto quando for eco recente (30s) de mensagem enviada pela própria IA.
      try {
        let isEchoOfAi = false;
        const recentSinceIso = new Date(Date.now() - 30_000).toISOString();
        if (echoContent) {
          const { data: recentAi } = await supabase
            .from("chats_dashboard")
            .select("id")
            .eq("remote_jid", msg.remoteJid)
            .eq("client_id", clientId)
            .eq("sender_type", "ai")
            .eq("content", echoContent)
            .gte("created_at", recentSinceIso)
            .limit(1);
          isEchoOfAi = !!(recentAi && recentAi.length > 0);
        }
        if (!isEchoOfAi) {
          const botMod = await import("@/lib/bot-status");
          if (typeof botMod.applyHumanAutoPause === "function") {
            await botMod.applyHumanAutoPause(session.id, clientId);
          }
        }
      } catch (pauseErr: unknown) {
        console.warn(
          "[IG Webhook] auto-pausa humana no echo falhou:",
          pauseErr instanceof Error ? pauseErr.message : String(pauseErr),
        );
      }

      const echoCreatedAt = new Date(msg.timestamp).toISOString();
      import("@/lib/realtime-hub")
        .then((m) => {
          m.publishTenantRealtimeEvent?.(clientId, "chats_dashboard", "INSERT", {
            id: echoDashRes.id ?? messageId,
            client_id: clientId,
            instance_name: instanceName,
            message_id: messageId,
            remote_jid: msg.remoteJid,
            sender_type: "human",
            is_from_me: true,
            channel: "instagram",
            content: echoContent,
            status_envio: "sent",
            created_at: echoCreatedAt,
          });
          m.publishTenantRealtimeEvent?.(clientId, "sessions", "UPDATE", {
            id: session.id,
            instance_name: instanceName,
            _signal_only: true,
          });
        })
        .catch(() => {});
    }
    return;
  }

  // 4. Reconciliação ig-pending:<handle> -> ig:<igsid> + perfil do remetente
  const profileInfo = await reconcilePendingInstagramLead({
    clientId,
    instanceName,
    igsid: msg.peerId,
    remoteJid: msg.remoteJid,
    config: conn.config,
  });

  const contact = await findOrCreateInstagramContact({
    clientId,
    remoteJid: msg.remoteJid,
    pushName: profileInfo.displayName,
    profilePic: profileInfo.profilePic,
  });

  const session = contact
    ? await findOrCreateInstagramSession({
        clientId,
        contactId: contact.id,
        instanceName,
        agentId: conn.agentId,
      })
    : null;

  const effectiveAgentId = session?.agent_id ?? conn.agentId;
  const agentRow = await loadAgentForConnection(effectiveAgentId, clientId);
  const channelSettings = parseChannelSettings(agentRow?.options);

  // 5. SaaS cost & status guard
  const clientActive = await isClientActiveCached(clientId);
  const adminTenant = clientActive ? await isClientAdminCached(clientId) : false;
  const aiQuotaResult = !clientActive
    ? { allowed: false, reason: "Conta desativada" }
    : adminTenant
      ? { allowed: true }
      : await guardTenantAiQuota(clientId, false);
  const aiQuotaAllowed = aiQuotaResult.allowed;

  // 6. Conteúdo, Story Reply / Story Mention e Mídias (Áudio Anti-SSRF + Whisper R$ 0)
  let content = msg.text.trim();
  let mediaUrl: string | null = null;
  let mediaType: string | null = null;
  let effectiveMime: string | null = null;
  let transcribeProvider: string | null = null;

  if (msg.isUnsupported && !content) {
    content = "[Mídia não suportada no Instagram]";
  }

  const audioAttachment = msg.attachments.find((a) => a.type === "audio" && a.url);
  const imageAttachment = msg.attachments.find((a) => a.type === "image" && a.url);
  const videoAttachment = msg.attachments.find((a) => a.type === "video");

  if (audioAttachment && audioAttachment.url) {
    mediaType = "audio";
    const audioTranscriptionAllowed = channelSettings.instagram_audio_transcription !== false;
    const transcriptionMethod = effectiveAgentId ? await getTranscriptionMethod(effectiveAgentId) : "auto";

    const dl = await downloadInstagramMediaSafe(audioAttachment.url);
    if (dl.ok) {
      effectiveMime = dl.mimetype;
      mediaUrl = await uploadMediaBase64(dl.base64, msg.remoteJid, dl.mimetype, clientId);

      if (audioTranscriptionAllowed && transcriptionMethod !== "disabled" && clientActive && aiQuotaAllowed) {
        const models = effectiveAgentId ? await getTranscriptionModels(effectiveAgentId) : [];
        const det = await transcribeAudioDetailed(
          dl.base64,
          dl.mimetype,
          messageId,
          transcriptionMethod,
          { models, clientId },
        );
        if (det?.text) {
          content = `🎤 ${det.text}`;
          transcribeProvider = det.provider;
        } else if (!content) {
          content = "[🎤 O cliente enviou um áudio que não consegui transcrever]";
        }
      } else if (!content) {
        content = "[🎤 Áudio]";
      }
    } else {
      console.warn(`[IG Webhook] Falha ao baixar áudio seguro (${dl.reason}):`, dl.error);
      if (!content) {
        content = "[🎤 O cliente enviou um áudio que não consegui transcrever]";
      }
    }
  } else if (imageAttachment && imageAttachment.url) {
    mediaType = "image";
    const dl = await downloadInstagramMediaSafe(imageAttachment.url);
    if (dl.ok) {
      effectiveMime = dl.mimetype;
      mediaUrl = await uploadMediaBase64(dl.base64, msg.remoteJid, dl.mimetype, clientId);
      if (clientActive && aiQuotaAllowed) {
        const desc = await describeImage(dl.base64, dl.mimetype, clientId).catch(() => null);
        if (desc) {
          content = content ? `${content}\n📷 ${desc}` : `📷 ${desc}`;
        }
      }
    }
    if (!content) content = "[📷 Imagem]";
  } else if (videoAttachment) {
    mediaType = "video";
    if (!content) content = "[🎥 Vídeo]";
  }

  // Contexto discreto para Story Reply / Story Mention
  if (msg.replyToStory) {
    content = content ? `[Respondeu ao Story]\n${content}` : "[Respondeu ao Story]";
  } else if (msg.hasStoryMention) {
    content = content ? `[Mencionou no Story]\n${content}` : "[Mencionou no Story]";
  } else if (!content && msg.attachments.length > 0) {
    const firstType = msg.attachments[0].type;
    content =
      firstType === "ig_reel" || firstType === "reel"
        ? "[🎬 Compartilhou um Reel]"
        : firstType === "share"
          ? "[📎 Compartilhou um post]"
          : "[Mídia Instagram]";
  }

  if (!content) return;

  const storedMime =
    mediaType === "audio" && transcribeProvider
      ? encodeTranscriptionMime(effectiveMime || "audio/mp4", transcribeProvider)
      : effectiveMime;

  // 7. Persiste em chats_dashboard + messages
  const dashRes = await insertChatDashboardSafe({
    client_id: clientId,
    instance_name: instanceName,
    message_id: messageId,
    remote_jid: msg.remoteJid,
    sender_type: "customer",
    is_from_me: false,
    channel: "instagram",
    content,
    status_envio: "received",
    ...(mediaUrl ? { media_url: mediaUrl } : {}),
    ...(mediaType ? { media_type: mediaType } : {}),
    ...(storedMime ? { mimetype: storedMime } : {}),
    created_at: new Date(msg.timestamp).toISOString(),
  });

  if (dashRes.duplicate) return;

  let msgDup = false;
  if (session?.id) {
    const { error: msgErr } = await supabase.from("messages").insert({
      client_id: clientId,
      session_id: session.id,
      remote_jid: msg.remoteJid,
      instance_name: instanceName,
      message_id: messageId,
      sender: "customer",
      content,
      media_category: mediaType || "text",
      ...(mediaUrl ? { media_url: mediaUrl } : {}),
      ...(storedMime ? { mimetype: storedMime } : {}),
      delivery_status: "received",
      created_at: new Date(msg.timestamp).toISOString(),
    });
    if (msgErr && isUniqueViolation(msgErr)) {
      msgDup = true;
    }

    // Atualiza janela rolante de 24h na sessão
    await updateSessionInstagramWindow({
      clientId,
      session,
      eventTimestampMs: msg.timestamp,
      opensWindow24h: msg.opensWindow24h,
      incrementUnread: true,
      username: profileInfo.username,
      lastMessagePreview: content,
    });
  }

  if (msgDup) return;

  const inboundCreatedAt = new Date(msg.timestamp).toISOString();
  import("@/lib/realtime-hub")
    .then((m) => {
      m.publishTenantRealtimeEvent?.(clientId, "chats_dashboard", "INSERT", {
        id: dashRes.id ?? messageId,
        client_id: clientId,
        instance_name: instanceName,
        message_id: messageId,
        remote_jid: msg.remoteJid,
        sender_type: "customer",
        is_from_me: false,
        channel: "instagram",
        content,
        status_envio: "received",
        media_url: mediaUrl ?? null,
        media_type: mediaType ?? null,
        mimetype: storedMime ?? null,
        created_at: inboundCreatedAt,
      });
      if (session?.id) {
        m.publishTenantRealtimeEvent?.(clientId, "sessions", "UPDATE", {
          id: session.id,
          instance_name: instanceName,
          _signal_only: true,
        });
      }
    })
    .catch(() => {});

  // 8. Opt-out universal + cancelamento imediato de follow-ups pendentes no inbound
  let optedOut = false;
  try {
    const { handleIncomingOptOutIfDetected } = await import("@/lib/opt-out");
    optedOut = await handleIncomingOptOutIfDetected({
      clientId,
      remoteJid: msg.remoteJid,
      messageText: content,
      sessionId: session?.id || null,
    });
  } catch {
    // não-fatal
  }

  await cancelPendingFollowupsOnInbound(supabase, clientId, msg.remoteJid, {
    targetStatus: optedOut ? "skipped" : "responded",
    includeFailedTargets: optedOut,
    reason: optedOut ? "Lead solicitou opt-out ou recusa." : "Lead respondeu no Instagram.",
  });

  if (optedOut) {
    await logWebhookEvent({
      clientId,
      instanceName,
      event: "OPT_OUT_BLOCKED_AI",
      payload: { remote_jid: maskJid(msg.remoteJid), channel: "instagram" },
    });
    return;
  }

  // 9. Master Switch da conexão + toggle do agente (`instagram_enabled`)
  if (conn.config.enabled === false) {
    if (webhookSecurity.shouldLogOnce("ig_conn_disabled", instanceName)) {
      await logWebhookEvent({
        clientId,
        instanceName,
        event: "AGENT_SKIP_CHANNEL_DISABLED",
        payload: { remote_jid: maskJid(msg.remoteJid), reason: "connection_master_switch_off" },
      });
    }
    return;
  }

  if (!agentRow || agentRow.is_active === false || channelSettings.instagram_enabled !== true) {
    await logWebhookEvent({
      clientId,
      instanceName,
      event: "AGENT_SKIP_CHANNEL_DISABLED",
      payload: {
        remote_jid: maskJid(msg.remoteJid),
        agent_id: effectiveAgentId,
        reason: "instagram_enabled_false_or_agent_inactive",
      },
    });
    return;
  }

  if (!session?.id || msg.isUnsupported) return;

  if (!clientActive || !aiQuotaAllowed) {
    if (webhookSecurity.shouldLogOnce("ig_quota_or_inactive", clientId)) {
      await logWebhookEvent({
        clientId,
        instanceName,
        event: !clientActive ? "AGENT_SKIP_INACTIVE_TENANT" : "AGENT_QUOTA_EXCEEDED",
        payload: { remote_jid: maskJid(msg.remoteJid), channel: "instagram", reason: aiQuotaResult.reason },
      });
    }
    return;
  }

  const eff = await getEffectiveStatus(session);
  if (!eff.isActive) {
    await logWebhookEvent({
      clientId,
      instanceName,
      event: "AGENT_SKIP_PAUSED",
      payload: { remote_jid: maskJid(msg.remoteJid), bot_status: session.bot_status, channel: "instagram" },
    });
    return;
  }

  // 10. Dispara motor da IA (/api/agent/process interno) com orçamento rápido para devolver 200 OK à Meta
  try {
    const overrideAgentId = effectiveAgentId != null ? String(effectiveAgentId) : null;
    let dispatchedViaQueue = false;
    if (process.env.AGENT_ASYNC_QUEUE_ENABLED === "true") {
      try {
        const { enqueueAgentJob } = await import("@/lib/agent/agent-job-queue");
        if (typeof enqueueAgentJob === "function") {
          const qRes = await enqueueAgentJob({
            clientId,
            instanceName,
            remoteJid: msg.remoteJid,
            messageId: messageId || null,
            payload: {
              instanceName,
              remoteJid: msg.remoteJid,
              text: content,
              sessionId: session.id,
              inboundMessageType: mediaType || "text",
              messageId: messageId || null,
              ...(overrideAgentId ? { overrideAgentId } : {}),
            },
          });
          if (qRes.queued && !qRes.fallbackInline) {
            dispatchedViaQueue = true;
          }
        }
      } catch { /* fallback inline */ }
    }
    if (!dispatchedViaQueue) {
      const agentMod = await import("@/app/api/agent/process/route");
      const { dispatchAgentTurnBounded } = await import("@/lib/webhook-dispatch");
      const fakeReq = new NextRequest("http://internal/api/agent/process", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          [INTERNAL_SECRET_HEADER]: getInternalSecret(),
          ...(overrideAgentId ? { "x-test-agent-id": overrideAgentId } : {}),
        },
        body: JSON.stringify({
          instanceName,
          remoteJid: msg.remoteJid,
          text: content,
          sessionId: session.id,
          inboundMessageType: mediaType || "text",
        }),
      });
      await dispatchAgentTurnBounded(() => agentMod.POST(fakeReq), 8_000);
    }
  } catch (err) {
    await logWebhookEvent({
      clientId,
      instanceName,
      event: "AGENT_DISPATCH_FAIL",
      payload: {
        remote_jid: maskJid(msg.remoteJid),
        channel: "instagram",
        error: err instanceof Error ? err.message : String(err),
      },
    });
  }
}

async function handleReactionEvent(
  reaction: InstagramParsedReactionEvent,
  conn: ResolvedIgConnection,
): Promise<void> {
  if (!supabase) return;
  const { clientId, instanceName } = conn;
  // Reações atualizam UI/telemetria sem jamais disparar a IA
  await logWebhookEvent({
    clientId,
    instanceName,
    event: "IG_REACTION",
    payload: {
      remote_jid: maskJid(reaction.remoteJid),
      message_id: reaction.messageId,
      action: reaction.action,
      emoji: reaction.emoji || reaction.reaction || null,
    },
  });
}

async function handleCommentEvent(
  comment: InstagramParsedCommentEvent,
  conn: ResolvedIgConnection,
): Promise<void> {
  if (!supabase) return;
  const { clientId, instanceName } = conn;

  if (conn.config.enabled === false) return;

  // Ignora comentários feitos pela própria conta
  if (comment.fromId && comment.fromId === comment.igAccountId) return;
  if (
    comment.fromUsername &&
    conn.config.ig_username &&
    comment.fromUsername.toLowerCase() === conn.config.ig_username.toLowerCase()
  ) {
    return;
  }

  const clientActive = await isClientActiveCached(clientId);
  if (!clientActive) return;

  const adminTenant = await isClientAdminCached(clientId);
  const aiQuota = adminTenant ? { allowed: true } : await guardTenantAiQuota(clientId, false);
  if (!aiQuota.allowed) return;

  const agentRow = await loadAgentForConnection(conn.agentId, clientId);
  if (!agentRow || agentRow.is_active === false) return;

  const channelSettings = parseChannelSettings(agentRow.options);
  if (channelSettings.instagram_comment_to_dm !== true) return;

  // Verifica palavras-chave gatilho (se configuradas)
  const keywords = Array.isArray(channelSettings.instagram_comment_keywords)
    ? channelSettings.instagram_comment_keywords.map((k) => normalizeForKeywordMatch(String(k))).filter(Boolean)
    : [];
  const normalizedComment = normalizeForKeywordMatch(comment.text);
  if (keywords.length > 0 && !keywords.some((kw) => normalizedComment.includes(kw))) {
    return;
  }

  const targetJid = comment.fromId
    ? (() => {
        try {
          return makeInstagramJid(comment.fromId);
        } catch {
          return `ig:${comment.fromId}`;
        }
      })()
    : comment.fromUsername
      ? (() => {
          try {
            return makeInstagramPendingJid(comment.fromUsername);
          } catch {
            return `ig-pending:${comment.fromUsername.toLowerCase()}`;
          }
        })()
      : `ig-pending:comment_${comment.commentId}`;

  // Checa opt-out antes de enviar Private Reply
  try {
    const { isLeadOptedOut } = await import("@/lib/opt-out");
    if (await isLeadOptedOut(clientId, targetJid)) return;
  } catch {
    /* não-fatal */
  }

  // Dedup estrito por comment_id ANTES de enviar (evita race sending duplicate Private Reply)
  const replyMessageId = `ig_comment_reply:${comment.commentId}`;
  const { data: alreadyReplied } = await supabase
    .from("chats_dashboard")
    .select("id")
    .eq("client_id", clientId)
    .eq("message_id", replyMessageId)
    .maybeSingle();
  if (alreadyReplied) return;

  const customTemplate =
    typeof channelSettings.instagram_comment_reply_text === "string" &&
    channelSettings.instagram_comment_reply_text.trim()
      ? channelSettings.instagram_comment_reply_text.trim()
      : "Oi! Vi seu comentário no post e vim te chamar aqui no Direct 😊 Como posso te ajudar?";

  const dashPreRes = await insertChatDashboardSafe({
    client_id: clientId,
    instance_name: instanceName,
    message_id: replyMessageId,
    remote_jid: targetJid,
    sender_type: "ai",
    is_from_me: true,
    channel: "instagram",
    content: `[Comentou no post: "${comment.text.slice(0, 120)}"]\n${customTemplate}`,
    status_envio: "sending",
    created_at: new Date().toISOString(),
  });
  if (dashPreRes.duplicate) return;

  const sendRes = await sendInstagramPrivateReply(conn.config, comment.commentId, customTemplate);
  if (!sendRes.ok) {
    await supabase
      .from("chats_dashboard")
      .delete()
      .eq("client_id", clientId)
      .eq("message_id", replyMessageId)
      .then(() => {}, () => {});
    await logWebhookEvent({
      clientId,
      instanceName,
      event: "IG_COMMENT_PRIVATE_REPLY_FAIL",
      payload: { comment_id: comment.commentId, error: sendRes.error || "falha ao enviar" },
    });
    return;
  }

  await supabase
    .from("chats_dashboard")
    .update({ status_envio: "sent" })
    .eq("client_id", clientId)
    .eq("message_id", replyMessageId)
    .then(() => {}, () => {});

  const contact = await findOrCreateInstagramContact({
    clientId,
    remoteJid: targetJid,
    pushName: comment.fromUsername ? `@${comment.fromUsername}` : null,
    profilePic: null,
  });
  if (contact) {
    await findOrCreateInstagramSession({
      clientId,
      contactId: contact.id,
      instanceName,
      agentId: conn.agentId,
    });
  }
}

// ============================================================================
// GET: Meta Webhook Verification Handshake
// ============================================================================
export async function GET(req: NextRequest): Promise<NextResponse> {
  const sp = req.nextUrl.searchParams;
  const mode = sp.get("hub.mode");
  const verifyToken = sp.get("hub.verify_token");
  const challenge = sp.get("hub.challenge");

  if (mode !== "subscribe") {
    return new NextResponse("hub.mode inválido", { status: 400 });
  }

  // 1) Verifica contra env fallback (se configurado)
  const envVerifyToken = getEnvVerifyToken();
  if (envVerifyToken) {
    const envCheck = verifyInstagramWebhookHandshake({
      mode,
      verifyToken,
      challenge,
      expectedVerifyToken: envVerifyToken,
    });
    if (envCheck.ok) {
      return new NextResponse(envCheck.challenge, {
        status: 200,
        headers: { "Content-Type": "text/plain; charset=utf-8" },
      });
    }
  }

  // 2) Verifica verify_token direto no Postgres sem carregar provider_config/secrets de todos os tenants
  if (supabase && verifyToken) {
    const { data: rows } = await supabase
      .from("channel_connections")
      .select("instance_name")
      .eq("provider", "instagram_official")
      .eq("provider_config->>verify_token", verifyToken)
      .limit(1);

    const matched = Array.isArray(rows) ? rows[0] : rows;
    if ((matched as { instance_name?: string } | null)?.instance_name) {
      const check = verifyInstagramWebhookHandshake({
        mode,
        verifyToken,
        challenge,
        expectedVerifyToken: verifyToken,
      });
      if (check.ok) {
        return new NextResponse(check.challenge, {
          status: 200,
          headers: { "Content-Type": "text/plain; charset=utf-8" },
        });
      }
    }
  }

  await logWebhookEvent({
    instanceName: "instagram_official",
    event: "IG_VERIFY_FAIL",
    payload: { has_token: Boolean(verifyToken), hint: "Nenhuma conexão Instagram com esse verify_token." },
  });

  return new NextResponse("verify_token mismatch", { status: 403 });
}

function extractInstagramAccountIdsPreAuth(body: unknown): Set<string> {
  const accountIds = new Set<string>();
  if (!body || typeof body !== "object") return accountIds;
  const entries = (body as { entry?: unknown[] }).entry;
  if (!Array.isArray(entries)) return accountIds;
  for (const entry of entries) {
    if (!entry || typeof entry !== "object") continue;
    const rec = entry as {
      id?: unknown;
      messaging?: Array<{ recipient?: { id?: unknown }; sender?: { id?: unknown } }>;
      changes?: Array<{ value?: { recipient?: { id?: unknown }; sender?: { id?: unknown } } }>;
    };
    if (typeof rec.id === "string" || typeof rec.id === "number") {
      const id = String(rec.id).trim();
      if (id) accountIds.add(id);
    }
    if (Array.isArray(rec.messaging)) {
      for (const ev of rec.messaging) {
        const rid = ev?.recipient?.id;
        if (typeof rid === "string" || typeof rid === "number") {
          const s = String(rid).trim();
          if (s) accountIds.add(s);
        }
      }
    }
  }
  return accountIds;
}

// ============================================================================
// POST: Meta Instagram Webhook Events
// ============================================================================
export async function POST(req: NextRequest): Promise<NextResponse> {
  // 1. Lê bytes crus com limite rígido ANTES de JSON.parse e X-Hub-Signature-256
  const bodyRead = await (async () => {
    try {
      if (typeof webhookSecurity.readBoundedRawBody === "function") {
        return await webhookSecurity.readBoundedRawBody(req);
      }
    } catch {
      // Fallback para mocks parciais de "@/lib/webhook-security"
    }
    const maxBytes = 5 * 1024 * 1024;
    const cl = Number(req.headers.get("content-length") || "0");
    if (Number.isFinite(cl) && cl > maxBytes) {
      return { ok: false as const, status: 413 as const, error: "Payload muito grande" };
    }
    try {
      const rawBuf = Buffer.from(await req.arrayBuffer());
      if (rawBuf.byteLength > maxBytes) {
        return { ok: false as const, status: 413 as const, error: "Payload muito grande" };
      }
      return { ok: true as const, rawBuf, rawText: rawBuf.toString("utf8") };
    } catch {
      return { ok: false as const, status: 400 as const, error: "Body inválido" };
    }
  })();
  if (!bodyRead.ok) {
    return NextResponse.json({ success: false, error: bodyRead.error }, { status: bodyRead.status });
  }
  const rawBuf = bodyRead.rawBuf;

  let body: unknown;
  try {
    body = JSON.parse(bodyRead.rawText);
  } catch {
    return NextResponse.json({ success: false, error: "JSON inválido" }, { status: 400 });
  }

  // 2. Coleta igAccountId do payload bruto e valida HMAC-SHA256 ANTES de parsear/rotear eventos
  const accountIds = extractInstagramAccountIdsPreAuth(body);

  const connectionsByAccount = new Map<string, ResolvedIgConnection | null>();
  await Promise.all(
    Array.from(accountIds).map(async (igAccountId) => {
      const conn = await resolveConnectionFromIgAccountId(igAccountId);
      connectionsByAccount.set(igAccountId, conn);
    }),
  );

  // 3. Valida HMAC-SHA256 (X-Hub-Signature-256)
  const sigHeader = req.headers.get("x-hub-signature-256");
  const sigCheck = verifyWebhookRequestSignature({ rawBuf, sigHeader, connectionsByAccount });
  if (!sigCheck.ok) {
    await logWebhookEvent({
      instanceName: "instagram_official",
      event: "IG_SIGNATURE_INVALID",
      payload: {
        reason: sigCheck.reason || "invalid",
        has_header: Boolean(sigHeader),
        accounts: Array.from(accountIds),
      },
    });
    return NextResponse.json(
      { success: false, error: "Assinatura X-Hub-Signature-256 inválida ou ausente." },
      { status: sigCheck.status || 401 },
    );
  }

  const parsed = parseInstagramWebhookPayload(body);
  if (parsed.object && parsed.object !== "instagram") {
    return NextResponse.json({ success: true, ignored: "not_instagram_event" });
  }

  // Resolve quaisquer igAccountIds adicionais revelados após parse (ex.: changes/postbacks sem entry.id)
  // e valida obrigatoriamente a assinatura X-Hub-Signature-256 contra o meta_app_secret de CADA um deles.
  const extraAccountIds = new Set<string>();
  for (const m of parsed.messages) if (m.igAccountId && !connectionsByAccount.has(m.igAccountId)) extraAccountIds.add(m.igAccountId);
  for (const r of parsed.reactions) if (r.igAccountId && !connectionsByAccount.has(r.igAccountId)) extraAccountIds.add(r.igAccountId);
  for (const p of parsed.postbacks) if (p.igAccountId && !connectionsByAccount.has(p.igAccountId)) extraAccountIds.add(p.igAccountId);
  for (const rd of parsed.reads) if (rd.igAccountId && !connectionsByAccount.has(rd.igAccountId)) extraAccountIds.add(rd.igAccountId);
  for (const c of parsed.comments) if (c.igAccountId && !connectionsByAccount.has(c.igAccountId)) extraAccountIds.add(c.igAccountId);
  if (extraAccountIds.size > 0) {
    const extraConnections = new Map<string, ResolvedIgConnection | null>();
    await Promise.all(
      Array.from(extraAccountIds).map(async (igAccountId) => {
        const conn = await resolveConnectionFromIgAccountId(igAccountId);
        extraConnections.set(igAccountId, conn);
      }),
    );

    // Valida individualmente cada conta extra — descarta contas não verificadas e rejeita 401 se alguma falhar
    const envMetaSecret = getEnvMetaAppSecret();
    let anyExtraFailed = false;
    for (const [extraId, extraConn] of extraConnections.entries()) {
      if (!extraConn) continue;
      const singleMap = new Map<string, ResolvedIgConnection | null>([[extraId, extraConn]]);
      const extraCheck = verifyWebhookRequestSignature({
        rawBuf,
        sigHeader,
        connectionsByAccount: singleMap,
      });
      const hasSecret = Boolean(extraConn.config.meta_app_secret?.trim() || envMetaSecret);
      if (!extraCheck.ok || (process.env.NODE_ENV === "production" && !hasSecret)) {
        anyExtraFailed = true;
        connectionsByAccount.set(extraId, null);
      } else {
        connectionsByAccount.set(extraId, extraConn);
      }
    }
    if (anyExtraFailed) {
      await logWebhookEvent({
        instanceName: "instagram_official",
        event: "IG_SIGNATURE_INVALID",
        payload: {
          reason: "extra_account_signature_invalid",
          has_header: Boolean(sigHeader),
          accounts: Array.from(extraAccountIds),
        },
      });
      return NextResponse.json(
        { success: false, error: "Assinatura X-Hub-Signature-256 inválida para conta alvo do payload." },
        { status: 401 },
      );
    }
  }

  // 4. Processa DMs recebidas/echos
  for (const msg of parsed.messages) {
    const conn = connectionsByAccount.get(msg.igAccountId);
    if (!conn) continue;
    try {
      await handleIncomingDmEvent(msg, conn);
    } catch (err) {
      console.error("[IG Webhook] Erro ao processar DM:", err instanceof Error ? err.message : String(err));
    }
  }

  // 5. Processa postbacks como entrada do cliente abrindo janela 24h
  for (const pb of parsed.postbacks) {
    const conn = connectionsByAccount.get(pb.igAccountId);
    if (!conn) continue;
    const text = (pb.title || pb.payload || "").trim();
    if (!text) continue;
    try {
      await handleIncomingDmEvent(
        {
          igAccountId: pb.igAccountId,
          senderId: pb.senderId,
          recipientId: pb.recipientId,
          peerId: pb.peerId,
          remoteJid: pb.remoteJid,
          timestamp: pb.timestamp,
          messageId: pb.messageId || `ig_pb_${pb.timestamp}_${pb.peerId}`,
          text,
          attachments: [],
          isEcho: false,
          isSelf: false,
          isDeleted: false,
          isUnsupported: false,
          replyToMid: null,
          replyToStory: null,
          hasStoryMention: false,
          quickReplyPayload: pb.payload,
          opensWindow24h: true,
        },
        conn,
      );
    } catch (err) {
      console.error("[IG Webhook] Erro ao processar postback:", err instanceof Error ? err.message : String(err));
    }
  }

  // 6. Processa reações (sem disparar IA)
  for (const reaction of parsed.reactions) {
    const conn = connectionsByAccount.get(reaction.igAccountId);
    if (!conn) continue;
    await handleReactionEvent(reaction, conn).catch(() => {});
  }

  // 7. Processa receipts de leitura (best-effort)
  for (const readEv of parsed.reads) {
    const conn = connectionsByAccount.get(readEv.igAccountId);
    if (!conn || !supabase) continue;
    if (readEv.messageId) {
      await supabase
        .from("chats_dashboard")
        .update({ status_envio: "read" })
        .eq("client_id", conn.clientId)
        .eq("message_id", readEv.messageId)
        .then(() => {}, () => {});
    }
  }

  // 8. Processa Comment-to-DM (Private Replies 7d)
  for (const comment of parsed.comments) {
    const conn = connectionsByAccount.get(comment.igAccountId);
    if (!conn) continue;
    await handleCommentEvent(comment, conn).catch((err) => {
      console.error("[IG Webhook] Erro Comment-to-DM:", err instanceof Error ? err.message : String(err));
    });
  }

  return NextResponse.json({ success: true });
}
