import { NextRequest, NextResponse } from "next/server";
import { requireClientId, type TenantContext } from "@/lib/tenant";
import { requireFeatureAccess } from "@/lib/saas-limits";
import {
  LearnedGuidelineError,
  listDesignGuidelines,
  reviewDesignGuideline,
  submitDesignGuideline,
  type GuidelineStatus,
} from "@/lib/sites/learned-guidelines";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const NO_STORE_HEADERS = { "Cache-Control": "private, no-store" } as const;

type AuthorizedTenantContext = Extract<TenantContext, { ok: true }>;

function assertSafeMutationHeaders(req: NextRequest): NextResponse | null {
  const secFetchSite = req.headers.get("sec-fetch-site");
  if (secFetchSite === "cross-site") {
    return NextResponse.json(
      { ok: false, error: "Origem cross-site não permitida." },
      { status: 403, headers: NO_STORE_HEADERS },
    );
  }
  const origin = req.headers.get("origin");
  if (origin && origin !== req.nextUrl.origin) {
    return NextResponse.json(
      { ok: false, error: "Origem da requisição não autorizada." },
      { status: 403, headers: NO_STORE_HEADERS },
    );
  }
  return null;
}

async function authorizeSitesGuidelinesRequest(
  req: NextRequest,
  isMutation: boolean,
): Promise<{ ok: true; ctx: AuthorizedTenantContext } | { ok: false; response: NextResponse }> {
  const ctx = await requireClientId(req);
  if (!ctx.ok) return { ok: false, response: ctx.response };

  if (!ctx.isAdmin || ctx.impersonating) {
    return {
      ok: false,
      response: NextResponse.json(
        { ok: false, error: "Curadoria de diretrizes restrita ao administrador de sites." },
        { status: 403, headers: NO_STORE_HEADERS },
      ),
    };
  }

  const featureDenied = requireFeatureAccess(ctx, ["sites", "prospeccao_sites"]);
  if (featureDenied) {
    return { ok: false, response: featureDenied };
  }

  if (isMutation) {
    const originErr = assertSafeMutationHeaders(req);
    if (originErr) return { ok: false, response: originErr };
  }

  return { ok: true, ctx };
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function checkCrossTenantParam(
  requestedClientId: unknown,
  sessionClientId: string,
): NextResponse | null {
  if (typeof requestedClientId === "string" && requestedClientId.trim() && requestedClientId.trim() !== sessionClientId) {
    return NextResponse.json(
      { ok: false, error: "Acesso cross-tenant negado." },
      { status: 403, headers: NO_STORE_HEADERS },
    );
  }
  return null;
}

function errorToResponse(error: unknown): NextResponse {
  if (error instanceof LearnedGuidelineError) {
    return NextResponse.json(
      { ok: false, error: error.message, code: error.code },
      { status: error.status, headers: NO_STORE_HEADERS },
    );
  }
  return NextResponse.json(
    { ok: false, error: "Não foi possível processar a curadoria de diretrizes." },
    { status: 500, headers: NO_STORE_HEADERS },
  );
}

export async function GET(req: NextRequest): Promise<NextResponse> {
  const auth = await authorizeSitesGuidelinesRequest(req, false);
  if (!auth.ok) return auth.response;

  const requestedClientId =
    req.nextUrl.searchParams.get("client_id") ?? req.nextUrl.searchParams.get("clientId");
  const crossTenantErr = checkCrossTenantParam(requestedClientId, auth.ctx.clientId);
  if (crossTenantErr) return crossTenantErr;

  const niche = req.nextUrl.searchParams.get("niche");
  const rawStatus = req.nextUrl.searchParams.get("status");
  const statusFilter: GuidelineStatus | null =
    rawStatus === "pending_approval" || rawStatus === "approved" || rawStatus === "rejected"
      ? rawStatus
      : null;

  try {
    const guidelines = await listDesignGuidelines({
      clientId: auth.ctx.clientId,
      niche,
      status: statusFilter,
    });

    const counts = {
      total: guidelines.length,
      pending: guidelines.filter((g) => g.status === "pending_approval").length,
      approved: guidelines.filter((g) => g.status === "approved").length,
      rejected: guidelines.filter((g) => g.status === "rejected").length,
    };

    return NextResponse.json(
      { ok: true, guidelines, counts },
      { status: 200, headers: NO_STORE_HEADERS },
    );
  } catch (error) {
    return errorToResponse(error);
  }
}

export async function POST(req: NextRequest): Promise<NextResponse> {
  const auth = await authorizeSitesGuidelinesRequest(req, true);
  if (!auth.ok) return auth.response;

  const rawBody: unknown = await req.json().catch(() => null);
  const body = asRecord(rawBody);
  if (!body) {
    return NextResponse.json(
      { ok: false, error: "Corpo JSON inválido." },
      { status: 400, headers: NO_STORE_HEADERS },
    );
  }

  const crossTenantErr =
    checkCrossTenantParam(body.client_id, auth.ctx.clientId) ??
    checkCrossTenantParam(body.clientId, auth.ctx.clientId);
  if (crossTenantErr) return crossTenantErr;

  const ruleText =
    typeof body.rule === "string"
      ? body.rule
      : typeof body.text === "string"
        ? body.text
        : "";
  const niche = typeof body.niche === "string" ? body.niche : null;
  const source = typeof body.source === "string" ? body.source : "operator_diff";

  try {
    const result = await submitDesignGuideline({
      clientId: auth.ctx.clientId,
      niche,
      rule: ruleText,
      source,
      createdBy: auth.ctx.claims?.actorId || auth.ctx.clientId,
    });

    return NextResponse.json(
      {
        ok: true,
        guideline: result.guideline,
        piiMasked: result.piiMasked,
        message: "Diretriz registrada com status pending_approval para curadoria.",
      },
      { status: 201, headers: NO_STORE_HEADERS },
    );
  } catch (error) {
    return errorToResponse(error);
  }
}

export async function PATCH(req: NextRequest): Promise<NextResponse> {
  const auth = await authorizeSitesGuidelinesRequest(req, true);
  if (!auth.ok) return auth.response;

  const rawBody: unknown = await req.json().catch(() => null);
  const body = asRecord(rawBody);
  if (!body) {
    return NextResponse.json(
      { ok: false, error: "Corpo JSON inválido." },
      { status: 400, headers: NO_STORE_HEADERS },
    );
  }

  const crossTenantErr =
    checkCrossTenantParam(body.client_id, auth.ctx.clientId) ??
    checkCrossTenantParam(body.clientId, auth.ctx.clientId);
  if (crossTenantErr) return crossTenantErr;

  const guidelineId = typeof body.id === "string" ? body.id.trim() : "";
  const rawAction = typeof body.action === "string" ? body.action.trim().toLowerCase() : "";
  const rawStatus = typeof body.status === "string" ? body.status.trim().toLowerCase() : "";

  let action: "approve" | "reject" | null = null;
  if (rawAction === "approve" || rawStatus === "approved") action = "approve";
  else if (rawAction === "reject" || rawStatus === "rejected") action = "reject";

  if (!guidelineId || !action) {
    return NextResponse.json(
      { ok: false, error: "Informe id e action ('approve' ou 'reject')." },
      { status: 400, headers: NO_STORE_HEADERS },
    );
  }

  const rejectionReason =
    typeof body.rejectionReason === "string"
      ? body.rejectionReason
      : typeof body.rejection_reason === "string"
        ? body.rejection_reason
        : null;

  try {
    const guideline = await reviewDesignGuideline({
      clientId: auth.ctx.clientId,
      guidelineId,
      action,
      reviewedBy: auth.ctx.claims?.actorId || auth.ctx.clientId,
      rejectionReason,
    });

    return NextResponse.json(
      {
        ok: true,
        guideline,
        message:
          action === "approve"
            ? "Diretriz aprovada para uso futuro em DESIGN.md."
            : "Diretriz rejeitada e bloqueada para prompts.",
      },
      { status: 200, headers: NO_STORE_HEADERS },
    );
  } catch (error) {
    return errorToResponse(error);
  }
}
