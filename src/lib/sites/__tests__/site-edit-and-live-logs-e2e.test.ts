// @vitest-environment node
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import JSZip from "jszip";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EMPTY_KEYS, type AiKeys } from "@/lib/ai-keys";
import { PREVIEW_TRACK_PREFIX } from "@/lib/preview-tracking";

const TENANT_A = "client-tenant-a";
const TENANT_B = "client-tenant-b";

const store = vi.hoisted(() => ({
  leads: [] as Array<Record<string, unknown>>,
  appSettings: new Map<string, string>(),
  storageFiles: new Map<string, Buffer>(),
  websiteSettings: {} as Record<string, unknown>,
  agentSettings: [] as Array<Record<string, unknown>>,
  channelConnections: [] as Array<Record<string, unknown>>,
}));

const hoisted = vi.hoisted(() => ({
  requireClientId: vi.fn(),
  requireFeatureAccess: vi.fn(),
  getAiKeys: vi.fn<() => Promise<AiKeys>>(),
  runOpenCodeHeadless: vi.fn(),
  detectImpeccableAntiPatterns: vi.fn(),
  ensureWorkspaceOpencode: vi.fn(),
  deployToVercel: vi.fn(),
  verifyDeployedSiteSmoke: vi.fn(),
  sendMessage: vi.fn(),
  guardTenantAiQuota: vi.fn(),
  isClientAdminCached: vi.fn(),
  logTokenUsage: vi.fn(),
  promoteLeadBySystemSignal: vi.fn(),
  resolveAutonomousPreviewModels: vi.fn(),
  signOpenCodeBridgeToken: vi.fn(() => "mock-bridge-token"),
  auditSingleViewportOnPage: vi.fn(),
  launchHardenedChromium: vi.fn(),
}));

interface MockFilter {
  op: "eq" | "in" | "lt" | "not" | "is";
  col: string;
  val: unknown;
}

function createInMemorySupabaseMock() {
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

      if (table === "website_settings") {
        return { data: { value: store.websiteSettings }, error: null };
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
    from: () => ({
      getBucket: async () => ({ data: { name: "site-previews-zips" }, error: null }),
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
      createSignedUrl: async (filePath: string) => ({
        data: { signedUrl: `https://storage.local/signed/${encodeURIComponent(filePath)}` },
        error: null,
      }),
    }),
  };

  const fullStorage = {
    ...storage,
    getBucket: async () => ({ data: { name: "site-previews-zips" }, error: null }),
    createBucket: async () => ({ data: {}, error: null }),
  };

  return { from, storage: fullStorage };
}

vi.mock("@/lib/supabase_admin", () => ({
  supabaseAdmin: createInMemorySupabaseMock(),
}));

vi.mock("@/lib/tenant", () => ({
  requireClientId: (...args: unknown[]) => hoisted.requireClientId(...args),
}));

vi.mock("@/lib/saas-limits", () => ({
  requireFeatureAccess: (...args: unknown[]) => hoisted.requireFeatureAccess(...args),
  isClientAdminCached: (...args: unknown[]) => hoisted.isClientAdminCached(...args),
}));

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

vi.mock("@/lib/sites/workspace-provisioner", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/sites/workspace-provisioner")>();
  return {
    ...actual,
    ensureWorkspaceOpencode: (...args: unknown[]) => hoisted.ensureWorkspaceOpencode(...args),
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

vi.mock("@/lib/sites/qa-inspector", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/sites/qa-inspector")>();
  return {
    ...actual,
    auditSingleViewportOnPage: (...args: unknown[]) => hoisted.auditSingleViewportOnPage(...args),
    launchHardenedChromium: (...args: unknown[]) => hoisted.launchHardenedChromium(...args),
  };
});

vi.mock("@/lib/channel", () => ({
  sendMessage: (...args: unknown[]) => hoisted.sendMessage(...args),
}));

vi.mock("@/lib/ai-quota-guard", () => ({
  guardTenantAiQuota: (...args: unknown[]) => hoisted.guardTenantAiQuota(...args),
}));

vi.mock("@/lib/token-usage", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/token-usage")>();
  return {
    ...actual,
    logTokenUsage: (...args: unknown[]) => hoisted.logTokenUsage(...args),
  };
});

vi.mock("@/lib/organizer-realtime", () => ({
  promoteLeadBySystemSignal: (...args: unknown[]) => hoisted.promoteLeadBySystemSignal(...args),
}));

vi.mock("@/lib/preview-domains", () => ({
  getVerifiedPreviewDomainOriginForClient: vi.fn(async () => null),
}));

import {
  editSiteWithImpeccable,
  type QaBrowserSession,
} from "../site-generation-loop";
import {
  cancelSitePreviewJob,
  processSingleLeadPreview,
  requestSitePreviewEdit,
  rollbackSitePreviewVersion,
} from "../autonomous-worker-engine";
import { resetOpenCodeBridgeSessionsForTests } from "../opencode-bridge";
import { MAX_PREVIEW_VERSIONS } from "../worker-telemetry";
import { GET as listPreviewsGet } from "@/app/api/sites/previews/route";
import {
  GET as getPreviewDetail,
  POST as postPreviewAction,
} from "@/app/api/sites/previews/[leadId]/route";

const VALID_PREVIEW_HTML = `<!DOCTYPE html>
<html lang="pt-BR">
<head>
  <meta charset="utf-8" />
  <meta name="robots" content="noindex, nofollow" />
  <title>Clínica Alpha</title>
  <style>
    :root { --bg: #0f172a; --accent: #10b981; }
    body { margin: 0; font-family: Georgia, serif; background: var(--bg); color: #f8fafc; }
    @media (prefers-reduced-motion: reduce) { * { animation: none !important; } }
  </style>
</head>
<body>
  <section id="hero">
    <h1>Clínica Alpha Odontologia</h1>
    <img src="./fotos/foto-1.jpg" alt="Fachada" />
    <img src="./fotos/foto-2.jpg" alt="Recepção" />
    <img src="./fotos/foto-3.jpg" alt="Consultório" />
    <a href="https://wa.me/5511999999999">Agendar no WhatsApp</a>
  </section>
</body>
</html>`;

const EDITED_PREVIEW_HTML = VALID_PREVIEW_HTML.replace(
  "<h1>Clínica Alpha Odontologia</h1>",
  "<h1>Clínica Alpha — Sorriso Perfeito</h1>"
);

async function createSampleZipBuffer(html: string): Promise<Buffer> {
  const zip = new JSZip();
  zip.file("index.html", html);
  zip.file("fotos/foto-1.jpg", Buffer.from("img1"));
  zip.file("fotos/foto-2.jpg", Buffer.from("img2"));
  zip.file("fotos/foto-3.jpg", Buffer.from("img3"));
  return zip.generateAsync({ type: "nodebuffer" });
}

function createCleanBrowserSession(opts?: {
  includeScreenshots?: boolean;
  violationsByViewport?: { desktop?: Array<{ code: string; message: string }>; mobile?: Array<{ code: string; message: string }> };
}): QaBrowserSession {
  const tinyPngB64 =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
  return {
    getLaunchCount: () => 1,
    close: async () => {},
    auditLocalHtml: async () => [
      {
        viewport: "desktop",
        ok: !(opts?.violationsByViewport?.desktop?.length),
        violations: opts?.violationsByViewport?.desktop ?? [],
        totalImages: 3,
        brokenImages: [],
        whatsappLinks: ["https://wa.me/5511999999999"],
        hasHorizontalOverflow: false,
        title: "Clínica Alpha",
        hasH1: true,
        keyframes: 1,
        ...(opts?.includeScreenshots ? { screenshotBase64: tinyPngB64 } : {}),
      },
      {
        viewport: "mobile",
        ok: !(opts?.violationsByViewport?.mobile?.length),
        violations: opts?.violationsByViewport?.mobile ?? [],
        totalImages: 3,
        brokenImages: [],
        whatsappLinks: ["https://wa.me/5511999999999"],
        hasHorizontalOverflow: false,
        title: "Clínica Alpha",
        hasH1: true,
        keyframes: 1,
        ...(opts?.includeScreenshots ? { screenshotBase64: tinyPngB64 } : {}),
      },
    ],
  };
}

describe("Site Edit Surgical Mode, Live Logs & Version Rollback E2E", () => {
  const tempDirs: string[] = [];
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    store.leads.length = 0;
    store.appSettings.clear();
    store.storageFiles.clear();
    store.websiteSettings = {};
    store.agentSettings.length = 0;
    store.channelConnections.length = 0;
    resetOpenCodeBridgeSessionsForTests();
    vi.clearAllMocks();

    hoisted.requireClientId.mockResolvedValue({
      ok: true,
      clientId: TENANT_A,
      isAdmin: true,
      impersonating: false,
    });
    hoisted.requireFeatureAccess.mockReturnValue(null);
    hoisted.getAiKeys.mockResolvedValue({ ...EMPTY_KEYS });
    hoisted.isClientAdminCached.mockResolvedValue(true);
    hoisted.guardTenantAiQuota.mockResolvedValue({ allowed: true });
    hoisted.ensureWorkspaceOpencode.mockResolvedValue(undefined);
    hoisted.detectImpeccableAntiPatterns.mockResolvedValue({
      clean: true,
      issuesCount: 0,
      blockingIssues: 0,
      advisoryIssues: 0,
      issues: [],
      findings: [],
      rawOutput: "",
    });
    hoisted.resolveAutonomousPreviewModels.mockResolvedValue({
      buildModelRef: "openrouter/anthropic/claude-sonnet-4.5",
      repairModelRef: "openrouter/anthropic/claude-sonnet-4.5",
      qaModelRef: "openrouter/anthropic/claude-sonnet-4.5",
      smallModelRef: "openrouter/anthropic/claude-sonnet-4.5",
      providerLabel: "OpenRouter",
      compatible: true,
    });
    hoisted.launchHardenedChromium.mockResolvedValue({
      browser: {
        newPage: async () => ({
          setViewport: async () => {},
          goto: async () => {},
          evaluate: async () => ({}),
          close: async () => {},
          setDefaultTimeout: () => {},
        }),
        close: async () => {},
      },
      userDataDir: "",
      close: async () => {},
    });
    hoisted.auditSingleViewportOnPage.mockImplementation(
      async (_page: unknown, _url: string, viewport: "desktop" | "mobile") => ({
        viewport,
        ok: true,
        violations: [],
        totalImages: 3,
        brokenImages: [],
        whatsappLinks: ["https://wa.me/5511999999999"],
        hasHorizontalOverflow: false,
        title: "Clínica Alpha",
        hasH1: true,
        keyframes: 1,
      })
    );
  });

  afterEach(async () => {
    globalThis.fetch = originalFetch;
    for (const dir of tempDirs.splice(0, tempDirs.length)) {
      await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  });

  it("editSiteWithImpeccable: captura screenshots visuais temporários, valida SHA-256, gera DESIGN.md e limpa screenshots", async () => {
    const ws = await fs.mkdtemp(path.join(os.tmpdir(), "edit-impeccable-ok-"));
    tempDirs.push(ws);
    await fs.writeFile(path.join(ws, "index.html"), VALID_PREVIEW_HTML, "utf-8");

    const structuredEvents: Array<{ source: string; level: string; message: string }> = [];
    let observedScreenshots: string[] = [];

    hoisted.runOpenCodeHeadless.mockImplementation(async (opts: {
      workspaceDir: string;
      editScreenshots?: string[];
      onStructuredLog?: (ev: { source: string; level: string; message: string }) => void;
    }) => {
      observedScreenshots = opts.editScreenshots ?? [];
      // Confirma que os arquivos temporários de screenshot existem durante a execução
      for (const shot of observedScreenshots) {
        const st = await fs.stat(path.join(opts.workspaceDir, shot));
        expect(st.isFile()).toBe(true);
      }
      opts.onStructuredLog?.({
        source: "impeccable",
        level: "step",
        message: "Skill /impeccable ativada pelo agente.",
      });
      await fs.writeFile(path.join(opts.workspaceDir, "index.html"), EDITED_PREVIEW_HTML, "utf-8");
      return {
        success: true,
        generatedFiles: ["index.html"],
        stdout: "",
        stderr: "",
        durationMs: 120,
        skillActivated: true,
      };
    });

    const result = await editSiteWithImpeccable({
      workspaceDir: ws,
      leadName: "Clínica Alpha",
      niche: "Odontologia",
      instruction: "Troque o H1 para Clínica Alpha — Sorriso Perfeito",
      command: "polish",
      scope: "both",
      includeVisualContext: true,
      modelSupportsVision: true,
      browserSession: createCleanBrowserSession({ includeScreenshots: true }),
      onStructuredLog: (ev) => structuredEvents.push(ev),
    });

    expect(result.success).toBe(true);
    expect(result.hasValidHtml).toBe(true);
    expect(result.attempts).toBe(1);
    expect(observedScreenshots).toEqual([".qa-edit-desktop.png", ".qa-edit-mobile.png"]);

    // Screenshots temporários devem ser limpos no finally
    await expect(fs.stat(path.join(ws, ".qa-edit-desktop.png"))).rejects.toThrow();
    await expect(fs.stat(path.join(ws, ".qa-edit-mobile.png"))).rejects.toThrow();

    // DESIGN.md garantido
    const designMd = await fs.readFile(path.join(ws, "DESIGN.md"), "utf-8");
    expect(designMd).toContain("Clínica Alpha");
    expect(structuredEvents.some((e) => e.source === "edit")).toBe(true);
    expect(structuredEvents.some((e) => e.source === "impeccable")).toBe(true);
  });

  it("editSiteWithImpeccable: retorna erro explícito quando o agente não altera index.html e faz rollback quando gera CSS inválido", async () => {
    const ws = await fs.mkdtemp(path.join(os.tmpdir(), "edit-impeccable-rollback-"));
    tempDirs.push(ws);
    await fs.writeFile(path.join(ws, "index.html"), VALID_PREVIEW_HTML, "utf-8");

    // 1. Sem alteração real
    hoisted.runOpenCodeHeadless.mockResolvedValueOnce({
      success: true,
      generatedFiles: ["index.html"],
      stdout: "",
      stderr: "",
      durationMs: 50,
    });

    const noChangeRes = await editSiteWithImpeccable({
      workspaceDir: ws,
      instruction: "Ajustar contraste",
      command: "colorize",
      scope: "both",
      browserSession: createCleanBrowserSession(),
    });

    expect(noChangeRes.success).toBe(false);
    expect(noChangeRes.hasValidHtml).toBe(true);
    expect(noChangeRes.error).toBe("O agente não alterou o index.html nesta instrução.");

    // 2. CSS inválido mesmo após 1 repair -> rollback automático para beforeHtml
    const brokenCssHtml = VALID_PREVIEW_HTML.replace("body { margin: 0;", "body { margin: 0; ;;; {{{");
    hoisted.runOpenCodeHeadless
      .mockImplementationOnce(async (opts: { workspaceDir: string }) => {
        await fs.writeFile(path.join(opts.workspaceDir, "index.html"), brokenCssHtml, "utf-8");
        return { success: true, generatedFiles: ["index.html"], stdout: "", stderr: "", durationMs: 60 };
      })
      .mockImplementationOnce(async (opts: { workspaceDir: string }) => {
        await fs.writeFile(path.join(opts.workspaceDir, "index.html"), brokenCssHtml, "utf-8");
        return { success: true, generatedFiles: ["index.html"], stdout: "", stderr: "", durationMs: 60 };
      });

    const rollbackRes = await editSiteWithImpeccable({
      workspaceDir: ws,
      instruction: "Alterar estilos",
      command: "polish",
      scope: "both",
      browserSession: createCleanBrowserSession(),
    });

    expect(rollbackRes.success).toBe(false);
    expect(rollbackRes.rolledBack).toBe(true);
    expect(rollbackRes.hasValidHtml).toBe(true);
    expect(await fs.readFile(path.join(ws, "index.html"), "utf-8")).toBe(VALID_PREVIEW_HTML);
  });

  it("Fluxo completo de edição: requestSitePreviewEdit -> processSingleLeadPreview (live logs, mesmo token /p/<token>, sem WhatsApp, versão salva)", async () => {
    const token = "clinica-alpha-tok123";
    const oldTargetUrl = "https://clinica-alpha-v1.vercel.app";
    const newTargetUrl = "https://clinica-alpha-v2.vercel.app";
    const trackedUrl = `https://app.painel.com/p/${token}`;
    const v1ArchivePath = `${TENANT_A}/lead-101/v1-1000.zip`;

    store.storageFiles.set(v1ArchivePath, await createSampleZipBuffer(VALID_PREVIEW_HTML));
    store.appSettings.set(
      `${PREVIEW_TRACK_PREFIX}${token}`,
      JSON.stringify({
        token,
        clientId: TENANT_A,
        leadId: 101,
        remoteJid: "5511999999999@s.whatsapp.net",
        targetUrl: oldTargetUrl,
        leadName: "Clínica Alpha",
        openCount: 4,
        firstOpenedAt: "2026-01-01T10:00:00.000Z",
        lastOpenedAt: "2026-01-02T12:00:00.000Z",
        dwellMs: 42_000,
        createdAt: "2026-01-01T09:00:00.000Z",
        expiresAt: "2026-12-30T00:00:00.000Z",
      })
    );

    const existingVersions = Array.from({ length: MAX_PREVIEW_VERSIONS }, (_, i) => {
      const vid = `ver-old-${i + 1}`;
      const p = `${TENANT_A}/lead-101/versions/${vid}.zip`;
      store.storageFiles.set(p, Buffer.from(`zip-${vid}`));
      return {
        versionId: vid,
        createdAt: `2026-01-0${i + 1}T00:00:00.000Z`,
        label: `Versão ${i + 1}`,
        archivePath: p,
        targetUrl: `https://clinica-alpha-old-${i + 1}.vercel.app`,
        deploymentId: `dpl_old_${i + 1}`,
        qaScore: 88,
        modelUsed: "openrouter/anthropic/claude-sonnet-4.5",
      };
    });

    store.leads.push({
      id: 101,
      client_id: TENANT_A,
      nome_negocio: "Clínica Alpha",
      ramo_negocio: "Odontologia",
      telefone: "11999999999",
      remoteJid: "5511999999999@s.whatsapp.net",
      previa_status: "PREVIA_PRONTA",
      link_previa: trackedUrl,
      previa_qa_score: 90,
      previa_qa_report: { passed: true, score: 90 },
      previa_tentativas: 1,
      business_details: {
        preview_archive: {
          bucket: "site-previews-zips",
          path: v1ArchivePath,
          fileName: "clinica-alpha-offline.zip",
          sizeBytes: 1200,
          sha256: "abc",
          filesCount: 4,
          photosCount: 3,
          createdAt: "2026-01-01T09:00:00.000Z",
          source: "worker_upload",
        },
        preview_deployment: {
          provider: "vercel",
          deploymentId: "dpl_v1",
          projectName: "clinica-alpha",
          targetUrl: oldTargetUrl,
          buildStage: "preview",
          token,
          trackedUrl,
          createdAt: "2026-01-01T09:00:00.000Z",
          expiresAt: "2026-12-30T00:00:00.000Z",
        },
        preview_versions: existingVersions,
        preview_job: {
          origin: "manual",
          testMode: false,
          modelUsed: "openrouter/anthropic/claude-sonnet-4.5",
        },
      },
    });

    // POST /api/sites/previews/101 action="edit"
    const editPostRes = await postPreviewAction(
      new NextRequest("http://localhost/api/sites/previews/101", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "edit",
          command: "polish",
          scope: "desktop",
          instruction: "Deixe o título principal mais forte e claro",
        }),
      }),
      { params: Promise.resolve({ leadId: "101" }) }
    );
    const editPostJson = (await editPostRes.json()) as Record<string, unknown>;
    expect(editPostRes.status).toBe(200);
    expect(editPostJson.ok).toBe(true);
    expect(editPostJson.action).toBe("edit");
    expect(editPostJson.previaStatus).toBe("PREVIA_SOLICITADA");

    // 409 se tentar outra edição enquanto está em PREVIA_SOLICITADA
    const conflictRes = await requestSitePreviewEdit({
      clientId: TENANT_A,
      leadId: 101,
      command: "bolder",
      scope: "both",
      instruction: "Outra edição",
    });
    expect(conflictRes.ok).toBe(false);
    expect(conflictRes.status).toBe(409);

    // Simula execução no worker
    hoisted.runOpenCodeHeadless.mockImplementation(async (opts: {
      workspaceDir: string;
      mode?: string;
      onStructuredLog?: (ev: { source: string; level: string; message: string }) => void;
    }) => {
      expect(opts.mode).toBe("edit");
      const configRaw = await fs.readFile(
        path.join(opts.workspaceDir, ".impeccable", "config.json"),
        "utf-8"
      );
      expect(JSON.parse(configRaw)).toEqual({ buildPath: "code" });

      opts.onStructuredLog?.({
        source: "opencode",
        level: "tool",
        message: "Editando index.html em-place",
      });
      await fs.writeFile(path.join(opts.workspaceDir, "index.html"), EDITED_PREVIEW_HTML, "utf-8");
      return {
        success: true,
        generatedFiles: ["index.html"],
        stdout: "",
        stderr: "",
        durationMs: 150,
        skillActivated: true,
      };
    });

    hoisted.deployToVercel.mockResolvedValue({
      success: true,
      url: newTargetUrl,
      targetUrl: newTargetUrl,
      deploymentId: "dpl_v2",
      projectName: "clinica-alpha",
      buildStage: "preview",
    });
    hoisted.verifyDeployedSiteSmoke.mockResolvedValue({
      ok: true,
      status: 200,
      responseTimeMs: 120,
      hasNoIndexHeader: true,
      htmlValid: true,
      checkedPhotos: 3,
      brokenPhotos: [],
      attempts: 1,
    });

    const processed = await processSingleLeadPreview(store.leads[0]);
    expect(processed).toBe(true);

    // WhatsApp NUNCA pode ser disparado em edição
    expect(hoisted.sendMessage).not.toHaveBeenCalled();

    const updatedLead = store.leads[0];
    expect(updatedLead.previa_status).toBe("PREVIA_PRONTA");
    // Mesmo link /p/<token> preservado!
    expect(updatedLead.link_previa).toBe(trackedUrl);

    const updatedTrack = JSON.parse(
      store.appSettings.get(`${PREVIEW_TRACK_PREFIX}${token}`) || "{}"
    ) as Record<string, unknown>;
    expect(updatedTrack.targetUrl).toBe(newTargetUrl);
    expect(updatedTrack.openCount).toBe(4);
    expect(updatedTrack.dwellMs).toBe(42_000);

    const updatedBd = updatedLead.business_details as Record<string, unknown>;
    const updatedJob = updatedBd.preview_job as Record<string, unknown>;
    const stages = updatedJob.stages as Record<string, { status: string; detail?: string }>;
    expect(stages.maps_photos.status).toBe("skipped");
    expect(stages.brand_palette.status).toBe("skipped");
    expect(stages.whatsapp_delivery.status).toBe("skipped");
    expect(stages.whatsapp_delivery.detail).toContain("Ajuste aplicado");

    // Versões podadas ao máximo MAX_PREVIEW_VERSIONS e antiga removida do Storage
    const versions = updatedBd.preview_versions as Array<{ versionId: string; archivePath: string }>;
    expect(versions.length).toBe(MAX_PREVIEW_VERSIONS);
    expect(versions.some((v) => v.versionId === "ver-old-1")).toBe(false);
    expect(store.storageFiles.has(`${TENANT_A}/lead-101/versions/ver-old-1.zip`)).toBe(false);

    // GET /api/sites/previews lista liveLogLast sem expor liveLogs array
    const listRes = await listPreviewsGet(new NextRequest("http://localhost/api/sites/previews"));
    const listJson = (await listRes.json()) as { items: Array<Record<string, unknown>> };
    expect(listRes.status).toBe(200);
    expect(listJson.items).toHaveLength(1);
    expect(listJson.items[0].versionsCount).toBe(MAX_PREVIEW_VERSIONS);
    expect(listJson.items[0].liveLogLast).toBeTruthy();
    expect("liveLogs" in listJson.items[0]).toBe(false);

    // GET /api/sites/previews/101 expõe liveLogs, versions e lastEditRequest
    const detailRes = await getPreviewDetail(
      new NextRequest("http://localhost/api/sites/previews/101"),
      { params: Promise.resolve({ leadId: "101" }) }
    );
    const detailJson = (await detailRes.json()) as {
      preview: {
        liveLogs: Array<{ message: string }>;
        versions: Array<{ versionId: string }>;
        lastEditRequest: { command: string };
      };
    };
    expect(detailRes.status).toBe(200);
    expect(detailJson.preview.liveLogs.length).toBeGreaterThan(0);
    expect(detailJson.preview.versions.length).toBe(MAX_PREVIEW_VERSIONS);
    expect(detailJson.preview.lastEditRequest.command).toBe("polish");
  });

  it("Falha/regressão e cancelamento no modo edição preservam PREVIA_PRONTA e link_previa intactos", async () => {
    const v1ArchivePath = `${TENANT_A}/lead-202/v1-2000.zip`;
    store.storageFiles.set(v1ArchivePath, await createSampleZipBuffer(VALID_PREVIEW_HTML));

    store.leads.push({
      id: 202,
      client_id: TENANT_A,
      nome_negocio: "Padaria Beta",
      ramo_negocio: "Padaria",
      remoteJid: "5511888888888@s.whatsapp.net",
      previa_status: "PREVIA_PRONTA",
      link_previa: "https://app.painel.com/p/padaria-beta-tok",
      previa_qa_score: 91,
      previa_qa_report: { passed: true, score: 91 },
      previa_tentativas: 1,
      business_details: {
        preview_archive: {
          bucket: "site-previews-zips",
          path: v1ArchivePath,
          fileName: "padaria.zip",
          sizeBytes: 900,
          sha256: "xyz",
          filesCount: 4,
          photosCount: 3,
          createdAt: "2026-01-01T09:00:00.000Z",
          source: "worker_upload",
        },
        preview_deployment: {
          provider: "vercel",
          deploymentId: "dpl_beta_1",
          projectName: "padaria-beta",
          targetUrl: "https://padaria-beta.vercel.app",
          buildStage: "preview",
          token: "padaria-beta-tok",
          trackedUrl: "https://app.painel.com/p/padaria-beta-tok",
          createdAt: "2026-01-01T09:00:00.000Z",
          expiresAt: "2026-12-30T00:00:00.000Z",
        },
        preview_job: { origin: "manual", testMode: false },
      },
    });

    // 1. Falha de regressão durante edição -> volta para PREVIA_PRONTA, sem retry automático
    const req1 = await requestSitePreviewEdit({
      clientId: TENANT_A,
      leadId: 202,
      command: "freeform",
      scope: "both",
      instruction: "Mudar cor do hero",
    });
    expect(req1.ok).toBe(true);

    hoisted.runOpenCodeHeadless.mockResolvedValue({
      success: false,
      generatedFiles: [],
      stdout: "",
      stderr: "Model error",
      durationMs: 40,
      error: "Erro simulado de edição",
    });

    const okAfterFail = await processSingleLeadPreview(store.leads[0]);
    expect(okAfterFail).toBe(false);
    expect(store.leads[0].previa_status).toBe("PREVIA_PRONTA");
    expect(store.leads[0].link_previa).toBe("https://app.painel.com/p/padaria-beta-tok");
    const bdAfterFail = store.leads[0].business_details as Record<string, unknown>;
    const jobAfterFail = bdAfterFail.preview_job as Record<string, unknown>;
    expect(String(jobAfterFail.last_edit_error || "")).toContain("Erro simulado");
    expect((bdAfterFail.preview_deployment as Record<string, unknown>).targetUrl).toBe(
      "https://padaria-beta.vercel.app"
    );

    // 2. Cancelamento de edição pendente -> volta para PREVIA_PRONTA em vez de PREVIA_CANCELADA
    const req2 = await requestSitePreviewEdit({
      clientId: TENANT_A,
      leadId: 202,
      command: "polish",
      scope: "mobile",
      instruction: "",
    });
    expect(req2.ok).toBe(true);
    expect(store.leads[0].previa_status).toBe("PREVIA_SOLICITADA");

    const cancelRes = await cancelSitePreviewJob({
      clientId: TENANT_A,
      leadId: 202,
    });
    expect(cancelRes.ok).toBe(true);
    expect(cancelRes.previaStatus).toBe("PREVIA_PRONTA");
    expect(store.leads[0].previa_status).toBe("PREVIA_PRONTA");
    expect(store.leads[0].link_previa).toBe("https://app.painel.com/p/padaria-beta-tok");
  });

  it("Rollback de versão via API: restaura versão anterior, mantém /p/<token>, faz redeploy se URL expirou e isola tenant", async () => {
    const token = "studio-gama-tok";
    const trackedUrl = `https://app.painel.com/p/${token}`;
    const v1ArchivePath = `${TENANT_A}/lead-303/versions/ver-1.zip`;
    const activeArchivePath = `${TENANT_A}/lead-303/v2-3000.zip`;

    store.storageFiles.set(v1ArchivePath, await createSampleZipBuffer(VALID_PREVIEW_HTML));
    store.storageFiles.set(activeArchivePath, await createSampleZipBuffer(EDITED_PREVIEW_HTML));
    store.appSettings.set(
      `${PREVIEW_TRACK_PREFIX}${token}`,
      JSON.stringify({
        token,
        clientId: TENANT_A,
        leadId: 303,
        remoteJid: "5511777777777@s.whatsapp.net",
        targetUrl: "https://studio-gama-v2.vercel.app",
        leadName: "Studio Gama",
        openCount: 9,
        firstOpenedAt: "2026-01-01T10:00:00.000Z",
        lastOpenedAt: "2026-01-03T10:00:00.000Z",
        dwellMs: 18_000,
        createdAt: "2026-01-01T09:00:00.000Z",
        expiresAt: "2026-12-30T00:00:00.000Z",
      })
    );

    store.leads.push({
      id: 303,
      client_id: TENANT_A,
      nome_negocio: "Studio Gama",
      ramo_negocio: "Arquitetura",
      remoteJid: "5511777777777@s.whatsapp.net",
      previa_status: "PREVIA_PRONTA",
      link_previa: trackedUrl,
      previa_qa_score: 85,
      previa_tentativas: 2,
      business_details: {
        preview_archive: {
          bucket: "site-previews-zips",
          path: activeArchivePath,
          fileName: "studio-gama.zip",
          sizeBytes: 1100,
          sha256: "v2hash",
          filesCount: 4,
          photosCount: 3,
          createdAt: "2026-01-02T09:00:00.000Z",
          source: "worker_upload",
        },
        preview_deployment: {
          provider: "vercel",
          deploymentId: "dpl_gama_2",
          projectName: "studio-gama",
          targetUrl: "https://studio-gama-v2.vercel.app",
          buildStage: "preview",
          token,
          trackedUrl,
          createdAt: "2026-01-02T09:00:00.000Z",
          expiresAt: "2026-12-30T00:00:00.000Z",
        },
        preview_versions: [
          {
            versionId: "ver-1",
            createdAt: "2026-01-01T09:00:00.000Z",
            label: "Versão inicial",
            archivePath: v1ArchivePath,
            targetUrl: "https://studio-gama-v1-expired.vercel.app",
            deploymentId: "dpl_gama_1",
            qaScore: 94,
            modelUsed: "openrouter/anthropic/claude-sonnet-4.5",
          },
          {
            versionId: "ver-cross-tenant",
            createdAt: "2026-01-01T09:00:00.000Z",
            label: "Invasão",
            archivePath: `${TENANT_B}/lead-303/versions/ver-cross-tenant.zip`,
            targetUrl: "https://evil.vercel.app",
            deploymentId: "dpl_evil",
            qaScore: 50,
            modelUsed: null,
          },
        ],
      },
    });

    // Cross-tenant blocking on rollback
    const crossTenantRes = await rollbackSitePreviewVersion({
      clientId: TENANT_A,
      leadId: 303,
      versionId: "ver-cross-tenant",
    });
    expect(crossTenantRes.ok).toBe(false);
    expect(crossTenantRes.status).toBe(403);

    // HEAD na URL antiga retorna 410 (expirada) -> aciona redeploy automático
    globalThis.fetch = vi.fn(async () => new Response(null, { status: 410 })) as unknown as typeof fetch;

    const redeployedV1Url = "https://studio-gama-v1-redeployed.vercel.app";
    hoisted.deployToVercel.mockResolvedValue({
      success: true,
      url: redeployedV1Url,
      targetUrl: redeployedV1Url,
      deploymentId: "dpl_gama_redeploy",
      projectName: "studio-gama",
      buildStage: "preview",
    });
    hoisted.verifyDeployedSiteSmoke.mockResolvedValue({
      ok: true,
      status: 200,
      responseTimeMs: 90,
      hasNoIndexHeader: true,
      htmlValid: true,
      checkedPhotos: 3,
      brokenPhotos: [],
      attempts: 1,
    });

    const rbRes = await postPreviewAction(
      new NextRequest("http://localhost/api/sites/previews/303", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "rollback",
          versionId: "ver-1",
        }),
      }),
      { params: Promise.resolve({ leadId: "303" }) }
    );
    const rbJson = (await rbRes.json()) as Record<string, unknown>;

    expect(rbRes.status).toBe(200);
    expect(rbJson.ok).toBe(true);
    expect(rbJson.action).toBe("rollback");
    expect(rbJson.versionId).toBe("ver-1");
    expect(rbJson.targetUrl).toBe(redeployedV1Url);
    expect(rbJson.trackedUrl).toBe(trackedUrl);
    expect(rbJson.qaScore).toBe(94);

    // Token /p/<token> mantido e apontado para redeployedV1Url
    const updatedTrack = JSON.parse(
      store.appSettings.get(`${PREVIEW_TRACK_PREFIX}${token}`) || "{}"
    ) as Record<string, unknown>;
    expect(updatedTrack.targetUrl).toBe(redeployedV1Url);
    expect(updatedTrack.openCount).toBe(9);

    // Outro tenant não acessa o lead 303 via API
    hoisted.requireClientId.mockResolvedValueOnce({
      ok: true,
      clientId: TENANT_B,
      isAdmin: true,
      impersonating: false,
    });
    const forbiddenDetail = await getPreviewDetail(
      new NextRequest("http://localhost/api/sites/previews/303"),
      { params: Promise.resolve({ leadId: "303" }) }
    );
    expect(forbiddenDetail.status).toBe(404);
  });
});
