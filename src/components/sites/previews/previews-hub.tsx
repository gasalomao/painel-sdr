"use client";

import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Popover } from "@base-ui/react/popover";
import { toast } from "sonner";
import {
  Activity,
  AlertTriangle,
  ArrowRight,
  Check,
  CheckCircle2,
  ChevronDown,
  Clock,
  Copy,
  Cpu,
  Download,
  ExternalLink,
  Eye,
  FlaskConical,
  LayoutTemplate,
  Loader2,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  ServerOff,
  SlidersHorizontal,
  Sparkles,
  Square,
  Terminal,
  Trash2,
  Wrench,
  X,
  XCircle,
} from "lucide-react";
import styles from "@/app/sites/sites.module.css";
import { Button } from "@/components/ui/button";
import { useAiModels } from "@/hooks/use-ai-models";
import { ModelOptions } from "@/components/ai-module-shared";
import { PreviewInspectorDrawer } from "./preview-inspector-drawer";
import {
  AWAITING_DELIVERY_PREVIEW_STATUSES,
  FAILED_PREVIEW_STATUSES,
  PREVIEW_RETRY_MODE_OPTIONS,
  PREVIEW_STAGE_ORDER,
  READY_PREVIEW_STATUSES,
  SitesApiError,
  extractErrorMessage,
  filterCompatibleAutonomousModels,
  formatDurationMs,
  formatElapsedSince,
  formatLiveModelSignalPt,
  formatLogTimePt,
  formatRelativePt,
  formatRetryCountdownPt,
  isActivePreviewStatus,
  isCancelledPreviewStatus,
  isFailedPreviewStatus,
  isKnownBrokenAutonomousModel,
  jsonInit,
  normalizeCounts,
  normalizeStageMap,
  previewLiveLogSourceLabel,
  previewStatusLabel,
  safeHttpUrl,
  sitesApiRequest,
  triggerZipDownload,
  type ActiveModelsConfigured,
  type AgentModelOverride,
  type ModelTestResult,
  type PreviewListItem,
  type PreviewRetryMode,
  type PreviewStageKey,
  type PreviewStageStatus,
  type PreviewsListResponse,
  type SetupReadiness,
  type SiteBuilderModelTelemetry,
  type WorkerHealthSummary,
} from "./types";

type StatusFilter = "all" | "active" | "ready" | "awaiting_delivery" | "failed" | "test";
type OriginFilter = "all" | "whatsapp" | "manual";

function inferStageStatus(
  item: PreviewListItem,
  stageKey: PreviewStageKey,
  stageIndex: number,
): PreviewStageStatus {
  const stageMap = normalizeStageMap(item.stages);
  const explicit = stageMap[stageKey]?.status;
  if (explicit) return explicit;

  const statusToIndex: Record<string, number> = {
    PREVIA_SOLICITADA: 0,
    GERANDO_WORKSPACE: 1,
    EXECUTANDO_OPENCODE: 2,
    FAZENDO_DEPLOY: 3,
    INSPECIONANDO_QA: 4,
    PREVIA_PRONTA: 5,
    PREVIA_ENVIADA: 6,
  };
  const currentIdx = item.currentStage
    ? PREVIEW_STAGE_ORDER.findIndex((s) => s.key === item.currentStage)
    : (statusToIndex[item.previaStatus || ""] ?? 0);

  if (stageIndex < currentIdx) return "done";
  if (stageIndex === currentIdx && isActivePreviewStatus(item.previaStatus)) return "running";
  if (stageKey === "whatsapp_delivery" && item.testMode && currentIdx >= 5) return "skipped";
  return "pending";
}

function workerLabel(health: WorkerHealthSummary | null): { text: string; cls: string; hint: string } {
  if (!health) {
    return {
      text: "Worker indisponível",
      cls: styles.workerOffline,
      hint: "Sem telemetria recente do worker na VPS.",
    };
  }
  const hintsText =
    health.hints && health.hints.length > 0
      ? health.hints.join(" · ")
      : health.state === "online"
        ? "Motor OpenCode + Impeccable pronto na VPS."
        : "Verifique o serviço do worker em Configurações.";

  if (health.state === "online") {
    return { text: "Worker Online", cls: styles.workerOnline, hint: hintsText };
  }
  if (health.state === "degraded") {
    return { text: "Worker Degradado", cls: styles.workerDegraded, hint: hintsText };
  }
  return { text: "Worker Offline", cls: styles.workerOffline, hint: hintsText };
}

export interface PreviewsHubProps {
  initialInspectLeadId?: number | null;
}

export function PreviewsHub({ initialInspectLeadId = null }: PreviewsHubProps): React.JSX.Element {
  const router = useRouter();
  const [items, setItems] = useState<PreviewListItem[] | null>(null);
  const [counts, setCounts] = useState(() => normalizeCounts(undefined, []));
  const [workerHealth, setWorkerHealth] = useState<WorkerHealthSummary | null>(null);
  const [activeBuildModel, setActiveBuildModel] = useState<string>("");
  const [activeRepairModel, setActiveRepairModel] = useState<string>("");
  const [activeQaModel, setActiveQaModel] = useState<string>("");
  const [configuredModels, setConfiguredModels] = useState<ActiveModelsConfigured>({
    build: "",
    repair: "",
    qa: "",
  });
  const [agentOverrides, setAgentOverrides] = useState<AgentModelOverride[]>([]);
  const [activeModelsMeta, setActiveModelsMeta] = useState<{
    compatible?: boolean;
    reason?: string | null;
    providerLabel?: string | null;
  } | null>(null);
  const [modelTelemetry, setModelTelemetry] = useState<Record<string, SiteBuilderModelTelemetry> | null>(null);
  const [setupReady, setSetupReady] = useState<SetupReadiness | null>(null);
  const [error, setError] = useState("");
  const [refreshing, setRefreshing] = useState(false);

  // Popover rápido de Modelo Geral na barra de topo
  const [modelPopoverOpen, setModelPopoverOpen] = useState(false);
  const [draftModel, setDraftModel] = useState("");
  const [unifyAllRoles, setUnifyAllRoles] = useState(true);
  const [savingGlobalModel, setSavingGlobalModel] = useState(false);
  const [testingGlobalModel, setTestingGlobalModel] = useState(false);
  const [globalTestResult, setGlobalTestResult] = useState<ModelTestResult | null>(null);
  const [clearingAgentId, setClearingAgentId] = useState<number | null>(null);
  const testAbortRef = useRef<AbortController | null>(null);

  const [searchInput, setSearchInput] = useState("");
  const [debouncedQuery, setDebouncedQuery] = useState("");
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("all");
  const [originFilter, setOriginFilter] = useState<OriginFilter>("all");

  const [manualInspect, setManualInspect] = useState<{
    set: boolean;
    id: number | null;
    view: "preview" | "logs";
  }>({
    set: false,
    id: null,
    view: "preview",
  });
  const inspectedLeadId = manualInspect.set ? manualInspect.id : initialInspectLeadId;
  const initialInspectView = manualInspect.set ? manualInspect.view : "preview";
  const [busyZipId, setBusyZipId] = useState<number | null>(null);
  const [busyRegenId, setBusyRegenId] = useState<number | null>(null);
  const [busyCancelId, setBusyCancelId] = useState<number | null>(null);
  const [busyDeleteId, setBusyDeleteId] = useState<number | null>(null);
  const [retryPanel, setRetryPanel] = useState<{
    itemId: number;
    source: "active" | "table";
    overrideModel: string;
    testMode: boolean;
    retryMode: PreviewRetryMode;
  } | null>(null);
  const [deletePanel, setDeletePanel] = useState<{
    itemId: number;
    source: "active" | "table";
    protectedPrompt: string | null;
  } | null>(null);
  const [nowTick, setNowTick] = useState<number>(() => Date.now());
  const inFlightRef = useRef(false);

  const {
    models: aiModels,
    loading: aiModelsLoading,
    refresh: refreshAiModels,
  } = useAiModels({
    enabled: modelPopoverOpen || Boolean(retryPanel),
  });
  const compatibleModels = useMemo(() => filterCompatibleAutonomousModels(aiModels), [aiModels]);

  useEffect(() => {
    return () => {
      testAbortRef.current?.abort();
      testAbortRef.current = null;
    };
  }, []);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      setDebouncedQuery(searchInput.trim());
    }, 250);
    return () => window.clearTimeout(timer);
  }, [searchInput]);

  const fetchPreviews = useCallback(
    async (opts?: { silent?: boolean; signal?: AbortSignal }) => {
      if (inFlightRef.current && opts?.silent) return;
      inFlightRef.current = true;
      if (!opts?.silent) setRefreshing(true);

      try {
        const params = new URLSearchParams();
        if (debouncedQuery) params.set("q", debouncedQuery);
        if (statusFilter !== "all") params.set("status", statusFilter);
        if (originFilter !== "all") params.set("origin", originFilter);
        params.set("limit", "60");

        const queryStr = params.toString();
        const url = queryStr ? `/api/sites/previews?${queryStr}` : "/api/sites/previews";
        const data = await sitesApiRequest<PreviewsListResponse>(url, { signal: opts?.signal });
        if (opts?.signal?.aborted) return;

        const list = Array.isArray(data.items) ? data.items : [];
        setItems(list);
        setCounts(normalizeCounts(data.counts, list));
        setWorkerHealth(data.workerHealth ?? null);
        const resolvedBuild =
          data.activeModels?.build || data.activeModels?.buildModelRef || "";
        const resolvedRepair =
          data.activeModels?.repair || data.activeModels?.repairModelRef || resolvedBuild;
        const resolvedQa =
          data.activeModels?.qa || data.activeModels?.qaModelRef || resolvedBuild;
        setActiveBuildModel(resolvedBuild);
        setActiveRepairModel(resolvedRepair);
        setActiveQaModel(resolvedQa);
        setConfiguredModels({
          build: data.activeModels?.configured?.build ?? "",
          repair: data.activeModels?.configured?.repair ?? "",
          qa: data.activeModels?.configured?.qa ?? "",
        });
        setAgentOverrides(
          Array.isArray(data.activeModels?.agentOverrides)
            ? data.activeModels.agentOverrides
            : [],
        );
        setActiveModelsMeta(
          data.activeModels
            ? {
                compatible: data.activeModels.compatible,
                reason: data.activeModels.reason ?? null,
                providerLabel: data.activeModels.providerLabel ?? null,
              }
            : null,
        );
        setModelTelemetry(data.modelTelemetry ?? null);
        setSetupReady(data.setupReady ?? null);
        setError("");
      } catch (err) {
        if (!opts?.signal?.aborted) {
          setError(extractErrorMessage(err, "Não foi possível carregar as prévias."));
        }
      } finally {
        inFlightRef.current = false;
        if (!opts?.signal?.aborted) {
          setRefreshing(false);
        }
      }
    },
    [debouncedQuery, statusFilter, originFilter],
  );

  useEffect(() => {
    const controller = new AbortController();
    void Promise.resolve().then(() => fetchPreviews({ signal: controller.signal }));
    return () => controller.abort();
  }, [fetchPreviews]);

  const activeItems = useMemo(
    () => (items ?? []).filter((item) => isActivePreviewStatus(item.previaStatus)),
    [items],
  );
  const hasActiveJobs = activeItems.length > 0 || counts.active > 0;

  // Polling automático a cada 4s somente enquanto houver job ativo e a aba estiver visível.
  useEffect(() => {
    if (!hasActiveJobs) return;

    const poll = () => {
      if (typeof document !== "undefined" && document.visibilityState !== "visible") return;
      setNowTick(Date.now());
      void fetchPreviews({ silent: true });
    };

    const interval = window.setInterval(poll, 4000);
    const onVisibility = () => {
      if (document.visibilityState === "visible") {
        setNowTick(Date.now());
        void fetchPreviews({ silent: true });
      }
    };
    document.addEventListener("visibilitychange", onVisibility);

    return () => {
      window.clearInterval(interval);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [hasActiveJobs, fetchPreviews]);

  const filteredItems = useMemo(() => {
    if (!items) return [];
    const q = debouncedQuery.toLowerCase();
    return items.filter((item) => {
      if (statusFilter === "active" && !isActivePreviewStatus(item.previaStatus)) return false;
      if (
        statusFilter === "ready" &&
        (!item.previaStatus || !READY_PREVIEW_STATUSES.has(item.previaStatus))
      ) {
        return false;
      }
      if (
        statusFilter === "awaiting_delivery" &&
        (!item.previaStatus || !AWAITING_DELIVERY_PREVIEW_STATUSES.has(item.previaStatus))
      ) {
        return false;
      }
      if (
        statusFilter === "failed" &&
        (!item.previaStatus || !FAILED_PREVIEW_STATUSES.has(item.previaStatus))
      ) {
        return false;
      }
      if (statusFilter === "test" && !item.testMode) return false;

      if (originFilter === "whatsapp" && item.origin !== "whatsapp") return false;
      if (originFilter === "manual" && item.origin !== "manual") return false;

      if (q) {
        const hay = `${item.nomeNegocio} ${item.ramoNegocio ?? ""} ${item.telefone ?? ""}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [items, statusFilter, originFilter, debouncedQuery]);

  const needsSetup = Boolean(
    setupReady && (!setupReady.hasAiProvider || !setupReady.hasModel || !setupReady.hasVercelToken),
  );
  const hasIncompatibleActiveModel = Boolean(
    items !== null &&
      (activeModelsMeta?.compatible === false ||
        !activeBuildModel.trim() ||
        isKnownBrokenAutonomousModel(activeBuildModel)),
  );
  const hasFiltersActive = Boolean(debouncedQuery || statusFilter !== "all" || originFilter !== "all");
  const healthBadge = workerLabel(workerHealth);

  const hasConfiguredSplit = Boolean(
    (configuredModels.repair && configuredModels.repair !== configuredModels.build) ||
      (configuredModels.qa && configuredModels.qa !== configuredModels.build),
  );
  const hasEffectiveSplit = Boolean(
    activeBuildModel &&
      ((activeRepairModel && activeRepairModel !== activeBuildModel) ||
        (activeQaModel && activeQaModel !== activeBuildModel)),
  );
  const divergentAgentOverridesForChip = useMemo(
    () =>
      agentOverrides.filter(
        (ov) => ov.buildModel.trim() && ov.buildModel.trim() !== activeBuildModel.trim(),
      ),
    [agentOverrides, activeBuildModel],
  );
  const effectiveDraftTarget = (draftModel.trim() || activeBuildModel.trim());
  const divergentAgentOverridesInPopover = useMemo(
    () =>
      agentOverrides.filter(
        (ov) => ov.buildModel.trim() && ov.buildModel.trim() !== effectiveDraftTarget,
      ),
    [agentOverrides, effectiveDraftTarget],
  );
  const isDraftSavedMissing = Boolean(
    draftModel.trim() && !compatibleModels.some((m) => m.id === draftModel.trim()),
  );
  const isDraftBroken = Boolean(draftModel.trim() && isKnownBrokenAutonomousModel(draftModel));
  const willClearSplit = unifyAllRoles && hasConfiguredSplit;
  const isGlobalModelDirty =
    draftModel.trim() !== configuredModels.build.trim() || willClearSplit;

  function abortInFlightModelTest(): void {
    if (testAbortRef.current) {
      testAbortRef.current.abort();
      testAbortRef.current = null;
    }
    setTestingGlobalModel(false);
  }

  function handleModelPopoverOpenChange(nextOpen: boolean): void {
    if (nextOpen) {
      abortInFlightModelTest();
      setGlobalTestResult(null);
      setDraftModel(configuredModels.build);
      const splitSaved = Boolean(
        (configuredModels.repair && configuredModels.repair !== configuredModels.build) ||
          (configuredModels.qa && configuredModels.qa !== configuredModels.build),
      );
      setUnifyAllRoles(!splitSaved);
    } else {
      abortInFlightModelTest();
    }
    setModelPopoverOpen(nextOpen);
  }

  function handleDraftModelChange(nextValue: string): void {
    abortInFlightModelTest();
    setDraftModel(nextValue);
    setGlobalTestResult(null);
  }

  function handleUnifyRolesChange(checked: boolean): void {
    abortInFlightModelTest();
    setUnifyAllRoles(checked);
    setGlobalTestResult(null);
  }

  async function handleTestGlobalModel(): Promise<void> {
    const modelRef = draftModel.trim() || activeBuildModel.trim();
    if (!modelRef) {
      setGlobalTestResult({
        ok: false,
        error: "Nenhum modelo selecionado ou resolvido.",
        hint: "Conecte um provedor em Configurações ou escolha um modelo na lista.",
      });
      return;
    }

    abortInFlightModelTest();
    const controller = new AbortController();
    testAbortRef.current = controller;
    setTestingGlobalModel(true);
    setGlobalTestResult(null);

    const role = unifyAllRoles ? "general" : "build";
    try {
      const response = await fetch("/api/sites/test-model", {
        ...jsonInit({ modelRef, role }, "POST"),
        cache: "no-store",
        signal: controller.signal,
      });
      if (controller.signal.aborted) return;
      const result = (await response.json().catch(() => null)) as ModelTestResult | null;
      if (controller.signal.aborted) return;
      if (result && typeof result === "object") {
        setGlobalTestResult(result);
        if (result.ok) {
          toast.success(`Modelo ${modelRef} validado com sucesso.`);
        } else {
          toast.error(result.error || "Falha no teste do modelo.");
        }
      } else {
        setGlobalTestResult({
          ok: false,
          error: `Resposta inválida ao testar modelo (${response.status}).`,
        });
      }
    } catch (err) {
      if (controller.signal.aborted) return;
      setGlobalTestResult({
        ok: false,
        error: extractErrorMessage(err, "Erro de rede ao testar modelo."),
      });
    } finally {
      if (testAbortRef.current === controller) {
        testAbortRef.current = null;
        setTestingGlobalModel(false);
      }
    }
  }

  async function handleSaveGlobalModel(): Promise<void> {
    if (savingGlobalModel || !isGlobalModelDirty || isDraftBroken) return;
    setSavingGlobalModel(true);
    try {
      const nextBuild = draftModel.trim();
      const modelsPayload = unifyAllRoles
        ? {
            autonomous_build_model: nextBuild,
            autonomous_repair_model: "",
            autonomous_qa_model: "",
          }
        : {
            autonomous_build_model: nextBuild,
          };

      const res = await sitesApiRequest<{
        ok: boolean;
        models?: {
          autonomous_build_model?: string;
          autonomous_repair_model?: string;
          autonomous_qa_model?: string;
        };
        resolvedModels?: {
          build?: string;
          repair?: string;
          qa?: string;
          providerLabel?: string;
          compatible?: boolean;
          reason?: string;
        };
      }>("/api/sites/settings", jsonInit({ models: modelsPayload }, "PATCH"));

      const updatedConfigured: ActiveModelsConfigured = {
        build: res.models?.autonomous_build_model ?? nextBuild,
        repair:
          res.models?.autonomous_repair_model ??
          (unifyAllRoles ? "" : configuredModels.repair),
        qa:
          res.models?.autonomous_qa_model ??
          (unifyAllRoles ? "" : configuredModels.qa),
      };
      setConfiguredModels(updatedConfigured);

      const resolvedBuild =
        res.resolvedModels?.build ?? (nextBuild || activeBuildModel);
      const resolvedRepair =
        res.resolvedModels?.repair ??
        (unifyAllRoles ? resolvedBuild : activeRepairModel || resolvedBuild);
      const resolvedQa =
        res.resolvedModels?.qa ??
        (unifyAllRoles ? resolvedBuild : activeQaModel || resolvedBuild);

      setActiveBuildModel(resolvedBuild);
      setActiveRepairModel(resolvedRepair);
      setActiveQaModel(resolvedQa);

      if (res.resolvedModels) {
        const nextCompatible = res.resolvedModels.compatible !== false;
        setActiveModelsMeta({
          compatible: nextCompatible,
          reason: res.resolvedModels.reason ?? null,
          providerLabel: res.resolvedModels.providerLabel ?? null,
        });
        setSetupReady((prev) =>
          prev
            ? { ...prev, hasModel: Boolean(resolvedBuild && nextCompatible) }
            : prev,
        );
      }

      abortInFlightModelTest();
      setModelPopoverOpen(false);
      toast.success(
        resolvedBuild
          ? `Modelo geral atualizado para ${resolvedBuild}.`
          : "Modelo geral definido como Automático.",
      );
      void fetchPreviews({ silent: true });
    } catch (err) {
      toast.error(extractErrorMessage(err, "Não foi possível salvar o modelo geral."));
    } finally {
      setSavingGlobalModel(false);
    }
  }

  async function handleFollowGlobalForAgent(override: AgentModelOverride): Promise<void> {
    if (clearingAgentId !== null) return;
    setClearingAgentId(override.agentId);
    try {
      await sitesApiRequest<{ ok: boolean }>(
        "/api/sites/settings",
        jsonInit(
          {
            agentToggle: {
              agentId: override.agentId,
              sitePreviewBuildModel: "",
            },
          },
          "PATCH",
        ),
      );
      setAgentOverrides((prev) => prev.filter((item) => item.agentId !== override.agentId));
      toast.success(`Agente ${override.name} agora segue o modelo global.`);
      void fetchPreviews({ silent: true });
    } catch (err) {
      toast.error(
        extractErrorMessage(err, `Não foi possível atualizar o agente ${override.name}.`),
      );
    } finally {
      setClearingAgentId(null);
    }
  }

  function openInspector(id: number, view: "preview" | "logs" = "preview"): void {
    setManualInspect({ set: true, id, view });
    const params = new URLSearchParams(window.location.search);
    params.set("inspect", String(id));
    params.delete("tab");
    router.replace(`/sites?${params.toString()}`, { scroll: false });
  }

  function closeInspector(): void {
    setManualInspect({ set: true, id: null, view: "preview" });
    const params = new URLSearchParams(window.location.search);
    params.delete("inspect");
    params.delete("leadId");
    const next = params.toString();
    router.replace(next ? `/sites?${next}` : "/sites", { scroll: false });
  }

  async function handleCopyLink(item: PreviewListItem): Promise<void> {
    const link = safeHttpUrl(item.linkPrevia) || safeHttpUrl(item.targetUrl);
    if (!link) {
      toast.error("Esta prévia ainda não possui link publicado.");
      return;
    }
    try {
      await navigator.clipboard.writeText(link);
      toast.success(`Link de ${item.nomeNegocio} copiado.`);
    } catch {
      toast.error("Não foi possível copiar o link automaticamente.");
    }
  }

  async function handleDownloadZip(item: PreviewListItem): Promise<void> {
    if (busyZipId !== null) return;
    setBusyZipId(item.id);
    try {
      const slug = item.nomeNegocio
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-|-$/g, "");
      await triggerZipDownload(item.id, `${slug || `previa-${item.id}`}.zip`);
      toast.success(`Download do ZIP de ${item.nomeNegocio} iniciado.`);
    } catch (err) {
      toast.error(extractErrorMessage(err, "Não foi possível baixar o ZIP."));
    } finally {
      setBusyZipId(null);
    }
  }

  async function handleQuickRegenerate(item: PreviewListItem): Promise<void> {
    if (busyRegenId !== null) return;
    setBusyRegenId(item.id);
    try {
      await sitesApiRequest<{ ok: boolean }>(
        "/api/sites/previews/generate",
        jsonInit({ mode: "existing_lead", leadId: item.id, testMode: true }, "POST"),
      );
      toast.success(`Regeração em Modo Teste enfileirada para ${item.nomeNegocio}.`);
      await fetchPreviews();
    } catch (err) {
      toast.error(extractErrorMessage(err, "Falha ao enfileirar regeração."));
    } finally {
      setBusyRegenId(null);
    }
  }

  async function handleCancelJob(item: PreviewListItem): Promise<void> {
    if (busyCancelId !== null) return;
    setBusyCancelId(item.id);
    try {
      const res = await sitesApiRequest<{ ok: boolean; message?: string }>(
        `/api/sites/previews/${item.id}`,
        jsonInit({ action: "cancel" }, "POST"),
      );
      toast.success(res.message || `Geração cancelada para ${item.nomeNegocio}.`);
      if (retryPanel?.itemId === item.id) setRetryPanel(null);
      await fetchPreviews();
    } catch (err) {
      toast.error(extractErrorMessage(err, "Não foi possível parar a geração."));
    } finally {
      setBusyCancelId(null);
    }
  }

  function openRetryPanel(item: PreviewListItem, source: "active" | "table"): void {
    setDeletePanel(null);
    setRetryPanel((prev) =>
      prev && prev.itemId === item.id && prev.source === source
        ? null
        : {
            itemId: item.id,
            source,
            overrideModel: "",
            testMode: item.hasWhatsApp ? item.testMode : true,
            retryMode: item.hasRecoverableHtml === true ? "repair" : "rebuild",
          },
    );
  }

  async function handleSubmitRetry(item: PreviewListItem): Promise<void> {
    if (!retryPanel || retryPanel.itemId !== item.id || busyRegenId !== null) return;
    setBusyRegenId(item.id);
    try {
      const effectiveTestMode = item.hasWhatsApp ? retryPanel.testMode : true;
      const hasRecoverable = item.hasRecoverableHtml === true;
      const effectiveRetryMode = hasRecoverable ? retryPanel.retryMode : undefined;
      const res = await sitesApiRequest<{ ok: boolean; message?: string }>(
        `/api/sites/previews/${item.id}`,
        jsonInit(
          {
            action: "retry",
            ...(retryPanel.overrideModel ? { overrideModel: retryPanel.overrideModel } : {}),
            ...(effectiveRetryMode ? { retryMode: effectiveRetryMode } : {}),
            testMode: effectiveTestMode,
          },
          "POST",
        ),
      );
      toast.success(
        res.message ||
          (effectiveRetryMode === "repair"
            ? retryPanel.overrideModel
              ? `Correção em-place enfileirada com ${retryPanel.overrideModel} para ${item.nomeNegocio}.`
              : `Correção em-place enfileirada para ${item.nomeNegocio}.`
            : retryPanel.overrideModel
              ? `Regeração enfileirada com ${retryPanel.overrideModel} para ${item.nomeNegocio}.`
              : `Regeração enfileirada para ${item.nomeNegocio}.`),
      );
      setRetryPanel(null);
      await fetchPreviews();
    } catch (err) {
      toast.error(extractErrorMessage(err, "Não foi possível regerar esta prévia."));
    } finally {
      setBusyRegenId(null);
    }
  }

  function openDeletePanel(item: PreviewListItem, source: "active" | "table"): void {
    setRetryPanel(null);
    setDeletePanel((prev) =>
      prev && prev.itemId === item.id && prev.source === source
        ? null
        : {
            itemId: item.id,
            source,
            protectedPrompt: null,
          },
    );
  }

  async function handleConfirmDelete(item: PreviewListItem, confirmProtected = false): Promise<void> {
    if (busyDeleteId !== null) return;
    setBusyDeleteId(item.id);
    try {
      const query = confirmProtected ? "?confirmProtected=true" : "";
      const res = await sitesApiRequest<{ ok: boolean; deletedRow?: boolean }>(
        `/api/sites/previews/${item.id}${query}`,
        jsonInit({ confirmProtected }, "DELETE"),
      );
      toast.success(
        res.deletedRow
          ? `Prévia de teste de ${item.nomeNegocio} apagada com sucesso.`
          : `Prévia de ${item.nomeNegocio} removida mantendo o cliente intacto no CRM.`,
      );
      setDeletePanel(null);
      if (inspectedLeadId === item.id) {
        closeInspector();
      }
      await fetchPreviews();
    } catch (err) {
      if (err instanceof SitesApiError && (err.status === 409 || err.code === "PROTECTED_LEAD")) {
        setDeletePanel((prev) =>
          prev && prev.itemId === item.id
            ? { ...prev, protectedPrompt: err.message }
            : { itemId: item.id, source: "table", protectedPrompt: err.message },
        );
      } else {
        toast.error(extractErrorMessage(err, "Não foi possível excluir a prévia."));
      }
    } finally {
      setBusyDeleteId(null);
    }
  }

  function renderRetryInlinePanel(item: PreviewListItem): React.JSX.Element | null {
    if (!retryPanel || retryPanel.itemId !== item.id) return null;
    const isBusy = busyRegenId === item.id;
    const canSendWhatsApp = Boolean(item.hasWhatsApp);
    const effectiveTestMode = canSendWhatsApp ? retryPanel.testMode : true;
    const hasRecoverable = item.hasRecoverableHtml === true;
    const isRepairMode = hasRecoverable && retryPanel.retryMode === "repair";
    const submitLabel = hasRecoverable
      ? isRepairMode
        ? isBusy
          ? "Corrigindo..."
          : "Corrigir com este modelo"
        : isBusy
          ? "Recriando..."
          : "Recriar agora"
      : isBusy
        ? "Regerando..."
        : "Regerar agora";

    return (
      <div
        className={styles.inlinePanel}
        role="region"
        aria-label={`Trocar modelo e regerar ${item.nomeNegocio}`}
      >
        <div className={styles.inlinePanelHead}>
          <div className="flex flex-wrap items-center gap-2">
            <strong>
              {hasRecoverable
                ? isRepairMode
                  ? `Corrigir site ou trocar modelo: ${item.nomeNegocio}`
                  : `Recriar do zero com novo modelo: ${item.nomeNegocio}`
                : `Trocar modelo e regerar: ${item.nomeNegocio}`}
            </strong>
            {hasRecoverable && (
              <span className={styles.recoverableBadge}>
                <Wrench className="size-3 shrink-0" aria-hidden="true" />
                <span>HTML salvo para reparo</span>
              </span>
            )}
          </div>
          <span className="text-xs text-[#a5b1a8]">
            Selecione um modelo compatível (ferramentas + visão) ou mantenha o padrão global.
          </span>
        </div>

        {hasRecoverable && (
          <div className={styles.retryModeField}>
            <span className={styles.retryModeLabel}>Modo de recuperação</span>
            <div
              className={styles.retryModeGroup}
              role="group"
              aria-label={`Modo de recuperação de ${item.nomeNegocio}`}
            >
              {PREVIEW_RETRY_MODE_OPTIONS.map((option) => {
                const selected = retryPanel.retryMode === option.id;
                const OptionIcon = option.id === "repair" ? Wrench : RotateCcw;
                return (
                  <button
                    key={option.id}
                    type="button"
                    className={`${styles.retryModeOption} ${
                      option.id === "rebuild" ? styles.retryModeOptionRebuild : ""
                    }`}
                    aria-pressed={selected}
                    disabled={isBusy}
                    onClick={() =>
                      setRetryPanel((prev) =>
                        prev ? { ...prev, retryMode: option.id } : prev,
                      )
                    }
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
        )}

        <div className={styles.inlinePanelControls}>
          <label className="sr-only" htmlFor={`hub-retry-model-${item.id}`}>
            Modelo para regeração de {item.nomeNegocio}
          </label>
          <select
            id={`hub-retry-model-${item.id}`}
            aria-label={`Modelo para regeração de ${item.nomeNegocio}`}
            value={retryPanel.overrideModel}
            onChange={(event) =>
              setRetryPanel((prev) =>
                prev ? { ...prev, overrideModel: event.target.value } : prev,
              )
            }
            disabled={isBusy}
          >
            <option value="">Manter padrão global</option>
            <ModelOptions models={compatibleModels} markNoVision />
          </select>

          <label className={styles.inlineToggleLabel}>
            <input
              type="checkbox"
              role="switch"
              checked={effectiveTestMode}
              disabled={!canSendWhatsApp || isBusy}
              onChange={(event) =>
                setRetryPanel((prev) =>
                  prev ? { ...prev, testMode: event.target.checked } : prev,
                )
              }
              className={styles.toggleSwitch}
            />
            <span>Modo teste</span>
          </label>

          <Button
            type="button"
            disabled={isBusy}
            onClick={() => void handleSubmitRetry(item)}
          >
            {isBusy ? (
              <Loader2 className="size-4 animate-spin" aria-hidden="true" />
            ) : isRepairMode ? (
              <Wrench className="size-4" aria-hidden="true" />
            ) : (
              <RotateCcw className="size-4" aria-hidden="true" />
            )}
            <span>{submitLabel}</span>
          </Button>

          <button
            type="button"
            className={styles.actionBtn}
            disabled={isBusy}
            onClick={() => setRetryPanel(null)}
          >
            Cancelar
          </button>
        </div>

        {aiModelsLoading && (
          <p className="m-0 text-xs text-[#a5b1a8]">Carregando modelos compatíveis...</p>
        )}
      </div>
    );
  }

  function renderDeleteInlinePanel(item: PreviewListItem): React.JSX.Element | null {
    if (!deletePanel || deletePanel.itemId !== item.id) return null;
    const isBusy = busyDeleteId === item.id;
    const isProtectedStep = Boolean(deletePanel.protectedPrompt);

    return (
      <div
        className={`${styles.inlinePanel} ${isProtectedStep ? styles.inlinePanelWarn : styles.inlinePanelDanger}`}
        role="region"
        aria-label={`Confirmar exclusão da prévia de ${item.nomeNegocio}`}
      >
        <div className={styles.inlinePanelHead}>
          <strong>
            {isProtectedStep
              ? `Lead protegido — confirmação adicional (${item.nomeNegocio})`
              : `Excluir prévia de ${item.nomeNegocio}?`}
          </strong>
          <p className="m-0 text-xs leading-relaxed text-[#f3e4bd]">
            {isProtectedStep
              ? deletePanel.protectedPrompt
              : item.isSyntheticLocal
                ? "Apaga a prévia de teste, ZIP e URL da Vercel."
                : "Remove a prévia, ZIP e URL da Vercel mantendo o cliente intacto no CRM."}
          </p>
        </div>

        <div className={styles.inlinePanelControls}>
          <button
            type="button"
            className={`${styles.actionBtn} ${styles.actionBtnDanger}`}
            disabled={isBusy}
            onClick={() => void handleConfirmDelete(item, isProtectedStep)}
          >
            {isBusy ? (
              <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />
            ) : (
              <Trash2 className="size-3.5" aria-hidden="true" />
            )}
            <span>
              {isBusy
                ? "Excluindo..."
                : isProtectedStep
                  ? "Confirmar exclusão (lead protegido)"
                  : "Confirmar exclusão"}
            </span>
          </button>
          <button
            type="button"
            className={styles.actionBtn}
            disabled={isBusy}
            onClick={() => setDeletePanel(null)}
          >
            Cancelar
          </button>
        </div>
      </div>
    );
  }

  function clearFilters(): void {
    setSearchInput("");
    setDebouncedQuery("");
    setStatusFilter("all");
    setOriginFilter("all");
  }

  const filterPills: ReadonlyArray<{ id: StatusFilter; label: string; count: number }> = [
    { id: "all", label: "Todas", count: counts.all },
    { id: "active", label: "Em andamento", count: counts.active },
    { id: "ready", label: "Prontas", count: counts.ready },
    { id: "awaiting_delivery", label: "Aguardando entrega", count: counts.awaitingDelivery },
    { id: "failed", label: "Com falha / Paradas", count: counts.failed },
    { id: "test", label: "Modo teste", count: counts.test },
  ];

  return (
    <div className={styles.page} data-now={nowTick}>
      <div className={styles.pageHeader}>
        <div>
          <h1>Central de Prévias</h1>
          <p>
            Acompanhe gerações automáticas do WhatsApp e testes manuais, inspecione marca e check físico + Impeccable, e baixe o ZIP offline pronto para edição.
          </p>
        </div>
      </div>

      {/* Checklist não-bloqueante de 1º acesso */}
      {needsSetup && setupReady && (
        <section className={styles.setupBanner} aria-label="Checklist inicial de configuração">
          <div className={styles.setupBannerHead}>
            <h2 className={styles.setupBannerTitle}>
              <SlidersHorizontal className="size-4 text-[#fcd34d]" aria-hidden="true" />
              <span>Finalize a configuração para gerar prévias sem erros</span>
            </h2>
            <div className="flex flex-wrap gap-2">
              <Link href="/configuracoes" className={styles.setupLink}>
                <span>Abrir Configurações de IA</span>
                <ArrowRight className="size-3.5" aria-hidden="true" />
              </Link>
              <Link href="/sites/settings" className={styles.setupLink}>
                <span>Configurar Sites IA</span>
                <ArrowRight className="size-3.5" aria-hidden="true" />
              </Link>
            </div>
          </div>
          <p className={styles.setupBannerDesc}>
            Você ainda pode explorar a central abaixo, mas o motor OpenCode precisa desses itens ativos na conta e na VPS:
          </p>
          <ul className={styles.setupList}>
            <li className={`${styles.setupItem} ${setupReady.hasAiProvider ? styles.setupItemDone : ""}`}>
              {setupReady.hasAiProvider ? (
                <Check className="size-4 shrink-0" aria-hidden="true" />
              ) : (
                <XCircle className="size-4 shrink-0 text-[#fcd34d]" aria-hidden="true" />
              )}
              <span>Provedor de IA conectado</span>
            </li>
            <li className={`${styles.setupItem} ${setupReady.hasModel ? styles.setupItemDone : ""}`}>
              {setupReady.hasModel ? (
                <Check className="size-4 shrink-0" aria-hidden="true" />
              ) : (
                <XCircle className="size-4 shrink-0 text-[#fcd34d]" aria-hidden="true" />
              )}
              <span>Modelo compatível selecionado</span>
            </li>
            <li className={`${styles.setupItem} ${setupReady.hasVercelToken ? styles.setupItemDone : ""}`}>
              {setupReady.hasVercelToken ? (
                <Check className="size-4 shrink-0" aria-hidden="true" />
              ) : (
                <XCircle className="size-4 shrink-0 text-[#fcd34d]" aria-hidden="true" />
              )}
              <span>Token da Vercel configurado</span>
            </li>
          </ul>
        </section>
      )}

      {/* Faixa compacta de Saúde da VPS e Resumo */}
      <section className={styles.healthStrip} aria-label="Saúde do motor e resumo da fila">
        <div className={styles.healthLeft}>
          <span
            className={`${styles.workerBadge} ${healthBadge.cls}`}
            title={healthBadge.hint}
          >
            <span className={styles.statusDot} aria-hidden="true" />
            <span>{healthBadge.text}</span>
          </span>

          <Popover.Root open={modelPopoverOpen} onOpenChange={handleModelPopoverOpenChange}>
            <Popover.Trigger
              type="button"
              className={`${styles.modelTriggerBtn} ${hasIncompatibleActiveModel ? styles.modelTriggerBtnWarn : ""}`}
              aria-label="Alterar modelo geral de Sites IA"
              title={
                hasIncompatibleActiveModel
                  ? activeModelsMeta?.reason ||
                    "O modelo ativo não é compatível com visão/ferramentas no OpenCode."
                  : activeBuildModel || "Automático (melhor modelo configurado)"
              }
            >
              {hasIncompatibleActiveModel ? (
                <AlertTriangle className="size-3.5 shrink-0" aria-hidden="true" />
              ) : (
                <Cpu className="size-3.5 shrink-0 text-[#8fd8b6]" aria-hidden="true" />
              )}
              <span>Modelo:</span>
              <code
                className={styles.modelTriggerCode}
                title={activeBuildModel || "Automático"}
              >
                {activeBuildModel || "Automático"}
              </code>
              {hasEffectiveSplit && (
                <span
                  className={styles.modelSplitBadge}
                  title={`Build: ${activeBuildModel} · Reparo: ${activeRepairModel || activeBuildModel} · QA: ${activeQaModel || activeBuildModel}`}
                >
                  split
                </span>
              )}
              {divergentAgentOverridesForChip.length > 0 && (
                <span
                  className={styles.modelOverrideDot}
                  title={`Agente(s) com modelo próprio: ${divergentAgentOverridesForChip.map((ov) => `${ov.name} (${ov.buildModel})`).join(", ")}`}
                  aria-label="Há agente com modelo próprio diferente do global"
                />
              )}
              <ChevronDown className={styles.modelTriggerChevron} aria-hidden="true" />
            </Popover.Trigger>

            <Popover.Portal>
              <Popover.Positioner
                side="bottom"
                align="start"
                sideOffset={8}
                className={styles.modelPopoverPositioner}
              >
                <Popover.Popup
                  className={`${styles.dialog} ${styles.modelPopoverPopup}`}
                  aria-label="Configurar modelo geral de Sites IA"
                >
                  <div className={styles.modelPopoverHeader}>
                    <div className="min-w-0">
                      <Popover.Title className={styles.modelPopoverTitle}>
                        Modelo geral de Sites IA
                      </Popover.Title>
                      <Popover.Description className={styles.modelPopoverDesc}>
                        Define o padrão global do OpenCode sem sair da Central de Prévias.
                      </Popover.Description>
                    </div>
                    <Popover.Close
                      type="button"
                      className={styles.modelPopoverCloseBtn}
                      aria-label="Fechar seletor de modelo geral"
                    >
                      <X className="size-4" aria-hidden="true" />
                    </Popover.Close>
                  </div>

                  <div className={styles.field}>
                    <div className="flex items-center justify-between gap-2">
                      <label htmlFor="quick-global-model-select">Modelo padrão</label>
                      <button
                        type="button"
                        className="inline-flex items-center gap-1 text-[11px] font-medium text-[#9cebc5] transition hover:text-white disabled:opacity-50"
                        disabled={aiModelsLoading}
                        onClick={() => void refreshAiModels()}
                        aria-label="Atualizar catálogo de modelos"
                        title="Consultar agora os modelos disponíveis na OpenRouter, NVIDIA e Gemini"
                      >
                        <RefreshCw
                          className={`size-3 ${aiModelsLoading ? "animate-spin" : ""}`}
                          aria-hidden="true"
                        />
                        <span>{aiModelsLoading ? "Atualizando..." : "Atualizar lista"}</span>
                      </button>
                    </div>
                    <div className={styles.modelInputLine}>
                      <select
                        id="quick-global-model-select"
                        value={draftModel}
                        disabled={savingGlobalModel}
                        onChange={(event) => handleDraftModelChange(event.target.value)}
                      >
                        <option value="">Automático (melhor modelo configurado)</option>
                        {isDraftSavedMissing && (
                          <option value={draftModel}>
                            {draftModel}{" "}
                            {isDraftBroken ? "(incompatível — troque este modelo)" : "(salvo)"}
                          </option>
                        )}
                        <ModelOptions models={compatibleModels} markNoVision />
                      </select>

                      <button
                        type="button"
                        className={styles.actionBtn}
                        disabled={testingGlobalModel || savingGlobalModel || isDraftBroken}
                        onClick={() => void handleTestGlobalModel()}
                      >
                        {testingGlobalModel ? (
                          <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />
                        ) : (
                          <FlaskConical className="size-3.5" aria-hidden="true" />
                        )}
                        <span>{testingGlobalModel ? "Testando..." : "Testar"}</span>
                      </button>
                    </div>
                    {aiModelsLoading ? (
                      <p className={styles.fieldHint}>Carregando modelos compatíveis...</p>
                    ) : (() => {
                      const signal = formatLiveModelSignalPt(
                        effectiveDraftTarget,
                        aiModels,
                        modelTelemetry,
                      );
                      return signal ? (
                        <p className="m-0 mt-1 text-xs text-[#8ea595]">{signal}</p>
                      ) : null;
                    })()}
                  </div>

                  {isDraftBroken && (
                    <div role="alert" className={styles.safetyWarning}>
                      <AlertTriangle
                        className="mt-0.5 size-4 shrink-0 text-[#fcd34d]"
                        aria-hidden="true"
                      />
                      <span>
                        O modelo <code className={styles.monoCode}>{draftModel}</code> não é
                        compatível com ferramentas e visão no OpenCode. Escolha outro modelo na
                        lista acima.
                      </span>
                    </div>
                  )}

                  {globalTestResult && (
                    <div
                      role="status"
                      className={`${styles.testInline} ${globalTestResult.ok ? styles.testOk : styles.testErr}`}
                    >
                      {globalTestResult.ok ? (
                        <>
                          <CheckCircle2 className="size-3.5 shrink-0" aria-hidden="true" />
                          <span>
                            {[
                              "OK",
                              typeof globalTestResult.latencyMs === "number"
                                ? formatDurationMs(globalTestResult.latencyMs)
                                : "",
                              globalTestResult.supportsTools && globalTestResult.supportsVision
                                ? "Tools ✓ · Visão ✓"
                                : globalTestResult.supportsTools
                                  ? "Tools ✓"
                                  : globalTestResult.supportsVision
                                    ? "Visão ✓"
                                    : "",
                              globalTestResult.provider || "",
                            ]
                              .filter(Boolean)
                              .join(" · ")}
                          </span>
                        </>
                      ) : (
                        <>
                          <XCircle className="size-3.5 shrink-0" aria-hidden="true" />
                          <span>
                            {globalTestResult.error || "Falha ao validar modelo."}
                            {globalTestResult.hint ? ` ${globalTestResult.hint}` : ""}
                          </span>
                        </>
                      )}
                    </div>
                  )}

                  <div className={styles.modelPopoverToggleBlock}>
                    <label className={styles.modelPopoverToggleRow}>
                      <span>Usar o mesmo para Build, Reparo e QA</span>
                      <input
                        type="checkbox"
                        role="switch"
                        checked={unifyAllRoles}
                        disabled={savingGlobalModel}
                        onChange={(event) => handleUnifyRolesChange(event.target.checked)}
                        className={styles.toggleSwitch}
                      />
                    </label>
                    {!unifyAllRoles && hasConfiguredSplit ? (
                      <p className={styles.modelPopoverSplitLine}>
                        Reparo:{" "}
                        <code className={styles.monoCode}>
                          {configuredModels.repair || activeRepairModel || "Mesmo do Build"}
                        </code>{" "}
                        · QA:{" "}
                        <code className={styles.monoCode}>
                          {configuredModels.qa || activeQaModel || "Mesmo do Build"}
                        </code>
                      </p>
                    ) : unifyAllRoles && hasConfiguredSplit ? (
                      <p className={styles.modelPopoverSplitLine}>
                        Ao aplicar, Reparo e QA passarão a herdar este modelo automaticamente.
                      </p>
                    ) : !unifyAllRoles ? (
                      <p className={styles.modelPopoverSplitLine}>
                        Apenas o modelo de Geração / Build será alterado; Reparo e QA continuam como
                        estão.
                      </p>
                    ) : null}
                  </div>

                  {divergentAgentOverridesInPopover.length > 0 && (
                    <div role="status" className={styles.modelOverrideAlert}>
                      <div className="flex items-start gap-2">
                        <AlertTriangle
                          className="mt-0.5 size-4 shrink-0 text-[#fcd34d]"
                          aria-hidden="true"
                        />
                        <div className="min-w-0 flex-1 space-y-1">
                          <strong className="block text-xs font-semibold text-[#fef0c7]">
                            Agente(s) com modelo próprio
                          </strong>
                          <p className="m-0 text-xs text-[#f3e4bd]">
                            O modelo definido no agente tem prioridade nas prévias disparadas por ele.{" "}
                            <Link href="/agente" className="underline hover:text-[#fef3c7]">
                              Abrir /agente
                            </Link>
                          </p>
                        </div>
                      </div>
                      <ul className={styles.modelOverrideList}>
                        {divergentAgentOverridesInPopover.map((ov) => (
                          <li key={ov.agentId} className={styles.modelOverrideRow}>
                            <span className="min-w-0 flex-1 text-xs text-[#fef0c7]">
                              <strong>{ov.name}</strong>:{" "}
                              <code className={styles.monoCode}>{ov.buildModel}</code>
                            </span>
                            <button
                              type="button"
                              className={styles.modelOverrideFollowBtn}
                              disabled={clearingAgentId !== null}
                              onClick={() => void handleFollowGlobalForAgent(ov)}
                            >
                              {clearingAgentId === ov.agentId
                                ? "Atualizando..."
                                : "Seguir global"}
                            </button>
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}

                  <div className={styles.modelPopoverFooter}>
                    <div className={styles.modelPopoverFooterMeta}>
                      {counts.active > 0 && <span>Vale para próximas gerações</span>}
                      <Link
                        href="/sites/settings#motor"
                        className={styles.modelPopoverAdvLink}
                        onClick={() => handleModelPopoverOpenChange(false)}
                      >
                        Avançado
                      </Link>
                    </div>
                    <div className={styles.modelPopoverFooterActions}>
                      <button
                        type="button"
                        className={styles.actionBtn}
                        disabled={savingGlobalModel}
                        onClick={() => handleModelPopoverOpenChange(false)}
                      >
                        Cancelar
                      </button>
                      <Button
                        type="button"
                        disabled={!isGlobalModelDirty || savingGlobalModel || isDraftBroken}
                        onClick={() => void handleSaveGlobalModel()}
                      >
                        {savingGlobalModel ? (
                          <Loader2 className="size-4 animate-spin" aria-hidden="true" />
                        ) : (
                          <Check className="size-4" aria-hidden="true" />
                        )}
                        <span>
                          {savingGlobalModel ? "Aplicando..." : "Aplicar como padrão geral"}
                        </span>
                      </Button>
                    </div>
                  </div>
                </Popover.Popup>
              </Popover.Positioner>
            </Popover.Portal>
          </Popover.Root>

          {hasIncompatibleActiveModel && (
            <div className="inline-flex flex-wrap items-center gap-2">
              <span
                role="status"
                className={styles.modelAlertChip}
                title={
                  activeModelsMeta?.reason ||
                  "O modelo ativo não é compatível com visão/ferramentas no OpenCode."
                }
              >
                <AlertTriangle className="size-3.5 shrink-0" aria-hidden="true" />
                <span>
                  {activeBuildModel.trim() ? "Modelo incompatível" : "Modelo não configurado"}
                </span>
              </span>
              <Link href="/sites/settings#motor" className={styles.setupLink}>
                <span>Escolher modelo compatível</span>
                <ArrowRight className="size-3.5" aria-hidden="true" />
              </Link>
            </div>
          )}

          <dl className={styles.healthMetrics}>
            <div className={styles.healthMetricItem}>
              <dt>Em andamento</dt>
              <dd>{counts.active}</dd>
            </div>
            <div className={styles.healthMetricItem}>
              <dt>Prontas</dt>
              <dd>{counts.ready}</dd>
            </div>
            <div className={styles.healthMetricItem}>
              <dt>Aguardando entrega</dt>
              <dd>{counts.awaitingDelivery}</dd>
            </div>
            <div className={styles.healthMetricItem}>
              <dt>Falhas</dt>
              <dd>{counts.failed}</dd>
            </div>
          </dl>
        </div>

        <div className={styles.healthRight}>
          <button
            type="button"
            className={styles.actionBtn}
            onClick={() => {
              void fetchPreviews();
              void refreshAiModels?.();
            }}
            disabled={refreshing}
            aria-label="Atualizar lista de prévias"
          >
            <RefreshCw className={`size-3.5 ${refreshing ? "animate-spin" : ""}`} aria-hidden="true" />
            <span>Atualizar</span>
          </button>
          <Button type="button" onClick={() => router.push("/sites?tab=gerar")}>
            <Plus className="size-4" aria-hidden="true" />
            <span>Nova prévia</span>
          </Button>
        </div>
      </section>

      {/* Banner de erro não-destrutivo */}
      {error && (
        <div role="alert" className={styles.errorBanner}>
          <div className={styles.errorBannerCopy}>
            <AlertTriangle className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
            <span>{error}</span>
          </div>
          <Button type="button" variant="outline" onClick={() => void fetchPreviews()}>
            Tentar novamente
          </Button>
        </div>
      )}

      {/* Bloco "Em andamento agora" — só aparece quando há jobs ativos */}
      {activeItems.length > 0 && (
        <section className={styles.activeSection} aria-live="polite" aria-label="Gerações em andamento agora">
          <div className={styles.activeSectionHeader}>
            <h2>
              <Activity className="size-4 text-[#7dd3fc]" aria-hidden="true" />
              <span>Em andamento agora ({activeItems.length})</span>
            </h2>
            <span>Atualização automática a cada 4s</span>
          </div>

          <div className={styles.activeRunList}>
            {activeItems.map((item) => {
              const stageMap = normalizeStageMap(item.stages);
              const isRetryPending = item.previaStatus === "PREVIA_RETRY_PENDENTE";
              const isStopping = busyCancelId === item.id;
              return (
                <article key={item.id} className={styles.activeRunRow}>
                  <div className={styles.activeRunTop}>
                    <div className={styles.activeRunIdentity}>
                      <strong>{item.nomeNegocio}</strong>
                      {item.ramoNegocio && <span className={styles.originTag}>{item.ramoNegocio}</span>}
                      <span className={styles.originTag}>
                        {item.origin === "whatsapp" ? "WhatsApp Auto" : "Manual"}
                      </span>
                      {item.testMode && (
                        <span className={`${styles.statusPill} ${styles.statusTest}`}>Modo teste</span>
                      )}
                      {isRetryPending && (
                        <span className={`${styles.statusPill} ${styles.statusWait}`}>
                          Aguardando nova tentativa
                        </span>
                      )}
                      {item.activeMode === "edit" && (
                        <span className={`${styles.statusPill} ${styles.statusRunning}`}>
                          Ajuste /impeccable
                        </span>
                      )}
                      {item.liveModelUsed && (
                        <span
                          className={styles.liveModelChip}
                          title={`Modelo em execução: ${item.liveModelUsed}`}
                        >
                          <Cpu className="size-3 shrink-0 text-[#6ee7b7]" aria-hidden="true" />
                          <code className={styles.monoCode}>{item.liveModelUsed}</code>
                        </span>
                      )}
                      {item.hasRecoverableHtml === true && (
                        <span
                          className={styles.recoverableBadge}
                          title="Existe HTML salvo pronto para correção em-place sem recriar do zero."
                        >
                          <Wrench className="size-3 shrink-0" aria-hidden="true" />
                          <span>HTML salvo para reparo</span>
                        </span>
                      )}
                    </div>
                    <div className={styles.activeRunMeta}>
                      <span>Tentativa {Math.max(1, item.attempts)}/3</span>
                      {isRetryPending ? (
                        <span className={styles.retryCountdown}>
                          <Clock className="size-3.5" aria-hidden="true" />
                          <span>{formatRetryCountdownPt(item.previewRetryAfter, nowTick)}</span>
                        </span>
                      ) : (
                        <span className="inline-flex items-center gap-1">
                          <Clock className="size-3.5" aria-hidden="true" />
                          <span>{formatElapsedSince(item.updatedAt || item.createdAt)}</span>
                        </span>
                      )}
                      <button
                        type="button"
                        className={styles.actionBtn}
                        onClick={() => openInspector(item.id, "logs")}
                      >
                        <Terminal className="size-3.5" aria-hidden="true" />
                        <span>Logs ao vivo</span>
                      </button>
                      <button
                        type="button"
                        className={styles.actionBtn}
                        onClick={() => openInspector(item.id)}
                      >
                        <Eye className="size-3.5" aria-hidden="true" />
                        <span>Inspecionar</span>
                      </button>
                      <button
                        type="button"
                        className={`${styles.actionBtn} ${styles.actionBtnWarn}`}
                        disabled={isStopping}
                        onClick={() => void handleCancelJob(item)}
                        aria-label={`Parar geração de ${item.nomeNegocio}`}
                      >
                        {isStopping ? (
                          <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />
                        ) : (
                          <Square className="size-3.5" aria-hidden="true" />
                        )}
                        <span>{isStopping ? "Parando..." : "Parar"}</span>
                      </button>
                      {isRetryPending && (
                        <>
                          <button
                            type="button"
                            className={styles.actionBtn}
                            onClick={() => openRetryPanel(item, "active")}
                            aria-label={`Trocar modelo de ${item.nomeNegocio}`}
                          >
                            <RotateCcw className="size-3.5" aria-hidden="true" />
                            <span>Trocar modelo</span>
                          </button>
                          <button
                            type="button"
                            className={`${styles.actionBtn} ${styles.actionBtnDanger}`}
                            onClick={() => openDeletePanel(item, "active")}
                            aria-label={`Excluir prévia de ${item.nomeNegocio}`}
                          >
                            <Trash2 className="size-3.5" aria-hidden="true" />
                            <span>Excluir</span>
                          </button>
                        </>
                      )}
                    </div>
                  </div>

                  {item.liveLogLast && (
                    <div className={styles.liveLogSnippet}>
                      <time className={styles.liveLogTime} dateTime={item.liveLogLast.ts}>
                        {formatLogTimePt(item.liveLogLast.ts)}
                      </time>
                      <span className={styles.liveLogSnippetBadge}>
                        {previewLiveLogSourceLabel(item.liveLogLast.source)}
                      </span>
                      <span className="min-w-0 flex-1 truncate text-[#edf2ee]">
                        {item.liveLogLast.message}
                      </span>
                    </div>
                  )}

                  {isRetryPending && item.error && (
                    <p className="m-0 text-xs text-[#fde68a]">
                      Último motivo: {item.error}
                    </p>
                  )}

                  {retryPanel?.itemId === item.id && retryPanel.source === "active" && renderRetryInlinePanel(item)}
                  {deletePanel?.itemId === item.id && deletePanel.source === "active" && renderDeleteInlinePanel(item)}

                  <ol className={styles.stageTrack}>
                    {PREVIEW_STAGE_ORDER.map((stage, idx) => {
                      const st = inferStageStatus(item, stage.key, idx);
                      const detailText = stageMap[stage.key]?.detail || "";
                      const stepCls =
                        st === "done"
                          ? styles.stageDone
                          : st === "running"
                            ? styles.stageRunning
                            : st === "error"
                              ? styles.stageError
                              : st === "skipped"
                                ? styles.stageSkipped
                                : "";
                      return (
                        <li key={stage.key} className={`${styles.stageStep} ${stepCls}`}>
                          <span className={styles.stageStepHead}>
                            {st === "done" ? (
                              <CheckCircle2 className="size-3.5 shrink-0" aria-hidden="true" />
                            ) : st === "running" ? (
                              <Loader2 className="size-3.5 shrink-0 animate-spin" aria-hidden="true" />
                            ) : st === "error" ? (
                              <XCircle className="size-3.5 shrink-0" aria-hidden="true" />
                            ) : (
                              <Clock className="size-3.5 shrink-0" aria-hidden="true" />
                            )}
                            <span>{stage.label}</span>
                          </span>
                          <span className={styles.stageStepDetail}>
                            {detailText ||
                              (st === "done"
                                ? "Concluído"
                                : st === "running"
                                  ? "Executando"
                                  : st === "skipped"
                                    ? "Modo teste"
                                    : st === "error"
                                      ? "Falhou"
                                      : "Aguardando")}
                          </span>
                        </li>
                      );
                    })}
                  </ol>
                </article>
              );
            })}
          </div>
        </section>
      )}

      {/* Filtros & Busca */}
      <section className={styles.toolbar} aria-label="Filtros da lista de prévias">
        <div className={styles.toolbarRow}>
          <div className={styles.searchWrap}>
            <Search className={styles.searchIcon} aria-hidden="true" />
            <input
              type="search"
              value={searchInput}
              onChange={(event) => setSearchInput(event.target.value)}
              placeholder="Buscar por empresa, nicho ou telefone..."
              aria-label="Buscar prévias por empresa, nicho ou telefone"
              className={styles.searchInput}
            />
          </div>

          <label className="inline-flex items-center gap-2 text-xs text-[#a5b1a8]">
            <span>Origem</span>
            <select
              aria-label="Filtrar por origem"
              value={originFilter}
              onChange={(event) => setOriginFilter(event.target.value as OriginFilter)}
              className={styles.originSelect}
            >
              <option value="all">Todas as origens</option>
              <option value="whatsapp">WhatsApp Auto</option>
              <option value="manual">Manual</option>
            </select>
          </label>
        </div>

        <div className={styles.pillRow} role="group" aria-label="Filtrar por status">
          {filterPills.map((pill) => (
            <button
              key={pill.id}
              type="button"
              className={styles.pillButton}
              aria-pressed={statusFilter === pill.id}
              onClick={() => setStatusFilter(pill.id)}
            >
              <span>{pill.label}</span>
              <span className={styles.pillCount}>{pill.count}</span>
            </button>
          ))}
        </div>
      </section>

      {/* Tabela Densa ou Estados de Carregamento / Vazio */}
      {items === null ? (
        <div
          role="status"
          aria-busy="true"
          aria-label="Carregando prévias"
          className={`${styles.tableFrame} ${styles.skeletonTable}`}
        >
          {[1, 2, 3, 4, 5].map((row) => (
            <div key={row} className={styles.skeletonRow}>
              <div className={styles.skeletonBar} style={{ width: "78%" }} />
              <div className={styles.skeletonBar} style={{ width: "68%" }} />
              <div className={styles.skeletonBar} style={{ width: "64%" }} />
              <div className={styles.skeletonBar} style={{ width: "48%" }} />
              <div className={styles.skeletonBar} style={{ width: "60%" }} />
              <div className={styles.skeletonBar} style={{ width: "90%" }} />
            </div>
          ))}
        </div>
      ) : filteredItems.length === 0 ? (
        hasFiltersActive ? (
          /* Estado vazio 1: Filtros sem correspondência */
          <div className={styles.emptyBox}>
            <Search aria-hidden="true" />
            <h2>Nenhuma prévia encontrada com esses filtros</h2>
            <p>
              Ajuste o termo de busca, a origem ou o status selecionado para visualizar outras prévias da conta.
            </p>
            <div className={styles.emptyActions}>
              <Button type="button" variant="outline" onClick={clearFilters}>
                Limpar filtros
              </Button>
            </div>
          </div>
        ) : needsSetup ? (
          /* Estado vazio 2: Setup inicial pendente */
          <div className={styles.emptyBox}>
            <SlidersHorizontal aria-hidden="true" />
            <h2>Configure seu motor antes da primeira prévia</h2>
            <p>
              Conecte um provedor de IA, valide um modelo compatível e verifique o token da Vercel para liberar as gerações autônomas.
            </p>
            <div className={styles.emptyActions}>
              <Button type="button" onClick={() => router.push("/sites/settings")}>
                Abrir Configurações de Sites IA
              </Button>
              <Button type="button" variant="outline" onClick={() => router.push("/configuracoes")}>
                Conectar provedor de IA
              </Button>
            </div>
          </div>
        ) : workerHealth?.state === "offline" ? (
          /* Estado vazio 3: Worker offline sem histórico */
          <div className={styles.emptyBox}>
            <ServerOff aria-hidden="true" />
            <h2>Worker de Sites IA fora do ar na VPS</h2>
            <p>
              Nenhuma prévia foi gerada ainda e o serviço autônomo não enviou sinal recente. Revise o diagnóstico do motor antes de iniciar testes.
            </p>
            <div className={styles.emptyActions}>
              <Button type="button" onClick={() => router.push("/sites/settings#motor")}>
                Ver diagnóstico do motor
              </Button>
              <Button type="button" variant="outline" onClick={() => void fetchPreviews()}>
                Atualizar status
              </Button>
            </div>
          </div>
        ) : (
          /* Estado vazio 4: Motor pronto, nenhuma prévia gerada ainda */
          <div className={styles.emptyBox}>
            <LayoutTemplate aria-hidden="true" />
            <h2>Nenhuma prévia gerada ainda</h2>
            <p>
              Gere sua primeira prévia em Modo Teste a partir de um lead existente ou colando o link do Google Maps — nada é enviado no WhatsApp sem a sua confirmação.
            </p>
            <div className={styles.emptyActions}>
              <Button type="button" onClick={() => router.push("/sites?tab=gerar")}>
                <Sparkles className="size-4" aria-hidden="true" />
                <span>Gerar primeira prévia de teste</span>
              </Button>
            </div>
          </div>
        )
      ) : (
        <div className={styles.tableFrame}>
          <div className={styles.tableScroll}>
            <table className={styles.previewsTable}>
              <thead>
                <tr>
                  <th scope="col">Empresa &amp; Origem</th>
                  <th scope="col">Status</th>
                  <th scope="col">Marca</th>
                  <th scope="col" title="Check físico + Impeccable">QA</th>
                  <th scope="col">Atualizado</th>
                  <th scope="col" className="text-right">Ações</th>
                </tr>
              </thead>
              <tbody>
                {filteredItems.map((item) => {
                  const swatches = (item.brand?.swatches ?? []).slice(0, 4);
                  const externalUrl = safeHttpUrl(item.targetUrl) || safeHttpUrl(item.linkPrevia);
                  const isActive = isActivePreviewStatus(item.previaStatus);
                  const isRetryPending = item.previaStatus === "PREVIA_RETRY_PENDENTE";
                  const isCancelled = isCancelledPreviewStatus(item.previaStatus);
                  const isFailed = isFailedPreviewStatus(item.previaStatus) && !isCancelled;
                  const isAwaitingDelivery = Boolean(
                    item.previaStatus && AWAITING_DELIVERY_PREVIEW_STATUSES.has(item.previaStatus),
                  );
                  const isReady = Boolean(
                    item.previaStatus && READY_PREVIEW_STATUSES.has(item.previaStatus),
                  );
                  const canSwapModelInline = isFailed || isCancelled || isRetryPending;
                  const statusClass = isCancelled
                    ? styles.statusCancelled
                    : isFailed
                      ? styles.statusFailed
                      : isRetryPending || isAwaitingDelivery
                        ? styles.statusWait
                        : isActive
                          ? styles.statusRunning
                          : isReady
                            ? item.testMode
                              ? styles.statusTest
                              : styles.statusReady
                            : styles.statusCancelled;
                  const showTableRetryPanel =
                    retryPanel?.itemId === item.id && retryPanel.source === "table";
                  const showTableDeletePanel =
                    deletePanel?.itemId === item.id && deletePanel.source === "table";

                  return (
                    <Fragment key={item.id}>
                      <tr>
                        <td>
                          <div className={styles.leadCell}>
                            <button
                              type="button"
                              className={styles.leadTitleBtn}
                              onClick={() => openInspector(item.id)}
                            >
                              {item.nomeNegocio}
                            </button>
                            <div className={styles.leadSubline}>
                              <span>{item.ramoNegocio || "Sem nicho"}</span>
                              <span className={styles.originTag}>
                                {item.origin === "whatsapp" ? "WhatsApp Auto" : "Manual"}
                              </span>
                              {item.testMode && <span className={styles.originTag}>Teste</span>}
                              {item.hasRecoverableHtml === true && (
                                <span
                                  className={styles.recoverableBadge}
                                  title="Existe HTML salvo pronto para correção em-place sem recriar do zero."
                                >
                                  <Wrench className="size-3 shrink-0" aria-hidden="true" />
                                  <span>HTML salvo para reparo</span>
                                </span>
                              )}
                            </div>
                          </div>
                        </td>

                        <td>
                          {(() => {
                            const showRowError = Boolean(item.error && !isReady && !isAwaitingDelivery);
                            return (
                              <div className="flex flex-col items-start gap-1">
                                <span
                                  className={`${styles.statusPill} ${statusClass}`}
                                  title={showRowError ? item.error || undefined : undefined}
                                >
                                  {previewStatusLabel(item.previaStatus, item.testMode)}
                                </span>
                                {isRetryPending && item.previewRetryAfter && (
                                  <span className={styles.retryCountdown}>
                                    {formatRetryCountdownPt(item.previewRetryAfter, nowTick)}
                                  </span>
                                )}
                                {showRowError && (
                                  <span
                                    className="max-w-[210px] truncate text-xs text-[#fda4af]"
                                    title={item.error || undefined}
                                  >
                                    {item.error}
                                  </span>
                                )}
                              </div>
                            );
                          })()}
                        </td>

                        <td>
                          <div className={styles.brandCell}>
                            {swatches.length > 0 ? (
                              <div className={styles.swatchRow} aria-label="Paleta de cores da marca">
                                {swatches.map((hex, i) => (
                                  <span
                                    key={`${item.id}-sw-${i}`}
                                    className={styles.swatchDot}
                                    style={{ backgroundColor: hex }}
                                    title={hex}
                                  />
                                ))}
                              </div>
                            ) : (
                              <span className="text-xs text-[#a5b1a8]">Sem paleta</span>
                            )}
                            <span
                              className={`${styles.logoTag} ${item.brand?.logoFound ? styles.logoTagReal : ""}`}
                            >
                              {item.brand?.logoFound ? "Logo real" : "Tipográfica"}
                            </span>
                          </div>
                        </td>

                        <td>
                          {typeof item.qaScore === "number" ? (
                            <span
                              className={`${styles.qaScore} ${
                                item.qaScore >= 80
                                  ? styles.qaHigh
                                  : item.qaScore >= 60
                                    ? styles.qaMid
                                    : styles.qaLow
                              }`}
                            >
                              {item.qaScore}
                              <span className={styles.qaDenom}>/100</span>
                            </span>
                          ) : (
                            <span className="text-xs text-[#a5b1a8]">—</span>
                          )}
                        </td>

                        <td className="whitespace-nowrap text-xs text-[#a5b1a8]">
                          {formatRelativePt(item.updatedAt || item.createdAt)}
                        </td>

                        <td>
                          <div className={styles.rowActions}>
                            <button
                              type="button"
                              className={`${styles.actionBtn} ${styles.actionBtnPrimary}`}
                              onClick={() => openInspector(item.id)}
                            >
                              <Eye className="size-3.5" aria-hidden="true" />
                              <span>Visualizar</span>
                            </button>

                            {isActive && (
                              <button
                                type="button"
                                className={`${styles.actionBtn} ${styles.actionBtnWarn}`}
                                disabled={busyCancelId === item.id}
                                onClick={() => void handleCancelJob(item)}
                                aria-label={`Parar geração de ${item.nomeNegocio}`}
                                title="Parar geração"
                              >
                                {busyCancelId === item.id ? (
                                  <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />
                                ) : (
                                  <Square className="size-3.5" aria-hidden="true" />
                                )}
                                <span>Parar</span>
                              </button>
                            )}

                            {canSwapModelInline ? (
                              <button
                                type="button"
                                className={styles.actionBtn}
                                disabled={busyRegenId === item.id}
                                onClick={() => openRetryPanel(item, "table")}
                                aria-label={`Trocar modelo e regerar ${item.nomeNegocio}`}
                                title="Trocar modelo e regerar"
                              >
                                {busyRegenId === item.id ? (
                                  <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />
                                ) : (
                                  <RotateCcw className="size-3.5" aria-hidden="true" />
                                )}
                                <span>Trocar modelo</span>
                              </button>
                            ) : (
                              <>
                                {!isActive && (
                                  <button
                                    type="button"
                                    className={styles.actionBtn}
                                    disabled={busyZipId === item.id}
                                    onClick={() => void handleDownloadZip(item)}
                                    aria-label={`Baixar ZIP de ${item.nomeNegocio}`}
                                    title="Baixar ZIP offline (index.html + fotos)"
                                  >
                                    {busyZipId === item.id ? (
                                      <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />
                                    ) : (
                                      <Download className="size-3.5" aria-hidden="true" />
                                    )}
                                    <span>ZIP</span>
                                  </button>
                                )}

                                {!isActive && (
                                  <button
                                    type="button"
                                    className={styles.actionBtn}
                                    disabled={!externalUrl}
                                    onClick={() => void handleCopyLink(item)}
                                    aria-label={`Copiar link de ${item.nomeNegocio}`}
                                    title="Copiar link da prévia"
                                  >
                                    <Copy className="size-3.5" aria-hidden="true" />
                                  </button>
                                )}

                                {!isActive && (
                                  <button
                                    type="button"
                                    className={styles.actionBtn}
                                    disabled={busyRegenId === item.id}
                                    onClick={() => void handleQuickRegenerate(item)}
                                    aria-label={`Regerar prévia de ${item.nomeNegocio}`}
                                    title="Regerar em Modo Teste"
                                  >
                                    {busyRegenId === item.id ? (
                                      <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />
                                    ) : (
                                      <RotateCcw className="size-3.5" aria-hidden="true" />
                                    )}
                                  </button>
                                )}

                                {!isActive && externalUrl && (
                                  <a
                                    href={externalUrl}
                                    target="_blank"
                                    rel="noopener noreferrer"
                                    className={styles.actionBtn}
                                    aria-label={`Abrir prévia externa de ${item.nomeNegocio}`}
                                    title="Abrir em nova aba"
                                  >
                                    <ExternalLink className="size-3.5" aria-hidden="true" />
                                  </a>
                                )}
                              </>
                            )}

                            <button
                              type="button"
                              className={`${styles.actionBtn} ${styles.actionBtnDanger}`}
                              disabled={busyDeleteId === item.id}
                              onClick={() => openDeletePanel(item, "table")}
                              aria-label={`Excluir prévia de ${item.nomeNegocio}`}
                              title="Excluir prévia"
                            >
                              {busyDeleteId === item.id ? (
                                <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />
                              ) : (
                                <Trash2 className="size-3.5" aria-hidden="true" />
                              )}
                            </button>
                          </div>
                        </td>
                      </tr>

                      {showTableRetryPanel && (
                        <tr className={styles.inlineActionRow}>
                          <td colSpan={6}>{renderRetryInlinePanel(item)}</td>
                        </tr>
                      )}

                      {showTableDeletePanel && (
                        <tr className={styles.inlineActionRow}>
                          <td colSpan={6}>{renderDeleteInlinePanel(item)}</td>
                        </tr>
                      )}
                    </Fragment>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      )}

      <PreviewInspectorDrawer
        leadId={inspectedLeadId}
        initialView={initialInspectView}
        activeEditModel={activeRepairModel || activeBuildModel || null}
        onClose={closeInspector}
        onMutated={() => void fetchPreviews()}
      />
    </div>
  );
}
