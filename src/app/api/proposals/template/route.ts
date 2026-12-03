import { NextRequest, NextResponse } from "next/server";
import { requireClientId } from "@/lib/tenant";
import { requireFeatureAccess } from "@/lib/saas-limits";
import {
  assertNoStartingFromInTemplateInput,
  buildSignedProposalMenuImageUrl,
  getProposalTemplateForClient,
  saveProposalTemplateForClient,
} from "@/lib/proposals";

export const dynamic = "force-dynamic";

export async function GET(req: NextRequest): Promise<NextResponse> {
  try {
    const auth = await requireClientId(req);
    if (!auth.ok) return auth.response;
    const denied = requireFeatureAccess(auth, "proposals");
    if (denied) return denied;

    const template = await getProposalTemplateForClient(auth.clientId, {
      isGenericTenant: !auth.isAdmin || Boolean(auth.impersonating),
    });
    return NextResponse.json({ ok: true, template });
  } catch (err: unknown) {
    return NextResponse.json(
      { ok: false, error: err instanceof Error ? err.message : "Erro ao carregar modelo de proposta" },
      { status: 500 },
    );
  }
}

async function handleSaveTemplate(req: NextRequest): Promise<NextResponse> {
  try {
    const auth = await requireClientId(req);
    if (!auth.ok) return auth.response;
    const denied = requireFeatureAccess(auth, "proposals");
    if (denied) return denied;

    const body: unknown = await req.json().catch(() => null);
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return NextResponse.json({ ok: false, error: "Corpo JSON inválido" }, { status: 400 });
    }

    const input = body as Record<string, unknown>;
    const rawTemplate =
      input.template && typeof input.template === "object" && !Array.isArray(input.template)
        ? (input.template as Record<string, unknown>)
        : input;

    try {
      assertNoStartingFromInTemplateInput(rawTemplate);
    } catch (validationErr: unknown) {
      return NextResponse.json(
        {
          ok: false,
          error:
            validationErr instanceof Error
              ? validationErr.message
              : "Valores comerciais inválidos.",
        },
        { status: 400 },
      );
    }

    const visualMenuImageUrl = buildSignedProposalMenuImageUrl(auth.clientId);
    const saved = await saveProposalTemplateForClient(
      auth.clientId,
      {
        ...rawTemplate,
        visualMenuImageUrl,
      },
      {
        isGenericTenant: !auth.isAdmin || Boolean(auth.impersonating),
      },
    );
    return NextResponse.json({ ok: true, template: saved });
  } catch (err: unknown) {
    return NextResponse.json(
      { ok: false, error: err instanceof Error ? err.message : "Erro ao salvar modelo de proposta" },
      { status: 500 },
    );
  }
}

export async function PUT(req: NextRequest): Promise<NextResponse> {
  return handleSaveTemplate(req);
}

export async function POST(req: NextRequest): Promise<NextResponse> {
  return handleSaveTemplate(req);
}
