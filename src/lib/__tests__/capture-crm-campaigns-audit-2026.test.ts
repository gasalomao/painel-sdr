// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

type Row = Record<string, unknown>;

const state = vi.hoisted(() => {
  const tables: Record<string, Row[]> = {
    campaigns: [],
    campaign_targets: [],
    campaign_logs: [],
    leads_extraidos: [],
    automations: [],
    followup_campaigns: [],
    app_settings: [],
    kanban_columns: [],
    channel_connections: [],
  };
  const auth = {
    clientId: "tenant-alpha",
    isAdmin: false,
    impersonating: false,
    features: {
      prospeccao_sites: true,
      automacao: true,
      followup: true,
      disparo: true,
      leads: true,
      proposals: true,
    } as Record<string, boolean>,
  };
  const calls: Array<{ table: string; op: string; args?: unknown[] }> = [];
  let aiQuotaAllowed = true;

  function makeBuilder(table: string) {
    const filters: Array<(r: Row) => boolean> = [];
    let op: "select" | "insert" | "upsert" | "update" | "delete" = "select";
    let payload: Row | Row[] | null = null;
    let countExact = false;
    let headOnly = false;
    let orderCol: string | null = null;
    let orderAsc = true;
    let maxRows = Infinity;

    const run = () => {
      const list = tables[table] || (tables[table] = []);
      if (op === "insert" && payload) {
        const items = (Array.isArray(payload) ? payload : [payload]).map((item, idx) => ({
          id: item.id ?? `${table}-${list.length + idx + 1}`,
          ...item,
        }));
        list.push(...items);
        return { data: items, error: null, count: items.length };
      }
      if (op === "upsert" && payload) {
        const items = Array.isArray(payload) ? payload : [payload];
        for (const item of items) {
          const idx = item.key
            ? list.findIndex((r) => r.key === item.key)
            : item.id
              ? list.findIndex((r) => r.id === item.id)
              : -1;
          if (idx >= 0) list[idx] = { ...list[idx], ...item };
          else list.push({ ...item });
        }
        return { data: items, error: null, count: items.length };
      }
      if (op === "update" && payload) {
        const matched = list.filter((r) => filters.every((f) => f(r)));
        for (const r of matched) Object.assign(r, payload);
        return { data: matched, error: null, count: matched.length };
      }
      if (op === "delete") {
        const kept: Row[] = [];
        const removed: Row[] = [];
        for (const r of list) {
          if (filters.every((f) => f(r))) removed.push(r);
          else kept.push(r);
        }
        tables[table] = kept;
        return { data: removed, error: null, count: removed.length };
      }

      let rows = list.filter((r) => filters.every((f) => f(r)));
      if (orderCol) {
        const col = orderCol;
        rows = [...rows].sort((a, b) => {
          const av = a[col] as number | string;
          const bv = b[col] as number | string;
          if (av === bv) return 0;
          const cmp = av < bv ? -1 : 1;
          return orderAsc ? cmp : -cmp;
        });
      }
      if (Number.isFinite(maxRows)) {
        rows = rows.slice(0, maxRows);
      }
      return {
        data: headOnly ? null : rows,
        error: null,
        count: countExact ? rows.length : undefined,
      };
    };

    const builder: Record<string, unknown> = {
      select: (_cols?: string, opts?: { count?: string; head?: boolean }) => {
        if (opts?.count === "exact") countExact = true;
        if (opts?.head) headOnly = true;
        return builder;
      },
      insert: (data: Row | Row[]) => {
        op = "insert";
        payload = data;
        calls.push({ table, op: "insert", args: [data] });
        return builder;
      },
      upsert: (data: Row | Row[]) => {
        op = "upsert";
        payload = data;
        calls.push({ table, op: "upsert", args: [data] });
        return builder;
      },
      update: (data: Row) => {
        op = "update";
        payload = data;
        calls.push({ table, op: "update", args: [data] });
        return builder;
      },
      delete: () => {
        op = "delete";
        calls.push({ table, op: "delete" });
        return builder;
      },
      eq: (col: string, val: unknown) => {
        calls.push({ table, op: "eq", args: [col, val] });
        filters.push((r) => r[col] === val);
        return builder;
      },
      neq: (col: string, val: unknown) => {
        filters.push((r) => r[col] !== val);
        return builder;
      },
      in: (col: string, vals: unknown[]) => {
        calls.push({ table, op: "in", args: [col, vals] });
        filters.push((r) => vals.includes(r[col]));
        return builder;
      },
      like: (col: string, pattern: string) => {
        const prefix = pattern.replace(/%$/, "");
        filters.push((r) => String(r[col] ?? "").startsWith(prefix));
        return builder;
      },
      gt: (col: string, val: unknown) => {
        calls.push({ table, op: "gt", args: [col, val] });
        filters.push((r) => Number(r[col]) > Number(val));
        return builder;
      },
      lte: (col: string, val: unknown) => {
        filters.push((r) => String(r[col] ?? "") <= String(val));
        return builder;
      },
      gte: (col: string, val: unknown) => {
        filters.push((r) => String(r[col] ?? "") >= String(val));
        return builder;
      },
      is: (col: string, val: unknown) => {
        filters.push((r) => (val === null ? r[col] == null : r[col] === val));
        return builder;
      },
      order: (col: string, opts?: { ascending?: boolean }) => {
        orderCol = col;
        orderAsc = opts?.ascending !== false;
        return builder;
      },
      limit: (n: number) => {
        maxRows = n;
        return builder;
      },
      maybeSingle: async () => {
        const res = run();
        const first = Array.isArray(res.data) ? (res.data[0] ?? null) : null;
        return { data: first, error: null };
      },
      single: async () => {
        const res = run();
        const first = Array.isArray(res.data) ? (res.data[0] ?? null) : null;
        return { data: first, error: first ? null : { message: "Not found" } };
      },
      then: (resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) => {
        return Promise.resolve(run()).then(resolve, reject);
      },
    };
    return builder;
  }

  return {
    tables,
    auth,
    calls,
    getAiQuotaAllowed: () => aiQuotaAllowed,
    setAiQuotaAllowed: (v: boolean) => {
      aiQuotaAllowed = v;
    },
    supabase: {
      from: (table: string) => makeBuilder(table),
      rpc: async () => ({ data: null, error: { message: "no rpc" } }),
    },
  };
});

vi.mock("@/lib/supabase_admin", () => ({
  supabaseAdmin: state.supabase,
  supabase: state.supabase,
}));

vi.mock("@/lib/supabase", () => ({
  supabaseAdmin: state.supabase,
  supabase: state.supabase,
}));

vi.mock("@/lib/tenant", () => ({
  requireClientId: vi.fn(async () => ({
    ok: true,
    clientId: state.auth.clientId,
    isAdmin: state.auth.isAdmin,
    impersonating: state.auth.impersonating,
    claims: { features: state.auth.features },
  })),
  isInstanceOwnedByClient: vi.fn(async () => true),
}));

vi.mock("@/lib/saas-limits", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/saas-limits")>();
  const mockQuota = async () => ({
    allowed: state.getAiQuotaAllowed(),
    reason: state.getAiQuotaAllowed() ? undefined : "Cota mensal de IA esgotada.",
    usage: { tokens: 0, usd: 0 },
    limits: actual.DEFAULT_LEGACY_TENANT_LIMITS ?? {},
    backend: "db_mutex" as const,
  });
  return {
    ...actual,
    checkTenantAiQuota: vi.fn(mockQuota),
    reserveTenantAiQuota: vi.fn(mockQuota),
    isClientAdminCached: vi.fn(async () => state.auth.isAdmin),
    isClientActiveCached: vi.fn(async () => true),
  };
});

import { validatePreviewCaptureUrl } from "@/lib/preview-media-capture";
import { analyzeLead, isSafePublicScrapeUrl } from "@/lib/lead-intelligence";
import { startCampaign } from "@/lib/campaign-worker";
import { promoteStalePrimeiroContato } from "@/lib/auto-promoter";
import { GET as getMentorMetrics } from "@/app/api/prospeccao-sites/mentor-metrics/route";
import { GET as getAutomations, POST as postAutomations } from "@/app/api/automations/route";
import { GET as getFollowup } from "@/app/api/followup/route";
import { POST as postProposal } from "@/app/api/proposals/route";

describe("Capture, CRM & Campaigns Security/Scalability Regressions (2026)", () => {
  beforeEach(() => {
    for (const key of Object.keys(state.tables)) {
      state.tables[key] = [];
    }
    state.calls.length = 0;
    state.auth.clientId = "tenant-alpha";
    state.auth.isAdmin = false;
    state.auth.impersonating = false;
    state.auth.features = {
      prospeccao_sites: true,
      automacao: true,
      followup: true,
      disparo: true,
      leads: true,
      proposals: true,
    };
    state.setAiQuotaAllowed(true);
    process.env.EVOLUTION_API_URL = "http://evo.local:8080";
    process.env.EVOLUTION_API_KEY = "evo-key-test";
    process.env.NEXT_PUBLIC_APP_URL = "https://painel.example.com";
  });

  it("bloqueia SSRF em preview-media-capture e lead-intelligence", () => {
    for (const bad of [
      "http://169.254.169.254/latest/meta-data",
      "http://127.0.0.1:8080/secret",
      "http://10.0.0.1/internal",
      "http://192.168.1.1/router",
      "http://[::1]:3000/",
      "http://localhost:3000/api/health",
    ]) {
      expect(validatePreviewCaptureUrl(bad).ok).toBe(false);
      expect(isSafePublicScrapeUrl(bad)).toBe(false);
    }
    expect(validatePreviewCaptureUrl("https://clinica-exemplo.com.br").ok).toBe(true);
    expect(isSafePublicScrapeUrl("https://clinica-exemplo.com.br")).toBe(true);
  });

  it("impede IDOR e aplica cota em analyzeLead", async () => {
    state.tables.leads_extraidos.push({
      id: 99,
      client_id: "tenant-victim",
      nome_negocio: "Clínica Vítima",
      website: "https://clinica-vitima.com.br",
    });

    // Tentativa cross-tenant não encontra o lead da vítima
    const idorRes = await analyzeLead({ leadId: 99, clientId: "tenant-attacker" });
    expect("error" in idorRes && idorRes.error).toBeTruthy();

    // Cota esgotada falha antes de chamar provedor de IA
    state.tables.leads_extraidos.push({
      id: 100,
      client_id: "tenant-alpha",
      nome_negocio: "Clínica Alpha",
      website: "https://clinica-alpha.com.br",
    });
    state.setAiQuotaAllowed(false);
    const quotaRes = await analyzeLead({ leadId: 100, clientId: "tenant-alpha" });
    expect(quotaRes).toEqual({ error: "Cota mensal de IA esgotada." });
  });

  it("mentor-metrics bloqueia não-admin (403) e mantém GET 100% read-only para admin", async () => {
    const deniedRes = await getMentorMetrics(new NextRequest("http://localhost/api/prospeccao-sites/mentor-metrics"));
    expect(deniedRes.status).toBe(403);

    state.auth.isAdmin = true;
    state.tables.campaigns.push({
      id: "camp-ab",
      client_id: "tenant-alpha",
      name: "Prospecção Sites",
      status: "done",
      created_at: new Date().toISOString(),
    });
    state.tables.app_settings.push({
      key: "campaign_ab_config:camp-ab",
      value: JSON.stringify({ enabled: true, preset: "mentor_ab_dual_v1" }),
    });
    state.tables.campaign_targets.push({
      id: "t-1",
      campaign_id: "camp-ab",
      remote_jid: "5511999990000@s.whatsapp.net",
      status: "sent",
      sent_at: new Date().toISOString(),
    });

    const okRes = await getMentorMetrics(new NextRequest("http://localhost/api/prospeccao-sites/mentor-metrics"));
    expect(okRes.status).toBe(200);
    const appSettingWrites = state.calls.filter(
      (c) => c.table === "app_settings" && (c.op === "upsert" || c.op === "update" || c.op === "insert")
    );
    expect(appSettingWrites).toHaveLength(0);
  });

  it("GET /api/automations e GET /api/followup sempre filtram por client_id mesmo para admin; POST automations desliga site_generation por padrão", async () => {
    state.auth.isAdmin = true;
    state.tables.automations.push(
      { id: "a1", client_id: "tenant-alpha", name: "Auto Alpha", updated_at: "2026-12-01T00:00:00Z" },
      { id: "a2", client_id: "tenant-other", name: "Auto Other", updated_at: "2026-12-01T00:00:00Z" }
    );
    state.tables.followup_campaigns.push(
      { id: "f1", client_id: "tenant-alpha", name: "FU Alpha", created_at: "2026-12-01T00:00:00Z" },
      { id: "f2", client_id: "tenant-other", name: "FU Other", created_at: "2026-12-01T00:00:00Z" }
    );

    const autoList = await getAutomations(new NextRequest("http://localhost/api/automations"));
    const autoJson = await autoList.json();
    expect(autoList.status).toBe(200);
    expect(autoJson.automations.map((a: Row) => a.id)).toEqual(["a1"]);

    const fuList = await getFollowup(new NextRequest("http://localhost/api/followup"));
    const fuJson = await fuList.json();
    expect(fuList.status).toBe(200);
    expect(fuJson.campaigns.map((c: Row) => c.id)).toEqual(["f1"]);

    state.tables.channel_connections.push({
      id: "conn-1",
      client_id: "tenant-alpha",
      instance_name: "chip-01",
      provider: "evolution",
      status: "open",
    });

    const createdRes = await postAutomations(
      new NextRequest("http://localhost/api/automations", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: "Captação Clínica",
          instance_name: "__auto_pool__",
          niches: ["clínica"],
          regions: ["São Paulo"],
        }),
      })
    );
    expect(createdRes.status).toBe(200);
    const createdJson = await createdRes.json();
    expect(createdJson.automation.site_generation_enabled).toBe(false);
  });

  it("POST /api/proposals ignora Host Header Injection via x-forwarded-host", async () => {
    const req = new NextRequest("http://localhost/api/proposals", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-forwarded-host": "evil.attacker.com",
        "x-forwarded-proto": "https",
      },
      body: JSON.stringify({
        clientInfo: {
          contactName: "Ana",
          companyName: "Clínica Ana",
        },
      }),
    });

    const res = await postProposal(req);
    const json = await res.json();
    expect(res.status).toBe(200);
    expect(json.fullUrl).toMatch(/^https:\/\/painel\.example\.com\/proposta\//);
    expect(json.fullUrl).not.toContain("evil.attacker.com");
  });

  it("preflightCheck em campaign-worker NUNCA reseta targets sent/skipped para pending e marca campanha done", async () => {
    state.tables.campaigns.push({
      id: "camp-finished",
      client_id: "tenant-alpha",
      name: "Campanha Já Finalizada",
      status: "paused",
      instance_name: "chip-01",
      sent_count: 2,
      skipped_count: 1,
      total_targets: 3,
    });
    state.tables.campaign_targets.push(
      { id: "ct-1", campaign_id: "camp-finished", remote_jid: "5511999991111@s.whatsapp.net", status: "sent" },
      { id: "ct-2", campaign_id: "camp-finished", remote_jid: "5511999992222@s.whatsapp.net", status: "sent" },
      { id: "ct-3", campaign_id: "camp-finished", remote_jid: "5511999993333@s.whatsapp.net", status: "skipped" }
    );

    const res = await startCampaign("camp-finished");
    expect(res.ok).toBe(false);
    expect(state.tables.campaign_targets.every((t) => t.status !== "pending")).toBe(true);
    expect(state.tables.campaigns[0].status).toBe("done");
  });

  it("auto-promoter pagina por keyset e aplica cap por tenant evitando starvation global", async () => {
    const staleDate = new Date(Date.now() - 48 * 60 * 60 * 1000).toISOString();
    state.tables.kanban_columns.push(
      { client_id: "tenant-heavy", status_key: "primeiro_contato", label: "Primeiro Contato", order_index: 1, is_terminal: false },
      { client_id: "tenant-heavy", status_key: "follow_up", label: "Follow-up", order_index: 2, is_terminal: false },
      { client_id: "tenant-small", status_key: "primeiro_contato", label: "Primeiro Contato", order_index: 1, is_terminal: false },
      { client_id: "tenant-small", status_key: "follow_up", label: "Follow-up", order_index: 2, is_terminal: false }
    );

    for (let i = 1; i <= 150; i++) {
      state.tables.leads_extraidos.push({
        id: i,
        client_id: "tenant-heavy",
        remoteJid: `551199990${String(i).padStart(4, "0")}@s.whatsapp.net`,
        nome_negocio: `Heavy ${i}`,
        status: "primeiro_contato",
        primeiro_contato_source: "disparo",
        primeiro_contato_at: staleDate,
      });
    }
    state.tables.leads_extraidos.push({
      id: 151,
      client_id: "tenant-small",
      remoteJid: "5511988887777@s.whatsapp.net",
      nome_negocio: "Small Tenant Lead",
      status: "primeiro_contato",
      primeiro_contato_source: "disparo",
      primeiro_contato_at: staleDate,
    });

    const promoted = await promoteStalePrimeiroContato();
    expect(promoted).toBe(101);
    const heavyPromoted = state.tables.leads_extraidos.filter(
      (l) => l.client_id === "tenant-heavy" && l.status === "follow_up"
    );
    const smallPromoted = state.tables.leads_extraidos.filter(
      (l) => l.client_id === "tenant-small" && l.status === "follow_up"
    );
    expect(heavyPromoted).toHaveLength(100);
    expect(smallPromoted).toHaveLength(1);
  });
});
