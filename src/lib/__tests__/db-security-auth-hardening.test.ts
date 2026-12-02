// @vitest-environment node
import fs from "fs";
import os from "os";
import path from "path";
import { NextRequest, NextResponse } from "next/server";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const mocks = vi.hoisted(() => ({
  requireClientId: vi.fn(),
  isAdminRequest: vi.fn(),
  verifySession: vi.fn(),
  logAdminAudit: vi.fn(async () => {}),
  revokeAllClientSessions: vi.fn(async () => {}),
  invalidateClientStatusCache: vi.fn(),
  invalidateTenantLimitsCache: vi.fn(),
  logTokenUsage: vi.fn(async () => {}),
  ensurePricing: vi.fn(async () => {}),
  ensureFxRate: vi.fn(async () => {}),
  getFxState: vi.fn(async () => ({ rate: 5.2, source: "test", updatedAt: null })),
  lookupPriceSync: vi.fn(() => ({ input: 0.001, output: 0.002 })),
  computeCost: vi.fn(() => 0.0123),
  getCacheState: vi.fn(async () => ({ source: "test", fetchedAt: null, modelCount: 1 })),
  pickToken: vi.fn(() => ({ id: "ds1", token: "tok1", fingerprint: "fp1" })),
  getFullToken: vi.fn(() => ({ id: "ds1", token: "tok1", fingerprint: "fp1" })),
  countActiveTokens: vi.fn(() => 1),
  chatComplete: vi.fn(async () => ({
    content: "ok",
    usage: { promptTokens: 10, completionTokens: 20, estimated: false },
  })),
  consumeImportCode: vi.fn(() => "tok-added"),
  consumeSubscription: vi.fn(() => ({ added: true, tokenId: "tok-sub" })),
  dbEvents: [] as string[],
  dbState: {
    fromImpl: null as ((table: string) => any) | null,
  },
}));

vi.mock("@/lib/supabase_admin", () => ({
  supabaseAdmin: {
    from: (table: string) => {
      mocks.dbEvents.push(`from:${table}`);
      if (mocks.dbState.fromImpl) return mocks.dbState.fromImpl(table);
      return {
        select: () => ({
          eq: () => ({
            maybeSingle: async () => ({ data: null, error: null }),
            order: () => ({ limit: async () => ({ data: [], error: null }) }),
          }),
          order: () => ({
            limit: async () => ({ data: [], error: null }),
            range: async () => ({ data: [], error: null }),
          }),
        }),
        insert: async () => ({ data: null, error: null }),
        update: () => ({ eq: async () => ({ error: null }), in: async () => ({ error: null }) }),
        delete: () => ({ eq: async () => ({ error: null }) }),
        upsert: async () => ({ error: null }),
      };
    },
  },
}));

vi.mock("@/lib/tenant", () => ({
  requireClientId: (...args: any[]) => mocks.requireClientId(...args),
}));

vi.mock("@/lib/admin-audit", () => ({
  logAdminAudit: (...args: any[]) => {
    mocks.dbEvents.push("logAdminAudit");
    return mocks.logAdminAudit(...args);
  },
}));

vi.mock("@/lib/token-usage", () => ({
  logTokenUsage: (...args: any[]) => mocks.logTokenUsage(...args),
}));

vi.mock("@/lib/pricing", () => ({
  ensurePricing: (...args: any[]) => mocks.ensurePricing(...args),
  ensureFxRate: (...args: any[]) => mocks.ensureFxRate(...args),
  getFxState: (...args: any[]) => mocks.getFxState(...args),
  lookupPriceSync: (...args: any[]) => mocks.lookupPriceSync(...args),
  computeCost: (...args: any[]) => mocks.computeCost(...args),
  getCacheState: (...args: any[]) => mocks.getCacheState(...args),
}));

vi.mock("@/lib/deepseek-chat-manager", () => ({
  pickToken: (...args: any[]) => mocks.pickToken(...args),
  getFullToken: (...args: any[]) => mocks.getFullToken(...args),
  countActiveTokens: (...args: any[]) => mocks.countActiveTokens(...args),
  consumeImportCode: (...args: any[]) => mocks.consumeImportCode(...args),
  consumeSubscription: (...args: any[]) => mocks.consumeSubscription(...args),
}));

vi.mock("@/lib/deepseek-chat-client", () => ({
  DEEPSEEK_CHAT_MODELS: [{ id: "deepseek-chat", description: "Chat" }],
  messagesToPrompt: (msgs: any[]) => JSON.stringify(msgs || []),
  chatComplete: (...args: any[]) => mocks.chatComplete(...args),
  DsUpstreamError: class extends Error {
    status = 502;
    tokenDead = false;
  },
}));

describe("db-security-auth hardening", () => {
  const ORIG_ENV = { ...process.env };

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.dbEvents.length = 0;
    mocks.dbState.fromImpl = null;
    process.env.AUTH_SECRET = "test-auth-secret-123456";
    process.env.SUPABASE_SERVICE_ROLE_KEY = "test-service-role-secret";
  });

  afterEach(() => {
    process.env = { ...ORIG_ENV };
  });

  it("auth-edge deriva segredos separados por domínio (nunca usa SUPABASE_SERVICE_ROLE_KEY crua)", async () => {
    delete process.env.AUTH_SECRET;
    delete process.env.INTERNAL_SECRET;
    process.env.SUPABASE_SERVICE_ROLE_KEY = "raw-srv-key-must-never-leak";

    const { SignJWT } = await import("jose");
    const { getInternalSecretEdge, signSession, verifySession } = await import("@/lib/auth-edge");
    const internalSecret = await getInternalSecretEdge();

    expect(internalSecret).not.toBe("raw-srv-key-must-never-leak");
    expect(internalSecret).toMatch(/^[a-f0-9]{64}$/);

    const token = await signSession({
      clientId: "c1",
      actorId: "c1",
      email: "a@b.com",
      name: "A",
      isAdmin: true,
      impersonating: false,
      features: {},
      sessionId: "s1",
    });
    const claims = await verifySession(token);
    expect(claims?.clientId).toBe("c1");
    expect(claims?.isAdmin).toBe(true);

    // JWT assinado com SUPABASE_SERVICE_ROLE_KEY crua DEVE ser rejeitado
    const forged = await new SignJWT({ clientId: "c1", sessionId: "s1", isAdmin: true })
      .setProtectedHeader({ alg: "HS256" })
      .setIssuedAt()
      .setExpirationTime("1h")
      .sign(new TextEncoder().encode("raw-srv-key-must-never-leak"));
    expect(await verifySession(forged)).toBeNull();
  });

  it("auth.ts usa pbkdf2 assíncrono e revokeAllClientSessions preserva exceptJti", async () => {
    const neqSpy = vi.fn(async () => ({ error: null }));
    const isSpy = vi.fn(() => ({ neq: neqSpy }));
    const eqSpy = vi.fn(() => ({ is: isSpy }));
    mocks.dbState.fromImpl = (table) => {
      if (table === "auth_sessions") {
        return {
          update: () => ({ eq: eqSpy }),
        };
      }
      return {};
    };

    const { hashPassword, verifyPassword, revokeAllClientSessions } = await import("@/lib/auth");
    const stored = await hashPassword("MinhaSenhaForte!99");
    expect(stored.startsWith("pbkdf2$")).toBe(true);
    expect(await verifyPassword("MinhaSenhaForte!99", stored)).toBe(true);
    expect(await verifyPassword("errada", stored)).toBe(false);

    await revokeAllClientSessions("client-1", { exceptJti: "sess-keep" });
    expect(eqSpy).toHaveBeenCalledWith("client_id", "client-1");
    expect(isSpy).toHaveBeenCalledWith("revoked_at", null);
    expect(neqSpy).toHaveBeenCalledWith("id", "sess-keep");
  });

  it("proxy.ts nunca pula auth em /api/*.png ou /admin/*.png e bloqueia impersonação de admin", async () => {
    const { signSession, SESSION_COOKIE } = await import("@/lib/auth-edge");
    const { proxy } = await import("@/proxy");

    const apiPngRes = await proxy(new NextRequest("http://localhost/api/evil.png"));
    expect(apiPngRes.status).toBe(401);

    const adminPngRes = await proxy(new NextRequest("http://localhost/admin/evil.png"));
    expect(adminPngRes.status).toBe(307);
    expect(adminPngRes.headers.get("location")).toContain("/login");

    // Token com isAdmin: true + impersonating: true NÃO pode acessar /api/admin/*
    const impToken = await signSession({
      clientId: "tenant-a",
      sessionId: "sess-imp",
      isAdmin: true,
      impersonating: true,
    });
    const reqImp = new NextRequest("http://localhost/api/admin/clients", {
      headers: { cookie: `${SESSION_COOKIE}=${impToken}` },
    });
    const impRes = await proxy(reqImp);
    expect(impRes.status).toBe(403);
  });

  it("saas-policy marca sites, prospeccao_sites, aquecer_chips e configuracoes como estritamente Admin-only", async () => {
    const { isAdminOnlyFeature, isFeatureEnabledForSession } = await import("@/lib/saas-policy");
    for (const feat of ["sites", "prospeccao_sites", "aquecer_chips", "configuracoes"]) {
      expect(isAdminOnlyFeature(feat)).toBe(true);
      expect(
        isFeatureEnabledForSession(feat, { isAdmin: false, impersonating: false, features: { [feat]: true } })
      ).toBe(false);
      expect(
        isFeatureEnabledForSession(feat, { isAdmin: true, impersonating: true, features: { [feat]: true } })
      ).toBe(false);
      expect(
        isFeatureEnabledForSession(feat, { isAdmin: true, impersonating: false, features: { [feat]: false } })
      ).toBe(true);
    }
  });

  it("login/page.tsx sanitiza ?from= contra Open Redirect e conta/page.tsx existe", () => {
    const loginSrc = fs.readFileSync(path.join(process.cwd(), "src/app/login/page.tsx"), "utf8");
    expect(loginSrc).toContain("sanitizeRedirectPath");
    expect(loginSrc).toContain("/^\\/(?!\\/)/");

    const contaSrc = fs.readFileSync(path.join(process.cwd(), "src/app/conta/page.tsx"), "utf8");
    expect(contaSrc).toContain("Minha Conta");
    expect(contaSrc).toContain("/api/auth/change-password");
    expect(contaSrc).toContain("/api/auth/session?summary=1");
  });

  it("deepseek-chat/v1 exige Admin/internal-secret + logTokenUsage; import-bookmarklet restringe CORS; userscript usa textContent", async () => {
    const { POST: chatPost } = await import("@/app/api/deepseek-chat/v1/chat/completions/route");
    const { GET: modelsGet } = await import("@/app/api/deepseek-chat/v1/models/route");
    const { POST: importPost, OPTIONS: importOpt } = await import("@/app/api/deepseek-chat/import-bookmarklet/route");

    // Sem credencial -> 401
    const unauthChat = await chatPost(
      new NextRequest("http://localhost/api/deepseek-chat/v1/chat/completions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ messages: [{ role: "user", content: "oi" }] }),
      })
    );
    expect(unauthChat.status).toBe(401);

    const unauthModels = await modelsGet(new NextRequest("http://localhost/api/deepseek-chat/v1/models"));
    expect(unauthModels.status).toBe(401);

    // Com x-internal-secret válido -> 200 e registra logTokenUsage
    const secret = process.env.INTERNAL_SECRET || process.env.AUTH_SECRET!;
    const okModels = await modelsGet(
      new NextRequest("http://localhost/api/deepseek-chat/v1/models", {
        headers: { "x-internal-secret": secret },
      })
    );
    expect(okModels.status).toBe(200);

    const okChat = await chatPost(
      new NextRequest("http://localhost/api/deepseek-chat/v1/chat/completions", {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-internal-secret": secret },
        body: JSON.stringify({ model: "deepseek-chat", messages: [{ role: "user", content: "oi" }] }),
      })
    );
    expect(okChat.status).toBe(200);
    expect(mocks.logTokenUsage).toHaveBeenCalledWith(
      expect.objectContaining({
        sourceLabel: "deepseek-chat-v1",
        totalTokens: 30,
      })
    );

    // Bookmarklet CORS: bloqueia origem arbitrária e nunca devolve *
    const badOpt = await importOpt(
      new NextRequest("http://localhost/api/deepseek-chat/import-bookmarklet", {
        method: "OPTIONS",
        headers: { origin: "https://evil.example" },
      })
    );
    expect(badOpt.status).toBe(403);
    expect(badOpt.headers.get("access-control-allow-origin")).not.toBe("*");

    const goodPost = await importPost(
      new NextRequest("http://localhost/api/deepseek-chat/import-bookmarklet", {
        method: "POST",
        headers: { origin: "https://chat.deepseek.com", "Content-Type": "application/json" },
        body: JSON.stringify({ code: "ABC123", token: "tok" }),
      })
    );
    expect(goodPost.status).toBe(200);
    expect(goodPost.headers.get("access-control-allow-origin")).toBe("https://chat.deepseek.com");
    expect(goodPost.headers.get("vary")).toBe("Origin");

    const userscriptSrc = fs.readFileSync(
      path.join(process.cwd(), "src/app/api/deepseek-chat/userscript.user.js/route.ts"),
      "utf8"
    );
    expect(userscriptSrc).not.toContain(".innerHTML");
    expect(userscriptSrc).toContain(".textContent");
  });

  it("setup-db rejeita serviceRole na query, bloqueia SSRF e exige tabela/chave válidas", async () => {
    mocks.requireClientId.mockResolvedValue({
      ok: true,
      clientId: "admin-1",
      isAdmin: true,
      impersonating: false,
      claims: {},
    });
    const { GET } = await import("@/app/api/setup-db/route");

    const leakRes = await GET(
      new NextRequest("http://localhost/api/setup-db?check=1&url=https://example.supabase.co&serviceRole=secret")
    );
    expect(leakRes.status).toBe(400);

    const ssrfRes = await GET(
      new NextRequest("http://localhost/api/setup-db?check=1&url=http://169.254.169.254/latest")
    );
    expect(ssrfRes.status).toBe(400);

    const sqlRes = await GET(new NextRequest("http://localhost/api/setup-db"));
    const sqlBody = await sqlRes.json();
    expect(sqlRes.status).toBe(200);
    expect(sqlBody.sql).toContain("website_run_activities");
    expect(sqlBody.sql).toContain("FORCE ROW LEVEL SECURITY");
  });

  it("tokens/diagnose é somente-leitura, tokens valida brl=NaN e recalc agrupa updates em lote", async () => {
    mocks.requireClientId.mockResolvedValue({
      ok: true,
      clientId: "admin-1",
      isAdmin: true,
      impersonating: false,
      claims: { features: { tokens: true } },
    });

    const inSpy = vi.fn(async () => ({ error: null }));
    const eqSpy = vi.fn(async () => ({ error: null }));
    let rangeCalls = 0;

    const rowsUsage = [
      { id: 10, source: "agent", source_label: "bot", model: "gpt-4o", prompt_tokens: 10, completion_tokens: 10, total_tokens: 20, cost_usd: 0, metadata: {}, created_at: "2026-01-01T00:00:00Z" },
      { id: 11, source: "agent", source_label: "bot", model: "gpt-4o", prompt_tokens: 10, completion_tokens: 10, total_tokens: 20, cost_usd: 0, metadata: {}, created_at: "2026-01-01T00:00:00Z" },
    ];
    const makeTokensChain = (onLimit?: () => Promise<any>, onRange?: () => Promise<any>) => {
      const chain: any = {
        eq: () => chain,
        gte: () => chain,
        lte: () => chain,
        limit: onLimit || (async () => ({ data: rowsUsage, error: null })),
        range: onRange || (async () => ({ data: rowsUsage, error: null })),
      };
      return chain;
    };

    mocks.dbState.fromImpl = (table) => {
      if (table === "ai_token_usage") {
        return {
          select: (_cols: string, opts?: any) => {
            if (opts?.head) return Promise.resolve({ count: 2, error: null });
            return {
              order: () =>
                makeTokensChain(
                  async () => ({
                    data: [{ id: 1, source: "agent", model: "gpt-4o", total_tokens: 50, created_at: "2026-01-01T00:00:00Z" }],
                    error: null,
                  }),
                  async () => {
                    rangeCalls++;
                    if (rangeCalls === 1 || rangeCalls === 2) {
                      return { data: rowsUsage, error: null };
                    }
                    return { data: [], error: null };
                  }
                ),
            };
          },
          update: () => ({ in: inSpy, eq: eqSpy }),
        };
      }
      if (table === "ai_pricing_cache") {
        return {
          select: () => Promise.resolve({ count: 5, error: null }),
        };
      }
      return {
        select: () => ({ limit: async () => ({ data: [], error: null }) }),
      };
    };

    const { GET: diagnoseGet } = await import("@/app/api/tokens/diagnose/route");
    const diagRes = await diagnoseGet(new NextRequest("http://localhost/api/tokens/diagnose"));
    expect(diagRes.status).toBe(200);
    expect(mocks.logTokenUsage).not.toHaveBeenCalled();

    const { GET: tokensGet } = await import("@/app/api/tokens/route");
    const tokRes = await tokensGet(
      new NextRequest("http://localhost/api/tokens?brl=NaN&from=2026-01-01T00:00:10Z&to=2026-01-02T00:00:10Z")
    );
    const tokJson = await tokRes.json();
    expect(tokRes.status).toBe(200);
    expect(tokJson.totals.brlRate).toBe(5.2);
    expect(tokJson.fx.override).toBe(false);

    const { POST: recalcPost } = await import("@/app/api/tokens/recalc/route");
    const recalcRes = await recalcPost(new NextRequest("http://localhost/api/tokens/recalc", { method: "POST" }));
    const recalcJson = await recalcRes.json();
    expect(recalcRes.status).toBe(200);
    expect(recalcJson.updated).toBe(2);
    expect(inSpy).toHaveBeenCalledTimes(1);
    expect(inSpy).toHaveBeenCalledWith("id", [10, 11]);
    expect(eqSpy).not.toHaveBeenCalled();
  });

  it("organizador routes aplicam feature gate, organizer/model aceita PATCH e kanban bloqueia rename de novo", async () => {
    mocks.requireClientId.mockResolvedValue({
      ok: true,
      clientId: "tenant-no-org",
      isAdmin: false,
      impersonating: false,
      claims: { features: { organizador: false } },
    });

    const { GET: orgGet, PATCH: orgPatch } = await import("@/app/api/organizer/route");
    const { GET: histGet } = await import("@/app/api/organizer/history/route");
    const { GET: effGet } = await import("@/app/api/organizer/effective-prompt/route");
    const { GET: audGet } = await import("@/app/api/organizer/audit/route");
    const { GET: aiCfgGet } = await import("@/app/api/ai-organize/config/route");

    for (const res of [
      await orgGet(new NextRequest("http://localhost/api/organizer")),
      await orgPatch(
        new NextRequest("http://localhost/api/organizer", {
          method: "PATCH",
          body: JSON.stringify({ enabled: true }),
        })
      ),
      await histGet(new NextRequest("http://localhost/api/organizer/history")),
      await effGet(new NextRequest("http://localhost/api/organizer/effective-prompt")),
      await audGet(new NextRequest("http://localhost/api/organizer/audit")),
      await aiCfgGet(new NextRequest("http://localhost/api/ai-organize/config")),
    ]) {
      expect(res.status).toBe(403);
    }

    // PATCH /api/organizer/model funciona para admin (sem 405)
    mocks.requireClientId.mockResolvedValue({
      ok: true,
      clientId: "admin-1",
      isAdmin: true,
      impersonating: false,
      claims: { features: { organizador: true } },
    });
    const { PATCH: modelPatch } = await import("@/app/api/organizer/model/route");
    expect(typeof modelPatch).toBe("function");
    const modelRes = await modelPatch(
      new NextRequest("http://localhost/api/organizer/model", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ model: "gemini-2.5-flash" }),
      })
    );
    expect(modelRes.status).toBe(200);

    // kanban-columns/[id] bloqueia renomear status_key da coluna sistema "novo"
    mocks.dbState.fromImpl = (table) => {
      if (table === "kanban_columns") {
        return {
          select: () => ({
            eq: () => ({
              eq: () => ({
                maybeSingle: async () => ({
                  data: { id: "col-1", is_system: true, status_key: "novo" },
                  error: null,
                }),
              }),
            }),
          }),
        };
      }
      return {};
    };
    const { PATCH: kanbanPatch } = await import("@/app/api/kanban-columns/[id]/route");
    const kanbanRes = await kanbanPatch(
      new NextRequest("http://localhost/api/kanban-columns/col-1", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ status_key: "outro" }),
      }),
      { params: Promise.resolve({ id: "col-1" }) }
    );
    expect(kanbanRes.status).toBe(400);
  });

  it("backup-access aceita host real quando NEXT_PUBLIC_APP_URL difere e bloqueia cross-site", async () => {
    process.env.NEXT_PUBLIC_APP_URL = "https://canonical.example.com";
    mocks.requireClientId.mockResolvedValue({
      ok: true,
      clientId: "admin-1",
      isAdmin: true,
      impersonating: false,
      claims: {},
    });

    const { requireBackupAdmin } = await import("@/lib/backup-access");
    const reqSameHost = new NextRequest("https://alt.example.com/api/backup/create", {
      method: "POST",
      headers: {
        origin: "https://alt.example.com",
        host: "alt.example.com",
        "sec-fetch-site": "same-origin",
      },
    });
    const okRes = await requireBackupAdmin(reqSameHost);
    expect(okRes.ok).toBe(true);

    const reqCrossSite = new NextRequest("https://alt.example.com/api/backup/restore", {
      method: "POST",
      headers: {
        origin: "https://evil.example.com",
        host: "alt.example.com",
        "sec-fetch-site": "cross-site",
      },
    });
    const badRes = await requireBackupAdmin(reqCrossSite);
    expect(badRes.ok).toBe(false);
    if (!badRes.ok) expect(badRes.response.status).toBe(403);
  });

  it("gateway-proxy-manager gera api-keys, bloqueia SSRF e corrige .json.json", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gw-sec-test-"));
    process.env.GATEWAY_PROXY_DIR = tmpDir;
    vi.resetModules();

    const mgr = await import("@/lib/gateway-proxy-manager");
    await expect(mgr.completeLoginCallback("http://localhost:5432/oauth2callback?code=123")).rejects.toThrow();

    // Prepara conta fake e testa renameAccount sem .json.json
    const authsDir = path.join(tmpDir, "auths");
    fs.mkdirSync(authsDir, { recursive: true });
    fs.writeFileSync(path.join(authsDir, "gemini-user@example.com.json"), JSON.stringify({ ok: true }), "utf8");

    mgr.renameAccount("gemini-user@example.com.json", "Conta Principal");
    expect(fs.existsSync(path.join(tmpDir, "auth-meta", "gemini-user@example.com.json"))).toBe(true);
    expect(fs.existsSync(path.join(tmpDir, "auth-meta", "gemini-user@example.com.json.json"))).toBe(false);
    expect(() => mgr.renameAccount("../evil.json", "x")).toThrow();

    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("rotas mortas test-evo e historico-ia/page.tsx foram removidas e ai-keys lê defaultAiModel", async () => {
    expect(fs.existsSync(path.join(process.cwd(), "src/app/api/test-evo/route.ts"))).toBe(false);
    expect(fs.existsSync(path.join(process.cwd(), "src/app/historico-ia/page.tsx"))).toBe(false);

    mocks.dbState.fromImpl = (table) => {
      if (table === "ai_organizer_config") {
        return {
          select: () => ({
            eq: () => ({
              maybeSingle: async () => ({
                data: {
                  model: "google/gemini-2.5-pro",
                  api_key: "g-key",
                  openrouter_api_key: null,
                },
                error: null,
              }),
            }),
          }),
        };
      }
      return {
        select: () => ({
          eq: () => ({ maybeSingle: async () => ({ data: null, error: null }) }),
        }),
      };
    };

    vi.resetModules();
    const { getAiKeys } = await import("@/lib/ai-keys");
    const keys = await getAiKeys(true);
    expect(keys.defaultAiModel).toBe("google/gemini-2.5-pro");
  });
});
