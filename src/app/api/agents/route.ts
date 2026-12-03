/**
 * /api/agents  GET
 *
 * Lista os agentes do TENANT atual. Mesmo admin não-impersonando vê só os
 * próprios — ele também é um tenant (tem client_id próprio). Pra ver agentes
 * de OUTRO cliente, admin deve impersonar.
 *
 * Apenas com ?scope=all (admin não-impersonando) o endpoint devolve agentes
 * de todos os tenants — usado por dashboards admin específicos.
 */

import { NextRequest, NextResponse } from "next/server";
import { supabaseAdmin } from "@/lib/supabase_admin";
import { requireClientId } from "@/lib/tenant";
import { getSafeRequestOrigin, resolveGoogleCredentials } from "@/lib/google-calendar";

export const dynamic = "force-dynamic";

export async function GET(req: NextRequest) {
  const auth = await requireClientId(req);
  if (!auth.ok) return auth.response;
  if (!supabaseAdmin) return NextResponse.json({ ok: false, error: "DB indisponível" }, { status: 500 });

  const requestOrigin = getSafeRequestOrigin(req);

  // SaaS: sempre escopado pelo client_id do usuário logado. Admin precisa
  // explicitar ?scope=all (sem impersonação) pra ver agentes de outros tenants.
  const scope = req.nextUrl.searchParams.get("scope");
  const wantAll = scope === "all" && auth.isAdmin && !auth.impersonating;

  let q = supabaseAdmin
    .from("agent_settings")
    .select("id, client_id, name, role, is_active, is_scheduler, scheduler_config, options")
    .order("id", { ascending: true });
  if (!wantAll) q = q.eq("client_id", auth.clientId);

  const { data, error } = await q;
  if (error) return NextResponse.json({ ok: false, error: error.message }, { status: 500 });

  // Enriquecimento sem N+1: usa options já carregado e resolve credenciais globais no máximo 1x
  let platformCredsChecked = false;
  let hasPlatformCreds = false;
  const checkPlatformCreds = async (): Promise<boolean> => {
    if (!platformCredsChecked) {
      platformCredsChecked = true;
      try {
        hasPlatformCreds = Boolean(await resolveGoogleCredentials(null, { requestOrigin }));
      } catch {
        hasPlatformCreds = false;
      }
    }
    return hasPlatformCreds;
  };

  const platformGoogleConfigured = await checkPlatformCreds();

  const enriched = await Promise.all((data || []).map(async (a: any) => {
    const opts = (a.options || {}) as {
      google_tokens?: { refresh_token?: string };
      google_credentials?: string;
      calendar_connected_email?: string;
      calendar_enabled?: boolean;
    };
    let google_connected = false;
    let google_email: string | null = null;
    if (opts.google_tokens?.refresh_token) {
      try {
        if (opts.google_credentials) {
          google_connected = Boolean(await resolveGoogleCredentials(opts, { requestOrigin }));
        } else {
          google_connected = platformGoogleConfigured;
        }
        if (google_connected) {
          google_email = opts.calendar_connected_email || null;
        }
      } catch { /* ignora */ }
    }
    return {
      id: a.id,
      client_id: a.client_id,
      name: a.name,
      role: a.role,
      is_active: a.is_active,
      is_scheduler: !!a.is_scheduler,
      calendar_enabled: Boolean(opts.calendar_enabled),
      scheduler_config: a.scheduler_config || null,
      google_connected,
      google_email,
    };
  }));

  return NextResponse.json({
    ok: true,
    agents: enriched,
    platform_google_configured: platformGoogleConfigured,
  });
}
