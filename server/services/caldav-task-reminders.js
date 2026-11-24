/**
 * VTODO reminder projection.
 *
 * CalDAV VTODO VALARMs are a wire representation; Yuvomi notifications use
 * absolute UTC instants in `reminders.remind_at`.  Keep the conversion here so
 * the native server and the external CalDAV mirror do not quietly disagree.
 */

import {
  hasExplicitZone,
  householdTimeZone,
  localToUTC,
} from '../utils/timezone.js';

export const MAX_TASK_REMINDERS = 5;

function tableExists(database) {
  try {
    return Boolean(database.prepare(
      "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'reminders'",
    ).get());
  } catch {
    return false;
  }
}

function hasColumn(database, table, column) {
  try {
    return database.prepare(`PRAGMA table_info(${table})`).all()
      .some((row) => row.name === column);
  } catch {
    return false;
  }
}

function hasAssignedFrom(database) {
  return hasColumn(database, 'reminders', 'assigned_from');
}

function hasTaskReminderOutboundDirty(database) {
  return hasColumn(database, 'tasks', 'reminder_outbound_dirty');
}

function canonicalUtc(ms) {
  if (!Number.isFinite(ms)) return null;
  const date = new Date(ms);
  return Number.isNaN(date.getTime()) ? null : date.toISOString().slice(0, 19);
}

function valueWithSeconds(value) {
  const raw = String(value ?? '').trim();
  return /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(raw) ? `${raw}:00` : raw;
}

/** Convert a parsed iCalendar date/datetime to an instant. */
function instantMs(value, database, fallbackZone = null) {
  const raw = String(value ?? '').trim();
  if (!raw) return null;
  const zone = fallbackZone || householdTimeZone(database);
  if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
    const utc = localToUTC(`${raw}T00:00:00`, zone);
    const ms = Date.parse(utc);
    return Number.isFinite(ms) ? ms : null;
  }
  if (hasExplicitZone(raw)) {
    const ms = Date.parse(raw);
    return Number.isFinite(ms) ? ms : null;
  }
  const utc = localToUTC(valueWithSeconds(raw), zone);
  const ms = Date.parse(utc);
  return Number.isFinite(ms) ? ms : null;
}

function uniqueReminderAts(values) {
  return [...new Set((Array.isArray(values) ? values : [])
    .map((value) => String(value ?? '').trim())
    .filter(Boolean))]
    .sort()
    .slice(0, MAX_TASK_REMINDERS);
}

/**
 * Translate supported DISPLAY alarms from one VTODO into absolute reminder
 * instants. VTODO has no DTEND, so RELATED=END is anchored to DUE. Clients
 * which omit DTSTART are common; for them START also falls back to DUE.
 */
export function reminderAtsFromVtodoAlarms(todo, database) {
  if (!Array.isArray(todo?.alarms)) return [];
  const startMs = instantMs(todo.dtstart, database) ?? instantMs(todo.due, database);
  const endMs = instantMs(todo.due, database);
  const values = [];
  for (const alarm of todo.alarms) {
    if (!alarm || String(alarm.action || 'DISPLAY').toUpperCase() !== 'DISPLAY') continue;
    const repeatCount = Number.isSafeInteger(Number(alarm.repeat))
      && Number(alarm.repeat) > 0
      && Number.isFinite(Number(alarm.repeatDurationMinutes))
      && Number(alarm.repeatDurationMinutes) > 0
      ? Math.min(Number(alarm.repeat), MAX_TASK_REMINDERS - 1)
      : 0;
    const repeatDurationMinutes = Number(alarm.repeatDurationMinutes);
    const repeatStepMs = Number.isFinite(repeatDurationMinutes) && repeatDurationMinutes > 0
      ? repeatDurationMinutes * 60_000
      : 0;
    if (alarm.triggerType === 'relative'
      && (Number.isFinite(Number(alarm.minutesBeforeStart))
        || Number.isFinite(Number(alarm.minutesAfterStart)))) {
      const related = String(alarm.related || 'START').toUpperCase();
      const baseMs = related === 'END' ? endMs : startMs;
      if (baseMs === null) continue;
      const offsetMinutes = Number.isFinite(Number(alarm.minutesAfterStart))
        ? Number(alarm.minutesAfterStart)
        : -Math.max(0, Number(alarm.minutesBeforeStart));
      for (let index = 0; index <= repeatCount; index++) {
        values.push(canonicalUtc(baseMs + offsetMinutes * 60_000 + index * repeatStepMs));
      }
      continue;
    }
    if (alarm.triggerType === 'absolute' && alarm.at) {
      const at = instantMs(alarm.at, database, alarm.tzid || null);
      if (Number.isFinite(at)) {
        for (let index = 0; index <= repeatCount; index++) {
          values.push(canonicalUtc(at + index * repeatStepMs));
        }
      }
    }
  }
  return uniqueReminderAts(values);
}

/** Read all task reminder rows for the owner-facing VTODO projection. */
export function taskReminderAts(database, taskId, ownerId = null) {
  if (!database || taskId == null || !tableExists(database)) return [];
  const assignedClause = hasAssignedFrom(database) ? ' AND assigned_from IS NULL' : '';
  const rows = ownerId == null
    ? database.prepare(`
        SELECT remind_at FROM reminders
         WHERE entity_type = 'task' AND entity_id = ?
           ${assignedClause}
         ORDER BY remind_at ASC, id ASC
      `).all(taskId)
    : database.prepare(`
        SELECT remind_at FROM reminders
         WHERE entity_type = 'task' AND entity_id = ? AND created_by = ?${assignedClause}
         ORDER BY remind_at ASC, id ASC
      `).all(taskId, ownerId);
  return uniqueReminderAts(rows.map((row) => row.remind_at));
}

/** Attach reminder values without changing the task row schema. */
export function attachTaskReminderAts(database, rows) {
  if (!Array.isArray(rows) || !rows.length) return rows || [];
  const ids = rows.map((row) => Number(row.id)).filter(Number.isInteger);
  if (!ids.length || !tableExists(database)) return rows.map((row) => ({ ...row, reminder_ats: [] }));
  const placeholders = ids.map(() => '?').join(',');
  const assignedColumn = hasAssignedFrom(database) ? ', assigned_from' : '';
  const reminderRows = database.prepare(`
    SELECT entity_id, remind_at, created_by${assignedColumn}
      FROM reminders
     WHERE entity_type = 'task' AND entity_id IN (${placeholders})
     ORDER BY entity_id, remind_at, id
  `).all(...ids);
  const byTask = new Map();
  for (const reminder of reminderRows) {
    const owner = rows.find((row) => Number(row.id) === Number(reminder.entity_id))?.created_by;
    if (owner == null || Number(reminder.created_by) !== Number(owner)) continue;
    if (hasAssignedFrom(database) && reminder.assigned_from !== null) continue;
    if (!byTask.has(Number(reminder.entity_id))) byTask.set(Number(reminder.entity_id), []);
    byTask.get(Number(reminder.entity_id)).push(reminder.remind_at);
  }
  return rows.map((row) => ({
    ...row,
    reminder_ats: uniqueReminderAts(byTask.get(Number(row.id)) || []),
  }));
}

/** Mark or clear a creator-owned reminder change that must reach CalDAV. */
export function setTaskReminderOutboundDirty(database, taskId, dirty) {
  if (!database || taskId == null || !hasTaskReminderOutboundDirty(database)) return false;
  return database.prepare(`
    UPDATE tasks SET reminder_outbound_dirty = ? WHERE id = ?
  `).run(dirty ? 1 : 0, taskId).changes > 0;
}

/**
 * Replace the task owner's reminder set while retaining acknowledgement state
 * for unchanged instants. `assigned_from` rows are never part of a VTODO's
 * owner template and are removed when the provider sends a replacement.
 */
export function replaceOwnerTaskReminders(database, taskId, ownerId, reminderAts) {
  if (!database || taskId == null || ownerId == null || !tableExists(database)) return [];
  const desired = uniqueReminderAts(reminderAts);
  const assignedColumn = hasAssignedFrom(database) ? ', assigned_from' : '';
  const existing = database.prepare(`
    SELECT id, remind_at${assignedColumn}
      FROM reminders
     WHERE entity_type = 'task' AND entity_id = ? AND created_by = ?
  `).all(taskId, ownerId);
  const kept = new Set();
  const remove = database.prepare('DELETE FROM reminders WHERE id = ?');
  for (const row of existing) {
    if ((row.assigned_from == null) && desired.includes(row.remind_at) && !kept.has(row.remind_at)) {
      kept.add(row.remind_at);
    } else {
      remove.run(row.id);
    }
  }
  const insert = database.prepare(`
    INSERT INTO reminders (entity_type, entity_id, remind_at, created_by)
    VALUES ('task', ?, ?, ?)
  `);
  for (const value of desired) {
    if (!kept.has(value)) insert.run(taskId, value, ownerId);
  }
  return desired;
}

function escapeIcalText(value) {
  return String(value ?? '')
    .replace(/\\/g, '\\\\')
    .replace(/;/g, '\\;')
    .replace(/,/g, '\\,')
    .replace(/\r?\n/g, '\\n');
}

function icalUtcValue(remindAt) {
  const ms = instantMs(remindAt, null, 'UTC');
  if (!Number.isFinite(ms)) return null;
  return new Date(ms).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
}

/** Serialize local task reminders as absolute DISPLAY alarms. */
export function icalAlarmLinesForTask(task, { title = task?.title || 'Yuvomi reminder' } = {}) {
  if (!Array.isArray(task?.reminder_ats)) return undefined;
  const lines = [];
  for (const remindAt of uniqueReminderAts(task.reminder_ats)) {
    const value = icalUtcValue(remindAt);
    if (!value) continue;
    lines.push(
      'BEGIN:VALARM',
      'ACTION:DISPLAY',
      `DESCRIPTION:${escapeIcalText(title)}`,
      `TRIGGER;VALUE=DATE-TIME:${value}`,
      'END:VALARM',
    );
  }
  return lines;
}
