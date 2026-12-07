import { NextRequest, NextResponse } from "next/server";
import { evolution, getEvolutionConfig } from "@/lib/evolution";
import * as channel from "@/lib/channel";
import { isInstagramProvider } from "@/lib/providers/types";
import { supabaseAdmin as supabase } from "@/lib/supabase_admin";
import { registerManualSend } from "@/lib/manual-send-registry";
import { isInstanceOwnedByClient, requireClientId } from "@/lib/tenant";
import { checkTenantRateLimit, getTenantSaasLimits, isClientActiveCached } from "@/lib/saas-limits";
import { guardTenantAiQuota } from "@/lib/ai-quota-guard";
import { isInstagramJid, isInstagramPendingJid, normalizeJid } from "@/lib/jid-utils";
import { isInstagramWindowOpen } from "@/lib/instagram-official";

function inferMimeForType(type: string, explicit?: string): string {
  if (explicit) return explicit;
  if (type === "image") return "image/jpeg";
  if (type === "video") return "video/mp4";
  if (type === "audio") return "audio/ogg; codecs=opus";
  if (type === "document") return "application/pdf";
  return "application/octet-stream";
}

/**
 * Envio manual pelo painel.
 * Não mexe na pausa da IA — quem controla isso é o front (auto-pause-on-typing)
 * ou os botões explícitos de Pausar/Snooze.
 */
export async function POST(req: NextRequest) {
  // AUTH: precisa de sessão. Admin envia por qualquer instância; cliente comum
  // só pelas instâncias do próprio tenant.
  const ctx = await requireClientId(req);
  if (!ctx.ok) return ctx.response;
  if (!ctx.isAdmin) {
    if (!(await isClientActiveCached(ctx.clientId))) {
      return NextResponse.json({ error: "Conta desativada. Fale com o administrador." }, { status: 403 });
    }
    const rl = checkTenantRateLimit(`send_message:${ctx.clientId}`, 60, 60_000);
    if (!rl.allowed) {
      return NextResponse.json(
        { error: `Limite de envios por minuto atingido. Aguarde ${rl.retryAfterSec ?? 1}s.` },
        { status: 429 },
      );
    }
  }

  try {
    const body = await req.json();
    const defaultInstance = (await getEvolutionConfig()).instance;
    const { remoteJid, text, media, instanceName = defaultInstance } = body;

    if (!remoteJid) {
      return NextResponse.json({ error: "remoteJid é obrigatório" }, { status: 400 });
    }
    if (!text && !media) {
      return NextResponse.json({ error: "Obrigatório enviar text ou media" }, { status: 400 });
    }

    // A sessão admin continua limitada ao próprio escopo. Para operar outro
    // tenant, o admin deve personificá-lo; nunca autorize canal por papel global.
    if (!(await isInstanceOwnedByClient(String(instanceName), ctx.clientId))) {
      return NextResponse.json({ error: "Instância não pertence à sua conta" }, { status: 403 });
    }

    let cleanJid = String(remoteJid).trim();
    const isIgTarget = isInstagramJid(cleanJid);
    if (isIgTarget) {
      cleanJid = normalizeJid(cleanJid) || cleanJid;
    } else if (cleanJid.startsWith("phone:")) {
      cleanJid = cleanJid.replace(/^phone:/i, "");
      if (!cleanJid.includes("@")) {
        cleanJid = cleanJid + "@s.whatsapp.net";
      }
    }

    let resolvedChannel: channel.ResolvedChannel | null = null;
    try {
      if (typeof channel.resolveChannel === "function") {
        resolvedChannel = await channel.resolveChannel(String(instanceName));
      }
    } catch {
      resolvedChannel = null;
    }
    const isInstagramChannel = isIgTarget || isInstagramProvider(resolvedChannel?.provider);

    // Trap #17: validações rígidas para canal Instagram (ig-pending e janela 24h Meta)
    if (isInstagramChannel) {
      if (isInstagramPendingJid(cleanJid)) {
        return NextResponse.json(
          {
            success: false,
            outsideWindow: true,
            error:
              "O lead ainda não respondeu sua 1ª DM no Instagram. A janela de 24h da API Oficial só abre após a resposta do cliente — continue pelo app do Instagram ou pelo WhatsApp.",
          },
          { status: 409 },
        );
      }

      if (resolvedChannel?.instagram?.enabled === false) {
        return NextResponse.json(
          { success: false, error: "Canal Instagram desativado nesta conexão. Ative-o em Conexões → Instagram." },
          { status: 409 },
        );
      }

      // Valida janela de 24h na sessão (colunas 037 ou fallback variables.ig_window_expires_at)
      try {
        const { data: igContact } = await supabase
          .from("contacts")
          .select("id")
          .eq("client_id", ctx.clientId)
          .eq("remote_jid", cleanJid)
          .maybeSingle();

        if (igContact?.id) {
          let windowExpiresAt: string | null = null;
          const sessRes = await supabase
            .from("sessions")
            .select("ig_window_expires_at, variables")
            .eq("client_id", ctx.clientId)
            .eq("contact_id", igContact.id)
            .eq("instance_name", String(instanceName))
            .maybeSingle();
          let sessRow = sessRes.data;

          if (sessRes.error && (sessRes.error.code === "42703" || sessRes.error.code === "PGRST204")) {
            const retry = await supabase
              .from("sessions")
              .select("variables")
              .eq("client_id", ctx.clientId)
              .eq("contact_id", igContact.id)
              .eq("instance_name", String(instanceName))
              .maybeSingle();
            sessRow = retry.data as typeof sessRow;
          }

          if (sessRow) {
            const rec = sessRow as { ig_window_expires_at?: string | null; variables?: Record<string, unknown> | null };
            const varWin =
              rec.variables && typeof rec.variables.ig_window_expires_at === "string"
                ? rec.variables.ig_window_expires_at
                : null;
            windowExpiresAt = rec.ig_window_expires_at || varWin;
          }

          if (windowExpiresAt) {
            const winStatus = isInstagramWindowOpen(windowExpiresAt);
            if (!winStatus.open) {
              return NextResponse.json(
                {
                  success: false,
                  outsideWindow: true,
                  windowExpiresAt: winStatus.expiresAt,
                  error:
                    "Janela de 24h do Instagram encerrada (política da Meta). Aguarde o cliente responder ou continue a conversa no WhatsApp.",
                },
                { status: 409 },
              );
            }
          }
        }
      } catch {
        // Fallback gracioso caso consulta de janela oscile — a própria API da Meta e channel.sendMessage ainda validam
      }
    }

    console.log(`[SEND-MESSAGE] Enviando para ${cleanJid} (original: ${remoteJid}) via ${instanceName}`);

    // === IDEMPOTÊNCIA ANTI-DUPLO-ENVIO ===
    // Duplo Enter/clique (ou reenvio porque a UI demorou) fazia o MESMO
    // texto sair 2× pro cliente — Evolution confirmava 2 send.message.
    // Texto idêntico p/ o mesmo JID nos últimos 6s → não reenvia.
    const trimmedText = String(text || "").trim();
    if (trimmedText && !media) {
      const sinceDedup = new Date(Date.now() - 6000).toISOString();
      const { data: recentDup } = await supabase
        .from("chats_dashboard")
        .select("id, message_id")
        .eq("remote_jid", cleanJid)
        .eq("client_id", ctx.clientId)
        .eq("instance_name", instanceName)
        .eq("sender_type", "human")
        .eq("content", trimmedText)
        .gte("created_at", sinceDedup)
        .limit(1);
      if (recentDup?.length) {
        console.log(`[SEND-MESSAGE] Suprimido (texto idêntico há <6s p/ ${cleanJid})`);
        return NextResponse.json({ success: true, deduped: true, msgId: recentDup[0].message_id, sent: false });
      }
    }

    // === 1.5 (validação de tamanho max_upload_mb + pré-upload para Instagram/storage quando houver mídia base64) ===
    let outMediaUrl: string | null = null;
    let outMimetype: string | null = null;
    let outMediaType: string | null = null;
    if (media && media.base64) {
      const cleanBase64 = String(media.base64).replace(/^data:[^;]+;base64,/, "").replace(/\s+/g, "");
      const padChars = cleanBase64.endsWith("==") ? 2 : cleanBase64.endsWith("=") ? 1 : 0;
      const decodedBytes = Math.max(0, Math.floor((cleanBase64.length * 3) / 4) - padChars);
      const HARD_MAX_BYTES = 100 * 1024 * 1024;
      if (decodedBytes > HARD_MAX_BYTES) {
        return NextResponse.json(
          { success: false, error: "Arquivo excede o limite máximo de 100MB do WhatsApp." },
          { status: 413 },
        );
      }
      if (!ctx.isAdmin) {
        const limits = await getTenantSaasLimits(ctx.clientId, false);
        const planMaxBytes = limits.max_upload_mb * 1024 * 1024;
        if (decodedBytes > planMaxBytes) {
          return NextResponse.json(
            { success: false, error: `Arquivo excede o limite de ${limits.max_upload_mb}MB do seu plano.` },
            { status: 413 },
          );
        }
      }
      outMimetype = inferMimeForType(media.type, media.mimetype);
      outMediaType = media.type === "document" ? "document" : media.type;
      const { uploadMediaBase64 } = await import("@/app/api/webhooks/shared-helpers");
      outMediaUrl = await uploadMediaBase64(media.base64, cleanJid, outMimetype, ctx.clientId, media.fileName);
    }

    // === 1. Enviar via channel router (Evolution / Cloud / Instagram Oficial com split <=950 chars) ===
    // Se falhar, NÃO aborta — salva a mensagem com status 'error' pra não sumir da UI.
    let evoData: any = null;
    let sendError: string | null = null;
    try {
      if (media && (media.base64 || media.url || media.mediaUrl)) {
        evoData = await channel.sendMedia(cleanJid, text || "", {
          type: media.type,
          base64: media.base64,
          mediaUrl: outMediaUrl || media.mediaUrl || media.url || undefined,
          url: outMediaUrl || media.url || media.mediaUrl || undefined,
          fileName: media.fileName,
          mimetype: media.mimetype,
        }, instanceName);
      } else {
        evoData = await channel.sendMessage(cleanJid, text, instanceName);
      }
    } catch (evoErr: any) {
      sendError = evoErr.message;
      console.error("[SEND-MESSAGE] Erro Channel API:", sendError);
    }

    if (!sendError && evoData) {
      if (evoData.ok === false) {
        sendError = evoData.error || (isInstagramChannel ? "Falha no envio via Instagram" : "Falha no envio via WhatsApp");
      } else if (evoData.error && typeof evoData.error === "string") {
        sendError = evoData.error;
      }
    }

    const msgId = evoData?.key?.id || evoData?.data?.key?.id || evoData?.messageId || `manual-${Date.now()}`;
    if (!sendError) console.log(`[SEND-MESSAGE] Enviado com sucesso. MsgID: ${msgId}`);

    // Registra IMEDIATAMENTE que esta msg foi enviada manualmente.
    // Se o webhook do Evolution chegar depois (com fromMe=true), ele consulta
    // esse registro e rotula como 'human' em vez de 'ai'.
    if (!sendError) registerManualSend(msgId);

    // === 2. Find or Create Contact & Session — persiste SEMPRE, mesmo se falhou. ===
    let contactId: string | null = null;
    let sessionId: string | null = null;
    let sessionAgentId: number | null = null;

    try {
      const { data: contact } = await supabase
        .from("contacts")
        .select("id")
        .eq("remote_jid", cleanJid)
        .eq("client_id", ctx.clientId)
        .maybeSingle();
      if (contact) {
        contactId = contact.id;
      } else {
        const { data: nc } = await supabase.from("contacts").insert({
          client_id: ctx.clientId,
          remote_jid: cleanJid,
          phone_number: isInstagramChannel ? null : evolution.extractPhone(cleanJid),
        }).select("id").single();
        contactId = nc?.id || null;
      }

      if (contactId) {
        const { data: session } = await supabase
          .from("sessions")
          .select("id, agent_id")
          .eq("contact_id", contactId)
          .eq("instance_name", instanceName)
          .eq("client_id", ctx.clientId)
          .maybeSingle();
        if (session) {
          sessionId = session.id;
          sessionAgentId = (session as any).agent_id ?? null;
        } else {
          let resolvedAgentId: number | null = resolvedChannel?.agent_id ?? null;
          if (!resolvedAgentId) {
            const { data: connAgent } = await supabase
              .from("channel_connections")
              .select("agent_id")
              .eq("client_id", ctx.clientId)
              .eq("instance_name", String(instanceName))
              .maybeSingle();
            if (connAgent?.agent_id) {
              resolvedAgentId = Number(connAgent.agent_id);
            } else {
              const { data: firstAgent } = await supabase
                .from("agent_settings")
                .select("id")
                .eq("client_id", ctx.clientId)
                .order("id", { ascending: true })
                .limit(1)
                .maybeSingle();
              if (firstAgent?.id) resolvedAgentId = Number(firstAgent.id);
            }
          }
          const { data: ns } = await supabase.from("sessions").insert({
            client_id: ctx.clientId,
            contact_id: contactId,
            instance_name: instanceName,
            bot_status: 'bot_active',
            ...(resolvedAgentId ? { agent_id: resolvedAgentId } : {}),
          }).select("id, agent_id").single();
          sessionId = ns?.id || null;
          sessionAgentId = (ns as { agent_id?: number | null } | null)?.agent_id ?? resolvedAgentId;
        }
      }
    } catch (persistErr: any) {
      console.warn("[SEND-MESSAGE] Falha ao resolver contact/session:", persistErr?.message);
    }

    // === 2.5. Transcrição de áudio enviado pelo operador (painel) ===
    // Garante que o áudio enviado pelo próprio usuário seja transcrito (Whisper/OpenRouter/Gemini)
    // e nunca fique preso em "[🎤 Áudio — transcrevendo...]" quando o webhook vence a corrida.
    // Se o destino for um grupo e "Atender grupos" estiver desativado, NUNCA transcreve.
    let persistedContent: string = text || "";
    if (media && media.base64 && outMediaType === "audio") {
      try {
        const { shouldSkipGroupActions, resolveTranscriptionConfig } = await import("@/lib/bot-status");
        const skipGroup = await shouldSkipGroupActions(cleanJid, sessionAgentId, ctx.clientId);

        if (!skipGroup) {
          const { method, models } = await resolveTranscriptionConfig(sessionAgentId, ctx.clientId);
          if (method !== "disabled") {
            const quota = await guardTenantAiQuota(ctx.clientId, ctx.isAdmin);
            if (quota.allowed) {
              const { transcribeAudioDetailed } = await import("@/app/api/webhooks/shared-helpers");
              const det = await transcribeAudioDetailed(
                media.base64,
                outMimetype || "audio/ogg",
                msgId,
                method,
                { models, clientId: ctx.clientId },
              );
              if (det?.text) {
                persistedContent = `🎤 ${det.text}`;
                const { encodeTranscriptionMime } = await import("@/lib/transcription-label");
                outMimetype = encodeTranscriptionMime(outMimetype || "audio/ogg", det.provider);
              }
            }
          }
        } else {
          console.log(`[SEND-MESSAGE] Áudio em grupo ${cleanJid} — transcrição ignorada (grupos desativados)`);
        }
      } catch (tErr: any) {
        console.warn("[SEND-MESSAGE] Transcrição de áudio enviado falhou (não-fatal):", tErr?.message);
      }
      if (!persistedContent) {
        persistedContent = "[🎤 Áudio enviado]";
      }
    }

    // === 3. Salvar no banco — sucesso ou falha, a msg entra no histórico ===
    const now = new Date().toISOString();
    const finalStatus = sendError ? "error" : "sent";

    // V2 messages — tenta insert; se webhook venceu a corrida, força UPDATE pra 'human'
    if (sessionId) {
      const messagesPayload: Record<string, any> = {
        client_id: ctx.clientId,
        session_id: sessionId,
        message_id: msgId,
        sender: 'human',
        content: persistedContent,
        media_category: media?.type || 'text',
        delivery_status: finalStatus,
        created_at: now,
      };
      if (outMediaUrl) messagesPayload.media_url = outMediaUrl;
      if (outMimetype) messagesPayload.mimetype = outMimetype;
      const { error: insertErr } = await supabase.from("messages").insert(messagesPayload);
      if (insertErr?.code === "23505") {
        // Duplicata — webhook já inseriu (provavelmente como 'ai' ou sem transcrição). Força pra human + conteúdo.
        const msgUpd: Record<string, any> = {
          sender: 'human',
          delivery_status: finalStatus,
        };
        if (persistedContent) msgUpd.content = persistedContent;
        if (outMimetype) msgUpd.mimetype = outMimetype;
        if (outMediaUrl) msgUpd.media_url = outMediaUrl;
        await supabase.from("messages").update(msgUpd).eq("message_id", msgId).eq("client_id", ctx.clientId);
      } else if (insertErr) {
        console.warn("[SEND-MESSAGE] messages insert:", insertErr.message);
      }
    }

    // Legado chats_dashboard — mesmo tratamento
    const dashPayload: Record<string, any> = {
      client_id: ctx.clientId,
      remote_jid: cleanJid,
      instance_name: instanceName,
      message_id: msgId,
      sender_type: 'human',
      content: persistedContent,
      status_envio: finalStatus,
      created_at: now,
    };
    if (outMediaUrl) dashPayload.media_url = outMediaUrl;
    if (outMediaType) dashPayload.media_type = outMediaType;
    if (outMimetype) dashPayload.mimetype = outMimetype;

    const dashQuery = supabase.from("chats_dashboard").insert(dashPayload);
    const dashInsertRes =
      typeof (dashQuery as { select?: unknown }).select === "function"
        ? await dashQuery.select("id").maybeSingle()
        : await dashQuery;
    let dashErr = dashInsertRes.error;
    let insertedDashId: unknown = (dashInsertRes.data as { id?: unknown } | null)?.id ?? null;

    // Se a tabela não tem as colunas extras de mídia, cai pra payload mínimo
    if (dashErr?.code === "PGRST204") {
      const minimal = {
        client_id: ctx.clientId,
        remote_jid: cleanJid,
        instance_name: instanceName,
        message_id: msgId,
        sender_type: 'human',
        content: persistedContent,
        status_envio: finalStatus,
        created_at: now,
      };
      const retryQ = supabase.from("chats_dashboard").insert(minimal);
      const retry =
        typeof (retryQ as { select?: unknown }).select === "function"
          ? await retryQ.select("id").maybeSingle()
          : await retryQ;
      dashErr = retry.error as any;
      insertedDashId = (retry.data as { id?: unknown } | null)?.id ?? insertedDashId;
      if (!dashErr && outMediaUrl) {
        console.warn("[SEND-MESSAGE] chats_dashboard sem colunas de mídia. Rode criar_chats_dashboard_extras.sql.");
      }
    }

    if (dashErr?.code === "23505") {
      const upd: Record<string, any> = { sender_type: 'human', status_envio: finalStatus };
      if (persistedContent) upd.content = persistedContent;
      if (outMediaUrl) upd.media_url = outMediaUrl;
      if (outMediaType) upd.media_type = outMediaType;
      if (outMimetype) upd.mimetype = outMimetype;
      await supabase.from("chats_dashboard").update(upd).eq("message_id", msgId).eq("client_id", ctx.clientId);
    } else if (dashErr) {
      console.warn("[SEND-MESSAGE] chats_dashboard insert:", dashErr.message);
    }

    // Bump sessions.last_message_at e pausa o robô por 60 min (atendimento humano)
    // ao responder manualmente ou enviar áudio de voz gravado pelo painel.
    if (sessionId) {
      await supabase
        .from("sessions")
        .update({ last_message_at: now, last_message: persistedContent || text || "" })
        .eq("id", sessionId)
        .eq("client_id", ctx.clientId);

      try {
        const { applyHumanAutoPause } = await import("@/lib/bot-status");
        await applyHumanAutoPause(sessionId, ctx.clientId);
      } catch (snzErr: unknown) {
        console.warn(
          "[SEND-MESSAGE] Auto-pausa de sessão ao enviar manual falhou (não-fatal):",
          snzErr instanceof Error ? snzErr.message : String(snzErr),
        );
      }
      import("@/lib/realtime-hub")
        .then((m) => {
          m.publishTenantRealtimeEvent?.(ctx.clientId, "chats_dashboard", "INSERT", {
            id: insertedDashId ?? msgId,
            client_id: ctx.clientId,
            instance_name: instanceName,
            message_id: msgId,
            remote_jid: cleanJid,
            sender_type: "human",
            content: persistedContent,
            status_envio: finalStatus,
            media_type: outMediaType ?? null,
            media_url: outMediaUrl ?? null,
            mimetype: outMimetype ?? null,
            created_at: now,
          });
          m.publishTenantRealtimeEvent?.(ctx.clientId, "sessions", "UPDATE", {
            id: sessionId,
            instance_name: instanceName,
            _signal_only: true,
          });
        })
        .catch(() => {});
    }

    // === 4. Resposta ===
    if (sendError) {
      const isOutsideWindowErr =
        isInstagramChannel &&
        (/janela de 24h|outside of allowed window|outside the allowed window|2534022/i.test(sendError));
      return NextResponse.json(
        {
          success: false,
          error: sendError,
          persisted: true,
          msgId,
          ...(isOutsideWindowErr ? { outsideWindow: true } : {}),
        },
        { status: isOutsideWindowErr ? 409 : 502 }
      );
    }

    // Reavalia etapa do lead após envio humano pelo /chat (debounce de 45s)
    if (ctx.clientId && cleanJid && !cleanJid.includes("@g.us")) {
      try {
        const { scheduleRealtimeLeadEvaluation } = await import("@/lib/organizer-realtime");
        scheduleRealtimeLeadEvaluation(ctx.clientId, cleanJid);
      } catch {
        // não-fatal
      }
    }

    return NextResponse.json({
      success: true,
      msgId,
      sent: true,
      content: persistedContent,
      mimetype: outMimetype,
      mediaUrl: outMediaUrl,
    });

  } catch (err: unknown) {
    console.error("[SEND-MESSAGE] Erro:", err instanceof Error ? err.message : err);
    return NextResponse.json({ success: false, error: "Erro interno ao enviar mensagem" }, { status: 500 });
  }
}
