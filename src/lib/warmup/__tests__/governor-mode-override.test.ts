import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

type DbRow = Record<string, unknown>;

const TENANT_A = "00000000-0000-0000-0000-0000000000a1";
const TENANT_B = "00000000-0000-0000-0000-0000000000b2";

const dbTables = vi.hoisted(
  (): Record<string, DbRow[]> => ({
    app_settings: [],
    whatsapp_warmup_configs: [],
    whatsapp_warmup_logs: [],
    channel_connections: [],
    clients: [],
  })
);

const authState = vi.hoisted(() => ({
  clientId: "00000000-0000-0000-0000-0000000000a1",
  isAdmin: true,
  impersonating: false,
}));

function makeQueryBuilder(table: string) {
  const filters: Array<(row: DbRow) => boolean> = [];
  let op: "select" | "insert" | "upsert" | "update" = "select";
  let payload: DbRow | DbRow[] | null = null;
  let onConflictCols: string[] = [];
  let orderBy: { col: string; ascending: boolean } | null = null;
  let maxRows = Infinity;

  const list = () => {
    if (!dbTables[table]) dbTables[table] = [];
    return dbTables[table];
  };

  const execute = async (): Promise<{ data: DbRow[] | null; error: null }> => {
    const rows = list();
    if (op === "insert" && payload) {
      const items = (Array.isArray(payload) ? payload : [payload]).map((item, idx) => ({
        id: item.id ?? `${table}-${rows.length + idx + 1}`,
        created_at: item.created_at ?? new Date().toISOString(),
        ...item,
      }));
      rows.push(...items);
      return { data: items, error: null };
    }

    if (op === "upsert" && payload) {
      const items = Array.isArray(payload) ? payload : [payload];
      const saved: DbRow[] = [];
      for (const item of items) {
        const idx = rows.findIndex((existing) =>
          onConflictCols.length > 0
            ? onConflictCols.every((c) => existing[c] === item[c])
            : item.key !== undefined && existing.key === item.key
        );
        if (idx >= 0) {
          rows[idx] = { ...rows[idx], ...item };
          saved.push(rows[idx]);
        } else {
          const inserted = {
            id: item.id ?? `${table}-${rows.length + 1}`,
            created_at: item.created_at ?? new Date().toISOString(),
            ...item,
          };
          rows.push(inserted);
          saved.push(inserted);
        }
      }
      return { data: saved, error: null };
    }

    if (op === "update" && payload && !Array.isArray(payload)) {
      const updated: DbRow[] = [];
      for (let i = 0; i < rows.length; i++) {
        if (filters.every((fn) => fn(rows[i]))) {
          rows[i] = { ...rows[i], ...payload };
          updated.push(rows[i]);
        }
      }
      return { data: updated, error: null };
    }

    let matched = rows.filter((row) => filters.every((fn) => fn(row)));
    if (orderBy) {
      const { col, ascending } = orderBy;
      matched = [...matched].sort((a, b) => {
        const va = String(a[col] ?? "");
        const vb = String(b[col] ?? "");
        return ascending ? va.localeCompare(vb) : vb.localeCompare(va);
      });
    }
    if (Number.isFinite(maxRows)) matched = matched.slice(0, maxRows);
    return { data: matched, error: null };
  };

  const builder = {
    select: () => builder,
    insert: (p: DbRow | DbRow[]) => {
      op = "insert";
      payload = p;
      return builder;
    },
    upsert: (p: DbRow | DbRow[], opts?: { onConflict?: string }) => {
      op = "upsert";
      payload = p;
      onConflictCols = (opts?.onConflict || "")
        .split(",")
        .map((c) => c.trim())
        .filter(Boolean);
      return builder;
    },
    update: (p: DbRow) => {
      op = "update";
      payload = p;
      return builder;
    },
    eq: (col: string, val: unknown) => {
      filters.push((row) => row[col] === val);
      return builder;
    },
    in: (col: string, vals: unknown[]) => {
      filters.push((row) => vals.includes(row[col]));
      return builder;
    },
    order: (col: string, opts?: { ascending?: boolean }) => {
      orderBy = { col, ascending: opts?.ascending !== false };
      return builder;
    },
    limit: (n: number) => {
      maxRows = n;
      return builder;
    },
    maybeSingle: async () => {
      const res = await execute();
      return { data: res.data?.[0] ?? null, error: null };
    },
    then: <T>(
      onFulfilled?: ((v: { data: DbRow[] | null; error: null }) => T) | null,
      onRejected?: ((r: unknown) => T) | null
    ) => execute().then(onFulfilled, onRejected),
  };
  return builder;
}

vi.mock("@/lib/supabase_admin", () => ({
  supabaseAdmin: { from: (t: string) => makeQueryBuilder(t) },
}));

vi.mock("@/lib/tenant", () => ({
  requireClientId: async () => ({
    ok: true,
    clientId: authState.clientId,
    isAdmin: authState.isAdmin,
    impersonating: authState.impersonating,
    claims: { features: { aquecer_chips: true } },
  }),
}));

vi.mock("@/lib/evolution", () => ({
  evolution: {
    fetchInstances: async () => [],
  },
}));

vi.mock("@/lib/channel", () => ({
  resolveChannel: async (inst: string) => ({
    provider: "evolution",
    instanceName: inst,
  }),
  getStatus: async () => ({ state: "open" }),
}));

vi.mock("@/lib/proxy-pool", () => ({
  getProxyPoolOverviewCache: async () => ({ hasPool: false, brHosts: new Set<string>() }),
  ensureProxyForInstance: async () => undefined,
}));

vi.mock("@/lib/warmup/warmup-admin-guard", () => ({
  isTenantWarmupAdmin: async () => true,
  listAdminClientIds: async () => [TENANT_A, TENANT_B],
  requireWarmupAdminAccess: (auth: { isAdmin: boolean; impersonating: boolean }) => {
    if (!auth.isAdmin || auth.impersonating) {
      return new Response(JSON.stringify({ success: false }), { status: 403 });
    }
    return null;
  },
}));

import {
  canDispatchOnInstance,
  reserveOutboundSlot,
  resetGovernorForTests,
} from "@/lib/warmup/chip-reputation-governor";
import {
  loadMetaChipState,
  resetMetaTrustEngineForTests,
  setChipGovernorMode,
} from "@/lib/warmup/meta-trust-engine";
import { resolveHealthyCampaignChip } from "@/lib/campaign-worker";
import { GET, POST } from "@/app/api/warmup/route";

function seedChip(params: {
  clientId?: string;
  instanceName?: string;
  fsmState?: string;
  stage?: number;
  daysActive?: number;
  isQuarantined?: boolean;
  permanentlyBanned?: boolean;
  mmzapStatus?: string;
}) {
  const clientId = params.clientId ?? TENANT_A;
  const instanceName = params.instanceName ?? "00000_numero2";
  dbTables.channel_connections.push({
    client_id: clientId,
    instance_name: instanceName,
    provider: "evolution",
    status: params.permanentlyBanned ? "close" : "open",
    phone_number: "5573991810230",
  });
  dbTables.whatsapp_warmup_configs.push({
    client_id: clientId,
    instance_name: instanceName,
    enabled: false,
    stage: params.stage ?? 1,
    days_active: params.daysActive ?? 1,
    health_score: 100,
    is_quarantined: params.isQuarantined ?? false,
    permanently_banned: params.permanentlyBanned ?? false,
    mmzap_browser_status: params.mmzapStatus ?? "unpaired",
    meta_fsm_state: params.fsmState ?? "S1_QR_QUARANTINE",
    cohort: "virgin",
    sent_today: 0,
    received_today: 0,
    allowed_start_hour: 8,
    allowed_end_hour: 21,
    created_at: new Date().toISOString(),
  });
}

beforeEach(() => {
  for (const key of Object.keys(dbTables)) {
    dbTables[key] = [];
  }
  authState.clientId = TENANT_A;
  authState.isAdmin = true;
  authState.impersonating = false;
  resetGovernorForTests();
  resetMetaTrustEngineForTests();
});

describe("Chip Governor Mode (auto | mature_s6 | free)", () => {
  it("bloqueia S1_QR_QUARANTINE no modo auto com instrução para Aquecer Chips", async () => {
    seedChip({ fsmState: "S1_QR_QUARANTINE", stage: 1, daysActive: 1 });
    await loadMetaChipState(TENANT_A, "00000_numero2", {
      config: dbTables.whatsapp_warmup_configs[0],
      connectionStatus: "open",
    });

    const decision = await canDispatchOnInstance({
      clientId: TENANT_A,
      instanceName: "00000_numero2",
      kind: "cold",
      bypassColdShield: true,
    });
    expect(decision.allowed).toBe(false);
    expect(decision.hardBlocked).toBe(true);
    expect(decision.reason).toContain("S5_OUTBOUND_RAMP (trava inviolável)");
    expect(decision.reason).toContain("Aquecer Chips");
  });

  it("modo free libera disparos (cold, followup, preview, appointment), ignora cotas e campaign-worker aprova mesmo em S1/stage 1/dia 1", async () => {
    seedChip({ fsmState: "S1_QR_QUARANTINE", stage: 1, daysActive: 1 });
    await loadMetaChipState(TENANT_A, "00000_numero2", {
      config: dbTables.whatsapp_warmup_configs[0],
      connectionStatus: "open",
    });

    const res = await setChipGovernorMode({
      clientId: TENANT_A,
      instanceName: "00000_numero2",
      mode: "free",
    });
    expect(res.ok).toBe(true);
    expect(res.metaState?.governorMode).toBe("free");

    for (const kind of ["cold", "followup", "preview", "appointment"] as const) {
      const dec = await canDispatchOnInstance({
        clientId: TENANT_A,
        instanceName: "00000_numero2",
        kind,
      });
      expect(dec.allowed).toBe(true);
      expect(dec.governorBypassed).toBe(true);

      const slot = await reserveOutboundSlot({
        clientId: TENANT_A,
        instanceName: "00000_numero2",
        kind,
        remoteJid: "5511999990001@s.whatsapp.net",
      });
      expect(slot.granted).toBe(true);
      slot.release();
    }

    // Dispara várias vezes seguidas acima de teto horário/diário: modo livre continua liberando
    for (let i = 0; i < 15; i++) {
      const slot = await reserveOutboundSlot({
        clientId: TENANT_A,
        instanceName: "00000_numero2",
        kind: "cold",
        remoteJid: `5511999991${String(i).padStart(3, "0")}@s.whatsapp.net`,
      });
      expect(slot.granted).toBe(true);
      slot.release();
    }

    // Mutex simultâneo continua ativo no modo free para evitar envio concorrente no mesmo instante
    const held = await reserveOutboundSlot({
      clientId: TENANT_A,
      instanceName: "00000_numero2",
      kind: "cold",
    });
    expect(held.granted).toBe(true);
    const concurrent = await reserveOutboundSlot({
      clientId: TENANT_A,
      instanceName: "00000_numero2",
      kind: "cold",
    });
    expect(concurrent.granted).toBe(false);
    expect(concurrent.reason).toContain("mutex");
    held.release();

    // campaign-worker resolveHealthyCampaignChip aprova diretamente em S1 + stage 1 + days_active 1
    const campaignCheck = await resolveHealthyCampaignChip(TENANT_A, "00000_numero2", {
      bypassColdShield: false,
    });
    expect(campaignCheck.ok).toBe(true);
    expect(campaignCheck.instanceName).toBe("00000_numero2");

    // Voltar para "auto" restabelece imediatamente o bloqueio S1 < S5
    const back = await setChipGovernorMode({
      clientId: TENANT_A,
      instanceName: "00000_numero2",
      mode: "auto",
    });
    expect(back.ok).toBe(true);
    const blockedAgain = await canDispatchOnInstance({
      clientId: TENANT_A,
      instanceName: "00000_numero2",
      kind: "cold",
      bypassColdShield: true,
    });
    expect(blockedAgain.allowed).toBe(false);
    expect(blockedAgain.reason).toContain("S1_QR_QUARANTINE");
  });

  it("modo free preserva travas físicas de MMZap ativo e D4 banido permanente", async () => {
    seedChip({ instanceName: "chip-mmzap", fsmState: "S1_QR_QUARANTINE", mmzapStatus: "running" });
    await loadMetaChipState(TENANT_A, "chip-mmzap", {
      config: dbTables.whatsapp_warmup_configs[0],
      connectionStatus: "open",
    });
    await setChipGovernorMode({ clientId: TENANT_A, instanceName: "chip-mmzap", mode: "free" });
    const mmzapBlocked = await canDispatchOnInstance({
      clientId: TENANT_A,
      instanceName: "chip-mmzap",
      kind: "cold",
    });
    expect(mmzapBlocked.allowed).toBe(false);
    expect(mmzapBlocked.reason).toContain("MMZap");

    seedChip({
      instanceName: "chip-banned",
      fsmState: "D4_RETIRED_BANNED",
      permanentlyBanned: true,
    });
    await loadMetaChipState(TENANT_A, "chip-banned", {
      config: dbTables.whatsapp_warmup_configs[1],
      connectionStatus: "close",
    });
    const d4Free = await setChipGovernorMode({
      clientId: TENANT_A,
      instanceName: "chip-banned",
      mode: "free",
    });
    expect(d4Free.ok).toBe(false);
    expect(d4Free.status).toBe(409);

    const d4Mature = await setChipGovernorMode({
      clientId: TENANT_A,
      instanceName: "chip-banned",
      mode: "mature_s6",
    });
    expect(d4Mature.ok).toBe(false);
    expect(d4Mature.status).toBe(409);
  });

  it("modo mature_s6 promove chip na hora para S6_VETERAN_STEADY + Fase 4 + 21 dias mantendo governador ativo", async () => {
    seedChip({ fsmState: "S1_QR_QUARANTINE", stage: 1, daysActive: 1, isQuarantined: true });
    await loadMetaChipState(TENANT_A, "00000_numero2", {
      config: dbTables.whatsapp_warmup_configs[0],
      connectionStatus: "open",
    });

    const res = await setChipGovernorMode({
      clientId: TENANT_A,
      instanceName: "00000_numero2",
      mode: "mature_s6",
    });
    expect(res.ok).toBe(true);
    expect(res.metaState?.fsmState).toBe("S6_VETERAN_STEADY");
    expect(res.metaState?.cohort).toBe("veteran");
    expect(res.metaState?.validDaysActive).toBeGreaterThanOrEqual(21);

    const row = dbTables.whatsapp_warmup_configs[0];
    expect(row.stage).toBe(4);
    expect(row.days_active).toBeGreaterThanOrEqual(21);
    expect(row.is_quarantined).toBe(false);
    expect(row.meta_fsm_state).toBe("S6_VETERAN_STEADY");

    const dec = await canDispatchOnInstance({
      clientId: TENANT_A,
      instanceName: "00000_numero2",
      kind: "cold",
    });
    expect(dec.allowed).toBe(true);
    expect(dec.fsmState).toBe("S6_VETERAN_STEADY");
    expect(dec.governorBypassed).toBeUndefined();
  });

  it("API POST /api/warmup action set_governor_mode valida entrada, multi-tenant, D4 e retorna em GET /api/warmup", async () => {
    seedChip({ clientId: TENANT_A, instanceName: "00000_numero2" });
    seedChip({ clientId: TENANT_B, instanceName: "chip-tenant-b" });

    // 400 modo inválido
    const invalidRes = await POST(
      new NextRequest("http://localhost/api/warmup", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "set_governor_mode",
          instance_name: "00000_numero2",
          mode: "turbo_invalid",
        }),
      })
    );
    expect(invalidRes.status).toBe(400);

    // 403 instância de outro tenant
    const crossTenantRes = await POST(
      new NextRequest("http://localhost/api/warmup", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "set_governor_mode",
          instance_name: "chip-tenant-b",
          mode: "free",
        }),
      })
    );
    expect(crossTenantRes.status).toBe(403);

    // 200 altera para free no próprio tenant e reflete no GET
    const okRes = await POST(
      new NextRequest("http://localhost/api/warmup", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "set_governor_mode",
          instance_name: "00000_numero2",
          mode: "free",
        }),
      })
    );
    expect(okRes.status).toBe(200);
    const okJson = (await okRes.json()) as {
      success: boolean;
      mode: string;
      metaState: { governorMode: string };
    };
    expect(okJson.success).toBe(true);
    expect(okJson.mode).toBe("free");
    expect(okJson.metaState.governorMode).toBe("free");
    expect(dbTables.whatsapp_warmup_logs.length).toBeGreaterThanOrEqual(1);

    const getRes = await GET(new NextRequest("http://localhost/api/warmup"));
    expect(getRes.status).toBe(200);
    const getJson = (await getRes.json()) as {
      success: boolean;
      data: {
        instances: Array<{
          instance_name: string;
          metaState?: { governorMode?: string };
        }>;
      };
    };
    const chipView = getJson.data.instances.find((i) => i.instance_name === "00000_numero2");
    expect(chipView?.metaState?.governorMode).toBe("free");
  });
});
