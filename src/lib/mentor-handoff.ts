import { supabaseAdmin } from "@/lib/supabase_admin";
import * as channel from "@/lib/channel";
import { isInstagramJid } from "@/lib/jid-utils";
import { registerPendingAutomatedSend } from "@/lib/manual-send-registry";

function isInstagramProviderSafe(provider: string | null | undefined): boolean {
  try {
    const fn = (channel as { isInstagramProvider?: (p: string | null | undefined) => boolean })
      .isInstagramProvider;
    if (typeof fn === "function") return fn(provider);
  } catch { /* mock parcial de @/lib/channel em testes */ }
  return String(provider || "").trim().toLowerCase().startsWith("instagram");
}

function isInstagramJidSafe(jid: string | null | undefined): boolean {
  if (!jid) return false;
  if (typeof isInstagramJid === "function") return isInstagramJid(jid);
  return /^(?:ig:\d{5,30}|ig-pending:[a-z0-9._]{1,30})$/i.test(String(jid).trim());
}

export interface NotifyOwnerPreviewAcceptedParams {
  clientId: string;
  contactId?: string | null;
  remoteJid: string;
  companyName?: string | null;
  instanceName: string;
  summary?: string | null;
  ownerPhone?: string | null;
  sessionId?: string | null;
  keepAiActive?: boolean;
}

export interface NotifyOwnerPreviewAcceptedResult {
  notified: boolean;
  ownerJid?: string | null;
  viaInstance?: string | null;
  reason?: string;
}

function normalizeOwnerJid(raw?: string | null): string | null {
  const digits = String(raw || "").replace(/@.*$/, "").replace(/\D/g, "");
  if (digits.length < 10) return null;
  const full = digits.startsWith("55") || digits.length > 11 ? digits : `55${digits}`;
  return `${full}@s.whatsapp.net`;
}

async function resolveOwnerNotificationTarget(
  clientId: string,
  preferredInstance: string,
  explicitOwnerPhone?: string | null,
  sourceRemoteJid?: string | null,
): Promise<{ ownerJid: string | null; viaInstance: string }> {
  let ownerRaw = explicitOwnerPhone || null;
  const sourceIsInstagram = isInstagramJidSafe(sourceRemoteJid);

  if (!ownerRaw) {
    try {
      const { data: cfgRow } = await supabaseAdmin
        .from("app_settings")
        .select("value")
        .eq("key", `mentor_handoff_config_${clientId}`)
        .maybeSingle();
      if (cfgRow?.value) {
        const parsed = JSON.parse(String(cfgRow.value)) as { owner_phone?: string; enabled?: boolean };
        if (parsed.enabled === false) return { ownerJid: null, viaInstance: preferredInstance };
        if (parsed.owner_phone) ownerRaw = parsed.owner_phone;
      }
    } catch { /* ignore */ }
  }

  let viaInstance = sourceIsInstagram ? "" : preferredInstance;
  let preferredIsInstagram = sourceIsInstagram;

  try {
    const { data: conns } = await supabaseAdmin
      .from("channel_connections")
      .select("instance_name, status, provider, provider_config")
      .eq("client_id", clientId);

    if (Array.isArray(conns)) {
      type ConnRow = {
        instance_name?: string;
        status?: string;
        provider?: string | null;
        provider_config?: Record<string, unknown> | null;
      };
      const typedConns = conns as ConnRow[];

      const preferredRow = preferredInstance
        ? typedConns.find((c) => c.instance_name === preferredInstance)
        : undefined;
      if (preferredRow && isInstagramProviderSafe(preferredRow.provider)) {
        preferredIsInstagram = true;
        viaInstance = "";
      }

      const whatsappConnected = typedConns.filter((c) => {
        if (isInstagramProviderSafe(c.provider)) return false;
        const st = String(c.status || "").toLowerCase();
        return st === "open" || st === "connected" || st === "online";
      });

      if (!ownerRaw) {
        for (const c of typedConns) {
          const pCfg = c.provider_config;
          const p = pCfg?.owner_alert_phone || pCfg?.alert_phone;
          if (p) {
            ownerRaw = String(p);
            break;
          }
        }
      }

      // Trap #22: se a conversa ocorreu no Instagram (JID ou provider IG), resolver explicitamente
      // uma conexão WhatsApp aberta do tenant para notificar o dono (nunca enviar @s.whatsapp.net no canal IG).
      if ((!viaInstance || preferredIsInstagram) && whatsappConnected[0]?.instance_name) {
        viaInstance = String(whatsappConnected[0].instance_name);
      }
    }
  } catch { /* ignore */ }

  return {
    ownerJid: normalizeOwnerJid(ownerRaw),
    viaInstance: preferredIsInstagram ? viaInstance : viaInstance || preferredInstance,
  };
}

/**
 * Marca o aceite de prévia no lead/contato, pausa a IA (`paused_manual`) para que o humano
 * faça o envio da prévia + fechamento X1 sem interferência, e envia alerta WhatsApp ao dono.
 */
export async function notifyOwnerPreviewAccepted(
  params: NotifyOwnerPreviewAcceptedParams
): Promise<NotifyOwnerPreviewAcceptedResult> {
  const {
    clientId,
    contactId,
    remoteJid,
    companyName,
    instanceName,
    summary,
    ownerPhone,
    sessionId,
    keepAiActive = false,
  } = params;
  const nowIso = new Date().toISOString();

  // 1. Carimba preview_accepted_at no contato (ignora silenciosamente se migration 031 não foi aplicada)
  if (contactId) {
    try {
      await supabaseAdmin
        .from("contacts")
        .update({ preview_accepted_at: nowIso, updated_at: nowIso })
        .eq("id", contactId)
        .eq("client_id", clientId);
    } catch { /* fail-open sem 031 */ }
  } else if (remoteJid) {
    try {
      await supabaseAdmin
        .from("contacts")
        .update({ preview_accepted_at: nowIso, updated_at: nowIso })
        .eq("remote_jid", remoteJid)
        .eq("client_id", clientId);
    } catch { /* fail-open sem 031 */ }
  }

  // 2. Garante IA pausada para handoff X1 humano (ou mantém ativa em modo closer autônomo)
  if (sessionId && !keepAiActive) {
    try {
      await supabaseAdmin
        .from("sessions")
        .update({
          bot_status: "paused_manual",
          paused_by: "sarah_preview_accepted",
          paused_at: nowIso,
          updated_at: nowIso,
        })
        .eq("id", sessionId)
        .eq("client_id", clientId);
    } catch { /* non-fatal */ }
  }

  const target = await resolveOwnerNotificationTarget(clientId, instanceName, ownerPhone, remoteJid);
  if (!target.ownerJid || !target.viaInstance) {
    return {
      notified: false,
      reason: !target.ownerJid ? "owner_phone_not_configured" : "no_whatsapp_connection_for_handoff",
    };
  }

  const fromInstagram = isInstagramJidSafe(remoteJid);
  const leadIdentifier = remoteJid.replace(/@.*$/, "");
  const labelEmpresa = String(companyName || "").trim() || leadIdentifier;
  const alertLines = [
    keepAiActive ? `🤖 *NOVA PRÉVIA ACEITA — MODO AUTÔNOMO*` : `🔔 *NOVA PRÉVIA ACEITA — MODO X1*`,
    `🏢 Empresa: *${labelEmpresa}*`,
    fromInstagram ? `📸 Instagram do Lead: ${leadIdentifier}` : `📱 WhatsApp do Lead: ${leadIdentifier}`,
    fromInstagram ? `📡 Canal origem: Instagram (${instanceName})` : `📡 Chip: ${instanceName}`,
    summary ? `📝 Resumo: ${summary.slice(0, 220)}` : "",
    keepAiActive
      ? `✅ Prévia colocada na fila autônoma e IA mantida ativa até a entrega/reunião de 15 min.`
      : `👉 A IA foi pausada neste lead. Gere e agende a prévia no painel (Prospecção Sites) e assuma no X1!`,
  ].filter(Boolean);

  const message = alertLines.join("\n");
  try {
    registerPendingAutomatedSend(target.viaInstance, target.ownerJid, message);
    await channel.sendMessage(target.ownerJid, message, target.viaInstance);
    return {
      notified: true,
      ownerJid: target.ownerJid,
      viaInstance: target.viaInstance,
    };
  } catch (err: unknown) {
    return {
      notified: false,
      ownerJid: target.ownerJid,
      viaInstance: target.viaInstance,
      reason: err instanceof Error ? err.message : String(err),
    };
  }
}

export interface NotifyOwnerPreviewOpenedParams {
  clientId: string;
  remoteJid: string;
  companyName?: string | null;
  instanceName?: string | null;
  previewUrl?: string | null;
  openCount?: number;
  isReopen?: boolean;
  ownerPhone?: string | null;
}

export interface NotifyOwnerPreviewOpenedResult {
  notified: boolean;
  ownerJid?: string | null;
  viaInstance?: string | null;
  reason?: string;
}

/**
 * Envia alerta imediato no WhatsApp do dono quando um lead abre (ou reabre) o link da prévia.
 */
export async function notifyOwnerPreviewOpened(
  params: NotifyOwnerPreviewOpenedParams
): Promise<NotifyOwnerPreviewOpenedResult> {
  const {
    clientId,
    remoteJid,
    companyName,
    instanceName = "",
    previewUrl,
    openCount = 1,
    isReopen = false,
    ownerPhone,
  } = params;

  const target = await resolveOwnerNotificationTarget(
    clientId,
    String(instanceName || ""),
    ownerPhone,
    remoteJid,
  );
  if (!target.ownerJid || !target.viaInstance) {
    return {
      notified: false,
      reason: !target.ownerJid ? "owner_phone_not_configured" : "no_whatsapp_connection_for_handoff",
    };
  }

  const fromInstagram = isInstagramJidSafe(remoteJid);
  const leadPhone = String(remoteJid || "").replace(/@.*$/, "");
  const labelEmpresa = String(companyName || "").trim() || leadPhone || "Lead";
  const headline = isReopen
    ? `👀 *LEAD REABRIU A PRÉVIA (${openCount}ª vez)!*`
    : `🔥 *LEAD ABRIU A PRÉVIA AGORA!*`;

  const alertLines = [
    headline,
    `🏢 Empresa: *${labelEmpresa}*`,
    leadPhone
      ? fromInstagram
        ? `📸 Instagram do Lead: ${leadPhone}`
        : `📱 WhatsApp do Lead: ${leadPhone}`
      : "",
    previewUrl ? `🔗 Prévia: ${previewUrl}` : "",
    `👉 Momento quente! Chame agora no X1 enquanto o lead está vendo o site.`,
  ].filter(Boolean);

  const message = alertLines.join("\n");
  try {
    registerPendingAutomatedSend(target.viaInstance, target.ownerJid, message);
    await channel.sendMessage(target.ownerJid, message, target.viaInstance);
    return {
      notified: true,
      ownerJid: target.ownerJid,
      viaInstance: target.viaInstance,
    };
  } catch (err: unknown) {
    return {
      notified: false,
      ownerJid: target.ownerJid,
      viaInstance: target.viaInstance,
      reason: err instanceof Error ? err.message : String(err),
    };
  }
}
