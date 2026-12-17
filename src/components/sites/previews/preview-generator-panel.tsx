"use client";

import { useCallback, useEffect, useMemo, useState, type FormEvent } from "react";
import Link from "next/link";
import { toast } from "sonner";
import {
  Activity,
  AlertTriangle,
  Building2,
  CheckCircle2,
  ChevronDown,
  Clock,
  Download,
  Eye,
  Loader2,
  MapPin,
  RotateCcw,
  Search,
  Send,
  ShieldCheck,
  Sparkles,
  Square,
  Trash2,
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
  PREVIEW_STAGE_ORDER,
  READY_PREVIEW_STATUSES,
  SitesApiError,
  extractErrorMessage,
  filterCompatibleAutonomousModels,
  formatDurationMs,
  formatRetryCountdownPt,
  isActivePreviewStatus,
  isCancelledPreviewStatus,
  jsonInit,
  normalizeSearchLead,
  normalizeStageMap,
  previewStatusLabel,
  sitesApiRequest,
  triggerZipDownload,
  type LeadSearchItem,
  type PreviewDetail,
  type PreviewStageStatus,
} from "./types";

type SourceMode = "existing_lead" | "maps_url";
type ThemePreference = "auto" | "light" | "dark";

export interface PreviewGeneratorPanelProps {
  initialLeadId?: number | null;
}

export function PreviewGeneratorPanel({
  initialLeadId = null,
}: PreviewGeneratorPanelProps): React.JSX.Element {
  const [sourceMode, setSourceMode] = useState<SourceMode>("existing_lead");

  // Modo 1: Lead existente
  const [leadQuery, setLeadQuery] = useState("");
  const [searchResults, setSearchResults] = useState<LeadSearchItem[]>([]);
  const [searchingLeads, setSearchingLeads] = useState(false);
  const [searchError, setSearchError] = useState("");
  const [selectedLead, setSelectedLead] = useState<LeadSearchItem | null>(null);

  // Modo 2: Link Google Maps
  const [mapsUrl, setMapsUrl] = useState("");
  const [businessName, setBusinessName] = useState("");
  const [niche, setNiche] = useState("");
  const [phone, setPhone] = useState("");

  // Switch de segurança: Modo teste LIGADO por padrão
  const [testMode, setTestMode] = useState(true);

  // Opções avançadas
  const [overrideModel, setOverrideModel] = useState("");
  const [themePreference, setThemePreference] = useState<ThemePreference>("auto");
  const [extraNote, setExtraNote] = useState("");

  // Envio & Monitor ao vivo
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState("");
  const [trackedLeadId, setTrackedLeadId] = useState<number | null>(null);
  const [livePreview, setLivePreview] = useState<PreviewDetail | null>(null);
  const [monitorError, setMonitorError] = useState("");
  const [inspectorOpen, setInspectorOpen] = useState(false);
  const [downloadingZip, setDownloadingZip] = useState(false);
  const [delivering, setDelivering] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [retrying, setRetrying] = useState(false);
  const [monitorRetryModel, setMonitorRetryModel] = useState("");
  const [deleteConfirmOpen, setDeleteConfirmOpen] = useState(false);
  const [protectedDeletePrompt, setProtectedDeletePrompt] = useState<string | null>(null);
  const [deleting, setDeleting] = useState(false);

  const { models: aiModels, loading: aiModelsLoading } = useAiModels();
  const compatibleModels = useMemo(() => filterCompatibleAutonomousModels(aiModels), [aiModels]);

  // Pré-seleciona ?leadId= se fornecido na URL
  useEffect(() => {
    if (!initialLeadId || !Number.isFinite(initialLeadId)) return;
    const controller = new AbortController();

    async function loadPreselected(): Promise<void> {
      setSourceMode("existing_lead");
      try {
        const res = await sitesApiRequest<{ ok: boolean; preview?: PreviewDetail }>(
          `/api/sites/previews/${initialLeadId}`,
          { signal: controller.signal },
        );
        if (controller.signal.aborted || !res.preview) return;
        const p = res.preview;
        setSelectedLead({
          id: p.id,
          nomeNegocio: p.nomeNegocio,
          ramoNegocio: p.ramoNegocio,
          telefone: p.telefone ?? p.whatsapp?.telefone ?? null,
          endereco: p.endereco ?? null,
          mapsUrl: p.mapsUrl ?? null,
          rating: null,
          reviews: null,
          previaStatus: p.previaStatus,
          hasWhatsApp: Boolean(p.whatsapp?.hasWhatsApp),
        });
        return;
      } catch {
        // Fallback: busca na listagem de leads se ainda não tiver prévia
      }

      try {
        const res = await sitesApiRequest<{ ok: boolean; leads?: Array<Record<string, unknown>> }>(
          `/api/sites/previews?mode=search-leads&q=${encodeURIComponent(String(initialLeadId))}`,
          { signal: controller.signal },
        );
        if (controller.signal.aborted) return;
        const normalized = (res.leads ?? []).map(normalizeSearchLead);
        const match = normalized.find((item) => item.id === initialLeadId);
        if (match) {
          setSelectedLead(match);
        }
      } catch {
        // Ignora erro silencioso de pré-seleção
      }
    }

    void loadPreselected();
    return () => controller.abort();
  }, [initialLeadId]);

  // Busca de leads com debounce (300ms)
  useEffect(() => {
    if (sourceMode !== "existing_lead") return;
    const controller = new AbortController();
    const timer = window.setTimeout(async () => {
      setSearchingLeads(true);
      setSearchError("");
      try {
        const q = leadQuery.trim();
        const res = await sitesApiRequest<{ ok: boolean; leads?: Array<Record<string, unknown>> }>(
          `/api/sites/previews?mode=search-leads&q=${encodeURIComponent(q)}`,
          { signal: controller.signal },
        );
        if (!controller.signal.aborted) {
          setSearchResults((res.leads ?? []).map(normalizeSearchLead));
        }
      } catch (err) {
        if (!controller.signal.aborted) {
          setSearchError(extractErrorMessage(err, "Não foi possível buscar leads."));
        }
      } finally {
        if (!controller.signal.aborted) {
          setSearchingLeads(false);
        }
      }
    }, 300);

    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [sourceMode, leadQuery]);

  const effectiveWhatsAppNumber = useMemo(() => {
    if (sourceMode === "existing_lead") {
      if (!selectedLead?.hasWhatsApp) return null;
      return selectedLead.telefone?.trim() || "WhatsApp vinculado ao lead";
    }
    const digits = phone.replace(/\D/g, "");
    return digits.length >= 10 ? phone.trim() : null;
  }, [sourceMode, selectedLead, phone]);

  const hasTargetWhatsApp = Boolean(effectiveWhatsAppNumber);
  const effectiveTestMode = hasTargetWhatsApp ? testMode : true;

  const fetchTrackedPreview = useCallback(async (id: number, signal?: AbortSignal) => {
    try {
      const res = await sitesApiRequest<{ ok: boolean; preview: PreviewDetail }>(
        `/api/sites/previews/${id}`,
        { signal },
      );
      if (!signal?.aborted) {
        setLivePreview(res.preview);
        setMonitorError("");
      }
    } catch (err) {
      if (!signal?.aborted) {
        setMonitorError(extractErrorMessage(err, "Erro ao consultar o progresso da geração."));
      }
    }
  }, []);

  // Polling ao vivo a cada 4s enquanto a geração disparada estiver em andamento e a aba estiver visível
  const liveIsActive = isActivePreviewStatus(livePreview?.previaStatus);

  useEffect(() => {
    if (trackedLeadId === null) return;
    const controller = new AbortController();
    void Promise.resolve().then(() => fetchTrackedPreview(trackedLeadId, controller.signal));
    return () => controller.abort();
  }, [trackedLeadId, fetchTrackedPreview]);

  useEffect(() => {
    if (trackedLeadId === null) return;
    if (livePreview && !liveIsActive) return;

    const poll = () => {
      if (typeof document !== "undefined" && document.visibilityState !== "visible") return;
      void fetchTrackedPreview(trackedLeadId);
    };

    const interval = window.setInterval(poll, 4000);
    const onVis = () => {
      if (document.visibilityState === "visible") void fetchTrackedPreview(trackedLeadId);
    };
    document.addEventListener("visibilitychange", onVis);

    return () => {
      window.clearInterval(interval);
      document.removeEventListener("visibilitychange", onVis);
    };
  }, [trackedLeadId, livePreview, liveIsActive, fetchTrackedPreview]);

  async function handleSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (submitting) return;
    setSubmitError("");

    if (sourceMode === "existing_lead" && !selectedLead) {
      setSubmitError("Selecione um lead existente antes de gerar a prévia.");
      return;
    }
    if (sourceMode === "maps_url" && !mapsUrl.trim()) {
      setSubmitError("Cole a URL pública do Google Maps da empresa.");
      return;
    }

    setSubmitting(true);
    try {
      const basePayload = {
        testMode: effectiveTestMode,
        ...(overrideModel.trim() ? { overrideModel: overrideModel.trim() } : {}),
        ...(themePreference !== "auto" ? { themePreference } : {}),
        ...(extraNote.trim() ? { extraNote: extraNote.trim() } : {}),
      };

      const body =
        sourceMode === "existing_lead" && selectedLead
          ? { mode: "existing_lead", leadId: selectedLead.id, ...basePayload }
          : {
              mode: "maps_url",
              mapsUrl: mapsUrl.trim(),
              ...(businessName.trim() ? { businessName: businessName.trim() } : {}),
              ...(niche.trim() ? { niche: niche.trim() } : {}),
              ...(phone.trim() ? { phone: phone.trim() } : {}),
              ...basePayload,
            };

      const res = await sitesApiRequest<{ ok: boolean; leadId: number; message?: string }>(
        "/api/sites/previews/generate",
        jsonInit(body, "POST"),
      );

      setLivePreview(null);
      setMonitorError("");
      setMonitorRetryModel(overrideModel.trim());
      setDeleteConfirmOpen(false);
      setProtectedDeletePrompt(null);
      setTrackedLeadId(res.leadId);
      toast.success(
        effectiveTestMode
          ? "Prévia em Modo Teste enfileirada. Acompanhe o progresso ao lado."
          : "Prévia enfileirada com entrega no WhatsApp ao aprovar.",
      );
    } catch (err) {
      const msg = extractErrorMessage(err, "Não foi possível iniciar a geração da prévia.");
      setSubmitError(msg);
      toast.error(msg);
    } finally {
      setSubmitting(false);
    }
  }

  async function handleMonitorDownloadZip(): Promise<void> {
    if (!trackedLeadId || downloadingZip) return;
    setDownloadingZip(true);
    try {
      const slug = (livePreview?.nomeNegocio || `previa-${trackedLeadId}`)
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-|-$/g, "");
      await triggerZipDownload(trackedLeadId, `${slug || `previa-${trackedLeadId}`}.zip`);
      toast.success("Download do ZIP offline iniciado.");
    } catch (err) {
      toast.error(extractErrorMessage(err, "Não foi possível baixar o ZIP."));
    } finally {
      setDownloadingZip(false);
    }
  }

  async function handleMonitorDeliver(): Promise<void> {
    if (!trackedLeadId || delivering) return;
    setDelivering(true);
    try {
      const res = await sitesApiRequest<{ ok: boolean; message?: string }>(
        `/api/sites/previews/${trackedLeadId}/deliver`,
        jsonInit({ mode: "auto" }, "POST"),
      );
      toast.success(res.message || "Prévia enviada no WhatsApp do lead.");
      await fetchTrackedPreview(trackedLeadId);
    } catch (err) {
      toast.error(extractErrorMessage(err, "Não foi possível enviar no WhatsApp."));
    } finally {
      setDelivering(false);
    }
  }

  async function handleMonitorStop(): Promise<void> {
    if (!trackedLeadId || stopping) return;
    setStopping(true);
    try {
      const res = await sitesApiRequest<{ ok: boolean; message?: string }>(
        `/api/sites/previews/${trackedLeadId}`,
        jsonInit({ action: "cancel" }, "POST"),
      );
      toast.success(res.message || "Geração cancelada.");
      await fetchTrackedPreview(trackedLeadId);
    } catch (err) {
      toast.error(extractErrorMessage(err, "Não foi possível parar a geração."));
    } finally {
      setStopping(false);
    }
  }

  async function handleMonitorRetryWithModel(): Promise<void> {
    if (!trackedLeadId || retrying) return;
    setRetrying(true);
    try {
      const chosenModel = monitorRetryModel.trim();
      const res = await sitesApiRequest<{ ok: boolean; message?: string }>(
        `/api/sites/previews/${trackedLeadId}`,
        jsonInit(
          {
            action: "retry",
            ...(chosenModel ? { overrideModel: chosenModel } : {}),
            testMode: livePreview?.testMode ?? effectiveTestMode,
          },
          "POST",
        ),
      );
      toast.success(
        res.message ||
          (chosenModel
            ? `Nova tentativa enfileirada com ${chosenModel}.`
            : "Nova tentativa enfileirada."),
      );
      setDeleteConfirmOpen(false);
      setProtectedDeletePrompt(null);
      await fetchTrackedPreview(trackedLeadId);
    } catch (err) {
      toast.error(extractErrorMessage(err, "Não foi possível tentar novamente."));
    } finally {
      setRetrying(false);
    }
  }

  async function handleMonitorDelete(confirmProtected = false): Promise<void> {
    if (!trackedLeadId || deleting) return;
    setDeleting(true);
    try {
      const query = confirmProtected ? "?confirmProtected=true" : "";
      const res = await sitesApiRequest<{ ok: boolean; deletedRow?: boolean; message?: string }>(
        `/api/sites/previews/${trackedLeadId}${query}`,
        jsonInit({ confirmProtected }, "DELETE"),
      );
      toast.success(
        res.message ||
          (res.deletedRow
            ? "Prévia de teste apagada com sucesso."
            : "Prévia removida mantendo o cliente intacto no CRM."),
      );
      setDeleteConfirmOpen(false);
      setProtectedDeletePrompt(null);
      setLivePreview(null);
      setTrackedLeadId(null);
      setMonitorError("");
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

  const stageMap = normalizeStageMap(livePreview?.stages);
  const liveStatus = livePreview?.previaStatus ?? null;
  const liveCancelled = isCancelledPreviewStatus(liveStatus);
  const liveRetryPending = liveStatus === "PREVIA_RETRY_PENDENTE";
  const liveFailed = Boolean(liveStatus && FAILED_PREVIEW_STATUSES.has(liveStatus) && !liveCancelled);
  const liveAwaiting = Boolean(liveStatus && AWAITING_DELIVERY_PREVIEW_STATUSES.has(liveStatus));
  const liveReady = Boolean(
    liveStatus && (READY_PREVIEW_STATUSES.has(liveStatus) || liveAwaiting),
  );
  const showMonitorRecovery = liveFailed || liveCancelled || liveRetryPending;
  const liveStatusClass = liveCancelled
    ? styles.statusCancelled
    : liveFailed
      ? styles.statusFailed
      : liveRetryPending || liveAwaiting
        ? styles.statusWait
        : liveReady
          ? livePreview?.testMode
            ? styles.statusTest
            : styles.statusReady
          : styles.statusRunning;

  const canSubmit =
    !submitting &&
    (sourceMode === "existing_lead" ? Boolean(selectedLead) : Boolean(mapsUrl.trim()));

  return (
    <div className={styles.page}>
      <div className={styles.pageHeader}>
        <div>
          <h1>Gerar e testar prévia</h1>
          <p>
            Escolha um lead existente ou cole o link do Google Maps para validar design, logo e paleta antes de enviar no WhatsApp.
          </p>
        </div>
      </div>

      <div className={styles.generatorLayout}>
        {/* Coluna Esquerda: Formulário */}
        <form onSubmit={(event) => void handleSubmit(event)} className={styles.generatorPane}>
          <div className={styles.paneHeading}>
            <h2>Origem do negócio</h2>
            <p>O motor coleta fotos reais do Google Maps, identifica a logo e aplica o craft floor Impeccable automaticamente.</p>
          </div>

          <div className={styles.segmentedTabs} role="group" aria-label="Origem dos dados do negócio">
            <button
              type="button"
              className={styles.segmentedTab}
              aria-pressed={sourceMode === "existing_lead"}
              onClick={() => {
                setSourceMode("existing_lead");
                setSubmitError("");
              }}
            >
              <Building2 className="size-4" aria-hidden="true" />
              <span>Lead existente</span>
            </button>
            <button
              type="button"
              className={styles.segmentedTab}
              aria-pressed={sourceMode === "maps_url"}
              onClick={() => {
                setSourceMode("maps_url");
                setSubmitError("");
              }}
            >
              <MapPin className="size-4" aria-hidden="true" />
              <span>Link do Google Maps</span>
            </button>
          </div>

          {sourceMode === "existing_lead" ? (
            <div className="space-y-4">
              <div className={styles.field}>
                <label htmlFor="generator-lead-search">Buscar lead na sua base</label>
                <div className="relative">
                  <Search className={styles.searchIcon} aria-hidden="true" />
                  <input
                    id="generator-lead-search"
                    type="search"
                    value={leadQuery}
                    onChange={(event) => setLeadQuery(event.target.value)}
                    placeholder="Digite nome da empresa, nicho ou telefone..."
                    className={styles.searchInput}
                  />
                </div>
              </div>

              {selectedLead && (
                <div className={styles.selectedLeadBox} aria-label="Lead selecionado">
                  <div className={styles.selectedLeadHead}>
                    <div className="min-w-0">
                      <strong className="block text-sm font-semibold text-[#edf2ee]">
                        {selectedLead.nomeNegocio}
                      </strong>
                      <span className="block text-xs text-[#a5b1a8]">
                        {selectedLead.ramoNegocio || "Sem nicho informado"}
                        {selectedLead.telefone ? ` · ${selectedLead.telefone}` : " · Sem WhatsApp"}
                      </span>
                      {selectedLead.endereco && (
                        <span className="mt-1 block text-xs text-[#9cb0a3]">{selectedLead.endereco}</span>
                      )}
                    </div>
                    <button
                      type="button"
                      className={styles.actionBtn}
                      onClick={() => setSelectedLead(null)}
                    >
                      Trocar
                    </button>
                  </div>
                </div>
              )}

              {searchError ? (
                <p role="alert" className="m-0 text-xs text-[#fda4af]">
                  {searchError}
                </p>
              ) : searchingLeads ? (
                <p role="status" className="m-0 text-xs text-[#a5b1a8]">
                  Buscando leads...
                </p>
              ) : searchResults.length === 0 ? (
                <p className="m-0 text-xs text-[#a5b1a8]">
                  Nenhum lead encontrado. Tente outro termo ou use a aba Link do Google Maps.
                </p>
              ) : (
                <ul className={styles.leadResults} aria-label="Resultados de leads">
                  {searchResults.map((lead) => {
                    const isSelected = selectedLead?.id === lead.id;
                    return (
                      <li key={lead.id}>
                        <button
                          type="button"
                          className={`${styles.leadResultBtn} ${isSelected ? styles.leadResultSelected : ""}`}
                          onClick={() => setSelectedLead(lead)}
                        >
                          <div className="min-w-0">
                            <span className="block truncate text-sm font-medium text-[#edf2ee]">
                              {lead.nomeNegocio}
                            </span>
                            <span className="block truncate text-xs text-[#a5b1a8]">
                              {lead.ramoNegocio || "Nicho não informado"}
                              {lead.telefone ? ` · ${lead.telefone}` : ""}
                            </span>
                          </div>
                          <span className={styles.originTag}>
                            {lead.hasWhatsApp ? "WhatsApp" : "Sem WhatsApp"}
                          </span>
                        </button>
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
          ) : (
            <div className="space-y-4">
              <div className={styles.field}>
                <label htmlFor="generator-maps-url">URL do Google Maps (obrigatório)</label>
                <input
                  id="generator-maps-url"
                  type="url"
                  value={mapsUrl}
                  onChange={(event) => setMapsUrl(event.target.value)}
                  placeholder="https://maps.app.goo.gl/... ou https://www.google.com/maps/place/..."
                  required={sourceMode === "maps_url"}
                  className="px-3"
                />
                <p className={styles.fieldHint}>
                  Aceita links públicos do Google Maps. O lead avulso não entra em campanhas de disparo.
                </p>
              </div>

              <div className={styles.fieldGrid2}>
                <div className={styles.field}>
                  <label htmlFor="generator-business-name">Nome da empresa (opcional)</label>
                  <input
                    id="generator-business-name"
                    type="text"
                    value={businessName}
                    onChange={(event) => setBusinessName(event.target.value)}
                    placeholder="Ex.: Clínica Odonto Prime"
                    className="px-3"
                  />
                </div>
                <div className={styles.field}>
                  <label htmlFor="generator-niche">Nicho / especialidade (opcional)</label>
                  <input
                    id="generator-niche"
                    type="text"
                    value={niche}
                    onChange={(event) => setNiche(event.target.value)}
                    placeholder="Ex.: Odontologia estética"
                    className="px-3"
                  />
                </div>
              </div>

              <div className={styles.field}>
                <label htmlFor="generator-phone">WhatsApp para entrega futura (opcional)</label>
                <input
                  id="generator-phone"
                  type="tel"
                  value={phone}
                  onChange={(event) => setPhone(event.target.value)}
                  placeholder="Ex.: 5511999998888"
                  className="px-3"
                />
              </div>
            </div>
          )}

          {/* Switch de segurança: Modo teste LIGADO por padrão */}
          <div className={styles.safetyBox}>
            <label htmlFor="generator-test-mode" className={styles.safetyToggleRow}>
              <div className="min-w-0 flex-1 space-y-1">
                <span className="flex items-center gap-2 text-sm font-semibold text-[#edf2ee]">
                  <ShieldCheck className="size-4 text-[#6ee7b7]" aria-hidden="true" />
                  <span>Modo teste (não enviar no WhatsApp)</span>
                </span>
                <span className="block text-xs text-[#a5b1a8]">
                  Quando ligado, o site é gerado, auditado e salvo no painel sem mandar nenhuma mensagem para o cliente.
                </span>
              </div>
              <input
                id="generator-test-mode"
                type="checkbox"
                role="switch"
                checked={effectiveTestMode}
                disabled={!hasTargetWhatsApp}
                onChange={(event) => setTestMode(event.target.checked)}
                className={styles.toggleSwitch}
              />
            </label>

            {!hasTargetWhatsApp ? (
              <p className="m-0 text-xs text-[#a5b1a8]">
                Travado em Modo Teste porque não há número de WhatsApp válido informado para este lead.
              </p>
            ) : !effectiveTestMode ? (
              <div role="alert" className={styles.safetyWarning}>
                <AlertTriangle className="mt-0.5 size-4 shrink-0 text-[#fcd34d]" aria-hidden="true" />
                <span>
                  Atenção: assim que o QA aprovar a prévia, a mensagem será disparada automaticamente no WhatsApp{" "}
                  <strong>{effectiveWhatsAppNumber}</strong>.
                </span>
              </div>
            ) : null}
          </div>

          {/* Opções avançadas recolhidas */}
          <details className={styles.advancedDetails}>
            <summary>
              <span>Opções avançadas</span>
              <ChevronDown className="size-4 text-[#a5b1a8]" aria-hidden="true" />
            </summary>

            <div className={styles.advancedBody}>
              <div className={styles.field}>
                <label htmlFor="generator-override-model">Override pontual de modelo (OpenCode)</label>
                <select
                  id="generator-override-model"
                  value={overrideModel}
                  onChange={(event) => setOverrideModel(event.target.value)}
                  className="px-3"
                >
                  <option value="">Usar modelo padrão de Sites IA</option>
                  {overrideModel && !compatibleModels.some((m) => m.id === overrideModel) && (
                    <option value={overrideModel}>{overrideModel}</option>
                  )}
                  <ModelOptions models={compatibleModels} markNoVision />
                </select>
                {aiModelsLoading && (
                  <p className={styles.fieldHint}>Carregando modelos disponíveis na conta...</p>
                )}
              </div>

              <div className={styles.field}>
                <label htmlFor="generator-theme-pref">Preferência de tema visual</label>
                <select
                  id="generator-theme-pref"
                  value={themePreference}
                  onChange={(event) => setThemePreference(event.target.value as ThemePreference)}
                  className="px-3"
                >
                  <option value="auto">Automático pela marca</option>
                  <option value="light">Claro</option>
                  <option value="dark">Escuro</option>
                </select>
              </div>

              <div className={styles.field}>
                <label htmlFor="generator-extra-note">Instrução extra curta (opcional)</label>
                <textarea
                  id="generator-extra-note"
                  rows={3}
                  maxLength={400}
                  value={extraNote}
                  onChange={(event) => setExtraNote(event.target.value)}
                  placeholder="Ex.: Destacar atendimento 24h e estacionamento próprio no topo."
                  className="p-3"
                />
              </div>
            </div>
          </details>

          {submitError && (
            <div role="alert" className={styles.errorBanner}>
              <div className={styles.errorBannerCopy}>
                <AlertTriangle className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
                <span>{submitError}</span>
              </div>
            </div>
          )}

          <div className="flex flex-wrap items-center justify-between gap-3 pt-2">
            <span className="text-xs text-[#a5b1a8]">
              Tempo médio de geração completa: 2 a 5 minutos.
            </span>
            <Button type="submit" disabled={!canSubmit}>
              {submitting ? (
                <Loader2 className="size-4 animate-spin" aria-hidden="true" />
              ) : (
                <Sparkles className="size-4" aria-hidden="true" />
              )}
              <span>
                {submitting
                  ? "Enfileirando..."
                  : effectiveTestMode
                    ? "Gerar prévia de teste"
                    : "Gerar prévia e enviar"}
              </span>
            </Button>
          </div>
        </form>

        {/* Coluna Direita: Monitor ao vivo */}
        <section
          className={`${styles.generatorPane} ${styles.monitorSticky}`}
          aria-live="polite"
          aria-label="Monitor ao vivo da geração"
        >
          <div className={styles.paneHeading}>
            <h2>Monitor ao vivo</h2>
            <p>
              {trackedLeadId === null
                ? "Dispare uma geração ao lado para acompanhar cada etapa em tempo real."
                : `Acompanhando ${livePreview?.nomeNegocio || `lead #${trackedLeadId}`}.`}
            </p>
          </div>

          {trackedLeadId === null ? (
            <div className={styles.emptyBox}>
              <Activity aria-hidden="true" />
              <h2>Aguardando geração</h2>
              <p>
                As 6 etapas do motor (Fotos Maps, Logo &amp; Paleta, OpenCode, Vercel, QA e WhatsApp) aparecem aqui assim que você clicar em gerar.
              </p>
            </div>
          ) : (
            <>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2">
                  <span className={`${styles.statusPill} ${liveStatusClass}`}>
                    {previewStatusLabel(livePreview?.previaStatus || "PREVIA_SOLICITADA", livePreview?.testMode)}
                  </span>
                  {liveRetryPending && (
                    <span className={styles.retryCountdown}>
                      <Clock className="size-3.5 shrink-0" aria-hidden="true" />
                      <span>{formatRetryCountdownPt(livePreview?.previewRetryAfter)}</span>
                    </span>
                  )}
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  {typeof livePreview?.qa?.score === "number" && (
                    <span className={`${styles.qaScore} ${livePreview.qa.score >= 80 ? styles.qaHigh : styles.qaMid}`}>
                      QA {livePreview.qa.score}
                      <span className={styles.qaDenom}>/100</span>
                    </span>
                  )}
                  {(liveIsActive || !livePreview) && (
                    <button
                      type="button"
                      className={`${styles.actionBtn} ${styles.actionBtnWarn}`}
                      disabled={stopping}
                      onClick={() => void handleMonitorStop()}
                    >
                      {stopping ? (
                        <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />
                      ) : (
                        <Square className="size-3.5" aria-hidden="true" />
                      )}
                      <span>{stopping ? "Parando..." : "Parar geração"}</span>
                    </button>
                  )}
                </div>
              </div>

              {monitorError && (
                <div role="alert" className={styles.errorBanner}>
                  <div className={styles.errorBannerCopy}>
                    <AlertTriangle className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
                    <span>{monitorError}</span>
                  </div>
                </div>
              )}

              <ol className={styles.monitorStageList}>
                {PREVIEW_STAGE_ORDER.map((stage) => {
                  const entry = stageMap[stage.key];
                  const st: PreviewStageStatus =
                    entry?.status ??
                    (stage.key === "whatsapp_delivery" && livePreview?.testMode && liveReady
                      ? "skipped"
                      : "pending");
                  return (
                    <li
                      key={stage.key}
                      className={`${styles.monitorStageItem} ${
                        st === "done"
                          ? styles.stageDone
                          : st === "running"
                            ? styles.stageRunning
                            : st === "error"
                              ? styles.stageError
                              : ""
                      }`}
                    >
                      <span className="inline-flex items-center gap-2 font-medium text-[#edf2ee]">
                        {st === "done" ? (
                          <CheckCircle2 className="size-4 text-[#6ee7b7]" aria-hidden="true" />
                        ) : st === "running" ? (
                          <Loader2 className="size-4 animate-spin text-[#7dd3fc]" aria-hidden="true" />
                        ) : st === "error" ? (
                          <XCircle className="size-4 text-[#fda4af]" aria-hidden="true" />
                        ) : (
                          <Clock className="size-4 text-[#a5b1a8]" aria-hidden="true" />
                        )}
                        <span>{stage.label}</span>
                      </span>
                      <span className="text-xs text-[#a5b1a8]">
                        {entry?.detail ||
                          (entry?.durationMs ? formatDurationMs(entry.durationMs) : null) ||
                          (st === "done"
                            ? "Concluído"
                            : st === "running"
                              ? "Em andamento"
                              : st === "skipped"
                                ? "Ignorado (Modo teste)"
                                : st === "error"
                                  ? "Falhou"
                                  : "Aguardando")}
                      </span>
                    </li>
                  );
                })}
              </ol>

              {showMonitorRecovery && (
                <div
                  role={liveFailed ? "alert" : "region"}
                  aria-label="Ações de recuperação da prévia"
                  className={`${styles.inlinePanel} ${
                    liveFailed
                      ? styles.inlinePanelDanger
                      : liveRetryPending
                        ? styles.inlinePanelWarn
                        : ""
                  }`}
                >
                  <div className="flex items-start gap-2.5 text-xs leading-relaxed">
                    {liveFailed ? (
                      <XCircle className="mt-0.5 size-4 shrink-0 text-[#fda4af]" aria-hidden="true" />
                    ) : (
                      <AlertTriangle className="mt-0.5 size-4 shrink-0 text-[#fcd34d]" aria-hidden="true" />
                    )}
                    <div className="min-w-0 flex-1 space-y-1">
                      <strong className="block text-[#edf2ee]">
                        {liveCancelled
                          ? "Geração cancelada pelo operador"
                          : liveRetryPending
                            ? "Aguardando nova tentativa automática"
                            : "A geração falhou"}
                      </strong>
                      <span className="block text-[#f3e4bd]">
                        {livePreview?.error ||
                          (liveCancelled
                            ? "Troque o modelo abaixo se quiser tentar novamente agora."
                            : "A geração não passou na validação. Troque o modelo abaixo ou exclua a prévia.")}
                      </span>
                    </div>
                  </div>

                  <div className={styles.field}>
                    <label htmlFor="monitor-retry-model">Trocar modelo</label>
                    <select
                      id="monitor-retry-model"
                      value={monitorRetryModel}
                      onChange={(event) => setMonitorRetryModel(event.target.value)}
                      disabled={retrying}
                      className="px-3"
                    >
                      <option value="">Manter padrão global</option>
                      {monitorRetryModel && !compatibleModels.some((m) => m.id === monitorRetryModel) && (
                        <option value={monitorRetryModel}>{monitorRetryModel}</option>
                      )}
                      <ModelOptions models={compatibleModels} markNoVision />
                    </select>
                  </div>

                  <div className="flex flex-wrap items-center gap-2">
                    <Button
                      type="button"
                      disabled={retrying}
                      onClick={() => void handleMonitorRetryWithModel()}
                    >
                      {retrying ? (
                        <Loader2 className="size-4 animate-spin" aria-hidden="true" />
                      ) : (
                        <RotateCcw className="size-4" aria-hidden="true" />
                      )}
                      <span>
                        {retrying ? "Enfileirando..." : "Tentar novamente com este modelo"}
                      </span>
                    </Button>

                    <button
                      type="button"
                      className={`${styles.actionBtn} ${styles.actionBtnDanger}`}
                      disabled={deleting}
                      onClick={() => {
                        setProtectedDeletePrompt(null);
                        setDeleteConfirmOpen((prev) => !prev);
                      }}
                    >
                      <Trash2 className="size-3.5" aria-hidden="true" />
                      <span>Excluir prévia</span>
                    </button>

                    <Link href="/sites/settings#motor" className={styles.actionBtn}>
                      Padrão global
                    </Link>
                  </div>

                  {deleteConfirmOpen && (
                    <div
                      className={`${styles.inlinePanel} ${
                        protectedDeletePrompt ? styles.inlinePanelWarn : styles.inlinePanelDanger
                      }`}
                      role="region"
                      aria-label="Confirmar exclusão no monitor"
                    >
                      <p className="m-0 text-xs leading-relaxed text-[#f3e4bd]">
                        {protectedDeletePrompt
                          ? protectedDeletePrompt
                          : livePreview?.isSyntheticLocal
                            ? "Apaga a prévia de teste, ZIP e URL da Vercel."
                            : "Remove a prévia, ZIP e URL da Vercel mantendo o cliente intacto no CRM."}
                      </p>
                      <div className="flex flex-wrap items-center gap-2">
                        <button
                          type="button"
                          className={`${styles.actionBtn} ${styles.actionBtnDanger}`}
                          disabled={deleting}
                          onClick={() => void handleMonitorDelete(Boolean(protectedDeletePrompt))}
                        >
                          {deleting ? (
                            <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />
                          ) : (
                            <Trash2 className="size-3.5" aria-hidden="true" />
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
              )}

              {liveReady && (
                <div className="flex flex-wrap gap-2 pt-2">
                  <Button type="button" onClick={() => setInspectorOpen(true)}>
                    <Eye className="size-4" aria-hidden="true" />
                    <span>Visualizar</span>
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    disabled={downloadingZip}
                    onClick={() => void handleMonitorDownloadZip()}
                  >
                    <Download className="size-4" aria-hidden="true" />
                    <span>{downloadingZip ? "Preparando ZIP..." : "Baixar ZIP"}</span>
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    disabled={!livePreview?.whatsapp?.hasWhatsApp || delivering}
                    onClick={() => void handleMonitorDeliver()}
                  >
                    <Send className="size-4" aria-hidden="true" />
                    <span>{delivering ? "Enviando..." : "Enviar no WhatsApp"}</span>
                  </Button>
                </div>
              )}
            </>
          )}
        </section>
      </div>

      <PreviewInspectorDrawer
        leadId={inspectorOpen ? trackedLeadId : null}
        onClose={() => setInspectorOpen(false)}
        onMutated={() => {
          if (trackedLeadId !== null) void fetchTrackedPreview(trackedLeadId);
        }}
      />
    </div>
  );
}
