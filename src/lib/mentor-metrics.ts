import { supabaseAdmin } from "@/lib/supabase_admin";

export interface MentorMetricLeadRow {
  instance_name?: string | null;
  agent_id?: number | null;
  ramo_negocio?: string | null;
  ab_variant?: string | null;
  sent?: boolean;
  responded?: boolean;
  preview_accepted?: boolean;
  preview_delivered?: boolean;
  preview_opened?: boolean;
  closed_won?: boolean;
  revenue_brl?: number | null;
}

export interface MentorRateBucket {
  key: string;
  sent: number;
  responded: number;
  preview_accepted: number;
  preview_delivered: number;
  preview_opened: number;
  closed_won: number;
  revenue_brl: number;
  taxa_resposta_1a_msg: number;
  taxa_aceite_previa: number;
  taxa_entrega_previa: number;
  taxa_abertura_previa: number;
  taxa_fechamento: number;
}

export interface MentorFunnelMetricsSummary {
  overall: MentorRateBucket;
  by_instance: MentorRateBucket[];
  by_niche: MentorRateBucket[];
  by_ab_variant: MentorRateBucket[];
  by_agent: MentorRateBucket[];
}

interface BucketAccumulator {
  sent: number;
  responded: number;
  preview_accepted: number;
  preview_delivered: number;
  preview_opened: number;
  closed_won: number;
  revenue_brl: number;
}

function pct(num: number, den: number): number {
  if (!den || den <= 0) return 0;
  return Number(((num / den) * 100).toFixed(1));
}

export function extractLeadProposalValueBrl(row: Record<string, unknown> | null | undefined): number {
  if (!row) return 0;
  const parseNumeric = (raw: unknown): number => {
    if (typeof raw === "number") return Number.isFinite(raw) && raw > 0 ? raw : 0;
    if (typeof raw === "string") {
      const cleaned = raw.trim().replace(/[R$\s]/g, "");
      if (!cleaned) return 0;
      const normalized =
        cleaned.includes(",") && cleaned.includes(".")
          ? cleaned.replace(/\./g, "").replace(",", ".")
          : cleaned.includes(",")
            ? cleaned.replace(",", ".")
            : cleaned;
      const num = Number(normalized);
      return Number.isFinite(num) && num > 0 ? num : 0;
    }
    return 0;
  };

  const direct = parseNumeric(row.valor_proposta);
  if (direct > 0) return direct;

  const bd = row.business_details;
  if (bd && typeof bd === "object" && !Array.isArray(bd)) {
    const fromBd = parseNumeric((bd as Record<string, unknown>).valor_proposta);
    if (fromBd > 0) return fromBd;
  }
  return 0;
}

function finalizeBucket(key: string, acc: BucketAccumulator): MentorRateBucket {
  return {
    key,
    sent: acc.sent,
    responded: acc.responded,
    preview_accepted: acc.preview_accepted,
    preview_delivered: acc.preview_delivered,
    preview_opened: acc.preview_opened,
    closed_won: acc.closed_won,
    revenue_brl: Number(acc.revenue_brl.toFixed(2)),
    taxa_resposta_1a_msg: pct(acc.responded, acc.sent),
    taxa_aceite_previa: pct(acc.preview_accepted, acc.responded),
    taxa_entrega_previa: pct(acc.preview_delivered, acc.preview_accepted),
    taxa_abertura_previa: pct(acc.preview_opened, acc.preview_delivered),
    taxa_fechamento: pct(acc.closed_won, acc.preview_delivered),
  };
}

function emptyAcc(): BucketAccumulator {
  return {
    sent: 0,
    responded: 0,
    preview_accepted: 0,
    preview_delivered: 0,
    preview_opened: 0,
    closed_won: 0,
    revenue_brl: 0,
  };
}

function accumulateRow(acc: BucketAccumulator, r: MentorMetricLeadRow): void {
  if (r.sent) acc.sent += 1;
  if (r.responded) acc.responded += 1;
  if (r.preview_accepted) acc.preview_accepted += 1;
  if (r.preview_delivered) acc.preview_delivered += 1;
  if (r.preview_opened) acc.preview_opened += 1;
  if (r.closed_won) {
    acc.closed_won += 1;
    const rev = Number(r.revenue_brl || 0);
    if (Number.isFinite(rev) && rev > 0) {
      acc.revenue_brl += rev;
    }
  }
}

function aggregateBy(
  rows: MentorMetricLeadRow[],
  selector: (row: MentorMetricLeadRow) => string
): MentorRateBucket[] {
  const map = new Map<string, BucketAccumulator>();
  for (const r of rows) {
    const key = selector(r);
    const cur = map.get(key) || emptyAcc();
    accumulateRow(cur, r);
    map.set(key, cur);
  }
  return Array.from(map.entries())
    .map(([key, acc]) => finalizeBucket(key, acc))
    .sort((a, b) => b.sent - a.sent);
}

/**
 * Calcula as taxas oficiais do Método Mentor (incluindo abertura de prévia e receita R$):
 * 1. Taxa de resposta à 1ª msg (responded / sent)
 * 2. Taxa de aceite de prévia (preview_accepted / responded)
 * 3. Taxa de entrega de prévia (preview_delivered / preview_accepted)
 * 4. Taxa de abertura de prévia (preview_opened / preview_delivered)
 * 5. Taxa de fechamento (closed_won / preview_delivered) + receita_brl (R$)
 */
export function computeMentorFunnelMetrics(rows: MentorMetricLeadRow[]): MentorFunnelMetricsSummary {
  const totalAcc = emptyAcc();
  for (const r of rows) {
    accumulateRow(totalAcc, r);
  }

  return {
    overall: finalizeBucket("geral", totalAcc),
    by_instance: aggregateBy(rows, (r) => String(r.instance_name || "sem_chip")),
    by_niche: aggregateBy(rows, (r) => String(r.ramo_negocio || "sem_nicho")),
    by_ab_variant: aggregateBy(rows, (r) => String(r.ab_variant || "padrao")),
    by_agent: aggregateBy(rows, (r) => (r.agent_id ? `agente_${r.agent_id}` : "sem_agente")),
  };
}

/**
 * Consolida leads e campanhas reais do tenant nas taxas do Método Mentor + receita em R$.
 */
export async function loadMentorFunnelMetricsForClient(clientId: string): Promise<MentorFunnelMetricsSummary> {
  const rows: MentorMetricLeadRow[] = [];

  try {
    const loadLeads = async (): Promise<Array<Record<string, unknown>>> => {
      const primary = await supabaseAdmin
        .from("leads_extraidos")
        .select("remoteJid, ramo_negocio, status, previa_status, valor_proposta, business_details")
        .eq("client_id", clientId)
        .limit(2000);
      if (!primary.error && Array.isArray(primary.data)) {
        return primary.data as unknown as Array<Record<string, unknown>>;
      }
      const fallback = await supabaseAdmin
        .from("leads_extraidos")
        .select("remoteJid, ramo_negocio, status, previa_status, business_details")
        .eq("client_id", clientId)
        .limit(2000);
      return Array.isArray(fallback.data) ? (fallback.data as unknown as Array<Record<string, unknown>>) : [];
    };

    const loadContacts = async (): Promise<Array<Record<string, unknown>>> => {
      const primary = await supabaseAdmin
        .from("contacts")
        .select("remote_jid, preview_accepted_at, preview_delivered_at, preview_opened_at, preview_open_count, ab_variant")
        .eq("client_id", clientId)
        .limit(2000);
      if (!primary.error && Array.isArray(primary.data)) {
        return primary.data as unknown as Array<Record<string, unknown>>;
      }
      const fallback = await supabaseAdmin
        .from("contacts")
        .select("remote_jid, preview_accepted_at, preview_delivered_at, ab_variant")
        .eq("client_id", clientId)
        .limit(2000);
      return Array.isArray(fallback.data) ? (fallback.data as unknown as Array<Record<string, unknown>>) : [];
    };

    const [{ data: camps }, { data: targets }, leads, contacts] = await Promise.all([
      supabaseAdmin
        .from("campaigns")
        .select("id, instance_name, agent_id")
        .eq("client_id", clientId)
        .limit(200),
      supabaseAdmin
        .from("campaign_targets")
        .select("campaign_id, remote_jid, ramo_negocio, status")
        .eq("client_id", clientId)
        .in("status", ["sent", "delivered", "replied"])
        .limit(2000),
      loadLeads().catch(() => [] as Array<Record<string, unknown>>),
      loadContacts().catch(() => [] as Array<Record<string, unknown>>),
    ]);

    const campMap = new Map<string, { instance_name?: string | null; agent_id?: number | null }>();
    for (const c of (camps || []) as Array<Record<string, unknown>>) {
      if (c?.id) {
        campMap.set(String(c.id), {
          instance_name: (c.instance_name as string | null) ?? null,
          agent_id: c.agent_id ? Number(c.agent_id) : null,
        });
      }
    }

    const leadByJid = new Map<string, Record<string, unknown>>();
    for (const l of leads) {
      if (l?.remoteJid) leadByJid.set(String(l.remoteJid), l);
    }

    const contactByJid = new Map<string, Record<string, unknown>>();
    for (const c of contacts) {
      if (c?.remote_jid) contactByJid.set(String(c.remote_jid), c);
    }

    for (const t of (targets || []) as Array<Record<string, unknown>>) {
      const jid = String(t.remote_jid || "");
      const camp = campMap.get(String(t.campaign_id || ""));
      const l = leadByJid.get(jid);
      const c = contactByJid.get(jid);

      const leadStatus = String(l?.status || "").toLowerCase();
      const previaStatus = String(l?.previa_status || "").toUpperCase();
      const bd =
        l?.business_details && typeof l.business_details === "object" && !Array.isArray(l.business_details)
          ? (l.business_details as Record<string, unknown>)
          : null;
      const previewTrack =
        bd?.preview_tracking && typeof bd.preview_tracking === "object"
          ? (bd.preview_tracking as Record<string, unknown>)
          : null;

      const responded =
        t.status === "replied" ||
        ["em_conversa", "interessado", "previa_aceita", "previa_enviada", "negociacao_x1", "agendado", "fechado"].includes(
          leadStatus
        );
      const previewAccepted =
        Boolean(c?.preview_accepted_at) ||
        ["PREVIA_SOLICITADA", "PRONTO_PARA_ENVIO", "ENVIADA"].includes(previaStatus) ||
        ["previa_aceita", "previa_enviada", "negociacao_x1", "fechado"].includes(leadStatus);
      const previewDelivered =
        Boolean(c?.preview_delivered_at) ||
        previaStatus === "ENVIADA" ||
        ["previa_enviada", "negociacao_x1", "fechado"].includes(leadStatus);
      const previewOpened =
        Boolean(c?.preview_opened_at) ||
        Number(c?.preview_open_count || 0) > 0 ||
        Number(previewTrack?.openCount || 0) > 0 ||
        Boolean(previewTrack?.firstOpenedAt);
      const closedWon = leadStatus === "fechado";
      const revenueBrl = closedWon ? extractLeadProposalValueBrl(l) : 0;

      rows.push({
        instance_name: camp?.instance_name ?? null,
        agent_id: camp?.agent_id ?? null,
        ramo_negocio: (t.ramo_negocio as string | null) || (l?.ramo_negocio as string | null) || null,
        ab_variant: (c?.ab_variant as string | null) ?? null,
        sent: true,
        responded,
        preview_accepted: previewAccepted,
        preview_delivered: previewDelivered,
        preview_opened: previewOpened,
        closed_won: closedWon,
        revenue_brl: revenueBrl,
      });
    }
  } catch { /* non-fatal */ }

  return computeMentorFunnelMetrics(rows);
}
