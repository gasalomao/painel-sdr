import { NextRequest, NextResponse } from "next/server";
import { getOpenCodeBridgeJobActivity } from "@/lib/sites/opencode-bridge";
import { authenticateOpenCodeBridgeHeader } from "@/lib/sites/opencode-bridge-auth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(req: NextRequest): Promise<Response> {
  const auth = authenticateOpenCodeBridgeHeader(req.headers.get("authorization"));
  if (!auth.ok) {
    return NextResponse.json(
      { error: { message: "Não autorizado.", type: "authentication_error" } },
      { status: 401 },
    );
  }

  const jobId =
    auth.kind === "bridge_token"
      ? auth.payload.jobId
      : (req.nextUrl.searchParams.get("jobId") || "").trim();

  if (!jobId) {
    return NextResponse.json(
      { error: { message: "Parâmetro `jobId` obrigatório.", type: "invalid_request_error" } },
      { status: 400 },
    );
  }

  const activity = getOpenCodeBridgeJobActivity(jobId);
  return NextResponse.json({
    ok: true,
    activity,
  });
}
