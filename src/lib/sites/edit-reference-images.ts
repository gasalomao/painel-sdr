import * as fs from "node:fs/promises";
import * as path from "node:path";
import JSZip from "jszip";
import { supabaseAdmin } from "@/lib/supabase_admin";
import {
  PREVIEW_ZIP_BUCKET,
  ensurePreviewZipBucket,
  isSafeTenantArchivePath,
} from "./preview-archive";

export const MAX_EDIT_REFERENCE_IMAGES = 3;
export const MAX_EDIT_REFERENCE_IMAGE_BYTES = 4 * 1024 * 1024; // 4 MB por imagem
export const MAX_EDIT_REFERENCE_TOTAL_BYTES = 8 * 1024 * 1024; // 8 MB somados
export const MAX_EDIT_REQUEST_JSON_BYTES = 12 * 1024 * 1024; // 12 MB JSON p/ base64

export type SafeEditReferenceMime = "image/png" | "image/jpeg" | "image/webp";
export type SafeEditReferenceExt = ".png" | ".jpg" | ".webp";

export interface ValidatedEditReferenceImage {
  label: string;
  mime: SafeEditReferenceMime;
  ext: SafeEditReferenceExt;
  sizeBytes: number;
  buffer: Buffer;
}

export interface EditReferenceBundleUploadResult {
  ok: boolean;
  bundlePath?: string;
  count?: number;
  files?: Array<{
    entryName: string;
    label: string;
    mime: SafeEditReferenceMime;
    sizeBytes: number;
  }>;
  error?: string;
}

export interface MaterializedEditReferenceImages {
  relativePaths: string[];
  absolutePaths: string[];
  labels: string[];
}

const DATA_URL_RE = /^data:image\/(png|jpeg|jpg|webp);base64,([A-Za-z0-9+/=\s]+)$/i;
const SAFE_SEGMENT_RE = /^[a-zA-Z0-9_-]{1,80}$/;
const SAFE_RUN_ID_RE = /^[a-zA-Z0-9_-]{4,64}$/;
const ENTRY_NAME_RE = /^ref-[1-3]\.(png|jpg|webp)$/;

function sanitizePathSegment(raw: string | number): string {
  return String(raw ?? "")
    .trim()
    .replace(/[^a-zA-Z0-9_-]/g, "");
}

function sanitizeImageLabel(rawName: unknown, index: number, ext: SafeEditReferenceExt): string {
  const fallback = `referencia-${index + 1}${ext}`;
  if (typeof rawName !== "string") return fallback;
  const base = rawName
    .replace(/[\x00-\x1f\x7f]/g, "")
    .replace(/[\\/]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 80);
  return base || fallback;
}

/**
 * Valida a assinatura real (magic bytes) de imagens raster seguras (PNG, JPEG ou WebP).
 * Rejeita SVG, HTML, scripts ou arquivos falsificados independentemente do MIME informado.
 */
export function detectSafeRasterImageFormat(
  buffer: Buffer
): { mime: SafeEditReferenceMime; ext: SafeEditReferenceExt } | null {
  if (!Buffer.isBuffer(buffer) || buffer.byteLength < 12) return null;

  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47 &&
    buffer[4] === 0x0d &&
    buffer[5] === 0x0a &&
    buffer[6] === 0x1a &&
    buffer[7] === 0x0a
  ) {
    return { mime: "image/png", ext: ".png" };
  }

  // JPEG: FF D8 FF
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return { mime: "image/jpeg", ext: ".jpg" };
  }

  // WebP: RIFF....WEBP
  if (
    buffer[0] === 0x52 &&
    buffer[1] === 0x49 &&
    buffer[2] === 0x46 &&
    buffer[3] === 0x46 &&
    buffer[8] === 0x57 &&
    buffer[9] === 0x45 &&
    buffer[10] === 0x42 &&
    buffer[11] === 0x50
  ) {
    return { mime: "image/webp", ext: ".webp" };
  }

  return null;
}

/**
 * Valida e decodifica a lista de imagens de referência enviadas no payload JSON da edição cirúrgica.
 */
export function parseEditReferenceImagesInput(
  raw: unknown
):
  | { ok: true; images: ValidatedEditReferenceImage[] }
  | { ok: false; error: string } {
  if (raw === undefined || raw === null) {
    return { ok: true, images: [] };
  }
  if (!Array.isArray(raw)) {
    return { ok: false, error: "referenceImages deve ser uma lista de imagens." };
  }
  if (raw.length === 0) {
    return { ok: true, images: [] };
  }
  if (raw.length > MAX_EDIT_REFERENCE_IMAGES) {
    return {
      ok: false,
      error: `Envie no máximo ${MAX_EDIT_REFERENCE_IMAGES} imagens de referência por ajuste.`,
    };
  }

  const images: ValidatedEditReferenceImage[] = [];
  let totalBytes = 0;

  for (let i = 0; i < raw.length; i++) {
    const item = raw[i];
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      return { ok: false, error: `Imagem de referência #${i + 1} inválida.` };
    }
    const rec = item as Record<string, unknown>;
    const rawDataUrl = typeof rec.dataUrl === "string" ? rec.dataUrl.trim() : "";
    if (!rawDataUrl) {
      return { ok: false, error: `Imagem de referência #${i + 1} está vazia.` };
    }

    const match = DATA_URL_RE.exec(rawDataUrl);
    if (!match) {
      return {
        ok: false,
        error: `Imagem #${i + 1} em formato não suportado. Use PNG, JPG ou WebP.`,
      };
    }

    const base64Payload = match[2].replace(/\s+/g, "");
    const estimatedBytes = Math.floor((base64Payload.length * 3) / 4);
    if (estimatedBytes <= 0 || estimatedBytes > MAX_EDIT_REFERENCE_IMAGE_BYTES + 1024) {
      return {
        ok: false,
        error: `Imagem #${i + 1} excede o limite de ${Math.round(MAX_EDIT_REFERENCE_IMAGE_BYTES / (1024 * 1024))} MB.`,
      };
    }

    const buffer = Buffer.from(base64Payload, "base64");
    if (buffer.byteLength <= 0 || buffer.byteLength > MAX_EDIT_REFERENCE_IMAGE_BYTES) {
      return {
        ok: false,
        error: `Imagem #${i + 1} excede o limite de ${Math.round(MAX_EDIT_REFERENCE_IMAGE_BYTES / (1024 * 1024))} MB.`,
      };
    }

    const detected = detectSafeRasterImageFormat(buffer);
    if (!detected) {
      return {
        ok: false,
        error: `Imagem #${i + 1} corrompida ou não é um PNG, JPG ou WebP válido.`,
      };
    }

    totalBytes += buffer.byteLength;
    if (totalBytes > MAX_EDIT_REFERENCE_TOTAL_BYTES) {
      return {
        ok: false,
        error: `O conjunto de imagens excede o limite total de ${Math.round(MAX_EDIT_REFERENCE_TOTAL_BYTES / (1024 * 1024))} MB.`,
      };
    }

    images.push({
      label: sanitizeImageLabel(rec.name, i, detected.ext),
      mime: detected.mime,
      ext: detected.ext,
      sizeBytes: buffer.byteLength,
      buffer,
    });
  }

  return { ok: true, images };
}

export function buildEditRefBundleStoragePath(
  clientId: string,
  leadId: string | number,
  runId: string
): string {
  const rawClient = String(clientId ?? "").trim();
  const rawLead = String(leadId ?? "").trim();
  const rawRun = String(runId ?? "").trim();
  const cleanClient = sanitizePathSegment(rawClient);
  const cleanLead = sanitizePathSegment(rawLead);
  const cleanRun = sanitizePathSegment(rawRun);

  if (
    !cleanClient ||
    !cleanLead ||
    !cleanRun ||
    cleanClient !== rawClient ||
    cleanLead !== rawLead ||
    cleanRun !== rawRun ||
    !SAFE_SEGMENT_RE.test(cleanClient) ||
    !SAFE_SEGMENT_RE.test(cleanLead) ||
    !SAFE_RUN_ID_RE.test(cleanRun)
  ) {
    throw new Error("Identificadores inválidos para armazenar referências visuais da edição.");
  }

  const bundlePath = `${cleanClient}/lead-${cleanLead}/edit-refs/edit-ref-${cleanRun}.zip`;
  if (!isSafeTenantArchivePath(bundlePath, cleanClient)) {
    throw new Error("Caminho de referências visuais violou isolamento multi-tenant.");
  }
  return bundlePath;
}

export function isSafeEditRefBundlePath(
  bundlePath: string,
  clientId: string,
  leadId: string | number
): boolean {
  const trimmed = typeof bundlePath === "string" ? bundlePath.trim() : "";
  const cleanClient = sanitizePathSegment(clientId);
  const cleanLead = sanitizePathSegment(leadId);
  if (!trimmed || !cleanClient || !cleanLead) return false;
  if (cleanClient !== String(clientId ?? "").trim()) return false;
  if (cleanLead !== String(leadId ?? "").trim()) return false;
  if (!isSafeTenantArchivePath(trimmed, cleanClient)) return false;

  const prefix = `${cleanClient}/lead-${cleanLead}/edit-refs/`;
  if (!trimmed.startsWith(prefix)) return false;
  const fileName = trimmed.slice(prefix.length);
  return /^edit-ref-[a-zA-Z0-9_-]{4,64}\.zip$/.test(fileName);
}

async function storageBlobToBuffer(data: unknown): Promise<Buffer | null> {
  if (!data) return null;
  if (Buffer.isBuffer(data)) return data;
  if (data instanceof Uint8Array) return Buffer.from(data);
  if (typeof (data as { arrayBuffer?: unknown }).arrayBuffer === "function") {
    const ab = await (data as { arrayBuffer: () => Promise<ArrayBuffer> }).arrayBuffer();
    return Buffer.from(ab);
  }
  return null;
}

/**
 * Empacota até 3 imagens de referência do operador em um ZIP STORE privado no bucket
 * `site-previews-zips` sob `${clientId}/lead-${leadId}/edit-refs/edit-ref-${runId}.zip`.
 * Mantém o JSONB do Postgres leve (zero base64 no banco) e funciona entre containers na VPS.
 */
export async function uploadEditReferenceImagesBundle(params: {
  clientId: string;
  leadId: string | number;
  runId: string;
  images: ValidatedEditReferenceImage[];
  supabase?: typeof supabaseAdmin;
}): Promise<EditReferenceBundleUploadResult> {
  try {
    const db = params.supabase ?? supabaseAdmin;
    if (!db) {
      return { ok: false, error: "Armazenamento temporário indisponível para anexos da edição." };
    }
    if (!Array.isArray(params.images) || params.images.length === 0) {
      return { ok: false, error: "Nenhuma imagem válida para armazenar." };
    }
    if (params.images.length > MAX_EDIT_REFERENCE_IMAGES) {
      return {
        ok: false,
        error: `Limite máximo de ${MAX_EDIT_REFERENCE_IMAGES} imagens de referência excedido.`,
      };
    }

    const bundlePath = buildEditRefBundleStoragePath(
      params.clientId,
      params.leadId,
      params.runId
    );

    const zip = new JSZip();
    const files: Array<{
      entryName: string;
      label: string;
      mime: SafeEditReferenceMime;
      sizeBytes: number;
    }> = [];

    for (let i = 0; i < params.images.length; i++) {
      const img = params.images[i];
      const detected = detectSafeRasterImageFormat(img.buffer);
      if (!detected) {
        return { ok: false, error: `Imagem #${i + 1} inválida ao empacotar.` };
      }
      const entryName = `ref-${i + 1}${detected.ext}`;
      zip.file(entryName, img.buffer, { compression: "STORE" });
      files.push({
        entryName,
        label: img.label,
        mime: detected.mime,
        sizeBytes: img.buffer.byteLength,
      });
    }

    zip.file(
      "manifest.json",
      JSON.stringify({ version: 1, files }, null, 2),
      { compression: "DEFLATE" }
    );

    const zipBuffer = await zip.generateAsync({ type: "nodebuffer" });
    await ensurePreviewZipBucket(db);

    const bucket = db.storage.from(PREVIEW_ZIP_BUCKET);
    const { error: uploadErr } = await bucket.upload(bundlePath, zipBuffer, {
      contentType: "application/zip",
      upsert: true,
    });

    if (uploadErr) {
      return {
        ok: false,
        error: `Falha ao salvar imagens de referência: ${uploadErr.message}`,
      };
    }

    return {
      ok: true,
      bundlePath,
      count: files.length,
      files,
    };
  } catch (err: unknown) {
    return {
      ok: false,
      error:
        err instanceof Error
          ? err.message
          : String(err ?? "Erro ao salvar imagens de referência da edição."),
    };
  }
}

/**
 * Baixa o pacote privado de referências visuais do operador e materializa em
 * `.impeccable/edit-refs/ref-N.<ext>` dentro do workspace temporário.
 * Como `.impeccable/` está bloqueado em `DEPLOY_BLOCKED_DIRS` e começa com `.`,
 * esses arquivos NUNCA entram no deploy da Vercel nem no ZIP offline do cliente.
 */
export async function materializeEditReferenceImagesToWorkspace(params: {
  clientId: string;
  leadId: string | number;
  bundlePath: string;
  workspaceDir: string;
  supabase?: typeof supabaseAdmin;
}): Promise<MaterializedEditReferenceImages> {
  const empty: MaterializedEditReferenceImages = {
    relativePaths: [],
    absolutePaths: [],
    labels: [],
  };

  try {
    const db = params.supabase ?? supabaseAdmin;
    if (!db) return empty;

    if (!isSafeEditRefBundlePath(params.bundlePath, params.clientId, params.leadId)) {
      return empty;
    }

    const bucket = db.storage.from(PREVIEW_ZIP_BUCKET);
    const { data, error: downloadErr } = await bucket.download(params.bundlePath);
    if (downloadErr || !data) {
      return empty;
    }

    const zipBuf = await storageBlobToBuffer(data);
    if (!zipBuf || zipBuf.byteLength === 0 || zipBuf.byteLength > MAX_EDIT_REQUEST_JSON_BYTES) {
      return empty;
    }

    const zip = await JSZip.loadAsync(zipBuf);
    let manifestLabels = new Map<string, string>();
    const manifestEntry = zip.file("manifest.json");
    if (manifestEntry) {
      try {
        const rawManifest = JSON.parse(await manifestEntry.async("string")) as {
          files?: Array<{ entryName?: unknown; label?: unknown }>;
        };
        if (Array.isArray(rawManifest?.files)) {
          manifestLabels = new Map(
            rawManifest.files
              .filter(
                (f): f is { entryName: string; label: string } =>
                  typeof f?.entryName === "string" && typeof f?.label === "string"
              )
              .map((f) => [f.entryName, f.label])
          );
        }
      } catch {
        // ignora manifest malformado
      }
    }

    const refsDirAbs = path.join(params.workspaceDir, ".impeccable", "edit-refs");
    const entryNames = Object.keys(zip.files)
      .filter((name) => !zip.files[name].dir && ENTRY_NAME_RE.test(name))
      .sort()
      .slice(0, MAX_EDIT_REFERENCE_IMAGES);

    if (entryNames.length === 0) return empty;

    await fs.mkdir(refsDirAbs, { recursive: true });
    let totalBytes = 0;

    for (const entryName of entryNames) {
      const entry = zip.files[entryName];
      const buf = await entry.async("nodebuffer");
      if (buf.byteLength <= 0 || buf.byteLength > MAX_EDIT_REFERENCE_IMAGE_BYTES) {
        continue;
      }
      totalBytes += buf.byteLength;
      if (totalBytes > MAX_EDIT_REFERENCE_TOTAL_BYTES) {
        break;
      }
      const detected = detectSafeRasterImageFormat(buf);
      if (!detected) continue;

      const safeFileName = path.posix.basename(entryName);
      const absPath = path.join(refsDirAbs, safeFileName);
      const resolvedRoot = path.resolve(refsDirAbs);
      const resolvedTarget = path.resolve(absPath);
      if (!resolvedTarget.startsWith(resolvedRoot + path.sep)) {
        continue;
      }

      await fs.writeFile(resolvedTarget, buf);
      empty.relativePaths.push(`.impeccable/edit-refs/${safeFileName}`);
      empty.absolutePaths.push(resolvedTarget);
      empty.labels.push(manifestLabels.get(safeFileName) || safeFileName);
    }

    return empty;
  } catch {
    return empty;
  }
}

/**
 * Remove um pacote específico de referências visuais do Storage privado (best-effort).
 */
export async function deleteEditReferenceImagesBundle(params: {
  clientId: string;
  leadId: string | number;
  bundlePath: string | null | undefined;
  supabase?: typeof supabaseAdmin;
}): Promise<boolean> {
  try {
    const db = params.supabase ?? supabaseAdmin;
    const bundlePath = typeof params.bundlePath === "string" ? params.bundlePath.trim() : "";
    if (!db || !bundlePath) return false;
    if (!isSafeEditRefBundlePath(bundlePath, params.clientId, params.leadId)) {
      return false;
    }
    const bucket = db.storage.from(PREVIEW_ZIP_BUCKET);
    const { error } = await bucket.remove([bundlePath]);
    return !error;
  } catch {
    return false;
  }
}
