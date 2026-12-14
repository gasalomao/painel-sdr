import { NextRequest, NextResponse } from "next/server";
import { supabaseAdmin } from "@/lib/supabase_admin";
import { requireClientId } from "@/lib/tenant";
import { isRealAdminActor } from "@/lib/admin-actor";
import {
  assertTenantCanCreateAgent,
  assertTenantCanCreateInstance,
  getTenantSaasLimits,
} from "@/lib/saas-limits";
import { isFeatureEnabledForSession } from "@/lib/saas-policy";
import { invalidateAgentConfigCache } from "@/lib/agent-config-cache";
import { cloneAgentForClient } from "@/lib/agent-clone";
import { getChannelFamily, isInstagramProvider } from "@/lib/providers/types";
import {
  invalidateInstanceInboundModeCache,
  normalizeInboundMode,
  syncProviderPersonalModeSettings,
} from "@/lib/personal-mode";

export const dynamic = "force-dynamic";

export interface NormalizedChannelSettings {
  whatsapp_enabled: boolean;
  instagram_enabled: boolean;
  instagram_audio_transcription: boolean;
  instagram_to_whatsapp_bridge: boolean;
  instagram_bridge_whatsapp_phone: string;
  instagram_comment_to_dm: boolean;
  instagram_comment_keywords: string[];
  instagram_comment_reply_text: string;
  instagram_followup_before_24h: boolean;
  instagram_followup_wa_fallback: boolean;
}

function normalizeChannelSettings(
  existingRaw: unknown,
  incomingRaw: unknown,
): NormalizedChannelSettings {
  const existing =
    existingRaw && typeof existingRaw === "object" && !Array.isArray(existingRaw)
      ? (existingRaw as Record<string, unknown>)
      : {};
  const incoming =
    incomingRaw && typeof incomingRaw === "object" && !Array.isArray(incomingRaw)
      ? (incomingRaw as Record<string, unknown>)
      : {};

  const pickBool = (key: string, fallback: boolean): boolean => {
    if (typeof incoming[key] === "boolean") return incoming[key] as boolean;
    if (typeof existing[key] === "boolean") return existing[key] as boolean;
    return fallback;
  };
  const pickStr = (key: string): string => {
    if (typeof incoming[key] === "string") return (incoming[key] as string).trim();
    if (typeof existing[key] === "string") return (existing[key] as string).trim();
    return "";
  };
  const rawKeywords =
    incoming.instagram_comment_keywords !== undefined
      ? incoming.instagram_comment_keywords
      : existing.instagram_comment_keywords;
  const keywords = Array.isArray(rawKeywords)
    ? rawKeywords
        .map((k) => (typeof k === "string" ? k.trim() : ""))
        .filter((k) => k.length > 0)
        .slice(0, 30)
    : typeof rawKeywords === "string"
      ? rawKeywords
          .split(/[,;\n]+/)
          .map((k) => k.trim())
          .filter((k) => k.length > 0)
          .slice(0, 30)
      : [];

  return {
    whatsapp_enabled: pickBool("whatsapp_enabled", true),
    instagram_enabled: pickBool("instagram_enabled", false),
    instagram_audio_transcription: pickBool("instagram_audio_transcription", true),
    instagram_to_whatsapp_bridge: pickBool("instagram_to_whatsapp_bridge", true),
    instagram_bridge_whatsapp_phone: pickStr("instagram_bridge_whatsapp_phone").slice(0, 40),
    instagram_comment_to_dm: pickBool("instagram_comment_to_dm", false),
    instagram_comment_keywords: keywords,
    instagram_comment_reply_text: pickStr("instagram_comment_reply_text").slice(0, 900),
    instagram_followup_before_24h: pickBool("instagram_followup_before_24h", true),
    instagram_followup_wa_fallback: pickBool("instagram_followup_wa_fallback", true),
  };
}

export const SECRET_OPTION_KEYS = [
  "google_tokens",
  "google_credentials",
  "gemini_api_key",
  "openrouter_api_key",
  "nvidia_api_key",
] as const;

type JsonObject = Record<string, unknown>;

const AUTONOMOUS_CLOSER_MODES = ["off", "proposal_generic", "sites_method"] as const;
const LEGACY_SITE_AGENT_MODES = new Set(["sarah_sites_closer", "sites", "agency"]);
const VALID_TRANSCRIPTION_METHODS = new Set(["auto", "whisper", "gemini", "openrouter", "disabled"]);
const SITE_PREVIEW_DELIVERY_TIMINGS = [
  "immediate",
  "same_day_afternoon",
  "next_day",
  "d_plus_2",
] as const;
const SITE_PREVIEW_DELIVERY_MODES = ["ping_confirm", "direct_link"] as const;

function sanitizeNonAdminFollowupStrategy(
  rawStrategy: JsonObject,
  allowProposals: boolean,
): JsonObject {
  const clean: JsonObject = { ...rawStrategy };
  if (clean.preset === "sites_closer_aula" || clean.preset === "felipe_consultive") {
    clean.preset = "generic_neutral";
  }
  delete clean.niche_saturday_rules;
  delete clean.allow_after_human_handoff_post_preview;
  for (const key of Object.keys(clean)) {
    if (/^post_preview_/i.test(key)) {
      delete clean[key];
    }
  }
  if (clean.templates && typeof clean.templates === "object" && !Array.isArray(clean.templates)) {
    const tpls = { ...(clean.templates as JsonObject) };
    delete tpls.post_preview_not_opened;
    delete tpls.post_preview_opened;
    if (!allowProposals) {
      delete tpls.proposal_sent;
    }
    clean.templates = tpls;
  }
  return clean;
}

function sanitizeNonAdminSiteOptions(opts: JsonObject, allowProposals: boolean): JsonObject {
  const clean: JsonObject = { ...opts };
  for (const key of Object.keys(clean)) {
    if (
      key === "site_preview_auto_detect" ||
      key === "site_preview_eval_model" ||
      key === "site_preview_build_model"
    ) {
      continue;
    }
    if (/^site_preview_/i.test(key)) {
      delete clean[key];
    }
  }
  clean.site_preview_auto_detect = false;
  delete clean.site_preview_enabled;
  delete clean.sarah_sites_closer;
  if (typeof clean.mode === "string" && LEGACY_SITE_AGENT_MODES.has(clean.mode.trim().toLowerCase())) {
    delete clean.mode;
  }
  if (
    typeof clean.agent_mode === "string" &&
    LEGACY_SITE_AGENT_MODES.has(clean.agent_mode.trim().toLowerCase())
  ) {
    delete clean.agent_mode;
  }
  clean.sdr_enrichment_dossier_enabled = false;
  delete clean.sdr_enrichment_dossier_mode;
  if (clean.autonomous_closer_mode === "sites_method") {
    clean.autonomous_closer_mode = "off";
  }
  if (!allowProposals) {
    if (clean.autonomous_closer_mode !== undefined) {
      clean.autonomous_closer_mode = "off";
    }
    delete clean.closer_partner_objection_ptt_enabled;
    delete clean.closer_allow_direct_contract_in_chat;
  }
  if (
    clean.followup_strategy &&
    typeof clean.followup_strategy === "object" &&
    !Array.isArray(clean.followup_strategy)
  ) {
    clean.followup_strategy = sanitizeNonAdminFollowupStrategy(
      clean.followup_strategy as JsonObject,
      allowProposals,
    );
  }
  if (clean.follow_up && typeof clean.follow_up === "object" && !Array.isArray(clean.follow_up)) {
    const fu = { ...(clean.follow_up as JsonObject) };
    delete fu.is_post_preview_schedule;
    delete fu.post_preview_delays_days;
    clean.follow_up = fu;
  }
  return clean;
}

export function sanitizeAgentOptions(
  rawOpts: JsonObject | null | undefined,
): JsonObject {
  const src: JsonObject = rawOpts && typeof rawOpts === "object" ? rawOpts : {};
  const clean: JsonObject = {};
  for (const [k, v] of Object.entries(src)) {
    if ((SECRET_OPTION_KEYS as readonly string[]).includes(k)) continue;
    clean[k] = v;
  }
  const googleTokens = src.google_tokens as { refresh_token?: string } | undefined;
  const googleCreds = typeof src.google_credentials === "string" ? src.google_credentials.trim() : "";
  clean.google_connected = Boolean(googleTokens?.refresh_token);
  clean.has_custom_google_credentials = googleCreds.length > 0;
  clean.calendar_connected_email = src.calendar_connected_email ?? null;
  return clean;
}

export function sanitizeAgentRow(
  row: JsonObject | null | undefined,
): JsonObject | null {
  if (!row) return null;
  return {
    ...row,
    disable_groups: typeof row.disable_groups === "boolean" ? row.disable_groups : true,
    options: sanitizeAgentOptions(row.options as JsonObject | undefined),
  };
}

type WebhookLogQueryParams = {
  clientId: string;
  agentId?: number | null;
  channel?: string | null;
  event?: string | null;
  search?: string | null;
  limit: number;
  offset: number;
  connectionsHint?: Array<{ instance_name?: string | null; provider?: string | null; agent_id?: number | null }>;
};

async function loadFilteredWebhookLogs(params: WebhookLogQueryParams): Promise<{
  logs: JsonObject[];
  hasMore: boolean;
  nextOffset: number;
  error?: string;
}> {
  if (!supabaseAdmin) return { logs: [], hasMore: false, nextOffset: 0 };

  const limit = Math.min(100, Math.max(1, Math.floor(params.limit || 20)));
  const offset = Math.max(0, Math.floor(params.offset || 0));
  const cleanChannel =
    params.channel === "whatsapp" || params.channel === "instagram" ? params.channel : null;
  const cleanEvent = typeof params.event === "string" ? params.event.trim() : "";
  const cleanSearch = typeof params.search === "string" ? params.search.trim().toLowerCase() : "";
  const hasFilters = Boolean(params.agentId || cleanChannel || cleanEvent || cleanSearch);

  let connections = params.connectionsHint;
  if (!connections && (params.agentId || cleanChannel)) {
    const { data: connRows } = await supabaseAdmin
      .from("channel_connections")
      .select("instance_name, provider, agent_id")
      .eq("client_id", params.clientId);
    connections = (connRows || []) as Array<{
      instance_name?: string | null;
      provider?: string | null;
      agent_id?: number | null;
    }>;
  }

  const agentInstances = new Set<string>();
  const igInstances = new Set<string>();
  const waInstances = new Set<string>();
  for (const conn of connections || []) {
    const inst = String(conn.instance_name || "").trim();
    if (!inst) continue;
    if (params.agentId && Number(conn.agent_id) === params.agentId) {
      agentInstances.add(inst);
    }
    if (isInstagramProvider(conn.provider) || inst.toLowerCase().startsWith("ig_")) {
      igInstances.add(inst);
    } else {
      waInstances.add(inst);
    }
  }

  const fetchLimit = hasFilters
    ? Math.min(500, Math.max(200, (offset + limit) * 5))
    : offset + limit + 1;

  const { data: rawLogs, error: logsErr } = await supabaseAdmin
    .from("webhook_logs")
    .select("*")
    .eq("client_id", params.clientId)
    .order("created_at", { ascending: false })
    .limit(fetchLimit);

  if (logsErr) {
    return { logs: [], hasMore: false, nextOffset: offset, error: logsErr.message };
  }

  const rows = ((rawLogs || []) as JsonObject[]).filter((log) => {
    const inst = String(log.instance_name || "").trim();
    const evName = String(log.event || "");
    const payloadObj =
      log.payload && typeof log.payload === "object" && !Array.isArray(log.payload)
        ? (log.payload as JsonObject)
        : null;

    if (params.agentId) {
      const payloadAgentId = Number(payloadObj?.agent_id ?? payloadObj?.agentId ?? 0);
      const matchesInstance = Boolean(inst) && agentInstances.has(inst);
      const matchesPayload = payloadAgentId === params.agentId;
      if (!matchesInstance && !matchesPayload) return false;
    }

    if (cleanChannel) {
      const payloadChannel = String(payloadObj?.channel || "").toLowerCase();
      const isIg =
        igInstances.has(inst) ||
        inst.toLowerCase().startsWith("ig_") ||
        payloadChannel === "instagram" ||
        evName.toLowerCase().includes("instagram");
      if (cleanChannel === "instagram" && !isIg) return false;
      if (cleanChannel === "whatsapp" && isIg) return false;
    }

    if (cleanEvent) {
      const upper = evName.toUpperCase();
      if (cleanEvent === "errors") {
        const hasPayloadErr = Boolean(payloadObj?.error || payloadObj?.suppressed || payloadObj?.reason);
        const isErrEvent =
          upper.includes("ERROR") ||
          upper.includes("FAIL") ||
          upper.includes("PAUSED") ||
          upper.includes("SKIP") ||
          upper.includes("VETO") ||
          upper.includes("TIMEOUT");
        if (!isErrEvent && !hasPayloadErr) return false;
      } else if (cleanEvent === "agent") {
        if (!upper.includes("AGENT")) return false;
      } else if (cleanEvent === "webhook") {
        if (upper.startsWith("AGENT_")) return false;
      } else if (!evName.toLowerCase().includes(cleanEvent.toLowerCase())) {
        return false;
      }
    }

    if (cleanSearch) {
      const haystack = `${evName} ${inst} ${JSON.stringify(log.payload ?? "")}`.toLowerCase();
      if (!haystack.includes(cleanSearch)) return false;
    }

    return true;
  });

  const sliced = rows.slice(offset, offset + limit);
  const hasMore = rows.length > offset + limit;
  return {
    logs: sliced,
    hasMore,
    nextOffset: offset + sliced.length,
  };
}

function parsePositiveAgentId(raw: unknown): number | null {
  const n = Number(raw);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

function preserveSecretOptions(existingOpts: JsonObject, nextOpts: JsonObject): JsonObject {
  const merged = { ...nextOpts };
  for (const key of SECRET_OPTION_KEYS) {
    if (existingOpts[key] !== undefined) {
      merged[key] = existingOpts[key];
    } else {
      delete merged[key];
    }
  }
  return merged;
}

function isMissingInboundModeError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const rec = err as { code?: unknown; message?: unknown; details?: unknown };
  const code = typeof rec.code === "string" ? rec.code : "";
  if (code === "42703" || code === "PGRST204") return true;
  const text = `${String(rec.message || "")} ${String(rec.details || "")}`.toLowerCase();
  return text.includes("inbound_mode") && (text.includes("does not exist") || text.includes("could not find") || text.includes("schema cache"));
}

async function countPersonalExclusionsForClient(clientId: string): Promise<number> {
  if (!supabaseAdmin || !clientId) return 0;
  try {
    const { count, error } = await supabaseAdmin
      .from("personal_contact_exclusions")
      .select("id", { count: "exact", head: true })
      .eq("client_id", clientId);
    if (error) return 0;
    return typeof count === "number" ? count : 0;
  } catch {
    return 0;
  }
}

async function loadAgentBundleForClient(agentId: number, clientId: string) {
  if (!supabaseAdmin) return null;
  const loadConnections = async () => {
    const withMode = await supabaseAdmin!
      .from("channel_connections")
      .select("instance_name, provider, created_at, inbound_mode")
      .eq("agent_id", agentId)
      .eq("client_id", clientId)
      .order("created_at", { ascending: true });
    if (withMode.error && isMissingInboundModeError(withMode.error)) {
      return await supabaseAdmin!
        .from("channel_connections")
        .select("instance_name, provider, created_at")
        .eq("agent_id", agentId)
        .eq("client_id", clientId)
        .order("created_at", { ascending: true });
    }
    return withMode;
  };

  const [settingsRes, kbRes, connRes, stagesRes] = await Promise.all([
    supabaseAdmin
      .from("agent_settings")
      .select("*")
      .eq("id", agentId)
      .eq("client_id", clientId)
      .maybeSingle(),
    supabaseAdmin
      .from("agent_knowledge")
      .select("*")
      .eq("agent_id", agentId)
      .eq("client_id", clientId)
      .order("created_at"),
    loadConnections(),
    supabaseAdmin
      .from("agent_stages")
      .select("*")
      .eq("agent_id", agentId)
      .eq("client_id", clientId)
      .order("order_index"),
  ]);

  if (settingsRes.error) {
    throw new Error(settingsRes.error.message);
  }
  if (!settingsRes.data) {
    return null;
  }

  const connRows = (connRes.data || []) as Array<{
    instance_name?: string;
    provider?: string | null;
    inbound_mode?: unknown;
  }>;
  const vinculoInstances = connRows
    .map((r) => String(r.instance_name || "").trim())
    .filter(Boolean);
  const waConn = connRows.find((r) => r.instance_name && !isInstagramProvider(r.provider));
  const igConn = connRows.find((r) => r.instance_name && isInstagramProvider(r.provider));

  return {
    agent: sanitizeAgentRow(settingsRes.data as JsonObject),
    knowledge: (kbRes.data || []) as JsonObject[],
    stages: (stagesRes.data || []) as JsonObject[],
    vinculoInstance: waConn?.instance_name?.trim() || "",
    vinculoInboundMode: normalizeInboundMode(waConn?.inbound_mode),
    vinculoInstagramInstance: igConn?.instance_name?.trim() || "",
    vinculoInstances,
  };
}

/**
 * GET /api/agent/settings
 * Retorna config sanitizada (sem google_tokens / google_credentials / API keys)
 * para um agente (`?agent_id=X`) e/ou bootstrap da página `/agente` (`?include_boot=1`).
 */
export async function GET(req: NextRequest): Promise<NextResponse> {
  const auth = await requireClientId(req);
  if (!auth.ok) return auth.response;
  if (!supabaseAdmin) {
    return NextResponse.json({ error: "Banco de dados indisponível" }, { status: 500 });
  }

  const sp = req.nextUrl.searchParams;
  const requestedAgentId = parsePositiveAgentId(sp.get("agent_id"));
  const includeBoot = sp.get("include_boot") === "1" || sp.get("include_boot") === "true";
  const previewLeads = sp.get("preview_leads") === "1" || sp.get("preview_leads") === "true";
  const logsOnly = sp.get("logs_only") === "1" || sp.get("logs_only") === "true";

  try {
    if (logsOnly) {
      const logLimit = Math.min(100, Math.max(1, Number(sp.get("limit")) || 20));
      const logOffset = Math.max(0, Math.floor(Number(sp.get("offset")) || 0));
      const filterAgentId = parsePositiveAgentId(sp.get("agent_id"));
      const filterChannel = sp.get("channel");
      const filterEvent = sp.get("event");
      const filterSearch = sp.get("q");

      const logsResult = await loadFilteredWebhookLogs({
        clientId: auth.clientId,
        agentId: filterAgentId,
        channel: filterChannel,
        event: filterEvent,
        search: filterSearch,
        limit: logLimit,
        offset: logOffset,
      });
      if (logsResult.error) {
        return NextResponse.json({ error: logsResult.error }, { status: 500 });
      }
      return NextResponse.json({
        success: true,
        webhookLogs: logsResult.logs,
        hasMore: logsResult.hasMore,
        nextOffset: logsResult.nextOffset,
        limit: logLimit,
      });
    }
    if (previewLeads) {
      const { data: leads, error: leadsErr } = await supabaseAdmin
        .from("leads_extraidos")
        .select("*")
        .eq("client_id", auth.clientId)
        .order("created_at", { ascending: false })
        .limit(500);
      if (leadsErr) {
        return NextResponse.json({ error: leadsErr.message }, { status: 500 });
      }
      return NextResponse.json({ success: true, leads: leads || [] });
    }

    if (!includeBoot) {
      if (!requestedAgentId) {
        const { data: agents, error } = await supabaseAdmin
          .from("agent_settings")
          .select("id, name")
          .eq("client_id", auth.clientId)
          .order("id");
        if (error) {
          return NextResponse.json({ error: error.message }, { status: 500 });
        }
        return NextResponse.json({ success: true, agents: agents || [] });
      }

      const [bundle, publicUrlRes, personalExclusionsCount] = await Promise.all([
        loadAgentBundleForClient(requestedAgentId, auth.clientId),
        supabaseAdmin
          .from("app_settings")
          .select("value")
          .eq("key", "public_url")
          .maybeSingle(),
        countPersonalExclusionsForClient(auth.clientId),
      ]);
      if (!bundle) {
        return NextResponse.json({ error: "Agente não encontrado" }, { status: 404 });
      }
      const publicUrl =
        (publicUrlRes.data as { value?: string | null } | null)?.value?.trim() ||
        process.env.NEXT_PUBLIC_APP_URL?.trim() ||
        "";
      return NextResponse.json({ success: true, publicUrl, personalExclusionsCount, ...bundle });
    }

    const [agentsRes, instancesRes, publicUrlRes] = await Promise.all([
      supabaseAdmin
        .from("agent_settings")
        .select("id, name")
        .eq("client_id", auth.clientId)
        .order("id"),
      supabaseAdmin
        .from("channel_connections")
        .select("instance_name, provider, agent_id")
        .eq("client_id", auth.clientId),
      supabaseAdmin
        .from("app_settings")
        .select("value")
        .eq("key", "public_url")
        .maybeSingle(),
    ]);

    if (agentsRes.error) {
      return NextResponse.json({ error: agentsRes.error.message }, { status: 500 });
    }

    const rawConns = (instancesRes.data || []) as Array<{
      instance_name?: string | null;
      provider?: string | null;
      agent_id?: number | null;
    }>;
    const bootLogLimit = Math.min(100, Math.max(1, Number(sp.get("limit")) || 20));
    const logsResult = await loadFilteredWebhookLogs({
      clientId: auth.clientId,
      limit: bootLogLimit,
      offset: 0,
      connectionsHint: rawConns,
    });

    const agents = (agentsRes.data || []) as Array<{ id: number; name?: string | null }>;
    const instances = Array.from(
      new Set(
        rawConns
          .filter((i) => !isInstagramProvider(i.provider))
          .map((i) => i.instance_name)
          .filter((name): name is string => Boolean(name)),
      ),
    );
    const publicUrl =
      (publicUrlRes.data as { value?: string | null } | null)?.value?.trim() ||
      process.env.NEXT_PUBLIC_APP_URL?.trim() ||
      "";
    const webhookLogs = logsResult.logs;

    let selectedId: number | null = null;
    if (requestedAgentId && agents.some((a) => a.id === requestedAgentId)) {
      selectedId = requestedAgentId;
    } else if (agents.length > 0) {
      selectedId = agents[0].id;
    }

    const [bundle, personalExclusionsCount] = await Promise.all([
      selectedId ? loadAgentBundleForClient(selectedId, auth.clientId) : Promise.resolve(null),
      countPersonalExclusionsForClient(auth.clientId),
    ]);

    return NextResponse.json({
      success: true,
      agents,
      selectedAgentId: selectedId,
      instances,
      appUrl: publicUrl,
      publicUrl,
      webhookLogs,
      webhookLogsHasMore: logsResult.hasMore,
      agent: bundle?.agent ?? null,
      knowledge: bundle?.knowledge ?? [],
      stages: bundle?.stages ?? [],
      vinculoInstance: bundle?.vinculoInstance ?? "",
      vinculoInboundMode: bundle?.vinculoInboundMode ?? "open",
      vinculoInstagramInstance: bundle?.vinculoInstagramInstance ?? "",
      personalExclusionsCount,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Erro ao carregar agente";
    return NextResponse.json({ error: msg }, { status: 500 });
  }
}

/**
 * PATCH /api/agent/settings
 * Atualiza seções permitidas do agente com escopo multi-tenant, preservação
 * de segredos e bloqueio server-side de troca de modelo para não-admins.
 */
export async function PATCH(req: NextRequest): Promise<NextResponse> {
  const auth = await requireClientId(req);
  if (!auth.ok) return auth.response;
  if (!supabaseAdmin) {
    return NextResponse.json({ error: "Banco de dados indisponível" }, { status: 500 });
  }

  try {
    const body = (await req.json().catch(() => null)) as JsonObject | null;
    if (!body || typeof body !== "object") {
      return NextResponse.json({ error: "Payload inválido" }, { status: 400 });
    }

    const agentId = parsePositiveAgentId(body.agent_id);
    if (!agentId) {
      return NextResponse.json({ error: "agent_id inválido" }, { status: 400 });
    }

    const section = String(body.section || "");
    const { data: existing, error: findErr } = await supabaseAdmin
      .from("agent_settings")
      .select("id, client_id, target_model, disable_groups, transcription_method, options, scheduler_config")
      .eq("id", agentId)
      .eq("client_id", auth.clientId)
      .maybeSingle();

    if (findErr) {
      return NextResponse.json({ error: findErr.message }, { status: 500 });
    }
    if (!existing) {
      return NextResponse.json({ error: "Agente não encontrado" }, { status: 404 });
    }

    const existingOpts = ((existing.options as JsonObject | null) || {}) as JsonObject;
    const existingSched = ((existing.scheduler_config as JsonObject | null) || {}) as JsonObject;
    const canEditModels = await isRealAdminActor(auth);
    const canConfigureSiteFeatures = auth.isAdmin && !auth.impersonating;
    const rawClaimsFeatures = (auth.claims as { features?: Record<string, boolean> } | undefined)?.features;
    const hasProposalsFeature = isFeatureEnabledForSession("proposals", {
      isAdmin: auth.isAdmin,
      impersonating: auth.impersonating,
      features: rawClaimsFeatures ?? {},
    });
    let updatePayload: JsonObject;

    if (section === "identity") {
      const limits = await getTenantSaasLimits(auth.clientId, auth.isAdmin);
      const incomingOpts = ((body.options as JsonObject | undefined) || {}) as JsonObject;
      const requestedCloserMode = incomingOpts.autonomous_closer_mode;
      const existingCloserMode = existingOpts.autonomous_closer_mode;
      const resolvedCloserMode = canConfigureSiteFeatures
        ? typeof requestedCloserMode === "string" &&
          (AUTONOMOUS_CLOSER_MODES as readonly string[]).includes(requestedCloserMode)
          ? requestedCloserMode
          : typeof existingCloserMode === "string" &&
              (AUTONOMOUS_CLOSER_MODES as readonly string[]).includes(existingCloserMode)
            ? existingCloserMode
            : undefined
        : hasProposalsFeature
          ? requestedCloserMode === "off" || requestedCloserMode === "proposal_generic"
            ? requestedCloserMode
            : existingCloserMode === "proposal_generic"
              ? "proposal_generic"
              : "off"
          : "off";

      const resolvedDeliveryTiming = canConfigureSiteFeatures
        ? typeof incomingOpts.site_preview_delivery_timing === "string" &&
          (SITE_PREVIEW_DELIVERY_TIMINGS as readonly string[]).includes(
            incomingOpts.site_preview_delivery_timing,
          )
          ? incomingOpts.site_preview_delivery_timing
          : typeof existingOpts.site_preview_delivery_timing === "string" &&
              (SITE_PREVIEW_DELIVERY_TIMINGS as readonly string[]).includes(
                existingOpts.site_preview_delivery_timing,
              )
            ? existingOpts.site_preview_delivery_timing
            : undefined
        : undefined;

      const resolvedDeliveryMode = canConfigureSiteFeatures
        ? typeof incomingOpts.site_preview_delivery_mode === "string" &&
          (SITE_PREVIEW_DELIVERY_MODES as readonly string[]).includes(
            incomingOpts.site_preview_delivery_mode,
          )
          ? incomingOpts.site_preview_delivery_mode
          : typeof existingOpts.site_preview_delivery_mode === "string" &&
              (SITE_PREVIEW_DELIVERY_MODES as readonly string[]).includes(
                existingOpts.site_preview_delivery_mode,
              )
            ? existingOpts.site_preview_delivery_mode
            : undefined
        : undefined;

      const rawMergedOpts: JsonObject = preserveSecretOptions(existingOpts, {
        ...existingOpts,
        app_url: incomingOpts.app_url ?? existingOpts.app_url ?? "",
        message_buffer_seconds: Math.min(
          20,
          Math.max(0, Math.round(Number(incomingOpts.message_buffer_seconds) || 0)),
        ),
        humanize_messages: Boolean(incomingOpts.humanize_messages),
        split_intensity: incomingOpts.split_intensity ?? existingOpts.split_intensity,
        typing_delay_mode: incomingOpts.typing_delay_mode === "fixed" ? "fixed" : "random",
        typing_delay_seconds: Number(incomingOpts.typing_delay_seconds) || 10,
        typing_delay_min_seconds: Number(incomingOpts.typing_delay_min_seconds) || 5,
        typing_delay_max_seconds: Number(incomingOpts.typing_delay_max_seconds) || 25,
        custom_goal_enabled: Boolean(incomingOpts.custom_goal_enabled),
        custom_goal_text: typeof incomingOpts.custom_goal_text === "string" ? incomingOpts.custom_goal_text : "",
        custom_goal_pause_mode:
          incomingOpts.custom_goal_pause_mode === "indefinite" ? "indefinite" : "timed",
        custom_goal_pause_minutes: Math.max(1, Number(incomingOpts.custom_goal_pause_minutes) || 30),
        ...(resolvedCloserMode !== undefined ? { autonomous_closer_mode: resolvedCloserMode } : {}),
        ...(resolvedDeliveryTiming !== undefined
          ? { site_preview_delivery_timing: resolvedDeliveryTiming }
          : {}),
        ...(resolvedDeliveryMode !== undefined
          ? { site_preview_delivery_mode: resolvedDeliveryMode }
          : {}),
        ...(canConfigureSiteFeatures || hasProposalsFeature
          ? {
              closer_partner_objection_ptt_enabled:
                incomingOpts.closer_partner_objection_ptt_enabled !== undefined
                  ? Boolean(incomingOpts.closer_partner_objection_ptt_enabled)
                  : Boolean(existingOpts.closer_partner_objection_ptt_enabled),
              closer_allow_direct_contract_in_chat:
                incomingOpts.closer_allow_direct_contract_in_chat !== undefined
                  ? Boolean(incomingOpts.closer_allow_direct_contract_in_chat)
                  : Boolean(existingOpts.closer_allow_direct_contract_in_chat),
            }
          : {}),
        web_search_enabled: canConfigureSiteFeatures
          ? Boolean(incomingOpts.web_search_enabled)
          : Boolean(existingOpts.web_search_enabled),
        custom_tools: canConfigureSiteFeatures
          ? (Array.isArray(incomingOpts.custom_tools)
            ? incomingOpts.custom_tools.filter((t): t is { name: string; description: string; webhook_url: string } => {
              if (!t || typeof t !== "object") return false;
              const obj = t as Record<string, unknown>;
              return typeof obj.name === "string" && obj.name.trim().length > 0 && typeof obj.webhook_url === "string" && obj.webhook_url.trim().length > 0;
            })
            : [])
          : (Array.isArray(existingOpts.custom_tools) ? existingOpts.custom_tools : []),
        site_preview_auto_detect: canConfigureSiteFeatures
          ? Boolean(incomingOpts.site_preview_auto_detect)
          : false,
        sdr_enrichment_dossier_enabled: canConfigureSiteFeatures
          ? (incomingOpts.sdr_enrichment_dossier_enabled !== undefined
            ? Boolean(incomingOpts.sdr_enrichment_dossier_enabled)
            : Boolean(existingOpts.sdr_enrichment_dossier_enabled))
          : false,
        sdr_enrichment_dossier_mode: canConfigureSiteFeatures
          ? (incomingOpts.sdr_enrichment_dossier_mode === "strategic" ||
            incomingOpts.sdr_enrichment_dossier_mode === "full" ||
            incomingOpts.sdr_enrichment_dossier_mode === "off"
            ? incomingOpts.sdr_enrichment_dossier_mode
            : existingOpts.sdr_enrichment_dossier_mode === "strategic" ||
              existingOpts.sdr_enrichment_dossier_mode === "full" ||
              existingOpts.sdr_enrichment_dossier_mode === "off"
              ? existingOpts.sdr_enrichment_dossier_mode
              : undefined)
          : undefined,
        site_preview_confirm_before_link: canConfigureSiteFeatures
          ? (incomingOpts.site_preview_confirm_before_link !== undefined
            ? Boolean(incomingOpts.site_preview_confirm_before_link)
            : true)
          : undefined,
        site_preview_eval_prompt: canConfigureSiteFeatures
          ? (typeof incomingOpts.site_preview_eval_prompt === "string"
            ? incomingOpts.site_preview_eval_prompt
            : existingOpts.site_preview_eval_prompt)
          : undefined,
        site_preview_ping_message: canConfigureSiteFeatures
          ? (typeof incomingOpts.site_preview_ping_message === "string"
            ? incomingOpts.site_preview_ping_message
            : existingOpts.site_preview_ping_message)
          : undefined,
        site_preview_eval_model: canEditModels
          ? (typeof incomingOpts.site_preview_eval_model === "string"
            ? incomingOpts.site_preview_eval_model
            : existingOpts.site_preview_eval_model)
          : existingOpts.site_preview_eval_model,
        site_preview_build_model: canEditModels
          ? (typeof incomingOpts.site_preview_build_model === "string"
            ? incomingOpts.site_preview_build_model
            : existingOpts.site_preview_build_model)
          : existingOpts.site_preview_build_model,
        ...(canEditModels && typeof incomingOpts.custom_goal_eval_model === "string"
          ? { custom_goal_eval_model: incomingOpts.custom_goal_eval_model }
          : existingOpts.custom_goal_eval_model !== undefined
            ? { custom_goal_eval_model: existingOpts.custom_goal_eval_model }
            : {}),
        // Segurança: apenas admin real (incluindo impersonando) pode configurar modelo reserva.
        fallback_model: canEditModels
          ? (typeof incomingOpts.fallback_model === "string"
            ? incomingOpts.fallback_model.trim()
            : existingOpts.fallback_model || "")
          : existingOpts.fallback_model || "",
        ...(incomingOpts.channel_settings && typeof incomingOpts.channel_settings === "object"
          ? {
              channel_settings: normalizeChannelSettings(
                existingOpts.channel_settings,
                incomingOpts.channel_settings,
              ),
            }
          : {}),
      });
      const mergedOpts: JsonObject = canConfigureSiteFeatures
        ? rawMergedOpts
        : sanitizeNonAdminSiteOptions(rawMergedOpts, hasProposalsFeature);

      if (canEditModels) {
        mergedOpts.reasoning_mode =
          incomingOpts.reasoning_mode === 0 ||
          incomingOpts.reasoning_mode === 1 ||
          incomingOpts.reasoning_mode === 2 ||
          incomingOpts.reasoning_mode === 3
            ? incomingOpts.reasoning_mode
            : 0;
        mergedOpts.thinking_budget =
          incomingOpts.thinking_budget === 0 ||
          incomingOpts.thinking_budget === 1 ||
          incomingOpts.thinking_budget === 2 ||
          incomingOpts.thinking_budget === 3
            ? incomingOpts.thinking_budget
            : 0;
      } else {
        // Preserva reasoning_mode e thinking_budget definidos pelo admin sem rebaixar silenciosamente.
        if (
          existingOpts.reasoning_mode === 0 ||
          existingOpts.reasoning_mode === 1 ||
          existingOpts.reasoning_mode === 2 ||
          existingOpts.reasoning_mode === 3
        ) {
          mergedOpts.reasoning_mode = existingOpts.reasoning_mode;
        } else {
          delete mergedOpts.reasoning_mode;
        }
        if (typeof existingOpts.thinking_budget === "number") {
          mergedOpts.thinking_budget = existingOpts.thinking_budget;
        } else {
          delete mergedOpts.thinking_budget;
        }
      }

      const rawMaxOut = incomingOpts.max_output_tokens;
      if (auth.isAdmin) {
        if (rawMaxOut !== undefined && rawMaxOut !== null && rawMaxOut !== "" && Number(rawMaxOut) > 0) {
          mergedOpts.max_output_tokens = Math.min(8192, Math.max(50, Math.floor(Number(rawMaxOut))));
        } else {
          delete mergedOpts.max_output_tokens;
        }
      } else {
        const cap = limits.max_output_tokens ?? 1024;
        if (typeof existingOpts.max_output_tokens === "number" && existingOpts.max_output_tokens > 0) {
          // Preserva o limite previamente configurado pelo admin sem rebaixar para 1024.
          mergedOpts.max_output_tokens = existingOpts.max_output_tokens;
        } else if (rawMaxOut !== undefined && rawMaxOut !== null && rawMaxOut !== "" && Number(rawMaxOut) > 0) {
          // Antes era auto/null e request não-admin enviou valor explícito → aplica teto do plano.
          mergedOpts.max_output_tokens = Math.min(cap, Math.max(50, Math.floor(Number(rawMaxOut))));
        } else {
          // Antes estava null/auto e nenhum valor foi enviado → mantém auto sem gravar 1024 forçado.
          delete mergedOpts.max_output_tokens;
        }
      }

      const rawTemp = incomingOpts.temperature;
      if (rawTemp !== undefined && rawTemp !== null && rawTemp !== "" && Number.isFinite(Number(rawTemp))) {
        mergedOpts.temperature = Math.min(2, Math.max(0, Number(rawTemp)));
      } else {
        delete mergedOpts.temperature;
      }

      updatePayload = {
        name: String(body.name ?? ""),
        role: String(body.role ?? ""),
        personality: String(body.personality ?? ""),
        tone: String(body.tone ?? ""),
        // Segurança: somente admin real (incluindo impersonando) pode alterar modelo do agente.
        target_model: canEditModels
          ? (body.target_model === null
            ? null
            : typeof body.target_model === "string"
              ? body.target_model
              : existing.target_model)
          : existing.target_model,
        options: mergedOpts,
        lead_intelligence_enabled: Boolean(body.lead_intelligence_enabled),
      };
    } else if (section === "prompt") {
      const promptText = String(body.main_prompt ?? "");
      if (!auth.isAdmin) {
        const limits = await getTenantSaasLimits(auth.clientId, false);
        if (promptText.length > limits.max_prompt_chars) {
          return NextResponse.json(
            {
              error: `O prompt excede o limite do seu plano (${promptText.length}/${limits.max_prompt_chars} caracteres).`,
            },
            { status: 400 }
          );
        }
      }
      updatePayload = {
        main_prompt: promptText,
      };
    } else if (section === "schedules") {
      const rawMethod = String(body.transcription_method || "auto").trim();
      const requestedMethod = VALID_TRANSCRIPTION_METHODS.has(rawMethod) ? rawMethod : "auto";
      const existingMethod =
        typeof existing.transcription_method === "string" &&
        VALID_TRANSCRIPTION_METHODS.has(existing.transcription_method)
          ? existing.transcription_method
          : "auto";
      if (!canEditModels && requestedMethod === "openrouter" && existingMethod !== "openrouter") {
        return NextResponse.json(
          { error: "Apenas administradores podem ativar o método de transcrição OpenRouter." },
          { status: 403 },
        );
      }
      updatePayload = {
        schedules: Array.isArray(body.schedules) ? body.schedules : [],
        is_24h: Boolean(body.is_24h),
        away_message: String(body.away_message ?? ""),
        disable_groups:
          typeof body.disable_groups === "boolean"
            ? body.disable_groups
            : typeof existing.disable_groups === "boolean"
              ? existing.disable_groups
              : true,
        transcription_method:
          !canEditModels && requestedMethod === "openrouter" ? existingMethod : requestedMethod,
      };
    } else if (section === "calendar") {
      const incomingOpts = ((body.options as JsonObject | undefined) || {}) as JsonObject;
      const incomingSched = ((body.scheduler_config as JsonObject | undefined) || {}) as JsonObject;
      const rawGoogleCreds =
        typeof incomingOpts.google_credentials === "string" ? incomingOpts.google_credentials.trim() : "";

      const mergedOpts: JsonObject = preserveSecretOptions(existingOpts, {
        ...existingOpts,
        calendar_enabled: Boolean(incomingOpts.calendar_enabled),
        calendar_generate_meet: Boolean(incomingOpts.calendar_generate_meet),
        calendar_send_meet_link: Boolean(incomingOpts.calendar_send_meet_link),
        calendar_default_duration: Number(incomingOpts.calendar_default_duration) || 30,
        calendar_optional_fields:
          incomingOpts.calendar_optional_fields && typeof incomingOpts.calendar_optional_fields === "object"
            ? incomingOpts.calendar_optional_fields
            : {},
        calendar_auto_capture:
          incomingOpts.calendar_auto_capture && typeof incomingOpts.calendar_auto_capture === "object"
            ? incomingOpts.calendar_auto_capture
            : {},
      });

      if (body.clear_google_credentials === true) {
        delete mergedOpts.google_credentials;
      } else if (rawGoogleCreds.length > 0) {
        mergedOpts.google_credentials = incomingOpts.google_credentials;
      }

      const defaultDuration = Number(incomingOpts.calendar_default_duration) || 30;
      const nextSched: JsonObject = {
        ...existingSched,
        calendar_id: (existingSched.calendar_id as string | undefined) || "primary",
        default_duration_minutes: defaultDuration,
        reminders: Array.isArray(incomingSched.reminders) ? incomingSched.reminders : existingSched.reminders,
        auto_promote_kanban_after_minutes:
          typeof incomingSched.auto_promote_kanban_after_minutes === "number"
            ? incomingSched.auto_promote_kanban_after_minutes
            : existingSched.auto_promote_kanban_after_minutes,
        notify_owner: Boolean(incomingSched.notify_owner),
        owner_phone:
          typeof incomingSched.owner_phone === "string" && incomingSched.owner_phone.trim()
            ? incomingSched.owner_phone.trim()
            : null,
        owner_summary_enabled: Boolean(incomingSched.owner_summary_enabled),
        owner_summary_prompt:
          typeof incomingSched.owner_summary_prompt === "string" ? incomingSched.owner_summary_prompt : "",
        // Segurança: apenas admin real (incluindo impersonando) altera o modelo de resumo do dono.
        owner_summary_model: canEditModels
          ? (typeof incomingSched.owner_summary_model === "string" && incomingSched.owner_summary_model.trim()
            ? incomingSched.owner_summary_model.trim()
            : null)
          : (existingSched.owner_summary_model ?? null),
        auto_promote_from_status:
          typeof incomingSched.auto_promote_from_status === "string" ? incomingSched.auto_promote_from_status : "",
        auto_promote_to_status:
          typeof incomingSched.auto_promote_to_status === "string" ? incomingSched.auto_promote_to_status : "",
        auto_promote_disabled: Boolean(incomingSched.auto_promote_disabled),
        pause_after_schedule_minutes: Number(incomingSched.pause_after_schedule_minutes) || 0,
      };

      const finalOpts: JsonObject = canConfigureSiteFeatures
        ? mergedOpts
        : sanitizeNonAdminSiteOptions(mergedOpts, hasProposalsFeature);

      updatePayload = {
        options: finalOpts,
        is_scheduler: Boolean(body.is_scheduler),
        scheduler_config: nextSched,
      };
    } else if (section === "toggle_active") {
      updatePayload = {
        is_active: Boolean(body.is_active),
      };
    } else if (section === "follow_up") {
      const incomingFollowUp: JsonObject =
        body.follow_up && typeof body.follow_up === "object" && !Array.isArray(body.follow_up)
          ? { ...(body.follow_up as JsonObject) }
          : {};
      const existingFollowUp: JsonObject =
        existingOpts.follow_up && typeof existingOpts.follow_up === "object" && !Array.isArray(existingOpts.follow_up)
          ? (existingOpts.follow_up as JsonObject)
          : {};

      if (!canEditModels) {
        // Segurança: apenas admin real (incluindo impersonando) pode alterar `contextual_ai_model`.
        if (
          typeof existingFollowUp.contextual_ai_model === "string" &&
          existingFollowUp.contextual_ai_model.trim()
        ) {
          incomingFollowUp.contextual_ai_model = existingFollowUp.contextual_ai_model;
        } else {
          delete incomingFollowUp.contextual_ai_model;
        }
      }
      if (!canConfigureSiteFeatures) {
        delete incomingFollowUp.is_post_preview_schedule;
        delete incomingFollowUp.post_preview_delays_days;
      }

      const hasChannelSettings =
        body.channel_settings && typeof body.channel_settings === "object";
      const rawMergedFollowUpOpts: JsonObject = preserveSecretOptions(existingOpts, {
        ...existingOpts,
        follow_up: incomingFollowUp,
        ...(hasChannelSettings
          ? {
              channel_settings: normalizeChannelSettings(
                existingOpts.channel_settings,
                body.channel_settings,
              ),
            }
          : {}),
      });

      if (
        body.followup_strategy &&
        typeof body.followup_strategy === "object" &&
        !Array.isArray(body.followup_strategy)
      ) {
        const incomingStrategy: JsonObject = { ...(body.followup_strategy as JsonObject) };
        const existingStrategy: JsonObject =
          existingOpts.followup_strategy &&
          typeof existingOpts.followup_strategy === "object" &&
          !Array.isArray(existingOpts.followup_strategy)
            ? (existingOpts.followup_strategy as JsonObject)
            : {};
        if (!canEditModels) {
          if (typeof existingStrategy.ai_model === "string" && existingStrategy.ai_model.trim()) {
            incomingStrategy.ai_model = existingStrategy.ai_model;
          } else {
            delete incomingStrategy.ai_model;
          }
        }
        rawMergedFollowUpOpts.followup_strategy = canConfigureSiteFeatures
          ? incomingStrategy
          : sanitizeNonAdminFollowupStrategy(incomingStrategy, hasProposalsFeature);
      }

      const mergedOpts: JsonObject = canConfigureSiteFeatures
        ? rawMergedFollowUpOpts
        : sanitizeNonAdminSiteOptions(rawMergedFollowUpOpts, hasProposalsFeature);

      updatePayload = {
        options: mergedOpts,
      };
    } else if (section === "channel_settings" || section === "channels") {
      const incomingChannelSettings =
        body.channel_settings && typeof body.channel_settings === "object"
          ? body.channel_settings
          : body.options && typeof body.options === "object"
            ? (body.options as JsonObject).channel_settings
            : {};
      const rawInboundMode =
        body.inbound_mode !== undefined
          ? body.inbound_mode
          : incomingChannelSettings && typeof incomingChannelSettings === "object"
            ? (incomingChannelSettings as JsonObject).inbound_mode
            : undefined;
      if (rawInboundMode !== undefined) {
        const modeStr = typeof rawInboundMode === "string" ? rawInboundMode.trim() : "";
        if (modeStr !== "open" && modeStr !== "personal_leads_only") {
          return NextResponse.json(
            { error: "inbound_mode inválido. Use 'open' ou 'personal_leads_only'." },
            { status: 400 },
          );
        }
        const normalizedMode = normalizeInboundMode(modeStr);
        const { data: boundConns } = await supabaseAdmin
          .from("channel_connections")
          .select("instance_name, provider, provider_config")
          .eq("agent_id", agentId)
          .eq("client_id", auth.clientId);
        const waConns = ((boundConns || []) as Array<{
          instance_name?: string | null;
          provider?: string | null;
          provider_config?: Record<string, unknown> | null;
        }>).filter((c) => c.instance_name && !isInstagramProvider(c.provider));

        if (waConns.length > 0) {
          const waNames = waConns.map((c) => String(c.instance_name));
          const { error: modeUpdErr } = await supabaseAdmin
            .from("channel_connections")
            .update({ inbound_mode: normalizedMode })
            .eq("agent_id", agentId)
            .eq("client_id", auth.clientId)
            .in("instance_name", waNames);
          if (modeUpdErr) {
            if (isMissingInboundModeError(modeUpdErr)) {
              return NextResponse.json(
                {
                  error: "A coluna inbound_mode ainda não existe no banco. Aplique a migration 042_personal_number_mode.sql.",
                  migrationRequired: true,
                },
                { status: 409 },
              );
            }
            return NextResponse.json({ error: modeUpdErr.message }, { status: 500 });
          }

          await Promise.all(
            waConns.map(async (conn) => {
              const instName = String(conn.instance_name);
              invalidateInstanceInboundModeCache(instName);
              try {
                const chMod = await import("@/lib/channel");
                chMod.invalidateChannelCache?.(instName);
              } catch {
                // Best-effort
              }
              await syncProviderPersonalModeSettings({
                instanceName: instName,
                provider: conn.provider ?? null,
                inboundMode: normalizedMode,
                providerConfig: conn.provider_config ?? null,
              }).catch(() => null);
            }),
          );
        }
      }
      const rawChannelOpts: JsonObject = preserveSecretOptions(existingOpts, {
        ...existingOpts,
        channel_settings: normalizeChannelSettings(
          existingOpts.channel_settings,
          incomingChannelSettings,
        ),
      });
      const mergedOpts: JsonObject = canConfigureSiteFeatures
        ? rawChannelOpts
        : sanitizeNonAdminSiteOptions(rawChannelOpts, hasProposalsFeature);
      updatePayload = {
        options: mergedOpts,
      };
    } else {
      return NextResponse.json({ error: "Seção de atualização desconhecida" }, { status: 400 });
    }

    const { data: updated, error: updateErr } = await supabaseAdmin
      .from("agent_settings")
      .update(updatePayload)
      .eq("id", agentId)
      .eq("client_id", auth.clientId)
      .select("*")
      .single();

    if (updateErr) {
      return NextResponse.json({ error: updateErr.message }, { status: 500 });
    }

    invalidateAgentConfigCache(agentId);
    return NextResponse.json({
      success: true,
      agent: sanitizeAgentRow(updated as JsonObject),
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Erro ao salvar configurações";
    return NextResponse.json({ error: msg }, { status: 500 });
  }
}

/**
 * POST /api/agent/settings
 * Ações estruturais escopadas no tenant: criar agente, vincular instância e CRUD de etapas.
 */
export async function POST(req: NextRequest): Promise<NextResponse> {
  const auth = await requireClientId(req);
  if (!auth.ok) return auth.response;
  if (!supabaseAdmin) {
    return NextResponse.json({ error: "Banco de dados indisponível" }, { status: 500 });
  }

  try {
    const body = (await req.json().catch(() => null)) as JsonObject | null;
    if (!body || typeof body !== "object") {
      return NextResponse.json({ error: "Payload inválido" }, { status: 400 });
    }

    const action = String(body.action || "");

    if (action === "create_agent") {
      const agentDenied = await assertTenantCanCreateAgent(auth.clientId, auth.isAdmin);
      if (agentDenied) return agentDenied;
      const name = String(body.name || "").trim();
      if (!name) {
        return NextResponse.json({ error: "Nome do agente é obrigatório" }, { status: 400 });
      }
      const canEditModels = await isRealAdminActor(auth);
      const rawMethod = String(body.transcription_method || "auto").trim();
      const requestedMethod = VALID_TRANSCRIPTION_METHODS.has(rawMethod) ? rawMethod : "auto";
      if (!canEditModels && requestedMethod === "openrouter") {
        return NextResponse.json(
          { error: "Apenas administradores podem criar agente com método de transcrição OpenRouter." },
          { status: 403 },
        );
      }
      const insertPayload: JsonObject = {
        name,
        role: String(body.role || "Assistente Virtual"),
        personality: String(body.personality || "Educado e direto"),
        tone: String(body.tone || "Profissional"),
        main_prompt: String(
          body.main_prompt || "Seja muito prestativo e use a base de conhecimento para responder dúvidas.",
        ),
        is_active: body.is_active !== undefined ? Boolean(body.is_active) : true,
        is_24h: body.is_24h !== undefined ? Boolean(body.is_24h) : false,
        disable_groups: body.disable_groups !== undefined ? Boolean(body.disable_groups) : true,
        transcription_method: requestedMethod,
        client_id: auth.clientId,
        schedules: Array.isArray(body.schedules) ? body.schedules : [],
      };
      if (canEditModels && typeof body.target_model === "string" && body.target_model.trim()) {
        insertPayload.target_model = body.target_model.trim();
      }

      const { data: created, error } = await supabaseAdmin
        .from("agent_settings")
        .insert(insertPayload)
        .select("*")
        .single();
      if (error) {
        return NextResponse.json({ error: error.message }, { status: 500 });
      }
      invalidateAgentConfigCache((created as { id?: number }).id);
      return NextResponse.json({
        success: true,
        agent: sanitizeAgentRow(created as JsonObject),
      });
    }

    if (action === "bind_instance") {
      const agentId = parsePositiveAgentId(body.agent_id);
      const hasInstanceField = body.instance_name !== undefined;
      const instanceName = typeof body.instance_name === "string" ? body.instance_name.trim() : "";
      const force = Boolean(body.force);
      const channelFamilyParam =
        body.channel_family === "instagram" || body.channel_family === "whatsapp"
          ? body.channel_family
          : null;

      if (!agentId || (!hasInstanceField && body.instance_name !== null)) {
        return NextResponse.json({ error: "agent_id e instance_name são obrigatórios" }, { status: 400 });
      }

      const { data: agentOwned } = await supabaseAdmin
        .from("agent_settings")
        .select("id")
        .eq("id", agentId)
        .eq("client_id", auth.clientId)
        .maybeSingle();
      if (!agentOwned) {
        return NextResponse.json({ error: "Agente não encontrado" }, { status: 404 });
      }

      // Desvincular conexão do próprio tenant (`instance_name: ""` ou `null`)
      if (!instanceName) {
        const { data: agentConns, error: listErr } = await supabaseAdmin
          .from("channel_connections")
          .select("instance_name, provider")
          .eq("agent_id", agentId)
          .eq("client_id", auth.clientId);

        if (listErr) {
          return NextResponse.json({ error: listErr.message }, { status: 500 });
        }

        const toUnlink = ((agentConns || []) as Array<{ instance_name?: string | null; provider?: string | null }>)
          .filter((c) => {
            if (!c.instance_name) return false;
            if (!channelFamilyParam) return true;
            return getChannelFamily(c.provider) === channelFamilyParam;
          })
          .map((c) => String(c.instance_name));

        if (toUnlink.length > 0) {
          const { error: unlinkErr } = await supabaseAdmin
            .from("channel_connections")
            .update({ agent_id: null })
            .eq("agent_id", agentId)
            .eq("client_id", auth.clientId)
            .in("instance_name", toUnlink);

          if (unlinkErr) {
            return NextResponse.json({ error: unlinkErr.message }, { status: 500 });
          }
        }

        invalidateAgentConfigCache(agentId);
        return NextResponse.json({ success: true, instance_name: "", unlinked: true });
      }

      const { data: existingConn } = await supabaseAdmin
        .from("channel_connections")
        .select("agent_id, instance_name, client_id, provider")
        .eq("instance_name", instanceName)
        .maybeSingle();

      if (existingConn && existingConn.client_id && existingConn.client_id !== auth.clientId) {
        return NextResponse.json(
          { error: "Esta instância pertence a outro cliente." },
          { status: 403 },
        );
      }

      if (existingConn && !existingConn.client_id) {
        return NextResponse.json(
          { error: "Esta instância não possui proprietário vinculado nesta conta." },
          { status: 403 },
        );
      }

      if (!existingConn) {
        const instDenied = await assertTenantCanCreateInstance(auth.clientId, auth.isAdmin);
        if (instDenied) return instDenied;
        return NextResponse.json(
          { error: "Instância não registrada nesta conta. Conecte-a primeiro em Conexões (/whatsapp)." },
          { status: 403 },
        );
      }

      if (!force && existingConn.agent_id && existingConn.agent_id !== agentId) {
        return NextResponse.json(
          {
            success: false,
            conflict: true,
            existing_agent_id: existingConn.agent_id,
          },
          { status: 409 },
        );
      }

      const targetFamily = getChannelFamily(
        (existingConn as { provider?: string | null }).provider,
      );

      const { error: updErr } = await supabaseAdmin
        .from("channel_connections")
        .update({ agent_id: agentId })
        .eq("instance_name", instanceName)
        .eq("client_id", auth.clientId);
      if (updErr) {
        return NextResponse.json({ error: updErr.message }, { status: 500 });
      }

      // Trap #19: desvincula apenas outras conexões da MESMA família de canal (whatsapp vs instagram),
      // permitindo que o mesmo agente (ex.: Sarah) atenda WhatsApp + Instagram simultaneamente!
      const { data: agentConns } = await supabaseAdmin
        .from("channel_connections")
        .select("instance_name, provider")
        .eq("agent_id", agentId)
        .eq("client_id", auth.clientId)
        .neq("instance_name", instanceName);

      const sameFamilyOthers = ((agentConns || []) as Array<{ instance_name: string; provider?: string | null }>)
        .filter((c) => getChannelFamily(c.provider) === targetFamily)
        .map((c) => c.instance_name);

      if (sameFamilyOthers.length > 0) {
        await supabaseAdmin
          .from("channel_connections")
          .update({ agent_id: null })
          .eq("agent_id", agentId)
          .eq("client_id", auth.clientId)
          .in("instance_name", sameFamilyOthers);
      }

      invalidateAgentConfigCache(agentId);
      if (existingConn.agent_id && existingConn.agent_id !== agentId) {
        invalidateAgentConfigCache(Number(existingConn.agent_id));
      }

      return NextResponse.json({ success: true, instance_name: instanceName });
    }

    if (action === "clone_agent") {
      const sourceAgentId = parsePositiveAgentId(body.source_agent_id ?? body.agent_id);
      const newName = String(body.new_name ?? body.name ?? "").trim();
      const targetInstanceName = body.target_instance_name ?? body.instance_name;
      if (!sourceAgentId || !newName) {
        return NextResponse.json(
          { error: "source_agent_id e new_name são obrigatórios" },
          { status: 400 },
        );
      }

      const cloned = await cloneAgentForClient({
        clientId: auth.clientId,
        sourceAgentId,
        newName,
        targetInstanceName: targetInstanceName ? String(targetInstanceName).trim() : null,
        cloneKnowledge: body.clone_knowledge !== false,
        cloneStages: body.clone_stages !== false,
        cloneCalendarConfig: Boolean(body.clone_calendar_config),
        cloneAutomation: Boolean(body.clone_automation),
        isAdmin: auth.isAdmin,
      });

      if (!cloned.ok) {
        return NextResponse.json({ error: cloned.error || "Falha ao duplicar agente" }, { status: cloned.status });
      }

      return NextResponse.json({
        success: true,
        agent: sanitizeAgentRow(cloned.agent),
        cloned_knowledge_count: cloned.clonedKnowledgeCount,
        cloned_stages_count: cloned.clonedStagesCount,
        cloned_automations_count: cloned.clonedAutomationsCount,
        bound_instance: cloned.boundInstance,
      });
    }

    if (action === "create_stage") {
      const agentId = parsePositiveAgentId(body.agent_id);
      const title = String(body.title || "").trim();
      if (!agentId || !title) {
        return NextResponse.json({ error: "agent_id e title são obrigatórios" }, { status: 400 });
      }
      const { data: agentOwned } = await supabaseAdmin
        .from("agent_settings")
        .select("id")
        .eq("id", agentId)
        .eq("client_id", auth.clientId)
        .maybeSingle();
      if (!agentOwned) {
        return NextResponse.json({ error: "Agente não encontrado" }, { status: 404 });
      }

      const { data: stage, error } = await supabaseAdmin
        .from("agent_stages")
        .insert({
          agent_id: agentId,
          client_id: auth.clientId,
          title,
          goal_prompt: String(body.goal_prompt || ""),
          order_index: Number.isFinite(Number(body.order_index)) ? Number(body.order_index) : 0,
        })
        .select("*")
        .single();
      if (error) {
        return NextResponse.json({ error: error.message }, { status: 500 });
      }
      invalidateAgentConfigCache(agentId);
      return NextResponse.json({ success: true, stage });
    }

    if (action === "update_stage") {
      const stageId = String(body.stage_id || "").trim();
      if (!stageId) {
        return NextResponse.json({ error: "stage_id obrigatório" }, { status: 400 });
      }
      const hasTitle = typeof body.title === "string";
      const cleanTitle = hasTitle ? String(body.title).trim() : "";
      if (hasTitle && !cleanTitle) {
        return NextResponse.json({ error: "O título da etapa não pode ficar vazio." }, { status: 400 });
      }

      const rawCaptured = Array.isArray(body.captured_variables) ? body.captured_variables : [];
      const sanitizedCaptured: Array<{ name: string; description: string; type: string }> = [];
      for (const item of rawCaptured) {
        if (!item || typeof item !== "object") continue;
        const row = item as Record<string, unknown>;
        const name = String(row.name ?? "").trim();
        const description = String(row.description ?? "").trim();
        const type = String(row.type || "fixa");
        if (!name && !description) continue;
        if (!/^[a-zA-Z0-9_]+$/.test(name)) {
          return NextResponse.json(
            {
              error: `Nome de variável inválido ("${name || "vazio"}"). Use apenas letras, números e underline (_).`,
            },
            { status: 400 },
          );
        }
        sanitizedCaptured.push({ name, description, type });
      }

      const cleanCondVar =
        typeof body.condition_variable === "string" ? body.condition_variable.trim() : null;
      if (cleanCondVar && !/^[a-zA-Z0-9_]+$/.test(cleanCondVar)) {
        return NextResponse.json(
          {
            error: `Nome da variável da condição inválido ("${cleanCondVar}"). Use apenas letras, números e underline (_).`,
          },
          { status: 400 },
        );
      }

      const stagePatch: JsonObject = {
        goal_prompt: String(body.goal_prompt ?? ""),
        condition_variable: cleanCondVar || null,
        condition_operator: cleanCondVar ? (body.condition_operator ?? "equals") : null,
        condition_value: cleanCondVar ? (body.condition_value ?? null) : null,
        captured_variables: sanitizedCaptured,
      };
      if (hasTitle && cleanTitle) {
        stagePatch.title = cleanTitle;
      }

      const { data: updated, error } = await supabaseAdmin
        .from("agent_stages")
        .update(stagePatch)
        .eq("id", stageId)
        .eq("client_id", auth.clientId)
        .select("*")
        .maybeSingle();
      if (error) {
        return NextResponse.json({ error: error.message }, { status: 500 });
      }
      if (!updated) {
        return NextResponse.json({ error: "Etapa não encontrada" }, { status: 404 });
      }
      invalidateAgentConfigCache((updated as { agent_id?: number }).agent_id);
      return NextResponse.json({ success: true, stage: updated });
    }

    if (action === "delete_stage") {
      const stageId = String(body.stage_id || "").trim();
      if (!stageId) {
        return NextResponse.json({ error: "stage_id obrigatório" }, { status: 400 });
      }
      const { data: deleted, error } = await supabaseAdmin
        .from("agent_stages")
        .delete()
        .eq("id", stageId)
        .eq("client_id", auth.clientId)
        .select("id, agent_id")
        .maybeSingle();
      if (error) {
        return NextResponse.json({ error: error.message }, { status: 500 });
      }
      if (!deleted) {
        return NextResponse.json({ error: "Etapa não encontrada" }, { status: 404 });
      }
      invalidateAgentConfigCache((deleted as { agent_id?: number }).agent_id);
      return NextResponse.json({ success: true });
    }

    if (action === "reorder_stages") {
      const agentId = parsePositiveAgentId(body.agent_id);
      const stageIds = Array.isArray(body.stage_ids)
        ? body.stage_ids.map((id) => String(id))
        : [];
      if (!agentId || stageIds.length === 0) {
        return NextResponse.json({ error: "agent_id e stage_ids são obrigatórios" }, { status: 400 });
      }
      const { data: agentOwned } = await supabaseAdmin
        .from("agent_settings")
        .select("id")
        .eq("id", agentId)
        .eq("client_id", auth.clientId)
        .maybeSingle();
      if (!agentOwned) {
        return NextResponse.json({ error: "Agente não encontrado" }, { status: 404 });
      }

      await Promise.all(
        stageIds.map((sid, idx) =>
          supabaseAdmin!
            .from("agent_stages")
            .update({ order_index: idx })
            .eq("id", sid)
            .eq("agent_id", agentId)
            .eq("client_id", auth.clientId),
        ),
      );
      invalidateAgentConfigCache(agentId);
      return NextResponse.json({ success: true });
    }

    return NextResponse.json({ error: "Ação desconhecida" }, { status: 400 });
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Erro ao processar requisição";
    return NextResponse.json({ error: msg }, { status: 500 });
  }
}

/**
 * DELETE /api/agent/settings?agent_id=X
 * Remove um agente do cliente autenticado (mantendo ao menos 1 agente).
 */
export async function DELETE(req: NextRequest): Promise<NextResponse> {
  const auth = await requireClientId(req);
  if (!auth.ok) return auth.response;
  if (!supabaseAdmin) {
    return NextResponse.json({ error: "Banco de dados indisponível" }, { status: 500 });
  }

  let agentId = parsePositiveAgentId(req.nextUrl.searchParams.get("agent_id"));
  if (!agentId) {
    const body = (await req.json().catch(() => null)) as { agent_id?: unknown } | null;
    agentId = parsePositiveAgentId(body?.agent_id);
  }
  if (!agentId) {
    return NextResponse.json({ error: "agent_id inválido" }, { status: 400 });
  }

  try {
    const { data: allClientAgents, error: listErr } = await supabaseAdmin
      .from("agent_settings")
      .select("id")
      .eq("client_id", auth.clientId);
    if (listErr) {
      return NextResponse.json({ error: listErr.message }, { status: 500 });
    }
    const ownAgents = (allClientAgents || []) as Array<{ id: number }>;
    if (!ownAgents.some((a) => a.id === agentId)) {
      return NextResponse.json({ error: "Agente não encontrado" }, { status: 404 });
    }
    if (ownAgents.length <= 1) {
      return NextResponse.json(
        { error: "Não é possível excluir o único agente restante." },
        { status: 400 },
      );
    }

    // Desvincula referências de channel_connections e sessions antes de excluir o agente
    await Promise.all([
      supabaseAdmin
        .from("channel_connections")
        .update({ agent_id: null })
        .eq("agent_id", agentId)
        .eq("client_id", auth.clientId),
      supabaseAdmin
        .from("sessions")
        .update({ agent_id: null })
        .eq("agent_id", agentId)
        .eq("client_id", auth.clientId),
    ]);

    const { data: deleted, error: delErr } = await supabaseAdmin
      .from("agent_settings")
      .delete()
      .eq("id", agentId)
      .eq("client_id", auth.clientId)
      .select("id")
      .maybeSingle();

    if (delErr) {
      return NextResponse.json({ error: delErr.message }, { status: 500 });
    }
    if (!deleted) {
      return NextResponse.json({ error: "Agente não encontrado" }, { status: 404 });
    }

    invalidateAgentConfigCache(agentId);
    return NextResponse.json({ success: true, deleted_id: agentId });
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Erro ao excluir agente";
    return NextResponse.json({ error: msg }, { status: 500 });
  }
}

