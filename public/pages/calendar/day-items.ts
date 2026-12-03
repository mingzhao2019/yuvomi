/**
 * What stands on a day besides events: tasks and holidays, and the shared row attributes.
 * Part of the calendar page; the entry and the order of the parts: calendar/index.ts.
 */

import { t, formatTime } from '/i18n.js';
import { esc } from '/utils/html.js';
import { dateText } from '/utils/date-format.js';
import { zonedTimeKey } from '/shared/timezone.js';
import { state } from './state.ts';
import type { CalendarEvent, CalendarHoliday, CalendarScheduleEntry, CalendarTask, CalendarTaskPriority, CalendarWasteOccurrence } from './state.ts';
import { _dayIndex, agendaSegmentKind, eventsOnDay, passesPersonFilters } from './filters-model.ts';
import { localDate, localTime, taskReminderDate, taskReminderInstant, timeToMinutes } from './dates.ts';
import { scheduleEntriesOnDay, wasteOccurrencesOnDay } from './overlays.ts';

/**
 * Filtert Tasks: nur open/in_progress mit due_date werden angezeigt.
 * Abgelegte bleiben draußen - der Server liefert sie hier ohnehin nicht mehr mit
 * (#688), die Prüfung steht als Rückfalllinie für vorgefüllte Listen.
 */
export function filterTasksForCalendar(tasks: CalendarTask[]): CalendarTask[] {
  return tasks.filter(
    (t) => (t.due_date || t.remind_at) && !t.archived_at
  );
}

/** Tasks, die an einem bestimmten Tag fällig sind. */
export function tasksOnDay(dateStr: string): CalendarTask[] {
  const list = _dayIndex.active
    ? (_dayIndex.tasks.get(dateStr) ?? [])
    : state.tasks.filter((t) => (t.due_date || taskReminderDate(t)) === dateStr);
  return list.filter(passesPersonFilters);
}

export function eventCompletionKey(event: CalendarEvent): string {
  if (!event?.recurrence_rule) return 'single';
  return String(event.completion_key || event.start_datetime || '').slice(0, 10);
}

export function eventCompletionClass(event: CalendarEvent): string {
  return event?.completed ? ' cal-event--done' : '';
}

export function renderEventCompletionControl(event: CalendarEvent, extraClass = ''): string {
  const done = !!event?.completed;
  const title = t(done ? 'calendar.markIncomplete' : 'calendar.markComplete', { title: event?.title || '' });
  const icon = done ? 'archive-restore' : 'archive';
  return `<button type="button"
      class="cal-event__archive${done ? ' cal-event__archive--done' : ''}${extraClass ? ` ${extraClass}` : ''}"
      data-calendar-event-action="toggle"
      data-event-id="${esc(event?.id)}"
      data-completion-key="${esc(eventCompletionKey(event))}"
      aria-pressed="${String(done)}"
      aria-label="${esc(title)}"
      title="${esc(title)}"><i data-lucide="${icon}" aria-hidden="true"></i></button>`;
}

/** Holiday entries that overlap a given date (respects layer toggles). */
export function holidaysOnDay(dateStr: string): CalendarHoliday[] {
  if (!state.holidays?.length) return [];
  return state.holidays.filter((h) => {
    if (h.start_date > dateStr || h.end_date < dateStr) return false;
    if (h.type === 'public' && !state.layerHolidays) return false;
    if (h.type === 'school' && !state.layerSchool)   return false;
    return true;
  });
}

/** Rendert einen read-only Task-Chip für Kalenderansichten. In der Monatsansicht
 *  (interactive:false) ist die Tageszelle selbst der Drill-in-Button; die Chips
 *  sind dort nur visuelles Signal und dürfen kein eigenes role/tabindex tragen -
 *  sonst entsteht ein fokussierbarer Button im Zellen-Button (Audit P1).
 *  icon:false lässt das Zeichen weg: die Monats-Bars sind nach Kanon
 *  icon-frei, Woche/Tag/Agenda behalten es als Termin/Aufgabe-Unterscheidung.
 *  DAS ZEICHEN IST DER OFFENE RING (R23, Critique G1): hier stand
 *  `check-square`, ein abgehaktes Kaestchen - eine offene Aufgabe sah im
 *  Kalender erledigt aus. Der Kalender zeigt nur offene Aufgaben, also traegt
 *  der Chip das Zeichen, das die Aufgabenliste fuer "offen" fuehrt: den leeren
 *  Ring (`.check-ring`, D7). */
const TASK_PRIORITY_KEYS: Partial<Record<CalendarTaskPriority, string>> = {
  urgent: 'tasks.priorityUrgent', high: 'tasks.priorityHigh',
  medium: 'tasks.priorityMedium', low: 'tasks.priorityLow',
};

/**
 * Der zugaengliche Name einer Aufgabe im Kalender: Titel, Prioritaet, Uhrzeit.
 * Die Prioritaet stand nur im Punkt, und der ist `aria-hidden` - ein
 * Screenreader hoerte „Aufgabe: Steuererklaerung" und nie „dringend". „Ohne"
 * sagt nichts, wie der Punkt auch keinen zeigt.
 */
export function taskChipAriaLabel(task: CalendarTask): string {
  const priority = TASK_PRIORITY_KEYS[task.priority];
  return [
    t('calendar.taskChipAriaLabel', { title: task.title }),
    priority ? `${t('tasks.priorityLabel')}: ${t(priority)}` : '',
    taskTimeLabel(task),
  ].filter(Boolean).join(', ');
}

/**
 * Die Faelligkeit einer Aufgabe im Zeitformat der Region (#2018): der Chip
 * zeigte `due_time` roh und damit auch im 12-Stunden-Format „14:30". Reine
 * Wanduhrzeit: formatTime faengt sie vor jeder Zonenrechnung ab.
 */
function taskTimeLabel(task: CalendarTask): string {
  return task.due_time ? formatTime(String(task.due_time).slice(0, 5)) : '';
}

export function agendaTaskMdId(task: CalendarTask): string {
  return `task:${task.id}`;
}

export function taskIdForAgendaMdId(mdId: string | null | undefined): string | null {
  const match = /^task:(\d+)$/.exec(String(mdId ?? ''));
  return match ? match[1] : null;
}

export function renderTaskChip(task: CalendarTask, { interactive = true, agenda = false, agendaDate = '', icon = true }: { interactive?: boolean; agenda?: boolean; agendaDate?: string; icon?: boolean } = {}): string {
  const priority = task.priority || 'none';
  const done = task.status === 'done';
  const label    = esc(task.title);
  const dueTime = taskTimeLabel(task);
  const reminderInstant = taskReminderInstant(task);
  const reminderDate = taskReminderDate(task);
  const reminderTime = reminderInstant ? formatTime(reminderInstant) : '';
  const reminderText = [reminderDate ? dateText(reminderDate) : '', reminderTime].filter(Boolean).join(' ');
  const dueSuffix = dueTime ? ` · ${dueTime}` : '';
  const reminderSuffix = reminderText ? ` · 🔔 ${reminderText}` : '';
  const detailStr = `${dueSuffix}${reminderSuffix}`;
  const agendaReminderText = reminderTime
    ? `${agendaDate && reminderDate === agendaDate ? '' : reminderDate ? `${dateText(reminderDate)} ` : ''}${reminderTime}`.trim()
    : '';
  const agendaMeta = [
    dueTime ? `⏰ ${dueTime}` : '',
    agendaReminderText ? `🔔 ${agendaReminderText}` : '',
  ].filter(Boolean).join(' · ');
  const taskContent = agenda
    ? `<span class="cal-task-chip__title">${label}</span>${agendaMeta ? `<span class="cal-task-chip__meta">${esc(agendaMeta)}</span>` : ''}`
    : `${label}${esc(dueSuffix)}${reminderText ? `<span class="cal-task-chip__reminder" aria-label="${esc(reminderText)}">🔔 ${esc(reminderText)}</span>` : ''}`;
  const button   = interactive
    ? ` role="button" tabindex="0" aria-label="${esc(taskChipAriaLabel(task))}"`
    : '';
  const toggleLabel = t(done ? 'tasks.markOpen' : 'tasks.markDone', { title: task.title });
  const check = icon ? `<button type="button"
      class="cal-task-chip__check${done ? ' cal-task-chip__check--done' : ''}"
      data-calendar-task-action="toggle"
      aria-pressed="${String(done)}"
      aria-label="${esc(toggleLabel)}"
      title="${esc(toggleLabel)}">${done ? '<i data-lucide="check" aria-hidden="true"></i>' : ''}</button>` : '';
  // Die Prioritaet steht als Rangmarke im Punkt (list-row.css), nicht mehr als
  // getoentes Feld mit getoenter Schrift: dieselbe Stufe, die die Aufgabenliste
  // seit v2.23.0 so zeigt. „Ohne" bekommt keinen Punkt - eine Marke fuer eine
  // Abwesenheit waere eine fuenfte Stufe.
  const dot = priority !== 'none'
    ? `<span class="priority-dot priority-dot--${priority}" aria-hidden="true"></span>`
    : '';
  const agendaMdAttr = agenda ? ` data-md-id="${esc(agendaTaskMdId(task))}"` : '';
  return `<div class="cal-task-chip cal-task-chip--${priority}${done ? ' cal-task-chip--done' : ''}"
               data-task-id="${task.id}"${agendaMdAttr}${button}
               title="${label}${esc(detailStr)}">
    ${check}
    ${dot}
    <span class="cal-task-chip__label">${taskContent}</span>
  </div>`;
}

export function agendaEventSortMinutes(ev: CalendarEvent, dayStr: string): number | null {
  const kind = agendaSegmentKind(ev, dayStr || localDate(ev.start_datetime));
  if (kind === 'all-day' || kind === 'middle') return null;
  const value = kind === 'end' ? ev.end_datetime : ev.start_datetime;
  const time = localTime(value);
  return time ? timeToMinutes(time) : null;
}

export function taskAgendaSortMinutes(task: CalendarTask, dayStr: string): number | null {
  const times: number[] = [];
  if (task?.due_date === dayStr && task.due_time) {
    const due = timeToMinutes(task.due_time);
    if (Number.isFinite(due)) times.push(due);
  }
  const reminder = taskReminderInstant(task);
  if (reminder && taskReminderDate(task) === dayStr) {
    const reminderTime = zonedTimeKey(reminder);
    if (reminderTime) {
      const minutes = timeToMinutes(reminderTime);
      if (Number.isFinite(minutes)) times.push(minutes);
    }
  }
  return times.length ? Math.min(...times) : null;
}

export interface AgendaEntry {
  type: 'event' | 'task';
  item: CalendarEvent | CalendarTask;
  sortMinutes: number | null;
}

export function sortAgendaEntries(entries: AgendaEntry[]): AgendaEntry[] {
  return entries
    .map((entry, index) => ({ entry, index }))
    .sort((a, b) => {
      const aTime = Number.isFinite(a.entry.sortMinutes) ? a.entry.sortMinutes as number : null;
      const bTime = Number.isFinite(b.entry.sortMinutes) ? b.entry.sortMinutes as number : null;
      if (aTime === null && bTime !== null) return -1;
      if (aTime !== null && bTime === null) return 1;
      return (aTime ?? 0) - (bTime ?? 0) || a.index - b.index;
    })
    .map(({ entry }) => entry);
}

export function agendaEntriesForDay(date: string, events: CalendarEvent[], tasks: CalendarTask[]): AgendaEntry[] {
  return sortAgendaEntries([
    ...events.map((item) => ({ type: 'event' as const, item, sortMinutes: agendaEventSortMinutes(item, date) })),
    ...tasks.map((item) => ({ type: 'task' as const, item, sortMinutes: taskAgendaSortMinutes(item, date) })),
  ]);
}

/** What stands on one day: the rows the agenda and the phone month list show. */
export interface DayGroup {
  date: string;
  events: CalendarEvent[];
  tasks: CalendarTask[];
  holidays: CalendarHoliday[];
  schedule: CalendarScheduleEntry[];
  waste: CalendarWasteOccurrence[];
}

/**
 * Was an einem Tag steht - Termine, Aufgaben und die drei Nebenebenen. EIN
 * Baustein fuer die Agenda und die Tagesliste des Telefon-Monats, damit beide
 * dieselbe Zeile zeigen (Critique 2026-09-24, P2).
 */
export function dayGroup(date: string): DayGroup {
  return {
    date,
    events:   eventsOnDay(date),
    tasks:    tasksOnDay(date),
    holidays: holidaysOnDay(date),
    schedule: scheduleEntriesOnDay(date),
    waste:    wasteOccurrencesOnDay(date),
  };
}

export function dayGroupIsEmpty({ events, tasks, holidays, schedule, waste }: Omit<DayGroup, 'date'>): boolean {
  return !events.length && !tasks.length && !holidays.length && !schedule.length && !waste.length;
}

/**
 * Die Auswahl-ID einer Agenda-Zeile: Termin UND Tag (`<id>.<YYYY-MM-DD>`).
 * Ein Serientermin und ein mehrtaegiger Termin stehen mit derselben id an
 * mehreren Tagen; mit der id allein fuehrten die Pfeiltasten von der zweiten
 * Zeile einer Serie zurueck zur ersten (der Baustein findet die ERSTE Zeile
 * zu einer ID). Ein Punkt statt eines Doppelpunkts: die Adresse traegt ihn
 * unkodiert, und die id ist eine Zahl. Haushaltshilfe-Besuche bekommen keine
 * - sie oeffnen ihr eigenes Modul, eine Vorwahl darf dorthin nicht fuehren.
 */
/** Die gewaehlte Zeile der Agenda neben der Detailspalte (utils/master-detail.js). */
export const AGENDA_SELECTED_ROW = '[data-md-id][aria-current="true"], [data-md-id] [aria-current="true"]';

export function agendaMdId(ev: CalendarEvent, day: string): string | null {
  if (ev?.housekeeping_visit_id) return null;
  return `${ev.id}.${day}`;
}

export function agendaMdIdAttr(ev: CalendarEvent, day: string): string {
  const id = agendaMdId(ev, day);
  return id ? ` data-md-id="${esc(id)}"` : '';
}

/**
 * WELCHES VORKOMMEN EIN CHIP MEINT, STEHT AM CHIP (#1607).
 *
 * Die Vorkommen einer Serie tragen alle die id ihrer Stammzeile - der Server
 * expandiert per `{ ...event }`. Monat, Woche und Tag suchten den angetippten
 * Termin trotzdem nur ueber `data-id` und bekamen das ERSTE geladene Vorkommen:
 * bei einer taeglichen Serie den Randtag des Ladefensters (`fetchWindow`, ein
 * Tag vor dem sichtbaren Bereich). Detailansicht, Editor und „nur dieser
 * Termin" (Speichern wie Loeschen) arbeiteten dann an diesem Tag statt am
 * angetippten.
 *
 * Der Beginn ist die Identitaet: zwei Vorkommen derselben Serie beginnen nie
 * im selben Augenblick. Er steht unveraendert am Chip und wird unveraendert
 * verglichen - keine Umrechnung in einen Tag, also auch keine Zone, die
 * danebenliegen kann. Ein mehrtaegiges Vorkommen traegt auf jedem seiner
 * Stuecke denselben Beginn.
 */
export function occurrenceAttr(ev: CalendarEvent | null | undefined): string {
  return ` data-occurrence="${esc(ev?.start_datetime ?? '')}"`;
}

/**
 * Der Termin zu einem Chip. Passt kein Beginn (ein Chip ohne das Attribut),
 * gilt die id nur, wenn sie EINDEUTIG ist: lieber oeffnet ein Klick nichts,
 * als dass er ein anderes Vorkommen zum Bearbeiten oder Loeschen anbietet.
 */
export function eventForChip(el: HTMLElement | null | undefined, events: CalendarEvent[] = state.events): CalendarEvent | null {
  const id = parseInt(el?.dataset?.id!, 10);
  const matches = events.filter((x) => x.id === id);
  const start = el?.dataset?.occurrence;
  if (start !== undefined) {
    const hit = matches.find((x) => (x.start_datetime ?? '') === start);
    if (hit) return hit;
  }
  return matches.length === 1 ? matches[0] : null;
}
