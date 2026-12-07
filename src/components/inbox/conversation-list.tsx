"use client";

import { useState, useEffect, useCallback, useMemo, useRef } from "react";
import {
  matchesContactFilters,
  normalizeConversations,
  formatLastMessagePreview,
  isSameJid,
  sortConversationsByLastMessage,
} from "@/lib/inbox/conversations";
import { cn } from "@/lib/utils";
import type { Conversation, ConversationStatus, Tag } from "@/types";
import { Search, ChevronDown, X, RefreshCw, Trash2, MoreVertical, Bot, UserRound, MessageSquare, Clock } from "lucide-react";
import { InstagramIcon as Instagram } from "@/components/instagram/instagram-icon";
import {
  cleanInstagramHandleClient,
  extractInstagramPendingHandle,
  getInstagramWindowStatus,
  isInstagramConversationClient,
  isInstagramJid,
  isInstagramProviderClient,
  type ChannelFilterValue,
  type OmnichannelConversation,
} from "@/components/instagram/types";
import styles from "./inbox.module.css";
import { formatDistanceToNow } from "date-fns";
import { ptBR } from "date-fns/locale";
import { Input } from "@/components/ui/input";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Button } from "@/components/ui/button";
import { toast } from "sonner";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";

interface ConversationListProps {
  activeConversationId: string | null;
  onSelect: (conversation: OmnichannelConversation) => void;
  conversations: OmnichannelConversation[];
  onConversationsLoaded: (conversations: OmnichannelConversation[]) => void;
  onDeleteConversation?: (conversationId: string) => Promise<boolean | void> | void;
  resyncToken?: number;
  clientId: string | null;
  activeInstance?: string;
  activeAgentId?: string;
  activeChannel?: ChannelFilterValue;
  instances?: any[];
  initialFilter?: InboxFilter;
  realtimeConnected?: boolean;
  canUseSites?: boolean;
}

const STATUS_COLORS: Record<ConversationStatus, string> = {
  open: "bg-emerald-500", // Aberta (bot_paused)
  pending: "bg-amber-500", // Robô (bot_active)
  closed: "bg-muted-foreground", // Fechado
};

export interface KanbanColumnSimple {
  status_key: string;
  label: string;
  color: string;
}

export const DEFAULT_KANBAN_COLUMNS: KanbanColumnSimple[] = [
  { status_key: "novo",             label: "Lead Extraído",   color: "#3b82f6" },
  { status_key: "primeiro_contato", label: "Primeiro Contato", color: "#06b6d4" },
  { status_key: "interessado",      label: "Interessado",      color: "#a855f7" },
  { status_key: "follow-up",        label: "Follow-Up",        color: "#f59e0b" },
  { status_key: "agendado",         label: "Agendado",         color: "#f97316" },
  { status_key: "fechado",          label: "Venda Fechada",    color: "#22c55e" },
  { status_key: "sem_interesse",    label: "Sem Interesse",    color: "#ef4444" },
  { status_key: "descartado",       label: "Descartado",       color: "#737373" },
];

export interface KanbanLeadItem {
  id: number;
  remoteJid: string | null;
  telefone: string | null;
  nome_negocio: string | null;
  status: string | null;
  instagram?: string | null;
  ig_scoped_id?: string | null;
  photos?: any;
  created_at: string | null;
}

function extractLeadPhoto(photos: unknown): string | undefined {
  if (!photos) return undefined;
  if (Array.isArray(photos) && photos.length > 0 && typeof photos[0] === "string") {
    return photos[0];
  }
  if (typeof photos === "string") {
    if (photos.startsWith("http")) return photos;
    try {
      const parsed = JSON.parse(photos);
      if (Array.isArray(parsed) && parsed.length > 0 && typeof parsed[0] === "string") {
        return parsed[0];
      }
    } catch {}
  }
  return undefined;
}

function cleanDigits(val?: string | null): string {
  if (!val || isInstagramJid(val)) return "";
  return val.replace(/\D/g, "");
}

function getCanonicalPhoneKey(raw?: string | null): string {
  if (!raw || isInstagramJid(raw)) return "";
  let digits = raw.replace(/@.*$/, "").replace(/\D/g, "");
  if (!digits) return "";
  if (!digits.startsWith("55") && (digits.length === 10 || digits.length === 11)) {
    digits = "55" + digits;
  }
  if (/^55[1-9]\d9[6-9]\d{7}$/.test(digits)) {
    digits = digits.slice(0, 4) + digits.slice(5);
  }
  return digits;
}

interface RawSessionMetaRow {
  id?: string | null;
  remote_jid?: string | null;
  channel?: string | null;
  instance_name?: string | null;
  ig_window_expires_at?: string | null;
  last_customer_message_at?: string | null;
  instagram_username?: string | null;
  contact?: { remote_jid?: string | null } | null;
  variables?: Record<string, unknown> | null;
}

function extractSessionMetaMap(sessionsData: RawSessionMetaRow[]): Map<
  string,
  {
    channel?: "whatsapp" | "instagram";
    ig_window_expires_at?: string | null;
    last_customer_message_at?: string | null;
    instagram_username?: string | null;
  }
> {
  const map = new Map<
    string,
    {
      channel?: "whatsapp" | "instagram";
      ig_window_expires_at?: string | null;
      last_customer_message_at?: string | null;
      instagram_username?: string | null;
    }
  >();
  for (const row of sessionsData || []) {
    const jid = row?.contact?.remote_jid || row?.remote_jid || row?.id;
    if (!jid) continue;
    const vars = row?.variables && typeof row.variables === "object" ? row.variables : {};
    const isIg =
      row?.channel === "instagram" ||
      isInstagramJid(jid) ||
      String(row?.instance_name || "").toLowerCase().startsWith("ig_");
    const meta = {
      channel: (isIg ? "instagram" : "whatsapp") as "whatsapp" | "instagram",
      ig_window_expires_at:
        row?.ig_window_expires_at ??
        (typeof vars.ig_window_expires_at === "string" ? vars.ig_window_expires_at : null),
      last_customer_message_at:
        row?.last_customer_message_at ??
        (typeof vars.last_customer_message_at === "string" ? vars.last_customer_message_at : null),
      instagram_username:
        row?.instagram_username ??
        (typeof vars.instagram_username === "string" ? vars.instagram_username : null) ??
        extractInstagramPendingHandle(jid),
    };
    map.set(String(jid), meta);
    map.set(String(jid).toLowerCase(), meta);
  }
  return map;
}

type InboxFilter = ConversationStatus | "all" | "unread" | "x1_queue";

function isX1PausedManual(conv: Conversation): boolean {
  if (conv.is_synthetic) return false;
  return conv.bot_status === "paused_manual";
}

function getWaitingMinutes(conv: Conversation, nowMs: number): number | null {
  const refIso = conv.last_message_at || conv.updated_at || conv.created_at;
  if (!refIso) return null;
  const ts = Date.parse(refIso);
  if (!Number.isFinite(ts)) return null;
  return Math.max(0, Math.floor((nowMs - ts) / 60_000));
}

function formatSlaLabel(minutes: number): string {
  if (minutes < 1) return "Aguardando há <1 min";
  if (minutes < 60) return `Aguardando há ${minutes} min`;
  const hours = Math.floor(minutes / 60);
  const rem = minutes % 60;
  return rem > 0 ? `Aguardando há ${hours}h ${rem}m` : `Aguardando há ${hours}h`;
}

export function ConversationList({
  activeConversationId,
  onSelect,
  conversations,
  onConversationsLoaded,
  onDeleteConversation,
  resyncToken = 0,
  clientId,
  activeInstance = "__all__",
  activeAgentId = "__all__",
  activeChannel = "all",
  instances = [],
  initialFilter = "all",
  realtimeConnected = false,
  canUseSites = false,
}: ConversationListProps) {
  
  const FILTER_OPTIONS: { label: string; value: InboxFilter }[] = useMemo(() => [
    { label: "Todos", value: "all" },
    { label: canUseSites ? "Fila X1 (IA Pausada)" : "Manual (IA Pausada)", value: "x1_queue" },
    { label: "Não lidos", value: "unread" },
    { label: "Humano (Pausados)", value: "open" },
    { label: "Robô (Ativos)", value: "pending" },
    { label: "Fechados", value: "closed" },
  ], [canUseSites]);

  const [search, setSearch] = useState("");
  const [filter, setFilter] = useState<InboxFilter>(initialFilter);
  const [slaNowMs, setSlaNowMs] = useState<number>(() => Date.now());
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [retryToken, setRetryToken] = useState(0);
  const [deletingConversation, setDeletingConversation] = useState<Conversation | null>(null);
  const [isDeleting, setIsDeleting] = useState(false);

  useEffect(() => {
    const timer = setInterval(() => {
      if (!document.hidden) setSlaNowMs(Date.now());
    }, 60_000);
    return () => clearInterval(timer);
  }, []);

  const x1QueueCount = useMemo(
    () => conversations.filter((c) => isX1PausedManual(c)).length,
    [conversations]
  );

  const handleConfirmDelete = useCallback(async () => {
    if (!deletingConversation || !onDeleteConversation) return;
    const targetId = deletingConversation.id;
    const targetIsIg = isInstagramJid(targetId);
    const targetPhone = targetIsIg ? "" : deletingConversation.contact?.phone?.replace(/\D/g, "");
    const snapshot = conversations;

    // Otimista: remove da lista imediatamente
    onConversationsLoadedRef.current(
      snapshot.filter(
        (c) =>
          !isSameJid(c.id, targetId) &&
          c.id !== targetId &&
          c.session_id !== targetId &&
          c.contact_id !== targetId &&
          (targetIsIg || !targetPhone || isInstagramJid(c.id) || !c.contact?.phone || !c.contact.phone.replace(/\D/g, "").includes(targetPhone))
      )
    );

    setDeletingConversation(null);
    setIsDeleting(true);
    try {
      const result = await onDeleteConversation(targetId);
      if (result === false) {
        onConversationsLoadedRef.current(snapshot);
        toast.error("Não foi possível apagar a conversa.");
      }
    } catch (err: unknown) {
      console.error("Erro ao apagar conversa:", err);
      onConversationsLoadedRef.current(snapshot);
      const handled = typeof err === "object" && err !== null && (err as { handled?: boolean }).handled;
      if (!handled) {
        const message = err instanceof Error ? err.message : "erro desconhecido";
        toast.error("Falha ao apagar conversa: " + message);
      }
    } finally {
      setIsDeleting(false);
    }
  }, [deletingConversation, onDeleteConversation, conversations]);
  
  // As tags são computadas dinamicamente a partir dos contatos carregados
  const tags = useMemo(() => {
    const uniqueTagNames = new Set<string>();
    for (const c of conversations) {
      if (c.contact?.tags) {
        for (const t of c.contact.tags) {
          uniqueTagNames.add(t.name);
        }
      }
    }
    return Array.from(uniqueTagNames).map((tName) => ({
      id: tName,
      name: tName,
      color: "#3b82f6",
      user_id: clientId || "",
      created_at: new Date().toISOString()
    }));
  }, [conversations, clientId]);

  const [selectedTagIds, setSelectedTagIds] = useState<string[]>([]);
  const [selectedCompany, setSelectedCompany] = useState<string | null>(null);
  const [kanbanCols, setKanbanCols] = useState<KanbanColumnSimple[]>(DEFAULT_KANBAN_COLUMNS);
  const [kanbanLeads, setKanbanLeads] = useState<KanbanLeadItem[]>([]);
  const [selectedKanbanColumn, setSelectedKanbanColumn] = useState<string | null>(null);

  const onConversationsLoadedRef = useRef(onConversationsLoaded);
  useEffect(() => {
    onConversationsLoadedRef.current = onConversationsLoaded;
  });

  const conversationsRef = useRef(conversations);
  useEffect(() => {
    conversationsRef.current = conversations;
  }, [conversations]);

  const instancesRef = useRef(instances);
  useEffect(() => {
    instancesRef.current = instances;
  }, [instances]);

  const hydratedForLoadKeyRef = useRef<string | null>(null);

  // Hidrata fotos de perfil via /api/contacts/avatars (Trap #12: somente JIDs WhatsApp!).
  // Usa ref (ou fallbackList recém-carregada) para evitar closure obsoleto [] após carga inicial.
  const hydrateAvatars = useCallback(async (jids: string[], instance?: string, fallbackList?: OmnichannelConversation[]) => {
    const waJids = jids.filter((j) => Boolean(j) && !isInstagramJid(j));
    if (waJids.length === 0) return;
    try {
      const res = await fetch("/api/contacts/avatars", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jids: waJids.slice(0, 100), instance }),
      });
      if (!res.ok) return;
      const data = await res.json();
      if (!data?.avatars) return;
      const avatars: Record<string, string> = data.avatars;
      const updates = Object.entries(avatars).filter(([, url]) => !!url);
      if (updates.length === 0) return;

      const baseConversations = conversationsRef.current.length > 0
        ? conversationsRef.current
        : (fallbackList ?? []);
      if (baseConversations.length === 0) return;

      const avatarMap = new Map<string, string>();
      for (const [key, url] of updates) {
        if (isInstagramJid(key)) continue;
        avatarMap.set(key, url);
        const digits = key.replace(/\D/g, "");
        if (digits) avatarMap.set(digits, url);
      }

      onConversationsLoadedRef.current(
        baseConversations.map((c) => {
          if (isInstagramConversationClient(c)) return c;
          const url = avatarMap.get(c.id) || avatarMap.get(c.id.replace(/\D/g, "")) || (c.contact?.remote_jid ? avatarMap.get(c.contact.remote_jid) : null);
          if (!url) return c;
          return {
            ...c,
            contact: c.contact
              ? { ...c.contact, avatar_url: url }
              : ({
                  id: c.id,
                  remote_jid: c.id,
                  phone: c.id.replace(/@.*$/, "").replace(/\D/g, ""),
                  avatar_url: url,
                  user_id: clientId || "",
                  created_at: new Date().toISOString(),
                  updated_at: new Date().toISOString(),
                } as any),
          };
        })
      );
    } catch {}
  }, [clientId]);

  const lastPollSinceRef = useRef<string>(new Date(Date.now() - 2_000).toISOString());

  useEffect(() => {
    if (!clientId) return;
    let cancelled = false;
    const loadKey = `${clientId}:${resyncToken}`;
    hydratedForLoadKeyRef.current = null;
    lastPollSinceRef.current = new Date(Date.now() - 2_000).toISOString();

    (async () => {
      setLoading(true);
      setLoadError(null);
      try {
        const res = await fetch("/api/inbox/conversations?mode=full", { cache: "no-store" });
        const payload = await res.json().catch(() => null);
        if (cancelled) return;
        if (!res.ok || !payload?.ok) {
          const message = payload?.error || "Não foi possível carregar as conversas.";
          console.error("Falha ao buscar sessões do chat:", message);
          setLoadError(message);
          setLoading(false);
          return;
        }

        const sessionsData = Array.isArray(payload.sessions) ? payload.sessions : [];
        const msgsData = Array.isArray(payload.messages) ? payload.messages : [];
        const colsData = Array.isArray(payload.columns) ? payload.columns : [];
        const leadsData = Array.isArray(payload.leads) ? payload.leads : [];
        const MAX_KANBAN_LEADS = 500;

        if (colsData.length > 0) {
          setKanbanCols(
            colsData.map((c: any) => ({
              status_key: c.status_key,
              label: c.label,
              color: c.color || "#3b82f6",
            }))
          );
        }
        setKanbanLeads((leadsData as KanbanLeadItem[]).slice(0, MAX_KANBAN_LEADS));

        const latestMap = new Map<string, { content: string; created_at: string }>();
        for (const msg of msgsData) {
          if (!msg.remote_jid) continue;
          const isIgMsg = isInstagramJid(msg.remote_jid);
          const cleanPhone = isIgMsg ? "" : msg.remote_jid.replace(/\D/g, "");
          const previewText = formatLastMessagePreview(
            msg.content,
            msg.media_type || (msg.media_url ? "image" : undefined)
          );
          const val = { content: previewText, created_at: msg.created_at };
          if (!latestMap.has(msg.remote_jid)) latestMap.set(msg.remote_jid, val);
          if (isIgMsg) {
            const lower = String(msg.remote_jid).toLowerCase();
            if (!latestMap.has(lower)) latestMap.set(lower, val);
          } else if (cleanPhone && !latestMap.has(cleanPhone)) {
            latestMap.set(cleanPhone, val);
          }
        }

        const sessionMetaMap = extractSessionMetaMap(sessionsData);
        const normalized: OmnichannelConversation[] = normalizeConversations(sessionsData).map((c) => {
          const meta = sessionMetaMap.get(c.id) || sessionMetaMap.get(c.id.toLowerCase());
          const isIg = isInstagramJid(c.id) || meta?.channel === "instagram";
          const jidDigits = isIg ? "" : c.id.replace(/\D/g, "");
          const contactPhoneDigits = isIg ? "" : c.contact?.phone?.replace(/\D/g, "");
          const contactJidDigits = isIg ? "" : c.contact?.remote_jid?.replace(/\D/g, "");
          const lastMsgObj = isIg
            ? (latestMap.get(c.id) || latestMap.get(c.id.toLowerCase()))
            : ((jidDigits ? latestMap.get(jidDigits) : undefined) ||
              latestMap.get(c.id) ||
              (contactPhoneDigits ? latestMap.get(contactPhoneDigits) : undefined) ||
              (contactJidDigits ? latestMap.get(contactJidDigits) : undefined));

          const text = lastMsgObj?.content || formatLastMessagePreview(c.last_message_text) || "";
          return {
            ...c,
            ...(meta || {}),
            last_message_text: text,
            last_message_at: lastMsgObj?.created_at || c.last_message_at,
          };
        });

        onConversationsLoadedRef.current(normalized);
        setLoadError(null);
        setLoading(false);

        const availableWaInstances = instancesRef.current.filter((i) => !isInstagramProviderClient(i?.provider));
        const jidsSemFoto = normalized
          .filter((c) => !c.contact?.avatar_url && !isInstagramConversationClient(c))
          .map((c) => c.id)
          .filter(Boolean) as string[];
        if (jidsSemFoto.length > 0 && availableWaInstances.length > 0) {
          hydratedForLoadKeyRef.current = loadKey;
          const instanceName = availableWaInstances[0]?.instance_name;
          hydrateAvatars(jidsSemFoto, instanceName, normalized).catch(() => {});
        }
      } catch (err) {
        if (!cancelled) {
          console.error("Falha ao buscar sessões do chat:", err);
          setLoadError(err instanceof Error && err.message ? err.message : "Erro de conexão ao carregar conversas.");
          setLoading(false);
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [resyncToken, retryToken, clientId, hydrateAvatars]);

  // Caso instances carregue após o mount inicial das conversas, hidrata os avatares WA uma vez.
  useEffect(() => {
    const waInstances = instances.filter((i) => !isInstagramProviderClient(i?.provider));
    if (loading || !clientId || waInstances.length === 0 || conversations.length === 0) return;
    const loadKey = `${clientId}:${resyncToken}`;
    if (hydratedForLoadKeyRef.current === loadKey) return;
    const jidsSemFoto = conversations
      .filter((c) => !c.contact?.avatar_url && !isInstagramConversationClient(c))
      .map((c) => c.id)
      .filter(Boolean) as string[];
    hydratedForLoadKeyRef.current = loadKey;
    if (jidsSemFoto.length > 0) {
      hydrateAvatars(jidsSemFoto, waInstances[0]?.instance_name).catch(() => {});
    }
  }, [loading, clientId, resyncToken, instances, conversations, hydrateAvatars]);

  // Polling em background silencioso com ?since= (20s quando SSE ativo, 5s em fallback)
  useEffect(() => {
    if (!clientId) return;

    // Assinatura do último ciclo — se nada mudou, NÃO dispara setState
    // (evita re-render da lista inteira a cada ciclo = "pisca").
    let lastSig: string | null = null;
    const sigOf = (list: any[]) =>
      list
        .map((c) => `${c.id}|${c.last_message_at}|${c.last_message_text}|${c.unread_count}|${c.status}|${c.bot_status}|${c.contact?.avatar_url || ""}`)
        .join(";");

    const pollIntervalMs = realtimeConnected ? 20_000 : 5_000;
    const interval = setInterval(async () => {
      if (document.hidden) return;

      const sinceParam = encodeURIComponent(lastPollSinceRef.current);
      const nextSince = new Date(Date.now() - 2_000).toISOString();
      const res = await fetch(`/api/inbox/conversations?mode=poll&since=${sinceParam}`, { cache: "no-store" }).catch(() => null);
      const payload = res ? await res.json().catch(() => null) : null;
      if (!res?.ok || !payload?.ok || !Array.isArray(payload.sessions)) return;
      lastPollSinceRef.current = nextSince;

      const latestMap = new Map<string, { content: string; created_at: string }>();
      if (Array.isArray(payload.messages)) {
        for (const msg of payload.messages) {
          if (!msg.remote_jid) continue;
          const isIgMsg = isInstagramJid(msg.remote_jid);
          const cleanPhone = isIgMsg ? "" : msg.remote_jid.replace(/\D/g, "");
          const previewText = formatLastMessagePreview(
            msg.content,
            msg.media_type || (msg.media_url ? "image" : undefined)
          );
          const val = { content: previewText, created_at: msg.created_at };
          if (!latestMap.has(msg.remote_jid)) latestMap.set(msg.remote_jid, val);
          if (isIgMsg) {
            const lower = String(msg.remote_jid).toLowerCase();
            if (!latestMap.has(lower)) latestMap.set(lower, val);
          } else if (cleanPhone && !latestMap.has(cleanPhone)) {
            latestMap.set(cleanPhone, val);
          }
        }
      }

      const prevById = new Map<string, OmnichannelConversation>();
      for (const prev of conversationsRef.current) {
        prevById.set(prev.id, prev);
        prevById.set(prev.id.toLowerCase(), prev);
      }

      const sessionMetaMap = extractSessionMetaMap(payload.sessions);
      const normalized: OmnichannelConversation[] = normalizeConversations(payload.sessions).map((c) => {
        const meta = sessionMetaMap.get(c.id) || sessionMetaMap.get(c.id.toLowerCase());
        const isIg = isInstagramJid(c.id) || meta?.channel === "instagram";
        const jidDigits = isIg ? "" : c.id.replace(/\D/g, "");
        const contactPhoneDigits = isIg ? "" : c.contact?.phone?.replace(/\D/g, "");
        const contactJidDigits = isIg ? "" : c.contact?.remote_jid?.replace(/\D/g, "");
        const lastMsgObj = isIg
          ? (latestMap.get(c.id) || latestMap.get(c.id.toLowerCase()))
          : ((jidDigits ? latestMap.get(jidDigits) : undefined) ||
            latestMap.get(c.id) ||
            (contactPhoneDigits ? latestMap.get(contactPhoneDigits) : undefined) ||
            (contactJidDigits ? latestMap.get(contactJidDigits) : undefined));

        const prevConv = prevById.get(c.id) || prevById.get(c.id.toLowerCase());
        const text =
          lastMsgObj?.content ||
          formatLastMessagePreview(c.last_message_text) ||
          prevConv?.last_message_text ||
          "";
        return {
          ...c,
          ...(meta || {}),
          last_message_text: text,
          last_message_at: lastMsgObj?.created_at || c.last_message_at,
        };
      });

      const sig = sigOf(normalized);
      if (sig === lastSig) return;
      lastSig = sig;

      onConversationsLoadedRef.current(normalized);
    }, pollIntervalMs);

    return () => clearInterval(interval);
  }, [clientId, realtimeConnected]);

  // Empresas extraídas derivam das conversas carregadas
  const companies = useMemo(() => {
    const set = new Set<string>();
    for (const c of conversations) {
      const co = c.contact?.company?.trim();
      if (co) set.add(co);
    }
    return Array.from(set).sort((a, b) => a.localeCompare(b));
  }, [conversations]);

  const tagsById = useMemo(() => {
    const m = new Map<string, Tag>();
    for (const t of tags) m.set(t.id, t);
    return m;
  }, [tags]);

  // Constrói mapas rápidos de busca para correlacionar leads e conversas (Trap #11: nunca cruzar ig:* via leadByLast8!)
  const { leadByPhoneKey, leadByJid, leadByIgHandle, leadByLast8, leadByName, kanbanCounts, leadsByColumn } = useMemo(() => {
    const byPhone = new Map<string, KanbanLeadItem>();
    const byJid = new Map<string, KanbanLeadItem>();
    const byIgHandle = new Map<string, KanbanLeadItem>();
    const byLast8 = new Map<string, KanbanLeadItem>();
    const byName = new Map<string, KanbanLeadItem>();
    const counts: Record<string, number> = {};
    const byCol = new Map<string, KanbanLeadItem[]>();

    for (const lead of kanbanLeads) {
      const statusKey = lead.status || "novo";
      counts[statusKey] = (counts[statusKey] || 0) + 1;

      const list = byCol.get(statusKey) || [];
      list.push(lead);
      byCol.set(statusKey, list);

      if (lead.remoteJid) {
        byJid.set(lead.remoteJid, lead);
        byJid.set(lead.remoteJid.toLowerCase(), lead);
        if (!isInstagramJid(lead.remoteJid)) {
          const k = getCanonicalPhoneKey(lead.remoteJid);
          if (k) byPhone.set(k, lead);
          const d = cleanDigits(lead.remoteJid);
          if (d) {
            byPhone.set(d, lead);
            if (d.length >= 8) byLast8.set(d.slice(-8), lead);
          }
        }
      }
      if (lead.ig_scoped_id) {
        const igJid = `ig:${String(lead.ig_scoped_id).replace(/^ig:/i, "").trim()}`;
        byJid.set(igJid, lead);
        byJid.set(igJid.toLowerCase(), lead);
      }
      if (lead.instagram) {
        const handle = cleanInstagramHandleClient(lead.instagram);
        if (handle) {
          byIgHandle.set(handle, lead);
          byJid.set(`ig-pending:${handle}`, lead);
        }
      }
      if (lead.telefone && !isInstagramJid(lead.telefone)) {
        const k = getCanonicalPhoneKey(lead.telefone);
        if (k) byPhone.set(k, lead);
        const d = cleanDigits(lead.telefone);
        if (d) {
          byPhone.set(d, lead);
          if (d.length >= 8) byLast8.set(d.slice(-8), lead);
        }
      }
      if (lead.nome_negocio) {
        byName.set(lead.nome_negocio.toLowerCase().trim(), lead);
      }
    }

    return {
      leadByPhoneKey: byPhone,
      leadByJid: byJid,
      leadByIgHandle: byIgHandle,
      leadByLast8: byLast8,
      leadByName: byName,
      kanbanCounts: counts,
      leadsByColumn: byCol,
    };
  }, [kanbanLeads]);

  const getLeadForConv = useCallback((c: OmnichannelConversation): KanbanLeadItem | undefined => {
    if (c.id && (leadByJid.has(c.id) || leadByJid.has(c.id.toLowerCase()))) {
      return leadByJid.get(c.id) || leadByJid.get(c.id.toLowerCase());
    }
    if (c.contact?.remote_jid && (leadByJid.has(c.contact.remote_jid) || leadByJid.has(c.contact.remote_jid.toLowerCase()))) {
      return leadByJid.get(c.contact.remote_jid) || leadByJid.get(c.contact.remote_jid.toLowerCase());
    }

    // Trap #11: para conversas Instagram (`ig:*` / `ig-pending:*`), JAMAIS cruzar por dígitos/last8!
    if (isInstagramConversationClient(c) || isInstagramJid(c.id)) {
      const handle = cleanInstagramHandleClient(
        c.instagram_username || extractInstagramPendingHandle(c.id),
      );
      if (handle && leadByIgHandle.has(handle)) {
        return leadByIgHandle.get(handle);
      }
      const igName = c.contact?.name || c.contact?.company;
      if (igName && leadByName.has(igName.toLowerCase().trim())) {
        return leadByName.get(igName.toLowerCase().trim());
      }
      return undefined;
    }

    const phoneKey = getCanonicalPhoneKey(c.contact?.phone || c.id);
    if (phoneKey && leadByPhoneKey.has(phoneKey)) return leadByPhoneKey.get(phoneKey);

    const digits = cleanDigits(c.contact?.phone || c.id);
    if (digits && leadByPhoneKey.has(digits)) return leadByPhoneKey.get(digits);

    if (digits && digits.length >= 8 && leadByLast8.has(digits.slice(-8))) {
      return leadByLast8.get(digits.slice(-8));
    }

    const name = c.contact?.name || c.contact?.company;
    if (name && leadByName.has(name.toLowerCase().trim())) {
      return leadByName.get(name.toLowerCase().trim());
    }

    return undefined;
  }, [leadByJid, leadByIgHandle, leadByPhoneKey, leadByLast8, leadByName]);

  const filtered = useMemo(() => {
    // 1. Identifica quais conversas existentes pertencem a qual coluna do Kanban
    const matchedLeadIds = new Set<number>();
    const enrichedConversations: Conversation[] = [];

    for (const conv of conversations) {
      const lead = getLeadForConv(conv);
      if (lead) {
        matchedLeadIds.add(lead.id);
        const leadPhoto = extractLeadPhoto(lead.photos);
        enrichedConversations.push({
          ...conv,
          kanban_status: lead.status || undefined,
          contact: conv.contact
            ? {
                ...conv.contact,
                avatar_url: conv.contact.avatar_url || leadPhoto,
              }
            : conv.contact,
        });
      } else {
        enrichedConversations.push(conv);
      }
    }

    // 2. Filtra conversas existentes pelo filtro de coluna do Kanban (se ativo)
    let convList = enrichedConversations;
    if (selectedKanbanColumn) {
      convList = convList.filter((c) => c.kanban_status === selectedKanbanColumn);
    }

    // 3. Monta lista de leads que AINDA NÃO têm conversa iniciada (com limite de renderização)
    let targetLeads = kanbanLeads.filter((l) => !matchedLeadIds.has(l.id));
    if (selectedKanbanColumn) {
      targetLeads = targetLeads.filter((l) => (l.status || "novo") === selectedKanbanColumn);
    }
    const MAX_SYNTHETIC_LEADS = 200;
    if (!search.trim() && targetLeads.length > MAX_SYNTHETIC_LEADS) {
      targetLeads = targetLeads.slice(0, MAX_SYNTHETIC_LEADS);
    }

    const syntheticConversations: OmnichannelConversation[] = targetLeads.map((lead) => {
      const igHandle = cleanInstagramHandleClient(lead.instagram);
      const isIgLead = Boolean(lead.remoteJid && isInstagramJid(lead.remoteJid));
      const rawPhone = isIgLead ? "" : (lead.telefone || lead.remoteJid || "");
      const phoneClean = cleanDigits(rawPhone);
      const jid = isIgLead && lead.remoteJid
        ? lead.remoteJid
        : lead.remoteJid && lead.remoteJid.includes("@")
          ? lead.remoteJid
          : phoneClean
            ? `${phoneClean}@s.whatsapp.net`
            : igHandle
              ? `ig-pending:${igHandle}`
              : `lead-${lead.id}`;
      const displayPhone = isIgLead ? "" : (lead.telefone || phoneClean);
      const avatar = extractLeadPhoto(lead.photos);
      const createdAt = lead.created_at || new Date().toISOString();

      return {
        id: jid,
        user_id: clientId || "",
        contact_id: "",
        status: "open",
        unread_count: 0,
        created_at: createdAt,
        updated_at: createdAt,
        last_message_text: "Sem mensagens ainda",
        last_message_at: createdAt,
        bot_status: "bot_active",
        is_synthetic: true,
        kanban_status: lead.status || undefined,
        channel: isInstagramJid(jid) ? "instagram" : "whatsapp",
        instagram_username: igHandle || undefined,
        contact: {
          id: `lead-${lead.id}`,
          user_id: clientId || "",
          account_id: clientId || "",
          phone: displayPhone,
          name: lead.nome_negocio || (igHandle ? `@${igHandle}` : displayPhone) || "Lead sem nome",
          company: lead.nome_negocio || "",
          remote_jid: jid,
          avatar_url: avatar,
          created_at: createdAt,
          updated_at: createdAt,
          tags: [],
        },
      };
    });

    // 4. Ordenação:
    // 1º: Conversas ativas com mensagens (ordenadas pela data da última mensagem DESC)
    const sortedConversations = sortConversationsByLastMessage(convList) as OmnichannelConversation[];

    // 2º: Leads da coluna que ainda não têm conversa (ordenados pelos mais recentes)
    const sortedSynthetics = syntheticConversations.sort((a, b) => {
      const timeA = new Date(a.created_at || 0).getTime();
      const timeB = new Date(b.created_at || 0).getTime();
      return timeB - timeA;
    });

    let result: OmnichannelConversation[] = [...sortedConversations, ...sortedSynthetics];

    // Filtro por canal (Todos | WhatsApp | Instagram)
    if (activeChannel === "whatsapp") {
      result = result.filter((c) => !isInstagramConversationClient(c));
    } else if (activeChannel === "instagram") {
      result = result.filter((c) => isInstagramConversationClient(c));
    }

    // Filtro por Instância do WhatsApp ativa
    if (activeInstance && activeInstance !== "__all__") {
      const targetInst = instances.find((i) => i.instance_name === activeInstance);
      const rawPhone = targetInst?.phone_number || targetInst?.owner_phone;
      const cleanPhone = rawPhone ? String(rawPhone).replace(/\D/g, "") : "";

      result = result.filter((c: any) => {
        if (c.is_synthetic) return true;
        if (c.last_instance === activeInstance || c.instance_name === activeInstance) return true;
        if (cleanPhone && (c.last_instance === `phone:${cleanPhone}` || c.instance_name === `phone:${cleanPhone}`)) return true;
        if (cleanPhone && c.contact?.phone && String(c.contact.phone).replace(/\D/g, "").includes(cleanPhone)) return true;
        return false;
      });
    }

    // Filtro por Agente de IA atribuído
    if (activeAgentId && activeAgentId !== "__all__") {
      result = result.filter((c: any) => {
        if (c.is_synthetic) return true;
        if (String(c.assigned_agent_id) === String(activeAgentId)) return true;
        if (String(c.agent_id) === String(activeAgentId)) return true;

        // Se a instância vinculada à sessão pertence a este agente de IA
        const instObj = instances.find((i) => i.instance_name === c.last_instance || i.instance_name === c.instance_name);
        if (instObj && String(instObj.agent_id) === String(activeAgentId)) return true;

        return false;
      });
    }

    if (filter === "x1_queue") {
      result = result
        .filter((c) => isX1PausedManual(c))
        .sort((a, b) => {
          const timeA = new Date(a.last_message_at || a.updated_at || a.created_at || 0).getTime();
          const timeB = new Date(b.last_message_at || b.updated_at || b.created_at || 0).getTime();
          return timeA - timeB;
        });
    } else if (filter === "unread") {
      result = result.filter((c) => c.unread_count > 0);
    } else if (filter !== "all") {
      result = result.filter((c) => c.status === filter && !c.is_synthetic);
    }

    // Filtros baseados em tags e empresas
    if (selectedTagIds.length > 0 || selectedCompany !== null) {
      result = result.filter((c) =>
        matchesContactFilters(c, {
          tagIds: selectedTagIds,
          company: selectedCompany,
        })
      );
    }

    if (search.trim()) {
      const q = search.toLowerCase();
      result = result.filter((c) => {
        const name = c.contact?.name?.toLowerCase() ?? "";
        const phone = c.contact?.phone?.toLowerCase() ?? "";
        const company = c.contact?.company?.toLowerCase() ?? "";
        const lastMsg = c.last_message_text?.toLowerCase() ?? "";
        return name.includes(q) || phone.includes(q) || company.includes(q) || lastMsg.includes(q);
      });
    }

    return result;
  }, [conversations, selectedKanbanColumn, kanbanLeads, getLeadForConv, leadsByColumn, filter, search, selectedTagIds, selectedCompany, activeInstance, activeAgentId, activeChannel, instances, clientId]);

  const showChannelBadges = useMemo(
    () =>
      instances.some((i) => isInstagramProviderClient(i?.provider)) ||
      conversations.some((c) => isInstagramConversationClient(c)),
    [instances, conversations],
  );

  const toggleTag = useCallback((id: string) => {
    setSelectedTagIds((prev) =>
      prev.includes(id) ? prev.filter((t) => t !== id) : [...prev, id]
    );
  }, []);

  const clearContactFilters = useCallback(() => {
    setSelectedTagIds([]);
    setSelectedCompany(null);
    setSelectedKanbanColumn(null);
  }, []);

  const selectedColumnObj = kanbanCols.find((c) => c.status_key === selectedKanbanColumn);
  const hasContactFilters = selectedTagIds.length > 0 || selectedCompany !== null || selectedKanbanColumn !== null;

  const handleSearchChange = useCallback(
    (e: React.ChangeEvent<HTMLInputElement>) => {
      setSearch(e.target.value);
    },
    []
  );

  const handleSelect = useCallback(
    (conv: Conversation) => {
      onSelect(conv);
    },
    [onSelect]
  );

  // Sync bulk de fotos de perfil via /api/contacts/sync-avatars e /api/contacts/avatars (Trap #12: apenas WhatsApp!)
  const [syncingAvatars, setSyncingAvatars] = useState(false);
  const handleSyncAvatars = useCallback(async () => {
    if (syncingAvatars) return;
    setSyncingAvatars(true);
    toast.info("Sincronizando fotos de perfil com o WhatsApp...");
    try {
      // Coleta apenas instâncias WhatsApp (nunca Instagram)
      const waInstances = instances.filter((i) => !isInstagramProviderClient(i?.provider));
      const instanceNames = Array.from(
        new Set(
          conversations
            .filter((c) => !isInstagramConversationClient(c))
            .map((c) => c.instance_name)
            .concat(waInstances.map((i) => i.instance_name))
            .filter(Boolean) as string[]
        )
      );

      const targetInstance = instanceNames[0] || undefined;

      // 1. Dispara bulk sync do provedor WhatsApp
      const resBulk = await fetch("/api/contacts/sync-avatars", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ instance: targetInstance }),
      });
      const dataBulk = await resBulk.json().catch(() => ({}));
      if (!resBulk.ok || !dataBulk.success || dataBulk.partial || dataBulk.failed > 0 || dataBulk.cancelled) throw new Error(dataBulk.error || "Falha ao sincronizar fotos da conexão.");

      // 2. Força re-hidratação apenas das conversas WhatsApp visíveis (com force: true)
      const allWaJids = conversations
        .filter((c) => !isInstagramConversationClient(c) && !isInstagramJid(c.id))
        .map((c) => c.id)
        .filter(Boolean) as string[];
      if (allWaJids.length > 0) {
        const resAvatars = await fetch("/api/contacts/avatars", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ jids: allWaJids.slice(0, 150), instance: targetInstance, force: true }),
        });
        const dataAvatars = await resAvatars.json().catch(() => null);
        if (!resAvatars.ok || !dataAvatars?.success || dataAvatars.partial || dataAvatars.failed > 0 || dataAvatars.cancelled) {
          throw new Error(dataAvatars?.error || "Algumas fotos não puderam ser atualizadas. As fotos anteriores foram preservadas.");
        }
        if (dataAvatars.avatars) {
          const updates = Object.entries(dataAvatars.avatars).filter(([, url]) => !!url);
          const avatarMap = new Map<string, string>();
          for (const [key, url] of updates) {
            if (isInstagramJid(key)) continue;
            avatarMap.set(key, url as string);
            const digits = key.replace(/\D/g, "");
            if (digits) avatarMap.set(digits, url as string);
          }
          onConversationsLoadedRef.current(
            conversations.map((c) => {
              if (isInstagramConversationClient(c)) return c;
              const url = avatarMap.get(c.id) || avatarMap.get(c.id.replace(/\D/g, "")) || (c.contact?.remote_jid ? avatarMap.get(c.contact.remote_jid) : null);
              if (!url) return c;
              return {
                ...c,
                contact: c.contact
                  ? { ...c.contact, avatar_url: url }
                  : ({
                      id: c.id,
                      remote_jid: c.id,
                      phone: c.id.replace(/@.*$/, "").replace(/\D/g, ""),
                      avatar_url: url,
                      user_id: clientId || "",
                      created_at: new Date().toISOString(),
                      updated_at: new Date().toISOString(),
                    } as any),
              };
            })
          );
        }
      }

      const totalUpdated = dataBulk?.updated || 0;
      toast.success(totalUpdated > 0 ? `Sincronização concluída: ${totalUpdated} fotos atualizadas!` : "Fotos de perfil atualizadas com sucesso!");
    } catch (err: any) {
      toast.error(`Falha ao sincronizar fotos: ${err?.message || "Erro de conexão"}`);
    } finally {
      setSyncingAvatars(false);
    }
  }, [syncingAvatars, instances, conversations, clientId]);

  const activeFilter = FILTER_OPTIONS.find((o) => o.value === filter);

  return (
    <div className={cn(styles.list, "flex h-full flex-col border-r border-border bg-card shrink-0")}>
      <div className={styles.listHeader}>
        <div className="flex items-center justify-between gap-3">
          <h2 className="text-base font-semibold text-foreground">Conversas</h2>
          <span className="rounded-md bg-muted px-2 py-0.5 text-xs tabular-nums text-muted-foreground" aria-label={`${filtered.length} conversas visíveis`}>{filtered.length}</span>
        </div>
        <p className="mt-1 text-xs text-muted-foreground">Seus atendimentos em um só lugar.</p>
      </div>
      {/* Pesquisa + Filtros */}
      <div className="space-y-3 border-b border-border px-4 pb-3">
        <div className="relative">
          <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
          <Input
            value={search}
            onChange={handleSearchChange}
            placeholder="Buscar contatos ou mensagens..."
            aria-label="Buscar contatos ou mensagens"
            className="h-10 border-input bg-background pl-9 text-sm text-foreground placeholder-muted-foreground focus:border-primary/50"
          />
        </div>

        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={() => setFilter((prev) => (prev === "x1_queue" ? "all" : "x1_queue"))}
            className={cn(
              "inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-xs font-medium transition-colors cursor-pointer",
              filter === "x1_queue"
                ? "border-amber-500/50 bg-amber-500/15 text-amber-300"
                : "border-border bg-background/60 text-muted-foreground hover:text-foreground hover:bg-muted"
            )}
            aria-pressed={filter === "x1_queue"}
          >
            <Clock className="h-3.5 w-3.5" aria-hidden="true" />
            <span>{canUseSites ? "Fila X1 (IA Pausada)" : "Manual (IA Pausada)"}</span>
            <span
              className={cn(
                "rounded-full px-1.5 py-0.5 text-[10px] font-bold tabular-nums",
                x1QueueCount > 0
                  ? "bg-amber-500/25 text-amber-200"
                  : "bg-muted text-muted-foreground"
              )}
            >
              {x1QueueCount}
            </span>
          </button>
        </div>

        <div className={styles.listTools}>
          <DropdownMenu>
            <DropdownMenuTrigger className="inline-flex items-center justify-center h-7 gap-1 px-2 text-xs text-muted-foreground hover:text-foreground rounded-md hover:bg-muted outline-none">
                {activeFilter?.label ?? "Todos"}
                <ChevronDown className="h-3 w-3" />
            </DropdownMenuTrigger>
            <DropdownMenuContent
              align="start"
              className={cn(styles.portal, "border-border bg-popover")}
            >
              {FILTER_OPTIONS.map((opt) => (
                <DropdownMenuItem
                  key={opt.value}
                  onClick={() => setFilter(opt.value)}
                  className={cn(
                    "text-sm cursor-pointer",
                    filter === opt.value
                      ? "text-primary font-medium"
                      : "text-popover-foreground"
                  )}
                >
                  {opt.label}
                </DropdownMenuItem>
              ))}
            </DropdownMenuContent>
          </DropdownMenu>

          {tags.length > 0 && (
            <DropdownMenu>
              <DropdownMenuTrigger
                className={cn(
                  "inline-flex items-center justify-center h-7 gap-1 px-2 text-xs rounded-md hover:bg-muted outline-none",
                  selectedTagIds.length > 0
                    ? "text-primary font-medium"
                    : "text-muted-foreground hover:text-foreground"
                )}
              >
                Tags
                {selectedTagIds.length > 0 && (
                  <span className="flex h-4 min-w-4 items-center justify-center rounded-full bg-primary px-1 text-[10px] font-bold text-primary-foreground">
                    {selectedTagIds.length}
                  </span>
                )}
                <ChevronDown className="h-3 w-3" />
              </DropdownMenuTrigger>
              <DropdownMenuContent
                align="start"
                className={cn(styles.portal, "max-h-64 w-56 border-border bg-popover")}
              >
                {tags.map((t) => (
                  <DropdownMenuCheckboxItem
                    key={t.id}
                    checked={selectedTagIds.includes(t.id)}
                    onCheckedChange={() => toggleTag(t.id)}
                    className="text-sm text-popover-foreground cursor-pointer"
                  >
                    <span className="flex items-center gap-2">
                      <span
                        className="h-2 w-2 shrink-0 rounded-full bg-primary"
                        style={{ backgroundColor: t.color }}
                      />
                      <span className="truncate">{t.name}</span>
                    </span>
                  </DropdownMenuCheckboxItem>
                ))}
              </DropdownMenuContent>
            </DropdownMenu>
          )}

          {/* Filtro por Coluna do Kanban */}
          <DropdownMenu>
            <DropdownMenuTrigger
              aria-label="Filtrar por coluna do Kanban"
              className={cn(
                "inline-flex max-w-44 items-center justify-center h-7 gap-1 px-2 text-xs rounded-md hover:bg-muted outline-none",
                selectedKanbanColumn
                  ? "text-primary font-medium"
                  : "text-muted-foreground hover:text-foreground"
              )}
            >
              {selectedColumnObj ? (
                <span className="flex items-center gap-1.5 truncate">
                  <span
                    className="h-2 w-2 shrink-0 rounded-full"
                    style={{ backgroundColor: selectedColumnObj.color || "#3b82f6" }}
                  />
                  <span className="truncate">{selectedColumnObj.label}</span>
                </span>
              ) : (
                <>
                  <span>Kanban</span>
                  <ChevronDown className="h-3 w-3 shrink-0" />
                </>
              )}
            </DropdownMenuTrigger>
            <DropdownMenuContent
              align="start"
              className={cn(styles.portal, "max-h-72 w-56 border-border bg-popover z-50")}
            >
              <DropdownMenuItem
                onClick={() => setSelectedKanbanColumn(null)}
                className={cn(
                  "text-sm cursor-pointer",
                  selectedKanbanColumn === null
                    ? "text-primary font-medium"
                    : "text-popover-foreground"
                )}
              >
                Todas as colunas
              </DropdownMenuItem>
              {kanbanCols.map((col) => {
                const count = kanbanCounts[col.status_key] ?? 0;
                return (
                  <DropdownMenuItem
                    key={col.status_key}
                    onClick={() => setSelectedKanbanColumn(col.status_key)}
                    className={cn(
                      "text-sm cursor-pointer flex items-center justify-between gap-2",
                      selectedKanbanColumn === col.status_key
                        ? "text-primary font-medium"
                        : "text-popover-foreground"
                    )}
                  >
                    <span className="flex items-center gap-2 truncate">
                      <span
                        className="h-2 w-2 shrink-0 rounded-full"
                        style={{ backgroundColor: col.color || "#3b82f6" }}
                      />
                      <span className="truncate">{col.label}</span>
                    </span>
                    <span className="text-[10px] text-muted-foreground font-mono tabular-nums">
                      {count}
                    </span>
                  </DropdownMenuItem>
                );
              })}
            </DropdownMenuContent>
          </DropdownMenu>

          {companies.length > 0 && (
            <DropdownMenu>
              <DropdownMenuTrigger
                className={cn(
                  "inline-flex max-w-40 items-center justify-center h-7 gap-1 px-2 text-xs rounded-md hover:bg-muted outline-none",
                  selectedCompany
                    ? "text-primary font-medium"
                    : "text-muted-foreground hover:text-foreground"
                )}
              >
                <span className="truncate">{selectedCompany ?? "Empresa"}</span>
                <ChevronDown className="h-3 w-3 shrink-0" />
              </DropdownMenuTrigger>
              <DropdownMenuContent
                align="start"
                className={cn(styles.portal, "max-h-64 w-56 border-border bg-popover")}
              >
                <DropdownMenuItem
                  onClick={() => setSelectedCompany(null)}
                  className={cn(
                    "text-sm cursor-pointer",
                    selectedCompany === null
                      ? "text-primary font-medium"
                      : "text-popover-foreground"
                  )}
                >
                  Todas empresas
                </DropdownMenuItem>
                {companies.map((co) => (
                  <DropdownMenuItem
                    key={co}
                    onClick={() => setSelectedCompany(co)}
                    className={cn(
                      "text-sm cursor-pointer",
                      selectedCompany === co
                        ? "text-primary font-medium"
                        : "text-popover-foreground"
                    )}
                  >
                    <span className="truncate">{co}</span>
                  </DropdownMenuItem>
                ))}
              </DropdownMenuContent>
            </DropdownMenu>
          )}
        </div>

        {hasContactFilters && (
          <div className="flex flex-wrap items-center gap-1">
            {selectedColumnObj && (
              <button
                key="kanban-chip"
                onClick={() => setSelectedKanbanColumn(null)}
                className="inline-flex items-center gap-1 rounded-full bg-muted px-2 py-0.5 text-[11px] text-foreground hover:bg-muted/70 cursor-pointer"
              >
                <span
                  className="h-1.5 w-1.5 shrink-0 rounded-full"
                  style={{ backgroundColor: selectedColumnObj.color || "#3b82f6" }}
                />
                <span className="max-w-28 truncate">{selectedColumnObj.label}</span>
                <X className="h-3 w-3" />
              </button>
            )}
            {selectedTagIds.map((id) => {
              const tag = tagsById.get(id);
              return (
                <button
                  key={id}
                  onClick={() => toggleTag(id)}
                  className="inline-flex items-center gap-1 rounded-full bg-muted px-2 py-0.5 text-[11px] text-foreground hover:bg-muted/70 cursor-pointer"
                >
                  <span
                    className="h-1.5 w-1.5 shrink-0 rounded-full bg-primary"
                    style={{ backgroundColor: tag?.color ?? "var(--muted-foreground)" }}
                  />
                  <span className="max-w-24 truncate">{tag?.name ?? "Tags"}</span>
                  <X className="h-3 w-3" />
                </button>
              );
            })}
            {selectedCompany && (
              <button
                onClick={() => setSelectedCompany(null)}
                className="inline-flex items-center gap-1 rounded-full bg-muted px-2 py-0.5 text-[11px] text-foreground hover:bg-muted/70 cursor-pointer"
              >
                <span className="max-w-24 truncate">{selectedCompany}</span>
                <X className="h-3 w-3" />
              </button>
            )}
            <button
              onClick={clearContactFilters}
              className="px-1 text-[11px] text-muted-foreground hover:text-foreground cursor-pointer"
            >
              Limpar filtros
            </button>
          </div>
          )}

          <button
            onClick={handleSyncAvatars}
            disabled={syncingAvatars}
            title="Sincronizar fotos de perfil de todos os contatos"
            className={cn(
              "inline-flex items-center justify-center h-7 gap-1 px-2 text-xs rounded-md hover:bg-muted outline-none cursor-pointer ml-auto",
              syncingAvatars ? "text-muted-foreground cursor-wait" : "text-muted-foreground hover:text-foreground"
            )}
          >
            <RefreshCw className={cn("h-3 w-3", syncingAvatars && "animate-spin")} />
            {syncingAvatars ? "Sincronizando..." : "Fotos"}
          </button>
        </div>

      {/* Lista de conversas */}
      <ScrollArea className="min-h-0 flex-1">
        {loading && conversations.length === 0 ? (
          <div className="flex items-center justify-center py-12" role="status" aria-label="Carregando conversas">
            <div className="h-5 w-5 animate-spin rounded-full border-2 border-primary border-t-transparent" />
          </div>
        ) : loadError && conversations.length === 0 ? (
          <div role="alert" className="flex flex-col items-center gap-3 px-6 py-12 text-center">
            <p className="text-sm font-medium text-foreground">Erro ao carregar conversas</p>
            <p className="text-xs leading-relaxed text-muted-foreground">{loadError}</p>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => setRetryToken((t) => t + 1)}
            >
              Tentar novamente
            </Button>
          </div>
        ) : filtered.length === 0 ? (
          <div className="px-6 py-12 text-center">
            <MessageSquare className="mx-auto mb-3 h-6 w-6 text-muted-foreground" aria-hidden="true" />
            <p className="text-sm font-medium text-foreground">Nenhuma conversa encontrada.</p>
            <p className="mt-2 text-xs leading-relaxed text-muted-foreground">As conversas recebidas aparecerão aqui. Se estiver buscando, confira os termos e filtros.</p>
          </div>
        ) : (
          <div className="flex flex-col">
            {loadError && (
              <div role="alert" className="mx-3 mt-2 flex items-center justify-between gap-2 rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-foreground">
                <span className="truncate">{loadError}</span>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => setRetryToken((t) => t + 1)}
                >
                  Tentar novamente
                </Button>
              </div>
            )}
            {filtered.map((conv, idx) => (
              <ConversationItem
                key={`${conv.id}-${idx}`}
                conversation={conv}
                isActive={conv.id === activeConversationId}
                onSelect={handleSelect}
                onDeleteRequest={(conversation) => setDeletingConversation(conversation)}
                showSlaBadge={filter === "x1_queue" || isX1PausedManual(conv)}
                slaNowMs={slaNowMs}
                showChannelBadge={showChannelBadges}
              />
            ))}
          </div>
        )}
      </ScrollArea>

      {/* Pop-up Modal de Confirmação de Exclusão no nível superior do ConversationList */}
      <Dialog
        open={!!deletingConversation}
        onOpenChange={(open) => {
          if (!open && !isDeleting) setDeletingConversation(null);
        }}
      >
        <DialogContent className={cn(styles.portal, "sm:max-w-md border-border bg-card shadow-2xl rounded-2xl p-6 z-50")}>
          <DialogHeader className="flex flex-col items-center text-center gap-3">
            <div className="flex h-12 w-12 items-center justify-center rounded-full bg-destructive/15 text-destructive border border-destructive/20">
              <Trash2 className="h-6 w-6 text-destructive" />
            </div>
            <DialogTitle className="text-base font-semibold text-foreground">
              Apagar conversa com {deletingConversation?.contact?.name || deletingConversation?.contact?.phone || "este contato"}?
            </DialogTitle>
            <DialogDescription className="text-xs text-muted-foreground leading-relaxed">
              Esta ação apagará permanentemente todas as mensagens e a sessão com <strong className="text-foreground">{deletingConversation?.contact?.name || deletingConversation?.contact?.phone || "este contato"}</strong> do painel e do banco de dados. Essa ação não pode ser desfeita.
            </DialogDescription>
          </DialogHeader>

          <DialogFooter className="flex flex-col-reverse sm:flex-row sm:justify-end gap-2 mt-4">
            <Button
              variant="outline"
              type="button"
              onClick={() => setDeletingConversation(null)}
              className="w-full sm:w-auto text-xs cursor-pointer"
              disabled={isDeleting}
            >
              Cancelar
            </Button>
            <Button
              variant="destructive"
              type="button"
              onClick={handleConfirmDelete}
              className="w-full sm:w-auto text-xs font-semibold gap-1.5 cursor-pointer"
              disabled={isDeleting}
            >
              {isDeleting ? (
                <>
                  <RefreshCw className="h-3.5 w-3.5 animate-spin" />
                  <span>Apagando...</span>
                </>
              ) : (
                <>
                  <Trash2 className="h-3.5 w-3.5" />
                  <span>Sim, apagar conversa</span>
                </>
              )}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

interface ConversationItemProps {
  conversation: OmnichannelConversation;
  isActive: boolean;
  onSelect: (conversation: OmnichannelConversation) => void;
  onDeleteRequest?: (conversation: OmnichannelConversation) => void;
  showSlaBadge?: boolean;
  slaNowMs?: number;
  showChannelBadge?: boolean;
}

function ConversationItem({
  conversation,
  isActive,
  onSelect,
  onDeleteRequest,
  showSlaBadge = false,
  slaNowMs = 0,
  showChannelBadge = false,
}: ConversationItemProps) {
  const [menuOpen, setMenuOpen] = useState(false);
  const [imgError, setImgError] = useState(false);

  const contact = conversation.contact;
  const isIg = isInstagramConversationClient(conversation);
  const igHandle = cleanInstagramHandleClient(
    conversation.instagram_username || extractInstagramPendingHandle(conversation.id),
  );
  const igWindow = isIg
    ? getInstagramWindowStatus(conversation.ig_window_expires_at, slaNowMs || undefined)
    : null;
  const displayName =
    contact?.name ||
    (igHandle ? `@${igHandle}` : "") ||
    contact?.phone ||
    "Desconhecido";
  const initials = displayName.replace(/^@/, "").charAt(0).toUpperCase() || "?";
  const isHumanTakeover = conversation.status === "open"; // bot_paused
  const waitingMinutes = showSlaBadge && slaNowMs > 0 && isX1PausedManual(conversation)
    ? getWaitingMinutes(conversation, slaNowMs)
    : null;

  // Reset imgError quando o avatar muda — ajuste no render, sem effect.
  const [prevAvatar, setPrevAvatar] = useState(contact?.avatar_url);
  if (contact?.avatar_url !== prevAvatar) {
    setPrevAvatar(contact?.avatar_url);
    setImgError(false);
  }

  const handleClick = useCallback(() => {
    onSelect(conversation);
  }, [onSelect, conversation]);

  const timeAgo = useMemo(() => {
    if (!conversation.last_message_at) return "";
    try {
      return formatDistanceToNow(new Date(conversation.last_message_at), {
        addSuffix: false,
        locale: ptBR
      });
    } catch {
      return "";
    }
  }, [conversation.last_message_at]);

  return (
    <div
      role="button"
      tabIndex={0}
      aria-current={isActive ? "true" : undefined}
      onClick={handleClick}
      onKeyDown={(e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          handleClick();
        }
      }}
      className={cn(
        styles.conversation,
        "group flex w-full items-start gap-3 text-left hover:bg-muted/50 cursor-pointer relative",
        isActive && styles.conversationActive
      )}
    >
      {/* Avatar */}
      <div className={cn(styles.conversationAvatar, "flex shrink-0 items-center justify-center rounded-full text-sm font-medium relative")}>
        {contact?.avatar_url && !imgError ? (
          <img
            src={contact.avatar_url}
            alt={displayName}
            onError={() => setImgError(true)}
            className="h-10 w-10 rounded-full object-cover"
          />
        ) : (
          <span>{initials}</span>
        )}
        {/* Micro-badge discreto de canal no canto superior esquerdo (preserva Bot/User no inferior direito) */}
        {(showChannelBadge || isIg) && (
          <span
            className={cn(
              "absolute -top-0.5 -left-0.5 h-4 w-4 rounded-full border flex items-center justify-center shadow-xs",
              isIg
                ? "border-[#5c3048] bg-[#291722] text-[#f4a8cc]"
                : "border-[#35634a] bg-[#18281f] text-[#6ee7b7]",
            )}
            title={isIg ? "Instagram DM" : "WhatsApp"}
          >
            {isIg ? (
              <Instagram className="h-2.5 w-2.5" aria-hidden="true" />
            ) : (
              <MessageSquare className="h-2.5 w-2.5" aria-hidden="true" />
            )}
          </span>
        )}
        {/* Indicador de status IA vs Humano no avatar (apenas para conversas reais) */}
        {!conversation.is_synthetic && (
          <span
            className={cn(
              "absolute -bottom-0.5 -right-0.5 h-4 w-4 rounded-full border-2 border-background flex items-center justify-center text-[9px] font-bold text-white shadow-sm",
              isHumanTakeover ? "bg-amber-500" : "bg-emerald-500"
            )}
            title={isHumanTakeover ? "Atendimento Humano (IA Silenciada)" : "Atendimento IA (Robô Ativo)"}
          >
            {isHumanTakeover ? <UserRound className="h-2.5 w-2.5" aria-hidden="true" /> : <Bot className="h-2.5 w-2.5" aria-hidden="true" />}
          </span>
        )}
      </div>

      {/* Detalhes */}
      <div className="min-w-0 flex-1">
        <div className={cn(styles.conversationIdentity, "flex items-center justify-between gap-2")}>
          <div className={cn(styles.conversationName, "flex items-center gap-1.5 min-w-0 truncate")}>
            <span className="min-w-0 truncate text-sm font-medium text-foreground">
              {displayName}
            </span>
            {/* Tag visual de status */}
            {conversation.is_synthetic ? (
              <span
                className="px-1.5 py-0.5 rounded text-[10px] font-medium shrink-0 bg-blue-500/15 text-blue-300 border border-blue-500/30"
              >
                Sem conversa
              </span>
            ) : (
              <span
                className={cn(
                  styles.conversationBadge,
                  "px-1.5 py-0.5 rounded text-[10px] font-medium shrink-0",
                  isHumanTakeover
                    ? "bg-amber-500/15 text-amber-300 border border-amber-500/30"
                    : "bg-emerald-500/15 text-emerald-300 border border-emerald-500/30"
                )}
              >
                {isHumanTakeover ? "Humano" : "IA"}
              </span>
            )}
          </div>

          {/* Horário / 3 Pontos no estilo WhatsApp Web */}
          <div className={cn(styles.conversationTime, "relative shrink-0 flex items-center justify-end min-h-5 min-w-[45px]")}>
            <span
              className={cn(
                "text-[11px] text-muted-foreground transition-opacity duration-150 select-none tabular-nums",
                menuOpen ? "opacity-0" : "group-hover:opacity-0 group-focus-within:opacity-0"
              )}
            >
              {timeAgo}
            </span>

            {onDeleteRequest && !conversation.is_synthetic && (
              <DropdownMenu open={menuOpen} onOpenChange={setMenuOpen}>
                <DropdownMenuTrigger
                  onClick={(e: React.MouseEvent) => e.stopPropagation()}
                  className={cn(
                    "absolute right-0 p-1 rounded-full text-muted-foreground hover:text-foreground hover:bg-muted transition-all cursor-pointer outline-none border border-transparent hover:border-border/50",
                    menuOpen ? "opacity-100 bg-muted border-border/50" : "opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 focus:opacity-100"
                  )}
                  aria-label="Mais opções"
                >
                  <MoreVertical className="h-4 w-4" />
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end" className={cn(styles.portal, "w-44 border-border/80 bg-popover shadow-xl rounded-xl p-1 z-50")}>
                  <DropdownMenuItem
                    onClick={(e: React.MouseEvent) => {
                      e.stopPropagation();
                      e.preventDefault();
                      setMenuOpen(false);
                      onDeleteRequest(conversation);
                    }}
                    onSelect={(e) => {
                      e.preventDefault();
                      setMenuOpen(false);
                      onDeleteRequest(conversation);
                    }}
                    className="text-destructive focus:text-destructive focus:bg-destructive/10 cursor-pointer rounded-lg text-xs font-medium py-2 px-2.5 flex items-center gap-2"
                  >
                    <Trash2 className="h-4 w-4 text-destructive" />
                    <span>Apagar conversa</span>
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            )}
          </div>
        </div>

        <div className="mt-1 flex items-center justify-between gap-2">
          <p className="truncate text-xs text-muted-foreground flex-1">
            {conversation.last_message_text || "Nenhuma mensagem..."}
          </p>
          {conversation.unread_count > 0 && (
            <span className="flex h-4 min-w-4 items-center justify-center rounded-full bg-primary px-1 text-[10px] font-bold text-primary-foreground shrink-0">
              {conversation.unread_count}
            </span>
          )}
        </div>

        {isIg && (igHandle || (igWindow && (igWindow.state === "expiring" || igWindow.state === "expired"))) && (
          <div className="mt-1 flex flex-wrap items-center gap-1.5">
            {igHandle && (
              <span className="truncate max-w-[140px] text-[11px] font-medium text-[#f4a8cc]/90">
                @{igHandle}
              </span>
            )}
            {igWindow && igWindow.state === "expiring" && (
              <span className="inline-flex items-center gap-1 rounded-md border border-amber-500/40 bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-semibold text-amber-200 tabular-nums">
                <Clock className="h-2.5 w-2.5 shrink-0" aria-hidden="true" />
                {igWindow.label}
              </span>
            )}
            {igWindow && igWindow.state === "expired" && (
              <span className="inline-flex items-center gap-1 rounded-md border border-[#465148] bg-[#252d27] px-1.5 py-0.5 text-[10px] font-medium text-[#a5b1a8]">
                {igWindow.label}
              </span>
            )}
          </div>
        )}

        {waitingMinutes !== null && (
          <div className="mt-1.5 flex items-center">
            <span
              className={cn(
                "inline-flex items-center gap-1 rounded-md border px-1.5 py-0.5 text-[10px] font-semibold tabular-nums",
                waitingMinutes > 30
                  ? "border-red-500/40 bg-red-500/15 text-red-300"
                  : waitingMinutes > 10
                    ? "border-amber-500/40 bg-amber-500/15 text-amber-300"
                    : "border-border/70 bg-muted/60 text-muted-foreground"
              )}
            >
              <Clock className="h-2.5 w-2.5 shrink-0" aria-hidden="true" />
              {formatSlaLabel(waitingMinutes)}
            </span>
          </div>
        )}
      </div>
    </div>
  );
}
