// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import {
  DEFAULT_SAAS_CLIENT_FEATURES,
  isAdminOnlyFeature,
  isFeatureEnabledForSession,
} from "@/lib/saas-policy";
import { isSiteSellerTenant, requireFeatureAccess } from "@/lib/saas-limits";
import {
  FELIPE_CONSULTIVE_FOLLOWUP_STRATEGY,
  GENERIC_NEUTRAL_FOLLOWUP_STRATEGY,
  normalizeIntelligentFollowupStrategy,
} from "@/lib/intelligent-followup";
import {
  resolveEffectiveAiDossierMode,
  validateAndNormalizeCrmProfilePatch,
} from "@/lib/crm-lead-profile";
import {
  createDefaultProposalTemplate,
  normalizeProposalTemplate,
} from "@/lib/proposals-shared";

const ACADEMIA_CLIENT_ID = "aaaa1111-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const SARAH_ADMIN_ID = "bbbb2222-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

const academiaClaims = {
  sessionId: "sess-academia-1",
  clientId: ACADEMIA_CLIENT_ID,
  email: "contato@academiafit.com.br",
  isAdmin: false,
  impersonating: false,
  features: { ...DEFAULT_SAAS_CLIENT_FEATURES },
};

const mocks = vi.hoisted(() => ({
  requireClientId: vi.fn(),
  from: vi.fn(),
}));

const appSettingsStore = new Map<string, string>();
let crmLeadsStore: Array<Record<string, unknown>> = [];

function makeDbChain(table: string) {
  let op: "select" | "insert" | "update" | "upsert" | "delete" = "select";
  let payload: unknown;
  const filters: Array<[string, unknown]> = [];

  const commit = (): { data: unknown; error: unknown } => {
    if (table === "app_settings") {
      const keyFilter = filters.find(([col]) => col === "key")?.[1];
      if (op === "select" && typeof keyFilter === "string") {
        const val = appSettingsStore.get(keyFilter);
        return { data: val !== undefined ? { key: keyFilter, value: val } : null, error: null };
      }
      if (op === "upsert" && payload && typeof payload === "object") {
        const rec = payload as { key?: string; value?: string };
        if (rec.key && typeof rec.value === "string") {
          appSettingsStore.set(rec.key, rec.value);
        }
        return { data: payload, error: null };
      }
    }

    if (table === "leads_extraidos") {
      if (op === "select") {
        return { data: crmLeadsStore[0] ?? null, error: null };
      }
      if (op === "update" && payload && typeof payload === "object") {
        return { data: { ...(crmLeadsStore[0] ?? {}), ...(payload as Record<string, unknown>) }, error: null };
      }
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
    in: () => chain,
    order: () => chain,
    limit: () => chain,
    single: async () => commit(),
    maybeSingle: async () => commit(),
    then: (resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) =>
      Promise.resolve(commit()).then(resolve, reject),
  };
  return chain;
}

vi.mock("@/lib/supabase_admin", () => ({
  supabaseAdmin: {
    from: (table: string) => {
      mocks.from(table);
      return makeDbChain(table);
    },
  },
}));

vi.mock("@/lib/tenant", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/tenant")>();
  return {
    ...actual,
    requireClientId: mocks.requireClientId,
  };
});

describe("Isolamento multi-tenant Academia vs Sarah (Wave 1/2)", () => {
  beforeEach(() => {
    appSettingsStore.clear();
    crmLeadsStore = [
      {
        id: 501,
        client_id: ACADEMIA_CLIENT_ID,
        nome_negocio: "Lead Aluno",
        business_details: {},
        observacoes: null,
        next_follow_up: null,
      },
    ];
    mocks.requireClientId.mockResolvedValue({
      ok: true,
      clientId: ACADEMIA_CLIENT_ID,
      isAdmin: false,
      impersonating: false,
      claims: academiaClaims,
    });
  });

  it("bloqueia features admin-only e módulos de site/propostas para Academia (isAdmin=false)", () => {
    expect(isAdminOnlyFeature("sarah_sites_closer")).toBe(true);
    expect(isAdminOnlyFeature("prospeccao_sites")).toBe(true);
    expect(isAdminOnlyFeature("sites")).toBe(true);

    const academiaSession = {
      isAdmin: false,
      impersonating: false,
      features: { ...DEFAULT_SAAS_CLIENT_FEATURES },
    };
    expect(isFeatureEnabledForSession("sarah_sites_closer", academiaSession)).toBe(false);
    expect(isFeatureEnabledForSession("prospeccao_sites", academiaSession)).toBe(false);
    expect(isFeatureEnabledForSession("proposals", academiaSession)).toBe(false);
    expect(isFeatureEnabledForSession("b2b_enrichment", academiaSession)).toBe(false);

    // Mesmo se flags admin-only forem injetadas manualmente no objeto features, não-admin continua bloqueado
    const escalatedSession = {
      isAdmin: false,
      impersonating: false,
      features: {
        ...DEFAULT_SAAS_CLIENT_FEATURES,
        sarah_sites_closer: true,
        prospeccao_sites: true,
        sites: true,
      },
    };
    expect(isFeatureEnabledForSession("sarah_sites_closer", escalatedSession)).toBe(false);
    expect(isFeatureEnabledForSession("prospeccao_sites", escalatedSession)).toBe(false);
    expect(isFeatureEnabledForSession("sites", escalatedSession)).toBe(false);

    // Admin impersonando cliente também perde acesso admin-only
    expect(
      isFeatureEnabledForSession("sarah_sites_closer", {
        isAdmin: true,
        impersonating: true,
        features: { ...DEFAULT_SAAS_CLIENT_FEATURES },
      }),
    ).toBe(false);

    expect(isSiteSellerTenant(escalatedSession, { autonomous_closer_mode: "sites_method" })).toBe(false);
    expect(
      isSiteSellerTenant(
        { isAdmin: true, impersonating: false, features: {} },
        { autonomous_closer_mode: "sites_method" },
      ),
    ).toBe(true);

    const deniedResp = requireFeatureAccess(
      { ok: true, clientId: ACADEMIA_CLIENT_ID, isAdmin: false, impersonating: false, claims: academiaClaims },
      "prospeccao_sites",
    );
    expect(deniedResp?.status).toBe(403);
  });

  it("retorna 403 no Kit Site (/api/leads/[id]/maps-kit) para Academia", async () => {
    const { GET } = await import("@/app/api/leads/[id]/maps-kit/route");
    const req = new NextRequest("http://localhost/api/leads/501/maps-kit");
    const res = await GET(req, { params: Promise.resolve({ id: "501" }) });
    expect(res.status).toBe(403);
  });

  it("retorna 403 no Enrich (/api/leads/[id]/enrich) para Academia", async () => {
    const { POST } = await import("@/app/api/leads/[id]/enrich/route");
    const req = new NextRequest("http://localhost/api/leads/501/enrich", { method: "POST" });
    const res = await POST(req, { params: Promise.resolve({ id: "501" }) });
    expect(res.status).toBe(403);
  });

  it("retorna 403 nas rotas de Propostas (/api/proposals e /api/proposals/template) para Academia", async () => {
    const proposalsRoute = await import("@/app/api/proposals/route");
    const templateRoute = await import("@/app/api/proposals/template/route");

    const getRes = await proposalsRoute.GET(new NextRequest("http://localhost/api/proposals"));
    expect(getRes.status).toBe(403);

    const postRes = await proposalsRoute.POST(
      new NextRequest("http://localhost/api/proposals", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ clientInfo: { companyName: "Academia Fit" } }),
      }),
    );
    expect(postRes.status).toBe(403);

    const patchRes = await proposalsRoute.PATCH(
      new NextRequest("http://localhost/api/proposals", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token: "abc12345", status: "sent" }),
      }),
    );
    expect(patchRes.status).toBe(403);

    const tplGetRes = await templateRoute.GET(new NextRequest("http://localhost/api/proposals/template"));
    expect(tplGetRes.status).toBe(403);

    const tplPutRes = await templateRoute.PUT(
      new NextRequest("http://localhost/api/proposals/template", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ siteBasePrice: 1200 }),
      }),
    );
    expect(tplPutRes.status).toBe(403);

    // Template genérico de tenant comum nunca herda copy de venda de sites da Sarah
    const genericTpl = createDefaultProposalTemplate({ isGenericTenant: true });
    expect(genericTpl.siteBasePrice).toBe(0);
    expect(genericTpl.optionATitle).not.toMatch(/Site Sob Medida/i);
    const normalizedGeneric = normalizeProposalTemplate({}, { isGenericTenant: true });
    expect(normalizedGeneric.optionATitle).toBe(genericTpl.optionATitle);
  });

  it("bloqueia escalation de aiDossierMode para strategic/full tanto no CRM PATCH quanto na resolução de agente", async () => {
    const { PATCH } = await import("@/app/api/leads/[id]/crm/route");

    for (const escalatedMode of ["strategic", "full"] as const) {
      const req = new NextRequest("http://localhost/api/leads/501/crm", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          crm_profile: { ai_dossier_mode: escalatedMode },
        }),
      });
      const res = await PATCH(req, { params: Promise.resolve({ id: "501" }) });
      expect(res.status).toBe(403);
    }

    const validated = validateAndNormalizeCrmProfilePatch({ ai_dossier_mode: "strategic" });
    expect(validated.ok).toBe(true);

    // Mesmo se business_details tiver aiDossierMode = 'full', resolveEffectiveAiDossierMode força 'off' para Academia
    const modeForAcademia = resolveEffectiveAiDossierMode(
      { business_details: { crm_overrides: { aiDossierMode: "full" } } },
      { sdr_enrichment_dossier_enabled: true, sdr_enrichment_dossier_mode: "full" },
      { isAdmin: false, impersonating: false, features: { ...DEFAULT_SAAS_CLIENT_FEATURES } },
    );
    expect(modeForAcademia).toBe("off");

    // Para Sarah (admin real), resolve para 'full'
    const modeForSarah = resolveEffectiveAiDossierMode(
      { business_details: { crm_overrides: { aiDossierMode: "full" } } },
      { sdr_enrichment_dossier_enabled: true, sdr_enrichment_dossier_mode: "full" },
      { isAdmin: true, impersonating: false, features: { sarah_sites_closer: true } },
    );
    expect(modeForSarah).toBe("full");
    expect(SARAH_ADMIN_ID).not.toBe(ACADEMIA_CLIENT_ID);
  });

  it("força fallback neutro GENERIC_NEUTRAL_FOLLOWUP_STRATEGY em normalizeIntelligentFollowupStrategy para Academia", () => {
    const normalizedAcademia = normalizeIntelligentFollowupStrategy(
      {
        enabled: true,
        preset: "felipe_consultive",
      },
      { isGenericTenant: true },
    );

    expect(normalizedAcademia.preset).toBe("generic_neutral");
    expect(normalizedAcademia.templates.cold).toEqual(GENERIC_NEUTRAL_FOLLOWUP_STRATEGY.templates.cold);
    expect(normalizedAcademia.templates.post_preview_not_opened).toEqual(
      GENERIC_NEUTRAL_FOLLOWUP_STRATEGY.templates.post_preview_not_opened,
    );
    expect(normalizedAcademia.tone_instructions).toBe(GENERIC_NEUTRAL_FOLLOWUP_STRATEGY.tone_instructions);
    expect(normalizedAcademia.templates.cold.join(" ")).not.toMatch(/site|prévia/i);

    // Contraste: tenant Sarah (isGenericTenant: false) mantém preset consultivo
    const normalizedSarah = normalizeIntelligentFollowupStrategy(
      {
        enabled: true,
        preset: "felipe_consultive",
      },
      { isGenericTenant: false },
    );
    expect(normalizedSarah.preset).toBe("felipe_consultive");
    expect(normalizedSarah.templates.cold).toEqual(FELIPE_CONSULTIVE_FOLLOWUP_STRATEGY.templates.cold);
  });

  it("mantém referral como opt-in estrito (enabled: false por padrão) e não dispara sem opt-in explícito", async () => {
    const {
      DEFAULT_REFERRAL_CONFIG,
      getReferralConfig,
      runPostClosureReferralTick,
    } = await import("@/lib/referral-engine");

    expect(DEFAULT_REFERRAL_CONFIG.enabled).toBe(false);

    const cfg = await getReferralConfig(ACADEMIA_CLIENT_ID);
    expect(cfg.enabled).toBe(false);

    const tickRes = await runPostClosureReferralTick({
      clientId: ACADEMIA_CLIENT_ID,
      now: new Date("2026-12-03T15:00:00.000Z"),
    });
    expect(tickRes.evaluated).toBe(0);
    expect(tickRes.sent).toBe(0);
  });
});
