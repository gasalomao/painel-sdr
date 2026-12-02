import { NextRequest, NextResponse } from "next/server";
import { supabaseAdmin } from "@/lib/supabase_admin";
import { requireClientId } from "@/lib/tenant";
import { requireWarmupAdminAccess } from "@/lib/warmup/warmup-admin-guard";
import {
  ensureMmzapWorkerConfigured,
  getMmzapWorkerHealth,
  getMmzapWorkerPairingQr,
  getMmzapWorkerScreenshot,
  getMmzapWorkerSessionStatus,
  logoutMmzapWorkerSession,
  markMmzapWorkerSetupDone,
  openMmzapWorkerSetupWindow,
  sendMmzapWorkerInput,
  startMmzapWorkerPairing,
  startMmzapWorkerShift,
  uploadMmzapExtensionZip,
} from "@/lib/warmup/mmzap-browser-client";
import {
  evaluateMmzapMetaAwarePolicy,
  MMZAP_AUTO_DISABLE_MIN_STAGE,
  resolveAlignedMmzapProxyForInstance,
  stopMmzapSessionForChip,
  updateMmzapConfigFields,
} from "@/lib/warmup/mmzap-browser-orchestrator";
import {
  getEffectiveDailyTarget,
  getMmzapGovernorSettings,
  saveMmzapGovernorSettings,
} from "@/lib/warmup/warmup-config-service";
import {
  evaluateMmzapShiftGovernor,
  invalidateExternalShieldCache,
  loadMmzapShieldRuntimeState,
  resetMmzapShieldConsecutiveStreak,
} from "@/lib/warmup/warmup-external-shield";
import { loadMetaChipState } from "@/lib/warmup/meta-trust-engine";
import {
  canonicalBrazilPhoneKey,
  clearPhonePostBanRehab,
  readPhoneMemoryMap,
  type WarmupPhoneMemoryEntry,
} from "@/lib/warmup/warmup-phone-memory";
import {
  getBrazilHour,
  logWarmupAction,
  releaseQuarantineManually,
} from "@/lib/warmup/warmup-engine";
import type {
  MmzapBrowserStatus,
  MmzapGovernorSettings,
  WarmupConfig,
  WarmupPurpose,
  WarmupStage,
} from "@/lib/warmup/warmup-types";

export const dynamic = "force-dynamic";

const QR_REQUIRED_ERROR_MSG =
  "Sessão do WhatsApp Web no MMZap foi deslogada. Escaneie o QR Code novamente para reconectar.";

interface WarmupRowSnapshot {
  stage?: number;
  enabled?: boolean;
  days_active?: number;
  daily_target?: number;
  purpose?: WarmupPurpose;
  phone_number?: string | null;
  sent_today?: number;
  received_today?: number;
  health_score?: number;
  is_quarantined?: boolean;
  quarantine_reason?: string | null;
  career_mode?: string | null;
  rehab_until?: string | null;
  cold_outreach_locked_until?: string | null;
  meta_fsm_state?: WarmupConfig["meta_fsm_state"] | null;
  cohort?: WarmupConfig["cohort"] | null;
  permanently_banned?: boolean | null;
  banned_reason?: string | null;
  allowed_start_hour?: number;
  allowed_end_hour?: number;
  external_warmup_mode?: string;
  external_mmzap_sent_today?: number;
  external_warmup_inbound_today?: number;
  mmzap_shifts_today?: number;
  mmzap_browser_status?: string;
  mmzap_browser_enabled?: boolean;
  mmzap_last_error?: string | null;
  mmzap_max_sends_override?: number | null;
  mmzap_shift_started_at?: string | null;
  mmzap_last_shift_ended_at?: string | null;
}

async function readInstanceWarmupRow(
  clientId: string,
  instanceName: string
): Promise<WarmupRowSnapshot | null> {
  try {
    const fullCols =
      "stage, enabled, days_active, daily_target, purpose, phone_number, sent_today, received_today, health_score, is_quarantined, quarantine_reason, career_mode, rehab_until, cold_outreach_locked_until, meta_fsm_state, cohort, permanently_banned, banned_reason, allowed_start_hour, allowed_end_hour, external_warmup_mode, external_mmzap_sent_today, external_warmup_inbound_today, mmzap_shifts_today, mmzap_browser_status, mmzap_browser_enabled, mmzap_last_error, mmzap_max_sends_override, mmzap_shift_started_at, mmzap_last_shift_ended_at";
    const { data, error } = await supabaseAdmin
      .from("whatsapp_warmup_configs")
      .select(fullCols)
      .eq("client_id", clientId)
      .eq("instance_name", instanceName)
      .maybeSingle();

    if (error) {
      const fallbackRes = await supabaseAdmin
        .from("whatsapp_warmup_configs")
        .select(
          "stage, enabled, days_active, daily_target, phone_number, sent_today, received_today, health_score, is_quarantined, quarantine_reason, allowed_start_hour, allowed_end_hour, external_warmup_mode, mmzap_shifts_today, mmzap_browser_status, mmzap_last_error"
        )
        .eq("client_id", clientId)
        .eq("instance_name", instanceName)
        .maybeSingle();
      return (fallbackRes.data as WarmupRowSnapshot | null) ?? null;
    }

    return (data as WarmupRowSnapshot | null) ?? null;
  } catch {
    return null;
  }
}

async function hasBan403MarkerForInstance(
  clientId: string,
  instanceName: string,
  row: WarmupRowSnapshot | null
): Promise<string | null> {
  const banRx = /\b403\b|forbidden|banid|banned|d4_retired_banned|permanently.?banned/i;
  if (row?.quarantine_reason && banRx.test(String(row.quarantine_reason))) {
    return String(row.quarantine_reason);
  }
  if (row?.mmzap_last_error && banRx.test(String(row.mmzap_last_error))) {
    return String(row.mmzap_last_error);
  }

  try {
    const { data: conn } = await supabaseAdmin
      .from("channel_connections")
      .select("status, provider_config")
      .eq("client_id", clientId)
      .eq("instance_name", instanceName)
      .maybeSingle();
    const typedConn = conn as { status?: string | null; provider_config?: Record<string, unknown> | null } | null;
    if (typedConn?.status && banRx.test(String(typedConn.status))) {
      return `status da conexão: ${typedConn.status}`;
    }
    const cfg = typedConn?.provider_config || {};
    const discCode = cfg.disconnection_reason_code ?? cfg.last_disconnect_code ?? cfg.disconnect_reason;
    if (String(discCode || "") === "403" || (typeof discCode === "string" && banRx.test(discCode))) {
      return `código de desconexão ${String(discCode)}`;
    }
  } catch {
    /* ignore */
  }

  // Checa também estado Meta-Aware persistido em app_settings (`meta_warmup_state:<clientId>`)
  try {
    const { data: metaRow } = await supabaseAdmin
      .from("app_settings")
      .select("value")
      .eq("key", `meta_warmup_state:${clientId}`)
      .maybeSingle();
    const raw = (metaRow as { value?: string | null } | null)?.value;
    if (typeof raw === "string" && raw.trim().startsWith("{")) {
      const parsed = JSON.parse(raw) as Record<string, { fsmState?: string; state?: string; bannedAt?: string | null }>;
      const chipState = parsed?.[instanceName];
      const fsm = String(chipState?.fsmState || chipState?.state || "");
      if (fsm === "D4_RETIRED_BANNED" || Boolean(chipState?.bannedAt)) {
        return "estado Meta-Aware D4_RETIRED_BANNED (403)";
      }
    }
  } catch {
    /* ignore */
  }

  return null;
}

async function findActiveCampaignConflictForChip(
  clientId: string,
  instanceName: string,
  row: WarmupRowSnapshot | null
): Promise<string | null> {
  const targetLower = instanceName.trim().toLowerCase();
  const stage = Number(row?.stage || 1);
  const daysActive = Number(row?.days_active || 1);
  const eligibleForAutoPool =
    stage >= 2 && daysActive >= 7 && row?.career_mode !== "rehab" && !row?.is_quarantined;

  const matchesCampaignRow = (c: {
    name?: string | null;
    instance_name?: string | null;
    instance_names?: unknown;
  }): boolean => {
    const inst = String(c.instance_name || "").trim().toLowerCase();
    if (inst === targetLower) return true;
    if (inst === "__auto_pool__" && eligibleForAutoPool) return true;
    if (Array.isArray(c.instance_names)) {
      for (const item of c.instance_names) {
        const clean = String(item || "").trim().toLowerCase();
        if (clean === targetLower || (clean === "__auto_pool__" && eligibleForAutoPool)) {
          return true;
        }
      }
    }
    return false;
  };

  try {
    const { data: coldCampaigns } = await supabaseAdmin
      .from("campaigns")
      .select("id, name, instance_name, instance_names")
      .eq("client_id", clientId)
      .in("status", ["running", "active"]);
    for (const c of (coldCampaigns || []) as Array<{
      name?: string | null;
      instance_name?: string | null;
      instance_names?: unknown;
    }>) {
      if (matchesCampaignRow(c)) {
        return `campanha de disparo frio ativa${c.name ? ` ("${c.name}")` : ""}`;
      }
    }
  } catch {
    /* ignore */
  }

  try {
    const { data: fuCampaigns } = await supabaseAdmin
      .from("followup_campaigns")
      .select("id, name, instance_name")
      .eq("client_id", clientId)
      .in("status", ["running", "active"]);
    for (const c of (fuCampaigns || []) as Array<{
      name?: string | null;
      instance_name?: string | null;
    }>) {
      if (matchesCampaignRow(c)) {
        return `campanha de follow-up ativa${c.name ? ` ("${c.name}")` : ""}`;
      }
    }
  } catch {
    /* ignore */
  }

  return null;
}

function getMaxShiftsAllowedForStage(stage: number, governor: MmzapGovernorSettings): number {
  if (stage <= 1) return governor.max_shifts_stage1;
  if (stage === 2) return governor.max_shifts_stage2;
  return governor.max_shifts_stage3;
}

function describeGovernorBlockReason(reason?: string): string {
  switch (reason) {
    case "auto_disabled_stage":
      return "Política Meta-Aware desabilita automaticamente o MMZap em estágios avançados (Fase 3+).";
    case "outside_window":
      return "Fora do horário operacional permitido para turnos do MMZap.";
    case "daily_budget_reached":
      return "Orçamento diário total de envios deste chip já foi atingido hoje.";
    case "inbound_target_reached":
      return "Meta diária de mensagens recebidas via MMZap já foi atingida hoje.";
    case "max_sends_reached":
      return "Teto diário de envios pelo MMZap para o estágio atual já foi atingido.";
    case "unanswered_brake":
      return "Freio de segurança acionado: 2 ou mais envios consecutivos do MMZap ficaram sem resposta.";
    case "mmzap_share_cap_reached":
      return "Teto anti-contágio GNN atingido: máximo de 20% das interações diárias podem vir do MMZap.";
    default:
      return "Turno bloqueado pelo governador de segurança do MMZap.";
  }
}

async function ensureReceiveOnlyIfOff(
  clientId: string,
  instanceName: string,
  currentMode?: string
): Promise<boolean> {
  if (currentMode && currentMode !== "off") {
    return false;
  }
  await supabaseAdmin
    .from("whatsapp_warmup_configs")
    .update({ external_warmup_mode: "receive_only", updated_at: new Date().toISOString() })
    .eq("client_id", clientId)
    .eq("instance_name", instanceName);
  invalidateExternalShieldCache(clientId, instanceName);
  return true;
}

export async function GET(req: NextRequest) {
  const auth = await requireClientId(req);
  if (!auth.ok) return auth.response;
  const denied = requireWarmupAdminAccess(auth);
  if (denied) return denied;
  const clientId = auth.clientId;

  const { searchParams } = new URL(req.url);
  const action = searchParams.get("action") || "status";
  const instanceName = searchParams.get("instance") || "";

  if (action === "qr") {
    if (!instanceName) {
      return NextResponse.json(
        { success: false, error: "Parâmetro 'instance' obrigatório." },
        { status: 400 }
      );
    }
    const res = await getMmzapWorkerPairingQr(instanceName);
    if (!res.ok || !res.data) {
      return NextResponse.json(
        { success: false, error: res.error || "Falha ao consultar QR Code." },
        { status: res.statusCode || 502 }
      );
    }

    const nextStatus = res.data.status as MmzapBrowserStatus;
    const nowIso = new Date().toISOString();

    if (nextStatus === "running") {
      const row = await readInstanceWarmupRow(clientId, instanceName);
      const fields: Record<string, unknown> = {
        mmzap_browser_status: "running",
        mmzap_browser_enabled: true,
        mmzap_shift_started_at: nowIso,
        mmzap_last_error: null,
        updated_at: nowIso,
      };
      if (res.data.proxyIp) {
        fields.mmzap_proxy_endpoint = res.data.proxyIp;
      }
      if (!row?.external_warmup_mode || row.external_warmup_mode === "off") {
        fields.external_warmup_mode = "receive_only";
      }
      if (row?.mmzap_browser_status !== "running") {
        fields.mmzap_shifts_today = Number(row?.mmzap_shifts_today || 0) + 1;
      }
      await updateMmzapConfigFields(clientId, instanceName, fields);
    } else if (nextStatus === "idle" || nextStatus === "needs_extension_setup") {
      const row = await readInstanceWarmupRow(clientId, instanceName);
      const fields: Record<string, unknown> = {
        mmzap_browser_status: nextStatus,
        mmzap_browser_enabled: true,
        mmzap_last_error: null,
        updated_at: nowIso,
      };
      if (!row?.external_warmup_mode || row.external_warmup_mode === "off") {
        fields.external_warmup_mode = "receive_only";
      }
      await updateMmzapConfigFields(clientId, instanceName, fields);
    } else if (nextStatus === "qr_pending" && res.data.sessionLoggedOut) {
      await updateMmzapConfigFields(clientId, instanceName, {
        mmzap_browser_status: "qr_pending",
        mmzap_last_error: res.data.lastError || "qr_required",
        mmzap_shift_started_at: null,
        updated_at: nowIso,
      });
    }

    return NextResponse.json({ success: true, data: res.data });
  }

  if (action === "session_status") {
    if (!instanceName) {
      return NextResponse.json(
        { success: false, error: "Parâmetro 'instance' obrigatório." },
        { status: 400 }
      );
    }
    const res = await getMmzapWorkerSessionStatus(instanceName);
    if (!res.ok || !res.data) {
      return NextResponse.json(
        { success: false, error: res.error || "Falha ao consultar status da sessão MMZap." },
        { status: res.statusCode || 502 }
      );
    }
    return NextResponse.json({ success: true, data: res.data });
  }

  if (action === "screenshot") {
    if (!instanceName) {
      return NextResponse.json(
        { success: false, error: "Parâmetro 'instance' obrigatório." },
        { status: 400 }
      );
    }
    const res = await getMmzapWorkerScreenshot(instanceName);
    if (!res.ok || !res.data) {
      return NextResponse.json(
        { success: false, error: res.error || "Falha ao capturar tela do worker." },
        { status: res.statusCode || 502 }
      );
    }
    return NextResponse.json({ success: true, data: res.data });
  }

  const [configured, worker, governor] = await Promise.all([
    ensureMmzapWorkerConfigured(),
    getMmzapWorkerHealth(),
    getMmzapGovernorSettings(clientId),
  ]);

  return NextResponse.json({
    success: true,
    data: {
      configured,
      worker,
      governor,
    },
  });
}

export async function POST(req: NextRequest) {
  const auth = await requireClientId(req);
  if (!auth.ok) return auth.response;
  const denied = requireWarmupAdminAccess(auth);
  if (denied) return denied;
  const clientId = auth.clientId;

  const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
  const action = String(body.action || "").trim();
  const instanceName = String(body.instance_name || "").trim();

  if (action === "save_governor") {
    const patch = (body.governor && typeof body.governor === "object"
      ? body.governor
      : body) as Record<string, unknown>;
    const governor = await saveMmzapGovernorSettings(clientId, patch);
    return NextResponse.json({ success: true, governor });
  }

  if (action === "upload_extension") {
    const zipBase64 = String(body.zipBase64 || "").trim();
    if (!zipBase64) {
      return NextResponse.json(
        { success: false, error: "Arquivo .zip da extensão obrigatório." },
        { status: 400 }
      );
    }
    const cleanB64 = zipBase64.replace(/^data:[^;]+;base64,/, "").trim();
    if (cleanB64.length > 28 * 1024 * 1024) {
      return NextResponse.json(
        { success: false, error: "Arquivo .zip excede o tamanho máximo permitido (20MB)." },
        { status: 413 }
      );
    }
    const zipBuf = Buffer.from(cleanB64, "base64");
    if (zipBuf.length < 22 || zipBuf.length > 20 * 1024 * 1024 || zipBuf[0] !== 0x50 || zipBuf[1] !== 0x4b) {
      return NextResponse.json(
        { success: false, error: "Arquivo inválido: envie um pacote .zip válido (cabeçalho PK)." },
        { status: 400 }
      );
    }
    const res = await uploadMmzapExtensionZip(zipBase64);
    if (!res.ok) {
      return NextResponse.json(
        { success: false, error: res.error || "Falha ao instalar extensão no worker." },
        { status: res.statusCode || 502 }
      );
    }
    return NextResponse.json({ success: true, data: res.data });
  }

  if (!instanceName) {
    return NextResponse.json(
      { success: false, error: "Campo 'instance_name' obrigatório." },
      { status: 400 }
    );
  }

  if (action === "pair") {
    const [governor, row, proxyAlignment] = await Promise.all([
      getMmzapGovernorSettings(clientId),
      readInstanceWarmupRow(clientId, instanceName),
      resolveAlignedMmzapProxyForInstance(clientId, instanceName),
    ]);
    const campaignConflict = await findActiveCampaignConflictForChip(clientId, instanceName, row);
    if (campaignConflict) {
      return NextResponse.json(
        {
          success: false,
          code: "active_campaign_conflict",
          error: `Pareamento MMZap bloqueado: existe ${campaignConflict} utilizando este chip. Pause a campanha antes de parear no MMZap.`,
        },
        { status: 409 }
      );
    }
    if (!proxyAlignment.ok) {
      return NextResponse.json(
        {
          success: false,
          code: "proxy_mismatch",
          error:
            proxyAlignment.reason ||
            "Pareamento MMZap bloqueado: proxy divergente da instância na Evolution API.",
        },
        { status: 409 }
      );
    }
    const proxy = proxyAlignment.proxy;
    const shouldResetProfile = Boolean(
      body.resetProfile === true ||
        row?.mmzap_browser_status === "error" ||
        row?.mmzap_browser_status === "qr_pending" ||
        row?.mmzap_last_error === "qr_required"
    );
    const res = await startMmzapWorkerPairing({
      instanceName,
      clientId,
      proxy,
      shiftDurationMinutes: governor.shift_duration_minutes,
      resetProfile: shouldResetProfile,
      slowMode: true,
    });
    if (!res.ok) {
      return NextResponse.json(
        { success: false, error: res.error || "Falha ao abrir pareamento no worker." },
        { status: res.statusCode || 502 }
      );
    }
    const status = (res.data?.status || "qr_pending") as MmzapBrowserStatus;
    const nowIso = new Date().toISOString();
    const fields: Record<string, unknown> = {
      mmzap_browser_status: status,
      mmzap_browser_enabled: true,
      mmzap_proxy_endpoint: proxy?.sourceHost || res.data?.proxyIp || null,
      mmzap_last_error: null,
      updated_at: nowIso,
    };
    if (!row?.external_warmup_mode || row.external_warmup_mode === "off") {
      fields.external_warmup_mode = "receive_only";
    }
    if (status === "running") {
      fields.mmzap_shift_started_at = nowIso;
      if (row?.mmzap_browser_status !== "running") {
        fields.mmzap_shifts_today = Number(row?.mmzap_shifts_today || 0) + 1;
      }
    }
    await updateMmzapConfigFields(clientId, instanceName, fields);
    return NextResponse.json({ success: true, data: res.data });
  }

  if (action === "setup") {
    const proxyAlignment = await resolveAlignedMmzapProxyForInstance(clientId, instanceName);
    if (!proxyAlignment.ok) {
      return NextResponse.json(
        {
          success: false,
          code: "proxy_mismatch",
          error:
            proxyAlignment.reason ||
            "Janela de configuração bloqueada: proxy divergente da Evolution API.",
        },
        { status: 409 }
      );
    }
    const proxy = proxyAlignment.proxy;
    const setupUrl = typeof body.setupUrl === "string" ? body.setupUrl : undefined;
    const res = await openMmzapWorkerSetupWindow({
      instanceName,
      clientId,
      proxy,
      setupUrl,
    });
    if (!res.ok) {
      return NextResponse.json(
        { success: false, error: res.error || "Falha ao abrir janela de configuração." },
        { status: res.statusCode || 502 }
      );
    }
    return NextResponse.json({ success: true, data: res.data });
  }

  if (action === "setup_input") {
    const input = (body.input || {}) as {
      type: "click" | "text" | "key" | "goto";
      x?: number;
      y?: number;
      text?: string;
      key?: string;
      url?: string;
    };
    const res = await sendMmzapWorkerInput(instanceName, input);
    if (!res.ok) {
      return NextResponse.json(
        { success: false, error: res.error || "Falha ao enviar entrada ao worker." },
        { status: res.statusCode || 502 }
      );
    }
    return NextResponse.json({ success: true, data: res.data });
  }

  if (action === "setup_complete") {
    const res = await markMmzapWorkerSetupDone(instanceName);
    if (!res.ok) {
      return NextResponse.json(
        { success: false, error: res.error || "Falha ao concluir configuração." },
        { status: res.statusCode || 502 }
      );
    }
    await updateMmzapConfigFields(clientId, instanceName, {
      mmzap_browser_status: "idle",
      mmzap_last_error: null,
      updated_at: new Date().toISOString(),
    });
    return NextResponse.json({ success: true, data: res.data });
  }

  if (action === "start_shift") {
    const nowMs = Date.now();
    const [governor, row] = await Promise.all([
      getMmzapGovernorSettings(clientId),
      readInstanceWarmupRow(clientId, instanceName),
    ]);

    if (!row) {
      return NextResponse.json(
        {
          success: false,
          code: "instance_not_found",
          error: "Instância não encontrada na configuração do aquecedor desta conta.",
        },
        { status: 404 }
      );
    }

    // (a) Validação de saúde: proibido iniciar se chip estiver em quarentena, rehab ou banido (403)
    const banReason = await hasBan403MarkerForInstance(clientId, instanceName, row);
    if (banReason) {
      return NextResponse.json(
        {
          success: false,
          code: "chip_banned_403",
          error: `Turno MMZap bloqueado: este chip possui registro de banimento 403 (${banReason}) e não pode operar no MMZap.`,
        },
        { status: 409 }
      );
    }
    if (row.is_quarantined === true) {
      return NextResponse.json(
        {
          success: false,
          code: "chip_quarantined",
          error: `Turno MMZap bloqueado: este chip está em quarentena preventiva${row.quarantine_reason ? ` (${row.quarantine_reason})` : ""}. Libere ou aguarde a recuperação antes de abrir turno.`,
        },
        { status: 409 }
      );
    }
    if (row.career_mode === "rehab") {
      return NextResponse.json(
        {
          success: false,
          code: "chip_in_rehab",
          error: "Turno MMZap bloqueado: este chip está em modo de reabilitação pós-incidente (rehab).",
        },
        { status: 409 }
      );
    }

    const metaState = await loadMetaChipState(clientId, instanceName, {
      config: row as Partial<WarmupConfig>,
      nowMs,
    });
    if (
      metaState.permanentlyBanned ||
      metaState.fsmState === "D4_RETIRED_BANNED" ||
      metaState.fsmState === "D3_QUARANTINED" ||
      metaState.fsmState === "D2_REHAB"
    ) {
      return NextResponse.json(
        {
          success: false,
          code: `meta_${metaState.fsmState.toLowerCase()}`,
          error: `Turno MMZap bloqueado: estado Meta-Aware atual do chip é ${metaState.fsmState}${metaState.defenseReason ? ` (${metaState.defenseReason})` : ""}.`,
        },
        { status: 409 }
      );
    }

    // (b) Exclusão mútua estrita: nenhuma campanha fria ou follow-up ativa usando este chip
    const campaignConflict = await findActiveCampaignConflictForChip(clientId, instanceName, row);
    if (campaignConflict) {
      return NextResponse.json(
        {
          success: false,
          code: "active_campaign_conflict",
          error: `Turno MMZap bloqueado: existe ${campaignConflict} utilizando este chip. Pause a campanha antes de iniciar o MMZap para evitar dupla sessão simultânea.`,
        },
        { status: 409 }
      );
    }

    // (c) Janela operacional (horário BRT do governador e do chip)
    const currentHour = getBrazilHour(new Date(nowMs));
    const effectiveStartHour = Math.max(
      governor.allowed_start_hour,
      Number(row.allowed_start_hour ?? governor.allowed_start_hour)
    );
    const effectiveEndHour = Math.min(
      governor.allowed_end_hour,
      Number(row.allowed_end_hour ?? governor.allowed_end_hour)
    );
    if (currentHour < effectiveStartHour || currentHour >= effectiveEndHour) {
      return NextResponse.json(
        {
          success: false,
          code: "outside_operating_hours",
          error: `Turno MMZap bloqueado: fora do horário operacional permitido (${effectiveStartHour}h às ${effectiveEndHour}h BRT; horário atual: ${currentHour}h BRT).`,
        },
        { status: 409 }
      );
    }

    // (d) Estágio, teto diário/turno, cota <= 20% anti-contágio GNN e freio de não-respondidas
    const stage = Math.max(1, Math.min(4, Number(row.stage || 1))) as WarmupStage;
    const effectiveAutoDisableStage = Math.min(
      MMZAP_AUTO_DISABLE_MIN_STAGE,
      Math.max(1, Number(governor.auto_disable_stage || MMZAP_AUTO_DISABLE_MIN_STAGE))
    );
    if (
      stage >= effectiveAutoDisableStage &&
      (row.mmzap_max_sends_override === null || row.mmzap_max_sends_override === undefined)
    ) {
      return NextResponse.json(
        {
          success: false,
          code: "stage_not_allowed",
          error: `Turno MMZap bloqueado: a política Meta-Aware permite MMZap apenas nos estágios iniciais (Fases 1 e 2). Este chip já está na Fase ${stage}.`,
        },
        { status: 409 }
      );
    }

    const maxShifts = getMaxShiftsAllowedForStage(stage, governor);
    const shiftsToday = Number(row.mmzap_shifts_today || 0);
    if (row.mmzap_browser_status !== "running" && shiftsToday >= maxShifts) {
      return NextResponse.json(
        {
          success: false,
          code: "max_shifts_reached",
          error: `Turno MMZap bloqueado: limite diário de turnos atingido (${shiftsToday}/${maxShifts} turnos hoje para Fase ${stage}).`,
        },
        { status: 409 }
      );
    }

    const shieldRuntime = await loadMmzapShieldRuntimeState(clientId, instanceName, nowMs);
    const effectiveMmzapSentToday = Math.max(
      Number(row.external_mmzap_sent_today || 0),
      shieldRuntime.mmzapSentToday || 0
    );
    const effectiveMmzapInboundToday = Math.max(
      Number(row.external_warmup_inbound_today || 0),
      shieldRuntime.mmzapInboundToday || 0
    );

    const metaPolicy = evaluateMmzapMetaAwarePolicy(
      {
        stage,
        daily_target: Number(row.daily_target || 20),
        purpose: row.purpose,
        sent_today: Number(row.sent_today || 0),
        received_today: Number(row.received_today || 0),
        external_mmzap_sent_today: effectiveMmzapSentToday,
        external_warmup_inbound_today: effectiveMmzapInboundToday,
        mmzap_max_sends_override: row.mmzap_max_sends_override ?? null,
      },
      governor
    );
    if (!metaPolicy.allowed) {
      return NextResponse.json(
        {
          success: false,
          code: metaPolicy.reason || "mmzap_policy_blocked",
          error: `Turno MMZap bloqueado: ${describeGovernorBlockReason(metaPolicy.reason)} (${metaPolicy.mmzapInteractions}/${metaPolicy.maxAllowedMmzapInteractions} interações MMZap permitidas hoje).`,
        },
        { status: 409 }
      );
    }

    const govDecision = evaluateMmzapShiftGovernor({
      stage,
      mmzapSentToday: effectiveMmzapSentToday,
      mmzapInboundToday: effectiveMmzapInboundToday,
      internalSentToday: Number(row.sent_today || 0),
      receivedToday: Number(row.received_today || 0),
      dailyTarget: getEffectiveDailyTarget({
        stage,
        daily_target: Number(row.daily_target || 20),
        purpose: row.purpose,
      } as WarmupConfig),
      mmzapMaxSendsOverride: row.mmzap_max_sends_override ?? null,
      mmzapShiftStartedAt: null,
      mmzapBrowserStatus: row.mmzap_browser_status || "idle",
      consecutiveUnansweredSends:
        row.mmzap_browser_status === "paused_safety" ? shieldRuntime.consecutiveUnansweredSends : 0,
      governorSettings: governor,
      nowMs,
    });
    if (govDecision.shouldStop) {
      return NextResponse.json(
        {
          success: false,
          code: govDecision.reason || "governor_blocked",
          error: `Turno MMZap bloqueado: ${describeGovernorBlockReason(govDecision.reason)}`,
        },
        { status: 409 }
      );
    }

    // (e) Consistência de proxy entre Chromium MMZap e Evolution API
    const proxyAlignment = await resolveAlignedMmzapProxyForInstance(clientId, instanceName);
    if (!proxyAlignment.ok) {
      return NextResponse.json(
        {
          success: false,
          code: "proxy_mismatch",
          error:
            proxyAlignment.reason ||
            "Turno MMZap bloqueado: proxy divergente entre Chromium MMZap e Evolution API.",
        },
        { status: 409 }
      );
    }
    const proxy = proxyAlignment.proxy;

    // Garante Escudo Receive-Only ativo antes de abrir turno MMZap
    await ensureReceiveOnlyIfOff(clientId, instanceName, row.external_warmup_mode);

    // Reseta limpo estados travados de erro anterior ao iniciar turno válido
    if (row.mmzap_browser_status === "error") {
      await updateMmzapConfigFields(clientId, instanceName, {
        mmzap_browser_status: "idle",
        mmzap_last_error: null,
        updated_at: new Date().toISOString(),
      });
    }

    const res = await startMmzapWorkerShift({
      instanceName,
      clientId,
      proxy,
      shiftDurationMinutes: governor.shift_duration_minutes,
      slowMode: true,
    });

    const isQrRequired = Boolean(
      res.data?.sessionLoggedOut ||
        res.data?.lastError === "qr_required" ||
        res.data?.status === "qr_pending" ||
        (!res.ok && !res.data?.needsExtensionSetup && res.statusCode === 409) ||
        (!res.ok && /qr_required|qr code|desconectada/i.test(String(res.error || "")))
    );

    if (!res.ok || isQrRequired) {
      const nowIso = new Date().toISOString();

      if (res.data?.needsExtensionSetup) {
        await updateMmzapConfigFields(clientId, instanceName, {
          mmzap_browser_status: "needs_extension_setup",
          mmzap_last_error: "needs_extension_setup",
          updated_at: nowIso,
        });
        return NextResponse.json(
          {
            success: false,
            code: "needs_extension_setup",
            error:
              res.error ||
              "Configure a extensão MMZap pela 1ª vez antes de iniciar o turno.",
            data: res.data,
          },
          { status: 409 }
        );
      }

      if (isQrRequired) {
        await updateMmzapConfigFields(clientId, instanceName, {
          mmzap_browser_status: "qr_pending",
          mmzap_last_error: "qr_required",
          mmzap_shift_started_at: null,
          updated_at: nowIso,
        });
        return NextResponse.json(
          {
            success: false,
            code: "qr_required",
            error: res.error || QR_REQUIRED_ERROR_MSG,
            data: {
              ...(res.data || {}),
              instanceName,
              status: "qr_pending",
              sessionLoggedOut: true,
              lastError: "qr_required",
            },
          },
          { status: 409 }
        );
      }

      if (res.statusCode === 429) {
        return NextResponse.json(
          {
            success: false,
            code: "max_concurrent_browsers",
            error:
              res.error ||
              "Limite de browsers simultâneos na VPS atingido. Aguarde um turno encerrar.",
            data: res.data,
          },
          { status: 429 }
        );
      }

      await updateMmzapConfigFields(clientId, instanceName, {
        mmzap_browser_status: "error",
        mmzap_last_error: res.error || "worker_start_error",
        updated_at: nowIso,
      });
      return NextResponse.json(
        {
          success: false,
          error: res.error || "Falha ao iniciar turno MMZap.",
          data: res.data,
        },
        { status: res.statusCode || 502 }
      );
    }

    const nowIso = new Date().toISOString();
    const nextShifts =
      row?.mmzap_browser_status === "running"
        ? Number(row?.mmzap_shifts_today || 0)
        : Number(row?.mmzap_shifts_today || 0) + 1;

    await resetMmzapShieldConsecutiveStreak(clientId, instanceName, nowMs).catch(() => {});

    await updateMmzapConfigFields(clientId, instanceName, {
      mmzap_browser_status: "running",
      mmzap_browser_enabled: true,
      mmzap_shift_started_at: nowIso,
      mmzap_shifts_today: nextShifts,
      mmzap_last_error: null,
      mmzap_proxy_endpoint: proxy?.sourceHost || res.data?.proxyIp || null,
      updated_at: nowIso,
    });

    return NextResponse.json({ success: true, data: res.data });
  }

  if (action === "stop_shift") {
    const stopped = await stopMmzapSessionForChip(clientId, instanceName, "manual_stop");
    return NextResponse.json({ success: true, data: stopped });
  }

  if (action === "toggle_enabled") {
    const enabled = Boolean(body.enabled);
    const row = await readInstanceWarmupRow(clientId, instanceName);
    const nowIso = new Date().toISOString();
    const fields: Record<string, unknown> = {
      mmzap_browser_enabled: enabled,
      updated_at: nowIso,
    };
    if (body.mmzap_max_sends_override !== undefined) {
      fields.mmzap_max_sends_override =
        body.mmzap_max_sends_override === null || body.mmzap_max_sends_override === ""
          ? null
          : Math.max(0, Math.min(100, Math.round(Number(body.mmzap_max_sends_override))));
    }
    if (enabled && (!row?.external_warmup_mode || row.external_warmup_mode === "off")) {
      fields.external_warmup_mode = "receive_only";
    }
    await updateMmzapConfigFields(clientId, instanceName, fields);
    return NextResponse.json({ success: true, enabled });
  }

  if (action === "logout" || action === "reset_profile") {
    const ownedRow = await readInstanceWarmupRow(clientId, instanceName);
    if (!ownedRow) {
      return NextResponse.json(
        { success: false, error: "Instância não encontrada para esta conta." },
        { status: 404 }
      );
    }

    const workerRes = await logoutMmzapWorkerSession(instanceName).catch(() => null);
    const nowIso = new Date().toISOString();

    await updateMmzapConfigFields(clientId, instanceName, {
      mmzap_browser_status: "unpaired",
      mmzap_browser_enabled: false,
      mmzap_shift_started_at: null,
      mmzap_last_error: null,
      mmzap_proxy_endpoint: null,
      updated_at: nowIso,
    });

    invalidateExternalShieldCache(clientId, instanceName);

    await logWarmupAction({
      client_id: clientId,
      sender_instance: instanceName,
      receiver_instance: "mmzap_browser",
      message_text: "🚪 Sessão MMZap desconectada e perfil apagado automaticamente",
      action_type: "system",
      details: {
        action,
        logged_out_from_whatsapp: Boolean(workerRes?.data?.loggedOutFromWhatsApp),
        profile_wiped: Boolean(workerRes?.data?.profileWiped),
        used_fallback_delete: Boolean(workerRes?.data?.usedFallbackDelete),
      },
    }).catch(() => {});

    return NextResponse.json({
      success: true,
      data: {
        instanceName,
        status: "unpaired",
        loggedOutFromWhatsApp: Boolean(workerRes?.data?.loggedOutFromWhatsApp),
        profileWiped: workerRes?.configured ? Boolean(workerRes?.data?.profileWiped) : false,
        profileDirExisted: workerRes?.data?.profileDirExisted ?? false,
        usedFallbackDelete: Boolean(workerRes?.data?.usedFallbackDelete),
        workerOk: Boolean(workerRes?.ok),
        workerError: workerRes?.ok ? null : workerRes?.error || null,
      },
    });
  }

  if (action === "release_quarantine") {
    const row = await readInstanceWarmupRow(clientId, instanceName);
    if (!row) {
      return NextResponse.json(
        {
          success: false,
          code: "instance_not_found",
          error: "Instância não encontrada na configuração do aquecedor desta conta.",
        },
        { status: 404 }
      );
    }

    const confirmUnbanned = Boolean(body.confirmUnbanned);

    let connectionStatus: string | null = null;
    try {
      const { data: conn } = await supabaseAdmin
        .from("channel_connections")
        .select("status")
        .eq("client_id", clientId)
        .eq("instance_name", instanceName)
        .maybeSingle();
      connectionStatus = (conn as { status?: string | null } | null)?.status || null;
    } catch {
      /* ignore */
    }

    const phoneMemoryMap = await readPhoneMemoryMap(clientId).catch(
      () => ({}) as Record<string, WarmupPhoneMemoryEntry>
    );
    const memKey = canonicalBrazilPhoneKey(row.phone_number);
    const passportEntry =
      (memKey && phoneMemoryMap[memKey]) ||
      Object.values(phoneMemoryMap).find((e) => e.lastInstanceName === instanceName) ||
      null;

    const preloadedMeta = await loadMetaChipState(clientId, instanceName, {
      config: row as Partial<WarmupConfig>,
      connectionStatus,
      banCount: passportEntry?.banCount || 0,
      lastBanReason: passportEntry?.lastBanReason || null,
    });
    const banReason = await hasBan403MarkerForInstance(clientId, instanceName, row);

    if (
      (preloadedMeta.permanentlyBanned ||
        preloadedMeta.fsmState === "D4_RETIRED_BANNED" ||
        Boolean(banReason)) &&
      !confirmUnbanned
    ) {
      return NextResponse.json(
        {
          success: false,
          blockedByD4: true,
          requiresConfirmUnbanned: true,
          error:
            "Chip marcado como BANIDO PERMANENTE (D4_RETIRED_BANNED / 403). Confirme explicitamente o desbanimento na Meta (confirmUnbanned: true); o retorno ocorrerá sempre em D2_REHAB controlado (48h).",
        },
        { status: 409 }
      );
    }

    const result = await releaseQuarantineManually({
      clientId,
      instanceName,
      confirmUnbanned,
      actor: "admin",
    });

    if (!result.ok) {
      return NextResponse.json(
        {
          success: false,
          blockedByD4: true,
          requiresConfirmUnbanned: true,
          error: result.error || "Não foi possível liberar quarentena.",
        },
        { status: 409 }
      );
    }

    await clearPhonePostBanRehab({
      clientId,
      instanceName,
      phone: row.phone_number || null,
    }).catch(() => null);

    invalidateExternalShieldCache(clientId, instanceName);

    return NextResponse.json({
      success: true,
      newState: result.newState,
      health_score: result.healthScore,
      healthScore: result.healthScore,
      rehabUntil: result.rehabUntil,
      rehab_cleared: true,
      message:
        "Chip liberado em reabilitação controlada D2_REHAB por 48h (somente inbound real e âncoras; disparo frio travado).",
    });
  }

  return NextResponse.json(
    { success: false, error: `Ação desconhecida: ${action}` },
    { status: 400 }
  );
}
