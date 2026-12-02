/**
 * /api/instagram/dm-queue — GET | POST
 *
 * Cockpit multi-tenant da Fila DM 1-Clique (Fase 1 — R$ 0, Risco Zero, funciona mesmo antes do App Review):
 *  - GET: lista fila + estatísticas diárias/totais + estado do Instagram Reputation Governor
 *    enriquecendo metadados do lead (source, website, phone).
 *  - POST:
 *      - `enqueue`: enfileira leads (array de leads ou leadIds) com copy Sarah v3
 *      - `generate_copy`: gera copy Sarah v3 + validação anti-spam
 *      - `validate_copy`: valida texto editado pelo operador em tempo real
 *      - `mark_sent`: marca item como enviado, cria contato/sessão `ig-pending:<handle>` (`phone_number: null`),
 *        registra 1ª DM no `chats_dashboard` e move lead novo para `"1ª Msg Enviada"`
 *      - `mark_skipped`: pula item com motivo
 *      - `mark_replied`: registra resposta manual recebida no celular (sacada pré-App Review!),
 *        abre/cria thread `ig-pending:<handle>` no `/chat` e atualiza status para `replied`
 */

import { NextRequest, NextResponse } from "next/server";
import { supabaseAdmin } from "@/lib/supabase_admin";
import { requireClientId } from "@/lib/tenant";
import { INSTAGRAM_PROVIDERS } from "@/lib/providers/types";
import { makeInstagramPendingJid } from "@/lib/jid-utils";
import { normalizeInstagramProfile } from "@/lib/scraper-instagram";
import {
  enqueueInstagramDmLeads,
  evaluateInstagramGovernor,
  generateSarahInstagramInviteCopy,
  getInstagramDmDailyStats,
  listInstagramDmQueue,
  markInstagramDmItemReplied,
  markInstagramDmItemSent,
  markInstagramDmItemSkipped,
  validateInstagramInviteCopy,
  type EnqueueInstagramDmLeadInput,
  type InstagramCopyArchetype,
  type InstagramDmQueueItem,
  type InstagramDmQueueStatus,
} from "@/lib/instagram-outreach";

export const dynamic = "force-dynamic";

interface LeadEnrichmentRow {
  id: number;
  nome_negocio?: string | null;
  ramo_negocio?: string | null;
  endereco?: string | null;
  telefone?: string | null;
  website?: string | null;
  avaliacao?: number | string | null;
  reviews?: number | null;
  instagram?: string | null;
  instagram_confidence?: number | null;
  instagram_source?: string | null;
  status?: string | null;
}

function isMissingColumnError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const e = err as { code?: unknown; message?: unknown };
  const code = String(e.code || "");
  return code === "42703" || code === "PGRST204";
}

function parseArchetype(raw: unknown): InstagramCopyArchetype | undefined {
  if (
    raw === "google_praise" ||
    raw === "missing_google" ||
    raw === "linktree_upgrade" ||
    raw === "site_modernize"
  ) {
    return raw;
  }
  return undefined;
}

function generateGenericInstagramInviteCopy(params: {
  companyName: string;
  archetype?: InstagramCopyArchetype;
  category?: string | null;
  city?: string | null;
  variantSeed?: number;
}): { text: string; archetype: InstagramCopyArchetype } {
  const shortName = String(params.companyName || "").trim() || "vocês";
  const cityTag = params.city ? ` em ${params.city.trim()}` : "";
  const catTag = params.category ? ` (${params.category.trim()})` : "";
  const archetype: InstagramCopyArchetype = params.archetype || "google_praise";
  const variants = [
    `Oi, pessoal da ${shortName}! Vi o perfil de vocês${cityTag}${catTag} e curti muito o trabalho. Como está a demanda de atendimentos por aí hoje?`,
    `Olá! Conheci a ${shortName}${cityTag} e achei muito legal o posicionamento de vocês. Posso te fazer uma pergunta rápida sobre o atendimento de novos clientes?`,
    `Oi! Tudo bem? Encontrei a ${shortName}${cityTag} e vim acompanhar o trabalho de vocês — hoje o atendimento de novos contatos acontece mais por aqui ou WhatsApp?`,
  ];
  const idx =
    typeof params.variantSeed === "number" && Number.isFinite(params.variantSeed)
      ? Math.abs(Math.floor(params.variantSeed)) % variants.length
      : 0;
  return { text: variants[idx], archetype };
}

function parseQueueStatus(raw: string | null): InstagramDmQueueStatus | "all" {
  if (raw === "pending" || raw === "sent" || raw === "skipped" || raw === "replied" || raw === "all") {
    return raw;
  }
  return "pending";
}

function extractHandleFromUrlOrText(raw: string | null | undefined): string | null {
  const normalized = normalizeInstagramProfile(raw || "");
  if (normalized) {
    const m = normalized.match(/instagram\.com\/([a-z0-9._]{1,30})/i);
    if (m?.[1]) return m[1].toLowerCase();
  }
  const clean = String(raw || "").trim().replace(/^@+/, "").toLowerCase();
  if (/^[a-z0-9._]{1,30}$/.test(clean)) return clean;
  return null;
}

async function resolveDefaultInstagramInstance(clientId: string, preferred?: string | null): Promise<{
  instanceName: string;
  agentId: number | null;
  accountAgeDays: number;
  outreachMode: "assisted_1click" | "browser_worker";
}> {
  if (!supabaseAdmin) {
    return { instanceName: preferred || "instagram_1click", agentId: null, accountAgeDays: 90, outreachMode: "assisted_1click" };
  }

  const { data: conns } = await supabaseAdmin
    .from("channel_connections")
    .select("instance_name, agent_id, provider, provider_config, created_at")
    .eq("client_id", clientId)
    .in("provider", [...INSTAGRAM_PROVIDERS])
    .order("created_at", { ascending: true });

  const list = (conns || []) as Array<{
    instance_name: string;
    agent_id?: number | null;
    provider_config?: Record<string, unknown> | null;
  }>;

  const picked =
    (preferred ? list.find((c) => c.instance_name === preferred) : null) || list[0] || null;

  const cfg = picked?.provider_config || {};
  const outreachMode = cfg.outreach_mode === "browser_worker" ? "browser_worker" : "assisted_1click";
  const explicitAge = Number(cfg.account_age_days);
  const accountAgeDays =
    Number.isFinite(explicitAge) && explicitAge >= 0
      ? explicitAge
      : outreachMode === "assisted_1click"
        ? 90
        : 30;

  return {
    instanceName: picked?.instance_name || preferred || "instagram_1click",
    agentId: typeof picked?.agent_id === "number" ? picked.agent_id : null,
    accountAgeDays,
    outreachMode,
  };
}

async function buildQueueStatsAndGovernor(clientId: string) {
  const [connMeta, allItems] = await Promise.all([
    resolveDefaultInstagramInstance(clientId),
    listInstagramDmQueue(clientId, { status: "all", limit: 500 }),
  ]);

  const baseDaily = await getInstagramDmDailyStats(clientId, {
    dailyCap: connMeta.outreachMode === "assisted_1click" ? 25 : 15,
  });

  const governor = evaluateInstagramGovernor({
    accountAgeDays: connMeta.accountAgeDays,
    sentToday: baseDaily.sentToday,
    sentLastHour: baseDaily.sentLastHour,
  });

  const effectiveDailyCap =
    connMeta.outreachMode === "assisted_1click"
      ? Math.max(25, governor.dailyCap)
      : governor.dailyCap;

  let pendingCount = 0;
  let sentCount = 0;
  let repliedCount = 0;
  let skippedCount = 0;
  for (const item of allItems) {
    if (item.status === "pending") pendingCount++;
    else if (item.status === "sent") sentCount++;
    else if (item.status === "replied") repliedCount++;
    else if (item.status === "skipped") skippedCount++;
  }

  return {
    stats: {
      sentToday: baseDaily.sentToday,
      sentLastHour: baseDaily.sentLastHour,
      dailyCap: effectiveDailyCap,
      remainingToday: Math.max(0, effectiveDailyCap - baseDaily.sentToday),
      pendingCount,
      sentCount,
      repliedCount,
      repliedToday: baseDaily.repliedToday,
      skippedCount,
      skippedToday: baseDaily.skippedToday,
    },
    governor,
  };
}

/**
 * Garante contato (`phone_number: null`) + sessão `ig-pending:<handle>` no inbox `/chat`
 * sem nunca tocar em `phone_number` nem sobrescrever dados WhatsApp.
 */
async function ensurePendingInstagramConversation(params: {
  clientId: string;
  item: InstagramDmQueueItem;
  instanceName: string;
  agentId: number | null;
}): Promise<{ sessionJid: string; contactId: string | null; sessionId: string | null }> {
  const { clientId, item, instanceName, agentId } = params;
  const sessionJid = makeInstagramPendingJid(item.ig_username);
  if (!supabaseAdmin) {
    return { sessionJid, contactId: null, sessionId: null };
  }

  const numericLeadId =
    typeof item.lead_id === "number"
      ? item.lead_id
      : typeof item.lead_id === "string" && /^\d+$/.test(item.lead_id)
        ? Number(item.lead_id)
        : null;

  const pushName = item.company_name?.trim()
    ? `${item.company_name.trim()} (@${item.ig_username})`
    : `@${item.ig_username}`;

  // 1) Contact
  let contactId: string | null = null;
  const { data: existingContact } = await supabaseAdmin
    .from("contacts")
    .select("id, lead_id")
    .eq("client_id", clientId)
    .eq("remote_jid", sessionJid)
    .maybeSingle();

  if (existingContact?.id) {
    contactId = String(existingContact.id);
    if (numericLeadId && !existingContact.lead_id) {
      await supabaseAdmin
        .from("contacts")
        .update({ lead_id: numericLeadId, push_name: pushName })
        .eq("id", contactId)
        .eq("client_id", clientId);
    }
  } else {
    const contactInsert: Record<string, unknown> = {
      client_id: clientId,
      remote_jid: sessionJid,
      phone_number: null,
      push_name: pushName,
      channel: "instagram",
      ...(numericLeadId ? { lead_id: numericLeadId } : {}),
    };
    let { data: created, error } = await supabaseAdmin
      .from("contacts")
      .insert(contactInsert)
      .select("id")
      .single();
    if (error && isMissingColumnError(error)) {
      const fb = { ...contactInsert };
      delete fb.channel;
      const retry = await supabaseAdmin.from("contacts").insert(fb).select("id").single();
      created = retry.data;
      error = retry.error;
    }
    if (!error && created?.id) {
      contactId = String(created.id);
    } else {
      const { data: healed } = await supabaseAdmin
        .from("contacts")
        .select("id")
        .eq("client_id", clientId)
        .eq("remote_jid", sessionJid)
        .maybeSingle();
      contactId = healed?.id ? String(healed.id) : null;
    }
  }

  // 2) Session
  let sessionId: string | null = null;
  const nowIso = new Date().toISOString();
  if (contactId) {
    const { data: existingSession } = await supabaseAdmin
      .from("sessions")
      .select("id, variables")
      .eq("client_id", clientId)
      .eq("contact_id", contactId)
      .eq("instance_name", instanceName)
      .maybeSingle();

    if (existingSession?.id) {
      sessionId = String(existingSession.id);
      const prevVars =
        existingSession.variables && typeof existingSession.variables === "object"
          ? (existingSession.variables as Record<string, unknown>)
          : {};
      await supabaseAdmin
        .from("sessions")
        .update({
          last_message_at: nowIso,
          variables: { ...prevVars, channel: "instagram", instagram_username: item.ig_username },
        })
        .eq("id", sessionId)
        .eq("client_id", clientId);
    } else {
      const sessionInsert: Record<string, unknown> = {
        client_id: clientId,
        contact_id: contactId,
        instance_name: instanceName,
        bot_status: "bot_active",
        agent_id: agentId,
        channel: "instagram",
        instagram_username: item.ig_username,
        last_message_at: nowIso,
        variables: { channel: "instagram", instagram_username: item.ig_username },
      };
      let { data: createdSess, error } = await supabaseAdmin
        .from("sessions")
        .insert(sessionInsert)
        .select("id")
        .single();
      if (error && isMissingColumnError(error)) {
        const fb = { ...sessionInsert };
        delete fb.channel;
        delete fb.instagram_username;
        const retry = await supabaseAdmin.from("sessions").insert(fb).select("id").single();
        createdSess = retry.data;
        error = retry.error;
      }
      if (!error && createdSess?.id) {
        sessionId = String(createdSess.id);
      }
    }
  }

  return { sessionJid, contactId, sessionId };
}

async function insertQueueChatMessageSafe(payload: Record<string, unknown>): Promise<void> {
  if (!supabaseAdmin) return;
  const { error } = await supabaseAdmin.from("chats_dashboard").insert(payload);
  if (error && isMissingColumnError(error)) {
    const fb = { ...payload };
    delete fb.channel;
    delete fb.is_from_me;
    await supabaseAdmin.from("chats_dashboard").insert(fb);
  }
}

export async function GET(req: NextRequest): Promise<NextResponse> {
  const auth = await requireClientId(req);
  if (!auth.ok) return auth.response;

  try {
    const sp = req.nextUrl.searchParams;
    const status = parseQueueStatus(sp.get("status"));
    const campaignId = sp.get("campaignId")?.trim() || null;
    const limitParam = Number(sp.get("limit") || "50");
    const limit = Number.isFinite(limitParam) ? Math.max(1, Math.min(200, Math.floor(limitParam))) : 50;

    const [items, { stats, governor }] = await Promise.all([
      listInstagramDmQueue(auth.clientId, { status, campaignId, limit }),
      buildQueueStatsAndGovernor(auth.clientId),
    ]);

    // Enriquecimento em lote com dados extras do lead (source, website, phone) para o Cockpit UI
    const numericLeadIds = Array.from(
      new Set(
        items
          .map((i) => (typeof i.lead_id === "number" ? i.lead_id : Number(i.lead_id)))
          .filter((n) => Number.isInteger(n) && n > 0),
      ),
    );

    const leadMap = new Map<number, LeadEnrichmentRow>();
    if (supabaseAdmin && numericLeadIds.length > 0) {
      const leadRes = await supabaseAdmin
        .from("leads_extraidos")
        .select("id, telefone, website, instagram_source, instagram_confidence")
        .eq("client_id", auth.clientId)
        .in("id", numericLeadIds);
      let leadRows = leadRes.data;

      if (leadRes.error && isMissingColumnError(leadRes.error)) {
        const retry = await supabaseAdmin
          .from("leads_extraidos")
          .select("id, telefone, website")
          .eq("client_id", auth.clientId)
          .in("id", numericLeadIds);
        leadRows = retry.data as typeof leadRows;
      }

      for (const row of (leadRows || []) as LeadEnrichmentRow[]) {
        leadMap.set(row.id, row);
      }
    }

    const enrichedItems = items.map((item) => {
      const lid = typeof item.lead_id === "number" ? item.lead_id : Number(item.lead_id);
      const lead = Number.isInteger(lid) ? leadMap.get(lid) : undefined;
      return {
        ...item,
        source: lead?.instagram_source ?? null,
        confidence: item.confidence ?? lead?.instagram_confidence ?? null,
        website: lead?.website ?? null,
        phone: lead?.telefone ?? null,
      };
    });

    return NextResponse.json({
      ok: true,
      items: enrichedItems,
      stats,
      governor,
    });
  } catch (err) {
    return NextResponse.json(
      { ok: false, error: err instanceof Error ? err.message : "Erro ao carregar fila DM do Instagram." },
      { status: 500 },
    );
  }
}

export async function POST(req: NextRequest): Promise<NextResponse> {
  const auth = await requireClientId(req);
  if (!auth.ok) return auth.response;

  const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
  if (!body || typeof body !== "object") {
    return NextResponse.json({ ok: false, error: "Payload JSON inválido." }, { status: 400 });
  }

  const action = typeof body.action === "string" ? body.action.trim() : "";
  if (!action) {
    return NextResponse.json({ ok: false, error: "Campo action é obrigatório." }, { status: 400 });
  }

  try {
    if (action === "generate_copy") {
      const companyName = String(body.companyName || body.company_name || "").trim() || "Empresa";
      const archetype = parseArchetype(body.archetype);
      const ratingRaw = body.rating !== undefined && body.rating !== null ? Number(body.rating) : null;
      const reviewsRaw =
        body.reviewsCount !== undefined && body.reviewsCount !== null
          ? Number(body.reviewsCount)
          : body.reviews_count !== undefined && body.reviews_count !== null
            ? Number(body.reviews_count)
            : null;
      const category = typeof body.category === "string" ? body.category : null;
      const city = typeof body.city === "string" ? body.city : null;
      const variantSeed =
        typeof body.variantSeed === "number" && Number.isFinite(body.variantSeed)
          ? body.variantSeed
          : Math.floor(Math.random() * 1000);

      const isRealAdmin = Boolean(auth.isAdmin) && !auth.impersonating;
      const generated = isRealAdmin
        ? generateSarahInstagramInviteCopy({
            companyName,
            archetype,
            rating: ratingRaw !== null && Number.isFinite(ratingRaw) ? ratingRaw : null,
            reviewsCount: reviewsRaw !== null && Number.isFinite(reviewsRaw) ? reviewsRaw : null,
            category,
            city,
            variantSeed,
          })
        : generateGenericInstagramInviteCopy({
            companyName,
            archetype,
            category,
            city,
            variantSeed,
          });
      const validation = validateInstagramInviteCopy(generated.text);
      return NextResponse.json({
        ok: true,
        text: generated.text,
        archetype: generated.archetype,
        validation,
      });
    }

    if (action === "validate_copy") {
      const text = typeof body.text === "string" ? body.text : "";
      const validation = validateInstagramInviteCopy(text);
      return NextResponse.json({ ok: true, validation });
    }

    if (action === "enqueue") {
      const archetype = parseArchetype(body.archetype);
      const campaignId = typeof body.campaignId === "string" && body.campaignId.trim() ? body.campaignId.trim() : null;
      const instanceName =
        typeof body.instanceName === "string" && body.instanceName.trim() ? body.instanceName.trim() : null;

      const inputs: EnqueueInstagramDmLeadInput[] = [];

      if (Array.isArray(body.leads)) {
        for (const raw of body.leads) {
          if (!raw || typeof raw !== "object") continue;
          const rec = raw as Record<string, unknown>;
          const igUsername = extractHandleFromUrlOrText(
            String(rec.igUsername || rec.ig_username || rec.instagram || ""),
          );
          if (!igUsername) continue;
          inputs.push({
            leadId:
              typeof rec.leadId === "number" || typeof rec.leadId === "string"
                ? rec.leadId
                : typeof rec.id === "number" || typeof rec.id === "string"
                  ? rec.id
                  : null,
            campaignId: (typeof rec.campaignId === "string" ? rec.campaignId : null) || campaignId,
            instanceName: (typeof rec.instanceName === "string" ? rec.instanceName : null) || instanceName,
            igUsername,
            companyName: String(rec.companyName || rec.company_name || rec.nome_negocio || igUsername),
            city: typeof rec.city === "string" ? rec.city : null,
            category: typeof rec.category === "string" ? rec.category : typeof rec.ramo_negocio === "string" ? rec.ramo_negocio : null,
            rating: typeof rec.rating === "number" ? rec.rating : Number(rec.rating) || null,
            reviewsCount: typeof rec.reviewsCount === "number" ? rec.reviewsCount : Number(rec.reviews_count ?? rec.reviews) || null,
            confidence: typeof rec.confidence === "number" ? rec.confidence : null,
            copyText: typeof rec.copyText === "string" ? rec.copyText : typeof rec.copy_text === "string" ? rec.copy_text : null,
            archetype: parseArchetype(rec.archetype) || archetype,
          });
        }
      }

      if (Array.isArray(body.leadIds) && body.leadIds.length > 0 && supabaseAdmin) {
        const numericIds = body.leadIds
          .map((id) => Number(id))
          .filter((n) => Number.isInteger(n) && n > 0);
        if (numericIds.length > 0) {
          const leadRes = await supabaseAdmin
            .from("leads_extraidos")
            .select("id, nome_negocio, ramo_negocio, endereco, avaliacao, reviews, instagram, instagram_confidence")
            .eq("client_id", auth.clientId)
            .in("id", numericIds);
          let leadRows = leadRes.data;

          if (leadRes.error && isMissingColumnError(leadRes.error)) {
            const retry = await supabaseAdmin
              .from("leads_extraidos")
              .select("id, nome_negocio, ramo_negocio, endereco, avaliacao, reviews, instagram")
              .eq("client_id", auth.clientId)
              .in("id", numericIds);
            leadRows = retry.data as typeof leadRows;
          }

          for (const lead of (leadRows || []) as LeadEnrichmentRow[]) {
            const handle = extractHandleFromUrlOrText(lead.instagram);
            if (!handle) continue;
            const ratingNum = lead.avaliacao !== null && lead.avaliacao !== undefined ? Number(lead.avaliacao) : null;
            inputs.push({
              leadId: lead.id,
              campaignId,
              instanceName,
              igUsername: handle,
              companyName: lead.nome_negocio || handle,
              city: lead.endereco || null,
              category: lead.ramo_negocio || null,
              rating: ratingNum !== null && Number.isFinite(ratingNum) ? ratingNum : null,
              reviewsCount: typeof lead.reviews === "number" ? lead.reviews : null,
              confidence: typeof lead.instagram_confidence === "number" ? lead.instagram_confidence : null,
              archetype,
            });
          }
        }
      }

      if (inputs.length === 0) {
        return NextResponse.json(
          { ok: false, error: "Nenhum lead com @Instagram válido foi encontrado para enfileirar." },
          { status: 400 },
        );
      }

      const isRealAdmin = Boolean(auth.isAdmin) && !auth.impersonating;
      if (!isRealAdmin) {
        for (let i = 0; i < inputs.length; i++) {
          if (!inputs[i].copyText || !String(inputs[i].copyText).trim()) {
            const gen = generateGenericInstagramInviteCopy({
              companyName: inputs[i].companyName || inputs[i].igUsername,
              archetype: inputs[i].archetype,
              category: inputs[i].category,
              city: inputs[i].city,
              variantSeed: i,
            });
            inputs[i].copyText = gen.text;
            inputs[i].archetype = gen.archetype;
          }
        }
      }

      const result = await enqueueInstagramDmLeads(auth.clientId, inputs);
      const { stats, governor } = await buildQueueStatsAndGovernor(auth.clientId);
      return NextResponse.json({
        ok: true,
        inserted: result.inserted,
        skippedDuplicates: result.skippedDuplicates,
        storage: result.storage,
        stats,
        governor,
      });
    }

    if (action === "mark_sent") {
      const itemId = String(body.itemId || body.id || "").trim();
      if (!itemId) {
        return NextResponse.json({ ok: false, error: "itemId é obrigatório." }, { status: 400 });
      }
      const copyText = typeof body.copyText === "string" ? body.copyText.trim() : typeof body.copy_text === "string" ? body.copy_text.trim() : undefined;
      if (copyText) {
        const validation = validateInstagramInviteCopy(copyText);
        if (!validation.ok) {
          return NextResponse.json(
            { ok: false, error: validation.blockingErrors[0] || "Copy inválida para 1ª DM.", validation },
            { status: 400 },
          );
        }
      }

      const connMeta = await resolveDefaultInstagramInstance(
        auth.clientId,
        typeof body.instanceName === "string" ? body.instanceName : null,
      );

      const updated = await markInstagramDmItemSent(auth.clientId, itemId, {
        copyText,
        instanceName: connMeta.instanceName,
      });
      if (!updated) {
        return NextResponse.json({ ok: false, error: "Item não encontrado na fila DM." }, { status: 404 });
      }

      const conv = await ensurePendingInstagramConversation({
        clientId: auth.clientId,
        item: updated,
        instanceName: connMeta.instanceName,
        agentId: connMeta.agentId,
      });

      const nowIso = new Date().toISOString();
      await insertQueueChatMessageSafe({
        client_id: auth.clientId,
        instance_name: connMeta.instanceName,
        message_id: `ig_1click:${updated.id}`,
        remote_jid: conv.sessionJid,
        sender_type: "human",
        is_from_me: true,
        channel: "instagram",
        content: updated.copy_text,
        status_envio: "sent",
        created_at: nowIso,
      });

      // Move lead de "novo" para o slug canônico "primeiro_contato" (preservando etapas já avançadas)
      const numericLeadId =
        typeof updated.lead_id === "number"
          ? updated.lead_id
          : typeof updated.lead_id === "string" && /^\d+$/.test(updated.lead_id)
            ? Number(updated.lead_id)
            : null;
      if (supabaseAdmin && numericLeadId) {
        try {
          const { data: leadRow } = await supabaseAdmin
            .from("leads_extraidos")
            .select("id, status")
            .eq("id", numericLeadId)
            .eq("client_id", auth.clientId)
            .maybeSingle();
          const st = String((leadRow as { status?: string | null } | null)?.status || "").trim().toLowerCase();
          if (!st || st === "novo" || st === "novo_lead" || st === "captado" || st === "pendente") {
            await supabaseAdmin
              .from("leads_extraidos")
              .update({
                status: "primeiro_contato",
                primeiro_contato_at: nowIso,
                primeiro_contato_source: "instagram_dm_1click",
              })
              .eq("id", numericLeadId)
              .eq("client_id", auth.clientId);
          }
        } catch {
          // Não-fatal
        }
      }

      const { stats, governor } = await buildQueueStatsAndGovernor(auth.clientId);
      return NextResponse.json({
        ok: true,
        item: updated,
        sessionJid: conv.sessionJid,
        stats,
        governor,
      });
    }

    if (action === "mark_skipped") {
      const itemId = String(body.itemId || body.id || "").trim();
      if (!itemId) {
        return NextResponse.json({ ok: false, error: "itemId é obrigatório." }, { status: 400 });
      }
      const reason = typeof body.reason === "string" ? body.reason : null;
      const updated = await markInstagramDmItemSkipped(auth.clientId, itemId, reason);
      if (!updated) {
        return NextResponse.json({ ok: false, error: "Item não encontrado na fila DM." }, { status: 404 });
      }
      const { stats, governor } = await buildQueueStatsAndGovernor(auth.clientId);
      return NextResponse.json({ ok: true, item: updated, stats, governor });
    }

    if (action === "mark_replied") {
      const itemId = String(body.itemId || body.id || "").trim();
      if (!itemId) {
        return NextResponse.json({ ok: false, error: "itemId é obrigatório." }, { status: 400 });
      }
      const replyText = typeof body.replyText === "string" ? body.replyText.trim() : typeof body.reply_text === "string" ? body.reply_text.trim() : "";

      const updated = await markInstagramDmItemReplied(auth.clientId, { itemId });
      if (!updated) {
        return NextResponse.json({ ok: false, error: "Item não encontrado na fila DM." }, { status: 404 });
      }

      const connMeta = await resolveDefaultInstagramInstance(auth.clientId, updated.instance_name);
      const conv = await ensurePendingInstagramConversation({
        clientId: auth.clientId,
        item: updated,
        instanceName: connMeta.instanceName,
        agentId: connMeta.agentId,
      });

      const nowIso = new Date().toISOString();
      if (replyText) {
        await insertQueueChatMessageSafe({
          client_id: auth.clientId,
          instance_name: connMeta.instanceName,
          message_id: `ig_manual_reply:${updated.id}:${Date.now()}`,
          remote_jid: conv.sessionJid,
          sender_type: "customer",
          is_from_me: false,
          channel: "instagram",
          content: replyText,
          status_envio: "received",
          created_at: nowIso,
        });
      }

      // Avança etapa do lead se ainda estiver no início do funil
      const numericLeadId =
        typeof updated.lead_id === "number"
          ? updated.lead_id
          : typeof updated.lead_id === "string" && /^\d+$/.test(updated.lead_id)
            ? Number(updated.lead_id)
            : null;
      if (supabaseAdmin && numericLeadId) {
        try {
          const { data: leadRow } = await supabaseAdmin
            .from("leads_extraidos")
            .select("id, status")
            .eq("id", numericLeadId)
            .eq("client_id", auth.clientId)
            .maybeSingle();
          const st = String((leadRow as { status?: string | null } | null)?.status || "").trim().toLowerCase();
          if (!st || st === "novo" || st === "novo_lead" || st === "primeiro_contato" || st === "1ª msg enviada" || st === "1a msg enviada") {
            await supabaseAdmin
              .from("leads_extraidos")
              .update({ status: "interessado" })
              .eq("id", numericLeadId)
              .eq("client_id", auth.clientId);
          }
        } catch {
          // Não-fatal
        }
      }

      const { stats, governor } = await buildQueueStatsAndGovernor(auth.clientId);
      return NextResponse.json({
        ok: true,
        item: updated,
        sessionJid: conv.sessionJid,
        stats,
        governor,
      });
    }

    return NextResponse.json({ ok: false, error: `Ação desconhecida: ${action}` }, { status: 400 });
  } catch (err) {
    return NextResponse.json(
      { ok: false, error: err instanceof Error ? err.message : "Erro ao operar fila DM do Instagram." },
      { status: 500 },
    );
  }
}
