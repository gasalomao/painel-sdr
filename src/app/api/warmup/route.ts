import { NextRequest, NextResponse } from "next/server";
import * as channel from "@/lib/channel";
import { isInstagramProvider } from "@/lib/providers/types";
import { isChatRowInbound, isChatRowOutbound } from "@/lib/chat-direction";
import { evolution } from "@/lib/evolution";
import { normalizeJid } from "@/lib/jid-utils";
import { getProxyPoolOverviewCache } from "@/lib/proxy-pool";
import { supabaseAdmin } from "@/lib/supabase_admin";
import { requireClientId } from "@/lib/tenant";
import {
  canDispatchOnInstance,
  evaluateShadowbanRisk,
  getGovernorBudgetSnapshot,
  listAnchorContacts,
  listTaintedProxies,
  pickAnchorForChip,
  recordAnchorInteraction,
  recordCanaryProbeResult,
  recordMessageAck,
} from "@/lib/warmup/chip-reputation-governor";
import {
  VALID_GOVERNOR_MODES,
  computeMetaTrustIndex,
  confirmPhoneCheckin,
  evaluateMetaFsmState,
  getPhoneCheckinStatus,
  loadMetaChipState,
  recordMetaTelemetryEvent,
  setChipCohort,
  setChipGovernorMode,
  updatePreflightChecklist,
} from "@/lib/warmup/meta-trust-engine";
import { requireWarmupAdminAccess } from "@/lib/warmup/warmup-admin-guard";
import {
  ensureWarmupConfigsForTenant,
  getGlobalWarmupSettings,
  isConnectedStatus,
  readTenantConnections,
  readTenantWarmupConfigs,
  saveGlobalWarmupSettings,
  saveWarmupConfig,
  setWarmupEnabledForAll,
  type GlobalWarmupSettings,
} from "@/lib/warmup/warmup-config-service";
import {
  logWarmupAction,
  releaseQuarantineManually,
} from "@/lib/warmup/warmup-engine";
import {
  analyzeChipClusterHealth,
  auditChipDay0Hygiene,
  checkProxyIpIntel,
  extractDay0WarningsByInstance,
  type ProxyIpIntel,
} from "@/lib/warmup/warmup-groups";
import {
  canonicalBrazilPhoneKey,
  mapWithConcurrency,
  readPhoneMemoryMap,
  type WarmupPhoneMemoryEntry,
} from "@/lib/warmup/warmup-phone-memory";
import {
  readSelfHealingLog,
  runWarmupSelfHealingForTenant,
} from "@/lib/warmup/warmup-self-healing";
import {
  STAGE_DEFAULTS,
  type ChipCohort,
  type ChipGovernorMode,
  type PreflightChecklist,
  type WarmupConfig,
  type WarmupLog,
  type WarmupStage,
} from "@/lib/warmup/warmup-types";

export const dynamic = "force-dynamic";

type ChipDeliveryMetrics = {
  outbound: number;
  deliveredRate: number;
  readRate: number;
  replyRate: number;
  failed: number;
};

interface EvolutionRawItem {
  name?: string;
  instanceName?: string;
  connectionStatus?: string;
  state?: string;
  ownerJid?: string;
  owner?: string;
  instance?: {
    instanceName?: string;
    name?: string;
    connectionStatus?: string;
    state?: string;
    ownerJid?: string;
    owner?: string;
  };
}

interface EvolutionRawProxy {
  enabled?: unknown;
  host?: unknown;
  port?: unknown;
  protocol?: unknown;
}

const VALID_COHORTS = new Set<ChipCohort>(["virgin", "warm_existing", "veteran"]);
const PREFLIGHT_BOOL_KEYS: ReadonlyArray<
  Exclude<keyof PreflightChecklist, "completedAt">
> = [
  "cleanDevice",
  "twoFactorEnabled",
  "profileComplete",
  "anchorsSavedInPhone",
  "physicalWarmup48h",
  "proxyApproved",
];

const CANARY_PROBE_MESSAGES: ReadonlyArray<string> = [
  "Oi! Tudo certo por aí? Só confirmando se as mensagens estão chegando normal.",
  "Olá! Teste rápido de entrega por aqui, pode ignorar se estiver ocupado.",
  "Oi! Passando só para confirmar se esse número está recebendo normalmente.",
];

async function getChipDeliveryMetricsMap(clientId: string): Promise<Map<string, ChipDeliveryMetrics>> {
  const result = new Map<string, ChipDeliveryMetrics>();
  try {
    const { data, error } = await supabaseAdmin
      .from("chats_dashboard")
      .select("instance_name, sender_type, status_envio")
      .eq("client_id", clientId)
      .order("created_at", { ascending: false })
      .limit(400);

    if (error || !Array.isArray(data) || data.length === 0) return result;

    const buckets = new Map<
      string,
      { outbound: number; delivered: number; read: number; failed: number; inbound: number }
    >();

    for (const row of data as Array<Record<string, unknown>>) {
      const inst = String(row.instance_name || "").trim();
      if (!inst || inst === "__all__") continue;
      let acc = buckets.get(inst);
      if (!acc) {
        acc = { outbound: 0, delivered: 0, read: 0, failed: 0, inbound: 0 };
        buckets.set(inst, acc);
      }
      if (isChatRowOutbound(row)) {
        acc.outbound++;
        const st = String(row.status_envio || "").toLowerCase();
        if (st === "delivered" || st === "read" || st === "played") acc.delivered++;
        if (st === "read" || st === "played") acc.read++;
        if (st === "error" || st === "failed") acc.failed++;
      } else if (isChatRowInbound(row)) {
        acc.inbound++;
      }
    }

    for (const [inst, acc] of buckets.entries()) {
      if (acc.outbound === 0 && acc.inbound === 0) continue;
      const denom = Math.max(1, acc.outbound);
      result.set(inst, {
        outbound: acc.outbound,
        deliveredRate: acc.outbound > 0 ? Math.min(100, Math.round((acc.delivered / denom) * 100)) : 0,
        readRate: acc.outbound > 0 ? Math.min(100, Math.round((acc.read / denom) * 100)) : 0,
        replyRate: acc.outbound > 0 ? Math.min(100, Math.round((acc.inbound / denom) * 100)) : 0,
        failed: acc.failed,
      });
    }
  } catch { }
  return result;
}

/**
 * Lê logs de aquecimento do DB ou de app_settings.
 */
async function getLogsFromDbOrSettings(clientId: string, limit = 40): Promise<WarmupLog[]> {
  try {
    const { data, error } = await supabaseAdmin
      .from("whatsapp_warmup_logs")
      .select("*")
      .eq("client_id", clientId)
      .order("created_at", { ascending: false })
      .limit(limit);

    if (!error && Array.isArray(data)) {
      return data;
    }
  } catch { }

  try {
    const { data } = await supabaseAdmin
      .from("app_settings")
      .select("value")
      .eq("key", `warmup_logs_${clientId}`)
      .maybeSingle();

    if (data?.value) {
      const parsed = JSON.parse(data.value) as unknown;
      return Array.isArray(parsed) ? (parsed as WarmupLog[]).slice(0, limit) : [];
    }
  } catch { }

  return [];
}

/**
 * Verifica se a instância pertence ao tenant autenticado.
 */
async function checkInstanceOwnership(
  clientId: string,
  instanceName: string
): Promise<{
  owned: boolean;
  connectionStatus: string | null;
  config: WarmupConfig | null;
}> {
  const [conns, configsResult] = await Promise.all([
    readTenantConnections(clientId),
    readTenantWarmupConfigs(clientId),
  ]);
  const waConns = conns.filter(
    (c) => !isInstagramProvider((c as { provider?: string | null }).provider),
  );
  const conn = waConns.find((c) => c.instance_name === instanceName) || null;
  const cfg =
    configsResult?.configs?.[instanceName] ||
    Object.values(configsResult?.configs || {}).find((c) => c.instance_name === instanceName) ||
    null;

  return {
    owned: Boolean(conn || cfg),
    connectionStatus: conn?.status ?? null,
    config: cfg,
  };
}

/**
 * Mescla config existente com defaults globais para exibição.
 */
function buildDisplayConfig(params: {
  clientId: string;
  instanceName: string;
  phoneNumber: string | null;
  existing?: WarmupConfig;
  globalSettings: GlobalWarmupSettings;
  enabledFallback?: boolean;
}): WarmupConfig {
  const { clientId, instanceName, phoneNumber, existing, globalSettings, enabledFallback } = params;
  const stage = (existing?.stage || 1) as WarmupStage;
  const stageDefaults = STAGE_DEFAULTS[stage] || STAGE_DEFAULTS[1];

  return {
    id: existing?.id,
    client_id: clientId,
    instance_name: instanceName,
    phone_number: phoneNumber || existing?.phone_number || null,
    enabled: existing?.enabled ?? enabledFallback ?? false,
    stage,
    stage_auto_progress: existing?.stage_auto_progress ?? globalSettings.stage_auto_progress,
    days_active: existing?.days_active || 1,
    consecutive_successful_days: existing?.consecutive_successful_days || 0,
    health_score: existing?.health_score ?? 100,
    is_quarantined: existing?.is_quarantined ?? false,
    quarantine_reason: existing?.quarantine_reason || null,
    quarantine_until: existing?.quarantine_until || null,
    daily_target: existing?.daily_target ?? stageDefaults.dailyTarget,
    sent_today: existing?.sent_today ?? 0,
    received_today: existing?.received_today ?? 0,
    error_count_today: existing?.error_count_today ?? 0,
    last_activity_at: existing?.last_activity_at || null,
    last_status_post_at: existing?.last_status_post_at || null,
    vcard_exchanged_peers: existing?.vcard_exchanged_peers || [],
    min_interval_seconds: existing?.min_interval_seconds ?? stageDefaults.minInterval,
    max_interval_seconds: existing?.max_interval_seconds ?? stageDefaults.maxInterval,
    min_typing_seconds: existing?.min_typing_seconds ?? globalSettings.min_typing_seconds,
    max_typing_seconds: existing?.max_typing_seconds ?? globalSettings.max_typing_seconds,
    allowed_start_hour: existing?.allowed_start_hour ?? globalSettings.allowed_start_hour,
    allowed_end_hour: existing?.allowed_end_hour ?? globalSettings.allowed_end_hour,
    ai_model: existing?.ai_model || globalSettings.ai_model,
    ai_theme: existing?.ai_theme || globalSettings.ai_theme,
    enable_typing: existing?.enable_typing ?? globalSettings.enable_typing,
    enable_blue_ticks: existing?.enable_blue_ticks ?? globalSettings.enable_blue_ticks,
    enable_reactions: existing?.enable_reactions ?? globalSettings.enable_reactions,
    enable_audio: existing?.enable_audio ?? globalSettings.enable_audio,
    enable_vcard: existing?.enable_vcard ?? globalSettings.enable_vcard,
    enable_status_posts: existing?.enable_status_posts ?? globalSettings.enable_status_posts,
    continuous_warmup: existing?.continuous_warmup ?? globalSettings.continuous_warmup,
    custom_prompt: existing?.custom_prompt || globalSettings.custom_prompt,
    purpose: existing?.purpose || "contingency",
    profile_hydrated: existing?.profile_hydrated ?? false,
    group_auto_join: existing?.group_auto_join ?? true,
    swarm_active: existing?.swarm_active ?? true,
    max_groups_per_chip: existing?.max_groups_per_chip ?? 10,
    career_mode: existing?.career_mode || "maturing",
    rehab_until: existing?.rehab_until || null,
    cold_outreach_locked_until: existing?.cold_outreach_locked_until || null,
    external_warmup_mode: existing?.external_warmup_mode || "off",
    external_warmup_inbound_today: existing?.external_warmup_inbound_today ?? 0,
    external_warmup_inbound_total: existing?.external_warmup_inbound_total ?? 0,
    external_mmzap_sent_today: existing?.external_mmzap_sent_today ?? 0,
    external_mmzap_sent_total: existing?.external_mmzap_sent_total ?? 0,
    external_warmup_last_at: existing?.external_warmup_last_at || null,
    internal_groups_enabled: existing?.internal_groups_enabled ?? true,
    mmzap_browser_enabled: existing?.mmzap_browser_enabled ?? false,
    mmzap_browser_status: existing?.mmzap_browser_status || "unpaired",
    mmzap_shift_started_at: existing?.mmzap_shift_started_at || null,
    mmzap_last_shift_ended_at: existing?.mmzap_last_shift_ended_at || null,
    mmzap_minutes_today: existing?.mmzap_minutes_today ?? 0,
    mmzap_shifts_today: existing?.mmzap_shifts_today ?? 0,
    mmzap_max_sends_override: existing?.mmzap_max_sends_override ?? null,
    mmzap_last_error: existing?.mmzap_last_error || null,
    mmzap_proxy_endpoint: existing?.mmzap_proxy_endpoint || null,
    cohort: existing?.cohort,
    meta_fsm_state: existing?.meta_fsm_state,
    meta_trust_index: existing?.meta_trust_index,
    qr_paired_at: existing?.qr_paired_at || null,
    last_phone_checkin_at: existing?.last_phone_checkin_at || null,
    outbound_ramp_step: existing?.outbound_ramp_step,
    outbound_ramp_step_since: existing?.outbound_ramp_step_since || null,
    status_cooldown_until: existing?.status_cooldown_until || null,
    permanently_banned: existing?.permanently_banned,
    banned_at: existing?.banned_at || null,
    banned_reason: existing?.banned_reason || null,
  };
}

export async function GET(req: NextRequest) {
  const auth = await requireClientId(req);
  if (!auth.ok) return auth.response;
  const denied = requireWarmupAdminAccess(auth);
  if (denied) return denied;

  const clientId = auth.clientId;

  try {
    // 1. Cadastra automaticamente chips conectados que ainda não têm config.
    const ensured = await ensureWarmupConfigsForTenant(clientId);

    // 2. Lê conexões e configs (tabela é fonte única quando disponível),
    //    filtrando estritamente conexões WhatsApp (Trap #6: jamais misturar Instagram no aquecedor WA).
    const rawConnections = ensured.connections.length
      ? ensured.connections
      : await readTenantConnections(clientId);
    const connections = rawConnections.filter(
      (c) => !isInstagramProvider((c as { provider?: string | null }).provider),
    );
    const { configs: cfgMap } = await readTenantWarmupConfigs(clientId);
    const globalSettings = await getGlobalWarmupSettings(clientId);

    // 3. Enriquece telefones, status ao vivo e proxy da Evolution API.
    const phoneByInstance = new Map<string, string>();
    const liveStatusByInstance = new Map<string, string>();
    for (const c of connections) {
      if (c.phone_number) phoneByInstance.set(c.instance_name, c.phone_number);
    }

    const orphanNames = new Set<string>();
    try {
      const evoRaw = (await evolution.fetchInstances()) as
        | EvolutionRawItem[]
        | { instances?: EvolutionRawItem[]; data?: EvolutionRawItem[] }
        | null;
      const evoList: EvolutionRawItem[] = Array.isArray(evoRaw)
        ? evoRaw
        : evoRaw?.instances || evoRaw?.data || [];
      const knownNames = new Set(connections.map((c) => c.instance_name));

      for (const item of evoList) {
        const name =
          item.instance?.instanceName || item.instance?.name || item.name || item.instanceName;
        if (!name) continue;
        const rawLiveStatus = String(
          item.connectionStatus ||
            item.instance?.connectionStatus ||
            item.instance?.state ||
            item.state ||
            ""
        ).toLowerCase();
        if (rawLiveStatus === "open" || rawLiveStatus === "connected") {
          liveStatusByInstance.set(name, "open");
        } else if (rawLiveStatus === "close" || rawLiveStatus === "disconnected") {
          liveStatusByInstance.set(name, "close");
        } else if (rawLiveStatus) {
          liveStatusByInstance.set(name, rawLiveStatus);
        }

        const owner =
          item.ownerJid || item.instance?.ownerJid || item.owner || item.instance?.owner;
        if (owner) {
          const clean = String(owner).replace(/@.*$/, "").replace(/\D/g, "");
          if (clean.length >= 10 && !phoneByInstance.has(name)) {
            phoneByInstance.set(name, clean);
          }
        }
        if (!knownNames.has(name)) orphanNames.add(name);
      }
    } catch { }

    const proxyByInstance = new Map<
      string,
      { enabled: boolean; host: string | null; port: string | null; protocol: string }
    >();
    if (typeof (evolution as { findProxy?: unknown }).findProxy === "function") {
      await mapWithConcurrency(connections, 4, async (c) => {
        try {
          const p = (await evolution.findProxy(c.instance_name)) as EvolutionRawProxy | null;
          if (p && typeof p === "object") {
            proxyByInstance.set(c.instance_name, {
              enabled: Boolean(p.enabled),
              host: p.host ? String(p.host) : null,
              port: p.port ? String(p.port) : null,
              protocol: p.protocol ? String(p.protocol) : "http",
            });
          }
        } catch { }
      });
    }

    // Resolve inteligência ASN/país dos proxies únicos (com cache 6h e limite de concorrência)
    const uniqueProxyHosts = Array.from(
      new Set(
        Array.from(proxyByInstance.values())
          .filter((p) => p.enabled && p.host)
          .map((p) => p.host!.trim().toLowerCase())
      )
    );
    const proxyIntelByHost = new Map<string, ProxyIpIntel | null>();
    if (uniqueProxyHosts.length > 0) {
      await mapWithConcurrency(uniqueProxyHosts, 3, async (host) => {
        const intel = await checkProxyIpIntel(host);
        proxyIntelByHost.set(host, intel);
      });
    }

    const phoneMemoryMap = await readPhoneMemoryMap(clientId).catch(() => ({}));
    const nowMs = Date.now();

    const [logs, deliveryMetricsByInstance, poolOverview, anchors, taintedProxies] =
      await Promise.all([
        getLogsFromDbOrSettings(clientId),
        getChipDeliveryMetricsMap(clientId),
        getProxyPoolOverviewCache().catch(() => ({
          hasPool: false,
          brHosts: new Set<string>(),
        })),
        listAnchorContacts(clientId).catch(() => []),
        listTaintedProxies(clientId, nowMs).catch(() => []),
      ]);
    const day0WarningsByInstance = extractDay0WarningsByInstance(logs);

    const instancesList = await mapWithConcurrency(connections, 4, async (connection) => {
      const existingCfg = cfgMap[connection.instance_name];
      const liveState = liveStatusByInstance.get(connection.instance_name);
      const effectiveConnStatus =
        connection.status === "connecting" && liveState === "open"
          ? "open"
          : connection.status || liveState || "unknown";

      if (connection.status === "connecting" && liveState === "open") {
        supabaseAdmin
          .from("channel_connections")
          .update({ status: "open" })
          .eq("client_id", clientId)
          .eq("instance_name", connection.instance_name)
          .then(() => { }, () => { });
      }

      const config = buildDisplayConfig({
        clientId,
        instanceName: connection.instance_name,
        phoneNumber: phoneByInstance.get(connection.instance_name) || connection.phone_number,
        existing: existingCfg,
        globalSettings,
        enabledFallback: false,
      });

      const hasDay0Record = day0WarningsByInstance.has(connection.instance_name);
      const day0Warnings = day0WarningsByInstance.get(connection.instance_name) || [];
      const day0Status: "pending" | "warning" | "ok" = !hasDay0Record
        ? "pending"
        : day0Warnings.length > 0
          ? "warning"
          : "ok";

      const memKey = canonicalBrazilPhoneKey(config.phone_number);
      const typedPhoneMemory = phoneMemoryMap as Record<string, WarmupPhoneMemoryEntry>;
      const passportEntry =
        (memKey && typedPhoneMemory[memKey]) ||
        Object.values(typedPhoneMemory).find((e) => e.lastInstanceName === connection.instance_name) ||
        null;

      const mergedConfig: WarmupConfig = {
        ...config,
        career_mode: config.career_mode !== "maturing" ? config.career_mode : (passportEntry?.careerMode || config.career_mode),
        rehab_until: config.rehab_until ?? passportEntry?.rehabUntil ?? null,
        cold_outreach_locked_until:
          config.cold_outreach_locked_until ?? passportEntry?.coldOutreachLockedUntil ?? null,
        external_warmup_mode:
          config.external_warmup_mode !== "off"
            ? config.external_warmup_mode
            : (passportEntry?.externalWarmupMode || config.external_warmup_mode),
        external_warmup_inbound_today: Math.max(
          config.external_warmup_inbound_today || 0,
          passportEntry?.externalWarmupInboundToday || 0
        ),
        external_warmup_inbound_total: Math.max(
          config.external_warmup_inbound_total || 0,
          passportEntry?.externalWarmupInboundTotal || 0
        ),
      };

      const netHealth = analyzeChipClusterHealth({
        clientId,
        instanceName: connection.instance_name,
        config: mergedConfig,
        proxyByInstance,
        proxyIntelByHost,
        managedBrPoolHosts: poolOverview.brHosts,
        phoneMemoryMap,
        nowMs,
      });

      let metaStatePayload: Record<string, unknown> | null = null;
      try {
        const [loadedMeta, shadowban, budget] = await Promise.all([
          loadMetaChipState(clientId, connection.instance_name, {
            config: mergedConfig,
            connectionStatus: effectiveConnStatus,
            banCount: passportEntry?.banCount || 0,
            lastBanReason: passportEntry?.lastBanReason || null,
            nowMs,
          }),
          evaluateShadowbanRisk(clientId, connection.instance_name, nowMs),
          getGovernorBudgetSnapshot(clientId, connection.instance_name, nowMs),
        ]);

        const mtiComputed = computeMetaTrustIndex({
          config: mergedConfig,
          chipState: loadedMeta,
          isConnected: isConnectedStatus(effectiveConnStatus),
          proxyForeign: netHealth.proxyForeign,
          proxyHosting: netHealth.proxyHosting,
          flaps24h: netHealth.flaps24h,
          avgAckMs: shadowban.avgAckMs,
          singleTickRatio: shadowban.singleTickRatio,
          suspectedShadowban: shadowban.suspectedShadowban,
          banCount: passportEntry?.banCount || 0,
          nowMs,
        });

        const evalResult = evaluateMetaFsmState({
          state: loadedMeta,
          config: mergedConfig,
          isConnected: isConnectedStatus(effectiveConnStatus),
          proxyForeign: netHealth.proxyForeign,
          proxyHosting: netHealth.proxyHosting,
          flaps24h: netHealth.flaps24h,
          avgAckMs: shadowban.avgAckMs,
          singleTickRatio: shadowban.singleTickRatio,
          suspectedShadowban: shadowban.suspectedShadowban,
          banCount: passportEntry?.banCount || 0,
          nowMs,
        });

        const phoneCheckin = getPhoneCheckinStatus(
          loadedMeta.lastPhoneCheckinAt ?? mergedConfig.last_phone_checkin_at ?? null,
          nowMs
        );

        metaStatePayload = {
          cohort: loadedMeta.cohort,
          governorMode: loadedMeta.governorMode || "auto",
          governorModeUpdatedAt: loadedMeta.governorModeUpdatedAt ?? null,
          fsmState: evalResult.currentState,
          recommendedState: evalResult.recommendedState,
          shouldTransition: evalResult.shouldTransition,
          transitionReason: evalResult.transitionReason,
          policyLabel: evalResult.policy.label,
          policyDescription: evalResult.policy.description,
          allowColdOutreach: evalResult.policy.allowColdOutreach,
          allowInboundCommercial: evalResult.policy.allowInboundCommercial,
          mti: {
            ...mtiComputed,
            gateBlockers: evalResult.mti.gateBlockers,
            nextState: evalResult.mti.nextState,
          },
          coldCap: evalResult.coldCap,
          phoneCheckin,
          preflight: loadedMeta.preflight,
          shadowban,
          budget,
          validDaysActive: loadedMeta.validDaysActive,
          uniquePeers7dCount: loadedMeta.uniquePeers7d.length,
          externalOrAnchorPeers7dCount: loadedMeta.externalOrAnchorPeers7d.length,
          savedAnchorPeers7dCount: loadedMeta.savedAnchorPeers7d.length,
          defenseUntil: loadedMeta.defenseUntil,
          defenseReason: loadedMeta.defenseReason,
          permanentlyBanned: loadedMeta.permanentlyBanned,
          bannedAt: loadedMeta.bannedAt,
          bannedReason: loadedMeta.bannedReason,
          outboundRampStep: loadedMeta.outboundRampStep,
          qrPairedAt: loadedMeta.qrPairedAt,
          proxyHosting: netHealth.proxyHosting,
          proxyForeign: netHealth.proxyForeign,
        };
      } catch {
        metaStatePayload = null;
      }

      return {
        instance_name: connection.instance_name,
        connection_status: effectiveConnStatus,
        phone_number: mergedConfig.phone_number,
        orphan: false,
        config: mergedConfig,
        passport: passportEntry
          ? {
            ban_count: passportEntry.banCount || 0,
            last_ban_at: passportEntry.lastBanAt || null,
            last_ban_reason: passportEntry.lastBanReason || null,
            previous_instances: passportEntry.previousInstances || [],
          }
          : null,
        day0_warnings: day0Warnings,
        day0_status: day0Status,
        network_warnings: netHealth.warnings,
        flaps_24h: netHealth.flaps24h,
        soft_recovery: netHealth.softRecovery,
        metrics: deliveryMetricsByInstance.get(connection.instance_name) || null,
        proxy: proxyByInstance.get(connection.instance_name) || {
          enabled: false,
          host: null,
          port: null,
          protocol: "http",
        },
        metaState: metaStatePayload,
      };
    });

    // Instâncias que existem na Evolution mas não pertencem a nenhum tenant
    // cadastrado não podem ser aquecidas (não há como atribuir com segurança).
    for (const orphanName of orphanNames) {
      instancesList.push({
        instance_name: orphanName,
        connection_status: "orphan",
        phone_number: phoneByInstance.get(orphanName) || null,
        orphan: true,
        passport: null,
        config: buildDisplayConfig({
          clientId,
          instanceName: orphanName,
          phoneNumber: phoneByInstance.get(orphanName) || null,
          globalSettings,
          enabledFallback: false,
        }),
        day0_warnings: [],
        day0_status: "pending",
        network_warnings: [],
        flaps_24h: 0,
        soft_recovery: false,
        metrics: null,
        proxy: { enabled: false, host: null, port: null, protocol: "http" },
        metaState: null,
      });
    }

    // 4. Estatísticas
    const warmable = instancesList.filter((i) => !i.orphan);
    const totalChips = warmable.length;
    const activeWarmup = warmable.filter((i) => i.config.enabled).length;
    const totalSentToday = warmable.reduce((acc, i) => acc + (i.config.sent_today || 0), 0);
    const totalReceivedToday = warmable.reduce((acc, i) => acc + (i.config.received_today || 0), 0);
    const connectedChips = warmable.filter((i) => isConnectedStatus(i.connection_status)).length;

    let totalGroups = 0;
    try {
      const { count } = await supabaseAdmin
        .from("whatsapp_warmup_groups")
        .select("id", { count: "exact", head: true })
        .eq("client_id", clientId);
      totalGroups = count || 0;
    } catch { }

    const selfHealingLog = await readSelfHealingLog(clientId).catch(() => []);

    return NextResponse.json({
      success: true,
      data: {
        instances: instancesList,
        global_settings: globalSettings,
        logs,
        self_healing_log: selfHealingLog,
        anchors,
        taintedProxiesCount: taintedProxies.length,
        stats: {
          totalChips,
          activeWarmup,
          connectedChips,
          orphanChips: instancesList.length - totalChips,
          totalSentToday,
          totalReceivedToday,
          totalGroups,
          mmzapInboundToday: warmable.reduce(
            (acc, i) => acc + (i.config.external_warmup_inbound_today || 0),
            0
          ),
          mmzapSentToday: warmable.reduce(
            (acc, i) => acc + (i.config.external_mmzap_sent_today || 0),
            0
          ),
        },
      },
    });
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    return NextResponse.json({ success: false, error: message }, { status: 500 });
  }
}

async function saveSingleConfig(
  clientId: string,
  body: Record<string, unknown>
): Promise<NextResponse> {
  const instanceName = body?.instance_name;

  if (!instanceName || typeof instanceName !== "string") {
    return NextResponse.json(
      { success: false, error: "instance_name é obrigatório" },
      { status: 400 }
    );
  }

  // Trap #6: nunca permitir matricular conexão Instagram no aquecedor WhatsApp.
  let resolvedCh: channel.ResolvedChannel | null = null;
  try {
    if (typeof channel.resolveChannel === "function") {
      resolvedCh = await channel.resolveChannel(instanceName).catch(() => null);
    }
  } catch {
    resolvedCh = null;
  }
  if (resolvedCh && isInstagramProvider(resolvedCh.provider)) {
    return NextResponse.json(
      { success: false, error: "Conexões Instagram não participam do aquecedor WhatsApp." },
      { status: 400 }
    );
  }

  const { instance_name: _ignored, ...updates } = body;
  void _ignored;

  const result = await saveWarmupConfig(clientId, instanceName, updates);

  if (!result.ok) {
    return NextResponse.json({ success: false, error: result.error }, { status: 500 });
  }

  return NextResponse.json({ success: true, data: result.config });
}

export async function POST(req: NextRequest) {
  const auth = await requireClientId(req);
  if (!auth.ok) return auth.response;
  const denied = requireWarmupAdminAccess(auth);
  if (denied) return denied;

  const clientId = auth.clientId;

  try {
    const body = (await req.json()) as Record<string, unknown>;

    // Ação em massa (ativar/pausar todos, incluindo chips recém-conectados)
    if (body.action === "enable_all" || body.action === "pause_all") {
      const enabled = body.action === "enable_all";
      const result = await setWarmupEnabledForAll(clientId, enabled);
      return NextResponse.json({ success: true, enabled, updated: result.updated });
    }

    // Diagnóstico + Auto-Cura autônoma sob demanda
    if (body.action === "run_self_healing") {
      const report = await runWarmupSelfHealingForTenant(clientId, { force: true });
      const selfHealingLog = await readSelfHealingLog(clientId);
      return NextResponse.json({
        success: true,
        report,
        self_healing_log: selfHealingLog,
      });
    }

    // Reauditoria Dia-0 sob demanda (limpa alertas assim que foto/proxy estiverem OK)
    if (body.action === "reaudit_day0") {
      const instanceName = typeof body.instance_name === "string" ? body.instance_name.trim() : "";
      if (!instanceName) {
        return NextResponse.json(
          { success: false, error: "instance_name é obrigatório" },
          { status: 400 }
        );
      }
      const ownership = await checkInstanceOwnership(clientId, instanceName);
      if (!ownership.owned) {
        return NextResponse.json(
          { success: false, error: "Instância não pertence a este cliente" },
          { status: 403 }
        );
      }
      const audit = await auditChipDay0Hygiene(clientId, instanceName, { forceInTests: true });
      return NextResponse.json({ success: true, ok: audit.ok, warnings: audit.warnings });
    }

    // Alteração de Perfil / Cohort Meta-Aware (virgin | warm_existing | veteran)
    if (body.action === "set_cohort") {
      const instanceName = typeof body.instance_name === "string" ? body.instance_name.trim() : "";
      if (!instanceName) {
        return NextResponse.json(
          { success: false, error: "instance_name é obrigatório" },
          { status: 400 }
        );
      }
      const cohortRaw = typeof body.cohort === "string" ? body.cohort.trim() : "";
      if (!VALID_COHORTS.has(cohortRaw as ChipCohort)) {
        return NextResponse.json(
          {
            success: false,
            error: "Perfil (cohort) inválido. Valores aceitos: virgin, warm_existing ou veteran.",
          },
          { status: 400 }
        );
      }
      const ownership = await checkInstanceOwnership(clientId, instanceName);
      if (!ownership.owned) {
        return NextResponse.json(
          { success: false, error: "Instância não pertence a este cliente" },
          { status: 403 }
        );
      }

      const metaState = await setChipCohort(clientId, instanceName, cohortRaw as ChipCohort);
      return NextResponse.json({ success: true, metaState });
    }

    // Alteração de Modo do Governador por Chip (auto | mature_s6 | free)
    if (body.action === "set_governor_mode") {
      const instanceName = typeof body.instance_name === "string" ? body.instance_name.trim() : "";
      if (!instanceName) {
        return NextResponse.json(
          { success: false, error: "instance_name é obrigatório" },
          { status: 400 }
        );
      }
      const modeRaw = typeof body.mode === "string" ? body.mode.trim() : "";
      if (!VALID_GOVERNOR_MODES.has(modeRaw as ChipGovernorMode)) {
        return NextResponse.json(
          {
            success: false,
            error: "Modo inválido. Valores aceitos: auto, mature_s6 ou free.",
          },
          { status: 400 }
        );
      }
      const ownership = await checkInstanceOwnership(clientId, instanceName);
      if (!ownership.owned) {
        return NextResponse.json(
          { success: false, error: "Instância não pertence a este cliente" },
          { status: 403 }
        );
      }

      // Garante hidratação prévia do estado Meta-Aware considerando passaporte de banimentos
      const phoneMemoryMap = await readPhoneMemoryMap(clientId).catch(
        () => ({}) as Record<string, WarmupPhoneMemoryEntry>
      );
      const memKey = canonicalBrazilPhoneKey(ownership.config?.phone_number);
      const passportEntry =
        (memKey && phoneMemoryMap[memKey]) ||
        Object.values(phoneMemoryMap).find((e) => e.lastInstanceName === instanceName) ||
        null;

      await loadMetaChipState(clientId, instanceName, {
        config: ownership.config,
        connectionStatus: ownership.connectionStatus,
        banCount: passportEntry?.banCount || 0,
        lastBanReason: passportEntry?.lastBanReason || null,
      });

      const mode = modeRaw as ChipGovernorMode;
      const result = await setChipGovernorMode({
        clientId,
        instanceName,
        mode,
      });

      if (!result.ok) {
        return NextResponse.json(
          {
            success: false,
            error: result.error || "Não foi possível alterar o modo do governador.",
          },
          { status: result.status || 409 }
        );
      }

      const modeHumanLabel =
        mode === "free"
          ? "Livre (travas de estágio/cotas desativadas)"
          : mode === "mature_s6"
            ? "Maduro S6 (promovido para S6_VETERAN_STEADY mantendo proteção)"
            : "Automático (regras S0→S6 Meta-Aware ativas)";

      await logWarmupAction({
        client_id: clientId,
        sender_instance: instanceName,
        receiver_instance: instanceName,
        receiver_phone: ownership.config?.phone_number || null,
        message_text: `Modo do Governador de ${instanceName} alterado para: ${modeHumanLabel}.`,
        action_type: "system",
        details: {
          governor_mode_change: true,
          previous_mode: result.previousMode,
          mode,
        },
      }).catch(() => {});

      return NextResponse.json({
        success: true,
        mode: result.mode,
        previousMode: result.previousMode,
        metaState: result.metaState,
        message:
          mode === "free"
            ? `${instanceName} liberado em Modo Livre (travas do aquecedor desativadas para disparos).`
            : mode === "mature_s6"
              ? `${instanceName} promovido para Veterano S6 com disparos frios liberados.`
              : `${instanceName} voltou para o modo Automático (proteção S0→S6 ativa).`,
      });
    }

    // Atualização do Checklist Pré-Voo (S0_PREFLIGHT -> S1_QR_QUARANTINE ao completar)
    if (body.action === "update_preflight") {
      const instanceName = typeof body.instance_name === "string" ? body.instance_name.trim() : "";
      if (!instanceName) {
        return NextResponse.json(
          { success: false, error: "instance_name é obrigatório" },
          { status: 400 }
        );
      }
      const rawSource =
        body.preflight && typeof body.preflight === "object"
          ? (body.preflight as Record<string, unknown>)
          : body.patch && typeof body.patch === "object"
            ? (body.patch as Record<string, unknown>)
            : null;
      if (!rawSource) {
        return NextResponse.json(
          { success: false, error: "Objeto 'preflight' é obrigatório." },
          { status: 400 }
        );
      }

      const sanitizedPatch: Partial<PreflightChecklist> = {};
      let hasAnyKey = false;
      for (const key of PREFLIGHT_BOOL_KEYS) {
        if (key in rawSource && typeof rawSource[key] === "boolean") {
          sanitizedPatch[key] = rawSource[key] as boolean;
          hasAnyKey = true;
        }
      }
      if (!hasAnyKey) {
        return NextResponse.json(
          { success: false, error: "Nenhum campo booleano válido de pré-voo foi informado." },
          { status: 400 }
        );
      }

      const ownership = await checkInstanceOwnership(clientId, instanceName);
      if (!ownership.owned) {
        return NextResponse.json(
          { success: false, error: "Instância não pertence a este cliente" },
          { status: 403 }
        );
      }

      const metaState = await updatePreflightChecklist(clientId, instanceName, sanitizedPatch);
      return NextResponse.json({ success: true, metaState });
    }

    // Confirmação manual de check-in do celular físico (Watchdog dos 14 dias)
    if (body.action === "confirm_phone_checkin") {
      const instanceName = typeof body.instance_name === "string" ? body.instance_name.trim() : "";
      if (!instanceName) {
        return NextResponse.json(
          { success: false, error: "instance_name é obrigatório" },
          { status: 400 }
        );
      }
      const ownership = await checkInstanceOwnership(clientId, instanceName);
      if (!ownership.owned) {
        return NextResponse.json(
          { success: false, error: "Instância não pertence a este cliente" },
          { status: 403 }
        );
      }

      const metaState = await confirmPhoneCheckin(clientId, instanceName);
      const phoneCheckin = getPhoneCheckinStatus(metaState.lastPhoneCheckinAt);
      return NextResponse.json({ success: true, metaState, phoneCheckin });
    }

    // Liberação manual segura de quarentena (sempre retorna em D2_REHAB 48h; D4 exige confirmUnbanned)
    if (body.action === "release_quarantine") {
      const instanceName = typeof body.instance_name === "string" ? body.instance_name.trim() : "";
      if (!instanceName) {
        return NextResponse.json(
          { success: false, error: "instance_name é obrigatório" },
          { status: 400 }
        );
      }
      const ownership = await checkInstanceOwnership(clientId, instanceName);
      if (!ownership.owned) {
        return NextResponse.json(
          { success: false, error: "Instância não pertence a este cliente" },
          { status: 403 }
        );
      }

      const confirmUnbanned = Boolean(body.confirmUnbanned);

      // Garante hidratação prévia do estado Meta-Aware considerando passaporte (ban_count >= 1 + close -> D4)
      const phoneMemoryMap = await readPhoneMemoryMap(clientId).catch(
        () => ({}) as Record<string, WarmupPhoneMemoryEntry>
      );
      const memKey = canonicalBrazilPhoneKey(ownership.config?.phone_number);
      const passportEntry =
        (memKey && phoneMemoryMap[memKey]) ||
        Object.values(phoneMemoryMap).find((e) => e.lastInstanceName === instanceName) ||
        null;

      const preloadedMeta = await loadMetaChipState(clientId, instanceName, {
        config: ownership.config,
        connectionStatus: ownership.connectionStatus,
        banCount: passportEntry?.banCount || 0,
        lastBanReason: passportEntry?.lastBanReason || null,
      });

      if (
        (preloadedMeta.permanentlyBanned || preloadedMeta.fsmState === "D4_RETIRED_BANNED") &&
        !confirmUnbanned
      ) {
        return NextResponse.json(
          {
            success: false,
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
            requiresConfirmUnbanned: true,
            error: result.error || "Não foi possível liberar quarentena.",
          },
          { status: 409 }
        );
      }

      return NextResponse.json({
        success: true,
        newState: result.newState,
        healthScore: result.healthScore,
        rehabUntil: result.rehabUntil,
        message:
          "Chip liberado em reabilitação controlada D2_REHAB por 48h (somente inbound real e âncoras; disparo frio travado).",
      });
    }

    // Disparo manual de Sonda Canário leve para âncora ativa
    if (body.action === "run_canary_probe") {
      const instanceName = typeof body.instance_name === "string" ? body.instance_name.trim() : "";
      if (!instanceName) {
        return NextResponse.json(
          { success: false, error: "instance_name é obrigatório" },
          { status: 400 }
        );
      }
      const ownership = await checkInstanceOwnership(clientId, instanceName);
      if (!ownership.owned) {
        return NextResponse.json(
          { success: false, error: "Instância não pertence a este cliente" },
          { status: 403 }
        );
      }

      let connected = isConnectedStatus(ownership.connectionStatus);
      if (!connected) {
        try {
          const live = await channel.getStatus(instanceName);
          connected = isConnectedStatus(live?.state);
        } catch {
          connected = false;
        }
      }
      if (!connected) {
        return NextResponse.json(
          {
            success: false,
            error:
              "Instância desconectada. Conecte o WhatsApp antes de disparar a Sonda Canário.",
          },
          { status: 409 }
        );
      }

      const dispatchDecision = await canDispatchOnInstance({
        clientId,
        instanceName,
        kind: "anchor_reply",
      });
      if (!dispatchDecision.allowed) {
        return NextResponse.json(
          {
            success: false,
            error:
              dispatchDecision.reason ||
              "Chip bloqueado no momento para envio da Sonda Canário.",
          },
          { status: 409 }
        );
      }

      const anchor = await pickAnchorForChip(clientId, instanceName);
      if (!anchor) {
        const allAnchors = await listAnchorContacts(clientId).catch(() => []);
        const hasActive = allAnchors.some((a) => a.active && a.phone.length >= 10);
        return NextResponse.json(
          {
            success: false,
            error: hasActive
              ? "Todas as âncoras ativas atingiram o limite semanal (2x/7d) ou estão em descanso de 48h. Adicione outra âncora ou aguarde."
              : "Nenhuma âncora ativa cadastrada. Cadastre ao menos 1 número na Rede de Âncoras antes de rodar a Sonda Canário.",
          },
          { status: hasActive ? 409 : 400 }
        );
      }

      const targetJid =
        normalizeJid(anchor.phone) || `${anchor.phone.replace(/\D/g, "")}@s.whatsapp.net`;
      const probeText =
        CANARY_PROBE_MESSAGES[Math.floor(Math.random() * CANARY_PROBE_MESSAGES.length)];

      const sendRes = await channel.sendMessage(targetJid, probeText, instanceName);

      if (sendRes.ok) {
        if (sendRes.messageId) {
          await recordMessageAck({
            clientId,
            instanceName,
            messageId: sendRes.messageId,
            remoteJid: targetJid,
            ackLevel: "server_ack",
          }).catch(() => null);
        }
        await recordAnchorInteraction(clientId, anchor.id, instanceName).catch(() => null);
        await recordMetaTelemetryEvent(clientId, instanceName, {
          peerId: anchor.phone,
          isExternalOrAnchor: true,
          isSavedAnchor: anchor.savedInPhonebook,
          direction: "outbound",
          format: "text",
        }).catch(() => null);
      }

      const shadowban = await recordCanaryProbeResult(clientId, instanceName, Boolean(sendRes.ok));

      await logWarmupAction({
        client_id: clientId,
        sender_instance: instanceName,
        receiver_instance: anchor.phone,
        receiver_phone: anchor.phone,
        message_text: sendRes.ok
          ? `Sonda Canário enviada para âncora ${anchor.name} (+${anchor.phone}).`
          : `Sonda Canário falhou ao enviar para âncora ${anchor.name}: ${sendRes.error || "erro de envio"}.`,
        action_type: sendRes.ok ? "text" : "circuit_breaker",
        details: {
          canary_probe: true,
          anchor_id: anchor.id,
          ok: Boolean(sendRes.ok),
          message_id: sendRes.messageId || null,
        },
      }).catch(() => {});

      return NextResponse.json({
        success: true,
        ok: Boolean(sendRes.ok),
        probeOk: Boolean(sendRes.ok),
        anchor: { id: anchor.id, name: anchor.name, phone: anchor.phone },
        shadowban,
        error: sendRes.ok ? undefined : sendRes.error || "Falha no envio da Sonda Canário.",
      });
    }

    // Configurações globais do tenant
    if (body.type === "global_settings") {
      const { type: _unused, applyToAll, ...settings } = body;
      void _unused;
      const merged = await saveGlobalWarmupSettings(
        clientId,
        settings as Partial<GlobalWarmupSettings>,
        Boolean(applyToAll)
      );
      return NextResponse.json({ success: true, settings: merged });
    }

    return saveSingleConfig(clientId, body);
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    return NextResponse.json({ success: false, error: message }, { status: 500 });
  }
}

/**
 * PUT: mesma semântica do salvamento de chip único (a UI usa PUT).
 */
export async function PUT(req: NextRequest) {
  const auth = await requireClientId(req);
  if (!auth.ok) return auth.response;
  const denied = requireWarmupAdminAccess(auth);
  if (denied) return denied;

  try {
    const body = (await req.json()) as Record<string, unknown>;
    return saveSingleConfig(auth.clientId, body);
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    return NextResponse.json({ success: false, error: message }, { status: 500 });
  }
}

export async function PATCH(req: NextRequest) {
  const auth = await requireClientId(req);
  if (!auth.ok) return auth.response;
  const denied = requireWarmupAdminAccess(auth);
  if (denied) return denied;

  const clientId = auth.clientId;

  try {
    const { action } = (await req.json()) as { action?: unknown };
    const enabled = action === "enable_all";
    const result = await setWarmupEnabledForAll(clientId, enabled);

    return NextResponse.json({ success: true, enabled, updated: result.updated });
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    return NextResponse.json({ success: false, error: message }, { status: 500 });
  }
}
