import { NextRequest, NextResponse } from "next/server";
import { supabaseAdmin as supabase } from "@/lib/supabase_admin";
import { evolution } from "@/lib/evolution";
import { getEffectiveStatus } from "@/lib/bot-status";
import { shouldSkipGroupActions, resolveTranscriptionConfig } from "@/lib/bot-status";
import { isManualSend, isAiSend, isPendingAutomatedSend, isPendingAutomatedMedia } from "@/lib/manual-send-registry";
import { DEFAULT_CLIENT_ID } from "@/lib/tenant";
import { getInternalSecret, INTERNAL_SECRET_HEADER } from "@/lib/internal-auth";
import { maskJid, truncForLog } from "@/lib/pii";
import { buildLeadJidCandidates, getBrazilPhoneVariants, resolveAlternateWhatsappJid } from "@/lib/jid-utils";
import {
  evaluateInboundAccess,
  isNonPersonalDirectJid,
  normalizeInboundMode,
  type InboundMode,
} from "@/lib/personal-mode";
import { cancelPendingFollowupsOnInbound } from "@/lib/followup-cancellation";
import { describeDocument, describeImage, refreshProfilePicIfStale, sanitizeLogPayload, uploadMediaBase64 } from "../shared-helpers";
import * as webhookSecurity from "@/lib/webhook-security";
import { isClientActiveCached, isClientAdminCached } from "@/lib/saas-limits";
import { guardTenantAiQuota } from "@/lib/ai-quota-guard";
import {
  processIncomingGroupMessage,
  processPassiveOrganicGroupMessage,
} from "@/lib/warmup/warmup-groups";
import { handleIncomingOptOutIfDetected } from "@/lib/opt-out";
import { detectWarmupPeerTraffic } from "@/lib/warmup/warmup-firewall";
import { checkExternalWarmupInbound } from "@/lib/warmup/warmup-external-shield";
import { detectExternalInstitutionalBot } from "@/lib/intelligent-followup";
import {
  isHostileOptOutText,
  recordColdOutcome,
  recordMessageAck,
  triggerCascadeGraphQuarantine,
  type MessageAckLevel,
} from "@/lib/warmup/chip-reputation-governor";
import { markChipBannedPermanently } from "@/lib/warmup/meta-trust-engine";
import {
  confirmStatusPostedFromWebhook,
  isPermanentBanDisconnectReason,
} from "@/lib/warmup/warmup-engine";

function mapStatusToAckLevel(
  normalizedRaw: string | number,
  statusText: string
): MessageAckLevel {
  if (statusText === "error") return "error";
  if (statusText === "read" || statusText === "played") return "read";
  if (statusText === "delivered") return "delivery_ack";
  if (normalizedRaw === "SERVER_ACK" || normalizedRaw === 2 || normalizedRaw === "2") {
    return "server_ack";
  }
  return "sent";
}

function resolveWebhookTimestampIso(payloadData: Record<string, unknown> | null | undefined, bodyObj: Record<string, unknown>): string {
  const rawTs = payloadData?.messageTimestamp ?? bodyObj?.messageTimestamp;
  const num = Number(rawTs);
  if (Number.isFinite(num) && num > 0) {
    return new Date(num > 1e12 ? num : num * 1000).toISOString();
  }
  return new Date().toISOString();
}

export const dynamic = 'force-dynamic';

// Para chamadas internas (server-to-server), sempre usar localhost
const INTERNAL_BASE = `http://localhost:${process.env.PORT || 3000}`;

// ============================================================
// HELPERS DE PARSING
// ============================================================

export const STATUS_MAP: Record<number | string, string> = {
  0: "error", 1: "sent", 2: "sent", 3: "delivered", 4: "read", 5: "played",
  "ERROR": "error", "FAILED": "error",
  "PENDING": "sent", "SERVER_ACK": "sent",
  "DELIVERY_ACK": "delivered", "DELIVERED": "delivered",
  "READ": "read", "PLAYED": "played",
};

/**
 * Desempacota wrappers que a Evolution v2 / WhatsApp Business usam pra envolver
 * a mensagem real. Sem isso, mensagens efêmeras / visualizar-uma-vez / encaminhadas
 * caíam em extractText="" → UI mostrava "[Sem conteúdo]".
 *
 * Ordem dos wrappers (alguns podem aninhar):
 *   - ephemeralMessage.message → wraps mensagem com timer (disappearing chats)
 *   - viewOnceMessage.message  → "ver uma vez"
 *   - viewOnceMessageV2.message
 *   - viewOnceMessageV2Extension.message
 *   - documentWithCaptionMessage.message → documento + caption no envelope externo
 *   - editedMessage.message  → mensagem editada
 *   - botInvokeMessage.message
 */
function unwrapMessage(msg: Record<string, any> | null | undefined): Record<string, any> {
  if (!msg) return {};
  let cur = msg;
  // No máximo 4 níveis de wrapper — defesa contra loop em payload malformado.
  for (let i = 0; i < 4; i++) {
    const inner =
      cur.ephemeralMessage?.message ||
      cur.viewOnceMessage?.message ||
      cur.viewOnceMessageV2?.message ||
      cur.viewOnceMessageV2Extension?.message ||
      cur.documentWithCaptionMessage?.message ||
      cur.editedMessage?.message ||
      cur.botInvokeMessage?.message;
    if (!inner) break;
    cur = inner;
  }
  return cur;
}

export function extractText(messageRaw: Record<string, any>): string {
  const message = unwrapMessage(messageRaw);
  if (!message) return "";

  // Suporte a templateMessage (WhatsApp Business / Facebook alerts)
  if (message.templateMessage) {
    const tm = message.templateMessage;
    const it = tm.interactiveMessageTemplate;
    const bodyText = it?.body?.text || tm.hydratedTemplate?.hydratedContentText || tm.hydratedFourRowTemplate?.hydratedContentText || "";
    const headerTitle = it?.header?.title || tm.hydratedTemplate?.hydratedTitleText || "";

    let buttonsStr = "";
    const buttons = it?.nativeFlowMessage?.buttons || tm.hydratedTemplate?.hydratedButtons || [];
    if (buttons.length > 0) {
      try {
        buttonsStr = "\n\n" + buttons.map((b: any) => {
          const params = b.buttonParamsJson ? JSON.parse(b.buttonParamsJson) : {};
          const label = b.displayText || params.display_text || b.quickReplyButton?.displayText || "Clique aqui";
          const url = params.url || "";
          return url ? `🔗 [${label}](${url})` : `🔘 ${label}`;
        }).join("\n");
      } catch (err) {
        buttonsStr = "";
      }
    }
    return [headerTitle ? `*${headerTitle}*` : "", bodyText, buttonsStr].filter(Boolean).join("\n\n");
  }

  // Suporte a interactiveMessage (mensagens interativas com botões)
  if (message.interactiveMessage) {
    const im = message.interactiveMessage;
    const bodyText = im.body?.text || "";
    const headerTitle = im.header?.title || "";

    let buttonsStr = "";
    const buttons = im.nativeFlowMessage?.buttons || [];
    if (buttons.length > 0) {
      try {
        buttonsStr = "\n\n" + buttons.map((b: any) => {
          const params = b.buttonParamsJson ? JSON.parse(b.buttonParamsJson) : {};
          const label = b.displayText || params.display_text || "Clique aqui";
          const url = params.url || "";
          return url ? `🔗 [${label}](${url})` : `🔘 ${label}`;
        }).join("\n");
      } catch (err) {
        buttonsStr = "";
      }
    }
    return [headerTitle ? `*${headerTitle}*` : "", bodyText, buttonsStr].filter(Boolean).join("\n\n");
  }

  // Suporte a buttonsMessage (templates de botões tradicionais)
  if (message.buttonsMessage) {
    const bm = message.buttonsMessage;
    const bodyText = bm.contentText || "";
    const headerText = bm.headerText || "";

    let buttonsStr = "";
    const buttons = bm.buttons || [];
    if (buttons.length > 0) {
      buttonsStr = "\n\n" + buttons.map((b: any) => `🔘 ${b.buttonText?.displayText || "Opção"}`).join("\n");
    }
    return [headerText ? `*${headerText}*` : "", bodyText, buttonsStr].filter(Boolean).join("\n\n");
  }

  // Texto direto / com formatação / como caption de mídia.
  const direct =
    message.conversation ||
    message.extendedTextMessage?.text ||
    message.imageMessage?.caption ||
    message.videoMessage?.caption ||
    message.documentMessage?.caption ||
    message.ptvMessage?.caption;
  if (direct) return direct;

  // Tipos sem texto natural — devolve descrição usável (e a UI fica clara em
  // vez de "[Sem conteúdo]"). A pipeline de mídia depois substitui pelos
  // resultados de transcrição/descrição quando aplicável.
  if (message.locationMessage || message.liveLocationMessage) {
    const loc = message.locationMessage || message.liveLocationMessage;
    const name = loc.name || loc.address || "";
    return `📍 Localização${name ? ": " + name : ""}`;
  }
  if (message.contactMessage) {
    return `👤 Contato: ${message.contactMessage.displayName || "(sem nome)"}`;
  }
  if (message.contactsArrayMessage) {
    const arr = message.contactsArrayMessage.contacts || [];
    return `👤 ${arr.length} contato(s)`;
  }
  if (message.pollCreationMessage || message.pollCreationMessageV2 || message.pollCreationMessageV3) {
    const poll = message.pollCreationMessage || message.pollCreationMessageV2 || message.pollCreationMessageV3;
    return `📊 Enquete: ${poll.name || "(sem título)"}`;
  }
  if (message.pollUpdateMessage) return `📊 Voto em enquete`;
  if (message.reactionMessage) {
    return `↩ Reagiu: ${message.reactionMessage.text || "(emoji)"}`;
  }
  if (message.buttonsResponseMessage) {
    return message.buttonsResponseMessage.selectedDisplayText
      || message.buttonsResponseMessage.selectedButtonId
      || "(botão)";
  }
  if (message.listResponseMessage) {
    return message.listResponseMessage.title
      || message.listResponseMessage.singleSelectReply?.selectedRowId
      || "(item de lista)";
  }
  if (message.templateButtonReplyMessage) {
    return message.templateButtonReplyMessage.selectedDisplayText
      || message.templateButtonReplyMessage.selectedId
      || "(resposta)";
  }
  if (message.protocolMessage) return ""; // controle interno (read receipts, etc) — não mostrar
  return "";
}

export function extractMessageType(messageRaw: Record<string, any>): string {
  const message = unwrapMessage(messageRaw);
  if (!message) return "unknown";
  if (message.conversation || message.extendedTextMessage) return "text";
  if (message.imageMessage) return "image";
  if (message.videoMessage) return "video";
  if (message.ptvMessage) return "video"; // push-to-talk video (vídeo redondo)
  if (message.audioMessage) return "audio";
  if (message.pttMessage) return "audio"; // push-to-talk audio (áudio antigo do WhatsApp)
  if (message.documentMessage) return "document";
  if (message.stickerMessage) return "sticker";
  if (message.reactionMessage) return "reaction";
  if (message.contactMessage || message.contactsArrayMessage) return "contact";
  if (message.locationMessage || message.liveLocationMessage) return "location";
  if (message.pollCreationMessage || message.pollCreationMessageV2 || message.pollCreationMessageV3 || message.pollUpdateMessage) return "poll";
  return "text";
}

export function extractMimetype(messageRaw: Record<string, any>): string | null {
  const message = unwrapMessage(messageRaw);
  return message?.imageMessage?.mimetype
    || message?.videoMessage?.mimetype
    || message?.ptvMessage?.mimetype
    || message?.audioMessage?.mimetype
    || message?.pttMessage?.mimetype
    || message?.documentMessage?.mimetype
    || message?.stickerMessage?.mimetype
    || null;
}

export function extractFileName(messageRaw: Record<string, any>): string | null {
  const message = unwrapMessage(messageRaw);
  return message?.documentMessage?.fileName
    || message?.imageMessage?.fileName
    || null;
}

export function extractFileSize(messageRaw: Record<string, any>): number | null {
  const message = unwrapMessage(messageRaw);
  const size = message?.imageMessage?.fileLength
    || message?.videoMessage?.fileLength
    || message?.ptvMessage?.fileLength
    || message?.audioMessage?.fileLength
    || message?.pttMessage?.fileLength
    || message?.documentMessage?.fileLength
    || message?.stickerMessage?.fileLength;
  return size ? Number(size) : null;
}

export function extractQuoted(messageRaw: Record<string, any>) {
  const message = unwrapMessage(messageRaw);
  const contextInfo = message?.extendedTextMessage?.contextInfo
    || message?.imageMessage?.contextInfo
    || message?.videoMessage?.contextInfo
    || message?.ptvMessage?.contextInfo
    || message?.audioMessage?.contextInfo
    || message?.pttMessage?.contextInfo
    || message?.documentMessage?.contextInfo
    || message?.stickerMessage?.contextInfo;
  if (!contextInfo) return { quotedId: null, quotedText: null };
  const qMsgRaw = contextInfo.quotedMessage;
  const qMsg = unwrapMessage(qMsgRaw);
  const quotedText = qMsg?.conversation
    || qMsg?.extendedTextMessage?.text
    || qMsg?.imageMessage?.caption
    || qMsg?.videoMessage?.caption
    || (qMsg?.imageMessage ? "📷 Imagem" : null)
    || (qMsg?.videoMessage ? "🎥 Vídeo" : null)
    || (qMsg?.ptvMessage ? "🎥 Vídeo" : null)
    || (qMsg?.audioMessage ? "🎤 Áudio" : null)
    || (qMsg?.pttMessage ? "🎤 Áudio" : null)
    || (qMsg?.documentMessage ? "📄 Documento" : null)
    || (qMsg?.stickerMessage ? "Sticker" : null)
    || (qMsg?.locationMessage ? "📍 Localização" : null)
    || (qMsg?.contactMessage ? "👤 Contato" : null);
  return { quotedId: contextInfo.stanzaId || null, quotedText };
}

// Gemini aceita mimetype base (sem "; codecs=..."). WhatsApp manda "audio/ogg; codecs=opus"
// que causa erro silencioso na chamada.
function sanitizeMimetype(mt: string | null | undefined, fallback: string): string {
  if (!mt) return fallback;
  return mt.split(";")[0].trim() || fallback;
}

// Placeholder textual pra mídias (usado quando não há transcrição/descrição textual)
function mediaPlaceholder(msgType: string): string {
  switch (msgType) {
    case "image": return "[📷 Imagem]";
    case "audio": return "[🎤 Áudio]";
    case "video": return "[🎥 Vídeo]";
    case "document": return "[📄 Documento]";
    case "sticker": return "[Sticker]";
    case "location": return "[📍 Localização]";
    case "contact": return "[👤 Contato]";
    case "poll": return "[📊 Enquete]";
    case "reaction": return "[↩ Reação]";
    default: return "[Mídia]";
  }
}

// ============================================================
// FIND OR CREATE: Contact + Session
// ============================================================

/**
 * Auto-cura do nome do lead no CRM. Preenche `leads_extraidos.nome_negocio`
 * com o push_name do WhatsApp QUANDO o nome atual está vazio ou é um
 * placeholder (telefone cru, "Desconhecido", "Lead Disparo (...)", "Lead Via
 * Chat (...)"). NUNCA sobrescreve um nome real (ex: vindo do scraper do Maps).
 * Best-effort — falha aqui não pode derrubar o webhook.
 */
async function healLeadNameFromPushName(remoteJid: string, pushName: string | undefined, clientId: string) {
  const name = (pushName || "").trim();
  if (!name) return;
  // Se o próprio push_name é só dígitos (alguns aparelhos), não ajuda.
  if (name.replace(/\D/g, "") === name.replace(/\s/g, "")) return;
  try {
    const { data: lead } = await supabase
      .from("leads_extraidos")
      .select("id, nome_negocio")
      .eq("remoteJid", remoteJid)
      .eq("client_id", clientId)
      .maybeSingle();
    if (!lead) return;
    const cur = (lead.nome_negocio || "").trim();
    const phone = remoteJid.replace(/@.*$/, "").replace(/\D/g, "");
    const isPlaceholder =
      !cur ||
      cur.toLowerCase() === "desconhecido" ||
      cur.toLowerCase() === "sem registro" ||
      /^lead\s+(via chat|disparo|whatsapp)/i.test(cur) ||
      cur.replace(/\D/g, "") === phone; // nome_negocio == telefone
    if (isPlaceholder) {
      await supabase.from("leads_extraidos").update({ nome_negocio: name }).eq("id", lead.id);
    }
  } catch { /* best-effort */ }
}

async function findOrCreateContact(
  remoteJid: string,
  pushName: string | undefined,
  clientId: string,
  alternateJid?: string | null,
) {
  // FIX multi-tenant: busca ESCOPADA por client_id. Antes era ampla "para curar
  // colisão de tenants" — com a constraint composta (client_id, remote_jid) da
  // migração OTIMIZACAO_contacts_multi_tenant.sql, cada tenant tem SEU contato
  // para o mesmo número; buscar sem escopo pegava o do outro e invertia dono.
  const exactRes = await supabase
    .from("contacts")
    .select("id, push_name, client_id")
    .eq("remote_jid", remoteJid)
    .eq("client_id", clientId)
    .maybeSingle();

  let existing = exactRes.data;
  if (!existing) {
    try {
      const candidates = buildLeadJidCandidates(remoteJid, alternateJid).filter((c) => c !== remoteJid);
      if (candidates.length > 0) {
        const altRes = await supabase
          .from("contacts")
          .select("id, push_name, client_id")
          .eq("client_id", clientId)
          .in("remote_jid", candidates)
          .limit(1);
        if (altRes.data && altRes.data.length > 0) {
          existing = altRes.data[0];
        }
      }
    } catch {
      // Fallback seguro para mocks parciais sem .in()
    }
  }

  if (existing) {
    // Alinhamento de Tenant (Backfill): se o contato existe com o client_id default ou nulo,
    // atualizamos para o client_id real da instância ativa pra unificar chats e sessões.
    if (!existing.client_id || existing.client_id === DEFAULT_CLIENT_ID) {
      await supabase
        .from("contacts")
        .update({ client_id: clientId })
        .eq("id", existing.id);
    }

    // Só preenche o nome se o contato AINDA não tem um. Assim o nome do
    // negócio (definido pelo disparo da automação) NÃO é sobrescrito depois
    // pela alcunha do WhatsApp — a conversa segue identificada pela empresa.
    if (pushName && !existing.push_name) {
      await supabase
        .from("contacts")
        .update({ push_name: pushName })
        .eq("id", existing.id)
        .eq("client_id", clientId);
    }
    return existing.id;
  }

  const phoneNumber = evolution.extractPhone(remoteJid);
  const { data: newContact, error } = await supabase.from("contacts").insert({
    client_id: clientId,
    remote_jid: remoteJid,
    push_name: pushName || null,
    phone_number: phoneNumber,
  }).select("id").single();

  if (error) {
    if (error.code === "23505") {
      // Retry resiliente escopado estritamente ao client_id atual (nunca cruzar tenants).
      const { data: retry } = await supabase
        .from("contacts")
        .select("id, client_id")
        .eq("remote_jid", remoteJid)
        .eq("client_id", clientId)
        .maybeSingle();

      return retry?.id ?? null;
    }
    throw error;
  }
  return newContact.id;
}

async function findOrCreateSession(contactId: string, instanceName: string, remoteJid: string, clientId: string) {
  const sessionSelect = "id, contact_id, instance_name, bot_status, paused_by, paused_at, resume_at, agent_id, unread_count";
  const { data: existing } = await supabase
    .from("sessions")
    .select(sessionSelect)
    .eq("client_id", clientId)
    .eq("contact_id", contactId)
    .eq("instance_name", instanceName)
    .maybeSingle();

  if (existing) {
    const eff = await getEffectiveStatus(existing as any);
    return { ...existing, bot_status: eff.status, resume_at: eff.resumeAt, _effective_active: eff.isActive };
  }

  const { data: allConns } = await supabase
    .from("channel_connections")
    .select("instance_name, agent_id, provider_config")
    .eq("client_id", clientId);
  const currentConn = (allConns || []).find((c: any) => c.instance_name === instanceName);
  const ownerPhone = String(currentConn?.provider_config?.owner_phone || "").replace(/\D/g, "");
  if (ownerPhone && ownerPhone.length >= 8) {
    const siblingNames = (allConns || [])
      .filter((c: any) => c.instance_name !== instanceName &&
        String(c.provider_config?.owner_phone || "").replace(/\D/g, "") === ownerPhone)
      .map((c: any) => c.instance_name);
    if (siblingNames.length > 0) {
      const { data: siblingSess } = await supabase
        .from("sessions")
        .select(sessionSelect)
        .eq("client_id", clientId)
        .eq("contact_id", contactId)
        .in("instance_name", siblingNames)
        .order("last_message_at", { ascending: false, nullsFirst: false })
        .limit(1)
        .maybeSingle();
      if (siblingSess) {
        const newAgentId = currentConn?.agent_id ?? siblingSess.agent_id ?? null;
        const { data: migrated, error: migErr } = await supabase
          .from("sessions")
          .update({ instance_name: instanceName, ...(newAgentId != null ? { agent_id: newAgentId } : {}) })
          .eq("id", siblingSess.id)
          .eq("client_id", clientId)
          .select(sessionSelect)
          .maybeSingle();
        if (!migErr && migrated) {
          console.log(`[SESSION MIGRATE] sessão ${siblingSess.id} de "${siblingSess.instance_name}" → "${instanceName}" (mesmo nº ${ownerPhone}) — estado preservado.`);
          const eff = await getEffectiveStatus(migrated as any);
          return { ...migrated, bot_status: eff.status, resume_at: eff.resumeAt, _effective_active: eff.isActive };
        }
      }
    }
  }

  // Não tem instância irmã com sessão pré-existente → cria nova.
  const channel = currentConn || null;
  let defaultAgentId: number | null = channel?.agent_id ?? null;
  if (defaultAgentId == null) {
    const { data: firstAgent } = await supabase
      .from("agent_settings")
      .select("id")
      .eq("client_id", clientId)
      .order("id", { ascending: true })
      .limit(1)
      .maybeSingle();
    defaultAgentId = firstAgent?.id ?? null;
  }

  const { data: newSession, error } = await supabase.from("sessions").insert({
    client_id: clientId,
    contact_id: contactId,
    instance_name: instanceName,
    agent_id: defaultAgentId,
    bot_status: 'bot_active',
  }).select(sessionSelect).single();

  if (error) {
    if (error.code === "23505") {
      const { data: retry } = await supabase
        .from("sessions")
        .select(sessionSelect)
        .eq("client_id", clientId)
        .eq("contact_id", contactId)
        .eq("instance_name", instanceName)
        .maybeSingle();
      return retry;
    }
    throw error;
  }
  return newSession;
}

// ============================================================
// MAIN WEBHOOK HANDLER
// ============================================================

export async function POST(req: NextRequest) {
  console.log("\n>>> 🔌 WEBHOOK RECEBIDO:", new Date().toISOString());

  // Lê o body com limite rígido de bytes ANTES de JSON.parse (evita DoS pre-auth).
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
      const rawText = await req.text();
      const rawBuf = Buffer.from(rawText, "utf8");
      if (rawBuf.byteLength > maxBytes) {
        return { ok: false as const, status: 413 as const, error: "Payload muito grande" };
      }
      return { ok: true as const, rawBuf, rawText };
    } catch {
      return { ok: false as const, status: 400 as const, error: "Body inválido" };
    }
  })();
  if (!bodyRead.ok) {
    return NextResponse.json({ success: false, error: bodyRead.error }, { status: bodyRead.status });
  }
  const rawBody = bodyRead.rawText;

  let body;
  try {
    body = JSON.parse(rawBody);
  } catch {
    return NextResponse.json({ ok: false, error: "JSON inválido" }, { status: 400 });
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return NextResponse.json({ ok: false, error: "JSON inválido" }, { status: 400 });
  }

  try {

    // ============================================================
    // VALIDAÇÃO DE ORIGEM — per-instância (STRICT por padrão) ANTES de rotear eventos
    // ============================================================
    const instanceName = String(body.instance || body.instance_name || "");
    if (!instanceName) {
      return NextResponse.json({ success: false, error: "Instância ausente" }, { status: 400 });
    }

    let clientId: string | null = null;
    let inboundMode: InboundMode | undefined = undefined;
    try {
      let connRes = await supabase
        .from("channel_connections")
        .select("client_id, provider_config, inbound_mode")
        .eq("instance_name", instanceName)
        .maybeSingle();
      if (
        connRes.error &&
        /inbound_mode|42703|PGRST204|does not exist|schema cache/i.test(
          String((connRes.error as { message?: unknown; code?: unknown }).message || (connRes.error as { code?: unknown }).code || ""),
        )
      ) {
        connRes = await supabase
          .from("channel_connections")
          .select("client_id, provider_config")
          .eq("instance_name", instanceName)
          .maybeSingle();
      }
      const { data: conn, error: connError } = connRes;
      if (connError || !conn?.client_id) throw connError || new Error("connection_not_found");
      clientId = conn.client_id;
      const rawInboundMode = (conn as { inbound_mode?: unknown }).inbound_mode;
      if (rawInboundMode !== undefined) {
        inboundMode = normalizeInboundMode(rawInboundMode);
      }
      const cfg = (conn.provider_config || {}) as Record<string, unknown>;
      const expected = typeof cfg.webhook_secret === "string" ? cfg.webhook_secret : undefined;
      const strict = cfg.webhook_strict !== false;
      const got = req.headers.get("x-webhook-secret") || req.headers.get("x-internal-secret");
      if (!expected && strict) {
        return NextResponse.json({ success: false, error: "Webhook secret não configurado" }, { status: 401 });
      }
      if (expected && !webhookSecurity.safeSecretEqual(got, expected)) {
        const reason = got ? "header_mismatch" : "header_absent";
        await supabase.from("webhook_logs").insert({
          client_id: clientId,
          instance_name: instanceName,
          event: strict ? "WEBHOOK_SECRET_REJECTED" : "WEBHOOK_SECRET_MISMATCH",
          payload: { reason, strict },
          created_at: new Date().toISOString(),
        }).then(() => { }, () => { });
        if (strict) {
          return NextResponse.json({ success: false, error: "Não autorizado" }, { status: 401 });
        }
      }
      if (!expected && webhookSecurity.shouldLogOnce("no-secret", instanceName)) {
        console.warn(`>>> webhook sem secret em ${instanceName} (strict=false)`);
      }
    } catch {
      return NextResponse.json({ success: false, error: "Instância não cadastrada" }, { status: 401 });
    }
    if (!clientId) {
      return NextResponse.json({ success: false, error: "Instância não cadastrada" }, { status: 401 });
    }

    const eventName = body.event || body.type || "unknown";
    const overrideAgentId = req.nextUrl.searchParams.get("agentId");

    console.log(">>> [Evolution API v2] Evento:", eventName, "| Instância:", instanceName);

    // Log resumido p/ debug — payload bruto contém mídia em base64 (MBs por
    // evento). Sanitizado + fire-and-forget: nunca bloqueia o webhook.
    // Para messages.upsert, só grava APÓS passar pela blindagem de modo pessoal
    // para nunca persistir PII de contatos pessoais bloqueados.
    const logRawWebhookEvent = () => {
      supabase.from("webhook_logs").insert({
        client_id: clientId,
        instance_name: instanceName,
        event: eventName,
        payload: { level: "raw", event: eventName, instance: instanceName, raw: sanitizeLogPayload(body) },
        created_at: new Date().toISOString()
      }).then(({ error }) => {
        if (error) {
          console.error("❌ Log error:", error.message);
        } else {
          import("@/lib/realtime-hub")
            .then((m) =>
              m.publishTenantRealtimeEvent?.(clientId!, "webhook_logs", "INSERT", {
                instance_name: instanceName,
                event: eventName,
              }),
            )
            .catch(() => {});
        }
      });
    };

    const isUpsertEvent = eventName === "messages.upsert" || eventName === "MESSAGES_UPSERT";
    const isConnectionUpdateEvent =
      eventName === "connection.update" || eventName === "CONNECTION_UPDATE";
    if (isConnectionUpdateEvent) {
      logRawWebhookEvent();
    }

    // ============================================================
    // EVENTO: messages.upsert
    // ============================================================
    if (isUpsertEvent) {
      const data = body.data || body;
      const message = data.message || {};
      const finalId = data.key?.id || body.key?.id;
      const rawRemoteJid = data.key?.remoteJid || body.key?.remoteJid;
      const fromMe = data.key?.fromMe ?? body.key?.fromMe ?? false;
      const pushName = data.pushName || body.pushName;
      const text = extractText(message);
      const msgType = extractMessageType(message);
      const mimetype = extractMimetype(message);
      const fileName = extractFileName(message);
      const fileSize = extractFileSize(message);
      const { quotedId, quotedText } = extractQuoted(message);

      console.log(">>> MESSAGE PARSED ->", { id: finalId, jid: maskJid(rawRemoteJid), text: truncForLog(text, 40), fromMe, type: msgType });

      if (!finalId || !rawRemoteJid) {
        console.warn(">>> [Webhook] Ignorando evento sem finalId ou remoteJid");
        return NextResponse.json({ success: false, error: "Missing message_id or remote_jid" });
      }

      const processingKey = `${clientId}:${finalId}`;
      console.log(`>>> [Webhook] Processando mensagem id: ${finalId} de: ${maskJid(rawRemoteJid)}`);

      // Ignorar placeholderMessage do Baileys/Evolution (mensagem de controle pendente)
      const unwrappedForPlaceholder = unwrapMessage(message);
      if (message.placeholderMessage || unwrappedForPlaceholder.placeholderMessage) {
        console.log(">>> [Webhook] Ignorando placeholderMessage:", finalId);
        return NextResponse.json({ success: true, ignored: true, reason: "placeholder_message" });
      }

      // Ignorar mensagens de status broadcast (e confirmar postagem C1 quando fromMe=true)
      if (rawRemoteJid === "status@broadcast") {
        if (fromMe && clientId && instanceName) {
          const tsIso = resolveWebhookTimestampIso(data, body);
          await confirmStatusPostedFromWebhook(clientId, instanceName, tsIso).catch(() => null);
        }
        return NextResponse.json({ success: true, ignored: true, reason: "status_broadcast" });
      }

      // === Interceptador de Aquecimento de Chips e Grupos (Warmup Firewall) ===
      // 1. Mensagens de grupos (@g.us): NUNCA poluem o CRM / leads / SDR.
      // Se for grupo de aquecimento registrado, processa leitura e reação heurística zero-token.
      if (rawRemoteJid && rawRemoteJid.includes("@g.us")) {
        try {
          const warmupGroupRes = await processIncomingGroupMessage({
            clientId,
            instanceName,
            groupJid: rawRemoteJid,
            messageId: finalId,
            messageText: text,
            participant: data.key?.participant || body.key?.participant,
            fromMe,
          });

          if (warmupGroupRes.handled) {
            console.log(`[WARMUP] 🛑 Grupo de aquecimento (${rawRemoteJid}) interceptado [${warmupGroupRes.action}] -> CRM/SDR blindados.`);
            return NextResponse.json({
              success: true,
              ignored: true,
              reason: "warmup_group_traffic",
              action: warmupGroupRes.action,
            });
          }
        } catch (err) {
          console.error("[WARMUP] Erro no processamento de grupo:", err);
        }

        // Se for outro grupo qualquer do WhatsApp (não registrado na tabela de aquecimento):
        // Agenda apenas leitura passiva humana (se o chip estiver em aquecimento ativo) e
        // ignora CRM e SDR para nunca gerar contatos/leads falsos a partir de grupos públicos.
        processPassiveOrganicGroupMessage({
          clientId,
          instanceName,
          groupJid: rawRemoteJid,
          messageId: finalId,
          fromMe,
        }).catch(() => { });

        return NextResponse.json({
          success: true,
          ignored: true,
          reason: "group_message_non_crm",
        });
      }

      if (isNonPersonalDirectJid(rawRemoteJid)) {
        return NextResponse.json({ ok: true, ignored: true, reason: "non_direct_jid" });
      }

      // 2. Mensagens 1x1 trocadas entre chips do mesmo tenant durante o aquecimento
      // (tanto recebidas quanto enviadas via fromMe=true, textos, áudios, vCards ou reações):
      // NÃO devem abrir sessões no CRM, poluir o chat nem acionar o agente de IA.
      const remoteJidAlt = data.key?.remoteJidAlt || body.key?.remoteJidAlt || data.key?.senderPn || body.key?.senderPn || null;
      const rawAltWhatsappJid = resolveAlternateWhatsappJid(rawRemoteJid, remoteJidAlt, null);
      if (rawRemoteJid) {
        const warmupCheck = await detectWarmupPeerTraffic({
          clientId,
          instanceName,
          messageId: finalId,
          remoteJid: rawRemoteJid,
          remoteJidAlt,
        });

        if (warmupCheck.blocked) {
          console.log(
            `[WARMUP] 🛑 Mensagem 1x1 de aquecimento interceptada (${warmupCheck.reason}${warmupCheck.peerInstance ? ` · peer=${warmupCheck.peerInstance}` : ""}) -> CRM/SDR blindados.`
          );
          supabase
            .from("whatsapp_warmup_configs")
            .update({ last_activity_at: new Date().toISOString() })
            .eq("instance_name", instanceName)
            .eq("client_id", clientId)
            .then(() => { }, () => { });

          return NextResponse.json({
            success: true,
            ignored: true,
            reason: warmupCheck.reason || "warmup_peer_traffic",
            peer_instance: warmupCheck.peerInstance || null,
          });
        }
      }

      // 2a. Blindagem de Modo Número Pessoal / Blacklist Pessoal (fromMe=false E fromMe=true)
      // Executado ANTES de gravar webhook_logs, mídia, contacts, sessions, chats_dashboard, messages, auto-pausa ou IA.
      const access = await evaluateInboundAccess({
        clientId,
        instanceName,
        inboundMode,
        remoteJid: rawRemoteJid,
        alternateJid: rawAltWhatsappJid,
        fromMe: Boolean(fromMe),
      });
      if (!access.allowed) {
        return NextResponse.json({ ok: true, ignored: true, reason: access.reason });
      }

      if (rawRemoteJid) {
        // 2b. Escudo de Aquecimento Externo (MMZap receive_only / hybrid_quarantine):
        // Bloqueia mensagens de desconhecidos do aquecimento externo antes de criar contato/sessão ou acionar IA,
        // preservando 100% dos leads reais do CRM/campanha e nunca enviando resposta automática de volta.
        try {
          const extShield = await checkExternalWarmupInbound({
            clientId,
            instanceName,
            remoteJid: rawRemoteJid,
            remoteJidAlt,
            senderName: pushName,
            messageId: finalId,
            messageText: text,
            fromMe,
          });
          if (extShield.blocked) {
            console.log(
              `[WARMUP] 🛡️ Escudo Externo (${extShield.mode}) interceptou ${extShield.classification} -> CRM/SDR blindados.`
            );
            return NextResponse.json({
              success: true,
              ignored: true,
              reason: extShield.reason || "external_warmup_shield",
              classification: extShield.classification,
            });
          }
        } catch (extErr) {
          console.error("[WARMUP] Erro no Escudo Externo (fail-open):", extErr);
        }
      }

      // Mensagem autorizada → grava log sanitizado e canonicaliza JID efetivo (@lid -> @s.whatsapp.net)
      logRawWebhookEvent();
      const remoteJid =
        access.effectiveJid && access.effectiveJid !== rawRemoteJid
          ? access.effectiveJid
          : rawRemoteJid;
      const altWhatsappJid =
        access.effectiveJid && access.effectiveJid !== rawRemoteJid
          ? access.effectiveJid
          : rawAltWhatsappJid;

      // === In-Memory Concurrency Set Guard ===
      if (!(globalThis as any).__processedMessageIds) {
        (globalThis as any).__processedMessageIds = new Set<string>();
      }
      if ((globalThis as any).__processedMessageIds.has(processingKey)) {
        console.log(`>>> [Webhook] Concurrency guard: message ${finalId} already processing. Ignoring.`);
        return NextResponse.json({ success: true, message: "Já processando (concorrência bloqueada)" });
      }
      (globalThis as any).__processedMessageIds.add(processingKey);

      try {
        // === Find or Create Contact & Session ===
        // Se falhar, NÃO aborta mais — a msg ainda vai pra chats_dashboard (que é o que
        // a UI /chat lê). A tabela V2 messages depende de session, mas é secundária.
        let contactId: string | null = null;
        let session: any = null;
        try {
          // Em mensagens fromMe (saíram do nosso número), `pushName` é o nome
          // do REMETENTE (nós) — não do contato. Passar isso renomearia o
          // contato errado. Por isso só usamos pushName de mensagens recebidas.
          contactId = await findOrCreateContact(remoteJid, fromMe ? undefined : pushName, clientId, altWhatsappJid);
          if (contactId) {
            session = await findOrCreateSession(contactId, instanceName, remoteJid, clientId);
          }
          // Auto-cura do nome do lead no CRM: muitos leads entram sem nome de
          // empresa (disparo por lista de números, lead que chamou no chat, etc) e
          // ficam identificáveis só pelo telefone. Quando a pessoa interage e o
          // WhatsApp informa o push_name, preenchemos o nome_negocio do lead SE
          // estiver vazio/placeholder — sem sobrescrever nomes reais (scraper).
          if (!fromMe && pushName) {
            await healLeadNameFromPushName(remoteJid, pushName, clientId);
            if (altWhatsappJid) await healLeadNameFromPushName(altWhatsappJid, pushName, clientId);
          }
          // Buscar foto de perfil (fire-and-forget — não bloqueia a mensagem).
          if (!fromMe && instanceName) {
            refreshProfilePicIfStale(altWhatsappJid || remoteJid, instanceName, clientId).catch(() => { });
          }
        } catch (sessErr: any) {
          console.error(">>> [Webhook] ⚠ Falha ao criar contact/session (não-fatal):", sessErr?.message);
          await supabase.from("webhook_logs").insert({
            client_id: clientId,
            instance_name: instanceName,
            event: "WEBHOOK_SESSION_FAIL",
            payload: { remote_jid: maskJid(remoteJid), error: sessErr?.message, fromMe },
            created_at: new Date().toISOString(),
          }).then(() => { }, () => { });
        }

        // Verifica se grupos estão desativados para este agente/cliente — se sim,
        // skipa transcrição de áudio e disparo da IA (mensagem ainda é salva).
        const groupDisabled = await shouldSkipGroupActions(remoteJid, session?.agent_id, clientId);

        const { method: transcriptionMethod, models: orModels } = await resolveTranscriptionConfig(
          session?.agent_id,
          clientId
        );

        // Determinar sender. Pra mensagens fromMe (saíram do nosso número):
        const isMediaMessage = ["image", "audio", "video", "document"].includes(msgType);
        let sender: 'customer' | 'ai' | 'human' | 'system' = 'customer';
        if (fromMe) {
          if (
            isAiSend(finalId) ||
            isPendingAutomatedSend(instanceName, remoteJid, text) ||
            (rawRemoteJid !== remoteJid && isPendingAutomatedSend(instanceName, rawRemoteJid, text)) ||
            (isMediaMessage &&
              (isPendingAutomatedMedia(instanceName, remoteJid) ||
                (rawRemoteJid !== remoteJid && isPendingAutomatedMedia(instanceName, rawRemoteJid))))
          ) {
            sender = 'ai';
          } else if (isManualSend(finalId)) {
            sender = 'human';
            console.log(">>> [Webhook] fromMe=true — envio MANUAL do painel:", finalId);
          } else {
            sender = 'human';
            console.log(">>> [Webhook] fromMe=true — envio pelo CELULAR (número conectado):", finalId);
          }
        }

        // === ANTI-DUPLICAÇÃO REFORÇADA ===
        // Verifica em AMBAS tabelas (messages + chats_dashboard)
        const [{ data: existingV2 }, { data: existingLegacy }] = await Promise.all([
          supabase.from("messages").select("id").eq("message_id", finalId).eq("client_id", clientId).maybeSingle(),
          supabase.from("chats_dashboard").select("id").eq("message_id", finalId).eq("client_id", clientId).maybeSingle(),
        ]);

        if (existingV2 || existingLegacy) {
          console.log(">>> [Webhook] MESSAGE JÁ EXISTE (duplicata ignorada):", finalId);
          return NextResponse.json({ success: true, message: "Já processada (duplicata)" });
        }

        console.log(`>>> [Webhook] Inserindo nova mensagem no banco: ${finalId}`);

        // === Upload de mídia (Evolution v2) ===
        // Caminhos possíveis onde o base64 pode vir:
        //   - data.base64 (raiz, quando webhookBase64=true na Evolution)
        //   - message.base64 (às vezes em webhooks customizados)
        //   - message.{image|audio|video|document|sticker}Message.base64 (v2 padrão)
        // Fallback: se NÃO veio inline, a Evolution tem endpoint pra buscar depois pelo id:
        //   POST /chat/getBase64FromMediaMessage/{instance}
        // O uploadMediaBase64 faz upload pro Storage "whatsapp_media" e devolve a URL pública.
        // Usa a mensagem desempacotada — ephemeral/viewOnce escondiam a mídia
        const unwrapped = unwrapMessage(message);
        const mediaMsg =
          unwrapped.imageMessage || unwrapped.audioMessage || unwrapped.pttMessage ||
          unwrapped.videoMessage || unwrapped.ptvMessage ||
          unwrapped.documentMessage || unwrapped.stickerMessage;
        const hasMedia = !!mediaMsg || ['image', 'audio', 'video', 'document', 'sticker'].includes(msgType);

        let base64Media: string | null =
          data.base64 || message.base64 || unwrapped.base64 ||
          mediaMsg?.base64 || null;

        const effMimetype = mimetype || mediaMsg?.mimetype || (msgType === "audio" ? "audio/ogg" : msgType === "image" ? "image/jpeg" : "application/octet-stream");

        // SaaS cost & status guard: evita gasto com transcrição/visão/IA em contas desativadas ou acima da cota.
        const clientActive = await isClientActiveCached(clientId);
        const adminTenant = clientActive ? await isClientAdminCached(clientId) : false;
        const aiQuotaResult = !clientActive
          ? { allowed: false, reason: "Conta desativada" }
          : adminTenant
            ? { allowed: true }
            : await guardTenantAiQuota(clientId, false);
        const aiQuotaAllowed = aiQuotaResult.allowed;

        // === TRANSCRIÇÃO INLINE (antes do insert) ===
        // after() é no-op em standalone (confirmado no código linha ~1378).
        // IIFE fire-and-forget morre quando o handler retorna.
        // Única forma garantida: rodar a transcrição ANTES de salvar a mensagem.
        // Evolution aceita até 30s — whisper small leva ~15s.
        let enrichedContent: string | null = null;
        // Provider da transcrição (UI only — badge no chat; nunca vai pro agente).
        let transcribeProvider = "none";

        if (hasMedia && msgType === "audio" && sender !== "ai" && !groupDisabled && transcriptionMethod !== "disabled" && clientActive && aiQuotaAllowed) {
          // Resolve base64 (inline ou via Evolution API — inclusive para áudios enviados pelo operador/fromMe)
          if (!base64Media && finalId) {
            console.log("[Media] Sem base64 inline — buscando via getBase64FromMedia...");
            try {
              const got = await evolution.getBase64FromMedia(finalId, instanceName, rawRemoteJid, fromMe);
              base64Media = got?.base64 || got?.data?.base64 || got?.message?.base64 || null;
              if (!base64Media && fromMe) {
                // Em áudios enviados pelo celular, a Evolution API às vezes precisa de alguns milissegundos pra indexar no store
                await new Promise((r) => setTimeout(r, 800));
                const retryGot = await evolution.getBase64FromMedia(finalId, instanceName, rawRemoteJid, fromMe);
                base64Media = retryGot?.base64 || retryGot?.data?.base64 || retryGot?.message?.base64 || null;
              }
              if (!base64Media && typeof got === "object") {
                console.log("[Media] getBase64FromMedia resposta keys:", Object.keys(got));
              }
            } catch (fetchErr: any) {
              console.warn("[Media] getBase64FromMedia falhou:", fetchErr?.message);
            }
          }

          if (base64Media) {
            console.log("[Media] base64 OK, length:", base64Media.length);
            let transcript: string | null = null;

            // Cadeia única: whisper → openrouter (grátis primeiro) → gemini
            // (ordem definida em shared-helpers.transcribeAudioDetailed).
            try {
              const { transcribeAudioDetailed } = await import("@/app/api/webhooks/shared-helpers");
              const det = await transcribeAudioDetailed(base64Media, effMimetype, finalId, transcriptionMethod, { models: orModels, clientId });
              if (det) {
                transcript = det.text;
                transcribeProvider = det.provider;
              }
            } catch (tErr: any) {
              console.warn("[Media] Pipeline de transcrição falhou:", tErr?.message);
            }

            if (transcript) {
              enrichedContent = `🎤 ${transcript}`;
              console.log(`[Media] Transcrição (${transcribeProvider}):`, transcript.slice(0, 80));
            } else {
              enrichedContent = fromMe
                ? "[🎤 Áudio enviado]"
                : "[🎤 O cliente enviou um áudio que não consegui transcrever]";
              console.warn("[Media] Transcrição falhou — nenhum provedor (whisper/openrouter/gemini) funcionou.");
              // Log detalhado pra diagnóstico no banco
              try {
                let whisperDiag: any = "n/a";
                try {
                  const { isWhisperInstalled, getWhisperStatus } = await import("@/lib/whisper-manager");
                  const fs = await import("fs");
                  const path = await import("path");
                  const dir = process.env.WHISPER_DIR || path.join(process.cwd(), ".whisper");
                  const binPathFile = path.join(/*turbopackIgnore: true*/ dir, "bin-path.txt");
                  const binPath = fs.existsSync(/*turbopackIgnore: true*/ binPathFile) ? fs.readFileSync(binPathFile, "utf8").trim() : "(missing)";
                  const modelFile = path.join(/*turbopackIgnore: true*/ dir, process.env.WHISPER_MODEL || "ggml-base.bin");
                  whisperDiag = {
                    installed: isWhisperInstalled(),
                    status: await getWhisperStatus(),
                    binPath,
                    binExists: fs.existsSync(/*turbopackIgnore: true*/ binPath),
                    modelExpected: modelFile,
                    modelExists: fs.existsSync(/*turbopackIgnore: true*/ modelFile),
                    whisperDirExists: fs.existsSync(/*turbopackIgnore: true*/ dir),
                    cwd: process.cwd(),
                  };
                } catch (de: any) { whisperDiag = "diag-error: " + de?.message; }

                await supabase.from("webhook_logs").insert({
                  client_id: clientId,
                  instance_name: instanceName,
                  event: "TRANSCRIPTION_FAIL",
                  payload: {
                    message_id: finalId,
                    transcription_method: transcriptionMethod,
                    base64_length: base64Media?.length || 0,
                    mimetype: effMimetype,
                    whisper_diag: whisperDiag,
                  },
                });
              } catch { }
            }
          } else {
            console.warn("[Media] Nenhum base64 — ative webhookBase64 na instância Evolution.");
            enrichedContent = fromMe
              ? "[🎤 Áudio enviado]"
              : "[🎤 Áudio recebido — base64 indisponível]";
          }
        } else if (hasMedia && msgType === "audio" && groupDisabled) {
          console.log(`[Media] Áudio em grupo ${remoteJid} — transcrição ignorada (grupos desativados)`);
          enrichedContent = fromMe ? "[🎤 Áudio enviado]" : "[🎤 Áudio recebido]";
        }

        // === UPLOAD + DESCRICAO DE IMAGEM/DOCUMENTO/VÍDEO (INLINE) ===
        // FIX crítico: isto rodava dentro de after(), que é NO-OP em deploy
        // standalone (comentário ~922 confirma) — imagem ficava "[📷 Imagem]"
        // eterna sem preview nem descrição, IA respondia cega, e vídeo NUNCA
        // tinha upload. Agora é inline, igual áudio/GO/Cloud.
        let mediaUrlInline: string | null = null;
        if (
          hasMedia &&
          !base64Media &&
          !fromMe &&
          finalId &&
          (msgType === "image" || msgType === "document") &&
          !groupDisabled &&
          clientActive &&
          aiQuotaAllowed
        ) {
          try {
            const got = await evolution.getBase64FromMedia(finalId, instanceName, rawRemoteJid, fromMe);
            base64Media = got?.base64 || got?.data?.base64 || got?.message?.base64 || null;
          } catch (fetchErr: unknown) {
            console.warn(
              "[Media] getBase64FromMedia (imagem/doc) falhou:",
              fetchErr instanceof Error ? fetchErr.message : String(fetchErr),
            );
          }
        }
        if (hasMedia && base64Media && !fromMe && (msgType === "image" || msgType === "document" || msgType === "video")) {
          try {
            mediaUrlInline = await uploadMediaBase64(base64Media, remoteJid, effMimetype, clientId);
            if (!groupDisabled && clientActive && aiQuotaAllowed) {
              if (msgType === "image") {
                const desc = await describeImage(base64Media, effMimetype, clientId);
                if (desc) enrichedContent = `📷 ${desc}`;
              } else if (msgType === "document") {
                const fileName = extractFileName(message);
                const desc = await describeDocument(base64Media, effMimetype, fileName, clientId);
                if (desc) enrichedContent = `📄 ${fileName ? `[${fileName}] ` : ""}${desc}`;
              }
            }
            // vídeo: só upload (não há descrição de vídeo)
          } catch (e: any) {
            console.error("[Media] Pipeline imagem/doc/vídeo falhou:", e?.message);
          }
        }

        // === 1. SALVA PRIMEIRO NO chats_dashboard ===
        // Se áudio foi transcrito, o conteúdo JÁ vem com a transcrição.
        const initialContent =
          enrichedContent ||
          text ||
          (hasMedia ? mediaPlaceholder(msgType) : null) ||
          (msgType && msgType !== "text" ? mediaPlaceholder(msgType) : null);

        let mediaUrl: string | null = mediaUrlInline;
        if (!mediaUrl && hasMedia && base64Media && msgType === "audio") {
          try {
            mediaUrl = await uploadMediaBase64(base64Media, remoteJid, effMimetype, clientId);
          } catch { }
        }

        const { encodeTranscriptionMime } = await import("@/lib/transcription-label");
        const finalMime = msgType === "audio" && transcribeProvider !== "none"
          ? encodeTranscriptionMime(effMimetype, transcribeProvider)
          : effMimetype;

        const basePayload: Record<string, any> = {
          client_id: clientId,
          instance_name: instanceName,
          message_id: finalId,
          remote_jid: remoteJid,
          sender_type: sender === 'ai' ? 'ai' : sender,
          content: initialContent,
          status_envio: fromMe ? "sent" : "received",
          ...(finalMime ? { mimetype: finalMime } : {}),
          ...(msgType && msgType !== "text" ? { media_type: msgType } : {}),
          created_at: new Date().toISOString(),
        };

        const dashInsQuery = supabase.from("chats_dashboard").insert(basePayload);
        const dashInsRes =
          typeof (dashInsQuery as { select?: unknown }).select === "function"
            ? await dashInsQuery.select("id").single()
            : await dashInsQuery;
        let dashErr = dashInsRes.error as { code?: string; message?: string } | null;
        let insertedDashId: unknown = (dashInsRes.data as { id?: unknown } | null)?.id ?? null;

        // Se falhou por coluna faltando (PGRST204), tenta ainda mais minimal
        if (dashErr?.code === "PGRST204") {
          console.warn(">>> [Webhook] chats_dashboard rejeitou coluna — tentando payload mínimo:", dashErr.message);
          const minimal = {
            client_id: clientId,
            remote_jid: remoteJid,
            message_id: finalId,
            sender_type: sender === 'ai' ? 'ai' : sender,
            content: text,
            instance_name: instanceName,
            created_at: new Date().toISOString(),
          };
          const retryQuery = supabase.from("chats_dashboard").insert(minimal);
          const retry =
            typeof (retryQuery as { select?: unknown }).select === "function"
              ? await retryQuery.select("id").single()
              : await retryQuery;
          dashErr = retry.error as { code?: string; message?: string } | null;
          insertedDashId = (retry.data as { id?: unknown } | null)?.id ?? insertedDashId;
        }

        if (dashErr) {
          if ((dashErr as any).code === "23505") {
            console.log(">>> [Webhook] chats_dashboard duplicata (msg já salva, abortando fluxo concorrente):", finalId);
            // Se o webhook transcreveu o áudio (ex.: enviado pelo painel via /api/send-message),
            // garante que o conteúdo transcrito e o mimetype com provider sejam persistidos.
            if (enrichedContent && enrichedContent.startsWith("🎤")) {
              const enrichUpd: Record<string, any> = { content: enrichedContent };
              if (finalMime) enrichUpd.mimetype = finalMime;
              if (mediaUrl) enrichUpd.media_url = mediaUrl;
              supabase.from("chats_dashboard").update(enrichUpd).eq("message_id", finalId).eq("client_id", clientId).then(() => { }, () => { });
              supabase.from("messages").update({ content: enrichedContent, ...(finalMime ? { mimetype: finalMime } : {}) }).eq("message_id", finalId).eq("client_id", clientId).then(() => { }, () => { });
            }
            // Mesmo sendo duplicata, atualiza last_message_at na session — antes
            // esse return early pulava o update em mensagens fromMe vindas do
            // painel (/api/send-message já inseriu a dash mas não bumpa sessions).
            // Resultado: card da conversa não atualizava "última mensagem" nem
            // ordem na lista até um re-fetch manual.
            if (session?.id) {
              const bumpPayload: any = { last_message_at: new Date().toISOString() };
              if (!fromMe) bumpPayload.unread_count = (session as any).unread_count ? (session as any).unread_count + 1 : 1;
              supabase.from("sessions").update(bumpPayload).eq("id", session.id).eq("client_id", clientId).then(() => { }, () => { });
            }
            return NextResponse.json({ success: true, message: "Já processada (duplicata concorrente 23505)" });
          } else {
            console.error(">>> [Webhook] ❌ FALHA chats_dashboard:", dashErr.message, "| Details:", JSON.stringify(dashErr));
            await supabase.from("webhook_logs").insert({
              instance_name: instanceName,
              client_id: clientId,
              event: "WEBHOOK_DASH_INSERT_FAIL",
              payload: { remote_jid: maskJid(remoteJid), sender, message_id: finalId, error: dashErr.message, code: (dashErr as any).code, details: dashErr },
              created_at: new Date().toISOString(),
            }).then(() => { }, () => { });
          }
        } else {
          console.log(">>> [Webhook] chats_dashboard OK:", finalId, "| sender_type:", sender === 'ai' ? 'ai' : sender);

          // Best-effort: se a tabela tem as colunas de mídia, preenche via UPDATE separado.
          // Se não tiver, falha silenciosa (não afeta a exibição no chat).
          if (mediaUrl || msgType !== 'text' || quotedId) {
            const extras: Record<string, any> = {};
            if (mediaUrl) extras.media_url = mediaUrl;
            if (finalMime) extras.mimetype = finalMime;
            if (['image', 'audio', 'video', 'document'].includes(msgType)) extras.media_type = msgType;
            if (msgType !== 'text') extras.message_type = msgType + 'Message';
            if (quotedId) extras.quoted_id = quotedId;
            if (quotedText) extras.quoted_text = quotedText;
            supabase.from("chats_dashboard").update(extras).eq("message_id", finalId).eq("client_id", clientId).then(() => { }, () => { });
          }
        }

        // === 2. SALVA no messages (V2) — só se tiver session. NÃO bloqueia. ===
        if (session?.id) {
          const { error: insertError } = await supabase.from("messages").insert({
            client_id: clientId,
            session_id: session.id,
            message_id: finalId,
            sender,
            content: enrichedContent || text || null,
            media_category: msgType as any,
            media_url: mediaUrl,
            mimetype: finalMime,
            file_name: fileName,
            file_size: fileSize,
            quoted_msg_id: quotedId,
            quoted_text: quotedText,
            delivery_status: fromMe ? "sent" : "pending",
            created_at: new Date().toISOString(),
          });

          if (insertError) {
            if (insertError.code === "23505") {
              console.log(">>> [Webhook] messages duplicata (msg já salva, abortando fluxo concorrente):", finalId);
              return NextResponse.json({ success: true, message: "Já processada (duplicata concorrente messages 23505)" });
            } else {
              console.error(">>> [Webhook] ⚠ messages insert falhou (não-fatal):", insertError.message);
              await supabase.from("webhook_logs").insert({
                instance_name: instanceName,
                client_id: clientId,
                event: "WEBHOOK_V2_INSERT_FAIL",
                payload: { remote_jid: maskJid(remoteJid), sender, message_id: finalId, error: insertError.message, code: insertError.code },
                created_at: new Date().toISOString(),
              }).then(() => { }, () => { });
            }
          }
        } else {
          console.warn(">>> [Webhook] Sem session — V2 messages pulado (chats_dashboard já tem a msg).");
        }

        console.log(">>> MESSAGE SALVA:", finalId, "| sender:", sender);

        import("@/lib/realtime-hub")
          .then((m) => {
            m.publishTenantRealtimeEvent?.(clientId!, "chats_dashboard", "INSERT", {
              ...(insertedDashId != null ? { id: insertedDashId } : {}),
              client_id: clientId,
              instance_name: instanceName,
              message_id: finalId,
              remote_jid: remoteJid,
              sender_type: sender === "ai" ? "ai" : sender,
              content: initialContent,
              status_envio: fromMe ? "sent" : "received",
              media_type: msgType && msgType !== "text" ? msgType : null,
              media_url: mediaUrl ?? null,
              mimetype: finalMime ?? null,
              created_at: basePayload.created_at,
            });
          })
          .catch(() => {});

        // === 3. Atualizar session: last_message_at + unread_count ===
        if (session?.id) {
          const updatePayload: Record<string, unknown> = { last_message_at: new Date().toISOString() };
          if (!fromMe) {
            const prevUnread = (session as { unread_count?: number }).unread_count;
            updatePayload.unread_count = prevUnread ? prevUnread + 1 : 1;
          }
          supabase.from("sessions").update(updatePayload).eq("id", session.id).eq("client_id", clientId).then(() => {
            import("@/lib/realtime-hub")
              .then((m) => {
                m.publishTenantRealtimeEvent?.(clientId!, "sessions", "UPDATE", {
                  id: session.id,
                  instance_name: instanceName,
                  _signal_only: true,
                });
              })
              .catch(() => {});
          }, () => { });
        }

        // === Auto-pausa da IA quando um HUMANO assume a conversa ===
        // Vale pro envio pelo painel E pelo CELULAR (número conectado). Evita
        // IA + humano respondendo o cliente juntos. A mensagem do humano JÁ
        // foi salva acima → a IA mantém o contexto e, ao voltar, sabe tudo o
        // que foi conversado. Configurável (ligar/desligar, minutos, modo).
        if (fromMe && sender === "human" && session?.id) {
          try {
            // Salvaguarda anti-eco: se há uma mensagem IDÊNTICA (ou mídia recente) da IA nos
            // últimos 30s pra esse contato, isto é só o echo da própria IA
            // (caso raro do id não bater no registro) — NÃO pausa a si mesma.
            let isEchoOfAi = false;
            const recentSinceIso = new Date(Date.now() - 30_000).toISOString();
            if (text) {
              const { data: recentAi } = await supabase
                .from("chats_dashboard")
                .select("id")
                .eq("client_id", clientId)
                .eq("remote_jid", remoteJid)
                .eq("sender_type", "ai")
                .eq("content", text)
                .gte("created_at", recentSinceIso)
                .limit(1);
              isEchoOfAi = !!(recentAi && recentAi.length > 0);
            } else if (hasMedia && ["image", "video", "audio", "document"].includes(msgType)) {
              const { data: recentAiMedia } = await supabase
                .from("chats_dashboard")
                .select("id")
                .eq("client_id", clientId)
                .eq("remote_jid", remoteJid)
                .eq("sender_type", "ai")
                .eq("media_type", msgType)
                .gte("created_at", recentSinceIso)
                .limit(1);
              isEchoOfAi = !!(recentAiMedia && recentAiMedia.length > 0);
            }
            if (!isEchoOfAi) {
              const { applyHumanAutoPause } = await import("@/lib/bot-status");
              const pauseRes = await applyHumanAutoPause(session.id, clientId);
              if (pauseRes.paused) {
                console.log(
                  pauseRes.mode === "manual"
                    ? `[AUTO-PAUSE] IA pausada manualmente (human) — humano respondeu ${maskJid(remoteJid)}`
                    : `[AUTO-PAUSE] IA pausada ${pauseRes.minutes}min (snooze automático) — humano respondeu ${maskJid(remoteJid)}`
                );
              }
              if (!groupDisabled && clientId && remoteJid) {
                const { scheduleRealtimeLeadEvaluation } = await import("@/lib/organizer-realtime");
                scheduleRealtimeLeadEvaluation(clientId, remoteJid);
              }
            }
          } catch (e: any) {
            console.warn("[AUTO-PAUSE] falhou:", e?.message);
          }
        }

        // === Disparar IA (texto OU áudio transcrito; reações de emoji ficam salvas no chat mas NÃO disparam IA) ===
        const agentText = text || enrichedContent;
        let optedOutInTurn = false;
        let externalBotBlocked: { reason: string | null; matchedBrand?: string | null } | null = null;
        if (!fromMe && agentText && remoteJid) {
          const replyVariants = new Set<string>([remoteJid]);
          if (altWhatsappJid) replyVariants.add(altWhatsappJid);
          for (const rawJid of [remoteJid, altWhatsappJid].filter(Boolean) as string[]) {
            if (!rawJid.includes("@g.us") && !rawJid.includes("@lid")) {
              for (const digits of getBrazilPhoneVariants(rawJid)) {
                if (digits.length >= 10) {
                  replyVariants.add(digits);
                  replyVariants.add(`${digits}@s.whatsapp.net`);
                }
              }
            }
          }
          const variantList = Array.from(replyVariants);
          const replyNowIso = new Date().toISOString();

          optedOutInTurn = await handleIncomingOptOutIfDetected({
            clientId,
            remoteJid: altWhatsappJid || remoteJid,
            messageText: agentText,
            sessionId: session?.id || null,
          }).catch(() => false);
          import("@/lib/campaign-worker")
            .then((m) => m.clearZeroReplyBrakeForInstance?.(instanceName))
            .catch(() => { });

          // Trava Anti-Bot Externo: bloqueia bots bancários/operadoras/institucionais (Bradesco/BIA, Itaú,
          // Santander, Nubank, BB, Caixa, Claro, Vivo, TIM, Oi, Correios) e contas verificadas fora do CRM.
          try {
            const verifiedBizName =
              typeof data.verifiedBizName === "string"
                ? data.verifiedBizName
                : typeof body.verifiedBizName === "string"
                  ? body.verifiedBizName
                  : typeof data.verifiedName === "string"
                    ? data.verifiedName
                    : typeof (data.key as Record<string, unknown> | undefined)?.verifiedBizName === "string"
                      ? String((data.key as Record<string, unknown>).verifiedBizName)
                      : null;
            const isVerifiedBusiness = Boolean(
              verifiedBizName ||
                data.isVerified === true ||
                body.isVerified === true ||
                data.businessVerified === true,
            );
            let isRegisteredActiveLead: boolean | undefined = undefined;
            if (isVerifiedBusiness) {
              const { data: activeLeads } = await supabase
                .from("leads_extraidos")
                .select("id, status")
                .eq("client_id", clientId)
                .in("remoteJid", variantList)
                .limit(1);
              const firstLead = Array.isArray(activeLeads) ? (activeLeads[0] as { id?: number; status?: string | null } | undefined) : undefined;
              const leadStatus = String(firstLead?.status || "").toLowerCase();
              isRegisteredActiveLead = Boolean(
                firstLead?.id && !["sem_interesse", "perdido", "descartado", "invalid_number"].includes(leadStatus),
              );
            }
            const botRes = detectExternalInstitutionalBot({
              remoteJid,
              pushName: typeof pushName === "string" ? pushName : null,
              verifiedName: verifiedBizName,
              isVerifiedBusiness,
              isRegisteredActiveLead,
              messageText: agentText,
            });
            if (botRes.isBot) {
              externalBotBlocked = { reason: botRes.reason, matchedBrand: botRes.matchedBrand };
            }
          } catch {
            /* detecção anti-bot fail-open */
          }

          // Cancelamento imediato de follow-ups pendentes (`agent_followups` + `followup_targets`)
          // quando o lead responde de verdade, pede opt-out ou é bot externo institucional,
          // além de feedback Meta-Aware (`recordColdOutcome`) e detecção de opt-out hostil.
          if (msgType !== "reaction") {
            const hostileOptOut = isHostileOptOutText(agentText);
            try {
              if (optedOutInTurn || externalBotBlocked) {
                const cancelReason = optedOutInTurn
                  ? "Lead solicitou opt-out ou recusa."
                  : `Bot externo institucional (${externalBotBlocked?.matchedBrand || externalBotBlocked?.reason || "bloqueado"}).`;
                await cancelPendingFollowupsOnInbound(supabase, clientId, remoteJid, {
                  alternateJid: altWhatsappJid,
                  targetStatus: "skipped",
                  includeFailedTargets: true,
                  reason: cancelReason,
                  updatedAtIso: replyNowIso,
                });
                if (hostileOptOut) {
                  await recordColdOutcome({
                    clientId,
                    instanceName,
                    answered: true,
                    hostileOptOut: true,
                    messageText: agentText,
                    remoteJid: altWhatsappJid || remoteJid,
                  }).catch(() => null);
                }
              } else {
                const [campReplyRes] = await Promise.all([
                  supabase
                    .from("campaign_targets")
                    .update({ status: "replied" })
                    .eq("client_id", clientId)
                    .in("remote_jid", variantList)
                    .in("status", ["sent", "delivered"])
                    .select("id"),
                  cancelPendingFollowupsOnInbound(supabase, clientId, remoteJid, {
                    alternateJid: altWhatsappJid,
                    targetStatus: "responded",
                    reason: "Lead respondeu no WhatsApp.",
                    updatedAtIso: replyNowIso,
                  }),
                ]);
                if (hostileOptOut || (Array.isArray(campReplyRes?.data) && campReplyRes.data.length > 0)) {
                  await recordColdOutcome({
                    clientId,
                    instanceName,
                    answered: true,
                    hostileOptOut,
                    messageText: agentText,
                    remoteJid: altWhatsappJid || remoteJid,
                  }).catch(() => null);
                }
              }
            } catch {
              /* atribuição best-effort para nunca travar o webhook */
            }
          }
        }
        let appointmentReplyHandled = false;
        if (!fromMe && !optedOutInTurn && !externalBotBlocked && msgType !== "reaction" && agentText && !groupDisabled && remoteJid) {
          try {
            const { handleInboundAppointmentReply } = await import("@/lib/appointment-worker");
            const apptReply = await handleInboundAppointmentReply({
              clientId,
              remoteJid,
              alternateJid: altWhatsappJid || null,
              instanceName,
              text: agentText,
              sessionId: session?.id || null,
            });
            if (apptReply.handled) {
              appointmentReplyHandled = true;
              await supabase.from("webhook_logs").insert({
                instance_name: instanceName,
                client_id: clientId,
                event: "APPOINTMENT_REPLY_HANDLED",
                payload: {
                  remote_jid: maskJid(remoteJid),
                  action: apptReply.action || null,
                  appointment_id: apptReply.appointmentId || null,
                },
                created_at: new Date().toISOString(),
              }).then(() => { }, () => { });
            }
          } catch (apptErr: unknown) {
            console.warn(
              "[Webhook] Falha ao processar resposta anti-no-show de agendamento:",
              apptErr instanceof Error ? apptErr.message : String(apptErr),
            );
          }
        }

        if (!fromMe && msgType === "reaction" && session?.id) {
          console.log(`[Webhook] Reação de emoji (${truncForLog(agentText, 24)}) salva no chat sem acionar IA:`, maskJid(remoteJid));
          supabase.from("webhook_logs").insert({
            instance_name: instanceName,
            client_id: clientId,
            event: "AGENT_SKIP_REACTION",
            payload: { remote_jid: maskJid(remoteJid), text: truncForLog(agentText, 40) },
            created_at: new Date().toISOString(),
          }).then(() => { }, () => { });
        } else if (!fromMe && externalBotBlocked) {
          console.log(
            `[Webhook] 🛡️ Bot externo institucional bloqueado (${externalBotBlocked.matchedBrand || externalBotBlocked.reason}) para ${maskJid(remoteJid)} — IA não acionada.`,
          );
          supabase.from("webhook_logs").insert({
            instance_name: instanceName,
            client_id: clientId,
            event: "AGENT_SKIP_EXTERNAL_BOT",
            payload: {
              remote_jid: maskJid(remoteJid),
              reason: externalBotBlocked.reason,
              brand: externalBotBlocked.matchedBrand || null,
            },
            created_at: new Date().toISOString(),
          }).then(() => { }, () => { });
        } else if (!fromMe && optedOutInTurn) {
          supabase.from("webhook_logs").insert({
            instance_name: instanceName,
            client_id: clientId,
            event: "OPT_OUT_BLOCKED_AI",
            payload: { remote_jid: maskJid(remoteJid), session_id: session?.id || null },
            created_at: new Date().toISOString(),
          }).then(() => { }, () => { });
          if (clientId && remoteJid) {
            import("@/lib/organizer-realtime")
              .then((m) => m.scheduleRealtimeLeadEvaluation(clientId, remoteJid))
              .catch(() => { });
          }
        } else if (!fromMe && appointmentReplyHandled) {
          console.log(`[Webhook] Resposta de confirmação/remarcação de agendamento tratada diretamente para ${maskJid(remoteJid)}.`);
        } else if (!fromMe && msgType !== "reaction" && agentText && session?.id && !groupDisabled) {
          if (!clientActive) {
            if (webhookSecurity.shouldLogOnce("inactive", clientId)) {
              supabase.from("webhook_logs").insert({
                instance_name: instanceName,
                client_id: clientId,
                event: "AGENT_SKIP_INACTIVE_TENANT",
                payload: { remote_jid: maskJid(remoteJid), reason: "Conta desativada" },
                created_at: new Date().toISOString(),
              }).then(() => { }, () => { });
            }
          } else if (!aiQuotaAllowed) {
            if (webhookSecurity.shouldLogOnce("quota", clientId)) {
              supabase.from("webhook_logs").insert({
                instance_name: instanceName,
                client_id: clientId,
                event: "AGENT_QUOTA_EXCEEDED",
                payload: {
                  remote_jid: maskJid(remoteJid),
                  reason: aiQuotaResult.reason || "Limite mensal de IA do plano atingido.",
                },
                created_at: new Date().toISOString(),
              }).then(() => { }, () => { });
            }
          } else {
            const effectiveActive = (session as any)._effective_active ?? (session.bot_status === 'bot_active');
            if (effectiveActive) {
              console.log("🤖 DISPARANDO AGENTE DE IA PARA:", maskJid(remoteJid));
              // Verifica precondições críticas ANTES do fetch:
              //  1) Secret interno tem que existir senão /api/agent/process devolve 401 silencioso
              const internalSecretValue = getInternalSecret();
              if (!internalSecretValue) {
                await supabase.from("webhook_logs").insert({
                  instance_name: instanceName,
                  client_id: clientId,
                  event: "AGENT_DISPATCH_NO_SECRET",
                  payload: { hint: "AUTH_SECRET ou SUPABASE_SERVICE_ROLE_KEY vazio no env do container; /api/agent/process vai rejeitar com 401", remote_jid: maskJid(remoteJid) },
                  created_at: new Date().toISOString(),
                }).then(() => { }, () => { });
              }
              // FIX Next 16: NÃO usar fire-and-forget (cancelado quando handler retorna)
              // NEM after() (no-op em alguns setups standalone). Importar o handler
              // do agente DIRETAMENTE e invocar em-processo. Mais rápido, sem rede,
              // sem auth interna, sem cancelamento. Webhook bloqueia ~3-7s mas
              // Evolution aceita até 30s tranquilamente.
              await supabase.from("webhook_logs").insert({
                instance_name: instanceName,
                client_id: clientId,
                event: "AGENT_DISPATCH_SCHEDULED",
                payload: { remote_jid: maskJid(remoteJid), via: "direct-call" },
                created_at: new Date().toISOString(),
              }).then(() => { }, () => { });
              try {
                // Alinhado com /chat sidebar: quando a sessão já define agent_id, propaga via x-test-agent-id
                const effectiveAgentId =
                  session?.agent_id != null ? String(session.agent_id) : overrideAgentId || null;
                let dispatchedViaQueue = false;
                if (process.env.AGENT_ASYNC_QUEUE_ENABLED === "true") {
                  try {
                    const { enqueueAgentJob } = await import("@/lib/agent/agent-job-queue");
                    if (typeof enqueueAgentJob === "function") {
                      const qRes = await enqueueAgentJob({
                        clientId,
                        instanceName,
                        remoteJid,
                        messageId: finalId || null,
                        payload: {
                          instanceName,
                          remoteJid,
                          ...(altWhatsappJid ? { alternateJid: altWhatsappJid } : {}),
                          text: agentText,
                          inboundMessageType: msgType,
                          messageId: finalId || null,
                          sessionId: session.id,
                          ...(effectiveAgentId ? { overrideAgentId: effectiveAgentId } : {}),
                        },
                      });
                      if (qRes.queued && !qRes.fallbackInline) {
                        dispatchedViaQueue = true;
                        console.log("[Webhook] ✓ Turno enfileirado em agent_jobs:", qRes.jobId || "dedup");
                      }
                    }
                  } catch (qErr: unknown) {
                    console.warn(
                      "[Webhook] enqueueAgentJob falhou (fallback inline):",
                      qErr instanceof Error ? qErr.message : String(qErr),
                    );
                  }
                }
                if (!dispatchedViaQueue) {
                  const agentMod = await import("@/app/api/agent/process/route");
                  const { dispatchAgentTurnBounded } = await import("@/lib/webhook-dispatch");
                  // Mantém o INTERNAL_SECRET_HEADER pra passar pelo gate do agent/process
                  const fakeReq = new NextRequest(`${INTERNAL_BASE}/api/agent/process`, {
                    method: "POST",
                    headers: {
                      "Content-Type": "application/json",
                      [INTERNAL_SECRET_HEADER]: internalSecretValue,
                      ...(effectiveAgentId ? { "x-test-agent-id": effectiveAgentId } : {}),
                    },
                    body: JSON.stringify({
                      instanceName,
                      remoteJid,
                      ...(altWhatsappJid ? { alternateJid: altWhatsappJid } : {}),
                      text: agentText,
                      inboundMessageType: msgType,
                      messageId: finalId || null,
                      sessionId: session.id,
                    }),
                  });
                  // Invoca agent/process com orçamento HTTP seguro para evitar retries em buffers longos
                  const dispatch = await dispatchAgentTurnBounded(() => agentMod.POST(fakeReq));
                  console.log(
                    dispatch.timedOut
                      ? "[Webhook] ⏱ Agent prosseguindo em background para evitar timeout de webhook:"
                      : "[Webhook] ✓ Agent dispatch concluído pra",
                    maskJid(remoteJid),
                  );
                }
              } catch (e: unknown) {
                const errMsg = e instanceof Error ? e.message : String(e);
                const errStack = e instanceof Error ? String(e.stack || "").slice(0, 500) : "";
                console.error("[Webhook] Erro ao disparar IA:", errMsg);
                await supabase.from("webhook_logs").insert({
                  instance_name: instanceName,
                  client_id: clientId,
                  event: "AGENT_DISPATCH_FETCH_FAIL",
                  payload: { error: errMsg, stack: errStack, via: "direct-call" },
                  created_at: new Date().toISOString(),
                }).then(() => { }, () => { });
              }
            } else {
              console.log("⏸️ IA pausada para:", maskJid(remoteJid), "| status:", session.bot_status, "(mensagem foi salva, IA terá contexto ao voltar)");
              await supabase.from("webhook_logs").insert({
                instance_name: instanceName,
                client_id: clientId,
                event: "AGENT_SKIP_PAUSED",
                payload: { remote_jid: maskJid(remoteJid), bot_status: session.bot_status, message_saved: true },
                created_at: new Date().toISOString()
              });
              if (clientId && remoteJid) {
                import("@/lib/organizer-realtime")
                  .then((m) => m.scheduleRealtimeLeadEvaluation(clientId, remoteJid))
                  .catch(() => { });
              }
            }
          }
        }

        return NextResponse.json({ success: true, event: "message_saved", message_id: finalId, sender });
      } finally {
        if (finalId) {
          (globalThis as any).__processedMessageIds.delete(processingKey);
        }
      }
    }

    // ============================================================
    // EVENTO: messages.update (status de entrega)
    // ============================================================
    if (eventName === "messages.update" || eventName === "MESSAGES_UPDATE" || eventName === "message.status.update") {
      const rawData = body.data || body;
      const items = Array.isArray(rawData) ? rawData : [rawData];
      let allowedCount = 0;
      let lastBlockedReason: string | null = null;
      let hasAnyJid = false;

      for (const data of items) {
        if (!data || typeof data !== "object") continue;
        const itemJid = String(data.key?.remoteJid || data.remoteJid || "").trim();
        if (itemJid) {
          hasAnyJid = true;
          if (isNonPersonalDirectJid(itemJid)) {
            lastBlockedReason = "non_direct_jid";
            continue;
          }
          const access = await evaluateInboundAccess({
            clientId,
            instanceName,
            inboundMode,
            remoteJid: itemJid,
            alternateJid: data.key?.remoteJidAlt || null,
            fromMe: Boolean(data.key?.fromMe),
          });
          if (!access.allowed) {
            lastBlockedReason = access.reason || "blocked";
            continue;
          }
        } else if (inboundMode === "personal_leads_only") {
          // Sem JID identificável em chip pessoal: evita atualizar ou logar payload não verificado.
          lastBlockedReason = "unverified_personal_event";
          continue;
        }

        allowedCount++;
        // Evolution v2.3.7 envia `keyId` no nível raiz do payload (além de `key.id` / `id`)
        const msgId = data.keyId || data.key?.id || data.id;
        const statusRaw = data.status ?? data.update?.status;

        if (msgId && statusRaw !== null && statusRaw !== undefined) {
          const normalizedRaw = typeof statusRaw === "string" ? statusRaw.trim().toUpperCase() : statusRaw;
          const statusText = STATUS_MAP[normalizedRaw] || STATUS_MAP[statusRaw] || "sent";
          await supabase.from("messages").update({ delivery_status: statusText }).eq("message_id", msgId).eq("client_id", clientId);
          await supabase.from("chats_dashboard").update({ status_envio: statusText }).eq("message_id", msgId).eq("client_id", clientId);
          if (instanceName && (statusText === "error" || statusText === "delivered" || statusText === "read" || statusText === "played")) {
            import("@/lib/warmup/warmup-engine")
              .then((m) =>
                m.recordWebhookDeliveryFeedback?.({
                  clientId,
                  instanceName,
                  statusText,
                })
              )
              .catch(() => { });
          }
          if (instanceName && clientId) {
            const ackLevel = mapStatusToAckLevel(normalizedRaw, statusText);
            await recordMessageAck({
              clientId,
              instanceName,
              messageId: String(msgId),
              remoteJid: itemJid || null,
              ackLevel,
            }).catch(() => null);
          }
        }
      }

      if (allowedCount === 0 && (hasAnyJid || inboundMode === "personal_leads_only")) {
        return NextResponse.json({
          ok: true,
          ignored: true,
          reason: lastBlockedReason || "personal_mode_ignored",
        });
      }
      logRawWebhookEvent();
      return NextResponse.json({ success: true, event: "status_updated" });
    }

    // ============================================================
    // EVENTO: connection.update
    // ============================================================
    if (eventName === "connection.update" || eventName === "CONNECTION_UPDATE") {
      const data = body.data || body;
      console.log(">>> CONNECTION UPDATE ->", JSON.stringify(data).slice(0, 200));

      const rawState = String(data.state || data.status || "").toLowerCase();
      let state = "disconnected";
      if (rawState === "open" || rawState === "connected") state = "open";
      if (rawState === "connecting" || rawState === "pairing") state = "connecting";
      if (rawState === "close" || rawState === "disconnected" || rawState === "refused") state = "close";

      if (instanceName && state) {
        await supabase
          .from("channel_connections")
          .update({ status: state })
          .eq("instance_name", instanceName)
          .eq("client_id", clientId);

        if (state === "close") {
          const statusReason =
            (data as any)?.statusReason ??
            (data as any)?.reason ??
            (data as any)?.error ??
            (rawState === "refused" ? "refused" : null) ??
            (body as any)?.statusReason ??
            null;
          import("@/lib/warmup/warmup-engine")
            .then((m) =>
              m.handleWebhookConnectionClosed({
                clientId,
                instanceName,
                statusReason,
              })
            )
            .catch(() => { });

          if (isPermanentBanDisconnectReason(statusReason)) {
            const banReason = String(statusReason || "Banimento permanente detectado (403 Forbidden)");
            await markChipBannedPermanently(clientId, instanceName, banReason).catch(() => null);
            await triggerCascadeGraphQuarantine({
              clientId,
              bannedInstanceName: instanceName,
              reason: banReason,
            }).catch(() => null);
          }
        }

        // QR escaneado → instância CONECTOU. Vincula automaticamente um
        // agente de IA (1º livre · senão outro · senão cria). Não bloqueia
        // a resposta do webhook — best-effort.
        if (state === "open") {
          try {
            const { autoLinkAgentOnConnect } = await import("@/lib/auto-link-agent");
            const r = await autoLinkAgentOnConnect(instanceName);
            console.log(`[CONNECTION_UPDATE] auto-link "${instanceName}":`, JSON.stringify(r));
          } catch (e) {
            console.warn("[CONNECTION_UPDATE] auto-link falhou:", (e as Error).message);
          }

          // Busca o owner da Evolution para sincronizar e migrar o histórico
          try {
            const status = await evolution.getStatus(instanceName).catch(() => null);
            const owner = status?.data?.owner || data.owner || data.jid;
            const phone = owner ? String(owner).replace(/\D/g, "") : null;
            if (phone) {
              const phoneInstanceName = `phone:${phone}`;
              console.log(`[CONNECTION_UPDATE] Instância "${instanceName}" ativa. Restaurando histórico do telefone ${phone}`);
              const { data: connData } = await supabase
                .from("channel_connections")
                .select("client_id, provider_config")
                .eq("instance_name", instanceName)
                .eq("client_id", clientId)
                .maybeSingle();

              if (connData?.client_id) {
                const merged = { ...((connData.provider_config as Record<string, unknown>) || {}), owner_phone: phone, owner_jid: owner };
                await supabase
                  .from("channel_connections")
                  .update({ provider_config: merged })
                  .eq("instance_name", instanceName)
                  .eq("client_id", connData.client_id);

                // Migra conversas, sessões e mensagens de volta
                await Promise.all([
                  supabase.from("chats_dashboard").update({ instance_name: instanceName }).eq("instance_name", phoneInstanceName).eq("client_id", connData.client_id),
                  supabase.from("sessions").update({ instance_name: instanceName }).eq("instance_name", phoneInstanceName).eq("client_id", connData.client_id),
                  supabase.from("messages").update({ instance_name: instanceName }).eq("instance_name", phoneInstanceName).eq("client_id", connData.client_id),
                ]);

                // Reconcilia passaporte de aquecimento por telefone (retoma estágio/dias mesmo se recriado com outro instance_name)
                await import("@/lib/warmup/warmup-phone-memory")
                  .then((m) =>
                    m.reconcileWarmupIdentityByPhone({
                      clientId: connData.client_id,
                      instanceName,
                      phone,
                    })
                  )
                  .catch(() => { });

                // Se for chip ADM, auto-cadastra e executa auto-cura (webhook/proxy/MMZap) assim que conecta
                import("@/lib/warmup/warmup-self-healing")
                  .then((m) =>
                    m.runWarmupSelfHealingForTenant(connData.client_id, { force: true })
                  )
                  .catch(() => { });
              }
            }
          } catch (err: any) {
            console.warn("[CONNECTION_UPDATE] Falha na migração automática de histórico:", err.message);
          }
        }
      }

      return NextResponse.json({ success: true, event: "connection_update", state });
    }

    // ============================================================
    // EVENTO: messages.delete
    // ============================================================
    if (eventName === "messages.delete" || eventName === "MESSAGES_DELETE") {
      const data = body.data || body;
      const delRemoteJid = String(data?.key?.remoteJid || body?.key?.remoteJid || data?.remoteJid || "").trim();
      if (delRemoteJid) {
        if (isNonPersonalDirectJid(delRemoteJid)) {
          return NextResponse.json({ ok: true, ignored: true, reason: "non_direct_jid" });
        }
        const access = await evaluateInboundAccess({
          clientId,
          instanceName,
          inboundMode,
          remoteJid: delRemoteJid,
          alternateJid: data?.key?.remoteJidAlt || body?.key?.remoteJidAlt || null,
          fromMe: Boolean(data?.key?.fromMe),
        });
        if (!access.allowed) {
          return NextResponse.json({ ok: true, ignored: true, reason: access.reason });
        }
        logRawWebhookEvent();
      } else if (inboundMode !== "personal_leads_only") {
        logRawWebhookEvent();
      }

      const msgId = data.key?.id || data.id;
      if (msgId) {
        await supabase.from("messages").update({ content: "[Mensagem apagada]" }).eq("message_id", msgId).eq("client_id", clientId);
        await supabase.from("chats_dashboard").update({ content: "[Mensagem apagada]" }).eq("message_id", msgId).eq("client_id", clientId);
      }
      return NextResponse.json({ success: true, event: "message_deleted" });
    }

    // SEND_MESSAGE echo (+ C1 confirmação de Status enviado)
    if (eventName === "send.message" || eventName === "SEND_MESSAGE") {
      const data = body.data || body;
      const sendRemoteJid = String(
        data?.key?.remoteJid || body?.key?.remoteJid || data?.remoteJid || ""
      ).trim();
      if (sendRemoteJid === "status@broadcast" && clientId && instanceName) {
        logRawWebhookEvent();
        const tsIso = resolveWebhookTimestampIso(data, body);
        await confirmStatusPostedFromWebhook(clientId, instanceName, tsIso).catch(() => null);
        return NextResponse.json({ success: true, event: "send_mirrored" });
      }
      if (sendRemoteJid) {
        if (isNonPersonalDirectJid(sendRemoteJid)) {
          return NextResponse.json({ ok: true, ignored: true, reason: "non_direct_jid" });
        }
        const access = await evaluateInboundAccess({
          clientId,
          instanceName,
          inboundMode,
          remoteJid: sendRemoteJid,
          alternateJid: data?.key?.remoteJidAlt || body?.key?.remoteJidAlt || null,
          fromMe: true,
        });
        if (!access.allowed) {
          return NextResponse.json({ ok: true, ignored: true, reason: access.reason });
        }
        logRawWebhookEvent();
      } else if (inboundMode !== "personal_leads_only") {
        logRawWebhookEvent();
      }
      return NextResponse.json({ success: true, event: "send_mirrored" });
    }

    const fallbackRemoteJid = String(
      body?.data?.key?.remoteJid || body?.key?.remoteJid || body?.data?.remoteJid || body?.remoteJid || "",
    ).trim();
    if (fallbackRemoteJid) {
      if (isNonPersonalDirectJid(fallbackRemoteJid)) {
        return NextResponse.json({ ok: true, ignored: true, reason: "non_direct_jid" });
      }
      const access = await evaluateInboundAccess({
        clientId,
        instanceName,
        inboundMode,
        remoteJid: fallbackRemoteJid,
        alternateJid: body?.data?.key?.remoteJidAlt || body?.key?.remoteJidAlt || null,
        fromMe: Boolean(body?.data?.key?.fromMe ?? body?.key?.fromMe),
      });
      if (!access.allowed) {
        return NextResponse.json({ ok: true, ignored: true, reason: access.reason });
      }
      logRawWebhookEvent();
    } else if (inboundMode !== "personal_leads_only") {
      logRawWebhookEvent();
    }

    console.log(">>> EVENTO NÃO TRATADO:", eventName);
    return NextResponse.json({ success: true, message: "Evento registrado" });

  } catch (err) {
    console.error(">>> WEBHOOK ERROR:", err);
    return NextResponse.json({ success: false, error: "Erro interno ao processar webhook" }, { status: 500 });
  }
}

// GET para debug — admin-only (payloads contêm PII)
export async function GET(req: NextRequest) {
  const { requireClientId } = await import("@/lib/tenant");
  const auth = await requireClientId(req);
  if (!auth.ok) return auth.response;
  if (!auth.isAdmin) return NextResponse.json({ success: false, error: "Apenas admin" }, { status: 403 });
  const { data } = await supabase
    .from("webhook_logs")
    .select("*")
    .order("created_at", { ascending: false })
    .limit(50);
  return NextResponse.json({ success: true, logs: data || [] });
}
