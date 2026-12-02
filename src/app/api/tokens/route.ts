import { NextRequest, NextResponse } from "next/server";
import { supabaseAdmin } from "@/lib/supabase_admin";
import { ensurePricing, lookupPriceSync, computeCost, getCacheState, ensureFxRate, getFxState } from "@/lib/pricing";
import { requireClientId } from "@/lib/tenant";
import { requireFeatureAccess } from "@/lib/saas-limits";

export const dynamic = "force-dynamic";

const TOKENS_CACHE_TTL_MS = 60_000;
const TOKENS_CACHE_MAX = 200;
const tokensSummaryCache = new Map<string, { payload: Record<string, unknown>; at: number }>();

const adminClient = supabaseAdmin;

const SOURCES = ["agent", "disparo", "followup", "organizer", "other"] as const;

/**
 * GET /api/tokens?from=ISO&to=ISO[&brl=5.10]
 *
 * Devolve um pacote completo pra UI:
 *   - totals      — prompt/completion/total/cost USD/BRL/calls
 *   - bySource    — agregado por feature (agent, disparo, ...)
 *   - bySourceLabel — agregado por agent/campanha (label)
 *   - byModel     — agregado por modelo + preço unitário (input/output) atualizados online
 *   - byDayStacked — uma linha por dia, com colunas por feature (cost USD) — pronto pra stacked chart
 *   - recent      — últimas 50 linhas
 *   - pricingState — { source, fetchedAt, modelCount } — pra UI mostrar "preços de X data"
 *
 * O cost_usd das linhas é recalculado em tempo de leitura usando o preço online corrente,
 * pra a UI sempre refletir a tabela mais nova mesmo se o tracking gravou um valor antigo.
 */
export async function GET(req: NextRequest) {
  try {
    // Multi-tenant: cliente só vê os próprios tokens. Admin (não-impersonando)
    // vê TUDO (sem filtro client_id) pra dashboard global do sistema.
    const ctx = await requireClientId(req);
    if (!ctx.ok) return ctx.response;
    const denied = requireFeatureAccess(ctx, "tokens");
    if (denied) return denied;

    const fromIso = req.nextUrl.searchParams.get("from");
    const toIso = req.nextUrl.searchParams.get("to");
    const brlOverride = req.nextUrl.searchParams.get("brl");

    const bucketMinute = (iso: string | null): string => {
      if (!iso) return "";
      const ms = Date.parse(iso);
      return Number.isFinite(ms) ? String(Math.floor(ms / 60_000)) : iso;
    };

    const parsedBrl = brlOverride ? Number(brlOverride) : NaN;
    const hasValidBrl = Number.isFinite(parsedBrl) && parsedBrl > 0 && parsedBrl <= 1000;

    const cacheKey = `${ctx.isAdmin ? "admin" : ctx.clientId}|${bucketMinute(fromIso)}|${bucketMinute(toIso)}|${hasValidBrl ? String(parsedBrl) : ""}`;
    const cached = tokensSummaryCache.get(cacheKey);
    const now = Date.now();
    if (cached && now - cached.at < TOKENS_CACHE_TTL_MS) {
      return NextResponse.json(cached.payload);
    }

    await Promise.all([ensurePricing(), ensureFxRate()]);

    const fxState = await getFxState();
    const brlRate = hasValidBrl ? parsedBrl : fxState.rate;

    if (!adminClient) {
      return NextResponse.json({ success: false, error: "DB indisponível" }, { status: 500 });
    }
    const buildTokensQuery = () => {
      let q = adminClient.from("ai_token_usage").select("*").order("created_at", { ascending: false });
      if (!ctx.isAdmin) q = q.eq("client_id", ctx.clientId);
      if (fromIso) q = q.gte("created_at", fromIso);
      if (toIso) q = q.lte("created_at", toIso);
      return q;
    };

    type UsageQueryRow = Record<string, unknown>;
    let data: UsageQueryRow[] | null = null;
    let error: { code?: string; message?: string } | null = null;
    const probe = buildTokensQuery() as unknown as {
      range?: (from: number, to: number) => Promise<{ data: UsageQueryRow[] | null; error: { code?: string; message?: string } | null }>;
      limit: (n: number) => Promise<{ data: UsageQueryRow[] | null; error: { code?: string; message?: string } | null }>;
    };
    if (typeof probe.range === "function") {
      const paged: UsageQueryRow[] = [];
      for (let page = 0; page < 20; page++) {
        const from = page * 1000;
        const to = from + 999;
        const res = await (buildTokensQuery() as unknown as {
          range: (f: number, t: number) => Promise<{ data: UsageQueryRow[] | null; error: { code?: string; message?: string } | null }>;
        }).range(from, to);
        if (res.error) {
          error = res.error;
          break;
        }
        const chunk = Array.isArray(res.data) ? res.data : [];
        paged.push(...chunk);
        if (chunk.length < 1000) break;
      }
      data = paged;
    } else {
      const res = await probe.limit(20000);
      data = res.data;
      error = res.error;
    }
    if (error) {
      if ((error as any).code === "42P01") {
        return NextResponse.json({
          success: true,
          notReady: true,
          message: "Tabela ai_token_usage não existe. Rode SETUP_COMPLETO.sql no Supabase.",
          totals: { prompt: 0, completion: 0, total: 0, cost: 0, costBrl: 0, calls: 0, brlRate },
          bySource: [], bySourceLabel: [], byModel: [], byDayStacked: [], recent: [],
          pricingState: { source: "fallback", fetchedAt: 0, modelCount: 0 },
        });
      }
      return NextResponse.json({ success: false, error: error.message }, { status: 500 });
    }

    const rows = (data || []) as any[];

    // Preserva cost_usd real quando reportado pelo provedor (ex.: OpenRouter);
    // caso contrário, recalcula com preço online ATUAL aplicando desconto de cached_tokens.
    for (const r of rows) {
      const meta = (r.metadata && typeof r.metadata === "object" ? r.metadata : {}) as Record<string, unknown>;
      const cachedTokens = Number(meta.cached_tokens ?? meta.cachedTokens ?? 0) || 0;
      const reportedCost = r.cost_usd !== null && r.cost_usd !== undefined ? Number(r.cost_usd) : NaN;
      const price = lookupPriceSync(r.model);
      if (meta.cost_status === "reported" && Number.isFinite(reportedCost) && reportedCost >= 0) {
        r._cost_live = reportedCost;
        r._has_price = true;
      } else {
        r._cost_live = computeCost(price, r.prompt_tokens || 0, r.completion_tokens || 0, cachedTokens);
        r._has_price = !!price;
      }
    }

    // Totals
    let totalPrompt = 0, totalCompletion = 0, totalTokens = 0, totalCost = 0;
    for (const r of rows) {
      totalPrompt += Number(r.prompt_tokens || 0);
      totalCompletion += Number(r.completion_tokens || 0);
      totalTokens += Number(r.total_tokens || 0);
      totalCost += r._cost_live;
    }

    const agg = (keyOf: (r: any) => string) => {
      const map: Record<string, { total: number; cost: number; calls: number; prompt: number; completion: number }> = {};
      for (const r of rows) {
        const k = keyOf(r) || "(sem nome)";
        if (!map[k]) map[k] = { total: 0, cost: 0, calls: 0, prompt: 0, completion: 0 };
        map[k].total += Number(r.total_tokens || 0);
        map[k].cost += r._cost_live;
        map[k].calls += 1;
        map[k].prompt += Number(r.prompt_tokens || 0);
        map[k].completion += Number(r.completion_tokens || 0);
      }
      return Object.entries(map)
        .map(([k, v]) => ({ key: k, ...v }))
        .sort((a, b) => b.cost - a.cost || b.total - a.total);
    };

    const bySource = agg(r => String(r.source || "other"))
      .map(x => ({ source: x.key, total: x.total, cost: x.cost, calls: x.calls, prompt: x.prompt, completion: x.completion }));

    const bySourceLabel = agg(r => `${r.source}::${r.source_label || r.source_id || ""}`)
      .map(x => {
        const [source, label] = x.key.split("::");
        return { source, label: label || source, total: x.total, cost: x.cost, calls: x.calls };
      });

    // Por modelo + preço atual
    const byModelAgg = agg(r => String(r.model || "unknown"));
    const byModel = byModelAgg.map(x => {
      const price = lookupPriceSync(x.key);
      return {
        model: x.key,
        total: x.total,
        cost: x.cost,
        calls: x.calls,
        prompt: x.prompt,
        completion: x.completion,
        priceKnown: !!price,
        input_per_1m: price ? price.input_per_token * 1_000_000 : null,
        output_per_1m: price ? price.output_per_token * 1_000_000 : null,
      };
    });

    // Por dia, COM stacking por feature (cada source vira coluna)
    const byDayMap: Record<string, any> = {};
    for (const r of rows) {
      const day = new Date(r.created_at).toISOString().slice(0, 10);
      if (!byDayMap[day]) {
        byDayMap[day] = { day, total: 0, cost: 0, calls: 0 };
        for (const s of SOURCES) byDayMap[day][s] = 0; // cost por feature
      }
      const src = (SOURCES as readonly string[]).includes(r.source) ? r.source : "other";
      byDayMap[day][src] += r._cost_live;
      byDayMap[day].total += Number(r.total_tokens || 0);
      byDayMap[day].cost += r._cost_live;
      byDayMap[day].calls += 1;
    }
    const byDayStacked = Object.values(byDayMap).sort((a: any, b: any) => a.day.localeCompare(b.day));

    // Breakdown POR CLIENTE — apenas admin (cliente comum só vê o próprio
    // agregado, não tem essa visão). Faz lookup batch de clients.name pros
    // UUIDs encontrados pra UI mostrar "Padaria do João: R$ 42,15" em vez
    // de "00000000-...-001: R$ 42,15".
    let byClient: any[] | undefined = undefined;
    if (ctx.isAdmin) {
      const map: Record<string, { total: number; cost: number; calls: number; prompt: number; completion: number }> = {};
      for (const r of rows) {
        const k = r.client_id || "(sem cliente)";
        if (!map[k]) map[k] = { total: 0, cost: 0, calls: 0, prompt: 0, completion: 0 };
        map[k].total += Number(r.total_tokens || 0);
        map[k].cost += r._cost_live;
        map[k].calls += 1;
        map[k].prompt += Number(r.prompt_tokens || 0);
        map[k].completion += Number(r.completion_tokens || 0);
      }
      const clientIds = Object.keys(map).filter(id => id !== "(sem cliente)");
      const nameMap: Record<string, string> = {};
      if (clientIds.length > 0 && supabaseAdmin) {
        const { data: clients } = await supabaseAdmin
          .from("clients")
          .select("id, name, email")
          .in("id", clientIds);
        for (const c of (clients || []) as any[]) {
          nameMap[c.id] = c.name || c.email || c.id;
        }
      }
      byClient = Object.entries(map)
        .map(([id, v]) => ({
          client_id: id === "(sem cliente)" ? null : id,
          name: id === "(sem cliente)" ? "(sem cliente)" : (nameMap[id] || id),
          ...v,
          costBrl: v.cost * brlRate,
        }))
        .sort((a, b) => b.cost - a.cost || b.total - a.total);
    }

    const pricingState = await getCacheState();

    const responsePayload = {
      success: true,
      totals: {
        prompt: totalPrompt,
        completion: totalCompletion,
        total: totalTokens,
        cost: totalCost,
        costBrl: totalCost * brlRate,
        calls: rows.length,
        brlRate,
      },
      fx: { ...fxState, override: hasValidBrl },
      bySource,
      bySourceLabel,
      byModel,
      byDayStacked,
      byClient,
      isAdminView: ctx.isAdmin,
      recent: rows.slice(0, 50).map(r => ({
        id: r.id,
        source: r.source,
        source_label: r.source_label,
        model: r.model,
        prompt_tokens: r.prompt_tokens,
        completion_tokens: r.completion_tokens,
        total_tokens: r.total_tokens,
        cost_usd: r._cost_live,
        cost_brl: r._cost_live * brlRate,
        priceKnown: r._has_price,
        created_at: r.created_at,
      })),
      pricingState,
    };

    if (tokensSummaryCache.size >= TOKENS_CACHE_MAX && !tokensSummaryCache.has(cacheKey)) {
      const oldest = tokensSummaryCache.keys().next().value;
      if (oldest !== undefined) tokensSummaryCache.delete(oldest);
    }
    tokensSummaryCache.set(cacheKey, { payload: responsePayload, at: now });

    return NextResponse.json(responsePayload);
  } catch (err: any) {
    return NextResponse.json({ success: false, error: err?.message || String(err) }, { status: 500 });
  }
}
