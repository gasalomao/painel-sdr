// @vitest-environment node
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import * as zlib from "node:zlib";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EMPTY_KEYS, type AiKeys } from "@/lib/ai-keys";
import type { supabaseAdmin } from "@/lib/supabase_admin";

const hoisted = vi.hoisted(() => ({
  supabaseProxyTarget: { current: null as unknown },
  requireSitesAdmin: vi.fn(),
  getAiKeys: vi.fn<() => Promise<AiKeys>>(),
  runOpenCodeHeadless: vi.fn(),
  detectImpeccableAntiPatterns: vi.fn<(...args: unknown[]) => unknown>(),
  critiqueWithVision: vi.fn(),
  resolveAutonomousPreviewModels: vi.fn(),
  provisionLeadWorkspace: vi.fn(),
  deployToVercelOverride: null as ((...args: unknown[]) => unknown) | null,
  uploadPreviewZipArchive: vi.fn(),
  createTrackedPreviewUrl: vi.fn(),
  isSitePreviewAllowedForLead: vi.fn(),
  guardTenantAiQuota: vi.fn(),
  isClientAdminCached: vi.fn(),
  logTokenUsage: vi.fn(),
  sendMessage: vi.fn(),
  enqueueScheduledPreviewDelivery: vi.fn(),
  promoteLeadBySystemSignal: vi.fn(),
}));

vi.mock("@/lib/supabase_admin", () => ({
  supabaseAdmin: new Proxy(
    {},
    {
      get(_target, prop) {
        const current = hoisted.supabaseProxyTarget.current as Record<string | symbol, unknown> | null;
        if (!current) return undefined;
        const value = current[prop];
        return typeof value === "function" ? value.bind(current) : value;
      },
    }
  ),
}));

vi.mock("@/lib/sites/sites-auth", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/sites/sites-auth")>();
  return {
    ...actual,
    requireSitesAdmin: (...args: unknown[]) => hoisted.requireSitesAdmin(...args),
  };
});

vi.mock("@/lib/ai-keys", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/ai-keys")>();
  return {
    ...actual,
    getAiKeys: () => hoisted.getAiKeys(),
  };
});

vi.mock("@/lib/sites/opencode-runner", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/sites/opencode-runner")>();
  return {
    ...actual,
    runOpenCodeHeadless: (...args: unknown[]) => hoisted.runOpenCodeHeadless(...args),
  };
});

vi.mock("@/lib/sites/impeccable-detector", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/sites/impeccable-detector")>();
  return {
    ...actual,
    detectImpeccableAntiPatterns: (...args: unknown[]) =>
      hoisted.detectImpeccableAntiPatterns(...args),
  };
});

vi.mock("@/lib/sites/qa-inspector", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/sites/qa-inspector")>();
  return {
    ...actual,
    critiqueWithVision: (...args: unknown[]) => hoisted.critiqueWithVision(...args),
    inspectLocalHtmlGeometry: vi.fn(async () => []),
  };
});

vi.mock("@/lib/sites/autonomous-models", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/sites/autonomous-models")>();
  return {
    ...actual,
    resolveAutonomousPreviewModels: (...args: unknown[]) =>
      hoisted.resolveAutonomousPreviewModels(...args),
    isModelCompatibleWithOpenCode: () => ({ ok: true }),
    isKnownBrokenOrTextOnlyAutonomousModel: () => false,
  };
});

vi.mock("@/lib/sites/workspace-provisioner", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/sites/workspace-provisioner")>();
  return {
    ...actual,
    provisionLeadWorkspace: (...args: unknown[]) => hoisted.provisionLeadWorkspace(...args),
  };
});

vi.mock("@/lib/sites/vercel-deployer", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/sites/vercel-deployer")>();
  return {
    ...actual,
    deployToVercel: (...args: unknown[]) =>
      hoisted.deployToVercelOverride
        ? hoisted.deployToVercelOverride(...args)
        : actual.deployToVercel(...(args as Parameters<typeof actual.deployToVercel>)),
  };
});

vi.mock("@/lib/sites/preview-archive", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/sites/preview-archive")>();
  return {
    ...actual,
    uploadPreviewZipArchive: (...args: unknown[]) => hoisted.uploadPreviewZipArchive(...args),
  };
});

vi.mock("@/lib/preview-tracking", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/preview-tracking")>();
  return {
    ...actual,
    createTrackedPreviewUrl: (...args: unknown[]) => hoisted.createTrackedPreviewUrl(...args),
  };
});

vi.mock("@/lib/sites/preview-policy", () => ({
  isSitePreviewAllowedForLead: (...args: unknown[]) => hoisted.isSitePreviewAllowedForLead(...args),
  resolveSitePreviewPolicyForLeads: vi.fn(async () => new Map()),
}));

vi.mock("@/lib/ai-quota-guard", () => ({
  guardTenantAiQuota: (...args: unknown[]) => hoisted.guardTenantAiQuota(...args),
}));

vi.mock("@/lib/saas-limits", () => ({
  isClientAdminCached: (...args: unknown[]) => hoisted.isClientAdminCached(...args),
}));

vi.mock("@/lib/token-usage", () => ({
  logTokenUsage: (...args: unknown[]) => hoisted.logTokenUsage(...args),
}));

vi.mock("@/lib/channel", () => ({
  sendMessage: (...args: unknown[]) => hoisted.sendMessage(...args),
}));

vi.mock("@/lib/preview-delivery-queue", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/preview-delivery-queue")>();
  return {
    ...actual,
    enqueueScheduledPreviewDelivery: (...args: unknown[]) =>
      hoisted.enqueueScheduledPreviewDelivery(...args),
  };
});

vi.mock("@/lib/organizer-realtime", () => ({
  promoteLeadBySystemSignal: (...args: unknown[]) => hoisted.promoteLeadBySystemSignal(...args),
}));

import {
  PREVIEW_ZIP_BUCKET,
  RECOVERABLE_HTML_MAX_BYTES,
  buildRecoverableHtmlStoragePath,
  resetPreviewZipBucketCacheForTests,
  restoreRecoverableHtmlBackup,
  saveRecoverableHtmlBackup,
} from "../preview-archive";
import {
  DEFAULT_LOCAL_REPAIR_TIMEOUT_MS,
  correctSiteQuality,
  createQaBrowserSession,
  evaluateSiteQuality,
  generateSiteWithAutoCorrection,
  resolveLocalQaTimeouts,
} from "../site-generation-loop";
import {
  processSingleLeadPreview,
  retryOrRegenerateSitePreview,
} from "../autonomous-worker-engine";
import {
  SMOKE_CHECK_BACKOFF_MS,
  deployToVercel,
  verifyDeployedSiteSmoke,
} from "../vercel-deployer";
import { GET as listPreviewsGet } from "@/app/api/sites/previews/route";
import {
  GET as detailPreviewGet,
  POST as detailPreviewPost,
} from "@/app/api/sites/previews/[leadId]/route";

function buildCleanHtml(extra?: { body?: string; css?: string }): string {
  return [
    "<!doctype html>",
    '<html lang="pt-BR">',
    "<head>",
    '  <meta charset="utf-8">',
    '  <meta name="viewport" content="width=device-width, initial-scale=1.0">',
    '  <meta name="robots" content="noindex, nofollow">',
    "  <title>Clínica Aurora</title>",
    "  <style>",
    "    *, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }",
    "    html, body { overflow-x: clip; width: 100%; font-family: 'Manrope', sans-serif; }",
    "    .cta { transition: transform 240ms cubic-bezier(0.22, 1, 0.36, 1); }",
    "    @media (prefers-reduced-motion: reduce) { .cta { transition: none; } }",
    extra?.css || "",
    "  </style>",
    "</head>",
    "<body>",
    "  <header><h1>Clínica Aurora</h1></header>",
    "  <main>",
    '    <a class="cta" href="https://wa.me/5511999990000">Agendar</a>',
    '    <details><summary>Horários</summary><p>Seg a Sex</p></details>',
    '    <div role="tablist"><button role="tab">Especialidades</button></div>',
    extra?.body || "",
    "  </main>",
    "</body>",
    "</html>",
  ].join("\n");
}

function createInMemorySupabaseWithStorage(init?: {
  leads?: Array<Record<string, unknown>>;
  bucketExists?: boolean;
}) {
  const state = {
    leads: init?.leads ?? [],
    buckets: new Map<string, { id: string; public: boolean }>(),
    objects: new Map<string, Buffer>(),
    automationLogs: [] as Array<Record<string, unknown>>,
  };
  if (init?.bucketExists !== false) {
    state.buckets.set(PREVIEW_ZIP_BUCKET, { id: PREVIEW_ZIP_BUCKET, public: false });
  }

  const applyFilters = (
    rows: Array<Record<string, unknown>>,
    filters: Array<{ op: string; col: string; val: unknown }>
  ) =>
    rows.filter((row) =>
      filters.every((f) => {
        const val = row[f.col];
        if (f.op === "eq") return String(val ?? "") === String(f.val ?? "");
        if (f.op === "in" && Array.isArray(f.val)) {
          return f.val.map(String).includes(String(val ?? ""));
        }
        if (f.op === "is") return f.val === null ? val == null : val === f.val;
        if (f.op === "not") return f.val === null ? val != null : val !== f.val;
        if (f.op === "lt") return Number(val ?? 0) < Number(f.val);
        return true;
      })
    );

  const supabase = {
    storage: {
      getBucket: vi.fn(async (name: string) => {
        const b = state.buckets.get(name);
        return b ? { data: b, error: null } : { data: null, error: { message: "Not found" } };
      }),
      createBucket: vi.fn(async (name: string, opts: { public: boolean }) => {
        state.buckets.set(name, { id: name, public: opts.public });
        return { data: { name }, error: null };
      }),
      from: (bucketName: string) => ({
        upload: vi.fn(async (objectPath: string, data: Buffer | Uint8Array) => {
          const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
          state.objects.set(`${bucketName}/${objectPath}`, buf);
          return { data: { path: objectPath }, error: null };
        }),
        download: vi.fn(async (objectPath: string) => {
          const found = state.objects.get(`${bucketName}/${objectPath}`);
          if (!found) {
            return { data: null, error: { message: "Object not found" } };
          }
          return { data: found, error: null };
        }),
        list: vi.fn(async (prefix: string) => {
          const normalized = prefix.replace(/\/+$/, "");
          const items: Array<{ name: string }> = [];
          for (const key of state.objects.keys()) {
            const fullPrefix = `${bucketName}/${normalized}/`;
            if (key.startsWith(fullPrefix)) {
              items.push({ name: key.slice(fullPrefix.length) });
            }
          }
          return { data: items, error: null };
        }),
        remove: vi.fn(async (paths: string[]) => {
          for (const p of paths) {
            state.objects.delete(`${bucketName}/${p}`);
          }
          return { data: paths, error: null };
        }),
      }),
    },
    from: (table: string) => {
      const ctx = {
        filters: [] as Array<{ op: string; col: string; val: unknown }>,
        op: "select" as "select" | "update" | "insert" | "delete",
        patch: null as Record<string, unknown> | null,
      };
      const exec = () => {
        if (table === "leads_extraidos") {
          const matched = applyFilters(state.leads, ctx.filters);
          if (ctx.op === "update" && ctx.patch) {
            for (const row of matched) Object.assign(row, ctx.patch);
            return matched;
          }
          return matched;
        }
        if (table === "automation_logs" && ctx.op === "insert" && ctx.patch) {
          state.automationLogs.push(ctx.patch);
          return [ctx.patch];
        }
        return [];
      };
      const builder: Record<string, unknown> = {
        select: () => builder,
        update: (patch: Record<string, unknown>) => {
          ctx.op = "update";
          ctx.patch = patch;
          return builder;
        },
        insert: (row: Record<string, unknown>) => {
          ctx.op = "insert";
          ctx.patch = row;
          exec();
          return Promise.resolve({ data: [row], error: null });
        },
        eq: (col: string, val: unknown) => {
          ctx.filters.push({ op: "eq", col, val });
          return builder;
        },
        in: (col: string, val: unknown[]) => {
          ctx.filters.push({ op: "in", col, val });
          return builder;
        },
        is: (col: string, val: unknown) => {
          ctx.filters.push({ op: "is", col, val });
          return builder;
        },
        not: (col: string, _op2: string, val: unknown) => {
          ctx.filters.push({ op: "not", col, val });
          return builder;
        },
        lt: (col: string, val: unknown) => {
          ctx.filters.push({ op: "lt", col, val });
          return builder;
        },
        order: () => builder,
        limit: () => builder,
        maybeSingle: async () => {
          const rows = exec();
          return { data: rows[0] ?? null, error: null };
        },
        then: (
          resolve: (res: { data: Array<Record<string, unknown>>; error: null }) => void
        ) => {
          const rows = exec();
          resolve({ data: rows, error: null });
        },
      };
      return builder;
    },
  };

  return { state, supabase: supabase as unknown as typeof supabaseAdmin };
}

describe("Impeccable-First, HTML Preservation & In-Place Repair", () => {
  const originalFetch = globalThis.fetch;
  const createdDirs: string[] = [];

  async function mkTmp(prefix: string): Promise<string> {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
    createdDirs.push(dir);
    return dir;
  }

  beforeEach(() => {
    vi.clearAllMocks();
    resetPreviewZipBucketCacheForTests();
    hoisted.deployToVercelOverride = null;
    hoisted.supabaseProxyTarget.current = null;
    delete process.env.SITE_EXTERNAL_VISION_QA_ENABLED;
    delete process.env.OPENCODE_REPAIR_TIMEOUT_MS;

    hoisted.getAiKeys.mockResolvedValue({ ...EMPTY_KEYS, openrouter: "sk-or-test" });
    hoisted.requireSitesAdmin.mockResolvedValue({
      ok: true,
      ctx: { clientId: "tenant-1", userId: "admin-1" },
    });
    hoisted.resolveAutonomousPreviewModels.mockResolvedValue({
      compatible: true,
      buildModelRef: "openrouter:google/gemini-2.5-pro",
      repairModelRef: "openrouter:google/gemini-2.5-flash",
      qaModelRef: "openrouter:google/gemini-2.5-flash",
      smallModelRef: "openrouter:google/gemini-2.5-flash",
      providerLabel: "OpenRouter",
    });
    hoisted.isSitePreviewAllowedForLead.mockResolvedValue(true);
    hoisted.guardTenantAiQuota.mockResolvedValue({ allowed: true });
    hoisted.isClientAdminCached.mockResolvedValue(false);
    hoisted.createTrackedPreviewUrl.mockResolvedValue({ tracked: false });
    hoisted.detectImpeccableAntiPatterns.mockResolvedValue({
      clean: true,
      issuesCount: 0,
      blockingIssues: 0,
      advisoryIssues: 0,
      issues: [],
      findings: [],
      rawOutput: "[]",
    });
  });

  afterEach(async () => {
    globalThis.fetch = originalFetch;
    for (const d of createdDirs.splice(0)) {
      await fs.rm(d, { recursive: true, force: true }).catch(() => {});
    }
  });

  it("a) Build cria index.html -> repair falha/timeout -> restaura bestHtml, hasValidHtml=true, salva backup local + Storage durável e preserva last_defects", async () => {
    const htmlWithFormDefect = buildCleanHtml({
      body: '<form action="/contato"><input type="text" name="nome"><button type="submit">Enviar</button></form>',
    });
    expect(Buffer.byteLength(htmlWithFormDefect, "utf-8")).toBeGreaterThan(200);

    // 1. Teste unitário direto de generateSiteWithAutoCorrection
    const ws = await mkTmp("impeccable-loop-");
    let callIdx = 0;
    hoisted.runOpenCodeHeadless.mockImplementation(async (opts: { workspaceDir: string; mode?: string }) => {
      callIdx += 1;
      if (callIdx === 1) {
        await fs.writeFile(path.join(opts.workspaceDir, "index.html"), htmlWithFormDefect, "utf-8");
        return {
          success: true,
          generatedFiles: ["index.html"],
          stdout: "",
          stderr: "",
          durationMs: 250,
          skillActivated: false,
        };
      }
      // Repair corrompe parcialmente e dá timeout!
      await fs.writeFile(path.join(opts.workspaceDir, "index.html"), "<html>corrupted", "utf-8");
      return {
        success: false,
        generatedFiles: [],
        stdout: "",
        stderr: "",
        durationMs: 360_000,
        error: "OpenCode repair timeout após 360000ms",
      };
    });

    const loopRes = await generateSiteWithAutoCorrection({
      workspaceDir: ws,
      leadName: "Clínica Aurora",
      niche: "Odontologia",
      browserSession: createQaBrowserSession(async () => null),
    });

    expect(loopRes.success).toBe(false);
    expect(loopRes.rolledBack).toBe(true);
    expect(loopRes.hasValidHtml).toBe(true);
    expect(loopRes.run.success).toBe(true); // buildRun válido preservado
    expect(loopRes.lastRepairError).toContain("timeout");
    expect(await fs.readFile(path.join(ws, "index.html"), "utf-8")).toBe(htmlWithFormDefect);

    // 2. Fluxo completo no processSingleLeadPreview preservando backup local + Storage + last_defects
    const leadId = 7101;
    const backupDir = path.resolve(process.cwd(), "storage", "previews", String(leadId));
    createdDirs.push(backupDir);

    const workerWs = await mkTmp("worker-ws-a-");
    hoisted.provisionLeadWorkspace.mockResolvedValue({
      workspaceDir: workerWs,
      photosCount: 0,
    });

    const leadRow: Record<string, unknown> = {
      id: leadId,
      client_id: "tenant-preserve",
      remoteJid: "test-7101@local",
      nome_negocio: "Clínica Aurora",
      ramo_negocio: "Odontologia",
      previa_status: "PREVIA_SOLICITADA",
      previa_tentativas: 0,
      business_details: {
        preview_job: { origin: "manual", manualOverride: true, testMode: true },
      },
    };
    const { state, supabase } = createInMemorySupabaseWithStorage({ leads: [leadRow] });

    callIdx = 0;
    const ok = await processSingleLeadPreview(leadRow, { supabase });
    expect(ok).toBe(false);
    expect(leadRow.previa_status).toBe("PREVIA_RETRY_PENDENTE");

    const bd = leadRow.business_details as { preview_job?: Record<string, unknown> };
    expect(bd.preview_job?.has_recoverable_html).toBe(true);
    const expectedStoragePath = buildRecoverableHtmlStoragePath("tenant-preserve", leadId);
    expect(bd.preview_job?.recoverable_html_path).toBe(expectedStoragePath);
    expect(Array.isArray(bd.preview_job?.last_defects)).toBe(true);
    expect((bd.preview_job?.last_defects as string[]).some((d) => d.includes("unlocked-preview-form"))).toBe(true);

    // Backup local + Storage durável gravados
    expect(await fs.readFile(path.join(backupDir, "index.html"), "utf-8")).toBe(htmlWithFormDefect);
    const storedGz = state.objects.get(`${PREVIEW_ZIP_BUCKET}/${expectedStoragePath}`);
    expect(storedGz).toBeDefined();
    expect(zlib.gunzipSync(storedGz!).toString("utf-8")).toBe(htmlWithFormDefect);
  });

  it("b) Tentativa 2 / retry repair restaura do Storage quando backupDir sumiu, passa last_defects e faz fallback limpo para build se repair falhar", async () => {
    const leadId = 7102;
    const clientId = "tenant-storage-restore";
    const backupDir = path.resolve(process.cwd(), "storage", "previews", String(leadId));
    createdDirs.push(backupDir);
    await fs.rm(backupDir, { recursive: true, force: true }).catch(() => {});

    const seedWs = await mkTmp("seed-storage-");
    const htmlWithFormDefect = buildCleanHtml({
      body: '<form action="/agendar"><input type="text"><button type="submit">Enviar</button></form>',
    });
    await fs.writeFile(path.join(seedWs, "index.html"), htmlWithFormDefect, "utf-8");

    const storagePath = buildRecoverableHtmlStoragePath(clientId, leadId);
    const leadRow: Record<string, unknown> = {
      id: leadId,
      client_id: clientId,
      remoteJid: "test-7102@local",
      nome_negocio: "Clínica Aurora",
      ramo_negocio: "Odontologia",
      previa_status: "PREVIA_RETRY_PENDENTE",
      previa_tentativas: 1,
      business_details: {
        preview_retry_after: new Date(Date.now() - 10_000).toISOString(),
        preview_job: {
          origin: "manual",
          manualOverride: true,
          testMode: true,
          has_recoverable_html: true,
          recoverable_html_path: storagePath,
          last_defects: ["[unlocked-preview-form] Prévia contém 1 form destravado"],
        },
      },
    };

    const { supabase } = createInMemorySupabaseWithStorage({ leads: [leadRow] });
    const saved = await saveRecoverableHtmlBackup({
      clientId,
      leadId,
      workspaceDir: seedWs,
      supabase,
    });
    expect(saved.ok).toBe(true);

    // backupDir local NÃO existe — deve restaurar do Storage durável!
    const workerWs = await mkTmp("worker-ws-b-");
    hoisted.provisionLeadWorkspace.mockResolvedValue({
      workspaceDir: workerWs,
      photosCount: 0,
    });

    const observedModes: Array<string | undefined> = [];
    const observedPrompts: string[] = [];
    hoisted.runOpenCodeHeadless.mockImplementation(async (opts: { mode?: string; additionalPrompt?: string }) => {
      observedModes.push(opts.mode);
      observedPrompts.push(opts.additionalPrompt || "");
      return {
        success: false,
        generatedFiles: [],
        stdout: "",
        stderr: "",
        durationMs: 5_000,
        error: "Repair/build falhou novamente",
      };
    });

    const ok = await processSingleLeadPreview(leadRow, { supabase });
    expect(ok).toBe(false);
    // Tentou repair com rotação (2 tentativas) usando last_defects e, ao falhar em HTML irrecuperável, fez fallback limpo para build
    expect(observedModes).toEqual(["repair", "repair", "build"]);
    expect(observedPrompts[0]).toContain("unlocked-preview-form");
    // Como nem repair nem rebuild produziram HTML válido, limpa has_recoverable_html para não ficar em loop
    const bd = leadRow.business_details as { preview_job?: Record<string, unknown> };
    expect(bd.preview_job?.has_recoverable_html).toBe(false);

    // Agora simula tentativa 3 com backup local recuperável (retry_mode: "repair") -> sucesso direto em mode: "repair"
    await fs.mkdir(backupDir, { recursive: true });
    await fs.writeFile(path.join(backupDir, "index.html"), htmlWithFormDefect, "utf-8");
    leadRow.previa_status = "PREVIA_RETRY_PENDENTE";
    leadRow.previa_tentativas = 2;
    (leadRow.business_details as { preview_retry_after: unknown; preview_job: Record<string, unknown> }).preview_retry_after = null;
    (leadRow.business_details as { preview_job: Record<string, unknown> }).preview_job.has_recoverable_html = true;
    (leadRow.business_details as { preview_job: Record<string, unknown> }).preview_job.retry_mode = "repair";

    const cleanHtml = buildCleanHtml();
    const workerWs3 = await mkTmp("worker-ws-b3-");
    hoisted.provisionLeadWorkspace.mockResolvedValue({
      workspaceDir: workerWs3,
      photosCount: 0,
    });
    hoisted.runOpenCodeHeadless.mockImplementationOnce(async (opts: { workspaceDir: string; mode?: string }) => {
      expect(opts.mode).toBe("repair");
      await fs.writeFile(path.join(opts.workspaceDir, "index.html"), cleanHtml, "utf-8");
      return {
        success: true,
        generatedFiles: ["index.html"],
        stdout: "",
        stderr: "",
        durationMs: 1200,
      };
    });
    hoisted.deployToVercelOverride = async () => ({
      success: true,
      url: "https://clinica-aurora-7102.vercel.app",
      targetUrl: "https://clinica-aurora-7102.vercel.app",
      deploymentId: "dpl_7102",
      projectName: "clinica-aurora",
      buildStage: "preview",
    });
    globalThis.fetch = vi.fn(async () =>
      new Response(cleanHtml, {
        status: 200,
        headers: { "X-Robots-Tag": "noindex, nofollow" },
      })
    ) as unknown as typeof fetch;

    const ok3 = await processSingleLeadPreview(leadRow, { supabase });
    expect(ok3).toBe(true);
    expect(leadRow.previa_status).toBe("PREVIA_PRONTA");
  }, 45_000);

  it("c) retryOrRegenerateSitePreview sem retryMode em falha com has_recoverable_html=true escolhe 'repair'; retryMode='rebuild' limpa flags e força recriação", async () => {
    const lead: Record<string, unknown> = {
      id: 7103,
      client_id: "tenant-retry-mode",
      remoteJid: "test-7103@local",
      nome_negocio: "Padaria Central",
      previa_status: "PREVIA_FALHOU",
      previa_tentativas: 2,
      business_details: {
        preview_job: {
          runId: "old-run-7103",
          has_recoverable_html: true,
          recoverable_html_path: "tenant-retry-mode/lead-7103/recoverable-index.html.gz",
          last_defects: ["[css-invalid] erro"],
        },
      },
    };
    const { supabase } = createInMemorySupabaseWithStorage({ leads: [lead] });

    const repairRetry = await retryOrRegenerateSitePreview({
      clientId: "tenant-retry-mode",
      leadId: 7103,
      supabase,
    });
    expect(repairRetry.ok).toBe(true);
    expect(repairRetry.retryMode).toBe("repair");

    let job = (lead.business_details as { preview_job: Record<string, unknown> }).preview_job;
    expect(job.has_recoverable_html).toBe(true);
    expect(job.retry_mode).toBe("repair");
    expect(job.force_fresh_build).toBe(false);
    expect(job.last_defects).toEqual(["[css-invalid] erro"]);
    expect(job.recoverable_html_path).toBe("tenant-retry-mode/lead-7103/recoverable-index.html.gz");

    // Agora solicita rebuild explícito
    lead.previa_status = "PREVIA_FALHA_DEFINITIVA";
    const rebuildRetry = await retryOrRegenerateSitePreview({
      clientId: "tenant-retry-mode",
      leadId: 7103,
      retryMode: "rebuild",
      supabase,
    });
    expect(rebuildRetry.ok).toBe(true);
    expect(rebuildRetry.retryMode).toBe("rebuild");

    job = (lead.business_details as { preview_job: Record<string, unknown> }).preview_job;
    expect(job.has_recoverable_html).toBe(false);
    expect(job.retry_mode).toBe("rebuild");
    expect(job.force_fresh_build).toBe(true);
    expect(job.last_defects).toBeUndefined();
    expect(job.recoverable_html_path).toBeUndefined();
  });

  it("d) Gate Impeccable-First: Vision desligada por padrão, impeccable-detector é telemetria (não bloqueia), defeitos físicos continuam bloqueando", async () => {
    expect(DEFAULT_LOCAL_REPAIR_TIMEOUT_MS).toBe(0);
    expect(resolveLocalQaTimeouts().repairTimeoutMs).toBe(0);

    const ws = await mkTmp("impeccable-gate-");
    const cleanHtml = buildCleanHtml();
    await fs.writeFile(path.join(ws, "index.html"), cleanHtml, "utf-8");

    // Detector reporta anti-patterns mas não deve bloquear evaluateSiteQuality
    hoisted.detectImpeccableAntiPatterns.mockResolvedValue({
      clean: false,
      issuesCount: 2,
      blockingIssues: 2,
      advisoryIssues: 0,
      issues: ["dark-glow", "kicker-above-heading"],
      findings: [
        {
          rule: "dark-glow",
          severity: "warning",
          selector: ".hero",
          message: "glow",
          advisory: false,
        },
      ],
      rawOutput: "[]",
    });

    const evalClean = await evaluateSiteQuality(ws, {
      browserSession: createQaBrowserSession(async () => null),
    });
    expect(evalClean.violations).toEqual([]);
    expect(evalClean.detector.blockingIssues).toBe(2);

    // generateSiteWithAutoCorrection com qaModelRef NÃO roda Vision sem enableVisionCritique=true
    hoisted.runOpenCodeHeadless.mockImplementationOnce(async (opts: { workspaceDir: string }) => {
      await fs.writeFile(path.join(opts.workspaceDir, "index.html"), cleanHtml, "utf-8");
      return {
        success: true,
        generatedFiles: ["index.html"],
        stdout: "",
        stderr: "",
        durationMs: 100,
        skillActivated: false, // também NÃO deve bloquear por skillActivated=false
      };
    });

    const genRes = await generateSiteWithAutoCorrection({
      workspaceDir: ws,
      leadName: "Clínica Aurora",
      niche: "Odontologia",
      qaModelRef: "openrouter:google/gemini-2.5-flash",
      browserSession: createQaBrowserSession(async () => null),
    });
    expect(genRes.success).toBe(true);
    expect(hoisted.critiqueWithVision).not.toHaveBeenCalled();
    // Nota honesta: detector.clean === false com 2 achados estilísticos desconta pontos abaixo de 90
    expect(genRes.localQaReport?.score).toBe(82);
    expect(genRes.localQaReport?.critique.summary).toBe(
      "Aprovado no check físico com ressalvas do detector Impeccable (dark-glow, kicker-above-heading)."
    );

    // Defeitos físicos reais continuam bloqueando: css-invalid e unlocked-preview-form
    await fs.writeFile(
      path.join(ws, "index.html"),
      buildCleanHtml({ css: ".broken { color: ;;; {" }),
      "utf-8"
    );
    const evalCssInvalid = await evaluateSiteQuality(ws, {
      browserSession: createQaBrowserSession(async () => null),
    });
    expect(evalCssInvalid.violations.some((v) => v.code === "css-invalid")).toBe(true);

    await fs.writeFile(
      path.join(ws, "index.html"),
      buildCleanHtml({
        body: '<form action="/lead"><input type="text"><button type="submit">Enviar</button></form>',
      }),
      "utf-8"
    );
    const evalFormUnlocked = await evaluateSiteQuality(ws, {
      browserSession: createQaBrowserSession(async () => null),
    });
    expect(evalFormUnlocked.violations.some((v) => v.code === "unlocked-preview-form")).toBe(true);
  });

  it("h) M1: falha antes da restauração (provisionLeadWorkspace rejeita) preserva has_recoverable_html=true e recoverable_html_path sem chamar OpenCode", async () => {
    const leadId = 7103;
    const clientId = "tenant-m1-preserve";
    const storagePath = buildRecoverableHtmlStoragePath(clientId, leadId);
    const leadRow: Record<string, unknown> = {
      id: leadId,
      client_id: clientId,
      remoteJid: "test-7103@local",
      nome_negocio: "Clínica Aurora",
      ramo_negocio: "Odontologia",
      previa_status: "PREVIA_RETRY_PENDENTE",
      previa_tentativas: 1,
      business_details: {
        preview_retry_after: new Date(Date.now() - 10_000).toISOString(),
        preview_job: {
          origin: "manual",
          manualOverride: true,
          testMode: true,
          has_recoverable_html: true,
          recoverable_html_path: storagePath,
          last_defects: ["[unlocked-preview-form] Prévia contém 1 form destravado"],
        },
      },
    };
    const { supabase } = createInMemorySupabaseWithStorage({ leads: [leadRow] });
    hoisted.provisionLeadWorkspace.mockRejectedValue(new Error("Maps indisponível (falha transitória)"));

    const ok = await processSingleLeadPreview(leadRow, { supabase });
    expect(ok).toBe(false);
    expect(hoisted.runOpenCodeHeadless).not.toHaveBeenCalled();

    const bd = leadRow.business_details as { preview_job?: Record<string, unknown> };
    expect(bd.preview_job?.has_recoverable_html).toBe(true);
    expect(bd.preview_job?.recoverable_html_path).toBe(storagePath);
    expect((bd.preview_job?.last_defects as string[]).some((d) => d.includes("unlocked-preview-form"))).toBe(true);
  });

  it("i) M2: correctSiteQuality ignora defeitos operacionais ([opencode]/[repair-failed]) em HTML limpo sem chamar OpenCode, mas mantém [qa-smoke] para acionar reparo", async () => {
    const ws = await mkTmp("impeccable-m2-");
    await fs.writeFile(path.join(ws, "index.html"), buildCleanHtml(), "utf-8");

    const res = await correctSiteQuality({
      workspaceDir: ws,
      leadName: "Clínica Aurora",
      niche: "Odontologia",
      defects: [
        "[opencode] provider indisponível",
        "[repair-failed] OpenCode repair timeout",
      ],
      browserSession: createQaBrowserSession(async () => null),
    });
    expect(res.success).toBe(true);
    expect(res.hasValidHtml).toBe(true);
    expect(hoisted.runOpenCodeHeadless).not.toHaveBeenCalled();

    // [qa-smoke] NÃO é mais descartado: aciona repair real em-place
    hoisted.runOpenCodeHeadless.mockResolvedValueOnce({
      success: true,
      generatedFiles: ["index.html"],
      stdout: "",
      stderr: "",
      durationMs: 120,
    });
    const smokeRes = await correctSiteQuality({
      workspaceDir: ws,
      leadName: "Clínica Aurora",
      niche: "Odontologia",
      defects: ["[qa-smoke] 1 foto indisponível no deploy: fotos/foto-01.jpg (HTTP 404)"],
      browserSession: createQaBrowserSession(async () => null),
    });
    expect(smokeRes.attempts).toBe(1);
    expect(hoisted.runOpenCodeHeadless).toHaveBeenCalledTimes(1);
    expect(hoisted.runOpenCodeHeadless).toHaveBeenCalledWith(
      expect.objectContaining({
        mode: "repair",
        additionalPrompt: expect.stringContaining("qa-smoke"),
      })
    );
  });

  it("e) Isolamento multi-tenant em saveRecoverableHtmlBackup / restoreRecoverableHtmlBackup rejeita traversal e outro tenant", async () => {
    const ws = await mkTmp("tenant-iso-");
    const html = buildCleanHtml();
    await fs.writeFile(path.join(ws, "index.html"), html, "utf-8");

    const { state, supabase } = createInMemorySupabaseWithStorage();

    // Traversal em clientId/leadId é rejeitado fail-open
    const badSave = await saveRecoverableHtmlBackup({
      clientId: "../tenant-b",
      leadId: 10,
      workspaceDir: ws,
      supabase,
    });
    expect(badSave.ok).toBe(false);

    // Salva válido no tenant-a
    const okSave = await saveRecoverableHtmlBackup({
      clientId: "tenant-a",
      leadId: 10,
      workspaceDir: ws,
      supabase,
    });
    expect(okSave.ok).toBe(true);
    expect(okSave.path).toBe("tenant-a/lead-10/recoverable-index.html.gz");
    expect(state.objects.has(`${PREVIEW_ZIP_BUCKET}/${okSave.path}`)).toBe(true);

    // Outro tenant NÃO consegue restaurar o path do tenant-a nem usar traversal
    const restoreDir = await mkTmp("tenant-b-restore-");
    expect(
      await restoreRecoverableHtmlBackup({
        clientId: "tenant-b",
        leadId: 10,
        workspaceDir: restoreDir,
        storagePath: okSave.path,
        supabase,
      })
    ).toBe(false);
    expect(
      await restoreRecoverableHtmlBackup({
        clientId: "tenant-b",
        leadId: 10,
        workspaceDir: restoreDir,
        storagePath: "tenant-b/../tenant-a/lead-10/recoverable-index.html.gz",
        supabase,
      })
    ).toBe(false);

    // Tenant correto consegue restaurar e grava index.html
    expect(
      await restoreRecoverableHtmlBackup({
        clientId: "tenant-a",
        leadId: 10,
        workspaceDir: restoreDir,
        supabase,
      })
    ).toBe(true);
    expect(await fs.readFile(path.join(restoreDir, "index.html"), "utf-8")).toBe(html);

    // Respeita limite RECOVERABLE_HTML_MAX_BYTES (5 MB)
    expect(RECOVERABLE_HTML_MAX_BYTES).toBe(5 * 1024 * 1024);
  });

  it("f) deployToVercel faz polling até 15x (retornando em READY/ERROR) e verifyDeployedSiteSmoke usa backoff [3000,5000,8000,12000]", async () => {
    expect(SMOKE_CHECK_BACKOFF_MS).toEqual([3_000, 5_000, 8_000, 12_000]);

    const ws = await mkTmp("vercel-poll-");
    await fs.writeFile(path.join(ws, "index.html"), buildCleanHtml(), "utf-8");

    let pollCount = 0;
    globalThis.fetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const s = String(url);
      if (s.includes("/v2/files")) return new Response("{}", { status: 200 });
      if (s.endsWith("/v13/deployments") && init?.method === "POST") {
        return new Response(
          JSON.stringify({ id: "dpl_poll_1", url: "poll-site.vercel.app", readyState: "BUILDING" }),
          { status: 200 }
        );
      }
      if (s.includes("/v13/deployments/dpl_poll_1")) {
        pollCount += 1;
        return new Response(
          JSON.stringify({
            id: "dpl_poll_1",
            url: "poll-site.vercel.app",
            readyState: pollCount >= 7 ? "READY" : "BUILDING",
          }),
          { status: 200 }
        );
      }
      return new Response("{}", { status: 200 });
    }) as unknown as typeof fetch;

    const okDeploy = await deployToVercel({
      workspaceDir: ws,
      projectName: "Clínica Poll",
      token: "tok-test",
      pollIntervalMs: 1,
      pollMaxAttempts: 15,
    });
    expect(okDeploy.success).toBe(true);
    expect(pollCount).toBe(7);

    // Verifica saída imediata em ERROR
    let errPoll = 0;
    globalThis.fetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const s = String(url);
      if (s.includes("/v2/files")) return new Response("{}", { status: 200 });
      if (s.endsWith("/v13/deployments") && init?.method === "POST") {
        return new Response(
          JSON.stringify({ id: "dpl_err_1", url: "err-site.vercel.app", readyState: "INITIALIZING" }),
          { status: 200 }
        );
      }
      if (s.includes("/v13/deployments/dpl_err_1")) {
        errPoll += 1;
        return new Response(JSON.stringify({ id: "dpl_err_1", readyState: "ERROR" }), {
          status: 200,
        });
      }
      return new Response("{}", { status: 200 });
    }) as unknown as typeof fetch;

    const errDeploy = await deployToVercel({
      workspaceDir: ws,
      projectName: "Clínica Erro",
      token: "tok-test",
      pollIntervalMs: 1,
      pollMaxAttempts: 15,
    });
    expect(errDeploy.success).toBe(false);
    expect(errPoll).toBe(1);

    globalThis.fetch = vi.fn(async () =>
      new Response("<!doctype html><html><body><h1>Ok</h1></body></html>", {
        status: 200,
        headers: { "X-Robots-Tag": "noindex, nofollow" },
      })
    ) as unknown as typeof fetch;
    const smokeRes = await verifyDeployedSiteSmoke("https://poll-site.vercel.app", []);
    expect(smokeRes.ok).toBe(true);
  });

  it("g) APIs GET /api/sites/previews, GET /api/sites/previews/[leadId] e POST action=retry expõem hasRecoverableHtml e retryMode", async () => {
    const lead: Record<string, unknown> = {
      id: 7200,
      client_id: "tenant-1",
      nome_negocio: "Studio API",
      ramo_negocio: "Arquitetura",
      telefone: null,
      remoteJid: "test-7200@local",
      previa_status: "PREVIA_FALHOU",
      previa_tentativas: 1,
      link_previa: null,
      business_details: {
        preview_job: {
          origin: "manual",
          testMode: true,
          has_recoverable_html: true,
          recoverable_html_path: "tenant-1/lead-7200/recoverable-index.html.gz",
          last_defects: ["[unlocked-preview-form] form"],
        },
      },
    };
    const { supabase } = createInMemorySupabaseWithStorage({ leads: [lead] });
    hoisted.supabaseProxyTarget.current = supabase;

    const listRes = await listPreviewsGet(
      new NextRequest("http://localhost:3000/api/sites/previews")
    );
    expect(listRes.status).toBe(200);
    const listJson = (await listRes.json()) as { items: Array<{ hasRecoverableHtml?: boolean }> };
    expect(listJson.items[0]?.hasRecoverableHtml).toBe(true);

    const detailRes = await detailPreviewGet(
      new NextRequest("http://localhost:3000/api/sites/previews/7200"),
      { params: Promise.resolve({ leadId: "7200" }) }
    );
    expect(detailRes.status).toBe(200);
    const detailJson = (await detailRes.json()) as { preview: { hasRecoverableHtml?: boolean } };
    expect(detailJson.preview.hasRecoverableHtml).toBe(true);

    const badPostRes = await detailPreviewPost(
      new NextRequest("http://localhost:3000/api/sites/previews/7200", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "retry", retryMode: "invalid-mode" }),
      }),
      { params: Promise.resolve({ leadId: "7200" }) }
    );
    expect(badPostRes.status).toBe(400);

    const repairPostRes = await detailPreviewPost(
      new NextRequest("http://localhost:3000/api/sites/previews/7200", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "retry", retryMode: "repair" }),
      }),
      { params: Promise.resolve({ leadId: "7200" }) }
    );
    expect(repairPostRes.status).toBe(200);
    const repairPostJson = (await repairPostRes.json()) as { retryMode?: string };
    expect(repairPostJson.retryMode).toBe("repair");
  });
});
