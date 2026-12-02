/**
 * POST /api/tokens/recalc
 *
 * Re-aplica os preços atuais (online, do LiteLLM) em TODAS as linhas
 * de ai_token_usage que tenham cost_usd zerado ou desatualizado.
 * Útil quando o tracking gravou cost=0 (preço não mapeado naquele momento)
 * e agora o cache tem o preço certo.
 *
 * Lê em lotes de 1000 pra não estourar memória.
 */
import { NextRequest, NextResponse } from "next/server";
import { supabaseAdmin } from "@/lib/supabase_admin";
import { ensurePricing, lookupPriceSync, computeCost } from "@/lib/pricing";
import { requireClientId } from "@/lib/tenant";

export const dynamic = "force-dynamic";
const adminClient = supabaseAdmin;

export async function POST(req: NextRequest) {
  const auth = await requireClientId(req);
  if (!auth.ok) return auth.response;
  if (!auth.isAdmin || auth.impersonating) {
    return NextResponse.json({ success: false, error: "Apenas admin" }, { status: 403 });
  }
  await ensurePricing(true); // sempre busca os preços mais recentes antes
  let updated = 0;
  let scanned = 0;
  let skipped = 0;
  const unknownModels = new Set<string>();

  const PAGE = 1000;
  let from = 0;

  while (true) {
    if (!adminClient) {
      return NextResponse.json({ success: false, error: "DB indisponível" }, { status: 500 });
    }
    const { data, error } = await adminClient
      .from("ai_token_usage")
      .select("id, model, prompt_tokens, completion_tokens, cost_usd, metadata")
      .order("id", { ascending: true })
      .range(from, from + PAGE - 1);

    if (error) {
      if ((error as any).code === "42P01") {
        return NextResponse.json({ success: false, error: "Tabela ai_token_usage não existe." }, { status: 400 });
      }
      return NextResponse.json({ success: false, error: error.message }, { status: 500 });
    }

    if (!data || data.length === 0) break;
    scanned += data.length;

    const idsByCost = new Map<number, Array<string | number>>();
    for (const row of data as any[]) {
      const meta = (row.metadata && typeof row.metadata === "object" ? row.metadata : {}) as Record<string, unknown>;
      const atual = row.cost_usd !== null && row.cost_usd !== undefined ? Number(row.cost_usd) : NaN;
      if (meta.cost_status === "reported" && Number.isFinite(atual) && atual >= 0) {
        skipped++;
        continue;
      }
      const price = lookupPriceSync(row.model);
      if (!price) {
        unknownModels.add(row.model || "(null)");
        skipped++;
        continue;
      }
      const cachedTokens = Number(meta.cached_tokens ?? meta.cachedTokens ?? 0) || 0;
      const novoCost = computeCost(price, row.prompt_tokens || 0, row.completion_tokens || 0, cachedTokens);
      const atualNum = Number.isFinite(atual) ? atual : 0;
      // Só atualiza se a diferença for relevante (> 1e-9 USD)
      if (row.cost_usd === null || row.cost_usd === undefined || Math.abs(novoCost - atualNum) > 1e-9) {
        const list = idsByCost.get(novoCost);
        if (list) list.push(row.id);
        else idsByCost.set(novoCost, [row.id]);
        updated++;
      }
    }
    // Aplica updates em lote agrupados por cost_usd (.in("id", chunk))
    const batchUpdates: Array<PromiseLike<any>> = [];
    for (const [costUsd, ids] of idsByCost.entries()) {
      for (let i = 0; i < ids.length; i += 200) {
        const chunk = ids.slice(i, i + 200);
        batchUpdates.push(
          adminClient.from("ai_token_usage").update({ cost_usd: costUsd }).in("id", chunk)
        );
      }
    }
    for (let i = 0; i < batchUpdates.length; i += 25) {
      await Promise.all(batchUpdates.slice(i, i + 25));
    }

    if (data.length < PAGE) break;
    from += PAGE;
  }

  return NextResponse.json({
    success: true,
    scanned,
    updated,
    skipped,
    unknownModels: Array.from(unknownModels).slice(0, 30),
  });
}
