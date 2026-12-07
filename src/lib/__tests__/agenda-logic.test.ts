import { afterEach, beforeEach, describe, it, expect, vi } from "vitest";

const reminderState = vi.hoisted(() => ({
  appointment: null as Record<string, any> | null,
  reminders: [] as Array<{ offset_minutes: number; message: string }>,
  claimSnapshots: [] as string[],
  sendMessage: vi.fn(),
  isInstanceOwnedByClient: vi.fn(),
}));

function reminderQuery(table: string) {
  let updatePayload: Record<string, unknown> | null = null;
  const filters: Array<[string, unknown]> = [];
  const chain = {
    select() { return chain; },
    update(payload: Record<string, unknown>) { updatePayload = payload; return chain; },
    eq(column: string, value: unknown) { filters.push([column, value]); return chain; },
    gt() { return chain; },
    lt() { return chain; },
    not() { return chain; },
    async maybeSingle() {
      if (table === "clients") {
        return { data: { is_active: true, is_admin: false }, error: null };
      }
      if (table === "agent_settings") {
        return { data: { scheduler_config: { reminders: reminderState.reminders } }, error: null };
      }
      if (table === "appointments" && updatePayload && reminderState.appointment) {
        const snapshot = String(filters.find(([column]) => column === "reminders_sent")?.[1]);
        reminderState.claimSnapshots.push(snapshot);
        const current = JSON.stringify(reminderState.appointment.reminders_sent || []);
        if (snapshot !== current) return { data: null, error: null };
        Object.assign(reminderState.appointment, updatePayload);
        return { data: { id: reminderState.appointment.id }, error: null };
      }
      return { data: null, error: null };
    },
    then(resolve: (value: unknown) => unknown, reject: (reason: unknown) => unknown) {
      const value = table === "appointments" && !updatePayload && reminderState.appointment
        ? { data: [reminderState.appointment], error: null }
        : { data: null, error: null };
      return Promise.resolve(value).then(resolve, reject);
    },
  };
  return chain;
}

vi.mock("@/lib/supabase_admin", () => ({
  supabaseAdmin: { from: (table: string) => reminderQuery(table) },
}));
vi.mock("@/lib/channel", () => ({ sendMessage: reminderState.sendMessage }));
vi.mock("@/lib/campaign-worker", () => ({
  findOrCreateContactSession: vi.fn(async () => ({ sessionId: "session-1" })),
  persistOutgoingMessage: vi.fn(async () => undefined),
}));
vi.mock("@/lib/manual-send-registry", () => ({ registerPendingAutomatedSend: vi.fn() }));
vi.mock("@/lib/tenant", () => ({ isInstanceOwnedByClient: reminderState.isInstanceOwnedByClient }));

import {
  parseAgendaDateTime,
  hasExplicitTimezone,
  isDuplicateSlot,
  hasOtherContactConflict,
  startChanged,
  shouldSendReminder,
  reminderKey,
  rangesOverlap,
  hasAgentOverlapConflict,
  buildRecurrenceRule,
  parseRecurrenceRule,
  calculateFreeSlots,
} from "../agenda-logic";
import { tickReminders } from "../appointment-worker";

/* ============================================================
   TIMEZONE — parseAgendaDateTime (bug do 07h em vez de 10h)
   ============================================================ */
describe("parseAgendaDateTime", () => {
  it("naive (sem fuso) é interpretado como Brasília (-03:00)", () => {
    // 10:00 BRT === 13:00 UTC
    const d = parseAgendaDateTime("2026-06-01T10:00:00");
    expect(d.toISOString()).toBe("2026-06-01T13:00:00.000Z");
  });

  it("respeita offset explícito ±HH:MM", () => {
    const d = parseAgendaDateTime("2026-06-01T10:00:00-03:00");
    expect(d.toISOString()).toBe("2026-06-01T13:00:00.000Z");
  });

  it("respeita Z (UTC) explícito", () => {
    const d = parseAgendaDateTime("2026-06-01T13:00:00Z");
    expect(d.toISOString()).toBe("2026-06-01T13:00:00.000Z");
  });

  it("offset sem dois-pontos (+0000 / -0300)", () => {
    expect(hasExplicitTimezone("2026-06-01T10:00:00-0300")).toBe(true);
    expect(parseAgendaDateTime("2026-06-01T13:00:00-0000").toISOString()).toBe("2026-06-01T13:00:00.000Z");
  });

  it("meia-noite naive vira 03:00 UTC (não pula o dia errado)", () => {
    expect(parseAgendaDateTime("2026-06-01T00:00:00").toISOString()).toBe("2026-06-01T03:00:00.000Z");
  });

  it("string vazia/ inválida → Date inválida (caller trata)", () => {
    expect(isNaN(parseAgendaDateTime("").getTime())).toBe(true);
    expect(isNaN(parseAgendaDateTime("xpto").getTime())).toBe(true);
  });

  it("hasExplicitTimezone detecta corretamente", () => {
    expect(hasExplicitTimezone("2026-06-01T10:00:00")).toBe(false);
    expect(hasExplicitTimezone("2026-06-01T10:00:00Z")).toBe(true);
    expect(hasExplicitTimezone("2026-06-01T10:00:00+05:30")).toBe(true);
  });
});

/* ============================================================
   ANTI-DUPLICAÇÃO — isDuplicateSlot
   ============================================================ */
describe("isDuplicateSlot", () => {
  const start = new Date("2026-06-01T13:00:00Z").getTime();

  it("mesmo horário exato → duplicado", () => {
    expect(isDuplicateSlot([{ start_at: "2026-06-01T13:00:00Z" }], start)).toBe(true);
  });

  it("dentro da tolerância (±2min) → duplicado", () => {
    expect(isDuplicateSlot([{ start_at: "2026-06-01T13:01:30Z" }], start)).toBe(true);
    expect(isDuplicateSlot([{ start_at: "2026-06-01T12:58:30Z" }], start)).toBe(true);
  });

  it("horário diferente (remarcação) → NÃO é duplicado", () => {
    expect(isDuplicateSlot([{ start_at: "2026-06-01T18:30:00Z" }], start)).toBe(false);
    expect(isDuplicateSlot([{ start_at: "2026-06-01T13:05:00Z" }], start)).toBe(false); // 5min fora
  });

  it("lista vazia / null → não é duplicado", () => {
    expect(isDuplicateSlot([], start)).toBe(false);
    expect(isDuplicateSlot(null, start)).toBe(false);
  });

  it("ignora datas inválidas sem quebrar", () => {
    expect(isDuplicateSlot([{ start_at: "lixo" }], start)).toBe(false);
  });
});

/* ============================================================
   CONFLITO DE SLOT (outro contato) — hasOtherContactConflict
   ============================================================ */
describe("hasOtherContactConflict", () => {
  const me = "5511999@s.whatsapp.net";

  it("slot ocupado por OUTRO contato → conflito", () => {
    expect(hasOtherContactConflict([{ remote_jid: "5511888@s.whatsapp.net" }], me)).toBe(true);
  });

  it("slot do PRÓPRIO contato → NÃO é conflito (é duplicação)", () => {
    expect(hasOtherContactConflict([{ remote_jid: me }], me)).toBe(false);
  });

  it("vazio / null → sem conflito", () => {
    expect(hasOtherContactConflict([], me)).toBe(false);
    expect(hasOtherContactConflict(null, me)).toBe(false);
  });

  it("mistura: tem o próprio E outro → conflito", () => {
    expect(hasOtherContactConflict([{ remote_jid: me }, { remote_jid: "5511777@s.whatsapp.net" }], me)).toBe(true);
  });
});

/* ============================================================
   REMARCAÇÃO — startChanged (zera reminders_sent)
   ============================================================ */
describe("startChanged", () => {
  it("horário diferente → true (deve zerar reminders)", () => {
    expect(startChanged("2026-06-01T13:00:00Z", "2026-06-01T18:00:00Z")).toBe(true);
  });
  it("mesmo instante (formatos diferentes) → false", () => {
    expect(startChanged("2026-06-01T13:00:00Z", "2026-06-01T10:00:00-03:00")).toBe(false);
  });
  it("mesmo ISO → false", () => {
    expect(startChanged("2026-06-01T13:00:00.000Z", "2026-06-01T13:00:00.000Z")).toBe(false);
  });
});

/* ============================================================
   LEMBRETE — shouldSendReminder (cancelar/remarcar/offset)
   ============================================================ */
describe("shouldSendReminder", () => {
  const start = new Date("2026-06-01T13:00:00Z").getTime();
  const offset = 30; // 30 min antes → dueAt = 12:30Z

  it("dispara quando passou do horário do lembrete e ainda não começou", () => {
    const now = new Date("2026-06-01T12:45:00Z").getTime(); // entre due (12:30) e start (13:00)
    expect(shouldSendReminder({ status: "confirmed", startMs: start, nowMs: now, offsetMinutes: offset, alreadySent: false })).toBe(true);
  });

  it("NÃO dispara antes da hora do lembrete", () => {
    const now = new Date("2026-06-01T12:00:00Z").getTime(); // antes de due (12:30)
    expect(shouldSendReminder({ status: "confirmed", startMs: start, nowMs: now, offsetMinutes: offset, alreadySent: false })).toBe(false);
  });

  it("NÃO dispara depois que a reunião começou", () => {
    const now = new Date("2026-06-01T13:05:00Z").getTime();
    expect(shouldSendReminder({ status: "confirmed", startMs: start, nowMs: now, offsetMinutes: offset, alreadySent: false })).toBe(false);
  });

  it("CANCELADO nunca dispara (mesmo na janela)", () => {
    const now = new Date("2026-06-01T12:45:00Z").getTime();
    expect(shouldSendReminder({ status: "cancelled", startMs: start, nowMs: now, offsetMinutes: offset, alreadySent: false })).toBe(false);
  });

  it("já enviado → não repete", () => {
    const now = new Date("2026-06-01T12:45:00Z").getTime();
    expect(shouldSendReminder({ status: "confirmed", startMs: start, nowMs: now, offsetMinutes: offset, alreadySent: true })).toBe(false);
  });

  it("offset inválido (0 ou negativo) → não dispara", () => {
    const now = new Date("2026-06-01T12:45:00Z").getTime();
    expect(shouldSendReminder({ status: "confirmed", startMs: start, nowMs: now, offsetMinutes: 0, alreadySent: false })).toBe(false);
    expect(shouldSendReminder({ status: "confirmed", startMs: start, nowMs: now, offsetMinutes: -10, alreadySent: false })).toBe(false);
  });

  it("REMARCAÇÃO: novo horário + reminders_sent zerado → dispara de novo", () => {
    // simula reschedule: start movido pra 18:00Z, reminders_sent foi resetado
    const newStart = new Date("2026-06-01T18:00:00Z").getTime();
    const now = new Date("2026-06-01T17:45:00Z").getTime();
    expect(shouldSendReminder({ status: "confirmed", startMs: newStart, nowMs: now, offsetMinutes: offset, alreadySent: false })).toBe(true);
  });

  it("status completed/no_show não dispara", () => {
    const now = new Date("2026-06-01T12:45:00Z").getTime();
    expect(shouldSendReminder({ status: "completed", startMs: start, nowMs: now, offsetMinutes: offset, alreadySent: false })).toBe(false);
    expect(shouldSendReminder({ status: "no_show", startMs: start, nowMs: now, offsetMinutes: offset, alreadySent: false })).toBe(false);
  });
});

describe("RRULE do Google Calendar", () => {
  it("converte recorrência sem repetição em lista vazia", () => {
    expect(buildRecurrenceRule({ frequency: "NONE", interval: 1, end: { type: "never" } })).toEqual([]);
  });

  it.each([
    [{ frequency: "DAILY", interval: 1, end: { type: "never" } as const }, "RRULE:FREQ=DAILY"],
    [{ frequency: "WEEKLY", interval: 2, end: { type: "count", count: 10 } as const }, "RRULE:FREQ=WEEKLY;INTERVAL=2;COUNT=10"],
    [{ frequency: "MONTHLY", interval: 3, end: { type: "until", date: "2026-12-31" } as const }, "RRULE:FREQ=MONTHLY;INTERVAL=3;UNTIL=20261231T235959Z"],
  ])("gera RRULE válido", (spec, expected) => {
    expect(buildRecurrenceRule(spec)).toEqual([expected]);
  });

  it("faz round-trip preservando frequência, intervalo e término", () => {
    const spec = { frequency: "WEEKLY" as const, interval: 2, end: { type: "count" as const, count: 8 } };
    expect(parseRecurrenceRule(buildRecurrenceRule(spec))).toEqual(spec);
  });

  it("ignora RRULE com frequência não suportada", () => {
    expect(parseRecurrenceRule(["RRULE:FREQ=YEARLY"])).toBeNull();
  });
});

describe("reminderKey", () => {
  it("formata offset → chave", () => {
    expect(reminderKey(30)).toBe("30min");
    expect(reminderKey(1440)).toBe("1440min");
  });
});

describe("tickReminders — claim concorrente", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-06-01T12:45:00Z"));
    vi.clearAllMocks();
    reminderState.appointment = {
      id: "appt-1",
      client_id: "tenant-a",
      agent_id: 7,
      lead_id: null,
      remote_jid: "5511999999999@s.whatsapp.net",
      instance_name: "inst-a",
      title: "Consulta",
      service_name: "Consulta",
      start_at: "2026-06-01T13:00:00Z",
      end_at: "2026-06-01T14:00:00Z",
      status: "confirmed",
      reminders_sent: [],
      google_event_id: null,
      metadata: {},
    };
    reminderState.reminders = [
      { offset_minutes: 60, message: "Lembrete de 60" },
      { offset_minutes: 30, message: "Lembrete de 30" },
    ];
    reminderState.claimSnapshots = [];
    reminderState.isInstanceOwnedByClient.mockResolvedValue(true);
    reminderState.sendMessage.mockResolvedValue({ ok: true, messageId: "msg-1" });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("preserva o primeiro offset ao reclamar o segundo no mesmo tick", async () => {
    const result = await tickReminders();

    expect(result).toEqual({ checked: 1, sent: 2, errors: 0 });
    expect(reminderState.claimSnapshots).toEqual(["[]", '["60min"]']);
    expect(reminderState.appointment?.reminders_sent).toEqual(["60min", "30min"]);
    expect(reminderState.sendMessage).toHaveBeenCalledTimes(2);
  });
});

/* ============================================================
   DISPONIBILIDADE / SOBREPOSIÇÃO — rangesOverlap + hasAgentOverlapConflict
   ============================================================ */
describe("rangesOverlap", () => {
  it("sobreposição parcial → true", () => {
    // 10:00-10:30 vs 10:15-10:45
    expect(rangesOverlap(0, 30, 15, 45)).toBe(true);
  });
  it("encostado (fim == início) → false (meia-aberto)", () => {
    // 10:00-10:30 e 10:30-11:00 NÃO conflitam
    expect(rangesOverlap(0, 30, 30, 60)).toBe(false);
  });
  it("um dentro do outro → true", () => {
    expect(rangesOverlap(10, 20, 0, 60)).toBe(true);
  });
  it("totalmente separados → false", () => {
    expect(rangesOverlap(0, 30, 60, 90)).toBe(false);
  });
});

describe("hasAgentOverlapConflict (remarcação sem conflito)", () => {
  const me = "5511999@s.whatsapp.net";
  const other = "5511888@s.whatsapp.net";
  // novo intervalo: 14:00-14:30 BRT = 17:00-17:30 UTC
  const nStart = new Date("2026-06-01T17:00:00Z").getTime();
  const nEnd = new Date("2026-06-01T17:30:00Z").getTime();

  it("outro contato sobrepondo parcialmente → conflito", () => {
    const rows = [{ remote_jid: other, start_at: "2026-06-01T17:15:00Z", end_at: "2026-06-01T17:45:00Z" }];
    expect(hasAgentOverlapConflict(rows, nStart, nEnd, me)).toBe(true);
  });

  it("horário totalmente livre → sem conflito", () => {
    const rows = [{ remote_jid: other, start_at: "2026-06-01T19:00:00Z", end_at: "2026-06-01T19:30:00Z" }];
    expect(hasAgentOverlapConflict(rows, nStart, nEnd, me)).toBe(false);
  });

  it("agendamento encostado (fim == início) → sem conflito", () => {
    const rows = [{ remote_jid: other, start_at: "2026-06-01T17:30:00Z", end_at: "2026-06-01T18:00:00Z" }];
    expect(hasAgentOverlapConflict(rows, nStart, nEnd, me)).toBe(false);
  });

  it("o PRÓPRIO contato no mesmo intervalo → NÃO conflita (remarcar consigo)", () => {
    const rows = [{ remote_jid: me, start_at: "2026-06-01T17:00:00Z", end_at: "2026-06-01T17:30:00Z" }];
    expect(hasAgentOverlapConflict(rows, nStart, nEnd, me)).toBe(false);
  });

  it("lista vazia / null → sem conflito", () => {
    expect(hasAgentOverlapConflict([], nStart, nEnd, me)).toBe(false);
    expect(hasAgentOverlapConflict(null, nStart, nEnd, me)).toBe(false);
  });

  it("datas inválidas são ignoradas", () => {
    expect(hasAgentOverlapConflict([{ remote_jid: other, start_at: "x", end_at: "y" }], nStart, nEnd, me)).toBe(false);
  });
});

/* ============================================================
   CÁLCULO DE HORÁRIOS LIVRES — calculateFreeSlots
   ============================================================ */
describe("calculateFreeSlots", () => {
  const targetDate = "2026-11-20"; // Uma data futura

  it("sem compromissos: gera todos os slots comerciais das 08:00 às 17:30 (passo 30min)", () => {
    const slots = calculateFreeSlots({
      targetDate,
      busyRanges: [],
      durationMinutes: 30,
      startHour: 8,
      endHour: 18,
      stepMinutes: 30,
      nowDate: new Date("2026-11-19T10:00:00-03:00"),
    });

    expect(slots.length).toBe(20); // 8h às 18h com 30min = 20 slots (08:00 até 17:30)
    expect(slots[0]).toBe("08:00");
    expect(slots[slots.length - 1]).toBe("17:30");
    expect(slots).toContain("10:00");
    expect(slots).toContain("14:30");
  });

  it("exclui slots que colidem com intervalos ocupados do Google/DB", () => {
    // Ocupado das 10:00 às 11:00 (10:00 e 10:30 ocupados) e das 15:00 às 15:30
    const busyRanges = [
      { start: "2026-11-20T10:00:00-03:00", end: "2026-11-20T11:00:00-03:00" },
      { start: "2026-11-20T15:00:00-03:00", end: "2026-11-20T15:30:00-03:00" },
    ];

    const slots = calculateFreeSlots({
      targetDate,
      busyRanges,
      durationMinutes: 30,
      startHour: 8,
      endHour: 18,
      stepMinutes: 30,
      nowDate: new Date("2026-11-19T10:00:00-03:00"),
    });

    expect(slots).not.toContain("10:00");
    expect(slots).not.toContain("10:30");
    expect(slots).not.toContain("15:00");
    expect(slots).toContain("09:30");
    expect(slots).toContain("11:00");
    expect(slots).toContain("14:30");
    expect(slots).toContain("15:30");
  });

  it("para reunião de 60 minutos, só aceita se houver janela completa de 1h livre", () => {
    // Ocupado 10:30 às 11:00
    // O slot de 10:00 (que iria até 11:00) deve ser BLOQUEADO
    const busyRanges = [
      { start: "2026-11-20T10:30:00-03:00", end: "2026-11-20T11:00:00-03:00" },
    ];

    const slots = calculateFreeSlots({
      targetDate,
      busyRanges,
      durationMinutes: 60,
      startHour: 8,
      endHour: 18,
      stepMinutes: 30,
      nowDate: new Date("2026-11-19T10:00:00-03:00"),
    });

    expect(slots).not.toContain("10:00");
    expect(slots).not.toContain("10:30");
    expect(slots).toContain("09:30"); // 09:30 - 10:30 livre
    expect(slots).toContain("11:00"); // 11:00 - 12:00 livre
  });

  it("filtra horários que já passaram se a data for hoje", () => {
    // Agora é 14:10 em Brasília. Com buffer de 30min, primeiro slot possível deve ser >= 14:40
    const nowToday = new Date("2026-11-20T14:10:00-03:00");

    const slots = calculateFreeSlots({
      targetDate,
      busyRanges: [],
      durationMinutes: 30,
      startHour: 8,
      endHour: 18,
      stepMinutes: 30,
      nowDate: nowToday,
      minBufferMinutes: 30,
    });

    expect(slots).not.toContain("08:00");
    expect(slots).not.toContain("14:00");
    expect(slots).not.toContain("14:30"); // 14:30 < 14:40 (14:10 + 30min)
    expect(slots).toContain("15:00");
    expect(slots).toContain("17:30");
  });

  it("retorna array vazio para data inválida", () => {
    expect(calculateFreeSlots({ targetDate: "invalid-date" })).toEqual([]);
    expect(calculateFreeSlots({ targetDate: "" })).toEqual([]);
  });
});
