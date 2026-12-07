"use client";

import { useState, useEffect, useCallback, useRef } from "react";
import type { Conversation, Contact, Message, ConversationStatus } from "@/types";
import { getPossibleJids } from "@/lib/inbox/conversations";
import { cn } from "@/lib/utils";
import { toast } from "sonner";
import { confirmAction } from "@/components/ui/confirm-dialog";
import { MessageBubble } from "./message-bubble";
import { MessageComposer, SendMediaPayload } from "./message-composer";
import { AiThreadBanner } from "./ai-thread-banner";
import { ReplyDraft } from "./reply-quote";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Button } from "@/components/ui/button";
import {
  ArrowLeft,
  Phone,
  MoreVertical,
  CheckCircle2,
  Clock,
  XCircle,
  Trash2,
  PanelRightOpen,
  PanelRightClose,
  Bot,
  ChevronDown,
  MapPin,
  ExternalLink,
  MessageSquare,
} from "lucide-react";
import { InstagramIcon as Instagram } from "@/components/instagram/instagram-icon";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { extractProviderFromMime } from "@/lib/transcription-label";
import { useClientSession } from "@/lib/use-session";
import {
  buildGenericWhatsappBridgeDraftClient,
  buildInstagramOpenUrlClient,
  buildSarahBridgeDraftClient,
  cleanInstagramHandleClient,
  extractInstagramPendingHandle,
  getInstagramWindowStatus,
  isInstagramConversationClient,
  isInstagramJid,
  type OmnichannelConversation,
} from "@/components/instagram/types";
import styles from "./inbox.module.css";

interface MessageThreadProps {
  conversation: OmnichannelConversation | null;
  contact: Contact | null;
  messages: Message[];
  onMessagesLoaded: (messages: Message[]) => void;
  onNewMessage: (message: Message) => void;
  onUpdateMessage: (id: string, updates: Partial<Message>) => void;
  onDeleteMessage?: (messageId: string) => void;
  onDeleteConversation?: () => void;
  onStatusChange: (
    conversationId: string,
    status: ConversationStatus,
    extra?: { bot_status?: string; resume_at?: string | null }
  ) => void;
  onBack?: () => void;
  onOpenProposal?: () => void;
  onOpenWhatsappThread?: (phone: string, displayName?: string) => void;
  resyncToken?: number;
  clientId: string | null;
  realtimeConnected?: boolean;
  activeInstance?: string;
  contactPanelOpen?: boolean;
  onToggleContactPanel?: () => void;
  lead?: {
    maps_url?: string;
    lat?: number;
    lng?: number;
    endereco?: string;
    telefone?: string;
    nome_negocio?: string;
    instagram?: string | null;
  } | null;
  canConfigureAiModels?: boolean;
  impersonating?: boolean;
}

// Coleta todas as variações de JID do contato e da conversa
function getAllConversationJids(conversation: Conversation | null, contact: Contact | null): string[] {
  if (conversation?.id && isInstagramJid(conversation.id)) {
    return getPossibleJids(conversation.id);
  }
  const set = new Set<string>();
  if (conversation?.id) {
    for (const j of getPossibleJids(conversation.id)) set.add(j);
  }
  if (conversation?.contact?.remote_jid && !isInstagramJid(conversation.contact.remote_jid)) {
    for (const j of getPossibleJids(conversation.contact.remote_jid)) set.add(j);
  }
  if (conversation?.contact?.phone) {
    for (const j of getPossibleJids(conversation.contact.phone)) set.add(j);
  }
  if (contact?.remote_jid && !isInstagramJid(contact.remote_jid)) {
    for (const j of getPossibleJids(contact.remote_jid)) set.add(j);
  }
  if (contact?.phone) {
    for (const j of getPossibleJids(contact.phone)) set.add(j);
  }
  return Array.from(set).filter(Boolean);
}

// Normaliza registros de chats_dashboard para formato Message do wacrm
function normalizeDbMessage(raw: any): Message {
  const isFromMe =
    raw.is_from_me === true ||
    raw.from_me === true ||
    raw.sender_type === "ai" ||
    raw.sender_type === "bot" ||
    raw.sender_type === "human" ||
    raw.sender_type === "agent" ||
    raw.sender === "human" ||
    raw.sender === "ai" ||
    raw.sender === "bot";

  const isAi =
    raw.sender_type === "ai" ||
    raw.sender_type === "bot" ||
    raw.sender === "ai" ||
    raw.sender === "bot" ||
    raw.is_ai === true;

  return {
    id: String(raw.id),
    conversation_id: raw.remote_jid,
    sender_type: isFromMe ? (isAi ? "bot" : "agent") : "customer",
    sender_id: raw.agent_id ? String(raw.agent_id) : undefined,
    content_type: raw.media_type || raw.message_type || "text",
    content_text: raw.content || "",
    media_url: raw.media_url || undefined,
    mimetype: raw.mimetype || undefined,
    file_name: raw.file_name || undefined,
    message_id: raw.message_id,
    status:
      raw.status_envio === "sent"
        ? "sent"
        : raw.status_envio === "delivered"
          ? "delivered"
          : raw.status_envio === "read"
            ? "read"
            : raw.status_envio === "error"
              ? "failed"
              : "sent",
    created_at: raw.created_at,
    base64_content: raw.base64_content,
    media_type: raw.media_type,
    transcription_provider: raw.transcription_provider || extractProviderFromMime(raw.mimetype),
    ig_context: raw.ig_context || raw.metadata?.context_type || undefined,
    metadata: raw.metadata || undefined,
    is_ai: isAi,
  } as any;
}

export function MessageThread({
  conversation,
  contact,
  messages,
  onMessagesLoaded,
  onNewMessage,
  onUpdateMessage,
  onDeleteMessage,
  onDeleteConversation,
  onStatusChange,
  onBack,
  onOpenProposal,
  onOpenWhatsappThread,
  resyncToken = 0,
  clientId,
  realtimeConnected = false,
  activeInstance = "__all__",
  contactPanelOpen = true,
  onToggleContactPanel,
  lead,
  canConfigureAiModels = false,
  impersonating = false,
}: MessageThreadProps) {
  const { session } = useClientSession();
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [retryToken, setRetryToken] = useState(0);
  const [sending, setSending] = useState(false);
  const [replyTo, setReplyTo] = useState<ReplyDraft | null>(null);
  const [composerDraft, setComposerDraft] = useState<{ text: string; seq: number } | null>(null);

  const onMessagesLoadedRef = useRef(onMessagesLoaded);
  useEffect(() => {
    onMessagesLoadedRef.current = onMessagesLoaded;
  });

  // Espelho ref do histórico atual — o polling de 2.5s usa isto em vez do
  // `messages` do closure (que congela na criação do effect e re-adiciona
  // mensagens que já chegaram via realtime, trocando identidades → re-render
  // e salto de scroll = "pisca").
  const messagesRef = useRef<Message[]>(messages);
  useEffect(() => {
    messagesRef.current = messages;
  });

  const conversationId = conversation?.id; // remoteJid
  const conversationSessionId = conversation?.session_id ?? null;
  const conversationIdRef = useRef<string | null>(conversationId);
  useEffect(() => { conversationIdRef.current = conversationId; }, [conversationId]);
  const convRef = useRef(conversation);
  convRef.current = conversation;
  const contactRef = useRef(contact);
  contactRef.current = contact;
  const hasUnread = (conversation?.unread_count ?? 0) > 0;

  // Resolve o instanceName de envio da mensagem
  const getSendInstanceName = useCallback((): string | undefined => {
    if (activeInstance && activeInstance !== "__all__") return activeInstance;
    if (conversation?.last_instance) return conversation.last_instance;
    if ((conversation as { instance_name?: string | null })?.instance_name) {
      return (conversation as { instance_name?: string | null }).instance_name || undefined;
    }
    return undefined;
  }, [activeInstance, conversation]);

  // Carrega mensagens do chats_dashboard com busca flexível de JIDs
  useEffect(() => {
    if (!conversationId || !clientId) {
      setLoadError(null);
      return;
    }
    let cancelled = false;

    (async () => {
      setLoading(true);
      setLoadError(null);
      try {
        const posiblesJids = getAllConversationJids(convRef.current, contactRef.current);
        const params = new URLSearchParams({
          jids: posiblesJids.join(","),
          conversation_id: conversationId,
          limit: "100",
        });
        if (conversationSessionId) params.set("session_id", conversationSessionId);
        const res = await fetch(`/api/inbox/messages?${params.toString()}`, { cache: "no-store" });
        const payload = await res.json().catch(() => null);

        if (cancelled) return;

        if (!res.ok || !payload?.ok) {
          const message = payload?.error || "Não foi possível carregar as mensagens.";
          console.error("Erro ao carregar mensagens do chat:", message);
          setLoadError(message);
          setLoading(false);
          return;
        }

        const data = Array.isArray(payload.rows) ? payload.rows : [];
        const normalized = [...data].reverse().map(normalizeDbMessage);
        onMessagesLoadedRef.current(normalized);
        setLoadError(null);
        setLoading(false);
      } catch (err) {
        if (!cancelled) {
          console.error("Erro ao carregar mensagens do chat:", err);
          setLoadError(err instanceof Error && err.message ? err.message : "Erro de conexão ao carregar mensagens.");
          setLoading(false);
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [conversationId, clientId, resyncToken, retryToken, conversationSessionId]);

  // Polling ultra-leve em background (2.5s) para a conversa ativa.
  // Garante atualização em tempo real mesmo se o WebSocket Realtime reconectar ou atrasar.
  useEffect(() => {
    if (!conversationId || !clientId) return;

    // Stale-guard: captura a conversa desta rodada do efeito. Um poll já em
    // voo quando o operador troca de conversa NÃO pode despejar mensagens da
    // conversa antiga na nova thread.
    const myConversationId = conversationId;

    // Fallback de polling: 2.5s quando WebSocket Realtime está desconectado,
    // 12s quando já conectado (reduz tráfego preservando consistência).
    const pollIntervalMs = realtimeConnected ? 12_000 : 2_500;
    const interval = setInterval(async () => {
      if (document.hidden) return;

      const posiblesJids = getAllConversationJids(convRef.current, contactRef.current);
      const params = new URLSearchParams({
        jids: posiblesJids.join(","),
        limit: "20",
        poll: "1",
      });
      const res = await fetch(`/api/inbox/messages?${params.toString()}`, { cache: "no-store" }).catch(() => null);
      const payload = res ? await res.json().catch(() => null) : null;
      const data = res?.ok && payload?.ok && Array.isArray(payload.rows) ? payload.rows : null;

      if (!data || data.length === 0) return;
      if (myConversationId !== conversationIdRef.current) return; // trocou de conversa no meio

      const norm = (data || []).reverse().map(normalizeDbMessage);
      const current = messagesRef.current;
      // Dedup por message_id ?? id — o envio manual otimista usa o id do
      // WhatsApp (message_id) enquanto a cópia do DB tem id próprio; dedup
      // só por id duplicava a bolha ~2.5s depois de cada envio.
      const existingKeys = new Set(current.map((m: Message) => m.message_id || m.id));
      const newMsgs = norm.filter((m: Message) => {
        const key = (m as any).message_id || m.id;
        return !existingKeys.has(key);
      });
      if (newMsgs.length === 0) return;

      const merged = [...current, ...newMsgs];
      const uniqueMap = new Map<string, Message>();
      // Mantém a PRIMEIRA ocorrência (objeto já renderizado) - preserva a
      // identidade das mensagens existentes e evita re-render dos bubbles.
      for (const m of merged) {
        const key = String((m as any).message_id || m.id);
        if (!uniqueMap.has(key)) uniqueMap.set(key, m);
      }
      const sorted = Array.from(uniqueMap.values()).sort(
        (a, b) => new Date(a.created_at).getTime() - new Date(b.created_at).getTime()
      );
      onMessagesLoadedRef.current(sorted);
    }, pollIntervalMs);

    return () => clearInterval(interval);
  }, [conversationId, clientId, realtimeConnected]);


  // Marca como lido no banco ao abrir a conversa.
  // ANTES: rodava mesmo quando contact_id era vazio → update em todas sessions
  // sem contact_id (catastrófico em clientes grandes).
  const contactId = conversation?.contact_id;
  useEffect(() => {
    if (!clientId || !contactId || !hasUnread) return;

    (async () => {
      await fetch("/api/inbox/sessions", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ contactId, unread_count: 0 }),
      }).catch(() => { });
    })();
  }, [clientId, contactId, hasUnread]);

  // Scroll automático para a última mensagem.
  //
  // BUG HISTÓRICO RESOLVIDO: o `ref` estava sendo passado para o componente
  // <ScrollArea> (Root do Base UI), mas o scroll acontece num elemento INTERNO
  // (Viewport, marcado com `data-slot="scroll-area-viewport"`). Por isso
  // `scrollRef.current.scrollTop` não fazia nada → o chat abria no meio.
  //
  // Solução: usar callback ref que captura o Viewport real. Além disso,
  // aguardamos o próximo paint (requestAnimationFrame + setTimeout duplo)
  // para garantir que o DOM está totalmente renderizado antes de scrollar.
  const scrollViewportRef = useRef<HTMLDivElement | null>(null);
  const [userIsScrolledUp, setUserIsScrolledUp] = useState(false);

  // Scroll suave ou instantâneo até o fim do histórico
  const scrollToBottom = useCallback((behavior: ScrollBehavior = "smooth") => {
    const el = scrollViewportRef.current;
    if (!el) return;
    const target = el.scrollHeight;
    requestAnimationFrame(() => {
      if (!scrollViewportRef.current) return;
      scrollViewportRef.current.scrollTo({ top: target, behavior });
    });
  }, []);

  // Monitora o evento de scroll no Viewport para detectar se o usuário rolou para cima
  const handleScroll = useCallback(() => {
    const el = scrollViewportRef.current;
    if (!el) return;
    const distanceToBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    const isUp = distanceToBottom > 150;
    setUserIsScrolledUp(isUp);
  }, []);

  // Callback ref: busca e acopla o listener de scroll no elemento Viewport do ScrollArea
  const scrollAreaRef = useCallback((node: HTMLDivElement | null) => {
    if (!node) {
      if (scrollViewportRef.current) {
        scrollViewportRef.current.removeEventListener("scroll", handleScroll);
      }
      scrollViewportRef.current = null;
      return;
    }

    const viewport = (node.querySelector('[data-slot="scroll-area-viewport"]') as HTMLDivElement | null) || node;

    if (scrollViewportRef.current !== viewport) {
      if (scrollViewportRef.current) {
        scrollViewportRef.current.removeEventListener("scroll", handleScroll);
      }
      scrollViewportRef.current = viewport;
      viewport.addEventListener("scroll", handleScroll, { passive: true });
      viewport.scrollTop = viewport.scrollHeight;
    }
  }, [handleScroll]);

  // Ao trocar de conversa -> reseta estado de scroll e desce instantaneamente pro fim
  const prevConvIdRef = useRef<string | null>(null);
  useEffect(() => {
    if (conversationId && conversationId !== prevConvIdRef.current) {
      prevConvIdRef.current = conversationId;
      setUserIsScrolledUp(false);
      scrollToBottom("auto");
    }
  }, [conversationId, scrollToBottom]);

  // Quando o histórico de mensagens atualiza (mensagens novas/polling):
  // SÓ rola pra baixo se o usuário JÁ estiver na base da conversa!
  const prevMessagesLengthRef = useRef(messages.length);
  useEffect(() => {
    const lengthChanged = messages.length !== prevMessagesLengthRef.current;
    prevMessagesLengthRef.current = messages.length;

    if (!userIsScrolledUp) {
      scrollToBottom(lengthChanged ? "smooth" : "auto");
    }
  }, [messages, userIsScrolledUp, scrollToBottom]);

  // Envio de mensagem de texto simples pelo compositor
  const handleSend = useCallback(
    async (text: string) => {
      if (!conversationId || !clientId || !text.trim()) return;

      const instName = getSendInstanceName();
      setSending(true);

      try {
        const res = await fetch("/api/send-message", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            remoteJid: conversationId,
            text,
            instanceName: instName,
          }),
        });

        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          toast.error(data.error || "Falha ao enviar mensagem via WhatsApp.");
          // Propaga pro composer preservar o rascunho sem duplicar toast no catch abaixo.
          const sendErr = new Error(data.error || "send_failed") as Error & { handled?: boolean };
          sendErr.handled = true;
          throw sendErr;
        }

        const now = new Date().toISOString();
        const optimisticMsg: Message = {
          id: data.msgId || `temp-${Date.now()}`,
          conversation_id: conversationId,
          sender_type: "agent",
          content_type: "text",
          content_text: text,
          status: "sent",
          created_at: now,
          message_id: data.msgId,
        };

        onNewMessage(optimisticMsg);
        setReplyTo(null);
        // Scroll suave pro fim pra ver a mensagem que acabou de ser enviada.
        scrollToBottom("smooth");
      } catch (err: unknown) {
        const handled = typeof err === "object" && err !== null && (err as { handled?: boolean }).handled;
        if (!handled) {
          const msg = err instanceof Error ? err.message : "erro desconhecido";
          toast.error("Erro de conexão ao enviar mensagem: " + msg);
        }
        throw err; // composer preserva o rascunho
      } finally {
        setSending(false);
      }
    },
    [conversationId, clientId, getSendInstanceName, onNewMessage, scrollToBottom]
  );

  // Envio de mensagens com mídia (Imagem, Áudio, Vídeo, Documentos)
  const handleSendMedia = useCallback(
    async (payload: SendMediaPayload): Promise<boolean> => {
      if (!conversationId || !clientId) return false;

      const instName = getSendInstanceName();
      setSending(true);

      try {
        const type = payload.kind === "document" ? "document" : payload.kind;
        const res = await fetch("/api/send-message", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            remoteJid: conversationId,
            text: payload.caption || "",
            instanceName: instName,
            media: {
              type,
              base64: payload.base64,
              fileName: payload.filename,
              mimetype: payload.mimetype,
            },
          }),
        });

        const data = await res.json().catch(() => ({}));
        if (!res.ok || data?.ok === false || data?.success === false) {
          toast.error(data.error || "Falha ao enviar arquivo via WhatsApp.");
          return false;
        }

        const isAudio = payload.kind === "audio";
        const now = new Date().toISOString();
        const resolvedMime = data.mimetype || payload.mimetype;
        const resolvedProvider = extractProviderFromMime(resolvedMime);
        const optimisticMsg: Message = {
          id: data.msgId || `temp-${Date.now()}`,
          conversation_id: conversationId,
          sender_type: "agent",
          content_type: type as any,
          content_text:
            (typeof data.content === "string" && data.content.trim())
              ? data.content
              : (isAudio ? "Áudio gravado" : (payload.caption || payload.filename || "Arquivo")),
          status: "sent",
          created_at: now,
          message_id: data.msgId,
          media_url: data.mediaUrl || payload.base64,
          base64_content: payload.base64,
          mimetype: resolvedMime,
          ...(resolvedProvider ? { transcription_provider: resolvedProvider } : {}),
        } as any;

        onNewMessage(optimisticMsg);
        toast.success(isAudio ? "Áudio enviado como mensagem de voz gravada!" : "Arquivo enviado!");
        scrollToBottom("smooth");
        return true;
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : "erro desconhecido";
        toast.error("Erro ao processar mídia: " + message);
        return false;
      } finally {
        setSending(false);
      }
    },
    [conversationId, clientId, getSendInstanceName, onNewMessage, scrollToBottom]
  );

  const handleUpdateStatus = useCallback(
    async (newStatus: ConversationStatus) => {
      if (!conversation || !clientId) return;
      try {
        // Mapeia novo status do wacrm para bot_status do painel-sdr:
        // open -> bot_paused (humano atende)
        // pending -> bot_active (ia atende)
        // closed -> closed
        const botStatus = newStatus === "open" ? "bot_paused" : (newStatus === "pending" ? "bot_active" : "closed");

        const sessionRes = await fetch("/api/inbox/sessions", {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ contactId: conversation.contact_id, bot_status: botStatus }),
        });
        const sessionJson = await sessionRes.json().catch(() => null);
        if (!sessionRes.ok || !sessionJson?.ok) {
          throw new Error(sessionJson?.error || "Falha ao atualizar status da conversa");
        }

        onStatusChange(conversation.id, newStatus);
        toast.success(`Status da conversa alterado para: ${newStatus === "open" ? "Humano (Aberto)" : (newStatus === "pending" ? "Robô (Aguardando)" : "Fechado")}`);

        // Atualiza na API de controle do agente preservando "closed" quando fechado
        const instName = getSendInstanceName();
        const action =
          botStatus === "bot_active"
            ? "resume"
            : botStatus === "closed"
              ? "close"
              : "pause";
        await fetch("/api/agent/control", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action,
            remoteJid: conversationId,
            ...(instName ? { instanceName: instName } : {}),
          }),
        }).catch(() => { });
      } catch (err: any) {
        toast.error("Erro ao alterar status: " + err.message);
      }
    },
    [conversation, clientId, onStatusChange, getSendInstanceName, conversationId]
  );

  if (!conversation) {
    return (
      <div className={cn(styles.empty, "flex h-full w-full flex-col items-center justify-center p-8 text-center")}>
        <div className={cn(styles.emptyIcon, "flex items-center justify-center rounded-2xl")}>
          <Bot className="h-8 w-8" aria-hidden="true" />
        </div>
        <h2 className="text-xl font-semibold text-foreground">Nenhuma conversa selecionada</h2>
        <p className="mt-3 max-w-sm text-sm leading-relaxed text-muted-foreground">
          Selecione um contato na lista à esquerda para visualizar o histórico de mensagens, controlar o robô de IA e gerenciar oportunidades.
        </p>
      </div>
    );
  }

  const isIgThread = isInstagramConversationClient(conversation);
  const igHandle = cleanInstagramHandleClient(
    conversation.instagram_username ||
    lead?.instagram ||
    extractInstagramPendingHandle(conversation.id),
  );
  const igWindow = isIgThread ? getInstagramWindowStatus(conversation.ig_window_expires_at) : null;
  const resolvedLeadPhone = lead?.telefone || (!isIgThread ? contact?.phone : "") || "";

  const displayName =
    contact?.name ||
    (igHandle ? `@${igHandle}` : "") ||
    contact?.phone ||
    "Desconhecido";
  const initials = displayName.replace(/^@/, "").charAt(0).toUpperCase() || "?";

  const isRealAdmin = Boolean(session?.isAdmin && !session?.impersonating);
  const canUseSitesBridge =
    isRealAdmin ||
    (!session?.impersonating &&
      (session?.features?.sites === true ||
        session?.features?.prospeccao_sites === true ||
        session?.features?.sarah_sites_closer === true));

  const handlePrefillWhatsappBridge = () => {
    const bridgeParams = {
      companyName: lead?.nome_negocio || contact?.company || displayName,
      leadPhone: resolvedLeadPhone || null,
    };
    const draft = canUseSitesBridge
      ? buildSarahBridgeDraftClient(bridgeParams)
      : buildGenericWhatsappBridgeDraftClient(bridgeParams);
    setComposerDraft((prev) => ({ text: draft, seq: (prev?.seq ?? 0) + 1 }));
    toast.success("Convite de ponte IG → WhatsApp pronto no compositor!");
  };

  const handleContinueOnWhatsapp = () => {
    if (!resolvedLeadPhone) {
      handlePrefillWhatsappBridge();
      return;
    }
    if (onOpenWhatsappThread) {
      onOpenWhatsappThread(resolvedLeadPhone, lead?.nome_negocio || displayName);
      return;
    }
    const clean = resolvedLeadPhone.replace(/\D/g, "");
    const full = clean.startsWith("55") || clean.length > 11 ? clean : `55${clean}`;
    window.location.href = `/chat?c=${encodeURIComponent(`${full}@s.whatsapp.net`)}&n=${encodeURIComponent(lead?.nome_negocio || displayName)}`;
  };

  return (
    <div className="flex h-full w-full flex-col bg-background min-w-0">
      {/* Cabeçalho do Chat */}
      <div className={cn(styles.threadHeader, "flex items-center justify-between border-b border-border bg-card shrink-0")}>
        <div className="flex items-center gap-3 min-w-0">
          {onBack && (
            <Button
              variant="ghost"
              size="icon"
              className="h-10 w-10 lg:hidden text-muted-foreground shrink-0"
              aria-label="Voltar para conversas"
              onClick={onBack}
            >
              <ArrowLeft className="h-4 w-4" />
            </Button>
          )}

          <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-muted text-sm font-medium text-foreground relative">
            {contact?.avatar_url ? (
              <img
                src={contact.avatar_url}
                alt={displayName}
                className="h-9 w-9 rounded-full object-cover"
              />
            ) : (
              initials
            )}
            {isIgThread && (
              <span
                className="absolute -top-0.5 -left-0.5 flex h-4 w-4 items-center justify-center rounded-full border border-[#5c3048] bg-[#291722] text-[#f4a8cc]"
                title="Canal Instagram DM"
              >
                <Instagram className="h-2.5 w-2.5" aria-hidden="true" />
              </span>
            )}
          </div>

          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-1.5">
              <h2 className="truncate text-sm font-semibold text-foreground">
                {displayName}
              </h2>
              {isIgThread && igHandle && (
                <a
                  href={buildInstagramOpenUrlClient(igHandle, "desktop")}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1 rounded-md border border-[#5c3048] bg-[#291722] px-1.5 py-0.5 text-[11px] font-medium text-[#f4a8cc] hover:bg-[#381f2e] transition-colors shrink-0"
                  title={`Abrir @${igHandle} no Instagram`}
                >
                  <span>@{igHandle}</span>
                  <ExternalLink className="h-2.5 w-2.5 opacity-75" aria-hidden="true" />
                </a>
              )}
              {isIgThread && igWindow && igWindow.state !== "unknown" && (
                <span
                  className={cn(
                    "inline-flex items-center gap-1 rounded-md border px-1.5 py-0.5 text-[10px] font-semibold tabular-nums shrink-0",
                    igWindow.state === "open"
                      ? "border-[#35634a] bg-[#1e3829] text-[#9ce9bc]"
                      : igWindow.state === "expiring"
                        ? "border-amber-500/40 bg-amber-500/15 text-amber-200"
                        : "border-[#465148] bg-[#252d27] text-[#c0c8c2]",
                  )}
                  title="Janela oficial de 24 horas da Meta para envio de mensagens no Instagram"
                >
                  <Clock className="h-2.5 w-2.5" aria-hidden="true" />
                  {igWindow.label}
                </span>
              )}
              {/* Ícone discreto do Google Maps (se o lead tiver localização) */}
              {lead?.maps_url && (
                <a
                  href={lead.maps_url}
                  target="_blank"
                  rel="noopener noreferrer"
                  onClick={(e) => e.stopPropagation()}
                  className="inline-flex items-center justify-center h-5 w-5 rounded-md bg-blue-500/10 text-blue-500 hover:bg-blue-500/20 hover:text-blue-600 transition-colors shrink-0"
                  title={lead.endereco || "Ver no Google Maps"}
                >
                  <MapPin className="h-3 w-3" />
                </a>
              )}
            </div>
            <p className="mt-0.5 text-xs text-muted-foreground truncate">
              {isIgThread ? "Instagram" : "Conexão"}: {conversation.last_instance || "Padrão"}
            </p>
          </div>
        </div>

        {/* Menu de Ações e Troca de Status */}
        <div className="flex items-center gap-1.5 shrink-0">
          {isIgThread && (
            resolvedLeadPhone ? (
              <DropdownMenu>
                <DropdownMenuTrigger className="inline-flex min-h-9 items-center justify-center gap-1.5 rounded-lg border border-[#35634a] bg-[#1e3829] px-2.5 text-xs font-semibold text-[#9ce9bc] hover:bg-[#274835] transition-colors cursor-pointer outline-none">
                  <MessageSquare className="h-3.5 w-3.5" aria-hidden="true" />
                  <span className="hidden sm:inline">Puxar p/ WhatsApp</span>
                  <ChevronDown className="h-3 w-3" aria-hidden="true" />
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end" className={cn(styles.portal, "border-border bg-popover w-60")}>
                  <DropdownMenuItem
                    onClick={handlePrefillWhatsappBridge}
                    className="text-xs text-popover-foreground cursor-pointer py-2"
                  >
                    <MessageSquare className="h-3.5 w-3.5 text-[#6ee7b7] mr-2 shrink-0" />
                    <span>Pré-preencher convite para WhatsApp</span>
                  </DropdownMenuItem>
                  <DropdownMenuItem
                    onClick={handleContinueOnWhatsapp}
                    className="text-xs text-popover-foreground cursor-pointer py-2"
                  >
                    <Phone className="h-3.5 w-3.5 text-[#6ee7b7] mr-2 shrink-0" />
                    <span>Abrir thread no WhatsApp</span>
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            ) : (
              <button
                type="button"
                onClick={handlePrefillWhatsappBridge}
                className="inline-flex min-h-9 items-center justify-center gap-1.5 rounded-lg border border-[#35634a] bg-[#1e3829] px-2.5 text-xs font-semibold text-[#9ce9bc] hover:bg-[#274835] transition-colors cursor-pointer"
                title="Pré-preencher convite natural pedindo o WhatsApp para continuar o atendimento"
              >
                <MessageSquare className="h-3.5 w-3.5" aria-hidden="true" />
                <span className="hidden sm:inline">Puxar p/ WhatsApp</span>
              </button>
            )
          )}
          <DropdownMenu>
            <DropdownMenuTrigger className="inline-flex items-center justify-center min-h-9 px-2.5 gap-1.5 text-xs font-medium rounded-lg border border-border bg-muted text-foreground hover:bg-muted/80 transition-colors outline-none cursor-pointer">
              {conversation.status === "open" ? (
                <>
                  <CheckCircle2 className="h-3.5 w-3.5 text-emerald-500" />
                  <span>Humano (Aberto)</span>
                </>
              ) : conversation.status === "pending" ? (
                <>
                  <Clock className="h-3.5 w-3.5 text-amber-500" />
                  <span>Aguardando Robô</span>
                </>
              ) : (
                <>
                  <XCircle className="h-3.5 w-3.5 text-muted-foreground" />
                  <span>Fechado</span>
                </>
              )}
            </DropdownMenuTrigger>

            <DropdownMenuContent align="end" className={cn(styles.portal, "border-border bg-popover")}>
              <DropdownMenuItem
                onClick={() => handleUpdateStatus("open")}
                className="text-xs text-popover-foreground cursor-pointer"
              >
                <CheckCircle2 className="h-3.5 w-3.5 text-emerald-500 mr-2" />
                Marcar como Humano (Aberto)
              </DropdownMenuItem>
              <DropdownMenuItem
                onClick={() => handleUpdateStatus("pending")}
                className="text-xs text-popover-foreground cursor-pointer"
              >
                <Clock className="h-3.5 w-3.5 text-amber-500 mr-2" />
                Marcar como Aguardando Robô
              </DropdownMenuItem>
              <DropdownMenuItem
                onClick={() => handleUpdateStatus("closed")}
                className="text-xs text-popover-foreground cursor-pointer"
              >
                <XCircle className="h-3.5 w-3.5 text-muted-foreground mr-2" />
                Marcar como Fechado
              </DropdownMenuItem>
              {onDeleteConversation && (
                <DropdownMenuItem
                  onClick={async () => {
                    const confirmed = await confirmAction({
                      title: "Apagar conversa",
                      description: "Apagar esta conversa? Todas as mensagens serão removidas do painel.",
                      confirmLabel: "Apagar",
                      variant: "destructive",
                    });
                    if (confirmed) {
                      onDeleteConversation();
                    }
                  }}
                  className="text-xs text-destructive focus:text-destructive focus:bg-destructive/10 cursor-pointer"
                >
                  <Trash2 className="h-3.5 w-3.5 mr-2" />
                  Apagar conversa
                </DropdownMenuItem>
              )}
            </DropdownMenuContent>
          </DropdownMenu>

          {onToggleContactPanel && (
            <Button
              variant="ghost"
              size="icon"
              className="h-9 w-9 text-muted-foreground hover:text-foreground hidden lg:flex"
              onClick={onToggleContactPanel}
              aria-label={contactPanelOpen ? "Ocultar detalhes do contato" : "Exibir detalhes do contato"}
              aria-expanded={contactPanelOpen}
              aria-controls="chat-contact-details"
              title={contactPanelOpen ? "Ocultar detalhes do contato" : "Exibir detalhes do contato"}
            >
              {contactPanelOpen ? (
                <PanelRightClose className="h-4 w-4" />
              ) : (
                <PanelRightOpen className="h-4 w-4" />
              )}
            </Button>
          )}
        </div>
      </div>

      {/* Banner de Controle de IA */}
      <AiThreadBanner
        conversationId={conversation.id}
        botStatus={conversation.bot_status || (conversation.status === "pending" ? "bot_active" : conversation.status === "closed" ? "closed" : "bot_paused")}
        resumeAt={conversation.resume_at || null}
        pausedBy={conversation.paused_by || null}
        pauseReason={conversation.pause_reason || null}
        instanceName={getSendInstanceName() || ""}
        onChange={(patch) => {
          onStatusChange(
            conversation.id,
            patch.bot_status === "bot_active" ? "pending" : "open",
            { bot_status: patch.bot_status, resume_at: patch.resume_at }
          );
        }}
      />

      {/* Área de Histórico das Mensagens */}
      <div className={cn(styles.history, "flex-1 overflow-hidden relative")}>
        <ScrollArea ref={scrollAreaRef} className={cn(styles.historyScroll, "h-full")}>
          {loading && messages.length === 0 ? (
            <div className="flex items-center justify-center py-12">
              <div className="h-5 w-5 animate-spin rounded-full border-2 border-primary border-t-transparent" />
            </div>
          ) : loadError && messages.length === 0 ? (
            <div role="alert" className="flex flex-col items-center justify-center gap-3 py-16 px-4 text-center">
              <p className="text-sm font-medium text-foreground">Não foi possível carregar as mensagens.</p>
              <p className="text-xs text-muted-foreground max-w-sm">{loadError}</p>
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => setRetryToken((t) => t + 1)}
              >
                Tentar novamente
              </Button>
            </div>
          ) : messages.length === 0 ? (
            <div className="flex flex-col items-center justify-center py-16 text-center">
              <p className="text-xs text-muted-foreground">Nenhuma mensagem neste chat.</p>
              <p className="text-xs text-muted-foreground mt-2">Envie uma mensagem abaixo para iniciar a conversa.</p>
            </div>
          ) : (
            <div className="flex flex-col space-y-3 max-w-4xl mx-auto w-full">
              {loadError && (
                <div role="alert" className="flex items-center justify-between gap-2 rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-foreground">
                  <span>{loadError}</span>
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
              {messages.map((msg) => (
                <MessageBubble
                  onDelete={onDeleteMessage ? () => onDeleteMessage(msg.id) : undefined}
                  key={msg.id}
                  message={msg}
                  currentUserId={clientId || undefined}
                />
              ))}
            </div>
          )}
        </ScrollArea>

        {/* Botão Flutuante Estilo WhatsApp para Voltar à Última Mensagem */}
        {userIsScrolledUp && (
          <button
            onClick={() => {
              setUserIsScrolledUp(false);
              scrollToBottom("smooth");
            }}
            className="absolute bottom-4 right-6 flex h-10 w-10 items-center justify-center rounded-full bg-card text-foreground border border-border shadow-lg hover:bg-muted transition-colors cursor-pointer z-10"
            aria-label="Ir para a mensagem mais recente"
            title="Ir para a mensagem mais recente"
          >
            <ChevronDown className="h-4 w-4 text-primary" />
          </button>
        )}
      </div>

      {/* Compositor de Mensagens (Trap #13 corrigido: passa conversationId, canal e janela 24h) */}
      <MessageComposer
        conversationId={conversation.id}
        sessionId={conversation.session_id ?? null}
        canConfigureAiModels={canConfigureAiModels}
        impersonating={impersonating}
        channel={isIgThread ? "instagram" : "whatsapp"}
        igWindowExpiresAt={conversation.ig_window_expires_at ?? null}
        igUsername={igHandle || null}
        leadPhone={resolvedLeadPhone || null}
        onContinueWhatsapp={handleContinueOnWhatsapp}
        onOpenProposal={onOpenProposal}
        prefillDraft={composerDraft}
        onSend={handleSend}
        onSendMedia={handleSendMedia}
        sending={sending}
        replyTo={replyTo}
        onCancelReply={() => setReplyTo(null)}
      />
    </div>
  );
}
