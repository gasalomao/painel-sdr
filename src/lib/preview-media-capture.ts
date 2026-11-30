import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { isSafePublicHttpUrl } from "@/lib/instagram-enrichment";

const execFileAsync = promisify(execFile);

export type PreviewCaptureMode = "video" | "pdf";

export interface PreviewMediaCaptureParams {
  url: string;
  mode: PreviewCaptureMode;
  companySlug?: string | null;
  viewportWidth?: number;
  viewportHeight?: number;
  scrollDurationMs?: number;
}

export interface PreviewMediaCaptureResult {
  ok: boolean;
  mode: PreviewCaptureMode;
  format?: "mp4" | "webm" | "pdf";
  mimeType?: string;
  fileName?: string;
  base64?: string;
  byteLength?: number;
  code?: "invalid_url" | "ssrf_blocked" | "playwright_unavailable" | "capture_failed";
  error?: string;
}

export function validatePreviewCaptureUrl(
  rawUrl: string | null | undefined
): { ok: true; url: string } | { ok: false; code: "invalid_url" | "ssrf_blocked"; error: string } {
  const clean = String(rawUrl || "").trim();
  if (!clean) {
    return { ok: false, code: "invalid_url", error: "Informe a URL da prévia para captura." };
  }
  let parsed: URL;
  try {
    parsed = new URL(clean);
  } catch {
    return { ok: false, code: "invalid_url", error: "URL da prévia inválida." };
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    return { ok: false, code: "ssrf_blocked", error: "Protocolo não permitido para captura de mídia." };
  }
  if (!isSafePublicHttpUrl(clean)) {
    return {
      ok: false,
      code: "ssrf_blocked",
      error: "URL bloqueada por segurança (endereços locais, privados ou IP literal não são permitidos).",
    };
  }
  return { ok: true, url: parsed.toString() };
}

function sanitizeFileSlug(raw?: string | null): string {
  const clean = String(raw || "previa")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 36);
  return clean || "previa";
}

async function tryConvertWebmToMp4(webmPath: string, mp4Path: string): Promise<boolean> {
  try {
    await execFileAsync(
      "ffmpeg",
      [
        "-y",
        "-i",
        webmPath,
        "-c:v",
        "libx264",
        "-pix_fmt",
        "yuv420p",
        "-movflags",
        "+faststart",
        mp4Path,
      ],
      { timeout: 30_000 }
    );
    const stat = await fs.stat(mp4Path);
    return stat.size > 0;
  } catch {
    return false;
  }
}

interface PlaywrightBrowserLike {
  newContext: (opts: Record<string, unknown>) => Promise<PlaywrightContextLike>;
  close: () => Promise<void>;
}

interface PlaywrightContextLike {
  newPage: () => Promise<PlaywrightPageLike>;
  close: () => Promise<void>;
}

interface PlaywrightPageLike {
  goto: (url: string, opts?: Record<string, unknown>) => Promise<unknown>;
  waitForTimeout: (ms: number) => Promise<void>;
  evaluate: <T, A = undefined>(fn: (arg: A) => T, arg?: A) => Promise<T>;
  pdf: (opts: Record<string, unknown>) => Promise<Buffer>;
  video: () => { path: () => Promise<string> } | null;
}

interface PlaywrightModuleLike {
  chromium?: {
    launch: (opts: Record<string, unknown>) => Promise<PlaywrightBrowserLike>;
  };
}

async function loadPlaywright(): Promise<PlaywrightModuleLike | null> {
  try {
    const modName = "playwright";
    const mod = (await import(/* webpackIgnore: true */ modName)) as unknown as PlaywrightModuleLike;
    return mod?.chromium ? mod : null;
  } catch {
    return null;
  }
}

/**
 * Captura vídeo mobile (390×844) com rolagem suave do topo ao rodapé (MP4 se ffmpeg disponível, ou WebM)
 * ou PDF full-page da prévia. Sempre valida URL contra SSRF antes de abrir o navegador.
 */
export async function capturePreviewMedia(
  params: PreviewMediaCaptureParams
): Promise<PreviewMediaCaptureResult> {
  const mode: PreviewCaptureMode = params.mode === "pdf" ? "pdf" : "video";
  const validated = validatePreviewCaptureUrl(params.url);
  if (!validated.ok) {
    return {
      ok: false,
      mode,
      code: validated.code,
      error: validated.error,
    };
  }

  const pw = await loadPlaywright();
  if (!pw?.chromium) {
    return {
      ok: false,
      mode,
      code: "playwright_unavailable",
      error:
        "Playwright/Chromium não está disponível neste ambiente de execução. Envie o link rastreável da prévia ou habilite o Chromium no container.",
    };
  }

  const width = Math.max(320, Math.min(1440, Number(params.viewportWidth) || 390));
  const height = Math.max(568, Math.min(2000, Number(params.viewportHeight) || 844));
  const scrollDurationMs = Math.max(2000, Math.min(15000, Number(params.scrollDurationMs) || 6000));
  const slug = sanitizeFileSlug(params.companySlug);
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "preview-capture-"));
  let browser: PlaywrightBrowserLike | null = null;

  try {
    try {
      browser = await pw.chromium.launch({
        headless: true,
        args: ["--no-sandbox", "--disable-setuid-sandbox", "--disable-dev-shm-usage"],
      });
    } catch (launchErr: unknown) {
      const msg = launchErr instanceof Error ? launchErr.message : String(launchErr);
      return {
        ok: false,
        mode,
        code: "playwright_unavailable",
        error: `Chromium indisponível no container em runtime (${msg}).`,
      };
    }

    if (mode === "pdf") {
      const context = await browser.newContext({
        viewport: { width: 1280, height: 900 },
        deviceScaleFactor: 1,
      });
      const page = await context.newPage();
      await page.goto(validated.url, { waitUntil: "networkidle", timeout: 25_000 });
      await page.waitForTimeout(800);
      const pdfBuffer = await page.pdf({
        format: "A4",
        printBackground: true,
        margin: { top: "10mm", right: "10mm", bottom: "10mm", left: "10mm" },
      });
      await context.close();
      return {
        ok: true,
        mode: "pdf",
        format: "pdf",
        mimeType: "application/pdf",
        fileName: `${slug}-previa.pdf`,
        base64: pdfBuffer.toString("base64"),
        byteLength: pdfBuffer.byteLength,
      };
    }

    const context = await browser.newContext({
      viewport: { width, height },
      recordVideo: {
        dir: tmpDir,
        size: { width, height },
      },
    });
    const page = await context.newPage();
    await page.goto(validated.url, { waitUntil: "networkidle", timeout: 25_000 });
    await page.waitForTimeout(900);

    const totalHeight = await page.evaluate(() => {
      return Math.max(
        document.body?.scrollHeight || 0,
        document.documentElement?.scrollHeight || 0,
        window.innerHeight || 844
      );
    });

    const maxScroll = Math.max(0, totalHeight - height);
    const steps = 12;
    const stepDelay = Math.max(150, Math.round(scrollDurationMs / steps));
    for (let i = 1; i <= steps; i += 1) {
      const targetY = Math.round((maxScroll * i) / steps);
      await page.evaluate((y: number) => {
        window.scrollTo({ top: y, behavior: "smooth" });
      }, targetY);
      await page.waitForTimeout(stepDelay);
    }
    await page.waitForTimeout(600);

    const videoHandle = page.video();
    await context.close();
    const webmPath = videoHandle ? await videoHandle.path() : null;
    if (!webmPath) {
      return {
        ok: false,
        mode: "video",
        code: "capture_failed",
        error: "Não foi possível gravar o vídeo da prévia.",
      };
    }

    const mp4Path = path.join(tmpDir, `${slug}-previa.mp4`);
    const converted = await tryConvertWebmToMp4(webmPath, mp4Path);
    const finalPath = converted ? mp4Path : webmPath;
    const buffer = await fs.readFile(finalPath);

    return {
      ok: true,
      mode: "video",
      format: converted ? "mp4" : "webm",
      mimeType: converted ? "video/mp4" : "video/webm",
      fileName: `${slug}-previa-mobile.${converted ? "mp4" : "webm"}`,
      base64: buffer.toString("base64"),
      byteLength: buffer.byteLength,
    };
  } catch (err: unknown) {
    return {
      ok: false,
      mode,
      code: "capture_failed",
      error: err instanceof Error ? err.message : "Falha ao capturar mídia da prévia.",
    };
  } finally {
    if (browser) {
      await browser.close().catch(() => {});
    }
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}
