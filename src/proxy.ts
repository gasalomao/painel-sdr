import { NextResponse, type NextRequest } from "next/server";
import {
  verifySession,
  isSessionLiveEdge,
  SESSION_COOKIE,
  timingSafeEqualEdge,
  getInternalSecretEdge,
} from "@/lib/auth-edge";
import { PATH_TO_FEATURE, isFeatureEnabledForSession } from "@/lib/saas-policy";

// Mesma constante do lib/internal-auth.ts (não importamos diretamente porque
// internal-auth depende de bindings node não disponíveis no edge runtime).
const INTERNAL_SECRET_HEADER = "x-internal-secret";

/**
 * Proxy Next.js — protege rotas e aplica feature-gating.
 *
 * Garante que:
 *  - Rotas públicas (ex: /login, webhooks, assets) passam direto.
 *  - Rotas não-públicas só abrem com sessão válida (redirect /login ou 401 JSON).
 *  - Rotas de admin (/admin/* ou /api/admin/*) exigem claims de admin (exceto stop-impersonate).
 *  - Páginas de feature (ex: /captador) só abrem se o cliente tem aquela
 *    feature marcada pelo admin (clients.features[key] !== false).
 *  - Admin (não-impersonando) passa em tudo, ignorando feature-gating.
 */

function getFeatureForPath(pathname: string): string | null {
  // Match exato OU prefixo + "/"
  if (PATH_TO_FEATURE[pathname]) return PATH_TO_FEATURE[pathname];
  for (const [path, feat] of Object.entries(PATH_TO_FEATURE)) {
    if (path !== "/" && pathname.startsWith(path + "/")) return feat;
  }
  return null;
}

export async function proxy(req: NextRequest) {
  const { pathname } = req.nextUrl;

  // Rotas públicas — passa direto
  if (
    pathname.startsWith("/_next") ||
    pathname.startsWith("/api/auth/") ||
    pathname === "/api/health" ||
    pathname.startsWith("/api/webhooks/") ||
    // DeepSeek: as rotas de captura (import-bookmarklet, userscript.user.js) e
    // o proxy OpenAI-shape (/v1/*) são chamadas CROSS-ORIGIN — do navegador do
    // usuário no chat.deepseek.com (sem cookie de sessão do painel). O token é
    // autenticado pela `subscription`/`code` dentro do handler, não por cookie.
    // Sem isso aqui o proxy devolve 401 e o token NUNCA chega (bug histórico:
    // userscript capturava mas o painel rejeitava a import).
    pathname.startsWith("/api/deepseek-chat/import-bookmarklet") ||
    pathname.startsWith("/api/deepseek-chat/userscript.user.js") ||
    // OpenCode Bridge interno: chamado pelo subprocesso OpenCode CLI com
    // Authorization: Bearer <ocb1-hmac-token | INTERNAL_SECRET>, autenticado no handler.
    pathname.startsWith("/api/internal/opencode-ai/") ||
    // Site Studio: endpoint público de formulários dos sites publicados —
    // validação real (origem, schema, rate limit, idempotência) é do handler.
    pathname.startsWith("/api/sites/forms/") ||
    // Tracking de prévia: links curtos /p/[token] e beacon de dwellMs são
    // acessados pelo lead sem cookie de sessão (handlers validam token e anti-open-redirect).
    pathname.startsWith("/p/") ||
    // Proposta comercial pública + Contrato Gov.br: acessada pelo lead via token opaco
    pathname.startsWith("/proposta/") ||
    pathname === "/api/prospeccao-sites/preview-track" ||
    pathname === "/login" ||
    pathname === "/favicon.ico" ||
    (!pathname.startsWith("/api/") && !pathname.startsWith("/admin") && /\.(png|jpg|jpeg|gif|svg|ico|webp)$/i.test(pathname))
  ) {
    return NextResponse.next();
  }

  // Chamadas server-to-server internas (scheduler, workers, webhook→agent):
  // passam direto com o X-Internal-Secret CORRETO (valor, não só presença).
  // SECURITY FIX: antes bastava PRESENÇA do header — presença sem comparar o
  // valor abria bypass total em rotas que não revalidam o secret no handler
  // (ex: /api/admin/*, devolvendo dados sem sessão). Rotas /api/admin nunca
  // são chamadas server-to-server: exigem admin JWT sempre.
  const internalSecret = await getInternalSecretEdge();
  const internalHeader = req.headers.get(INTERNAL_SECRET_HEADER);
  if (
    pathname.startsWith("/api/") &&
    !pathname.startsWith("/api/admin") &&
    internalHeader &&
    internalSecret &&
    timingSafeEqualEdge(internalHeader, internalSecret)
  ) {
    return NextResponse.next();
  }

  const token = req.cookies.get(SESSION_COOKIE)?.value;
  const verifiedClaims = token ? await verifySession(token) : null;
  const sessionStatus =
    verifiedClaims && token
      ? await isSessionLiveEdge(verifiedClaims.sessionId, token, verifiedClaims)
      : { checked: false, live: false };
  const claims = verifiedClaims && sessionStatus.live ? verifiedClaims : null;

  // Sem sessão ou sessão revogada/expirada → redireciona pra /login ou retorna 401
  if (!claims) {
    if (pathname.startsWith("/api/")) {
      const res = NextResponse.json({ ok: false, error: "Não autenticado" }, { status: 401 });
      if (token) res.cookies.delete(SESSION_COOKIE);
      return res;
    }
    const url = req.nextUrl.clone();
    url.pathname = "/login";
    url.searchParams.set("from", pathname);
    const res = NextResponse.redirect(url);
    if (token) res.cookies.delete(SESSION_COOKIE);
    return res;
  }

  // Rotas admin-only — não-admin (ou admin impersonando) é bloqueado (exceto stop-impersonate).
  const isRealAdmin = !!claims.isAdmin && !claims.impersonating;
  if (pathname.startsWith("/admin") || pathname.startsWith("/api/admin")) {
    const isStopImpersonate = pathname === "/api/admin/stop-impersonate";

    if (!isRealAdmin && !isStopImpersonate) {
      if (pathname.startsWith("/api/")) {
        return NextResponse.json({ ok: false, error: "Apenas admin" }, { status: 403 });
      }
      const url = req.nextUrl.clone();
      url.pathname = "/";
      return NextResponse.redirect(url);
    }
  }

  // APIs gerenciam feature gates no handler ou não precisam de redirect
  if (pathname.startsWith("/api/")) return NextResponse.next();

  // Admin vê tudo (exceto cliente impersonado — abaixo cai no fluxo de feature).
  if (isRealAdmin) return NextResponse.next();

  // Cliente comum (ou admin impersonando): aplica feature gate.
  const feature = getFeatureForPath(pathname);
  if (feature) {
    const allowed = isFeatureEnabledForSession(feature, claims);
    if (!allowed) {
      const url = req.nextUrl.clone();
      url.pathname = "/";
      url.searchParams.set("blocked", feature);
      return NextResponse.redirect(url);
    }
  }

  return NextResponse.next();
}

export const config = {
  // Aplica em tudo exceto arquivos estáticos e imagens comuns fora de /api e /admin
  matcher: ["/((?!_next/static|_next/image|favicon.ico|(?!api/|admin/).*\\.(?:svg|png|jpg|jpeg|gif|webp|ico)$).*)"],
};
