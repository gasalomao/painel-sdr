"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import {
  AlertTriangle,
  ArrowDownToLine,
  CheckCircle2,
  Copy,
  Cpu,
  Terminal,
} from "lucide-react";
import styles from "@/app/sites/sites.module.css";
import {
  formatLogTimePt,
  isCancelledPreviewStatus,
  isFailedPreviewStatus,
  previewLiveLogSourceLabel,
  previewStatusLabel,
  type PreviewActiveMode,
  type PreviewEditRequest,
  type PreviewLiveLogArchiveEntry,
  type PreviewLiveLogEntry,
} from "./types";

type LogFilter = "all" | "opencode" | "alerts";

export interface PreviewLiveConsoleProps {
  logs: PreviewLiveLogEntry[];
  history?: PreviewLiveLogArchiveEntry[];
  isActive: boolean;
  status: string | null | undefined;
  activeMode?: PreviewActiveMode | null;
  liveModelUsed?: string | null;
  configuredModel?: string | null;
  lastEditRequest?: PreviewEditRequest | null;
}

const OPENCODE_SOURCES = new Set<PreviewLiveLogEntry["source"]>([
  "opencode",
  "bridge",
  "impeccable",
  "edit",
]);

function resolveExecutionBadge(
  status: string | null | undefined,
  isActive: boolean,
  activeMode: PreviewActiveMode | null | undefined,
): { label: string; cls: string } {
  if (isActive) {
    if (status === "PREVIA_RETRY_PENDENTE") {
      return { label: "Aguardando nova tentativa", cls: styles.statusWait };
    }
    if (activeMode === "edit") {
      return { label: "Editando (/impeccable)", cls: styles.statusRunning };
    }
    if (activeMode === "repair") {
      return { label: "Reparando em execução", cls: styles.statusRunning };
    }
    return { label: previewStatusLabel(status), cls: styles.statusRunning };
  }
  if (isCancelledPreviewStatus(status)) {
    return { label: "Cancelado", cls: styles.statusCancelled };
  }
  if (isFailedPreviewStatus(status)) {
    return { label: "Com falha", cls: styles.statusFailed };
  }
  if (status) {
    return { label: previewStatusLabel(status), cls: styles.statusReady };
  }
  return { label: "Sem execução ativa", cls: styles.statusCancelled };
}

function logLevelClass(level: PreviewLiveLogEntry["level"]): string {
  switch (level) {
    case "success":
      return styles.liveLogRowSuccess;
    case "warn":
      return styles.liveLogRowWarn;
    case "error":
      return styles.liveLogRowError;
    case "step":
      return styles.liveLogRowStep;
    case "tool":
      return styles.liveLogRowTool;
    default:
      return "";
  }
}

export function PreviewLiveConsole({
  logs,
  history = [],
  isActive,
  status,
  activeMode = null,
  liveModelUsed = null,
  configuredModel = null,
  lastEditRequest = null,
}: PreviewLiveConsoleProps): React.JSX.Element {
  const [filter, setFilter] = useState<LogFilter>("all");
  const [autoScroll, setAutoScroll] = useState(true);
  const [selectedArchiveKey, setSelectedArchiveKey] = useState<string | null>(null);
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);

  const archiveKeyOf = (item: PreviewLiveLogArchiveEntry): string =>
    `${item.runId}#${item.attempt ?? item.archivedAt}`;

  const selectedArchive = useMemo(
    () =>
      selectedArchiveKey
        ? history.find((item) => archiveKeyOf(item) === selectedArchiveKey) ?? null
        : null,
    [history, selectedArchiveKey],
  );

  const displayedLogs = selectedArchive ? selectedArchive.logs : logs;

  const sortedLogs = useMemo(
    () => [...displayedLogs].sort((a, b) => a.seq - b.seq),
    [displayedLogs],
  );

  const alertsCount = useMemo(
    () => sortedLogs.filter((entry) => entry.level === "warn" || entry.level === "error").length,
    [sortedLogs],
  );

  const filteredLogs = useMemo(() => {
    if (filter === "opencode") {
      return sortedLogs.filter((entry) => OPENCODE_SOURCES.has(entry.source));
    }
    if (filter === "alerts") {
      return sortedLogs.filter((entry) => entry.level === "warn" || entry.level === "error");
    }
    return sortedLogs;
  }, [sortedLogs, filter]);

  useEffect(() => {
    if (selectedArchive || !autoScroll || !scrollContainerRef.current) return;
    const container = scrollContainerRef.current;
    container.scrollTop = container.scrollHeight;
  }, [filteredLogs.length, autoScroll, selectedArchive]);

  const orderedHistory = useMemo(() => [...history].reverse(), [history]);

  const effectiveModel = (
    selectedArchive
      ? selectedArchive.modelUsed || ""
      : liveModelUsed || configuredModel || ""
  ).trim();
  const hasFailover = Boolean(
    !selectedArchive &&
      liveModelUsed &&
      configuredModel &&
      liveModelUsed.trim().length > 0 &&
      configuredModel.trim().length > 0 &&
      liveModelUsed.trim() !== configuredModel.trim(),
  );
  const execBadge = resolveExecutionBadge(status, isActive, activeMode);

  async function handleCopyLogs(): Promise<void> {
    const source = filteredLogs.length > 0 ? filteredLogs : sortedLogs;
    if (source.length === 0) {
      toast.info("Ainda não há logs para copiar.");
      return;
    }
    const text = source
      .map(
        (entry) =>
          `[${formatLogTimePt(entry.ts)}] [${previewLiveLogSourceLabel(entry.source)}] ${entry.message}`,
      )
      .join("\n");
    try {
      await navigator.clipboard.writeText(text);
      toast.success("Logs copiados para a área de transferência.");
    } catch {
      toast.error("Não foi possível copiar os logs automaticamente.");
    }
  }

  return (
    <section
      className={styles.liveConsole}
      aria-label="Console de logs ao vivo da geração e edição"
    >
      <header className={styles.liveConsoleHeader}>
        <div className={styles.liveConsoleStatusGroup}>
          <span className={`${styles.statusPill} ${execBadge.cls}`}>
            <Terminal className="size-3.5 shrink-0" aria-hidden="true" />
            <span>{execBadge.label}</span>
          </span>

          {effectiveModel && (
            <span className={styles.liveConsoleModelTag} title={`Modelo ativo: ${effectiveModel}`}>
              <Cpu className="size-3.5 shrink-0 text-[#6ee7b7]" aria-hidden="true" />
              <code className={styles.monoCode}>{effectiveModel}</code>
            </span>
          )}

          {hasFailover && (
            <span
              className={`${styles.statusPill} ${styles.statusWait}`}
              title={`Configurado originalmente: ${configuredModel}`}
            >
              <AlertTriangle className="size-3.5 shrink-0" aria-hidden="true" />
              <span>Failover ativo</span>
            </span>
          )}
        </div>

        <div className={styles.liveConsoleControls}>
          <div className={styles.viewportTabs} role="group" aria-label="Filtrar logs ao vivo">
            <button
              type="button"
              className={styles.viewportBtn}
              aria-pressed={filter === "all"}
              onClick={() => setFilter("all")}
            >
              <span>Tudo ({sortedLogs.length})</span>
            </button>
            <button
              type="button"
              className={styles.viewportBtn}
              aria-pressed={filter === "opencode"}
              onClick={() => setFilter("opencode")}
            >
              <span>OpenCode</span>
            </button>
            <button
              type="button"
              className={styles.viewportBtn}
              aria-pressed={filter === "alerts"}
              onClick={() => setFilter("alerts")}
            >
              <span>Alertas ({alertsCount})</span>
            </button>
          </div>

          <button
            type="button"
            className={styles.actionBtn}
            aria-pressed={autoScroll}
            onClick={() => setAutoScroll((prev) => !prev)}
            title="Rolar automaticamente para novos eventos"
          >
            <ArrowDownToLine className="size-3.5" aria-hidden="true" />
            <span>Auto-scroll</span>
          </button>

          <button
            type="button"
            className={styles.actionBtn}
            disabled={sortedLogs.length === 0}
            onClick={() => void handleCopyLogs()}
          >
            <Copy className="size-3.5" aria-hidden="true" />
            <span>Copiar logs</span>
          </button>
        </div>
      </header>

      {orderedHistory.length > 0 && (
        <div className={styles.liveConsoleContextBar}>
          <div
            className={styles.viewportTabs}
            role="group"
            aria-label="Selecionar tentativa de logs"
          >
            <button
              type="button"
              className={styles.viewportBtn}
              aria-pressed={selectedArchive === null}
              onClick={() => setSelectedArchiveKey(null)}
            >
              <span>Atual ({logs.length})</span>
            </button>
            {orderedHistory.map((item) => {
              const modeLabel =
                item.mode === "edit" ? "Edição" : item.mode === "repair" ? "Reparo" : "Tent.";
              const itemKey = archiveKeyOf(item);
              const titleParts = [
                item.attempt ? `Tentativa ${item.attempt}` : modeLabel,
                formatLogTimePt(item.archivedAt),
                item.modelUsed || null,
                item.lastError || null,
              ].filter(Boolean);
              return (
                <button
                  key={itemKey}
                  type="button"
                  className={styles.viewportBtn}
                  aria-pressed={selectedArchive !== null && archiveKeyOf(selectedArchive) === itemKey}
                  onClick={() => setSelectedArchiveKey(itemKey)}
                  title={titleParts.join(" · ")}
                >
                  <span>
                    {item.attempt ? `${modeLabel} ${item.attempt}` : modeLabel} ({item.logs.length})
                  </span>
                </button>
              );
            })}
          </div>
        </div>
      )}

      {selectedArchive && (
        <div className={styles.liveConsoleContextBar}>
          <span>
            Histórico arquivado em{" "}
            <strong className="text-[#edf2ee]">{formatLogTimePt(selectedArchive.archivedAt)}</strong>
            {selectedArchive.attempt ? ` · Tentativa ${selectedArchive.attempt}` : ""}
            {selectedArchive.modelUsed ? ` · ${selectedArchive.modelUsed}` : ""}
            {selectedArchive.lastError ? ` · Erro: ${selectedArchive.lastError}` : ""}
          </span>
        </div>
      )}

      {!selectedArchive && lastEditRequest && activeMode === "edit" && (
        <div className={styles.liveConsoleContextBar}>
          <span>
            Edição ativa: <strong className="text-[#edf2ee]">{lastEditRequest.command}</strong>
            {lastEditRequest.instruction ? ` — ${lastEditRequest.instruction}` : ""}
          </span>
        </div>
      )}

      <div ref={scrollContainerRef} className={styles.liveConsoleBody} role="log" aria-live="polite">
        {sortedLogs.length === 0 ? (
          <div className={styles.liveConsoleEmpty}>
            <Terminal className="size-6 text-[#6ee7b7]" aria-hidden="true" />
            <h3>Aguardando eventos da execução</h3>
            <p>
              Assim que o worker iniciar Maps, Paleta, OpenCode, Bridge IA, Impeccable, Check Físico ou Vercel, cada passo aparecerá aqui em tempo real.
            </p>
          </div>
        ) : filteredLogs.length === 0 ? (
          <div className={styles.liveConsoleEmpty}>
            <CheckCircle2 className="size-6 text-[#6ee7b7]" aria-hidden="true" />
            <h3>Nenhum evento corresponde ao filtro selecionado</h3>
            <p>
              Altere para &ldquo;Tudo&rdquo; para visualizar os {sortedLogs.length} evento(s) registrados nesta execução.
            </p>
          </div>
        ) : (
          <ol className={styles.liveLogList}>
            {filteredLogs.map((entry) => (
              <li
                key={`${entry.seq}-${entry.ts}`}
                className={`${styles.liveLogRow} ${logLevelClass(entry.level)}`}
              >
                <time className={styles.liveLogTime} dateTime={entry.ts}>
                  {formatLogTimePt(entry.ts)}
                </time>
                <span className={styles.liveLogSource}>
                  {previewLiveLogSourceLabel(entry.source)}
                </span>
                <span className={styles.liveLogMessage}>{entry.message}</span>
              </li>
            ))}
          </ol>
        )}
      </div>
    </section>
  );
}
