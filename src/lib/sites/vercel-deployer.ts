import crypto from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";

export type VercelBuildStage = "preview" | "production";

export type CollectFilesBuildStage = VercelBuildStage | "final";

export interface CollectFilesForDeployOptions {
  buildStage?: CollectFilesBuildStage;
}

export interface VercelApiOptions {
  token?: string;
  teamId?: string;
  timeoutMs?: number;
}

export interface VercelListedFile {
  path: string;
  uid: string;
  name: string;
}

export interface ListVercelDeploymentFilesResult {
  ok: boolean;
  status: number;
  deploymentId: string | null;
  files: VercelListedFile[];
  notFound?: boolean;
  error?: string;
}

export interface DownloadVercelDeploymentFileResult {
  ok: boolean;
  status: number;
  buffer?: Buffer;
  notFound?: boolean;
  error?: string;
}

export interface DownloadedVercelDeploymentEntry {
  file: string;
  uid: string;
  buffer: Buffer;
}

export interface DownloadVercelDeploymentFilesResult {
  ok: boolean;
  status: number;
  entries: DownloadedVercelDeploymentEntry[];
  notFound?: boolean;
  error?: string;
}

export interface VercelDeployOptions {
  workspaceDir: string;
  projectName: string;
  clientId?: string;
  leadId?: string | number;
  token?: string;
  teamId?: string;
  buildStage?: VercelBuildStage;
  pollIntervalMs?: number;
  pollMaxAttempts?: number;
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

export interface CollectedFileEntry {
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

export const DEPLOY_BLOCKED_FILENAMES = new Set([
  "opencode.json",
  "informacoes-do-negocio.txt",
  "fotos-catalogo.json",
  "prompt.md",
  "agents.md",
  "product.md",
  "design.md",
  "brand-identity.json",
  "qa-correcao.txt",
  ".qa-edit-desktop.png",
  ".qa-edit-mobile.png",
]);

export const DEPLOY_BLOCKED_DIRS = new Set([
  "node_modules",
  "contact-sheets",
  ".impeccable",
  ".opencode",
  ".git",
]);

const UPLOAD_CONCURRENCY = 4;
const VERCEL_DOWNLOAD_CONCURRENCY = 4;
const DEFAULT_VERCEL_FETCH_TIMEOUT_MS = 20_000;
const MAX_UPLOAD_RETRIES = 3;

/**
 * Valida se um caminho relativo (ex.: vindo de workspace ou da Vercel Files API)
 * é seguro e elegível para deploy/empacotamento offline.
 */
export function isAllowedDeployRelativePath(
  relPath: string,
  opts?: { excludeVercelJson?: boolean }
): boolean {
  const normalized = relPath.trim().replace(/\\/g, "/").replace(/^\/+/, "");
  if (!normalized || normalized.includes("\0")) return false;
  const segments = normalized.split("/");
  if (
    segments.some((s) => {
      const trimmed = s.trim();
      return !trimmed || trimmed === "." || trimmed === ".." || trimmed.startsWith(".");
    })
  ) {
    return false;
  }
  for (let i = 0; i < segments.length - 1; i++) {
    if (DEPLOY_BLOCKED_DIRS.has(segments[i].trim().toLowerCase())) {
      return false;
    }
  }
  const fileName = segments[segments.length - 1].trim().toLowerCase();
  if (DEPLOY_BLOCKED_FILENAMES.has(fileName)) {
    return false;
  }
  if (opts?.excludeVercelJson && fileName === "vercel.json") {
    return false;
  }
  const ext = path.extname(fileName).toLowerCase();
  return DEPLOY_BINARY_EXTENSIONS.has(ext) || DEPLOY_TEXT_EXTENSIONS.has(ext);
}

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
    if (entry.isSymbolicLink()) {
      continue;
    }
    const fullPath = path.join(dir, entry.name);
    const relPath = path.relative(baseDir, fullPath).replace(/\\/g, "/");
    const trimmedName = entry.name.trim();
    const lowerName = trimmedName.toLowerCase();

    if (
      !trimmedName ||
      trimmedName.startsWith(".") ||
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

const MAX_DYNAMIC_FOTOS_INCLUDE = 60;

function safeDecodeUriComponent(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

function decodeCorpusPercentSequences(corpus: string): string {
  return corpus.replace(/(?:%[0-9a-f]{2})+/gi, (seq) => safeDecodeUriComponent(seq));
}

export function hasDynamicFotosReference(corpus: string): boolean {
  if (!corpus) return false;
  return (
    /fotos\/[^"'`\r\n]*\$\{/i.test(corpus) ||
    /["'`][^"'`\r\n]*fotos\/["'`]\s*(?:\+|\.\s*concat\s*\()/i.test(corpus) ||
    /(?:const|let|var)\s+[a-z0-9_$]+\s*=\s*["'`]\.?\/?fotos\/["'`]/i.test(corpus)
  );
}

/**
 * Lê recursivamente os arquivos do workspace, escaneia referências a `fotos/*`
 * em `.html`, `.css` e `.js`/`.mjs` (com suporte a nomes URL-decoded e referências dinâmicas),
 * calcula SHA-1 + size e injeta `vercel.json` com `X-Robots-Tag: noindex, nofollow` quando
 * `buildStage === "preview"`. Quando `buildStage === "final"`, exclui `vercel.json`.
 */
export async function collectFilesForDeploy(
  workspaceDir: string,
  stageOrOpts?: CollectFilesBuildStage | CollectFilesForDeployOptions
): Promise<CollectedFileEntry[]> {
  const buildStage: CollectFilesBuildStage | undefined =
    typeof stageOrOpts === "string" ? stageOrOpts : stageOrOpts?.buildStage;
  const excludeVercelJson = buildStage === "final";

  const rawFiles = await listAllowedWorkspaceFiles(workspaceDir, workspaceDir);
  const textCache = new Map<string, string>();
  const referenceChunks: string[] = [];

  for (const item of rawFiles) {
    if (!isAllowedDeployRelativePath(item.relPath, { excludeVercelJson })) {
      continue;
    }
    if (!item.isBinary) {
      const content = await fs.readFile(item.fullPath, "utf-8");
      textCache.set(item.relPath, content);
      if (REFERENCE_SCAN_EXTENSIONS.has(item.ext)) {
        referenceChunks.push(content);
      }
    }
  }

  const referenceCorpus = referenceChunks.join("\n");
  const referenceCorpusLower = referenceCorpus.toLowerCase();
  const decodedReferenceCorpusLower = decodeCorpusPercentSequences(referenceCorpus).toLowerCase();
  const dynamicFotos = hasDynamicFotosReference(referenceCorpus);
  let dynamicFotosCount = 0;
  const collected: CollectedFileEntry[] = [];

  for (const item of rawFiles) {
    if (!isAllowedDeployRelativePath(item.relPath, { excludeVercelJson })) {
      continue;
    }
    if (item.relPath.startsWith("fotos/") && referenceCorpus) {
      const fileName = path.basename(item.relPath);
      const lowerRel = item.relPath.toLowerCase();
      const lowerFileName = fileName.toLowerCase();
      const encodedFileNameLower = encodeURIComponent(fileName).toLowerCase();
      const isDirectlyReferenced =
        referenceCorpusLower.includes(lowerRel) ||
        referenceCorpusLower.includes(lowerFileName) ||
        decodedReferenceCorpusLower.includes(lowerRel) ||
        decodedReferenceCorpusLower.includes(lowerFileName) ||
        referenceCorpusLower.includes(encodedFileNameLower);

      if (!isDirectlyReferenced) {
        if (
          dynamicFotos &&
          !/^contact[-_]?sheet/i.test(fileName) &&
          dynamicFotosCount < MAX_DYNAMIC_FOTOS_INCLUDE
        ) {
          dynamicFotosCount += 1;
        } else {
          continue;
        }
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
    const files = await collectFilesForDeploy(workspaceDir, effectiveBuildStage);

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

    if (deployData.readyState === "ERROR" || deployData.readyState === "CANCELED") {
      return {
        success: false,
        deploymentId,
        projectName: safeName,
        buildStage: effectiveBuildStage,
        error: `Deployment Vercel falhou com estado ${deployData.readyState}.`,
      };
    }

    // Se a Vercel retornou BUILDING/INITIALIZING, faz polling até ficar READY/ERROR/CANCELED (15 × 3s ≈ 45s)
    // e exige readyState === "READY" antes de retornar success: true.
    const pollMaxAttempts = Math.max(1, Math.floor(opts.pollMaxAttempts ?? 15));
    const pollIntervalMs = Math.max(1, Math.floor(opts.pollIntervalMs ?? 3_000));
    let finalReadyState = deployData.readyState;

    if (deployData.readyState && deployData.readyState !== "READY") {
      if (!deploymentId) {
        return {
          success: false,
          projectName: safeName,
          buildStage: effectiveBuildStage,
          error: `Deployment Vercel retornou estado ${deployData.readyState} sem deploymentId para confirmar READY.`,
        };
      }
      for (let i = 0; i < pollMaxAttempts; i++) {
        await sleep(pollIntervalMs);
        try {
          const checkRes = await fetch(
            `https://api.vercel.com/v13/deployments/${deploymentId}${query}`,
            {
              headers: { Authorization: `Bearer ${token}` },
            }
          );
          if (checkRes.ok) {
            const checkData = (await checkRes.json()) as VercelDeploymentApiResponse;
            if (checkData.readyState) {
              finalReadyState = checkData.readyState;
            }
            if (checkData.readyState === "READY") {
              finalUrl = `https://${checkData.url || deployData.url}`;
              break;
            }
            if (checkData.readyState === "ERROR" || checkData.readyState === "CANCELED") {
              return {
                success: false,
                deploymentId,
                projectName: safeName,
                buildStage: effectiveBuildStage,
                error: `Deployment Vercel falhou durante o build (${checkData.readyState}).`,
              };
            }
          }
        } catch {
          // tenta novamente na próxima iteração do polling
        }
      }

      if (finalReadyState !== "READY") {
        return {
          success: false,
          deploymentId,
          projectName: safeName,
          buildStage: effectiveBuildStage,
          error: `Deployment Vercel não atingiu readyState === "READY" após ${pollMaxAttempts} tentativa(s) (último estado: ${finalReadyState || "desconhecido"}).`,
        };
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

interface VercelRawFileTreeNode {
  name?: unknown;
  type?: unknown;
  uid?: unknown;
  children?: unknown;
}

function normalizeDeploymentIdOrUrl(deploymentIdOrUrl: string): string {
  const trimmed = String(deploymentIdOrUrl || "").trim();
  if (!trimmed) return "";
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      return parsed.hostname.toLowerCase();
    } catch {
      return trimmed.replace(/^https?:\/\//i, "").split("/")[0] || "";
    }
  }
  return trimmed.replace(/^\/+|\/+$/g, "");
}

function flattenVercelFileTree(nodes: unknown, prefix = ""): VercelListedFile[] {
  if (!Array.isArray(nodes)) return [];
  const out: VercelListedFile[] = [];

  for (const rawNode of nodes) {
    if (!rawNode || typeof rawNode !== "object") continue;
    const node = rawNode as VercelRawFileTreeNode;
    const name = typeof node.name === "string" ? node.name.trim() : "";
    const type = typeof node.type === "string" ? node.type : "";
    if (!name || name === "." || name === "..") continue;

    const fullPath = prefix ? `${prefix}/${name}` : name;
    if (type === "directory" && Array.isArray(node.children)) {
      out.push(...flattenVercelFileTree(node.children, fullPath));
    } else if (type === "file" && typeof node.uid === "string" && node.uid.trim()) {
      out.push({
        path: fullPath.replace(/\\/g, "/"),
        uid: node.uid.trim(),
        name,
      });
    }
  }

  return out;
}

function normalizeVercelRootPrefix(files: VercelListedFile[]): VercelListedFile[] {
  if (files.length === 0) return files;
  const hasRootIndex = files.some((f) => f.path.toLowerCase() === "index.html");
  if (hasRootIndex) return files;

  const hasSrcIndex = files.some((f) => f.path.toLowerCase() === "src/index.html");
  if (hasSrcIndex && files.every((f) => f.path.startsWith("src/"))) {
    return files.map((f) => ({
      ...f,
      path: f.path.slice(4),
    }));
  }

  return files;
}

/**
 * Resolve o deployment na Vercel (`GET /v13/deployments/{idOrUrl}`) e lista todos os
 * arquivos publicados (`GET /v6/deployments/{id}/files`) com timeout seguro.
 */
export async function listVercelDeploymentFiles(
  deploymentIdOrUrl: string,
  opts?: VercelApiOptions
): Promise<ListVercelDeploymentFilesResult> {
  const token = opts?.token || process.env.VERCEL_TOKEN;
  const teamId = opts?.teamId || process.env.VERCEL_TEAM_ID;
  const timeoutMs = opts?.timeoutMs ?? DEFAULT_VERCEL_FETCH_TIMEOUT_MS;

  if (!token) {
    return {
      ok: false,
      status: 500,
      deploymentId: null,
      files: [],
      error: "VERCEL_TOKEN não configurado nas variáveis de ambiente.",
    };
  }

  const normalized = normalizeDeploymentIdOrUrl(deploymentIdOrUrl);
  if (!normalized) {
    return {
      ok: false,
      status: 400,
      deploymentId: null,
      files: [],
      error: "Identificador ou URL do deployment na Vercel ausente.",
    };
  }

  const query = teamId ? `?teamId=${encodeURIComponent(teamId)}` : "";

  try {
    const depRes = await fetch(
      `https://api.vercel.com/v13/deployments/${encodeURIComponent(normalized)}${query}`,
      {
        method: "GET",
        headers: { Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(timeoutMs),
      }
    );

    if (depRes.status === 404 || depRes.status === 410) {
      return {
        ok: false,
        status: depRes.status,
        deploymentId: null,
        files: [],
        notFound: true,
        error: `Deployment não encontrado na Vercel (HTTP ${depRes.status}).`,
      };
    }

    if (!depRes.ok) {
      const errText = await depRes.text().catch(() => "");
      return {
        ok: false,
        status: depRes.status,
        deploymentId: null,
        files: [],
        error: `GET /v13/deployments/${normalized} falhou (HTTP ${depRes.status}): ${errText.slice(0, 200)}`,
      };
    }

    const depData = (await depRes.json()) as VercelDeploymentApiResponse;
    const deploymentId =
      typeof depData.id === "string" && depData.id.trim()
        ? depData.id.trim()
        : normalized.startsWith("dpl_")
          ? normalized
          : "";

    if (!deploymentId) {
      return {
        ok: false,
        status: 404,
        deploymentId: null,
        files: [],
        notFound: true,
        error: "Vercel não retornou deploymentId para este endereço.",
      };
    }

    const filesRes = await fetch(
      `https://api.vercel.com/v6/deployments/${encodeURIComponent(deploymentId)}/files${query}`,
      {
        method: "GET",
        headers: { Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(timeoutMs),
      }
    );

    if (filesRes.status === 404 || filesRes.status === 410) {
      return {
        ok: false,
        status: filesRes.status,
        deploymentId,
        files: [],
        notFound: true,
        error: `Arquivos do deployment não encontrados na Vercel (HTTP ${filesRes.status}).`,
      };
    }

    if (!filesRes.ok) {
      const errText = await filesRes.text().catch(() => "");
      return {
        ok: false,
        status: filesRes.status,
        deploymentId,
        files: [],
        error: `GET /v6/deployments/${deploymentId}/files falhou (HTTP ${filesRes.status}): ${errText.slice(0, 200)}`,
      };
    }

    const treeJson = (await filesRes.json()) as unknown;
    const files = normalizeVercelRootPrefix(flattenVercelFileTree(treeJson));

    return {
      ok: true,
      status: 200,
      deploymentId,
      files,
    };
  } catch (err: unknown) {
    return {
      ok: false,
      status: 502,
      deploymentId: null,
      files: [],
      error: `Erro ao consultar arquivos na Vercel: ${getErrorMessage(err)}`,
    };
  }
}

/**
 * Baixa um único arquivo do deployment na Vercel (`GET /v8/deployments/{id}/files/{uid}`),
 * decodificando o payload base64 retornado pela API v8.
 */
export async function downloadVercelDeploymentFile(
  deploymentId: string,
  fileUid: string,
  opts?: VercelApiOptions
): Promise<DownloadVercelDeploymentFileResult> {
  const token = opts?.token || process.env.VERCEL_TOKEN;
  const teamId = opts?.teamId || process.env.VERCEL_TEAM_ID;
  const timeoutMs = opts?.timeoutMs ?? DEFAULT_VERCEL_FETCH_TIMEOUT_MS;

  if (!token) {
    return {
      ok: false,
      status: 500,
      error: "VERCEL_TOKEN não configurado nas variáveis de ambiente.",
    };
  }

  const cleanDepId = String(deploymentId || "").trim();
  const cleanUid = String(fileUid || "").trim();
  if (!cleanDepId || !cleanUid) {
    return {
      ok: false,
      status: 400,
      error: "deploymentId e fileUid são obrigatórios.",
    };
  }

  const query = teamId ? `?teamId=${encodeURIComponent(teamId)}` : "";

  try {
    const res = await fetch(
      `https://api.vercel.com/v8/deployments/${encodeURIComponent(cleanDepId)}/files/${encodeURIComponent(cleanUid)}${query}`,
      {
        method: "GET",
        headers: { Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(timeoutMs),
      }
    );

    if (res.status === 404 || res.status === 410) {
      return {
        ok: false,
        status: res.status,
        notFound: true,
        error: `Arquivo ${cleanUid} expirado ou removido na Vercel (HTTP ${res.status}).`,
      };
    }

    if (!res.ok) {
      const errText = await res.text().catch(() => "");
      return {
        ok: false,
        status: res.status,
        error: `GET /v8/deployments/${cleanDepId}/files/${cleanUid} falhou (HTTP ${res.status}): ${errText.slice(0, 200)}`,
      };
    }

    const contentType = (res.headers.get("content-type") || "").toLowerCase();
    const rawBuffer = Buffer.from(await res.arrayBuffer());

    if (contentType.includes("application/json") || (rawBuffer.length > 0 && rawBuffer[0] === 0x7b)) {
      try {
        const parsed = JSON.parse(rawBuffer.toString("utf-8")) as { data?: unknown };
        if (typeof parsed.data === "string") {
          return {
            ok: true,
            status: 200,
            buffer: Buffer.from(parsed.data, "base64"),
          };
        }
      } catch {
        // fallback para rawBuffer se não for JSON válido
      }
    }

    return {
      ok: true,
      status: 200,
      buffer: rawBuffer,
    };
  } catch (err: unknown) {
    return {
      ok: false,
      status: 502,
      error: `Erro ao baixar arquivo ${cleanUid} da Vercel: ${getErrorMessage(err)}`,
    };
  }
}

/**
 * Baixa múltiplos arquivos de um deployment na Vercel com concorrência limitada (máx. 4).
 */
export async function downloadVercelDeploymentFiles(
  deploymentId: string,
  files: VercelListedFile[],
  opts?: VercelApiOptions & { concurrency?: number }
): Promise<DownloadVercelDeploymentFilesResult> {
  if (files.length === 0) {
    return { ok: true, status: 200, entries: [] };
  }

  const concurrency = Math.min(
    VERCEL_DOWNLOAD_CONCURRENCY,
    Math.max(1, Math.floor(opts?.concurrency ?? VERCEL_DOWNLOAD_CONCURRENCY)),
    files.length
  );

  const results: Array<DownloadedVercelDeploymentEntry | null> = new Array(files.length).fill(null);
  let cursor = 0;
  let fatalError: { status: number; notFound?: boolean; error: string } | null = null;

  const workers = Array.from({ length: concurrency }, async () => {
    while (cursor < files.length && !fatalError) {
      const idx = cursor++;
      const item = files[idx];
      if (!item) continue;

      const downloaded = await downloadVercelDeploymentFile(deploymentId, item.uid, opts);
      if (!downloaded.ok || !downloaded.buffer) {
        if (!fatalError) {
          fatalError = {
            status: downloaded.status,
            notFound: downloaded.notFound,
            error: downloaded.error || `Falha ao baixar ${item.path}`,
          };
        }
        return;
      }

      results[idx] = {
        file: item.path,
        uid: item.uid,
        buffer: downloaded.buffer,
      };
    }
  });

  await Promise.all(workers);

  if (fatalError !== null) {
    const err = fatalError as { status: number; notFound?: boolean; error: string };
    return {
      ok: false,
      status: err.status,
      notFound: err.notFound,
      entries: [],
      error: err.error,
    };
  }

  return {
    ok: true,
    status: 200,
    entries: results.filter((entry): entry is DownloadedVercelDeploymentEntry => entry !== null),
  };
}

export const SMOKE_CHECK_BACKOFF_MS: readonly number[] = [3_000, 5_000, 8_000, 12_000];
export const SMOKE_CHECK_HEAD_CONCURRENCY = 6;

export interface DeployedSiteSmokeOptions {
  /** Se true (default), exige header `X-Robots-Tag` contendo `noindex` (estágio preview). */
  requireNoIndex?: boolean;
  /** Concorrência máxima para requisições `HEAD` nas imagens `./fotos/` (default: 6). */
  concurrency?: number;
  /** Backoffs entre tentativas em ms (default: [3000, 5000, 8000, 12000]). */
  backoffMs?: number[];
  /** Timeout por requisição HTTP em ms (default: 8000). */
  requestTimeoutMs?: number;
  signal?: AbortSignal;
}

export interface SmokeBrokenPhoto {
  path: string;
  url: string;
  status: number;
  reason?: string;
}

export interface DeployedSiteSmokeResult {
  ok: boolean;
  status: number;
  responseTimeMs: number;
  hasNoIndexHeader: boolean;
  htmlValid: boolean;
  checkedPhotos: number;
  brokenPhotos: SmokeBrokenPhoto[];
  attempts: number;
  error?: string;
}

const SMOKE_PHOTO_REF_RE = /fotos\/(?!contact[-_]?sheet)[a-z0-9_.%-]+\.(?:jpe?g|png|webp|gif|svg)/gi;

function extractSameOriginStaticAssetRefs(html: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const addRef = (rawHref: string | undefined) => {
    const trimmed = String(rawHref || "").trim();
    if (
      !trimmed ||
      /^(?:https?:|\/\/|data:|javascript:|mailto:|tel:|#)/i.test(trimmed)
    ) {
      return;
    }
    const clean = trimmed.split(/[?#]/)[0]?.replace(/\\/g, "/").replace(/^\.\/+/, "").replace(/^\/+/, "") || "";
    if (!clean || clean.includes("..") || !/\.(?:css|m?js)$/i.test(clean)) return;
    const key = clean.toLowerCase();
    if (!seen.has(key) && out.length < 12) {
      seen.add(key);
      out.push(clean);
    }
  };

  for (const m of html.matchAll(/<link\b[^>]*\bhref\s*=\s*["']([^"']+)["'][^>]*>/gi)) {
    const tag = m[0] || "";
    const href = m[1];
    if (/\brel\s*=\s*["'][^"']*\bstylesheet\b[^"']*["']/i.test(tag) || /\.css(?:[?#]|$)/i.test(href || "")) {
      addRef(href);
    }
  }
  for (const m of html.matchAll(/<script\b[^>]*\bsrc\s*=\s*["']([^"']+)["'][^>]*>/gi)) {
    addRef(m[1]);
  }
  return out;
}

function normalizeExpectedPhotoPaths(expectedPhotos: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of expectedPhotos) {
    if (typeof raw !== "string") continue;
    const decoded = safeDecodeUriComponent(raw);
    const clean = decoded
      .trim()
      .replace(/\\/g, "/")
      .replace(/^\.\/+/, "")
      .replace(/^\/+/, "");
    if (!clean || clean.includes("..")) continue;
    const key = clean.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      out.push(clean);
    }
  }
  return out;
}

function createAbortableTimeout(
  outerSignal: AbortSignal | undefined,
  timeoutMs: number
): { signal: AbortSignal; cleanup: () => void } {
  const controller = new AbortController();
  const onAbort = () => controller.abort(outerSignal?.reason);
  if (outerSignal) {
    if (outerSignal.aborted) {
      controller.abort(outerSignal.reason);
    } else {
      outerSignal.addEventListener("abort", onAbort, { once: true });
    }
  }
  const timer = setTimeout(() => {
    controller.abort(new Error(`Smoke check HTTP timeout (${timeoutMs}ms)`));
  }, timeoutMs);
  timer.unref?.();
  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer);
      if (outerSignal) outerSignal.removeEventListener("abort", onAbort);
    },
  };
}

function sleepSmokeAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new Error("Aborted"));
      return;
    }
    const timer = setTimeout(() => {
      if (signal) signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new Error("Aborted"));
    };
    if (signal) signal.addEventListener("abort", onAbort, { once: true });
  });
}

function isIntactHtmlDocument(html: string): boolean {
  const trimmed = html.trim();
  if (trimmed.length < 40) return false;
  return /<(?:!doctype\s+html|html\b)/i.test(trimmed) && /<body\b/i.test(trimmed) && /<\/html>/i.test(trimmed);
}

/**
 * Smoke Check Pós-Deploy na Vercel (0 Puppeteer, 0 tokens LLM):
 * valida HTTP 200, `X-Robots-Tag: noindex`, HTML íntegro e `HEAD` paralelo
 * (concorrência 6) nas imagens `./fotos/` usadas, com backoff `3s -> 5s -> 8s -> 12s`.
 */
export async function verifyDeployedSiteSmoke(
  targetUrl: string,
  expectedPhotos: string[] = [],
  opts?: DeployedSiteSmokeOptions
): Promise<DeployedSiteSmokeResult> {
  opts?.signal?.throwIfAborted();
  const cleanUrl = String(targetUrl || "").trim();
  if (!/^https?:\/\//i.test(cleanUrl)) {
    return {
      ok: false,
      status: 0,
      responseTimeMs: 0,
      hasNoIndexHeader: false,
      htmlValid: false,
      checkedPhotos: 0,
      brokenPhotos: [],
      attempts: 0,
      error: "URL de destino inválida para smoke check pós-deploy.",
    };
  }

  const requireNoIndex = opts?.requireNoIndex !== false;
  const concurrency = Math.max(
    1,
    Math.min(12, Math.floor(opts?.concurrency ?? SMOKE_CHECK_HEAD_CONCURRENCY))
  );
  const requestTimeoutMs = Math.max(500, Math.floor(opts?.requestTimeoutMs ?? 8_000));
  const backoffSchedule =
    opts?.backoffMs ??
    (process.env.NODE_ENV === "test" ? [15, 30, 60] : [...SMOKE_CHECK_BACKOFF_MS]);
  const maxAttempts = backoffSchedule.length + 1;
  const baseUrlForAssets = cleanUrl.endsWith("/") ? cleanUrl : `${cleanUrl}/`;
  const normalizedExplicitPhotos = normalizeExpectedPhotoPaths(expectedPhotos);

  let lastResult: DeployedSiteSmokeResult = {
    ok: false,
    status: 0,
    responseTimeMs: 0,
    hasNoIndexHeader: false,
    htmlValid: false,
    checkedPhotos: 0,
    brokenPhotos: [],
    attempts: 0,
    error: "Smoke check não executado.",
  };

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    opts?.signal?.throwIfAborted();
    const attemptStart = Date.now();
    let status = 0;
    let hasNoIndexHeader = false;
    let htmlValid = false;
    let htmlBody = "";
    let fetchError = "";

    const htmlTimer = createAbortableTimeout(opts?.signal, requestTimeoutMs);
    try {
      const res = await fetch(cleanUrl, {
        method: "GET",
        signal: htmlTimer.signal,
        headers: { "User-Agent": "Mozilla/5.0 (compatible; SiteSmokeQA/3.0)" },
      });
      status = res.status;
      const robotsHeader = res.headers.get("x-robots-tag") || "";
      hasNoIndexHeader = /\bnoindex\b/i.test(robotsHeader);
      if (status === 200) {
        htmlBody = await res.text();
        htmlValid = isIntactHtmlDocument(htmlBody);
      }
    } catch (err: unknown) {
      if (opts?.signal?.aborted) throw err;
      fetchError = getErrorMessage(err);
    } finally {
      htmlTimer.cleanup();
    }

    const discoveredPhotoRefs: string[] = [...(htmlBody.match(SMOKE_PHOTO_REF_RE) || [])];
    const brokenStaticAssets: string[] = [];

    if (status === 200 && htmlValid) {
      const linkedAssets = extractSameOriginStaticAssetRefs(htmlBody);
      for (const assetRel of linkedAssets) {
        opts?.signal?.throwIfAborted();
        const assetUrl = new URL(assetRel, baseUrlForAssets).toString();
        const assetTimer = createAbortableTimeout(opts?.signal, requestTimeoutMs);
        try {
          const assetRes = await fetch(assetUrl, {
            method: "GET",
            signal: assetTimer.signal,
            headers: { "User-Agent": "Mozilla/5.0 (compatible; SiteSmokeQA/3.0)" },
          });
          const assetCt = (assetRes.headers.get("content-type") || "").trim().toLowerCase();
          if (!assetRes.ok) {
            brokenStaticAssets.push(`${assetRel} (HTTP ${assetRes.status})`);
          } else if (assetCt.includes("text/html")) {
            brokenStaticAssets.push(`${assetRel} (retornou text/html em vez de CSS/JS)`);
          } else {
            const assetText = await assetRes.text();
            const matches = assetText.match(SMOKE_PHOTO_REF_RE) || [];
            discoveredPhotoRefs.push(...matches);
          }
        } catch (err: unknown) {
          if (opts?.signal?.aborted) throw err;
          brokenStaticAssets.push(`${assetRel} (erro de rede)`);
        } finally {
          assetTimer.cleanup();
        }
      }
    }

    const photosToCheck =
      normalizedExplicitPhotos.length > 0
        ? normalizeExpectedPhotoPaths([...normalizedExplicitPhotos, ...discoveredPhotoRefs])
        : normalizeExpectedPhotoPaths(discoveredPhotoRefs);

    const brokenPhotos: SmokeBrokenPhoto[] = [];

    if (status === 200 && htmlValid && photosToCheck.length > 0) {
      let cursor = 0;
      const workerCount = Math.min(concurrency, photosToCheck.length);
      const workers = Array.from({ length: workerCount }, async () => {
        while (cursor < photosToCheck.length) {
          opts?.signal?.throwIfAborted();
          const relPath = photosToCheck[cursor++];
          if (!relPath) continue;
          const encodedRelPath = relPath
            .split("/")
            .map((seg) => encodeURIComponent(seg))
            .join("/");
          const assetUrl = new URL(encodedRelPath, baseUrlForAssets).toString();
          const headTimer = createAbortableTimeout(opts?.signal, requestTimeoutMs);
          try {
            let headRes = await fetch(assetUrl, {
              method: "HEAD",
              signal: headTimer.signal,
              headers: { "User-Agent": "Mozilla/5.0 (compatible; SiteSmokeQA/3.0)" },
            });
            if (headRes.status === 405) {
              headRes = await fetch(assetUrl, {
                method: "GET",
                signal: headTimer.signal,
                headers: {
                  Range: "bytes=0-0",
                  "User-Agent": "Mozilla/5.0 (compatible; SiteSmokeQA/3.0)",
                },
              });
              await headRes.body?.cancel?.().catch(() => {});
            }
            const rawCt = (headRes.headers.get("content-type") || "").trim().toLowerCase();
            const rawLen = headRes.headers.get("content-length");
            const parsedLen = rawLen !== null && rawLen.trim() !== "" ? Number(rawLen) : null;

            if (!headRes.ok) {
              brokenPhotos.push({ path: relPath, url: assetUrl, status: headRes.status });
            } else if (rawCt && !rawCt.startsWith("image/")) {
              brokenPhotos.push({
                path: relPath,
                url: assetUrl,
                status: headRes.status,
                reason: `Content-Type inválido (${rawCt})`,
              });
            } else if (parsedLen !== null && (!Number.isFinite(parsedLen) || parsedLen <= 0)) {
              brokenPhotos.push({
                path: relPath,
                url: assetUrl,
                status: headRes.status,
                reason: `Content-Length inválido (${rawLen})`,
              });
            }
          } catch (err: unknown) {
            if (opts?.signal?.aborted) throw err;
            brokenPhotos.push({ path: relPath, url: assetUrl, status: 0 });
          } finally {
            headTimer.cleanup();
          }
        }
      });
      await Promise.all(workers);
    }

    const responseTimeMs = Date.now() - attemptStart;
    const noIndexOk = !requireNoIndex || hasNoIndexHeader;
    const ok =
      status === 200 &&
      htmlValid &&
      noIndexOk &&
      brokenPhotos.length === 0 &&
      brokenStaticAssets.length === 0;

    if (ok) {
      return {
        ok: true,
        status,
        responseTimeMs,
        hasNoIndexHeader,
        htmlValid,
        checkedPhotos: photosToCheck.length,
        brokenPhotos: [],
        attempts: attempt + 1,
      };
    }

    const reasons: string[] = [];
    if (fetchError) reasons.push(`Erro de rede/timeout: ${fetchError}`);
    else if (status !== 200) reasons.push(`HTTP ${status} (esperado 200)`);
    if (status === 200 && !htmlValid) reasons.push("HTML truncado ou inválido");
    if (status === 200 && !noIndexOk) reasons.push("Header X-Robots-Tag: noindex ausente");
    if (brokenStaticAssets.length > 0) {
      reasons.push(
        `${brokenStaticAssets.length} asset(s) CSS/JS indisponível(is): ${brokenStaticAssets.slice(0, 4).join(", ")}`
      );
    }
    if (brokenPhotos.length > 0) {
      reasons.push(
        `${brokenPhotos.length} foto(s) indisponível(is) no deploy: ${brokenPhotos
          .slice(0, 4)
          .map((p) => `${p.path} (HTTP ${p.status}${p.reason ? `, ${p.reason}` : ""})`)
          .join(", ")}`
      );
    }

    lastResult = {
      ok: false,
      status,
      responseTimeMs,
      hasNoIndexHeader,
      htmlValid,
      checkedPhotos: photosToCheck.length,
      brokenPhotos,
      attempts: attempt + 1,
      error: reasons.join(" | ") || "Smoke check pós-deploy falhou.",
    };

    if (attempt < backoffSchedule.length) {
      await sleepSmokeAbortable(backoffSchedule[attempt], opts?.signal);
    }
  }

  return lastResult;
}
