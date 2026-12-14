"use client";

/**
 * Página /agente — orquestrador.
 *
 * Estrutura:
 *   _components/   Pequenos blocos reutilizados (CopyButton, PromptPreview, WebhookGuide, etc).
 *   _tabs/         Cada aba é um componente próprio (info, ajustes, etapas, testes, logs).
 *
 * Esta page.tsx mantém o STATE central + handlers e só compõe as tabs com props.
 * Sem lógica visual aqui dentro — qualquer mudança de UI deve ir pra _tabs/* ou _components/*.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Header } from "@/components/layout/header";
import { subscribeTenantStream } from "@/hooks/use-realtime";
import { leadRowToTemplateContext, renderTemplate } from "@/lib/template-vars";
import { DEFAULT_SITE_PREVIEW_EVAL_PROMPT, DEFAULT_SITE_PREVIEW_PING_MESSAGE } from "@/lib/sites/agreement-detector-constants";
import { sandboxSuppressionMessage, normalizeSplitIntensity, DEFAULT_SPLIT_INTENSITY, type SplitIntensity } from "@/lib/agent-format";
import {
  buildSandboxRemoteJid,
  buildSandboxScopeKey,
  clearSandboxMessages,
  purgeLegacyUnscopedSandboxKeys,
  readSandboxMessages,
  writeSandboxMessages,
  type SandboxStoredMessage,
} from "@/lib/agent-sandbox-storage";
import { openGoogleCalendarOAuth } from "@/lib/google-oauth-popup";
import { cn } from "@/lib/utils";
import { mergeRealtimeLog } from "@/lib/realtime-logs";
import styles from "./agente.module.css";
import { useClientSession } from "@/lib/use-session";
import { Activity, FlaskConical, Info, ListTree, Settings, type LucideIcon } from "lucide-react";
import type { GroupableModel } from "@/lib/model-grouping";
import { validateStageForSave, type Stage } from "./_components/sortable-stage";
import { toast } from "sonner";
import { confirmAction } from "@/components/ui/confirm-dialog";
import {
  DEFAULT_AGENT_CHANNEL_SETTINGS,
  normalizeAgentChannelSettings,
  type AgentChannelSettings,
} from "@/components/instagram/types";

import { AgentSwitcher } from "./_components/agent-switcher";
import type { PersonalInboundMode } from "@/components/whatsapp/personal-mode-panel";
import { SARAH_AUTONOMOUS_CLOSER_PROMPT, SARAH_MENTOR_2STEP_PROMPT } from "@/lib/mentor-presets";
import {
  GENERIC_IDLE_FOLLOWUP_STRATEGY,
  SITES_CLOSER_AULA_FOLLOWUP_STRATEGY,
  normalizeUiFollowupStrategy,
  type IntelligentFollowupStrategyConfig,
  type WeekendGuardSetting,
} from "@/lib/followup-presets";
import { DEFAULT_PREVIEW_SAMPLE, leadToPreviewSample, type PreviewLead, type PreviewSample } from "./_components/lead-selector";
import dynamic from "next/dynamic";
import type {
  AutonomousCloserMode,
  ScheduleRow,
  SitePreviewDeliveryMode,
  SitePreviewDeliveryTiming,
} from "./_tabs/ajustes-tab";
import type { LogsFilterState, WebhookLogItem } from "./_tabs/logs-tab";
import type { SandboxChannel } from "./_tabs/testes-tab";
// Tabs pesadas carregam sob demanda — só 1 aba é visível por vez, mas antes
// TODAS vinham no bundle da rota (info-tab sozinha = ~87KB de fonte).
const AjustesTab = dynamic(() => import("./_tabs/ajustes-tab").then((m) => m.AjustesTab), { ssr: false });
const EtapasTab = dynamic(() => import("./_tabs/etapas-tab").then((m) => m.EtapasTab), { ssr: false });
const InfoTab = dynamic(() => import("./_tabs/info-tab").then((m) => m.InfoTab), { ssr: false });
const LogsTab = dynamic(() => import("./_tabs/logs-tab").then((m) => m.LogsTab), { ssr: false });
const TestesTab = dynamic(() => import("./_tabs/testes-tab").then((m) => m.TestesTab), { ssr: false });

const DEFAULT_FOLLOWUP_STRATEGY = GENERIC_IDLE_FOLLOWUP_STRATEGY;

function normalizeFollowupStrategy(raw: unknown, allowSitePreset = false): IntelligentFollowupStrategyConfig {
  return normalizeUiFollowupStrategy(raw, allowSitePreset);
}

type Tab = "info" | "ajustes" | "etapas" | "testes" | "logs";

const DAYS = [
  "Segunda-feira", "Terça-feira", "Quarta-feira", "Quinta-feira",
  "Sexta-feira", "Sábado", "Domingo",
];

const DEFAULT_SANDBOX_AI_PROMPT = `Você é um SDR experiente fazendo uma primeira abordagem PROFISSIONAL via WhatsApp.

INSTRUÇÕES:
- Reescreva a MENSAGEM-BASE de forma natural, curta (até 3 frases), em PT-BR.
- Mantenha o sentido original do template.
- Personalize SUTILMENTE pra empresa/ramo (sem inventar nada).
- Não use emojis exagerados.
- NÃO invente dados que não tem certeza.`;

export default function AgentePage() {
  const { clientId } = useClientSession();
  // ============= TAB ATIVA =============
  const [activeTab, setActiveTab] = useState<Tab>("info");

  // Modo avançado: revela as abas Etapas e Logs (power-user). Persistido por cliente.
  const [advancedMode, setAdvancedMode] = useState(false);
  useEffect(() => {
    if (!clientId) return;
    try { setAdvancedMode(localStorage.getItem(`sdr_agent_advanced_${clientId}`) === "1"); } catch {}
  }, [clientId]);
  const toggleAdvancedMode = useCallback(() => {
    setAdvancedMode((prev) => {
      const next = !prev;
      if (!next && (activeTab === "etapas" || activeTab === "logs")) setActiveTab("info");
      try { if (clientId) localStorage.setItem(`sdr_agent_advanced_${clientId}`, next ? "1" : "0"); } catch {}
      return next;
    });
  }, [activeTab, clientId]);

  // ============= AGENTES (lista + atual) =============
  const [activeAgentId, setActiveAgentId] = useState<number>(1);
  const [agentsList, setAgentsList] = useState<{ id: number; name: string }[]>([]);

  // ============= IDENTIDADE DO AGENTE =============
  const [isActiveAgente, setIsActiveAgente] = useState(true);
  const [nomeAgente, setNomeAgente] = useState("Agente SDR");
  const [funcaoAgente, setFuncaoAgente] = useState("");
  const [personalidadeAgente, setPersonalidadeAgente] = useState("");
  const [tomAgente, setTomAgente] = useState("");
  const [targetModel, setTargetModel] = useState("");  // carregado do DB / hook em runtime
  const [fallbackModel, setFallbackModel] = useState(""); // modelo reserva de failover
  const [modelOptions, setModelOptions] = useState<GroupableModel[]>([]);
  const [isAdmin, setIsAdmin] = useState(false);  // ações restritas de admin global (ex: public_url, web search)
  const [canUseSitesCloser, setCanUseSitesCloser] = useState(false);
  const [canUseProposals, setCanUseProposals] = useState(false);
  const canUseSitesCloserRef = useRef(false);
  const rawFollowupStrategyRef = useRef<unknown>(null);
  const [canConfigureAiModels, setCanConfigureAiModels] = useState(false);  // admin real (inclusive impersonando) altera modelos de IA
  const [defaultAiModel, setDefaultAiModel] = useState<string | null>(null);
  const [appUrl, setAppUrl] = useState("");
  const [savingConfig, setSavingConfig] = useState(false);
  const [togglingActive, setTogglingActive] = useState(false);
  const [knowledgeBusy, setKnowledgeBusy] = useState(false);
  const [stageBusy, setStageBusy] = useState(false);
  const [syncingWebhook, setSyncingWebhook] = useState(false);
  const [, setLoadingConfig] = useState(true);

  // ============= INSTÂNCIA VINCULADA =============
  const [vinculoInstance, setVinculoInstance] = useState("");
  const [vinculoInboundMode, setVinculoInboundMode] = useState<PersonalInboundMode>("open");
  const [savingVinculo, setSavingVinculo] = useState(false);
  const [savingVinculoMode, setSavingVinculoMode] = useState(false);
  const [allInstances, setAllInstances] = useState<string[]>([]);

  // ============= COMPORTAMENTO =============
  const [messageBufferSeconds, setMessageBufferSeconds] = useState(0);
  const [humanizeMessages, setHumanizeMessages] = useState(false);
  // Intensidade do picote: 1 = picota pouco · 3 = padrão · 5 = picota muito.
  const [splitIntensity, setSplitIntensity] = useState<SplitIntensity>(DEFAULT_SPLIT_INTENSITY);
  // Delay de digitação (Evolution API presence / delay)
  const [typingDelayMode, setTypingDelayMode] = useState<"fixed" | "random">("random");
  const [typingDelaySeconds, setTypingDelaySeconds] = useState<number>(10);
  const [typingDelayMinSeconds, setTypingDelayMinSeconds] = useState<number>(5);
  const [typingDelayMaxSeconds, setTypingDelayMaxSeconds] = useState<number>(25);
  const [customGoalEnabled, setCustomGoalEnabled] = useState(false);
  const [customGoalText, setCustomGoalText] = useState("");
  const [customGoalPauseMode, setCustomGoalPauseMode] = useState<"timed" | "indefinite">("timed");
  const [customGoalPauseMinutes, setCustomGoalPauseMinutes] = useState<number>(30);
  const [webSearchEnabled, setWebSearchEnabled] = useState(false);
  // Modo de raciocínio UNIVERSAL: 0=Econômico, 1=Equilibrado, 2=Intenso, 3=Think Máximo.
  // Funciona em todos os modelos (o ai-provider mapeia pro param de cada um).
  const [reasoningMode, setReasoningMode] = useState<0 | 1 | 2 | 3>(0);
  // Controle avançado de tokens e temperatura (vazio = padrão automático do provedor)
  const [maxOutputTokens, setMaxOutputTokens] = useState<string>("");
  const [temperature, setTemperature] = useState<string>("");
  // Lead Intelligence é POR AGENTE — não é mais um flag global da campanha/automação.
  // Cliente quer ativar só nos agentes que precisam de análise profunda do lead.
  const [leadIntelligenceEnabled, setLeadIntelligenceEnabled] = useState(false);

  // ============= PRÉVIAS DE SITES IA =============
  const [sitePreviewAutoDetect, setSitePreviewAutoDetect] = useState(false);
  const [sdrEnrichmentDossierEnabled, setSdrEnrichmentDossierEnabled] = useState(false);
  const [sdrEnrichmentDossierMode, setSdrEnrichmentDossierMode] = useState<"strategic" | "full">("strategic");
  const [sitePreviewConfirmBeforeLink, setSitePreviewConfirmBeforeLink] = useState(true);
  const [sitePreviewEvalPrompt, setSitePreviewEvalPrompt] = useState(DEFAULT_SITE_PREVIEW_EVAL_PROMPT);
  const [sitePreviewPingMessage, setSitePreviewPingMessage] = useState(DEFAULT_SITE_PREVIEW_PING_MESSAGE);
  const [sitePreviewEvalModel, setSitePreviewEvalModel] = useState("");
  const [sitePreviewBuildModel, setSitePreviewBuildModel] = useState("");
  const [autonomousCloserMode, setAutonomousCloserMode] = useState<AutonomousCloserMode>("off");
  const [sitePreviewDeliveryTiming, setSitePreviewDeliveryTiming] =
    useState<SitePreviewDeliveryTiming>("same_day_afternoon");
  const [sitePreviewDeliveryMode, setSitePreviewDeliveryMode] =
    useState<SitePreviewDeliveryMode>("ping_confirm");
  const [closerPartnerObjectionPttEnabled, setCloserPartnerObjectionPttEnabled] = useState(false);
  const [closerAllowDirectContractInChat, setCloserAllowDirectContractInChat] = useState(false);

  // ============= GOOGLE CALENDAR =============
  const [calendarEnabled, setCalendarEnabled] = useState(false);
  const [googleJson, setGoogleJson] = useState("");
  const [isCalendarConnected, setIsCalendarConnected] = useState(false);
  const [calendarConnectedEmail, setCalendarConnectedEmail] = useState<string | null>(null);
  const [calendarGenerateMeet, setCalendarGenerateMeet] = useState(false);
  const [calendarSendMeetLink, setCalendarSendMeetLink] = useState(false);
  const [calendarDefaultDuration, setCalendarDefaultDuration] = useState<number>(30);
  const [calendarOptionalFields, setCalendarOptionalFields] = useState<Record<string, boolean>>({});
  const [calendarAutoCapture, setCalendarAutoCapture] = useState<{
    telefone: boolean;
    empresa: boolean;
    necessidade: boolean;
    necessidade_label?: string;
  }>({ telefone: true, empresa: true, necessidade: true, necessidade_label: "" });

  // ============= SCHEDULER (lembretes automáticos + auto-promote kanban) =============
  // Gravado em agent_settings.is_scheduler + agent_settings.scheduler_config (migration 006).
  type ReminderSpec = { offset_minutes: number; message: string };
  const [isScheduler, setIsScheduler] = useState(false);
  const [reminders, setReminders] = useState<ReminderSpec[]>([
    { offset_minutes: 1440, message: "Oi {nome}! Lembrete: amanhã às {hora_agendamento} temos seu agendamento de {servico}. Confirma?" },
    { offset_minutes: 60,   message: "Oi {nome}! Em 1h é o seu agendamento ({servico}). Te esperamos!" },
  ]);
  const [autoPromoteAfter, setAutoPromoteAfter] = useState(30);
  const [notifyOwner, setNotifyOwner] = useState(false);
  const [ownerPhone, setOwnerPhone] = useState("");
  // Pausa a IA após agendar com sucesso para um contato (default 2h = 120min).
  // Evita bombardear o cliente logo após marcar e dá janela ao humano. 0 = off.
  const [pauseAfterSchedule, setPauseAfterSchedule] = useState(120);
  // Resumo IA pro dono (agendamento/cancelamento/reagendamento)
  const [ownerSummaryEnabled, setOwnerSummaryEnabled] = useState(false);
  const [ownerSummaryPrompt, setOwnerSummaryPrompt] = useState("");
  const [ownerSummaryModel, setOwnerSummaryModel] = useState(""); // só admin fixa; "" = padrão da conta
  // Auto-mover kanban: De [coluna] → Para [coluna]
  const [autoPromoteFrom, setAutoPromoteFrom] = useState(""); // "" = qualquer coluna
  const [autoPromoteTo, setAutoPromoteTo] = useState("");      // "" = automático (heurística)
  // Desativar auto-mover totalmente (cliente não quer que o sistema mova no kanban sozinho).
  const [autoPromoteDisabled, setAutoPromoteDisabled] = useState(false);
  const [kanbanColumns, setKanbanColumns] = useState<{ status_key: string; label: string }[]>([]);
  useEffect(() => {
    fetch("/api/kanban-columns", { cache: "no-store" })
      .then((r) => r.json())
      .then((j) => {
        if (j?.ok && Array.isArray(j.columns)) {
          setKanbanColumns(j.columns.map((c: { status_key: string; label: string }) => ({ status_key: c.status_key, label: c.label })));
        }
      })
      .catch(() => {});
  }, []);

  // ============= PROMPT =============
  const [prompt, setPrompt] = useState("");
  const promptRef = useRef<HTMLTextAreaElement | null>(null);

  // ============= PRÉ-VISUALIZAÇÃO DO PROMPT =============
  const [previewOpen, setPreviewOpen] = useState(true);
  const [previewSample, setPreviewSample] = useState<PreviewSample>(DEFAULT_PREVIEW_SAMPLE);
  const [previewLeads, setPreviewLeads] = useState<PreviewLead[]>([]);
  const [previewLeadsLoading, setPreviewLeadsLoading] = useState(false);
  const [previewSelectedLeadId, setPreviewSelectedLeadId] = useState<number | null>(null);
  const [previewLeadQuery, setPreviewLeadQuery] = useState("");

  // ============= BASE DE CONHECIMENTO =============
  const [knowledge, setKnowledge] = useState<{ id: string; title: string; content?: string }[]>([]);
  const [showNovoK, setShowNovoK] = useState(false);
  const [novoKTitle, setNovoKTitle] = useState("");
  const [novoKContent, setNovoKContent] = useState("");
  const [editKId, setEditKId] = useState<string | null>(null);
  const [editKTitle, setEditKTitle] = useState("");
  const [editKContent, setEditKContent] = useState("");

  // ============= HORÁRIOS (TAB AJUSTES) =============
  const [schedules, setSchedules] = useState<ScheduleRow[]>(
    DAYS.map((day) => ({ day, active: day !== "Domingo", start: "08:00", end: "18:00" }))
  );
  const [is24h, setIs24h] = useState(false);
  const [awayMessage, setAwayMessage] = useState("");
  const [disableGroups, setDisableGroups] = useState(true);
  const [transcriptionMethod, setTranscriptionMethod] = useState<"auto" | "whisper" | "gemini" | "openrouter" | "disabled">("auto");
  const [mirrorAudioPtt, setMirrorAudioPtt] = useState(false);
  const [followupStrategy, setFollowupStrategy] = useState<IntelligentFollowupStrategyConfig>({
    ...DEFAULT_FOLLOWUP_STRATEGY,
  });

  // ============= ETAPAS DO FUNIL =============
  const [stages, setStages] = useState<Stage[]>([]);
  const [dirtyStageIds, setDirtyStageIds] = useState<string[]>([]);
  const [novoStageTitle, setNovoStageTitle] = useState("");
  const [novoStagePrompt, setNovoStagePrompt] = useState("");
  const [showNovoStage, setShowNovoStage] = useState(false);

  // ============= CANAIS UNIFICADOS (WhatsApp + Instagram) =============
  const [channelSettings, setChannelSettings] = useState<AgentChannelSettings>(DEFAULT_AGENT_CHANNEL_SETTINGS);
  const [savingChannels, setSavingChannels] = useState(false);
  const [savingPublicUrl, setSavingPublicUrl] = useState(false);
  const channelSaveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingChannelSaveRef = useRef<{ agentId: number; settings: AgentChannelSettings } | null>(null);

  // ============= CUSTOM TOOLS (webhooks N8N/Make por agente) =============
  const [customTools, setCustomTools] = useState<{ name: string; description: string; webhook_url: string }[]>([]);

  // ============= TESTES (SANDBOX) =============
  type SandboxMsg = SandboxStoredMessage;
  const [sandboxChannel, setSandboxChannel] = useState<SandboxChannel>("whatsapp");
  const [confirmedSandboxScope, setConfirmedSandboxScope] = useState<{
    clientId: string;
    agentId: number;
  } | null>(null);
  const [applyCalendarAllAgents, setApplyCalendarAllAgents] = useState(false);
  const [testMessages, setTestMessages] = useState<SandboxMsg[]>([]);
  const [testInput, setTestInput] = useState("");
  const [testLoading, setTestLoading] = useState(false);
  const [testIsTyping, setTestIsTyping] = useState(false);
  const [testTypingSeconds, setTestTypingSeconds] = useState<number | undefined>(undefined);
  const [testBufferRemaining, setTestBufferRemaining] = useState(0);
  const [testQueuedCount, setTestQueuedCount] = useState(0);
  const [testVariables, setTestVariables] = useState<Record<string, string>>({});
  const [testStageIndex, setTestStageIndex] = useState(0);
  const [testSkippedStages, setTestSkippedStages] = useState<number[]>([]);
  const [testCustomGoalPaused, setTestCustomGoalPaused] = useState(false);
  const [testCustomGoalPauseMode, setTestCustomGoalPauseMode] = useState<"timed" | "indefinite" | null>(null);
  const [testCustomGoalPauseMinutes, setTestCustomGoalPauseMinutes] = useState<number | null>(null);
  const [testCustomGoalResumeAt, setTestCustomGoalResumeAt] = useState<string | null>(null);
  const [testPreviaStatus, setTestPreviaStatus] = useState<string | null>(null);
  const [testLinkPrevia, setTestLinkPrevia] = useState<string | null>(null);
  const [testPreviaPingAt, setTestPreviaPingAt] = useState<string | null>(null);
  const [testPreviaLinkAt, setTestPreviaLinkAt] = useState<string | null>(null);
  const testBufferTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const testBufferIntervalRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const testMessageBufferRef = useRef<string[]>([]);
  const testMessagesStateRef = useRef<SandboxMsg[]>([]);
  const testHistoryBeforeQueueRef = useRef<SandboxMsg[] | null>(null);
  const loadedSandboxScopeRef = useRef<string | null>(null);
  const sandboxGenerationRef = useRef<number>(0);
  const sandboxAbortRef = useRef<AbortController | null>(null);
  const loadAgentSeqRef = useRef<number>(0);

  const abortableSleep = useCallback((ms: number, signal: AbortSignal): Promise<boolean> => {
    if (signal.aborted) return Promise.resolve(false);
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        signal.removeEventListener("abort", onAbort);
        resolve(!signal.aborted);
      }, ms);
      const onAbort = () => {
        clearTimeout(timer);
        signal.removeEventListener("abort", onAbort);
        resolve(false);
      };
      signal.addEventListener("abort", onAbort, { once: true });
    });
  }, []);

  const resetVolatileSandboxState = useCallback(() => {
    sandboxGenerationRef.current += 1;
    if (sandboxAbortRef.current) {
      try {
        sandboxAbortRef.current.abort();
      } catch {}
      sandboxAbortRef.current = null;
    }
    if (testBufferTimerRef.current) {
      clearTimeout(testBufferTimerRef.current);
      testBufferTimerRef.current = null;
    }
    if (testBufferIntervalRef.current) {
      clearInterval(testBufferIntervalRef.current);
      testBufferIntervalRef.current = null;
    }
    testMessageBufferRef.current = [];
    testHistoryBeforeQueueRef.current = null;
    setTestInput("");
    setTestLoading(false);
    setTestIsTyping(false);
    setTestTypingSeconds(undefined);
    setTestBufferRemaining(0);
    setTestQueuedCount(0);
    setTestVariables({});
    setTestStageIndex(0);
    setTestSkippedStages([]);
    setTestCustomGoalPaused(false);
    setTestCustomGoalPauseMode(null);
    setTestCustomGoalPauseMinutes(null);
    setTestCustomGoalResumeAt(null);
    setTestPreviaStatus(null);
    setTestLinkPrevia(null);
    setTestPreviaPingAt(null);
    setTestPreviaLinkAt(null);
  }, []);

  // ============= TESTES (DISPARO INICIAL) =============
  const [sandboxTemplate, setSandboxTemplate] = useState("Olá {{nome_negocio}}, vi que vocês são do ramo de {{ramo_negocio}}...");
  const [sandboxPersonalizeAI, setSandboxPersonalizeAI] = useState(false);
  const [sandboxAiPrompt, setSandboxAiPrompt] = useState(DEFAULT_SANDBOX_AI_PROMPT);
  const [sandboxUseWebSearch, setSandboxUseWebSearch] = useState(false);
  const [sandboxSimulating, setSandboxSimulating] = useState(false);
  const [sandboxSimulationEnabled, setSandboxSimulationEnabled] = useState(true);

  // ============= LOGS =============
  type WebhookLogRow = WebhookLogItem;
  const [webhookLogs, setWebhookLogs] = useState<WebhookLogRow[]>([]);
  const [expandedLogs, setExpandedLogs] = useState<string[]>([]);
  const [logsFilters, setLogsFilters] = useState<LogsFilterState>({
    agentId: "all",
    channel: "all",
    event: "",
    query: "",
  });
  const [hasMoreLogs, setHasMoreLogs] = useState(false);
  const [logsNextOffset, setLogsNextOffset] = useState(0);
  const [loadingLogs, setLoadingLogs] = useState(false);
  const [loadingMoreLogs, setLoadingMoreLogs] = useState(false);
  const logsClearedAfterRef = useRef<number | null>(null);
  const logsFiltersRef = useRef<LogsFilterState>(logsFilters);
  logsFiltersRef.current = logsFilters;

  // ============= APP URL DETECTADO NO BROWSER =============
  // Evita hydration mismatch — só popula depois do mount.
  const [browserOrigin, setBrowserOrigin] = useState("");
  useEffect(() => { setBrowserOrigin(window.location.origin); }, []);
  // Carrega sessão pra saber se é admin global e se pode configurar modelos de IA (inclusive impersonando).
  useEffect(() => {
    fetch("/api/auth/session").then(r => r.json()).then(s => {
      const realNonImpersonatingAdmin = Boolean(s?.isAdmin && !s?.impersonating);
      const features = (s?.features && typeof s.features === "object" ? s.features : {}) as Record<string, unknown>;
      const sitesCloserAllowed = realNonImpersonatingAdmin || (!s?.impersonating && features.sarah_sites_closer === true);
      const proposalsAllowed = realNonImpersonatingAdmin || features.proposals === true;
      setIsAdmin(realNonImpersonatingAdmin);
      canUseSitesCloserRef.current = sitesCloserAllowed;
      setCanUseSitesCloser(sitesCloserAllowed);
      setCanUseProposals(proposalsAllowed);
      if (sitesCloserAllowed && rawFollowupStrategyRef.current) {
        setFollowupStrategy(normalizeFollowupStrategy(rawFollowupStrategyRef.current, true));
      }
      setCanConfigureAiModels(
        Boolean(
          (s as { canConfigureAiModels?: boolean } | null)?.canConfigureAiModels ??
            realNonImpersonatingAdmin,
        ),
      );
      setDefaultAiModel(s?.defaultAiModel || null);
    }).catch(() => {});
  }, []);
  const webhookBase = appUrl || browserOrigin;
  const webhookUrl = useMemo(
    () => webhookBase
      ? `${webhookBase}/api/webhooks/whatsapp?agentId=${activeAgentId || 1}`
      : `/api/webhooks/whatsapp?agentId=${activeAgentId || 1}`,
    [webhookBase, activeAgentId]
  );

  /* ====================================================================
     LOAD AGENTE — via BFF `/api/agent/settings` (sem expor segredos ao browser).
  ==================================================================== */
  type AgentBundleOptions = {
    fallback_model?: string | null;
    app_url?: string | null;
    channel_settings?: unknown;
    mirror_audio_ptt?: boolean;
    followup_strategy?: unknown;
    google_connected?: boolean;
    google_tokens?: { refresh_token?: string | null } | null;
    calendar_connected_email?: string | null;
    calendar_generate_meet?: boolean;
    calendar_send_meet_link?: boolean;
    calendar_enabled?: boolean;
    calendar_default_duration?: number | string | null;
    calendar_optional_fields?: Record<string, boolean> | null;
    calendar_auto_capture?: {
      telefone?: boolean;
      empresa?: boolean;
      necessidade?: boolean;
      necessidade_label?: string;
    } | null;
    custom_tools?: Array<{ name: string; description: string; webhook_url: string }> | null;
    message_buffer_seconds?: number | string | null;
    humanize_messages?: boolean;
    split_intensity?: number | string | null;
    typing_delay_mode?: string | null;
    typing_delay_seconds?: number | string | null;
    typing_delay_min_seconds?: number | string | null;
    typing_delay_max_seconds?: number | string | null;
    custom_goal_enabled?: boolean;
    custom_goal_text?: string | null;
    custom_goal_pause_mode?: string | null;
    custom_goal_pause_minutes?: number | string | null;
    web_search_enabled?: boolean;
    reasoning_mode?: number | null;
    thinking_budget?: number | string | null;
    max_output_tokens?: number | string | null;
    temperature?: number | string | null;
    site_preview_auto_detect?: boolean;
    sdr_enrichment_dossier_enabled?: boolean;
    sdr_enrichment_dossier_mode?: string | null;
    site_preview_confirm_before_link?: boolean;
    site_preview_eval_prompt?: string | null;
    site_preview_ping_message?: string | null;
    site_preview_eval_model?: string | null;
    site_preview_build_model?: string | null;
    autonomous_closer_mode?: string | null;
    site_preview_delivery_timing?: string | null;
    site_preview_delivery_mode?: string | null;
    closer_partner_objection_ptt_enabled?: boolean | null;
    closer_allow_direct_contract_in_chat?: boolean | null;
  };

  type AgentBundleSchedulerConfig = {
    reminders?: ReminderSpec[];
    auto_promote_kanban_after_minutes?: number;
    notify_owner?: boolean;
    pause_after_schedule_minutes?: number;
    owner_phone?: string;
    owner_summary_enabled?: boolean;
    owner_summary_prompt?: string;
    owner_summary_model?: string;
    auto_promote_from_status?: string;
    auto_promote_to_status?: string;
    auto_promote_disabled?: boolean;
  };

  type AgentBundleAgent = {
    name?: string | null;
    role?: string | null;
    personality?: string | null;
    tone?: string | null;
    main_prompt?: string | null;
    schedules?: ScheduleRow[] | null;
    target_model?: string | null;
    is_active?: boolean | null;
    is_24h?: boolean | null;
    away_message?: string | null;
    disable_groups?: boolean | null;
    transcription_method?: "auto" | "whisper" | "gemini" | "openrouter" | "disabled" | null;
    is_scheduler?: boolean | null;
    scheduler_config?: AgentBundleSchedulerConfig | null;
    lead_intelligence_enabled?: boolean | null;
    options?: AgentBundleOptions | null;
  };

  type AgentBundlePayload = {
    agent?: AgentBundleAgent | null;
    knowledge?: Array<{ id: string; title: string; content?: string }>;
    stages?: Stage[];
    vinculoInstance?: string;
    vinculoInboundMode?: PersonalInboundMode;
    publicUrl?: string;
    appUrl?: string;
  };

  const applyAgentBundle = useCallback((payload: AgentBundlePayload) => {
    const data = payload?.agent;
    const bundlePublicUrl =
      (typeof payload?.publicUrl === "string" && payload.publicUrl.trim()) ||
      (typeof payload?.appUrl === "string" && payload.appUrl.trim()) ||
      "";
    if (bundlePublicUrl) {
      setAppUrl(bundlePublicUrl);
    }

    if (data) {
      setNomeAgente(data.name || "");
      setFuncaoAgente(data.role || "");
      setPersonalidadeAgente(data.personality || "");
      setTomAgente(data.tone || "");
      setPrompt(data.main_prompt || "");
      // schedules: se DB devolver [] ou null (agente nunca configurou),
      // popula com os 7 dias defaults pra UI não ficar vazia quando o
      // usuário desligar o "24h". Sem isso a tabela some inteira.
      const loaded = Array.isArray(data.schedules) && data.schedules.length === 7
        ? data.schedules
        : DAYS.map((day) => ({ day, active: day !== "Domingo", start: "08:00", end: "18:00" }));
      setSchedules(loaded);
      setTargetModel(data.target_model || "");
      setFallbackModel(String(data.options?.fallback_model || ""));
      setIsActiveAgente(data.is_active ?? true);
      setIs24h(data.is_24h ?? false);
      setAwayMessage(data.away_message || "");
      setDisableGroups(data.disable_groups ?? true);
      setTranscriptionMethod(data.transcription_method || "auto");

      const opts = data.options || {};
      if (!bundlePublicUrl && typeof opts.app_url === "string" && opts.app_url.trim()) {
        setAppUrl(opts.app_url.trim());
      }
      setChannelSettings(normalizeAgentChannelSettings(opts.channel_settings));
      setMirrorAudioPtt(opts.mirror_audio_ptt === true);
      rawFollowupStrategyRef.current = opts.followup_strategy ?? null;
      setFollowupStrategy(
        opts.followup_strategy
          ? normalizeFollowupStrategy(opts.followup_strategy, canUseSitesCloserRef.current)
          : { ...DEFAULT_FOLLOWUP_STRATEGY },
      );
      // Segredos não retornam do BFF — campo fica vazio para digitar apenas se quiser substituir.
      setGoogleJson("");
      const connectedCal = Boolean(opts.google_connected ?? opts.google_tokens?.refresh_token);
      setIsCalendarConnected(connectedCal);
      setCalendarConnectedEmail(opts.calendar_connected_email || null);
      setCalendarGenerateMeet(opts.calendar_generate_meet ?? false);
      setCalendarSendMeetLink(opts.calendar_send_meet_link ?? false);
      setCalendarEnabled(typeof opts.calendar_enabled === "boolean" ? opts.calendar_enabled : connectedCal);
      setCalendarDefaultDuration(Number(opts.calendar_default_duration) || 30);
      setCalendarOptionalFields(opts.calendar_optional_fields || {});
      // Scheduler (lembretes + auto-promote) — reset completo ao trocar agente
      const isSched = !!data.is_scheduler;
      const schedCfg = data.scheduler_config || {};
      setIsScheduler(isSched);
      setReminders(
        Array.isArray(schedCfg.reminders)
          ? schedCfg.reminders
          : [
              { offset_minutes: 1440, message: "Oi {nome}! Lembrete: amanhã às {hora_agendamento} temos seu agendamento de {servico}. Confirma?" },
              { offset_minutes: 60, message: "Oi {nome}! Em 1h é o seu agendamento ({servico}). Te esperamos!" },
            ],
      );
      setAutoPromoteAfter(
        typeof schedCfg.auto_promote_kanban_after_minutes === "number"
          ? schedCfg.auto_promote_kanban_after_minutes
          : 30,
      );
      setNotifyOwner(!!schedCfg.notify_owner);
      setPauseAfterSchedule(
        typeof schedCfg.pause_after_schedule_minutes === "number"
          ? schedCfg.pause_after_schedule_minutes
          : 120,
      );
      setOwnerPhone(schedCfg.owner_phone || "");
      setOwnerSummaryEnabled(!!schedCfg.owner_summary_enabled);
      setOwnerSummaryPrompt(schedCfg.owner_summary_prompt || "");
      setOwnerSummaryModel(schedCfg.owner_summary_model || "");
      setAutoPromoteFrom(schedCfg.auto_promote_from_status || "");
      setAutoPromoteTo(schedCfg.auto_promote_to_status || "");
      setAutoPromoteDisabled(!!schedCfg.auto_promote_disabled);
      setCalendarAutoCapture({
        telefone:          opts.calendar_auto_capture?.telefone    ?? true,
        empresa:           opts.calendar_auto_capture?.empresa     ?? true,
        necessidade:       opts.calendar_auto_capture?.necessidade ?? true,
        necessidade_label: opts.calendar_auto_capture?.necessidade_label || "",
      });
      setCustomTools(Array.isArray(opts.custom_tools) ? opts.custom_tools : []);
      setMessageBufferSeconds(Math.min(20, Math.max(0, Number(opts.message_buffer_seconds) || 0)));
      setHumanizeMessages(opts.humanize_messages ?? false);
      setSplitIntensity(normalizeSplitIntensity(opts.split_intensity));
      setTypingDelayMode(opts.typing_delay_mode === "fixed" ? "fixed" : "random");
      setTypingDelaySeconds(Number(opts.typing_delay_seconds) || 10);
      setTypingDelayMinSeconds(Number(opts.typing_delay_min_seconds) || 5);
      setTypingDelayMaxSeconds(Number(opts.typing_delay_max_seconds) || 25);
      setCustomGoalEnabled(Boolean(opts.custom_goal_enabled));
      setCustomGoalText(typeof opts.custom_goal_text === "string" ? opts.custom_goal_text : "");
      setCustomGoalPauseMode(
        opts.custom_goal_pause_mode === "indefinite" || opts.custom_goal_pause_mode === "manual"
          ? "indefinite"
          : "timed"
      );
      setCustomGoalPauseMinutes(Math.max(1, Number(opts.custom_goal_pause_minutes) || 30));
      setWebSearchEnabled(opts.web_search_enabled ?? false);
      // Modo de raciocínio: prefere reasoning_mode (novo); retrocompat thinking_budget.
      if (opts.reasoning_mode === 0 || opts.reasoning_mode === 1 || opts.reasoning_mode === 2 || opts.reasoning_mode === 3) {
        setReasoningMode(opts.reasoning_mode);
      } else if (opts.thinking_budget !== undefined && opts.thinking_budget !== null && opts.thinking_budget !== "") {
        const tb = Number(opts.thinking_budget);
        setReasoningMode(tb === 3 ? 3 : tb < 0 ? 2 : tb > 0 ? 1 : 0);
      } else {
        setReasoningMode(0);
      }
      setMaxOutputTokens(
        opts.max_output_tokens !== undefined && opts.max_output_tokens !== null && Number(opts.max_output_tokens) > 0
          ? String(opts.max_output_tokens)
          : ""
      );
      setTemperature(
        opts.temperature !== undefined && opts.temperature !== null && opts.temperature !== "" && Number.isFinite(Number(opts.temperature))
          ? String(opts.temperature)
          : ""
      );
      // Lead Intelligence vem da coluna dedicada na tabela (não do JSONB options),
      // pra worker/automation conseguirem ler com SELECT simples.
      setLeadIntelligenceEnabled(data.lead_intelligence_enabled ?? false);

      setSitePreviewAutoDetect(opts.site_preview_auto_detect ?? false);
      setSdrEnrichmentDossierEnabled(Boolean(opts.sdr_enrichment_dossier_enabled));
      setSdrEnrichmentDossierMode(opts.sdr_enrichment_dossier_mode === "full" ? "full" : "strategic");
      setSitePreviewConfirmBeforeLink(opts.site_preview_confirm_before_link ?? true);
      setSitePreviewEvalPrompt(opts.site_preview_eval_prompt || DEFAULT_SITE_PREVIEW_EVAL_PROMPT);
      setSitePreviewPingMessage(opts.site_preview_ping_message || DEFAULT_SITE_PREVIEW_PING_MESSAGE);
      setSitePreviewEvalModel(opts.site_preview_eval_model || "");
      setSitePreviewBuildModel(opts.site_preview_build_model || "");
      setAutonomousCloserMode(
        opts.autonomous_closer_mode === "sites_method" || opts.autonomous_closer_mode === "proposal_generic"
          ? opts.autonomous_closer_mode
          : "off",
      );
      setSitePreviewDeliveryTiming(
        opts.site_preview_delivery_timing === "immediate" ||
        opts.site_preview_delivery_timing === "next_day" ||
        opts.site_preview_delivery_timing === "d_plus_2"
          ? opts.site_preview_delivery_timing
          : "same_day_afternoon",
      );
      setSitePreviewDeliveryMode(
        opts.site_preview_delivery_mode === "direct_link" ? "direct_link" : "ping_confirm",
      );
      setCloserPartnerObjectionPttEnabled(Boolean(opts.closer_partner_objection_ptt_enabled));
      setCloserAllowDirectContractInChat(Boolean(opts.closer_allow_direct_contract_in_chat));
    }
    setKnowledge(Array.isArray(payload?.knowledge) ? payload.knowledge : []);
    setVinculoInstance(payload?.vinculoInstance || "");
    setVinculoInboundMode(
      payload?.vinculoInboundMode === "personal_leads_only" ? "personal_leads_only" : "open",
    );
    setStages(Array.isArray(payload?.stages) ? payload.stages : []);

    // Reset de rascunhos e estado efêmero do simulador ao trocar de agente
    setEditKId(null);
    setEditKTitle("");
    setEditKContent("");
    setShowNovoK(false);
    setNovoKTitle("");
    setNovoKContent("");
    setShowNovoStage(false);
    setNovoStageTitle("");
    setNovoStagePrompt("");
    setDirtyStageIds([]);

    if (testBufferTimerRef.current) {
      clearTimeout(testBufferTimerRef.current);
      testBufferTimerRef.current = null;
    }
    if (testBufferIntervalRef.current) {
      clearInterval(testBufferIntervalRef.current);
      testBufferIntervalRef.current = null;
    }
    testMessageBufferRef.current = [];
    testHistoryBeforeQueueRef.current = null;
    setTestBufferRemaining(0);
    setTestQueuedCount(0);
    setTestVariables({});
    setTestStageIndex(0);
    setTestSkippedStages([]);
    setTestCustomGoalPaused(false);
    setTestCustomGoalPauseMode(null);
    setTestCustomGoalPauseMinutes(null);
    setTestCustomGoalResumeAt(null);
    setTestPreviaStatus(null);
    setTestLinkPrevia(null);
    setTestPreviaPingAt(null);
    setTestPreviaLinkAt(null);
  }, []);

  const persistChannelSettingsNow = useCallback(
    async (agentIdToSave: number, settingsToSave: AgentChannelSettings): Promise<boolean> => {
      if (!agentIdToSave) return false;
      setSavingChannels(true);
      try {
        const res = await fetch("/api/agent/settings", {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            agent_id: agentIdToSave,
            section: "channel_settings",
            channel_settings: settingsToSave,
          }),
        });
        const data = await res.json().catch(() => null);
        if (!res.ok || data?.success === false) {
          toast.error(data?.error || "Não foi possível salvar os canais deste agente.");
          return false;
        }
        return true;
      } catch {
        toast.error("Erro de rede ao salvar configurações de canal.");
        return false;
      } finally {
        setSavingChannels(false);
      }
    },
    [],
  );

  const flushPendingChannelSave = useCallback(async () => {
    if (channelSaveTimerRef.current) {
      clearTimeout(channelSaveTimerRef.current);
      channelSaveTimerRef.current = null;
    }
    const pending = pendingChannelSaveRef.current;
    if (!pending) return true;
    pendingChannelSaveRef.current = null;
    return persistChannelSettingsNow(pending.agentId, pending.settings);
  }, [persistChannelSettingsNow]);

  const handleChannelSettingsChange = useCallback(
    (next: AgentChannelSettings, immediate = false) => {
      setChannelSettings(next);
      if (!activeAgentId) return;
      pendingChannelSaveRef.current = { agentId: activeAgentId, settings: next };
      if (channelSaveTimerRef.current) {
        clearTimeout(channelSaveTimerRef.current);
        channelSaveTimerRef.current = null;
      }
      if (immediate) {
        void flushPendingChannelSave();
      } else {
        channelSaveTimerRef.current = setTimeout(() => {
          void flushPendingChannelSave();
        }, 450);
      }
    },
    [activeAgentId, flushPendingChannelSave],
  );

  const handleChannelSettingsImmediate = useCallback(
    async (next: AgentChannelSettings): Promise<boolean> => {
      const previous = channelSettings;
      setChannelSettings(next);
      if (channelSaveTimerRef.current) {
        clearTimeout(channelSaveTimerRef.current);
        channelSaveTimerRef.current = null;
      }
      pendingChannelSaveRef.current = null;
      const ok = await persistChannelSettingsNow(activeAgentId, next);
      if (!ok) {
        setChannelSettings(previous);
      }
      return ok;
    },
    [activeAgentId, channelSettings, persistChannelSettingsNow],
  );

  useEffect(() => {
    return () => {
      if (pendingChannelSaveRef.current) {
        void flushPendingChannelSave();
      }
    };
  }, [flushPendingChannelSave]);

  const savePublicUrl = useCallback(async (urlValue: string): Promise<boolean> => {
    setSavingPublicUrl(true);
    try {
      const res = await fetch("/api/config/ngrok", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ url: urlValue.trim() }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok || data?.success === false) {
        toast.error(data?.error || "Não foi possível salvar a URL pública.");
        return false;
      }
      const nextUrl = typeof data?.url === "string" ? data.url : urlValue.trim();
      setAppUrl(nextUrl);
      if (typeof window !== "undefined") {
        window.dispatchEvent(new CustomEvent("public-url-changed", { detail: { url: nextUrl } }));
      }
      toast.success("URL pública salva em app_settings.public_url!");
      return true;
    } catch {
      toast.error("Erro de rede ao salvar a URL pública.");
      return false;
    } finally {
      setSavingPublicUrl(false);
    }
  }, []);

  const buildLogsQuery = useCallback((filters: LogsFilterState, offset = 0, limit = 30) => {
    const params = new URLSearchParams({
      logs_only: "1",
      limit: String(limit),
      offset: String(offset),
    });
    if (filters.agentId && filters.agentId !== "all") params.set("agent_id", filters.agentId);
    if (filters.channel && filters.channel !== "all") params.set("channel", filters.channel);
    if (filters.event.trim()) params.set("event", filters.event.trim());
    if (filters.query.trim()) params.set("q", filters.query.trim());
    return `/api/agent/settings?${params.toString()}`;
  }, []);

  const fetchFilteredLogs = useCallback(
    async (opts?: { offset?: number; append?: boolean; filters?: LogsFilterState; resetCleared?: boolean }) => {
      const activeFilters = opts?.filters ?? logsFiltersRef.current;
      const offset = opts?.offset ?? 0;
      const append = opts?.append === true;
      if (opts?.resetCleared) logsClearedAfterRef.current = null;

      if (append) setLoadingMoreLogs(true);
      else setLoadingLogs(true);

      try {
        const res = await fetch(buildLogsQuery(activeFilters, offset, 30), { cache: "no-store" });
        const d = await res.json().catch(() => null);
        if (!res.ok || !d?.success || !Array.isArray(d.webhookLogs)) return;

        const clearedAfter = logsClearedAfterRef.current;
        const incomingRows = (d.webhookLogs as WebhookLogRow[]).filter((row) => {
          if (!clearedAfter) return true;
          const ms = row.created_at ? new Date(row.created_at).getTime() : 0;
          return Number.isFinite(ms) && ms > clearedAfter;
        });

        setHasMoreLogs(Boolean(d.hasMore));
        setLogsNextOffset(Number(d.nextOffset ?? offset + incomingRows.length));

        if (append) {
          setWebhookLogs((prev) => {
            const seen = new Set(prev.map((p) => (p.id != null ? String(p.id) : `${p.created_at}-${p.event}`)));
            const fresh = incomingRows.filter(
              (r) => !seen.has(r.id != null ? String(r.id) : `${r.created_at}-${r.event}`),
            );
            return [...prev, ...fresh];
          });
        } else {
          setWebhookLogs(incomingRows);
        }
      } catch {
        // Silencioso em polling/erro transitório
      } finally {
        setLoadingLogs(false);
        setLoadingMoreLogs(false);
      }
    },
    [buildLogsQuery],
  );

  const loadAgent = useCallback(async (id: number) => {
    const targetClientId = clientId;
    if (!targetClientId) return;
    const seq = ++loadAgentSeqRef.current;
    await flushPendingChannelSave();
    setLoadingConfig(true);
    try {
      const res = await fetch(`/api/agent/settings?agent_id=${id}`, { cache: "no-store" });
      if (!res.ok || seq !== loadAgentSeqRef.current) {
        if (!res.ok && seq === loadAgentSeqRef.current) {
          toast.error("Não foi possível carregar os dados do agente.");
        }
        return;
      }
      const payload = await res.json();
      if (seq !== loadAgentSeqRef.current) return;
      setConfirmedSandboxScope({ clientId: targetClientId, agentId: id });
      applyAgentBundle(payload);
    } catch {
      if (seq === loadAgentSeqRef.current) {
        toast.error("Erro de rede ao carregar agente.");
      }
    } finally {
      if (seq === loadAgentSeqRef.current) {
        setLoadingConfig(false);
      }
    }
  }, [clientId, applyAgentBundle, flushPendingChannelSave]);

  /* ====================================================================
     VINCULAR / DESVINCULAR INSTÂNCIA WHATSAPP — com checagem de conflito via BFF.
  ==================================================================== */
  const saveVinculoInstant = useCallback(async (instanceName: string) => {
    if (!activeAgentId) return;
    setSavingVinculo(true);
    try {
      const sendBind = (force: boolean) =>
        fetch("/api/agent/settings", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "bind_instance",
            agent_id: activeAgentId,
            instance_name: instanceName,
            channel_family: "whatsapp",
            force,
          }),
        });

      let res = await sendBind(false);
      let data = await res.json().catch(() => null);

      if (res.status === 409 && data?.conflict && instanceName) {
        const existingAgentId = Number(data.existing_agent_id);
        const otherAgent = agentsList.find((a) => a.id === existingAgentId);
        const otherName = otherAgent?.name ? `${otherAgent.name} (ID ${existingAgentId})` : `agente ID ${existingAgentId}`;
        const ok = await confirmAction({
          title: "Transferir instância WhatsApp",
          description:
            `A instância "${instanceName}" já está vinculada ao ${otherName}.\n\n` +
            `Vincular ela a este agente vai TIRAR essa instância do outro agente — ` +
            `o outro agente ficará sem instância e parará de receber mensagens.\n\n` +
            `Quer continuar?`,
          confirmLabel: "Transferir",
          variant: "destructive",
        });
        if (!ok) {
          const curRes = await fetch(`/api/agent/settings?agent_id=${activeAgentId}`, { cache: "no-store" });
          const curData = await curRes.json().catch(() => null);
          setVinculoInstance(curData?.vinculoInstance || "");
          return;
        }
        res = await sendBind(true);
        data = await res.json().catch(() => null);
      }

      if (!res.ok) {
        throw new Error(data?.error || "Erro ao atualizar vínculo da instância");
      }

      if (!instanceName) {
        setVinculoInboundMode("open");
      } else if (data?.vinculoInboundMode === "personal_leads_only" || data?.vinculoInboundMode === "open") {
        setVinculoInboundMode(data.vinculoInboundMode);
      } else {
        const curRes = await fetch(`/api/agent/settings?agent_id=${activeAgentId}`, { cache: "no-store" }).catch(() => null);
        const curData = curRes ? await curRes.json().catch(() => null) : null;
        if (curData?.vinculoInboundMode === "personal_leads_only" || curData?.vinculoInboundMode === "open") {
          setVinculoInboundMode(curData.vinculoInboundMode);
        } else {
          setVinculoInboundMode("open");
        }
      }

      toast.success(
        instanceName
          ? `Instância WhatsApp "${instanceName}" vinculada ao agente.`
          : "Instância WhatsApp desvinculada deste agente.",
      );
    } catch (err) {
      const curRes = await fetch(`/api/agent/settings?agent_id=${activeAgentId}`, { cache: "no-store" }).catch(() => null);
      const curData = curRes ? await curRes.json().catch(() => null) : null;
      if (curData && typeof curData.vinculoInstance === "string") {
        setVinculoInstance(curData.vinculoInstance);
      }
      toast.error("Erro ao atualizar instância: " + (err as Error).message);
    } finally {
      setSavingVinculo(false);
    }
  }, [activeAgentId, agentsList]);

  const handleChangeVinculoInboundMode = useCallback(
    async (nextMode: PersonalInboundMode) => {
      if (!vinculoInstance) return;
      const previous = vinculoInboundMode;
      setVinculoInboundMode(nextMode);
      setSavingVinculoMode(true);
      try {
        const res = await fetch("/api/instances", {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            instance_name: vinculoInstance,
            inbound_mode: nextMode,
          }),
        });
        const data = await res.json().catch(() => null);
        if (!res.ok || data?.ok === false) {
          setVinculoInboundMode(previous);
          const msg = data?.error || "Não foi possível alterar o modo da instância.";
          toast.error(msg);
          throw new Error(msg);
        }
        toast.success(
          nextMode === "personal_leads_only"
            ? "Modo número pessoal ativado nesta instância."
            : "Atendimento aberto ativado nesta instância.",
        );
      } catch (err) {
        setVinculoInboundMode(previous);
        if (err instanceof Error && err.message) {
          throw err;
        }
        const msg = "Erro de rede ao alterar o modo da instância.";
        toast.error(msg);
        throw new Error(msg);
      } finally {
        setSavingVinculoMode(false);
      }
    },
    [vinculoInstance, vinculoInboundMode],
  );

  // Remove chaves legadas sem escopo de conta para impedir vazamento entre perfis no mesmo navegador.
  useEffect(() => {
    if (typeof window === "undefined") return;
    purgeLegacyUnscopedSandboxKeys(window.localStorage);
  }, []);

  /* ====================================================================
     EFFECTS de boot — corre a cada troca de conta (clientId).
  ==================================================================== */
  useEffect(() => {
    resetVolatileSandboxState();
    setConfirmedSandboxScope(null);
    loadedSandboxScopeRef.current = null;
    testMessagesStateRef.current = [];
    setTestMessages([]);
    setPreviewLeads([]);
    setPreviewSelectedLeadId(null);
    setPreviewLeadQuery("");
    setPreviewSample(DEFAULT_PREVIEW_SAMPLE);

    if (!clientId) return;

    let bootCancelled = false;
    const saved = localStorage.getItem(`sdr_active_agent_id_${clientId}`);
    const parsedSaved = saved ? Number(saved) : NaN;
    const savedAgentId =
      Number.isSafeInteger(parsedSaved) && parsedSaved > 0 ? parsedSaved : null;
    if (savedAgentId) setActiveAgentId(savedAgentId);

    (async () => {
      setLoadingConfig(true);
      try {
        const bootUrl = savedAgentId
          ? `/api/agent/settings?include_boot=1&agent_id=${savedAgentId}`
          : "/api/agent/settings?include_boot=1";
        const bootRes = await fetch(bootUrl, { cache: "no-store" });
        if (bootCancelled) return;
        if (bootRes.ok) {
          const boot = await bootRes.json();
          if (bootCancelled) return;
          const bootPublicUrl =
            (typeof boot.publicUrl === "string" && boot.publicUrl.trim()) ||
            (typeof boot.appUrl === "string" && boot.appUrl.trim()) ||
            "";
          if (bootPublicUrl) setAppUrl(bootPublicUrl);
          if (Array.isArray(boot.agents) && boot.agents.length > 0) {
            setAgentsList(boot.agents);
            const resolvedAgentId = Number(boot.selectedAgentId || boot.agents[0]?.id || 0);
            if (resolvedAgentId > 0) {
              setActiveAgentId(resolvedAgentId);
              setConfirmedSandboxScope({ clientId, agentId: resolvedAgentId });
            }
            applyAgentBundle(boot);
          } else {
            setAgentsList([]);
            setConfirmedSandboxScope(null);
          }
          if (Array.isArray(boot.instances)) {
            setAllInstances(boot.instances);
          }
          if (Array.isArray(boot.webhookLogs)) {
            setWebhookLogs(boot.webhookLogs);
            setHasMoreLogs(Boolean(boot.hasMoreLogs));
            setLogsNextOffset(boot.webhookLogs.length);
          }
        }
      } catch (err) {
        console.error("[AGENTE] Erro no boot:", err);
      } finally {
        if (!bootCancelled) setLoadingConfig(false);
      }

      // Instâncias da Evolution API (caso tenha alguma que o banco não conhece ainda)
      // O endpoint /api/whatsapp já filtra por client_id no backend.
      fetch("/api/whatsapp")
        .then((r) => r.json())
        .then((data) => {
          if (bootCancelled || !data.instances) return;
          const evoNames = data.instances
            .map((i: { instanceName?: string; instance_name?: string }) => i.instanceName || i.instance_name)
            .filter(Boolean) as string[];

          setAllInstances((prev) => {
            const next = Array.from(new Set([...prev, ...evoNames]));
            return next.length === prev.length ? prev : next;
          });
        })
        .catch(console.error);
    })();

    fetch("/api/ai-models").then((r) => r.json()).then((data) => {
      if (!bootCancelled && data.success && data.models) setModelOptions(data.models);
    }).catch(() => {});

    let unsubscribeStream = () => {};
    try {
      unsubscribeStream = subscribeTenantStream({
        topics: ["webhook_logs"],
        enabled: Boolean(clientId),
        onEvent: (ev) => {
          const rec = ev.record;
          if (!rec) return;
          const incoming: WebhookLogRow = {
            id: typeof rec.id === "string" || typeof rec.id === "number" ? rec.id : undefined,
            created_at: String(rec.created_at || ev.ts),
            event: String(rec.event || ev.eventType || "WEBHOOK"),
            instance_name: String(rec.instance_name || ""),
            payload: rec.payload ?? rec,
          };
          const clearedAfter = logsClearedAfterRef.current;
          if (clearedAfter) {
            const ms = new Date(incoming.created_at).getTime();
            if (Number.isFinite(ms) && ms <= clearedAfter) return;
          }
          const f = logsFiltersRef.current;
          if (f.channel === "instagram") {
            const instLow = incoming.instance_name.toLowerCase();
            if (!instLow.startsWith("ig:") && !instLow.includes("instagram")) return;
          } else if (f.channel === "whatsapp") {
            const instLow = incoming.instance_name.toLowerCase();
            if (instLow.startsWith("ig:") || instLow.includes("instagram")) return;
          }
          if (f.event.trim() && !incoming.event.toLowerCase().includes(f.event.trim().toLowerCase())) {
            return;
          }
          if (f.query.trim()) {
            const haystack = `${incoming.event} ${incoming.instance_name} ${JSON.stringify(incoming.payload ?? "")}`.toLowerCase();
            if (!haystack.includes(f.query.trim().toLowerCase())) return;
          }
          setWebhookLogs((prev) => mergeRealtimeLog(prev, incoming, 100, "prepend"));
        },
      });
    } catch {
      unsubscribeStream = () => {};
    }

    // Fallback de polling suave caso o stream SSE oscile.
    const pollLogs = setInterval(() => {
      if (document.hidden) return;
      void fetchFilteredLogs({ offset: 0, append: false });
    }, 12_000);

    return () => {
      bootCancelled = true;
      clearInterval(pollLogs);
      unsubscribeStream();
      resetVolatileSandboxState();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [clientId, resetVolatileSandboxState]);

  const confirmedScopeKey = useMemo(() => {
    if (
      !clientId ||
      !confirmedSandboxScope ||
      confirmedSandboxScope.clientId !== clientId ||
      confirmedSandboxScope.agentId !== activeAgentId
    ) {
      return null;
    }
    return buildSandboxScopeKey(clientId, activeAgentId);
  }, [clientId, confirmedSandboxScope, activeAgentId]);

  // Persiste agente selecionado entre sessões somente após o agente ser confirmado no tenant atual
  useEffect(() => {
    if (confirmedScopeKey && activeAgentId && clientId) {
      localStorage.setItem(`sdr_active_agent_id_${clientId}`, activeAgentId.toString());
    }
  }, [confirmedScopeKey, activeAgentId, clientId]);

  // Sandbox de testes: carrega histórico isolado por (clientId, agentId) e reseta estado volátil ao trocar
  useEffect(() => {
    resetVolatileSandboxState();
    loadedSandboxScopeRef.current = null;
    if (!confirmedScopeKey || !clientId || !activeAgentId) {
      testMessagesStateRef.current = [];
      setTestMessages([]);
      return;
    }
    const safeList =
      typeof window !== "undefined"
        ? readSandboxMessages(window.localStorage, clientId, activeAgentId)
        : [];
    testMessagesStateRef.current = safeList;
    setTestMessages(safeList);
    loadedSandboxScopeRef.current = confirmedScopeKey;
  }, [confirmedScopeKey, clientId, activeAgentId, resetVolatileSandboxState]);

  useEffect(() => {
    testMessagesStateRef.current = testMessages;
    if (!confirmedScopeKey || !clientId || !activeAgentId) return;
    if (loadedSandboxScopeRef.current !== confirmedScopeKey) return;
    if (typeof window !== "undefined") {
      writeSandboxMessages(window.localStorage, clientId, activeAgentId, testMessages);
    }
  }, [testMessages, confirmedScopeKey, clientId, activeAgentId]);

  // Recarrega logs filtrados quando o usuário altera filtros na aba Logs
  const logsFilterMountedRef = useRef(false);
  useEffect(() => {
    if (!logsFilterMountedRef.current) {
      logsFilterMountedRef.current = true;
      return;
    }
    const timer = setTimeout(() => {
      void fetchFilteredLogs({ offset: 0, append: false, filters: logsFilters });
    }, 250);
    return () => clearTimeout(timer);
  }, [logsFilters, fetchFilteredLogs]);

  // URL pública (ngrok ou VPS) — fonte única lida do widget global no header
  useEffect(() => {
    let cancelled = false;
    fetch("/api/config/ngrok", { cache: "no-store" })
      .then((r) => r.json())
      .then((data) => {
        if (!cancelled && data?.url) setAppUrl((prev) => prev || data.url);
      })
      .catch(() => {});

    const handler = (e: Event) => {
      const detail = (e as CustomEvent).detail;
      if (detail?.url) setAppUrl(detail.url);
    };
    window.addEventListener("public-url-changed", handler);
    return () => {
      cancelled = true;
      window.removeEventListener("public-url-changed", handler);
    };
  }, [clientId, loadAgent]);

  /* ====================================================================
     SAVE handlers — todos chamam PATCH /api/agent/settings (BFF seguro).
  ==================================================================== */
  const saveIdentity = async (silent = false) => {
    if (!activeAgentId) return false;
    if (channelSaveTimerRef.current) {
      clearTimeout(channelSaveTimerRef.current);
      channelSaveTimerRef.current = null;
    }
    pendingChannelSaveRef.current = null;
    setSavingConfig(true);
    try {
      const clampedBuffer = Math.min(20, Math.max(0, Number(messageBufferSeconds) || 0));
      const res = await fetch("/api/agent/settings", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          agent_id: activeAgentId,
          section: "identity",
          name: nomeAgente,
          role: funcaoAgente,
          personality: personalidadeAgente,
          tone: tomAgente,
          target_model: targetModel,
          lead_intelligence_enabled: leadIntelligenceEnabled,
          options: {
            app_url: appUrl,
            channel_settings: channelSettings,
            message_buffer_seconds: clampedBuffer,
            humanize_messages: humanizeMessages,
            split_intensity: splitIntensity,
            typing_delay_mode: typingDelayMode,
            typing_delay_seconds: typingDelaySeconds,
            typing_delay_min_seconds: typingDelayMinSeconds,
            typing_delay_max_seconds: typingDelayMaxSeconds,
            custom_goal_enabled: customGoalEnabled,
            custom_goal_text: customGoalText,
            custom_goal_pause_mode: customGoalPauseMode,
            custom_goal_pause_minutes: customGoalPauseMinutes,
            web_search_enabled: webSearchEnabled,
            reasoning_mode: reasoningMode,
            thinking_budget: reasoningMode,
            max_output_tokens: maxOutputTokens.trim() && Number(maxOutputTokens) > 0
              ? Math.min(8192, Math.max(50, Math.floor(Number(maxOutputTokens))))
              : undefined,
            temperature: temperature.trim() !== "" && Number.isFinite(Number(temperature))
              ? Math.min(2, Math.max(0, Number(temperature)))
              : undefined,
            custom_tools: customTools.filter((t) => t.name.trim() && t.webhook_url.trim()),
            site_preview_auto_detect: sitePreviewAutoDetect,
            sdr_enrichment_dossier_enabled: sdrEnrichmentDossierEnabled,
            sdr_enrichment_dossier_mode: sdrEnrichmentDossierEnabled ? sdrEnrichmentDossierMode : "off",
            site_preview_confirm_before_link: sitePreviewConfirmBeforeLink,
            site_preview_eval_prompt: sitePreviewEvalPrompt,
            site_preview_ping_message: sitePreviewPingMessage,
            site_preview_eval_model: sitePreviewEvalModel,
            site_preview_build_model: sitePreviewBuildModel,
            ...(isAdmin || canUseSitesCloser || canUseProposals
              ? { autonomous_closer_mode: autonomousCloserMode }
              : {}),
            ...(isAdmin || canUseSitesCloser
              ? {
                  site_preview_delivery_timing: sitePreviewDeliveryTiming,
                  site_preview_delivery_mode: sitePreviewDeliveryMode,
                  closer_partner_objection_ptt_enabled: closerPartnerObjectionPttEnabled,
                  closer_allow_direct_contract_in_chat: closerAllowDirectContractInChat,
                }
              : {}),
            fallback_model: fallbackModel,
          },
        }),
      });
      const json = await res.json().catch(() => null);
      if (!res.ok) {
        if (!silent) toast.error("Erro: " + (json?.error || "falha ao salvar"));
        return false;
      }
      if (!silent) toast.success("Identidade salva!");
      return true;
    } catch {
      if (!silent) toast.error("Erro de rede ao salvar identidade.");
      return false;
    } finally {
      setSavingConfig(false);
    }
  };

  const savePrompt = async (silent = false) => {
    if (!activeAgentId) return false;
    setSavingConfig(true);
    try {
      const res = await fetch("/api/agent/settings", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          agent_id: activeAgentId,
          section: "prompt",
          main_prompt: prompt,
        }),
      });
      const json = await res.json().catch(() => null);
      if (!res.ok) {
        if (!silent) toast.error("Erro: " + (json?.error || "falha ao salvar"));
        return false;
      }
      if (!silent) toast.success("Prompt salvo!");
      return true;
    } catch {
      if (!silent) toast.error("Erro de rede ao salvar prompt.");
      return false;
    } finally {
      setSavingConfig(false);
    }
  };

  const saveSchedules = async () => {
    if (!activeAgentId) return false;
    setSavingConfig(true);
    try {
      const [res, fupRes, closerSaved] = await Promise.all([
        fetch("/api/agent/settings", {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            agent_id: activeAgentId,
            section: "schedules",
            schedules,
            is_24h: is24h,
            away_message: awayMessage,
            disable_groups: disableGroups,
            transcription_method: transcriptionMethod,
          }),
        }),
        fetch("/api/agent/followup-preview", {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            agent_id: activeAgentId,
            followup_strategy: followupStrategy,
            mirror_audio_ptt: mirrorAudioPtt,
          }),
        }),
        isAdmin || canUseSitesCloser || canUseProposals
          ? saveIdentity(true)
          : Promise.resolve(true),
      ]);
      const json = await res.json().catch(() => null);
      const fupJson = await fupRes.json().catch(() => null);
      if (!res.ok) {
        toast.error("Erro: " + (json?.error || "falha ao salvar"));
        return false;
      }
      if (!fupRes.ok) {
        toast.error("Erro ao salvar follow-up/áudio: " + (fupJson?.error || "falha ao salvar"));
        return false;
      }
      if (closerSaved === false) return false;
      toast.success("Configurações salvas!");
      return true;
    } catch {
      toast.error("Erro de rede ao salvar configurações.");
      return false;
    } finally {
      setSavingConfig(false);
    }
  };

  const handleSitePreviewDeliveryModeChange = (nextMode: SitePreviewDeliveryMode) => {
    setSitePreviewDeliveryMode(nextMode);
    setSitePreviewConfirmBeforeLink(nextMode === "ping_confirm");
  };

  const applyCompleteSarahSetup = async () => {
    if (!activeAgentId || !(isAdmin || canUseSitesCloser)) return;
    const nextName =
      nomeAgente.trim() && !/^(agente\s*sdr|novo\s*agente)$/i.test(nomeAgente.trim())
        ? nomeAgente.trim()
        : "Sarah";
    const nextRole = "Consultora especialista em posicionamento no Google e páginas de conversão";
    const nextPersonality = "Simpática, leve, consultiva e objetiva. Escreve como humana no WhatsApp sem tom de telemarketing.";
    const nextTone = "Humanizado, consultivo e direto (1 a 2 parágrafos curtos, sem asteriscos)";
    const nextPrompt = SARAH_AUTONOMOUS_CLOSER_PROMPT;
    const nextStrategy: IntelligentFollowupStrategyConfig = {
      ...SITES_CLOSER_AULA_FOLLOWUP_STRATEGY,
      enabled: true,
    };
    const nextSchedules =
      Array.isArray(schedules) && schedules.length === 7
        ? schedules
        : DAYS.map((day) => ({
            day,
            active: day !== "Domingo",
            start: "08:30",
            end: day === "Sábado" ? "13:00" : "19:30",
          }));

    setNomeAgente(nextName);
    setFuncaoAgente(nextRole);
    setPersonalidadeAgente(nextPersonality);
    setTomAgente(nextTone);
    setPrompt(nextPrompt);
    setAutonomousCloserMode("sites_method");
    setSitePreviewAutoDetect(true);
    setSdrEnrichmentDossierEnabled(true);
    setSdrEnrichmentDossierMode("strategic");
    setSitePreviewDeliveryMode("ping_confirm");
    setSitePreviewConfirmBeforeLink(true);
    setCloserPartnerObjectionPttEnabled(true);
    setCloserAllowDirectContractInChat(false);
    setHumanizeMessages(true);
    setMessageBufferSeconds(12);
    setSplitIntensity(3);
    setMaxOutputTokens("");
    setTranscriptionMethod("auto");
    setMirrorAudioPtt(false);
    setCalendarDefaultDuration(15);
    setCalendarGenerateMeet(true);
    setCalendarSendMeetLink(true);
    setFollowupStrategy(nextStrategy);
    setSchedules(nextSchedules);

    setSavingConfig(true);
    try {
      const [idRes, promptRes, schedRes, fupRes, calRes] = await Promise.all([
        fetch("/api/agent/settings", {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            agent_id: activeAgentId,
            section: "identity",
            name: nextName,
            role: nextRole,
            personality: nextPersonality,
            tone: nextTone,
            target_model: targetModel,
            lead_intelligence_enabled: leadIntelligenceEnabled,
            options: {
              app_url: appUrl,
              channel_settings: channelSettings,
              message_buffer_seconds: 12,
              humanize_messages: true,
              split_intensity: 3,
              typing_delay_mode: typingDelayMode,
              typing_delay_seconds: typingDelaySeconds,
              typing_delay_min_seconds: typingDelayMinSeconds,
              typing_delay_max_seconds: typingDelayMaxSeconds,
              custom_goal_enabled: customGoalEnabled,
              custom_goal_text: customGoalText,
              custom_goal_pause_mode: customGoalPauseMode,
              custom_goal_pause_minutes: customGoalPauseMinutes,
              web_search_enabled: webSearchEnabled,
              reasoning_mode: reasoningMode,
              thinking_budget: reasoningMode,
              max_output_tokens: null,
              temperature:
                temperature.trim() !== "" && Number.isFinite(Number(temperature))
                  ? Math.min(2, Math.max(0, Number(temperature)))
                  : undefined,
              custom_tools: customTools.filter((t) => t.name.trim() && t.webhook_url.trim()),
              site_preview_auto_detect: true,
              sdr_enrichment_dossier_enabled: true,
              sdr_enrichment_dossier_mode: "strategic",
              site_preview_confirm_before_link: true,
              site_preview_eval_prompt: sitePreviewEvalPrompt,
              site_preview_ping_message: sitePreviewPingMessage,
              site_preview_eval_model: sitePreviewEvalModel,
              site_preview_build_model: sitePreviewBuildModel,
              autonomous_closer_mode: "sites_method",
              site_preview_delivery_timing: sitePreviewDeliveryTiming,
              site_preview_delivery_mode: "ping_confirm",
              closer_partner_objection_ptt_enabled: true,
              closer_allow_direct_contract_in_chat: false,
              fallback_model: fallbackModel,
            },
          }),
        }),
        fetch("/api/agent/settings", {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            agent_id: activeAgentId,
            section: "prompt",
            main_prompt: nextPrompt,
          }),
        }),
        fetch("/api/agent/settings", {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            agent_id: activeAgentId,
            section: "schedules",
            schedules: nextSchedules,
            is_24h: is24h,
            away_message: awayMessage,
            disable_groups: disableGroups,
            transcription_method: "auto",
          }),
        }),
        fetch("/api/agent/followup-preview", {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            agent_id: activeAgentId,
            followup_strategy: nextStrategy,
            mirror_audio_ptt: false,
          }),
        }),
        fetch("/api/agent/settings", {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            agent_id: activeAgentId,
            section: "calendar",
            is_scheduler: isScheduler,
            options: {
              calendar_enabled: calendarEnabled,
              calendar_generate_meet: true,
              calendar_send_meet_link: true,
              calendar_default_duration: 15,
              calendar_optional_fields: calendarOptionalFields,
              calendar_auto_capture: calendarAutoCapture,
            },
          }),
        }),
      ]);
      if (!idRes.ok || !promptRes.ok || !schedRes.ok || !fupRes.ok || !calRes.ok) {
        toast.error("Alguns blocos do Setup Sarah falharam ao salvar. Verifique e tente novamente.");
        return;
      }
      toast.success("Setup operacional completo da Sarah (Prompt + Closer + Prévia + Agenda 15m + Follow-up) aplicado e salvo!");
    } catch {
      toast.error("Erro de rede ao aplicar Setup Sarah.");
    } finally {
      setSavingConfig(false);
    }
  };

  const saveCalendarConfig = async (silent = false) => {
    if (!activeAgentId) return false;
    setSavingConfig(true);
    try {
      const res = await fetch("/api/agent/settings", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          agent_id: activeAgentId,
          section: "calendar",
          is_scheduler: isScheduler,
          options: {
            ...(googleJson.trim() ? { google_credentials: googleJson } : {}),
            calendar_enabled: calendarEnabled,
            calendar_generate_meet: calendarGenerateMeet,
            calendar_send_meet_link: calendarSendMeetLink,
            calendar_default_duration: calendarDefaultDuration,
            calendar_optional_fields: calendarOptionalFields,
            calendar_auto_capture: calendarAutoCapture,
          },
          scheduler_config: {
            calendar_id: "primary",
            default_duration_minutes: calendarDefaultDuration,
            reminders,
            auto_promote_kanban_after_minutes: autoPromoteAfter,
            notify_owner: notifyOwner,
            owner_phone: ownerPhone || null,
            owner_summary_enabled: ownerSummaryEnabled,
            owner_summary_prompt: ownerSummaryPrompt || "",
            owner_summary_model: ownerSummaryModel || null,
            auto_promote_from_status: autoPromoteFrom || "",
            auto_promote_to_status: autoPromoteTo || "",
            auto_promote_disabled: !!autoPromoteDisabled,
            pause_after_schedule_minutes: Number(pauseAfterSchedule) || 0,
          },
        }),
      });
      const json = await res.json().catch(() => null);
      if (!res.ok) {
        if (!silent) toast.error("Erro: " + (json?.error || "falha ao salvar"));
        return false;
      }
      if (!silent) toast.success("Agenda salva!");
      return true;
    } catch {
      if (!silent) toast.error("Erro de rede ao salvar agenda.");
      return false;
    } finally {
      setSavingConfig(false);
    }
  };

  // Conecta via 1 clique com as credenciais centrais da plataforma,
  // ou salva credenciais customizadas se preenchidas no campo avançado.
  const [testingGoogle, setTestingGoogle] = useState(false);
  const testGoogleConnection = async () => {
    if (!activeAgentId) return;
    setTestingGoogle(true);
    try {
      const out = await openGoogleCalendarOAuth({
        agentId: activeAgentId,
        applyAllAgents: agentsList.length > 1 ? applyCalendarAllAgents : false,
        returnTo: "/agente",
        googleCredentialsJson: googleJson.trim() ? googleJson.trim() : undefined,
      });
      if (!out.ok) {
        toast.error("Não foi possível iniciar a conexão: " + (out.error || "erro desconhecido"));
        return;
      }
      if (out.mode === "popup") {
        toast.info("Conclua a autorização na janela do Google para ativar agenda e MCP.");
      }
    } catch {
      toast.error("Erro de rede ao iniciar conexão com o Google Calendar.");
    } finally {
      setTestingGoogle(false);
    }
  };

  const disconnectGoogle = async () => {
    if (!activeAgentId) return;
    const ok = await confirmAction({
      title: "Desconectar Google Calendar",
      description: "Deseja realmente desconectar a conta do Google Calendar deste agente?",
      confirmLabel: "Desconectar",
      variant: "destructive",
    });
    if (!ok) return;
    try {
      const r = await fetch("/api/calendario/connect-google", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ agent_id: activeAgentId, action: "disconnect" }),
      });
      const d = await r.json();
      if (!d.ok) throw new Error(d.error || "Erro ao desconectar");
      setIsCalendarConnected(false);
      setCalendarConnectedEmail(null);
      setCalendarEnabled(false);
      await loadAgent(activeAgentId);
      toast.success("Conta Google desconectada com sucesso.");
    } catch (e: unknown) {
      toast.error("Erro: " + (e instanceof Error ? e.message : String(e)));
    }
  };

  // Recebe confirmação do popup OAuth (postMessage com validação estrita de origem)
  useEffect(() => {
    function onMsg(ev: MessageEvent) {
      if (ev.origin !== window.location.origin) return;
      if (ev?.data?.type !== "google-calendar") return;
      if (ev.data.ok) {
        const targetId = Number(ev.data.agentId || activeAgentId || 0);
        if (targetId > 0) void loadAgent(targetId);
        const emailLabel = typeof ev.data.email === "string" && ev.data.email ? ` (${ev.data.email})` : "";
        toast.success(`Google Calendar conectado${emailLabel} — MCP e sincronização ativos!`);
      } else {
        toast.error("A conexão com o Google não foi concluída. Tente novamente.");
      }
    }
    window.addEventListener("message", onMsg);
    return () => window.removeEventListener("message", onMsg);
  }, [activeAgentId, loadAgent]);

  // Tratamento quando o fluxo OAuth retorna na mesma aba (popup bloqueado / mobile)
  useEffect(() => {
    if (typeof window === "undefined") return;
    const sp = new URLSearchParams(window.location.search);
    const connected = sp.get("google_connected") === "1";
    const err = sp.get("google_error") === "1";
    if (!connected && !err) return;

    if (connected) {
      toast.success("Google Calendar conectado — MCP e sincronização ativos!");
      if (activeAgentId && clientId) void loadAgent(activeAgentId);
    } else if (err) {
      toast.error("A conexão com o Google não foi concluída. Tente novamente.");
    }
    sp.delete("google_connected");
    sp.delete("google_error");
    const nextSearch = sp.toString();
    const cleanUrl = `${window.location.pathname}${nextSearch ? `?${nextSearch}` : ""}${window.location.hash}`;
    window.history.replaceState({}, "", cleanUrl);
  }, [activeAgentId, clientId, loadAgent]);

  const toggleAgentActive = async () => {
    if (!activeAgentId || togglingActive) return;
    const prev = isActiveAgente;
    const nv = !prev;
    setIsActiveAgente(nv);
    setTogglingActive(true);
    try {
      const res = await fetch("/api/agent/settings", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          agent_id: activeAgentId,
          section: "toggle_active",
          is_active: nv,
        }),
      });
      const json = await res.json().catch(() => null);
      if (!res.ok) {
        setIsActiveAgente(prev);
        toast.error(json?.error || "Não foi possível alterar o status do agente.");
      }
    } catch {
      setIsActiveAgente(prev);
      toast.error("Erro de rede ao alterar status do agente.");
    } finally {
      setTogglingActive(false);
    }
  };

  /* ====================================================================
     KNOWLEDGE BASE CRUD
  ==================================================================== */
  const salvarNovoKnowledge = async (): Promise<boolean> => {
    if (!activeAgentId || !novoKContent.trim()) {
      toast.error("Por favor, preencha o conteúdo da base de conhecimento.");
      return false;
    }
    if (knowledgeBusy) return false;
    const titleToUse = novoKTitle.trim() || "Catálogo de Produtos";
    const numAgentId = Number(activeAgentId) || 1;
    setKnowledgeBusy(true);
    try {
      const res = await fetch("/api/agent/knowledge/save", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "create",
          agent_id: numAgentId,
          title: titleToUse,
          content: novoKContent.trim(),
        }),
      });
      const data = await res.json().catch(() => ({}));

      if (res.ok && data.success) {
        setNovoKTitle("");
        setNovoKContent("");
        setShowNovoK(false);
        await loadAgent(activeAgentId);
        toast.success("Base de conhecimento salva com sucesso!");
        return true;
      } else {
        toast.error("Erro ao salvar base de conhecimento: " + (data.error || "Falha na requisição"));
        return false;
      }
    } catch (err) {
      toast.error("Erro de conexão ao salvar: " + (err as Error).message);
      return false;
    } finally {
      setKnowledgeBusy(false);
    }
  };

  const deletarKnowledge = async (kid: string) => {
    if (knowledgeBusy) return;
    const ok = await confirmAction({
      title: "Excluir base de conhecimento",
      description: "Excluir base de conhecimento?",
      confirmLabel: "Excluir",
      variant: "destructive",
    });
    if (!ok) return;
    setKnowledgeBusy(true);
    try {
      const res = await fetch("/api/agent/knowledge/save", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "delete",
          id: kid,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.success) {
        await loadAgent(activeAgentId);
        toast.success("Base de conhecimento removida!");
      } else {
        toast.error("Erro ao excluir: " + (data.error || "Falha"));
      }
    } catch (err) {
      toast.error("Erro ao excluir: " + (err as Error).message);
    } finally {
      setKnowledgeBusy(false);
    }
  };

  const iniciarEdicaoKnowledge = (k: { id: string; title: string; content?: string }) => {
    setEditKId(k.id);
    setEditKTitle(k.title || "");
    setEditKContent(k.content || "");
  };

  const cancelarEdicaoKnowledge = () => {
    setEditKId(null); setEditKTitle(""); setEditKContent("");
  };

  const salvarEdicaoKnowledge = async (): Promise<boolean> => {
    if (!editKId || !editKContent.trim()) return false;
    if (knowledgeBusy) return false;
    const titleToUse = editKTitle.trim() || "Catálogo de Produtos";
    const numAgentId = Number(activeAgentId) || 1;
    setKnowledgeBusy(true);
    try {
      const res = await fetch("/api/agent/knowledge/save", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "update",
          id: editKId,
          agent_id: numAgentId,
          title: titleToUse,
          content: editKContent.trim(),
        }),
      });
      const data = await res.json().catch(() => ({}));

      if (res.ok && data.success) {
        cancelarEdicaoKnowledge();
        await loadAgent(activeAgentId);
        toast.success("Base de conhecimento atualizada!");
        return true;
      } else {
        toast.error("Erro ao atualizar: " + (data.error || "Falha"));
        return false;
      }
    } catch (err) {
      toast.error("Erro ao atualizar: " + (err as Error).message);
      return false;
    } finally {
      setKnowledgeBusy(false);
    }
  };

  /* ====================================================================
     STAGES (ETAPAS DO FUNIL)
  ==================================================================== */
  const salvarNovoStage = async (): Promise<boolean> => {
    if (!activeAgentId || !novoStageTitle.trim()) {
      toast.error("Informe o nome da etapa.");
      return false;
    }
    if (stageBusy) return false;
    setStageBusy(true);
    try {
      const res = await fetch("/api/agent/settings", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "create_stage",
          agent_id: activeAgentId,
          title: novoStageTitle.trim(),
          goal_prompt: novoStagePrompt,
          order_index: stages.length,
        }),
      });
      const json = await res.json().catch(() => null);
      if (!res.ok) {
        toast.error("Erro ao criar etapa: " + (json?.error || "erro desconhecido"));
        return false;
      }
      setNovoStageTitle("");
      setNovoStagePrompt("");
      setShowNovoStage(false);
      await loadAgent(activeAgentId);
      toast.success("Etapa criada!");
      return true;
    } catch {
      toast.error("Erro de rede ao criar etapa.");
      return false;
    } finally {
      setStageBusy(false);
    }
  };

  const deletarStage = async (sid: string) => {
    if (stageBusy) return;
    const ok = await confirmAction({
      title: "Excluir etapa",
      description: "Excluir esta etapa?",
      confirmLabel: "Excluir",
      variant: "destructive",
    });
    if (!ok) return;
    setStageBusy(true);
    try {
      const res = await fetch("/api/agent/settings", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "delete_stage", stage_id: sid }),
      });
      const json = await res.json().catch(() => null);
      if (!res.ok) {
        toast.error("Erro ao excluir etapa: " + (json?.error || "erro desconhecido"));
        return;
      }
      await loadAgent(activeAgentId);
      toast.success("Etapa excluída!");
    } catch {
      toast.error("Erro de rede ao excluir etapa.");
    } finally {
      setStageBusy(false);
    }
  };

  const reorderStages = async (newStages: Stage[]) => {
    const previousStages = stages;
    try {
      const res = await fetch("/api/agent/settings", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "reorder_stages",
          agent_id: activeAgentId,
          stage_ids: newStages.map((s) => s.id),
        }),
      });
      const json = await res.json().catch(() => null);
      if (!res.ok) {
        setStages(previousStages);
        toast.error("Erro ao reordenar etapas: " + (json?.error || "erro desconhecido"));
      }
    } catch {
      setStages(previousStages);
      toast.error("Erro de rede ao reordenar etapas.");
    }
  };

  const markStageDirty = useCallback((stageId: string) => {
    setDirtyStageIds((prev) => (prev.includes(stageId) ? prev : [...prev, stageId]));
  }, []);

  const persistSingleStage = async (stage: Stage): Promise<boolean> => {
    const validationErr = validateStageForSave(stage);
    if (validationErr) {
      toast.error(validationErr);
      return false;
    }
    const res = await fetch("/api/agent/settings", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        action: "update_stage",
        stage_id: stage.id,
        title: stage.title.trim(),
        goal_prompt: stage.goal_prompt,
        condition_variable: stage.condition_variable,
        condition_operator: stage.condition_operator,
        condition_value: stage.condition_value,
        captured_variables: stage.captured_variables || [],
      }),
    });
    const json = await res.json().catch(() => null);
    if (!res.ok) {
      toast.error("Erro ao salvar etapa: " + (json?.error || "erro desconhecido"));
      return false;
    }
    setDirtyStageIds((prev) => prev.filter((id) => id !== stage.id));
    toast.success("Alterações da etapa salvas!");
    return true;
  };

  const saveStage = async (stage: Stage) => {
    if (stageBusy) return;
    setStageBusy(true);
    try {
      await persistSingleStage(stage);
    } catch {
      toast.error("Erro de rede ao salvar etapa.");
    } finally {
      setStageBusy(false);
    }
  };

  const saveAllDirtyStages = async () => {
    if (stageBusy) return;
    const toSave = stages.filter((s) => dirtyStageIds.includes(s.id));
    if (toSave.length === 0) return;
    setStageBusy(true);
    try {
      for (const st of toSave) {
        await persistSingleStage(st);
      }
    } catch {
      toast.error("Erro de rede ao salvar etapas.");
    } finally {
      setStageBusy(false);
    }
  };

  /* ====================================================================
     PROMPT EDITOR — chips inserem variáveis na posição do cursor.
  ==================================================================== */
  const insertAtCursor = (snippet: string) => {
    if (!snippet) return;
    const ta = promptRef.current;
    if (!ta) {
      setPrompt((p) => p + (p && !p.endsWith("\n") ? "\n" : "") + snippet);
      return;
    }
    const start = ta.selectionStart ?? prompt.length;
    const end = ta.selectionEnd ?? prompt.length;
    const next = prompt.slice(0, start) + snippet + prompt.slice(end);
    setPrompt(next);
    requestAnimationFrame(() => {
      ta.focus();
      const pos = start + snippet.length;
      ta.setSelectionRange(pos, pos);
    });
  };
  const insertVariable   = (key: string)   => insertAtCursor(`{{${key}}}`);
  const insertKbVariable = (title: string) => insertAtCursor(`{{kb:${title}}}`);

  /* ====================================================================
     PREVIEW DO PROMPT — carrega leads sob demanda + aplica selecionado.
  ==================================================================== */
  const loadPreviewLeads = useCallback(async () => {
    setPreviewLeadsLoading(true);
    try {
      const res = await fetch("/api/agent/settings?preview_leads=1", { cache: "no-store" });
      if (!res.ok) return;
      const data = await res.json().catch(() => null);
      setPreviewLeads((data?.leads || []) as PreviewLead[]);
    } catch {
      toast.error("Erro de rede ao carregar leads de prévia.");
    } finally {
      setPreviewLeadsLoading(false);
    }
  }, []);

  const applyLeadToSample = (lead: PreviewLead | null) => {
    if (!lead) return;
    setPreviewSelectedLeadId(lead.id);
    setPreviewSample(leadToPreviewSample(lead));
  };

  /* ====================================================================
     WEBHOOK SYNC — registra na Evolution e persiste public_url no DB.
  ==================================================================== */
  const onSyncWebhook = async () => {
    if (!vinculoInstance) {
      toast.error("Vincule uma instância primeiro!");
      return;
    }
    if (syncingWebhook) return;
    setSyncingWebhook(true);
    try {
      const detectedUrl = (typeof window !== "undefined" ? window.location.origin : "") || appUrl;
      const res = await fetch("/api/webhooks/register", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ instanceName: vinculoInstance, appUrl: detectedUrl, agentId: activeAgentId }),
      });
      const data = await res.json().catch(() => null);
      if (res.ok && data?.success) {
        const base: string = data.appUrl || (data.webhookUrl ? data.webhookUrl.split("/api/webhooks/")[0] : "");
        if (base) {
          setAppUrl(base);
          window.dispatchEvent(new CustomEvent("public-url-changed", { detail: { url: base } }));
        }
        toast.success("Sincronizado e salvo! Webhook: " + (data.webhookUrl || "") + (base ? " · App URL: " + base : ""));
      } else {
        toast.error("Erro: " + (data?.error || `HTTP ${res.status}`));
      }
    } catch (e) {
      toast.error("Erro ao sincronizar: " + (e as Error).message);
    } finally {
      setSyncingWebhook(false);
    }
  };

  /* ====================================================================
     SANDBOX — disparo inicial e chat de testes (com buffer humanizado).
  ==================================================================== */
  const commitTestMessages = useCallback((updater: (prev: SandboxMsg[]) => SandboxMsg[]) => {
    setTestMessages((prev) => {
      const next = updater(prev);
      testMessagesStateRef.current = next;
      return next;
    });
  }, []);

  const simulateInitialMessage = async () => {
    if (!sandboxTemplate.trim()) return;
    if (!sandboxSimulationEnabled) return;
    if (!confirmedScopeKey || !clientId || !activeAgentId) return;

    const gen = sandboxGenerationRef.current;
    const scopeClientId = clientId;
    const scopeAgentId = activeAgentId;
    const controller = new AbortController();
    if (sandboxAbortRef.current) {
      try {
        sandboxAbortRef.current.abort();
      } catch {}
    }
    sandboxAbortRef.current = controller;

    setSandboxSimulating(true);
    try {
      const baseMessage = renderTemplate(sandboxTemplate, leadRowToTemplateContext(previewSample as Record<string, unknown>));
      let finalMessage = baseMessage;

      if (sandboxPersonalizeAI) {
        const res = await fetch("/api/agent/rewrite", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          signal: controller.signal,
          body: JSON.stringify({
            baseMessage, model: targetModel, customPrompt: sandboxAiPrompt,
            nomeEmpresa: previewSample.nome_negocio, ramo: previewSample.ramo_negocio,
            useWebSearch: isAdmin ? sandboxUseWebSearch : false,
          }),
        });
        if (sandboxGenerationRef.current !== gen || controller.signal.aborted) return;
        const data = await res.json();
        if (sandboxGenerationRef.current !== gen || controller.signal.aborted) return;
        if (data.success && data.text) finalMessage = data.text;
        else { toast.error("Erro na IA: " + (data.error || "falha ao personalizar")); return; }
      }

      if (sandboxGenerationRef.current !== gen || controller.signal.aborted) return;
      const agentMessage: SandboxMsg = { role: "agent", content: finalMessage };
      testHistoryBeforeQueueRef.current = null;
      testMessageBufferRef.current = [];
      setTestBufferRemaining(0);
      setTestQueuedCount(0);
      commitTestMessages(() => [agentMessage]);
      setTestVariables({});
      setTestStageIndex(0);
      setTestSkippedStages([]);
      setTestCustomGoalPaused(false);
      setTestCustomGoalPauseMode(null);
      setTestCustomGoalPauseMinutes(null);
      setTestCustomGoalResumeAt(null);
      if (typeof window !== "undefined") {
        writeSandboxMessages(window.localStorage, scopeClientId, scopeAgentId, [agentMessage]);
      }
    } catch (e) {
      if (controller.signal.aborted || sandboxGenerationRef.current !== gen) return;
      if (e instanceof Error && e.name === "AbortError") return;
      toast.error("Erro ao simular: " + (e as Error).message);
    } finally {
      if (sandboxAbortRef.current === controller) {
        sandboxAbortRef.current = null;
      }
      if (sandboxGenerationRef.current === gen || controller.signal.aborted) {
        setSandboxSimulating(false);
      }
    }
  };

  const processSandboxQueue = async () => {
    if (testMessageBufferRef.current.length === 0) return;
    if (!confirmedScopeKey || !clientId || !activeAgentId) return;

    const gen = sandboxGenerationRef.current;
    const scopeClientId = clientId;
    const scopeAgentId = activeAgentId;
    const scopeChannel = sandboxChannel;
    const controller = new AbortController();
    if (sandboxAbortRef.current) {
      try {
        sandboxAbortRef.current.abort();
      } catch {}
    }
    sandboxAbortRef.current = controller;
    const isStale = () => sandboxGenerationRef.current !== gen || controller.signal.aborted;

    if (testBufferTimerRef.current) {
      clearTimeout(testBufferTimerRef.current);
      testBufferTimerRef.current = null;
    }
    if (testBufferIntervalRef.current) {
      clearInterval(testBufferIntervalRef.current);
      testBufferIntervalRef.current = null;
    }
    setTestBufferRemaining(0);
    setTestQueuedCount(0);

    const consolidatedText = testMessageBufferRef.current.join("\n");
    testMessageBufferRef.current = [];

    const historySnapshot = testHistoryBeforeQueueRef.current ?? [];
    testHistoryBeforeQueueRef.current = null;
    const historyPayload = historySnapshot
      .filter((m) => m.role === "user" || m.role === "agent")
      .map((m) => ({ role: m.role, content: m.content }));

    setTestLoading(true);
    try {
      const res = await fetch("/api/agent/process", {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-test-agent-id": scopeAgentId.toString() },
        signal: controller.signal,
        body: JSON.stringify({
          isTestMode: true,
          channel: scopeChannel,
          remoteJid: buildSandboxRemoteJid(scopeChannel, scopeClientId, scopeAgentId),
          text: consolidatedText,
          testHistory: historyPayload,
          testState: {
            variables: testVariables,
            currentStageIndex: testStageIndex,
            skippedStages: testSkippedStages,
            previa_status: testPreviaStatus,
            link_previa: testLinkPrevia,
            previa_ping_enviado_em: testPreviaPingAt,
            previa_link_enviado_em: testPreviaLinkAt,
            customGoalPaused: testCustomGoalPaused,
            customGoalPauseMode: testCustomGoalPauseMode,
            customGoalPauseMinutes: testCustomGoalPauseMinutes,
            customGoalResumeAt: testCustomGoalResumeAt,
          },
          testLeadData: previewSample,
        }),
      });
      if (isStale()) return;
      const data = await res.json();
      if (isStale()) return;

      if (!data.success || data.error) {
        commitTestMessages((prev) => [...prev, { role: "agent", isError: true, content: `Erro: ${data.error || "Erro desconhecido no servidor."}` }]);
        return;
      }

      if (data.status && data.status !== "agent_active" && !data.text && !data.chunks) {
        const statusMessages: Record<string, string> = {
          agent_inactive: "Agente inativo. Ative-o na aba Informações.",
          agent_tenant_mismatch: "Agente não pertence ao cliente desta instância. Ajuste a conexão em WhatsApp.",
          ai_paused: `IA pausada: ${data.reason || "motivo desconhecido"}.`,
          out_of_office: "Fora do horário de atendimento configurado.",
          batching_active: "Aguardando buffer de mensagens (não aplicável em teste).",
          ignored: "Mensagem ignorada (status update).",
        };
        const msg = statusMessages[data.status] || `Status inesperado: ${data.status}`;
        commitTestMessages((prev) => [...prev, { role: "agent", isError: true, content: msg }]);
        return;
      }

      const suppressionMessage = sandboxSuppressionMessage(data.suppressed);
      if (suppressionMessage) {
        commitTestMessages((prev) => [...prev, { role: "tool", content: suppressionMessage }]);
        return;
      }

      const toolLogs = Array.isArray(data.logs) ? [...data.logs] : [];

      if (data.testStateUpdate) {
        if (data.testStateUpdate.variables) setTestVariables(data.testStateUpdate.variables);
        if (data.testStateUpdate.currentStageIndex !== undefined) setTestStageIndex(data.testStateUpdate.currentStageIndex);
        if (data.testStateUpdate.skippedStages) setTestSkippedStages(data.testStateUpdate.skippedStages);
        if (data.testStateUpdate.previa_status !== undefined) setTestPreviaStatus(data.testStateUpdate.previa_status ?? null);
        if (data.testStateUpdate.link_previa !== undefined) setTestLinkPrevia(data.testStateUpdate.link_previa ?? null);
        if (data.testStateUpdate.previa_ping_enviado_em !== undefined) setTestPreviaPingAt(data.testStateUpdate.previa_ping_enviado_em ?? null);
        if (data.testStateUpdate.previa_link_enviado_em !== undefined) setTestPreviaLinkAt(data.testStateUpdate.previa_link_enviado_em ?? null);
        if (data.testStateUpdate.closingAutoPaused) {
          toolLogs.push({
            role: "system",
            content: `[Auto-Pausa Pós-Despedida] Despedida detectada (${data.testStateUpdate.closingAutoPauseReason || "encerramento"}) — em produção a IA pausaria após enviar esta resposta.`,
          });
        }
        if (data.testStateUpdate.customGoalPaused) {
          setTestCustomGoalPaused(true);
          setTestCustomGoalPauseMode(data.testStateUpdate.customGoalPauseMode || "timed");
          setTestCustomGoalPauseMinutes(data.testStateUpdate.customGoalPauseMinutes ?? null);
          setTestCustomGoalResumeAt(data.testStateUpdate.customGoalResumeAt ?? null);
        }
      }

      const chunks: string[] = Array.isArray(data.chunks) && data.chunks.length > 0
        ? data.chunks.filter((c: unknown): c is string => typeof c === "string" && c.trim().length > 0)
        : [data.text || "[Sem retorno]"];

      commitTestMessages((prev) => [
        ...prev,
        ...toolLogs.map((l: { content?: string }) => ({ role: "tool" as const, content: String(l.content ?? JSON.stringify(l)) })),
      ]);

      // Simula o tempo de digitação (digitando...) calculado pelo Evolution API delay
      const rawDelay = data.typingDelaySeconds;
      const simulatedDelaySec = typeof rawDelay === "number" && rawDelay > 0
        ? rawDelay
        : (typingDelayMode === "fixed"
            ? typingDelaySeconds
            : Math.floor(Math.random() * (typingDelayMaxSeconds - typingDelayMinSeconds + 1)) + typingDelayMinSeconds);

      setTestTypingSeconds(simulatedDelaySec);
      setTestIsTyping(true);

      // Aguarda o delay com animação de "digitando..." cancelável caso o usuário troque de agente/conta
      const delayCompleted = await abortableSleep(Math.min(simulatedDelaySec, 30) * 1000, controller.signal);
      if (!delayCompleted || isStale()) return;
      setTestIsTyping(false);
      setTestTypingSeconds(undefined);

      for (let i = 0; i < chunks.length; i++) {
        if (i > 0) {
          const chunkTyping = Math.min(Math.max(chunks[i].length / 15, 1.5), 4);
          setTestTypingSeconds(Math.round(chunkTyping));
          setTestIsTyping(true);
          const chunkCompleted = await abortableSleep(chunkTyping * 1000, controller.signal);
          if (!chunkCompleted || isStale()) return;
          setTestIsTyping(false);
          setTestTypingSeconds(undefined);
        }
        if (isStale()) return;
        commitTestMessages((prev) => [...prev, { role: "agent", content: chunks[i] }]);
      }
    } catch (e) {
      if (isStale() || (e instanceof Error && e.name === "AbortError")) return;
      commitTestMessages((prev) => [...prev, { role: "agent", isError: true, content: `Falha ao contatar servidor: ${(e as Error).message}` }]);
    } finally {
      if (sandboxAbortRef.current === controller) {
        sandboxAbortRef.current = null;
      }
      if (sandboxGenerationRef.current === gen) {
        setTestLoading(false);
        setTestIsTyping(false);
        setTestTypingSeconds(undefined);
      }
    }
  };

  const handleTestSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!confirmedScopeKey || !clientId || !activeAgentId) return;
    if (!testInput.trim()) return;
    if (sandboxSimulating) return;
    if (testLoading && testBufferRemaining <= 0) return;
    if (testBufferRemaining > 0 && sandboxAbortRef.current) {
      try {
        sandboxAbortRef.current.abort();
      } catch {}
    }
    const currentInput = testInput.trim();

    const wasQueueEmpty = testMessageBufferRef.current.length === 0;
    if (wasQueueEmpty) {
      // Snapshot exato do histórico ANTES do novo turno do usuário (evita off-by-one)
      testHistoryBeforeQueueRef.current = [...testMessagesStateRef.current];
    }

    // Visual: agrupa visualmente se está dentro do buffer
    commitTestMessages((prev) => {
      if (messageBufferSeconds > 0 && !wasQueueEmpty && prev.length > 0 && prev[prev.length - 1].role === "user") {
        const newPrev = [...prev];
        newPrev[newPrev.length - 1] = {
          ...newPrev[newPrev.length - 1],
          content: newPrev[newPrev.length - 1].content + "\n\n" + currentInput,
        };
        return newPrev;
      }
      return [...prev, { role: "user", content: currentInput }];
    });

    setTestInput("");
    testMessageBufferRef.current.push(currentInput);

    if (testBufferTimerRef.current) {
      clearTimeout(testBufferTimerRef.current);
      testBufferTimerRef.current = null;
    }
    if (testBufferIntervalRef.current) {
      clearInterval(testBufferIntervalRef.current);
      testBufferIntervalRef.current = null;
    }

    const bufferSecs = Math.min(20, Math.max(0, Number(messageBufferSeconds) || 0));
    if (bufferSecs > 0) {
      setTestQueuedCount(testMessageBufferRef.current.length);
      setTestBufferRemaining(bufferSecs);
      const endsAt = Date.now() + bufferSecs * 1000;
      testBufferIntervalRef.current = setInterval(() => {
        const left = Math.max(0, Math.ceil((endsAt - Date.now()) / 1000));
        setTestBufferRemaining(left);
        if (left <= 0 && testBufferIntervalRef.current) {
          clearInterval(testBufferIntervalRef.current);
          testBufferIntervalRef.current = null;
        }
      }, 250);
      testBufferTimerRef.current = setTimeout(() => {
        void processSandboxQueue();
      }, bufferSecs * 1000);
    } else {
      void processSandboxQueue();
    }
  };

  const clearTestSession = () => {
    resetVolatileSandboxState();
    commitTestMessages(() => []);
    if (typeof window !== "undefined") {
      clearSandboxMessages(window.localStorage, clientId, activeAgentId);
    }
  };

  const resumeTestAi = () => {
    setTestCustomGoalPaused(false);
    setTestCustomGoalPauseMode(null);
    setTestCustomGoalPauseMinutes(null);
    setTestCustomGoalResumeAt(null);
    commitTestMessages((prev) => [
      ...prev,
      {
        role: "tool",
        content: "[Objetivo Personalizado] IA reativada manualmente para este contato de teste.",
      },
    ]);
  };

  const handleTabChange = async (nextTab: Tab) => {
    if (activeTab === "etapas" && nextTab !== "etapas" && dirtyStageIds.length > 0) {
      const ok = await confirmAction({
        title: "Alterações não salvas",
        description: "Você tem alterações não salvas em etapas do funil. Deseja sair da aba mesmo assim?",
        confirmLabel: "Sair da aba",
        variant: "destructive",
      });
      if (!ok) return;
    }
    void flushPendingChannelSave();
    setActiveTab(nextTab);
  };

  const handleSwitchAgentId = async (nextAgentId: number): Promise<boolean> => {
    if (nextAgentId !== activeAgentId && dirtyStageIds.length > 0) {
      const ok = await confirmAction({
        title: "Descartar rascunhos",
        description: "Você tem alterações não salvas em etapas do funil. Deseja trocar de agente e descartar esses rascunhos?",
        confirmLabel: "Trocar de agente",
        variant: "destructive",
      });
      if (!ok) return false;
    }
    if (nextAgentId !== activeAgentId) {
      resetVolatileSandboxState();
      if (clientId && agentsList.some((a) => a.id === nextAgentId)) {
        setConfirmedSandboxScope({ clientId, agentId: nextAgentId });
      }
    }
    setActiveAgentId(nextAgentId);
    return true;
  };

  /* ====================================================================
     LOGS — toggle de expand individual por chave estável (log.id).
  ==================================================================== */
  const toggleLog = (key: string) => {
    setExpandedLogs((prev) => (prev.includes(key) ? prev.filter((k) => k !== key) : [...prev, key]));
  };

  const handleClearLocalLogs = () => {
    logsClearedAfterRef.current = Date.now();
    setWebhookLogs([]);
    setExpandedLogs([]);
    setHasMoreLogs(false);
  };

  /* ====================================================================
     RENDER
  ==================================================================== */
  return (
    <div className={cn(styles.agent, "flex flex-col h-[100dvh] max-h-[100dvh] overflow-hidden")}>
      <Header />

      <main className="flex-1 min-h-0 overflow-y-auto w-full" aria-label="Configuração do agente IA">
        <AgentSwitcher
          activeAgentId={activeAgentId}
          agentsList={agentsList}
          setAgentsList={setAgentsList}
          setActiveAgentId={handleSwitchAgentId}
          loadAgent={loadAgent}
          clientId={clientId}
          allInstances={allInstances}
          canUseSitesCloser={canUseSitesCloser}
          onApplyMentorPreset={
            canUseSitesCloser
              ? () => {
                  setPrompt(SARAH_MENTOR_2STEP_PROMPT);
                  void handleTabChange("info");
                  toast.success("Prompt oficial Método Mentor (Fase 1) carregado no editor. Clique em Salvar para aplicar.");
                }
              : undefined
          }
        />

        <div className={cn(styles.content, "max-w-6xl mx-auto px-4 py-6 sm:px-8 sm:py-8 space-y-6")}>
          {/* Tabs nav */}
          <TabsNav active={activeTab} onChange={handleTabChange} showAdvanced={advancedMode} onToggleAdvanced={toggleAdvancedMode} />

          <div className="min-w-0 space-y-8 pb-4">
            {activeTab === "info" && (
              <InfoTab
                agentId={activeAgentId}
                channelSettings={channelSettings}
                onChangeChannelSettings={handleChannelSettingsChange}
                savingChannels={savingChannels}
                onSavePublicUrl={isAdmin ? savePublicUrl : undefined}
                savingPublicUrl={savingPublicUrl}
                nomeAgente={nomeAgente} setNomeAgente={setNomeAgente}
                funcaoAgente={funcaoAgente} setFuncaoAgente={setFuncaoAgente}
                personalidadeAgente={personalidadeAgente} setPersonalidadeAgente={setPersonalidadeAgente}
                tomAgente={tomAgente} setTomAgente={setTomAgente}
                isActiveAgente={isActiveAgente} setIsActiveAgente={setIsActiveAgente}
                targetModel={targetModel} setTargetModel={setTargetModel}
                fallbackModel={fallbackModel} setFallbackModel={setFallbackModel}
                modelOptions={modelOptions}
                isAdmin={isAdmin}
                canUseSites={canUseSitesCloser}
                canConfigureAiModels={canConfigureAiModels}
                defaultAiModel={defaultAiModel}
                appUrl={appUrl} setAppUrl={setAppUrl}
                vinculoInstance={vinculoInstance} setVinculoInstance={setVinculoInstance}
                vinculoInboundMode={vinculoInboundMode}
                onChangeVinculoInboundMode={handleChangeVinculoInboundMode}
                savingVinculoMode={savingVinculoMode}
                allInstances={allInstances}
                savingVinculo={savingVinculo}
                onSaveVinculo={saveVinculoInstant}
                messageBufferSeconds={messageBufferSeconds} setMessageBufferSeconds={setMessageBufferSeconds}
                humanizeMessages={humanizeMessages} setHumanizeMessages={setHumanizeMessages}
                splitIntensity={splitIntensity} setSplitIntensity={setSplitIntensity}
                typingDelayMode={typingDelayMode} setTypingDelayMode={setTypingDelayMode}
                typingDelaySeconds={typingDelaySeconds} setTypingDelaySeconds={setTypingDelaySeconds}
                typingDelayMinSeconds={typingDelayMinSeconds} setTypingDelayMinSeconds={setTypingDelayMinSeconds}
                typingDelayMaxSeconds={typingDelayMaxSeconds} setTypingDelayMaxSeconds={setTypingDelayMaxSeconds}
                customGoalEnabled={customGoalEnabled} setCustomGoalEnabled={setCustomGoalEnabled}
                customGoalText={customGoalText} setCustomGoalText={setCustomGoalText}
                customGoalPauseMode={customGoalPauseMode} setCustomGoalPauseMode={setCustomGoalPauseMode}
                customGoalPauseMinutes={customGoalPauseMinutes} setCustomGoalPauseMinutes={setCustomGoalPauseMinutes}
                webSearchEnabled={webSearchEnabled} setWebSearchEnabled={setWebSearchEnabled}
                reasoningMode={reasoningMode} setReasoningMode={setReasoningMode}
                maxOutputTokens={maxOutputTokens} setMaxOutputTokens={setMaxOutputTokens}
                temperature={temperature} setTemperature={setTemperature}
                customTools={customTools} setCustomTools={setCustomTools}
                leadIntelligenceEnabled={leadIntelligenceEnabled} setLeadIntelligenceEnabled={setLeadIntelligenceEnabled}
                saveIdentity={saveIdentity}
                savingConfig={savingConfig}
                toggleAgentActive={toggleAgentActive}
                togglingActive={togglingActive}

                calendarEnabled={calendarEnabled} setCalendarEnabled={setCalendarEnabled}
                googleJson={googleJson} setGoogleJson={setGoogleJson}
                onTestGoogle={testGoogleConnection} testingGoogle={testingGoogle}
                isCalendarConnected={isCalendarConnected}
                calendarConnectedEmail={calendarConnectedEmail}
                onDisconnectGoogle={disconnectGoogle}
                applyCalendarAllAgents={applyCalendarAllAgents}
                setApplyCalendarAllAgents={setApplyCalendarAllAgents}
                agentsCount={agentsList.length}
                calendarDefaultDuration={calendarDefaultDuration} setCalendarDefaultDuration={setCalendarDefaultDuration}
                calendarGenerateMeet={calendarGenerateMeet} setCalendarGenerateMeet={setCalendarGenerateMeet}
                calendarSendMeetLink={calendarSendMeetLink} setCalendarSendMeetLink={setCalendarSendMeetLink}
                calendarOptionalFields={calendarOptionalFields} setCalendarOptionalFields={setCalendarOptionalFields}
                calendarAutoCapture={calendarAutoCapture} setCalendarAutoCapture={setCalendarAutoCapture}
                saveCalendarConfig={saveCalendarConfig}
                isScheduler={isScheduler} setIsScheduler={setIsScheduler}
                reminders={reminders} setReminders={setReminders}
                autoPromoteAfter={autoPromoteAfter} setAutoPromoteAfter={setAutoPromoteAfter}
                autoPromoteDisabled={autoPromoteDisabled} setAutoPromoteDisabled={setAutoPromoteDisabled}
                notifyOwner={notifyOwner} setNotifyOwner={setNotifyOwner}
                ownerPhone={ownerPhone} setOwnerPhone={setOwnerPhone}
                ownerSummaryEnabled={ownerSummaryEnabled} setOwnerSummaryEnabled={setOwnerSummaryEnabled}
                ownerSummaryPrompt={ownerSummaryPrompt} setOwnerSummaryPrompt={setOwnerSummaryPrompt}
                ownerSummaryModel={ownerSummaryModel} setOwnerSummaryModel={setOwnerSummaryModel}
                autoPromoteFrom={autoPromoteFrom} setAutoPromoteFrom={setAutoPromoteFrom}
                autoPromoteTo={autoPromoteTo} setAutoPromoteTo={setAutoPromoteTo}
                pauseAfterSchedule={pauseAfterSchedule} setPauseAfterSchedule={setPauseAfterSchedule}
                kanbanColumns={kanbanColumns}

                webhookUrl={webhookUrl}
                onSyncWebhook={onSyncWebhook}
                syncingWebhook={syncingWebhook}

                prompt={prompt} setPrompt={setPrompt}
                promptRef={promptRef}
                insertVariable={insertVariable}
                insertKbVariable={insertKbVariable}
                savePrompt={savePrompt}
                knowledge={knowledge}

                previewSample={previewSample} setPreviewSample={setPreviewSample}
                previewOpen={previewOpen} setPreviewOpen={setPreviewOpen}
                previewLeads={previewLeads} previewLeadsLoading={previewLeadsLoading}
                loadPreviewLeads={loadPreviewLeads}
                previewSelectedLeadId={previewSelectedLeadId}
                applyLeadToSample={applyLeadToSample}
                previewLeadQuery={previewLeadQuery} setPreviewLeadQuery={setPreviewLeadQuery}

                showNovoK={showNovoK} setShowNovoK={setShowNovoK}
                novoKTitle={novoKTitle} setNovoKTitle={setNovoKTitle}
                novoKContent={novoKContent} setNovoKContent={setNovoKContent}
                salvarNovoKnowledge={salvarNovoKnowledge}
                editKId={editKId}
                editKTitle={editKTitle} setEditKTitle={setEditKTitle}
                editKContent={editKContent} setEditKContent={setEditKContent}
                iniciarEdicaoKnowledge={iniciarEdicaoKnowledge}
                cancelarEdicaoKnowledge={cancelarEdicaoKnowledge}
                salvarEdicaoKnowledge={salvarEdicaoKnowledge}
                deletarKnowledge={deletarKnowledge}
                sitePreviewAutoDetect={sitePreviewAutoDetect}
                setSitePreviewAutoDetect={setSitePreviewAutoDetect}
                sdrEnrichmentDossierEnabled={sdrEnrichmentDossierEnabled}
                setSdrEnrichmentDossierEnabled={setSdrEnrichmentDossierEnabled}
                sdrEnrichmentDossierMode={sdrEnrichmentDossierMode}
                setSdrEnrichmentDossierMode={setSdrEnrichmentDossierMode}
                sitePreviewConfirmBeforeLink={sitePreviewConfirmBeforeLink}
                setSitePreviewConfirmBeforeLink={setSitePreviewConfirmBeforeLink}
                sitePreviewEvalPrompt={sitePreviewEvalPrompt}
                setSitePreviewEvalPrompt={setSitePreviewEvalPrompt}
                sitePreviewPingMessage={sitePreviewPingMessage}
                setSitePreviewPingMessage={setSitePreviewPingMessage}
                sitePreviewEvalModel={sitePreviewEvalModel}
                setSitePreviewEvalModel={setSitePreviewEvalModel}
                sitePreviewBuildModel={sitePreviewBuildModel}
                setSitePreviewBuildModel={setSitePreviewBuildModel}
              />
            )}

            {activeTab === "ajustes" && (
              <AjustesTab
                is24h={is24h} setIs24h={setIs24h}
                schedules={schedules} setSchedules={setSchedules}
                awayMessage={awayMessage} setAwayMessage={setAwayMessage}
                disableGroups={disableGroups} setDisableGroups={setDisableGroups}
                transcriptionMethod={transcriptionMethod} setTranscriptionMethod={setTranscriptionMethod}
                mirrorAudioPtt={mirrorAudioPtt} setMirrorAudioPtt={setMirrorAudioPtt}
                followupStrategy={followupStrategy} setFollowupStrategy={setFollowupStrategy}
                isAdmin={isAdmin}
                canUseSitesCloser={canUseSitesCloser}
                canUseProposals={canUseProposals}
                autonomousCloserMode={autonomousCloserMode}
                setAutonomousCloserMode={setAutonomousCloserMode}
                sitePreviewDeliveryTiming={sitePreviewDeliveryTiming}
                setSitePreviewDeliveryTiming={setSitePreviewDeliveryTiming}
                sitePreviewDeliveryMode={sitePreviewDeliveryMode}
                setSitePreviewDeliveryMode={handleSitePreviewDeliveryModeChange}
                closerPartnerObjectionPttEnabled={closerPartnerObjectionPttEnabled}
                setCloserPartnerObjectionPttEnabled={setCloserPartnerObjectionPttEnabled}
                closerAllowDirectContractInChat={closerAllowDirectContractInChat}
                setCloserAllowDirectContractInChat={setCloserAllowDirectContractInChat}
                onApplyCompleteSarahSetup={applyCompleteSarahSetup}
                channelSettings={channelSettings}
                onUpdateChannelSettings={handleChannelSettingsImmediate}
                agentId={activeAgentId}
                onSave={saveSchedules}
                saving={savingConfig}
              />
            )}

            {activeTab === "etapas" && (
              <EtapasTab
                stages={stages} setStages={setStages}
                showNovoStage={showNovoStage} setShowNovoStage={setShowNovoStage}
                novoStageTitle={novoStageTitle} setNovoStageTitle={setNovoStageTitle}
                novoStagePrompt={novoStagePrompt} setNovoStagePrompt={setNovoStagePrompt}
                onCreateStage={salvarNovoStage}
                onDeleteStage={deletarStage}
                onReorder={reorderStages}
                onSaveStage={saveStage}
                dirtyStageIds={dirtyStageIds}
                onMarkStageDirty={markStageDirty}
                onSaveAllDirtyStages={saveAllDirtyStages}
              />
            )}

            {activeTab === "testes" && (
              <TestesTab
                isAdmin={isAdmin}
                sandboxChannel={sandboxChannel}
                setSandboxChannel={setSandboxChannel}
                previewSample={previewSample} setPreviewSample={setPreviewSample}
                previewLeads={previewLeads} previewLeadsLoading={previewLeadsLoading}
                loadPreviewLeads={loadPreviewLeads}
                previewSelectedLeadId={previewSelectedLeadId}
                applyLeadToSample={applyLeadToSample}
                previewLeadQuery={previewLeadQuery} setPreviewLeadQuery={setPreviewLeadQuery}

                sandboxTemplate={sandboxTemplate} setSandboxTemplate={setSandboxTemplate}
                sandboxPersonalizeAI={sandboxPersonalizeAI} setSandboxPersonalizeAI={setSandboxPersonalizeAI}
                sandboxAiPrompt={sandboxAiPrompt} setSandboxAiPrompt={setSandboxAiPrompt}
                sandboxUseWebSearch={sandboxUseWebSearch} setSandboxUseWebSearch={setSandboxUseWebSearch}
                sandboxSimulating={sandboxSimulating}
                sandboxSimulationEnabled={sandboxSimulationEnabled} setSandboxSimulationEnabled={setSandboxSimulationEnabled}
                simulateInitialMessage={simulateInitialMessage}
                targetModel={targetModel}

                nomeAgente={nomeAgente}
                humanizeMessages={humanizeMessages}
                messageBufferSeconds={messageBufferSeconds}
                typingDelayMode={typingDelayMode}
                typingDelaySeconds={typingDelaySeconds}
                typingDelayMinSeconds={typingDelayMinSeconds}
                typingDelayMaxSeconds={typingDelayMaxSeconds}
                customGoalEnabled={customGoalEnabled}
                customGoalText={customGoalText}
                testCustomGoalPaused={testCustomGoalPaused}
                onResumeTestAi={resumeTestAi}
                testIsTyping={testIsTyping}
                testTypingSeconds={testTypingSeconds}
                testBufferRemaining={testBufferRemaining}
                testQueuedCount={testQueuedCount}
                testMessages={testMessages}
                testInput={testInput} setTestInput={setTestInput}
                testLoading={testLoading}
                handleTestSubmit={handleTestSubmit}
                clearTestSession={clearTestSession}

                stages={stages}
                testStageIndex={testStageIndex}
                testSkippedStages={testSkippedStages}
                testVariables={testVariables}
              />
            )}

            {activeTab === "logs" && (
              <LogsTab
                webhookLogs={webhookLogs}
                setWebhookLogs={setWebhookLogs}
                expandedLogs={expandedLogs}
                toggleLog={toggleLog}
                agentsList={agentsList}
                filters={logsFilters}
                onFiltersChange={setLogsFilters}
                onRefresh={() => void fetchFilteredLogs({ offset: 0, append: false, resetCleared: true })}
                onClearLocal={handleClearLocalLogs}
                onLoadMore={() => void fetchFilteredLogs({ offset: logsNextOffset, append: true })}
                hasMore={hasMoreLogs}
                loadingLogs={loadingLogs}
                loadingMore={loadingMoreLogs}
              />
            )}
          </div>
        </div>
      </main>
    </div>
  );
}

/* ====================================================================
   TabsNav — barra de tabs no topo da área de conteúdo. Pequeno o
   suficiente pra ficar inline, grande o suficiente pra merecer um nome.
==================================================================== */
function TabsNav({ active, onChange, showAdvanced, onToggleAdvanced }: {
  active: Tab;
  onChange: (t: Tab) => void;
  showAdvanced: boolean;
  onToggleAdvanced: () => void;
}) {
  const tabs: Array<{ id: Tab; icon: LucideIcon; label: string; advancedOnly?: boolean }> = [
    { id: "info",    icon: Info,         label: "Informações" },
    { id: "ajustes", icon: Settings,     label: "Ajustes" },
    { id: "etapas",  icon: ListTree,     label: "Etapas", advancedOnly: true },
    { id: "testes",  icon: FlaskConical, label: "Testes" },
    { id: "logs",    icon: Activity,     label: "Logs", advancedOnly: true },
  ];
  const visible = tabs.filter((t) => !t.advancedOnly || showAdvanced);

  return (
    <nav aria-label="Abas de configuração do agente" className="space-y-3">
      <div className="flex items-start sm:items-center justify-between gap-3">
        <div className="min-w-0">
          <h2 className="text-lg font-semibold tracking-tight">Configure seu agente</h2>
          <p className="text-sm text-muted-foreground mt-1 hidden sm:block">Defina o atendimento, ajuste os horários e teste as respostas.</p>
        </div>
        <button
          type="button"
          onClick={onToggleAdvanced}
          aria-pressed={showAdvanced}
          title={showAdvanced ? "Ocultar abas avançadas (Etapas e Logs)" : "Mostrar abas avançadas (Etapas e Logs)"}
          className={cn(
            "inline-flex shrink-0 min-h-11 items-center gap-2 px-3 rounded-lg text-xs font-medium border transition-colors",
            showAdvanced ? "bg-primary/10 border-primary/30 text-primary" : "border-white/10 text-muted-foreground hover:text-foreground hover:bg-white/5"
          )}
        >
          <Settings className="w-3.5 h-3.5" aria-hidden="true" />
          {showAdvanced ? "Ocultar avançado" : "Avançado"}
        </button>
      </div>
      <div className="flex gap-1 overflow-x-auto min-w-0 border-b border-white/10 pb-px">
        {visible.map((t) => {
          const Icon = t.icon;
          const isActive = active === t.id;
          return (
            <button
              key={t.id}
              type="button"
              aria-current={isActive ? "page" : undefined}
              onClick={() => onChange(t.id)}
              className={cn(
                "relative flex min-h-12 shrink-0 items-center gap-2 px-3 sm:px-4 py-2.5 text-sm font-medium rounded-t-lg whitespace-nowrap transition-colors -mb-px",
                isActive
                  ? "bg-primary/5 text-primary"
                  : "text-muted-foreground hover:text-foreground hover:bg-white/[0.03]"
              )}
            >
              <Icon className="w-4 h-4" aria-hidden="true" />
              <span>{t.label}</span>
              {isActive && (
                <span aria-hidden="true" className="absolute inset-x-0 bottom-0 h-0.5 bg-primary" />
              )}
            </button>
          );
        })}
      </div>
    </nav>
  );
}
