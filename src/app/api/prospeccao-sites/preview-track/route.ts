import { NextRequest, NextResponse } from "next/server";
import { isValidPreviewToken, recordPreviewDwell } from "@/lib/preview-tracking";
import { checkTenantRateLimit } from "@/lib/saas-limits";

export const dynamic = "force-dynamic";

function extractClientIp(req: NextRequest): string {
  const cf = req.headers.get("cf-connecting-ip")?.trim();
  if (cf) return cf;
  const realIp = req.headers.get("x-real-ip")?.trim();
  if (realIp) return realIp;
  const fwd = req.headers.get("x-forwarded-for")?.split(",")[0]?.trim();
  return fwd || "unknown";
}

export async function POST(req: NextRequest): Promise<NextResponse> {
  try {
    const ip = extractClientIp(req);
    const ipLimit = checkTenantRateLimit(`preview-track:ip:${ip}`, 60, 60_000);
    if (!ipLimit.allowed) {
      return NextResponse.json(
        { ok: false, error: "Muitas requisições de rastreamento. Tente novamente em instantes." },
        { status: 429, headers: ipLimit.retryAfterSec ? { "Retry-After": String(ipLimit.retryAfterSec) } : undefined },
      );
    }

    let payload: Record<string, unknown> | null = null;
    const rawText = await req.text().catch(() => "");
    if (rawText) {
      const parsed: unknown = JSON.parse(rawText);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        payload = parsed as Record<string, unknown>;
      }
    }

    if (!payload) {
      return NextResponse.json({ ok: false, error: "Corpo JSON inválido." }, { status: 400 });
    }

    const token = String(payload.token || "").trim();
    const dwellMs = Number(payload.dwellMs ?? payload.dwell_ms ?? NaN);

    if (!isValidPreviewToken(token)) {
      return NextResponse.json({ ok: false, error: "Token inválido." }, { status: 400 });
    }
    if (!Number.isFinite(dwellMs) || dwellMs < 0) {
      return NextResponse.json({ ok: false, error: "dwellMs inválido." }, { status: 400 });
    }

    // Rate limit secundário por recurso (token), imune à rotação de headers de IP.
    const tokenLimit = checkTenantRateLimit(`preview-track:token:${token}`, 30, 60_000);
    if (!tokenLimit.allowed) {
      return NextResponse.json(
        { ok: false, error: "Muitas requisições de rastreamento para este link. Tente novamente em instantes." },
        { status: 429, headers: tokenLimit.retryAfterSec ? { "Retry-After": String(tokenLimit.retryAfterSec) } : undefined },
      );
    }

    const res = await recordPreviewDwell(token, dwellMs);
    if (!res.ok) {
      const status = res.reason === "not_found" ? 404 : 400;
      return NextResponse.json({ ok: false, error: res.reason || "Erro ao registrar tempo." }, { status });
    }

    return NextResponse.json({ ok: true, dwellMs: res.dwellMs });
  } catch {
    return NextResponse.json({ ok: false, error: "Erro ao processar beacon de prévia." }, { status: 400 });
  }
}
