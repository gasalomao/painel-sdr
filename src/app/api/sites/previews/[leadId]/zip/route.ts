import { NextRequest, NextResponse } from "next/server";
import { supabaseAdmin } from "@/lib/supabase_admin";
import { resolveOrBackfillPreviewZipDownload } from "@/lib/sites/preview-archive";
import {
  asRecord,
  jsonNoStore,
  NO_STORE_HEADERS,
  parsePositiveLeadId,
  requireSitesAdmin,
} from "@/lib/sites/sites-auth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type RouteContext = { params: Promise<{ leadId: string }> };

function isSafeDownloadRedirectUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    return parsed.protocol === "https:" || parsed.protocol === "http:";
  } catch {
    return false;
  }
}

export async function GET(req: NextRequest, context: RouteContext): Promise<NextResponse> {
  const auth = await requireSitesAdmin(req, { mutation: false });
  if (!auth.ok) return auth.response;

  const { leadId: rawLeadId } = await context.params;
  const leadId = parsePositiveLeadId(rawLeadId);
  if (!leadId) {
    return jsonNoStore({ ok: false, error: "Identificador de lead inválido." }, 400);
  }

  const { clientId } = auth.ctx;

  const { data: lead, error } = await supabaseAdmin
    .from("leads_extraidos")
    .select(
      "id, client_id, nome_negocio, ramo_negocio, link_previa, previa_status, previa_tentativas, business_details",
    )
    .eq("id", leadId)
    .eq("client_id", clientId)
    .maybeSingle();

  if (error) {
    return jsonNoStore({ ok: false, error: "Erro ao localizar a prévia do lead." }, 500);
  }
  if (!lead) {
    return jsonNoStore({ ok: false, error: "Prévia não encontrada." }, 404);
  }

  try {
    const result = await resolveOrBackfillPreviewZipDownload({
      clientId,
      leadId,
      lead: asRecord(lead),
    });

    if (!result.ok) {
      const status =
        typeof result.status === "number" && result.status >= 400 && result.status < 600
          ? result.status
          : 500;
      return jsonNoStore({ ok: false, error: result.error }, status);
    }

    if (req.nextUrl.searchParams.get("redirect") === "1") {
      if (!isSafeDownloadRedirectUrl(result.downloadUrl)) {
        return jsonNoStore({ ok: false, error: "URL de download inválida." }, 502);
      }
      return NextResponse.redirect(result.downloadUrl, {
        status: 302,
        headers: NO_STORE_HEADERS,
      });
    }

    return jsonNoStore({
      ok: true,
      downloadUrl: result.downloadUrl,
      fileName: result.fileName,
      sizeBytes: result.sizeBytes,
      filesCount: result.filesCount,
      photosCount: result.photosCount,
      source: result.source,
    });
  } catch (err: unknown) {
    const msg =
      err instanceof Error ? err.message : "Erro ao gerar o pacote ZIP da prévia.";
    return jsonNoStore({ ok: false, error: msg }, 500);
  }
}
