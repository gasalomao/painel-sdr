import { NextRequest, NextResponse } from "next/server";
import { supabaseAdmin } from "@/lib/supabase_admin";
import { requireClientId } from "@/lib/tenant";
import { isRealAdminActor } from "@/lib/admin-actor";
import { AUTO_FREE_FAST_MODEL_REF } from "@/lib/ai-smart-free-router";
import { invalidateAgentConfigCache } from "@/lib/agent-config-cache";
import { getBrazilPhoneVariants } from "@/lib/jid-utils";
import {
  checkTenantRateLimit,
  isSiteSellerTenant,
  requireFeatureAccess,
} from "@/lib/saas-limits";
import { guardTenantAiQuota } from "@/lib/ai-quota-guard";
import {
  buildLegacyFollowUpConfigFromStrategy,
  evaluateIntelligentFollowupFull,
  FELIPE_CONSULTIVE_FOLLOWUP_STRATEGY,
  GENERIC_NEUTRAL_FOLLOWUP_STRATEGY,
  loadScheduledCallbackForLead,
  normalizeIntelligentFollowupStrategy,
  readIntelligentFollowupDailyCounters,
  type FollowupChipHealthSnapshot,
  type FollowupHistoryMessage,
} from "@/lib/intelligent-followup";

export const dynamic = "force-dynamic";

const SECRET_OPTION_KEYS = [
  "google_tokens",
  "google_credentials",
  "gemini_api_key",
  "openrouter_api_key",
  "nvidia_api_key",
] as const;

const FOLLOWUP_MODEL_ALLOWLIST = new Set<string>([
  AUTO_FREE_FAST_MODEL_REF,
  "gemini-2.5-flash-lite",
  "gemini-2.5-flash",
  "google/gemini-2.5-flash-lite",
  "google/gemini-2.5-flash",
  "openrouter/free",
]);

function normalizeFollowupModelRef(modelRef: string | undefined): string | undefined {
  const clean = typeof modelRef === "string" ? modelRef.trim() : "";
  if (!clean) return undefined;
  // Corrige typo legado `"auto-free:fast"` para `"auto:free-fast"` (`AUTO_FREE_FAST_MODEL_REF`).
  if (clean.toLowerCase() === "auto-free:fast") return AUTO_FREE_FAST_MODEL_REF;
  return clean;
}

function isFollowupModelAllowed(modelRef: string, agentTargetModel?: unknown): boolean {
  const clean = normalizeFollowupModelRef(modelRef);
  if (!clean) return true;
  if (typeof agentTargetModel === "string" && agentTargetModel.trim() === clean) return true;
  return FOLLOWUP_MODEL_ALLOWLIST.has(clean) || FOLLOWUP_MODEL_ALLOWLIST.has(clean.replace(/^openrouter:/i, ""));
}

function parseAgentId(raw: unknown): number | null {
  const n = Number(raw);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

function expandJidVariants(remoteJid: string): string[] {
  if (!remoteJid || remoteJid.includes("@g.us") || remoteJid.includes("@lid")) {
    return remoteJid ? [remoteJid] : [];
  }
  const set = new Set<string>([remoteJid]);
  for (const digits of getBrazilPhoneVariants(remoteJid)) {
    if (digits.length >= 10) {
      set.add(digits);
      set.add(`${digits}@s.whatsapp.net`);
    }
  }
  return Array.from(set);
}

function normalizeFollowupStepPayload(
  rawSource: Record<string, unknown>,
  body: Record<string, unknown>,
): Record<string, unknown> {
  const merged: Record<string, unknown> = { ...rawSource };

  const postPreview =
    body.post_preview_delays_days !== undefined
      ? body.post_preview_delays_days
      : merged.post_preview_delays_days;
  if (Array.isArray(postPreview)) {
    merged.post_preview_delays_days = postPreview.slice(0, 6);
  }

  const rawSteps = body.steps !== undefined ? body.steps : merged.steps;
  if (typeof rawSteps === "number" && Number.isFinite(rawSteps)) {
    merged.max_attempts = Math.min(6, Math.max(1, Math.floor(rawSteps)));
  } else if (Array.isArray(rawSteps)) {
    const extracted = rawSteps
      .slice(0, 6)
      .map((item) => {
        if (typeof item === "number") return item;
        if (item && typeof item === "object") {
          const obj = item as Record<string, unknown>;
          return Number(obj.delay_days ?? obj.days ?? obj.day);
        }
        return Number(item);
      })
      .filter((n) => Number.isFinite(n) && n >= 1);

    if (extracted.length > 0) {
      if (merged.cold_delays_days === undefined) {
        merged.cold_delays_days = extracted;
      }
      if (merged.max_attempts === undefined) {
        merged.max_attempts = extracted.length;
      }
    }
  }

  return merged;
}

/**
 * POST /api/agent/followup-preview
 * Simulação (dry-run) 100% segura do motor de Follow-up Inteligente de 12 travas.
 * NUNCA envia mensagens no WhatsApp (`whatsappDispatchesExecuted: 0`).
 */
export async function POST(req: NextRequest): Promise<NextResponse> {
  const auth = await requireClientId(req);
  if (!auth.ok) return auth.response;
  const featureBlocked = requireFeatureAccess(auth, "followup");
  if (featureBlocked) return featureBlocked;
  if (!auth.isAdmin) {
    const rl = checkTenantRateLimit(`followup_preview:${auth.clientId}`, 20, 60_000);
    if (!rl.allowed) {
      return NextResponse.json(
        { error: `Muitas simulações em sequência. Aguarde ${rl.retryAfterSec ?? 1}s.` },
        { status: 429 },
      );
    }
  }
  if (!supabaseAdmin) {
    return NextResponse.json({ error: "Banco de dados indisponível." }, { status: 500 });
  }

  try {
    const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body || typeof body !== "object") {
      return NextResponse.json({ error: "Payload JSON inválido." }, { status: 400 });
    }

    const agentId = parseAgentId(body.agent_id);
    if (!agentId) {
      return NextResponse.json({ error: "agent_id é obrigatório e deve ser numérico." }, { status: 400 });
    }

    const { data: agent, error: agentErr } = await supabaseAdmin
      .from("agent_settings")
      .select("id, client_id, name, main_prompt, target_model, options")
      .eq("id", agentId)
      .eq("client_id", auth.clientId)
      .maybeSingle();

    if (agentErr) {
      return NextResponse.json({ error: agentErr.message }, { status: 500 });
    }
    if (!agent) {
      return NextResponse.json({ error: "Agente não encontrado neste cliente." }, { status: 404 });
    }

    const agentOpts = (agent.options && typeof agent.options === "object"
      ? (agent.options as Record<string, unknown>)
      : {});

    const isSiteSeller = isSiteSellerTenant(auth, agentOpts);
    const defaultStrategy = isSiteSeller
      ? FELIPE_CONSULTIVE_FOLLOWUP_STRATEGY
      : GENERIC_NEUTRAL_FOLLOWUP_STRATEGY;

    const rawStrategyBase =
      body.strategy_override && typeof body.strategy_override === "object"
        ? (body.strategy_override as Record<string, unknown>)
        : ((agentOpts.followup_strategy as Record<string, unknown> | undefined) ??
            (defaultStrategy as unknown as Record<string, unknown>));

    const strategy = normalizeIntelligentFollowupStrategy(
      {
        ...normalizeFollowupStepPayload(rawStrategyBase, body),
        ...(body.run_ai === false ? { ai_contextual_enabled: false } : {}),
      },
      { isGenericTenant: !isSiteSeller },
    );
    const normalizedPostModel = normalizeFollowupModelRef(strategy.ai_model);
    if (normalizedPostModel) strategy.ai_model = normalizedPostModel;
    else delete strategy.ai_model;

    const canConfigureModels = await isRealAdminActor(auth);
    if (!canConfigureModels && strategy.ai_model && !isFollowupModelAllowed(strategy.ai_model, agent.target_model)) {
      return NextResponse.json(
        { error: "Modelo de IA fora da allowlist do plano." },
        { status: 403 },
      );
    }
    if (strategy.ai_contextual_enabled && body.run_ai !== false) {
      const quota = await guardTenantAiQuota(auth.clientId, auth.isAdmin);
      if (!quota.allowed) {
        return NextResponse.json(
          { error: quota.reason || "Cota mensal de IA atingida para esta conta." },
          { status: 429 },
        );
      }
    }

    const leadIdNum = Number(body.lead_id);
    const hasLeadId = Number.isSafeInteger(leadIdNum) && leadIdNum > 0;
    let remoteJid = typeof body.remote_jid === "string" ? body.remote_jid.trim() : "";

    let leadRow: Record<string, unknown> | null = null;
    if (hasLeadId) {
      const { data: ld } = await supabaseAdmin
        .from("leads_extraidos")
        .select("*")
        .eq("id", leadIdNum)
        .eq("client_id", auth.clientId)
        .maybeSingle();
      if (ld) {
        leadRow = ld as Record<string, unknown>;
        if (!remoteJid && typeof ld.remoteJid === "string") {
          remoteJid = ld.remoteJid;
        }
      }
    } else if (remoteJid) {
      const variants = expandJidVariants(remoteJid);
      const { data: lds } = await supabaseAdmin
        .from("leads_extraidos")
        .select("*")
        .eq("client_id", auth.clientId)
        .in("remoteJid", variants)
        .limit(1);
      if (Array.isArray(lds) && lds[0]) {
        leadRow = lds[0] as Record<string, unknown>;
      }
    }

    const jidVariants = remoteJid ? expandJidVariants(remoteJid) : [];
    const now = typeof body.now_iso === "string" && !Number.isNaN(new Date(body.now_iso).getTime())
      ? new Date(body.now_iso)
      : new Date();

    let messages: FollowupHistoryMessage[] = Array.isArray(body.messages)
      ? (body.messages as FollowupHistoryMessage[])
      : [];

    if (messages.length === 0 && jidVariants.length > 0) {
      const { data: chatRows } = await supabaseAdmin
        .from("chats_dashboard")
        .select("content, sender_type, is_from_me, created_at, message_id")
        .eq("client_id", auth.clientId)
        .in("remote_jid", jidVariants)
        .order("created_at", { ascending: false })
        .limit(15);
      if (Array.isArray(chatRows)) {
        messages = (chatRows as FollowupHistoryMessage[]).reverse();
      }
    }

    let pushName: string | null = typeof body.push_name === "string" ? body.push_name : null;
    let previewOpenedAt: string | null = null;
    let sessionRow: {
      bot_status?: string | null;
      paused_by?: string | null;
      paused_at?: string | null;
      resume_at?: string | null;
      last_customer_message_at?: string | null;
      ig_window_expires_at?: string | null;
    } | null = null;
    let hasActiveFutureAppointment = false;
    let chipHealth: FollowupChipHealthSnapshot | null = null;
    let instanceName = "";
    const resolvedChannel: "whatsapp" | "instagram" =
      body.channel === "instagram" || remoteJid.startsWith("ig:") ? "instagram" : "whatsapp";

    const { data: connRow } = await supabaseAdmin
      .from("channel_connections")
      .select("instance_name, status")
      .eq("client_id", auth.clientId)
      .eq("agent_id", agentId)
      .limit(1)
      .maybeSingle();

    if (connRow) {
      instanceName = String((connRow as { instance_name?: string }).instance_name || "");
      const status = String((connRow as { status?: string }).status || "").toLowerCase();
      chipHealth = {
        connected: status === "open" || status === "connected",
        reason: status === "open" || status === "connected" ? null : `Instância ${instanceName} desconectada (${status || "desconhecido"}).`,
      };
    }

    if (jidVariants.length > 0) {
      const [contactRes, apptRes] = await Promise.all([
        supabaseAdmin
          .from("contacts")
          .select("id, push_name")
          .eq("client_id", auth.clientId)
          .in("remote_jid", jidVariants)
          .limit(1),
        supabaseAdmin
          .from("appointments")
          .select("id, start_at, status")
          .eq("client_id", auth.clientId)
          .in("remote_jid", jidVariants)
          .eq("status", "confirmed")
          .gt("start_at", now.toISOString())
          .limit(1),
      ]);

      const contact = Array.isArray(contactRes.data) ? (contactRes.data[0] as { id?: string; push_name?: string | null } | undefined) : undefined;
      if (contact?.push_name && !pushName) pushName = contact.push_name;
      hasActiveFutureAppointment = Array.isArray(apptRes.data) && apptRes.data.length > 0;

      if (contact?.id) {
        const { data: sess } = await supabaseAdmin
          .from("sessions")
          .select("bot_status, paused_by, paused_at, resume_at, last_customer_message_at, ig_window_expires_at")
          .eq("client_id", auth.clientId)
          .eq("contact_id", contact.id)
          .order("last_message_at", { ascending: false, nullsFirst: false })
          .limit(1)
          .maybeSingle();
        if (sess) {
          sessionRow = sess as {
            bot_status?: string | null;
            paused_by?: string | null;
            paused_at?: string | null;
            resume_at?: string | null;
            last_customer_message_at?: string | null;
            ig_window_expires_at?: string | null;
          };
        }
      }
    }

    const rawBd =
      leadRow?.business_details && typeof leadRow.business_details === "object"
        ? (leadRow.business_details as Record<string, unknown>)
        : null;
    let bd: Record<string, unknown> | null = rawBd;
    if (rawBd?.preview_tracking && typeof rawBd.preview_tracking === "object") {
      const pt = rawBd.preview_tracking as Record<string, unknown>;
      const firstOpenedRaw =
        pt.first_opened_at ?? pt.firstOpenedAt ?? pt.last_opened_at ?? pt.lastOpenedAt ?? null;
      const openCountRaw = pt.open_count ?? pt.openCount;
      const normalizedOpenCount = Number.isFinite(Number(openCountRaw))
        ? Math.max(0, Math.floor(Number(openCountRaw)))
        : 0;

      if (typeof firstOpenedRaw === "string" && firstOpenedRaw.trim()) {
        previewOpenedAt = firstOpenedRaw.trim();
      }
      bd = {
        ...rawBd,
        preview_tracking: {
          ...pt,
          first_opened_at: previewOpenedAt,
          open_count: normalizedOpenCount,
        },
      };
    }

    const [scheduledCallback, dailyCounters] = await Promise.all([
      remoteJid
        ? loadScheduledCallbackForLead({
            clientId: auth.clientId,
            remoteJid,
            leadId: typeof leadRow?.id === "number" ? leadRow.id : null,
            businessDetails: bd,
          })
        : Promise.resolve(null),
      instanceName
        ? readIntelligentFollowupDailyCounters(auth.clientId, instanceName, now)
        : Promise.resolve({ instanceCount: 0, tenantCount: 0 }),
    ]);

    const attemptsSent = Number.isFinite(Number(body.attempts_sent))
      ? Math.max(0, Math.floor(Number(body.attempts_sent)))
      : 0;

    const evaluation = await evaluateIntelligentFollowupFull({
      clientId: auth.clientId,
      agentName: String(agent.name || "Agente"),
      agentMainPrompt: String(agent.main_prompt || ""),
      agentTargetModel: typeof agent.target_model === "string" ? agent.target_model : null,
      strategy,
      now,
      remoteJid: remoteJid || "5511999990000@s.whatsapp.net",
      channel: resolvedChannel,
      pushName,
      isRegisteredActiveLead: Boolean(leadRow?.id),
      lead: leadRow
        ? {
            id: typeof leadRow.id === "number" ? leadRow.id : null,
            nome_negocio: typeof leadRow.nome_negocio === "string" ? leadRow.nome_negocio : null,
            ramo_negocio: typeof leadRow.ramo_negocio === "string" ? leadRow.ramo_negocio : null,
            categoria: typeof leadRow.categoria === "string" ? leadRow.categoria : null,
            status: typeof leadRow.status === "string" ? leadRow.status : null,
            previa_status: typeof leadRow.previa_status === "string" ? leadRow.previa_status : null,
            link_previa: typeof leadRow.link_previa === "string" ? leadRow.link_previa : null,
            previa_link_enviado_em:
              typeof leadRow.previa_link_enviado_em === "string" ? leadRow.previa_link_enviado_em : null,
            opt_out: Boolean(leadRow.opt_out),
            business_details: bd,
          }
        : null,
      session: sessionRow,
      messages,
      attemptsSent,
      hasActiveFutureAppointment,
      scheduledCallback,
      dailyInstanceCount: dailyCounters.instanceCount,
      dailyTenantCount: dailyCounters.tenantCount,
      chipHealth,
      previewOpenedAt,
      igWindowExpiresAt: sessionRow?.ig_window_expires_at ?? null,
    });

    return NextResponse.json({
      success: true,
      dryRun: true,
      whatsappDispatchesExecuted: 0,
      agentId: agent.id,
      agentName: agent.name,
      strategy,
      evaluation,
    });
  } catch (err: unknown) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Erro ao simular follow-up." },
      { status: 500 },
    );
  }
}

/**
 * PUT /api/agent/followup-preview
 * Salva `options.followup_strategy`, sincroniza `options.follow_up` e persiste `options.mirror_audio_ptt`
 * (default false — somente transcrição) para o agente selecionado no tenant autenticado.
 */
export async function PUT(req: NextRequest): Promise<NextResponse> {
  const auth = await requireClientId(req);
  if (!auth.ok) return auth.response;
  const featureBlocked = requireFeatureAccess(auth, "followup");
  if (featureBlocked) return featureBlocked;
  if (!supabaseAdmin) {
    return NextResponse.json({ error: "Banco de dados indisponível." }, { status: 500 });
  }

  try {
    const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body || typeof body !== "object") {
      return NextResponse.json({ error: "Payload JSON inválido." }, { status: 400 });
    }

    const agentId = parseAgentId(body.agent_id);
    if (!agentId) {
      return NextResponse.json({ error: "agent_id inválido." }, { status: 400 });
    }

    const { data: existing, error: findErr } = await supabaseAdmin
      .from("agent_settings")
      .select("id, client_id, target_model, options")
      .eq("id", agentId)
      .eq("client_id", auth.clientId)
      .maybeSingle();

    if (findErr) {
      return NextResponse.json({ error: findErr.message }, { status: 500 });
    }
    if (!existing) {
      return NextResponse.json({ error: "Agente não encontrado neste cliente." }, { status: 404 });
    }

    const existingOpts =
      existing.options && typeof existing.options === "object"
        ? ({ ...(existing.options as Record<string, unknown>) } as Record<string, unknown>)
        : {};

    const nextOpts: Record<string, unknown> = { ...existingOpts };
    const canConfigureModels = await isRealAdminActor(auth);

    if (
      body.followup_strategy !== undefined ||
      body.post_preview_delays_days !== undefined ||
      body.steps !== undefined
    ) {
      const isSiteSeller = isSiteSellerTenant(auth, existingOpts);
      const defaultStrategy = isSiteSeller
        ? FELIPE_CONSULTIVE_FOLLOWUP_STRATEGY
        : GENERIC_NEUTRAL_FOLLOWUP_STRATEGY;
      const rawBaseStrategy =
        body.followup_strategy && typeof body.followup_strategy === "object"
          ? { ...(body.followup_strategy as Record<string, unknown>) }
          : existingOpts.followup_strategy && typeof existingOpts.followup_strategy === "object"
            ? { ...(existingOpts.followup_strategy as Record<string, unknown>) }
            : ({ ...defaultStrategy } as unknown as Record<string, unknown>);
      if (!isSiteSeller) {
        if (
          rawBaseStrategy.preset === "sites_closer_aula" ||
          rawBaseStrategy.preset === "felipe_consultive"
        ) {
          rawBaseStrategy.preset = "generic_neutral";
        }
        delete rawBaseStrategy.niche_saturday_rules;
        delete rawBaseStrategy.allow_after_human_handoff_post_preview;
        for (const k of Object.keys(rawBaseStrategy)) {
          if (/^post_preview_/i.test(k)) delete rawBaseStrategy[k];
        }
      }
      const mergedStrategy = normalizeFollowupStepPayload(rawBaseStrategy, body);
      if (!isSiteSeller) {
        delete mergedStrategy.post_preview_delays_days;
      }
      const normalized = normalizeIntelligentFollowupStrategy(mergedStrategy, {
        isGenericTenant: !isSiteSeller,
      });
      if (canConfigureModels) {
        const cleanModel = normalizeFollowupModelRef(normalized.ai_model);
        if (cleanModel) {
          normalized.ai_model = cleanModel;
        } else {
          delete normalized.ai_model;
        }
      } else {
        // Segurança SaaS: somente admin real (incluindo impersonando) salva override
        // em `followup_strategy.ai_model`; cliente comum herda o padrão automaticamente.
        delete normalized.ai_model;
      }
      nextOpts.followup_strategy = normalized;
      nextOpts.follow_up = buildLegacyFollowUpConfigFromStrategy(normalized);
    }

    if (typeof body.mirror_audio_ptt === "boolean") {
      nextOpts.mirror_audio_ptt = body.mirror_audio_ptt;
    }

    // Preserva todos os segredos do agente sem sobrescrever nem expor
    for (const key of SECRET_OPTION_KEYS) {
      if (existingOpts[key] !== undefined) {
        nextOpts[key] = existingOpts[key];
      }
    }

    const { error: updateErr } = await supabaseAdmin
      .from("agent_settings")
      .update({ options: nextOpts })
      .eq("id", agentId)
      .eq("client_id", auth.clientId);

    if (updateErr) {
      return NextResponse.json({ error: updateErr.message }, { status: 500 });
    }

    invalidateAgentConfigCache(agentId);

    return NextResponse.json({
      success: true,
      agentId,
      followup_strategy: nextOpts.followup_strategy ?? null,
      mirror_audio_ptt: nextOpts.mirror_audio_ptt === true,
    });
  } catch (err: unknown) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Erro ao salvar estratégia de follow-up." },
      { status: 500 },
    );
  }
}
