/**
 * agent-job-queue.ts — Fila persistente Postgres (`agent_job_queue`) + wakeup Redis opcional.
 *
 * Permite desacoplar webhooks do processamento pesado da IA (transcrição, visão,
 * RAG, LLM) com lease `FOR UPDATE SKIP LOCKED`, backoff exponencial e `dead_letter`.
 * Se a tabela/RPC ainda não existir no banco, degrada graciosamente para processamento inline.
 */

import net from "node:net";
import tls from "node:tls";
import { randomUUID } from "node:crypto";
import { supabaseAdmin } from "@/lib/supabase_admin";
import { getInternalSecret, INTERNAL_SECRET_HEADER } from "@/lib/internal-auth";
import { acquireDistributedTickLock, releaseDistributedTickLock } from "@/lib/tick-lock";

export type AgentJobStatus =
  | "pending"
  | "processing"
  | "completed"
  | "failed"
  | "dead_letter";

export interface AgentJobPayload {
  instanceName: string;
  remoteJid: string;
  alternateJid?: string | null;
  text: string;
  inboundMessageType?: string | null;
  messageId?: string | null;
  sessionId?: string | null;
  overrideAgentId?: number | string | null;
  forceActive?: boolean;
  [key: string]: unknown;
}

export interface AgentQueueJob {
  id: string;
  client_id: string;
  instance_name: string;
  remote_jid: string;
  message_id: string | null;
  payload: AgentJobPayload;
  status: AgentJobStatus;
  attempts: number;
  max_attempts: number;
  locked_until: string | null;
  worker_id: string | null;
  last_error: string | null;
  scheduled_for: string;
  created_at: string;
  updated_at: string;
}

export interface EnqueueAgentJobInput {
  clientId: string;
  instanceName: string;
  remoteJid: string;
  messageId?: string | null;
  payload: AgentJobPayload;
  maxAttempts?: number;
  delaySeconds?: number;
}

export interface EnqueueAgentJobResult {
  queued: boolean;
  fallbackInline: boolean;
  deduplicated?: boolean;
  jobId?: string;
  reason?: string;
}

export const AGENT_JOB_QUEUE_WAKEUP_CHANNEL = "sdr:agent_job_queue:wakeup";
const REDIS_WAKEUP_CHANNEL = AGENT_JOB_QUEUE_WAKEUP_CHANNEL;
const REDIS_WAKEUP_TIMEOUT_MS = 800;
const BASE_BACKOFF_MS = 5_000;
const MAX_BACKOFF_MS = 300_000;
const DEFAULT_CONSUMER_POLL_INTERVAL_MS = 5_000;
const DEFAULT_REDIS_SAFETY_POLL_MS = 30_000;
const DEFAULT_DRAIN_LOCK_KEY = "agent:job_queue:drain";
const DEFAULT_DRAIN_LOCK_TTL_MS = 120_000;

function isMissingQueueRelationError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const errObj = error as { code?: unknown; message?: unknown; details?: unknown };
  const code = String(errObj.code || "");
  if (code === "42P01" || code === "42883" || code === "PGRST202" || code === "PGRST205") {
    return true;
  }
  const msg = `${String(errObj.message || "")} ${String(errObj.details || "")}`;
  return /agent_job_queue|claim_agent_jobs|does not exist|schema cache/i.test(msg);
}

function encodeResp(args: string[]): Buffer {
  const parts: string[] = [`*${args.length}\r\n`];
  for (const arg of args) {
    const str = String(arg);
    parts.push(`$${Buffer.byteLength(str, "utf8")}\r\n${str}\r\n`);
  }
  return Buffer.from(parts.join(""), "utf8");
}

async function publishRedisWakeupSignal(clientId: string): Promise<void> {
  const redisUrl = String(process.env.REDIS_URL || "").trim();
  if (!redisUrl) return;

  let parsed: URL;
  try {
    parsed = new URL(redisUrl);
  } catch {
    return;
  }

  const useTls = parsed.protocol === "rediss:";
  const host = parsed.hostname || "127.0.0.1";
  const port = Number(parsed.port || (useTls ? 6380 : 6379));
  const password = parsed.password ? decodeURIComponent(parsed.password) : "";
  const username = parsed.username ? decodeURIComponent(parsed.username) : "";

  await new Promise<void>((resolve) => {
    let settled = false;
    const socket = useTls
      ? tls.connect({ host, port, servername: host })
      : net.createConnection({ host, port });

    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve();
    };

    const timer = setTimeout(done, REDIS_WAKEUP_TIMEOUT_MS);
    if (typeof timer.unref === "function") timer.unref();

    socket.once("error", done);
    socket.once(useTls ? "secureConnect" : "connect", () => {
      if (password) {
        socket.write(encodeResp(username ? ["AUTH", username, password] : ["AUTH", password]));
      }
      socket.write(encodeResp(["PUBLISH", REDIS_WAKEUP_CHANNEL, clientId]));
      setTimeout(done, 50);
    });
  });
}

export function computeAgentJobBackoffMs(attempts: number): number {
  const exp = Math.max(0, Math.floor(attempts) - 1);
  return Math.min(MAX_BACKOFF_MS, BASE_BACKOFF_MS * Math.pow(2, exp));
}

export async function enqueueAgentJob(
  input: EnqueueAgentJobInput,
): Promise<EnqueueAgentJobResult> {
  const clientId = String(input.clientId || "").trim();
  const instanceName = String(input.instanceName || "").trim();
  const remoteJid = String(input.remoteJid || "").trim();

  if (!clientId || !instanceName || !remoteJid) {
    return { queued: false, fallbackInline: true, reason: "invalid_input" };
  }
  if (!supabaseAdmin || typeof supabaseAdmin.from !== "function") {
    return { queued: false, fallbackInline: true, reason: "db_unavailable" };
  }

  const messageId =
    typeof input.messageId === "string" && input.messageId.trim()
      ? input.messageId.trim()
      : null;
  const maxAttempts = Math.min(10, Math.max(1, Math.floor(Number(input.maxAttempts) || 5)));
  const delayMs = Math.max(0, Number(input.delaySeconds) || 0) * 1000;
  const nowIso = new Date().toISOString();
  const scheduledForIso = new Date(Date.now() + delayMs).toISOString();

  try {
    const { data, error } = await supabaseAdmin
      .from("agent_job_queue")
      .insert({
        client_id: clientId,
        instance_name: instanceName,
        remote_jid: remoteJid,
        message_id: messageId,
        payload: input.payload ?? {},
        status: "pending",
        attempts: 0,
        max_attempts: maxAttempts,
        scheduled_for: scheduledForIso,
        created_at: nowIso,
        updated_at: nowIso,
      })
      .select("id")
      .maybeSingle();

    if (error) {
      const code = String((error as { code?: unknown }).code || "");
      if (code === "23505") {
        return { queued: true, fallbackInline: false, deduplicated: true };
      }
      if (isMissingQueueRelationError(error)) {
        return { queued: false, fallbackInline: true, reason: "queue_table_missing" };
      }
      console.warn(
        "[agent-job-queue] Erro ao enfileirar job — degradando para inline:",
        (error as { message?: string }).message || error,
      );
      return {
        queued: false,
        fallbackInline: true,
        reason: String((error as { message?: string }).message || "enqueue_failed"),
      };
    }

    publishRedisWakeupSignal(clientId).catch(() => {});

    const insertedId =
      data && typeof data === "object" && "id" in data && data.id ? String(data.id) : undefined;
    return {
      queued: true,
      fallbackInline: false,
      jobId: insertedId,
    };
  } catch (err) {
    return {
      queued: false,
      fallbackInline: true,
      reason: err instanceof Error ? err.message : "enqueue_exception",
    };
  }
}

export async function claimAgentJobs(
  limit = 5,
  workerId?: string,
  leaseSeconds = 240,
): Promise<AgentQueueJob[]> {
  if (!supabaseAdmin || typeof supabaseAdmin.rpc !== "function") {
    return [];
  }

  const safeLimit = Math.min(100, Math.max(1, Math.floor(Number(limit) || 5)));
  const safeLease = Math.min(3_600, Math.max(10, Math.floor(Number(leaseSeconds) || 240)));
  const safeWorker =
    typeof workerId === "string" && workerId.trim()
      ? workerId.trim()
      : `worker-${process.pid}-${randomUUID().slice(0, 8)}`;

  try {
    const { data, error } = await supabaseAdmin.rpc("claim_agent_jobs", {
      p_limit: safeLimit,
      p_worker_id: safeWorker,
      p_lease_seconds: safeLease,
    });

    if (error) {
      if (!isMissingQueueRelationError(error)) {
        console.warn(
          "[agent-job-queue] Erro em claim_agent_jobs:",
          (error as { message?: string }).message || error,
        );
      }
      return [];
    }

    return Array.isArray(data) ? (data as AgentQueueJob[]) : [];
  } catch {
    return [];
  }
}

export async function completeAgentJob(
  jobId: string,
): Promise<{ ok: boolean; error?: string }> {
  const cleanId = String(jobId || "").trim();
  if (!cleanId || !supabaseAdmin || typeof supabaseAdmin.from !== "function") {
    return { ok: false, error: "invalid_job_or_db" };
  }

  try {
    const { error } = await supabaseAdmin
      .from("agent_job_queue")
      .update({
        status: "completed",
        locked_until: null,
        worker_id: null,
        last_error: null,
        updated_at: new Date().toISOString(),
      })
      .eq("id", cleanId);

    if (error) {
      return { ok: false, error: String((error as { message?: string }).message || error) };
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : "complete_failed" };
  }
}

export async function failAgentJob(
  jobId: string,
  errorMessage: string,
  options?: { currentAttempts?: number; maxAttempts?: number },
): Promise<{ ok: boolean; status?: AgentJobStatus; nextScheduledFor?: string; error?: string }> {
  const cleanId = String(jobId || "").trim();
  if (!cleanId || !supabaseAdmin || typeof supabaseAdmin.from !== "function") {
    return { ok: false, error: "invalid_job_or_db" };
  }

  const safeError = String(errorMessage || "unknown_error").slice(0, 1_000);

  try {
    let rowAttempts = options?.currentAttempts;
    let rowMaxAttempts = options?.maxAttempts;

    if (rowAttempts === undefined || rowMaxAttempts === undefined) {
      const { data } = await supabaseAdmin
        .from("agent_job_queue")
        .select("attempts, max_attempts")
        .eq("id", cleanId)
        .maybeSingle();

      if (data && typeof data === "object") {
        const rec = data as { attempts?: unknown; max_attempts?: unknown };
        if (rowAttempts === undefined && rec.attempts !== undefined) {
          rowAttempts = Number(rec.attempts);
        }
        if (rowMaxAttempts === undefined && rec.max_attempts !== undefined) {
          rowMaxAttempts = Number(rec.max_attempts);
        }
      }
    }

    const attempts = Math.max(1, Math.floor(Number(rowAttempts ?? 1)));
    const maxAttempts = Math.max(1, Math.floor(Number(rowMaxAttempts ?? 5)));
    const exhausted = attempts >= maxAttempts;
    const nextStatus: AgentJobStatus = exhausted ? "dead_letter" : "pending";
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const nextScheduledFor = exhausted
      ? undefined
      : new Date(nowMs + computeAgentJobBackoffMs(attempts)).toISOString();

    const updatePayload: Record<string, unknown> = {
      status: nextStatus,
      attempts,
      locked_until: null,
      worker_id: null,
      last_error: safeError,
      updated_at: nowIso,
    };
    if (nextScheduledFor) {
      updatePayload.scheduled_for = nextScheduledFor;
    }

    const { error } = await supabaseAdmin
      .from("agent_job_queue")
      .update(updatePayload)
      .eq("id", cleanId);

    if (error) {
      return { ok: false, error: String((error as { message?: string }).message || error) };
    }
    return { ok: true, status: nextStatus, nextScheduledFor };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : "fail_job_exception" };
  }
}

export interface DrainAgentQueueJobResult {
  id: string;
  status: "completed" | "retry_scheduled" | "dead_letter" | "error";
  httpStatus?: number;
  error?: string;
}

export interface DrainAgentQueueResult {
  skipped?: boolean;
  reason?: string;
  claimed: number;
  completed: number;
  retried: number;
  deadLetter: number;
  results: DrainAgentQueueJobResult[];
}

export interface DrainAgentJobQueueOptions {
  limit?: number;
  maxBatches?: number;
  workerId?: string;
  leaseSeconds?: number;
  lockTtlMs?: number;
  skipEnvCheck?: boolean;
  signal?: AbortSignal;
  processJob?: (job: AgentQueueJob) => Promise<DrainAgentQueueJobResult>;
}

export interface AgentQueueConsumerOptions {
  signal?: AbortSignal;
  pollIntervalMs?: number;
  redisSafetyPollMs?: number;
  limit?: number;
  skipEnvCheck?: boolean;
  onDrain?: (options?: DrainAgentJobQueueOptions) => Promise<DrainAgentQueueResult>;
}

export interface AgentQueueConsumerHandle {
  stop: () => void;
  triggerDrain: (reason?: string) => Promise<void>;
  isRedisSubscribed: () => boolean;
}

export function isAgentQueueConsumerEnabled(): boolean {
  return (
    process.env.AGENT_FOLLOWUP_WORKER_ENABLED !== "false" &&
    process.env.AGENT_JOB_QUEUE_WORKER_ENABLED !== "false" &&
    process.env.DISABLE_BACKGROUND_WORKERS !== "true"
  );
}

export function isAgentQueueConsumerConfigured(): boolean {
  if (!isAgentQueueConsumerEnabled()) return false;
  const supabaseUrl = String(process.env.NEXT_PUBLIC_SUPABASE_URL || "").trim();
  const serviceKey = String(process.env.SUPABASE_SERVICE_ROLE_KEY || "").trim();
  if (!supabaseUrl || !serviceKey) return false;
  const lowerUrl = supabaseUrl.toLowerCase();
  if (lowerUrl.includes("placeholder") || lowerUrl.includes("example.supabase")) {
    return false;
  }
  return Boolean(getInternalSecret());
}

/**
 * Faz parse incremental de frames RESP Array recebidos do Redis Pub/Sub.
 * Mantém bytes parciais no Buffer `remaining` até completar o próximo frame.
 */
export function parseRespArrayFrames(rawBuf: Buffer): { frames: string[][]; remaining: Buffer } {
  const frames: string[][] = [];
  let offset = 0;

  while (offset < rawBuf.length) {
    const startOffset = offset;
    const prefix = rawBuf[offset];
    const lineEnd = rawBuf.indexOf("\r\n", offset);
    if (lineEnd === -1) break;

    // Respostas simples (+OK, +PONG, -ERR, :1) fora de array são descartadas
    if (prefix !== 42 /* '*' */) {
      offset = lineEnd + 2;
      continue;
    }

    const count = Number(rawBuf.subarray(offset + 1, lineEnd).toString("utf8"));
    if (!Number.isInteger(count) || count < 0) {
      offset = lineEnd + 2;
      continue;
    }

    let cursor = lineEnd + 2;
    const items: string[] = [];
    let incomplete = false;

    for (let i = 0; i < count; i++) {
      if (cursor >= rawBuf.length) {
        incomplete = true;
        break;
      }
      const elemPrefix = rawBuf[cursor];
      const elemLineEnd = rawBuf.indexOf("\r\n", cursor);
      if (elemLineEnd === -1) {
        incomplete = true;
        break;
      }

      if (elemPrefix === 36 /* '$' */) {
        const byteLen = Number(rawBuf.subarray(cursor + 1, elemLineEnd).toString("utf8"));
        if (byteLen === -1) {
          items.push("");
          cursor = elemLineEnd + 2;
          continue;
        }
        if (!Number.isInteger(byteLen) || byteLen < 0) {
          incomplete = true;
          break;
        }
        const bodyStart = elemLineEnd + 2;
        const bodyEnd = bodyStart + byteLen;
        if (bodyEnd + 2 > rawBuf.length) {
          incomplete = true;
          break;
        }
        items.push(rawBuf.subarray(bodyStart, bodyEnd).toString("utf8"));
        cursor = bodyEnd + 2;
      } else {
        items.push(rawBuf.subarray(cursor + 1, elemLineEnd).toString("utf8"));
        cursor = elemLineEnd + 2;
      }
    }

    if (incomplete) {
      offset = startOffset;
      break;
    }

    frames.push(items);
    offset = cursor;
  }

  return {
    frames,
    remaining: offset === 0 ? rawBuf : rawBuf.subarray(offset),
  };
}

async function processSingleAgentQueueJob(job: AgentQueueJob): Promise<DrainAgentQueueJobResult> {
  const internalSecret = getInternalSecret();
  if (!internalSecret) {
    const failed = await failAgentJob(
      job.id,
      "AUTH_SECRET/SUPABASE_SERVICE_ROLE_KEY ausente para processar fila.",
      { currentAttempts: job.attempts, maxAttempts: job.max_attempts },
    );
    return {
      id: job.id,
      status: failed.status === "dead_letter" ? "dead_letter" : "retry_scheduled",
      error: "missing_internal_secret",
    };
  }

  try {
    const [{ NextRequest }, agentMod] = await Promise.all([
      import("next/server"),
      import("@/app/api/agent/process/route"),
    ]);

    const payload = job.payload ?? {
      instanceName: job.instance_name,
      remoteJid: job.remote_jid,
      text: "",
    };

    const headers: Record<string, string> = {
      "content-type": "application/json",
      [INTERNAL_SECRET_HEADER]: internalSecret,
    };
    if (
      payload.overrideAgentId !== undefined &&
      payload.overrideAgentId !== null &&
      String(payload.overrideAgentId).trim() !== ""
    ) {
      headers["x-test-agent-id"] = String(payload.overrideAgentId);
    }

    const body = {
      instanceName: payload.instanceName || job.instance_name,
      remoteJid: payload.remoteJid || job.remote_jid,
      ...(payload.alternateJid ? { alternateJid: payload.alternateJid } : {}),
      text: typeof payload.text === "string" ? payload.text : "",
      inboundMessageType: payload.inboundMessageType ?? null,
      messageId: payload.messageId ?? job.message_id ?? null,
      sessionId: payload.sessionId ?? null,
      ...(payload.forceActive ? { forceActive: true } : {}),
    };

    const internalReq = new NextRequest("http://localhost/api/agent/process", {
      method: "POST",
      headers,
      body: JSON.stringify(body),
    });

    const response = await agentMod.POST(internalReq);
    const json = (await response.json().catch(() => null)) as
      | { success?: boolean; error?: string }
      | null;

    if (response.ok && json?.success !== false) {
      await completeAgentJob(job.id);
      return { id: job.id, status: "completed", httpStatus: response.status };
    }

    const nonRetryable = response.status === 400 || response.status === 403 || response.status === 404;
    const errMsg = json?.error || `HTTP ${response.status} ao processar job`;
    const failRes = await failAgentJob(job.id, errMsg, {
      currentAttempts: nonRetryable ? job.max_attempts : job.attempts,
      maxAttempts: job.max_attempts,
    });
    return {
      id: job.id,
      status: failRes.status === "dead_letter" ? "dead_letter" : "retry_scheduled",
      httpStatus: response.status,
      error: errMsg,
    };
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    const failRes = await failAgentJob(job.id, errMsg, {
      currentAttempts: job.attempts,
      maxAttempts: job.max_attempts,
    });
    return {
      id: job.id,
      status: failRes.status === "dead_letter" ? "dead_letter" : "retry_scheduled",
      error: errMsg,
    };
  }
}

export async function drainAgentJobQueue(
  options?: DrainAgentJobQueueOptions,
): Promise<DrainAgentQueueResult> {
  if (!isAgentQueueConsumerEnabled()) {
    return {
      skipped: true,
      reason: "worker_disabled",
      claimed: 0,
      completed: 0,
      retried: 0,
      deadLetter: 0,
      results: [],
    };
  }

  if (!options?.skipEnvCheck && !options?.processJob && !isAgentQueueConsumerConfigured()) {
    return {
      skipped: true,
      reason: "env_not_configured",
      claimed: 0,
      completed: 0,
      retried: 0,
      deadLetter: 0,
      results: [],
    };
  }

  const limit = Math.min(50, Math.max(1, Math.floor(Number(options?.limit) || 10)));
  const maxBatches = Math.min(20, Math.max(1, Math.floor(Number(options?.maxBatches) || 5)));
  const leaseSeconds = Math.min(3_600, Math.max(10, Math.floor(Number(options?.leaseSeconds) || 240)));
  const lockTtlMs = Math.max(5_000, Math.floor(Number(options?.lockTtlMs) || DEFAULT_DRAIN_LOCK_TTL_MS));
  const workerId =
    options?.workerId?.trim() || `internal-queue-${process.pid}-${randomUUID().slice(0, 8)}`;
  const jobRunner = options?.processJob ?? processSingleAgentQueueJob;

  const lock = await acquireDistributedTickLock(DEFAULT_DRAIN_LOCK_KEY, lockTtlMs, workerId);
  if (!lock.acquired) {
    return {
      skipped: true,
      reason: "lock_busy",
      claimed: 0,
      completed: 0,
      retried: 0,
      deadLetter: 0,
      results: [],
    };
  }

  let claimedTotal = 0;
  const results: DrainAgentQueueJobResult[] = [];

  try {
    for (let batch = 0; batch < maxBatches; batch++) {
      if (options?.signal?.aborted) break;

      const jobs = await claimAgentJobs(limit, workerId, leaseSeconds);
      if (jobs.length === 0) break;

      claimedTotal += jobs.length;

      // Serializa jobs da mesma conversa (client_id + remote_jid) e paraleliza entre conversas
      const byConversation = new Map<string, AgentQueueJob[]>();
      for (const job of jobs) {
        const convKey = `${job.client_id}:${job.remote_jid}`;
        const list = byConversation.get(convKey) ?? [];
        list.push(job);
        byConversation.set(convKey, list);
      }

      await Promise.all(
        Array.from(byConversation.values()).map(async (convJobs) => {
          for (const job of convJobs) {
            if (options?.signal?.aborted) break;
            const res = await jobRunner(job);
            results.push(res);
          }
        }),
      );

      if (jobs.length < limit) break;
    }
  } finally {
    await releaseDistributedTickLock(DEFAULT_DRAIN_LOCK_KEY, lock.ownerId);
  }

  return {
    claimed: claimedTotal,
    completed: results.filter((r) => r.status === "completed").length,
    retried: results.filter((r) => r.status === "retry_scheduled").length,
    deadLetter: results.filter((r) => r.status === "dead_letter").length,
    results,
  };
}

export function startAgentJobQueueConsumer(
  options?: AgentQueueConsumerOptions,
): AgentQueueConsumerHandle {
  const noopHandle: AgentQueueConsumerHandle = {
    stop: () => {},
    triggerDrain: async () => {},
    isRedisSubscribed: () => false,
  };

  if (options?.signal?.aborted) {
    return noopHandle;
  }
  if (!isAgentQueueConsumerEnabled()) {
    return noopHandle;
  }
  if (!options?.skipEnvCheck && !isAgentQueueConsumerConfigured()) {
    return noopHandle;
  }

  const pollIntervalMs = Math.max(
    50,
    Math.floor(Number(options?.pollIntervalMs) || DEFAULT_CONSUMER_POLL_INTERVAL_MS),
  );
  const redisSafetyPollMs = Math.max(
    pollIntervalMs,
    Math.floor(Number(options?.redisSafetyPollMs) || DEFAULT_REDIS_SAFETY_POLL_MS),
  );
  const limit = Math.min(50, Math.max(1, Math.floor(Number(options?.limit) || 10)));
  const drainFn = options?.onDrain ?? drainAgentJobQueue;

  let stopped = false;
  let inFlight = false;
  let pendingWakeup = false;
  let redisSubscribed = false;
  let lastPollDrainAt = 0;
  let reconnectAttempt = 0;
  let activeSocket: net.Socket | tls.TLSSocket | null = null;
  let reconnectTimer: NodeJS.Timeout | null = null;
  let startupTimer: NodeJS.Timeout | null = null;

  const runDrain = async (_reason: string): Promise<void> => {
    if (stopped || options?.signal?.aborted) return;
    if (inFlight) {
      pendingWakeup = true;
      return;
    }

    inFlight = true;
    try {
      do {
        pendingWakeup = false;
        const summary = await drainFn({
          limit,
          skipEnvCheck: options?.skipEnvCheck,
          signal: options?.signal,
        });
        if (summary.claimed > 0) {
          console.log(
            `[agent-job-queue] dreno (${_reason}): claimed=${summary.claimed} completed=${summary.completed} retried=${summary.retried} deadLetter=${summary.deadLetter}`,
          );
        }
      } while (pendingWakeup && !stopped && !options?.signal?.aborted);
    } catch (err) {
      console.warn(
        "[agent-job-queue] Falha no dreno interno da fila:",
        err instanceof Error ? err.message : String(err),
      );
    } finally {
      inFlight = false;
    }
  };

  const scheduleRedisReconnect = (): void => {
    if (stopped || options?.signal?.aborted || reconnectTimer) return;
    const delayMs = Math.min(30_000, 2_000 * Math.pow(2, Math.min(4, reconnectAttempt)));
    reconnectAttempt++;
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      connectRedisSubscriber();
    }, delayMs);
    if (typeof reconnectTimer.unref === "function") reconnectTimer.unref();
  };

  const connectRedisSubscriber = (): void => {
    if (stopped || options?.signal?.aborted) return;
    const redisUrl = String(process.env.REDIS_URL || "").trim();
    if (!redisUrl) return;

    let parsed: URL;
    try {
      parsed = new URL(redisUrl);
    } catch {
      return;
    }
    if (parsed.protocol !== "redis:" && parsed.protocol !== "rediss:") {
      return;
    }

    const useTls = parsed.protocol === "rediss:";
    const host = parsed.hostname || "127.0.0.1";
    const port = Number(parsed.port || (useTls ? 6380 : 6379));
    const password = parsed.password ? decodeURIComponent(parsed.password) : "";
    const username = parsed.username ? decodeURIComponent(parsed.username) : "";

    const socket = useTls
      ? tls.connect({ host, port, servername: host })
      : net.createConnection({ host, port });
    activeSocket = socket;

    let buffer: Buffer = Buffer.alloc(0);

    const handleDisconnect = (err?: Error) => {
      if (activeSocket === socket) {
        activeSocket = null;
      }
      redisSubscribed = false;
      if (err && !stopped && !options?.signal?.aborted) {
        console.warn("[agent-job-queue] Subscriber Redis desconectado:", err.message);
      }
      socket.destroy();
      scheduleRedisReconnect();
    };

    socket.once("error", (err) => handleDisconnect(err));
    socket.once("close", () => handleDisconnect());

    socket.once(useTls ? "secureConnect" : "connect", () => {
      if (stopped || options?.signal?.aborted) {
        socket.destroy();
        return;
      }
      if (password) {
        socket.write(encodeResp(username ? ["AUTH", username, password] : ["AUTH", password]));
      }
      socket.write(encodeResp(["SUBSCRIBE", REDIS_WAKEUP_CHANNEL]));
    });

    socket.on("data", (chunk: Buffer) => {
      buffer = buffer.length === 0 ? chunk : Buffer.concat([buffer, chunk]);
      const parsedFrames = parseRespArrayFrames(buffer);
      buffer = parsedFrames.remaining;

      for (const frame of parsedFrames.frames) {
        const kind = String(frame[0] || "").toLowerCase();
        const channel = String(frame[1] || "");
        if (kind === "subscribe" && channel === REDIS_WAKEUP_CHANNEL) {
          redisSubscribed = true;
          reconnectAttempt = 0;
          void runDrain("redis_subscribed");
        } else if (kind === "message" && channel === REDIS_WAKEUP_CHANNEL) {
          void runDrain("redis_wakeup");
        }
      }
    });
  };

  connectRedisSubscriber();

  const pollTimer = setInterval(() => {
    if (stopped || options?.signal?.aborted) return;
    const now = Date.now();
    if (redisSubscribed && now - lastPollDrainAt < redisSafetyPollMs) {
      return;
    }
    lastPollDrainAt = now;
    void runDrain(redisSubscribed ? "redis_safety_poll" : "fallback_poll");
  }, pollIntervalMs);
  if (typeof pollTimer.unref === "function") pollTimer.unref();

  startupTimer = setTimeout(() => {
    startupTimer = null;
    lastPollDrainAt = Date.now();
    void runDrain("startup");
  }, 50);
  if (typeof startupTimer.unref === "function") startupTimer.unref();

  const stop = (): void => {
    if (stopped) return;
    stopped = true;
    redisSubscribed = false;
    clearInterval(pollTimer);
    if (startupTimer) {
      clearTimeout(startupTimer);
      startupTimer = null;
    }
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    if (activeSocket) {
      activeSocket.destroy();
      activeSocket = null;
    }
  };

  options?.signal?.addEventListener("abort", stop, { once: true });

  return {
    stop,
    triggerDrain: (reason = "manual") => runDrain(reason),
    isRedisSubscribed: () => redisSubscribed,
  };
}
