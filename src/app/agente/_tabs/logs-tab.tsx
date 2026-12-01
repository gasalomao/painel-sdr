"use client";

import { Fragment } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";
import {
  Activity,
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Info,
  Loader2,
  PauseCircle,
  RefreshCw,
  Search,
  Trash2,
} from "lucide-react";
import { CopyButton } from "../_components/copy-button";

export type WebhookLogItem = {
  id?: string | number;
  created_at: string;
  event: string;
  instance_name: string;
  payload: unknown;
};

export type LogsFilterState = {
  agentId: string;
  channel: "all" | "whatsapp" | "instagram";
  event: string;
  query: string;
};

function eventStyle(event: string): string {
  const lower = (event || "").toLowerCase();
  if (lower.includes("error") || lower.includes("fail")) {
    return "bg-red-500/10 text-red-300 border-red-500/25";
  }
  if (lower.includes("pause") || lower.includes("skip") || lower.includes("block")) {
    return "bg-amber-500/10 text-amber-300 border-amber-500/25";
  }
  if (event?.includes("AGENT")) {
    return "bg-primary/10 text-primary border-primary/25";
  }
  return "bg-blue-500/10 text-blue-300 border-blue-500/25";
}

function getLogKey(log: WebhookLogItem, index: number): string {
  if (log.id !== undefined && log.id !== null && String(log.id).trim() !== "") {
    return String(log.id);
  }
  return `${log.created_at || "no-ts"}-${log.event || "evt"}-${log.instance_name || "inst"}-${index}`;
}

type LogSummary = {
  channel: "Instagram" | "WhatsApp" | null;
  statusKind: "error" | "paused" | "ok" | "info";
  headline: string;
  detail: string | null;
};

function summarizeLogPayload(log: WebhookLogItem): LogSummary {
  const payload =
    log.payload && typeof log.payload === "object" && !Array.isArray(log.payload)
      ? (log.payload as Record<string, unknown>)
      : null;

  const rawText = payload ? JSON.stringify(payload) : String(log.payload ?? "");
  const inst = (log.instance_name || "").toLowerCase();
  const isIg =
    payload?.channel === "instagram" ||
    inst.startsWith("ig:") ||
    inst.includes("instagram") ||
    (typeof payload?.remoteJid === "string" && payload.remoteJid.startsWith("ig:")) ||
    (typeof payload?.remote_jid === "string" && payload.remote_jid.startsWith("ig:"));
  const channel: "Instagram" | "WhatsApp" | null = isIg
    ? "Instagram"
    : log.instance_name || payload?.remoteJid || payload?.remote_jid
      ? "WhatsApp"
      : null;

  const errorText =
    typeof payload?.error === "string" && payload.error.trim()
      ? payload.error.trim()
      : typeof payload?.errorMessage === "string" && payload.errorMessage.trim()
        ? payload.errorMessage.trim()
        : null;

  const pauseReason =
    typeof payload?.pause_reason === "string" && payload.pause_reason.trim()
      ? payload.pause_reason.trim()
      : typeof payload?.reason === "string" && payload.reason.trim()
        ? payload.reason.trim()
        : typeof payload?.blocked_reason === "string" && payload.blocked_reason.trim()
          ? payload.blocked_reason.trim()
          : null;

  const statusRaw =
    typeof payload?.status === "string" && payload.status.trim()
      ? payload.status.trim()
      : typeof payload?.bot_status === "string" && payload.bot_status.trim()
        ? payload.bot_status.trim()
        : null;

  const messagePreview =
    typeof payload?.message === "string" && payload.message.trim()
      ? payload.message.trim()
      : typeof payload?.reply === "string" && payload.reply.trim()
        ? payload.reply.trim()
        : typeof payload?.text === "string" && payload.text.trim()
          ? payload.text.trim()
          : null;

  if (errorText || log.event.toLowerCase().includes("error")) {
    return {
      channel,
      statusKind: "error",
      headline: errorText || "Erro registrado no evento",
      detail: messagePreview || statusRaw,
    };
  }

  if (
    pauseReason ||
    statusRaw === "bot_paused" ||
    statusRaw === "paused_manual" ||
    statusRaw === "human_takeover"
  ) {
    return {
      channel,
      statusKind: "paused",
      headline: pauseReason || `Pausado (${statusRaw})`,
      detail: messagePreview,
    };
  }

  if (statusRaw === "ok" || statusRaw === "sent" || statusRaw === "replied" || log.event.includes("AGENT")) {
    return {
      channel,
      statusKind: "ok",
      headline: messagePreview || (statusRaw ? `Status: ${statusRaw}` : "Processado com sucesso"),
      detail: statusRaw && messagePreview ? `Status: ${statusRaw}` : null,
    };
  }

  return {
    channel,
    statusKind: "info",
    headline: messagePreview || rawText.slice(0, 120) || "Sem conteúdo detalhado",
    detail: statusRaw,
  };
}

export function LogsTab({
  webhookLogs,
  setWebhookLogs,
  expandedLogs,
  toggleLog,
  agentsList = [],
  filters,
  onFiltersChange,
  onRefresh,
  onClearLocal,
  onLoadMore,
  hasMore = false,
  loadingLogs = false,
  loadingMore = false,
}: {
  webhookLogs: WebhookLogItem[];
  setWebhookLogs: (v: WebhookLogItem[]) => void;
  expandedLogs: string[];
  toggleLog: (key: string) => void;
  agentsList?: Array<{ id: number; name: string }>;
  filters?: LogsFilterState;
  onFiltersChange?: (next: LogsFilterState) => void;
  onRefresh?: () => void;
  onClearLocal?: () => void;
  onLoadMore?: () => void;
  hasMore?: boolean;
  loadingLogs?: boolean;
  loadingMore?: boolean;
}) {
  const activeFilters: LogsFilterState = filters ?? {
    agentId: "all",
    channel: "all",
    event: "",
    query: "",
  };

  const handleClear = () => {
    if (onClearLocal) {
      onClearLocal();
    } else {
      setWebhookLogs([]);
    }
  };

  return (
    <section className="space-y-5">
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-3">
          <div className="p-2.5 rounded-xl bg-blue-500/15 text-blue-300 shrink-0">
            <Activity className="w-5 h-5" />
          </div>
          <div>
            <h3 className="text-base font-semibold text-foreground">Logs de webhook</h3>
            <p className="text-xs text-muted-foreground mt-0.5">
              Monitore eventos recebidos, erros e motivos de pausa em tempo real.
            </p>
          </div>
        </div>
        <div className="flex items-center gap-2">
          {onRefresh && (
            <Button
              onClick={onRefresh}
              variant="outline"
              size="sm"
              disabled={loadingLogs}
              className="h-9 gap-2 text-xs border-border bg-card/70"
            >
              <RefreshCw className={cn("w-3.5 h-3.5", loadingLogs && "animate-spin")} />
              Atualizar
            </Button>
          )}
          <Button
            onClick={handleClear}
            variant="ghost"
            size="sm"
            title="Limpa apenas a visualização local nesta sessão (não apaga do banco). Use Atualizar para recarregar."
            className="h-9 text-red-300 hover:bg-red-500/10 gap-2 font-medium text-xs"
          >
            <Trash2 className="w-3.5 h-3.5" /> Limpar visualização
          </Button>
        </div>
      </div>

      {/* Filtros */}
      {onFiltersChange && (
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2.5 rounded-xl border border-border/80 bg-card/60 p-3">
          <select
            aria-label="Filtrar logs por agente"
            value={activeFilters.agentId}
            onChange={(e) => onFiltersChange({ ...activeFilters, agentId: e.target.value })}
            className="h-9 rounded-lg border border-border bg-background px-2.5 text-xs text-foreground focus:outline-none focus:ring-2 focus:ring-primary/40"
          >
            <option value="all">Todos os agentes</option>
            {agentsList.map((ag) => (
              <option key={ag.id} value={String(ag.id)}>
                {ag.name}
              </option>
            ))}
          </select>

          <select
            aria-label="Filtrar logs por canal"
            value={activeFilters.channel}
            onChange={(e) =>
              onFiltersChange({
                ...activeFilters,
                channel: e.target.value as LogsFilterState["channel"],
              })
            }
            className="h-9 rounded-lg border border-border bg-background px-2.5 text-xs text-foreground focus:outline-none focus:ring-2 focus:ring-primary/40"
          >
            <option value="all">Todos os canais</option>
            <option value="whatsapp">WhatsApp</option>
            <option value="instagram">Instagram</option>
          </select>

          <select
            aria-label="Filtrar logs por tipo de evento"
            value={activeFilters.event}
            onChange={(e) => onFiltersChange({ ...activeFilters, event: e.target.value })}
            className="h-9 rounded-lg border border-border bg-background px-2.5 text-xs text-foreground focus:outline-none focus:ring-2 focus:ring-primary/40"
          >
            <option value="">Todos os eventos</option>
            <option value="AGENT">Eventos da IA (AGENT)</option>
            <option value="error">Apenas erros</option>
            <option value="messages">Mensagens recebidas</option>
            <option value="pause">Pausas / bloqueios</option>
          </select>

          <div className="relative">
            <Search className="w-3.5 h-3.5 text-muted-foreground absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
            <Input
              aria-label="Buscar nos logs"
              placeholder="Buscar instância, erro ou payload..."
              value={activeFilters.query}
              onChange={(e) => onFiltersChange({ ...activeFilters, query: e.target.value })}
              className="h-9 pl-8 text-xs bg-background border-border"
            />
          </div>
        </div>
      )}

      {/* Lista de logs */}
      <div className="border border-white/[0.08] bg-card/80 rounded-xl shadow-none overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead>
              <tr className="bg-white/[0.02] text-muted-foreground font-medium">
                <th className="px-4 py-3 w-28">Horário</th>
                <th className="px-4 py-3 w-44">Evento</th>
                <th className="px-4 py-3 w-40">Instância / Canal</th>
                <th className="px-4 py-3 min-w-[220px]">Resumo</th>
                <th className="px-4 py-3 w-20 text-right">Ações</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-white/[0.04]">
              {webhookLogs.length === 0 && (
                <tr>
                  <td colSpan={5} className="px-4 py-12 text-center text-muted-foreground italic">
                    Nenhum log recebido nesta sessão.
                  </td>
                </tr>
              )}
              {webhookLogs.map((log, i) => {
                const rowKey = getLogKey(log, i);
                const isExpanded = expandedLogs.includes(rowKey);
                const summary = summarizeLogPayload(log);
                const payloadJson = JSON.stringify(log.payload ?? {}, null, 2);

                return (
                  <Fragment key={rowKey}>
                    <tr className="hover:bg-white/[0.02] transition-colors">
                      <td className="px-4 py-3 whitespace-nowrap text-muted-foreground tabular-nums">
                        {log.created_at ? new Date(log.created_at).toLocaleTimeString("pt-BR") : "—"}
                      </td>
                      <td className="px-4 py-3">
                        <span
                          className={cn(
                            "inline-flex items-center px-2 py-0.5 rounded-md text-xs font-medium border",
                            eventStyle(log.event),
                          )}
                        >
                          {log.event}
                        </span>
                      </td>
                      <td className="px-4 py-3">
                        <div className="flex flex-col gap-1">
                          <span className="font-mono text-foreground/85 truncate max-w-[160px]">
                            {log.instance_name || "—"}
                          </span>
                          {summary.channel && (
                            <span className="text-xs text-muted-foreground">{summary.channel}</span>
                          )}
                        </div>
                      </td>
                      <td className="px-4 py-3">
                        <div className="flex items-start gap-2 max-w-[360px]">
                          {summary.statusKind === "error" && (
                            <AlertTriangle className="w-3.5 h-3.5 text-red-400 shrink-0 mt-0.5" />
                          )}
                          {summary.statusKind === "paused" && (
                            <PauseCircle className="w-3.5 h-3.5 text-amber-300 shrink-0 mt-0.5" />
                          )}
                          {summary.statusKind === "ok" && (
                            <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400 shrink-0 mt-0.5" />
                          )}
                          <div className="min-w-0">
                            <p
                              className={cn(
                                "truncate font-medium",
                                summary.statusKind === "error"
                                  ? "text-red-300"
                                  : summary.statusKind === "paused"
                                    ? "text-amber-200"
                                    : "text-foreground/90",
                              )}
                              title={summary.headline}
                            >
                              {summary.headline}
                            </p>
                            {summary.detail && (
                              <p className="truncate text-muted-foreground" title={summary.detail}>
                                {summary.detail}
                              </p>
                            )}
                          </div>
                        </div>
                      </td>
                      <td className="px-4 py-3">
                        <div className="flex items-center justify-end gap-1">
                          <Button
                            onClick={() => toggleLog(rowKey)}
                            size="icon"
                            variant="ghost"
                            className="h-8 w-8 text-muted-foreground hover:text-foreground hover:bg-white/[0.05] rounded-md"
                            aria-label={isExpanded ? "Recolher detalhes do log" : "Expandir detalhes do log"}
                            title={isExpanded ? "Recolher" : "Expandir"}
                          >
                            {isExpanded ? (
                              <ChevronUp className="w-3.5 h-3.5" />
                            ) : (
                              <ChevronDown className="w-3.5 h-3.5" />
                            )}
                          </Button>
                          <CopyButton text={payloadJson} label="" />
                        </div>
                      </td>
                    </tr>

                    {isExpanded && (
                      <tr className="bg-black/30">
                        <td colSpan={5} className="px-6 py-5">
                          <div className="space-y-3">
                            <div className="flex items-center justify-between">
                              <h5 className="text-xs font-medium text-muted-foreground flex items-center gap-2">
                                <Info className="w-3.5 h-3.5" /> Detalhes do evento
                              </h5>
                              <Button
                                onClick={() => toggleLog(rowKey)}
                                size="icon"
                                variant="ghost"
                                aria-label="Fechar detalhes"
                                className="h-7 w-7 text-muted-foreground hover:text-foreground"
                              >
                                <ChevronUp className="w-4 h-4" />
                              </Button>
                            </div>
                            <pre className="bg-black/40 border border-white/[0.06] p-4 rounded-lg text-xs font-mono leading-relaxed overflow-x-auto text-foreground/85">
                              {payloadJson}
                            </pre>
                          </div>
                        </td>
                      </tr>
                    )}
                  </Fragment>
                );
              })}
            </tbody>
          </table>
        </div>

        {hasMore && onLoadMore && (
          <div className="border-t border-white/[0.06] p-3 flex justify-center bg-white/[0.01]">
            <Button
              variant="outline"
              size="sm"
              disabled={loadingMore}
              onClick={onLoadMore}
              className="h-9 gap-2 text-xs border-border"
            >
              {loadingMore && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
              {loadingMore ? "Carregando..." : "Carregar mais logs"}
            </Button>
          </div>
        )}
      </div>
    </section>
  );
}