/**
 * Normalized local projections for native CalDAV VTODO exceptions.
 *
 * The task row remains the series master. A VTODO with RECURRENCE-ID is not
 * another task and must not enter the ordinary recurrence-followup chain:
 * that would lose the wire identity used by CalDAV clients. The raw component
 * is retained alongside fields Yuvomi can operate on locally; it remains the
 * source for unknown properties and VALARM data.
 */

import { formatICSDate, parseVTODO } from './ics-parser.js';
import { mapVtodoPriority, mapVtodoStatus, splitDue } from './caldav-reminders-sync.js';
import { householdTimeZone } from '../utils/timezone.js';

function normalizeComponent(raw) {
  const text = String(raw ?? '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  return `${text.split('\n').join('\r\n').replace(/(?:\r\n)+$/, '')}\r\n`;
}

function componentBlocks(raw) {
  return [...normalizeComponent(raw).matchAll(/BEGIN:VTODO[\s\S]*?END:VTODO\r?\n?/gi)]
    .map((match) => normalizeComponent(match[0]));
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
export function replaceTodoOccurrenceProjections(database, taskId, raw) {
  const overrides = componentBlocks(raw)
    .map((block) => ({ block, recurrenceId: recurrenceIdFromComponent(block) }))
    .filter((entry) => entry.recurrenceId);
  const existing = database.prepare(`
    SELECT recurrence_id, priority, status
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
    upsert.run(
      taskId,
      recurrenceId,
      todo.summary || '(untitled)',
      todo.description || null,
      date,
      time,
      mapVtodoPriority(todo.priority, prior?.priority || null),
      mapVtodoStatus(todo, prior?.status || null),
      todo.completedAt || null,
      block,
    );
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
