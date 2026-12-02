import { NextRequest, NextResponse } from "next/server";
import type { SupabaseClient } from "@supabase/supabase-js";
import {
  assertUuid,
  onlyFields,
  readSitesBody,
  requireSitesContext,
  requireSitesProject,
  SitesError,
  sitesErrorResponse,
  textField,
} from "@/lib/sites/server";

const POLL_INTERVAL_MS = 1_500;
const HEARTBEAT_INTERVAL_MS = 25_000;
const SEEN_IDS_MAX = 2_000;
const MAX_POST_EVENTS = 50;

interface RunActivityRow {
  id: string;
  run_id: string;
  type: string;
  message: string;
  status: string | null;
  details: Record<string, unknown> | null;
  duration_ms: number | null;
  created_at: string;
}

interface ActivityParams {
  runId: string;
  projectId?: string;
}

function formatActivityRow(row: RunActivityRow) {
  const createdMs = Date.parse(row.created_at);
  return {
    id: row.id,
    run_id: row.run_id,
    type: row.type,
    message: row.message,
    status: row.status,
    details: row.details,
    duration: row.duration_ms,
    timestamp: Number.isFinite(createdMs) ? createdMs : Date.now(),
    created_at: row.created_at,
  };
}

function formatSseData(row: RunActivityRow): string {
  return `data: ${JSON.stringify(formatActivityRow(row))}\n\n`;
}

async function requireOwnedRun(
  db: SupabaseClient,
  clientId: string,
  runId: string,
  projectId?: string,
): Promise<{ id: string; project_id: string }> {
  assertUuid(runId);
  if (projectId !== undefined) {
    await requireSitesProject(clientId, projectId);
  }

  let query = db
    .from("website_runs")
    .select("id, project_id, client_id")
    .eq("id", runId)
    .eq("client_id", clientId);

  if (projectId !== undefined) {
    query = query.eq("project_id", projectId);
  }

  const { data: run, error } = await query.maybeSingle();
  if (error) throw new SitesError(503, "Não foi possível consultar a execução.");
  if (!run) throw new SitesError(404, "Execução não encontrada.");

  if (projectId === undefined) {
    await requireSitesProject(clientId, run.project_id);
  } else if (run.project_id !== projectId) {
    throw new SitesError(404, "Execução não encontrada.");
  }

  return { id: run.id, project_id: run.project_id };
}

function trackSeen(seen: Set<string>, id: string): boolean {
  if (seen.has(id)) return false;
  if (seen.size >= SEEN_IDS_MAX) {
    const oldest = seen.values().next().value;
    if (oldest !== undefined) seen.delete(oldest);
  }
  seen.add(id);
  return true;
}

function streamRunActivities(req: NextRequest, db: SupabaseClient, runId: string): Response {
  const encoder = new TextEncoder();
  let cleanupFn: (() => void) | null = null;

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      let closed = false;
      let pollingInFlight = false;
      let pollPending = false;
      let pollTimer: ReturnType<typeof setInterval> | null = null;
      let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
      const seenIds = new Set<string>();
      let cursorIso = new Date(0).toISOString();

      const enqueueText = (text: string) => {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(text));
        } catch {
          cleanup();
        }
      };

      const cleanup = () => {
        if (closed) return;
        closed = true;
        pollPending = false;
        if (pollTimer) {
          clearInterval(pollTimer);
          pollTimer = null;
        }
        if (heartbeatTimer) {
          clearInterval(heartbeatTimer);
          heartbeatTimer = null;
        }
        req.signal.removeEventListener("abort", cleanup);
        try {
          controller.close();
        } catch {
          // stream already closed
        }
      };

      const fetchAndEmit = async (initial: boolean) => {
        if (closed) return;
        if (pollingInFlight) {
          pollPending = true;
          return;
        }
        pollingInFlight = true;
        try {
          let query = db
            .from("website_run_activities")
            .select("id, run_id, type, message, status, details, duration_ms, created_at")
            .eq("run_id", runId)
            .order("created_at", { ascending: true })
            .limit(initial ? 500 : 100);

          if (!initial) {
            query = query.gte("created_at", cursorIso);
          }

          const { data, error } = await query;
          if (error || !Array.isArray(data) || closed) return;

          for (const raw of data as RunActivityRow[]) {
            if (closed) break;
            if (raw.created_at && raw.created_at > cursorIso) {
              cursorIso = raw.created_at;
            }
            if (!trackSeen(seenIds, raw.id)) continue;
            enqueueText(formatSseData(raw));
          }
        } finally {
          pollingInFlight = false;
          if (pollPending && !closed) {
            pollPending = false;
            void fetchAndEmit(false);
          }
        }
      };

      cleanupFn = cleanup;
      req.signal.addEventListener("abort", cleanup, { once: true });

      void fetchAndEmit(true);

      pollTimer = setInterval(() => {
        void fetchAndEmit(false);
      }, POLL_INTERVAL_MS);
      if (typeof (pollTimer as { unref?: () => void }).unref === "function") {
        (pollTimer as { unref: () => void }).unref();
      }

      heartbeatTimer = setInterval(() => {
        enqueueText(": ping\n\n");
      }, HEARTBEAT_INTERVAL_MS);
      if (typeof (heartbeatTimer as { unref?: () => void }).unref === "function") {
        (heartbeatTimer as { unref: () => void }).unref();
      }
    },
    cancel() {
      cleanupFn?.();
    },
  });

  return new Response(stream, {
    status: 200,
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    },
  });
}

export async function handleGetRunActivities(
  req: NextRequest,
  params: ActivityParams,
): Promise<Response> {
  const ctx = await requireSitesContext(req);
  if (!ctx.ok) return ctx.response;
  try {
    const run = await requireOwnedRun(ctx.db, ctx.clientId, params.runId, params.projectId);
    const stream = req.nextUrl.searchParams.get("stream") === "true";
    if (stream) {
      return streamRunActivities(req, ctx.db, run.id);
    }

    const { data, error } = await ctx.db
      .from("website_run_activities")
      .select("id, run_id, type, message, status, details, duration_ms, created_at")
      .eq("run_id", run.id)
      .order("created_at", { ascending: true })
      .limit(500);

    if (error) throw new SitesError(503, "Falha ao carregar atividades.");
    const activities = Array.isArray(data)
      ? (data as RunActivityRow[]).map(formatActivityRow)
      : [];
    return NextResponse.json({ activities });
  } catch (error) {
    return sitesErrorResponse(error);
  }
}

export async function handlePostRunActivities(
  req: NextRequest,
  params: ActivityParams,
): Promise<NextResponse> {
  const ctx = await requireSitesContext(req);
  if (!ctx.ok) return ctx.response;
  try {
    const run = await requireOwnedRun(ctx.db, ctx.clientId, params.runId, params.projectId);
    const body = await readSitesBody(req, 128 * 1024);
    onlyFields(body, ["events"]);
    if (!Array.isArray(body.events) || body.events.length === 0 || body.events.length > MAX_POST_EVENTS) {
      throw new SitesError(400, "Informe entre 1 e 50 eventos.");
    }

    const rows = body.events.map((raw) => {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
        throw new SitesError(400, "Evento de atividade inválido.");
      }
      const ev = raw as Record<string, unknown>;
      const type = textField(ev.type, 80, true);
      const message = textField(ev.message, 2000, true);
      const status = ev.status === undefined || ev.status === null ? null : textField(ev.status, 32, false);
      const details =
        ev.details && typeof ev.details === "object" && !Array.isArray(ev.details)
          ? (ev.details as Record<string, unknown>)
          : null;
      const durationMs =
        typeof ev.duration === "number" && Number.isFinite(ev.duration) && ev.duration >= 0
          ? Math.round(ev.duration)
          : null;
      const ts = typeof ev.timestamp === "number" && Number.isFinite(ev.timestamp) ? ev.timestamp : Date.now();
      return {
        run_id: run.id,
        type,
        message,
        status,
        details,
        duration_ms: durationMs,
        created_at: new Date(ts).toISOString(),
      };
    });

    const { error } = await ctx.db.from("website_run_activities").insert(rows);
    if (error) throw new SitesError(503, "Falha ao salvar atividades.");
    return NextResponse.json({ success: true });
  } catch (error) {
    return sitesErrorResponse(error);
  }
}
