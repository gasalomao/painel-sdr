import { supabaseAdmin } from "@/lib/supabase_admin";
import { evolution } from "@/lib/evolution";
import * as evolutionGoModule from "@/lib/providers/evolution-go";
import {
  buildLeadJidCandidates,
  extractDigits,
  getBrazilPhoneVariants,
  isInstagramJid,
  normalizeJid,
} from "@/lib/jid-utils";

export type InboundMode = "open" | "personal_leads_only";

export type InboundAccessReason =
  | "open_mode"
  | "crm_lead"
  | "non_direct_jid"
  | "personal_blacklist"
  | "not_a_crm_lead";

export interface InboundAccessResult {
  allowed: boolean;
  reason: InboundAccessReason;
  effectiveJid: string;
  inboundMode: InboundMode;
  leadId?: number | null;
}

export interface EvolutionV2Settings {
  rejectCall: boolean;
  msgCall: string;
  groupsIgnore: boolean;
  alwaysOnline: boolean;
  readMessages: boolean;
  readStatus: boolean;
  syncFullHistory: boolean;
}

export interface EvolutionGoSettings {
  alwaysOnline: boolean;
  readMessages: boolean;
  rejectCall: boolean;
  ignoreGroups: boolean;
  ignoreStatus: boolean;
}

const CACHE_TTL_MS = 15_000;
const MAX_CACHE_ENTRIES = 1000;

interface ModeCacheEntry {
  instanceName: string;
  mode: InboundMode;
  expiresAt: number;
}

interface ExclusionCacheEntry {
  phones: Set<string>;
  expiresAt: number;
}

const inboundModeCache = new Map<string, ModeCacheEntry>();
const exclusionCache = new Map<string, ExclusionCacheEntry>();

function isMissingSchemaError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const rec = error as { code?: unknown; message?: unknown; details?: unknown };
  const code = typeof rec.code === "string" ? rec.code : "";
  if (code === "42703" || code === "42P01" || code === "PGRST204" || code === "PGRST205") {
    return true;
  }
  const text = `${String(rec.message || "")} ${String(rec.details || "")}`.toLowerCase();
  return (
    text.includes("does not exist") ||
    text.includes("could not find") ||
    text.includes("schema cache")
  );
}

function trimExpiredOrOverflow<T extends { expiresAt: number }>(
  cache: Map<string, T>,
  now: number,
): void {
  for (const [k, entry] of cache.entries()) {
    if (entry.expiresAt <= now) cache.delete(k);
  }
  while (cache.size >= MAX_CACHE_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
}

function modeCacheKey(instanceName: string, clientId?: string | null): string {
  return `${clientId ? clientId.trim() : "*"}:${instanceName}`;
}

export function normalizeInboundMode(value: unknown): InboundMode {
  if (typeof value === "string" && value.trim() === "personal_leads_only") {
    return "personal_leads_only";
  }
  return "open";
}

export function isNonPersonalDirectJid(remoteJid?: string | null): boolean {
  if (typeof remoteJid !== "string") return false;
  const trimmed = remoteJid.trim().toLowerCase();
  if (!trimmed) return false;
  return (
    trimmed === "status@broadcast" ||
    trimmed.endsWith("@g.us") ||
    trimmed.endsWith("@broadcast") ||
    trimmed.endsWith("@newsletter")
  );
}

export function canonicalizeExclusionPhone(raw?: string | null): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (isInstagramJid(trimmed) || isNonPersonalDirectJid(trimmed)) return null;
  if (trimmed.toLowerCase().includes("@lid")) return null;

  const hasExplicitCountryPlus = trimmed.startsWith("+");
  const withoutJidSuffix = trimmed.replace(/(?::\d+)?@.*$/, "");
  let digits = withoutJidSuffix.replace(/\D/g, "");
  if (!digits) return null;

  if (!hasExplicitCountryPlus && (digits.length === 10 || digits.length === 11)) {
    digits = `55${digits}`;
  }

  if (digits.length < 10 || digits.length > 15 || /^0+$/.test(digits)) {
    return null;
  }

  return digits;
}

export function parseExclusionPhonesBatch(input: string): string[] {
  if (typeof input !== "string" || !input.trim()) return [];
  const seen = new Set<string>();
  const tokens = input.split(/[,;\r\n]+/);
  for (const token of tokens) {
    const canonical = canonicalizeExclusionPhone(token);
    if (canonical) {
      seen.add(canonical);
    }
  }
  return Array.from(seen);
}

export function invalidateInstanceInboundModeCache(instanceName: string): void {
  const clean = instanceName.trim();
  if (!clean) return;
  for (const [key, entry] of inboundModeCache.entries()) {
    if (entry.instanceName === clean) {
      inboundModeCache.delete(key);
    }
  }
}

export async function getInstanceInboundMode(
  instanceName: string,
  clientId?: string | null,
): Promise<InboundMode> {
  const cleanInstance = typeof instanceName === "string" ? instanceName.trim() : "";
  if (!cleanInstance) return "open";

  const now = Date.now();
  const key = modeCacheKey(cleanInstance, clientId);
  const cached = inboundModeCache.get(key);
  if (cached && cached.expiresAt > now) {
    return cached.mode;
  }

  try {
    let query = supabaseAdmin
      .from("channel_connections")
      .select("inbound_mode")
      .eq("instance_name", cleanInstance);
    if (clientId && clientId.trim()) {
      query = query.eq("client_id", clientId.trim());
    }
    const { data, error } = await query.maybeSingle();

    if (error) {
      if (!isMissingSchemaError(error)) {
        console.warn("[personal-mode] Falha ao consultar inbound_mode:", error.message);
      }
      return "open";
    }

    const mode = normalizeInboundMode(
      (data as { inbound_mode?: unknown } | null)?.inbound_mode,
    );
    trimExpiredOrOverflow(inboundModeCache, now);
    inboundModeCache.set(key, {
      instanceName: cleanInstance,
      mode,
      expiresAt: now + CACHE_TTL_MS,
    });
    return mode;
  } catch {
    return "open";
  }
}

export function invalidateExclusionCache(clientId: string): void {
  const clean = clientId.trim();
  if (!clean) return;
  exclusionCache.delete(clean);
}

export async function getExcludedPhoneSetForTenant(clientId: string): Promise<Set<string>> {
  const cleanClientId = typeof clientId === "string" ? clientId.trim() : "";
  if (!cleanClientId) return new Set<string>();

  const now = Date.now();
  const cached = exclusionCache.get(cleanClientId);
  if (cached && cached.expiresAt > now) {
    return cached.phones;
  }

  try {
    const { data, error } = await supabaseAdmin
      .from("personal_contact_exclusions")
      .select("canonical_phone")
      .eq("client_id", cleanClientId);

    if (error) {
      if (!isMissingSchemaError(error)) {
        console.warn("[personal-mode] Falha ao consultar blacklist pessoal:", error.message);
      }
      return new Set<string>();
    }

    const phones = new Set<string>();
    const rows = Array.isArray(data) ? (data as Array<{ canonical_phone?: unknown }>) : [];
    for (const row of rows) {
      if (typeof row.canonical_phone !== "string") continue;
      const clean = row.canonical_phone.trim();
      if (!clean) continue;
      phones.add(clean);
      for (const variant of getBrazilPhoneVariants(clean)) {
        if (variant) phones.add(variant);
      }
    }

    trimExpiredOrOverflow(exclusionCache, now);
    exclusionCache.set(cleanClientId, {
      phones,
      expiresAt: now + CACHE_TTL_MS,
    });
    return phones;
  } catch {
    return new Set<string>();
  }
}

export async function isPhoneExcludedForTenant(
  clientId: string,
  remoteJidOrPhone: string,
  alternateJid?: string | null,
): Promise<boolean> {
  const cleanClientId = typeof clientId === "string" ? clientId.trim() : "";
  if (!cleanClientId) return false;

  const excluded = await getExcludedPhoneSetForTenant(cleanClientId);
  if (excluded.size === 0) return false;

  for (const source of [remoteJidOrPhone, alternateJid]) {
    if (!source || isInstagramJid(source)) continue;
    const rawDigits = extractDigits(source);
    if (rawDigits && excluded.has(rawDigits)) return true;
    for (const variant of getBrazilPhoneVariants(source)) {
      if (variant && excluded.has(variant)) return true;
    }
  }

  return false;
}

export async function resolveAndRememberLidMapping(params: {
  clientId: string;
  remoteJid: string;
  altWhatsappJid?: string | null;
}): Promise<{ effectiveJid: string; resolvedAltJid: string | null }> {
  const rawJid = typeof params.remoteJid === "string" ? params.remoteJid.trim() : "";
  const rawAlt = typeof params.altWhatsappJid === "string" ? params.altWhatsappJid.trim() : "";

  if (!rawJid.toLowerCase().includes("@lid")) {
    return {
      effectiveJid: normalizeJid(rawJid) || rawJid,
      resolvedAltJid: rawAlt || null,
    };
  }

  const normalizedAlt =
    rawAlt && !isInstagramJid(rawAlt) && !rawAlt.toLowerCase().includes("@lid")
      ? normalizeJid(rawAlt)
      : null;

  if (normalizedAlt && normalizedAlt.endsWith("@s.whatsapp.net")) {
    try {
      const { error } = await supabaseAdmin
        .from("whatsapp_lid_mappings")
        .upsert(
          {
            client_id: params.clientId,
            lid_jid: rawJid,
            phone_jid: normalizedAlt,
            updated_at: new Date().toISOString(),
          },
          { onConflict: "client_id,lid_jid" },
        );
      if (error && !isMissingSchemaError(error)) {
        console.warn("[personal-mode] Falha ao persistir mapeamento @lid:", error.message);
      }
    } catch {
      // Fail-safe: não interrompe o atendimento se a tabela de cache não existir
    }
    return {
      effectiveJid: normalizedAlt,
      resolvedAltJid: normalizedAlt,
    };
  }

  try {
    const { data, error } = await supabaseAdmin
      .from("whatsapp_lid_mappings")
      .select("phone_jid")
      .eq("client_id", params.clientId)
      .eq("lid_jid", rawJid)
      .maybeSingle();

    if (!error && data && typeof (data as { phone_jid?: unknown }).phone_jid === "string") {
      const storedPhoneJid = String((data as { phone_jid: string }).phone_jid).trim();
      if (storedPhoneJid) {
        const effective = normalizeJid(storedPhoneJid) || storedPhoneJid;
        return {
          effectiveJid: effective,
          resolvedAltJid: effective,
        };
      }
    }
  } catch {
    // Fail-safe
  }

  return {
    effectiveJid: rawJid,
    resolvedAltJid: null,
  };
}

function collectDigitVariants(sources: Array<string | null | undefined>): Set<string> {
  const digits = new Set<string>();
  for (const source of sources) {
    if (!source || isInstagramJid(source) || source.includes("@lid") || source.includes("@g.us")) {
      continue;
    }
    for (const variant of getBrazilPhoneVariants(source)) {
      if (variant.length >= 8) digits.add(variant);
    }
  }
  return digits;
}

export async function evaluateInboundAccess(params: {
  clientId: string;
  instanceName?: string | null;
  inboundMode?: InboundMode | null;
  remoteJid: string;
  alternateJid?: string | null;
  fromMe?: boolean;
}): Promise<InboundAccessResult> {
  const cleanClientId = typeof params.clientId === "string" ? params.clientId.trim() : "";
  const rawJid = typeof params.remoteJid === "string" ? params.remoteJid.trim() : "";

  if (isNonPersonalDirectJid(rawJid)) {
    return {
      allowed: false,
      reason: "non_direct_jid",
      effectiveJid: rawJid,
      inboundMode: params.inboundMode ? normalizeInboundMode(params.inboundMode) : "open",
    };
  }

  const { effectiveJid, resolvedAltJid } = await resolveAndRememberLidMapping({
    clientId: cleanClientId,
    remoteJid: rawJid,
    altWhatsappJid: params.alternateJid,
  });

  const inboundMode: InboundMode = params.inboundMode
    ? normalizeInboundMode(params.inboundMode)
    : params.instanceName
      ? await getInstanceInboundMode(params.instanceName, cleanClientId)
      : "open";

  const isExcluded = await isPhoneExcludedForTenant(
    cleanClientId,
    effectiveJid,
    resolvedAltJid || params.alternateJid || rawJid,
  );
  if (isExcluded) {
    return {
      allowed: false,
      reason: "personal_blacklist",
      effectiveJid,
      inboundMode,
    };
  }

  if (inboundMode !== "personal_leads_only") {
    return {
      allowed: true,
      reason: "open_mode",
      effectiveJid,
      inboundMode,
    };
  }

  // Modo personal_leads_only (Opção B): apenas leads salvos no CRM do tenant
  // (leads_extraidos, campaign_targets, followup_targets — nunca `contacts`).
  if (!cleanClientId) {
    return {
      allowed: false,
      reason: "not_a_crm_lead",
      effectiveJid,
      inboundMode,
    };
  }

  const altForCandidates = resolvedAltJid || params.alternateJid || null;
  const candidates = buildLeadJidCandidates(effectiveJid, altForCandidates);
  const digitVariants = collectDigitVariants([effectiveJid, rawJid, altForCandidates]);

  if (candidates.length > 0) {
    try {
      const { data: leadRows, error: leadErr } = await supabaseAdmin
        .from("leads_extraidos")
        .select("id")
        .eq("client_id", cleanClientId)
        .in("remoteJid", candidates)
        .limit(1);

      if (!leadErr && Array.isArray(leadRows) && leadRows.length > 0) {
        const rawId = (leadRows[0] as { id?: unknown }).id;
        return {
          allowed: true,
          reason: "crm_lead",
          effectiveJid,
          inboundMode,
          leadId: rawId != null ? Number(rawId) : null,
        };
      }
    } catch {
      // Fail-safe: segue para próximas tabelas
    }

    try {
      const { data: campaignRows, error: campaignErr } = await supabaseAdmin
        .from("campaign_targets")
        .select("id")
        .eq("client_id", cleanClientId)
        .in("remote_jid", candidates)
        .limit(1);

      if (!campaignErr && Array.isArray(campaignRows) && campaignRows.length > 0) {
        return {
          allowed: true,
          reason: "crm_lead",
          effectiveJid,
          inboundMode,
        };
      }
    } catch {
      // Fail-safe
    }

    try {
      const { data: followupRows, error: followupErr } = await supabaseAdmin
        .from("followup_targets")
        .select("id")
        .eq("client_id", cleanClientId)
        .in("remote_jid", candidates)
        .limit(1);

      if (!followupErr && Array.isArray(followupRows) && followupRows.length > 0) {
        return {
          allowed: true,
          reason: "crm_lead",
          effectiveJid,
          inboundMode,
        };
      }
    } catch {
      // Fail-safe
    }
  }

  // Fallback para leads_extraidos.telefone formatado (ex: "(11) 98765-4321")
  if (digitVariants.size > 0) {
    const last4Set = new Set<string>();
    for (const digits of digitVariants) {
      if (digits.length >= 4) last4Set.add(digits.slice(-4));
    }

    for (const suffix4 of last4Set) {
      try {
        const { data: phoneRows, error: phoneErr } = await supabaseAdmin
          .from("leads_extraidos")
          .select("id, telefone")
          .eq("client_id", cleanClientId)
          .ilike("telefone", `%${suffix4}%`)
          .limit(50);

        if (phoneErr || !Array.isArray(phoneRows)) continue;

        for (const row of phoneRows as Array<{ id?: unknown; telefone?: unknown }>) {
          const tel = typeof row.telefone === "string" ? row.telefone : "";
          if (!tel) continue;
          const rowVariants = getBrazilPhoneVariants(tel);
          if (rowVariants.some((v) => digitVariants.has(v))) {
            return {
              allowed: true,
              reason: "crm_lead",
              effectiveJid,
              inboundMode,
              leadId: row.id != null ? Number(row.id) : null,
            };
          }
        }
      } catch {
        // Fail-safe
      }
    }
  }

  return {
    allowed: false,
    reason: "not_a_crm_lead",
    effectiveJid,
    inboundMode,
  };
}

export function getEvolutionSettingsForMode(
  inboundMode: InboundMode,
  provider: "evolution_go",
): EvolutionGoSettings;
export function getEvolutionSettingsForMode(
  inboundMode: InboundMode,
  provider?: string | null,
): EvolutionV2Settings | EvolutionGoSettings;
export function getEvolutionSettingsForMode(
  inboundMode: InboundMode,
  provider?: string | null,
): EvolutionV2Settings | EvolutionGoSettings {
  const normalizedMode = normalizeInboundMode(inboundMode);
  const normalizedProvider = typeof provider === "string" ? provider.trim().toLowerCase() : "evolution";

  if (normalizedProvider === "evolution_go") {
    if (normalizedMode === "personal_leads_only") {
      return {
        alwaysOnline: false,
        readMessages: false,
        rejectCall: false,
        ignoreGroups: true,
        ignoreStatus: true,
      };
    }
    return {
      alwaysOnline: true,
      readMessages: true,
      rejectCall: true,
      ignoreGroups: true,
      ignoreStatus: true,
    };
  }

  if (normalizedMode === "personal_leads_only") {
    return {
      rejectCall: false,
      msgCall: "",
      groupsIgnore: true,
      alwaysOnline: false,
      readMessages: false,
      readStatus: false,
      syncFullHistory: false,
    };
  }

  return {
    rejectCall: true,
    msgCall: "No momento não atendemos por chamadas. Envie uma mensagem.",
    groupsIgnore: false,
    alwaysOnline: false,
    readMessages: false,
    readStatus: false,
    syncFullHistory: false,
  };
}

type ConfigureAdvancedSettingsFn = (
  instanceId: string,
  settings: EvolutionGoSettings,
  token?: string,
) => Promise<unknown>;

export async function syncProviderPersonalModeSettings(params: {
  instanceName: string;
  provider?: string | null;
  inboundMode: InboundMode;
  providerConfig?: Record<string, unknown> | null;
}): Promise<{ ok: boolean; error?: string }> {
  const instanceName = typeof params.instanceName === "string" ? params.instanceName.trim() : "";
  if (!instanceName) {
    return { ok: false, error: "instanceName obrigatório." };
  }

  const provider = typeof params.provider === "string" ? params.provider.trim().toLowerCase() : "evolution";
  const inboundMode = normalizeInboundMode(params.inboundMode);

  if (
    provider === "whatsapp_cloud" ||
    provider === "instagram_official" ||
    provider === "instagram_browser"
  ) {
    return { ok: true };
  }

  try {
    if (provider === "evolution_go") {
      const settings = getEvolutionSettingsForMode(inboundMode, "evolution_go");
      const cfg = params.providerConfig || {};
      const rawGoId = cfg.goInstanceId ?? cfg.go_instance_id;
      const goInstanceId =
        typeof rawGoId === "string" || typeof rawGoId === "number" ? String(rawGoId).trim() : "";

      if (!goInstanceId) {
        return { ok: true };
      }

      const token = typeof cfg.evo_go_token === "string" ? cfg.evo_go_token.trim() : "";
      const hasConfigureHelper = Object.keys(evolutionGoModule).includes(
        "configureAdvancedSettings",
      );
      const maybeHelper = hasConfigureHelper
        ? (evolutionGoModule as unknown as Record<string, unknown>).configureAdvancedSettings
        : undefined;
      if (typeof maybeHelper === "function") {
        await (maybeHelper as ConfigureAdvancedSettingsFn)(goInstanceId, settings, token || undefined);
        return { ok: true };
      }

      const srv = await evolutionGoModule.getEvolutionGoServerConfig();
      if (!srv) {
        return { ok: false, error: "Evolution GO não configurado." };
      }
      if (!token || (srv.key && token === srv.key)) {
        return { ok: false, error: "evo_go_token exclusivo ausente para sincronizar settings." };
      }

      const res = await fetch(
        `${srv.url}/instance/${encodeURIComponent(goInstanceId)}/advanced-settings`,
        {
          method: "PUT",
          headers: {
            "Content-Type": "application/json",
            apikey: srv.key,
            token,
          },
          body: JSON.stringify(settings),
          signal: AbortSignal.timeout(10_000),
        },
      );
      if (!res.ok) {
        return { ok: false, error: `Evolution GO HTTP ${res.status}` };
      }
      return { ok: true };
    }

    const settings = getEvolutionSettingsForMode(inboundMode, "evolution") as EvolutionV2Settings;
    await evolution.setSettings(instanceName, settings);
    return { ok: true };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}
