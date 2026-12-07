"use client";

import { useMemo, useCallback } from "react";
import { Calendar, dateFnsLocalizer, type SlotInfo, type View } from "react-big-calendar";
import withDragAndDrop, { type EventInteractionArgs } from "react-big-calendar/lib/addons/dragAndDrop";
import { format as dfFormat, parse as dfParse, startOfWeek as dfStartOfWeek, getDay as dfGetDay } from "date-fns";
import { ptBR } from "date-fns/locale";
import "react-big-calendar/lib/css/react-big-calendar.css";
import "react-big-calendar/lib/addons/dragAndDrop/styles.css";
import "../calendar-theme.css";
import { colorForAppointment } from "@/lib/google-calendar-colors";
import type { Appointment } from "../types";

// Localizer date-fns em pt-BR (semana começa domingo, como o Google BR).
const rbcLocalizer = dateFnsLocalizer({
  format: dfFormat,
  parse: dfParse,
  startOfWeek: (date: Date) => dfStartOfWeek(date, { weekStartsOn: 0 }),
  getDay: dfGetDay,
  locales: { "pt-BR": ptBR },
});
export interface CalendarEvent {
  id: string;
  title: string;
  start: Date;
  end: Date;
  allDay: boolean;
  resource: Appointment;
}

const DnDCalendar = withDragAndDrop<CalendarEvent>(Calendar);

const RBC_MESSAGES = {
  date: "Data", time: "Hora", event: "Evento", allDay: "Dia todo",
  week: "Semana", work_week: "Semana útil", day: "Dia", month: "Mês",
  previous: "Anterior", next: "Próximo", yesterday: "Ontem", tomorrow: "Amanhã",
  today: "Hoje", agenda: "Agenda", noEventsInRange: "Nenhum agendamento neste período.",
  showMore: (n: number) => `+${n} mais`,
};

type ViewMode = "day" | "week" | "month" | "agenda";

export default function CalendarGrid({
  appointments,
  anchor,
  view,
  onNavigate,
  onView,
  onSelectSlot,
  onSelectEvent,
  onEventDropOrResize,
}: {
  appointments: Appointment[];
  anchor: Date;
  view: ViewMode;
  onNavigate: (d: Date) => void;
  onView: (v: ViewMode) => void;
  onSelectSlot: (slot: SlotInfo) => void;
  onSelectEvent: (event: CalendarEvent) => void;
  onEventDropOrResize: (data: EventInteractionArgs<CalendarEvent>) => void;
}) {
  const rbcEvents = useMemo<CalendarEvent[]>(
    () =>
      appointments.map((a) => ({
        id: a.id,
        title: a.title,
        start: new Date(a.start_at),
        end: new Date(a.end_at),
        allDay: !!a.all_day,
        resource: a,
      })),
    [appointments]
  );

  const eventPropGetter = useCallback(
    (event: CalendarEvent) => {
      const a = event.resource;
      const past = new Date(a.end_at).getTime() < Date.now();
      return {
        style: {
          backgroundColor: colorForAppointment(a),
          color: "#fff",
          opacity: a.status === "cancelled" ? 0.4 : past ? 0.7 : 1,
          textDecoration: a.status === "cancelled" ? "line-through" : "none",
        },
      };
    },
    []
  );

  // Día pasada en month view: clase CSS para distinguir visualmente.
  // ponytail: RBC no expone "past" nativo — dayPropGetter inyecta clase propia.
  const dayPropGetter = useCallback((date: Date) => {
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const cellDay = new Date(date);
    cellDay.setHours(0, 0, 0, 0);
    if (cellDay.getTime() < today.getTime()) {
      return { className: "rbc-past-day" };
    }
    return {};
  }, []);

  const handleEventDrop = useCallback(
    (data: EventInteractionArgs<CalendarEvent>) => {
      onEventDropOrResize(data);
    },
    [onEventDropOrResize]
  );

  const handleEventResize = useCallback(
    (data: EventInteractionArgs<CalendarEvent>) => {
      onEventDropOrResize(data);
    },
    [onEventDropOrResize]
  );

  const handleViewChange = useCallback(
    (nextView: View) => {
      if (nextView === "day" || nextView === "week" || nextView === "month" || nextView === "agenda") {
        onView(nextView);
      }
    },
    [onView]
  );

  return (
    <div
      className="calendar-dark calendar-grid"
    >
      <DnDCalendar
        localizer={rbcLocalizer}
        culture="pt-BR"
        messages={RBC_MESSAGES}
        events={rbcEvents}
        date={anchor}
        onNavigate={onNavigate}
        view={view}
        onView={handleViewChange}
        views={["month", "week", "day"]}
        toolbar={false}
        popup
        selectable
        startAccessor="start"
        endAccessor="end"
        step={30}
        timeslots={2}
        scrollToTime={new Date(1970, 0, 1, 7, 0, 0)}
        eventPropGetter={eventPropGetter}
        dayPropGetter={dayPropGetter}
        onSelectEvent={onSelectEvent}
        onSelectSlot={onSelectSlot}
        onEventDrop={handleEventDrop}
        onEventResize={handleEventResize}
        draggableAccessor={(e) => e.resource.status !== "cancelled"}
        resizableAccessor={(e) => e.resource.status !== "cancelled"}
        style={{ height: "100%" }}
      />
    </div>
  );
}
