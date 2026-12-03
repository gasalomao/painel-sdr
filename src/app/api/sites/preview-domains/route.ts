import { NextRequest, NextResponse } from "next/server";
import { requireClientId, type TenantContext } from "@/lib/tenant";
import { requireFeatureAccess } from "@/lib/saas-limits";
import {
  createPreviewDomain,
  deletePreviewDomain,
  listPreviewDomains,
  setPreviewDomainDisabled,
  verifyPreviewDomain,
} from "@/lib/preview-domains";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

type AuthorizedTenant = Extract<TenantContext, { ok: true }>;

function isValidDomainId(raw: unknown): raw is string {
  return typeof raw === "string" && /^[A-Za-z0-9_-]{1,80}$/.test(raw.trim());
}

async function requirePreviewDomainsAdmin(
  req: NextRequest,
): Promise<{ ok: true; ctx: AuthorizedTenant } | { ok: false; response: NextResponse }> {
  const ctx = await requireClientId(req);
  if (!ctx.ok) return ctx;

  if (!ctx.isAdmin || ctx.impersonating) {
    return {
      ok: false,
      response: NextResponse.json(
        { ok: false, error: "Acesso restrito ao administrador." },
        { status: 403 },
      ),
    };
  }

  const denied = requireFeatureAccess(ctx, ["sites", "prospeccao_sites"]);
  if (denied) {
    return { ok: false, response: denied };
  }

  if (!["GET", "HEAD", "OPTIONS"].includes(req.method)) {
    const secFetchSite = req.headers.get("sec-fetch-site");
    const origin = req.headers.get("origin");
    if (secFetchSite === "cross-site" || (origin && origin !== req.nextUrl.origin)) {
      return {
        ok: false,
        response: NextResponse.json(
          { ok: false, error: "Origem da requisição não permitida." },
          { status: 403 },
        ),
      };
    }
  }

  return { ok: true, ctx };
}

async function readJsonObject(req: NextRequest): Promise<Record<string, unknown> | null> {
  try {
    const raw: unknown = await req.json();
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    return raw as Record<string, unknown>;
  } catch {
    return null;
  }
}

export async function GET(req: NextRequest): Promise<NextResponse> {
  const auth = await requirePreviewDomainsAdmin(req);
  if (!auth.ok) return auth.response;

  const result = await listPreviewDomains(auth.ctx.clientId);
  if (!result.ok) {
    return NextResponse.json(
      { ok: false, error: result.error || "Erro ao listar domínios de prévia." },
      { status: 500 },
    );
  }

  return NextResponse.json(
    { ok: true, domains: result.domains },
    { headers: { "Cache-Control": "no-store" } },
  );
}

export async function POST(req: NextRequest): Promise<NextResponse> {
  const auth = await requirePreviewDomainsAdmin(req);
  if (!auth.ok) return auth.response;

  const body = await readJsonObject(req);
  if (!body) {
    return NextResponse.json({ ok: false, error: "Corpo JSON inválido." }, { status: 400 });
  }

  const result = await createPreviewDomain(auth.ctx.clientId, body.hostname);
  if (!result.ok || !result.domain) {
    return NextResponse.json(
      { ok: false, error: result.error || "Não foi possível cadastrar o domínio." },
      { status: result.status },
    );
  }

  return NextResponse.json(
    { ok: true, domain: result.domain },
    { status: result.status, headers: { "Cache-Control": "no-store" } },
  );
}

export async function PATCH(req: NextRequest): Promise<NextResponse> {
  const auth = await requirePreviewDomainsAdmin(req);
  if (!auth.ok) return auth.response;

  const body = await readJsonObject(req);
  if (!body) {
    return NextResponse.json({ ok: false, error: "Corpo JSON inválido." }, { status: 400 });
  }

  if (!isValidDomainId(body.id)) {
    return NextResponse.json({ ok: false, error: "Identificador de domínio inválido." }, { status: 400 });
  }

  if (body.status === "verified" && body.action !== "verify") {
    return NextResponse.json(
      { ok: false, error: "A verificação só pode ser concluída via validação DNS." },
      { status: 400 },
    );
  }

  const rawAction = typeof body.action === "string" ? body.action.trim().toLowerCase() : "";
  const action = rawAction || (body.status === "disabled" ? "disable" : "verify");
  const domainId = body.id.trim();

  if (action === "disable" || action === "enable") {
    const res = await setPreviewDomainDisabled(auth.ctx.clientId, domainId, action === "disable");
    if (!res.ok || !res.domain) {
      return NextResponse.json(
        { ok: false, error: res.error || "Não foi possível atualizar o domínio." },
        { status: res.status },
      );
    }
    return NextResponse.json(
      { ok: true, domain: res.domain },
      { status: 200, headers: { "Cache-Control": "no-store" } },
    );
  }

  if (action !== "verify") {
    return NextResponse.json({ ok: false, error: "Ação inválida." }, { status: 400 });
  }

  const res = await verifyPreviewDomain(auth.ctx.clientId, domainId);
  if (!res.ok || !res.domain) {
    return NextResponse.json(
      { ok: false, error: res.error || "Falha ao verificar domínio." },
      { status: res.status },
    );
  }

  return NextResponse.json(
    {
      ok: true,
      verified: Boolean(res.verified),
      domain: res.domain,
      error: res.error,
      details: res.details,
    },
    { status: 200, headers: { "Cache-Control": "no-store" } },
  );
}

export async function DELETE(req: NextRequest): Promise<NextResponse> {
  const auth = await requirePreviewDomainsAdmin(req);
  if (!auth.ok) return auth.response;

  const queryId = req.nextUrl.searchParams.get("id");
  let id: unknown = queryId;
  if (!id) {
    const body = await readJsonObject(req);
    id = body?.id;
  }

  if (!isValidDomainId(id)) {
    return NextResponse.json({ ok: false, error: "Identificador de domínio inválido." }, { status: 400 });
  }

  const res = await deletePreviewDomain(auth.ctx.clientId, id.trim());
  if (!res.ok) {
    return NextResponse.json(
      { ok: false, error: res.error || "Não foi possível remover o domínio." },
      { status: res.status },
    );
  }

  return NextResponse.json({ ok: true }, { status: 200, headers: { "Cache-Control": "no-store" } });
}
