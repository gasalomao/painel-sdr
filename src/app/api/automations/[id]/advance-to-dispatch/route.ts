import { NextRequest, NextResponse } from "next/server";
import { advanceAutomationToDispatch } from "@/lib/automation-worker";
import { requireClientId } from "@/lib/tenant";
import { requireFeatureAccess } from "@/lib/saas-limits";
import { supabaseAdmin } from "@/lib/supabase_admin";

export const dynamic = "force-dynamic";

export async function POST(
  req: NextRequest,
  ctx: { params: Promise<{ id: string }> },
): Promise<NextResponse> {
  try {
    const auth = await requireClientId(req);
    if (!auth.ok) return auth.response;
    const denied = requireFeatureAccess(auth, ["automacao", "prospeccao_sites"]);
    if (denied) return denied;
    const { id } = await ctx.params;
    if (!id || !id.trim()) {
      return NextResponse.json({ ok: false, error: "ID da automação inválido" }, { status: 400 });
    }
    if (!supabaseAdmin) {
      return NextResponse.json({ ok: false, error: "DB indisponível" }, { status: 500 });
    }
    const { data: owned, error } = await supabaseAdmin
      .from("automations")
      .select("id")
      .eq("id", id)
      .eq("client_id", auth.clientId)
      .maybeSingle();
    if (error) {
      return NextResponse.json({ ok: false, error: "DB indisponível" }, { status: 503 });
    }
    if (!owned) {
      return NextResponse.json({ ok: false, error: "Automação não encontrada" }, { status: 404 });
    }
    const result = await advanceAutomationToDispatch(id, auth.clientId);
    return NextResponse.json(result, { status: result.ok ? 200 : 409 });
  } catch (error) {
    console.error("[automations/advance-to-dispatch]", error);
    return NextResponse.json(
      { ok: false, error: "Erro ao avançar automação para disparo" },
      { status: 500 },
    );
  }
}
