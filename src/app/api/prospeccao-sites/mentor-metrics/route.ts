import { NextRequest, NextResponse } from "next/server";
import { requireClientId } from "@/lib/tenant";
import { requireFeatureAccess } from "@/lib/saas-limits";
import { loadMentorFunnelMetricsForClient } from "@/lib/mentor-metrics";
import {
  DEFAULT_AB_AUTO_PAUSE_PCT,
  DEFAULT_AB_MIN_SAMPLE,
  type AbVariantKey,
  type CampaignAbConfig,
  type CampaignAbSummary,
  type CampaignAbVariantBucket,
} from "@/lib/campaign-ab-testing";
import { getBrazilPhoneVariants, isInstagramJid } from "@/lib/jid-utils";
import { supabaseAdmin } from "@/lib/supabase_admin";

export const dynamic = "force-dynamic";

function expandJidKeys(raw: string): string[] {
  const clean = String(raw || "").trim();
  if (!clean) return [];
  if (isInstagramJid(clean) || clean.includes("@g.us") || clean.includes("@lid")) {
    return [clean];
  }
  const keys = new Set<string>([clean]);
  for (const digits of getBrazilPhoneVariants(clean)) {
    if (digits.length >= 10) {
      keys.add(digits);
      keys.add(`${digits}@s.whatsapp.net`);
    }
  }
  return Array.from(keys);
}

/**
 * GET /api/prospeccao-sites/mentor-metrics
 * Somente leitura (Admin-only). Consolida métricas do funil e resumo A/B em lote
 * sem mutar `app_settings` e sem fan-out N+1 por campanha.
 */
export async function GET(req: NextRequest): Promise<NextResponse> {
  const auth = await requireClientId(req);
  if (!auth.ok) return auth.response;
  if (!auth.isAdmin || auth.impersonating) {
    return NextResponse.json({ ok: false, error: "Acesso restrito ao administrador." }, { status: 403 });
  }
  const denied = requireFeatureAccess(auth, "prospeccao_sites");
  if (denied) return denied;

  const summary = await loadMentorFunnelMetricsForClient(auth.clientId);
  const abCampaigns: CampaignAbSummary[] = [];

  try {
    const { data: camps } = await supabaseAdmin
      .from("campaigns")
      .select("id, name")
      .eq("client_id", auth.clientId)
      .order("created_at", { ascending: false })
      .limit(30);

    const campList = ((camps || []) as Array<{ id?: string; name?: string | null }>).filter(
      (c): c is { id: string; name?: string | null } => Boolean(c?.id),
    );

    if (campList.length > 0) {
      const settingKeys = campList.flatMap((c) => [
        `campaign_ab_config:${c.id}`,
        `campaign_ab_stats:${c.id}`,
      ]);
      const { data: cfgRows } = await supabaseAdmin
        .from("app_settings")
        .select("key, value")
        .in("key", settingKeys);

      const settingsMap = new Map<string, string>();
      for (const row of (cfgRows || []) as Array<{ key?: string; value?: string }>) {
        if (row?.key && row.value) settingsMap.set(String(row.key), String(row.value));
      }

      const enabledCampaigns: Array<{
        id: string;
        name: string | null;
        config: CampaignAbConfig;
        stats: { sends: Record<string, AbVariantKey>; counts: { A: number; B: number } };
      }> = [];

      for (const c of campList) {
        const rawCfg = settingsMap.get(`campaign_ab_config:${c.id}`);
        if (!rawCfg) continue;
        try {
          const parsed = JSON.parse(rawCfg) as Partial<CampaignAbConfig>;
          if (!parsed?.enabled) continue;
          const config: CampaignAbConfig = {
            enabled: true,
            variantA_label: String(parsed.variantA_label || "Variante A"),
            variantA_template: String(parsed.variantA_template || ""),
            variantB_label: String(parsed.variantB_label || "Variante B"),
            variantB_template: String(parsed.variantB_template || ""),
            auto_pause_below_pct: Number(parsed.auto_pause_below_pct ?? DEFAULT_AB_AUTO_PAUSE_PCT),
            min_sample_size: Number(parsed.min_sample_size ?? DEFAULT_AB_MIN_SAMPLE),
            paused_variant: parsed.paused_variant === "A" || parsed.paused_variant === "B" ? parsed.paused_variant : null,
            paused_reason: typeof parsed.paused_reason === "string" ? parsed.paused_reason : null,
          };
          let sends: Record<string, AbVariantKey> = {};
          let counts = { A: 0, B: 0 };
          const rawStats = settingsMap.get(`campaign_ab_stats:${c.id}`);
          if (rawStats) {
            const ps = JSON.parse(rawStats) as { sends?: Record<string, AbVariantKey>; counts?: { A?: number; B?: number } };
            if (ps?.sends && typeof ps.sends === "object") sends = ps.sends;
            counts = { A: Number(ps?.counts?.A || 0), B: Number(ps?.counts?.B || 0) };
          }
          enabledCampaigns.push({ id: c.id, name: c.name ?? null, config, stats: { sends, counts } });
        } catch {
          // ignora config malformada
        }
      }

      if (enabledCampaigns.length > 0) {
        const enabledIds = enabledCampaigns.map((c) => c.id);
        const [{ data: targets }, { data: leads }, { data: contacts }] = await Promise.all([
          supabaseAdmin
            .from("campaign_targets")
            .select("campaign_id, remote_jid, status")
            .eq("client_id", auth.clientId)
            .in("campaign_id", enabledIds)
            .in("status", ["sent", "delivered", "replied"])
            .limit(2000),
          supabaseAdmin
            .from("leads_extraidos")
            .select("remoteJid, status, previa_status")
            .eq("client_id", auth.clientId)
            .limit(2000),
          supabaseAdmin
            .from("contacts")
            .select("remote_jid, ab_variant, preview_accepted_at")
            .eq("client_id", auth.clientId)
            .limit(2000)
            .then((r) => r, () => ({ data: [] as Array<Record<string, unknown>> })),
        ]);

        const leadByJid = new Map<string, Record<string, unknown>>();
        for (const l of (leads || []) as Array<Record<string, unknown>>) {
          if (l?.remoteJid) {
            for (const key of expandJidKeys(String(l.remoteJid))) leadByJid.set(key, l);
          }
        }
        const contactByJid = new Map<string, Record<string, unknown>>();
        for (const ct of (contacts || []) as Array<Record<string, unknown>>) {
          if (ct?.remote_jid) {
            for (const key of expandJidKeys(String(ct.remote_jid))) contactByJid.set(key, ct);
          }
        }
        const targetsByCampaign = new Map<string, Array<Record<string, unknown>>>();
        for (const t of (targets || []) as Array<Record<string, unknown>>) {
          const cid = String(t.campaign_id || "");
          if (!cid) continue;
          const arr = targetsByCampaign.get(cid);
          if (arr) arr.push(t);
          else targetsByCampaign.set(cid, [t]);
        }

        const pct = (num: number, den: number): number => (den > 0 ? Number(((num / den) * 100).toFixed(1)) : 0);

        for (const item of enabledCampaigns) {
          const acc: Record<AbVariantKey, { sent: number; replied: number; preview_accepted: number }> = {
            A: { sent: 0, replied: 0, preview_accepted: 0 },
            B: { sent: 0, replied: 0, preview_accepted: 0 },
          };
          const storedVariantByKey = new Map<string, AbVariantKey>();
          for (const [k, v] of Object.entries(item.stats.sends)) {
            if (v !== "A" && v !== "B") continue;
            for (const key of expandJidKeys(k)) storedVariantByKey.set(key, v);
          }

          for (const t of targetsByCampaign.get(item.id) || []) {
            const jid = String(t.remote_jid || "");
            const contact = contactByJid.get(jid);
            const rawVar = item.stats.sends[jid] || storedVariantByKey.get(jid) || (contact?.ab_variant as string | undefined);
            const variant: AbVariantKey | null = rawVar === "A" || rawVar === "B" ? rawVar : null;
            if (!variant) continue;
            acc[variant].sent += 1;
            const lead = leadByJid.get(jid);
            const leadStatus = String(lead?.status || "").toLowerCase();
            const previaStatus = String(lead?.previa_status || "").toUpperCase();
            if (
              t.status === "replied" ||
              ["em_conversa", "interessado", "previa_aceita", "previa_enviada", "negociacao_x1", "agendado", "fechado"].includes(leadStatus)
            ) {
              acc[variant].replied += 1;
            }
            if (
              Boolean(contact?.preview_accepted_at) ||
              ["PREVIA_SOLICITADA", "PRONTO_PARA_ENVIO", "ENVIADA"].includes(previaStatus) ||
              ["previa_aceita", "previa_enviada", "negociacao_x1", "fechado"].includes(leadStatus)
            ) {
              acc[variant].preview_accepted += 1;
            }
          }

          if (acc.A.sent === 0 && item.stats.counts.A > 0) acc.A.sent = item.stats.counts.A;
          if (acc.B.sent === 0 && item.stats.counts.B > 0) acc.B.sent = item.stats.counts.B;

          const buckets: [CampaignAbVariantBucket, CampaignAbVariantBucket] = [
            {
              variant: "A",
              label: item.config.variantA_label,
              sent: acc.A.sent,
              replied: acc.A.replied,
              preview_accepted: acc.A.preview_accepted,
              reply_rate_pct: pct(acc.A.replied, acc.A.sent),
              paused: item.config.paused_variant === "A",
            },
            {
              variant: "B",
              label: item.config.variantB_label,
              sent: acc.B.sent,
              replied: acc.B.replied,
              preview_accepted: acc.B.preview_accepted,
              reply_rate_pct: pct(acc.B.replied, acc.B.sent),
              paused: item.config.paused_variant === "B",
            },
          ];

          const winnerVariant: AbVariantKey | null =
            item.config.paused_variant === "A"
              ? "B"
              : item.config.paused_variant === "B"
                ? "A"
                : buckets[0].sent >= 10 && buckets[1].sent >= 10 && buckets[0].reply_rate_pct !== buckets[1].reply_rate_pct
                  ? buckets[0].reply_rate_pct > buckets[1].reply_rate_pct
                    ? "A"
                    : "B"
                  : null;

          abCampaigns.push({
            campaignId: item.id,
            campaignName: item.name,
            enabled: true,
            paused_variant: item.config.paused_variant,
            paused_reason: item.config.paused_reason,
            winner_variant: winnerVariant,
            variants: buckets,
          });
        }
      }
    }
  } catch {
    /* non-fatal */
  }

  return NextResponse.json({
    ok: true,
    metrics: summary,
    totals: {
      preview_opened: summary.overall.preview_opened,
      taxa_abertura_previa: summary.overall.taxa_abertura_previa,
      revenue_brl: summary.overall.revenue_brl,
    },
    ab_campaigns: abCampaigns,
  });
}
