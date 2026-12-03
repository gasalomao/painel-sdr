// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { renderToStaticMarkup } from "react-dom/server";
import { DEFAULT_SAAS_CLIENT_FEATURES } from "@/lib/saas-policy";
import {
  assertConsolidatedTierPricing,
  createDefaultProposalTemplate,
  isValidProposalToken,
  normalizeProposalTemplate,
  toPublicProposalView,
} from "@/lib/proposals-shared";

const settingsStore = new Map<string, string>();
const mocks = vi.hoisted(() => ({
  requireClientId: vi.fn(),
}));

function makeDbChain(table: string) {
  let op: "select" | "upsert" = "select";
  let payload: unknown = null;
  const filters: Array<[string, unknown]> = [];

  const commit = (): { data: unknown; error: null } => {
    if (table === "app_settings") {
      const keyFilter = filters.find(([col]) => col === "key")?.[1];
      if (op === "select" && typeof keyFilter === "string") {
        const val = settingsStore.get(keyFilter);
        return { data: val !== undefined ? { key: keyFilter, value: val } : null, error: null };
      }
      if (op === "upsert" && payload && typeof payload === "object") {
        const rec = payload as { key?: string; value?: string };
        if (rec.key && typeof rec.value === "string") {
          settingsStore.set(rec.key, rec.value);
        }
        return { data: payload, error: null };
      }
    }
    return { data: null, error: null };
  };

  const chain: Record<string, unknown> = {
    select: () => chain,
    upsert: (p: unknown) => {
      op = "upsert";
      payload = p;
      return Promise.resolve(commit());
    },
    eq: (col: string, val: unknown) => {
      filters.push([col, val]);
      return chain;
    },
    maybeSingle: async () => commit(),
    then: (resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) =>
      Promise.resolve(commit()).then(resolve, reject),
  };

  return chain;
}

vi.mock("@/lib/supabase_admin", () => ({
  supabaseAdmin: {
    from: (table: string) => makeDbChain(table),
  },
}));

vi.mock("@/lib/tenant", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/tenant")>();
  return {
    ...actual,
    requireClientId: mocks.requireClientId,
  };
});

import {
  buildProposalDocument,
  buildSignedProposalMenuImageUrl,
  generateProposalToken,
  saveProposalDocument,
  verifyProposalMenuImageSignature,
} from "@/lib/proposals";
import { renderProposalMenuPng } from "@/lib/proposal-menu-image";
import { GET as templateGet, POST as templatePost, PUT as templatePut } from "@/app/api/proposals/template/route";
import { GET as menuImageGet } from "@/app/api/proposals/menu-image/route";
import PublicProposalPage from "@/app/proposta/[token]/page";

const SARAH_CLIENT_ID = "bbbb2222-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const ACADEMIA_CLIENT_ID = "aaaa1111-aaaa-4aaa-8aaa-aaaaaaaaaaaa";

describe("Wave 4 — Cardápio 3 Caminhos, PNG 1x (next/og) & Hardening /proposta/[token]", () => {
  beforeEach(() => {
    settingsStore.clear();
    mocks.requireClientId.mockResolvedValue({
      ok: true,
      clientId: SARAH_CLIENT_ID,
      isAdmin: true,
      impersonating: false,
      claims: {
        sessionId: "sess-sarah-1",
        clientId: SARAH_CLIENT_ID,
        email: "sarah@studio.com.br",
        isAdmin: true,
        impersonating: false,
        features: { ...DEFAULT_SAAS_CLIENT_FEATURES, proposals: true, sarah_sites_closer: true },
      },
    });
  });

  it("define 3 Caminhos com o do meio RECOMENDADO, valor cheio consolidado, SLA 7 dias úteis e isolamento genérico", () => {
    const sarahTpl = createDefaultProposalTemplate({ isGenericTenant: false });
    expect(sarahTpl.contractDeliveryBusinessDays).toBe(7);
    expect(sarahTpl.pixDiscountPercent).toBe(10);
    expect(sarahTpl.interestFreeInstallments).toBe(3);
    expect(sarahTpl.maxInstallments).toBe(12);
    expect(sarahTpl.tiers).toHaveLength(3);
    expect(sarahTpl.tiers?.[0].name).toBe("Essencial");
    expect(sarahTpl.tiers?.[1].name).toBe("Profissional");
    expect(sarahTpl.tiers?.[1].isRecommended).toBe(true);
    expect(sarahTpl.tiers?.[1].badge).toBe("RECOMENDADO");
    expect(sarahTpl.tiers?.[2].name).toBe("Completo");
    expect(sarahTpl.tiers?.[0].isRecommended).toBe(false);
    expect(sarahTpl.tiers?.[2].isRecommended).toBe(false);

    // Academia / tenant genérico não recebe preços nem termos hardcoded de site
    const genericTpl = createDefaultProposalTemplate({ isGenericTenant: true });
    expect(genericTpl.siteBasePrice).toBe(0);
    expect(genericTpl.contractDeliveryBusinessDays).toBe(7);
    expect(genericTpl.tiers).toHaveLength(3);
    expect(genericTpl.tiers?.[1].isRecommended).toBe(true);
    for (const tier of genericTpl.tiers || []) {
      expect(tier.fullPriceBrl).toBe(0);
      expect(tier.summary).not.toMatch(/site|dom[ií]nio|website/i);
    }

    // Sincronização de selectedAddonIds
    const normalizedWithAddons = normalizeProposalTemplate(
      { selectedAddonIds: ["google_meu_negocio"] },
      { isGenericTenant: false },
    );
    expect(normalizedWithAddons.selectedAddonIds).toEqual(["google_meu_negocio"]);
    expect(
      normalizedWithAddons.addons.find((a) => a.id === "google_meu_negocio")?.selected,
    ).toBe(true);
    expect(
      normalizedWithAddons.addons.find((a) => a.id === "programa_indicacao")?.selected,
    ).toBe(false);
  });

  it('rejeita "a partir de" via assertConsolidatedTierPricing e na rota /api/proposals/template', async () => {
    expect(() =>
      assertConsolidatedTierPricing([
        {
          id: "essencial",
          name: "Essencial",
          fullPriceBrl: 1200,
          summary: "Site completo a partir de R$ 1.200",
          highlights: ["Entrega em 7 dias úteis"],
        },
      ]),
    ).toThrow(/a partir de/i);

    const badPutReq = new NextRequest("http://localhost/api/proposals/template", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        tiers: [
          {
            id: "essencial",
            name: "Essencial",
            fullPriceBrl: 1200,
            summary: "Investimento a partir de R$ 1.200",
            highlights: ["Entrega em 7 dias úteis"],
          },
        ],
      }),
    });
    const badRes = await templatePut(badPutReq);
    expect(badRes.status).toBe(400);

    // normalizeProposalTemplate sanitiza caso receba dados legados com "a partir de"
    const normalized = normalizeProposalTemplate({
      tiers: [
        {
          id: "essencial",
          name: "Essencial",
          fullPriceBrl: 1200,
          summary: "Site sob medida a partir de R$ 1.200",
          highlights: ["Valor a partir de R$ 1.200"],
        },
      ],
    });
    expect(normalized.tiers?.[0].summary).not.toMatch(/a partir de/i);
    expect(normalized.tiers?.[0].highlights[0]).not.toMatch(/a partir de/i);
  });

  it("gera buffer PNG válido (magic bytes 89 50 4E 47) via renderProposalMenuPng (next/og)", async () => {
    const tpl = createDefaultProposalTemplate({
      studioName: "Studio Digital Teste",
      isGenericTenant: false,
    });
    const pngBuffer = await renderProposalMenuPng(tpl);

    expect(Buffer.isBuffer(pngBuffer)).toBe(true);
    expect(pngBuffer.length).toBeGreaterThan(1000);
    expect(pngBuffer[0]).toBe(0x89);
    expect(pngBuffer[1]).toBe(0x50);
    expect(pngBuffer[2]).toBe(0x4e);
    expect(pngBuffer[3]).toBe(0x47);
  });

  it("salva visualMenuImageUrl com HMAC em POST/PUT /api/proposals/template e serve image/png em /api/proposals/menu-image", async () => {
    const baseTpl = createDefaultProposalTemplate({
      studioName: "Sarah Digital",
      isGenericTenant: false,
    });

    const postRes = await templatePost(
      new NextRequest("http://localhost/api/proposals/template", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ template: baseTpl }),
      }),
    );
    expect(postRes.status).toBe(200);
    const postJson = (await postRes.json()) as {
      ok: boolean;
      template: { visualMenuImageUrl?: string | null };
    };
    expect(postJson.ok).toBe(true);
    expect(postJson.template.visualMenuImageUrl).toMatch(
      /^\/api\/proposals\/menu-image\?clientId=.*&v=.*&sig=[a-f0-9]{64}$/,
    );

    // GET /api/proposals/template retorna template persistido com visualMenuImageUrl
    const getTplRes = await templateGet(new NextRequest("http://localhost/api/proposals/template"));
    expect(getTplRes.status).toBe(200);
    const getTplJson = (await getTplRes.json()) as {
      ok: boolean;
      template: { visualMenuImageUrl?: string | null };
    };
    expect(getTplJson.template.visualMenuImageUrl).toBe(postJson.template.visualMenuImageUrl);

    // Acesso anônimo (como WhatsApp/Evolution/Instagram) com HMAC válido funciona e retorna image/png
    // sem exigir sessão autenticada
    mocks.requireClientId.mockClear();
    const signedUrl = `http://localhost${postJson.template.visualMenuImageUrl}`;
    const imgRes = await menuImageGet(new NextRequest(signedUrl));
    expect(mocks.requireClientId).not.toHaveBeenCalled();
    expect(imgRes.status).toBe(200);
    expect(imgRes.headers.get("Content-Type")).toBe("image/png");
    const bytes = Buffer.from(await imgRes.arrayBuffer());
    expect(bytes[0]).toBe(0x89);
    expect(bytes[1]).toBe(0x50);
    expect(bytes[2]).toBe(0x4e);
    expect(bytes[3]).toBe(0x47);

    // Acesso sem assinatura HMAC válida e sem sessão é bloqueado (401)
    mocks.requireClientId.mockResolvedValueOnce({
      ok: false,
      response: new Response(JSON.stringify({ error: "Não autenticado" }), { status: 401 }),
    });
    const tamperedUrl = signedUrl.replace(/sig=[a-f0-9]+/, "sig=0000deadbeef");
    const deniedRes = await menuImageGet(new NextRequest(tamperedUrl));
    expect(deniedRes.status).toBe(401);

    // Verificador HMAC rejeita troca de clientId
    const parsedUrl = new URL(signedUrl);
    expect(
      verifyProposalMenuImageSignature(
        ACADEMIA_CLIENT_ID,
        parsedUrl.searchParams.get("v") || "",
        parsedUrl.searchParams.get("sig") || "",
      ),
    ).toBe(false);

    // Academia autenticada sem feature "proposals" recebe 403 ao pedir menu-image sem HMAC
    mocks.requireClientId.mockResolvedValueOnce({
      ok: true,
      clientId: ACADEMIA_CLIENT_ID,
      isAdmin: false,
      impersonating: false,
      claims: {
        sessionId: "sess-acad",
        clientId: ACADEMIA_CLIENT_ID,
        email: "academia@fit.com",
        isAdmin: false,
        impersonating: false,
        features: { ...DEFAULT_SAAS_CLIENT_FEATURES },
      },
    });
    const acadRes = await menuImageGet(new NextRequest("http://localhost/api/proposals/menu-image"));
    expect(acadRes.status).toBe(403);

    const directSigned = buildSignedProposalMenuImageUrl(SARAH_CLIENT_ID, "123");
    expect(directSigned).toContain("clientId=");
  });

  it("gera tokens >= 16 bytes criptográficos e protege /proposta/[token] com desafio de 4 dígitos + máscara PII", async () => {
    const token = generateProposalToken();
    const rawBytes = Buffer.from(token, "base64url");
    expect(rawBytes.length).toBeGreaterThanOrEqual(16);
    expect(isValidProposalToken(token)).toBe(true);
    // Retrocompatibilidade com tokens antigos >= 12 chars
    expect(isValidProposalToken("legacyToken1234")).toBe(true);

    const tpl = createDefaultProposalTemplate({ isGenericTenant: false });
    const doc = buildProposalDocument({
      token,
      clientId: SARAH_CLIENT_ID,
      template: tpl,
      clientInfo: {
        contactName: "Dr. Marcos Oliveira",
        companyName: "Clínica Sorriso Prime",
        document: "123.456.789-01",
        phone: "(11) 98888-4321",
        email: "marcos@sorrisoprime.com.br",
        address: "Av. Paulista, 1500 - Bela Vista, São Paulo/SP",
        niche: "Odontologia",
      },
    });
    await saveProposalDocument(doc);

    // Sem código: PII mascarada em clientInfo e no contractText
    const lockedView = toPublicProposalView(doc);
    expect(lockedView.security?.requiresVerification).toBe(true);
    expect(lockedView.security?.contractUnlocked).toBe(false);
    expect(lockedView.clientInfo.document).toBe("123.***.***-01");
    expect(lockedView.clientInfo.email).toBe("ma***@sorrisoprime.com.br");
    expect(lockedView.clientInfo.address).not.toContain("1500");
    expect(lockedView.contractText).not.toContain("123.456.789-01");
    expect(lockedView.contractText).not.toContain("marcos@sorrisoprime.com.br");
    expect(lockedView.contractText).not.toContain("1500");
    expect(lockedView.contractText).toContain("123.***.***-01");

    // Código incorreto: continua bloqueado e sinaliza falha
    const wrongView = toPublicProposalView(doc, { verificationCode: "0000" });
    expect(wrongView.security?.contractUnlocked).toBe(false);
    expect(wrongView.security?.verificationFailed).toBe(true);
    expect(wrongView.contractText).not.toContain("123.456.789-01");

    // 4 últimos dígitos do telefone ("4321") desbloqueiam
    const unlockedByPhone = toPublicProposalView(doc, { verificationCode: "4321" });
    expect(unlockedByPhone.security?.contractUnlocked).toBe(true);
    expect(unlockedByPhone.contractText).toContain("123.456.789-01");
    expect(unlockedByPhone.contractText).toContain("marcos@sorrisoprime.com.br");

    // 4 últimos dígitos do CPF ("8901") também desbloqueiam
    const unlockedByDoc = toPublicProposalView(doc, { verificationCode: "8901" });
    expect(unlockedByDoc.security?.contractUnlocked).toBe(true);
    expect(unlockedByDoc.contractText).toContain("123.456.789-01");

    // Renderização SSR da página /proposta/[token] bloqueada vs desbloqueada
    const lockedElement = await PublicProposalPage({
      params: Promise.resolve({ token }),
      searchParams: Promise.resolve({ tab: "contrato" }),
    });
    const lockedHtml = renderToStaticMarkup(lockedElement);
    expect(lockedHtml).toContain("4 últimos dígitos");
    expect(lockedHtml).not.toContain("123.456.789-01");
    expect(lockedHtml).toContain("123.***.***-01");

    const unlockedElement = await PublicProposalPage({
      params: Promise.resolve({ token }),
      searchParams: Promise.resolve({ tab: "contrato", code: "4321" }),
    });
    const unlockedHtml = renderToStaticMarkup(unlockedElement);
    expect(unlockedHtml).toContain("123.456.789-01");
    expect(unlockedHtml).toContain("marcos@sorrisoprime.com.br");
  });
});
