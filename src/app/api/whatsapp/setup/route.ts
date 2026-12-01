import { NextRequest, NextResponse } from "next/server";
import { evolution } from "@/lib/evolution";
import { requireClientId, clientIdFromInstance } from "@/lib/tenant";
import { supabaseAdmin } from "@/lib/supabase_admin";
import { isUrlSafeForProd } from "@/lib/url-guard";
import { randomBytes } from "node:crypto";

export async function POST(req: NextRequest) {
  try {
    const auth = await requireClientId(req);
    if (!auth.ok) return auth.response;

    const { instanceName, appUrl } = await req.json();

    if (!instanceName) {
      return NextResponse.json({ error: "Instance name is required" }, { status: 400 });
    }

    // Ownership: impede adoção cega de instância sem client_id ou pertencente a outro tenant.
    const owner = await clientIdFromInstance(instanceName);
    if (!auth.isAdmin) {
      if (!owner || owner !== auth.clientId) {
        return NextResponse.json({ error: "Instância não encontrada ou não pertence a este cliente" }, { status: 403 });
      }
    } else if (owner && owner !== auth.clientId) {
      return NextResponse.json({ error: "Instância não pertence a este cliente" }, { status: 403 });
    }

    // appUrl: prioridade body → app_settings.public_url → NEXT_PUBLIC_APP_URL → host header.
    let finalAppUrl: string | null = appUrl || null;
    if (!finalAppUrl && supabaseAdmin) {
      const { data } = await supabaseAdmin
        .from("app_settings")
        .select("value")
        .eq("key", "public_url")
        .maybeSingle();
      if (data?.value) finalAppUrl = String(data.value);
    }
    if (!finalAppUrl) finalAppUrl = process.env.NEXT_PUBLIC_APP_URL || null;
    if (!finalAppUrl) {
      const host = req.headers.get("host");
      const protocol = host?.includes("localhost") || host?.includes(".app") ? "https" : "http";
      finalAppUrl = `${protocol}://${host}`;
    }
    if (!finalAppUrl) {
      return NextResponse.json({ error: "Não foi possível determinar a APP_URL. Configure no .env.local" }, { status: 400 });
    }

    // Em produção, exige HTTPS pública válida sem IPs privados/loopback IPv4/IPv6 — defesa SSRF.
    if (!isUrlSafeForProd(finalAppUrl)) {
      return NextResponse.json(
        { error: "appUrl deve ser HTTPS pública (sem IPs privados nem localhost)" },
        { status: 400 }
      );
    }

    const webhookUrl = `${finalAppUrl.endsWith("/") ? finalAppUrl.slice(0, -1) : finalAppUrl}/api/webhooks/whatsapp`;

    // Gera/reaproveita webhook_secret per-instância e salva em provider_config.
    // Evolution v2 vai mandar X-Webhook-Secret em cada webhook → nosso handler valida.
    let webhookSecret: string | null = null;
    if (supabaseAdmin) {
      try {
        const { data: existing } = await supabaseAdmin
          .from("channel_connections")
          .select("client_id, provider, provider_config")
          .eq("instance_name", instanceName)
          .maybeSingle();
        if (!auth.isAdmin && (!existing?.client_id || existing.client_id !== auth.clientId)) {
          return NextResponse.json({ error: "Instância não encontrada ou sem vínculo de cliente" }, { status: 403 });
        }
        const cfg = (existing?.provider_config || {}) as Record<string, unknown>;
        webhookSecret = typeof cfg.webhook_secret === "string" ? cfg.webhook_secret : null;
        if (!webhookSecret) {
          webhookSecret = randomBytes(32).toString("hex");
          const newConfig = { ...cfg, webhook_secret: webhookSecret };
          if (existing) {
            let upd = supabaseAdmin
              .from("channel_connections")
              .update({ provider_config: newConfig })
              .eq("instance_name", instanceName);
            if (!auth.isAdmin) upd = upd.eq("client_id", auth.clientId);
            await upd;
            try {
              const chMod = await import("@/lib/channel");
              chMod.invalidateChannelCache?.(instanceName);
            } catch { /* opcional */ }
          } else if (auth.isAdmin) {
            await supabaseAdmin
              .from("channel_connections")
              .insert({
                instance_name: instanceName,
                provider: "evolution",
                provider_config: newConfig,
                client_id: auth.clientId,
              });
            try {
              const chMod = await import("@/lib/channel");
              chMod.invalidateChannelCache?.(instanceName);
            } catch { /* opcional */ }
          }
        }
      } catch (e) {
        console.warn(`[SETUP-WHATSAPP] não persistiu webhook_secret: ${(e as Error).message}`);
        webhookSecret = null;
      }
    }

    console.log(`[SETUP-WHATSAPP] Registrando Webhook para '${instanceName}' -> ${webhookUrl}`);

    const result = await evolution.setWebhook(webhookUrl, instanceName, webhookSecret);

    return NextResponse.json({
      success: true,
      webhookUrl,
      result,
      secured: !!webhookSecret,
    });
  } catch (err: unknown) {
    console.error("[SETUP-WHATSAPP] Erro:", err instanceof Error ? err.message : err);
    return NextResponse.json({ success: false, error: "Erro ao configurar webhook" }, { status: 500 });
  }
}
