import crypto from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as zlib from "node:zlib";
import JSZip from "jszip";
import { supabaseAdmin } from "@/lib/supabase_admin";
import {
  collectFilesForDeploy,
  downloadVercelDeploymentFiles,
  isAllowedDeployRelativePath,
  listVercelDeploymentFiles,
  type VercelApiOptions,
} from "./vercel-deployer";
import {
  patchLeadBusinessDetails,
  type PreviewArchiveMetadata,
} from "./worker-telemetry";

export const PREVIEW_ZIP_BUCKET = "site-previews-zips";
export const PREVIEW_ZIP_MAX_FILE_SIZE_BYTES = 45 * 1024 * 1024;
export const PREVIEW_ZIP_SIGNED_URL_TTL_SECONDS = 120;
export const RECOVERABLE_HTML_MAX_BYTES = 5 * 1024 * 1024;
export const RECOVERABLE_HTML_MIN_BYTES = 201;

const EXPIRED_PREVIEW_ERROR_MESSAGE =
  "Esta prévia já expirou na Vercel e não possui ZIP salvo. Clique em Regerar prévia.";

const STORE_COMPRESSION_EXTENSIONS = new Set([
  ".jpg",
  ".jpeg",
  ".png",
  ".webp",
  ".gif",
  ".ico",
  ".woff",
  ".woff2",
  ".avif",
  ".mp4",
  ".zip",
]);

const OFFLINE_REWRITE_EXTENSIONS = new Set([".html", ".css", ".js", ".mjs"]);

const ensuredBucketClients = new WeakSet<object>();

export function resetPreviewZipBucketCache(): void {
  // WeakSet não possui .clear(); reexportamos utilitário para testes que usam o mesmo objeto mock.
  // Para limpar um client específico, veja resetPreviewZipBucketCacheForClient.
}

const ensuredClientRefMap = new Set<object>();

export function resetPreviewZipBucketCacheForTests(): void {
  for (const ref of ensuredClientRefMap) {
    ensuredBucketClients.delete(ref);
  }
  ensuredClientRefMap.clear();
}

export interface PreviewZipEntryInput {
  file: string;
  buffer: Buffer;
}

export interface BuildOfflinePreviewZipOptions {
  leadName?: string;
  stripPreviewLocks?: boolean;
}

export interface BuiltOfflinePreviewZip {
  buffer: Buffer;
  fileName: string;
  sha256: string;
  sizeBytes: number;
  filesCount: number;
  photosCount: number;
}

export interface UploadPreviewZipArchiveParams {
  clientId: string;
  leadId: string | number;
  attempt: number;
  workspaceDir: string;
  leadName?: string;
  buildStage?: "preview" | "production" | "final";
  stripPreviewLocks?: boolean;
  previousArchivePath?: string | null;
  supabase?: typeof supabaseAdmin;
}

export interface ResolvePreviewZipParams {
  clientId: string;
  leadId: string | number;
  lead: Record<string, unknown>;
  supabase?: typeof supabaseAdmin;
  vercelOptions?: VercelApiOptions;
}

export type ResolvePreviewZipResult =
  | {
      ok: true;
      status: 200;
      downloadUrl: string;
      fileName: string;
      sizeBytes: number;
      filesCount: number;
      photosCount: number;
      source: PreviewArchiveMetadata["source"];
      archive: PreviewArchiveMetadata;
    }
  | {
      ok: false;
      status: number;
      error: string;
    };

function asPlainRecord(raw: unknown): Record<string, unknown> {
  return raw && typeof raw === "object" && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)
    : {};
}

function sanitizeZipSlug(input?: string): string {
  const base = String(input || "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60);
  return base || "site-previa";
}

function sanitizePathSegment(raw: string | number): string {
  return String(raw)
    .trim()
    .replace(/[^a-zA-Z0-9_-]/g, "");
}

export function isSafeTenantArchivePath(archivePath: string, clientId: string): boolean {
  const cleanClient = sanitizePathSegment(clientId);
  if (!cleanClient || cleanClient !== String(clientId || "").trim()) return false;
  const normalized = archivePath.replace(/\\/g, "/");
  if (!normalized || normalized.startsWith("/") || normalized.includes("\0") || archivePath.includes("\\")) {
    return false;
  }
  if (normalized.split("/").some((segment) => !segment || segment === "." || segment === "..")) {
    return false;
  }
  return normalized.startsWith(`${cleanClient}/`);
}

/**
 * Constrói o caminho multi-tenant seguro para o snapshot HTML recuperável no bucket `site-previews-zips`.
 * Fica sob `${safeClientId}/lead-${safeLeadId}/` para limpeza automática em `deleteOrClearSitePreview`.
 */
export function buildRecoverableHtmlStoragePath(
  clientId: string,
  leadId: string | number
): string {
  const rawClient = String(clientId ?? "").trim();
  const rawLead = String(leadId ?? "").trim();
  const safeClientId = sanitizePathSegment(rawClient);
  const safeLeadId = sanitizePathSegment(rawLead);

  if (
    !safeClientId ||
    !safeLeadId ||
    safeClientId !== rawClient ||
    safeLeadId !== rawLead ||
    rawClient.includes("..") ||
    rawLead.includes("..")
  ) {
    throw new Error("clientId ou leadId inválido para snapshot HTML recuperável.");
  }

  const storagePath = `${safeClientId}/lead-${safeLeadId}/recoverable-index.html.gz`;
  if (!isSafeTenantArchivePath(storagePath, safeClientId)) {
    throw new Error("Caminho de snapshot HTML violou isolamento multi-tenant.");
  }
  return storagePath;
}

export interface SaveRecoverableHtmlBackupParams {
  clientId: string;
  leadId: string | number;
  workspaceDir: string;
  supabase?: typeof supabaseAdmin;
}

export interface SaveRecoverableHtmlBackupResult {
  ok: boolean;
  path?: string;
  sizeBytes?: number;
  error?: string;
}

export interface RestoreRecoverableHtmlBackupParams {
  clientId: string;
  leadId: string | number;
  workspaceDir: string;
  storagePath?: string | null;
  supabase?: typeof supabaseAdmin;
}

function isLikelyHtmlDocument(raw: string): boolean {
  // Exige abertura E fechamento (</html> ou </body>) para não tratar HTML truncado por timeout como recuperável.
  return /<(?:!doctype\s+html|html\b|body\b)/i.test(raw) && /<\/(?:html|body)\s*>/i.test(raw);
}

async function storagePayloadToBuffer(payload: unknown): Promise<Buffer | null> {
  if (!payload) return null;
  if (Buffer.isBuffer(payload)) return payload;
  if (payload instanceof Uint8Array) return Buffer.from(payload);
  if (payload instanceof ArrayBuffer) return Buffer.from(new Uint8Array(payload));
  if (typeof (payload as { arrayBuffer?: unknown }).arrayBuffer === "function") {
    const ab = await (payload as Blob).arrayBuffer();
    return Buffer.from(new Uint8Array(ab));
  }
  if (typeof payload === "string") {
    return Buffer.from(payload, "utf-8");
  }
  return null;
}

/**
 * Lê `workspaceDir/index.html`, valida (> 200 bytes e <= 5 MB), compacta com gzip
 * e sobe (fail-open) para `PREVIEW_ZIP_BUCKET` em `${clientId}/lead-${leadId}/recoverable-index.html.gz`.
 */
export async function saveRecoverableHtmlBackup(
  params: SaveRecoverableHtmlBackupParams
): Promise<SaveRecoverableHtmlBackupResult> {
  try {
    const db = params.supabase ?? supabaseAdmin;
    if (!db) {
      return { ok: false, error: "supabaseAdmin indisponível para snapshot HTML." };
    }

    const storagePath = buildRecoverableHtmlStoragePath(params.clientId, params.leadId);
    const htmlPath = path.join(params.workspaceDir, "index.html");
    const rawBuffer = await fs.readFile(htmlPath);

    if (rawBuffer.byteLength <= 200 || rawBuffer.byteLength > RECOVERABLE_HTML_MAX_BYTES) {
      return {
        ok: false,
        error: `Tamanho inválido para snapshot HTML (${rawBuffer.byteLength} bytes).`,
      };
    }

    const htmlText = rawBuffer.toString("utf-8");
    if (!isLikelyHtmlDocument(htmlText)) {
      return { ok: false, error: "Conteúdo de index.html não parece um documento HTML válido." };
    }

    const compressed = zlib.gzipSync(rawBuffer);
    await ensurePreviewZipBucket(db);

    const bucket = db.storage.from(PREVIEW_ZIP_BUCKET);
    // O bucket aceita apenas `application/zip` (allowedMimeTypes); envia direto nesse tipo para evitar 1 rejeição + retry.
    const { error: uploadErr } = await bucket.upload(storagePath, compressed, {
      contentType: "application/zip",
      upsert: true,
    });

    if (uploadErr) {
      return {
        ok: false,
        error: `Falha no upload do snapshot HTML: ${uploadErr.message}`,
      };
    }

    return {
      ok: true,
      path: storagePath,
      sizeBytes: compressed.byteLength,
    };
  } catch (err: unknown) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err ?? "Erro ao salvar snapshot HTML."),
    };
  }
}

/**
 * Baixa `recoverable-index.html.gz` do bucket privado com validação estrita de tenant/path,
 * descompacta com limite seguro (`maxOutputLength: RECOVERABLE_HTML_MAX_BYTES`), valida conteúdo
 * e grava em `path.join(workspaceDir, "index.html")`. Fail-open: retorna `false` em qualquer erro.
 */
export async function restoreRecoverableHtmlBackup(
  params: RestoreRecoverableHtmlBackupParams
): Promise<boolean> {
  try {
    const db = params.supabase ?? supabaseAdmin;
    if (!db) return false;

    const expectedPath = buildRecoverableHtmlStoragePath(params.clientId, params.leadId);
    const cleanClientId = sanitizePathSegment(params.clientId);
    const cleanLeadId = sanitizePathSegment(params.leadId);

    const candidatePath =
      typeof params.storagePath === "string" && params.storagePath.trim()
        ? params.storagePath.trim()
        : expectedPath;

    if (
      !isSafeTenantArchivePath(candidatePath, cleanClientId) ||
      !candidatePath.startsWith(`${cleanClientId}/lead-${cleanLeadId}/`)
    ) {
      return false;
    }

    const bucket = db.storage.from(PREVIEW_ZIP_BUCKET);
    const { data, error } = await bucket.download(candidatePath);
    if (error || !data) {
      return false;
    }

    const compressedBuffer = await storagePayloadToBuffer(data);
    if (!compressedBuffer || compressedBuffer.byteLength === 0) {
      return false;
    }

    const unzipped = zlib.gunzipSync(compressedBuffer, {
      maxOutputLength: RECOVERABLE_HTML_MAX_BYTES,
    });
    if (unzipped.byteLength <= 200 || unzipped.byteLength > RECOVERABLE_HTML_MAX_BYTES) {
      return false;
    }

    const html = unzipped.toString("utf-8");
    if (!isLikelyHtmlDocument(html)) {
      return false;
    }

    await fs.mkdir(params.workspaceDir, { recursive: true });
    await fs.writeFile(path.join(params.workspaceDir, "index.html"), html, "utf-8");
    return true;
  } catch {
    return false;
  }
}

function buildReadmeContent(leadName?: string, locksStripped = true): string {
  const displayName = leadName?.trim() || "seu site";
  return [
    `PACOTE OFFLINE DO SITE — ${displayName}`,
    "========================================================================",
    "",
    "1. COMO ABRIR NO COMPUTADOR (OFFLINE)",
    "   - Extraia TODOS os arquivos deste .zip para uma pasta no seu PC.",
    "   - Dê dois cliques no arquivo `index.html` para abrir no navegador.",
    "   - Mantenha a pasta `./fotos/` junto ao `index.html` para todas as imagens carregarem.",
    "",
    "2. COMO EDITAR TEXTOS E FOTOS",
    "   - Textos, contatos e links: abra `index.html` no VS Code ou editor de código.",
    "   - Fotos: substitua as imagens dentro de `./fotos/` mantendo os mesmos nomes",
    "     de arquivo (ou atualize os caminhos em `index.html` / CSS).",
    "",
    "3. COMO PUBLICAR EM DOMÍNIO PRÓPRIO",
    "   - Envie esta pasta inteira (`index.html`, estilos/scripts e `./fotos/`) para",
    "     Vercel, Netlify, Cloudflare Pages ou servidor web (cPanel/FTP).",
    ...(locksStripped
      ? [
          "",
          "4. PRONTO PARA PRODUÇÃO",
          "   - Bloqueios de prévia (`noindex` e `fieldset disabled`) foram removidos",
          "     automaticamente neste pacote para facilitar a publicação oficial.",
        ]
      : []),
    "",
  ].join("\n");
}

/**
 * Normaliza referências absolutas `/fotos/` para `./fotos/` em arquivos HTML/CSS/JS
 * sem alterar URLs externas (`https://.../fotos/`), `./fotos/` ou `../fotos/`.
 */
export function normalizeOfflineAssetPaths(content: string): string {
  return content.replace(/(^|["'`(\s,=:])\/fotos\//g, "$1./fotos/");
}

/**
 * Remove trava de indexação (`<meta name="robots" content="noindex, ...">`) e o atributo
 * `disabled` de `<fieldset disabled...>` para que o HTML do ZIP saia pronto para edição/produção.
 */
export function stripHtmlPreviewLocks(html: string): string {
  let result = html.replace(/<meta\b[^>]*>\s*/gi, (tag) => {
    const isRobots = /\bname\s*=\s*["']robots["']/i.test(tag);
    const hasNoIndex = /\bcontent\s*=\s*["'][^"']*\bnoindex\b[^"']*["']/i.test(tag);
    return isRobots && hasNoIndex ? "" : tag;
  });

  result = result.replace(/<fieldset\b([^>]*)>/gi, (_match, attrs: string) => {
    const cleaned = attrs
      .replace(/\s+\bdisabled(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+))?/gi, "")
      .replace(/\s{2,}/g, " ");
    return `<fieldset${cleaned}>`;
  });

  return result;
}

/**
 * Garante a existência do bucket privado `site-previews-zips` no Supabase Storage,
 * com cache em memória por instância do cliente para evitar `getBucket` repetido.
 */
export async function ensurePreviewZipBucket(
  supabase: typeof supabaseAdmin = supabaseAdmin
): Promise<void> {
  if (!supabase) {
    throw new Error("supabaseAdmin indisponível para inicializar bucket de ZIPs.");
  }

  const clientRef = supabase as unknown as object;
  if (ensuredBucketClients.has(clientRef)) {
    return;
  }

  const { data: existing, error: getErr } = await supabase.storage.getBucket(PREVIEW_ZIP_BUCKET);
  if (!getErr && existing) {
    ensuredBucketClients.add(clientRef);
    ensuredClientRefMap.add(clientRef);
    return;
  }

  const { error: createErr } = await supabase.storage.createBucket(PREVIEW_ZIP_BUCKET, {
    public: false,
    fileSizeLimit: PREVIEW_ZIP_MAX_FILE_SIZE_BYTES,
    allowedMimeTypes: ["application/zip"],
  });

  if (createErr) {
    const msg = String(createErr.message || "").toLowerCase();
    const statusCode = (createErr as { statusCode?: unknown }).statusCode;
    const alreadyExists =
      msg.includes("already exists") ||
      msg.includes("duplicate") ||
      String(statusCode ?? "") === "409";
    if (!alreadyExists) {
      throw new Error(`Falha ao criar bucket privado ${PREVIEW_ZIP_BUCKET}: ${createErr.message}`);
    }
  }

  ensuredBucketClients.add(clientRef);
  ensuredClientRefMap.add(clientRef);
}

/**
 * Empacota entradas de arquivo em um ZIP offline limpo com normalização de `/fotos/`,
 * destravamento opcional de locks de prévia (`stripPreviewLocks !== false`), `LEIA-ME.txt`,
 * compressão STORE para mídia e DEFLATE nível 6 para texto.
 */
export async function buildOfflinePreviewZipFromEntries(
  entries: PreviewZipEntryInput[],
  opts?: BuildOfflinePreviewZipOptions
): Promise<BuiltOfflinePreviewZip> {
  const stripLocks = opts?.stripPreviewLocks !== false;

  const allowedEntries = entries
    .map((entry) => ({
      file: entry.file.replace(/\\/g, "/").replace(/^\/+/, ""),
      buffer: entry.buffer,
    }))
    .filter((entry) => isAllowedDeployRelativePath(entry.file, { excludeVercelJson: true }));

  if (!allowedEntries.some((entry) => entry.file.toLowerCase() === "index.html")) {
    throw new Error("index.html não encontrado para empacotar ZIP offline.");
  }

  // Escaneia referências em HTML/CSS/JS para incluir apenas fotos efetivamente usadas
  const referenceChunks: string[] = [];
  for (const entry of allowedEntries) {
    const ext = path.extname(entry.file).toLowerCase();
    if (OFFLINE_REWRITE_EXTENSIONS.has(ext)) {
      referenceChunks.push(entry.buffer.toString("utf-8"));
    }
  }
  const referenceCorpus = referenceChunks.join("\n");

  const finalEntries: PreviewZipEntryInput[] = [];
  const seenPaths = new Set<string>();

  for (const entry of allowedEntries) {
    if (seenPaths.has(entry.file)) continue;
    if (entry.file.startsWith("fotos/") && referenceCorpus) {
      const baseName = path.basename(entry.file);
      if (!referenceCorpus.includes(entry.file) && !referenceCorpus.includes(baseName)) {
        continue;
      }
    }
    seenPaths.add(entry.file);

    const ext = path.extname(entry.file).toLowerCase();
    if (OFFLINE_REWRITE_EXTENSIONS.has(ext)) {
      let text = entry.buffer.toString("utf-8");
      text = normalizeOfflineAssetPaths(text);
      if (ext === ".html" && stripLocks) {
        text = stripHtmlPreviewLocks(text);
      }
      finalEntries.push({
        file: entry.file,
        buffer: Buffer.from(text, "utf-8"),
      });
    } else {
      finalEntries.push(entry);
    }
  }

  const zip = new JSZip();
  let photosCount = 0;

  for (const entry of finalEntries) {
    if (entry.file.startsWith("fotos/")) {
      photosCount++;
    }
    const ext = path.extname(entry.file).toLowerCase();
    if (STORE_COMPRESSION_EXTENSIONS.has(ext)) {
      zip.file(entry.file, entry.buffer, { compression: "STORE" });
    } else {
      zip.file(entry.file, entry.buffer, {
        compression: "DEFLATE",
        compressionOptions: { level: 6 },
      });
    }
  }

  const readmeContent = buildReadmeContent(opts?.leadName, stripLocks);
  zip.file("LEIA-ME.txt", Buffer.from(readmeContent, "utf-8"), {
    compression: "DEFLATE",
    compressionOptions: { level: 6 },
  });

  const buffer = await zip.generateAsync({ type: "nodebuffer" });
  const sha256 = crypto.createHash("sha256").update(buffer).digest("hex");
  const fileName = `${sanitizeZipSlug(opts?.leadName)}-offline.zip`;

  return {
    buffer,
    fileName,
    sha256,
    sizeBytes: buffer.byteLength,
    filesCount: finalEntries.length + 1,
    photosCount,
  };
}

/**
 * Coleta os arquivos finais do workspace (`collectFilesForDeploy(..., { buildStage: "final" })`)
 * e gera o buffer do pacote `.zip` pronto para abrir offline no PC.
 */
export async function buildOfflinePreviewZipBuffer(
  workspaceDir: string,
  opts?: BuildOfflinePreviewZipOptions
): Promise<BuiltOfflinePreviewZip> {
  const collected = await collectFilesForDeploy(workspaceDir, { buildStage: "final" });
  return buildOfflinePreviewZipFromEntries(
    collected.map((entry) => ({ file: entry.file, buffer: entry.buffer })),
    opts
  );
}

/**
 * Empacota o workspace em ZIP offline, envia ao Supabase Storage privado (`site-previews-zips`)
 * em `${clientId}/lead-${leadId}/v${attempt}-${Date.now()}.zip`, remove ZIP antigo do mesmo lead
 * para economizar storage e retorna `PreviewArchiveMetadata`.
 */
export async function uploadPreviewZipArchive(
  params: UploadPreviewZipArchiveParams
): Promise<PreviewArchiveMetadata> {
  const db = params.supabase ?? supabaseAdmin;
  if (!db) {
    throw new Error("supabaseAdmin indisponível para upload do ZIP da prévia.");
  }

  const cleanClientId = sanitizePathSegment(params.clientId);
  const cleanLeadId = sanitizePathSegment(params.leadId);
  if (!cleanClientId || !cleanLeadId) {
    throw new Error("clientId e leadId válidos são obrigatórios para upload do ZIP.");
  }

  await ensurePreviewZipBucket(db);

  const built = await buildOfflinePreviewZipBuffer(params.workspaceDir, {
    leadName: params.leadName,
    stripPreviewLocks: params.stripPreviewLocks,
  });

  const safeAttempt = Math.max(1, Math.floor(Number(params.attempt) || 1));
  const folderPrefix = `${cleanClientId}/lead-${cleanLeadId}`;
  const storagePath = `${folderPrefix}/v${safeAttempt}-${Date.now()}.zip`;

  const bucket = db.storage.from(PREVIEW_ZIP_BUCKET);
  const { error: uploadErr } = await bucket.upload(storagePath, built.buffer, {
    contentType: "application/zip",
    upsert: true,
  });

  if (uploadErr) {
    throw new Error(`Falha no upload do ZIP para ${storagePath}: ${uploadErr.message}`);
  }

  // Remove ZIP(s) antigos do mesmo lead (best-effort) para economizar storage
  const pathsToRemove = new Set<string>();
  if (
    typeof params.previousArchivePath === "string" &&
    params.previousArchivePath.trim() &&
    params.previousArchivePath !== storagePath &&
    isSafeTenantArchivePath(params.previousArchivePath, cleanClientId) &&
    params.previousArchivePath.startsWith(`${folderPrefix}/`)
  ) {
    pathsToRemove.add(params.previousArchivePath);
  }

  try {
    const listed = await bucket.list(folderPrefix, { limit: 20 });
    if (!listed.error && Array.isArray(listed.data)) {
      for (const item of listed.data) {
        const name = typeof item?.name === "string" ? item.name.trim() : "";
        if (!name || !name.toLowerCase().endsWith(".zip")) continue;
        const candidatePath = `${folderPrefix}/${name}`;
        if (candidatePath !== storagePath) {
          pathsToRemove.add(candidatePath);
        }
      }
    }
  } catch {
    // list é best-effort; previousArchivePath ainda será limpo abaixo
  }

  if (pathsToRemove.size > 0) {
    await bucket.remove(Array.from(pathsToRemove)).catch(() => null);
  }

  return {
    bucket: PREVIEW_ZIP_BUCKET,
    path: storagePath,
    fileName: built.fileName,
    sizeBytes: built.sizeBytes,
    sha256: built.sha256,
    filesCount: built.filesCount,
    photosCount: built.photosCount,
    createdAt: new Date().toISOString(),
    source: "worker_upload",
    buildStage: params.buildStage ?? "final",
  };
}

function parseArchiveMetadata(raw: unknown): PreviewArchiveMetadata | null {
  const rec = asPlainRecord(raw);
  const archivePath = typeof rec.path === "string" ? rec.path.trim() : "";
  if (!archivePath) return null;

  const bucket = typeof rec.bucket === "string" && rec.bucket.trim() ? rec.bucket.trim() : PREVIEW_ZIP_BUCKET;
  const fileName =
    typeof rec.fileName === "string" && rec.fileName.trim() ? rec.fileName.trim() : "site-previa-offline.zip";
  const sizeBytes = typeof rec.sizeBytes === "number" && Number.isFinite(rec.sizeBytes) ? rec.sizeBytes : 0;
  const sha256 = typeof rec.sha256 === "string" ? rec.sha256 : "";
  const filesCount = typeof rec.filesCount === "number" && Number.isFinite(rec.filesCount) ? rec.filesCount : 0;
  const photosCount = typeof rec.photosCount === "number" && Number.isFinite(rec.photosCount) ? rec.photosCount : 0;
  const createdAt = typeof rec.createdAt === "string" ? rec.createdAt : new Date().toISOString();
  const source: PreviewArchiveMetadata["source"] =
    rec.source === "vercel_backfill" ? "vercel_backfill" : "worker_upload";

  return {
    bucket,
    path: archivePath,
    fileName,
    sizeBytes,
    sha256,
    filesCount,
    photosCount,
    createdAt,
    source,
    ...(rec.buildStage === "preview" || rec.buildStage === "production" || rec.buildStage === "final"
      ? { buildStage: rec.buildStage }
      : {}),
  };
}

function resolveVercelDeploymentReference(lead: Record<string, unknown>, bd: Record<string, unknown>): string | null {
  const deployment = asPlainRecord(bd.preview_deployment);
  const depId = typeof deployment.deploymentId === "string" ? deployment.deploymentId.trim() : "";
  if (depId) return depId;

  const targetUrl = typeof deployment.targetUrl === "string" ? deployment.targetUrl.trim() : "";
  if (targetUrl) return targetUrl;

  const rawLink = typeof lead.link_previa === "string" ? lead.link_previa.trim() : "";
  if (rawLink && /^https?:\/\/[^/]+\.vercel\.app(?:\/|$)/i.test(rawLink)) {
    return rawLink;
  }

  return null;
}

/**
 * Resolve o download do ZIP offline de uma prévia com isolamento multi-tenant:
 * - Se `business_details.preview_archive.path` existir (e pertencer a `${clientId}/`), gera Signed URL de 120s.
 * - Caso contrário (prévia antiga), tenta backfill lazy via Vercel Files API, normaliza para offline,
 *   salva no bucket privado + `business_details.preview_archive` e retorna Signed URL.
 * - Se o deployment já expirou (404/410), retorna HTTP 410 com orientação clara.
 */
export async function resolveOrBackfillPreviewZipDownload(
  params: ResolvePreviewZipParams
): Promise<ResolvePreviewZipResult> {
  const db = params.supabase ?? supabaseAdmin;
  const cleanClientId = sanitizePathSegment(params.clientId);
  const cleanLeadId = sanitizePathSegment(params.leadId);

  if (!db || !cleanClientId || !cleanLeadId) {
    return {
      ok: false,
      status: 400,
      error: "Parâmetros inválidos para download do pacote ZIP.",
    };
  }

  // Isolamento defensivo de tenant no objeto lead recebido
  const leadClientId = typeof params.lead.client_id === "string" ? params.lead.client_id.trim() : "";
  if (leadClientId && leadClientId !== params.clientId.trim()) {
    return {
      ok: false,
      status: 403,
      error: "Acesso negado: este lead pertence a outro tenant.",
    };
  }

  const bd = asPlainRecord(params.lead.business_details);
  const existingArchive = parseArchiveMetadata(bd.preview_archive);

  if (existingArchive) {
    if (!isSafeTenantArchivePath(existingArchive.path, cleanClientId)) {
      return {
        ok: false,
        status: 403,
        error: "Acesso negado: o arquivo ZIP não pertence ao tenant autenticado.",
      };
    }

    if (existingArchive.bucket && existingArchive.bucket !== PREVIEW_ZIP_BUCKET) {
      return {
        ok: false,
        status: 403,
        error: "Acesso negado: bucket de arquivo ZIP não autorizado.",
      };
    }

    const bucketName = PREVIEW_ZIP_BUCKET;
    const { data: signedData, error: signedErr } = await db.storage
      .from(bucketName)
      .createSignedUrl(existingArchive.path, PREVIEW_ZIP_SIGNED_URL_TTL_SECONDS, {
        download: existingArchive.fileName,
      });

    if (!signedErr && signedData?.signedUrl) {
      return {
        ok: true,
        status: 200,
        downloadUrl: signedData.signedUrl,
        fileName: existingArchive.fileName,
        sizeBytes: existingArchive.sizeBytes,
        filesCount: existingArchive.filesCount,
        photosCount: existingArchive.photosCount,
        source: existingArchive.source,
        archive: existingArchive,
      };
    }

    // Se o objeto sumiu do storage, tenta backfill via Vercel caso ainda exista deployment
  }

  const deploymentRef = resolveVercelDeploymentReference(params.lead, bd);
  if (!deploymentRef) {
    return {
      ok: false,
      status: 410,
      error: EXPIRED_PREVIEW_ERROR_MESSAGE,
    };
  }

  const listed = await listVercelDeploymentFiles(deploymentRef, params.vercelOptions);
  if (!listed.ok || !listed.deploymentId) {
    if (listed.notFound || listed.status === 404 || listed.status === 410) {
      return {
        ok: false,
        status: 410,
        error: EXPIRED_PREVIEW_ERROR_MESSAGE,
      };
    }
    return {
      ok: false,
      status: listed.status >= 400 ? listed.status : 502,
      error: listed.error || "Não foi possível consultar os arquivos da prévia na Vercel.",
    };
  }

  const eligibleFiles = listed.files.filter((item) =>
    isAllowedDeployRelativePath(item.path, { excludeVercelJson: true })
  );

  if (!eligibleFiles.some((f) => f.path.toLowerCase() === "index.html")) {
    return {
      ok: false,
      status: 410,
      error: EXPIRED_PREVIEW_ERROR_MESSAGE,
    };
  }

  const downloaded = await downloadVercelDeploymentFiles(listed.deploymentId, eligibleFiles, {
    ...params.vercelOptions,
    concurrency: 4,
  });

  if (!downloaded.ok) {
    if (downloaded.notFound || downloaded.status === 404 || downloaded.status === 410) {
      return {
        ok: false,
        status: 410,
        error: EXPIRED_PREVIEW_ERROR_MESSAGE,
      };
    }
    return {
      ok: false,
      status: downloaded.status >= 400 ? downloaded.status : 502,
      error: downloaded.error || "Falha ao baixar arquivos da prévia na Vercel.",
    };
  }

  const leadName =
    typeof params.lead.nome_negocio === "string" && params.lead.nome_negocio.trim()
      ? params.lead.nome_negocio.trim()
      : `lead-${cleanLeadId}`;

  const built = await buildOfflinePreviewZipFromEntries(
    downloaded.entries.map((entry) => ({ file: entry.file, buffer: entry.buffer })),
    { leadName, stripPreviewLocks: true }
  );

  await ensurePreviewZipBucket(db);

  const storagePath = `${cleanClientId}/lead-${cleanLeadId}/v1-${Date.now()}.zip`;
  const bucket = db.storage.from(PREVIEW_ZIP_BUCKET);
  const { error: uploadErr } = await bucket.upload(storagePath, built.buffer, {
    contentType: "application/zip",
    upsert: true,
  });

  if (uploadErr) {
    return {
      ok: false,
      status: 500,
      error: `Falha ao salvar pacote ZIP recuperado no storage: ${uploadErr.message}`,
    };
  }

  const archive: PreviewArchiveMetadata = {
    bucket: PREVIEW_ZIP_BUCKET,
    path: storagePath,
    fileName: built.fileName,
    sizeBytes: built.sizeBytes,
    sha256: built.sha256,
    filesCount: built.filesCount,
    photosCount: built.photosCount,
    createdAt: new Date().toISOString(),
    source: "vercel_backfill",
    buildStage: "final",
  };

  await patchLeadBusinessDetails(
    params.leadId,
    params.clientId.trim(),
    (current) => ({
      ...current,
      preview_archive: archive,
    }),
    { supabase: db }
  );

  const { data: signedData, error: signedErr } = await bucket.createSignedUrl(
    storagePath,
    PREVIEW_ZIP_SIGNED_URL_TTL_SECONDS,
    { download: archive.fileName }
  );

  if (signedErr || !signedData?.signedUrl) {
    return {
      ok: false,
      status: 500,
      error: `ZIP salvo, mas falhou ao gerar link temporário de download: ${signedErr?.message || "URL ausente"}`,
    };
  }

  return {
    ok: true,
    status: 200,
    downloadUrl: signedData.signedUrl,
    fileName: archive.fileName,
    sizeBytes: archive.sizeBytes,
    filesCount: archive.filesCount,
    photosCount: archive.photosCount,
    source: "vercel_backfill",
    archive,
  };
}
