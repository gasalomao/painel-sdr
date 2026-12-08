import { NextRequest, NextResponse } from "next/server";
import { deliverApprovedPreviewToLead } from "@/lib/sites/autonomous-worker-engine";
import {
  asNullableRecord,
  jsonNoStore,
  parsePositiveLeadId,
  requireSitesAdmin,
} from "@/lib/sites/sites-auth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type RouteContext = { params: Promise<{ leadId: string }> };
type DeliverMode = "auto" | "direct" | "ping";

const VALID_MODES = new Set<DeliverMode>(["auto", "direct", "ping"]);
const MAX_BODY_BYTES = 8 * 1024;

export async function POST(req: NextRequest, context: RouteContext): Promise<NextResponse> {
  const auth = await requireSitesAdmin(req, { mutation: true });
  if (!auth.ok) return auth.response;

  const { leadId: rawLeadId } = await context.params;
  const leadId = parsePositiveLeadId(rawLeadId);
  if (!leadId) {
    return jsonNoStore({ ok: false, error: "Identificador de lead inválido." }, 400);
  }

  let mode: DeliverMode = "auto";
  const rawText = await req.text().catch(() => "");
  if (Buffer.byteLength(rawText, "utf8") > MAX_BODY_BYTES) {
    return jsonNoStore({ ok: false, error: "Corpo da requisição excede o limite permitido." }, 413);
  }

  if (rawText.trim()) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawText);
    } catch {
      return jsonNoStore({ ok: false, error: "Corpo JSON inválido." }, 400);
    }
    const obj = asNullableRecord(parsed);
    if (!obj) {
      return jsonNoStore({ ok: false, error: "Corpo deve ser um objeto JSON." }, 400);
    }

    if (obj.mode !== undefined && obj.mode !== null && obj.mode !== "") {
      if (typeof obj.mode !== "string" || !VALID_MODES.has(obj.mode.trim() as DeliverMode)) {
        return jsonNoStore(
          { ok: false, error: "Modo de entrega inválido. Use 'auto', 'direct' ou 'ping'." },
          400,
        );
      }
      mode = obj.mode.trim() as DeliverMode;
    }
  }

  try {
    const result = await deliverApprovedPreviewToLead({
      clientId: auth.ctx.clientId,
      leadId,
      mode,
    });

    const httpStatus =
      typeof result.status === "number" && result.status >= 200 && result.status < 600
        ? result.status
        : result.ok
          ? 200
          : 400;

    return jsonNoStore(
      {
        ok: result.ok,
        mode: result.mode,
        ...(result.message ? { message: result.message } : {}),
        ...(result.instanceName ? { instanceName: result.instanceName } : {}),
        ...(result.error ? { error: result.error } : {}),
      },
      httpStatus,
    );
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : "Erro ao enviar prévia no WhatsApp.";
    return jsonNoStore({ ok: false, mode, error: msg }, 500);
  }
}
