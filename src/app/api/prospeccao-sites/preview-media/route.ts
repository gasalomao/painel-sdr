import { NextRequest, NextResponse } from "next/server";
import { requireClientId } from "@/lib/tenant";
import { requireFeatureAccess } from "@/lib/saas-limits";
import {
  getPreviewKitConfig,
  savePreviewKitConfig,
  type PreviewKitConfig,
} from "@/lib/preview-tracking";
import { enrichAndPersistLeadInstagram } from "@/lib/instagram-enrichment";
import {
  capturePreviewMedia,
  validatePreviewCaptureUrl,
  type PreviewCaptureMode,
} from "@/lib/preview-media-capture";

export const dynamic = "force-dynamic";

/**
 * GET /api/prospeccao-sites/preview-media
 * Retorna configuração do Kit Prévia Anti-Cópia do tenant autenticado.
 */
export async function GET(req: NextRequest): Promise<NextResponse> {
  const ctx = await requireClientId(req);
  if (!ctx.ok) return ctx.response;
  if (!ctx.isAdmin || ctx.impersonating) {
    return NextResponse.json({ ok: false, error: "Acesso restrito ao administrador." }, { status: 403 });
  }
  const denied = requireFeatureAccess(ctx, "prospeccao_sites");
  if (denied) return denied;

  const config = await getPreviewKitConfig(ctx.clientId);
  return NextResponse.json({ ok: true, config });
}

/**
 * POST /api/prospeccao-sites/preview-media
 * Suporta:
 * - `action: "save_config"` -> salva configuração do Kit Prévia do tenant
 * - `action: "enrich_instagram"` -> extrai identidade pública do Instagram (SSRF-safe) e salva no lead
 * - padrão / `action: "capture"` -> captura vídeo mobile (390x844) ou PDF full-page da prévia (SSRF-safe)
 */
export async function POST(req: NextRequest): Promise<NextResponse> {
  const ctx = await requireClientId(req);
  if (!ctx.ok) return ctx.response;
  if (!ctx.isAdmin || ctx.impersonating) {
    return NextResponse.json({ ok: false, error: "Acesso restrito ao administrador." }, { status: 403 });
  }
  const denied = requireFeatureAccess(ctx, "prospeccao_sites");
  if (denied) return denied;

  let body: Record<string, unknown>;
  try {
    const parsed: unknown = await req.json();
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return NextResponse.json({ ok: false, error: "Payload JSON inválido." }, { status: 400 });
    }
    body = parsed as Record<string, unknown>;
  } catch {
    return NextResponse.json({ ok: false, error: "Payload JSON inválido." }, { status: 400 });
  }

  const action = String(body.action || "capture").trim();

  if (action === "save_config") {
    const cfg = (body.config && typeof body.config === "object" ? body.config : body) as Partial<PreviewKitConfig>;
    const saved = await savePreviewKitConfig(ctx.clientId, cfg);
    if (!saved.ok) {
      return NextResponse.json({ ok: false, error: saved.error || "Falha ao salvar configuração." }, { status: 400 });
    }
    return NextResponse.json({ ok: true, config: saved.config });
  }

  if (action === "enrich_instagram") {
    const leadId = body.lead_id ?? body.leadId;
    const handleOrUrl = String(body.handle_or_url || body.handleOrUrl || body.instagram || "").trim();
    if (!leadId || !handleOrUrl) {
      return NextResponse.json(
        { ok: false, error: "Informe lead_id e o @handle ou URL pública do Instagram." },
        { status: 400 }
      );
    }
    const res = await enrichAndPersistLeadInstagram({
      clientId: ctx.clientId,
      leadId: typeof leadId === "number" ? leadId : String(leadId),
      handleOrUrl,
      phone: body.phone ? String(body.phone) : null,
      companyName: body.company_name ? String(body.company_name) : null,
    });
    if (!res.ok) {
      return NextResponse.json(
        { ok: false, error: res.error || "Não foi possível enriquecer o perfil do Instagram." },
        { status: 400 }
      );
    }
    return NextResponse.json({
      ok: true,
      enrichment: res.enrichment,
      persisted: res.persisted,
    });
  }

  // Captura de mídia (vídeo mobile 390x844 ou PDF full-page)
  const url = String(body.url || body.preview_url || "").trim();
  const mode: PreviewCaptureMode = body.mode === "pdf" ? "pdf" : "video";
  const validation = validatePreviewCaptureUrl(url);
  if (!validation.ok) {
    return NextResponse.json({ ok: false, code: validation.code, error: validation.error }, { status: 400 });
  }

  const captured = await capturePreviewMedia({
    url: validation.url,
    mode,
    companySlug: body.company_name ? String(body.company_name) : null,
    scrollDurationMs: body.scroll_duration_ms ? Number(body.scroll_duration_ms) : undefined,
  });

  if (!captured.ok) {
    const status =
      captured.code === "invalid_url" || captured.code === "ssrf_blocked"
        ? 400
        : captured.code === "playwright_unavailable"
          ? 503
          : 500;
    return NextResponse.json(captured, { status });
  }

  return NextResponse.json(captured);
}
