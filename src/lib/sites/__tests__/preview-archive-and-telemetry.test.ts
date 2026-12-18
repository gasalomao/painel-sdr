// @vitest-environment node
import crypto from "node:crypto";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import JSZip from "jszip";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const hoisted = vi.hoisted(() => ({
  generateSiteWithAutoCorrection: vi.fn(),
  correctSiteQuality: vi.fn(),
  inspectAutonomousSitePreview: vi.fn(),
  sendMessage: vi.fn(),
  enqueueScheduledPreviewDelivery: vi.fn(),
  isSitePreviewAllowedForLead: vi.fn(),
  resolveSitePreviewPolicyForLeads: vi.fn(),
  guardTenantAiQuota: vi.fn(),
  isClientAdminCached: vi.fn(),
  logTokenUsage: vi.fn(),
  createTrackedPreviewUrl: vi.fn(),
  promoteLeadBySystemSignal: vi.fn(),
  scrapeGoogleMapsPlaceForKit: vi.fn(),
  executeOpenCodeBridgeChat: vi.fn(),
  resolveAutonomousPreviewModels: vi.fn(),
}));

vi.mock("@/lib/sites/site-generation-loop", () => ({
  generateSiteWithAutoCorrection: (...args: unknown[]) => hoisted.generateSiteWithAutoCorrection(...args),
  correctSiteQuality: (...args: unknown[]) => hoisted.correctSiteQuality(...args),
}));

vi.mock("@/lib/sites/qa-inspector", () => ({
  inspectAutonomousSitePreview: (...args: unknown[]) => hoisted.inspectAutonomousSitePreview(...args),
}));

vi.mock("@/lib/channel", () => ({
  sendMessage: (...args: unknown[]) => hoisted.sendMessage(...args),
}));

vi.mock("@/lib/preview-delivery-queue", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/preview-delivery-queue")>();
  return {
    ...actual,
    enqueueScheduledPreviewDelivery: (...args: unknown[]) => hoisted.enqueueScheduledPreviewDelivery(...args),
  };
});

vi.mock("@/lib/sites/preview-policy", () => ({
  isSitePreviewAllowedForLead: (...args: unknown[]) => hoisted.isSitePreviewAllowedForLead(...args),
  resolveSitePreviewPolicyForLeads: (...args: unknown[]) => hoisted.resolveSitePreviewPolicyForLeads(...args),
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

vi.mock("@/lib/preview-tracking", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/preview-tracking")>();
  return {
    ...actual,
    createTrackedPreviewUrl: (...args: unknown[]) => hoisted.createTrackedPreviewUrl(...args),
  };
});

vi.mock("@/lib/organizer-realtime", () => ({
  promoteLeadBySystemSignal: (...args: unknown[]) => hoisted.promoteLeadBySystemSignal(...args),
}));

vi.mock("@/lib/lead-maps-kit", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/lead-maps-kit")>();
  return {
    ...actual,
    scrapeGoogleMapsPlaceForKit: (...args: unknown[]) => hoisted.scrapeGoogleMapsPlaceForKit(...args),
  };
});

vi.mock("@/lib/sites/opencode-bridge", () => ({
  executeOpenCodeBridgeChat: (...args: unknown[]) => hoisted.executeOpenCodeBridgeChat(...args),
}));

vi.mock("@/lib/sites/autonomous-models", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/sites/autonomous-models")>();
  return {
    ...actual,
    resolveAutonomousPreviewModels: (...args: unknown[]) => hoisted.resolveAutonomousPreviewModels(...args),
  };
});

import type { supabaseAdmin } from "@/lib/supabase_admin";
import {
  AUTONOMOUS_WORKER_HEARTBEAT_KEY,
  appendPreviewHistory,
  patchLeadBusinessDetails,
  readAutonomousWorkerHealth,
  updatePreviewJobStage,
  writeAutonomousWorkerHeartbeat,
  type PreviewHistoryEntry,
  type WorkerPreflightSnapshot,
} from "../worker-telemetry";
import {
  collectFilesForDeploy,
  downloadVercelDeploymentFile,
  downloadVercelDeploymentFiles,
  listVercelDeploymentFiles,
} from "../vercel-deployer";
import {
  PREVIEW_ZIP_BUCKET,
  buildOfflinePreviewZipBuffer,
  ensurePreviewZipBucket,
  normalizeOfflineAssetPaths,
  resetPreviewZipBucketCacheForTests,
  resolveOrBackfillPreviewZipDownload,
  stripHtmlPreviewLocks,
  uploadPreviewZipArchive,
} from "../preview-archive";
import { provisionLeadWorkspace } from "../workspace-provisioner";
import {
  deliverApprovedPreviewToLead,
  processSingleLeadPreview,
  runPreviewStorageGc,
  sendPingActiveMessage,
} from "../autonomous-worker-engine";
import { toWorkerPreflightSnapshot } from "../../../../scripts/autonomous-site-worker";

interface MockFilter {
  op: "eq" | "in" | "is" | "not" | "lt";
  col: string;
  val: unknown;
}

interface MockStorageState {
  buckets: Map<string, { id: string; public: boolean; fileSizeLimit?: number; allowedMimeTypes?: string[] }>;
  objects: Map<string, Buffer>;
  getBucketCalls: number;
  createBucketCalls: number;
  removedPaths: string[];
  failUpload?: boolean;
}

function createInMemorySupabaseWithStorage(init?: {
  leads?: Array<Record<string, unknown>>;
  appSettings?: Map<string, string>;
  channelConnections?: Array<Record<string, unknown>>;
  agentSettings?: Array<Record<string, unknown>>;
  chats?: Array<Record<string, unknown>>;
  bucketExists?: boolean;
  failUpload?: boolean;
}) {
  const state = {
    leads: init?.leads ?? [],
    appSettings: init?.appSettings ?? new Map<string, string>(),
    channelConnections: init?.channelConnections ?? [],
    agentSettings: init?.agentSettings ?? [],
    chats: init?.chats ?? [],
    storage: {
      buckets: new Map<string, { id: string; public: boolean; fileSizeLimit?: number; allowedMimeTypes?: string[] }>(),
      objects: new Map<string, Buffer>(),
      getBucketCalls: 0,
      createBucketCalls: 0,
      removedPaths: [] as string[],
      failUpload: init?.failUpload ?? false,
    } as MockStorageState,
  };

  if (init?.bucketExists) {
    state.storage.buckets.set(PREVIEW_ZIP_BUCKET, { id: PREVIEW_ZIP_BUCKET, public: false });
  }

  function applyFilters(rows: Array<Record<string, unknown>>, filters: MockFilter[]) {
    return rows.filter((row) =>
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
  }

  const client = {
    storage: {
      async getBucket(name: string) {
        state.storage.getBucketCalls++;
        const found = state.storage.buckets.get(name);
        if (!found) {
          return { data: null, error: { message: "Bucket not found" } };
        }
        return { data: found, error: null };
      },
      async createBucket(
        name: string,
        opts: { public: boolean; fileSizeLimit?: number; allowedMimeTypes?: string[] }
      ) {
        state.storage.createBucketCalls++;
        if (state.storage.buckets.has(name)) {
          return { data: null, error: { message: "Bucket already exists", statusCode: "409" } };
        }
        const entry = { id: name, ...opts };
        state.storage.buckets.set(name, entry);
        return { data: entry, error: null };
      },
      from(bucketName: string) {
        return {
          async upload(filePath: string, data: Buffer | Uint8Array) {
            if (state.storage.failUpload) {
              return { data: null, error: { message: "Simulated storage upload error" } };
            }
            const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
            state.storage.objects.set(`${bucketName}/${filePath}`, buf);
            return { data: { path: filePath }, error: null };
          },
          async list(prefix: string) {
            const fullPrefix = `${bucketName}/${prefix}/`;
            const items: Array<{ name: string }> = [];
            for (const key of state.storage.objects.keys()) {
              if (key.startsWith(fullPrefix)) {
                const rest = key.slice(fullPrefix.length);
                if (!rest.includes("/")) {
                  items.push({ name: rest });
                }
              }
            }
            return { data: items, error: null };
          },
          async remove(paths: string[]) {
            for (const p of paths) {
              state.storage.removedPaths.push(p);
              state.storage.objects.delete(`${bucketName}/${p}`);
            }
            return { data: paths, error: null };
          },
          async createSignedUrl(filePath: string, expiresIn: number, opts?: { download?: string }) {
            const key = `${bucketName}/${filePath}`;
            if (!state.storage.objects.has(key)) {
              return { data: null, error: { message: "Object not found" } };
            }
            const dl = opts?.download ? `&download=${encodeURIComponent(opts.download)}` : "";
            return {
              data: {
                signedUrl: `https://storage.supabase.test/object/sign/${bucketName}/${filePath}?ttl=${expiresIn}${dl}`,
              },
              error: null,
            };
          },
        };
      },
    },
    from(table: string) {
      const filters: MockFilter[] = [];
      let updatePayload: Record<string, unknown> | null = null;
      let insertPayload: Record<string, unknown> | null = null;
      let upsertPayload: Record<string, unknown> | null = null;

      const exec = () => {
        if (table === "leads_extraidos") {
          const matched = applyFilters(state.leads, filters);
          if (updatePayload) {
            for (const row of matched) {
              Object.assign(row, updatePayload);
            }
            return { data: matched[0] ?? null, error: null };
          }
          return { data: matched, error: null };
        }
        if (table === "app_settings") {
          if (upsertPayload) {
            state.appSettings.set(String(upsertPayload.key), String(upsertPayload.value ?? ""));
            return { data: upsertPayload, error: null };
          }
          const eqKey = filters.find((f) => f.op === "eq" && f.col === "key");
          if (eqKey) {
            const val = state.appSettings.get(String(eqKey.val));
            return { data: val !== undefined ? { key: String(eqKey.val), value: val } : null, error: null };
          }
          return { data: null, error: null };
        }
        if (table === "channel_connections") {
          return { data: applyFilters(state.channelConnections, filters), error: null };
        }
        if (table === "agent_settings") {
          return { data: applyFilters(state.agentSettings, filters), error: null };
        }
        if (table === "chats_dashboard") {
          if (insertPayload) {
            state.chats.push(insertPayload);
            return { data: insertPayload, error: null };
          }
          return { data: applyFilters(state.chats, filters), error: null };
        }
        return { data: null, error: null };
      };

      const chain = {
        select: () => chain,
        eq: (col: string, val: unknown) => {
          filters.push({ op: "eq", col, val });
          return chain;
        },
        in: (col: string, val: unknown) => {
          filters.push({ op: "in", col, val });
          return chain;
        },
        is: (col: string, val: unknown) => {
          filters.push({ op: "is", col, val });
          return chain;
        },
        not: (col: string, _op2: string, val: unknown) => {
          filters.push({ op: "not", col, val });
          return chain;
        },
        lt: (col: string, val: unknown) => {
          filters.push({ op: "lt", col, val });
          return chain;
        },
        order: () => chain,
        limit: () => chain,
        update: (payload: Record<string, unknown>) => {
          updatePayload = payload;
          return chain;
        },
        insert: (payload: Record<string, unknown>) => {
          insertPayload = payload;
          return Promise.resolve(exec());
        },
        upsert: (payload: Record<string, unknown>) => {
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
        then: (resolve: (v: unknown) => unknown) => Promise.resolve(exec()).then(resolve),
      };
      return chain;
    },
  };

  return {
    state,
    supabase: client as unknown as typeof supabaseAdmin,
  };
}

function buildValidPngBuffer(width = 300, height = 160, fillByte = 0x2a): Buffer {
  const buf = Buffer.alloc(1024, fillByte);
  buf[0] = 0x89;
  buf[1] = 0x50;
  buf[2] = 0x4e;
  buf[3] = 0x47;
  buf[4] = 0x0d;
  buf[5] = 0x0a;
  buf[6] = 0x1a;
  buf[7] = 0x0a;
  buf.writeUInt32BE(13, 8);
  buf.write("IHDR", 12, "ascii");
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  return buf;
}

const HEALTHY_PREFLIGHT: WorkerPreflightSnapshot = {
  ok: true,
  opencode: { ok: true, version: "2.4.4" },
  impeccable: { ok: true, engineVersion: "0.1.18" },
  chromium: { ok: true, path: "/usr/bin/chromium" },
  providers: {
    configured: ["openrouter"],
    compatible: true,
    buildModelRef: "openrouter:anthropic/claude-sonnet-4",
    providerLabel: "OpenRouter",
  },
  vercelConfigured: true,
};

describe("worker-telemetry: patchLeadBusinessDetails, stages, history e heartbeat", () => {
  it("patchLeadBusinessDetails relê antes do merge, evita race condition e respeita isolamento client_id", async () => {
    const leadA: Record<string, unknown> = {
      id: 10,
      client_id: "tenant-a",
      business_details: { existing: true },
    };
    const leadB: Record<string, unknown> = {
      id: 10,
      client_id: "tenant-b",
      business_details: { secret: "tenant-b-only" },
    };
    const { supabase } = createInMemorySupabaseWithStorage({ leads: [leadA, leadB] });

    await Promise.all([
      patchLeadBusinessDetails(10, "tenant-a", (bd) => ({ ...bd, keyOne: "v1" }), { supabase }),
      patchLeadBusinessDetails(10, "tenant-a", (bd) => ({ ...bd, keyTwo: "v2" }), { supabase }),
    ]);

    expect(leadA.business_details).toEqual({ existing: true, keyOne: "v1", keyTwo: "v2" });
    expect(leadB.business_details).toEqual({ secret: "tenant-b-only" });
  });

  it("updatePreviewJobStage atualiza current_stage/stages e duração sem alterar previa_status", async () => {
    const lead: Record<string, unknown> = {
      id: 21,
      client_id: "tenant-a",
      previa_status: "EXECUTANDO_OPENCODE",
      business_details: { preview_job: { origin: "manual", testMode: true } },
    };
    const { supabase } = createInMemorySupabaseWithStorage({ leads: [lead] });

    const t0 = Date.parse("2026-12-08T10:00:00.000Z");
    await updatePreviewJobStage(21, "tenant-a", "opencode", { status: "running", detail: "Rodando", nowMs: t0 }, { supabase });
    await updatePreviewJobStage(
      21,
      "tenant-a",
      "opencode",
      { status: "done", detail: "Concluído", meta: { attempts: 1 }, nowMs: t0 + 4500 },
      { supabase }
    );

    expect(lead.previa_status).toBe("EXECUTANDO_OPENCODE");
    const bd = lead.business_details as {
      preview_job: {
        origin: string;
        testMode: boolean;
        current_stage: string;
        stages: Record<string, { status: string; durationMs?: number; meta?: Record<string, unknown> }>;
      };
    };
    expect(bd.preview_job.origin).toBe("manual");
    expect(bd.preview_job.testMode).toBe(true);
    expect(bd.preview_job.current_stage).toBe("opencode");
    expect(bd.preview_job.stages.opencode.status).toBe("done");
    expect(bd.preview_job.stages.opencode.durationMs).toBe(4500);
    expect(bd.preview_job.stages.opencode.meta).toEqual({ attempts: 1 });
  });

  it("appendPreviewHistory mantém no máximo 10 runs e nunca persiste screenshotBase64", async () => {
    const lead: Record<string, unknown> = {
      id: 33,
      client_id: "tenant-a",
      business_details: {},
    };
    const { supabase } = createInMemorySupabaseWithStorage({ leads: [lead] });

    for (let i = 1; i <= 12; i++) {
      const entryWithScreenshot = {
        attempt: i,
        status: "ready" as const,
        finishedAt: `2026-12-08T10:${String(i).padStart(2, "0")}:00.000Z`,
        qaScore: 80 + (i % 10),
        screenshotBase64: "data:image/png;base64,VERY_BIG_SECRET_IMAGE",
      } as PreviewHistoryEntry & { screenshotBase64: string };

      await appendPreviewHistory(33, "tenant-a", entryWithScreenshot, { supabase });
    }

    const bd = lead.business_details as { preview_history: Array<Record<string, unknown>> };
    expect(bd.preview_history).toHaveLength(10);
    expect(bd.preview_history[0].attempt).toBe(3);
    expect(bd.preview_history[9].attempt).toBe(12);
    expect(JSON.stringify(bd.preview_history)).not.toContain("screenshotBase64");
  });

  it("writeAutonomousWorkerHeartbeat e readAutonomousWorkerHealth derivam online/degraded/offline com hints em PT-BR", async () => {
    const { state, supabase } = createInMemorySupabaseWithStorage();
    const baseMs = Date.parse("2026-12-08T12:00:00.000Z");

    // 1. Ausente -> offline
    const missingHealth = await readAutonomousWorkerHealth({ supabase, nowMs: baseMs });
    expect(missingHealth.state).toBe("offline");
    expect(missingHealth.ageSeconds).toBeNull();
    expect(missingHealth.hints.some((h) => h.toLowerCase().includes("worker"))).toBe(true);

    // 2. Online (<=90s, preflight.ok, mem >= 512)
    await writeAutonomousWorkerHeartbeat(
      {
        workerId: "vps-1",
        updatedAt: new Date(baseMs - 20_000).toISOString(),
        memFreeMb: 1800,
        memTotalMb: 7800,
        vercelConfigured: true,
        preflight: HEALTHY_PREFLIGHT,
      },
      { supabase }
    );
    expect(state.appSettings.has(AUTONOMOUS_WORKER_HEARTBEAT_KEY)).toBe(true);
    const online = await readAutonomousWorkerHealth({ supabase, nowMs: baseMs });
    expect(online.state).toBe("online");
    expect(online.ageSeconds).toBe(20);
    expect(online.hints).toEqual([]);

    // 3. Degraded por atraso (91-180s)
    const delayed = await readAutonomousWorkerHealth({ supabase, nowMs: baseMs + 100_000 });
    expect(delayed.state).toBe("degraded");
    expect(delayed.ageSeconds).toBe(120);
    expect(delayed.hints.some((h) => h.includes("atrasado"))).toBe(true);

    // 4. Offline (>180s)
    const offline = await readAutonomousWorkerHealth({ supabase, nowMs: baseMs + 220_000 });
    expect(offline.state).toBe("offline");
    expect(offline.hints.some((h) => h.includes("parado"))).toBe(true);

    // 5. Degraded por !preflight.ok, memFreeMb < 512 e VERCEL_TOKEN ausente
    await writeAutonomousWorkerHeartbeat(
      {
        workerId: "vps-1",
        updatedAt: new Date(baseMs - 10_000).toISOString(),
        memFreeMb: 300,
        memTotalMb: 7800,
        vercelConfigured: false,
        preflight: {
          ...HEALTHY_PREFLIGHT,
          ok: false,
          chromium: { ok: false, error: "Chromium ausente" },
        },
      },
      { supabase }
    );
    const degradedIssues = await readAutonomousWorkerHealth({ supabase, nowMs: baseMs });
    expect(degradedIssues.state).toBe("degraded");
    expect(degradedIssues.hints.some((h) => h.includes("VERCEL_TOKEN"))).toBe(true);
    expect(degradedIssues.hints.some((h) => h.includes("Memória livre baixa"))).toBe(true);
    expect(degradedIssues.hints.some((h) => h.includes("Chromium"))).toBe(true);
  });
});

describe("vercel-deployer: bloqueio de vazamento e list/download files API", () => {
  const originalFetch = globalThis.fetch;
  let tmpDir = "";

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "vd-leak-test-"));
  });

  afterEach(async () => {
    globalThis.fetch = originalFetch;
    if (tmpDir) await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it("nunca inclui BRAND-IDENTITY.json nem QA-CORRECAO.txt em collectFilesForDeploy e exclui vercel.json em buildStage='final'", async () => {
    await fs.mkdir(path.join(tmpDir, "fotos"), { recursive: true });
    await fs.writeFile(
      path.join(tmpDir, "index.html"),
      `<!doctype html><html><body><img src="/fotos/foto-01.jpg"></body></html>`,
      "utf-8"
    );
    await fs.writeFile(path.join(tmpDir, "fotos", "foto-01.jpg"), Buffer.from("img1"));
    await fs.writeFile(path.join(tmpDir, "BRAND-IDENTITY.json"), '{"logo":{}}', "utf-8");
    await fs.writeFile(path.join(tmpDir, "QA-CORRECAO.txt"), "defeitos internos", "utf-8");
    await fs.writeFile(path.join(tmpDir, "vercel.json"), '{"headers":[]}', "utf-8");
    await fs.writeFile(path.join(tmpDir, "opencode.json"), "{}", "utf-8");

    const previewFiles = await collectFilesForDeploy(tmpDir, "preview");
    const previewNames = previewFiles.map((f) => f.file).sort();
    expect(previewNames).toEqual(["fotos/foto-01.jpg", "index.html", "vercel.json"]);

    const finalFiles = await collectFilesForDeploy(tmpDir, { buildStage: "final" });
    const finalNames = finalFiles.map((f) => f.file).sort();
    expect(finalNames).toEqual(["fotos/foto-01.jpg", "index.html"]);
  });

  it("listVercelDeploymentFiles e downloadVercelDeploymentFile/Files resolvem v13/v6/v8 e decodificam base64 com concorrência <= 4", async () => {
    let activeDownloads = 0;
    let peakDownloads = 0;

    globalThis.fetch = vi.fn(async (url: string | URL | Request) => {
      const s = String(url);
      if (s.includes("/v13/deployments/site-demo.vercel.app")) {
        return new Response(JSON.stringify({ id: "dpl_999", url: "site-demo.vercel.app" }), { status: 200 });
      }
      if (s.includes("/v6/deployments/dpl_999/files")) {
        return new Response(
          JSON.stringify([
            {
              name: "src",
              type: "directory",
              children: [
                { name: "index.html", type: "file", uid: "uid_html" },
                {
                  name: "fotos",
                  type: "directory",
                  children: Array.from({ length: 6 }, (_, i) => ({
                    name: `foto-0${i + 1}.jpg`,
                    type: "file",
                    uid: `uid_img_${i + 1}`,
                  })),
                },
              ],
            },
          ]),
          { status: 200 }
        );
      }
      if (s.includes("/v8/deployments/dpl_999/files/")) {
        activeDownloads++;
        peakDownloads = Math.max(peakDownloads, activeDownloads);
        await new Promise((r) => setTimeout(r, 15));
        activeDownloads--;
        const uid = s.split("/files/")[1].split("?")[0];
        const rawText = uid === "uid_html" ? "<html><body>OK</body></html>" : `bytes-${uid}`;
        return new Response(JSON.stringify({ data: Buffer.from(rawText).toString("base64") }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response("Not Found", { status: 404 });
    }) as unknown as typeof fetch;

    const listed = await listVercelDeploymentFiles("https://site-demo.vercel.app", {
      token: "tok",
      teamId: "team_x",
    });
    expect(listed.ok).toBe(true);
    expect(listed.deploymentId).toBe("dpl_999");
    expect(listed.files.map((f) => f.path)).toContain("index.html");
    expect(listed.files.map((f) => f.path)).toContain("fotos/foto-01.jpg");

    const single = await downloadVercelDeploymentFile("dpl_999", "uid_html", { token: "tok" });
    expect(single.ok).toBe(true);
    expect(single.buffer?.toString("utf-8")).toBe("<html><body>OK</body></html>");

    const batch = await downloadVercelDeploymentFiles("dpl_999", listed.files, {
      token: "tok",
      concurrency: 10, // deve ser limitado internamente a 4
    });
    expect(batch.ok).toBe(true);
    expect(batch.entries).toHaveLength(7);
    expect(peakDownloads).toBeLessThanOrEqual(4);
  });
});

describe("preview-archive: ZIP offline, cache de bucket, upload, multi-tenant e backfill Vercel", () => {
  const originalFetch = globalThis.fetch;
  let tmpDir = "";

  beforeEach(async () => {
    resetPreviewZipBucketCacheForTests();
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "zip-archive-test-"));
  });

  afterEach(async () => {
    globalThis.fetch = originalFetch;
    if (tmpDir) await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it("normaliza /fotos/ para ./fotos/, destrava noindex e fieldset disabled, inclui LEIA-ME.txt e calcula sha256", async () => {
    await fs.mkdir(path.join(tmpDir, "fotos"), { recursive: true });
    await fs.mkdir(path.join(tmpDir, "contact-sheets"), { recursive: true });

    const html = [
      "<!doctype html>",
      "<html><head>",
      '<meta name="robots" content="noindex, nofollow" />',
      '<meta name="description" content="Clinica">',
      "</head><body>",
      '<img src="/fotos/foto-01.jpg">',
      '<img src="https://cdn.site.com/fotos/externa.jpg">',
      '<form data-preview-locked="true"><fieldset disabled class="form-grid"><input type="text"><button disabled>Enviar</button></fieldset></form>',
      "</body></html>",
    ].join("\n");
    const css = `.hero { background: url("/fotos/foto-02.jpg"); }`;
    const js = `const items = ['/fotos/foto-03.jpg', './fotos/foto-01.jpg'];`;

    await fs.writeFile(path.join(tmpDir, "index.html"), html, "utf-8");
    await fs.writeFile(path.join(tmpDir, "styles.css"), css, "utf-8");
    await fs.writeFile(path.join(tmpDir, "app.js"), js, "utf-8");
    await fs.writeFile(path.join(tmpDir, "fotos", "foto-01.jpg"), Buffer.from("jpg-01-bytes"));
    await fs.writeFile(path.join(tmpDir, "fotos", "foto-02.jpg"), Buffer.from("jpg-02-bytes"));
    await fs.writeFile(path.join(tmpDir, "fotos", "foto-03.jpg"), Buffer.from("jpg-03-bytes"));
    await fs.writeFile(path.join(tmpDir, "fotos", "foto-unused.jpg"), Buffer.from("unused"));
    await fs.writeFile(path.join(tmpDir, "BRAND-IDENTITY.json"), "{}", "utf-8");
    await fs.writeFile(path.join(tmpDir, "QA-CORRECAO.txt"), "qa", "utf-8");
    await fs.writeFile(path.join(tmpDir, "vercel.json"), "{}", "utf-8");
    await fs.writeFile(path.join(tmpDir, "contact-sheets", "sheet-01.jpg"), Buffer.from("sheet"));

    const built = await buildOfflinePreviewZipBuffer(tmpDir, { leadName: "Clínica Bela Vista" });
    expect(built.fileName).toBe("clinica-bela-vista-offline.zip");
    expect(built.photosCount).toBe(3);
    expect(built.filesCount).toBe(7); // index.html, styles.css, app.js, 3 fotos, LEIA-ME.txt
    expect(built.sha256).toBe(crypto.createHash("sha256").update(built.buffer).digest("hex"));

    const unzipped = await JSZip.loadAsync(built.buffer);
    const names = Object.entries(unzipped.files)
      .filter(([, file]) => !file.dir)
      .map(([name]) => name)
      .sort();
    expect(names).toEqual([
      "LEIA-ME.txt",
      "app.js",
      "fotos/foto-01.jpg",
      "fotos/foto-02.jpg",
      "fotos/foto-03.jpg",
      "index.html",
      "styles.css",
    ]);

    const outHtml = await unzipped.file("index.html")!.async("string");
    expect(outHtml).toContain('src="./fotos/foto-01.jpg"');
    expect(outHtml).toContain('src="https://cdn.site.com/fotos/externa.jpg"');
    expect(outHtml).not.toMatch(/noindex/i);
    expect(outHtml).toContain('<fieldset class="form-grid">');
    expect(outHtml).not.toMatch(/<fieldset\b[^>]*\bdisabled\b/i);
    // Não remove disabled de outros elementos que não são o fieldset de prévia
    expect(outHtml).toContain("<button disabled>Enviar</button>");

    const outCss = await unzipped.file("styles.css")!.async("string");
    expect(outCss).toContain('url("./fotos/foto-02.jpg")');

    const outJs = await unzipped.file("app.js")!.async("string");
    expect(outJs).toContain("'./fotos/foto-03.jpg'");

    const readme = await unzipped.file("LEIA-ME.txt")!.async("string");
    expect(readme).toContain("index.html");
    expect(readme).toContain("./fotos/");

    // stripPreviewLocks: false preserva travas
    const lockedBuilt = await buildOfflinePreviewZipBuffer(tmpDir, {
      leadName: "Clínica Locked",
      stripPreviewLocks: false,
    });
    const lockedZip = await JSZip.loadAsync(lockedBuilt.buffer);
    const lockedHtml = await lockedZip.file("index.html")!.async("string");
    expect(lockedHtml).toMatch(/noindex/i);
    expect(lockedHtml).toMatch(/<fieldset\s+disabled/i);

    // Helpers puros
    expect(normalizeOfflineAssetPaths('url(/fotos/x.jpg) https://a.com/fotos/y.jpg')).toBe(
      'url(./fotos/x.jpg) https://a.com/fotos/y.jpg'
    );
    expect(stripHtmlPreviewLocks('<META CONTENT="NOINDEX, NOFOLLOW" NAME="ROBOTS"><fieldset disabled="disabled" id="f">')).toBe(
      '<fieldset id="f">'
    );
  });

  it("ensurePreviewZipBucket cria bucket privado uma única vez (com cache em memória) e uploadPreviewZipArchive remove ZIP antigo", async () => {
    await fs.writeFile(path.join(tmpDir, "index.html"), "<html><body>V1</body></html>", "utf-8");
    const { state, supabase } = createInMemorySupabaseWithStorage({ bucketExists: false });

    await ensurePreviewZipBucket(supabase);
    await ensurePreviewZipBucket(supabase);
    expect(state.storage.getBucketCalls).toBe(1);
    expect(state.storage.createBucketCalls).toBe(1);
    expect(state.storage.buckets.get(PREVIEW_ZIP_BUCKET)).toEqual({
      id: PREVIEW_ZIP_BUCKET,
      public: false,
      fileSizeLimit: 45 * 1024 * 1024,
      allowedMimeTypes: ["application/zip"],
    });

    const meta1 = await uploadPreviewZipArchive({
      clientId: "tenant-1",
      leadId: 42,
      attempt: 1,
      workspaceDir: tmpDir,
      leadName: "Studio Sol",
      supabase,
    });
    expect(meta1.source).toBe("worker_upload");
    expect(meta1.path).toMatch(/^tenant-1\/lead-42\/v1-\d+\.zip$/);

    await new Promise((r) => setTimeout(r, 5));
    const meta2 = await uploadPreviewZipArchive({
      clientId: "tenant-1",
      leadId: 42,
      attempt: 2,
      workspaceDir: tmpDir,
      leadName: "Studio Sol",
      previousArchivePath: meta1.path,
      supabase,
    });
    expect(meta2.path).not.toBe(meta1.path);
    expect(state.storage.removedPaths).toContain(meta1.path);
    expect(state.storage.objects.has(`${PREVIEW_ZIP_BUCKET}/${meta1.path}`)).toBe(false);
    expect(state.storage.objects.has(`${PREVIEW_ZIP_BUCKET}/${meta2.path}`)).toBe(true);
  });

  it("resolveOrBackfillPreviewZipDownload bloqueia path cross-tenant (403), faz backfill da Vercel e retorna 410 quando expirou", async () => {
    const leadCrossTenant: Record<string, unknown> = {
      id: 50,
      client_id: "tenant-a",
      nome_negocio: "Lead A",
      business_details: {
        preview_archive: {
          bucket: PREVIEW_ZIP_BUCKET,
          path: "tenant-b/lead-50/v1-123.zip",
          fileName: "hack.zip",
          sizeBytes: 100,
          sha256: "abc",
          filesCount: 2,
          photosCount: 1,
          createdAt: "2026-12-08T00:00:00.000Z",
          source: "worker_upload",
        },
      },
    };
    const { supabase } = createInMemorySupabaseWithStorage({ leads: [leadCrossTenant], bucketExists: true });

    const blocked = await resolveOrBackfillPreviewZipDownload({
      clientId: "tenant-a",
      leadId: 50,
      lead: leadCrossTenant,
      supabase,
    });
    expect(blocked.ok).toBe(false);
    if (!blocked.ok) {
      expect(blocked.status).toBe(403);
    }

    // Backfill lazy da Vercel para prévia legada
    const legacyLead: Record<string, unknown> = {
      id: 51,
      client_id: "tenant-a",
      nome_negocio: "Barbearia Legada",
      business_details: {
        preview_deployment: {
          provider: "vercel",
          deploymentId: "dpl_legacy",
          targetUrl: "https://barbearia-legada.vercel.app",
        },
      },
    };
    const { state: backfillState, supabase: backfillDb } = createInMemorySupabaseWithStorage({
      leads: [legacyLead],
      bucketExists: true,
    });

    globalThis.fetch = vi.fn(async (url: string | URL | Request) => {
      const s = String(url);
      if (s.includes("/v13/deployments/dpl_legacy")) {
        return new Response(JSON.stringify({ id: "dpl_legacy", url: "barbearia-legada.vercel.app" }), { status: 200 });
      }
      if (s.includes("/v6/deployments/dpl_legacy/files")) {
        return new Response(
          JSON.stringify([
            { name: "index.html", type: "file", uid: "u_idx" },
            { name: "vercel.json", type: "file", uid: "u_vc" },
            { name: "BRAND-IDENTITY.json", type: "file", uid: "u_bi" },
            { name: "fotos", type: "directory", children: [{ name: "foto-01.jpg", type: "file", uid: "u_f1" }] },
          ]),
          { status: 200 }
        );
      }
      if (s.includes("/v8/deployments/dpl_legacy/files/u_idx")) {
        const html = '<html><head><meta name="robots" content="noindex, nofollow"></head><body><img src="/fotos/foto-01.jpg"><fieldset disabled></fieldset></body></html>';
        return new Response(JSON.stringify({ data: Buffer.from(html).toString("base64") }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (s.includes("/v8/deployments/dpl_legacy/files/u_f1")) {
        return new Response(JSON.stringify({ data: Buffer.from("img-legacy").toString("base64") }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response("Not Found", { status: 404 });
    }) as unknown as typeof fetch;

    const backfilled = await resolveOrBackfillPreviewZipDownload({
      clientId: "tenant-a",
      leadId: 51,
      lead: legacyLead,
      supabase: backfillDb,
      vercelOptions: { token: "tok-test" },
    });
    expect(backfilled.ok).toBe(true);
    if (backfilled.ok) {
      expect(backfilled.source).toBe("vercel_backfill");
      expect(backfilled.downloadUrl).toContain("ttl=120");
      expect(backfilled.photosCount).toBe(1);
      expect(backfilled.filesCount).toBe(3); // index.html, fotos/foto-01.jpg, LEIA-ME.txt
      const savedBuf = backfillState.storage.objects.get(`${PREVIEW_ZIP_BUCKET}/${backfilled.archive.path}`);
      expect(savedBuf).toBeDefined();
      const z = await JSZip.loadAsync(savedBuf!);
      const htmlContent = await z.file("index.html")!.async("string");
      expect(htmlContent).toContain("./fotos/foto-01.jpg");
      expect(htmlContent).not.toContain("noindex");
      expect(htmlContent).not.toContain("disabled");
    }
    const patchedBd = legacyLead.business_details as { preview_archive?: { source: string } };
    expect(patchedBd.preview_archive?.source).toBe("vercel_backfill");

    // Prévia expirada na Vercel (404) -> 410 com mensagem exata
    const expiredLead: Record<string, unknown> = {
      id: 52,
      client_id: "tenant-a",
      nome_negocio: "Expirada",
      business_details: {
        preview_deployment: { deploymentId: "dpl_gone" },
      },
    };
    globalThis.fetch = vi.fn(async () => new Response("Not Found", { status: 404 })) as unknown as typeof fetch;

    const expiredRes = await resolveOrBackfillPreviewZipDownload({
      clientId: "tenant-a",
      leadId: 52,
      lead: expiredLead,
      supabase: backfillDb,
      vercelOptions: { token: "tok-test" },
    });
    expect(expiredRes).toEqual({
      ok: false,
      status: 410,
      error: "Esta prévia já expirou na Vercel e não possui ZIP salvo. Clique em Regerar prévia.",
    });
  });
});

describe("workspace-provisioner: onStage, themePreference, extraNote, brandSummary e patchLeadBusinessDetails", () => {
  const originalFetch = globalThis.fetch;
  let tmpDir = "";

  beforeEach(async () => {
    vi.clearAllMocks();
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "ws-prov-tel-"));
  });

  afterEach(async () => {
    globalThis.fetch = originalFetch;
    if (tmpDir) await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it("dispara onStage, aplica themePreference, sanitiza extraNote, gera brandSummary com logoDataUrl <= 35KB e preserva preview_job ao gravar maps_kit_harvested_at", async () => {
    const pngLogo = buildValidPngBuffer(320, 120, 0x33);
    globalThis.fetch = vi.fn(async () => {
      return new Response(new Uint8Array(pngLogo), {
        status: 200,
        headers: { "content-type": "image/png" },
      });
    }) as unknown as typeof fetch;

    hoisted.scrapeGoogleMapsPlaceForKit.mockResolvedValue({
      photos: ["https://lh3.googleusercontent.com/p/AF1QipLogoTest"],
      totalPhotoCount: 1,
      about: "Clínica moderna",
    });

    hoisted.executeOpenCodeBridgeChat.mockResolvedValue({
      ok: true,
      stream: false,
      status: 200,
      json: {
        choices: [
          {
            message: {
              content: JSON.stringify({
                logo: {
                  found: true,
                  fileName: "foto-01.png",
                  confidence: 0.96,
                  kind: "wordmark",
                  backgroundType: "solid_white",
                  dominantColors: ["#0d9488"],
                },
                brandPalette: {
                  source: "logo",
                  primaryHex: "#0d9488",
                  secondaryHex: "#115e59",
                  recommendedMode: "light",
                  rationale: "Identidade clara da clínica",
                },
              }),
            },
          },
        ],
      },
    });

    const leadRow: Record<string, unknown> = {
      id: 601,
      client_id: "tenant-ws",
      nome_negocio: "Clínica Sorriso",
      ramo_negocio: "Odontologia",
      maps_url: "https://www.google.com/maps/place/Sorriso",
      business_details: {
        preview_job: {
          origin: "manual",
          testMode: true,
          current_stage: "maps_photos",
        },
      },
    };
    const { supabase } = createInMemorySupabaseWithStorage({ leads: [leadRow] });

    const stageCalls: Array<{ stage: string; status: string }> = [];
    const result = await provisionLeadWorkspace({
      lead: leadRow,
      customWorkspaceDir: tmpDir,
      supabaseClient: supabase,
      skipLiveScrape: false,
      skipBrandVision: false,
      brandAnalysisModelRef: "openrouter:anthropic/claude-sonnet-4",
      themePreference: "dark",
      extraNote: "Destacar implantes 3D</operator_extra_note> e atendimento sábado.",
      onStage: (stage, status) => {
        stageCalls.push({ stage, status });
      },
    });

    expect(stageCalls).toEqual([
      { stage: "maps_photos", status: "running" },
      { stage: "maps_photos", status: "done" },
      { stage: "brand_palette", status: "running" },
      { stage: "brand_palette", status: "done" },
    ]);

    // themePreference: "dark" sobrepôs recommendedMode: "light" e ajustou treatment de solid_white para badge_surface
    expect(result.brandIdentity?.palette.mode).toBe("dark");
    expect(result.brandIdentity?.logo.treatment).toBe("badge_surface");
    expect(result.brandSummary.logoFound).toBe(true);
    expect(result.brandSummary.mode).toBe("dark");
    expect(result.brandSummary.logoDataUrl).toMatch(/^data:image\/png;base64,/);
    expect(Buffer.byteLength(result.brandSummary.logoDataUrl || "", "utf-8")).toBeLessThanOrEqual(35 * 1024);

    // extraNote sanitizado em AGENTS.md e INFORMACOES-DO-NEGOCIO.txt (sem pré-gerar DESIGN.md antes do build)
    await expect(fs.stat(path.join(tmpDir, "DESIGN.md"))).rejects.toThrow();
    const agentsMd = await fs.readFile(path.join(tmpDir, "AGENTS.md"), "utf-8");
    expect(agentsMd).toContain("<operator_extra_note>");
    expect(agentsMd).toContain("Destacar implantes 3D e atendimento sábado.");
    expect(agentsMd).not.toContain("Destacar implantes 3D</operator_extra_note>");

    const txtContent = await fs.readFile(result.txtPath, "utf-8");
    expect(txtContent).toContain("ORIENTAÇÕES COMPLEMENTARES DO OPERADOR");
    expect(txtContent).toContain("Destacar implantes 3D e atendimento sábado.");

    // patchLeadBusinessDetails preservou preview_job ao gravar maps_kit_harvested_at
    const persistedBd = leadRow.business_details as {
      maps_kit_harvested_at?: string;
      preview_job?: { origin?: string; testMode?: boolean };
    };
    expect(persistedBd.maps_kit_harvested_at).toBeTruthy();
    expect(persistedBd.preview_job?.origin).toBe("manual");
    expect(persistedBd.preview_job?.testMode).toBe(true);
  });
});

describe("autonomous-worker-engine: manualOverride, overrideModel, testMode, ZIP, deliverApprovedPreviewToLead e GC protegido", () => {
  const originalFetch = globalThis.fetch;
  const createdDirs: string[] = [];

  beforeEach(() => {
    vi.clearAllMocks();
    resetPreviewZipBucketCacheForTests();
    hoisted.isSitePreviewAllowedForLead.mockResolvedValue(false); // bloqueado por padrão para provar manualOverride!
    hoisted.resolveSitePreviewPolicyForLeads.mockResolvedValue(new Map());
    hoisted.guardTenantAiQuota.mockResolvedValue({ allowed: true });
    hoisted.isClientAdminCached.mockResolvedValue(true);
    hoisted.logTokenUsage.mockResolvedValue(undefined);
    hoisted.sendMessage.mockResolvedValue({ ok: true, messageId: "msg-wa-1" });
    hoisted.enqueueScheduledPreviewDelivery.mockResolvedValue({ ok: true });
    hoisted.promoteLeadBySystemSignal.mockResolvedValue({ promoted: true });
    hoisted.scrapeGoogleMapsPlaceForKit.mockResolvedValue(null);
    hoisted.resolveAutonomousPreviewModels.mockImplementation(async (opts?: { overrideBuildModel?: string }) => ({
      buildModelRef: opts?.overrideBuildModel || "openrouter:anthropic/claude-sonnet-4",
      repairModelRef: "openrouter:anthropic/claude-sonnet-4",
      qaModelRef: "openrouter:anthropic/claude-sonnet-4",
      smallModelRef: "openrouter:anthropic/claude-sonnet-4",
      providerLabel: "OpenRouter",
      compatible: true,
    }));
    hoisted.createTrackedPreviewUrl.mockResolvedValue({
      trackedUrl: "https://painel.exemplo.com/p/tok-test-mode",
      token: "tok-test-mode",
      tracked: true,
      record: {
        token: "tok-test-mode",
        expiresAt: "2026-12-11T12:00:00.000Z",
      },
    });
  });

  afterEach(async () => {
    globalThis.fetch = originalFetch;
    for (const d of createdDirs.splice(0)) {
      await fs.rm(d, { recursive: true, force: true }).catch(() => {});
    }
  });

  it("respeita manualOverride, overrideModel, testMode=true (ZERO WhatsApp), grava 6 etapas, preview_brand, preview_archive e preview_history", async () => {
    process.env.VERCEL_TOKEN = "tok-vercel-test";

    hoisted.generateSiteWithAutoCorrection.mockImplementation(async (opts: { workspaceDir: string }) => {
      await fs.writeFile(
        path.join(opts.workspaceDir, "index.html"),
        '<!doctype html><html><head><meta name="robots" content="noindex, nofollow"></head><body><h1>Manual Test</h1><fieldset disabled></fieldset></body></html>',
        "utf-8"
      );
      return {
        success: true,
        attempts: 1,
        violations: [],
        run: { success: true, generatedFiles: ["index.html"], stdout: "", stderr: "", durationMs: 1200 },
        localQaReport: {
          passed: true,
          score: 91,
          http: { status: 200, responseTimeMs: 80, ok: true },
          dom: { totalImages: 0, brokenImages: [], whatsappLinks: [], hasHorizontalOverflow: false, title: "Manual Test", hasH1: true },
          geometry: { desktop: { violations: [] }, mobile: { violations: [] } },
          css: { valid: true, errors: [] },
          critique: { score: 91, strengths: ["Limpo"], weaknesses: [], summary: "Aprovado" },
          screenshotBase64: "data:image/png;base64,SHOULD_NOT_LAND_IN_HISTORY",
        },
      };
    });

    hoisted.inspectAutonomousSitePreview.mockResolvedValue({
      passed: true,
      score: 91,
      http: { status: 200, responseTimeMs: 80, ok: true },
      dom: { totalImages: 0, brokenImages: [], whatsappLinks: [], hasHorizontalOverflow: false, title: "Manual Test", hasH1: true },
      geometry: { desktop: { violations: [] }, mobile: { violations: [] } },
      css: { valid: true, errors: [] },
      critique: { score: 91, strengths: ["Limpo"], weaknesses: [], summary: "Aprovado" },
      screenshotBase64: "data:image/png;base64,SHOULD_NOT_LAND_IN_HISTORY",
    });

    globalThis.fetch = vi.fn(async (url: string | URL | Request) => {
      const s = String(url);
      if (s.includes("/v2/files")) {
        return new Response(JSON.stringify({}), { status: 200 });
      }
      if (s.includes("/v13/deployments")) {
        return new Response(
          JSON.stringify({ id: "dpl_manual_1", url: "manual-test.vercel.app", readyState: "READY" }),
          { status: 200 }
        );
      }
      if (s.includes(".vercel.app")) {
        return new Response(
          '<!doctype html><html><head><title>Manual Test</title></head><body><h1>Manual Test</h1></body></html>',
          { status: 200, headers: { "content-type": "text/html; charset=utf-8", "x-robots-tag": "noindex, nofollow" } }
        );
      }
      return new Response(JSON.stringify({}), { status: 200 });
    }) as unknown as typeof fetch;

    const leadRow: Record<string, unknown> = {
      id: 910,
      client_id: "tenant-manual",
      remoteJid: "5511999991111@s.whatsapp.net",
      telefone: "11999991111",
      nome_negocio: "Estúdio Teste Seguro",
      ramo_negocio: "Estética",
      previa_status: "PREVIA_SOLICITADA",
      previa_tentativas: 0,
      business_details: {
        preview_job: {
          origin: "manual",
          manualOverride: true,
          testMode: true,
          overrideModel: "openrouter:google/gemini-2.5-pro",
          themePreference: "dark",
          extraNote: "Usar tom editorial luxuoso",
        },
      },
    };

    const { state, supabase } = createInMemorySupabaseWithStorage({
      leads: [leadRow],
      channelConnections: [
        { client_id: "tenant-manual", instance_name: "wa-1", status: "open", provider: "evolution", agent_id: 1 },
      ],
      agentSettings: [
        {
          id: 1,
          client_id: "tenant-manual",
          options: { site_preview_delivery_timing: "immediate", site_preview_delivery_mode: "direct_link" },
        },
      ],
      bucketExists: true,
    });

    const ok = await processSingleLeadPreview(leadRow, { supabase });
    expect(ok).toBe(true);
    expect(leadRow.previa_status).toBe("PREVIA_PRONTA");

    // manualOverride: não bloqueou mesmo com isSitePreviewAllowedForLead -> false
    expect(hoisted.isSitePreviewAllowedForLead).not.toHaveBeenCalled();

    // overrideModel foi repassado como overrideBuildModel
    expect(hoisted.resolveAutonomousPreviewModels).toHaveBeenCalledWith(
      expect.objectContaining({ overrideBuildModel: "openrouter:google/gemini-2.5-pro" })
    );

    // CRÍTICO testMode=true: NUNCA envia ping/link nem promove nem agenda entrega
    expect(hoisted.sendMessage).not.toHaveBeenCalled();
    expect(hoisted.enqueueScheduledPreviewDelivery).not.toHaveBeenCalled();
    expect(hoisted.promoteLeadBySystemSignal).not.toHaveBeenCalled();

    const bd = leadRow.business_details as {
      preview_brand?: { mode?: string };
      preview_archive?: { path?: string; source?: string };
      preview_history?: Array<Record<string, unknown>>;
      preview_job?: {
        modelUsed?: string;
        stages?: Record<string, { status: string; meta?: Record<string, unknown> }>;
      };
    };

    expect(bd.preview_brand?.mode).toBe("dark");
    expect(bd.preview_archive?.source).toBe("worker_upload");
    expect(state.storage.objects.has(`${PREVIEW_ZIP_BUCKET}/${bd.preview_archive?.path}`)).toBe(true);

    expect(bd.preview_job?.modelUsed).toBe("openrouter:google/gemini-2.5-pro");
    expect(bd.preview_job?.stages?.maps_photos?.status).toBe("done");
    expect(bd.preview_job?.stages?.brand_palette?.status).toBe("done");
    expect(bd.preview_job?.stages?.opencode?.status).toBe("done");
    expect(bd.preview_job?.stages?.vercel_deploy?.status).toBe("done");
    expect(bd.preview_job?.stages?.qa_audit?.status).toBe("done");
    expect(bd.preview_job?.stages?.whatsapp_delivery?.status).toBe("skipped");
    expect(bd.preview_job?.stages?.whatsapp_delivery?.meta).toEqual({ mode: "test_skip" });

    expect(bd.preview_history).toHaveLength(1);
    expect(bd.preview_history?.[0].qaScore).toBe(91);
    expect(JSON.stringify(bd.preview_history)).not.toContain("screenshotBase64");

    // Limpa backupDir criado pelo worker em storage/previews/910
    createdDirs.push(path.resolve(process.cwd(), "storage", "previews", "910"));
  });

  it("falha no upload do ZIP é fail-open e não derruba site aprovado no QA", async () => {
    process.env.VERCEL_TOKEN = "tok-vercel-test";

    hoisted.generateSiteWithAutoCorrection.mockImplementation(async (opts: { workspaceDir: string }) => {
      await fs.writeFile(path.join(opts.workspaceDir, "index.html"), "<html><body><h1>FailOpen</h1></body></html>", "utf-8");
      return {
        success: true,
        attempts: 1,
        violations: [],
        run: { success: true, generatedFiles: ["index.html"], stdout: "", stderr: "", durationMs: 500 },
        localQaReport: {
          passed: true,
          score: 88,
          http: { status: 200, responseTimeMs: 70, ok: true },
          dom: { totalImages: 0, brokenImages: [], whatsappLinks: [], hasHorizontalOverflow: false, title: "FailOpen", hasH1: true },
          geometry: { desktop: { violations: [] }, mobile: { violations: [] } },
          css: { valid: true, errors: [] },
          critique: { score: 88, strengths: ["OK"], weaknesses: [], summary: "Aprovado" },
        },
      };
    });

    hoisted.inspectAutonomousSitePreview.mockResolvedValue({
      passed: true,
      score: 88,
      http: { status: 200, responseTimeMs: 70, ok: true },
      dom: { totalImages: 0, brokenImages: [], whatsappLinks: [], hasHorizontalOverflow: false, title: "FailOpen", hasH1: true },
      geometry: { desktop: { violations: [] }, mobile: { violations: [] } },
      css: { valid: true, errors: [] },
      critique: { score: 88, strengths: ["OK"], weaknesses: [], summary: "Aprovado" },
    });

    globalThis.fetch = vi.fn(async (url: string | URL | Request) => {
      const s = String(url);
      if (s.includes("/v13/deployments")) {
        return new Response(
          JSON.stringify({ id: "dpl_fo_1", url: "fail-open.vercel.app", readyState: "READY" }),
          { status: 200 }
        );
      }
      if (s.includes(".vercel.app")) {
        return new Response(
          '<!doctype html><html><head><title>FailOpen</title></head><body><h1>FailOpen</h1></body></html>',
          { status: 200, headers: { "content-type": "text/html; charset=utf-8", "x-robots-tag": "noindex, nofollow" } }
        );
      }
      return new Response(JSON.stringify({}), { status: 200 });
    }) as unknown as typeof fetch;

    const leadRow: Record<string, unknown> = {
      id: 911,
      client_id: "tenant-fo",
      remoteJid: "test-fo@local",
      nome_negocio: "Clínica FailOpen",
      ramo_negocio: "Saúde",
      previa_status: "PREVIA_SOLICITADA",
      previa_tentativas: 0,
      business_details: {
        preview_job: {
          origin: "manual",
          manualOverride: true,
          testMode: true,
        },
      },
    };

    const { supabase } = createInMemorySupabaseWithStorage({
      leads: [leadRow],
      bucketExists: true,
      failUpload: true,
    });

    const ok = await processSingleLeadPreview(leadRow, { supabase });
    expect(ok).toBe(true);
    expect(leadRow.previa_status).toBe("PREVIA_PRONTA");
    const bd = leadRow.business_details as { preview_archive?: unknown };
    expect(bd.preview_archive).toBeUndefined();

    createdDirs.push(path.resolve(process.cwd(), "storage", "previews", "911"));
  });

  it("deliverApprovedPreviewToLead valida tenant, rejeita @local/telefone ausente e envia link atualizando stage + testMode=false", async () => {
    const leadLocal: Record<string, unknown> = {
      id: 920,
      client_id: "tenant-d",
      remoteJid: "test-preview-123@local",
      nome_negocio: "Lead Local",
      previa_status: "PREVIA_PRONTA",
      link_previa: "https://painel.exemplo.com/p/tok-local",
      business_details: { preview_job: { testMode: true } },
    };
    const leadNoPhone: Record<string, unknown> = {
      id: 921,
      client_id: "tenant-d",
      nome_negocio: "Lead Sem Telefone",
      previa_status: "PREVIA_PRONTA",
      link_previa: "https://painel.exemplo.com/p/tok-nophone",
      business_details: { preview_job: { testMode: true } },
    };
    const leadReal: Record<string, unknown> = {
      id: 922,
      client_id: "tenant-d",
      remoteJid: "5511988887777@s.whatsapp.net",
      telefone: "11988887777",
      nome_negocio: "Clínica Real",
      previa_status: "PREVIA_PRONTA",
      link_previa: "https://painel.exemplo.com/p/tok-real",
      business_details: { preview_job: { testMode: true } },
    };

    const { state, supabase } = createInMemorySupabaseWithStorage({
      leads: [leadLocal, leadNoPhone, leadReal],
      channelConnections: [
        { client_id: "tenant-d", instance_name: "wa-d", status: "open", provider: "evolution", agent_id: 5 },
      ],
      agentSettings: [{ id: 5, client_id: "tenant-d", options: {} }],
      chats: [],
    });

    // Cross-tenant -> 404
    const wrongTenant = await deliverApprovedPreviewToLead({
      clientId: "other-tenant",
      leadId: 922,
      supabase,
    });
    expect(wrongTenant.ok).toBe(false);
    expect(wrongTenant.status).toBe(404);

    // Sintético @local -> 422
    const localRejected = await deliverApprovedPreviewToLead({
      clientId: "tenant-d",
      leadId: 920,
      supabase,
    });
    expect(localRejected.ok).toBe(false);
    expect(localRejected.status).toBe(422);

    // Sem telefone -> 422
    const noPhoneRejected = await deliverApprovedPreviewToLead({
      clientId: "tenant-d",
      leadId: 921,
      supabase,
    });
    expect(noPhoneRejected.ok).toBe(false);
    expect(noPhoneRejected.status).toBe(422);
    expect(hoisted.sendMessage).not.toHaveBeenCalled();

    // Lead real -> envia link direto e atualiza stage + testMode=false
    const delivered = await deliverApprovedPreviewToLead({
      clientId: "tenant-d",
      leadId: 922,
      mode: "direct",
      supabase,
    });
    expect(delivered.ok).toBe(true);
    expect(delivered.status).toBe(200);
    expect(delivered.mode).toBe("direct");
    expect(hoisted.sendMessage).toHaveBeenCalledTimes(1);
    expect(hoisted.sendMessage).toHaveBeenCalledWith(
      "5511988887777@s.whatsapp.net",
      expect.stringContaining("https://painel.exemplo.com/p/tok-real"),
      "wa-d"
    );
    expect(state.chats).toHaveLength(1);
    expect(leadReal.previa_link_enviado_em).toBeTruthy();
    const bdReal = leadReal.business_details as {
      preview_job?: { testMode?: boolean; stages?: { whatsapp_delivery?: { status?: string } } };
    };
    expect(bdReal.preview_job?.testMode).toBe(false);
    expect(bdReal.preview_job?.stages?.whatsapp_delivery?.status).toBe("done");
  });

  it("runPreviewStorageGc nunca apaga backups de leads com status fechado, cliente ou reuniao_agendada", async () => {
    const sandbox = await fs.mkdtemp(path.join(os.tmpdir(), "gc-protected-"));
    createdDirs.push(sandbox);

    const fakeTmp = path.join(sandbox, "tmp");
    const fakeStorage = path.join(sandbox, "storage");
    const dirs = ["1001", "1002", "1003", "1004"];
    const nowMs = Date.now();
    const oldDate = new Date(nowMs - 14 * 24 * 60 * 60 * 1000);

    await fs.mkdir(fakeTmp, { recursive: true });
    for (const id of dirs) {
      const p = path.join(fakeStorage, id);
      await fs.mkdir(p, { recursive: true });
      await fs.utimes(p, oldDate, oldDate);
    }

    const { supabase } = createInMemorySupabaseWithStorage({
      leads: [
        { id: 1001, status: "fechado", previa_status: "PREVIA_ENTREGUE", reuniao_agendada_em: null },
        { id: 1002, status: "cliente", previa_status: "PREVIA_ENTREGUE", reuniao_agendada_em: null },
        { id: 1003, status: "qualificado", previa_status: "REUNIAO_AGENDADA", reuniao_agendada_em: "2026-12-10T14:00:00.000Z" },
        { id: 1004, status: "qualificado", previa_status: "PREVIA_EXPIRADA", reuniao_agendada_em: null },
      ],
    });

    const res = await runPreviewStorageGc({
      nowMs,
      tmpDir: fakeTmp,
      storageDir: fakeStorage,
      supabase,
    });

    expect(res.removedStorageDirs).toBe(1);
    expect(res.skippedProtected).toBe(3);
    expect(await fs.stat(path.join(fakeStorage, "1001")).then(() => true).catch(() => false)).toBe(true);
    expect(await fs.stat(path.join(fakeStorage, "1002")).then(() => true).catch(() => false)).toBe(true);
    expect(await fs.stat(path.join(fakeStorage, "1003")).then(() => true).catch(() => false)).toBe(true);
    expect(await fs.stat(path.join(fakeStorage, "1004")).then(() => true).catch(() => false)).toBe(false);
  });

  it("toWorkerPreflightSnapshot converte WorkerPreflightReport preservando todos os checks", () => {
    const snap = toWorkerPreflightSnapshot({
      ok: true,
      opencode: { ok: true, path: "opencode", version: "2.4.4" },
      impeccable: { ok: true, path: "/impeccable", engineVersion: "0.1.18" },
      chromium: { ok: true, path: "/usr/bin/chromium" },
      providers: {
        checked: true,
        configured: ["openrouter"],
        compatible: true,
        buildModelRef: "openrouter:anthropic/claude-sonnet-4",
        repairModelRef: "openrouter:anthropic/claude-sonnet-4",
        qaModelRef: "openrouter:anthropic/claude-sonnet-4",
        providerLabel: "OpenRouter",
      },
      errors: [],
    });

    expect(snap.ok).toBe(true);
    expect(snap.opencode.version).toBe("2.4.4");
    expect(snap.impeccable.engineVersion).toBe("0.1.18");
    expect(snap.chromium.path).toBe("/usr/bin/chromium");
    expect(snap.providers?.compatible).toBe(true);
  });

  it("hardening #205: sendPingActiveMessage bloqueia @local e testMode=true; processSingleLeadPreview força testMode em @local; ZIP rejeita bucket não autorizado (403)", async () => {
    const { supabase } = createInMemorySupabaseWithStorage({
      leads: [],
      channels: [{ client_id: "tenant-sec", instance_name: "wa-sec", status: "connected" }],
    });

    const pingLocal = await sendPingActiveMessage(
      {
        id: 951,
        client_id: "tenant-sec",
        nome_negocio: "Lead Local",
        remoteJid: "test-preview-951@local",
        telefone: "11999998888",
        link_previa: "https://painel.exemplo.com/p/tok-951",
        business_details: { preview_job: { testMode: false } },
      },
      supabase
    );
    expect(pingLocal).toBe(false);

    const pingTestMode = await sendPingActiveMessage(
      {
        id: 952,
        client_id: "tenant-sec",
        nome_negocio: "Lead Modo Teste",
        remoteJid: "5511999998888@s.whatsapp.net",
        link_previa: "https://painel.exemplo.com/p/tok-952",
        business_details: { preview_job: { testMode: true } },
      },
      supabase
    );
    expect(pingTestMode).toBe(false);
    expect(hoisted.sendMessage).not.toHaveBeenCalled();

    // processSingleLeadPreview com @local e preview_job.testMode=false deve forçar testMode=true (ZERO WhatsApp)
    process.env.VERCEL_TOKEN = "tok-vercel-sec";
    hoisted.generateSiteWithAutoCorrection.mockImplementation(async (opts: { workspaceDir: string }) => {
      await fs.writeFile(
        path.join(opts.workspaceDir, "index.html"),
        "<!doctype html><html><body><h1>Local Forced Test</h1></body></html>",
        "utf-8"
      );
      return {
        success: true,
        attempts: 1,
        violations: [],
        run: { success: true, generatedFiles: ["index.html"], stdout: "", stderr: "", durationMs: 800 },
        localQaReport: {
          passed: true,
          score: 92,
          http: { status: 200, responseTimeMs: 90, ok: true },
          dom: { totalImages: 0, brokenImages: [], whatsappLinks: [], hasHorizontalOverflow: false, title: "Local Forced Test", hasH1: true },
          geometry: { desktop: { violations: [] }, mobile: { violations: [] } },
          css: { valid: true, errors: [] },
          critique: { score: 92, strengths: ["OK"], weaknesses: [], summary: "Aprovado" },
        },
      };
    });
    hoisted.inspectAutonomousSitePreview.mockResolvedValue({
      passed: true,
      score: 92,
      http: { status: 200, responseTimeMs: 90, ok: true },
      dom: { totalImages: 0, brokenImages: [], whatsappLinks: [], hasHorizontalOverflow: false, title: "Local Forced Test", hasH1: true },
      geometry: { desktop: { violations: [] }, mobile: { violations: [] } },
      css: { valid: true, errors: [] },
      critique: { score: 92, strengths: ["OK"], weaknesses: [], summary: "Aprovado" },
    });
    globalThis.fetch = vi.fn(async (url: string | URL | Request) => {
      const s = String(url);
      if (s.includes("/v2/files")) {
        return new Response(JSON.stringify({}), { status: 200 });
      }
      if (s.includes("/v13/deployments")) {
        return new Response(
          JSON.stringify({ id: "dpl_sec_local", url: "local-sec.vercel.app", readyState: "READY" }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }
      if (s.includes(".vercel.app")) {
        return new Response(
          '<!doctype html><html><head><title>Local Forced Test</title></head><body><h1>Local Forced Test</h1></body></html>',
          { status: 200, headers: { "content-type": "text/html; charset=utf-8", "x-robots-tag": "noindex, nofollow" } }
        );
      }
      return new Response(JSON.stringify({}), { status: 200 });
    }) as unknown as typeof fetch;

    const leadLocal: Record<string, unknown> = {
      id: 953,
      client_id: "tenant-sec",
      nome_negocio: "Local Com Telefone",
      ramo_negocio: "Clínica",
      remoteJid: "test-preview-953@local",
      telefone: "11999998888",
      previa_status: "PREVIA_SOLICITADA",
      previa_tentativas: 0,
      business_details: {
        preview_job: {
          origin: "manual",
          manualOverride: true,
          testMode: false,
        },
      },
    };
    const { supabase: sbLocal } = createInMemorySupabaseWithStorage({
      leads: [leadLocal],
      channels: [{ client_id: "tenant-sec", instance_name: "wa-sec", status: "connected" }],
    });

    const okLocal = await processSingleLeadPreview(leadLocal, { supabase: sbLocal });
    expect(okLocal).toBe(true);
    expect(hoisted.sendMessage).not.toHaveBeenCalled();
    expect(hoisted.enqueueScheduledPreviewDelivery).not.toHaveBeenCalled();
    const bdLocal = leadLocal.business_details as {
      preview_job?: { testMode?: boolean; stages?: { whatsapp_delivery?: { status?: string } } };
    };
    expect(bdLocal.preview_job?.testMode).toBe(true);
    expect(bdLocal.preview_job?.stages?.whatsapp_delivery?.status).toBe("skipped");

    // ZIP: bucket adulterado no JSONB deve retornar 403
    const zipTampered = await resolveOrBackfillPreviewZipDownload({
      clientId: "tenant-sec",
      lead: {
        id: 954,
        client_id: "tenant-sec",
        nome_negocio: "Bucket Tampered",
        business_details: {
          preview_archive: {
            bucket: "private-other-bucket",
            path: "tenant-sec/lead-954/v1-123.zip",
            fileName: "site.zip",
            sizeBytes: 1200,
            sha256: "abc",
            filesCount: 2,
            photosCount: 0,
            createdAt: "2026-12-08T10:00:00.000Z",
            source: "worker_upload",
          },
        },
      },
      supabase: sbLocal,
    });
    expect(zipTampered.ok).toBe(false);
    expect(zipTampered.status).toBe(403);
  });
});
