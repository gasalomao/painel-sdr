import * as os from "node:os";
import { supabaseAdmin } from "@/lib/supabase_admin";

export const PREVIEW_STAGE_KEYS = [
  "maps_photos",
  "brand_palette",
  "opencode",
  "vercel_deploy",
  "qa_audit",
  "whatsapp_delivery",
] as const;

export type PreviewStageKey = (typeof PREVIEW_STAGE_KEYS)[number];

export type PreviewStageStatus = "pending" | "running" | "done" | "error" | "skipped";

export interface PreviewStageEntry {
  status: PreviewStageStatus;
  startedAt?: string;
  finishedAt?: string;
  durationMs?: number;
  detail?: string;
  meta?: Record<string, unknown>;
}

export interface PreviewArchiveMetadata {
  bucket: string;
  path: string;
  fileName: string;
  sizeBytes: number;
  sha256: string;
  filesCount: number;
  photosCount: number;
  createdAt: string;
  source: "worker_upload" | "vercel_backfill";
  buildStage?: "preview" | "production" | "final";
}

export interface PreviewBrandSummary {
  logoFound: boolean;
  logoFileName?: string | null;
  logoKind?: string | null;
  logoConfidence?: number;
  logoBackgroundType?: string | null;
  logoTreatment: "bare" | "light_multiply" | "badge_surface" | "none";
  logoCornerHex?: string | null;
  /** Data URL pequeno (<= 35KB) da logo detectada para exibir na Gaveta sem depender de /tmp. */
  logoDataUrl?: string | null;
  mode: "dark" | "light";
  source: "logo" | "environment" | "preset";
  seedHex: string;
  secondaryHex?: string;
  swatches: string[];
  tokens: {
    canvas: string;
    elevated: string;
    inkPrimary: string;
    inkSecondary: string;
    accentPrimary: string;
    accentHover: string;
    inkOnAccent: string;
  };
  wcagPasses: boolean;
  wcagAudit?: {
    primaryOnCanvas: number;
    secondaryOnCanvas: number;
    mutedOnCanvas: number;
    inkOnAccent: number;
    inkOnAccentHover: number;
    passes: boolean;
  };
  rationale?: string;
}

export const MAX_PREVIEW_LIVE_LOGS = 120;
export const MAX_PREVIEW_LIVE_LOG_ARCHIVES = 5;
export const MAX_PREVIEW_VERSIONS = 4;

export type PreviewLiveLogLevel = "info" | "step" | "tool" | "success" | "warn" | "error";

export type PreviewLiveLogSource =
  | "pipeline"
  | "maps"
  | "brand"
  | "opencode"
  | "bridge"
  | "impeccable"
  | "qa"
  | "vercel"
  | "edit";

export interface PreviewLiveLogEntry {
  seq: number;
  ts: string;
  source: PreviewLiveLogSource;
  level: PreviewLiveLogLevel;
  message: string;
  stage?: PreviewStageKey | null;
  meta?: Record<string, string | number | boolean | null>;
}

export interface PreviewLiveLogArchiveEntry {
  runId: string;
  attempt: number | null;
  mode: "build" | "repair" | "edit" | null;
  modelUsed: string | null;
  lastError: string | null;
  archivedAt: string;
  logs: PreviewLiveLogEntry[];
}

export const PREVIEW_EDIT_COMMANDS = [
  "freeform",
  "fix",
  "polish",
  "layout",
  "colorize",
  "bolder",
  "quieter",
  "animate",
  "harden",
  "typeset",
  "critique",
] as const;

export type PreviewEditCommand = (typeof PREVIEW_EDIT_COMMANDS)[number];

export type PreviewEditScope = "both" | "desktop" | "mobile";

export interface PreviewEditRequest {
  instruction: string;
  command: PreviewEditCommand;
  scope: PreviewEditScope;
  includeVisualContext?: boolean;
  referenceImagesCount?: number;
  requestedAt: string;
}

export interface PreviewVersionSnapshot {
  versionId: string;
  createdAt: string;
  label: string;
  archivePath: string;
  targetUrl: string | null;
  deploymentId: string | null;
  projectName?: string | null;
  qaScore: number | null;
  modelUsed: string | null;
  command?: PreviewEditCommand | null;
  instruction?: string | null;
}

export interface PreviewHistoryEntry {
  attempt: number;
  status: "ready" | "awaiting_delivery" | "retry_pending" | "failed" | "cancelled";
  startedAt?: string;
  finishedAt: string;
  durationMs?: number;
  qaScore?: number | null;
  modelUsed?: string | null;
  targetUrl?: string | null;
  trackedUrl?: string | null;
  deploymentId?: string | null;
  archivePath?: string | null;
  error?: string | null;
  origin?: "whatsapp" | "manual";
  testMode?: boolean;
  qaSummary?: string | null;
  mode?: "build" | "repair" | "edit" | "rollback";
  editCommand?: PreviewEditCommand | null;
  editInstruction?: string | null;
}

export interface WorkerPreflightSnapshot {
  ok: boolean;
  opencode: { ok: boolean; version?: string | null; path?: string | null; error?: string | null };
  impeccable: { ok: boolean; engineVersion?: string | null; path?: string | null; error?: string | null };
  chromium: { ok: boolean; path?: string | null; error?: string | null };
  providers?: {
    configured: string[];
    compatible: boolean;
    buildModelRef?: string | null;
    repairModelRef?: string | null;
    qaModelRef?: string | null;
    providerLabel?: string | null;
    reason?: string | null;
    error?: string | null;
  };
  vercelConfigured?: boolean;
  errors?: string[];
}

export interface AutonomousWorkerHeartbeat {
  workerId: string;
  hostname: string;
  pid: number;
  startedAt: string;
  updatedAt: string;
  uptimeSec: number;
  memFreeMb: number;
  memTotalMb: number;
  rssMb: number;
  currentLeadId: string | number | null;
  currentLeadName?: string | null;
  currentStage?: PreviewStageKey | null;
  processedCount?: number;
  vercelConfigured: boolean;
  preflight: WorkerPreflightSnapshot;
}

export type WorkerHealthState = "online" | "degraded" | "offline";

export interface WorkerHealthSummary {
  state: WorkerHealthState;
  ageSeconds: number | null;
  hints: string[];
  heartbeat: AutonomousWorkerHeartbeat | null;
}

export interface UpdatePreviewJobStagePatch {
  status: PreviewStageStatus;
  detail?: string;
  meta?: Record<string, unknown>;
  startedAt?: string;
  finishedAt?: string;
  durationMs?: number;
  nowMs?: number;
  extraJobFields?: Record<string, unknown>;
  expectedRunId?: string;
}

export interface TelemetryDbOptions {
  supabase?: typeof supabaseAdmin;
  expectedRunId?: string;
}

export interface ReadWorkerHealthOptions extends TelemetryDbOptions {
  nowMs?: number;
}

export interface AutonomousWorkerHeartbeatInput {
  workerId?: string;
  hostname?: string;
  pid?: number;
  startedAt?: string;
  updatedAt?: string;
  uptimeSec?: number;
  memFreeMb?: number;
  memTotalMb?: number;
  rssMb?: number;
  currentLeadId?: string | number | null;
  currentLeadName?: string | null;
  currentStage?: PreviewStageKey | null;
  processedCount?: number;
  vercelConfigured?: boolean;
  preflight: WorkerPreflightSnapshot;
}

export const AUTONOMOUS_WORKER_HEARTBEAT_KEY = "autonomous_worker_heartbeat";
export const MAX_PREVIEW_HISTORY_ENTRIES = 10;

const ONLINE_MAX_AGE_SECONDS = 90;
const DEGRADED_MAX_AGE_SECONDS = 180;
const MIN_HEALTHY_FREE_MEM_MB = 512;

const patchQueues = new Map<string, Promise<unknown>>();

function asPlainRecord(raw: unknown): Record<string, unknown> {
  return raw && typeof raw === "object" && !Array.isArray(raw)
    ? { ...(raw as Record<string, unknown>) }
    : {};
}

function stripForbiddenFields(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => stripForbiddenFields(item));
  }
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (k === "screenshotBase64") continue;
      out[k] = stripForbiddenFields(v);
    }
    return out;
  }
  return value;
}

const PREVIEW_LIVE_LOG_LEVEL_SET = new Set<PreviewLiveLogLevel>([
  "info",
  "step",
  "tool",
  "success",
  "warn",
  "error",
]);

const PREVIEW_LIVE_LOG_SOURCE_SET = new Set<PreviewLiveLogSource>([
  "pipeline",
  "maps",
  "brand",
  "opencode",
  "bridge",
  "impeccable",
  "qa",
  "vercel",
  "edit",
]);

const PREVIEW_EDIT_COMMAND_SET = new Set<PreviewEditCommand>(PREVIEW_EDIT_COMMANDS);

const MAX_LIVE_LOG_MESSAGE_CHARS = 260;

function extractPathBasename(rawPath: string): string {
  const normalized = rawPath.replace(/\\/g, "/").replace(/\/+$/, "");
  const idx = normalized.lastIndexOf("/");
  const base = idx >= 0 ? normalized.slice(idx + 1) : normalized;
  return base.trim() || "[caminho]";
}

/**
 * Sanitiza mensagens de log ao vivo antes de persistir ou exibir na UI:
 * remove caracteres de controle, mascara tokens/chaves/URLs internas,
 * reduz paths absolutos do OS ao basename e limita a 260 caracteres.
 */
export function sanitizePreviewLiveLogMessage(raw: string): string {
  if (typeof raw !== "string") return "";
  let text = raw
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/ {2,}/g, " ")
    .trim();

  if (!text) return "";

  // 1. Mascaramento de credenciais, tokens e variáveis sensíveis
  text = text
    .replace(/\bBearer\s+[A-Za-z0-9._\-+=/:]+/gi, "Bearer [REDACTED]")
    .replace(/\bOPENCODE_BRIDGE_TOKEN\s*[:=]\s*["']?[^\s"']+/gi, "OPENCODE_BRIDGE_TOKEN=[REDACTED]")
    .replace(/\bOPENCODE_BRIDGE_TOKEN\b/g, "[REDACTED]")
    .replace(/\bocb1\.[A-Za-z0-9_-]+\.[A-Fa-f0-9]{12,}/g, "[REDACTED]")
    .replace(/\b(?:sk|nvapi)-[A-Za-z0-9._\-]{4,}/gi, "[REDACTED]")
    .replace(/\bvcp_[A-Za-z0-9._\-]{4,}/gi, "[REDACTED]")
    .replace(/\beyJ[A-Za-z0-9_-]{4,}(?:\.[A-Za-z0-9_-]+){1,2}/g, "[REDACTED]")
    .replace(/([?&](?:access_)?(?:token|key|api_key|apikey)=)[^&\s"']+/gi, "$1[REDACTED]")
    .replace(/(^|[\s"'])((?:access_)?(?:token|key|api_key|apikey)=)[^\s&"']+/gi, "$1$2[REDACTED]");

  // 2. Mascaramento de URLs internas locais (bridge/router/dev)
  text = text.replace(
    /https?:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?(?:\/[^\s"')]*)?/gi,
    "[url-interna]"
  );

  // 3. Redução de paths absolutos Windows (C:\...) e POSIX (/tmp/..., /app/..., /home/..., etc.) ao basename
  text = text.replace(
    /\b[A-Za-z]:[\\/][^\s"']*/g,
    (match) => extractPathBasename(match)
  );
  text = text.replace(
    /(^|[\s("'=:,])(\/(?:tmp|app|home|var|usr|Users|opt|etc|root|private|mnt|srv|lib|bin|sbin)\/[^\s"')]*)/g,
    (_full, prefix: string, absPath: string) => `${prefix}${extractPathBasename(absPath)}`
  );

  text = text.replace(/ {2,}/g, " ").trim();
  if (text.length > MAX_LIVE_LOG_MESSAGE_CHARS) {
    return `${text.slice(0, MAX_LIVE_LOG_MESSAGE_CHARS - 3).trimEnd()}...`;
  }
  return text;
}

function sanitizeLiveLogMeta(
  raw: unknown
): Record<string, string | number | boolean | null> | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const out: Record<string, string | number | boolean | null> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (k === "screenshotBase64") continue;
    if (typeof v === "string") {
      out[k] = sanitizePreviewLiveLogMessage(v);
    } else if (typeof v === "number") {
      if (Number.isFinite(v)) out[k] = v;
    } else if (typeof v === "boolean" || v === null) {
      out[k] = v;
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * Valida, sanitiza e limita uma coleção arbitrária de entradas de log ao vivo
 * às últimas `MAX_PREVIEW_LIVE_LOGS` entradas.
 */
export function sanitizePreviewLiveLogEntries(raw: unknown): PreviewLiveLogEntry[] {
  if (!Array.isArray(raw)) return [];
  const sanitized: PreviewLiveLogEntry[] = [];

  for (let idx = 0; idx < raw.length; idx++) {
    const item = raw[idx];
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    const rawMessage = typeof rec.message === "string" ? rec.message : "";
    const message = sanitizePreviewLiveLogMessage(rawMessage);
    if (!message) continue;

    const source: PreviewLiveLogSource =
      typeof rec.source === "string" && PREVIEW_LIVE_LOG_SOURCE_SET.has(rec.source as PreviewLiveLogSource)
        ? (rec.source as PreviewLiveLogSource)
        : "pipeline";

    const level: PreviewLiveLogLevel =
      typeof rec.level === "string" && PREVIEW_LIVE_LOG_LEVEL_SET.has(rec.level as PreviewLiveLogLevel)
        ? (rec.level as PreviewLiveLogLevel)
        : "info";

    const seq =
      typeof rec.seq === "number" && Number.isFinite(rec.seq) && rec.seq > 0
        ? Math.floor(rec.seq)
        : sanitized.length + 1;

    const ts =
      typeof rec.ts === "string" && rec.ts.trim() && Number.isFinite(Date.parse(rec.ts))
        ? rec.ts.trim()
        : new Date().toISOString();

    const stage =
      typeof rec.stage === "string" && (PREVIEW_STAGE_KEYS as readonly string[]).includes(rec.stage)
        ? (rec.stage as PreviewStageKey)
        : rec.stage === null
          ? null
          : undefined;

    const meta = sanitizeLiveLogMeta(rec.meta);

    sanitized.push({
      seq,
      ts,
      source,
      level,
      message,
      ...(stage !== undefined ? { stage } : {}),
      ...(meta ? { meta } : {}),
    });
  }

  return sanitized.slice(-MAX_PREVIEW_LIVE_LOGS);
}

/**
 * Sanitiza o histórico de logs arquivados por tentativa (`preview_job.live_logs_history`),
 * descartando entradas vazias e preservando apenas as últimas `MAX_PREVIEW_LIVE_LOG_ARCHIVES`.
 */
export function sanitizePreviewLiveLogArchives(raw: unknown): PreviewLiveLogArchiveEntry[] {
  if (!Array.isArray(raw)) return [];
  const out: PreviewLiveLogArchiveEntry[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    const logs = sanitizePreviewLiveLogEntries(rec.logs);
    if (logs.length === 0) continue;
    const runId = typeof rec.runId === "string" && rec.runId.trim() ? rec.runId.trim() : "";
    const archivedAt =
      typeof rec.archivedAt === "string" && rec.archivedAt.trim()
        ? rec.archivedAt.trim()
        : logs[logs.length - 1].ts;
    const attempt =
      typeof rec.attempt === "number" && Number.isFinite(rec.attempt) && rec.attempt >= 1
        ? Math.trunc(rec.attempt)
        : null;
    const rawMode = typeof rec.mode === "string" ? rec.mode.trim().toLowerCase() : "";
    const mode: "build" | "repair" | "edit" | null =
      rawMode === "build" || rawMode === "repair" || rawMode === "edit" ? rawMode : null;
    const modelUsed =
      typeof rec.modelUsed === "string" && rec.modelUsed.trim()
        ? rec.modelUsed.trim().slice(0, 160)
        : null;
    const lastError =
      typeof rec.lastError === "string" && rec.lastError.trim()
        ? rec.lastError.trim().slice(0, 600)
        : null;

    out.push({
      runId: runId || archivedAt,
      attempt,
      mode,
      modelUsed,
      lastError,
      archivedAt,
      logs,
    });
  }
  return out.slice(-MAX_PREVIEW_LIVE_LOG_ARCHIVES);
}

/**
 * Antes de limpar `preview_job.live_logs` para uma nova tentativa ou edição,
 * preserva os logs da execução anterior em `preview_job.live_logs_history` (sem duplicar `runId`).
 */
export function archivePreviewLiveLogs(
  prevJob: Record<string, unknown>,
  archivedAtIso: string
): PreviewLiveLogArchiveEntry[] {
  const existing = sanitizePreviewLiveLogArchives(prevJob.live_logs_history);
  const prevLogs = sanitizePreviewLiveLogEntries(prevJob.live_logs);
  if (prevLogs.length === 0) return existing;

  const prevRunId =
    typeof prevJob.runId === "string" && prevJob.runId.trim()
      ? prevJob.runId.trim()
      : archivedAtIso;
  const attempt =
    typeof prevJob.attempt === "number" && Number.isFinite(prevJob.attempt) && prevJob.attempt >= 1
      ? Math.trunc(prevJob.attempt)
      : null;
  const rawRetryMode =
    typeof prevJob.retry_mode === "string" ? prevJob.retry_mode.trim().toLowerCase() : "";
  const mode: "build" | "repair" | "edit" =
    rawRetryMode === "edit" ? "edit" : rawRetryMode === "repair" ? "repair" : "build";
  const modelUsed =
    (typeof prevJob.live_model_used === "string" && prevJob.live_model_used.trim()) ||
    (typeof prevJob.modelUsed === "string" && prevJob.modelUsed.trim()) ||
    (typeof prevJob.overrideModel === "string" && prevJob.overrideModel.trim()) ||
    null;
  const lastError =
    (typeof prevJob.last_edit_error === "string" && prevJob.last_edit_error.trim()) ||
    (typeof prevJob.last_error === "string" && prevJob.last_error.trim()) ||
    null;

  const snapshot: PreviewLiveLogArchiveEntry = {
    runId: prevRunId,
    attempt,
    mode,
    modelUsed: modelUsed ? modelUsed.slice(0, 160) : null,
    lastError: lastError ? lastError.slice(0, 600) : null,
    archivedAt: archivedAtIso,
    logs: prevLogs,
  };

  const withoutDuplicate = existing.filter(
    (entry) => !(entry.runId === prevRunId && entry.attempt === attempt)
  );
  return [...withoutDuplicate, snapshot].slice(-MAX_PREVIEW_LIVE_LOG_ARCHIVES);
}

export interface CreatePreviewLiveLogBufferOptions {
  leadId: string | number;
  clientId: string;
  runId: string;
  supabase?: typeof supabaseAdmin;
  flushIntervalMs?: number;
}

export interface PreviewLiveLogInput {
  source: PreviewLiveLogSource;
  level: PreviewLiveLogLevel;
  message: string;
  stage?: PreviewStageKey | null;
  meta?: Record<string, string | number | boolean | null>;
}

export interface PreviewLiveLogBuffer {
  push: (entry: PreviewLiveLogInput) => PreviewLiveLogEntry | null;
  setLiveModelUsed: (modelRef: string | null) => void;
  flush: () => Promise<void>;
  close: () => Promise<void>;
  getEntries: () => PreviewLiveLogEntry[];
}

const DEFAULT_LIVE_LOG_FLUSH_INTERVAL_MS = 1500;
const IMMEDIATE_FLUSH_PENDING_THRESHOLD = 10;

/**
 * Cria um buffer em memória com debounce e serialização de flushes para gravar
 * `preview_job.live_logs`, `preview_job.live_log_last` e `preview_job.live_model_used`
 * respeitando `runId` e bloqueio de cancelamento.
 */
export function createPreviewLiveLogBuffer(
  opts: CreatePreviewLiveLogBufferOptions
): PreviewLiveLogBuffer {
  const cleanRunId = String(opts.runId || "").trim();
  const flushIntervalMs =
    typeof opts.flushIntervalMs === "number" && Number.isFinite(opts.flushIntervalMs) && opts.flushIntervalMs > 0
      ? opts.flushIntervalMs
      : DEFAULT_LIVE_LOG_FLUSH_INTERVAL_MS;

  const entries: PreviewLiveLogEntry[] = [];
  const pending: PreviewLiveLogEntry[] = [];
  let seq = 0;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let closed = false;
  let liveModelUsed: string | null | undefined = undefined;
  let modelDirty = false;
  let flushChain: Promise<void> = Promise.resolve();

  const clearTimer = (): void => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };

  const scheduleFlush = (): void => {
    if (closed || timer !== null) return;
    timer = setTimeout(() => {
      timer = null;
      void flush();
    }, flushIntervalMs);
    timer.unref?.();
  };

  const flush = (): Promise<void> => {
    clearTimer();
    const nextFlush = flushChain
      .catch(() => undefined)
      .then(async () => {
        while (pending.length > 0 || modelDirty) {
          const batch = pending.splice(0, pending.length);
          const hasModelUpdate = modelDirty;
          const modelSnapshot = liveModelUsed;
          modelDirty = false;

          if (!cleanRunId) continue;

          try {
            await patchLeadBusinessDetails(
              opts.leadId,
              opts.clientId,
              (bd) => {
                const prevJob = asPlainRecord(bd.preview_job);
                if (
                  String(prevJob.runId || "").trim() !== cleanRunId ||
                  prevJob.cancelRequested === true
                ) {
                  return bd;
                }

                const existingLogs = sanitizePreviewLiveLogEntries(prevJob.live_logs);
                const mergedLogs = sanitizePreviewLiveLogEntries([...existingLogs, ...batch]);
                const lastEntry = mergedLogs[mergedLogs.length - 1];
                const liveLogLast = lastEntry
                  ? {
                      ts: lastEntry.ts,
                      source: lastEntry.source,
                      level: lastEntry.level,
                      message: lastEntry.message,
                    }
                  : prevJob.live_log_last;

                return {
                  ...bd,
                  preview_job: {
                    ...prevJob,
                    live_logs: mergedLogs,
                    ...(liveLogLast ? { live_log_last: liveLogLast } : {}),
                    ...(hasModelUpdate ? { live_model_used: modelSnapshot ?? null } : {}),
                  },
                };
              },
              { supabase: opts.supabase }
            );
          } catch {
            // Telemetria nunca deve interromper o fluxo principal do worker.
          }
        }
      });

    flushChain = nextFlush;
    return nextFlush;
  };

  const push = (input: PreviewLiveLogInput): PreviewLiveLogEntry | null => {
    if (closed) return null;
    const message = sanitizePreviewLiveLogMessage(input.message);
    if (!message) return null;

    seq += 1;
    const source: PreviewLiveLogSource = PREVIEW_LIVE_LOG_SOURCE_SET.has(input.source)
      ? input.source
      : "pipeline";
    const level: PreviewLiveLogLevel = PREVIEW_LIVE_LOG_LEVEL_SET.has(input.level)
      ? input.level
      : "info";
    const meta = sanitizeLiveLogMeta(input.meta);

    const entry: PreviewLiveLogEntry = {
      seq,
      ts: new Date().toISOString(),
      source,
      level,
      message,
      ...(input.stage !== undefined ? { stage: input.stage } : {}),
      ...(meta ? { meta } : {}),
    };

    entries.push(entry);
    if (entries.length > MAX_PREVIEW_LIVE_LOGS) {
      entries.splice(0, entries.length - MAX_PREVIEW_LIVE_LOGS);
    }
    pending.push(entry);

    if (level === "error" || pending.length >= IMMEDIATE_FLUSH_PENDING_THRESHOLD) {
      void flush();
    } else {
      scheduleFlush();
    }

    return entry;
  };

  const setLiveModelUsed = (modelRef: string | null): void => {
    if (closed) return;
    const normalized =
      typeof modelRef === "string"
        ? sanitizePreviewLiveLogMessage(modelRef) || null
        : null;
    if (liveModelUsed === normalized && !modelDirty) return;
    liveModelUsed = normalized;
    modelDirty = true;
    scheduleFlush();
  };

  const close = async (): Promise<void> => {
    closed = true;
    clearTimer();
    await flush();
  };

  const getEntries = (): PreviewLiveLogEntry[] => entries.map((e) => ({ ...e }));

  return {
    push,
    setLiveModelUsed,
    flush,
    close,
    getEntries,
  };
}

function sanitizeHistoryEntry(entry: PreviewHistoryEntry): PreviewHistoryEntry {
  const cleaned = stripForbiddenFields(entry) as Record<string, unknown>;
  const modeCandidate = cleaned.mode;
  const validMode =
    modeCandidate === "build" ||
    modeCandidate === "repair" ||
    modeCandidate === "edit" ||
    modeCandidate === "rollback"
      ? modeCandidate
      : undefined;
  const editCommandCandidate = cleaned.editCommand;
  const validEditCommand =
    typeof editCommandCandidate === "string" &&
    PREVIEW_EDIT_COMMAND_SET.has(editCommandCandidate as PreviewEditCommand)
      ? (editCommandCandidate as PreviewEditCommand)
      : editCommandCandidate === null
        ? null
        : undefined;
  const editInstructionCandidate = cleaned.editInstruction;
  const validEditInstruction =
    typeof editInstructionCandidate === "string"
      ? editInstructionCandidate.replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, 500)
      : editInstructionCandidate === null
        ? null
        : undefined;

  return {
    attempt: typeof cleaned.attempt === "number" && Number.isFinite(cleaned.attempt) ? cleaned.attempt : 1,
    status:
      cleaned.status === "ready" ||
      cleaned.status === "awaiting_delivery" ||
      cleaned.status === "retry_pending" ||
      cleaned.status === "failed" ||
      cleaned.status === "cancelled"
        ? cleaned.status
        : "failed",
    ...(typeof cleaned.startedAt === "string" ? { startedAt: cleaned.startedAt } : {}),
    finishedAt: typeof cleaned.finishedAt === "string" && cleaned.finishedAt ? cleaned.finishedAt : new Date().toISOString(),
    ...(typeof cleaned.durationMs === "number" && Number.isFinite(cleaned.durationMs)
      ? { durationMs: Math.max(0, Math.round(cleaned.durationMs)) }
      : {}),
    ...(typeof cleaned.qaScore === "number" || cleaned.qaScore === null ? { qaScore: cleaned.qaScore } : {}),
    ...(typeof cleaned.modelUsed === "string" || cleaned.modelUsed === null ? { modelUsed: cleaned.modelUsed } : {}),
    ...(typeof cleaned.targetUrl === "string" || cleaned.targetUrl === null ? { targetUrl: cleaned.targetUrl } : {}),
    ...(typeof cleaned.trackedUrl === "string" || cleaned.trackedUrl === null ? { trackedUrl: cleaned.trackedUrl } : {}),
    ...(typeof cleaned.deploymentId === "string" || cleaned.deploymentId === null
      ? { deploymentId: cleaned.deploymentId }
      : {}),
    ...(typeof cleaned.archivePath === "string" || cleaned.archivePath === null
      ? { archivePath: cleaned.archivePath }
      : {}),
    ...(typeof cleaned.error === "string"
      ? { error: cleaned.error.slice(0, 500) }
      : cleaned.error === null
        ? { error: null }
        : {}),
    ...(cleaned.origin === "whatsapp" || cleaned.origin === "manual" ? { origin: cleaned.origin } : {}),
    ...(typeof cleaned.testMode === "boolean" ? { testMode: cleaned.testMode } : {}),
    ...(typeof cleaned.qaSummary === "string"
      ? { qaSummary: cleaned.qaSummary.slice(0, 400) }
      : cleaned.qaSummary === null
        ? { qaSummary: null }
        : {}),
    ...(validMode !== undefined ? { mode: validMode } : {}),
    ...(validEditCommand !== undefined ? { editCommand: validEditCommand } : {}),
    ...(validEditInstruction !== undefined ? { editInstruction: validEditInstruction } : {}),
  };
}

function enqueueKeyedWork<T>(key: string, work: () => Promise<T>): Promise<T> {
  const prev = patchQueues.get(key) ?? Promise.resolve();
  const next = prev.catch(() => undefined).then(work);
  const tracked = next.finally(() => {
    if (patchQueues.get(key) === tracked) {
      patchQueues.delete(key);
    }
  });
  patchQueues.set(key, tracked);
  return next;
}

/**
 * Relê `leads_extraidos.business_details` imediatamente antes do merge
 * (com isolamento obrigatório `eq("id", leadId).eq("client_id", clientId)`),
 * evitando race condition e sobrescrita de chaves concorrentes.
 */
export async function patchLeadBusinessDetails(
  leadId: string | number,
  clientId: string,
  mutator: (current: Record<string, unknown>) => Record<string, unknown>,
  opts?: TelemetryDbOptions
): Promise<Record<string, unknown> | null> {
  const db = opts?.supabase ?? supabaseAdmin;
  const cleanClientId = typeof clientId === "string" ? clientId.trim() : "";
  const hasLeadId = leadId !== undefined && leadId !== null && String(leadId).trim().length > 0;
  if (!db || !cleanClientId || !hasLeadId) return null;

  const queueKey = `${cleanClientId}:${String(leadId)}`;
  return enqueueKeyedWork(queueKey, async () => {
    const { data: row, error: readErr } = await db
      .from("leads_extraidos")
      .select("business_details")
      .eq("id", leadId)
      .eq("client_id", cleanClientId)
      .maybeSingle();

    if (readErr || !row) {
      return null;
    }

    const currentRecord = asPlainRecord((row as { business_details?: unknown } | null)?.business_details);
    const mutated = mutator(currentRecord);
    if (mutated === currentRecord) {
      return currentRecord;
    }
    const nextRecord = asPlainRecord(mutated);

    const { error: updateErr } = await db
      .from("leads_extraidos")
      .update({ business_details: nextRecord })
      .eq("id", leadId)
      .eq("client_id", cleanClientId);

    if (updateErr) {
      return null;
    }

    return nextRecord;
  });
}

/**
 * Atualiza `business_details.preview_job.current_stage` e `business_details.preview_job.stages[stageKey]`
 * preservando todas as demais chaves do job e sem alterar a coluna `previa_status`.
 */
export async function updatePreviewJobStage(
  leadId: string | number,
  clientId: string,
  stageKey: PreviewStageKey,
  patch: UpdatePreviewJobStagePatch,
  opts?: TelemetryDbOptions
): Promise<Record<string, unknown> | null> {
  const nowMs = patch.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();

  return patchLeadBusinessDetails(
    leadId,
    clientId,
    (bd) => {
      const prevJob = asPlainRecord(bd.preview_job);
      const expectedRunId = (patch.expectedRunId ?? opts?.expectedRunId ?? "").trim();
      if (expectedRunId) {
        if (prevJob.cancelRequested === true || String(prevJob.runId || "").trim() !== expectedRunId) {
          return bd;
        }
      }
      const prevStages = asPlainRecord(prevJob.stages);
      const existingStage = asPlainRecord(prevStages[stageKey]) as Partial<PreviewStageEntry>;

      let startedAt =
        typeof patch.startedAt === "string"
          ? patch.startedAt
          : typeof existingStage.startedAt === "string"
            ? existingStage.startedAt
            : undefined;
      let finishedAt = typeof patch.finishedAt === "string" ? patch.finishedAt : existingStage.finishedAt;
      let durationMs = typeof patch.durationMs === "number" ? patch.durationMs : existingStage.durationMs;

      if (patch.status === "running") {
        startedAt = patch.startedAt ?? nowIso;
        finishedAt = undefined;
        durationMs = undefined;
      } else if (patch.status === "done" || patch.status === "error" || patch.status === "skipped") {
        if (!startedAt) {
          startedAt = nowIso;
        }
        finishedAt = patch.finishedAt ?? nowIso;
        if (typeof patch.durationMs === "number" && Number.isFinite(patch.durationMs)) {
          durationMs = Math.max(0, Math.round(patch.durationMs));
        } else {
          const sMs = Date.parse(startedAt);
          const fMs = Date.parse(finishedAt);
          if (Number.isFinite(sMs) && Number.isFinite(fMs)) {
            durationMs = Math.max(0, fMs - sMs);
          }
        }
      }

      const mergedMeta =
        patch.meta !== undefined
          ? (stripForbiddenFields({
              ...asPlainRecord(existingStage.meta),
              ...patch.meta,
            }) as Record<string, unknown>)
          : existingStage.meta;

      const nextStage: PreviewStageEntry = {
        status: patch.status,
        ...(startedAt ? { startedAt } : {}),
        ...(finishedAt ? { finishedAt } : {}),
        ...(typeof durationMs === "number" && Number.isFinite(durationMs) ? { durationMs } : {}),
        ...(patch.detail !== undefined
          ? { detail: String(patch.detail).slice(0, 500) }
          : existingStage.detail !== undefined
            ? { detail: existingStage.detail }
            : {}),
        ...(mergedMeta && Object.keys(mergedMeta).length > 0 ? { meta: mergedMeta } : {}),
      };

      return {
        ...bd,
        preview_job: {
          ...prevJob,
          ...(patch.extraJobFields ? (stripForbiddenFields(patch.extraJobFields) as Record<string, unknown>) : {}),
          current_stage: stageKey,
          heartbeat_at: nowIso,
          stages: {
            ...prevStages,
            [stageKey]: nextStage,
          },
        },
      };
    },
    opts
  );
}

/**
 * Acrescenta uma entrada de histórico em `business_details.preview_history` mantendo
 * apenas os últimos 10 runs e removendo qualquer campo `screenshotBase64`.
 */
export async function appendPreviewHistory(
  leadId: string | number,
  clientId: string,
  entry: PreviewHistoryEntry,
  opts?: TelemetryDbOptions
): Promise<PreviewHistoryEntry[] | null> {
  const sanitizedEntry = sanitizeHistoryEntry(entry);
  let persistedHistory: PreviewHistoryEntry[] | null = null;

  const updated = await patchLeadBusinessDetails(
    leadId,
    clientId,
    (bd) => {
      const expectedRunId = (opts?.expectedRunId ?? "").trim();
      if (expectedRunId) {
        const prevJob = asPlainRecord(bd.preview_job);
        if (prevJob.cancelRequested === true || String(prevJob.runId || "").trim() !== expectedRunId) {
          return bd;
        }
      }
      const existingRaw = Array.isArray(bd.preview_history) ? bd.preview_history : [];
      const sanitizedExisting: PreviewHistoryEntry[] = [];
      for (const item of existingRaw) {
        if (item && typeof item === "object" && !Array.isArray(item)) {
          sanitizedExisting.push(sanitizeHistoryEntry(item as PreviewHistoryEntry));
        }
      }
      const nextHistory = [...sanitizedExisting, sanitizedEntry].slice(-MAX_PREVIEW_HISTORY_ENTRIES);
      persistedHistory = nextHistory;
      return {
        ...bd,
        preview_history: nextHistory,
      };
    },
    opts
  );

  return updated ? persistedHistory : null;
}

/**
 * Grava o heartbeat do worker autônomo em `app_settings` (`key = "autonomous_worker_heartbeat"`).
 */
export async function writeAutonomousWorkerHeartbeat(
  payload: AutonomousWorkerHeartbeatInput,
  opts?: TelemetryDbOptions
): Promise<AutonomousWorkerHeartbeat | null> {
  const db = opts?.supabase ?? supabaseAdmin;
  if (!db) return null;

  const nowIso = payload.updatedAt ?? new Date().toISOString();
  const memUsage = process.memoryUsage();
  const heartbeat: AutonomousWorkerHeartbeat = {
    workerId: payload.workerId ?? `${os.hostname()}-${process.pid}`,
    hostname: payload.hostname ?? os.hostname(),
    pid: payload.pid ?? process.pid,
    startedAt: payload.startedAt ?? nowIso,
    updatedAt: nowIso,
    uptimeSec: payload.uptimeSec ?? Math.round(process.uptime()),
    memFreeMb: payload.memFreeMb ?? Math.round(os.freemem() / (1024 * 1024)),
    memTotalMb: payload.memTotalMb ?? Math.round(os.totalmem() / (1024 * 1024)),
    rssMb: payload.rssMb ?? Math.round(memUsage.rss / (1024 * 1024)),
    currentLeadId: payload.currentLeadId ?? null,
    ...(payload.currentLeadName !== undefined ? { currentLeadName: payload.currentLeadName } : {}),
    ...(payload.currentStage !== undefined ? { currentStage: payload.currentStage } : {}),
    ...(payload.processedCount !== undefined ? { processedCount: payload.processedCount } : {}),
    vercelConfigured: payload.vercelConfigured ?? Boolean(process.env.VERCEL_TOKEN?.trim()),
    preflight: {
      ...payload.preflight,
      vercelConfigured:
        payload.preflight.vercelConfigured ?? payload.vercelConfigured ?? Boolean(process.env.VERCEL_TOKEN?.trim()),
    },
  };

  try {
    const { error } = await db
      .from("app_settings")
      .upsert(
        {
          key: AUTONOMOUS_WORKER_HEARTBEAT_KEY,
          value: JSON.stringify(heartbeat),
          updated_at: nowIso,
        },
        { onConflict: "key" }
      );
    if (error) return null;
    return heartbeat;
  } catch {
    return null;
  }
}

function parseHeartbeatPayload(rawValue: unknown): AutonomousWorkerHeartbeat | null {
  if (typeof rawValue !== "string" || !rawValue.trim()) return null;
  try {
    const parsed = JSON.parse(rawValue) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const updatedAt = typeof parsed.updatedAt === "string" ? parsed.updatedAt : "";
    if (!updatedAt || !Number.isFinite(Date.parse(updatedAt))) return null;

    const rawPreflight = asPlainRecord(parsed.preflight);
    const rawOpencode = asPlainRecord(rawPreflight.opencode);
    const rawImpeccable = asPlainRecord(rawPreflight.impeccable);
    const rawChromium = asPlainRecord(rawPreflight.chromium);
    const rawProviders =
      rawPreflight.providers && typeof rawPreflight.providers === "object" && !Array.isArray(rawPreflight.providers)
        ? asPlainRecord(rawPreflight.providers)
        : null;

    const preflight: WorkerPreflightSnapshot = {
      ok: rawPreflight.ok === true,
      opencode: {
        ok: rawOpencode.ok === true,
        ...(typeof rawOpencode.version === "string" || rawOpencode.version === null
          ? { version: rawOpencode.version }
          : {}),
        ...(typeof rawOpencode.path === "string" || rawOpencode.path === null ? { path: rawOpencode.path } : {}),
        ...(typeof rawOpencode.error === "string" || rawOpencode.error === null ? { error: rawOpencode.error } : {}),
      },
      impeccable: {
        ok: rawImpeccable.ok === true,
        ...(typeof rawImpeccable.engineVersion === "string" || rawImpeccable.engineVersion === null
          ? { engineVersion: rawImpeccable.engineVersion }
          : {}),
        ...(typeof rawImpeccable.path === "string" || rawImpeccable.path === null ? { path: rawImpeccable.path } : {}),
        ...(typeof rawImpeccable.error === "string" || rawImpeccable.error === null
          ? { error: rawImpeccable.error }
          : {}),
      },
      chromium: {
        ok: rawChromium.ok === true,
        ...(typeof rawChromium.path === "string" || rawChromium.path === null ? { path: rawChromium.path } : {}),
        ...(typeof rawChromium.error === "string" || rawChromium.error === null ? { error: rawChromium.error } : {}),
      },
      ...(rawProviders
        ? {
            providers: {
              configured: Array.isArray(rawProviders.configured)
                ? rawProviders.configured.filter((item): item is string => typeof item === "string")
                : [],
              compatible: rawProviders.compatible === true,
              ...(typeof rawProviders.buildModelRef === "string" || rawProviders.buildModelRef === null
                ? { buildModelRef: rawProviders.buildModelRef }
                : {}),
              ...(typeof rawProviders.repairModelRef === "string" || rawProviders.repairModelRef === null
                ? { repairModelRef: rawProviders.repairModelRef }
                : {}),
              ...(typeof rawProviders.qaModelRef === "string" || rawProviders.qaModelRef === null
                ? { qaModelRef: rawProviders.qaModelRef }
                : {}),
              ...(typeof rawProviders.providerLabel === "string" || rawProviders.providerLabel === null
                ? { providerLabel: rawProviders.providerLabel }
                : {}),
              ...(typeof rawProviders.reason === "string" || rawProviders.reason === null
                ? { reason: rawProviders.reason }
                : {}),
              ...(typeof rawProviders.error === "string" || rawProviders.error === null
                ? { error: rawProviders.error }
                : {}),
            },
          }
        : {}),
      ...(typeof rawPreflight.vercelConfigured === "boolean"
        ? { vercelConfigured: rawPreflight.vercelConfigured }
        : {}),
      ...(Array.isArray(rawPreflight.errors)
        ? { errors: rawPreflight.errors.filter((e): e is string => typeof e === "string") }
        : {}),
    };

    const currentStageCandidate = parsed.currentStage;
    const currentStage =
      typeof currentStageCandidate === "string" &&
      (PREVIEW_STAGE_KEYS as readonly string[]).includes(currentStageCandidate)
        ? (currentStageCandidate as PreviewStageKey)
        : null;

    return {
      workerId: typeof parsed.workerId === "string" ? parsed.workerId : "unknown",
      hostname: typeof parsed.hostname === "string" ? parsed.hostname : "unknown",
      pid: typeof parsed.pid === "number" && Number.isFinite(parsed.pid) ? parsed.pid : 0,
      startedAt: typeof parsed.startedAt === "string" ? parsed.startedAt : updatedAt,
      updatedAt,
      uptimeSec: typeof parsed.uptimeSec === "number" && Number.isFinite(parsed.uptimeSec) ? parsed.uptimeSec : 0,
      memFreeMb: typeof parsed.memFreeMb === "number" && Number.isFinite(parsed.memFreeMb) ? parsed.memFreeMb : 0,
      memTotalMb: typeof parsed.memTotalMb === "number" && Number.isFinite(parsed.memTotalMb) ? parsed.memTotalMb : 0,
      rssMb: typeof parsed.rssMb === "number" && Number.isFinite(parsed.rssMb) ? parsed.rssMb : 0,
      currentLeadId:
        typeof parsed.currentLeadId === "string" || typeof parsed.currentLeadId === "number"
          ? parsed.currentLeadId
          : null,
      ...(typeof parsed.currentLeadName === "string" || parsed.currentLeadName === null
        ? { currentLeadName: parsed.currentLeadName }
        : {}),
      currentStage,
      ...(typeof parsed.processedCount === "number" && Number.isFinite(parsed.processedCount)
        ? { processedCount: parsed.processedCount }
        : {}),
      vercelConfigured:
        typeof parsed.vercelConfigured === "boolean"
          ? parsed.vercelConfigured
          : typeof rawPreflight.vercelConfigured === "boolean"
            ? rawPreflight.vercelConfigured
            : false,
      preflight,
    };
  } catch {
    return null;
  }
}

/**
 * Lê `app_settings` (`autonomous_worker_heartbeat`) e deriva o estado de saúde:
 * - `online`: `<= 90s`, `preflight.ok` e `memFreeMb >= 512`
 * - `degraded`: `90–180s` ou `!preflight.ok` ou `memFreeMb < 512`
 * - `offline`: `> 180s` ou ausente
 */
export async function readAutonomousWorkerHealth(opts?: ReadWorkerHealthOptions): Promise<WorkerHealthSummary> {
  const db = opts?.supabase ?? supabaseAdmin;
  const nowMs = opts?.nowMs ?? Date.now();

  let heartbeat: AutonomousWorkerHeartbeat | null = null;
  if (db) {
    try {
      const { data } = await db
        .from("app_settings")
        .select("value")
        .eq("key", AUTONOMOUS_WORKER_HEARTBEAT_KEY)
        .maybeSingle();
      const row = Array.isArray(data) ? data[0] : data;
      heartbeat = parseHeartbeatPayload((row as { value?: unknown } | null)?.value);
    } catch {
      heartbeat = null;
    }
  }

  if (!heartbeat) {
    const hints = [
      "Worker autônomo parado ou sem heartbeat registrado. Inicie o serviço autonomous-site-worker na VPS.",
    ];
    if (!process.env.VERCEL_TOKEN?.trim()) {
      hints.push("VERCEL_TOKEN ausente — configure a variável de ambiente para publicar prévias na Vercel.");
    }
    return {
      state: "offline",
      ageSeconds: null,
      hints,
      heartbeat: null,
    };
  }

  const updatedAtMs = Date.parse(heartbeat.updatedAt);
  const ageSeconds = Number.isFinite(updatedAtMs) ? Math.max(0, Math.floor((nowMs - updatedAtMs) / 1000)) : null;

  let state: WorkerHealthState;
  if (ageSeconds === null || ageSeconds > DEGRADED_MAX_AGE_SECONDS) {
    state = "offline";
  } else if (
    ageSeconds > ONLINE_MAX_AGE_SECONDS ||
    !heartbeat.preflight.ok ||
    heartbeat.memFreeMb < MIN_HEALTHY_FREE_MEM_MB
  ) {
    state = "degraded";
  } else {
    state = "online";
  }

  const hints: string[] = [];

  if (ageSeconds === null || ageSeconds > DEGRADED_MAX_AGE_SECONDS) {
    hints.push(
      `Worker autônomo parado (último sinal há ${ageSeconds ?? "?"}s). Verifique o container autonomous-site-worker na VPS.`
    );
  } else if (ageSeconds > ONLINE_MAX_AGE_SECONDS) {
    hints.push(
      `Heartbeat do worker atrasado (${ageSeconds}s sem atualização). O processo pode estar sob alta carga.`
    );
  }

  if (!heartbeat.preflight.ok) {
    let addedSpecificPreflightHint = false;
    if (!heartbeat.preflight.opencode.ok) {
      addedSpecificPreflightHint = true;
      hints.push(
        `OpenCode CLI indisponível no worker${heartbeat.preflight.opencode.error ? `: ${heartbeat.preflight.opencode.error}` : "."}`
      );
    }
    if (!heartbeat.preflight.impeccable.ok) {
      addedSpecificPreflightHint = true;
      hints.push(
        `Motor Impeccable indisponível no worker${heartbeat.preflight.impeccable.error ? `: ${heartbeat.preflight.impeccable.error}` : "."}`
      );
    }
    if (!heartbeat.preflight.chromium.ok) {
      addedSpecificPreflightHint = true;
      hints.push(
        `Chromium indisponível no worker para captura e QA visual${heartbeat.preflight.chromium.error ? `: ${heartbeat.preflight.chromium.error}` : "."}`
      );
    }
    if (!addedSpecificPreflightHint) {
      const firstErr = heartbeat.preflight.errors?.[0];
      hints.push(
        firstErr
          ? `Preflight do worker falhou: ${firstErr}`
          : "Preflight do worker reportou falhas de ambiente."
      );
    }
  }

  if (heartbeat.preflight.providers && !heartbeat.preflight.providers.compatible) {
    hints.push(
      heartbeat.preflight.providers.reason ||
        "Nenhum modelo/provedor de IA compatível configurado para o OpenCode. Revise em Configurações."
    );
  }

  if (!heartbeat.vercelConfigured) {
    hints.push("VERCEL_TOKEN ausente no worker — configure para publicar prévias na Vercel.");
  }

  if (heartbeat.memFreeMb < MIN_HEALTHY_FREE_MEM_MB) {
    hints.push(
      `Memória livre baixa na VPS (${Math.round(heartbeat.memFreeMb)} MB livres; recomendado >= ${MIN_HEALTHY_FREE_MEM_MB} MB).`
    );
  }

  return {
    state,
    ageSeconds,
    hints,
    heartbeat,
  };
}
