/**
 * GET    /api/evolution-go/config    → devolve config atual (key mascarada).
 * PATCH  /api/evolution-go/config    → grava { url, apiKey } em app_settings.
 * POST   /api/evolution-go/config?test=1 → testa a conexão (GET /server/ok).
 *
 * Mesmo padrão da Evolution API legada (/api/evolution/config), mas pra
 * o Evolution GO. Salva em app_settings com chaves evolution_go_*.
 * O lib/providers/evolution-go.ts lê esses valores com cache de 30s.
 */

import { NextRequest, NextResponse } from "next/server";
import { randomBytes } from "node:crypto";
import { supabaseAdmin } from "@/lib/supabase_admin";
import { requireClientId } from "@/lib/tenant";
import { assertPublicHttpUrl } from "@/lib/safe-url";
import { isUrlSafeForProd } from "@/lib/url-guard";
import { invalidateChannelCache } from "@/lib/channel";
import { invalidateEvolutionGoCache } from "@/lib/providers/evolution-go";

export const dynamic = "force-dynamic";

async function requireAdmin(req: NextRequest): Promise<
  { ok: true; clientId: string } | { ok: false; response: NextResponse }
> {
  const ctx = await requireClientId(req);
  if (!ctx.ok) return { ok: false, response: ctx.response };
  if (!ctx.isAdmin || ctx.impersonating) {
    return {
      ok: false,
      response: NextResponse.json({ success: false, error: "Apenas admin." }, { status: 403 }),
    };
  }
  return { ok: true, clientId: ctx.clientId };
}

const KEYS = ["evolution_go_url", "evolution_go_key"] as const;

function maskKey(k?: string | null) {
  if (!k) return "";
  if (k.length <= 8) return "•".repeat(k.length);
  return k.slice(0, 4) + "…" + k.slice(-4);
}

async function readSettings() {
  const { data, error } = await supabaseAdmin
    .from("app_settings")
    .select("key,value")
    .in("key", KEYS as unknown as string[]);
  if (error) throw new Error(error.message);
  const map: Record<string, string> = {};
  for (const r of (data ?? [])) map[r.key] = r.value || "";
  return map;
}

async function writeSetting(key: string, value: string) {
  const { error } = await supabaseAdmin
    .from("app_settings")
    .upsert({ key, value, updated_at: new Date().toISOString() }, { onConflict: "key" });
  if (error) throw new Error(error.message);
}

/** GET — devolve config atual. */
export async function GET(req: NextRequest) {
  const admin = await requireAdmin(req);
  if (!admin.ok) return admin.response;
  try {
    const map = await readSettings();
    return NextResponse.json({
      success: true,
      url: map.evolution_go_url || "",
      apiKey: maskKey(map.evolution_go_key),
      hasKey: !!map.evolution_go_key,
      webhookUrl: `${req.nextUrl.origin}/api/webhooks/evolution-go`,
    });
  } catch (err: any) {
    return NextResponse.json({ success: false, error: err.message }, { status: 500 });
  }
}

/** PATCH — salva config. */
export async function PATCH(req: NextRequest) {
  const admin = await requireAdmin(req);
  if (!admin.ok) return admin.response;
  try {
    const body = await req.json();
    if (typeof body.url === "string") {
      const url = body.url.trim().replace(/\/+$/, "");
      if (url) {
        const ssrfCheck = assertPublicHttpUrl(url);
        if (!ssrfCheck.ok || !isUrlSafeForProd(url)) {
          return NextResponse.json(
            { success: false, error: ssrfCheck.ok ? "URL deve ser HTTPS pública válida." : ssrfCheck.reason },
            { status: 400 },
          );
        }
      }
      await writeSetting("evolution_go_url", url);
    }
    if (typeof body.apiKey === "string" && body.apiKey.trim()) {
      await writeSetting("evolution_go_key", body.apiKey.trim());
    }
    invalidateEvolutionGoCache();
    return NextResponse.json({ success: true });
  } catch (err: any) {
    return NextResponse.json({ success: false, error: err.message }, { status: 500 });
  }
}

/**
 * POST /api/evolution-go/config
 *
 * Actions:
 *   ?test=1       → testa a conexão (health check GET /server/ok).
 *   ?connect=1    → cria instância + conecta + devolve QR Code.
 *   ?status=1     → status da instância.
 *   (default)     → teste.
 */
export async function POST(req: NextRequest) {
  const admin = await requireAdmin(req);
  if (!admin.ok) return admin.response;

  const action = req.nextUrl.searchParams.get("connect")
    ? "connect"
    : req.nextUrl.searchParams.get("status")
    ? "status"
    : "test";

  try {
    const map = await readSettings();
    const url = (map.evolution_go_url || "").replace(/\/+$/, "");
    const key = map.evolution_go_key || "";
    if (!url) return NextResponse.json({ success: false, error: "URL não configurada." }, { status: 400 });
    const ssrfCheck = assertPublicHttpUrl(url);
    if (!ssrfCheck.ok || !isUrlSafeForProd(url)) {
      return NextResponse.json(
        { success: false, error: ssrfCheck.ok ? "URL do Evolution GO bloqueada (use HTTPS pública)." : ssrfCheck.reason },
        { status: 400 },
      );
    }

    const headers: Record<string, string> = { "Content-Type": "application/json", apikey: key, token: key };

    // ===== HEALTH CHECK =====
    if (action === "test") {
      const res = await fetch(`${url}/server/ok`, { headers, signal: AbortSignal.timeout(10000) });
      if (!res.ok) return NextResponse.json({ success: false, error: `Evolution GO HTTP ${res.status}` }, { status: 502 });
      const json = await res.json().catch(() => ({}));
      return NextResponse.json({ success: true, message: "Evolution GO respondeu!", data: json });
    }

    // ===== STATUS =====
    if (action === "status") {
      const body = await req.json().catch(() => ({}));
      const inst = typeof body.instance === "string" ? body.instance.trim() : "";
      if (!inst) {
        return NextResponse.json({ success: false, error: "Nome da instância obrigatório." }, { status: 400 });
      }
      const { data: connRow } = await supabaseAdmin
        .from("channel_connections")
        .select("provider_config")
        .eq("instance_name", inst)
        .eq("client_id", admin.clientId)
        .maybeSingle();
      const instToken =
        typeof (connRow?.provider_config as Record<string, unknown> | null)?.evo_go_token === "string"
          ? String((connRow?.provider_config as Record<string, unknown>).evo_go_token).trim()
          : "";
      const statusHeaders = { "Content-Type": "application/json", apikey: key, token: instToken || key };
      const res = await fetch(`${url}/instance/status`, { headers: statusHeaders, method: "GET", signal: AbortSignal.timeout(10000) });
      const json = await res.json().catch(() => ({}));
      const data = json?.data || {};
      const state = String(data.Connected ? "open" : data.LoggedIn ? "open" : "close").toLowerCase();
      return NextResponse.json({ success: true, state, data: json });
    }

    // ===== CONNECT (cria instância + gera QR) =====
    if (action === "connect") {
      const body = await req.json().catch(() => ({}));
      const inst = typeof body.instance === "string" ? body.instance.trim() : "";
      if (!inst) {
        return NextResponse.json({ success: false, error: "Nome da instância obrigatório." }, { status: 400 });
      }

      const { data: existing } = await supabaseAdmin
        .from("channel_connections")
        .select("id, agent_id, client_id, provider_config")
        .eq("instance_name", inst)
        .eq("client_id", admin.clientId)
        .maybeSingle();

      const existingCfg = (existing?.provider_config || {}) as Record<string, unknown>;
      const savedToken = typeof existingCfg.evo_go_token === "string" ? existingCfg.evo_go_token.trim() : "";
      let instanceToken = savedToken && savedToken !== key ? savedToken : randomBytes(24).toString("hex");

      // 1. Cria instância (se não existir) com token exclusivo por instância.
      try {
        const createRes = await fetch(`${url}/instance/create`, {
          method: "POST",
          headers,
          body: JSON.stringify({ name: inst, token: instanceToken }),
          signal: AbortSignal.timeout(15000),
        });
        const createJson = await createRes.json().catch(() => ({}));
        const createdTok = createJson?.data?.token || createJson?.token;
        if (typeof createdTok === "string" && createdTok.trim() && createdTok.trim() !== key) {
          instanceToken = createdTok.trim();
        }
      } catch {}

      let matchedGoId: string | null = null;
      try {
        const allRes = await fetch(`${url}/instance/all`, { headers, signal: AbortSignal.timeout(10000) });
        const allJson = await allRes.json().catch(() => ({}));
        const list = allJson?.data || [];
        const match = (list as Array<{ id?: string; name?: string; token?: string }>).find((x) => x.name === inst);
        if (match?.id) matchedGoId = String(match.id);
        if (typeof match?.token === "string" && match.token.trim() && match.token.trim() !== key) {
          instanceToken = match.token.trim();
        }
      } catch {}

      const instHeaders: Record<string, string> = { "Content-Type": "application/json", apikey: key, token: instanceToken };

      // 2. Conecta (gera QR code).
      const connRes = await fetch(`${url}/instance/connect`, {
        method: "POST",
        headers: instHeaders,
        body: JSON.stringify({ instance: inst }),
        signal: AbortSignal.timeout(30000),
      });
      const connJson = await connRes.json().catch(() => ({}));
      if (!connRes.ok) {
        return NextResponse.json({ success: false, error: connJson?.error || `Connect HTTP ${connRes.status}` }, { status: 502 });
      }

      // 3. Aguarda QR code (pode demorar 1-2s pra gerar).
      let qrCode: string | null = null;
      const pairingCode: string | null = null;
      for (let i = 0; i < 5; i++) {
        await new Promise((r) => setTimeout(r, 2000));
        const qrRes = await fetch(`${url}/instance/qr`, { headers: instHeaders, signal: AbortSignal.timeout(10000) });
        const qrJson = await qrRes.json().catch(() => ({}));
        const qrData = qrJson?.data || {};
        const qr = qrData.qrcode || qrData.qr;
        if (qr && qr !== "") {
          qrCode = qr.startsWith("data:") ? qr : `data:image/png;base64,${qr}`;
          break;
        }
      }

      // 4. Configura advanced settings (always online, read messages, etc).
      try {
        if (matchedGoId) {
          await fetch(`${url}/instance/${matchedGoId}/advanced-settings`, {
            method: "PUT",
            headers: instHeaders,
            body: JSON.stringify({ alwaysOnline: true, readMessages: true, rejectCall: true, ignoreGroups: true, ignoreStatus: true }),
            signal: AbortSignal.timeout(10000),
          });
        }
      } catch {}

      // ===== SINCRONIZAÇÃO COM O PAINEL =====
      try {
        const clientId = admin.clientId;
        const mergedCfg = { ...existingCfg, evo_go_token: instanceToken };

        if (existing) {
          await supabaseAdmin
            .from("channel_connections")
            .update({
              provider: "evolution_go",
              status: "open",
              provider_config: mergedCfg,
            })
            .eq("id", existing.id)
            .eq("client_id", clientId);
        } else {
          const { data: firstAgent } = await supabaseAdmin
            .from("agent_settings")
            .select("id")
            .eq("client_id", clientId)
            .order("id", { ascending: true })
            .limit(1)
            .maybeSingle();

          await supabaseAdmin.from("channel_connections").insert({
            instance_name: inst,
            provider: "evolution_go",
            status: "open",
            client_id: clientId,
            agent_id: firstAgent?.id ?? null,
            provider_config: mergedCfg,
          });
        }
        invalidateChannelCache(inst);

        if (!existing?.agent_id) {
          try {
            const { autoLinkAgentOnConnect } = await import("@/lib/auto-link-agent");
            await autoLinkAgentOnConnect(inst);
          } catch {}
        }
      } catch (syncErr: any) {
        console.warn("[evo-go-config] sync channel_connections falhou:", syncErr?.message);
      }

      return NextResponse.json({
        success: true,
        message: qrCode ? "QR Code gerado! Escaneie no WhatsApp." : "Instância conectada (sem QR — pode já estar logada).",
        qrCode,
        pairingCode,
      });
    }

    return NextResponse.json({ success: false, error: "Ação desconhecida" }, { status: 400 });
  } catch (err: any) {
    return NextResponse.json({ success: false, error: `Erro: ${err.message}` }, { status: 502 });
  }
}
