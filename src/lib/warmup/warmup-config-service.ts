/**
 * Fonte única de verdade das configurações de aquecimento.
 *
 * Regras de precedência:
 * - Se a tabela `whatsapp_warmup_configs` existir, ela é a ÚNICA fonte.
 * - `app_settings` só é usado quando a tabela não existe (banco antigo/sem migration).
 *
 * Motivo: antes o worker caía em `app_settings` quando todas as configs da tabela
 * estavam desligadas, religando chips que o usuário havia pausado.
 */

import { supabaseAdmin } from "@/lib/supabase_admin";
import { WHATSAPP_PROVIDERS, isInstagramProvider } from "@/lib/providers/types";
import {
  DEFAULT_MMZAP_GOVERNOR_SETTINGS,
  PURPOSE_METADATA,
  STAGE_DEFAULTS,
  type ChipCohort,
  type ExternalWarmupMode,
  type MmzapGovernorSettings,
  type WarmupCareerMode,
  type WarmupConfig,
  type WarmupPurpose,
  type WarmupStage,
} from "./warmup-types";
import {
  applyPhoneMemoryToNewConfig,
  findPhoneMemory,
  mapWithConcurrency,
  pruneMapToLimit,
  reconcileWarmupIdentityByPhone,
  savePhoneMemoryFromConfig,
} from "./warmup-phone-memory";
import { ensureProxyForInstance, getProxyPoolOverviewCache } from "@/lib/proxy-pool";
import { isTenantWarmupAdmin, listAdminClientIds } from "./warmup-admin-guard";
import {
  createDefaultPreflightChecklist,
  saveMetaChipState,
} from "./meta-trust-engine";

async function ensureWarmupProxyBestEffort(clientId: string, instanceName: string): Promise<void> {
  try {
    const overview = await getProxyPoolOverviewCache();
    if (!overview.hasPool) return;
    await ensureProxyForInstance({
      instanceName,
      clientId,
      reason: "warmup",
      forWarmup: true,
    });
  } catch {
    // non-fatal: fail-open para IP padrão da VPS
  }
}

export type WarmupConfigSource = "table" | "settings";

export interface TenantConnection {
  instance_name: string;
  status: string;
  phone_number: string | null;
  provider?: string | null;
}

const DEFAULT_WHATSAPP_PROVIDERS = ["evolution", "evolution_go", "whatsapp_cloud"] as const;

function getWhatsappProviderList(): string[] {
  return Array.isArray(WHATSAPP_PROVIDERS) && WHATSAPP_PROVIDERS.length > 0
    ? [...WHATSAPP_PROVIDERS]
    : [...DEFAULT_WHATSAPP_PROVIDERS];
}

function isWhatsappProviderSafe(provider: string | null | undefined): boolean {
  const raw = String(provider || "").trim().toLowerCase();
  if (!raw) return true; // default do schema é 'evolution'
  if (typeof isInstagramProvider === "function" && isInstagramProvider(raw)) return false;
  if (raw.startsWith("instagram")) return false;
  return getWhatsappProviderList().includes(raw);
}

export interface GlobalWarmupSettings {
  ai_model: string;
  ai_theme: string;
  allowed_start_hour: number;
  allowed_end_hour: number;
  min_interval_seconds: number;
  max_interval_seconds: number;
  min_typing_seconds: number;
  max_typing_seconds: number;
  enable_typing: boolean;
  enable_blue_ticks: boolean;
  enable_reactions: boolean;
  enable_audio: boolean;
  enable_vcard: boolean;
  enable_status_posts: boolean;
  stage_auto_progress: boolean;
  continuous_warmup: boolean;
  auto_warmup_new_chips: boolean;
  custom_prompt: string;
  daily_owner_summary_enabled: boolean;
  daily_owner_summary_phone: string;
  default_profile_avatar_urls: string;
}

export const DEFAULT_GLOBAL_WARMUP_SETTINGS: GlobalWarmupSettings = {
  ai_model: "auto:free",
  ai_theme: "dia_a_dia",
  allowed_start_hour: 8,
  allowed_end_hour: 21,
  min_interval_seconds: 90,
  max_interval_seconds: 300,
  min_typing_seconds: 3,
  max_typing_seconds: 8,
  enable_typing: true,
  enable_blue_ticks: true,
  enable_reactions: true,
  enable_audio: true,
  enable_vcard: true,
  enable_status_posts: true,
  stage_auto_progress: true,
  continuous_warmup: true,
  auto_warmup_new_chips: true,
  custom_prompt: "",
  daily_owner_summary_enabled: false,
  daily_owner_summary_phone: "",
  default_profile_avatar_urls: "",
};

/**
 * Campos que o usuário pode alterar pela UI/API.
 * Contadores e campos do motor (sent_today, health_score, days_active, etc.)
 * NUNCA são aceitos de fora.
 */
export const WARMUP_EDITABLE_FIELDS = [
  "enabled",
  "stage",
  "stage_auto_progress",
  "purpose",
  "daily_target",
  "min_interval_seconds",
  "max_interval_seconds",
  "min_typing_seconds",
  "max_typing_seconds",
  "allowed_start_hour",
  "allowed_end_hour",
  "ai_model",
  "ai_theme",
  "custom_prompt",
  "enable_typing",
  "enable_blue_ticks",
  "enable_reactions",
  "enable_audio",
  "enable_vcard",
  "enable_status_posts",
  "continuous_warmup",
  "group_auto_join",
  "swarm_active",
  "max_groups_per_chip",
  "career_mode",
  "external_warmup_mode",
  "internal_groups_enabled",
  "mmzap_browser_enabled",
  "mmzap_max_sends_override",
  "cohort",
] as const;

type WarmupEditableField = (typeof WARMUP_EDITABLE_FIELDS)[number];
export type WarmupConfigPatch = Partial<Pick<WarmupConfig, WarmupEditableField>>;

const CONNECTED_STATUSES = new Set(["open", "connected", "connected_open"]);

export function isConnectedStatus(status?: string | null): boolean {
  if (!status) return false;
  return CONNECTED_STATUSES.has(String(status).trim().toLowerCase());
}

function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, Math.round(parsed)));
}

/**
 * Higieniza o patch vindo do cliente, mantendo apenas campos editáveis e
 * aplicando limites numéricos. Impede que a UI sobrescreva contadores internos.
 */
export function sanitizeWarmupPatch(input: Record<string, unknown>): WarmupConfigPatch {
  const patch: WarmupConfigPatch = {};

  for (const field of WARMUP_EDITABLE_FIELDS) {
    if (!(field in input)) continue;
    const raw = input[field];

    switch (field) {
      case "stage": {
        patch.stage = clampInt(raw, 1, 4, 1) as WarmupStage;
        break;
      }
      case "purpose": {
        const value = String(raw ?? "");
        patch.purpose = (
          ["contingency", "inbound", "outbound"].includes(value) ? value : "contingency"
        ) as WarmupPurpose;
        break;
      }
      case "cohort": {
        const value = String(raw ?? "");
        if (["virgin", "warm_existing", "veteran"].includes(value)) {
          patch.cohort = value as ChipCohort;
        }
        break;
      }
      case "career_mode": {
        const value = String(raw ?? "");
        if (["maturing", "production_light", "maintenance", "rehab"].includes(value)) {
          patch.career_mode = value as WarmupCareerMode;
        }
        break;
      }
      case "external_warmup_mode": {
        const value = String(raw ?? "");
        if (["off", "receive_only", "hybrid_quarantine"].includes(value)) {
          patch.external_warmup_mode = value as ExternalWarmupMode;
        }
        break;
      }
      case "daily_target":
        patch.daily_target = clampInt(raw, 1, 200, 10);
        break;
      case "min_interval_seconds":
        patch.min_interval_seconds = clampInt(raw, 30, 3600, 90);
        break;
      case "max_interval_seconds":
        patch.max_interval_seconds = clampInt(raw, 30, 3600, 300);
        break;
      case "min_typing_seconds":
        patch.min_typing_seconds = clampInt(raw, 1, 60, 3);
        break;
      case "max_typing_seconds":
        patch.max_typing_seconds = clampInt(raw, 1, 60, 8);
        break;
      case "allowed_start_hour":
        patch.allowed_start_hour = clampInt(raw, 0, 23, 8);
        break;
      case "allowed_end_hour":
        patch.allowed_end_hour = clampInt(raw, 1, 24, 21);
        break;
      case "max_groups_per_chip":
        patch.max_groups_per_chip = clampInt(raw, 0, 100, 10);
        break;
      case "mmzap_max_sends_override":
        patch.mmzap_max_sends_override =
          raw === null || raw === undefined || raw === "" ? null : clampInt(raw, 0, 50, 4);
        break;
      case "ai_model":
        patch.ai_model = String(raw ?? "fallback").trim() || "fallback";
        break;
      case "ai_theme":
        patch.ai_theme = String(raw ?? "dia_a_dia").trim() || "dia_a_dia";
        break;
      case "custom_prompt":
        patch.custom_prompt =
          raw === null || raw === undefined || raw === "" ? null : String(raw);
        break;
      default:
        if (field === "enabled" || field === "stage_auto_progress" || field === "continuous_warmup" ||
          field === "enable_typing" || field === "enable_blue_ticks" || field === "enable_reactions" ||
          field === "enable_audio" || field === "enable_vcard" || field === "enable_status_posts" ||
          field === "group_auto_join" || field === "swarm_active" || field === "internal_groups_enabled" ||
          field === "mmzap_browser_enabled") {
          (patch as Record<string, unknown>)[field] = Boolean(raw);
        }
        break;
    }
  }

  if (patch.min_interval_seconds !== undefined && patch.max_interval_seconds !== undefined) {
    if (patch.max_interval_seconds < patch.min_interval_seconds) {
      patch.max_interval_seconds = patch.min_interval_seconds;
    }
  }
  if (patch.min_typing_seconds !== undefined && patch.max_typing_seconds !== undefined) {
    if (patch.max_typing_seconds < patch.min_typing_seconds) {
      patch.max_typing_seconds = patch.min_typing_seconds;
    }
  }

  return patch;
}

function isMissingTableError(error: unknown): boolean {
  const code = String((error as { code?: string } | null)?.code || "");
  if (["42P01", "PGRST205"].includes(code)) return true;
  const message = String((error as { message?: string } | null)?.message || "").toLowerCase();
  return (
    (message.includes("relation") && message.includes("does not exist")) ||
    message.includes("could not find the table")
  );
}

function isMissingColumnError(error: unknown): boolean {
  const code = String((error as { code?: string } | null)?.code || "");
  if (["42703", "PGRST204"].includes(code)) return true;
  const message = String((error as { message?: string } | null)?.message || "").toLowerCase();
  return message.includes("column") && (message.includes("does not exist") || message.includes("could not find"));
}

const MIGRATION_031_WARMUP_COLS = new Set([
  "career_mode",
  "rehab_until",
  "cold_outreach_locked_until",
  "external_warmup_mode",
  "external_warmup_inbound_today",
  "external_warmup_inbound_total",
  "external_warmup_last_at",
  "external_mmzap_sent_today",
  "external_mmzap_sent_total",
  "mmzap_browser_enabled",
  "mmzap_browser_status",
  "mmzap_shift_started_at",
  "mmzap_last_shift_ended_at",
  "mmzap_minutes_today",
  "mmzap_shifts_today",
  "mmzap_max_sends_override",
  "mmzap_proxy_endpoint",
  "mmzap_last_error",
  "internal_groups_enabled",
]);

const MIGRATION_036_WARMUP_COLS = new Set([
  "cohort",
  "meta_fsm_state",
  "meta_trust_index",
  "qr_paired_at",
  "last_phone_checkin_at",
  "outbound_ramp_step",
  "outbound_ramp_step_since",
  "status_cooldown_until",
  "permanently_banned",
  "banned_at",
  "banned_reason",
]);

function stripMigration036Cols<T extends Record<string, unknown>>(obj: T): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (!MIGRATION_036_WARMUP_COLS.has(k)) out[k] = v;
  }
  return out;
}

function stripMigration031Cols<T extends Record<string, unknown>>(obj: T): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (!MIGRATION_031_WARMUP_COLS.has(k) && !MIGRATION_036_WARMUP_COLS.has(k)) out[k] = v;
  }
  return out;
}

async function readSettingsConfigs(clientId: string): Promise<Record<string, WarmupConfig>> {
  try {
    const { data } = await supabaseAdmin
      .from("app_settings")
      .select("value")
      .eq("key", `warmup_configs_${clientId}`)
      .maybeSingle();

    if (!data?.value) return {};
    const parsed = JSON.parse(data.value) as Record<string, WarmupConfig>;
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

/**
 * Lê as configs do tenant respeitando a precedência tabela → app_settings.
 */
export async function readTenantWarmupConfigs(clientId: string): Promise<{
  source: WarmupConfigSource;
  configs: Record<string, WarmupConfig>;
}> {
  try {
    const { data, error } = await supabaseAdmin
      .from("whatsapp_warmup_configs")
      .select("*")
      .eq("client_id", clientId);

    if (!error) {
      const configs: Record<string, WarmupConfig> = {};
      for (const row of (data || []) as WarmupConfig[]) {
        if (row?.instance_name) configs[row.instance_name] = row;
      }
      return { source: "table", configs };
    }

    // Erro transitório (rede/permissão): falha fechado, sem cair em cópia antiga.
    if (!isMissingTableError(error)) {
      return { source: "settings", configs: {} };
    }
  } catch {
    // Exceção inesperada: também falha fechado.
    return { source: "settings", configs: {} };
  }

  return { source: "settings", configs: await readSettingsConfigs(clientId) };
}

const _lastConnectingProbeAt = new Map<string, number>();
const CONNECTING_PROBE_THROTTLE_MS = 90 * 1000;

export async function readTenantConnections(clientId: string): Promise<TenantConnection[]> {
  try {
    const waProviders = getWhatsappProviderList();
    const baseQuery = supabaseAdmin
      .from("channel_connections")
      .select("instance_name, status, provider, provider_config")
      .eq("client_id", clientId);
    const scopedQuery =
      typeof (baseQuery as unknown as { or?: unknown }).or === "function"
        ? baseQuery.or(`provider.is.null,provider.in.(${waProviders.join(",")})`)
        : baseQuery;
    const { data, error } = await scopedQuery;

    if (error || !Array.isArray(data)) return [];

    const whatsappRows = data.filter((row) =>
      isWhatsappProviderSafe((row as { provider?: string | null }).provider)
    );

    const providerCfgByInstance = new Map<string, Record<string, unknown>>();
    const connections: TenantConnection[] = whatsappRows.map((row) => {
      const providerConfig = (row.provider_config || {}) as Record<string, unknown>;
      const instName = String(row.instance_name);
      providerCfgByInstance.set(instName, providerConfig);
      const rawPhone = providerConfig.owner_phone ?? providerConfig.owner_jid ?? null;
      const cleanPhone = rawPhone
        ? String(rawPhone).replace(/@.*$/, "").replace(/\D/g, "")
        : "";
      return {
        instance_name: instName,
        status: String(row.status || ""),
        phone_number: cleanPhone.length >= 10 ? cleanPhone : null,
        provider: (row as { provider?: string | null }).provider ?? null,
      };
    });

    // Auto-cura para instâncias presas em status transitório/fechado ("connecting",
    // "close", "disconnected", "refused") no banco quando a Evolution API já restabeleceu "open".
    const staleConnections = connections.filter((conn) => {
      if (isConnectedStatus(conn.status)) return false;
      const lastProbe = _lastConnectingProbeAt.get(conn.instance_name) || 0;
      return Date.now() - lastProbe >= CONNECTING_PROBE_THROTTLE_MS;
    });

    if (staleConnections.length > 0) {
      pruneMapToLimit(_lastConnectingProbeAt, 3000);
      await mapWithConcurrency(staleConnections, 4, async (conn) => {
        _lastConnectingProbeAt.set(conn.instance_name, Date.now());
        try {
          const channelMod = await import("@/lib/channel");
          const live =
            typeof channelMod?.getStatus === "function"
              ? await channelMod.getStatus(conn.instance_name)
              : await (await import("@/lib/evolution")).evolution.getStatus(conn.instance_name);
          if (live?.state && isConnectedStatus(live.state)) {
            conn.status = "open";
            const liveOwner =
              (live.data as { ownerJid?: string; owner?: string; instance?: { owner?: string; ownerJid?: string } } | null)?.ownerJid ||
              (live.data as { owner?: string } | null)?.owner ||
              (live.data as { instance?: { owner?: string; ownerJid?: string } } | null)?.instance?.owner ||
              (live.data as { instance?: { owner?: string; ownerJid?: string } } | null)?.instance?.ownerJid ||
              null;
            const cleanLivePhone = liveOwner ? String(liveOwner).replace(/@.*$/, "").replace(/\D/g, "") : "";
            if (cleanLivePhone.length >= 10 && !conn.phone_number) {
              conn.phone_number = cleanLivePhone;
            }
            const curProviderCfg = providerCfgByInstance.get(conn.instance_name) || {};
            const updatePayload: Record<string, unknown> = { status: "open" };
            if (cleanLivePhone.length >= 10) {
              updatePayload.provider_config = {
                ...curProviderCfg,
                owner_phone: cleanLivePhone,
                ...(liveOwner ? { owner_jid: liveOwner } : {}),
              };
            }
            await supabaseAdmin
              .from("channel_connections")
              .update(updatePayload)
              .eq("client_id", clientId)
              .eq("instance_name", conn.instance_name);
          }
        } catch {
          /* mantém status atual se Evolution não responder */
        }
      });
    }

    return connections;
  } catch {
    return [];
  }
}

export async function getGlobalWarmupSettings(clientId: string): Promise<GlobalWarmupSettings> {
  try {
    const { data } = await supabaseAdmin
      .from("app_settings")
      .select("value")
      .eq("key", `warmup_global_${clientId}`)
      .maybeSingle();

    if (data?.value) {
      const parsed = JSON.parse(data.value) as Partial<GlobalWarmupSettings>;
      return { ...DEFAULT_GLOBAL_WARMUP_SETTINGS, ...parsed };
    }
  } catch {
    /* usa defaults */
  }

  return { ...DEFAULT_GLOBAL_WARMUP_SETTINGS };
}

export async function saveGlobalWarmupSettings(
  clientId: string,
  settings: Partial<GlobalWarmupSettings>,
  applyToAll = false
): Promise<GlobalWarmupSettings> {
  const current = await getGlobalWarmupSettings(clientId);
  const sanitized: Partial<GlobalWarmupSettings> = {};

  for (const [key, value] of Object.entries(settings)) {
    if (key === "auto_warmup_new_chips") {
      sanitized.auto_warmup_new_chips = Boolean(value);
      continue;
    }
    if (!(key in DEFAULT_GLOBAL_WARMUP_SETTINGS)) continue;
    if (typeof value === "number") {
      const fallback = DEFAULT_GLOBAL_WARMUP_SETTINGS[key as keyof GlobalWarmupSettings] as number;
      const max = key.startsWith("allowed_") ? (key === "allowed_end_hour" ? 24 : 23) : 3600;
      const min = key.startsWith("allowed_") ? 0 : 1;
      (sanitized as Record<string, unknown>)[key] = clampInt(value, min, max, fallback);
    } else if (typeof value === "boolean") {
      (sanitized as Record<string, unknown>)[key] = Boolean(value);
    } else if (typeof value === "string") {
      (sanitized as Record<string, unknown>)[key] = value;
    }
  }

  if (
    sanitized.min_interval_seconds !== undefined &&
    sanitized.max_interval_seconds !== undefined &&
    sanitized.max_interval_seconds < sanitized.min_interval_seconds
  ) {
    sanitized.max_interval_seconds = sanitized.min_interval_seconds;
  }

  const merged = { ...current, ...sanitized };

  await supabaseAdmin
    .from("app_settings")
    .upsert(
      {
        key: `warmup_global_${clientId}`,
        value: JSON.stringify(merged),
        updated_at: new Date().toISOString(),
      },
      { onConflict: "key" }
    );

  if (applyToAll) {
    const { source, configs } = await readTenantWarmupConfigs(clientId);
    if (source === "table") {
      for (const cfg of Object.values(configs)) {
        const patch: WarmupConfigPatch = {
          stage_auto_progress: merged.stage_auto_progress,
          continuous_warmup: merged.continuous_warmup,
          min_interval_seconds: merged.min_interval_seconds,
          max_interval_seconds: merged.max_interval_seconds,
          min_typing_seconds: merged.min_typing_seconds,
          max_typing_seconds: merged.max_typing_seconds,
          allowed_start_hour: merged.allowed_start_hour,
          allowed_end_hour: merged.allowed_end_hour,
          ai_model: merged.ai_model,
          ai_theme: merged.ai_theme,
          enable_typing: merged.enable_typing,
          enable_blue_ticks: merged.enable_blue_ticks,
          enable_reactions: merged.enable_reactions,
          enable_audio: merged.enable_audio,
          enable_vcard: merged.enable_vcard,
          enable_status_posts: merged.enable_status_posts,
          custom_prompt: merged.custom_prompt || null,
        };
        await supabaseAdmin
          .from("whatsapp_warmup_configs")
          .update({ ...patch, updated_at: new Date().toISOString() })
          .eq("client_id", clientId)
          .eq("instance_name", cfg.instance_name);
      }
    }
  }

  return merged;
}

/**
 * Salva apenas campos editáveis. Usa a tabela como fonte quando disponível;
 * caso contrário mantém o fallback em app_settings (banco sem migration).
 */
export async function saveWarmupConfig(
  clientId: string,
  instanceName: string,
  rawPatch: Record<string, unknown>
): Promise<{ ok: boolean; config?: WarmupConfig; error?: string }> {
  const name = String(instanceName || "").trim();
  if (!name) return { ok: false, error: "instance_name é obrigatório" };

  const patch = sanitizeWarmupPatch(rawPatch);
  const nowIso = new Date().toISOString();

  try {
    let { error } = await supabaseAdmin
      .from("whatsapp_warmup_configs")
      .upsert(
        {
          ...patch,
          client_id: clientId,
          instance_name: name,
          updated_at: nowIso,
        },
        { onConflict: "client_id,instance_name" }
      );

    if (error && isMissingColumnError(error)) {
      const retry036 = await supabaseAdmin
        .from("whatsapp_warmup_configs")
        .upsert(
          {
            ...stripMigration036Cols(patch as Record<string, unknown>),
            client_id: clientId,
            instance_name: name,
            updated_at: nowIso,
          },
          { onConflict: "client_id,instance_name" }
        );
      error = retry036.error;
    }

    if (error && isMissingColumnError(error)) {
      const retryRes = await supabaseAdmin
        .from("whatsapp_warmup_configs")
        .upsert(
          {
            ...stripMigration031Cols(patch as Record<string, unknown>),
            client_id: clientId,
            instance_name: name,
            updated_at: nowIso,
          },
          { onConflict: "client_id,instance_name" }
        );
      error = retryRes.error;
    }

    if (!error) {
      const savedCfg = { client_id: clientId, instance_name: name, ...patch } as WarmupConfig;
      try {
        const { data: fullRow } = await supabaseAdmin
          .from("whatsapp_warmup_configs")
          .select("*")
          .eq("client_id", clientId)
          .eq("instance_name", name)
          .maybeSingle();
        const phone = (fullRow as WarmupConfig | null)?.phone_number;
        if (fullRow && phone) {
          await savePhoneMemoryFromConfig(
            clientId,
            { ...(fullRow as WarmupConfig), ...patch } as WarmupConfig
          );
        }
      } catch { /* best-effort */ }
      if (patch.enabled === true) {
        await ensureWarmupProxyBestEffort(clientId, name);
      }
      return {
        ok: true,
        config: savedCfg,
      };
    }

    if (!isMissingTableError(error)) {
      return { ok: false, error: error.message || "Falha ao salvar configuração" };
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, error: message };
  }

  try {
    const current = await readSettingsConfigs(clientId);
    current[name] = {
      ...(current[name] || {}),
      ...patch,
      client_id: clientId,
      instance_name: name,
      updated_at: nowIso,
    } as WarmupConfig;

    await supabaseAdmin
      .from("app_settings")
      .upsert(
        {
          key: `warmup_configs_${clientId}`,
          value: JSON.stringify(current),
          updated_at: nowIso,
        },
        { onConflict: "key" }
      );

    return { ok: true, config: current[name] };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, error: message };
  }
}

/**
 * Ativa/pausa todos os chips do tenant. Cria configs para chips conectados
 * que ainda não tinham linha, para que "Aquecer todos" inclua número novo.
 */
export async function setWarmupEnabledForAll(
  clientId: string,
  enabled: boolean
): Promise<{ updated: number; source: WarmupConfigSource }> {
  await ensureWarmupConfigsForTenant(clientId);

  const { source, configs } = await readTenantWarmupConfigs(clientId);
  const nowIso = new Date().toISOString();
  let updated = 0;

  if (source === "table") {
    const { error } = await supabaseAdmin
      .from("whatsapp_warmup_configs")
      .update({ enabled, updated_at: nowIso })
      .eq("client_id", clientId);
    if (!error) updated = Object.keys(configs).length;
    if (enabled) {
      for (const cfg of Object.values(configs)) {
        await ensureWarmupProxyBestEffort(clientId, cfg.instance_name);
      }
    }
  } else {
    for (const cfg of Object.values(configs)) {
      const res = await saveWarmupConfig(clientId, cfg.instance_name, { enabled });
      if (res.ok) updated++;
    }
  }

  return { updated, source };
}

function buildNewWarmupConfig(
  clientId: string,
  connection: TenantConnection,
  global: GlobalWarmupSettings,
  nowIso: string = new Date().toISOString()
): WarmupConfig {
  const stageDefaults = STAGE_DEFAULTS[1];
  // A2 — Quarentena Dia-0 Pós-QR: novos chips iniciam em S1_QR_QUARANTINE conservador
  // (sem Status, sem entrada em grupos, sem vCard, meta diária reduzida para 5)
  // até completar 48h (virgem) ou 24h (usado/veterano).
  return {
    client_id: clientId,
    instance_name: connection.instance_name,
    phone_number: connection.phone_number,
    enabled: global.auto_warmup_new_chips !== false,
    stage: 1,
    stage_auto_progress: global.stage_auto_progress !== false,
    days_active: 1,
    consecutive_successful_days: 0,
    health_score: 100,
    is_quarantined: false,
    quarantine_reason: null,
    quarantine_until: null,
    purpose: "contingency",
    profile_hydrated: false,
    group_auto_join: false,
    swarm_active: true,
    max_groups_per_chip: 10,
    daily_target: 5,
    sent_today: 0,
    received_today: 0,
    error_count_today: 0,
    last_activity_at: null,
    last_status_post_at: null,
    vcard_exchanged_peers: [],
    min_interval_seconds: stageDefaults.minInterval,
    max_interval_seconds: stageDefaults.maxInterval,
    min_typing_seconds: global.min_typing_seconds,
    max_typing_seconds: global.max_typing_seconds,
    allowed_start_hour: global.allowed_start_hour,
    allowed_end_hour: global.allowed_end_hour,
    ai_model: global.ai_model,
    ai_theme: global.ai_theme,
    enable_typing: global.enable_typing,
    enable_blue_ticks: global.enable_blue_ticks,
    enable_reactions: global.enable_reactions,
    enable_audio: global.enable_audio,
    enable_vcard: false,
    enable_status_posts: false,
    continuous_warmup: global.continuous_warmup,
    external_warmup_mode: "receive_only",
    internal_groups_enabled: true,
    custom_prompt: global.custom_prompt || null,
    cohort: "virgin",
    meta_fsm_state: "S1_QR_QUARANTINE",
    qr_paired_at: nowIso,
    last_phone_checkin_at: nowIso,
  };
}

/**
 * Cadastra automaticamente chips conectados que ainda não têm config.
 * Nunca sobrescreve config existente: chip pausado continua pausado.
 */
export async function ensureWarmupConfigsForTenant(
  clientId: string,
  opts?: { connections?: TenantConnection[] }
): Promise<{
  created: string[];
  enabledNew: string[];
  restored: Array<{ instanceName: string; previousInstance?: string | null; stage: WarmupStage; daysActive: number; softRecovery: boolean }>;
  source: WarmupConfigSource;
  connections: TenantConnection[];
}> {
  if (!(await isTenantWarmupAdmin(clientId))) {
    return { created: [], enabledNew: [], restored: [], source: "table", connections: [] };
  }

  const rawConnections = opts?.connections ?? (await readTenantConnections(clientId));
  const connections = rawConnections.filter((c) => isWhatsappProviderSafe(c.provider));
  const { source, configs } = await readTenantWarmupConfigs(clientId);

  const created: string[] = [];
  const enabledNew: string[] = [];
  const restored: Array<{
    instanceName: string;
    previousInstance?: string | null;
    stage: WarmupStage;
    daysActive: number;
    softRecovery: boolean;
  }> = [];

  if (source !== "table") {
    return { created, enabledNew, restored, source, connections };
  }

  const global = await getGlobalWarmupSettings(clientId);
  const connected = connections.filter((c) => isConnectedStatus(c.status));
  const nowIso = new Date().toISOString();

  for (const connection of connected) {
    const existing = configs[connection.instance_name];

    if (!existing) {
      let row = buildNewWarmupConfig(clientId, connection, global, nowIso);
      let restoredMeta: { previousInstance?: string | null; stage: WarmupStage; daysActive: number; softRecovery: boolean } | null = null;

      if (connection.phone_number) {
        const memory = await findPhoneMemory(clientId, connection.phone_number).catch(() => null);
        if (memory) {
          const applied = applyPhoneMemoryToNewConfig(row, memory, nowIso);
          row = applied.config;
          restoredMeta = {
            previousInstance: memory.lastInstanceName,
            stage: row.stage,
            daysActive: row.days_active,
            softRecovery: applied.softRecoveryActivated,
          };
        }
      }

      try {
        let { error } = await supabaseAdmin
          .from("whatsapp_warmup_configs")
          .upsert(row, { onConflict: "client_id,instance_name", ignoreDuplicates: true });

        if (error && isMissingColumnError(error)) {
          const retry036 = await supabaseAdmin
            .from("whatsapp_warmup_configs")
            .upsert(stripMigration036Cols(row as unknown as Record<string, unknown>), {
              onConflict: "client_id,instance_name",
              ignoreDuplicates: true,
            });
          error = retry036.error;
        }
        if (error && isMissingColumnError(error)) {
          const retry031 = await supabaseAdmin
            .from("whatsapp_warmup_configs")
            .upsert(stripMigration031Cols(row as unknown as Record<string, unknown>), {
              onConflict: "client_id,instance_name",
              ignoreDuplicates: true,
            });
          error = retry031.error;
        }

        if (!error) {
          created.push(connection.instance_name);
          // A2: Inicializa estado Meta-Aware S1_QR_QUARANTINE para chips novos (sem histórico restaurado)
          if (!restoredMeta) {
            await saveMetaChipState(clientId, connection.instance_name, {
              instanceName: connection.instance_name,
              cohort: "virgin",
              fsmState: "S1_QR_QUARANTINE",
              previousProgressionState: "S1_QR_QUARANTINE",
              fsmEnteredAt: nowIso,
              qrPairedAt: nowIso,
              lastPhoneCheckinAt: nowIso,
              preflight: createDefaultPreflightChecklist(false, nowIso),
              defenseUntil: null,
              defenseReason: null,
              permanentlyBanned: false,
              bannedAt: null,
              bannedReason: null,
              outboundRampStep: 0,
              outboundRampStepSince: null,
              coldHistory3d: [],
              coldSent7d: 0,
              coldReplies7d: 0,
              unansweredCold7d: 0,
              hostileOptOuts7d: 0,
              uniquePeers7d: [],
              externalOrAnchorPeers7d: [],
              savedAnchorPeers7d: [],
              totalInteractions7d: 0,
              inbound7d: 0,
              outbound7d: 0,
              avgConversationDepth7d: 4,
              intervalSamplesMs: [],
              formatCounts7d: {},
              duplicateTextRatio7d: 0,
              validDaysActive: 1,
              lastValidDayKey: null,
              lastIncidentAt: null,
              severeAlerts72h: 0,
              lastSocketEventAt: nowIso,
              lastAckAt: null,
              statusCooldownUntil: null,
              lastStatusConfirmedAt: null,
              recentTextHashes: [],
              updatedAt: nowIso,
            }).catch(() => null);
          }

          // C4: Inicializa explicitamente `lastResetDay` no Dia 1 para eliminar deadlock de virada de dia
          try {
            const dailyState = await readDailyResetState(clientId);
            if (!dailyState[connection.instance_name]) {
              const todayBr = new Intl.DateTimeFormat("en-CA", {
                timeZone: "America/Sao_Paulo",
                year: "numeric",
                month: "2-digit",
                day: "2-digit",
              }).format(new Date(nowIso));
              dailyState[connection.instance_name] = todayBr;
              await writeDailyResetState(clientId, dailyState);
            }
          } catch {
            /* best-effort */
          }

          if (row.enabled) {
            enabledNew.push(connection.instance_name);
            await ensureWarmupProxyBestEffort(clientId, connection.instance_name);
          }
          if (restoredMeta) {
            restored.push({ instanceName: connection.instance_name, ...restoredMeta });
          }
          if (connection.phone_number) {
            await reconcileWarmupIdentityByPhone({
              clientId,
              instanceName: connection.instance_name,
              phone: connection.phone_number,
              nowIso,
            }).catch(() => {});
          }
        }
      } catch {
        /* melhor deixar para o próximo tick do que derrubar o worker */
      }
      continue;
    }

    const effectivePhone = existing.phone_number || connection.phone_number;
    if (!existing.phone_number && connection.phone_number) {
      try {
        await supabaseAdmin
          .from("whatsapp_warmup_configs")
          .update({ phone_number: connection.phone_number, updated_at: nowIso })
          .eq("client_id", clientId)
          .eq("instance_name", connection.instance_name);
      } catch {
        /* opcional */
      }
    }

    if (effectivePhone) {
      const rec = await reconcileWarmupIdentityByPhone({
        clientId,
        instanceName: connection.instance_name,
        phone: effectivePhone,
        nowIso,
      }).catch(() => ({
        restored: false,
        previousInstance: null as string | null,
        stage: undefined as WarmupStage | undefined,
        daysActive: undefined as number | undefined,
        softRecovery: false,
      }));
      if (rec.restored && rec.stage && rec.daysActive) {
        restored.push({
          instanceName: connection.instance_name,
          previousInstance: rec.previousInstance,
          stage: rec.stage,
          daysActive: rec.daysActive,
          softRecovery: Boolean(rec.softRecovery),
        });
      }
    }
  }

  return { created, enabledNew, restored, source, connections };
}

/**
 * Lista tenants que possuem config de warmup ou conexão WhatsApp.
 */
export async function listWarmupTenantIds(): Promise<string[]> {
  const ids = new Set<string>();
  const { adminIds, hasClientsTable } = await listAdminClientIds();

  if (hasClientsTable) {
    // Regra absoluta: apenas contas Administradoras ativas aquecem chips;
    // nenhum número de cliente comum pode entrar na colmeia ou no worker.
    return Array.from(adminIds);
  }

  try {
    const { data } = await supabaseAdmin.from("whatsapp_warmup_configs").select("client_id");
    for (const row of data || []) {
      if (row?.client_id) ids.add(String(row.client_id));
    }
  } catch {
    /* ignore */
  }

  try {
    const waProviders = getWhatsappProviderList();
    const baseQuery = supabaseAdmin
      .from("channel_connections")
      .select("client_id, provider");
    const scopedQuery =
      typeof (baseQuery as unknown as { or?: unknown }).or === "function"
        ? baseQuery.or(`provider.is.null,provider.in.(${waProviders.join(",")})`)
        : baseQuery;
    const { data } = await scopedQuery;
    for (const row of data || []) {
      if (!isWhatsappProviderSafe((row as { provider?: string | null }).provider)) continue;
      if (row?.client_id) ids.add(String(row.client_id));
    }
  } catch {
    /* ignore */
  }

  return Array.from(ids);
}

/**
 * Meta diária efetiva: menor valor entre a meta da fase e o teto da finalidade.
 * Evita que um chip "contingência" (20/dia) dispare como outbound (70/dia).
 */
export function getEffectiveDailyTarget(config: WarmupConfig): number {
  const stageTarget =
    config.daily_target || STAGE_DEFAULTS[(config.stage || 1) as WarmupStage].dailyTarget;
  const purposeCap = PURPOSE_METADATA[config.purpose || "outbound"]?.dailyCap ?? stageTarget;
  const base = Math.max(1, Math.min(stageTarget, purposeCap));

  switch (config.career_mode) {
    case "rehab":
      return Math.max(4, Math.floor(base * 0.4));
    case "production_light":
      return Math.min(base, 12);
    case "maintenance":
      return Math.min(base, 8);
    default:
      return base;
  }
}

const DAILY_STATE_PREFIX = "warmup_daily_state_";
const MMZAP_GOVERNOR_PREFIX = "mmzap_governor_settings_";
const TICK_LOCK_PREFIX = "warmup_tick_lock_";
const TICK_LOCK_STALE_MS = 5 * 60 * 1000;

/**
 * Lock distribuído por tenant (A6 — Hardened):
 * - `TICK_LOCK_STALE_MS = 5 min` (evita expiração durante ticks com self-healing + typing)
 * - Compare-And-Swap (CAS) no takeover via `.eq("updated_at", staleUpdatedAt)` + verificação de posse
 * - Fail-closed (`return false`) em qualquer erro de banco diferente de unique conflict (`23505`).
 */
export async function acquireWarmupTickLock(
  clientId: string,
  owner: string
): Promise<boolean> {
  const key = `${TICK_LOCK_PREFIX}${clientId}`;
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  try {
    const { error } = await supabaseAdmin
      .from("app_settings")
      .insert({
        key,
        value: JSON.stringify({ owner, at: nowMs }),
        updated_at: nowIso,
      });

    if (!error) return true;

    // 23505 = unique_violation: outro processo está com o lock.
    // Qualquer outro erro de banco falha FECHADO (nunca permite execução dupla cega!).
    if ((error as { code?: string }).code !== "23505") return false;

    const { data, error: readErr } = await supabaseAdmin
      .from("app_settings")
      .select("value, updated_at")
      .eq("key", key)
      .maybeSingle();

    if (readErr || !data) return false;

    const staleUpdatedAt = (data as { updated_at?: string | null }).updated_at ?? null;
    const staleRawValue = data.value ?? null;

    let parsed: { owner?: string; at?: number } = {};
    try {
      parsed = staleRawValue ? JSON.parse(String(staleRawValue)) : {};
    } catch {
      parsed = {};
    }

    if (parsed.owner === owner) return true;
    const age = nowMs - Number(parsed.at || 0);
    if (!Number.isFinite(age) || age > TICK_LOCK_STALE_MS) {
      // Takeover com Compare-And-Swap (CAS): só atualiza se ninguém tomou antes
      const nextPayload = JSON.stringify({ owner, at: nowMs });
      let casQuery = supabaseAdmin
        .from("app_settings")
        .update({ value: nextPayload, updated_at: nowIso })
        .eq("key", key);

      if (staleUpdatedAt) {
        casQuery = casQuery.eq("updated_at", staleUpdatedAt);
      } else if (staleRawValue !== null) {
        casQuery = casQuery.eq("value", staleRawValue);
      }

      const { error: updErr } = await casQuery;
      if (updErr) return false;

      // Confirma posse efetiva após CAS (impede duas réplicas assumirem simultaneamente)
      const { data: verify } = await supabaseAdmin
        .from("app_settings")
        .select("value")
        .eq("key", key)
        .maybeSingle();

      let verified: { owner?: string } = {};
      try {
        verified = verify?.value ? JSON.parse(String(verify.value)) : {};
      } catch {
        verified = {};
      }
      return verified.owner === owner;
    }

    return false;
  } catch {
    // Fail-closed: erro inesperado de conexão não libera execução paralela
    return false;
  }
}

export async function releaseWarmupTickLock(clientId: string, owner: string): Promise<void> {
  const key = `${TICK_LOCK_PREFIX}${clientId}`;
  try {
    const { data } = await supabaseAdmin
      .from("app_settings")
      .select("value")
      .eq("key", key)
      .maybeSingle();

    let parsed: { owner?: string } = {};
    try {
      parsed = data?.value ? JSON.parse(data.value) : {};
    } catch {
      parsed = {};
    }

    if (parsed.owner !== owner) return;

    await supabaseAdmin.from("app_settings").delete().eq("key", key);
  } catch {
    /* lock expira sozinho pelo TTL */
  }
}

export async function readDailyResetState(clientId: string): Promise<Record<string, string>> {
  try {
    const { data } = await supabaseAdmin
      .from("app_settings")
      .select("value")
      .eq("key", `${DAILY_STATE_PREFIX}${clientId}`)
      .maybeSingle();

    if (!data?.value) return {};
    const parsed = JSON.parse(data.value) as Record<string, string>;
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

export async function writeDailyResetState(
  clientId: string,
  state: Record<string, string>
): Promise<void> {
  try {
    await supabaseAdmin
      .from("app_settings")
      .upsert(
        {
          key: `${DAILY_STATE_PREFIX}${clientId}`,
          value: JSON.stringify(state),
          updated_at: new Date().toISOString(),
        },
        { onConflict: "key" }
      );
  } catch {
    /* próximo tick tenta de novo */
  }
}

export function sanitizeMmzapGovernorPatch(
  raw: Partial<MmzapGovernorSettings> | Record<string, unknown>,
  base: MmzapGovernorSettings = DEFAULT_MMZAP_GOVERNOR_SETTINGS
): MmzapGovernorSettings {
  const startHour = clampInt(raw.allowed_start_hour, 0, 23, base.allowed_start_hour);
  const rawEndHour = clampInt(raw.allowed_end_hour, 1, 24, base.allowed_end_hour);
  const endHour = rawEndHour >= startHour ? rawEndHour : startHour;
  const rawAutoStage = Number(raw.auto_disable_stage);
  const clampedBaseAutoStage: 3 | 4 =
    Number(base.auto_disable_stage) === 3 ? 3 : 3;
  // C5: auto-desligamento obrigatório no máximo em estágio 3 (S4+)
  const autoDisableStage: 3 | 4 =
    Number.isFinite(rawAutoStage) && rawAutoStage >= 3 ? 3 : clampedBaseAutoStage;

  return {
    enabled: typeof raw.enabled === "boolean" ? raw.enabled : base.enabled,
    max_concurrent_browsers: clampInt(raw.max_concurrent_browsers, 1, 3, base.max_concurrent_browsers),
    shift_duration_minutes: clampInt(raw.shift_duration_minutes, 15, 120, base.shift_duration_minutes),
    min_rest_minutes: clampInt(raw.min_rest_minutes, 15, 360, base.min_rest_minutes),
    max_shifts_stage1: clampInt(raw.max_shifts_stage1, 0, 6, base.max_shifts_stage1),
    max_shifts_stage2: clampInt(raw.max_shifts_stage2, 0, 8, base.max_shifts_stage2),
    max_shifts_stage3: clampInt(raw.max_shifts_stage3, 0, 10, base.max_shifts_stage3),
    max_sends_stage1: clampInt(raw.max_sends_stage1, 0, 30, base.max_sends_stage1),
    max_sends_stage2: clampInt(raw.max_sends_stage2, 0, 60, base.max_sends_stage2),
    max_sends_stage3: clampInt(raw.max_sends_stage3, 0, 80, base.max_sends_stage3),
    max_sends_stage4: clampInt(raw.max_sends_stage4, 0, 100, base.max_sends_stage4),
    unanswered_brake_threshold: clampInt(
      raw.unanswered_brake_threshold,
      1,
      2,
      Math.min(2, Math.max(1, Number(base.unanswered_brake_threshold || 2)))
    ),
    daily_inbound_target: clampInt(raw.daily_inbound_target, 5, 200, base.daily_inbound_target),
    auto_disable_stage: autoDisableStage,
    day0_cooldown_hours: clampInt(raw.day0_cooldown_hours, 0, 72, base.day0_cooldown_hours),
    allowed_start_hour: startHour,
    allowed_end_hour: endHour,
  };
}

export async function getMmzapGovernorSettings(clientId: string): Promise<MmzapGovernorSettings> {
  if (!clientId) return { ...DEFAULT_MMZAP_GOVERNOR_SETTINGS };
  try {
    const { data } = await supabaseAdmin
      .from("app_settings")
      .select("value")
      .eq("key", `${MMZAP_GOVERNOR_PREFIX}${clientId}`)
      .maybeSingle();

    if (!data?.value) return { ...DEFAULT_MMZAP_GOVERNOR_SETTINGS };
    const parsed = JSON.parse(data.value) as Record<string, unknown>;
    return sanitizeMmzapGovernorPatch(parsed, DEFAULT_MMZAP_GOVERNOR_SETTINGS);
  } catch {
    return { ...DEFAULT_MMZAP_GOVERNOR_SETTINGS };
  }
}

export async function saveMmzapGovernorSettings(
  clientId: string,
  patch: Partial<MmzapGovernorSettings> | Record<string, unknown>
): Promise<MmzapGovernorSettings> {
  const current = await getMmzapGovernorSettings(clientId);
  const merged = sanitizeMmzapGovernorPatch(patch, current);
  if (!clientId) return merged;

  try {
    await supabaseAdmin.from("app_settings").upsert(
      {
        key: `${MMZAP_GOVERNOR_PREFIX}${clientId}`,
        value: JSON.stringify(merged),
        updated_at: new Date().toISOString(),
      },
      { onConflict: "key" }
    );
  } catch {
    /* fail-open para testes/ambiente sem app_settings */
  }
  return merged;
}
