import { NextRequest, NextResponse } from "next/server";
import { supabaseAdmin as supabase } from "@/lib/supabase_admin";
import { requireClientId } from "@/lib/tenant";
import {
  buildGoogleCalendarAuthUrl,
  getSafeRequestOrigin,
  sanitizeGoogleReturnTo,
} from "@/lib/google-calendar";

export const dynamic = "force-dynamic";

export async function GET(req: NextRequest) {
  try {
    const auth = await requireClientId(req);
    if (!auth.ok) return auth.response;

    const { searchParams } = new URL(req.url);
    const agentId = searchParams.get("agentId");
    const applyAllAgents =
      searchParams.get("applyAll") === "1" || searchParams.get("applyAll") === "true";
    const returnTo = sanitizeGoogleReturnTo(searchParams.get("returnTo"));

    if (!agentId) {
      return NextResponse.json({ error: "agentId missing" }, { status: 400 });
    }

    // Ownership: o agent precisa pertencer ao cliente da sessão.
    const { data: agent, error } = await supabase
      .from("agent_settings")
      .select("options, client_id")
      .eq("id", agentId)
      .single();

    if (error || !agent) {
      return NextResponse.json({ error: "Agent not found" }, { status: 404 });
    }
    if (!auth.isAdmin && agent.client_id !== auth.clientId) {
      return NextResponse.json({ error: "Agent não pertence a este cliente" }, { status: 403 });
    }

    const built = await buildGoogleCalendarAuthUrl({
      agentId,
      clientId: agent.client_id || auth.clientId,
      agentOptions: agent.options,
      applyAllAgents,
      returnTo,
      requestOrigin: getSafeRequestOrigin(req),
    });

    if (!built) {
      return NextResponse.json(
        {
          error:
            "Credenciais OAuth do Google não configuradas no servidor (defina GOOGLE_CLIENT_ID e GOOGLE_CLIENT_SECRET) nem no agente.",
        },
        { status: 400 },
      );
    }

    return NextResponse.json({ url: built.url, redirect_uri: built.redirectUri });
  } catch (error: unknown) {
    console.error("Auth URL generation error:", error instanceof Error ? error.message : String(error));
    return NextResponse.json({ error: "Erro ao gerar URL OAuth" }, { status: 500 });
  }
}
