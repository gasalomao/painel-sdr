"use client";

import { useState, useEffect, useCallback, useRef } from "react";
import { Sparkles, Hand, Play, Loader2, Timer, ChevronDown, Clock, Bot, UserCheck } from "lucide-react";
import { cn } from "@/lib/utils";
import styles from "./inbox.module.css";
import { toast } from "sonner";
import { promptAction } from "@/components/ui/confirm-dialog";
import { useClientSession } from "@/lib/use-session";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";

interface AiThreadBannerProps {
  conversationId: string; // remoteJid
  botStatus: "bot_active" | "bot_paused" | "human_takeover" | "paused_manual" | string;
  resumeAt: string | null;
  pausedBy?: string | null;
  pauseReason?: string | null;
  instanceName: string;
  isSiteSeller?: boolean;
  onChange?: (patch: { bot_status: string; resume_at: string | null }) => void;
}

function formatPauseOrigin(pausedBy?: string | null): string | null {
  if (!pausedBy) return null;
  const norm = pausedBy.trim().toLowerCase();
  if (norm === "human") return "Atendimento manual do operador";
  if (norm === "system") return "Pausa automática do sistema";
  if (norm === "agent_goal") return "Objetivo alcançado";
  if (norm === "agent_ura_loop") return "Loop de URA detectado";
  if (norm === "agent_closing") return "Encerramento detectado";
  if (norm === "agent_quota") return "Cota mensal de IA atingida";
  return null;
}

export function AiThreadBanner({
  conversationId,
  botStatus,
  resumeAt,
  pausedBy,
  pauseReason,
  instanceName,
  isSiteSeller,
  onChange,
}: AiThreadBannerProps) {
  const { session } = useClientSession();
  const effectiveIsSiteSeller =
    isSiteSeller ??
    (session?.authenticated
      ? Boolean(session.isAdmin && !session.impersonating) ||
        (!session.impersonating &&
          (session.features?.prospeccao_sites === true ||
            session.features?.sarah_sites_closer === true))
      : false);
  const [busy, setBusy] = useState(false);
  const [countdown, setCountdown] = useState<string | null>(null);
  const countdownIntervalRef = useRef<NodeJS.Timeout | null>(null);

  // Calcula a contagem regressiva se a IA estiver pausada temporariamente (snoozed com resume_at)
  useEffect(() => {
    if (countdownIntervalRef.current) {
      clearInterval(countdownIntervalRef.current);
      countdownIntervalRef.current = null;
    }

    const supportsCountdown =
      botStatus === "bot_paused" || botStatus === "human_takeover";

    if (!resumeAt || !supportsCountdown) {
      setCountdown(null);
      return;
    }

    const updateCountdown = () => {
      const now = new Date().getTime();
      const resumeTime = new Date(resumeAt).getTime();
      const diff = resumeTime - now;

      if (diff <= 0) {
        setCountdown(null);
        if (countdownIntervalRef.current) clearInterval(countdownIntervalRef.current);
        onChange?.({ bot_status: "bot_active", resume_at: null });
        // FIX: antes só virava o banner localmente — no SERVIDOR a sessão
        // continuava human_takeover e a IA ficava muda. Chama o resume real.
        if (conversationId) {
          fetch("/api/agent/control", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ action: "resume", remoteJid: conversationId, instanceName: instanceName || undefined }),
          }).catch(() => {});
        }
        return;
      }

      const h = Math.floor(diff / (1000 * 60 * 60));
      const m = Math.floor((diff % (1000 * 60 * 60)) / (1000 * 60));
      const s = Math.floor((diff % (1000 * 60)) / 1000);

      const hStr = h > 0 ? `${h}h ` : "";
      const mStr = m > 0 ? `${m}m ` : "";
      const sStr = `${s.toString().padStart(2, "0")}s`;

      setCountdown(`${hStr}${mStr}${sStr}`);
    };

    updateCountdown();
    countdownIntervalRef.current = setInterval(updateCountdown, 1000);

    return () => {
      if (countdownIntervalRef.current) clearInterval(countdownIntervalRef.current);
    };
  }, [resumeAt, botStatus, conversationId, onChange]);

  // Função para Ativar a IA (com atualização OTIMISTA instantânea)
  const handleResumeAi = useCallback(async () => {
    if (!conversationId) {
      toast.error("Contato inválido para alteração do agente.");
      return;
    }
    
    // 1. Atualização OTIMISTA imediata (0ms de espera no botão)
    onChange?.({
      bot_status: "bot_active",
      resume_at: null,
    });

    const previousStatus = botStatus || "bot_paused";
    const previousResumeAt = resumeAt ?? null;
    setBusy(true);
    try {
      const res = await fetch("/api/agent/control", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "resume",
          remoteJid: conversationId,
          instanceName: instanceName || undefined,
        }),
      });

      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.success) {
        // Reverte estado se o backend retornar erro
        onChange?.({
          bot_status: previousStatus,
          resume_at: previousResumeAt,
        });
        toast.error(data.error || "Erro ao ativar o agente.");
        return;
      }

      toast.success("Robô IA Ativado! (IA responderá as mensagens)");
    } catch (err) {
      console.error("Erro ao ativar controle de IA:", err);
      // Reverte estado em caso de falha de rede
      onChange?.({
        bot_status: previousStatus,
        resume_at: previousResumeAt,
      });
      toast.error("Falha de rede ao configurar o agente.");
    } finally {
      setBusy(false);
    }
  }, [botStatus, conversationId, instanceName, onChange, resumeAt]);

  // Função para Silenciar/Pausar a IA (com atualização OTIMISTA instantânea)
  const handlePauseAi = useCallback(
    async (durationMinutes?: number) => {
      if (!conversationId) {
        toast.error("Contato inválido para alteração do agente.");
        return;
      }

      let minutes = durationMinutes;

      // Opção de tempo customizado em minutos
      if (minutes === -1) {
        const input = await promptAction({
          title: "Silenciar IA temporariamente",
          description: "Digite o tempo em minutos para silenciar a IA nesta conversa:",
          label: "Minutos",
          defaultValue: "30",
          confirmLabel: "Silenciar",
          required: true,
        });
        if (!input) return;
        const parsed = parseInt(input.trim(), 10);
        if (isNaN(parsed) || parsed <= 0) {
          toast.error("Por favor, informe uma quantidade válida de minutos.");
          return;
        }
        minutes = parsed;
      }

      const tempResumeAt = minutes ? new Date(Date.now() + minutes * 60 * 1000).toISOString() : null;

      const optimisticStatus = minutes ? "human_takeover" : "bot_paused";

      // 1. Atualização OTIMISTA imediata
      onChange?.({
        bot_status: optimisticStatus,
        resume_at: tempResumeAt,
      });

      setBusy(true);
      try {
        const action = minutes ? "snooze" : "pause";
        const res = await fetch("/api/agent/control", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action,
            remoteJid: conversationId,
            instanceName: instanceName || undefined,
            durationMinutes: minutes,
          }),
        });

        const data = await res.json().catch(() => ({}));
        if (!res.ok || !data.success) {
          // Reverte estado se falhou
          onChange?.({
            bot_status: "bot_active",
            resume_at: null,
          });
          toast.error(data.error || "Erro ao atualizar controle do agente.");
          return;
        }

        const newStatus =
          typeof data.bot_status === "string" && data.bot_status
            ? data.bot_status
            : optimisticStatus;
        const newResumeAt = data.resumeAt || data.resume_at || tempResumeAt;

        onChange?.({
          bot_status: newStatus,
          resume_at: newResumeAt,
        });

        toast.success(
          minutes
            ? `Robô IA silenciado nesta conversa por ${minutes} minuto(s)!`
            : "Robô IA silenciado indefinidamente nesta conversa."
        );
      } catch (err) {
        console.error("Erro ao pausar controle de IA:", err);
        // Reverte estado se falhou a rede
        onChange?.({
          bot_status: "bot_active",
          resume_at: null,
        });
        toast.error("Falha de rede ao configurar o agente.");
      } finally {
        setBusy(false);
      }
    },
    [conversationId, instanceName, onChange]
  );

  const isPausedManual = botStatus === "paused_manual";
  const isPaused =
    botStatus === "bot_paused" || botStatus === "human_takeover" || isPausedManual;

  return (
    <div
      className={cn(
        styles.banner,
        "flex items-center justify-between border-b text-xs shrink-0",
        isPaused
          ? "border-amber-500/20 bg-amber-500/5 text-amber-200"
          : "border-emerald-500/20 bg-emerald-500/5 text-emerald-200"
      )}
    >
      <div className="flex items-center gap-3 min-w-0 flex-1">
        {/* Badge do Atendimento */}
        <div
          className={cn(
            "flex items-center gap-1.5 rounded-md px-2 py-1 text-xs font-medium shrink-0",
            isPaused
              ? "bg-amber-500/10 text-amber-200"
              : "bg-emerald-500/10 text-emerald-200"
          )}
        >
          {isPaused ? (
            <>
              <UserCheck className="h-3.5 w-3.5" />
              <span>
                {isPausedManual
                  ? effectiveIsSiteSeller
                    ? "Pausado para Handoff Humano / X1"
                    : "Atendimento humano"
                  : "Atendimento humano"}
              </span>
            </>
          ) : (
            <>
              <Bot className="h-3.5 w-3.5" />
              <span>Atendimento IA</span>
            </>
          )}
        </div>

        {/* Texto descritivo e Tempo Restante */}
        <div className={cn(styles.bannerDescription, "flex items-center gap-2 min-w-0 flex-1 truncate")}>
          {isPaused ? (
            countdown ? (
              <div className="flex items-center gap-1.5 font-medium truncate" title={pauseReason || undefined}>
                <span className="truncate">
                  {pauseReason
                    ? `${pauseReason} — IA retoma em:`
                    : formatPauseOrigin(pausedBy)
                      ? `${formatPauseOrigin(pausedBy)}. Tempo restante para a IA reativar:`
                      : "Pausa humana ativa. Tempo restante para a IA reativar:"}
                </span>
                <span className="inline-flex items-center gap-1 rounded-md bg-amber-600/20 border border-amber-600/30 px-2 py-0.5 font-mono text-[11px] font-bold text-amber-100 shrink-0">
                  <Timer className="h-3.5 w-3.5 text-amber-300 animate-spin" style={{ animationDuration: '4s' }} />
                  {countdown}
                </span>
              </div>
            ) : (
              <span className="font-medium truncate" title={pauseReason || undefined}>
                {pauseReason
                  ? `IA pausada: ${pauseReason}`
                  : isPausedManual
                    ? effectiveIsSiteSeller
                      ? "Pausado para Handoff Humano / X1. Atendimento mantido pelo operador humano até você reativar a IA."
                      : "Pausado para atendimento humano. Atendimento mantido pelo operador humano até você reativar a IA."
                    : formatPauseOrigin(pausedBy)
                      ? `IA pausada (${formatPauseOrigin(pausedBy)}). Atendimento mantido pelo operador humano.`
                      : "IA silenciada indefinidamente. Atendimento mantido pelo operador humano."}
              </span>
            )
          ) : (
            <span className="font-medium truncate">
              O robô de Inteligência Artificial está ativo e respondendo este chat automaticamente.
            </span>
          )}
        </div>
      </div>

      {/* Botões de Ação */}
      <div className="shrink-0 pl-3">
        {isPaused ? (
          <button
            onClick={handleResumeAi}
            disabled={busy}
            className="inline-flex items-center justify-center gap-1.5 min-h-8 rounded-md border border-emerald-500/25 bg-emerald-500/10 hover:bg-emerald-500/20 text-emerald-200 font-medium px-3 transition-colors cursor-pointer text-xs disabled:opacity-50"
          >
            {busy ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <Play className="h-3.5 w-3.5 fill-current" />
            )}
            Reativar IA
          </button>
        ) : (
          <DropdownMenu>
            <DropdownMenuTrigger
              disabled={busy}
              className="inline-flex items-center justify-center gap-1.5 min-h-8 rounded-md border border-amber-500/25 bg-amber-500/10 hover:bg-amber-500/20 text-amber-200 font-medium px-3 transition-colors cursor-pointer text-xs disabled:opacity-50 outline-none"
            >
              {busy ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Hand className="h-3.5 w-3.5" />
              )}
              Silenciar Robô (Pausar IA)
              <ChevronDown className="h-3.5 w-3.5 opacity-80" />
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" side="bottom" className={cn(styles.portal, "w-60 border-border bg-popover text-popover-foreground shadow-lg")}>
              <div className="px-2 py-1.5 text-[11px] font-semibold text-muted-foreground">
                Selecione a duração da pausa humana:
              </div>
              <DropdownMenuSeparator />
              <DropdownMenuItem className="cursor-pointer gap-2 text-xs" onClick={() => handlePauseAi(15)}>
                <Clock className="h-3.5 w-3.5 text-amber-500" />
                Pausar por 15 minutos
              </DropdownMenuItem>
              <DropdownMenuItem className="cursor-pointer gap-2 text-xs" onClick={() => handlePauseAi(30)}>
                <Clock className="h-3.5 w-3.5 text-amber-500" />
                Pausar por 30 minutos
              </DropdownMenuItem>
              <DropdownMenuItem className="cursor-pointer gap-2 text-xs" onClick={() => handlePauseAi(60)}>
                <Clock className="h-3.5 w-3.5 text-amber-500" />
                Pausar por 1 hora (60 min)
              </DropdownMenuItem>
              <DropdownMenuItem className="cursor-pointer gap-2 text-xs" onClick={() => handlePauseAi(120)}>
                <Clock className="h-3.5 w-3.5 text-amber-500" />
                Pausar por 2 horas
              </DropdownMenuItem>
              <DropdownMenuItem className="cursor-pointer gap-2 text-xs" onClick={() => handlePauseAi(240)}>
                <Clock className="h-3.5 w-3.5 text-amber-500" />
                Pausar por 4 horas
              </DropdownMenuItem>
              <DropdownMenuItem className="cursor-pointer gap-2 text-xs" onClick={() => handlePauseAi(720)}>
                <Clock className="h-3.5 w-3.5 text-amber-500" />
                Pausar por 12 horas
              </DropdownMenuItem>
              <DropdownMenuItem className="cursor-pointer gap-2 text-xs font-medium text-blue-600 dark:text-blue-400" onClick={() => handlePauseAi(-1)}>
                <Timer className="h-3.5 w-3.5 text-blue-500" />
                Definir tempo em minutos...
              </DropdownMenuItem>
              <DropdownMenuSeparator />
              <DropdownMenuItem className="cursor-pointer gap-2 text-xs text-red-600 dark:text-red-400 focus:text-red-600 font-semibold" onClick={() => handlePauseAi(undefined)}>
                <Hand className="h-3.5 w-3.5" />
                Silenciar Indefinidamente
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        )}
      </div>
    </div>
  );
}
