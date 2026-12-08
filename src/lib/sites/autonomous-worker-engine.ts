import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { supabaseAdmin } from "@/lib/supabase_admin";
import { logTokenUsage } from "@/lib/token-usage";
import { provisionLeadWorkspace } from "./workspace-provisioner";
import { correctSiteQuality, generateSiteWithAutoCorrection } from "./site-generation-loop";
import { deleteVercelDeploymentAndProject, deployToVercel, type VercelBuildStage } from "./vercel-deployer";
import { inspectAutonomousSitePreview, type TripleQAReport } from "./qa-inspector";
import {
  formatAutonomousProviderLabel,
  isModelCompatibleWithOpenCode,
  resolveAutonomousPreviewModels,
  resolveInternalBridgeBaseUrl,
  type ResolvedAutonomousModels,
} from "./autonomous-models";
import { uploadPreviewZipArchive } from "./preview-archive";
import {
  appendPreviewHistory,
  patchLeadBusinessDetails,
  updatePreviewJobStage,
  writeAutonomousWorkerHeartbeat,
  type PreviewArchiveMetadata,
  type PreviewStageKey,
  type WorkerPreflightSnapshot,
} from "./worker-telemetry";
import { signOpenCodeBridgeToken } from "./opencode-bridge-auth";
import type { OpenCodeBridgeConfig } from "./opencode-runner";
import { renderTemplate } from "@/lib/template-vars";
import { DEFAULT_SITE_PREVIEW_PING_MESSAGE } from "./agreement-detector";
import { isSitePreviewAllowedForLead, resolveSitePreviewPolicyForLeads } from "./preview-policy";
import { isInstagramJid } from "@/lib/jid-utils";
import { isInstagramProvider } from "@/lib/providers/types";
import { isClientAdminCached } from "@/lib/saas-limits";
import { guardTenantAiQuota } from "@/lib/ai-quota-guard";
import { registerAiSend, registerPendingAutomatedSend } from "@/lib/manual-send-registry";
import {
  createTrackedPreviewUrl,
  PREVIEW_TRACK_PREFIX,
  type PreviewTrackRecord,
} from "@/lib/preview-tracking";
import {
  buildDefaultPreviewDeliveryMessage,
  calculatePreviewDeliverySchedule,
  enqueueScheduledPreviewDelivery,
  type PreviewDeliveryMode,
  type PreviewDeliveryTiming,
} from "@/lib/preview-delivery-queue";
import * as mentorHandoff from "@/lib/mentor-handoff";
import {
  canDispatchOnInstance,
  recordMessageAck,
  reserveOutboundSlot,
  type GovernorDispatchKind,
  type ReserveSlotResult,
} from "@/lib/warmup/chip-reputation-governor";
import { loadMetaChipStateMap } from "@/lib/warmup/meta-trust-engine";

export interface AutonomousWorkerOptions {
  pollIntervalMs?: number;
  maxAttempts?: number;
  signal?: AbortSignal;
}

function isInstagramJidSafe(jid: string | null | undefined): boolean {
  if (!jid) return false;
  if (typeof isInstagramJid === "function") return isInstagramJid(jid);
  return /^(?:ig:\d{5,30}|ig-pending:[a-z0-9._]{1,30})$/i.test(String(jid).trim());
}

function getErrorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err ?? "");
}

function isMissingColumnError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const e = err as { code?: unknown; message?: unknown };
  const code = String(e.code || "");
  const msg = String(e.message || "").toLowerCase();
  return code === "42703" || code === "PGRST204" || msg.includes("does not exist") || msg.includes("schema cache");
}

function resolveLeadRemoteJid(lead: Record<string, unknown>): string | null {
  const rawRemoteJid = typeof lead.remoteJid === "string" ? lead.remoteJid.trim() : "";
  const rawIgScoped = typeof lead.ig_scoped_id === "string" ? lead.ig_scoped_id.trim() : "";

  if (rawRemoteJid) {
    if (/^ig-pending:/i.test(rawRemoteJid) && rawIgScoped) {
      return `ig:${rawIgScoped.replace(/^ig:/i, "")}`;
    }
    if (rawRemoteJid.includes("@") || isInstagramJidSafe(rawRemoteJid)) {
      return rawRemoteJid;
    }
  }

  if (rawIgScoped) {
    return `ig:${rawIgScoped.replace(/^ig:/i, "")}`;
  }

  if (typeof lead.telefone === "string") {
    const digits = lead.telefone.replace(/\D/g, "");
    if (digits.length >= 10) {
      return `${digits}@s.whatsapp.net`;
    }
  }

  return null;
}

async function isWorkerInstanceGovernedByMeta(
  clientId: string,
  instanceName: string,
  supabase = supabaseAdmin,
): Promise<boolean> {
  if (!clientId || !instanceName) return false;
  try {
    const metaMap = await loadMetaChipStateMap(clientId).catch(() => null);
    if (metaMap && metaMap[instanceName]) return true;
  } catch {
    // fallback para tabela
  }
  if (!supabase) return false;
  try {
    const { data } = await supabase
      .from("whatsapp_warmup_configs")
      .select("instance_name")
      .eq("client_id", clientId)
      .eq("instance_name", instanceName)
      .maybeSingle();
    const row = Array.isArray(data) ? data[0] : data;
    return Boolean((row as { instance_name?: string | null } | null)?.instance_name);
  } catch {
    return false;
  }
}

async function insertWorkerChatDashboardSafe(
  supabase: NonNullable<typeof supabaseAdmin>,
  payload: Record<string, unknown>,
): Promise<void> {
  const { error } = await supabase.from("chats_dashboard").insert(payload);
  if (error && isMissingColumnError(error)) {
    const fallback = { ...payload };
    delete fallback.is_from_me;
    delete fallback.channel;
    await supabase.from("chats_dashboard").insert(fallback);
  }
}

async function dispatchWorkerActiveMessage(params: {
  supabase: NonNullable<typeof supabaseAdmin>;
  clientId: string;
  remoteJid: string;
  instanceName: string;
  text: string;
  kind: GovernorDispatchKind;
  fallbackMsgPrefix: string;
  skipSend?: boolean;
}): Promise<{ msgId: string; isInstagramSend: boolean }> {
  const { supabase, clientId, remoteJid, instanceName, text, kind, fallbackMsgPrefix, skipSend } = params;
  const isInstagramSend = isInstagramJidSafe(remoteJid);
  const fallbackMsgId = `${fallbackMsgPrefix}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;

  if (skipSend) {
    return { msgId: fallbackMsgId, isInstagramSend };
  }

  let outboundSlot: ReserveSlotResult | null = null;
  const governedByMeta = !isInstagramSend
    ? await isWorkerInstanceGovernedByMeta(clientId, instanceName, supabase)
    : false;

  try {
    if (governedByMeta) {
      const govDecision = await canDispatchOnInstance({
        clientId,
        instanceName,
        kind,
      });
      if (!govDecision.allowed) {
        throw new Error(govDecision.reason || `Chip bloqueado pelo governador (${govDecision.fsmState})`);
      }
      outboundSlot = await reserveOutboundSlot({
        clientId,
        instanceName,
        kind,
        remoteJid,
      });
      if (!outboundSlot.granted) {
        throw new Error(outboundSlot.reason || `Slot de envio indisponível em ${instanceName}`);
      }
    }

    try {
      registerPendingAutomatedSend(instanceName, remoteJid, text);
    } catch {
      // registro best-effort
    }

    const { sendMessage } = await import("@/lib/channel");
    const sendRes = await sendMessage(remoteJid, text, instanceName);
    if (sendRes && sendRes.ok === false) {
      throw new Error(sendRes.error || "Falha no envio de mensagem ativa pelo worker.");
    }

    const providerMsgId =
      typeof sendRes?.messageId === "string" && sendRes.messageId.trim()
        ? sendRes.messageId.trim()
        : fallbackMsgId;

    try {
      registerAiSend(providerMsgId);
    } catch {
      // registro best-effort
    }

    if (governedByMeta) {
      await recordMessageAck({
        clientId,
        instanceName,
        messageId: providerMsgId,
        remoteJid,
        ackLevel: "sent",
      }).catch(() => null);
    }

    return { msgId: providerMsgId, isInstagramSend };
  } finally {
    outboundSlot?.release();
  }
}

/**
 * Resolve a melhor instância conectada (WhatsApp ou Instagram) para comunicar com o lead.
 */
export async function resolveInstanceForLead(
  remoteJid?: string | null,
  clientId?: string | null,
  supabase = supabaseAdmin
): Promise<string | null> {
  if (!supabase || !clientId) return null;
  const wantsInstagram = isInstagramJidSafe(remoteJid);

  // 1. Tenta a instância do histórico recente desta conversa no mesmo tenant
  if (remoteJid) {
    const { data: lastChat } = await supabase
      .from("chats_dashboard")
      .select("instance_name")
      .eq("remote_jid", remoteJid)
      .eq("client_id", clientId)
      .not("instance_name", "is", null)
      .order("created_at", { ascending: false })
      .limit(1)
      .maybeSingle();

    if (lastChat?.instance_name) {
      const { data: chatConn } = await supabase
        .from("channel_connections")
        .select("instance_name, provider")
        .eq("client_id", clientId)
        .eq("instance_name", lastChat.instance_name)
        .maybeSingle();
      if (!chatConn || isInstagramProvider(chatConn.provider) === wantsInstagram) {
        return lastChat.instance_name;
      }
    }
  }

  // 2. Tenta a instância conectada compatível com o canal vinculada ao tenant em channel_connections
  const { data: conns } = await supabase
    .from("channel_connections")
    .select("instance_name, status, provider")
    .eq("client_id", clientId)
    .order("status", { ascending: false })
    .limit(20);

  if (Array.isArray(conns) && conns.length > 0) {
    type ConnCandidate = { instance_name?: string | null; status?: string | null; provider?: string | null };
    const familyMatches = (conns as ConnCandidate[]).filter((c) => {
      if (!c?.instance_name) return false;
      if (wantsInstagram) {
        return c.provider === "instagram_official";
      }
      return !isInstagramProvider(c.provider);
    });
    const openMatch = familyMatches.find((c) => {
      const st = String(c.status || "").toLowerCase();
      return st === "open" || st === "connected" || st === "online" || st === "active";
    });
    if (openMatch?.instance_name) return openMatch.instance_name;
    if (familyMatches[0]?.instance_name) return familyMatches[0].instance_name;
  }

  return null;
}

/**
 * Registra eventos em tempo real na tabela `automation_logs` para visualização ao vivo no painel de automação.
 */
export async function logAutonomousSiteEvent(
  lead: Record<string, unknown>,
  message: string,
  level: "info" | "success" | "warning" | "error" = "info",
  extraMeta?: Record<string, unknown>,
  supabase = supabaseAdmin
): Promise<void> {
  if (!supabase) return;

  const clientId = typeof lead.client_id === "string" && lead.client_id.trim() ? lead.client_id.trim() : null;
  const leadId = lead.id;

  if (!clientId) {
    console.log(`[autonomous-site-log] [${level.toUpperCase()}] ${message}`);
    return;
  }

  try {
    let autoId: string | null = null;

    // 1. Tenta extrair a automação vinculada diretamente ao lead (escopada por client_id)
    const bd =
      lead.business_details && typeof lead.business_details === "object"
        ? (lead.business_details as { _automationCapture?: { automationId?: unknown } })
        : null;
    const directAutoId = bd?._automationCapture?.automationId || lead.automation_id;
    if (typeof directAutoId === "string" && directAutoId.length > 10) {
      const { data: check } = await supabase
        .from("automations")
        .select("id")
        .eq("id", directAutoId)
        .eq("client_id", clientId)
        .maybeSingle();
      if (check?.id) {
        autoId = check.id;
      }
    }

    if (!autoId) {
      const { data: auto } = await supabase
        .from("automations")
        .select("id")
        .eq("client_id", clientId)
        .order("created_at", { ascending: false })
        .limit(1)
        .maybeSingle();

      if (auto?.id) autoId = auto.id;
    }

    if (!autoId) {
      console.log(`[autonomous-site-log] [${level.toUpperCase()}] ${message}`);
      return;
    }

    const { error: insErr } = await supabase.from("automation_logs").insert({
      automation_id: autoId,
      client_id: clientId,
      kind: "previa",
      level,
      message: String(message).slice(0, 1000),
      remote_jid: resolveLeadRemoteJid(lead),
      metadata: {
        lead_id: leadId,
        nome_negocio: lead.nome_negocio,
        link_previa: lead.link_previa,
        ...extraMeta,
      },
    });
    if (insErr) console.warn("[autonomous-worker] Erro ao gravar automation_logs:", insErr.message);
  } catch (err: unknown) {
    console.warn("[autonomous-worker] Falha ao registrar log em automation_logs:", getErrorMessage(err));
  }
}

/**
 * Envia ativamente a mensagem de "Ping de Atenção" no WhatsApp ou Instagram do lead após o site ficar pronto.
 */
export async function sendPingActiveMessage(
  lead: Record<string, unknown>,
  supabase = supabaseAdmin,
  opts?: { skipWhatsApp?: boolean }
): Promise<boolean> {
  const bd = asBusinessDetails(lead.business_details);
  const previewJob = asBusinessDetails(bd.preview_job);
  if (previewJob.testMode === true) return false;

  const remoteJid = resolveLeadRemoteJid(lead);
  const clientId = typeof lead.client_id === "string" && lead.client_id.trim() ? lead.client_id.trim() : null;
  const leadId = lead.id;

  if (!remoteJid || isSyntheticLocalJid(remoteJid) || !leadId || !clientId || !supabase) return false;

  const instanceName = await resolveInstanceForLead(remoteJid, clientId, supabase);
  if (!instanceName) {
    console.warn(`[autonomous-worker] Nenhuma instância compatível encontrada para enviar Ping ao lead #${leadId}`);
    return false;
  }

  const nome = typeof lead.nome_negocio === "string" && lead.nome_negocio.trim()
    ? lead.nome_negocio.trim()
    : "empresa";

  // Busca opções do agente vinculado para saber se envia pergunta de disponibilidade (duplo vínculo) ou o link direto
  let confirmBeforeLink = true;
  let customPingTemplate: string | null = null;

  try {
    const { data: conn } = await supabase
      .from("channel_connections")
      .select("agent_id")
      .eq("client_id", clientId)
      .eq("instance_name", instanceName)
      .maybeSingle();

    if (conn?.agent_id) {
      const { data: ag } = await supabase
        .from("agent_settings")
        .select("options")
        .eq("id", conn.agent_id)
        .eq("client_id", clientId)
        .maybeSingle();

      if (ag?.options) {
        if (typeof ag.options.site_preview_confirm_before_link === "boolean") {
          confirmBeforeLink = ag.options.site_preview_confirm_before_link;
        }
        if (typeof ag.options.site_preview_ping_message === "string" && ag.options.site_preview_ping_message.trim()) {
          customPingTemplate = ag.options.site_preview_ping_message.trim();
        }
      }
    }
  } catch (optErr: unknown) {
    console.warn(`[autonomous-worker] Aviso ao buscar config do agente para envio de prévia #${leadId}:`, getErrorMessage(optErr));
  }

  const link = String(lead.link_previa || "").trim();
  const pingText = confirmBeforeLink
    ? renderTemplate(customPingTemplate || DEFAULT_SITE_PREVIEW_PING_MESSAGE, { nome_negocio: nome })
    : `Oi! Tudo bem? Acabei de finalizar aqui no computador a prévia do site da ${nome} e já subi no ar para teste! Segue o link para dar uma olhadinha: ${link}. Me conta o que achou dessa estrutura inicial!`;

  const skipSend = opts?.skipWhatsApp || process.env.SKIP_PREVIEW_PING === "true";

  // Claim atômico de idempotência antes de disparar
  const claimIso = new Date().toISOString();
  const { data: claimed, error: claimErr } = await supabase
    .from("leads_extraidos")
    .update({ previa_ping_enviado_em: claimIso })
    .eq("id", leadId)
    .eq("client_id", clientId)
    .is("previa_ping_enviado_em", null)
    .select("id")
    .maybeSingle();

  if (claimErr || !claimed) {
    return false;
  }

  try {
    if (skipSend) {
      console.log(`[autonomous-worker] [TEST MODE] Envio real pulado para ${remoteJid}`);
    }

    const { msgId, isInstagramSend } = await dispatchWorkerActiveMessage({
      supabase,
      clientId,
      remoteJid,
      instanceName,
      text: pingText,
      kind: "preview",
      fallbackMsgPrefix: "ping",
      skipSend,
    });

    const nowIso = new Date().toISOString();
    await insertWorkerChatDashboardSafe(supabase, {
      message_id: msgId,
      remote_jid: remoteJid,
      sender_type: "ai",
      is_from_me: true,
      ...(isInstagramSend ? { channel: "instagram" } : {}),
      content: pingText,
      status_envio: "sent",
      instance_name: instanceName,
      client_id: clientId,
      created_at: nowIso,
    });

    if (!confirmBeforeLink && link) {
      await supabase
        .from("leads_extraidos")
        .update({ previa_link_enviado_em: nowIso })
        .eq("id", leadId)
        .eq("client_id", clientId);
    }

    console.log(`[autonomous-worker] 🚀 #${leadId} Ping de atenção enviado ativamente via "${instanceName}" para ${remoteJid}`);
    await logAutonomousSiteEvent(
      lead,
      `[Site IA] 📱 Ping de atenção enviado via "${instanceName}" para ${remoteJid}: "Acabei de finalizar a prévia do site da ${nome}..."`,
      "success",
      { pingText, instanceName },
      supabase
    );
    return true;
  } catch (err: unknown) {
    await supabase
      .from("leads_extraidos")
      .update({ previa_ping_enviado_em: null })
      .eq("id", leadId)
      .eq("client_id", clientId)
      .eq("previa_ping_enviado_em", claimIso);
    console.error(`[autonomous-worker] Erro ao enviar Ping de atenção para lead #${leadId}:`, getErrorMessage(err));
    return false;
  }
}

/**
 * Verifica a cadência anti-vácuo legada de 3 horas e 24 horas após o envio do link.
 * Desativada por padrão; só executa quando `AUTONOMOUS_LEGACY_3H_24H_FOLLOWUP_ENABLED === "true"`.
 */
export async function checkAndSendAutonomousFollowups(supabase = supabaseAdmin): Promise<void> {
  if (process.env.AUTONOMOUS_LEGACY_3H_24H_FOLLOWUP_ENABLED !== "true") return;
  if (!supabase) return;

  const now = Date.now();
  const THREE_HOURS_MS = 3 * 60 * 60 * 1000;
  const TWENTY_FOUR_HOURS_MS = 24 * 60 * 60 * 1000;

  // Busca leads onde link da prévia foi enviado mas sem reunião agendada
  const { data: leads, error } = await supabase
    .from("leads_extraidos")
    .select("id, remoteJid, client_id, nome_negocio, link_previa, previa_link_enviado_em, previa_fup_3h_enviado_em, previa_fup_24h_enviado_em, reuniao_agendada_em")
    .eq("previa_status", "PREVIA_PRONTA")
    .not("previa_link_enviado_em", "is", null)
    .is("reuniao_agendada_em", null);

  if (error || !leads || leads.length === 0) return;

  for (const lead of leads) {
    const linkSentAt = lead.previa_link_enviado_em ? new Date(lead.previa_link_enviado_em).getTime() : 0;
    if (!linkSentAt || isNaN(linkSentAt) || !lead.remoteJid || !lead.client_id) continue;

    const elapsed = now - linkSentAt;

    // Checa se o cliente já respondeu após o envio do link
    const { data: clientReplies } = await supabase
      .from("chats_dashboard")
      .select("id")
      .eq("remote_jid", lead.remoteJid)
      .eq("client_id", lead.client_id)
      .gt("created_at", lead.previa_link_enviado_em)
      .or("sender_type.eq.customer,sender_type.eq.client,sender_type.eq.lead")
      .limit(1);

    if (clientReplies && clientReplies.length > 0) {
      // Cliente já respondeu, não precisa de follow-up anti-vácuo
      continue;
    }

    const instanceName = await resolveInstanceForLead(lead.remoteJid, lead.client_id, supabase);
    if (!instanceName) continue;

    // Follow-up de 24h
    if (elapsed >= TWENTY_FOUR_HOURS_MS && !lead.previa_fup_24h_enviado_em) {
      const fup24hText = "Oi! Passando só pra saber se você conseguiu abrir o modelo do site no celular. Preciso saber se curtiu a ideia pra decidir se mantenho esse link de teste ativo aqui pra vocês!";
      const claimIso = new Date().toISOString();
      const { data: claimed24 } = await supabase
        .from("leads_extraidos")
        .update({ previa_fup_24h_enviado_em: claimIso })
        .eq("id", lead.id)
        .eq("client_id", lead.client_id)
        .is("previa_fup_24h_enviado_em", null)
        .select("id")
        .maybeSingle();
      if (!claimed24) continue;

      try {
        const { msgId, isInstagramSend } = await dispatchWorkerActiveMessage({
          supabase,
          clientId: lead.client_id,
          remoteJid: lead.remoteJid,
          instanceName,
          text: fup24hText,
          kind: "followup",
          fallbackMsgPrefix: "fup24h",
        });
        const nowIso = new Date().toISOString();

        await insertWorkerChatDashboardSafe(supabase, {
          message_id: msgId,
          remote_jid: lead.remoteJid,
          sender_type: "ai",
          is_from_me: true,
          ...(isInstagramSend ? { channel: "instagram" } : {}),
          content: fup24hText,
          status_envio: "sent",
          instance_name: instanceName,
          client_id: lead.client_id,
          created_at: nowIso,
        });

        console.log(`[autonomous-worker] ⏰ #${lead.id} Follow-up 24h enviado via "${instanceName}" para ${lead.remoteJid}`);
        await logAutonomousSiteEvent(
          lead,
          `[Site IA] ⏰ Follow-up 24h enviado via "${instanceName}": "Passando só pra saber se você conseguiu abrir o modelo..."`,
          "warning",
          { fup24hText, instanceName },
          supabase
        );
      } catch (err: unknown) {
        await supabase
          .from("leads_extraidos")
          .update({ previa_fup_24h_enviado_em: null })
          .eq("id", lead.id)
          .eq("client_id", lead.client_id)
          .eq("previa_fup_24h_enviado_em", claimIso);
        console.warn(`[autonomous-worker] Falha ao enviar follow-up 24h para #${lead.id}:`, getErrorMessage(err));
      }
    }
    // Follow-up de 3h
    else if (elapsed >= THREE_HOURS_MS && !lead.previa_fup_3h_enviado_em) {
      const fup3hText = "E aí, conseguiu abrir o link aí no celular ou a correria hoje tá grande?";
      const claimIso = new Date().toISOString();
      const { data: claimed3 } = await supabase
        .from("leads_extraidos")
        .update({ previa_fup_3h_enviado_em: claimIso })
        .eq("id", lead.id)
        .eq("client_id", lead.client_id)
        .is("previa_fup_3h_enviado_em", null)
        .select("id")
        .maybeSingle();
      if (!claimed3) continue;

      try {
        const { msgId, isInstagramSend } = await dispatchWorkerActiveMessage({
          supabase,
          clientId: lead.client_id,
          remoteJid: lead.remoteJid,
          instanceName,
          text: fup3hText,
          kind: "followup",
          fallbackMsgPrefix: "fup3h",
        });
        const nowIso = new Date().toISOString();

        await insertWorkerChatDashboardSafe(supabase, {
          message_id: msgId,
          remote_jid: lead.remoteJid,
          sender_type: "ai",
          is_from_me: true,
          ...(isInstagramSend ? { channel: "instagram" } : {}),
          content: fup3hText,
          status_envio: "sent",
          instance_name: instanceName,
          client_id: lead.client_id,
          created_at: nowIso,
        });

        console.log(`[autonomous-worker] ⏰ #${lead.id} Follow-up 3h enviado via "${instanceName}" para ${lead.remoteJid}`);
        await logAutonomousSiteEvent(
          lead,
          `[Site IA] ⏰ Follow-up 3h enviado via "${instanceName}": "E aí, conseguiu abrir o link aí no celular..."`,
          "info",
          { fup3hText, instanceName },
          supabase
        );
      } catch (err: unknown) {
        await supabase
          .from("leads_extraidos")
          .update({ previa_fup_3h_enviado_em: null })
          .eq("id", lead.id)
          .eq("client_id", lead.client_id)
          .eq("previa_fup_3h_enviado_em", claimIso);
        console.warn(`[autonomous-worker] Falha ao enviar follow-up 3h para #${lead.id}:`, getErrorMessage(err));
      }
    }
  }
}

export interface PreviewDeploymentMetadata {
  provider: "vercel";
  deploymentId: string | null;
  projectName: string | null;
  targetUrl: string;
  buildStage: VercelBuildStage;
  token?: string | null;
  trackedUrl?: string;
  createdAt: string;
  expiresAt: string | null;
  takedownAt?: string | null;
}

export interface ProcessSingleLeadPreviewOptions {
  supabase?: typeof supabaseAdmin;
  nowMs?: number;
  onStageChange?: (stage: PreviewStageKey, leadId: string | number, leadName: string) => Promise<void> | void;
}

export type DeliverApprovedPreviewMode = "auto" | "direct" | "ping";

export interface DeliverApprovedPreviewParams {
  clientId: string;
  leadId: string | number;
  mode?: DeliverApprovedPreviewMode;
  supabase?: typeof supabaseAdmin;
  skipWhatsApp?: boolean;
}

export interface DeliverApprovedPreviewResult {
  ok: boolean;
  status: number;
  mode: "direct" | "ping";
  message?: string;
  instanceName?: string;
  remoteJid?: string;
  error?: string;
}

export interface StartAutonomousWorkerRuntimeOptions {
  preflight?: WorkerPreflightSnapshot;
  workerId?: string;
  heartbeatIntervalMs?: number;
  supabase?: typeof supabaseAdmin;
}

export interface TakedownTickResult {
  checked: number;
  takenDown: number;
  skippedProtected: number;
}

export interface StorageGcResult {
  removedTmpDirs: number;
  removedStorageDirs: number;
  skippedProtected?: number;
}

export interface StaleLeaseReapResult {
  checked: number;
  requeued: number;
  failedPermanent: number;
}

const IN_FLIGHT_PREVIEW_STATUSES = [
  "GERANDO_WORKSPACE",
  "EXECUTANDO_OPENCODE",
  "FAZENDO_DEPLOY",
  "INSPECIONANDO_QA",
] as const;

const DEFAULT_PREVIEW_TTL_MS = 72 * 60 * 60 * 1000;
const PREVIEW_JOB_LEASE_MS = 25 * 60 * 1000;
const TMP_WORKSPACE_GC_TTL_MS = 6 * 60 * 60 * 1000;
const STORAGE_PREVIEW_GC_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Calcula o backoff de retry (tentativa 1 -> 5m, tentativa 2 -> 15m).
 */
export function computePreviewRetryBackoffMs(attempt: number): number {
  return attempt <= 1 ? 5 * 60 * 1000 : 15 * 60 * 1000;
}

function asBusinessDetails(raw: unknown): Record<string, unknown> {
  return raw && typeof raw === "object" && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)
    : {};
}

function isProtectedPreviewLeadRow(row: {
  status?: unknown;
  previa_status?: unknown;
  reuniao_agendada_em?: unknown;
}): boolean {
  const statusLower = String(row.status || "").trim().toLowerCase();
  const previaStatusLower = String(row.previa_status || "").trim().toLowerCase();
  return (
    statusLower === "fechado" ||
    statusLower === "cliente" ||
    statusLower === "reuniao_agendada" ||
    previaStatusLower === "fechado" ||
    previaStatusLower === "cliente" ||
    previaStatusLower === "reuniao_agendada" ||
    row.reuniao_agendada_em != null
  );
}

function isSyntheticLocalJid(jid: string | null | undefined): boolean {
  return typeof jid === "string" && jid.trim().toLowerCase().endsWith("@local");
}

function normalizeOwnerWhatsappJid(raw?: string | null): string | null {
  const digits = String(raw || "").replace(/@.*$/, "").replace(/\D/g, "");
  if (digits.length < 10) return null;
  const full = digits.startsWith("55") || digits.length > 11 ? digits : `55${digits}`;
  return `${full}@s.whatsapp.net`;
}

type ResolveOwnerTargetFn = (
  clientId: string,
  preferredInstance: string,
  explicitOwnerPhone?: string | null,
  sourceRemoteJid?: string | null
) => Promise<{ ownerJid: string | null; viaInstance: string }>;

async function resolveAdmWhatsAppTarget(
  supabase: NonNullable<typeof supabaseAdmin>,
  clientId: string,
  preferredInstance: string,
  sourceRemoteJid?: string | null
): Promise<{ ownerJid: string | null; viaInstance: string }> {
  const exportedResolver =
    "resolveOwnerNotificationTarget" in mentorHandoff &&
      typeof (mentorHandoff as { resolveOwnerNotificationTarget?: unknown }).resolveOwnerNotificationTarget === "function"
      ? ((mentorHandoff as { resolveOwnerNotificationTarget: ResolveOwnerTargetFn }).resolveOwnerNotificationTarget)
      : null;

  if (exportedResolver) {
    return exportedResolver(clientId, preferredInstance, null, sourceRemoteJid);
  }

  let ownerRaw: string | null = null;
  const sourceIsInstagram = isInstagramJidSafe(sourceRemoteJid);

  try {
    const { data: cfgRow } = await supabase
      .from("app_settings")
      .select("value")
      .eq("key", `mentor_handoff_config_${clientId}`)
      .maybeSingle();
    if (cfgRow?.value) {
      const parsed = JSON.parse(String(cfgRow.value)) as { owner_phone?: string; enabled?: boolean };
      if (parsed.enabled === false) return { ownerJid: null, viaInstance: preferredInstance };
      if (parsed.owner_phone) ownerRaw = parsed.owner_phone;
    }
  } catch {
    // non-fatal
  }

  let viaInstance = sourceIsInstagram ? "" : preferredInstance;
  let preferredIsInstagram = sourceIsInstagram;

  try {
    const { data: conns } = await supabase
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
      if (preferredRow && isInstagramProvider(preferredRow.provider)) {
        preferredIsInstagram = true;
        viaInstance = "";
      }

      const whatsappConnected = typedConns.filter((c) => {
        if (isInstagramProvider(c.provider)) return false;
        const st = String(c.status || "").toLowerCase();
        return st === "open" || st === "connected" || st === "online" || st === "active";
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

      if ((!viaInstance || preferredIsInstagram) && whatsappConnected[0]?.instance_name) {
        viaInstance = String(whatsappConnected[0].instance_name);
      }
    }
  } catch {
    // non-fatal
  }

  return {
    ownerJid: normalizeOwnerWhatsappJid(ownerRaw),
    viaInstance: preferredIsInstagram ? viaInstance : viaInstance || preferredInstance,
  };
}

async function notifyAdminPreviewPermanentFailure(params: {
  supabase: NonNullable<typeof supabaseAdmin>;
  lead: Record<string, unknown>;
  clientId: string;
  leadId: string | number;
  errorMessage: string;
  qaScore?: number | null;
}): Promise<boolean> {
  const { supabase, lead, clientId, leadId, errorMessage, qaScore } = params;
  const sourceRemoteJid = resolveLeadRemoteJid(lead);
  const preferredInstance = (await resolveInstanceForLead(sourceRemoteJid, clientId, supabase)) || "";

  const target = await resolveAdmWhatsAppTarget(supabase, clientId, preferredInstance, sourceRemoteJid);
  if (!target.ownerJid || !target.viaInstance) {
    return false;
  }

  const companyName =
    typeof lead.nome_negocio === "string" && lead.nome_negocio.trim()
      ? lead.nome_negocio.trim()
      : `Lead #${leadId}`;
  const appBase = String(process.env.NEXT_PUBLIC_APP_URL || process.env.APP_URL || "").trim().replace(/\/+$/, "");
  const shortcut = appBase
    ? `${appBase}/prospeccao-sites?leadId=${encodeURIComponent(String(leadId))}`
    : `/prospeccao-sites?leadId=${encodeURIComponent(String(leadId))}`;

  const lines = [
    `🚨 *FALHA DEFINITIVA NA PRÉVIA (3/3)*`,
    `🏢 Lead: *${companyName}* (#${leadId})`,
    typeof qaScore === "number" ? `📊 Score QA: *${qaScore}/100*` : "",
    `❌ Erro: ${errorMessage.slice(0, 240)}`,
    `👉 Ação rápida: revise/reprocesse no painel: ${shortcut}`,
  ].filter(Boolean);

  const text = lines.join("\n");
  try {
    registerPendingAutomatedSend(target.viaInstance, target.ownerJid, text);
    const { sendMessage } = await import("@/lib/channel");
    const res = await sendMessage(target.ownerJid, text, target.viaInstance);
    return res?.ok !== false;
  } catch {
    return false;
  }
}

interface ResolvedPreviewAgentOptions {
  deliveryTiming: PreviewDeliveryTiming;
  deliveryMode: PreviewDeliveryMode;
  closerMode: "off" | "proposal_generic" | "sites_method";
  pingMessageTemplate: string | null;
  preferredSlots?: string[];
  /** Opções cruas de `agent_settings.options` (modelos site_preview_*_model etc.). */
  rawOptions: Record<string, unknown>;
}

async function resolvePreviewAgentOptions(
  supabase: NonNullable<typeof supabaseAdmin>,
  clientId: string,
  instanceName: string | null
): Promise<ResolvedPreviewAgentOptions> {
  let options: Record<string, unknown> = {};

  try {
    let agentId: unknown = null;
    if (instanceName) {
      const { data: conn } = await supabase
        .from("channel_connections")
        .select("agent_id")
        .eq("client_id", clientId)
        .eq("instance_name", instanceName)
        .maybeSingle();
      agentId = conn?.agent_id ?? null;
    }

    if (agentId) {
      const { data: ag } = await supabase
        .from("agent_settings")
        .select("options")
        .eq("id", agentId)
        .eq("client_id", clientId)
        .maybeSingle();
      if (ag?.options && typeof ag.options === "object" && !Array.isArray(ag.options)) {
        options = ag.options as Record<string, unknown>;
      }
    } else {
      const { data: agFallback } = await supabase
        .from("agent_settings")
        .select("options")
        .eq("client_id", clientId)
        .limit(1)
        .maybeSingle();
      if (agFallback?.options && typeof agFallback.options === "object" && !Array.isArray(agFallback.options)) {
        options = agFallback.options as Record<string, unknown>;
      }
    }
  } catch {
    // defaults seguros
  }

  const rawTiming = options.site_preview_delivery_timing;
  const deliveryTiming: PreviewDeliveryTiming =
    rawTiming === "immediate" ||
      rawTiming === "same_day_afternoon" ||
      rawTiming === "next_day" ||
      rawTiming === "d_plus_2"
      ? rawTiming
      : "same_day_afternoon";

  const rawMode = options.site_preview_delivery_mode;
  const deliveryMode: PreviewDeliveryMode =
    rawMode === "direct_link"
      ? "direct_link"
      : rawMode === "ping_confirm"
        ? "ping_confirm"
        : options.site_preview_confirm_before_link === false
          ? "direct_link"
          : "ping_confirm";

  const rawCloser = options.autonomous_closer_mode;
  const closerMode: "off" | "proposal_generic" | "sites_method" =
    rawCloser === "sites_method" || rawCloser === "proposal_generic" || rawCloser === "off"
      ? rawCloser
      : "off";

  const pingMessageTemplate =
    typeof options.site_preview_ping_message === "string" && options.site_preview_ping_message.trim()
      ? options.site_preview_ping_message.trim()
      : null;

  const preferredSlots = Array.isArray(options.site_preview_preferred_slots)
    ? options.site_preview_preferred_slots.filter((s): s is string => typeof s === "string")
    : undefined;

  return {
    deliveryTiming,
    deliveryMode,
    closerMode,
    pingMessageTemplate,
    preferredSlots,
    rawOptions: options,
  };
}

async function resolveTrackedPreviewLinkForLead(params: {
  supabase: NonNullable<typeof supabaseAdmin>;
  clientId: string;
  targetUrl: string;
  remoteJid: string | null;
  leadId: string | number;
  instanceName: string | null;
  leadName: string;
}): Promise<{ finalUrl: string; token: string | null; expiresAt: string | null }> {
  let tenantHostname: string | null = null;
  try {
    const { data: domainRow } = await params.supabase
      .from("tenant_preview_domains")
      .select("hostname")
      .eq("client_id", params.clientId)
      .eq("status", "verified")
      .order("verified_at", { ascending: false })
      .limit(1)
      .maybeSingle();
    const rawHost = (domainRow as { hostname?: unknown } | null)?.hostname;
    if (typeof rawHost === "string" && /^[a-z0-9.-]+\.[a-z]{2,}$/i.test(rawHost.trim())) {
      tenantHostname = `https://${rawHost.trim().toLowerCase()}`;
    }
  } catch {
    // tabela pode não existir antes da migration 040
  }

  try {
    const tracked = await createTrackedPreviewUrl({
      clientId: params.clientId,
      targetUrl: params.targetUrl,
      remoteJid: params.remoteJid || String(params.leadId),
      leadId: params.leadId,
      instanceName: params.instanceName,
      leadName: params.leadName,
      baseUrl: tenantHostname,
    });
    if (tracked.tracked && tracked.trackedUrl) {
      return {
        finalUrl: tracked.trackedUrl,
        token: tracked.token,
        expiresAt: tracked.record?.expiresAt ?? null,
      };
    }
  } catch {
    // fallback para targetUrl direto
  }

  return {
    finalUrl: params.targetUrl,
    token: null,
    expiresAt: null,
  };
}

function buildQaIssuesSummary(qaReport: TripleQAReport): string {
  return [
    !qaReport.http.ok ? "HTTP não retornou 200" : null,
    !qaReport.css.valid ? `CSS inválido (${qaReport.css.errors.join("; ")})` : null,
    qaReport.dom.brokenImages.length > 0 ? `${qaReport.dom.brokenImages.length} imagens quebradas` : null,
    qaReport.dom.hasHorizontalOverflow ? "Overflow horizontal no mobile" : null,
    qaReport.geometry.desktop.violations.length > 0
      ? `Desktop: ${qaReport.geometry.desktop.violations.map((v) => v.code).join(", ")}`
      : null,
    qaReport.geometry.mobile.violations.length > 0
      ? `Mobile: ${qaReport.geometry.mobile.violations.map((v) => v.code).join(", ")}`
      : null,
    qaReport.score < 75 ? `Score de qualidade insuficiente (${qaReport.score}/100)` : null,
    ...(qaReport.critique.weaknesses || []).slice(0, 3),
  ]
    .filter(Boolean)
    .join("; ");
}

/**
 * Processa um único lead com status PREVIA_SOLICITADA ou PREVIA_RETRY_PENDENTE.
 */
export async function processSingleLeadPreview(
  lead: Record<string, unknown>,
  opts?: ProcessSingleLeadPreviewOptions
): Promise<boolean> {
  const db = opts?.supabase || supabaseAdmin;
  const nowMs = opts?.nowMs ?? Date.now();
  const leadId = lead.id;
  const policyClientId = typeof lead.client_id === "string" ? lead.client_id.trim() : "";
  if (!leadId || !policyClientId || !db) return false;

  const prevBusinessDetails = asBusinessDetails(lead.business_details);
  const prevPreviewJob = asBusinessDetails(prevBusinessDetails.preview_job);
  const policyRemoteJid = typeof lead.remoteJid === "string" ? lead.remoteJid : "";
  const isManualOverride = prevPreviewJob.manualOverride === true;
  const isTestMode = prevPreviewJob.testMode === true || isSyntheticLocalJid(policyRemoteJid);
  const jobOrigin: "whatsapp" | "manual" =
    prevPreviewJob.origin === "manual" || isManualOverride ? "manual" : "whatsapp";
  const requestedThemePreference: "auto" | "light" | "dark" =
    prevPreviewJob.themePreference === "light" || prevPreviewJob.themePreference === "dark"
      ? prevPreviewJob.themePreference
      : "auto";
  const requestedExtraNote =
    typeof prevPreviewJob.extraNote === "string" && prevPreviewJob.extraNote.trim()
      ? prevPreviewJob.extraNote.trim()
      : undefined;
  const rawOverrideModel =
    typeof prevPreviewJob.overrideModel === "string" ? prevPreviewJob.overrideModel.trim() : "";
  const compatibleOverrideModel =
    rawOverrideModel && isModelCompatibleWithOpenCode(rawOverrideModel).ok
      ? rawOverrideModel
      : undefined;

  // Política: leads de fluxos somente disparo (Prospecção de Sites) não geram prévia automática,
  // salvo quando iniciados manualmente pelo admin em /sites (`preview_job.manualOverride === true`).
  if (policyRemoteJid && !isManualOverride && !isSyntheticLocalJid(policyRemoteJid)) {
    const allowed = await isSitePreviewAllowedForLead(policyClientId, policyRemoteJid).catch(() => false);
    if (!allowed) {
      console.log(
        `[autonomous-worker] Lead #${leadId} ignorado: geração de prévia desativada (fluxo somente disparo).`,
      );
      await db
        .from("leads_extraidos")
        .update({ previa_status: null })
        .eq("id", leadId)
        .eq("client_id", policyClientId)
        .in("previa_status", ["PREVIA_SOLICITADA", "PREVIA_RETRY_PENDENTE"]);
      return false;
    }
  }

  // P0 #2: Verifica cota mensal de IA do tenant antes de gerar site no OpenCode
  const isAdminTenant = await isClientAdminCached(policyClientId).catch(() => false);
  const quota = await guardTenantAiQuota(policyClientId, isAdminTenant);
  if (!quota.allowed) {
    const quotaReason = quota.reason || "Limite mensal de IA do plano atingido.";
    console.warn(`[autonomous-worker] Lead #${leadId} bloqueado por cota mensal de IA (${policyClientId}): ${quotaReason}`);
    await logAutonomousSiteEvent(
      lead,
      `[Site IA] ⛔ Geração bloqueada por cota mensal de IA: ${quotaReason}`,
      "warning",
      undefined,
      db
    );
    await db
      .from("leads_extraidos")
      .update({
        previa_status: "PREVIA_FALHOU",
        previa_error: `Cota mensal de IA atingida: ${quotaReason}`,
      })
      .eq("id", leadId)
      .eq("client_id", policyClientId)
      .in("previa_status", ["PREVIA_SOLICITADA", "PREVIA_RETRY_PENDENTE"]);
    return false;
  }

  // Respeita backoff de retry quando em PREVIA_RETRY_PENDENTE
  if (lead.previa_status === "PREVIA_RETRY_PENDENTE") {
    const retryAfterRaw = prevBusinessDetails.preview_retry_after;
    if (typeof retryAfterRaw === "string" && retryAfterRaw.trim()) {
      const retryAfterMs = Date.parse(retryAfterRaw);
      if (Number.isFinite(retryAfterMs) && retryAfterMs > nowMs) {
        return false;
      }
    }
  }

  const currentAttempts = Number(lead.previa_tentativas || 0);
  if (currentAttempts >= 3) {
    const maxErr = "Limite máximo de 3 tentativas atingido.";
    await db
      .from("leads_extraidos")
      .update({
        previa_status: "PREVIA_FALHA_DEFINITIVA",
        previa_error: maxErr,
      })
      .eq("id", leadId)
      .eq("client_id", policyClientId);
    await notifyAdminPreviewPermanentFailure({
      supabase: db,
      lead,
      clientId: policyClientId,
      leadId: leadId as string | number,
      errorMessage: maxErr,
      qaScore: typeof lead.previa_qa_score === "number" ? lead.previa_qa_score : null,
    });
    return false;
  }

  // Claim atômico do lead na fila antes de iniciar geração + lease_until / heartbeat_at
  const attemptNumber = currentAttempts + 1;
  const claimNowIso = new Date(nowMs).toISOString();
  const leaseUntilIso = new Date(nowMs + PREVIEW_JOB_LEASE_MS).toISOString();
  const claimedPreviewJob: Record<string, unknown> = {
    ...prevPreviewJob,
    attempt: attemptNumber,
    origin: jobOrigin,
    testMode: isTestMode,
    current_stage: "maps_photos",
    stages: {},
    heartbeat_at: claimNowIso,
    lease_until: leaseUntilIso,
  };
  const claimedBusinessDetails: Record<string, unknown> = {
    ...prevBusinessDetails,
    preview_job: claimedPreviewJob,
  };

  const { data: claimedLead } = await db
    .from("leads_extraidos")
    .update({
      previa_status: "GERANDO_WORKSPACE",
      previa_tentativas: attemptNumber,
      business_details: claimedBusinessDetails,
    })
    .eq("id", leadId)
    .eq("client_id", policyClientId)
    .in("previa_status", ["PREVIA_SOLICITADA", "PREVIA_RETRY_PENDENTE"])
    .lt("previa_tentativas", 3)
    .select("id")
    .maybeSingle();

  if (!claimedLead) {
    return false;
  }

  const nome = typeof lead.nome_negocio === "string" ? lead.nome_negocio : "Empresa";
  const niche = typeof lead.ramo_negocio === "string" ? lead.ramo_negocio : "Serviços Locais";
  const leadIdKey = leadId as string | number;
  console.log(`[autonomous-worker] Iniciando geração autônoma para lead #${leadId} ("${nome}", tentativa ${attemptNumber}/3)`);
  await logAutonomousSiteEvent(lead, `[Site IA] 🚀 Iniciando pipeline autônomo para #${leadId} ("${nome}") [tentativa ${attemptNumber}/3]`, "info", undefined, db);

  let activeStage: PreviewStageKey = "maps_photos";
  const reportStage = async (
    stage: PreviewStageKey,
    status: "pending" | "running" | "done" | "error" | "skipped",
    detail?: string,
    meta?: Record<string, unknown>,
    extraJobFields?: Record<string, unknown>
  ): Promise<void> => {
    activeStage = stage;
    await updatePreviewJobStage(
      leadIdKey,
      policyClientId,
      stage,
      { status, detail, meta, extraJobFields },
      { supabase: db }
    ).catch(() => null);
    if (opts?.onStageChange) {
      await Promise.resolve(opts.onStageChange(stage, leadIdKey, nome)).catch(() => null);
    }
  };

  // Resolve opções do agente + modelos autônomos (build/repair/qa) + token efêmero do bridge OpenCode
  let earlyInstanceName: string | null = null;
  let earlyAgentOptions: ResolvedPreviewAgentOptions | null = null;
  try {
    const rawTargetJid = resolveLeadRemoteJid(lead);
    const lookupJid = rawTargetJid && !isSyntheticLocalJid(rawTargetJid) ? rawTargetJid : null;
    earlyInstanceName = await resolveInstanceForLead(lookupJid, policyClientId, db);
    earlyAgentOptions = await resolvePreviewAgentOptions(db, policyClientId, earlyInstanceName);
  } catch {
    earlyAgentOptions = null;
  }
  const autonomousModels: ResolvedAutonomousModels = await resolveAutonomousPreviewModels({
    clientId: policyClientId,
    agentOptions: earlyAgentOptions?.rawOptions ?? null,
    ...(compatibleOverrideModel ? { overrideBuildModel: compatibleOverrideModel } : {}),
  });
  let bridgeConfig: OpenCodeBridgeConfig | undefined;
  if (autonomousModels.compatible) {
    bridgeConfig = {
      baseUrl: resolveInternalBridgeBaseUrl(),
      token: signOpenCodeBridgeToken(
        {
          jobId: `${String(leadId)}-${attemptNumber}`,
          clientId: policyClientId,
          models: {
            build: autonomousModels.buildModelRef,
            repair: autonomousModels.repairModelRef,
            small: autonomousModels.smallModelRef,
          },
        },
        90 * 60_000,
      ),
      buildModelRef: autonomousModels.buildModelRef,
      repairModelRef: autonomousModels.repairModelRef,
      smallModelRef: autonomousModels.smallModelRef,
      providerLabel: autonomousModels.providerLabel,
    };
  } else {
    console.warn(
      `[autonomous-worker] #${leadId} Modelos autônomos incompatíveis com OpenCode: ${autonomousModels.reason || "sem modelo configurado"}`,
    );
  }

  await patchLeadBusinessDetails(
    leadIdKey,
    policyClientId,
    (current) => ({
      ...current,
      preview_job: {
        ...asBusinessDetails(current.preview_job),
        modelUsed: autonomousModels.buildModelRef || null,
      },
    }),
    { supabase: db }
  ).catch(() => null);

  let workspaceDir: string | null = null;
  let lastQaReport: TripleQAReport | null = null;
  let hasRecoverableHtml = false;
  const backupDir = path.resolve(process.cwd(), "storage", "previews", String(leadId));

  try {
    if (!bridgeConfig && !process.env.ROUTER_BASE_URL?.trim()) {
      throw new Error(
        autonomousModels.reason ||
        "Nenhum modelo de IA compatível configurado para prévias autônomas."
      );
    }

    await logAutonomousSiteEvent(lead, `[Site IA] 📁 Montando workspace temporário e baixando fotos do Google Maps...`, "info", undefined, db);

    // 2. Monta Workspace (download de fotos Maps + IG + WA + catálogo + contact sheets + marca/logo + WhatsApp + TXT)
    const brandAnalysisModelRef =
      autonomousModels.qaModelRef ||
      autonomousModels.smallModelRef ||
      autonomousModels.buildModelRef ||
      undefined;
    const workspace = await provisionLeadWorkspace({
      lead,
      supabaseClient: db,
      brandAnalysisModelRef,
      themePreference: requestedThemePreference,
      extraNote: requestedExtraNote,
      onStage: async (stage, status, detail, meta) => {
        await reportStage(stage, status, detail, meta);
      },
    });
    workspaceDir = workspace.workspaceDir;

    if (workspace.brandSummary) {
      await patchLeadBusinessDetails(
        leadIdKey,
        policyClientId,
        (current) => ({
          ...current,
          preview_brand: workspace.brandSummary,
        }),
        { supabase: db }
      ).catch(() => null);
    }

    const brandNote = workspace.brandIdentity
      ? `logo=${workspace.brandIdentity.logo.found ? `${workspace.brandIdentity.logo.fileName} (${workspace.brandIdentity.logo.treatment})` : "tipográfica"}, paleta=${workspace.brandIdentity.palette.source}/${workspace.brandIdentity.palette.mode} (${workspace.brandIdentity.palette.seedHex})`
      : "paleta padrão";
    console.log(`[autonomous-worker] #${leadId} Workspace montado: ${workspace.photosCount} fotos em ${workspace.workspaceDir} | ${brandNote}`);
    await logAutonomousSiteEvent(lead, `[Site IA] 🧠 Briefing pronto: ${workspace.photosCount} foto(s) + marca analisada (${brandNote})`, "info", undefined, db);

    // 3. Executa OpenCode CLI headless com a Skill Impeccable (reaproveitando HTML em retry quando existir)
    const execHeartbeat = new Date().toISOString();
    await reportStage(
      "opencode",
      "running",
      `Gerando site com ${autonomousModels.buildModelRef || "OpenCode"}...`,
      { model: autonomousModels.buildModelRef || null },
      {
        heartbeat_at: execHeartbeat,
        lease_until: new Date(Date.now() + PREVIEW_JOB_LEASE_MS).toISOString(),
      }
    );
    await db
      .from("leads_extraidos")
      .update({ previa_status: "EXECUTANDO_OPENCODE" })
      .eq("id", leadId)
      .eq("client_id", policyClientId);

    let reusedHtmlPassed = false;
    let opencodeAttempts = 1;
    let opencodeDurationMs = 0;
    let detectorClean: boolean | null = null;
    if (attemptNumber > 1 && prevPreviewJob.has_recoverable_html === true) {
      const backupIndex = path.join(backupDir, "index.html");
      const hasBackup = await fs.stat(backupIndex).then((s) => s.isFile()).catch(() => false);
      if (hasBackup) {
        try {
          await fs.cp(backupDir, workspace.workspaceDir, { recursive: true });
          const repairAttempt = await correctSiteQuality({
            workspaceDir: workspace.workspaceDir,
            leadName: nome,
            niche,
            maxLoops: 2,
            bridge: bridgeConfig,
          });
          if (repairAttempt.success) {
            reusedHtmlPassed = true;
            hasRecoverableHtml = true;
            opencodeAttempts = repairAttempt.attempts || 1;
          }
        } catch {
          // fallback para geração completa abaixo
        }
      }
    }

    if (!reusedHtmlPassed) {
      console.log(`[autonomous-worker] #${leadId} Executando OpenCode CLI headless...`);
      await logAutonomousSiteEvent(lead, `[Site IA] 💻 Executando OpenCode CLI headless com Skill Impeccable + gate de layout (Desktop 1440x900 / Mobile 375x812)...`, "info", undefined, db);
      const generation = await generateSiteWithAutoCorrection({
        workspaceDir: workspace.workspaceDir,
        leadName: nome,
        niche,
        timeoutMs: 1_500_000,
        bridge: bridgeConfig,
        onLog: (line) => {
          const trimmed = line.trim();
          if (
            trimmed.startsWith("[OpenCode]") ||
            trimmed.startsWith("[Impeccable Detector]") ||
            trimmed.startsWith("[CSS Validator]") ||
            trimmed.startsWith("[Quality Gate]") ||
            trimmed.includes("anti-pattern") ||
            trimmed.includes("clean") ||
            trimmed.includes("error") ||
            trimmed.includes("Error") ||
            trimmed.includes("done") ||
            trimmed.includes("create") ||
            trimmed.includes("write")
          ) {
            console.log(`[opencode-log] #${leadId}:`, trimmed.slice(0, 200));
          }
        },
      });
      const runResult = generation.run;
      opencodeAttempts = generation.attempts;
      opencodeDurationMs = runResult.durationMs;

      if (generation.usage && generation.usage.totalTokens > 0) {
        await logTokenUsage({
          source: "other",
          sourceId: String(leadId),
          sourceLabel: "Autonomous Site Worker",
          clientId: policyClientId,
          model: generation.usage.model || autonomousModels.buildModelRef,
          provider: formatAutonomousProviderLabel(generation.usage.model || autonomousModels.buildModelRef),
          promptTokens: generation.usage.promptTokens,
          completionTokens: generation.usage.completionTokens,
          totalTokens: generation.usage.totalTokens,
          cachedTokens: generation.usage.cachedTokens,
          costUsd: generation.usage.costUsd,
          metadata: {
            feature: "autonomous-site-worker",
            stage: "opencode-generation",
            lead_id: leadId,
            attempts: generation.attempts,
          },
        });
      }

      if (!runResult.success) {
        throw new Error(`OpenCode falhou: ${runResult.error || "index.html não gerado"}`);
      }

      // Se gerou HTML mas reprovou no gate local, preserva HTML e tenta correção antes de abortar
      const generatedHtmlExists = await fs
        .stat(path.join(workspace.workspaceDir, "index.html"))
        .then((s) => s.isFile())
        .catch(() => false);
      if (generatedHtmlExists) {
        hasRecoverableHtml = true;
      }

      console.log(`[autonomous-worker] #${leadId} OpenCode concluiu (${generation.attempts} execução(ões), ${runResult.generatedFiles.join(", ")}) em ${Math.round(runResult.durationMs / 1000)}s`);
      await logAutonomousSiteEvent(lead, `[Site IA] 🎨 Código gerado em ${generation.attempts} execução(ões) (${runResult.generatedFiles.join(", ") || "index.html"})`, "success", undefined, db);

      if (!generation.success) {
        if (generatedHtmlExists) {
          await fs.mkdir(backupDir, { recursive: true }).catch(() => { });
          await fs.cp(workspace.workspaceDir, backupDir, { recursive: true }).catch(() => { });
        }
        const summary = generation.violations.slice(0, 8).map((v) => `[${v.code}] ${v.message}`).join(" | ");
        console.warn(`[autonomous-worker] #${leadId} ❌ Gate de qualidade reprovou o site (deploy bloqueado): ${summary}`);
        await logAutonomousSiteEvent(lead, `[Site IA] ❌ Gate de CSS/layout reprovou após ${generation.attempts} tentativa(s). Deploy bloqueado: ${summary}`, "error", undefined, db);
        throw new Error(`Gate de qualidade reprovou o site: ${generation.violations.map((v) => v.code).join(", ")}`);
      }

      console.log(`[autonomous-worker] #${leadId} ✅ Gate pré-deploy aprovado: CSS válido + geometria Desktop/Mobile + movimento`);
      await logAutonomousSiteEvent(lead, `[Site IA] ✅ Gate pré-deploy aprovado (CSS válido, geometria Desktop/Mobile e animações presentes)`, "success", undefined, db);

      if (generation.detector) {
        const detector = await Promise.resolve(generation.detector);
        detectorClean = detector.clean;
        if (detector.clean) {
          console.log(`[autonomous-worker] #${leadId} 🛡️ Impeccable Detector: 100% LIMPO (Zero anti-patterns detectados)`);
          await logAutonomousSiteEvent(lead, `[Site IA] 🛡️ Detector Oficial Impeccable: 100% LIMPO (Zero anti-patterns detectados)`, "success", undefined, db);
        } else {
          console.log(`[autonomous-worker] #${leadId} ⚠️ Impeccable Detector: ${detector.issuesCount} anti-patterns (${detector.issues.join(", ")})`);
          await logAutonomousSiteEvent(lead, `[Site IA] ⚠️ Detector Oficial Impeccable: ${detector.issuesCount} anti-patterns (${detector.issues.join(", ")})`, "warning", undefined, db);
        }
      }
    }

    await reportStage("opencode", "done", `Código gerado e aprovado no gate local (${opencodeAttempts} execução(ões))`, {
      attempts: opencodeAttempts,
      durationMs: opencodeDurationMs,
      model: autonomousModels.buildModelRef || null,
      ...(detectorClean !== null ? { detectorClean } : {}),
    });

    // Preserva cópia local dos artefatos gerados para auditoria / recuperação em retry
    hasRecoverableHtml = true;
    try {
      await fs.mkdir(backupDir, { recursive: true });
      await fs.cp(workspace.workspaceDir, backupDir, { recursive: true });
    } catch {
      // non-fatal
    }

    // 4. Deploy na Vercel API (fluxo 2 passos SHA-1 + noindex em preview)
    await reportStage(
      "vercel_deploy",
      "running",
      "Publicando prévia na Vercel...",
      undefined,
      {
        heartbeat_at: new Date().toISOString(),
        lease_until: new Date(Date.now() + PREVIEW_JOB_LEASE_MS).toISOString(),
      }
    );
    await db
      .from("leads_extraidos")
      .update({ previa_status: "FAZENDO_DEPLOY" })
      .eq("id", leadId)
      .eq("client_id", policyClientId);

    console.log(`[autonomous-worker] #${leadId} Realizando deploy na Vercel...`);
    await logAutonomousSiteEvent(lead, `[Site IA] ☁️ Publicando site na Vercel...`, "info", undefined, db);
    let deployResult = await deployToVercel({
      workspaceDir: workspace.workspaceDir,
      projectName: typeof lead.nome_negocio === "string" ? lead.nome_negocio : `preview-${leadId}`,
      clientId: policyClientId,
      leadId: String(leadId),
      buildStage: "preview",
    });

    if (!deployResult.success || !deployResult.url) {
      throw new Error(`Deploy Vercel falhou: ${deployResult.error || "URL não retornada"}`);
    }

    await reportStage("vercel_deploy", "done", `Publicado em ${deployResult.url}`, {
      targetUrl: deployResult.targetUrl || deployResult.url,
      deploymentId: deployResult.deploymentId || null,
      projectName: deployResult.projectName || null,
    });

    console.log(`[autonomous-worker] #${leadId} Publicado com sucesso na Vercel: ${deployResult.url}`);
    await logAutonomousSiteEvent(lead, `[Site IA] 🌐 Site no ar na Vercel: ${deployResult.url}`, "success", { url: deployResult.url }, db);

    // 5. Auditoria Tripla de Qualidade pós-deploy (P0 #3: NUNCA gravar link_previa antes de passar no QA)
    const qaHeartbeatIso = new Date().toISOString();
    const qaLeaseUntilIso = new Date(Date.now() + PREVIEW_JOB_LEASE_MS).toISOString();
    await reportStage(
      "qa_audit",
      "running",
      "Executando Auditoria Tripla de Qualidade (HTTP + Puppeteer + Vision)...",
      undefined,
      {
        staging_url: deployResult.url,
        deployed_at: qaHeartbeatIso,
        heartbeat_at: qaHeartbeatIso,
        lease_until: qaLeaseUntilIso,
      }
    );
    await db
      .from("leads_extraidos")
      .update({ previa_status: "INSPECIONANDO_QA" })
      .eq("id", leadId)
      .eq("client_id", policyClientId);

    console.log(`[autonomous-worker] #${leadId} Executando Auditoria Tripla de Qualidade (HTTP + Puppeteer + Vision)...`);
    await logAutonomousSiteEvent(lead, `[Site IA] 🔍 Auditoria Tripla de Qualidade (HTTP + DOM + Puppeteer)...`, "info", undefined, db);
    let qaReport = await inspectAutonomousSitePreview({
      url: deployResult.url,
      leadName: nome,
      niche,
      qaModelRef: autonomousModels.qaModelRef,
    });
    lastQaReport = qaReport;

    const recordQaVisionUsage = async (report: TripleQAReport) => {
      if (report.critique.usage && report.critique.usage.totalTokens > 0) {
        await logTokenUsage({
          source: "other",
          sourceId: String(leadId),
          sourceLabel: "Autonomous Site Worker (QA Vision)",
          clientId: policyClientId,
          model: report.critique.usage.model,
          provider: report.critique.usage.provider,
          promptTokens: report.critique.usage.promptTokens,
          completionTokens: report.critique.usage.completionTokens,
          totalTokens: report.critique.usage.totalTokens,
          metadata: {
            feature: "autonomous-site-worker",
            stage: "qa-vision",
            lead_id: leadId,
          },
        });
      }
    };

    await recordQaVisionUsage(qaReport);

    // Se falhou no QA/Vision após gerar HTML, tenta reaproveitar HTML via correctSiteQuality antes de descartar
    if (!qaReport.passed) {
      const qaIssues = buildQaIssuesSummary(qaReport);
      await fs
        .writeFile(
          path.join(workspace.workspaceDir, "QA-CORRECAO.txt"),
          `DEFEITOS DETECTADOS NO QA/VISION:\n${qaIssues}\nScore: ${qaReport.score}/100`,
          "utf-8"
        )
        .catch(() => { });

      const repaired = await correctSiteQuality({
        workspaceDir: workspace.workspaceDir,
        leadName: nome,
        niche,
        maxLoops: 1,
        defects: [qaIssues, ...(qaReport.critique.weaknesses || []).slice(0, 4)].filter(Boolean),
        bridge: bridgeConfig,
      }).catch(() => ({ success: false, attempts: 0, violations: [] }));

      if (repaired.success) {
        await fs.cp(workspace.workspaceDir, backupDir, { recursive: true }).catch(() => { });
        const redeploy = await deployToVercel({
          workspaceDir: workspace.workspaceDir,
          projectName: typeof lead.nome_negocio === "string" ? lead.nome_negocio : `preview-${leadId}`,
          clientId: policyClientId,
          leadId: String(leadId),
          buildStage: "preview",
        });
        if (redeploy.success && redeploy.url) {
          const redeployUrl = redeploy.url;
          deployResult = { ...redeploy, url: redeployUrl };
          qaReport = await inspectAutonomousSitePreview({
            url: redeployUrl,
            leadName: nome,
            niche,
            qaModelRef: autonomousModels.qaModelRef,
          });
          lastQaReport = qaReport;
          await recordQaVisionUsage(qaReport);
        }
      }
    }

    console.log(`[autonomous-worker] #${leadId} QA Concluído. Score: ${qaReport.score}/100 | Passou: ${qaReport.passed} | Imagens quebradas: ${qaReport.dom.brokenImages.length}`);

    // 6. Conclusão do Pipeline
    if (qaReport.passed) {
      await reportStage("qa_audit", "done", `QA aprovado com nota ${qaReport.score}/100`, {
        score: qaReport.score,
        passed: true,
        brokenImagesCount: qaReport.dom.brokenImages.length,
      });

      const readyNow = new Date(opts?.nowMs ?? Date.now());
      const readyAtIso = readyNow.toISOString();
      const rawTargetRemoteJid = resolveLeadRemoteJid(lead);
      const targetRemoteJid =
        rawTargetRemoteJid && !isSyntheticLocalJid(rawTargetRemoteJid) ? rawTargetRemoteJid : null;
      const instanceName = earlyAgentOptions
        ? earlyInstanceName
        : await resolveInstanceForLead(targetRemoteJid, policyClientId, db);
      const agentOptions =
        earlyAgentOptions ?? (await resolvePreviewAgentOptions(db, policyClientId, instanceName));
      const resolvedTargetUrl = deployResult.targetUrl || deployResult.url || "";

      // Empacota e envia ZIP offline ANTES do `finally` limpar `workspaceDir` (fail-open!)
      let previewArchive: PreviewArchiveMetadata | null = null;
      try {
        const prevArchiveObj = asBusinessDetails(prevBusinessDetails.preview_archive);
        const previousArchivePath =
          typeof prevArchiveObj.path === "string" ? prevArchiveObj.path : null;
        previewArchive = await uploadPreviewZipArchive({
          clientId: policyClientId,
          leadId: leadIdKey,
          attempt: attemptNumber,
          workspaceDir: workspace.workspaceDir,
          leadName: nome,
          buildStage: "final",
          previousArchivePath,
          supabase: db,
        });
        console.log(
          `[autonomous-worker] 📦 #${leadId} ZIP offline salvo no storage (${previewArchive.path}, ${previewArchive.filesCount} arquivos, ${previewArchive.photosCount} fotos)`
        );
      } catch (zipErr: unknown) {
        console.warn(
          `[autonomous-worker] Aviso (fail-open) ao gerar/enviar ZIP offline #${leadId}:`,
          getErrorMessage(zipErr)
        );
      }

      const trackedLink = await resolveTrackedPreviewLinkForLead({
        supabase: db,
        clientId: policyClientId,
        targetUrl: resolvedTargetUrl,
        remoteJid: targetRemoteJid,
        leadId: leadIdKey,
        instanceName,
        leadName: nome,
      });

      const finalPreviewLink = trackedLink.finalUrl;
      const expiresAtIso =
        trackedLink.expiresAt ||
        new Date(readyNow.getTime() + DEFAULT_PREVIEW_TTL_MS).toISOString();

      const previewDeployment: PreviewDeploymentMetadata = {
        provider: "vercel",
        deploymentId: deployResult.deploymentId || null,
        projectName: deployResult.projectName || null,
        targetUrl: resolvedTargetUrl,
        buildStage: deployResult.buildStage || "preview",
        token: trackedLink.token,
        trackedUrl: finalPreviewLink,
        createdAt: readyAtIso,
        expiresAt: expiresAtIso,
      };

      const runDurationMs = Math.max(0, readyNow.getTime() - nowMs);

      // MODO TESTE: NUNCA dispara Ping nem Link no WhatsApp!
      if (isTestMode) {
        await patchLeadBusinessDetails(
          leadIdKey,
          policyClientId,
          (current) => ({
            ...current,
            preview_retry_after: null,
            preview_deployment: previewDeployment,
            ...(previewArchive ? { preview_archive: previewArchive } : {}),
            ...(workspace.brandSummary ? { preview_brand: workspace.brandSummary } : {}),
            preview_job: {
              ...asBusinessDetails(current.preview_job),
              completed_at: readyAtIso,
              heartbeat_at: readyAtIso,
              testMode: true,
              modelUsed: autonomousModels.buildModelRef || null,
            },
          }),
          { supabase: db }
        ).catch(() => null);

        await reportStage(
          "whatsapp_delivery",
          "skipped",
          "Modo teste ativo — envio no WhatsApp pulado.",
          { mode: "test_skip" }
        );

        await appendPreviewHistory(
          leadIdKey,
          policyClientId,
          {
            attempt: attemptNumber,
            status: "ready",
            startedAt: claimNowIso,
            finishedAt: readyAtIso,
            durationMs: runDurationMs,
            qaScore: qaReport.score,
            modelUsed: autonomousModels.buildModelRef || null,
            targetUrl: resolvedTargetUrl,
            trackedUrl: finalPreviewLink,
            deploymentId: deployResult.deploymentId || null,
            archivePath: previewArchive?.path ?? null,
            origin: jobOrigin,
            testMode: true,
            qaSummary: qaReport.critique.summary || null,
          },
          { supabase: db }
        ).catch(() => null);

        await db
          .from("leads_extraidos")
          .update({
            previa_status: "PREVIA_PRONTA",
            link_previa: finalPreviewLink,
            previa_pronta_em: readyAtIso,
            previa_qa_score: qaReport.score,
            previa_qa_report: qaReport,
            previa_error: null,
          })
          .eq("id", leadId)
          .eq("client_id", policyClientId);

        console.log(`[autonomous-worker] 🧪 #${leadId} Prévia de TESTE aprovada (QA ${qaReport.score}/100) — WhatsApp pulado.`);
        await logAutonomousSiteEvent(
          { ...lead, link_previa: finalPreviewLink, previa_status: "PREVIA_PRONTA" },
          `[Site IA] ✅ Prévia de teste APROVADA no QA (Score: ${qaReport.score}/100) — envio no WhatsApp pulado (modo teste). Link: ${finalPreviewLink}`,
          "success",
          { score: qaReport.score, url: finalPreviewLink, testMode: true },
          db
        );
        return true;
      }

      const schedule = calculatePreviewDeliverySchedule(
        agentOptions.deliveryTiming,
        readyNow,
        agentOptions.preferredSlots
      );

      const shouldDeliverImmediately =
        agentOptions.deliveryTiming === "immediate" &&
        (schedule.deliverySlot === "now" || !targetRemoteJid || !instanceName);

      const persistedBd = await patchLeadBusinessDetails(
        leadIdKey,
        policyClientId,
        (current) => ({
          ...current,
          preview_retry_after: null,
          preview_deployment: previewDeployment,
          ...(previewArchive ? { preview_archive: previewArchive } : {}),
          ...(workspace.brandSummary ? { preview_brand: workspace.brandSummary } : {}),
          preview_delivery: {
            timing: agentOptions.deliveryTiming,
            mode: agentOptions.deliveryMode,
            scheduledFor: schedule.scheduledForIso,
            deliverySlot: schedule.deliverySlot,
            keepAiActive: agentOptions.closerMode === "sites_method",
          },
          preview_job: {
            ...asBusinessDetails(current.preview_job),
            completed_at: readyAtIso,
            heartbeat_at: readyAtIso,
            modelUsed: autonomousModels.buildModelRef || null,
          },
        }),
        { supabase: db }
      ).catch(() => null);

      if (!shouldDeliverImmediately && targetRemoteJid && instanceName) {
        const scheduledMessageText =
          agentOptions.deliveryMode === "ping_confirm"
            ? renderTemplate(
              agentOptions.pingMessageTemplate || DEFAULT_SITE_PREVIEW_PING_MESSAGE,
              { nome_negocio: nome }
            )
            : buildDefaultPreviewDeliveryMessage(nome, finalPreviewLink);

        await enqueueScheduledPreviewDelivery({
          clientId: policyClientId,
          remoteJid: targetRemoteJid,
          instanceName,
          companyName: nome,
          previewUrl: finalPreviewLink,
          messageText: scheduledMessageText,
          deliverySlot: schedule.deliverySlot,
          deliveryTiming: agentOptions.deliveryTiming,
          deliveryMode: agentOptions.deliveryMode,
          keepAiActive: agentOptions.closerMode === "sites_method",
          scheduledFor: schedule.scheduledForIso,
          createdBy: "autonomous-site-worker",
          now: readyNow,
        });

        await reportStage(
          "whatsapp_delivery",
          "pending",
          `Entrega agendada para ${schedule.scheduledForIso}`,
          {
            mode: "scheduled",
            deliveryMode: agentOptions.deliveryMode,
            scheduledFor: schedule.scheduledForIso,
          }
        );

        await appendPreviewHistory(
          leadIdKey,
          policyClientId,
          {
            attempt: attemptNumber,
            status: "awaiting_delivery",
            startedAt: claimNowIso,
            finishedAt: readyAtIso,
            durationMs: runDurationMs,
            qaScore: qaReport.score,
            modelUsed: autonomousModels.buildModelRef || null,
            targetUrl: resolvedTargetUrl,
            trackedUrl: finalPreviewLink,
            deploymentId: deployResult.deploymentId || null,
            archivePath: previewArchive?.path ?? null,
            origin: jobOrigin,
            testMode: false,
            qaSummary: qaReport.critique.summary || null,
          },
          { supabase: db }
        ).catch(() => null);

        await db
          .from("leads_extraidos")
          .update({
            previa_status: "PREVIA_AGUARDANDO_ENTREGA",
            link_previa: finalPreviewLink,
            previa_pronta_em: readyAtIso,
            previa_qa_score: qaReport.score,
            previa_qa_report: qaReport,
            previa_error: null,
          })
          .eq("id", leadId)
          .eq("client_id", policyClientId);

        console.log(`[autonomous-worker] 🕒 #${leadId} Prévia APROVADA e agendada (${agentOptions.deliveryTiming} -> ${schedule.scheduledForIso}). Link: ${finalPreviewLink}`);
        await logAutonomousSiteEvent(
          { ...lead, link_previa: finalPreviewLink, previa_status: "PREVIA_AGUARDANDO_ENTREGA" },
          `[Site IA] ✅ Prévia APROVADA no QA (Score: ${qaReport.score}/100) e agendada para ${schedule.scheduledForIso} (${agentOptions.deliveryTiming})`,
          "success",
          { score: qaReport.score, url: finalPreviewLink, scheduledFor: schedule.scheduledForIso },
          db
        );
        return true;
      }

      await db
        .from("leads_extraidos")
        .update({
          previa_status: "PREVIA_PRONTA",
          link_previa: finalPreviewLink,
          previa_pronta_em: readyAtIso,
          previa_qa_score: qaReport.score,
          previa_qa_report: qaReport,
          previa_error: null,
        })
        .eq("id", leadId)
        .eq("client_id", policyClientId);

      // P0 #4: passa o lead atualizado (com link_previa e previa_status novos) para sendPingActiveMessage
      const updatedLead: Record<string, unknown> = {
        ...lead,
        previa_status: "PREVIA_PRONTA",
        link_previa: finalPreviewLink,
        previa_pronta_em: readyAtIso,
        previa_qa_score: qaReport.score,
        previa_qa_report: qaReport,
        previa_error: null,
        business_details: persistedBd ?? claimedBusinessDetails,
      };

      if (policyClientId && targetRemoteJid) {
        try {
          const { promoteLeadBySystemSignal } = await import("@/lib/organizer-realtime");
          await promoteLeadBySystemSignal({
            clientId: policyClientId,
            remoteJid: targetRemoteJid,
            signal: "site_preview_sent",
            reason: `Prévia do site aprovada no QA (${qaReport.score}/100) e publicada: ${finalPreviewLink}`,
            summary: `Prévia publicada no ar (${finalPreviewLink}) e ping de atenção disparado no canal do lead.`,
          });
        } catch {
          // non-fatal
        }
      }

      console.log(`[autonomous-worker] 🎉 #${leadId} Prévia APROVADA e pronta para o Sarah Closer! Link: ${finalPreviewLink}`);
      await logAutonomousSiteEvent(
        updatedLead,
        `[Site IA] ✅ Prévia APROVADA no QA (Score: ${qaReport.score}/100)! Link no ar: ${finalPreviewLink}`,
        "success",
        { score: qaReport.score, url: finalPreviewLink },
        db
      );

      // Disparo ativo do Ping de Atenção (WhatsApp ou Instagram) com o lead atualizado
      if (!targetRemoteJid) {
        await reportStage(
          "whatsapp_delivery",
          "skipped",
          "Envio no WhatsApp pulado: lead sem número/JID real de WhatsApp.",
          { mode: "no_whatsapp", sent: false }
        );
      } else {
        await reportStage("whatsapp_delivery", "running", "Enviando notificação da prévia no WhatsApp...");
        const pingSent = await sendPingActiveMessage(updatedLead, db);
        await reportStage(
          "whatsapp_delivery",
          pingSent ? "done" : "skipped",
          pingSent
            ? "Mensagem enviada no WhatsApp do lead."
            : "Envio imediato não realizado (instância ausente ou envio já registrado).",
          { mode: agentOptions.deliveryMode, sent: pingSent }
        );
      }

      await appendPreviewHistory(
        leadIdKey,
        policyClientId,
        {
          attempt: attemptNumber,
          status: "ready",
          startedAt: claimNowIso,
          finishedAt: readyAtIso,
          durationMs: runDurationMs,
          qaScore: qaReport.score,
          modelUsed: autonomousModels.buildModelRef || null,
          targetUrl: resolvedTargetUrl,
          trackedUrl: finalPreviewLink,
          deploymentId: deployResult.deploymentId || null,
          archivePath: previewArchive?.path ?? null,
          origin: jobOrigin,
          testMode: false,
          qaSummary: qaReport.critique.summary || null,
        },
        { supabase: db }
      ).catch(() => null);

      return true;
    } else {
      const issues = buildQaIssuesSummary(qaReport);
      throw new Error(`Reprovado no QA: ${issues}`);
    }
  } catch (err: unknown) {
    const errMessage = getErrorMessage(err) || "Erro desconhecido";
    console.error(`[autonomous-worker] Erro no processamento do lead #${leadId} (tentativa ${attemptNumber}/3):`, errMessage);
    await logAutonomousSiteEvent(lead, `[Site IA] ❌ Erro (tentativa ${attemptNumber}/3): ${errMessage}`, "error", undefined, db);

    const isRetryableAttempt = attemptNumber < 3;
    const failureNowMs = opts?.nowMs ?? Date.now();
    const nowFailureIso = new Date(failureNowMs).toISOString();
    const runDurationMs = Math.max(0, failureNowMs - nowMs);

    await reportStage(activeStage, "error", errMessage);

    if (isRetryableAttempt) {
      const backoffMs = computePreviewRetryBackoffMs(attemptNumber);
      const retryAfterIso = new Date(failureNowMs + backoffMs).toISOString();
      try {
        await patchLeadBusinessDetails(
          leadIdKey,
          policyClientId,
          (current) => ({
            ...current,
            preview_retry_after: retryAfterIso,
            preview_job: {
              ...asBusinessDetails(current.preview_job),
              attempt: attemptNumber,
              heartbeat_at: nowFailureIso,
              lease_until: asBusinessDetails(current.preview_job).lease_until ?? leaseUntilIso,
              last_error: errMessage,
              has_recoverable_html: hasRecoverableHtml,
            },
          }),
          { supabase: db }
        );
        await db
          .from("leads_extraidos")
          .update({
            previa_status: "PREVIA_RETRY_PENDENTE",
            ...(lastQaReport ? { previa_qa_score: lastQaReport.score, previa_qa_report: lastQaReport } : {}),
            previa_error: errMessage,
          })
          .eq("id", leadId)
          .eq("client_id", policyClientId);
      } catch {
        // non-fatal
      }
    } else {
      try {
        await patchLeadBusinessDetails(
          leadIdKey,
          policyClientId,
          (current) => ({
            ...current,
            preview_retry_after: null,
            preview_job: {
              ...asBusinessDetails(current.preview_job),
              attempt: attemptNumber,
              heartbeat_at: nowFailureIso,
              failed_at: nowFailureIso,
              last_error: errMessage,
              has_recoverable_html: hasRecoverableHtml,
            },
          }),
          { supabase: db }
        );
        await db
          .from("leads_extraidos")
          .update({
            previa_status: "PREVIA_FALHA_DEFINITIVA",
            ...(lastQaReport ? { previa_qa_score: lastQaReport.score, previa_qa_report: lastQaReport } : {}),
            previa_error: errMessage,
          })
          .eq("id", leadId)
          .eq("client_id", policyClientId);
      } catch {
        // non-fatal
      }

      await notifyAdminPreviewPermanentFailure({
        supabase: db,
        lead,
        clientId: policyClientId,
        leadId: leadIdKey,
        errorMessage: errMessage,
        qaScore: lastQaReport?.score ?? null,
      });
    }

    await appendPreviewHistory(
      leadIdKey,
      policyClientId,
      {
        attempt: attemptNumber,
        status: isRetryableAttempt ? "retry_pending" : "failed",
        startedAt: claimNowIso,
        finishedAt: nowFailureIso,
        durationMs: runDurationMs,
        qaScore: lastQaReport?.score ?? null,
        modelUsed: autonomousModels.buildModelRef || null,
        error: errMessage,
        origin: jobOrigin,
        testMode: isTestMode,
      },
      { supabase: db }
    ).catch(() => null);

    return false;
  } finally {
    // Limpeza de disco do workspace temporário
    if (workspaceDir) {
      try {
        await fs.rm(workspaceDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
        console.log(`[autonomous-worker] 🧹 #${leadId} Limpeza de disco concluída: ${workspaceDir}`);
      } catch (cleanErr: unknown) {
        console.warn(`[autonomous-worker] Aviso ao limpar workspace #${leadId}:`, getErrorMessage(cleanErr));
      }
    }
  }
}

const DELIVERABLE_PREVIEW_STATUSES = new Set([
  "PREVIA_PRONTA",
  "PREVIA_AGUARDANDO_ENTREGA",
  "PREVIA_ENTREGUE",
  "REUNIAO_AGENDADA",
]);

/**
 * Promove e envia manualmente no WhatsApp/Instagram uma prévia já aprovada (inclusive gerada em `testMode`),
 * validando isolamento `client_id`, rejeitando `@local` ou telefone ausente, e atualizando
 * `preview_job.stages.whatsapp_delivery` + `testMode: false`.
 */
export async function deliverApprovedPreviewToLead(
  params: DeliverApprovedPreviewParams
): Promise<DeliverApprovedPreviewResult> {
  const db = params.supabase ?? supabaseAdmin;
  const cleanClientId = typeof params.clientId === "string" ? params.clientId.trim() : "";
  const requestedMode: DeliverApprovedPreviewMode = params.mode ?? "auto";
  const fallbackMode: "direct" | "ping" = requestedMode === "ping" ? "ping" : "direct";

  if (!db || !cleanClientId || params.leadId === undefined || params.leadId === null || String(params.leadId).trim() === "") {
    return {
      ok: false,
      status: 400,
      mode: fallbackMode,
      error: "Parâmetros obrigatórios (clientId/leadId) ausentes para entrega.",
    };
  }

  const { data: leadRow, error: fetchErr } = await db
    .from("leads_extraidos")
    .select("*")
    .eq("id", params.leadId)
    .eq("client_id", cleanClientId)
    .maybeSingle();

  const lead = (Array.isArray(leadRow) ? leadRow[0] : leadRow) as Record<string, unknown> | null;
  if (fetchErr || !lead || String(lead.client_id || "").trim() !== cleanClientId) {
    return {
      ok: false,
      status: 404,
      mode: fallbackMode,
      error: "Prévia não encontrada para este tenant.",
    };
  }

  const bd = asBusinessDetails(lead.business_details);
  const deployment = asBusinessDetails(bd.preview_deployment);
  const previewLink =
    (typeof lead.link_previa === "string" && lead.link_previa.trim()) ||
    (typeof deployment.trackedUrl === "string" && deployment.trackedUrl.trim()) ||
    (typeof deployment.targetUrl === "string" && deployment.targetUrl.trim()) ||
    "";

  const currentStatus = String(lead.previa_status || "").trim();
  if (!previewLink || !DELIVERABLE_PREVIEW_STATUSES.has(currentStatus)) {
    return {
      ok: false,
      status: 409,
      mode: fallbackMode,
      error: "A prévia precisa estar pronta e aprovada antes do envio no WhatsApp.",
    };
  }

  const rawRemoteJid = typeof lead.remoteJid === "string" ? lead.remoteJid.trim() : "";
  if (isSyntheticLocalJid(rawRemoteJid)) {
    return {
      ok: false,
      status: 422,
      mode: fallbackMode,
      error: "Lead sintético (@local) sem WhatsApp real. Informe um telefone válido antes de enviar.",
    };
  }

  const remoteJid = resolveLeadRemoteJid(lead);
  if (!remoteJid || isSyntheticLocalJid(remoteJid)) {
    return {
      ok: false,
      status: 422,
      mode: fallbackMode,
      error: "Telefone/WhatsApp ausente ou inválido para este lead.",
    };
  }

  const instanceName = await resolveInstanceForLead(remoteJid, cleanClientId, db);
  if (!instanceName) {
    return {
      ok: false,
      status: 422,
      mode: fallbackMode,
      error: "Nenhuma instância WhatsApp/Instagram conectada encontrada para enviar esta prévia.",
    };
  }

  const agentOptions = await resolvePreviewAgentOptions(db, cleanClientId, instanceName);
  const effectiveMode: "direct" | "ping" =
    requestedMode === "direct"
      ? "direct"
      : requestedMode === "ping"
        ? "ping"
        : agentOptions.deliveryMode === "ping_confirm"
          ? "ping"
          : "direct";

  const nome =
    typeof lead.nome_negocio === "string" && lead.nome_negocio.trim()
      ? lead.nome_negocio.trim()
      : "empresa";

  const messageText =
    effectiveMode === "ping"
      ? renderTemplate(
          agentOptions.pingMessageTemplate || DEFAULT_SITE_PREVIEW_PING_MESSAGE,
          { nome_negocio: nome }
        )
      : buildDefaultPreviewDeliveryMessage(nome, previewLink);

  await updatePreviewJobStage(
    params.leadId,
    cleanClientId,
    "whatsapp_delivery",
    {
      status: "running",
      detail: `Enviando prévia (${effectiveMode}) via "${instanceName}"...`,
      meta: { mode: effectiveMode, instanceName, manualDeliver: true },
    },
    { supabase: db }
  ).catch(() => null);

  try {
    const skipSend = params.skipWhatsApp || process.env.SKIP_PREVIEW_PING === "true";
    const { msgId, isInstagramSend } = await dispatchWorkerActiveMessage({
      supabase: db,
      clientId: cleanClientId,
      remoteJid,
      instanceName,
      text: messageText,
      kind: "preview",
      fallbackMsgPrefix: effectiveMode === "ping" ? "ping" : "preview-deliver",
      skipSend,
    });

    const nowIso = new Date().toISOString();
    await insertWorkerChatDashboardSafe(db, {
      message_id: msgId,
      remote_jid: remoteJid,
      sender_type: "ai",
      is_from_me: true,
      ...(isInstagramSend ? { channel: "instagram" } : {}),
      content: messageText,
      status_envio: "sent",
      instance_name: instanceName,
      client_id: cleanClientId,
      created_at: nowIso,
    });

    const columnPatch: Record<string, unknown> = {
      previa_ping_enviado_em: lead.previa_ping_enviado_em || nowIso,
      ...(effectiveMode === "direct" ? { previa_link_enviado_em: nowIso } : {}),
      ...(currentStatus === "PREVIA_AGUARDANDO_ENTREGA" ? { previa_status: "PREVIA_PRONTA" } : {}),
    };

    await db
      .from("leads_extraidos")
      .update(columnPatch)
      .eq("id", params.leadId)
      .eq("client_id", cleanClientId);

    await updatePreviewJobStage(
      params.leadId,
      cleanClientId,
      "whatsapp_delivery",
      {
        status: "done",
        detail:
          effectiveMode === "ping"
            ? `Ping de atenção enviado via "${instanceName}".`
            : `Link da prévia enviado diretamente via "${instanceName}".`,
        meta: {
          mode: effectiveMode,
          instanceName,
          remoteJid,
          manualDeliver: true,
          messageId: msgId,
        },
        extraJobFields: {
          testMode: false,
          deliveredAt: nowIso,
        },
      },
      { supabase: db }
    ).catch(() => null);

    await logAutonomousSiteEvent(
      { ...lead, link_previa: previewLink },
      `[Site IA] 📱 Prévia entregue manualmente (${effectiveMode}) via "${instanceName}" para ${remoteJid}`,
      "success",
      { mode: effectiveMode, instanceName, manualDeliver: true },
      db
    );

    return {
      ok: true,
      status: 200,
      mode: effectiveMode,
      message: messageText,
      instanceName,
      remoteJid,
    };
  } catch (err: unknown) {
    const errMessage = getErrorMessage(err) || "Falha ao enviar prévia no WhatsApp.";
    await updatePreviewJobStage(
      params.leadId,
      cleanClientId,
      "whatsapp_delivery",
      {
        status: "error",
        detail: errMessage,
        meta: { mode: effectiveMode, instanceName, manualDeliver: true },
      },
      { supabase: db }
    ).catch(() => null);

    return {
      ok: false,
      status: 502,
      mode: effectiveMode,
      error: errMessage,
    };
  }
}

/**
 * Remove da Vercel prévias expiradas, invalida `preview_track:${token}` (HTTP 410)
 * e limpa diretórios em `storage/previews/${leadId}`.
 * Protege estritamente leads fechados (`status IN ('fechado','cliente')`) ou com reunião agendada.
 */
export async function tickExpiredPreviewTakedown(
  supabase = supabaseAdmin,
  nowMs = Date.now()
): Promise<TakedownTickResult> {
  const result: TakedownTickResult = { checked: 0, takenDown: 0, skippedProtected: 0 };
  if (!supabase) return result;

  const { data: leads, error } = await supabase
    .from("leads_extraidos")
    .select("id, client_id, remoteJid, nome_negocio, status, previa_status, link_previa, reuniao_agendada_em, business_details")
    .not("link_previa", "is", null)
    .is("reuniao_agendada_em", null)
    .limit(100);

  if (error || !Array.isArray(leads) || leads.length === 0) {
    return result;
  }

  for (const rawLead of leads) {
    const lead = rawLead as Record<string, unknown>;
    result.checked++;

    const previaStatusLower = String(lead.previa_status || "").trim().toLowerCase();
    if (isProtectedPreviewLeadRow(lead)) {
      result.skippedProtected++;
      continue;
    }

    if (previaStatusLower === "previa_expirada") {
      continue;
    }

    const bd = asBusinessDetails(lead.business_details);
    const deployment = asBusinessDetails(bd.preview_deployment);
    if (deployment.takedownAt) {
      continue;
    }

    const expiresAtRaw = typeof deployment.expiresAt === "string" ? deployment.expiresAt : "";
    const expiresAtMs = expiresAtRaw ? Date.parse(expiresAtRaw) : NaN;
    if (!Number.isFinite(expiresAtMs) || expiresAtMs > nowMs) {
      continue;
    }

    const deploymentId = typeof deployment.deploymentId === "string" ? deployment.deploymentId : null;
    const projectName = typeof deployment.projectName === "string" ? deployment.projectName : null;

    if (deploymentId || projectName) {
      await deleteVercelDeploymentAndProject(deploymentId, projectName).catch(() => null);
    }

    const linkStr = typeof lead.link_previa === "string" ? lead.link_previa : "";
    const tokenFromDeployment = typeof deployment.token === "string" ? deployment.token : null;
    const tokenFromLink = linkStr.match(/\/p\/([A-Za-z0-9_-]+)/)?.[1] ?? null;
    const token = tokenFromDeployment || tokenFromLink;

    const nowIso = new Date(nowMs).toISOString();
    const expiredIso = new Date(nowMs - 1000).toISOString();

    if (token) {
      try {
        const trackKey = `${PREVIEW_TRACK_PREFIX}${token}`;
        const { data: trackRow } = await supabase
          .from("app_settings")
          .select("value")
          .eq("key", trackKey)
          .maybeSingle();
        if (trackRow?.value) {
          const parsed = JSON.parse(String(trackRow.value)) as PreviewTrackRecord;
          const invalidated: PreviewTrackRecord = {
            ...parsed,
            expiresAt: expiredIso,
          };
          await supabase
            .from("app_settings")
            .upsert(
              {
                key: trackKey,
                value: JSON.stringify(invalidated),
                updated_at: nowIso,
              },
              { onConflict: "key" }
            );
        }
      } catch {
        // non-fatal
      }
    }

    const leadId = lead.id;
    const clientId = typeof lead.client_id === "string" ? lead.client_id : "";
    if (leadId != null) {
      const storageDir = path.resolve(process.cwd(), "storage", "previews", String(leadId));
      await fs.rm(storageDir, { recursive: true, force: true }).catch(() => { });

      if (clientId) {
        await supabase
          .from("leads_extraidos")
          .update({
            previa_status: "PREVIA_EXPIRADA",
            business_details: {
              ...bd,
              preview_deployment: {
                ...deployment,
                takedownAt: nowIso,
              },
            },
          })
          .eq("id", leadId)
          .eq("client_id", clientId);
      }
    }

    await logAutonomousSiteEvent(
      lead,
      `[Site IA] 🗑️ Prévia expirada removida da Vercel e storage local limpo.`,
      "info",
      { deploymentId, projectName, token },
      supabase
    );
    result.takenDown++;
  }

  return result;
}

/**
 * Limpa diretórios órfãos em /tmp (workspace-*) e diretórios antigos em storage/previews
 * para preservar espaço em disco na VPS.
 * NUNCA apaga backups/ZIPs de leads com status `fechado`, `cliente` ou `reuniao_agendada`.
 */
export async function runPreviewStorageGc(opts?: {
  nowMs?: number;
  tmpMaxAgeMs?: number;
  storageMaxAgeMs?: number;
  tmpDir?: string;
  storageDir?: string;
  supabase?: typeof supabaseAdmin;
}): Promise<StorageGcResult> {
  const nowMs = opts?.nowMs ?? Date.now();
  const tmpMaxAgeMs = opts?.tmpMaxAgeMs ?? TMP_WORKSPACE_GC_TTL_MS;
  const storageMaxAgeMs = opts?.storageMaxAgeMs ?? STORAGE_PREVIEW_GC_TTL_MS;
  const tmpDir = opts?.tmpDir ?? os.tmpdir();
  const storageDir = opts?.storageDir ?? path.resolve(process.cwd(), "storage", "previews");
  const db = opts?.supabase ?? supabaseAdmin;

  let removedTmpDirs = 0;
  let removedStorageDirs = 0;
  let skippedProtected = 0;

  try {
    const tmpEntries = await fs.readdir(tmpDir, { withFileTypes: true });
    for (const entry of tmpEntries) {
      if (!entry.isDirectory() || !entry.name.startsWith("workspace-")) continue;
      const fullPath = path.join(tmpDir, entry.name);
      try {
        const stat = await fs.stat(fullPath);
        if (nowMs - stat.mtimeMs >= tmpMaxAgeMs) {
          await fs.rm(fullPath, { recursive: true, force: true });
          removedTmpDirs++;
        }
      } catch {
        // ignora diretório já removido
      }
    }
  } catch {
    // non-fatal
  }

  try {
    const storageEntries = await fs.readdir(storageDir, { withFileTypes: true });
    const expiredCandidates: Array<{ name: string; fullPath: string }> = [];

    for (const entry of storageEntries) {
      if (!entry.isDirectory()) continue;
      const fullPath = path.join(storageDir, entry.name);
      try {
        const stat = await fs.stat(fullPath);
        if (nowMs - stat.mtimeMs >= storageMaxAgeMs) {
          expiredCandidates.push({ name: entry.name, fullPath });
        }
      } catch {
        // ignora
      }
    }

    if (expiredCandidates.length > 0) {
      const protectedLeadIds = new Set<string>();
      let protectionCheckFailed = false;

      if (db) {
        try {
          const candidateIds = expiredCandidates.map((c) => c.name);
          const { data: rows, error } = await db
            .from("leads_extraidos")
            .select("id, status, previa_status, reuniao_agendada_em")
            .in("id", candidateIds);

          if (error) {
            const errCode = String((error as { code?: unknown }).code || "");
            if (errCode !== "SUPABASE_SERVICE_ROLE_MISSING") {
              protectionCheckFailed = true;
            }
          } else if (Array.isArray(rows)) {
            for (const rawRow of rows) {
              const row = rawRow as {
                id?: unknown;
                status?: unknown;
                previa_status?: unknown;
                reuniao_agendada_em?: unknown;
              };
              if (row.id != null && isProtectedPreviewLeadRow(row)) {
                protectedLeadIds.add(String(row.id));
              }
            }
          }
        } catch {
          protectionCheckFailed = true;
        }
      }

      for (const candidate of expiredCandidates) {
        if (protectionCheckFailed || protectedLeadIds.has(candidate.name)) {
          skippedProtected++;
          continue;
        }
        try {
          await fs.rm(candidate.fullPath, { recursive: true, force: true });
          removedStorageDirs++;
        } catch {
          // ignora
        }
      }
    }
  } catch {
    // storageDir pode não existir ainda
  }

  return { removedTmpDirs, removedStorageDirs, skippedProtected };
}

/**
 * Recupera leads presos em estágios intermediários (`GERANDO_WORKSPACE`,
 * `EXECUTANDO_OPENCODE`, `FAZENDO_DEPLOY`, `INSPECIONANDO_QA`) cujo `lease_until`
 * expirou (ex.: crash/restart de worker). Rebaixa para `PREVIA_RETRY_PENDENTE`
 * ou `PREVIA_FALHA_DEFINITIVA` quando `previa_tentativas >= 3`.
 */
export async function reapStaleSitePreviewLeases(
  supabase = supabaseAdmin,
  nowMs = Date.now()
): Promise<StaleLeaseReapResult> {
  const result: StaleLeaseReapResult = { checked: 0, requeued: 0, failedPermanent: 0 };
  if (!supabase) return result;

  const { data: stuckLeads, error } = await supabase
    .from("leads_extraidos")
    .select(
      "id, client_id, remoteJid, nome_negocio, previa_status, previa_tentativas, previa_solicitada_em, previa_qa_score, business_details, updated_at",
    )
    .in("previa_status", [...IN_FLIGHT_PREVIEW_STATUSES])
    .limit(50);

  if (error || !Array.isArray(stuckLeads) || stuckLeads.length === 0) {
    return result;
  }

  const nowIso = new Date(nowMs).toISOString();

  for (const rawLead of stuckLeads) {
    const lead = rawLead as Record<string, unknown>;
    result.checked++;

    const leadId = lead.id;
    const clientId = typeof lead.client_id === "string" ? lead.client_id.trim() : "";
    const currentStatus = typeof lead.previa_status === "string" ? lead.previa_status.trim() : "";
    if (!leadId || !clientId || !currentStatus) continue;

    const bd = asBusinessDetails(lead.business_details);
    const previewJob = asBusinessDetails(bd.preview_job);

    let effectiveLeaseUntilMs = NaN;
    if (typeof previewJob.lease_until === "string" && previewJob.lease_until.trim()) {
      effectiveLeaseUntilMs = Date.parse(previewJob.lease_until);
    } else {
      const fallbackStartRaw =
        (typeof previewJob.heartbeat_at === "string" && previewJob.heartbeat_at.trim()
          ? previewJob.heartbeat_at
          : null) ||
        (typeof lead.updated_at === "string" && lead.updated_at.trim() ? lead.updated_at : null) ||
        (typeof lead.previa_solicitada_em === "string" && lead.previa_solicitada_em.trim()
          ? lead.previa_solicitada_em
          : null);
      if (fallbackStartRaw) {
        const parsedStart = Date.parse(fallbackStartRaw);
        if (Number.isFinite(parsedStart)) {
          effectiveLeaseUntilMs = parsedStart + PREVIEW_JOB_LEASE_MS;
        }
      }
    }

    if (!Number.isFinite(effectiveLeaseUntilMs) || effectiveLeaseUntilMs >= nowMs) {
      continue;
    }

    const attempts = Number(lead.previa_tentativas || 0);
    const isPermanent = attempts >= 3;
    const reason = isPermanent
      ? `Lease expirado em ${currentStatus} após ${attempts}/3 tentativas.`
      : `Lease expirado em ${currentStatus}; reenfileirado automaticamente para retry.`;

    const nextBusinessDetails: Record<string, unknown> = {
      ...bd,
      preview_retry_after: isPermanent ? null : nowIso,
      preview_job: {
        ...previewJob,
        lease_until: null,
        heartbeat_at: nowIso,
        reaped_at: nowIso,
        reaped_from_status: currentStatus,
        last_error: reason,
        ...(isPermanent ? { failed_at: nowIso } : {}),
      },
    };

    const { data: updatedRow, error: updateErr } = await supabase
      .from("leads_extraidos")
      .update({
        previa_status: isPermanent ? "PREVIA_FALHA_DEFINITIVA" : "PREVIA_RETRY_PENDENTE",
        previa_error: reason,
        business_details: nextBusinessDetails,
      })
      .eq("id", leadId)
      .eq("client_id", clientId)
      .eq("previa_status", currentStatus)
      .select("id")
      .maybeSingle();

    if (updateErr || !updatedRow) {
      continue;
    }

    if (isPermanent) {
      result.failedPermanent++;
      await logAutonomousSiteEvent(
        lead,
        `[Site IA] ❌ ${reason}`,
        "error",
        { reapedFrom: currentStatus, attempts },
        supabase,
      );
      await notifyAdminPreviewPermanentFailure({
        supabase,
        lead,
        clientId,
        leadId: leadId as string | number,
        errorMessage: reason,
        qaScore: typeof lead.previa_qa_score === "number" ? lead.previa_qa_score : null,
      });
    } else {
      result.requeued++;
      await logAutonomousSiteEvent(
        lead,
        `[Site IA] 🔄 ${reason}`,
        "warning",
        { reapedFrom: currentStatus, attempts },
        supabase,
      );
    }
  }

  return result;
}

/**
 * Loop contínuo do worker consumindo a fila de prévias solicitadas/retry, takedown e GC.
 */
export async function startAutonomousSiteWorker(
  signal?: AbortSignal,
  pollIntervalMs = 5000,
  runtimeOpts?: StartAutonomousWorkerRuntimeOptions
): Promise<void> {
  if (process.env.AUTONOMOUS_SITE_WORKER_ENABLED !== "true") {
    throw new Error("AUTONOMOUS_SITE_WORKER_ENABLED deve ser 'true' para iniciar o worker autônomo.");
  }
  const db = runtimeOpts?.supabase ?? supabaseAdmin;
  if (!db) {
    throw new Error("supabaseAdmin indisponível para iniciar o worker autônomo.");
  }
  console.log("[autonomous-worker] Worker autônomo iniciado na VPS.");

  const workerStartedAt = new Date().toISOString();
  const workerId = runtimeOpts?.workerId ?? `${os.hostname()}-${process.pid}`;
  const heartbeatIntervalMs = runtimeOpts?.heartbeatIntervalMs ?? 30_000;
  const basePreflight: WorkerPreflightSnapshot = runtimeOpts?.preflight ?? {
    ok: true,
    opencode: { ok: true },
    impeccable: { ok: true },
    chromium: { ok: true },
    vercelConfigured: Boolean(process.env.VERCEL_TOKEN?.trim()),
  };

  let currentLeadId: string | number | null = null;
  let currentLeadName: string | null = null;
  let currentStage: PreviewStageKey | null = null;
  let processedCount = 0;

  const emitHeartbeat = async (): Promise<void> => {
    await writeAutonomousWorkerHeartbeat(
      {
        workerId,
        startedAt: workerStartedAt,
        currentLeadId,
        currentLeadName,
        currentStage,
        processedCount,
        vercelConfigured: Boolean(process.env.VERCEL_TOKEN?.trim()),
        preflight: basePreflight,
      },
      { supabase: db }
    ).catch(() => null);
  };

  await emitHeartbeat();
  const heartbeatTimer = setInterval(() => {
    if (!signal?.aborted) {
      void emitHeartbeat();
    }
  }, heartbeatIntervalMs);
  heartbeatTimer.unref?.();

  let lastFollowupCheck = 0;
  let lastTakedownCheck = 0;
  let lastGcCheck = 0;

  try {
    while (!signal?.aborted) {
      try {
        // 0. Reap de leases expirados em estágios intermediários antes de buscar nova fila
        await reapStaleSitePreviewLeases(db);

        // 1. Processa fila de geração de novas prévias + retries elegíveis
        const { data: leads, error } = await db
          .from("leads_extraidos")
          .select("*")
          .in("previa_status", ["PREVIA_SOLICITADA", "PREVIA_RETRY_PENDENTE"])
          .lt("previa_tentativas", 3)
          .order("previa_solicitada_em", { ascending: true })
          .limit(20);

        if (error) {
          console.warn("[autonomous-worker] Erro ao consultar fila:", error.message);
        } else if (leads && leads.length > 0) {
          const nowMs = Date.now();
          const eligibleLeads = leads.filter((lead) => {
            if (lead.previa_status !== "PREVIA_RETRY_PENDENTE") return true;
            const bd = asBusinessDetails(lead.business_details);
            const retryAfterRaw = bd.preview_retry_after;
            if (typeof retryAfterRaw !== "string" || !retryAfterRaw.trim()) return true;
            const retryMs = Date.parse(retryAfterRaw);
            return !Number.isFinite(retryMs) || retryMs <= nowMs;
          });

          const policyByClient = new Map<string, Map<string, boolean>>();
          let chosen: (typeof leads)[number] | null = null;
          let chosenImmediate: (typeof leads)[number] | null = null;
          const blockedByClient = new Map<string, number[]>();

          for (const lead of eligibleLeads) {
            const cid = String(lead.client_id || "");
            const jid = String(lead.remoteJid || "");
            if (!cid) continue;

            const bd = asBusinessDetails(lead.business_details);
            const pJob = asBusinessDetails(bd.preview_job);
            const isManualOverride = pJob.manualOverride === true;
            const isImmediate = pJob.priority === "immediate";

            let allowed = true;
            if (!isManualOverride && jid && !isSyntheticLocalJid(jid)) {
              let policy = policyByClient.get(cid);
              if (!policy) {
                const jidsForClient = eligibleLeads
                  .filter((l) => String(l?.client_id || "") === cid)
                  .map((l) => String(l?.remoteJid || ""));
                policy = await resolveSitePreviewPolicyForLeads(cid, jidsForClient).catch(
                  () => new Map<string, boolean>(),
                );
                policyByClient.set(cid, policy);
              }
              allowed = policy.get(jid) === true;
            }

            if (!allowed) {
              if (lead.id) {
                const list = blockedByClient.get(cid) || [];
                list.push(Number(lead.id));
                blockedByClient.set(cid, list);
              }
              continue;
            }
            if (isImmediate && !chosenImmediate) {
              chosenImmediate = lead;
            }
            if (!chosen) chosen = lead;
          }

          for (const [cid, ids] of blockedByClient.entries()) {
            if (ids.length === 0) continue;
            await db
              .from("leads_extraidos")
              .update({ previa_status: null })
              .in("id", ids)
              .eq("client_id", cid)
              .in("previa_status", ["PREVIA_SOLICITADA", "PREVIA_RETRY_PENDENTE"]);
          }

          const selectedLead = chosenImmediate ?? chosen;
          if (selectedLead) {
            currentLeadId = (selectedLead.id as string | number) ?? null;
            currentLeadName =
              typeof selectedLead.nome_negocio === "string" ? selectedLead.nome_negocio : null;
            currentStage = "maps_photos";
            await emitHeartbeat();

            try {
              await processSingleLeadPreview(selectedLead, {
                supabase: db,
                onStageChange: async (stage, lid, lname) => {
                  currentLeadId = lid;
                  currentLeadName = lname;
                  currentStage = stage;
                  await emitHeartbeat();
                },
              });
            } finally {
              processedCount++;
              currentLeadId = null;
              currentLeadName = null;
              currentStage = null;
              await emitHeartbeat();
            }
          }
        }

        // 2. Verifica cadência de follow-ups anti-vácuo (a cada 60s)
        const now = Date.now();
        if (now - lastFollowupCheck >= 60_000) {
          lastFollowupCheck = now;
          await checkAndSendAutonomousFollowups(db);
        }

        // 3. Takedown automático de prévias expiradas na Vercel + storage (a cada 5 min)
        if (now - lastTakedownCheck >= 300_000) {
          lastTakedownCheck = now;
          await tickExpiredPreviewTakedown(db, now);
        }

        // 4. Garbage collection de diretórios temporários em /tmp e storage/previews (a cada 30 min)
        if (now - lastGcCheck >= 1_800_000) {
          lastGcCheck = now;
          await runPreviewStorageGc({ nowMs: now, supabase: db });
        }
      } catch (loopErr: unknown) {
        console.warn("[autonomous-worker] Exceção no ciclo do worker:", getErrorMessage(loopErr));
      }

      // Espera antes do próximo poll
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, pollIntervalMs);
        signal?.addEventListener("abort", () => clearTimeout(timer), { once: true });
      });
    }
  } finally {
    clearInterval(heartbeatTimer);
  }

  console.log("[autonomous-worker] Worker autônomo finalizado.");
}
