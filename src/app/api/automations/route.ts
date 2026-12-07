import { NextRequest, NextResponse } from "next/server";
import { supabaseAdmin as supabase } from "@/lib/supabase_admin";
import { isInstanceOwnedByClient, requireClientId } from "@/lib/tenant";
import { requireFeatureAccess } from "@/lib/saas-limits";
import { validateCampaignInstanceAccess, validateClientAgentAccess } from "@/lib/campaign-instance-access";
import { isAutoPoolInstance } from "@/lib/campaign-pool";
import { enforceClientDefaultModel } from "@/lib/enforce-model";
import { parseMinReviews } from "@/lib/scraper-review-count";
import {
  parseGoogleYear,
  parseMaxReviews,
  parseMinCapitalSocial,
  parseRatingBound,
  parseSiteFilterMode,
  validateGoogleYearRange,
  validateRatingRange,
  validateReviewCountRange,
} from "@/lib/scraper-lead-filters";

export const dynamic = "force-dynamic";

const AUTOMATION_LIST_COLUMNS_BASE =
  "id, client_id, name, agent_id, instance_name, niches, regions, scrape_filters, scrape_max_leads, dispatch_template, dispatch_min_interval, dispatch_max_interval, dispatch_personalize, dispatch_humanize, dispatch_ai_model, dispatch_ai_prompt, dispatch_media_url, dispatch_media_type, dispatch_media_caption, dispatch_media_file_name, dispatch_media_mimetype, lead_intelligence_enabled, followup_enabled, followup_steps, followup_min_interval, followup_max_interval, followup_ai_enabled, followup_ai_model, followup_ai_prompt, allowed_start_hour, allowed_end_hour, phase, status, scraped_count, last_error, last_error_at, started_at, finished_at, scrape_finished_at, dispatch_finished_at, campaign_id, followup_campaign_id, created_at, updated_at";

const AUTOMATION_LIST_COLUMNS_EXT =
  `${AUTOMATION_LIST_COLUMNS_BASE}, channel, site_generation_enabled, site_generation_mode, site_generation_prompt`;

const DEFAULT_AUTOMATIONS_LIMIT = 200;
const MAX_AUTOMATIONS_LIMIT = 500;

function applySafeRange<T>(query: T, offset: number, limit: number): T {
  const q = query as unknown as {
    range?: (from: number, to: number) => T;
    limit?: (n: number) => T;
  };
  if (typeof q.range === "function") return q.range(offset, offset + limit - 1);
  if (typeof q.limit === "function") return q.limit(offset + limit);
  return query;
}

/**
 * GET  /api/automations             → lista do cliente atual (admin vê todas)
 * POST /api/automations             → cria nova (status='draft', phase='idle')
 */
export async function GET(req: NextRequest) {
  try {
    const ctx = await requireClientId(req);
    if (!ctx.ok) return ctx.response;
    const denied = requireFeatureAccess(ctx, ["automacao", "prospeccao_sites"]);
    if (denied) return denied;

    const source = req.nextUrl.searchParams.get("source");
    const rawLimit = Number(req.nextUrl.searchParams.get("limit"));
    const rawOffset = Number(req.nextUrl.searchParams.get("offset"));
    const limit = Number.isFinite(rawLimit) && rawLimit > 0
      ? Math.min(MAX_AUTOMATIONS_LIMIT, Math.floor(rawLimit))
      : DEFAULT_AUTOMATIONS_LIMIT;
    const offset = Number.isFinite(rawOffset) && rawOffset >= 0 ? Math.floor(rawOffset) : 0;

    const buildQuery = (columns: string) => {
      const qBase = supabase
        .from("automations")
        .select(columns)
        .eq("client_id", ctx.clientId)
        .order("created_at", { ascending: false });
      const filtered = source ? qBase.filter("scrape_filters->>_source", "eq", source) : qBase;
      return applySafeRange(filtered, offset, limit);
    };

    let { data, error } = await buildQuery(AUTOMATION_LIST_COLUMNS_EXT);
    if (error && ((error as { code?: string }).code === "PGRST204" || (error as { code?: string }).code === "42703")) {
      const retry = await buildQuery(AUTOMATION_LIST_COLUMNS_BASE);
      data = retry.data;
      error = retry.error;
    }
    if (error) throw error;
    return NextResponse.json({
      success: true,
      automations: data || [],
      pagination: {
        limit,
        offset,
        returned: Array.isArray(data) ? data.length : 0,
        hasMore: Array.isArray(data) && data.length === limit,
      },
    });
  } catch (e: unknown) {
    console.error("[automations/GET] Erro:", e instanceof Error ? e.message : e);
    return NextResponse.json({ success: false, error: "Falha ao listar automações" }, { status: 500 });
  }
}

// Defaults SEGUROS pra WhatsApp (Evolution / Baileys). Anti-banimento:
//   - 60-180s aleatório entre disparos (média ~2 min) = ~30 envios/hora
//   - 60-240s aleatório entre follow-ups (mais humano)
//   - Janela 09-20h (horário comercial padrão)
const DEFAULTS = {
  scrape_max_leads: 200,
  dispatch_min_interval: 60,
  dispatch_max_interval: 180,
  followup_min_interval: 60,
  followup_max_interval: 240,
  allowed_start_hour: 9,
  allowed_end_hour: 20,
};

export async function POST(req: NextRequest) {
  try {
    const ctx = await requireClientId(req);
    if (!ctx.ok) return ctx.response;
    const denied = requireFeatureAccess(ctx, ["automacao", "prospeccao_sites"]);
    if (denied) return denied;

    const input: unknown = await req.json();
    if (!input || typeof input !== "object" || Array.isArray(input)) {
      return NextResponse.json({ success: false, error: "O corpo deve ser um objeto." }, { status: 400 });
    }
    const body = input as Record<string, unknown>;
    // Mesmo limite do formulário de automações.
    if (body.scrape_max_leads !== undefined && (
      typeof body.scrape_max_leads !== "number" || !Number.isInteger(body.scrape_max_leads) ||
      body.scrape_max_leads < 1 || body.scrape_max_leads > 5000
    )) {
      return NextResponse.json({ success: false, error: "scrape_max_leads deve ser um inteiro entre 1 e 5000." }, { status: 400 });
    }
    if (body.scrape_filters !== undefined) {
      if (!body.scrape_filters || typeof body.scrape_filters !== "object" || Array.isArray(body.scrape_filters)) {
        return NextResponse.json({ success: false, error: "scrape_filters deve ser um objeto." }, { status: 400 });
      }
      const filters = body.scrape_filters as Record<string, unknown>;
      if (Object.entries(filters).some(([key, value]) => key.startsWith("_") && !(key === "_source" && value === "prospeccao-sites"))) {
        return NextResponse.json({ success: false, error: "scrape_filters contém marcadores reservados ao servidor." }, { status: 400 });
      }
      const minReviews = parseMinReviews(filters.minReviews);
      if (minReviews === null) {
        return NextResponse.json({ success: false, error: "minReviews deve ser um inteiro entre 0 e 2147483647." }, { status: 400 });
      }
      const maxReviews = parseMaxReviews(filters.maxReviews);
      if (maxReviews === null) {
        return NextResponse.json({ success: false, error: "maxReviews deve ser um inteiro entre 0 e 2147483647." }, { status: 400 });
      }
      const reviewRangeErr = validateReviewCountRange(minReviews, maxReviews);
      if (reviewRangeErr) {
        return NextResponse.json({ success: false, error: reviewRangeErr }, { status: 400 });
      }
      const minRating = parseRatingBound(filters.minRating);
      if (minRating === null) {
        return NextResponse.json({ success: false, error: "minRating deve ser um número entre 0 e 5." }, { status: 400 });
      }
      const maxRating = parseRatingBound(filters.maxRating);
      if (maxRating === null) {
        return NextResponse.json({ success: false, error: "maxRating deve ser um número entre 0 e 5." }, { status: 400 });
      }
      const ratingRangeErr = validateRatingRange(minRating, maxRating);
      if (ratingRangeErr) {
        return NextResponse.json({ success: false, error: ratingRangeErr }, { status: 400 });
      }
      const googleYearFrom = parseGoogleYear(filters.googleYearFrom);
      if (googleYearFrom === null) {
        return NextResponse.json({ success: false, error: "googleYearFrom deve ser um ano válido (ex.: 2019) ou 0." }, { status: 400 });
      }
      const googleYearTo = parseGoogleYear(filters.googleYearTo);
      if (googleYearTo === null) {
        return NextResponse.json({ success: false, error: "googleYearTo deve ser um ano válido (ex.: 2026) ou 0." }, { status: 400 });
      }
      const yearRangeErr = validateGoogleYearRange(googleYearFrom, googleYearTo);
      if (yearRangeErr) {
        return NextResponse.json({ success: false, error: yearRangeErr }, { status: 400 });
      }
      if (filters.filterWithInstagram !== undefined && typeof filters.filterWithInstagram !== "boolean") {
        return NextResponse.json({ success: false, error: "filterWithInstagram deve ser um booleano." }, { status: 400 });
      }
      for (const flagKey of [
        "turboMode",
        "filterClosedBusinesses",
        "auditSiteHealth",
        "enrichCnpj",
        "prioritizePartnerPhone",
        "validateWhatsApp",
        "excludeMei",
        "excludeFranchises",
        "huntPartnerDirectPhone",
        "expandNeighborhoods",
        "prioritize_by_score",
        "discoverInstagram",
      ] as const) {
        if (filters[flagKey] !== undefined && typeof filters[flagKey] !== "boolean") {
          return NextResponse.json({ success: false, error: `${flagKey} deve ser um booleano.` }, { status: 400 });
        }
      }
      if (filters.outreach_channel !== undefined) {
        const ch = String(filters.outreach_channel).trim().toLowerCase();
        if (ch !== "whatsapp" && ch !== "instagram" && ch !== "cascade") {
          return NextResponse.json(
            { success: false, error: 'outreach_channel inválido. Use "whatsapp", "instagram" ou "cascade".' },
            { status: 400 },
          );
        }
      }
      if (
        filters.instagram_instance_name !== undefined &&
        filters.instagram_instance_name !== null &&
        typeof filters.instagram_instance_name !== "string"
      ) {
        return NextResponse.json({ success: false, error: "instagram_instance_name deve ser texto." }, { status: 400 });
      }
      if (parseSiteFilterMode(filters.siteFilterMode) === null) {
        return NextResponse.json({ success: false, error: "siteFilterMode inválido." }, { status: 400 });
      }
      if (parseMinCapitalSocial(filters.minCapitalSocial) === null) {
        return NextResponse.json({ success: false, error: "minCapitalSocial deve ser um número >= 0." }, { status: 400 });
      }
    }
    // SaaS guard: cliente não escolhe modelo. Sobrescreve dispatch_ai_model
    // e followup_ai_model do body pelo client.default_ai_model. Admin livre.
    await enforceClientDefaultModel(body, ctx, ["dispatch_ai_model", "followup_ai_model"]);
    if (typeof body.name !== "string" || !body.name.trim()) {
      return NextResponse.json({ success: false, error: "name é obrigatório" }, { status: 400 });
    }

    const rawFilters =
      body.scrape_filters && typeof body.scrape_filters === "object" && !Array.isArray(body.scrape_filters)
        ? (body.scrape_filters as Record<string, unknown>)
        : {};
    const rawOutreachChannel = String(
      body.outreach_channel ?? body.channel ?? rawFilters.outreach_channel ?? "whatsapp",
    )
      .trim()
      .toLowerCase();
    if (rawOutreachChannel !== "whatsapp" && rawOutreachChannel !== "instagram" && rawOutreachChannel !== "cascade") {
      return NextResponse.json(
        { success: false, error: 'outreach_channel inválido. Use "whatsapp", "instagram" ou "cascade".' },
        { status: 400 },
      );
    }
    const outreachChannel: "whatsapp" | "instagram" | "cascade" = rawOutreachChannel;

    const instagramInstanceName =
      typeof body.instagram_instance_name === "string" && body.instagram_instance_name.trim()
        ? body.instagram_instance_name.trim()
        : typeof rawFilters.instagram_instance_name === "string" && rawFilters.instagram_instance_name.trim()
          ? rawFilters.instagram_instance_name.trim()
          : "";

    if (instagramInstanceName && !isAutoPoolInstance(instagramInstanceName)) {
      const ownsIg = await isInstanceOwnedByClient(instagramInstanceName, ctx.clientId);
      if (!ownsIg) {
        return NextResponse.json(
          { success: false, error: "Conexão Instagram não pertence a este cliente." },
          { status: 403 },
        );
      }
    }

    let resolvedInstanceName = typeof body.instance_name === "string" ? body.instance_name.trim() : "";
    if (outreachChannel === "instagram") {
      if (!resolvedInstanceName) {
        resolvedInstanceName = instagramInstanceName || "__auto_pool__";
      }
      if (!isAutoPoolInstance(resolvedInstanceName)) {
        const ownsInst = await isInstanceOwnedByClient(resolvedInstanceName, ctx.clientId);
        if (!ownsInst) {
          return NextResponse.json(
            { success: false, error: "Conexão Instagram não pertence a este cliente." },
            { status: 403 },
          );
        }
      }
    } else {
      if (!resolvedInstanceName) {
        return NextResponse.json({ success: false, error: "instance_name é obrigatório" }, { status: 400 });
      }
      const access = await validateCampaignInstanceAccess(ctx.clientId, resolvedInstanceName);
      if (!access.ok) {
        return NextResponse.json({ success: false, error: access.error }, { status: access.status });
      }
    }
    const agentAccess = await validateClientAgentAccess(ctx.clientId, body.agent_id);
    if (!agentAccess.ok) {
      return NextResponse.json({ success: false, error: agentAccess.error }, { status: agentAccess.status });
    }

    const hasExplicitOutreachChannel =
      outreachChannel !== "whatsapp" ||
      rawFilters.outreach_channel !== undefined ||
      body.outreach_channel !== undefined ||
      body.channel !== undefined;

    const mergedScrapeFilters: Record<string, unknown> = {
      ...rawFilters,
      ...(body.discoverInstagram !== undefined ? { discoverInstagram: Boolean(body.discoverInstagram) } : {}),
      ...(hasExplicitOutreachChannel ? { outreach_channel: outreachChannel } : {}),
      ...(instagramInstanceName ? { instagram_instance_name: instagramInstanceName } : {}),
    };

    const row: Record<string, unknown> = {
      client_id: ctx.clientId,
      name: String(body.name).trim(),
      agent_id: agentAccess.agentId,
      instance_name: resolvedInstanceName,
      channel: outreachChannel,
      niches: Array.isArray(body.niches) ? body.niches : [],
      regions: Array.isArray(body.regions) ? body.regions : [],
      scrape_filters: mergedScrapeFilters,
      scrape_max_leads: Number(body.scrape_max_leads ?? DEFAULTS.scrape_max_leads),
      dispatch_template: body.dispatch_template || "",
      dispatch_min_interval: Number(body.dispatch_min_interval ?? DEFAULTS.dispatch_min_interval),
      dispatch_max_interval: Number(body.dispatch_max_interval ?? DEFAULTS.dispatch_max_interval),
      dispatch_personalize: !!body.dispatch_personalize,
      dispatch_humanize: !!body.dispatch_humanize,
      dispatch_ai_model: body.dispatch_ai_model || null,
      dispatch_ai_prompt: body.dispatch_ai_prompt || null,
      dispatch_media_url: body.dispatch_media_url || null,
      dispatch_media_type: body.dispatch_media_type || null,
      dispatch_media_caption: body.dispatch_media_caption || null,
      dispatch_media_file_name: body.dispatch_media_file_name || null,
      dispatch_media_mimetype: body.dispatch_media_mimetype || null,
      lead_intelligence_enabled: !!body.lead_intelligence_enabled,
      site_generation_enabled: body.site_generation_enabled !== undefined ? !!body.site_generation_enabled : false,
      site_generation_mode: typeof body.site_generation_mode === "string" ? body.site_generation_mode : "imediato",
      site_generation_prompt: typeof body.site_generation_prompt === "string" ? body.site_generation_prompt : null,
      followup_enabled: body.followup_enabled !== false, // default TRUE; só FALSE se vier explicitamente
      followup_steps: Array.isArray(body.followup_steps) ? body.followup_steps : [],
      followup_min_interval: Number(body.followup_min_interval ?? DEFAULTS.followup_min_interval),
      followup_max_interval: Number(body.followup_max_interval ?? DEFAULTS.followup_max_interval),
      followup_ai_enabled: !!body.followup_ai_enabled,
      followup_ai_model: body.followup_ai_model || null,
      followup_ai_prompt: body.followup_ai_prompt || null,
      allowed_start_hour: Number(body.allowed_start_hour ?? DEFAULTS.allowed_start_hour),
      allowed_end_hour: Number(body.allowed_end_hour ?? DEFAULTS.allowed_end_hour),
      status: "draft",
      phase: "idle",
    };

    let { data, error } = await supabase.from("automations").insert(row).select().single();
    if (error && ((error as { code?: string }).code === "PGRST204" || (error as { code?: string }).code === "42703")) {
      const fallbackRow: Record<string, unknown> = { ...row };
      delete fallbackRow.channel;
      delete fallbackRow.site_generation_enabled;
      delete fallbackRow.site_generation_mode;
      delete fallbackRow.site_generation_prompt;
      // Garante que a configuração fique salva no scrape_filters (retrocompat pré-037)
      fallbackRow.scrape_filters = {
        ...mergedScrapeFilters,
        site_generation: {
          enabled: row.site_generation_enabled,
          mode: row.site_generation_mode,
          prompt: row.site_generation_prompt,
        },
      };
      const retry = await supabase.from("automations").insert(fallbackRow).select().single();
      data = retry.data;
      error = retry.error;
    }
    if (error) throw error;
    return NextResponse.json({ success: true, automation: data });
  } catch (e: unknown) {
    console.error("[automations/POST] Erro:", e instanceof Error ? e.message : e);
    return NextResponse.json({ success: false, error: "Falha ao criar automação" }, { status: 500 });
  }
}
