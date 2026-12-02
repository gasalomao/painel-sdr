/**
 * /api/scraper — wrapper HTTP fino. Toda a lógica do scraper vive em
 * `lib/scraper-engine.ts` pra que o automation-worker possa chamar
 * a engine direto, sem fazer um fetch HTTP pra ele mesmo (que era frágil).
 */
import { NextRequest, NextResponse } from "next/server";
import {
  startScraperRun,
  stopScraper,
  pauseScraper,
  resumeScraper,
  clearLeads,
  getLeads,
  sendLeadsBatch,
  attachSseClient,
  detachSseClient,
} from "@/lib/scraper-engine";
import { isSessionLiveStrict, SESSION_COOKIE, verifySession } from "@/lib/auth";
import { requireFeatureAccess } from "@/lib/saas-limits";
import { cookies } from "next/headers";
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

// --- GET: SSE Stream ---
// AUTH: precisa de sessão. Antes era PÚBLICO — qualquer um no mundo via stream
// de scraping ativo (multi-tenant leak total).
export async function GET() {
  const cookieStore = await cookies();
  const token = cookieStore.get(SESSION_COOKIE)?.value;
  const session = token ? await verifySession(token) : null;
  if (!session?.clientId || !session.sessionId || !token || !(await isSessionLiveStrict(session.sessionId, token))) {
    return new Response("Não autenticado", { status: 401 });
  }
  const denied = requireFeatureAccess(
    { isAdmin: Boolean(session.isAdmin), impersonating: Boolean(session.impersonating), claims: session },
    "captador",
  );
  if (denied) {
    return new Response("Módulo Captador Maps não liberado para esta conta.", { status: 403 });
  }
  let streamController: ReadableStreamDefaultController | null = null;
  let closeTimer: ReturnType<typeof setTimeout> | null = null;
  const stream = new ReadableStream({
    start(controller) {
      streamController = controller;
      attachSseClient(controller, session.clientId);
      closeTimer = setTimeout(() => {
        detachSseClient(controller);
        try { controller.close(); } catch {}
      }, 60_000);
    },
    cancel() {
      if (closeTimer) clearTimeout(closeTimer);
      if (streamController) detachSseClient(streamController);
    },
  });
  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
    },
  });
}

// --- POST: Actions ---
export async function POST(req: NextRequest) {
  const cookieStore = await cookies();
  const token = cookieStore.get(SESSION_COOKIE)?.value;
  const session = token ? await verifySession(token) : null;
  if (!session?.clientId || !session.sessionId || !token || !(await isSessionLiveStrict(session.sessionId, token))) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const denied = requireFeatureAccess(
    { isAdmin: Boolean(session.isAdmin), impersonating: Boolean(session.impersonating), claims: session },
    "captador",
  );
  if (denied) return denied;

  const body = await req.json();
  const { action } = body;

  switch (action) {
    case "start": {
      const minReviews = parseMinReviews(body.minReviews);
      if (minReviews === null) {
        return NextResponse.json({ error: "minReviews deve ser um inteiro entre 0 e 2147483647." }, { status: 400 });
      }
      const maxReviews = parseMaxReviews(body.maxReviews);
      if (maxReviews === null) {
        return NextResponse.json({ error: "maxReviews deve ser um inteiro entre 0 e 2147483647." }, { status: 400 });
      }
      const reviewRangeErr = validateReviewCountRange(minReviews, maxReviews);
      if (reviewRangeErr) {
        return NextResponse.json({ error: reviewRangeErr }, { status: 400 });
      }
      const minRating = parseRatingBound(body.minRating);
      if (minRating === null) {
        return NextResponse.json({ error: "minRating deve ser um número entre 0 e 5." }, { status: 400 });
      }
      const maxRating = parseRatingBound(body.maxRating);
      if (maxRating === null) {
        return NextResponse.json({ error: "maxRating deve ser um número entre 0 e 5." }, { status: 400 });
      }
      const ratingRangeErr = validateRatingRange(minRating, maxRating);
      if (ratingRangeErr) {
        return NextResponse.json({ error: ratingRangeErr }, { status: 400 });
      }
      const googleYearFrom = parseGoogleYear(body.googleYearFrom);
      if (googleYearFrom === null) {
        return NextResponse.json({ error: "googleYearFrom deve ser um ano válido (ex.: 2019) ou 0." }, { status: 400 });
      }
      const googleYearTo = parseGoogleYear(body.googleYearTo);
      if (googleYearTo === null) {
        return NextResponse.json({ error: "googleYearTo deve ser um ano válido (ex.: 2026) ou 0." }, { status: 400 });
      }
      const yearRangeErr = validateGoogleYearRange(googleYearFrom, googleYearTo);
      if (yearRangeErr) {
        return NextResponse.json({ error: yearRangeErr }, { status: 400 });
      }
      if (body.filterWithInstagram !== undefined && typeof body.filterWithInstagram !== "boolean") {
        return NextResponse.json({ error: "filterWithInstagram deve ser um booleano." }, { status: 400 });
      }
      const optionalBooleanFields = [
        ["turboMode", "turboMode"],
        ["filterClosedBusinesses", "filterClosedBusinesses"],
        ["auditSiteHealth", "auditSiteHealth"],
        ["enrichCnpj", "enrichCnpj"],
        ["prioritizePartnerPhone", "prioritizePartnerPhone"],
        ["validateWhatsApp", "validateWhatsApp"],
        ["excludeMei", "excludeMei"],
        ["excludeFranchises", "excludeFranchises"],
        ["huntPartnerDirectPhone", "huntPartnerDirectPhone"],
        ["expandNeighborhoods", "expandNeighborhoods"],
        ["discoverInstagram", "discoverInstagram"],
      ] as const;
      for (const [key, label] of optionalBooleanFields) {
        if (body[key] !== undefined && typeof body[key] !== "boolean") {
          return NextResponse.json({ error: `${label} deve ser um booleano.` }, { status: 400 });
        }
      }
      const siteFilterMode = parseSiteFilterMode(body.siteFilterMode);
      if (siteFilterMode === null) {
        return NextResponse.json({ error: "siteFilterMode inválido." }, { status: 400 });
      }
      const minCapitalSocial = parseMinCapitalSocial(body.minCapitalSocial);
      if (minCapitalSocial === null) {
        return NextResponse.json({ error: "minCapitalSocial deve ser um número >= 0." }, { status: 400 });
      }
      const r = startScraperRun({
        niches: body.niches,
        regions: body.regions,
        webhookUrl: body.webhookUrl,
        webhookEnabled: body.webhookEnabled,
        mode: body.mode,
        filterEmpty: body.filterEmpty,
        filterDuplicates: body.filterDuplicates,
        filterLandlines: body.filterLandlines,
        filterWithWebsite: body.filterWithWebsite === true,
        filterWithInstagram: body.filterWithInstagram === true,
        ...(body.discoverInstagram !== undefined ? { discoverInstagram: body.discoverInstagram } : {}),
        captureAllReviews: body.captureAllReviews === true,
        ...(body.turboMode !== undefined ? { turboMode: body.turboMode } : {}),
        ...(body.filterClosedBusinesses !== undefined ? { filterClosedBusinesses: body.filterClosedBusinesses } : {}),
        ...(body.auditSiteHealth !== undefined ? { auditSiteHealth: body.auditSiteHealth } : {}),
        ...(body.siteFilterMode !== undefined ? { siteFilterMode } : {}),
        ...(body.enrichCnpj !== undefined ? { enrichCnpj: body.enrichCnpj } : {}),
        ...(body.prioritizePartnerPhone !== undefined ? { prioritizePartnerPhone: body.prioritizePartnerPhone } : {}),
        ...(body.validateWhatsApp !== undefined ? { validateWhatsApp: body.validateWhatsApp } : {}),
        ...(body.excludeMei !== undefined ? { excludeMei: body.excludeMei } : {}),
        ...(body.excludeFranchises !== undefined ? { excludeFranchises: body.excludeFranchises } : {}),
        ...(body.huntPartnerDirectPhone !== undefined ? { huntPartnerDirectPhone: body.huntPartnerDirectPhone } : {}),
        ...(body.expandNeighborhoods !== undefined ? { expandNeighborhoods: body.expandNeighborhoods } : {}),
        ...(minCapitalSocial > 0 ? { minCapitalSocial } : {}),
        ...(typeof body._source === "string" ? { _source: body._source } : {}),
        ...(body.qualificationObjective === "site_sales" ||
        body.qualificationObjective === "ai_automation" ||
        body.qualificationObjective === "general"
          ? { qualificationObjective: body.qualificationObjective }
          : {}),
        minReviews,
        maxReviews,
        minRating,
        maxRating,
        googleYearFrom,
        googleYearTo,
        maxLeads: body.maxLeads,            // /captador também pode passar limite
        client_id: session.clientId,
        reviews_ai: body.reviews_ai,        // resumo automático pós-save (Busca)
      });
      if (!r.ok) return NextResponse.json({ error: r.error }, { status: 400 });
      if (r.alreadyRunning) {
        return NextResponse.json({ error: "O extrator já está rodando.", attached_automation: body.automation_id || null }, { status: 400 });
      }
      return NextResponse.json({ success: true, attached_automation: body.automation_id || null });
    }
    case "stop": {
      if (!stopScraper(session.clientId)) return NextResponse.json({ error: "Extrator indisponível." }, { status: 409 });
      return NextResponse.json({ success: true });
    }
    case "pause": {
      if (!pauseScraper(session.clientId)) return NextResponse.json({ error: "Extrator indisponível." }, { status: 409 });
      return NextResponse.json({ success: true });
    }
    case "resume": {
      if (!resumeScraper(session.clientId)) return NextResponse.json({ error: "Extrator indisponível." }, { status: 409 });
      return NextResponse.json({ success: true });
    }
    case "clear": {
      if (!clearLeads(session.clientId)) return NextResponse.json({ error: "Extrator indisponível." }, { status: 409 });
      return NextResponse.json({ success: true });
    }
    case "get_leads": {
      return NextResponse.json(getLeads(session.clientId));
    }
    case "send_batch": {
      const r = await sendLeadsBatch(body.webhookUrl, session.clientId);
      if (!r.ok) return NextResponse.json({ error: r.error }, { status: 500 });
      return NextResponse.json({ success: true, count: r.count });
    }
    default:
      return NextResponse.json({ error: "Ação inválida" }, { status: 400 });
  }
}
