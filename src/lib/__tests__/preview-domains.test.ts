// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest, NextResponse } from "next/server";

type DomainRow = {
  id: string;
  client_id: string;
  hostname: string;
  verification_token: string;
  status: "pending" | "verified" | "failed" | "disabled";
  verified_at: string | null;
  created_at: string;
  updated_at: string;
};

const {
  domainsStore,
  settingsStore,
  requireClientIdMock,
  notifyOwnerPreviewOpenedMock,
  resolveTxtMock,
  resolveCnameMock,
  resetDomainCounter,
  nextDomainId,
} = vi.hoisted(() => {
  let seq = 0;
  return {
    domainsStore: new Map<string, DomainRow>(),
    settingsStore: new Map<string, string>(),
    requireClientIdMock: vi.fn(),
    notifyOwnerPreviewOpenedMock: vi.fn(),
    resolveTxtMock: vi.fn(),
    resolveCnameMock: vi.fn(),
    resetDomainCounter: () => {
      seq = 0;
    },
    nextDomainId: () => {
      seq += 1;
      return `10000000-0000-4000-8000-${String(seq).padStart(12, "0")}`;
    },
  };
});

function createMockBuilder(table: string) {
  const filters: Array<{ op: "eq"; col: string; val: unknown }> = [];
  let orderCol: string | null = null;
  let orderAsc = true;
  let limitCount: number | null = null;
  let insertPayload: Record<string, unknown> | null = null;
  let updatePayload: Record<string, unknown> | null = null;
  let upsertPayload: Record<string, unknown> | null = null;
  let isDelete = false;

  const exec = (): { data: unknown; error: { message: string; code?: string } | null } => {
    if (table === "app_settings") {
      if (upsertPayload) {
        if (upsertPayload.key) {
          settingsStore.set(String(upsertPayload.key), String(upsertPayload.value ?? ""));
        }
        return { data: null, error: null };
      }
      const eqKey = filters.find((f) => f.op === "eq" && f.col === "key");
      if (eqKey) {
        const val = settingsStore.get(String(eqKey.val));
        return { data: val !== undefined ? { key: String(eqKey.val), value: val } : null, error: null };
      }
      return { data: [], error: null };
    }

    if (table === "tenant_preview_domains") {
      if (insertPayload) {
        const hostname = String(insertPayload.hostname || "");
        for (const existing of domainsStore.values()) {
          if (existing.hostname === hostname) {
            return {
              data: null,
              error: { message: "duplicate key value violates unique constraint", code: "23505" },
            };
          }
        }
        const id = nextDomainId();
        const row: DomainRow = {
          id,
          client_id: String(insertPayload.client_id),
          hostname,
          verification_token: String(insertPayload.verification_token),
          status: (insertPayload.status as DomainRow["status"]) || "pending",
          verified_at: (insertPayload.verified_at as string | null) ?? null,
          created_at: String(insertPayload.created_at || new Date().toISOString()),
          updated_at: String(insertPayload.updated_at || new Date().toISOString()),
        };
        domainsStore.set(id, row);
        return { data: { ...row }, error: null };
      }

      let rows = Array.from(domainsStore.values()).filter((row) =>
        filters.every((f) => String(row[f.col as keyof DomainRow] ?? "") === String(f.val ?? "")),
      );

      if (updatePayload) {
        for (const row of rows) {
          Object.assign(row, updatePayload);
        }
        return { data: rows[0] ? { ...rows[0] } : null, error: null };
      }

      if (isDelete) {
        for (const row of rows) {
          domainsStore.delete(row.id);
        }
        return { data: null, error: null };
      }

      if (orderCol) {
        const key = orderCol as keyof DomainRow;
        rows = [...rows].sort((a, b) => {
          const av = String(a[key] ?? "");
          const bv = String(b[key] ?? "");
          return orderAsc ? av.localeCompare(bv) : bv.localeCompare(av);
        });
      }

      if (limitCount !== null) {
        rows = rows.slice(0, limitCount);
      }

      return { data: rows.map((r) => ({ ...r })), error: null };
    }

    return { data: [], error: null };
  };

  const builder = {
    select: () => builder,
    eq: (col: string, val: unknown) => {
      filters.push({ op: "eq", col, val });
      return builder;
    },
    order: (col: string, opts?: { ascending?: boolean }) => {
      orderCol = col;
      orderAsc = opts?.ascending !== false;
      return builder;
    },
    limit: (n: number) => {
      limitCount = n;
      return builder;
    },
    insert: (payload: Record<string, unknown>) => {
      insertPayload = payload;
      return builder;
    },
    update: (payload: Record<string, unknown>) => {
      updatePayload = payload;
      return builder;
    },
    upsert: (payload: Record<string, unknown>) => {
      upsertPayload = payload;
      return Promise.resolve(exec());
    },
    delete: () => {
      isDelete = true;
      return builder;
    },
    maybeSingle: () => {
      const res = exec();
      if (Array.isArray(res.data)) {
        return Promise.resolve({ data: res.data[0] ?? null, error: res.error });
      }
      return Promise.resolve(res);
    },
    then: (resolve: (value: ReturnType<typeof exec>) => unknown) => Promise.resolve(exec()).then(resolve),
  };

  return builder;
}

vi.mock("@/lib/supabase_admin", () => ({
  supabaseAdmin: {
    from: (table: string) => createMockBuilder(table),
  },
}));

vi.mock("@/lib/tenant", () => ({
  requireClientId: (...args: unknown[]) => requireClientIdMock(...args),
}));

vi.mock("@/lib/mentor-handoff", () => ({
  notifyOwnerPreviewOpened: (...args: unknown[]) => notifyOwnerPreviewOpenedMock(...args),
}));

vi.mock("node:dns", () => ({
  default: {
    promises: {
      resolveTxt: (...args: unknown[]) => resolveTxtMock(...args),
      resolveCname: (...args: unknown[]) => resolveCnameMock(...args),
    },
  },
  promises: {
    resolveTxt: (...args: unknown[]) => resolveTxtMock(...args),
    resolveCname: (...args: unknown[]) => resolveCnameMock(...args),
  },
}));

import {
  createPreviewDomain,
  generatePreviewVerificationToken,
  PREVIEW_VERIFY_TXT_PREFIX,
  validatePreviewHostname,
  verifyPreviewDomain,
} from "@/lib/preview-domains";
import {
  createTrackedPreviewUrl,
  getPreviewTrackRecord,
  PREVIEW_TRACK_PREFIX,
  recordPreviewDwell,
} from "@/lib/preview-tracking";
import { DELETE, GET, PATCH, POST } from "@/app/api/sites/preview-domains/route";
import { GET as previewRouteGet } from "@/app/p/[token]/route";

const ADMIN_TENANT_A = "11111111-1111-4111-8111-111111111111";
const ADMIN_TENANT_B = "22222222-2222-4222-8222-222222222222";
const ACADEMIA_TENANT = "33333333-3333-4333-8333-333333333333";

describe("Wave 5: Tenant Preview Domains + Same-Origin Reverse Proxy Isolation", () => {
  beforeEach(() => {
    domainsStore.clear();
    settingsStore.clear();
    resetDomainCounter();
    requireClientIdMock.mockReset();
    notifyOwnerPreviewOpenedMock.mockReset();
    notifyOwnerPreviewOpenedMock.mockResolvedValue({ notified: true });
    resolveTxtMock.mockReset();
    resolveCnameMock.mockReset();
    resolveTxtMock.mockRejectedValue(new Error("ENOTFOUND"));
    resolveCnameMock.mockRejectedValue(new Error("ENODATA"));
    process.env.NEXT_PUBLIC_APP_URL = "https://painel.exemplo.com";
    process.env.VERCEL_URL = "meu-painel.vercel.app";
    delete process.env.PREVIEW_DOMAIN_CNAME_TARGET;
  });

  it("valida hostname estritamente e bloqueia localhost, IPs, .local, .internal, porta e path", async () => {
    const invalidInputs = [
      "",
      "localhost",
      "sub.localhost",
      "127.0.0.1",
      "10.0.0.5",
      "192.168.1.10",
      "::1",
      "preview.local",
      "app.internal",
      "previas.agencia.com.br:8443",
      "https://previas.agencia.com.br",
      "previas.agencia.com.br/p/123",
      "*.agencia.com.br",
      "apenas-uma-palavra",
      "sub..agencia.com.br",
    ];

    for (const bad of invalidInputs) {
      expect(validatePreviewHostname(bad).ok).toBe(false);
    }

    expect(validatePreviewHostname("  PREVIAS.Agencia.com.br ").hostname).toBe("previas.agencia.com.br");

    // Não permite cadastrar o próprio domínio administrativo do painel
    const adminHostRes = await createPreviewDomain(ADMIN_TENANT_A, "painel.exemplo.com");
    expect(adminHostRes.ok).toBe(false);
    expect(adminHostRes.status).toBe(400);
  });

  it("previne sequestro de subdomínio com token TXT exclusivo e verificação DNS TXT/CNAME injetável", async () => {
    const tokenA1 = generatePreviewVerificationToken(ADMIN_TENANT_A, "previas.agencia.com.br");
    const tokenA2 = generatePreviewVerificationToken(ADMIN_TENANT_A, "previas.agencia.com.br");
    expect(tokenA1.startsWith(PREVIEW_VERIFY_TXT_PREFIX)).toBe(true);
    expect(tokenA1).not.toBe(tokenA2);

    const created = await createPreviewDomain(ADMIN_TENANT_A, "previas.agencia.com.br");
    expect(created.ok).toBe(true);
    expect(created.status).toBe(201);
    expect(created.domain?.status).toBe("pending");

    // Outro tenant tentando registrar o mesmo hostname é bloqueado (UNIQUE(hostname))
    const hijackAttempt = await createPreviewDomain(ADMIN_TENANT_B, "previas.agencia.com.br");
    expect(hijackAttempt.ok).toBe(false);
    expect(hijackAttempt.status).toBe(409);

    const domainId = created.domain!.id;
    const expectedTxt = created.domain!.verification_token;

    // TXT com token de outro tenant / errado -> falha anti-hijack
    const wrongTxtRes = await verifyPreviewDomain(ADMIN_TENANT_A, domainId, {
      dns: {
        resolveTxt: async () => [[`${PREVIEW_VERIFY_TXT_PREFIX}token-de-outro-tenant`]],
        resolveCname: async () => ["painel.exemplo.com"],
      },
      expectedCnameTarget: "painel.exemplo.com",
    });
    expect(wrongTxtRes.ok).toBe(true);
    expect(wrongTxtRes.verified).toBe(false);
    expect(wrongTxtRes.domain?.status).toBe("failed");

    // TXT correto, mas CNAME apontando para destino interno/divergente -> falha
    const wrongCnameRes = await verifyPreviewDomain(ADMIN_TENANT_A, domainId, {
      dns: {
        resolveTxt: async (host) =>
          host === "_painel-verify.previas.agencia.com.br" ? [[expectedTxt]] : [],
        resolveCname: async () => ["malicioso.outro.com"],
      },
      expectedCnameTarget: "painel.exemplo.com",
    });
    expect(wrongCnameRes.verified).toBe(false);
    expect(wrongCnameRes.domain?.status).toBe("failed");

    // TXT e CNAME corretos -> verifica com sucesso
    const okRes = await verifyPreviewDomain(ADMIN_TENANT_A, domainId, {
      dns: {
        resolveTxt: async (host) =>
          host === "_painel-verify.previas.agencia.com.br" ? [[expectedTxt]] : [],
        resolveCname: async () => ["painel.exemplo.com."],
      },
      expectedCnameTarget: "painel.exemplo.com",
    });
    expect(okRes.ok).toBe(true);
    expect(okRes.verified).toBe(true);
    expect(okRes.domain?.status).toBe("verified");
    expect(okRes.domain?.verified_at).toBeTruthy();
  });

  it("protege /api/sites/preview-domains com multi-tenant e retorna 403 para Academia em GET/POST/PATCH/DELETE", async () => {
    // Sem sessão -> 401
    requireClientIdMock.mockResolvedValueOnce({
      ok: false,
      response: NextResponse.json({ error: "Não autenticado" }, { status: 401 }),
    });
    expect((await GET(new NextRequest("https://painel.exemplo.com/api/sites/preview-domains"))).status).toBe(401);

    // Academia (isAdmin: false, sem feature sites/prospeccao_sites) -> 403 em todos os verbos
    const academiaSession = {
      ok: true,
      clientId: ACADEMIA_TENANT,
      isAdmin: false,
      impersonating: false,
      claims: { features: { dashboard: true, leads: true, sites: false, prospeccao_sites: false } },
    };
    requireClientIdMock.mockResolvedValue(academiaSession);

    expect((await GET(new NextRequest("https://painel.exemplo.com/api/sites/preview-domains"))).status).toBe(403);
    expect(
      (
        await POST(
          new NextRequest("https://painel.exemplo.com/api/sites/preview-domains", {
            method: "POST",
            headers: { "content-type": "application/json", origin: "https://painel.exemplo.com" },
            body: JSON.stringify({ hostname: "academia.exemplo.com.br" }),
          }),
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await PATCH(
          new NextRequest("https://painel.exemplo.com/api/sites/preview-domains", {
            method: "PATCH",
            headers: { "content-type": "application/json", origin: "https://painel.exemplo.com" },
            body: JSON.stringify({ id: "dom-1", action: "verify" }),
          }),
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await DELETE(
          new NextRequest("https://painel.exemplo.com/api/sites/preview-domains?id=dom-1", {
            method: "DELETE",
            headers: { origin: "https://painel.exemplo.com" },
          }),
        )
      ).status,
    ).toBe(403);

    // Admin A cadastra e verifica via API (usando mock do dns.promises)
    requireClientIdMock.mockResolvedValue({
      ok: true,
      clientId: ADMIN_TENANT_A,
      isAdmin: true,
      impersonating: false,
      claims: { features: { sites: true, prospeccao_sites: true } },
    });

    const postRes = await POST(
      new NextRequest("https://painel.exemplo.com/api/sites/preview-domains", {
        method: "POST",
        headers: { "content-type": "application/json", origin: "https://painel.exemplo.com" },
        body: JSON.stringify({ hostname: "previas.studioa.com.br", client_id: ADMIN_TENANT_B }),
      }),
    );
    expect(postRes.status).toBe(201);
    const postJson = (await postRes.json()) as { domain: DomainRow };
    expect(postJson.domain.client_id).toBe(ADMIN_TENANT_A); // nunca aceita client_id do body

    // Tentativa de forjar status: "verified" direto no PATCH é bloqueada
    const forgedPatch = await PATCH(
      new NextRequest("https://painel.exemplo.com/api/sites/preview-domains", {
        method: "PATCH",
        headers: { "content-type": "application/json", origin: "https://painel.exemplo.com" },
        body: JSON.stringify({ id: postJson.domain.id, status: "verified" }),
      }),
    );
    expect(forgedPatch.status).toBe(400);

    // Admin B não vê nem manipula domínio do Admin A (404 cross-tenant)
    requireClientIdMock.mockResolvedValue({
      ok: true,
      clientId: ADMIN_TENANT_B,
      isAdmin: true,
      impersonating: false,
      claims: { features: { sites: true, prospeccao_sites: true } },
    });
    const listB = await (await GET(new NextRequest("https://painel.exemplo.com/api/sites/preview-domains"))).json();
    expect(listB.domains).toHaveLength(0);

    const deleteB = await DELETE(
      new NextRequest(`https://painel.exemplo.com/api/sites/preview-domains?id=${postJson.domain.id}`, {
        method: "DELETE",
        headers: { origin: "https://painel.exemplo.com" },
      }),
    );
    expect(deleteB.status).toBe(404);

    // Admin A verifica via PATCH usando dns.promises mockado e depois remove via DELETE
    requireClientIdMock.mockResolvedValue({
      ok: true,
      clientId: ADMIN_TENANT_A,
      isAdmin: true,
      impersonating: false,
      claims: { features: { sites: true, prospeccao_sites: true } },
    });
    resolveTxtMock.mockImplementation(async (host: string) =>
      host === "_painel-verify.previas.studioa.com.br" ? [[postJson.domain.verification_token]] : [],
    );
    const verifyRes = await PATCH(
      new NextRequest("https://painel.exemplo.com/api/sites/preview-domains", {
        method: "PATCH",
        headers: { "content-type": "application/json", origin: "https://painel.exemplo.com" },
        body: JSON.stringify({ id: postJson.domain.id, action: "verify" }),
      }),
    );
    expect(verifyRes.status).toBe(200);
    const verifyJson = (await verifyRes.json()) as { verified: boolean; domain: DomainRow };
    expect(verifyJson.verified).toBe(true);
    expect(verifyJson.domain.status).toBe("verified");

    const delRes = await DELETE(
      new NextRequest(`https://painel.exemplo.com/api/sites/preview-domains?id=${postJson.domain.id}`, {
        method: "DELETE",
        headers: { origin: "https://painel.exemplo.com" },
      }),
    );
    expect(delRes.status).toBe(200);
  });

  it("createTrackedPreviewUrl usa domínio verificado do tenant sem expor *.vercel.app ou origem admin", async () => {
    process.env.NEXT_PUBLIC_APP_URL = "https://painel-saas.vercel.app";
    process.env.VERCEL_URL = "painel-saas.vercel.app";

    // Domínio ainda pendente não deve ser usado
    const createdDomain = await createPreviewDomain(ADMIN_TENANT_A, "previas.agencia-top.com.br");
    const pendingUrl = await createTrackedPreviewUrl({
      clientId: ADMIN_TENANT_A,
      targetUrl: "https://clinica-alfa.vercel.app",
      remoteJid: "5511999991111@s.whatsapp.net",
      leadName: "Clínica Alfa",
    });
    expect(pendingUrl.trackedUrl).toMatch(/^https:\/\/painel-saas\.vercel\.app\/p\//);

    // Após verificação DNS, passa a emitir exclusivamente no domínio isolado do tenant
    await verifyPreviewDomain(ADMIN_TENANT_A, createdDomain.domain!.id, {
      dns: {
        resolveTxt: async () => [[createdDomain.domain!.verification_token]],
      },
    });

    const isolatedUrl = await createTrackedPreviewUrl({
      clientId: ADMIN_TENANT_A,
      targetUrl: "https://clinica-beta.vercel.app",
      remoteJid: "5511999992222@s.whatsapp.net",
      leadName: "Clínica Beta",
    });
    expect(isolatedUrl.tracked).toBe(true);
    expect(isolatedUrl.trackedUrl).toBe(`https://previas.agencia-top.com.br/p/${isolatedUrl.token}`);
    expect(isolatedUrl.trackedUrl).not.toContain("vercel.app");
    expect(isolatedUrl.trackedUrl).not.toContain("painel-saas");
  });

  it("aplica cabeçalhos anti-XSS Same-Origin, redireciona requestHost===appHost para domínio isolado e preserva tracking + 410 expirado", async () => {
    const createdDomain = await createPreviewDomain(ADMIN_TENANT_A, "previas.isolado.com.br");
    await verifyPreviewDomain(ADMIN_TENANT_A, createdDomain.domain!.id, {
      dns: {
        resolveTxt: async () => [[createdDomain.domain!.verification_token]],
      },
    });

    const tracked = await createTrackedPreviewUrl({
      clientId: ADMIN_TENANT_A,
      targetUrl: "https://clinica-gamma.vercel.app",
      remoteJid: "5511988887777@s.whatsapp.net",
      leadName: "Clínica Gamma",
      instanceName: "chip-01",
      watermarkEnabled: true,
      reactivationPhone: "11977776666",
    });
    expect(tracked.token).toBeTruthy();

    // 1) Se bater no host administrativo (NEXT_PUBLIC_APP_URL), redireciona para domínio isolado sem duplicar openCount
    const appHostRes = await previewRouteGet(
      new NextRequest(`https://painel.exemplo.com/p/${tracked.token}`),
      { params: Promise.resolve({ token: tracked.token! }) },
    );
    expect(appHostRes.status).toBe(307);
    expect(appHostRes.headers.get("location")).toBe(`https://previas.isolado.com.br/p/${tracked.token}`);
    expect(appHostRes.headers.get("x-robots-tag")).toBe("noindex, nofollow");
    expect((await getPreviewTrackRecord(tracked.token!))?.openCount).toBe(0);

    // 2) Ao acessar pelo domínio isolado, contabiliza abertura, notifica dono e aplica CSP sandbox + COOP + X-Robots-Tag
    const isolatedRes = await previewRouteGet(
      new NextRequest(`https://previas.isolado.com.br/p/${tracked.token}`),
      { params: Promise.resolve({ token: tracked.token! }) },
    );
    expect(isolatedRes.status).toBe(200);
    expect(isolatedRes.headers.get("x-robots-tag")).toBe("noindex, nofollow");
    expect(isolatedRes.headers.get("cross-origin-opener-policy")).toBe("same-origin");
    expect(isolatedRes.headers.get("x-frame-options")).toBe("DENY");

    const csp = isolatedRes.headers.get("content-security-policy") || "";
    expect(csp).toContain("sandbox allow-scripts allow-forms allow-popups");
    expect(csp).toContain("default-src https: 'unsafe-inline' data:");
    expect(csp).toContain("frame-ancestors 'none'");

    const html = await isolatedRes.text();
    expect(html).toContain('sandbox="allow-scripts allow-forms allow-popups"');
    expect(html).not.toContain("allow-same-origin");
    expect(html).toContain("/api/prospeccao-sites/preview-track");

    expect((await getPreviewTrackRecord(tracked.token!))?.openCount).toBe(1);
    expect(notifyOwnerPreviewOpenedMock).toHaveBeenCalledTimes(1);

    // Beacon dwellMs preservado
    const dwellRes = await recordPreviewDwell(tracked.token!, 24_500);
    expect(dwellRes.ok).toBe(true);
    expect((await getPreviewTrackRecord(tracked.token!))?.dwellMs).toBe(24_500);

    // 3) Tenant sem domínio isolado no host administrativo também recebe sandbox restritivo (nunca SAMEORIGIN sem sandbox)
    const noIsoTracked = await createTrackedPreviewUrl({
      clientId: ADMIN_TENANT_B,
      targetUrl: "https://clinica-delta.vercel.app",
      remoteJid: "5511977775555@s.whatsapp.net",
      leadName: "Clínica Delta",
      watermarkEnabled: true,
    });
    const fallbackRes = await previewRouteGet(
      new NextRequest(`https://painel.exemplo.com/p/${noIsoTracked.token}`),
      { params: Promise.resolve({ token: noIsoTracked.token! }) },
    );
    expect(fallbackRes.status).toBe(200);
    expect(fallbackRes.headers.get("content-security-policy")).toContain("sandbox allow-scripts allow-forms allow-popups");
    expect(fallbackRes.headers.get("x-frame-options")).toBe("DENY");

    // 4) Preserva página HTTP 410 expirada com botão de reativação WhatsApp
    const expiredToken = "clinica-expirada-w5";
    settingsStore.set(
      `${PREVIEW_TRACK_PREFIX}${expiredToken}`,
      JSON.stringify({
        token: expiredToken,
        clientId: ADMIN_TENANT_A,
        remoteJid: "5511988887777@s.whatsapp.net",
        targetUrl: "https://clinica-gamma.vercel.app",
        leadName: "Clínica Expirada W5",
        openCount: 1,
        firstOpenedAt: "2026-01-01T10:00:00.000Z",
        lastOpenedAt: "2026-01-01T10:00:00.000Z",
        dwellMs: 5000,
        createdAt: "2026-01-01T10:00:00.000Z",
        expiresAt: "2026-01-02T10:00:00.000Z",
        watermarkEnabled: true,
        reactivationPhone: "11977776666",
      }),
    );
    const expiredRes = await previewRouteGet(
      new NextRequest(`https://previas.isolado.com.br/p/${expiredToken}`),
      { params: Promise.resolve({ token: expiredToken }) },
    );
    expect(expiredRes.status).toBe(410);
    expect(expiredRes.headers.get("x-robots-tag")).toBe("noindex, nofollow");
    const expiredHtml = await expiredRes.text();
    expect(expiredHtml).toContain("Esta prévia exclusiva expirou");
    expect(expiredHtml).toContain("Solicitar reativação no WhatsApp");
    expect(expiredHtml).toContain("https://wa.me/5511977776666");
  });
});
