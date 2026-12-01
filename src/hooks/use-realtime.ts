"use client";

import { useEffect, useRef, useState } from "react";

export type RealtimeEventType = "INSERT" | "UPDATE" | "DELETE";

export interface RealtimeEvent<T = Record<string, unknown>> {
  eventType: RealtimeEventType;
  new: T;
  old: Partial<T>;
}

export interface TenantStreamEvent {
  topic: string;
  eventType: string;
  record?: Record<string, unknown>;
  ts: string;
}

export interface SubscribeTenantStreamOptions {
  topics: string[];
  enabled?: boolean;
  onEvent: (ev: TenantStreamEvent) => void;
  onStatusChange?: (connected: boolean) => void;
}

export type MappedRealtimeMessage = Record<string, unknown> & {
  id: string;
  remote_jid: unknown;
  conversation_id: unknown;
  client_id: unknown;
  sender_type: "bot" | "customer" | "agent";
  sender_id?: string;
  content_type: string;
  content_text: string;
  media_url?: string;
  mimetype?: string;
  file_name?: string;
  message_id: unknown;
  status?: string;
  created_at: unknown;
};

export interface UseRealtimeOptions {
  channelName: string;
  clientId?: string | null;
  onMessageEvent?: (event: RealtimeEvent<MappedRealtimeMessage>) => void;
  onConversationEvent?: (event: RealtimeEvent<Record<string, unknown>>) => void;
  enabled?: boolean;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function normalizeEventType(raw: string): RealtimeEventType {
  const upper = String(raw || "INSERT").toUpperCase();
  if (upper === "UPDATE") return "UPDATE";
  if (upper === "DELETE") return "DELETE";
  return "INSERT";
}

function mapChatDashboardRow(raw: Record<string, unknown>): MappedRealtimeMessage {
  const senderRaw = String(raw.sender_type || "");
  const senderType: "bot" | "customer" | "agent" =
    senderRaw === "ai" || senderRaw === "bot"
      ? "bot"
      : senderRaw === "customer"
        ? "customer"
        : "agent";

  const statusEnvio = raw.status_envio;
  const mappedStatus =
    statusEnvio === "sent"
      ? "sent"
      : statusEnvio === "delivered"
        ? "delivered"
        : statusEnvio === "read"
          ? "read"
          : statusEnvio === "error"
            ? "failed"
            : statusEnvio
              ? String(statusEnvio)
              : undefined;

  return {
    id: String(raw.id),
    remote_jid: raw.remote_jid,
    conversation_id: raw.remote_jid,
    client_id: raw.client_id,
    sender_type: senderType,
    sender_id: raw.agent_id ? String(raw.agent_id) : undefined,
    content_type: typeof raw.media_type === "string" && raw.media_type ? raw.media_type : "text",
    content_text: typeof raw.content === "string" ? raw.content : "",
    media_url: typeof raw.media_url === "string" && raw.media_url ? raw.media_url : undefined,
    mimetype: typeof raw.mimetype === "string" && raw.mimetype ? raw.mimetype : undefined,
    file_name: typeof raw.file_name === "string" && raw.file_name ? raw.file_name : undefined,
    message_id: raw.message_id,
    status: mappedStatus,
    created_at: raw.created_at,
  };
}

/**
 * Assina eventos realtime multi-tenant via SSE autenticado (`/api/realtime/stream`).
 * Substitui `supabase.channel(...)` mantendo isolamento estrito por sessão HTTP.
 */
export function subscribeTenantStream(options: SubscribeTenantStreamOptions): () => void {
  const { topics, enabled = true, onEvent, onStatusChange } = options;
  const cleanTopics = Array.from(
    new Set((topics || []).map((t) => String(t || "").trim()).filter(Boolean)),
  );

  if (!enabled || cleanTopics.length === 0 || typeof window === "undefined" || typeof EventSource === "undefined") {
    onStatusChange?.(false);
    return () => {};
  }

  let closed = false;
  const url = `/api/realtime/stream?topics=${encodeURIComponent(cleanTopics.join(","))}`;
  const es = new EventSource(url);

  const handleReady = () => {
    if (!closed) onStatusChange?.(true);
  };

  es.onopen = handleReady;
  es.addEventListener("ready", handleReady);

  es.onerror = () => {
    if (!closed) onStatusChange?.(false);
  };

  es.onmessage = (msgEvent: MessageEvent<string>) => {
    if (closed || !msgEvent?.data) return;
    try {
      const parsed: unknown = JSON.parse(String(msgEvent.data));
      if (!isPlainRecord(parsed) || typeof parsed.topic !== "string") return;

      const ev: TenantStreamEvent = {
        topic: parsed.topic,
        eventType: typeof parsed.eventType === "string" ? parsed.eventType : "INSERT",
        record: isPlainRecord(parsed.record) ? parsed.record : undefined,
        ts: typeof parsed.ts === "string" ? parsed.ts : new Date().toISOString(),
      };
      onEvent(ev);
    } catch {
      // Frame malformado é ignorado sem derrubar o stream
    }
  };

  return () => {
    if (closed) return;
    closed = true;
    es.removeEventListener("ready", handleReady);
    es.close();
    onStatusChange?.(false);
  };
}

export function useRealtime({
  channelName,
  clientId,
  onMessageEvent,
  onConversationEvent,
  enabled = true,
}: UseRealtimeOptions): { isConnected: boolean } {
  const [isConnected, setIsConnected] = useState(false);

  const onMessageRef = useRef(onMessageEvent);
  const onConversationRef = useRef(onConversationEvent);
  useEffect(() => {
    onMessageRef.current = onMessageEvent;
    onConversationRef.current = onConversationEvent;
  });

  useEffect(() => {
    if (!enabled) {
      return;
    }

    const unsubscribe = subscribeTenantStream({
      topics: ["chats_dashboard", "sessions"],
      enabled: Boolean(enabled),
      onStatusChange: (connected) => {
        setIsConnected(connected);
      },
      onEvent: (ev) => {
        const raw = ev.record;
        if (!raw || !raw.id) return;
        if (clientId && typeof raw.client_id === "string" && raw.client_id !== clientId) return;

        const eventType = normalizeEventType(ev.eventType);

        if (ev.topic === "chats_dashboard") {
          const hasContent = typeof raw.content === "string" && raw.content.length > 0;
          const hasMediaUrl = typeof raw.media_url === "string" && raw.media_url.trim().length > 0;
          const hasStatusEnvio =
            typeof raw.status_envio === "string" && raw.status_envio.trim().length > 0;
          if (!hasContent && !hasMediaUrl && !hasStatusEnvio) return;

          const mappedMsg = mapChatDashboardRow(raw);
          onMessageRef.current?.({
            eventType,
            new: mappedMsg,
            old: {},
          });
          return;
        }

        if (ev.topic === "sessions") {
          const hasBotStatus =
            typeof raw.bot_status === "string" && raw.bot_status.trim().length > 0;
          const hasContact = isPlainRecord(raw.contact);
          if (!hasBotStatus && !hasContact) return;

          onConversationRef.current?.({
            eventType,
            new: raw,
            old: {},
          });
        }
      },
    });

    return () => {
      unsubscribe();
      setIsConnected(false);
    };
  }, [channelName, clientId, enabled]);

  return { isConnected: Boolean(enabled) && isConnected };
}
