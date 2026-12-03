import { NextRequest, NextResponse } from "next/server";
import { requireClientId } from "@/lib/tenant";
import { requireFeatureAccess } from "@/lib/saas-limits";
import {
  getProposalTemplateForClient,
  verifyProposalMenuImageSignature,
} from "@/lib/proposals";
import { renderProposalMenuPng } from "@/lib/proposal-menu-image";

export const dynamic = "force-dynamic";

export async function GET(req: NextRequest): Promise<NextResponse> {
  try {
    const { searchParams } = req.nextUrl;
    const clientId = (searchParams.get("clientId") || "").trim();
    const version = (searchParams.get("v") || "").trim();
    const sig = (searchParams.get("sig") || "").trim();

    const hasValidHmac =
      Boolean(clientId && version && sig) &&
      verifyProposalMenuImageSignature(clientId, version, sig);

    let targetClientId = clientId;
    let isGenericTenantOverride: boolean | undefined;

    if (!hasValidHmac) {
      const auth = await requireClientId(req);
      if (!auth.ok) {
        return NextResponse.json(
          { ok: false, error: "Assinatura HMAC ausente ou inválida para o cardápio PNG." },
          { status: 401 },
        );
      }
      const denied = requireFeatureAccess(auth, "proposals");
      if (denied) return denied;

      if (clientId && clientId !== auth.clientId) {
        return NextResponse.json(
          { ok: false, error: "Acesso negado para gerar cardápio de outro tenant." },
          { status: 403 },
        );
      }

      targetClientId = auth.clientId;
      isGenericTenantOverride = !auth.isAdmin || Boolean(auth.impersonating);
    }

    if (!targetClientId) {
      return NextResponse.json(
        { ok: false, error: "clientId obrigatório para gerar cardápio PNG." },
        { status: 400 },
      );
    }

    const template = await getProposalTemplateForClient(
      targetClientId,
      isGenericTenantOverride !== undefined
        ? { isGenericTenant: isGenericTenantOverride }
        : undefined,
    );

    const pngBuffer = await renderProposalMenuPng(template);

    return new NextResponse(new Uint8Array(pngBuffer), {
      status: 200,
      headers: {
        "Content-Type": "image/png",
        "Cache-Control": hasValidHmac ? "public, max-age=300" : "private, no-store",
        "X-Content-Type-Options": "nosniff",
      },
    });
  } catch (err: unknown) {
    return NextResponse.json(
      {
        ok: false,
        error: err instanceof Error ? err.message : "Erro ao gerar cardápio PNG",
      },
      { status: 500 },
    );
  }
}
