import { NextRequest, NextResponse } from "next/server";
import { supabaseAdmin } from "@/lib/supabase_admin";
import { requireClientId } from "@/lib/tenant";
import { requireFeatureAccess } from "@/lib/saas-limits";
import { processSingleLeadPreview } from "@/lib/sites/autonomous-worker-engine";
import { isSitePreviewAllowedForLead } from "@/lib/sites/preview-policy";

export const dynamic = "force-dynamic";

interface PreviaRequestBody {
  leadId?: unknown;
  action?: unknown;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

/**
 * POST /api/prospeccao-sites/previa
 * Body: { leadId: number, action?: "solicitar" | "executar_agora" }
 */
export async function POST(req: NextRequest) {
  const ctx = await requireClientId(req);
  if (!ctx.ok) return ctx.response;
  if (!ctx.isAdmin || ctx.impersonating) {
    return NextResponse.json({ ok: false, error: "Acesso restrito ao administrador." }, { status: 403 });
  }
  const denied = requireFeatureAccess(ctx, "prospeccao_sites");
  if (denied) return denied;
  if (!supabaseAdmin) {
    return NextResponse.json({ ok: false, error: "DB indisponível" }, { status: 500 });
  }

  let body: PreviaRequestBody = {};
  try {
    const parsed: unknown = await req.json();
    body = asRecord(parsed) as PreviaRequestBody;
  } catch {
    return NextResponse.json({ ok: false, error: "JSON inválido" }, { status: 400 });
  }

  const leadId = Number(body.leadId);
  if (!leadId || !Number.isFinite(leadId)) {
    return NextResponse.json({ ok: false, error: "leadId obrigatório" }, { status: 400 });
  }

  // Busca o lead do tenant
  const { data: lead, error: findErr } = await supabaseAdmin
    .from("leads_extraidos")
    .select("*")
    .eq("id", leadId)
    .eq("client_id", ctx.clientId)
    .maybeSingle();

  if (findErr || !lead) {
    return NextResponse.json({ ok: false, error: "Lead não encontrado" }, { status: 404 });
  }

  const leadRecord = asRecord(lead);

  // Leads de fluxos "somente disparo" (Prospecção de Sites) não geram prévia.
  const previewAllowed = await isSitePreviewAllowedForLead(
    ctx.clientId,
    String(leadRecord.remoteJid || ""),
  ).catch(() => true);
  if (!previewAllowed) {
    return NextResponse.json(
      {
        ok: false,
        error:
          "Geração de prévia desativada para este lead: o módulo de Prospecção de Sites é somente disparo.",
      },
      { status: 409 },
    );
  }

  const action = typeof body.action === "string" && body.action.trim() ? body.action.trim() : "solicitar";

  if (action === "solicitar") {
    const { error: updErr } = await supabaseAdmin
      .from("leads_extraidos")
      .update({
        previa_status: "PREVIA_SOLICITADA",
        status: "PREVIA_SOLICITADA",
        previa_solicitada_em: new Date().toISOString(),
        previa_error: null,
      })
      .eq("id", leadId)
      .eq("client_id", ctx.clientId);

    if (updErr) {
      return NextResponse.json({ ok: false, error: updErr.message }, { status: 500 });
    }

    return NextResponse.json({
      ok: true,
      message: "Prévia enfileirada com sucesso. O worker executará o pipeline.",
      leadId,
      status: "PREVIA_SOLICITADA",
    });
  }

  if (action === "executar_agora") {
    if (!ctx.isAdmin) {
      return NextResponse.json(
        { ok: false, error: "Execução imediata na VPS permitida somente ao administrador." },
        { status: 403 },
      );
    }

    // Quando o worker autônomo roda em container dedicado, nunca executa OpenCode/Chromium
    // de forma síncrona dentro do processo web (evita OOM). Enfileira com prioridade imediata.
    if (process.env.AUTONOMOUS_SITE_WORKER_EXTERNAL === "true") {
      const nowIso = new Date().toISOString();
      const prevDetails = asRecord(leadRecord.business_details);
      const prevJob = asRecord(prevDetails.preview_job);

      const { error: queueErr } = await supabaseAdmin
        .from("leads_extraidos")
        .update({
          previa_status: "PREVIA_SOLICITADA",
          status: "PREVIA_SOLICITADA",
          previa_solicitada_em: nowIso,
          previa_error: null,
          business_details: {
            ...prevDetails,
            preview_job: {
              ...prevJob,
              priority: "immediate",
              requested_at: nowIso,
            },
          },
        })
        .eq("id", leadId)
        .eq("client_id", ctx.clientId);

      if (queueErr) {
        return NextResponse.json({ ok: false, error: queueErr.message }, { status: 500 });
      }

      return NextResponse.json({
        ok: true,
        queuedForExternalWorker: true,
        leadId,
        status: "PREVIA_SOLICITADA",
      });
    }

    // Execução síncrona / imediata (apenas quando AUTONOMOUS_SITE_WORKER_EXTERNAL !== "true")
    try {
      const success = await processSingleLeadPreview(leadRecord);
      const { data: updated } = await supabaseAdmin
        .from("leads_extraidos")
        .select("previa_status, link_previa, previa_qa_score, previa_error")
        .eq("id", leadId)
        .maybeSingle();

      return NextResponse.json({
        ok: success,
        leadId,
        lead: updated,
      });
    } catch (err: unknown) {
      return NextResponse.json(
        { ok: false, error: err instanceof Error ? err.message : String(err) },
        { status: 500 },
      );
    }
  }

  return NextResponse.json({ ok: false, error: "Ação não suportada" }, { status: 400 });
}
