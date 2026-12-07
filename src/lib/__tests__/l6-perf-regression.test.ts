// @vitest-environment jsdom
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import { NextRequest } from "next/server";

const TENANT_ID = "11111111-1111-4111-8111-111111111111";

type CapturedQuery = {
  table: string;
  selectCols: string | null;
  limitArg: number | null;
  rangeArgs: [number, number] | null;
  filters: Array<[string, string, unknown]>;
};

const mocks = vi.hoisted(() => ({
  pathname: "/",
  fromImpl: null as ((table: string) => unknown) | null,
  queries: [] as CapturedQuery[],
  puppeteerLaunch: vi.fn(async () => {
    throw new Error("should not launch");
  }),
  toastError: vi.fn(),
}));

vi.mock("next/navigation", () => ({
  usePathname: () => mocks.pathname,
}));

vi.mock("next/link", () => ({
  default: ({ children, href, ...rest }: { children: React.ReactNode; href: string }) =>
    React.createElement("a", { href, ...rest }, children),
}));

vi.mock("next/image", () => ({
  default: (props: Record<string, unknown>) => {
    const cleanProps = { ...props };
    delete cleanProps.unoptimized;
    return React.createElement("img", cleanProps);
  },
}));

vi.mock("sonner", () => ({
  toast: {
    error: (...args: unknown[]) => mocks.toastError(...args),
    success: vi.fn(),
    warning: vi.fn(),
    info: vi.fn(),
  },
}));

vi.mock("@/lib/supabase_admin", () => ({
  supabaseAdmin: {
    from: (table: string) => {
      if (mocks.fromImpl) return mocks.fromImpl(table);
      return createSpyQuery(table, () => ({ data: [], error: null }));
    },
  },
}));

vi.mock("@/lib/tenant", () => ({
  requireClientId: vi.fn(async () => ({
    ok: true,
    clientId: TENANT_ID,
    isAdmin: true,
    impersonating: false,
    claims: {},
  })),
  isInstanceOwnedByClient: vi.fn(async () => true),
}));

vi.mock("@/lib/saas-limits", () => ({
  requireFeatureAccess: () => null,
}));

vi.mock("@/lib/warmup/warmup-admin-guard", () => ({
  requireWarmupAdminAccess: () => null,
}));

vi.mock("@/lib/evolution", () => ({
  evolution: {
    getGroupInviteInfo: vi.fn(async () => null),
    acceptGroupInvite: vi.fn(async () => ({ success: false })),
    leaveGroup: vi.fn(async () => true),
    createGroup: vi.fn(async () => ({ success: false })),
  },
}));

vi.mock("@/lib/warmup/meta-trust-engine", () => ({
  loadMetaChipStateMap: vi.fn(async () => ({})),
}));

vi.mock("@/lib/warmup/chip-reputation-governor", () => ({
  listAnchorContacts: vi.fn(async () => []),
}));

vi.mock("puppeteer-extra", () => ({
  default: {
    use: vi.fn(),
    launch: (...args: unknown[]) => mocks.puppeteerLaunch(...args),
  },
}));

vi.mock("puppeteer-extra-plugin-stealth", () => ({
  default: vi.fn(() => ({})),
}));

function createSpyQuery(
  table: string,
  resolver: (q: CapturedQuery) => { data: unknown; error: unknown },
) {
  const captured: CapturedQuery = {
    table,
    selectCols: null,
    limitArg: null,
    rangeArgs: null,
    filters: [],
  };

  const commit = () => {
    mocks.queries.push({ ...captured, filters: [...captured.filters] });
    return resolver(captured);
  };

  const chain: Record<string, unknown> = {
    select(cols?: string) {
      captured.selectCols = cols ?? "*";
      return chain;
    },
    insert() {
      return chain;
    },
    update() {
      return chain;
    },
    upsert() {
      return chain;
    },
    delete() {
      return chain;
    },
    eq(col: string, val: unknown) {
      captured.filters.push(["eq", col, val]);
      return chain;
    },
    in(col: string, val: unknown) {
      captured.filters.push(["in", col, val]);
      return chain;
    },
    is(col: string, val: unknown) {
      captured.filters.push(["is", col, val]);
      return chain;
    },
    or(expr: string) {
      captured.filters.push(["or", "or", expr]);
      return chain;
    },
    gte(col: string, val: unknown) {
      captured.filters.push(["gte", col, val]);
      return chain;
    },
    filter(col: string, op: string, val: unknown) {
      captured.filters.push([op, col, val]);
      return chain;
    },
    order() {
      return chain;
    },
    limit(n: number) {
      captured.limitArg = n;
      return chain;
    },
    range(from: number, to: number) {
      captured.rangeArgs = [from, to];
      return chain;
    },
    single: async () => commit(),
    maybeSingle: async () => commit(),
    then(onFulfilled?: (v: unknown) => unknown, onRejected?: (e: unknown) => unknown) {
      return Promise.resolve(commit()).then(onFulfilled, onRejected);
    },
  };

  return chain;
}

describe("Lote 6 — Regressão Performance (BUG-056, BUG-057, BUG-065)", () => {
  beforeEach(() => {
    mocks.queries.length = 0;
    mocks.fromImpl = null;
    mocks.pathname = "/";
    mocks.puppeteerLaunch.mockClear();
    mocks.toastError.mockClear();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("BUG-056 (GET /api/campaigns/[id]): projeta colunas explícitas sem '*' e pagina targets com .range()", async () => {
    mocks.fromImpl = (table) =>
      createSpyQuery(table, () => {
        if (table === "campaigns") {
          return {
            data: { id: "camp-1", client_id: TENANT_ID, name: "Campanha L6" },
            error: null,
          };
        }
        if (table === "campaign_targets") {
          return {
            data: [
              {
                id: "t-1",
                campaign_id: "camp-1",
                client_id: TENANT_ID,
                remote_jid: "5511999990000@s.whatsapp.net",
                status: "sent",
              },
            ],
            error: null,
          };
        }
        return { data: [], error: null };
      });

    const { GET } = await import("@/app/api/campaigns/[id]/route");
    const res = await GET(
      new NextRequest("http://localhost/api/campaigns/camp-1?limit=25&offset=50"),
      { params: Promise.resolve({ id: "camp-1" }) },
    );
    const json = (await res.json()) as {
      success?: boolean;
      targets?: unknown[];
      pagination?: { limit: number; offset: number; returned: number };
    };

    expect(res.status).toBe(200);
    expect(json.success).toBe(true);
    expect(json.pagination).toEqual({ limit: 25, offset: 50, returned: 1, hasMore: false });

    const campaignSelect = mocks.queries.find((q) => q.table === "campaigns" && q.selectCols !== "client_id");
    expect(campaignSelect?.selectCols).toBeTruthy();
    expect(campaignSelect?.selectCols).not.toBe("*");

    const targetSelect = mocks.queries.find((q) => q.table === "campaign_targets");
    expect(targetSelect?.selectCols).toBeTruthy();
    expect(targetSelect?.selectCols).not.toBe("*");
    expect(targetSelect?.selectCols).toContain("remote_jid");
    expect(targetSelect?.selectCols).toContain("rendered_message");
    expect(targetSelect?.rangeArgs).toEqual([50, 74]);
  });

  it("BUG-056 (GET /api/automations): projeta colunas explícitas sem '*', pagina com .range() e mantém fallback PGRST204", async () => {
    let attempt = 0;
    mocks.fromImpl = (table) =>
      createSpyQuery(table, (q) => {
        if (table === "automations") {
          attempt += 1;
          if (attempt === 1 && q.selectCols?.includes("site_generation_enabled")) {
            return { data: null, error: { code: "PGRST204", message: "column missing" } };
          }
          return {
            data: [{ id: "auto-1", client_id: TENANT_ID, name: "Automação L6", status: "draft" }],
            error: null,
          };
        }
        return { data: [], error: null };
      });

    const { GET } = await import("@/app/api/automations/route");
    const res = await GET(new NextRequest("http://localhost/api/automations?limit=40&offset=10"));
    const json = (await res.json()) as {
      success?: boolean;
      automations?: Array<{ id: string }>;
      pagination?: { limit: number; offset: number };
    };

    expect(res.status).toBe(200);
    expect(json.success).toBe(true);
    expect(json.automations).toHaveLength(1);
    expect(json.pagination).toMatchObject({ limit: 40, offset: 10 });

    const autoQueries = mocks.queries.filter((q) => q.table === "automations");
    expect(autoQueries).toHaveLength(2);
    for (const q of autoQueries) {
      expect(q.selectCols).toBeTruthy();
      expect(q.selectCols).not.toBe("*");
      expect(q.selectCols).toContain("scrape_filters");
      expect(q.rangeArgs).toEqual([10, 49]);
    }
  });

  it("BUG-056 (GET /api/warmup/groups e warmup-groups.ts): projeta colunas explícitas e aplica .limit()/.range()", async () => {
    mocks.fromImpl = (table) =>
      createSpyQuery(table, () => {
        if (table === "whatsapp_warmup_groups") {
          return {
            data: [
              {
                id: "grp-1",
                client_id: TENANT_ID,
                invite_code: "INV123456789012345678",
                status: "active",
                last_activity_at: new Date().toISOString(),
                total_messages_received: 5,
              },
            ],
            error: null,
          };
        }
        if (table === "whatsapp_warmup_configs") {
          return {
            data: [
              {
                instance_name: "chip-1",
                enabled: true,
                is_quarantined: false,
                stage: 3,
                days_active: 15,
                health_score: 100,
              },
            ],
            error: null,
          };
        }
        return { data: [], error: null };
      });

    const { GET } = await import("@/app/api/warmup/groups/route");
    const routeRes = await GET(new NextRequest("http://localhost/api/warmup/groups?limit=50&offset=0"));
    expect(routeRes.status).toBe(200);

    const {
      syncGroupMembershipForChips,
      buildGroupJoinQueueSummary,
      cleanupDeadWarmupGroups,
      runInternalSwarmGroupCycle,
    } = await import("@/lib/warmup/warmup-groups");

    await syncGroupMembershipForChips(TENANT_ID);
    await buildGroupJoinQueueSummary(TENANT_ID);
    await cleanupDeadWarmupGroups(TENANT_ID, Date.now(), 120);
    await runInternalSwarmGroupCycle(TENANT_ID);

    const warmupQueries = mocks.queries.filter((q) =>
      ["whatsapp_warmup_groups", "whatsapp_warmup_group_members", "whatsapp_warmup_configs"].includes(q.table),
    );
    expect(warmupQueries.length).toBeGreaterThanOrEqual(8);
    for (const q of warmupQueries) {
      expect(q.selectCols).toBeTruthy();
      expect(q.selectCols).not.toBe("*");
      expect(q.limitArg !== null || q.rangeArgs !== null).toBe(true);
    }
  });

  it("BUG-056 (gateway-auth-backup.ts): projeta colunas específicas e limita queries de restore", async () => {
    mocks.fromImpl = (table) => createSpyQuery(table, () => ({ data: [], error: null }));

    const { restoreGatewayAuthFiles, restoreDeepSeekData } = await import("@/lib/gateway-auth-backup");
    await restoreGatewayAuthFiles();
    await restoreDeepSeekData();

    const credQueries = mocks.queries.filter((q) => q.table === "provider_credentials");
    expect(credQueries).toHaveLength(2);
    expect(credQueries[0]?.selectCols).toBe("id, content, label, paused, created_at");
    expect(credQueries[0]?.limitArg).toBe(200);
    expect(credQueries[1]?.selectCols).toBe("id, content");
    expect(credQueries[1]?.limitArg).toBe(50);
  });

  it("BUG-057 (scraper-engine.ts): short-circuit aborta antes de lançar Puppeteer quando run é cancelado", async () => {
    let releaseCheckpoint: (() => void) | null = null;
    const checkpointWait = new Promise<void>((resolve) => {
      releaseCheckpoint = resolve;
    });

    mocks.fromImpl = (table) => {
      const q = createSpyQuery(table, () => ({ data: null, error: null }));
      if (table === "automations") {
        q.then = (onFulfilled?: (v: unknown) => unknown) =>
          checkpointWait.then(() => ({ data: null, error: null })).then(onFulfilled);
      }
      return q;
    };

    const { startScraperRun, stopScraper, getStatus } = await import("@/lib/scraper-engine");
    const started = startScraperRun({
      niches: ["clínica"],
      regions: ["Vitória"],
      client_id: "tenant-l6-cancel",
      automation_id: "auto-l6-cancel",
      captureAttemptId: "attempt-l6-cancel",
    });
    expect(started.ok).toBe(true);

    expect(stopScraper("tenant-l6-cancel", "auto-l6-cancel")).toBe(true);
    releaseCheckpoint?.();

    await vi.waitFor(() => {
      expect(getStatus("tenant-l6-cancel", "auto-l6-cancel").isScraping).toBe(false);
    });
    expect(mocks.puppeteerLaunch).not.toHaveBeenCalled();
  });

  it("BUG-065 (ImpersonationBanner): 0 fetches em /login e /proposta/*, e compartilha fetch único via useClientSession em /", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes("/api/auth/session")) {
        return new Response(
          JSON.stringify({
            authenticated: true,
            clientId: TENANT_ID,
            isAdmin: false,
            impersonating: true,
            email: "cliente-impersonado@teste.com",
            features: { dashboard: true },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);

    const { ImpersonationBanner } = await import("@/components/layout/impersonation-banner");
    const { Sidebar } = await import("@/components/layout/sidebar");

    // 1. Rotas públicas: 0 fetches
    for (const pubPath of ["/login", "/p/site-abc", "/proposta/prop-1"]) {
      mocks.pathname = pubPath;
      const { unmount } = render(React.createElement(ImpersonationBanner));
      await Promise.resolve();
      unmount();
    }
    expect(
      fetchMock.mock.calls.filter(([u]) => String(u).includes("/api/auth/session")),
    ).toHaveLength(0);

    // 2. Rota privada (/): ImpersonationBanner + Sidebar compartilham useClientSession -> max 1 fetch
    mocks.pathname = "/";
    const { unmount } = render(
      React.createElement(
        React.Fragment,
        null,
        React.createElement(ImpersonationBanner),
        React.createElement(Sidebar),
      ),
    );

    await waitFor(() => {
      expect(screen.getByText("cliente-impersonado@teste.com")).toBeInTheDocument();
    });

    const sessionCalls = fetchMock.mock.calls.filter(([u]) => String(u).includes("/api/auth/session"));
    expect(sessionCalls).toHaveLength(1);
    unmount();
  });
});
