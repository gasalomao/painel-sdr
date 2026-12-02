import { NextRequest, NextResponse } from "next/server";
import { supabaseAdmin as supabase } from "@/lib/supabase_admin";
import { requireClientId } from "@/lib/tenant";
import { isInstagramJid, normalizeJid } from "@/lib/jid-utils";

export const dynamic = "force-dynamic";

/**
 * GET /api/chat/messages?conversationId=...&limit=100
 * Lista mensagens de uma conversa do tenant com isolamento estrito por `client_id`.
 * Trap #16: para Instagram (`ig:*` / `ig-pending:*`), filtra estritamente por `.eq("remote_jid", conversationId)`
 * sem JAMAIS fazer `ilike %cleanPhone%`.
 */
export async function GET(req: NextRequest): Promise<NextResponse> {
  const session = await requireClientId(req);
  if (!session.ok) return session.response;
  if (!supabase) {
    return NextResponse.json({ error: "DB indisponível" }, { status: 500 });
  }

  const sp = req.nextUrl.searchParams;
  const rawConversationId = String(sp.get("conversationId") || sp.get("remoteJid") || "").trim();
  if (!rawConversationId) {
    return NextResponse.json({ error: "conversationId obrigatório" }, { status: 400 });
  }
  const limitParam = Number(sp.get("limit") || "100");
  const limit = Number.isFinite(limitParam) ? Math.max(1, Math.min(300, Math.floor(limitParam))) : 100;

  let query = supabase
    .from("chats_dashboard")
    .select("*")
    .eq("client_id", session.clientId)
    .order("created_at", { ascending: false })
    .limit(limit);

  if (isInstagramJid(rawConversationId)) {
    const exactIgJid = normalizeJid(rawConversationId) || rawConversationId;
    query = query.eq("remote_jid", exactIgJid);
  } else {
    query = query.eq("remote_jid", rawConversationId);
  }

  const { data, error } = await query;
  if (error) {
    return NextResponse.json({ error: "Falha ao listar mensagens" }, { status: 500 });
  }

  const ordered = Array.isArray(data) ? [...data].reverse() : [];
  return NextResponse.json({ success: true, messages: ordered });
}

/**
 * DELETE /api/chat/messages
 * Body: { messageIds?: string[], conversationId?: string, clientId: string }
 * - messageIds: apaga mensagens específicas de uma conversa
 * - conversationId: apaga TODAS as mensagens da conversa + a sessão
 *
 * Auth: verifySession (JWT cookie). RLS scoping via client_id.
 */
export async function DELETE(req: NextRequest) {
  const session = await requireClientId(req);

  try {
    const body = await req.json().catch(() => ({}));
    const { messageIds, conversationId } = body as {
      messageIds?: string[];
      conversationId?: string;
    };

    // SECURITY: escopo vem SÓ da sessão autenticada e ativa — clientId do body é
    // dado do atacante, nunca autoridade de tenant.
    if (!session.ok) {
      return NextResponse.json({ error: "Não autorizado" }, { status: 401 });
    }
    if (!supabase) {
      return NextResponse.json({ error: "DB indisponível" }, { status: 500 });
    }
    const targetClientId = session.clientId;

    if (!messageIds?.length && !conversationId) {
      return NextResponse.json(
        { error: "messageIds ou conversationId obrigatório" },
        { status: 400 }
      );
    }

    // Caso 1: deletar conversa inteira (mensagens + sessão)
    if (conversationId && !messageIds?.length) {
      // Trap #16: para Instagram (`ig:*` / `ig-pending:*`), filtrar ESTRITAMENTE por `.eq("remote_jid", conversationId)` —
      // JAMAIS usar `ilike %cleanPhone%`, que poderia apagar contatos/mensagens WhatsApp por substring numérica!
      if (isInstagramJid(conversationId)) {
        const exactIgJid = normalizeJid(conversationId) || conversationId.trim();
        const { data: igContacts } = await supabase
          .from("contacts")
          .select("id")
          .eq("client_id", targetClientId)
          .eq("remote_jid", exactIgJid);

        const igContactIds = (igContacts || [])
          .map((c) => (c as { id?: string | null }).id)
          .filter((id): id is string => typeof id === "string" && id.length > 0);

        const igSessionIds: string[] = [];
        if (igContactIds.length > 0) {
          const { data: igSessions } = await supabase
            .from("sessions")
            .select("id")
            .eq("client_id", targetClientId)
            .in("contact_id", igContactIds);
          for (const s of igSessions || []) {
            const sid = (s as { id?: string | null }).id;
            if (sid) igSessionIds.push(sid);
          }
        }

        const { error: errIgDash } = await supabase
          .from("chats_dashboard")
          .delete()
          .eq("client_id", targetClientId)
          .eq("remote_jid", exactIgJid);
        if (errIgDash) {
          console.error("[chat/messages] delete IG chats_dashboard error:", errIgDash.message);
          return NextResponse.json({ error: "Falha ao apagar histórico de mensagens" }, { status: 500 });
        }

        if (igSessionIds.length > 0) {
          await supabase
            .from("messages")
            .delete()
            .eq("client_id", targetClientId)
            .in("session_id", igSessionIds);
        }

        if (igContactIds.length > 0) {
          const { error: errIgSess } = await supabase
            .from("sessions")
            .delete()
            .eq("client_id", targetClientId)
            .in("contact_id", igContactIds);
          if (errIgSess) {
            console.error("[chat/messages] delete IG sessions error:", errIgSess.message);
            return NextResponse.json({ error: "Falha ao apagar sessões da conversa" }, { status: 500 });
          }
        }

        return NextResponse.json({
          success: true,
          deleted: { conversationId: exactIgJid, scope: "conversation" },
        });
      }

      const cleanPhone = conversationId.replace(/\D/g, "");
      const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(conversationId);

      const jidSet = new Set<string>();
      if (conversationId) jidSet.add(conversationId);
      if (cleanPhone) {
        jidSet.add(cleanPhone);
        jidSet.add(`${cleanPhone}@s.whatsapp.net`);
        jidSet.add(`${cleanPhone}@c.us`);
        jidSet.add(`phone:${cleanPhone}`);
      }

      const initialJids = Array.from(jidSet);
      const contactIdsSet = new Set<string>();
      const sessionIdsSet = new Set<string>();

      const addContactVariations = (c: { id?: string | null; remote_jid?: string | null; phone_number?: string | null }) => {
        if (c.id) contactIdsSet.add(c.id);
        if (c.remote_jid) jidSet.add(c.remote_jid);
        if (c.phone_number) {
          const rawPhone = c.phone_number.replace(/\D/g, "");
          if (rawPhone) {
            jidSet.add(rawPhone);
            jidSet.add(`${rawPhone}@s.whatsapp.net`);
            jidSet.add(`${rawPhone}@c.us`);
            jidSet.add(`phone:${rawPhone}`);
          }
        }
      };

      // 1. Buscar contatos exatos pelo JID (sessions não possui coluna remote_jid; o vínculo fica em contacts)
      if (initialJids.length > 0) {
        const { data: exactContacts, error: cErr } = await supabase
          .from("contacts")
          .select("id, remote_jid, phone_number")
          .eq("client_id", targetClientId)
          .in("remote_jid", initialJids);
        if (cErr) {
          console.error("[chat/messages] error querying contacts by jid:", cErr.message);
        }
        for (const c of exactContacts || []) addContactVariations(c);
      }

      // 2. Se houver telefone, buscar também contatos equivalentes por phone_number / ilike
      if (cleanPhone && cleanPhone.length >= 8) {
        const { data: matchedContacts } = await supabase
          .from("contacts")
          .select("id, remote_jid, phone_number")
          .eq("client_id", targetClientId)
          .or(`phone_number.ilike.%${cleanPhone}%,remote_jid.ilike.%${cleanPhone}%`);
        for (const c of matchedContacts || []) addContactVariations(c);
      }

      // 3. Se conversationId for UUID, buscar sessão pelo ID válido (e coletar contato vinculado)
      if (isUuid) {
        sessionIdsSet.add(conversationId);
        const { data: sessionById, error: sErr } = await supabase
          .from("sessions")
          .select("id, contact_id, contact:contacts(id, phone_number, remote_jid)")
          .eq("client_id", targetClientId)
          .eq("id", conversationId)
          .maybeSingle();
        if (sErr) {
          console.error("[chat/messages] error querying session by id:", sErr.message);
        }
        if (sessionById) {
          if (sessionById.contact_id) contactIdsSet.add(sessionById.contact_id);
          const contact = sessionById.contact as { id?: string; phone_number?: string; remote_jid?: string } | null;
          if (contact) addContactVariations(contact);
        }
      }

      const allContactIds = Array.from(contactIdsSet).filter(Boolean);
      if (allContactIds.length > 0) {
        const { data: contactSessions } = await supabase
          .from("sessions")
          .select("id")
          .eq("client_id", targetClientId)
          .in("contact_id", allContactIds);
        for (const s of Array.isArray(contactSessions) ? contactSessions : []) {
          if (s.id) sessionIdsSet.add(s.id);
        }
      }

      const allJids = Array.from(jidSet).filter(Boolean);
      const allSessionIds = Array.from(sessionIdsSet).filter(Boolean);

      // 4. Deleta mensagens em chats_dashboard e messages (V2) dentro do tenant
      if (allJids.length > 0) {
        const { error: errMsgs } = await supabase
          .from("chats_dashboard")
          .delete()
          .eq("client_id", targetClientId)
          .in("remote_jid", allJids);
        if (errMsgs) {
          console.error("[chat/messages] delete chats_dashboard error:", errMsgs.message);
          return NextResponse.json({ error: "Falha ao apagar histórico de mensagens" }, { status: 500 });
        }
      }

      if (allSessionIds.length > 0) {
        const { error: errV2 } = await supabase
          .from("messages")
          .delete()
          .eq("client_id", targetClientId)
          .in("session_id", allSessionIds);
        if (errV2) {
          console.error("[chat/messages] delete messages v2 error:", errV2.message);
        }
      }

      // 5. Deleta sessões por contact_id e/ou id dentro do tenant
      if (allContactIds.length > 0) {
        const { error: errSessContact } = await supabase
          .from("sessions")
          .delete()
          .eq("client_id", targetClientId)
          .in("contact_id", allContactIds);
        if (errSessContact) {
          console.error("[chat/messages] delete sessions by contact_id error:", errSessContact.message);
          return NextResponse.json({ error: "Falha ao apagar sessões da conversa" }, { status: 500 });
        }
      }

      if (isUuid) {
        const { error: errSessId } = await supabase
          .from("sessions")
          .delete()
          .eq("client_id", targetClientId)
          .eq("id", conversationId);
        if (errSessId) {
          console.error("[chat/messages] delete session by id error:", errSessId.message);
          return NextResponse.json({ error: "Falha ao apagar sessão" }, { status: 500 });
        }
      }

      return NextResponse.json({
        success: true,
        deleted: { conversationId, scope: "conversation" },
      });
    }

    // Caso 2: deletar mensagens específicas
    const ids = (messageIds || []).filter(Boolean);
    if (!ids.length) {
      return NextResponse.json({ error: "messageIds vazio" }, { status: 400 });
    }

    let targetRows: Array<{ id?: string; message_id?: string | null }> | null = null;
    try {
      const selRes = await supabase
        .from("chats_dashboard")
        .select("id, message_id")
        .eq("client_id", targetClientId)
        .in("id", ids);
      targetRows = (selRes?.data as Array<{ id?: string; message_id?: string | null }> | null) ?? null;
    } catch {
      targetRows = null;
    }

    const { error } = await supabase
      .from("chats_dashboard")
      .delete()
      .eq("client_id", targetClientId)
      .in("id", ids);

    if (error) {
      console.error("[chat/messages] delete error:", error.message);
      return NextResponse.json({ error: "Falha ao apagar mensagens" }, { status: 500 });
    }

    const v2MessageIds = ((targetRows || []) as Array<{ message_id?: string | null }>)
      .map((r) => r.message_id)
      .filter((m): m is string => typeof m === "string" && m.trim().length > 0);
    try {
      await supabase
        .from("messages")
        .delete()
        .eq("client_id", targetClientId)
        .in("id", ids);
      if (v2MessageIds.length > 0) {
        await supabase
          .from("messages")
          .delete()
          .eq("client_id", targetClientId)
          .in("message_id", v2MessageIds);
      }
    } catch {
      // Limpeza secundária na tabela v2 `messages` é best-effort
    }

    return NextResponse.json({
      success: true,
      deleted: { messageIds: ids, scope: "messages" },
    });
  } catch (err) {
    console.error("[chat/messages] API error:", err);
    return NextResponse.json(
      { error: "Erro interno ao apagar mensagens" },
      { status: 500 }
    );
  }
}
