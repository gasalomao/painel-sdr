import { NextRequest, NextResponse } from "next/server";
import {
  DEFAULT_PREVIEW_KIT_CONFIG,
  getPreviewTrackRecord,
  isPreviewExpired,
  isSafePreviewTargetUrl,
  isValidPreviewToken,
  recordPreviewOpen,
  type PreviewTrackRecord,
} from "@/lib/preview-tracking";
import {
  getAdminAppHostnames,
  getVerifiedPreviewDomainOriginForClient,
} from "@/lib/preview-domains";
import { notifyOwnerPreviewOpened } from "@/lib/mentor-handoff";
import { checkTenantRateLimit } from "@/lib/saas-limits";

export const dynamic = "force-dynamic";

function extractRequestHost(req: NextRequest): string {
  const raw =
    req.headers.get("x-forwarded-host")?.split(",")[0]?.trim() ||
    req.headers.get("host")?.trim() ||
    req.nextUrl.host ||
    req.nextUrl.hostname ||
    "";
  const lower = raw.toLowerCase();
  if (lower.startsWith("[")) {
    const endBracket = lower.indexOf("]");
    return endBracket >= 0 ? lower.slice(0, endBracket + 1) : lower;
  }
  return lower.split(":")[0] || "";
}

function buildPreviewSecurityHeaders(mode: "shell" | "expired" | "redirect"): Record<string, string> {
  const base: Record<string, string> = {
    "Cache-Control": "no-store, no-cache, must-revalidate, max-age=0",
    "X-Robots-Tag": "noindex, nofollow",
    "Referrer-Policy": "no-referrer",
    "X-Content-Type-Options": "nosniff",
  };

  if (mode === "shell") {
    return {
      ...base,
      "Content-Type": "text/html; charset=utf-8",
      "Content-Security-Policy":
        "sandbox allow-scripts allow-forms allow-popups; default-src https: 'unsafe-inline' data:; frame-ancestors 'none';",
      "Cross-Origin-Opener-Policy": "same-origin",
      "Cross-Origin-Resource-Policy": "same-origin",
      "X-Frame-Options": "DENY",
    };
  }

  if (mode === "expired") {
    return {
      ...base,
      "Content-Type": "text/html; charset=utf-8",
      "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none';",
      "Cross-Origin-Opener-Policy": "same-origin",
      "X-Frame-Options": "DENY",
    };
  }

  return base;
}

function extractClientIp(req: NextRequest): string {
  const cf = req.headers.get("cf-connecting-ip")?.trim();
  if (cf) return cf;
  const realIp = req.headers.get("x-real-ip")?.trim();
  if (realIp) return realIp;
  const fwd = req.headers.get("x-forwarded-for")?.split(",")[0]?.trim();
  return fwd || "unknown";
}

function escapeHtml(raw: string): string {
  return String(raw || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function formatExpirationBrt(iso: string | null | undefined): string | null {
  if (!iso) return null;
  const date = new Date(iso);
  if (!Number.isFinite(date.getTime())) return null;
  try {
    return new Intl.DateTimeFormat("pt-BR", {
      timeZone: "America/Sao_Paulo",
      day: "2-digit",
      month: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
    }).format(date);
  } catch {
    return null;
  }
}

function buildReactivationWhatsAppUrl(record: PreviewTrackRecord): string {
  const digits = String(record.reactivationPhone || "").replace(/\D/g, "");
  const fullPhone =
    digits.length >= 10
      ? digits.startsWith("55") || digits.length > 11
        ? digits
        : `55${digits}`
      : "";
  const company = String(record.leadName || "").trim();
  const text = company
    ? `Olá! A prévia exclusiva do site da ${company} expirou e gostaria de solicitar a reativação.`
    : "Olá! A prévia exclusiva do meu site expirou e gostaria de solicitar a reativação.";
  const encoded = encodeURIComponent(text);
  return fullPhone ? `https://wa.me/${fullPhone}?text=${encoded}` : `https://wa.me/?text=${encoded}`;
}

function renderExpiredPreviewHtml(record: PreviewTrackRecord): string {
  const company = escapeHtml(record.leadName || "sua empresa");
  const waUrl = escapeHtml(buildReactivationWhatsAppUrl(record));
  const expiredLabel = formatExpirationBrt(record.expiresAt);
  const expiredNote = expiredLabel
    ? `Link expirado em ${escapeHtml(expiredLabel)} (horário de Brasília).`
    : "O prazo de visualização desta demonstração foi encerrado.";

  return `<!DOCTYPE html>
<html lang="pt-BR">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta name="robots" content="noindex, nofollow" />
  <title>Prévia expirada — ${company}</title>
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      min-height: 100vh;
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 24px;
      background: #0d1410;
      color: #edf2ee;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      line-height: 1.5;
    }
    .box {
      width: 100%;
      max-width: 460px;
      background: #141e18;
      border: 1px solid #26382d;
      border-radius: 14px;
      padding: 32px 28px;
      box-shadow: 0 18px 40px rgba(0, 0, 0, 0.35);
      text-align: center;
    }
    h1 {
      font-size: 1.375rem;
      font-weight: 600;
      color: #f4f8f5;
      margin-bottom: 10px;
    }
    p {
      font-size: 0.95rem;
      color: #a9b8ae;
      margin-bottom: 12px;
    }
    .meta {
      font-size: 0.82rem;
      color: #7d9184;
      margin-bottom: 24px;
    }
    .cta {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      width: 100%;
      padding: 13px 18px;
      border-radius: 10px;
      background: #10b981;
      color: #052e16;
      font-weight: 600;
      font-size: 0.95rem;
      text-decoration: none;
      transition: background 0.15s ease;
    }
    .cta:hover { background: #34d399; }
  </style>
</head>
<body>
  <main class="box">
    <h1>Esta prévia exclusiva expirou</h1>
    <p>A demonstração personalizada preparada para <strong>${company}</strong> saiu do ar automaticamente após o prazo de aprovação.</p>
    <p class="meta">${expiredNote}</p>
    <a class="cta" href="${waUrl}" rel="noopener noreferrer">Solicitar reativação no WhatsApp</a>
  </main>
</body>
</html>`;
}

function renderWatermarkPreviewHtml(record: PreviewTrackRecord, safeTargetUrl: string): string {
  const company = escapeHtml(record.leadName || "Prévia Exclusiva");
  const watermarkLabel = escapeHtml(record.watermarkText || DEFAULT_PREVIEW_KIT_CONFIG.watermarkText);
  const validUntil = formatExpirationBrt(record.expiresAt);
  const validitySuffix = validUntil ? ` • Válida até ${escapeHtml(validUntil)}` : "";
  const iframeSrc = escapeHtml(safeTargetUrl);
  const safeTokenJson = JSON.stringify(record.token);

  return `<!DOCTYPE html>
<html lang="pt-BR">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta name="robots" content="noindex, nofollow" />
  <title>Prévia Exclusiva — ${company}</title>
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    html, body { height: 100%; width: 100%; overflow: hidden; background: #0d1410; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; }
    .shell { display: flex; flex-direction: column; height: 100%; width: 100%; }
    .bar {
      flex: 0 0 auto;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      padding: 8px 14px;
      background: #101914;
      color: #d8e5dc;
      font-size: 12px;
      letter-spacing: 0.02em;
      border-bottom: 1px solid #223228;
      user-select: none;
    }
    .bar-bottom {
      border-bottom: 0;
      border-top: 1px solid #223228;
      justify-content: center;
      color: #9bb0a2;
      font-size: 11px;
      padding: 6px 12px;
    }
    .badge {
      display: inline-block;
      padding: 2px 8px;
      border-radius: 999px;
      background: rgba(16, 185, 129, 0.14);
      color: #6ee7b7;
      font-weight: 600;
      white-space: nowrap;
    }
    .frame-wrap { flex: 1 1 auto; position: relative; width: 100%; height: 100%; }
    iframe { width: 100%; height: 100%; border: 0; background: #ffffff; display: block; }
  </style>
</head>
<body>
  <div class="shell">
    <header class="bar">
      <span class="badge">${watermarkLabel}</span>
      <span>${company}${validitySuffix}</span>
    </header>
    <div class="frame-wrap">
      <iframe src="${iframeSrc}" title="Prévia do site para ${company}" sandbox="allow-scripts allow-forms allow-popups" referrerpolicy="no-referrer"></iframe>
    </div>
    <footer class="bar bar-bottom">
      PRÉVIA EXCLUSIVA${validitySuffix} • Demonstração protegida contra cópia antes da aprovação
    </footer>
  </div>
  <script>
    (function () {
      var token = ${safeTokenJson};
      var startedAt = Date.now();
      var lastSent = 0;
      function sendDwell() {
        var dwellMs = Math.max(0, Date.now() - startedAt);
        if (dwellMs - lastSent < 3000) return;
        lastSent = dwellMs;
        var body = JSON.stringify({ token: token, dwellMs: dwellMs });
        if (navigator.sendBeacon) {
          var blob = new Blob([body], { type: "text/plain;charset=UTF-8" });
          navigator.sendBeacon("/api/prospeccao-sites/preview-track", blob);
        } else {
          fetch("/api/prospeccao-sites/preview-track", {
            method: "POST",
            headers: { "Content-Type": "text/plain;charset=UTF-8" },
            body: body,
            keepalive: true
          }).catch(function () {});
        }
      }
      setInterval(sendDwell, 15000);
      document.addEventListener("visibilitychange", function () {
        if (document.visibilityState === "hidden") sendDwell();
      });
      window.addEventListener("pagehide", sendDwell);
    })();
  </script>
</body>
</html>`;
}

export async function GET(
  req: NextRequest,
  context: { params: Promise<{ token: string }> }
): Promise<NextResponse> {
  const ip = extractClientIp(req);
  const rl = checkTenantRateLimit(`preview-open:ip:${ip}`, 60, 60_000);
  if (!rl.allowed) {
    return NextResponse.json(
      { error: "Muitas requisições em sequência. Aguarde alguns segundos." },
      { status: 429, headers: rl.retryAfterSec ? { "Retry-After": String(rl.retryAfterSec) } : undefined },
    );
  }

  const { token } = await context.params;
  const cleanToken = String(token || "").trim();

  if (!isValidPreviewToken(cleanToken)) {
    return NextResponse.json(
      { error: "Link de prévia inválido." },
      { status: 400, headers: { "X-Robots-Tag": "noindex, nofollow" } },
    );
  }

  // Rate limit secundário por recurso (token), imune à rotação de headers de IP.
  const tokenLimit = checkTenantRateLimit(`preview-open:token:${cleanToken}`, 30, 60_000);
  if (!tokenLimit.allowed) {
    return NextResponse.json(
      { error: "Muitas requisições em sequência para este link. Aguarde alguns segundos." },
      {
        status: 429,
        headers: {
          "X-Robots-Tag": "noindex, nofollow",
          ...(tokenLimit.retryAfterSec ? { "Retry-After": String(tokenLimit.retryAfterSec) } : {}),
        },
      },
    );
  }

  // Isolamento Same-Origin rigoroso: se o acesso chegou no host administrativo
  // e o tenant possui um domínio isolado verificado, redireciona para a origem
  // isolada antes de contabilizar a abertura (evita contagem dupla e cookies SaaS).
  const preflightRecord = await getPreviewTrackRecord(cleanToken);
  if (
    preflightRecord &&
    !isPreviewExpired(preflightRecord) &&
    isSafePreviewTargetUrl(preflightRecord.targetUrl)
  ) {
    const requestHost = extractRequestHost(req);
    const appHosts = getAdminAppHostnames();
    if (requestHost && appHosts.has(requestHost)) {
      const isolatedOrigin = await getVerifiedPreviewDomainOriginForClient(preflightRecord.clientId);
      if (isolatedOrigin) {
        try {
          const isolatedHost = new URL(isolatedOrigin).hostname.toLowerCase();
          if (isolatedHost && isolatedHost !== requestHost && !appHosts.has(isolatedHost)) {
            const target = new URL(`/p/${encodeURIComponent(cleanToken)}${req.nextUrl.search}`, isolatedOrigin);
            return NextResponse.redirect(target.toString(), {
              status: 307,
              headers: buildPreviewSecurityHeaders("redirect"),
            });
          }
        } catch {
          /* segue para fluxo padrão protegido por CSP sandbox */
        }
      }
    }
  }

  const result = await recordPreviewOpen(cleanToken);
  if (!result.ok) {
    if (result.reason === "expired" && result.record) {
      return new NextResponse(renderExpiredPreviewHtml(result.record), {
        status: 410,
        headers: buildPreviewSecurityHeaders("expired"),
      });
    }
    const status = result.reason === "unsafe_url" ? 400 : 404;
    return NextResponse.json(
      { error: "Prévia não encontrada ou expirada." },
      { status, headers: { "X-Robots-Tag": "noindex, nofollow" } },
    );
  }

  if (!result.record) {
    return NextResponse.json(
      { error: "Prévia não encontrada ou expirada." },
      { status: 404, headers: { "X-Robots-Tag": "noindex, nofollow" } },
    );
  }

  const targetUrl = result.record.targetUrl;
  if (!isSafePreviewTargetUrl(targetUrl)) {
    return NextResponse.json(
      { error: "URL de destino não permitida." },
      { status: 400, headers: { "X-Robots-Tag": "noindex, nofollow" } },
    );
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
      /* non-fatal: nunca bloquear o acesso do lead */
    });
  }

  const isRaw = req.nextUrl.searchParams.get("raw") === "1";
  if (result.record.watermarkEnabled === true && !isRaw) {
    return new NextResponse(renderWatermarkPreviewHtml(result.record, targetUrl), {
      status: 200,
      headers: buildPreviewSecurityHeaders("shell"),
    });
  }

  const response = NextResponse.redirect(targetUrl, 302);
  for (const [k, v] of Object.entries(buildPreviewSecurityHeaders("redirect"))) {
    response.headers.set(k, v);
  }
  return response;
}
