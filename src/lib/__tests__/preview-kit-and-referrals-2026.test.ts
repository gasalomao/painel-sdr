import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const settingsStore = new Map<string, string>();
const leadsStore = new Map<string, Record<string, unknown>>();
const sendMessageMock = vi.fn();
const notifyOwnerPreviewOpenedMock = vi.fn();

type QueryResult = { data: unknown; error: null };

function createQueryBuilder(table: string) {
  const filters: Array<{ op: "eq" | "in"; col: string; val: unknown }> = [];
  let updatePayload: Record<string, unknown> | null = null;
  let upsertPayload: Record<string, unknown> | Array<Record<string, unknown>> | null = null;

  const exec = (): QueryResult => {
    if (table === "app_settings") {
      if (upsertPayload) {
        const items = Array.isArray(upsertPayload) ? upsertPayload : [upsertPayload];
        for (const item of items) {
          if (item.key) settingsStore.set(String(item.key), String(item.value ?? ""));
        }
        return { data: null, error: null };
      }
      const eqKey = filters.find((f) => f.op === "eq" && f.col === "key");
      if (eqKey) {
        const val = settingsStore.get(String(eqKey.val));
        return { data: val !== undefined ? { key: String(eqKey.val), value: val } : null, error: null };
      }
      const inKey = filters.find((f) => f.op === "in" && f.col === "key");
      if (inKey && Array.isArray(inKey.val)) {
        const rows = inKey.val
          .map((k) => {
            const val = settingsStore.get(String(k));
            return val !== undefined ? { key: String(k), value: val } : null;
          })
          .filter(Boolean);
        return { data: rows, error: null };
      }
      return { data: [], error: null };
    }

    if (table === "leads_extraidos") {
      const rows = Array.from(leadsStore.values()).filter((row) =>
        filters.every((f) => {
          if (f.op === "eq") return String(row[f.col] ?? "") === String(f.val ?? "");
          if (f.op === "in" && Array.isArray(f.val)) {
            return f.val.map(String).includes(String(row[f.col] ?? ""));
          }
          return true;
        })
      );

      if (updatePayload) {
        for (const row of rows) {
          Object.assign(row, updatePayload);
        }
        return { data: rows[0] ?? null, error: null };
      }
      return { data: rows, error: null };
    }

    return { data: [], error: null };
  };

  const builder = {
    select: () => builder,
    eq: (col: string, val: unknown) => {
      filters.push({ op: "eq", col, val });
      return builder;
    },
    in: (col: string, val: unknown) => {
      filters.push({ op: "in", col, val });
      return builder;
    },
    limit: () => builder,
    update: (payload: Record<string, unknown>) => {
      updatePayload = payload;
      return builder;
    },
    upsert: (payload: Record<string, unknown> | Array<Record<string, unknown>>) => {
      upsertPayload = payload;
      return Promise.resolve(exec());
    },
    maybeSingle: () => {
      const res = exec();
      if (Array.isArray(res.data)) {
        return Promise.resolve({ data: res.data[0] ?? null, error: null });
      }
      return Promise.resolve(res);
    },
    then: (resolve: (value: QueryResult) => unknown) => Promise.resolve(exec()).then(resolve),
  };

  return builder;
}

vi.mock("@/lib/supabase_admin", () => ({
  supabaseAdmin: {
    from: (table: string) => createQueryBuilder(table),
  },
}));

vi.mock("@/lib/channel", () => ({
  sendMessage: (...args: unknown[]) => sendMessageMock(...args),
}));

vi.mock("@/lib/mentor-handoff", () => ({
  notifyOwnerPreviewOpened: (...args: unknown[]) => notifyOwnerPreviewOpenedMock(...args),
}));

import {
  isFranchiseLead,
  MENTOR_AB_DUAL_STRATEGY_PRESET,
  SARAH_MENTOR_2STEP_PROMPT,
} from "@/lib/mentor-presets";
import { shouldSkipTargetAsFranchise } from "@/lib/campaign-worker";
import {
  buildPrefilledWhatsAppCtaUrl,
  extractInstagramIdentity,
  normalizeInstagramTarget,
} from "@/lib/instagram-enrichment";
import {
  createTrackedPreviewUrl,
  isSafePreviewTargetUrl,
  isValidPreviewToken,
  PREVIEW_KIT_CONFIG_PREFIX,
  PREVIEW_TRACK_PREFIX,
  savePreviewKitConfig,
} from "@/lib/preview-tracking";
import { GET as previewRouteGet } from "@/app/p/[token]/route";
import {
  computeNaturalDeliveryDate,
  PRIME_TIME_DELIVERY_SLOTS,
} from "@/lib/preview-delivery-queue";
import {
  capturePreviewMedia,
  validatePreviewCaptureUrl,
} from "@/lib/preview-media-capture";
import {
  __resetReferralEngineLocksForTests,
  calculateReferralIncentives,
  DEFAULT_REFERRAL_CONFIG,
  registerReferralAttribution,
  runPostClosureReferralTick,
  saveReferralConfig,
} from "@/lib/referral-engine";

describe("Preview Kit, Anti-Franquias, Instagram Enrichment & Referrals 2026", () => {
  beforeEach(() => {
    settingsStore.clear();
    leadsStore.clear();
    sendMessageMock.mockReset();
    sendMessageMock.mockResolvedValue({ ok: true, messageId: "msg-123" });
    notifyOwnerPreviewOpenedMock.mockReset();
    notifyOwnerPreviewOpenedMock.mockResolvedValue({ notified: true });
    __resetReferralEngineLocksForTests();
    process.env.NEXT_PUBLIC_APP_URL = "https://painel.exemplo.com";
  });

  it("exclui franquias por padrão (flag enrichment e nomes conhecidos) e permite opt-in explícito", async () => {
    expect(isFranchiseLead({ nome_negocio: "OdontoCompany Centro" }).isFranchise).toBe(true);
    expect(isFranchiseLead({ nome_negocio: "Oral Sin Implantes" }).isFranchise).toBe(true);
    expect(isFranchiseLead({ nome_negocio: "OrthoDontic Paulista" }).isFranchise).toBe(true);
    expect(isFranchiseLead({ nome_negocio: "Espaçolaser Shopping" }).isFranchise).toBe(true);
    expect(isFranchiseLead({ nome_negocio: "Sorridents Moema" }).isFranchise).toBe(true);
    expect(
      isFranchiseLead({
        nome_negocio: "Clínica Nova",
        business_details: { enrichment: { franchiseDetected: true } },
      }).isFranchise
    ).toBe(true);
    expect(isFranchiseLead({ nome_negocio: "Clínica Odontológica Dra. Ana" }).isFranchise).toBe(false);

    // Opt-in por padrão para tenants genéricos (não pula sem configuração explícita)
    const skipDefault = await shouldSkipTargetAsFranchise("camp-1", "client-1", {
      remote_jid: "5511999990001@s.whatsapp.net",
      nome_negocio: "Sorridents Jardins",
    });
    expect(skipDefault.skip).toBe(false);

    // Com exclusão de franquias ativada na campanha, pula franquia
    settingsStore.set("campaign_exclude_franchises:camp-1", "true");
    const skipWhenEnabled = await shouldSkipTargetAsFranchise("camp-1", "client-1", {
      remote_jid: "5511999990001@s.whatsapp.net",
      nome_negocio: "Sorridents Jardins",
    });
    expect(skipWhenEnabled.skip).toBe(true);

    // Opt-in explícito libera franquia mesmo quando exclusão está ativa
    settingsStore.set("campaign_include_franchises:camp-1", "true");
    const allowOptIn = await shouldSkipTargetAsFranchise("camp-1", "client-1", {
      remote_jid: "5511999990001@s.whatsapp.net",
      nome_negocio: "Sorridents Jardins",
    });
    expect(allowOptIn.skip).toBe(false);

    // Presets A/B Dual e Sarah sem dupla fricção
    expect(MENTOR_AB_DUAL_STRATEGY_PRESET.enabled).toBe(true);
    expect(MENTOR_AB_DUAL_STRATEGY_PRESET.variantB_template).toContain("site próprio");
    expect(MENTOR_AB_DUAL_STRATEGY_PRESET.variantB_template).toContain("Instagram e WhatsApp");
    expect(SARAH_MENTOR_2STEP_PROMPT).toContain("SEM DUPLA FRICÇÃO");
  });

  it("valida Instagram contra SSRF, extrai identidade pública e gera CTA wa.me pré-preenchido", async () => {
    expect(normalizeInstagramTarget("http://127.0.0.1/clinica").ok).toBe(false);
    expect(normalizeInstagramTarget("http://localhost:3000/clinica").ok).toBe(false);
    expect(normalizeInstagramTarget("http://169.254.169.254/latest/meta-data").ok).toBe(false);
    expect(normalizeInstagramTarget("https://evil.example.com/clinica").ok).toBe(false);

    const waUrl = buildPrefilledWhatsAppCtaUrl("(11) 98888-7777", "Clínica Sorriso");
    expect(waUrl).toContain("https://wa.me/5511988887777?text=");
    expect(decodeURIComponent(waUrl || "")).toContain("Clínica Sorriso");

    const mockHtml = `
      <html>
        <head>
          <meta property="og:title" content="Clínica Sorriso (@clinicasorriso) • Fotos e vídeos do Instagram" />
          <meta property="og:description" content="5K Followers - Especialistas em implantes e estética dental em SP" />
          <meta property="og:image" content="https://scontent.cdninstagram.com/avatar.jpg" />
          <meta name="theme-color" content="#0f766e" />
        </head>
        <body>
          <script>
            {"display_url":"https://scontent.cdninstagram.com/p1.jpg","thumbnail_src":"https://scontent.cdninstagram.com/p2.jpg"}
          </script>
        </body>
      </html>
    `;

    const mockFetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      text: async () => mockHtml,
    }) as unknown as typeof fetch;

    const extracted = await extractInstagramIdentity({
      handleOrUrl: "@clinicasorriso",
      phone: "11988887777",
      companyName: "Clínica Sorriso",
      fetchImpl: mockFetch,
    });

    expect(extracted.ok).toBe(true);
    expect(extracted.status).toBe("ok");
    expect(extracted.handle).toBe("clinicasorriso");
    expect(extracted.displayName).toBe("Clínica Sorriso");
    expect(extracted.bio).toContain("Especialistas em implantes");
    expect(extracted.avatarUrl).toBe("https://scontent.cdninstagram.com/avatar.jpg");
    expect(extracted.postImageUrls).toHaveLength(2);
    expect(extracted.suggestedPalette?.primary).toBe("#0f766e");
    expect(extracted.whatsappCtaUrl).toContain("https://wa.me/5511988887777");

    // Fail-open quando Instagram bloqueia/redireciona para login
    const blockedFetch = vi.fn().mockResolvedValue({
      ok: false,
      status: 302,
      text: async () => "",
    }) as unknown as typeof fetch;

    const blocked = await extractInstagramIdentity({
      handleOrUrl: "https://www.instagram.com/clinicasorriso/",
      phone: "11988887777",
      fetchImpl: blockedFetch,
    });
    expect(blocked.ok).toBe(true);
    expect(blocked.status).toBe("blocked_or_private");
    expect(blocked.whatsappCtaUrl).toContain("https://wa.me/5511988887777");
  });

  it("GET /p/[token] suporta slug legível, HTML expirado com reativação WhatsApp, wrapper watermark e redirect raw", async () => {
    await savePreviewKitConfig("client-1", {
      customBaseUrl: "https://previas.agencia.com.br",
      defaultTtlHours: 72,
      watermarkEnabled: true,
      watermarkText: "PRÉVIA EXCLUSIVA — EM APROVAÇÃO",
      reactivationPhone: "11977776666",
    });
    expect(settingsStore.has(`${PREVIEW_KIT_CONFIG_PREFIX}client-1`)).toBe(true);

    const created = await createTrackedPreviewUrl({
      clientId: "client-1",
      targetUrl: "https://clinica-sorriso.vercel.app",
      remoteJid: "5511988887777@s.whatsapp.net",
      leadName: "Clínica Sorriso",
      instanceName: "chip-01",
    });

    expect(created.tracked).toBe(true);
    expect(created.token).toMatch(/^clinica-sorriso-[A-Za-z0-9_-]{22}$/);
    expect(isValidPreviewToken(created.token)).toBe(true);
    expect(created.trackedUrl).toBe(`https://previas.agencia.com.br/p/${created.token}`);
    expect(isSafePreviewTargetUrl("http://169.254.169.254/latest/meta-data")).toBe(false);
    expect(isSafePreviewTargetUrl("http://127.0.0.1:8080/admin")).toBe(false);

    // Ativo com watermark -> HTML full-screen com iframe + beacon dwellMs
    const wmRes = await previewRouteGet(
      new NextRequest(`https://previas.agencia.com.br/p/${created.token}`),
      { params: Promise.resolve({ token: created.token! }) }
    );
    expect(wmRes.status).toBe(200);
    const wmHtml = await wmRes.text();
    expect(wmHtml).toContain("<iframe");
    expect(wmHtml).toContain("PRÉVIA EXCLUSIVA");
    expect(wmHtml).toContain("/api/prospeccao-sites/preview-track");

    // ?raw=1 -> 302 direto
    const rawRes = await previewRouteGet(
      new NextRequest(`https://previas.agencia.com.br/p/${created.token}?raw=1`),
      { params: Promise.resolve({ token: created.token! }) }
    );
    expect(rawRes.status).toBe(302);
    expect(rawRes.headers.get("location")).toBe("https://clinica-sorriso.vercel.app/");

    // Expirado -> 410 HTML PT-BR com botão Solicitar reativação no WhatsApp
    const expiredToken = "clinica-expirada-ab12";
    settingsStore.set(
      `${PREVIEW_TRACK_PREFIX}${expiredToken}`,
      JSON.stringify({
        token: expiredToken,
        clientId: "client-1",
        remoteJid: "5511988887777@s.whatsapp.net",
        targetUrl: "https://clinica-sorriso.vercel.app",
        leadName: "Clínica Expirada",
        openCount: 0,
        firstOpenedAt: null,
        lastOpenedAt: null,
        dwellMs: 0,
        createdAt: "2026-01-01T10:00:00.000Z",
        expiresAt: "2026-01-02T10:00:00.000Z",
        watermarkEnabled: true,
        reactivationPhone: "11977776666",
      })
    );

    const expRes = await previewRouteGet(
      new NextRequest(`https://previas.agencia.com.br/p/${expiredToken}`),
      { params: Promise.resolve({ token: expiredToken }) }
    );
    expect(expRes.status).toBe(410);
    const expHtml = await expRes.text();
    expect(expHtml).toContain("Esta prévia exclusiva expirou");
    expect(expHtml).toContain("Solicitar reativação no WhatsApp");
    expect(expHtml).toContain("https://wa.me/5511977776666");
  });

  it("calcula corretamente os presets de horário nobre do vídeo (08:45, 13:00, 18:00 BRT)", () => {
    expect(PRIME_TIME_DELIVERY_SLOTS.map((s) => s.time)).toEqual(["08:45", "13:00", "18:00"]);

    // 10:00 BRT = 13:00 UTC -> 08:45 já passou (vai pra amanhã), 13:00 e 18:00 são hoje
    const now = new Date("2026-05-12T13:00:00.000Z");
    const d0845 = computeNaturalDeliveryDate("prime_0845", now);
    const d1300 = computeNaturalDeliveryDate("prime_1300", now);
    const d1800 = computeNaturalDeliveryDate("prime_1800", now);

    expect(d0845.toISOString()).toBe("2026-05-13T11:45:00.000Z");
    expect(d1300.toISOString()).toBe("2026-05-12T16:00:00.000Z");
    expect(d1800.toISOString()).toBe("2026-05-12T21:00:00.000Z");
  });

  it("bloqueia URLs internas/privadas no SSRF guard de captura de mídia", async () => {
    expect(validatePreviewCaptureUrl("http://127.0.0.1:3000/site").ok).toBe(false);
    expect(validatePreviewCaptureUrl("http://localhost/previa").ok).toBe(false);
    expect(validatePreviewCaptureUrl("http://10.0.0.5/internal").ok).toBe(false);
    expect(validatePreviewCaptureUrl("javascript:alert(1)").ok).toBe(false);
    expect(validatePreviewCaptureUrl("https://clinica-sorriso.vercel.app").ok).toBe(true);

    const blockedCapture = await capturePreviewMedia({
      url: "http://192.168.1.10/admin",
      mode: "video",
    });
    expect(blockedCapture.ok).toBe(false);
    expect(blockedCapture.code).toBe("ssrf_blocked");
  });

  it("motor de indicações D+7 é opt-in por padrão, respeita idempotência, opt-out, domingo e registra créditos 20%/10%", async () => {
    expect(DEFAULT_REFERRAL_CONFIG.enabled).toBe(false);
    const businessTuesday = new Date("2026-05-12T14:00:00.000Z"); // 11:00 BRT terça-feira
    const sundayNoon = new Date("2026-05-10T15:00:00.000Z"); // 12:00 BRT domingo

    const disabledByDefault = await runPostClosureReferralTick({
      clientId: "client-optin-check",
      instanceName: "chip-01",
      now: businessTuesday,
    });
    expect(disabledByDefault.sent).toBe(0);

    await saveReferralConfig("client-1", {
      enabled: true,
      delayDays: 7,
      referrerCreditPct: 20,
      referredDiscountPct: 10,
    });

    leadsStore.set("101", {
      id: 101,
      client_id: "client-1",
      remoteJid: "5511991112222@s.whatsapp.net",
      nome_negocio: "Clínica Vida",
      status: "fechado",
      opt_out: false,
      updated_at: "2026-05-01T14:00:00.000Z", // 11 dias atrás
      business_details: {},
    });
    leadsStore.set("102", {
      id: 102,
      client_id: "client-1",
      remoteJid: "5511993334444@s.whatsapp.net",
      nome_negocio: "Clínica OptOut",
      status: "fechado",
      opt_out: true,
      updated_at: "2026-05-01T14:00:00.000Z",
      business_details: {},
    });
    leadsStore.set("103", {
      id: 103,
      client_id: "client-1",
      remoteJid: "5511995556666@s.whatsapp.net",
      nome_negocio: "Clínica Recente",
      status: "fechado",
      opt_out: false,
      updated_at: "2026-05-10T14:00:00.000Z", // apenas 2 dias atrás
      business_details: {},
    });

    // Domingo é bloqueado por sunday_only
    const sundayRes = await runPostClosureReferralTick({
      clientId: "client-1",
      instanceName: "chip-01",
      now: sundayNoon,
    });
    expect(sundayRes.blockedByWindow).toBe(true);
    expect(sundayRes.sent).toBe(0);

    // 1º tick em horário comercial terça -> envia apenas para lead 101
    const firstTick = await runPostClosureReferralTick({
      clientId: "client-1",
      instanceName: "chip-01",
      now: businessTuesday,
    });
    expect(firstTick.blockedByWindow).toBe(false);
    expect(firstTick.sent).toBe(1);
    expect(firstTick.skipped).toBe(2);
    expect(sendMessageMock).toHaveBeenCalledTimes(1);
    expect(String(sendMessageMock.mock.calls[0]?.[1] || "")).toContain("20%");
    expect(String(sendMessageMock.mock.calls[0]?.[1] || "")).toContain("10%");

    // 2º tick idempotente -> NÃO reenvia para o mesmo lead 101
    const secondTick = await runPostClosureReferralTick({
      clientId: "client-1",
      instanceName: "chip-01",
      now: businessTuesday,
    });
    expect(secondTick.sent).toBe(0);
    expect(sendMessageMock).toHaveBeenCalledTimes(1);

    // Atribuição + cálculo 20% / 10%
    const calc = calculateReferralIncentives(2500);
    expect(calc.referrerCreditBrl).toBe(500);
    expect(calc.referredDiscountBrl).toBe(250);
    expect(calc.netReferredValueBrl).toBe(2250);

    leadsStore.set("205", {
      id: 205,
      client_id: "client-1",
      remoteJid: "5511987776666@s.whatsapp.net",
      nome_negocio: "Consultório Indicado",
      status: "novo",
      opt_out: false,
      business_details: {},
    });

    const attr = await registerReferralAttribution({
      clientId: "client-1",
      referredLeadId: 205,
      referredByLeadId: 101,
      dealValueBrl: 2500,
      now: businessTuesday,
    });
    expect(attr.ok).toBe(true);
    expect(attr.incentives?.referrerCreditBrl).toBe(500);
    expect(attr.incentives?.referredDiscountBrl).toBe(250);

    const referredBd = leadsStore.get("205")?.business_details as Record<string, Record<string, unknown>>;
    expect(referredBd.referral.referredByLeadId).toBe(101);
    expect(referredBd.referral.referredDiscountPct).toBe(10);

    const referrerBd = leadsStore.get("101")?.business_details as Record<string, Record<string, unknown>>;
    expect(referrerBd.referral.totalCreditsBrl).toBe(500);
    expect(referrerBd.referral.referredLeadIds).toEqual([205]);
  });
});
