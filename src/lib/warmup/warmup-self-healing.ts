import crypto from "crypto";
import { supabaseAdmin } from "@/lib/supabase_admin";
import { evolution } from "@/lib/evolution";
import {
  ensureProxyForInstance,
  fallbackInstanceToVps,
  getProxyPoolOverviewCache,
  testProxyEndpointConnectivity,
  type ProxyConnectivityProbe,
} from "@/lib/proxy-pool";
import { isTenantWarmupAdmin } from "./warmup-admin-guard";
import {
  ensureWarmupConfigsForTenant,
  isConnectedStatus,
  readTenantWarmupConfigs,
} from "./warmup-config-service";
import { isPermanentBanDisconnectReason, logWarmupAction } from "./warmup-engine";
import { checkProxyIpIntel, cleanupDeadWarmupGroups, hydrateChipProfile } from "./warmup-groups";
import { pruneMapToLimit } from "./warmup-phone-memory";
import {
  enterDefenseState,
  loadMetaChipState,
  markChipBannedPermanently,
} from "./meta-trust-engine";
import {
  evaluateShadowbanRisk,
  getLastAckTimestampMs,
  triggerCascadeGraphQuarantine,
} from "./chip-reputation-governor";

const SELF_HEALING_LOG_PREFIX = "warmup_self_healing_log_";
const SELF_HEALING_INTERVAL_MS = 10 * 60 * 1000;
const STUCK_RESTART_COOLDOWN_MS = 30 * 60 * 1000;
const DEAF_SESSION_THRESHOLD_MS = 30 * 60 * 1000;
const MAX_SELF_HEALING_ENTRIES = 30;

export interface SelfHealingActionRecord {
  id: string;
  instance_name: string;
  issue: string;
  resolution: string;
  status: "fixed" | "needs_attention";
  created_at: string;
}

export interface SelfHealingReport {
  skipped?: boolean;
  checkedChips: number;
  fixedCount: number;
  needsAttentionCount: number;
  actions: SelfHealingActionRecord[];
}

const _lastSelfHealingAt = new Map<string, number>();
const _lastRestartAttemptAt = new Map<string, number>();

export function resetSelfHealingForTests(): void {
  _lastSelfHealingAt.clear();
  _lastRestartAttemptAt.clear();
}

export async function readSelfHealingLog(clientId: string): Promise<SelfHealingActionRecord[]> {
  if (!clientId) return [];
  try {
    const { data } = await supabaseAdmin
      .from("app_settings")
      .select("value")
      .eq("key", `${SELF_HEALING_LOG_PREFIX}${clientId}`)
      .maybeSingle();
    if (!data?.value) return [];
    const parsed = JSON.parse(String(data.value));
    return Array.isArray(parsed) ? (parsed as SelfHealingActionRecord[]) : [];
  } catch {
    return [];
  }
}

async function appendSelfHealingLog(
  clientId: string,
  newActions: SelfHealingActionRecord[]
): Promise<void> {
  if (!clientId || newActions.length === 0) return;
  try {
    const existing = await readSelfHealingLog(clientId);
    const merged = [...newActions, ...existing].slice(0, MAX_SELF_HEALING_ENTRIES);
    await supabaseAdmin
      .from("app_settings")
      .upsert(
        {
          key: `${SELF_HEALING_LOG_PREFIX}${clientId}`,
          value: JSON.stringify(merged),
          updated_at: new Date().toISOString(),
        },
        { onConflict: "key" }
      );
  } catch {
    /* persistência best-effort */
  }
}

/**
 * Resolve a URL esperada do webhook lendo EXCLUSIVAMENTE das envs `NEXT_PUBLIC_APP_URL` / `APP_URL`
 * (ou `explicitBaseUrl` informado pelo chamador). NUNCA usa fallback hardcoded de outro deploy (M5).
 */
function resolveExpectedWebhookUrl(explicitBaseUrl?: string): string | null {
  const base = String(
    explicitBaseUrl ||
      process.env.NEXT_PUBLIC_APP_URL ||
      process.env.APP_URL ||
      ""
  )
    .trim()
    .replace(/\/$/, "");
  if (!base || !/^https?:\/\//i.test(base)) {
    return null;
  }
  return `${base}/api/webhooks/whatsapp`;
}

function makeAction(
  instanceName: string,
  issue: string,
  resolution: string,
  status: "fixed" | "needs_attention",
  nowIso: string
): SelfHealingActionRecord {
  return {
    id: `heal-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`,
    instance_name: instanceName,
    issue,
    resolution,
    status,
    created_at: nowIso,
  };
}

/**
 * Motor Autônomo de Auto-Cura do Aquecedor (exclusivo ADM):
 * Detecta e resolve sozinho problemas comuns sem intervenção manual:
 * 1. Sincroniza status real na Evolution API vs banco + auto-cadastra chips recém-escaneados;
 * 2. Verifica e repara webhook desconectado ou sem eventos críticos na Evolution;
 * 3. Detecta proxy morto/offline (rotacionando ou voltando para IP limpo da VPS) e colisão de proxy entre 2+ chips;
 * 4. Reinicia sessão presa em `connecting` (com cooldown anti-loop);
 * 5. Libera quarentena expirada, hidrata perfil faltante e limpa grupos inativos.
 */
export async function runWarmupSelfHealingForTenant(
  clientId: string,
  opts?: {
    force?: boolean;
    nowMs?: number;
    appBaseUrl?: string;
    proxyProbeFn?: ProxyConnectivityProbe;
  }
): Promise<SelfHealingReport> {
  const nowMs = opts?.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();

  if (!(await isTenantWarmupAdmin(clientId))) {
    return { skipped: true, checkedChips: 0, fixedCount: 0, needsAttentionCount: 0, actions: [] };
  }

  if (!opts?.force) {
    const last = _lastSelfHealingAt.get(clientId) || 0;
    if (nowMs - last < SELF_HEALING_INTERVAL_MS) {
      return { skipped: true, checkedChips: 0, fixedCount: 0, needsAttentionCount: 0, actions: [] };
    }
  }
  pruneMapToLimit(_lastSelfHealingAt, 500);
  _lastSelfHealingAt.set(clientId, nowMs);

  const actions: SelfHealingActionRecord[] = [];
  const probeFn = opts?.proxyProbeFn ?? testProxyEndpointConnectivity;
  const expectedWebhookUrl = resolveExpectedWebhookUrl(opts?.appBaseUrl);

  // 1. Garante auto-cadastro dos chips ADM conectados e leitura das configs atuais
  const ensured = await ensureWarmupConfigsForTenant(clientId);
  const { configs } = await readTenantWarmupConfigs(clientId);

  if (ensured.created.length > 0) {
    actions.push(
      makeAction(
        ensured.created.join(", "),
        "Novo chip ADM detectado",
        `Cadastrado e protegido com Escudo MMZap (${ensured.created.join(", ")}).`,
        "fixed",
        nowIso
      )
    );
  }

  // 2. Consulta status ao vivo e `disconnectionReasonCode` na Evolution API para reconciliar status preso e detectar ban 403
  const liveStatusByInst = new Map<string, string>();
  const liveDisconnectCodeByInst = new Map<string, number>();
  const liveDisconnectRawByInst = new Map<string, string>();
  try {
    if (typeof evolution.fetchInstances === "function") {
      const evoRaw = (await evolution.fetchInstances()) as
        | Array<Record<string, unknown>>
        | { instances?: Array<Record<string, unknown>>; data?: Array<Record<string, unknown>> };
      const evoList = Array.isArray(evoRaw)
        ? evoRaw
        : evoRaw?.instances || evoRaw?.data || [];
      for (const item of evoList) {
        const instObj = (item.instance as Record<string, unknown> | undefined) || {};
        const name = String(instObj.instanceName || instObj.name || item.name || item.instanceName || "").trim();
        if (!name) continue;
        const st = String(
          item.connectionStatus || instObj.connectionStatus || instObj.state || item.state || ""
        ).toLowerCase();
        if (st) liveStatusByInst.set(name, st);

        const rawReasonCode =
          item.disconnectionReasonCode ??
          instObj.disconnectionReasonCode ??
          null;
        if (rawReasonCode !== null && rawReasonCode !== undefined && rawReasonCode !== "") {
          const parsedCode = Number(rawReasonCode);
          if (Number.isFinite(parsedCode)) {
            liveDisconnectCodeByInst.set(name, parsedCode);
          }
        }
        const rawDisconnObj =
          item.disconnectionObject ??
          instObj.disconnectionObject ??
          null;
        if (rawDisconnObj) {
          liveDisconnectRawByInst.set(
            name,
            typeof rawDisconnObj === "string" ? rawDisconnObj : JSON.stringify(rawDisconnObj)
          );
        }
      }
    }
  } catch {
    /* Evolution momentaneamente indisponível */
  }

  const connInstances = new Set<string>([
    ...ensured.connections.map((c) => c.instance_name),
    ...Object.keys(configs),
  ]);
  const instanceList = Array.from(connInstances).filter(Boolean);
  if (instanceList.length === 0) {
    return { checkedChips: 0, fixedCount: 0, needsAttentionCount: 0, actions: [] };
  }

  // Lê provider_config de channel_connections para preservar/provisionar webhook_secret existente ao reparar
  const webhookSecretByInst = new Map<string, string>();
  const providerConfigByInst = new Map<string, Record<string, unknown>>();
  try {
    const { data: connRows } = await supabaseAdmin
      .from("channel_connections")
      .select("instance_name, status, provider_config")
      .eq("client_id", clientId);
    for (const row of (connRows || []) as Array<{
      instance_name?: string;
      status?: string;
      provider_config?: Record<string, unknown> | null;
    }>) {
      if (!row?.instance_name) continue;
      const pCfg = (row.provider_config && typeof row.provider_config === "object"
        ? { ...row.provider_config }
        : {}) as Record<string, unknown>;
      providerConfigByInst.set(row.instance_name, pCfg);
      const secret = pCfg.webhook_secret;
      if (typeof secret === "string" && secret.trim()) {
        webhookSecretByInst.set(row.instance_name, secret.trim());
      }
      const live = liveStatusByInst.get(row.instance_name);
      if (live && isConnectedStatus(live) && !isConnectedStatus(row.status)) {
        await supabaseAdmin
          .from("channel_connections")
          .update({ status: "open" })
          .eq("client_id", clientId)
          .eq("instance_name", row.instance_name);
        actions.push(
          makeAction(
            row.instance_name,
            "Status preso como desconectado no painel",
            "Sincronizado automaticamente para conectado com base na Evolution.",
            "fixed",
            nowIso
          )
        );
      }
    }
  } catch {
    /* ignore */
  }

  // 3. Verifica e auto-repara Webhooks na Evolution + coleta proxies ao vivo para checar colisão/saúde
  // Colisão indexada pelo HOST/IP (não host:port) para capturar múltiplos chips no mesmo IP em portas distintas
  const proxyHoldersByHost = new Map<string, string[]>();
  const proxyDetailsByInst = new Map<
    string,
    { enabled: boolean; host: string; port: number; protocol: "http" | "https" | "socks4" | "socks5"; username: string; password: string }
  >();

  const poolOverview = await getProxyPoolOverviewCache().catch(() => ({ hasPool: false, brHosts: new Set<string>() }));

  for (const inst of instanceList) {
    const cfg = configs[inst];
    const connRow = ensured.connections.find((c) => c.instance_name === inst);
    const live = liveStatusByInst.get(inst) || connRow?.status || "";
    const disconnectCode = liveDisconnectCodeByInst.get(inst);
    const disconnectRaw = liveDisconnectRawByInst.get(inst) || "";

    const metaState = await loadMetaChipState(clientId, inst, {
      config: cfg,
      connectionStatus: live,
      lastBanReason: disconnectCode === 403 ? `403 Forbidden (${disconnectRaw})` : undefined,
      nowMs,
    });

    // 3.0 Detecção imediata de Banimento 403 na Evolution -> D4_RETIRED_BANNED permanente + STOP reinicializações!
    const detected403Ban =
      disconnectCode === 403 ||
      (live === "close" && isPermanentBanDisconnectReason(disconnectRaw));

    if (detected403Ban && (!metaState.permanentlyBanned || metaState.fsmState !== "D4_RETIRED_BANNED")) {
      const banReason = `Evolution disconnectionReasonCode=403 (${disconnectRaw || "Forbidden"})`;
      await markChipBannedPermanently(clientId, inst, banReason, nowIso).catch(() => null);
      await triggerCascadeGraphQuarantine({
        clientId,
        bannedInstanceName: inst,
        reason: banReason,
        nowMs,
      }).catch(() => null);
      actions.push(
        makeAction(
          inst,
          "Banimento 403 Forbidden detectado na Evolution API",
          "Chip marcado permanentemente como D4_RETIRED_BANNED (reinicializações bloqueadas e isolamento de grafo acionado).",
          "needs_attention",
          nowIso
        )
      );
      continue;
    }

    const isPermanentlyBanned =
      detected403Ban ||
      metaState.permanentlyBanned ||
      metaState.fsmState === "D4_RETIRED_BANNED" ||
      Boolean(cfg?.permanently_banned);

    if (isPermanentlyBanned) {
      // Nunca reinicia, nunca libera quarentena nem hidrata chip banido D4!
      continue;
    }

    // 3a. Sessão travada em `connecting` fora de quarentena/reabilitação/ban 401-403
    if (
      live === "connecting" &&
      disconnectCode !== 401 &&
      disconnectCode !== 403 &&
      cfg &&
      !cfg.is_quarantined &&
      cfg.career_mode !== "rehab" &&
      metaState.fsmState !== "D2_REHAB" &&
      metaState.fsmState !== "D3_QUARANTINED"
    ) {
      const lastRestart = _lastRestartAttemptAt.get(inst) || 0;
      if (nowMs - lastRestart >= STUCK_RESTART_COOLDOWN_MS && typeof evolution.restartInstance === "function") {
        _lastRestartAttemptAt.set(inst, nowMs);
        pruneMapToLimit(_lastRestartAttemptAt, 500);
        try {
          await evolution.restartInstance(inst);
          actions.push(
            makeAction(
              inst,
              "Sessão presa em 'conectando'",
              "Instância reiniciada automaticamente para restabelecer conexão.",
              "fixed",
              nowIso
            )
          );
        } catch {
          actions.push(
            makeAction(
              inst,
              "Sessão desconectada/aguardando leitura de QR",
              "Escaneie novamente o QR Code em WhatsApp para religar este chip.",
              "needs_attention",
              nowIso
            )
          );
        }
      }
    }

    // 3a-bis. Deaf Session Watchdog (socket `open` porém "surdo": 0 ACKs/eventos em > 30 min de atividade)
    if (
      isConnectedStatus(live) &&
      cfg &&
      !cfg.is_quarantined &&
      cfg.mmzap_browser_status !== "running"
    ) {
      const shadow = await evaluateShadowbanRisk(clientId, inst, nowMs).catch(() => null);
      const lastAckMs = await getLastAckTimestampMs(clientId, inst).catch(() => null);
      const lastActMs = cfg.last_activity_at ? new Date(cfg.last_activity_at).getTime() : NaN;
      const hasActiveTraffic = (shadow?.sent2h || 0) >= 3;
      const zeroDelivered = (shadow?.delivered2h || 0) === 0;
      const ackSilentOver30m =
        lastAckMs === null
          ? Number.isFinite(lastActMs) && nowMs - lastActMs >= DEAF_SESSION_THRESHOLD_MS
          : nowMs - lastAckMs >= DEAF_SESSION_THRESHOLD_MS;

      if (hasActiveTraffic && zeroDelivered && ackSilentOver30m) {
        const lastRestart = _lastRestartAttemptAt.get(inst) || 0;
        if (nowMs - lastRestart >= STUCK_RESTART_COOLDOWN_MS && typeof evolution.restartInstance === "function") {
          _lastRestartAttemptAt.set(inst, nowMs);
          pruneMapToLimit(_lastRestartAttemptAt, 500);
          try {
            await evolution.restartInstance(inst);
            actions.push(
              makeAction(
                inst,
                "Deaf Session Watchdog: socket aberto sem ACKs há > 30 min com envios ativos",
                "Refresh controlado da sessão executado para restabelecer recebimento de ACKs.",
                "fixed",
                nowIso
              )
            );
          } catch {
            actions.push(
              makeAction(
                inst,
                "Deaf Session Watchdog: socket aberto porém sem ACKs há > 30 min",
                "Verifique o proxy/sessão Baileys e execute uma sonda canário manual.",
                "needs_attention",
                nowIso
              )
            );
          }
        } else {
          actions.push(
            makeAction(
              inst,
              "Deaf Session Watchdog: 0 ACKs em > 30 min de atividade",
              "Sessão em observação (cooldown de reinício ativo). Acompanhe taxa de entrega.",
              "needs_attention",
              nowIso
            )
          );
        }
      }
    }

    // 3b. Verificação e reparo automático do Webhook (essencial para MMZap, grupos e feedback de entrega)
    if (typeof evolution.findWebhook === "function" && typeof evolution.setWebhook === "function") {
      if (!expectedWebhookUrl) {
        actions.push(
          makeAction(
            inst,
            "NEXT_PUBLIC_APP_URL / APP_URL não configurada",
            "Defina NEXT_PUBLIC_APP_URL ou APP_URL no ambiente para o self-healing conseguir reconfigurar webhooks com segurança.",
            "needs_attention",
            nowIso
          )
        );
      } else {
        try {
          const wh = (await evolution.findWebhook(inst)) as {
            enabled?: boolean;
            url?: string;
            events?: string[];
            headers?: Record<string, string>;
          } | null;
          const events = Array.isArray(wh?.events) ? wh.events.map((e) => String(e).toUpperCase()) : [];
          const hasUpsert = events.includes("MESSAGES_UPSERT");
          const hasUpdate = events.includes("MESSAGES_UPDATE");
          const hasConn = events.includes("CONNECTION_UPDATE");
          const urlOk = Boolean(wh?.url && wh.url.includes("/api/webhooks/whatsapp"));
          if (!wh?.enabled || !urlOk || !hasUpsert || !hasUpdate || !hasConn) {
            let effectiveSecret =
              webhookSecretByInst.get(inst) ||
              wh?.headers?.["x-webhook-secret"] ||
              wh?.headers?.["X-Webhook-Secret"] ||
              null;

            // Se não houver secret salvo, provisiona um secret seguro e persiste em channel_connections
            // para evitar 401 no strict auth do webhook!
            if (!effectiveSecret) {
              effectiveSecret = crypto.randomBytes(24).toString("hex");
              webhookSecretByInst.set(inst, effectiveSecret);
              const curCfg = providerConfigByInst.get(inst) || {};
              const nextCfg = { ...curCfg, webhook_secret: effectiveSecret };
              providerConfigByInst.set(inst, nextCfg);
              await supabaseAdmin
                .from("channel_connections")
                .update({ provider_config: nextCfg })
                .eq("client_id", clientId)
                .eq("instance_name", inst);
            }

            await evolution.setWebhook(expectedWebhookUrl, inst, effectiveSecret);
            actions.push(
              makeAction(
                inst,
                "Webhook ausente ou sem eventos críticos na Evolution",
                "Webhook reconfigurado automaticamente (MESSAGES_UPSERT + MESSAGES_UPDATE + CONNECTION_UPDATE) preservando secret.",
                "fixed",
                nowIso
              )
            );
          }
        } catch {
          /* ignora se Evolution não responder */
        }
      }
    }

    // 3c. Coleta proxy ao vivo do chip
    if (typeof evolution.findProxy === "function") {
      try {
        const px = (await evolution.findProxy(inst)) as {
          enabled?: boolean;
          host?: string;
          port?: string | number;
          protocol?: string;
          username?: string;
          password?: string;
        } | null;
        if (px?.enabled && px.host && px.port) {
          const normalizedHost = String(px.host).trim().toLowerCase();
          const holders = proxyHoldersByHost.get(normalizedHost) || [];
          holders.push(inst);
          proxyHoldersByHost.set(normalizedHost, holders);
          const protocol = (["http", "https", "socks4", "socks5"].includes(String(px.protocol || ""))
            ? px.protocol
            : "http") as "http" | "https" | "socks4" | "socks5";
          proxyDetailsByInst.set(inst, {
            enabled: true,
            host: String(px.host),
            port: Number(px.port),
            protocol,
            username: String(px.username || ""),
            password: String(px.password || ""),
          });
        }
      } catch {
        /* ignore */
      }
    }

    // 3d. Libera quarentena expirada (NUNCA para D4_RETIRED_BANNED / ban 403!) e transiciona para D2_REHAB controlado
    const quarantineWas403 = isPermanentBanDisconnectReason(cfg?.quarantine_reason);
    if (
      cfg?.is_quarantined &&
      !quarantineWas403 &&
      cfg.quarantine_until &&
      new Date(cfg.quarantine_until).getTime() <= nowMs
    ) {
      const nextHealth = Math.min(45, Math.max(35, cfg.health_score || 40));
      await supabaseAdmin
        .from("whatsapp_warmup_configs")
        .update({
          is_quarantined: false,
          quarantine_reason: null,
          health_score: nextHealth,
          error_count_today: 0,
          career_mode: "rehab",
          rehab_until: new Date(nowMs + 48 * 3_600_000).toISOString(),
          updated_at: nowIso,
        })
        .eq("client_id", clientId)
        .eq("instance_name", inst);
      await enterDefenseState(
        clientId,
        inst,
        "D2_REHAB",
        "Quarentena D3 expirada — reabilitação controlada de 48h (somente inbound/âncoras).",
        48,
        nowIso
      ).catch(() => null);
      actions.push(
        makeAction(
          inst,
          "Quarentena preventiva D3 concluída",
          `Chip movido para reabilitação controlada D2_REHAB (48h, saúde ${nextHealth}%, apenas inbound/âncoras).`,
          "fixed",
          nowIso
        )
      );
    }

    const canHydrateInState =
      metaState.fsmState !== "S0_PREFLIGHT" &&
      metaState.fsmState !== "S1_QR_QUARANTINE" &&
      metaState.fsmState !== "D2_REHAB" &&
      metaState.fsmState !== "D3_QUARANTINED" &&
      metaState.fsmState !== "D4_RETIRED_BANNED";

    if (
      cfg &&
      !cfg.profile_hydrated &&
      !cfg.is_quarantined &&
      cfg.mmzap_browser_status !== "running" &&
      canHydrateInState &&
      isConnectedStatus(live)
    ) {
      void hydrateChipProfile(clientId, inst).catch(() => {});
    }
  }

  // 4. Resolve proxies mortos, audita geo/ASN honesto e impede colisão anti-dominó (proxy compartilhado ou VPS compartilhada)
  const directVpsChips: string[] = [];
  for (const inst of instanceList) {
    const connRow = ensured.connections.find((c) => c.instance_name === inst);
    const live = liveStatusByInst.get(inst) || connRow?.status || "";
    if (isConnectedStatus(live) && !proxyDetailsByInst.has(inst)) {
      directVpsChips.push(inst);
    }
  }

  const isTestEnv = process.env.VITEST === "true" || process.env.NODE_ENV === "test";
  const PROXY_PROBE_TIMEOUT_MS = 5500;
  const isChipMmzapRunning = (instName: string): boolean =>
    configs[instName]?.mmzap_browser_status === "running";

  let allowVpsFallback = false;
  try {
    const proxyPoolMod = await import("@/lib/proxy-pool");
    if (typeof proxyPoolMod.getProxyPoolSettings === "function") {
      const poolSettings = await proxyPoolMod.getProxyPoolSettings();
      allowVpsFallback = Boolean(poolSettings?.allowVpsFallback);
    }
  } catch {
    allowVpsFallback = false;
  }

  for (const [inst, px] of proxyDetailsByInst.entries()) {
    // Imunidade estrita MMZap: NUNCA sondar/rotacionar/remover proxy com Chromium MMZap em execução
    if (isChipMmzapRunning(inst)) {
      continue;
    }

    const proxyInput = {
      host: px.host,
      port: px.port,
      protocol: px.protocol,
      username: px.username,
      password: px.password,
    };

    // Timeout >= 5000ms + exigência de 2 falhas consecutivas protege proxies residenciais/4G BR de rotação falsa
    let probe = await probeFn(proxyInput, PROXY_PROBE_TIMEOUT_MS).catch((err: unknown) => ({
      ok: false,
      error: err instanceof Error ? err.message : "Timeout no proxy",
    }));

    if (!probe.ok) {
      await new Promise((r) => setTimeout(r, isTestEnv ? 5 : 1200));
      probe = await probeFn(proxyInput, PROXY_PROBE_TIMEOUT_MS).catch((err: unknown) => ({
        ok: false,
        error: err instanceof Error ? err.message : "Timeout no proxy",
      }));
    }

    if (!probe.ok) {
      if (poolOverview.hasPool) {
        const res = await ensureProxyForInstance({
          instanceName: inst,
          clientId,
          reason: "rotation",
          forWarmup: true,
          probeFn,
        });
        if (res.ok && res.usedVpsFallback) {
          directVpsChips.push(inst);
        }
        const rotatedToPool = Boolean(res.ok && res.mode === "pool_assigned");
        const migratedToVps = Boolean(res.ok && res.usedVpsFallback);
        const resolution = rotatedToPool
          ? `Proxy trocado automaticamente para ${res.host || "novo IP limpo do pool"}.`
          : migratedToVps
            ? "Pool sem reservas no momento — chip migrado com segurança para o IP padrão da VPS."
            : `Falha ao rotacionar proxy (${res.reason || "pool sem reservas disponíveis e fallback VPS desabilitado"}). Importe novos proxies BR no pool.`;
        actions.push(
          makeAction(
            inst,
            `Proxy ${px.host}:${px.port} offline (${probe.error || "falha"})`,
            resolution,
            rotatedToPool || migratedToVps ? "fixed" : "needs_attention",
            nowIso
          )
        );
      } else if (allowVpsFallback) {
        await fallbackInstanceToVps(inst, clientId, `Auto-cura: proxy ${px.host}:${px.port} offline`);
        directVpsChips.push(inst);
        actions.push(
          makeAction(
            inst,
            `Proxy ${px.host}:${px.port} falhou no teste`,
            "Proxy defeituoso removido automaticamente para proteger a conexão (operando no IP da VPS).",
            "fixed",
            nowIso
          )
        );
      } else {
        actions.push(
          makeAction(
            inst,
            `Proxy ${px.host}:${px.port} falhou no teste`,
            "Proxy offline e fallback automático para IP da VPS está desabilitado (anti-dominó). Suba um novo proxy BR residencial no pool.",
            "needs_attention",
            nowIso
          )
        );
      }
      continue;
    }

    // Higiene honesta de Geo/ASN (cached 6h via ip-api, sem pular hosts do pool)
    const intel = await checkProxyIpIntel(px.host).catch(() => null);
    if (intel?.countryCode && intel.countryCode !== "BR") {
      actions.push(
        makeAction(
          inst,
          `Proxy estrangeiro (${intel.country || intel.countryCode}) em chip +55`,
          "Substitua por um proxy residencial/ISP brasileiro para reduzir risco de bloqueio geográfico.",
          "needs_attention",
          nowIso
        )
      );
    } else if (intel?.hosting) {
      actions.push(
        makeAction(
          inst,
          `Proxy datacenter/ASN detectado (${intel.isp || px.host})`,
          "IPs de datacenter aumentam quedas 428 e risco de restrição; prefira proxy residencial/4G BR.",
          "needs_attention",
          nowIso
        )
      );
    }
  }

  for (const [host, holders] of proxyHoldersByHost.entries()) {
    if (holders.length <= 1) continue;
    // Prioriza manter intacto qualquer chip com MMZap Browser em execução (`running`)
    const orderedHolders = [...holders].sort((a, b) => {
      const aRun = isChipMmzapRunning(a) ? 0 : 1;
      const bRun = isChipMmzapRunning(b) ? 0 : 1;
      return aRun - bRun;
    });

    if (poolOverview.hasPool) {
      for (const secondaryInst of orderedHolders.slice(1)) {
        if (isChipMmzapRunning(secondaryInst)) {
          actions.push(
            makeAction(
              secondaryInst,
              `Colisão de IP detectada (${orderedHolders.join(" e ")} no host ${host})`,
              "Rotação adiada porque ambos os chips possuem sessão MMZap em execução.",
              "needs_attention",
              nowIso
            )
          );
          continue;
        }
        const rot = await ensureProxyForInstance({
          instanceName: secondaryInst,
          clientId,
          reason: "rotation",
          forWarmup: true,
          probeFn,
        });
        if (rot.ok && rot.usedVpsFallback) {
          directVpsChips.push(secondaryInst);
        }
        const rotatedToPool = Boolean(rot.ok && rot.mode === "pool_assigned");
        const migratedToVps = Boolean(rot.ok && rot.usedVpsFallback);
        actions.push(
          makeAction(
            secondaryInst,
            `Colisão de IP detectada (${orderedHolders.join(" e ")} no host ${host})`,
            rotatedToPool
              ? `Isolado automaticamente para proxy exclusivo (${rot.host || "pool BR"}).`
              : migratedToVps
                ? "Pool esgotado ao isolar — movido temporariamente para IP da VPS até importar novos proxies."
                : `Colisão de IP não isolada (${rot.reason || "pool esgotado e fallback VPS bloqueado"}). Importe novos proxies BR.`,
            rotatedToPool ? "fixed" : "needs_attention",
            nowIso
          )
        );
      }
    } else {
      actions.push(
        makeAction(
          orderedHolders.join(", "),
          `Mesmo IP de proxy (${host}) usado em ${orderedHolders.length} chips ADM`,
          "Importe um arquivo .txt de proxies BR em Configurações/WhatsApp para o sistema isolar 1 IP por chip automaticamente.",
          "needs_attention",
          nowIso
        )
      );
    }
  }

  // Anti-dominó na VPS: se 2+ chips conectados estiverem compartilhando o IP direto da VPS
  const uniqueVpsChips = Array.from(new Set(directVpsChips)).sort((a, b) => {
    const aRun = isChipMmzapRunning(a) ? 0 : 1;
    const bRun = isChipMmzapRunning(b) ? 0 : 1;
    return aRun - bRun;
  });
  if (uniqueVpsChips.length >= 2) {
    const remainingOnVps: string[] = [uniqueVpsChips[0]];
    if (poolOverview.hasPool) {
      for (const extraChip of uniqueVpsChips.slice(1)) {
        if (isChipMmzapRunning(extraChip)) {
          remainingOnVps.push(extraChip);
          continue;
        }
        const isolated = await ensureProxyForInstance({
          instanceName: extraChip,
          clientId,
          reason: "warmup",
          forWarmup: true,
          probeFn,
        }).catch(() => ({ ok: false, mode: "vps_fallback" as const, usedVpsFallback: true, host: undefined }));
        if (isolated.ok && isolated.mode === "pool_assigned") {
          actions.push(
            makeAction(
              extraChip,
              `Anti-dominó VPS: ${uniqueVpsChips.length} chips no mesmo IP da VPS`,
              `Chip isolado automaticamente para proxy exclusivo (${isolated.host || "pool BR"}).`,
              "fixed",
              nowIso
            )
          );
        } else {
          remainingOnVps.push(extraChip);
        }
      }
    } else {
      remainingOnVps.push(...uniqueVpsChips.slice(1));
    }

    if (remainingOnVps.length >= 2) {
      actions.push(
        makeAction(
          remainingOnVps.join(", "),
          `Risco anti-dominó: ${remainingOnVps.length} chips operando no mesmo IP da VPS`,
          "Adicione proxies residenciais BR dedicados (1 IP por chip) para isolar a reputação da frota.",
          "needs_attention",
          nowIso
        )
      );
    }
  }

  // 5. Auto-limpeza de grupos mortos (>5 dias silenciosos)
  try {
    const cleanup = await cleanupDeadWarmupGroups(clientId, nowMs, 120);
    if (cleanup.leftGroups > 0) {
      actions.push(
        makeAction(
          "grupos",
          `${cleanup.leftGroups} grupo(s) silencioso(s) há mais de 5 dias`,
          "Chips removidos automaticamente dos grupos mortos para manter higiene da conta.",
          "fixed",
          nowIso
        )
      );
    }
  } catch {
    /* ignore */
  }

  await appendSelfHealingLog(clientId, actions);

  for (const act of actions.filter((a) => a.status === "fixed").slice(0, 3)) {
    await logWarmupAction({
      client_id: clientId,
      sender_instance: act.instance_name,
      receiver_instance: "self_healing",
      message_text: `🛠️ Auto-Cura: ${act.issue} → ${act.resolution}`,
      action_type: "system",
    }).catch(() => {});
  }

  return {
    skipped: false,
    checkedChips: instanceList.length,
    fixedCount: actions.filter((a) => a.status === "fixed").length,
    needsAttentionCount: actions.filter((a) => a.status === "needs_attention").length,
    actions,
  };
}
