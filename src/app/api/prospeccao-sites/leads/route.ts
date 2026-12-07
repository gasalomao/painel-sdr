import { NextRequest, NextResponse } from "next/server";
import { supabaseAdmin } from "@/lib/supabase_admin";
import { requireClientId } from "@/lib/tenant";
import { requireFeatureAccess } from "@/lib/saas-limits";

export const dynamic = "force-dynamic";

/**
 * GET /api/prospeccao-sites/leads
 * Leads capturados pelo Maps SEM website — candidatos a prospecção.
 * Query params:
 *   limit   (default 50, max 200)
 *   offset  (default 0)
 *   sort    (created_at | rating | reviews) default created_at
 *   order   (asc | desc) default desc
 *   ramo    (substring filter ramo_negocio)
 *   region  (substring filter endereco)
 *   ratingMin  (float — filtra avaliacao >= N)
 *   reviewsMin (int — filtra reviews >= N)
 *   hasWebsite (only_empty | all | only_with — default only_empty)
 *   ignore_opt_out (default true — quando false, mostra até opt_out)
 */
export async function GET(req: NextRequest) {
  const ctx = await requireClientId(req);
  if (!ctx.ok) return ctx.response;
  if (!ctx.isAdmin || ctx.impersonating) {
    return NextResponse.json({ ok: false, error: "Acesso restrito ao administrador." }, { status: 403 });
  }
  const denied = requireFeatureAccess(ctx, "prospeccao_sites");
  if (denied) return denied;
  if (!supabaseAdmin) return NextResponse.json({ ok: false, error: "DB indisponível" }, { status: 500 });

  const url = req.nextUrl;
  const rawLimitParam = url.searchParams.get("limit");
  const parsedLimit = rawLimitParam !== null && rawLimitParam.trim() !== "" ? Number(rawLimitParam) : 50;
  const limit = Number.isFinite(parsedLimit)
    ? Math.max(1, Math.min(Math.trunc(parsedLimit), 200))
    : 50;
  const rawOffsetParam = url.searchParams.get("offset");
  const parsedOffset = rawOffsetParam !== null && rawOffsetParam.trim() !== "" ? Number(rawOffsetParam) : 0;
  const offset = Number.isFinite(parsedOffset)
    ? Math.max(0, Math.trunc(parsedOffset))
    : 0;
  const sort = url.searchParams.get("sort") || "created_at";
  const order = url.searchParams.get("order") === "asc" ? "asc" : "desc";
  const ramo = (url.searchParams.get("ramo") || "").trim();
  const region = (url.searchParams.get("region") || "").trim();
  const ratingMin = parseFloat(url.searchParams.get("ratingMin") || "0") || 0;
  const ratingMax = parseFloat(url.searchParams.get("ratingMax") || "0") || 0;
  const reviewsMin = parseInt(url.searchParams.get("reviewsMin") || "0", 10) || 0;
  const reviewsMax = parseInt(url.searchParams.get("reviewsMax") || "0", 10) || 0;
  const googleYearFrom = parseInt(url.searchParams.get("googleYearFrom") || "0", 10) || 0;
  const googleYearTo = parseInt(url.searchParams.get("googleYearTo") || "0", 10) || 0;
  const hasWebsite = url.searchParams.get("hasWebsite") || "only_empty";
  const channelFilter = (url.searchParams.get("channel") || "all").trim();
  const ignoreOptOut = url.searchParams.get("ignore_opt_out") !== "false";

  // Coluna real em leads_extraidos é `avaliacao` (numeric), não `rating`.
  // Scraper salva em avaliacao. Frontend pede sort=rating → mapear pra avaliacao.
  const sortCol =
    sort === "rating" ? "avaliacao" :
    sort === "reviews" ? "reviews" :
    "created_at";

  const baseSelect = "id, remoteJid, nome_negocio, telefone, ramo_negocio, endereco, status, avaliacao, reviews, website, instagram, ig_scoped_id, instagram_confidence, instagram_source, maps_url, place_id, year_established, owner_name, business_details, created_at, opt_out, primeiro_contato_source, primeiro_contato_at, resumo_avaliacoes, previa_status, link_previa, previa_qa_score, previa_error, reuniao_horario_confirmado, reuniao_resumo, previa_pronta_em";

  // Disparo status: return set of remote_jids that received a sent disparo (bounded / optionally scoped to ?jids=)
  if (url.searchParams.get("disparo_status")) {
    const jidsParam = (url.searchParams.get("jids") || "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean)
      .slice(0, 200);
    let dtq = supabaseAdmin
      .from("campaign_targets")
      .select("remote_jid")
      .eq("status", "sent")
      .eq("client_id", ctx.clientId);
    if (jidsParam.length > 0) {
      dtq = dtq.in("remote_jid", jidsParam);
    } else {
      dtq = dtq.limit(2000);
    }
    const { data: sentTargets } = await dtq;
    return NextResponse.json({
      ok: true,
      disparoJids: (sentTargets || []).map((t: any) => t.remote_jid),
    });
  }

  const buildQuery = (select: string, includeYearCol = true) => {
    let qq = supabaseAdmin
      .from("leads_extraidos")
      .select(select, { count: "exact" })
      .eq("client_id", ctx.clientId) as any;
    if (hasWebsite === "only_empty") qq = qq.or("website.is.null,website.eq.,business_details->enrichment->>siteHealth.eq.no_site");
    else if (hasWebsite === "only_with") qq = qq.not("website", "is", null).neq("website", "");
    else if (hasWebsite === "broken_or_weak") qq = qq.or("business_details->enrichment->>siteHealth.eq.broken_site,business_details->enrichment->>siteHealth.eq.weak_site");
    else if (hasWebsite === "broken_or_empty") qq = qq.or("website.is.null,website.eq.,business_details->enrichment->>siteHealth.eq.no_site,business_details->enrichment->>siteHealth.eq.broken_site,business_details->enrichment->>siteHealth.eq.weak_site");
    if (channelFilter === "owner_direct") qq = qq.in("business_details->enrichment->>whatsappChannelType", ["socio_direto", "provavel_socio"]);
    else if (channelFilter === "reception") qq = qq.eq("business_details->enrichment->>whatsappChannelType", "recepcao_comercial");
    else if (channelFilter === "paid_traffic") qq = qq.eq("business_details->enrichment->>hasPaidTrafficTag", "true");
    else if (channelFilter === "com_instagram" || channelFilter === "instagram") qq = qq.not("instagram", "is", null).neq("instagram", "");
    else if (channelFilter === "whatsapp") qq = qq.not("remoteJid", "is", null).neq("remoteJid", "").not("remoteJid", "like", "ig%");
    else if (channelFilter === "cascade") qq = qq.or("and(remoteJid.not.is.null,remoteJid.neq.),and(instagram.not.is.null,instagram.neq.)");
    if (ignoreOptOut) qq = qq.eq("opt_out", false);
    if (ratingMin > 0) qq = qq.gte("avaliacao", ratingMin);
    if (ratingMax > 0) qq = qq.lte("avaliacao", ratingMax);
    if (reviewsMin > 0) qq = qq.gte("reviews", reviewsMin);
    if (reviewsMax > 0) qq = qq.lte("reviews", reviewsMax);
    if (includeYearCol && googleYearFrom > 0) qq = qq.gte("year_established", String(googleYearFrom));
    if (includeYearCol && googleYearTo > 0) qq = qq.lte("year_established", String(googleYearTo));
    if (ramo) qq = qq.ilike("ramo_negocio", `%${ramo}%`);
    if (region) qq = qq.ilike("endereco", `%${region}%`);
    return qq.order(sortCol, { ascending: order === "asc" }).range(offset, offset + limit - 1);
  };

  let activeSelect = baseSelect;
  let { data, error, count } = await buildQuery(activeSelect);
  // Fallback gracioso pré-037: se colunas IG da migration 037 ainda não existirem, retry sem elas mantendo `instagram`
  if (error && /ig_scoped_id|instagram_confidence|instagram_source/.test(error.message)) {
    activeSelect = activeSelect.replace(", ig_scoped_id, instagram_confidence, instagram_source", "");
    const rrIg = await buildQuery(activeSelect);
    data = rrIg.data; error = rrIg.error; count = rrIg.count;
  }
  // Se colunas de prévia ainda não foram migradas no banco, retry sem elas
  if (error && /previa_|reuniao_/.test(error.message)) {
    activeSelect = activeSelect
      .replace(", previa_status, link_previa, previa_qa_score, previa_error, reuniao_horario_confirmado, reuniao_resumo, previa_pronta_em", "");
    const rr = await buildQuery(activeSelect);
    data = rr.data; error = rr.error; count = rr.count;
  }
  // resumo_avaliacoes é da migração reviews_ai.sql — retry sem ela se ausente
  if (error && /resumo_avaliacoes/.test(error.message)) {
    activeSelect = activeSelect
      .replace(", resumo_avaliacoes", "")
      .replace(", previa_status, link_previa, previa_qa_score, previa_error, reuniao_horario_confirmado, reuniao_resumo, previa_pronta_em", "");
    const rr = await buildQuery(activeSelect);
    data = rr.data; error = rr.error; count = rr.count;
  }
  // ponytail: se coluna maps_url/place_id/year_established/business_details/owner_name não existe no DB, retry sem elas
  if (error && /maps_url|place_id|year_established|business_details|owner_name|instagram/.test(error.message)) {
    const fallbackSelect = "id, remoteJid, nome_negocio, telefone, ramo_negocio, endereco, status, avaliacao, reviews, website, instagram, created_at, opt_out, primeiro_contato_source, primeiro_contato_at";
    const r2 = await buildQuery(fallbackSelect, false);
    data = r2.data; error = r2.error; count = r2.count;
  }
  if (error) return NextResponse.json({ ok: false, error: error.message }, { status: 500 });

  // Normaliza campo `rating` no payload (front espera `rating` + `reviews`)
  const leads = (data || []).map((l: any) => ({
    ...l,
    rating: l.avaliacao != null ? String(l.avaliacao) : null,
    enrichment: l.business_details?.enrichment ?? null,
    primeiro_contato_source: l.primeiro_contato_source ?? null,
    primeiro_contato_at: l.primeiro_contato_at ?? null,
  }));

  return NextResponse.json({
    ok: true,
    leads,
    total: count ?? 0,
    limit,
    offset,
  });
}

/**
 * DELETE /api/prospeccao-sites/leads
 * Body: { ids: number[] }  (IDs em leads_extraidos)
 * Deleta leads do tenant atual. Não afeta outros tenants.
 */
export async function DELETE(req: NextRequest) {
  const ctx = await requireClientId(req);
  if (!ctx.ok) return ctx.response;
  if (!ctx.isAdmin || ctx.impersonating) {
    return NextResponse.json({ ok: false, error: "Acesso restrito ao administrador." }, { status: 403 });
  }
  const denied = requireFeatureAccess(ctx, "prospeccao_sites");
  if (denied) return denied;
  if (!supabaseAdmin) return NextResponse.json({ ok: false, error: "DB indisponível" }, { status: 500 });

  let ids: number[] = [];
  try {
    const b = await req.json();
    ids = Array.isArray(b?.ids) ? b.ids.filter((n: any) => typeof n === "number" && Number.isFinite(n)) : [];
  } catch { /* ignore parse */ }
  if (!ids.length) return NextResponse.json({ ok: false, error: "ids[] obrigatório" }, { status: 400 });

  const { data, error } = await supabaseAdmin
    .from("leads_extraidos")
    .delete()
    .in("id", ids)
    .eq("client_id", ctx.clientId)
    .select("id");

  if (error) return NextResponse.json({ ok: false, error: error.message }, { status: 500 });

  return NextResponse.json({ ok: true, deleted: data?.length ?? 0 });
}