import crypto from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as zlib from "node:zlib";
import JSZip from "jszip";
import { supabaseAdmin } from "@/lib/supabase_admin";
import {
  collectFilesForDeploy,
  downloadVercelDeploymentFiles,
  hasDynamicFotosReference,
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
export const PREVIEW_ZIP_MAX_ENTRIES = 120;
export const PREVIEW_ZIP_SIGNED_URL_TTL_SECONDS = 120;
export const RECOVERABLE_HTML_MAX_BYTES = 5 * 1024 * 1024;
export const RECOVERABLE_HTML_MIN_BYTES = 201;

const PREVIEW_VERSION_ID_RE = /^[a-zA-Z0-9_-]{4,64}$/;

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

function validateTenantLeadSegments(
  clientId: string,
  leadId: string | number,
  contextLabel: string
): { cleanClientId: string; cleanLeadId: string } {
  const rawClient = String(clientId ?? "").trim();
  const rawLead = String(leadId ?? "").trim();
  const cleanClientId = sanitizePathSegment(rawClient);
  const cleanLeadId = sanitizePathSegment(rawLead);

  if (
    !cleanClientId ||
    !cleanLeadId ||
    cleanClientId !== rawClient ||
    cleanLeadId !== rawLead ||
    rawClient.includes("..") ||
    rawLead.includes("..")
  ) {
    throw new Error(`clientId ou leadId inválido para ${contextLabel}.`);
  }

  return { cleanClientId, cleanLeadId };
}

/**
 * Constrói o caminho multi-tenant seguro para o snapshot HTML recuperável no bucket `site-previews-zips`.
 * Fica sob `${safeClientId}/lead-${safeLeadId}/` para limpeza automática em `deleteOrClearSitePreview`.
 */
export function buildRecoverableHtmlStoragePath(
  clientId: string,
  leadId: string | number
): string {
  const { cleanClientId: safeClientId, cleanLeadId: safeLeadId } = validateTenantLeadSegments(
    clientId,
    leadId,
    "snapshot HTML recuperável"
  );

  const storagePath = `${safeClientId}/lead-${safeLeadId}/recoverable-index.html.gz`;
  if (!isSafeTenantArchivePath(storagePath, safeClientId)) {
    throw new Error("Caminho de snapshot HTML violou isolamento multi-tenant.");
  }
  return storagePath;
}

/**
 * Constrói o caminho multi-tenant seguro para um snapshot de versão em
 * `${safeClientId}/lead-${safeLeadId}/versions/${versionId}.zip`.
 */
export function buildPreviewVersionStoragePath(
  clientId: string,
  leadId: string | number,
  versionId: string
): string {
  const { cleanClientId: safeClientId, cleanLeadId: safeLeadId } = validateTenantLeadSegments(
    clientId,
    leadId,
    "snapshot de versão ZIP"
  );
  const cleanVersionId = String(versionId ?? "").trim();
  if (!PREVIEW_VERSION_ID_RE.test(cleanVersionId)) {
    throw new Error("versionId inválido para snapshot de versão ZIP.");
  }

  const storagePath = `${safeClientId}/lead-${safeLeadId}/versions/${cleanVersionId}.zip`;
  if (!isSafeTenantArchivePath(storagePath, safeClientId)) {
    throw new Error("Caminho de versão ZIP violou isolamento multi-tenant.");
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
 * Normaliza referências absolutas de raiz (`/fotos/`, `/fonts/`, `/assets/`, `/css/`, `/js/`,
 * `/styles.css`, `/script.js`, etc.) para caminhos relativos (`./...` ou `../...` em subpastas)
 * em arquivos HTML/CSS/JS sem alterar URLs externas (`https://...`), protocol-relative (`//...`),
 * `./...` ou `../...`.
 */
export function normalizeOfflineAssetPaths(content: string, relativeFilePath?: string): string {
  const cleanRel = String(relativeFilePath || "")
    .trim()
    .replace(/\\/g, "/")
    .replace(/^\/+/, "");
  const depth = cleanRel ? Math.max(0, cleanRel.split("/").length - 1) : 0;
  const prefix = depth > 0 ? "../".repeat(depth) : "./";

  return content.replace(
    /(^|["'`(\s,=:])\/(?!\/)((?:fotos|fonts|assets|css|js|images|img)\/|[a-z0-9_.-]+\.(?:css|m?js|woff2?|ttf|otf|webmanifest)\b)/gi,
    `$1${prefix}$2`
  );
}

/**
 * Garante de forma idempotente `<meta name="robots" content="noindex, nofollow">` no `<head>`
 * do HTML (usado ao restaurar ZIPs offline para edição cirúrgica ou rollback em estágio `preview`).
 */
export function ensurePreviewNoIndexMeta(html: string): string {
  if (!html) return html;
  const metas = html.match(/<meta\b[^>]*>/gi) || [];
  const alreadyHasNoIndex = metas.some((tag) => {
    const isRobots = /\bname\s*=\s*["']robots["']/i.test(tag);
    const hasNoIndex = /\bcontent\s*=\s*["'][^"']*\bnoindex\b[^"']*["']/i.test(tag);
    return isRobots && hasNoIndex;
  });
  if (alreadyHasNoIndex) {
    return html;
  }

  const metaTag = '<meta name="robots" content="noindex, nofollow">';
  if (/<head\b[^>]*>/i.test(html)) {
    return html.replace(/<head\b[^>]*>/i, (openHead) => `${openHead}\n  ${metaTag}`);
  }
  if (/<\/head>/i.test(html)) {
    return html.replace(/<\/head>/i, `  ${metaTag}\n</head>`);
  }
  if (/<html\b[^>]*>/i.test(html)) {
    return html.replace(/<html\b[^>]*>/i, (openHtml) => `${openHtml}\n<head>\n  ${metaTag}\n</head>`);
  }
  return `${metaTag}\n${html}`;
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
  const referenceCorpusLower = referenceCorpus.toLowerCase();
  const decodedReferenceCorpusLower = referenceCorpus
    .replace(/(?:%[0-9a-f]{2})+/gi, (seq) => {
      try {
        return decodeURIComponent(seq);
      } catch {
        return seq;
      }
    })
    .toLowerCase();
  const dynamicFotos = hasDynamicFotosReference(referenceCorpus);
  let dynamicFotosCount = 0;

  const finalEntries: PreviewZipEntryInput[] = [];
  const seenPaths = new Set<string>();

  for (const entry of allowedEntries) {
    if (seenPaths.has(entry.file)) continue;
    if (entry.file.startsWith("fotos/") && referenceCorpus) {
      const baseName = path.basename(entry.file);
      const lowerRel = entry.file.toLowerCase();
      const lowerBase = baseName.toLowerCase();
      const encodedBaseLower = encodeURIComponent(baseName).toLowerCase();
      const isDirectlyReferenced =
        referenceCorpusLower.includes(lowerRel) ||
        referenceCorpusLower.includes(lowerBase) ||
        decodedReferenceCorpusLower.includes(lowerRel) ||
        decodedReferenceCorpusLower.includes(lowerBase) ||
        referenceCorpusLower.includes(encodedBaseLower);
      if (!isDirectlyReferenced) {
        if (dynamicFotos && !/^contact[-_]?sheet/i.test(baseName) && dynamicFotosCount < 60) {
          dynamicFotosCount += 1;
        } else {
          continue;
        }
      }
    }
    seenPaths.add(entry.file);

    const ext = path.extname(entry.file).toLowerCase();
    if (OFFLINE_REWRITE_EXTENSIONS.has(ext)) {
      let text = entry.buffer.toString("utf-8");
      text = normalizeOfflineAssetPaths(text, entry.file);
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

export interface RestoreWorkspaceFromZipParams {
  clientId: string;
  leadId: string | number;
  archivePath?: string | null;
  workspaceDir: string;
  supabase?: typeof supabaseAdmin;
}

export interface RestoreWorkspaceFromZipResult {
  ok: boolean;
  filesCount: number;
  photosCount: number;
  error?: string;
}

export interface SavePreviewVersionArchiveParams {
  clientId: string;
  leadId: string | number;
  versionId: string;
  sourceArchivePath?: string | null;
  workspaceDir?: string;
  leadName?: string;
  supabase?: typeof supabaseAdmin;
}

export interface SavePreviewVersionArchiveResult {
  ok: boolean;
  path?: string;
  sizeBytes?: number;
  error?: string;
}

export interface PrunePreviewVersionArchivesParams {
  clientId: string;
  leadId: string | number;
  keepPaths: string[];
  supabase?: typeof supabaseAdmin;
}

function extractArchiveTimestamp(item: {
  name?: unknown;
  updated_at?: unknown;
  created_at?: unknown;
}): number {
  const updatedMs = typeof item.updated_at === "string" ? Date.parse(item.updated_at) : NaN;
  if (Number.isFinite(updatedMs)) return updatedMs;
  const createdMs = typeof item.created_at === "string" ? Date.parse(item.created_at) : NaN;
  if (Number.isFinite(createdMs)) return createdMs;
  const name = typeof item.name === "string" ? item.name : "";
  const match = name.match(/-(\d+)\.zip$/i);
  if (match) {
    const parsed = Number(match[1]);
    if (Number.isFinite(parsed)) return parsed;
  }
  return 0;
}

/**
 * Restaura um workspace temporário a partir do pacote ZIP salvo no bucket privado
 * `site-previews-zips`, com validação estrita multi-tenant e proteções contra Zip-Slip e Zip-Bomb.
 */
export async function restoreWorkspaceFromZipArchive(
  params: RestoreWorkspaceFromZipParams
): Promise<RestoreWorkspaceFromZipResult> {
  try {
    const db = params.supabase ?? supabaseAdmin;
    if (!db) {
      return {
        ok: false,
        filesCount: 0,
        photosCount: 0,
        error: "supabaseAdmin indisponível para restaurar workspace via ZIP.",
      };
    }

    const cleanWorkspaceDir = String(params.workspaceDir ?? "").trim();
    if (!cleanWorkspaceDir) {
      return {
        ok: false,
        filesCount: 0,
        photosCount: 0,
        error: "workspaceDir obrigatório para restaurar ZIP.",
      };
    }

    const { cleanClientId, cleanLeadId } = validateTenantLeadSegments(
      params.clientId,
      params.leadId,
      "restauração de workspace via ZIP"
    );
    const folderPrefix = `${cleanClientId}/lead-${cleanLeadId}`;
    const bucket = db.storage.from(PREVIEW_ZIP_BUCKET);

    let candidatePath = "";
    const requestedArchivePath =
      typeof params.archivePath === "string" ? params.archivePath.trim() : "";

    if (requestedArchivePath) {
      if (
        !isSafeTenantArchivePath(requestedArchivePath, cleanClientId) ||
        !requestedArchivePath.startsWith(`${folderPrefix}/`)
      ) {
        return {
          ok: false,
          filesCount: 0,
          photosCount: 0,
          error: "Acesso negado: caminho do ZIP inválido ou pertence a outro tenant/lead.",
        };
      }
      candidatePath = requestedArchivePath;
    } else {
      const listed = await bucket.list(folderPrefix, { limit: 50 });
      if (listed.error || !Array.isArray(listed.data)) {
        return {
          ok: false,
          filesCount: 0,
          photosCount: 0,
          error: "Não foi possível listar pacotes ZIP do lead para restauração.",
        };
      }

      const candidates = listed.data
        .filter((item) => {
          const name = typeof item?.name === "string" ? item.name.trim() : "";
          if (!name || name.includes("/") || !name.toLowerCase().endsWith(".zip")) {
            return false;
          }
          return isSafeTenantArchivePath(`${folderPrefix}/${name}`, cleanClientId);
        })
        .sort((a, b) => {
          const diff = extractArchiveTimestamp(b) - extractArchiveTimestamp(a);
          if (diff !== 0) return diff;
          return String(b.name || "").localeCompare(String(a.name || ""));
        });

      const latest = candidates[0];
      if (!latest?.name) {
        return {
          ok: false,
          filesCount: 0,
          photosCount: 0,
          error: "Nenhum pacote ZIP encontrado na raiz do lead para restauração.",
        };
      }
      candidatePath = `${folderPrefix}/${latest.name.trim()}`;
    }

    const { data, error: downloadErr } = await bucket.download(candidatePath);
    if (downloadErr || !data) {
      return {
        ok: false,
        filesCount: 0,
        photosCount: 0,
        error: `Falha ao baixar ZIP (${candidatePath}): ${downloadErr?.message || "arquivo ausente"}`,
      };
    }

    const zipBuffer = await storagePayloadToBuffer(data);
    if (!zipBuffer || zipBuffer.byteLength === 0) {
      return {
        ok: false,
        filesCount: 0,
        photosCount: 0,
        error: "Arquivo ZIP baixado está vazio ou ilegível.",
      };
    }

    if (zipBuffer.byteLength > PREVIEW_ZIP_MAX_FILE_SIZE_BYTES) {
      return {
        ok: false,
        filesCount: 0,
        photosCount: 0,
        error: "Arquivo ZIP excede o limite máximo de 45 MB.",
      };
    }

    let zip: JSZip;
    try {
      zip = await JSZip.loadAsync(zipBuffer);
    } catch {
      return {
        ok: false,
        filesCount: 0,
        photosCount: 0,
        error: "Arquivo ZIP corrompido ou inválido.",
      };
    }

    const resolvedRoot = path.resolve(cleanWorkspaceDir);
    const rootPrefix = resolvedRoot.endsWith(path.sep) ? resolvedRoot : `${resolvedRoot}${path.sep}`;
    const preparedFiles: Array<{ relPath: string; resolvedTarget: string; buffer: Buffer }> = [];
    let fileEntriesCount = 0;
    let declaredBytes = 0;
    let totalBytes = 0;

    for (const [rawName, zipEntry] of Object.entries(zip.files)) {
      const originalName =
        (zipEntry as JSZip.JSZipObject & { unsafeOriginalName?: string }).unsafeOriginalName ??
        rawName;

      if (zipEntry.dir) {
        continue;
      }

      if (rawName === "LEIA-ME.txt" && originalName === "LEIA-ME.txt") {
        continue;
      }

      fileEntriesCount++;
      if (fileEntriesCount > PREVIEW_ZIP_MAX_ENTRIES) {
        return {
          ok: false,
          filesCount: 0,
          photosCount: 0,
          error: `ZIP excede o limite máximo de ${PREVIEW_ZIP_MAX_ENTRIES} arquivos.`,
        };
      }

      for (const candidateName of [originalName, rawName]) {
        if (
          !candidateName ||
          candidateName.includes("\0") ||
          candidateName.includes("\\") ||
          candidateName.startsWith("/") ||
          candidateName.includes("..")
        ) {
          return {
            ok: false,
            filesCount: 0,
            photosCount: 0,
            error: `Entrada ZIP insegura bloqueada (Zip-Slip): ${candidateName}`,
          };
        }

        const segments = candidateName.split("/");
        if (
          segments.some((segment) => {
            const trimmed = segment.trim();
            return !trimmed || trimmed === "." || trimmed === ".." || trimmed.startsWith(".");
          })
        ) {
          return {
            ok: false,
            filesCount: 0,
            photosCount: 0,
            error: `Entrada ZIP oculta ou inválida bloqueada: ${candidateName}`,
          };
        }
      }

      const allowed =
        isAllowedDeployRelativePath(rawName, { excludeVercelJson: true }) ||
        rawName === "DESIGN.md";
      if (!allowed) {
        return {
          ok: false,
          filesCount: 0,
          photosCount: 0,
          error: `Arquivo não permitido no ZIP de restauração: ${rawName}`,
        };
      }

      const resolvedTarget = path.resolve(resolvedRoot, rawName);
      if (!resolvedTarget.startsWith(rootPrefix)) {
        return {
          ok: false,
          filesCount: 0,
          photosCount: 0,
          error: `Caminho fora do workspace bloqueado (Zip-Slip): ${rawName}`,
        };
      }

      const internalMeta = zipEntry as unknown as { _data?: { uncompressedSize?: unknown } };
      const entryDeclaredSize = Number(internalMeta?._data?.uncompressedSize);
      if (Number.isFinite(entryDeclaredSize) && entryDeclaredSize >= 0) {
        declaredBytes += entryDeclaredSize;
        if (declaredBytes > PREVIEW_ZIP_MAX_FILE_SIZE_BYTES) {
          return {
            ok: false,
            filesCount: 0,
            photosCount: 0,
            error: "Tamanho descomprimido declarado do ZIP excede 45 MB (Zip-Bomb).",
          };
        }
      }

      const buffer = await zipEntry.async("nodebuffer");
      totalBytes += buffer.byteLength;
      if (totalBytes > PREVIEW_ZIP_MAX_FILE_SIZE_BYTES) {
        return {
          ok: false,
          filesCount: 0,
          photosCount: 0,
          error: "Tamanho total descomprimido do ZIP excede 45 MB (Zip-Bomb).",
        };
      }

      preparedFiles.push({ relPath: rawName, resolvedTarget, buffer });
    }

    const indexEntry = preparedFiles.find((item) => item.relPath === "index.html");
    if (
      !indexEntry ||
      indexEntry.buffer.byteLength <= 200 ||
      !isLikelyHtmlDocument(indexEntry.buffer.toString("utf-8"))
    ) {
      return {
        ok: false,
        filesCount: 0,
        photosCount: 0,
        error: "index.html ausente, truncado (<= 200 bytes) ou inválido no pacote ZIP.",
      };
    }

    await fs.mkdir(resolvedRoot, { recursive: true });
    let photosCount = 0;

    for (const item of preparedFiles) {
      if (!item.resolvedTarget.startsWith(rootPrefix)) {
        return {
          ok: false,
          filesCount: 0,
          photosCount: 0,
          error: `Caminho fora do workspace bloqueado ao gravar: ${item.relPath}`,
        };
      }
      await fs.mkdir(path.dirname(item.resolvedTarget), { recursive: true });
      await fs.writeFile(item.resolvedTarget, item.buffer);
      if (item.relPath.startsWith("fotos/")) {
        photosCount++;
      }
    }

    return {
      ok: true,
      filesCount: preparedFiles.length,
      photosCount,
    };
  } catch (err: unknown) {
    return {
      ok: false,
      filesCount: 0,
      photosCount: 0,
      error:
        err instanceof Error
          ? err.message
          : String(err ?? "Erro inesperado ao restaurar workspace via ZIP."),
    };
  }
}

/**
 * Salva um snapshot imutável de versão em `${clientId}/lead-${leadId}/versions/${versionId}.zip`.
 * Se `sourceArchivePath` válido existir no bucket, copia os bytes validando tenant; caso contrário
 * empacota `workspaceDir` via `buildOfflinePreviewZipBuffer`. Fail-open com erro claro.
 */
export async function savePreviewVersionArchive(
  params: SavePreviewVersionArchiveParams
): Promise<SavePreviewVersionArchiveResult> {
  try {
    const db = params.supabase ?? supabaseAdmin;
    if (!db) {
      return { ok: false, error: "supabaseAdmin indisponível para salvar snapshot de versão." };
    }

    const { cleanClientId, cleanLeadId } = validateTenantLeadSegments(
      params.clientId,
      params.leadId,
      "snapshot de versão ZIP"
    );
    const targetPath = buildPreviewVersionStoragePath(cleanClientId, cleanLeadId, params.versionId);
    const folderPrefix = `${cleanClientId}/lead-${cleanLeadId}`;
    const bucket = db.storage.from(PREVIEW_ZIP_BUCKET);

    let versionBuffer: Buffer | null = null;
    const sourcePath =
      typeof params.sourceArchivePath === "string" ? params.sourceArchivePath.trim() : "";

    if (sourcePath) {
      if (
        !isSafeTenantArchivePath(sourcePath, cleanClientId) ||
        !sourcePath.startsWith(`${folderPrefix}/`)
      ) {
        return {
          ok: false,
          error: "Acesso negado: sourceArchivePath inválido ou pertence a outro tenant/lead.",
        };
      }

      const { data, error: downloadErr } = await bucket.download(sourcePath);
      if (!downloadErr && data) {
        const downloaded = await storagePayloadToBuffer(data);
        if (
          downloaded &&
          downloaded.byteLength > 0 &&
          downloaded.byteLength <= PREVIEW_ZIP_MAX_FILE_SIZE_BYTES
        ) {
          versionBuffer = downloaded;
        }
      }
    }

    if (!versionBuffer) {
      const workspaceDir = typeof params.workspaceDir === "string" ? params.workspaceDir.trim() : "";
      if (!workspaceDir) {
        return {
          ok: false,
          error: "Nenhum ZIP de origem válido ou workspaceDir disponível para salvar versão.",
        };
      }

      const built = await buildOfflinePreviewZipBuffer(workspaceDir, {
        leadName: params.leadName,
      });
      if (built.sizeBytes > PREVIEW_ZIP_MAX_FILE_SIZE_BYTES) {
        return {
          ok: false,
          error: "Pacote ZIP da versão excede o limite máximo de 45 MB.",
        };
      }
      versionBuffer = built.buffer;
    }

    await ensurePreviewZipBucket(db);

    const { error: uploadErr } = await bucket.upload(targetPath, versionBuffer, {
      contentType: "application/zip",
      upsert: true,
    });

    if (uploadErr) {
      return {
        ok: false,
        error: `Falha no upload do snapshot de versão: ${uploadErr.message}`,
      };
    }

    return {
      ok: true,
      path: targetPath,
      sizeBytes: versionBuffer.byteLength,
    };
  } catch (err: unknown) {
    return {
      ok: false,
      error:
        err instanceof Error
          ? err.message
          : String(err ?? "Erro inesperado ao salvar snapshot de versão ZIP."),
    };
  }
}

/**
 * Remove arquivos `.zip` antigos dentro de `${clientId}/lead-${leadId}/versions/`
 * que não estejam na lista `keepPaths`, validando isolamento multi-tenant em cada item.
 */
export async function prunePreviewVersionArchives(
  params: PrunePreviewVersionArchivesParams
): Promise<number> {
  try {
    const db = params.supabase ?? supabaseAdmin;
    if (!db) return 0;

    const { cleanClientId, cleanLeadId } = validateTenantLeadSegments(
      params.clientId,
      params.leadId,
      "limpeza de versões ZIP"
    );
    const versionsPrefix = `${cleanClientId}/lead-${cleanLeadId}/versions`;
    const keepSet = new Set(
      (Array.isArray(params.keepPaths) ? params.keepPaths : [])
        .map((p) => String(p ?? "").trim())
        .filter(
          (p) =>
            Boolean(p) &&
            isSafeTenantArchivePath(p, cleanClientId) &&
            p.startsWith(`${versionsPrefix}/`)
        )
    );

    const bucket = db.storage.from(PREVIEW_ZIP_BUCKET);
    const listed = await bucket.list(versionsPrefix, { limit: 100 });
    if (listed.error || !Array.isArray(listed.data)) {
      return 0;
    }

    const toRemove: string[] = [];
    for (const item of listed.data) {
      const name = typeof item?.name === "string" ? item.name.trim() : "";
      if (!name || name.includes("/") || !name.toLowerCase().endsWith(".zip")) {
        continue;
      }
      const candidatePath = `${versionsPrefix}/${name}`;
      if (
        !isSafeTenantArchivePath(candidatePath, cleanClientId) ||
        !candidatePath.startsWith(`${versionsPrefix}/`)
      ) {
        continue;
      }
      if (!keepSet.has(candidatePath)) {
        toRemove.push(candidatePath);
      }
    }

    if (toRemove.length === 0) {
      return 0;
    }

    const { error: removeErr } = await bucket.remove(toRemove);
    return removeErr ? 0 : toRemove.length;
  } catch {
    return 0;
  }
}
