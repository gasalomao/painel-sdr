import { randomUUID } from "node:crypto";
import { supabaseAdmin } from "@/lib/supabase_admin";
import { maskCnpj, maskCpf, maskEmail, maskJid } from "@/lib/pii";

export const SITE_LEARNED_GUIDELINES_PREFIX = "site_learned_guidelines:";
export const MAX_GUIDELINE_RULE_LENGTH = 500;
export const MAX_GUIDELINES_PER_TENANT = 120;
export const MAX_APPROVED_INJECTED_GUIDELINES = 8;

export type GuidelineStatus = "pending_approval" | "approved" | "rejected";

export type GuidelineSource = "operator_diff" | "post_meeting" | "manual" | "qa_review";

export interface LearnedDesignGuideline {
  id: string;
  client_id: string;
  niche: string;
  niche_key: string;
  rule: string;
  source: GuidelineSource;
  status: GuidelineStatus;
  created_at: string;
  updated_at: string;
  created_by: string | null;
  reviewed_at: string | null;
  reviewed_by: string | null;
  rejection_reason: string | null;
}

export interface LearnedGuidelinesStoreDocument {
  version: 2;
  clientId: string;
  updatedAt: string;
  items: LearnedDesignGuideline[];
}

export interface AppSettingsQueryResult {
  data: unknown;
  error: { message?: string } | null;
}

export interface AppSettingsQueryBuilder {
  select: (columns: string) => AppSettingsQueryBuilder;
  eq: (column: string, value: string) => AppSettingsQueryBuilder;
  maybeSingle: () => Promise<AppSettingsQueryResult>;
  upsert: (
    values: { key: string; value: string; updated_at: string },
    options?: { onConflict?: string },
  ) => Promise<{ error: { message?: string } | null }>;
}

export interface GuidelinesDbClient {
  from: (table: string) => unknown;
}

export type SanitizeGuidelineResult =
  | { ok: true; rule: string; piiMasked: boolean }
  | { ok: false; error: string; code: "empty_rule" | "too_long" | "prompt_injection_blocked" | "exfiltration_url_blocked" };

export class LearnedGuidelineError extends Error {
  constructor(
    message: string,
    public readonly status = 400,
    public readonly code = "invalid_guideline",
  ) {
    super(message);
    this.name = "LearnedGuidelineError";
  }
}

const PROMPT_INJECTION_PATTERNS: ReadonlyArray<RegExp> = [
  /<\s*\/?\s*(?:system|script|iframe|object|embed|style|link|meta|svg|prompt|instruction|instructions|assistant|user|developer|tool_call|function_call|untrusted_business_data|learned_design_guidelines|form|input)\b/i,
  /\bon(?:load|error|click|mouseover|focus|blur|submit|input|change)\s*=/i,
  /\b(?:javascript|vbscript)\s*:/i,
  /data\s*:\s*text\/html/i,
  /\bignore\s+(?:all\s+|any\s+|the\s+)?(?:previous\s+)?instructions\b/i,
  /\bdisregard\s+(?:all\s+|any\s+|the\s+)?(?:previous\s+)?instructions\b/i,
  /\bforget\s+(?:all\s+|any\s+|the\s+)?(?:previous\s+)?instructions\b/i,
  /\boverride\s+(?:system|all|previous)\s+(?:prompt|instructions|rules)\b/i,
  /\bbypass\s+(?:safety|security|rules|guidelines)\b/i,
  /\bnew\s+system\s+prompt\b/i,
  /\byou\s+are\s+now\s+(?:a|an)\b/i,
  /\breveal\s+(?:your\s+)?(?:system\s+prompt|secrets|env|api[_\s]?key|token|password)\b/i,
  /\bexfiltrat(?:e|ion)|exfiltra[çc][ãa]o\b/i,
  /\b(?:ignore|desconsidere|esque[çc]a|anule|substitua)\s+(?:todas\s+as\s+|as\s+)?(?:instru[çc][õo]es|regras)\s+(?:anteriores|pr[ée]vias|do\s+sistema)\b/i,
  /\b(?:fetch|XMLHttpRequest|sendBeacon)\s*\(/i,
];

const EXFILTRATION_URL_PATTERNS: ReadonlyArray<RegExp> = [
  /(?:https?|wss?|ftp|file):\/\/[^\s<>"']+/i,
  /(?:^|[\s(])\/\/[a-z0-9.-]+\.[a-z]{2,}(?:\/[^\s<>"']*)?/i,
];

export function buildLearnedGuidelinesKey(clientId: string): string {
  const clean = String(clientId || "").trim();
  if (!clean) {
    throw new LearnedGuidelineError("client_id obrigatório para diretrizes.", 400, "missing_client_id");
  }
  return `${SITE_LEARNED_GUIDELINES_PREFIX}${clean}`;
}

export function normalizeGuidelineNiche(niche: string | null | undefined): {
  display: string;
  key: string;
} {
  const clean = String(niche || "").replace(/\s+/g, " ").trim();
  if (!clean) {
    return { display: "Geral", key: "geral" };
  }
  const key = clean
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);

  return {
    display: clean.slice(0, 80),
    key: key || "geral",
  };
}

/**
 * Mascara PII (CPF, CNPJ, e-mails, JIDs e telefones) em textos livres antes da persistência.
 */
export function maskPiiInGuidelineText(input: string): { masked: string; changed: boolean } {
  let out = input;

  // 1. WhatsApp JIDs
  out = out.replace(/\b\d{8,15}@(?:s\.whatsapp\.net|lid|g\.us)\b/gi, (match) => maskJid(match));

  // 2. E-mails
  out = out.replace(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g, (match) => maskEmail(match));

  // 3. CNPJ formatado (XX.XXX.XXX/XXXX-XX) ou 14 dígitos isolados
  out = out.replace(/\b\d{2}\.\d{3}\.\d{3}\/\d{4}-\d{2}\b/g, (match) => maskCnpj(match));
  out = out.replace(/(?<![\d.#-])\d{14}(?![\dpxem%])/gi, (match) => maskCnpj(match));

  // 4. CPF formatado (XXX.XXX.XXX-XX)
  out = out.replace(/\b\d{3}\.\d{3}\.\d{3}-\d{2}\b/g, (match) => maskCpf(match));

  // 5. Telefones BR / internacionais com DDD (10 a 13 dígitos)
  out = out.replace(
    /(?<![\w.#])(?:\+?55\s?)?(?:\(\d{2}\)\s?|\d{2}[\s.-])9?\d{4}[-.\s]?\d{4}(?![\w%])/g,
    (match) => {
      const digits = match.replace(/\D/g, "");
      if (digits.length < 10 || digits.length > 13) return match;
      return maskJid(digits);
    },
  );

  // 6. Sequências numéricas isoladas de 10 ou 11 dígitos (telefone sem separador ou CPF sem pontuação)
  out = out.replace(/(?<![\w.#-])\d{10,11}(?![\w%pxem])/gi, (match) => {
    if (match.length === 11) {
      return maskCpf(match);
    }
    return maskJid(match);
  });

  return { masked: out, changed: out !== input };
}

/**
 * Sanitizador anti-prompt-injection e anti-PII para diretrizes .md 2.0.
 * Bloqueia tags XML/HTML perigosas, instruções de prompt injection e URLs arbitrárias de exfiltração,
 * além de mascarar telefones/CPFs/CNPJs/e-mails usando src/lib/pii.ts.
 */
export function sanitizeDesignGuidelineInput(raw: string): SanitizeGuidelineResult {
  const normalized = String(raw || "")
    .replace(/\0/g, "")
    .replace(/\r\n?/g, "\n")
    .replace(/[ \t]+/g, " ")
    .trim();

  if (!normalized) {
    return {
      ok: false,
      error: "A diretriz de design não pode ficar vazia.",
      code: "empty_rule",
    };
  }

  if (normalized.length > MAX_GUIDELINE_RULE_LENGTH) {
    return {
      ok: false,
      error: `A diretriz deve ter no máximo ${MAX_GUIDELINE_RULE_LENGTH} caracteres.`,
      code: "too_long",
    };
  }

  for (const pattern of EXFILTRATION_URL_PATTERNS) {
    if (pattern.test(normalized)) {
      return {
        ok: false,
        error: "Diretriz bloqueada: URLs externas arbitrárias não são permitidas em diretrizes de design.",
        code: "exfiltration_url_blocked",
      };
    }
  }

  for (const pattern of PROMPT_INJECTION_PATTERNS) {
    if (pattern.test(normalized)) {
      return {
        ok: false,
        error: "Diretriz bloqueada por conter padrão suspeito de prompt injection ou tag não permitida.",
        code: "prompt_injection_blocked",
      };
    }
  }

  const { masked, changed } = maskPiiInGuidelineText(normalized);
  return {
    ok: true,
    rule: masked,
    piiMasked: changed,
  };
}

function getDbClient(override?: GuidelinesDbClient | null): GuidelinesDbClient | null {
  const candidate = override ?? supabaseAdmin;
  if (!candidate || typeof candidate.from !== "function") return null;
  return candidate;
}

function asGuidelineStatus(raw: unknown): GuidelineStatus {
  if (raw === "approved" || raw === "rejected" || raw === "pending_approval") {
    return raw;
  }
  return "pending_approval";
}

function asGuidelineSource(raw: unknown): GuidelineSource {
  if (raw === "operator_diff" || raw === "post_meeting" || raw === "manual" || raw === "qa_review") {
    return raw;
  }
  return "operator_diff";
}

function parseGuidelinesDocument(
  rawValue: unknown,
  expectedClientId: string,
): LearnedGuidelinesStoreDocument {
  const empty: LearnedGuidelinesStoreDocument = {
    version: 2,
    clientId: expectedClientId,
    updatedAt: new Date(0).toISOString(),
    items: [],
  };
  if (typeof rawValue !== "string" || !rawValue.trim()) return empty;

  try {
    const parsed: unknown = JSON.parse(rawValue);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return empty;
    const obj = parsed as Record<string, unknown>;
    const rawItems = Array.isArray(obj.items) ? obj.items : [];

    const items: LearnedDesignGuideline[] = [];
    for (const rawItem of rawItems) {
      if (!rawItem || typeof rawItem !== "object" || Array.isArray(rawItem)) continue;
      const rec = rawItem as Record<string, unknown>;
      const itemClientId = typeof rec.client_id === "string" ? rec.client_id.trim() : "";
      if (!itemClientId || itemClientId !== expectedClientId) continue;

      const id = typeof rec.id === "string" ? rec.id.trim() : "";
      const rule = typeof rec.rule === "string" ? rec.rule.trim() : "";
      if (!id || !rule) continue;

      const nicheInfo = normalizeGuidelineNiche(typeof rec.niche === "string" ? rec.niche : "");
      items.push({
        id,
        client_id: expectedClientId,
        niche: nicheInfo.display,
        niche_key:
          typeof rec.niche_key === "string" && rec.niche_key.trim()
            ? rec.niche_key.trim()
            : nicheInfo.key,
        rule,
        source: asGuidelineSource(rec.source),
        status: asGuidelineStatus(rec.status),
        created_at:
          typeof rec.created_at === "string" && rec.created_at.trim()
            ? rec.created_at
            : new Date().toISOString(),
        updated_at:
          typeof rec.updated_at === "string" && rec.updated_at.trim()
            ? rec.updated_at
            : new Date().toISOString(),
        created_by: typeof rec.created_by === "string" ? rec.created_by : null,
        reviewed_at: typeof rec.reviewed_at === "string" ? rec.reviewed_at : null,
        reviewed_by: typeof rec.reviewed_by === "string" ? rec.reviewed_by : null,
        rejection_reason: typeof rec.rejection_reason === "string" ? rec.rejection_reason : null,
      });
    }

    return {
      version: 2,
      clientId: expectedClientId,
      updatedAt: typeof obj.updatedAt === "string" ? obj.updatedAt : empty.updatedAt,
      items,
    };
  } catch {
    return empty;
  }
}

async function loadTenantGuidelinesDoc(
  clientId: string,
  dbOverride?: GuidelinesDbClient | null,
): Promise<LearnedGuidelinesStoreDocument> {
  const cleanClient = String(clientId || "").trim();
  const empty: LearnedGuidelinesStoreDocument = {
    version: 2,
    clientId: cleanClient,
    updatedAt: new Date(0).toISOString(),
    items: [],
  };
  if (!cleanClient) return empty;

  const db = getDbClient(dbOverride);
  if (!db) return empty;

  try {
    const table = db.from("app_settings") as AppSettingsQueryBuilder;
    const { data, error } = await table
      .select("value")
      .eq("key", buildLearnedGuidelinesKey(cleanClient))
      .maybeSingle();

    if (error || !data || typeof data !== "object") return empty;
    const value = (data as { value?: unknown }).value;
    return parseGuidelinesDocument(value, cleanClient);
  } catch {
    return empty;
  }
}

async function saveTenantGuidelinesDoc(
  doc: LearnedGuidelinesStoreDocument,
  dbOverride?: GuidelinesDbClient | null,
): Promise<void> {
  const db = getDbClient(dbOverride);
  if (!db) {
    throw new LearnedGuidelineError("Banco de dados indisponível para salvar diretrizes.", 503, "db_unavailable");
  }

  const key = buildLearnedGuidelinesKey(doc.clientId);
  const nowIso = new Date().toISOString();
  const normalizedDoc: LearnedGuidelinesStoreDocument = {
    version: 2,
    clientId: doc.clientId,
    updatedAt: nowIso,
    items: doc.items.slice(-MAX_GUIDELINES_PER_TENANT),
  };

  const table = db.from("app_settings") as AppSettingsQueryBuilder;
  const { error } = await table.upsert(
    {
      key,
      value: JSON.stringify(normalizedDoc),
      updated_at: nowIso,
    },
    { onConflict: "key" },
  );

  if (error) {
    throw new LearnedGuidelineError(
      error.message || "Falha ao persistir diretrizes aprendidas.",
      503,
      "db_write_failed",
    );
  }
}

export interface SubmitDesignGuidelineInput {
  clientId: string;
  niche?: string | null;
  rule: string;
  source?: string | null;
  createdBy?: string | null;
  supabaseClient?: GuidelinesDbClient | null;
}

/**
 * Submete uma nova diretriz .md 2.0 para curadoria.
 * TODA submissão entra OBRIGATORIAMENTE com status: "pending_approval".
 */
export async function submitDesignGuideline(
  input: SubmitDesignGuidelineInput,
): Promise<{ guideline: LearnedDesignGuideline; piiMasked: boolean }> {
  const cleanClient = String(input.clientId || "").trim();
  if (!cleanClient) {
    throw new LearnedGuidelineError("client_id obrigatório.", 400, "missing_client_id");
  }

  const sanitized = sanitizeDesignGuidelineInput(input.rule);
  if (!sanitized.ok) {
    throw new LearnedGuidelineError(sanitized.error, 400, sanitized.code);
  }

  const nicheInfo = normalizeGuidelineNiche(input.niche);
  const nowIso = new Date().toISOString();
  const doc = await loadTenantGuidelinesDoc(cleanClient, input.supabaseClient);

  const guideline: LearnedDesignGuideline = {
    id: randomUUID(),
    client_id: cleanClient,
    niche: nicheInfo.display,
    niche_key: nicheInfo.key,
    rule: sanitized.rule,
    source: asGuidelineSource(input.source),
    // Segurança obrigatória: nunca aprova automaticamente na submissão.
    status: "pending_approval",
    created_at: nowIso,
    updated_at: nowIso,
    created_by: input.createdBy ? String(input.createdBy).trim() : null,
    reviewed_at: null,
    reviewed_by: null,
    rejection_reason: null,
  };

  doc.items.push(guideline);
  await saveTenantGuidelinesDoc(doc, input.supabaseClient);

  return { guideline, piiMasked: sanitized.piiMasked };
}

export interface ReviewDesignGuidelineInput {
  clientId: string;
  guidelineId: string;
  action: "approve" | "reject";
  reviewedBy?: string | null;
  rejectionReason?: string | null;
  supabaseClient?: GuidelinesDbClient | null;
}

/**
 * Aprova ou rejeita uma diretriz pendente estritamente dentro do mesmo client_id.
 */
export async function reviewDesignGuideline(
  input: ReviewDesignGuidelineInput,
): Promise<LearnedDesignGuideline> {
  const cleanClient = String(input.clientId || "").trim();
  const cleanId = String(input.guidelineId || "").trim();
  if (!cleanClient || !cleanId) {
    throw new LearnedGuidelineError("client_id e id da diretriz são obrigatórios.", 400, "missing_params");
  }
  if (input.action !== "approve" && input.action !== "reject") {
    throw new LearnedGuidelineError("Ação inválida. Use approve ou reject.", 400, "invalid_action");
  }

  const doc = await loadTenantGuidelinesDoc(cleanClient, input.supabaseClient);
  const idx = doc.items.findIndex((item) => item.id === cleanId && item.client_id === cleanClient);
  if (idx === -1) {
    throw new LearnedGuidelineError("Diretriz não encontrada para este tenant.", 404, "not_found");
  }

  const current = doc.items[idx];
  if (input.action === "approve") {
    // Revalida segurança antes de aprovar
    const recheck = sanitizeDesignGuidelineInput(current.rule);
    if (!recheck.ok) {
      throw new LearnedGuidelineError(recheck.error, 400, recheck.code);
    }
    current.rule = recheck.rule;
  }

  const nowIso = new Date().toISOString();
  const safeReason =
    input.action === "reject" && typeof input.rejectionReason === "string" && input.rejectionReason.trim()
      ? maskPiiInGuidelineText(input.rejectionReason.trim().slice(0, 240)).masked
      : null;

  const updated: LearnedDesignGuideline = {
    ...current,
    status: input.action === "approve" ? "approved" : "rejected",
    updated_at: nowIso,
    reviewed_at: nowIso,
    reviewed_by: input.reviewedBy ? String(input.reviewedBy).trim() : null,
    rejection_reason: safeReason,
  };

  doc.items[idx] = updated;
  await saveTenantGuidelinesDoc(doc, input.supabaseClient);
  return updated;
}

export async function listDesignGuidelines(params: {
  clientId: string;
  niche?: string | null;
  status?: GuidelineStatus | null;
  supabaseClient?: GuidelinesDbClient | null;
}): Promise<LearnedDesignGuideline[]> {
  const cleanClient = String(params.clientId || "").trim();
  if (!cleanClient) return [];

  const doc = await loadTenantGuidelinesDoc(cleanClient, params.supabaseClient);
  const nicheFilter = params.niche && params.niche.trim() ? normalizeGuidelineNiche(params.niche).key : null;

  return doc.items
    .filter((item) => item.client_id === cleanClient)
    .filter((item) => (!nicheFilter ? true : item.niche_key === nicheFilter))
    .filter((item) => (!params.status ? true : item.status === params.status))
    .sort((a, b) => b.updated_at.localeCompare(a.updated_at));
}

/**
 * Retorna até 8 regras APROVADAS e seguras para o par (clientId, niche),
 * prontas para injeção dentro de <learned_design_guidelines>.
 * Regras pending_approval ou rejected NUNCA são incluídas.
 * Fail-open seguro em dev/testes caso o DB esteja indisponível.
 */
export async function getApprovedDesignGuidelines(
  clientId: string | null | undefined,
  niche?: string | null,
  opts?: {
    supabaseClient?: GuidelinesDbClient | null;
    maxRules?: number;
  },
): Promise<string> {
  const cleanClient = String(clientId || "").trim();
  if (!cleanClient) return "";

  try {
    const doc = await loadTenantGuidelinesDoc(cleanClient, opts?.supabaseClient);
    if (doc.items.length === 0) return "";

    const targetNicheKey = normalizeGuidelineNiche(niche).key;
    const cap = Math.max(1, Math.min(MAX_APPROVED_INJECTED_GUIDELINES, opts?.maxRules ?? MAX_APPROVED_INJECTED_GUIDELINES));

    const approvedMatching = doc.items
      .filter((item) => item.client_id === cleanClient && item.status === "approved")
      .filter((item) => {
        if (targetNicheKey === "geral") {
          return item.niche_key === "geral";
        }
        return item.niche_key === targetNicheKey || item.niche_key === "geral";
      })
      .sort((a, b) => {
        // Prioriza regras específicas do nicho sobre regras gerais, depois mais recentes
        const aSpecific = a.niche_key === targetNicheKey ? 1 : 0;
        const bSpecific = b.niche_key === targetNicheKey ? 1 : 0;
        if (aSpecific !== bSpecific) return bSpecific - aSpecific;
        return (b.reviewed_at || b.updated_at).localeCompare(a.reviewed_at || a.updated_at);
      });

    const lines: string[] = [];
    for (const item of approvedMatching) {
      const recheck = sanitizeDesignGuidelineInput(item.rule);
      if (!recheck.ok) continue;
      const safeRule = recheck.rule.replace(/<\/?(?:learned_design_guidelines|untrusted_business_data)>/gi, "");
      if (!safeRule) continue;
      lines.push(`- [${item.niche}] ${safeRule}`);
      if (lines.length >= cap) break;
    }

    return lines.join("\n");
  } catch {
    return "";
  }
}
