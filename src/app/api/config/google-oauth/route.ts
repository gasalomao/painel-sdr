import { NextRequest, NextResponse } from "next/server";
import { supabaseAdmin } from "@/lib/supabase_admin";
import { requireClientId } from "@/lib/tenant";
import { getSafeRequestOrigin, resolveAppRedirectUri, resolveGoogleCredentials } from "@/lib/google-calendar";

export const dynamic = "force-dynamic";

const GOOGLE_CLIENT_ID_KEY = "google_client_id";
const GOOGLE_CLIENT_SECRET_KEY = "google_client_secret";

function previewClientId(clientId: string): string {
  const trimmed = clientId.trim();
  if (trimmed.length <= 16) return trimmed;
  return `${trimmed.slice(0, 12)}…${trimmed.slice(-12)}`;
}

async function requireRealAdmin(req: NextRequest) {
  const auth = await requireClientId(req);
  if (!auth.ok) return { ok: false as const, response: auth.response };
  if (!auth.isAdmin || auth.impersonating) {
    return {
      ok: false as const,
      response: NextResponse.json(
        { ok: false, error: "Apenas o administrador principal pode configurar as credenciais Google da plataforma." },
        { status: 403 },
      ),
    };
  }
  return { ok: true as const, auth };
}

export async function GET(req: NextRequest) {
  const gate = await requireRealAdmin(req);
  if (!gate.ok) return gate.response;

  const requestOrigin = getSafeRequestOrigin(req);
  const redirectUri = await resolveAppRedirectUri(requestOrigin);

  const envId = process.env.GOOGLE_CLIENT_ID?.trim() || "";
  const envSecret = process.env.GOOGLE_CLIENT_SECRET?.trim() || "";
  if (envId && envSecret) {
    return NextResponse.json({
      ok: true,
      configured: true,
      source: "env",
      client_id_preview: previewClientId(envId),
      redirect_uri: redirectUri,
    });
  }

  if (supabaseAdmin) {
    try {
      const { data } = await supabaseAdmin
        .from("app_settings")
        .select("key, value")
        .in("key", [GOOGLE_CLIENT_ID_KEY, GOOGLE_CLIENT_SECRET_KEY]);
      const map: Record<string, string> = {};
      for (const row of (data || []) as Array<{ key?: string; value?: string }>) {
        if (row?.key && typeof row?.value === "string") {
          map[row.key] = row.value.trim();
        }
      }
      if (map[GOOGLE_CLIENT_ID_KEY] && map[GOOGLE_CLIENT_SECRET_KEY]) {
        return NextResponse.json({
          ok: true,
          configured: true,
          source: "app_settings",
          client_id_preview: previewClientId(map[GOOGLE_CLIENT_ID_KEY]),
          redirect_uri: redirectUri,
        });
      }
    } catch {
      // Fallback para resolveGoogleCredentials abaixo
    }
  }

  const fallback = await resolveGoogleCredentials(null, { requestOrigin });
  return NextResponse.json({
    ok: true,
    configured: Boolean(fallback),
    source: fallback ? "app_settings" : "none",
    client_id_preview: fallback ? previewClientId(fallback.client_id) : null,
    redirect_uri: redirectUri,
  });
}

export async function PATCH(req: NextRequest) {
  const gate = await requireRealAdmin(req);
  if (!gate.ok) return gate.response;
  if (!supabaseAdmin) {
    return NextResponse.json({ ok: false, error: "Banco de dados indisponível." }, { status: 500 });
  }

  const body = (await req.json().catch(() => ({}))) as {
    clear?: boolean;
    client_id?: string;
    client_secret?: string;
  };
  const requestOrigin = getSafeRequestOrigin(req);
  const redirectUri = await resolveAppRedirectUri(requestOrigin);

  if (body.clear === true) {
    const { error } = await supabaseAdmin
      .from("app_settings")
      .delete()
      .in("key", [GOOGLE_CLIENT_ID_KEY, GOOGLE_CLIENT_SECRET_KEY]);
    if (error) {
      return NextResponse.json({ ok: false, error: error.message }, { status: 500 });
    }
    const envConfigured = Boolean(process.env.GOOGLE_CLIENT_ID?.trim() && process.env.GOOGLE_CLIENT_SECRET?.trim());
    return NextResponse.json({
      ok: true,
      configured: envConfigured,
      source: envConfigured ? "env" : "none",
      client_id_preview: envConfigured ? previewClientId(process.env.GOOGLE_CLIENT_ID!.trim()) : null,
      redirect_uri: redirectUri,
    });
  }

  const clientId = typeof body.client_id === "string" ? body.client_id.trim() : "";
  const clientSecret = typeof body.client_secret === "string" ? body.client_secret.trim() : "";
  if (!clientId || !clientSecret) {
    return NextResponse.json(
      { ok: false, error: "Informe client_id e client_secret do Google OAuth Web Client." },
      { status: 400 },
    );
  }

  const now = new Date().toISOString();
  const { error } = await supabaseAdmin
    .from("app_settings")
    .upsert(
      [
        { key: GOOGLE_CLIENT_ID_KEY, value: clientId, updated_at: now },
        { key: GOOGLE_CLIENT_SECRET_KEY, value: clientSecret, updated_at: now },
      ],
      { onConflict: "key" },
    );

  if (error) {
    return NextResponse.json({ ok: false, error: error.message }, { status: 500 });
  }

  return NextResponse.json({
    ok: true,
    configured: true,
    source: "app_settings",
    client_id_preview: previewClientId(clientId),
    redirect_uri: redirectUri,
  });
}
