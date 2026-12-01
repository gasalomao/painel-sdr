import { NextRequest, NextResponse } from "next/server";
import { supabaseAdmin as supabase } from "@/lib/supabase_admin";
import { requireClientId } from "@/lib/tenant";
import { buildLeadJidCandidates } from "@/lib/jid-utils";

/**
 * Limpa toda a memória de um contato — apaga histórico em ambas tabelas
 * para que a IA volte a conversar do zero, sem contexto algum.
 *
 * Apaga:
 *   - messages (V2)         — fonte do histórico que a IA lê
 *   - chats_dashboard       — fonte do que o painel mostra
 *
 * Reseta na sessão:
 *   - last_message_at = null, unread_count = 0, variables = {}, current_stage_id = null
 *   - estado de pausa (bot_status = "bot_active", paused_by = null, paused_at = null, resume_at = null)
 *   - deduplicação em memória (handledSessionMessages) e resumo de histórico
 */
export async function POST(req: NextRequest) {
  // AUTH + OWNERSHIP: cliente só apaga conversas das próprias instâncias.
  const ctx = await requireClientId(req);
  if (!ctx.ok) return ctx.response;

  try {
    const body = (await req.json()) as {
      remoteJid?: string;
      instanceName?: string;
      resetPreviewAndFollowup?: boolean;
    };
    const { remoteJid, instanceName, resetPreviewAndFollowup } = body;

    if (!remoteJid || !instanceName) {
      return NextResponse.json({ success: false, error: "Missing remoteJid or instanceName" }, { status: 400 });
    }

    // Resolve client_id da instância para isolamento multi-tenant estrito
    const { data: conn } = await supabase
      .from("channel_connections")
      .select("client_id")
      .eq("instance_name", instanceName)
      .maybeSingle();

    if (!ctx.isAdmin && (!conn || conn.client_id !== ctx.clientId)) {
      return NextResponse.json({ success: false, error: "Instância não pertence à sua conta" }, { status: 403 });
    }
    const effectiveClientId = conn?.client_id || ctx.clientId;
    const candidates = buildLeadJidCandidates(remoteJid);

    // 1. Encontrar contato(s) dentro do tenant considerando variantes JID (9º dígito/@lid)
    const { data: contacts } = await supabase
      .from("contacts")
      .select("id")
      .in("remote_jid", candidates)
      .eq("client_id", effectiveClientId);
    const contactIds = Array.from(new Set(((contacts || []) as Array<{ id: string }>).map((c) => c.id).filter(Boolean)));

    let v2Deleted = 0;
    const sessionLockModule = (await import("@/lib/session-lock").catch(() => null)) as
      | { clearSessionHandledMessages?: (key: string) => void }
      | null;

    if (contactIds.length > 0) {
      // 2. Encontrar sessões deste contato no tenant
      const { data: sessions } = await supabase
        .from("sessions")
        .select("id, instance_name")
        .in("contact_id", contactIds)
        .eq("client_id", effectiveClientId);
      const sessionRows = (sessions || []) as Array<{ id: string; instance_name?: string | null }>;
      const sessionIds = sessionRows.map((s) => s.id).filter(Boolean);

      if (sessionIds.length > 0) {
        // 3. Apagar mensagens V2 (que a IA lê como histórico)
        const { error: v2Err, count } = await supabase
          .from("messages")
          .delete({ count: "exact" })
          .in("session_id", sessionIds)
          .eq("client_id", effectiveClientId);
        if (v2Err) {
          console.error("[CLEAR_MEMORY] V2 delete:", v2Err.message);
          return NextResponse.json({ success: false, error: v2Err.message }, { status: 500 });
        }
        v2Deleted = count || 0;

        // 4. Resetar marcadores de atividade, funil e estado de pausa na sessão
        const { error: sessErr } = await supabase
          .from("sessions")
          .update({
            last_message_at: null,
            unread_count: 0,
            variables: {},
            current_stage_id: null,
            bot_status: "bot_active",
            paused_by: null,
            paused_at: null,
            resume_at: null,
          })
          .in("id", sessionIds)
          .eq("client_id", effectiveClientId);
        if (sessErr) {
          console.error("[CLEAR_MEMORY] Session reset:", sessErr.message);
          return NextResponse.json({ success: false, error: sessErr.message }, { status: 500 });
        }

        if (sessionLockModule?.clearSessionHandledMessages) {
          for (const sid of sessionIds) {
            sessionLockModule.clearSessionHandledMessages(sid);
          }
          for (const s of sessionRows) {
            if (s.instance_name) {
              for (const cand of candidates) {
                sessionLockModule.clearSessionHandledMessages(`${s.instance_name}:${cand}`);
              }
            }
          }
        }
      }
    }

    if (sessionLockModule?.clearSessionHandledMessages) {
      for (const cand of candidates) {
        sessionLockModule.clearSessionHandledMessages(`${instanceName}:${cand}`);
        sessionLockModule.clearSessionHandledMessages(`${effectiveClientId}:${cand}`);
      }
    }

    // 5. Apagar do legado chats_dashboard em todo o tenant (cross-instance p/ variantes de JID)
    const { error: legacyErr, count: legacyCount } = await supabase
      .from("chats_dashboard")
      .delete({ count: "exact" })
      .in("remote_jid", candidates)
      .eq("client_id", effectiveClientId);

    // 6. Invalidar cache de resumo de histórico em memória para todas as variantes
    const { invalidateHistorySummary } = await import("@/lib/history-summary");
    for (const cand of candidates) {
      invalidateHistorySummary(effectiveClientId, cand);
    }

    if (legacyErr) {
      console.error("[CLEAR_MEMORY] Erro ao apagar chats_dashboard:", legacyErr);
      return NextResponse.json({ success: false, error: legacyErr.message }, { status: 500 });
    }

    // 7. Opcional: resetar marcos de prévia / follow-up / reunião se solicitado
    if (resetPreviewAndFollowup === true) {
      await Promise.all([
        supabase
          .from("leads_extraidos")
          .update({
            previa_status: null,
            link_previa: null,
            previa_solicitada_em: null,
            previa_ping_enviado_em: null,
            previa_link_enviado_em: null,
            reuniao_agendada_em: null,
            reuniao_horario_confirmado: null,
            reuniao_resumo: null,
          })
          .in("remoteJid", candidates)
          .eq("client_id", effectiveClientId),
        supabase
          .from("followup_targets")
          .update({ status: "cancelled" })
          .in("remote_jid", candidates)
          .eq("client_id", effectiveClientId)
          .in("status", ["pending", "active", "scheduled"]),
        supabase
          .from("agent_followups")
          .update({ status: "cancelled" })
          .in("remote_jid", candidates)
          .eq("client_id", effectiveClientId)
          .in("status", ["pending", "scheduled"]),
      ]).catch((optErr: unknown) => {
        console.warn("[CLEAR_MEMORY] Reset opcional prévia/follow-up:", optErr instanceof Error ? optErr.message : String(optErr));
      });
    }

    return NextResponse.json({
      success: true,
      v2Deleted,
      legacyDeleted: legacyCount || 0,
      message: "Memória limpa. A IA não tem mais contexto deste contato.",
    });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error("[CLEAR_MEMORY] Fatal:", msg);
    return NextResponse.json({ success: false, error: msg }, { status: 500 });
  }
}
