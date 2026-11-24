/**
 * Normalized local projections for native CalDAV VTODO exceptions.
 *
 * The task row remains the series master. A VTODO with RECURRENCE-ID is not
 * another task and must not enter the ordinary recurrence-followup chain:
 * that would lose the wire identity used by CalDAV clients. The raw component
 * is retained alongside fields Yuvomi can operate on locally; it remains the
 * source for unknown properties and VALARM data.
 */

import { expandRRULE, formatICSDate, parseVTODO, unfoldLines } from './ics-parser.js';
import { mapVtodoPriority, mapVtodoStatus, splitDue } from './caldav-reminders-sync.js';
import { householdTimeZone, localToUTCOccurrence, utcToWall } from '../utils/timezone.js';

const MAX_GENERATED_WINDOW_DAYS = 366;

function normalizeComponent(raw) {
  const text = String(raw ?? '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  return `${text.split('\n').join('\r\n').replace(/(?:\r\n)+$/, '')}\r\n`;
}

function completionTimestamp(value) {
  const parsed = value ? new Date(value) : new Date();
  if (Number.isNaN(parsed.getTime())) return new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
  return parsed.toISOString().replace(/\.\d{3}Z$/, 'Z');
}

function componentBlocks(raw) {
  return [...normalizeComponent(raw).matchAll(/BEGIN:VTODO[\s\S]*?END:VTODO\r?\n?/gi)]
    .map((match) => normalizeComponent(match[0]));
}

function splitIcsValues(value) {
  const values = [];
  let current = '';
  for (let index = 0; index < String(value ?? '').length; index += 1) {
    const ch = String(value)[index];
    if (ch === '\\' && index + 1 < String(value).length) {
      current += ch + String(value)[index + 1];
      index += 1;
    } else if (ch === ',') {
      values.push(current);
      current = '';
    } else {
      current += ch;
    }
  }
  values.push(current);
  return values.map((item) => item.trim()).filter(Boolean);
}

/** Read simple DATE/DATE-TIME recurrence members from one VTODO component. */
function recurrenceDateValues(block, property) {
  const values = [];
  const re = new RegExp(`^${property}((?:;[^:\\n]*)*):(.*)$`, 'gim');
  const unfolded = unfoldLines(block);
  let match;
  while ((match = re.exec(unfolded)) !== null) {
    const params = match[1] || '';
    const tzid = /;TZID=([^;:]+)/i.exec(params)?.[1]?.trim() || null;
    const isDate = /;VALUE=DATE(?:;|$)/i.test(params);
    for (const value of splitIcsValues(match[2])) {
      // VTODO RDATE/EXDATE members are DATE or DATE-TIME here. A PERIOD is
      // meaningful for VEVENT durations, not for a task due date; ignore it
      // in the read projection instead of inventing a due time.
      if (value.includes('/')) continue;
      const dateOnly = isDate || /^\d{8}$/.test(value);
      const normalized = formatICSDate(value, dateOnly, tzid);
      if (!normalized) continue;
      values.push({ value, tzid, isDate: dateOnly, normalized, legacy: normalized.slice(0, 10) });
    }
  }
  return values;
}

function wireDateTimeOf(block, property) {
  const match = new RegExp(`^${property}((?:;[^:\n]*)*):(.*)$`, 'im').exec(unfoldLines(block));
  if (!match) return null;
  const params = match[1] || '';
  const value = match[2].trim();
  const dateTime = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(?:Z)?$/i.exec(value);
  if (!dateTime) {
    const date = /^(\d{4})(\d{2})(\d{2})$/.exec(value);
    return date ? {
      date: `${date[1]}-${date[2]}-${date[3]}`,
      time: null,
      isDate: true,
      tzid: /;TZID=([^;:]+)/i.exec(params)?.[1]?.trim() || null,
    } : null;
  }
  return {
    date: `${dateTime[1]}-${dateTime[2]}-${dateTime[3]}`,
    time: `${dateTime[4]}:${dateTime[5]}:${dateTime[6]}`,
    isDate: false,
    isUtc: /Z$/i.test(value),
    tzid: /;TZID=([^;:]+)/i.exec(params)?.[1]?.trim() || null,
  };
}

function wallClockMs(wall) {
  if (!wall?.date || !wall?.time) return null;
  const value = Date.parse(`${wall.date}T${wall.time}Z`);
  return Number.isFinite(value) ? value : null;
}

function wallClockOf(ms) {
  if (!Number.isFinite(ms)) return null;
  const value = new Date(ms).toISOString();
  return { date: value.slice(0, 10), time: value.slice(11, 19) };
}

function dueWallDuration(anchor, due) {
  if (!anchor?.time || !due?.time || anchor.isDate || due.isDate) return null;
  const sameZone = (anchor.tzid || '').toLowerCase() === (due.tzid || '').toLowerCase();
  // A UTC value carries an instant rather than a floating wall clock. Keep the
  // existing instant-duration fallback for UTC/mixed-zone values; only equal
  // TZID (or two genuinely floating values) can safely preserve wall time.
  if (!sameZone || anchor.isUtc !== due.isUtc || (anchor.isUtc && due.isUtc)) return null;
  const dueMs = wallClockMs(due);
  const anchorMs = wallClockMs(anchor);
  if (!Number.isFinite(dueMs) || !Number.isFinite(anchorMs)) return null;
  return {
    mode: anchor.tzid ? 'zoned' : 'floating',
    tzid: anchor.tzid || null,
    offsetMs: dueMs - anchorMs,
  };
}

function shiftDateKey(value, days) {
  const date = new Date(`${value}T00:00:00Z`);
  if (Number.isNaN(date.getTime())) return value;
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

function recurrenceIdFromComponent(block) {
  const match = /^RECURRENCE-ID((?:;[^:\n]*)*):(.*)$/im.exec(block);
  if (!match) return null;
  const params = match[1] || '';
  const value = match[2].trim();
  const isDate = /;VALUE=DATE(?:;|$)/i.test(params) || /^\d{8}$/.test(value);
  const tzid = /;TZID=([^;:]+)/i.exec(params)?.[1]?.trim() || null;
  return formatICSDate(value, isDate, tzid);
}

function parseOverride(block) {
  const raw = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    block.replace(/\r?\n$/, ''),
    'END:VCALENDAR',
  ].join('\r\n');
  return parseVTODO(raw)[0] || null;
}

/**
 * Replace the normalized projection set for one native VTODO master.
 *
 * The caller owns the surrounding transaction. A full object PUT (including
 * the server-side merge for a partial exception PUT) is authoritative, so
 * exceptions absent from the incoming object are removed here as well.
 */
export function replaceTodoOccurrenceProjections(database, taskId, raw, {
  source = 'caldav',
  recordHistory = true,
} = {}) {
  const overrides = componentBlocks(raw)
    .map((block) => ({ block, recurrenceId: recurrenceIdFromComponent(block) }))
    .filter((entry) => entry.recurrenceId);
  const existing = database.prepare(`
    SELECT recurrence_id, priority, status, completed_at
      FROM caldav_server_todo_occurrences
     WHERE task_id = ?
  `).all(taskId);
  const previous = new Map(existing.map((row) => [row.recurrence_id, row]));
  const upsert = database.prepare(`
    INSERT INTO caldav_server_todo_occurrences
      (task_id, recurrence_id, title, description, due_date, due_time, priority,
       status, completed_at, raw_ics)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(task_id, recurrence_id) DO UPDATE SET
      title = excluded.title,
      description = excluded.description,
      due_date = excluded.due_date,
      due_time = excluded.due_time,
      priority = excluded.priority,
      status = excluded.status,
      completed_at = excluded.completed_at,
      raw_ics = excluded.raw_ics,
      updated_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now')
  `);
  const kept = [];
  for (const { block, recurrenceId } of overrides) {
    const todo = parseOverride(block);
    if (!todo) continue;
    const { date, time } = splitDue(todo.due, householdTimeZone(database));
    const prior = previous.get(recurrenceId);
    const status = mapVtodoStatus(todo, prior?.status || null);
    const enteringDone = status === 'done' && prior?.status !== 'done';
    const completedAt = status === 'done'
      ? (todo.completedAt || prior?.completed_at || (enteringDone ? completionTimestamp() : null))
      : null;
    upsert.run(
      taskId,
      recurrenceId,
      todo.summary || '(untitled)',
      todo.description || null,
      date,
      time,
      mapVtodoPriority(todo.priority, prior?.priority || null),
      status,
      completedAt,
      block,
    );
    if (recordHistory && status === 'done' && prior?.status !== 'done') {
      database.prepare(`
        INSERT OR IGNORE INTO caldav_server_todo_occurrence_completions
          (task_id, recurrence_id, completed_at, source)
        VALUES (?, ?, ?, ?)
      `).run(taskId, recurrenceId, completedAt, String(source || 'caldav'));
    }
    kept.push(recurrenceId);
  }

  if (kept.length) {
    const placeholders = kept.map(() => '?').join(', ');
    database.prepare(`
      DELETE FROM caldav_server_todo_occurrences
       WHERE task_id = ? AND recurrence_id NOT IN (${placeholders})
    `).run(taskId, ...kept);
  } else {
    database.prepare('DELETE FROM caldav_server_todo_occurrences WHERE task_id = ?').run(taskId);
  }

  return loadTodoOccurrenceProjections(database, taskId);
}

export function loadTodoOccurrenceProjections(database, taskId) {
  return database.prepare(`
    SELECT *
      FROM caldav_server_todo_occurrences
     WHERE task_id = ?
     ORDER BY recurrence_id
  `).all(taskId);
}

export function loadTodoOccurrenceCompletions(database, taskId, recurrenceId = null) {
  const rows = recurrenceId == null
    ? database.prepare(`
      SELECT recurrence_id, completed_at, source
        FROM caldav_server_todo_occurrence_completions
       WHERE task_id = ?
       ORDER BY recurrence_id, completed_at
    `).all(taskId)
    : database.prepare(`
      SELECT recurrence_id, completed_at, source
        FROM caldav_server_todo_occurrence_completions
       WHERE task_id = ? AND recurrence_id = ?
       ORDER BY completed_at
    `).all(taskId, recurrenceId);
  return rows.map((row) => ({
    recurrence_id: row.recurrence_id,
    completed_at: row.completed_at,
    source: row.source,
  }));
}

function dateKey(value) {
  const match = /^(\d{4}-\d{2}-\d{2})/.exec(String(value ?? ''));
  return match?.[1] || null;
}

function validDateKey(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(value ?? ''))) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

export function todoOccurrenceWindow(from, to) {
  if (!validDateKey(from) || !validDateKey(to) || from > to) {
    const error = new Error('from and to must be valid YYYY-MM-DD dates with from <= to.');
    error.status = 400;
    error.code = 'caldav_occurrence_invalid_window';
    throw error;
  }
  const days = (new Date(`${to}T00:00:00Z`) - new Date(`${from}T00:00:00Z`)) / 86400000;
  if (days > MAX_GENERATED_WINDOW_DAYS) {
    const error = new Error(`The generated occurrence window cannot exceed ${MAX_GENERATED_WINDOW_DAYS} days.`);
    error.status = 400;
    error.code = 'caldav_occurrence_window_too_large';
    throw error;
  }
  return { from, to };
}

export function todoOccurrenceInWindow(row, window) {
  if (!window) return true;
  // An exception may intentionally clear DUE. Its RECURRENCE-ID still gives
  // it a stable place in a bounded read window. When DUE exists, use the
  // edited due day first so explicit and generated projections use the same
  // local task-facing window semantics.
  const day = dateKey(row.due_date) || dateKey(row.recurrence_id);
  return !!day && day >= window.from && day <= window.to;
}

function generatedTodoOccurrences(database, raw, window) {
  const blocks = componentBlocks(raw);
  const masterBlock = blocks.find((block) => !/^RECURRENCE-ID(?:;[^:\n]*)*:/im.test(block));
  const todos = parseVTODO(raw);
  const master = todos.find((todo) => !todo.override);
  if (!masterBlock || (!master?.dtstart && !master?.due) || !window) return [];

  const zone = householdTimeZone(database);
  // RFC 5545 recurrence identities are anchored at DTSTART. A number of
  // VTODO clients omit DTSTART and use DUE as the only date, so retain that
  // as the compatibility fallback instead of rejecting those objects.
  const anchorProperty = master.dtstart ? 'DTSTART' : 'DUE';
  const anchor = master.dtstart || master.due;
  const wireAnchor = wireDateTimeOf(masterBlock, anchorProperty);
  const wireDue = wireDateTimeOf(masterBlock, 'DUE');
  const allDay = !String(anchor).includes('T');
  const exdates = recurrenceDateValues(masterBlock, 'EXDATE');
  const rdates = recurrenceDateValues(masterBlock, 'RDATE');
  const explicitIds = new Set(blocks.map(recurrenceIdFromComponent).filter(Boolean));
  const excluded = new Set(exdates.map((entry) => entry.normalized));
  const generated = [];
  const seen = new Set();

  // A VTODO may carry both a start and a due boundary. Every recurrence gets
  // the same boundary offset; the recurrence identity itself remains the
  // DTSTART instant. With no DTSTART, DUE is the anchor and therefore maps
  // one-to-one as it did historically.
  let dueOffsetMs = 0;
  let dueOffsetDays = 0;
  let canDeriveDue = Boolean(master.due);
  const wallDueDuration = master.dtstart && master.due
    ? dueWallDuration(wireAnchor, wireDue)
    : null;
  if (master.dtstart && master.due) {
    if (wireAnchor?.isDate && wireDue?.isDate) {
      const offsetMs = (
        Date.parse(`${wireDue.date}T00:00:00Z`)
        - Date.parse(`${wireAnchor.date}T00:00:00Z`)
      );
      canDeriveDue = Number.isFinite(offsetMs);
      if (canDeriveDue) dueOffsetDays = Math.round(offsetMs / 86400000);
    } else {
      const startMs = Date.parse(master.dtstart);
      const dueMs = Date.parse(master.due);
      dueOffsetMs = dueMs - startMs;
      canDeriveDue = Number.isFinite(startMs) && Number.isFinite(dueMs);
    }
  }

  const dueForAnchor = (recurrenceStart) => {
    if (!master.due || !canDeriveDue) return null;
    if (!master.dtstart) return recurrenceStart;
    if (wireAnchor?.isDate && wireDue?.isDate) {
      return shiftDateKey(String(recurrenceStart).slice(0, 10), dueOffsetDays);
    }
    if (wallDueDuration) {
      const anchorWall = wallDueDuration.mode === 'zoned'
        ? utcToWall(recurrenceStart, wallDueDuration.tzid)
        : {
          date: String(recurrenceStart).slice(0, 10),
          time: String(recurrenceStart).slice(11, 19),
        };
      const anchorWallMs = wallClockMs(anchorWall);
      if (!Number.isFinite(anchorWallMs)) return null;
      const dueWall = wallClockOf(anchorWallMs + wallDueDuration.offsetMs);
      if (!dueWall) return null;
      if (wallDueDuration.mode === 'zoned') {
        return localToUTCOccurrence(`${dueWall.date}T${dueWall.time}`, wallDueDuration.tzid);
      }
      return `${dueWall.date}T${dueWall.time}`;
    }
    const startMs = Date.parse(String(recurrenceStart));
    if (!Number.isFinite(startMs)) return null;
    return new Date(startMs + dueOffsetMs).toISOString().replace('.000Z', 'Z');
  };

  const append = (recurrenceStart, source) => {
    const normalized = String(recurrenceStart || '').trim();
    const due = dueForAnchor(normalized);
    const dueSplit = due ? splitDue(due, zone) : { date: null, time: null };
    const anchorSplit = splitDue(normalized, zone);
    const day = dueSplit.date || anchorSplit.date || dateKey(normalized);
    if (!normalized || !day || day < window.from || day > window.to
      || excluded.has(normalized) || explicitIds.has(normalized) || seen.has(normalized)) return;
    generated.push({
      recurrence_id: normalized,
      title: master.summary,
      description: master.description,
      due_date: dueSplit.date,
      due_time: dueSplit.time,
      priority: mapVtodoPriority(master.priority),
      status: mapVtodoStatus(master),
      completed_at: null,
      generated: true,
      generated_from: source,
    });
    seen.add(normalized);
  };

  if (master.rrule) {
    const expanded = expandRRULE({
      uid: master.uid,
      summary: master.summary,
      description: master.description,
      dtstart: anchor,
      rrule: master.rrule,
      allDay,
      tzid: wireAnchor?.tzid || (anchorProperty === 'DUE' ? master.dueZone : master.dtstartZone),
      wireStartDate: wireAnchor?.date || null,
      wireStartTime: wireAnchor?.time || null,
      exdateRaws: exdates,
      exdates: exdates.map((entry) => entry.normalized),
    }, shiftDateKey(window.from, -2), shiftDateKey(window.to, 2));
    for (const occurrence of expanded) append(occurrence.dtstart, 'rrule');
  }
  for (const entry of rdates) append(entry.normalized, 'rdate');
  return generated.sort((left, right) => left.recurrence_id.localeCompare(right.recurrence_id));
}

export { generatedTodoOccurrences };
