// @vitest-environment node
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type Row = Record<string, unknown>;
type Table =
  | "clients"
  | "automations"
  | "leads_extraidos"
  | "automation_logs"
  | "campaigns"
  | "campaign_targets"
  | "followup_campaigns"
  | "followup_targets"
  | "app_settings";
type QueryResult = {
  data: Row | Row[] | null;
  count: number;
  error: { message: string; code?: string } | null;
};

const state = vi.hoisted(() => ({
  tables: {
    clients: [],
    automations: [],
    leads_extraidos: [],
    automation_logs: [],
    campaigns: [],
    campaign_targets: [],
    followup_campaigns: [],
    followup_targets: [],
    app_settings: [],
  } as Record<Table, Row[]>,
  verifySession: vi.fn(),
  isSessionLiveStrict: vi.fn(),
  startScraperRun: vi.fn(),
  getScraperStatus: vi.fn(),
  stopScraper: vi.fn(),
  startCampaign: vi.fn(),
  pauseCampaign: vi.fn(),
  enrollLeads: vi.fn(),
  checkWhatsAppNumbersDetailed: vi.fn(),
  enqueueInstagramDmLeads: vi.fn(),
  beforeQuery: vi.fn(),
  nextErrorByTable: new Map<Table, { message: string; code?: string }>(),
}));

class Query implements PromiseLike<QueryResult> {
  private filters: Array<(row: Row) => boolean> = [];
  private patch: Row | null = null;
  private inserts: Row[] | null = null;
  private selected = "*";
  private one = false;
  private maximum = Infinity;
  private sort: { column: string; ascending: boolean } | null = null;

  constructor(private table: Table) {}

  select(columns = "*") {
    this.selected = columns;
    return this;
  }
  update(data: Row) {
    this.patch = data;
    return this;
  }
  insert(data: Row | Row[]) {
    this.inserts = Array.isArray(data) ? data : [data];
    return this;
  }
  upsert(data: Row | Row[]) {
    return this.insert(data);
  }
  eq(column: string, value: unknown) {
    this.filters.push((row) =>
      column.includes("->")
        ? column
            .split(/->>?/)
            .reduce<unknown>(
              (part, key) => (part && typeof part === "object" ? (part as Row)[key] : undefined),
              row,
            ) === value
        : row[column] === value,
    );
    return this;
  }
  in(column: string, values: unknown[]) {
    this.filters.push((row) => values.includes(row[column]));
    return this;
  }
  neq(column: string, value: unknown) {
    this.filters.push((row) => row[column] !== value);
    return this;
  }
  is(column: string, value: unknown) {
    this.filters.push((row) =>
      value === null ? (row[column] ?? null) === null : row[column] === value,
    );
    return this;
  }
  not(column: string, operator: string, value: unknown) {
    if (operator === "is" && value === null) {
      this.filters.push((row) => row[column] !== null && row[column] !== undefined);
      return this;
    }
    if (operator === "in") {
      const excluded = String(value).slice(1, -1).split(",").map(Number);
      this.filters.push((row) => !excluded.includes(Number(row[column])));
      return this;
    }
    return this.neq(column, value);
  }
  gt(column: string, value: number) {
    this.filters.push((row) => Number(row[column]) > value);
    return this;
  }
  gte(column: string, value: string) {
    this.filters.push((row) => String(row[column]) >= value);
    return this;
  }
  order(column: string, options: { ascending: boolean }) {
    this.sort = { column, ...options };
    return this;
  }
  limit(maximum: number) {
    this.maximum = maximum;
    return this;
  }
  maybeSingle() {
    this.one = true;
    return this;
  }
  single() {
    return this.maybeSingle();
  }

  private execute(): QueryResult {
    const forcedError = state.nextErrorByTable.get(this.table);
    if (forcedError) {
      state.nextErrorByTable.delete(this.table);
      return { data: null, count: 0, error: forcedError };
    }
    const table = state.tables[this.table];
    let rows = table.filter((row) => this.filters.every((filter) => filter(row)));
    if (this.patch) {
      rows.forEach((row) => Object.assign(row, structuredClone(this.patch)));
    }
    if (this.inserts) {
      rows = this.inserts.map((row, idx) => ({
        id: row.id ?? `${this.table}-${table.length + idx + 1}`,
        ...structuredClone(row),
      }));
      table.push(...rows);
    }
    if (this.sort) {
      const { column, ascending } = this.sort;
      rows.sort((a, b) => (Number(a[column]) - Number(b[column])) * (ascending ? 1 : -1));
    }
    const projected = rows.slice(0, this.maximum).map((row) =>
      this.selected === "*"
        ? structuredClone(row)
        : Object.fromEntries(
            this.selected.split(",").map((column) => [column.trim(), structuredClone(row[column.trim()])]),
          ),
    );
    return {
      data: this.one ? (projected[0] ?? null) : projected,
      count: rows.length,
      error: null,
    };
  }

  then<T = QueryResult, U = never>(
    fulfilled?: ((value: QueryResult) => T | PromiseLike<T>) | null,
    rejected?: ((reason: unknown) => U | PromiseLike<U>) | null,
  ): Promise<T | U> {
    return Promise.resolve(state.beforeQuery(this.table, this.patch, this.inserts, this.selected))
      .then(() => this.execute())
      .then(fulfilled, rejected);
  }
}

vi.mock("@/lib/supabase_admin", () => ({
  supabaseAdmin: { from: (table: Table) => new Query(table) },
}));
vi.mock("@/lib/auth-edge", () => ({
  SESSION_COOKIE: "session",
  verifySession: state.verifySession,
}));
vi.mock("@/lib/auth", () => ({
  isSessionLiveStrict: state.isSessionLiveStrict,
}));
vi.mock("@/lib/scraper-engine", () => ({
  startScraperRun: state.startScraperRun,
  getStatus: state.getScraperStatus,
  stopScraper: state.stopScraper,
}));
vi.mock("@/lib/campaign-worker", () => ({
  startCampaign: state.startCampaign,
  pauseCampaign: state.pauseCampaign,
}));
vi.mock("@/lib/followup-worker", () => ({
  enrollLeads: state.enrollLeads,
}));
vi.mock("@/lib/channel", () => ({
  checkWhatsAppNumbersDetailed: state.checkWhatsAppNumbersDetailed,
}));
vi.mock("@/lib/evolution", () => ({ evolution: {} }));
vi.mock("@/lib/reviews-ai", () => ({ summarizeReviewsForLead: vi.fn() }));
vi.mock("@/lib/instagram-outreach", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/instagram-outreach")>();
  return {
    ...actual,
    enqueueInstagramDmLeads: state.enqueueInstagramDmLeads,
  };
});

const CLIENT_A = "tenant-a";
const CLIENT_B = "tenant-b";
const AUTO_ID = "automation-advance-1";
const NOW = new Date("2026-12-16T18:00:00.000Z");

let worker: typeof import("@/lib/automation-worker");
let routePost: typeof import("@/app/api/automations/[id]/advance-to-dispatch/route").POST;

function makeLead(id: number, clientId = CLIENT_A, overrides: Row = {}): Row {
  return {
    id,
    client_id: clientId,
    remoteJid: `551199999${String(id).padStart(4, "0")}@s.whatsapp.net`,
    nome_negocio: `Empresa ${id}`,
    ramo_negocio: "Clínica",
    status: "novo",
    opt_out: false,
    created_at: "2026-12-16T17:55:00.000Z",
    ...overrides,
  };
}

function seedScrapingAutomation(
  capturedCount: number,
  goal = 30,
  overrides: Row = {},
  filterOverrides: Row = {},
): Row {
  const ids = Array.from({ length: capturedCount }, (_, i) => 101 + i);
  const started = new Date(NOW.getTime() - 10 * 60_000).toISOString();
  const row: Row = {
    id: AUTO_ID,
    client_id: CLIENT_A,
    name: "Prospecção Clínicas",
    status: "running",
    phase: "scraping",
    niches: ["Clínicas"],
    regions: ["São Paulo, SP"],
    scrape_max_leads: goal,
    scraped_count: capturedCount,
    campaign_id: null,
    followup_campaign_id: null,
    started_at: started,
    updated_at: started,
    instance_name: "chip-principal",
    dispatch_template: "Olá {{nome_negocio}}, tudo bem?",
    dispatch_min_interval: 30,
    dispatch_max_interval: 60,
    allowed_start_hour: 8,
    allowed_end_hour: 19,
    dispatch_personalize: false,
    lead_intelligence_enabled: false,
    followup_enabled: false,
    scrape_filters: {
      _captureSessionId: "session-adv-1",
      _captureAttemptId: "attempt-adv-1",
      _capturedLeadIds: ids,
      _rejectedLeadIds: [],
      _scrapeStartedAt: started,
      _lastProgressAt: started,
      ...filterOverrides,
    },
    ...overrides,
  };
  state.tables.automations.push(row);
  state.tables.leads_extraidos.push(...ids.map((leadId) => makeLead(leadId, String(row.client_id))));
  return row;
}

function makeRequest(id = AUTO_ID, authenticated = true): NextRequest {
  return new NextRequest(`http://localhost/api/automations/${id}/advance-to-dispatch`, {
    method: "POST",
    headers: authenticated ? { Cookie: "session=session-token" } : {},
  });
}

beforeEach(async () => {
  vi.resetModules();
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  for (const table of Object.values(state.tables)) table.length = 0;
  state.nextErrorByTable.clear();
  state.beforeQuery.mockReset();
  state.tables.clients.push(
    { id: CLIENT_A, is_active: true, is_admin: false },
    { id: CLIENT_B, is_active: true, is_admin: false },
  );
  state.verifySession.mockReset().mockResolvedValue({
    clientId: CLIENT_A,
    sessionId: "session-a",
    features: { automacao: true },
  });
  state.isSessionLiveStrict.mockReset().mockResolvedValue(true);
  state.startScraperRun.mockReset().mockReturnValue({ ok: true });
  state.getScraperStatus.mockReset().mockReturnValue({
    isScraping: false,
    isPaused: false,
    leadCount: 0,
  });
  state.stopScraper.mockReset().mockReturnValue(true);
  state.startCampaign.mockReset().mockImplementation(async (id: string) => {
    const campaign = state.tables.campaigns.find((row) => row.id === id);
    if (campaign) campaign.status = "running";
    return { ok: true };
  });
  state.pauseCampaign.mockReset().mockResolvedValue(undefined);
  state.enrollLeads.mockReset().mockResolvedValue({ ok: true, enrolled: 1 });
  state.checkWhatsAppNumbersDetailed.mockReset().mockImplementation(async (phones: string[]) =>
    Object.fromEntries(phones.map((phone) => [phone, { exists: true, jid: `${phone}@s.whatsapp.net` }])),
  );
  state.enqueueInstagramDmLeads.mockReset().mockImplementation(async (_clientId: string, leads: Row[]) => ({
    inserted: leads,
    skippedDuplicates: 0,
    storage: "supabase",
  }));
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});

  worker = await import("@/lib/automation-worker");
  ({ POST: routePost } = await import("@/app/api/automations/[id]/advance-to-dispatch/route"));
});

afterEach(() => {
  vi.useRealTimers();
});

describe("POST /api/automations/[id]/advance-to-dispatch — auth, tenant e contrato HTTP", () => {
  it("retorna 401 sem autenticação antes de consultar o banco", async () => {
    seedScrapingAutomation(5, 30);

    const res = await routePost(makeRequest(AUTO_ID, false), {
      params: Promise.resolve({ id: AUTO_ID }),
    });

    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: "Não autenticado" });
    expect(state.startCampaign).not.toHaveBeenCalled();
  });

  it("retorna 403 quando o tenant não tem acesso a automacao nem prospeccao_sites", async () => {
    seedScrapingAutomation(5, 30);
    state.verifySession.mockResolvedValue({
      clientId: CLIENT_A,
      sessionId: "session-a",
      features: { automacao: false, prospeccao_sites: false },
    });

    const res = await routePost(makeRequest(AUTO_ID), {
      params: Promise.resolve({ id: AUTO_ID }),
    });

    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ ok: false });
    expect(state.startCampaign).not.toHaveBeenCalled();
  });

  it("retorna 404 para tentativa cross-tenant (tenant B tentando automação do tenant A)", async () => {
    seedScrapingAutomation(10, 30);
    state.verifySession.mockResolvedValue({
      clientId: CLIENT_B,
      sessionId: "session-b",
      features: { automacao: true },
    });

    const res = await routePost(makeRequest(AUTO_ID), {
      params: Promise.resolve({ id: AUTO_ID }),
    });

    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ ok: false, error: "Automação não encontrada" });
    expect(state.startCampaign).not.toHaveBeenCalled();
  });

  it("retorna 503 quando a consulta de ownership falha no banco", async () => {
    seedScrapingAutomation(10, 30);
    state.nextErrorByTable.set("automations", { message: "connection timeout" });

    const res = await routePost(makeRequest(AUTO_ID), {
      params: Promise.resolve({ id: AUTO_ID }),
    });

    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ ok: false, error: "DB indisponível" });
    expect(state.startCampaign).not.toHaveBeenCalled();
  });

  it("retorna 200 com { ok: true, phase, leadCount, originalGoal } para tenant autorizado e cria campanha", async () => {
    seedScrapingAutomation(12, 30);
    state.verifySession.mockResolvedValue({
      clientId: CLIENT_A,
      sessionId: "session-a",
      features: { automacao: true },
    });

    const res = await routePost(makeRequest(AUTO_ID), {
      params: Promise.resolve({ id: AUTO_ID }),
    });

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      ok: true,
      phase: "dispatching",
      leadCount: 12,
      originalGoal: 30,
    });
    expect(state.startCampaign).toHaveBeenCalledOnce();
    expect(state.tables.campaign_targets).toHaveLength(12);
  });

  it("retorna 409 quando o worker recusa o avanço (ex.: 0 leads confirmados)", async () => {
    seedScrapingAutomation(0, 30);

    const res = await routePost(makeRequest(AUTO_ID), {
      params: Promise.resolve({ id: AUTO_ID }),
    });

    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({
      ok: false,
      error: "Ainda não há leads captados confirmados para iniciar o disparo.",
    });
  });
});

describe("advanceAutomationToDispatch — avanço manual mid-capture e pré-validação", () => {
  it("encerra captação mid-capture (24/30), para o scraper ativo, ajusta scrape_max_leads=24, preserva _originalScrapeMaxLeads=30 e cria campanha", async () => {
    const row = seedScrapingAutomation(24, 30);
    state.getScraperStatus.mockReturnValue({
      isScraping: true,
      isPaused: false,
      leadCount: 24,
      automationId: AUTO_ID,
    });

    const res = await worker.advanceAutomationToDispatch(AUTO_ID, CLIENT_A);

    expect(res).toEqual({
      ok: true,
      phase: "dispatching",
      leadCount: 24,
      originalGoal: 30,
    });
    expect(state.getScraperStatus).toHaveBeenCalledWith(CLIENT_A, AUTO_ID);
    expect(state.stopScraper).toHaveBeenCalledWith(CLIENT_A, AUTO_ID);
    expect(row.phase).toBe("dispatching");
    expect(row.status).toBe("running");
    expect(row.scrape_max_leads).toBe(24);
    expect(row.scraped_count).toBe(24);
    expect(row.campaign_id).toEqual(expect.any(String));

    const filters = row.scrape_filters as Row;
    expect(filters._originalScrapeMaxLeads).toBe(30);
    expect(filters._captureClosedEarly).toBe(true);
    expect(filters._captureClosedEarlyAt).toBe(NOW.toISOString());
    expect(filters._captureLastOutcome).toBe("closed_early");
    expect(filters._captureAttemptId).toBeNull();
    expect(filters._captureLeaseUntil).toBeNull();
    expect(filters._captureRetryAt).toBeNull();

    expect(state.tables.campaigns).toHaveLength(1);
    expect(state.tables.campaign_targets).toHaveLength(24);
    expect(state.startCampaign).toHaveBeenCalledOnce();
    expect(state.tables.automation_logs).toContainEqual(
      expect.objectContaining({
        message: expect.stringContaining("Captação encerrada manualmente pelo usuário com 24/30"),
      }),
    );
  });

  it("com _captureClosedEarly=true, rejeição WhatsApp (24 -> 22) prossegue disparo com 22 sem voltar para scraping e permite pausar/retomar", async () => {
    const row = seedScrapingAutomation(24, 30);
    const invalidPhone1 = "5511999990101";
    const invalidPhone2 = "5511999990102";
    state.checkWhatsAppNumbersDetailed.mockImplementation(async (phones: string[]) =>
      Object.fromEntries(
        phones.map((phone) => [
          phone,
          {
            exists: phone !== invalidPhone1 && phone !== invalidPhone2,
            jid: `${phone}@s.whatsapp.net`,
          },
        ]),
      ),
    );

    const res = await worker.advanceAutomationToDispatch(AUTO_ID, CLIENT_A);

    expect(res).toEqual({
      ok: true,
      phase: "dispatching",
      leadCount: 22,
      originalGoal: 30,
    });
    expect(row.phase).toBe("dispatching");
    expect(row.status).toBe("running");
    expect(row.scrape_max_leads).toBe(22);
    expect(row.scraped_count).toBe(22);
    expect((row.scrape_filters as Row)._originalScrapeMaxLeads).toBe(30);
    expect((row.scrape_filters as Row)._rejectedLeadIds).toEqual(expect.arrayContaining([101, 102]));
    expect(state.tables.campaigns).toHaveLength(1);
    expect(state.tables.campaign_targets).toHaveLength(22);
    expect(state.startCampaign).toHaveBeenCalledOnce();
    expect(state.startScraperRun).not.toHaveBeenCalled();
    expect(state.tables.automation_logs).toContainEqual(
      expect.objectContaining({
        message: expect.stringContaining("2 lead(s) inválido(s) descartado(s) na pré-validação; seguindo disparo com 22 válido(s)."),
      }),
    );

    // Pausa e retoma a campanha de disparo: garante consistência com resumeDispatchCampaign
    const paused = await worker.pauseAutomation(AUTO_ID, CLIENT_A);
    expect(paused.ok).toBe(true);
    const camp = state.tables.campaigns[0];
    camp.status = "paused";

    const resumed = await worker.startAutomation(AUTO_ID, CLIENT_A);
    expect(resumed).toEqual({ ok: true, phase: "dispatching" });
    expect(state.startCampaign).toHaveBeenCalledTimes(2);
  });

  it("sela _rejectedLeadIds contra lead concorrente inserido entre reconcileCapture e updateAutomationCapture e ignora órfãos pós-fechamento na retomada", async () => {
    const row = seedScrapingAutomation(24, 30);
    let automationsFullSelects = 0;
    let raceInjected = false;

    state.beforeQuery.mockImplementation(
      (table: Table, patch: Row | null, inserts: Row[] | null, selected: string) => {
        if (table === "automations" && !patch && !inserts && selected === "*") {
          automationsFullSelects += 1;
          // 1º select("*"): fetch inicial em advanceAutomationToDispatch
          // 2º select("*"): updateAutomationCapture dentro de reconcileCapture
          // 3º select("*"): updateAutomationCapture de selagem em advanceAutomationToDispatch
          if (automationsFullSelects === 3 && !raceInjected) {
            raceInjected = true;
            // Simula scraper ativo commitando 25º lead em _capturedLeadIds + 26º lead órfão na tabela
            state.tables.leads_extraidos.push(
              makeLead(125, CLIENT_A),
              makeLead(126, CLIENT_A, {
                business_details: {
                  _automationCapture: {
                    automationId: AUTO_ID,
                    sessionId: "session-adv-1",
                  },
                },
              }),
            );
            const filters = row.scrape_filters as Row;
            filters._capturedLeadIds = [...(filters._capturedLeadIds as number[]), 125];
          }
        }
      },
    );

    const res = await worker.advanceAutomationToDispatch(AUTO_ID, CLIENT_A);

    expect(raceInjected).toBe(true);
    expect(res).toEqual({
      ok: true,
      phase: "dispatching",
      leadCount: 24,
      originalGoal: 30,
    });
    expect(row.scrape_max_leads).toBe(24);
    expect(row.scraped_count).toBe(24);
    expect((row.scrape_filters as Row)._rejectedLeadIds).toContain(125);
    expect(state.tables.campaign_targets).toHaveLength(24);
    expect(state.startCampaign).toHaveBeenCalledOnce();

    // Pausa e retoma: reconcileCapture não adota órfão 126 nem reconta 125, e resumeDispatchCampaign passa sem erro de divergência
    state.beforeQuery.mockReset();
    const paused = await worker.pauseAutomation(AUTO_ID, CLIENT_A);
    expect(paused.ok).toBe(true);
    state.tables.campaigns[0].status = "paused";

    const resumed = await worker.startAutomation(AUTO_ID, CLIENT_A);
    expect(resumed).toEqual({ ok: true, phase: "dispatching" });
    expect(row.scraped_count).toBe(24);
    expect(row.scrape_max_leads).toBe(24);
    expect((row.scrape_filters as Row)._capturedLeadIds).not.toContain(126);
    expect((row.scrape_filters as Row)._rejectedLeadIds).toContain(125);
    expect(state.startCampaign).toHaveBeenCalledTimes(2);
  });

  it("com _captureClosedEarly=true, se pré-validação WhatsApp rejeitar todos os leads (24 -> 0), marca erro limpo sem voltar para scraping", async () => {
    const row = seedScrapingAutomation(3, 30);
    state.checkWhatsAppNumbersDetailed.mockImplementation(async (phones: string[]) =>
      Object.fromEntries(phones.map((phone) => [phone, { exists: false }])),
    );

    const res = await worker.advanceAutomationToDispatch(AUTO_ID, CLIENT_A);

    expect(res).toEqual({
      ok: false,
      error: "Nenhum dos leads captados passou na validação final do canal para disparo.",
    });
    expect(row.status).toBe("error");
    expect(row.phase).toBe("error");
    expect(state.tables.campaigns).toHaveLength(0);
    expect(state.startCampaign).not.toHaveBeenCalled();
    expect(state.startScraperRun).not.toHaveBeenCalled();
  });

  it("rejeita com 0 leads captados confirmados sem parar scraper nem criar campanha", async () => {
    const row = seedScrapingAutomation(0, 30);
    state.getScraperStatus.mockReturnValue({ isScraping: true, automationId: AUTO_ID });

    const res = await worker.advanceAutomationToDispatch(AUTO_ID, CLIENT_A);

    expect(res).toEqual({
      ok: false,
      error: "Ainda não há leads captados confirmados para iniciar o disparo.",
    });
    expect(row.phase).toBe("scraping");
    expect(row.scrape_max_leads).toBe(30);
    expect(state.stopScraper).not.toHaveBeenCalled();
    expect(state.tables.campaigns).toHaveLength(0);
    expect(state.startCampaign).not.toHaveBeenCalled();
  });

  it("rejeita quando já existe campaign_id ou quando já está em dispatching/following/done", async () => {
    seedScrapingAutomation(10, 30, { campaign_id: "camp-existing" });

    const withCampaign = await worker.advanceAutomationToDispatch(AUTO_ID, CLIENT_A);
    expect(withCampaign.ok).toBe(false);
    expect(withCampaign.error).toMatch(/campanha/i);
    expect(state.tables.campaigns).toHaveLength(0);

    state.tables.automations.length = 0;
    seedScrapingAutomation(10, 30, { phase: "dispatching" });
    const inDispatching = await worker.advanceAutomationToDispatch(AUTO_ID, CLIENT_A);
    expect(inDispatching.ok).toBe(false);
    expect(inDispatching.error).toMatch(/captação/i);
  });

  it("permite avançar automação pausada (ex.: após territory_exhausted) ou com erro recuperável na captação", async () => {
    const row = seedScrapingAutomation(
      8,
      30,
      { status: "paused", phase: "scraping" },
      {
        _captureAttemptId: null,
        _captureLastOutcome: "territory_exhausted",
        _captureTerritoryExhaustedAt: "2026-12-16T17:58:00.000Z",
      },
    );

    const res = await worker.advanceAutomationToDispatch(AUTO_ID, CLIENT_A);

    expect(res).toEqual({
      ok: true,
      phase: "dispatching",
      leadCount: 8,
      originalGoal: 30,
    });
    expect(row.scrape_max_leads).toBe(8);
    expect((row.scrape_filters as Row)._originalScrapeMaxLeads).toBe(30);
    expect((row.scrape_filters as Row)._captureLastOutcome).toBe("closed_early");
    expect(state.startCampaign).toHaveBeenCalledOnce();
  });

  it("permite avançar automação em status=error, phase=error com _resumePhase=scraping", async () => {
    const row = seedScrapingAutomation(
      5,
      30,
      { status: "error", phase: "error", last_error: "Falha temporária" },
      { _resumePhase: "scraping", _captureAttemptId: null },
    );

    const res = await worker.advanceAutomationToDispatch(AUTO_ID, CLIENT_A);

    expect(res).toEqual({
      ok: true,
      phase: "dispatching",
      leadCount: 5,
      originalGoal: 30,
    });
    expect(row.status).toBe("running");
    expect(row.last_error).toBeNull();
    expect(row.scrape_max_leads).toBe(5);
    expect((row.scrape_filters as Row)._originalScrapeMaxLeads).toBe(30);
    expect(state.startCampaign).toHaveBeenCalledOnce();
  });

  it("valida instância WhatsApp e template de disparo antes de avançar", async () => {
    seedScrapingAutomation(5, 30, { instance_name: "" });
    const noInstance = await worker.advanceAutomationToDispatch(AUTO_ID, CLIENT_A);
    expect(noInstance.ok).toBe(false);
    expect(noInstance.error).toMatch(/instância/i);

    state.tables.automations.length = 0;
    state.tables.leads_extraidos.length = 0;
    seedScrapingAutomation(5, 30, { dispatch_template: "   " });
    const noTemplate = await worker.advanceAutomationToDispatch(AUTO_ID, CLIENT_A);
    expect(noTemplate.ok).toBe(false);
    expect(noTemplate.error).toMatch(/template/i);
  });

  it("suporta canal Instagram (outreach_channel=instagram) sem instance_name WhatsApp", async () => {
    const row = seedScrapingAutomation(
      2,
      20,
      { instance_name: "" },
      { outreach_channel: "instagram" },
    );
    state.tables.leads_extraidos.forEach((l, idx) => {
      l.instagram = `https://www.instagram.com/clinica${idx + 1}/`;
    });

    const res = await worker.advanceAutomationToDispatch(AUTO_ID, CLIENT_A);

    expect(res).toEqual({
      ok: true,
      phase: "done",
      leadCount: 2,
      originalGoal: 20,
    });
    expect(row.status).toBe("completed");
    expect(state.enqueueInstagramDmLeads).toHaveBeenCalledOnce();
    expect(state.startCampaign).not.toHaveBeenCalled();
  });
});

describe("tickOne e startAutomation — tratamento limpo de territory_exhausted", () => {
  it("tickOne pausa a automação sem agendar retry infinito quando _captureLastOutcome === 'territory_exhausted'", async () => {
    const exhaustedAt = "2026-12-16T17:59:00.000Z";
    const row = seedScrapingAutomation(
      14,
      30,
      { status: "running", phase: "scraping" },
      {
        _captureAttemptId: null,
        _captureLeaseUntil: null,
        _captureRetryAt: null,
        _captureLastOutcome: "territory_exhausted",
        _captureTerritoryExhaustedAt: exhaustedAt,
      },
    );

    expect(await worker.tickAllAutomations()).toBe(1);

    expect(row.status).toBe("paused");
    expect(row.phase).toBe("scraping");
    expect(row.scraped_count).toBe(14);
    expect(row.scrape_max_leads).toBe(30);

    const filters = row.scrape_filters as Row;
    expect(filters._resumePhase).toBe("scraping");
    expect(filters._captureLastOutcome).toBe("territory_exhausted");
    expect(filters._captureTerritoryExhaustedAt).toBe(exhaustedAt);
    expect(filters._captureAttemptId).toBeNull();
    expect(filters._captureLeaseUntil).toBeNull();
    expect(filters._captureRetryAt).toBeNull();

    expect(state.startScraperRun).not.toHaveBeenCalled();
    expect(state.startCampaign).not.toHaveBeenCalled();
    expect(state.tables.automation_logs).toContainEqual(
      expect.objectContaining({
        level: "warning",
        message: expect.stringContaining("Avançar para disparo"),
      }),
    );

    // Próximos ticks não reexecutam nem entram em loop
    vi.advanceTimersByTime(10 * 60_000);
    expect(await worker.tickAllAutomations()).toBe(0);
    expect(state.startScraperRun).not.toHaveBeenCalled();
  });

  it("startAutomation limpa _captureLastOutcome e _captureTerritoryExhaustedAt para permitir nova tentativa manual", async () => {
    const row = seedScrapingAutomation(
      14,
      30,
      { status: "paused", phase: "scraping" },
      {
        _captureAttemptId: null,
        _captureLeaseUntil: null,
        _captureRetryAt: null,
        _captureLastOutcome: "territory_exhausted",
        _captureTerritoryExhaustedAt: "2026-12-16T17:59:00.000Z",
      },
    );

    const res = await worker.startAutomation(AUTO_ID, CLIENT_A);

    expect(res).toEqual({ ok: true, phase: "scraping" });
    expect(row.status).toBe("running");
    expect((row.scrape_filters as Row)._captureLastOutcome).toBeNull();
    expect((row.scrape_filters as Row)._captureTerritoryExhaustedAt).toBeNull();
    expect(state.startScraperRun).toHaveBeenCalledOnce();
    expect(state.startScraperRun).toHaveBeenCalledWith(
      expect.objectContaining({
        automation_id: AUTO_ID,
        client_id: CLIENT_A,
        maxLeads: 16,
      }),
    );
  });
});
