/**
 * Funções PURAS do agente — extraídas de `app/api/agent/process/route.ts`
 * pra serem testáveis em isolamento (sem DB, sem Gemini, sem efeito colateral).
 *
 * Mantêm o MESMO comportamento da rota. Qualquer mudança aqui afeta o agente
 * em produção — cobertas por `__tests__/agent-helpers.test.ts`.
 */

export type FunnelStage = {
  id?: string | number;
  title?: string;
  condition_variable?: string | null;
  condition_operator?: "equals" | "not_equals" | "contains" | null;
  condition_value?: string | null;
  [k: string]: any;
};

export type FunnelResolution = {
  activeStage: FunnelStage | null;
  currentStageIndex: number;
  skippedStages: number[];
};

const SAFETY_CLASSIFICATION_RE =
  /(?:^|[\r\n{,])[\t "'`*_#>\-]*(?:user|response)[\t _]+safety["'`*_\t ]*:[\t "'`*_]*(?:safe|unsafe)\b/i;

const METADATA_KEYS = new Set([
  "thought",
  "thinking",
  "reasoning",
  "analysis",
  "rationale",
  "chain_of_thought",
  "scratchpad",
  "internal_notes",
  "internal_note",
  "notes",
  "debug",
  "intent",
  "detected_intent",
  "stage",
  "funnel_stage",
  "step",
  "tone",
  "sentiment",
  "emotion",
  "confidence",
  "score",
  "status",
  "state",
  "action",
  "next_action",
  "should_pause",
  "pause",
  "handover",
  "handoff",
  "escalate",
  "language",
  "lang",
  "locale",
  "channel",
  "platform",
  "lead_id",
  "session_id",
  "agent_id",
  "metadata",
  "meta",
  "tags",
  "flags",
  "variables",
  "captured_variables",
  "extracted_variables",
  "tool",
  "tool_name",
  "tool_calls",
  "tool_call",
  "function_call",
  "function",
  "arguments",
  "args",
  "parameters",
  "params",
  "error",
  "err",
  "ok",
  "success",
  "type",
  "role",
  "sender",
  "model",
  "usage",
  "provider",
  "finish_reason",
  "timestamp",
  "created_at",
  "id",
  "uuid",
  "reason",
  "category",
]);

const CONVERSATIONAL_KEYS = new Set([
  "greeting",
  "saudacao",
  "opening",
  "abertura",
  "intro",
  "introduction",
  "introducao",
  "hook",
  "contextual_hook",
  "gancho",
  "context",
  "body",
  "corpo",
  "message",
  "messages",
  "mensagem",
  "mensagens",
  "reply",
  "replies",
  "resposta",
  "respostas",
  "response",
  "responses",
  "text",
  "texto",
  "content",
  "conteudo",
  "answer",
  "pitch",
  "offer",
  "oferta",
  "proposal",
  "proposta",
  "details",
  "detalhes",
  "value_prop",
  "closing",
  "fechamento",
  "cta",
  "call_to_action",
  "chamada",
  "question",
  "pergunta",
  "next_step",
  "proximo_passo",
  "follow_up",
  "followup",
  "outro",
  "sign_off",
  "chunks",
  "bubbles",
  "parts",
  "partes",
  "paragraphs",
  "paragrafos",
  "lines",
  "linhas",
  "final_message",
  "mensagem_final",
  "rewritten",
  "rewritten_message",
  "output",
]);

const WRAPPER_KEYS = new Set([
  "data",
  "result",
  "payload",
  "response",
  "output",
  "reply",
  "message",
  "messages",
  "bubbles",
  "chunks",
  "parts",
]);

const TOOL_NAME_KEYS = new Set(["name", "tool", "tool_name", "function"]);
const TOOL_ARGS_KEYS = new Set(["arguments", "args", "parameters", "params", "input"]);
const TOOL_CONTAINER_KEYS = new Set(["tool_calls", "function_call", "tool_call"]);

function normalizeStructuredKey(key: string): string {
  return key.trim().toLowerCase().replace(/[\s-]+/g, "_");
}

function stripCodeFences(text: string): string {
  return String(text || "")
    .trim()
    .replace(/^```[\w-]*[ \t]*\r?\n?/g, "")
    .replace(/\r?\n?```$/g, "")
    .trim();
}

function finalizeSanitizedText(text: string): string {
  return text
    .replace(/\{\{[^}]*\}\}/g, "")
    .replace(/[ \t]{2,}/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isLikelyHumanSentence(value: string): boolean {
  const trimmed = value.trim();
  if (trimmed.length < 2) return false;
  if (!/[a-zA-ZÀ-ÿ]/.test(trimmed)) return false;
  if (/^https?:\/\/\S+$/i.test(trimmed)) return false;
  if (/^[a-z0-9]+(?:[_:-][a-z0-9]+)+$/i.test(trimmed)) return false;
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(trimmed)) return false;
  if (/^\d{4}-\d{2}-\d{2}(?:T|\s|$)/.test(trimmed)) return false;
  return /\S+\s+\S+/.test(trimmed) || /[.!?]/.test(trimmed);
}

function hasSafetyKey(value: unknown, depth = 0): boolean {
  if (depth > 3 || value == null) return false;
  if (Array.isArray(value)) {
    return value.some((item) => hasSafetyKey(item, depth + 1));
  }
  if (!isPlainRecord(value)) return false;
  for (const [k, v] of Object.entries(value)) {
    const norm = normalizeStructuredKey(k);
    if (norm === "user_safety" || norm === "response_safety") return true;
    if (hasSafetyKey(v, depth + 1)) return true;
  }
  return false;
}

function isToolCallJsonObject(obj: Record<string, unknown>): boolean {
  const normalizedKeys = Object.keys(obj).map(normalizeStructuredKey);
  if (normalizedKeys.some((k) => CONVERSATIONAL_KEYS.has(k))) return false;
  if (normalizedKeys.some((k) => TOOL_CONTAINER_KEYS.has(k))) return true;
  const hasToolName = normalizedKeys.some((k) => TOOL_NAME_KEYS.has(k));
  const hasToolArgs = normalizedKeys.some((k) => TOOL_ARGS_KEYS.has(k));
  return hasToolName && hasToolArgs;
}

function pushUniquePart(parts: string[], candidate: string): void {
  const trimmed = candidate.trim();
  if (!trimmed) return;
  if (parts.length > 0 && parts[parts.length - 1] === trimmed) return;
  parts.push(trimmed);
}

function extractConversationalParts(
  value: unknown,
  parts: string[],
  depth = 0,
  fromConversationalKey = false,
): void {
  if (depth > 3 || value == null) return;

  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return;
    if (fromConversationalKey || isLikelyHumanSentence(trimmed)) {
      pushUniquePart(parts, trimmed);
    }
    return;
  }

  if (Array.isArray(value)) {
    for (const item of value) {
      if (typeof item === "string") {
        extractConversationalParts(item, parts, depth + 1, fromConversationalKey);
      } else if (isPlainRecord(item) && !isToolCallJsonObject(item)) {
        extractConversationalParts(item, parts, depth + 1, fromConversationalKey);
      }
    }
    return;
  }

  if (!isPlainRecord(value)) return;
  if (isToolCallJsonObject(value)) return;

  for (const [rawKey, rawVal] of Object.entries(value)) {
    const key = normalizeStructuredKey(rawKey);
    if (METADATA_KEYS.has(key)) continue;
    if (rawVal == null || typeof rawVal === "boolean" || typeof rawVal === "number") continue;

    const isConversational = CONVERSATIONAL_KEYS.has(key);
    const isWrapper = WRAPPER_KEYS.has(key);

    if (typeof rawVal === "string") {
      extractConversationalParts(rawVal, parts, depth + 1, isConversational);
    } else if (Array.isArray(rawVal)) {
      extractConversationalParts(rawVal, parts, depth + 1, isConversational);
    } else if (isPlainRecord(rawVal)) {
      if (isConversational || isWrapper || !isToolCallJsonObject(rawVal)) {
        extractConversationalParts(rawVal, parts, depth + 1, isConversational);
      }
    }
  }
}

function unescapeJsonStringFragment(fragment: string): string {
  return fragment
    .replace(/\\"/g, '"')
    .replace(/\\n/g, "\n")
    .replace(/\\r/g, "\r")
    .replace(/\\t/g, "\t")
    .replace(/\\\\/g, "\\");
}

function extractFallbackObjectPairs(candidate: string): { hasToolOrTechKeys: boolean; parts: string[] } {
  const parts: string[] = [];
  let hasToolOrTechKeys = false;
  const seenKeys: string[] = [];
  const pairRe = /"([a-zA-Z0-9_\s-]{1,64})"\s*:\s*"((?:[^"\\]|\\.)*)(?:"|$)/g;
  let match: RegExpExecArray | null;

  while ((match = pairRe.exec(candidate)) !== null) {
    const key = normalizeStructuredKey(match[1]);
    seenKeys.push(key);
    const decoded = unescapeJsonStringFragment(match[2]).trim();
    if (METADATA_KEYS.has(key) || TOOL_NAME_KEYS.has(key) || TOOL_ARGS_KEYS.has(key) || TOOL_CONTAINER_KEYS.has(key)) {
      hasToolOrTechKeys = true;
      continue;
    }
    if (!decoded) continue;
    if (CONVERSATIONAL_KEYS.has(key) || isLikelyHumanSentence(decoded)) {
      pushUniquePart(parts, decoded);
    } else {
      hasToolOrTechKeys = true;
    }
  }

  if (seenKeys.length > 0 && seenKeys.some((k) => TOOL_NAME_KEYS.has(k)) && seenKeys.some((k) => TOOL_ARGS_KEYS.has(k))) {
    const hasConv = seenKeys.some((k) => CONVERSATIONAL_KEYS.has(k));
    if (!hasConv) {
      return { hasToolOrTechKeys: true, parts: [] };
    }
  }

  return { hasToolOrTechKeys, parts };
}

function parseLooseJson(candidate: string): { ok: true; value: unknown } | { ok: false } {
  try {
    return { ok: true, value: JSON.parse(candidate) };
  } catch {
    const repaired = candidate.replace(/,\s*([}\]])/g, "$1");
    try {
      return { ok: true, value: JSON.parse(repaired) };
    } catch {
      return { ok: false };
    }
  }
}

export type StructuredReplyResolution =
  | { kind: "plain"; text: string }
  | { kind: "unwrapped"; text: string }
  | { kind: "structured_payload" }
  | { kind: "safety_classification" };

/**
 * Detecta e desenrola respostas estruturadas em JSON (comuns em modelos preview/free),
 * bloqueando classificações técnicas ou tool-calls alucinadas sem afetar texto comum,
 * placeholders de chaves simples `{nome}` ou tags `[IMAGEM: URL]`.
 */
export function unwrapStructuredAgentReply(rawText: string): StructuredReplyResolution {
  const candidate = stripCodeFences(rawText);
  if (!candidate) return { kind: "plain", text: "" };

  if (SAFETY_CLASSIFICATION_RE.test(candidate)) {
    return { kind: "safety_classification" };
  }

  const looksLikeJsonObject =
    candidate.startsWith("{") &&
    (candidate.endsWith("}") || /^\{\s*"[^"]+"\s*:/.test(candidate));
  const looksLikeJsonArray = candidate.startsWith("[") && candidate.endsWith("]");

  if (!looksLikeJsonObject && !looksLikeJsonArray) {
    return { kind: "plain", text: candidate };
  }

  const parsed = parseLooseJson(candidate);
  if (!parsed.ok) {
    if (looksLikeJsonArray) {
      return { kind: "plain", text: candidate };
    }
    if (!/^\{\s*"[^"]+"\s*:/.test(candidate)) {
      return { kind: "plain", text: candidate };
    }
    const fallback = extractFallbackObjectPairs(candidate);
    if (fallback.parts.length > 0) {
      return { kind: "unwrapped", text: fallback.parts.join("\n\n") };
    }
    if (fallback.hasToolOrTechKeys) {
      return { kind: "structured_payload" };
    }
    return { kind: "plain", text: candidate };
  }

  const val = parsed.value;
  if (typeof val === "string") {
    const trimmed = val.trim();
    return trimmed ? { kind: "unwrapped", text: trimmed } : { kind: "structured_payload" };
  }

  if (hasSafetyKey(val)) {
    return { kind: "safety_classification" };
  }

  if (Array.isArray(val)) {
    const objItems = val.filter(isPlainRecord);
    if (objItems.length > 0 && objItems.length === val.length && objItems.every(isToolCallJsonObject)) {
      return { kind: "structured_payload" };
    }
    const parts: string[] = [];
    for (const item of val) {
      if (typeof item === "string") {
        const trimmed = item.trim();
        if (trimmed && /[a-zA-ZÀ-ÿ]/.test(trimmed) && !/^[a-z0-9]+(?:[_:-][a-z0-9]+)+$/i.test(trimmed)) {
          pushUniquePart(parts, trimmed);
        }
      } else if (isPlainRecord(item) && !isToolCallJsonObject(item)) {
        extractConversationalParts(item, parts, 1, false);
      }
    }
    return parts.length > 0 ? { kind: "unwrapped", text: parts.join("\n\n") } : { kind: "structured_payload" };
  }

  if (!isPlainRecord(val)) {
    return { kind: "structured_payload" };
  }

  if (isToolCallJsonObject(val)) {
    return { kind: "structured_payload" };
  }

  const parts: string[] = [];
  extractConversationalParts(val, parts, 0, false);
  if (parts.length > 0) {
    return { kind: "unwrapped", text: parts.join("\n\n") };
  }
  return { kind: "structured_payload" };
}

export function sanitizeAgentAnswer(text: string): string {
  const resolution = unwrapStructuredAgentReply(text);
  if (resolution.kind === "structured_payload" || resolution.kind === "safety_classification") {
    return "";
  }
  return finalizeSanitizedText(resolution.text);
}

/**
 * Compacta espaços horizontais e linhas em branco excedentes do prompt de sistema
 * preservando quebras de parágrafo (\n\n), cabeçalhos Markdown e tags XML.
 */
export function minifyPromptMaster(prompt: string): string {
  if (!prompt) return "";
  return prompt
    .replace(/\r\n?/g, "\n")
    .replace(/\n[ \t]+/g, "\n")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/[ \t]{2,}/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export type AgentOutputDecision =
  | { send: true; text: string }
  | { send: false; suppressed: "empty_output" | "tool_loop_exhausted" | "safety_classification" | "structured_payload" };

export function resolveAgentOutput(text: string, pendingToolCalls: number): AgentOutputDecision {
  if (pendingToolCalls > 0) return { send: false, suppressed: "tool_loop_exhausted" };
  const resolution = unwrapStructuredAgentReply(text);
  if (resolution.kind === "safety_classification") {
    return { send: false, suppressed: "safety_classification" };
  }
  if (resolution.kind === "structured_payload") {
    return { send: false, suppressed: "structured_payload" };
  }
  const sanitized = finalizeSanitizedText(resolution.text);
  // ponytail: bloqueia rótulos conhecidos de moderadores; novas saídas técnicas exigem novos casos de teste.
  if (SAFETY_CLASSIFICATION_RE.test(sanitized)) {
    return { send: false, suppressed: "safety_classification" };
  }
  return sanitized ? { send: true, text: sanitized } : { send: false, suppressed: "empty_output" };
}

export function sandboxSuppressionMessage(suppressed: unknown): string | null {
  if (suppressed === "empty_output") return "Resposta vazia suprimida. Nenhuma mensagem foi enviada.";
  if (suppressed === "tool_loop_exhausted") return "Limite de ferramentas atingido. Nenhuma mensagem foi enviada.";
  if (suppressed === "safety_classification") return "O modelo retornou uma classificação de segurança, não uma resposta de conversa. Nenhuma mensagem foi enviada. Verifique o modelo configurado; se estiver usando seleção automática, teste um modelo de chat específico.";
  if (suppressed === "structured_payload") return "O modelo retornou dados técnicos estruturados (JSON/chamada interna) em vez de uma resposta de conversa. Nenhuma mensagem foi enviada. Verifique o modelo configurado ou o prompt do agente.";
  return null;
}

/**
 * Avança pelas etapas do funil a partir de `startIndex`, pulando as que não
 * batem a condição (equals / not_equals / contains, case-insensitive) e
 * registrando os índices pulados. Para na 1ª etapa cuja condição é satisfeita.
 *
 * Pura: não muta os argumentos (clona skippedStages).
 */
export function resolveFunnelStage(
  leadStages: FunnelStage[] | null | undefined,
  currentVariables: Record<string, any>,
  startIndex: number,
  skippedStagesInput: number[] = []
): FunnelResolution {
  const skippedStages = [...skippedStagesInput];
  let currentStageIndex = startIndex;
  let activeStage: FunnelStage | null = null;

  if (leadStages && leadStages.length > 0) {
    while (currentStageIndex < leadStages.length) {
      const stage = leadStages[currentStageIndex];

      let conditionMet = true;
      if (stage.condition_variable && stage.condition_operator && stage.condition_value) {
        const varValue = String(currentVariables[stage.condition_variable] || "");
        const targetValue = String(stage.condition_value);
        if (stage.condition_operator === "equals") conditionMet = varValue.toLowerCase() === targetValue.toLowerCase();
        if (stage.condition_operator === "not_equals") conditionMet = varValue.toLowerCase() !== targetValue.toLowerCase();
        if (stage.condition_operator === "contains") conditionMet = varValue.toLowerCase().includes(targetValue.toLowerCase());
      }

      if (conditionMet) {
        activeStage = stage;
        break;
      } else {
        if (!skippedStages.includes(currentStageIndex)) skippedStages.push(currentStageIndex);
        currentStageIndex++;
      }
    }
  }

  return { activeStage, currentStageIndex, skippedStages };
}

/**
 * Verifica se o horário atual está FORA da escala (retorna true = FECHADO).
 * Usa America/Sao_Paulo fixo (servidor roda em UTC). `now` injetável pra teste.
 */
export function checkSchedulesSync(schedulesJSON: any, now: Date = new Date()): boolean {
  if (!schedulesJSON || !Array.isArray(schedulesJSON)) return false;
  const TZ = "America/Sao_Paulo";
  const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone: TZ, weekday: "short", hour: "2-digit", minute: "2-digit", hour12: false, hourCycle: "h23",
  }).formatToParts(now);
  const get = (t: string) => fmt.find((p) => p.type === t)?.value || "";
  const dayMap: Record<string, string> = {
    Sun: "Domingo", Mon: "Segunda-feira", Tue: "Terça-feira", Wed: "Quarta-feira",
    Thu: "Quinta-feira", Fri: "Sexta-feira", Sat: "Sábado",
  };
  const currentDay = dayMap[get("weekday")] || "";
  const hh = String(Number(get("hour"))).padStart(2, "0");
  const currentTime = `${hh}:${get("minute")}`;

  const sched = schedulesJSON.find((s: any) => s.day === currentDay);
  if (!sched || !sched.active) return true; // sem escala no dia ou inativo = FECHADO
  if (currentTime < sched.start || currentTime > sched.end) return true; // fora da janela
  return false; // ABERTO
}

/**
 * Calcula o próximo instante de abertura da escala do agente (em BRT / America/Sao_Paulo).
 * Usado para reagendar follow-ups fora do expediente sem loop a cada tick.
 */
export function computeNextBusinessWindowAt(
  now: Date,
  schedulesJSON: unknown,
  is24h?: boolean,
): Date | null {
  if (is24h !== false || !Array.isArray(schedulesJSON) || schedulesJSON.length === 0) {
    return null;
  }

  const TZ = "America/Sao_Paulo";
  const dayMap: Record<string, string> = {
    Sun: "Domingo",
    Mon: "Segunda-feira",
    Tue: "Terça-feira",
    Wed: "Quarta-feira",
    Thu: "Quinta-feira",
    Fri: "Sexta-feira",
    Sat: "Sábado",
  };

  for (let offsetDays = 0; offsetDays <= 7; offsetDays++) {
    const probe = new Date(now.getTime() + offsetDays * 86_400_000);
    const parts = new Intl.DateTimeFormat("en-CA", {
      timeZone: TZ,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).formatToParts(probe);
    const getDatePart = (type: string) => parts.find((p) => p.type === type)?.value || "";
    const dateStr = `${getDatePart("year")}-${getDatePart("month")}-${getDatePart("day")}`;

    const wd = new Intl.DateTimeFormat("en-US", {
      timeZone: TZ,
      weekday: "short",
    }).formatToParts(probe).find((p) => p.type === "weekday")?.value || "";
    const dayName = dayMap[wd] || "";

    const sched = (schedulesJSON as Array<{ day?: string; active?: boolean; start?: string; end?: string }>).find(
      (s) => s && s.day === dayName,
    );
    if (!sched || !sched.active || typeof sched.start !== "string") continue;
    const startMatch = /^(\d{2}):(\d{2})$/.exec(sched.start.trim());
    if (!startMatch) continue;

    const candidate = new Date(`${dateStr}T${startMatch[1]}:${startMatch[2]}:00-03:00`);
    if (!Number.isNaN(candidate.getTime()) && candidate.getTime() > now.getTime()) {
      return candidate;
    }
  }

  // Fallback conservador caso todos os 7 dias estejam inativos (evita spin de 2 min)
  return new Date(now.getTime() + 60 * 60_000);
}

/** Intensidade do picote: 1 = picota pouco (mensagens maiores) · 5 = picota muito. */
export type SplitIntensity = 1 | 2 | 3 | 4 | 5;

export const DEFAULT_SPLIT_INTENSITY: SplitIntensity = 3;

interface SplitProfile {
  /** Também quebra em quebra de linha simples (não só parágrafo em branco). */
  splitOnLineBreak: boolean;
  /** Tamanho máximo de cada pedaço; acima disso quebra por frase. */
  maxLen: number;
  /** Junta pedaços vizinhos enquanto a soma couber nesse limite (0 = não junta). */
  mergeUpTo: number;
}

const SPLIT_PROFILES: Record<SplitIntensity, SplitProfile> = {
  1: { splitOnLineBreak: false, maxLen: 900, mergeUpTo: 700 },
  2: { splitOnLineBreak: false, maxLen: 600, mergeUpTo: 350 },
  3: { splitOnLineBreak: false, maxLen: 400, mergeUpTo: 0 },
  4: { splitOnLineBreak: true, maxLen: 220, mergeUpTo: 0 },
  5: { splitOnLineBreak: true, maxLen: 110, mergeUpTo: 0 },
};

/** Normaliza qualquer valor salvo (null, string, fora da faixa) para 1–5. */
export function normalizeSplitIntensity(value: unknown): SplitIntensity {
  const n = Math.round(Number(value));
  if (n >= 1 && n <= 5) return n as SplitIntensity;
  return DEFAULT_SPLIT_INTENSITY;
}

const MEDIA_TAG_ANY_RE = /\[(?:IMAGEM|IMAGE|MEDIA|FOTO):\s*https?:\/\/[^\s\]]+\]/i;
const MEDIA_TAG_STANDALONE_RE = /^\s*\[(?:IMAGEM|IMAGE|MEDIA|FOTO):\s*https?:\/\/[^\s\]]+\]\s*$/i;

const ABBREVIATION_END_RE = /\b(?:dr|dra|sr|sra|srta|prof|eng|av|ltda|etc|n[ºo]|ex|obs|p\.ex|seg|ter|qua|qui|sex|sáb|sab|dom)\.$/i;

function coalesceOrphanPieces(pieces: string[], maxLen: number): string[] {
  if (pieces.length <= 1) return pieces;
  const maxMergedLen = Math.max(maxLen + 40, 160);
  const out: string[] = [];

  for (const rawPiece of pieces) {
    const piece = rawPiece.trim();
    if (!piece) continue;
    const prev = out[out.length - 1];
    if (!prev) {
      out.push(piece);
      continue;
    }

    const prevEndsSentence = /[.!?…:"”)]$/.test(prev) && !prev.endsWith("...") && !ABBREVIATION_END_RE.test(prev);
    const nextIsContinuation = /^(?:\.{2,}|[,;:)\]]|[a-záàâãéêíóôõúç])/.test(piece);
    const prevIsTinyOrphan = prev.length < 18 && !/[!?]$/.test(prev);

    const mustMergeContinuation = (!prevEndsSentence && nextIsContinuation) || prev.endsWith("...");
    const canMergeTiny = prevIsTinyOrphan && prev.length + 1 + piece.length <= maxMergedLen;

    if (mustMergeContinuation || canMergeTiny) {
      if (piece.startsWith("...") && prev.length <= 8 && !/[.!?]$/.test(prev)) {
        out[out.length - 1] = `${prev}${piece.replace(/^\.\.\.\s*/, "... ")}`.trim();
      } else {
        out[out.length - 1] = `${prev} ${piece}`.trim();
      }
    } else {
      out.push(piece);
    }
  }
  return out;
}

function splitParagraphSentences(chunk: string, maxLen: number): string[] {
  if (chunk.length <= maxLen) return [chunk];
  // Não quebra no meio de reticências ("...") nem logo após abreviações comuns em PT-BR
  const rawTokens = chunk.split(/(?<!\.\.)(?<=[.!?])\s+|\n/).map((s) => s.trim()).filter(Boolean);
  const mergedSentences: string[] = [];
  for (const tok of rawTokens) {
    const prev = mergedSentences[mergedSentences.length - 1];
    if (prev && ABBREVIATION_END_RE.test(prev)) {
      mergedSentences[mergedSentences.length - 1] = `${prev} ${tok}`;
    } else {
      mergedSentences.push(tok);
    }
  }

  const pieces: string[] = [];
  let temp = "";
  for (const s of mergedSentences) {
    if (temp && temp.length + 1 + s.length < maxLen) {
      temp = `${temp} ${s}`;
    } else if (!temp) {
      temp = s;
    } else {
      pieces.push(temp);
      temp = s;
    }
  }
  if (temp) pieces.push(temp);
  return pieces;
}

function splitTextSegment(segment: string, profile: SplitProfile): string[] {
  const separator = profile.splitOnLineBreak ? /\n+/ : /\n\n+/;
  const initialChunks = coalesceOrphanPieces(
    segment.split(separator).map((c) => c.trim()).filter(Boolean),
    profile.maxLen,
  );
  const pieces: string[] = [];

  for (const chunk of initialChunks) {
    pieces.push(...splitParagraphSentences(chunk, profile.maxLen));
  }
  return coalesceOrphanPieces(pieces, profile.maxLen);
}

function splitParagraphWithMedia(paragraph: string, profile: SplitProfile): string[] {
  const globalTagRe = /\[(?:IMAGEM|IMAGE|MEDIA|FOTO):\s*https?:\/\/[^\s\]]+\]/gi;
  const blocks: string[] = [];
  let cursor = 0;
  let match: RegExpExecArray | null;

  while ((match = globalTagRe.exec(paragraph)) !== null) {
    const before = paragraph.slice(cursor, match.index).trim();
    const tag = match[0].trim();
    if (before) {
      const lines = before.split(/\n+/).map((l) => l.trim()).filter(Boolean);
      if (lines.length <= 3 && before.length <= 250) {
        blocks.push(`${before}\n${tag}`);
      } else {
        const captionLines: string[] = [];
        let captionLen = 0;
        for (let idx = lines.length - 1; idx >= 0 && captionLines.length < 3; idx--) {
          const line = lines[idx];
          const nextLen = captionLen + line.length + (captionLines.length > 0 ? 1 : 0);
          if (nextLen > 250 && captionLines.length > 0) break;
          captionLines.unshift(line);
          captionLen = nextLen;
        }
        const prefixLines = lines.slice(0, lines.length - captionLines.length);
        if (prefixLines.length > 0) {
          blocks.push(...splitTextSegment(prefixLines.join("\n"), profile));
        }
        const caption = captionLines.join("\n").trim();
        blocks.push(caption ? `${caption}\n${tag}` : tag);
      }
    } else {
      blocks.push(tag);
    }
    cursor = match.index + match[0].length;
  }

  const tail = paragraph.slice(cursor).trim();
  if (tail) {
    blocks.push(...splitTextSegment(tail, profile));
  }
  return blocks;
}

/**
 * Picota uma mensagem longa em pedaços lógicos (humanização).
 * Nível 3 (padrão) mantém o comportamento original: divide por parágrafos e
 * quebra por frase os pedaços > 400 chars. Níveis menores juntam parágrafos
 * (menos mensagens); níveis maiores quebram também por linha e por frase.
 * Preserva blocos `[IMAGEM: URL]` associados à respectiva legenda.
 */
export function splitMessage(text: string, intensity: SplitIntensity = DEFAULT_SPLIT_INTENSITY): string[] {
  if (!text) return [];
  const profile = SPLIT_PROFILES[normalizeSplitIntensity(intensity)];

  let pieces: string[];
  if (!MEDIA_TAG_ANY_RE.test(text)) {
    pieces = splitTextSegment(text, profile);
  } else {
    pieces = [];
    const paragraphs = text.split(/\n\n+/).map((p) => p.trim()).filter(Boolean);
    for (const para of paragraphs) {
      if (!MEDIA_TAG_ANY_RE.test(para)) {
        pieces.push(...splitTextSegment(para, profile));
        continue;
      }
      const mediaPieces = splitParagraphWithMedia(para, profile);
      for (const piece of mediaPieces) {
        if (MEDIA_TAG_STANDALONE_RE.test(piece) && pieces.length > 0) {
          const prev = pieces[pieces.length - 1];
          const prevLines = prev.split(/\n+/).filter(Boolean);
          if (!MEDIA_TAG_ANY_RE.test(prev) && prevLines.length <= 3 && prev.length <= 250) {
            pieces[pieces.length - 1] = `${prev}\n${piece.trim()}`;
            continue;
          }
        }
        pieces.push(piece);
      }
    }
  }

  if (profile.mergeUpTo <= 0) return pieces.filter((c) => c.length > 0);

  // Picote baixo: junta pedaços vizinhos para enviar menos mensagens (preservando cards com [IMAGEM:]).
  const merged: string[] = [];
  for (const piece of pieces) {
    const last = merged[merged.length - 1];
    const involvesMedia = Boolean(last && (MEDIA_TAG_ANY_RE.test(last) || MEDIA_TAG_ANY_RE.test(piece)));
    if (last && !involvesMedia && last.length + piece.length + 2 <= profile.mergeUpTo) {
      merged[merged.length - 1] = `${last}\n\n${piece}`;
    } else {
      merged.push(piece);
    }
  }
  return merged.filter((c) => c.length > 0);
}
