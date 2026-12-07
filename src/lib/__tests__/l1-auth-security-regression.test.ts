// @vitest-environment node
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { NextRequest } from "next/server";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  dbHandler: null as ((table: string, op: string, filters: Array<[string, unknown]>, payload?: unknown) => unknown) | null,
  rpcHandler: null as ((fn: string, args: unknown) => unknown) | null,
}));

function makeSupabaseChain(table: string) {
  let op = "select";
  let payload: unknown;
  const filters: Array<[string, unknown]> = [];

  const run = () => {
    if (state.dbHandler) {
      return state.dbHandler(table, op, filters, payload);
    }
    return { data: null, error: null };
  };

  const chain: Record<string, unknown> = {
    select: () => chain,
    insert: (p: unknown) => {
      op = "insert";
      payload = p;
      return chain;
    },
    update: (p: unknown) => {
      op = "update";
      payload = p;
      return chain;
    },
    upsert: (p: unknown) => {
      op = "upsert";
      payload = p;
      return chain;
    },
    delete: () => {
      op = "delete";
      return chain;
    },
    eq: (col: string, val: unknown) => {
      filters.push([col, val]);
      return chain;
    },
    neq: (col: string, val: unknown) => {
      filters.push([`neq:${col}`, val]);
      return chain;
    },
    is: (col: string, val: unknown) => {
      filters.push([`is:${col}`, val]);
      return chain;
    },
    in: () => chain,
    gte: () => chain,
    order: () => chain,
    limit: () => chain,
    range: async () => run(),
    single: async () => run(),
    maybeSingle: async () => run(),
    then: (resolveFn: (v: unknown) => unknown, rejectFn: (e: unknown) => unknown) =>
      Promise.resolve(run()).then(resolveFn, rejectFn),
  };

  return chain;
}

vi.mock("@/lib/supabase_admin", () => ({
  supabaseAdmin: {
    from: (table: string) => makeSupabaseChain(table),
    rpc: (fn: string, args: unknown) =>
      state.rpcHandler ? state.rpcHandler(fn, args) : Promise.resolve({ data: null, error: { message: "rpc missing" } }),
  },
}));

const readSql = (relPath: string) => readFileSync(resolve(process.cwd(), relPath), "utf8");

describe("L1 Security Regression — BUG-001 (PGlite RLS Lockdown & auth_sessions.actor_id)", () => {
  let db: PGlite;

  beforeAll(async () => {
    db = new PGlite();
    await db.exec(`
      CREATE ROLE anon NOINHERIT;
      CREATE ROLE authenticated NOINHERIT;
      CREATE ROLE service_role BYPASSRLS;
      CREATE SCHEMA IF NOT EXISTS auth;
      CREATE OR REPLACE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS 'SELECT NULL::uuid';
      CREATE OR REPLACE FUNCTION auth.role() RETURNS text LANGUAGE sql STABLE AS 'SELECT ''service_role''::text';
      CREATE SCHEMA IF NOT EXISTS storage;
      CREATE TABLE storage.buckets(id text PRIMARY KEY, name text, public boolean, file_size_limit bigint, allowed_mime_types text[]);
      CREATE TABLE storage.objects(id uuid PRIMARY KEY DEFAULT gen_random_uuid(), bucket_id text);
      ALTER TABLE storage.objects ENABLE ROW LEVEL SECURITY;
    `);

    const canonicalSql = readSql("migrations/SETUP_COMPLETO.sql");
    const tableBlocks = canonicalSql.match(/CREATE TABLE IF NOT EXISTS public\.[a-zA-Z0-9_]+ \([\s\S]*?\n\);/g) || [];
    for (const block of tableBlocks) {
      const normalizedBlock = block
        .replace(/vector\(\d+\)/gi, "text")
        .replace(/is_from_me[^\n]+,/i, "is_from_me boolean DEFAULT false,");
      await db.exec(normalizedBlock);
    }

    await db.exec(readSql("migrations/016_website_studio.sql"));
    await db.exec(readSql("migrations/017_dashboard_tasks.sql"));
    await db.exec(readSql("migrations/018_agent_followups_FINAL.sql"));
    await db.exec(readSql("migrations/019_backup_config.sql"));
    await db.exec(readSql("migrations/020_backup_security_runs.sql"));
    await db.exec(readSql("migrations/021_agent_followup_claims.sql"));
    await db.exec(readSql("migrations/022_backup_diagnostics.sql"));
    await db.exec(readSql("migrations/024_enterprise_security_hardening.sql"));
    await db.exec(readSql("migrations/025_prospeccao_autonoma_previa.sql"));
    await db.exec(readSql("migrations/026_whatsapp_warmup.sql"));
    await db.exec(readSql("migrations/027_whatsapp_warmup_schema_fix.sql"));
    await db.exec(readSql("migrations/028_whatsapp_warmup_swarm_groups.sql"));
    await db.exec(readSql("migrations/029_followup_reschedule.sql"));
    await db.exec(readSql("migrations/030_proxy_pool.sql"));
    await db.exec(readSql("migrations/031_warmup_passport_and_mentor.sql"));
    await db.exec(readSql("migrations/032_mmzap_browser_governor.sql"));
    await db.exec(readSql("migrations/037_instagram_channel.sql"));
    await db.exec(readSql("migrations/038_agent_enterprise_hardening_scale.sql"));
    await db.exec(readSql("migrations/039_saas_security_and_bugfixes.sql"));
    await db.exec(readSql("migrations/040_autonomous_closer_and_followup_hardening.sql"));

    const migration041 = readSql("migrations/041_lockdown_remaining_rls_and_actor_sessions.sql");
    // Executa 2x para provar idempotência total
    await db.exec(migration041);
    await db.exec(migration041);
  }, 60_000);

  afterAll(async () => {
    await db?.close();
  });

  it("bloqueia 100% das tabelas public para anon e authenticated com ENABLE + FORCE RLS e REVOKE ALL", async () => {
    const { rows: tables } = await db.query<{ relname: string; relrowsecurity: boolean; relforcerowsecurity: boolean }>(
      `SELECT c.relname, c.relrowsecurity, c.relforcerowsecurity
       FROM pg_class c
       JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p')
       ORDER BY c.relname`,
    );

    const tableNames = tables.map((t) => t.relname);
    expect(tableNames).toEqual(
      expect.arrayContaining([
        "agent_settings",
        "channel_connections",
        "leads_extraidos",
        "contacts",
        "sessions",
        "chats_dashboard",
        "appointments",
        "campaigns",
        "campaign_targets",
        "followup_campaigns",
        "followup_targets",
        "automations",
        "agent_stages",
        "agent_knowledge",
        "instagram_dm_queue",
        "webhook_logs",
        "auth_sessions",
        "clients",
      ]),
    );

    for (const row of tables) {
      expect(row.relrowsecurity, `${row.relname} relrowsecurity`).toBe(true);
      expect(row.relforcerowsecurity, `${row.relname} relforcerowsecurity`).toBe(true);

      const { rows: badPolicies } = await db.query<{ policyname: string }>(
        `SELECT policyname
         FROM pg_policies
         WHERE schemaname = 'public'
           AND tablename = $1
           AND (
             roles::text[] && ARRAY['public', 'anon', 'authenticated']
             OR coalesce(qual, '') ~* 'auth\\.uid'
             OR coalesce(with_check, '') ~* 'auth\\.uid'
           )`,
        [row.relname],
      );
      expect(badPolicies, `policies permissivas em ${row.relname}`).toEqual([]);
    }

    for (const role of ["anon", "authenticated"] as const) {
      await db.exec(`SET ROLE ${role}`);
      try {
        for (const tbl of tableNames) {
          await expect(db.query(`SELECT 1 FROM public."${tbl}" LIMIT 1`)).rejects.toThrow(/permission denied/i);
        }
      } finally {
        await db.exec("RESET ROLE");
      }
    }
  });

  it("adiciona coluna actor_id e índice idx_auth_sessions_actor em auth_sessions", async () => {
    const { rows: cols } = await db.query<{ column_name: string; data_type: string }>(
      `SELECT column_name, data_type
       FROM information_schema.columns
       WHERE table_schema = 'public' AND table_name = 'auth_sessions' AND column_name = 'actor_id'`,
    );
    expect(cols).toEqual([{ column_name: "actor_id", data_type: "uuid" }]);

    const { rows: idxs } = await db.query<{ indexname: string }>(
      `SELECT indexname FROM pg_indexes WHERE schemaname = 'public' AND tablename = 'auth_sessions'`,
    );
    expect(idxs.map((i) => i.indexname)).toContain("idx_auth_sessions_actor");
  });
});

describe("L1 Security Regression — BUG-004, BUG-005, BUG-006, BUG-011 & BUG-063", () => {
  const ORIG_ENV = { ...process.env };

  beforeEach(async () => {
    vi.clearAllMocks();
    state.dbHandler = null;
    state.rpcHandler = null;
    process.env.AUTH_SECRET = "l1-regression-auth-secret-0123456789";
    process.env.SUPABASE_SERVICE_ROLE_KEY = "test-service-role-secret";
    process.env.NEXT_PUBLIC_SUPABASE_URL = "https://placeholder.supabase.co";
    const { resetAuthRateLimitsForTests, setAuthRateLimitRedisExecutorForTests } = await import(
      "@/lib/auth-rate-limit"
    );
    resetAuthRateLimitsForTests();
    setAuthRateLimitRedisExecutorForTests(null);
    const { resetSaasLimitsStateForTests } = await import("@/lib/saas-limits");
    resetSaasLimitsStateForTests();
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    process.env = { ...ORIG_ENV };
    const { setAuthRateLimitRedisExecutorForTests } = await import("@/lib/auth-rate-limit");
    setAuthRateLimitRedisExecutorForTests(null);
  });

  it("BUG-004: POST /api/auth/login retorna 429 após >10 tentativas no mesmo email mesmo variando X-Forwarded-For", async () => {
    const { hashPassword } = await import("@/lib/auth");
    const pwHash = await hashPassword("SenhaCorreta!123");

    state.dbHandler = (table) => {
      if (table === "clients") {
        return {
          data: {
            id: "c-victim",
            name: "Victim",
            email: "victim@example.com",
            password_hash: pwHash,
            is_admin: false,
            is_active: true,
            features: {},
          },
          error: null,
        };
      }
      return { data: null, error: null };
    };

    const { POST } = await import("@/app/api/auth/login/route");

    const statuses: number[] = [];
    for (let i = 1; i <= 12; i++) {
      const res = await POST(
        new NextRequest("http://localhost/api/auth/login", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-forwarded-for": `198.51.100.${i}`,
            "x-real-ip": `198.51.100.${i}`,
          },
          body: JSON.stringify({ email: i % 2 === 0 ? "  VICTIM@Example.COM " : "victim@example.com", password: "wrong" }),
        }),
      );
      statuses.push(res.status);
    }

    expect(statuses.slice(0, 9).every((s) => s === 401)).toBe(true);
    expect(statuses.slice(9)).toEqual([429, 429, 429]);
  });

  it("BUG-004 (Redis): usa executor Redis quando configurado e bloqueia por email entre réplicas", async () => {
    const redisStore = new Map<string, number>();
    const { setAuthRateLimitRedisExecutorForTests } = await import("@/lib/auth-rate-limit");
    setAuthRateLimitRedisExecutorForTests(async (args) => {
      const cmd = String(args[0] || "").toUpperCase();
      if (cmd === "GET") {
        return redisStore.has(args[1]) ? String(redisStore.get(args[1])) : null;
      }
      if (cmd === "PTTL") {
        return 60_000;
      }
      if (cmd === "DEL") {
        redisStore.delete(args[1]);
        return 1;
      }
      if (cmd === "EVAL") {
        const key = args[3];
        const next = (redisStore.get(key) || 0) + 1;
        redisStore.set(key, next);
        return `${next}:60000`;
      }
      return null;
    });

    state.dbHandler = () => ({ data: null, error: null });
    const { POST } = await import("@/app/api/auth/login/route");

    for (let i = 1; i <= 9; i++) {
      const res = await POST(
        new NextRequest("http://localhost/api/auth/login", {
          method: "POST",
          headers: { "Content-Type": "application/json", "x-forwarded-for": `203.0.113.${i}` },
          body: JSON.stringify({ email: "redis-target@example.com", password: "bad" }),
        }),
      );
      expect(res.status).toBe(401);
    }

    const blocked = await POST(
      new NextRequest("http://localhost/api/auth/login", {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-forwarded-for": "203.0.113.99" },
        body: JSON.stringify({ email: "redis-target@example.com", password: "bad" }),
      }),
    );
    expect(blocked.status).toBe(429);
  });

  it("BUG-005: persiste actor_id em auth_sessions, revoga actor_id em revokeAllClientSessions e bloqueia impersonation após desativar admin", async () => {
    const insertedSessions: Array<Record<string, unknown>> = [];
    const revokedFilters: Array<Array<[string, unknown]>> = [];

    const adminRow = { id: "admin-a", name: "Admin A", email: "admin@a.com", is_admin: true, is_active: true };
    const tenantRow = { id: "tenant-b", name: "Tenant B", email: "b@b.com", is_admin: false, is_active: true };
    let sessionRevoked = false;

    const { createAuthSession, hashToken, revokeAllClientSessions, signSession } = await import("@/lib/auth");
    const { requireClientId } = await import("@/lib/tenant");

    state.dbHandler = (table, op, filters, payload) => {
      if (table === "auth_sessions" && op === "insert") {
        insertedSessions.push(payload as Record<string, unknown>);
        return { data: { id: "sess-imp-1" }, error: null };
      }
      if (table === "auth_sessions" && op === "update") {
        revokedFilters.push([...filters]);
        const matchActor = filters.some(([c, v]) => c === "actor_id" && v === "admin-a");
        if (matchActor) sessionRevoked = true;
        return { error: null };
      }
      if (table === "auth_sessions" && op === "select") {
        return {
          data: sessionRevoked
            ? { id: "sess-imp-1", revoked_at: "2026-12-07T00:00:00Z", expires_at: "2027-01-01T00:00:00Z" }
            : { id: "sess-imp-1", revoked_at: null, expires_at: "2027-01-01T00:00:00Z" },
          error: null,
        };
      }
      if (table === "clients" && op === "select") {
        const idFilter = filters.find(([c]) => c === "id")?.[1];
        if (idFilter === "admin-a") return { data: adminRow, error: null };
        if (idFilter === "tenant-b") return { data: tenantRow, error: null };
        return { data: null, error: null };
      }
      return { data: null, error: null };
    };

    const impToken = await signSession({
      sessionId: "sess-imp-1",
      clientId: "tenant-b",
      actorId: "admin-a",
      email: "b@b.com",
      name: "Tenant B",
      isAdmin: false,
      impersonating: true,
      features: {},
    });

    await createAuthSession({
      id: "sess-imp-1",
      clientId: "tenant-b",
      actorId: "admin-a",
      impersonatedAs: "tenant-b",
      token: impToken,
    });

    expect(insertedSessions[0]).toMatchObject({
      id: "sess-imp-1",
      client_id: "tenant-b",
      actor_id: "admin-a",
      impersonated_as: "tenant-b",
      token_hash: hashToken(impToken),
    });

    const req = new NextRequest("http://localhost/api/leads", {
      headers: { cookie: `sdr_session=${impToken}` },
    });

    const okCtx = await requireClientId(req);
    expect(okCtx.ok).toBe(true);

    // 1) Desativa Admin A diretamente no banco (mesmo antes do revoke) -> fail-closed 401
    adminRow.is_active = false;
    const deactivatedCtx = await requireClientId(req);
    expect(deactivatedCtx.ok).toBe(false);
    if (!deactivatedCtx.ok) expect(deactivatedCtx.response.status).toBe(401);

    // 2) Reativa Admin A e desativa Tenant B -> fail-closed 403
    adminRow.is_active = true;
    tenantRow.is_active = false;
    const tenantOffCtx = await requireClientId(req);
    expect(tenantOffCtx.ok).toBe(false);
    if (!tenantOffCtx.ok) expect(tenantOffCtx.response.status).toBe(403);

    // 3) Reativa Tenant B, mas chama revokeAllClientSessions("admin-a") -> revoga por actor_id e bloqueia 401
    tenantRow.is_active = true;
    await revokeAllClientSessions("admin-a");
    expect(revokedFilters.some((f) => f.some(([c, v]) => c === "client_id" && v === "admin-a"))).toBe(true);
    expect(revokedFilters.some((f) => f.some(([c, v]) => c === "actor_id" && v === "admin-a"))).toBe(true);

    const revokedCtx = await requireClientId(req);
    expect(revokedCtx.ok).toBe(false);
    if (!revokedCtx.ok) expect(revokedCtx.response.status).toBe(401);
  });

  it("BUG-006: isClientActiveCached e getTenantMonthlyAiUsage/checkTenantAiQuota falham fechado em erro de DB sem cache válido", async () => {
    const { isClientActiveCached, getTenantMonthlyAiUsage, checkTenantAiQuota } = await import("@/lib/saas-limits");

    state.dbHandler = (table) => {
      if (table === "clients") {
        return { data: null, error: { message: "supabase timeout" } };
      }
      if (table === "app_settings") {
        return { data: { value: JSON.stringify({ plan: "starter", monthly_token_limit: 500_000, monthly_usd_limit: 5 }) }, error: null };
      }
      if (table === "ai_token_usage") {
        return { data: null, error: { message: "read error" } };
      }
      return { data: null, error: null };
    };

    expect(await isClientActiveCached("tenant-db-err")).toBe(false);

    const usage = await getTenantMonthlyAiUsage("tenant-db-err");
    expect(usage.error).toBe(true);

    const quota = await checkTenantAiQuota("tenant-db-err", false);
    expect(quota.allowed).toBe(false);
    expect(quota.reason).toBeTruthy();

    // Exceção lançada no driver Supabase também falha fechado
    state.dbHandler = () => {
      throw new Error("network crash");
    };
    expect(await isClientActiveCached("tenant-throw")).toBe(false);
    expect((await checkTenantAiQuota("tenant-throw", false)).allowed).toBe(false);
  });

  it("BUG-011: POST /api/auth/change-password retorna 429 após 5 falhas de currentPassword e revoga sessões", async () => {
    const { hashPassword, signSession } = await import("@/lib/auth");
    const pwHash = await hashPassword("MinhaSenhaAtual!1");
    const revokedActors: string[] = [];

    state.dbHandler = (table, op, filters) => {
      if (table === "auth_sessions" && op === "select") {
        return {
          data: { id: "sess-chpw", revoked_at: null, expires_at: "2027-01-01T00:00:00Z" },
          error: null,
        };
      }
      if (table === "auth_sessions" && op === "update") {
        const actorFilter = filters.find(([c]) => c === "actor_id")?.[1];
        if (typeof actorFilter === "string") revokedActors.push(actorFilter);
        return { error: null };
      }
      if (table === "clients" && op === "select") {
        return {
          data: {
            id: "actor-chpw",
            name: "User",
            email: "u@example.com",
            password_hash: pwHash,
            is_admin: false,
            is_active: true,
            features: {},
          },
          error: null,
        };
      }
      return { data: null, error: null };
    };

    const token = await signSession({
      sessionId: "sess-chpw",
      clientId: "actor-chpw",
      actorId: "actor-chpw",
      email: "u@example.com",
      name: "User",
      isAdmin: false,
      impersonating: false,
      features: {},
    });

    const { POST } = await import("@/app/api/auth/change-password/route");
    const statuses: number[] = [];

    for (let i = 1; i <= 6; i++) {
      const res = await POST(
        new NextRequest("http://localhost/api/auth/change-password", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            cookie: `sdr_session=${token}`,
            "x-forwarded-for": "192.0.2.50",
          },
          body: JSON.stringify({ currentPassword: `errada-${i}`, newPassword: "NovaSenhaForte!99" }),
        }),
      );
      statuses.push(res.status);
    }

    expect(statuses.slice(0, 5)).toEqual([403, 403, 403, 403, 403]);
    expect(statuses[5]).toBe(429);
    expect(revokedActors).toContain("actor-chpw");
  });

  it("BUG-063: proxy.ts verifica revogação em auth_sessions via REST e redireciona SSR para /login (fail-closed)", async () => {
    const { signSession, SESSION_COOKIE } = await import("@/lib/auth-edge");
    const { proxy } = await import("@/proxy");

    const token = await signSession({
      sessionId: "sess-proxy-1",
      clientId: "tenant-1",
      actorId: "tenant-1",
      email: "u@example.com",
      name: "User",
      isAdmin: false,
      impersonating: false,
      features: { leads: true },
    });

    process.env.NEXT_PUBLIC_SUPABASE_URL = "http://127.0.0.1:3999";
    process.env.SUPABASE_SERVICE_ROLE_KEY = "srv-key-real-mock-value";

    // 1) Sessão ativa -> 200 (next)
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/rest/v1/clients")) {
        return new Response(JSON.stringify([{ is_active: true }]), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response(JSON.stringify([{ id: "sess-proxy-1", revoked_at: null, expires_at: "2027-01-01T00:00:00Z" }]), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    const activeRes = await proxy(
      new NextRequest("http://localhost/leads", { headers: { cookie: `${SESSION_COOKIE}=${token}` } }),
    );
    expect(activeRes.status).toBe(200);
    expect(activeRes.headers.get("x-middleware-next")).toBe("1");
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // 2) Sessão revogada -> 307 redirect /login em página SSR e 401 em API
    fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify([{ id: "sess-proxy-1", revoked_at: "2026-12-07T01:00:00Z", expires_at: "2027-01-01T00:00:00Z" }]),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    );
    const revokedPage = await proxy(
      new NextRequest("http://localhost/leads", { headers: { cookie: `${SESSION_COOKIE}=${token}` } }),
    );
    expect(revokedPage.status).toBe(307);
    expect(revokedPage.headers.get("location")).toContain("/login");
    expect(revokedPage.cookies.get(SESSION_COOKIE)?.value ?? "").toBe("");

    fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify([{ id: "sess-proxy-1", revoked_at: "2026-12-07T01:00:00Z", expires_at: "2027-01-01T00:00:00Z" }]),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    );
    const revokedApi = await proxy(
      new NextRequest("http://localhost/api/leads", { headers: { cookie: `${SESSION_COOKIE}=${token}` } }),
    );
    expect(revokedApi.status).toBe(401);

    // 3) Erro REST / 500 quando DB está configurado -> fail-closed 307 /login
    fetchMock.mockResolvedValueOnce(new Response("error", { status: 500 }));
    const dbErrorPage = await proxy(
      new NextRequest("http://localhost/leads", { headers: { cookie: `${SESSION_COOKIE}=${token}` } }),
    );
    expect(dbErrorPage.status).toBe(307);
    expect(dbErrorPage.headers.get("location")).toContain("/login");

    // 4) Placeholder offline -> não chama fetch e aceita JWT válido
    fetchMock.mockClear();
    process.env.SUPABASE_SERVICE_ROLE_KEY = "test-service-role-secret";
    process.env.NEXT_PUBLIC_SUPABASE_URL = "https://placeholder.supabase.co";
    const offlinePage = await proxy(
      new NextRequest("http://localhost/leads", { headers: { cookie: `${SESSION_COOKIE}=${token}` } }),
    );
    expect(offlinePage.status).toBe(200);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
