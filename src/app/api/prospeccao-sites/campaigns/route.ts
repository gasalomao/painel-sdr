import { NextRequest, NextResponse } from "next/server";
import { supabaseAdmin as supabase } from "@/lib/supabase_admin";
import { isInstanceOwnedByClient, requireClientId } from "@/lib/tenant";
import { requireFeatureAccess } from "@/lib/saas-limits";
import { validateCampaignInstanceAccess } from "@/lib/campaign-instance-access";
import { enforceClientDefaultModel } from "@/lib/enforce-model";
import { computePriority, passesFilters, type ProspecOrderBy, type ProspecOrderDir } from "@/lib/prospeccao-priority";
import { isAutoPoolInstance, parseWeekendB2BGuardMode, serializeWeekendB2BGuardMode } from "@/lib/campaign-pool";
import { saveCampaignAbConfig } from "@/lib/campaign-ab-testing";
import { isFranchiseLead } from "@/lib/mentor-presets";
import { makeInstagramJid, makeInstagramPendingJid } from "@/lib/jid-utils";
import { normalizeInstagramProfile } from "@/lib/scraper-instagram";

export const dynamic = "force-dynamic";

function extractIgHandleSafe(raw: string | null | undefined): string | null {
  const url = normalizeInstagramProfile(raw || "");
  if (url) {
    const m = url.match(/instagram\.com\/([a-z0-9._]{1,30})/i);
    if (m?.[1]) return m[1].toLowerCase();
  }
  const clean = String(raw || "").trim().replace(/^@+/, "").toLowerCase();
  return /^[a-z0-9._]{1,30}$/.test(clean) && /[a-z]/.test(clean) ? clean : null;
}

function resolveLeadTargetJid(
  lead: { remoteJid?: string | null; instagram?: string | null; ig_scoped_id?: string | null },
  channelMode: "whatsapp" | "instagram" | "cascade",
): string | null {
  const existingJid = typeof lead.remoteJid === "string" ? lead.remoteJid.trim() : "";
  if (channelMode === "whatsapp") {
    return existingJid || null;
  }
  if (channelMode === "cascade" && existingJid) {
    return existingJid;
  }
  const igsid = typeof lead.ig_scoped_id === "string" ? lead.ig_scoped_id.trim() : "";
  if (igsid && /^\d{5,30}$/.test(igsid)) {
    return makeInstagramJid(igsid);
  }
  const handle = extractIgHandleSafe(lead.instagram);
  if (handle) {
    return makeInstagramPendingJid(handle);
  }
  return existingJid || null;
}

/** GET /api/prospeccao-sites/campaigns — campanhas de prospecção sites */
export async function GET(req: NextRequest) {
  const ctx = await requireClientId(req);
  if (!ctx.ok) return ctx.response;
  if (!ctx.isAdmin || ctx.impersonating) {
    return NextResponse.json({ success: false, error: "Acesso restrito ao administrador." }, { status: 403 });
  }
  const denied = requireFeatureAccess(ctx, "prospeccao_sites");
  if (denied) return denied;

  const { data, error } = await supabase
    .from("campaigns")
    .select("*")
    .eq("client_id", ctx.clientId)
    .eq("campaign_type", "prospeccao_sites")
    .order("created_at", { ascending: false });

  if (error) return NextResponse.json({ success: false, error: error.message }, { status: 500 });

  const campaigns = (data || []) as Array<Record<string, any>>;
  const ids = campaigns.map((c) => c?.id).filter(Boolean);
  const flagMap = new Map<string, string>();
  if (ids.length > 0) {
    const keys = ids.flatMap((id: string) => [
      `campaign_antiban:${id}`,
      `campaign_weekend_guard:${id}`,
      `campaign_cold_shield:${id}`,
      `campaign_ab_config:${id}`,
      `campaign_include_franchises:${id}`,
      `campaign_channel:${id}`,
      `campaign_instagram_instance:${id}`,
    ]);
    try {
      const { data: cfgRows } = await supabase
        .from("app_settings")
        .select("key, value")
        .in("key", keys);
      for (const row of cfgRows || []) {
        if (row?.key) flagMap.set(String(row.key), String(row.value ?? ""));
      }
    } catch {}
  }
  const readFlag = (id: string, name: string, fallback: boolean): boolean => {
    const raw = flagMap.get(`${name}:${id}`);
    if (raw === undefined) return fallback;
    return raw === "true" || raw === "1";
  };
  for (const c of campaigns) {
    if (!c?.id) continue;
    c.antiban_mixer = readFlag(c.id, "campaign_antiban", true);
    const rawWg = flagMap.get(`campaign_weekend_guard:${c.id}`);
    c.weekend_guard = rawWg !== undefined ? parseWeekendB2BGuardMode(rawWg) : false;
    c.cold_shield = readFlag(c.id, "campaign_cold_shield", true);
    c.include_franchises = readFlag(c.id, "campaign_include_franchises", false);
    const rawChannel = flagMap.get(`campaign_channel:${c.id}`);
    if (!c.channel) {
      c.channel = rawChannel === "instagram" || rawChannel === "cascade" ? rawChannel : "whatsapp";
    }
    const rawIgInst = flagMap.get(`campaign_instagram_instance:${c.id}`);
    if (rawIgInst) {
      c.instagram_instance_name = rawIgInst;
    }
    const rawAb = flagMap.get(`campaign_ab_config:${c.id}`);
    if (rawAb) {
      try {
        c.ab_test = JSON.parse(rawAb);
      } catch {}
    }
  }
  return NextResponse.json({ success: true, campaigns });
}

/** POST /api/prospeccao-sites/campaigns — cria campanha + targets a partir de lead_ids */
export async function POST(req: NextRequest) {
  const ctx = await requireClientId(req);
  if (!ctx.ok) return ctx.response;
  if (!ctx.isAdmin || ctx.impersonating) {
    return NextResponse.json({ success: false, error: "Acesso restrito ao administrador." }, { status: 403 });
  }
  const denied = requireFeatureAccess(ctx, "prospeccao_sites");
  if (denied) return denied;

  try {
    const body = await req.json();
    await enforceClientDefaultModel(body, { clientId: ctx.clientId, isAdmin: ctx.isAdmin, impersonating: ctx.impersonating }, ["ai_model"]);

    const {
      name,
      instance_name,
      message_template,
      min_interval_seconds = 30,
      max_interval_seconds = 60,
      allowed_start_hour = 9,
      allowed_end_hour = 20,
      lead_ids = [],
      personalize_with_ai = false,
      ai_model = null,
      ai_prompt = null,
      humanize_messages = false,
      antiban_mixer = true,
      weekend_guard = false,
      cold_shield = true,
      order_by = "qualification",
      order_dir = "desc",
      min_reviews = 0,
      min_rating = 0,
      include_franchises = false,
      channel: rawChannelBody,
      outreach_channel: rawOutreachChannelBody,
      instagram_instance_name = null,
    } = body;

    const rawChannelNorm = String(rawChannelBody ?? rawOutreachChannelBody ?? "whatsapp").trim().toLowerCase();
    if (rawChannelNorm !== "whatsapp" && rawChannelNorm !== "instagram" && rawChannelNorm !== "cascade") {
      return NextResponse.json(
        { success: false, error: 'channel inválido. Use "whatsapp", "instagram" ou "cascade".' },
        { status: 400 },
      );
    }
    const channelMode: "whatsapp" | "instagram" | "cascade" = rawChannelNorm;
    const igInstanceName = typeof instagram_instance_name === "string" ? instagram_instance_name.trim() : "";

    const orderBy = (["reviews", "rating", "created_at", "qualification"].includes(order_by) ? order_by : "qualification") as ProspecOrderBy;
    const orderDir = (order_dir === "asc" ? "asc" : "desc") as ProspecOrderDir;
    const minReviews = Math.max(Number(min_reviews) || 0, 0);
    const minRating = Math.max(Number(min_rating) || 0, 0);

    let effectiveInstanceName = typeof instance_name === "string" ? instance_name.trim() : "";
    if (channelMode === "instagram" && !effectiveInstanceName) {
      effectiveInstanceName = igInstanceName || "__auto_pool__";
    }

    if (!name || !effectiveInstanceName || !message_template) {
      return NextResponse.json({ success: false, error: "Faltam campos: name, instance_name, message_template" }, { status: 400 });
    }
    if (!ctx.isAdmin && Number(min_interval_seconds) < 15) {
      return NextResponse.json(
        { success: false, error: "Intervalo mínimo permitido para disparo é de 15 segundos." },
        { status: 400 }
      );
    }
    if (Number(min_interval_seconds) < 1 || Number(max_interval_seconds) < 1) {
      return NextResponse.json({ success: false, error: "Intervalo mínimo: 1 segundo" }, { status: 400 });
    }
    if (Number(min_interval_seconds) > Number(max_interval_seconds)) {
      return NextResponse.json({ success: false, error: "min_interval > max_interval" }, { status: 400 });
    }
    if (channelMode === "instagram") {
      if (!isAutoPoolInstance(effectiveInstanceName)) {
        const ownsIg = await isInstanceOwnedByClient(effectiveInstanceName, ctx.clientId);
        if (!ownsIg) {
          return NextResponse.json({ success: false, error: "Conexão Instagram não pertence a este cliente" }, { status: 403 });
        }
      }
    } else {
      const access = await validateCampaignInstanceAccess(ctx.clientId, effectiveInstanceName);
      if (!access.ok) {
        return NextResponse.json({ success: false, error: access.error }, { status: access.status });
      }
      if (igInstanceName && !isAutoPoolInstance(igInstanceName)) {
        const ownsIg = await isInstanceOwnedByClient(igInstanceName, ctx.clientId);
        if (!ownsIg) {
          return NextResponse.json({ success: false, error: "Conexão Instagram não pertence a este cliente" }, { status: 403 });
        }
      }
    }
    if (!Array.isArray(lead_ids) || lead_ids.length === 0) {
      return NextResponse.json({ success: false, error: "Selecione ao menos 1 lead" }, { status: 400 });
    }

    const insertPayload: Record<string, any> = {
      client_id: ctx.clientId,
      name,
      instance_name: effectiveInstanceName,
      channel: channelMode,
      message_template,
      min_interval_seconds,
      max_interval_seconds,
      allowed_start_hour,
      allowed_end_hour,
      personalize_with_ai,
      humanize_messages: !!humanize_messages,
      ai_prompt: ai_prompt || null,
      campaign_type: "prospeccao_sites",
      max_daily_previews: Math.max(0, Math.floor(Number(body.max_daily_previews) || 0)),
      approach_strategy: String(body.approach_strategy || "mentor_2step"),
      status: "draft",
    };
    if (ai_model) insertPayload.ai_model = ai_model;

    let { data: camp, error: cErr } = await supabase.from("campaigns").insert(insertPayload).select().single();
    if (cErr && ((cErr as any).code === "PGRST204" || (cErr as any).code === "42703")) {
      delete insertPayload.channel;
      delete insertPayload.ai_model;
      delete insertPayload.humanize_messages;
      delete insertPayload.max_daily_previews;
      delete insertPayload.approach_strategy;
      const retry = await supabase.from("campaigns").insert(insertPayload).select().single();
      camp = retry.data as any;
      cErr = retry.error as any;
    }
    if (cErr || !camp) return NextResponse.json({ success: false, error: cErr?.message || "Falha ao criar" }, { status: 500 });

    // Persiste opções anti-ban e canal omnichannel (retrocompatível pré-037)
    try {
      const settingsBatch = [
        { key: `campaign_antiban:${camp.id}`, value: String(Boolean(antiban_mixer)) },
        {
          key: `campaign_weekend_guard:${camp.id}`,
          value: serializeWeekendB2BGuardMode(weekend_guard),
        },
        { key: `campaign_cold_shield:${camp.id}`, value: String(cold_shield !== false) },
        { key: `campaign_include_franchises:${camp.id}`, value: String(Boolean(include_franchises)) },
        { key: `campaign_channel:${camp.id}`, value: channelMode },
        ...(igInstanceName ? [{ key: `campaign_instagram_instance:${camp.id}`, value: igInstanceName }] : []),
      ];
      await supabase.from("app_settings").upsert(settingsBatch, { onConflict: "key" });
    } catch {}

    if (body.ab_test && typeof body.ab_test === "object") {
      try {
        const abObj = body.ab_test as Record<string, unknown>;
        await saveCampaignAbConfig(camp.id, {
          enabled: Boolean(abObj.enabled),
          variantA_label: typeof abObj.variantA_label === "string" ? abObj.variantA_label : undefined,
          variantA_template: String(message_template),
          variantB_label: typeof abObj.variantB_label === "string" ? abObj.variantB_label : undefined,
          variantB_template: typeof abObj.variantB_template === "string" ? abObj.variantB_template : "",
        });
      } catch {}
    }

    // Resolve leads → targets (filtra tenant p/ evitar cross-tenant injection e aceita leads só-IG em modo instagram/cascade)
    const numericLeadIds = (lead_ids || []).map((id: any) => Number(id)).filter((n: number) => !isNaN(n) && n > 0);
    const buildLeadsQuery = (selectFields: string) => {
      let q = supabase
        .from("leads_extraidos")
        .select(selectFields)
        .in("id", numericLeadIds.length > 0 ? numericLeadIds : lead_ids);
      if (!ctx.isAdmin) {
        q = q.eq("client_id", ctx.clientId);
      }
      return q;
    };

    const leadsRes = await buildLeadsQuery(
      "id, remoteJid, nome_negocio, ramo_negocio, telefone, opt_out, avaliacao, reviews, created_at, business_details, instagram, ig_scoped_id",
    );
    let leads = leadsRes.data;
    if (leadsRes.error && (leadsRes.error.code === "PGRST204" || leadsRes.error.code === "42703")) {
      const retry = await buildLeadsQuery(
        "id, remoteJid, nome_negocio, ramo_negocio, telefone, opt_out, avaliacao, reviews, created_at, business_details, instagram",
      );
      leads = retry.data;
    }

    interface ProspecCampaignLeadRow {
      id: number;
      remoteJid?: string | null;
      nome_negocio?: string | null;
      ramo_negocio?: string | null;
      telefone?: string | null;
      opt_out?: boolean | null;
      avaliacao?: string | number | null;
      reviews?: string | number | null;
      created_at?: string | null;
      business_details?: Record<string, unknown> | null;
      instagram?: string | null;
      ig_scoped_id?: string | null;
    }

    const allowFranchises = Boolean(include_franchises);
    let excludedFranchisesCount = 0;
    const targetsRows = ((leads || []) as unknown as ProspecCampaignLeadRow[])
      .filter((l) => !l.opt_out)
      .map((l) => ({
        lead: l,
        targetJid: resolveLeadTargetJid(
          { remoteJid: l.remoteJid, instagram: l.instagram, ig_scoped_id: l.ig_scoped_id },
          channelMode,
        ),
      }))
      .filter((entry): entry is { lead: ProspecCampaignLeadRow; targetJid: string } => Boolean(entry.targetJid))
      .filter(({ lead }) => passesFilters(lead, minReviews, minRating))
      .filter(({ lead }) => {
        if (allowFranchises) return true;
        if (isFranchiseLead(lead).isFranchise) {
          excludedFranchisesCount += 1;
          return false;
        }
        return true;
      })
      .map(({ lead, targetJid }) => ({
        campaign_id: camp.id,
        remote_jid: targetJid,
        nome_negocio: lead.nome_negocio,
        ramo_negocio: lead.ramo_negocio,
        status: "pending",
        priority: computePriority(lead, orderBy, orderDir),
        client_id: ctx.clientId,
      }))
      .sort((a, b) => (b.priority || 0) - (a.priority || 0));

    if (targetsRows.length === 0) {
      await supabase.from("campaigns").delete().eq("id", camp.id).eq("client_id", ctx.clientId);
      const errMsg =
        excludedFranchisesCount > 0
          ? `Nenhum lead válido (${excludedFranchisesCount} franquia(s) excluída(s) por padrão; habilite include_franchises para incluir).`
          : "Nenhum lead válido (todos opt-out ou sem JID)";
      return NextResponse.json({ success: false, error: errMsg }, { status: 400 });
    }

    let tErr: any = null;
    let upsertRes = await supabase.from("campaign_targets").upsert(targetsRows, { onConflict: "campaign_id,remote_jid", ignoreDuplicates: true });
    tErr = upsertRes.error;
    // Fallback: coluna priority pode não existir se migration não foi rodada.
    // Retry sem priority (default 0) — evita targets fantasma (total_targets=18, 0 reais).
    if (tErr && tErr.code === "PGRST204") {
      const fallbackRows = targetsRows.map(({ priority, ...rest }) => rest);
      upsertRes = await supabase.from("campaign_targets").upsert(fallbackRows, { onConflict: "campaign_id,remote_jid", ignoreDuplicates: true });
      tErr = upsertRes.error;
      if (tErr && tErr.code === "PGRST204") {
        console.warn("[prospeccao-sites] migration prospeccao_sites.sql NÃO rodada. Rode no SQL Editor do Supabase.");
      }
    }
    if (tErr) {
      // Insert de targets falhou de verdade — rollback da campanha vazia.
      await supabase.from("campaigns").delete().eq("id", camp.id);
      const msg = tErr.code === "PGRST204"
        ? "Colunas faltando em campaign_targets. Rode migrations/prospeccao_sites.sql no Supabase."
        : `Erro ao inserir targets: ${tErr.message}`;
      return NextResponse.json({ success: false, error: msg }, { status: 500 });
    }

    // Conta targets REAIS no banco (não o length do array JS).
    const { count: realCount } = await supabase
      .from("campaign_targets")
      .select("id", { count: "exact", head: true })
      .eq("campaign_id", camp.id);
    const actualTargets = realCount || 0;
    await supabase.from("campaigns").update({ total_targets: actualTargets }).eq("id", camp.id);

    return NextResponse.json({ success: true, campaign: { ...camp, total_targets: actualTargets } });
  } catch (err: any) {
    return NextResponse.json({ success: false, error: err.message }, { status: 500 });
  }
}