// @vitest-environment node
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { SETUP_SQL } from "@/lib/setup-sql";

const { mockState } = vi.hoisted(() => ({
  mockState: {
    tables: {} as Record<string, Array<Record<string, unknown>>>,
    errors: {} as Record<string, { code?: string; message?: string } | null>,
    upserts: [] as Array<{ table: string; payload: unknown; options?: unknown }>,
    queryLog: [] as Array<{ table: string; op: string }>,
    setSettingsCalls: [] as Array<{ instance?: string; overrides?: Record<string, unknown> }>,
    setSettingsShouldThrow: false,
    evoFetchCalls: [] as Array<{ url: string; method?: string; body?: unknown; headers?: unknown }>,
    axiosCalls: [] as Array<Record<string, unknown>>,
  },
}));

vi.mock("axios", () => ({
  default: vi.fn(async (config: Record<string, unknown>) => {
    mockState.axiosCalls.push(config);
    return { data: JSON.stringify({ ok: true }), headers: {} };
  }),
}));

function matchesFilters(
  row: Record<string, unknown>,
  filters: Array<{ type: "eq" | "in" | "ilike"; col: string; val: unknown }>,
): boolean {
  for (const f of filters) {
    const actual = row[f.col];
    if (f.type === "eq") {
      if (actual !== f.val) return false;
    } else if (f.type === "in") {
      const list = Array.isArray(f.val) ? f.val : [];
      if (!list.includes(actual)) return false;
    } else if (f.type === "ilike") {
      const pattern = String(f.val || "").replace(/%/g, ".*").toLowerCase();
      const re = new RegExp(`^${pattern}$`, "i");
      if (typeof actual !== "string" || !re.test(actual)) return false;
    }
  }
  return true;
}

function makeQueryBuilder(table: string) {
  const filters: Array<{ type: "eq" | "in" | "ilike"; col: string; val: unknown }> = [];
  let rowLimit: number | null = null;
  let singleMode: "none" | "maybeSingle" | "single" = "none";
  let pendingOp: "select" | "upsert" = "select";
  let pendingUpsert: { payload: Record<string, unknown>; options?: { onConflict?: string } } | null = null;

  const exec = async () => {
    mockState.queryLog.push({ table, op: pendingOp });
    const forcedError = mockState.errors[table];
    if (forcedError) {
      return { data: null, error: forcedError };
    }

    if (pendingOp === "upsert" && pendingUpsert) {
      mockState.upserts.push({
        table,
        payload: pendingUpsert.payload,
        options: pendingUpsert.options,
      });
      const rows = mockState.tables[table] || [];
      if (table === "whatsapp_lid_mappings") {
        const idx = rows.findIndex(
          (r) =>
            r.client_id === pendingUpsert!.payload.client_id &&
            r.lid_jid === pendingUpsert!.payload.lid_jid,
        );
        if (idx >= 0) {
          rows[idx] = { ...rows[idx], ...pendingUpsert.payload };
        } else {
          rows.push({ ...pendingUpsert.payload });
        }
        mockState.tables[table] = rows;
      }
      return { data: [pendingUpsert.payload], error: null };
    }

    const allRows = mockState.tables[table] || [];
    let matched = allRows.filter((r) => matchesFilters(r, filters));
    if (rowLimit !== null) {
      matched = matched.slice(0, rowLimit);
    }

    if (singleMode === "maybeSingle") {
      return { data: matched[0] ?? null, error: null };
    }
    if (singleMode === "single") {
      return {
        data: matched[0] ?? null,
        error: matched[0] ? null : { code: "PGRST116", message: "No rows" },
      };
    }
    return { data: matched, error: null };
  };

  const builder: Record<string, unknown> = {
    select() {
      return builder;
    },
    eq(col: string, val: unknown) {
      filters.push({ type: "eq", col, val });
      return builder;
    },
    in(col: string, val: unknown[]) {
      filters.push({ type: "in", col, val });
      return builder;
    },
    ilike(col: string, val: string) {
      filters.push({ type: "ilike", col, val });
      return builder;
    },
    limit(n: number) {
      rowLimit = n;
      return builder;
    },
    maybeSingle() {
      singleMode = "maybeSingle";
      return builder;
    },
    single() {
      singleMode = "single";
      return builder;
    },
    upsert(payload: Record<string, unknown>, options?: { onConflict?: string }) {
      pendingOp = "upsert";
      pendingUpsert = { payload, options };
      return builder;
    },
    then(
      onFulfilled?: ((value: unknown) => unknown) | null,
      onRejected?: ((reason: unknown) => unknown) | null,
    ) {
      return exec().then(onFulfilled ?? undefined, onRejected ?? undefined);
    },
  };

  return builder;
}

vi.mock("@/lib/supabase_admin", () => ({
  supabaseAdmin: {
    from: (table: string) => makeQueryBuilder(table),
  },
}));

vi.mock("@/lib/evolution", async () => {
  const actual = await vi.importActual<typeof import("@/lib/evolution")>("@/lib/evolution");
  return {
    ...actual,
    evolution: {
      ...actual.evolution,
      setSettings: vi.fn(async (instance?: string, overrides?: Record<string, unknown>) => {
        mockState.setSettingsCalls.push({ instance, overrides });
        if (mockState.setSettingsShouldThrow) {
          throw new Error("Evolution offline");
        }
        return { ok: true };
      }),
    },
  };
});

vi.mock("@/lib/providers/evolution-go", async () => {
  const actual = await vi.importActual<typeof import("@/lib/providers/evolution-go")>(
    "@/lib/providers/evolution-go",
  );
  return {
    ...actual,
    getEvolutionGoServerConfig: vi.fn(async () => ({
      url: "https://evo-go.example.com",
      key: "global-go-key",
    })),
  };
});

import {
  canonicalizeExclusionPhone,
  evaluateInboundAccess,
  getEvolutionSettingsForMode,
  getExcludedPhoneSetForTenant,
  getInstanceInboundMode,
  invalidateExclusionCache,
  invalidateInstanceInboundModeCache,
  isNonPersonalDirectJid,
  isPhoneExcludedForTenant,
  normalizeInboundMode,
  parseExclusionPhonesBatch,
  resolveAndRememberLidMapping,
  syncProviderPersonalModeSettings,
} from "@/lib/personal-mode";
import { evolution } from "@/lib/evolution";

const canonicalSql = readFileSync(resolve(process.cwd(), "migrations/SETUP_COMPLETO.sql"), "utf8");
const migration041Sql = readFileSync(
  resolve(process.cwd(), "migrations/041_lockdown_remaining_rls_and_actor_sessions.sql"),
  "utf8",
);
const migration042Sql = readFileSync(
  resolve(process.cwd(), "migrations/042_personal_number_mode.sql"),
  "utf8",
);

function extractTableDdl(table: string): string {
  const match = canonicalSql.match(
    new RegExp(`CREATE TABLE IF NOT EXISTS public\\.${table} \\([\\s\\S]*?\\n\\);`),
  );
  if (!match) throw new Error(`Tabela canônica ausente em SETUP_COMPLETO.sql: ${table}`);
  return match[0];
}

const TENANT_A = "11111111-1111-4111-8111-111111111111";
const TENANT_B = "22222222-2222-4222-8222-222222222222";

describe("migration 042_personal_number_mode (PGlite)", () => {
  let db: PGlite;

  beforeAll(async () => {
    db = new PGlite();
    await db.exec(`
      CREATE ROLE anon NOINHERIT;
      CREATE ROLE authenticated NOINHERIT;
      CREATE ROLE service_role BYPASSRLS;
    `);

    for (const tbl of ["clients", "channel_connections", "leads_extraidos"]) {
      await db.exec(extractTableDdl(tbl));
    }

    await db.exec(migration041Sql);
    // Executa 042 duas vezes para provar idempotência total
    await db.exec(migration042Sql);
    await db.exec(migration042Sql);

    await db.query(
      `INSERT INTO public.clients (id, name, email)
       VALUES ($1, 'Tenant A', 'a@test.local'), ($2, 'Tenant B', 'b@test.local')`,
      [TENANT_A, TENANT_B],
    );
  }, 60_000);

  afterAll(async () => {
    await db?.close();
  });

  it("não usa CREATE INDEX CONCURRENTLY e está incluída em SETUP_SQL", () => {
    expect(migration042Sql).not.toMatch(/CREATE\s+(?:UNIQUE\s+)?INDEX\s+CONCURRENTLY/i);
    expect(SETUP_SQL).toContain("CREATE TABLE IF NOT EXISTS public.personal_contact_exclusions");
    expect(SETUP_SQL).toContain("CREATE TABLE IF NOT EXISTS public.whatsapp_lid_mappings");
    expect(SETUP_SQL).toContain("idx_leads_extraidos_client_phone_digits");
  });

  it("adiciona channel_connections.inbound_mode com default 'open' e CHECK constraint", async () => {
    await db.query(
      `INSERT INTO public.channel_connections (instance_name, client_id)
       VALUES ('inst_default', $1)`,
      [TENANT_A],
    );
    const { rows } = await db.query<{ inbound_mode: string }>(
      `SELECT inbound_mode FROM public.channel_connections WHERE instance_name = 'inst_default'`,
    );
    expect(rows[0]?.inbound_mode).toBe("open");

    await db.query(
      `INSERT INTO public.channel_connections (instance_name, client_id, inbound_mode)
       VALUES ('inst_personal', $1, 'personal_leads_only')`,
      [TENANT_A],
    );
    const { rows: rowsPersonal } = await db.query<{ inbound_mode: string }>(
      `SELECT inbound_mode FROM public.channel_connections WHERE instance_name = 'inst_personal'`,
    );
    expect(rowsPersonal[0]?.inbound_mode).toBe("personal_leads_only");

    await expect(
      db.query(
        `INSERT INTO public.channel_connections (instance_name, client_id, inbound_mode)
         VALUES ('inst_bad', $1, 'invalid_mode')`,
        [TENANT_A],
      ),
    ).rejects.toThrow(/check|inbound_mode/i);
  });

  it("aplica UNIQUE(client_id, canonical_phone), PK(client_id, lid_jid) e índice de dígitos em leads_extraidos", async () => {
    await db.query(
      `INSERT INTO public.personal_contact_exclusions (client_id, canonical_phone, label)
       VALUES ($1, '5511987654321', 'Esposa'), ($2, '5511987654321', 'Outro tenant')`,
      [TENANT_A, TENANT_B],
    );

    await expect(
      db.query(
        `INSERT INTO public.personal_contact_exclusions (client_id, canonical_phone)
         VALUES ($1, '5511987654321')`,
        [TENANT_A],
      ),
    ).rejects.toThrow(/unique|personal_contact_exclusions_client_phone_key/i);

    await db.query(
      `INSERT INTO public.whatsapp_lid_mappings (client_id, lid_jid, phone_jid)
       VALUES ($1, '999888777@lid', '5511987654321@s.whatsapp.net')`,
      [TENANT_A],
    );
    await expect(
      db.query(
        `INSERT INTO public.whatsapp_lid_mappings (client_id, lid_jid, phone_jid)
         VALUES ($1, '999888777@lid', '5511900001111@s.whatsapp.net')`,
        [TENANT_A],
      ),
    ).rejects.toThrow(/unique|primary key/i);

    await db.query(
      `INSERT INTO public.leads_extraidos (client_id, "remoteJid", telefone)
       VALUES ($1, '5511987654321@s.whatsapp.net', '(11) 98765-4321')`,
      [TENANT_A],
    );

    const { rows: digitRows } = await db.query<{ digits: string }>(
      `SELECT regexp_replace(COALESCE(telefone, ''), '\\D', '', 'g') AS digits
       FROM public.leads_extraidos
       WHERE client_id = $1`,
      [TENANT_A],
    );
    expect(digitRows[0]?.digits).toBe("11987654321");

    const { rows: idxRows } = await db.query<{ indexname: string; indexdef: string }>(
      `SELECT indexname, indexdef
       FROM pg_indexes
       WHERE schemaname = 'public'
         AND indexname IN (
           'idx_personal_contact_exclusions_client',
           'idx_whatsapp_lid_mappings_client_phone',
           'idx_leads_extraidos_client_phone_digits'
         )`,
    );
    expect(idxRows.map((r) => r.indexname).sort()).toEqual([
      "idx_leads_extraidos_client_phone_digits",
      "idx_personal_contact_exclusions_client",
      "idx_whatsapp_lid_mappings_client_phone",
    ]);
  });

  it("aplica RLS lockdown (ENABLE + FORCE + REVOKE anon/authenticated + policy service_role_only)", async () => {
    for (const tbl of ["personal_contact_exclusions", "whatsapp_lid_mappings"] as const) {
      const { rows: rlsRows } = await db.query<{
        relrowsecurity: boolean;
        relforcerowsecurity: boolean;
      }>(
        `SELECT relrowsecurity, relforcerowsecurity
         FROM pg_class c
         JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = 'public' AND c.relname = $1`,
        [tbl],
      );
      expect(rlsRows[0]).toEqual({ relrowsecurity: true, relforcerowsecurity: true });

      const { rows: policies } = await db.query<{
        policyname: string;
        roles: string[];
        qual: string | null;
      }>(
        `SELECT policyname, roles, qual
         FROM pg_policies
         WHERE schemaname = 'public' AND tablename = $1`,
        [tbl],
      );
      expect(policies).toEqual([
        {
          policyname: `${tbl}_service_role_only`,
          roles: ["service_role"],
          qual: "true",
        },
      ]);

      for (const role of ["anon", "authenticated"] as const) {
        const { rows: priv } = await db.query<{ sel: boolean; ins: boolean; upd: boolean; del: boolean }>(
          `SELECT
             has_table_privilege($1, $2, 'SELECT') AS sel,
             has_table_privilege($1, $2, 'INSERT') AS ins,
             has_table_privilege($1, $2, 'UPDATE') AS upd,
             has_table_privilege($1, $2, 'DELETE') AS del`,
          [role, `public.${tbl}`],
        );
        expect(priv[0]).toEqual({ sel: false, ins: false, upd: false, del: false });

        await db.exec(`SET ROLE ${role}`);
        try {
          await expect(db.query(`SELECT 1 FROM public.${tbl} LIMIT 1`)).rejects.toThrow(
            /permission denied/i,
          );
        } finally {
          await db.exec("RESET ROLE");
        }
      }
    }
  });
});

describe("personal-mode unit & access evaluation", () => {
  beforeEach(() => {
    mockState.tables = {
      channel_connections: [],
      personal_contact_exclusions: [],
      whatsapp_lid_mappings: [],
      leads_extraidos: [],
      campaign_targets: [],
      followup_targets: [],
      contacts: [],
    };
    mockState.errors = {};
    mockState.upserts = [];
    mockState.queryLog = [];
    mockState.setSettingsCalls = [];
    mockState.setSettingsShouldThrow = false;
    mockState.axiosCalls = [];
    invalidateInstanceInboundModeCache("inst-a");
    invalidateInstanceInboundModeCache("inst-b");
    invalidateExclusionCache(TENANT_A);
    invalidateExclusionCache(TENANT_B);
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("normalizeInboundMode e isNonPersonalDirectJid tratam entradas corretamente", () => {
    expect(normalizeInboundMode("personal_leads_only")).toBe("personal_leads_only");
    expect(normalizeInboundMode("open")).toBe("open");
    expect(normalizeInboundMode(null)).toBe("open");
    expect(normalizeInboundMode("qualquer")).toBe("open");

    expect(isNonPersonalDirectJid("1203630123456@g.us")).toBe(true);
    expect(isNonPersonalDirectJid("status@broadcast")).toBe(true);
    expect(isNonPersonalDirectJid("abc@broadcast")).toBe(true);
    expect(isNonPersonalDirectJid("12345@newsletter")).toBe(true);
    expect(isNonPersonalDirectJid("5511987654321@s.whatsapp.net")).toBe(false);
    expect(isNonPersonalDirectJid("99887766@lid")).toBe(false);
    expect(isNonPersonalDirectJid("ig:17841400123")).toBe(false);
    expect(isNonPersonalDirectJid(null)).toBe(false);
  });

  it("canonicalizeExclusionPhone e parseExclusionPhonesBatch normalizam BR, validam 10..15 dígitos e deduplicam", () => {
    expect(canonicalizeExclusionPhone("11987654321")).toBe("5511987654321");
    expect(canonicalizeExclusionPhone("(11) 3333-4444")).toBe("551133334444");
    expect(canonicalizeExclusionPhone("+55 (11) 98765-4321")).toBe("5511987654321");
    expect(canonicalizeExclusionPhone("5511987654321@s.whatsapp.net")).toBe("5511987654321");
    expect(canonicalizeExclusionPhone("+1 415 555 0100")).toBe("14155550100");
    expect(canonicalizeExclusionPhone("123456789")).toBeNull();
    expect(canonicalizeExclusionPhone("1234567890123456")).toBeNull();
    expect(canonicalizeExclusionPhone("99887766@lid")).toBeNull();
    expect(canonicalizeExclusionPhone("ig:1234567")).toBeNull();
    expect(canonicalizeExclusionPhone("1203630123456@g.us")).toBeNull();

    const batch = parseExclusionPhonesBatch(
      "11987654321, (11) 98765-4321; 2133334444\n12345\r\n+55 21 3333-4444, 5531999998888",
    );
    expect(batch).toEqual(["5511987654321", "552133334444", "5531999998888"]);
  });

  it("getInstanceInboundMode usa cache TTL 15s, invalidação e fail-safe em 42703/42P01", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-06-01T12:00:00Z"));

    mockState.tables.channel_connections = [
      { instance_name: "inst-a", client_id: TENANT_A, inbound_mode: "personal_leads_only" },
    ];
    expect(await getInstanceInboundMode("inst-a", TENANT_A)).toBe("personal_leads_only");

    // Altera no banco sem invalidar: deve ler do cache
    mockState.tables.channel_connections = [
      { instance_name: "inst-a", client_id: TENANT_A, inbound_mode: "open" },
    ];
    expect(await getInstanceInboundMode("inst-a", TENANT_A)).toBe("personal_leads_only");

    // Invalida: deve ler novo valor
    invalidateInstanceInboundModeCache("inst-a");
    expect(await getInstanceInboundMode("inst-a", TENANT_A)).toBe("open");

    // Altera novamente e avança 16s: TTL expira
    mockState.tables.channel_connections = [
      { instance_name: "inst-a", client_id: TENANT_A, inbound_mode: "personal_leads_only" },
    ];
    vi.advanceTimersByTime(16_000);
    expect(await getInstanceInboundMode("inst-a", TENANT_A)).toBe("personal_leads_only");

    // Fail-safe 42703
    invalidateInstanceInboundModeCache("inst-a");
    mockState.errors.channel_connections = { code: "42703", message: "column inbound_mode does not exist" };
    expect(await getInstanceInboundMode("inst-a", TENANT_A)).toBe("open");
  });

  it("getExcludedPhoneSetForTenant e isPhoneExcludedForTenant tratam 9º dígito BR e fail-safe 42P01", async () => {
    mockState.tables.personal_contact_exclusions = [
      { client_id: TENANT_A, canonical_phone: "5511987654321" },
    ];

    const setA = await getExcludedPhoneSetForTenant(TENANT_A);
    expect(setA.has("5511987654321")).toBe(true);
    expect(setA.has("551187654321")).toBe(true);

    expect(await isPhoneExcludedForTenant(TENANT_A, "551187654321@s.whatsapp.net")).toBe(true);
    expect(await isPhoneExcludedForTenant(TENANT_B, "5511987654321@s.whatsapp.net")).toBe(false);

    invalidateExclusionCache(TENANT_A);
    mockState.errors.personal_contact_exclusions = {
      code: "42P01",
      message: "relation personal_contact_exclusions does not exist",
    };
    expect((await getExcludedPhoneSetForTenant(TENANT_A)).size).toBe(0);
    expect(await isPhoneExcludedForTenant(TENANT_A, "5511987654321@s.whatsapp.net")).toBe(false);
  });

  it("resolveAndRememberLidMapping persiste altWhatsappJid e resolve @lid em chamadas futuras", async () => {
    const direct = await resolveAndRememberLidMapping({
      clientId: TENANT_A,
      remoteJid: "11987654321",
    });
    expect(direct.effectiveJid).toBe("5511987654321@s.whatsapp.net");

    const firstLid = await resolveAndRememberLidMapping({
      clientId: TENANT_A,
      remoteJid: "12345000@lid",
      altWhatsappJid: "5511987654321@s.whatsapp.net",
    });
    expect(firstLid).toEqual({
      effectiveJid: "5511987654321@s.whatsapp.net",
      resolvedAltJid: "5511987654321@s.whatsapp.net",
    });
    expect(mockState.upserts).toHaveLength(1);

    const secondLid = await resolveAndRememberLidMapping({
      clientId: TENANT_A,
      remoteJid: "12345000@lid",
    });
    expect(secondLid).toEqual({
      effectiveJid: "5511987654321@s.whatsapp.net",
      resolvedAltJid: "5511987654321@s.whatsapp.net",
    });

    // Outro tenant não vê o mapeamento do TENANT_A
    const crossTenant = await resolveAndRememberLidMapping({
      clientId: TENANT_B,
      remoteJid: "12345000@lid",
    });
    expect(crossTenant).toEqual({
      effectiveJid: "12345000@lid",
      resolvedAltJid: null,
    });
  });

  it("evaluateInboundAccess respeita precedência: non_direct_jid > personal_blacklist (inclusive em open) > open_mode > crm_lead (sem contacts)", async () => {
    // 1. Grupos/broadcast/newsletter
    const groupRes = await evaluateInboundAccess({
      clientId: TENANT_A,
      inboundMode: "open",
      remoteJid: "1203630001@g.us",
    });
    expect(groupRes).toMatchObject({ allowed: false, reason: "non_direct_jid" });

    // 2. Blacklist vence até no modo open + com 9º dígito + via @lid
    mockState.tables.personal_contact_exclusions = [
      { client_id: TENANT_A, canonical_phone: "5511987654321" },
    ];
    mockState.tables.whatsapp_lid_mappings = [
      { client_id: TENANT_A, lid_jid: "777666@lid", phone_jid: "551187654321@s.whatsapp.net" },
    ];
    const blacklistedInOpen = await evaluateInboundAccess({
      clientId: TENANT_A,
      inboundMode: "open",
      remoteJid: "777666@lid",
    });
    expect(blacklistedInOpen).toEqual({
      allowed: false,
      reason: "personal_blacklist",
      effectiveJid: "551187654321@s.whatsapp.net",
      inboundMode: "open",
    });

    // 3. Modo open para não-lead (inclusive Instagram)
    const openNonLead = await evaluateInboundAccess({
      clientId: TENANT_A,
      inboundMode: "open",
      remoteJid: "5511911112222@s.whatsapp.net",
    });
    expect(openNonLead).toMatchObject({ allowed: true, reason: "open_mode" });

    const openIg = await evaluateInboundAccess({
      clientId: TENANT_A,
      inboundMode: "open",
      remoteJid: "ig:17841400999888",
    });
    expect(openIg).toMatchObject({ allowed: true, reason: "open_mode" });

    // 4. Modo personal_leads_only: contacts NÃO dá permissão
    mockState.tables.contacts = [
      { client_id: TENANT_A, remote_jid: "5511911112222@s.whatsapp.net" },
    ];
    const onlyInContacts = await evaluateInboundAccess({
      client_id: TENANT_A,
      clientId: TENANT_A,
      inboundMode: "personal_leads_only",
      remoteJid: "5511911112222@s.whatsapp.net",
    } as Parameters<typeof evaluateInboundAccess>[0]);
    expect(onlyInContacts).toMatchObject({ allowed: false, reason: "not_a_crm_lead" });
    expect(mockState.queryLog.some((q) => q.table === "contacts")).toBe(false);

    // 5. Isolamento por tenant: lead no TENANT_B não libera TENANT_A
    mockState.tables.leads_extraidos = [
      { id: 10, client_id: TENANT_B, remoteJid: "5511911112222@s.whatsapp.net", telefone: "11911112222" },
      { id: 20, client_id: TENANT_A, remoteJid: null, telefone: "(11) 98888-5555" },
      { id: 21, client_id: TENANT_A, remoteJid: null, telefone: "(21) 98888-5555" },
      { id: 22, client_id: TENANT_A, remoteJid: "5511977778888@s.whatsapp.net", telefone: null },
    ];
    const crossTenantDenied = await evaluateInboundAccess({
      clientId: TENANT_A,
      inboundMode: "personal_leads_only",
      remoteJid: "5511911112222@s.whatsapp.net",
    });
    expect(crossTenantDenied).toMatchObject({ allowed: false, reason: "not_a_crm_lead" });

    // 6. Match por remoteJid direto em leads_extraidos
    const directLead = await evaluateInboundAccess({
      clientId: TENANT_A,
      inboundMode: "personal_leads_only",
      remoteJid: "5511977778888@s.whatsapp.net",
    });
    expect(directLead).toEqual({
      allowed: true,
      reason: "crm_lead",
      effectiveJid: "5511977778888@s.whatsapp.net",
      inboundMode: "personal_leads_only",
      leadId: 22,
    });

    // 7. Match por telefone formatado + variação de 9º dígito BR (DDD 11 bate, DDD 31 com mesmo sufixo 5555 rejeita)
    const formattedBr9 = await evaluateInboundAccess({
      clientId: TENANT_A,
      inboundMode: "personal_leads_only",
      remoteJid: "551188885555@s.whatsapp.net",
    });
    expect(formattedBr9).toEqual({
      allowed: true,
      reason: "crm_lead",
      effectiveJid: "551188885555@s.whatsapp.net",
      inboundMode: "personal_leads_only",
      leadId: 20,
    });

    const wrongDddSameSuffix = await evaluateInboundAccess({
      clientId: TENANT_A,
      inboundMode: "personal_leads_only",
      remoteJid: "5531988885555@s.whatsapp.net",
    });
    expect(wrongDddSameSuffix).toMatchObject({ allowed: false, reason: "not_a_crm_lead" });

    // 8. Match via campaign_targets e followup_targets
    mockState.tables.campaign_targets = [
      { id: "ct-1", client_id: TENANT_A, remote_jid: "5511966667777@s.whatsapp.net" },
    ];
    const campaignMatch = await evaluateInboundAccess({
      clientId: TENANT_A,
      inboundMode: "personal_leads_only",
      remoteJid: "551166667777@s.whatsapp.net",
    });
    expect(campaignMatch).toMatchObject({ allowed: true, reason: "crm_lead" });

    mockState.tables.followup_targets = [
      { id: "ft-1", client_id: TENANT_A, remote_jid: "5511955556666@s.whatsapp.net" },
    ];
    const followupMatch = await evaluateInboundAccess({
      clientId: TENANT_A,
      inboundMode: "personal_leads_only",
      remoteJid: "5511955556666@s.whatsapp.net",
    });
    expect(followupMatch).toMatchObject({ allowed: true, reason: "crm_lead" });
  });

  it("getEvolutionSettingsForMode, evolution.setSettings e syncProviderPersonalModeSettings preservam defaults e aplicam modo pessoal", async () => {
    expect(getEvolutionSettingsForMode("personal_leads_only", "evolution")).toEqual({
      rejectCall: false,
      msgCall: "",
      groupsIgnore: true,
      alwaysOnline: false,
      readMessages: false,
      readStatus: false,
      syncFullHistory: false,
    });

    expect(getEvolutionSettingsForMode("open", "evolution")).toEqual({
      rejectCall: true,
      msgCall: "No momento não atendemos por chamadas. Envie uma mensagem.",
      groupsIgnore: false,
      alwaysOnline: false,
      readMessages: false,
      readStatus: false,
      syncFullHistory: false,
    });

    expect(getEvolutionSettingsForMode("personal_leads_only", "evolution_go")).toEqual({
      alwaysOnline: false,
      readMessages: false,
      rejectCall: false,
      ignoreGroups: true,
      ignoreStatus: true,
    });

    expect(getEvolutionSettingsForMode("open", "evolution_go")).toEqual({
      alwaysOnline: true,
      readMessages: true,
      rejectCall: true,
      ignoreGroups: true,
      ignoreStatus: true,
    });

    const syncV2 = await syncProviderPersonalModeSettings({
      instanceName: "inst-a",
      provider: "evolution",
      inboundMode: "personal_leads_only",
    });
    expect(syncV2).toEqual({ ok: true });
    expect(mockState.setSettingsCalls[0]).toEqual({
      instance: "inst-a",
      overrides: {
        rejectCall: false,
        msgCall: "",
        groupsIgnore: true,
        alwaysOnline: false,
        readMessages: false,
        readStatus: false,
        syncFullHistory: false,
      },
    });

    // Erro de provider nunca quebra chamador
    mockState.setSettingsShouldThrow = true;
    const syncErr = await syncProviderPersonalModeSettings({
      instanceName: "inst-a",
      provider: "evolution",
      inboundMode: "open",
    });
    expect(syncErr).toEqual({ ok: false, error: "Evolution offline" });

    // Evolution GO com goInstanceId dispara PUT /advanced-settings
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response(JSON.stringify({ ok: true }), { status: 200 }));
    const syncGo = await syncProviderPersonalModeSettings({
      instanceName: "inst-go",
      provider: "evolution_go",
      inboundMode: "personal_leads_only",
      providerConfig: { goInstanceId: "go-123", evo_go_token: "inst-token-abc" },
    });
    expect(syncGo).toEqual({ ok: true });
    expect(fetchSpy).toHaveBeenCalledWith(
      "https://evo-go.example.com/instance/go-123/advanced-settings",
      expect.objectContaining({
        method: "PUT",
        body: JSON.stringify({
          alwaysOnline: false,
          readMessages: false,
          rejectCall: false,
          ignoreGroups: true,
          ignoreStatus: true,
        }),
      }),
    );

    // Verifica que evolution.setSettings real (unmocked) envia defaults completos sem overrides
    const actualEvo = await vi.importActual<typeof import("@/lib/evolution")>("@/lib/evolution");
    const origSupaUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
    const origSupaSr = process.env.SUPABASE_SERVICE_ROLE_KEY;
    const origEvoUrl = process.env.EVOLUTION_API_URL;
    const origEvoKey = process.env.EVOLUTION_API_KEY;
    delete process.env.NEXT_PUBLIC_SUPABASE_URL;
    delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    process.env.EVOLUTION_API_URL = "https://evo.example.com";
    process.env.EVOLUTION_API_KEY = "evo-key";

    try {
      actualEvo.invalidateEvolutionCache();
      await actualEvo.evolution.setSettings("inst-real");
      expect(mockState.axiosCalls[0]).toMatchObject({
        url: expect.stringMatching(/\/settings\/set\/inst-real$/),
        method: "POST",
        data: {
          rejectCall: true,
          msgCall: "No momento não atendemos por chamadas. Envie uma mensagem.",
          groupsIgnore: false,
          alwaysOnline: false,
          readMessages: false,
          readStatus: false,
          syncFullHistory: false,
        },
      });
      await actualEvo.evolution.setSettings("inst-real", {
        rejectCall: false,
        msgCall: "",
        groupsIgnore: true,
      });
      expect(mockState.axiosCalls[1]).toMatchObject({
        url: expect.stringMatching(/\/settings\/set\/inst-real$/),
        method: "POST",
        data: {
          rejectCall: false,
          msgCall: "",
          groupsIgnore: true,
          alwaysOnline: false,
          readMessages: false,
          readStatus: false,
          syncFullHistory: false,
        },
      });
    } finally {
      if (origSupaUrl !== undefined) process.env.NEXT_PUBLIC_SUPABASE_URL = origSupaUrl;
      if (origSupaSr !== undefined) process.env.SUPABASE_SERVICE_ROLE_KEY = origSupaSr;
      if (origEvoUrl !== undefined) process.env.EVOLUTION_API_URL = origEvoUrl;
      else delete process.env.EVOLUTION_API_URL;
      if (origEvoKey !== undefined) process.env.EVOLUTION_API_KEY = origEvoKey;
      else delete process.env.EVOLUTION_API_KEY;
    }
  });

  it("reference check: evolution.setSettings mock é compatível com interface", () => {
    expect(typeof evolution.setSettings).toBe("function");
  });
});
