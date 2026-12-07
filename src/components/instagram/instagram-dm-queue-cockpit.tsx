"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import {
  AlertCircle,
  AlertTriangle,
  AtSign,
  Check,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Copy,
  ExternalLink,
  Globe,
  Loader2,
  MapPin,
  MessageSquare,
  RefreshCw,
  SkipForward,
  Sparkles,
  Star,
} from "lucide-react";
import { InstagramIcon as Instagram } from "./instagram-icon";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { cn } from "@/lib/utils";
import { toast } from "sonner";
import {
  SARAH_INSTAGRAM_ARCHETYPES,
  buildInstagramOpenUrlClient,
  cleanInstagramHandleClient,
  formatInstagramSourceBadge,
  generateSarahInviteFallbackClient,
  validateInstagramInviteCopyClient,
  type InstagramCopyArchetype,
  type InstagramDmQueueItemClient,
  type InstagramDmQueueStatsClient,
  type InstagramDmQueueStatus,
  type InstagramGovernorClient,
} from "./types";

export interface InstagramDmQueueCockpitProps {
  campaignId?: string | null;
  className?: string;
  agentName?: string;
  proposalLabel?: string;
}

const SKIP_REASONS = [
  { id: "private_closed", label: "Privado / DM fechada" },
  { id: "wrong_profile", label: "Perfil errado" },
  { id: "already_has_site", label: "Já tem site bom" },
] as const;

type QueueTab = "pending" | "sent" | "replied";

export function InstagramDmQueueCockpit({
  campaignId,
  className,
  agentName,
  proposalLabel,
}: InstagramDmQueueCockpitProps) {
  const resolvedAgentName = agentName?.trim() || "seu agente";
  const resolvedProposalLabel = proposalLabel?.trim() || "Proposta Comercial";
  const [statusTab, setStatusTab] = useState<QueueTab>("pending");
  const [items, setItems] = useState<InstagramDmQueueItemClient[]>([]);
  const [stats, setStats] = useState<InstagramDmQueueStatsClient>({
    sentToday: 0,
    dailyCap: 15,
    pendingCount: 0,
    repliedCount: 0,
    skippedCount: 0,
  });
  const [governor, setGovernor] = useState<InstagramGovernorClient | null>(null);
  const [loading, setLoading] = useState(true);
  const [currentIdx, setCurrentIdx] = useState(0);

  // Estado da copy editável do lead focado
  const [copyDraft, setCopyDraft] = useState("");
  const [selectedArchetype, setSelectedArchetype] = useState<InstagramCopyArchetype>("google_praise");
  const [generatingCopy, setGeneratingCopy] = useState(false);
  const [actionBusy, setActionBusy] = useState<string | null>(null);
  const [skipMenuOpen, setSkipMenuOpen] = useState(false);

  // Registro manual de resposta na aba "Enviadas" (pré-App Review!)
  const [replyTargetId, setReplyTargetId] = useState<string | null>(null);
  const [replyTextDraft, setReplyTextDraft] = useState("");

  const fetchQueue = useCallback(
    async (targetStatus: QueueTab = statusTab) => {
      setLoading(true);
      try {
        const params = new URLSearchParams({
          status: targetStatus,
          limit: "50",
        });
        if (campaignId) params.set("campaignId", campaignId);
        const res = await fetch(`/api/instagram/dm-queue?${params.toString()}`, {
          cache: "no-store",
        });
        const data = (await res.json().catch(() => null)) as {
          ok?: boolean;
          items?: InstagramDmQueueItemClient[];
          stats?: InstagramDmQueueStatsClient;
          governor?: InstagramGovernorClient;
        } | null;

        if (res.ok && data?.ok) {
          const loaded = Array.isArray(data.items) ? data.items : [];
          setItems(loaded);
          if (data.stats) setStats(data.stats);
          if (data.governor) setGovernor(data.governor);
          setCurrentIdx(0);
        } else {
          setItems([]);
        }
      } catch {
        setItems([]);
      } finally {
        setLoading(false);
      }
    },
    [statusTab, campaignId],
  );

  useEffect(() => {
    void fetchQueue(statusTab);
  }, [fetchQueue, statusTab]);

  const currentItem: InstagramDmQueueItemClient | null =
    statusTab === "pending" ? items[Math.min(currentIdx, Math.max(0, items.length - 1))] ?? null : null;

  // Sincroniza o rascunho de copy quando muda o lead focado
  useEffect(() => {
    if (!currentItem) {
      setCopyDraft("");
      setSkipMenuOpen(false);
      return;
    }
    const arch = currentItem.archetype || "google_praise";
    setSelectedArchetype(arch);
    setCopyDraft(
      currentItem.copy_text?.trim() ||
        generateSarahInviteFallbackClient({
          companyName: currentItem.company_name,
          archetype: arch,
          rating: currentItem.rating,
          reviewsCount: currentItem.reviews_count,
        }),
    );
    setSkipMenuOpen(false);
  }, [currentItem?.id]);

  const validation = useMemo(() => validateInstagramInviteCopyClient(copyDraft), [copyDraft]);

  const handleGenerateArchetype = async (archetype: InstagramCopyArchetype) => {
    if (!currentItem) return;
    setSelectedArchetype(archetype);
    setGeneratingCopy(true);
    try {
      const res = await fetch("/api/instagram/dm-queue", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "generate_copy",
          id: currentItem.id,
          company_name: currentItem.company_name || currentItem.ig_username,
          archetype,
          rating: currentItem.rating,
          reviews_count: currentItem.reviews_count,
          category: currentItem.category,
          city: currentItem.city,
        }),
      });
      const data = (await res.json().catch(() => null)) as {
        ok?: boolean;
        text?: string;
        copy_text?: string;
      } | null;
      const generated = data?.text || data?.copy_text;
      if (res.ok && data?.ok && generated) {
        setCopyDraft(generated);
      } else {
        setCopyDraft(
          generateSarahInviteFallbackClient({
            companyName: currentItem.company_name,
            archetype,
            rating: currentItem.rating,
            reviewsCount: currentItem.reviews_count,
          }),
        );
      }
    } catch {
      setCopyDraft(
        generateSarahInviteFallbackClient({
          companyName: currentItem.company_name,
          archetype,
          rating: currentItem.rating,
          reviewsCount: currentItem.reviews_count,
        }),
      );
    } finally {
      setGeneratingCopy(false);
    }
  };

  const handleCopyAndOpen = useCallback(async () => {
    if (!currentItem) return;
    if (!validation.ok) {
      toast.error(validation.blockingErrors[0] || "Corrija a copy antes de enviar.");
      return;
    }
    const handle = cleanInstagramHandleClient(currentItem.ig_username);
    const url = buildInstagramOpenUrlClient(handle, "auto");
    try {
      await navigator.clipboard.writeText(copyDraft.trim());
      toast.success(`Copy copiada! Abrindo @${handle} no Instagram...`);
    } catch {
      toast.info(`Abrindo @${handle} — copie a mensagem manualmente.`);
    }
    window.open(url, "_blank", "noopener,noreferrer");
  }, [currentItem, copyDraft, validation]);

  const handleMarkSent = useCallback(async () => {
    if (!currentItem || actionBusy) return;
    if (!validation.ok) {
      toast.error(validation.blockingErrors[0] || "Corrija a copy antes de confirmar o envio.");
      return;
    }
    setActionBusy("sent");
    try {
      const res = await fetch("/api/instagram/dm-queue", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "mark_sent",
          id: currentItem.id,
          copy_text: copyDraft.trim(),
          archetype: selectedArchetype,
        }),
      });
      const data = (await res.json().catch(() => null)) as {
        ok?: boolean;
        stats?: InstagramDmQueueStatsClient;
        error?: string;
      } | null;
      if (!res.ok || !data?.ok) {
        throw new Error(data?.error || "Não foi possível registrar o envio.");
      }
      if (data.stats) setStats(data.stats);
      else {
        setStats((prev) => ({
          ...prev,
          sentToday: prev.sentToday + 1,
          pendingCount: Math.max(0, prev.pendingCount - 1),
        }));
      }
      setItems((prev) => prev.filter((item) => item.id !== currentItem.id));
      toast.success(`DM registrada para @${cleanInstagramHandleClient(currentItem.ig_username)}!`);
    } catch (err: unknown) {
      toast.error(err instanceof Error ? err.message : "Falha ao confirmar envio.");
    } finally {
      setActionBusy(null);
    }
  }, [currentItem, actionBusy, validation, copyDraft, selectedArchetype]);

  const handleMarkSkipped = useCallback(
    async (reason: string) => {
      if (!currentItem || actionBusy) return;
      setActionBusy("skip");
      try {
        const res = await fetch("/api/instagram/dm-queue", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "mark_skipped",
            id: currentItem.id,
            reason,
          }),
        });
        const data = (await res.json().catch(() => null)) as { ok?: boolean; error?: string } | null;
        if (!res.ok || !data?.ok) {
          throw new Error(data?.error || "Não foi possível pular este lead.");
        }
        setItems((prev) => prev.filter((item) => item.id !== currentItem.id));
        setStats((prev) => ({
          ...prev,
          pendingCount: Math.max(0, prev.pendingCount - 1),
          skippedCount: (prev.skippedCount ?? 0) + 1,
        }));
        setSkipMenuOpen(false);
        toast.info("Lead pulado.");
      } catch (err: unknown) {
        toast.error(err instanceof Error ? err.message : "Falha ao pular lead.");
      } finally {
        setActionBusy(null);
      }
    },
    [currentItem, actionBusy],
  );

  const handleMarkReplied = async (item: InstagramDmQueueItemClient) => {
    if (actionBusy) return;
    setActionBusy(`reply:${item.id}`);
    try {
      const res = await fetch("/api/instagram/dm-queue", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "mark_replied",
          id: item.id,
          reply_text: replyTextDraft.trim() || undefined,
        }),
      });
      const data = (await res.json().catch(() => null)) as {
        ok?: boolean;
        sessionJid?: string;
        error?: string;
      } | null;
      if (!res.ok || !data?.ok) {
        throw new Error(data?.error || "Não foi possível registrar a resposta.");
      }
      const handle = cleanInstagramHandleClient(item.ig_username);
      const targetJid = data.sessionJid || `ig-pending:${handle}`;
      setReplyTargetId(null);
      setReplyTextDraft("");
      setItems((prev) => prev.filter((row) => row.id !== item.id));
      toast.success("Resposta registrada! Abrindo conversa no Chat...");
      window.location.href = `/chat?c=${encodeURIComponent(targetJid)}&n=${encodeURIComponent(item.company_name || `@${handle}`)}`;
    } catch (err: unknown) {
      toast.error(err instanceof Error ? err.message : "Erro ao registrar resposta.");
    } finally {
      setActionBusy(null);
    }
  };

  // Atalhos de teclado C / E / S (somente fora de inputs/textareas)
  useEffect(() => {
    if (statusTab !== "pending" || !currentItem) return;
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const tag = target?.tagName?.toLowerCase();
      if (tag === "textarea" || tag === "input" || tag === "select" || target?.isContentEditable) {
        return;
      }
      if (e.metaKey || e.ctrlKey || e.altKey) return;

      const key = e.key.toLowerCase();
      if (key === "c") {
        e.preventDefault();
        void handleCopyAndOpen();
      } else if (key === "e") {
        e.preventDefault();
        void handleMarkSent();
      } else if (key === "s") {
        e.preventDefault();
        setSkipMenuOpen((prev) => !prev);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [statusTab, currentItem, handleCopyAndOpen, handleMarkSent]);

  const dailyCap = stats.dailyCap || governor?.dailyCap || 15;
  const quotaPct = Math.min(100, Math.round((stats.sentToday / Math.max(1, dailyCap)) * 100));
  const quotaNearLimit = stats.sentToday >= dailyCap;

  const siteLabel = (website?: string | null): { text: string; tone: "hot" | "warn" | "neutral" } => {
    const w = String(website || "").trim().toLowerCase();
    if (!w) return { text: "Sem site", tone: "hot" };
    if (/linktr\.ee|bio\.site|beacons\.ai|taplink|carrd\.co|canva\.site/i.test(w)) {
      return { text: "Linktree / Bio", tone: "warn" };
    }
    return { text: w.replace(/^https?:\/\/(www\.)?/, "").split("/")[0], tone: "neutral" };
  };

  return (
    <div className={cn("space-y-5", className)}>
      {/* Header da Fila DM 1-Clique */}
      <div className="rounded-xl border border-[#303a32] bg-[#181d19] p-4 sm:p-5 space-y-4">
        <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4">
          <div className="space-y-1 min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <span className="inline-flex h-8 w-8 items-center justify-center rounded-lg border border-[#5c3048] bg-[#291722] text-[#f4a8cc]">
                <Instagram className="w-4 h-4" aria-hidden="true" />
              </span>
              <h3 className="text-base font-semibold text-[#edf2ee] [text-wrap:balance]">
                Cockpit · Fila DM 1-Clique
              </h3>
              <span className="inline-flex items-center rounded-md border border-[#35634a] bg-[#1e3829] px-2 py-0.5 text-[11px] font-medium text-[#9ce9bc]">
                Risco zero · R$ 0
              </span>
            </div>
            <p className="text-xs text-[#a5b1a8] leading-relaxed [text-wrap:pretty]">
              Foco em 1 empresa por vez com copy de {resolvedAgentName} pronta (sem links). Assim que responderem, puxe para o Chat e feche no X1!
            </p>
          </div>

          {/* Cota segura do dia */}
          <div className="flex items-center gap-3 rounded-xl border border-[#303a32] bg-[#101411] px-4 py-2.5 shrink-0">
            <div className="min-w-0">
              <p className="text-[11px] text-[#a5b1a8]">Cota segura de hoje</p>
              <p
                className={cn(
                  "text-sm font-semibold tabular-nums",
                  quotaNearLimit ? "text-amber-300" : "text-[#6ee7b7]",
                )}
              >
                {stats.sentToday} / {dailyCap} DMs
              </p>
            </div>
            <div className="w-20 h-2 rounded-full bg-[#222a24] overflow-hidden" aria-hidden="true">
              <div
                className={cn(
                  "h-full rounded-full transition-[width] duration-200",
                  quotaNearLimit ? "bg-amber-400" : "bg-[#6ee7b7]",
                )}
                style={{ width: `${quotaPct}%` }}
              />
            </div>
            <Button
              type="button"
              variant="outline"
              onClick={() => void fetchQueue(statusTab)}
              disabled={loading}
              aria-label="Atualizar fila DM"
              className="min-h-[40px] min-w-[40px] p-0 border-[#3b483e] bg-transparent text-[#cedbd1] hover:bg-[#222a24] cursor-pointer"
            >
              <RefreshCw className={cn("w-4 h-4", loading && "animate-spin")} aria-hidden="true" />
            </Button>
          </div>
        </div>

        {/* Filtros de status + Atalhos */}
        <div className="flex flex-wrap items-center justify-between gap-3 pt-2 border-t border-[#303a32]">
          <div className="flex flex-wrap items-center gap-2" role="tablist" aria-label="Status da fila DM">
            {(
              [
                { id: "pending", label: "Pendentes", count: stats.pendingCount },
                { id: "sent", label: "Enviadas", count: stats.sentToday },
                { id: "replied", label: "Respondidas", count: stats.repliedCount ?? stats.repliedToday ?? 0 },
              ] as Array<{ id: QueueTab; label: string; count: number }>
            ).map((tabItem) => {
              const active = statusTab === tabItem.id;
              return (
                <button
                  key={tabItem.id}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  onClick={() => setStatusTab(tabItem.id)}
                  className={cn(
                    "min-h-[40px] inline-flex items-center gap-2 rounded-lg border px-3.5 py-2 text-xs font-semibold cursor-pointer",
                    "transition-[background-color,border-color,color] duration-150 ease-out",
                    active
                      ? "border-[#3f755a] bg-[#1b3326] text-[#6ee7b7]"
                      : "border-[#303a32] bg-[#101411] text-[#a5b1a8] hover:text-[#edf2ee] hover:border-[#425246]",
                  )}
                >
                  <span>{tabItem.label}</span>
                  <span className="rounded-md bg-black/30 px-1.5 py-0.5 text-[11px] tabular-nums">
                    {tabItem.count}
                  </span>
                </button>
              );
            })}
          </div>

          {statusTab === "pending" && (
            <div className="hidden sm:flex items-center gap-3 text-[11px] text-[#a5b1a8]">
              <span>
                <kbd className="rounded border border-[#3b483e] bg-[#101411] px-1.5 py-0.5 font-mono text-[10px] text-[#edf2ee]">
                  C
                </kbd>{" "}
                Copiar e abrir
              </span>
              <span>
                <kbd className="rounded border border-[#3b483e] bg-[#101411] px-1.5 py-0.5 font-mono text-[10px] text-[#edf2ee]">
                  E
                </kbd>{" "}
                Já enviei
              </span>
              <span>
                <kbd className="rounded border border-[#3b483e] bg-[#101411] px-1.5 py-0.5 font-mono text-[10px] text-[#edf2ee]">
                  S
                </kbd>{" "}
                Pular
              </span>
            </div>
          )}
        </div>
      </div>

      {/* Conteúdo principal */}
      {loading ? (
        <div
          role="status"
          className="rounded-xl border border-[#303a32] bg-[#181d19] p-10 flex items-center justify-center gap-2.5 text-xs text-[#a5b1a8]"
        >
          <Loader2 className="w-4 h-4 animate-spin text-[#6ee7b7]" aria-hidden="true" />
          Carregando fila de DMs…
        </div>
      ) : statusTab === "pending" ? (
        !currentItem ? (
          <div className="rounded-xl border border-dashed border-[#3b483e] bg-[#181d19] p-8 text-center space-y-3">
            <div className="mx-auto flex h-11 w-11 items-center justify-center rounded-xl border border-[#5c3048] bg-[#291722] text-[#f4a8cc]">
              <Instagram className="w-5 h-5" aria-hidden="true" />
            </div>
            <h4 className="text-sm font-semibold text-[#edf2ee]">Nenhum lead pendente na fila DM</h4>
            <p className="mx-auto max-w-md text-xs leading-relaxed text-[#a5b1a8] [text-wrap:pretty]">
              Ligue <strong className="text-[#edf2ee]">Descobrir @Instagram automaticamente (R$ 0)</strong> na captura e crie uma campanha em <strong className="text-[#edf2ee]">Instagram DM</strong> ou <strong className="text-[#edf2ee]">Cascata IG → WhatsApp</strong> para abastecer esta fila.
            </p>
          </div>
        ) : (
          <div className="rounded-xl border border-[#303a32] bg-[#181d19] overflow-hidden">
            {/* Barra de navegação 1 lead por vez */}
            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#303a32] bg-[#141915] px-5 py-3">
              <div className="flex items-center gap-2">
                <span className="text-xs font-semibold text-[#edf2ee] tabular-nums">
                  Lead {Math.min(currentIdx + 1, items.length)} de {items.length}
                </span>
                {(() => {
                  const badge = formatInstagramSourceBadge(currentItem.source, currentItem.confidence);
                  return (
                    <span
                      className={cn(
                        "inline-flex items-center rounded-md border px-2 py-0.5 text-[11px] font-medium tabular-nums",
                        badge.tone === "high"
                          ? "border-[#35634a] bg-[#1e3829] text-[#9ce9bc]"
                          : badge.tone === "medium"
                            ? "border-amber-500/40 bg-amber-500/15 text-amber-200"
                            : "border-[#3b483e] bg-[#222a24] text-[#cedbd1]",
                      )}
                    >
                      {badge.label}
                    </span>
                  );
                })()}
              </div>

              <div className="flex items-center gap-1.5">
                <Button
                  type="button"
                  variant="outline"
                  disabled={currentIdx <= 0}
                  onClick={() => setCurrentIdx((i) => Math.max(0, i - 1))}
                  aria-label="Lead anterior"
                  className="min-h-[40px] min-w-[40px] p-0 border-[#3b483e] bg-transparent text-[#cedbd1] hover:bg-[#222a24] cursor-pointer"
                >
                  <ChevronLeft className="w-4 h-4" aria-hidden="true" />
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  disabled={currentIdx >= items.length - 1}
                  onClick={() => setCurrentIdx((i) => Math.min(items.length - 1, i + 1))}
                  aria-label="Próximo lead"
                  className="min-h-[40px] min-w-[40px] p-0 border-[#3b483e] bg-transparent text-[#cedbd1] hover:bg-[#222a24] cursor-pointer"
                >
                  <ChevronRight className="w-4 h-4" aria-hidden="true" />
                </Button>
              </div>
            </div>

            <div className="p-5 space-y-5">
              {/* Identidade do lead */}
              <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-4">
                <div className="space-y-2 min-w-0">
                  <h4 className="text-lg font-semibold text-[#edf2ee] [text-wrap:balance]">
                    {currentItem.company_name || `@${cleanInstagramHandleClient(currentItem.ig_username)}`}
                  </h4>
                  <div className="flex flex-wrap items-center gap-2 text-xs">
                    <a
                      href={buildInstagramOpenUrlClient(currentItem.ig_username, "desktop")}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex items-center gap-1.5 rounded-md border border-[#5c3048] bg-[#291722] px-2.5 py-1 font-medium text-[#f4a8cc] hover:bg-[#361e2d] transition-[background-color] duration-150"
                    >
                      <AtSign className="w-3.5 h-3.5" aria-hidden="true" />
                      {cleanInstagramHandleClient(currentItem.ig_username)}
                      <ExternalLink className="w-3 h-3 opacity-75" aria-hidden="true" />
                    </a>

                    {(currentItem.rating || currentItem.reviews_count) && (
                      <span className="inline-flex items-center gap-1 rounded-md border border-[#303a32] bg-[#101411] px-2.5 py-1 text-[#edf2ee] tabular-nums">
                        <Star className="w-3.5 h-3.5 text-amber-300 fill-amber-300" aria-hidden="true" />
                        {currentItem.rating ? Number(currentItem.rating).toFixed(1) : "—"}
                        {currentItem.reviews_count ? ` · ${currentItem.reviews_count} aval.` : ""}
                      </span>
                    )}

                    {(() => {
                      const s = siteLabel(currentItem.website);
                      return (
                        <span
                          className={cn(
                            "inline-flex items-center gap-1 rounded-md border px-2.5 py-1",
                            s.tone === "hot"
                              ? "border-[#35634a] bg-[#1e3829] text-[#9ce9bc]"
                              : s.tone === "warn"
                                ? "border-amber-500/40 bg-amber-500/15 text-amber-200"
                                : "border-[#303a32] bg-[#101411] text-[#a5b1a8]",
                          )}
                        >
                          <Globe className="w-3.5 h-3.5" aria-hidden="true" />
                          {s.text}
                        </span>
                      );
                    })()}

                    {(currentItem.city || currentItem.category) && (
                      <span className="inline-flex items-center gap-1 text-[#a5b1a8]">
                        <MapPin className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                        {[currentItem.category, currentItem.city].filter(Boolean).join(" · ")}
                      </span>
                    )}
                  </div>
                </div>
              </div>

              {/* Lembrete sutil de Aquecimento Visual pré-DM */}
              <div className="rounded-lg border border-[#303a32] bg-[#101411] px-3.5 py-2.5 flex items-start gap-2.5 text-xs text-[#b3c8ba]">
                <Sparkles className="w-4 h-4 text-[#6ee7b7] shrink-0 mt-0.5" aria-hidden="true" />
                <p className="leading-relaxed">
                  <strong className="text-[#edf2ee]">Aquecimento visual pré-DM:</strong>{" "}
                  1. Ver 1 Story ou curtir 1 post recente → 2. Enviar DM curta → 3. Confirmar abaixo.
                </p>
              </div>

              {/* 4 Arquétipos Sarah v3 */}
              <div className="space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <p className="text-xs font-semibold text-[#cedbd1]">
                    Arquétipo de copy{agentName?.trim() ? ` (${agentName.trim()})` : ""} (Convite Único)
                  </p>
                  {generatingCopy && (
                    <span className="inline-flex items-center gap-1 text-[11px] text-[#6ee7b7]">
                      <Loader2 className="w-3 h-3 animate-spin" aria-hidden="true" />
                      Gerando…
                    </span>
                  )}
                </div>
                <div className="grid grid-cols-2 lg:grid-cols-4 gap-2">
                  {SARAH_INSTAGRAM_ARCHETYPES.map((arch) => {
                    const active = selectedArchetype === arch.id;
                    return (
                      <button
                        key={arch.id}
                        type="button"
                        disabled={generatingCopy}
                        onClick={() => void handleGenerateArchetype(arch.id)}
                        title={arch.hint}
                        className={cn(
                          "min-h-[40px] rounded-lg border px-3 py-2 text-left text-xs font-medium cursor-pointer",
                          "transition-[background-color,border-color,color] duration-150 ease-out",
                          active
                            ? "border-[#5c3048] bg-[#291722] text-[#f4a8cc]"
                            : "border-[#303a32] bg-[#101411] text-[#a5b1a8] hover:text-[#edf2ee] hover:border-[#425246]",
                        )}
                      >
                        {arch.label}
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* Textarea editável + validador anti-link em tempo real */}
              <div className="space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <label htmlFor="ig-dm-copy-editor" className="text-xs font-semibold text-[#cedbd1]">
                    Mensagem da 1ª DM (texto puro, sem links)
                  </label>
                  <span
                    className={cn(
                      "text-xs font-mono tabular-nums",
                      !validation.ok
                        ? "text-[#f0b2bd] font-semibold"
                        : validation.charCount > 240
                          ? "text-amber-300"
                          : "text-[#a5b1a8]",
                    )}
                  >
                    {validation.charCount}/240 chars · {validation.lineCount}{" "}
                    {validation.lineCount === 1 ? "linha" : "linhas"}
                  </span>
                </div>

                <Textarea
                  id="ig-dm-copy-editor"
                  value={copyDraft}
                  onChange={(e) => setCopyDraft(e.target.value)}
                  rows={3}
                  className={cn(
                    "bg-[#101411] text-sm text-[#edf2ee] rounded-xl resize-y leading-relaxed",
                    !validation.ok
                      ? "border-[#87515b] focus-visible:ring-[#f0b2bd]"
                      : "border-[#46584b] focus-visible:ring-[#6ee7b7]",
                  )}
                  placeholder="Escreva uma abordagem curta e natural (1–2 linhas, sem links)..."
                />

                {validation.blockingErrors.length > 0 && (
                  <div
                    role="alert"
                    className="rounded-lg border border-[#87515b] bg-[#422a30]/75 px-3 py-2 space-y-1"
                  >
                    {validation.blockingErrors.map((err) => (
                      <p key={err} className="flex items-start gap-2 text-xs text-[#ffd3da]">
                        <AlertCircle className="w-3.5 h-3.5 shrink-0 mt-0.5" aria-hidden="true" />
                        <span>{err}</span>
                      </p>
                    ))}
                  </div>
                )}

                {validation.ok && validation.warnings.length > 0 && (
                  <div className="rounded-lg border border-amber-500/35 bg-amber-500/10 px-3 py-2 space-y-1">
                    {validation.warnings.map((warn) => (
                      <p key={warn} className="flex items-start gap-2 text-xs text-amber-200">
                        <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" aria-hidden="true" />
                        <span>{warn}</span>
                      </p>
                    ))}
                  </div>
                )}
              </div>

              {/* Ações principais (min-h-[44px]) */}
              <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2.5 pt-1">
                <Button
                  type="button"
                  disabled={!validation.ok || actionBusy !== null}
                  onClick={() => void handleCopyAndOpen()}
                  className="min-h-[44px] flex-1 rounded-lg bg-[#6ee7b7] hover:bg-[#91efcb] text-[#10251b] text-xs font-semibold gap-2 cursor-pointer transition-[background-color] duration-150"
                >
                  <Copy className="w-4 h-4" aria-hidden="true" />
                  Copiar e Abrir Perfil
                </Button>

                <Button
                  type="button"
                  disabled={!validation.ok || actionBusy !== null}
                  onClick={() => void handleMarkSent()}
                  className="min-h-[44px] flex-1 rounded-lg border border-[#35634a] bg-[#1e3829] hover:bg-[#274835] text-[#9ce9bc] text-xs font-semibold gap-2 cursor-pointer transition-[background-color] duration-150"
                >
                  {actionBusy === "sent" ? (
                    <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />
                  ) : (
                    <CheckCircle2 className="w-4 h-4" aria-hidden="true" />
                  )}
                  Já Enviei
                </Button>

                <Button
                  type="button"
                  variant="outline"
                  disabled={actionBusy !== null}
                  onClick={() => setSkipMenuOpen((v) => !v)}
                  className="min-h-[44px] px-4 rounded-lg border-[#3b483e] bg-transparent text-[#cedbd1] hover:bg-[#222a24] text-xs font-medium gap-1.5 cursor-pointer"
                >
                  <SkipForward className="w-4 h-4" aria-hidden="true" />
                  Pular
                </Button>
              </div>

              {/* Motivos rápidos de pular */}
              {skipMenuOpen && (
                <div className="rounded-lg border border-[#303a32] bg-[#101411] p-3 flex flex-wrap items-center gap-2">
                  <span className="text-xs text-[#a5b1a8] mr-1">Motivo rápido:</span>
                  {SKIP_REASONS.map((r) => (
                    <button
                      key={r.id}
                      type="button"
                      disabled={actionBusy !== null}
                      onClick={() => void handleMarkSkipped(r.id)}
                      className="min-h-[40px] rounded-lg border border-[#3b483e] bg-[#181d19] px-3 py-1.5 text-xs font-medium text-[#edf2ee] hover:border-[#6ee7b7] cursor-pointer transition-[border-color] duration-150"
                    >
                      {r.label}
                    </button>
                  ))}
                </div>
              )}
            </div>
          </div>
        )
      ) : (
        /* Abas "Enviadas" e "Respondidas" */
        <div className="space-y-3">
          {items.length === 0 ? (
            <div className="rounded-xl border border-dashed border-[#3b483e] bg-[#181d19] p-8 text-center text-xs text-[#a5b1a8]">
              {statusTab === "sent"
                ? 'Nenhuma DM enviada ainda. Confirme seus envios na aba "Pendentes".'
                : "Nenhuma resposta registrada ainda."}
            </div>
          ) : (
            items.map((item) => {
              const handle = cleanInstagramHandleClient(item.ig_username);
              const isRegisteringReply = replyTargetId === item.id;
              return (
                <div
                  key={item.id}
                  className="rounded-xl border border-[#303a32] bg-[#181d19] p-4 space-y-3"
                >
                  <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                    <div className="min-w-0 space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <p className="text-sm font-semibold text-[#edf2ee] truncate">
                          {item.company_name || `@${handle}`}
                        </p>
                        <a
                          href={buildInstagramOpenUrlClient(handle, "desktop")}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="inline-flex items-center gap-1 rounded-md border border-[#5c3048] bg-[#291722] px-2 py-0.5 text-[11px] font-medium text-[#f4a8cc]"
                        >
                          @{handle}
                          <ExternalLink className="w-3 h-3" aria-hidden="true" />
                        </a>
                      </div>
                      <p className="text-xs text-[#a5b1a8] line-clamp-2">{item.copy_text}</p>
                    </div>

                    <div className="flex flex-wrap items-center gap-2 shrink-0">
                      {statusTab === "sent" ? (
                        <Button
                          type="button"
                          onClick={() => {
                            setReplyTargetId(isRegisteringReply ? null : item.id);
                            setReplyTextDraft("");
                          }}
                          className="min-h-[44px] rounded-lg bg-[#6ee7b7] hover:bg-[#91efcb] text-[#10251b] text-xs font-semibold gap-1.5 cursor-pointer"
                        >
                          <MessageSquare className="w-4 h-4" aria-hidden="true" />
                          Registrar Resposta / Abrir no Chat
                        </Button>
                      ) : (
                        <Link
                          href={`/chat?c=${encodeURIComponent(`ig-pending:${handle}`)}&n=${encodeURIComponent(item.company_name || `@${handle}`)}`}
                          className="inline-flex min-h-[44px] items-center justify-center gap-1.5 rounded-lg border border-[#35634a] bg-[#1e3829] px-3.5 text-xs font-semibold text-[#9ce9bc] hover:bg-[#274835]"
                        >
                          <MessageSquare className="w-4 h-4" aria-hidden="true" />
                          Abrir no Chat
                        </Link>
                      )}
                    </div>
                  </div>

                  {isRegisteringReply && (
                    <div className="rounded-lg border border-[#303a32] bg-[#101411] p-3.5 space-y-3">
                      <p className="text-xs text-[#cedbd1]">
                        O cliente respondeu no celular? Cole a resposta abaixo (opcional) para registrar no histórico e abrir o Chat com <strong>Sugerir X1</strong> e <strong>{resolvedProposalLabel}</strong> prontos.
                      </p>
                      <Textarea
                        value={replyTextDraft}
                        onChange={(e) => setReplyTextDraft(e.target.value)}
                        rows={2}
                        placeholder="Ex.: Oi! Hoje a gente atende só pelo Instagram mesmo, quanto fica um site?"
                        className="bg-[#181d19] border-[#46584b] text-xs text-[#edf2ee] rounded-lg"
                      />
                      <div className="flex flex-wrap justify-end gap-2">
                        <Button
                          type="button"
                          variant="ghost"
                          onClick={() => setReplyTargetId(null)}
                          className="min-h-[40px] text-xs text-[#a5b1a8] cursor-pointer"
                        >
                          Cancelar
                        </Button>
                        <Button
                          type="button"
                          disabled={actionBusy !== null}
                          onClick={() => void handleMarkReplied(item)}
                          className="min-h-[40px] rounded-lg bg-[#6ee7b7] hover:bg-[#91efcb] text-[#10251b] text-xs font-semibold gap-1.5 cursor-pointer"
                        >
                          {actionBusy === `reply:${item.id}` ? (
                            <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
                          ) : (
                            <Check className="w-3.5 h-3.5" aria-hidden="true" />
                          )}
                          Confirmar e Abrir no Chat
                        </Button>
                      </div>
                    </div>
                  )}
                </div>
              );
            })
          )}
        </div>
      )}
    </div>
  );
}
