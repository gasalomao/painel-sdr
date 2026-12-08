import { NextRequest, NextResponse } from "next/server";
import { authenticateOpenCodeBridgeHeader } from "@/lib/sites/opencode-bridge-auth";

export const runtime = "nodejs";

export async function GET(req: NextRequest): Promise<Response> {
  const auth = authenticateOpenCodeBridgeHeader(req.headers.get("authorization"));
  if (!auth.ok) {
    return NextResponse.json(
      { error: { message: "Não autorizado.", type: "authentication_error" } },
      { status: 401 },
    );
  }

  const models = [
    {
      id: "painel-sdr/build",
      object: "model",
      owned_by: "painel-sdr",
      ...(auth.kind === "bridge_token" ? { target_model: auth.payload.models.build } : {}),
    },
    {
      id: "painel-sdr/repair",
      object: "model",
      owned_by: "painel-sdr",
      ...(auth.kind === "bridge_token" ? { target_model: auth.payload.models.repair } : {}),
    },
    {
      id: "painel-sdr/small",
      object: "model",
      owned_by: "painel-sdr",
      ...(auth.kind === "bridge_token" ? { target_model: auth.payload.models.small } : {}),
    },
  ];

  return NextResponse.json({
    object: "list",
    data: models,
  });
}
