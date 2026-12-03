// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const TENANT_A = "11111111-1111-4111-8111-111111111111";
const TENANT_B = "22222222-2222-4222-8222-222222222222";

const mocks = vi.hoisted(() => {
  const rows: Record<string, Array<Record<string, unknown>>> = {
    agent_settings: [],
    app_settings: [],
    appointments: [],
    leads_extraidos: [],
    ai_organizer_config: [],
  };
  let nextInsertedId = 500;

  const mockAuth = vi.fn();
  const mockInvalidateCache = vi.fn();
  const mockAssertAgentQuota = vi.fn().mockResolvedValue(null);
  const mockSyncAgent = vi.fn().mockResolvedValue({ pulled: 2, upserted: 2 });

  const mockGenerateAuthUrl = vi.fn(() => "https://accounts.google.com/o/oauth2/v2/auth?mock=1");
  const mockGetToken = vi.fn();
  const mockSetCredentials = vi.fn();
  const mockUserinfoGet = vi.fn();
  const mockCalendarEventsDelete = vi.fn().mockResolvedValue({});
  const mockCalendarFreebusyQuery = vi.fn().mockResolvedValue({ data: { calendars: {} } });
  const mockCalendarEventsList = vi.fn().mockResolvedValue({ data: { items: [] } });

  class Query implements PromiseLike<{ data: unknown; error: null }> {
    private op: "select" | "insert" | "update" | "upsert" | "delete" = "select";
    private payload: unknown = null;
    private filters: Array<(row: Record<string, unknown>) => boolean> = [];
    private singleMode: "none" | "single" | "maybeSingle" = "none";
    private limitNum: number | null = null;

    constructor(private readonly table: string) {}

    select() {
      return this;
    }
    insert(payload: unknown) {
      this.op = "insert";
      this.payload = payload;
      return this;
    }
    update(payload: unknown) {
      this.op = "update";
      this.payload = payload;
      return this;
    }
    upsert(payload: unknown) {
      this.op = "upsert";
      this.payload = payload;
      return this;
    }
    delete() {
      this.op = "delete";
      return this;
    }
    eq(col: string, val: unknown) {
      this.filters.push((r) => String(r[col]) === String(val) && r[col] !== null && val !== null ? r[col] == val : r[col] === val);
      return this;
    }
    neq(col: string, val: unknown) {
      this.filters.push((r) => String(r[col]) !== String(val));
      return this;
    }
    in(col: string, vals: unknown[]) {
      const set = new Set(vals.map((v) => String(v)));
      this.filters.push((r) => set.has(String(r[col])));
      return this;
    }
    not(col: string, _op: string, val: unknown) {
      if (val === null) this.filters.push((r) => r[col] !== null && r[col] !== undefined);
      return this;
    }
    gte() {
      return this;
    }
    lte() {
      return this;
    }
    order() {
      return this;
    }
    limit(n: number) {
      this.limitNum = n;
      return this;
    }
    single() {
      this.singleMode = "single";
      return this;
    }
    maybeSingle() {
      this.singleMode = "maybeSingle";
      return this;
    }

    then<TResult1 = { data: unknown; error: null }, TResult2 = never>(
      onfulfilled?: ((v: { data: unknown; error: null }) => TResult1 | PromiseLike<TResult1>) | null,
      onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
    ): PromiseLike<TResult1 | TResult2> {
      const result = this.exec();
      return Promise.resolve(result).then(onfulfilled, onrejected);
    }

    private exec(): { data: unknown; error: null } {
      const tableRows = (rows[this.table] ||= []);
      const matching = tableRows.filter((r) => this.filters.every((fn) => fn(r)));

      if (this.op === "insert") {
        const items = Array.isArray(this.payload) ? this.payload : [this.payload];
        const inserted = items.map((item) => {
          const rec = { ...(item as Record<string, unknown>) };
          if (rec.id === undefined) rec.id = ++nextInsertedId;
          tableRows.push(rec);
          return rec;
        });
        const out =
          this.singleMode !== "none" ? (inserted[0] ?? null) : inserted;
        return { data: out, error: null };
      }

      if (this.op === "upsert") {
        const items = Array.isArray(this.payload) ? this.payload : [this.payload];
        for (const item of items) {
          const rec = item as Record<string, unknown>;
          const idx = tableRows.findIndex((r) => r.key && r.key === rec.key);
          if (idx >= 0) tableRows[idx] = { ...tableRows[idx], ...rec };
          else tableRows.push({ ...rec });
        }
        return { data: items, error: null };
      }

      if (this.op === "update") {
        for (const r of matching) {
          Object.assign(r, this.payload as Record<string, unknown>);
        }
        const out =
          this.singleMode !== "none" ? (matching[0] ?? null) : matching;
        return { data: out, error: null };
      }

      if (this.op === "delete") {
        rows[this.table] = tableRows.filter((r) => !matching.includes(r));
        return { data: null, error: null };
      }

      const sliced = this.limitNum ? matching.slice(0, this.limitNum) : matching;
      const out = this.singleMode !== "none" ? (sliced[0] ?? null) : sliced;
      return { data: out, error: null };
    }
  }

  return {
    rows,
    mockAuth,
    mockInvalidateCache,
    mockAssertAgentQuota,
    mockSyncAgent,
    mockGenerateAuthUrl,
    mockGetToken,
    mockSetCredentials,
    mockUserinfoGet,
    mockCalendarEventsDelete,
    mockCalendarFreebusyQuery,
    mockCalendarEventsList,
    resetNextId: () => {
      nextInsertedId = 500;
    },
    supabaseFrom: vi.fn((table: string) => new Query(table)),
  };
});

vi.mock("@/lib/supabase_admin", () => ({
  supabaseAdmin: { from: mocks.supabaseFrom },
}));
vi.mock("@/lib/tenant", () => ({
  requireClientId: mocks.mockAuth,
}));
vi.mock("@/lib/agent-config-cache", () => ({
  invalidateAgentConfigCache: mocks.mockInvalidateCache,
}));
vi.mock("@/lib/saas-limits", () => ({
  assertTenantCanCreateAgent: mocks.mockAssertAgentQuota,
}));
vi.mock("@/lib/google-calendar-sync", () => ({
  syncGoogleEventsForAgent: mocks.mockSyncAgent,
}));
vi.mock("googleapis", () => ({
  google: {
    auth: {
      OAuth2: class {
        constructor(
          public clientId?: string,
          public clientSecret?: string,
          public redirectUri?: string,
        ) {}
        generateAuthUrl = mocks.mockGenerateAuthUrl;
        getToken = mocks.mockGetToken;
        setCredentials = mocks.mockSetCredentials;
        on() {}
      },
    },
    oauth2: () => ({
      userinfo: { get: mocks.mockUserinfoGet },
    }),
    calendar: () => ({
      freebusy: { query: mocks.mockCalendarFreebusyQuery },
      events: {
        list: mocks.mockCalendarEventsList,
        delete: mocks.mockCalendarEventsDelete,
      },
    }),
  },
}));

import {
  buildConnectedCalendarUpdate,
  resolveAppRedirectUri,
  resolveGoogleCredentials,
  sanitizeGoogleReturnTo,
  signGoogleOAuthState,
  verifyGoogleOAuthState,
} from "@/lib/google-calendar";
import { POST as connectGooglePost } from "@/app/api/calendario/connect-google/route";
import { GET as googleCallbackGet } from "@/app/api/auth/callback/google/route";
import { GET as syncGet } from "@/app/api/appointments/sync/route";
import { GET as adminOAuthGet, PATCH as adminOAuthPatch } from "@/app/api/config/google-oauth/route";
import {
  executeCancelGoogleCalendarEvent,
  executeCheckGoogleCalendarAvailability,
} from "@/lib/agent/calendar-tools";

describe("Google Calendar 1-Clique — OAuth, Callback, MCP e Sync", () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    process.env = {
      ...originalEnv,
      AUTH_SECRET: "test-oauth-secret-value-for-hmac",
      GOOGLE_CLIENT_ID: "platform-client-id.apps.googleusercontent.com",
      GOOGLE_CLIENT_SECRET: "platform-client-secret",
      NEXT_PUBLIC_APP_URL: "https://painel.exemplo.com",
    };
    delete process.env.GOOGLE_CALENDAR_REDIRECT_URI;
    mocks.resetNextId();
    mocks.rows.agent_settings = [
      {
        id: 10,
        client_id: TENANT_A,
        name: "Sarah Principal",
        is_scheduler: false,
        scheduler_config: null,
        options: { calendar_enabled: false },
      },
      {
        id: 11,
        client_id: TENANT_A,
        name: "Sarah Follow-up",
        is_scheduler: false,
        scheduler_config: null,
        options: {},
      },
      {
        id: 20,
        client_id: TENANT_B,
        name: "Agente Tenant B",
        is_scheduler: false,
        scheduler_config: null,
        options: {},
      },
    ];
    mocks.rows.app_settings = [];
    mocks.rows.appointments = [];
    mocks.rows.leads_extraidos = [];
    mocks.rows.ai_organizer_config = [];

    mocks.mockAuth.mockResolvedValue({
      ok: true,
      clientId: TENANT_A,
      isAdmin: false,
      impersonating: false,
      claims: {},
    });
    mocks.mockInvalidateCache.mockClear();
    mocks.mockAssertAgentQuota.mockResolvedValue(null);
    mocks.mockSyncAgent.mockClear().mockResolvedValue({ pulled: 2, upserted: 2 });
    mocks.mockGenerateAuthUrl.mockClear().mockImplementation(() => "https://accounts.google.com/o/oauth2/v2/auth?mock=1");
    mocks.mockGetToken.mockReset().mockResolvedValue({
      tokens: {
        access_token: "ya29.new-access",
        refresh_token: "1//new-refresh-token",
        expiry_date: Date.now() + 3600_000,
      },
    });
    mocks.mockUserinfoGet.mockReset().mockResolvedValue({
      data: { email: "agenda@empresa.com" },
    });
    mocks.mockCalendarFreebusyQuery.mockReset().mockResolvedValue({ data: { calendars: {} } });
    mocks.mockCalendarEventsList.mockReset().mockResolvedValue({ data: { items: [] } });
    mocks.mockCalendarEventsDelete.mockReset().mockResolvedValue({});
  });

  afterEach(() => {
    process.env = { ...originalEnv };
  });

  it("resolveAppRedirectUri usa requestOrigin HTTPS quando APP_URL não está configurada ou é localhost", async () => {
    process.env.NEXT_PUBLIC_APP_URL = "http://localhost:3000";
    const uri = await resolveAppRedirectUri("https://sdr.cliente.com");
    expect(uri).toBe("https://sdr.cliente.com/api/auth/callback/google");
  });

  it("resolveGoogleCredentials cai para app_settings quando env vars não estão definidas", async () => {
    delete process.env.GOOGLE_CLIENT_ID;
    delete process.env.GOOGLE_CLIENT_SECRET;
    mocks.rows.app_settings = [
      { key: "google_client_id", value: "db-client-id" },
      { key: "google_client_secret", value: "db-client-secret" },
    ];

    const resolved = await resolveGoogleCredentials(null);
    expect(resolved).toMatchObject({
      client_id: "db-client-id",
      client_secret: "db-client-secret",
      isCustom: false,
    });
  });

  it("assina, valida e sanitiza state OAuth com returnTo e applyAllAgents", () => {
    expect(sanitizeGoogleReturnTo("https://evil.com")).toBe("/agente");
    expect(sanitizeGoogleReturnTo("/calendario")).toBe("/calendario");

    const signed = signGoogleOAuthState({
      agentId: 10,
      clientId: TENANT_A,
      applyAllAgents: true,
      returnTo: "/calendario",
    });
    const parsed = verifyGoogleOAuthState(signed);
    expect(parsed).toEqual({
      agentId: "10",
      clientId: TENANT_A,
      applyAllAgents: true,
      returnTo: "/calendario",
    });
    expect(verifyGoogleOAuthState(`${signed}tampered`)).toBeNull();
  });

  it("buildConnectedCalendarUpdate preserva refresh_token anterior quando Google omite e ativa MCP + scheduler", () => {
    const updated = buildConnectedCalendarUpdate(
      {
        options: {
          google_tokens: { refresh_token: "1//persisted-refresh" },
          calendar_enabled: false,
        },
        scheduler_config: null,
      },
      { access_token: "ya29.only-access" },
      "clinica@gmail.com",
    );

    expect(updated.refreshToken).toBe("1//persisted-refresh");
    expect(updated.is_scheduler).toBe(true);
    expect(updated.options.calendar_enabled).toBe(true);
    expect(updated.options.calendar_connected_email).toBe("clinica@gmail.com");
    expect((updated.options.google_tokens as Record<string, unknown>).refresh_token).toBe("1//persisted-refresh");
    expect(updated.scheduler_config).toMatchObject({
      calendar_id: "primary",
      default_duration_minutes: 30,
    });
  });

  it("POST /api/calendario/connect-google cria agente inicial em 1 clique quando a conta não tem agentes e devolve auth_url", async () => {
    mocks.rows.agent_settings = [];
    const req = new NextRequest("https://painel.exemplo.com/api/calendario/connect-google", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        auto_create_agent: true,
        apply_all_agents: true,
        return_to: "/calendario",
      }),
    });

    const res = await connectGooglePost(req);
    const json = await res.json();
    expect(res.status).toBe(200);
    expect(json.ok).toBe(true);
    expect(json.auth_url).toContain("accounts.google.com");
    expect(mocks.rows.agent_settings).toHaveLength(1);
    expect(mocks.rows.agent_settings[0]).toMatchObject({
      client_id: TENANT_A,
      name: "Agente Principal",
      is_scheduler: true,
    });
  });

  it("GET /api/auth/callback/google ativa calendar_enabled + is_scheduler, propaga apenas dentro do mesmo tenant e dispara sync", async () => {
    const state = signGoogleOAuthState({
      agentId: 10,
      clientId: TENANT_A,
      applyAllAgents: true,
      returnTo: "/calendario",
    });

    const res = await googleCallbackGet(
      new NextRequest(`https://painel.exemplo.com/api/auth/callback/google?code=auth-code-123&state=${encodeURIComponent(state)}`),
    );
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('"type":"google-calendar","ok":true');
    expect(html).toContain('"/calendario?google_connected=1"');

    const agent10 = mocks.rows.agent_settings.find((a) => a.id === 10)!;
    const agent11 = mocks.rows.agent_settings.find((a) => a.id === 11)!;
    const agent20 = mocks.rows.agent_settings.find((a) => a.id === 20)!;

    expect(agent10.is_scheduler).toBe(true);
    expect((agent10.options as Record<string, unknown>).calendar_enabled).toBe(true);
    expect((agent10.options as Record<string, unknown>).calendar_connected_email).toBe("agenda@empresa.com");

    // Segundo agente do mesmo tenant também recebe tokens + MCP + scheduler
    expect(agent11.is_scheduler).toBe(true);
    expect((agent11.options as Record<string, unknown>).calendar_enabled).toBe(true);
    expect((agent11.options as Record<string, unknown>).calendar_connected_email).toBe("agenda@empresa.com");

    // Tenant B permanece completamente intocado
    expect(agent20.is_scheduler).toBe(false);
    expect((agent20.options as Record<string, unknown>).google_tokens).toBeUndefined();

    expect(mocks.mockInvalidateCache).toHaveBeenCalledWith(10);
    expect(mocks.mockInvalidateCache).toHaveBeenCalledWith(11);
    expect(mocks.mockSyncAgent).toHaveBeenCalledTimes(1);
  });

  it("GET /api/auth/callback/google bloqueia cross-tenant caso o state não bata com o dono do agente", async () => {
    const forgedState = signGoogleOAuthState({
      agentId: 20, // Pertence ao TENANT_B
      clientId: TENANT_A,
      returnTo: "/calendario",
    });

    const res = await googleCallbackGet(
      new NextRequest(`https://painel.exemplo.com/api/auth/callback/google?code=abc&state=${encodeURIComponent(forgedState)}`),
    );
    const html = await res.text();
    expect(html).toContain('"ok":false');
    expect(html).toContain("Acesso negado");
    expect((mocks.rows.agent_settings.find((a) => a.id === 20)!.options as Record<string, unknown>).google_tokens).toBeUndefined();
  });

  it("POST connect-google action=sync_account reaproveita conta dentro do tenant e action=disconnect limpa acesso", async () => {
    mocks.rows.agent_settings[0].options = {
      google_tokens: { refresh_token: "1//shared-refresh" },
      calendar_connected_email: "equipe@empresa.com",
      calendar_enabled: true,
    };
    mocks.rows.agent_settings[0].is_scheduler = true;

    const syncRes = await connectGooglePost(
      new NextRequest("https://painel.exemplo.com/api/calendario/connect-google", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "sync_account", agent_id: 11, source_agent_id: 10 }),
      }),
    );
    const syncJson = await syncRes.json();
    expect(syncRes.status).toBe(200);
    expect(syncJson.synced_agent_ids).toEqual([11]);
    expect((mocks.rows.agent_settings[1].options as Record<string, unknown>).calendar_enabled).toBe(true);
    expect(mocks.rows.agent_settings[1].is_scheduler).toBe(true);

    const discRes = await connectGooglePost(
      new NextRequest("https://painel.exemplo.com/api/calendario/connect-google", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "disconnect", agent_id: 11 }),
      }),
    );
    expect(discRes.status).toBe(200);
    const agent11Opts = mocks.rows.agent_settings[1].options as Record<string, unknown>;
    expect(agent11Opts.google_tokens).toBeUndefined();
    expect(agent11Opts.calendar_enabled).toBe(false);
  });

  it("GET /api/appointments/sync sincroniza agentes que possuem tokens Google mesmo com is_scheduler=false", async () => {
    mocks.rows.agent_settings[0].is_scheduler = false;
    mocks.rows.agent_settings[0].options = {
      google_tokens: { refresh_token: "1//tok" },
    };

    const res = await syncGet(
      new NextRequest("https://painel.exemplo.com/api/appointments/sync"),
    );
    const json = await res.json();
    expect(res.status).toBe(200);
    expect(json.ok).toBe(true);
    expect(json.synced).toBe(2);
    expect(mocks.mockSyncAgent).toHaveBeenCalledTimes(1);
  });

  it("GET/PATCH /api/config/google-oauth exige admin real (bloqueia cliente e impersonando) sem vazar secret", async () => {
    const blockedRes = await adminOAuthGet(
      new NextRequest("https://painel.exemplo.com/api/config/google-oauth"),
    );
    expect(blockedRes.status).toBe(403);

    mocks.mockAuth.mockResolvedValue({
      ok: true,
      clientId: TENANT_A,
      isAdmin: true,
      impersonating: true,
      claims: {},
    });
    const impBlocked = await adminOAuthPatch(
      new NextRequest("https://painel.exemplo.com/api/config/google-oauth", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ client_id: "x", client_secret: "y" }),
      }),
    );
    expect(impBlocked.status).toBe(403);

    mocks.mockAuth.mockResolvedValue({
      ok: true,
      clientId: TENANT_A,
      isAdmin: true,
      impersonating: false,
      claims: {},
    });
    delete process.env.GOOGLE_CLIENT_ID;
    delete process.env.GOOGLE_CLIENT_SECRET;

    const patchRes = await adminOAuthPatch(
      new NextRequest("https://painel.exemplo.com/api/config/google-oauth", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ client_id: "new-admin-google-id", client_secret: "super-secret-value" }),
      }),
    );
    const patchJson = await patchRes.json();
    expect(patchRes.status).toBe(200);
    expect(patchJson.configured).toBe(true);
    expect(patchJson.source).toBe("app_settings");
    expect(JSON.stringify(patchJson)).not.toContain("super-secret-value");
  });

  it("MCP calendar-tools respeita scheduler_config.calendar_id e suprime cancelamento no modo teste", async () => {
    const callLogs: Array<{ role: string; content: string }> = [];
    await executeCheckGoogleCalendarAvailability({
      callArgs: { date: "2026-12-10" },
      agentConfig: {
        id: 10,
        is_24h: true,
        options: { google_tokens: { refresh_token: "1//tok" } },
        scheduler_config: { calendar_id: "clinic-cal@group.calendar.google.com" },
      },
      clientId: TENANT_A,
      calendarDuration: 30,
      callLogs,
    });

    expect(mocks.mockCalendarFreebusyQuery).toHaveBeenCalledWith(
      expect.objectContaining({
        requestBody: expect.objectContaining({
          items: [{ id: "clinic-cal@group.calendar.google.com" }],
        }),
      }),
    );

    const cancelOut = await executeCancelGoogleCalendarEvent({
      callArgs: { event_id: "evt-1" },
      agentConfig: { id: 10, options: { google_tokens: { refresh_token: "1//tok" } } },
      clientId: TENANT_A,
      remoteJid: "5511999999999@s.whatsapp.net",
      instanceName: "sandbox",
      isTestMode: true,
      callLogs,
    });
    expect(cancelOut.simulated).toBe(true);
    expect(mocks.mockCalendarEventsDelete).not.toHaveBeenCalled();
  });
});
