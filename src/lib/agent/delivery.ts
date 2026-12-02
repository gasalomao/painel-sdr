import { supabaseAdmin as supabase } from "@/lib/supabase_admin";
import { getChannelFamily } from "@/lib/providers/types";
import { isInstagramJid } from "@/lib/jid-utils";

function resolveFamilySafe(provider: string | null | undefined): "whatsapp" | "instagram" {
  if (typeof getChannelFamily === "function") return getChannelFamily(provider);
  return String(provider || "").trim().toLowerCase().startsWith("instagram")
    ? "instagram"
    : "whatsapp";
}

function isInstagramJidSafe(jid: string | null | undefined): boolean {
  if (!jid) return false;
  if (typeof isInstagramJid === "function") return isInstagramJid(jid);
  return /^(?:ig:\d{5,30}|ig-pending:[a-z0-9._]{1,30})$/i.test(String(jid).trim());
}

export interface ChannelSenderModule {
  sendMessage: (
    remoteJid: string,
    text: string,
    instanceName: string,
    options?: Record<string, unknown>,
  ) => Promise<{ ok?: boolean; error?: string; messageId?: string; key?: { id?: string }; data?: { key?: { id?: string } } } | null>;
  sendMedia: (
    remoteJid: string,
    caption: string,
    media: {
      mediaUrl?: string;
      url?: string;
      base64?: string;
      type: "image" | "audio" | "video" | "document";
      mimetype: string;
      fileName: string;
    },
    instanceName: string,
    options?: { delay?: number },
  ) => Promise<{ ok?: boolean; error?: string; messageId?: string; key?: { id?: string }; data?: { key?: { id?: string } } } | null>;
}

/**
 * Carrega URLs de imagens enviadas recentemente nesta sessão/conversa para supressão anti-spam.
 */
export async function loadRecentlySentMediaUrls(params: {
  enabled: boolean;
  windowMs: number;
  sessionId: string | null;
  remoteJid: string;
  clientId: string;
}): Promise<Map<string, number>> {
  const sentMediaRecently = new Map<string, number>();
  const { enabled, windowMs, sessionId, remoteJid, clientId } = params;
  if (!enabled || (!sessionId && !remoteJid) || !supabase) return sentMediaRecently;

  try {
    const sinceIso = new Date(Date.now() - windowMs).toISOString();
    const { data: pastMsgs } = sessionId
      ? await supabase
          .from("messages")
          .select("media_url, content, created_at")
          .eq("client_id", clientId)
          .eq("session_id", sessionId)
          .eq("sender", "ai")
          .gte("created_at", sinceIso)
      : await supabase
          .from("chats_dashboard")
          .select("media_url, content, created_at")
          .eq("client_id", clientId)
          .eq("remote_jid", remoteJid)
          .eq("sender_type", "ai")
          .gte("created_at", sinceIso);

    for (const pm of (pastMsgs || []) as Array<{ media_url?: string | null; content?: string | null; created_at?: string | null }>) {
      const ts = pm.created_at ? new Date(pm.created_at).getTime() : 0;
      if (pm.media_url) sentMediaRecently.set(pm.media_url.trim(), ts);
      if (pm.content) {
        const matches = Array.from(pm.content.matchAll(/https?:\/\/[^\s\]]+\.(?:jpg|jpeg|png|webp|gif)/gi));
        for (const m of matches) {
          if (m[0]) sentMediaRecently.set(String(m[0]).trim(), ts);
        }
      }
    }
  } catch (err: unknown) {
    console.warn("[AGENT] Erro ao consultar histórico de mídias para dedup:", err instanceof Error ? err.message : String(err));
  }

  return sentMediaRecently;
}

function isInstanceNotFoundError(value: unknown): boolean {
  const s = String(value || "").toLowerCase();
  return s.includes("does not exist") || s.includes("not found") || s.includes("404");
}

function reportAgentSendOutcome(
  clientId: string,
  instanceName: string,
  isTestMode: boolean,
  ok: boolean,
  errorMsg?: unknown,
  channelFamily: "whatsapp" | "instagram" = "whatsapp",
  ackCtx?: { messageId?: string | null; remoteJid?: string | null },
): void {
  if (isTestMode || !clientId || !instanceName || channelFamily === "instagram") return;
  if (ackCtx?.messageId) {
    import("@/lib/warmup/chip-reputation-governor")
      .then((m) =>
        m.recordMessageAck?.({
          clientId,
          instanceName,
          messageId: String(ackCtx.messageId),
          remoteJid: ackCtx.remoteJid || null,
          ackLevel: ok ? "sent" : "error",
        }),
      )
      .catch(() => {});
  }
  if (ok) {
    import("@/lib/warmup/warmup-engine")
      .then((m) => m.recordWebhookDeliveryFeedback?.({ clientId, instanceName, statusText: "delivered" }))
      .catch(() => {});
    return;
  }
  if (/429|rate|timeout|timed out|econn|disconnect|closed|50[0-4]/i.test(String(errorMsg || ""))) {
    import("@/lib/warmup/warmup-engine")
      .then((m) => m.recordWebhookDeliveryFeedback?.({ clientId, instanceName, statusText: "error" }))
      .catch(() => {});
  }
}

export function createWhatsAppDeliveryHelpers(params: {
  channelMod: ChannelSenderModule;
  remoteJid: string;
  clientId: string;
  initialInstanceName: string;
  sessionId: string | null;
  isTestMode: boolean;
  typingDelaySeconds: number;
  customerInboundCount: number;
  sentMediaRecently: Map<string, number>;
  channelFamily?: "whatsapp" | "instagram";
}) {
  const { channelMod, remoteJid, clientId, sessionId, isTestMode, typingDelaySeconds, customerInboundCount, sentMediaRecently } = params;
  const targetChannelFamily: "whatsapp" | "instagram" =
    params.channelFamily ?? (isInstagramJidSafe(remoteJid) ? "instagram" : "whatsapp");
  let instanceName = params.initialInstanceName;
  let lastSendResult: unknown = null;
  let anySendError: string | null = null;

  async function tryMigrateActiveInstance(text: string): Promise<string | null> {
    if (isTestMode || !supabase || !clientId || !sessionId) return null;

    // Trap #21: filtrar estritamente pela mesma família de canal (whatsapp vs instagram)
    // e validar ownership de client_id antes de migrar sessão.
    let expectedFamily: "whatsapp" | "instagram" = targetChannelFamily;
    try {
      const { data: currentConn } = await supabase
        .from("channel_connections")
        .select("provider, client_id")
        .eq("client_id", clientId)
        .eq("instance_name", instanceName)
        .maybeSingle();
      if (
        currentConn &&
        "client_id" in currentConn &&
        (currentConn as { client_id?: string | null }).client_id !== clientId
      ) {
        return null;
      }
      if (currentConn && (currentConn as { provider?: string | null }).provider) {
        expectedFamily = resolveFamilySafe((currentConn as { provider?: string | null }).provider);
      }
    } catch { /* usa targetChannelFamily derivado do JID/params */ }

    const { data: activeConns } = await supabase
      .from("channel_connections")
      .select("instance_name, provider, client_id")
      .eq("client_id", clientId)
      .in("status", ["open", "CONNECTED", "connected"])
      .limit(20);

    const matched = (
      (activeConns || []) as Array<{ instance_name?: string; provider?: string | null; client_id?: string | null }>
    ).find(
      (c) =>
        Boolean(c?.instance_name) &&
        c.instance_name !== instanceName &&
        (!("client_id" in c) || c.client_id === clientId) &&
        resolveFamilySafe(c.provider) === expectedFamily,
    );

    const altInstance = matched?.instance_name;
    if (!altInstance || altInstance === instanceName) return null;

    console.log(`[AGENT] Auto-migrando sessão ${sessionId} de "${instanceName}" para "${altInstance}" ativo.`);
    await supabase
      .from("sessions")
      .update({ instance_name: altInstance })
      .eq("id", sessionId)
      .eq("client_id", clientId);
    instanceName = altInstance;

    try {
      const { registerPendingAutomatedSend } = await import("@/lib/manual-send-registry");
      registerPendingAutomatedSend(instanceName, remoteJid, text);
    } catch { /* ignore */ }
    return altInstance;
  }

  async function persistOutboundMessage(
    msgId: string,
    text: string,
    ok: boolean,
    mediaUrl?: string,
    mediaKind?: "image" | "audio",
  ): Promise<void> {
    const nowIso = new Date().toISOString();
    const effectiveMediaKind = mediaKind || (mediaUrl ? "image" : undefined);
    const persistedContent =
      effectiveMediaKind === "audio"
        ? text
          ? `🎤 ${text}`
          : "[🎤 Áudio enviado]"
        : mediaUrl
          ? text || `[Imagem] ${mediaUrl}`
          : text;

    if (sessionId && supabase) {
      await supabase
        .from("messages")
        .insert({
          client_id: clientId,
          session_id: sessionId,
          remote_jid: remoteJid,
          instance_name: instanceName,
          message_id: msgId,
          sender: "ai",
          content: mediaUrl ? text || mediaUrl : persistedContent,
          ...(effectiveMediaKind ? { media_category: effectiveMediaKind } : {}),
          ...(mediaUrl ? { media_url: mediaUrl } : {}),
          delivery_status: ok ? "sent" : "error",
          created_at: nowIso,
        })
        .then(() => {}, () => {});
    }
    let insertedDashId: unknown = null;
    if (supabase) {
      try {
        const dashPayload: Record<string, unknown> = {
          message_id: msgId,
          remote_jid: remoteJid,
          sender_type: "ai",
          content: persistedContent,
          status_envio: ok ? "sent" : "error",
          instance_name: instanceName,
          client_id: clientId,
          ...(mediaUrl ? { media_url: mediaUrl } : {}),
          ...(effectiveMediaKind ? { media_type: effectiveMediaKind } : {}),
          created_at: nowIso,
        };
        const dashQuery = supabase.from("chats_dashboard").insert(dashPayload);
        const dashRes =
          typeof (dashQuery as { select?: unknown }).select === "function"
            ? await dashQuery.select("id").maybeSingle()
            : await dashQuery;
        insertedDashId = (dashRes?.data as { id?: unknown } | null)?.id ?? null;
      } catch {
        // não-fatal em mocks parciais
      }
    }

    if (!isTestMode && supabase && clientId) {
      if (sessionId) {
        try {
          await supabase
            .from("sessions")
            .update({
              last_message_at: nowIso,
              last_message: persistedContent || text || "",
            })
            .eq("id", sessionId)
            .eq("client_id", clientId);
        } catch {
          // não-fatal
        }
      }

      import("@/lib/realtime-hub")
        .then((m) => {
          m.publishTenantRealtimeEvent?.(clientId, "chats_dashboard", "INSERT", {
            id: insertedDashId ?? msgId,
            client_id: clientId,
            instance_name: instanceName,
            message_id: msgId,
            remote_jid: remoteJid,
            sender_type: "ai",
            content: persistedContent,
            status_envio: ok ? "sent" : "error",
            media_type: effectiveMediaKind ?? null,
            media_url: mediaUrl ?? null,
            created_at: nowIso,
          });
          if (sessionId) {
            m.publishTenantRealtimeEvent?.(clientId, "sessions", "UPDATE", {
              id: sessionId,
              instance_name: instanceName,
              last_message_at: nowIso,
              _signal_only: true,
            });
          }
        })
        .catch(() => {});
    }
  }

  const sendProductPhoto = async (mediaUrl: string, caption: string): Promise<boolean> => {
    try {
      try {
        const { registerPendingAutomatedMedia, registerPendingAutomatedSend } = await import("@/lib/manual-send-registry");
        registerPendingAutomatedMedia(instanceName, remoteJid);
        if (caption) registerPendingAutomatedSend(instanceName, remoteJid, caption);
      } catch { /* ignore */ }

      const mimetype = /\.(jpg|jpeg)$/i.test(mediaUrl)
        ? "image/jpeg"
        : /\.png$/i.test(mediaUrl)
          ? "image/png"
          : /\.webp$/i.test(mediaUrl)
            ? "image/webp"
            : /\.gif$/i.test(mediaUrl)
              ? "image/gif"
              : "image/jpeg";

      const mediaRes = await channelMod.sendMedia(
        remoteJid,
        caption,
        {
          mediaUrl,
          url: mediaUrl,
          type: "image",
          mimetype,
          fileName: mediaUrl.split("/").pop()?.split("?")[0] || `produto-${Date.now()}.jpg`,
        },
        instanceName,
      );
      if (mediaRes?.ok === false) {
        console.warn(`[AGENT] Provider rejeitou mídia (${mediaRes.error}). URL: ${mediaUrl}`);
      }
      const mediaMsgId =
        mediaRes?.messageId ||
        mediaRes?.key?.id ||
        `agent-media-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      try {
        const { registerAiSend } = await import("@/lib/manual-send-registry");
        registerAiSend(mediaMsgId);
      } catch { /* ignore */ }

      sentMediaRecently.set(mediaUrl, Date.now());
      const mediaOk = mediaRes?.ok !== false;
      await persistOutboundMessage(mediaMsgId, caption, mediaOk, mediaUrl);
      reportAgentSendOutcome(
        clientId,
        instanceName,
        isTestMode,
        mediaOk,
        mediaRes?.error,
        targetChannelFamily,
        { messageId: mediaMsgId, remoteJid },
      );
      return mediaOk;
    } catch (mErr: unknown) {
      console.warn("[AGENT] Falha ao enviar foto vinculada de produto:", mErr instanceof Error ? mErr.message : String(mErr));
      return false;
    }
  };

  const sendAndPersistText = async (text: string, customDelayMs?: number): Promise<string | null> => {
    if (!text.trim()) return null;
    const effectiveDelayMs = Math.max(1, Math.round(customDelayMs ?? typingDelaySeconds * 1000));
    const sendOptions =
      !isTestMode && customerInboundCount <= 1
        ? { delay: effectiveDelayMs, linkPreview: false }
        : { delay: effectiveDelayMs };

    try {
      try {
        const { registerPendingAutomatedSend } = await import("@/lib/manual-send-registry");
        registerPendingAutomatedSend(instanceName, remoteJid, text);
      } catch { /* ignore */ }

      let sendResult = await channelMod.sendMessage(remoteJid, text, instanceName, sendOptions);
      if (sendResult && sendResult.ok === false && isInstanceNotFoundError(sendResult.error)) {
        console.warn(`[AGENT] Instância "${instanceName}" falhou (não existe/404). Tentando auto-migrar conexão...`);
        const migrated = await tryMigrateActiveInstance(text);
        if (migrated) {
          sendResult = await channelMod.sendMessage(remoteJid, text, instanceName, sendOptions);
        }
      }

      const msgId =
        sendResult?.key?.id ||
        sendResult?.data?.key?.id ||
        sendResult?.messageId ||
        `agent-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      try {
        const { registerAiSend } = await import("@/lib/manual-send-registry");
        registerAiSend(msgId);
      } catch { /* ignore */ }
      lastSendResult = sendResult;

      await persistOutboundMessage(msgId, text, sendResult?.ok !== false);
      if (sendResult?.ok === false) {
        anySendError = sendResult.error || "Falha no envio";
        reportAgentSendOutcome(clientId, instanceName, isTestMode, false, sendResult.error, targetChannelFamily, {
          messageId: msgId,
          remoteJid,
        });
      } else {
        reportAgentSendOutcome(clientId, instanceName, isTestMode, true, undefined, targetChannelFamily, {
          messageId: msgId,
          remoteJid,
        });
      }
      return msgId;
    } catch (err: unknown) {
      const errMsg = err instanceof Error ? err.message : String(err);
      if (isInstanceNotFoundError(errMsg) && !isTestMode) {
        try {
          console.warn(`[AGENT] Instância "${instanceName}" falhou (catch não existe/404). Tentando auto-migrar conexão...`);
          const migrated = await tryMigrateActiveInstance(text);
          if (migrated) {
            const sendResult = await channelMod.sendMessage(remoteJid, text, instanceName, sendOptions);
            const msgId = sendResult?.key?.id || sendResult?.messageId || `agent-${Date.now()}`;
            try {
              const { registerAiSend } = await import("@/lib/manual-send-registry");
              registerAiSend(msgId);
            } catch { /* ignore */ }
            await persistOutboundMessage(msgId, text, sendResult?.ok !== false);
            reportAgentSendOutcome(clientId, instanceName, isTestMode, sendResult?.ok !== false, sendResult?.error, targetChannelFamily, {
              messageId: msgId,
              remoteJid,
            });
            return msgId;
          }
        } catch (migErr: unknown) {
          console.error("[AGENT] Falha na auto-migração de instância:", migErr instanceof Error ? migErr.message : String(migErr));
        }
      }
      console.error("[AGENT] Falha ao enviar texto:", errMsg);
      anySendError = errMsg;
      reportAgentSendOutcome(clientId, instanceName, isTestMode, false, errMsg, targetChannelFamily);
      return null;
    }
  };

  const sendAndPersistAudioPtt = async (audioParams: {
    base64: string;
    mimetype?: string;
    fileName?: string;
    transcriptText: string;
    customDelayMs?: number;
  }): Promise<string | null> => {
    if (targetChannelFamily === "instagram") {
      return null;
    }
    const cleanBase64 = String(audioParams.base64 || "").trim();
    if (!cleanBase64) return null;
    const mimetype = audioParams.mimetype || "audio/ogg; codecs=opus";
    const fileName = audioParams.fileName || `ptt-${Date.now()}.ogg`;
    const effectiveDelayMs = Math.max(1, Math.round(audioParams.customDelayMs ?? typingDelaySeconds * 1000));

    try {
      try {
        const { registerPendingAutomatedMedia } = await import("@/lib/manual-send-registry");
        registerPendingAutomatedMedia(instanceName, remoteJid);
      } catch { /* ignore */ }

      const mediaPayload = {
        type: "audio" as const,
        base64: cleanBase64,
        mimetype,
        fileName,
      };

      let mediaRes = await channelMod.sendMedia(
        remoteJid,
        "",
        mediaPayload,
        instanceName,
        { delay: effectiveDelayMs },
      );

      if (mediaRes && mediaRes.ok === false && isInstanceNotFoundError(mediaRes.error)) {
        const migrated = await tryMigrateActiveInstance(audioParams.transcriptText);
        if (migrated) {
          try {
            const { registerPendingAutomatedMedia } = await import("@/lib/manual-send-registry");
            registerPendingAutomatedMedia(instanceName, remoteJid);
          } catch { /* ignore */ }
          mediaRes = await channelMod.sendMedia(
            remoteJid,
            "",
            mediaPayload,
            instanceName,
            { delay: effectiveDelayMs },
          );
        }
      }

      if (!mediaRes || mediaRes.ok === false) {
        const errText = mediaRes?.error || "Provider rejeitou envio de áudio PTT";
        console.warn(`[AGENT] Falha no envio de áudio PTT (${errText}). Fazendo fallback para texto.`);
        reportAgentSendOutcome(clientId, instanceName, isTestMode, false, errText, targetChannelFamily);
        return null;
      }

      const msgId =
        mediaRes.key?.id ||
        mediaRes.data?.key?.id ||
        mediaRes.messageId ||
        `agent-ptt-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

      try {
        const { registerAiSend } = await import("@/lib/manual-send-registry");
        registerAiSend(msgId);
      } catch { /* ignore */ }

      let pttMediaUrl: string | undefined =
        typeof (mediaRes as { mediaUrl?: unknown })?.mediaUrl === "string"
          ? ((mediaRes as { mediaUrl?: string }).mediaUrl || undefined)
          : undefined;
      if (!pttMediaUrl && !isTestMode && supabase) {
        try {
          const { uploadMediaBase64 } = await import("@/app/api/webhooks/shared-helpers");
          pttMediaUrl =
            (await uploadMediaBase64(cleanBase64, remoteJid, mimetype, clientId, fileName)) || undefined;
        } catch {
          // non-fatal: playback URL opcional
        }
      }

      lastSendResult = mediaRes;
      await persistOutboundMessage(msgId, audioParams.transcriptText, true, pttMediaUrl, "audio");
      reportAgentSendOutcome(clientId, instanceName, isTestMode, true, undefined, targetChannelFamily, {
        messageId: msgId,
        remoteJid,
      });
      return msgId;
    } catch (err: unknown) {
      const errMsg = err instanceof Error ? err.message : String(err);
      console.warn("[AGENT] Exceção ao enviar áudio PTT (fallback para texto):", errMsg);
      reportAgentSendOutcome(clientId, instanceName, isTestMode, false, errMsg, targetChannelFamily);
      return null;
    }
  };

  return {
    sendProductPhoto,
    sendAndPersistText,
    sendAndPersistAudioPtt,
    getState: () => ({ instanceName, lastSendResult, anySendError }),
  };
}

