import { NextRequest, NextResponse } from "next/server";
import { randomBytes } from "node:crypto";
import { evolution } from "@/lib/evolution";
import { requireClientId } from "@/lib/tenant";
import { assertTenantCanCreateInstance } from "@/lib/saas-limits";
import { supabaseAdmin } from "@/lib/supabase_admin";
import * as channel from "@/lib/channel";
import { WHATSAPP_PROVIDERS, isInstagramProvider } from "@/lib/providers/types";
import {
  getEvolutionSettingsForMode,
  getInstanceInboundMode,
  type EvolutionV2Settings,
} from "@/lib/personal-mode";
import { reconcileWarmupIdentityByPhone } from "@/lib/warmup/warmup-phone-memory";
import {
  ensureProxyForInstance,
  hasAvailablePoolProxies,
  recordInstanceProxyStrike,
  retireInstanceProxyAsUsed,
  type EnsureProxyResult,
} from "@/lib/proxy-pool";

export const dynamic = 'force-dynamic';

/**
 * Resolve qual provedor usar pra esta instância. Lê channel_connections.
 * - "evolution_go" → usa Evolution GO (Go/whatsmeow)
 * - outros        → usa Evolution API legada (default)
 */
async function resolveProvider(instanceName: string, clientId: string) {
  const { data } = await supabaseAdmin!
    .from("channel_connections")
    .select("provider")
    .eq("instance_name", instanceName)
    .eq("client_id", clientId)
    .maybeSingle();
  return (data?.provider === "evolution_go") ? "evolution_go" : "evolution";
}

// Normaliza resposta de /instance/fetchInstances (v2 retorna array com objeto { instance: {...} })
function normalizeFetchInstances(raw: any) {
  const list = Array.isArray(raw) ? raw : (raw?.instances || []);

  return list
    .map((item: any) => {
      const inst = item.instance || item;
      const name = inst.instanceName || inst.name || inst.instance_name;
      if (!name) return null; // Ignora se não tiver nome nenhum

      let status = (inst.status || inst.state || inst.connectionStatus || "unknown").toLowerCase();
      if (status === "connected") status = "open";
      if (status === "disconnected") status = "close";

      const profile = inst.profileName || inst.instanceName || name;

      return {
        instanceName: name,
        status: status,
        owner: inst.owner || inst.number || null,
        // Exibe "Nome Real (ID Técnico)" para não confundir o usuário
        profileName: profile && profile !== name ? `${profile} (${name})` : name,
      };
    })
    .filter((i: any) => i !== null);
}

type LocalChannelConnectionRow = {
  instance_name: string;
  provider?: string | null;
  provider_config?: Record<string, unknown> | null;
};

function buildLocalFallbackInstances(conns: LocalChannelConnectionRow[]) {
  return conns.map((c) => {
    const cfg = c.provider_config && typeof c.provider_config === "object" ? c.provider_config : {};
    const isCloud = c.provider === "whatsapp_cloud";
    const cloudOpen = Boolean(cfg.access_token && cfg.phone_number_id);
    const owner =
      (typeof cfg.owner_jid === "string" && cfg.owner_jid) ||
      (typeof cfg.owner_phone === "string" && cfg.owner_phone) ||
      null;
    return {
      instanceName: c.instance_name,
      status: isCloud ? (cloudOpen ? "open" : "close") : "unknown",
      owner,
      profileName: c.instance_name,
      provider: c.provider || "evolution",
    };
  });
}

async function fetchEvolutionInstancesOrFallback(
  myConns: LocalChannelConnectionRow[],
  myInstanceNames: Set<string>,
  onLoaded?: (filtered: ReturnType<typeof normalizeFetchInstances>) => void,
) {
  try {
    const rawInstances = await evolution.fetchInstances();
    const normalized = normalizeFetchInstances(rawInstances || []);
    const filtered = normalized.filter((i: { instanceName: string }) => myInstanceNames.has(i.instanceName));
    onLoaded?.(filtered);
    return { instances: filtered, evolutionOffline: false as const };
  } catch (err) {
    console.warn(
      "[WhatsApp/GET] Evolution API indisponível — retornando instâncias locais:",
      err instanceof Error ? err.message : err,
    );
    return {
      instances: buildLocalFallbackInstances(myConns),
      evolutionOffline: true as const,
    };
  }
}

export async function GET(req: NextRequest) {
  const session = await requireClientId(req);
  if (!session.ok) {
    return NextResponse.json({ success: false, error: "Não autorizado" }, { status: 401 });
  }
  if (!supabaseAdmin) {
    return NextResponse.json({ success: false, error: "DB indisponível" }, { status: 500 });
  }

  try {
    // 1) Pega SOMENTE instâncias WhatsApp que pertencem a este cliente no banco local (Trap #27: nunca misturar Instagram)
    const { data: rawMyConns } = await supabaseAdmin
      .from("channel_connections")
      .select("instance_name, provider, provider_config")
      .eq("client_id", session.clientId)
      .or(`provider.is.null,provider.in.(${WHATSAPP_PROVIDERS.join(",")})`);

    const myConns = (rawMyConns || []).filter((c) => !isInstagramProvider(c.provider)) as LocalChannelConnectionRow[];
    const myInstanceNames = new Set(myConns.map((c) => c.instance_name));

    const listAll = req.nextUrl.searchParams.get("instances");
    if (listAll === "true") {
      const result = await fetchEvolutionInstancesOrFallback(myConns, myInstanceNames, (filtered) => {
        // PERSISTE o owner (telefone real) em channel_connections.provider_config.
        // Crítico pra agrupamento por número FUNCIONAR mesmo quando Evolution
        // estiver offline depois. Sem isso, dropdown enche de instâncias órfãs.
        // Best-effort, não bloqueia a resposta.
        Promise.all(
          filtered
            .filter((i: any) => i.owner)
            .map(async (i: any) => {
              const phone = String(i.owner).replace(/\D/g, "");
              if (!phone) return;
              // Lê config atual, mescla owner_phone, faz upsert.
              const { data: cur } = await supabaseAdmin!
                .from("channel_connections")
                .select("provider_config")
                .eq("instance_name", i.instanceName)
                .eq("client_id", session.clientId)
                .maybeSingle();
              const merged = { ...(cur?.provider_config || {}), owner_phone: phone, owner_jid: i.owner };
              await supabaseAdmin!
                .from("channel_connections")
                .update({ provider_config: merged })
                .eq("instance_name", i.instanceName)
                .eq("client_id", session.clientId);

              // Migra qualquer histórico órfão associado a esse telefone de volta para esta instância ativa.
              // Isso garante que reconectar o mesmo número (mesmo com nome de instância diferente) resgate o histórico.
              const phoneInstanceName = `phone:${phone}`;
              await Promise.all([
                supabaseAdmin!
                  .from("chats_dashboard")
                  .update({ instance_name: i.instanceName })
                  .eq("instance_name", phoneInstanceName)
                  .eq("client_id", session.clientId),
                supabaseAdmin!
                  .from("sessions")
                  .update({ instance_name: i.instanceName })
                  .eq("instance_name", phoneInstanceName)
                  .eq("client_id", session.clientId),
                supabaseAdmin!
                  .from("messages")
                  .update({ instance_name: i.instanceName })
                  .eq("instance_name", phoneInstanceName)
                  .eq("client_id", session.clientId),
                reconcileWarmupIdentityByPhone({
                  clientId: session.clientId,
                  instanceName: i.instanceName,
                  phone,
                }).catch(() => { }),
              ]);
            })
        ).catch(() => { });
      });

      return NextResponse.json({
        success: true,
        instances: result.instances,
        ...(result.evolutionOffline ? { evolutionOffline: true } : {}),
      });
    }

    const instanceName = req.nextUrl.searchParams.get("instance");
    if (!instanceName) {
      // Se TODAS as instâncias são evolution_go, busca do GO. Se mistas, busca de ambos.
      const allConnsData = (myConns || []) as any[];
      const hasGoOnly = allConnsData.length > 0 && allConnsData.every((c: any) => c.provider === "evolution_go");
      if (hasGoOnly) {
        // Busca instâncias do Evolution GO.
        const { data: goCfg } = await supabaseAdmin.from("app_settings").select("key,value").in("key", ["evolution_go_url", "evolution_go_key"]);
        const cfgMap: Record<string, string> = {};
        (goCfg || []).forEach((r: any) => cfgMap[r.key] = r.value);
        const goUrl = cfgMap.evolution_go_url?.replace(/\/+$/, "") || "";
        const goKey = cfgMap.evolution_go_key || "";
        if (goUrl) {
          try {
            const goRes = await fetch(`${goUrl}/instance/all`, {
              headers: { "Content-Type": "application/json", apikey: goKey, token: goKey },
              signal: AbortSignal.timeout(10000),
            });
            const goJson = await goRes.json().catch(() => ({}));
            const goList = (goJson?.data || []).map((i: any) => ({
              instanceName: i.name || "",
              status: i.connected ? "open" : "close",
              owner: i.jid || null,
              profileName: i.name || "",
            })).filter((i: any) => i.instanceName && myInstanceNames.has(i.instanceName));
            return NextResponse.json({ success: true, instances: goList });
          } catch (goErr) {
            console.warn(
              "[WhatsApp/GET] Evolution GO indisponível — retornando instâncias locais:",
              goErr instanceof Error ? goErr.message : goErr,
            );
            return NextResponse.json({
              success: true,
              instances: buildLocalFallbackInstances(myConns),
              evolutionOffline: true,
            });
          }
        }
      }
      // Fallback: busca do Evolution API legado (degrada graciosamente se Evolution estiver offline/não configurada).
      const result = await fetchEvolutionInstancesOrFallback(myConns, myInstanceNames);
      return NextResponse.json({
        success: true,
        instances: result.instances,
        ...(result.evolutionOffline ? { evolutionOffline: true } : {}),
      });
    }

    // Verifica se a instância solicitada pertence ao cliente
    if (!myInstanceNames.has(instanceName)) {
      return NextResponse.json({ success: false, error: "Instância não pertence a esta conta" }, { status: 403 });
    }

    // Status individual — Cloud não tem QR/estado; reportamos "open" se token+phone_number_id existem.
    const { data: ch } = await supabaseAdmin
      .from("channel_connections")
      .select("provider, provider_config")
      .eq("instance_name", instanceName)
      .maybeSingle();

    if (ch?.provider === "whatsapp_cloud") {
      const cfg = ch.provider_config || {};
      const ok = !!(cfg.access_token && cfg.phone_number_id);
      return NextResponse.json({
        success: true,
        state: ok ? "open" : "close",
        provider: "whatsapp_cloud",
        data: { phone_number_id: cfg.phone_number_id || null, business_account_id: cfg.business_account_id || null },
      });
    }

    const statusData = await channel.getStatus(instanceName);

    // Fallback de auto-vínculo: se a instância está "open" mas o webhook
    // connection.update foi perdido (ex: webhook ainda não estava registrado
    // quando o QR foi escaneado), garante aqui que ela tenha um agente de IA
    // vinculado. Idempotente — não mexe se já estiver ok. Não bloqueia a resposta.
    if (statusData.state === "open") {
      import("@/lib/auto-link-agent")
        .then(({ autoLinkAgentOnConnect }) => autoLinkAgentOnConnect(instanceName))
        .catch(() => { });

      const statusOwner =
        (statusData.data as { owner?: string; instance?: { owner?: string } } | undefined)?.owner ||
        (statusData.data as { owner?: string; instance?: { owner?: string } } | undefined)?.instance?.owner ||
        (ch?.provider_config as { owner_phone?: string } | null)?.owner_phone ||
        null;
      const phone = statusOwner ? String(statusOwner).replace(/\D/g, "") : "";
      if (phone) {
        reconcileWarmupIdentityByPhone({
          clientId: session.clientId,
          instanceName,
          phone,
        }).catch(() => { });
      }
    }

    return NextResponse.json({ success: true, state: statusData.state, data: statusData.data });
  } catch (err) {
    console.error("[WhatsApp/GET] Erro:", err instanceof Error ? err.message : err);
    return NextResponse.json({ success: false, error: "Erro ao consultar instâncias WhatsApp" }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  const session = await requireClientId(req);
  if (!session.ok) {
    return NextResponse.json({ success: false, error: "Não autorizado" }, { status: 401 });
  }
  if (!supabaseAdmin) {
    return NextResponse.json({ success: false, error: "DB indisponível" }, { status: 500 });
  }

  try {
    const body = await req.json();
    const action = typeof body?.action === "string" ? body.action.trim() : "";
    const instanceName = typeof body?.instanceName === "string" ? body.instanceName.trim() : "";

    if (!instanceName) {
      return NextResponse.json({ success: false, error: "instanceName obrigatório" }, { status: 400 });
    }

    // 1) Verifica propriedade ANTES de chamar qualquer provedor (incluindo "connect")
    const { data: existingConn } = await supabaseAdmin
      .from("channel_connections")
      .select("id, client_id, provider, provider_config")
      .eq("instance_name", instanceName)
      .maybeSingle();

    if (action !== "connect") {
      if (!existingConn || existingConn.client_id !== session.clientId) {
        return NextResponse.json({ success: false, error: "Instância não pertence a esta conta" }, { status: 403 });
      }
    } else if (existingConn && existingConn.client_id !== session.clientId) {
      return NextResponse.json({ success: false, error: "Este nome de instância já está em uso por outra conta." }, { status: 403 });
    }

    if (existingConn && isInstagramProvider(existingConn.provider)) {
      return NextResponse.json(
        { success: false, error: "Esta conexão pertence ao canal Instagram. Gerencie em /api/instagram/connections." },
        { status: 400 },
      );
    }

    const providerType = existingConn?.provider === "evolution_go"
      ? "evolution_go"
      : await resolveProvider(instanceName, session.clientId);

    switch (action) {
      case "connect": {
        if (!/^[a-zA-Z0-9._:-]{2,80}$/.test(instanceName)) {
          return NextResponse.json(
            { success: false, error: "Nome de instância inválido (use 2-80 caracteres: letras, números, '-', '_' ou '.')." },
            { status: 400 },
          );
        }

        const existingCfg =
          existingConn && typeof (existingConn as { provider_config?: unknown }).provider_config === "object"
            ? ((existingConn as { provider_config?: Record<string, unknown> }).provider_config || {})
            : {};
        const hasExplicitAuto = typeof body?.autoProxy === "boolean";
        const canManageAutoProxy = Boolean(session.isAdmin) && !session.impersonating;
        if (hasExplicitAuto && body.autoProxy === true && !existingCfg.auto_proxy && !canManageAutoProxy) {
          return NextResponse.json(
            { success: false, error: "Apenas administradores podem ativar proxy automático." },
            { status: 403 },
          );
        }
        // Para tenants Admin em instância inédita: se o pool tiver proxies disponíveis e `autoProxy`
        // não foi explicitamente desativado, nasce com proxy dedicado ANTES do 1º QR Code.
        const defaultAdminAutoProxy =
          !hasExplicitAuto &&
          !existingConn &&
          canManageAutoProxy &&
          (await hasAvailablePoolProxies().catch(() => false));
        const autoProxyOpt = hasExplicitAuto && canManageAutoProxy
          ? Boolean(body.autoProxy)
          : defaultAdminAutoProxy
            ? true
            : Boolean(existingCfg.auto_proxy);
        const existingWebhookSecret =
          typeof existingCfg.webhook_secret === "string" && existingCfg.webhook_secret.trim()
            ? existingCfg.webhook_secret.trim()
            : null;
        const effectiveWebhookSecret = existingWebhookSecret || randomBytes(32).toString("hex");
        let proxyEnsureResult: EnsureProxyResult | null = null;

        if (!existingConn) {
          const instDenied = await assertTenantCanCreateInstance(session.clientId, session.isAdmin);
          if (instDenied) return instDenied;
          await supabaseAdmin.from("channel_connections").insert({
            instance_name: instanceName,
            client_id: session.clientId,
            provider: "evolution",
            status: "connecting",
            provider_config: {
              ...(autoProxyOpt ? { auto_proxy: true } : {}),
              webhook_secret: effectiveWebhookSecret,
            },
          });
          channel.invalidateChannelCache(instanceName);
        } else if (!existingWebhookSecret || (hasExplicitAuto && body.autoProxy !== existingCfg.auto_proxy)) {
          await supabaseAdmin
            .from("channel_connections")
            .update({
              provider_config: {
                ...existingCfg,
                ...(hasExplicitAuto ? { auto_proxy: autoProxyOpt } : {}),
                webhook_secret: effectiveWebhookSecret,
              },
            })
            .eq("instance_name", instanceName)
            .eq("client_id", session.clientId);
          channel.invalidateChannelCache(instanceName);
        }

        // Já conectado? Não regera QR — devolve o estado pra UI mostrar "online".
        const pre = await channel.getStatus(instanceName);
        if (pre.state === "open") {
          if (autoProxyOpt && existingCfg.proxy_mode !== "pool_assigned") {
            proxyEnsureResult = await ensureProxyForInstance({
              instanceName,
              clientId: session.clientId,
              reason: "connect",
              providerHint: providerType,
            }).catch(() => null);
          }
          const preOwner =
            (pre.data as { owner?: string; instance?: { owner?: string } } | undefined)?.owner ||
            (pre.data as { owner?: string; instance?: { owner?: string } } | undefined)?.instance?.owner ||
            null;
          const phone = preOwner ? String(preOwner).replace(/\D/g, "") : "";
          if (phone) {
            reconcileWarmupIdentityByPhone({
              clientId: session.clientId,
              instanceName,
              phone,
            }).catch(() => { });
          }
          return NextResponse.json({ success: true, qrCode: null, pairingCode: null, state: "open", data: pre.data });
        }

        let publicUrl: string | undefined;
        try {
          const { data } = await supabaseAdmin
            .from("app_settings")
            .select("value")
            .eq("key", "public_url")
            .maybeSingle();
          if (data?.value && !data.value.includes("localhost")) publicUrl = data.value;
        } catch { }

        console.log(`[WhatsApp/Connect] Solicitando conexão para: ${instanceName} (provider: ${providerType})`);
        const inboundMode = await getInstanceInboundMode(instanceName, session.clientId);

        let qrCode: string | null = null;
        let pairingCode: string | null = null;

        if (providerType === "evolution_go") {
          // Evolution GO: cria instância com evo_go_token exclusivo + conecta + busca QR (sem fallback para v2).
          const { getEvolutionGoServerConfig } = await import("@/lib/providers/evolution-go");
          const srv = await getEvolutionGoServerConfig();
          if (!srv) {
            return NextResponse.json({ success: false, error: "Evolution GO não configurado" }, { status: 500 });
          }
          const goUrl = srv.url;
          const goKey = srv.key;
          const goHeaders: Record<string, string> = { "Content-Type": "application/json", apikey: goKey, token: goKey };

          const existingGoToken =
            typeof existingCfg.evo_go_token === "string" && existingCfg.evo_go_token.trim()
              ? existingCfg.evo_go_token.trim()
              : "";
          let instanceToken =
            existingGoToken && existingGoToken !== goKey ? existingGoToken : randomBytes(24).toString("hex");

          try {
            const createRes = await fetch(`${goUrl}/instance/create`, {
              method: "POST",
              headers: goHeaders,
              body: JSON.stringify({ name: instanceName, token: instanceToken }),
              signal: AbortSignal.timeout(15000),
            });
            const createJson = await createRes.json().catch(() => ({}));
            const createdTok = createJson?.data?.token || createJson?.token;
            if (typeof createdTok === "string" && createdTok.trim() && createdTok.trim() !== goKey) {
              instanceToken = createdTok.trim();
            }
          } catch { }

          let matchedGoId: string | null = null;
          try {
            const allRes = await fetch(`${goUrl}/instance/all`, {
              headers: goHeaders,
              signal: AbortSignal.timeout(10_000),
            });
            const allJson = await allRes.json().catch(() => ({}));
            const list = allJson?.data || [];
            const match = (list as Array<{ id?: string; name?: string; token?: string }>).find(
              (x) => x.name === instanceName,
            );
            if (match?.id) matchedGoId = String(match.id);
            if (typeof match?.token === "string" && match.token.trim() && match.token.trim() !== goKey) {
              instanceToken = match.token.trim();
            }
          } catch { }

          if (instanceToken !== existingGoToken) {
            await supabaseAdmin
              .from("channel_connections")
              .update({
                provider_config: {
                  ...existingCfg,
                  webhook_secret: effectiveWebhookSecret,
                  evo_go_token: instanceToken,
                },
              })
              .eq("instance_name", instanceName)
              .eq("client_id", session.clientId);
            channel.invalidateChannelCache(instanceName);
          }

          const instGoHeaders: Record<string, string> = {
            "Content-Type": "application/json",
            apikey: goKey,
            token: instanceToken,
          };

          if (autoProxyOpt) {
            proxyEnsureResult = await ensureProxyForInstance({
              instanceName,
              clientId: session.clientId,
              reason: "connect",
              providerHint: "evolution_go",
            }).catch(() => null);
          }

          await fetch(`${goUrl}/instance/connect`, {
            method: "POST",
            headers: instGoHeaders,
            body: JSON.stringify({ instance: instanceName }),
            signal: AbortSignal.timeout(30000),
          });

          for (let i = 0; i < 5; i++) {
            await new Promise(r => setTimeout(r, 2000));
            const qrRes = await fetch(`${goUrl}/instance/qr`, { headers: instGoHeaders, signal: AbortSignal.timeout(10000) });
            const qrJson = await qrRes.json().catch(() => ({}));
            const qrData = qrJson?.data || {};
            const qr = qrData.qrcode || qrData.qr;
            if (qr && qr !== "") {
              qrCode = qr.startsWith("data:") ? qr : `data:image/png;base64,${qr}`;
              break;
            }
          }

          try {
            if (matchedGoId) {
              const goSettings = getEvolutionSettingsForMode(inboundMode, "evolution_go");
              await fetch(`${goUrl}/instance/${matchedGoId}/advanced-settings`, {
                method: "PUT",
                headers: instGoHeaders,
                body: JSON.stringify(goSettings),
                signal: AbortSignal.timeout(10_000),
              });
            }
          } catch { }
        } else if (!qrCode && !pairingCode) {
          const applyPreservedWebhook = async () => {
            if (
              effectiveWebhookSecret &&
              publicUrl &&
              typeof (evolution as { setWebhook?: unknown }).setWebhook === "function"
            ) {
              const baseUrl = publicUrl.endsWith("/") ? publicUrl.slice(0, -1) : publicUrl;
              await evolution
                .setWebhook(`${baseUrl}/api/webhooks/whatsapp`, instanceName, effectiveWebhookSecret)
                .catch(() => null);
            }
          };

          const beforeConnectHook =
            autoProxyOpt || (effectiveWebhookSecret && publicUrl)
              ? async () => {
                  if (autoProxyOpt) {
                    proxyEnsureResult = await ensureProxyForInstance({
                      instanceName,
                      clientId: session.clientId,
                      reason: "connect",
                      providerHint: "evolution",
                    }).catch(() => null);
                  }
                  await applyPreservedWebhook();
                }
              : undefined;

          // Sempre usa effectiveWebhookSecret para que ensureInstanceConfigured nunca sobrescreva
          // o webhook sem header X-Webhook-Secret (evita 401 no handler).
          const safePublicUrlForEnsure = effectiveWebhookSecret ? undefined : publicUrl;

          try {
            const res = await evolution.ensureInstanceConfigured(
              instanceName,
              safePublicUrlForEnsure,
              beforeConnectHook,
            );
            if (inboundMode === "personal_leads_only") {
              await evolution
                .setSettings(
                  instanceName,
                  getEvolutionSettingsForMode("personal_leads_only", "evolution") as EvolutionV2Settings,
                )
                .catch(() => null);
            }
            qrCode = res.qrcode?.base64 || res.base64 || res.qrcode?.code || res.code || null;
            pairingCode = res.qrcode?.pairingCode || res.pairingCode || null;
          } catch (err: unknown) {
            if (autoProxyOpt) {
              // Fail-open se o proxy atribuído travou o handshake: move pra lista negra e tenta próximo/VPS
              await recordInstanceProxyStrike({
                instanceName,
                clientId: session.clientId,
                errorMessage: err instanceof Error ? err.message : "Erro connect com proxy",
              }).catch(() => null);
              try {
                const retryRes = await evolution.ensureInstanceConfigured(
                  instanceName,
                  safePublicUrlForEnsure,
                  effectiveWebhookSecret && publicUrl ? applyPreservedWebhook : undefined,
                );
                if (inboundMode === "personal_leads_only") {
                  await evolution
                    .setSettings(
                      instanceName,
                      getEvolutionSettingsForMode("personal_leads_only", "evolution") as EvolutionV2Settings,
                    )
                    .catch(() => null);
                }
                qrCode = retryRes.qrcode?.base64 || retryRes.base64 || retryRes.qrcode?.code || retryRes.code || null;
                pairingCode = retryRes.qrcode?.pairingCode || retryRes.pairingCode || null;
              } catch (retryErr: unknown) {
                console.warn(
                  "[WhatsApp/Connect] Evolution API v2 fallback VPS falhou:",
                  retryErr instanceof Error ? retryErr.message : String(retryErr),
                );
              }
            } else {
              console.warn(
                "[WhatsApp/Connect] Evolution API v2 falhou:",
                err instanceof Error ? err.message : String(err),
              );
            }
          }
        }

        const proxyWarning = proxyEnsureResult?.geoWarning ?? proxyEnsureResult?.vpsWarning ?? null;
        return NextResponse.json({
          success: true,
          qrCode,
          pairingCode,
          autoProxy: autoProxyOpt,
          ...(proxyEnsureResult
            ? {
                proxyMode: proxyEnsureResult.mode,
                vpsSharedCount: proxyEnsureResult.vpsSharedCount ?? 0,
                ...(proxyWarning ? { proxyWarning } : {}),
              }
            : {}),
        });
      }

      case "logout": {
        const cfg = (existingConn?.provider_config || {}) as Record<string, unknown>;
        const explicitToken = typeof cfg.evo_go_token === "string" ? cfg.evo_go_token : undefined;
        if (providerType === "evolution_go") {
          const { disconnectEvolutionGoInstance } = await import("@/lib/providers/evolution-go");
          await disconnectEvolutionGoInstance(instanceName, explicitToken).catch(() => false);
        } else {
          await evolution.logout(instanceName).catch(() => { });
        }
        await supabaseAdmin
          .from("channel_connections")
          .update({ status: "close" })
          .eq("instance_name", instanceName)
          .eq("client_id", session.clientId);
        channel.invalidateChannelCache(instanceName);
        return NextResponse.json({ success: true });
      }

      case "restart": {
        const cfg = (existingConn?.provider_config || {}) as Record<string, unknown>;
        const explicitToken = typeof cfg.evo_go_token === "string" ? cfg.evo_go_token : undefined;
        if (providerType === "evolution_go") {
          const { restartEvolutionGoInstance } = await import("@/lib/providers/evolution-go");
          await restartEvolutionGoInstance(instanceName, explicitToken);
        } else {
          await evolution.restartInstance(instanceName);
        }
        channel.invalidateChannelCache(instanceName);
        return NextResponse.json({ success: true });
      }

      case "delete": {
        const cfg = (existingConn?.provider_config || {}) as Record<string, unknown>;
        const explicitToken = typeof cfg.evo_go_token === "string" ? cfg.evo_go_token : undefined;
        if (providerType === "evolution_go") {
          const { deleteEvolutionGoInstance } = await import("@/lib/providers/evolution-go");
          await deleteEvolutionGoInstance(instanceName, explicitToken).catch(() => false);
        } else {
          try { await evolution.logout(instanceName); } catch { /* ignore */ }
          await evolution.deleteInstance(instanceName).catch(() => { });
        }
        await retireInstanceProxyAsUsed(instanceName, session.clientId, providerType).catch(() => null);
        channel.invalidateChannelCache(instanceName);
        return NextResponse.json({ success: true });
      }

      case "status": {
        const status = await channel.getStatus(instanceName);
        return NextResponse.json({ success: true, state: status.state, data: status.data });
      }

      default:
        return NextResponse.json({ error: "Ação inválida" }, { status: 400 });
    }
  } catch (err) {
    console.error("[WhatsApp/POST] Erro:", err instanceof Error ? err.message : err);
    return NextResponse.json({ success: false, error: "Erro interno na operação WhatsApp" }, { status: 500 });
  }
}
