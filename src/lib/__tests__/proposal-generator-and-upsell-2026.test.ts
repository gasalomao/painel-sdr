import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest, NextResponse } from "next/server";

const { appSettingsStore, leadsStore, mockRequireClientId, mockSupabaseAdmin } = vi.hoisted(() => {
  const appSettingsStore = new Map<string, { key: string; value: string; updated_at: string }>();
  const leadsStore = new Map<
    string,
    {
      id: string;
      client_id: string;
      nome_negocio: string;
      telefone: string;
      observacoes: string | null;
      next_follow_up: string | null;
      valor_proposta: number | null;
      business_details: Record<string, unknown> | null;
      updated_at?: string;
    }
  >();

  const mockRequireClientId = vi.fn();

  const mockSupabaseAdmin = {
    from: vi.fn((table: string) => {
      if (table === "app_settings") {
        return {
          select: vi.fn(() => ({
            eq: vi.fn((_col: string, keyVal: string) => ({
              maybeSingle: vi.fn(async () => ({
                data: appSettingsStore.get(keyVal) ?? null,
                error: null,
              })),
            })),
          })),
          upsert: vi.fn(async (row: { key: string; value: string; updated_at: string }) => {
            appSettingsStore.set(row.key, row);
            return { data: row, error: null };
          }),
        };
      }

      if (table === "campaign_targets") {
        return {
          select: vi.fn(() => ({
            eq: vi.fn(() => ({
              eq: vi.fn(async () => ({ data: [], error: null })),
            })),
          })),
        };
      }

      if (table === "leads_extraidos") {
        const filters: {
          id?: string;
          clientId?: string;
          containsBd?: Record<string, unknown>;
        } = {};

        const queryObj = {
          select: vi.fn(() => queryObj),
          order: vi.fn(() => queryObj),
          range: vi.fn(() => queryObj),
          limit: vi.fn(() => queryObj),
          or: vi.fn(() => queryObj),
          eq: vi.fn((col: string, val: unknown) => {
            if (col === "id") filters.id = String(val);
            if (col === "client_id") filters.clientId = String(val);
            return queryObj;
          }),
          contains: vi.fn((_col: string, val: Record<string, unknown>) => {
            filters.containsBd = val;
            return queryObj;
          }),
          maybeSingle: vi.fn(async () => {
            const all = Array.from(leadsStore.values()).filter((lead) => {
              if (filters.id && lead.id !== filters.id) return false;
              if (filters.clientId && lead.client_id !== filters.clientId) return false;
              return true;
            });
            return { data: all[0] ?? null, error: null };
          }),
          update: vi.fn((patch: Record<string, unknown>) => {
            const updateFilters: { id?: string; clientId?: string } = {};
            const updObj = {
              eq: vi.fn((col: string, val: unknown) => {
                if (col === "id") updateFilters.id = String(val);
                if (col === "client_id") updateFilters.clientId = String(val);
                return updObj;
              }),
              select: vi.fn(() => ({
                maybeSingle: vi.fn(async () => {
                  const found = Array.from(leadsStore.values()).find(
                    (lead) =>
                      (!updateFilters.id || lead.id === updateFilters.id) &&
                      (!updateFilters.clientId || lead.client_id === updateFilters.clientId),
                  );
                  if (!found) return { data: null, error: null };
                  const merged = { ...found, ...patch };
                  leadsStore.set(`${merged.client_id}:${merged.id}`, merged);
                  return { data: merged, error: null };
                }),
              })),
              then: (resolve: (value: { data: unknown; error: null }) => void) => {
                const found = Array.from(leadsStore.values()).find(
                  (lead) =>
                    (!updateFilters.id || lead.id === updateFilters.id) &&
                    (!updateFilters.clientId || lead.client_id === updateFilters.clientId),
                );
                if (found) {
                  const merged = { ...found, ...patch };
                  leadsStore.set(`${merged.client_id}:${merged.id}`, merged);
                }
                resolve({ data: found ?? null, error: null });
              },
            };
            return updObj;
          }),
          then: (resolve: (value: { data: unknown[]; count: number; error: null }) => void) => {
            const matched = Array.from(leadsStore.values()).filter((lead) => {
              if (filters.clientId && lead.client_id !== filters.clientId) return false;
              if (filters.containsBd && Array.isArray(filters.containsBd.servicos_interesse)) {
                const wanted = filters.containsBd.servicos_interesse[0];
                const currentTags = Array.isArray(lead.business_details?.servicos_interesse)
                  ? (lead.business_details?.servicos_interesse as string[])
                  : [];
                if (!currentTags.includes(String(wanted))) return false;
              }
              return true;
            });
            resolve({ data: matched, count: matched.length, error: null });
          },
        };

        return queryObj;
      }

      throw new Error(`Unexpected table: ${table}`);
    }),
  };

  return { appSettingsStore, leadsStore, mockRequireClientId, mockSupabaseAdmin };
});

vi.mock("@/lib/supabase_admin", () => ({
  supabaseAdmin: mockSupabaseAdmin,
}));

vi.mock("@/lib/tenant", () => ({
  requireClientId: (...args: unknown[]) => mockRequireClientId(...args),
}));

vi.mock("@/lib/whatsapp-photos", () => ({
  readPhotoCache: vi.fn(async () => new Map()),
}));

import {
  buildProposalDocument,
  calculateProposalPricing,
  createDefaultProposalTemplate,
  generateProposalWhatsAppCopy,
  normalizeLeadReferral,
  normalizeServiceInterestTags,
  proposalTemplateKey,
  renderGovBrContract,
  toPublicProposalView,
} from "@/lib/proposals";
import { BRAND } from "@/lib/brand";
import { GET as getTemplateRoute, PUT as putTemplateRoute } from "@/app/api/proposals/template/route";
import {
  GET as getProposalsRoute,
  POST as postProposalsRoute,
  PATCH as patchProposalsRoute,
} from "@/app/api/proposals/route";
import { GET as getLeadsRoute } from "@/app/api/leads/route";
import { GET as getLeadCrmRoute, PATCH as patchLeadCrmRoute } from "@/app/api/leads/[id]/crm/route";
import { proxy } from "@/proxy";

describe("Proposal Generator, Gov.br Contract & CRM Upsell 2026", () => {
  beforeEach(() => {
    appSettingsStore.clear();
    leadsStore.clear();
    mockRequireClientId.mockReset();
  });

  it("calculates exact pricing for Option A (Pix -10%, 50/50, 3x no-interest) and Option B (+maintenance) + add-ons", () => {
    const template = createDefaultProposalTemplate();
    const basePricing = calculateProposalPricing({
      template,
      selectedPlan: "option_a",
    });

    expect(basePricing.siteBasePrice).toBe(1200);
    expect(basePricing.oneTimeTotal).toBe(1200);
    expect(basePricing.pixDiscountPercent).toBe(10);
    expect(basePricing.pixDiscountAmount).toBe(120);
    expect(basePricing.pixCashTotal).toBe(1080);
    expect(basePricing.splitEntryAmount).toBe(600);
    expect(basePricing.splitDeliveryAmount).toBe(600);
    expect(basePricing.interestFreeInstallments).toBe(3);
    expect(basePricing.interestFreeInstallmentValue).toBe(400);
    expect(basePricing.totalMonthlyRecurring).toBe(0);
    expect(basePricing.optionBFirstMonthTotal).toBe(1290);

    // Enable Option B (+R$90/mês) + Google Meu Negócio (R$350 único) + Tráfego Pago (R$1.200/mês) + Indicação (-10%)
    const edited = {
      ...template,
      addons: template.addons.map((addon) =>
        addon.id === "google_meu_negocio" || addon.id === "trafego_pago"
          ? { ...addon, selected: true }
          : addon,
      ),
    };

    const upsellPricing = calculateProposalPricing({
      template: edited,
      selectedPlan: "option_b",
      applyReferralDiscount: true,
    });

    // 1200 + 350 = 1550 -> -10% indicação = 1395 -> Pix -10% = 1255.50
    expect(upsellPricing.oneTimeSubtotal).toBe(1550);
    expect(upsellPricing.referralDiscountAmount).toBe(155);
    expect(upsellPricing.oneTimeTotal).toBe(1395);
    expect(upsellPricing.pixCashTotal).toBe(1255.5);
    expect(upsellPricing.splitEntryAmount).toBe(697.5);
    expect(upsellPricing.splitDeliveryAmount).toBe(697.5);
    expect(upsellPricing.interestFreeInstallmentValue).toBe(465);
    // 90 manutenção + 1200 tráfego pago = 1290/mês
    expect(upsellPricing.totalMonthlyRecurring).toBe(1290);
  });

  it("renders editable Gov.br contract and dynamic WhatsApp copy matching edited values", () => {
    const template = {
      ...createDefaultProposalTemplate(),
      studioName: "Estúdio Águia Digital",
      specialistName: "Felipe Rocha",
      pixKey: "contato@aguiadigital.com.br",
      siteBasePrice: 1500,
      pixDiscountPercent: 10,
      contractDeliveryBusinessDays: 7,
    };
    const clientInfo = {
      contactName: "Dra. Camila Mendes",
      companyName: "Clínica Mendes Odonto",
      document: "12.345.678/0001-90",
      phone: "(11) 98888-7777",
      email: "camila@mendesodonto.com.br",
      address: "Av. Paulista, 1000 - São Paulo/SP",
      niche: "Odontologia",
    };
    const pricing = calculateProposalPricing({ template, selectedPlan: "option_b" });

    const contract = renderGovBrContract({
      template,
      clientInfo,
      pricing,
      selectedPlan: "option_b",
      paymentMode: "pix",
      issuedAtIso: "2026-11-30T12:00:00.000Z",
    });

    expect(contract).toContain("Clínica Mendes Odonto");
    expect(contract).toContain("Dra. Camila Mendes");
    expect(contract).toContain("Estúdio Águia Digital");
    expect(contract).toContain("assinador.iti.br");
    expect(contract).toContain("Lei nº 14.063/2020");
    expect(contract).toContain("1.500,00");
    expect(contract).toContain("1.350,00");
    expect(contract).toContain("90,00/mês");
    expect(contract).toContain("CPF ou CNPJ do cliente");

    const copy = generateProposalWhatsAppCopy({
      template,
      clientInfo,
      pricing,
      selectedPlan: "option_b",
      proposalUrl: "https://painel.exemplo.com/proposta/token12345678",
    });

    expect(copy).toContain("Dra. Camila Mendes");
    expect(copy).toContain("Clínica Mendes Odonto");
    expect(copy).toContain("1.500,00");
    expect(copy).toContain("1.350,00");
    expect(copy).toContain("https://painel.exemplo.com/proposta/token12345678");
    expect(copy).toContain("assinador.iti.br");
  });

  it("enforces multi-tenant isolation for proposal_template:<clientId> and /api/proposals + sanitizes public view", async () => {
    // 1. Unauthenticated request blocked
    mockRequireClientId.mockResolvedValueOnce({
      ok: false,
      response: NextResponse.json({ error: "Não autenticado" }, { status: 401 }),
    });
    const unauthRes = await getTemplateRoute(new NextRequest("http://localhost/api/proposals/template"));
    expect(unauthRes.status).toBe(401);

    // 2. Tenant A (com feature proposals habilitada) saves custom template in app_settings under proposal_template:tenant-a
    mockRequireClientId.mockResolvedValue({
      ok: true,
      clientId: "tenant-a",
      isAdmin: false,
      impersonating: false,
      claims: { features: { proposals: true, prospeccao_sites: true } },
    });

    const putRes = await putTemplateRoute(
      new NextRequest("http://localhost/api/proposals/template", {
        method: "PUT",
        body: JSON.stringify({
          template: {
            studioName: "Studio Tenant A",
            siteBasePrice: 1800,
            paymentLinkUrl: "javascript:alert(1)",
          },
        }),
      }),
    );
    expect(putRes.status).toBe(200);
    expect(appSettingsStore.has(proposalTemplateKey("tenant-a"))).toBe(true);
    expect(appSettingsStore.has(proposalTemplateKey("tenant-b"))).toBe(false);

    const putBody = (await putRes.json()) as { template: { studioName: string; paymentLinkUrl: string } };
    expect(putBody.template.studioName).toBe("Studio Tenant A");
    expect(putBody.template.paymentLinkUrl).toBe(""); // blocks javascript: URI

    // 3. Tenant A creates a proposal
    const postRes = await postProposalsRoute(
      new NextRequest("http://localhost/api/proposals", {
        method: "POST",
        body: JSON.stringify({
          leadId: "42",
          remoteJid: "5511999998888@s.whatsapp.net",
          selectedPlan: "option_a",
          paymentMode: "split_50_50",
          clientInfo: {
            companyName: "Padaria Central",
            contactName: "Carlos",
          },
        }),
      }),
    );
    expect(postRes.status).toBe(200);
    const created = (await postRes.json()) as {
      proposal: { token: string; clientId: string; pricing: { oneTimeTotal: number } };
      publicUrl: string;
    };
    expect(created.proposal.clientId).toBe("tenant-a");
    expect(created.proposal.pricing.oneTimeTotal).toBe(1800);
    expect(created.publicUrl).toBe(`/proposta/${created.proposal.token}`);

    // 4. Tenant B (com feature proposals) cannot read or patch Tenant A's proposal
    mockRequireClientId.mockResolvedValue({
      ok: true,
      clientId: "tenant-b",
      isAdmin: false,
      impersonating: false,
      claims: { features: { proposals: true, prospeccao_sites: true } },
    });

    const crossGet = await getProposalsRoute(
      new NextRequest(`http://localhost/api/proposals?token=${created.proposal.token}`),
    );
    expect(crossGet.status).toBe(404);

    const crossPatch = await patchProposalsRoute(
      new NextRequest("http://localhost/api/proposals", {
        method: "PATCH",
        body: JSON.stringify({
          token: created.proposal.token,
          selectedPlan: "option_b",
        }),
      }),
    );
    expect(crossPatch.status).toBe(404);

    // 5. Public view masks internal tenant/lead identifiers
    const doc = buildProposalDocument({
      token: created.proposal.token,
      clientId: "tenant-a",
      leadId: "42",
      remoteJid: "5511999998888@s.whatsapp.net",
      clientInfo: {
        contactName: "Carlos",
        companyName: "Padaria Central",
        document: "11.222.333/0001-44",
        phone: "11999998888",
        email: "carlos@padaria.com",
        address: "Rua A, 10",
        niche: "Alimentação",
      },
      template: createDefaultProposalTemplate(),
    });
    const publicView = toPublicProposalView(doc) as unknown as Record<string, unknown>;
    expect(publicView.clientId).toBeUndefined();
    expect(publicView.leadId).toBeUndefined();
    expect(publicView.remoteJid).toBeUndefined();
    expect((publicView.clientInfo as Record<string, unknown>).companyName).toBe("Padaria Central");
  });

  it("allows public /proposta/[token] in proxy.ts while keeping /leads and /api/proposals protected", async () => {
    const publicProposalRes = await proxy(new NextRequest("http://localhost/proposta/AbCdEf123456"));
    expect(publicProposalRes.status).toBe(200);
    expect(publicProposalRes.headers.get("x-middleware-next")).toBe("1");

    const privateApiRes = await proxy(new NextRequest("http://localhost/api/proposals"));
    expect(privateApiRes.status).toBe(401);

    const privatePageRes = await proxy(new NextRequest("http://localhost/leads"));
    expect(privatePageRes.status).toBe(307);
    expect(privatePageRes.headers.get("location")).toContain("/login");
  });

  it("persists and filters CRM cross-sell servicos_interesse tags and referral attribution in business_details", async () => {
    expect(normalizeServiceInterestTags(["Site", "trafego_pago", "Instagram / Social", "invalido"])).toEqual([
      "site",
      "trafego_pago",
      "instagram_social",
    ]);
    expect(normalizeLeadReferral({ indicatedByName: "João da Padaria" })).toMatchObject({
      indicatedByName: "João da Padaria",
      creditPercent: 20,
      discountPercent: 10,
    });

    leadsStore.set("tenant-a:101", {
      id: "101",
      client_id: "tenant-a",
      nome_negocio: "Barbearia Corte Fino",
      telefone: "11977776666",
      observacoes: null,
      next_follow_up: null,
      valor_proposta: null,
      business_details: {},
    });
    leadsStore.set("tenant-a:102", {
      id: "102",
      client_id: "tenant-a",
      nome_negocio: "Clínica Vet Vida",
      telefone: "11955554444",
      observacoes: null,
      next_follow_up: null,
      valor_proposta: null,
      business_details: { servicos_interesse: ["site"] },
    });

    mockRequireClientId.mockResolvedValue({
      ok: true,
      clientId: "tenant-a",
      isAdmin: false,
      impersonating: false,
      claims: {},
    });

    const patchRes = await patchLeadCrmRoute(
      new NextRequest("http://localhost/api/leads/101/crm", {
        method: "PATCH",
        body: JSON.stringify({
          servicos_interesse: ["site", "trafego_pago", "manutencao_mensal"],
          indicacao: { indicatedByName: "Clínica Vet Vida", creditPercent: 20, discountPercent: 10 },
        }),
      }),
      { params: Promise.resolve({ id: "101" }) },
    );

    expect(patchRes.status).toBe(200);
    const patchBody = (await patchRes.json()) as {
      servicos_interesse: string[];
      indicacao: { indicatedByName: string; creditPercent: number } | null;
    };
    expect(patchBody.servicos_interesse).toEqual(["site", "trafego_pago", "manutencao_mensal"]);
    expect(patchBody.indicacao?.indicatedByName).toBe("Clínica Vet Vida");
    expect(patchBody.indicacao?.creditPercent).toBe(20);

    // GET /api/leads/[id]/crm returns hydrated tags & referral
    const crmGetRes = await getLeadCrmRoute(new NextRequest("http://localhost/api/leads/101/crm"), {
      params: Promise.resolve({ id: "101" }),
    });
    expect(crmGetRes.status).toBe(200);
    const crmGetBody = (await crmGetRes.json()) as {
      servicos_interesse: string[];
      indicacao: { indicatedByName: string } | null;
    };
    expect(crmGetBody.servicos_interesse).toEqual(["site", "trafego_pago", "manutencao_mensal"]);
    expect(crmGetBody.indicacao?.indicatedByName).toBe("Clínica Vet Vida");

    // GET /api/leads?service=trafego_pago filters strictly to lead 101
    const listRes = await getLeadsRoute(
      new NextRequest("http://localhost/api/leads?view=kanban&service=trafego_pago"),
    );
    expect(listRes.status).toBe(200);
    const listBody = (await listRes.json()) as {
      leads: Array<{ id: string; servicos_interesse: string[]; indicacao: { indicatedByName: string } | null }>;
    };
    expect(listBody.leads).toHaveLength(1);
    expect(listBody.leads[0].id).toBe("101");
    expect(listBody.leads[0].servicos_interesse).toContain("trafego_pago");
    expect(listBody.leads[0].indicacao?.indicatedByName).toBe("Clínica Vet Vida");
  });

  it("uses BRAND.name as default studio name and neutral zero-price defaults for generic SaaS tenants + redacts expired PII", () => {
    const template = createDefaultProposalTemplate();
    expect(template.studioName).toBe(BRAND.name);

    const genericTemplate = createDefaultProposalTemplate({ isGenericTenant: true });
    expect(genericTemplate.studioName).toBe(BRAND.name);
    expect(genericTemplate.siteBasePrice).toBe(0);
    expect(genericTemplate.maintenanceMonthlyPrice).toBe(0);
    expect(genericTemplate.addons).toEqual([]);

    const pricing = calculateProposalPricing({ template, selectedPlan: "option_a" });
    const contract = renderGovBrContract({
      template,
      clientInfo: {
        contactName: "João",
        companyName: "Empresa Teste",
        document: "",
        phone: "",
        email: "",
        address: "",
        niche: "",
      },
      pricing,
      selectedPlan: "option_a",
      paymentMode: "split_50_50",
    });

    expect(contract).toContain(`CONTRATADA: ${BRAND.name},`);
    expect(contract).toContain(`(${BRAND.name})`);
    expect(contract).not.toMatch(/Salom[aã]o\s*Web/i);

    const expiredDoc = buildProposalDocument({
      token: "exp-12345678",
      clientId: "tenant-1",
      baseUrl: "https://app.example.com",
      template: {
        ...template,
        pixKey: "12345678900",
        studioDocument: "12.345.678/0001-90",
        studioWhatsapp: "5511999998888",
        paymentLinkUrl: "https://pay.example.com/123",
        validityDays: 1,
      },
      clientInfo: {
        contactName: "Maria",
        companyName: "Loja Maria",
        document: "111.222.333-44",
        phone: "11988887777",
        email: "maria@example.com",
        address: "Rua A",
        niche: "Varejo",
      },
    });
    expiredDoc.expiresAt = new Date(Date.now() - 86_400_000).toISOString();
    const expiredView = toPublicProposalView(expiredDoc);
    expect(expiredView.expired).toBe(true);
    expect(expiredView.studio.pixKey).toBe("");
    expect(expiredView.studio.studioDocument).toBe("");
    expect(expiredView.studio.studioWhatsapp).toBe("");
    expect(expiredView.studio.paymentLinkUrl).toBe("");
    expect(expiredView.contractText).toBe("");
    expect(expiredView.clientInfo.contactName).toBe("");
  });
});
