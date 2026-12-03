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

export function sanitizeAgentAnswer(text: string): string {
  return text
    .trim()
    .replace(/^```\w*\r?\n?/g, "")
    .replace(/\r?\n?```$/g, "")
    .replace(/\{\{[^}]*\}\}/g, "")
    .replace(/[ \t]{2,}/g, " ")
    .trim();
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
  | { send: false; suppressed: "empty_output" | "tool_loop_exhausted" | "safety_classification" };

export function resolveAgentOutput(text: string, pendingToolCalls: number): AgentOutputDecision {
  if (pendingToolCalls > 0) return { send: false, suppressed: "tool_loop_exhausted" };
  const sanitized = sanitizeAgentAnswer(text);
  // ponytail: bloqueia rótulos conhecidos de moderadores; novas saídas técnicas exigem novos casos de teste.
  if (/(?:^|[\r\n{,])[\t "'`*_#>\-]*(?:user|response)[\t _]+safety["'`*_\t ]*:[\t "'`*_]*(?:safe|unsafe)\b/i.test(sanitized)) {
    return { send: false, suppressed: "safety_classification" };
  }
  return sanitized ? { send: true, text: sanitized } : { send: false, suppressed: "empty_output" };
}

export function sandboxSuppressionMessage(suppressed: unknown): string | null {
  if (suppressed === "empty_output") return "Resposta vazia suprimida. Nenhuma mensagem foi enviada.";
  if (suppressed === "tool_loop_exhausted") return "Limite de ferramentas atingido. Nenhuma mensagem foi enviada.";
  if (suppressed === "safety_classification") return "O modelo retornou uma classificação de segurança, não uma resposta de conversa. Nenhuma mensagem foi enviada. Verifique o modelo configurado; se estiver usando seleção automática, teste um modelo de chat específico.";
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
