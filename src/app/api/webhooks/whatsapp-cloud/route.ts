/**
 * Webhook único do WhatsApp Cloud API (Meta).
 *
 * GET  → handshake. Meta manda hub.mode=subscribe & hub.verify_token & hub.challenge.
 *        Se o verify_token bate com qualquer channel_connections.provider_config.verify_token
 *        (ou com WHATSAPP_CLOUD_VERIFY_TOKEN do .env), a gente devolve o challenge cru.
 * POST → eventos. Cada entry traz `metadata.phone_number_id` que decide PARA QUAL instância
 *        a mensagem pertence (suporta múltiplas conexões Cloud no mesmo App Meta).
 *
 * Convertemos o payload pro mesmo formato interno que o webhook da Evolution já produz:
 * persistimos em `chats_dashboard` + `messages`, criamos contact/session e disparamos
 * `/api/agent/process` com o sessionId — exatamente igual ao fluxo Evolution.
 */

import { NextRequest, NextResponse } from "next/server";
import { supabaseAdmin as supabase } from "@/lib/supabase_admin";
import { whatsappCloud } from "@/lib/whatsapp-cloud";
import { resolveChannel, resolveConnectionFromPhoneNumberId } from "@/lib/channel";
import { getEffectiveStatus } from "@/lib/bot-status";
import { shouldSkipGroupActions, getTranscriptionMethod, getTranscriptionModels } from "@/lib/bot-status";
import * as manualSendRegistry from "@/lib/manual-send-registry";
import { getInternalSecret, INTERNAL_SECRET_HEADER } from "@/lib/internal-auth";
import { createHmac, timingSafeEqual } from "node:crypto";
import * as webhookSecurity from "@/lib/webhook-security";
import { isClientActiveCached, isClientAdminCached } from "@/lib/saas-limits";
import { guardTenantAiQuota } from "@/lib/ai-quota-guard";
import { cancelPendingFollowupsOnInbound } from "@/lib/followup-cancellation";
import {
  evaluateInboundAccess,
  isNonPersonalDirectJid,
  normalizeInboundMode,
  type InboundMode,
} from "@/lib/personal-mode";

export const dynamic = "force-dynamic";

const ENV_VERIFY_TOKEN = process.env.WHATSAPP_CLOUD_VERIFY_TOKEN || "";
const ENV_APP_SECRET = process.env.WHATSAPP_CLOUD_APP_SECRET || "";

/**
 * Valida X-Hub-Signature-256 contra o raw body usando o app_secret da conexão
 * que casa com o phone_number_id do evento (ou ENV como fallback).
 *
 * Retorna:
 *   - "valid"     → assinatura confere
 *   - "missing"   → não há app_secret configurado em nenhum lado (rollout ainda em curso)
 *   - "no_header" → header não veio (testes locais; Meta sempre manda em prod)
 *   - "invalid"   → assinatura veio e NÃO confere — rejeitar
 */
type MetaSignatureResult = {
  status: "valid" | "missing" | "no_header" | "invalid";
  clientIds: string[];
  logClientId: string | null;
};

async function verifyMetaSignature(
  signatureHeader: string | null,
  rawBody: string,
  phoneNumberIds: string[],
): Promise<MetaSignatureResult> {
  const { data } = phoneNumberIds.length > 0
    ? await supabase
      .from("channel_connections")
      .select("client_id, provider_config")
      .eq("provider", "whatsapp_cloud")
      .in("provider_config->>phone_number_id", phoneNumberIds)
    : { data: [] as any[] };

  const connections = (data || []).filter((row) => row?.client_id);
  const clientIds = Array.from(new Set(connections.map((row) => row.client_id)));
  const base = { clientIds, logClientId: clientIds.length === 1 ? clientIds[0] : null };

  let hasConfiguredSecret = !!ENV_APP_SECRET;
  const m = signatureHeader ? /^sha256=([0-9a-f]+)$/i.exec(signatureHeader.trim()) : null;
  const recv = m ? Buffer.from(m[1], "hex") : null;
  const wellFormed = !!recv && recv.length === 32;

  if (!signatureHeader) {
    return { ...base, status: hasConfiguredSecret || connections.some((row) => row.provider_config?.app_secret) ? "no_header" : "missing" };
  }
  if (!wellFormed || !recv) return { ...base, status: "invalid" };

  const digestMatches = (secret: string) => {
    const expected = createHmac("sha256", secret).update(rawBody, "utf8").digest();
    return expected.length === recv.length && timingSafeEqual(expected, recv);
  };

  // Segredo específico da conexão só pode validar seu próprio phone_number_id;
  // o secret global do app é a exceção intencional (plataforma, não tenant).
  const validPhoneIds = new Set<string>();
  for (const row of connections) {
    const cfg = row.provider_config || {};
    const phoneId = cfg.phone_number_id;
    const candidates = [cfg.app_secret, ENV_APP_SECRET].filter((s): s is string => typeof s === "string" && !!s);
    if (candidates.length > 0) hasConfiguredSecret = true;
    if (candidates.some(digestMatches) && phoneId) validPhoneIds.add(String(phoneId));
  }

  // Sem conexão cadastrada, ENV continua como modo legado até provisionamento.
  if (connections.length === 0 && ENV_APP_SECRET && digestMatches(ENV_APP_SECRET)) {
    return { ...base, status: "valid" };
  }
  if (phoneNumberIds.length > 0 && phoneNumberIds.every((id) => validPhoneIds.has(id))) {
    return { ...base, status: "valid" };
  }
  return { ...base, status: "invalid" };
}

// ============================================================
// GET: hub.challenge verification
// ============================================================
export async function GET(req: NextRequest) {
  const sp = req.nextUrl.searchParams;
  const mode = sp.get("hub.mode");
  const token = sp.get("hub.verify_token");
  const challenge = sp.get("hub.challenge");

  if (mode !== "subscribe" || !token) {
    return new NextResponse("missing params", { status: 400 });
  }

  // Aceita match pelo .env OU por qualquer conexão Cloud cadastrada no banco.
  if (ENV_VERIFY_TOKEN) {
    const tokenBuf = Buffer.from(token, "utf8");
    const envBuf = Buffer.from(ENV_VERIFY_TOKEN, "utf8");
    if (tokenBuf.length === envBuf.length && timingSafeEqual(tokenBuf, envBuf)) {
      return new NextResponse(challenge || "", { status: 200 });
    }
  }

  const { data } = await supabase
    .from("channel_connections")
    .select("instance_name")
    .eq("provider", "whatsapp_cloud")
    .eq("provider_config->>verify_token", token)
    .limit(1);

  const matched = Array.isArray(data) ? data[0] : data;
  if ((matched as { instance_name?: string } | null)?.instance_name) {
    return new NextResponse(challenge || "", { status: 200 });
  }

  await supabase.from("webhook_logs").insert({
    instance_name: "whatsapp_cloud",
    event: "CLOUD_VERIFY_FAIL",
    payload: {
      has_token: Boolean(token),
      token_length: token ? token.length : 0,
      hint: "Nenhuma conexão Cloud com esse verify_token.",
    },
    created_at: new Date().toISOString(),
  }).then(() => {}, () => {});

  return new NextResponse("verify_token mismatch", { status: 403 });
}

type CloudParsedMsg = ReturnType<typeof whatsappCloud.parseIncoming>["messages"][number] & {
  fromMe?: boolean;
};

function extractCloudPhoneIdsPreAuth(body: unknown): string[] {
  const ids = new Set<string>();
  const rec = (body && typeof body === "object" ? body : null) as {
    entry?: Array<{ changes?: Array<{ value?: { metadata?: { phone_number_id?: unknown } } }> }>;
    __parsed?: {
      messages?: Array<{ phoneNumberId?: unknown }>;
      statuses?: Array<{ phoneNumberId?: unknown }>;
    };
  } | null;
  if (!rec) return [];
  if (Array.isArray(rec.entry)) {
    for (const e of rec.entry) {
      if (!Array.isArray(e?.changes)) continue;
      for (const ch of e.changes) {
        const pid = ch?.value?.metadata?.phone_number_id;
        if (typeof pid === "string" || typeof pid === "number") {
          const s = String(pid).trim();
          if (s) ids.add(s);
        }
      }
    }
  }
  if (rec.__parsed) {
    for (const m of rec.__parsed.messages || []) {
      if (m?.phoneNumberId) ids.add(String(m.phoneNumberId).trim());
    }
    for (const s of rec.__parsed.statuses || []) {
      if (s?.phoneNumberId) ids.add(String(s.phoneNumberId).trim());
    }
  }
  return Array.from(ids).filter(Boolean);
}

function parseCloudMessageEchoes(body: unknown): CloudParsedMsg[] {
  const out: CloudParsedMsg[] = [];
  const rec = (body && typeof body === "object" ? body : null) as {
    entry?: Array<{
      changes?: Array<{
        field?: string;
        value?: {
          metadata?: { phone_number_id?: string };
          message_echoes?: Array<Record<string, unknown>>;
          messages?: Array<Record<string, unknown>>;
        };
      }>;
    }>;
  } | null;
  if (!rec || !Array.isArray(rec.entry)) return out;

  for (const entry of rec.entry) {
    for (const change of entry?.changes || []) {
      if (change?.field !== "smb_message_echoes") continue;
      const value = change.value || {};
      const phoneNumberId = String(value.metadata?.phone_number_id || "").trim();
      const rawList = Array.isArray(value.message_echoes)
        ? value.message_echoes
        : Array.isArray(value.messages)
          ? value.messages
          : [];
      for (const rawMsg of rawList) {
        const rawTarget = String(rawMsg.to || rawMsg.recipient_id || rawMsg.from || "").trim();
        if (!rawTarget) continue;
        const from = rawTarget.includes("@") ? rawTarget : rawTarget.replace(/\D/g, "");
        if (!from) continue;
        const remoteJid = from.includes("@") ? from : `${from}@s.whatsapp.net`;
        const type = String(rawMsg.type || "text");
        const msgId = String(rawMsg.id || `cloud-echo-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
        const base: CloudParsedMsg = {
          from,
          remoteJid,
          messageId: msgId,
          timestamp: Number(rawMsg.timestamp) || Math.floor(Date.now() / 1000),
          type,
          phoneNumberId,
          fromMe: true,
        };
        if (type === "text") {
          const textObj = rawMsg.text as { body?: unknown } | undefined;
          base.text = typeof textObj?.body === "string" ? textObj.body : "";
        } else if (type === "image" || type === "video" || type === "audio" || type === "document" || type === "sticker") {
          const mm = (rawMsg[type] || {}) as { id?: string; mime_type?: string; filename?: string; caption?: string };
          base.mediaId = mm.id;
          base.mimetype = mm.mime_type;
          base.fileName = mm.filename;
          base.caption = mm.caption;
        } else if (type === "button") {
          base.text = String((rawMsg.button as { text?: unknown } | undefined)?.text || "");
        } else if (type === "interactive") {
          const inter = rawMsg.interactive as { button_reply?: { title?: string }; list_reply?: { title?: string } } | undefined;
          base.text = inter?.button_reply?.title || inter?.list_reply?.title || "";
        }
        out.push(base);
      }
    }
  }
  return out;
}

function safeShouldLogOnce(bucket: string, key: string): boolean {
  try {
    return typeof webhookSecurity.shouldLogOnce === "function"
      ? webhookSecurity.shouldLogOnce(bucket, key)
      : true;
  } catch {
    return true;
  }
}

async function readCloudRawBody(req: NextRequest) {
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
}

// ============================================================
// POST: eventos
// ============================================================
export async function POST(req: NextRequest) {
  // Lê raw body com limite rígido de bytes ANTES de JSON.parse e HMAC verification.
  const bodyRead = await readCloudRawBody(req);
  if (!bodyRead.ok) {
    return NextResponse.json({ success: false, error: bodyRead.error }, { status: bodyRead.status });
  }
  const rawBody = bodyRead.rawText;

  let body: Record<string, unknown>;
  try {
    const parsedJson: unknown = JSON.parse(rawBody);
    if (!parsedJson || typeof parsedJson !== "object") {
      return NextResponse.json({ success: false, error: "JSON inválido" }, { status: 400 });
    }
    body = parsedJson as Record<string, unknown>;
  } catch {
    return NextResponse.json({ success: false, error: "JSON inválido" }, { status: 400 });
  }

  // ====== HMAC X-Hub-Signature-256 (Meta) ANTES de rotear ou parsear eventos ======
  const phoneIds = extractCloudPhoneIdsPreAuth(body);
  const sigHeader = req.headers.get("x-hub-signature-256");
  const sigResult = await verifyMetaSignature(sigHeader, rawBody, phoneIds);
  const logCtx = { client_id: sigResult.logClientId ?? undefined, instance_name: "whatsapp_cloud" };
  if (sigResult.status === "invalid") {
    await supabase.from("webhook_logs").insert({
      ...logCtx,
      event: "CLOUD_SIGNATURE_INVALID",
      payload: { phone_ids: phoneIds, has_header: !!sigHeader },
      created_at: new Date().toISOString(),
    }).then(() => {}, () => {});
    return NextResponse.json({ success: false, error: "Assinatura inválida" }, { status: 401 });
  }
  if (sigResult.status === "no_header") {
    await supabase.from("webhook_logs").insert({
      ...logCtx,
      event: "CLOUD_SIGNATURE_MISSING_HEADER",
      payload: { phone_ids: phoneIds },
      created_at: new Date().toISOString(),
    }).then(() => {}, () => {});
    return NextResponse.json({ success: false, error: "Header de assinatura ausente" }, { status: 401 });
  }
  if (sigResult.status === "missing" && process.env.NODE_ENV === "production") {
    return NextResponse.json({ success: false, error: "App secret não configurado" }, { status: 401 });
  }
  if (sigResult.status === "missing" && safeShouldLogOnce("cloud-no-secret", "whatsapp_cloud")) {
    await supabase.from("webhook_logs").insert({
      ...logCtx,
      event: "CLOUD_NO_APP_SECRET",
      payload: { hint: "Sem app_secret cadastrado — webhook forjável. Configure o secret do app Meta." },
      created_at: new Date().toISOString(),
    }).then(() => {}, () => {});
  }

  if (body?.object !== "whatsapp_business_account") {
    return NextResponse.json({ success: true, ignored: "not_whatsapp_event" });
  }

  const parsed = whatsappCloud.parseIncoming(body);
  const echoMessages = parseCloudMessageEchoes(body);
  const allMessages: CloudParsedMsg[] = [
    ...parsed.messages.map((m) => ({
      ...m,
      fromMe: Boolean((m as { fromMe?: boolean }).fromMe),
    })),
    ...echoMessages,
  ];

  // Log raw pra debug — só uma linha resumida pra não inflar a tabela
  await supabase.from("webhook_logs").insert({
    ...(sigResult.logClientId ? { client_id: sigResult.logClientId } : {}),
    instance_name: "whatsapp_cloud",
    event: "CLOUD_WEBHOOK_RAW",
    payload: {
      messages: allMessages.length,
      echoes: echoMessages.length,
      statuses: parsed.statuses.length,
      first_phone: allMessages[0]?.phoneNumberId || parsed.statuses[0]?.phoneNumberId,
    },
    created_at: new Date().toISOString(),
  }).then(() => {
    if (sigResult.logClientId) {
      import("@/lib/realtime-hub")
        .then((m) =>
          m.publishTenantRealtimeEvent?.(sigResult.logClientId!, "webhook_logs", "INSERT", {
            instance_name: "whatsapp_cloud",
            event: "CLOUD_WEBHOOK_RAW",
          }),
        )
        .catch(() => {});
    }
  }, () => {});

  // ====== STATUS UPDATES ======
  for (const s of parsed.statuses) {
    const connection = await resolveConnectionFromPhoneNumberId(s.phoneNumberId);
    if (!connection) continue;
    const map: Record<string, string> = {
      sent: "sent", delivered: "delivered", read: "read", failed: "error",
    };
    const norm = map[s.status] || s.status;
    await Promise.all([
      supabase.from("messages").update({ delivery_status: norm }).eq("message_id", s.messageId).eq("client_id", connection.clientId),
      supabase.from("chats_dashboard").update({ status_envio: norm }).eq("message_id", s.messageId).eq("client_id", connection.clientId),
    ]);
  }

  // ====== INCOMING MESSAGES & SMB ECHOES ======
  for (const m of allMessages) {
    try {
      const connection = await resolveConnectionFromPhoneNumberId(m.phoneNumberId);
      if (!connection || !connection.clientId) {
        console.warn(`[Cloud Webhook] Mensagem para phone_number_id=${m.phoneNumberId} sem conexão/tenant cadastrado — ignorada.`);
        await supabase.from("webhook_logs").insert({
          client_id: sigResult.logClientId ?? undefined,
          instance_name: "whatsapp_cloud",
          event: "CLOUD_NO_INSTANCE",
          payload: { phone_number_id: m.phoneNumberId, message_id: m.messageId },
          created_at: new Date().toISOString(),
        }).then(() => {}, () => {});
        continue;
      }
      const instanceName = connection.instanceName;
      const clientId = String(connection.clientId);
      const fromMe = Boolean(m.fromMe);

      if (isNonPersonalDirectJid(m.remoteJid)) {
        continue;
      }

      const rawConnMode = (connection as { inboundMode?: unknown }).inboundMode;
      const inboundMode: InboundMode | undefined =
        rawConnMode !== undefined ? normalizeInboundMode(rawConnMode) : undefined;
      const access = await evaluateInboundAccess({
        clientId,
        instanceName,
        inboundMode,
        remoteJid: m.remoteJid,
        fromMe,
      });
      if (!access.allowed) {
        continue;
      }
      const accessJid = access.effectiveJid || m.remoteJid;

      // Anti-duplicação: se já temos a msg, pula
      const [{ data: dupV2 }, { data: dupLegacy }] = await Promise.all([
        supabase.from("messages").select("id").eq("message_id", m.messageId).eq("client_id", clientId).maybeSingle(),
        supabase.from("chats_dashboard").select("id").eq("message_id", m.messageId).eq("client_id", clientId).maybeSingle(),
      ]);
      if (dupV2 || dupLegacy) continue;

      // Find/create contact + session (usando helpers compartilhados + suporte a variante BR 8/9º dígito)
      let contactId: string | null = null;
      let effectiveJid: string = accessJid;
      let sessionRow: any = null;
      const [{ findOrCreateContact, findOrCreateSession, healLeadNameFromPushName }, { maskJid }] = await Promise.all([
        import("@/app/api/webhooks/shared-helpers"),
        import("@/lib/pii"),
      ]);
      try {
        const contact = await findOrCreateContact(accessJid, fromMe ? undefined : (m.pushName || undefined), clientId);
        if (contact?.id) {
          const resolvedContactId = String(contact.id);
          contactId = resolvedContactId;
          if ((contact as { remote_jid?: string | null }).remote_jid) {
            effectiveJid = String((contact as { remote_jid?: string | null }).remote_jid);
          }
          sessionRow = await findOrCreateSession(resolvedContactId, instanceName, effectiveJid, clientId);
          // Garante vínculo do agente da conexão se a sessão acabou de nascer sem agent_id
          if (sessionRow && !sessionRow.agent_id) {
            const ch = await resolveChannel(instanceName);
            if (ch.agent_id) {
              sessionRow.agent_id = ch.agent_id;
              await supabase
                .from("sessions")
                .update({ agent_id: ch.agent_id })
                .eq("id", sessionRow.id)
                .eq("client_id", clientId);
            }
          }
        }
        if (!fromMe && m.pushName) {
          await healLeadNameFromPushName(effectiveJid, m.pushName, clientId);
        }
      } catch (sErr: unknown) {
        console.warn("[Cloud Webhook] contact/session falhou (não-fatal):", sErr instanceof Error ? sErr.message : String(sErr));
      }

      // Verifica se grupos estão desativados para este agente.
      const groupDisabled = sessionRow?.agent_id
        ? await shouldSkipGroupActions(m.remoteJid, sessionRow.agent_id)
        : false;

      const transcriptionMethod = sessionRow?.agent_id
        ? await getTranscriptionMethod(sessionRow.agent_id)
        : "auto";

      // Classifica sender (inclui smb_message_echoes / fromMe com proteção anti-eco da IA)
      const isMediaType = ["image", "audio", "video", "document"].includes(m.type);
      const rawTextForEcho = m.text || m.caption || "";
      const safeCallRegistry = (fnName: "isAiSend" | "isManualSend", id: string): boolean => {
        try {
          const fn = manualSendRegistry[fnName];
          return typeof fn === "function" ? fn(id) : false;
        } catch {
          return false;
        }
      };
      const safePendingText = (): boolean => {
        try {
          return typeof manualSendRegistry.isPendingAutomatedSend === "function"
            ? manualSendRegistry.isPendingAutomatedSend(instanceName, effectiveJid, rawTextForEcho)
            : false;
        } catch {
          return false;
        }
      };
      const safePendingMedia = (): boolean => {
        try {
          return typeof manualSendRegistry.isPendingAutomatedMedia === "function"
            ? manualSendRegistry.isPendingAutomatedMedia(instanceName, effectiveJid)
            : false;
        } catch {
          return false;
        }
      };
      const isAutomatedEcho =
        fromMe &&
        (safeCallRegistry("isAiSend", m.messageId) ||
          (Boolean(rawTextForEcho) && safePendingText()) ||
          (isMediaType && safePendingMedia()));
      const sender: "customer" | "ai" | "human" = !fromMe
        ? "customer"
        : isAutomatedEcho
          ? "ai"
          : safeCallRegistry("isManualSend", m.messageId)
            ? "human"
            : "human";

      // Conteúdo: text direto, ou caption, ou placeholder de mídia
      let content: string = m.text || m.caption || "";
      let mediaUrl: string | null = null;
      let effectiveMime: string | null = null;
      // Provider da transcrição (UI only — badge no chat; nunca vai pro agente).
      let transcribeProvider: string | null = null;

      // SaaS cost & status guard: conta inativa ou acima da cota mensal não gasta IA.
      const clientActive = await isClientActiveCached(clientId);
      const adminTenant = clientActive ? await isClientAdminCached(clientId) : false;
      const aiQuotaResult = !clientActive
        ? { allowed: false, reason: "Conta desativada" }
        : adminTenant
          ? { allowed: true }
          : await guardTenantAiQuota(clientId, false);
      const aiQuotaAllowed = aiQuotaResult.allowed;

      // ===== Mídia: baixar + transcrever/descrever ANTES de salvar (o chat só mostra
      // o áudio já transcrito ou imagem/doc descrito; placeholder apenas se falhou) =====
      if (m.mediaId && !groupDisabled && (m.type === "audio" || m.type === "image" || m.type === "document" || m.type === "video")) {
        if (m.type === "audio" && transcriptionMethod === "disabled") {
          if (!content) content = "[🎤 Áudio]";
        } else {
          try {
            const ch = await resolveChannel(instanceName);
            if (ch.cloud) {
              const { base64, mimetype: fMime } = await whatsappCloud.fetchMedia(ch.cloud, m.mediaId!);
              effectiveMime = fMime;
              const {
                uploadMediaBase64,
                transcribeAudioDetailed,
                describeImage,
                describeDocument,
              } = await import("@/app/api/webhooks/shared-helpers");
              // Upload seguro compartilhado no Storage (allowlist MIME + escopo por tenant)
              mediaUrl = await uploadMediaBase64(
                base64,
                m.remoteJid,
                fMime || "application/octet-stream",
                clientId
              );
              if (m.type === "audio") {
                if (clientActive && aiQuotaAllowed) {
                  const orModels = sessionRow?.agent_id ? await getTranscriptionModels(sessionRow.agent_id) : [];
                  const det = await transcribeAudioDetailed(base64, fMime || "audio/ogg", m.messageId, transcriptionMethod, { models: orModels, clientId });
                  content = det ? `🎤 ${det.text}` : "[🎤 O cliente enviou um áudio que não consegui transcrever]";
                  if (det) transcribeProvider = det.provider;
                } else if (!content) {
                  content = "[🎤 Áudio recebido]";
                }
              } else if (m.type === "image") {
                const desc = clientActive && aiQuotaAllowed
                  ? await describeImage(base64, fMime || "image/jpeg", clientId)
                  : null;
                if (desc) {
                  content = content ? `${content}\n📷 ${desc}` : `📷 ${desc}`;
                } else if (!content) {
                  content = "[📷 Imagem]";
                }
              } else if (m.type === "document") {
                const desc = clientActive && aiQuotaAllowed
                  ? await describeDocument(base64, fMime || "application/pdf", m.fileName || null, clientId)
                  : null;
                if (desc) {
                  const docLine = `📄 ${m.fileName ? `[${m.fileName}] ` : ""}${desc}`;
                  content = content ? `${content}\n${docLine}` : docLine;
                } else if (!content) {
                  content = m.fileName ? `[📄 ${m.fileName}]` : "[📄 Documento]";
                }
              } else if (!content) {
                content = "[🎥 Vídeo]";
              }
            } else if (!content) {
              content = m.type === "audio"
                ? "[🎤 O cliente enviou um áudio que não consegui transcrever]"
                : m.type === "image"
                  ? "[📷 Imagem]"
                  : m.type === "document"
                    ? (m.fileName ? `[📄 ${m.fileName}]` : "[📄 Documento]")
                    : "[🎥 Vídeo]";
            }
          } catch (mErr: any) {
            console.warn("[Cloud Media] processamento falhou:", mErr?.message);
            if (!content) {
              content = m.type === "audio"
                ? "[🎤 O cliente enviou um áudio que não consegui transcrever]"
                : m.type === "image"
                  ? "[📷 Imagem]"
                  : m.type === "document"
                    ? (m.fileName ? `[📄 ${m.fileName}]` : "[📄 Documento]")
                    : "[🎥 Vídeo]";
            }
          }
        }
      } else if (!content && m.mediaId) {
        const placeholders: Record<string, string> = {
          image: "[📷 Imagem]",
          audio: "[🎤 Áudio]",
          video: "[🎥 Vídeo]",
          document: m.fileName ? `[📄 ${m.fileName}]` : "[📄 Documento]",
          sticker: "[Sticker]",
        };
        content = placeholders[m.type] || "[Mídia]";
      }

      // Insert chats_dashboard (UI lê isso). Duplicata (23505) = Meta reentregou
      // → NÃO dispara o agente de novo (antes virava resposta DUPLA).
      let msgDup = false;
      const { encodeTranscriptionMime } = await import("@/lib/transcription-label");
      const cloudMime = m.type === "audio" && transcribeProvider
        ? encodeTranscriptionMime(effectiveMime || m.mimetype || "audio/ogg", transcribeProvider)
        : effectiveMime || m.mimetype || null;

      const createdAtIso = new Date(m.timestamp * 1000).toISOString();
      const dashInsQuery = supabase.from("chats_dashboard").insert({
        client_id: clientId,
        instance_name: instanceName,
        message_id: m.messageId,
        remote_jid: effectiveJid,
        sender_type: sender,
        content,
        status_envio: fromMe ? "sent" : "received",
        ...(mediaUrl ? { media_url: mediaUrl } : {}),
        ...(m.type !== "text" ? { media_type: m.type } : {}),
        ...(cloudMime ? { mimetype: cloudMime } : {}),
        created_at: createdAtIso,
      });
      const dashInsRes =
        typeof (dashInsQuery as { select?: unknown }).select === "function"
          ? await dashInsQuery.select("id").single()
          : await dashInsQuery;
      const dashErr = dashInsRes.error;
      const insertedDashId = (dashInsRes.data as { id?: unknown } | null)?.id ?? null;
      if (dashErr) {
        if (dashErr.code === "23505") {
          continue;
        }
        console.warn("[Cloud Webhook] dash insert:", dashErr.message);
      } else {
        import("@/lib/realtime-hub")
          .then((mod) => {
            mod.publishTenantRealtimeEvent?.(clientId, "chats_dashboard", "INSERT", {
              ...(insertedDashId != null ? { id: insertedDashId } : {}),
              client_id: clientId,
              instance_name: instanceName,
              message_id: m.messageId,
              remote_jid: effectiveJid,
              sender_type: sender,
              content,
              status_envio: fromMe ? "sent" : "received",
              media_type: m.type !== "text" ? m.type : null,
              media_url: mediaUrl ?? null,
              mimetype: cloudMime ?? null,
              created_at: createdAtIso,
            });
          })
          .catch(() => {});
      }

      // Insert messages (V2)
      if (sessionRow?.id) {
        const { error: msgErr } = await supabase.from("messages").insert({
          client_id: clientId,
          session_id: sessionRow.id,
          remote_jid: effectiveJid,
          instance_name: instanceName,
          message_id: m.messageId,
          sender,
          content: m.text || content || null,
          media_category: m.type === "text" ? "text" : m.type,
          ...(mediaUrl ? { media_url: mediaUrl } : {}),
          mimetype: cloudMime || null,
          file_name: m.fileName || null,
          delivery_status: fromMe ? "sent" : "pending",
          created_at: new Date(m.timestamp * 1000).toISOString(),
        });
        if (msgErr) {
          if (msgErr.code === "23505") msgDup = true;
          else console.warn("[Cloud Webhook] messages insert:", msgErr.message);
        }

        // Update session
        const updPayload: Record<string, unknown> = { last_message_at: new Date().toISOString() };
        if (!fromMe) {
          updPayload.unread_count = (sessionRow.unread_count || 0) + 1;
        }
        supabase.from("sessions").update(updPayload).eq("id", sessionRow.id).eq("client_id", clientId).then(() => {
          import("@/lib/realtime-hub")
            .then((mod) => {
              mod.publishTenantRealtimeEvent?.(clientId, "sessions", "UPDATE", {
                id: sessionRow.id,
                instance_name: instanceName,
                _signal_only: true,
              });
            })
            .catch(() => {});
        }, () => {});
      }

      // (mídia já processada inline acima, antes do insert)

      // Dispara agente com texto direto (igual webhook Evolution).
      // Áudio: `content` já contém a transcrição (ou placeholder de falha).
      // Duplicata (Meta reentregou) → NÃO dispara de novo (resposta dupla).
      if (msgDup) {
        continue;
      }

      // Pausa automática humana quando operador envia via app WhatsApp Business (smb_message_echoes)
      if (fromMe && sender === "human" && sessionRow?.id) {
        try {
          let isEchoOfAi = false;
          const recentSinceIso = new Date(Date.now() - 30_000).toISOString();
          if (content) {
            const { data: recentAi } = await supabase
              .from("chats_dashboard")
              .select("id")
              .eq("remote_jid", effectiveJid)
              .eq("client_id", clientId)
              .eq("sender_type", "ai")
              .eq("content", content)
              .gte("created_at", recentSinceIso)
              .limit(1);
            isEchoOfAi = !!(recentAi && recentAi.length > 0);
          }
          if (!isEchoOfAi) {
            const botMod = await import("@/lib/bot-status");
            if (typeof botMod.applyHumanAutoPause === "function") {
              await botMod.applyHumanAutoPause(sessionRow.id, clientId);
            }
          }
        } catch (pauseErr: unknown) {
          console.warn(
            "[Cloud Webhook] auto-pausa humana falhou:",
            pauseErr instanceof Error ? pauseErr.message : String(pauseErr),
          );
        }
        continue;
      }

      if (fromMe) {
        continue;
      }

      // Opt-out universal + zera disjuntor de campanha ao receber resposta real do cliente
      let optedOutInTurn = false;
      if (!fromMe && content) {
        try {
          const { handleIncomingOptOutIfDetected } = await import("@/lib/opt-out");
          optedOutInTurn = await handleIncomingOptOutIfDetected({
            clientId,
            remoteJid: effectiveJid,
            messageText: content,
            sessionId: sessionRow?.id || null,
          });
        } catch { /* não-fatal */ }
        import("@/lib/campaign-worker")
          .then((mod) => mod.clearZeroReplyBrakeForInstance?.(instanceName))
          .catch(() => {});
      }

      if (!fromMe && m.type !== "reaction") {
        await cancelPendingFollowupsOnInbound(supabase, clientId, effectiveJid, {
          alternateJid: effectiveJid !== m.remoteJid ? m.remoteJid : null,
          targetStatus: optedOutInTurn ? "skipped" : "responded",
          includeFailedTargets: optedOutInTurn,
          reason: optedOutInTurn ? "Lead solicitou opt-out ou recusa." : "Lead respondeu no WhatsApp Cloud.",
        });
      }

      if (optedOutInTurn) {
        supabase.from("webhook_logs").insert({
          client_id: clientId,
          instance_name: instanceName,
          event: "OPT_OUT_BLOCKED_AI",
          payload: { remote_jid: maskJid(effectiveJid), session_id: sessionRow?.id || null, source: "cloud" },
          created_at: new Date().toISOString(),
        }).then(() => {}, () => {});
        if (clientId && effectiveJid) {
          import("@/lib/organizer-realtime")
            .then((m) => m.scheduleRealtimeLeadEvaluation(clientId, effectiveJid))
            .catch(() => {});
        }
      } else if (content && (m.text || m.caption || m.type === "audio" || m.type === "image" || m.type === "document") && sessionRow?.id && !groupDisabled) {
        if (!clientActive) {
          if (safeShouldLogOnce("inactive_cloud", clientId)) {
            supabase.from("webhook_logs").insert({
              client_id: clientId,
              instance_name: instanceName,
              event: "AGENT_SKIP_INACTIVE_TENANT",
              payload: { remote_jid: maskJid(effectiveJid), reason: "Conta desativada", source: "cloud" },
              created_at: new Date().toISOString(),
            }).then(() => {}, () => {});
          }
        } else if (!aiQuotaAllowed) {
          if (safeShouldLogOnce("quota_cloud", clientId)) {
            supabase.from("webhook_logs").insert({
              client_id: clientId,
              instance_name: instanceName,
              event: "AGENT_QUOTA_EXCEEDED",
              payload: {
                remote_jid: maskJid(effectiveJid),
                reason: aiQuotaResult.reason || "Limite mensal de IA do plano atingido.",
                source: "cloud",
              },
              created_at: new Date().toISOString(),
            }).then(() => {}, () => {});
          }
        } else {
        const eff = await getEffectiveStatus(sessionRow as any);
        if (eff.isActive) {
          // Precondição: sem secret interno o /api/agent/process responde 401
          // silencioso — loga o hint pra diagnóstico (paridade com webhook legado).
          const internalSecretValue = getInternalSecret();
          if (!internalSecretValue) {
            supabase.from("webhook_logs").insert({
              client_id: clientId,
              instance_name: instanceName,
              event: "AGENT_DISPATCH_NO_SECRET",
              payload: { hint: "AUTH_SECRET ou SUPABASE_SERVICE_ROLE_KEY vazio no env; /api/agent/process vai rejeitar com 401", remote_jid: maskJid(effectiveJid) },
              created_at: new Date().toISOString(),
            }).then(() => {}, () => {});
          }
          try {
            const effectiveAgentId = sessionRow?.agent_id != null ? String(sessionRow.agent_id) : null;
            const agentText = content || m.text || m.caption || "";
            let dispatchedViaQueue = false;
            if (process.env.AGENT_ASYNC_QUEUE_ENABLED === "true") {
              try {
                const { enqueueAgentJob } = await import("@/lib/agent/agent-job-queue");
                if (typeof enqueueAgentJob === "function") {
                  const qRes = await enqueueAgentJob({
                    clientId,
                    instanceName,
                    remoteJid: effectiveJid,
                    messageId: m.messageId || null,
                    payload: {
                      instanceName,
                      remoteJid: effectiveJid,
                      ...(effectiveJid !== m.remoteJid ? { alternateJid: m.remoteJid } : {}),
                      text: agentText,
                      inboundMessageType: m.type,
                      messageId: m.messageId || null,
                      sessionId: sessionRow.id,
                      ...(effectiveAgentId ? { overrideAgentId: effectiveAgentId } : {}),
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
                  ...(effectiveAgentId ? { "x-test-agent-id": effectiveAgentId } : {}),
                },
                body: JSON.stringify({
                  instanceName,
                  remoteJid: effectiveJid,
                  ...(effectiveJid !== m.remoteJid ? { alternateJid: m.remoteJid } : {}),
                  text: agentText,
                  inboundMessageType: m.type,
                  messageId: m.messageId || null,
                  sessionId: sessionRow.id,
                }),
              });
              await dispatchAgentTurnBounded(() => agentMod.POST(fakeReq));
            }
          } catch (e: unknown) {
            const errMsg = e instanceof Error ? e.message : String(e);
            console.warn("[Cloud Webhook] dispatch do agente falhou:", errMsg);
            supabase.from("webhook_logs").insert({
              client_id: clientId,
              instance_name: instanceName,
              event: "AGENT_DISPATCH_FAIL",
              payload: { remote_jid: maskJid(effectiveJid), error: errMsg, via: "direct-call" },
              created_at: new Date().toISOString(),
            }).then(() => {}, () => {});
          }
        } else {
          await supabase.from("webhook_logs").insert({
            client_id: clientId,
            instance_name: instanceName,
            event: "AGENT_SKIP_PAUSED",
            payload: { remote_jid: maskJid(effectiveJid), bot_status: sessionRow.bot_status, source: "cloud" },
            created_at: new Date().toISOString(),
          }).then(() => {}, () => {});
          if (clientId && effectiveJid) {
            import("@/lib/organizer-realtime")
              .then((m) => m.scheduleRealtimeLeadEvaluation(clientId, effectiveJid))
              .catch(() => {});
          }
        }
        }
      }

      // Marca como lida (efeito visual no app do cliente — opcional)
      try {
        const ch = await resolveChannel(instanceName);
        if (ch.cloud) await whatsappCloud.markRead(ch.cloud, m.messageId);
      } catch { /* não-fatal */ }
    } catch (err: any) {
      console.error("[Cloud Webhook] message handler falhou:", err?.message);
    }
  }

  // Meta exige 200 rápido — qualquer outro código gera retry e duplicação
  return NextResponse.json({ success: true });
}
