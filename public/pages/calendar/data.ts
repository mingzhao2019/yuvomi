/**
 * Loading: the range of a view, local calendars, users, preferences.
 * Part of the calendar page; the entry and the order of the parts: calendar/index.ts.
 */

import { api } from '/api.js';
import { getLocale, setWeekStart, t } from '/i18n.js';
import { weekStartIndex, addLocalDays } from '/shared/date.js';
import { localizeBirthdayEvent } from '/utils/birthday-event.js';
import { errorSentence } from '/utils/friendly-error.js';
import { applyPendingCalendarDeleteOverlay } from '/utils/calendar-delete.js';
import { reloadAfterSave } from '/utils/reload-after-save.js';
import { refresh as refreshReminders } from '/reminders.js';
import { calHooks, calState, calendarLoads, state, wasteLoads } from './state.ts';
import type { CalendarEvent, CalendarHoliday, CalendarPreferences, CalendarScheduleEntry, CalendarScheduleWarning, CalendarTask, CalendarWasteOccurrence } from './state.ts';
import { addDays, getRangeForView } from './dates.ts';
import { UP_NEXT_DAYS, scheduleEnabled, wasteEnabled } from './filters-model.ts';
import { eventCompletionKey, filterTasksForCalendar } from './day-items.ts';
import { showToast } from '/utils/toast-show.js';
import { shouldDisplayChineseLunar } from '/utils/lunar.js';

// --------------------------------------------------------
// API
// --------------------------------------------------------

/** The answers loadRange() collects in one generation; each API answer is an envelope with `data`. */
interface LoadRangeAnswers {
  evRes: { data?: CalendarEvent[] | null };
  taskRes: { data?: CalendarTask[] | null };
  holRes: { data?: CalendarHoliday[] | null };
  scheduleRes: { data?: { entries?: CalendarScheduleEntry[]; warnings?: CalendarScheduleWarning[] } | null };
  offlineSince: Date | null;
}

/**
 * Ladefenster mit einem Tag Rand an beiden Seiten.
 *
 * Extern synchronisierte Termine liegen als UTC in der Datenbank
 * (`2035-03-13T02:00:00Z`), der Serverfilter vergleicht deren UTC-Kalendertag
 * gegen die lokalen Tagesschluessel dieser Ansicht. Westlich von UTC faellt ein
 * Abendtermin dadurch auf den UTC-Folgetag und aus einem Fenster heraus, das
 * genau die angezeigten Tage umfasst: in der Tagesansicht (Fenster = ein Tag)
 * fehlte er komplett, in Woche und Monat nur am Rand (#824).
 *
 * Der Rand deckt jeden realen Zeitzonenversatz (UTC-12..UTC+14) ab. Welche
 * Termine wirklich auf einen Tag gehoeren, entscheidet ohnehin erst
 * buildDayIndex() lokal - dort klammert state.rangeFrom/rangeTo auf das
 * Anzeigefenster, weshalb die Randtage nichts Fremdes einblenden.
 */
export function fetchWindow(from: string, to: string) {
  return { from: addLocalDays(from, -1), to: addLocalDays(to, 1) };
}

/**
 * Waste-Vorkommen fuer den sichtbaren Bereich, UNABHAENGIG von loadRange().
 *
 * Zwei Grunde fuer den eigenen Weg statt eines fuenften Eintrags im
 * Promise.all von loadRange(): erstens soll ein Ladefehler HIER sichtbar
 * bleiben (state.wasteLoadError), waehrend die anderen drei Nebenquellen
 * (Aufgaben/Feiertage/Schichtplan) ihren Fehler traditionell in eine leere
 * Liste uebersetzen und ihn damit von "keine Eintraege" ununterscheidbar
 * machen. Zweitens: ein abgeschaltetes oder ungelesenes Waste-Modul loest
 * ueberhaupt keinen Request aus (wasteEnabled()), waehrend der Schichtplan-Weg
 * nur die Modul-Abschaltung, nicht die Leserechte prueft - Waste verlangt
 * ausdruecklich beides, "eingeschaltet UND lesbar".
 */
async function loadWasteRange(from: string, to: string) {
  if (!wasteEnabled()) {
    state.wasteOccurrences = [];
    state.wasteLoadError = null;
    return;
  }
  const win = fetchWindow(from, to);
  const selection = { view: state.view, cursor: state.cursor, from, to };
  await wasteLoads.run(
    () => api.get(`/waste/occurrences?from=${win.from}&to=${win.to}`),
    {
      isCurrent: () => {
        const selected = getRangeForView(state.view, state.cursor!);
        return state.view === selection.view
          && state.cursor === selection.cursor
          && selected.from === selection.from
          && selected.to === selection.to;
      },
      apply: (res: { data?: CalendarWasteOccurrence[] | null }) => {
        state.wasteOccurrences = res.data ?? [];
        state.wasteLoadError = null;
      },
      applyError: (err: Error) => {
        console.error('[Calendar] loadWasteRange Fehler:', err);
        state.wasteOccurrences = [];
        state.wasteLoadError = err;
      },
    },
  );
}

export async function loadRange(from: string, to: string) {
  const win     = fetchWindow(from, to);
  const calPath = `/calendar?from=${win.from}&to=${win.to}`;
  const selection = { view: state.view, cursor: state.cursor, from, to };
  // Parallel, aber ABSICHTLICH nicht Teil desselben Promise.all/Koordinators
  // weiter unten: loadWasteRange() traegt ihren eigenen Fehlerzustand
  // (state.wasteLoadError) und darf events/tasks/holidays/scheduleEntries bei
  // einem Fehlschlag nicht mit in den Fehlerzustand reissen.
  const wastePromise = loadWasteRange(from, to);
  await calendarLoads.run(
    async () => {
      const [evRes, taskRes, holRes, scheduleRes] = await Promise.all([
        api.get(calPath),
        api.get("/tasks?include_future=1").catch((err) => { console.warn("[Calendar] Tasks fetch failed:", err); return { data: [] }; }),
        api.get(`/calendar/holidays?from=${from}&to=${to}`).catch(() => ({ data: [] })),
        scheduleEnabled()
          ? api.get(`/schedule/entries?from=${from}&to=${to}`).catch(() => ({ data: { entries: [] } }))
          : Promise.resolve({ data: { entries: [] } }),
      ]);
      const offlineSince = navigator.onLine ? null : await getCachedAt(calPath);
      return { evRes, taskRes, holRes, scheduleRes, offlineSince };
    },
    {
      isCurrent: () => {
        const selected = getRangeForView(state.view, state.cursor!);
        return state.view === selection.view
          && state.cursor === selection.cursor
          && selected.from === selection.from
          && selected.to === selection.to;
      },
      apply: ({ evRes, taskRes, holRes, scheduleRes, offlineSince }: LoadRangeAnswers) => {
        state.loadError = null;
        state.events = (evRes.data ?? []).map(localizeBirthdayEvent) as CalendarEvent[];
        applyPendingCalendarDeleteOverlay(state, { freshEvents: true });
        state.tasks = filterTasksForCalendar(taskRes.data ?? []);
        state.holidays = holRes.data ?? [];
        state.scheduleEntries = scheduleRes.data?.entries ?? [];
        state.scheduleWarnings = scheduleRes.data?.warnings ?? [];
        state.offlineSince = offlineSince;
        state.rangeFrom = from;
        state.rangeTo   = to;
        // Ein frischer Stand, der die naechsten Wochen beruehrt (Speichern,
        // Loeschen, Heute), gilt auch fuer „Als Naechstes" in der Seitenleiste.
        if (from <= addDays(state.today, UP_NEXT_DAYS) && to >= state.today) calState._upNext.day = null;
      },
      applyError: (err: Error) => {
        console.error('[Calendar] loadRange Fehler:', err);
        // Der Toast allein liess ein leeres Monatsgitter stehen - nicht zu
        // unterscheiden von einem Monat ohne Termine - und in der Agenda den
        // Leerzustand „Keine Termine" samt „Neuer Termin". Dieselbe Verwechslung,
        // die Einkauf und Essensplan 2026-07-30 hatten (Critique P0). `renderView`
        // prueft das Feld jetzt vor allen vier Ansichten.
        state.loadError = err;
        state.events   = [];
        state.tasks    = [];
        state.holidays = [];
        state.scheduleEntries = [];
        state.scheduleWarnings = [];
        state.offlineSince = null;
        state.rangeFrom = from;
        state.rangeTo   = to;
      },
    },
  );
  await wastePromise;
}

export async function loadLocalCalendars() {
  try {
    const res = await api.get('/calendar/calendars');
    state.localCalendars = Array.isArray(res.data) ? res.data : [];
    state.calendarSourceCatalog = Array.isArray(res.sources) ? res.sources : null;
    state.localCalendarsError = null;
  } catch (err) {
    console.warn('[Calendar] Local calendars fetch failed:', err);
    state.localCalendars = [];
    state.calendarSourceCatalog = null;
    state.localCalendarsError = err as Error;
  }
}

/**
 * Eine Aufgabe aus dem Kalender öffnen (#918).
 *
 * Bis dahin sprang ein Klick auf einen Aufgaben-Chip ins Aufgabenmodul: Der
 * Kalender war weg, der Monat, den man gerade las, auch, und der Weg zurück
 * ging über die Navigation. Für das Abhaken einer Aufgabe, die man auf ihrem
 * Tag stehen sieht, war das der ganze Vorgang.
 *
 * Jetzt öffnet dieselbe Leseansicht, die das Aufgabenmodul öffnet - über den
 * einen Einstieg dort, nicht über eine zweite, kleinere Fassung hier. Das
 * Modul wird dafür nachgeladen und nicht mit importiert: Es zieht das
 * Aufgabenformular mit sich, und dessen Gewicht gehört nicht in den Start des
 * Kalenders.
 *
 * Nach einer Änderung wird der sichtbare Bereich neu geholt statt nur neu
 * gezeichnet: Abhaken, Ablegen und Löschen ändern, WELCHE Aufgaben auf einem
 * Tag stehen, nicht nur wie sie aussehen.
 */
export async function openTaskFromCalendar(taskId: number | string, { pane = null, signal = null }: { pane?: HTMLElement | null; signal?: AbortSignal | null } = {}) {
  try {
    const { openTaskById } = await import('/pages/tasks/index.ts');
    await openTaskById(taskId, {
      user: state.user,
      container: calState._container,
      onChanged: async () => {
        await loadRange(state.rangeFrom, state.rangeTo);
        calHooks.renderView!();
      },
      pane,
      signal,
    });
  } catch (err) {
    console.error('[Calendar] Aufgabe konnte nicht geöffnet werden:', err);
    if (pane) {
      const status = (err as { status?: number } | null)?.status;
      if (status === 404 || status === 403) return false;
      throw err;
    }
    showToast(errorSentence(err, 'tasks.loadError'), 'danger');
  }
}

function completionEvents(eventId: string | number, completionKey: string) {
  return [state.events, calState.searchResults]
    .flatMap((events) => events)
    .filter((event) => String(event?.id) === String(eventId)
      && eventCompletionKey(event) === String(completionKey));
}

function updateCalendarEventCompletionState(eventId: string | number, completionKey: string, completed: boolean) {
  const escapedId = CSS.escape(String(eventId));
  const escapedKey = CSS.escape(String(completionKey));
  const selector = `[data-calendar-event-action="toggle"][data-event-id="${escapedId}"][data-completion-key="${escapedKey}"]`;
  const event = completionEvents(eventId, completionKey)[0];
  const title = t(completed ? 'calendar.markIncomplete' : 'calendar.markComplete', { title: event?.title || '' });
  for (const control of [...(calState._container?.querySelectorAll<HTMLButtonElement>(selector) ?? [])]) {
    control.classList.toggle('cal-event__archive--done', completed);
    control.setAttribute('aria-pressed', String(completed));
    control.setAttribute('aria-label', title);
    control.title = title;
    control.replaceChildren();
    control.insertAdjacentHTML('beforeend', `<i data-lucide="${completed ? 'archive-restore' : 'archive'}" aria-hidden="true"></i>`);
    control.closest('[data-calendar-event]')?.classList.toggle('cal-event--done', completed);
  }
  if (window.lucide && calState._container) window.lucide.createIcons({ el: calState._container });
}

export async function toggleCalendarEventCompletion(eventId: string | number, completionKey: string, control?: HTMLButtonElement | null) {
  const events = completionEvents(eventId, completionKey);
  const event = events[0];
  if (!event || control?.disabled) return;
  const previous = !!event.completed;
  const previousCompletedAt = event.completed_at ?? null;
  const next = !previous;
  if (control) control.disabled = true;
  events.forEach((item) => {
    item.completed = next;
    item.completed_at = next ? new Date().toISOString() : null;
  });
  updateCalendarEventCompletionState(eventId, completionKey, next);
  try {
    const response = await api.patch(`/calendar/${encodeURIComponent(eventId)}/completion`, {
      completed: next,
      occurrence_key: completionKey,
    });
    if (response?.data) {
      const completed = !!response.data.completed;
      events.forEach((item) => {
        item.completed = completed;
        item.completed_at = response.data.completed_at ?? null;
      });
      updateCalendarEventCompletionState(eventId, completionKey, completed);
    }
  } catch (err) {
    events.forEach((item) => {
      item.completed = previous;
      item.completed_at = previousCompletedAt;
    });
    updateCalendarEventCompletionState(eventId, completionKey, previous);
    showToast(errorSentence(err, 'calendar.saveError'), 'danger');
  } finally {
    const escapedId = CSS.escape(String(eventId));
    const escapedKey = CSS.escape(String(completionKey));
    for (const item of [...(calState._container?.querySelectorAll<HTMLButtonElement>(`[data-calendar-event-action="toggle"][data-event-id="${escapedId}"][data-completion-key="${escapedKey}"]`) ?? [])]) item.disabled = false;
  }
}

function updateCalendarTaskChipState(taskId: string | number, status: string) {
  const done = status === 'done';
  const task = state.tasks.find((item) => String(item.id) === String(taskId));
  const title = t(done ? 'tasks.markOpen' : 'tasks.markDone', { title: task?.title || '' });
  for (const chip of [...(calState._container?.querySelectorAll<HTMLElement>('.cal-task-chip') ?? [])]
    .filter((item) => String(item.dataset.taskId) === String(taskId))) {
    chip.classList.toggle('cal-task-chip--done', done);
    const check = chip.querySelector<HTMLButtonElement>('.cal-task-chip__check');
    if (!check) continue;
    check.classList.toggle('cal-task-chip__check--done', done);
    check.setAttribute('aria-pressed', String(done));
    check.setAttribute('aria-label', title);
    check.title = title;
    check.replaceChildren();
    if (done) check.insertAdjacentHTML('beforeend', '<i data-lucide="check" aria-hidden="true"></i>');
  }
  if (window.lucide && calState._container) window.lucide.createIcons({ el: calState._container });
}

export async function toggleCalendarTaskStatus(taskId: string | number, control?: HTMLButtonElement | null) {
  const task = state.tasks.find((item) => String(item.id) === String(taskId));
  if (!task || control?.disabled) return;
  const previous = task.status;
  const next = previous === 'done' ? 'open' : 'done';
  if (control) control.disabled = true;
  task.status = next;
  updateCalendarTaskChipState(taskId, next);
  try {
    await api.patch(`/tasks/${encodeURIComponent(taskId)}/status`, { status: next });
    refreshReminders();
    if (state.rangeFrom && state.rangeTo) {
      await reloadAfterSave(() => loadRange(state.rangeFrom, state.rangeTo));
      calHooks.renderView!();
    }
  } catch (err) {
    task.status = previous;
    updateCalendarTaskChipState(taskId, previous);
    showToast(errorSentence(err, 'calendar.saveError'), 'danger');
  } finally {
    const current = [...(calState._container?.querySelectorAll<HTMLElement>('.cal-task-chip') ?? [])]
      .find((chip) => String(chip.dataset.taskId) === String(taskId))
      ?.querySelector<HTMLButtonElement>('.cal-task-chip__check');
    if (current) current.disabled = false;
  }
}

export function handleCalendarEventToggle(event: Event): boolean {
  const target = event.target as Element | null;
  const control = target?.closest<HTMLButtonElement>('[data-calendar-event-action="toggle"]');
  if (!control) return false;
  event.preventDefault();
  event.stopPropagation();
  void toggleCalendarEventCompletion(control.dataset.eventId || '', control.dataset.completionKey || '', control);
  return true;
}

export function handleCalendarTaskToggle(event: Event): boolean {
  const target = event.target as Element | null;
  const control = target?.closest<HTMLButtonElement>('[data-calendar-task-action="toggle"]');
  if (!control) return false;
  event.preventDefault();
  event.stopPropagation();
  void toggleCalendarTaskStatus(control.closest<HTMLElement>('.cal-task-chip')?.dataset.taskId || '', control);
  return true;
}

/** Steht die Serie mit dieser Stamm-ID im Zustand, als Stammzeile oder Vorkommen? */
export function includesSeries(events: CalendarEvent[], seriesId: string | number | null | undefined): boolean {
  const id = Number(seriesId);
  return events.some((ev) => Number(ev.series_id ?? ev.id) === id || Number(ev.id) === id);
}

/**
 * Nur die Kalender-Events der aktuell gewählten Ansicht neu laden (ohne Tasks/Feiertage).
 * Für serienweite Bearbeitungen (#532), bei denen sich lediglich die Expansion
 * ändert - vermeidet das Überholen unveränderter Tasks/Feiertage aus loadRange.
 * Die Ansicht wird aus Cursor + View neu berechnet statt aus rangeFrom/rangeTo
 * gelesen: ein Delete-Commit kann genau während eines Navigations-Loads fällig
 * werden, und dann gehört die autoritative Antwort bereits zum neuen Cursor.
 *
 * `fresh` ist nur wahr, wenn eine Netzantwort angekommen UND angewendet ist: ein
 * Fehler, ein Cache-Treffer des Service Workers oder eine von einem neueren Laden
 * ueberholte Antwort lassen den Aufrufer wissen, dass sein Schreibvorgang im
 * Zustand womoeglich fehlt.
 * @returns {Promise<{fresh: boolean}>}
 */
export async function reloadCalendarEventsOnly() {
  let fresh = false;
  let applied = false;
  try {
    const { from, to } = getRangeForView(state.view, state.cursor!);
    const selection = { view: state.view, cursor: state.cursor, from, to };
    const win = fetchWindow(from, to);
    applied = await calendarLoads.run(
      async () => {
        // Die Herkunft gehoert zum Ergebnis: eine Antwort aus dem Offline-Cache
        // des Service Workers ist ein Stand von VOR dem Schreibvorgang, der
        // dieses Neuladen ausgeloest hat.
        const { data, fromCache } = await api.getWithSource(`/calendar?from=${win.from}&to=${win.to}`);
        fresh = !fromCache;
        return data;
      },
      {
        isCurrent: () => {
          const selected = getRangeForView(state.view, state.cursor!);
          return state.view === selection.view
            && state.cursor === selection.cursor
            && selected.from === selection.from
            && selected.to === selection.to;
        },
        apply: (res: { data?: CalendarEvent[] | null }) => {
          state.events = (res.data ?? []).map(localizeBirthdayEvent) as CalendarEvent[];
          applyPendingCalendarDeleteOverlay(state, { freshEvents: true });
        },
      },
    );
  } catch (err) {
    console.error('[Calendar] reloadCalendarEventsOnly Fehler:', err);
    return { fresh: false };
  }
  return { fresh: applied && fresh };
}

/**
 * Reconcile every calendar layer after a delayed destructive commit.
 *
 * A delete changes only events, but this intentionally uses the full range
 * loader: it makes events, range bounds, load/offline state and every rendered
 * layer one authoritative snapshot after the five-second delay. Reusing the
 * event-only loader would leave the next reader tempted to restore the old
 * partial-state race this path exists to close.
 */
export async function reloadCalendarRangeAfterDelete() {
  const { from, to } = getRangeForView(state.view, state.cursor!);
  await loadRange(from, to);
}

/**
 * Liest den x-cached-at-Zeitstempel einer offline bedienten API-Antwort aus dem
 * Service-Worker-API-Cache. Findet den Cache versionsunabhängig per Prefix.
 * @returns {Promise<Date|null>}
 */
async function getCachedAt(path: string): Promise<Date | null> {
  if (typeof caches === 'undefined') return null;
  try {
    const names    = await caches.keys();
    const apiCache = names.find((n) => n.startsWith('yuvomi-api-'));
    if (!apiCache) return null;
    const cache = await caches.open(apiCache);
    const res   = await cache.match(`/api/v1${path}`);
    const ts    = res?.headers.get('x-cached-at');
    const ms    = ts ? Number(ts) : NaN;
    return Number.isFinite(ms) ? new Date(ms) : null;
  } catch {
    return null;
  }
}

/**
 * Auswahl und Personenfilter zeigen Haushaltsmitglieder (#1207). Die Namen
 * bestehender Dienstplan-Eintraege kommen aus dem Kontenverzeichnis: auch
 * Hauspersonal kann einen Plan haben, und sein Eintrag soll einen Namen tragen.
 */
export async function loadUsers() {
  const [members, directory] = await Promise.all([
    api.get('/family/members').then((res) => res.data ?? []).catch(() => []),
    api.get('/auth/users').then((res) => res.data ?? []).catch(() => []),
  ]);
  state.users = members;
  state.userDirectory = directory;
}

/**
 * Was das Terminformular aus den Praeferenzen liest: Wochenstart, Dauer,
 * Erinnerungen, "mir zuweisen", Sync-Ziel und der Speicherort fuer Anhaenge.
 * Die Kalenderseite holt sie beim Aufbau; ein Termin, der UEBER einer anderen
 * Seite bearbeitet wird (openEventById), holt sie selbst (loadAwayFormContext).
 */
export function applyEventFormPreferences(prefs: CalendarPreferences = {}, documentOptions: { active_upload_backend?: string | null } = {}) {
  state.holidayPrefs  = prefs ?? {};
  state.weekStart     = weekStartIndex(prefs?.week_start);
  // Der frische Wert auch fuer den Datepicker, der ihn aus i18n.js liest (#2533).
  if (prefs?.week_start) setWeekStart(prefs.week_start);
  state.defaultDuration = Number(prefs?.calendar_default_duration) || 60;
  // Standardwerte für neue Termine (#497/#498).
  state.defaultReminders = Array.isArray(prefs?.calendar_default_reminders)
    ? prefs.calendar_default_reminders.map(Number)
    : [15];
  state.defaultAllDayReminderTime = /^\d{2}:\d{2}$/.test(
    prefs?.calendar_default_all_day_reminder_time || '',
  ) ? prefs.calendar_default_all_day_reminder_time || '09:00' : '09:00';
  // Lunar labels are intentionally limited to the Chinese locale/region and
  // to browsers whose ICU data supports the Chinese calendar.
  state.showLunar = shouldDisplayChineseLunar({
    enabled: prefs?.calendar_show_lunar,
    region: prefs?.region,
    locale: getLocale(),
  });
  state.defaultAssignMe  = !!prefs?.calendar_default_assign_me;
  // Standard-Sync-Ziel für eigene neue Termine (#620).
  state.defaultSyncTarget = prefs?.calendar_default_target || '';
  state.documentUploadBackend = documentOptions?.active_upload_backend ?? 'local';
}

export async function reloadForView() {
  const { from, to } = getRangeForView(state.view, state.cursor!);
  // A navigation is a newer selection even when its range is already cached.
  // This invalidates an in-flight response for the range just left.
  calendarLoads.invalidate();

  if (from !== state.rangeFrom || to !== state.rangeTo) {
    await loadRange(from, to);
  }
}
