import { NextRequest, NextResponse } from "next/server";
import { supabaseAdmin } from "@/lib/supabase_admin";
import { requireClientId } from "@/lib/tenant";

export const dynamic = "force-dynamic";
const adminClient = supabaseAdmin;

/**
 * Diagnóstico somente-leitura do sistema de tokens (Admin-only).
 * GET /api/tokens/diagnose
 */
export async function GET(req: NextRequest) {
  const auth = await requireClientId(req);
  if (!auth.ok) return auth.response;
  if (!auth.isAdmin || auth.impersonating) {
    return NextResponse.json({ ok: false, error: "Apenas admin" }, { status: 403 });
  }
  const checks: any[] = [];

  if (!adminClient) {
    return NextResponse.json(
      { ok: false, checks: [{ ok: false, step: "0. Supabase Admin", message: "SUPABASE_SERVICE_ROLE_KEY ausente" }] },
      { status: 500 }
    );
  }

  // 1) Existência + count (somente leitura)
  try {
    const { count, error } = await adminClient
      .from("ai_token_usage")
      .select("*", { count: "exact", head: true });
    if (error) {
      checks.push({
        ok: false,
        step: "1. SELECT count",
        message: `${error.message} (code=${(error as any).code})`,
        hint: (error as any).code === "42P01"
          ? "Tabela não existe. Vai em Configurações → Setup do Banco e roda o SQL."
          : "Possível RLS ou permissão. Confere se SUPABASE_SERVICE_ROLE_KEY está setada no painel de deploy.",
      });
      return NextResponse.json({ ok: false, checks });
    } else {
      checks.push({ ok: true, step: "1. SELECT count", message: `Tabela existe. ${count ?? 0} linha(s) registradas.` });
    }
  } catch (err: any) {
    checks.push({ ok: false, step: "1. SELECT count", message: err?.message });
    return NextResponse.json({ ok: false, checks });
  }

  // 2) Leitura dos registros mais recentes (somente leitura — sem INSERT fake)
  try {
    const { data, error } = await adminClient
      .from("ai_token_usage")
      .select("id, source, model, total_tokens, created_at")
      .order("created_at", { ascending: false })
      .limit(1);
    if (error) {
      checks.push({ ok: false, step: "2. Último registro (somente leitura)", message: error.message });
    } else if (!data || data.length === 0) {
      checks.push({
        ok: true,
        step: "2. Último registro (somente leitura)",
        message: "SELECT funcionou. Ainda não há registros reais de uso em ai_token_usage.",
      });
    } else {
      const row = data[0] as any;
      checks.push({
        ok: true,
        step: "2. Último registro (somente leitura)",
        message: `Último uso: id=${row.id}, source=${row.source}, model=${row.model}, tokens=${row.total_tokens}, em ${new Date(row.created_at).toLocaleString("pt-BR")}.`,
      });
    }
  } catch (err: any) {
    checks.push({ ok: false, step: "2. Último registro (somente leitura)", message: err?.message });
  }

  // 3) Cache de preços online (somente leitura)
  try {
    const { count, error } = await adminClient
      .from("ai_pricing_cache")
      .select("*", { count: "exact", head: true });
    if (error) {
      checks.push({ ok: false, step: "3. Cache de preços", message: error.message });
    } else {
      checks.push({
        ok: true,
        step: "3. Cache de preços",
        message: `Tabela ai_pricing_cache acessível (${count ?? 0} registro(s)).`,
      });
    }
  } catch (err: any) {
    checks.push({ ok: false, step: "3. Cache de preços", message: err?.message });
  }

  // 4) Verifica se o service role está realmente carregado
  const usingService = !!supabaseAdmin;
  checks.push({
    ok: usingService,
    step: "4. SUPABASE_SERVICE_ROLE_KEY",
    message: usingService
      ? "Service role carregado — escritas ignoram RLS."
      : "⚠ Service role NÃO setado. Está usando o anon key, então RLS pode bloquear inserts. Configure SUPABASE_SERVICE_ROLE_KEY.",
  });

  const allOk = checks.every((c) => c.ok);
  return NextResponse.json({ ok: allOk, checks });
}
