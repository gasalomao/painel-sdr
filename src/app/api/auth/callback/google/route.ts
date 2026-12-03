import { NextRequest, NextResponse } from "next/server";
import { google } from "googleapis";
import { supabaseAdmin as supabase } from "@/lib/supabase_admin";
import {
  buildConnectedCalendarUpdate,
  getSafeRequestOrigin,
  resolveAppRedirectUri,
  resolveGoogleCredentials,
  sanitizeGoogleReturnTo,
  verifyGoogleOAuthState,
  type GoogleCalendarReturnTo,
} from "@/lib/google-calendar";
import { syncGoogleEventsForAgent } from "@/lib/google-calendar-sync";
import { invalidateAgentConfigCache } from "@/lib/agent-config-cache";

export const dynamic = "force-dynamic";

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/**
 * Página de resultado do OAuth. Informa a janela-mãe via `postMessage` e fecha o popup;
 * quando aberta na mesma aba (ex: popup bloqueado / mobile), redireciona automaticamente
 * de volta para a página de origem (`/calendario` ou `/agente`).
 */
function resultPage(params: {
  ok: boolean;
  title: string;
  messageHtml: string;
  targetOrigin: string;
  returnTo: GoogleCalendarReturnTo;
  agentId?: number | null;
  email?: string | null;
  appliedAgentIds?: number[];
  syncedCount?: number;
}): NextResponse {
  const {
    ok,
    title,
    messageHtml,
    targetOrigin,
    returnTo,
    agentId = null,
    email = null,
    appliedAgentIds = [],
    syncedCount = 0,
  } = params;
  const safeReturnTo = sanitizeGoogleReturnTo(returnTo);
  const queryFlag = ok ? "google_connected=1" : "google_error=1";
  const redirectHref = `${safeReturnTo}?${queryFlag}`;
  const icon = ok ? "✓" : "!";
  const accent = ok ? "#6ee7b7" : "#f87171";
  const badgeBg = ok ? "rgba(110, 231, 183, 0.14)" : "rgba(248, 113, 113, 0.14)";
  const badgeBorder = ok ? "rgba(110, 231, 183, 0.38)" : "rgba(248, 113, 113, 0.38)";
  const safeTitle = escapeHtml(title);
  const safeOriginJson = JSON.stringify(targetOrigin);
  const payloadJson = JSON.stringify({
    type: "google-calendar",
    ok,
    agentId,
    email,
    appliedAgentIds,
    syncedCount,
  });

  const html = `<!doctype html>
<html lang="pt-BR"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${safeTitle}</title></head>
<body style="margin:0;background:#101411;color:#edf2ee;font-family:system-ui,-apple-system,'Segoe UI',Roboto,sans-serif;display:flex;align-items:center;justify-content:center;min-height:100vh">
<div style="text-align:center;max-width:420px;padding:32px;background:#181d19;border:1px solid #303a32;border-radius:14px">
  <div style="width:52px;height:52px;margin:0 auto;border-radius:9999px;display:flex;align-items:center;justify-content:center;font-size:24px;font-weight:700;background:${badgeBg};border:1px solid ${badgeBorder};color:${accent}">${icon}</div>
  <h1 style="font-size:20px;margin:18px 0 8px;color:${accent}">${safeTitle}</h1>
  <p style="color:#a5b1a8;font-size:14px;margin:0 0 22px;line-height:1.5">${messageHtml}</p>
  <a href="${escapeHtml(redirectHref)}" style="display:inline-block;background:#6ee7b7;color:#10251b;text-decoration:none;padding:11px 22px;border-radius:8px;font-weight:600;font-size:14px">Voltar ao sistema</a>
  <p id="auto" style="color:#86968b;font-size:12px;margin-top:16px"></p>
</div>
<script>
  (function () {
    var payload = ${payloadJson};
    var fallbackOrigin = ${safeOriginJson};
    var hasOpener = false;
    try {
      if (window.opener && !window.opener.closed) {
        hasOpener = true;
        var openerOrigin = window.location.origin || fallbackOrigin;
        window.opener.postMessage(payload, openerOrigin);
      }
    } catch (e) {}
    var el = document.getElementById("auto");
    if (hasOpener) {
      if (el) el.textContent = "Conectado. Esta janela fecha em instantes...";
      setTimeout(function () { try { window.close(); } catch (e) {} }, 1400);
    } else {
      if (el) el.textContent = "Redirecionando de volta para o sistema...";
      setTimeout(function () { window.location.replace(${JSON.stringify(redirectHref)}); }, 1200);
    }
  })();
</script>
</body></html>`;
  return new NextResponse(html, {
    status: 200,
    headers: { "Content-Type": "text/html; charset=utf-8" },
  });
}

export async function GET(req: NextRequest) {
  const requestOrigin = getSafeRequestOrigin(req);
  let targetOrigin = requestOrigin || req.nextUrl.origin;
  let returnTo: GoogleCalendarReturnTo = "/agente";

  try {
    const redirectUri = await resolveAppRedirectUri(requestOrigin);
    targetOrigin = new URL(redirectUri).origin;
  } catch {
    targetOrigin = requestOrigin || req.nextUrl.origin;
  }

  try {
    const { searchParams } = new URL(req.url);
    const code = searchParams.get("code");
    const stateRaw = searchParams.get("state");
    const oauthErr = searchParams.get("error");

    if (stateRaw) {
      const parsedState = verifyGoogleOAuthState(stateRaw);
      if (parsedState) returnTo = parsedState.returnTo;
    }

    if (oauthErr) {
      return resultPage({
        ok: false,
        title: "Conexão cancelada",
        messageHtml: "A autorização no Google não foi concluída. Você pode tentar novamente em 1 clique.",
        targetOrigin,
        returnTo,
      });
    }

    if (!code || !stateRaw) {
      return resultPage({
        ok: false,
        title: "Falha ao conectar",
        messageHtml: "Faltou o código de autorização do Google. Tente conectar novamente.",
        targetOrigin,
        returnTo,
      });
    }

    const state = verifyGoogleOAuthState(stateRaw);
    if (!state) {
      return resultPage({
        ok: false,
        title: "Sessão expirada",
        messageHtml: 'O link de autorização expirou (vale 10 min). Clique em "Conectar Google" novamente.',
        targetOrigin,
        returnTo,
      });
    }

    const { agentId, clientId, applyAllAgents } = state;
    returnTo = state.returnTo;
    const numericAgentId = Number(agentId);

    // Ownership: o agent precisa pertencer ao clientId do state (bloqueia client_id IS NULL).
    const { data: agent, error } = await supabase
      .from("agent_settings")
      .select("id, name, options, client_id, is_scheduler, scheduler_config")
      .eq("id", agentId)
      .single();

    if (error || !agent) {
      return resultPage({
        ok: false,
        title: "Falha ao conectar",
        messageHtml: "Agente não encontrado. Recarregue a página e tente de novo.",
        targetOrigin,
        returnTo,
      });
    }
    if (!agent.client_id || agent.client_id !== clientId) {
      return resultPage({
        ok: false,
        title: "Acesso negado",
        messageHtml: "Esse agente não pertence à sua conta.",
        targetOrigin,
        returnTo,
      });
    }

    const creds = await resolveGoogleCredentials(agent.options, { requestOrigin });
    if (!creds) {
      return resultPage({
        ok: false,
        title: "Credenciais ausentes",
        messageHtml: "Credenciais do Google OAuth não configuradas no servidor nem no agente.",
        targetOrigin,
        returnTo,
      });
    }

    const { client_id, client_secret, redirect_uri } = creds;
    try {
      targetOrigin = new URL(redirect_uri).origin;
    } catch {
      /* mantém targetOrigin */
    }

    const oauth2Client = new google.auth.OAuth2(client_id, client_secret, redirect_uri);
    const { tokens } = await oauth2Client.getToken(code);
    oauth2Client.setCredentials(tokens);

    let connectedEmail: string | null = null;
    try {
      const oauth2 = google.oauth2({ auth: oauth2Client, version: "v2" });
      const userInfo = await oauth2.userinfo.get();
      connectedEmail = typeof userInfo?.data?.email === "string" ? userInfo.data.email : null;
    } catch (userInfoErr) {
      console.warn(
        "[Google OAuth] userinfo.get falhou (seguindo com os tokens):",
        userInfoErr instanceof Error ? userInfoErr.message : String(userInfoErr),
      );
    }

    const primaryUpdate = buildConnectedCalendarUpdate(
      {
        options: (agent.options as Record<string, unknown> | null) || null,
        scheduler_config: (agent.scheduler_config as Record<string, unknown> | null) || null,
      },
      tokens as Record<string, unknown>,
      connectedEmail,
    );

    if (!primaryUpdate.refreshToken) {
      return resultPage({
        ok: false,
        title: "Autorização incompleta",
        messageHtml:
          "O Google não enviou o token permanente de agenda. Clique novamente para reconectar e conceda acesso à agenda.",
        targetOrigin,
        returnTo,
      });
    }

    const { error: errorUpd } = await supabase
      .from("agent_settings")
      .update({
        options: primaryUpdate.options,
        is_scheduler: true,
        scheduler_config: primaryUpdate.scheduler_config,
      })
      .eq("id", agentId)
      .eq("client_id", clientId);

    if (errorUpd) {
      console.error("Token save error:", errorUpd);
      return resultPage({
        ok: false,
        title: "Quase lá...",
        messageHtml: "Conectamos no Google mas falhou ao salvar o acesso. Tente novamente.",
        targetOrigin,
        returnTo,
      });
    }

    const appliedAgentIds: number[] = Number.isFinite(numericAgentId) ? [numericAgentId] : [];
    if (Number.isFinite(numericAgentId)) {
      invalidateAgentConfigCache(numericAgentId);
    }

    // Opcionalmente propaga a mesma conta Google para todos os outros agentes da MESMA conta.
    if (applyAllAgents) {
      const { data: siblingAgents } = await supabase
        .from("agent_settings")
        .select("id, options, scheduler_config")
        .eq("client_id", clientId)
        .neq("id", agentId);

      for (const sibling of (siblingAgents || []) as Array<{
        id: number;
        options?: Record<string, unknown> | null;
        scheduler_config?: Record<string, unknown> | null;
      }>) {
        const siblingUpdate = buildConnectedCalendarUpdate(
          {
            options: sibling.options || null,
            scheduler_config: sibling.scheduler_config || null,
          },
          primaryUpdate.options.google_tokens as Record<string, unknown>,
          (primaryUpdate.options.calendar_connected_email as string | null) || connectedEmail,
        );
        const { error: sibErr } = await supabase
          .from("agent_settings")
          .update({
            options: siblingUpdate.options,
            is_scheduler: true,
            scheduler_config: siblingUpdate.scheduler_config,
          })
          .eq("id", sibling.id)
          .eq("client_id", clientId);
        if (!sibErr) {
          invalidateAgentConfigCache(Number(sibling.id));
          appliedAgentIds.push(Number(sibling.id));
        }
      }
    }

    // Sync inicial best-effort (até 4s) para popular imediatamente o /calendario após 1 clique.
    let syncedCount = 0;
    try {
      const from = new Date(Date.now() - 7 * 24 * 3600 * 1000);
      const to = new Date(Date.now() + 30 * 24 * 3600 * 1000);
      const syncPromise = syncGoogleEventsForAgent(
        {
          id: Number(agent.id || agentId),
          name: (agent as { name?: string | null }).name || null,
          client_id: clientId,
          scheduler_config: primaryUpdate.scheduler_config as { calendar_id?: string },
        },
        from,
        to,
      ).catch(() => ({ pulled: 0, upserted: 0 }));
      const timeoutPromise = new Promise<{ pulled: number; upserted: number }>((resolve) =>
        setTimeout(() => resolve({ pulled: 0, upserted: 0 }), 4000),
      );
      const syncOut = await Promise.race([syncPromise, timeoutPromise]);
      syncedCount = Number(syncOut?.upserted || 0);
    } catch {
      syncedCount = 0;
    }

    const finalEmail =
      (primaryUpdate.options.calendar_connected_email as string | null) || connectedEmail;
    const safeEmail = escapeHtml(String(finalEmail || "sua conta Google"));
    const scopeSummary =
      appliedAgentIds.length > 1
        ? ` Agenda e ferramentas MCP ativadas em <strong>${appliedAgentIds.length} agentes</strong> da conta.`
        : " Agenda, sincronização e ferramentas MCP da IA já estão ativas.";

    return resultPage({
      ok: true,
      title: "Google Calendar conectado!",
      messageHtml: `Conectado como <strong style="color:#fff">${safeEmail}</strong>.${scopeSummary}`,
      targetOrigin,
      returnTo,
      agentId: Number.isFinite(numericAgentId) ? numericAgentId : null,
      email: finalEmail,
      appliedAgentIds,
      syncedCount,
    });
  } catch (error: unknown) {
    console.error("OAuth Callback Error:", error instanceof Error ? error.message : String(error));
    return resultPage({
      ok: false,
      title: "Falha ao conectar",
      messageHtml: "Ocorreu um erro ao finalizar a conexão com o Google. Tente novamente.",
      targetOrigin,
      returnTo,
    });
  }
}
