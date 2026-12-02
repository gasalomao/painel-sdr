import { NextRequest, NextResponse } from "next/server";
import { requireClientId } from "@/lib/tenant";
import { supabaseAdmin } from "@/lib/supabase_admin";
import {
  REALTIME_HEARTBEAT_INTERVAL_MS,
  formatSseDataFrame,
  formatSseEventFrame,
  formatSsePingFrame,
  isRealtimeHubHealthy,
  parseRealtimeTopics,
  sanitizeRealtimeRecord,
  subscribeTenantRealtimeHub,
  type RealtimeTopic,
  type TenantRealtimeEvent,
} from "@/lib/realtime-hub";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const HEALTHY_DELTA_POLL_INTERVAL_MS = 10_000;
const DEGRADED_DELTA_POLL_INTERVAL_MS = 3_000;
const DELTA_LIMIT_PER_TOPIC = 50;
const SEEN_FINGERPRINTS_MAX = 1_000;
const DEFAULT_TOPICS: RealtimeTopic[] = ["chats_dashboard", "sessions"];

const SAFE_SESSION_VARIABLE_KEYS = new Set<string>([
  "_pause_reason",
  "handoff_summary",
  "ig_window_expires_at",
  "last_customer_message_at",
  "instagram_username",
]);

interface TopicQuerySpec {
  select: string;
  cursorColumn: "created_at" | "updated_at";
  useOrUpdatedAt?: boolean;
}

const TOPIC_QUERY_SPECS: Record<RealtimeTopic, TopicQuerySpec> = {
  chats_dashboard: {
    select:
      "id, client_id, remote_jid, instance_name, sender_type, agent_id, media_type, message_type, content, media_url, mimetype, file_name, message_id, status_envio, is_from_me, created_at, updated_at",
    cursorColumn: "created_at",
    useOrUpdatedAt: true,
  },
  sessions: {
    select:
      "id, client_id, contact_id, instance_name, agent_id, bot_status, last_message_at, unread_count, paused_by, paused_at, resume_at, current_stage_id, current_stage, channel, ig_window_expires_at, last_customer_message_at, instagram_username, variables, updated_at, created_at, contact:contacts(id, client_id, remote_jid, phone_number, nome_negocio, push_name, profile_pic_url, profile_pic, tags, created_at, updated_at)",
    cursorColumn: "updated_at",
  },
  webhook_logs: {
    select: "id, client_id, instance_name, event, payload, created_at",
    cursorColumn: "created_at",
  },
  leads_extraidos: {
    select:
      "id, client_id, remoteJid, nome_negocio, ramo_negocio, status, instance_name, telefone, avaliacao, reviews, website, categoria, icp_score, lead_type, instagram, created_at, updated_at",
    cursorColumn: "updated_at",
  },
  automation_logs: {
    select: "id, client_id, automation_id, kind, level, message, remote_jid, metadata, created_at",
    cursorColumn: "created_at",
  },
  automations: {
    select:
      "id, client_id, name, agent_id, instance_name, phase, status, scraped_count, last_error, last_error_at, started_at, finished_at, updated_at, created_at",
    cursorColumn: "updated_at",
  },
  campaign_logs: {
    select: "id, client_id, campaign_id, message, level, created_at",
    cursorColumn: "created_at",
  },
  followup_logs: {
    select: "id, client_id, followup_campaign_id, message, level, created_at",
    cursorColumn: "created_at",
  },
};

function isNonEmptyString(value: unknown): boolean {
  return typeof value === "string" && value.trim().length > 0;
}

function hasRecordId(value: unknown): boolean {
  if (typeof value === "number") return Number.isFinite(value);
  return isNonEmptyString(value);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isPartialHubEvent(ev: TenantRealtimeEvent): boolean {
  const rec = ev.record;
  if (ev.topic === "sessions") {
    if (!rec) return true;
    return !isNonEmptyString(rec.bot_status) && !isPlainObject(rec.contact);
  }
  if (ev.topic === "chats_dashboard") {
    if (!rec || !hasRecordId(rec.id)) return true;
    const hasContent = typeof rec.content === "string" && rec.content.length > 0;
    const hasMedia = isNonEmptyString(rec.media_url);
    const hasStatus = isNonEmptyString(rec.status_envio);
    return !hasContent && !hasMedia && !hasStatus;
  }
  return false;
}

function sanitizeSessionRow(row: Record<string, unknown>): Record<string, unknown> {
  const clean = sanitizeRealtimeRecord(row) ?? {};
  const rawVars = row.variables;
  if (rawVars && typeof rawVars === "object" && !Array.isArray(rawVars)) {
    const safeVars: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(rawVars as Record<string, unknown>)) {
      if (SAFE_SESSION_VARIABLE_KEYS.has(k)) {
        safeVars[k] = v;
      }
    }
    clean.variables = safeVars;
  } else {
    delete clean.variables;
  }
  return clean;
}

function projectTopicRecord(
  topic: RealtimeTopic,
  row: Record<string, unknown>,
): Record<string, unknown> {
  if (topic === "sessions") {
    return sanitizeSessionRow(row);
  }
  return sanitizeRealtimeRecord(row) ?? {};
}

function buildRowFingerprint(topic: RealtimeTopic, row: Record<string, unknown>): string {
  const id = String(row.id ?? "");
  const stamp = String(row.updated_at ?? row.created_at ?? "");
  const state = String(row.status_envio ?? row.bot_status ?? row.status ?? "");
  return `${topic}:${id}:${stamp}:${state}`;
}

function trackSeenFingerprint(seen: Set<string>, fingerprint: string): boolean {
  if (seen.has(fingerprint)) return false;
  if (seen.size >= SEEN_FINGERPRINTS_MAX) {
    const oldest = seen.values().next().value;
    if (oldest !== undefined) seen.delete(oldest);
  }
  seen.add(fingerprint);
  return true;
}

function resolveDeltaEventType(
  topic: RealtimeTopic,
  row: Record<string, unknown>,
  cursorIso: string,
): "INSERT" | "UPDATE" {
  if (
    topic === "webhook_logs" ||
    topic === "automation_logs" ||
    topic === "campaign_logs" ||
    topic === "followup_logs"
  ) {
    return "INSERT";
  }
  const createdAt = typeof row.created_at === "string" ? row.created_at : "";
  const updatedAt = typeof row.updated_at === "string" ? row.updated_at : "";
  if (createdAt && createdAt < cursorIso) {
    return "UPDATE";
  }
  if (createdAt && updatedAt && updatedAt !== createdAt && topic === "sessions") {
    return "UPDATE";
  }
  return "INSERT";
}

type DynamicQueryChain = PromiseLike<{ data?: unknown; error?: unknown }> & {
  eq: (col: string, val: unknown) => DynamicQueryChain;
  gte: (col: string, val: unknown) => DynamicQueryChain;
  or?: (expr: string) => DynamicQueryChain;
  order?: (col: string, opts?: { ascending?: boolean }) => DynamicQueryChain;
  limit?: (n: number) => DynamicQueryChain;
};

interface TopicCursors {
  createdAt: string;
  updatedAt: string;
}

async function fetchTopicDeltaRows(
  clientId: string,
  topic: RealtimeTopic,
  cursors: TopicCursors,
): Promise<Array<Record<string, unknown>>> {
  if (!supabaseAdmin || typeof supabaseAdmin.from !== "function") {
    return [];
  }
  const spec = TOPIC_QUERY_SPECS[topic];
  try {
    let query = supabaseAdmin
      .from(topic)
      .select(spec.select)
      .eq("client_id", clientId) as unknown as DynamicQueryChain;

    if (spec.useOrUpdatedAt && typeof query.or === "function") {
      query = query.or(`created_at.gte.${cursors.createdAt},updated_at.gte.${cursors.updatedAt}`);
    } else {
      const targetCursor = spec.cursorColumn === "updated_at" ? cursors.updatedAt : cursors.createdAt;
      query = query.gte(spec.cursorColumn, targetCursor);
    }

    if (typeof query.order === "function") {
      query = query.order(spec.cursorColumn, { ascending: true });
    }
    if (typeof query.limit === "function") {
      query = query.limit(DELTA_LIMIT_PER_TOPIC);
    }

    const { data, error } = await query;
    if (error || !Array.isArray(data)) {
      return [];
    }
    return data.filter(
      (item): item is Record<string, unknown> =>
        Boolean(item) && typeof item === "object" && !Array.isArray(item),
    );
  } catch {
    return [];
  }
}

export async function GET(req: NextRequest): Promise<Response> {
  const auth = await requireClientId(req);
  if (!auth.ok) {
    return auth.response;
  }

  const rawTopics = req.nextUrl.searchParams.get("topics");
  let topics: RealtimeTopic[];
  if (rawTopics !== null && rawTopics.trim() !== "") {
    topics = parseRealtimeTopics(rawTopics);
    if (topics.length === 0) {
      return NextResponse.json(
        { ok: false, error: "Nenhum tópico permitido informado." },
        { status: 400 },
      );
    }
  } else {
    topics = [...DEFAULT_TOPICS];
  }

  const { clientId } = auth;
  const encoder = new TextEncoder();
  const initialCursor = new Date(Date.now() - 1_000).toISOString();
  const cursors = new Map<RealtimeTopic, TopicCursors>();
  for (const t of topics) {
    cursors.set(t, { createdAt: initialCursor, updatedAt: initialCursor });
  }
  const seenFingerprints = new Set<string>();

  let cleanupFn: (() => void) | null = null;

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      let closed = false;
      let pollingInFlight = false;
      let pollPending = false;
      let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
      let pollTimer: ReturnType<typeof setInterval> | null = null;
      let unsubscribeHub: (() => void) | null = null;

      const enqueueText = (text: string) => {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(text));
        } catch {
          cleanup();
        }
      };

      const pollDeltas = async (): Promise<void> => {
        if (closed) return;
        if (pollingInFlight) {
          pollPending = true;
          return;
        }
        pollingInFlight = true;
        try {
          for (const topic of topics) {
            if (closed) break;
            const topicCursors = cursors.get(topic) ?? {
              createdAt: initialCursor,
              updatedAt: initialCursor,
            };
            const rows = await fetchTopicDeltaRows(clientId, topic, topicCursors);
            let maxCreatedAt = topicCursors.createdAt;
            let maxUpdatedAt = topicCursors.updatedAt;

            for (const row of rows) {
              if (closed) break;
              const rowClientId = typeof row.client_id === "string" ? row.client_id : "";
              if (rowClientId && rowClientId !== clientId) continue;

              const projected = projectTopicRecord(topic, row);
              const fp = buildRowFingerprint(topic, projected);
              const rowCreated = typeof row.created_at === "string" ? row.created_at : "";
              const rowUpdated = typeof row.updated_at === "string" ? row.updated_at : "";
              if (rowCreated && rowCreated > maxCreatedAt) {
                maxCreatedAt = rowCreated;
              }
              if (rowUpdated && rowUpdated > maxUpdatedAt) {
                maxUpdatedAt = rowUpdated;
              }
              if (!trackSeenFingerprint(seenFingerprints, fp)) {
                continue;
              }

              const event: TenantRealtimeEvent = {
                topic,
                eventType: resolveDeltaEventType(topic, row, topicCursors.createdAt),
                record: projected,
                ts: new Date().toISOString(),
              };
              enqueueText(formatSseDataFrame(event));
            }

            if (maxCreatedAt > topicCursors.createdAt || maxUpdatedAt > topicCursors.updatedAt) {
              cursors.set(topic, {
                createdAt: maxCreatedAt,
                updatedAt: maxUpdatedAt,
              });
            }
          }
        } finally {
          pollingInFlight = false;
          if (pollPending && !closed) {
            pollPending = false;
            void pollDeltas();
          }
        }
      };

      const cleanup = () => {
        if (closed) return;
        closed = true;
        pollPending = false;
        if (heartbeatTimer) {
          clearInterval(heartbeatTimer);
          heartbeatTimer = null;
        }
        if (pollTimer) {
          clearInterval(pollTimer);
          pollTimer = null;
        }
        if (unsubscribeHub) {
          unsubscribeHub();
          unsubscribeHub = null;
        }
        req.signal.removeEventListener("abort", cleanup);
        try {
          controller.close();
        } catch {
          // stream já encerrado pelo cliente
        }
      };

      cleanupFn = cleanup;

      req.signal.addEventListener("abort", cleanup, { once: true });

      unsubscribeHub = subscribeTenantRealtimeHub({
        clientId,
        topics,
        onEvent(ev: TenantRealtimeEvent) {
          if (closed) return;
          if (isPartialHubEvent(ev)) {
            void pollDeltas();
            return;
          }
          if (ev.record) {
            const topic = ev.topic as RealtimeTopic;
            const fp = buildRowFingerprint(topic, ev.record);
            trackSeenFingerprint(seenFingerprints, fp);
          }
          enqueueText(formatSseDataFrame(ev));
        },
        onEvict() {
          cleanup();
        },
      });

      enqueueText(
        formatSseEventFrame("ready", {
          ok: true,
          topics,
          ts: new Date().toISOString(),
        }),
      );

      heartbeatTimer = setInterval(() => {
        enqueueText(formatSsePingFrame());
      }, REALTIME_HEARTBEAT_INTERVAL_MS);
      if (typeof (heartbeatTimer as { unref?: () => void }).unref === "function") {
        (heartbeatTimer as { unref: () => void }).unref();
      }

      const pollIntervalMs = isRealtimeHubHealthy()
        ? HEALTHY_DELTA_POLL_INTERVAL_MS
        : DEGRADED_DELTA_POLL_INTERVAL_MS;
      pollTimer = setInterval(() => {
        void pollDeltas();
      }, pollIntervalMs);
      if (typeof (pollTimer as { unref?: () => void }).unref === "function") {
        (pollTimer as { unref: () => void }).unref();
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
