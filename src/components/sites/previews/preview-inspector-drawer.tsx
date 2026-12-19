"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  Clock,
  Copy,
  Download,
  ExternalLink,
  Eye,
  History,
  Loader2,
  Maximize2,
  Minimize2,
  Monitor,
  Palette,
  RefreshCw,
  RotateCcw,
  Send,
  ShieldCheck,
  Smartphone,
  Square,
  Tablet,
  Terminal,
  Trash2,
  Wrench,
  X,
} from "lucide-react";
import styles from "@/app/sites/sites.module.css";
import { Button } from "@/components/ui/button";
import { useAiModels } from "@/hooks/use-ai-models";
import { ModelOptions } from "@/components/ai-module-shared";
import { PreviewAiEditorPanel } from "./preview-ai-editor-panel";
import { PreviewLiveConsole } from "./preview-live-console";
import {
  ACTIVE_PREVIEW_STATUSES,
  AWAITING_DELIVERY_PREVIEW_STATUSES,
  FAILED_PREVIEW_STATUSES,
  PREVIEW_RETRY_MODE_OPTIONS,
  READY_PREVIEW_STATUSES,
  SitesApiError,
  extractErrorMessage,
  filterCompatibleAutonomousModels,
  formatBytesPt,
  formatDurationMs,
  formatRelativePt,
  formatRemainingTtl,
  formatRetryCountdownPt,
  isCancelledPreviewStatus,
  isFailedPreviewStatus,
  jsonInit,
  logoTreatmentLabel,
  previewLiveLogSourceLabel,
  previewStatusLabel,
  safeHttpUrl,
  safeLogoDataUrl,
  sitesApiRequest,
  triggerZipDownload,
  type PreviewActiveMode,
  type PreviewDetail,
  type PreviewRetryMode,
} from "./types";

type ViewportKey = "desktop" | "tablet" | "mobile";

const VIEWPORTS: Record<ViewportKey, { label: string; width: number; dims: string }> = {
  desktop: { label: "Desktop", width: 1440, dims: "1440px" },
  tablet: { label: "Tablet", width: 768, dims: "768px" },
  mobile: { label: "Mobile", width: 390, dims: "390px" },
};

function isSafeEmbedTargetUrl(raw: string | null | undefined): string | null {
  const url = safeHttpUrl(raw);
  if (!url) return null;
  try {
    const parsed = new URL(url);
    // Nunca carregar rota rastreada /p/<token> dentro do iframe (bloqueada por X-Frame-Options e contamina cliques).
    if (/^\/p\/[^/]+/i.test(parsed.pathname)) {
      return null;
    }
    return parsed.toString();
  } catch {
    return null;
  }
}

function normalizeQaViolations(
  raw: unknown,
): Array<{ code: string; message: string }> {
  if (!Array.isArray(raw)) return [];
  const out: Array<{ code: string; message: string }> = [];
  for (const entry of raw) {
    if (typeof entry === "string" && entry.trim()) {
      out.push({ code: "", message: entry.trim() });
      continue;
    }
    if (entry && typeof entry === "object") {
      const rec = entry as {
        code?: unknown;
        rule?: unknown;
        selector?: unknown;
        message?: unknown;
      };
      const code =
        (typeof rec.code === "string" && rec.code.trim()) ||
        (typeof rec.rule === "string" && rec.rule.trim()) ||
        "";
      const message = typeof rec.message === "string" ? rec.message.trim() : "";
      const selector =
        typeof rec.selector === "string" && rec.selector.trim()
          ? ` (${rec.selector.trim()})`
          : "";
      if (code || message) {
        out.push({ code, message: `${message || code}${selector}` });
      }
    }
  }
  return out;
}

export interface PreviewInspectorDrawerProps {
  leadId: number | null;
  initialView?: "preview" | "logs";
  activeEditModel?: string | null;
  onClose: () => void;
  onMutated?: () => void;
}

export function PreviewInspectorDrawer({
  leadId,
  initialView = "preview",
  activeEditModel = null,
  onClose,
  onMutated,
}: PreviewInspectorDrawerProps): React.JSX.Element | null {
  const [detail, setDetail] = useState<PreviewDetail | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [activeView, setActiveView] = useState<"preview" | "logs">(initialView);
  const [viewport, setViewport] = useState<ViewportKey>("desktop");
  const [fullscreen, setFullscreen] = useState(false);
  const [iframeKey, setIframeKey] = useState(0);
  const [iframeLoadedKey, setIframeLoadedKey] = useState<string | null>(null);
  const [iframeTimedOutKey, setIframeTimedOutKey] = useState<string | null>(null);
  const [downloadingZip, setDownloadingZip] = useState(false);
  const [delivering, setDelivering] = useState(false);
  const [regenConfirmOpen, setRegenConfirmOpen] = useState(false);
  const [regenerating, setRegenerating] = useState(false);
  const [selectedOverrideModel, setSelectedOverrideModel] = useState("");
  const [retryModeSelection, setRetryModeSelection] = useState<{
    detailKey: string;
    mode: PreviewRetryMode;
  } | null>(null);
  const [stopping, setStopping] = useState(false);
  const [deleteConfirmOpen, setDeleteConfirmOpen] = useState(false);
  const [protectedDeletePrompt, setProtectedDeletePrompt] = useState<string | null>(null);
  const [deleting, setDeleting] = useState(false);
  const closeButtonRef = useRef<HTMLButtonElement>(null);
  const pollInFlightRef = useRef(false);
  const onMutatedRef = useRef(onMutated);
  useEffect(() => {
    onMutatedRef.current = onMutated;
  }, [onMutated]);
  const prevStateRef = useRef<{
    id: number | null;
    isActive: boolean;
    activeMode: PreviewActiveMode | null;
    lastEditError: string | null;
  }>({
    id: null,
    isActive: false,
    activeMode: null,
    lastEditError: null,
  });

  const detailStatus = detail?.previaStatus ?? null;
  const isDetailActive = Boolean(detailStatus && ACTIVE_PREVIEW_STATUSES.has(detailStatus));
  const isDetailRetryPending = detailStatus === "PREVIA_RETRY_PENDENTE";
  const isDetailCancelled = isCancelledPreviewStatus(detailStatus);
  const isDetailFailed = Boolean(
    detailStatus && FAILED_PREVIEW_STATUSES.has(detailStatus) && !isDetailCancelled,
  );
  const isDetailAwaiting = Boolean(
    detailStatus && AWAITING_DELIVERY_PREVIEW_STATUSES.has(detailStatus),
  );
  const isDetailReady = Boolean(detailStatus && READY_PREVIEW_STATUSES.has(detailStatus));
  const showRecoveryPanel = isDetailFailed || isDetailCancelled || isDetailRetryPending;

  const embedUrl = isSafeEmbedTargetUrl(detail?.targetUrl);
  const trackedUrl = safeHttpUrl(detail?.trackedUrl);
  const hasEditableBase = Boolean(
    detail &&
      (detail.hasZip ||
        detail.archive?.sizeBytes ||
        detail.archive?.path ||
        detail.archive?.fileName ||
        detail.hasRecoverableHtml ||
        embedUrl ||
        trackedUrl),
  );

  const { models: aiModels, loading: aiModelsLoading } = useAiModels({
    enabled: leadId !== null && (regenConfirmOpen || showRecoveryPanel || hasEditableBase),
  });
  const compatibleModels = useMemo(() => filterCompatibleAutonomousModels(aiModels), [aiModels]);

  const loadDetail = useCallback(
    async (id: number, signal?: AbortSignal, opts?: { silent?: boolean }) => {
      const silent = Boolean(opts?.silent);
      if (silent && pollInFlightRef.current) return;
      if (silent) pollInFlightRef.current = true;
      if (!silent) {
        setLoading(true);
        setError("");
      }
      try {
        const res = await sitesApiRequest<{ ok: boolean; preview: PreviewDetail }>(
          `/api/sites/previews/${id}`,
          { signal },
        );
        if (signal?.aborted) return;

        const nextPreview = res.preview;
        const nextStatus = nextPreview.previaStatus ?? null;
        const nextActive = Boolean(nextStatus && ACTIVE_PREVIEW_STATUSES.has(nextStatus));
        const nextCancelled = isCancelledPreviewStatus(nextStatus);
        const nextFailed = isFailedPreviewStatus(nextStatus) && !nextCancelled;
        const prev = prevStateRef.current;

        if (prev.id === nextPreview.id && prev.isActive && !nextActive) {
          setIframeLoadedKey(null);
          setIframeTimedOutKey(null);
          setIframeKey((k) => k + 1);
          onMutatedRef.current?.();
          if (nextPreview.lastEditError && nextPreview.lastEditError !== prev.lastEditError) {
            toast.error(nextPreview.lastEditError);
          } else if (nextFailed) {
            toast.error(nextPreview.error || "A execução foi interrompida com falha.");
          } else if (nextCancelled) {
            toast.info("Execução cancelada.");
          } else if (prev.activeMode === "edit") {
            toast.success("Ajuste com IA (/impeccable) aplicado e publicado.");
          } else {
            toast.success("Prévia concluída e pronta para visualização.");
          }
        }

        prevStateRef.current = {
          id: nextPreview.id,
          isActive: nextActive,
          activeMode: nextPreview.activeMode ?? null,
          lastEditError: nextPreview.lastEditError ?? null,
        };
        setDetail(nextPreview);
      } catch (err) {
        if (!signal?.aborted && !silent) {
          setError(extractErrorMessage(err, "Não foi possível carregar os detalhes da prévia."));
        }
      } finally {
        if (silent) pollInFlightRef.current = false;
        if (!signal?.aborted && !silent) {
          setLoading(false);
        }
      }
    },
    [],
  );

  useEffect(() => {
    if (leadId === null) {
      prevStateRef.current = {
        id: null,
        isActive: false,
        activeMode: null,
        lastEditError: null,
      };
      return;
    }
    const controller = new AbortController();
    prevStateRef.current = {
      id: null,
      isActive: false,
      activeMode: null,
      lastEditError: null,
    };
    void Promise.resolve().then(() => {
      if (controller.signal.aborted) return;
      setDetail(null);
      setError("");
      setActiveView(initialView);
      setFullscreen(false);
      setRegenConfirmOpen(false);
      setSelectedOverrideModel("");
      setRetryModeSelection(null);
      setDeleteConfirmOpen(false);
      setProtectedDeletePrompt(null);
      void loadDetail(leadId, controller.signal);
    });
    return () => controller.abort();
  }, [leadId, initialView, loadDetail]);

  // Polling silencioso a cada 2500ms enquanto a execução está ativa e a aba visível.
  useEffect(() => {
    if (leadId === null || !isDetailActive) return;

    const controller = new AbortController();
    const poll = () => {
      if (typeof document !== "undefined" && document.visibilityState !== "visible") return;
      void loadDetail(leadId, controller.signal, { silent: true });
    };

    const interval = window.setInterval(poll, 2500);
    const onVisibility = () => {
      if (document.visibilityState === "visible") {
        void loadDetail(leadId, controller.signal, { silent: true });
      }
    };
    document.addEventListener("visibilitychange", onVisibility);

    return () => {
      controller.abort();
      window.clearInterval(interval);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [leadId, isDetailActive, loadDetail]);

  useEffect(() => {
    if (leadId === null) return;
    closeButtonRef.current?.focus();
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        if (fullscreen) {
          setFullscreen(false);
        } else {
          onClose();
        }
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [leadId, fullscreen, onClose]);

  const iframeInstanceKey = embedUrl ? `${embedUrl}-${iframeKey}` : null;
  const iframeLoaded = Boolean(iframeInstanceKey && iframeLoadedKey === iframeInstanceKey);
  const iframeTimedOut = Boolean(iframeInstanceKey && iframeTimedOutKey === iframeInstanceKey);
  const liveLogs = detail?.liveLogs ?? [];
  const liveLogsHistory = detail?.liveLogsHistory ?? [];
  const latestLiveLog =
    liveLogs.length > 0 ? liveLogs[liveLogs.length - 1] : null;

  useEffect(() => {
    if (!iframeInstanceKey) return;
    const activeKey = iframeInstanceKey;
    const timer = window.setTimeout(() => {
      setIframeTimedOutKey(activeKey);
    }, 8000);
    return () => window.clearTimeout(timer);
  }, [iframeInstanceKey]);

  if (leadId === null) return null;

  async function handleCopyText(value: string, label: string): Promise<void> {
    try {
      await navigator.clipboard.writeText(value);
      toast.success(`${label} copiado.`);
    } catch {
      toast.error("Não foi possível copiar automaticamente.");
    }
  }

  async function handleDownloadZip(): Promise<void> {
    if (leadId === null || downloadingZip) return;
    setDownloadingZip(true);
    try {
      const slug = (detail?.nomeNegocio || `previa-${leadId}`)
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-|-$/g, "");
      await triggerZipDownload(leadId, `${slug || `previa-${leadId}`}.zip`);
      toast.success("Download do ZIP offline iniciado.");
    } catch (err) {
      toast.error(extractErrorMessage(err, "Não foi possível baixar o ZIP desta prévia."));
    } finally {
      setDownloadingZip(false);
    }
  }

  async function handleDeliverWhatsApp(): Promise<void> {
    if (leadId === null || delivering) return;
    setDelivering(true);
    try {
      const res = await sitesApiRequest<{ ok: boolean; message?: string; mode?: string }>(
        `/api/sites/previews/${leadId}/deliver`,
        jsonInit({ mode: "auto" }, "POST"),
      );
      toast.success(res.message || "Prévia enviada no WhatsApp do lead.");
      await loadDetail(leadId);
      onMutated?.();
    } catch (err) {
      toast.error(extractErrorMessage(err, "Falha ao enviar a prévia no WhatsApp."));
    } finally {
      setDelivering(false);
    }
  }

  async function handleStopGeneration(): Promise<void> {
    if (leadId === null || stopping) return;
    setStopping(true);
    try {
      const res = await sitesApiRequest<{ ok: boolean; message?: string }>(
        `/api/sites/previews/${leadId}`,
        jsonInit({ action: "cancel" }, "POST"),
      );
      toast.success(res.message || "Geração cancelada.");
      await loadDetail(leadId);
      onMutated?.();
    } catch (err) {
      toast.error(extractErrorMessage(err, "Não foi possível parar a geração."));
    } finally {
      setStopping(false);
    }
  }

  async function handleRegenerate(testMode: boolean): Promise<void> {
    if (leadId === null || regenerating) return;
    setRegenerating(true);
    try {
      const chosenModel = selectedOverrideModel.trim();
      const hasRecoverable = detail?.hasRecoverableHtml === true;
      const effectiveRetryMode = hasRecoverable ? retryMode : undefined;
      const res = await sitesApiRequest<{ ok: boolean; message?: string }>(
        `/api/sites/previews/${leadId}`,
        jsonInit(
          {
            action: "retry",
            ...(chosenModel ? { overrideModel: chosenModel } : {}),
            ...(effectiveRetryMode ? { retryMode: effectiveRetryMode } : {}),
            testMode,
          },
          "POST",
        ),
      );
      toast.success(
        res.message ||
          (effectiveRetryMode === "repair"
            ? testMode
              ? "Correção em-place em Modo Teste enfileirada (sem envio no WhatsApp)."
              : "Correção em-place enfileirada com entrega no WhatsApp ao aprovar."
            : testMode
              ? "Regeração em Modo Teste enfileirada (sem envio no WhatsApp)."
              : "Regeração enfileirada com entrega no WhatsApp ao aprovar."),
      );
      setRegenConfirmOpen(false);
      await loadDetail(leadId);
      onMutated?.();
    } catch (err) {
      toast.error(extractErrorMessage(err, "Não foi possível enfileirar a regeração."));
    } finally {
      setRegenerating(false);
    }
  }

  async function handleDeletePreview(confirmProtected = false): Promise<void> {
    if (leadId === null || deleting) return;
    setDeleting(true);
    try {
      const query = confirmProtected ? "?confirmProtected=true" : "";
      const res = await sitesApiRequest<{ ok: boolean; deletedRow?: boolean; message?: string }>(
        `/api/sites/previews/${leadId}${query}`,
        jsonInit({ confirmProtected }, "DELETE"),
      );
      toast.success(
        res.message ||
          (res.deletedRow
            ? "Prévia de teste excluída com sucesso."
            : "Prévia removida mantendo o cliente intacto no CRM."),
      );
      setDeleteConfirmOpen(false);
      setProtectedDeletePrompt(null);
      onMutated?.();
      onClose();
    } catch (err) {
      if (err instanceof SitesApiError && (err.status === 409 || err.code === "PROTECTED_LEAD")) {
        setProtectedDeletePrompt(err.message);
        setDeleteConfirmOpen(true);
      } else {
        toast.error(extractErrorMessage(err, "Não foi possível excluir a prévia."));
      }
    } finally {
      setDeleting(false);
    }
  }

  const brand = detail?.brand ?? null;
  const logoSrc = safeLogoDataUrl(brand);
  const swatches = (brand?.swatches ?? []).filter((hex) => typeof hex === "string" && hex.trim().length > 0).slice(0, 6);
  const wcagPassed = brand?.wcagPasses ?? brand?.wcagAudit?.passes ?? null;
  const rawQa = detail?.qa ?? null;
  const desktopViolations = normalizeQaViolations(rawQa?.geometry?.desktop?.violations);
  const mobileViolations = normalizeQaViolations(rawQa?.geometry?.mobile?.violations);
  const detectorRawFindings =
    rawQa?.detector?.findings && rawQa.detector.findings.length > 0
      ? rawQa.detector.findings
      : rawQa?.detector?.blockingIssues && rawQa.detector.blockingIssues.length > 0
        ? rawQa.detector.blockingIssues
        : rawQa?.detector?.issues ?? [];
  const detectorViolations = normalizeQaViolations(detectorRawFindings);
  const detectorClean =
    typeof rawQa?.detector?.clean === "boolean" ? rawQa.detector.clean : null;

  const qa = rawQa
    ? {
        score: rawQa.score ?? rawQa.critique?.score ?? null,
        passed: rawQa.passed ?? null,
        summary: rawQa.summary ?? rawQa.critique?.summary ?? null,
        strengths: rawQa.strengths ?? rawQa.critique?.strengths ?? [],
        weaknesses: rawQa.weaknesses ?? rawQa.critique?.weaknesses ?? [],
        totalImages: rawQa.totalImages ?? rawQa.dom?.totalImages ?? null,
        brokenImages: rawQa.brokenImages ?? rawQa.dom?.brokenImages ?? [],
        hasHorizontalOverflow:
          rawQa.hasHorizontalOverflow ?? rawQa.dom?.hasHorizontalOverflow ?? null,
        cssValid: rawQa.cssValid ?? rawQa.css?.valid ?? null,
        cssErrors: rawQa.cssErrors ?? rawQa.css?.errors ?? [],
        httpStatus: rawQa.httpStatus ?? rawQa.http?.status ?? null,
        responseTimeMs: rawQa.responseTimeMs ?? rawQa.http?.responseTimeMs ?? null,
      }
    : null;
  const hasQaDetails = Boolean(
    qa &&
      (qa.score !== null ||
        desktopViolations.length > 0 ||
        mobileViolations.length > 0 ||
        detectorViolations.length > 0 ||
        detectorClean !== null),
  );
  const hasWhatsApp = Boolean(detail?.whatsapp?.hasWhatsApp);
  const deliveredAt =
    detail?.whatsapp?.deliveredAt ||
    detail?.whatsapp?.linkSentAt ||
    detail?.whatsapp?.sentAt ||
    null;
  const wasDelivered = Boolean(detail?.whatsapp?.delivered || deliveredAt);
  const visibleDetailError =
    isDetailReady || isDetailAwaiting ? null : (detail?.error ?? null);
  const hasRecoverableHtml = detail?.hasRecoverableHtml === true;
  const detailRetryKey = detail ? `${detail.id}:${hasRecoverableHtml ? "1" : "0"}` : null;
  const retryMode: PreviewRetryMode =
    retryModeSelection && detailRetryKey && retryModeSelection.detailKey === detailRetryKey
      ? retryModeSelection.mode
      : hasRecoverableHtml
        ? "repair"
        : "rebuild";
  const isRepairRetryMode = hasRecoverableHtml && retryMode === "repair";
  const retryTestActionLabel = hasRecoverableHtml
    ? isRepairRetryMode
      ? regenerating
        ? "Corrigindo..."
        : "Corrigir (Modo teste)"
      : regenerating
        ? "Recriando..."
        : "Recriar (Modo teste)"
    : regenerating
      ? "Enfileirando..."
      : "Regerar (Modo teste)";
  const retryWhatsappActionLabel = hasRecoverableHtml
    ? isRepairRetryMode
      ? "Corrigir e enviar WhatsApp"
      : "Recriar e enviar WhatsApp"
    : "Regerar e enviar WhatsApp";

  function renderRetryModeSelector(groupLabel: string): React.JSX.Element | null {
    if (!hasRecoverableHtml) return null;
    return (
      <div className={styles.retryModeField}>
        <span className={styles.retryModeLabel}>Modo de recuperação</span>
        <div
          className={`${styles.retryModeGroup} ${styles.retryModeGroupStacked}`}
          role="group"
          aria-label={groupLabel}
        >
          {PREVIEW_RETRY_MODE_OPTIONS.map((option) => {
            const selected = retryMode === option.id;
            const OptionIcon = option.id === "repair" ? Wrench : RotateCcw;
            return (
              <button
                key={option.id}
                type="button"
                className={`${styles.retryModeOption} ${
                  option.id === "rebuild" ? styles.retryModeOptionRebuild : ""
                }`}
                aria-pressed={selected}
                disabled={regenerating}
                onClick={() => {
                  if (detailRetryKey) {
                    setRetryModeSelection({ detailKey: detailRetryKey, mode: option.id });
                  }
                }}
              >
                <span className={styles.retryModeOptionTitle}>
                  <OptionIcon className="size-3.5 shrink-0" aria-hidden="true" />
                  <span>{option.label}</span>
                </span>
                <span className={styles.retryModeOptionDesc}>{option.description}</span>
              </button>
            );
          })}
        </div>
      </div>
    );
  }

  const detailStatusClass = isDetailCancelled
    ? styles.statusCancelled
    : isDetailFailed
      ? styles.statusFailed
      : isDetailRetryPending || isDetailAwaiting
        ? styles.statusWait
        : isDetailActive
          ? styles.statusRunning
          : isDetailReady
            ? detail?.testMode
              ? styles.statusTest
              : styles.statusReady
            : styles.statusCancelled;

  return (
    <div
      className={styles.drawerBackdrop}
      role="presentation"
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="preview-inspector-title"
        className={`${styles.drawerPanel} ${fullscreen ? styles.drawerPanelFullscreen : ""}`}
      >
        <header className={styles.drawerHeader}>
          <div className={styles.drawerTitleGroup}>
            <h2 id="preview-inspector-title">
              {detail?.nomeNegocio || (loading ? "Carregando prévia..." : `Prévia #${leadId}`)}
            </h2>
            {detail?.ramoNegocio && (
              <span className={styles.originTag}>{detail.ramoNegocio}</span>
            )}
            {detail?.previaStatus && (
              <span className={`${styles.statusPill} ${detailStatusClass}`}>
                {previewStatusLabel(detail.previaStatus, detail.testMode)}
              </span>
            )}
            {hasRecoverableHtml && (
              <span
                className={styles.recoverableBadge}
                title="Existe HTML salvo pronto para correção em-place sem recriar do zero."
              >
                <Wrench className="size-3 shrink-0" aria-hidden="true" />
                <span>HTML salvo para reparo</span>
              </span>
            )}
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              className={styles.actionBtn}
              onClick={() => setFullscreen((prev) => !prev)}
              aria-label={fullscreen ? "Sair da tela cheia" : "Expandir visualização em tela cheia"}
            >
              {fullscreen ? <Minimize2 className="size-4" aria-hidden="true" /> : <Maximize2 className="size-4" aria-hidden="true" />}
              <span>{fullscreen ? "Sair da tela cheia" : "Tela cheia"}</span>
            </button>
            <button
              ref={closeButtonRef}
              type="button"
              className={styles.actionBtn}
              onClick={onClose}
              aria-label="Fechar inspetor de prévia"
            >
              <X className="size-4" aria-hidden="true" />
              <span>Fechar</span>
            </button>
          </div>
        </header>

        {error ? (
          <div className="p-6">
            <div role="alert" className={styles.errorBanner}>
              <div className={styles.errorBannerCopy}>
                <AlertTriangle className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
                <span>{error}</span>
              </div>
              <Button type="button" variant="outline" onClick={() => void loadDetail(leadId)}>
                Tentar novamente
              </Button>
            </div>
          </div>
        ) : (
          <div className={`${styles.drawerBody} ${fullscreen ? styles.drawerBodyFullscreen : ""}`}>
            <section className={styles.viewerPane} aria-label="Visualização interativa da prévia">
              <div className={styles.viewerToolbar}>
                <div className="flex flex-wrap items-center gap-2">
                  <div className={styles.viewportTabs} role="group" aria-label="Alternar entre prévia e logs ao vivo">
                    <button
                      type="button"
                      className={styles.viewportBtn}
                      aria-pressed={activeView === "preview"}
                      onClick={() => setActiveView("preview")}
                    >
                      <Eye className="size-3.5" aria-hidden="true" />
                      <span>Prévia</span>
                    </button>
                    <button
                      type="button"
                      className={styles.viewportBtn}
                      aria-pressed={activeView === "logs"}
                      onClick={() => setActiveView("logs")}
                    >
                      <Terminal className="size-3.5" aria-hidden="true" />
                      <span>Logs ao vivo ({liveLogs.length})</span>
                    </button>
                  </div>

                  {activeView === "preview" && (
                    <div className={styles.viewportTabs} role="group" aria-label="Tamanho da tela">
                      {(["desktop", "tablet", "mobile"] as const).map((key) => {
                        const Icon = key === "desktop" ? Monitor : key === "tablet" ? Tablet : Smartphone;
                        return (
                          <button
                            key={key}
                            type="button"
                            className={styles.viewportBtn}
                            aria-pressed={viewport === key}
                            onClick={() => setViewport(key)}
                          >
                            <Icon className="size-3.5" aria-hidden="true" />
                            <span>{VIEWPORTS[key].label}</span>
                          </button>
                        );
                      })}
                    </div>
                  )}
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  {activeView === "preview" && (
                    <>
                      <span className={styles.viewportDims}>{VIEWPORTS[viewport].dims}</span>
                      <button
                        type="button"
                        className={styles.actionBtn}
                        disabled={!embedUrl}
                        onClick={() => {
                          setIframeLoadedKey(null);
                          setIframeTimedOutKey(null);
                          setIframeKey((k) => k + 1);
                        }}
                      >
                        <RefreshCw className="size-3.5" aria-hidden="true" />
                        <span>Recarregar</span>
                      </button>
                    </>
                  )}
                  {embedUrl && (
                    <a
                      href={embedUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className={styles.actionBtn}
                    >
                      <ExternalLink className="size-3.5" aria-hidden="true" />
                      <span>Abrir em nova aba</span>
                    </a>
                  )}
                </div>
              </div>

              {activeView === "preview" && embedUrl && isDetailActive && (
                <div className={styles.liveTopStrip} role="status">
                  <div className={styles.liveTopStripCopy}>
                    <Loader2 className="size-3.5 shrink-0 animate-spin text-[#7dd3fc]" aria-hidden="true" />
                    <span className="truncate">
                      {latestLiveLog
                        ? `[${previewLiveLogSourceLabel(latestLiveLog.source)}] ${latestLiveLog.message}`
                        : detail?.activeMode === "edit"
                          ? "Aplicando ajuste cirúrgico com IA (/impeccable)..."
                          : "Execução em andamento..."}
                    </span>
                  </div>
                  <button
                    type="button"
                    className={styles.actionBtn}
                    onClick={() => setActiveView("logs")}
                  >
                    <Terminal className="size-3.5" aria-hidden="true" />
                    <span>Ver logs ao vivo</span>
                  </button>
                </div>
              )}

              <div className={styles.viewerStage}>
                {loading && !detail ? (
                  <div role="status" aria-label="Carregando prévia" className="w-full max-w-3xl space-y-3 p-6">
                    <div className={styles.skeletonBar} style={{ width: "45%", height: "20px" }} />
                    <div className={styles.skeletonBar} style={{ width: "100%", height: "380px" }} />
                  </div>
                ) : activeView === "logs" || (isDetailActive && !embedUrl) ? (
                  <PreviewLiveConsole
                    logs={liveLogs}
                    history={liveLogsHistory}
                    isActive={isDetailActive}
                    status={detailStatus}
                    activeMode={detail?.activeMode}
                    liveModelUsed={detail?.liveModelUsed}
                    configuredModel={detail?.modelUsed}
                    lastEditRequest={detail?.lastEditRequest}
                  />
                ) : !embedUrl ? (
                  <div className={styles.viewerFallback}>
                    <AlertTriangle className="size-7 text-[#fcd34d]" aria-hidden="true" />
                    <h3>Visualização direta indisponível</h3>
                    <p>
                      {visibleDetailError ||
                        "Esta prévia ainda não possui uma URL direta da Vercel publicada ou já expirou."}
                    </p>
                    <div className="flex flex-wrap justify-center gap-2">
                      {trackedUrl && (
                        <a
                          href={trackedUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                          className={styles.actionBtn}
                        >
                          <ExternalLink className="size-3.5" aria-hidden="true" />
                          <span>Abrir link direto</span>
                        </a>
                      )}
                      <Button
                        type="button"
                        variant="outline"
                        disabled={downloadingZip}
                        onClick={() => void handleDownloadZip()}
                      >
                        <Download className="size-4" aria-hidden="true" />
                        <span>{downloadingZip ? "Preparando ZIP..." : "Baixar ZIP"}</span>
                      </Button>
                    </div>
                  </div>
                ) : iframeTimedOut && !iframeLoaded ? (
                  <div className={styles.viewerFallback}>
                    <AlertTriangle className="size-7 text-[#fcd34d]" aria-hidden="true" />
                    <h3>A prévia demorou mais de 8 segundos para responder</h3>
                    <p>
                      O servidor da Vercel pode estar aquecendo ou o navegador bloqueou o carregamento embutido. Você pode abrir o link direto ou baixar o pacote offline.
                    </p>
                    <div className="flex flex-wrap justify-center gap-2">
                      <a
                        href={embedUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        className={`${styles.actionBtn} ${styles.actionBtnPrimary}`}
                      >
                        <ExternalLink className="size-3.5" aria-hidden="true" />
                        <span>Abrir link direto</span>
                      </a>
                      <Button
                        type="button"
                        variant="outline"
                        disabled={downloadingZip}
                        onClick={() => void handleDownloadZip()}
                      >
                        <Download className="size-4" aria-hidden="true" />
                        <span>{downloadingZip ? "Preparando ZIP..." : "Baixar ZIP"}</span>
                      </Button>
                      <button
                        type="button"
                        className={styles.actionBtn}
                        onClick={() => {
                          setIframeTimedOutKey(null);
                          setIframeKey((k) => k + 1);
                        }}
                      >
                        <RefreshCw className="size-3.5" aria-hidden="true" />
                        <span>Tentar carregar de novo</span>
                      </button>
                    </div>
                  </div>
                ) : (
                  <div
                    className={styles.iframeShell}
                    style={{
                      width: viewport === "desktop" ? "100%" : `${VIEWPORTS[viewport].width}px`,
                      maxWidth: "100%",
                    }}
                  >
                    <iframe
                      key={iframeInstanceKey ?? "empty"}
                      src={embedUrl}
                      title={`Prévia de ${detail?.nomeNegocio || "site"}`}
                      sandbox="allow-scripts allow-forms allow-popups"
                      referrerPolicy="no-referrer"
                      className={styles.iframeEl}
                      onLoad={() => {
                        if (iframeInstanceKey) {
                          setIframeLoadedKey(iframeInstanceKey);
                          setIframeTimedOutKey(null);
                        }
                      }}
                    />
                  </div>
                )}
              </div>
            </section>

            {!fullscreen && (
              <aside className={styles.inspectorPane} aria-label="Detalhes, marca, check físico e entrega">
                {/* 1. Identidade da Marca */}
                <section className={styles.inspectorSection}>
                  <h3>
                    <Palette aria-hidden="true" />
                    <span>Identidade da Marca</span>
                  </h3>

                  {brand ? (
                    <>
                      <div className={styles.logoPreviewBox}>
                        <div className={styles.logoThumbWrap}>
                          {logoSrc ? (
                            // eslint-disable-next-line @next/next/no-img-element
                            <img src={logoSrc} alt={`Logo detectada de ${detail?.nomeNegocio || "empresa"}`} />
                          ) : (
                            <span className="text-xs font-semibold text-[#a5b1a8]">Aa</span>
                          )}
                        </div>
                        <div className="min-w-0 flex-1 space-y-1">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="text-sm font-semibold text-[#edf2ee]">
                              {brand.logoFound ? "Logo real detectada" : "Marca tipográfica"}
                            </span>
                            {typeof brand.logoConfidence === "number" && (
                              <span className={styles.originTag}>
                                {Math.round(brand.logoConfidence > 1 ? brand.logoConfidence : brand.logoConfidence * 100)}%
                              </span>
                            )}
                          </div>
                          <p className="m-0 text-xs text-[#a5b1a8]">
                            {logoTreatmentLabel(brand.logoTreatment)}
                          </p>
                        </div>
                      </div>

                      <dl className={styles.metaKv}>
                        <dt>Tema visual</dt>
                        <dd>{brand.mode === "light" ? "Claro" : brand.mode === "dark" ? "Escuro" : "Automático"}</dd>
                        <dt>Origem da paleta</dt>
                        <dd>
                          {brand.source === "logo"
                            ? "Extraída da logo"
                            : brand.source === "environment"
                              ? "Ambiente das fotos"
                              : "Preset do nicho"}
                        </dd>
                        <dt>Contraste WCAG AA</dt>
                        <dd>
                          {wcagPassed === true ? (
                            <span className="text-[#6ee7b7]">Aprovado</span>
                          ) : wcagPassed === false ? (
                            <span className="text-[#fcd34d]">Ajuste sugerido</span>
                          ) : (
                            "Não auditado"
                          )}
                        </dd>
                      </dl>

                      {swatches.length > 0 && (
                        <div className="space-y-1.5">
                          <span className="block text-xs text-[#a5b1a8]">
                            Paleta (clique para copiar o código hex)
                          </span>
                          <div className={styles.swatchGrid}>
                            {swatches.map((hex) => (
                              <button
                                key={hex}
                                type="button"
                                className={styles.swatchChip}
                                onClick={() => void handleCopyText(hex, `Cor ${hex}`)}
                                title={`Copiar ${hex}`}
                              >
                                <span
                                  className={styles.swatchDot}
                                  style={{ backgroundColor: hex }}
                                  aria-hidden="true"
                                />
                                <span>{hex}</span>
                              </button>
                            ))}
                          </div>
                        </div>
                      )}
                    </>
                  ) : (
                    <p className="m-0 text-xs text-[#a5b1a8]">
                      Os metadados de logo e paleta aparecem aqui assim que o workspace concluir a etapa Logo &amp; Paleta.
                    </p>
                  )}
                </section>

                {/* 2. Check físico + Impeccable */}
                <section className={styles.inspectorSection}>
                  <h3>
                    <ShieldCheck aria-hidden="true" />
                    <span>Check físico + Impeccable</span>
                  </h3>

                  {hasQaDetails && qa ? (
                    <>
                      {qa.score !== null && (
                        <div className="flex items-center justify-between gap-3">
                          <span
                            className={`${styles.qaScore} ${
                              qa.score >= 80
                                ? styles.qaHigh
                                : qa.score >= 60
                                  ? styles.qaMid
                                  : styles.qaLow
                            }`}
                          >
                            {qa.score}
                            <span className={styles.qaDenom}>/100</span>
                          </span>
                          <span
                            className={`${styles.statusPill} ${
                              qa.passed === false ? styles.statusFailed : styles.statusReady
                            }`}
                          >
                            {qa.passed === false ? "Reprovado no check físico" : "Aprovado no check físico"}
                          </span>
                        </div>
                      )}

                      {qa.summary && (
                        <p className="m-0 text-xs leading-relaxed text-[#c4d0c7]">{qa.summary}</p>
                      )}

                      <dl className={styles.metaKv}>
                        {typeof qa.totalImages === "number" && (
                          <>
                            <dt>Imagens auditadas</dt>
                            <dd>
                              {qa.totalImages} ({qa.brokenImages?.length ?? 0} quebradas)
                            </dd>
                          </>
                        )}
                        {typeof qa.cssValid === "boolean" && (
                          <>
                            <dt>Validação CSS</dt>
                            <dd>{qa.cssValid ? "Válido" : `${qa.cssErrors?.length ?? 1} erro(s)`}</dd>
                          </>
                        )}
                        {typeof qa.hasHorizontalOverflow === "boolean" && (
                          <>
                            <dt>Overflow horizontal</dt>
                            <dd>{qa.hasHorizontalOverflow ? "Detectado" : "Nenhum"}</dd>
                          </>
                        )}
                        {(detectorClean !== null || detectorViolations.length > 0) && (
                          <>
                            <dt>Detector Impeccable</dt>
                            <dd>
                              {detectorClean === true && detectorViolations.length === 0 ? (
                                <span className="text-[#6ee7b7]">Limpo</span>
                              ) : (
                                <span className="text-[#fcd34d]">
                                  {detectorViolations.length} achado(s)
                                </span>
                              )}
                            </dd>
                          </>
                        )}
                        {typeof qa.httpStatus === "number" && (
                          <>
                            <dt>Resposta HTTP</dt>
                            <dd>
                              {qa.httpStatus}
                              {typeof qa.responseTimeMs === "number" ? ` · ${qa.responseTimeMs}ms` : ""}
                            </dd>
                          </>
                        )}
                      </dl>

                      {desktopViolations.length > 0 && (
                        <div className="space-y-1">
                          <span className="block text-xs font-semibold text-[#fda4af]">
                            Violações Desktop ({desktopViolations.length})
                          </span>
                          <ul className={styles.qaList}>
                            {desktopViolations.slice(0, 6).map((v, idx) => (
                              <li key={`desk-${idx}`}>
                                {v.code ? <code className={styles.monoCode}>{v.code}</code> : null}
                                {v.code && v.message && v.message !== v.code
                                  ? `: ${v.message}`
                                  : !v.code
                                    ? v.message
                                    : ""}
                              </li>
                            ))}
                          </ul>
                        </div>
                      )}

                      {mobileViolations.length > 0 && (
                        <div className="space-y-1">
                          <span className="block text-xs font-semibold text-[#fda4af]">
                            Violações Mobile ({mobileViolations.length})
                          </span>
                          <ul className={styles.qaList}>
                            {mobileViolations.slice(0, 6).map((v, idx) => (
                              <li key={`mob-${idx}`}>
                                {v.code ? <code className={styles.monoCode}>{v.code}</code> : null}
                                {v.code && v.message && v.message !== v.code
                                  ? `: ${v.message}`
                                  : !v.code
                                    ? v.message
                                    : ""}
                              </li>
                            ))}
                          </ul>
                        </div>
                      )}

                      {detectorViolations.length > 0 && (
                        <div className="space-y-1">
                          <span className="block text-xs font-semibold text-[#fde68a]">
                            Detector Impeccable ({detectorViolations.length})
                          </span>
                          <ul className={styles.qaList}>
                            {detectorViolations.slice(0, 6).map((v, idx) => (
                              <li key={`det-${idx}`}>
                                {v.code ? <code className={styles.monoCode}>{v.code}</code> : null}
                                {v.code && v.message && v.message !== v.code
                                  ? `: ${v.message}`
                                  : !v.code
                                    ? v.message
                                    : ""}
                              </li>
                            ))}
                          </ul>
                        </div>
                      )}

                      {qa.strengths && qa.strengths.length > 0 && (
                        <div className="space-y-1">
                          <span className="block text-xs font-semibold text-[#a7f3d0]">Pontos fortes</span>
                          <ul className={styles.qaList}>
                            {qa.strengths.slice(0, 4).map((item, idx) => (
                              <li key={idx}>{item}</li>
                            ))}
                          </ul>
                        </div>
                      )}

                      {qa.weaknesses && qa.weaknesses.length > 0 && (
                        <div className="space-y-1">
                          <span className="block text-xs font-semibold text-[#fde68a]">Pontos de atenção</span>
                          <ul className={styles.qaList}>
                            {qa.weaknesses.slice(0, 4).map((item, idx) => (
                              <li key={idx}>{item}</li>
                            ))}
                          </ul>
                        </div>
                      )}
                    </>
                  ) : (
                    <p className="m-0 text-xs text-[#a5b1a8]">
                      Nenhum check físico + Impeccable registrado para esta prévia até o momento.
                    </p>
                  )}
                </section>

                {/* 3. Editor Cirúrgico com IA (/impeccable) */}
                {detail && hasEditableBase && (
                  <PreviewAiEditorPanel
                    key={detail.id}
                    detail={detail}
                    isActive={isDetailActive}
                    compatibleModels={compatibleModels}
                    modelsLoading={aiModelsLoading}
                    activeEditModel={activeEditModel}
                    onEditSubmitted={() => {
                      if (leadId !== null) {
                        void loadDetail(leadId, undefined, { silent: true });
                      }
                      onMutated?.();
                    }}
                    onRolledBack={() => {
                      setIframeLoadedKey(null);
                      setIframeTimedOutKey(null);
                      setIframeKey((k) => k + 1);
                      if (leadId !== null) {
                        void loadDetail(leadId, undefined, { silent: true });
                      }
                      onMutated?.();
                    }}
                  />
                )}

                {/* 4. Entrega & Arquivos */}
                <section className={styles.inspectorSection}>
                  <h3>
                    <Download aria-hidden="true" />
                    <span>Entrega &amp; Arquivos</span>
                  </h3>

                  {trackedUrl && (
                    <div className="space-y-1.5">
                      <div className="flex items-center justify-between gap-2 text-xs text-[#a5b1a8]">
                        <span>Link rastreado para o cliente</span>
                        <span>{formatRemainingTtl(detail?.ttlExpiresAt)}</span>
                      </div>
                      <div className={styles.linkCopyRow}>
                        <code title={trackedUrl}>{trackedUrl}</code>
                        <button
                          type="button"
                          className={styles.actionBtn}
                          onClick={() => void handleCopyText(trackedUrl, "Link rastreado")}
                          aria-label="Copiar link rastreado"
                        >
                          <Copy className="size-3.5" aria-hidden="true" />
                          <span>Copiar</span>
                        </button>
                      </div>
                    </div>
                  )}

                  <div className={styles.drawerActionStack}>
                    {isDetailActive && (
                      <div className={styles.inlinePanel}>
                        {isDetailRetryPending && (
                          <span className={styles.retryCountdown}>
                            <Clock className="size-3.5 shrink-0" aria-hidden="true" />
                            <span>{formatRetryCountdownPt(detail?.previewRetryAfter)}</span>
                          </span>
                        )}
                        <button
                          type="button"
                          className={`${styles.actionBtn} ${styles.actionBtnWarn} w-full`}
                          disabled={stopping}
                          onClick={() => void handleStopGeneration()}
                        >
                          {stopping ? (
                            <Loader2 className="size-4 animate-spin" aria-hidden="true" />
                          ) : (
                            <Square className="size-4" aria-hidden="true" />
                          )}
                          <span>{stopping ? "Parando geração..." : "Parar geração"}</span>
                        </button>
                      </div>
                    )}

                    {showRecoveryPanel && (
                      <div
                        className={`${styles.inlinePanel} ${
                          isDetailFailed
                            ? styles.inlinePanelDanger
                            : isDetailRetryPending
                              ? styles.inlinePanelWarn
                              : ""
                        }`}
                        role="region"
                        aria-label="Recuperar ou trocar modelo da prévia"
                      >
                        <div className={styles.inlinePanelHead}>
                          <div className="flex flex-wrap items-center gap-2">
                            <strong>
                              {isDetailCancelled
                                ? "Geração cancelada"
                                : isDetailRetryPending
                                  ? "Aguardando nova tentativa"
                                  : "Falha na geração"}
                            </strong>
                            {hasRecoverableHtml && (
                              <span className={styles.recoverableBadge}>
                                <Wrench className="size-3 shrink-0" aria-hidden="true" />
                                <span>HTML salvo para reparo</span>
                              </span>
                            )}
                          </div>
                          <p className="m-0 text-xs leading-relaxed text-[#f3e4bd]">
                            {visibleDetailError ||
                              (isDetailCancelled
                                ? "Você pode trocar o modelo abaixo e regerar agora."
                                : "Escolha um modelo compatível e tente novamente.")}
                          </p>
                        </div>

                        {renderRetryModeSelector("Modo de recuperação na gaveta")}

                        <div className={styles.field}>
                          <label htmlFor="drawer-recovery-model">Modelo para regeração</label>
                          <select
                            id="drawer-recovery-model"
                            value={selectedOverrideModel}
                            onChange={(event) => setSelectedOverrideModel(event.target.value)}
                            disabled={regenerating}
                            className="px-3"
                          >
                            <option value="">Manter padrão global</option>
                            <ModelOptions models={compatibleModels} markNoVision />
                          </select>
                          {aiModelsLoading && (
                            <p className={styles.fieldHint}>Carregando modelos compatíveis...</p>
                          )}
                        </div>

                        <div className="flex flex-col gap-2">
                          <Button
                            type="button"
                            disabled={regenerating}
                            onClick={() => void handleRegenerate(true)}
                          >
                            {regenerating ? (
                              <Loader2 className="size-4 animate-spin" aria-hidden="true" />
                            ) : isRepairRetryMode ? (
                              <Wrench className="size-4" aria-hidden="true" />
                            ) : (
                              <RotateCcw className="size-4" aria-hidden="true" />
                            )}
                            <span>{retryTestActionLabel}</span>
                          </Button>
                          <Button
                            type="button"
                            variant="outline"
                            disabled={regenerating || !hasWhatsApp}
                            onClick={() => void handleRegenerate(false)}
                          >
                            {retryWhatsappActionLabel}
                          </Button>
                        </div>
                      </div>
                    )}

                    <Button
                      type="button"
                      disabled={downloadingZip}
                      onClick={() => void handleDownloadZip()}
                    >
                      {downloadingZip ? (
                        <Loader2 className="size-4 animate-spin" aria-hidden="true" />
                      ) : (
                        <Download className="size-4" aria-hidden="true" />
                      )}
                      <span>
                        {downloadingZip
                          ? "Preparando ZIP offline..."
                          : "Baixar ZIP offline (index.html + fotos)"}
                      </span>
                    </Button>

                    {detail?.archive?.sizeBytes ? (
                      <p className="m-0 text-xs text-[#a5b1a8]">
                        Pacote salvo: {formatBytesPt(detail.archive.sizeBytes)}
                        {detail.archive.photosCount ? ` · ${detail.archive.photosCount} foto(s)` : ""}
                      </p>
                    ) : null}

                    <Button
                      type="button"
                      variant="outline"
                      disabled={!hasWhatsApp || delivering}
                      onClick={() => void handleDeliverWhatsApp()}
                    >
                      {delivering ? (
                        <Loader2 className="size-4 animate-spin" aria-hidden="true" />
                      ) : (
                        <Send className="size-4" aria-hidden="true" />
                      )}
                      <span>
                        {delivering
                          ? "Enviando no WhatsApp..."
                          : wasDelivered
                            ? "Reenviar no WhatsApp"
                            : "Enviar no WhatsApp"}
                      </span>
                    </Button>

                    {!hasWhatsApp && (
                      <p className="m-0 text-xs text-[#fcd34d]">
                        Envio no WhatsApp indisponível porque este lead não possui número de WhatsApp cadastrado.
                      </p>
                    )}

                    {wasDelivered && deliveredAt && (
                      <p className="m-0 flex items-center gap-1.5 text-xs text-[#9cebc5]">
                        <CheckCircle2 className="size-3.5 shrink-0" aria-hidden="true" />
                        <span>Entregue {formatRelativePt(deliveredAt)}</span>
                      </p>
                    )}

                    <Button
                      type="button"
                      variant="outline"
                      disabled={regenerating}
                      onClick={() =>
                        setRegenConfirmOpen((prev) => {
                          const next = !prev;
                          if (next) {
                            setRetryModeSelection(null);
                          }
                          return next;
                        })
                      }
                    >
                      <RotateCcw className="size-4" aria-hidden="true" />
                      <span>Regerar prévia</span>
                    </Button>

                    {regenConfirmOpen && (
                      <div className={styles.regenConfirmBox} role="region" aria-label="Confirmar modo de regeração">
                        <p className="m-0 font-medium text-[#fef0c7]">
                          Como deseja regerar esta prévia?
                        </p>
                        {renderRetryModeSelector("Modo de regeração na gaveta")}
                        <div className={styles.field}>
                          <label htmlFor="drawer-regen-model">Modelo para esta regeração</label>
                          <select
                            id="drawer-regen-model"
                            value={selectedOverrideModel}
                            onChange={(event) => setSelectedOverrideModel(event.target.value)}
                            disabled={regenerating}
                            className="px-3"
                          >
                            <option value="">Manter padrão global</option>
                            <ModelOptions models={compatibleModels} markNoVision />
                          </select>
                        </div>
                        <div className="flex flex-col gap-2">
                          <Button
                            type="button"
                            disabled={regenerating}
                            onClick={() => void handleRegenerate(true)}
                          >
                            {retryTestActionLabel}
                          </Button>
                          <Button
                            type="button"
                            variant="outline"
                            disabled={regenerating || !hasWhatsApp}
                            onClick={() => void handleRegenerate(false)}
                          >
                            {retryWhatsappActionLabel}
                          </Button>
                          <button
                            type="button"
                            className={styles.actionBtn}
                            disabled={regenerating}
                            onClick={() => setRegenConfirmOpen(false)}
                          >
                            Cancelar
                          </button>
                        </div>
                      </div>
                    )}

                    <button
                      type="button"
                      className={`${styles.actionBtn} ${styles.actionBtnDanger} w-full`}
                      disabled={deleting}
                      onClick={() => {
                        setProtectedDeletePrompt(null);
                        setDeleteConfirmOpen((prev) => !prev);
                      }}
                    >
                      <Trash2 className="size-4" aria-hidden="true" />
                      <span>Excluir prévia</span>
                    </button>

                    {deleteConfirmOpen && (
                      <div
                        className={`${styles.inlinePanel} ${
                          protectedDeletePrompt ? styles.inlinePanelWarn : styles.inlinePanelDanger
                        }`}
                        role="region"
                        aria-label="Confirmar exclusão da prévia"
                      >
                        <p className="m-0 text-xs font-medium text-[#fef0c7]">
                          {protectedDeletePrompt
                            ? "Lead protegido — confirme para prosseguir"
                            : "Confirmar exclusão desta prévia?"}
                        </p>
                        <p className="m-0 text-xs leading-relaxed text-[#f3e4bd]">
                          {protectedDeletePrompt
                            ? protectedDeletePrompt
                            : detail?.isSyntheticLocal
                              ? "Apaga a prévia de teste, ZIP e URL da Vercel."
                              : "Remove a prévia, ZIP e URL da Vercel mantendo o cliente intacto no CRM."}
                        </p>
                        <div className="flex flex-col gap-2">
                          <button
                            type="button"
                            className={`${styles.actionBtn} ${styles.actionBtnDanger} w-full`}
                            disabled={deleting}
                            onClick={() => void handleDeletePreview(Boolean(protectedDeletePrompt))}
                          >
                            {deleting ? (
                              <Loader2 className="size-4 animate-spin" aria-hidden="true" />
                            ) : (
                              <Trash2 className="size-4" aria-hidden="true" />
                            )}
                            <span>
                              {deleting
                                ? "Excluindo..."
                                : protectedDeletePrompt
                                  ? "Confirmar exclusão (lead protegido)"
                                  : "Confirmar exclusão"}
                            </span>
                          </button>
                          <button
                            type="button"
                            className={styles.actionBtn}
                            disabled={deleting}
                            onClick={() => {
                              setDeleteConfirmOpen(false);
                              setProtectedDeletePrompt(null);
                            }}
                          >
                            Cancelar
                          </button>
                        </div>
                      </div>
                    )}
                  </div>
                </section>

                {/* 4. Histórico colapsável */}
                <section className={styles.inspectorSection}>
                  <details className={styles.historyDetails}>
                    <summary>
                      <span className="inline-flex items-center gap-2">
                        <History className="size-4 text-[#8fd8b6]" aria-hidden="true" />
                        <span>Histórico de tentativas ({detail?.history?.length ?? 0})</span>
                      </span>
                      <ChevronDown className="size-4 text-[#a5b1a8]" aria-hidden="true" />
                    </summary>

                    {detail?.history && detail.history.length > 0 ? (
                      <ul className={styles.historyList}>
                        {detail.history.map((run, idx) => (
                          <li key={run.runId || `${run.attempt ?? idx}-${idx}`} className={styles.historyItem}>
                            <div className="flex items-center justify-between gap-2">
                              <strong className="text-[#edf2ee]">
                                Tentativa #{run.attempt ?? detail.history.length - idx}
                              </strong>
                              <span className="text-[#a5b1a8]">
                                {formatRelativePt(run.finishedAt || run.startedAt)}
                              </span>
                            </div>
                            <div className="flex flex-wrap items-center gap-2 text-[#c4d0c7]">
                              {(run.outcome || run.status) && <span>{run.outcome || run.status}</span>}
                              {typeof run.qaScore === "number" && <span>· QA {run.qaScore}/100</span>}
                              {typeof run.durationMs === "number" && (
                                <span>· {formatDurationMs(run.durationMs)}</span>
                              )}
                            </div>
                            {(run.modelUsed || run.modelBuild) && (
                              <span className={`${styles.monoCode} text-[#a5b1a8]`}>
                                {run.modelUsed || run.modelBuild}
                              </span>
                            )}
                            {run.qaSummary && (
                              <span className="text-[#c4d0c7]">{run.qaSummary}</span>
                            )}
                            {run.error && <span className="text-[#fda4af]">{run.error}</span>}
                          </li>
                        ))}
                      </ul>
                    ) : (
                      <p className="mt-2 text-xs text-[#a5b1a8]">
                        Nenhuma tentativa anterior registrada para este lead.
                      </p>
                    )}
                  </details>
                </section>
              </aside>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
