import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildEditRefBundleStoragePath,
  deleteEditReferenceImagesBundle,
  detectSafeRasterImageFormat,
  isSafeEditRefBundlePath,
  materializeEditReferenceImagesToWorkspace,
  parseEditReferenceImagesInput,
  uploadEditReferenceImagesBundle,
} from "../edit-reference-images";
import { buildEditPrompt, buildOpenCodeRunArgs } from "../opencode-runner";
import { isAllowedDeployRelativePath } from "../vercel-deployer";
import { resetPreviewZipBucketCacheForTests } from "../preview-archive";

// 1x1 PNG mínimo válido
const SAMPLE_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
const SAMPLE_PNG_DATA_URL = `data:image/png;base64,${SAMPLE_PNG_BASE64}`;
const SAMPLE_JPEG_BYTES = Buffer.from([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0xff, 0xd9,
]);
const SAMPLE_WEBP_BYTES = Buffer.from([
  0x52, 0x49, 0x46, 0x46, 0x14, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x20,
]);

const tempDirs: string[] = [];

afterEach(async () => {
  resetPreviewZipBucketCacheForTests();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  }
});

describe("edit-reference-images — validação, Storage privado, isolamento e OpenCode", () => {
  it("valida magic bytes reais (PNG, JPEG, WebP) e bloqueia SVG/HTML/falsificados", () => {
    expect(detectSafeRasterImageFormat(Buffer.from(SAMPLE_PNG_BASE64, "base64"))).toEqual({
      mime: "image/png",
      ext: ".png",
    });
    expect(detectSafeRasterImageFormat(SAMPLE_JPEG_BYTES)).toEqual({
      mime: "image/jpeg",
      ext: ".jpg",
    });
    expect(detectSafeRasterImageFormat(SAMPLE_WEBP_BYTES)).toEqual({
      mime: "image/webp",
      ext: ".webp",
    });

    // SVG disfarçado como PNG deve ser rejeitado
    const fakeSvgDataUrl = `data:image/png;base64,${Buffer.from("<svg><script>alert(1)</script></svg>").toString("base64")}`;
    const parsedFake = parseEditReferenceImagesInput([{ name: "evil.png", dataUrl: fakeSvgDataUrl }]);
    expect(parsedFake.ok).toBe(false);

    // SVG explícito rejeitado
    const svgDataUrl = `data:image/svg+xml;base64,${Buffer.from("<svg></svg>").toString("base64")}`;
    expect(parseEditReferenceImagesInput([{ name: "x.svg", dataUrl: svgDataUrl }]).ok).toBe(false);

    // Máximo 3 imagens
    const four = Array.from({ length: 4 }, (_, i) => ({
      name: `ref-${i + 1}.png`,
      dataUrl: SAMPLE_PNG_DATA_URL,
    }));
    const parsedFour = parseEditReferenceImagesInput(four);
    expect(parsedFour.ok).toBe(false);

    // 2 imagens válidas passam com nome sanitizado
    const parsedOk = parseEditReferenceImagesInput([
      { name: "../../print-header.png", dataUrl: SAMPLE_PNG_DATA_URL },
      { name: "layout-ref.webp", dataUrl: `data:image/webp;base64,${SAMPLE_WEBP_BYTES.toString("base64")}` },
    ]);
    expect(parsedOk.ok).toBe(true);
    if (parsedOk.ok) {
      expect(parsedOk.images).toHaveLength(2);
      expect(parsedOk.images[0].mime).toBe("image/png");
      expect(parsedOk.images[0].label).not.toContain("/");
      expect(parsedOk.images[1].mime).toBe("image/webp");
    }
  });

  it("impõe isolamento multi-tenant rigoroso em isSafeEditRefBundlePath", () => {
    const valid = buildEditRefBundleStoragePath("tenant-a", 42, "run-abc-1234");
    expect(valid).toBe("tenant-a/lead-42/edit-refs/edit-ref-run-abc-1234.zip");
    expect(isSafeEditRefBundlePath(valid, "tenant-a", 42)).toBe(true);
    expect(isSafeEditRefBundlePath(valid, "tenant-b", 42)).toBe(false);
    expect(isSafeEditRefBundlePath(valid, "tenant-a", 99)).toBe(false);
    expect(isSafeEditRefBundlePath("tenant-a/lead-42/edit-refs/../site.zip", "tenant-a", 42)).toBe(false);
  });

  it("faz upload -> materialização em .impeccable/edit-refs (bloqueado no deploy/ZIP) -> remoção", async () => {
    const store = new Map<string, Buffer>();
    const fakeSupabase = {
      storage: {
        getBucket: vi.fn().mockResolvedValue({ data: { id: "site-previews-zips" }, error: null }),
        createBucket: vi.fn().mockResolvedValue({ error: null }),
        from: vi.fn(() => ({
          upload: vi.fn(async (p: string, buf: Buffer) => {
            store.set(p, Buffer.from(buf));
            return { error: null };
          }),
          download: vi.fn(async (p: string) => {
            const buf = store.get(p);
            if (!buf) return { data: null, error: { message: "not found" } };
            return { data: buf, error: null };
          }),
          remove: vi.fn(async (paths: string[]) => {
            for (const p of paths) store.delete(p);
            return { error: null };
          }),
        })),
      },
    } as unknown as Parameters<typeof uploadEditReferenceImagesBundle>[0]["supabase"];

    const parsed = parseEditReferenceImagesInput([
      { name: "print-hero.png", dataUrl: SAMPLE_PNG_DATA_URL },
      { name: "estilo-card.jpg", dataUrl: `data:image/jpeg;base64,${SAMPLE_JPEG_BYTES.toString("base64")}` },
    ]);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    const up = await uploadEditReferenceImagesBundle({
      clientId: "tenant-1",
      leadId: 77,
      runId: "run_test_001",
      images: parsed.images,
      supabase: fakeSupabase,
    });
    expect(up.ok).toBe(true);
    expect(up.count).toBe(2);
    expect(up.bundlePath).toBe("tenant-1/lead-77/edit-refs/edit-ref-run_test_001.zip");

    const ws = await fs.mkdtemp(path.join(os.tmpdir(), "edit-refs-test-"));
    tempDirs.push(ws);

    const mat = await materializeEditReferenceImagesToWorkspace({
      clientId: "tenant-1",
      leadId: 77,
      bundlePath: up.bundlePath!,
      workspaceDir: ws,
      supabase: fakeSupabase,
    });

    expect(mat.relativePaths).toEqual([
      ".impeccable/edit-refs/ref-1.png",
      ".impeccable/edit-refs/ref-2.jpg",
    ]);
    expect(mat.labels).toEqual(["print-hero.png", "estilo-card.jpg"]);

    // Garantia estrita da Opção 1: NENHUMA referência visual pode passar no filtro de deploy/ZIP
    for (const rel of mat.relativePaths) {
      expect(isAllowedDeployRelativePath(rel)).toBe(false);
      expect(isAllowedDeployRelativePath(rel, { excludeVercelJson: true })).toBe(false);
      const stat = await fs.stat(path.join(ws, rel));
      expect(stat.isFile()).toBe(true);
    }

    // Limpeza no Storage privado
    const removed = await deleteEditReferenceImagesBundle({
      clientId: "tenant-1",
      leadId: 77,
      bundlePath: up.bundlePath!,
      supabase: fakeSupabase,
    });
    expect(removed).toBe(true);
    expect(store.size).toBe(0);
  });

  it("prioriza até 3 referências do operador + até 2 prints atuais no OpenCode e explica a regra no prompt", () => {
    const args = buildOpenCodeRunArgs({
      mode: "edit",
      attachments: {
        docFiles: [],
        imageFiles: [],
        contactSheetsCount: 0,
        individualPhotosCount: 0,
        hasCatalog: false,
      },
      workspaceDir: "/tmp/ws-edit",
      editReferenceImages: [
        ".impeccable/edit-refs/ref-1.png",
        ".impeccable/edit-refs/ref-2.jpg",
        ".impeccable/edit-refs/ref-3.webp",
        ".impeccable/edit-refs/ref-4.png", // ignorado (teto 3)
      ],
      editScreenshots: [".qa-edit-desktop.png", ".qa-edit-mobile.png"],
    });

    const fPairs: string[] = [];
    for (let i = 0; i < args.length; i++) {
      if (args[i] === "-f" && args[i + 1]) {
        fPairs.push(args[i + 1]);
      }
    }

    expect(fPairs).toEqual([
      "PROMPT.md",
      ".impeccable/edit-refs/ref-1.png",
      ".impeccable/edit-refs/ref-2.jpg",
      ".impeccable/edit-refs/ref-3.webp",
      ".qa-edit-desktop.png",
      ".qa-edit-mobile.png",
    ]);

    const prompt = buildEditPrompt({
      leadName: "Clínica Sorriso",
      instruction: "Corrija o desalinhamento mostrado no print",
      command: "fix",
      scope: "mobile",
      hasVisualScreenshots: true,
      referenceImageFiles: [".impeccable/edit-refs/ref-1.png"],
      screenshotFiles: [".qa-edit-mobile.png"],
    });

    expect(prompt).toContain("REFERÊNCIAS VISUAIS ENVIADAS PELO OPERADOR");
    expect(prompt).toContain(".impeccable/edit-refs/ref-1.png");
    expect(prompt).toContain("PROIBIDO");
    expect(prompt).toContain("PRINTS DO SITE ATUAL** (.qa-edit-mobile.png)");
  });
});
