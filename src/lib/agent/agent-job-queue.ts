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

const REDIS_WAKEUP_CHANNEL = "sdr:agent_job_queue:wakeup";
const REDIS_WAKEUP_TIMEOUT_MS = 800;
const BASE_BACKOFF_MS = 5_000;
const MAX_BACKOFF_MS = 300_000;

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
