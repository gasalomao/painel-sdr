import { NextRequest, NextResponse } from "next/server";
import { supabaseAdmin as supabase } from "@/lib/supabase_admin";
import { requireClientId } from "@/lib/tenant";
import { isInstagramJid, normalizeJid } from "@/lib/jid-utils";
import { INSTAGRAM_PROVIDERS, WHATSAPP_PROVIDERS } from "@/lib/providers/types";
import {
  pauseSession,
  snoozeSession,
  resumeSession,
  getEffectiveStatus,
  getGlobalPause,
  setGlobalPause,
  clearGlobalPause,
  type SessionRow,
} from "@/lib/bot-status";

async function ensureInstanceOwnership(instanceName: string, clientId: string): Promise<boolean> {
  const { data } = await supabase
    .from("channel_connections")
    .select("client_id")
    .eq("instance_name", instanceName)
    .maybeSingle();
  return data?.client_id === clientId;
}

/**
 * Agent Control — controla pausa/resume da IA.
 *
 * Ações por contato:
 *   pause   → bot_paused (indefinido)
 *   snooze  → human_takeover por durationMinutes (default 60)
 *   resume  → bot_active
 *   check   → estado efetivo atual (com auto-resume se snooze venceu)
 *
 * Ações globais:
 *   global_pause   → pausa TODAS conversas; opcional durationMinutes (default forever)
 *   global_resume  → libera global
 *   global_check   → estado da pausa global
 */
type InstancePauseSummary = {
  instance_name: string;
  provider: string | null;
  status: string | null;
  agent_id: number | null;
  paused: boolean;
  until: string | null;
};

type PausedSessionSummary = {
  id: string;
  instance_name: string;
  agent_id: number | null;
  bot_status: string;
  paused_by: string | null;
  paused_at: string | null;
  resume_at: string | null;
  pause_reason: string | null;
  contact_name: string | null;
  remote_jid: string | null;
  phone_number: string | null;
};

export async function GET(req: NextRequest): Promise<NextResponse> {
  const auth = await requireClientId(req);
  if (!auth.ok) return auth.response;

  try {
    const [connRes, legacyPause, sessionsRes] = await Promise.all([
      supabase
        .from("channel_connections")
        .select("instance_name, provider, status, agent_id")
        .eq("client_id", auth.clientId)
        .order("instance_name", { ascending: true }),
      getGlobalPause(),
      supabase
        .from("sessions")
        .select("id, contact_id, instance_name, bot_status, paused_by, paused_at, resume_at, variables")
        .eq("client_id", auth.clientId)
        .in("bot_status", ["bot_paused", "human_takeover", "paused_manual"])
        .order("paused_at", { ascending: false, nullsFirst: false })
        .limit(50),
    ]);

    if (connRes.error) {
      return NextResponse.json({ error: connRes.error.message }, { status: 500 });
    }
    if (sessionsRes.error) {
      return NextResponse.json({ error: sessionsRes.error.message }, { status: 500 });
    }

    const connections = (connRes.data || []) as Array<{
      instance_name?: string | null;
      provider?: string | null;
      status?: string | null;
      agent_id?: number | null;
    }>;

    const instanceStates: InstancePauseSummary[] = await Promise.all(
      connections
        .filter((c) => typeof c.instance_name === "string" && c.instance_name.trim().length > 0)
        .map(async (c) => {
          const instanceName = String(c.instance_name).trim();
          const state = await getGlobalPause(instanceName);
          return {
            instance_name: instanceName,
            provider: c.provider ?? null,
            status: c.status ?? null,
            agent_id: typeof c.agent_id === "number" ? c.agent_id : null,
            paused: Boolean(state.paused),
            until: state.until ?? null,
          };
        }),
    );

    const instanceAgentMap = new Map<string, number | null>(
      instanceStates.map((i) => [i.instance_name, i.agent_id]),
    );

    const nowMs = Date.now();
    const rawSessions = (sessionsRes.data || []) as Array<{
      id: string;
      contact_id?: string | null;
      instance_name?: string | null;
      bot_status?: string | null;
      paused_by?: string | null;
      paused_at?: string | null;
      resume_at?: string | null;
      variables?: Record<string, unknown> | null;
    }>;

    const activePausedSessions = rawSessions.filter((s) => {
      if (s.bot_status === "human_takeover" && s.resume_at) {
        const resumeMs = new Date(s.resume_at).getTime();
        if (Number.isFinite(resumeMs) && resumeMs <= nowMs) return false;
      }
      return true;
    });

    const contactIds = Array.from(
      new Set(
        activePausedSessions
          .map((s) => s.contact_id)
          .filter((id): id is string => typeof id === "string" && id.length > 0),
      ),
    );

    const contactMap = new Map<
      string,
      { push_name?: string | null; remote_jid?: string | null; phone_number?: string | null }
    >();

    if (contactIds.length > 0) {
      const { data: contacts } = await supabase
        .from("contacts")
        .select("id, push_name, remote_jid, phone_number")
        .eq("client_id", auth.clientId)
        .in("id", contactIds);

      for (const c of (contacts || []) as Array<{
        id: string;
        push_name?: string | null;
        remote_jid?: string | null;
        phone_number?: string | null;
      }>) {
        contactMap.set(c.id, c);
      }
    }

    const pausedSessions: PausedSessionSummary[] = activePausedSessions.map((s) => {
      const contact = s.contact_id ? contactMap.get(s.contact_id) : undefined;
      const vars = s.variables && typeof s.variables === "object" ? s.variables : null;
      const reasonFromVars =
        vars && typeof vars._pause_reason === "string" && vars._pause_reason.trim()
          ? vars._pause_reason.trim()
          : null;
      const instanceName = String(s.instance_name || "");
      return {
        id: s.id,
        instance_name: instanceName,
        agent_id: instanceAgentMap.get(instanceName) ?? null,
        bot_status: String(s.bot_status || "bot_paused"),
        paused_by: s.paused_by ?? null,
        paused_at: s.paused_at ?? null,
        resume_at: s.resume_at ?? null,
        pause_reason: reasonFromVars,
        contact_name: contact?.push_name ?? null,
        remote_jid: contact?.remote_jid ?? null,
        phone_number: contact?.phone_number ?? null,
      };
    });

    const anyInstancePaused = instanceStates.some((i) => i.paused);
    const allInstancesPaused =
      instanceStates.length > 0 ? instanceStates.every((i) => i.paused) : legacyPause.paused;
    const firstUntil =
      instanceStates.find((i) => i.paused && i.until)?.until ?? legacyPause.until ?? null;

    return NextResponse.json({
      success: true,
      ok: true,
      global_pause: {
        paused: legacyPause.paused || anyInstancePaused,
        all_paused: allInstancesPaused,
        until: firstUntil,
        legacy_paused: legacyPause.paused,
        legacy_until: legacyPause.until,
        instances: instanceStates,
      },
      paused_sessions: pausedSessions,
      paused_sessions_count: pausedSessions.length,
    });
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : "Erro ao consultar controle do agente";
    console.error("[Agent Control GET] Erro:", message);
    return NextResponse.json({ error: message }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  try {
    const auth = await requireClientId(req);
    if (!auth.ok) return auth.response;
    const { action, remoteJid, instanceName, durationMinutes } = await req.json();
    if (instanceName && !(await ensureInstanceOwnership(instanceName, auth.clientId))) {
      return NextResponse.json({ error: "Instância não pertence a este cliente" }, { status: 403 });
    }

    if (action === "tenant_global_pause" || action === "tenant_global_resume") {
      const { data: conns, error: connErr } = await supabase
        .from("channel_connections")
        .select("instance_name")
        .eq("client_id", auth.clientId);
      if (connErr) {
        return NextResponse.json({ error: connErr.message }, { status: 500 });
      }
      const names = (conns || [])
        .map((c: { instance_name?: string | null }) =>
          typeof c.instance_name === "string" ? c.instance_name.trim() : "",
        )
        .filter(Boolean);

      if (action === "tenant_global_pause") {
        const results = await Promise.all(
          names.map((inst) =>
            setGlobalPause({
              forever: !durationMinutes,
              durationMinutes: durationMinutes ? Number(durationMinutes) : undefined,
              instance: inst,
            }),
          ),
        );
        return NextResponse.json({
          success: true,
          scope: "tenant",
          paused: names.length > 0,
          instances: results,
        });
      }

      const results = await Promise.all([
        clearGlobalPause(auth.clientId),
        ...names.map((inst) => clearGlobalPause(inst)),
      ]);
      return NextResponse.json({
        success: true,
        scope: "tenant",
        paused: false,
        instances: results.slice(1),
      });
    }

    // ===== AÇÕES "GLOBAIS" — agora SEMPRE ESCOPADAS POR INSTÂNCIA =====
    // Para pausar/retomar a IA, é OBRIGATÓRIO enviar instanceName. Pausar uma
    // instância NÃO silencia outras. Antes uma chave única afetava todas.
    if (action === "global_pause" || action === "global_resume" || action === "global_check") {
      if (!instanceName) {
        return NextResponse.json(
          { error: "instanceName é obrigatório nos comandos global_*. A pausa agora é por instância." },
          { status: 400 }
        );
      }
      if (action === "global_pause") {
        const r = await setGlobalPause({
          forever: !durationMinutes,
          durationMinutes: durationMinutes ? Number(durationMinutes) : undefined,
          instance: instanceName,
        });
        return NextResponse.json({ success: true, scope: "instance", ...r });
      }
      if (action === "global_resume") {
        const r = await clearGlobalPause(instanceName);
        return NextResponse.json({ success: true, scope: "instance", ...r });
      }
      // global_check
      const r = await getGlobalPause(instanceName);
      return NextResponse.json({ success: true, scope: "instance", ...r });
    }

    // ===== AÇÕES POR CONTATO =====
    if (!remoteJid) {
      return NextResponse.json({ error: "remoteJid é obrigatório" }, { status: 400 });
    }

    // 1. Extrai variações do JID / telefone (Trap #18: Instagram usa remote_jid exato e phone_number=null!)
    const isIg = isInstagramJid(remoteJid);
    const normalizedIgJid = isIg ? normalizeJid(remoteJid) || String(remoteJid).trim() : null;
    const cleanPhone = isIg ? "" : remoteJid.replace(/@.*$/, "").replace(/\D/g, "");
    const jids = isIg
      ? Array.from(new Set([String(remoteJid).trim(), normalizedIgJid || ""].filter(Boolean)))
      : Array.from(
          new Set([
            remoteJid,
            cleanPhone ? `${cleanPhone}@s.whatsapp.net` : "",
            cleanPhone ? `${cleanPhone}@c.us` : "",
            cleanPhone,
            cleanPhone ? `phone:${cleanPhone}` : "",
          ])
        ).filter(Boolean);

    // 2. Busca contato por remote_jid (em jids) OU por phone_number (somente WhatsApp)
    let contactQuery = supabase
      .from("contacts")
      .select("id, remote_jid, phone_number")
      .eq("client_id", auth.clientId);

    if (isIg) {
      contactQuery = contactQuery.in("remote_jid", jids);
    } else if (cleanPhone) {
      const safeJids = jids.map((j) => j.replace(/["\\,()]/g, "")).filter(Boolean);
      const safePhone = cleanPhone.replace(/\D/g, "");
      if (safeJids.length > 0 && safePhone) {
        contactQuery = contactQuery.or(`remote_jid.in.(${safeJids.map((j) => `"${j}"`).join(",")}),phone_number.eq.${safePhone}`);
      } else if (safePhone) {
        contactQuery = contactQuery.eq("phone_number", safePhone);
      } else {
        contactQuery = contactQuery.in("remote_jid", jids);
      }
    } else {
      contactQuery = contactQuery.in("remote_jid", jids);
    }

    const { data: contactsList } = await contactQuery.limit(1);
    let contact = contactsList && contactsList.length > 0 ? contactsList[0] : null;

    // Se não encontrou contato existente, tenta criar um novo com tratamento de erro
    if (!contact) {
      const { data: newContact } = await supabase
        .from("contacts")
        .insert({
          client_id: auth.clientId,
          remote_jid: normalizedIgJid || remoteJid,
          phone_number: isIg ? null : cleanPhone || remoteJid,
        })
        .select("id, remote_jid, phone_number")
        .maybeSingle();
      contact = newContact;
    }

    // Resolve a instância do atendimento se não foi enviada (filtrando provider compatível!)
    let targetInstance = instanceName;
    if (!targetInstance && contact) {
      const { data: sessByContact } = await supabase
        .from("sessions")
        .select("instance_name")
        .eq("client_id", auth.clientId)
        .eq("contact_id", contact.id)
        .order("last_message_at", { ascending: false })
        .limit(1);
      targetInstance = sessByContact?.[0]?.instance_name;
    }

    if (!targetInstance) {
      let connQuery = supabase
        .from("channel_connections")
        .select("instance_name")
        .eq("client_id", auth.clientId);
      if (isIg) {
        connQuery = connQuery.in("provider", [...INSTAGRAM_PROVIDERS]);
      } else {
        connQuery = connQuery.or(`provider.is.null,provider.in.(${WHATSAPP_PROVIDERS.join(",")})`);
      }
      const { data: firstConn } = await connQuery.limit(1);
      targetInstance = firstConn?.[0]?.instance_name;
    }

    if (!targetInstance) {
      targetInstance = "default";
    }

    // Busca sessões SOMENTE por contact_id.
    // FIX crítico: sessions NÃO tem coluna remote_jid (migration 005) — o
    // .or("contact_id..., remote_jid.in....") retornava erro do PostgREST
    // (silencioso no supabase-js) e sessionRows vinha SEMPRE vazio. Resultado:
    // pausar uma conversa que nunca recebeu mensagem era um no-op silencioso
    // (IA respondia mesmo pausada) e o insert com remote_jid falhava PGRST204.
    let sessionRows: Array<SessionRow & { contact_id?: string | null }> = [];
    if (contact) {
      const { data } = await supabase
        .from("sessions")
        .select("id, contact_id, instance_name, bot_status, paused_by, paused_at, resume_at")
        .eq("client_id", auth.clientId)
        .eq("contact_id", contact.id)
        .order("last_message_at", { ascending: false, nullsFirst: false })
        .limit(5);
      if (data) sessionRows = data;
    }

    let session = sessionRows && sessionRows.length > 0 ? sessionRows[0] : null;

    if (!session && contact) {
      const { data: newSession } = await supabase
        .from("sessions")
        .insert({
          client_id: auth.clientId,
          contact_id: contact.id,
          instance_name: targetInstance,
          bot_status: "bot_active",
        })
        .select("id, contact_id, instance_name, bot_status, paused_by, paused_at, resume_at")
        .maybeSingle();
      session = newSession;
    }

    const contactId = contact?.id;
    const sessionIds = sessionRows.map((s) => s.id);
    if (session && !sessionIds.includes(session.id)) sessionIds.push(session.id);

    switch (action) {
      case "pause": {
        const now = new Date().toISOString();
        const patch = { bot_status: "bot_paused", paused_by: "human", paused_at: now, resume_at: null };
        
        if (sessionIds.length > 0) {
          await supabase.from("sessions").update(patch).eq("client_id", auth.clientId).in("id", sessionIds);
        }
        if (contactId) {
          await supabase.from("sessions").update(patch).eq("client_id", auth.clientId).eq("contact_id", contactId);
        }

        return NextResponse.json({ success: true, bot_status: "bot_paused", resume_at: null, blocked: true, permanent: true });
      }
      case "close": {
        const now = new Date().toISOString();
        const patch = { bot_status: "closed", paused_by: "human", paused_at: now, resume_at: null };

        if (sessionIds.length > 0) {
          await supabase.from("sessions").update(patch).eq("client_id", auth.clientId).in("id", sessionIds);
        }
        if (contactId) {
          await supabase.from("sessions").update(patch).eq("client_id", auth.clientId).eq("contact_id", contactId);
        }

        return NextResponse.json({ success: true, bot_status: "closed", resume_at: null, blocked: true, permanent: true });
      }
      case "snooze": {
        const minutes = Number(durationMinutes) || 60;
        const now = new Date();
        const resumeAt = new Date(now.getTime() + minutes * 60 * 1000).toISOString();
        const patch = {
          bot_status: "human_takeover",
          paused_by: "human",
          paused_at: now.toISOString(),
          resume_at: resumeAt,
        };

        if (sessionIds.length > 0) {
          await supabase.from("sessions").update(patch).eq("client_id", auth.clientId).in("id", sessionIds);
        }
        if (contactId) {
          await supabase.from("sessions").update(patch).eq("client_id", auth.clientId).eq("contact_id", contactId);
        }

        return NextResponse.json({ success: true, bot_status: "human_takeover", resume_at: resumeAt, minutes, blocked: true, permanent: false });
      }
      case "resume": {
        const patch = {
          bot_status: "bot_active",
          paused_by: null,
          paused_at: null,
          resume_at: null,
        };

        if (sessionIds.length > 0) {
          await supabase.from("sessions").update(patch).eq("client_id", auth.clientId).in("id", sessionIds);
        }
        if (contactId) {
          await supabase.from("sessions").update(patch).eq("client_id", auth.clientId).eq("contact_id", contactId);
        }

        return NextResponse.json({ success: true, bot_status: "bot_active", resume_at: null, blocked: false, permanent: false });
      }
      case "check": {
        const eff = await getEffectiveStatus(session as SessionRow);
        // Reporta a pausa por instância (chave nova) — é o que a UI do chat
        // mostra agora. A chave legada já é considerada dentro de getEffectiveStatus.
        const g = await getGlobalPause(instanceName);
        return NextResponse.json({
          success: true,
          bot_status: eff.status,
          resume_at: eff.resumeAt,
          blocked: !eff.isActive,
          permanent: eff.status === "bot_paused" || String(eff.status) === "paused_manual",
          reason: eff.reason,
          global_paused: g.paused,
          global_paused_until: g.until,
        });
      }
      default:
        return NextResponse.json({ error: "Ação inválida: " + action }, { status: 400 });
    }
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : "Erro interno no controle do agente";
    console.error("[Agent Control] Erro:", message);
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
