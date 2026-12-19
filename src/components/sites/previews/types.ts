import type { AiModel } from "@/hooks/use-ai-models";

export type AutonomousAiModel = AiModel & {
  supportsVision?: boolean;
};

export type PreviewStatus =
  | "PREVIA_SOLICITADA"
  | "GERANDO_WORKSPACE"
  | "EXECUTANDO_OPENCODE"
  | "FAZENDO_DEPLOY"
  | "INSPECIONANDO_QA"
  | "PREVIA_RETRY_PENDENTE"
  | "PREVIA_PRONTA"
  | "PREVIA_AGUARDANDO_ENTREGA"
  | "AGUARDANDO_CONFIRMACAO"
  | "AGUARDANDO_ENTREGA"
  | "PREVIA_ENVIADA"
  | "PREVIA_ENTREGUE"
  | "PREVIA_ACEITA_X1"
  | "REUNIAO_AGENDADA"
  | "PREVIA_FALHOU"
  | "PREVIA_FALHA_DEFINITIVA"
  | "PREVIA_EXPIRADA"
  | "PREVIA_CANCELADA";

export type PreviewStageKey =
  | "maps_photos"
  | "brand_palette"
  | "opencode"
  | "vercel_deploy"
  | "qa_audit"
  | "whatsapp_delivery";

export type PreviewStageStatus = "pending" | "running" | "done" | "error" | "skipped";

export interface PreviewStageEntry {
  key?: PreviewStageKey;
  status: PreviewStageStatus;
  startedAt?: string | null;
  finishedAt?: string | null;
  durationMs?: number | null;
  detail?: string | null;
  meta?: Record<string, unknown> | null;
}

export interface PreviewBrandSummary {
  logoFound?: boolean;
  logoDataUrl?: string | null;
  logoThumbnailDataUrl?: string | null;
  logoTreatment?: string | null;
  logoConfidence?: number | null;
  logoKind?: string | null;
  mode?: "light" | "dark" | string | null;
  source?: string | null;
  seedHex?: string | null;
  secondaryHex?: string | null;
  swatches?: string[];
  wcagPasses?: boolean | null;
  wcagAudit?: {
    passes?: boolean;
    primaryOnCanvas?: number;
    inkOnAccent?: number;
  } | null;
}

export interface PreviewArchiveMetadata {
  bucket?: string;
  path?: string;
  fileName?: string;
  sizeBytes?: number;
  sha256?: string;
  filesCount?: number;
  photosCount?: number;
  buildStage?: string;
  createdAt?: string;
  source?: string;
}

export interface PreviewHistoryEntry {
  runId?: string;
  attempt?: number;
  status?: string;
  startedAt?: string | null;
  finishedAt?: string | null;
  durationMs?: number | null;
  outcome?: string;
  modelUsed?: string | null;
  modelBuild?: string | null;
  modelQa?: string | null;
  qaScore?: number | null;
  qaSummary?: string | null;
  photosUsed?: number | null;
  logoFound?: boolean | null;
  paletteSeedHex?: string | null;
  deploymentId?: string | null;
  targetUrl?: string | null;
  trackedUrl?: string | null;
  archivePath?: string | null;
  zipPath?: string | null;
  zipBytes?: number | null;
  error?: string | null;
}

export interface WorkerPreflightCheck {
  ok?: boolean;
  version?: string | null;
  engineVersion?: string | null;
  path?: string | null;
  detail?: string | null;
  error?: string | null;
}

export interface WorkerHealthSummary {
  state: "online" | "degraded" | "offline";
  lastSeenAt?: string | null;
  ageSeconds?: number | null;
  hints?: string[];
  heartbeat?: {
    ts?: string;
    pid?: number;
    preflight?: {
      ok?: boolean;
      opencode?: WorkerPreflightCheck;
      impeccable?: WorkerPreflightCheck;
      chromium?: WorkerPreflightCheck;
      vercelTokenConfigured?: boolean;
      bridgeReachable?: boolean;
    };
    system?: {
      memFreeMb?: number;
      memTotalMb?: number;
      loadAvg1m?: number;
      diskFreeMb?: number;
    };
  } | null;
}

export type PreviewLiveLogLevel =
  | "info"
  | "step"
  | "tool"
  | "success"
  | "warn"
  | "error";

export type PreviewLiveLogSource =
  | "pipeline"
  | "maps"
  | "brand"
  | "opencode"
  | "bridge"
  | "impeccable"
  | "qa"
  | "vercel"
  | "edit";

export interface PreviewLiveLogEntry {
  seq: number;
  ts: string;
  source: PreviewLiveLogSource;
  level: PreviewLiveLogLevel;
  message: string;
  stage?: PreviewStageKey | null;
}

export interface PreviewLiveLogArchiveEntry {
  runId: string;
  attempt: number | null;
  mode: PreviewActiveMode | null;
  modelUsed: string | null;
  lastError: string | null;
  archivedAt: string;
  logs: PreviewLiveLogEntry[];
}

export interface PreviewLiveLogLast {
  ts: string;
  source: PreviewLiveLogSource;
  level: PreviewLiveLogLevel;
  message: string;
}

export type PreviewActiveMode = "build" | "repair" | "edit";

export type PreviewEditCommand =
  | "freeform"
  | "fix"
  | "polish"
  | "layout"
  | "colorize"
  | "bolder"
  | "quieter"
  | "animate"
  | "harden"
  | "typeset"
  | "critique";

export type PreviewEditScope = "both" | "desktop" | "mobile";

export interface PreviewEditRequest {
  instruction: string;
  command: PreviewEditCommand;
  scope: PreviewEditScope;
  includeVisualContext?: boolean;
  referenceImagesCount?: number;
  requestedAt: string;
}

export interface PreviewVersionSnapshot {
  versionId: string;
  createdAt: string;
  label: string;
  archivePath: string;
  targetUrl: string | null;
  deploymentId: string | null;
  qaScore: number | null;
  modelUsed: string | null;
  command?: PreviewEditCommand | null;
  instruction?: string | null;
}

export interface PreviewEditCommandOption {
  id: PreviewEditCommand;
  tag: string;
  label: string;
  hint: string;
}

export const PREVIEW_EDIT_COMMAND_OPTIONS: ReadonlyArray<PreviewEditCommandOption> = [
  {
    id: "freeform",
    tag: "Livre",
    label: "Instrução livre",
    hint: "Descreva exatamente a alteração visual, estrutural ou de texto desejada.",
  },
  {
    id: "fix",
    tag: "Corrigir bug",
    label: "Corrigir defeito",
    hint: "Corrige quebras de layout, sobreposição, contraste ou elementos visuais com falha.",
  },
  {
    id: "polish",
    tag: "/polish",
    label: "Polimento final",
    hint: "Refina alinhamento, espaçamento e acabamento antes da entrega ao cliente.",
  },
  {
    id: "layout",
    tag: "/layout",
    label: "Hierarquia e grade",
    hint: "Melhora ritmo, respiro entre seções e distribuição dos blocos na página.",
  },
  {
    id: "colorize",
    tag: "/colorize",
    label: "Cor estratégica",
    hint: "Ajusta acentos, superfícies e contraste preservando as cores da marca.",
  },
  {
    id: "bolder",
    tag: "/bolder",
    label: "Mais impactante",
    hint: "Amplifica presença visual e contraste tipográfico em seções neutras.",
  },
  {
    id: "quieter",
    tag: "/quieter",
    label: "Mais contido",
    hint: "Reduz ruído visual, excessos decorativos ou blocos muito carregados.",
  },
  {
    id: "animate",
    tag: "/animate",
    label: "Movimento sutil",
    hint: "Adiciona transições e revelações suaves respeitando prefers-reduced-motion.",
  },
  {
    id: "harden",
    tag: "/harden",
    label: "Blindar mobile",
    hint: "Elimina overflow horizontal, quebras de texto e problemas em telas pequenas.",
  },
  {
    id: "typeset",
    tag: "/typeset",
    label: "Tipografia",
    hint: "Aperfeiçoa escala, peso, altura de linha e legibilidade dos títulos e textos.",
  },
  {
    id: "critique",
    tag: "/critique",
    label: "Revisão crítica",
    hint: "Audita e corrige falhas de UX, clareza da oferta e hierarquia de leitura.",
  },
];

export function previewLiveLogSourceLabel(source: PreviewLiveLogSource): string {
  switch (source) {
    case "pipeline":
      return "Pipeline";
    case "maps":
      return "Maps";
    case "brand":
      return "Marca";
    case "opencode":
      return "OpenCode";
    case "bridge":
      return "Bridge IA";
    case "impeccable":
      return "Impeccable";
    case "qa":
      return "Check Físico";
    case "vercel":
      return "Vercel";
    case "edit":
      return "Editor IA";
    default:
      return source;
  }
}

export function formatLogTimePt(iso: string | null | undefined): string {
  if (!iso) return "--:--:--";
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return "--:--:--";
  return new Date(ts).toLocaleTimeString("pt-BR", {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  });
}

export interface PreviewListItem {
  id: number;
  nomeNegocio: string;
  ramoNegocio: string | null;
  telefone: string | null;
  previaStatus: PreviewStatus | string | null;
  previewRetryAfter?: string | null;
  isSyntheticLocal?: boolean;
  linkPrevia: string | null;
  targetUrl: string | null;
  qaScore: number | null;
  error: string | null;
  attempts: number;
  updatedAt: string | null;
  createdAt: string | null;
  origin: "whatsapp" | "manual" | string;
  testMode: boolean;
  whatsappDelivered: boolean;
  hasWhatsApp?: boolean;
  modelUsed: string | null;
  currentStage: PreviewStageKey | null;
  stages: Partial<Record<PreviewStageKey, PreviewStageEntry>> | null;
  brand: PreviewBrandSummary | null;
  hasZip: boolean;
  zipBytes: number | null;
  hasRecoverableHtml?: boolean;
  liveLogLast?: PreviewLiveLogLast | null;
  activeMode?: PreviewActiveMode | null;
  liveModelUsed?: string | null;
  versionsCount?: number;
}

export interface PreviewQaViolation {
  code?: string;
  message?: string;
  selector?: string;
}

export interface PreviewQaViewportSummary {
  viewport?: string;
  ok?: boolean;
  violations?: Array<PreviewQaViolation | string>;
  brokenImages?: string[];
  hasHorizontalOverflow?: boolean | null;
}

export interface PreviewQaDetectorFinding {
  rule?: string;
  code?: string;
  severity?: string;
  selector?: string;
  message?: string;
}

export interface PreviewQaDetectorSummary {
  clean?: boolean | null;
  issuesCount?: number | null;
  blockingIssues?: string[];
  advisoryIssues?: string[];
  issues?: string[];
  findings?: PreviewQaDetectorFinding[];
}

export interface PreviewQaSummary {
  score: number | null;
  passed?: boolean | null;
  summary?: string | null;
  strengths?: string[];
  weaknesses?: string[];
  brokenImages?: string[];
  totalImages?: number | null;
  hasHorizontalOverflow?: boolean | null;
  cssValid?: boolean | null;
  cssErrors?: string[];
  httpStatus?: number | null;
  responseTimeMs?: number | null;
  geometry?: {
    desktop?: PreviewQaViewportSummary | null;
    mobile?: PreviewQaViewportSummary | null;
  } | null;
  detector?: PreviewQaDetectorSummary | null;
  critique?: {
    score?: number | null;
    summary?: string | null;
    strengths?: string[];
    weaknesses?: string[];
  } | null;
  dom?: {
    totalImages?: number | null;
    brokenImages?: string[];
    hasHorizontalOverflow?: boolean | null;
  } | null;
  css?: {
    valid?: boolean | null;
    errors?: string[];
  } | null;
  http?: {
    status?: number | null;
    responseTimeMs?: number | null;
    ok?: boolean | null;
  } | null;
  error?: string | null;
}

export interface PreviewDetail {
  id: number;
  nomeNegocio: string;
  ramoNegocio: string | null;
  telefone?: string | null;
  endereco?: string | null;
  mapsUrl?: string | null;
  previaStatus: PreviewStatus | string | null;
  previewRetryAfter?: string | null;
  isSyntheticLocal?: boolean;
  runId?: string | null;
  cancelRequested?: boolean;
  targetUrl: string | null;
  trackedUrl: string | null;
  ttlExpiresAt: string | null;
  brand: PreviewBrandSummary | null;
  qa: PreviewQaSummary | null;
  currentStage: PreviewStageKey | null;
  stages: Partial<Record<PreviewStageKey, PreviewStageEntry>> | null;
  history: PreviewHistoryEntry[];
  archive: PreviewArchiveMetadata | null;
  whatsapp: {
    hasWhatsApp: boolean;
    telefone?: string | null;
    phone?: string | null;
    delivered?: boolean;
    deliveredAt?: string | null;
    linkSentAt?: string | null;
    mode?: string | null;
    deliveryMode?: string | null;
    sentAt?: string | null;
    scheduledFor?: string | null;
    pingSentAt?: string | null;
  };
  testMode: boolean;
  origin: "whatsapp" | "manual" | string;
  modelUsed: string | null;
  attempts?: number;
  error: string | null;
  hasZip?: boolean;
  hasRecoverableHtml?: boolean;
  liveLogs?: PreviewLiveLogEntry[];
  liveLogsHistory?: PreviewLiveLogArchiveEntry[];
  liveModelUsed?: string | null;
  activeMode?: PreviewActiveMode | null;
  lastEditError?: string | null;
  lastEditRequest?: PreviewEditRequest | null;
  versions?: PreviewVersionSnapshot[];
  updatedAt: string | null;
  createdAt: string | null;
}

export type PreviewRetryMode = "repair" | "rebuild";

export const PREVIEW_RETRY_MODE_OPTIONS: ReadonlyArray<{
  id: PreviewRetryMode;
  label: string;
  description: string;
}> = [
  {
    id: "repair",
    label: "Corrigir site atual",
    description: "Mantém o site já gerado e corrige apenas os defeitos detectados.",
  },
  {
    id: "rebuild",
    label: "Recriar do zero",
    description: "Descarta o HTML atual e gera uma nova versão completa.",
  },
];

export interface PreviewsCounts {
  all: number;
  active: number;
  ready: number;
  awaitingDelivery: number;
  failed: number;
  test: number;
}

export interface SetupReadiness {
  hasAiProvider: boolean;
  hasModel: boolean;
  hasVercelToken: boolean;
}

export interface ActiveModelsConfigured {
  build: string;
  repair: string;
  qa: string;
}

export interface AgentModelOverride {
  agentId: number;
  name: string;
  buildModel: string;
}

export interface SiteBuilderModelTelemetry {
  siteSuccessCount: number;
  siteFailureCount: number;
  siteLastQaScore: number | null;
  ewmaLatencyMs: number | null;
  inCooldown: boolean;
  quarantined: boolean;
  lastUpdatedAt: number;
}

export interface PreviewsListResponse {
  ok: boolean;
  items: PreviewListItem[];
  total: number;
  counts?: {
    all?: number;
    total?: number;
    active?: number;
    ready?: number;
    awaiting_delivery?: number;
    awaitingDelivery?: number;
    failed?: number;
    cancelled?: number;
    test?: number;
  };
  workerHealth?: WorkerHealthSummary | null;
  activeModels?: {
    build?: string | null;
    repair?: string | null;
    qa?: string | null;
    buildModelRef?: string | null;
    repairModelRef?: string | null;
    qaModelRef?: string | null;
    configured?: ActiveModelsConfigured | null;
    agentOverrides?: AgentModelOverride[] | null;
    providerLabel?: string | null;
    compatible?: boolean;
    reason?: string | null;
  } | null;
  modelTelemetry?: Record<string, SiteBuilderModelTelemetry> | null;
  setupReady?: SetupReadiness | null;
}

export interface LeadSearchItem {
  id: number;
  nomeNegocio: string;
  ramoNegocio: string | null;
  telefone: string | null;
  endereco: string | null;
  mapsUrl: string | null;
  rating: string | null;
  reviews: string | null;
  previaStatus: string | null;
  hasWhatsApp: boolean;
}

export interface SitesSettingsData {
  ok: boolean;
  models: {
    autonomous_build_model: string;
    autonomous_repair_model: string;
    autonomous_qa_model: string;
  };
  resolvedModels: {
    build?: string;
    repair?: string;
    qa?: string;
    buildModelRef?: string;
    repairModelRef?: string;
    qaModelRef?: string;
    providerLabel: string;
    compatible: boolean;
    reason?: string;
  };
  previewKit: {
    ttlHours: number;
    watermarkEnabled: boolean;
    customBaseUrl: string;
  };
  workerHealth: WorkerHealthSummary | null;
  integrations: {
    aiProviders: { configured: boolean; labels: string[] };
    vercel: { configured: boolean };
    opencode: WorkerPreflightCheck;
    impeccable: WorkerPreflightCheck;
    chromium: WorkerPreflightCheck;
  };
  agents: Array<{
    id: number | string;
    name: string;
    instanceName?: string | null;
    sitePreviewAutoDetect: boolean;
    sitePreviewConfirmBeforeLink: boolean;
    sitePreviewEvalModel?: string;
    sitePreviewBuildModel?: string;
  }>;
  automations: Array<{
    id: number | string;
    name: string;
    isProspeccaoSites: boolean;
    previewEnabled: boolean;
    status?: string | null;
  }>;
  modelTelemetry?: Record<string, SiteBuilderModelTelemetry> | null;
}

export interface ModelTestResult {
  ok: boolean;
  latencyMs?: number;
  provider?: string;
  modelUsed?: string;
  supportsVision?: boolean;
  supportsTools?: boolean;
  error?: string;
  hint?: string;
}

export type PreviewDomainStatus = "pending" | "verified" | "failed" | "disabled";

export interface PreviewDomainItem {
  id: string;
  hostname: string;
  verification_token: string;
  status: PreviewDomainStatus;
  verified_at: string | null;
  dnsInstructions: {
    txtHost: string;
    altTxtHost: string;
    txtValue: string;
    cnameHost: string;
    cnameTarget: string | null;
  };
}

export type GuidelineStatus = "pending_approval" | "approved" | "rejected";

export interface DesignGuidelineItem {
  id: string;
  client_id: string;
  niche: string;
  niche_key: string;
  rule: string;
  source: string;
  status: GuidelineStatus;
  created_at: string;
  updated_at: string;
  created_by: string | null;
  reviewed_at: string | null;
  reviewed_by: string | null;
  rejection_reason: string | null;
}

export const ACTIVE_PREVIEW_STATUSES = new Set<string>([
  "PREVIA_SOLICITADA",
  "GERANDO_WORKSPACE",
  "EXECUTANDO_OPENCODE",
  "FAZENDO_DEPLOY",
  "INSPECIONANDO_QA",
  "PREVIA_RETRY_PENDENTE",
]);

export const READY_PREVIEW_STATUSES = new Set<string>([
  "PREVIA_PRONTA",
  "PREVIA_ENVIADA",
  "PREVIA_ENTREGUE",
  "PREVIA_ACEITA_X1",
  "REUNIAO_AGENDADA",
]);

export const AWAITING_DELIVERY_PREVIEW_STATUSES = new Set<string>([
  "PREVIA_AGUARDANDO_ENTREGA",
  "AGUARDANDO_CONFIRMACAO",
  "AGUARDANDO_ENTREGA",
]);

export const FAILED_PREVIEW_STATUSES = new Set<string>([
  "PREVIA_FALHOU",
  "PREVIA_FALHA_DEFINITIVA",
  "PREVIA_EXPIRADA",
  "PREVIA_CANCELADA",
]);

export const CANCELLED_PREVIEW_STATUSES = new Set<string>(["PREVIA_CANCELADA"]);

export const PREVIEW_STAGE_ORDER: ReadonlyArray<{ key: PreviewStageKey; label: string }> = [
  { key: "maps_photos", label: "Fotos Maps" },
  { key: "brand_palette", label: "Logo & Paleta" },
  { key: "opencode", label: "OpenCode" },
  { key: "vercel_deploy", label: "Vercel" },
  { key: "qa_audit", label: "QA" },
  { key: "whatsapp_delivery", label: "WhatsApp" },
];

export class SitesApiError extends Error {
  constructor(
    message: string,
    public readonly status: number,
    public readonly code?: string,
  ) {
    super(message);
    this.name = "SitesApiError";
  }
}

export function extractErrorMessage(err: unknown, fallback = "Não foi possível concluir a operação."): string {
  if (err instanceof Error && err.message.trim()) return err.message.trim();
  if (typeof err === "string" && err.trim()) return err.trim();
  return fallback;
}

export async function sitesApiRequest<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, { cache: "no-store", ...init });
  const raw: unknown = await response.json().catch(() => null);
  const record = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : null;
  if (!response.ok || !record || record.ok === false) {
    const serverMsg =
      record && typeof record.error === "string" && record.error.trim()
        ? record.error.trim()
        : `Falha na requisição (${response.status}).`;
    const serverCode =
      record && typeof record.code === "string" && record.code.trim()
        ? record.code.trim()
        : undefined;
    throw new SitesApiError(serverMsg, response.status, serverCode);
  }
  return raw as T;
}

export function jsonInit(
  body: unknown,
  method: "POST" | "PATCH" | "PUT" | "DELETE" = "POST",
): RequestInit {
  return {
    method,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  };
}

export function isActivePreviewStatus(status: string | null | undefined): boolean {
  return Boolean(status && ACTIVE_PREVIEW_STATUSES.has(status));
}

export function isFailedPreviewStatus(status: string | null | undefined): boolean {
  return Boolean(status && FAILED_PREVIEW_STATUSES.has(status));
}

export function isCancelledPreviewStatus(status: string | null | undefined): boolean {
  return Boolean(status && CANCELLED_PREVIEW_STATUSES.has(status));
}

export function previewStatusLabel(status: string | null | undefined, testMode?: boolean): string {
  switch (status) {
    case "PREVIA_SOLICITADA":
      return "Na fila";
    case "GERANDO_WORKSPACE":
      return "Coletando fotos e marca";
    case "EXECUTANDO_OPENCODE":
      return "Gerando site (OpenCode)";
    case "FAZENDO_DEPLOY":
      return "Publicando na Vercel";
    case "INSPECIONANDO_QA":
      return "Check físico + Impeccable";
    case "PREVIA_RETRY_PENDENTE":
      return "Aguardando nova tentativa";
    case "PREVIA_PRONTA":
      return testMode ? "Pronta (teste)" : "Pronta";
    case "PREVIA_AGUARDANDO_ENTREGA":
    case "AGUARDANDO_CONFIRMACAO":
    case "AGUARDANDO_ENTREGA":
      return "Aguardando entrega";
    case "PREVIA_ENVIADA":
    case "PREVIA_ENTREGUE":
      return "Enviada no WhatsApp";
    case "PREVIA_ACEITA_X1":
      return "Aceita (X1)";
    case "REUNIAO_AGENDADA":
      return "Reunião agendada";
    case "PREVIA_FALHOU":
      return "Com falha";
    case "PREVIA_FALHA_DEFINITIVA":
      return "Falha definitiva";
    case "PREVIA_EXPIRADA":
      return "Expirada";
    case "PREVIA_CANCELADA":
      return "Cancelada";
    default:
      return status || "Sem status";
  }
}

export function safeHttpUrl(raw: string | null | undefined): string | null {
  const trimmed = (raw || "").trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === "https:" || parsed.protocol === "http:") {
      return parsed.toString();
    }
    return null;
  } catch {
    return null;
  }
}

export function safeLogoDataUrl(brand: PreviewBrandSummary | null | undefined): string | null {
  const candidate = (brand?.logoDataUrl || brand?.logoThumbnailDataUrl || "").trim();
  if (!candidate) return null;
  if (/^data:image\/(png|jpeg|jpg|webp|svg\+xml);base64,/i.test(candidate)) {
    return candidate;
  }
  return safeHttpUrl(candidate);
}

export function logoTreatmentLabel(treatment: string | null | undefined): string {
  switch (treatment) {
    case "bare":
      return "Fundo transparente (direta)";
    case "light_multiply":
      return "Fundo claro integrado";
    case "badge_surface":
      return "Emblema com superfície da marca";
    case "none":
      return "Assinatura tipográfica";
    default:
      return treatment || "Automático";
  }
}

export function normalizeCounts(
  counts: PreviewsListResponse["counts"],
  items: PreviewListItem[],
): PreviewsCounts {
  if (!counts) {
    return {
      all: items.length,
      active: items.filter((item) => isActivePreviewStatus(item.previaStatus)).length,
      ready: items.filter((item) =>
        Boolean(item.previaStatus && READY_PREVIEW_STATUSES.has(item.previaStatus)),
      ).length,
      awaitingDelivery: items.filter((item) =>
        Boolean(item.previaStatus && AWAITING_DELIVERY_PREVIEW_STATUSES.has(item.previaStatus)),
      ).length,
      failed: items.filter((item) =>
        Boolean(item.previaStatus && FAILED_PREVIEW_STATUSES.has(item.previaStatus)),
      ).length,
      test: items.filter((item) => item.testMode).length,
    };
  }
  return {
    all: counts.all ?? counts.total ?? items.length,
    active: counts.active ?? 0,
    ready: counts.ready ?? 0,
    awaitingDelivery: counts.awaitingDelivery ?? counts.awaiting_delivery ?? 0,
    failed: counts.failed ?? 0,
    test: counts.test ?? 0,
  };
}

export function normalizeStageMap(
  rawStages: PreviewListItem["stages"] | PreviewStageEntry[] | null | undefined,
): Partial<Record<PreviewStageKey, PreviewStageEntry>> {
  if (!rawStages) return {};
  if (Array.isArray(rawStages)) {
    const out: Partial<Record<PreviewStageKey, PreviewStageEntry>> = {};
    for (const entry of rawStages) {
      if (entry && entry.key) out[entry.key] = entry;
    }
    return out;
  }
  return rawStages;
}

export function normalizeSearchLead(raw: Record<string, unknown>): LeadSearchItem {
  const id = Number(raw.id);
  const nome =
    (typeof raw.nomeNegocio === "string" && raw.nomeNegocio) ||
    (typeof raw.nome_negocio === "string" && raw.nome_negocio) ||
    `Lead #${id}`;
  const ramo =
    (typeof raw.ramoNegocio === "string" && raw.ramoNegocio) ||
    (typeof raw.ramo_negocio === "string" && raw.ramo_negocio) ||
    null;
  const telefone = typeof raw.telefone === "string" ? raw.telefone : null;
  const endereco = typeof raw.endereco === "string" ? raw.endereco : null;
  const mapsUrl =
    (typeof raw.mapsUrl === "string" && raw.mapsUrl) ||
    (typeof raw.maps_url === "string" && raw.maps_url) ||
    null;
  const rating = raw.rating !== null && raw.rating !== undefined ? String(raw.rating) : null;
  const reviews = raw.reviews !== null && raw.reviews !== undefined ? String(raw.reviews) : null;
  const previaStatus =
    (typeof raw.previaStatus === "string" && raw.previaStatus) ||
    (typeof raw.previa_status === "string" && raw.previa_status) ||
    null;
  const remoteJid = typeof raw.remoteJid === "string" ? raw.remoteJid : "";
  const hasWhatsApp =
    typeof raw.hasWhatsApp === "boolean"
      ? raw.hasWhatsApp
      : Boolean(telefone?.trim() || (remoteJid && !remoteJid.endsWith("@local")));

  return {
    id,
    nomeNegocio: nome,
    ramoNegocio: ramo,
    telefone,
    endereco,
    mapsUrl,
    rating,
    reviews,
    previaStatus,
    hasWhatsApp,
  };
}

export function isKnownBrokenAutonomousModel(modelRef: string | null | undefined): boolean {
  const lower = (modelRef || "").trim().toLowerCase();
  if (!lower) return false;
  return (
    lower === "gateway:deepseek-chat" ||
    lower === "gateway:deepseek-reasoner" ||
    lower.startsWith("gateway:deepseek-") ||
    lower.includes("ds_internal") ||
    lower.includes("baidu/ernie-5.5-flash-preview") ||
    lower.includes("ernie-5.5")
  );
}

export function filterCompatibleAutonomousModels(
  models: ReadonlyArray<AutonomousAiModel>,
  opts?: { requireVision?: boolean },
): AutonomousAiModel[] {
  const requireVision = opts?.requireVision === true;
  return models.filter(
    (m) =>
      !isKnownBrokenAutonomousModel(m.id) &&
      !isKnownBrokenAutonomousModel(m.rawId) &&
      m.supportsTools !== false &&
      (!requireVision || m.supportsVision !== false),
  );
}

/**
 * Busca a telemetria real em tempo real (últimas 6h na VPS) para um modelRef,
 * de forma neutra e case-insensitive (sem juízo de valor ou lista hardcoded).
 */
export function lookupSiteModelTelemetry(
  telemetryMap: Record<string, SiteBuilderModelTelemetry> | null | undefined,
  modelRef: string | null | undefined,
): SiteBuilderModelTelemetry | null {
  if (!telemetryMap || !modelRef) return null;
  const clean = modelRef.trim().toLowerCase();
  if (!clean) return null;
  for (const [key, value] of Object.entries(telemetryMap)) {
    const keyLower = key.trim().toLowerCase();
    if (keyLower === clean || keyLower === `gemini:${clean}` || `gemini:${keyLower}` === clean) {
      return value;
    }
  }
  return null;
}

/**
 * Formata um resumo factual (capacidade em tempo real + telemetria real da VPS) para um modelo.
 * Retorna string vazia se não houver metadado adicional relevante.
 */
export function formatLiveModelSignalPt(
  modelRef: string | null | undefined,
  catalog: ReadonlyArray<AutonomousAiModel>,
  telemetryMap?: Record<string, SiteBuilderModelTelemetry> | null,
): string {
  const clean = (modelRef || "").trim();
  if (!clean) return "";
  const matched = catalog.find(
    (m) => m.id.toLowerCase() === clean.toLowerCase() || m.rawId?.toLowerCase() === clean.toLowerCase(),
  );
  const parts: string[] = [];
  if (matched?.supportsVision === true) {
    parts.push("Visão multimodal ativa (lê .impeccable/review/*.png)");
  } else if (matched?.supportsVision === false) {
    parts.push("Sem visão reportada pelo provedor (valida via detector + check físico)");
  }

  const stats = lookupSiteModelTelemetry(telemetryMap, clean);
  if (stats && (stats.siteSuccessCount > 0 || stats.siteFailureCount > 0)) {
    const pieces = [`${stats.siteSuccessCount} OK`, `${stats.siteFailureCount} falha(s)`];
    if (typeof stats.siteLastQaScore === "number") {
      pieces.push(`último QA ${stats.siteLastQaScore}/100`);
    }
    if (typeof stats.ewmaLatencyMs === "number" && stats.ewmaLatencyMs > 0) {
      pieces.push(`~${formatDurationMs(stats.ewmaLatencyMs)}`);
    }
    if (stats.quarantined) {
      pieces.push("em quarentena temporária");
    } else if (stats.inCooldown) {
      pieces.push("em cooldown temporário");
    }
    parts.push(`Histórico VPS (6h): ${pieces.join(" · ")}`);
  }

  return parts.join(" · ");
}

export function formatRetryCountdownPt(
  iso: string | null | undefined,
  nowMs = Date.now(),
): string {
  if (!iso) return "Aguardando nova tentativa";
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return "Aguardando nova tentativa";
  const diffMs = ts - nowMs;
  if (diffMs <= 30_000) return "Próxima tentativa em instantes";
  const mins = Math.max(1, Math.round(diffMs / 60_000));
  if (mins < 60) return `Próxima tentativa em ~${mins} min`;
  const hours = Math.round(mins / 60);
  return `Próxima tentativa em ~${hours}h`;
}

export function formatRelativePt(iso: string | null | undefined): string {
  if (!iso) return "—";
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return "—";
  const diffSec = Math.max(0, Math.round((Date.now() - ts) / 1000));
  if (diffSec < 45) return "agora há pouco";
  const diffMin = Math.round(diffSec / 60);
  if (diffMin < 60) return `há ${diffMin} min`;
  const diffHours = Math.round(diffMin / 60);
  if (diffHours < 24) return `há ${diffHours}h`;
  const diffDays = Math.round(diffHours / 24);
  if (diffDays < 30) return `há ${diffDays}d`;
  return new Date(ts).toLocaleDateString("pt-BR", { day: "2-digit", month: "2-digit", year: "numeric" });
}

export function formatDurationMs(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms) || ms < 0) return "";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const sec = ms / 1000;
  if (sec < 60) return `${sec.toFixed(sec < 10 ? 1 : 0).replace(".", ",")}s`;
  const mins = Math.floor(sec / 60);
  const remSec = Math.round(sec % 60);
  return remSec > 0 ? `${mins}m ${remSec}s` : `${mins}m`;
}

export function formatElapsedSince(iso: string | null | undefined): string {
  if (!iso) return "0s";
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return "0s";
  return formatDurationMs(Math.max(0, Date.now() - ts));
}

export function formatBytesPt(bytes: number | null | undefined): string {
  if (!bytes || !Number.isFinite(bytes) || bytes <= 0) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1).replace(".", ",")} MB`;
}

export function formatRemainingTtl(iso: string | null | undefined): string {
  if (!iso) return "Sem expiração definida";
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return "—";
  const diffMs = ts - Date.now();
  if (diffMs <= 0) return "Expirado";
  const hours = Math.round(diffMs / (1000 * 60 * 60));
  if (hours < 24) return `Expira em ${Math.max(1, hours)}h`;
  const days = Math.round(hours / 24);
  return `Expira em ${days} dia${days > 1 ? "s" : ""}`;
}

export async function triggerZipDownload(leadId: number, fallbackName?: string): Promise<void> {
  const res = await sitesApiRequest<{
    ok: boolean;
    downloadUrl?: string;
    fileName?: string;
    error?: string;
  }>(`/api/sites/previews/${leadId}/zip`);
  if (!res.downloadUrl) {
    throw new SitesApiError(res.error || "Link de download do ZIP indisponível.", 500);
  }
  const anchor = document.createElement("a");
  anchor.href = res.downloadUrl;
  anchor.download = res.fileName || fallbackName || `previa-${leadId}.zip`;
  anchor.rel = "noopener noreferrer";
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
}
