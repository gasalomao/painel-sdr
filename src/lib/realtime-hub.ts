/**
 * realtime-hub.ts — Barramento in-memory multi-tenant para SSE (/api/realtime/stream).
 *
 * Isola rigorosamente os eventos por `client_id`, aplica allowlist de tópicos,
 * remove chaves sensíveis de payloads antes do broadcast e limita listeners
 * ativos por tenant e globalmente para prevenir vazamento de memória.
 */

export const ALLOWED_REALTIME_TOPICS = [
  "webhook_logs",
  "chats_dashboard",
  "sessions",
  "leads_extraidos",
  "automation_logs",
  "automations",
  "campaign_logs",
  "followup_logs",
] as const;

export type RealtimeTopic = (typeof ALLOWED_REALTIME_TOPICS)[number];
export type RealtimeEventType = "INSERT" | "UPDATE" | "DELETE" | (string & {});

export interface TenantRealtimeEvent {
  topic: RealtimeTopic | string;
  eventType: RealtimeEventType;
  record?: Record<string, unknown>;
  ts: string;
}

export const REALTIME_HEARTBEAT_INTERVAL_MS = 20_000;
const MAX_LISTENERS_PER_TENANT = 50;
const MAX_TOTAL_LISTENERS = 1_000;

const ALLOWED_TOPIC_SET = new Set<string>(ALLOWED_REALTIME_TOPICS);

const REDACTED_KEYS = new Set<string>([
  "provider_config",
  "options",
  "password_hash",
  "token_hash",
  "api_key",
  "openrouter_api_key",
  "openrouter_keys",
  "gateway_api_key",
  "gateway_endpoints",
  "nvidia_api_key",
  "nvidia_accounts",
  "google_tokens",
  "google_credentials",
  "webhook_secret",
  "meta_app_secret",
  "access_token",
]);

interface HubListener {
  id: string;
  clientId: string;
  topics: Set<string>;
  onEvent: (event: TenantRealtimeEvent) => void;
  onEvict?: () => void;
}

interface RealtimeHubState {
  byClient: Map<string, Map<string, HubListener>>;
  insertionOrder: Array<{ clientId: string; listenerId: string }>;
  seq: number;
}

declare global {
  var __painelSdrRealtimeHub: RealtimeHubState | undefined;
}

function getHubState(): RealtimeHubState {
  if (!globalThis.__painelSdrRealtimeHub) {
    globalThis.__painelSdrRealtimeHub = {
      byClient: new Map(),
      insertionOrder: [],
      seq: 0,
    };
  }
  return globalThis.__painelSdrRealtimeHub;
}

export function isAllowedRealtimeTopic(topic: string): topic is RealtimeTopic {
  return ALLOWED_TOPIC_SET.has(String(topic || "").trim());
}

export function parseRealtimeTopics(raw: string | null | undefined): RealtimeTopic[] {
  if (!raw) return [];
  const seen = new Set<RealtimeTopic>();
  for (const part of String(raw).split(",")) {
    const clean = part.trim();
    if (isAllowedRealtimeTopic(clean)) {
      seen.add(clean);
    }
  }
  return Array.from(seen);
}

export function sanitizeRealtimeRecord(
  record?: Record<string, unknown> | null,
): Record<string, unknown> | undefined {
  if (!record || typeof record !== "object" || Array.isArray(record)) {
    return undefined;
  }
  const clean: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(record)) {
    if (REDACTED_KEYS.has(key)) continue;
    clean[key] = value;
  }
  return clean;
}

function removeListenerByIds(clientId: string, listenerId: string): HubListener | null {
  const state = getHubState();
  const bucket = state.byClient.get(clientId);
  if (!bucket) return null;
  const listener = bucket.get(listenerId) ?? null;
  if (!listener) return null;

  bucket.delete(listenerId);
  if (bucket.size === 0) {
    state.byClient.delete(clientId);
  }
  const idx = state.insertionOrder.findIndex(
    (item) => item.clientId === clientId && item.listenerId === listenerId,
  );
  if (idx !== -1) {
    state.insertionOrder.splice(idx, 1);
  }
  return listener;
}

function evictOldestForClient(clientId: string): void {
  const state = getHubState();
  const bucket = state.byClient.get(clientId);
  if (!bucket || bucket.size === 0) return;
  const oldestId = bucket.keys().next().value;
  if (!oldestId) return;
  const removed = removeListenerByIds(clientId, oldestId);
  if (removed?.onEvict) {
    try {
      removed.onEvict();
    } catch {
      // ignore eviction callback errors
    }
  }
}

function evictOldestGlobal(): void {
  const state = getHubState();
  const oldest = state.insertionOrder[0];
  if (!oldest) return;
  const removed = removeListenerByIds(oldest.clientId, oldest.listenerId);
  if (removed?.onEvict) {
    try {
      removed.onEvict();
    } catch {
      // ignore eviction callback errors
    }
  }
}

export interface SubscribeTenantRealtimeHubParams {
  clientId: string;
  topics?: ReadonlyArray<string>;
  onEvent: (event: TenantRealtimeEvent) => void;
  onEvict?: () => void;
}

export function subscribeTenantRealtimeHub(
  params: SubscribeTenantRealtimeHubParams,
): () => void {
  const cleanClientId = String(params.clientId || "").trim();
  if (!cleanClientId) {
    return () => {};
  }

  const state = getHubState();
  const topicSet = new Set<string>(
    (params.topics || []).map((t) => String(t).trim()).filter(isAllowedRealtimeTopic),
  );

  let bucket = state.byClient.get(cleanClientId);
  if (!bucket) {
    bucket = new Map();
    state.byClient.set(cleanClientId, bucket);
  }

  while (bucket.size >= MAX_LISTENERS_PER_TENANT) {
    evictOldestForClient(cleanClientId);
    bucket = state.byClient.get(cleanClientId);
    if (!bucket) {
      bucket = new Map();
      state.byClient.set(cleanClientId, bucket);
      break;
    }
  }

  while (state.insertionOrder.length >= MAX_TOTAL_LISTENERS) {
    evictOldestGlobal();
  }

  state.seq += 1;
  const listenerId = `lst-${state.seq}`;
  const listener: HubListener = {
    id: listenerId,
    clientId: cleanClientId,
    topics: topicSet,
    onEvent: params.onEvent,
    onEvict: params.onEvict,
  };

  bucket.set(listenerId, listener);
  state.insertionOrder.push({ clientId: cleanClientId, listenerId });

  let active = true;
  return () => {
    if (!active) return;
    active = false;
    removeListenerByIds(cleanClientId, listenerId);
  };
}

export function publishTenantRealtimeEvent(
  clientId: string,
  topic: string,
  eventType: RealtimeEventType,
  record?: Record<string, unknown> | null,
): number {
  const cleanClientId = String(clientId || "").trim();
  const cleanTopic = String(topic || "").trim();
  if (!cleanClientId || !isAllowedRealtimeTopic(cleanTopic)) {
    return 0;
  }

  const bucket = getHubState().byClient.get(cleanClientId);
  if (!bucket || bucket.size === 0) {
    return 0;
  }

  const event: TenantRealtimeEvent = {
    topic: cleanTopic,
    eventType: String(eventType || "INSERT"),
    record: sanitizeRealtimeRecord(record),
    ts: new Date().toISOString(),
  };

  let delivered = 0;
  for (const listener of Array.from(bucket.values())) {
    if (listener.topics.size > 0 && !listener.topics.has(cleanTopic)) {
      continue;
    }
    try {
      listener.onEvent(event);
      delivered += 1;
    } catch {
      // Falha de um listener isolado nunca interrompe os demais do tenant
    }
  }
  return delivered;
}

export function formatSseDataFrame(payload: unknown): string {
  return `data: ${JSON.stringify(payload)}\n\n`;
}

export function formatSseEventFrame(eventName: string, payload: unknown): string {
  return `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`;
}

export function formatSsePingFrame(): string {
  return `: ping ${Date.now()}\n\n`;
}

export function getRealtimeHubStats(): { tenants: number; listeners: number } {
  const state = getHubState();
  return {
    tenants: state.byClient.size,
    listeners: state.insertionOrder.length,
  };
}

export function resetRealtimeHubForTests(): void {
  const state = getHubState();
  state.byClient.clear();
  state.insertionOrder.length = 0;
  state.seq = 0;
}
