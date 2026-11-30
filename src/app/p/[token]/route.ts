import { NextRequest, NextResponse } from "next/server";
import {
  isSafePreviewTargetUrl,
  isValidPreviewToken,
  recordPreviewOpen,
} from "@/lib/preview-tracking";
import { notifyOwnerPreviewOpened } from "@/lib/mentor-handoff";

export const dynamic = "force-dynamic";

export async function GET(
  _req: NextRequest,
  context: { params: Promise<{ token: string }> }
): Promise<NextResponse> {
  const { token } = await context.params;
  const cleanToken = String(token || "").trim();

  if (!isValidPreviewToken(cleanToken)) {
    return NextResponse.json({ error: "Link de prévia inválido." }, { status: 400 });
  }

  const result = await recordPreviewOpen(cleanToken);
  if (!result.ok || !result.record) {
    const status = result.reason === "unsafe_url" ? 400 : 404;
    return NextResponse.json({ error: "Prévia não encontrada ou expirada." }, { status });
  }

  const targetUrl = result.record.targetUrl;
  if (!isSafePreviewTargetUrl(targetUrl)) {
    return NextResponse.json({ error: "URL de destino não permitida." }, { status: 400 });
  }

  if (result.shouldNotify) {
    await notifyOwnerPreviewOpened({
      clientId: result.record.clientId,
      remoteJid: result.record.remoteJid,
      companyName: result.record.leadName,
      instanceName: result.record.instanceName || "",
      previewUrl: targetUrl,
      openCount: result.record.openCount,
      isReopen: Boolean(result.isReopen),
    }).catch(() => {
      /* non-fatal: nunca bloquear o redirect do lead */
    });
  }

  const response = NextResponse.redirect(targetUrl, 302);
  response.headers.set("Cache-Control", "no-store, no-cache, must-revalidate, max-age=0");
  return response;
}
