import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const {
  settingsStore,
  contactsUpdates,
  leadsStore,
  followupCampaigns,
  followupTargets,
  sendMessageMock,
  mockState,
} = vi.hoisted(() => ({
  settingsStore: new Map<string, string>(),
  contactsUpdates: [] as Array<{ payload: Record<string, unknown>; filters: Record<string, unknown> }>,
  leadsStore: new Map<string, Record<string, unknown>>(),
  followupCampaigns: [] as Array<Record<string, unknown>>,
  followupTargets: [] as Array<Record<string, unknown>>,
  sendMessageMock: vi.fn(async () => ({ ok: true, messageId: "msg-123" })),
  mockState: {
    simulateMissingValorPropostaColumn: false,
  },
}));

vi.mock("@/lib/channel", () => ({
  sendMessage: sendMessageMock,
}));

vi.mock("@/lib/manual-send-registry", () => ({
  registerAiSend: vi.fn(),
  registerPendingAutomatedSend: vi.fn(),
}));

vi.mock("@/lib/campaign-worker", () => ({
  findOrCreateContactSession: vi.fn(async () => ({
    contactId: "contact-1",
    sessionId: "session-1",
  })),
  persistOutgoingMessage: vi.fn(async () => {}),
}));

vi.mock("@/lib/tenant", () => ({
  requireClientId: vi.fn(async () => ({
    ok: true,
    clientId: "client-1",
    session: { clientId: "client-1", isAdmin: false },
  })),
}));

vi.mock("@/lib/whatsapp-photos", () => ({
  readPhotoCache: vi.fn(async () => new Map()),
}));

vi.mock("@/lib/supabase_admin", () => {
  const from = (table: string) => {
    const filters: Record<string, unknown> = {};
    let pendingUpdate: Record<string, unknown> | null = null;
    let pendingInsert: Record<string, unknown> | null = null;
    let pendingUpsert: Record<string, unknown> | null = null;

    const execute = async (): Promise<{ data: unknown; error: { code?: string; message?: string } | null }> => {
      if (table === "app_settings") {
        if (pendingUpsert) {
          settingsStore.set(String(pendingUpsert.key), String(pendingUpsert.value));
          return { data: pendingUpsert, error: null };
        }
        const key = String(filters.key || "");
        if (key && settingsStore.has(key)) {
          return { data: { key, value: settingsStore.get(key) }, error: null };
        }
        return { data: null, error: null };
      }

      if (table === "contacts") {
        if (pendingUpdate) {
          contactsUpdates.push({ payload: pendingUpdate, filters: { ...filters } });
          return { data: pendingUpdate, error: null };
        }
        return { data: [], error: null };
      }

      if (table === "sessions") {
        return { data: pendingUpdate || {}, error: null };
      }

      if (table === "channel_connections") {
        return {
          data: [
            {
              instance_name: "chip-01",
              status: "open",
              provider_config: { owner_alert_phone: "5511999998888" },
            },
          ],
          error: null,
        };
      }

      if (table === "leads_extraidos") {
        const findLead = (): [string, Record<string, unknown>] | null => {
          for (const [k, row] of leadsStore.entries()) {
            if (filters.client_id && row.client_id !== filters.client_id) continue;
            if (filters.id !== undefined && String(row.id) !== String(filters.id)) continue;
            if (filters.remoteJid !== undefined && row.remoteJid !== filters.remoteJid) continue;
            return [k, row];
          }
          return null;
        };

        if (pendingUpdate) {
          if (mockState.simulateMissingValorPropostaColumn && "valor_proposta" in pendingUpdate) {
            return {
              data: null,
              error: { code: "PGRST204", message: "Could not find the 'valor_proposta' column" },
            };
          }
          const found = findLead();
          if (!found) return { data: null, error: null };
          const [key, row] = found;
          const next = { ...row, ...pendingUpdate };
          leadsStore.set(key, next);
          return { data: next, error: null };
        }

        const found = findLead();
        return { data: found ? found[1] : null, error: null };
      }

      if (table === "followup_campaigns") {
        if (pendingInsert) {
          const row = { id: `fc-${followupCampaigns.length + 1}`, ...pendingInsert };
          followupCampaigns.push(row);
          return { data: row, error: null };
        }
        const match = followupCampaigns.find(
          (c) =>
            (!filters.client_id || c.client_id === filters.client_id) &&
            (!filters.name || c.name === filters.name)
        );
        return { data: match || null, error: null };
      }

      if (table === "followup_targets") {
        if (pendingInsert) {
          const row = { id: `ft-${followupTargets.length + 1}`, ...pendingInsert };
          followupTargets.push(row);
          return { data: row, error: null };
        }
        const match = followupTargets.find(
          (t) =>
            (!filters.client_id || t.client_id === filters.client_id) &&
            (!filters.remote_jid || t.remote_jid === filters.remote_jid)
        );
        return { data: match || null, error: null };
      }

      return { data: null, error: null };
    };

    const builder: Record<string, unknown> = {
      select: () => builder,
      eq: (col: string, val: unknown) => {
        filters[col] = val;
        return builder;
      },
      in: () => builder,
      like: () => builder,
      lte: () => builder,
      order: () => builder,
      limit: () => builder,
      update: (payload: Record<string, unknown>) => {
        pendingUpdate = payload;
        return builder;
      },
      insert: (payload: Record<string, unknown>) => {
        pendingInsert = payload;
        return builder;
      },
      upsert: (payload: Record<string, unknown>) => {
        pendingUpsert = payload;
        return builder;
      },
      maybeSingle: () => execute(),
      single: () => execute(),
      then: (
        resolve: (val: unknown) => unknown,
        reject?: (err: unknown) => unknown
      ) => execute().then(resolve, reject),
    };

    return builder;
  };

  return {
    supabaseAdmin: { from },
  };
});

import {
  createTrackedPreviewUrl,
  getPreviewTrackRecord,
  isSafePreviewTargetUrl,
  PREVIEW_REOPEN_DEBOUNCE_MS,
  PREVIEW_TRACK_PREFIX,
  recordPreviewOpen,
} from "@/lib/preview-tracking";
import { GET as previewRedirectGet } from "@/app/p/[token]/route";
import { POST as previewDwellPost } from "@/app/api/prospeccao-sites/preview-track/route";
import { deliverSinglePreviewItem } from "@/lib/preview-delivery-queue";
import { computeMentorFunnelMetrics, extractLeadProposalValueBrl } from "@/lib/mentor-metrics";
import { PATCH as leadCrmPatch } from "@/app/api/leads/[id]/crm/route";
import { proxy } from "@/proxy";

describe("Preview Tracking, Alertas X1, Cadência Pós-Prévia e CRM Valor (R$)", () => {
  beforeEach(() => {
    settingsStore.clear();
    contactsUpdates.length = 0;
    leadsStore.clear();
    followupCampaigns.length = 0;
    followupTargets.length = 0;
    sendMessageMock.mockClear();
    mockState.simulateMissingValorPropostaColumn = false;
    process.env.NEXT_PUBLIC_APP_URL = "https://painel.exemplo.com";
  });

  it("gera URL rastreável curta /p/<token> e faz fallback seguro sem baseUrl ou URL insegura", async () => {
    const tracked = await createTrackedPreviewUrl({
      clientId: "client-1",
      targetUrl: "https://clinica-sorriso.vercel.app",
      remoteJid: "5511988887777@s.whatsapp.net",
      leadId: 42,
      leadName: "Clínica Sorriso",
      instanceName: "chip-01",
    });

    expect(tracked.tracked).toBe(true);
    expect(tracked.token).toBeTruthy();
    expect(tracked.trackedUrl).toBe(`https://painel.exemplo.com/p/${tracked.token}`);

    const unsafe = await createTrackedPreviewUrl({
      clientId: "client-1",
      targetUrl: "javascript:alert(1)",
      remoteJid: "5511988887777@s.whatsapp.net",
    });
    expect(unsafe.tracked).toBe(false);
    expect(isSafePreviewTargetUrl("javascript:alert(1)")).toBe(false);
    expect(isSafePreviewTargetUrl("//evil.com")).toBe(false);
    expect(isSafePreviewTargetUrl("https://site-valido.com.br")).toBe(true);

    delete process.env.NEXT_PUBLIC_APP_URL;
    delete process.env.APP_URL;
    delete process.env.SITE_URL;
    delete process.env.VERCEL_URL;
    const noBase = await createTrackedPreviewUrl({
      clientId: "client-1",
      targetUrl: "https://clinica-sorriso.vercel.app",
      remoteJid: "5511988887777@s.whatsapp.net",
    });
    expect(noBase.tracked).toBe(false);
    expect(noBase.trackedUrl).toBe("https://clinica-sorriso.vercel.app");
  });

  it("GET /p/[token] bloqueia open-redirect, alerta dono na 1ª abertura e aplica debounce de 15 min na reabertura", async () => {
    leadsStore.set("42", {
      id: 42,
      client_id: "client-1",
      remoteJid: "5511988887777@s.whatsapp.net",
      nome_negocio: "Clínica Sorriso",
      business_details: {},
    });

    // Registro adulterado com URL maliciosa deve ser bloqueado (400)
    settingsStore.set(
      `${PREVIEW_TRACK_PREFIX}badToken123`,
      JSON.stringify({
        token: "badToken123",
        clientId: "client-1",
        remoteJid: "5511988887777@s.whatsapp.net",
        targetUrl: "javascript:alert(1)",
        openCount: 0,
        firstOpenedAt: null,
        lastOpenedAt: null,
        dwellMs: 0,
        createdAt: new Date().toISOString(),
      })
    );
    const badRes = await previewRedirectGet(
      new NextRequest("https://painel.exemplo.com/p/badToken123"),
      { params: Promise.resolve({ token: "badToken123" }) }
    );
    expect(badRes.status).toBe(400);
    expect(sendMessageMock).not.toHaveBeenCalled();

    // Registro válido
    const tracked = await createTrackedPreviewUrl({
      clientId: "client-1",
      targetUrl: "https://clinica-sorriso.vercel.app",
      remoteJid: "5511988887777@s.whatsapp.net",
      leadId: 42,
      leadName: "Clínica Sorriso",
      instanceName: "chip-01",
    });
    const token = tracked.token!;

    // 1ª abertura -> redireciona 302 e alerta dono
    const res1 = await previewRedirectGet(
      new NextRequest(`https://painel.exemplo.com/p/${token}`),
      { params: Promise.resolve({ token }) }
    );
    expect(res1.status).toBe(302);
    expect(res1.headers.get("location")).toBe("https://clinica-sorriso.vercel.app/");
    expect(sendMessageMock).toHaveBeenCalledTimes(1);
    expect(String(sendMessageMock.mock.calls[0]?.[1] || "")).toContain("LEAD ABRIU A PRÉVIA AGORA");

    // 2ª abertura imediata (< 15 min) -> redireciona 302, mas NÃO spamma alerta
    const res2 = await previewRedirectGet(
      new NextRequest(`https://painel.exemplo.com/p/${token}`),
      { params: Promise.resolve({ token }) }
    );
    expect(res2.status).toBe(302);
    expect(sendMessageMock).toHaveBeenCalledTimes(1);

    // 3ª abertura após 16 minutos -> dispara alerta de reabertura
    const futureMs = Date.now() + PREVIEW_REOPEN_DEBOUNCE_MS + 60_000;
    const reopen = await recordPreviewOpen(token, futureMs);
    expect(reopen.ok).toBe(true);
    expect(reopen.isReopen).toBe(true);
    expect(reopen.shouldNotify).toBe(true);
    expect(reopen.record?.openCount).toBe(3);

    // Beacon de tempo na página
    const dwellRes = await previewDwellPost(
      new NextRequest("https://painel.exemplo.com/api/prospeccao-sites/preview-track", {
        method: "POST",
        body: JSON.stringify({ token, dwellMs: 42000 }),
      })
    );
    expect(dwellRes.status).toBe(200);
    const updatedRecord = await getPreviewTrackRecord(token);
    expect(updatedRecord?.dwellMs).toBe(42000);
  });

  it("deliverSinglePreviewItem envelopa URL, marca previa_enviada e auto-inscreve em cadência pós-prévia bifurcada", async () => {
    leadsStore.set("77", {
      id: 77,
      client_id: "client-1",
      remoteJid: "5511977776666@s.whatsapp.net",
      nome_negocio: "Barbearia Prime",
      status: "previa_aceita",
      business_details: {},
    });

    const ok = await deliverSinglePreviewItem(
      {
        id: "prev-1",
        client_id: "client-1",
        remote_jid: "5511977776666@s.whatsapp.net",
        instance_name: "chip-01",
        company_name: "Barbearia Prime",
        preview_url: "https://barbearia-prime.vercel.app",
        message_text: "Oi! Veja sua prévia: https://barbearia-prime.vercel.app",
        delivery_slot: "now",
        scheduled_for: new Date().toISOString(),
        status: "processing",
      },
      new Date().toISOString()
    );

    expect(ok).toBe(true);
    expect(sendMessageMock).toHaveBeenCalledTimes(1);
    const sentText = String(sendMessageMock.mock.calls[0]?.[1] || "");
    expect(sentText).toContain("https://painel.exemplo.com/p/");
    expect(sentText).not.toContain("https://barbearia-prime.vercel.app");

    expect(leadsStore.get("77")?.status).toBe("previa_enviada");
    expect(followupCampaigns.length).toBe(1);
    expect(followupTargets.length).toBe(1);

    const rawFollowupMeta = settingsStore.get("post_preview_followup:client-1");
    expect(rawFollowupMeta).toBeTruthy();
    const parsedMeta = JSON.parse(String(rawFollowupMeta)) as Array<{
      branches?: { unopened?: unknown[]; opened_silent?: unknown[] };
    }>;
    expect(parsedMeta[0]?.branches?.unopened?.length).toBeGreaterThan(0);
    expect(parsedMeta[0]?.branches?.opened_silent?.length).toBeGreaterThan(0);
  });

  it("mentor-metrics calcula taxa de abertura de prévia e receita em R$ por nicho e variante A/B", () => {
    expect(extractLeadProposalValueBrl({ valor_proposta: 1800 })).toBe(1800);
    expect(extractLeadProposalValueBrl({ business_details: { valor_proposta: "2.450,50" } })).toBe(2450.5);

    const summary = computeMentorFunnelMetrics([
      {
        ramo_negocio: "Odontologia",
        ab_variant: "A",
        sent: true,
        responded: true,
        preview_accepted: true,
        preview_delivered: true,
        preview_opened: true,
        closed_won: true,
        revenue_brl: 2500,
      },
      {
        ramo_negocio: "Odontologia",
        ab_variant: "A",
        sent: true,
        responded: true,
        preview_accepted: true,
        preview_delivered: true,
        preview_opened: false,
        closed_won: false,
        revenue_brl: 2500, // não fechado não soma na receita
      },
      {
        ramo_negocio: "Estética",
        ab_variant: "B",
        sent: true,
        responded: true,
        preview_accepted: true,
        preview_delivered: true,
        preview_opened: true,
        closed_won: true,
        revenue_brl: 1900,
      },
    ]);

    expect(summary.overall.preview_opened).toBe(2);
    expect(summary.overall.taxa_abertura_previa).toBe(66.7);
    expect(summary.overall.revenue_brl).toBe(4400);

    const odonto = summary.by_niche.find((b) => b.key === "Odontologia");
    expect(odonto?.revenue_brl).toBe(2500);
    expect(odonto?.taxa_abertura_previa).toBe(50);

    const variantB = summary.by_ab_variant.find((b) => b.key === "B");
    expect(variantB?.revenue_brl).toBe(1900);
    expect(variantB?.taxa_abertura_previa).toBe(100);
  });

  it("PATCH /api/leads/[id]/crm persiste valor_proposta com fallback automático em business_details sem migration", async () => {
    mockState.simulateMissingValorPropostaColumn = true;
    leadsStore.set("99", {
      id: 99,
      client_id: "client-1",
      nome_negocio: "Clínica Vida",
      observacoes: "",
      next_follow_up: null,
      business_details: { lembrete_texto: "Ligar amanhã" },
    });

    const req = new NextRequest("https://painel.exemplo.com/api/leads/99/crm", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ valor_proposta: "3200,50" }),
    });

    const res = await leadCrmPatch(req, { params: Promise.resolve({ id: "99" }) });
    const json = await res.json();

    expect(res.status).toBe(200);
    expect(json.success).toBe(true);
    expect(json.valor_proposta).toBe(3200.5);
    expect(json.lead.valor_proposta).toBe(3200.5);
    expect((leadsStore.get("99")?.business_details as Record<string, unknown>)?.valor_proposta).toBe(3200.5);
  });

  it("proxy libera /p/[token] e /api/prospeccao-sites/preview-track sem sessão mantendo rotas privadas protegidas", async () => {
    const publicRedirect = await proxy(new NextRequest("https://painel.exemplo.com/p/abc12345"));
    expect(publicRedirect.status).toBe(200);
    expect(publicRedirect.headers.get("location")).toBeNull();

    const publicBeacon = await proxy(
      new NextRequest("https://painel.exemplo.com/api/prospeccao-sites/preview-track", {
        method: "POST",
      })
    );
    expect(publicBeacon.status).toBe(200);

    const privateApi = await proxy(
      new NextRequest("https://painel.exemplo.com/api/prospeccao-sites/mentor-metrics")
    );
    expect(privateApi.status).toBe(401);
  });
});
