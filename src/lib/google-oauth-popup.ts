"use client";

export type OpenGoogleCalendarOAuthParams = {
  agentId?: number | null;
  applyAllAgents?: boolean;
  returnTo: "/calendario" | "/agente";
  googleCredentialsJson?: string;
  autoCreateAgent?: boolean;
};

export type OpenGoogleCalendarOAuthResult = {
  ok: boolean;
  mode?: "popup" | "redirect";
  agentId?: number;
  error?: string;
  needsPlatformSetup?: boolean;
  redirectUri?: string;
};

const POPUP_LOADING_HTML = `<!doctype html>
<html lang="pt-BR">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Conectando ao Google Calendar</title>
</head>
<body style="margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#101411;color:#edf2ee;font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;">
  <div style="text-align:center;padding:24px;max-width:320px;">
    <div style="width:28px;height:28px;margin:0 auto 14px;border:2px solid #303a32;border-top-color:#6ee7b7;border-radius:9999px;animation:spin 0.8s linear infinite;"></div>
    <p style="margin:0;font-size:14px;font-weight:600;">Conectando ao Google Calendar…</p>
    <p style="margin:8px 0 0;font-size:12px;color:#a5b1a8;">Redirecionando para a autorização segura do Google.</p>
  </div>
  <style>@keyframes spin{to{transform:rotate(360deg)}}</style>
</body>
</html>`;

/**
 * Abre o popup OAuth sincronamente no gesto do usuário (sem `noopener,noreferrer`
 * para preservar `window.opener.postMessage`) e cai para redirecionamento na aba
 * atual caso o navegador bloqueie popups.
 */
export async function openGoogleCalendarOAuth(
  params: OpenGoogleCalendarOAuthParams,
): Promise<OpenGoogleCalendarOAuthResult> {
  const popup =
    typeof window !== "undefined"
      ? window.open(
          "about:blank",
          "sdr-google-calendar-oauth",
          "width=520,height=680,scrollbars=yes,resizable=yes",
        )
      : null;

  if (popup) {
    try {
      popup.document.open();
      popup.document.write(POPUP_LOADING_HTML);
      popup.document.close();
    } catch {
      // Ignora caso o ambiente impeça escrita inicial
    }
  }

  const closePopup = () => {
    try {
      if (popup && !popup.closed) popup.close();
    } catch {
      // Ignora erro ao fechar popup
    }
  };

  try {
    const res = await fetch("/api/calendario/connect-google", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        agent_id: params.agentId ?? undefined,
        apply_all_agents: Boolean(params.applyAllAgents),
        return_to: params.returnTo,
        google_credentials_json: params.googleCredentialsJson?.trim() || undefined,
        auto_create_agent: Boolean(params.autoCreateAgent),
      }),
    });

    const data = (await res.json().catch(() => ({}))) as {
      ok?: boolean;
      agent_id?: number;
      auth_url?: string;
      next_url?: string;
      error?: string;
      needs_platform_setup?: boolean;
      redirect_uri?: string;
    };

    if (!res.ok || !data?.ok) {
      closePopup();
      return {
        ok: false,
        error: data?.error || "Não foi possível iniciar a conexão com o Google.",
        needsPlatformSetup: Boolean(data?.needs_platform_setup),
        redirectUri: data?.redirect_uri,
      };
    }

    let authUrl = typeof data.auth_url === "string" ? data.auth_url : "";
    if (!authUrl && typeof data.next_url === "string" && data.next_url) {
      const urlRes = await fetch(data.next_url, { cache: "no-store" });
      const urlData = (await urlRes.json().catch(() => ({}))) as { url?: string; error?: string };
      if (!urlRes.ok || !urlData?.url) {
        closePopup();
        return {
          ok: false,
          error: urlData?.error || "Não consegui gerar o link de autorização do Google.",
        };
      }
      authUrl = urlData.url;
    }

    if (!authUrl) {
      closePopup();
      return {
        ok: false,
        error: "Link de autorização do Google não retornado pelo servidor.",
      };
    }

    if (popup && !popup.closed) {
      popup.location.href = authUrl;
      try {
        popup.focus();
      } catch {
        // Ignora
      }
      return { ok: true, mode: "popup", agentId: data.agent_id };
    }

    if (typeof window !== "undefined") {
      window.location.assign(authUrl);
      return { ok: true, mode: "redirect", agentId: data.agent_id };
    }

    return { ok: false, error: "Ambiente de navegador indisponível para abrir o Google OAuth." };
  } catch (err) {
    closePopup();
    return {
      ok: false,
      error: err instanceof Error ? err.message : "Erro de rede ao conectar com o Google.",
    };
  }
}
