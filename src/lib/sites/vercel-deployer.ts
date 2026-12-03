import crypto from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";

export type VercelBuildStage = "preview" | "production";

export interface VercelDeployOptions {
  workspaceDir: string;
  projectName: string;
  clientId?: string;
  leadId?: string | number;
  token?: string;
  teamId?: string;
  buildStage?: VercelBuildStage;
}

export interface VercelDeployResult {
  success: boolean;
  url?: string;
  targetUrl?: string;
  deploymentId?: string;
  projectName?: string;
  buildStage?: VercelBuildStage;
  error?: string;
}

export interface VercelDeleteOptions {
  token?: string;
  teamId?: string;
}

export interface VercelDeleteResult {
  success: boolean;
  deploymentDeleted: boolean;
  projectDeleted: boolean;
  error?: string;
}

interface CollectedFileEntry {
  file: string;
  buffer: Buffer;
  sha: string;
  size: number;
}

interface VercelDeploymentApiResponse {
  id?: string;
  url?: string;
  readyState?: string;
}

const DEPLOY_BINARY_EXTENSIONS = new Set([
  ".jpg",
  ".jpeg",
  ".png",
  ".webp",
  ".gif",
  ".ico",
  ".woff",
  ".woff2",
  ".ttf",
  ".otf",
]);

const DEPLOY_TEXT_EXTENSIONS = new Set([
  ".html",
  ".css",
  ".js",
  ".mjs",
  ".json",
  ".svg",
  ".webmanifest",
]);

const REFERENCE_SCAN_EXTENSIONS = new Set([".html", ".css", ".js", ".mjs"]);

const DEPLOY_BLOCKED_FILENAMES = new Set([
  "opencode.json",
  "informacoes-do-negocio.txt",
  "fotos-catalogo.json",
  "prompt.md",
  "agents.md",
  "product.md",
  "design.md",
]);

const DEPLOY_BLOCKED_DIRS = new Set(["node_modules", "contact-sheets"]);

const UPLOAD_CONCURRENCY = 4;
const MAX_UPLOAD_RETRIES = 3;

function getErrorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err ?? "");
}

function sha1Hex(buffer: Buffer): string {
  return crypto.createHash("sha1").update(buffer).digest("hex");
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function parseRetryAfterMs(headerValue: string | null): number | null {
  if (!headerValue) return null;
  const seconds = Number(headerValue);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.min(10_000, Math.max(50, Math.round(seconds * 1000)));
  }
  return null;
}

interface RawWorkspaceFile {
  relPath: string;
  isBinary: boolean;
  ext: string;
  fullPath: string;
}

async function listAllowedWorkspaceFiles(
  dir: string,
  baseDir: string
): Promise<RawWorkspaceFile[]> {
  const result: RawWorkspaceFile[] = [];
  const entries = await fs.readdir(dir, { withFileTypes: true });

  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    const relPath = path.relative(baseDir, fullPath).replace(/\\/g, "/");
    const lowerName = entry.name.toLowerCase();

    if (
      entry.name.startsWith(".") ||
      DEPLOY_BLOCKED_DIRS.has(lowerName) ||
      DEPLOY_BLOCKED_FILENAMES.has(lowerName)
    ) {
      continue;
    }

    if (entry.isDirectory()) {
      const nested = await listAllowedWorkspaceFiles(fullPath, baseDir);
      result.push(...nested);
      continue;
    }

    const ext = path.extname(entry.name).toLowerCase();
    const isBinary = DEPLOY_BINARY_EXTENSIONS.has(ext);
    const isText = DEPLOY_TEXT_EXTENSIONS.has(ext);
    if (!isBinary && !isText) {
      continue;
    }

    result.push({ relPath, isBinary, ext, fullPath });
  }

  return result;
}

function buildPreviewNoindexVercelJson(existingJsonRaw?: string): string {
  const noindexRule = {
    source: "/(.*)",
    headers: [
      {
        key: "X-Robots-Tag",
        value: "noindex, nofollow",
      },
    ],
  };

  if (existingJsonRaw) {
    try {
      const parsed = JSON.parse(existingJsonRaw) as Record<string, unknown>;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const existingHeaders = Array.isArray(parsed.headers)
          ? (parsed.headers as Array<{
              source?: unknown;
              headers?: Array<{ key?: unknown; value?: unknown }>;
            }>)
          : [];
        const hasNoindex = existingHeaders.some(
          (rule) =>
            Array.isArray(rule?.headers) &&
            rule.headers.some(
              (h) =>
                String(h?.key || "").toLowerCase() === "x-robots-tag" &&
                String(h?.value || "").toLowerCase().includes("noindex")
            )
        );
        if (hasNoindex) {
          return JSON.stringify(parsed, null, 2);
        }
        return JSON.stringify(
          {
            ...parsed,
            headers: [...existingHeaders, noindexRule],
          },
          null,
          2
        );
      }
    } catch {
      // fallback para vercel.json limpo com noindex
    }
  }

  return JSON.stringify({ headers: [noindexRule] }, null, 2);
}

/**
 * Lê recursivamente os arquivos do workspace, escaneia referências a `fotos/*`
 * em `.html`, `.css` e `.js`/`.mjs`, calcula SHA-1 + size e injeta `vercel.json`
 * com `X-Robots-Tag: noindex, nofollow` quando `buildStage === "preview"`.
 */
async function collectFilesForDeploy(
  workspaceDir: string,
  buildStage?: VercelBuildStage
): Promise<CollectedFileEntry[]> {
  const rawFiles = await listAllowedWorkspaceFiles(workspaceDir, workspaceDir);
  const textCache = new Map<string, string>();
  const referenceChunks: string[] = [];

  for (const item of rawFiles) {
    if (!item.isBinary) {
      const content = await fs.readFile(item.fullPath, "utf-8");
      textCache.set(item.relPath, content);
      if (REFERENCE_SCAN_EXTENSIONS.has(item.ext)) {
        referenceChunks.push(content);
      }
    }
  }

  const referenceCorpus = referenceChunks.join("\n");
  const collected: CollectedFileEntry[] = [];

  for (const item of rawFiles) {
    if (item.relPath.startsWith("fotos/") && referenceCorpus) {
      const fileName = path.basename(item.relPath);
      if (!referenceCorpus.includes(item.relPath) && !referenceCorpus.includes(fileName)) {
        continue;
      }
    }

    const buffer = item.isBinary
      ? await fs.readFile(item.fullPath)
      : Buffer.from(textCache.get(item.relPath) ?? "", "utf-8");

    collected.push({
      file: item.relPath,
      buffer,
      sha: sha1Hex(buffer),
      size: buffer.byteLength,
    });
  }

  if (buildStage === "preview") {
    const existingIdx = collected.findIndex((f) => f.file === "vercel.json");
    const existingRaw = existingIdx >= 0 ? textCache.get("vercel.json") : undefined;
    const vercelJsonText = buildPreviewNoindexVercelJson(existingRaw);
    const vercelJsonBuf = Buffer.from(vercelJsonText, "utf-8");
    const entry: CollectedFileEntry = {
      file: "vercel.json",
      buffer: vercelJsonBuf,
      sha: sha1Hex(vercelJsonBuf),
      size: vercelJsonBuf.byteLength,
    };
    if (existingIdx >= 0) {
      collected[existingIdx] = entry;
    } else {
      collected.push(entry);
    }
  }

  return collected;
}

async function uploadSingleFileWithRetry(
  entry: CollectedFileEntry,
  token: string,
  query: string
): Promise<void> {
  const endpoint = `https://api.vercel.com/v2/files${query}`;
  const baseBackoffMs = process.env.NODE_ENV === "test" ? 25 : 400;

  for (let attempt = 0; attempt <= MAX_UPLOAD_RETRIES; attempt++) {
    try {
      const res = await fetch(endpoint, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/octet-stream",
          "x-vercel-digest": entry.sha,
          "Content-Length": String(entry.size),
        },
        body: new Uint8Array(entry.buffer),
      });

      if (res.ok) return;

      const retryable = res.status === 429 || res.status >= 500;
      if (!retryable || attempt === MAX_UPLOAD_RETRIES) {
        const errText = await res.text().catch(() => "");
        throw new Error(
          `Falha no upload POST /v2/files (${entry.file}) HTTP ${res.status}: ${errText.slice(0, 200)}`
        );
      }

      const retryAfter = parseRetryAfterMs(res.headers.get("retry-after"));
      const delayMs = retryAfter ?? baseBackoffMs * 2 ** attempt;
      await sleep(delayMs);
    } catch (err: unknown) {
      if (attempt === MAX_UPLOAD_RETRIES) {
        throw err;
      }
      await sleep(baseBackoffMs * 2 ** attempt);
    }
  }
}

async function uploadDeduplicatedFiles(
  entries: CollectedFileEntry[],
  token: string,
  query: string
): Promise<void> {
  const uniqueBySha = new Map<string, CollectedFileEntry>();
  for (const entry of entries) {
    if (!uniqueBySha.has(entry.sha)) {
      uniqueBySha.set(entry.sha, entry);
    }
  }

  const queue = Array.from(uniqueBySha.values());
  let cursor = 0;
  const workerCount = Math.min(UPLOAD_CONCURRENCY, queue.length);

  const workers = Array.from({ length: workerCount }, async () => {
    while (cursor < queue.length) {
      const idx = cursor++;
      const item = queue[idx];
      if (item) {
        await uploadSingleFileWithRetry(item, token, query);
      }
    }
  });

  await Promise.all(workers);
}

/**
 * Normaliza o nome do projeto para o padrão da Vercel (letras minúsculas, números e hífens).
 */
export function sanitizeVercelProjectName(name: string): string {
  return (
    name
      .toLowerCase()
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 50) || "preview-site"
  );
}

/**
 * Realiza o deploy do workspace via fluxo oficial de 2 passos da Vercel:
 * 1) Upload binário deduplicado via `POST /v2/files` com `x-vercel-digest` (SHA-1)
 * 2) Criação do deployment via `POST /v13/deployments` referenciando `{ file, sha, size }`
 */
export async function deployToVercel(
  optsOrDir: VercelDeployOptions | string,
  maybeProjectName?: string
): Promise<VercelDeployResult> {
  const opts: VercelDeployOptions =
    typeof optsOrDir === "string"
      ? { workspaceDir: optsOrDir, projectName: maybeProjectName || "preview-site" }
      : optsOrDir;

  const { workspaceDir, projectName } = opts;
  const effectiveBuildStage: VercelBuildStage =
    opts.buildStage === "production" ? "production" : "preview";
  const token = opts.token || process.env.VERCEL_TOKEN;
  const teamId = opts.teamId || process.env.VERCEL_TEAM_ID;

  if (!token) {
    return {
      success: false,
      error: "VERCEL_TOKEN não configurado nas variáveis de ambiente.",
    };
  }

  try {
    const files = await collectFilesForDeploy(workspaceDir, opts.buildStage);

    if (files.length === 0 || !files.some((f) => f.file === "index.html")) {
      return {
        success: false,
        error: "index.html não encontrado no workspace para deploy.",
      };
    }

    const baseSlug = sanitizeVercelProjectName(projectName);
    const tenantTag = opts.clientId ? sanitizeVercelProjectName(opts.clientId).slice(0, 8) : "";
    const leadTag =
      opts.leadId !== undefined && opts.leadId !== null
        ? `l${String(opts.leadId).replace(/[^a-z0-9]/gi, "").slice(0, 12)}`
        : "";
    const safeName = sanitizeVercelProjectName(
      [baseSlug.slice(0, 28), tenantTag, leadTag].filter(Boolean).join("-")
    );
    const query = teamId ? `?teamId=${encodeURIComponent(teamId)}` : "";

    // Passo 1: Upload binário deduplicado via POST /v2/files (SHA-1)
    await uploadDeduplicatedFiles(files, token, query);

    // Passo 2: Criação do deployment via POST /v13/deployments referenciando { file, sha, size }
    const endpoint = `https://api.vercel.com/v13/deployments${query}`;
    const body = {
      name: safeName,
      files: files.map((f) => ({
        file: f.file,
        sha: f.sha,
        size: f.size,
      })),
      projectSettings: {
        framework: null,
      },
    };

    const res = await fetch(endpoint, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
    });

    if (!res.ok) {
      const errText = await res.text();
      return {
        success: false,
        error: `Erro HTTP ${res.status} da Vercel API: ${errText.slice(0, 300)}`,
      };
    }

    const deployData = (await res.json()) as VercelDeploymentApiResponse;
    const deploymentId = deployData.id;
    let finalUrl = deployData.url ? `https://${deployData.url}` : undefined;

    // Garante que a prévia seja pública desativando proteção SSO/senha no projeto Vercel
    try {
      await fetch(`https://api.vercel.com/v9/projects/${safeName}${query}`, {
        method: "PATCH",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          ssoProtection: null,
          passwordProtection: null,
        }),
      });
    } catch {
      // best-effort
    }

    // Se a Vercel retornou BUILDING/INITIALIZING, faz polling curto até ficar READY
    if (deployData.readyState && deployData.readyState !== "READY" && deploymentId) {
      for (let i = 0; i < 5; i++) {
        await sleep(2000);
        try {
          const checkRes = await fetch(
            `https://api.vercel.com/v13/deployments/${deploymentId}${query}`,
            {
              headers: { Authorization: `Bearer ${token}` },
            }
          );
          if (checkRes.ok) {
            const checkData = (await checkRes.json()) as VercelDeploymentApiResponse;
            if (checkData.readyState === "READY") {
              finalUrl = `https://${checkData.url || deployData.url}`;
              break;
            }
          }
        } catch {
          // ignora falha de polling
        }
      }
    }

    return {
      success: true,
      url: finalUrl,
      targetUrl: finalUrl,
      deploymentId,
      projectName: safeName,
      buildStage: effectiveBuildStage,
    };
  } catch (err: unknown) {
    return {
      success: false,
      error: `Exceção durante deploy Vercel: ${getErrorMessage(err)}`,
    };
  }
}

/**
 * Remove deployment (`DELETE /v13/deployments/{id}`) e projeto (`DELETE /v9/projects/{name}`) na Vercel.
 * Tolerante a HTTP 404 (recurso já removido).
 */
export async function deleteVercelDeploymentAndProject(
  deploymentId?: string | null,
  projectName?: string | null,
  opts?: VercelDeleteOptions
): Promise<VercelDeleteResult> {
  const token = opts?.token || process.env.VERCEL_TOKEN;
  const teamId = opts?.teamId || process.env.VERCEL_TEAM_ID;

  if (!token) {
    return {
      success: false,
      deploymentDeleted: false,
      projectDeleted: false,
      error: "VERCEL_TOKEN não configurado nas variáveis de ambiente.",
    };
  }

  const query = teamId ? `?teamId=${encodeURIComponent(teamId)}` : "";
  const cleanDepId = typeof deploymentId === "string" ? deploymentId.trim() : "";
  const cleanProjName = typeof projectName === "string" ? projectName.trim() : "";

  let deploymentDeleted = !cleanDepId;
  let projectDeleted = !cleanProjName;
  const errors: string[] = [];

  if (cleanDepId) {
    try {
      const res = await fetch(
        `https://api.vercel.com/v13/deployments/${encodeURIComponent(cleanDepId)}${query}`,
        {
          method: "DELETE",
          headers: { Authorization: `Bearer ${token}` },
        }
      );
      if (res.ok || res.status === 404) {
        deploymentDeleted = true;
      } else {
        const txt = await res.text().catch(() => "");
        errors.push(`DELETE /v13/deployments/${cleanDepId} HTTP ${res.status}: ${txt.slice(0, 180)}`);
      }
    } catch (err: unknown) {
      errors.push(`DELETE deployment falhou: ${getErrorMessage(err)}`);
    }
  }

  if (cleanProjName) {
    try {
      const res = await fetch(
        `https://api.vercel.com/v9/projects/${encodeURIComponent(cleanProjName)}${query}`,
        {
          method: "DELETE",
          headers: { Authorization: `Bearer ${token}` },
        }
      );
      if (res.ok || res.status === 404) {
        projectDeleted = true;
      } else {
        const txt = await res.text().catch(() => "");
        errors.push(`DELETE /v9/projects/${cleanProjName} HTTP ${res.status}: ${txt.slice(0, 180)}`);
      }
    } catch (err: unknown) {
      errors.push(`DELETE project falhou: ${getErrorMessage(err)}`);
    }
  }

  return {
    success: deploymentDeleted && projectDeleted,
    deploymentDeleted,
    projectDeleted,
    ...(errors.length > 0 ? { error: errors.join(" | ") } : {}),
  };
}
