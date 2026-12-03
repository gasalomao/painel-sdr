/* @vitest-environment jsdom */
import { createElement } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";

interface MockLeadRow {
  id: number;
  client_id: string;
  remoteJid: string;
  nome_negocio: string;
  ramo_negocio?: string | null;
  instagram?: string | null;
  avaliacao?: number | null;
  reviews?: number | null;
  endereco?: string | null;
  business_details?: Record<string, unknown> | null;
}

interface MockTargetRow {
  id: string;
  campaign_id: string;
  client_id: string;
  remote_jid: string;
  nome_negocio?: string | null;
  ramo_negocio?: string | null;
  status: string;
  sent_at?: string | null;
  error_message?: string | null;
}

const dbState = vi.hoisted(() => ({
  selectCalls: [] as Array<{ table: string; columns: string }>,
  leads: [] as MockLeadRow[],
  targets: [] as MockTargetRow[],
  appSettings: [] as Array<{ key: string; value: string }>,
  enqueuedIgLeads: [] as Array<Record<string, unknown>>,
}));

function makeSupabaseMock() {
  return {
    from(table: string) {
      const filters: Array<(row: Record<string, unknown>) => boolean> = [];
      let updatePayload: Record<string, unknown> | null = null;
      let isSingle = false;

      const chain = {
        select(columns: string) {
          dbState.selectCalls.push({ table, columns });
          return chain;
        },
        update(payload: Record<string, unknown>) {
          updatePayload = payload;
          return chain;
        },
        eq(col: string, val: unknown) {
          filters.push((row) => row[col] === val);
          return chain;
        },
        in(col: string, vals: unknown[]) {
          filters.push((row) => vals.includes(row[col]));
          return chain;
        },
        limit() {
          return chain;
        },
        maybeSingle() {
          isSingle = true;
          return chain;
        },
        then(resolve: (res: { data: unknown; error: null }) => void) {
          let source: Array<Record<string, unknown>> = [];
          if (table === "leads_extraidos") {
            source = dbState.leads as unknown as Array<Record<string, unknown>>;
          } else if (table === "campaign_targets") {
            source = dbState.targets as unknown as Array<Record<string, unknown>>;
          } else if (table === "app_settings") {
            source = dbState.appSettings as unknown as Array<Record<string, unknown>>;
          }
          const matched = source.filter((row) => filters.every((fn) => fn(row)));
          if (updatePayload) {
            for (const row of matched) Object.assign(row, updatePayload);
          }
          resolve({
            data: isSingle ? (matched[0] ?? null) : matched,
            error: null,
          });
        },
      };
      return chain;
    },
  };
}

vi.mock("@/lib/supabase_admin", () => ({
  supabaseAdmin: makeSupabaseMock(),
}));

vi.mock("@/lib/instagram-outreach", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/instagram-outreach")>();
  return {
    ...actual,
    enqueueInstagramDmLeads: vi.fn(async (clientId: string, leads: Array<Record<string, unknown>>) => {
      dbState.enqueuedIgLeads.push(...leads.map((item) => ({ ...item, clientId })));
      return { inserted: leads, skipped: 0 };
    }),
  };
});

vi.mock("next/navigation", () => ({
  useRouter: () => ({ replace: vi.fn(), push: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));

vi.mock("@/components/layout/header", () => ({ Header: () => null }));
vi.mock("@/lib/use-session", () => ({
  useClientSession: () => ({
    clientId: "tenant-wave2",
    session: { clientId: "tenant-wave2", isAdmin: false, impersonating: false },
  }),
}));
vi.mock("@/components/instagram/instagram-connection-tab", () => ({
  InstagramConnectionTab: () => null,
}));

import {
  buildTenantNichePlaybookEntry,
  computeMapsDiscrepancy,
  computeMapsSearchRank,
  computeSerpSaturationScore,
  inferPaymentCapacityTier,
  mergeTenantNichePlaybook,
} from "../scraper-lead-enrichment";
import {
  FELIPE_IG_PERMISSION_STYLE,
  extractLeadInitialHook,
  generateFelipeIgPermissionCopy,
  processInstagramOutreachForCampaign,
  renderTemplateWithInitialHook,
  resolveInstagramOutreachCopyForLead,
  validateFelipeIgPermissionCopy,
} from "../campaign-worker";
import WhatsAppPage from "@/app/whatsapp/page";

describe("Wave 2 — Captação R$ 0: Maps Discrepancy, Capacidade de Pagamento e SERP Saturation", () => {
  it("normaliza mapsSearchRank (1-indexed) e detecta discrepância alta para nota >= 4.5 + >= 40 reviews sem site", () => {
    expect(computeMapsSearchRank(0, { zeroIndexed: true })).toBe(1);
    expect(computeMapsSearchRank(13)).toBe(13);
    expect(computeMapsSearchRank(undefined)).toBeUndefined();

    const discrepancy = computeMapsDiscrepancy({
      averageRating: "4.8",
      reviewCount: "92",
      mapsSearchRank: 14,
      siteAudit: {
        status: "no_site",
        diagnosticoComercial: "sem site cadastrado no Google Maps",
      },
      companyName: "Clínica Sorriso Real",
    });

    expect(discrepancy.score).toBeGreaterThanOrEqual(75);
    expect(discrepancy.reasons.some((r) => r.includes("4.8") && r.includes("92"))).toBe(true);
    expect(discrepancy.reasons.some((r) => r.includes("#14"))).toBe(true);
    expect(discrepancy.hookText).toContain("4.8");
    expect(discrepancy.hookText).toContain("92");
    expect(discrepancy.hookText).toContain("#14");
  });

  it("detecta discrepância em site com SSL quebrado, sem viewport mobile ou sem CTA claro", () => {
    const brokenSslMobile = computeMapsDiscrepancy({
      averageRating: 4.6,
      reviewCount: 45,
      mapsSearchRank: 3,
      siteAudit: {
        status: "weak_site",
        issueCode: "no_https",
        hasSsl: false,
        hasMobileViewport: false,
        hasClearCta: false,
        diagnosticoComercial: "abrindo sem cadeado HTTPS",
      },
    });

    expect(brokenSslMobile.score).toBeGreaterThanOrEqual(70);
    expect(brokenSslMobile.reasons.some((r) => /HTTPS|SSL/i.test(r))).toBe(true);
    expect(brokenSslMobile.reasons.some((r) => /mobile/i.test(r))).toBe(true);
    expect(brokenSslMobile.reasons.some((r) => /CTA|WhatsApp/i.test(r))).toBe(true);
    expect(brokenSslMobile.hookText.length).toBeGreaterThan(20);
  });

  it("detecta posição enterrada (> 10) no Maps apesar de ótima reputação mesmo com site ativo", () => {
    const buried = computeMapsDiscrepancy({
      averageRating: 4.9,
      reviewCount: 64,
      mapsSearchRank: 16,
      siteAudit: {
        status: "active_site",
        hasSsl: true,
        hasMobileViewport: true,
        hasClearCta: true,
        siteQualityScore: 84,
        diagnosticoComercial: "site ativo e estruturado",
      },
    });

    expect(buried.score).toBeGreaterThanOrEqual(25);
    expect(buried.reasons.some((r) => r.includes("#16"))).toBe(true);
    expect(buried.hookText).toContain("#16");
  });

  it("infere paymentCapacityTier determinístico (high / medium / low) a custo R$ 0", () => {
    const highLead = inferPaymentCapacityTier({
      categories: "Clínica Odontológica e Implantes",
      reviewCount: 185,
      fullAddress: "Av. Paulista, 1500 - Jardins, São Paulo - SP",
      hasPaidTrafficTag: true,
      managementTools: ["Clinicorp"],
      claimed: true,
      hasOwnSite: true,
    });
    expect(highLead).toBe("high");
    expect(
      inferPaymentCapacityTier({
        categories: "Clínica Odontológica e Implantes",
        reviewCount: 185,
        fullAddress: "Av. Paulista, 1500 - Jardins, São Paulo - SP",
        hasPaidTrafficTag: true,
        managementTools: ["Clinicorp"],
        claimed: true,
        hasOwnSite: true,
      }),
    ).toBe(highLead);

    const mediumLead = inferPaymentCapacityTier({
      categories: "Barbearia",
      reviewCount: 42,
      fullAddress: "Rua das Flores, 210 - Centro, Londrina - PR",
      claimed: true,
    });
    expect(mediumLead).toBe("medium");

    const lowLead = inferPaymentCapacityTier({
      categories: "Chaveiro",
      reviewCount: 2,
      fullAddress: "Rua B, 12",
      isMei: true,
      hasOwnSite: false,
    });
    expect(lowLead).toBe("low");
  });

  it("calcula serpSaturationScore (0..100) e gera tenant_niche_playbook por nicho/cidade", () => {
    const blueOcean = computeSerpSaturationScore({
      niche: "Academia",
      city: "Sorocaba",
      leads: [
        { siteHealth: "no_site", reviewCount: 25, hasPaidTrafficTag: false },
        { siteHealth: "weak_site", siteQualityScore: 30, reviewCount: 18, hasPaidTrafficTag: false },
        { siteHealth: "no_site", reviewCount: 12, hasPaidTrafficTag: false },
        { siteHealth: "broken_site", siteQualityScore: 5, reviewCount: 44, hasPaidTrafficTag: false },
      ],
    });

    expect(blueOcean.serpSaturationScore).toBeGreaterThanOrEqual(0);
    expect(blueOcean.serpSaturationScore).toBeLessThanOrEqual(30);
    expect(blueOcean.opportunityLevel).toBe("high");
    expect(blueOcean.withoutOwnSitePct).toBe(50);
    expect(blueOcean.weakOrBrokenSitePct).toBe(50);

    const saturated = computeSerpSaturationScore({
      niche: "Implantes Dentários",
      city: "São Paulo",
      leads: Array.from({ length: 40 }, () => ({
        siteHealth: "active_site" as const,
        siteQualityScore: 88,
        hasPaidTrafficTag: true,
        reviewCount: 190,
        averageRating: 4.8,
      })),
    });

    expect(saturated.serpSaturationScore).toBe(100);
    expect(saturated.opportunityLevel).toBe("low");
    expect(saturated.paidAdsPct).toBe(100);

    const entry = buildTenantNichePlaybookEntry(blueOcean);
    const merged = mergeTenantNichePlaybook(null, entry);
    expect(merged[entry.key]?.niche).toBe("Academia");
    expect(merged[entry.key]?.city).toBe("Sorocaba");
  });
});

describe("Wave 2 — {{gancho_inicial}} & felipe_ig_permission no campaign-worker", () => {
  beforeEach(() => {
    dbState.selectCalls.length = 0;
    dbState.leads.length = 0;
    dbState.targets.length = 0;
    dbState.appSettings.length = 0;
    dbState.enqueuedIgLeads.length = 0;
    vi.clearAllMocks();
  });

  it("popula {{gancho_inicial}} com gancho real de business_details e faz fallback limpo quando ausente", () => {
    const leadWithHook = {
      nome_negocio: "Academia Força",
      business_details: {
        outreach_hook: "Vi que vocês têm nota 4.9 com 110 avaliações no Google sem site próprio",
      },
    };
    const renderedWithHook = renderTemplateWithInitialHook(
      "Olá {{nome_empresa}}! {{gancho_inicial}}. Podemos conversar?",
      leadWithHook,
      { nome_negocio: "Academia Força" },
    );
    expect(renderedWithHook).toBe(
      "Olá Academia Força! Vi que vocês têm nota 4.9 com 110 avaliações no Google sem site próprio. Podemos conversar?",
    );

    const leadWithoutHook = {
      nome_negocio: "Loja Local",
      business_details: null,
    };
    expect(extractLeadInitialHook(leadWithoutHook)).toBe("");
    const renderedFallback = renderTemplateWithInitialHook(
      "Olá {{nome_empresa}}! {{gancho_inicial}} Tudo bem por aí?",
      leadWithoutHook,
      { nome_negocio: "Loja Local" },
    );
    expect(renderedFallback).toBe("Olá Loja Local! Tudo bem por aí?");
    expect(renderedFallback).not.toContain("{{");
    expect(renderedFallback).not.toContain("  ");
  });

  it("enforça restrições do estilo felipe_ig_permission (<=2 linhas curtas, sem URL/domínio, sem preço)", () => {
    const generated = generateFelipeIgPermissionCopy({
      companyName: "Studio Pilates Vida",
      hookText: "Vi vocês com nota 4.8 no Google sem site próprio",
      variantSeed: 0,
    });
    const validation = validateFelipeIgPermissionCopy(generated);
    expect(validation.ok).toBe(true);
    expect(validation.lineCount).toBeLessThanOrEqual(2);
    expect(generated).not.toMatch(/https?:\/\/|www\.|\.com|r\$|pre[çc]o|valor/i);

    const tooManyLines = validateFelipeIgPermissionCopy("Linha 1\nLinha 2\nPosso mandar?");
    expect(tooManyLines.ok).toBe(false);

    const withUrl = validateFelipeIgPermissionCopy(
      "Oi pessoal! Veja https://meusite.com.br\nPosso te mandar mais?",
    );
    expect(withUrl.ok).toBe(false);

    const withDomain = validateFelipeIgPermissionCopy(
      "Oi pessoal! Olha nosso portfolio.com.br\nPosso mandar?",
    );
    expect(withDomain.ok).toBe(false);

    const withPrice = validateFelipeIgPermissionCopy(
      "Oi pessoal! Fazemos sites por R$ 997.\nPosso te enviar?",
    );
    expect(withPrice.ok).toBe(false);

    const withPriceWord = validateFelipeIgPermissionCopy(
      "Oi pessoal! Tenho um orçamento especial.\nPosso enviar?",
    );
    expect(withPriceWord.ok).toBe(false);

    const resolvedSafe = resolveInstagramOutreachCopyForLead({
      style: FELIPE_IG_PERMISSION_STYLE,
      templateRaw: "Veja meu site https://agencia.com.br por R$ 1500\nPosso enviar?",
      lead: { nome_negocio: "Clínica Alpha", business_details: { outreach_hook: "Nota 4.7 sem site" } },
      companyName: "Clínica Alpha",
    });
    expect(validateFelipeIgPermissionCopy(resolvedSafe.text).ok).toBe(true);
    expect(resolvedSafe.text.split("\n").length).toBeLessThanOrEqual(2);
  });

  it("processInstagramOutreachForCampaign seleciona business_details e aplica {{gancho_inicial}} + felipe_ig_permission", async () => {
    dbState.targets.push({
      id: "t-1",
      campaign_id: "camp-ig-1",
      client_id: "tenant-1",
      remote_jid: "ig-pending:clinicaalfa",
      nome_negocio: "Clínica Alfa",
      ramo_negocio: "Odontologia",
      status: "pending",
    });
    dbState.leads.push({
      id: 101,
      client_id: "tenant-1",
      remoteJid: "ig-pending:clinicaalfa",
      nome_negocio: "Clínica Alfa",
      ramo_negocio: "Odontologia",
      instagram: "@clinicaalfa",
      avaliacao: 4.9,
      reviews: 84,
      business_details: {
        outreach_hook: "Vi que vocês têm nota 4.9 com 84 avaliações no Google sem site próprio",
      },
    });

    const outcome = await processInstagramOutreachForCampaign(
      "camp-ig-1",
      {
        id: "camp-ig-1",
        client_id: "tenant-1",
        instance_name: "",
        copy_style: FELIPE_IG_PERMISSION_STYLE,
        message_template: "{{gancho_inicial}}.\nPosso te mandar uma ideia rápida?",
      },
      "instagram",
    );

    expect(outcome.queuedCount).toBe(1);
    const leadsSelect = dbState.selectCalls.find((c) => c.table === "leads_extraidos");
    expect(leadsSelect?.columns).toContain("business_details");
    expect(dbState.enqueuedIgLeads).toHaveLength(1);
    const queuedCopy = String(dbState.enqueuedIgLeads[0]?.copyText || "");
    expect(queuedCopy).toContain("nota 4.9 com 84 avaliações");
    expect(validateFelipeIgPermissionCopy(queuedCopy).ok).toBe(true);
  });
});

describe("Wave 2 — Checklist de Canal Confiável em /whatsapp", () => {
  it("renderiza Checklist de Canal Confiável não-bloqueante em português com boas práticas", () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({
        ok: true,
        json: async () => ({ ok: true, instances: [], agents: [] }),
      })),
    );

    render(createElement(WhatsAppPage));

    expect(screen.getByText("Checklist de Canal Confiável")).toBeTruthy();
    expect(screen.getByText("WhatsApp Business ativo")).toBeTruthy();
    expect(screen.getByText("Foto profissional nítida")).toBeTruthy();
    expect(screen.getByText("Bio coerente com a empresa/nicho")).toBeTruthy();
    expect(screen.getByText("Visto por último e confirmação de leitura consistentes")).toBeTruthy();
    expect(screen.getAllByText(/não bloqueante/i).length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText(/0\/5 verificados/i)).toBeTruthy();

    const businessCheckbox = screen.getByLabelText(/WhatsApp Business ativo/i) as HTMLInputElement;
    expect(businessCheckbox.checked).toBe(false);
    fireEvent.click(businessCheckbox);
    expect(businessCheckbox.checked).toBe(true);
    expect(screen.getByText(/1\/5 verificados/i)).toBeTruthy();

    // Criar conexão segue habilitado (não bloqueante)
    const createBtn = screen.getByRole("button", { name: /Criar conexão/i }) as HTMLButtonElement;
    expect(createBtn.disabled).toBe(false);

    cleanup();
    vi.unstubAllGlobals();
  });
});
