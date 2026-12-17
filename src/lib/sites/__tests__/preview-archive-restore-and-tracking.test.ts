// @vitest-environment node
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import JSZip from "jszip";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const trackingStore = vi.hoisted(() => ({
  appSettings: new Map<string, string>(),
  leads: [] as Array<Record<string, unknown>>,
  contacts: [] as Array<Record<string, unknown>>,
}));

interface MockFilter {
  op: "eq" | "in";
  col: string;
  val: unknown;
}

function createTrackingDbMock() {
  const from = (table: string) => {
    const filters: MockFilter[] = [];
    let updatePayload: Record<string, unknown> | null = null;
    let upsertPayload: Record<string, unknown> | null = null;

    const exec = () => {
      if (table === "app_settings") {
        if (upsertPayload) {
          trackingStore.appSettings.set(
            String(upsertPayload.key),
            String(upsertPayload.value ?? "")
          );
          return { data: upsertPayload, error: null };
        }
        const eqKey = filters.find((f) => f.op === "eq" && f.col === "key");
        if (eqKey) {
          const val = trackingStore.appSettings.get(String(eqKey.val));
          return {
            data: val !== undefined ? { key: String(eqKey.val), value: val } : null,
            error: null,
          };
        }
        return { data: null, error: null };
      }

      if (table === "leads_extraidos") {
        const matched = trackingStore.leads.filter((row) =>
          filters.every((f) => f.op === "eq" && String(row[f.col] ?? "") === String(f.val ?? ""))
        );
        if (updatePayload) {
          for (const row of matched) {
            Object.assign(row, updatePayload);
          }
          return { data: matched[0] ?? null, error: null };
        }
        return { data: matched, error: null };
      }

      if (table === "contacts") {
        const matched = trackingStore.contacts.filter((row) =>
          filters.every((f) => f.op === "eq" && String(row[f.col] ?? "") === String(f.val ?? ""))
        );
        if (updatePayload) {
          for (const row of matched) {
            Object.assign(row, updatePayload);
          }
          return { data: matched[0] ?? null, error: null };
        }
        return { data: matched, error: null };
      }

      return { data: [], error: null };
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
      limit: () => chain,
      update: (payload: Record<string, unknown>) => {
        updatePayload = payload;
        return chain;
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
  };

  return { from };
}

vi.mock("@/lib/supabase_admin", () => ({
  supabaseAdmin: createTrackingDbMock(),
}));

vi.mock("@/lib/preview-domains", () => ({
  getVerifiedPreviewDomainOriginForClient: vi.fn(async () => null),
}));

import type { supabaseAdmin } from "@/lib/supabase_admin";
import {
  createTrackedPreviewUrl,
  getPreviewTrackRecord,
  recordPreviewDwell,
  recordPreviewOpen,
  updateTrackedPreviewTarget,
} from "@/lib/preview-tracking";
import {
  PREVIEW_ZIP_BUCKET,
  PREVIEW_ZIP_MAX_ENTRIES,
  PREVIEW_ZIP_MAX_FILE_SIZE_BYTES,
  buildOfflinePreviewZipBuffer,
  buildPreviewVersionStoragePath,
  prunePreviewVersionArchives,
  resetPreviewZipBucketCacheForTests,
  restoreWorkspaceFromZipArchive,
  savePreviewVersionArchive,
  uploadPreviewZipArchive,
} from "../preview-archive";
import {
  DEPLOY_BLOCKED_DIRS,
  DEPLOY_BLOCKED_FILENAMES,
  collectFilesForDeploy,
  isAllowedDeployRelativePath,
} from "../vercel-deployer";

interface InMemoryStorageBucket {
  id: string;
  public: boolean;
  fileSizeLimit?: number;
  allowedMimeTypes?: string[];
}

function createInMemoryStorageSupabase(bucketExists = true) {
  const buckets = new Map<string, InMemoryStorageBucket>();
  const objects = new Map<string, Buffer>();
  const removedPaths: string[] = [];

  if (bucketExists) {
    buckets.set(PREVIEW_ZIP_BUCKET, { id: PREVIEW_ZIP_BUCKET, public: false });
  }

  const client = {
    storage: {
      async getBucket(name: string) {
        const found = buckets.get(name);
        if (!found) {
          return { data: null, error: { message: "Bucket not found" } };
        }
        return { data: found, error: null };
      },
      async createBucket(name: string, opts: Omit<InMemoryStorageBucket, "id">) {
        const entry = { id: name, ...opts };
        buckets.set(name, entry);
        return { data: entry, error: null };
      },
      from(bucketName: string) {
        return {
          async upload(filePath: string, data: Buffer | Uint8Array) {
            const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
            objects.set(`${bucketName}/${filePath}`, buf);
            return { data: { path: filePath }, error: null };
          },
          async download(filePath: string) {
            const found = objects.get(`${bucketName}/${filePath}`);
            if (!found) {
              return { data: null, error: { message: "Object not found" } };
            }
            return { data: found, error: null };
          },
          async list(prefix: string) {
            const fullPrefix = `${bucketName}/${prefix}/`;
            const items: Array<{ name: string }> = [];
            for (const key of objects.keys()) {
              if (key.startsWith(fullPrefix)) {
                const rest = key.slice(fullPrefix.length);
                if (rest && !rest.includes("/")) {
                  items.push({ name: rest });
                }
              }
            }
            return { data: items, error: null };
          },
          async remove(paths: string[]) {
            for (const p of paths) {
              removedPaths.push(p);
              objects.delete(`${bucketName}/${p}`);
            }
            return { data: paths, error: null };
          },
        };
      },
    },
  };

  return {
    objects,
    removedPaths,
    supabase: client as unknown as typeof supabaseAdmin,
  };
}

function buildSampleHtml(title = "Clínica Exemplo"): string {
  return [
    "<!doctype html>",
    "<html lang=\"pt-BR\">",
    "<head>",
    `  <meta charset="utf-8"><title>${title}</title>`,
    '  <meta name="robots" content="noindex, nofollow" />',
    "</head>",
    "<body>",
    `  <header><h1>${title}</h1></header>`,
    '  <main><section><img src="/fotos/foto-01.jpg" alt="Fachada"><img src="/fotos/foto-02.png" alt="Equipe"><p>Atendimento especializado com agendamento rápido pelo WhatsApp.</p></section></main>',
    "</body>",
    "</html>",
  ].join("\n");
}

describe("preview-archive: restauração via ZIP, Zip-Slip/Zip-Bomb e versões imutáveis", () => {
  let tmpRoot = "";

  beforeEach(async () => {
    resetPreviewZipBucketCacheForTests();
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "zip-restore-test-"));
  });

  afterEach(async () => {
    if (tmpRoot) {
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it("faz round-trip ZIP offline -> restoreWorkspaceFromZipArchive preservando index.html, fotos/* e ignorando LEIA-ME.txt", async () => {
    const sourceDir = path.join(tmpRoot, "source");
    const restoreDir = path.join(tmpRoot, "restored");
    await fs.mkdir(path.join(sourceDir, "fotos"), { recursive: true });

    const html = buildSampleHtml("Odonto Prime");
    const css = `.hero { background-image: url("/fotos/foto-01.jpg"); }`;
    const foto1 = Buffer.from("jpeg-binary-foto-01");
    const foto2 = Buffer.from("png-binary-foto-02");

    await fs.writeFile(path.join(sourceDir, "index.html"), html, "utf-8");
    await fs.writeFile(path.join(sourceDir, "styles.css"), css, "utf-8");
    await fs.writeFile(path.join(sourceDir, "fotos", "foto-01.jpg"), foto1);
    await fs.writeFile(path.join(sourceDir, "fotos", "foto-02.png"), foto2);

    const { supabase } = createInMemoryStorageSupabase(true);
    const uploaded = await uploadPreviewZipArchive({
      clientId: "tenant-alpha",
      leadId: 101,
      attempt: 1,
      workspaceDir: sourceDir,
      leadName: "Odonto Prime",
      supabase,
    });

    const restored = await restoreWorkspaceFromZipArchive({
      clientId: "tenant-alpha",
      leadId: 101,
      archivePath: uploaded.path,
      workspaceDir: restoreDir,
      supabase,
    });

    expect(restored).toEqual({
      ok: true,
      filesCount: 4, // index.html, styles.css, fotos/foto-01.jpg, fotos/foto-02.png
      photosCount: 2,
    });

    const restoredHtml = await fs.readFile(path.join(restoreDir, "index.html"), "utf-8");
    expect(restoredHtml).toContain("Odonto Prime");
    expect(restoredHtml).toContain("./fotos/foto-01.jpg");
    expect(await fs.readFile(path.join(restoreDir, "fotos", "foto-01.jpg"))).toEqual(foto1);
    expect(await fs.readFile(path.join(restoreDir, "fotos", "foto-02.png"))).toEqual(foto2);
    await expect(fs.stat(path.join(restoreDir, "LEIA-ME.txt"))).rejects.toThrow();

    // Também resolve o último .zip da raiz quando archivePath é omitido
    const autoRestoreDir = path.join(tmpRoot, "auto-restored");
    const autoRestored = await restoreWorkspaceFromZipArchive({
      clientId: "tenant-alpha",
      leadId: 101,
      workspaceDir: autoRestoreDir,
      supabase,
    });
    expect(autoRestored.ok).toBe(true);
    expect(autoRestored.filesCount).toBe(4);
    expect(autoRestored.photosCount).toBe(2);
  });

  it("bloqueia ataques Zip-Slip (../, \\, /etc/passwd, dotfile, cross-tenant) sem gravar arquivos", async () => {
    const { objects, supabase } = createInMemoryStorageSupabase(true);
    const validHtml = buildSampleHtml("Teste Segurança");

    const maliciousEntries: Array<{ label: string; entryName: string }> = [
      { label: "parent traversal", entryName: "../evil.html" },
      { label: "nested traversal", entryName: "fotos/../../evil.js" },
      { label: "backslash traversal", entryName: "fotos\\evil.jpg" },
      { label: "absolute path", entryName: "/etc/passwd" },
      { label: "hidden dotfile", entryName: ".qa-edit-desktop.png" },
    ];

    const buildZipWithExactEntryName = async (exactName: string): Promise<Buffer> => {
      const placeholder = `p${"x".repeat(Math.max(0, exactName.length - 1))}`;
      const zip = new JSZip();
      zip.file("index.html", validHtml);
      zip.file(placeholder, "malicious-payload");
      const raw = await zip.generateAsync({ type: "nodebuffer" });
      const placeholderBuf = Buffer.from(placeholder, "utf-8");
      const exactBuf = Buffer.from(exactName, "utf-8");
      let offset = raw.indexOf(placeholderBuf);
      while (offset !== -1) {
        exactBuf.copy(raw, offset);
        offset = raw.indexOf(placeholderBuf, offset + exactBuf.length);
      }
      return raw;
    };

    for (let i = 0; i < maliciousEntries.length; i++) {
      const { entryName } = maliciousEntries[i];
      const zipBuf = await buildZipWithExactEntryName(entryName);

      const archivePath = `tenant-alpha/lead-200/malicious-${i}.zip`;
      objects.set(`${PREVIEW_ZIP_BUCKET}/${archivePath}`, zipBuf);

      const targetDir = path.join(tmpRoot, `slip-${i}`);
      const res = await restoreWorkspaceFromZipArchive({
        clientId: "tenant-alpha",
        leadId: 200,
        archivePath,
        workspaceDir: targetDir,
        supabase,
      });

      expect(res.ok).toBe(false);
      expect(res.filesCount).toBe(0);
      expect(res.photosCount).toBe(0);
      expect(res.error).toBeTruthy();
      await expect(fs.stat(path.join(targetDir, "index.html"))).rejects.toThrow();
    }

    // Bloqueio cross-tenant e cross-lead
    const crossTenantZip = new JSZip();
    crossTenantZip.file("index.html", validHtml);
    objects.set(
      `${PREVIEW_ZIP_BUCKET}/tenant-beta/lead-200/v1-1.zip`,
      await crossTenantZip.generateAsync({ type: "nodebuffer" })
    );
    objects.set(
      `${PREVIEW_ZIP_BUCKET}/tenant-alpha/lead-999/v1-1.zip`,
      await crossTenantZip.generateAsync({ type: "nodebuffer" })
    );

    const crossTenantRes = await restoreWorkspaceFromZipArchive({
      clientId: "tenant-alpha",
      leadId: 200,
      archivePath: "tenant-beta/lead-200/v1-1.zip",
      workspaceDir: path.join(tmpRoot, "cross-tenant"),
      supabase,
    });
    expect(crossTenantRes.ok).toBe(false);

    const crossLeadRes = await restoreWorkspaceFromZipArchive({
      clientId: "tenant-alpha",
      leadId: 200,
      archivePath: "tenant-alpha/lead-999/v1-1.zip",
      workspaceDir: path.join(tmpRoot, "cross-lead"),
      supabase,
    });
    expect(crossLeadRes.ok).toBe(false);
  });

  it("bloqueia Zip-Bomb por excesso de entradas (> 120) e por bytes descomprimidos (> 45 MB)", async () => {
    const { objects, supabase } = createInMemoryStorageSupabase(true);
    const validHtml = buildSampleHtml("Teste Bomb");

    // 1. Mais de 120 entradas
    const manyZip = new JSZip();
    manyZip.file("index.html", validHtml);
    for (let i = 1; i <= PREVIEW_ZIP_MAX_ENTRIES; i++) {
      manyZip.file(`fotos/foto-${String(i).padStart(3, "0")}.jpg`, Buffer.from("x"));
    }
    const manyPath = "tenant-alpha/lead-300/many.zip";
    objects.set(`${PREVIEW_ZIP_BUCKET}/${manyPath}`, await manyZip.generateAsync({ type: "nodebuffer" }));

    const manyRes = await restoreWorkspaceFromZipArchive({
      clientId: "tenant-alpha",
      leadId: 300,
      archivePath: manyPath,
      workspaceDir: path.join(tmpRoot, "bomb-entries"),
      supabase,
    });
    expect(manyRes.ok).toBe(false);
    expect(manyRes.error).toContain(String(PREVIEW_ZIP_MAX_ENTRIES));

    // 2. Soma descomprimida > 45 MB (alta taxa de compressão)
    const bigZip = new JSZip();
    bigZip.file("index.html", validHtml);
    const hugeZeros = Buffer.alloc(PREVIEW_ZIP_MAX_FILE_SIZE_BYTES + 1024, 0x41);
    bigZip.file("app.js", hugeZeros, { compression: "DEFLATE", compressionOptions: { level: 9 } });
    const bigPath = "tenant-alpha/lead-300/bomb.zip";
    objects.set(`${PREVIEW_ZIP_BUCKET}/${bigPath}`, await bigZip.generateAsync({ type: "nodebuffer" }));

    const bombRes = await restoreWorkspaceFromZipArchive({
      clientId: "tenant-alpha",
      leadId: 300,
      archivePath: bigPath,
      workspaceDir: path.join(tmpRoot, "bomb-bytes"),
      supabase,
    });
    expect(bombRes.ok).toBe(false);
    expect(bombRes.filesCount).toBe(0);
    expect(bombRes.error).toMatch(/45 MB/i);
  });

  it("salva snapshots imutáveis via savePreviewVersionArchive, preserva versions/ no upload raiz e limpa via prunePreviewVersionArchives", async () => {
    const sourceDir = path.join(tmpRoot, "versions-src");
    await fs.mkdir(path.join(sourceDir, "fotos"), { recursive: true });
    await fs.writeFile(path.join(sourceDir, "index.html"), buildSampleHtml("Versões"), "utf-8");
    await fs.writeFile(path.join(sourceDir, "fotos", "foto-01.jpg"), Buffer.from("img-v1"));

    const { objects, supabase } = createInMemoryStorageSupabase(true);

    // Upload raiz v1
    const rootMeta = await uploadPreviewZipArchive({
      clientId: "tenant-v",
      leadId: 77,
      attempt: 1,
      workspaceDir: sourceDir,
      leadName: "Versões",
      supabase,
    });

    // Snapshot v1 copiado do sourceArchivePath
    const snap1 = await savePreviewVersionArchive({
      clientId: "tenant-v",
      leadId: 77,
      versionId: "ver_0001",
      sourceArchivePath: rootMeta.path,
      supabase,
    });
    expect(snap1.ok).toBe(true);
    expect(snap1.path).toBe(buildPreviewVersionStoragePath("tenant-v", 77, "ver_0001"));
    expect((snap1.sizeBytes ?? 0) > 0).toBe(true);

    // Snapshot v2 empacotado direto do workspaceDir (sem sourceArchivePath)
    const snap2 = await savePreviewVersionArchive({
      clientId: "tenant-v",
      leadId: 77,
      versionId: "ver_0002",
      workspaceDir: sourceDir,
      leadName: "Versões",
      supabase,
    });
    expect(snap2.ok).toBe(true);

    // Snapshot v3
    const snap3 = await savePreviewVersionArchive({
      clientId: "tenant-v",
      leadId: 77,
      versionId: "ver_0003",
      workspaceDir: sourceDir,
      supabase,
    });
    expect(snap3.ok).toBe(true);

    // Novo upload na raiz NÃO remove arquivos em /versions/
    await new Promise((r) => setTimeout(r, 5));
    await uploadPreviewZipArchive({
      clientId: "tenant-v",
      leadId: 77,
      attempt: 2,
      workspaceDir: sourceDir,
      previousArchivePath: rootMeta.path,
      supabase,
    });
    expect(objects.has(`${PREVIEW_ZIP_BUCKET}/${snap1.path}`)).toBe(true);
    expect(objects.has(`${PREVIEW_ZIP_BUCKET}/${snap2.path}`)).toBe(true);
    expect(objects.has(`${PREVIEW_ZIP_BUCKET}/${snap3.path}`)).toBe(true);

    // Prune mantendo apenas ver_0002 e ver_0003
    const prunedCount = await prunePreviewVersionArchives({
      clientId: "tenant-v",
      leadId: 77,
      keepPaths: [snap2.path!, snap3.path!],
      supabase,
    });
    expect(prunedCount).toBe(1);
    expect(objects.has(`${PREVIEW_ZIP_BUCKET}/${snap1.path}`)).toBe(false);
    expect(objects.has(`${PREVIEW_ZIP_BUCKET}/${snap2.path}`)).toBe(true);
    expect(objects.has(`${PREVIEW_ZIP_BUCKET}/${snap3.path}`)).toBe(true);

    // Cross-tenant sourceArchivePath e falha sem origem
    const blockedCopy = await savePreviewVersionArchive({
      clientId: "tenant-v",
      leadId: 77,
      versionId: "ver_bad1",
      sourceArchivePath: "tenant-outro/lead-77/v1-1.zip",
      supabase,
    });
    expect(blockedCopy.ok).toBe(false);

    const noSource = await savePreviewVersionArchive({
      clientId: "tenant-v",
      leadId: 77,
      versionId: "ver_bad2",
      supabase,
    });
    expect(noSource.ok).toBe(false);
  });
});

describe("preview-tracking: updateTrackedPreviewTarget preserva métricas, estende TTL e bloqueia cross-tenant/SSRF", () => {
  beforeEach(() => {
    trackingStore.appSettings.clear();
    trackingStore.leads.length = 0;
    trackingStore.contacts.length = 0;
    process.env.NEXT_PUBLIC_APP_URL = "https://painel.seudominio.com.br";
  });

  it("atualiza targetUrl preservando openCount, dwellMs, firstOpenedAt e bloqueia cross-tenant e IP privado", async () => {
    const createdAt = new Date("2026-12-10T10:00:00.000Z");
    const created = await createTrackedPreviewUrl({
      clientId: "tenant-track-1",
      targetUrl: "https://site-v1.vercel.app",
      remoteJid: "5511999990000@s.whatsapp.net",
      leadId: 55,
      leadName: "Café Central",
      ttlHours: 72,
      watermarkEnabled: true,
      watermarkText: "PRÉVIA V1",
      reactivationPhone: "5511988887777",
      now: createdAt,
    });

    expect(created.tracked).toBe(true);
    expect(created.token).toBeTruthy();
    const token = created.token!;

    // Simula aberturas e tempo na página
    const open1Ms = Date.parse("2026-12-10T11:00:00.000Z");
    const open2Ms = Date.parse("2026-12-10T12:00:00.000Z");
    await recordPreviewOpen(token, open1Ms);
    await recordPreviewOpen(token, open2Ms);
    await recordPreviewDwell(token, 42_500, open2Ms + 42_500);

    const beforeUpdate = await getPreviewTrackRecord(token);
    expect(beforeUpdate?.openCount).toBe(2);
    expect(beforeUpdate?.dwellMs).toBe(42_500);
    expect(beforeUpdate?.firstOpenedAt).toBe(new Date(open1Ms).toISOString());

    // Bloqueia cross-tenant
    const crossTenant = await updateTrackedPreviewTarget({
      token,
      clientId: "tenant-intruder",
      newTargetUrl: "https://site-v2.vercel.app",
    });
    expect(crossTenant.ok).toBe(false);
    expect((await getPreviewTrackRecord(token))?.targetUrl).toBe("https://site-v1.vercel.app");

    // Bloqueia URL privada (127.0.0.1)
    const ssrfAttempt = await updateTrackedPreviewTarget({
      token,
      clientId: "tenant-track-1",
      newTargetUrl: "http://127.0.0.1:8080/admin",
    });
    expect(ssrfAttempt.ok).toBe(false);
    expect((await getPreviewTrackRecord(token))?.targetUrl).toBe("https://site-v1.vercel.app");

    // Atualiza targetUrl para v2 mantendo métricas e estendendo TTL
    const updateNow = new Date("2026-12-12T10:00:00.000Z");
    const updated = await updateTrackedPreviewTarget({
      token,
      clientId: "tenant-track-1",
      newTargetUrl: "https://site-v2.vercel.app",
      refreshTtl: true,
      now: updateNow,
    });

    expect(updated.ok).toBe(true);
    expect(updated.record?.targetUrl).toBe("https://site-v2.vercel.app");
    expect(updated.record?.token).toBe(token);
    expect(updated.record?.openCount).toBe(2);
    expect(updated.record?.dwellMs).toBe(42_500);
    expect(updated.record?.firstOpenedAt).toBe(new Date(open1Ms).toISOString());
    expect(updated.record?.lastOpenedAt).toBe(new Date(open2Ms).toISOString());
    expect(updated.record?.lastNotifiedAt).toBe(new Date(open2Ms).toISOString());
    expect(updated.record?.createdAt).toBe(createdAt.toISOString());
    expect(updated.record?.leadId).toBe(55);
    expect(updated.record?.remoteJid).toBe("5511999990000@s.whatsapp.net");
    expect(updated.record?.watermarkEnabled).toBe(true);
    expect(updated.record?.watermarkText).toBe("PRÉVIA V1");
    expect(updated.record?.reactivationPhone).toBe("5511988887777");
    expect(updated.record?.expiresAt).toBe(
      new Date(updateNow.getTime() + 72 * 60 * 60 * 1000).toISOString()
    );
  });
});

describe("vercel-deployer: bloqueio explícito de dotfiles em deploy e ZIP offline", () => {
  let tmpDir = "";

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "vd-dotfile-hygiene-"));
  });

  afterEach(async () => {
    if (tmpDir) {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("nunca inclui .qa-edit-desktop.png, .qa-edit-mobile.png, .impeccable/ ou .opencode/ em deploy ou ZIP", async () => {
    expect(DEPLOY_BLOCKED_FILENAMES.has(".qa-edit-desktop.png")).toBe(true);
    expect(DEPLOY_BLOCKED_FILENAMES.has(".qa-edit-mobile.png")).toBe(true);
    expect(DEPLOY_BLOCKED_DIRS.has(".impeccable")).toBe(true);
    expect(DEPLOY_BLOCKED_DIRS.has(".opencode")).toBe(true);

    expect(isAllowedDeployRelativePath(".qa-edit-desktop.png")).toBe(false);
    expect(isAllowedDeployRelativePath(".qa-edit-mobile.png")).toBe(false);
    expect(isAllowedDeployRelativePath(".impeccable/tokens.json")).toBe(false);
    expect(isAllowedDeployRelativePath(".opencode/agent.json")).toBe(false);
    expect(isAllowedDeployRelativePath("index.html")).toBe(true);

    await fs.mkdir(path.join(tmpDir, ".impeccable"), { recursive: true });
    await fs.mkdir(path.join(tmpDir, ".opencode"), { recursive: true });
    await fs.mkdir(path.join(tmpDir, "fotos"), { recursive: true });

    await fs.writeFile(path.join(tmpDir, "index.html"), buildSampleHtml("Higiene"), "utf-8");
    await fs.writeFile(path.join(tmpDir, "fotos", "foto-01.jpg"), Buffer.from("ok-jpg"));
    await fs.writeFile(path.join(tmpDir, ".qa-edit-desktop.png"), Buffer.from("qa-desk"));
    await fs.writeFile(path.join(tmpDir, ".qa-edit-mobile.png"), Buffer.from("qa-mob"));
    await fs.writeFile(path.join(tmpDir, ".impeccable", "state.json"), "{}", "utf-8");
    await fs.writeFile(path.join(tmpDir, ".opencode", "config.json"), "{}", "utf-8");

    const deployFiles = await collectFilesForDeploy(tmpDir, "preview");
    expect(deployFiles.map((f) => f.file).sort()).toEqual([
      "fotos/foto-01.jpg",
      "index.html",
      "vercel.json",
    ]);

    const offlineZip = await buildOfflinePreviewZipBuffer(tmpDir, { leadName: "Higiene" });
    const loaded = await JSZip.loadAsync(offlineZip.buffer);
    expect(Object.keys(loaded.files).filter((k) => !loaded.files[k].dir).sort()).toEqual([
      "LEIA-ME.txt",
      "fotos/foto-01.jpg",
      "index.html",
    ]);
  });
});
