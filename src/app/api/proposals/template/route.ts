import { NextRequest, NextResponse } from "next/server";
import { requireClientId } from "@/lib/tenant";
import {
  getProposalTemplateForClient,
  saveProposalTemplateForClient,
} from "@/lib/proposals";

export const dynamic = "force-dynamic";

export async function GET(req: NextRequest): Promise<NextResponse> {
  try {
    const auth = await requireClientId(req);
    if (!auth.ok) return auth.response;

    const template = await getProposalTemplateForClient(auth.clientId, {
      isGenericTenant: !auth.isAdmin,
    });
    return NextResponse.json({ ok: true, template });
  } catch (err: unknown) {
    return NextResponse.json(
      { ok: false, error: err instanceof Error ? err.message : "Erro ao carregar modelo de proposta" },
      { status: 500 },
    );
  }
}

export async function PUT(req: NextRequest): Promise<NextResponse> {
  try {
    const auth = await requireClientId(req);
    if (!auth.ok) return auth.response;

    const body: unknown = await req.json().catch(() => null);
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return NextResponse.json({ ok: false, error: "Corpo JSON inválido" }, { status: 400 });
    }

    const input = body as Record<string, unknown>;
    const rawTemplate =
      input.template && typeof input.template === "object" && !Array.isArray(input.template)
        ? input.template
        : input;

    const saved = await saveProposalTemplateForClient(auth.clientId, rawTemplate, {
      isGenericTenant: !auth.isAdmin,
    });
    return NextResponse.json({ ok: true, template: saved });
  } catch (err: unknown) {
    return NextResponse.json(
      { ok: false, error: err instanceof Error ? err.message : "Erro ao salvar modelo de proposta" },
      { status: 500 },
    );
  }
}
