/**
 * POST /api/appointments/[id]/post-call
 *
 * Ações 1-clique pós-reunião de 15 minutos:
 *   - close_won:     Fecha venda, valida CPF/CNPJ, registra fila humana Gov.br,
 *                    enfileira buildStage="production" (desbloqueia formulário + SEO
 *                    e cancela takedown de expiração) e agenda gatilhos D+3 / D+7.
 *   - reschedule:    Marca no-show / recuperação gentil e registra log.
 *   - lost_takedown: Marca status="perdido" e agenda preview_takedown_requested_at.
 *
 * Multi-tenant: escopado por client_id. Ações de sites/produção/Gov.br sites
 * exigem sempre isAdmin real (sem impersonation). Ação close_won genérica
 * exige ao menos feature "proposals" quando não admin.
 */

import { NextRequest, NextResponse } from "next/server";
import { supabaseAdmin } from "@/lib/supabase_admin";
import { requireClientId } from "@/lib/tenant";
import { requireFeatureAccess } from "@/lib/saas-limits";
import { isValidCnpj, isValidCpf } from "@/lib/br-crm-utils";
import { buildLeadJidCandidates } from "@/lib/jid-utils";
import { maskCnpj, maskCpf } from "@/lib/pii";

export const dynamic = "force-dynamic";

export type PostCallAction = "close_won" | "reschedule" | "lost_takedown";

interface PostCallRequestBody {
  action?: unknown;
  cpf?: unknown;
  cnpj?: unknown;
  document?: unknown;
  tier?: unknown;
  recommendedTier?: unknown;
  estimatedValueBrl?: unknown;
  notes?: unknown;
  reason?: unknown;
  promoteToProduction?: unknown;
  sendGovBr?: unknown;
  workflow?: unknown;
  mode?: unknown;
}

interface AppointmentRecord {
  id: string;
  client_id: string;
  lead_id?: number | string | null;
  remote_jid?: string | null;
  status?: string | null;
  metadata?: Record<string, unknown> | null;
}

interface LeadRecord {
  id: number | string;
  client_id: string;
  nome_negocio?: string | null;
  owner_name?: string | null;
  status?: string | null;
  previa_status?: string | null;
  link_previa?: string | null;
  valor_proposta?: number | null;
  business_details?: Record<string, unknown> | null;
}

function asRecord(val: unknown): Record<string, unknown> {
  return val && typeof val === "object" && !Array.isArray(val)
    ? (val as Record<string, unknown>)
    : {};
}

function asArray(val: unknown): Array<Record<string, unknown>> {
  return Array.isArray(val)
    ? val.filter((item): item is Record<string, unknown> => Boolean(item && typeof item === "object" && !Array.isArray(item)))
    : [];
}

function asCleanString(val: unknown): string {
  return typeof val === "string" ? val.trim() : "";
}

function isMissingColumnError(err: { code?: string; message?: string } | null | undefined): boolean {
  if (!err) return false;
  return (
    err.code === "PGRST204" ||
    err.code === "42703" ||
    /does not exist/i.test(String(err.message || "")) ||
    /column .* does not exist/i.test(String(err.message || "")) ||
    /Could not find the .* column/i.test(String(err.message || ""))
  );
}

function validateAndMaskDocument(body: PostCallRequestBody):
  | { ok: true; hasDocument: boolean; documentType: "cpf" | "cnpj" | null; documentMasked: string | null }
  | { ok: false; error: string } {
  const rawCpf = asCleanString(body.cpf);
  const rawCnpj = asCleanString(body.cnpj);
  const rawDoc = asCleanString(body.document);

  if (rawCpf) {
    if (!isValidCpf(rawCpf)) {
      return { ok: false, error: "CPF inválido. Informe os 11 dígitos válidos." };
    }
    return { ok: true, hasDocument: true, documentType: "cpf", documentMasked: maskCpf(rawCpf) };
  }

  if (rawCnpj) {
    if (!isValidCnpj(rawCnpj)) {
      return { ok: false, error: "CNPJ inválido. Informe os 14 dígitos válidos." };
    }
    return { ok: true, hasDocument: true, documentType: "cnpj", documentMasked: maskCnpj(rawCnpj) };
  }

  if (rawDoc) {
    const digits = rawDoc.replace(/\D/g, "");
    if (digits.length === 11) {
      if (!isValidCpf(digits)) {
        return { ok: false, error: "CPF inválido. Informe os 11 dígitos válidos." };
      }
      return { ok: true, hasDocument: true, documentType: "cpf", documentMasked: maskCpf(digits) };
    }
    if (digits.length === 14) {
      if (!isValidCnpj(digits)) {
        return { ok: false, error: "CNPJ inválido. Informe os 14 dígitos válidos." };
      }
      return { ok: true, hasDocument: true, documentType: "cnpj", documentMasked: maskCnpj(digits) };
    }
    return { ok: false, error: "Documento inválido. Informe CPF (11 dígitos) ou CNPJ (14 dígitos)." };
  }

  return { ok: true, hasDocument: false, documentType: null, documentMasked: null };
}

async function loadOwnedAppointment(
  id: string,
  clientId: string,
  isRealAdmin: boolean,
): Promise<AppointmentRecord | null> {
  let query = supabaseAdmin.from("appointments").select("*").eq("id", id);
  if (!isRealAdmin) {
    query = query.eq("client_id", clientId);
  }
  const { data } = await query.maybeSingle();
  if (!data) return null;
  const row = data as AppointmentRecord;
  if (!isRealAdmin && row.client_id !== clientId) {
    return null;
  }
  return row;
}

async function loadLinkedLead(appt: AppointmentRecord): Promise<LeadRecord | null> {
  if (appt.lead_id !== null && appt.lead_id !== undefined && appt.lead_id !== "") {
    const { data } = await supabaseAdmin
      .from("leads_extraidos")
      .select("*")
      .eq("id", appt.lead_id)
      .eq("client_id", appt.client_id)
      .maybeSingle();
    if (data) return data as LeadRecord;
  }

  const remoteJid = asCleanString(appt.remote_jid);
  if (!remoteJid || remoteJid.startsWith("google:") || remoteJid.startsWith("manual:")) {
    return null;
  }

  const candidates = buildLeadJidCandidates(remoteJid);
  if (candidates.length === 0) return null;

  const { data } = await supabaseAdmin
    .from("leads_extraidos")
    .select("*")
    .eq("client_id", appt.client_id)
    .in("remoteJid", candidates)
    .limit(1)
    .maybeSingle();

  return (data as LeadRecord | null) ?? null;
}

async function updateLeadWithFallback(
  leadId: number | string,
  clientId: string,
  payload: Record<string, unknown>,
): Promise<{ error: { message?: string } | null }> {
  const res = await supabaseAdmin
    .from("leads_extraidos")
    .update(payload)
    .eq("id", leadId)
    .eq("client_id", clientId);

  if (!res.error || !isMissingColumnError(res.error)) {
    return { error: res.error };
  }

  const fallback = { ...payload };
  delete fallback.previa_status;
  delete fallback.reuniao_agendada_em;
  delete fallback.valor_proposta;
  const retry = await supabaseAdmin
    .from("leads_extraidos")
    .update(fallback)
    .eq("id", leadId)
    .eq("client_id", clientId);

  return { error: retry.error };
}

export async function POST(
  req: NextRequest,
  context: { params: Promise<{ id: string }> },
): Promise<NextResponse> {
  const auth = await requireClientId(req);
  if (!auth.ok) return auth.response;
  if (!supabaseAdmin) {
    return NextResponse.json({ ok: false, error: "DB indisponível" }, { status: 500 });
  }

  const isRealAdmin = Boolean(auth.isAdmin) && !auth.impersonating;
  const { id } = await context.params;
  if (!id) {
    return NextResponse.json({ ok: false, error: "ID do agendamento obrigatório." }, { status: 400 });
  }

  const rawBody: unknown = await req.json().catch(() => null);
  if (!rawBody || typeof rawBody !== "object" || Array.isArray(rawBody)) {
    return NextResponse.json({ ok: false, error: "Corpo JSON inválido." }, { status: 400 });
  }
  const body = rawBody as PostCallRequestBody;

  const action = asCleanString(body.action) as PostCallAction;
  if (action !== "close_won" && action !== "reschedule" && action !== "lost_takedown") {
    return NextResponse.json(
      { ok: false, error: "Ação pós-reunião inválida. Use close_won, reschedule ou lost_takedown." },
      { status: 400 },
    );
  }

  const appointment = await loadOwnedAppointment(id, auth.clientId, isRealAdmin);
  if (!appointment) {
    return NextResponse.json({ ok: false, error: "Agendamento não encontrado." }, { status: 404 });
  }

  const lead = await loadLinkedLead(appointment);
  const leadBd = asRecord(lead?.business_details);

  const isSiteContext = Boolean(
    lead?.link_previa ||
      leadBd.preview_deployment ||
      leadBd.production_build_queue ||
      leadBd.human_govbr_queue ||
      body.promoteToProduction === true ||
      body.sendGovBr === true ||
      body.workflow === "sites" ||
      body.mode === "sites",
  );

  if (!isRealAdmin) {
    if (action === "lost_takedown" || isSiteContext) {
      return NextResponse.json(
        { ok: false, error: "Ações de sites, produção e Gov.br são restritas ao administrador." },
        { status: 403 },
      );
    }
    if (action === "close_won") {
      const denied = requireFeatureAccess(auth, "proposals");
      if (denied) return denied;
    } else if (action === "reschedule") {
      const denied = requireFeatureAccess(auth, "calendario");
      if (denied) return denied;
    }
  }

  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const apptMeta = asRecord(appointment.metadata);
  const existingLogs = asArray(leadBd.post_call_logs);
  const reasonOrNotes = asCleanString(body.notes) || asCleanString(body.reason) || null;

  if (action === "close_won") {
    const docCheck = validateAndMaskDocument(body);
    if (!docCheck.ok) {
      return NextResponse.json({ ok: false, error: docCheck.error }, { status: 400 });
    }

    const briefingMeta = asRecord(apptMeta.meeting_briefing);
    const commercialMeta = asRecord(briefingMeta.commercialInterest);
    const leadMeta = asRecord(briefingMeta.lead);

    const tier =
      asCleanString(body.tier) ||
      asCleanString(body.recommendedTier) ||
      asCleanString(commercialMeta.recommendedTier) ||
      asCleanString(leadBd.recommended_tier) ||
      "Profissional";

    const rawValue =
      typeof body.estimatedValueBrl === "number" && Number.isFinite(body.estimatedValueBrl)
        ? body.estimatedValueBrl
        : typeof lead?.valor_proposta === "number"
          ? lead.valor_proposta
          : typeof commercialMeta.estimatedValueBrl === "number"
            ? commercialMeta.estimatedValueBrl
            : null;

    const dPlus3At = new Date(nowMs + 3 * 86_400_000).toISOString();
    const dPlus7At = new Date(nowMs + 7 * 86_400_000).toISOString();

    const postSaleSchedule = {
      createdAt: nowIso,
      appointmentId: appointment.id,
      triggers: [
        {
          key: "d3_testimonial_collab",
          dayOffset: 3,
          scheduledFor: dPlus3At,
          status: "scheduled",
          channel: "whatsapp",
          title: "D+3 Depoimento / Vídeo Collab",
        },
        {
          key: "d7_referral_accumulable",
          dayOffset: 7,
          scheduledFor: dPlus7At,
          status: "scheduled",
          channel: "whatsapp",
          title: "D+7 Indicação Acumulável (20% crédito / 10% desconto)",
          creditPercent: 20,
          discountPercent: 10,
        },
      ],
    };

    const existingGovBrQueue = asArray(leadBd.human_govbr_queue);
    const existingProdQueue = asArray(leadBd.production_build_queue);
    const existingDeployment = asRecord(leadBd.preview_deployment);

    const nextGovBrItem = isRealAdmin
      ? {
          id: `govbr-${appointment.id}-${nowMs}`,
          status: "queued_for_human",
          queuedAt: nowIso,
          appointmentId: appointment.id,
          leadId: lead?.id ?? null,
          companyName: lead?.nome_negocio || asCleanString(leadMeta.empresa) || null,
          contactName: lead?.owner_name || asCleanString(leadMeta.nome) || null,
          tier,
          estimatedValueBrl: rawValue,
          documentValidated: docCheck.hasDocument,
          documentType: docCheck.documentType,
          documentMasked: docCheck.documentMasked,
          notes: reasonOrNotes,
        }
      : null;

    const nextProductionJob = isRealAdmin
      ? {
          id: `prod-${appointment.id}-${nowMs}`,
          buildStage: "production" as const,
          status: "queued",
          queuedAt: nowIso,
          appointmentId: appointment.id,
          leadId: lead?.id ?? null,
          tier,
          unlockForm: true,
          fullSeo: true,
          cancelExpirationTakedown: true,
        }
      : null;

    const nextBusinessDetails: Record<string, unknown> = {
      ...leadBd,
      closed_at: nowIso,
      fechado_em: nowIso,
      recommended_tier: tier,
      preview_takedown_requested_at: null,
      post_sale_schedule: postSaleSchedule,
      post_call_logs: [
        ...existingLogs,
        {
          action: "close_won",
          at: nowIso,
          appointmentId: appointment.id,
          tier,
          documentValidated: docCheck.hasDocument,
          documentType: docCheck.documentType,
          notes: reasonOrNotes,
        },
      ],
      ...(Object.keys(existingDeployment).length > 0
        ? {
            preview_deployment: {
              ...existingDeployment,
              expiresAt: null,
              takedownCancelledAt: nowIso,
              takedownProtectedReason: "closed_won",
            },
          }
        : {}),
      ...(nextGovBrItem ? { human_govbr_queue: [...existingGovBrQueue, nextGovBrItem] } : {}),
      ...(nextProductionJob ? { production_build_queue: [...existingProdQueue, nextProductionJob] } : {}),
    };

    const { error: apptUpdErr } = await supabaseAdmin
      .from("appointments")
      .update({
        status: "completed",
        completed_at: nowIso,
        metadata: {
          ...apptMeta,
          post_call_action: "close_won",
          post_call_at: nowIso,
          recommended_tier: tier,
          document_masked: docCheck.documentMasked,
        },
      })
      .eq("id", appointment.id)
      .eq("client_id", appointment.client_id);

    if (apptUpdErr) {
      return NextResponse.json({ ok: false, error: apptUpdErr.message }, { status: 500 });
    }

    if (lead) {
      const leadUpdate = await updateLeadWithFallback(lead.id, appointment.client_id, {
        status: "fechado",
        previa_status: "FECHADO",
        updated_at: nowIso,
        business_details: nextBusinessDetails,
        ...(rawValue !== null ? { valor_proposta: rawValue } : {}),
      });
      if (leadUpdate.error) {
        return NextResponse.json({ ok: false, error: leadUpdate.error.message || "Falha ao atualizar lead." }, { status: 500 });
      }
    }

    return NextResponse.json({
      ok: true,
      action: "close_won",
      appointmentId: appointment.id,
      leadId: lead?.id ?? null,
      status: "fechado",
      previa_status: "FECHADO",
      human_govbr_queue: nextGovBrItem,
      production_build_queue: nextProductionJob,
      post_sale_schedule: postSaleSchedule,
      message: isRealAdmin
        ? "Venda fechada! Contrato Gov.br enfileirado para humano, produção liberada e pós-venda D+3/D+7 agendado."
        : "Venda fechada! Status atualizado e pós-venda D+3/D+7 agendado.",
    });
  }

  if (action === "reschedule") {
    const recoveryPayload = {
      status: "reschedule_pending",
      requestedAt: nowIso,
      appointmentId: appointment.id,
      reason: reasonOrNotes || "Não compareceu / reagendar",
    };

    const { error: apptUpdErr } = await supabaseAdmin
      .from("appointments")
      .update({
        status: "no_show",
        metadata: {
          ...apptMeta,
          post_call_action: "reschedule",
          post_call_at: nowIso,
          reschedule_reason: recoveryPayload.reason,
        },
      })
      .eq("id", appointment.id)
      .eq("client_id", appointment.client_id);

    if (apptUpdErr) {
      return NextResponse.json({ ok: false, error: apptUpdErr.message }, { status: 500 });
    }

    if (lead) {
      const nextPreviaStatus =
        String(lead.previa_status || "").toUpperCase() === "REUNIAO_AGENDADA"
          ? "PREVIA_ENTREGUE"
          : lead.previa_status || null;

      const leadUpdate = await updateLeadWithFallback(lead.id, appointment.client_id, {
        status: "reagendar",
        ...(nextPreviaStatus ? { previa_status: nextPreviaStatus } : {}),
        reuniao_agendada_em: null,
        updated_at: nowIso,
        business_details: {
          ...leadBd,
          post_call_recovery: recoveryPayload,
          post_call_logs: [
            ...existingLogs,
            {
              action: "reschedule",
              at: nowIso,
              appointmentId: appointment.id,
              reason: recoveryPayload.reason,
              recoveryMode: "gentle",
            },
          ],
        },
      });
      if (leadUpdate.error) {
        return NextResponse.json({ ok: false, error: leadUpdate.error.message || "Falha ao atualizar lead." }, { status: 500 });
      }
    }

    return NextResponse.json({
      ok: true,
      action: "reschedule",
      appointmentId: appointment.id,
      leadId: lead?.id ?? null,
      status: "reagendar",
      recovery: recoveryPayload,
      message: "Reunião marcada como não compareceu e lead movido para recuperação gentil.",
    });
  }

  // action === "lost_takedown"
  const { error: apptUpdErr } = await supabaseAdmin
    .from("appointments")
    .update({
      status: "completed",
      completed_at: nowIso,
      metadata: {
        ...apptMeta,
        post_call_action: "lost_takedown",
        post_call_at: nowIso,
        lost_reason: reasonOrNotes,
      },
    })
    .eq("id", appointment.id)
    .eq("client_id", appointment.client_id);

  if (apptUpdErr) {
    return NextResponse.json({ ok: false, error: apptUpdErr.message }, { status: 500 });
  }

  const existingDeployment = asRecord(leadBd.preview_deployment);
  if (lead) {
    const leadUpdate = await updateLeadWithFallback(lead.id, appointment.client_id, {
      status: "perdido",
      previa_status: "PREVIA_ENCERRADA",
      reuniao_agendada_em: null,
      updated_at: nowIso,
      business_details: {
        ...leadBd,
        preview_takedown_requested_at: nowIso,
        lost_at: nowIso,
        lost_reason: reasonOrNotes,
        ...(Object.keys(existingDeployment).length > 0
          ? {
              preview_deployment: {
                ...existingDeployment,
                expiresAt: nowIso,
                takedownRequestedAt: nowIso,
              },
            }
          : {}),
        post_call_logs: [
          ...existingLogs,
          {
            action: "lost_takedown",
            at: nowIso,
            appointmentId: appointment.id,
            preview_takedown_requested_at: nowIso,
            reason: reasonOrNotes,
          },
        ],
      },
    });
    if (leadUpdate.error) {
      return NextResponse.json({ ok: false, error: leadUpdate.error.message || "Falha ao atualizar lead." }, { status: 500 });
    }
  }

  return NextResponse.json({
    ok: true,
    action: "lost_takedown",
    appointmentId: appointment.id,
    leadId: lead?.id ?? null,
    status: "perdido",
    preview_takedown_requested_at: nowIso,
    message: "Lead marcado como perdido e remoção da prévia agendada.",
  });
}
