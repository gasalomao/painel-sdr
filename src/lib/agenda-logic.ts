/**
 * Lógica PURA de agendamento — extraída de agent/process, appointment-worker e
 * das rotas /api/appointments pra ser testável em isolamento (sem DB, sem
 * Google, sem efeito colateral). Agendamento é crítico: estas funções
 * concentram as decisões e são cobertas por `__tests__/agenda-logic.test.ts`.
 *
 * Qualquer mudança aqui muda o comportamento real do agendamento em produção.
 */

/**
 * Resolve o offset numérico (`±HH:MM`) para uma data `YYYY-MM-DD` no timezone IANA informado.
 * Usa `Intl.DateTimeFormat` (`shortOffset`) com fallback seguro `-03:00` (Brasília).
 */
export function resolveTimezoneOffsetForDate(
  targetDate: string,
  timeZone: string = "America/Sao_Paulo",
): string {
  const cleanDate = /^\d{4}-\d{2}-\d{2}$/.test(String(targetDate || "").slice(0, 10))
    ? String(targetDate).slice(0, 10)
    : "2026-01-15";
  const tz = String(timeZone || "").trim() || "America/Sao_Paulo";
  try {
    const probe = new Date(`${cleanDate}T12:00:00Z`);
    if (isNaN(probe.getTime())) return "-03:00";
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone: tz,
      timeZoneName: "shortOffset",
    }).formatToParts(probe);
    const rawOffset = parts.find((p) => p.type === "timeZoneName")?.value || "";
    if (/^(GMT|UTC)$/i.test(rawOffset)) return "+00:00";
    const m = rawOffset.match(/(?:GMT|UTC)([+-])(\d{1,2})(?::(\d{2}))?/i);
    if (m) {
      const sign = m[1];
      const hh = m[2].padStart(2, "0");
      const mm = (m[3] || "00").padStart(2, "0");
      return `${sign}${hh}:${mm}`;
    }
  } catch {
    /* fallback Brasília */
  }
  return "-03:00";
}

function isValidCalendarDateString(dateStr: string): boolean {
  const m = String(dateStr || "").match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return false;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return false;
  const dt = new Date(Date.UTC(y, mo - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d;
}

/**
 * Converte o `start_datetime` que a IA manda (geralmente "naive", sem fuso, ex
 * "2026-06-01T10:00:00") num instante no fuso configurado (padrão America/Sao_Paulo,
 * -03:00). Se já vier com offset (Z ou ±HH:MM), respeita.
 *
 * Bug que isto corrige: num servidor UTC, `new Date("2026-06-01T10:00:00")` era
 * lido como 10:00 UTC → o dono (BRT) via 07:00. Agora 10:00 "naive" = 10:00 no fuso local.
 */
export function parseAgendaDateTime(raw: string, timeZone: string = "America/Sao_Paulo"): Date {
  const s = String(raw || "").trim();
  const hasTz = /[zZ]$|[+-]\d{2}:?\d{2}$/.test(s);
  if (hasTz) return new Date(s);
  const datePart = s.slice(0, 10);
  if (/^\d{4}-\d{2}-\d{2}/.test(s) && !isValidCalendarDateString(datePart)) {
    return new Date(NaN);
  }
  const offset = resolveTimezoneOffsetForDate(datePart, timeZone);
  return new Date(`${s}${offset}`);
}

/** True se a string tem um offset de fuso explícito (Z ou ±HH:MM). */
export function hasExplicitTimezone(raw: string): boolean {
  return /[zZ]$|[+-]\d{2}:?\d{2}$/.test(String(raw || "").trim());
}

export type SlotRow = { start_at: string };

/**
 * Anti-duplicação: o MESMO contato já tem um agendamento confirmado no MESMO
 * horário (±tolerância). Pega o caso real de triplo-agendamento (cliente manda
 * "ok/combinado/obrigada" e a IA re-chama a tool). NÃO bloqueia horário
 * diferente — isso é remarcação, tratada à parte.
 */
export function isDuplicateSlot(
  existing: SlotRow[] | null | undefined,
  startMs: number,
  toleranceMs: number = 2 * 60_000
): boolean {
  if (!existing) return false;
  return existing.some((r) => {
    const t = new Date(r.start_at).getTime();
    return Number.isFinite(t) && Math.abs(t - startMs) <= toleranceMs;
  });
}

/**
 * Conflito de slot por OUTRO contato: o mesmo agente já tem um agendamento
 * ativo naquele horário exato pra um número diferente. Não conta o próprio
 * contato (isso é duplicação, não conflito).
 */
export function hasOtherContactConflict(
  slotRows: { remote_jid: string }[] | null | undefined,
  remoteJid: string
): boolean {
  if (!slotRows) return false;
  return slotRows.some((r) => r.remote_jid && r.remote_jid !== remoteJid);
}

/** True se o horário mudou entre dois ISO (usado pra zerar reminders_sent). */
export function startChanged(oldIso: string, newIso: string): boolean {
  const a = new Date(oldIso).getTime();
  const b = new Date(newIso).getTime();
  return a !== b;
}

/* ============================================================
   RECORRÊNCIA — RRULE do Google Calendar
   ============================================================ */

export type RecurrenceFrequency = "NONE" | "DAILY" | "WEEKLY" | "MONTHLY";

export type RecurrenceEnd =
  | { type: "never" }
  | { type: "count"; count: number }
  | { type: "until"; date: string }; // YYYY-MM-DD

export type RecurrenceSpec = {
  frequency: RecurrenceFrequency;
  interval: number;
  end: RecurrenceEnd;
};

export const DEFAULT_RECURRENCE: RecurrenceSpec = {
  frequency: "NONE",
  interval: 1,
  end: { type: "never" },
};

/**
 * Converte a spec da UI no array RRULE aceito pelo Google Calendar.
 * Ex.: { frequency: "WEEKLY", interval: 2, end: { type: "count", count: 10 } }
 *   → ["RRULE:FREQ=WEEKLY;INTERVAL=2;COUNT=10"]
 * "NONE" → [] (sem recorrência).
 */
export function buildRecurrenceRule(spec: RecurrenceSpec): string[] {
  if (!spec || spec.frequency === "NONE") return [];
  const interval = Math.max(1, Math.floor(spec.interval || 1));
  const parts = [`FREQ=${spec.frequency}`];
  if (interval > 1) parts.push(`INTERVAL=${interval}`);
  if (spec.end?.type === "count") {
    const count = Math.max(1, Math.floor(spec.end.count || 1));
    parts.push(`COUNT=${count}`);
  } else if (spec.end?.type === "until" && /^\d{4}-\d{2}-\d{2}$/.test(spec.end.date)) {
    parts.push(`UNTIL=${spec.end.date.replace(/-/g, "")}T235959Z`);
  }
  return [`RRULE:${parts.join(";")}`];
}

/**
 * Lê o RRULE gravado (column `recurrence` text[]) de volta pra spec da UI.
 * Retorna null quando não há RRULE ou quando a frequência não é suportada.
 */
export function parseRecurrenceRule(rules: string[] | null | undefined): RecurrenceSpec | null {
  const rule = (rules || []).find((r) => typeof r === "string" && r.toUpperCase().startsWith("RRULE:"));
  if (!rule) return null;
  const map = new Map<string, string>();
  for (const part of rule.slice(rule.indexOf(":") + 1).split(";")) {
    const [k, v] = part.split("=");
    if (k && v) map.set(k.trim().toUpperCase(), v.trim());
  }
  const freq = (map.get("FREQ") || "").toUpperCase();
  if (freq !== "DAILY" && freq !== "WEEKLY" && freq !== "MONTHLY") return null;
  const rawInterval = Number(map.get("INTERVAL") || 1);
  let end: RecurrenceEnd = { type: "never" };
  if (map.get("COUNT")) {
    end = { type: "count", count: Math.max(1, Math.floor(Number(map.get("COUNT")) || 1)) };
  } else if (map.get("UNTIL")) {
    const m = /^(\d{4})(\d{2})(\d{2})/.exec(map.get("UNTIL")!);
    if (m) end = { type: "until", date: `${m[1]}-${m[2]}-${m[3]}` };
  }
  return {
    frequency: freq as RecurrenceFrequency,
    interval: Number.isFinite(rawInterval) && rawInterval > 0 ? rawInterval : 1,
    end,
  };
}

/**
 * Decide se um lembrete (offset X min antes) deve disparar AGORA.
 * Espelha 1:1 o gate do worker tickReminders:
 *   - só agendamento 'confirmed';
 *   - ainda não enviado esse offset;
 *   - já passou do horário de disparo (start - offset);
 *   - mas a reunião ainda não começou (now < start).
 */
export function shouldSendReminder(opts: {
  status: string;
  startMs: number;
  nowMs: number;
  offsetMinutes: number;
  alreadySent: boolean;
}): boolean {
  if (opts.status !== "confirmed") return false;
  if (opts.alreadySent) return false;
  if (!Number.isFinite(opts.offsetMinutes) || opts.offsetMinutes <= 0) return false;
  const dueAt = opts.startMs - opts.offsetMinutes * 60_000;
  if (opts.nowMs < dueAt) return false;       // ainda não chegou a hora do lembrete
  if (opts.nowMs >= opts.startMs) return false; // reunião já começou
  return true;
}

/** Chave de idempotência do lembrete (offset → "60min"). */
export function reminderKey(offsetMinutes: number): string {
  return `${offsetMinutes}min`;
}

/** Dois intervalos [aStart,aEnd) e [bStart,bEnd) se sobrepõem? (meia-aberto) */
export function rangesOverlap(aStartMs: number, aEndMs: number, bStartMs: number, bEndMs: number): boolean {
  return aStartMs < bEndMs && bStartMs < aEndMs;
}

export type BusyRow = { remote_jid?: string; start_at: string; end_at: string };

/**
 * Disponibilidade: o intervalo [startMs,endMs) do agente CONFLITA com algum
 * agendamento ativo de OUTRO contato? Cobre sobreposição parcial (não só
 * horário idêntico). Ignora o próprio contato (ownRemoteJid) — remarcar pro
 * mesmo cliente não conflita consigo mesmo. Datas inválidas são ignoradas.
 */
export function hasAgentOverlapConflict(
  rows: BusyRow[] | null | undefined,
  startMs: number,
  endMs: number,
  ownRemoteJid?: string
): boolean {
  if (!rows) return false;
  return rows.some((r) => {
    if (ownRemoteJid && r.remote_jid === ownRemoteJid) return false;
    const s = new Date(r.start_at).getTime();
    const e = new Date(r.end_at).getTime();
    if (!Number.isFinite(s) || !Number.isFinite(e)) return false;
    return rangesOverlap(startMs, endMs, s, e);
  });
}

export type FreeSlotsOptions = {
  /** Data no formato YYYY-MM-DD */
  targetDate: string;
  /** Intervalos ocupados (do Google Calendar e/ou appointments do banco) */
  busyRanges?: Array<{ start: Date | string | number; end: Date | string | number }>;
  /** Duração da reunião em minutos (padrão: 30) */
  durationMinutes?: number;
  /** Início do expediente (hora cheia, padrão: 8 -> 08:00) */
  startHour?: number;
  /** Fim do expediente (hora cheia, padrão: 18 -> 18:00) */
  endHour?: number;
  /** Início do expediente em formato HH:MM (sobrepõe startHour quando fornecido) */
  startTime?: string;
  /** Fim do expediente em formato HH:MM (sobrepõe endHour quando fornecido) */
  endTime?: string;
  /** Passo entre horários sugeridos em minutos (padrão: 30) */
  stepMinutes?: number;
  /** Data de referência atual para filtrar horários do passado se targetDate for hoje */
  nowDate?: Date;
  /** Margem mínima de antecedência em minutos para agendar no mesmo dia (padrão: 30) */
  minBufferMinutes?: number;
  /** Fuso horário IANA (padrão: America/Sao_Paulo) */
  timeZone?: string;
};

export interface DayScheduleResolution {
  closed: boolean;
  weekdayName: string;
  startTime: string;
  endTime: string;
}

/**
 * Resolve o expediente configurado no agente (`schedules`) para uma data específica `YYYY-MM-DD`.
 * Quando `is24h` é falso e o dia está marcado como `active: false`, retorna `closed: true`.
 */
export function resolveDayScheduleForDate(
  targetDate: string,
  schedules?: unknown,
  is24h?: boolean,
  timeZone: string = "America/Sao_Paulo",
): DayScheduleResolution {
  const cleanDate = String(targetDate || "").slice(0, 10);
  if (!isValidCalendarDateString(cleanDate)) {
    return { closed: true, weekdayName: "", startTime: "08:00", endTime: "18:00" };
  }
  const tz = String(timeZone || "").trim() || "America/Sao_Paulo";
  const offset = resolveTimezoneOffsetForDate(cleanDate, tz);
  const ref = new Date(`${cleanDate}T12:00:00${offset}`);
  const dayMap: Record<string, string> = {
    Sun: "Domingo",
    Mon: "Segunda-feira",
    Tue: "Terça-feira",
    Wed: "Quarta-feira",
    Thu: "Quinta-feira",
    Fri: "Sexta-feira",
    Sat: "Sábado",
  };
  let weekdayName = "";
  if (!isNaN(ref.getTime())) {
    try {
      const parts = new Intl.DateTimeFormat("en-US", {
        timeZone: tz,
        weekday: "short",
      }).formatToParts(ref);
      const wd = parts.find((p) => p.type === "weekday")?.value || "";
      weekdayName = dayMap[wd] || "";
    } catch {
      const parts = new Intl.DateTimeFormat("en-US", {
        timeZone: "America/Sao_Paulo",
        weekday: "short",
      }).formatToParts(ref);
      const wd = parts.find((p) => p.type === "weekday")?.value || "";
      weekdayName = dayMap[wd] || "";
    }
  }

  if (!is24h && Array.isArray(schedules) && schedules.length > 0 && weekdayName) {
    const match = (schedules as Array<{ day?: string; active?: boolean; start?: string; end?: string }>).find(
      (s) => s && s.day === weekdayName,
    );
    if (match) {
      if (!match.active) {
        return { closed: true, weekdayName, startTime: "08:00", endTime: "18:00" };
      }
      const validTime = (t: unknown, fallback: string) =>
        typeof t === "string" && /^\d{2}:\d{2}$/.test(t.trim()) ? t.trim() : fallback;
      return {
        closed: false,
        weekdayName,
        startTime: validTime(match.start, "08:00"),
        endTime: validTime(match.end, "18:00"),
      };
    }
  }

  return { closed: false, weekdayName, startTime: "08:00", endTime: "18:00" };
}

/**
 * Calcula os horários livres num determinado dia a partir dos intervalos ocupados
 * (Google Calendar freebusy + appointments do banco).
 *
 * Retorna array de strings de horários livres no fuso configurado (ex: ["09:00", "09:30", "14:00"]).
 * Reduz enormemente o consumo de tokens e elimina erros de timezone da IA.
 */
export function calculateFreeSlots(options: FreeSlotsOptions): string[] {
  const {
    targetDate,
    busyRanges = [],
    durationMinutes = 30,
    startHour = 8,
    endHour = 18,
    startTime,
    endTime,
    stepMinutes = 30,
    nowDate = new Date(),
    minBufferMinutes = 30,
    timeZone = "America/Sao_Paulo",
  } = options;

  if (!targetDate || !isValidCalendarDateString(targetDate)) {
    return [];
  }

  const tz = String(timeZone || "").trim() || "America/Sao_Paulo";
  const offset = resolveTimezoneOffsetForDate(targetDate, tz);
  const durationMs = Math.max(15, durationMinutes) * 60_000;
  const stepMs = Math.max(15, stepMinutes) * 60_000;
  const nowThresholdMs = nowDate.getTime() + Math.max(0, minBufferMinutes) * 60_000;

  // Limite final do expediente na data no fuso configurado
  const pad = (n: number) => String(n).padStart(2, "0");
  const startClock = startTime && /^\d{2}:\d{2}$/.test(startTime) ? startTime : `${pad(startHour)}:00`;
  const endClock = endTime && /^\d{2}:\d{2}$/.test(endTime) ? endTime : `${pad(endHour)}:00`;
  const businessEnd = new Date(`${targetDate}T${endClock}:00${offset}`);
  const businessEndMs = businessEnd.getTime();
  if (isNaN(businessEndMs)) return [];

  const parsedBusy = (busyRanges || [])
    .map((b) => ({
      start: new Date(b.start).getTime(),
      end: new Date(b.end).getTime(),
    }))
    .filter((b) => Number.isFinite(b.start) && Number.isFinite(b.end) && b.start < b.end);

  const freeSlots: string[] = [];

  // Itera por step do expediente
  const startDay = new Date(`${targetDate}T${startClock}:00${offset}`);
  let currentStartMs = startDay.getTime();
  if (isNaN(currentStartMs)) return [];

  while (currentStartMs + durationMs <= businessEndMs) {
    const currentEndMs = currentStartMs + durationMs;

    // Se o slot estiver no passado ou muito próximo de agora (no mesmo dia)
    const isPast = currentStartMs < nowThresholdMs;

    if (!isPast) {
      // Checa sobreposição com qualquer intervalo ocupado
      const hasConflict = parsedBusy.some((busy) =>
        rangesOverlap(currentStartMs, currentEndMs, busy.start, busy.end)
      );

      if (!hasConflict) {
        // Converte o currentStartMs para HH:MM no fuso configurado (formato 00:00..23:59)
        const slotDate = new Date(currentStartMs);
        let timeStr: string;
        try {
          timeStr = slotDate.toLocaleTimeString("pt-BR", {
            hour: "2-digit",
            minute: "2-digit",
            timeZone: tz,
            hourCycle: "h23",
          });
        } catch {
          timeStr = slotDate.toLocaleTimeString("pt-BR", {
            hour: "2-digit",
            minute: "2-digit",
            timeZone: "America/Sao_Paulo",
            hourCycle: "h23",
          });
        }
        freeSlots.push(timeStr);
      }
    }

    currentStartMs += stepMs;
  }

  return freeSlots;
}
