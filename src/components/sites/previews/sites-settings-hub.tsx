"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { toast } from "sonner";
import {
  AlertTriangle,
  Bot,
  CheckCircle2,
  Cpu,
  FlaskConical,
  Globe,
  Loader2,
  RefreshCw,
  Save,
  Sparkles,
  XCircle,
} from "lucide-react";
import styles from "@/app/sites/sites.module.css";
import { Button } from "@/components/ui/button";
import { useAiModels } from "@/hooks/use-ai-models";
import { ModelOptions } from "@/components/ai-module-shared";
import { PreviewDomainsPanel } from "./preview-domains-panel";
import { DesignGuidelinesPanel } from "./design-guidelines-panel";
import {
  extractErrorMessage,
  filterCompatibleAutonomousModels,
  formatDurationMs,
  formatLiveModelSignalPt,
  isKnownBrokenAutonomousModel,
  jsonInit,
  sitesApiRequest,
  type ModelTestResult,
  type SitesSettingsData,
} from "./types";

type SectionId = "motor" | "dominios" | "automacao" | "diretrizes";
type ModelRoleKey = "autonomous_build_model" | "autonomous_repair_model" | "autonomous_qa_model";

const MODEL_ROLES: ReadonlyArray<{
  key: ModelRoleKey;
  role: "build" | "repair" | "qa";
  label: string;
  emptyLabel: string;
  hint: string;
}> = [
  {
    key: "autonomous_build_model",
    role: "build",
    label: "Geração / Build (OpenCode)",
    emptyLabel: "Automático (melhor modelo configurado)",
    hint: "Modelo principal responsável por gerar HTML, CSS e layout usando a skill Impeccable.",
  },
  {
    key: "autonomous_repair_model",
    role: "repair",
    label: "Reparo automático (QA Fail)",
    emptyLabel: "Mesmo modelo de Geração / Build",
    hint: "Acionado quando a auditoria encontra imagem quebrada, overflow ou erro de CSS.",
  },
  {
    key: "autonomous_qa_model",
    role: "qa",
    label: "Auditoria Visual QA / Logo",
    emptyLabel: "Mesmo modelo de Geração / Build",
    hint: "Precisa suportar visão multimodal para inspecionar capturas Desktop/Mobile e detectar a logo.",
  },
];

const TTL_OPTIONS: ReadonlyArray<{ value: number; label: string }> = [
  { value: 24, label: "24 horas" },
  { value: 72, label: "72 horas (padrão)" },
  { value: 168, label: "7 dias" },
  { value: 0, label: "Sem expiração automática" },
];

export function SitesSettingsHub(): React.JSX.Element {
  const [data, setData] = useState<SitesSettingsData | null>(null);
  const [error, setError] = useState("");
  const [activeSection, setActiveSection] = useState<SectionId>("motor");

  // Estado editável para Motor (modelos) + Kit Anti-Cópia (TTL, marca d'água, base URL)
  const [modelsDraft, setModelsDraft] = useState<SitesSettingsData["models"] | null>(null);
  const [kitDraft, setKitDraft] = useState<SitesSettingsData["previewKit"] | null>(null);
  const [saving, setSaving] = useState(false);

  // Testes inline por modelo
  const [testingKey, setTestingKey] = useState<ModelRoleKey | null>(null);
  const [testResults, setTestResults] = useState<Partial<Record<ModelRoleKey, ModelTestResult>>>({});

  // Toggles rápidos na seção Automação
  const [busyToggleKey, setBusyToggleKey] = useState<string | null>(null);

  const {
    models: aiModels,
    loading: aiModelsLoading,
    refresh: refreshAiModels,
  } = useAiModels();
  const compatibleModels = useMemo(() => filterCompatibleAutonomousModels(aiModels), [aiModels]);
  const compatibleQaModels = useMemo(
    () => filterCompatibleAutonomousModels(aiModels, { requireVision: true }),
    [aiModels],
  );
  const hasVisionMetadata = useMemo(
    () =>
      aiModels.some(
        (m) => typeof (m as { supportsVision?: unknown }).supportsVision === "boolean",
      ),
    [aiModels],
  );

  const loadSettings = useCallback(async (signal?: AbortSignal) => {
    try {
      const res = await sitesApiRequest<SitesSettingsData>("/api/sites/settings", { signal });
      if (signal?.aborted) return;
      setData(res);
      setModelsDraft(res.models);
      setKitDraft(res.previewKit);
      setError("");
    } catch (err) {
      if (!signal?.aborted) {
        setError(extractErrorMessage(err, "Não foi possível carregar as configurações de Sites IA."));
      }
    }
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    void loadSettings(controller.signal);
    return () => controller.abort();
  }, [loadSettings]);

  // Sincroniza âncora inicial (ex.: /sites/settings#diretrizes)
  useEffect(() => {
    if (typeof window === "undefined") return;
    const syncHash = () => {
      const hash = window.location.hash.replace(/^#/, "") as SectionId;
      if (hash === "motor" || hash === "dominios" || hash === "automacao" || hash === "diretrizes") {
        setActiveSection(hash);
      }
    };
    syncHash();
    window.addEventListener("hashchange", syncHash);
    return () => window.removeEventListener("hashchange", syncHash);
  }, []);

  const isDirty = useMemo(() => {
    if (!data || !modelsDraft || !kitDraft) return false;
    const modelsChanged =
      modelsDraft.autonomous_build_model !== data.models.autonomous_build_model ||
      modelsDraft.autonomous_repair_model !== data.models.autonomous_repair_model ||
      modelsDraft.autonomous_qa_model !== data.models.autonomous_qa_model;
    const kitChanged =
      kitDraft.ttlHours !== data.previewKit.ttlHours ||
      kitDraft.watermarkEnabled !== data.previewKit.watermarkEnabled ||
      kitDraft.customBaseUrl.trim() !== (data.previewKit.customBaseUrl || "").trim();
    return modelsChanged || kitChanged;
  }, [data, modelsDraft, kitDraft]);

  async function handleSaveSettings(): Promise<void> {
    if (!data || !modelsDraft || !kitDraft || saving) return;
    setSaving(true);
    try {
      await sitesApiRequest<{ ok: boolean }>(
        "/api/sites/settings",
        jsonInit(
          {
            models: modelsDraft,
            previewKit: {
              ttlHours: kitDraft.ttlHours,
              watermarkEnabled: kitDraft.watermarkEnabled,
              customBaseUrl: kitDraft.customBaseUrl.trim(),
            },
          },
          "PATCH",
        ),
      );
      toast.success("Configurações de Sites IA salvas.");
      await loadSettings();
    } catch (err) {
      toast.error(extractErrorMessage(err, "Não foi possível salvar as configurações."));
    } finally {
      setSaving(false);
    }
  }

  function resolveEffectiveModelForTest(roleKey: ModelRoleKey): string {
    if (!modelsDraft || !data) return "";
    const selected = modelsDraft[roleKey]?.trim();
    if (selected) return selected;
    if (roleKey === "autonomous_build_model") {
      return data.resolvedModels.build || data.resolvedModels.buildModelRef || "";
    }
    if (roleKey === "autonomous_repair_model") {
      return (
        modelsDraft.autonomous_build_model?.trim() ||
        data.resolvedModels.repair ||
        data.resolvedModels.repairModelRef ||
        data.resolvedModels.build ||
        data.resolvedModels.buildModelRef ||
        ""
      );
    }
    return (
      modelsDraft.autonomous_build_model?.trim() ||
      data.resolvedModels.qa ||
      data.resolvedModels.qaModelRef ||
      data.resolvedModels.build ||
      data.resolvedModels.buildModelRef ||
      ""
    );
  }

  async function handleTestModel(roleKey: ModelRoleKey, role: "build" | "repair" | "qa"): Promise<void> {
    if (testingKey) return;
    const modelRef = resolveEffectiveModelForTest(roleKey);
    if (!modelRef) {
      setTestResults((prev) => ({
        ...prev,
        [roleKey]: {
          ok: false,
          error: "Nenhum modelo selecionado ou resolvido.",
          hint: "Conecte um provedor em Configurações ou escolha um modelo na lista.",
        },
      }));
      return;
    }

    setTestingKey(roleKey);
    try {
      const response = await fetch("/api/sites/test-model", {
        ...jsonInit({ modelRef, role }, "POST"),
        cache: "no-store",
      });
      const result = (await response.json().catch(() => null)) as ModelTestResult | null;
      if (result && typeof result === "object") {
        setTestResults((prev) => ({ ...prev, [roleKey]: result }));
        if (result.ok) {
          toast.success(`Modelo ${modelRef} validado com sucesso.`);
        } else {
          toast.error(result.error || "Falha no teste do modelo.");
        }
      } else {
        setTestResults((prev) => ({
          ...prev,
          [roleKey]: { ok: false, error: `Resposta inválida (${response.status}).` },
        }));
      }
    } catch (err) {
      setTestResults((prev) => ({
        ...prev,
        [roleKey]: { ok: false, error: extractErrorMessage(err, "Erro de rede ao testar modelo.") },
      }));
    } finally {
      setTestingKey(null);
    }
  }

  async function handleAgentToggle(
    agentId: number | string,
    patch: { sitePreviewAutoDetect?: boolean; sitePreviewConfirmBeforeLink?: boolean },
  ): Promise<void> {
    const key = `agent:${agentId}:${Object.keys(patch).join(",")}`;
    if (busyToggleKey) return;
    setBusyToggleKey(key);
    try {
      await sitesApiRequest<{ ok: boolean }>(
        "/api/sites/settings",
        jsonInit({ agentToggle: { agentId, ...patch } }, "PATCH"),
      );
      setData((prev) =>
        prev
          ? {
              ...prev,
              agents: prev.agents.map((ag) => (ag.id === agentId ? { ...ag, ...patch } : ag)),
            }
          : prev,
      );
      toast.success("Preferência do agente atualizada.");
    } catch (err) {
      toast.error(extractErrorMessage(err, "Não foi possível atualizar o agente."));
    } finally {
      setBusyToggleKey(null);
    }
  }

  async function handleAutomationToggle(
    automationId: number | string,
    previewEnabled: boolean,
  ): Promise<void> {
    const key = `auto:${automationId}`;
    if (busyToggleKey) return;
    setBusyToggleKey(key);
    try {
      await sitesApiRequest<{ ok: boolean }>(
        "/api/sites/settings",
        jsonInit({ automationToggle: { automationId, previewEnabled } }, "PATCH"),
      );
      setData((prev) =>
        prev
          ? {
              ...prev,
              automations: prev.automations.map((auto) =>
                auto.id === automationId ? { ...auto, previewEnabled } : auto,
              ),
            }
          : prev,
      );
      toast.success(
        previewEnabled
          ? "Automação atualizada: Disparo + Prévia automática."
          : "Automação atualizada: Apenas disparo.",
      );
    } catch (err) {
      toast.error(extractErrorMessage(err, "Não foi possível atualizar a automação."));
    } finally {
      setBusyToggleKey(null);
    }
  }

  const navItems: ReadonlyArray<{ id: SectionId; label: string; icon: React.ElementType }> = [
    { id: "motor", label: "Motor & Modelos de IA", icon: Cpu },
    { id: "dominios", label: "Domínio & Anti-Cópia", icon: Globe },
    { id: "automacao", label: "Automação & Agentes", icon: Bot },
    { id: "diretrizes", label: "Diretrizes de Design", icon: Sparkles },
  ];

  const workerState = data?.workerHealth?.state ?? "offline";
  const resolvedBuild =
    data?.resolvedModels.build || data?.resolvedModels.buildModelRef || "Não configurado";

  return (
    <div className={styles.settingsLayout}>
      <aside className={styles.settingsAside} aria-label="Seções de configuração">
        <nav className={styles.settingsNav}>
          {navItems.map((item) => {
            const Icon = item.icon;
            return (
              <a
                key={item.id}
                href={`#${item.id}`}
                className={styles.settingsNavLink}
                aria-current={activeSection === item.id ? "location" : undefined}
                onClick={() => setActiveSection(item.id)}
              >
                <Icon aria-hidden="true" />
                <span>{item.label}</span>
              </a>
            );
          })}
        </nav>
      </aside>

      <div className={styles.settingsContent}>
        <div className={styles.pageHeader}>
          <div>
            <h1>Configurações de Sites IA</h1>
            <p>
              Centralize saúde da VPS, modelos do motor OpenCode, domínio próprio anti-cópia, políticas de automação e diretrizes de design.
            </p>
          </div>
          <button
            type="button"
            className={styles.actionBtn}
            onClick={() => {
              void loadSettings();
              void refreshAiModels?.();
            }}
          >
            <RefreshCw className="size-3.5" aria-hidden="true" />
            <span>Atualizar diagnóstico</span>
          </button>
        </div>

        {error && (
          <div role="alert" className={styles.errorBanner}>
            <div className={styles.errorBannerCopy}>
              <AlertTriangle className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
              <span>{error}</span>
            </div>
            <Button type="button" variant="outline" onClick={() => void loadSettings()}>
              Tentar novamente
            </Button>
          </div>
        )}

        {/* 1. Motor & Modelos de IA */}
        <section id="motor" className={styles.settingsSection} aria-labelledby="heading-motor">
          <div className={styles.sectionHeader}>
            <div>
              <h2 id="heading-motor">Motor &amp; Modelos de IA</h2>
              <p>
                Verifique o estado dos serviços na VPS e escolha quais modelos o OpenCode usa para gerar, reparar e auditar cada prévia.
              </p>
            </div>
            <Link href="/configuracoes" className={styles.actionBtn}>
              Gerenciar chaves de IA
            </Link>
          </div>

          {!data ? (
            <div role="status" aria-label="Carregando diagnóstico da VPS" className="space-y-3">
              <div className={styles.skeletonBar} style={{ width: "100%", height: "140px" }} />
            </div>
          ) : (
            <>
              <div className={styles.tableFrame}>
                <div className={styles.tableScroll}>
                  <table className={styles.healthStatusTable} style={{ minWidth: "560px" }}>
                    <thead>
                      <tr>
                        <th scope="col">Componente</th>
                        <th scope="col">Estado</th>
                        <th scope="col">Detalhes</th>
                      </tr>
                    </thead>
                    <tbody>
                      <tr>
                        <td className="font-medium text-[#edf2ee]">Worker Autônomo (VPS)</td>
                        <td>
                          <span
                            className={`${styles.statusPill} ${
                              workerState === "online"
                                ? styles.statusReady
                                : workerState === "degraded"
                                  ? styles.statusWait
                                  : styles.statusFailed
                            }`}
                          >
                            {workerState === "online"
                              ? "Online"
                              : workerState === "degraded"
                                ? "Degradado"
                                : "Offline"}
                          </span>
                        </td>
                        <td className="text-xs text-[#a5b1a8]">
                          {data.workerHealth?.hints?.length
                            ? data.workerHealth.hints.join(" · ")
                            : workerState === "online"
                              ? `Heartbeat ativo · Modelo efetivo: ${resolvedBuild}`
                              : "Sem sinal recente do worker autônomo."}
                        </td>
                      </tr>
                      <tr>
                        <td className="font-medium text-[#edf2ee]">OpenCode CLI</td>
                        <td>
                          <span
                            className={`${styles.statusPill} ${
                              data.integrations.opencode?.ok ? styles.statusReady : styles.statusFailed
                            }`}
                          >
                            {data.integrations.opencode?.ok ? "Pronto" : "Indisponível"}
                          </span>
                        </td>
                        <td className="text-xs text-[#a5b1a8]">
                          {data.integrations.opencode?.version ||
                            data.integrations.opencode?.path ||
                            data.integrations.opencode?.detail ||
                            data.integrations.opencode?.error ||
                            "Verificado no preflight do worker."}
                        </td>
                      </tr>
                      <tr>
                        <td className="font-medium text-[#edf2ee]">Skill Impeccable</td>
                        <td>
                          <span
                            className={`${styles.statusPill} ${
                              data.integrations.impeccable?.ok ? styles.statusReady : styles.statusWait
                            }`}
                          >
                            {data.integrations.impeccable?.ok ? "Ativa" : "Pendente"}
                          </span>
                        </td>
                        <td className="text-xs text-[#a5b1a8]">
                          {data.integrations.impeccable?.engineVersion ||
                            data.integrations.impeccable?.version ||
                            data.integrations.impeccable?.detail ||
                            data.integrations.impeccable?.error ||
                            "Craft floor e detector visual do OpenCode."}
                        </td>
                      </tr>
                      <tr>
                        <td className="font-medium text-[#edf2ee]">Chromium (QA Visual &amp; Logo)</td>
                        <td>
                          <span
                            className={`${styles.statusPill} ${
                              data.integrations.chromium?.ok ? styles.statusReady : styles.statusWait
                            }`}
                          >
                            {data.integrations.chromium?.ok ? "Disponível" : "Indisponível"}
                          </span>
                        </td>
                        <td className="text-xs text-[#a5b1a8]">
                          {data.integrations.chromium?.path ||
                            data.integrations.chromium?.detail ||
                            data.integrations.chromium?.error ||
                            "Responsável pelas capturas Desktop/Mobile e auditoria de pixels."}
                        </td>
                      </tr>
                      <tr>
                        <td className="font-medium text-[#edf2ee]">Deploy Vercel</td>
                        <td>
                          <span
                            className={`${styles.statusPill} ${
                              data.integrations.vercel?.configured ? styles.statusReady : styles.statusFailed
                            }`}
                          >
                            {data.integrations.vercel?.configured ? "Token configurado" : "Token ausente"}
                          </span>
                        </td>
                        <td className="text-xs text-[#a5b1a8]">
                          {data.integrations.vercel?.configured
                            ? "Publicação de prévias e backfill de ZIP habilitados."
                            : "Defina VERCEL_TOKEN nas variáveis da VPS para publicar prévias."}
                        </td>
                      </tr>
                      <tr>
                        <td className="font-medium text-[#edf2ee]">Provedores de IA</td>
                        <td>
                          <span
                            className={`${styles.statusPill} ${
                              data.integrations.aiProviders?.configured
                                ? styles.statusReady
                                : styles.statusFailed
                            }`}
                          >
                            {data.integrations.aiProviders?.configured ? "Conectados" : "Nenhum provedor"}
                          </span>
                        </td>
                        <td className="text-xs text-[#a5b1a8]">
                          {data.integrations.aiProviders?.labels?.length
                            ? data.integrations.aiProviders.labels.join(", ")
                            : "Configure OpenRouter, Gemini, NVIDIA ou Gateway em Configurações."}
                        </td>
                      </tr>
                    </tbody>
                  </table>
                </div>
              </div>

              {modelsDraft && (
                <div className={styles.modelControlGroup}>
                  {aiModelsLoading ? (
                    <p className="m-0 text-xs text-[#a5b1a8]">
                      Sincronizando catálogo de modelos compatíveis da conta...
                    </p>
                  ) : (
                    <p className="m-0 text-xs text-[#a5b1a8]">
                      {hasVisionMetadata
                        ? "Geração/Reparo exibem todos os modelos com ferramentas (modelos marcados 'sem visão' rodam em modo texto via catálogo); Auditoria Visual QA exige visão multimodal."
                        : "As listas abaixo exibem apenas modelos compatíveis com ferramentas (tool calling) no OpenCode."}
                    </p>
                  )}

                  {MODEL_ROLES.map((item) => {
                    const roleModels = item.role === "qa" ? compatibleQaModels : compatibleModels;
                    const currentVal = modelsDraft[item.key] ?? "";
                    const isSavedMissing =
                      Boolean(currentVal) && !roleModels.some((m) => m.id === currentVal);
                    const isSavedBroken = Boolean(currentVal) && isKnownBrokenAutonomousModel(currentVal);
                    const resolvedBuildRef =
                      data.resolvedModels.build || data.resolvedModels.buildModelRef || "";
                    const isAutoBuildInheritedProblem =
                      item.key === "autonomous_build_model" &&
                      !currentVal &&
                      (!data.resolvedModels.compatible ||
                        !resolvedBuildRef ||
                        isKnownBrokenAutonomousModel(resolvedBuildRef) ||
                        Boolean(data.resolvedModels.reason));
                    const isAutoBuildBlocking =
                      isAutoBuildInheritedProblem &&
                      (!data.resolvedModels.compatible ||
                        !resolvedBuildRef ||
                        isKnownBrokenAutonomousModel(resolvedBuildRef));
                    const testRes = testResults[item.key];
                    const isTesting = testingKey === item.key;
                    const effectiveTargetRef = resolveEffectiveModelForTest(item.key);
                    const liveSignal = formatLiveModelSignalPt(
                      effectiveTargetRef,
                      aiModels,
                      data.modelTelemetry,
                    );

                    return (
                      <div key={item.key} className={styles.modelRow}>
                        <label htmlFor={`sites-model-${item.key}`} className="text-sm font-medium text-[#edf2ee]">
                          {item.label}
                        </label>
                        <div className={styles.modelInputLine}>
                          <select
                            id={`sites-model-${item.key}`}
                            value={currentVal}
                            onChange={(event) => {
                              const nextVal = event.target.value;
                              setModelsDraft((prev) => (prev ? { ...prev, [item.key]: nextVal } : prev));
                              setTestResults((prev) => {
                                const next = { ...prev };
                                delete next[item.key];
                                return next;
                              });
                            }}
                          >
                            <option value="">{item.emptyLabel}</option>
                            {isSavedMissing && (
                              <option value={currentVal}>
                                {currentVal} {isSavedBroken ? "(incompatível — troque este modelo)" : "(salvo)"}
                              </option>
                            )}
                            <ModelOptions models={roleModels} markNoVision={item.role !== "qa"} />
                          </select>

                          <button
                            type="button"
                            className={styles.actionBtn}
                            disabled={Boolean(testingKey)}
                            onClick={() => void handleTestModel(item.key, item.role)}
                          >
                            {isTesting ? (
                              <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />
                            ) : (
                              <FlaskConical className="size-3.5" aria-hidden="true" />
                            )}
                            <span>{isTesting ? "Testando..." : "Testar"}</span>
                          </button>
                        </div>

                        <p className={styles.fieldHint}>{item.hint}</p>

                        {liveSignal && (
                          <p className="m-0 text-xs text-[#8ea595]" data-testid={`model-live-signal-${item.role}`}>
                            {liveSignal}
                          </p>
                        )}

                        {isAutoBuildInheritedProblem && (
                          <div
                            role={isAutoBuildBlocking ? "alert" : "status"}
                            className={styles.safetyWarning}
                          >
                            <AlertTriangle className="mt-0.5 size-4 shrink-0 text-[#fcd34d]" aria-hidden="true" />
                            <span>
                              {isAutoBuildBlocking ? (
                                <>
                                  O modo <strong>Automático</strong> está herdando um fallback incompatível ou desatualizado (
                                  <code className={styles.monoCode}>{resolvedBuildRef || "não definido"}</code>).
                                  {data.resolvedModels.reason ? ` ${data.resolvedModels.reason}` : ""} Selecione um modelo compatível com ferramentas e visão na lista acima.
                                </>
                              ) : (
                                <>
                                  Modo <strong>Automático</strong> ajustou o fallback herdado para{" "}
                                  <code className={styles.monoCode}>{resolvedBuildRef}</code>.{" "}
                                  {data.resolvedModels.reason} Recomendamos escolher explicitamente um modelo compatível acima.
                                </>
                              )}
                            </span>
                          </div>
                        )}

                        {isSavedBroken && (
                          <div role="alert" className={styles.safetyWarning}>
                            <AlertTriangle className="mt-0.5 size-4 shrink-0 text-[#fcd34d]" aria-hidden="true" />
                            <span>
                              O modelo salvo (<code className={styles.monoCode}>{currentVal}</code>) é incompatível com o OpenCode (sem suporte confiável a ferramentas/visão). Troque por um modelo compatível da lista e salve.
                            </span>
                          </div>
                        )}

                        {testRes && (
                          <div
                            role="status"
                            className={`${styles.testInline} ${testRes.ok ? styles.testOk : styles.testErr}`}
                          >
                            {testRes.ok ? (
                              <>
                                <CheckCircle2 className="size-3.5 shrink-0" aria-hidden="true" />
                                <span>
                                  OK
                                  {typeof testRes.latencyMs === "number"
                                    ? ` · ${formatDurationMs(testRes.latencyMs)}`
                                    : ""}
                                  {item.role === "qa"
                                    ? testRes.supportsVision
                                      ? " · Visão OK"
                                      : " · Sem visão"
                                    : testRes.provider
                                      ? ` · ${testRes.provider}`
                                      : ""}
                                </span>
                              </>
                            ) : (
                              <>
                                <XCircle className="size-3.5 shrink-0" aria-hidden="true" />
                                <span>
                                  {testRes.error || "Falha ao validar modelo."}
                                  {testRes.hint ? ` ${testRes.hint}` : ""}
                                </span>
                              </>
                            )}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </>
          )}
        </section>

        {/* 2. Domínio Próprio & Kit Anti-Cópia */}
        <section id="dominios" className={styles.settingsSection} aria-labelledby="heading-dominios">
          <div className={styles.sectionHeader}>
            <div>
              <h2 id="heading-dominios">Domínio Próprio &amp; Kit Anti-Cópia</h2>
              <p>
                Defina o subdomínio de entrega, validade das prévias e proteção visual dos links compartilhados com clientes.
              </p>
            </div>
          </div>

          <PreviewDomainsPanel />

          {kitDraft && (
            <div className="space-y-4 border-t border-[#303a32] pt-5">
              <h3 className="m-0 text-sm font-semibold text-[#edf2ee]">
                Validade e proteção do link de prévia
              </h3>

              <div className={styles.fieldGrid2}>
                <div className={styles.field}>
                  <label htmlFor="preview-kit-ttl">Validade padrão da prévia (TTL)</label>
                  <select
                    id="preview-kit-ttl"
                    value={String(kitDraft.ttlHours)}
                    onChange={(event) => {
                      const val = Number.parseInt(event.target.value, 10);
                      setKitDraft((prev) => (prev ? { ...prev, ttlHours: Number.isFinite(val) ? val : 72 } : prev));
                    }}
                    className="px-3"
                  >
                    {TTL_OPTIONS.map((opt) => (
                      <option key={opt.value} value={opt.value}>
                        {opt.label}
                      </option>
                    ))}
                  </select>
                  <p className={styles.fieldHint}>
                    Leads fechados ou com reunião agendada nunca têm a prévia expirada automaticamente.
                  </p>
                </div>

                <div className={styles.field}>
                  <label htmlFor="preview-kit-base-url">URL base customizada (opcional)</label>
                  <input
                    id="preview-kit-base-url"
                    type="url"
                    value={kitDraft.customBaseUrl}
                    onChange={(event) =>
                      setKitDraft((prev) => (prev ? { ...prev, customBaseUrl: event.target.value } : prev))
                    }
                    placeholder="https://previas.suaagencia.com.br"
                    className="px-3"
                  />
                  <p className={styles.fieldHint}>
                    Informe apenas protocolo e domínio (sem caminho final). Deixe vazio para usar o domínio verificado acima.
                  </p>
                </div>
              </div>

              <label htmlFor="preview-kit-watermark" className={styles.safetyToggleRow}>
                <div className="min-w-0 flex-1 space-y-0.5">
                  <span className="block text-sm font-medium text-[#edf2ee]">
                    Marca d&apos;água anti-cópia na prévia rastreada
                  </span>
                  <span className="block text-xs text-[#a5b1a8]">
                    Exibe selo discreto de demonstração e bloqueia indexação nos links <code className={styles.monoCode}>/p/token</code>. O ZIP offline sai limpo para entrega final.
                  </span>
                </div>
                <input
                  id="preview-kit-watermark"
                  type="checkbox"
                  role="switch"
                  checked={kitDraft.watermarkEnabled}
                  onChange={(event) =>
                    setKitDraft((prev) => (prev ? { ...prev, watermarkEnabled: event.target.checked } : prev))
                  }
                  className={styles.toggleSwitch}
                />
              </label>
            </div>
          )}
        </section>

        {/* 3. Automação & Agentes WhatsApp */}
        <section id="automacao" className={styles.settingsSection} aria-labelledby="heading-automacao">
          <div className={styles.sectionHeader}>
            <div>
              <h2 id="heading-automacao">Automação &amp; Agentes WhatsApp</h2>
              <p>
                Controle quais agentes detectam aceite automaticamente e quais campanhas de prospecção disparam prévia além da abordagem inicial.
              </p>
            </div>
          </div>

          {!data ? (
            <div role="status" aria-label="Carregando agentes e automações" className="space-y-2">
              <div className={styles.skeletonBar} style={{ width: "100%", height: "48px" }} />
            </div>
          ) : (
            <>
              <div className="space-y-3">
                <h3 className="m-0 text-sm font-semibold text-[#edf2ee]">Agentes de atendimento</h3>
                {data.agents.length === 0 ? (
                  <p className="m-0 text-xs text-[#a5b1a8]">
                    Nenhum agente encontrado nesta conta. Configure um agente em <Link href="/agente" className="text-[#6ee7b7] underline">Agente IA</Link>.
                  </p>
                ) : (
                  <div className={styles.optionDividerList}>
                    {data.agents.map((agent) => {
                      const autoKey = `agent:${agent.id}:sitePreviewAutoDetect`;
                      const confirmKey = `agent:${agent.id}:sitePreviewConfirmBeforeLink`;
                      return (
                        <div key={agent.id} className={styles.optionDividerRow}>
                          <div className={styles.optionCopy}>
                            <strong>{agent.name}</strong>
                            <span>
                              {agent.instanceName ? `Instância: ${agent.instanceName}` : "Agente do WhatsApp"}
                            </span>
                          </div>

                          <div className={styles.optionControls}>
                            <label className={styles.inlineToggleLabel}>
                              <input
                                type="checkbox"
                                role="switch"
                                checked={agent.sitePreviewAutoDetect}
                                disabled={busyToggleKey === autoKey}
                                onChange={(event) =>
                                  void handleAgentToggle(agent.id, {
                                    sitePreviewAutoDetect: event.target.checked,
                                  })
                                }
                                className={styles.toggleSwitch}
                              />
                              <span>Detectar aceite e gerar prévia</span>
                            </label>

                            <label className={styles.inlineToggleLabel}>
                              <input
                                type="checkbox"
                                role="switch"
                                checked={agent.sitePreviewConfirmBeforeLink}
                                disabled={busyToggleKey === confirmKey}
                                onChange={(event) =>
                                  void handleAgentToggle(agent.id, {
                                    sitePreviewConfirmBeforeLink: event.target.checked,
                                  })
                                }
                                className={styles.toggleSwitch}
                              />
                              <span>Confirmar antes do link</span>
                            </label>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>

              <div className="space-y-3 border-t border-[#303a32] pt-5">
                <h3 className="m-0 text-sm font-semibold text-[#edf2ee]">
                  Campanhas e automações de prospecção
                </h3>
                {data.automations.length === 0 ? (
                  <p className="m-0 text-xs text-[#a5b1a8]">
                    Nenhuma automação cadastrada nesta conta.
                  </p>
                ) : (
                  <div className={styles.optionDividerList}>
                    {data.automations.map((auto) => {
                      const busy = busyToggleKey === `auto:${auto.id}`;
                      return (
                        <div key={auto.id} className={styles.optionDividerRow}>
                          <div className={styles.optionCopy}>
                            <strong>{auto.name}</strong>
                            <span>
                              {auto.previewEnabled
                                ? "Disparo + Prévia automática ao detectar aceite"
                                : "Apenas disparo — gere manualmente quando quiser em Sites IA"}
                            </span>
                          </div>

                          <label className={styles.inlineToggleLabel}>
                            <input
                              type="checkbox"
                              role="switch"
                              checked={auto.previewEnabled}
                              disabled={busy}
                              onChange={(event) =>
                                void handleAutomationToggle(auto.id, event.target.checked)
                              }
                              className={styles.toggleSwitch}
                            />
                            <span>
                              {auto.previewEnabled ? "Disparo + Prévia automática" : "Apenas disparo"}
                            </span>
                          </label>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            </>
          )}
        </section>

        {/* 4. Diretrizes de Design */}
        <section id="diretrizes" className={styles.settingsSection} aria-labelledby="heading-diretrizes">
          <div className={styles.sectionHeader}>
            <div>
              <h2 id="heading-diretrizes">Diretrizes de Design</h2>
              <p>
                Regras globais ou por nicho aprovadas aqui entram automaticamente no <code className={styles.monoCode}>DESIGN.md</code> do OpenCode nas próximas gerações.
              </p>
            </div>
          </div>

          <DesignGuidelinesPanel />
        </section>

        {/* Barra sticky de salvamento quando houver alterações em Modelos ou Kit Anti-Cópia */}
        {isDirty && (
          <div className={styles.stickySaveBar} role="region" aria-label="Salvar alterações pendentes">
            <p>Você tem alterações pendentes em Modelos ou Kit Anti-Cópia.</p>
            <div className="flex items-center gap-2">
              <Button
                type="button"
                variant="outline"
                disabled={saving}
                onClick={() => {
                  if (data) {
                    setModelsDraft(data.models);
                    setKitDraft(data.previewKit);
                  }
                }}
              >
                Descartar
              </Button>
              <Button type="button" disabled={saving} onClick={() => void handleSaveSettings()}>
                {saving ? (
                  <Loader2 className="size-4 animate-spin" aria-hidden="true" />
                ) : (
                  <Save className="size-4" aria-hidden="true" />
                )}
                <span>{saving ? "Salvando..." : "Salvar configurações"}</span>
              </Button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
