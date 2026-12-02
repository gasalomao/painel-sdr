/**
 * /api/appointments
 *
 *   GET  ?from=YYYY-MM-DD&to=YYYY-MM-DD&status=...&agent_id=...&lead_id=...
 *        → lista agendamentos do tenant no intervalo.
 *
 *   POST { agent_id?, lead_id?, remote_jid, title, start_at, end_at,
 *          service_name?, description?, calendar_id?, sync_google? }
 *        → cria agendamento (manual). Se sync_google=true e agente tem OAuth,
 *          também cria no Google Calendar e grava google_event_id.
 *
 * Multi-tenant: cliente comum vê/cria apenas no próprio client_id.
 * Admin não-impersonando vê tudo.
 */

import { NextRequest, NextResponse } from "next/server";
import { supabaseAdmin } from "@/lib/supabase_admin";
import { isInstanceOwnedByClient, requireClientId } from "@/lib/tenant";
import { cancelCalendarEvent, createCalendarEvent, GoogleCalendarError, hasCalendarConnected } from "@/lib/google-calendar";

export const dynamic = "force-dynamic";

export async function GET(req: NextRequest) {
  const auth = await requireClientId(req);
  if (!auth.ok) return auth.response;
  if (!supabaseAdmin) return NextResponse.json({ ok: false, error: "DB indisponível" }, { status: 500 });

  const sp = req.nextUrl.searchParams;
  const from = sp.get("from");
  const to = sp.get("to");
  const status = sp.get("status");
  const agentId = sp.get("agent_id");
  const leadId = sp.get("lead_id");
  const remoteJid = sp.get("remote_jid");
  const limit = Math.min(Number(sp.get("limit")) || 100, 500);

  const GOOGLE_FIELDS = ", location, attendees, all_day, visibility, color_id, html_link, recurrence, conference_data, organizer_email, google_error";
  const BASE_FIELDS = "id, client_id, agent_id, lead_id, remote_jid, instance_name, google_event_id, calendar_id, title, description, service_name, start_at, end_at, status, reminders_sent, created_by, metadata, cancelled_reason, cancelled_at, completed_at, created_at, updated_at";

  const scope = sp.get("scope");
  const wantAll = scope === "all" && auth.isAdmin && !auth.impersonating;

  const buildQuery = (fields: string) => {
    let query = supabaseAdmin
      .from("appointments")
      .select(fields)
      .order("start_at", { ascending: true })
      .limit(limit);
    if (!wantAll) query = query.eq("client_id", auth.clientId);
    if (from) query = query.gte("start_at", new Date(from).toISOString());
    if (to) query = query.lte("start_at", new Date(to).toISOString());
    if (status) query = query.eq("status", status);
    if (agentId) query = query.eq("agent_id", Number(agentId));
    if (leadId) query = query.eq("lead_id", Number(leadId));
    if (remoteJid) query = query.eq("remote_jid", remoteJid);
    return query;
  };

  // Inclui os campos espelho do Google (location, attendees, recurrence...)
  // pra UI abrir a edição com tudo. Se a migration 007 ainda não rodou,
  // cai pra lista enxuta em vez de quebrar a tela inteira.
  let { data, error } = await buildQuery(BASE_FIELDS + GOOGLE_FIELDS);
  if (error) {
    const msg = String(error.message || "");
    const isSchemaMiss =
      error.code === "PGRST204" ||
      error.code === "42703" ||
      /does not exist/i.test(msg) ||
      /column .* of 'appointments'/i.test(msg) ||
      /Could not find the .* column/i.test(msg);
    if (!isSchemaMiss) return NextResponse.json({ ok: false, error: error.message }, { status: 500 });
    ({ data, error } = await buildQuery(BASE_FIELDS));
  }
  if (error) return NextResponse.json({ ok: false, error: error.message }, { status: 500 });
  return NextResponse.json({ ok: true, appointments: data || [] });
}

export async function POST(req: NextRequest) {
  const auth = await requireClientId(req);
  if (!auth.ok) return auth.response;
  if (!supabaseAdmin) return NextResponse.json({ ok: false, error: "DB indisponível" }, { status: 500 });

  const body = await req.json().catch(() => ({}));
  const {
    agent_id,
    lead_id,
    remote_jid,
    instance_name,
    title,
    description,
    service_name,
    start_at,
    end_at,
    calendar_id,
    sync_google,
    created_by,
    metadata,
    // Campos Google Calendar (espelho)
    location,
    attendees,        // array de { email, displayName? } OU string[]
    all_day,
    visibility,
    color_id,
    recurrence,       // string[] RRULE
    create_meet,      // se true, cria Google Meet
  } = body || {};

  if (!remote_jid || !title || !start_at || !end_at) {
    return NextResponse.json(
      { ok: false, error: "remote_jid, title, start_at e end_at são obrigatórios" },
      { status: 400 }
    );
  }

  const start = new Date(start_at);
  const end = new Date(end_at);
  if (isNaN(start.getTime()) || isNaN(end.getTime())) {
    return NextResponse.json({ ok: false, error: "Datas inválidas" }, { status: 400 });
  }
  if (end <= start) {
    return NextResponse.json({ ok: false, error: "end_at deve ser depois de start_at" }, { status: 400 });
  }
  if (instance_name && !(await isInstanceOwnedByClient(String(instance_name), auth.clientId))) {
    return NextResponse.json({ ok: false, error: "Instância não pertence a este cliente" }, { status: 403 });
  }

  // IDs relacionados também precisam existir no escopo atual. Admin opera outro
  // tenant por impersonação; o papel global não autoriza misturar referências.
  if (agent_id) {
    const { data: ag } = await supabaseAdmin
      .from("agent_settings")
      .select("id")
      .eq("id", Number(agent_id))
      .eq("client_id", auth.clientId)
      .maybeSingle();
    if (!ag) {
      return NextResponse.json({ ok: false, error: "Agente não pertence a este cliente" }, { status: 403 });
    }
  }
  if (lead_id) {
    const { data: ld } = await supabaseAdmin
      .from("leads_extraidos")
      .select("id")
      .eq("id", Number(lead_id))
      .eq("client_id", auth.clientId)
      .maybeSingle();
    if (!ld) {
      return NextResponse.json({ ok: false, error: "Lead não pertence a este cliente" }, { status: 403 });
    }
  }

  let google_event_id: string | null = null;
  let google_error: string | null = null;
  let google_html_link: string | null = null;
  let google_conference_data: any = null;

  // Resolve QUAL agente vai criar o evento no Google. O sistema deve ser
  // espelho do Google: o agendamento manual precisa virar evento no Google
  // sempre que houver um agente conectado. Usa o agente escolhido se ele tem
  // OAuth; senão cai pra QUALQUER agente do tenant com Google conectado.
  let googleAgentId: number | null = agent_id ? Number(agent_id) : null;
  let googleAccountEmail: string | null = null;
  if (sync_google !== false) {
    let chosen = googleAgentId ? await hasCalendarConnected(googleAgentId) : { connected: false } as any;
    if (!chosen.connected) {
      const { data: tenantAgents } = await supabaseAdmin
        .from("agent_settings").select("id").eq("client_id", auth.clientId).order("id");
      for (const a of (tenantAgents || [])) {
        const c = await hasCalendarConnected(a.id);
        if (c.connected) { googleAgentId = a.id; chosen = c; break; }
      }
    }
    googleAccountEmail = chosen.connected ? (chosen.email || null) : null;
    if (!chosen.connected) {
      google_error = "Nenhum agente com Google Calendar conectado — conecte um agente em /agente para o agendamento aparecer no Google.";
      googleAgentId = googleAgentId; // mantém o escolhido pro vínculo local
    }
  }

  // Normaliza attendees pro formato salvo no banco (sempre array de objetos)
  const attendeesJson = (attendees || []).map((a: any) =>
    typeof a === "string" ? { email: a } : { email: a.email, displayName: a.displayName }
  );

  // 1. Insere no DB ANTES de criar no Google Calendar (evita eventos órfãos / convites fantasma em 23505)
  const insertPayload: any = {
    client_id: auth.clientId,
    // Vincula ao agente que vai sincronizar no Google (se houve fallback),
    // pra que PATCH/cancelar/lembrete usem o mesmo agente conectado.
    agent_id: googleAgentId ?? (agent_id ? Number(agent_id) : null),
    lead_id: lead_id ? Number(lead_id) : null,
    remote_jid: String(remote_jid),
    instance_name: instance_name || null,
    location: location || null,
    attendees: attendeesJson,
    all_day: !!all_day,
    visibility: visibility || "default",
    color_id: color_id || null,
    recurrence: recurrence || null,
    html_link: null,
    conference_data: null,
    google_error,
    google_event_id: null,
    calendar_id: calendar_id || "primary",
    title: String(title).slice(0, 500),
    description: description || null,
    service_name: service_name || null,
    start_at: start.toISOString(),
    end_at: end.toISOString(),
    status: "confirmed",
    created_by: created_by || "manual",
    metadata: metadata || {},
  };

  // Helper: tenta o insert com retry progressivo e resiliência total a colunas ausentes
  const insertAppointment = async (initialPayload: Record<string, any>) => {
    let payload = { ...initialPayload };
    for (let attempt = 0; attempt < 10; attempt++) {
      const res = await supabaseAdmin
        .from("appointments")
        .insert(payload)
        .select()
        .single();
      if (!res.error) return res;

      const code = String(res.error.code || "");
      const msg = String(res.error.message || "");
      const isSchemaMiss =
        code === "PGRST204" ||
        code === "42703" ||
        /does not exist/i.test(msg) ||
        /column .* of 'appointments'/i.test(msg) ||
        /Could not find the .* column/i.test(msg);

      if (!isSchemaMiss) return res;

      // Extrai o nome da coluna ausente (ex: google_error)
      const match =
        msg.match(/column (?:[a-zA-Z0-9_]+\.)?["']?([a-zA-Z0-9_]+)["']? does not exist/i) ||
        msg.match(/column ["']?([a-zA-Z0-9_]+)["']? of relation/i) ||
        msg.match(/Could not find the '([a-zA-Z0-9_]+)' column/i);

      if (match && match[1] && match[1] in payload) {
        const missingCol = match[1];
        console.warn(`[appointments POST] Coluna '${missingCol}' ausente em appointments — preservando em metadata.`);
        payload = {
          ...payload,
          metadata: {
            ...(payload.metadata || {}),
            [missingCol]: payload[missingCol],
          },
        };
        delete payload[missingCol];
      } else {
        console.warn(`[appointments POST] Erro de coluna não mapeada: ${msg} — removendo campos Google legados`);
        for (const k of [
          "google_error", "conference_data", "html_link", "recurrence",
          "attendees", "location", "all_day", "visibility", "color_id", "organizer_email",
        ]) {
          delete payload[k];
        }
      }
    }
    return await supabaseAdmin.from("appointments").insert(payload).select().single();
  };

  const { data: insertedRow, error } = await insertAppointment(insertPayload);

  if (error || !insertedRow) {
    // Constraint anti-double-booking: agent_id + start_at conflicting.
    if (error?.code === "23505") {
      return NextResponse.json(
        { ok: false, error: "Este horário já está ocupado para esse agente." },
        { status: 409 }
      );
    }
    return NextResponse.json({ ok: false, error: error?.message || "Erro ao salvar agendamento" }, { status: 500 });
  }

  let finalRow = insertedRow;

  // 2. Sync com Google Calendar após DB persistido (com compensação se atualização falhar)
  if (sync_google !== false && googleAgentId && !google_error) {
    try {
      const ev = await createCalendarEvent({
        agentId: googleAgentId,
        calendarId: calendar_id || "primary",
        title,
        description,
        startAt: start,
        endAt: end,
        location,
        attendees,
        allDay: !!all_day,
        visibility,
        colorId: color_id,
        recurrence,
        createMeet: !!create_meet,
      });
      google_event_id = ev.id || null;
      google_html_link = ev.htmlLink || null;
      google_conference_data = (ev as any).conferenceData || null;
    } catch (e) {
      const err = e instanceof GoogleCalendarError ? e : new Error(String(e));
      google_error = err.message;
      console.warn(`[appointments] Google sync falhou (gravando só local):`, err.message);
    }

    const syncPatch: Record<string, unknown> = {
      google_event_id,
      html_link: google_html_link,
      conference_data: google_conference_data,
      google_error,
    };
    const updateSyncedRow = async (patchObj: Record<string, unknown>) => {
      const p = { ...patchObj };
      for (let i = 0; i < 6; i++) {
        const uRes = await supabaseAdmin!
          .from("appointments")
          .update(p)
          .eq("id", insertedRow.id)
          .eq("client_id", auth.clientId)
          .select()
          .single();
        if (!uRes.error) return uRes;
        const uMsg = String(uRes.error.message || "");
        const uCode = String(uRes.error.code || "");
        const isMiss =
          uCode === "PGRST204" ||
          uCode === "42703" ||
          /does not exist/i.test(uMsg) ||
          /Could not find the .* column/i.test(uMsg);
        if (!isMiss) return uRes;
        const mCol =
          uMsg.match(/column (?:[a-zA-Z0-9_]+\.)?["']?([a-zA-Z0-9_]+)["']? does not exist/i) ||
          uMsg.match(/Could not find the '([a-zA-Z0-9_]+)' column/i);
        if (mCol?.[1] && mCol[1] in p) {
          delete p[mCol[1]];
        } else {
          delete p.google_error;
          delete p.conference_data;
          delete p.html_link;
        }
      }
      return { data: null, error: { message: "update_failed" } };
    };

    const updRes = await updateSyncedRow(syncPatch);
    if (updRes.error && google_event_id) {
      // Compensação: não deixa evento órfão no Google se DB falhou ao gravar vínculo
      try {
        await cancelCalendarEvent(googleAgentId, google_event_id, calendar_id || "primary");
      } catch {
        // non-fatal
      }
    } else if (updRes.data) {
      finalRow = updRes.data;
    }
  }

  return NextResponse.json({ ok: true, appointment: finalRow, google_error, google_account: googleAccountEmail });
}
