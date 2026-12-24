import crypto from "node:crypto";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { supabaseAdmin } from "@/lib/supabase_admin";
import { logTokenUsage } from "@/lib/token-usage";
import {
  ensureWorkspaceOpencode,
  provisionLeadWorkspace,
} from "./workspace-provisioner";
import {
  correctSiteQuality,
  editSiteWithImpeccable,
  generateSiteWithAutoCorrection,
} from "./site-generation-loop";
import {
  deleteVercelDeploymentAndProject,
  deployToVercel,
  downloadVercelDeploymentFiles,
  isAllowedDeployRelativePath,
  listVercelDeploymentFiles,
  verifyDeployedSiteSmoke,
  type VercelBuildStage,
} from "./vercel-deployer";
import type { TripleQAReport } from "./qa-inspector";
import {
  formatAutonomousProviderLabel,
  isKnownBrokenOrTextOnlyAutonomousModel,
  isModelCompatibleWithOpenCode,
  resolveAutonomousPreviewModels,
  resolveInternalBridgeBaseUrl,
  type ResolvedAutonomousModels,
} from "./autonomous-models";
import {
  ensurePreviewNoIndexMeta,
  isSafeTenantArchivePath,
  PREVIEW_ZIP_BUCKET,
  prunePreviewVersionArchives,
  restoreRecoverableHtmlBackup,
  restoreWorkspaceFromZipArchive,
  savePreviewVersionArchive,
  saveRecoverableHtmlBackup,
  uploadPreviewZipArchive,
} from "./preview-archive";
import {
  appendPreviewHistory,
  archivePreviewLiveLogs,
  createPreviewLiveLogBuffer,
  MAX_PREVIEW_VERSIONS,
  patchLeadBusinessDetails,
  PREVIEW_EDIT_COMMANDS,
  updatePreviewJobStage,
  writeAutonomousWorkerHeartbeat,
  type PreviewArchiveMetadata,
  type PreviewEditCommand,
  type PreviewEditScope,
  type PreviewLiveLogBuffer,
  type PreviewLiveLogSource,
  type PreviewStageKey,
  type PreviewVersionSnapshot,
  type WorkerPreflightSnapshot,
} from "./worker-telemetry";
import { signOpenCodeBridgeToken } from "./opencode-bridge-auth";
import * as opencodeBridge from "./opencode-bridge";
import type {
  OpenCodeBridgeSessionSummary,
  OpenCodeBridgeSwitchEvent,
} from "./opencode-bridge";
import {
  AUTO_FREE_MODEL_REF,
  isModelLevelFatalError,
  recordSiteBuilderOutcome,
} from "@/lib/ai-smart-free-router";
import { getCachedOpenRouterModels } from "@/lib/openrouter-model-discovery";
import { getCachedNvidiaModels } from "@/lib/nvidia-model-discovery";
import {
  deleteEditReferenceImagesBundle,
  isSafeEditRefBundlePath,
  materializeEditReferenceImagesToWorkspace,
  uploadEditReferenceImagesBundle,
  type ValidatedEditReferenceImage,
} from "./edit-reference-images";
import type { OpenCodeBridgeConfig, StructuredOpenCodeLog } from "./opencode-runner";

function safeGetBridgeSessionSummary(sessionKey: string): OpenCodeBridgeSessionSummary | null {
  try {
    return typeof opencodeBridge.getOpenCodeBridgeSessionSummary === "function"
      ? opencodeBridge.getOpenCodeBridgeSessionSummary(sessionKey)
      : null;
  } catch {
    return null;
  }
}

function safeClearBridgeSession(sessionKey: string): void {
  try {
    if (typeof opencodeBridge.clearOpenCodeBridgeSession === "function") {
      opencodeBridge.clearOpenCodeBridgeSession(sessionKey);
    }
  } catch {
    // Compatível com mocks parciais em testes unitários
  }
}

function safeSubscribeBridgeSwitch(
  jobIdPrefix: string,
  listener: (event: OpenCodeBridgeSwitchEvent) => void
): () => void {
  try {
    if (typeof opencodeBridge.subscribeOpenCodeBridgeSwitch === "function") {
      return opencodeBridge.subscribeOpenCodeBridgeSwitch(jobIdPrefix, listener);
    }
  } catch {
    // Compatível com mocks parciais em testes unitários
  }
  return () => { };
}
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
  isSafePreviewTargetUrl,
  PREVIEW_TRACK_PREFIX,
  updateTrackedPreviewTarget,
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
import { isPhoneExcludedForTenant } from "@/lib/personal-mode";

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

function parseNonNegativeTimeoutEnv(raw: string | undefined, fallback: number): number {
  const trimmed = (raw || "").trim();
  if (!trimmed) return fallback;
  const parsed = Number.parseInt(trimmed, 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

function resolveWorkerOpenCodeTimeouts(): { buildTimeoutMs: number; repairTimeoutMs: number } {
  return {
    buildTimeoutMs: parseNonNegativeTimeoutEnv(process.env.OPENCODE_BUILD_TIMEOUT_MS, 0),
    repairTimeoutMs: parseNonNegativeTimeoutEnv(process.env.OPENCODE_REPAIR_TIMEOUT_MS, 0),
  };
}

function formatDefectsList(violations: Array<{ code?: string; message?: string }>): string[] {
  return violations
    .slice(0, 10)
    .map((v) => `[${v.code || "defect"}] ${String(v.message || "").trim()}`.trim())
    .filter(Boolean);
}

export const REPAIR_CODE_ARTIFACT_FILES = [
  "index.html",
  "styles.css",
  "tokens.css",
  "script.js",
  "main.js",
  "DESIGN.md",
] as const;

const REBUILD_CLEANUP_CODE_FILES = [
  ...REPAIR_CODE_ARTIFACT_FILES,
  "index.html.prev",
] as const;

const MAX_PROMPT_BUSINESS_DATA_CHARS = 16_000;

/**
 * Garante de forma idempotente `<meta name="robots" content="noindex, nofollow">`
 * no `index.html` de um workspace restaurado de ZIP (cujos locks de prévia foram removidos).
 */
export async function ensureWorkspacePreviewNoIndex(workspaceDir: string): Promise<boolean> {
  const indexPath = path.join(workspaceDir, "index.html");
  const rawHtml = await fs.readFile(indexPath, "utf-8").catch(() => null);
  if (!rawHtml) return false;
  const nextHtml = ensurePreviewNoIndexMeta(rawHtml);
  if (nextHtml !== rawHtml) {
    await fs.writeFile(indexPath, nextHtml, "utf-8");
    return true;
  }
  return false;
}

/**
 * Restaura SOMENTE artefatos de código do backup local (`backupDir`) para um workspace
 * recém-provisionado, sem jamais sobrescrever `fotos/`, `BRAND-IDENTITY.json`,
 * `FOTOS-CATALOGO.json`, `PRODUCT.md`, `INFORMACOES-DO-NEGOCIO.txt` nem `AGENTS.md`.
 */
export async function restoreCodeArtifactsFromBackupDir(
  backupDir: string,
  targetWorkspaceDir: string
): Promise<{ restored: boolean; copiedFiles: string[] }> {
  const backupIndex = path.join(backupDir, "index.html");
  const indexStat = await fs.lstat(backupIndex).catch(() => null);
  if (!indexStat || !indexStat.isFile() || indexStat.size <= 200) {
    return { restored: false, copiedFiles: [] };
  }
  const indexHtml = await fs.readFile(backupIndex, "utf-8").catch(() => "");
  if (!/<\/(?:html|body)\s*>/i.test(indexHtml)) {
    return { restored: false, copiedFiles: [] };
  }

  const copiedFiles: string[] = [];
  for (const fileName of REPAIR_CODE_ARTIFACT_FILES) {
    const src = path.join(backupDir, fileName);
    const stat = await fs.lstat(src).catch(() => null);
    if (!stat || !stat.isFile()) continue;
    await fs.copyFile(src, path.join(targetWorkspaceDir, fileName));
    copiedFiles.push(fileName);
  }

  return {
    restored: copiedFiles.includes("index.html"),
    copiedFiles,
  };
}

async function removeRestoredCodeArtifacts(workspaceDir: string): Promise<void> {
  for (const fileName of REBUILD_CLEANUP_CODE_FILES) {
    await fs.rm(path.join(workspaceDir, fileName), { force: true }).catch(() => { });
  }
}

async function readWorkspaceBusinessData(workspace: {
  workspaceDir: string;
  txtPath?: string;
}): Promise<string | undefined> {
  const candidates = [
    workspace.txtPath,
    path.join(workspace.workspaceDir, "INFORMACOES-DO-NEGOCIO.txt"),
  ].filter((p): p is string => typeof p === "string" && p.trim().length > 0);

  const seen = new Set<string>();
  for (const filePath of candidates) {
    const resolved = path.resolve(filePath);
    if (seen.has(resolved)) continue;
    seen.add(resolved);
    try {
      const raw = await fs.readFile(resolved, "utf-8");
      const trimmed = raw.trim();
      if (trimmed) {
        return trimmed.length > MAX_PROMPT_BUSINESS_DATA_CHARS
          ? `${trimmed.slice(0, MAX_PROMPT_BUSINESS_DATA_CHARS)}\n[... truncado; consulte INFORMACOES-DO-NEGOCIO.txt para detalhes completos ...]`
          : trimmed;
      }
    } catch {
      // tenta próximo candidato
    }
  }
  return undefined;
}

async function persistRecoverableHtmlSnapshot(params: {
  workspaceDir: string;
  backupDir: string;
  clientId: string;
  leadId: string | number;
  supabase?: typeof supabaseAdmin;
}): Promise<{ saved: boolean; storagePath?: string }> {
  try {
    const indexPath = path.join(params.workspaceDir, "index.html");
    const stat = await fs.stat(indexPath).catch(() => null);
    if (!stat || !stat.isFile() || stat.size <= 200) {
      return { saved: false };
    }
    const indexHtml = await fs.readFile(indexPath, "utf-8").catch(() => "");
    if (!/<\/(?:html|body)\s*>/i.test(indexHtml)) {
      // HTML truncado (ex.: build morto por timeout) não é recuperável.
      return { saved: false };
    }

    let localCopied = false;
    try {
      await fs.mkdir(params.backupDir, { recursive: true });
      await fs.cp(params.workspaceDir, params.backupDir, { recursive: true });
      localCopied = true;
    } catch {
      // fallback: storage durável ainda será tentado abaixo
    }

    const storageRes = await saveRecoverableHtmlBackup({
      clientId: params.clientId,
      leadId: params.leadId,
      workspaceDir: params.workspaceDir,
      supabase: params.supabase,
    }).catch(() => ({ ok: false as const }));

    const storagePath = storageRes.ok ? storageRes.path : undefined;
    return {
      saved: localCopied || Boolean(storagePath),
      ...(storagePath ? { storagePath } : {}),
    };
  } catch {
    return { saved: false };
  }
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

  if (await isPhoneExcludedForTenant(clientId, remoteJid)) {
    throw new Error("Bloqueado na lista de exceções pessoais");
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

  if (await isPhoneExcludedForTenant(clientId, remoteJid)) {
    return false;
  }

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

  // Claim atômico de idempotência antes de disparar (restrito a prévias aprovadas/aguardando entrega)
  const claimIso = new Date().toISOString();
  let claimQuery = supabase
    .from("leads_extraidos")
    .update({ previa_ping_enviado_em: claimIso })
    .eq("id", leadId)
    .eq("client_id", clientId)
    .is("previa_ping_enviado_em", null);
  if (typeof (claimQuery as { in?: unknown }).in === "function") {
    claimQuery = claimQuery.in("previa_status", ["PREVIA_PRONTA", "PREVIA_AGUARDANDO_ENTREGA"]);
  }
  const { data: claimed, error: claimErr } = await claimQuery.select("id").maybeSingle();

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
    if (await isPhoneExcludedForTenant(lead.client_id, lead.remoteJid)) continue;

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

async function loadRecentTenantSiteAesthetics(
  db: typeof supabaseAdmin,
  clientId: string | null | undefined,
  excludeLeadId: string | number
): Promise<Array<{ leadName?: string; niche?: string; paletteMode?: "light" | "dark"; seedHex?: string }>> {
  try {
    let query = db
      .from("leads_extraidos")
      .select("id, nome_negocio, ramo_negocio, link_previa, previa_status, business_details")
      .order("updated_at", { ascending: false })
      .limit(24);
    if (clientId) {
      query = query.eq("client_id", clientId);
    }
    const { data, error } = await query;
    if (error || !Array.isArray(data)) return [];
    const results: Array<{ leadName?: string; niche?: string; paletteMode?: "light" | "dark"; seedHex?: string }> = [];
    for (const row of data) {
      if (String(row.id) === String(excludeLeadId)) continue;
      const bd =
        row.business_details && typeof row.business_details === "object"
          ? (row.business_details as Record<string, unknown>)
          : {};
      const brand =
        bd.preview_brand && typeof bd.preview_brand === "object"
          ? (bd.preview_brand as Record<string, unknown>)
          : null;
      const mode =
        brand?.paletteMode === "dark" || brand?.mode === "dark"
          ? "dark"
          : brand?.paletteMode === "light" || brand?.mode === "light"
            ? "light"
            : undefined;
      const paletteRec =
        brand?.palette && typeof brand.palette === "object"
          ? (brand.palette as Record<string, unknown>)
          : null;
      const rawSeed =
        typeof brand?.seedHex === "string"
          ? brand.seedHex
          : typeof paletteRec?.seedHex === "string"
            ? paletteRec.seedHex
            : undefined;
      const hasPreview = Boolean(
        row.link_previa ||
          row.previa_status === "pronta" ||
          row.previa_status === "entregue" ||
          brand
      );
      if (!hasPreview || (!mode && !rawSeed)) continue;
      results.push({
        leadName: typeof row.nome_negocio === "string" ? row.nome_negocio : undefined,
        niche: typeof row.ramo_negocio === "string" ? row.ramo_negocio : undefined,
        paletteMode: mode,
        seedHex: rawSeed,
      });
      if (results.length >= 6) break;
    }
    return results;
  } catch {
    return [];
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
  /** Intervalo do ticker de guarda de cancelamento/lease em ms (padrão: 2500). */
  guardIntervalMs?: number;
  onStageChange?: (stage: PreviewStageKey, leadId: string | number, leadName: string) => Promise<void> | void;
}

export interface CancelSitePreviewJobParams {
  clientId: string;
  leadId: string | number;
  supabase?: typeof supabaseAdmin;
}

export interface CancelSitePreviewJobResult {
  ok: boolean;
  status: number;
  previaStatus?: string | null;
  alreadyCancelled?: boolean;
  message?: string;
  error?: string;
}

export interface RetryOrRegenerateSitePreviewParams {
  clientId: string;
  leadId: string | number;
  overrideModel?: string | null;
  testMode?: boolean;
  themePreference?: "auto" | "light" | "dark";
  extraNote?: string | null;
  retryMode?: "repair" | "rebuild";
  supabase?: typeof supabaseAdmin;
}

export interface RetryOrRegenerateSitePreviewResult {
  ok: boolean;
  status: number;
  leadId?: string | number;
  runId?: string;
  previaStatus?: string;
  testMode?: boolean;
  hasWhatsApp?: boolean;
  overrideModel?: string | null;
  retryMode?: "repair" | "rebuild";
  requestedAt?: string;
  message?: string;
  error?: string;
}

export interface RequestSitePreviewEditParams {
  clientId: string;
  leadId: string | number;
  instruction?: string;
  command?: PreviewEditCommand;
  scope?: PreviewEditScope;
  includeVisualContext?: boolean;
  referenceImages?: ValidatedEditReferenceImage[];
  overrideModel?: string | null;
  supabase?: typeof supabaseAdmin;
}

export interface RequestSitePreviewEditResult {
  ok: boolean;
  status: number;
  leadId?: string | number;
  runId?: string;
  previaStatus?: string;
  command?: PreviewEditCommand;
  scope?: PreviewEditScope;
  referenceImagesCount?: number;
  overrideModel?: string | null;
  requestedAt?: string;
  message?: string;
  error?: string;
}

export interface RollbackSitePreviewVersionParams {
  clientId: string;
  leadId: string | number;
  versionId: string;
  supabase?: typeof supabaseAdmin;
}

export interface RollbackSitePreviewVersionResult {
  ok: boolean;
  status: number;
  leadId?: string | number;
  versionId?: string;
  targetUrl?: string | null;
  trackedUrl?: string | null;
  qaScore?: number | null;
  message?: string;
  error?: string;
}

export interface DeleteOrClearSitePreviewParams {
  clientId: string;
  leadId: string | number;
  confirmProtected?: boolean;
  deleteSyntheticLead?: boolean;
  supabase?: typeof supabaseAdmin;
}

export interface DeleteOrClearSitePreviewCleanedExternal {
  storageRemovedCount: number;
  vercelTakenDown: boolean;
  trackingRemoved: boolean;
  scheduledDeliveriesCancelled: number;
  localBackupRemoved: boolean;
}

export interface DeleteOrClearSitePreviewResult {
  ok: boolean;
  status: number;
  deletedRow: boolean;
  cleanedExternal: DeleteOrClearSitePreviewCleanedExternal;
  code?: "PROTECTED_LEAD" | "NOT_FOUND" | "INVALID_PARAMS" | "DB_ERROR";
  message?: string;
  error?: string;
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

function isCurrentJobRunOwned(current: Record<string, unknown>, expectedRunId: string): boolean {
  const currentJob = asBusinessDetails(current.preview_job);
  return (
    currentJob.cancelRequested !== true &&
    String(currentJob.runId || "").trim() === expectedRunId
  );
}

const CANCELLABLE_PREVIEW_STATUSES = new Set<string>([
  "PREVIA_SOLICITADA",
  "GERANDO_WORKSPACE",
  "EXECUTANDO_OPENCODE",
  "FAZENDO_DEPLOY",
  "INSPECIONANDO_QA",
  "PREVIA_RETRY_PENDENTE",
]);

const RESTORABLE_EDIT_READY_STATUSES = new Set<string>([
  "PREVIA_PRONTA",
  "PREVIA_AGUARDANDO_ENTREGA",
  "PREVIA_ENVIADA",
  "PREVIA_ENTREGUE",
  "PREVIA_ACEITA_X1",
  "REUNIAO_AGENDADA",
]);

const PREVIEW_EDIT_COMMAND_SET = new Set<PreviewEditCommand>(PREVIEW_EDIT_COMMANDS);
const PREVIEW_VERSION_ID_RE = /^[a-zA-Z0-9_-]{4,64}$/;
const EDIT_VISION_MODEL_RE =
  /(?:^|[\/\-_:])(claude|gpt-4o|gpt-4\.1|gpt-4\.5|gpt-5|o3|o4|gemini|gemma-3|gemma-4|llama-4|pixtral|vision|vl|vlm|omni|multimodal|llava|internvl|molmo|neva|vila|paligemma|kosmos|kimi-k2\.5|mistral-medium-3|mistral-small-3\.1|qwen3-vl|qwen2\.5-vl|nemotron-3\.5-super-vl|glm-4\.5v|glm-4\.6v|combo-principal)(?:$|[\/\-_:.])/i;

function isVisionCapableEditModelRef(modelRef: string | null | undefined): boolean {
  const clean = (modelRef || "").trim();
  if (!clean || isKnownBrokenOrTextOnlyAutonomousModel(clean)) return false;
  if (/^combo:/i.test(clean)) return true;

  const lower = clean.toLowerCase();
  try {
    if (lower.startsWith("openrouter:") && typeof getCachedOpenRouterModels === "function") {
      const targetId = lower.slice("openrouter:".length).trim();
      const cached = getCachedOpenRouterModels(true).find(
        (m) => m.id.trim().toLowerCase() === targetId,
      );
      if (cached && Array.isArray(cached.inputModalities) && cached.inputModalities.length > 0) {
        return cached.inputModalities.some((mod) => mod.trim().toLowerCase() === "image");
      }
    } else if (lower.startsWith("nvidia:") && typeof getCachedNvidiaModels === "function") {
      const targetId = lower.slice("nvidia:".length).trim();
      const cached = getCachedNvidiaModels().find(
        (m) => m.id.trim().toLowerCase() === targetId,
      );
      if (cached) {
        if (Array.isArray(cached.inputModalities) && cached.inputModalities.length > 0) {
          return cached.inputModalities.some((mod) => mod.trim().toLowerCase() === "image");
        }
        if (typeof cached.supportsVision === "boolean") {
          return cached.supportsVision;
        }
      }
    }
  } catch {
    // fallback para heurística de nome abaixo
  }

  return EDIT_VISION_MODEL_RE.test(clean);
}

/**
 * Seleciona o primeiro modelo com suporte a visão (`isVisionCapableEditModelRef`)
 * entre `qaModelRef`, `smallModelRef`, `buildModelRef` (e `repairModelRef`),
 * evitando enviar detecção de logo/paleta para um modelo `text-only`.
 */
export function selectVisionBrandAnalysisModelRef(
  models: Pick<
    ResolvedAutonomousModels,
    "qaModelRef" | "smallModelRef" | "buildModelRef" | "repairModelRef"
  >
): string | undefined {
  const candidates = [
    models.qaModelRef,
    models.smallModelRef,
    models.buildModelRef,
    models.repairModelRef,
  ]
    .map((m) => (typeof m === "string" ? m.trim() : ""))
    .filter(Boolean);

  return candidates.find((ref) => isVisionCapableEditModelRef(ref));
}

function stageToLiveLogSource(stage: PreviewStageKey): PreviewLiveLogSource {
  switch (stage) {
    case "maps_photos":
      return "maps";
    case "brand_palette":
      return "brand";
    case "opencode":
      return "opencode";
    case "vercel_deploy":
      return "vercel";
    case "qa_audit":
      return "qa";
    case "whatsapp_delivery":
    default:
      return "pipeline";
  }
}

function extractTrackedTokenFromUrls(
  deployment: Record<string, unknown>,
  linkPrevia: unknown
): string | null {
  const depToken = typeof deployment.token === "string" ? deployment.token.trim() : "";
  if (depToken) return depToken;
  const candidates = [
    typeof linkPrevia === "string" ? linkPrevia.trim() : "",
    typeof deployment.trackedUrl === "string" ? deployment.trackedUrl.trim() : "",
  ];
  for (const url of candidates) {
    const match = url.match(/\/p\/([A-Za-z0-9_-]{4,80})(?:\/|$)/);
    if (match?.[1]) return match[1];
  }
  return null;
}

function sanitizeStoredPreviewVersions(
  rawVersions: unknown,
  clientId: string,
  leadId: string | number
): PreviewVersionSnapshot[] {
  if (!Array.isArray(rawVersions)) return [];
  const prefix = `${clientId}/lead-${String(leadId)}/`;
  const out: PreviewVersionSnapshot[] = [];
  const seenIds = new Set<string>();
  for (const item of rawVersions) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    const versionId = typeof rec.versionId === "string" ? rec.versionId.trim() : "";
    const archivePath = typeof rec.archivePath === "string" ? rec.archivePath.trim() : "";
    if (!PREVIEW_VERSION_ID_RE.test(versionId) || seenIds.has(versionId)) continue;
    if (!isSafeTenantArchivePath(archivePath, clientId) || !archivePath.startsWith(prefix)) continue;
    seenIds.add(versionId);
    out.push({
      versionId,
      createdAt:
        typeof rec.createdAt === "string" && rec.createdAt.trim()
          ? rec.createdAt.trim()
          : new Date().toISOString(),
      label:
        typeof rec.label === "string" && rec.label.trim()
          ? rec.label.trim().slice(0, 120)
          : "Versão salva",
      archivePath,
      targetUrl:
        typeof rec.targetUrl === "string" && rec.targetUrl.trim() ? rec.targetUrl.trim() : null,
      deploymentId:
        typeof rec.deploymentId === "string" && rec.deploymentId.trim()
          ? rec.deploymentId.trim()
          : null,
      projectName:
        typeof rec.projectName === "string" && rec.projectName.trim() ? rec.projectName.trim() : null,
      qaScore:
        typeof rec.qaScore === "number" && Number.isFinite(rec.qaScore) ? rec.qaScore : null,
      modelUsed:
        typeof rec.modelUsed === "string" && rec.modelUsed.trim() ? rec.modelUsed.trim() : null,
      ...(typeof rec.command === "string" &&
        PREVIEW_EDIT_COMMAND_SET.has(rec.command as PreviewEditCommand)
        ? { command: rec.command as PreviewEditCommand }
        : {}),
      ...(typeof rec.instruction === "string" && rec.instruction.trim()
        ? { instruction: rec.instruction.trim().slice(0, 200) }
        : {}),
    });
  }
  return out;
}

const DEFAULT_GUARD_WATCHER_INTERVAL_MS = 2500;
const DEFAULT_PREVIEW_TTL_MS = 72 * 60 * 60 * 1000;
const PREVIEW_JOB_LEASE_MS = 25 * 60 * 1000;
const TMP_WORKSPACE_GC_TTL_MS = 6 * 60 * 60 * 1000;
const STORAGE_PREVIEW_GC_TTL_MS = 7 * 24 * 60 * 60 * 1000;

class PreviewJobCancelledError extends Error {
  constructor(message = "Geração cancelada ou substituída por novo run.") {
    super(message);
    this.name = "PreviewJobCancelledError";
  }
}

function hasRealWhatsAppForLead(lead: { telefone?: unknown; remoteJid?: unknown }): boolean {
  const remoteJid = typeof lead.remoteJid === "string" ? lead.remoteJid.trim() : "";
  if (remoteJid) {
    if (remoteJid.toLowerCase().endsWith("@local")) return false;
    if (/^ig(?:-pending)?:/i.test(remoteJid)) return false;
  }
  const phone = typeof lead.telefone === "string" ? lead.telefone.trim() : "";
  const phoneDigits = phone.replace(/\D/g, "");
  if (phoneDigits.length >= 10) return true;
  return Boolean(remoteJid);
}

function isSafeTenantStoragePath(clientId: string, candidatePath: string): boolean {
  const cleanClient = clientId.trim();
  const cleanPath = candidatePath.trim();
  if (!cleanClient || !cleanPath) return false;
  if (cleanPath.includes("\0") || cleanPath.includes("\\")) return false;
  if (!cleanPath.startsWith(`${cleanClient}/`)) return false;
  const segments = cleanPath.split("/");
  return segments.every((seg) => seg.length > 0 && seg !== "." && seg !== "..");
}

/**
 * Confirma no banco se o `expectedRunId` de um job de prévia ainda é o run ativo:
 * - registro existe em `leads_extraidos` para `(id, client_id)`;
 * - `previa_status` não é `null` nem `"PREVIA_CANCELADA"`;
 * - `business_details.preview_job.cancelRequested !== true`;
 * - `business_details.preview_job.runId === expectedRunId`.
 */
export async function isJobRunStillActive(
  leadId: string | number,
  clientId: string,
  expectedRunId: string,
  supabase: typeof supabaseAdmin = supabaseAdmin
): Promise<boolean> {
  const cleanClientId = typeof clientId === "string" ? clientId.trim() : "";
  const cleanRunId = typeof expectedRunId === "string" ? expectedRunId.trim() : "";
  if (
    !supabase ||
    !cleanClientId ||
    !cleanRunId ||
    leadId === undefined ||
    leadId === null ||
    String(leadId).trim() === ""
  ) {
    return false;
  }

  try {
    const { data, error } = await supabase
      .from("leads_extraidos")
      .select("id, previa_status, business_details")
      .eq("id", leadId)
      .eq("client_id", cleanClientId)
      .maybeSingle();

    if (error || !data) {
      return false;
    }

    const row = (Array.isArray(data) ? data[0] : data) as Record<string, unknown> | null;
    if (!row) return false;

    const status = typeof row.previa_status === "string" ? row.previa_status.trim() : "";
    if (!status || status === "PREVIA_CANCELADA") {
      return false;
    }

    const bd = asBusinessDetails(row.business_details);
    const job = asBusinessDetails(bd.preview_job);
    if (job.cancelRequested === true) {
      return false;
    }

    const currentRunId = typeof job.runId === "string" ? job.runId.trim() : "";
    return currentRunId === cleanRunId;
  } catch {
    return false;
  }
}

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

export interface ResolvedPreviewAgentOptions {
  deliveryTiming: PreviewDeliveryTiming;
  deliveryMode: PreviewDeliveryMode;
  closerMode: "off" | "proposal_generic" | "sites_method";
  pingMessageTemplate: string | null;
  preferredSlots?: string[];
  /** Opções cruas de `agent_settings.options` (modelos site_preview_*_model etc.). */
  rawOptions: Record<string, unknown>;
}

export async function resolvePreviewAgentOptions(
  supabase: NonNullable<typeof supabaseAdmin>,
  clientId: string,
  instanceName: string | null,
  opts?: { origin?: "whatsapp" | "manual" }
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
    } else if (opts?.origin !== "manual") {
      // Em gerações manuais sem instanceName, NÃO herdar site_preview_build_model do 1º agente WhatsApp do banco.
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

async function restoreWorkspaceFromVercelDeployment(params: {
  lead: Record<string, unknown>;
  bd: Record<string, unknown>;
  workspaceDir: string;
}): Promise<boolean> {
  try {
    const deployment = asBusinessDetails(params.bd.preview_deployment);
    const depId = typeof deployment.deploymentId === "string" ? deployment.deploymentId.trim() : "";
    const targetUrl = typeof deployment.targetUrl === "string" ? deployment.targetUrl.trim() : "";
    const rawLink = typeof params.lead.link_previa === "string" ? params.lead.link_previa.trim() : "";
    const deploymentRef =
      depId ||
      targetUrl ||
      (rawLink && /^https?:\/\/[^/]+\.vercel\.app(?:\/|$)/i.test(rawLink) ? rawLink : "");
    if (!deploymentRef) return false;

    const listed = await listVercelDeploymentFiles(deploymentRef);
    if (!listed.ok || !listed.deploymentId) return false;

    const eligible = listed.files.filter((f) =>
      isAllowedDeployRelativePath(f.path, { excludeVercelJson: true })
    );
    if (!eligible.some((f) => f.path.toLowerCase() === "index.html")) return false;

    const downloaded = await downloadVercelDeploymentFiles(listed.deploymentId, eligible, {
      concurrency: 4,
    });
    if (!downloaded.ok || downloaded.entries.length === 0) return false;

    const resolvedRoot = path.resolve(params.workspaceDir);
    const rootPrefix = resolvedRoot.endsWith(path.sep) ? resolvedRoot : `${resolvedRoot}${path.sep}`;
    await fs.mkdir(resolvedRoot, { recursive: true });

    let hasIndexHtml = false;
    for (const entry of downloaded.entries) {
      const rel = entry.file.replace(/\\/g, "/").replace(/^\/+/, "");
      if (!isAllowedDeployRelativePath(rel, { excludeVercelJson: true })) continue;
      const target = path.resolve(resolvedRoot, rel);
      if (!target.startsWith(rootPrefix)) continue;
      await fs.mkdir(path.dirname(target), { recursive: true });
      await fs.writeFile(target, entry.buffer);
      if (rel.toLowerCase() === "index.html" && entry.buffer.byteLength > 200) {
        hasIndexHtml = true;
      }
    }
    return hasIndexHtml;
  } catch {
    return false;
  }
}

async function resolveTrackedPreviewLinkForLead(params: {
  supabase: NonNullable<typeof supabaseAdmin>;
  clientId: string;
  targetUrl: string;
  remoteJid: string | null;
  leadId: string | number;
  instanceName: string | null;
  leadName: string;
  existingToken?: string | null;
  existingTrackedUrl?: string | null;
}): Promise<{ finalUrl: string; token: string | null; expiresAt: string | null }> {
  const existingToken = typeof params.existingToken === "string" ? params.existingToken.trim() : "";
  const existingTrackedUrl =
    typeof params.existingTrackedUrl === "string" ? params.existingTrackedUrl.trim() : "";

  if (existingToken) {
    try {
      const updated = await updateTrackedPreviewTarget({
        token: existingToken,
        clientId: params.clientId,
        newTargetUrl: params.targetUrl,
      });
      if (updated.ok) {
        const preservedUrl =
          existingTrackedUrl && existingTrackedUrl.includes(`/p/${existingToken}`)
            ? existingTrackedUrl
            : params.targetUrl;
        return {
          finalUrl: preservedUrl,
          token: existingToken,
          expiresAt: updated.record?.expiresAt ?? null,
        };
      }
    } catch {
      // fallback abaixo se o registro antigo não existir
    }
  }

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
    !qaReport.http.ok ? qaReport.error || "HTTP não retornou 200" : null,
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

async function extractUsedPhotosFromWorkspace(workspaceDir: string): Promise<string[]> {
  const seen = new Set<string>();
  const photoRe = /fotos\/(?!contact[-_]?sheet)[a-z0-9_.-]+\.(?:jpe?g|png|webp|gif|svg)/gi;
  try {
    const entries = await fs.readdir(workspaceDir);
    for (const entry of entries) {
      if (!/\.(?:html|css|m?js)$/i.test(entry)) continue;
      const fullPath = path.join(workspaceDir, entry);
      const st = await fs.stat(fullPath).catch(() => null);
      if (!st || !st.isFile() || st.size > 2 * 1024 * 1024) continue;
      const content = await fs.readFile(fullPath, "utf-8").catch(() => "");
      for (const match of content.match(photoRe) || []) {
        seen.add(match);
      }
    }
  } catch {
    // non-fatal
  }
  return Array.from(seen);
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
  if (lead.previa_status === "PREVIA_CANCELADA" || prevPreviewJob.cancelRequested === true) {
    return false;
  }
  const rawEditRequest =
    prevPreviewJob.edit_request &&
      typeof prevPreviewJob.edit_request === "object" &&
      !Array.isArray(prevPreviewJob.edit_request)
      ? (prevPreviewJob.edit_request as Record<string, unknown>)
      : null;
  const isEditMode = prevPreviewJob.retry_mode === "edit" && rawEditRequest !== null;
  const prevDeployment = asBusinessDetails(prevBusinessDetails.preview_deployment);
  const prevArchive = asBusinessDetails(prevBusinessDetails.preview_archive);
  const prevArchivePath = typeof prevArchive.path === "string" ? prevArchive.path.trim() : null;
  const existingTrackedToken = extractTrackedTokenFromUrls(prevDeployment, lead.link_previa);
  const existingTrackedUrl =
    (typeof lead.link_previa === "string" && lead.link_previa.trim()) ||
    (typeof prevDeployment.trackedUrl === "string" && prevDeployment.trackedUrl.trim()) ||
    null;
  const existingPreviewVersions = sanitizeStoredPreviewVersions(
    prevBusinessDetails.preview_versions,
    policyClientId,
    leadId as string | number
  );
  const policyRemoteJid = typeof lead.remoteJid === "string" ? lead.remoteJid : "";
  const isManualOverride = prevPreviewJob.manualOverride === true || isEditMode;
  const isTestMode = prevPreviewJob.testMode === true || isSyntheticLocalJid(policyRemoteJid);
  const skipWhatsAppDelivery = isEditMode || prevPreviewJob.skip_whatsapp_delivery === true;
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
    const { data: casMaxRow } = await db
      .from("leads_extraidos")
      .update({
        previa_status: "PREVIA_FALHA_DEFINITIVA",
        previa_error: maxErr,
      })
      .eq("id", leadId)
      .eq("client_id", policyClientId)
      .in("previa_status", ["PREVIA_SOLICITADA", "PREVIA_RETRY_PENDENTE"])
      .select("id")
      .maybeSingle();
    if (casMaxRow) {
      await notifyAdminPreviewPermanentFailure({
        supabase: db,
        lead,
        clientId: policyClientId,
        leadId: leadId as string | number,
        errorMessage: maxErr,
        qaScore: typeof lead.previa_qa_score === "number" ? lead.previa_qa_score : null,
      });
    }
    return false;
  }

  // Claim atômico do lead na fila antes de iniciar geração + runId + lease_until / heartbeat_at
  const attemptNumber = currentAttempts + 1;
  const claimNowIso = new Date(nowMs).toISOString();
  const leaseUntilIso = new Date(nowMs + PREVIEW_JOB_LEASE_MS).toISOString();
  const activeRunId =
    typeof prevPreviewJob.runId === "string" && prevPreviewJob.runId.trim()
      ? prevPreviewJob.runId.trim()
      : crypto.randomUUID();
  const archivedLiveLogs = archivePreviewLiveLogs(prevPreviewJob, claimNowIso);
  const claimedPreviewJob: Record<string, unknown> = {
    ...prevPreviewJob,
    runId: activeRunId,
    cancelRequested: false,
    attempt: attemptNumber,
    origin: jobOrigin,
    testMode: isTestMode,
    current_stage: isEditMode ? "opencode" : "maps_photos",
    stages: {},
    last_error: null,
    ...(isEditMode ? { last_edit_error: null } : {}),
    live_logs: [],
    live_log_last: null,
    ...(archivedLiveLogs.length > 0 ? { live_logs_history: archivedLiveLogs } : {}),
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
      previa_error: null,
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
  const jobAbortController = new AbortController();

  const ensureRunActive = async (checkpointLabel?: string): Promise<void> => {
    if (jobAbortController.signal.aborted) {
      throw new PreviewJobCancelledError(
        checkpointLabel ? `Geração cancelada/substituída antes de ${checkpointLabel}.` : undefined
      );
    }
    const stillActive = await isJobRunStillActive(leadIdKey, policyClientId, activeRunId, db);
    if (!stillActive) {
      const cancelErr = new PreviewJobCancelledError(
        checkpointLabel ? `Geração cancelada/substituída antes de ${checkpointLabel}.` : undefined
      );
      if (!jobAbortController.signal.aborted) {
        jobAbortController.abort(cancelErr);
      }
      throw cancelErr;
    }
  };

  const guardIntervalMs =
    typeof opts?.guardIntervalMs === "number" && Number.isFinite(opts.guardIntervalMs) && opts.guardIntervalMs >= 10
      ? Math.round(opts.guardIntervalMs)
      : DEFAULT_GUARD_WATCHER_INTERVAL_MS;
  const leaseRenewalStepMs = Math.min(15_000, guardIntervalMs * 2);
  let guardTickRunning = false;
  let lastLeaseRenewMs = Date.now();

  const runGuardTick = async (): Promise<void> => {
    if (jobAbortController.signal.aborted || guardTickRunning) return;
    guardTickRunning = true;
    try {
      const stillActive = await isJobRunStillActive(leadIdKey, policyClientId, activeRunId, db);
      if (!stillActive) {
        if (!jobAbortController.signal.aborted) {
          jobAbortController.abort(
            new PreviewJobCancelledError("Geração cancelada, removida ou substituída durante execução.")
          );
        }
        return;
      }
      const tickNowMs = Date.now();
      if (tickNowMs - lastLeaseRenewMs >= leaseRenewalStepMs) {
        lastLeaseRenewMs = tickNowMs;
        const tickIso = new Date(tickNowMs).toISOString();
        const renewedLeaseIso = new Date(tickNowMs + PREVIEW_JOB_LEASE_MS).toISOString();
        await patchLeadBusinessDetails(
          leadIdKey,
          policyClientId,
          (current) => {
            const currentJob = asBusinessDetails(current.preview_job);
            if (
              currentJob.cancelRequested === true ||
              String(currentJob.runId || "").trim() !== activeRunId
            ) {
              return current;
            }
            return {
              ...current,
              preview_job: {
                ...currentJob,
                heartbeat_at: tickIso,
                lease_until: renewedLeaseIso,
              },
            };
          },
          { supabase: db }
        ).catch(() => null);
      }
    } finally {
      guardTickRunning = false;
    }
  };

  const guardWatcher = setInterval(() => {
    void runGuardTick();
  }, guardIntervalMs);
  guardWatcher.unref?.();

  let activeStage: PreviewStageKey = isEditMode ? "opencode" : "maps_photos";
  const liveLogBuffer: PreviewLiveLogBuffer = createPreviewLiveLogBuffer({
    leadId: leadIdKey,
    clientId: policyClientId,
    runId: activeRunId,
    supabase: db,
  });

  const forwardStructuredLog = (ev: StructuredOpenCodeLog): void => {
    liveLogBuffer.push({
      source: ev.source,
      level: ev.level,
      stage: "opencode",
      message: ev.message,
    });
  };

  const reportStage = async (
    stage: PreviewStageKey,
    status: "pending" | "running" | "done" | "error" | "skipped",
    detail?: string,
    meta?: Record<string, unknown>,
    extraJobFields?: Record<string, unknown>
  ): Promise<void> => {
    if (jobAbortController.signal.aborted) return;
    activeStage = stage;
    if (detail) {
      liveLogBuffer.push({
        source: stageToLiveLogSource(stage),
        level:
          status === "error"
            ? "error"
            : status === "done"
              ? "success"
              : status === "running"
                ? "step"
                : "info",
        stage,
        message: detail,
      });
    }
    await updatePreviewJobStage(
      leadIdKey,
      policyClientId,
      stage,
      { status, detail, meta, extraJobFields, expectedRunId: activeRunId },
      { supabase: db, expectedRunId: activeRunId }
    ).catch(() => null);
    if (opts?.onStageChange && !jobAbortController.signal.aborted) {
      await Promise.resolve(opts.onStageChange(stage, leadIdKey, nome)).catch(() => null);
    }
  };

  let workspaceDir: string | null = null;
  let lastQaReport: TripleQAReport | null = null;
  let hasRecoverableHtml = prevPreviewJob.has_recoverable_html === true;
  let recoverableHtmlPath: string | null =
    typeof prevPreviewJob.recoverable_html_path === "string" && prevPreviewJob.recoverable_html_path.trim()
      ? prevPreviewJob.recoverable_html_path.trim()
      : null;
  let lastDefects: string[] = Array.isArray(prevPreviewJob.last_defects)
    ? prevPreviewJob.last_defects
      .filter((d): d is string => typeof d === "string" && d.trim().length > 0)
      .slice(0, 10)
    : [];
  let snapshotPersistedForWorkspace = false;
  let resolvedBuildModelForHistory: string | null = compatibleOverrideModel || null;
  let activeBridgeJobId: string | null = null;
  let activeBridgeBuildSummary: OpenCodeBridgeSessionSummary | null = null;
  let unsubscribeBridgeSwitch: (() => void) | null = null;
  let preEditVersionSnapshot: PreviewVersionSnapshot | null = null;
  let workspaceBrandSummary: unknown = prevBusinessDetails.preview_brand ?? null;
  let activeEditRefBundlePath: string | null =
    isEditMode && typeof rawEditRequest?.referenceImagesBundlePath === "string"
      ? rawEditRequest.referenceImagesBundlePath.trim() || null
      : null;
  const backupDir = path.resolve(process.cwd(), "storage", "previews", String(leadId));

  try {
    console.log(
      `[autonomous-worker] Iniciando ${isEditMode ? "edição cirúrgica" : "geração autônoma"} para lead #${leadId} ("${nome}", tentativa ${attemptNumber}/3, runId=${activeRunId})`
    );
    liveLogBuffer.push({
      source: isEditMode ? "edit" : "pipeline",
      level: "step",
      stage: activeStage,
      message: isEditMode
        ? `Iniciando edição cirúrgica (/impeccable) para ${nome}`
        : `Iniciando pipeline autônomo para ${nome} (tentativa ${attemptNumber}/3)`,
    });
    await logAutonomousSiteEvent(
      lead,
      isEditMode
        ? `[Site IA] ✏️ Iniciando edição cirúrgica para #${leadId} ("${nome}") [runId=${activeRunId}]`
        : `[Site IA] 🚀 Iniciando pipeline autônomo para #${leadId} ("${nome}") [tentativa ${attemptNumber}/3]`,
      "info",
      { runId: activeRunId, mode: isEditMode ? "edit" : "build" },
      db
    );
    // Resolve opções do agente + modelos autônomos (build/repair/qa) + token efêmero do bridge OpenCode
    let earlyInstanceName: string | null = null;
    let earlyAgentOptions: ResolvedPreviewAgentOptions | null = null;
    try {
      const rawTargetJid = resolveLeadRemoteJid(lead);
      const lookupJid = rawTargetJid && !isSyntheticLocalJid(rawTargetJid) ? rawTargetJid : null;
      // Em gerações manuais sem JID WhatsApp real, não buscar instância/agente fallback aleatório para escolher modelo.
      earlyInstanceName =
        jobOrigin === "manual" && !lookupJid
          ? null
          : await resolveInstanceForLead(lookupJid, policyClientId, db);
      earlyAgentOptions = await resolvePreviewAgentOptions(db, policyClientId, earlyInstanceName, {
        origin: jobOrigin,
      });
    } catch {
      earlyAgentOptions = null;
    }
    const autonomousModels: ResolvedAutonomousModels = await resolveAutonomousPreviewModels({
      clientId: policyClientId,
      agentOptions: earlyAgentOptions?.rawOptions ?? null,
      ...(compatibleOverrideModel ? { overrideBuildModel: compatibleOverrideModel } : {}),
    });
    resolvedBuildModelForHistory = autonomousModels.buildModelRef || null;

    let bridgeConfig: OpenCodeBridgeConfig | undefined;
    if (autonomousModels.compatible) {
      activeBridgeJobId = `${String(leadId)}-${attemptNumber}-${activeRunId.slice(0, 8)}`;
      unsubscribeBridgeSwitch = safeSubscribeBridgeSwitch(activeBridgeJobId, (ev) => {
        liveLogBuffer.setLiveModelUsed(ev.to);
        liveLogBuffer.push({
          source: "bridge",
          level: ev.failoverCount > 0 ? "warn" : "info",
          stage: "opencode",
          message:
            ev.failoverCount > 0
              ? `Failover de modelo: ${ev.from} -> ${ev.to} (${ev.reason})`
              : `Modelo selecionado pelo Bridge: ${ev.to}`,
        });
      });
      const hasBridgeHelper = (fnName: string): boolean => {
        try {
          return (
            Object.keys(opencodeBridge).includes(fnName) &&
            typeof (opencodeBridge as Record<string, unknown>)[fnName] === "function"
          );
        } catch {
          return false;
        }
      };
      const supportsVisionSafe = (ref: string): boolean =>
        hasBridgeHelper("modelRefSupportsVision")
          ? opencodeBridge.modelRefSupportsVision(ref)
          : false;
      const isFreeModelSafe = (ref: string): boolean =>
        hasBridgeHelper("isFreeModelRef") ? opencodeBridge.isFreeModelRef(ref) : false;
      const reviewModelRef = supportsVisionSafe(autonomousModels.qaModelRef)
        ? autonomousModels.qaModelRef
        : supportsVisionSafe(autonomousModels.buildModelRef)
          ? autonomousModels.buildModelRef
          : isFreeModelSafe(autonomousModels.buildModelRef)
            ? AUTO_FREE_MODEL_REF
            : autonomousModels.qaModelRef || autonomousModels.buildModelRef;

      bridgeConfig = {
        baseUrl: resolveInternalBridgeBaseUrl(),
        token: signOpenCodeBridgeToken(
          {
            jobId: activeBridgeJobId,
            clientId: policyClientId,
            models: {
              build: autonomousModels.buildModelRef,
              repair: autonomousModels.repairModelRef,
              small: autonomousModels.smallModelRef,
              review: reviewModelRef,
            },
          },
          120 * 60_000,
        ),
        buildModelRef: autonomousModels.buildModelRef,
        repairModelRef: autonomousModels.repairModelRef,
        reviewModelRef,
        smallModelRef: autonomousModels.smallModelRef,
        providerLabel: autonomousModels.providerLabel,
      };
    } else {
      console.warn(
        `[autonomous-worker] #${leadId} Modelos autônomos incompatíveis com OpenCode: ${autonomousModels.reason || "sem modelo configurado"}`,
      );
    }

    const initialLiveModel = isEditMode
      ? autonomousModels.repairModelRef || autonomousModels.buildModelRef || null
      : autonomousModels.buildModelRef || null;
    if (initialLiveModel) {
      liveLogBuffer.setLiveModelUsed(initialLiveModel);
    }

    await ensureRunActive("início do workspace");

    await patchLeadBusinessDetails(
      leadIdKey,
      policyClientId,
      (current) => {
        const currentJob = asBusinessDetails(current.preview_job);
        if (currentJob.cancelRequested === true || String(currentJob.runId || "").trim() !== activeRunId) {
          return current;
        }
        return {
          ...current,
          preview_job: {
            ...currentJob,
            modelUsed: initialLiveModel,
            live_model_used: initialLiveModel,
          },
        };
      },
      { supabase: db }
    ).catch(() => null);

    if (!bridgeConfig && !process.env.ROUTER_BASE_URL?.trim()) {
      throw new Error(
        autonomousModels.reason ||
        "Nenhum modelo de IA compatível configurado para prévias autônomas."
      );
    }

    let opencodeAttempts = 1;
    let opencodeDurationMs = 0;
    let detectorClean: boolean | null = null;
    let localQaReport: TripleQAReport | null = null;
    const { buildTimeoutMs, repairTimeoutMs } = resolveWorkerOpenCodeTimeouts();
    const externalVisionEnabled = process.env.SITE_EXTERNAL_VISION_QA_ENABLED === "true";

    if (isEditMode && rawEditRequest) {
      await reportStage("maps_photos", "skipped", "Fotos existentes preservadas no modo edição.", {
        mode: "edit",
      });
      await reportStage("brand_palette", "skipped", "Paleta e marca preservadas no modo edição.", {
        mode: "edit",
      });

      workspaceDir = await fs.mkdtemp(path.join(os.tmpdir(), `site-edit-${String(leadId)}-`));
      liveLogBuffer.push({
        source: "edit",
        level: "step",
        stage: "opencode",
        message: "Restaurando pacote atual da prévia para edição cirúrgica...",
      });

      const zipRestored = await restoreWorkspaceFromZipArchive({
        clientId: policyClientId,
        leadId: leadIdKey,
        archivePath: prevArchivePath,
        workspaceDir,
        supabase: db,
      });

      let editRestoredOk = zipRestored.ok;
      if (!editRestoredOk) {
        const backupIndex = path.join(backupDir, "index.html");
        const hasLocalBackup = await fs
          .stat(backupIndex)
          .then((s) => s.isFile() && s.size > 200)
          .catch(() => false);
        if (hasLocalBackup) {
          try {
            await fs.cp(backupDir, workspaceDir, { recursive: true });
            editRestoredOk = true;
          } catch {
            editRestoredOk = false;
          }
        }
      }
      if (!editRestoredOk) {
        editRestoredOk = await restoreRecoverableHtmlBackup({
          clientId: policyClientId,
          leadId: leadIdKey,
          workspaceDir,
          storagePath: recoverableHtmlPath,
          supabase: db,
        });
      }
      if (!editRestoredOk) {
        editRestoredOk = await restoreWorkspaceFromVercelDeployment({
          lead,
          bd: prevBusinessDetails,
          workspaceDir,
        });
      }
      if (!editRestoredOk) {
        throw new Error(
          zipRestored.error ||
          "Não foi possível restaurar o HTML/ZIP da prévia atual para aplicar a edição."
        );
      }

      // ZIPs offline removem `<meta name="robots" content="noindex, nofollow">` via stripHtmlPreviewLocks;
      // restaura de forma idempotente antes do edit em estágio preview para evitar falso [missing-noindex].
      await ensureWorkspacePreviewNoIndex(workspaceDir);

      await ensureWorkspaceOpencode(workspaceDir);
      await fs.mkdir(path.join(workspaceDir, ".impeccable"), { recursive: true });
      await fs.writeFile(
        path.join(workspaceDir, ".impeccable", "config.json"),
        JSON.stringify({ buildPath: "code" }, null, 2),
        "utf-8"
      );

      // Salva snapshot imutável da versão atual antes de aplicar alterações
      const preEditVersionId = `ver-${Date.now()}-${crypto.randomBytes(3).toString("hex")}`;
      const editCommand: PreviewEditCommand = PREVIEW_EDIT_COMMAND_SET.has(
        String(rawEditRequest.command || "") as PreviewEditCommand
      )
        ? (String(rawEditRequest.command) as PreviewEditCommand)
        : "freeform";
      const editScope: PreviewEditScope =
        rawEditRequest.scope === "desktop" || rawEditRequest.scope === "mobile"
          ? rawEditRequest.scope
          : "both";
      const editInstruction =
        typeof rawEditRequest.instruction === "string" ? rawEditRequest.instruction.trim() : "";
      const includeVisualContext = rawEditRequest.includeVisualContext === true;

      const snapArchiveRes = await savePreviewVersionArchive({
        clientId: policyClientId,
        leadId: leadIdKey,
        versionId: preEditVersionId,
        sourceArchivePath: prevArchivePath,
        workspaceDir,
        leadName: nome,
        supabase: db,
      }).catch(() => ({ ok: false as const }));

      if (snapArchiveRes.ok && snapArchiveRes.path) {
        preEditVersionSnapshot = {
          versionId: preEditVersionId,
          createdAt: new Date().toISOString(),
          label:
            existingPreviewVersions.length === 0
              ? "Versão anterior à 1ª edição"
              : `Antes de /${editCommand}`,
          archivePath: snapArchiveRes.path,
          targetUrl:
            typeof prevDeployment.targetUrl === "string" ? prevDeployment.targetUrl : null,
          deploymentId:
            typeof prevDeployment.deploymentId === "string" ? prevDeployment.deploymentId : null,
          projectName:
            typeof prevDeployment.projectName === "string" ? prevDeployment.projectName : null,
          qaScore: typeof lead.previa_qa_score === "number" ? lead.previa_qa_score : null,
          modelUsed:
            typeof prevPreviewJob.modelUsed === "string" ? prevPreviewJob.modelUsed : null,
          command: editCommand,
          instruction: editInstruction ? editInstruction.slice(0, 180) : null,
        };
      }

      await ensureRunActive("EXECUTANDO_OPENCODE");
      const editExecHeartbeat = new Date().toISOString();
      await reportStage(
        "opencode",
        "running",
        `Aplicando edição /${editCommand} (${editScope}) com Impeccable...`,
        { mode: "edit", command: editCommand, scope: editScope, model: initialLiveModel },
        {
          heartbeat_at: editExecHeartbeat,
          lease_until: new Date(Date.now() + PREVIEW_JOB_LEASE_MS).toISOString(),
        }
      );
      const { data: editCasRow } = await db
        .from("leads_extraidos")
        .update({ previa_status: "EXECUTANDO_OPENCODE" })
        .eq("id", leadId)
        .eq("client_id", policyClientId)
        .in("previa_status", [...IN_FLIGHT_PREVIEW_STATUSES])
        .select("id")
        .maybeSingle();
      if (!editCasRow) {
        throw new PreviewJobCancelledError(
          "Edição cancelada/substituída antes de EXECUTANDO_OPENCODE."
        );
      }

      const editModelRef =
        autonomousModels.repairModelRef || autonomousModels.buildModelRef || "";
      const modelSupportsVision = isVisionCapableEditModelRef(editModelRef);

      let materializedReferencePaths: string[] = [];
      if (
        activeEditRefBundlePath &&
        isSafeEditRefBundlePath(activeEditRefBundlePath, policyClientId, leadIdKey)
      ) {
        const materialized = await materializeEditReferenceImagesToWorkspace({
          clientId: policyClientId,
          leadId: leadIdKey,
          bundlePath: activeEditRefBundlePath,
          workspaceDir,
          supabase: db,
        });
        materializedReferencePaths = materialized.relativePaths;
        if (materializedReferencePaths.length > 0) {
          liveLogBuffer.push({
            source: "edit",
            level: modelSupportsVision ? "info" : "warn",
            stage: "opencode",
            message: modelSupportsVision
              ? `Anexando ${materializedReferencePaths.length} imagem(ns) de referência visual do operador ao OpenCode.`
              : `Aviso: ${materializedReferencePaths.length} imagem(ns) de referência anexada(s), mas o modelo atual (${editModelRef || "padrão"}) opera sem visão — troque para um modelo com visão para enxergar prints.`,
          });
        }
      }

      const editResult = await editSiteWithImpeccable({
        workspaceDir,
        leadName: nome,
        niche,
        instruction:
          editInstruction ||
          (materializedReferencePaths.length > 0
            ? "Analise as imagens de referência visual anexadas pelo operador e aplique os ajustes correspondentes no site atual."
            : ""),
        command: editCommand,
        scope: editScope,
        includeVisualContext,
        modelSupportsVision,
        ...(materializedReferencePaths.length > 0
          ? { referenceImages: materializedReferencePaths }
          : {}),
        buildStage: "preview",
        timeoutMs: repairTimeoutMs,
        bridge: bridgeConfig,
        signal: jobAbortController.signal,
        onLog: (line) => {
          const trimmed = line.trim();
          if (trimmed) {
            console.log(`[opencode-edit-log] #${leadId}:`, trimmed.slice(0, 200));
          }
        },
        onStructuredLog: forwardStructuredLog,
      });

      await ensureRunActive("validação pós-edição");

      opencodeAttempts = editResult.attempts || 1;
      opencodeDurationMs = editResult.run?.durationMs ?? 0;
      localQaReport = editResult.localQaReport ?? null;
      if (localQaReport) {
        lastQaReport = localQaReport;
      }

      if (editResult.usage && editResult.usage.totalTokens > 0) {
        await logTokenUsage({
          source: "other",
          sourceId: String(leadId),
          sourceLabel: "Autonomous Site Worker (Edit)",
          clientId: policyClientId,
          model: editResult.usage.model || editModelRef,
          provider: formatAutonomousProviderLabel(editResult.usage.model || editModelRef),
          promptTokens: editResult.usage.promptTokens,
          completionTokens: editResult.usage.completionTokens,
          totalTokens: editResult.usage.totalTokens,
          cachedTokens: editResult.usage.cachedTokens,
          costUsd: editResult.usage.costUsd,
          metadata: {
            feature: "autonomous-site-worker",
            stage: "opencode-surgical-edit",
            lead_id: leadId,
            command: editCommand,
            attempts: opencodeAttempts,
          },
        });
      }

      const editSummary = activeBridgeJobId
        ? safeGetBridgeSessionSummary(`${activeBridgeJobId}:repair`) ??
        safeGetBridgeSessionSummary(`${activeBridgeJobId}:build`)
        : null;
      if (editSummary?.activeModelRef) {
        activeBridgeBuildSummary = editSummary;
        resolvedBuildModelForHistory = editSummary.activeModelRef;
        liveLogBuffer.setLiveModelUsed(editSummary.activeModelRef);
      }

      if (!editResult.success) {
        throw new Error(
          editResult.error ||
          editResult.run?.error ||
          "Edição cirúrgica reprovada ou sem alterações válidas."
        );
      }

      if (!editResult.localQaReport) {
        throw new Error("QA local não foi concluído; publicação bloqueada por segurança.");
      }

      if (!editResult.localQaReport.passed) {
        const qaIssues = buildQaIssuesSummary(editResult.localQaReport);
        throw new Error(
          `Edição cirúrgica reprovada no QA local (deploy bloqueado): ${qaIssues || editResult.error || "reprovado"}`
        );
      }

      if (editResult.detector) {
        detectorClean = editResult.detector.clean;
      }

      const snap = await persistRecoverableHtmlSnapshot({
        workspaceDir,
        backupDir,
        clientId: policyClientId,
        leadId: leadIdKey,
        supabase: db,
      });
      snapshotPersistedForWorkspace = true;
      if (snap.saved || editResult.hasValidHtml) {
        hasRecoverableHtml = true;
        if (snap.storagePath) recoverableHtmlPath = snap.storagePath;
      }

      await reportStage(
        "opencode",
        "done",
        `Edição /${editCommand} aplicada e aprovada no gate físico (${opencodeAttempts} execução(ões))`,
        {
          mode: "edit",
          command: editCommand,
          scope: editScope,
          attempts: opencodeAttempts,
          durationMs: opencodeDurationMs,
          model: resolvedBuildModelForHistory || editModelRef || null,
          ...(detectorClean !== null ? { detectorClean } : {}),
        }
      );
    } else {
      await logAutonomousSiteEvent(lead, `[Site IA] 📁 Montando workspace temporário e baixando fotos do Google Maps...`, "info", undefined, db);

      // 2. Monta Workspace (download de fotos Maps + IG + WA + catálogo + contact sheets + marca/logo + WhatsApp + TXT)
      const recentSiteAesthetics = await loadRecentTenantSiteAesthetics(db, policyClientId, leadIdKey);
      const recentSitesSummary = recentSiteAesthetics
        .slice(0, 4)
        .map((s) => `${s.niche || s.leadName || "site"} (${s.paletteMode || "n/d"}${s.seedHex ? `, semente ${s.seedHex}` : ""})`)
        .join("; ");
      const brandAnalysisModelRef = selectVisionBrandAnalysisModelRef(autonomousModels);
      const workspace = await provisionLeadWorkspace({
        lead,
        supabaseClient: db,
        brandAnalysisModelRef,
        themePreference: requestedThemePreference,
        extraNote: requestedExtraNote,
        recentSiteAesthetics,
        signal: jobAbortController.signal,
        onStage: async (stage, status, detail, meta) => {
          await reportStage(stage, status, detail, meta);
        },
      });
      workspaceDir = workspace.workspaceDir;
      workspaceBrandSummary = workspace.brandSummary ?? workspaceBrandSummary;

      await ensureRunActive("EXECUTANDO_OPENCODE");

      if (workspace.brandSummary) {
        await patchLeadBusinessDetails(
          leadIdKey,
          policyClientId,
          (current) => {
            if (!isCurrentJobRunOwned(current, activeRunId)) return current;
            return {
              ...current,
              preview_brand: workspace.brandSummary,
            };
          },
          { supabase: db }
        ).catch(() => null);
      }

      const brandNote = workspace.brandIdentity
        ? `logo=${workspace.brandIdentity.logo.found ? `${workspace.brandIdentity.logo.fileName} (${workspace.brandIdentity.logo.treatment})` : "tipográfica"}, paleta=${workspace.brandIdentity.palette.source}/${workspace.brandIdentity.palette.mode} (${workspace.brandIdentity.palette.seedHex})`
        : "paleta padrão";
      console.log(`[autonomous-worker] #${leadId} Workspace montado: ${workspace.photosCount} fotos em ${workspace.workspaceDir} | ${brandNote}`);
      await logAutonomousSiteEvent(lead, `[Site IA] 🧠 Briefing pronto: ${workspace.photosCount} foto(s) + marca analisada (${brandNote})`, "info", undefined, db);

      // 3. Executa OpenCode CLI headless com a Skill Impeccable (reaproveitando HTML em retry quando existir)
      await ensureRunActive("EXECUTANDO_OPENCODE");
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
      const { data: opencodeCasRow } = await db
        .from("leads_extraidos")
        .update({ previa_status: "EXECUTANDO_OPENCODE" })
        .eq("id", leadId)
        .eq("client_id", policyClientId)
        .in("previa_status", [...IN_FLIGHT_PREVIEW_STATUSES])
        .select("id")
        .maybeSingle();
      if (!opencodeCasRow) {
        throw new PreviewJobCancelledError("Geração cancelada/substituída antes de EXECUTANDO_OPENCODE.");
      }

      let reusedHtmlPassed = false;

      const shouldAttemptInPlaceRepair =
        prevPreviewJob.has_recoverable_html === true &&
        prevPreviewJob.force_fresh_build !== true &&
        (attemptNumber > 1 || prevPreviewJob.retry_mode === "repair");

      let restoredSource: "local" | "storage" | null = null;
      if (shouldAttemptInPlaceRepair) {
        try {
          const localRestore = await restoreCodeArtifactsFromBackupDir(
            backupDir,
            workspace.workspaceDir
          );
          if (localRestore.restored) {
            restoredSource = "local";
          }
        } catch (localRestoreErr: unknown) {
          console.warn(
            `[autonomous-worker] #${leadId} Falha ao restaurar artefatos de código do backup local; tentando Storage durável:`,
            getErrorMessage(localRestoreErr)
          );
        }
        if (restoredSource === null) {
          const restoredFromStorage = await restoreRecoverableHtmlBackup({
            clientId: policyClientId,
            leadId: leadIdKey,
            workspaceDir: workspace.workspaceDir,
            storagePath: recoverableHtmlPath,
            supabase: db,
          });
          if (restoredFromStorage) {
            restoredSource = "storage";
          }
        }

        if (restoredSource === null) {
          console.warn(
            `[autonomous-worker] #${leadId} has_recoverable_html=true, mas nem o backup local nem o Storage durável puderam ser restaurados; recriando do zero.`
          );
          await logAutonomousSiteEvent(
            lead,
            `[Site IA] ⚠️ HTML salvo indisponível (disco local e Storage durável falharam ao restaurar) — recriando o site do zero nesta tentativa.`,
            "warning",
            { retryMode: prevPreviewJob.retry_mode ?? null },
            db
          );
        }
      }

      if (restoredSource !== null) {
        hasRecoverableHtml = true;
        console.log(
          `[autonomous-worker] #${leadId} Restaurando artefatos de código salvos (${restoredSource}) para reparo cirúrgico em-place...`
        );
        await logAutonomousSiteEvent(
          lead,
          `[Site IA] 🔧 HTML salvo restaurado (${restoredSource === "local" ? "disco local" : "Storage durável"}) — executando reparo cirúrgico em-place...`,
          "info",
          { restoredSource },
          db
        );

        const prevLastDefects = Array.isArray(prevPreviewJob.last_defects)
          ? prevPreviewJob.last_defects
            .filter((d): d is string => typeof d === "string" && d.trim().length > 0)
            .slice(0, 10)
          : [];

        let repairAttempt: Awaited<ReturnType<typeof correctSiteQuality>> | null = null;
        let repairFailureReason: string | null = null;
        try {
          repairAttempt = await correctSiteQuality({
            workspaceDir: workspace.workspaceDir,
            leadName: nome,
            niche,
            ...(prevLastDefects.length > 0 ? { defects: prevLastDefects } : {}),
            timeoutMs: repairTimeoutMs,
            qaModelRef: autonomousModels.qaModelRef,
            enableVisionCritique: externalVisionEnabled,
            bridge: bridgeConfig,
            signal: jobAbortController.signal,
            onLog: (line) => {
              const trimmed = line.trim();
              if (trimmed) {
                console.log(`[opencode-repair-log] #${leadId}:`, trimmed.slice(0, 200));
              }
            },
            onStructuredLog: forwardStructuredLog,
          });
        } catch (reuseErr: unknown) {
          if (reuseErr instanceof PreviewJobCancelledError || jobAbortController.signal.aborted) {
            throw reuseErr;
          }
          repairFailureReason = getErrorMessage(reuseErr) || "exceção durante reparo cirúrgico em-place";
        }

        await ensureRunActive("pós-reparo de backup");

        if (repairAttempt?.usage && repairAttempt.usage.totalTokens > 0) {
          await logTokenUsage({
            source: "other",
            sourceId: String(leadId),
            sourceLabel: "Autonomous Site Worker",
            clientId: policyClientId,
            model:
              repairAttempt.usage.model ||
              autonomousModels.repairModelRef ||
              autonomousModels.buildModelRef,
            provider: formatAutonomousProviderLabel(
              repairAttempt.usage.model ||
              autonomousModels.repairModelRef ||
              autonomousModels.buildModelRef
            ),
            promptTokens: repairAttempt.usage.promptTokens,
            completionTokens: repairAttempt.usage.completionTokens,
            totalTokens: repairAttempt.usage.totalTokens,
            cachedTokens: repairAttempt.usage.cachedTokens,
            costUsd: repairAttempt.usage.costUsd,
            metadata: {
              feature: "autonomous-site-worker",
              stage: "opencode-in-place-repair",
              lead_id: leadId,
              attempts: repairAttempt.attempts || 1,
            },
          });
        }

        const repairQaPassed =
          Boolean(repairAttempt?.success) &&
          (!repairAttempt?.localQaReport || repairAttempt.localQaReport.passed);

        if (repairAttempt && repairQaPassed) {
          const snap = await persistRecoverableHtmlSnapshot({
            workspaceDir: workspace.workspaceDir,
            backupDir,
            clientId: policyClientId,
            leadId: leadIdKey,
            supabase: db,
          });
          snapshotPersistedForWorkspace = true;
          if (snap.saved || repairAttempt.hasValidHtml) {
            hasRecoverableHtml = true;
            if (snap.storagePath) recoverableHtmlPath = snap.storagePath;
          }

          opencodeAttempts = repairAttempt.attempts || 1;
          opencodeDurationMs = repairAttempt.run?.durationMs ?? 0;
          localQaReport = repairAttempt.localQaReport ?? null;
          if (localQaReport) {
            lastQaReport = localQaReport;
          }
          reusedHtmlPassed = true;
          lastDefects = [];
          if (repairAttempt.detector) {
            const detector = await Promise.resolve(repairAttempt.detector);
            detectorClean = detector.clean;
          }
        } else {
          const repairDefects = repairAttempt ? formatDefectsList(repairAttempt.violations) : [];
          const fallbackSummary =
            repairFailureReason ||
            repairDefects.slice(0, 6).join(" | ") ||
            repairAttempt?.lastRepairError ||
            repairAttempt?.run?.error ||
            (repairAttempt?.localQaReport && !repairAttempt.localQaReport.passed
              ? buildQaIssuesSummary(repairAttempt.localQaReport)
              : "") ||
            "reparo não atingiu aprovação";

          console.warn(
            `[autonomous-worker] #${leadId} Reparo cirúrgico em-place não recuperou o HTML (${fallbackSummary}); removendo artefatos irrecuperáveis e executando rebuild limpo do zero.`
          );
          liveLogBuffer.push({
            source: "pipeline",
            level: "warn",
            stage: "opencode",
            message: `Reparo em-place falhou (${fallbackSummary.slice(0, 160)}); iniciando rebuild limpo do zero.`,
          });
          await logAutonomousSiteEvent(
            lead,
            `[Site IA] 🔄 Reparo cirúrgico em-place não recuperou o HTML (${fallbackSummary.slice(0, 180)}) — descartando artefatos irrecuperáveis e executando rebuild limpo do zero.`,
            "warning",
            { fallbackToRebuild: true, restoredSource },
            db
          );

          await removeRestoredCodeArtifacts(workspace.workspaceDir);
          hasRecoverableHtml = false;
          recoverableHtmlPath = null;
          snapshotPersistedForWorkspace = false;
          localQaReport = null;
          lastDefects = [];
          reusedHtmlPassed = false;
        }
      }

      if (!reusedHtmlPassed) {
        await ensureRunActive("geração OpenCode");
        console.log(`[autonomous-worker] #${leadId} Executando OpenCode CLI headless...`);
        await logAutonomousSiteEvent(
          lead,
          `[Site IA] 💻 Executando OpenCode CLI headless com Skill Impeccable + Check físico Desktop 1440x900 / Mobile 390x844...`,
          "info",
          undefined,
          db
        );
        const businessData = await readWorkspaceBusinessData(workspace);
        const generation = await generateSiteWithAutoCorrection({
          workspaceDir: workspace.workspaceDir,
          leadName: nome,
          niche,
          ...(workspace.learnedDesignGuidelines
            ? { learnedDesignGuidelines: workspace.learnedDesignGuidelines }
            : {}),
          ...(recentSitesSummary ? { recentSitesSummary } : {}),
          ...(Array.isArray(workspace.contactSheets) && workspace.contactSheets.length > 0
            ? { contactSheets: workspace.contactSheets }
            : {}),
          ...(businessData ? { businessData } : {}),
          buildTimeoutMs,
          repairTimeoutMs,
          qaModelRef: autonomousModels.qaModelRef,
          enableVisionCritique: externalVisionEnabled,
          enableFinishReview: process.env.SITE_IMPECCABLE_FINISH_REVIEW !== "false",
          requireSkillActivation: process.env.SITE_REQUIRE_SKILL_ACTIVATION !== "false",
          bridge: bridgeConfig,
          signal: jobAbortController.signal,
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
          onStructuredLog: forwardStructuredLog,
        });
        const runResult = generation.run;
        opencodeAttempts = generation.attempts;
        opencodeDurationMs = runResult.durationMs;
        localQaReport = generation.localQaReport ?? null;
        if (localQaReport) {
          lastQaReport = localQaReport;
        }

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

        await ensureRunActive("validação pós-OpenCode");

        // NUNCA descartar index.html gerado (inclusive quando !runResult.success ou !generation.success)
        const snap = await persistRecoverableHtmlSnapshot({
          workspaceDir: workspace.workspaceDir,
          backupDir,
          clientId: policyClientId,
          leadId: leadIdKey,
          supabase: db,
        });
        snapshotPersistedForWorkspace = true;
        if (snap.saved || generation.hasValidHtml) {
          hasRecoverableHtml = true;
          if (snap.storagePath) recoverableHtmlPath = snap.storagePath;
        }

        if (generation.finishVerdict) {
          liveLogBuffer.push({
            source: "impeccable",
            level: generation.finishVerdict.disposition === "ship" ? "success" : "warn",
            stage: "qa_audit",
            message: `Impeccable Finish Reviewer: veredito ${generation.finishVerdict.disposition.toUpperCase()} (${generation.finishVerdict.summary})`,
          });
        }

        if (!generation.success || !runResult.success) {
          lastDefects = formatDefectsList(generation.violations);
          if (lastDefects.length === 0 && (generation.lastRepairError || !runResult.success)) {
            lastDefects = [
              `[opencode] ${generation.lastRepairError || runResult.error || "Falha na geração/reparo"}`,
            ];
          }
        } else {
          lastDefects = [];
        }

        const buildSummary = activeBridgeJobId
          ? safeGetBridgeSessionSummary(`${activeBridgeJobId}:build`)
          : null;
        const repairSummary = activeBridgeJobId
          ? safeGetBridgeSessionSummary(`${activeBridgeJobId}:repair`)
          : null;
        if (buildSummary) {
          activeBridgeBuildSummary = buildSummary;
          if (buildSummary.failoverCount > 0 && buildSummary.switches.length > 0) {
            const switchesDesc = buildSummary.switches
              .map((s) => `${s.from} -> ${s.to} (${s.reason.slice(0, 80)})`)
              .join(" | ");
            console.log(
              `[autonomous-worker] 🔀 #${leadId} Failover de continuidade OpenCode (${buildSummary.failoverCount}x): ${switchesDesc}`,
            );
            await logAutonomousSiteEvent(
              lead,
              `[Site IA] 🔀 Failover contínuo sem retrabalho (${buildSummary.failoverCount}x): ${switchesDesc}`,
              "warning",
              {
                failoverCount: buildSummary.failoverCount,
                requestedModel: buildSummary.requestedModelRef,
                activeModel: buildSummary.activeModelRef,
              },
              db,
            );
          }
          if (buildSummary.activeModelRef) {
            resolvedBuildModelForHistory = buildSummary.activeModelRef;
          }
        }
        if (repairSummary && repairSummary.failoverCount > 0 && repairSummary.switches.length > 0) {
          const repairDesc = repairSummary.switches
            .map((s) => `${s.from} -> ${s.to}`)
            .join(" | ");
          await logAutonomousSiteEvent(
            lead,
            `[Site IA] 🔀 Failover contínuo no reparo: ${repairDesc}`,
            "warning",
            undefined,
            db,
          );
        }

        if (!runResult.success) {
          const upstreamHint = buildSummary?.lastError
            ? ` | Último erro de modelo: ${buildSummary.lastError}`
            : "";
          const rawFailMsg = generation.lastRepairError || runResult.error || "index.html não gerado";
          const cleanFailMsg =
            rawFailMsg.replace(/^(?:OpenCode falhou:\s*)+/i, "").trim() || "index.html não gerado";
          throw new Error(`OpenCode falhou: ${cleanFailMsg}${upstreamHint}`);
        }

        console.log(`[autonomous-worker] #${leadId} OpenCode concluiu (${generation.attempts} execução(ões), ${runResult.generatedFiles.join(", ")}) em ${Math.round(runResult.durationMs / 1000)}s`);
        await logAutonomousSiteEvent(lead, `[Site IA] 🎨 Código gerado em ${generation.attempts} execução(ões) (${runResult.generatedFiles.join(", ") || "index.html"})`, "success", undefined, db);

        if (!generation.success) {
          const summary = lastDefects.slice(0, 8).join(" | ");
          console.warn(`[autonomous-worker] #${leadId} ❌ Gate de qualidade reprovou o site (deploy bloqueado): ${summary}`);
          await logAutonomousSiteEvent(lead, `[Site IA] ❌ Gate de CSS/layout reprovou após ${generation.attempts} tentativa(s). Deploy bloqueado: ${summary}`, "error", undefined, db);
          throw new Error(
            `Gate de qualidade reprovou o site: ${generation.violations.map((v) => v.code).join(", ") || generation.lastRepairError || "reprovado"}`
          );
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

      await ensureRunActive("FAZENDO_DEPLOY");

      if (!localQaReport) {
        throw new Error("QA local não foi concluído; publicação bloqueada por segurança.");
      }
      if (!localQaReport.passed) {
        const qaIssues = buildQaIssuesSummary(localQaReport);
        throw new Error(
          `QA local reprovou a prévia (deploy bloqueado): ${qaIssues || "reprovado"}`
        );
      }

      if (!isEditMode) {
        await reportStage("opencode", "done", `Código gerado e aprovado no gate local (${opencodeAttempts} execução(ões))`, {
          attempts: opencodeAttempts,
          durationMs: opencodeDurationMs,
          model: resolvedBuildModelForHistory || autonomousModels.buildModelRef || null,
          ...(detectorClean !== null ? { detectorClean } : {}),
        });
      }
    } // end else (!isEditMode)

    if (!workspaceDir) {
      throw new Error("Workspace temporário não inicializado.");
    }

    if (!localQaReport) {
      throw new Error("QA local não foi concluído; publicação bloqueada por segurança.");
    }
    if (!localQaReport.passed) {
      const qaIssues = buildQaIssuesSummary(localQaReport);
      throw new Error(
        `QA local reprovou a prévia (deploy bloqueado): ${qaIssues || "reprovado"}`
      );
    }

    // Preserva cópia local + Storage durável dos artefatos gerados para auditoria / recuperação em retry
    if (!snapshotPersistedForWorkspace) {
      const snap = await persistRecoverableHtmlSnapshot({
        workspaceDir,
        backupDir,
        clientId: policyClientId,
        leadId: leadIdKey,
        supabase: db,
      });
      snapshotPersistedForWorkspace = true;
      if (snap.saved) {
        hasRecoverableHtml = true;
        if (snap.storagePath) recoverableHtmlPath = snap.storagePath;
      }
    }

    // 4. Deploy na Vercel API (fluxo 2 passos SHA-1 + noindex em preview)
    await ensureRunActive("deployToVercel");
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
    const { data: deployCasRow } = await db
      .from("leads_extraidos")
      .update({ previa_status: "FAZENDO_DEPLOY" })
      .eq("id", leadId)
      .eq("client_id", policyClientId)
      .in("previa_status", [...IN_FLIGHT_PREVIEW_STATUSES])
      .select("id")
      .maybeSingle();
    if (!deployCasRow) {
      throw new PreviewJobCancelledError("Geração cancelada/substituída antes de FAZENDO_DEPLOY.");
    }

    console.log(`[autonomous-worker] #${leadId} Realizando deploy na Vercel...`);
    await logAutonomousSiteEvent(lead, `[Site IA] ☁️ Publicando site na Vercel...`, "info", undefined, db);
    const deployResult = await deployToVercel({
      workspaceDir,
      projectName: typeof lead.nome_negocio === "string" ? lead.nome_negocio : `preview-${leadId}`,
      clientId: policyClientId,
      leadId: String(leadId),
      buildStage: "preview",
    });

    await ensureRunActive("INSPECIONANDO_QA");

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

    // 5. Smoke Check Pós-Deploy na Vercel (<= 5s, 0 Puppeteer, 0 tokens LLM — substitui QA pós-deploy duplicado)
    await ensureRunActive("INSPECIONANDO_QA");
    const qaHeartbeatIso = new Date().toISOString();
    const qaLeaseUntilIso = new Date(Date.now() + PREVIEW_JOB_LEASE_MS).toISOString();
    await reportStage(
      "qa_audit",
      "running",
      "Executando smoke check HTTP/HEAD pós-deploy na Vercel...",
      undefined,
      {
        staging_url: deployResult.url,
        deployed_at: qaHeartbeatIso,
        heartbeat_at: qaHeartbeatIso,
        lease_until: qaLeaseUntilIso,
      }
    );
    const { data: qaCasRow } = await db
      .from("leads_extraidos")
      .update({ previa_status: "INSPECIONANDO_QA" })
      .eq("id", leadId)
      .eq("client_id", policyClientId)
      .in("previa_status", [...IN_FLIGHT_PREVIEW_STATUSES])
      .select("id")
      .maybeSingle();
    if (!qaCasRow) {
      throw new PreviewJobCancelledError("Geração cancelada/substituída antes de INSPECIONANDO_QA.");
    }

    if (localQaReport?.critique?.usage && localQaReport.critique.usage.totalTokens > 0) {
      await logTokenUsage({
        source: "other",
        sourceId: String(leadId),
        sourceLabel: "Autonomous Site Worker (QA Vision Local)",
        clientId: policyClientId,
        model: localQaReport.critique.usage.model,
        provider: localQaReport.critique.usage.provider,
        promptTokens: localQaReport.critique.usage.promptTokens,
        completionTokens: localQaReport.critique.usage.completionTokens,
        totalTokens: localQaReport.critique.usage.totalTokens,
        metadata: {
          feature: "autonomous-site-worker",
          stage: "qa-vision-local",
          lead_id: leadId,
        },
      });
    }

    const usedPhotos = await extractUsedPhotosFromWorkspace(workspaceDir);
    console.log(`[autonomous-worker] #${leadId} Executando smoke check pós-deploy na Vercel (${usedPhotos.length} foto(s) em ./fotos/)...`);
    await logAutonomousSiteEvent(
      lead,
      `[Site IA] 🔍 Smoke check pós-deploy na Vercel (HTTP 200, X-Robots-Tag: noindex, HTML e ${usedPhotos.length} foto(s))...`,
      "info",
      undefined,
      db
    );

    const smoke = await verifyDeployedSiteSmoke(deployResult.url, usedPhotos, {
      requireNoIndex: (deployResult.buildStage ?? "preview") === "preview",
      signal: jobAbortController.signal,
    });
    await ensureRunActive("pós-smoke-check");

    if (!localQaReport) {
      throw new Error("QA local não foi concluído; publicação bloqueada por segurança.");
    }
    const baseQaReport: TripleQAReport = localQaReport;

    const brokenSmokeUrls = smoke.brokenPhotos.map((p) => `${p.path} (HTTP ${p.status})`);
    const qaReport: TripleQAReport = {
      ...baseQaReport,
      http: {
        status: smoke.status,
        responseTimeMs: smoke.responseTimeMs,
        ok: smoke.ok,
      },
      dom: {
        ...baseQaReport.dom,
        brokenImages: Array.from(new Set([...baseQaReport.dom.brokenImages, ...brokenSmokeUrls])),
      },
      passed: smoke.ok && baseQaReport.passed,
      score: smoke.ok ? baseQaReport.score : 0,
      ...(smoke.ok ? {} : { error: smoke.error || "Smoke check pós-deploy na Vercel falhou." }),
    };
    lastQaReport = qaReport;

    console.log(
      `[autonomous-worker] #${leadId} Smoke Check Pós-Deploy concluído (${smoke.responseTimeMs}ms, ${smoke.attempts} tentativa(s)). Score: ${qaReport.score}/100 | Passou: ${qaReport.passed} | Fotos quebradas: ${smoke.brokenPhotos.length}`
    );

    // 6. Conclusão do Pipeline
    if (qaReport.passed) {
      await ensureRunActive("uploadPreviewZipArchive");
      await reportStage("qa_audit", "done", `QA local + smoke check aprovados (nota ${qaReport.score}/100)`, {
        score: qaReport.score,
        passed: true,
        brokenImagesCount: qaReport.dom.brokenImages.length,
        smokeStatus: smoke.status,
        smokeResponseTimeMs: smoke.responseTimeMs,
        smokeCheckedPhotos: smoke.checkedPhotos,
        smokeHasNoIndex: smoke.hasNoIndexHeader,
        ...(qaReport.infraDegraded ? { infraDegraded: true } : {}),
      });

      const readyNow = new Date(opts?.nowMs ?? Date.now());
      const readyAtIso = readyNow.toISOString();
      const rawTargetRemoteJid = resolveLeadRemoteJid(lead);
      const targetRemoteJid =
        rawTargetRemoteJid && !isSyntheticLocalJid(rawTargetRemoteJid) ? rawTargetRemoteJid : null;
      const instanceName =
        earlyInstanceName ?? (targetRemoteJid ? await resolveInstanceForLead(targetRemoteJid, policyClientId, db) : null);
      const agentOptions =
        earlyAgentOptions ?? (await resolvePreviewAgentOptions(db, policyClientId, instanceName, { origin: jobOrigin }));
      const resolvedTargetUrl = deployResult.targetUrl || deployResult.url || "";

      // Empacota e envia ZIP offline ANTES do `finally` limpar `workspaceDir` (fail-open!)
      await ensureRunActive("uploadPreviewZipArchive");
      let previewArchive: PreviewArchiveMetadata | null = null;
      try {
        const prevArchiveObj = asBusinessDetails(prevBusinessDetails.preview_archive);
        const previousArchivePath =
          typeof prevArchiveObj.path === "string" ? prevArchiveObj.path : null;
        previewArchive = await uploadPreviewZipArchive({
          clientId: policyClientId,
          leadId: leadIdKey,
          attempt: attemptNumber,
          workspaceDir,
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

      await ensureRunActive("gravação final da prévia");

      const trackedLink = await resolveTrackedPreviewLinkForLead({
        supabase: db,
        clientId: policyClientId,
        targetUrl: resolvedTargetUrl,
        remoteJid: targetRemoteJid,
        leadId: leadIdKey,
        instanceName,
        leadName: nome,
        ...(isEditMode && existingTrackedToken
          ? {
            existingToken: existingTrackedToken,
            existingTrackedUrl,
          }
          : {}),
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

      await ensureRunActive("PREVIA_PRONTA / PREVIA_AGUARDANDO_ENTREGA");

      const effectiveBuildModel = resolvedBuildModelForHistory || autonomousModels.buildModelRef || null;
      if (effectiveBuildModel) {
        await recordSiteBuilderOutcome?.(effectiveBuildModel, {
          ok: true,
          qaScore: qaReport.score,
          latencyMs: runDurationMs,
        })?.catch?.(() => { });
      }

      // MODO EDIÇÃO CIRÚRGICA: atualiza versão, preserva token /p/<token> e NUNCA dispara WhatsApp!
      if (isEditMode || skipWhatsAppDelivery) {
        const nextPreviewVersions = preEditVersionSnapshot
          ? [...existingPreviewVersions, preEditVersionSnapshot].slice(-MAX_PREVIEW_VERSIONS)
          : existingPreviewVersions;
        if (preEditVersionSnapshot) {
          await prunePreviewVersionArchives({
            clientId: policyClientId,
            leadId: leadIdKey,
            keepPaths: nextPreviewVersions.map((v) => v.archivePath),
            supabase: db,
          }).catch(() => 0);
        }

        const editCommandVal = PREVIEW_EDIT_COMMAND_SET.has(
          String(rawEditRequest?.command || "") as PreviewEditCommand
        )
          ? (String(rawEditRequest?.command) as PreviewEditCommand)
          : "freeform";
        const editInstructionVal =
          typeof rawEditRequest?.instruction === "string" ? rawEditRequest.instruction.trim() : "";

        await patchLeadBusinessDetails(
          leadIdKey,
          policyClientId,
          (current) => {
            if (!isCurrentJobRunOwned(current, activeRunId)) return current;
            return {
              ...current,
              preview_retry_after: null,
              preview_deployment: previewDeployment,
              ...(previewArchive ? { preview_archive: previewArchive } : {}),
              ...(workspaceBrandSummary ? { preview_brand: workspaceBrandSummary } : {}),
              preview_versions: nextPreviewVersions,
              preview_job: {
                ...asBusinessDetails(current.preview_job),
                completed_at: readyAtIso,
                heartbeat_at: readyAtIso,
                last_error: null,
                last_edit_error: null,
                modelUsed: effectiveBuildModel,
                live_model_used: effectiveBuildModel,
                has_recoverable_html: hasRecoverableHtml,
                ...(recoverableHtmlPath ? { recoverable_html_path: recoverableHtmlPath } : {}),
                last_defects: [],
                force_fresh_build: false,
                retry_mode: null,
                skip_whatsapp_delivery: false,
                previous_ready_status: null,
              },
            };
          },
          { supabase: db }
        ).catch(() => null);

        await ensureRunActive("PREVIA_PRONTA (edição)");
        const { data: readyEditCasRow } = await db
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
          .eq("client_id", policyClientId)
          .in("previa_status", [...IN_FLIGHT_PREVIEW_STATUSES])
          .select("id")
          .maybeSingle();
        if (!readyEditCasRow) {
          throw new PreviewJobCancelledError("Edição cancelada/substituída antes de PREVIA_PRONTA.");
        }

        await reportStage(
          "whatsapp_delivery",
          "skipped",
          "Ajuste aplicado — envio automático desativado",
          { mode: "edit_skip", sent: false }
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
            modelUsed: effectiveBuildModel,
            targetUrl: resolvedTargetUrl,
            trackedUrl: finalPreviewLink,
            deploymentId: deployResult.deploymentId || null,
            archivePath: previewArchive?.path ?? null,
            origin: jobOrigin,
            testMode: isTestMode,
            qaSummary: qaReport.critique.summary || null,
            mode: "edit",
            editCommand: editCommandVal,
            editInstruction: editInstructionVal || null,
          },
          { supabase: db, expectedRunId: activeRunId }
        ).catch(() => null);

        await logAutonomousSiteEvent(
          { ...lead, link_previa: finalPreviewLink, previa_status: "PREVIA_PRONTA" },
          `[Site IA] ✅ Edição cirúrgica (/${editCommandVal}) aplicada e publicada sem disparo automático no WhatsApp. Link: ${finalPreviewLink}`,
          "success",
          { score: qaReport.score, url: finalPreviewLink, mode: "edit", command: editCommandVal },
          db
        );
        return true;
      }

      // MODO TESTE: NUNCA dispara Ping nem Link no WhatsApp!
      if (isTestMode) {
        await patchLeadBusinessDetails(
          leadIdKey,
          policyClientId,
          (current) => {
            if (!isCurrentJobRunOwned(current, activeRunId)) return current;
            return {
              ...current,
              preview_retry_after: null,
              preview_deployment: previewDeployment,
              ...(previewArchive ? { preview_archive: previewArchive } : {}),
              ...(workspaceBrandSummary ? { preview_brand: workspaceBrandSummary } : {}),
              preview_job: {
                ...asBusinessDetails(current.preview_job),
                completed_at: readyAtIso,
                heartbeat_at: readyAtIso,
                last_error: null,
                testMode: true,
                modelUsed: effectiveBuildModel,
                has_recoverable_html: hasRecoverableHtml,
                ...(recoverableHtmlPath ? { recoverable_html_path: recoverableHtmlPath } : {}),
                last_defects: [],
                force_fresh_build: false,
                retry_mode: null,
              },
            };
          },
          { supabase: db }
        ).catch(() => null);

        await ensureRunActive("PREVIA_PRONTA (modo teste)");
        const { data: readyTestCasRow } = await db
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
          .eq("client_id", policyClientId)
          .in("previa_status", [...IN_FLIGHT_PREVIEW_STATUSES])
          .select("id")
          .maybeSingle();
        if (!readyTestCasRow) {
          throw new PreviewJobCancelledError("Geração cancelada/substituída antes de PREVIA_PRONTA (modo teste).");
        }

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
            modelUsed: effectiveBuildModel,
            targetUrl: resolvedTargetUrl,
            trackedUrl: finalPreviewLink,
            deploymentId: deployResult.deploymentId || null,
            archivePath: previewArchive?.path ?? null,
            origin: jobOrigin,
            testMode: true,
            qaSummary: qaReport.critique.summary || null,
          },
          { supabase: db, expectedRunId: activeRunId }
        ).catch(() => null);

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
        (current) => {
          if (!isCurrentJobRunOwned(current, activeRunId)) return current;
          return {
            ...current,
            preview_retry_after: null,
            preview_deployment: previewDeployment,
            ...(previewArchive ? { preview_archive: previewArchive } : {}),
            ...(workspaceBrandSummary ? { preview_brand: workspaceBrandSummary } : {}),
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
              last_error: null,
              modelUsed: effectiveBuildModel,
              has_recoverable_html: hasRecoverableHtml,
              ...(recoverableHtmlPath ? { recoverable_html_path: recoverableHtmlPath } : {}),
              last_defects: [],
              force_fresh_build: false,
              retry_mode: null,
            },
          };
        },
        { supabase: db }
      ).catch(() => null);

      if (!shouldDeliverImmediately && targetRemoteJid && instanceName) {
        await ensureRunActive("agendamento WhatsApp / PREVIA_AGUARDANDO_ENTREGA");
        // CAS atômico ANTES de enfileirar entrega WhatsApp — garante que um cancelamento concorrente nunca vaze disparo agendado.
        const { data: awaitingCasRow } = await db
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
          .eq("client_id", policyClientId)
          .in("previa_status", [...IN_FLIGHT_PREVIEW_STATUSES])
          .select("id")
          .maybeSingle();
        if (!awaitingCasRow) {
          throw new PreviewJobCancelledError(
            "Geração cancelada/substituída antes de PREVIA_AGUARDANDO_ENTREGA."
          );
        }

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
            modelUsed: effectiveBuildModel,
            targetUrl: resolvedTargetUrl,
            trackedUrl: finalPreviewLink,
            deploymentId: deployResult.deploymentId || null,
            archivePath: previewArchive?.path ?? null,
            origin: jobOrigin,
            testMode: false,
            qaSummary: qaReport.critique.summary || null,
          },
          { supabase: db, expectedRunId: activeRunId }
        ).catch(() => null);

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

      await ensureRunActive("PREVIA_PRONTA");
      const { data: readyProdCasRow } = await db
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
        .eq("client_id", policyClientId)
        .in("previa_status", [...IN_FLIGHT_PREVIEW_STATUSES])
        .select("id")
        .maybeSingle();
      if (!readyProdCasRow) {
        throw new PreviewJobCancelledError("Geração cancelada/substituída antes de PREVIA_PRONTA.");
      }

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
        await ensureRunActive("envio WhatsApp");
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
          modelUsed: effectiveBuildModel,
          targetUrl: resolvedTargetUrl,
          trackedUrl: finalPreviewLink,
          deploymentId: deployResult.deploymentId || null,
          archivePath: previewArchive?.path ?? null,
          origin: jobOrigin,
          testMode: false,
          qaSummary: qaReport.critique.summary || null,
        },
        { supabase: db, expectedRunId: activeRunId }
      ).catch(() => null);

      return true;
    } else {
      const issues = buildQaIssuesSummary(qaReport);
      if (issues) {
        lastDefects = [`[qa-smoke] ${issues}`];
      }
      throw new Error(`Reprovado no QA: ${issues}`);
    }
  } catch (err: unknown) {
    const errMessage = getErrorMessage(err) || "Erro desconhecido";
    const wasCancelledOrReplaced =
      err instanceof PreviewJobCancelledError ||
      jobAbortController.signal.aborted ||
      !(await isJobRunStillActive(leadIdKey, policyClientId, activeRunId, db));

    if (wasCancelledOrReplaced) {
      console.log(
        `[autonomous-worker] ⏹️ #${leadId} Execução (runId=${activeRunId}) interrompida pois foi cancelada, removida ou substituída.`
      );
      try {
        const { data: latestRow } = await db
          .from("leads_extraidos")
          .select("id, previa_status, business_details")
          .eq("id", leadId)
          .eq("client_id", policyClientId)
          .maybeSingle();
        const latest = (Array.isArray(latestRow) ? latestRow[0] : latestRow) as {
          id?: unknown;
          previa_status?: unknown;
          business_details?: unknown;
        } | null;
        const latestBd = asBusinessDetails(latest?.business_details);
        const latestJob = asBusinessDetails(latestBd.preview_job);
        const latestStatus = String(latest?.previa_status || "").trim();

        // Só anexa histórico "cancelled" se o lead ainda existir e tiver sido cancelado
        if (
          latest &&
          (latestStatus === "PREVIA_CANCELADA" ||
            (isEditMode && latestJob.cancelRequested === true))
        ) {
          const cancelNowMs = opts?.nowMs ?? Date.now();
          const cancelNowIso = new Date(cancelNowMs).toISOString();
          const editCmdForHistory =
            isEditMode &&
              PREVIEW_EDIT_COMMAND_SET.has(String(rawEditRequest?.command || "") as PreviewEditCommand)
              ? (String(rawEditRequest?.command) as PreviewEditCommand)
              : undefined;
          const editInstForHistory =
            isEditMode && typeof rawEditRequest?.instruction === "string"
              ? rawEditRequest.instruction.trim() || null
              : undefined;

          await appendPreviewHistory(
            leadIdKey,
            policyClientId,
            {
              attempt: attemptNumber,
              status: "cancelled",
              startedAt: claimNowIso,
              finishedAt: cancelNowIso,
              durationMs: Math.max(0, cancelNowMs - nowMs),
              qaScore: lastQaReport?.score ?? null,
              modelUsed: resolvedBuildModelForHistory,
              error: isEditMode
                ? "Edição cancelada pelo operador; versão anterior preservada."
                : "Geração cancelada pelo operador.",
              origin: jobOrigin,
              testMode: isTestMode,
              ...(isEditMode
                ? {
                  mode: "edit" as const,
                  editCommand: editCmdForHistory,
                  editInstruction: editInstForHistory,
                }
                : {}),
            },
            { supabase: db }
          ).catch(() => null);

          await logAutonomousSiteEvent(
            lead,
            isEditMode
              ? `[Site IA] ⏹️ Edição cancelada pelo operador (versão anterior preservada, runId=${activeRunId}).`
              : `[Site IA] ⏹️ Execução cancelada pelo operador (tentativa ${attemptNumber}/3, runId=${activeRunId}).`,
            "warning",
            { runId: activeRunId, cancelled: true, mode: isEditMode ? "edit" : "build" },
            db
          );
        }
      } catch {
        // non-fatal
      }
      return false;
    }

    console.error(`[autonomous-worker] Erro no processamento do lead #${leadId} (tentativa ${attemptNumber}/3):`, errMessage);
    await logAutonomousSiteEvent(lead, `[Site IA] ❌ Erro (tentativa ${attemptNumber}/3): ${errMessage}`, "error", undefined, db);

    const lateSummary = activeBridgeJobId
      ? safeGetBridgeSessionSummary(`${activeBridgeJobId}:build`)
      : null;
    if (lateSummary?.activeModelRef) {
      activeBridgeBuildSummary = lateSummary;
      resolvedBuildModelForHistory = lateSummary.activeModelRef;
    }
    const failedModelForOutcome =
      activeBridgeBuildSummary?.activeModelRef || resolvedBuildModelForHistory;
    if (failedModelForOutcome) {
      await recordSiteBuilderOutcome?.(failedModelForOutcome, {
        ok: false,
        reason: errMessage,
        fatal: isModelLevelFatalError?.(0, errMessage) ?? false,
      })?.catch?.(() => { });
    }

    if (workspaceDir && !snapshotPersistedForWorkspace && !isEditMode) {
      const snap = await persistRecoverableHtmlSnapshot({
        workspaceDir,
        backupDir,
        clientId: policyClientId,
        leadId: leadIdKey,
        supabase: db,
      });
      snapshotPersistedForWorkspace = true;
      if (snap.saved) {
        hasRecoverableHtml = true;
        if (snap.storagePath) recoverableHtmlPath = snap.storagePath;
      }
    }

    const failureNowMs = opts?.nowMs ?? Date.now();
    const nowFailureIso = new Date(failureNowMs).toISOString();
    const runDurationMs = Math.max(0, failureNowMs - nowMs);

    await reportStage(activeStage, "error", errMessage);

    // MODO EDIÇÃO: falha/regressão NUNCA destrói a prévia anterior no ar nem agenda retry!
    if (isEditMode) {
      const rawPrevStatus =
        typeof prevPreviewJob.previous_ready_status === "string"
          ? prevPreviewJob.previous_ready_status.trim()
          : "";
      const hasExistingLivePreview = Boolean(
        (typeof lead.link_previa === "string" && lead.link_previa.trim()) ||
        (typeof prevDeployment.targetUrl === "string" && prevDeployment.targetUrl.trim())
      );
      const restoredStatus = RESTORABLE_EDIT_READY_STATUSES.has(rawPrevStatus)
        ? rawPrevStatus
        : hasExistingLivePreview
          ? "PREVIA_PRONTA"
          : "PREVIA_FALHOU";

      const editCommandVal = PREVIEW_EDIT_COMMAND_SET.has(
        String(rawEditRequest?.command || "") as PreviewEditCommand
      )
        ? (String(rawEditRequest?.command) as PreviewEditCommand)
        : "freeform";
      const editInstructionVal =
        typeof rawEditRequest?.instruction === "string" ? rawEditRequest.instruction.trim() : "";

      let editFailureCasWon = false;
      try {
        await patchLeadBusinessDetails(
          leadIdKey,
          policyClientId,
          (current) => {
            if (!isCurrentJobRunOwned(current, activeRunId)) return current;
            const currentJob = asBusinessDetails(current.preview_job);
            return {
              ...current,
              preview_retry_after: null,
              preview_job: {
                ...currentJob,
                heartbeat_at: nowFailureIso,
                lease_until: null,
                retry_mode: null,
                skip_whatsapp_delivery: false,
                last_error: errMessage,
                last_edit_error: errMessage,
                previous_ready_status: null,
              },
            };
          },
          { supabase: db }
        );
        const { data: restoreCasRow } = await db
          .from("leads_extraidos")
          .update({
            previa_status: restoredStatus,
            previa_error: restoredStatus === "PREVIA_FALHOU" ? errMessage : null,
          })
          .eq("id", leadId)
          .eq("client_id", policyClientId)
          .in("previa_status", [...IN_FLIGHT_PREVIEW_STATUSES])
          .select("id")
          .maybeSingle();
        editFailureCasWon = Boolean(restoreCasRow);
      } catch {
        // non-fatal
      }

      if (!editFailureCasWon) {
        return false;
      }

      await appendPreviewHistory(
        leadIdKey,
        policyClientId,
        {
          attempt: attemptNumber,
          status: "failed",
          startedAt: claimNowIso,
          finishedAt: nowFailureIso,
          durationMs: runDurationMs,
          qaScore: lastQaReport?.score ?? null,
          modelUsed: resolvedBuildModelForHistory,
          error: errMessage,
          origin: jobOrigin,
          testMode: isTestMode,
          mode: "edit",
          editCommand: editCommandVal,
          editInstruction: editInstructionVal || null,
        },
        { supabase: db, expectedRunId: activeRunId }
      ).catch(() => null);

      return false;
    }

    const isRetryableAttempt = attemptNumber < 3;

    let failureCasWon = false;
    if (isRetryableAttempt) {
      const backoffMs = computePreviewRetryBackoffMs(attemptNumber);
      const retryAfterIso = new Date(failureNowMs + backoffMs).toISOString();
      try {
        await patchLeadBusinessDetails(
          leadIdKey,
          policyClientId,
          (current) => {
            if (!isCurrentJobRunOwned(current, activeRunId)) return current;
            const nextJob: Record<string, unknown> = {
              ...asBusinessDetails(current.preview_job),
              attempt: attemptNumber,
              heartbeat_at: nowFailureIso,
              lease_until: asBusinessDetails(current.preview_job).lease_until ?? leaseUntilIso,
              last_error: errMessage,
              has_recoverable_html: hasRecoverableHtml,
              ...(recoverableHtmlPath ? { recoverable_html_path: recoverableHtmlPath } : {}),
              last_defects: lastDefects,
              force_fresh_build: false,
            };
            if (!hasRecoverableHtml) {
              delete nextJob.recoverable_html_path;
              if (nextJob.retry_mode === "repair") {
                nextJob.retry_mode = null;
              }
            }
            return {
              ...current,
              preview_retry_after: retryAfterIso,
              preview_job: nextJob,
            };
          },
          { supabase: db }
        );
        const { data: retryCasRow } = await db
          .from("leads_extraidos")
          .update({
            previa_status: "PREVIA_RETRY_PENDENTE",
            ...(lastQaReport ? { previa_qa_score: lastQaReport.score, previa_qa_report: lastQaReport } : {}),
            previa_error: errMessage,
          })
          .eq("id", leadId)
          .eq("client_id", policyClientId)
          .in("previa_status", [...IN_FLIGHT_PREVIEW_STATUSES])
          .select("id")
          .maybeSingle();
        failureCasWon = Boolean(retryCasRow);
      } catch {
        // non-fatal
      }
    } else {
      try {
        await patchLeadBusinessDetails(
          leadIdKey,
          policyClientId,
          (current) => {
            if (!isCurrentJobRunOwned(current, activeRunId)) return current;
            const nextJob: Record<string, unknown> = {
              ...asBusinessDetails(current.preview_job),
              attempt: attemptNumber,
              heartbeat_at: nowFailureIso,
              failed_at: nowFailureIso,
              last_error: errMessage,
              has_recoverable_html: hasRecoverableHtml,
              ...(recoverableHtmlPath ? { recoverable_html_path: recoverableHtmlPath } : {}),
              last_defects: lastDefects,
              force_fresh_build: false,
            };
            if (!hasRecoverableHtml) {
              delete nextJob.recoverable_html_path;
              if (nextJob.retry_mode === "repair") {
                nextJob.retry_mode = null;
              }
            }
            return {
              ...current,
              preview_retry_after: null,
              preview_job: nextJob,
            };
          },
          { supabase: db }
        );
        const { data: failCasRow } = await db
          .from("leads_extraidos")
          .update({
            previa_status: "PREVIA_FALHA_DEFINITIVA",
            ...(lastQaReport ? { previa_qa_score: lastQaReport.score, previa_qa_report: lastQaReport } : {}),
            previa_error: errMessage,
          })
          .eq("id", leadId)
          .eq("client_id", policyClientId)
          .in("previa_status", [...IN_FLIGHT_PREVIEW_STATUSES])
          .select("id")
          .maybeSingle();
        failureCasWon = Boolean(failCasRow);
      } catch {
        // non-fatal
      }

      if (failureCasWon) {
        await notifyAdminPreviewPermanentFailure({
          supabase: db,
          lead,
          clientId: policyClientId,
          leadId: leadIdKey,
          errorMessage: errMessage,
          qaScore: lastQaReport?.score ?? null,
        });
      }
    }

    if (!failureCasWon) {
      return false;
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
        modelUsed: resolvedBuildModelForHistory,
        error: errMessage,
        origin: jobOrigin,
        testMode: isTestMode,
      },
      { supabase: db, expectedRunId: activeRunId }
    ).catch(() => null);

    return false;
  } finally {
    clearInterval(guardWatcher);
    unsubscribeBridgeSwitch?.();
    await liveLogBuffer.close().catch(() => { });
    if (activeBridgeJobId) {
      safeClearBridgeSession(`${activeBridgeJobId}:build`);
      safeClearBridgeSession(`${activeBridgeJobId}:repair`);
      safeClearBridgeSession(`${activeBridgeJobId}:small`);
    }
    if (activeEditRefBundlePath) {
      await deleteEditReferenceImagesBundle({
        clientId: policyClientId,
        leadId: leadIdKey,
        bundlePath: activeEditRefBundlePath,
        supabase: db,
      }).catch(() => false);
      activeEditRefBundlePath = null;
    }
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

/**
 * Cancela com segurança um job de prévia em fila, em execução ou aguardando retry,
 * sinalizando `cancelRequested: true` + `previa_status: "PREVIA_CANCELADA"` para que
 * o guard watcher aborte imediatamente o processo OpenCode em voo sem sobrescrever o status.
 */
export async function cancelSitePreviewJob(
  params: CancelSitePreviewJobParams
): Promise<CancelSitePreviewJobResult> {
  const db = params.supabase ?? supabaseAdmin;
  const cleanClientId = typeof params.clientId === "string" ? params.clientId.trim() : "";
  const hasLeadId =
    params.leadId !== undefined && params.leadId !== null && String(params.leadId).trim().length > 0;

  if (!db || !cleanClientId || !hasLeadId) {
    return {
      ok: false,
      status: 400,
      error: "Parâmetros obrigatórios (clientId/leadId) ausentes para cancelamento.",
    };
  }

  const { data: leadRow, error: fetchErr } = await db
    .from("leads_extraidos")
    .select("id, client_id, nome_negocio, link_previa, previa_status, business_details")
    .eq("id", params.leadId)
    .eq("client_id", cleanClientId)
    .maybeSingle();

  const lead = (Array.isArray(leadRow) ? leadRow[0] : leadRow) as Record<string, unknown> | null;
  if (fetchErr || !lead || String(lead.client_id || "").trim() !== cleanClientId) {
    return {
      ok: false,
      status: 404,
      error: "Prévia não encontrada para este tenant.",
    };
  }

  const currentStatus = typeof lead.previa_status === "string" ? lead.previa_status.trim() : "";
  if (currentStatus === "PREVIA_CANCELADA") {
    return {
      ok: true,
      status: 200,
      previaStatus: "PREVIA_CANCELADA",
      alreadyCancelled: true,
      message: "Geração já está cancelada.",
    };
  }

  if (!CANCELLABLE_PREVIEW_STATUSES.has(currentStatus)) {
    return {
      ok: false,
      status: 409,
      previaStatus: currentStatus || null,
      error: "Esta prévia não está em andamento nem aguardando nova tentativa.",
    };
  }

  const nowIso = new Date().toISOString();
  const existingBd = asBusinessDetails(lead.business_details);
  const existingJob = asBusinessDetails(existingBd.preview_job);
  const existingDeployment = asBusinessDetails(existingBd.preview_deployment);
  const rawPrevReadyStatus =
    typeof existingJob.previous_ready_status === "string"
      ? existingJob.previous_ready_status.trim()
      : "";
  const isCancellingEdit = existingJob.retry_mode === "edit";
  const hasExistingLivePreview = Boolean(
    (typeof lead.link_previa === "string" && lead.link_previa.trim()) ||
    (typeof existingDeployment.targetUrl === "string" && existingDeployment.targetUrl.trim())
  );
  const restoredEditStatus = isCancellingEdit
    ? RESTORABLE_EDIT_READY_STATUSES.has(rawPrevReadyStatus)
      ? rawPrevReadyStatus
      : hasExistingLivePreview
        ? "PREVIA_PRONTA"
        : null
    : null;

  await patchLeadBusinessDetails(
    params.leadId,
    cleanClientId,
    (current) => {
      const currentJob = asBusinessDetails(current.preview_job);
      return {
        ...current,
        preview_retry_after: null,
        preview_job: {
          ...currentJob,
          cancelRequested: true,
          cancelledAt: nowIso,
          lease_until: null,
          heartbeat_at: nowIso,
          ...(restoredEditStatus
            ? {
              retry_mode: null,
              skip_whatsapp_delivery: false,
              previous_ready_status: null,
              last_edit_error: "Edição cancelada pelo operador; versão anterior preservada.",
            }
            : {}),
        },
      };
    },
    { supabase: db }
  );

  const nextStatusAfterCancel = restoredEditStatus || "PREVIA_CANCELADA";
  const { error: updateErr } = await db
    .from("leads_extraidos")
    .update({
      previa_status: nextStatusAfterCancel,
      previa_error: restoredEditStatus ? null : "Geração cancelada pelo operador.",
      updated_at: nowIso,
    })
    .eq("id", params.leadId)
    .eq("client_id", cleanClientId);

  if (updateErr) {
    return {
      ok: false,
      status: 500,
      error: "Não foi possível registrar o cancelamento da prévia.",
    };
  }

  if (isCancellingEdit) {
    const cancelEditReq = asBusinessDetails(existingJob.edit_request);
    const cancelBundlePath =
      typeof cancelEditReq.referenceImagesBundlePath === "string"
        ? cancelEditReq.referenceImagesBundlePath.trim()
        : "";
    if (cancelBundlePath) {
      await deleteEditReferenceImagesBundle({
        clientId: cleanClientId,
        leadId: params.leadId,
        bundlePath: cancelBundlePath,
        supabase: db,
      }).catch(() => false);
    }
  }

  await logAutonomousSiteEvent(
    lead,
    restoredEditStatus
      ? `[Site IA] ⏹️ Edição cancelada pelo operador; status restaurado para ${restoredEditStatus}.`
      : `[Site IA] ⏹️ Cancelamento solicitado pelo operador (status anterior: ${currentStatus}).`,
    "warning",
    { previousStatus: currentStatus, restoredStatus: restoredEditStatus, cancelledAt: nowIso },
    db
  );

  return {
    ok: true,
    status: 200,
    previaStatus: nextStatusAfterCancel,
    alreadyCancelled: false,
    message: restoredEditStatus
      ? "Edição cancelada; versão anterior preservada."
      : "Geração cancelada com sucesso.",
  };
}

/**
 * Reenfileira imediatamente uma prévia com novo `runId` (invalidando qualquer execução
 * anterior em voo), zerando tentativas/erros e permitindo trocar o modelo, tema, modo teste
 * e observação complementar.
 */
export async function retryOrRegenerateSitePreview(
  params: RetryOrRegenerateSitePreviewParams
): Promise<RetryOrRegenerateSitePreviewResult> {
  const db = params.supabase ?? supabaseAdmin;
  const cleanClientId = typeof params.clientId === "string" ? params.clientId.trim() : "";
  const hasLeadId =
    params.leadId !== undefined && params.leadId !== null && String(params.leadId).trim().length > 0;

  if (!db || !cleanClientId || !hasLeadId) {
    return {
      ok: false,
      status: 400,
      error: "Parâmetros obrigatórios (clientId/leadId) ausentes para regeração.",
    };
  }

  const rawOverrideModel = typeof params.overrideModel === "string" ? params.overrideModel.trim() : "";
  if (rawOverrideModel) {
    const compat = isModelCompatibleWithOpenCode(rawOverrideModel);
    if (!compat.ok) {
      return {
        ok: false,
        status: 400,
        error: compat.reason || `Modelo "${rawOverrideModel}" não é compatível com o OpenCode.`,
      };
    }
  }

  if (
    params.themePreference !== undefined &&
    params.themePreference !== "auto" &&
    params.themePreference !== "light" &&
    params.themePreference !== "dark"
  ) {
    return {
      ok: false,
      status: 400,
      error: "themePreference inválido. Use 'auto', 'light' ou 'dark'.",
    };
  }

  if (
    params.retryMode !== undefined &&
    params.retryMode !== "repair" &&
    params.retryMode !== "rebuild"
  ) {
    return {
      ok: false,
      status: 400,
      error: "retryMode inválido. Use 'repair' ou 'rebuild'.",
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
      error: "Prévia não encontrada para este tenant.",
    };
  }

  const existingBd = asBusinessDetails(lead.business_details);
  const existingJob = asBusinessDetails(existingBd.preview_job);
  const currentPreviaStatus =
    typeof lead.previa_status === "string" ? lead.previa_status.trim() : "";
  const hasExistingRecoverable = existingJob.has_recoverable_html === true;
  const repairEligibleStatuses = new Set([
    "PREVIA_FALHOU",
    "PREVIA_FALHA_DEFINITIVA",
    "PREVIA_CANCELADA",
    "PREVIA_RETRY_PENDENTE",
  ]);
  const effectiveRetryMode: "repair" | "rebuild" =
    params.retryMode === "rebuild"
      ? "rebuild"
      : params.retryMode === "repair"
        ? hasExistingRecoverable
          ? "repair"
          : "rebuild"
        : hasExistingRecoverable && repairEligibleStatuses.has(currentPreviaStatus)
          ? "repair"
          : "rebuild";

  const leadHasWhatsApp = hasRealWhatsAppForLead({
    telefone: lead.telefone,
    remoteJid: lead.remoteJid,
  });
  const requestedTestMode =
    typeof params.testMode === "boolean"
      ? params.testMode
      : existingJob.testMode === false
        ? false
        : true;
  const effectiveTestMode = leadHasWhatsApp ? requestedTestMode : true;

  const existingTheme =
    existingJob.themePreference === "light" || existingJob.themePreference === "dark"
      ? existingJob.themePreference
      : "auto";
  const nextThemePreference: "auto" | "light" | "dark" =
    params.themePreference ?? existingTheme;

  let nextOverrideModel = "";
  if (params.overrideModel !== undefined) {
    nextOverrideModel = rawOverrideModel;
  } else if (typeof existingJob.overrideModel === "string") {
    const prevModel = existingJob.overrideModel.trim();
    if (prevModel && isModelCompatibleWithOpenCode(prevModel).ok) {
      nextOverrideModel = prevModel;
    }
  }

  const hasExplicitExtraNote = params.extraNote !== undefined;
  const nextExtraNote = hasExplicitExtraNote
    ? typeof params.extraNote === "string"
      ? params.extraNote.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, "").trim().slice(0, 1000)
      : ""
    : typeof existingJob.extraNote === "string"
      ? existingJob.extraNote.trim().slice(0, 1000)
      : "";

  const newRunId = crypto.randomUUID();
  const nowIso = new Date().toISOString();

  // Persiste o novo runId e preview_job ANTES de voltar previa_status para PREVIA_SOLICITADA
  await patchLeadBusinessDetails(
    params.leadId,
    cleanClientId,
    (current) => {
      const currentJob = asBusinessDetails(current.preview_job);
      const nextJob: Record<string, unknown> = {
        ...currentJob,
        runId: newRunId,
        cancelRequested: false,
        cancelledAt: null,
        priority: "immediate",
        origin: currentJob.origin === "whatsapp" ? "whatsapp" : "manual",
        manualOverride: true,
        testMode: effectiveTestMode,
        themePreference: nextThemePreference,
        requestedAt: nowIso,
        has_recoverable_html: effectiveRetryMode === "repair",
        retry_mode: effectiveRetryMode,
        force_fresh_build: effectiveRetryMode === "rebuild",
        last_error: null,
        lease_until: null,
        current_stage: null,
        stages: {},
      };
      if (effectiveRetryMode === "rebuild") {
        delete nextJob.last_defects;
        delete nextJob.recoverable_html_path;
      }
      if (nextOverrideModel) {
        nextJob.overrideModel = nextOverrideModel;
        nextJob.modelUsed = nextOverrideModel;
      } else {
        delete nextJob.overrideModel;
        delete nextJob.modelUsed;
      }
      if (nextExtraNote) {
        nextJob.extraNote = nextExtraNote;
      } else if (hasExplicitExtraNote) {
        delete nextJob.extraNote;
      }
      return {
        ...current,
        preview_retry_after: null,
        preview_job: nextJob,
      };
    },
    { supabase: db }
  );

  const { error: updateErr } = await db
    .from("leads_extraidos")
    .update({
      previa_status: "PREVIA_SOLICITADA",
      previa_solicitada_em: nowIso,
      previa_tentativas: 0,
      previa_error: null,
      updated_at: nowIso,
    })
    .eq("id", params.leadId)
    .eq("client_id", cleanClientId);

  if (updateErr) {
    return {
      ok: false,
      status: 500,
      error: "Não foi possível reenfileirar a prévia.",
    };
  }

  await logAutonomousSiteEvent(
    lead,
    effectiveRetryMode === "repair"
      ? nextOverrideModel
        ? `[Site IA] 🔧 Reparo em cima do site atual solicitado com modelo ${nextOverrideModel} (runId=${newRunId}).`
        : `[Site IA] 🔧 Reparo em cima do site atual solicitado (runId=${newRunId}).`
      : nextOverrideModel
        ? `[Site IA] 🔁 Recriação do zero solicitada com modelo ${nextOverrideModel} (runId=${newRunId}).`
        : `[Site IA] 🔁 Recriação do zero solicitada (runId=${newRunId}).`,
    "info",
    {
      runId: newRunId,
      retryMode: effectiveRetryMode,
      overrideModel: nextOverrideModel || null,
      testMode: effectiveTestMode,
    },
    db
  );

  return {
    ok: true,
    status: 200,
    leadId: params.leadId,
    runId: newRunId,
    previaStatus: "PREVIA_SOLICITADA",
    testMode: effectiveTestMode,
    hasWhatsApp: leadHasWhatsApp,
    overrideModel: nextOverrideModel || null,
    retryMode: effectiveRetryMode,
    requestedAt: nowIso,
    message:
      effectiveRetryMode === "repair"
        ? nextOverrideModel
          ? `Reparo em cima do site atual enfileirado com o modelo ${nextOverrideModel}.`
          : "Reparo em cima do site atual enfileirado imediatamente."
        : nextOverrideModel
          ? `Prévia reenfileirada do zero com o modelo ${nextOverrideModel}.`
          : "Prévia reenfileirada do zero na fila do worker.",
  };
}

/**
 * Enfileira imediatamente uma edição cirúrgica `/impeccable` sobre uma prévia existente,
 * preservando integralmente `link_previa`, `preview_deployment`, `preview_archive`,
 * `preview_brand`, `preview_versions` e `previa_qa_report`, e desativando qualquer disparo
 * automático no WhatsApp.
 */
export async function requestSitePreviewEdit(
  params: RequestSitePreviewEditParams
): Promise<RequestSitePreviewEditResult> {
  const db = params.supabase ?? supabaseAdmin;
  const cleanClientId = typeof params.clientId === "string" ? params.clientId.trim() : "";
  const hasLeadId =
    params.leadId !== undefined && params.leadId !== null && String(params.leadId).trim().length > 0;

  if (!db || !cleanClientId || !hasLeadId) {
    return {
      ok: false,
      status: 400,
      error: "Parâmetros obrigatórios (clientId/leadId) ausentes para edição.",
    };
  }

  const command: PreviewEditCommand =
    params.command !== undefined ? params.command : "freeform";
  if (typeof command !== "string" || !PREVIEW_EDIT_COMMAND_SET.has(command)) {
    return {
      ok: false,
      status: 400,
      error: "Comando de edição inválido.",
    };
  }

  const scope: PreviewEditScope = params.scope !== undefined ? params.scope : "both";
  if (scope !== "desktop" && scope !== "mobile" && scope !== "both") {
    return {
      ok: false,
      status: 400,
      error: "Escopo de viewport inválido. Use 'desktop', 'mobile' ou 'both'.",
    };
  }

  const sanitizedInstruction =
    typeof params.instruction === "string"
      ? params.instruction
        .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, "")
        .trim()
        .slice(0, 1500)
      : "";

  const referenceImages = Array.isArray(params.referenceImages) ? params.referenceImages : [];
  if (command === "freeform" && !sanitizedInstruction && referenceImages.length === 0) {
    return {
      ok: false,
      status: 400,
      error: "Informe uma instrução ou anexe ao menos uma imagem de referência quando o comando é livre ('freeform').",
    };
  }

  const rawOverrideModel = typeof params.overrideModel === "string" ? params.overrideModel.trim() : "";
  if (rawOverrideModel) {
    const compat = isModelCompatibleWithOpenCode(rawOverrideModel);
    if (!compat.ok) {
      return {
        ok: false,
        status: 400,
        error: compat.reason || `Modelo "${rawOverrideModel}" não é compatível com o OpenCode.`,
      };
    }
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
      error: "Prévia não encontrada para este tenant.",
    };
  }

  const currentPreviaStatus =
    typeof lead.previa_status === "string" ? lead.previa_status.trim() : "";
  if (
    currentPreviaStatus === "PREVIA_SOLICITADA" ||
    (IN_FLIGHT_PREVIEW_STATUSES as readonly string[]).includes(currentPreviaStatus)
  ) {
    return {
      ok: false,
      status: 409,
      previaStatus: currentPreviaStatus,
      error: "Já existe uma geração ou edição em andamento para esta prévia.",
    };
  }

  const existingBd = asBusinessDetails(lead.business_details);
  const existingJob = asBusinessDetails(existingBd.preview_job);
  const existingArchive = asBusinessDetails(existingBd.preview_archive);
  const existingDeployment = asBusinessDetails(existingBd.preview_deployment);

  const hasArchivePath =
    typeof existingArchive.path === "string" &&
    existingArchive.path.trim().length > 0 &&
    isSafeTenantArchivePath(existingArchive.path.trim(), cleanClientId);
  const hasRecoverable = existingJob.has_recoverable_html === true;
  const hasDeploymentTarget =
    typeof existingDeployment.targetUrl === "string" && existingDeployment.targetUrl.trim().length > 0;
  const hasLinkPrevia =
    typeof lead.link_previa === "string" && lead.link_previa.trim().length > 0;

  if (!hasArchivePath && !hasRecoverable && !hasDeploymentTarget && !hasLinkPrevia) {
    return {
      ok: false,
      status: 400,
      error: "Esta prévia ainda não possui uma base HTML/ZIP ou deploy editável.",
    };
  }

  let nextOverrideModel = "";
  if (params.overrideModel !== undefined) {
    nextOverrideModel = rawOverrideModel;
  } else if (typeof existingJob.overrideModel === "string") {
    const prevModel = existingJob.overrideModel.trim();
    if (prevModel && isModelCompatibleWithOpenCode(prevModel).ok) {
      nextOverrideModel = prevModel;
    }
  }

  const newRunId = crypto.randomUUID();
  const nowIso = new Date().toISOString();
  const includeVisualContext = params.includeVisualContext === true;

  let uploadedRefBundlePath: string | null = null;
  let uploadedRefCount = 0;
  if (referenceImages.length > 0) {
    const uploadRes = await uploadEditReferenceImagesBundle({
      clientId: cleanClientId,
      leadId: params.leadId,
      runId: newRunId,
      images: referenceImages,
      supabase: db,
    });
    if (!uploadRes.ok || !uploadRes.bundlePath) {
      return {
        ok: false,
        status: 500,
        error: uploadRes.error || "Não foi possível salvar as imagens de referência da edição.",
      };
    }
    uploadedRefBundlePath = uploadRes.bundlePath;
    uploadedRefCount = uploadRes.count ?? referenceImages.length;
  }

  await patchLeadBusinessDetails(
    params.leadId,
    cleanClientId,
    (current) => {
      const currentJob = asBusinessDetails(current.preview_job);
      const archivedLiveLogs = archivePreviewLiveLogs(currentJob, nowIso);
      const nextJob: Record<string, unknown> = {
        ...currentJob,
        runId: newRunId,
        cancelRequested: false,
        cancelledAt: null,
        priority: "immediate",
        origin: currentJob.origin === "whatsapp" ? "whatsapp" : "manual",
        manualOverride: true,
        retry_mode: "edit",
        skip_whatsapp_delivery: true,
        previous_ready_status: currentPreviaStatus || "PREVIA_PRONTA",
        edit_request: {
          instruction: sanitizedInstruction,
          command,
          scope,
          includeVisualContext,
          ...(uploadedRefCount > 0
            ? {
              referenceImagesCount: uploadedRefCount,
              referenceImagesBundlePath: uploadedRefBundlePath,
            }
            : {}),
          requestedAt: nowIso,
        },
        last_edit_error: null,
        last_error: null,
        live_logs: [],
        live_log_last: null,
        ...(archivedLiveLogs.length > 0 ? { live_logs_history: archivedLiveLogs } : {}),
        live_model_used: nextOverrideModel || null,
        lease_until: null,
        current_stage: null,
        stages: {},
      };
      if (nextOverrideModel) {
        nextJob.overrideModel = nextOverrideModel;
        nextJob.modelUsed = nextOverrideModel;
      } else {
        delete nextJob.overrideModel;
      }
      return {
        ...current,
        preview_retry_after: null,
        preview_job: nextJob,
      };
    },
    { supabase: db }
  );

  const { error: updateErr } = await db
    .from("leads_extraidos")
    .update({
      previa_status: "PREVIA_SOLICITADA",
      previa_solicitada_em: nowIso,
      previa_tentativas: 0,
      previa_error: null,
      updated_at: nowIso,
    })
    .eq("id", params.leadId)
    .eq("client_id", cleanClientId);

  if (updateErr) {
    if (uploadedRefBundlePath) {
      await deleteEditReferenceImagesBundle({
        clientId: cleanClientId,
        leadId: params.leadId,
        bundlePath: uploadedRefBundlePath,
        supabase: db,
      }).catch(() => false);
    }
    return {
      ok: false,
      status: 500,
      error: "Não foi possível enfileirar a edição da prévia.",
    };
  }

  await logAutonomousSiteEvent(
    lead,
    `[Site IA] ✏️ Edição cirúrgica (/${command}, escopo=${scope}${uploadedRefCount > 0 ? `, ${uploadedRefCount} ref(s) visual(is)` : ""}) solicitada (runId=${newRunId}).`,
    "info",
    {
      runId: newRunId,
      command,
      scope,
      referenceImagesCount: uploadedRefCount,
      overrideModel: nextOverrideModel || null,
    },
    db
  );

  return {
    ok: true,
    status: 200,
    leadId: params.leadId,
    runId: newRunId,
    previaStatus: "PREVIA_SOLICITADA",
    command,
    scope,
    ...(uploadedRefCount > 0 ? { referenceImagesCount: uploadedRefCount } : {}),
    overrideModel: nextOverrideModel || null,
    requestedAt: nowIso,
    message: `Edição (/${command}) enfileirada imediatamente. A prévia atual permanece no ar até a aprovação.`,
  };
}

/**
 * Restaura uma versão salva em `business_details.preview_versions` para a prévia,
 * salvando snapshot da versão atual antes de restaurar, reutilizando `/p/<token>` via
 * `updateTrackedPreviewTarget` e garantindo deploy ativo na Vercel.
 */
export async function rollbackSitePreviewVersion(
  params: RollbackSitePreviewVersionParams
): Promise<RollbackSitePreviewVersionResult> {
  const db = params.supabase ?? supabaseAdmin;
  const cleanClientId = typeof params.clientId === "string" ? params.clientId.trim() : "";
  const cleanVersionId = typeof params.versionId === "string" ? params.versionId.trim() : "";
  const hasLeadId =
    params.leadId !== undefined && params.leadId !== null && String(params.leadId).trim().length > 0;

  if (!db || !cleanClientId || !hasLeadId || !PREVIEW_VERSION_ID_RE.test(cleanVersionId)) {
    return {
      ok: false,
      status: 400,
      error: "Parâmetros obrigatórios ou versionId inválido para rollback.",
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
      error: "Prévia não encontrada para este tenant.",
    };
  }

  const currentStatus = typeof lead.previa_status === "string" ? lead.previa_status.trim() : "";
  if (
    currentStatus === "PREVIA_SOLICITADA" ||
    (IN_FLIGHT_PREVIEW_STATUSES as readonly string[]).includes(currentStatus)
  ) {
    return {
      ok: false,
      status: 409,
      error: "Não é possível restaurar versão enquanto uma geração ou edição está em andamento.",
    };
  }

  const bd = asBusinessDetails(lead.business_details);
  const leadIdPrefix = `${cleanClientId}/lead-${String(params.leadId)}/`;
  const rawVersions = Array.isArray(bd.preview_versions) ? bd.preview_versions : [];
  const rawMatch = rawVersions.find(
    (item) =>
      item &&
      typeof item === "object" &&
      !Array.isArray(item) &&
      String((item as Record<string, unknown>).versionId || "").trim() === cleanVersionId
  ) as Record<string, unknown> | undefined;

  if (!rawMatch) {
    return {
      ok: false,
      status: 404,
      error: "Versão solicitada não encontrada no histórico deste lead.",
    };
  }

  const rawArchivePath =
    typeof rawMatch.archivePath === "string" ? rawMatch.archivePath.trim() : "";
  if (
    !rawArchivePath ||
    !isSafeTenantArchivePath(rawArchivePath, cleanClientId) ||
    !rawArchivePath.startsWith(leadIdPrefix)
  ) {
    return {
      ok: false,
      status: 403,
      error: "Acesso negado: caminho da versão violou o isolamento multi-tenant.",
    };
  }

  const storedVersions = sanitizeStoredPreviewVersions(
    bd.preview_versions,
    cleanClientId,
    params.leadId
  );
  const targetVersion = storedVersions.find((v) => v.versionId === cleanVersionId);
  if (!targetVersion) {
    return {
      ok: false,
      status: 404,
      error: "Snapshot da versão inválido ou inacessível.",
    };
  }

  const nome =
    typeof lead.nome_negocio === "string" && lead.nome_negocio.trim()
      ? lead.nome_negocio.trim()
      : `preview-${String(params.leadId)}`;
  const currentDeployment = asBusinessDetails(bd.preview_deployment);
  const currentArchive = asBusinessDetails(bd.preview_archive);
  const currentJob = asBusinessDetails(bd.preview_job);
  const currentArchivePath =
    typeof currentArchive.path === "string" ? currentArchive.path.trim() : null;

  // 1. Salva snapshot da versão atual antes de restaurar (fail-open)
  let preRollbackSnapshot: PreviewVersionSnapshot | null = null;
  if (
    currentArchivePath &&
    isSafeTenantArchivePath(currentArchivePath, cleanClientId) &&
    currentArchivePath.startsWith(leadIdPrefix)
  ) {
    const preRollbackVersionId = `ver-${Date.now()}-${crypto.randomBytes(3).toString("hex")}`;
    const snapRes = await savePreviewVersionArchive({
      clientId: cleanClientId,
      leadId: params.leadId,
      versionId: preRollbackVersionId,
      sourceArchivePath: currentArchivePath,
      leadName: nome,
      supabase: db,
    }).catch(() => ({ ok: false as const }));

    if (snapRes.ok && snapRes.path) {
      preRollbackSnapshot = {
        versionId: preRollbackVersionId,
        createdAt: new Date().toISOString(),
        label: "Antes da restauração",
        archivePath: snapRes.path,
        targetUrl:
          typeof currentDeployment.targetUrl === "string"
            ? currentDeployment.targetUrl
            : null,
        deploymentId:
          typeof currentDeployment.deploymentId === "string"
            ? currentDeployment.deploymentId
            : null,
        projectName:
          typeof currentDeployment.projectName === "string"
            ? currentDeployment.projectName
            : null,
        qaScore: typeof lead.previa_qa_score === "number" ? lead.previa_qa_score : null,
        modelUsed: typeof currentJob.modelUsed === "string" ? currentJob.modelUsed : null,
      };
    }
  }

  // 2. Verifica se targetVersion.targetUrl ainda responde 2xx (HEAD timeout 5s)
  let targetUrlAlive = false;
  let finalTargetUrl =
    targetVersion.targetUrl && isSafePreviewTargetUrl(targetVersion.targetUrl)
      ? targetVersion.targetUrl
      : "";
  let finalDeploymentId = targetVersion.deploymentId ?? null;
  let finalProjectName = targetVersion.projectName ?? null;

  if (finalTargetUrl) {
    try {
      let headRes = await fetch(finalTargetUrl, {
        method: "HEAD",
        signal: AbortSignal.timeout(5_000),
      });
      if (headRes.status === 405) {
        headRes = await fetch(finalTargetUrl, {
          method: "GET",
          signal: AbortSignal.timeout(5_000),
        });
        await headRes.body?.cancel?.().catch(() => { });
      }
      targetUrlAlive = headRes.status >= 200 && headRes.status < 300;
    } catch {
      targetUrlAlive = false;
    }
  }

  // 3. Extrai ZIP da versão para garantir ZIP ativo atualizado (e faz redeploy se URL não responder 2xx)
  let nextPreviewArchive: PreviewArchiveMetadata | null = null;
  const tmpRollbackDir = await fs.mkdtemp(
    path.join(os.tmpdir(), `preview-rollback-${String(params.leadId)}-`)
  );

  try {
    const restored = await restoreWorkspaceFromZipArchive({
      clientId: cleanClientId,
      leadId: params.leadId,
      archivePath: targetVersion.archivePath,
      workspaceDir: tmpRollbackDir,
      supabase: db,
    });

    if (!restored.ok) {
      return {
        ok: false,
        status: 422,
        error: restored.error || "Não foi possível extrair o pacote ZIP desta versão.",
      };
    }

    // Garante `<meta name="robots" content="noindex, nofollow">` no HTML restaurado do ZIP
    // antes de republicar prévia na Vercel (o ZIP offline remove noindex via stripHtmlPreviewLocks).
    await ensureWorkspacePreviewNoIndex(tmpRollbackDir);

    if (!targetUrlAlive) {
      const deployResult = await deployToVercel({
        workspaceDir: tmpRollbackDir,
        projectName: nome,
        clientId: cleanClientId,
        leadId: String(params.leadId),
        buildStage: "preview",
      });

      if (!deployResult.success || !deployResult.url) {
        return {
          ok: false,
          status: 502,
          error: deployResult.error || "Falha ao republicar versão restaurada na Vercel.",
        };
      }

      const usedPhotos = await extractUsedPhotosFromWorkspace(tmpRollbackDir);
      const smoke = await verifyDeployedSiteSmoke(deployResult.url, usedPhotos, {
        requireNoIndex: (deployResult.buildStage ?? "preview") === "preview",
      });
      if (!smoke.ok) {
        return {
          ok: false,
          status: 502,
          error: smoke.error || "Smoke check da versão restaurada falhou na Vercel.",
        };
      }

      finalTargetUrl = deployResult.targetUrl || deployResult.url;
      finalDeploymentId = deployResult.deploymentId || null;
      finalProjectName = deployResult.projectName || null;
    }

    try {
      const nextAttempt = Math.max(1, Number(lead.previa_tentativas || 0) + 1);
      nextPreviewArchive = await uploadPreviewZipArchive({
        clientId: cleanClientId,
        leadId: params.leadId,
        attempt: nextAttempt,
        workspaceDir: tmpRollbackDir,
        leadName: nome,
        buildStage: "final",
        previousArchivePath: currentArchivePath,
        supabase: db,
      });
    } catch {
      // fail-open se upload do ZIP ativo falhar
    }
  } finally {
    await fs.rm(tmpRollbackDir, { recursive: true, force: true }).catch(() => { });
  }

  if (!finalTargetUrl || !isSafePreviewTargetUrl(finalTargetUrl)) {
    return {
      ok: false,
      status: 502,
      error: "Não foi possível resolver uma URL pública válida para a versão restaurada.",
    };
  }

  // 4. Atualiza o MESMO token /p/<token> (ou cria novo se não existir)
  const existingToken = extractTrackedTokenFromUrls(currentDeployment, lead.link_previa);
  const existingTrackedUrl =
    (typeof lead.link_previa === "string" && lead.link_previa.trim()) ||
    (typeof currentDeployment.trackedUrl === "string" && currentDeployment.trackedUrl.trim()) ||
    null;

  const remoteJid = resolveLeadRemoteJid(lead);
  const targetRemoteJid = remoteJid && !isSyntheticLocalJid(remoteJid) ? remoteJid : null;
  const instanceName = targetRemoteJid
    ? await resolveInstanceForLead(targetRemoteJid, cleanClientId, db).catch(() => null)
    : null;

  const trackedLink = await resolveTrackedPreviewLinkForLead({
    supabase: db,
    clientId: cleanClientId,
    targetUrl: finalTargetUrl,
    remoteJid: targetRemoteJid,
    leadId: params.leadId,
    instanceName,
    leadName: nome,
    ...(existingToken
      ? {
        existingToken,
        existingTrackedUrl,
      }
      : {}),
  });

  const nowIso = new Date().toISOString();
  const nextTrackedUrl = trackedLink.finalUrl || existingTrackedUrl || finalTargetUrl;
  const nextExpiresAt =
    trackedLink.expiresAt ||
    (typeof currentDeployment.expiresAt === "string" && currentDeployment.expiresAt.trim()
      ? currentDeployment.expiresAt.trim()
      : new Date(Date.now() + DEFAULT_PREVIEW_TTL_MS).toISOString());

  const nextDeployment: PreviewDeploymentMetadata = {
    provider: "vercel",
    deploymentId: finalDeploymentId,
    projectName: finalProjectName,
    targetUrl: finalTargetUrl,
    buildStage: "preview",
    token: trackedLink.token,
    trackedUrl: nextTrackedUrl,
    createdAt: nowIso,
    expiresAt: nextExpiresAt,
  };

  // 5. Atualiza e poda preview_versions
  const nextVersions = (
    preRollbackSnapshot ? [...storedVersions, preRollbackSnapshot] : storedVersions
  ).slice(-MAX_PREVIEW_VERSIONS);
  await prunePreviewVersionArchives({
    clientId: cleanClientId,
    leadId: params.leadId,
    keepPaths: nextVersions.map((v) => v.archivePath),
    supabase: db,
  }).catch(() => 0);

  await patchLeadBusinessDetails(
    params.leadId,
    cleanClientId,
    (current) => ({
      ...current,
      preview_retry_after: null,
      preview_deployment: nextDeployment,
      ...(nextPreviewArchive ? { preview_archive: nextPreviewArchive } : {}),
      preview_versions: nextVersions,
      preview_job: {
        ...asBusinessDetails(current.preview_job),
        heartbeat_at: nowIso,
        last_error: null,
        last_edit_error: null,
        retry_mode: null,
        skip_whatsapp_delivery: false,
        previous_ready_status: null,
      },
    }),
    { supabase: db }
  );

  const restoredQaScore =
    targetVersion.qaScore ??
    (typeof lead.previa_qa_score === "number" ? lead.previa_qa_score : null);

  const { error: updateLeadErr } = await db
    .from("leads_extraidos")
    .update({
      previa_status: "PREVIA_PRONTA",
      previa_qa_score: restoredQaScore,
      previa_error: null,
      link_previa: nextTrackedUrl,
      updated_at: nowIso,
    })
    .eq("id", params.leadId)
    .eq("client_id", cleanClientId);

  if (updateLeadErr) {
    return {
      ok: false,
      status: 500,
      error: "Versão restaurada, mas falhou ao atualizar registro do lead.",
    };
  }

  await appendPreviewHistory(
    params.leadId,
    cleanClientId,
    {
      attempt: Math.max(1, Number(lead.previa_tentativas || 1)),
      status: "ready",
      finishedAt: nowIso,
      qaScore: restoredQaScore,
      modelUsed: targetVersion.modelUsed ?? null,
      targetUrl: finalTargetUrl,
      trackedUrl: nextTrackedUrl,
      deploymentId: finalDeploymentId,
      archivePath: nextPreviewArchive?.path ?? targetVersion.archivePath,
      origin: "manual",
      mode: "rollback",
      qaSummary: `Rollback para versão ${targetVersion.label} (${targetVersion.versionId}).`,
    },
    { supabase: db }
  ).catch(() => null);

  await logAutonomousSiteEvent(
    { ...lead, link_previa: nextTrackedUrl, previa_status: "PREVIA_PRONTA" },
    `[Site IA] ↩️ Rollback concluído para "${targetVersion.label}" (${targetVersion.versionId}). Link preservado: ${nextTrackedUrl}`,
    "success",
    { versionId: targetVersion.versionId, targetUrl: finalTargetUrl, trackedUrl: nextTrackedUrl },
    db
  );

  return {
    ok: true,
    status: 200,
    leadId: params.leadId,
    versionId: targetVersion.versionId,
    targetUrl: finalTargetUrl,
    trackedUrl: nextTrackedUrl,
    qaScore: restoredQaScore,
    message: `Versão "${targetVersion.label}" restaurada com sucesso.`,
  };
}

/**
 * Remove uma prévia e seus artefatos externos (ZIP no Storage, deployment/projeto na Vercel,
 * link rastreado `preview_track:*`, entregas pendentes e backup local) de forma CRM-safe:
 * - Protege leads `fechado`, `cliente`, `reuniao_agendada` (ou `reuniao_agendada_em != null`) retornando 409 `PROTECTED_LEAD` sem `confirmProtected: true`.
 * - Apaga o registro em `leads_extraidos` SOMENTE para leads sintéticos (`@local` ou `origin === "manual"` sem telefone/WhatsApp real, salvo `deleteSyntheticLead === false`).
 * - Para leads reais do CRM/WhatsApp/Captador, preserva o lead e limpa apenas colunas `previa_*` + chaves `preview_*` em `business_details`.
 */
export async function deleteOrClearSitePreview(
  params: DeleteOrClearSitePreviewParams
): Promise<DeleteOrClearSitePreviewResult> {
  const emptyCleaned: DeleteOrClearSitePreviewCleanedExternal = {
    storageRemovedCount: 0,
    vercelTakenDown: false,
    trackingRemoved: false,
    scheduledDeliveriesCancelled: 0,
    localBackupRemoved: false,
  };

  const db = params.supabase ?? supabaseAdmin;
  const cleanClientId = typeof params.clientId === "string" ? params.clientId.trim() : "";
  const hasLeadId =
    params.leadId !== undefined && params.leadId !== null && String(params.leadId).trim().length > 0;

  if (!db || !cleanClientId || !hasLeadId) {
    return {
      ok: false,
      status: 400,
      deletedRow: false,
      cleanedExternal: emptyCleaned,
      code: "INVALID_PARAMS",
      error: "Parâmetros obrigatórios (clientId/leadId) ausentes para exclusão.",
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
      deletedRow: false,
      cleanedExternal: emptyCleaned,
      code: "NOT_FOUND",
      error: "Prévia não encontrada para este tenant.",
    };
  }

  if (isProtectedPreviewLeadRow(lead) && params.confirmProtected !== true) {
    return {
      ok: false,
      status: 409,
      deletedRow: false,
      cleanedExternal: emptyCleaned,
      code: "PROTECTED_LEAD",
      error:
        "Lead protegido (fechado, cliente ou com reunião agendada). Confirme explicitamente para remover a prévia.",
    };
  }

  const nowIso = new Date().toISOString();
  const bd = asBusinessDetails(lead.business_details);
  const previewJob = asBusinessDetails(bd.preview_job);
  const deployment = asBusinessDetails(bd.preview_deployment);
  const archive = asBusinessDetails(bd.preview_archive);

  // 1. Cancela antes qualquer runId ativo para abortar worker em voo
  await patchLeadBusinessDetails(
    params.leadId,
    cleanClientId,
    (current) => ({
      ...current,
      preview_retry_after: null,
      preview_job: {
        ...asBusinessDetails(current.preview_job),
        runId: null,
        cancelRequested: true,
        cancelledAt: nowIso,
        lease_until: null,
      },
    }),
    { supabase: db }
  ).catch(() => null);

  await db
    .from("leads_extraidos")
    .update({ previa_status: "PREVIA_CANCELADA" })
    .eq("id", params.leadId)
    .eq("client_id", cleanClientId);

  const cleanedExternal: DeleteOrClearSitePreviewCleanedExternal = { ...emptyCleaned };

  // 2. Remove ZIPs em site-previews-zips sob ${clientId}/lead-${leadId} + preview_archive.path
  try {
    const storagePaths = new Set<string>();
    const prefix = `${cleanClientId}/lead-${String(params.leadId)}`;
    const storageApi = (db as unknown as {
      storage?: {
        from?: (bucket: string) => {
          list?: (p: string) => Promise<{ data?: Array<{ name?: string }> | null }>;
          remove?: (paths: string[]) => Promise<unknown>;
        };
      };
    }).storage;

    if (storageApi && typeof storageApi.from === "function") {
      const bucketClient = storageApi.from(PREVIEW_ZIP_BUCKET);
      if (bucketClient && typeof bucketClient.list === "function") {
        const listed = await bucketClient.list(prefix).catch(() => null);
        if (Array.isArray(listed?.data)) {
          for (const item of listed.data) {
            const name = typeof item?.name === "string" ? item.name.trim() : "";
            if (!name || name === "versions" || name === "edit-refs") continue;
            const fullPath = `${prefix}/${name}`;
            if (isSafeTenantStoragePath(cleanClientId, fullPath)) {
              storagePaths.add(fullPath);
            }
          }
        }
        const listedVersions = await bucketClient.list(`${prefix}/versions`).catch(() => null);
        if (Array.isArray(listedVersions?.data)) {
          for (const item of listedVersions.data) {
            const name = typeof item?.name === "string" ? item.name.trim() : "";
            if (!name) continue;
            const fullPath = `${prefix}/versions/${name}`;
            if (isSafeTenantStoragePath(cleanClientId, fullPath)) {
              storagePaths.add(fullPath);
            }
          }
        }
        const listedEditRefs = await bucketClient.list(`${prefix}/edit-refs`).catch(() => null);
        if (Array.isArray(listedEditRefs?.data)) {
          for (const item of listedEditRefs.data) {
            const name = typeof item?.name === "string" ? item.name.trim() : "";
            if (!name) continue;
            const fullPath = `${prefix}/edit-refs/${name}`;
            if (isSafeTenantStoragePath(cleanClientId, fullPath)) {
              storagePaths.add(fullPath);
            }
          }
        }
      }

      const archivePath = typeof archive.path === "string" ? archive.path.trim() : "";
      if (archivePath && isSafeTenantStoragePath(cleanClientId, archivePath)) {
        storagePaths.add(archivePath);
      }

      if (storagePaths.size > 0 && bucketClient && typeof bucketClient.remove === "function") {
        const pathsArr = Array.from(storagePaths);
        await bucketClient.remove(pathsArr);
        cleanedExternal.storageRemovedCount = pathsArr.length;
      }
    }
  } catch {
    // best-effort
  }

  // 3. Executa takedown na Vercel se deploymentId/projectName existir
  try {
    const deploymentId =
      typeof deployment.deploymentId === "string" && deployment.deploymentId.trim()
        ? deployment.deploymentId.trim()
        : null;
    const projectName =
      typeof deployment.projectName === "string" && deployment.projectName.trim()
        ? deployment.projectName.trim()
        : null;
    if ((deploymentId || projectName) && !deployment.takedownAt) {
      const delRes = await deleteVercelDeploymentAndProject(deploymentId, projectName).catch(() => null);
      if (delRes && (delRes.success || delRes.deploymentDeleted || delRes.projectDeleted)) {
        cleanedExternal.vercelTakenDown = true;
      }
    }
  } catch {
    // best-effort
  }

  // 4. Remove app_settings preview_track:${token}
  const linkStr = typeof lead.link_previa === "string" ? lead.link_previa.trim() : "";
  const trackedUrlStr = typeof deployment.trackedUrl === "string" ? deployment.trackedUrl.trim() : "";
  const targetUrlStr = typeof deployment.targetUrl === "string" ? deployment.targetUrl.trim() : "";
  const tokenFromDeployment =
    typeof deployment.token === "string" && deployment.token.trim() ? deployment.token.trim() : null;
  const tokenFromLink =
    linkStr.match(/\/p\/([A-Za-z0-9_-]+)/)?.[1] ??
    trackedUrlStr.match(/\/p\/([A-Za-z0-9_-]+)/)?.[1] ??
    null;
  const token = tokenFromDeployment || tokenFromLink;

  if (token) {
    try {
      const trackKey = `${PREVIEW_TRACK_PREFIX}${token}`;
      const { data: trackRow } = await db
        .from("app_settings")
        .select("value")
        .eq("key", trackKey)
        .maybeSingle();
      const rawTrack = (Array.isArray(trackRow) ? trackRow[0] : trackRow) as { value?: unknown } | null;
      let ownsTrackRecord = false;
      if (rawTrack?.value && typeof rawTrack.value === "string") {
        try {
          const parsedTrack = JSON.parse(rawTrack.value) as { clientId?: unknown } | null;
          ownsTrackRecord =
            Boolean(parsedTrack && typeof parsedTrack === "object") &&
            String(parsedTrack?.clientId || "").trim() === cleanClientId;
        } catch {
          ownsTrackRecord = false;
        }
      }
      if (ownsTrackRecord) {
        const appSettingsTable = db.from("app_settings") as unknown as {
          delete?: () => { eq: (col: string, val: string) => Promise<{ error?: unknown }> };
        };
        if (typeof appSettingsTable.delete === "function") {
          const { error: delTrackErr } = await appSettingsTable.delete().eq("key", trackKey);
          if (!delTrackErr) {
            cleanedExternal.trackingRemoved = true;
          }
        }
      }
    } catch {
      // best-effort
    }
  }

  // 5. Cancela entregas pendentes em scheduled_preview_deliveries e fallback app_settings
  const rawRemoteJid = typeof lead.remoteJid === "string" ? lead.remoteJid.trim() : "";
  const resolvedJid = resolveLeadRemoteJid(lead);
  const candidateJids = new Set<string>([rawRemoteJid, resolvedJid || ""].filter(Boolean));
  const candidatePreviewUrls = new Set<string>([linkStr, trackedUrlStr, targetUrlStr].filter(Boolean));

  try {
    const { data: pendingRows, error: pendingErr } = await db
      .from("scheduled_preview_deliveries")
      .select("id, remote_jid, preview_url")
      .eq("client_id", cleanClientId)
      .eq("status", "pending");

    if (!pendingErr && Array.isArray(pendingRows) && pendingRows.length > 0) {
      const matchingIds = pendingRows
        .filter((row) => {
          const rec = asBusinessDetails(row);
          const rJid = typeof rec.remote_jid === "string" ? rec.remote_jid.trim() : "";
          const rUrl = typeof rec.preview_url === "string" ? rec.preview_url.trim() : "";
          return (rJid && candidateJids.has(rJid)) || (rUrl && candidatePreviewUrls.has(rUrl));
        })
        .map((row) => (row as { id?: unknown }).id)
        .filter((id): id is string | number => id !== undefined && id !== null);

      if (matchingIds.length > 0) {
        const { error: cancelDelErr } = await db
          .from("scheduled_preview_deliveries")
          .update({ status: "cancelled", updated_at: nowIso })
          .eq("client_id", cleanClientId)
          .in("id", matchingIds)
          .eq("status", "pending");
        if (!cancelDelErr) {
          cleanedExternal.scheduledDeliveriesCancelled += matchingIds.length;
        }
      }
    }
  } catch {
    // best-effort (tabela pode não existir ou estar em fallback)
  }

  try {
    const fallbackQueueKey = `scheduled_preview_deliveries_${cleanClientId}`;
    const { data: fbRow } = await db
      .from("app_settings")
      .select("value")
      .eq("key", fallbackQueueKey)
      .maybeSingle();
    const rawFb = (Array.isArray(fbRow) ? fbRow[0] : fbRow) as { value?: unknown } | null;
    if (rawFb?.value && typeof rawFb.value === "string") {
      const parsed: unknown = JSON.parse(rawFb.value);
      if (Array.isArray(parsed)) {
        let fbCancelled = 0;
        const nextQueue = parsed.map((item) => {
          if (!item || typeof item !== "object" || Array.isArray(item)) return item;
          const rec = item as Record<string, unknown>;
          if (rec.status !== "pending") return item;
          const rJid = typeof rec.remote_jid === "string" ? rec.remote_jid.trim() : "";
          const rUrl = typeof rec.preview_url === "string" ? rec.preview_url.trim() : "";
          const matches =
            (rJid && candidateJids.has(rJid)) || (rUrl && candidatePreviewUrls.has(rUrl));
          if (!matches) return item;
          fbCancelled += 1;
          return { ...rec, status: "cancelled", updated_at: nowIso };
        });
        if (fbCancelled > 0) {
          await db
            .from("app_settings")
            .upsert(
              {
                key: fallbackQueueKey,
                value: JSON.stringify(nextQueue),
                updated_at: nowIso,
              },
              { onConflict: "key" }
            );
          cleanedExternal.scheduledDeliveriesCancelled += fbCancelled;
        }
      }
    }
  } catch {
    // best-effort
  }

  // 6. Remove backup local em storage/previews/${leadId} com contenção estrita (best-effort)
  try {
    const previewsRoot = path.resolve(process.cwd(), "storage", "previews");
    const localBackupDir = path.resolve(previewsRoot, String(params.leadId));
    const relBackup = path.relative(previewsRoot, localBackupDir);
    const isSafeChild =
      relBackup !== "" && !relBackup.startsWith("..") && !path.isAbsolute(relBackup);
    if (isSafeChild) {
      const existed = await fs.stat(localBackupDir).then(() => true).catch(() => false);
      if (existed) {
        await fs.rm(localBackupDir, { recursive: true, force: true });
        cleanedExternal.localBackupRemoved = true;
      }
    }
  } catch {
    // best-effort
  }

  // 7. Regra CRM-safe: apaga linha SOMENTE para leads sintéticos (@local ou manual criado especificamente para prévia sem CRM/WhatsApp/IG)
  const leadHasRealWhatsApp = hasRealWhatsAppForLead({
    telefone: lead.telefone,
    remoteJid: rawRemoteJid,
  });
  const isInstagramLead = isInstagramJidSafe(rawRemoteJid);
  const hasAutomationOrigin = Boolean(lead.automation_id || bd._automationCapture);
  const isSyntheticLead =
    isSyntheticLocalJid(rawRemoteJid) ||
    (previewJob.origin === "manual" &&
      previewJob.createdForPreview !== false &&
      !hasAutomationOrigin &&
      !leadHasRealWhatsApp &&
      !isInstagramLead);
  const shouldDeleteRow = isSyntheticLead && params.deleteSyntheticLead !== false;

  if (shouldDeleteRow) {
    const { error: deleteErr } = await db
      .from("leads_extraidos")
      .delete()
      .eq("id", params.leadId)
      .eq("client_id", cleanClientId);

    if (deleteErr) {
      return {
        ok: false,
        status: 500,
        deletedRow: false,
        cleanedExternal,
        code: "DB_ERROR",
        error: "Não foi possível excluir o registro temporário da prévia.",
      };
    }

    return {
      ok: true,
      status: 200,
      deletedRow: true,
      cleanedExternal,
      message: "Prévia de teste e registro temporário excluídos com sucesso.",
    };
  }

  // Lead real de CRM/WhatsApp/Captador: PRESERVA o lead e limpa somente colunas `previa_*` e chaves `preview_*`
  const { data: freshLeadRow } = await db
    .from("leads_extraidos")
    .select("business_details")
    .eq("id", params.leadId)
    .eq("client_id", cleanClientId)
    .maybeSingle();
  const freshBd = asBusinessDetails(
    ((Array.isArray(freshLeadRow) ? freshLeadRow[0] : freshLeadRow) as { business_details?: unknown } | null)
      ?.business_details ?? bd
  );
  const cleanedBusinessDetails: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(freshBd)) {
    if (key.startsWith("preview_")) continue;
    cleanedBusinessDetails[key] = value;
  }

  const clearPayload: Record<string, unknown> = {
    previa_status: null,
    link_previa: null,
    previa_error: null,
    previa_tentativas: 0,
    previa_solicitada_em: null,
    previa_pronta_em: null,
    previa_ping_enviado_em: null,
    previa_link_enviado_em: null,
    previa_fup_3h_enviado_em: null,
    previa_fup_24h_enviado_em: null,
    previa_qa_score: null,
    previa_qa_report: null,
    previa_whatsapp_insights: null,
    business_details: cleanedBusinessDetails,
    updated_at: nowIso,
  };

  const { error: clearErr } = await db
    .from("leads_extraidos")
    .update(clearPayload)
    .eq("id", params.leadId)
    .eq("client_id", cleanClientId);

  if (clearErr) {
    return {
      ok: false,
      status: 500,
      deletedRow: false,
      cleanedExternal,
      code: "DB_ERROR",
      error: "Não foi possível limpar os dados da prévia no registro do lead.",
    };
  }

  return {
    ok: true,
    status: 200,
    deletedRow: false,
    cleanedExternal,
    message: "Prévia removida com sucesso. O lead foi preservado intacto no CRM.",
  };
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

  if (await isPhoneExcludedForTenant(cleanClientId, remoteJid)) {
    return {
      ok: false,
      status: 422,
      mode: fallbackMode,
      error: "Bloqueado na lista de exceções pessoais.",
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
