// @vitest-environment node
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TripleQAReport } from "../qa-inspector";
import { buildOfflinePreviewZipFromEntries, PREVIEW_ZIP_BUCKET } from "../preview-archive";
import { PREVIEW_TRACK_PREFIX } from "@/lib/preview-tracking";

const TENANT_ID = "tenant-forensic-worker";

const store = vi.hoisted(() => ({
  leads: [] as Array<Record<string, unknown>>,
  appSettings: new Map<string, string>(),
  storageFiles: new Map<string, Buffer>(),
  channelConnections: [] as Array<Record<string, unknown>>,
  agentSettings: [] as Array<Record<string, unknown>>,
}));

const hoisted = vi.hoisted(() => ({
  provisionLeadWorkspace: vi.fn(),
  ensureWorkspaceOpencode: vi.fn(),
  generateSiteWithAutoCorrection: vi.fn(),
  correctSiteQuality: vi.fn(),
  editSiteWithImpeccable: vi.fn(),
  deployToVercel: vi.fn(),
  verifyDeployedSiteSmoke: vi.fn(),
  resolveAutonomousPreviewModels: vi.fn(),
  signOpenCodeBridgeToken: vi.fn(() => "mock-bridge-token"),
  guardTenantAiQuota: vi.fn(),
  isClientAdminCached: vi.fn(),
  isSitePreviewAllowedForLead: vi.fn(),
  logTokenUsage: vi.fn(),
  sendMessage: vi.fn(),
  promoteLeadBySystemSignal: vi.fn(),
}));

interface MockFilter {
  op: "eq" | "in" | "lt" | "not" | "is";
  col: string;
  val: unknown;
}

function createInMemorySupabase() {
  const from = (table: string) => {
    const filters: MockFilter[] = [];
    let updatePayload: Record<string, unknown> | null = null;
    let isDelete = false;

    const matchRow = (row: Record<string, unknown>) =>
      filters.every((f) => {
        if (f.op === "eq") return String(row[f.col] ?? "") === String(f.val ?? "");
        if (f.op === "in") {
          return Array.isArray(f.val) && f.val.some((v) => String(v) === String(row[f.col] ?? ""));
        }
        if (f.op === "lt") return Number(row[f.col] ?? 0) < Number(f.val ?? 0);
        if (f.op === "not" && f.val === null) return row[f.col] !== null && row[f.col] !== undefined;
        if (f.op === "is" && f.val === null) return row[f.col] === null || row[f.col] === undefined;
        return true;
      });

    const exec = () => {
      if (table === "leads_extraidos") {
        const matched = store.leads.filter(matchRow);
        if (isDelete) {
          for (const m of matched) {
            const idx = store.leads.indexOf(m);
            if (idx >= 0) store.leads.splice(idx, 1);
          }
          return { data: matched, error: null };
        }
        if (updatePayload) {
          for (const row of matched) {
            Object.assign(row, updatePayload);
          }
          return { data: matched, error: null };
        }
        return { data: matched, error: null };
      }
      if (table === "app_settings") {
        const eqKey = filters.find((f) => f.op === "eq" && f.col === "key");
        if (isDelete && eqKey) {
          store.appSettings.delete(String(eqKey.val));
          return { data: null, error: null };
        }
        if (eqKey) {
          const val = store.appSettings.get(String(eqKey.val));
          return {
            data: val !== undefined ? { key: String(eqKey.val), value: val } : null,
            error: null,
          };
        }
        return { data: null, error: null };
      }
      if (table === "agent_settings") {
        return { data: store.agentSettings.filter(matchRow), error: null };
      }
      if (table === "channel_connections") {
        return { data: store.channelConnections.filter(matchRow), error: null };
      }
      return { data: [], error: null };
    };

    const chain: Record<string, unknown> = {
      select: () => chain,
      eq: (col: string, val: unknown) => {
        filters.push({ op: "eq", col, val });
        return chain;
      },
      in: (col: string, val: unknown) => {
        filters.push({ op: "in", col, val });
        return chain;
      },
      lt: (col: string, val: unknown) => {
        filters.push({ op: "lt", col, val });
        return chain;
      },
      not: (col: string, _op: string, val: unknown) => {
        filters.push({ op: "not", col, val });
        return chain;
      },
      is: (col: string, val: unknown) => {
        filters.push({ op: "is", col, val });
        return chain;
      },
      or: () => chain,
      order: () => chain,
      limit: () => chain,
      update: (payload: Record<string, unknown>) => {
        updatePayload = payload;
        return chain;
      },
      delete: () => {
        isDelete = true;
        return chain;
      },
      insert: () => Promise.resolve({ data: null, error: null }),
      upsert: (payload: Record<string, unknown>) => {
        if (table === "app_settings") {
          store.appSettings.set(String(payload.key), String(payload.value ?? ""));
        }
        return Promise.resolve({ data: payload, error: null });
      },
      maybeSingle: () => {
        const res = exec();
        if (Array.isArray(res.data)) {
          return Promise.resolve({ data: res.data[0] ?? null, error: null });
        }
        return Promise.resolve(res);
      },
      then: (resolve: (v: unknown) => unknown) => Promise.resolve(exec()).then(resolve),
    };

    return chain;
  };

  const storage = {
    getBucket: async () => ({ data: { name: PREVIEW_ZIP_BUCKET }, error: null }),
    createBucket: async () => ({ data: {}, error: null }),
    from: () => ({
      getBucket: async () => ({ data: { name: PREVIEW_ZIP_BUCKET }, error: null }),
      createBucket: async () => ({ data: {}, error: null }),
      upload: async (filePath: string, data: Buffer | Uint8Array) => {
        store.storageFiles.set(filePath, Buffer.from(data));
        return { data: { path: filePath }, error: null };
      },
      download: async (filePath: string) => {
        const buf = store.storageFiles.get(filePath);
        if (!buf) {
          return { data: null, error: { message: "Object not found" } };
        }
        return { data: buf, error: null };
      },
      list: async (prefix: string) => {
        const normalizedPrefix = prefix.replace(/\/+$/, "") + "/";
        const items: Array<{ name: string; created_at: string }> = [];
        for (const key of store.storageFiles.keys()) {
          if (!key.startsWith(normalizedPrefix)) continue;
          const rest = key.slice(normalizedPrefix.length);
          if (!rest.includes("/")) {
            items.push({ name: rest, created_at: new Date().toISOString() });
          }
        }
        return { data: items, error: null };
      },
      remove: async (paths: string[]) => {
        for (const p of paths) {
          store.storageFiles.delete(p);
        }
        return { data: paths, error: null };
      },
    }),
  };

  return { from, storage };
}

vi.mock("@/lib/supabase_admin", () => ({
  supabaseAdmin: createInMemorySupabase(),
}));

vi.mock("@/lib/sites/workspace-provisioner", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/sites/workspace-provisioner")>();
  return {
    ...actual,
    provisionLeadWorkspace: (...args: unknown[]) => hoisted.provisionLeadWorkspace(...args),
    ensureWorkspaceOpencode: (...args: unknown[]) => hoisted.ensureWorkspaceOpencode(...args),
  };
});

vi.mock("@/lib/sites/site-generation-loop", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/sites/site-generation-loop")>();
  return {
    ...actual,
    generateSiteWithAutoCorrection: (...args: unknown[]) =>
      hoisted.generateSiteWithAutoCorrection(...args),
    correctSiteQuality: (...args: unknown[]) => hoisted.correctSiteQuality(...args),
    editSiteWithImpeccable: (...args: unknown[]) => hoisted.editSiteWithImpeccable(...args),
  };
});

vi.mock("@/lib/sites/vercel-deployer", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/sites/vercel-deployer")>();
  return {
    ...actual,
    deployToVercel: (...args: unknown[]) => hoisted.deployToVercel(...args),
    verifyDeployedSiteSmoke: (...args: unknown[]) => hoisted.verifyDeployedSiteSmoke(...args),
  };
});

vi.mock("@/lib/sites/autonomous-models", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/sites/autonomous-models")>();
  return {
    ...actual,
    resolveAutonomousPreviewModels: (...args: unknown[]) =>
      hoisted.resolveAutonomousPreviewModels(...args),
  };
});

vi.mock("@/lib/sites/opencode-bridge-auth", () => ({
  signOpenCodeBridgeToken: () => hoisted.signOpenCodeBridgeToken(),
}));

vi.mock("@/lib/ai-quota-guard", () => ({
  guardTenantAiQuota: (...args: unknown[]) => hoisted.guardTenantAiQuota(...args),
}));

vi.mock("@/lib/saas-limits", () => ({
  isClientAdminCached: (...args: unknown[]) => hoisted.isClientAdminCached(...args),
}));

vi.mock("@/lib/sites/preview-policy", () => ({
  isSitePreviewAllowedForLead: (...args: unknown[]) => hoisted.isSitePreviewAllowedForLead(...args),
  resolveSitePreviewPolicyForLeads: vi.fn(async () => new Map()),
}));

vi.mock("@/lib/token-usage", () => ({
  logTokenUsage: (...args: unknown[]) => hoisted.logTokenUsage(...args),
}));

vi.mock("@/lib/channel", () => ({
  sendMessage: (...args: unknown[]) => hoisted.sendMessage(...args),
}));

vi.mock("@/lib/organizer-realtime", () => ({
  promoteLeadBySystemSignal: (...args: unknown[]) => hoisted.promoteLeadBySystemSignal(...args),
}));

vi.mock("@/lib/preview-domains", () => ({
  getVerifiedPreviewDomainOriginForClient: vi.fn(async () => null),
}));

import {
  ensureWorkspacePreviewNoIndex,
  processSingleLeadPreview,
  restoreCodeArtifactsFromBackupDir,
  rollbackSitePreviewVersion,
  selectVisionBrandAnalysisModelRef,
} from "../autonomous-worker-engine";
import { resetOpenCodeBridgeSessionsForTests } from "../opencode-bridge";
import { seedOpenRouterModelsCache } from "@/lib/openrouter-model-discovery";
import { seedNvidiaModelsCache } from "@/lib/nvidia-model-discovery";

const BASE_PREVIEW_HTML = `<!DOCTYPE html>
<html lang="pt-BR">
<head>
  <meta charset="utf-8" />
  <meta name="robots" content="noindex, nofollow" />
  <title>Vidraçaria Araújo</title>
  <style>
    body { margin: 0; font-family: Georgia, serif; background: #fff; color: #0f172a; }
    @media (prefers-reduced-motion: reduce) { * { animation: none !important; } }
  </style>
</head>
<body>
  <main>
    <section id="hero">
      <h1>Vidraçaria Araújo</h1>
      <img src="./fotos/foto-01.jpg" alt="Fachada" />
      <a href="https://wa.me/5575999999999">Solicitar orçamento</a>
    </section>
  </main>
</body>
</html>`;

function makeQaReport(overrides: Partial<TripleQAReport> = {}): TripleQAReport {
  return {
    passed: true,
    score: 92,
    http: { status: 200, responseTimeMs: 45, ok: true },
    dom: {
      totalImages: 1,
      brokenImages: [],
      whatsappLinks: ["https://wa.me/5575999999999"],
      hasHorizontalOverflow: false,
      title: "Vidraçaria Araújo",
      hasH1: true,
    },
    geometry: {
      desktop: {
        viewport: "desktop",
        ok: true,
        violations: [],
        totalImages: 1,
        brokenImages: [],
        whatsappLinks: ["https://wa.me/5575999999999"],
        hasHorizontalOverflow: false,
        title: "Vidraçaria Araújo",
        hasH1: true,
        keyframes: 1,
      },
      mobile: {
        viewport: "mobile",
        ok: true,
        violations: [],
        totalImages: 1,
        brokenImages: [],
        whatsappLinks: ["https://wa.me/5575999999999"],
        hasHorizontalOverflow: false,
        title: "Vidraçaria Araújo",
        hasH1: true,
        keyframes: 1,
      },
    },
    css: { valid: true, errors: [] },
    critique: {
      score: 92,
      strengths: ["Layout limpo"],
      weaknesses: [],
      summary: "Prévia aprovada no QA local.",
    },
    ...overrides,
  };
}

describe("Forensic Hardening — autonomous-worker-engine orchestration", () => {
  const createdDirs: string[] = [];
  const originalFetch = globalThis.fetch;

  async function mkTmp(prefix: string): Promise<string> {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
    createdDirs.push(dir);
    return dir;
  }

  beforeEach(() => {
    store.leads.length = 0;
    store.appSettings.clear();
    store.storageFiles.clear();
    store.channelConnections.length = 0;
    store.agentSettings.length = 0;
    resetOpenCodeBridgeSessionsForTests();
    seedOpenRouterModelsCache([]);
    seedNvidiaModelsCache([]);
    vi.clearAllMocks();

    hoisted.guardTenantAiQuota.mockResolvedValue({ allowed: true });
    hoisted.isClientAdminCached.mockResolvedValue(true);
    hoisted.isSitePreviewAllowedForLead.mockResolvedValue(true);
    hoisted.ensureWorkspaceOpencode.mockResolvedValue(undefined);
    hoisted.logTokenUsage.mockResolvedValue(undefined);
    hoisted.sendMessage.mockResolvedValue({ ok: true, messageId: "msg-1" });
    hoisted.promoteLeadBySystemSignal.mockResolvedValue({ promoted: true });
    hoisted.resolveAutonomousPreviewModels.mockResolvedValue({
      buildModelRef: "openrouter:anthropic/claude-sonnet-4",
      repairModelRef: "openrouter:anthropic/claude-sonnet-4",
      qaModelRef: "openrouter:google/gemini-2.5-flash",
      smallModelRef: "openrouter:google/gemini-2.5-flash",
      providerLabel: "OpenRouter",
      compatible: true,
    });
    hoisted.deployToVercel.mockResolvedValue({
      success: true,
      url: "https://vidracaria-araujo-v2.vercel.app",
      targetUrl: "https://vidracaria-araujo-v2.vercel.app",
      deploymentId: "dpl_v2",
      projectName: "vidracaria-araujo",
      buildStage: "preview",
    });
    hoisted.verifyDeployedSiteSmoke.mockResolvedValue({
      ok: true,
      status: 200,
      responseTimeMs: 95,
      hasNoIndexHeader: true,
      htmlValid: true,
      checkedPhotos: 1,
      brokenPhotos: [],
      attempts: 1,
    });
  });

  afterEach(async () => {
    globalThis.fetch = originalFetch;
    for (const dir of createdDirs.splice(0, createdDirs.length)) {
      await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  });

  it("1) Bug #2904: modo Edição e rollback restauram <meta name='robots' content='noindex, nofollow'> após ZIP offline strip", async () => {
    // 1. Cria ZIP offline real com stripPreviewLocks: true (remove noindex exatamente como no upload da v1)
    const strippedZip = await buildOfflinePreviewZipFromEntries(
      [
        { file: "index.html", buffer: Buffer.from(BASE_PREVIEW_HTML, "utf-8") },
        { file: "fotos/foto-01.jpg", buffer: Buffer.from("jpeg-bytes") },
      ],
      { leadName: "Vidraçaria Araújo", stripPreviewLocks: true }
    );

    const archivePath = `${TENANT_ID}/lead-2904/v1-2904.zip`;
    const versionArchivePath = `${TENANT_ID}/lead-2904/versions/ver-v1-2904.zip`;
    store.storageFiles.set(archivePath, strippedZip.buffer);
    store.storageFiles.set(versionArchivePath, strippedZip.buffer);

    const token = "tok-2904-araujo";
    store.appSettings.set(
      `${PREVIEW_TRACK_PREFIX}${token}`,
      JSON.stringify({
        token,
        clientId: TENANT_ID,
        leadId: 2904,
        remoteJid: "5575999999999@s.whatsapp.net",
        targetUrl: "https://vidracaria-araujo-v1.vercel.app",
        leadName: "Vidraçaria Araújo",
        createdAt: "2026-12-17T22:00:00.000Z",
        expiresAt: "2026-12-30T22:00:00.000Z",
      })
    );

    const leadRow: Record<string, unknown> = {
      id: 2904,
      client_id: TENANT_ID,
      nome_negocio: "Vidraçaria Araújo",
      ramo_negocio: "Vidraçaria",
      remoteJid: "5575999999999@s.whatsapp.net",
      previa_status: "PREVIA_SOLICITADA",
      link_previa: `https://painel.test/p/${token}`,
      previa_qa_score: 90,
      previa_tentativas: 0,
      business_details: {
        preview_archive: {
          bucket: PREVIEW_ZIP_BUCKET,
          path: archivePath,
          fileName: "vidracaria-araujo.zip",
          sizeBytes: strippedZip.sizeBytes,
          sha256: strippedZip.sha256,
          filesCount: strippedZip.filesCount,
          photosCount: strippedZip.photosCount,
          createdAt: "2026-12-17T22:24:47.000Z",
          source: "worker_upload",
        },
        preview_deployment: {
          provider: "vercel",
          deploymentId: "dpl_2904_v1",
          projectName: "vidracaria-araujo",
          targetUrl: "https://vidracaria-araujo-v1.vercel.app",
          buildStage: "preview",
          token,
          trackedUrl: `https://painel.test/p/${token}`,
          createdAt: "2026-12-17T22:24:47.000Z",
          expiresAt: "2026-12-30T22:24:47.000Z",
        },
        preview_versions: [
          {
            versionId: "ver-v1-2904",
            createdAt: "2026-12-17T22:24:47.000Z",
            label: "Versão inicial",
            archivePath: versionArchivePath,
            targetUrl: "https://vidracaria-araujo-expired.vercel.app",
            deploymentId: "dpl_2904_expired",
            projectName: "vidracaria-araujo",
            qaScore: 90,
          },
        ],
        preview_job: {
          runId: "run-edit-2904",
          origin: "manual",
          manualOverride: true,
          retry_mode: "edit",
          previous_ready_status: "PREVIA_PRONTA",
          edit_request: {
            command: "freeform",
            scope: "both",
            instruction: "adicione animacao de scroll profissional",
            includeVisualContext: false,
          },
        },
      },
    };
    store.leads.push(leadRow);

    let htmlSeenByEditTool = "";
    let buildStageSeenByEditTool = "";
    hoisted.editSiteWithImpeccable.mockImplementation(
      async (opts: { workspaceDir: string; buildStage?: string }) => {
        htmlSeenByEditTool = await fs.readFile(path.join(opts.workspaceDir, "index.html"), "utf-8");
        buildStageSeenByEditTool = opts.buildStage || "";
        // Confirma também idempotência ao chamar novamente
        const changedAgain = await ensureWorkspacePreviewNoIndex(opts.workspaceDir);
        expect(changedAgain).toBe(false);
        return {
          success: true,
          attempts: 1,
          violations: [],
          hasValidHtml: true,
          run: { success: true, generatedFiles: ["index.html"], stdout: "", stderr: "", durationMs: 120 },
          localQaReport: makeQaReport(),
        };
      }
    );

    const ok = await processSingleLeadPreview(leadRow);
    createdDirs.push(path.resolve(process.cwd(), "storage", "previews", "2904"));

    expect(ok).toBe(true);
    expect(buildStageSeenByEditTool).toBe("preview");
    expect(htmlSeenByEditTool).toMatch(
      /<meta\b[^>]*name=["']robots["'][^>]*content=["'][^"']*noindex[^"']*["'][^>]*>/i
    );
    expect(hoisted.deployToVercel).toHaveBeenCalledTimes(1);

    // 2. Rollback quando URL antiga expirou (HTTP 410): também restaura noindex antes de republicar prévia na Vercel
    let htmlSeenByRollbackDeploy = "";
    globalThis.fetch = vi.fn(async () => new Response(null, { status: 410 })) as unknown as typeof fetch;
    hoisted.deployToVercel.mockImplementationOnce(async (opts: { workspaceDir: string }) => {
      htmlSeenByRollbackDeploy = await fs.readFile(path.join(opts.workspaceDir, "index.html"), "utf-8");
      return {
        success: true,
        url: "https://vidracaria-araujo-rollback.vercel.app",
        targetUrl: "https://vidracaria-araujo-rollback.vercel.app",
        deploymentId: "dpl_2904_rb",
        projectName: "vidracaria-araujo",
        buildStage: "preview",
      };
    });

    const rbRes = await rollbackSitePreviewVersion({
      clientId: TENANT_ID,
      leadId: 2904,
      versionId: "ver-v1-2904",
    });

    expect(rbRes.ok).toBe(true);
    expect(htmlSeenByRollbackDeploy).toMatch(
      /<meta\b[^>]*name=["']robots["'][^>]*content=["'][^"']*noindex[^"']*["'][^>]*>/i
    );
  });

  it("2) Modo Edição: bloqueia deploy na Vercel ANTES de publicar quando editResult.localQaReport.passed === false", async () => {
    const strippedZip = await buildOfflinePreviewZipFromEntries(
      [{ file: "index.html", buffer: Buffer.from(BASE_PREVIEW_HTML, "utf-8") }],
      { leadName: "Vidraçaria Araújo", stripPreviewLocks: true }
    );
    const archivePath = `${TENANT_ID}/lead-2905/v1-2905.zip`;
    store.storageFiles.set(archivePath, strippedZip.buffer);

    const leadRow: Record<string, unknown> = {
      id: 2905,
      client_id: TENANT_ID,
      nome_negocio: "Vidraçaria Araújo",
      ramo_negocio: "Vidraçaria",
      remoteJid: "5575999990005@s.whatsapp.net",
      previa_status: "PREVIA_SOLICITADA",
      link_previa: "https://painel.test/p/tok-2905",
      previa_qa_score: 90,
      previa_tentativas: 0,
      business_details: {
        preview_archive: {
          bucket: PREVIEW_ZIP_BUCKET,
          path: archivePath,
          fileName: "v1.zip",
          sizeBytes: strippedZip.sizeBytes,
          sha256: strippedZip.sha256,
          filesCount: 1,
          photosCount: 0,
          createdAt: "2026-12-17T22:00:00.000Z",
          source: "worker_upload",
        },
        preview_deployment: {
          provider: "vercel",
          deploymentId: "dpl_2905_v1",
          projectName: "vidracaria-2905",
          targetUrl: "https://vidracaria-2905-v1.vercel.app",
          buildStage: "preview",
          token: "tok-2905",
          trackedUrl: "https://painel.test/p/tok-2905",
          createdAt: "2026-12-17T22:00:00.000Z",
          expiresAt: "2026-12-30T22:00:00.000Z",
        },
        preview_job: {
          runId: "run-edit-fail-qa-2905",
          origin: "manual",
          manualOverride: true,
          retry_mode: "edit",
          previous_ready_status: "PREVIA_PRONTA",
          edit_request: {
            command: "polish",
            scope: "mobile",
            instruction: "Ajustar menu mobile",
          },
        },
      },
    };
    store.leads.push(leadRow);

    // Simula editSiteWithImpeccable retornando success=true mas localQaReport.passed=false
    hoisted.editSiteWithImpeccable.mockResolvedValue({
      success: true,
      attempts: 1,
      violations: [{ code: "broken-mobile-drawer", message: "Drawer mobile 49px" }],
      hasValidHtml: true,
      run: { success: true, generatedFiles: ["index.html"], stdout: "", stderr: "", durationMs: 140 },
      localQaReport: makeQaReport({
        passed: false,
        score: 42,
        geometry: {
          desktop: makeQaReport().geometry.desktop,
          mobile: {
            ...makeQaReport().geometry.mobile,
            ok: false,
            violations: [{ code: "broken-mobile-drawer", message: "Drawer mobile 49px" }],
          },
        },
      }),
    });

    const ok = await processSingleLeadPreview(leadRow);
    expect(ok).toBe(false);
    // CRÍTICO: nunca desperdiçar deploy na Vercel quando QA local já reprovou!
    expect(hoisted.deployToVercel).not.toHaveBeenCalled();
    expect(hoisted.verifyDeployedSiteSmoke).not.toHaveBeenCalled();
    // Prévia anterior no ar preservada intacta
    expect(leadRow.previa_status).toBe("PREVIA_PRONTA");
    expect(leadRow.link_previa).toBe("https://painel.test/p/tok-2905");
    const bd = leadRow.business_details as { preview_job?: { last_edit_error?: string } };
    expect(bd.preview_job?.last_edit_error).toContain("reprovada no QA local");
  });

  it("3) Zero aprovação fake 85/100: bloqueia publicação se localQaReport vier nulo (build e edit)", async () => {
    // Caso A: modo build com generateSiteWithAutoCorrection retornando localQaReport: undefined
    const wsBuild = await mkTmp("ws-null-qa-build-");
    await fs.writeFile(path.join(wsBuild, "INFORMACOES-DO-NEGOCIO.txt"), "Negócio Teste QA Nulo", "utf-8");

    hoisted.provisionLeadWorkspace.mockResolvedValue({
      workspaceDir: wsBuild,
      txtPath: path.join(wsBuild, "INFORMACOES-DO-NEGOCIO.txt"),
      photosCount: 1,
      contactSheets: ["contact-sheets/contact-sheet-01.jpg"],
      learnedDesignGuidelines: "Use tipografia editorial.",
    });

    hoisted.generateSiteWithAutoCorrection.mockImplementation(
      async (opts: { workspaceDir: string }) => {
        await fs.writeFile(path.join(opts.workspaceDir, "index.html"), BASE_PREVIEW_HTML, "utf-8");
        return {
          success: true,
          attempts: 1,
          violations: [],
          hasValidHtml: true,
          run: { success: true, generatedFiles: ["index.html"], stdout: "", stderr: "", durationMs: 200 },
          localQaReport: undefined,
        };
      }
    );

    const buildLead: Record<string, unknown> = {
      id: 2910,
      client_id: TENANT_ID,
      nome_negocio: "Empresa Sem QA Local",
      ramo_negocio: "Serviços",
      remoteJid: "test-2910@local",
      previa_status: "PREVIA_SOLICITADA",
      previa_tentativas: 0,
      business_details: {
        preview_job: {
          runId: "run-null-qa-2910",
          origin: "manual",
          manualOverride: true,
          testMode: true,
        },
      },
    };
    store.leads.push(buildLead);
    createdDirs.push(path.resolve(process.cwd(), "storage", "previews", "2910"));

    const buildOk = await processSingleLeadPreview(buildLead);
    expect(buildOk).toBe(false);
    expect(hoisted.deployToVercel).not.toHaveBeenCalled();
    expect(buildLead.previa_status).toBe("PREVIA_RETRY_PENDENTE");
    expect(buildLead.previa_qa_score).toBeUndefined();
    expect(String(buildLead.previa_error || "")).toContain(
      "QA local não foi concluído; publicação bloqueada por segurança."
    );

    // Caso B: modo edit com editSiteWithImpeccable retornando localQaReport: undefined
    const strippedZip = await buildOfflinePreviewZipFromEntries(
      [{ file: "index.html", buffer: Buffer.from(BASE_PREVIEW_HTML, "utf-8") }],
      { leadName: "Empresa Edit Null QA", stripPreviewLocks: true }
    );
    const archivePath = `${TENANT_ID}/lead-2911/v1-2911.zip`;
    store.storageFiles.set(archivePath, strippedZip.buffer);

    const editLead: Record<string, unknown> = {
      id: 2911,
      client_id: TENANT_ID,
      nome_negocio: "Empresa Edit Null QA",
      ramo_negocio: "Serviços",
      remoteJid: "5511999992911@s.whatsapp.net",
      previa_status: "PREVIA_SOLICITADA",
      link_previa: "https://painel.test/p/tok-2911",
      previa_tentativas: 0,
      business_details: {
        preview_archive: {
          bucket: PREVIEW_ZIP_BUCKET,
          path: archivePath,
          fileName: "v1.zip",
          sizeBytes: strippedZip.sizeBytes,
          sha256: strippedZip.sha256,
          filesCount: 1,
          photosCount: 0,
          createdAt: "2026-12-17T22:00:00.000Z",
          source: "worker_upload",
        },
        preview_deployment: {
          provider: "vercel",
          targetUrl: "https://empresa-2911.vercel.app",
          buildStage: "preview",
        },
        preview_job: {
          runId: "run-null-qa-edit-2911",
          origin: "manual",
          manualOverride: true,
          retry_mode: "edit",
          previous_ready_status: "PREVIA_PRONTA",
          edit_request: { command: "polish", scope: "both", instruction: "Melhorar contraste" },
        },
      },
    };
    store.leads.push(editLead);

    hoisted.editSiteWithImpeccable.mockResolvedValue({
      success: true,
      attempts: 1,
      violations: [],
      hasValidHtml: true,
      run: { success: true, generatedFiles: ["index.html"], stdout: "", stderr: "", durationMs: 100 },
      localQaReport: undefined,
    });

    const editOk = await processSingleLeadPreview(editLead);
    expect(editOk).toBe(false);
    expect(hoisted.deployToVercel).not.toHaveBeenCalled();
    expect(editLead.previa_status).toBe("PREVIA_PRONTA");
    const editBd = editLead.business_details as { preview_job?: { last_edit_error?: string } };
    expect(editBd.preview_job?.last_edit_error).toContain(
      "QA local não foi concluído; publicação bloqueada por segurança."
    );
  });

  it("4) retry_mode: 'repair' copia SOMENTE artefatos de código e preserva fotos/, BRAND-IDENTITY.json, FOTOS-CATALOGO.json, PRODUCT.md, INFORMACOES-DO-NEGOCIO.txt e AGENTS.md frescos", async () => {
    const leadId = 2920;
    const backupDir = path.resolve(process.cwd(), "storage", "previews", String(leadId));
    createdDirs.push(backupDir);
    await fs.rm(backupDir, { recursive: true, force: true }).catch(() => {});
    await fs.mkdir(path.join(backupDir, "fotos"), { recursive: true });

    // Popula backupDir com código anterior + dados/fotos VELHOS que NÃO podem sobrescrever o workspace fresco
    await fs.writeFile(path.join(backupDir, "index.html"), BASE_PREVIEW_HTML, "utf-8");
    await fs.writeFile(path.join(backupDir, "styles.css"), "/* old-styles */ body { color: red; }", "utf-8");
    await fs.writeFile(path.join(backupDir, "tokens.css"), ":root { --accent: #123456; }", "utf-8");
    await fs.writeFile(path.join(backupDir, "script.js"), "console.log('old-script');", "utf-8");
    await fs.writeFile(path.join(backupDir, "main.js"), "console.log('old-main');", "utf-8");
    await fs.writeFile(path.join(backupDir, "DESIGN.md"), "# Old Design System", "utf-8");
    await fs.writeFile(path.join(backupDir, "fotos", "foto-01.jpg"), "STALE_PHOTO_BYTES", "utf-8");
    await fs.writeFile(path.join(backupDir, "BRAND-IDENTITY.json"), '{"stale":true,"seedHex":"#000000"}', "utf-8");
    await fs.writeFile(path.join(backupDir, "FOTOS-CATALOGO.json"), '{"staleCatalog":true}', "utf-8");
    await fs.writeFile(path.join(backupDir, "PRODUCT.md"), "# STALE PRODUCT", "utf-8");
    await fs.writeFile(path.join(backupDir, "INFORMACOES-DO-NEGOCIO.txt"), "STALE BUSINESS INFO", "utf-8");
    await fs.writeFile(path.join(backupDir, "AGENTS.md"), "# STALE AGENTS", "utf-8");

    // Teste unitário direto de restoreCodeArtifactsFromBackupDir
    const unitWs = await mkTmp("unit-repair-ws-");
    await fs.mkdir(path.join(unitWs, "fotos"), { recursive: true });
    await fs.writeFile(path.join(unitWs, "fotos", "foto-01.jpg"), "FRESH_PHOTO_BYTES", "utf-8");
    await fs.writeFile(path.join(unitWs, "BRAND-IDENTITY.json"), '{"fresh":true,"seedHex":"#011747"}', "utf-8");

    const unitRes = await restoreCodeArtifactsFromBackupDir(backupDir, unitWs);
    expect(unitRes.restored).toBe(true);
    expect(unitRes.copiedFiles).toEqual([
      "index.html",
      "styles.css",
      "tokens.css",
      "script.js",
      "main.js",
      "DESIGN.md",
    ]);
    expect(await fs.readFile(path.join(unitWs, "fotos", "foto-01.jpg"), "utf-8")).toBe("FRESH_PHOTO_BYTES");
    expect(await fs.readFile(path.join(unitWs, "BRAND-IDENTITY.json"), "utf-8")).toBe(
      '{"fresh":true,"seedHex":"#011747"}'
    );

    // Teste integrado via processSingleLeadPreview com retry_mode: "repair"
    const freshWs = await mkTmp("ws-repair-fresh-");
    await fs.mkdir(path.join(freshWs, "fotos"), { recursive: true });
    await fs.writeFile(path.join(freshWs, "fotos", "foto-01.jpg"), "FRESH_PHOTO_BYTES_E2E", "utf-8");
    await fs.writeFile(path.join(freshWs, "BRAND-IDENTITY.json"), '{"fresh":true,"logo":{"found":true}}', "utf-8");
    await fs.writeFile(path.join(freshWs, "FOTOS-CATALOGO.json"), '{"freshCatalog":true}', "utf-8");
    await fs.writeFile(path.join(freshWs, "PRODUCT.md"), "# FRESH PRODUCT", "utf-8");
    await fs.writeFile(path.join(freshWs, "INFORMACOES-DO-NEGOCIO.txt"), "FRESH BUSINESS INFO", "utf-8");
    await fs.writeFile(path.join(freshWs, "AGENTS.md"), "# FRESH AGENTS", "utf-8");

    hoisted.provisionLeadWorkspace.mockResolvedValue({
      workspaceDir: freshWs,
      txtPath: path.join(freshWs, "INFORMACOES-DO-NEGOCIO.txt"),
      photosCount: 1,
    });

    const leadRow: Record<string, unknown> = {
      id: leadId,
      client_id: TENANT_ID,
      nome_negocio: "Vidraçaria Araújo",
      ramo_negocio: "Vidraçaria",
      remoteJid: "test-2920@local",
      previa_status: "PREVIA_SOLICITADA",
      previa_tentativas: 0,
      business_details: {
        preview_job: {
          runId: "run-repair-2920",
          origin: "manual",
          manualOverride: true,
          testMode: true,
          retry_mode: "repair",
          has_recoverable_html: true,
          last_defects: ["[detector-low-contrast] contraste baixo"],
        },
      },
    };
    store.leads.push(leadRow);

    let snapshotDuringRepair: Record<string, string> = {};
    hoisted.correctSiteQuality.mockImplementation(async (opts: { workspaceDir: string }) => {
      snapshotDuringRepair = {
        indexHtml: await fs.readFile(path.join(opts.workspaceDir, "index.html"), "utf-8"),
        stylesCss: await fs.readFile(path.join(opts.workspaceDir, "styles.css"), "utf-8"),
        tokensCss: await fs.readFile(path.join(opts.workspaceDir, "tokens.css"), "utf-8"),
        scriptJs: await fs.readFile(path.join(opts.workspaceDir, "script.js"), "utf-8"),
        mainJs: await fs.readFile(path.join(opts.workspaceDir, "main.js"), "utf-8"),
        designMd: await fs.readFile(path.join(opts.workspaceDir, "DESIGN.md"), "utf-8"),
        foto01: await fs.readFile(path.join(opts.workspaceDir, "fotos", "foto-01.jpg"), "utf-8"),
        brandIdentity: await fs.readFile(path.join(opts.workspaceDir, "BRAND-IDENTITY.json"), "utf-8"),
        catalog: await fs.readFile(path.join(opts.workspaceDir, "FOTOS-CATALOGO.json"), "utf-8"),
        productMd: await fs.readFile(path.join(opts.workspaceDir, "PRODUCT.md"), "utf-8"),
        businessTxt: await fs.readFile(path.join(opts.workspaceDir, "INFORMACOES-DO-NEGOCIO.txt"), "utf-8"),
        agentsMd: await fs.readFile(path.join(opts.workspaceDir, "AGENTS.md"), "utf-8"),
      };
      return {
        success: true,
        attempts: 1,
        violations: [],
        hasValidHtml: true,
        run: { success: true, generatedFiles: ["index.html"], stdout: "", stderr: "", durationMs: 180 },
        localQaReport: makeQaReport(),
      };
    });

    const ok = await processSingleLeadPreview(leadRow);
    expect(ok).toBe(true);
    expect(hoisted.correctSiteQuality).toHaveBeenCalledTimes(1);
    expect(hoisted.generateSiteWithAutoCorrection).not.toHaveBeenCalled();

    // Artefatos de código foram restaurados
    expect(snapshotDuringRepair.indexHtml).toBe(BASE_PREVIEW_HTML);
    expect(snapshotDuringRepair.stylesCss).toBe("/* old-styles */ body { color: red; }");
    expect(snapshotDuringRepair.tokensCss).toBe(":root { --accent: #123456; }");
    expect(snapshotDuringRepair.scriptJs).toBe("console.log('old-script');");
    expect(snapshotDuringRepair.mainJs).toBe("console.log('old-main');");
    expect(snapshotDuringRepair.designMd).toBe("# Old Design System");

    // Workspace recém-provisionado permaneceu 100% intacto!
    expect(snapshotDuringRepair.foto01).toBe("FRESH_PHOTO_BYTES_E2E");
    expect(snapshotDuringRepair.brandIdentity).toBe('{"fresh":true,"logo":{"found":true}}');
    expect(snapshotDuringRepair.catalog).toBe('{"freshCatalog":true}');
    expect(snapshotDuringRepair.productMd).toBe("# FRESH PRODUCT");
    expect(snapshotDuringRepair.businessTxt).toBe("FRESH BUSINESS INFO");
    expect(snapshotDuringRepair.agentsMd).toBe("# FRESH AGENTS");
  });

  it("5) Fallback limpo para rebuild quando correctSiteQuality falha + repasse completo de learnedDesignGuidelines, contactSheets e businessData", async () => {
    const leadId = 2930;
    const backupDir = path.resolve(process.cwd(), "storage", "previews", String(leadId));
    createdDirs.push(backupDir);
    await fs.rm(backupDir, { recursive: true, force: true }).catch(() => {});
    await fs.mkdir(backupDir, { recursive: true });
    await fs.writeFile(path.join(backupDir, "index.html"), BASE_PREVIEW_HTML, "utf-8");
    await fs.writeFile(path.join(backupDir, "styles.css"), "/* broken css */", "utf-8");
    await fs.writeFile(path.join(backupDir, "DESIGN.md"), "# Old Broken Design", "utf-8");

    const ws1 = await mkTmp("ws-fallback-ok-");
    await fs.mkdir(path.join(ws1, "fotos"), { recursive: true });
    await fs.writeFile(path.join(ws1, "fotos", "foto-01.jpg"), "FRESH_PHOTO_2930", "utf-8");
    await fs.writeFile(path.join(ws1, "BRAND-IDENTITY.json"), '{"fresh":true}', "utf-8");
    const businessTxt = "VIDRAÇARIA ARAÚJO — Av. Dep. Manoel Novaes, 815 — Serrinha, BA — (75) 99999-9999";
    const txtPath = path.join(ws1, "INFORMACOES-DO-NEGOCIO.txt");
    await fs.writeFile(txtPath, businessTxt, "utf-8");

    hoisted.provisionLeadWorkspace.mockResolvedValue({
      workspaceDir: ws1,
      txtPath,
      photosCount: 1,
      contactSheets: ["contact-sheets/contact-sheet-01.jpg", "contact-sheets/contact-sheet-02.jpg"],
      learnedDesignGuidelines: "Diretriz editorial do estúdio: evitar dark-glow.",
    });

    // Reparo em-place falha em HTML irrecuperável
    hoisted.correctSiteQuality.mockResolvedValueOnce({
      success: false,
      attempts: 2,
      violations: [{ code: "css-invalid", message: "CSS corrompido" }],
      hasValidHtml: true,
      run: { success: false, generatedFiles: [], stdout: "", stderr: "", durationMs: 300, error: "CSS irrecuperável" },
      lastRepairError: "CSS irrecuperável",
    });

    // Fallback limpo para generateSiteWithAutoCorrection (rebuild) deve receber briefing completo e workspace sem lixo de código antigo
    let receivedGenOpts: Record<string, unknown> | null = null;
    let codeFilesPresentAtRebuildStart: string[] = [];
    let freshPhotoIntactAtRebuild = "";

    hoisted.generateSiteWithAutoCorrection.mockImplementationOnce(
      async (opts: {
        workspaceDir: string;
        learnedDesignGuidelines?: string;
        contactSheets?: string[];
        businessData?: string;
      }) => {
        receivedGenOpts = opts as Record<string, unknown>;
        const rootFiles = await fs.readdir(opts.workspaceDir);
        codeFilesPresentAtRebuildStart = rootFiles.filter((f) =>
          ["index.html", "styles.css", "DESIGN.md"].includes(f)
        );
        freshPhotoIntactAtRebuild = await fs.readFile(
          path.join(opts.workspaceDir, "fotos", "foto-01.jpg"),
          "utf-8"
        );
        await fs.writeFile(path.join(opts.workspaceDir, "index.html"), BASE_PREVIEW_HTML, "utf-8");
        return {
          success: true,
          attempts: 1,
          violations: [],
          hasValidHtml: true,
          run: { success: true, generatedFiles: ["index.html"], stdout: "", stderr: "", durationMs: 400 },
          localQaReport: makeQaReport({ score: 94 }),
        };
      }
    );

    const leadRow: Record<string, unknown> = {
      id: leadId,
      client_id: TENANT_ID,
      nome_negocio: "Vidraçaria Araújo",
      ramo_negocio: "Vidraçaria",
      remoteJid: "test-2930@local",
      previa_status: "PREVIA_RETRY_PENDENTE",
      previa_tentativas: 1,
      business_details: {
        preview_retry_after: new Date(Date.now() - 5_000).toISOString(),
        preview_job: {
          runId: "run-fallback-2930",
          origin: "manual",
          manualOverride: true,
          testMode: true,
          retry_mode: "repair",
          has_recoverable_html: true,
          last_defects: ["[css-invalid] CSS corrompido"],
        },
      },
    };
    store.leads.push(leadRow);

    const ok = await processSingleLeadPreview(leadRow);
    expect(ok).toBe(true);
    expect(hoisted.correctSiteQuality).toHaveBeenCalledTimes(1);
    expect(hoisted.generateSiteWithAutoCorrection).toHaveBeenCalledTimes(1);
    // Código quebrado foi limpo antes do rebuild, mas fotos/brand frescos permaneceram
    expect(codeFilesPresentAtRebuildStart).toEqual([]);
    expect(freshPhotoIntactAtRebuild).toBe("FRESH_PHOTO_2930");
    // Briefing completo repassado ao generateSiteWithAutoCorrection
    expect(receivedGenOpts).toMatchObject({
      learnedDesignGuidelines: "Diretriz editorial do estúdio: evitar dark-glow.",
      contactSheets: ["contact-sheets/contact-sheet-01.jpg", "contact-sheets/contact-sheet-02.jpg"],
      businessData: businessTxt,
    });
    expect(leadRow.previa_status).toBe("PREVIA_PRONTA");
    expect(leadRow.previa_qa_score).toBe(94);

    // Cenário B: se tanto o repair quanto o rebuild falharem sem gerar HTML válido, has_recoverable_html volta a false (quebra loop)
    const leadId2 = 2931;
    const backupDir2 = path.resolve(process.cwd(), "storage", "previews", String(leadId2));
    createdDirs.push(backupDir2);
    await fs.rm(backupDir2, { recursive: true, force: true }).catch(() => {});
    await fs.mkdir(backupDir2, { recursive: true });
    await fs.writeFile(path.join(backupDir2, "index.html"), BASE_PREVIEW_HTML, "utf-8");

    const ws2 = await mkTmp("ws-fallback-fail-");
    hoisted.provisionLeadWorkspace.mockResolvedValueOnce({
      workspaceDir: ws2,
      txtPath: path.join(ws2, "INFORMACOES-DO-NEGOCIO.txt"),
      photosCount: 0,
    });
    hoisted.correctSiteQuality.mockRejectedValueOnce(new Error("HTML irrecuperável"));
    hoisted.generateSiteWithAutoCorrection.mockResolvedValueOnce({
      success: false,
      attempts: 1,
      violations: [],
      hasValidHtml: false,
      run: { success: false, generatedFiles: [], stdout: "", stderr: "", durationMs: 100, error: "Timeout no rebuild" },
    });

    const leadRow2: Record<string, unknown> = {
      id: leadId2,
      client_id: TENANT_ID,
      nome_negocio: "Lead Sem Loop",
      ramo_negocio: "Serviços",
      remoteJid: "test-2931@local",
      previa_status: "PREVIA_RETRY_PENDENTE",
      previa_tentativas: 1,
      business_details: {
        preview_retry_after: new Date(Date.now() - 5_000).toISOString(),
        preview_job: {
          runId: "run-fallback-fail-2931",
          origin: "manual",
          manualOverride: true,
          testMode: true,
          retry_mode: "repair",
          has_recoverable_html: true,
          recoverable_html_path: `${TENANT_ID}/lead-2931/recoverable-index.html.gz`,
        },
      },
    };
    store.leads.push(leadRow2);

    const ok2 = await processSingleLeadPreview(leadRow2);
    expect(ok2).toBe(false);
    expect(hoisted.generateSiteWithAutoCorrection).toHaveBeenCalledTimes(2);
    const bd2 = leadRow2.business_details as { preview_job?: Record<string, unknown> };
    expect(bd2.preview_job?.has_recoverable_html).toBe(false);
    expect(bd2.preview_job?.recoverable_html_path).toBeUndefined();
    expect(bd2.preview_job?.retry_mode).toBeNull();
  });

  it("6) Seleção segura de brandAnalysisModelRef com visão: nunca envia text-only quando há candidato com visão (e retorna undefined se todos forem text-only)", async () => {
    // Cache explícito com text-only vs vision
    seedOpenRouterModelsCache([
      {
        id: "z-ai/glm-5.3:free",
        name: "GLM 5.3 Free",
        supportsTools: true,
        isFree: true,
        inputModalities: ["text"],
      },
      {
        id: "qwen/qwen3-coder:free",
        name: "Qwen3 Coder",
        supportsTools: true,
        isFree: true,
        inputModalities: ["text"],
      },
      {
        id: "google/gemini-2.5-flash",
        name: "Gemini 2.5 Flash",
        supportsTools: true,
        isFree: false,
        inputModalities: ["text", "image"],
      },
    ]);

    // qaModelRef é text-only -> prefere smallModelRef com visão
    expect(
      selectVisionBrandAnalysisModelRef({
        qaModelRef: "openrouter:z-ai/glm-5.3:free",
        smallModelRef: "openrouter:google/gemini-2.5-flash",
        buildModelRef: "openrouter:anthropic/claude-sonnet-4",
        repairModelRef: "openrouter:anthropic/claude-sonnet-4",
      })
    ).toBe("openrouter:google/gemini-2.5-flash");

    // qaModelRef e smallModelRef são text-only -> prefere buildModelRef com visão
    expect(
      selectVisionBrandAnalysisModelRef({
        qaModelRef: "openrouter:z-ai/glm-5.3:free",
        smallModelRef: "openrouter:qwen/qwen3-coder:free",
        buildModelRef: "openrouter:anthropic/claude-sonnet-4",
        repairModelRef: "openrouter:z-ai/glm-5.3:free",
      })
    ).toBe("openrouter:anthropic/claude-sonnet-4");

    // Todos text-only -> undefined (evita mandar visão para modelo cego)
    expect(
      selectVisionBrandAnalysisModelRef({
        qaModelRef: "openrouter:z-ai/glm-5.3:free",
        smallModelRef: "openrouter:qwen/qwen3-coder:free",
        buildModelRef: "nvidia:meta/llama-3.3-70b-instruct",
        repairModelRef: "gateway:deepseek-chat",
      })
    ).toBeUndefined();

    // Integração em processSingleLeadPreview: provisionLeadWorkspace recebe smallModelRef com visão em vez de qaModelRef text-only
    const ws = await mkTmp("ws-vision-brand-");
    hoisted.resolveAutonomousPreviewModels.mockResolvedValueOnce({
      qaModelRef: "openrouter:z-ai/glm-5.3:free",
      smallModelRef: "openrouter:google/gemini-2.5-flash",
      buildModelRef: "openrouter:anthropic/claude-sonnet-4",
      repairModelRef: "openrouter:anthropic/claude-sonnet-4",
      providerLabel: "OpenRouter",
      compatible: true,
    });
    hoisted.provisionLeadWorkspace.mockResolvedValueOnce({
      workspaceDir: ws,
      txtPath: path.join(ws, "INFORMACOES-DO-NEGOCIO.txt"),
      photosCount: 0,
    });
    hoisted.generateSiteWithAutoCorrection.mockImplementationOnce(async (opts: { workspaceDir: string }) => {
      await fs.writeFile(path.join(opts.workspaceDir, "index.html"), BASE_PREVIEW_HTML, "utf-8");
      return {
        success: true,
        attempts: 1,
        violations: [],
        hasValidHtml: true,
        run: { success: true, generatedFiles: ["index.html"], stdout: "", stderr: "", durationMs: 90 },
        localQaReport: makeQaReport(),
      };
    });

    const leadRow: Record<string, unknown> = {
      id: 2940,
      client_id: TENANT_ID,
      nome_negocio: "Clínica Visão Segura",
      ramo_negocio: "Clínica",
      remoteJid: "test-2940@local",
      previa_status: "PREVIA_SOLICITADA",
      previa_tentativas: 0,
      business_details: {
        preview_job: {
          runId: "run-vision-2940",
          origin: "manual",
          manualOverride: true,
          testMode: true,
        },
      },
    };
    store.leads.push(leadRow);
    createdDirs.push(path.resolve(process.cwd(), "storage", "previews", "2940"));

    const ok = await processSingleLeadPreview(leadRow);
    expect(ok).toBe(true);
    expect(hoisted.provisionLeadWorkspace).toHaveBeenCalledWith(
      expect.objectContaining({
        brandAnalysisModelRef: "openrouter:google/gemini-2.5-flash",
      })
    );
  });
});
