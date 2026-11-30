"use client";

import { Suspense, useEffect, useState, useRef, useCallback } from "react";
import { Header } from "@/components/layout/header";
import { useClientSession } from "@/lib/use-session";
import { useRealtime } from "@/hooks/use-realtime";
import { normalizeConversation, sortConversationsByLastMessage, isSameJid, formatLastMessagePreview } from "@/lib/inbox/conversations";
import { ConversationList } from "@/components/inbox/conversation-list";
import { MessageThread } from "@/components/inbox/message-thread";
import { ContactSidebar } from "@/components/inbox/contact-sidebar";
import { ProposalGeneratorDrawer } from "@/components/proposals/proposal-generator-drawer";
import type { Conversation, Message, Contact, ConversationStatus } from "@/types";
import { cn } from "@/lib/utils";
import { Wifi, WifiOff, RefreshCw, Layers, Bot } from "lucide-react";
import { useSearchParams, useRouter } from "next/navigation";
import { toast } from "sonner";
import styles from "@/components/inbox/inbox.module.css";

function ChatPageContent() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const deepLinkConvId = searchParams.get("c");
  const deepLinkName = searchParams.get("n") || "";
  const deepLinkInstance = searchParams.get("i") || "";
  const deepLinkFilter = searchParams.get("filter") === "x1" ? "x1_queue" : "all";

  const { clientId, loading: sessionLoading } = useClientSession();

  // Estados de conexÃ£o/instÃ¢ncias e Agentes de IA
  const [instances, setInstances] = useState<any[]>([]);
  const [activeInstance, setActiveInstance] = useState<string>("__all__");
  const [aiAgents, setAiAgents] = useState<{ id: number | string; name: string }[]>([]);
  const [activeAgentId, setActiveAgentId] = useState<string>("__all__");
  const [whatsappConnected, setWhatsappConnected] = useState<boolean | null>(null);

  // Estados do Chat Inbox
  const [conversations, setConversations] = useState<Conversation[]>([]);
  const [activeConversation, setActiveConversation] = useState<Conversation | null>(null);
  const [activeContact, setActiveContact] = useState<Contact | null>(null);
  const [activeLead, setActiveLead] = useState<{
    id?: string | number;
    nome_negocio?: string;
    telefone?: string;
    remoteJid?: string;
    maps_url?: string;
    lat?: number;
    lng?: number;
    endereco?: string;
  } | null>(null);
  const [messages, setMessages] = useState<Message[]>([]);
  const [resyncToken, setResyncToken] = useState(0);
  const [proposalDrawerOpen, setProposalDrawerOpen] = useState(false);

  // ConfiguraÃ§Ãµes do layout desktop/mobile
  const [contactPanelOpen, setContactPanelOpen] = useState(true);

  const handleToggleContactPanel = useCallback(() => {
    setContactPanelOpen((prev) => !prev);
  }, []);

  const autoSelectedForDeepLinkRef = useRef<string | null>(null);
  const activeConvRef = useRef<Conversation | null>(null);
  const visibilityDebounceRef = useRef<NodeJS.Timeout | null>(null);
  useEffect(() => {
    activeConvRef.current = activeConversation;
  }, [activeConversation]);

  // 1. Carrega as instÃ¢ncias (channel_connections) e Agentes de IA (agent_settings) do SDR
  // Roda uma ÃšNICA vez por clientId â€” agentes/instÃ¢ncias raramente mudam durante
  // a sessÃ£o. O botÃ£o manual de refresh (resyncToken) dispara sÃ³ o reload de
  // conversas/mensagens, evitando travamento do chat a cada troca de aba.
  const instancesLoadedRef = useRef(false);
  useEffect(() => {
    if (!clientId) return;
    if (instancesLoadedRef.current) return;
    instancesLoadedRef.current = true;
    
    async function loadChannelConnectionsAndAgents() {
      try {
        const res = await fetch("/api/instances?include_agents=1&scope=tenant&rebind=1", {
          cache: "no-store",
        });
        const data = await res.json().catch(() => null);
        if (!res.ok || !data?.ok) return;

        const conns = Array.isArray(data.instances) ? data.instances : [];
        setInstances(conns);
        const hasConnected = conns.some(
          (inst: { status?: string | null }) =>
            inst.status === "open" || inst.status === "CONNECTED" || inst.status === "connected"
        );
        setWhatsappConnected(hasConnected || conns.length > 0);

        if (Array.isArray(data.agents)) {
          setAiAgents(data.agents);
        }
      } catch {
        // Não-fatal — falha transitória de rede não trava o chat
      }
    }
    loadChannelConnectionsAndAgents();
  }, [clientId]);

  // 2. Realtime Event Handlers
  // ObservaÃ§Ã£o: o hook use-realtime.ts jÃ¡ normaliza o sender_type pra
  // "bot" | "customer" | "agent". NÃ£o duplicar a lÃ³gica aqui.
  const handleMessageEvent = useCallback(
    (event: any) => {
      const msg = event.new;
      if (!msg) return;

      const currentActive = activeConvRef.current;

      // Sender final: prioriza o que veio do realtime mapeado; cai pra "customer".
      const senderType: "bot" | "customer" | "agent" =
        msg.sender_type === "bot" ? "bot"
        : msg.sender_type === "agent" ? "agent"
        : msg.sender_type === "human" ? "agent"
        : "customer";

      // FIX multi-tenant: RLS desligada → realtime pode entregar INSERT/UPDATEs de outros tenants.
      if ((msg as any).client_id && clientId && (msg as any).client_id !== clientId) return;

      if (event.eventType === "INSERT") {
        if (currentActive && isSameJid(msg.remote_jid, currentActive.id)) {
          setMessages((prev) => {
            // Deduplicação: otimista + webhook podem chegar na mesma msg.
            // Se já existe (otimista), mas o evento do banco trouxe transcrição ou media_url/mimetype, enriquece a mensagem existente.
            const existingIdx = prev.findIndex((m) =>
              m.id === String(msg.id) ||
              (m.message_id && msg.message_id && m.message_id === msg.message_id)
            );
            if (existingIdx !== -1) {
              const incomingText = msg.content || msg.content_text || "";
              const existingMsg = prev[existingIdx];
              const shouldUpdateText = incomingText.startsWith("🎤") && !String(existingMsg.content_text || "").startsWith("🎤");
              if (!shouldUpdateText && !msg.media_url && !(msg as any).mimetype) return prev;
              return prev.map((m, idx) =>
                idx === existingIdx
                  ? ({
                      ...m,
                      content_text: shouldUpdateText ? incomingText : (m.content_text || incomingText),
                      media_url: msg.media_url || m.media_url,
                      mimetype: (msg as any).mimetype || (m as any).mimetype,
                    } as any)
                  : m
              );
            }
            return [...prev, {
              id: String(msg.id),
              message_id: msg.message_id,
              conversation_id: msg.remote_jid,
              sender_type: senderType,
              content_type: msg.media_type || msg.message_type || "text",
              content_text: msg.content || msg.content_text || "",
              media_url: msg.media_url,
              mimetype: (msg as any).mimetype,
              status: msg.status_envio || msg.status || "sent",
              created_at: msg.created_at,
              is_ai: senderType === "bot"
            } as any];
          });
        }

        // Atualiza a última mensagem da conversa no card lateral E reordena
        // a lista (igual WhatsApp: conversa com nova mensagem sobe pro topo).
        setConversations((prev) =>
          sortConversationsByLastMessage(
            prev.map((c) => {
              if (!isSameJid(c.id, msg.remote_jid)) return c;
              const isCurrent = currentActive && isSameJid(currentActive.id, msg.remote_jid);
              const preview = formatLastMessagePreview(
                msg.content || msg.content_text,
                msg.media_type || msg.message_type || (msg.media_url ? "image" : undefined)
              ) || c.last_message_text;
              return {
                ...c,
                last_message_text: preview,
                last_message_at: msg.created_at || c.last_message_at,
                unread_count: isCurrent ? 0 : c.unread_count + (senderType === "customer" ? 1 : 0),
                is_synthetic: false,
              };
            })
          )
        );
      } else if (event.eventType === "UPDATE") {
        // Update de status (sent → delivered → read) ou enriquecimento de mídia.
        if (currentActive && isSameJid(msg.remote_jid, currentActive.id)) {
          setMessages((prev) =>
            prev.map((m) => {
              if (m.id !== String(msg.id) && (!m.message_id || !msg.message_id || m.message_id !== msg.message_id)) return m;
              return {
                ...m,
                status: msg.status_envio || msg.status || m.status,
                content_text: msg.content || m.content_text,
                media_url: msg.media_url || m.media_url,
                mimetype: (msg as any).mimetype || (m as any).mimetype,
                content_type: msg.media_type || msg.message_type || m.content_type,
              } as any;
            })
          );
        }
      }
    },
    [clientId]
  );

  const handleConversationEvent = useCallback(
    (event: any) => {
      const rawSession = event.new;
      if (!rawSession) return;

      const updated = normalizeConversation(rawSession);
      const currentActive = activeConvRef.current;

      // FIX multi-tenant: session de OUTRO cliente nunca sobrescreve a lista
      // (antes o branch "exists" aplicava unread/bot_status alheios).
      if (rawSession.client_id && clientId && rawSession.client_id !== clientId) return;

      setConversations((prev: Conversation[]) => {
        const exists = prev.some((c) => isSameJid(c.id, updated.id));
        if (exists) {
          return sortConversationsByLastMessage(
            prev.map((c) =>
              isSameJid(c.id, updated.id)
                ? {
                    ...c,
                    ...updated,
                    last_message_text: updated.last_message_text || c.last_message_text,
                    unread_count: currentActive && isSameJid(currentActive.id, updated.id) ? 0 : updated.unread_count,
                  }
                : c
            )
          );
        } else {
          if (rawSession.client_id === clientId) {
            return sortConversationsByLastMessage([updated, ...prev]);
          }
          return prev;
        }
      });

      if (currentActive && isSameJid(updated.id, currentActive.id)) {
        setActiveConversation((prev: Conversation | null) => (prev ? { ...prev, ...updated } : prev));
      }
    },
    [clientId]
  );

  const { isConnected } = useRealtime({
    channelName: "painel-sdr-inbox-realtime",
    clientId,
    onMessageEvent: handleMessageEvent,
    onConversationEvent: handleConversationEvent,
    enabled: !!clientId,
  });

  // ANTES: visibilitychange disparava resyncToken a cada foco na aba â†’ recarregava
  // TODAS as queries (instances, agents, sessions, msgs) â†’ chat piscava / travava.
  // AGORA: debounce de 800ms + sÃ³ dispara se a aba ficou fora por >30s.
  // Realtime (Supabase) jÃ¡ entrega novidades instantaneamente â€” refresh manual
  // via botÃ£o continua disponÃ­vel para o usuÃ¡rio.
  const lastBlurRef = useRef<number | null>(null);
  useEffect(() => {
    const handleVisibility = () => {
      const now = Date.now();
      if (document.visibilityState === "hidden") {
        lastBlurRef.current = now;
        return;
      }
      // VisÃ­vel de novo: sÃ³ refresh se ficou fora por >30s (evita microflickers
      // quando o usuÃ¡rio sÃ³ dÃ¡ alt-tab rapidamente).
      const wasAway = lastBlurRef.current && now - lastBlurRef.current > 30_000;
      lastBlurRef.current = null;
      if (!wasAway) return;

      // Debounce: se o usuÃ¡rio trocar de aba rapidamente, sÃ³ dispara 1x.
      if (visibilityDebounceRef.current) clearTimeout(visibilityDebounceRef.current);
      visibilityDebounceRef.current = setTimeout(() => {
        setResyncToken((n) => n + 1);
      }, 800);
    };
    document.addEventListener("visibilitychange", handleVisibility);
    return () => {
      document.removeEventListener("visibilitychange", handleVisibility);
      if (visibilityDebounceRef.current) clearTimeout(visibilityDebounceRef.current);
    };
  }, []);

  const handleConversationsLoaded = useCallback(
    (loaded: Conversation[]) => {
      setConversations((prev) => {
        if (prev.length === 0) return loaded;

        const prevByDigits = new Map<string, Conversation>();
        for (const c of prev) prevByDigits.set(c.id.replace(/\D/g, "") || c.id, c);

        const merged = loaded.map((c) => {
          const existing = prevByDigits.get(c.id.replace(/\D/g, "") || c.id);
          if (!existing) return c;
          const existingTime = new Date(existing.last_message_at || existing.updated_at || existing.created_at || 0).getTime();
          const loadedTime = new Date(c.last_message_at || c.updated_at || c.created_at || 0).getTime();
          
          // Preserva o avatar mais recente entre loaded e existing
          const avatarUrl = c.contact?.avatar_url || existing.contact?.avatar_url;
          const contact = (c.contact || existing.contact)
            ? { ...(c.contact || existing.contact), avatar_url: avatarUrl } as any
            : undefined;

          if (existingTime > loadedTime) {
            return {
              ...c,
              contact,
              last_message_at: existing.last_message_at,
              last_message_text: existing.last_message_text || c.last_message_text,
            };
          }
          return {
            ...c,
            last_message_text: c.last_message_text || existing.last_message_text,
            contact,
          };
        });

        return sortConversationsByLastMessage(merged);
      });
      
      if (deepLinkConvId && autoSelectedForDeepLinkRef.current !== deepLinkConvId) {
        autoSelectedForDeepLinkRef.current = deepLinkConvId;
        if (activeConversation?.id === deepLinkConvId) return;

        const match = loaded.find((c) => c.id === deepLinkConvId || isSameJid(c.id, deepLinkConvId));
        if (match) {
          setActiveConversation(match);
          setActiveContact(match.contact ?? null);
          setMessages([]);
        } else {
          // Lead sem conversa prÃ©via: cria uma conversa transitÃ³ria local.
          // Mensagens carregam por JID; o primeiro envio via /api/send-message
          // persiste contato + session no banco (find-or-create).
          const digits = deepLinkConvId.replace(/\D/g, "");
          const now = new Date().toISOString();
          const transient: Conversation = {
            id: deepLinkConvId,
            user_id: clientId || "",
            contact_id: "",
            status: "open",
            unread_count: 0,
            created_at: now,
            updated_at: now,
            instance_name: deepLinkInstance || undefined,
            last_instance: deepLinkInstance || undefined,
            contact: {
              id: "",
              user_id: clientId || "",
              account_id: clientId || "",
              phone: digits,
              name: deepLinkName || digits || "Sem Nome",
              company: deepLinkName || "",
              remote_jid: deepLinkConvId,
              created_at: now,
              updated_at: now,
              tags: [],
            },
          };
          setConversations((prev) =>
            prev.some((c) => isSameJid(c.id, transient.id)) ? prev : sortConversationsByLastMessage([transient, ...prev])
          );
          setActiveConversation(transient);
          setActiveContact(transient.contact ?? null);
          setMessages([]);
        }
      }
    },
    [deepLinkConvId, deepLinkName, deepLinkInstance, activeConversation?.id, clientId]
  );

  const handleSelectConversation = useCallback(
    (conv: Conversation) => {
      if (activeConversation?.id === conv.id) return;
      setActiveConversation(conv);
      setActiveContact(conv.contact ?? null);
      setMessages([]);

      setConversations((prev) => {
        const exists = prev.some((c) => isSameJid(c.id, conv.id) || c.id === conv.id);
        if (exists) {
          return prev.map((c) => (c.id === conv.id || isSameJid(c.id, conv.id) ? { ...c, unread_count: 0 } : c));
        }
        return [conv, ...prev];
      });

      autoSelectedForDeepLinkRef.current = conv.id;
      router.replace(`/chat?c=${conv.id}`, { scroll: false });
    },
    [activeConversation?.id, router]
  );

  const handleCloseConversation = useCallback(() => {
    setActiveConversation(null);
    setActiveContact(null);
    setActiveLead(null);
    setMessages([]);
    autoSelectedForDeepLinkRef.current = null;
    router.replace("/chat", { scroll: false });
  }, [router]);

  // Busca dados do lead quando o contato ativo mudar
  useEffect(() => {
    if (!activeContact || !clientId) {
      setActiveLead(null);
      return;
    }

    async function fetchLead() {
      try {
        const phoneClean = activeContact?.phone ? activeContact.phone.replace(/\D/g, "") : "";

        if (!phoneClean || phoneClean.length < 8) {
          setActiveLead(null);
          return;
        }

        const res = await fetch(`/api/leads/lookup?phone=${encodeURIComponent(phoneClean)}`, {
          cache: "no-store",
        });
        const data = await res.json().catch(() => null);
        if (!res.ok || !data?.ok) {
          setActiveLead(null);
          return;
        }
        const leadData = data.lead || null;

        console.log('[Maps] Resultado:', leadData?.nome_negocio, leadData?.maps_url ? '✅ HAS MAPS' : '❌ NO MAPS');
        setActiveLead(leadData);
      } catch (err) {
        console.error('[Maps] Erro:', err);
        setActiveLead(null);
      }
    }

    fetchLead();
  }, [activeContact, clientId]);

  const handleMessagesLoaded = useCallback((loaded: Message[]) => {
    setMessages((prev) => {
      if (prev.length === 0) return loaded;
      // Preserva a identidade dos objetos que nÃ£o mudaram â€” evita re-render
      // (e "pisca") de todos os bubbles quando um resync/poll recarrega o
      // histÃ³rico com dados idÃªnticos.
      const prevById = new Map(prev.map((m) => [m.id, m]));
      return loaded.map((m) => {
        const old = prevById.get(m.id);
        if (
          old &&
          old.content_text === m.content_text &&
          old.status === m.status &&
          old.media_url === m.media_url &&
          old.content_type === m.content_type
        ) {
          return old;
        }
        return m;
      });
    });
  }, []);

  const handleNewMessage = useCallback((msg: Message) => {
    setMessages((prev) => {
      if (prev.some((m) => m.id === msg.id)) return prev;
      return [...prev, msg];
    });

    // Atualiza o texto da última mensagem no card do contato E reordena
    // a lista (conversa que recebeu mensagem do agente sobe pro topo).
    setConversations((prev) =>
      sortConversationsByLastMessage(
        prev.map((c) =>
          c.id === msg.conversation_id || isSameJid(c.id, msg.conversation_id)
            ? {
                ...c,
                last_message_text: msg.content_text || c.last_message_text,
                last_message_at: msg.created_at,
                is_synthetic: false,
              }
            : c
        )
      )
    );
  }, []);

  const handleUpdateMessage = useCallback((id: string, updates: Partial<Message>) => {
    setMessages((prev) => prev.map((m) => (m.id === id ? { ...m, ...updates } : m)));
  }, []);

  const handleDeleteMessage = useCallback(async (messageId: string) => {
    // Otimista: remove da UI imediatamente
    setMessages((prev) => prev.filter((m) => String(m.id) !== String(messageId)));

    try {
      const res = await fetch("/api/chat/messages", {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ messageIds: [String(messageId)] }),
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.error || `HTTP ${res.status}`);
      }
      // Atualiza Ãºltima mensagem da conversa na sidebar
      setConversations((prev) =>
        prev.map((c) =>
          c.id === activeConversation?.id
            ? {
                ...c,
                last_message_text: "",
                last_message_at: new Date().toISOString(),
              }
            : c
        )
      );
    } catch (err) {
      console.error("[chat] delete message error:", err);
      alert("Falha ao deletar mensagem: " + (err as Error).message);
      // Revert: forÃ§a reload das mensagens
      setResyncToken((t) => t + 1);
    }
  }, [activeConversation]);

  const handleDeleteConversation = useCallback(async (conversationId: string) => {
    // 1. Remove da lista de conversas da barra lateral imediatamente
    setConversations((prev) =>
      prev.filter(
        (c) =>
          !isSameJid(c.id, conversationId) &&
          c.id !== conversationId &&
          c.session_id !== conversationId &&
          c.contact_id !== conversationId
      )
    );

    // 2. Se a conversa aberta for a conversa deletada, limpa a tela e sai da conversa (estilo WhatsApp)
    const isCurrentActive =
      activeConversation &&
      (isSameJid(activeConversation.id, conversationId) ||
        activeConversation.id === conversationId ||
        activeConversation.session_id === conversationId ||
        activeConversation.contact_id === conversationId);

    if (isCurrentActive) {
      setActiveConversation(null);
      setActiveContact(null);
      setMessages([]);
      autoSelectedForDeepLinkRef.current = null;
      router.replace("/chat", { scroll: false });
    }

    try {
      const res = await fetch("/api/chat/messages", {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ conversationId, clientId }),
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.error || `HTTP ${res.status}`);
      }
      toast.success("Conversa excluÃ­da com sucesso!");
    } catch (err: any) {
      console.error("[chat] delete conversation error:", err);
      toast.error("Falha ao apagar conversa: " + err.message);
      // Reverte apenas se houve erro real no servidor
      setResyncToken((t) => t + 1);
    }
  }, [activeConversation, clientId, router]);

  const handleStatusChange = useCallback(
    (conversationId: string, status: ConversationStatus, extra?: { bot_status?: string; resume_at?: string | null }) => {
      const patch = {
        status,
        ...(extra?.bot_status ? { bot_status: extra.bot_status } : {}),
        ...(extra?.resume_at !== undefined ? { resume_at: extra.resume_at } : {}),
      };
      setConversations((prev) =>
        prev.map((c) =>
          c.id === conversationId || isSameJid(c.id, conversationId) || c.session_id === conversationId ? { ...c, ...patch } : c
        )
      );
      if (activeConversation && (activeConversation.id === conversationId || isSameJid(activeConversation.id, conversationId) || activeConversation.session_id === conversationId)) {
        setActiveConversation((prev: Conversation | null) => (prev ? { ...prev, ...patch } : prev));
      }
    },
    [activeConversation]
  );

  // Escuta eventos globais de pausa/snooze (ex: áudio enviado pelo sidebar ou mensagem rápida)
  // para atualizar otimisticamente a conversa ativa e o banner de IA sem depender de round-trip.
  useEffect(() => {
    const handleSnoozed = (e: any) => {
      const { remoteJid, durationMinutes = 60 } = e.detail || {};
      if (!remoteJid) return;
      const resumeAt = new Date(Date.now() + durationMinutes * 60 * 1000).toISOString();
      handleStatusChange(remoteJid, "open", { bot_status: "human_takeover", resume_at: resumeAt });
    };
    const handleReload = () => {
      setResyncToken((n) => n + 1);
    };
    const handleOpenProposal = () => {
      if (activeConvRef.current) {
        setProposalDrawerOpen(true);
      }
    };
    window.addEventListener("agent-session-snoozed", handleSnoozed);
    window.addEventListener("chat-reload-messages", handleReload);
    window.addEventListener("open-proposal-studio", handleOpenProposal);
    return () => {
      window.removeEventListener("agent-session-snoozed", handleSnoozed);
      window.removeEventListener("chat-reload-messages", handleReload);
      window.removeEventListener("open-proposal-studio", handleOpenProposal);
    };
  }, [handleStatusChange]);

  const handleSendProposalInChat = useCallback(
    async (text: string) => {
      const conv = activeConvRef.current;
      if (!conv || !clientId) {
        throw new Error("Selecione uma conversa antes de enviar a proposta.");
      }
      const instanceName =
        activeInstance && activeInstance !== "__all__"
          ? activeInstance
          : conv.last_instance || conv.instance_name || "sdr";

      const res = await fetch("/api/send-message", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          remoteJid: conv.id,
          text,
          instanceName,
        }),
      });
      const data = (await res.json().catch(() => ({}))) as { msgId?: string; error?: string };
      if (!res.ok) {
        throw new Error(data.error || "Falha ao enviar proposta no WhatsApp.");
      }
      handleNewMessage({
        id: data.msgId || `prop-${Date.now()}`,
        conversation_id: conv.id,
        sender_type: "agent",
        content_type: "text",
        content_text: text,
        status: "sent",
        created_at: new Date().toISOString(),
        message_id: data.msgId,
      });
    },
    [clientId, activeInstance, handleNewMessage],
  );

  const handleContactUpdate = useCallback(
    (updatedContact: Contact) => {
      setActiveContact(updatedContact);
      setConversations((prev) =>
        prev.map((c) => (c.contact?.id === updatedContact.id ? { ...c, contact: updatedContact } : c))
      );
    },
    []
  );

  const hasActiveConv = !!activeConversation;

  if (sessionLoading) {
    return (
      <div className={cn(styles.surface, "flex h-full items-center justify-center bg-background")}>
        <div className="flex flex-col items-center gap-2">
          <RefreshCw className="h-8 w-8 animate-spin text-primary" />
          <p className="text-sm text-muted-foreground font-medium">Carregando painel de conversas...</p>
        </div>
      </div>
    );
  }

  return (
    <div className={cn(styles.surface, styles.page, "flex flex-col overflow-hidden")}>
      <Header />

      {/* Seletor Global de InstÃ¢ncias e Agentes de IA no Topo do Chat */}
      <div className={styles.toolbar}>
        <div className={styles.filters}>
          <div className={styles.filter}>
            <Layers className="h-4 w-4 shrink-0" aria-hidden="true" />
            <label htmlFor="chat-connection">Conexão WhatsApp</label>
            <select
              id="chat-connection"
              value={activeInstance}
              onChange={(e) => setActiveInstance(e.target.value)}
            >
              <option value="__all__">Todas as conexões</option>
              {instances.map((inst) => (
                <option key={inst.id} value={inst.instance_name}>
                  {inst.instance_name} — {inst.status === "open" || inst.status === "CONNECTED" || inst.status === "connected" ? "Conectado" : "Desconectado"}
                </option>
              ))}
            </select>
          </div>

          <div className={styles.filter}>
            <Bot className="h-4 w-4 shrink-0" aria-hidden="true" />
            <label htmlFor="chat-agent">Agente de IA</label>
            <select
              id="chat-agent"
              value={activeAgentId}
              onChange={(e) => setActiveAgentId(e.target.value)}
            >
              <option value="__all__">Todos os agentes</option>
              {aiAgents.map((ag) => (
                <option key={ag.id} value={String(ag.id)}>
                  {ag.name}
                </option>
              ))}
            </select>
          </div>
        </div>

        {/* Status de ConexÃ£o Geral */}
        <div className={styles.health}>
          {whatsappConnected ? (
            <div className="inline-flex items-center gap-1.5 rounded-full bg-emerald-500/10 px-2.5 py-0.5 text-xs font-medium text-emerald-300">
              <Wifi className="h-3 w-3" />
              WhatsApp conectado
            </div>
          ) : (
            <div className="inline-flex items-center gap-1.5 rounded-full bg-amber-500/10 px-2.5 py-0.5 text-xs font-medium text-amber-300">
              <WifiOff className="h-3 w-3" />
              WhatsApp Desconectado
            </div>
          )}
          
          <button
            onClick={() => setResyncToken((n) => n + 1)}
            className={styles.iconButton}
            aria-label="Sincronizar conversas"
            title="Sincronizar conversas"
          >
            <RefreshCw className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>

      {/* Ãrea Principal de Layout Grid Inbox */}
      <div className="flex flex-1 overflow-hidden relative">
        {/* Painel Esquerdo: Lista de Conversas */}
        <div
          className={cn(
            "h-full min-w-0 flex-1 lg:flex-none",
            hasActiveConv ? "hidden lg:flex" : "flex"
          )}
        >
          <ConversationList
            activeConversationId={activeConversation?.id ?? null}
            onSelect={handleSelectConversation}
            conversations={conversations}
            onConversationsLoaded={handleConversationsLoaded}
            onDeleteConversation={handleDeleteConversation}
            resyncToken={resyncToken}
            clientId={clientId}
            activeInstance={activeInstance}
            activeAgentId={activeAgentId}
            instances={instances}
            initialFilter={deepLinkFilter}
          />
        </div>

        {/* Painel Central: Thread do Chat */}
        <div
          className={cn(
            "h-full min-w-0 flex-1 lg:flex",
            hasActiveConv ? "flex" : "hidden lg:flex"
          )}
        >
          <MessageThread
            conversation={activeConversation}
            contact={activeContact}
            messages={messages}
            onMessagesLoaded={handleMessagesLoaded}
            onNewMessage={handleNewMessage}
            onUpdateMessage={handleUpdateMessage}
            onDeleteMessage={handleDeleteMessage}
            onDeleteConversation={() => activeConversation && handleDeleteConversation(activeConversation.id)}
            onStatusChange={handleStatusChange}
            onBack={handleCloseConversation}
            resyncToken={resyncToken}
            clientId={clientId}
            realtimeConnected={isConnected}
            activeInstance={activeInstance}
            contactPanelOpen={contactPanelOpen}
            onToggleContactPanel={handleToggleContactPanel}
            lead={activeLead}
          />
        </div>

        {/* Painel Direito: Detalhes CRM do Contato */}
        {contactPanelOpen && activeConversation && (
          <div className="hidden lg:block h-full shrink-0">
            <ContactSidebar
              contact={activeContact}
              clientId={clientId}
              aiAgents={aiAgents}
              onContactUpdate={handleContactUpdate}
              sessionId={activeConversation.session_id}
              instanceName={activeConversation.instance_name || activeConversation.last_instance || undefined}
            />
          </div>
        )}
      </div>

      <ProposalGeneratorDrawer
        open={proposalDrawerOpen && !!activeConversation}
        onOpenChange={setProposalDrawerOpen}
        lead={
          activeConversation
            ? {
                leadId: activeLead?.id ?? null,
                remoteJid: activeConversation.id,
                contactName: activeContact?.name || "",
                companyName: activeLead?.nome_negocio || activeContact?.company || activeContact?.name || "",
                phone: activeContact?.phone || activeLead?.telefone || "",
                email: activeContact?.email || "",
                address: activeLead?.endereco || "",
              }
            : null
        }
        onSendToWhatsApp={handleSendProposalInChat}
      />
    </div>
  );
}

export default function ChatPage() {
  return (
    <Suspense
      fallback={
        <div className={cn(styles.surface, "flex h-full items-center justify-center bg-background")}>
          <div className="flex flex-col items-center gap-2">
            <RefreshCw className="h-8 w-8 animate-spin text-primary" />
            <p className="text-sm text-muted-foreground font-medium">Carregando bate-papo...</p>
          </div>
        </div>
      }
    >
      <ChatPageContent />
    </Suspense>
  );
}
