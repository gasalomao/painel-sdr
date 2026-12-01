import { NextRequest, NextResponse } from "next/server";
import {
  INTERNAL_SECRET_HEADER,
  getInternalSecret,
  hasInternalSecret,
} from "@/lib/internal-auth";
import { requireClientId } from "@/lib/tenant";
import { safeSecretEqual } from "@/lib/webhook-security";
import {
  claimAgentJobs,
  completeAgentJob,
  failAgentJob,
  type AgentQueueJob,
} from "@/lib/agent/agent-job-queue";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

interface DrainJobResult {
  id: string;
  status: "completed" | "retry_scheduled" | "dead_letter" | "error";
  httpStatus?: number;
  error?: string;
}

function hasCronSecret(req: NextRequest): boolean {
  const cronSecret = String(process.env.CRON_SECRET || "").trim();
  if (!cronSecret) return false;

  const headerSecret = req.headers.get("x-cron-secret");
  if (headerSecret && safeSecretEqual(headerSecret, cronSecret)) {
    return true;
  }

  const authHeader = req.headers.get("authorization") || "";
  if (authHeader.startsWith("Bearer ")) {
    const token = authHeader.slice("Bearer ".length).trim();
    if (token && safeSecretEqual(token, cronSecret)) {
      return true;
    }
  }
  return false;
}

async function authorizeDrainRequest(
  req: NextRequest,
): Promise<{ ok: true } | { ok: false; response: NextResponse }> {
  if (hasInternalSecret(req) || hasCronSecret(req)) {
    return { ok: true };
  }
  const auth = await requireClientId(req);
  if (!auth.ok) {
    return { ok: false, response: auth.response };
  }
  if (!auth.isAdmin) {
    return {
      ok: false,
      response: NextResponse.json(
        { ok: false, error: "Acesso restrito ao administrador." },
        { status: 403 },
      ),
    };
  }
  return { ok: true };
}

async function processSingleJob(job: AgentQueueJob): Promise<DrainJobResult> {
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
    const agentMod = await import("@/app/api/agent/process/route");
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

async function handleDrain(req: NextRequest): Promise<NextResponse> {
  const auth = await authorizeDrainRequest(req);
  if (!auth.ok) return auth.response;

  let limit = 10;
  let workerId: string | undefined;

  const queryLimit = req.nextUrl.searchParams.get("limit");
  if (queryLimit) {
    const n = Number(queryLimit);
    if (Number.isFinite(n) && n > 0) limit = Math.min(50, Math.floor(n));
  }

  if (req.method === "POST") {
    try {
      const body = (await req.json().catch(() => null)) as
        | { limit?: unknown; workerId?: unknown }
        | null;
      if (body && typeof body === "object") {
        const n = Number(body.limit);
        if (Number.isFinite(n) && n > 0) limit = Math.min(50, Math.floor(n));
        if (typeof body.workerId === "string" && body.workerId.trim()) {
          workerId = body.workerId.trim();
        }
      }
    } catch {
      // body vazio é válido
    }
  }

  const jobs = await claimAgentJobs(limit, workerId, 240);
  if (jobs.length === 0) {
    return NextResponse.json({
      ok: true,
      claimed: 0,
      completed: 0,
      retried: 0,
      deadLetter: 0,
      results: [] as DrainJobResult[],
    });
  }

  // Serializa jobs da mesma conversa (client_id + remote_jid) e paraleliza entre conversas distintas
  const byConversation = new Map<string, AgentQueueJob[]>();
  for (const job of jobs) {
    const convKey = `${job.client_id}:${job.remote_jid}`;
    const list = byConversation.get(convKey) ?? [];
    list.push(job);
    byConversation.set(convKey, list);
  }

  const results: DrainJobResult[] = [];
  await Promise.all(
    Array.from(byConversation.values()).map(async (convJobs) => {
      for (const job of convJobs) {
        const res = await processSingleJob(job);
        results.push(res);
      }
    }),
  );

  const completed = results.filter((r) => r.status === "completed").length;
  const retried = results.filter((r) => r.status === "retry_scheduled").length;
  const deadLetter = results.filter((r) => r.status === "dead_letter").length;

  return NextResponse.json({
    ok: true,
    claimed: jobs.length,
    completed,
    retried,
    deadLetter,
    results,
  });
}

export async function POST(req: NextRequest): Promise<NextResponse> {
  return handleDrain(req);
}

export async function GET(req: NextRequest): Promise<NextResponse> {
  return handleDrain(req);
}
