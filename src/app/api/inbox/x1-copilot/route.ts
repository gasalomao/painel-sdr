import { NextRequest, NextResponse } from "next/server";
import { requireClientId } from "@/lib/tenant";
import { supabaseAdmin } from "@/lib/supabase_admin";
import { guardTenantAiQuota } from "@/lib/ai-quota-guard";
import { generateText } from "@/lib/ai-provider";
import { getBrazilPhoneVariants, isInstagramJid, normalizeJid } from "@/lib/jid-utils";
import { resolveContactLead } from "@/lib/inbox/contact-crm";
import { isChatRowInbound } from "@/lib/chat-direction";
import { logTokenUsage } from "@/lib/token-usage";
import { getCachedAgentStaticBundle } from "@/lib/agent-config-cache";
import { getX1CopilotModelSettings, resolveX1CopilotModel } from "@/lib/x1-copilot-model";
import {
  buildX1KnowledgeQuery,
  buildX1SystemPrompt,
  buildX1UserPrompt,
  sanitizeX1Suggestion,
  shouldQueryX1Knowledge,
  X1_DRAFT_MAX_CHARS,
  X1_RAG_MIN_SIMILARITY,
  X1_RAG_TIMEOUT_MS,
  X1_RAG_TOP_K,
  type X1AgentProfile,
  type X1AppointmentRow,
  type X1ChatMessage,
  type X1ContactRow,
  type X1KnowledgeHit,
  type X1SessionData,
  type X1StageRow,
} from "@/lib/x1-copilot-context";

export const dynamic = "force-dynamic";

function cleanStr(v: unknown): string {
  return typeof v === "string" ? v.trim() : "";
}

function parsePositiveInt(v: unknown): number | null {
  const n = Number(v);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

function buildJidCandidates(remoteJid: string): string[] {
  const clean = remoteJid.trim();
  if (!clean) return [];
  // Trap #15: Instagram não gera candidatos WhatsApp (@s.whatsapp.net).
  if (isInstagramJid(clean)) {
    return [normalizeJid(clean) || clean];
  }
  const set = new Set<string>([clean]);
  if (!clean.includes("@g.us") && !clean.includes("@lid")) {
    for (const digits of getBrazilPhoneVariants(clean)) {
      if (digits.length >= 10) {
        set.add(`${digits}@s.whatsapp.net`);
      }
    }
  }
  return Array.from(set);
}

async function runWithTimeout<T>(promise: Promise<T>, timeoutMs: number, fallback: T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<T>((resolve) => {
    timer = setTimeout(() => resolve(fallback), timeoutMs);
    if (typeof timer === "object" && timer !== null && "unref" in timer && typeof timer.unref === "function") {
      timer.unref();
    }
  });
  try {
    return await Promise.race([promise.catch(() => fallback), timeoutPromise]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

async function resolveLeadRow(params: {
  clientId: string;
  remoteJid: string;
  jidCandidates: string[];
  isIg: boolean;
  digits: string;
  contactRow: X1ContactRow | null;
}): Promise<Record<string, unknown> | null> {
  const { clientId, remoteJid, jidCandidates, isIg, digits, contactRow } = params;
  if (!supabaseAdmin) return null;

  // Otimização: se `contacts.lead_id` já está vinculado, busca direto por ID
  // antes de acionar `resolveContactLead` (evita varredura 500 em 500 no IG).
  const directLeadId = parsePositiveInt(contactRow?.lead_id);
  if (directLeadId) {
    try {
      const { data: directLead } = await supabaseAdmin
        .from("leads_extraidos")
        .select("*")
        .eq("client_id", clientId)
        .eq("id", directLeadId)
        .maybeSingle();
      if (directLead) {
        return directLead as Record<string, unknown>;
      }
    } catch {
      // Segue para fallback abaixo
    }
  }

  if (isIg) {
    try {
      const res = await resolveContactLead(supabaseAdmin, clientId, {
        remote_jid: jidCandidates[0] || remoteJid,
        instagram_username: contactRow?.push_name || null,
      });
      if (!res.lead?.id) return null;
      const full = await supabaseAdmin
        .from("leads_extraidos")
        .select("*")
        .eq("client_id", clientId)
        .eq("id", res.lead.id)
        .maybeSingle();
      return (full.data as Record<string, unknown> | null) ?? null;
    } catch {
      return null;
    }
  }

  try {
    const { data: byJid } = await supabaseAdmin
      .from("leads_extraidos")
      .select("*")
      .eq("client_id", clientId)
      .in("remoteJid", jidCandidates)
      .limit(1)
      .maybeSingle();
    if (byJid) return byJid as Record<string, unknown>;
  } catch {
    // Segue para fallback de telefone
  }

  if (digits.length >= 8) {
    try {
      const tail8 = digits.slice(-8);
      const { data: fallbackLead } = await supabaseAdmin
        .from("leads_extraidos")
        .select("*")
        .eq("client_id", clientId)
        .ilike("telefone", `%${tail8}%`)
        .limit(1)
        .maybeSingle();
      return (fallbackLead as Record<string, unknown> | null) ?? null;
    } catch {
      return null;
    }
  }

  return null;
}

interface ResolvedAgentContext {
  agentId: number | null;
  agentConfig: X1AgentProfile | null;
  leadStages: X1StageRow[];
  knowledgeTopics: Array<{ id: string; title: string }>;
}

async function resolveConversationAgent(params: {
  clientId: string;
  sessionRow: X1SessionData | null;
  rawMessages: X1ChatMessage[];
}): Promise<ResolvedAgentContext> {
  const { clientId, sessionRow, rawMessages } = params;
  if (!supabaseAdmin) {
    return { agentId: null, agentConfig: null, leadStages: [], knowledgeTopics: [] };
  }

  // 1. `session.agent_id` → 2. `channel_connections.agent_id` por `(client_id, instance_name)`
  let resolvedAgentId = parsePositiveInt(sessionRow?.agent_id);
  const instanceName =
    cleanStr(sessionRow?.instance_name) ||
    cleanStr(rawMessages.find((m) => cleanStr(m?.instance_name))?.instance_name);

  if (!resolvedAgentId && instanceName) {
    try {
      const { data: connRow } = await supabaseAdmin
        .from("channel_connections")
        .select("agent_id")
        .eq("client_id", clientId)
        .eq("instance_name", instanceName)
        .maybeSingle();
      resolvedAgentId = parsePositiveInt((connRow as { agent_id?: unknown } | null)?.agent_id);
    } catch {
      resolvedAgentId = null;
    }
  }

  if (resolvedAgentId) {
    try {
      const bundle = await getCachedAgentStaticBundle({
        agentId: resolvedAgentId,
        clientId,
      });
      if (bundle?.agentConfig) {
        return {
          agentId: parsePositiveInt(bundle.agentConfig.id) ?? resolvedAgentId,
          agentConfig: bundle.agentConfig as X1AgentProfile,
          leadStages: (bundle.leadStages || []) as X1StageRow[],
          knowledgeTopics: bundle.knowledgeTopics || [],
        };
      }
    } catch {
      // Degradação graciosa: tenta fallback do 1º agente do cliente
    }
  }

  // 3. Fallback determinístico: 1º `agent_settings` do cliente (`order id ASC`)
  try {
    const { data: firstAgentData } = await supabaseAdmin
      .from("agent_settings")
      .select("id, client_id, target_model, name, role, personality, tone, main_prompt, options")
      .eq("client_id", clientId)
      .order("id", { ascending: true })
      .limit(1)
      .maybeSingle();

    const firstAgent = (firstAgentData as (X1AgentProfile & { client_id?: string | null }) | null) ?? null;
    if (!firstAgent) {
      return { agentId: null, agentConfig: null, leadStages: [], knowledgeTopics: [] };
    }

    const fallbackId = parsePositiveInt(firstAgent.id);
    if (!fallbackId) {
      // Degradação graciosa para registros/mocks parciais sem `id`/`options`
      return {
        agentId: null,
        agentConfig: firstAgent,
        leadStages: [],
        knowledgeTopics: [],
      };
    }

    try {
      const bundle = await getCachedAgentStaticBundle({
        agentId: fallbackId,
        clientId,
        preloadedAgentConfig: {
          ...firstAgent,
          id: fallbackId,
          client_id: firstAgent.client_id ?? clientId,
        },
      });
      return {
        agentId: fallbackId,
        agentConfig: (bundle?.agentConfig as X1AgentProfile | null) || firstAgent,
        leadStages: (bundle?.leadStages || []) as X1StageRow[],
        knowledgeTopics: bundle?.knowledgeTopics || [],
      };
    } catch {
      return {
        agentId: fallbackId,
        agentConfig: firstAgent,
        leadStages: [],
        knowledgeTopics: [],
      };
    }
  } catch {
    return { agentId: null, agentConfig: null, leadStages: [], knowledgeTopics: [] };
  }
}

export async function POST(req: NextRequest): Promise<NextResponse> {
  try {
    const auth = await requireClientId(req);
    if (!auth.ok) return auth.response;

    const quota = await guardTenantAiQuota(auth.clientId, auth.isAdmin);
    if (!quota.allowed) {
      return NextResponse.json(
        { ok: false, error: quota.reason || "Cota mensal de IA atingida para esta conta." },
        { status: 429 },
      );
    }

    const body: unknown = await req.json().catch(() => null);
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return NextResponse.json({ ok: false, error: "Corpo JSON inválido." }, { status: 400 });
    }

    // IMPORTANTE: ignora completamente qualquer `model` / `modelRef` enviado no body
    // (resolução de modelo é 100% server-side via `resolveX1CopilotModel`).
    const input = body as Record<string, unknown>;
    const remoteJid = String(input.remoteJid || input.conversationId || "").trim();
    const currentDraft = String(input.draft || "").trim().slice(0, X1_DRAFT_MAX_CHARS);
    const sessionId = typeof input.sessionId === "string" ? input.sessionId.trim().slice(0, 100) : "";

    if (!remoteJid) {
      return NextResponse.json({ ok: false, error: "remoteJid é obrigatório." }, { status: 400 });
    }

    const isIg = isInstagramJid(remoteJid);
    const jidCandidates = buildJidCandidates(remoteJid);
    const digits = isIg ? "" : remoteJid.replace(/@.*$/, "").replace(/\D/g, "");
    const nowIso = new Date().toISOString();

    // 1. Leitura inicial paralela (todas escopadas por `client_id`)
    const [msgsRes, tenantRes, contactRes, sessionByIdRes, apptRes] = await Promise.all([
      supabaseAdmin
        .from("chats_dashboard")
        .select("content, sender_type, is_from_me, created_at, instance_name")
        .eq("client_id", auth.clientId)
        .in("remote_jid", jidCandidates)
        .order("created_at", { ascending: false })
        .limit(15)
        .then(
          (r) => r,
          () => ({ data: [] as X1ChatMessage[], error: null }),
        ),
      supabaseAdmin
        .from("clients")
        .select("name")
        .eq("id", auth.clientId)
        .maybeSingle()
        .then(
          (r) => r,
          () => ({ data: null as { name?: string | null } | null, error: null }),
        ),
      supabaseAdmin
        .from("contacts")
        .select("id, lead_id, push_name, phone_number, nome_negocio, remote_jid")
        .eq("client_id", auth.clientId)
        .in("remote_jid", jidCandidates)
        .limit(1)
        .maybeSingle()
        .then(
          (r) => r,
          () => ({ data: null as X1ContactRow | null, error: null }),
        ),
      sessionId
        ? supabaseAdmin
            .from("sessions")
            .select("id, contact_id, agent_id, instance_name, current_stage_id, current_stage, bot_status, variables")
            .eq("id", sessionId)
            .eq("client_id", auth.clientId)
            .maybeSingle()
            .then(
              (r) => r,
              () => ({ data: null as X1SessionData | null, error: null }),
            )
        : Promise.resolve({ data: null as X1SessionData | null, error: null }),
      supabaseAdmin
        .from("appointments")
        .select("title, service_name, start_at, status")
        .eq("client_id", auth.clientId)
        .in("remote_jid", jidCandidates)
        .eq("status", "confirmed")
        .gte("start_at", nowIso)
        .order("start_at", { ascending: true })
        .limit(1)
        .maybeSingle()
        .then(
          (r) => r,
          () => ({ data: null as X1AppointmentRow | null, error: null }),
        ),
      // Aquece cache (30s) das chaves x1_copilot_model em paralelo
      getX1CopilotModelSettings(auth.clientId).catch(() => null),
    ]);

    const rawMessages = Array.isArray(msgsRes?.data) ? (msgsRes.data as X1ChatMessage[]) : [];
    let contactRow = (contactRes?.data as X1ContactRow | null) ?? null;
    let sessionRow = (sessionByIdRes?.data as X1SessionData | null) ?? null;

    // 2. Completa vínculo sessão ↔ contato quando um deles não veio na consulta inicial
    if (!sessionRow && contactRow?.id) {
      try {
        const { data: latestSession } = await supabaseAdmin
          .from("sessions")
          .select("id, contact_id, agent_id, instance_name, current_stage_id, current_stage, bot_status, variables")
          .eq("client_id", auth.clientId)
          .eq("contact_id", contactRow.id)
          .order("last_message_at", { ascending: false })
          .limit(1)
          .maybeSingle();
        sessionRow = (latestSession as X1SessionData | null) ?? null;
      } catch {
        sessionRow = null;
      }
    } else if (sessionRow?.contact_id && !contactRow) {
      try {
        const { data: sessContact } = await supabaseAdmin
          .from("contacts")
          .select("id, lead_id, push_name, phone_number, nome_negocio, remote_jid")
          .eq("client_id", auth.clientId)
          .eq("id", sessionRow.contact_id)
          .maybeSingle();
        contactRow = (sessContact as X1ContactRow | null) ?? null;
      } catch {
        contactRow = null;
      }
    }

    // 3. Resolve dossiê do lead + agente da conversa em paralelo
    const [leadRow, agentCtx] = await Promise.all([
      resolveLeadRow({
        clientId: auth.clientId,
        remoteJid,
        jidCandidates,
        isIg,
        digits,
        contactRow,
      }),
      resolveConversationAgent({
        clientId: auth.clientId,
        sessionRow,
        rawMessages,
      }),
    ]);

    const { agentId, agentConfig, leadStages, knowledgeTopics } = agentCtx;
    const agentOptions =
      agentConfig?.options && typeof agentConfig.options === "object" && !Array.isArray(agentConfig.options)
        ? (agentConfig.options as Record<string, unknown>)
        : {};
    const agentGeminiKey = cleanStr(agentOptions.gemini_api_key) || null;
    const agentOpenRouterKey = cleanStr(agentOptions.openrouter_api_key) || null;
    const agentNvidiaKey = cleanStr(agentOptions.nvidia_api_key) || null;

    const orderedMessages = [...rawMessages]
      .reverse()
      .filter((m) => typeof m?.content === "string" && m.content.trim().length > 0);

    let lastInboundText = "";
    for (let i = orderedMessages.length - 1; i >= 0; i--) {
      const m = orderedMessages[i];
      if (isChatRowInbound(m as { sender_type?: string | null; is_from_me?: boolean | null })) {
        lastInboundText = cleanStr(m.content);
        break;
      }
    }

    // 4. RAG seletivo sob demanda (0 tokens / 0 chamadas quando desnecessário)
    let knowledgeHits: X1KnowledgeHit[] = [];
    if (agentId && shouldQueryX1Knowledge(lastInboundText, currentDraft, knowledgeTopics)) {
      const ragQuery = buildX1KnowledgeQuery(lastInboundText, currentDraft);
      if (ragQuery) {
        knowledgeHits = await runWithTimeout<X1KnowledgeHit[]>(
          (async () => {
            const [{ searchKnowledge }, { getAiKeys }] = await Promise.all([
              import("@/lib/rag"),
              import("@/lib/ai-keys"),
            ]);
            const globalKeys = await getAiKeys().catch(() => null);
            const matches = await searchKnowledge({
              query: ragQuery,
              agentId,
              clientId: auth.clientId,
              apiKey: agentGeminiKey || globalKeys?.gemini || "",
              geminiApiKey: agentGeminiKey,
              openrouterApiKey: agentOpenRouterKey,
              nvidiaApiKey: agentNvidiaKey,
              topK: X1_RAG_TOP_K,
              minSimilarity: X1_RAG_MIN_SIMILARITY,
            });
            return (matches || []).map((m) => ({
              title: m.title,
              content: m.content,
              similarity: m.similarity,
            }));
          })(),
          X1_RAG_TIMEOUT_MS,
          [],
        );
      }
    }

    // 5. Montagem do <system> cacheável por agente + <user> isolado contra prompt-injection
    const tenantName = cleanStr((tenantRes?.data as { name?: string | null } | null)?.name) || null;
    const appointmentRow = (apptRes?.data as X1AppointmentRow | null) ?? null;

    const systemPrompt = buildX1SystemPrompt({
      agent: agentConfig,
      tenantName,
      channel: isIg ? "instagram" : "whatsapp",
    });

    const { userPrompt } = buildX1UserPrompt({
      session: sessionRow,
      leadStages,
      appointment: appointmentRow,
      leadRow,
      contactRow,
      orderedMessages,
      knowledgeHits,
      draft: currentDraft,
    });

    // 6. Resolução determinística do modelo (100% server-side)
    const resolvedModel = await resolveX1CopilotModel({
      clientId: auth.clientId,
      agentTargetModel: agentConfig?.target_model,
    });
    const rawAgentFallback = cleanStr(agentOptions.fallback_model);
    const agentFallbackModel =
      rawAgentFallback && rawAgentFallback !== resolvedModel.modelRef ? rawAgentFallback : null;

    const aiRes = await generateText({
      modelRef: resolvedModel.modelRef,
      fallbackModelRef: agentFallbackModel,
      system: systemPrompt,
      prompt: userPrompt,
      reasoningMode: 0,
      maxOutputTokens: 320,
      temperature: 0.55,
      taskProfile: "fast",
      ...(agentGeminiKey ? { geminiApiKey: agentGeminiKey } : {}),
      ...(agentOpenRouterKey ? { openrouterApiKey: agentOpenRouterKey } : {}),
      ...(agentNvidiaKey ? { nvidiaApiKey: agentNvidiaKey } : {}),
    });

    const suggestion = sanitizeX1Suggestion(aiRes.text, isIg);
    if (!suggestion) {
      return NextResponse.json(
        { ok: false, error: "A IA não retornou sugestão. Tente novamente." },
        { status: 502 },
      );
    }

    const modelUsed = aiRes.modelUsed || aiRes.model || resolvedModel.modelRef;

    if (aiRes.usage) {
      await logTokenUsage({
        source: "agent",
        sourceId: agentId ? String(agentId) : undefined,
        sourceLabel: "Copiloto X1",
        clientId: auth.clientId,
        model: modelUsed,
        provider: aiRes.provider,
        promptTokens: aiRes.usage.promptTokens || 0,
        completionTokens: aiRes.usage.completionTokens || 0,
        totalTokens: aiRes.usage.totalTokens || 0,
        cachedTokens: aiRes.usage.cachedTokens,
        costUsd: aiRes.usage.costUsd,
        metadata: {
          modelSource: resolvedModel.source,
          channel: isIg ? "instagram" : "whatsapp",
          ragHits: knowledgeHits.length,
        },
      }).catch(() => {});
    }

    return NextResponse.json({
      ok: true,
      suggestion,
      model: modelUsed,
      modelSource: resolvedModel.source,
      agentId: agentId ?? null,
    });
  } catch (err: unknown) {
    return NextResponse.json(
      { ok: false, error: err instanceof Error ? err.message : "Erro ao gerar sugestão X1." },
      { status: 500 },
    );
  }
}
