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
  onSelect: (conversation: Conversation) => void;
  conversations: Conversation[];
  onConversationsLoaded: (conversations: Conversation[]) => void;
  onDeleteConversation?: (conversationId: string) => void;
  resyncToken?: number;
  clientId: string | null;
  activeInstance?: string;
  activeAgentId?: string;
  instances?: any[];
  initialFilter?: InboxFilter;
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
  if (!val) return "";
  return val.replace(/\D/g, "");
}

function getCanonicalPhoneKey(raw?: string | null): string {
  if (!raw) return "";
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
  instances = [],
  initialFilter = "all",
}: ConversationListProps) {
  
  const FILTER_OPTIONS: { label: string; value: InboxFilter }[] = useMemo(() => [
    { label: "Todos", value: "all" },
    { label: "Fila X1 (IA Pausada)", value: "x1_queue" },
    { label: "Não lidos", value: "unread" },
    { label: "Humano (Pausados)", value: "open" },
    { label: "Robô (Ativos)", value: "pending" },
    { label: "Fechados", value: "closed" },
  ], []);

  const [search, setSearch] = useState("");
  const [filter, setFilter] = useState<InboxFilter>(initialFilter);
  const [slaNowMs, setSlaNowMs] = useState<number>(() => Date.now());
  const [loading, setLoading] = useState(true);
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
    const targetPhone = deletingConversation.contact?.phone?.replace(/\D/g, "");
    
    // Otimista: remove da lista imediatamente
    onConversationsLoadedRef.current(
      conversations.filter(
        (c) =>
          !isSameJid(c.id, targetId) &&
          c.id !== targetId &&
          c.session_id !== targetId &&
          c.contact_id !== targetId &&
          (!targetPhone || !c.contact?.phone || !c.contact.phone.replace(/\D/g, "").includes(targetPhone))
      )
    );

    setDeletingConversation(null);
    setIsDeleting(true);
    try {
      await onDeleteConversation(targetId);
    } catch (err: any) {
      console.error("Erro ao apagar conversa:", err);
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

  // Hidrata fotos de perfil via /api/contacts/avatars.
  // Usa ref (ou fallbackList recém-carregada) para evitar closure obsoleto [] após carga inicial.
  const hydrateAvatars = useCallback(async (jids: string[], instance?: string, fallbackList?: Conversation[]) => {
    if (jids.length === 0) return;
    try {
      const res = await fetch("/api/contacts/avatars", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jids: jids.slice(0, 100), instance }),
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
        avatarMap.set(key, url);
        const digits = key.replace(/\D/g, "");
        if (digits) avatarMap.set(digits, url);
      }

      onConversationsLoadedRef.current(
        baseConversations.map((c) => {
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

  useEffect(() => {
    if (!clientId) return;
    let cancelled = false;
    const loadKey = `${clientId}:${resyncToken}`;
    hydratedForLoadKeyRef.current = null;

    (async () => {
      try {
        const res = await fetch("/api/inbox/conversations?mode=full", { cache: "no-store" });
        const payload = await res.json().catch(() => null);
        if (cancelled) return;
        if (!res.ok || !payload?.ok) {
          console.error("Falha ao buscar sessões do chat:", payload?.error || `HTTP ${res.status}`);
          setLoading(false);
          return;
        }

        const sessionsData = Array.isArray(payload.sessions) ? payload.sessions : [];
        const msgsData = Array.isArray(payload.messages) ? payload.messages : [];
        const colsData = Array.isArray(payload.columns) ? payload.columns : [];
        const leadsData = Array.isArray(payload.leads) ? payload.leads : [];

        if (colsData.length > 0) {
          setKanbanCols(
            colsData.map((c: any) => ({
              status_key: c.status_key,
              label: c.label,
              color: c.color || "#3b82f6",
            }))
          );
        }
        setKanbanLeads(leadsData as KanbanLeadItem[]);

        const latestMap = new Map<string, { content: string; created_at: string }>();
        for (const msg of msgsData) {
          if (!msg.remote_jid) continue;
          const cleanPhone = msg.remote_jid.replace(/\D/g, "");
          const previewText = formatLastMessagePreview(
            msg.content,
            msg.media_type || (msg.media_url ? "image" : undefined)
          );
          const val = { content: previewText, created_at: msg.created_at };
          if (!latestMap.has(msg.remote_jid)) latestMap.set(msg.remote_jid, val);
          if (cleanPhone && !latestMap.has(cleanPhone)) latestMap.set(cleanPhone, val);
        }

        const normalized = normalizeConversations(sessionsData).map((c) => {
          const jidDigits = c.id.replace(/\D/g, "");
          const contactPhoneDigits = c.contact?.phone?.replace(/\D/g, "");
          const contactJidDigits = c.contact?.remote_jid?.replace(/\D/g, "");
          const lastMsgObj =
            (jidDigits ? latestMap.get(jidDigits) : undefined) ||
            latestMap.get(c.id) ||
            (contactPhoneDigits ? latestMap.get(contactPhoneDigits) : undefined) ||
            (contactJidDigits ? latestMap.get(contactJidDigits) : undefined);

          const text = lastMsgObj?.content || formatLastMessagePreview(c.last_message_text) || "";
          return {
            ...c,
            last_message_text: text,
            last_message_at: lastMsgObj?.created_at || c.last_message_at,
          };
        });

        onConversationsLoadedRef.current(normalized);
        setLoading(false);

        const availableInstances = instancesRef.current;
        const jidsSemFoto = normalized
          .filter((c) => !c.contact?.avatar_url)
          .map((c) => c.id)
          .filter(Boolean) as string[];
        if (jidsSemFoto.length > 0 && availableInstances.length > 0) {
          hydratedForLoadKeyRef.current = loadKey;
          const instanceName = availableInstances[0]?.instance_name;
          hydrateAvatars(jidsSemFoto, instanceName, normalized).catch(() => {});
        }
      } catch (err) {
        if (!cancelled) {
          console.error("Falha ao buscar sessões do chat:", err);
          setLoading(false);
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [resyncToken, clientId, hydrateAvatars]);

  // Caso instances carregue após o mount inicial das conversas, hidrata os avatares uma vez.
  useEffect(() => {
    if (loading || !clientId || instances.length === 0 || conversations.length === 0) return;
    const loadKey = `${clientId}:${resyncToken}`;
    if (hydratedForLoadKeyRef.current === loadKey) return;
    const jidsSemFoto = conversations
      .filter((c) => !c.contact?.avatar_url)
      .map((c) => c.id)
      .filter(Boolean) as string[];
    hydratedForLoadKeyRef.current = loadKey;
    if (jidsSemFoto.length > 0) {
      hydrateAvatars(jidsSemFoto, instances[0]?.instance_name).catch(() => {});
    }
  }, [loading, clientId, resyncToken, instances, conversations, hydrateAvatars]);

  // Polling em background silencioso (5s) para manter a lista de conversas e contadores atualizados
  useEffect(() => {
    if (!clientId) return;

    // Assinatura do último ciclo — se nada mudou, NÃO dispara setState
    // (evita re-render da lista inteira a cada 5s = "pisca").
    let lastSig: string | null = null;
    const sigOf = (list: any[]) =>
      list
        .map((c) => `${c.id}|${c.last_message_at}|${c.last_message_text}|${c.unread_count}|${c.status}|${c.bot_status}|${c.contact?.avatar_url || ""}`)
        .join(";");

    const interval = setInterval(async () => {
      if (document.hidden) return;

      const res = await fetch("/api/inbox/conversations?mode=poll", { cache: "no-store" }).catch(() => null);
      const payload = res ? await res.json().catch(() => null) : null;
      if (!res?.ok || !payload?.ok || !Array.isArray(payload.sessions)) return;

      const latestMap = new Map<string, { content: string; created_at: string }>();
      if (Array.isArray(payload.messages)) {
        for (const msg of payload.messages) {
          if (!msg.remote_jid) continue;
          const cleanPhone = msg.remote_jid.replace(/\D/g, "");
          const previewText = formatLastMessagePreview(
            msg.content,
            msg.media_type || (msg.media_url ? "image" : undefined)
          );
          const val = { content: previewText, created_at: msg.created_at };
          if (!latestMap.has(msg.remote_jid)) latestMap.set(msg.remote_jid, val);
          if (cleanPhone && !latestMap.has(cleanPhone)) latestMap.set(cleanPhone, val);
        }
      }

      const normalized = normalizeConversations(payload.sessions).map((c) => {
        const jidDigits = c.id.replace(/\D/g, "");
        const contactPhoneDigits = c.contact?.phone?.replace(/\D/g, "");
        const contactJidDigits = c.contact?.remote_jid?.replace(/\D/g, "");
        const lastMsgObj =
          (jidDigits ? latestMap.get(jidDigits) : undefined) ||
          latestMap.get(c.id) ||
          (contactPhoneDigits ? latestMap.get(contactPhoneDigits) : undefined) ||
          (contactJidDigits ? latestMap.get(contactJidDigits) : undefined);

        const text = lastMsgObj?.content || formatLastMessagePreview(c.last_message_text) || "";
        return {
          ...c,
          last_message_text: text,
          last_message_at: lastMsgObj?.created_at || c.last_message_at,
        };
      });

      const sig = sigOf(normalized);
      if (sig === lastSig) return;
      lastSig = sig;

      onConversationsLoadedRef.current(normalized);
    }, 5000);

    return () => clearInterval(interval);
  }, [clientId]);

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

  // Constrói mapas rápidos de busca para correlacionar leads e conversas
  const { leadByPhoneKey, leadByJid, leadByLast8, leadByName, kanbanCounts, leadsByColumn } = useMemo(() => {
    const byPhone = new Map<string, KanbanLeadItem>();
    const byJid = new Map<string, KanbanLeadItem>();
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
        const k = getCanonicalPhoneKey(lead.remoteJid);
        if (k) byPhone.set(k, lead);
        const d = cleanDigits(lead.remoteJid);
        if (d) {
          byPhone.set(d, lead);
          if (d.length >= 8) byLast8.set(d.slice(-8), lead);
        }
      }
      if (lead.telefone) {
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
      leadByLast8: byLast8,
      leadByName: byName,
      kanbanCounts: counts,
      leadsByColumn: byCol,
    };
  }, [kanbanLeads]);

  const getLeadForConv = useCallback((c: Conversation): KanbanLeadItem | undefined => {
    if (c.id && leadByJid.has(c.id)) return leadByJid.get(c.id);
    if (c.contact?.remote_jid && leadByJid.has(c.contact.remote_jid)) return leadByJid.get(c.contact.remote_jid);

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
  }, [leadByJid, leadByPhoneKey, leadByLast8, leadByName]);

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

    // 3. Monta lista de leads que AINDA NÃO têm conversa iniciada
    let targetLeads = kanbanLeads.filter((l) => !matchedLeadIds.has(l.id));
    if (selectedKanbanColumn) {
      targetLeads = targetLeads.filter((l) => (l.status || "novo") === selectedKanbanColumn);
    }

    const syntheticConversations: Conversation[] = targetLeads.map((lead) => {
      const rawPhone = lead.telefone || lead.remoteJid || "";
      const phoneClean = cleanDigits(rawPhone);
      const jid = lead.remoteJid && lead.remoteJid.includes("@")
        ? lead.remoteJid
        : phoneClean
        ? `${phoneClean}@s.whatsapp.net`
        : `lead-${lead.id}`;
      const displayPhone = lead.telefone || phoneClean;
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
        contact: {
          id: `lead-${lead.id}`,
          user_id: clientId || "",
          account_id: clientId || "",
          phone: displayPhone,
          name: lead.nome_negocio || displayPhone || "Lead sem nome",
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
    const sortedConversations = sortConversationsByLastMessage(convList);

    // 2º: Leads da coluna que ainda não têm conversa (ordenados pelos mais recentes)
    const sortedSynthetics = syntheticConversations.sort((a, b) => {
      const timeA = new Date(a.created_at || 0).getTime();
      const timeB = new Date(b.created_at || 0).getTime();
      return timeB - timeA;
    });

    let result = [...sortedConversations, ...sortedSynthetics];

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
  }, [conversations, selectedKanbanColumn, kanbanLeads, getLeadForConv, leadsByColumn, filter, search, selectedTagIds, selectedCompany, activeInstance, activeAgentId, instances, clientId]);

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

  // Sync bulk de fotos de perfil via /api/contacts/sync-avatars e /api/contacts/avatars
  const [syncingAvatars, setSyncingAvatars] = useState(false);
  const handleSyncAvatars = useCallback(async () => {
    if (syncingAvatars) return;
    setSyncingAvatars(true);
    toast.info("Sincronizando fotos de perfil com o WhatsApp...");
    try {
      // Coleta todas as instâncias disponíveis
      const instanceNames = Array.from(
        new Set(
          conversations
            .map((c) => c.instance_name)
            .concat(instances.map((i) => i.instance_name))
            .filter(Boolean) as string[]
        )
      );

      const targetInstance = instanceNames[0] || undefined;

      // 1. Dispara bulk sync do provedor
      const resBulk = await fetch("/api/contacts/sync-avatars", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ instance: targetInstance }),
      });
      const dataBulk = await resBulk.json().catch(() => ({}));
      if (!resBulk.ok || !dataBulk.success || dataBulk.partial || dataBulk.failed > 0 || dataBulk.cancelled) throw new Error(dataBulk.error || "Falha ao sincronizar fotos da conexão.");

      // 2. Força re-hidratação de todas as conversas visíveis (com force: true)
      const allJids = conversations.map((c) => c.id).filter(Boolean) as string[];
      if (allJids.length > 0) {
        const resAvatars = await fetch("/api/contacts/avatars", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ jids: allJids.slice(0, 150), instance: targetInstance, force: true }),
        });
        const dataAvatars = await resAvatars.json().catch(() => null);
        if (!resAvatars.ok || !dataAvatars?.success || dataAvatars.partial || dataAvatars.failed > 0 || dataAvatars.cancelled) {
          throw new Error(dataAvatars?.error || "Algumas fotos não puderam ser atualizadas. As fotos anteriores foram preservadas.");
        }
        if (dataAvatars.avatars) {
          const updates = Object.entries(dataAvatars.avatars).filter(([, url]) => !!url);
          const avatarMap = new Map<string, string>();
          for (const [key, url] of updates) {
            avatarMap.set(key, url as string);
            const digits = key.replace(/\D/g, "");
            if (digits) avatarMap.set(digits, url as string);
          }
          onConversationsLoadedRef.current(
            conversations.map((c) => {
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
            <span>Fila X1 (IA Pausada)</span>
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
        ) : filtered.length === 0 ? (
          <div className="px-6 py-12 text-center">
            <MessageSquare className="mx-auto mb-3 h-6 w-6 text-muted-foreground" aria-hidden="true" />
            <p className="text-sm font-medium text-foreground">Nenhuma conversa encontrada.</p>
            <p className="mt-2 text-xs leading-relaxed text-muted-foreground">As conversas recebidas aparecerão aqui. Se estiver buscando, confira os termos e filtros.</p>
          </div>
        ) : (
          <div className="flex flex-col">
            {filtered.map((conv, idx) => (
              <ConversationItem
                key={`${conv.id}-${idx}`}
                conversation={conv}
                isActive={conv.id === activeConversationId}
                onSelect={handleSelect}
                onDeleteRequest={(conversation) => setDeletingConversation(conversation)}
                showSlaBadge={filter === "x1_queue" || isX1PausedManual(conv)}
                slaNowMs={slaNowMs}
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
  conversation: Conversation;
  isActive: boolean;
  onSelect: (conversation: Conversation) => void;
  onDeleteRequest?: (conversation: Conversation) => void;
  showSlaBadge?: boolean;
  slaNowMs?: number;
}

function ConversationItem({
  conversation,
  isActive,
  onSelect,
  onDeleteRequest,
  showSlaBadge = false,
  slaNowMs = 0,
}: ConversationItemProps) {
  const [menuOpen, setMenuOpen] = useState(false);
  const [imgError, setImgError] = useState(false);

  const contact = conversation.contact;
  const displayName = contact?.name || contact?.phone || "Desconhecido";
  const initials = displayName.charAt(0).toUpperCase();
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
