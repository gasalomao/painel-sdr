/**
 * POST /api/webhooks/evolution-go
 *
 * Webhook handler do Evolution GO (Go/whatsmeow) — VERSÃO COMPLETA.
 *
 * Tem AS MESMAS funcionalidades do webhook da Evolution API legado:
 *   - Extração de texto/mídia (imagem, áudio, vídeo, documento, figurinha)
 *   - Upload de mídia (Supabase Storage)
 *   - Transcrição de áudio (whisper.cpp grátis → Gemini fallback)
 *   - Descrição de imagem/documento (Gemini)
 *   - Criação automática de contato + sessão
 *   - Anti-duplicação (message_id)
 *   - Auto-pausa quando humano responde
 *   - Disparo do agente IA
 *
 * Tudo é salvo nas MESMAS tabelas (chats_dashboard, messages, sessions).
 * O sistema não sabe qual provedor enviou.
 *
 * Público (não exige auth) — coberto pelo prefixo /api/webhooks/ no proxy.ts.
 */

import { NextRequest, NextResponse } from "next/server";
import { supabaseAdmin as supabase } from "@/lib/supabase_admin";
import {
  unwrapMessage, extractText, extractMessageType, extractMimetype,
  extractFileName, extractQuoted, extractBase64Media, sanitizeMimetype,
  mediaPlaceholder, uploadMediaBase64,
  transcribeAudio, transcribeAudioDetailed, describeImage, describeDocument,
  findOrCreateContact, findOrCreateSession, healLeadNameFromPushName,
  refreshProfilePicIfStale,
} from "../shared-helpers";

import { getInternalSecret, INTERNAL_SECRET_HEADER } from "@/lib/internal-auth";
import { isAiSend, isManualSend, isPendingAutomatedSend, isPendingAutomatedMedia } from "@/lib/manual-send-registry";
import * as webhookSecurity from "@/lib/webhook-security";
import { isClientActiveCached, isClientAdminCached } from "@/lib/saas-limits";
import { guardTenantAiQuota } from "@/lib/ai-quota-guard";
import { shouldSkipGroupActions, resolveTranscriptionConfig } from "@/lib/bot-status";
import { evolutionGo } from "@/lib/providers/evolution-go";
import { handleIncomingOptOutIfDetected } from "@/lib/opt-out";
import { detectWarmupPeerTraffic } from "@/lib/warmup/warmup-firewall";
import { checkExternalWarmupInbound } from "@/lib/warmup/warmup-external-shield";
import {
  processIncomingGroupMessage,
  processPassiveOrganicGroupMessage,
} from "@/lib/warmup/warmup-groups";
import { reconcileWarmupIdentityByPhone } from "@/lib/warmup/warmup-phone-memory";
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
import { maskJid } from "@/lib/pii";
import { getBrazilPhoneVariants, resolveAlternateWhatsappJid } from "@/lib/jid-utils";
import { cancelPendingFollowupsOnInbound } from "@/lib/followup-cancellation";
import {
  evaluateInboundAccess,
  isNonPersonalDirectJid,
  normalizeInboundMode,
  type InboundMode,
} from "@/lib/personal-mode";

export const dynamic = "force-dynamic";
export const maxDuration = 120;

const GO_STATUS_MAP: Record<number | string, string> = {
  0: "error", 1: "sent", 2: "sent", 3: "delivered", 4: "read", 5: "played",
  "ERROR": "error", "FAILED": "error",
  "PENDING": "sent", "SERVER_ACK": "sent",
  "DELIVERY_ACK": "delivered", "DELIVERED": "delivered",
  "READ": "read", "PLAYED": "played",
};

function mapGoStatusToAckLevel(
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

function resolveGoWebhookTimestampIso(
  payloadData: Record<string, unknown> | null | undefined,
  bodyObj: Record<string, unknown>
): string {
  const rawTs = payloadData?.messageTimestamp ?? bodyObj?.messageTimestamp;
  const num = Number(rawTs);
  if (Number.isFinite(num) && num > 0) {
    return new Date(num > 1e12 ? num : num * 1000).toISOString();
  }
  return new Date().toISOString();
}

// Cache anti-duplicação em memória (igual ao webhook legado).
const seenMessageIds = new Set<string>();

export async function POST(req: NextRequest) {
  try {
    // Lê raw body com limite de bytes ANTES de JSON.parse (evita DoS pre-auth).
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
      return NextResponse.json({ ok: false, error: bodyRead.error }, { status: bodyRead.status });
    }

    let body;
    try {
      body = JSON.parse(bodyRead.rawText);
    } catch {
      body = null;
    }
    if (!body || typeof body !== "object") return NextResponse.json({ ok: false, error: "Body inválido" }, { status: 400 });

    // O Evolution GO envia: { event, instance, data } ou o payload direto.
    const instanceName = String(body.instance || body.instanceName || "");
    if (!instanceName) {
      return NextResponse.json({ ok: false, error: "Instância ausente" }, { status: 400 });
    }

    let clientId: string | null = null;
    let channelAgentId: number | null = null;
    let inboundMode: InboundMode | undefined = undefined;

    // ===== VALIDAÇÃO DE ORIGEM ANTES DE ROTEAR/CLASSIFICAR QUALQUER EVENTO =====
    try {
      let connRes = await supabase
        .from("channel_connections")
        .select("client_id, agent_id, provider_config, inbound_mode")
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
          .select("client_id, agent_id, provider_config")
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
      channelAgentId = typeof (conn as { agent_id?: unknown }).agent_id === "number"
        ? (conn as { agent_id: number }).agent_id
        : null;
      const cfg = (conn.provider_config || {}) as Record<string, unknown>;
      const expected = typeof cfg.webhook_secret === "string" ? cfg.webhook_secret : undefined;
      const strict = cfg.webhook_strict !== false;
      const got = req.headers.get("x-webhook-secret") || req.headers.get("x-internal-secret");
      if (!expected && strict) {
        return NextResponse.json({ ok: false, error: "Webhook secret não configurado" }, { status: 401 });
      }
      if (expected && !webhookSecurity.safeSecretEqual(got, expected)) {
        const reason = got ? "header_mismatch" : "header_absent";
        console.warn(`>>> evo-go webhook secret mismatch em ${instanceName}: ${reason} (strict=${strict})`);
        await supabase.from("webhook_logs").insert({
          client_id: clientId,
          instance_name: instanceName,
          event: strict ? "WEBHOOK_SECRET_REJECTED" : "WEBHOOK_SECRET_MISMATCH",
          payload: { reason, strict },
          created_at: new Date().toISOString(),
        }).then(() => {}, () => {});
        if (strict) {
          return NextResponse.json({ ok: false, error: "Não autorizado" }, { status: 401 });
        }
      }
      if (!expected && webhookSecurity.shouldLogOnce("no-secret", instanceName)) {
        console.warn(`>>> evo-go webhook sem secret em ${instanceName} (strict=false)`);
      }
    } catch {
      return NextResponse.json({ ok: false, error: "Instância não cadastrada" }, { status: 401 });
    }

    if (!clientId) {
      return NextResponse.json({ ok: false, error: "Instância não cadastrada" }, { status: 401 });
    }

    const eventTypeRaw = String(body.event || "");
    const eventType = eventTypeRaw.toUpperCase();
    const raw = body.data || body;

    // C7: Classifica eventos de conexão, status de entrega (`MESSAGES_UPDATE`) e `send.message`
    // somente APÓS a validação do segredo acima.
    const isMessagesUpdateEvent =
      /MESSAGES?[._](UPDATE|STATUS)|MESSAGE[._]STATUS[._]UPDATE/i.test(eventType) ||
      eventTypeRaw.toLowerCase() === "messages.update";
    const isSendMessageEvent =
      eventTypeRaw.toLowerCase() === "send.message" || eventType === "SEND_MESSAGE";
    const isOtherIgnoredEvent = /MESSAGES?[._]DELETE|QRCODE|PRESENCE/i.test(eventType);
    const isConnectionEvent = /CONNECTION/.test(eventType) || eventTypeRaw.toLowerCase() === "connection.update";
    if (
      (!isConnectionEvent &&
        !isMessagesUpdateEvent &&
        !isSendMessageEvent &&
        eventType &&
        !["MESSAGE", "ALL", "MESSAGES_UPSERT"].includes(eventType) &&
        eventTypeRaw !== "messages.upsert" &&
        (!raw.key || !raw.message)) ||
      (eventType && isOtherIgnoredEvent && !isMessagesUpdateEvent && !isSendMessageEvent)
    ) {
      return NextResponse.json({ ok: true, skipped: true, reason: `event ${eventType || "(sem tipo)"}` });
    }

    if (isConnectionEvent) {
      const rawState = String(raw?.state || raw?.status || "").toLowerCase();
      let state = "";
      if (rawState === "open" || rawState === "connected") state = "open";
      else if (rawState === "connecting" || rawState === "pairing") state = "connecting";
      else if (rawState === "close" || rawState === "disconnected" || rawState === "refused") state = "close";

      if (state) {
        await supabase
          .from("channel_connections")
          .update({ status: state })
          .eq("instance_name", instanceName)
          .eq("client_id", clientId);

        if (state === "close") {
          const statusReason =
            raw?.statusReason ??
            raw?.reason ??
            raw?.error ??
            (rawState === "refused" ? "refused" : null) ??
            null;
          import("@/lib/warmup/warmup-engine")
            .then((m) =>
              m.handleWebhookConnectionClosed?.({
                clientId,
                instanceName,
                statusReason,
              })
            )
            .catch(() => {});

          if (isPermanentBanDisconnectReason(statusReason)) {
            const banReason = String(statusReason || "Banimento permanente detectado (403 Forbidden)");
            await markChipBannedPermanently(clientId, instanceName, banReason).catch(() => null);
            await triggerCascadeGraphQuarantine({
              clientId,
              bannedInstanceName: instanceName,
              reason: banReason,
            }).catch(() => null);
          }
        } else if (state === "open") {
          try {
            const { autoLinkAgentOnConnect } = await import("@/lib/auto-link-agent");
            await autoLinkAgentOnConnect(instanceName);
          } catch (e) {
            console.warn("[evo-go-webhook] auto-link falhou:", (e as Error).message);
          }

          // C7: Reconciliação automática de telefone e identidade do aquecedor via Evolution GO (nunca chamar v2)
          try {
            const goStatus = await evolutionGo.getStatus(instanceName).catch(() => null);
            const goData = (goStatus?.data || null) as {
              owner?: string;
              jid?: string;
              data?: { owner?: string; jid?: string };
            } | null;
            const owner =
              goData?.owner ||
              goData?.jid ||
              goData?.data?.owner ||
              goData?.data?.jid ||
              raw?.owner ||
              raw?.jid ||
              null;
            const phone = owner ? String(owner).replace(/\D/g, "") : null;
            if (phone) {
              const phoneInstanceName = `phone:${phone}`;
              const { data: connData } = await supabase
                .from("channel_connections")
                .select("client_id, provider_config")
                .eq("instance_name", instanceName)
                .eq("client_id", clientId)
                .maybeSingle();

              if (connData?.client_id) {
                const merged = {
                  ...((connData.provider_config as Record<string, unknown>) || {}),
                  owner_phone: phone,
                  owner_jid: owner,
                };
                await supabase
                  .from("channel_connections")
                  .update({ provider_config: merged })
                  .eq("instance_name", instanceName)
                  .eq("client_id", connData.client_id);

                await Promise.all([
                  supabase.from("chats_dashboard").update({ instance_name: instanceName }).eq("instance_name", phoneInstanceName).eq("client_id", connData.client_id),
                  supabase.from("sessions").update({ instance_name: instanceName }).eq("instance_name", phoneInstanceName).eq("client_id", connData.client_id),
                  supabase.from("messages").update({ instance_name: instanceName }).eq("instance_name", phoneInstanceName).eq("client_id", connData.client_id),
                ]).catch(() => {});

                await reconcileWarmupIdentityByPhone({
                  clientId: connData.client_id,
                  instanceName,
                  phone,
                }).catch(() => null);
              }
            }
          } catch (e) {
            console.warn("[evo-go-webhook] reconciliação de identidade falhou:", (e as Error).message);
          }
        }
      }
      return NextResponse.json({ ok: true, event: "connection_update", state: state || rawState || "unknown" });
    }

    // C7: Processa MESSAGES_UPDATE / status ACKs com paridade ao webhook v2
    if (isMessagesUpdateEvent) {
      const items = Array.isArray(raw) ? raw : [raw];
      for (const item of items) {
        if (!item || typeof item !== "object") continue;
        const msgId = item.keyId || item.key?.id || item.id || item.messageId;
        const statusRaw = item.status ?? item.update?.status ?? item.state;
        if (msgId && statusRaw !== null && statusRaw !== undefined) {
          const normalizedRaw = typeof statusRaw === "string" ? statusRaw.trim().toUpperCase() : statusRaw;
          const statusText = GO_STATUS_MAP[normalizedRaw] || GO_STATUS_MAP[statusRaw] || "sent";
          await Promise.all([
            supabase.from("messages").update({ delivery_status: statusText }).eq("message_id", msgId).eq("client_id", clientId),
            supabase.from("chats_dashboard").update({ status_envio: statusText }).eq("message_id", msgId).eq("client_id", clientId),
          ]).catch(() => {});

          if (statusText === "error" || statusText === "delivered" || statusText === "read" || statusText === "played") {
            try {
              const we = await import("@/lib/warmup/warmup-engine");
              await we.recordWebhookDeliveryFeedback?.({
                clientId: clientId!,
                instanceName,
                statusText,
              });
            } catch {}
          }
          const ackLevel = mapGoStatusToAckLevel(normalizedRaw, statusText);
          await recordMessageAck({
            clientId,
            instanceName,
            messageId: String(msgId),
            remoteJid: item.key?.remoteJid || item.remoteJid || null,
            ackLevel,
          }).catch(() => null);
        }
      }
      return NextResponse.json({ ok: true, event: "status_updated" });
    }

    // C1 + C7: Confirma postagem de Status quando send.message ecoar status@broadcast
    if (isSendMessageEvent) {
      const sendRemoteJid = String(
        raw?.key?.remoteJid || body?.key?.remoteJid || raw?.remoteJid || ""
      );
      if (sendRemoteJid === "status@broadcast") {
        const tsIso = resolveGoWebhookTimestampIso(raw, body);
        await confirmStatusPostedFromWebhook(clientId, instanceName, tsIso).catch(() => null);
      }
      return NextResponse.json({ ok: true, event: "send_mirrored" });
    }

    // ===== Extrair dados (formato whatsmeow) =====
    const key = raw.key || {};
    const message = raw.message || body.message || {};
    const unwrapped = unwrapMessage(message);

    const rawRemoteJid = String(key.remoteJid || raw.remoteJid || raw.from || "");
    if (!rawRemoteJid) return NextResponse.json({ ok: true, skipped: true, reason: "sem remoteJid" });
    const fromMe = key.fromMe ?? raw.fromMe ?? false;

    // Status/stories do WhatsApp: confirma postagem C1 quando fromMe=true e nunca envia ao CRM
    if (rawRemoteJid === "status@broadcast") {
      if (fromMe) {
        const tsIso = resolveGoWebhookTimestampIso(raw, body);
        await confirmStatusPostedFromWebhook(clientId, instanceName, tsIso).catch(() => null);
      }
      return NextResponse.json({ ok: true, skipped: true, reason: "status@broadcast" });
    }
    if (!rawRemoteJid.includes("@g.us") && isNonPersonalDirectJid(rawRemoteJid)) {
      return NextResponse.json({ ok: true, ignored: true, reason: "non_direct_jid" });
    }
    const messageId = String(key.id || raw.id || raw.messageId || "");
    if (!messageId) return NextResponse.json({ ok: true, skipped: true, reason: "sem messageId" });
    const dedupeKey = `${clientId}:${messageId}`;

    // Anti-duplicação em memória (rápido).
    if (seenMessageIds.has(dedupeKey)) {
      return NextResponse.json({ ok: true, skipped: true, reason: "mem-dup" });
    }
    if (seenMessageIds.size > 5000) {
      // Limpa periodicamente pra não crescer infinito.
      const arr = Array.from(seenMessageIds).slice(-2500);
      seenMessageIds.clear();
      arr.forEach((id) => seenMessageIds.add(id));
    }

    // Anti-duplicação no banco.
    const { data: existing } = await supabase
      .from("chats_dashboard")
      .select("id")
      .eq("message_id", messageId)
      .eq("client_id", clientId)
      .maybeSingle();
    if (existing) {
      seenMessageIds.add(dedupeKey);
      return NextResponse.json({ ok: true, skipped: true, reason: "db-dup" });
    }

    // ===== Extrair conteúdo =====
    const msgType = extractMessageType(unwrapped);
    const text = extractText(unwrapped);
    const mimetype = extractMimetype(unwrapped);
    const fileName = extractFileName(unwrapped);
    const quoted = extractQuoted(unwrapped);
    const pushName = raw.pushName || raw.push_name || "";

    // C7: Intercepta mensagens de grupo (@g.us) antes do CRM/SDR (paridade total whatsapp/route.ts)
    if (rawRemoteJid.includes("@g.us")) {
      try {
        const warmupGroupRes = await processIncomingGroupMessage({
          clientId,
          instanceName,
          groupJid: rawRemoteJid,
          messageId,
          messageText: text,
          participant: key.participant || raw.participant,
          fromMe,
        });
        if (warmupGroupRes.handled) {
          seenMessageIds.add(dedupeKey);
          return NextResponse.json({
            ok: true,
            skipped: true,
            reason: "warmup_group_traffic",
            action: warmupGroupRes.action,
          });
        }
      } catch (err) {
        console.warn("[evo-go-webhook] erro ao processar grupo warmup:", err);
      }

      processPassiveOrganicGroupMessage({
        clientId,
        instanceName,
        groupJid: rawRemoteJid,
        messageId,
        fromMe,
      }).catch(() => {});

      seenMessageIds.add(dedupeKey);
      return NextResponse.json({
        ok: true,
        skipped: true,
        reason: "group_message_non_crm",
      });
    }

    // Bloqueia tráfego 1x1 entre chips em aquecimento (recebido OU fromMe=true).
    const remoteJidAlt = key.remoteJidAlt || key.senderPn || null;
    const rawAltWhatsappJid = resolveAlternateWhatsappJid(rawRemoteJid, remoteJidAlt, null);
    const warmupCheck = await detectWarmupPeerTraffic({
      clientId,
      instanceName,
      messageId,
      remoteJid: rawRemoteJid,
      remoteJidAlt,
    });
    if (warmupCheck.blocked) {
      seenMessageIds.add(dedupeKey);
      return NextResponse.json({
        ok: true,
        skipped: true,
        reason: warmupCheck.reason || "warmup_peer_traffic",
        peer_instance: warmupCheck.peerInstance || null,
      });
    }

    // Blindagem de Modo Número Pessoal / Blacklist Pessoal (fromMe=false E fromMe=true)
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

    const remoteJid =
      access.effectiveJid && access.effectiveJid !== rawRemoteJid
        ? access.effectiveJid
        : rawRemoteJid;
    const altWhatsappJid =
      access.effectiveJid && access.effectiveJid !== rawRemoteJid
        ? access.effectiveJid
        : rawAltWhatsappJid;

    // C7: Escudo Externo (MMZap receive_only / hybrid_quarantine) — impede vazar bots do MMZap ao CRM/IA
    try {
      const extShield = await checkExternalWarmupInbound({
        clientId,
        instanceName,
        remoteJid: rawRemoteJid,
        remoteJidAlt,
        senderName: pushName,
        messageId,
        messageText: text,
        fromMe,
      });
      if (extShield.blocked) {
        seenMessageIds.add(dedupeKey);
        return NextResponse.json({
          ok: true,
          ignored: true,
          reason: extShield.reason || "external_warmup_shield",
          classification: extShield.classification,
        });
      }
    } catch (extErr) {
      console.warn("[evo-go-webhook] erro no Escudo Externo (fail-open):", extErr);
    }

    // ===== Criar/atualizar contato + sessão =====
    // Em mensagens fromMe, pushName é o nome do remetente (nós), não do cliente.
    const inboundPushName = fromMe ? undefined : (pushName || undefined);
    const contact = await findOrCreateContact(remoteJid, inboundPushName, clientId);
    if (!fromMe && contact && inboundPushName) {
      healLeadNameFromPushName(remoteJid, inboundPushName, clientId);
      if (altWhatsappJid) healLeadNameFromPushName(altWhatsappJid, inboundPushName, clientId);
    }
    const session = contact
      ? await findOrCreateSession(contact.id, instanceName, remoteJid, clientId, channelAgentId)
      : null;

    // Verifica se grupos estão desativados para este agente/cliente.
    const groupDisabled = await shouldSkipGroupActions(remoteJid, session?.agent_id, clientId);

    const { method: transcriptionMethod, models: orModels } = await resolveTranscriptionConfig(
      session?.agent_id,
      clientId
    );

    // ===== Buscar foto de perfil (fire-and-forget) =====
    // Não bloqueia o processamento da mensagem. Só busca se o contato
    // não tem foto ou a URL está stale (>24h).
    if (!fromMe && instanceName) {
      refreshProfilePicIfStale(altWhatsappJid || remoteJid, instanceName, clientId).catch(() => {});
    }

    // ===== Classificar sender (anti-eco: distingue IA / humano / cliente) =====
    const isMediaMessage = ["image", "audio", "video", "document"].includes(msgType);
    let sender: "customer" | "ai" | "human" = "customer";
    if (fromMe) {
      if (
        isAiSend(messageId) ||
        isPendingAutomatedSend(instanceName, remoteJid, text || "") ||
        (rawRemoteJid !== remoteJid && isPendingAutomatedSend(instanceName, rawRemoteJid, text || "")) ||
        (isMediaMessage &&
          (isPendingAutomatedMedia(instanceName, remoteJid) ||
            (rawRemoteJid !== remoteJid && isPendingAutomatedMedia(instanceName, rawRemoteJid))))
      ) {
        sender = "ai";
      } else if (isManualSend(messageId)) {
        sender = "human";
      } else {
        sender = "human";
      }
    }

    // ===== MÍDIA: transcrever/descrever ANTES de salvar (o chat só mostra
    // o áudio já transcrito; placeholder apenas se transcrição falhou) =====
    const rawInlineBase64 =
      typeof raw?.base64 === "string" && raw.base64.trim() ? raw.base64.trim() : null;
    const base64Media = extractBase64Media(unwrapped) || rawInlineBase64;
    let enrichedContent: string | null = null;
    let mediaUrl: string | null = null;
    // Provider da transcrição (UI only — badge no chat; nunca vai pro agente).
    let transcribeProvider: string | null = null;

    // SaaS cost & status guard: evita transcrição/visão/IA em contas desativadas ou com cota excedida.
    const clientActive = await isClientActiveCached(clientId);
    const adminTenant = clientActive ? await isClientAdminCached(clientId) : false;
    const aiQuotaResult = !clientActive
      ? { allowed: false, reason: "Conta desativada" }
      : adminTenant
        ? { allowed: true }
        : await guardTenantAiQuota(clientId, false);
    const aiQuotaAllowed = aiQuotaResult.allowed;

    if (sender !== "ai" && base64Media) {
      try {
        // Upload da mídia.
        mediaUrl = await uploadMediaBase64(
          base64Media,
          remoteJid,
          sanitizeMimetype(mimetype || "", "application/octet-stream"),
          clientId
        );

        // Transcrição/descrição baseada no tipo (áudio transcreve inclusive para envio do operador/fromMe).
        if (msgType === "audio" && !groupDisabled && transcriptionMethod !== "disabled" && clientActive && aiQuotaAllowed) {
          const det = await transcribeAudioDetailed(
            base64Media,
            sanitizeMimetype(mimetype || "", "audio/ogg"),
            messageId,
            transcriptionMethod,
            { models: orModels, clientId }
          );
          enrichedContent = det
            ? `🎤 ${det.text}`
            : (fromMe ? "[🎤 Áudio enviado]" : "[🎤 O cliente enviou um áudio que não consegui transcrever]");
          if (det) transcribeProvider = det.provider;
        } else if (msgType === "audio" && (groupDisabled || !clientActive || !aiQuotaAllowed)) {
          enrichedContent = fromMe ? "[🎤 Áudio enviado]" : "[🎤 Áudio recebido]";
        } else if (!fromMe && !groupDisabled && msgType === "image" && clientActive && aiQuotaAllowed) {
          const desc = await describeImage(base64Media, sanitizeMimetype(mimetype || "", "image/jpeg"), clientId);
          enrichedContent = desc ? `📷 ${desc}` : null;
        } else if (!fromMe && !groupDisabled && msgType === "document" && clientActive && aiQuotaAllowed) {
          const desc = await describeDocument(base64Media, sanitizeMimetype(mimetype || "", "application/pdf"), fileName, clientId);
          enrichedContent = desc ? `📄 ${fileName ? `[${fileName}] ` : ""}${desc}` : null;
        }
      } catch (e: any) {
        console.warn("[evo-go-webhook] processamento de mídia falhou:", e?.message);
        if (msgType === "audio") {
          enrichedContent = fromMe ? "[🎤 Áudio enviado]" : "[🎤 O cliente enviou um áudio que não consegui transcrever]";
        }
      }
    } else if (sender !== "ai" && msgType === "audio" && !base64Media) {
      if (groupDisabled) {
        enrichedContent = fromMe ? "[🎤 Áudio enviado]" : "[🎤 Áudio recebido]";
      } else {
        enrichedContent = fromMe ? "[🎤 Áudio enviado]" : "[🎤 Áudio recebido — base64 indisponível para transcrição]";
      }
    }

    // ===== Salvar mensagem (áudio já transcrito acima) =====
    const placeholderContent = enrichedContent || text || mediaPlaceholder(msgType);
    const insertData: Record<string, any> = {
      remote_jid: remoteJid,
      instance_name: instanceName,
      message_id: messageId,
      sender_type: sender,
      content: placeholderContent,
      created_at: new Date().toISOString(),
      contact_name: fromMe ? null : (pushName || null),
      client_id: clientId,
    };
    const { encodeTranscriptionMime } = await import("@/lib/transcription-label");
    const cleanGoBaseMime = mimetype
      ? sanitizeMimetype(mimetype, "application/octet-stream")
      : (msgType === "audio" ? "audio/ogg" : null);
    const goMime = msgType === "audio" && transcribeProvider
      ? encodeTranscriptionMime(cleanGoBaseMime || "audio/ogg", transcribeProvider)
      : cleanGoBaseMime;

    if (mediaUrl) insertData.media_url = mediaUrl;
    if (goMime) insertData.mimetype = goMime;
    if (msgType !== "text" && msgType !== "unknown" && msgType !== "buttons" && msgType !== "reaction") {
      insertData.media_type = msgType;
    }
    if (quoted?.text) {
      insertData.quoted_text = quoted.text;
    }

    const { data: inserted, error: insertErr } = await supabase
      .from("chats_dashboard")
      .insert(insertData)
      .select("id")
      .single();

    if (insertErr) {
      // Corrida de concorrência: outro request salvou a mesma mensagem
      // primeiro → é duplicata OK, não erro (evita retry infinito do GO).
      if ((insertErr as any).code === "23505") {
        if (enrichedContent && enrichedContent.startsWith("🎤")) {
          const enrichUpd: Record<string, any> = { content: enrichedContent };
          if (goMime) enrichUpd.mimetype = goMime;
          if (mediaUrl) enrichUpd.media_url = mediaUrl;
          supabase.from("chats_dashboard").update(enrichUpd).eq("message_id", messageId).eq("client_id", clientId).then(() => {}, () => {});
          supabase.from("messages").update({
            content: enrichedContent,
            ...(goMime ? { mimetype: goMime } : {}),
            ...(mediaUrl ? { media_url: mediaUrl } : {}),
          }).eq("message_id", messageId).eq("client_id", clientId).then(() => {}, () => {});
        }
        seenMessageIds.add(dedupeKey);
        return NextResponse.json({ ok: true, skipped: true, reason: "db-dup-insert" });
      }
      console.error("[evo-go-webhook] erro salvando:", insertErr.message);
      return NextResponse.json({ ok: false, error: insertErr.message }, { status: 500 });
    }

    seenMessageIds.add(dedupeKey);

    import("@/lib/realtime-hub")
      .then((m) => {
        m.publishTenantRealtimeEvent?.(clientId!, "chats_dashboard", "INSERT", {
          id: inserted?.id,
          client_id: clientId,
          instance_name: instanceName,
          message_id: messageId,
          remote_jid: remoteJid,
          sender_type: sender,
          content: placeholderContent,
          status_envio: fromMe ? "sent" : "received",
          media_type: insertData.media_type ?? null,
          media_url: mediaUrl ?? null,
          mimetype: goMime ?? null,
          contact_name: insertData.contact_name ?? null,
          quoted_text: insertData.quoted_text ?? null,
          created_at: insertData.created_at,
        });
      })
      .catch(() => {});

    // ===== Salvar também em messages (V2) + bump session (igual ao legado) =====
    if (session?.id) {
      supabase
        .from("messages")
        .insert({
          client_id: clientId,
          session_id: session.id,
          message_id: messageId,
          sender,
          content: enrichedContent || text || null,
          media_category: msgType as any,
          media_url: mediaUrl || null,
          mimetype: goMime || null,
          file_name: fileName || null,
          delivery_status: fromMe ? "sent" : "pending",
          created_at: new Date().toISOString(),
        })
        .then(() => {}, () => {});

      const bumpPayload: Record<string, unknown> = { last_message_at: new Date().toISOString() };
      if (!fromMe) {
        bumpPayload.unread_count = (session as { unread_count?: number }).unread_count
          ? (session as { unread_count: number }).unread_count + 1
          : 1;
      }
      supabase
        .from("sessions")
        .update(bumpPayload)
        .eq("id", session.id)
        .eq("client_id", clientId)
        .then(() => {
          import("@/lib/realtime-hub")
            .then((m) => {
              m.publishTenantRealtimeEvent?.(clientId!, "sessions", "UPDATE", {
                id: session.id,
                instance_name: instanceName,
                _signal_only: true,
              });
            })
            .catch(() => {});
        }, () => {});
    }

    // ===== Auto-pausa só quando HUMANO responde (eco da IA não pausa) =====
    if (fromMe && sender === "human" && session?.id) {
      try {
        // Salvaguarda anti-eco: mensagem IDÊNTICA (ou mídia recente) da IA nos últimos 30s = eco.
        let isEchoOfAi = false;
        const recentSinceIso = new Date(Date.now() - 30_000).toISOString();
        if (text) {
          const { data: recentAi } = await supabase
            .from("chats_dashboard")
            .select("id")
            .eq("remote_jid", remoteJid)
            .eq("client_id", clientId)
            .eq("sender_type", "ai")
            .eq("content", text)
            .gte("created_at", recentSinceIso)
            .limit(1);
          isEchoOfAi = !!(recentAi && recentAi.length > 0);
        } else if (["image", "document", "audio", "video"].includes(msgType)) {
          const { data: recentAiMedia } = await supabase
            .from("chats_dashboard")
            .select("id")
            .eq("remote_jid", remoteJid)
            .eq("client_id", clientId)
            .eq("sender_type", "ai")
            .eq("media_type", msgType)
            .gte("created_at", recentSinceIso)
            .limit(1);
          isEchoOfAi = !!(recentAiMedia && recentAiMedia.length > 0);
        }
        if (!isEchoOfAi) {
          const { applyHumanAutoPause } = await import("@/lib/bot-status");
          await applyHumanAutoPause(session.id, clientId);
          if (!groupDisabled && clientId && remoteJid) {
            import("@/lib/organizer-realtime")
              .then((m) => m.scheduleRealtimeLeadEvaluation(clientId, remoteJid))
              .catch(() => {});
          }
        }
      } catch (e: any) {
        console.warn("[evo-go-webhook] auto-pausa falhou:", e?.message);
      }
    }

    // (mídia já processada inline acima, antes do insert)

    const effectiveCustomerText = text || enrichedContent;
    let optedOutInTurn = false;
    if (!fromMe && effectiveCustomerText && remoteJid) {
      optedOutInTurn = await handleIncomingOptOutIfDetected({
        clientId,
        remoteJid: altWhatsappJid || remoteJid,
        messageText: effectiveCustomerText,
        sessionId: session?.id || null,
      }).catch(() => false);
      import("@/lib/campaign-worker")
        .then((m) => m.clearZeroReplyBrakeForInstance?.(instanceName))
        .catch(() => {});

      // C7: Feedback de resposta fria / opt-out hostil para o governador Meta-Aware
      try {
        const hostileOptOut = isHostileOptOutText(effectiveCustomerText);
        const variantSet = new Set<string>([remoteJid]);
        if (altWhatsappJid) variantSet.add(altWhatsappJid);
        for (const digits of getBrazilPhoneVariants(altWhatsappJid || remoteJid)) {
          if (digits.length >= 10) variantSet.add(`${digits}@s.whatsapp.net`);
        }
        const variants = Array.from(variantSet);
        const { data: coldMatched } = await supabase
          .from("campaign_targets")
          .update({ status: "replied" })
          .eq("client_id", clientId)
          .in("remote_jid", variants)
          .in("status", ["sent", "delivered"])
          .select("id");
        if (hostileOptOut || (Array.isArray(coldMatched) && coldMatched.length > 0)) {
          await recordColdOutcome({
            clientId,
            instanceName,
            answered: true,
            hostileOptOut,
            messageText: effectiveCustomerText,
            remoteJid: altWhatsappJid || remoteJid,
          }).catch(() => null);
        }
      } catch {}

      if (optedOutInTurn && !groupDisabled) {
        import("@/lib/organizer-realtime")
          .then((m) => m.scheduleRealtimeLeadEvaluation(clientId, remoteJid))
          .catch(() => {});
      }
    }

    if (!fromMe && msgType !== "reaction" && remoteJid) {
      await cancelPendingFollowupsOnInbound(supabase, clientId, remoteJid, {
        alternateJid: altWhatsappJid,
        targetStatus: optedOutInTurn ? "skipped" : "responded",
        includeFailedTargets: optedOutInTurn,
        reason: optedOutInTurn
          ? "Lead solicitou opt-out ou recusa."
          : "Lead respondeu no WhatsApp (Evolution GO).",
      });
    }

    // ===== Disparar agente IA (mensagens do cliente com texto/mídia; reações ou opt-out NÃO disparam IA) =====
    if (!fromMe && !optedOutInTurn && msgType !== "reaction" && (text || msgType === "audio" || msgType === "image" || msgType === "document") && session?.id && !groupDisabled) {
      if (!clientActive) {
        if (webhookSecurity.shouldLogOnce("inactive_go", clientId)) {
          supabase.from("webhook_logs").insert({
            instance_name: instanceName,
            client_id: clientId,
            event: "AGENT_SKIP_INACTIVE_TENANT",
            payload: { remote_jid: maskJid(remoteJid), reason: "Conta desativada", source: "evolution_go" },
            created_at: new Date().toISOString(),
          }).then(() => {}, () => {});
        }
      } else if (!aiQuotaAllowed) {
        if (webhookSecurity.shouldLogOnce("quota_go", clientId)) {
          supabase.from("webhook_logs").insert({
            instance_name: instanceName,
            client_id: clientId,
            event: "AGENT_QUOTA_EXCEEDED",
            payload: {
              remote_jid: maskJid(remoteJid),
              reason: aiQuotaResult.reason || "Limite mensal de IA do plano atingido.",
              source: "evolution_go",
            },
            created_at: new Date().toISOString(),
          }).then(() => {}, () => {});
        }
      } else {
      // FIX crítico: usar getEffectiveStatus de verdade — antes lia
      // `_effective_active` (nunca setado aqui) e bot_status cru, então o
      // snooze expirava e a IA ficava MUDA para sempre, e a pausa por
      // instância era totalmente ignorada neste provedor.
      const { getEffectiveStatus } = await import("@/lib/bot-status");
      const eff = await getEffectiveStatus(session as any);
      if (eff.isActive) {
        const internalSecret = getInternalSecret();
        if (!internalSecret) {
          await supabase
            .from("webhook_logs")
            .insert({
              instance_name: instanceName,
              client_id: clientId,
              event: "AGENT_DISPATCH_NO_SECRET",
              payload: { hint: "AUTH_SECRET ou SUPABASE_SERVICE_ROLE_KEY vazio; /api/agent/process vai rejeitar 401", remote_jid: maskJid(remoteJid) },
              created_at: new Date().toISOString(),
            })
            .then(() => {}, () => {});
        } else {
          try {
            const effectiveAgentId = session?.agent_id ?? channelAgentId ?? null;
            const agentText = text || enrichedContent || mediaPlaceholder(msgType);
            let dispatchedViaQueue = false;
            if (process.env.AGENT_ASYNC_QUEUE_ENABLED === "true") {
              try {
                const { enqueueAgentJob } = await import("@/lib/agent/agent-job-queue");
                if (typeof enqueueAgentJob === "function") {
                  const qRes = await enqueueAgentJob({
                    clientId,
                    instanceName,
                    remoteJid,
                    messageId: messageId || null,
                    payload: {
                      instanceName,
                      remoteJid,
                      ...(altWhatsappJid ? { alternateJid: altWhatsappJid } : {}),
                      text: agentText,
                      inboundMessageType: msgType,
                      messageId: messageId || null,
                      sessionId: session.id,
                      ...(effectiveAgentId != null ? { overrideAgentId: String(effectiveAgentId) } : {}),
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
                  [INTERNAL_SECRET_HEADER]: internalSecret,
                  ...(effectiveAgentId != null ? { "x-test-agent-id": String(effectiveAgentId) } : {}),
                },
                body: JSON.stringify({
                  instanceName,
                  remoteJid,
                  ...(altWhatsappJid ? { alternateJid: altWhatsappJid } : {}),
                  // Áudio: manda a TRANSCRIÇÃO (contexto real p/ IA). Placeholder
                  // só quando a transcrição falhou de verdade.
                  text: agentText,
                  inboundMessageType: msgType,
                  messageId: messageId || null,
                  sessionId: session.id,
                }),
              });
              await dispatchAgentTurnBounded(() => agentMod.POST(fakeReq));
            }
          } catch (e: unknown) {
            const errMsg = e instanceof Error ? e.message : String(e);
            console.warn("[evo-go-webhook] agente falhou:", errMsg);
            await supabase
              .from("webhook_logs")
              .insert({
                instance_name: instanceName,
                client_id: clientId,
                event: "AGENT_DISPATCH_FETCH_FAIL",
                payload: { error: errMsg, via: "direct-call" },
                created_at: new Date().toISOString(),
              })
              .then(() => {}, () => {});
          }
        }
      } else {
        await supabase
          .from("webhook_logs")
          .insert({
            instance_name: instanceName,
            client_id: clientId,
            event: "AGENT_SKIP_PAUSED",
            payload: { remote_jid: maskJid(remoteJid), bot_status: eff.status, reason: eff.reason, message_saved: true },
            created_at: new Date().toISOString(),
          })
          .then(() => {}, () => {});
        import("@/lib/organizer-realtime")
          .then((m) => m.scheduleRealtimeLeadEvaluation(clientId, remoteJid))
          .catch(() => {});
      }
      }
    }

    return NextResponse.json({ ok: true, saved: true, msgId: messageId });
  } catch (err: any) {
    console.error("[evo-go-webhook] erro:", err?.message);
    return NextResponse.json({ ok: false, error: err?.message }, { status: 500 });
  }
}

/** Health check. */
export async function GET() {
  return NextResponse.json({ ok: true, provider: "evolution-go", timestamp: new Date().toISOString() });
}
