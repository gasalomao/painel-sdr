"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import {
  Activity,
  AlertTriangle,
  ArrowRight,
  Check,
  CheckCircle2,
  Clock,
  Copy,
  Download,
  ExternalLink,
  Eye,
  LayoutTemplate,
  Loader2,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  ServerOff,
  SlidersHorizontal,
  Sparkles,
  XCircle,
} from "lucide-react";
import styles from "@/app/sites/sites.module.css";
import { Button } from "@/components/ui/button";
import { PreviewInspectorDrawer } from "./preview-inspector-drawer";
import {
  AWAITING_DELIVERY_PREVIEW_STATUSES,
  FAILED_PREVIEW_STATUSES,
  PREVIEW_STAGE_ORDER,
  READY_PREVIEW_STATUSES,
  extractErrorMessage,
  formatElapsedSince,
  formatRelativePt,
  isActivePreviewStatus,
  jsonInit,
  normalizeCounts,
  normalizeStageMap,
  previewStatusLabel,
  safeHttpUrl,
  sitesApiRequest,
  triggerZipDownload,
  type PreviewListItem,
  type PreviewStageKey,
  type PreviewStageStatus,
  type PreviewsListResponse,
  type SetupReadiness,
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
  const [setupReady, setSetupReady] = useState<SetupReadiness | null>(null);
  const [error, setError] = useState("");
  const [refreshing, setRefreshing] = useState(false);

  const [searchInput, setSearchInput] = useState("");
  const [debouncedQuery, setDebouncedQuery] = useState("");
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("all");
  const [originFilter, setOriginFilter] = useState<OriginFilter>("all");

  const [manualInspect, setManualInspect] = useState<{ set: boolean; id: number | null }>({
    set: false,
    id: null,
  });
  const inspectedLeadId = manualInspect.set ? manualInspect.id : initialInspectLeadId;
  const [busyZipId, setBusyZipId] = useState<number | null>(null);
  const [busyRegenId, setBusyRegenId] = useState<number | null>(null);
  const [nowTick, setNowTick] = useState<number>(() => Date.now());
  const inFlightRef = useRef(false);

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
        setActiveBuildModel(
          data.activeModels?.build || data.activeModels?.buildModelRef || "",
        );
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
  const hasFiltersActive = Boolean(debouncedQuery || statusFilter !== "all" || originFilter !== "all");
  const healthBadge = workerLabel(workerHealth);

  function openInspector(id: number): void {
    setManualInspect({ set: true, id });
    const params = new URLSearchParams(window.location.search);
    params.set("inspect", String(id));
    params.delete("tab");
    router.replace(`/sites?${params.toString()}`, { scroll: false });
  }

  function closeInspector(): void {
    setManualInspect({ set: true, id: null });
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
    { id: "failed", label: "Com falha", count: counts.failed },
    { id: "test", label: "Modo teste", count: counts.test },
  ];

  return (
    <div className={styles.page} data-now={nowTick}>
      <div className={styles.pageHeader}>
        <div>
          <h1>Central de Prévias</h1>
          <p>
            Acompanhe gerações automáticas do WhatsApp e testes manuais, inspecione marca e QA, e baixe o ZIP offline pronto para edição.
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

          <span className={styles.modelMeta}>
            <span>Modelo ativo:</span>
            <code>{activeBuildModel || "Automático"}</code>
          </span>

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
            onClick={() => void fetchPreviews()}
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
                    </div>
                    <div className={styles.activeRunMeta}>
                      <span>Tentativa {Math.max(1, item.attempts)}/3</span>
                      <span className="inline-flex items-center gap-1">
                        <Clock className="size-3.5" aria-hidden="true" />
                        <span>{formatElapsedSince(item.updatedAt || item.createdAt)}</span>
                      </span>
                      <button
                        type="button"
                        className={styles.actionBtn}
                        onClick={() => openInspector(item.id)}
                      >
                        <Eye className="size-3.5" aria-hidden="true" />
                        <span>Inspecionar</span>
                      </button>
                    </div>
                  </div>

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
                  <th scope="col">QA</th>
                  <th scope="col">Atualizado</th>
                  <th scope="col" className="text-right">Ações</th>
                </tr>
              </thead>
              <tbody>
                {filteredItems.map((item) => {
                  const swatches = (item.brand?.swatches ?? []).slice(0, 4);
                  const externalUrl = safeHttpUrl(item.targetUrl) || safeHttpUrl(item.linkPrevia);
                  const isActive = isActivePreviewStatus(item.previaStatus);
                  const isFailed = item.previaStatus === "PREVIA_FALHOU";
                  const statusClass = isFailed
                    ? styles.statusFailed
                    : isActive
                      ? styles.statusRunning
                      : item.previaStatus === "AGUARDANDO_CONFIRMACAO" ||
                          item.previaStatus === "AGUARDANDO_ENTREGA"
                        ? styles.statusWait
                        : item.testMode
                          ? styles.statusTest
                          : styles.statusReady;

                  return (
                    <tr key={item.id}>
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
                          </div>
                        </div>
                      </td>

                      <td>
                        <div className="flex flex-col items-start gap-1">
                          <span className={`${styles.statusPill} ${statusClass}`} title={item.error || undefined}>
                            {previewStatusLabel(item.previaStatus, item.testMode)}
                          </span>
                          {item.error && (
                            <span className="max-w-[210px] truncate text-xs text-[#fda4af]" title={item.error}>
                              {item.error}
                            </span>
                          )}
                        </div>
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

                          <button
                            type="button"
                            className={styles.actionBtn}
                            disabled={busyZipId === item.id || isActive}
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

                          <button
                            type="button"
                            className={styles.actionBtn}
                            disabled={busyRegenId === item.id || isActive}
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

                          {externalUrl && (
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
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      )}

      <PreviewInspectorDrawer
        leadId={inspectedLeadId}
        onClose={closeInspector}
        onMutated={() => void fetchPreviews()}
      />
    </div>
  );
}
