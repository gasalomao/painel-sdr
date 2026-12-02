// @vitest-environment node
import { NextRequest } from "next/server";
import { describe, it, expect, vi, beforeEach } from "vitest";

const state = vi.hoisted(() => ({
  events: [] as string[],
  isAdminRequest: vi.fn(),
  verifySession: vi.fn(),
  verifyPassword: vi.fn(),
  hashPassword: vi.fn(async () => "pbkdf2$new"),
  revokeAllClientSessions: vi.fn(async () => {}),
  signSession: vi.fn(async () => "signed-jwt"),
  createSessionRecord: vi.fn(async () => "new-sess-id"),
  invalidateClientStatusCache: vi.fn(),
  invalidateTenantLimitsCache: vi.fn(),
  findClientByEmail: vi.fn(),
  findClientById: vi.fn(),
  createAuthSession: vi.fn(async () => "new-sess-id"),
  logAdminAudit: vi.fn(async () => {
    state.events.push("audit");
  }),
  fromImpl: null as ((table: string) => any) | null,
}));

vi.mock("@/lib/auth", () => ({
  SESSION_COOKIE: "sdr_session",
  SESSION_TTL: 60 * 60 * 24 * 30,
  isAdminRequest: (...args: any[]) => state.isAdminRequest(...args),
  isSessionLiveStrict: vi.fn(async () => true),
  verifySession: (...args: any[]) => state.verifySession(...args),
  verifyPassword: (...args: any[]) => state.verifyPassword(...args),
  hashPassword: (...args: any[]) => state.hashPassword(...args),
  revokeAllClientSessions: (...args: any[]) => state.revokeAllClientSessions(...args),
  signSession: (...args: any[]) => state.signSession(...args),
  createSessionRecord: (...args: any[]) => state.createSessionRecord(...args),
  createAuthSession: (...args: any[]) => state.createAuthSession(...args),
  findClientByEmail: (...args: any[]) => state.findClientByEmail(...args),
  findClientById: (...args: any[]) => state.findClientById(...args),
  invalidateClientStatusCache: (...args: any[]) => state.invalidateClientStatusCache(...args),
  cookieOptions: () => ({ httpOnly: true, path: "/", sameSite: "lax" as const }),
}));

vi.mock("@/lib/admin-audit", () => ({
  logAdminAudit: (...args: any[]) => state.logAdminAudit(...args),
}));

vi.mock("@/lib/saas-limits", () => ({
  invalidateTenantLimitsCache: (...args: any[]) => state.invalidateTenantLimitsCache(...args),
  invalidateClientStatusCache: (...args: any[]) => state.invalidateClientStatusCache(...args),
  saasLimitsKey: (id: string) => `saas_limits:${id}`,
  getTenantSaasLimits: vi.fn(async () => ({ plan: "starter" })),
  saveTenantSaasLimits: vi.fn(async () => {}),
  logAdminAudit: (...args: any[]) => state.logAdminAudit(...args),
  getTenantUsageSummary: vi.fn(async () => ({
    limits: { plan: "starter" },
    usage: {},
    periodStart: "2026-01-01",
  })),
}));

vi.mock("@/lib/supabase_admin", () => ({
  supabaseAdmin: {
    from: (table: string) => {
      state.events.push(`from:${table}`);
      if (state.fromImpl) return state.fromImpl(table);
      return {};
    },
  },
}));

describe("auth and admin route security hardening", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    state.events.length = 0;
    state.fromImpl = null;
  });

  it("POST /api/auth/login aplica rate-limit combinado por IP + email normalizado", async () => {
    state.verifyPassword.mockResolvedValue(false);
    state.findClientByEmail.mockResolvedValue({
      id: "c-login",
      name: "User",
      email: "user@example.com",
      password_hash: "pbkdf2$x",
      is_admin: false,
      is_active: true,
    });

    const { POST } = await import("@/app/api/auth/login/route");
    for (let i = 0; i < 9; i++) {
      const res = await POST(
        new NextRequest("http://localhost/api/auth/login", {
          method: "POST",
          headers: { "Content-Type": "application/json", "x-forwarded-for": "203.0.113.10" },
          body: JSON.stringify({ email: "  USER@Example.COM ", password: "wrong" }),
        })
      );
      expect(res.status).toBe(401);
    }

    const lockedRes = await POST(
      new NextRequest("http://localhost/api/auth/login", {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-forwarded-for": "203.0.113.10" },
        body: JSON.stringify({ email: "user@example.com", password: "wrong" }),
      })
    );
    expect(lockedRes.status).toBe(429);
  });

  it("POST /api/auth/change-password bloqueia impersonação e preserva sessão atual via exceptJti", async () => {
    const { POST } = await import("@/app/api/auth/change-password/route");

    state.verifySession.mockResolvedValue({
      clientId: "tenant-1",
      sessionId: "sess-keep",
      isAdmin: false,
      impersonating: true,
    });
    const impRes = await POST(
      new NextRequest("http://localhost/api/auth/change-password", {
        method: "POST",
        headers: { "Content-Type": "application/json", cookie: "sdr_session=tok" },
        body: JSON.stringify({ currentPassword: "old", newPassword: "NewStrongPassword1!" }),
      })
    );
    expect(impRes.status).toBe(403);

    state.verifySession.mockResolvedValue({
      clientId: "tenant-1",
      actorId: "tenant-1",
      sessionId: "sess-keep",
      isAdmin: false,
      impersonating: false,
    });
    state.verifyPassword.mockResolvedValue(true);
    state.findClientById.mockResolvedValue({
      id: "tenant-1",
      password_hash: "pbkdf2$old",
      is_active: true,
    });
    state.fromImpl = (table) => {
      if (table === "clients") {
        return {
          update: () => ({ eq: async () => ({ error: null }) }),
        };
      }
      return {};
    };

    const okRes = await POST(
      new NextRequest("http://localhost/api/auth/change-password", {
        method: "POST",
        headers: { "Content-Type": "application/json", cookie: "sdr_session=tok" },
        body: JSON.stringify({ currentPassword: "old", newPassword: "NewStrongPassword1!" }),
      })
    );
    expect(okRes.status).toBe(200);
    expect(state.revokeAllClientSessions).toHaveBeenCalledWith("tenant-1", {
      exceptJti: "sess-keep",
    });
  });

  it("PATCH /api/admin/clients/[id] revoga sessões quando privilégios/plano mudam", async () => {
    state.isAdminRequest.mockResolvedValue(true);
    state.verifySession.mockResolvedValue({ clientId: "admin-actor", isAdmin: true });

    state.fromImpl = (table) => {
      if (table === "clients") {
        return {
          select: () => ({
            eq: () => ({
              maybeSingle: async () => ({
                data: {
                  is_admin: false,
                  is_active: true,
                  features: { dashboard: true },
                  plan: "starter",
                },
                error: null,
              }),
            }),
          }),
          update: () => ({
            eq: () => ({
              select: () => ({
                single: async () => ({
                  data: { id: "target-1", is_admin: true, is_active: true, features: { dashboard: true }, plan: "pro" },
                  error: null,
                }),
              }),
            }),
          }),
        };
      }
      return {};
    };

    const { PATCH } = await import("@/app/api/admin/clients/[id]/route");
    const res = await PATCH(
      new NextRequest("http://localhost/api/admin/clients/target-1", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ is_admin: true, plan: "pro" }),
      }),
      { params: Promise.resolve({ id: "target-1" }) }
    );
    expect(res.status).toBe(200);
    expect(state.revokeAllClientSessions).toHaveBeenCalledWith("target-1");
    expect(state.invalidateTenantLimitsCache).toHaveBeenCalledWith("target-1");
    expect(state.logAdminAudit).toHaveBeenCalledWith(
      expect.objectContaining({ actorId: "admin-actor", targetClientId: "target-1" })
    );
  });

  it("DELETE /api/admin/clients/[id] impede auto-exclusão, último admin, audita ANTES do delete e limpa saas_limits", async () => {
    state.isAdminRequest.mockResolvedValue(true);
    state.verifySession.mockResolvedValue({ clientId: "admin-actor", isAdmin: true });

    const { DELETE } = await import("@/app/api/admin/clients/[id]/route");

    // Auto-exclusão bloqueada
    const selfRes = await DELETE(
      new NextRequest("http://localhost/api/admin/clients/admin-actor", { method: "DELETE" }),
      { params: Promise.resolve({ id: "admin-actor" }) }
    );
    expect(selfRes.status).toBe(400);

    // Último admin ativo bloqueado
    state.fromImpl = (table) => {
      if (table === "clients") {
        return {
          select: (cols: string, opts?: any) => {
            if (opts?.head) {
              return {
                eq: () => ({
                  eq: () => ({
                    neq: async () => ({ count: 0, error: null }),
                  }),
                }),
              };
            }
            return {
              eq: () => ({
                maybeSingle: async () => ({
                  data: { id: "other-admin", name: "Admin 2", email: "a2@x.com", is_admin: true, is_active: true },
                  error: null,
                }),
              }),
            };
          },
        };
      }
      return {};
    };
    const lastAdminRes = await DELETE(
      new NextRequest("http://localhost/api/admin/clients/other-admin", { method: "DELETE" }),
      { params: Promise.resolve({ id: "other-admin" }) }
    );
    expect(lastAdminRes.status).toBe(400);

    // Exclusão válida: audit BEFORE delete + cleanup saas_limits
    state.events.length = 0;
    const settingsDeleteEq = vi.fn(async () => ({ error: null }));
    state.fromImpl = (table) => {
      if (table === "clients") {
        return {
          select: () => ({
            eq: () => ({
              maybeSingle: async () => ({
                data: { id: "victim-1", name: "Victim", email: "v@x.com", is_admin: false },
                error: null,
              }),
            }),
          }),
          delete: () => ({
            eq: async () => {
              state.events.push("delete:clients");
              return { error: null };
            },
          }),
        };
      }
      if (table === "app_settings") {
        return {
          delete: () => ({ eq: settingsDeleteEq }),
        };
      }
      return {};
    };

    const okRes = await DELETE(
      new NextRequest("http://localhost/api/admin/clients/victim-1", { method: "DELETE" }),
      { params: Promise.resolve({ id: "victim-1" }) }
    );
    expect(okRes.status).toBe(200);
    expect(state.events.indexOf("audit")).toBeLessThan(state.events.indexOf("delete:clients"));
    expect(settingsDeleteEq).toHaveBeenCalledWith("key", "saas_limits:victim-1");
    expect(state.invalidateTenantLimitsCache).toHaveBeenCalledWith("victim-1");
    expect(state.revokeAllClientSessions).toHaveBeenCalledWith("victim-1");
  });

  it("POST /api/admin/clients/[id]/impersonate bloqueia impersonar outro admin (403)", async () => {
    state.verifySession.mockResolvedValue({
      clientId: "admin-1",
      actorId: "admin-1",
      isAdmin: true,
      impersonating: false,
      sessionId: "sess-1",
    });
    state.findClientById.mockResolvedValue({
      id: "admin-2",
      name: "Other Admin",
      email: "a2@x.com",
      is_admin: true,
      is_active: true,
      features: {},
    });

    const { POST } = await import("@/app/api/admin/clients/[id]/impersonate/route");
    const res = await POST(
      new NextRequest("http://localhost/api/admin/clients/admin-2/impersonate", {
        method: "POST",
        headers: { cookie: "sdr_session=tok" },
      }),
      { params: Promise.resolve({ id: "admin-2" }) }
    );
    expect(res.status).toBe(403);
  });
});
