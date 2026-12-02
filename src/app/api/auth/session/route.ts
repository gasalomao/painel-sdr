import { NextRequest, NextResponse } from "next/server";
import { SESSION_COOKIE, verifySession, isSessionLiveStrict } from "@/lib/auth";
import { resolveModelForClient } from "@/lib/ai-default-model";
import { getTenantUsageSummary } from "@/lib/saas-limits";
import { isRealAdminActor } from "@/lib/admin-actor";

export const dynamic = "force-dynamic";

/**
 * GET /api/auth/session
 * Retorna a sessão atual (ou null). Útil pra UI saber quem está logado e
 * quais features mostrar no sidebar.
 */
export async function GET(req: NextRequest) {
  const token = req.cookies.get(SESSION_COOKIE)?.value;
  if (!token) return NextResponse.json({ authenticated: false });
  const claims = await verifySession(token);
  if (!claims) return NextResponse.json({ authenticated: false });
  const [live, defaultAiModel] = await Promise.all([
    isSessionLiveStrict(claims.sessionId, token),
    resolveModelForClient(claims.clientId),
  ]);
  if (!live) return NextResponse.json({ authenticated: false, reason: "revoked_or_expired" });

  const canConfigureAiModels = await isRealAdminActor({
    isAdmin: Boolean(claims.isAdmin && !claims.impersonating),
    impersonating: Boolean(claims.impersonating),
    claims,
  });

  const includeSummary = req.nextUrl?.searchParams?.get("summary") === "1";
  const usageSummary = includeSummary
    ? await getTenantUsageSummary(claims.clientId, Boolean(claims.isAdmin && !claims.impersonating))
    : undefined;

  return NextResponse.json({
    authenticated: true,
    clientId: claims.clientId,
    actorId: claims.actorId,
    name: claims.name,
    email: claims.email,
    isAdmin: claims.isAdmin,
    impersonating: claims.impersonating,
    canConfigureAiModels,
    features: claims.features || {},
    defaultAiModel,
    ...(usageSummary ? { usageSummary } : {}),
  });
}
