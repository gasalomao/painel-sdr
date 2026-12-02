import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import dns from "node:dns/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { isSafePublicHttpUrl } from "@/lib/instagram-enrichment";
import { isPrivateOrLocalHost } from "@/lib/url-guard";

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

const MAX_CONCURRENT_CAPTURES = 2;
let activeCaptures = 0;
const captureWaiters: Array<() => void> = [];

async function acquireCaptureSlot(): Promise<() => void> {
  if (activeCaptures < MAX_CONCURRENT_CAPTURES) {
    activeCaptures += 1;
    return () => {
      activeCaptures = Math.max(0, activeCaptures - 1);
      const next = captureWaiters.shift();
      if (next) next();
    };
  }
  await new Promise<void>((resolve) => {
    captureWaiters.push(resolve);
  });
  activeCaptures += 1;
  return () => {
    activeCaptures = Math.max(0, activeCaptures - 1);
    const next = captureWaiters.shift();
    if (next) next();
  };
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
  if (isPrivateOrLocalHost(parsed.hostname) || !isSafePublicHttpUrl(clean)) {
    return {
      ok: false,
      code: "ssrf_blocked",
      error: "URL bloqueada por segurança (endereços locais, privados ou IP literal não são permitidos).",
    };
  }
  return { ok: true, url: parsed.toString() };
}

async function assertUrlSafeWithDns(rawUrl: string): Promise<{ ok: true; url: string } | { ok: false; error: string }> {
  const base = validatePreviewCaptureUrl(rawUrl);
  if (!base.ok) return { ok: false, error: base.error };

  let parsed: URL;
  try {
    parsed = new URL(base.url);
  } catch {
    return { ok: false, error: "URL inválida." };
  }

  try {
    const records = await dns.lookup(parsed.hostname, { all: true });
    if (!records || records.length === 0) {
      return { ok: false, error: "Host não resolvido no DNS." };
    }
    for (const rec of records) {
      if (isPrivateOrLocalHost(rec.address)) {
        return { ok: false, error: "Destino resolve para IP privado/loopback/link-local bloqueado (SSRF)." };
      }
    }
  } catch {
    return { ok: false, error: "Falha ao resolver DNS do destino." };
  }

  return { ok: true, url: base.url };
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

function resolveChromeExecutablePath(): string | undefined {
  const envPath = String(process.env.PUPPETEER_EXECUTABLE_PATH || "").trim();
  if (envPath) return envPath;

  if (os.platform() === "win32") {
    const candidates = [
      "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
      "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
      "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
    ];
    return candidates.find((p) => fs.existsSync(p));
  }

  const linuxPaths = [
    "/usr/bin/chromium-browser",
    "/usr/bin/chromium",
    "/usr/bin/google-chrome-stable",
    "/usr/bin/google-chrome",
  ];
  return linuxPaths.find((p) => fs.existsSync(p));
}

async function encodeFramesToVideo(
  framesPattern: string,
  mp4Path: string,
  webmPath: string,
  fps: number,
): Promise<{ format: "mp4" | "webm"; filePath: string } | null> {
  try {
    await execFileAsync(
      "ffmpeg",
      [
        "-y",
        "-framerate",
        String(fps),
        "-i",
        framesPattern,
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
    const stat = await fsp.stat(mp4Path);
    if (stat.size > 0) return { format: "mp4", filePath: mp4Path };
  } catch {
    // tenta fallback WebM
  }

  try {
    await execFileAsync(
      "ffmpeg",
      [
        "-y",
        "-framerate",
        String(fps),
        "-i",
        framesPattern,
        "-c:v",
        "libvpx",
        "-b:v",
        "1M",
        webmPath,
      ],
      { timeout: 30_000 }
    );
    const stat = await fsp.stat(webmPath);
    if (stat.size > 0) return { format: "webm", filePath: webmPath };
  } catch {
    // ffmpeg ausente
  }

  return null;
}

function isSubresourceUrlAllowed(rawUrl: string): boolean {
  const s = String(rawUrl || "").trim();
  if (!s) return false;
  if (s.startsWith("data:") || s.startsWith("blob:") || s === "about:blank") return true;
  try {
    const u = new URL(s);
    if (u.protocol !== "https:" && u.protocol !== "http:") return false;
    return !isPrivateOrLocalHost(u.hostname);
  } catch {
    return false;
  }
}

/**
 * Captura vídeo mobile (390×844) com rolagem suave do topo ao rodapé (MP4/WebM via ffmpeg)
 * ou PDF full-page da prévia usando `puppeteer-core`.
 * Valida URL inicial, DNS e cada request/redirect contra SSRF e limita concorrência (máx 2).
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

  const dnsCheck = await assertUrlSafeWithDns(validated.url);
  if (!dnsCheck.ok) {
    return {
      ok: false,
      mode,
      code: "ssrf_blocked",
      error: dnsCheck.error,
    };
  }

  let puppeteerCore: typeof import("puppeteer-core");
  try {
    puppeteerCore = await import("puppeteer-core");
  } catch {
    return {
      ok: false,
      mode,
      code: "playwright_unavailable",
      error: "puppeteer-core não está disponível neste ambiente de execução.",
    };
  }

  const executablePath = resolveChromeExecutablePath();
  if (!executablePath) {
    return {
      ok: false,
      mode,
      code: "playwright_unavailable",
      error:
        "Chromium/Chrome não está disponível neste ambiente de execução. Configure PUPPETEER_EXECUTABLE_PATH ou instale o Chromium no container.",
    };
  }

  const releaseSlot = await acquireCaptureSlot();
  const width = Math.max(320, Math.min(1440, Number(params.viewportWidth) || 390));
  const height = Math.max(568, Math.min(2000, Number(params.viewportHeight) || 844));
  const scrollDurationMs = Math.max(2000, Math.min(15000, Number(params.scrollDurationMs) || 6000));
  const slug = sanitizeFileSlug(params.companySlug);
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "preview-capture-"));
  let browser: import("puppeteer-core").Browser | null = null;

  try {
    try {
      browser = await puppeteerCore.default.launch({
        headless: true,
        executablePath,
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

    const page = await browser.newPage();
    await page.setRequestInterception(true);
    let ssrfBlockedError: string | null = null;

    page.on("request", (req) => {
      const reqUrl = req.url();
      if (!isSubresourceUrlAllowed(reqUrl)) {
        if (req.isNavigationRequest()) {
          ssrfBlockedError = "Redirecionamento ou URL bloqueada por proteção SSRF.";
        }
        void req.abort("accessdenied").catch(() => {});
        return;
      }
      if (req.isNavigationRequest()) {
        void assertUrlSafeWithDns(reqUrl)
          .then((res) => {
            if (!res.ok) {
              ssrfBlockedError = res.error;
              return req.abort("accessdenied");
            }
            return req.continue();
          })
          .catch(() => req.abort("accessdenied"));
        return;
      }
      void req.continue().catch(() => {});
    });

    if (mode === "pdf") {
      await page.setViewport({ width: 1280, height: 900, deviceScaleFactor: 1 });
      await page.goto(validated.url, { waitUntil: "networkidle2", timeout: 25_000 });
      if (ssrfBlockedError) {
        return { ok: false, mode: "pdf", code: "ssrf_blocked", error: ssrfBlockedError };
      }
      const finalCheck = validatePreviewCaptureUrl(page.url());
      if (!finalCheck.ok) {
        return { ok: false, mode: "pdf", code: "ssrf_blocked", error: finalCheck.error };
      }
      await new Promise((r) => setTimeout(r, 800));
      const pdfBytes = await page.pdf({
        format: "A4",
        printBackground: true,
        margin: { top: "10mm", right: "10mm", bottom: "10mm", left: "10mm" },
      });
      const pdfBuffer = Buffer.from(pdfBytes);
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

    await page.setViewport({ width, height, deviceScaleFactor: 1 });
    await page.goto(validated.url, { waitUntil: "networkidle2", timeout: 25_000 });
    if (ssrfBlockedError) {
      return { ok: false, mode: "video", code: "ssrf_blocked", error: ssrfBlockedError };
    }
    const finalCheck = validatePreviewCaptureUrl(page.url());
    if (!finalCheck.ok) {
      return { ok: false, mode: "video", code: "ssrf_blocked", error: finalCheck.error };
    }
    await new Promise((r) => setTimeout(r, 900));

    const totalHeight = await page.evaluate(() => {
      return Math.max(
        document.body?.scrollHeight || 0,
        document.documentElement?.scrollHeight || 0,
        window.innerHeight || 844
      );
    });

    const maxScroll = Math.max(0, totalHeight - height);
    const totalFrames = 18;
    const stepDelay = Math.max(120, Math.round(scrollDurationMs / totalFrames));
    for (let i = 0; i < totalFrames; i += 1) {
      const targetY = Math.round((maxScroll * i) / Math.max(1, totalFrames - 1));
      await page.evaluate((y: number) => {
        window.scrollTo({ top: y, behavior: "instant" });
      }, targetY);
      await new Promise((r) => setTimeout(r, stepDelay));
      const framePath = path.join(tmpDir, `frame-${String(i + 1).padStart(4, "0")}.png`);
      await page.screenshot({ path: framePath, type: "png" });
    }

    const mp4Path = path.join(tmpDir, `${slug}-previa.mp4`);
    const webmPath = path.join(tmpDir, `${slug}-previa.webm`);
    const encoded = await encodeFramesToVideo(path.join(tmpDir, "frame-%04d.png"), mp4Path, webmPath, 3);
    if (!encoded) {
      return {
        ok: false,
        mode: "video",
        code: "capture_failed",
        error: "Não foi possível codificar o vídeo da prévia (ffmpeg indisponível).",
      };
    }

    const buffer = await fsp.readFile(/*turbopackIgnore: true*/ encoded.filePath);
    return {
      ok: true,
      mode: "video",
      format: encoded.format,
      mimeType: encoded.format === "mp4" ? "video/mp4" : "video/webm",
      fileName: `${slug}-previa-mobile.${encoded.format}`,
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
    await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    releaseSlot();
  }
}
