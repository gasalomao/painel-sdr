import { NextRequest, NextResponse } from "next/server";
import { createClient } from "@supabase/supabase-js";
import { SETUP_SQL } from "@/lib/setup-sql";
import { requireClientId } from "@/lib/tenant";
import { assertPublicHttpUrl } from "@/lib/safe-url";
import { isPrivateOrLocalUrl } from "@/lib/url-guard";
import fs from "fs";
import path from "path";

export const dynamic = "force-dynamic";

/**
 * Guard: TODAS as operações de setup-db são EXCLUSIVAS de admin.
 * Antes era público — qualquer um sobrescrevia .env.local.
 */
async function requireAdmin(req: NextRequest) {
  const ctx = await requireClientId(req);
  if (!ctx.ok) return ctx.response;
  if (!ctx.isAdmin) {
    return NextResponse.json({ success: false, error: "Apenas admin pode acessar setup-db" }, { status: 403 });
  }
  return null;
}

function validateSupabaseUrl(rawUrl: string): string | null {
  const trimmed = String(rawUrl || "").trim();
  const guard = assertPublicHttpUrl(trimmed);
  if (!guard.ok) return guard.reason;
  if (isPrivateOrLocalUrl(trimmed)) return "URL aponta para host privado/local (SSRF bloqueado).";
  if (process.env.NODE_ENV === "production" && !trimmed.startsWith("https://")) {
    return "Em produção, a URL do Supabase deve usar HTTPS.";
  }
  return null;
}

/**
 * GET  /api/setup-db           → retorna o SQL master + status do banco atual
 * GET  /api/setup-db?check=1&url=...
 *      → valida se as tabelas essenciais existem num Supabase alvo
 * POST /api/setup-db           → { url, anonKey, serviceRole } — grava no .env.local
 *      (apenas pra dev local — em produção a troca de DB é via Easypanel env vars)
 */

const ESSENTIAL_TABLES = [
  "clients", "auth_sessions",
  "contacts", "sessions", "messages",
  "chats_dashboard", "leads_extraidos",
  "agent_settings", "agent_stages", "agent_knowledge", "agent_knowledge_chunks",
  "agent_batch_locks", "chat_buffers", "appointments", "agent_followups",
  "channel_connections", "webhook_logs", "kanban_columns",
  "historico_ia_leads", "ai_organizer_config", "ai_organizer_runs",
  "campaigns", "campaign_targets", "campaign_logs",
  "followup_campaigns", "followup_targets", "followup_logs",
  "website_projects", "website_runs", "website_run_activities",
  "website_revisions", "website_assets", "website_builds",
  "website_deployments", "website_domains", "website_settings",
  "whatsapp_warmup_configs",
  "backup_config", "backup_runs", "provider_credentials",
  "app_settings", "ai_token_usage", "ai_pricing_cache", "admin_audit_logs",
];

function readMasterSql(): string {
  return SETUP_SQL;
}

async function checkTables(url: string, serviceRole: string): Promise<{ ok: boolean; present: string[]; missing: string[]; error?: string }> {
  try {
    const client = createClient(url, serviceRole, { auth: { persistSession: false } });
    const present: string[] = [];
    const missing: string[] = [];
    let fatalError: string | null = null;

    // Promise.all para ser muito mais rápido + Timeout global
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 10000); // 10s max

    try {
      const promises = ESSENTIAL_TABLES.map(async (t) => {
        const query = client.from(t).select("*", { count: "exact", head: true });
        const { error } =
          typeof (query as any).abortSignal === "function"
            ? await (query as any).abortSignal(controller.signal)
            : await query;
        if (!error) {
          present.push(t);
          return;
        }
        if ((error as any).code === "42P01" || /does not exist/i.test(error.message || "")) {
          missing.push(t);
          return;
        }
        if (!fatalError) {
          fatalError = error.message || "Falha ao consultar o Supabase alvo.";
        }
      });
      await Promise.all(promises);
    } finally {
      clearTimeout(timeoutId);
    }

    if (fatalError) {
      return { ok: false, present: [], missing: ESSENTIAL_TABLES, error: fatalError };
    }
    return { ok: missing.length === 0, present, missing };
  } catch (err: any) {
    if (err.name === 'AbortError' || err.message?.includes('aborted')) {
      return { ok: false, present: [], missing: ESSENTIAL_TABLES, error: "Tempo esgotado. A URL fornecida não respondeu em 10 segundos. Verifique se a URL está correta e se o servidor está online." };
    }
    return { ok: false, present: [], missing: ESSENTIAL_TABLES, error: err?.message || String(err) };
  }
}

export async function GET(req: NextRequest) {
  const denied = await requireAdmin(req);
  if (denied) return denied;

  if (req.nextUrl.searchParams.has("serviceRole")) {
    return NextResponse.json(
      { success: false, error: "Não envie serviceRole na query string (use POST ou env var do servidor)." },
      { status: 400 }
    );
  }

  const check = req.nextUrl.searchParams.get("check");
  const url = req.nextUrl.searchParams.get("url") || process.env.NEXT_PUBLIC_SUPABASE_URL || "";
  const serviceRole = process.env.SUPABASE_SERVICE_ROLE_KEY || "";

  if (check === "1") {
    if (!url || !serviceRole) {
      return NextResponse.json({ success: false, error: "Forneça url e configure SUPABASE_SERVICE_ROLE_KEY." }, { status: 400 });
    }
    const urlErr = validateSupabaseUrl(url);
    if (urlErr) {
      return NextResponse.json({ success: false, error: urlErr }, { status: 400 });
    }
    const result = await checkTables(url, serviceRole);
    return NextResponse.json({ success: result.ok, ...result }, { status: result.error ? 400 : 200 });
  }

  return NextResponse.json({
    success: true,
    sql: readMasterSql(),
    currentUrl: process.env.NEXT_PUBLIC_SUPABASE_URL || null,
    // Extrai o "ref" do projeto Supabase pra montar o link do SQL Editor
    sqlEditorUrl: (() => {
      const u = process.env.NEXT_PUBLIC_SUPABASE_URL || "";
      const m = u.match(/https:\/\/([a-z0-9]+)\.supabase\.co/i);
      return m ? `https://supabase.com/dashboard/project/${m[1]}/sql/new` : null;
    })(),
  });
}

export async function POST(req: NextRequest) {
  const denied = await requireAdmin(req);
  if (denied) return denied;
  // Em produção .env.local é gerenciado pelo painel de deploy (Easypanel) — não pode
  // ser sobrescrito em runtime. Bloqueio defensivo contra admin malicioso ou XSS.
  if (process.env.NODE_ENV === "production") {
    return NextResponse.json(
      { success: false, error: "Em produção a config Supabase é definida nas Environment Variables do deploy, não via API." },
      { status: 403 }
    );
  }
  try {
    const { url, anonKey, serviceRole } = await req.json();

    if (!url || !anonKey || !serviceRole) {
      return NextResponse.json({ success: false, error: "Preencha todos os campos." }, { status: 400 });
    }

    const urlErr = validateSupabaseUrl(url);
    if (urlErr) {
      return NextResponse.json({ success: false, error: urlErr }, { status: 400 });
    }

    const envPath = path.join(process.cwd(), '.env.local');
    
    // Se o arquivo não existir, cria vazio
    if (!fs.existsSync(envPath)) {
      fs.writeFileSync(envPath, '', 'utf8');
    }

    let envContent = fs.readFileSync(envPath, 'utf8');

    // Substitui as variáveis (ou adiciona se não existirem)
    const updateOrAdd = (key: string, value: string) => {
      const regex = new RegExp(`^${key}=.*`, 'm');
      if (regex.test(envContent)) {
        envContent = envContent.replace(regex, `${key}=${value}`);
      } else {
        envContent += `\n${key}=${value}`;
      }
    };

    updateOrAdd('NEXT_PUBLIC_SUPABASE_URL', url);
    updateOrAdd('NEXT_PUBLIC_SUPABASE_ANON_KEY', anonKey);
    updateOrAdd('SUPABASE_SERVICE_ROLE_KEY', serviceRole);

    fs.writeFileSync(envPath, envContent, 'utf8');

    return NextResponse.json({ success: true, message: "Variáveis de ambiente atualizadas com sucesso no .env.local" });
  } catch (err: any) {
    return NextResponse.json({ success: false, error: err.message }, { status: 500 });
  }
}
