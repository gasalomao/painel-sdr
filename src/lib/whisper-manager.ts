/**
 * Whisper.cpp — transcrição de áudio GRATUITA e LOCAL (sem API, sem token).
 *
 * POR QUE EXISTE: o painel transcrevia áudios só com o Gemini (multimodal),
 * gastando token. Aqui é a alternativa 100% grátis: o whisper.cpp roda no
 * próprio servidor (CPU), baixado uma vez e cacheado em disco. Ideal pra quem
 * não quer/tem API key ou quer economizar. O fluxo do webhook chama o whisper
 * PRIMEIRO; se falhar, cai pro Gemini (fallback) — nunca perde um áudio.
 *
 * COMO FUNCIONA:
 *   1. ensureWhisper(): baixa o binário (whisper-cli) + modelo
 *      (tamanho varia por modelo: base 148MB, small 465MB, medium 1.46GB;
 *      pro disco (.whisper/). Idempotente — só baixa 1x, cacheia.
 *   2. transcribeAudioWithWhisper(base64, mime): decodifica o áudio, converte
 *      pra WAV 16kHz (whisper.cpp exige) com ffmpeg, roda whisper-cli em CPU
 *      e devolve o texto. Retorna null em falha (caller cai no fallback).
 *
 * Requisitos no container: ffmpeg + libc6-compat (binário Ubuntu roda no Alpine
 * via libc6-compat). Veja Dockerfile.
 *
 * Server-only (fs/child_process). Env WHISPER_DISABLED=1 desliga (cai direto
 * no Gemini). Env WHISPER_MODEL seleciona o modelo (ver Dockerfile).
 */

import fs from "fs";
import { randomUUID } from "crypto";
import os from "os";
import path from "path";
import { spawn, execFile } from "child_process";
import { promisify } from "util";

const execFileAsync = promisify(execFile);

const WHISPER_DISABLED = /^(1|true|yes)$/i.test(process.env.WHISPER_DISABLED || "");

/**
 * Diretório do whisper (binário + modelo). Mesma estratégia do gateway-proxy:
 * env → cwd → tmp (sempre gravável).
 */
function dirWritable(d: string): boolean {
  try {
    fs.mkdirSync(d, { recursive: true });
    fs.accessSync(d, fs.constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

function resolveBaseDir(): string {
  const candidates = [
    process.env.WHISPER_DIR,
    path.join(process.cwd(), ".whisper"),
    path.join(os.tmpdir(), "painel-whisper"),
  ].filter(Boolean) as string[];
  for (const c of candidates) if (dirWritable(c)) return c;
  return path.join(process.cwd(), ".whisper");
}

const DIR = resolveBaseDir();
const BIN_DIR = path.join(DIR, "bin");
const BIN_PATH = path.join(BIN_DIR, "whisper-cli");
const BINPATH_PATH = path.join(DIR, "bin-path.txt");

function getModelName(): string {
  return process.env.WHISPER_MODEL || "ggml-base.bin";
}
function getModelPath(): string {
  return path.join(/*turbopackIgnore: true*/ DIR, getModelName());
}
function getModelUrl(): string {
  return `https://huggingface.co/ggerganov/whisper.cpp/resolve/main/${getModelName()}`;
}

// Releases oficiais: github.com/ggml-org/whisper.cpp/releases
const WHISPER_VERSION = "v1.8.7"; // pinado pra estabilidade; bump manual
// Binário certo por plataforma — antes baixava só o binário Linux e QUEBRAVA
// no Windows do usuário (wine não existe). Agora win32 baixa .zip com .exe.
const IS_WINDOWS = process.platform === "win32";
const BIN_ASSET = IS_WINDOWS
  ? "whisper-bin-x64.zip"
  : "whisper-bin-ubuntu-x64.tar.gz";
const BIN_URL = `https://github.com/ggml-org/whisper.cpp/releases/download/${WHISPER_VERSION}/${BIN_ASSET}`;

function readText(p: string): string | null {
  try { return fs.readFileSync(p, "utf8").trim() || null; } catch { return null; }
}

/**
 * Binário do whisper está pronto? Checa o bin-path.txt (aponta pro executável
 * real, que pode estar em subpasta do tar.gz extraído).
 */
export function isWhisperInstalled(): boolean {
  const p = readText(BINPATH_PATH);
  return !!(p && fs.existsSync(/*turbopackIgnore: true*/ p) && fs.existsSync(/*turbopackIgnore: true*/ getModelPath()));
}

/**
 * Baixa e instala o whisper (binário + modelo) em runtime. Idempotente — só
 * baixa o que falta. Mesmo padrão do installProxy() do gateway-proxy-manager.
 * Pode demorar na 1ª vez (modelo + binário); depois é instantâneo.
 */
let ensureWhisperInFlight: Promise<{ binPath: string; modelPath: string }> | null = null;

async function ensureWhisperInternal(): Promise<{ binPath: string; modelPath: string }> {
  if (WHISPER_DISABLED) throw new Error("Whisper desligado via WHISPER_DISABLED.");
  fs.mkdirSync(BIN_DIR, { recursive: true });

  // 1) Binário — baixa o tar.gz, extrai, acha o whisper-cli.
  let binPath = readText(BINPATH_PATH);
  if (!binPath || !fs.existsSync(/*turbopackIgnore: true*/ binPath)) {
    const archivePath = path.join(DIR, BIN_ASSET);
    const res = await fetch(BIN_URL, {
      headers: { "User-Agent": "painel-sdr" },
      signal: AbortSignal.timeout(120000),
    });
    if (!res.ok) throw new Error(`Download do whisper falhou (HTTP ${res.status}).`);
    const buf = Buffer.from(await res.arrayBuffer());
    fs.writeFileSync(archivePath, buf);

    await extractArchive(archivePath, BIN_DIR);
    try { fs.unlinkSync(archivePath); } catch { /* não-fatal */ }

    binPath = findWhisperBinary(BIN_DIR);
    if (!binPath) throw new Error("Binário whisper-cli não encontrado após extrair.");
    if (process.platform !== "win32") {
      try { fs.chmodSync(binPath, 0o755); } catch { /* não-fatal */ }
    }
    fs.writeFileSync(BINPATH_PATH, binPath, "utf8");
  }

  // 2) Modelo — baixa do HuggingFace. Cacheado.
  // GUARD: se o modelo configurado não existe mas JÁ existe outro ggml-*.bin
  // em disco (Docker baixa 1 no build), usa o existente em vez de baixar
  // gigabytes em runtime na VPS (medium = 1.46GB + 3GB RAM — mata VPS humilde).
  const _modelPath = getModelPath();
  if (!fs.existsSync(/*turbopackIgnore: true*/ _modelPath)) {
    try {
      const local = fs.readdirSync(/*turbopackIgnore: true*/ DIR).filter(f => /^ggml-.*\.bin$/i.test(f));
      if (local.length > 0) {
        console.warn(`[whisper] modelo ${getModelName()} ausente — usando ${local[0]} já presente (sem download).`);
        process.env.WHISPER_MODEL = local[0];
        return { binPath, modelPath: path.join(/*turbopackIgnore: true*/ DIR, local[0]) };
      }
    } catch { /* cai no download abaixo */ }
    const modelDownloadTimeoutMs = Math.min(
      180_000,
      Math.max(10_000, Number(process.env.WHISPER_DOWNLOAD_TIMEOUT_MS) || 60_000),
    );
    const res = await fetch(getModelUrl(), {
      headers: { "User-Agent": "painel-sdr" },
      signal: AbortSignal.timeout(modelDownloadTimeoutMs),
    });
    if (!res.ok) throw new Error(`Download do modelo whisper falhou (HTTP ${res.status}).`);
    const buf = Buffer.from(await res.arrayBuffer());
    fs.writeFileSync(_modelPath, buf);
  }

  return { binPath, modelPath: _modelPath };
}

export async function ensureWhisper(): Promise<{ binPath: string; modelPath: string }> {
  if (!ensureWhisperInFlight) {
    ensureWhisperInFlight = ensureWhisperInternal().finally(() => {
      ensureWhisperInFlight = null;
    });
  }
  return ensureWhisperInFlight;
}

/** Extrai tar.gz (Linux/Mac) ou zip (Windows). */
function extractArchive(archivePath: string, destDir: string): Promise<void> {
  return new Promise((resolve, reject) => {
    if (archivePath.endsWith(".zip")) {
      const script = `Expand-Archive -LiteralPath '${archivePath.replace(/'/g, "''")}' -DestinationPath '${destDir.replace(/'/g, "''")}' -Force`;
      execFile("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], (err) =>
        err ? reject(new Error(`Falha ao extrair zip: ${err.message}`)) : resolve()
      );
    } else {
      execFile("tar", ["-xzf", archivePath, "-C", destDir], (err) =>
        err ? reject(new Error(`Falha ao extrair tar.gz: ${err.message}`)) : resolve()
      );
    }
  });
}

/** Acha o executável whisper-cli dentro da pasta extraída (nomes variam). */
function findWhisperBinary(dir: string): string | null {
  const candidates: string[] = [];
  const walk = (d: string, depth: number) => {
    if (depth > 3) return;
    let entries: fs.Dirent[] = [];
    try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) { walk(p, depth + 1); continue; }
      const isExe = process.platform === "win32"
        ? e.name.toLowerCase().endsWith(".exe")
        : !e.name.includes(".") || e.name.endsWith(".bin");
      if (!isExe) continue;
      if (/whisper-cli|main|whisper/i.test(e.name)) candidates.push(p);
    }
  };
  walk(dir, 0);
  // Prefere whisper-cli; senão o primeiro candidato executável.
  return candidates.find((p) => /whisper-cli/i.test(p)) || candidates[0] || null;
}

export interface WhisperStatus {
  installed: boolean;
  disabled: boolean;
  model: string;
}

/** Status rápido do whisper (instalado? desligado? qual modelo?). */
export async function getWhisperStatus(): Promise<WhisperStatus> {
  return {
    installed: isWhisperInstalled(),
    disabled: WHISPER_DISABLED,
    model: getModelName(),
  };
}

/**
 * Semáforo de concorrência: cada whisper-cli usa até min(cpus,8) threads.
 * Sem limite, 5 áudios simultâneos starvam o CPU do processo inteiro
 * (webhook + IA + painel). Cap = ¼ dos núcleos, mínimo 1. Demais chamadas
 * ficam na fila FIFO esperando a vez.
 */
const WHISPER_CONCURRENCY = Math.max(1, Math.floor((os.cpus()?.length || 2) / 4));
let whisperActive = 0;
const whisperWaiters: Array<() => void> = [];

/**
 * Mapeia o MIME type de áudio/vídeo para a extensão correta antes da conversão via ffmpeg
 * ou envio multipart ao Groq Whisper.
 * Corrige o bug legado em que `audio/mp4`, `video/mp4` e `audio/aac` (áudios de DM do Instagram)
 * caíam em `.ogg`.
 */
export function resolveAudioExtensionFromMime(mimetype: string | null | undefined): string {
  const mime = String(mimetype || "").toLowerCase();
  if (mime.includes("mpeg") || mime.includes("mp3")) return ".mp3";
  if (mime.includes("wav")) return ".wav";
  if (mime.includes("m4a")) return ".m4a";
  if (mime.includes("mp4")) return ".mp4";
  if (mime.includes("aac")) return ".aac";
  if (mime.includes("webm")) return ".webm";
  if (mime.includes("flac")) return ".flac";
  return ".ogg";
}

const GROQ_TRANSCRIPTION_URL = "https://api.groq.com/openai/v1/audio/transcriptions";
const GROQ_WHISPER_MODEL = "whisper-large-v3-turbo";

/**
 * Transcrição turbo gratuita opcional via Groq Free Tier (`whisper-large-v3-turbo`,
 * até 8h/dia grátis) quando `GROQ_API_KEY` estiver configurada no ambiente.
 * Timeout padrão de 15s; qualquer falha/ausência de chave retorna `null` para
 * fallback transparente ao `whisper.cpp` local (R$ 0).
 */
export async function transcribeWithGroqFreeIfConfigured(
  base64: string,
  mimetype: string,
  opts?: {
    timeoutMs?: number;
    fetchImpl?: typeof fetch;
    apiKey?: string;
    language?: string;
  },
): Promise<string | null> {
  const apiKey = String(opts?.apiKey ?? process.env.GROQ_API_KEY ?? "").trim();
  if (!apiKey) return null;

  const cleanBase64 = String(base64 || "").replace(/^data:.*?;base64,/, "").trim();
  if (!cleanBase64) return null;

  const ext = resolveAudioExtensionFromMime(mimetype);
  const cleanMime = String(mimetype || "audio/ogg").split(";")[0].trim() || "audio/ogg";
  const buffer = Buffer.from(cleanBase64, "base64");
  if (buffer.byteLength === 0) return null;

  const form = new FormData();
  const blob = new Blob([buffer], { type: cleanMime });
  form.append("file", blob, `audio${ext}`);
  form.append("model", GROQ_WHISPER_MODEL);
  form.append("language", opts?.language || "pt");
  form.append("response_format", "json");

  const fetchFn = opts?.fetchImpl || fetch;
  const timeoutMs = Math.max(2000, Math.min(30_000, opts?.timeoutMs ?? 15_000));

  try {
    const res = await fetchFn(GROQ_TRANSCRIPTION_URL, {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}` },
      body: form,
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) {
      console.warn(`[whisper/groq] HTTP ${res.status} — caindo para whisper.cpp local`);
      return null;
    }
    const payload: unknown = await res.json().catch(() => null);
    if (
      typeof payload === "object" &&
      payload !== null &&
      "text" in payload &&
      typeof (payload as { text?: unknown }).text === "string"
    ) {
      const text = (payload as { text: string }).text.trim();
      return text || null;
    }
    return null;
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.warn(`[whisper/groq] falhou (${msg.slice(0, 160)}) — caindo para whisper.cpp local`);
    return null;
  }
}

/**
 * Transcreve um áudio (base64) usando Groq Free (se `GROQ_API_KEY` configurada) com
 * fallback transparente para `whisper.cpp` local (R$ 0). Devolve o texto ou `null`
 * em falha (caller cai no fallback Gemini/OpenRouter).
 *
 * @param base64      Áudio em base64 (pode ter prefixo data:...;base64,)
 * @param mimetype    Mime (audio/ogg, audio/mp4, video/mp4, audio/aac, audio/mpeg, etc.)
 * @param timeoutMs   Timeout do whisper local (default 120s — áudios longos em CPU podem demorar)
 */
export async function transcribeAudioWithWhisper(
  base64: string,
  mimetype: string,
  timeoutMs = 120000,
): Promise<string | null> {
  if (WHISPER_DISABLED) {
    console.warn("[whisper] desligado via WHISPER_DISABLED");
    return null;
  }

  // Turbo cloud gratuito opcional (Groq Free whisper-large-v3-turbo); se ausente ou falhar, segue pro local.
  const groqText = await transcribeWithGroqFreeIfConfigured(base64, mimetype);
  if (groqText) return groqText;

  // Hand-off direto de slot: quem espera recebe o slot DO finalizador
  // (active não muda). Um simples "decrementa e espera o próximo incrementar"
  // tinha janela de microtask onde um caller novo entrava e passava do cap.
  if (whisperActive >= WHISPER_CONCURRENCY) {
    await new Promise<void>((resolve) => whisperWaiters.push(resolve));
  } else {
    whisperActive++;
  }
  try {
    return await transcribeAudioWithWhisperUnqueued(base64, mimetype, timeoutMs);
  } finally {
    const next = whisperWaiters.shift();
    if (next) next();
    else whisperActive--;
  }
}

async function transcribeAudioWithWhisperUnqueued(
  base64: string,
  mimetype: string,
  timeoutMs = 120000,
): Promise<string | null> {
  if (WHISPER_DISABLED) {
    console.warn("[whisper] desligado via WHISPER_DISABLED");
    return null;
  }

  if (!isWhisperInstalled()) {
    console.log("[whisper] não instalado — iniciando ensureWhisper() com timeout controlado...");
    const inlineBudgetMs = Math.min(
      20_000,
      Math.max(1_000, Number(process.env.WHISPER_INLINE_ENSURE_TIMEOUT_MS) || 12_000),
    );
    try {
      const ready = await Promise.race([
        ensureWhisper().then(() => true),
        new Promise<false>((resolve) => setTimeout(() => resolve(false), inlineBudgetMs)),
      ]);
      if (!ready) {
        console.warn(`[whisper] setup excedeu ${inlineBudgetMs}ms — liberando fallback sem travar webhook.`);
        return null;
      }
    } catch (e: unknown) {
      console.error("[whisper] ensureWhisper falhou:", e instanceof Error ? e.message.slice(0, 200) : String(e).slice(0, 200));
      return null;
    }
  }

  const binPath = readText(BINPATH_PATH);
  let modelPath = getModelPath();

  // Safety: se o modelo configurado não existe, procura qualquer ggml-*.bin
  if (!fs.existsSync(/*turbopackIgnore: true*/ modelPath)) {
    console.warn(`[whisper] modelo ${getModelName()} não encontrado em ${modelPath}`);
    try {
      const files = fs.readdirSync(/*turbopackIgnore: true*/ DIR).filter(f => /^ggml-.*\.bin$/i.test(f));
      if (files.length > 0) {
        modelPath = path.join(/*turbopackIgnore: true*/ DIR, files[0]);
        console.warn(`[whisper] usando modelo alternativo: ${files[0]}`);
      } else {
        console.error(`[whisper] NENHUM modelo encontrado em ${DIR}`);
        return null;
      }
    } catch {
      console.error(`[whisper] erro procurando modelos em ${DIR}`);
      return null;
    }
  }

  if (!binPath || !fs.existsSync(/*turbopackIgnore: true*/ binPath)) {
    console.error(`[whisper] binário não encontrado (bin-path.txt=${binPath || "vazio"})`);
    return null;
  }

  // Decodifica base64 → arquivo temporário com extensão certa (inclui .mp4/.aac do Instagram).
  const cleanBase64 = base64.replace(/^data:.*?;base64,/, "");
  const ext = resolveAudioExtensionFromMime(mimetype);
  const tmpDir = path.join(os.tmpdir(), `painel-whisper-${randomUUID()}`);
  fs.mkdirSync(tmpDir, { recursive: true });
  const inputPath = path.join(tmpDir, `input${ext}`);
  const wavPath = path.join(tmpDir, "converted.wav");
  const txtPath = path.join(tmpDir, "converted.wav.txt");

  try {
    fs.writeFileSync(inputPath, Buffer.from(cleanBase64, "base64"));

    // Converte pra WAV 16kHz mono PCM — formato que o whisper.cpp exige.
    // -ar 16000 (sample rate), -ac 1 (mono), -c:a pcm_s16le (16-bit PCM).
    try {
      await execFileAsync("ffmpeg", [
        "-y", "-i", inputPath,
        "-ar", "16000", "-ac", "1", "-c:a", "pcm_s16le",
        wavPath,
      ], { timeout: 20000 });
    } catch (ffmpegErr: any) {
      console.warn("[whisper] ffmpeg falhou:", ffmpegErr?.message?.slice(0, 200));
      return null;
    }
    if (!fs.existsSync(wavPath)) {
      console.warn("[whisper] ffmpeg não gerou output.wav");
      return null;
    }

    // Timeout dinâmico: whisper em CPU roda ~5-10x o tempo do áudio (medium).
    // Timeout fixo de 120s matava áudios >20s → null → placeholder silencioso.
    // Duração do WAV 16kHz mono 16-bit = 32000 bytes/s.
    const wavBytes = fs.statSync(wavPath).size;
    const durationSec = Math.max(1, (wavBytes - 44) / 32000);
    const effectiveTimeout = Math.max(timeoutMs, Math.round(60000 + durationSec * 20000));

    // Threads: -t 2 hard-coded subutiliza CPU moderna. Usa os núcleos
    // disponíveis (cap 8 — retornos diminuem além disso).
    const threads = Math.max(2, Math.min(os.cpus()?.length || 2, 8));

    // Roda o whisper-cli. Flags:
    //   -m modelo  -f arquivo  -l pt (português)  -t threads
    //   -otxt (saída .txt)  -np (sem progress bar colorida)  -nt (sem timestamps)
    const result = await new Promise<string | null>((resolve) => {
      const child = spawn(/*turbopackIgnore: true*/ binPath, [
        "-m", modelPath,
        "-f", wavPath,
        "-l", "pt",
        "-t", String(threads),
        "-otxt",
        "-np",
        "-nt",
      ], { windowsHide: true });
      let stderr = "";
      let stdout = "";
      child.stderr.on("data", (d) => { stderr += d.toString(); });
      child.stdout.on("data", (d) => { stdout += d.toString(); });
      const timer = setTimeout(() => {
        console.warn(`[whisper] TIMEOUT ${effectiveTimeout}ms (áudio ~${durationSec.toFixed(0)}s) — processo morto`);
        try { child.kill("SIGKILL"); } catch { /* já morto */ }
        resolve(null);
      }, effectiveTimeout);
      child.on("close", (code) => {
        clearTimeout(timer);
        if (code !== 0) {
          console.warn(`[whisper] whisper-cli saiu com código ${code}:`, stderr.slice(0, 200));
          resolve(null);
          return;
        }
        // whisper-cli com -otxt escreve em {input.wav}.txt
        try {
          if (fs.existsSync(txtPath)) {
            const text = fs.readFileSync(txtPath, "utf8").trim();
            resolve(text || null);
            return;
          }
        } catch { /* fallback stdout abaixo */ }
        // Fallback: se não achou o .txt, pega o texto do stdout
        // (whisper-cli também imprime a transcrição no terminal)
        const cleaned = stdout.replace(/^whisper\.cpp.*$/gm, "").replace(/^read_audio_data.*$/gm, "").trim();
        resolve(cleaned || null);
      });
      child.on("error", (err) => { clearTimeout(timer); console.error("[whisper] spawn falhou:", err?.message); resolve(null); });
    });

    return result;
  } catch (err: any) {
    console.warn("[whisper] falha transcrevendo:", err?.message);
    return null;
  } finally {
    // Limpa temporários sempre.
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ok */ }
  }
}
