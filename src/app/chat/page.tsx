"use client";

import { Suspense, useEffect, useState, useRef, useCallback, useMemo } from "react";
import { Header } from "@/components/layout/header";
import { useClientSession } from "@/lib/use-session";
import { useRealtime, type RealtimeEvent, type MappedRealtimeMessage } from "@/hooks/use-realtime";
import { normalizeConversation, sortConversationsByLastMessage, isSameJid, formatLastMessagePreview } from "@/lib/inbox/conversations";
import { ConversationList } from "@/components/inbox/conversation-list";
import { MessageThread } from "@/components/inbox/message-thread";
import { ContactSidebar } from "@/components/inbox/contact-sidebar";
import { ProposalGeneratorDrawer } from "@/components/proposals/proposal-generator-drawer";
import type { Message, Contact, ConversationStatus } from "@/types";
import {
  cleanInstagramHandleClient,
  extractInstagramPendingHandle,
  isInstagramConversationClient,
  isInstagramJid,
  isInstagramProviderClient,
  type ChannelFilterValue,
  type OmnichannelConversation,
} from "@/components/instagram/types";
import { cn } from "@/lib/utils";
import { Wifi, WifiOff, RefreshCw, Layers, Bot, MessageSquare } from "lucide-react";
import { InstagramIcon as Instagram } from "@/components/instagram/instagram-icon";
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

  const { session, clientId, loading: sessionLoading } = useClientSession();
  const canConfigureAiModels = Boolean(
    (session as { canConfigureAiModels?: boolean } | null)?.canConfigureAiModels ??
      (session?.isAdmin && !session?.impersonating),
  );
  const impersonating = Boolean(session?.impersonating);
  const isRealAdmin = Boolean(session?.isAdmin && !impersonating);
  const canUseSites =
    isRealAdmin ||
    (!impersonating &&
      (session?.features?.prospeccao_sites === true ||
        session?.features?.sarah_sites_closer === true));
  const canUseB2bEnrichment =
    isRealAdmin ||
    (!impersonating &&
      (session?.features?.b2b_enrichment === true ||
        session?.features?.prospeccao_sites === true));
  const canUseProposals =
    isRealAdmin || (!impersonating && session?.features?.proposals === true);

  // Estados de conexão/instâncias e Agentes de IA
  const [instances, setInstances] = useState<any[]>([]);
  const [activeInstance, setActiveInstance] = useState<string>("__all__");
  const [activeChannel, setActiveChannel] = useState<ChannelFilterValue>("all");
  const [aiAgents, setAiAgents] = useState<{ id: number | string; name: string }[]>([]);
  const [activeAgentId, setActiveAgentId] = useState<string>("__all__");
  const [whatsappConnected, setWhatsappConnected] = useState<boolean | null>(null);

  // Estados do Chat Inbox
  const [conversations, setConversations] = useState<OmnichannelConversation[]>([]);
  const [activeConversation, setActiveConversation] = useState<OmnichannelConversation | null>(null);
  const [activeContact, setActiveContact] = useState<Contact | null>(null);
  const [activeLead, setActiveLead] = useState<{
    id?: string | number;
    nome_negocio?: string;
    telefone?: string;
    remoteJid?: string;
    instagram?: string | null;
    maps_url?: string;
    lat?: number;
    lng?: number;
    endereco?: string;
  } | null>(null);
  const [messages, setMessages] = useState<Message[]>([]);
  const [resyncToken, setResyncToken] = useState(0);
  const [proposalDrawerOpen, setProposalDrawerOpen] = useState(false);

  // Configurações do layout desktop/mobile
  const [contactPanelOpen, setContactPanelOpen] = useState(true);

  const handleToggleContactPanel = useCallback(() => {
    setContactPanelOpen((prev) => !prev);
  }, []);

  const autoSelectedForDeepLinkRef = useRef<string | null>(null);
  const activeConvRef = useRef<OmnichannelConversation | null>(null);
  const conversationsRef = useRef<OmnichannelConversation[]>([]);
  const visibilityDebounceRef = useRef<NodeJS.Timeout | null>(null);
  useEffect(() => {
    activeConvRef.current = activeConversation;
  }, [activeConversation]);
  useEffect(() => {
    conversationsRef.current = conversations;
  }, [conversations]);

  // 1. Carrega as instâncias (channel_connections) e Agentes de IA (agent_settings) do SDR
  // Roda uma ÚNICA vez por clientId — agentes/instâncias raramente mudam durante
  // a sessão. O botão manual de refresh (resyncToken) dispara só o reload de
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
        const waConns = conns.filter((inst: { provider?: string | null }) => !isInstagramProviderClient(inst.provider));
        const hasConnectedWa = waConns.some(
          (inst: { status?: string | null }) =>
            inst.status === "open" || inst.status === "CONNECTED" || inst.status === "connected"
        );
        setWhatsappConnected(hasConnectedWa || waConns.length > 0);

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
  // Observação: o hook use-realtime.ts já normaliza o sender_type pra
  // "bot" | "customer" | "agent". Não duplicar a lógica aqui.
  const handleMessageEvent = useCallback(
    (event: RealtimeEvent<MappedRealtimeMessage>) => {
      const msg = event.new;
      if (!msg) return;

      const currentActive = activeConvRef.current;

      // Sender final: prioriza o que veio do realtime mapeado; cai pra "customer".
      const senderType: "bot" | "customer" | "agent" =
        msg.sender_type === "bot" ? "bot"
          : msg.sender_type === "agent" ? "agent"
            : String(msg.sender_type) === "human" ? "agent"
              : "customer";

      // FIX multi-tenant: RLS desligada → realtime pode entregar INSERT/UPDATEs de outros tenants.
      if (msg.client_id && clientId && msg.client_id !== clientId) return;

      const msgRemoteJid = typeof msg.remote_jid === "string" ? msg.remote_jid : String(msg.remote_jid ?? "");
      const incomingText = msg.content_text || (typeof msg.content === "string" ? msg.content : "") || "";
      const incomingContentType =
        (msg.content_type ||
          (typeof msg.media_type === "string" ? msg.media_type : "") ||
          (typeof msg.message_type === "string" ? msg.message_type : "") ||
          "text") as Message["content_type"];
      const incomingStatus =
        (msg.status ||
          (typeof msg.status_envio === "string" ? msg.status_envio : "") ||
          "sent") as Message["status"];

      if (event.eventType === "INSERT") {
        if (currentActive && isSameJid(msgRemoteJid, currentActive.id)) {
          setMessages((prev) => {
            // Deduplicação: otimista + webhook podem chegar na mesma msg.
            // Se já existe (otimista), mas o evento do banco trouxe transcrição ou media_url/mimetype, enriquece a mensagem existente.
            const existingIdx = prev.findIndex((m) =>
              m.id === String(msg.id) ||
              (m.message_id && msg.message_id && m.message_id === msg.message_id)
            );
            if (existingIdx !== -1) {
              const existingMsg = prev[existingIdx];
              const shouldUpdateText = incomingText.startsWith("🎤") && !String(existingMsg.content_text || "").startsWith("🎤");
              if (!shouldUpdateText && !msg.media_url && !msg.mimetype) return prev;
              return prev.map((m, idx) =>
                idx === existingIdx
                  ? ({
                    ...m,
                    content_text: shouldUpdateText ? incomingText : (m.content_text || incomingText),
                    media_url: msg.media_url || m.media_url,
                    mimetype: msg.mimetype || (m as Message & { mimetype?: string }).mimetype,
                  } as Message)
                  : m
              );
            }
            return [...prev, {
              id: String(msg.id),
              message_id: typeof msg.message_id === "string" ? msg.message_id : undefined,
              conversation_id: msgRemoteJid,
              sender_type: senderType,
              content_type: incomingContentType,
              content_text: incomingText,
              media_url: msg.media_url,
              mimetype: msg.mimetype,
              status: incomingStatus,
              created_at: typeof msg.created_at === "string" ? msg.created_at : new Date().toISOString(),
              is_ai: senderType === "bot"
            } as Message];
          });
        }

        // Atualiza a última mensagem da conversa no card lateral E reordena
        // a lista (igual WhatsApp: conversa com nova mensagem sobe pro topo).
        setConversations((prev) =>
          sortConversationsByLastMessage(
            prev.map((c) => {
              if (!isSameJid(c.id, msgRemoteJid)) return c;
              const isCurrent = currentActive && isSameJid(currentActive.id, msgRemoteJid);
              const preview = formatLastMessagePreview(
                incomingText,
                incomingContentType !== "text" ? incomingContentType : (msg.media_url ? "image" : undefined)
              ) || c.last_message_text;
              return {
                ...c,
                last_message_text: preview,
                last_message_at: typeof msg.created_at === "string" ? msg.created_at : c.last_message_at,
                unread_count: isCurrent ? 0 : c.unread_count + (senderType === "customer" ? 1 : 0),
                is_synthetic: false,
              };
            })
          )
        );
      } else if (event.eventType === "UPDATE") {
        // Update de status (sent → delivered → read) ou enriquecimento de mídia usando payload normalizado de use-realtime.ts.
        if (currentActive && isSameJid(msgRemoteJid, currentActive.id)) {
          setMessages((prev) =>
            prev.map((m) => {
              if (m.id !== String(msg.id) && (!m.message_id || !msg.message_id || m.message_id !== msg.message_id)) return m;
              const nextContentType =
                msg.content_type && msg.content_type !== "text"
                  ? msg.content_type
                  : m.content_type || msg.content_type || "text";
              return {
                ...m,
                status: (msg.status as Message["status"]) || m.status,
                content_text: msg.content_text || m.content_text,
                media_url: msg.media_url || m.media_url,
                mimetype: msg.mimetype || (m as Message & { mimetype?: string }).mimetype,
                file_name: msg.file_name || (m as Message & { file_name?: string }).file_name,
                content_type: nextContentType as Message["content_type"],
              } as Message;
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

      const vars = rawSession.variables && typeof rawSession.variables === "object" ? rawSession.variables : {};
      const baseUpdated = normalizeConversation(rawSession);
      const isIg =
        rawSession.channel === "instagram" ||
        isInstagramJid(baseUpdated.id) ||
        String(rawSession.instance_name || "").toLowerCase().startsWith("ig_");
      const updated: OmnichannelConversation = {
        ...baseUpdated,
        channel: isIg ? "instagram" : "whatsapp",
        ig_window_expires_at:
          rawSession.ig_window_expires_at ??
          (typeof vars.ig_window_expires_at === "string" ? vars.ig_window_expires_at : null),
        last_customer_message_at:
          rawSession.last_customer_message_at ??
          (typeof vars.last_customer_message_at === "string" ? vars.last_customer_message_at : null),
        instagram_username:
          rawSession.instagram_username ??
          (typeof vars.instagram_username === "string" ? vars.instagram_username : null) ??
          extractInstagramPendingHandle(baseUpdated.id),
      };
      const currentActive = activeConvRef.current;

      // FIX multi-tenant: session de OUTRO cliente nunca sobrescreve a lista
      // (antes o branch "exists" aplicava unread/bot_status alheios).
      if (rawSession.client_id && clientId && rawSession.client_id !== clientId) return;

      setConversations((prev: OmnichannelConversation[]) => {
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
          ) as OmnichannelConversation[];
        } else {
          if (rawSession.client_id === clientId) {
            return sortConversationsByLastMessage([updated, ...prev]) as OmnichannelConversation[];
          }
          return prev;
        }
      });

      if (currentActive && isSameJid(updated.id, currentActive.id)) {
        setActiveConversation((prev: OmnichannelConversation | null) => (prev ? { ...prev, ...updated } : prev));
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

  // ANTES: visibilitychange disparava resyncToken a cada foco na aba → recarregava
  // TODAS as queries (instances, agents, sessions, msgs) → chat piscava / travava.
  // AGORA: debounce de 800ms + só dispara se a aba ficou fora por >30s.
  // Realtime (Supabase) já entrega novidades instantaneamente — refresh manual
  // via botão continua disponível para o usuário.
  const lastBlurRef = useRef<number | null>(null);
  useEffect(() => {
    const handleVisibility = () => {
      const now = Date.now();
      if (document.visibilityState === "hidden") {
        lastBlurRef.current = now;
        return;
      }
      // Visível de novo: só refresh se ficou fora por >30s (evita microflickers
      // quando o usuário só dá alt-tab rapidamente).
      const wasAway = lastBlurRef.current && now - lastBlurRef.current > 30_000;
      lastBlurRef.current = null;
      if (!wasAway) return;

      // Debounce: se o usuário trocar de aba rapidamente, só dispara 1x.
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
    (loaded: OmnichannelConversation[]) => {
      // Trap #10: chave tipada por canal (nunca deduplicar ig:* via replace(/\D/g, ""))
      const convTypedKey = (c: OmnichannelConversation): string => {
        if (isInstagramConversationClient(c) || isInstagramJid(c.id)) {
          return `ig:${String(c.id).trim().toLowerCase()}`;
        }
        return `wa:${c.id.replace(/\D/g, "") || c.id}`;
      };

      setConversations((prev) => {
        if (prev.length === 0) return loaded;

        const prevByKey = new Map<string, OmnichannelConversation>();
        for (const c of prev) prevByKey.set(convTypedKey(c), c);

        const merged = loaded.map((c) => {
          const existing = prevByKey.get(convTypedKey(c));
          if (!existing) return c;
          const existingTime = new Date(existing.last_message_at || existing.updated_at || existing.created_at || 0).getTime();
          const loadedTime = new Date(c.last_message_at || c.updated_at || c.created_at || 0).getTime();

          // Preserva o avatar mais recente entre loaded e existing
          const avatarUrl = c.contact?.avatar_url || existing.contact?.avatar_url;
          const contact = (c.contact || existing.contact)
            ? { ...(c.contact || existing.contact), avatar_url: avatarUrl } as any
            : undefined;

          const igMeta = {
            channel: c.channel || existing.channel,
            ig_window_expires_at: c.ig_window_expires_at ?? existing.ig_window_expires_at ?? null,
            last_customer_message_at: c.last_customer_message_at ?? existing.last_customer_message_at ?? null,
            instagram_username: c.instagram_username ?? existing.instagram_username ?? null,
          };

          if (existingTime > loadedTime) {
            return {
              ...c,
              ...igMeta,
              contact,
              last_message_at: existing.last_message_at,
              last_message_text: existing.last_message_text || c.last_message_text,
            };
          }
          return {
            ...c,
            ...igMeta,
            last_message_text: c.last_message_text || existing.last_message_text,
            contact,
          };
        });

        return sortConversationsByLastMessage(merged) as OmnichannelConversation[];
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
          const isIgLink = isInstagramJid(deepLinkConvId);
          const igHandle = isIgLink ? extractInstagramPendingHandle(deepLinkConvId) : null;
          const digits = isIgLink ? "" : deepLinkConvId.replace(/\D/g, "");
          const now = new Date().toISOString();
          const transient: OmnichannelConversation = {
            id: deepLinkConvId,
            user_id: clientId || "",
            contact_id: "",
            status: "open",
            unread_count: 0,
            created_at: now,
            updated_at: now,
            channel: isIgLink ? "instagram" : "whatsapp",
            instagram_username: igHandle,
            instance_name: deepLinkInstance || undefined,
            last_instance: deepLinkInstance || undefined,
            contact: {
              id: "",
              user_id: clientId || "",
              account_id: clientId || "",
              phone: digits,
              name: deepLinkName || (igHandle ? `@${igHandle}` : digits) || "Sem Nome",
              company: deepLinkName || "",
              remote_jid: deepLinkConvId,
              created_at: now,
              updated_at: now,
              tags: [],
            },
          };
          setConversations((prev) =>
            prev.some((c) => isSameJid(c.id, transient.id)) ? prev : (sortConversationsByLastMessage([transient, ...prev]) as OmnichannelConversation[])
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
    (conv: OmnichannelConversation) => {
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
      router.replace(`/chat?c=${encodeURIComponent(conv.id)}`, { scroll: false });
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

  // Busca dados do lead quando a conversa/contato ativo mudar (suporta ?remoteJid= para ig:* / ig-pending:*)
  const activeConversationId = activeConversation?.id || activeContact?.remote_jid || "";
  useEffect(() => {
    if ((!activeContact && !activeConversationId) || !clientId) {
      setActiveLead(null);
      return;
    }

    async function fetchLead() {
      try {
        const isIg = isInstagramJid(activeConversationId);
        const phoneClean = !isIg && activeContact?.phone ? activeContact.phone.replace(/\D/g, "") : "";
        const params = new URLSearchParams();
        if (activeConversationId) {
          params.set("remoteJid", activeConversationId);
        }
        if (phoneClean.length >= 8) {
          params.set("phone", phoneClean);
        }
        if (!params.toString()) {
          setActiveLead(null);
          return;
        }

        const res = await fetch(`/api/leads/lookup?${params.toString()}`, {
          cache: "no-store",
        });
        const data = await res.json().catch(() => null);
        if (!res.ok || !data?.ok) {
          setActiveLead(null);
          return;
        }
        const leadData = data.lead || null;
        setActiveLead(leadData);
      } catch (err) {
        console.error('[Maps] Erro:', err);
        setActiveLead(null);
      }
    }

    void fetchLead();
  }, [activeContact, activeConversationId, clientId]);

  const handleMessagesLoaded = useCallback((loaded: Message[]) => {
    setMessages((prev) => {
      if (prev.length === 0) return loaded;
      // Preserva a identidade dos objetos que não mudaram — evita re-render
      // (e "pisca") de todos os bubbles quando um resync/poll recarrega o
      // histórico com dados idênticos.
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
      // Atualiza última mensagem da conversa na sidebar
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
      toast.error("Falha ao deletar mensagem: " + (err instanceof Error ? err.message : "Erro desconhecido"));
      // Revert: força reload das mensagens
      setResyncToken((t) => t + 1);
    }
  }, [activeConversation]);

  const handleDeleteConversation = useCallback(async (conversationId: string): Promise<boolean> => {
    const prevConversations = conversationsRef.current;
    const prevActive = activeConversation;
    const prevContact = activeContact;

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
      const data = (await res.json().catch(() => null)) as { ok?: boolean; success?: boolean; error?: string } | null;
      if (!res.ok || data?.ok === false || data?.success === false) {
        throw new Error(data?.error || `HTTP ${res.status}`);
      }
      toast.success("Conversa excluída com sucesso!");
      return true;
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : "erro desconhecido";
      console.error("[chat] delete conversation error:", err);
      setConversations(prevConversations);
      if (isCurrentActive && prevActive) {
        setActiveConversation(prevActive);
        setActiveContact(prevContact);
      }
      toast.error("Falha ao apagar conversa: " + message);
      // Reverte apenas se houve erro real no servidor
      setResyncToken((t) => t + 1);
      const handledErr = new Error(message) as Error & { handled?: boolean };
      handledErr.handled = true;
      throw handledErr;
    }
  }, [activeConversation, activeContact, clientId, router]);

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
        setActiveConversation((prev: OmnichannelConversation | null) => (prev ? { ...prev, ...patch } : prev));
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
          : conv.last_instance ||
            conv.instance_name ||
            instances.find((i) => !isInstagramProviderClient(i?.provider))?.instance_name ||
            instances[0]?.instance_name ||
            undefined;
      if (!instanceName) {
        throw new Error("Nenhuma instância disponível para envio.");
      }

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
    [clientId, activeInstance, instances, handleNewMessage],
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

  const handleOpenWhatsappThread = useCallback(
    (phone: string, displayName?: string) => {
      const clean = String(phone || "").replace(/\D/g, "");
      if (clean.length < 8) return;
      const full = clean.startsWith("55") || clean.length > 11 ? clean : `55${clean}`;
      const targetJid = `${full}@s.whatsapp.net`;
      const existing = conversations.find((c) => isSameJid(c.id, targetJid));
      if (existing) {
        setActiveChannel("all");
        handleSelectConversation(existing);
        return;
      }
      setActiveChannel("all");
      autoSelectedForDeepLinkRef.current = null;
      router.replace(
        `/chat?c=${encodeURIComponent(targetJid)}${displayName ? `&n=${encodeURIComponent(displayName)}` : ""}`,
        { scroll: false },
      );
    },
    [conversations, handleSelectConversation, router],
  );

  const waInstances = useMemo(
    () => instances.filter((inst) => !isInstagramProviderClient(inst?.provider)),
    [instances],
  );
  const igInstances = useMemo(
    () => instances.filter((inst) => isInstagramProviderClient(inst?.provider)),
    [instances],
  );
  const instagramConnected = useMemo(
    () =>
      igInstances.some(
        (inst) => inst.status === "open" || inst.status === "connected" || inst.enabled !== false,
      ),
    [igInstances],
  );
  const hasInstagramInInbox = useMemo(
    () => igInstances.length > 0 || conversations.some((c) => isInstagramConversationClient(c)),
    [igInstances, conversations],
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

      {/* Seletor Global de Instâncias, Canal e Agentes de IA no Topo do Chat */}
      <div className={styles.toolbar}>
        <div className={styles.filters}>
          {hasInstagramInInbox && (
            <div
              role="group"
              aria-label="Filtrar conversas por canal"
              className="inline-flex items-center rounded-lg border border-border bg-background p-0.5 gap-0.5"
            >
              {(
                [
                  { id: "all", label: "Todos" },
                  { id: "whatsapp", label: "WhatsApp" },
                  { id: "instagram", label: "Instagram" },
                ] as Array<{ id: ChannelFilterValue; label: string }>
              ).map((opt) => {
                const active = activeChannel === opt.id;
                return (
                  <button
                    key={opt.id}
                    type="button"
                    aria-pressed={active}
                    onClick={() => setActiveChannel(opt.id)}
                    className={cn(
                      "min-h-[32px] inline-flex items-center gap-1.5 rounded-md px-2.5 text-xs font-medium cursor-pointer transition-[background-color,color] duration-150",
                      active && opt.id === "instagram"
                        ? "bg-[#291722] text-[#f4a8cc] border border-[#5c3048]"
                        : active
                          ? "bg-[#1e3829] text-[#9ce9bc] border border-[#35634a]"
                          : "text-muted-foreground hover:text-foreground border border-transparent",
                    )}
                  >
                    {opt.id === "instagram" && <Instagram className="h-3 w-3" aria-hidden="true" />}
                    {opt.id === "whatsapp" && <MessageSquare className="h-3 w-3" aria-hidden="true" />}
                    <span>{opt.label}</span>
                  </button>
                );
              })}
            </div>
          )}

          <div className={styles.filter}>
            <Layers className="h-4 w-4 shrink-0" aria-hidden="true" />
            <label htmlFor="chat-connection">{hasInstagramInInbox ? "Conexão" : "Conexão WhatsApp"}</label>
            <select
              id="chat-connection"
              value={activeInstance}
              onChange={(e) => setActiveInstance(e.target.value)}
            >
              <option value="__all__">Todas as conexões</option>
              {hasInstagramInInbox ? (
                <>
                  {waInstances.length > 0 && (
                    <optgroup label="WhatsApp">
                      {waInstances.map((inst) => (
                        <option key={inst.id} value={inst.instance_name}>
                          {inst.instance_name} — {inst.status === "open" || inst.status === "CONNECTED" || inst.status === "connected" ? "Conectado" : "Desconectado"}
                        </option>
                      ))}
                    </optgroup>
                  )}
                  {igInstances.length > 0 && (
                    <optgroup label="Instagram">
                      {igInstances.map((inst) => (
                        <option key={inst.id} value={inst.instance_name}>
                          {inst.ig_username ? `@${inst.ig_username}` : inst.instance_name} — {inst.status === "open" || inst.status === "connected" ? "Conectado" : "Pausado"}
                        </option>
                      ))}
                    </optgroup>
                  )}
                </>
              ) : (
                instances.map((inst) => (
                  <option key={inst.id} value={inst.instance_name}>
                    {inst.instance_name} — {inst.status === "open" || inst.status === "CONNECTED" || inst.status === "connected" ? "Conectado" : "Desconectado"}
                  </option>
                ))
              )}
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

        {/* Status de Conexão Geral */}
        <div className={styles.health}>
          {hasInstagramInInbox ? (
            <div className="inline-flex items-center gap-2">
              <span
                className={cn(
                  "inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-xs font-medium",
                  whatsappConnected
                    ? "bg-emerald-500/10 text-emerald-300"
                    : "bg-amber-500/10 text-amber-300",
                )}
              >
                {whatsappConnected ? <Wifi className="h-3 w-3" /> : <WifiOff className="h-3 w-3" />}
                WA {whatsappConnected ? "✓" : "off"}
              </span>
              <span
                className={cn(
                  "inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 text-xs font-medium",
                  instagramConnected
                    ? "border-[#5c3048] bg-[#291722] text-[#f4a8cc]"
                    : "border-border bg-muted text-muted-foreground",
                )}
              >
                <Instagram className="h-3 w-3" aria-hidden="true" />
                IG {instagramConnected ? "✓" : "1-clique"}
              </span>
            </div>
          ) : whatsappConnected ? (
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

      {/* Área Principal de Layout Grid Inbox */}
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
            activeChannel={activeChannel}
            instances={instances}
            initialFilter={deepLinkFilter}
            realtimeConnected={isConnected}
            canUseSites={canUseSites}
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
            onDeleteConversation={() => activeConversation && void handleDeleteConversation(activeConversation.id).catch(() => {})}
            onStatusChange={handleStatusChange}
            onBack={handleCloseConversation}
            onOpenProposal={canUseProposals ? () => setProposalDrawerOpen(true) : undefined}
            onOpenWhatsappThread={handleOpenWhatsappThread}
            resyncToken={resyncToken}
            clientId={clientId}
            realtimeConnected={isConnected}
            activeInstance={activeInstance}
            contactPanelOpen={contactPanelOpen}
            onToggleContactPanel={handleToggleContactPanel}
            lead={activeLead}
            canConfigureAiModels={canConfigureAiModels}
            impersonating={impersonating}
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
              canUseSites={canUseSites}
              canUseB2bEnrichment={canUseB2bEnrichment}
              instagramHandle={
                cleanInstagramHandleClient(
                  activeConversation.instagram_username ||
                  activeLead?.instagram ||
                  extractInstagramPendingHandle(activeConversation.id),
                ) || null
              }
            />
          </div>
        )}
      </div>

      {canUseProposals && (
        <ProposalGeneratorDrawer
          open={proposalDrawerOpen && !!activeConversation}
          onOpenChange={setProposalDrawerOpen}
          isSiteSeller={canUseSites}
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
      )}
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
