import { NextRequest, NextResponse } from "next/server";
import axios from "axios";
import { evolution } from "@/lib/evolution";
import { supabaseAdmin as supabase } from "@/lib/supabase_admin";
import { requireClientId } from "@/lib/tenant";
import { invalidateAgentConfigCache } from "@/lib/agent-config-cache";
import { INSTAGRAM_GRAPH_VERSION, subscribeInstagramWebhooks } from "@/lib/instagram-official";

export const dynamic = 'force-dynamic';

/**
 * Cliente comum pode registrar/ver webhook SE for dono da instância.
 * Admin não-impersonando pode tudo (precisa pra setup inicial e suporte).
 *
 * Retorna { ok: true, clientId, isAdmin, instance } OU NextResponse de erro.
 */
async function resolveTenantDefaultInstance(clientId: string, isAdmin: boolean): Promise<string> {
  const { data: conns } = await supabase
    .from("channel_connections")
    .select("instance_name, status")
    .eq("client_id", clientId)
    .order("created_at", { ascending: false })
    .limit(20);
  const rows = (conns || []) as Array<{ instance_name?: string | null; status?: string | null }>;
  const openConn = rows.find((r) => r.instance_name && ["open", "connected", "CONNECTED"].includes(String(r.status || "")));
  if (openConn?.instance_name) return openConn.instance_name;
  const firstConn = rows.find((r) => r.instance_name);
  if (firstConn?.instance_name) return firstConn.instance_name;
  if (!isAdmin) return "";
  return evolution.getActiveInstance().catch(() => "");
}

async function requireInstanceAccess(req: NextRequest, requestedInstance?: string) {
  const ctx = await requireClientId(req);
  if (!ctx.ok) return ctx.response;
  const isRealAdmin = Boolean(ctx.isAdmin) && !ctx.impersonating;
  const instanceName = requestedInstance?.trim() || (await resolveTenantDefaultInstance(ctx.clientId, isRealAdmin));
  if (!instanceName) {
    return NextResponse.json(
      { success: false, error: "Sem instância vinculada a este tenant. Informe instance/instanceName ou conecte uma instância." },
      { status: 400 },
    );
  }
  // Admin não-impersonando: bypass — ele administra qualquer instância.
  if (isRealAdmin) {
    return { ok: true as const, clientId: ctx.clientId, isAdmin: true, instance: instanceName };
  }
  // Cliente comum (ou admin impersonando): exige vínculo explícito com este tenant (sem adoção cega).
  const { data: conn } = await supabase
    .from("channel_connections")
    .select("client_id")
    .eq("instance_name", instanceName)
    .maybeSingle();
  if (!conn?.client_id) {
    return NextResponse.json({ success: false, error: "Instância não encontrada ou sem vínculo de cliente" }, { status: 403 });
  }
  if (conn.client_id !== ctx.clientId) {
    return NextResponse.json({ success: false, error: "Instância não pertence a este cliente" }, { status: 403 });
  }
  return { ok: true as const, clientId: ctx.clientId, isAdmin: false, instance: instanceName };
}

/**
 * GET - Lista o webhook configurado na instância
 * POST - Registra/atualiza o webhook na Evolution API
 */

export async function GET(req: NextRequest) {
  const requestedInstance = req.nextUrl.searchParams.get("instance") || undefined;
  const access = await requireInstanceAccess(req, requestedInstance);
  if (!("clientId" in access)) return access;
  const instanceName = access.instance;
  try {
    // Trap #28: conexões Instagram não consultam Evolution API.
    const { data: connInfo } = await supabase
      .from("channel_connections")
      .select("provider")
      .eq("instance_name", instanceName)
      .maybeSingle();
    if (connInfo?.provider === "instagram_official") {
      return NextResponse.json({
        success: true,
        provider: "instagram_official",
        webhook: { url: "/api/webhooks/instagram" },
      });
    }
    if (connInfo?.provider === "instagram_browser") {
      return NextResponse.json({
        success: true,
        provider: "instagram_browser",
        webhook: null,
        ignored: true,
      });
    }
    if (connInfo?.provider === "evolution_go") {
      return NextResponse.json({
        success: true,
        provider: "evolution_go",
        webhook: { url: "/api/webhooks/evolution-go" },
        skippedV2: true,
      });
    }

    // Usa getEvolutionConfig() que lê do banco (app_settings) com fallback pro .env
    // Isso garante que funcione quando a Evolution foi configurada pela UI (sem rebuild).
    const { getEvolutionConfig } = await import("@/lib/evolution");
    const cfg = await getEvolutionConfig(true);
    const EVO_URL = cfg.url;
    const EVO_KEY = cfg.apiKey;

    if (!EVO_URL || EVO_URL.includes("url_aqui")) {
      return NextResponse.json({ success: false, error: "Evolution API URL não configurada. Configure em Configurações → Evolution API ou no .env.local" });
    }

    const base = EVO_URL.endsWith("/") ? EVO_URL.slice(0, -1) : EVO_URL;
    const res = await fetch(`${base}/webhook/find/${instanceName}`, {
      headers: { apikey: EVO_KEY || "" },
      signal: AbortSignal.timeout(15_000),
    });

    const data = await res.json();
    return NextResponse.json({ success: true, webhook: data });
  } catch (err: unknown) {
    console.error(">>> ERRO AO CONSULTAR WEBHOOK:", err instanceof Error ? err.message : err);
    return NextResponse.json({ success: false, error: "Erro ao consultar webhook" }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  try {
    const { instanceName, appUrl, agentId } = await req.json();

    const requestedInstance = typeof instanceName === "string" ? instanceName : undefined;
    const access = await requireInstanceAccess(req, requestedInstance);
    if (!("clientId" in access)) return access;
    const instance = access.instance;

    // Prioridade para buscar URL pública (ao clicar "Sincronizar Agora"):
    //   1. appUrl enviado pelo front-end (geralmente window.location.origin → o
    //      domínio que o usuário está acessando AGORA, é o mais correto)
    //   2. Banco de dados (app_settings.public_url)
    //   3. .env.local (NEXT_PUBLIC_APP_URL)
    // O front-end sempre manda window.location.origin se não tiver appUrl, então
    // dar prioridade pro frontend garante que o webhook fica com a URL atual da
    // tela — exatamente o que o user espera ao clicar "Sincronizar".
    let url: string = "";

    if (appUrl && !appUrl.includes("localhost")) {
      url = appUrl;
    }

    if (!url) {
      try {
        const { data: setting } = await supabase
          .from("app_settings")
          .select("value")
          .eq("key", "public_url")
          .single();
        if (setting?.value && !setting.value.includes("localhost")) {
          url = setting.value;
        }
      } catch {}
    }

    if (!url) {
      const envAppUrl = process.env.NEXT_PUBLIC_APP_URL;
      if (envAppUrl && !envAppUrl.includes("localhost")) {
        url = envAppUrl;
      }
    }

    // Último recurso
    if (!url) {
      return NextResponse.json({
        success: false,
        error: "Nenhuma URL pública configurada. Configure NEXT_PUBLIC_APP_URL no .env (ex: https://seu-dominio.easypanel.host) ou salve uma URL pública em Configurações."
      }, { status: 400 });
    }

    // Normaliza a URL (Remove barra final se existir)
    const baseUrl = url.endsWith("/") ? url.slice(0, -1) : url;

    // SSRF guard: sempre bloqueia hosts privados/loopback/metadata, e em produção exige HTTPS pública.
    const [{ assertPublicHttpUrl }, { isUrlSafeForProd }] = await Promise.all([
      import("@/lib/safe-url"),
      import("@/lib/url-guard"),
    ]);
    const ssrfCheck = assertPublicHttpUrl(baseUrl);
    if (!ssrfCheck.ok || !isUrlSafeForProd(baseUrl)) {
      return NextResponse.json(
        { success: false, error: ssrfCheck.ok ? "URL pública deve ser HTTPS válida e não apontar pra rede privada." : ssrfCheck.reason },
        { status: 400 }
      );
    }

    // Valida agentId com ownership antes de gravar options ou construir query string
    let parsedAgentId: number | null = null;
    if (agentId !== undefined && agentId !== null && String(agentId).trim() !== "") {
      const candidateId = Number(agentId);
      if (!Number.isInteger(candidateId) || candidateId <= 0) {
        return NextResponse.json({ success: false, error: "agentId inválido" }, { status: 400 });
      }
      let agentQuery = supabase
        .from("agent_settings")
        .select("id, client_id, options")
        .eq("id", candidateId);
      if (!access.isAdmin) {
        agentQuery = agentQuery.eq("client_id", access.clientId);
      }
      const { data: ownedAgent } = await agentQuery.maybeSingle();
      if (!ownedAgent) {
        return NextResponse.json({ success: false, error: "Agente não encontrado neste tenant" }, { status: 403 });
      }
      parsedAgentId = candidateId;

      try {
        const newOptions = { ...((ownedAgent.options as Record<string, unknown> | null) || {}), app_url: baseUrl };
        let updQuery = supabase.from("agent_settings").update({ options: newOptions }).eq("id", parsedAgentId);
        if (!access.isAdmin) updQuery = updQuery.eq("client_id", access.clientId);
        await updQuery;
        invalidateAgentConfigCache(parsedAgentId);
      } catch (e) {
        console.warn("[register] não consegui persistir agent_settings.options.app_url:", (e as Error).message);
      }
    }

    // app_settings.public_url é configuração global — apenas admin deve sobrescrever.
    if (access.isAdmin) {
      try {
        await supabase.from("app_settings").upsert(
          { key: "public_url", value: baseUrl, updated_at: new Date().toISOString() },
          { onConflict: "key" }
        );
      } catch (e) {
        console.warn("[register] não consegui persistir app_settings.public_url:", (e as Error).message);
      }
    }

    // Identifica o provider escopando sempre por tenant quando não-admin.
    let chQuery = supabase
      .from("channel_connections")
      .select("client_id, provider, provider_config")
      .eq("instance_name", instance);
    if (!access.isAdmin) {
      chQuery = chQuery.eq("client_id", access.clientId);
    }
    const { data: chRow } = await chQuery.maybeSingle();

    const provider = chRow?.provider || "evolution";

    if (provider === "whatsapp_cloud") {
      const cfg = chRow?.provider_config || {};
      const webhookUrl = `${baseUrl}/api/webhooks/whatsapp-cloud`;

      if (!cfg.access_token) {
        return NextResponse.json({
          success: false,
          error: "Conexão Cloud sem access_token. Configure em /whatsapp.",
        }, { status: 400 });
      }

      // Tenta assinar o WABA no App Meta (necessário pra eventos chegarem)
      let subscribed = false;
      let subDetail = "";
      if (cfg.business_account_id) {
        const safeGraphVersion = /^v\d+\.\d+$/.test(String(cfg.graph_version || "")) ? String(cfg.graph_version) : "v21.0";
        const safeWabaId = encodeURIComponent(String(cfg.business_account_id).trim());
        try {
          await axios.post(
            `https://graph.facebook.com/${safeGraphVersion}/${safeWabaId}/subscribed_apps`,
            {},
            { headers: { Authorization: `Bearer ${cfg.access_token}` }, timeout: 15000 }
          );
          subscribed = true;
        } catch (e: any) {
          subDetail = e?.response?.data?.error?.message || e.message;
        }
      } else {
        subDetail = "Forneça business_account_id pra eu assinar o WABA automático.";
      }

      return NextResponse.json({
        success: true,
        provider: "whatsapp_cloud",
        webhookUrl,
        appUrl: baseUrl,
        subscribed,
        message: `Cole no Meta App: Callback URL=${webhookUrl} + Verify Token (configurado em /whatsapp). ${subscribed ? "WABA assinado no app." : `WABA: ${subDetail}`}`,
      });
    }

    // Trap #28: branch explícito para Instagram Oficial (assina Meta Graph + devolve /api/webhooks/instagram)
    // e ignora instagram_browser SEM JAMAIS sobrescrever provider para "evolution"!
    if (provider === "instagram_official") {
      const cfg = (chRow?.provider_config || {}) as Record<string, unknown>;
      const webhookUrl = `${baseUrl}/api/webhooks/instagram`;
      const accessToken = typeof cfg.access_token === "string" ? cfg.access_token.trim() : "";
      const graphVersion =
        typeof cfg.graph_version === "string" && /^v\d+\.\d+$/.test(cfg.graph_version.trim())
          ? cfg.graph_version.trim()
          : INSTAGRAM_GRAPH_VERSION;

      let subscribed = false;
      let subDetail = "";
      if (accessToken) {
        const subRes = await subscribeInstagramWebhooks({ accessToken, graphVersion });
        subscribed = subRes.ok;
        if (!subRes.ok) subDetail = subRes.error || "Falha ao assinar eventos no Meta Graph.";
      } else {
        subDetail = "Conecte via OAuth ou informe o access_token em /whatsapp?tab=instagram para assinar automaticamente.";
      }

      return NextResponse.json({
        success: true,
        provider: "instagram_official",
        webhookUrl,
        appUrl: baseUrl,
        subscribed,
        message: `Cole no Meta App (Instagram Webhooks): Callback URL=${webhookUrl} + Verify Token configurado em /whatsapp?tab=instagram. ${subscribed ? "Eventos assinados com sucesso." : subDetail}`,
      });
    }

    if (provider === "instagram_browser") {
      return NextResponse.json({
        success: true,
        provider: "instagram_browser",
        ignored: true,
        appUrl: baseUrl,
        message: "Conexões instagram_browser operam somente para 1ª DM fria e não utilizam webhook HTTP.",
      });
    }

    const isEvolutionGo = provider === "evolution_go";
    // Evolution — URL limpa sem ?agentId= fixo quando channel_connections.agent_id gerencia o vínculo
    const webhookUrl = isEvolutionGo
      ? `${baseUrl}/api/webhooks/evolution-go`
      : `${baseUrl}/api/webhooks/whatsapp`;

    // Gera secret per-instância (32 bytes hex) e salva em provider_config.
    // Quando a Evolution v2 receber esse webhook config, vai mandar o header
    // X-Webhook-Secret em todo evento. Nosso /api/webhooks/whatsapp valida.
    // Idempotente: se já tem secret, reusa.
    const { randomBytes } = await import("node:crypto");
    let webhookSecret: string | null = null;
    try {
      const { data: existing } = await supabase
        .from("channel_connections")
        .select("client_id, provider, agent_id, provider_config")
        .eq("instance_name", instance)
        .maybeSingle();
      if (!access.isAdmin && (!existing?.client_id || existing.client_id !== access.clientId)) {
        return NextResponse.json({ success: false, error: "Instância não pertence a este cliente" }, { status: 403 });
      }
      let channelConnectionMutated = false;
      if (parsedAgentId && existing && !existing.agent_id) {
        let linkQuery = supabase
          .from("channel_connections")
          .update({ agent_id: parsedAgentId })
          .eq("instance_name", instance);
        if (!access.isAdmin) linkQuery = linkQuery.eq("client_id", access.clientId);
        await linkQuery;
        channelConnectionMutated = true;
      }
      webhookSecret = ((existing?.provider_config as Record<string, unknown> | null)?.webhook_secret as string) || null;
      if (!webhookSecret) {
        webhookSecret = randomBytes(32).toString("hex");
        const newConfig = { ...((existing?.provider_config as Record<string, unknown> | null) || {}), webhook_secret: webhookSecret };
        if (existing) {
          let updQuery = supabase
            .from("channel_connections")
            .update({ provider_config: newConfig })
            .eq("instance_name", instance);
          if (!access.isAdmin) updQuery = updQuery.eq("client_id", access.clientId);
          await updQuery;
          channelConnectionMutated = true;
        } else if (access.isAdmin) {
          await supabase
            .from("channel_connections")
            .insert({
              instance_name: instance,
              client_id: access.clientId,
              provider: isEvolutionGo ? "evolution_go" : "evolution",
              provider_config: newConfig,
            });
          channelConnectionMutated = true;
        }
      }
      if (channelConnectionMutated) {
        try {
          const chMod = await import("@/lib/channel");
          chMod.invalidateChannelCache?.(instance);
        } catch { /* opcional */ }
      }
    } catch (e) {
      console.warn("[register] não consegui persistir webhook_secret:", (e as Error).message);
      return NextResponse.json(
        { success: false, error: "Não foi possível gerar/persistir webhook_secret com segurança." },
        { status: 500 },
      );
    }

    if (!webhookSecret) {
      return NextResponse.json(
        { success: false, error: "webhook_secret ausente para registro de webhook." },
        { status: 500 },
      );
    }

    if (isEvolutionGo) {
      return NextResponse.json({
        success: true,
        provider: "evolution_go",
        webhookUrl,
        appUrl: baseUrl,
        secured: true,
        skippedV2: true,
        message: `Conexão Evolution GO utiliza ${webhookUrl} (webhook v2 ignorado).`,
      });
    }

    console.log(">>> REGISTRANDO WEBHOOK Evolution:", webhookUrl, "para instancia:", instance);
    const result = await evolution.setWebhook(webhookUrl, instance, webhookSecret);

    return NextResponse.json({
      success: true,
      provider: chRow?.provider || "evolution",
      webhook: result,
      webhookUrl,
      appUrl: baseUrl,
      secured: !!webhookSecret,
    });
  } catch (err: unknown) {
    console.error(">>> ERRO AO REGISTRAR WEBHOOK:", err);
    return NextResponse.json({ success: false, error: "Erro ao registrar webhook" }, { status: 500 });
  }
}
