import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const state = vi.hoisted(() => ({
  rpc: vi.fn(),
  rows: {} as Record<string, Array<Record<string, unknown>>>,
}));

vi.mock("@/lib/supabase", () => ({
  get supabaseAdmin() {
    return {
      rpc: state.rpc,
      from(table: string) {
        const filters: Record<string, unknown> = {};
        let single = false;
        const query: Record<string, unknown> = {
          select: () => query,
          eq: (k: string, v: unknown) => {
            filters[k] = v;
            return query;
          },
          is: (k: string, v: unknown) => {
            filters[k] = v;
            return query;
          },
          maybeSingle: () => {
            single = true;
            return query;
          },
          then: (resolve: (v: unknown) => unknown) => {
            const rows = (state.rows[table] ?? []).filter((row) =>
              Object.entries(filters).every(([k, v]) => (v === null ? row[k] == null : row[k] === v))
            );
            return Promise.resolve({ data: single ? rows[0] ?? null : rows, error: null }).then(resolve);
          },
        };
        return query;
      },
    };
  },
}));

import { POST } from "./route";
import { extractClientIp } from "@/lib/sites/forms";

const PROJECT_ID = "00000000-0000-0000-0000-000000000010";
const CLIENT_ID = "00000000-0000-0000-0000-000000000001";
const DEPLOY_ID = "00000000-0000-0000-0000-000000000014";
const ORIGIN = "https://site.acme.workers.dev";

describe("POST /api/sites/forms/submit — IP extraction & honeypot before rate-limit", () => {
  beforeEach(() => {
    delete process.env.SITE_FORMS_TRUSTED_IP_HEADER;
    state.rpc.mockReset();
    state.rpc.mockImplementation(async (fn: string) => {
      if (fn === "website_rate_limit") return { data: true, error: null };
      if (fn === "website_submit_form") return { data: { id: "sub-1" }, error: null };
      return { data: null, error: null };
    });
    state.rows = {
      clients: [{ id: CLIENT_ID, is_active: true, is_admin: true, features: { sites: true } }],
      website_projects: [
        {
          id: PROJECT_ID,
          client_id: CLIENT_ID,
          status: "published",
          published_deployment_id: DEPLOY_ID,
          deleted_at: null,
        },
      ],
      website_deployments: [
        {
          id: DEPLOY_ID,
          client_id: CLIENT_ID,
          project_id: PROJECT_ID,
          status: "published",
          url: ORIGIN,
        },
      ],
      website_domains: [],
    };
  });

  it("extrai IP de cf-connecting-ip / x-real-ip / x-forwarded-for e evita colisão em 'unknown'", async () => {
    const cfReq = new NextRequest("https://app.example/api/sites/forms/submit", {
      method: "POST",
      headers: { "cf-connecting-ip": "203.0.113.50", "x-forwarded-for": "198.51.100.1, 10.0.0.1" },
    });
    expect(extractClientIp(cfReq)).toBe("203.0.113.50");

    const xffReq = new NextRequest("https://app.example/api/sites/forms/submit", {
      method: "POST",
      headers: { "x-forwarded-for": "198.51.100.77, 10.0.0.2" },
    });
    expect(extractClientIp(xffReq)).toBe("198.51.100.77");

    const uaReq = new NextRequest("https://app.example/api/sites/forms/submit", {
      method: "POST",
      headers: { "user-agent": "BrowserA/1.0", "accept-language": "pt-BR" },
    });
    expect(extractClientIp(uaReq)).toBeNull();

    // Submissão real sem IP usa hash distinto por User-Agent/Accept-Language (não colide em "unknown")
    const submitResA = await POST(
      new NextRequest("https://app.example/api/sites/forms/submit", {
        method: "POST",
        headers: {
          origin: ORIGIN,
          "content-type": "application/json",
          "user-agent": "BrowserA/1.0",
          "accept-language": "pt-BR",
        },
        body: JSON.stringify({
          project_id: PROJECT_ID,
          idempotency_key: "anon-key-1234567890",
          name: "Ana",
          email: "ana@example.com",
          phone: "+55 11 91234-5678",
          message: "Olá",
          consent: true,
        }),
      })
    );
    expect([202, 503]).toContain(submitResA.status);
    const ipLimitCall = state.rpc.mock.calls.find(
      (c) => c[0] === "website_rate_limit" && String(c[1]?.key || "").startsWith("form:ip:")
    );
    expect(ipLimitCall).toBeDefined();
    expect(String(ipLimitCall![1].key)).toMatch(new RegExp(`^form:ip:${PROJECT_ID}:anon:[a-f0-9]{64}$`));
  });

  it("checa honeypot company ANTES de consumir rate limit e retorna 202 sem chamar RPC", async () => {
    const req = new NextRequest("https://app.example/api/sites/forms/submit", {
      method: "POST",
      headers: { origin: ORIGIN, "content-type": "application/json", "x-real-ip": "203.0.113.9" },
      body: JSON.stringify({
        project_id: PROJECT_ID,
        idempotency_key: "honeypot-key-1234",
        name: "Spam Bot",
        email: "bot@example.com",
        phone: "+55 11 91234-5678",
        message: "buy now",
        company: "BotCorp",
        consent: true,
      }),
    });

    const res = await POST(req);
    expect(res.status).toBe(202);
    expect(state.rpc).not.toHaveBeenCalled();
  });
});
