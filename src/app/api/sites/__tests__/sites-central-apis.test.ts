import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest, NextResponse } from "next/server";
import { hasRealWhatsApp, validateGoogleMapsUrl } from "@/lib/sites/sites-auth";

const CLIENT_A = "00000000-0000-0000-0000-000000000001";
const CLIENT_B = "00000000-0000-0000-0000-000000000002";
const AUTO_A = "11111111-1111-4111-8111-111111111111";
const AUTO_B = "22222222-2222-4222-8222-222222222222";
const ORIGIN = "https://painel.example.com";

type Row = Record<string, unknown>;

const mocks = vi.hoisted(() => ({
  authResult: {
    ok: true as boolean,
    clientId: "00000000-0000-0000-0000-000000000001",
    isAdmin: true,
    impersonating: false,
    claims: {
      clientId: "00000000-0000-0000-0000-000000000001",
      actorId: "00000000-0000-0000-0000-000000000001",
      sessionId: "sess-1",
      isAdmin: true,
      impersonating: false,
      features: { sites: true, prospeccao_sites: true } as Record<string, boolean>,
    },
    response: undefined as NextResponse | undefined,
  },
  tables: {} as Record<string, Row[]>,
  selectedColumns: [] as Array<{ table: string; columns: string }>,
  orFilters: [] as Array<{ table: string; expr: string }>,
  operationLog: [] as string[],
  nextInsertId: 900,
  aiKeys: {
    gemini: "gem-test-key" as string | null,
    openrouter: "or-test-key" as string | null,
    openrouterKeys: ["or-test-key"] as string[],
    gatewayBaseUrl: null as string | null,
    gatewayApiKey: null as string | null,
    gatewayFallbackModel: null as string | null,
    gatewayEndpoints: [] as Array<{
      id: string;
      label: string;
      baseUrl: string;
      apiKey: string | null;
    }>,
    aiCombos: [] as unknown[],
    nvidia: null as string | null,
    nvidiaAccounts: [] as Array<{ id: string; label: string; apiKey: string }>,
    defaultAiModel: "openrouter:anthropic/claude-sonnet-4" as string | null,
  },
  workerHealth: {
    state: "online" as "online" | "degraded" | "offline",
    ageSeconds: 12 as number | null,
    hints: [] as string[],
    heartbeat: {
      workerId: "worker-1",
      hostname: "vps-1",
      pid: 4242,
      startedAt: "2026-12-08T00:00:00.000Z",
      updatedAt: "2026-12-08T05:00:00.000Z",
      uptimeSec: 18000,
      memFreeMb: 2048,
      memTotalMb: 4096,
      rssMb: 210,
      currentLeadId: null as string | number | null,
      vercelConfigured: true,
      preflight: {
        ok: true,
        opencode: { ok: true, version: "1.2.3", path: "/usr/local/bin/opencode" },
        impeccable: { ok: true, engineVersion: "2.0.0", path: "/app/.opencode/skills/impeccable" },
        chromium: { ok: true, path: "/usr/bin/chromium" },
      },
    },
  },
  readAutonomousWorkerHealth: vi.fn(),
  patchLeadBusinessDetails: vi.fn(),
  resolveOrBackfillPreviewZipDownload: vi.fn(),
  deliverApprovedPreviewToLead: vi.fn(),
  cancelSitePreviewJob: vi.fn(),
  retryOrRegenerateSitePreview: vi.fn(),
  deleteOrClearSitePreview: vi.fn(),
  requestSitePreviewEdit: vi.fn(),
  rollbackSitePreviewVersion: vi.fn(),
  executeOpenCodeBridgeChat: vi.fn(),
  invalidateAgentConfigCache: vi.fn(),
  getPreviewTrackRecord: vi.fn(),
}));

vi.mock("@/lib/tenant", () => ({
  requireClientId: vi.fn(async () => {
    if (!mocks.authResult.ok) {
      return {
        ok: false,
        response:
          mocks.authResult.response ??
          NextResponse.json({ error: "Não autenticado" }, { status: 401 }),
      };
    }
    return {
      ok: true,
      clientId: mocks.authResult.clientId,
      isAdmin: mocks.authResult.isAdmin,
      impersonating: mocks.authResult.impersonating,
      claims: mocks.authResult.claims,
    };
  }),
}));

vi.mock("@/lib/ai-keys", () => ({
  EMPTY_KEYS: {
    gemini: null,
    openrouter: null,
    openrouterKeys: [],
    gatewayBaseUrl: null,
    gatewayApiKey: null,
    gatewayFallbackModel: null,
    gatewayEndpoints: [],
    aiCombos: [],
    nvidia: null,
    nvidiaAccounts: [],
    defaultAiModel: null,
  },
  getAiKeys: vi.fn(async () => mocks.aiKeys),
}));

vi.mock("@/lib/agent-config-cache", () => ({
  invalidateAgentConfigCache: mocks.invalidateAgentConfigCache,
}));

vi.mock("@/lib/preview-tracking", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/preview-tracking")>();
  return {
    ...actual,
    getPreviewTrackRecord: mocks.getPreviewTrackRecord,
  };
});

vi.mock("@/lib/sites/worker-telemetry", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/sites/worker-telemetry")>();
  return {
    ...actual,
    readAutonomousWorkerHealth: mocks.readAutonomousWorkerHealth,
    patchLeadBusinessDetails: mocks.patchLeadBusinessDetails,
  };
});

vi.mock("@/lib/sites/preview-archive", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/sites/preview-archive")>();
  return {
    ...actual,
    resolveOrBackfillPreviewZipDownload: mocks.resolveOrBackfillPreviewZipDownload,
  };
});

vi.mock("@/lib/sites/autonomous-worker-engine", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/sites/autonomous-worker-engine")>();
  return {
    ...actual,
    deliverApprovedPreviewToLead: mocks.deliverApprovedPreviewToLead,
    cancelSitePreviewJob: mocks.cancelSitePreviewJob,
    retryOrRegenerateSitePreview: mocks.retryOrRegenerateSitePreview,
    deleteOrClearSitePreview: mocks.deleteOrClearSitePreview,
    requestSitePreviewEdit: mocks.requestSitePreviewEdit,
    rollbackSitePreviewVersion: mocks.rollbackSitePreviewVersion,
  };
});

vi.mock("@/lib/sites/opencode-bridge", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/sites/opencode-bridge")>();
  return {
    ...actual,
    executeOpenCodeBridgeChat: mocks.executeOpenCodeBridgeChat,
  };
});

vi.mock("@/lib/supabase_admin", () => {
  function createQuery(table: string) {
    type FilterFn = (row: Row) => boolean;
    const filters: FilterFn[] = [];
    let mode: "select" | "update" | "insert" | "upsert" = "select";
    let mutationPayload: Row | null = null;
    let upsertConflictKey = "id";
    let isSingle = false;
    let isMaybeSingle = false;
    let orderCol: string | null = null;
    let orderAsc = true;
    let limitNum: number | null = null;

    const execute = (): { data: unknown; error: null } => {
      const list = mocks.tables[table] ?? [];

      if (mode === "insert" && mutationPayload) {
        mocks.operationLog.push(`insert:${table}`);
        const newRow: Row = {
          id: mutationPayload.id ?? mocks.nextInsertId++,
          created_at: "2026-12-08T05:00:00.000Z",
          ...mutationPayload,
        };
        mocks.tables[table] = [...list, newRow];
        return { data: isSingle || isMaybeSingle ? newRow : [newRow], error: null };
      }

      if (mode === "upsert" && mutationPayload) {
        mocks.operationLog.push(`upsert:${table}`);
        const matchVal = mutationPayload[upsertConflictKey];
        const idx = list.findIndex((r) => r[upsertConflictKey] === matchVal);
        let saved: Row;
        if (idx >= 0) {
          saved = { ...list[idx], ...mutationPayload };
          const copy = [...list];
          copy[idx] = saved;
          mocks.tables[table] = copy;
        } else {
          saved = { ...mutationPayload };
          mocks.tables[table] = [...list, saved];
        }
        return { data: isSingle || isMaybeSingle ? saved : [saved], error: null };
      }

      if (mode === "update" && mutationPayload) {
        mocks.operationLog.push(`update:${table}`);
        const updated: Row[] = [];
        mocks.tables[table] = list.map((row) => {
          if (filters.every((fn) => fn(row))) {
            const next = { ...row, ...mutationPayload };
            updated.push(next);
            return next;
          }
          return row;
        });
        return {
          data: isSingle || isMaybeSingle ? (updated[0] ?? null) : updated,
          error: null,
        };
      }

      let rows = list.filter((row) => filters.every((fn) => fn(row)));
      if (orderCol) {
        const col = orderCol;
        rows = [...rows].sort((a, b) => {
          const av = String(a[col] ?? "");
          const bv = String(b[col] ?? "");
          if (av === bv) return 0;
          return orderAsc ? (av < bv ? -1 : 1) : av > bv ? -1 : 1;
        });
      }
      if (limitNum !== null) {
        rows = rows.slice(0, limitNum);
      }

      if (isMaybeSingle || isSingle) {
        return { data: rows[0] ?? null, error: null };
      }
      return { data: rows, error: null };
    };

    const query: Record<string, unknown> = {
      select(columns: string) {
        mocks.selectedColumns.push({ table, columns });
        return query;
      },
      update(payload: Row) {
        mode = "update";
        mutationPayload = payload;
        return query;
      },
      insert(payload: Row) {
        mode = "insert";
        mutationPayload = payload;
        return query;
      },
      upsert(payload: Row, opts?: { onConflict?: string }) {
        mode = "upsert";
        mutationPayload = payload;
        upsertConflictKey = opts?.onConflict || "id";
        return query;
      },
      eq(col: string, val: unknown) {
        filters.push((row) => row[col] === val);
        return query;
      },
      in(col: string, vals: unknown[]) {
        const set = new Set(vals);
        filters.push((row) => set.has(row[col]));
        return query;
      },
      not(col: string, op: string, val: unknown) {
        if (op === "is" && val === null) {
          filters.push((row) => row[col] !== null && row[col] !== undefined);
        }
        return query;
      },
      or(expr: string) {
        mocks.orFilters.push({ table, expr });
        const parts = expr.split(",");
        filters.push((row) =>
          parts.some((part) => {
            const match = /^([^.]+)\.ilike\.%(.*)%$/.exec(part.trim());
            if (!match) return false;
            const [, field, term] = match;
            return String(row[field] ?? "")
              .toLowerCase()
              .includes(term.toLowerCase());
          }),
        );
        return query;
      },
      order(col: string, opts?: { ascending?: boolean }) {
        orderCol = col;
        orderAsc = opts?.ascending !== false;
        return query;
      },
      limit(n: number) {
        limitNum = n;
        return query;
      },
      maybeSingle() {
        isMaybeSingle = true;
        return query;
      },
      single() {
        isSingle = true;
        return query;
      },
      then(
        onFulfilled?: ((value: unknown) => unknown) | null,
        onRejected?: ((reason: unknown) => unknown) | null,
      ) {
        return Promise.resolve(execute()).then(onFulfilled ?? undefined, onRejected ?? undefined);
      },
    };

    return query;
  }

  return {
    supabaseAdmin: {
      from: (table: string) => createQuery(table),
    },
  };
});

import { requireSitesAdmin } from "@/lib/sites/sites-auth";
import { GET as getSettings, PATCH as patchSettings } from "../settings/route";
import { POST as postTestModel } from "../test-model/route";
import { GET as getPreviews } from "../previews/route";
import {
  GET as getPreviewDetail,
  POST as postPreviewAction,
  DELETE as deletePreview,
} from "../previews/[leadId]/route";
import { POST as postGeneratePreview } from "../previews/generate/route";
import { POST as postDeliverPreview } from "../previews/[leadId]/deliver/route";
import { GET as getPreviewZip } from "../previews/[leadId]/zip/route";

function makeReq(
  path: string,
  init?: {
    method?: string;
    headers?: Record<string, string>;
    body?: unknown;
  },
): NextRequest {
  const method = init?.method ?? "GET";
  const headers: Record<string, string> = {
    ...(method !== "GET" && method !== "HEAD" ? { origin: ORIGIN } : {}),
    ...(init?.body !== undefined ? { "content-type": "application/json" } : {}),
    ...(init?.headers ?? {}),
  };

  return new NextRequest(`${ORIGIN}${path}`, {
    method,
    headers,
    body: init?.body !== undefined ? JSON.stringify(init.body) : undefined,
  });
}

describe("Central Sites IA APIs", () => {
  beforeEach(() => {
    process.env.VERCEL_TOKEN = "vercel-token-test";
    mocks.authResult = {
      ok: true,
      clientId: CLIENT_A,
      isAdmin: true,
      impersonating: false,
      claims: {
        clientId: CLIENT_A,
        actorId: CLIENT_A,
        sessionId: "sess-1",
        isAdmin: true,
        impersonating: false,
        features: { sites: true, prospeccao_sites: true },
      },
      response: undefined,
    };

    mocks.selectedColumns = [];
    mocks.orFilters = [];
    mocks.operationLog = [];
    mocks.nextInsertId = 900;

    mocks.tables = {
      website_settings: [
        {
          id: 1,
          value: {
            creative_prompt: "Preservar este campo legado",
            max_sites: 25,
            autonomous_build_model: "openrouter:anthropic/claude-sonnet-4",
            autonomous_repair_model: "",
            autonomous_qa_model: "gemini-2.5-flash",
          },
          updated_at: "2026-12-08T01:00:00.000Z",
        },
      ],
      app_settings: [
        {
          key: `preview_kit_config:${CLIENT_A}`,
          value: JSON.stringify({
            defaultTtlHours: 72,
            watermarkEnabled: true,
            customBaseUrl: "https://previas.agencia.com.br",
            watermarkText: "TEXTO PRESERVADO",
          }),
        },
        {
          key: `site_preview_enabled:${AUTO_A}`,
          value: "true",
        },
      ],
      agent_settings: [
        {
          id: 10,
          client_id: CLIENT_A,
          name: "Sarah Closer",
          options: {
            site_preview_auto_detect: true,
            site_preview_confirm_before_link: true,
            site_preview_eval_model: "gemini-2.5-flash",
            site_preview_build_model: "",
            other_preserved_flag: "keep-me",
          },
        },
        {
          id: 20,
          client_id: CLIENT_B,
          name: "Agente Outro Tenant",
          options: {},
        },
      ],
      channel_connections: [
        {
          client_id: CLIENT_A,
          agent_id: 10,
          instance_name: "sdr-principal",
          status: "open",
        },
      ],
      automations: [
        {
          id: AUTO_A,
          client_id: CLIENT_A,
          name: "Prospecção Barbearias",
          status: "running",
          scrape_filters: { _source: "prospeccao-sites" },
          site_generation_enabled: false,
          created_at: "2026-12-07T10:00:00.000Z",
        },
        {
          id: AUTO_B,
          client_id: CLIENT_B,
          name: "Automação Tenant B",
          status: "running",
          scrape_filters: {},
          site_generation_enabled: true,
          created_at: "2026-12-07T10:00:00.000Z",
        },
      ],
      leads_extraidos: [
        {
          id: 101,
          client_id: CLIENT_A,
          nome_negocio: "Barbearia Imperial",
          ramo_negocio: "Barbearia",
          telefone: "11999998888",
          remoteJid: "5511999998888@s.whatsapp.net",
          endereco: "Rua das Flores, 100",
          maps_url: "https://www.google.com/maps/place/Barbearia+Imperial",
          previa_status: "PREVIA_PRONTA",
          link_previa: "https://previas.agencia.com.br/p/barbearia-imperial-tok1",
          previa_qa_score: 94,
          previa_qa_report: {
            passed: true,
            score: 94,
            screenshotBase64: "DATA_HUGE_ROOT_SCREENSHOT",
            http: { status: 200, responseTimeMs: 120, ok: true },
            dom: {
              totalImages: 6,
              brokenImages: [],
              whatsappLinks: ["https://wa.me/5511999998888"],
              hasHorizontalOverflow: false,
              title: "Barbearia Imperial",
              hasH1: true,
            },
            geometry: {
              desktop: { viewport: "desktop", ok: true, violations: [], screenshotBase64: "HUGE_DESKTOP" },
              mobile: { viewport: "mobile", ok: true, violations: [], screenshotBase64: "HUGE_MOBILE" },
            },
            css: { valid: true, errors: [] },
            critique: {
              score: 94,
              summary: "Visual excelente e fiel à marca.",
              strengths: ["Tipografia forte"],
              weaknesses: [],
            },
          },
          previa_error: null,
          previa_tentativas: 1,
          previa_solicitada_em: "2026-12-08T02:00:00.000Z",
          previa_pronta_em: "2026-12-08T02:05:00.000Z",
          previa_ping_enviado_em: null,
          previa_link_enviado_em: null,
          business_details: {
            preview_job: {
              origin: "manual",
              testMode: true,
              modelUsed: "openrouter:anthropic/claude-sonnet-4",
              current_stage: "whatsapp_delivery",
              stages: {
                maps_photos: { status: "done" },
                qa_audit: { status: "done" },
                whatsapp_delivery: { status: "skipped", meta: { mode: "test_skip" } },
              },
            },
            preview_deployment: {
              provider: "vercel",
              deploymentId: "dpl_101",
              projectName: "barbearia-imperial",
              targetUrl: "https://barbearia-imperial.vercel.app",
              buildStage: "preview",
              token: "barbearia-imperial-tok1",
              trackedUrl: "https://previas.agencia.com.br/p/barbearia-imperial-tok1",
              createdAt: "2026-12-08T02:05:00.000Z",
              expiresAt: "2026-12-11T02:05:00.000Z",
            },
            preview_brand: {
              logoFound: true,
              logoFileName: "logo.png",
              logoTreatment: "bare",
              logoConfidence: 0.96,
              logoDataUrl: "data:image/png;base64,SMALL_LOGO_THUMB",
              mode: "dark",
              source: "logo",
              seedHex: "#c89b3c",
              swatches: ["#12100e", "#c89b3c", "#f5efe6"],
              tokens: {
                canvas: "#12100e",
                elevated: "#1b1815",
                inkPrimary: "#f5efe6",
                inkSecondary: "#c2b8a9",
                accentPrimary: "#c89b3c",
                accentHover: "#d8ae50",
                inkOnAccent: "#12100e",
              },
              wcagPasses: true,
            },
            preview_archive: {
              bucket: "site-previews-zips",
              path: `${CLIENT_A}/lead-101/v1.zip`,
              fileName: "barbearia-imperial.zip",
              sizeBytes: 245000,
              sha256: "abc123",
              filesCount: 8,
              photosCount: 5,
              createdAt: "2026-12-08T02:04:50.000Z",
              source: "worker_upload",
            },
            preview_history: [
              {
                attempt: 1,
                status: "ready",
                finishedAt: "2026-12-08T02:05:00.000Z",
                qaScore: 94,
                screenshotBase64: "SHOULD_BE_STRIPPED",
              },
            ],
          },
          updated_at: "2026-12-08T02:05:00.000Z",
          created_at: "2026-12-08T01:50:00.000Z",
        },
        {
          id: 102,
          client_id: CLIENT_A,
          nome_negocio: "Clínica Sem WhatsApp",
          ramo_negocio: "Odontologia",
          telefone: null,
          remoteJid: "test-preview-1700000@local",
          previa_status: "EXECUTANDO_OPENCODE",
          link_previa: null,
          previa_qa_score: null,
          previa_error: null,
          previa_tentativas: 1,
          business_details: {
            preview_job: {
              origin: "manual",
              testMode: true,
              current_stage: "opencode",
            },
          },
          updated_at: "2026-12-08T03:00:00.000Z",
          created_at: "2026-12-08T02:55:00.000Z",
        },
        {
          id: 202,
          client_id: CLIENT_B,
          nome_negocio: "Empresa Secreta Tenant B",
          ramo_negocio: "Advocacia",
          telefone: "21988887777",
          remoteJid: "5521988887777@s.whatsapp.net",
          previa_status: "PREVIA_PRONTA",
          link_previa: "https://tenant-b.vercel.app",
          business_details: {},
          updated_at: "2026-12-08T04:00:00.000Z",
          created_at: "2026-12-08T03:50:00.000Z",
        },
      ],
    };

    mocks.readAutonomousWorkerHealth.mockResolvedValue(mocks.workerHealth);
    mocks.patchLeadBusinessDetails.mockImplementation(
      async (
        leadId: number | string,
        clientId: string,
        mutator: (current: Row) => Row,
      ) => {
        mocks.operationLog.push(`patchLeadBusinessDetails:${leadId}`);
        const leads = mocks.tables.leads_extraidos ?? [];
        const target = leads.find((l) => l.id === Number(leadId) && l.client_id === clientId);
        if (!target) return null;
        const current = (target.business_details as Row) ?? {};
        const next = mutator(current);
        target.business_details = next;
        return next;
      },
    );
    mocks.resolveOrBackfillPreviewZipDownload.mockResolvedValue({
      ok: true,
      status: 200,
      downloadUrl: "https://storage.supabase.co/signed/barbearia-imperial.zip?token=xyz",
      fileName: "barbearia-imperial.zip",
      sizeBytes: 245000,
      filesCount: 8,
      photosCount: 5,
      source: "worker_upload",
      archive: {
        bucket: "site-previews-zips",
        path: `${CLIENT_A}/lead-101/v1.zip`,
        fileName: "barbearia-imperial.zip",
        sizeBytes: 245000,
        sha256: "abc123",
        filesCount: 8,
        photosCount: 5,
        createdAt: "2026-12-08T02:04:50.000Z",
        source: "worker_upload",
      },
    });
    mocks.deliverApprovedPreviewToLead.mockResolvedValue({
      ok: true,
      status: 200,
      mode: "ping",
      message: "Ping enviado com sucesso no WhatsApp.",
      instanceName: "sdr-principal",
    });
    mocks.cancelSitePreviewJob.mockResolvedValue({
      ok: true,
      status: 200,
      previaStatus: "PREVIA_CANCELADA",
      alreadyCancelled: false,
      message: "Geração cancelada pelo operador.",
    });
    mocks.retryOrRegenerateSitePreview.mockResolvedValue({
      ok: true,
      status: 200,
      leadId: 101,
      runId: "11111111-1111-4111-8111-111111111111",
      previaStatus: "PREVIA_SOLICITADA",
      testMode: true,
      hasWhatsApp: true,
      overrideModel: "gemini-2.5-pro",
      requestedAt: "2026-12-10T10:00:00.000Z",
      message: "Nova tentativa enfileirada com sucesso.",
    });
    mocks.deleteOrClearSitePreview.mockResolvedValue({
      ok: true,
      status: 200,
      deletedRow: false,
      cleanedExternal: {
        storageRemovedCount: 1,
        vercelTakenDown: true,
        trackingRemoved: true,
        scheduledDeliveriesCancelled: 0,
        localBackupRemoved: true,
      },
      message: "Prévia removida mantendo o lead intacto no CRM.",
    });
    mocks.executeOpenCodeBridgeChat.mockResolvedValue({
      ok: true,
      stream: false,
      status: 200,
      json: { choices: [{ message: { content: "OK" } }] },
      headers: {},
      provider: "OpenRouter",
      providerLabel: "OpenRouter",
      model: "anthropic/claude-sonnet-4",
      modelUsed: "openrouter:anthropic/claude-sonnet-4",
      modelRef: "openrouter:anthropic/claude-sonnet-4",
    });
    mocks.getPreviewTrackRecord.mockResolvedValue(null);
  });

  describe("requireSitesAdmin — Auth, Impersonation, Feature Gate & CSRF", () => {
    it("retorna 401 com Cache-Control private, no-store quando não autenticado", async () => {
      mocks.authResult.ok = false;
      const res = await getSettings(makeReq("/api/sites/settings"));
      expect(res.status).toBe(401);
      expect(res.headers.get("cache-control")).toBe("private, no-store");
    });

    it("bloqueia não-admin com 403", async () => {
      mocks.authResult.isAdmin = false;
      mocks.authResult.claims.isAdmin = false;
      const res = await getSettings(makeReq("/api/sites/settings"));
      expect(res.status).toBe(403);
      expect(res.headers.get("cache-control")).toBe("private, no-store");
    });

    it("bloqueia sessão em impersonation com 403", async () => {
      mocks.authResult.isAdmin = true;
      mocks.authResult.impersonating = true;
      mocks.authResult.claims.impersonating = true;
      const res = await getPreviews(makeReq("/api/sites/previews"));
      expect(res.status).toBe(403);
    });

    it("bloqueia mutação cross-site (sec-fetch-site: cross-site) com 403", async () => {
      const req = makeReq("/api/sites/settings", {
        method: "PATCH",
        headers: { "sec-fetch-site": "cross-site", origin: ORIGIN },
        body: { previewKit: { watermarkEnabled: false } },
      });
      const res = await patchSettings(req);
      expect(res.status).toBe(403);
    });

    it("bloqueia mutação com origin divergente com 403", async () => {
      const req = makeReq("/api/sites/previews/generate", {
        method: "POST",
        headers: { origin: "https://atacante.evil" },
        body: { mode: "existing_lead", leadId: 101 },
      });
      const res = await postGeneratePreview(req);
      expect(res.status).toBe(403);
    });

    it("permite mutação atrás de reverse proxy quando Origin bate com x-forwarded-host/proto ou NEXT_PUBLIC_APP_URL", async () => {
      const proxiedReq = new NextRequest("http://0.0.0.0:3000/api/sites/previews/generate", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: "https://sistema-sdr.ridnii.easypanel.host",
          "x-forwarded-host": "sistema-sdr.ridnii.easypanel.host",
          "x-forwarded-proto": "https",
        },
        body: JSON.stringify({ mode: "existing_lead", leadId: 101 }),
      });
      const res = await postGeneratePreview(proxiedReq);
      expect(res.status).toBe(200);

      const prevAppUrl = process.env.NEXT_PUBLIC_APP_URL;
      process.env.NEXT_PUBLIC_APP_URL = "https://sistema-sdr.ridnii.easypanel.host";
      try {
        const appUrlReq = new NextRequest("http://127.0.0.1:3000/api/sites/previews/generate", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            origin: "https://sistema-sdr.ridnii.easypanel.host",
          },
          body: JSON.stringify({ mode: "existing_lead", leadId: 101 }),
        });
        const resAppUrl = await postGeneratePreview(appUrlReq);
        expect(resAppUrl.status).toBe(200);
      } finally {
        if (prevAppUrl === undefined) delete process.env.NEXT_PUBLIC_APP_URL;
        else process.env.NEXT_PUBLIC_APP_URL = prevAppUrl;
      }
    });

    it("respeita feature gate sites/prospeccao_sites quando requireSitesAdmin é chamado", async () => {
      const auth = await requireSitesAdmin(makeReq("/api/sites/settings"));
      expect(auth.ok).toBe(true);
    });
  });

  describe("GET & PATCH /api/sites/settings", () => {
    it("retorna models, resolvedModels, previewKit, workerHealth, integrations, agents e automations isolados por tenant", async () => {
      const res = await getSettings(makeReq("/api/sites/settings"));
      expect(res.status).toBe(200);
      expect(res.headers.get("cache-control")).toBe("private, no-store");

      const data = await res.json();
      expect(data.ok).toBe(true);
      expect(data.models).toEqual({
        autonomous_build_model: "openrouter:anthropic/claude-sonnet-4",
        autonomous_repair_model: "",
        autonomous_qa_model: "gemini-2.5-flash",
      });
      expect(data.resolvedModels.build).toBe("openrouter:anthropic/claude-sonnet-4");
      expect(data.resolvedModels.qa).toBe("gemini-2.5-flash");
      expect(data.resolvedModels.compatible).toBe(true);
      expect(data.previewKit).toEqual({
        ttlHours: 72,
        watermarkEnabled: true,
        customBaseUrl: "https://previas.agencia.com.br",
      });
      expect(data.integrations.aiProviders.configured).toBe(true);
      expect(data.integrations.aiProviders.labels).toEqual(
        expect.arrayContaining(["OpenRouter", "Gemini"]),
      );
      expect(data.integrations.vercel.configured).toBe(true);
      expect(data.integrations.opencode.ok).toBe(true);
      expect(data.integrations.impeccable.ok).toBe(true);
      expect(data.integrations.chromium.ok).toBe(true);

      // Somente agentes e automações do CLIENT_A (nunca CLIENT_B)
      expect(data.agents).toHaveLength(1);
      expect(data.agents[0]).toMatchObject({
        id: 10,
        name: "Sarah Closer",
        instanceName: "sdr-principal",
        sitePreviewAutoDetect: true,
        sitePreviewConfirmBeforeLink: true,
      });
      expect(data.automations).toHaveLength(1);
      expect(data.automations[0]).toEqual({
        id: AUTO_A,
        name: "Prospecção Barbearias",
        isProspeccaoSites: true,
        previewEnabled: true, // override explícito em app_settings
        status: "running",
      });
    });

    it("PATCH models preserva outras chaves JSONB em website_settings(id=1) e bloqueia modelo incompatível", async () => {
      const badRes = await patchSettings(
        makeReq("/api/sites/settings", {
          method: "PATCH",
          body: { models: { autonomous_build_model: "gateway:deepseek-chat" } },
        }),
      );
      expect(badRes.status).toBe(400);

      const okRes = await patchSettings(
        makeReq("/api/sites/settings", {
          method: "PATCH",
          body: {
            models: {
              autonomous_repair_model: "openrouter:openai/gpt-4.1",
            },
          },
        }),
      );
      expect(okRes.status).toBe(200);
      const savedValue = mocks.tables.website_settings[0].value as Record<string, unknown>;
      expect(savedValue.creative_prompt).toBe("Preservar este campo legado");
      expect(savedValue.max_sites).toBe(25);
      expect(savedValue.autonomous_build_model).toBe("openrouter:anthropic/claude-sonnet-4");
      expect(savedValue.autonomous_repair_model).toBe("openrouter:openai/gpt-4.1");
    });

    it("PATCH previewKit valida ttlHours e customBaseUrl estritamente", async () => {
      const badTtl = await patchSettings(
        makeReq("/api/sites/settings", {
          method: "PATCH",
          body: { previewKit: { ttlHours: 48 } },
        }),
      );
      expect(badTtl.status).toBe(400);

      const badUrlPath = await patchSettings(
        makeReq("/api/sites/settings", {
          method: "PATCH",
          body: { previewKit: { customBaseUrl: "https://previas.agencia.com.br/caminho" } },
        }),
      );
      expect(badUrlPath.status).toBe(400);

      const badUrlCreds = await patchSettings(
        makeReq("/api/sites/settings", {
          method: "PATCH",
          body: { previewKit: { customBaseUrl: "https://user:pass@previas.agencia.com.br" } },
        }),
      );
      expect(badUrlCreds.status).toBe(400);

      const okRes = await patchSettings(
        makeReq("/api/sites/settings", {
          method: "PATCH",
          body: {
            previewKit: {
              ttlHours: 0,
              watermarkEnabled: false,
              customBaseUrl: "https://sites.minhaagencia.com.br/",
            },
          },
        }),
      );
      expect(okRes.status).toBe(200);
      const body = await okRes.json();
      expect(body.previewKit).toEqual({
        ttlHours: 0,
        watermarkEnabled: false,
        customBaseUrl: "https://sites.minhaagencia.com.br",
      });
    });

    it("PATCH agentToggle e automationToggle isolam estritamente por client_id", async () => {
      const crossAgent = await patchSettings(
        makeReq("/api/sites/settings", {
          method: "PATCH",
          body: { agentToggle: { agentId: 20, sitePreviewAutoDetect: true } },
        }),
      );
      expect(crossAgent.status).toBe(404);

      const crossAuto = await patchSettings(
        makeReq("/api/sites/settings", {
          method: "PATCH",
          body: { automationToggle: { automationId: AUTO_B, previewEnabled: true } },
        }),
      );
      expect(crossAuto.status).toBe(404);

      const okAgent = await patchSettings(
        makeReq("/api/sites/settings", {
          method: "PATCH",
          body: {
            agentToggle: { agentId: 10, sitePreviewConfirmBeforeLink: false },
            automationToggle: { automationId: AUTO_A, previewEnabled: false },
          },
        }),
      );
      expect(okAgent.status).toBe(200);
      expect(mocks.invalidateAgentConfigCache).toHaveBeenCalledWith(10);
      const updatedOpts = mocks.tables.agent_settings[0].options as Record<string, unknown>;
      expect(updatedOpts.other_preserved_flag).toBe("keep-me");
      expect(updatedOpts.site_preview_confirm_before_link).toBe(false);

      const autoSetting = mocks.tables.app_settings.find(
        (r) => r.key === `site_preview_enabled:${AUTO_A}`,
      );
      expect(autoSetting?.value).toBe("false");
    });
  });

  describe("POST /api/sites/test-model", () => {
    it("rejeita modelo incompatível com OpenCode (gateway:deepseek-chat)", async () => {
      const res = await postTestModel(
        makeReq("/api/sites/test-model", {
          method: "POST",
          body: { modelRef: "gateway:deepseek-chat", role: "build" },
        }),
      );
      expect(res.status).toBe(400);
      const data = await res.json();
      expect(data.ok).toBe(false);
      expect(data.hint).toBeTruthy();
      expect(mocks.executeOpenCodeBridgeChat).not.toHaveBeenCalled();
    });

    it("envia micro PNG 1x1 válida quando role === 'qa' e reporta supportsVision: true", async () => {
      const res = await postTestModel(
        makeReq("/api/sites/test-model", {
          method: "POST",
          body: { modelRef: "gemini-2.5-flash", role: "qa" },
        }),
      );
      expect(res.status).toBe(200);
      const data = await res.json();
      expect(data.ok).toBe(true);
      expect(data.supportsVision).toBe(true);
      expect(typeof data.latencyMs).toBe("number");

      const [payload, opts] = mocks.executeOpenCodeBridgeChat.mock.calls[0];
      expect(payload.max_tokens).toBe(32);
      expect(opts.resolvedModelRef).toBe("gemini-2.5-flash");
      expect(opts.signal).toBeInstanceOf(AbortSignal);
      const serialized = JSON.stringify(payload.messages);
      expect(serialized).toContain("data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=");
    });

    it("traduz erros 401, 404 e falha de visão para mensagens humanas em PT-BR", async () => {
      mocks.executeOpenCodeBridgeChat.mockResolvedValueOnce({
        ok: false,
        stream: false,
        status: 401,
        providerLabel: "OpenRouter",
        modelUsed: "openrouter:anthropic/claude-sonnet-4",
        error: "Unauthorized: Invalid API key",
      });
      const r401 = await (
        await postTestModel(
          makeReq("/api/sites/test-model", {
            method: "POST",
            body: { modelRef: "openrouter:anthropic/claude-sonnet-4", role: "build" },
          }),
        )
      ).json();
      expect(r401.ok).toBe(false);
      expect(r401.error.toLowerCase()).toContain("chave");
      expect(r401.hint).toContain("Configurações");

      mocks.executeOpenCodeBridgeChat.mockResolvedValueOnce({
        ok: false,
        stream: false,
        status: 404,
        providerLabel: "OpenRouter",
        modelUsed: "openrouter:old/model",
        error: "Model not found",
      });
      const r404 = await (
        await postTestModel(
          makeReq("/api/sites/test-model", {
            method: "POST",
            body: { modelRef: "openrouter:old/model", role: "repair" },
          }),
        )
      ).json();
      expect(r404.ok).toBe(false);
      expect(r404.error.toLowerCase()).toContain("descontinuado");

      mocks.executeOpenCodeBridgeChat.mockResolvedValueOnce({
        ok: false,
        stream: false,
        status: 400,
        providerLabel: "OpenRouter",
        modelUsed: "openrouter:text-only/model",
        error: "Model does not support image input",
      });
      const rVision = await (
        await postTestModel(
          makeReq("/api/sites/test-model", {
            method: "POST",
            body: { modelRef: "openrouter:text-only/model", role: "qa" },
          }),
        )
      ).json();
      expect(rVision.ok).toBe(false);
      expect(rVision.hint.toLowerCase()).toContain("multimodal");
    });

    it("role === 'general' valida Tools + Visão em 1 único request e classifica erro de visão", async () => {
      mocks.executeOpenCodeBridgeChat.mockClear();
      const res = await postTestModel(
        makeReq("/api/sites/test-model", {
          method: "POST",
          body: { modelRef: "openrouter:anthropic/claude-sonnet-4", role: "general" },
        }),
      );
      expect(res.status).toBe(200);
      const data = await res.json();
      expect(data.ok).toBe(true);
      expect(data.supportsTools).toBe(true);
      expect(data.supportsVision).toBe(true);
      expect(mocks.executeOpenCodeBridgeChat).toHaveBeenCalledTimes(1);

      const [payload, opts] = mocks.executeOpenCodeBridgeChat.mock.calls[0];
      expect(payload.max_tokens).toBe(32);
      expect(Array.isArray(payload.tools)).toBe(true);
      expect(JSON.stringify(payload.tools)).toContain("health_ping");
      expect(JSON.stringify(payload.messages)).toContain(
        "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
      );
      expect(opts.signal).toBeInstanceOf(AbortSignal);

      mocks.executeOpenCodeBridgeChat.mockResolvedValueOnce({
        ok: false,
        stream: false,
        status: 400,
        providerLabel: "OpenRouter",
        modelUsed: "openrouter:text-only/model",
        error: "This model does not support image inputs",
      });
      const visionErrRes = await (
        await postTestModel(
          makeReq("/api/sites/test-model", {
            method: "POST",
            body: { modelRef: "openrouter:text-only/model", role: "general" },
          }),
        )
      ).json();
      expect(visionErrRes.ok).toBe(false);
      expect(visionErrRes.error.toLowerCase()).toContain("imagens");
      expect(visionErrRes.hint.toLowerCase()).toContain("multimodal");
    });

    it("passa allowFreeEmergencyFallback=false e humaniza 'unavailable for free' e HTTP 503", async () => {
      mocks.executeOpenCodeBridgeChat.mockClear();
      mocks.executeOpenCodeBridgeChat.mockResolvedValueOnce({
        ok: false,
        stream: false,
        status: 400,
        providerLabel: "OpenRouter",
        modelUsed: "openrouter:meta/muse-ember-1.1:free",
        error: "This model is unavailable for free. The paid version is available now.",
      });

      const freeGoneRes = await (
        await postTestModel(
          makeReq("/api/sites/test-model", {
            method: "POST",
            body: { modelRef: "openrouter:meta/muse-ember-1.1:free", role: "build" },
          }),
        )
      ).json();

      expect(freeGoneRes.ok).toBe(false);
      expect(freeGoneRes.error.toLowerCase()).toContain("saiu do plano gratuito");
      const [probePayload, probeOpts] = mocks.executeOpenCodeBridgeChat.mock.calls[0];
      expect(probePayload.max_tokens).toBe(32);
      expect(probeOpts.allowFreeEmergencyFallback).toBe(false);

      mocks.executeOpenCodeBridgeChat.mockResolvedValueOnce({
        ok: false,
        stream: false,
        status: 503,
        providerLabel: "NVIDIA NIM",
        modelUsed: "nvidia:z-ai/glm-5.3-flash",
        error: "Service overloaded, try again later",
      });

      const overloadedRes = await (
        await postTestModel(
          makeReq("/api/sites/test-model", {
            method: "POST",
            body: { modelRef: "nvidia:z-ai/glm-5.3-flash", role: "build" },
          }),
        )
      ).json();

      expect(overloadedRes.ok).toBe(false);
      expect(overloadedRes.error.toLowerCase()).toContain("sobrecarregado");
    });
  });

  describe("GET /api/sites/previews e GET /api/sites/previews/[leadId]", () => {
    it("lista apenas leads do tenant atual, sem selecionar previa_qa_report, e retorna setupReady + counts", async () => {
      const res = await getPreviews(makeReq("/api/sites/previews"));
      expect(res.status).toBe(200);
      const data = await res.json();

      expect(data.ok).toBe(true);
      expect(data.items.map((i: { id: number }) => i.id)).toEqual([102, 101]);
      expect(data.items.some((i: { id: number }) => i.id === 202)).toBe(false);
      expect(data.counts).toMatchObject({ all: 2, active: 1, ready: 1, test: 2 });
      expect(data.setupReady).toMatchObject({
        hasAiProvider: true,
        hasModel: true,
        hasVercelToken: true,
        workerOnline: true,
      });

      const leadSelects = mocks.selectedColumns.filter((s) => s.table === "leads_extraidos");
      expect(leadSelects.every((s) => !s.columns.includes("previa_qa_report"))).toBe(true);

      const imperial = data.items.find((i: { id: number }) => i.id === 101);
      expect(imperial.targetUrl).toBe("https://barbearia-imperial.vercel.app");
      expect(imperial.hasZip).toBe(true);
      expect(imperial.zipBytes).toBe(245000);
      expect(imperial.brand.logoDataUrl).toBeNull();
    });

    it("mode=search-leads sanitiza vírgulas/wildcards e calcula hasWhatsApp corretamente", async () => {
      const res = await getPreviews(
        makeReq("/api/sites/previews?mode=search-leads&q=Barbearia,evil%(*)'"),
      );
      expect(res.status).toBe(200);
      const data = await res.json();
      expect(data.ok).toBe(true);

      const orExpr = mocks.orFilters.find((f) => f.table === "leads_extraidos")?.expr ?? "";
      expect(orExpr).not.toContain("Barbearia,evil");
      expect(orExpr).not.toContain("(*)");

      const allLeadsRes = await getPreviews(makeReq("/api/sites/previews?mode=search-leads"));
      const allLeads = await allLeadsRes.json();
      const leadWithWa = allLeads.leads.find((l: { id: number }) => l.id === 101);
      const leadLocal = allLeads.leads.find((l: { id: number }) => l.id === 102);
      expect(leadWithWa.hasWhatsApp).toBe(true);
      expect(leadLocal.hasWhatsApp).toBe(false);
      expect(allLeads.leads.some((l: { id: number }) => l.id === 202)).toBe(false);
    });

    it("detalhe /[leadId] isola tenant (404 cross-tenant) e remove screenshotBase64 do QA e histórico", async () => {
      const crossRes = await getPreviewDetail(makeReq("/api/sites/previews/202"), {
        params: Promise.resolve({ leadId: "202" }),
      });
      expect(crossRes.status).toBe(404);

      const okRes = await getPreviewDetail(makeReq("/api/sites/previews/101"), {
        params: Promise.resolve({ leadId: "101" }),
      });
      expect(okRes.status).toBe(200);
      const data = await okRes.json();
      expect(data.ok).toBe(true);
      expect(data.preview.targetUrl).toBe("https://barbearia-imperial.vercel.app");
      expect(data.preview.trackedUrl).toBe(
        "https://previas.agencia.com.br/p/barbearia-imperial-tok1",
      );
      expect(data.preview.brand.logoDataUrl).toBe("data:image/png;base64,SMALL_LOGO_THUMB");
      expect(data.preview.qa.score).toBe(94);
      expect(data.preview.qa.screenshotBase64).toBeUndefined();
      expect(data.preview.qa.geometry.desktop.screenshotBase64).toBeUndefined();
      expect(data.preview.qa.geometry.mobile.screenshotBase64).toBeUndefined();
      expect(data.preview.history[0].screenshotBase64).toBeUndefined();
      expect(data.preview.whatsapp.hasWhatsApp).toBe(true);
    });

    it("detalhe /[leadId] recupera targetUrl/ttl via preview_track para prévias antigas respeitando client_id", async () => {
      mocks.tables.leads_extraidos.push({
        id: 103,
        client_id: CLIENT_A,
        nome_negocio: "Padaria Legada",
        ramo_negocio: "Padaria",
        telefone: "11977776666",
        remoteJid: "5511977776666@s.whatsapp.net",
        previa_status: "PREVIA_PRONTA",
        link_previa: "https://previas.agencia.com.br/p/padaria-legada-tok99",
        business_details: {},
        updated_at: "2026-12-08T01:00:00.000Z",
        created_at: "2026-12-08T00:50:00.000Z",
      });

      // Primeiro simula token de outro tenant (deve ignorar por isolamento!)
      mocks.getPreviewTrackRecord.mockResolvedValueOnce({
        token: "padaria-legada-tok99",
        clientId: CLIENT_B,
        targetUrl: "https://outro-tenant.vercel.app",
        expiresAt: "2026-12-12T00:00:00.000Z",
      });
      const isolatedRes = await (
        await getPreviewDetail(makeReq("/api/sites/previews/103"), {
          params: Promise.resolve({ leadId: "103" }),
        })
      ).json();
      expect(isolatedRes.preview.targetUrl).toBeNull();
      expect(isolatedRes.preview.ttlExpiresAt).toBeNull();

      // Agora simula token do próprio tenant CLIENT_A
      mocks.getPreviewTrackRecord.mockResolvedValueOnce({
        token: "padaria-legada-tok99",
        clientId: CLIENT_A,
        targetUrl: "https://padaria-legada.vercel.app",
        expiresAt: "2026-12-12T00:00:00.000Z",
      });
      const recoveredRes = await (
        await getPreviewDetail(makeReq("/api/sites/previews/103"), {
          params: Promise.resolve({ leadId: "103" }),
        })
      ).json();
      expect(recoveredRes.preview.targetUrl).toBe("https://padaria-legada.vercel.app");
      expect(recoveredRes.preview.ttlExpiresAt).toBe("2026-12-12T00:00:00.000Z");
    });

    it("expõe activeModels.configured e agentOverrides multi-tenant e omite job.last_error em prévias prontas/aguardando entrega", async () => {
      // Configura override em 1 agente do CLIENT_A e 1 agente do CLIENT_B (não deve vazar CLIENT_B!)
      mocks.tables.agent_settings = [
        {
          id: 10,
          client_id: CLIENT_A,
          name: "Sarah Closer",
          options: { site_preview_build_model: "gemini-2.5-pro" },
        },
        {
          id: 11,
          client_id: CLIENT_A,
          name: "Agente Sem Override",
          options: { site_preview_build_model: "" },
        },
        {
          id: 20,
          client_id: CLIENT_B,
          name: "Agente Tenant B",
          options: { site_preview_build_model: "openrouter:openai/gpt-4.1" },
        },
      ];

      // Injeta erro fantasma em job.last_error no lead 101 (PREVIA_PRONTA) + histórico preservado + detector QA
      const lead101 = mocks.tables.leads_extraidos.find((l) => l.id === 101)!;
      lead101.previa_error = null;
      (lead101.business_details as Row).preview_job = {
        ...((lead101.business_details as Row).preview_job as Row),
        last_error: "Reprovado no QA: Desktop: qa-browser-failed",
      };
      (lead101.business_details as Row).preview_history = [
        {
          attempt: 1,
          status: "failed",
          error: "Reprovado no QA: Desktop: qa-browser-failed",
        },
        {
          attempt: 2,
          status: "ready",
          qaScore: 94,
        },
      ];
      (lead101.previa_qa_report as Row).detector = {
        clean: false,
        issuesCount: 1,
        blockingIssues: ["overused-font"],
        findings: [
          { rule: "overused-font", severity: "warning", selector: "h1", message: "Trocar fonte" },
        ],
      };

      // Lead aguardando entrega também não deve expor job.last_error; lead falho deve continuar expondo
      mocks.tables.leads_extraidos.push(
        {
          id: 106,
          client_id: CLIENT_A,
          nome_negocio: "Clínica Aguardando",
          ramo_negocio: "Clínica",
          telefone: "11999990106",
          remoteJid: "5511999990106@s.whatsapp.net",
          previa_status: "PREVIA_AGUARDANDO_ENTREGA",
          previa_error: null,
          business_details: {
            preview_job: {
              origin: "whatsapp",
              testMode: false,
              last_error: "Erro fantasma de tentativa anterior",
            },
          },
          updated_at: "2026-12-08T04:10:00.000Z",
          created_at: "2026-12-08T04:00:00.000Z",
        },
        {
          id: 107,
          client_id: CLIENT_A,
          nome_negocio: "Oficina Com Falha Real",
          ramo_negocio: "Oficina",
          telefone: "11999990107",
          remoteJid: "5511999990107@s.whatsapp.net",
          previa_status: "PREVIA_FALHOU",
          previa_error: null,
          business_details: {
            preview_job: {
              origin: "manual",
              testMode: true,
              last_error: "Falha real do OpenCode",
            },
          },
          updated_at: "2026-12-08T04:11:00.000Z",
          created_at: "2026-12-08T04:01:00.000Z",
        },
      );

      const listRes = await getPreviews(makeReq("/api/sites/previews"));
      expect(listRes.status).toBe(200);
      const listData = await listRes.json();

      expect(listData.activeModels.configured).toEqual({
        build: "openrouter:anthropic/claude-sonnet-4",
        repair: "",
        qa: "gemini-2.5-flash",
      });
      expect(listData.activeModels.agentOverrides).toEqual([
        { agentId: 10, name: "Sarah Closer", buildModel: "gemini-2.5-pro" },
      ]);

      const readyItem = listData.items.find((i: { id: number }) => i.id === 101);
      const awaitingItem = listData.items.find((i: { id: number }) => i.id === 106);
      const failedItem = listData.items.find((i: { id: number }) => i.id === 107);
      expect(readyItem.error).toBeNull();
      expect(awaitingItem.error).toBeNull();
      expect(failedItem.error).toBe("Falha real do OpenCode");

      // Detalhe /[leadId] também omite job.last_error em PREVIA_PRONTA, preserva history[] e expõe qa.detector
      const detailRes = await getPreviewDetail(makeReq("/api/sites/previews/101"), {
        params: Promise.resolve({ leadId: "101" }),
      });
      expect(detailRes.status).toBe(200);
      const detailData = await detailRes.json();
      expect(detailData.preview.error).toBeNull();
      expect(detailData.preview.history[0].error).toBe(
        "Reprovado no QA: Desktop: qa-browser-failed",
      );
      expect(detailData.preview.qa.detector).toMatchObject({
        clean: false,
        issuesCount: 1,
        blockingIssues: ["overused-font"],
      });
    });
  });

  describe("POST /api/sites/previews/generate — Anti-SSRF, testMode padrão true e isolamento", () => {
    it.each([
      "http://www.google.com/maps/place/Barbearia",
      "https://evil.com/maps/place/Barbearia",
      "https://google.com.evil.com/maps/place/Barbearia",
      "https://169.254.169.254/latest/meta-data",
      "https://localhost/maps",
      "https://user:pass@maps.google.com/?q=x",
      "https://maps.google.com:8443/?q=x",
      "https://www.google.com/search?q=barbearia",
    ])("rejeita mapsUrl insegura (anti-SSRF): %s", async (unsafeUrl) => {
      const res = await postGeneratePreview(
        makeReq("/api/sites/previews/generate", {
          method: "POST",
          body: { mode: "maps_url", mapsUrl: unsafeUrl },
        }),
      );
      expect(res.status).toBe(400);
    });

    it("cria lead avulso em mode=maps_url com URL oficial Google Maps e força testMode=true sem telefone", async () => {
      const res = await postGeneratePreview(
        makeReq("/api/sites/previews/generate", {
          method: "POST",
          body: {
            mode: "maps_url",
            mapsUrl: "https://maps.app.goo.gl/AbCdEf12345",
            businessName: "Studio Corte Fino",
            niche: "Barbearia",
            testMode: false, // sem phone → deve forçar testMode=true!
          },
        }),
      );
      expect(res.status).toBe(201);
      const data = await res.json();
      expect(data.ok).toBe(true);
      expect(data.testMode).toBe(true);
      expect(data.hasWhatsApp).toBe(false);
      expect(data.previaStatus).toBe("PREVIA_SOLICITADA");

      const created = mocks.tables.leads_extraidos.find((l) => l.id === data.leadId);
      expect(created?.client_id).toBe(CLIENT_A);
      expect(String(created?.remoteJid)).toMatch(/^test-preview-\d+@local$/);
      const job = ((created?.business_details as Row)?.preview_job ?? {}) as Row;
      expect(job.testMode).toBe(true);
      expect(job.manualOverride).toBe(true);
      expect(job.origin).toBe("manual");
      expect(job.priority).toBe("immediate");
    });

    it("mode=maps_url com telefone normaliza remoteJid brasileiro e respeita testMode padrão true", async () => {
      const res = await postGeneratePreview(
        makeReq("/api/sites/previews/generate", {
          method: "POST",
          body: {
            mode: "maps_url",
            mapsUrl: "https://www.google.com.br/maps/place/Cafeteria+Aroma/@-23.5,-46.6,15z",
            phone: "(11) 98888-7777",
          },
        }),
      );
      expect(res.status).toBe(201);
      const data = await res.json();
      expect(data.testMode).toBe(true);
      expect(data.hasWhatsApp).toBe(true);

      const created = mocks.tables.leads_extraidos.find((l) => l.id === data.leadId);
      expect(created?.remoteJid).toBe("5511988887777@s.whatsapp.net");
      expect(created?.nome_negocio).toBe("Cafeteria Aroma");
    });

    it("existing_lead usa testMode=true por padrão, grava preview_job antes de PREVIA_SOLICITADA e bloqueia outro tenant", async () => {
      const crossRes = await postGeneratePreview(
        makeReq("/api/sites/previews/generate", {
          method: "POST",
          body: { mode: "existing_lead", leadId: 202 },
        }),
      );
      expect(crossRes.status).toBe(404);

      // Lead 102 sem WhatsApp com testMode: false deve forçar testMode: true
      const forcedTestRes = await postGeneratePreview(
        makeReq("/api/sites/previews/generate", {
          method: "POST",
          body: { mode: "existing_lead", leadId: 102, testMode: false },
        }),
      );
      expect(forcedTestRes.status).toBe(200);
      expect((await forcedTestRes.json()).testMode).toBe(true);

      // Lead 101 com testMode omitido -> default true; ordem segura: patchLeadBusinessDetails antes de update
      mocks.operationLog = [];
      const defaultTestRes = await postGeneratePreview(
        makeReq("/api/sites/previews/generate", {
          method: "POST",
          body: {
            mode: "existing_lead",
            leadId: 101,
            themePreference: "dark",
            extraNote: "Destacar barbearia premium",
          },
        }),
      );
      expect(defaultTestRes.status).toBe(200);
      const payload = await defaultTestRes.json();
      expect(payload.testMode).toBe(true);
      expect(mocks.operationLog[0]).toBe("patchLeadBusinessDetails:101");
      expect(mocks.operationLog[1]).toBe("update:leads_extraidos");
    });
  });

  describe("POST /api/sites/previews/[leadId]/deliver e GET /api/sites/previews/[leadId]/zip", () => {
    it("deliver delega ao motor com clientId/leadId/mode e valida mode", async () => {
      const badMode = await postDeliverPreview(
        makeReq("/api/sites/previews/101/deliver", {
          method: "POST",
          body: { mode: "sms" },
        }),
        { params: Promise.resolve({ leadId: "101" }) },
      );
      expect(badMode.status).toBe(400);

      const okRes = await postDeliverPreview(
        makeReq("/api/sites/previews/101/deliver", {
          method: "POST",
          body: { mode: "ping" },
        }),
        { params: Promise.resolve({ leadId: "101" }) },
      );
      expect(okRes.status).toBe(200);
      expect(mocks.deliverApprovedPreviewToLead).toHaveBeenCalledWith({
        clientId: CLIENT_A,
        leadId: 101,
        mode: "ping",
      });
      const body = await okRes.json();
      expect(body.ok).toBe(true);
      expect(body.mode).toBe("ping");

      // Corpo vazio faz fallback para mode = "auto"
      const emptyBodyRes = await postDeliverPreview(
        makeReq("/api/sites/previews/101/deliver", { method: "POST" }),
        { params: Promise.resolve({ leadId: "101" }) },
      );
      expect(emptyBodyRes.status).toBe(200);
      expect(mocks.deliverApprovedPreviewToLead).toHaveBeenLastCalledWith({
        clientId: CLIENT_A,
        leadId: 101,
        mode: "auto",
      });
    });

    it("zip isola tenant (404 cross-tenant), retorna JSON por padrão, 302 com ?redirect=1 e propaga 410", async () => {
      const crossRes = await getPreviewZip(makeReq("/api/sites/previews/202/zip"), {
        params: Promise.resolve({ leadId: "202" }),
      });
      expect(crossRes.status).toBe(404);

      const jsonRes = await getPreviewZip(makeReq("/api/sites/previews/101/zip"), {
        params: Promise.resolve({ leadId: "101" }),
      });
      expect(jsonRes.status).toBe(200);
      const data = await jsonRes.json();
      expect(data).toEqual({
        ok: true,
        downloadUrl: "https://storage.supabase.co/signed/barbearia-imperial.zip?token=xyz",
        fileName: "barbearia-imperial.zip",
        sizeBytes: 245000,
        filesCount: 8,
        photosCount: 5,
        source: "worker_upload",
      });

      const redirectRes = await getPreviewZip(makeReq("/api/sites/previews/101/zip?redirect=1"), {
        params: Promise.resolve({ leadId: "101" }),
      });
      expect(redirectRes.status).toBe(302);
      expect(redirectRes.headers.get("location")).toBe(
        "https://storage.supabase.co/signed/barbearia-imperial.zip?token=xyz",
      );

      mocks.resolveOrBackfillPreviewZipDownload.mockResolvedValueOnce({
        ok: false,
        status: 410,
        error: "Esta prévia já expirou na Vercel e não possui ZIP salvo. Clique em Regerar prévia.",
      });
      const goneRes = await getPreviewZip(makeReq("/api/sites/previews/101/zip"), {
        params: Promise.resolve({ leadId: "101" }),
      });
      expect(goneRes.status).toBe(410);
    });
  });

  describe("Hardening de auditoria (#205): @local, telefone <10 dígitos e goo.gl", () => {
    it("hasRealWhatsApp rejeita @local e ig:/ig-pending: mesmo com telefone preenchido, e exige >= 10 dígitos", () => {
      expect(hasRealWhatsApp({ remoteJid: "test-preview-123@local", telefone: "11999998888" })).toBe(false);
      expect(hasRealWhatsApp({ remoteJid: "ig:123456", telefone: "11999998888" })).toBe(false);
      expect(hasRealWhatsApp({ remoteJid: "ig-pending:abc", telefone: "11999998888" })).toBe(false);
      expect(hasRealWhatsApp({ remoteJid: "", telefone: "99998888" })).toBe(false);
      expect(hasRealWhatsApp({ remoteJid: "", telefone: "11999998888" })).toBe(true);
      expect(hasRealWhatsApp({ remoteJid: "5511999998888@s.whatsapp.net", telefone: null })).toBe(true);
    });

    it("validateGoogleMapsUrl bloqueia goo.gl genérico e aceita apenas goo.gl/maps/...", () => {
      expect(validateGoogleMapsUrl("https://goo.gl/evil-redirect").ok).toBe(false);
      expect(validateGoogleMapsUrl("https://goo.gl/maps/AbCdEf123").ok).toBe(true);
      expect(validateGoogleMapsUrl("https://maps.app.goo.gl/AbCdEf123").ok).toBe(true);
    });

    it("POST /api/sites/previews/generate força testMode=true para lead existente @local mesmo com telefone preenchido", async () => {
      mocks.tables.leads_extraidos.push({
        id: 199,
        client_id: CLIENT_A,
        nome_negocio: "Lead Local Com Telefone",
        ramo_negocio: "Clínica",
        telefone: "11999998888",
        remoteJid: "test-preview-199@local",
        previa_status: null,
        business_details: {},
      });

      const res = await postGeneratePreview(
        makeReq("/api/sites/previews/generate", {
          method: "POST",
          body: {
            mode: "existing_lead",
            leadId: 199,
            testMode: false,
          },
        }),
      );
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.ok).toBe(true);
      expect(body.testMode).toBe(true);
    });
  });

  describe("Controles de prévia: previewRetryAfter, PREVIA_CANCELADA, POST cancel/retry, DELETE CRM-safe e runId", () => {
    it("GET /api/sites/previews expõe previewRetryAfter, isSyntheticLocal, activeModels.compatible e trata PREVIA_CANCELADA sem cair em ready", async () => {
      mocks.tables.leads_extraidos.push(
        {
          id: 104,
          client_id: CLIENT_A,
          nome_negocio: "Clínica Retry",
          ramo_negocio: "Odontologia",
          telefone: "11988881111",
          remoteJid: "5511988881111@s.whatsapp.net",
          previa_status: "PREVIA_RETRY_PENDENTE",
          previa_tentativas: 2,
          previa_error: "Timeout OpenCode",
          business_details: {
            preview_retry_after: "2026-12-10T12:15:00.000Z",
            preview_job: { origin: "manual", testMode: true },
          },
          updated_at: "2026-12-10T12:10:00.000Z",
          created_at: "2026-12-10T12:00:00.000Z",
        },
        {
          id: 105,
          client_id: CLIENT_A,
          nome_negocio: "Teste Cancelado",
          ramo_negocio: "Estética",
          telefone: null,
          remoteJid: "test-preview-105@local",
          previa_status: "PREVIA_CANCELADA",
          previa_tentativas: 1,
          previa_error: "Geração cancelada pelo operador.",
          business_details: {
            preview_retry_after: null,
            preview_job: { origin: "manual", testMode: true, cancelRequested: true },
          },
          updated_at: "2026-12-10T12:11:00.000Z",
          created_at: "2026-12-10T12:05:00.000Z",
        },
      );

      const res = await getPreviews(makeReq("/api/sites/previews"));
      expect(res.status).toBe(200);
      const data = await res.json();

      expect(data.counts).toMatchObject({
        all: 4,
        active: 2,
        ready: 1,
        failed: 1,
        cancelled: 1,
      });
      expect(data.activeModels.compatible).toBe(true);

      const retryItem = data.items.find((i: { id: number }) => i.id === 104);
      const cancelledItem = data.items.find((i: { id: number }) => i.id === 105);
      expect(retryItem.previewRetryAfter).toBe("2026-12-10T12:15:00.000Z");
      expect(retryItem.isSyntheticLocal).toBe(false);
      expect(cancelledItem.isSyntheticLocal).toBe(true);
      expect(cancelledItem.previewRetryAfter).toBeNull();

      // Filtro status=failed inclui PREVIA_CANCELADA e exclui PREVIA_PRONTA
      const failedRes = await getPreviews(makeReq("/api/sites/previews?status=failed"));
      const failedData = await failedRes.json();
      expect(failedData.items.map((i: { id: number }) => i.id)).toEqual([105]);

      // Detalhe /[leadId] também expõe previewRetryAfter e isSyntheticLocal
      const detailRes = await getPreviewDetail(makeReq("/api/sites/previews/104"), {
        params: Promise.resolve({ leadId: "104" }),
      });
      const detailData = await detailRes.json();
      expect(detailData.preview.previewRetryAfter).toBe("2026-12-10T12:15:00.000Z");
      expect(detailData.preview.isSyntheticLocal).toBe(false);
    });

    it("GET /api/sites/previews sinaliza activeModels.compatible=false quando modelo ativo é ernie-5.5", async () => {
      mocks.tables.website_settings[0].value = {
        autonomous_build_model: "openrouter:baidu/ernie-5.5-flash-preview:free",
      };
      const res = await getPreviews(makeReq("/api/sites/previews"));
      expect(res.status).toBe(200);
      const data = await res.json();
      expect(data.activeModels.compatible).toBe(false);
      expect(data.activeModels.reason).toBeTruthy();
      expect(data.setupReady.hasModel).toBe(false);
    });

    it("POST /api/sites/previews/generate grava runId UUID, cancelRequested=false, preview_retry_after=null e previa_tentativas=0", async () => {
      const res = await postGeneratePreview(
        makeReq("/api/sites/previews/generate", {
          method: "POST",
          body: { mode: "existing_lead", leadId: 101 },
        }),
      );
      expect(res.status).toBe(200);
      const data = await res.json();
      expect(data.runId).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
      );

      const lead = mocks.tables.leads_extraidos.find((l) => l.id === 101);
      const bd = (lead?.business_details ?? {}) as Row;
      const job = (bd.preview_job ?? {}) as Row;
      expect(job.runId).toBe(data.runId);
      expect(job.cancelRequested).toBe(false);
      expect(job.createdForPreview).toBe(false);
      expect(bd.preview_retry_after).toBeNull();
      expect(lead?.previa_tentativas).toBe(0);

      // Em mode=maps_url também gera runId + cancelRequested=false + preview_retry_after=null
      const mapsRes = await postGeneratePreview(
        makeReq("/api/sites/previews/generate", {
          method: "POST",
          body: {
            mode: "maps_url",
            mapsUrl: "https://maps.app.goo.gl/TestRunId123",
          },
        }),
      );
      expect(mapsRes.status).toBe(201);
      const mapsData = await mapsRes.json();
      const created = mocks.tables.leads_extraidos.find((l) => l.id === mapsData.leadId);
      const createdBd = (created?.business_details ?? {}) as Row;
      const createdJob = (createdBd.preview_job ?? {}) as Row;
      expect(createdJob.runId).toBe(mapsData.runId);
      expect(createdJob.cancelRequested).toBe(false);
      expect(createdJob.createdForPreview).toBe(true);
      expect(createdBd.preview_retry_after).toBeNull();
      expect(created?.previa_tentativas).toBe(0);

      // Rejeita ernie-5.5 no overrideModel
      const badModelRes = await postGeneratePreview(
        makeReq("/api/sites/previews/generate", {
          method: "POST",
          body: {
            mode: "existing_lead",
            leadId: 101,
            overrideModel: "openrouter:baidu/ernie-5.5-flash-preview:free",
          },
        }),
      );
      expect(badModelRes.status).toBe(400);
    });

    it("POST /api/sites/previews/[leadId] executa cancel e retry validando CSRF e overrideModel", async () => {
      // CSRF cross-site bloqueado
      const csrfRes = await postPreviewAction(
        makeReq("/api/sites/previews/101", {
          method: "POST",
          headers: { "sec-fetch-site": "cross-site", origin: ORIGIN },
          body: { action: "cancel" },
        }),
        { params: Promise.resolve({ leadId: "101" }) },
      );
      expect(csrfRes.status).toBe(403);

      // Cancel válido
      const cancelRes = await postPreviewAction(
        makeReq("/api/sites/previews/101", {
          method: "POST",
          body: { action: "cancel" },
        }),
        { params: Promise.resolve({ leadId: "101" }) },
      );
      expect(cancelRes.status).toBe(200);
      expect(mocks.cancelSitePreviewJob).toHaveBeenCalledWith({
        clientId: CLIENT_A,
        leadId: 101,
      });
      const cancelData = await cancelRes.json();
      expect(cancelData).toMatchObject({
        ok: true,
        action: "cancel",
        leadId: 101,
        previaStatus: "PREVIA_CANCELADA",
      });

      // Retry com sintaxe inválida -> 400
      const badSyntaxRes = await postPreviewAction(
        makeReq("/api/sites/previews/101", {
          method: "POST",
          body: { action: "retry", overrideModel: "modelo com espaços!!" },
        }),
        { params: Promise.resolve({ leadId: "101" }) },
      );
      expect(badSyntaxRes.status).toBe(400);
      expect(mocks.retryOrRegenerateSitePreview).not.toHaveBeenCalled();

      // Retry com gateway:deepseek-chat -> 400
      const badDeepSeekRes = await postPreviewAction(
        makeReq("/api/sites/previews/101", {
          method: "POST",
          body: { action: "retry", overrideModel: "gateway:deepseek-chat" },
        }),
        { params: Promise.resolve({ leadId: "101" }) },
      );
      expect(badDeepSeekRes.status).toBe(400);

      // Retry com ernie-5.5 -> 400
      const badErnieRes = await postPreviewAction(
        makeReq("/api/sites/previews/101", {
          method: "POST",
          body: { action: "retry", overrideModel: "openrouter:baidu/ernie-5.5-flash-preview:free" },
        }),
        { params: Promise.resolve({ leadId: "101" }) },
      );
      expect(badErnieRes.status).toBe(400);

      // Retry válido com overrideModel
      const retryRes = await postPreviewAction(
        makeReq("/api/sites/previews/101", {
          method: "POST",
          body: {
            action: "retry",
            overrideModel: "gemini-2.5-pro",
            testMode: true,
            themePreference: "light",
            extraNote: "Destacar agendamento rápido",
          },
        }),
        { params: Promise.resolve({ leadId: "101" }) },
      );
      expect(retryRes.status).toBe(200);
      expect(mocks.retryOrRegenerateSitePreview).toHaveBeenCalledWith({
        clientId: CLIENT_A,
        leadId: 101,
        overrideModel: "gemini-2.5-pro",
        testMode: true,
        themePreference: "light",
        extraNote: "Destacar agendamento rápido",
      });
      const retryData = await retryRes.json();
      expect(retryData).toMatchObject({
        ok: true,
        action: "retry",
        leadId: 101,
        previaStatus: "PREVIA_SOLICITADA",
        overrideModel: "gemini-2.5-pro",
      });

      // Ação desconhecida -> 400
      const badActionRes = await postPreviewAction(
        makeReq("/api/sites/previews/101", {
          method: "POST",
          body: { action: "destroy" },
        }),
        { params: Promise.resolve({ leadId: "101" }) },
      );
      expect(badActionRes.status).toBe(400);
    });

    it("DELETE /api/sites/previews/[leadId] executa exclusão CRM-safe, propaga 409 PROTECTED_LEAD e aceita confirmProtected", async () => {
      // CSRF cross-site bloqueado
      const csrfRes = await deletePreview(
        makeReq("/api/sites/previews/101", {
          method: "DELETE",
          headers: { "sec-fetch-site": "cross-site", origin: ORIGIN },
        }),
        { params: Promise.resolve({ leadId: "101" }) },
      );
      expect(csrfRes.status).toBe(403);

      // Exclusão CRM-safe padrão (confirmProtected = false)
      const okRes = await deletePreview(
        makeReq("/api/sites/previews/101", { method: "DELETE" }),
        { params: Promise.resolve({ leadId: "101" }) },
      );
      expect(okRes.status).toBe(200);
      expect(mocks.deleteOrClearSitePreview).toHaveBeenCalledWith({
        clientId: CLIENT_A,
        leadId: 101,
        confirmProtected: false,
      });
      const okData = await okRes.json();
      expect(okData).toMatchObject({
        ok: true,
        leadId: 101,
        deletedRow: false,
        cleanedExternal: expect.objectContaining({
          storageRemovedCount: 1,
          vercelTakenDown: true,
        }),
      });

      // Lead protegido -> 409 PROTECTED_LEAD
      mocks.deleteOrClearSitePreview.mockResolvedValueOnce({
        ok: false,
        status: 409,
        deletedRow: false,
        cleanedExternal: {
          storageRemovedCount: 0,
          vercelTakenDown: false,
          trackingRemoved: false,
          scheduledDeliveriesCancelled: 0,
          localBackupRemoved: false,
        },
        code: "PROTECTED_LEAD",
        error: "Lead com reunião agendada/fechado. Confirme para limpar a prévia.",
      });
      const protectedRes = await deletePreview(
        makeReq("/api/sites/previews/101", { method: "DELETE" }),
        { params: Promise.resolve({ leadId: "101" }) },
      );
      expect(protectedRes.status).toBe(409);
      const protectedData = await protectedRes.json();
      expect(protectedData).toMatchObject({
        ok: false,
        code: "PROTECTED_LEAD",
      });

      // Confirmação explícita via query (?confirmProtected=true)
      const confirmedQueryRes = await deletePreview(
        makeReq("/api/sites/previews/101?confirmProtected=true", { method: "DELETE" }),
        { params: Promise.resolve({ leadId: "101" }) },
      );
      expect(confirmedQueryRes.status).toBe(200);
      expect(mocks.deleteOrClearSitePreview).toHaveBeenLastCalledWith({
        clientId: CLIENT_A,
        leadId: 101,
        confirmProtected: true,
      });

      // Confirmação explícita via JSON body
      const confirmedBodyRes = await deletePreview(
        makeReq("/api/sites/previews/101", {
          method: "DELETE",
          body: { confirmProtected: true },
        }),
        { params: Promise.resolve({ leadId: "101" }) },
      );
      expect(confirmedBodyRes.status).toBe(200);
      expect(mocks.deleteOrClearSitePreview).toHaveBeenLastCalledWith({
        clientId: CLIENT_A,
        leadId: 101,
        confirmProtected: true,
      });
    });
  });
});
