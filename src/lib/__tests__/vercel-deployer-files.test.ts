import crypto from "node:crypto";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  deleteVercelDeploymentAndProject,
  deployToVercel,
} from "../sites/vercel-deployer";

function sha1(buf: Buffer | string): string {
  return crypto.createHash("sha1").update(buf).digest("hex");
}

describe("Vercel Deployer: POST /v2/files SHA-1, noindex preview & DELETE takedown", () => {
  const originalFetch = globalThis.fetch;
  let tmpDir = "";

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "vercel-files-test-"));
  });

  afterEach(async () => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
    if (tmpDir) {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("sobe arquivos deduplicados via POST /v2/files (SHA-1), inclui fotos de html/css/js e injeta vercel.json noindex em preview", async () => {
    await fs.mkdir(path.join(tmpDir, "fotos"), { recursive: true });
    await fs.mkdir(path.join(tmpDir, "contact-sheets"), { recursive: true });

    const html = `<!doctype html><html><head><link rel="stylesheet" href="styles.css"></head><body><img src="fotos/foto-01.jpg"><script src="app.js"></script></body></html>`;
    const css = `.hero { background-image: url("fotos/foto-02.jpg"); }`;
    const js = `const gallery = ["fotos/foto-03.jpg", "fotos/foto-dup.jpg"];`;
    const img1 = Buffer.from("jpeg-binary-content-01");
    const img2 = Buffer.from("jpeg-binary-content-02");
    const img3 = Buffer.from("jpeg-binary-content-03");
    const imgDup = Buffer.from("jpeg-binary-content-03"); // mesmo SHA-1 de img3 -> upload único em /v2/files
    const unusedImg = Buffer.from("unused-photo-bytes");

    await fs.writeFile(path.join(tmpDir, "index.html"), html, "utf-8");
    await fs.writeFile(path.join(tmpDir, "styles.css"), css, "utf-8");
    await fs.writeFile(path.join(tmpDir, "app.js"), js, "utf-8");
    await fs.writeFile(path.join(tmpDir, "fotos", "foto-01.jpg"), img1);
    await fs.writeFile(path.join(tmpDir, "fotos", "foto-02.jpg"), img2);
    await fs.writeFile(path.join(tmpDir, "fotos", "foto-03.jpg"), img3);
    await fs.writeFile(path.join(tmpDir, "fotos", "foto-dup.jpg"), imgDup);
    await fs.writeFile(path.join(tmpDir, "fotos", "foto-nao-usada.jpg"), unusedImg);
    await fs.writeFile(path.join(tmpDir, "FOTOS-CATALOGO.json"), "{}", "utf-8");
    await fs.writeFile(path.join(tmpDir, "contact-sheets", "contact-sheet-01.png"), Buffer.from("sheet"));

    const uploadedDigests: string[] = [];
    let deploymentPayload: {
      name?: string;
      files?: Array<{ file: string; sha: string; size: number; data?: string }>;
    } | null = null;
    let uploadedVercelJsonContent = "";

    let retryOnce = true;
    globalThis.fetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const urlStr = String(url);
      if (urlStr.includes("/v2/files")) {
        const headers = new Headers(init?.headers);
        const digest = headers.get("x-vercel-digest") || "";
        expect(headers.get("content-type")).toBe("application/octet-stream");

        // Simula 429 uma vez para provar retry
        if (retryOnce && digest === sha1(img1)) {
          retryOnce = false;
          return new Response("rate limited", { status: 429, headers: { "retry-after": "0.01" } });
        }

        uploadedDigests.push(digest);
        const bodyBytes = Buffer.from(init?.body as Uint8Array);
        if (digest === sha1(bodyBytes)) {
          const asStr = bodyBytes.toString("utf-8");
          if (asStr.includes("X-Robots-Tag")) {
            uploadedVercelJsonContent = asStr;
          }
        }
        return new Response(JSON.stringify({}), { status: 200 });
      }

      if (urlStr.includes("/v13/deployments")) {
        deploymentPayload = JSON.parse(String(init?.body || "{}")) as typeof deploymentPayload;
        return new Response(
          JSON.stringify({ id: "dpl_12345", url: "clinica-teste-t1-l9.vercel.app", readyState: "READY" }),
          { status: 200 }
        );
      }

      return new Response(JSON.stringify({}), { status: 200 });
    }) as unknown as typeof fetch;

    const result = await deployToVercel({
      workspaceDir: tmpDir,
      projectName: "Clínica Teste",
      clientId: "t1",
      leadId: 9,
      token: "tok-test",
      buildStage: "preview",
    });

    expect(result.success).toBe(true);
    expect(result.deploymentId).toBe("dpl_12345");
    expect(result.projectName).toBe("clinica-teste-t1-l9");
    expect(result.targetUrl).toBe("https://clinica-teste-t1-l9.vercel.app");
    expect(result.buildStage).toBe("preview");

    // /v13/deployments referencia { file, sha, size } sem inline data
    const filesInDeployment = deploymentPayload?.files || [];
    const fileNames = filesInDeployment.map((f) => f.file).sort();
    expect(fileNames).toEqual([
      "app.js",
      "fotos/foto-01.jpg",
      "fotos/foto-02.jpg",
      "fotos/foto-03.jpg",
      "fotos/foto-dup.jpg",
      "index.html",
      "styles.css",
      "vercel.json",
    ]);
    for (const f of filesInDeployment) {
      expect(f.data).toBeUndefined();
      expect(f.sha).toMatch(/^[a-f0-9]{40}$/);
      expect(f.size).toBeGreaterThan(0);
    }

    // Deduplicado por SHA-1 no /v2/files (foto-03 e foto-dup têm o mesmo sha1 -> 1 upload único)
    expect(uploadedDigests.filter((d) => d === sha1(img3))).toHaveLength(1);
    expect(uploadedDigests).toContain(sha1(img1));
    expect(uploadedDigests).toContain(sha1(img2));
    expect(uploadedDigests).not.toContain(sha1(unusedImg));

    // vercel.json gerado com X-Robots-Tag: noindex, nofollow
    expect(uploadedVercelJsonContent).toContain("X-Robots-Tag");
    expect(uploadedVercelJsonContent).toContain("noindex, nofollow");
  });

  it("não injeta vercel.json de noindex quando buildStage === 'production'", async () => {
    await fs.writeFile(path.join(tmpDir, "index.html"), "<html><body>Prod</body></html>", "utf-8");

    let deploymentFiles: Array<{ file: string }> = [];
    globalThis.fetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      if (String(url).includes("/v13/deployments")) {
        const parsed = JSON.parse(String(init?.body || "{}")) as { files?: Array<{ file: string }> };
        deploymentFiles = parsed.files || [];
        return new Response(JSON.stringify({ id: "dpl_prod", url: "prod-site.vercel.app", readyState: "READY" }), {
          status: 200,
        });
      }
      return new Response(JSON.stringify({}), { status: 200 });
    }) as unknown as typeof fetch;

    const result = await deployToVercel({
      workspaceDir: tmpDir,
      projectName: "Prod Site",
      token: "tok-test",
      buildStage: "production",
    });

    expect(result.success).toBe(true);
    expect(result.buildStage).toBe("production");
    expect(deploymentFiles.map((f) => f.file)).toEqual(["index.html"]);
  });

  it("deleteVercelDeploymentAndProject executa DELETE /v13/deployments/{id} e DELETE /v9/projects/{name} tolerando 404", async () => {
    const calls: Array<{ method: string; url: string }> = [];
    globalThis.fetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const urlStr = String(url);
      calls.push({ method: init?.method || "GET", url: urlStr });
      if (urlStr.includes("/v13/deployments/")) {
        return new Response("Not Found", { status: 404 });
      }
      if (urlStr.includes("/v9/projects/")) {
        return new Response(null, { status: 204 });
      }
      return new Response("", { status: 200 });
    }) as unknown as typeof fetch;

    const res = await deleteVercelDeploymentAndProject("dpl_abc", "clinica-teste-t1-l9", {
      token: "tok-test",
      teamId: "team_1",
    });

    expect(res.success).toBe(true);
    expect(res.deploymentDeleted).toBe(true);
    expect(res.projectDeleted).toBe(true);
    expect(calls).toEqual([
      { method: "DELETE", url: "https://api.vercel.com/v13/deployments/dpl_abc?teamId=team_1" },
      { method: "DELETE", url: "https://api.vercel.com/v9/projects/clinica-teste-t1-l9?teamId=team_1" },
    ]);
  });
});
