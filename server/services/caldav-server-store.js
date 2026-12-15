/**
 * Legacy application-backed adapter retained for pre-isolation task history.
 * Live DAV uses native Radicale storage; management uses standard DAV requests.
 * Do not reconnect this module to the CalDAV server or create new projections.
 *
 * Radicale owns RFC 4791/6578 protocol handling and filtering.  This module
 * owns Yuvomi's database, visibility rules, and the translation between local
 * VEVENT/VTODO rows and complete iCalendar objects.  The snapshot table is
 * intentional: a PUT must not erase properties that Yuvomi does not model.
 */

import { createHash, randomUUID } from 'node:crypto';
import * as db from '../db.js';
import { withTx } from '../db/tx.ts';
import {
  localCalendarIdSql,
  ensureDefaultCalendar,
  restoreInheritedImportColors,
  validateCalendarName,
  validateCalendarColor,
} from './local-calendars.js';
import {
  actorForUser,
  authorize,
  personReader,
  readerBinds,
  readerVisibleWhere,
  taskVisibleWhere,
  userHasCapability,
} from '../authorize/index.ts';
import { householdMemberSql } from './household-members.js';
import { resolveProjectedEventRows } from './calendar-event-reader.js';
import { isLinkedOccurrence, upsertOccurrenceOverride } from './calendar-occurrence-overrides.js';
import {
  attachEventRDates, occurrenceSlotOf, replaceEventRDates,
} from './calendar-events.js';
import { __test as calendarExportTest, resolveFeedZone } from './ics-export.js';
import { icsFieldsForEvent } from './caldav-outbound.js';
import {
  buildTodoICS, dueField, icsFieldsForTask, priorityToVtodo, todoUidFor,
} from './caldav-todo-outbound.js';
import { formatICSDate, parseICS, parseVTODO, unfoldLines } from './ics-parser.js';
import { rdateEntriesOf } from './ics-rdates.js';
import { patchICSEvent, patchICSTodo } from '../utils/ics-patch.js';
import { vtimezoneFor } from '../utils/vtimezone.js';
import { householdTimeZone, utcToWall } from '../utils/timezone.js';
import { parseOwnUid } from '../utils/own-uid.js';
import { loadTags, setTags } from '../utils/task-tags.js';
import { mapVtodoPriority, mapVtodoStatus, splitDue } from './caldav-reminders-sync.js';
import {
  generatedTodoOccurrences, loadTodoOccurrenceCompletions, loadTodoOccurrenceProjections,
  replaceTodoOccurrenceProjections, todoOccurrenceInWindow, todoOccurrenceWindow,
} from './caldav-todo-occurrences.js';
import {
  reminderAtsFromIcalAlarms,
  replaceOwnerEventReminders,
} from './calendar-event-reminders.js';
import {
  attachTaskReminderAts,
  reminderAtsFromVtodoAlarms,
  replaceOwnerTaskReminders,
  setTaskReminderOutboundDirty,
} from './caldav-task-reminders.js';
import { caldavClientProfilePolicy } from './caldav-client-profiles.js';
import { syncTaskCompletion } from './task-completions.js';

const ROOT_PRODID = '-//Yuvomi//CalDAV Server//EN';
const MAX_ICS_BYTES = 2 * 1024 * 1024;
const calendarTimezoneCache = new Map();
const syncViews = new WeakMap();
const MAX_SYNC_VIEWS = 64;
const MAX_SYNC_VIEW_OBJECTS = 50_000;

class CaldavStoreError extends Error {
  constructor(status, message, code = 'caldav_store_error') {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function utcStamp(date = new Date()) {
  return date.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
}

function httpDate(value = new Date()) {
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? new Date().toUTCString() : date.toUTCString();
}

function normalizeIcs(text) {
  const raw = String(text ?? '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  if (Buffer.byteLength(raw, 'utf8') > MAX_ICS_BYTES) {
    throw new CaldavStoreError(413, 'The calendar object is too large.', 'caldav_object_too_large');
  }
  return `${raw.split('\n').join('\r\n').replace(/(?:\r\n)+$/, '')}\r\n`;
}

function etagFor(raw) {
  return `"${createHash('sha256').update(raw, 'utf8').digest('hex')}"`;
}

function calendarTimezoneFor(database) {
  const tzid = householdTimeZone(database);
  const year = new Date().getUTCFullYear();
  const key = `${tzid}|${year}`;
  const cached = calendarTimezoneCache.get(key);
  if (cached) return cached;
  const value = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    `PRODID:${ROOT_PRODID}`,
    ...vtimezoneFor(tzid, year),
    'END:VCALENDAR',
    '',
  ].join('\r\n');
  calendarTimezoneCache.set(key, value);
  return value;
}

function collectionKeyForCalendar(id) {
  return `calendar:${Number(id)}`;
}

function collectionKeyForTaskList(id) {
  return `task-list:${Number(id)}`;
}

function taskListIdForKey(key) {
  const match = /^task-list:(\d+)$/.exec(String(key));
  const id = match ? Number(match[1]) : NaN;
  return Number.isInteger(id) && id > 0 ? id : null;
}

function collectionSegmentForKey(database, key) {
  if (key === 'tasks:local') return 'tasks';
  const taskListId = taskListIdForKey(key);
  if (taskListId) {
    return database.prepare(
      'SELECT href FROM caldav_server_collection_paths WHERE task_list_id = ?'
    ).get(taskListId)?.href || null;
  }
  const match = /^calendar:(\d+)$/.exec(String(key));
  if (!match) return null;
  return database.prepare(
    'SELECT href FROM caldav_server_collection_paths WHERE calendar_id = ?'
  ).get(Number(match[1]))?.href || `cal-${match[1]}`;
}

function calendarIdForKey(key) {
  const match = /^calendar:(\d+)$/.exec(String(key));
  const id = match ? Number(match[1]) : NaN;
  return Number.isInteger(id) && id > 0 ? id : null;
}

function principalPath(principal) {
  return `/${String(principal).replace(/^\/+|\/+$/g, '')}`;
}

function pathSegments(path) {
  return String(path || '').split('/').filter(Boolean);
}

function collectionHref(value) {
  const href = String(value || '').trim();
  if (!href || href === '.' || href === '..' || href.length > 255
    || /[\x00-\x1f\x7f/\\]/.test(href)) {
    throw new CaldavStoreError(400, 'Invalid CalDAV collection name.', 'caldav_invalid_collection_href');
  }
  return href;
}

function validateCaldavCalendarColor(value) {
  const candidate = String(value ?? '').trim();
  // Radicale and several Apple clients use an optional alpha byte
  // (#RRGGBBAA), while Yuvomi's local-calendar model stores #RRGGBB.
  const rgb = /^#[0-9a-fA-F]{8}$/.test(candidate) ? candidate.slice(0, 7) : candidate;
  return validateCalendarColor(rgb);
}

function objectHref(rawHref, uid) {
  const href = String(rawHref || '').split('/').filter(Boolean).pop() || `${uid}.ics`;
  if (href.length > 255 || href === '.' || href === '..' || /[\x00-\x1f\x7f]/.test(href)) {
    throw new CaldavStoreError(400, 'Invalid calendar object name.', 'caldav_invalid_href');
  }
  return href;
}

function collectionPathRow(database, key) {
  const taskListId = taskListIdForKey(key);
  if (taskListId) {
    return database.prepare(`
      SELECT id, created_by, created_via
        FROM caldav_server_collection_paths
       WHERE task_list_id = ?
    `).get(taskListId);
  }
  const calendarId = calendarIdForKey(key);
  if (calendarId) {
    return database.prepare(`
      SELECT id, created_by, created_via
        FROM caldav_server_collection_paths
       WHERE calendar_id = ?
    `).get(calendarId);
  }
  return null;
}

function isAdminUser(database, userId) {
  return database.prepare('SELECT role FROM users WHERE id = ?').get(userId)?.role === 'admin';
}

function isDefaultCollectionKey(database, key) {
  if (key === 'tasks:local') return true;
  const calendarId = calendarIdForKey(key);
  return Boolean(calendarId && database.prepare(
    'SELECT is_default FROM local_calendars WHERE id = ?'
  ).get(calendarId)?.is_default);
}

function nativeModuleAccess(database, userId, component) {
  const actor = actorForUser(database, userId);
  if (!actor || actor.unresolved || ['guest', 'display'].includes(actor.kind)) return null;
  const resource = { module: component === 'VTODO' ? 'tasks' : 'calendar' };
  if (!authorize(actor, 'read', resource).allowed) return null;
  return authorize(actor, 'write', resource).allowed ? 'write' : 'read';
}

/**
 * Collection ACL is deliberately a boundary around the native collection.
 * It never replaces the event/task row reader: a granted member can discover
 * the collection, but still only receives rows allowed by Yuvomi visibility.
 */
function collectionAccess(database, userId, key, createdBy = null) {
  const moduleAccess = nativeModuleAccess(database, userId,
    key === 'tasks:local' || taskListIdForKey(key) ? 'VTODO' : 'VEVENT');
  if (!moduleAccess) return null;
  if (isDefaultCollectionKey(database, key)) return moduleAccess;
  if (isAdminUser(database, userId) || Number(createdBy) === Number(userId)) return moduleAccess;
  const path = collectionPathRow(database, key);
  if (!path) return null;
  if (path.created_via !== 'caldav') return 'read';
  const grant = database.prepare(`
    SELECT access
      FROM caldav_server_collection_access
     WHERE collection_id = ? AND user_id = ?
  `).get(path.id, userId)?.access || null;
  return grant === 'write' ? moduleAccess : grant;
}

function collectionCanRead(database, userId, key, createdBy = null) {
  return collectionAccess(database, userId, key, createdBy) !== null;
}

function collectionCanWrite(database, userId, key, createdBy = null) {
  return collectionAccess(database, userId, key, createdBy) === 'write';
}

function assertCollectionReadable(database, userId, info) {
  if (!info || !collectionCanRead(database, userId, info.key, info.createdBy)) {
    throw new CaldavStoreError(404, 'CalDAV collection not found.', 'caldav_collection_not_found');
  }
}

function assertCollectionWritable(database, userId, info) {
  if (!info || !collectionCanWrite(database, userId, info.key, info.createdBy)) {
    throw new CaldavStoreError(403, 'This collection is read-only for this account.', 'caldav_collection_read_only');
  }
}

function assertCollectionManager(database, userId, info) {
  assertCollectionWritable(database, userId, info);
  const ownerId = info?.createdBy == null ? null : Number(info.createdBy);
  if (!info || (ownerId !== null && ownerId !== Number(userId) && !isAdminUser(database, userId))) {
    throw new CaldavStoreError(403, 'This collection is read-only for this account.', 'caldav_collection_read_only');
  }
}

function normalizeCollectionAccessGrants(grants) {
  if (!Array.isArray(grants) || grants.length > 100) {
    throw new CaldavStoreError(
      400,
      'grants must be an array with at most 100 entries.',
      'caldav_collection_access_invalid',
    );
  }
  const seen = new Set();
  return grants.map((grant) => {
    const userId = Number(grant?.user_id);
    const access = String(grant?.access || '').trim().toLowerCase();
    if (!Number.isSafeInteger(userId) || userId <= 0
      || !['read', 'write'].includes(access) || seen.has(userId)) {
      throw new CaldavStoreError(
        400,
        'Each grant must contain a unique positive user_id and read or write access.',
        'caldav_collection_access_invalid',
      );
    }
    seen.add(userId);
    return { userId, access };
  });
}

function managedCollection(database, userId, key) {
  const info = collectionInfo(database, userId, key);
  if (!info) {
    throw new CaldavStoreError(404, 'CalDAV collection not found.', 'caldav_collection_not_found');
  }
  const path = collectionPathRow(database, key);
  if (isDefaultCollection(info)) {
    throw new CaldavStoreError(
      403,
      'Default CalDAV collections use Yuvomi permissions and cannot have a separate access list.',
      'caldav_collection_protected',
    );
  }
  if (!path || path.created_via !== 'caldav') {
    throw new CaldavStoreError(
      403,
      'Application-created collections use Yuvomi permissions and cannot have a separate access list.',
      'caldav_collection_protected',
    );
  }
  assertCollectionManager(database, userId, info);
  return { info, path };
}

function collectionAccessPayload(database, info, path) {
  const grants = collectionAccessGrants(database, path.id).map((row) => ({
    user_id: Number(row.user_id),
    access: row.access,
    display_name: row.display_name,
    username: row.username,
  }));
  return {
    href: info.href,
    component: info.component,
    display_name: info.displayName,
    created_by: info.createdBy == null ? null : Number(info.createdBy),
    grants,
  };
}

function collectionAccessGrants(database, collectionId) {
  return database.prepare(`
    SELECT ca.user_id, ca.access, u.display_name, u.username
      FROM caldav_server_collection_access ca
      JOIN users u ON u.id = ca.user_id
     WHERE ca.collection_id = ?
     ORDER BY u.display_name COLLATE NOCASE, u.id
  `).all(collectionId);
}

function auditGrantRows(database, collectionId) {
  return collectionAccessGrants(database, collectionId).map((row) => ({
    user_id: Number(row.user_id),
    access: row.access,
  }));
}

function recordCollectionAudit(database, {
  actorUserId,
  collectionId = null,
  collectionHref,
  component,
  action,
  details = {},
}) {
  database.prepare(`
    INSERT INTO caldav_server_audit_log
      (actor_user_id, collection_id, collection_href, component, action, details_json)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(
    actorUserId == null ? null : Number(actorUserId),
    collectionId == null ? null : Number(collectionId),
    collectionHref,
    component,
    action,
    JSON.stringify(details),
  );
}

function recordCollectionMetadataAudit(database, actorUserId, before, after) {
  if (!after || before.display_name === after.displayName
    && before.color === (after.color ?? null)) return;
  const path = collectionPathRow(database, after.key);
  recordCollectionAudit(database, {
    actorUserId,
    collectionId: path?.id ?? null,
    collectionHref: after.href,
    component: after.component,
    action: 'collection_metadata_updated',
    details: {
      before,
      after: {
        display_name: after.displayName,
        color: after.color ?? null,
      },
    },
  });
}

function componentCount(raw, component) {
  return (String(raw).match(new RegExp(`^BEGIN:${component}\\s*$`, 'gim')) || []).length;
}

function unfoldedIcs(raw) {
  return String(raw ?? '').replace(/\r\n/g, '\n').replace(/\r/g, '\n').replace(/\n[ \t]/g, '');
}

function componentBlocks(raw, component) {
  const re = new RegExp(`BEGIN:${component}([\\s\\S]*?)END:${component}`, 'gi');
  return [...unfoldedIcs(raw).matchAll(re)].map((match) => match[1]);
}

function hasIcsProperty(block, name) {
  return new RegExp(`^${name}(?:;[^:\\n]*)?:`, 'im').test(String(block ?? ''));
}

function recurrenceKeyOfEvent(event) {
  if (!event?.recurrenceId) return null;
  const raw = event.recurrenceIdRaw;
  if (!raw?.value) return event.recurrenceId;
  return formatICSDate(raw.value, Boolean(raw.isDate), raw.tzid) || event.recurrenceId;
}

function eventOverrideChanges(event, block) {
  const changes = {};
  const fields = [
    ['SUMMARY', 'title', event.summary],
    ['DESCRIPTION', 'description', event.description],
    ['DTSTART', 'start_datetime', event.dtstart],
    ['DTEND', 'end_datetime', event.dtend],
    ['LOCATION', 'location', event.location],
    ['COLOR', 'color', event.color],
  ];
  for (const [property, field, value] of fields) {
    if (hasIcsProperty(block, property)) changes[field] = value;
  }
  return changes;
}

function removeMissingEventOverrides(database, masterId, keepKeys) {
  const children = database.prepare(
    'SELECT id, recurrence_id FROM calendar_events WHERE recurrence_parent_id = ?'
  ).all(masterId);
  for (const child of children) {
    if (keepKeys.has(String(child.recurrence_id))) continue;
    database.prepare('DELETE FROM calendar_events WHERE id = ?').run(child.id);
  }
}

function calendarObject(source, feedZone, calendarName) {
  const event = source.row;
  const overrides = Array.isArray(source.overrides) ? source.overrides : [];
  const linkedKeys = new Set();
  for (const override of overrides) {
    if (override.recurrence_id) linkedKeys.add(String(override.recurrence_id));
    const slot = occurrenceSlotOf(override);
    if (slot?.key) linkedKeys.add(String(slot.key));
    if (slot?.legacyKey) linkedKeys.add(String(slot.legacyKey));
  }
  const master = {
    ...event,
    exception_dates: (event.exception_dates || [])
      .filter((date) => !linkedKeys.has(String(date))),
  };
  const lines = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    `PRODID:${ROOT_PRODID}`,
    'CALSCALE:GREGORIAN',
    `X-WR-CALNAME:${String(calendarName || 'Yuvomi').replace(/([\\;,])/g, '\\$1')}`,
  ];
  if (feedZone) lines.push(`X-WR-TIMEZONE:${feedZone}`);
  if (event.tzid && !event.all_day) {
    lines.push(...vtimezoneFor(event.tzid, new Date().getUTCFullYear()));
  }
  lines.push(...calendarExportTest.buildVEvent(master, utcStamp(), false, feedZone));
  for (const override of overrides) {
    lines.push(...calendarExportTest.buildVEvent(
      { ...override, recurrence_rule: null },
      utcStamp(),
      false,
      feedZone,
      master,
    ));
  }
  lines.push('END:VCALENDAR');
  return `${lines.join('\r\n')}\r\n`;
}

function collectionFromPath(userId, principal, path) {
  const database = db.get();
  const segments = pathSegments(path);
  if (!segments.length) return { kind: 'root' };
  if (segments[0] !== principal) return null;
  if (segments.length === 1) return { kind: 'principal' };
  if (segments.length !== 2) return null;
  const readable = (key) => collectionCanRead(
    database,
    userId,
    key,
    collectionInfo(database, userId, key)?.createdBy,
  ) ? { kind: 'collection', key } : null;
  if (segments[1] === 'tasks') return readable('tasks:local');
  const mapped = database.prepare(`
    SELECT calendar_id, task_list_id
      FROM caldav_server_collection_paths
     WHERE href = ?
  `).get(segments[1]);
  if (mapped?.calendar_id) {
    return readable(collectionKeyForCalendar(mapped.calendar_id));
  }
  if (mapped?.task_list_id) {
    return readable(collectionKeyForTaskList(mapped.task_list_id));
  }
  const match = /^cal-(\d+)$/.exec(segments[1]);
  if (!match) return null;
  const id = Number(match[1]);
  if (!Number.isInteger(id) || id < 1) return null;
  if (!database.prepare('SELECT 1 FROM local_calendars WHERE id = ?').get(id)) return null;
  return readable(collectionKeyForCalendar(id));
}

function knownCollectionSegment(database, segment) {
  if (segment === 'tasks') return true;
  const mapped = database.prepare(`
    SELECT 1
      FROM caldav_server_collection_paths
     WHERE href = ?
  `).get(segment);
  if (mapped) return true;
  const builtInCalendar = /^cal-(\d+)$/.exec(segment);
  return Boolean(builtInCalendar && database.prepare(
    'SELECT 1 FROM local_calendars WHERE id = ?'
  ).get(Number(builtInCalendar[1])));
}

function objectFromPath(userId, principal, path) {
  const segments = pathSegments(path);
  if (segments.length !== 3 || segments[0] !== principal) return null;
  const collection = collectionFromPath(userId, principal, `/${segments[0]}/${segments[1]}/`);
  if (!collection || collection.kind !== 'collection') return null;
  return { ...collection, href: segments[2] };
}

function sourceVisibleForSnapshot(database, userId, key, snapshot) {
  return sourceRows(database, userId, key).some((source) => (
    source.entityType === snapshot.entity_type
    && Number(source.entityId) === Number(snapshot.entity_id)
    && source.href === snapshot.href
  ));
}

/**
 * Translate Yuvomi's collection boundary to Radicale's rights vocabulary.
 *
 * Radicale asks the rights backend before it calls the storage adapter. The
 * embedded server keeps every principal's collections below that principal,
 * so the adapter reflects collection discovery plus the row-level write
 * boundary for already-known objects. Unknown children of a writable
 * collection stay writable because that is the path used by PUT to create a
 * new object. This function must never grant access to an otherwise hidden
 * collection or object.
 */
export function permissionsForPath(userId, principal, path, { clientProfile = null } = {}) {
  // Normalize the adapter context even though permissions are deliberately
  // profile-independent. A client header must never become an authorization
  // selector when a future wire-format fork is added.
  caldavClientProfilePolicy(clientProfile);
  const database = db.get();
  const segments = pathSegments(path);
  if (!segments.length) return 'R';
  if (segments[0] !== principal) return '';
  if (segments.length === 1) return 'RW';
  if (segments.length > 3) return '';

  const collectionSegment = segments[1];
  const collection = collectionFromPath(
    userId,
    principal,
    `/${principal}/${collectionSegment}/`,
  );
  if (!collection || collection.kind !== 'collection') {
    // A direct child that is not mapped yet is the only shape Radicale may
    // send to MKCALENDAR. Existing but unreadable collections must remain
    // denied rather than being mistaken for a new path.
    if (knownCollectionSegment(database, collectionSegment)) return '';
    return segments.length === 2 ? 'rw' : '';
  }

  const info = collectionInfo(database, userId, collection.key);
  if (!info || !collectionCanRead(database, userId, info.key, info.createdBy)) return '';
  const collectionPermissions = collectionCanWrite(database, userId, info.key, info.createdBy)
    ? 'rw'
    : 'r';
  if (segments.length !== 3 || collectionPermissions !== 'rw') return collectionPermissions;

  const snapshot = database.prepare(`
    SELECT href, entity_type, entity_id
      FROM caldav_server_objects
     WHERE collection_key = ? AND href = ?
  `).get(info.key, segments[2]);
  if (!snapshot) return collectionPermissions;

  // A snapshot can outlive a principal's visibility (for example after a
  // private event is reassigned). Keep the object readable only through the
  // normal storage path, and never advertise write access to that stale path.
  if (!sourceVisibleForSnapshot(database, userId, info.key, snapshot)) return 'r';
  return objectCanWrite(database, userId, snapshot.entity_type, snapshot.entity_id, info)
    ? collectionPermissions
    : 'r';
}

function collectionInfo(database, userId, key) {
  const calendarTimezone = calendarTimezoneFor(database);
  const collectionState = (createdBy) => {
    const access = collectionAccess(database, userId, key, createdBy);
    return {
      access: access || 'none',
      canRead: access !== null,
      readOnly: access !== 'write',
    };
  };
  if (key === 'tasks:local') {
    return {
      key,
      href: 'tasks',
      displayName: 'Yuvomi Tasks',
      description: 'Yuvomi reminders',
      tag: 'VCALENDAR',
      component: 'VTODO',
      calendarTimezone,
      ...collectionState(null),
      isDefault: true,
    };
  }
  const taskListId = taskListIdForKey(key);
  if (taskListId) {
    const row = database.prepare(`
      SELECT tl.*, cp.href
        FROM task_lists tl
        JOIN caldav_server_collection_paths cp ON cp.task_list_id = tl.id
       WHERE tl.id = ? AND tl.provider = 'local'
    `).get(taskListId);
    if (!row) return null;
    const state = collectionState(row.created_by);
    return {
      key,
      href: row.href,
      displayName: row.name,
      description: 'Yuvomi reminders',
      tag: 'VCALENDAR',
      component: 'VTODO',
      calendarTimezone,
      ...state,
      taskListId,
      createdBy: row.created_by,
    };
  }
  const calendarId = calendarIdForKey(key);
  if (!calendarId) return null;
  const row = database.prepare('SELECT * FROM local_calendars WHERE id = ?').get(calendarId);
  if (!row) return null;
  const state = collectionState(row.created_by);
  return {
    key,
    href: collectionSegmentForKey(database, key),
    displayName: row.name,
    color: row.color,
    description: 'Yuvomi calendar',
    tag: 'VCALENDAR',
    component: 'VEVENT',
    calendarTimezone,
    ...state,
    isDefault: Boolean(row.is_default),
    calendarId,
    createdBy: row.created_by,
  };
}

function allCollections(database, userId) {
  ensureDefaultCalendar(database);
  const calendars = database.prepare(
    'SELECT id FROM local_calendars ORDER BY sort_order, id'
  ).all();
  const taskLists = database.prepare(`
    SELECT tl.id
      FROM task_lists tl
      JOIN caldav_server_collection_paths cp ON cp.task_list_id = tl.id
     WHERE tl.provider = 'local'
     ORDER BY tl.name COLLATE NOCASE, tl.id
  `).all();
  return [
    ...calendars.map(({ id }) => collectionInfo(database, userId, collectionKeyForCalendar(id))),
    collectionInfo(database, userId, 'tasks:local'),
    ...taskLists.map(({ id }) => collectionInfo(database, userId, collectionKeyForTaskList(id))),
  ].filter((info) => info && info.canRead !== false);
}

function visibleEventRows(database, userId, calendarId) {
  const reader = personReader(userId);
  const visible = readerVisibleWhere(reader, 'events', 'e', '?');
  const rows = database.prepare(`
    SELECT e.*, lc.name AS local_calendar_name
      FROM calendar_events e
      LEFT JOIN local_calendars lc ON lc.id = ${localCalendarIdSql('e')}
     WHERE e.external_source = 'local'
       AND ${localCalendarIdSql('e')} = ?
       AND ${visible}
     ORDER BY e.start_datetime, e.id
  `).all(calendarId, ...readerBinds(reader, 'events'));
  if (!rows.length) return rows;
  const placeholders = rows.map(() => '?').join(',');
  const exceptions = database.prepare(`
    SELECT event_id, exception_date
      FROM calendar_event_exceptions
     WHERE event_id IN (${placeholders})
     ORDER BY event_id, exception_date
  `).all(...rows.map((row) => row.id));
  const byId = new Map();
  for (const row of exceptions) {
    if (!byId.has(row.event_id)) byId.set(row.event_id, []);
    byId.get(row.event_id).push(row.exception_date);
  }
  return attachEventRDates(database, rows.map((row) => ({
    ...row,
    exception_dates: byId.get(row.id) || [],
  })));
}

function taskForCaldavUid(database, uid) {
  const value = String(uid || '').trim();
  if (!value) return null;
  const direct = database.prepare(`
    SELECT * FROM tasks
     WHERE external_uid = ?
       AND archived_at IS NULL
       AND external_source IN ('local', 'caldav-server')
     LIMIT 1
  `).get(value);
  if (direct) return direct;

  // A local task without a remote UID is exported with Yuvomi's deterministic
  // UID.  Resolve that form as well, but never use a UID from another
  // installation to guess a local row.
  const parsed = parseOwnUid(value);
  if (parsed?.kind !== 'task') return null;
  const candidate = database.prepare(`
    SELECT * FROM tasks
     WHERE id = ?
       AND archived_at IS NULL
       AND external_uid IS NULL
       AND external_source IN ('local', 'caldav-server')
     LIMIT 1
  `).get(parsed.id);
  if (!candidate) return null;
  if (parsed.installation !== null && todoUidFor('tasks', candidate.id) !== value) return null;
  return candidate;
}

function taskParentUid(database, row, collectionKey = 'tasks:local') {
  if (row.parent_task_id) {
    const parent = database.prepare(
      'SELECT id, external_uid FROM tasks WHERE id = ?'
    ).get(row.parent_task_id);
    if (parent) return parent.external_uid || todoUidFor('tasks', parent.id);
  }

  // Keep an unresolved RELATED-TO round-trippable.  Once the referenced task
  // appears locally, the normal parent_task_id projection takes precedence.
  const snapshot = database.prepare(`
    SELECT raw_ics FROM caldav_server_objects
     WHERE collection_key LIKE 'task%'
       AND entity_type = 'task' AND entity_id = ?
     ORDER BY CASE WHEN collection_key = ? THEN 0 ELSE 1 END, id DESC
     LIMIT 1
  `).get(row.id, collectionKey);
  const parentUid = snapshot ? masterTodoFromSnapshot(snapshot.raw_ics)?.parentUid : null;
  return parentUid && !taskForCaldavUid(database, parentUid) ? parentUid : null;
}

function masterTodoFromSnapshot(raw) {
  return parseVTODO(raw).find((todo) => !todo.override) || null;
}

function visibleTaskRows(database, userId, taskListId = null, collectionKey = 'tasks:local') {
  const reader = personReader(userId);
  const visible = taskVisibleWhere(reader, 't', '?');
  const rows = database.prepare(`
    SELECT t.*
      FROM tasks t
     WHERE t.archived_at IS NULL
       AND (t.external_source = 'local' OR t.external_source = 'caldav-server')
       AND ((? IS NULL AND t.task_list_id IS NULL) OR t.task_list_id = ?)
       AND ${visible}
     ORDER BY t.due_date IS NULL, t.due_date, t.id
  `).all(taskListId, taskListId, ...readerBinds(reader, 'tasks'));
  return attachTaskReminderAts(database, rows.map((row) => ({
    ...row,
    tags: loadTags(database, row.id),
  })));
}

function sourceRows(database, userId, key) {
  const calendarId = calendarIdForKey(key);
  if (calendarId) {
    const visibleRows = visibleEventRows(database, userId, calendarId);
    const projectedRows = resolveProjectedEventRows(database, visibleRows, { lightweight: true });
    const childrenByParent = new Map();
    for (const row of projectedRows) {
      if (!isLinkedOccurrence(row)) continue;
      const parentId = Number(row.recurrence_parent_id);
      if (!childrenByParent.has(parentId)) childrenByParent.set(parentId, []);
      childrenByParent.get(parentId).push(row);
    }
    return projectedRows
      .filter((row) => !isLinkedOccurrence(row))
      .map((row) => {
        const existing = database.prepare(`
          SELECT href, uid FROM caldav_server_objects
           WHERE collection_key = ? AND entity_type = 'event' AND entity_id = ?
           LIMIT 1
        `).get(key, row.id);
        return {
          entityType: 'event',
          entityId: Number(row.id),
          href: existing?.href || `event-${row.id}.ics`,
          uid: existing?.uid || `event-${row.id}@yuvomi`,
          row,
          overrides: childrenByParent.get(Number(row.id)) || [],
        };
      });
  }
  if (key === 'tasks:local') {
    return visibleTaskRows(database, userId, null, key).map((row) => {
      const existing = database.prepare(`
        SELECT href, uid FROM caldav_server_objects
         WHERE collection_key = ? AND entity_type = 'task' AND entity_id = ?
         LIMIT 1
      `).get(key, row.id);
      return {
        entityType: 'task',
        entityId: Number(row.id),
        href: existing?.href || `task-${row.id}.ics`,
        uid: existing?.uid || todoUidFor('tasks', row.id),
        parentUid: taskParentUid(database, row, key),
        row,
      };
    });
  }
  const taskListId = taskListIdForKey(key);
  if (taskListId) {
    return visibleTaskRows(database, userId, taskListId, key).map((row) => {
      const existing = database.prepare(`
        SELECT href, uid FROM caldav_server_objects
         WHERE collection_key = ? AND entity_type = 'task' AND entity_id = ?
         LIMIT 1
      `).get(key, row.id);
      return {
        entityType: 'task',
        entityId: Number(row.id),
        href: existing?.href || `task-${row.id}.ics`,
        uid: existing?.uid || todoUidFor('tasks', row.id),
        parentUid: taskParentUid(database, row, key),
        row,
      };
    });
  }
  throw new CaldavStoreError(404, 'Calendar collection not found.', 'caldav_collection_not_found');
}

function canonicalForSource(database, source, info) {
  const feedZone = resolveFeedZone(householdTimeZone(database));
  if (source.entityType === 'event') {
    return calendarObject(source, feedZone, info.displayName);
  }
  return buildTodoICS('tasks', source.row, source.uid, { parentUid: source.parentUid });
}

function recurrenceKeyFromIcsComponent(block) {
  const match = /^RECURRENCE-ID((?:;[^:\n]*)*):(.*)$/im.exec(block);
  if (!match) return null;
  const params = match[1] || '';
  const raw = match[2].trim();
  const isDate = /;VALUE=DATE(?:;|$)/i.test(params) || /^\d{8}$/.test(raw);
  const tzid = /;TZID=([^;:]+)/i.exec(params)?.[1]?.trim() || null;
  return formatICSDate(raw, isDate, tzid);
}

function uidFromIcsComponent(block) {
  return /^UID(?:;[^:\n]*)?:(.*)$/im.exec(block)?.[1]?.trim() || null;
}

function removeMissingEventOverrideBlocks(raw, uid, keepKeys) {
  const normalized = normalizeIcs(raw);
  return normalized.replace(/BEGIN:VEVENT[\\s\\S]*?END:VEVENT\\r?\\n?/gi, (block) => {
    if (uidFromIcsComponent(block) !== uid) return block;
    const recurrenceId = recurrenceKeyFromIcsComponent(block);
    if (!recurrenceId || keepKeys.has(String(recurrenceId))) return block;
    return '';
  });
}

function appendEventComponent(raw, lines) {
  const normalized = normalizeIcs(raw);
  const marker = '\\r\\nEND:VCALENDAR\\r\\n';
  const at = normalized.toUpperCase().lastIndexOf(marker);
  if (at < 0) throw new CaldavStoreError(400, 'Calendar object has no END:VCALENDAR.', 'caldav_invalid_calendar');
  const component = lines.join('\\r\\n');
  return `${normalized.slice(0, at)}\\r\\n${component}${marker}${normalized.slice(at + marker.length)}`;
}

function fullTodoComponents(raw) {
  return [...normalizeIcs(raw).matchAll(/BEGIN:VTODO[\s\S]*?END:VTODO\r?\n?/gi)]
    .map((match) => match[0]);
}

function appendTodoComponent(raw, component) {
  const normalized = normalizeIcs(raw);
  const marker = '\r\nEND:VCALENDAR\r\n';
  const at = normalized.toUpperCase().lastIndexOf(marker);
  if (at < 0) throw new CaldavStoreError(400, 'Calendar object has no END:VCALENDAR.', 'caldav_invalid_calendar');
  const clean = String(component).replace(/\r?\n$/, '');
  return `${normalized.slice(0, at)}\r\n${clean}${marker}${normalized.slice(at + marker.length)}`;
}

const TODO_EXCEPTION_INHERITED_FIELDS = new Set([
  'RRULE', 'RDATE', 'EXDATE', 'RECURRENCE-ID',
  'STATUS', 'COMPLETED', 'PERCENT-COMPLETE', 'X-YUVOMI-RRULE',
]);

function propertyNameOfIcsLine(line) {
  const cut = line.search(/[;:]/);
  return (cut < 0 ? line : line.slice(0, cut)).trim().toUpperCase();
}

function compactIcsDateTime(value) {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?(Z)?$/.exec(String(value || ''));
  if (!match) return null;
  return `${match[1]}${match[2]}${match[3]}T${match[4]}${match[5]}${match[6] || '00'}${match[7] || ''}`;
}

/**
 * Format a normalized recurrence identity with the value type of the master.
 * A generated occurrence is normalized to an instant by the read projection;
 * when the master uses TZID, convert it back to the master's wall clock before
 * writing RECURRENCE-ID so strict clients see the same recurrence space.
 */
function todoRecurrenceIdLine(masterLines, recurrenceId) {
  // RFC 5545 identifies a recurring VTODO instance by DTSTART. Older and
  // simpler task clients often omit DTSTART, in which case DUE is the only
  // available recurrence anchor and remains the compatibility fallback.
  const anchorLine = masterLines.find((line) => propertyNameOfIcsLine(line) === 'DTSTART')
    || masterLines.find((line) => propertyNameOfIcsLine(line) === 'DUE')
    || '';
  const head = anchorLine.slice(0, anchorLine.indexOf(':'));
  const dateOnly = /;VALUE=DATE(?:;|$)/i.test(head) || /^\d{4}-\d{2}-\d{2}$/.test(String(recurrenceId));
  if (dateOnly) {
    return `RECURRENCE-ID;VALUE=DATE:${String(recurrenceId).slice(0, 10).replace(/-/g, '')}`;
  }
  const tzid = /;TZID=([^;:]+)/i.exec(head)?.[1]?.trim() || null;
  if (tzid && String(recurrenceId).endsWith('Z')) {
    const wall = utcToWall(recurrenceId, tzid);
    if (wall) return `RECURRENCE-ID;TZID=${tzid}:${compactIcsDateTime(`${wall.date}T${wall.time}`)}`;
  }
  const compact = compactIcsDateTime(recurrenceId);
  return compact ? `RECURRENCE-ID:${compact}` : null;
}

/**
 * Copy the master as a new VTODO exception before applying the requested
 * fields. Only recurrence-owned master properties are removed; unknown fields,
 * relations and VALARM blocks remain available to the client round-trip.
 */
function todoExceptionComponent(raw, uid, recurrenceId) {
  const master = fullTodoComponents(raw)
    .find((block) => uidFromIcsComponent(block) === uid && !recurrenceKeyFromIcsComponent(block));
  if (!master) return null;
  const lines = unfoldLines(master).split('\n').map((line) => line.replace(/\r$/, ''));
  const recurrenceLine = todoRecurrenceIdLine(lines, recurrenceId);
  if (!recurrenceLine) return null;
  const anchorIsStart = lines.some((line) => propertyNameOfIcsLine(line) === 'DTSTART');
  const startLine = anchorIsStart
    ? recurrenceLine.replace(/^RECURRENCE-ID(?=[:;])/, 'DTSTART')
    : null;

  const output = [];
  let nestedDepth = 0;
  let inserted = false;
  for (const line of lines) {
    const upper = line.trim().toUpperCase();
    const topLevel = nestedDepth === 0;
    if (topLevel && TODO_EXCEPTION_INHERITED_FIELDS.has(propertyNameOfIcsLine(line))) continue;
    // A generated exception has its own DTSTART. Keeping the master's start
    // would make strict clients attach the exception to the wrong instance
    // even though RECURRENCE-ID is correct.
    if (topLevel && anchorIsStart && propertyNameOfIcsLine(line) === 'DTSTART') continue;
    output.push(line);
    if (topLevel && propertyNameOfIcsLine(line) === 'UID' && !inserted) {
      output.push(recurrenceLine);
      if (startLine) output.push(startLine);
      inserted = true;
    }
    if (upper.startsWith('BEGIN:') && upper !== 'BEGIN:VTODO') nestedDepth += 1;
    else if (upper.startsWith('END:') && upper !== 'END:VTODO') nestedDepth = Math.max(0, nestedDepth - 1);
  }
  return `${output.join('\r\n')}\r\n`;
}

/**
 * Merge a partial VTODO PUT that contains only recurrence exceptions into the
 * last complete object. RFC clients normally send the whole resource, but
 * several reminder clients update an exception component on its own. The
 * merge is deliberately limited to same-UID RECURRENCE-ID components; it is
 * never used for a master PUT, where the incoming resource remains authoritative.
 */
function mergeTodoOverrides(existingRaw, incomingRaw) {
  let merged = normalizeIcs(existingRaw);
  for (const incoming of fullTodoComponents(incomingRaw)) {
    const uid = uidFromIcsComponent(incoming);
    const recurrenceId = recurrenceKeyFromIcsComponent(incoming);
    if (!uid || !recurrenceId) {
      throw new CaldavStoreError(
        400,
        'A partial VTODO PUT must contain UID and RECURRENCE-ID.',
        'caldav_invalid_recurrence_id',
      );
    }
    let replaced = false;
    merged = merged.replace(/BEGIN:VTODO[\s\S]*?END:VTODO\r?\n?/gi, (current) => {
      if (uidFromIcsComponent(current) !== uid
        || recurrenceKeyFromIcsComponent(current) !== recurrenceId) return current;
      replaced = true;
      return incoming.endsWith('\r\n') ? incoming : `${incoming}\r\n`;
    });
    if (!replaced) merged = appendTodoComponent(merged, incoming);
  }
  return merged;
}

function eventOverrideSnapshot(database, source, info, raw) {
  const feedZone = resolveFeedZone(householdTimeZone(database));
  const master = source.row;
  const overrides = Array.isArray(source.overrides) ? source.overrides : [];
  const keepKeys = new Set(overrides.map((row) => String(row.recurrence_id)).filter(Boolean));
  let patched = removeMissingEventOverrideBlocks(raw, source.uid, keepKeys);
  const masterFields = icsFieldsForEvent(master, householdTimeZone(database));
  patched = patchICSEvent(patched, source.uid, masterFields.fields, {
    tzid: masterFields.tzid,
    touch: false,
  }) || patched;
  for (const override of overrides) {
    const recurrenceId = String(override.recurrence_id || '');
    if (!recurrenceId) continue;
    const fields = icsFieldsForEvent(
      { ...override, recurrence_rule: null },
      householdTimeZone(database),
    );
    const next = patchICSEvent(patched, source.uid, fields.fields, {
      tzid: masterFields.tzid,
      recurrenceId,
      touch: false,
    });
    if (next) {
      patched = next;
      continue;
    }
    const lines = calendarExportTest.buildVEvent(
      { ...override, recurrence_rule: null },
      utcStamp(),
      false,
      feedZone,
      master,
    ).map((line) => (line.startsWith('UID:') ? `UID:${source.uid}` : line));
    patched = appendEventComponent(patched, lines);
  }
  return patched;
}

function patchSnapshot(database, source, info, existing, { clientProfile = null } = {}) {
  const policy = caldavClientProfilePolicy(clientProfile);
  const canonical = canonicalForSource(database, source, info);
  if (!existing || existing.entity_type !== source.entityType || Number(existing.entity_id) !== source.entityId) {
    return canonical;
  }
  if (source.entityType === 'event') {
    return eventOverrideSnapshot(
      database,
      source,
      info,
      policy.preserveClientWireFields ? existing.raw_ics : null,
    ) || canonical;
  }
  const fields = icsFieldsForTask(
    source.row,
    source.row.status === 'done',
    householdTimeZone(database),
    policy.preserveClientWireFields ? existing.raw_ics : null,
  );
  return patchICSTodo(policy.preserveClientWireFields ? existing.raw_ics : null, existing.uid, {
    ...fields,
    'RELATED-TO': source.parentUid || null,
  }, { touch: false }) || canonical;
}

function journal(database, collectionKey, href, action, etag = null) {
  database.prepare(`
    INSERT INTO caldav_server_journal (collection_key, href, action, etag)
    VALUES (?, ?, ?, ?)
  `).run(collectionKey, href, action, etag);
}

function upsertSnapshot(database, collectionKey, source, info, { clientProfile = null } = {}) {
  const existing = database.prepare(`
    SELECT * FROM caldav_server_objects
     WHERE collection_key = ? AND href = ?
  `).get(collectionKey, source.href);
  const raw = normalizeIcs(patchSnapshot(database, source, info, existing, { clientProfile }));
  const etag = etagFor(raw);
  const changed = !existing
    || existing.raw_ics !== raw
    || existing.uid !== source.uid
    || Number(existing.entity_id) !== source.entityId
    || existing.entity_type !== source.entityType;
  const lastModified = changed ? httpDate() : existing.last_modified;
  if (!existing) {
    database.prepare(`
      INSERT INTO caldav_server_objects
        (collection_key, href, entity_type, entity_id, uid, raw_ics, etag, last_modified)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(collectionKey, source.href, source.entityType, source.entityId, source.uid, raw, etag, lastModified);
  } else if (changed) {
    database.prepare(`
      UPDATE caldav_server_objects
         SET entity_type = ?, entity_id = ?, uid = ?, raw_ics = ?, etag = ?, last_modified = ?
       WHERE collection_key = ? AND href = ?
    `).run(source.entityType, source.entityId, source.uid, raw, etag, lastModified, collectionKey, source.href);
  }
  if (changed) journal(database, collectionKey, source.href, 'upsert', etag);
  return {
    href: source.href,
    uid: source.uid,
    raw_ics: raw,
    etag,
    last_modified: lastModified,
    entity_type: source.entityType,
    entity_id: source.entityId,
  };
}

function currentEventCollectionKey(database, eventId) {
  const row = database.prepare(`
    SELECT ${localCalendarIdSql('e')} AS local_calendar_id
      FROM calendar_events e
     WHERE e.id = ?
  `).get(eventId);
  return row?.local_calendar_id == null
    ? null
    : collectionKeyForCalendar(row.local_calendar_id);
}

function currentTaskCollectionKey(database, task) {
  if (!task || task.archived_at
      || !['local', 'caldav-server'].includes(task.external_source)) return null;
  if (task.task_list_id == null) return 'tasks:local';
  const list = database.prepare(
    "SELECT id FROM task_lists WHERE id = ? AND provider = 'local'",
  ).get(task.task_list_id);
  return list ? collectionKeyForTaskList(task.task_list_id) : null;
}

function snapshotCollection(database, userId, key, { clientProfile = null } = {}) {
  const info = collectionInfo(database, userId, key);
  assertCollectionReadable(database, userId, info);
  if (key === 'tasks:local') reconcileTaskRelations(database);
  const sources = sourceRows(database, userId, key);
  const activeHrefs = new Set(sources.map((source) => source.href));
  const objects = withTx(database, () => {
    const result = sources.map((source) => upsertSnapshot(
      database,
      key,
      source,
      info,
      { clientProfile },
    ));
    const stale = database.prepare(
      'SELECT href, entity_type, entity_id FROM caldav_server_objects WHERE collection_key = ?'
    ).all(key).filter((row) => !activeHrefs.has(row.href));
    for (const row of stale) {
      // Snapshots are shared by all principals, while sourceRows() applies the
      // caller's row visibility.  A private task/event can therefore be
      // absent from this principal's active set while still belonging to this
      // collection.  Keep its identity (especially the client-chosen href) in
      // that case; a later principal that can see it will reactivate the same
      // snapshot.  A changed native collection key is a real source deletion.
      const currentKey = row.entity_type === 'event'
        ? currentEventCollectionKey(database, row.entity_id)
        : currentTaskCollectionKey(
          database,
          database.prepare('SELECT * FROM tasks WHERE id = ?').get(row.entity_id),
        );
      if (currentKey === key) continue;
      database.prepare(
        'DELETE FROM caldav_server_objects WHERE collection_key = ? AND href = ?'
      ).run(key, row.href);
      journal(database, key, row.href, 'delete', null);
    }
    return result;
  });
  return { info, objects };
}

function isDefaultCollection(info) {
  return info?.isDefault === true || info?.key === 'tasks:local';
}

function objectCanWrite(database, userId, entityType, entityId, info = null, row = null) {
  const columns = entityType === 'event'
    ? 'created_by, assigned_to'
    : 'created_by, locked, parent_task_id';
  const current = row || database.prepare(
    `SELECT ${columns}
       FROM ${entityType === 'event' ? 'calendar_events' : 'tasks'}
      WHERE id = ?`
  ).get(entityId);
  if (!current) return false;
  if (isAdminUser(database, userId)) return true;
  const own = Number(current.created_by) === Number(userId);

  // The default collections use Yuvomi's row permissions. A client-created
  // collection may additionally grant write access to a member, but a grant
  // never bypasses the row visibility check performed by sourceRows().
  if (!isDefaultCollection(info) && !own
      && !collectionCanWrite(database, userId, info?.key, info?.createdBy)) {
    return false;
  }
  if (!isDefaultCollection(info)) return true;

  if (entityType === 'event' && own) return true;

  if (entityType === 'task') {
    // Match tasks.js: a locked task (including a child of a locked task) is
    // definition-writable only by the lock owner or an administrator.  An
    // unlocked visible task remains household-editable.
    let lock = current.locked ? current : null;
    if (!lock && current.parent_task_id) {
      lock = database.prepare('SELECT locked, created_by FROM tasks WHERE id = ?')
        .get(current.parent_task_id);
    }
    if (lock?.locked) {
      return Number(lock.created_by) === Number(userId);
    }
    return true;
  }

  const assigned = Number(current.assigned_to) === Number(userId)
    || !!database.prepare(
      'SELECT 1 FROM event_assignments WHERE event_id = ? AND user_id = ?',
    ).get(entityId, userId);
  return assigned || userHasCapability(database, userId, 'calendar_edit_others');
}

function assertWritableOwner(database, userId, entityType, entityId, info = null) {
  const columns = entityType === 'event'
    ? 'created_by, assigned_to'
    : 'created_by, locked, parent_task_id';
  const row = database.prepare(
    `SELECT ${columns}
       FROM ${entityType === 'event' ? 'calendar_events' : 'tasks'}
      WHERE id = ?`
  ).get(entityId);
  if (!row) throw new CaldavStoreError(404, 'Calendar object not found.', 'caldav_object_not_found');
  if (!objectCanWrite(database, userId, entityType, entityId, info, row)) {
    throw new CaldavStoreError(403, 'This calendar object is read-only for this account.', 'caldav_object_read_only');
  }
}

function parseEventSetForWrite(raw, info) {
  if (info.component !== 'VEVENT' || componentCount(raw, 'VEVENT') < 1 || componentCount(raw, 'VTODO') !== 0) {
    throw new CaldavStoreError(400, 'Expected one or more VEVENT components.', 'caldav_invalid_vevent');
  }
  const blocks = componentBlocks(raw, 'VEVENT');
  const events = parseICS(raw);
  if (events.length !== blocks.length) {
    throw new CaldavStoreError(400, 'Every VEVENT must have a UID and valid DTSTART.', 'caldav_invalid_vevent');
  }
  const parsed = events.map((event, index) => ({ ...event, block: blocks[index] }));
  const masters = parsed.filter((event) => !event.recurrenceId);
  if (masters.length !== 1 || !masters[0].uid || !masters[0].dtstart) {
    throw new CaldavStoreError(
      400,
      'A calendar object must contain exactly one VEVENT master with UID and DTSTART.',
      'caldav_invalid_vevent',
    );
  }
  const master = masters[0];
  const overrides = parsed.filter((event) => event.recurrenceId);
  if (parsed.some((event) => event.uid !== master.uid)) {
    throw new CaldavStoreError(
      400,
      'All VEVENT components in one object must use the same UID.',
      'caldav_uid_mismatch',
    );
  }
  const masterRdates = rdateEntriesOf(master);
  if (master.hasRDate && (masterRdates.length === 0
      || masterRdates.some((entry) => entry.invalid || !entry.start_datetime))) {
    throw new CaldavStoreError(
      400,
      'RDATE contains an invalid or unsupported PERIOD value.',
      'caldav_unsupported_rdate',
    );
  }
  if (masterRdates.some((entry) => Boolean(entry.isDate) !== Boolean(master.allDay))) {
    throw new CaldavStoreError(
      400,
      'RDATE must use the same DATE or DATE-TIME value type as DTSTART.',
      'caldav_invalid_rdate',
    );
  }
  if (masterRdates.some((entry) => entry.isPeriod && !entry.end_datetime)) {
    throw new CaldavStoreError(
      400,
      'RDATE PERIOD must provide an absolute end value.',
      'caldav_unsupported_rdate',
    );
  }
  if (overrides.some((event) => rdateEntriesOf(event).length > 0)) {
    throw new CaldavStoreError(
      400,
      'RDATE is only valid on the VEVENT master.',
      'caldav_invalid_rdate',
    );
  }
  const rdateKeys = new Set();
  for (const entry of masterRdates) {
    const key = String(entry.start_datetime);
    if (rdateKeys.has(key)) {
      throw new CaldavStoreError(400, 'RDATE values must be unique.', 'caldav_invalid_rdate');
    }
    rdateKeys.add(key);
  }
  if (overrides.length && !master.rrule && masterRdates.length === 0) {
    throw new CaldavStoreError(
      400,
      'RECURRENCE-ID requires a recurring VEVENT master or RDATE set.',
      'caldav_invalid_recurrence_id',
    );
  }
  const keys = new Set();
  for (const override of overrides) {
    const key = recurrenceKeyOfEvent(override);
    if (!key || !override.dtstart || keys.has(String(key))) {
      throw new CaldavStoreError(
        400,
        'Every VEVENT override must have a unique RECURRENCE-ID and DTSTART.',
        'caldav_invalid_recurrence_id',
      );
    }
    override.recurrenceKey = String(key);
    keys.add(String(key));
  }
  return { master, overrides };
}

function parseTodoForWrite(raw, info, existingRaw = null) {
  if (info.component !== 'VTODO' || componentCount(raw, 'VTODO') < 1 || componentCount(raw, 'VEVENT') !== 0) {
    throw new CaldavStoreError(400, 'Expected one or more VTODO components.', 'caldav_invalid_vtodo');
  }
  const blocks = componentBlocks(raw, 'VTODO');
  const todos = parseVTODO(raw);
  if (todos.length !== blocks.length || todos.some((todo) => !todo.uid)) {
    throw new CaldavStoreError(400, 'Every VTODO must have a UID and valid properties.', 'caldav_invalid_vtodo');
  }
  const masters = todos.filter((todo) => !todo.override);
  if (masters.length === 0 && todos.length > 0 && todos.every((todo) => todo.override)) {
    if (!existingRaw) {
      throw new CaldavStoreError(
        400,
        'A VTODO recurrence exception requires an existing master object.',
        'caldav_invalid_recurrence_id',
      );
    }
    const existing = parseTodoForWrite(existingRaw, info);
    if (todos.some((todo) => todo.uid !== existing.uid)) {
      throw new CaldavStoreError(
        400,
        'A partial VTODO PUT must use the existing master UID.',
        'caldav_uid_mismatch',
      );
    }
    return parseTodoForWrite(mergeTodoOverrides(existingRaw, raw), info);
  }
  if (masters.length !== 1) {
    throw new CaldavStoreError(
      400,
      'A calendar object must contain exactly one VTODO master.',
      'caldav_invalid_vtodo',
    );
  }
  const masterIndex = todos.findIndex((todo) => !todo.override);
  const master = masters[0];
  const masterBlock = blocks[masterIndex];
  if (todos.some((todo) => todo.uid !== master.uid)) {
    throw new CaldavStoreError(
      400,
      'All VTODO components in one object must use the same UID.',
      'caldav_uid_mismatch',
    );
  }

  const overrides = todos.filter((todo) => todo.override);
  const hasRrule = Boolean(master.rrule || master.yuvomiRrule);
  const hasRdate = hasIcsProperty(masterBlock, 'RDATE');
  const hasExdate = hasIcsProperty(masterBlock, 'EXDATE');
  if ((hasExdate && !hasRrule && !hasRdate) || (overrides.length && !hasRrule && !hasRdate)) {
    throw new CaldavStoreError(
      400,
      'VTODO recurrence exceptions require an RRULE or RDATE set on the master.',
      'caldav_invalid_recurrence_id',
    );
  }
  if (blocks.some((block, index) => index !== masterIndex
    && (hasIcsProperty(block, 'RDATE') || hasIcsProperty(block, 'EXDATE')))) {
    throw new CaldavStoreError(
      400,
      'VTODO RDATE and EXDATE are only valid on the master.',
      'caldav_invalid_vtodo_recurrence',
    );
  }
  const recurrenceIds = new Set();
  for (const [index, todo] of todos.entries()) {
    if (!todo.override) continue;
    const recurrenceId = recurrenceKeyFromIcsComponent(blocks[index]);
    if (!recurrenceId || recurrenceIds.has(String(recurrenceId))) {
      throw new CaldavStoreError(
        400,
        'Every VTODO override must have a unique RECURRENCE-ID.',
        'caldav_invalid_recurrence_id',
      );
    }
    recurrenceIds.add(String(recurrenceId));
  }
  // The local task model has one row per logical task and does not yet expose
  // per-occurrence VTODO edits. Keep the complete client object in the raw
  // snapshot instead of flattening exceptions into a fake task recurrence.
  return { ...master, raw: normalizeIcs(raw) };
}

function ensureIfMatch(existing, ifMatch, ifNoneMatch) {
  if (ifMatch && (!existing || (ifMatch !== '*' && !ifMatch.split(',').map((v) => v.trim()).includes(existing.etag)))) {
    throw new CaldavStoreError(412, 'The calendar object changed on the server.', 'caldav_etag_mismatch');
  }
  if (ifNoneMatch === '*' && existing) {
    throw new CaldavStoreError(412, 'The calendar object already exists.', 'caldav_object_exists');
  }
}

function updateEvent(database, userId, eventId, event, calendarId, info = null) {
  const current = database.prepare('SELECT * FROM calendar_events WHERE id = ?').get(eventId);
  assertWritableOwner(database, userId, 'event', eventId, info);
  const result = database.prepare(`
    UPDATE calendar_events
       SET title = ?, description = ?, start_datetime = ?, end_datetime = ?,
           all_day = ?, location = ?, recurrence_rule = ?, tzid = ?,
           color = COALESCE(?, color), local_calendar_id = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now')
     WHERE id = ?
  `).run(
    event.summary || '(untitled)', event.description, event.dtstart, event.dtend,
    event.allDay ? 1 : 0, event.location, event.rrule, event.tzid,
    event.color, calendarId, eventId,
  );
  if (!result.changes) throw new CaldavStoreError(404, 'Calendar object not found.', 'caldav_object_not_found');
  database.prepare('DELETE FROM calendar_event_exceptions WHERE event_id = ?').run(eventId);
  const insertException = database.prepare(
    'INSERT INTO calendar_event_exceptions (event_id, exception_date) VALUES (?, ?)'
  );
  for (const date of event.exdates || []) insertException.run(eventId, date);
  replaceEventRDates(database, eventId, rdateEntriesOf(event));
  const updated = database.prepare('SELECT * FROM calendar_events WHERE id = ?').get(eventId);
  const alarmAts = reminderAtsFromIcalAlarms(updated, event.alarms, database, { fallbackZone: event.tzid });
  replaceOwnerEventReminders(database, eventId, userId, alarmAts, { suppressed: alarmAts.length === 0 });
  return updated;
}

function insertEvent(database, userId, event, calendarId) {
  const result = database.prepare(`
    INSERT INTO calendar_events
      (title, description, start_datetime, end_datetime, all_day, location,
       color, created_by, external_source, recurrence_rule, local_calendar_id,
       tzid, series_authored)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'local', ?, ?, ?, 1)
  `).run(
    event.summary || '(untitled)', event.description, event.dtstart, event.dtend,
    event.allDay ? 1 : 0, event.location, event.color || '#007AFF', userId,
    event.rrule, calendarId, event.tzid,
  );
  const eventId = Number(result.lastInsertRowid);
  const insertException = database.prepare(
    'INSERT INTO calendar_event_exceptions (event_id, exception_date) VALUES (?, ?)'
  );
  for (const date of event.exdates || []) insertException.run(eventId, date);
  replaceEventRDates(database, eventId, rdateEntriesOf(event));
  const row = database.prepare('SELECT * FROM calendar_events WHERE id = ?').get(eventId);
  const alarmAts = reminderAtsFromIcalAlarms(row, event.alarms, database, { fallbackZone: event.tzid });
  replaceOwnerEventReminders(database, eventId, userId, alarmAts, { suppressed: alarmAts.length === 0 });
  return row;
}

function applyEventOverrides(database, userId, masterId, overrides) {
  const keepKeys = new Set();
  const isAdmin = database.prepare('SELECT role FROM users WHERE id = ?').get(userId)?.role === 'admin';
  for (const override of overrides) {
    const recurrenceId = String(override.recurrenceKey || recurrenceKeyOfEvent(override) || '');
    if (!recurrenceId) continue;
    upsertOccurrenceOverride(database, {
      seriesId: masterId,
      recurrenceId,
      actorId: userId,
      isAdmin,
      changes: eventOverrideChanges(override, override.block),
    });
    keepKeys.add(recurrenceId);
  }
  removeMissingEventOverrides(database, masterId, keepKeys);
  return database.prepare(
    'SELECT * FROM calendar_events WHERE recurrence_parent_id = ? ORDER BY recurrence_id, id'
  ).all(masterId);
}

function resolveTaskParentId(database, userId, todo, taskId = null) {
  const parentUid = String(todo?.parentUid || '').trim();
  if (!parentUid) return null;
  const candidate = taskForCaldavUid(database, parentUid);
  if (!candidate || Number(candidate.id) === Number(taskId)) return null;

  const reader = personReader(userId);
  const visible = taskVisibleWhere(reader, 't', '?');
  let current = database.prepare(`
    SELECT t.*
      FROM tasks t
     WHERE t.id = ? AND t.archived_at IS NULL AND ${visible}
  `).get(candidate.id, ...readerBinds(reader, 'tasks'));
  if (!current) return null;

  // Yuvomi has one subtask level.  Flatten a deeper RELATED-TO chain to the
  // top-level task, matching the existing CalDAV inbound behavior.
  const seen = new Set();
  while (current.parent_task_id) {
    if (seen.has(Number(current.id)) || Number(current.parent_task_id) === Number(taskId)) return null;
    seen.add(Number(current.id));
    current = database.prepare('SELECT * FROM tasks WHERE id = ? AND archived_at IS NULL')
      .get(current.parent_task_id);
    if (!current) return null;
  }
  return Number(current.id);
}

function reconcileTaskRelations(database) {
  const snapshots = database.prepare(`
    SELECT o.entity_id, o.raw_ics, t.created_by
      FROM caldav_server_objects o
      JOIN tasks t ON t.id = o.entity_id
     WHERE o.collection_key LIKE 'task%'
       AND o.entity_type = 'task'
       AND t.archived_at IS NULL
  `).all();
  const update = database.prepare(
    'UPDATE tasks SET parent_task_id = ? WHERE id = ? AND parent_task_id IS NOT ?',
  );
  for (const snapshot of snapshots) {
    const todo = masterTodoFromSnapshot(snapshot.raw_ics);
    const parentId = resolveTaskParentId(
      database,
      snapshot.created_by,
      { parentUid: todo?.parentUid || null },
      snapshot.entity_id,
    );
    update.run(parentId, snapshot.entity_id, parentId);
  }
}

function updateTask(
  database,
  userId,
  taskId,
  todo,
  parentId = null,
  taskListId = undefined,
  info = null,
) {
  const current = database.prepare('SELECT * FROM tasks WHERE id = ?').get(taskId);
  assertWritableOwner(database, userId, 'task', taskId, info);
  const { date, time } = splitDue(todo.due, householdTimeZone(database));
  const startDate = todo.dtstartDate || splitDue(todo.dtstart, householdTimeZone(database)).date;
  const status = mapVtodoStatus(todo, current?.status);
  const priority = mapVtodoPriority(todo.priority, current?.priority);
  database.prepare(`
    UPDATE tasks
       SET title = ?, description = ?, priority = ?, status = ?, due_date = ?, due_time = ?, start_date = ?,
           is_recurring = ?, recurrence_rule = ?, parent_task_id = ?, task_list_id = ?,
           updated_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now')
     WHERE id = ?
  `).run(todo.summary || '(untitled)', todo.description, priority, status, date, time, startDate,
    todo.rrule ? 1 : 0, todo.rrule, parentId,
    taskListId === undefined ? current?.task_list_id ?? null : taskListId,
    taskId);
  setTags(database, taskId, todo.tags || []);
  if (Array.isArray(todo.alarms)) {
    replaceOwnerTaskReminders(database, taskId, current?.created_by ?? userId,
      reminderAtsFromVtodoAlarms(todo, database));
    setTaskReminderOutboundDirty(database, taskId, false);
  }
  if (current && current.status !== status) {
    syncTaskCompletion(database, taskId, current.status, status, userId, null, {
      source: 'caldav-server', completedAt: todo.completedAt,
    });
  }
  return database.prepare('SELECT * FROM tasks WHERE id = ?').get(taskId);
}

function insertTask(database, userId, todo, parentId = null, taskListId = null) {
  const { date, time } = splitDue(todo.due, householdTimeZone(database));
  const startDate = todo.dtstartDate || splitDue(todo.dtstart, householdTimeZone(database)).date;
  const status = mapVtodoStatus(todo);
  const priority = mapVtodoPriority(todo.priority);
  const result = database.prepare(`
    INSERT INTO tasks
      (title, description, priority, status, due_date, due_time, start_date, created_by,
       external_uid, external_source, is_recurring, recurrence_rule, parent_task_id, task_list_id)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'caldav-server', ?, ?, ?, ?)
  `).run(todo.summary || '(untitled)', todo.description, priority, status, date, time, startDate,
    userId, todo.uid, todo.rrule ? 1 : 0, todo.rrule, parentId, taskListId);
  const taskId = Number(result.lastInsertRowid);
  setTags(database, taskId, todo.tags || []);
  if (Array.isArray(todo.alarms)) {
    replaceOwnerTaskReminders(database, taskId, userId, reminderAtsFromVtodoAlarms(todo, database));
    setTaskReminderOutboundDirty(database, taskId, false);
  }
  if (status !== 'open') {
    syncTaskCompletion(database, taskId, 'open', status, userId, null, {
      source: 'caldav-server', completedAt: todo.completedAt,
    });
  }
  return database.prepare('SELECT * FROM tasks WHERE id = ?').get(taskId);
}

export function getCollections(userId) {
  return allCollections(db.get(), userId);
}

/**
 * Return the native collections in the shape used by the application
 * management UI. The DAV adapter needs the internal collection key and
 * Radicale metadata; the UI must not depend on either implementation detail.
 * Object counts are calculated through the same visibility-aware source path
 * used by PROPFIND/REPORT, so a private row never changes another member's
 * count.
 */
export function listCollectionMetadata(userId) {
  const database = db.get();
  const role = database.prepare('SELECT role FROM users WHERE id = ?').get(userId)?.role;
  const isAdmin = role === 'admin';
  return allCollections(database, userId).map((info) => {
    const calendar = info.calendarId
      ? database.prepare('SELECT is_default FROM local_calendars WHERE id = ?').get(info.calendarId)
      : null;
    const ownerId = info.createdBy == null ? null : Number(info.createdBy);
    const canManage = isAdmin || ownerId === null || ownerId === Number(userId);
    return {
      href: info.href,
      display_name: info.displayName,
      component: info.component,
      color: info.color ?? null,
      description: info.description,
      is_default: info.key === 'tasks:local' || Boolean(calendar?.is_default),
      created_by: ownerId,
      // `tasks:local` is the compatibility bucket for Yuvomi's default
      // reminder destination; it has no task_lists row to rename. Keep it
      // visible, but do not advertise a no-op metadata editor to clients.
      can_manage: canManage && !info.readOnly && info.key !== 'tasks:local',
      access: info.access,
      read_only: info.readOnly,
      object_count: sourceRows(database, userId, info.key).length,
    };
  });
}

/**
 * Read the small, metadata-only audit trail for native collection administration.
 * The public DAV path never exposes this endpoint; the management route adds a
 * second admin gate so a household member cannot enumerate sharing changes.
 */
export function listCollectionAudit(userId, { limit = 50, beforeId = null } = {}) {
  const database = db.get();
  if (!isAdminUser(database, userId)) {
    throw new CaldavStoreError(403, 'Administrator access required.', 'admin_required');
  }
  const parsedLimit = limit == null || limit === '' ? 50 : Number(limit);
  const parsedBeforeId = beforeId == null || beforeId === '' ? null : Number(beforeId);
  if (!Number.isSafeInteger(parsedLimit) || parsedLimit < 1 || parsedLimit > 200
    || (parsedBeforeId !== null
      && (!Number.isSafeInteger(parsedBeforeId) || parsedBeforeId < 1))) {
    throw new CaldavStoreError(
      400,
      'limit must be an integer from 1 to 200 and before_id must be a positive integer.',
      'caldav_audit_query_invalid',
    );
  }
  const rows = database.prepare(`
    SELECT a.id, a.actor_user_id, actor.display_name AS actor_display_name,
           a.collection_id, a.collection_href, a.component, a.action,
           a.details_json, a.created_at
      FROM caldav_server_audit_log a
      LEFT JOIN users actor ON actor.id = a.actor_user_id
     ${parsedBeforeId === null ? '' : 'WHERE a.id < ?'}
     ORDER BY a.id DESC
     LIMIT ?
  `).all(...(parsedBeforeId === null ? [parsedLimit] : [parsedBeforeId, parsedLimit]));
  const items = rows.map((row) => {
    let details = {};
    try {
      const parsed = JSON.parse(row.details_json);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) details = parsed;
    } catch {
      // A malformed legacy detail must not make the admin audit endpoint fail.
    }
    return {
      id: Number(row.id),
      actor_user_id: row.actor_user_id == null ? null : Number(row.actor_user_id),
      actor_display_name: row.actor_display_name ?? null,
      collection_id: row.collection_id == null ? null : Number(row.collection_id),
      collection_href: row.collection_href,
      component: row.component,
      action: row.action,
      details,
      created_at: row.created_at,
    };
  });
  return {
    items,
    next_before_id: items.length === parsedLimit ? items.at(-1).id : null,
  };
}

/**
 * Return collection metadata only after applying the same collection boundary
 * used by the DAV adapter.  The raw collectionInfo export remains useful to
 * the adapter's internal write path, but must not be used as a discovery
 * response for a member who has not been granted access.
 */
export function readableCollectionInfo(userId, key, { clientProfile = null } = {}) {
  caldavClientProfilePolicy(clientProfile);
  const database = db.get();
  const info = collectionInfo(database, userId, key);
  assertCollectionReadable(database, userId, info);
  return info;
}

/**
 * Resolve a client-facing collection path without exposing the internal key
 * to management callers. `href` is globally unique in the path mapping;
 * `component` is an optional guard for clients that cached an older inventory.
 */
export function collectionKeyForHref(userId, href, component = null) {
  const normalizedHref = collectionHref(href);
  const expectedComponent = component == null ? null : String(component).trim().toUpperCase();
  if (expectedComponent !== null && !['VEVENT', 'VTODO'].includes(expectedComponent)) {
    throw new CaldavStoreError(
      400,
      'The CalDAV collection component is invalid.',
      'caldav_invalid_collection_component',
    );
  }
  const info = allCollections(db.get(), userId).find((candidate) => (
    candidate.href === normalizedHref
    && (expectedComponent === null || candidate.component === expectedComponent)
  ));
  if (!info) {
    throw new CaldavStoreError(404, 'CalDAV collection not found.', 'caldav_collection_not_found');
  }
  return info.key;
}

export function updateCollectionMetadata(userId, href, props = {}) {
  const key = collectionKeyForHref(userId, href, props.component);
  const normalizedProps = { ...props };
  if (key === 'tasks:local') {
    throw new CaldavStoreError(
      403,
      'The default task collection cannot be renamed.',
      'caldav_collection_protected',
    );
  }
  if (Object.hasOwn(props, 'display_name')) normalizedProps['D:displayname'] = props.display_name;
  if (Object.hasOwn(props, 'color')) normalizedProps['ICAL:calendar-color'] = props.color;
  const info = collectionInfo(db.get(), userId, key);
  if (Object.hasOwn(normalizedProps, 'ICAL:calendar-color') && info?.component !== 'VEVENT') {
    throw new CaldavStoreError(
      400,
      'Only VEVENT collections support a calendar color.',
      'caldav_collection_color_unsupported',
    );
  }
  const next = setCollectionMeta(userId, key, normalizedProps);
  return listCollectionMetadata(userId).find((row) => row.href === next.href) || next;
}

export function deleteCollectionByHref(userId, href, component = null) {
  const key = collectionKeyForHref(userId, href, component);
  return deleteCollection(userId, key);
}

export function getCollectionAccessByHref(userId, href, component = null) {
  const key = collectionKeyForHref(userId, href, component);
  const database = db.get();
  const { info, path } = managedCollection(database, userId, key);
  return collectionAccessPayload(database, info, path);
}

export function replaceCollectionAccessByHref(userId, href, grants, component = null) {
  const key = collectionKeyForHref(userId, href, component);
  const database = db.get();
  const { info, path } = managedCollection(database, userId, key);
  const normalized = normalizeCollectionAccessGrants(grants);
  const beforeGrants = auditGrantRows(database, path.id);
  const ownerId = info.createdBy == null ? null : Number(info.createdBy);
  if (ownerId !== null && normalized.some((grant) => grant.userId === ownerId)) {
    throw new CaldavStoreError(
      400,
      'The collection owner already has access and must not be listed as a grant.',
      'caldav_collection_owner_grant',
    );
  }

  if (normalized.length) {
    const placeholders = normalized.map(() => '?').join(', ');
    const validIds = new Set(database.prepare(`
      SELECT u.id
        FROM users u
       WHERE u.id IN (${placeholders})
         AND ${householdMemberSql('u')}
    `).all(...normalized.map((grant) => grant.userId)).map((row) => Number(row.id)));
    if (normalized.some((grant) => !validIds.has(grant.userId))) {
      throw new CaldavStoreError(
        400,
        'Collection access can only be granted to active household members.',
        'caldav_collection_member_invalid',
      );
    }
  }

  withTx(database, () => {
    database.prepare(
      'DELETE FROM caldav_server_collection_access WHERE collection_id = ?',
    ).run(path.id);
    const insert = database.prepare(`
      INSERT INTO caldav_server_collection_access
        (collection_id, user_id, access, granted_by, created_at, updated_at)
      VALUES (?, ?, ?, ?, strftime('%Y-%m-%dT%H:%M:%SZ', 'now'), strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
    `);
    for (const grant of normalized) {
      insert.run(path.id, grant.userId, grant.access, userId);
    }
    recordCollectionAudit(database, {
      actorUserId: userId,
      collectionId: path.id,
      collectionHref: info.href,
      component: info.component,
      action: 'collection_access_replaced',
      details: {
        before_grants: beforeGrants,
        grants: normalized.map((grant) => ({ user_id: grant.userId, access: grant.access })),
      },
    });
  });

  return collectionAccessPayload(database, info, path);
}

/**
 * Create a client-requested local collection while keeping its DAV path
 * separate from Yuvomi's numeric ids.  Radicale has already validated the
 * WebDAV parent and collection tag; this layer still validates the component
 * set and applies the application-level local collection contract.
 */
export function createCollection(userId, principal, path, props = {}, { clientProfile = null } = {}) {
  caldavClientProfilePolicy(clientProfile);
  const database = db.get();
  const segments = pathSegments(path);
  if (segments.length !== 2 || segments[0] !== principal) {
    throw new CaldavStoreError(400, 'A native collection must be directly below its principal.', 'caldav_invalid_collection_path');
  }
  const href = collectionHref(segments[1]);
  if (href === 'tasks' || /^cal-\d+$/.test(href) || database.prepare(
    'SELECT 1 FROM caldav_server_collection_paths WHERE href = ?'
  ).get(href)) {
    throw new CaldavStoreError(409, 'The CalDAV collection already exists.', 'caldav_collection_exists');
  }
  const tag = String(props.tag || 'VCALENDAR').toUpperCase();
  if (tag !== 'VCALENDAR') {
    throw new CaldavStoreError(400, 'Only VCALENDAR collections are supported.', 'caldav_invalid_collection_type');
  }
  const components = String(props['C:supported-calendar-component-set'] || 'VEVENT')
    .split(',').map((value) => value.trim().toUpperCase()).filter(Boolean);
  const uniqueComponents = [...new Set(components)];
  if (uniqueComponents.length !== 1 || !['VEVENT', 'VTODO'].includes(uniqueComponents[0])) {
    throw new CaldavStoreError(
      400,
      'A native collection must support exactly one of VEVENT or VTODO.',
      'caldav_invalid_component_set',
    );
  }
  if (nativeModuleAccess(database, userId, uniqueComponents[0]) !== 'write') {
    throw new CaldavStoreError(403, 'This module is read-only or unavailable for this account.', 'caldav_module_access_denied');
  }
  const displayCandidate = props['D:displayname'] || href;
  const displayName = validateCalendarName(String(displayCandidate));
  if (displayName.error) {
    throw new CaldavStoreError(400, displayName.error, 'caldav_display_name_invalid');
  }

  const result = withTx(database, () => {
    if (uniqueComponents[0] === 'VEVENT') {
      const colorCandidate = props['ICAL:calendar-color'] || '#007AFF';
      const color = validateCaldavCalendarColor(colorCandidate);
      if (color.error) throw new CaldavStoreError(400, color.error, 'caldav_calendar_color_invalid');
      const sortOrder = database.prepare(
        'SELECT COALESCE(MAX(sort_order), -1) + 1 AS next FROM local_calendars'
      ).get().next;
      const inserted = database.prepare(`
        INSERT INTO local_calendars (name, color, is_default, sort_order, created_by)
        VALUES (?, ?, 0, ?, ?)
      `).run(displayName.value, color.value, sortOrder, userId);
      const calendarId = Number(inserted.lastInsertRowid);
      database.prepare(`
        INSERT INTO caldav_server_collection_paths (href, calendar_id, created_by, created_via)
        VALUES (?, ?, ?, 'caldav')
      `).run(href, calendarId, userId);
      const info = collectionInfo(database, userId, collectionKeyForCalendar(calendarId));
      const path = collectionPathRow(database, info.key);
      recordCollectionAudit(database, {
        actorUserId: userId,
        collectionId: path?.id ?? null,
        collectionHref: info.href,
        component: info.component,
        action: 'collection_created',
        details: { display_name: info.displayName, color: info.color ?? null },
      });
      return info;
    }

    const inserted = database.prepare(`
      INSERT INTO task_lists (name, provider, created_by)
      VALUES (?, 'local', ?)
    `).run(displayName.value, userId);
    const taskListId = Number(inserted.lastInsertRowid);
    database.prepare(`
      INSERT INTO caldav_server_collection_paths (href, task_list_id, created_by, created_via)
      VALUES (?, ?, ?, 'caldav')
    `).run(href, taskListId, userId);
    const info = collectionInfo(database, userId, collectionKeyForTaskList(taskListId));
    const path = collectionPathRow(database, info.key);
    recordCollectionAudit(database, {
      actorUserId: userId,
      collectionId: path?.id ?? null,
      collectionHref: info.href,
      component: info.component,
      action: 'collection_created',
      details: { display_name: info.displayName, color: null },
    });
    return info;
  });
  return { info: result };
}

export function discover(userId, principal, path, depth = '0', { clientProfile = null } = {}) {
  const profile = caldavClientProfilePolicy(clientProfile);
  const database = db.get();
  const object = objectFromPath(userId, principal, path);
  if (object) {
    const collectionSegment = collectionSegmentForKey(database, object.key);
    const collectionPath = `/${principal}/${collectionSegment}/`;
    let result;
    try {
      result = getObject(userId, object.key, object.href, { clientProfile: profile });
    } catch (error) {
      // Radicale asks for a not-yet-created object before a PUT.  That is a
      // normal empty discovery, not an adapter failure; the parent collection
      // is still discovered separately and receives the new item.
      if (error?.status === 404) return { kind: 'empty', path, collectionPath };
      throw error;
    }
    return {
      kind: 'object',
      path: `/${principal}/${collectionSegment}/${result.object.href}`,
      collectionPath,
      object: result.object,
    };
  }
  const found = collectionFromPath(userId, principal, path);
  if (!found) {
    const segments = pathSegments(path);
    // Radicale probes the direct child before MKCALENDAR. An unknown child is
    // therefore an empty resource at this stage; known-but-inaccessible
    // collections and every deeper/foreign path remain a hard 404.
    if (segments.length === 2 && segments[0] === principal
      && !knownCollectionSegment(database, segments[1])) {
      return { kind: 'empty', path };
    }
    throw new CaldavStoreError(404, 'CalDAV path not found.', 'caldav_path_not_found');
  }
  if (found.kind === 'root') {
    return {
      kind: 'root',
      path: '/',
      children: depth === '0' ? [] : [{ path: principalPath(principal), kind: 'principal', displayName: principal }],
    };
  }
  if (found.kind === 'principal') {
    const children = depth === '0' ? [] : allCollections(database, userId).map((info) => ({
      ...info,
      path: `${principalPath(principal)}/${info.href}/`,
      kind: 'collection',
    }));
    return { kind: 'principal', path: `${principalPath(principal)}/`, displayName: principal, children };
  }
  const info = collectionInfo(database, userId, found.key);
  if (!info) throw new CaldavStoreError(404, 'CalDAV collection not found.', 'caldav_collection_not_found');
  return { ...info, kind: 'collection', path: `${principalPath(principal)}/${info.href}/`, children: [] };
}

export function listObjects(userId, key, { clientProfile = null } = {}) {
  return snapshotCollection(db.get(), userId, key, { clientProfile });
}

export function getObject(userId, key, href, { clientProfile = null } = {}) {
  const { info, objects } = snapshotCollection(db.get(), userId, key, { clientProfile });
  const wanted = objectHref(href, href);
  // Do not fall back to the shared snapshot table: an object can still exist
  // there for another principal while being invisible to this one.
  const object = objects.find((entry) => entry.href === wanted);
  if (!object) throw new CaldavStoreError(404, 'Calendar object not found.', 'caldav_object_not_found');
  return { info, object };
}

export function syncObjects(userId, key, oldToken = '', { clientProfile = null } = {}) {
  const { objects } = snapshotCollection(db.get(), userId, key, { clientProfile });
  const database = db.get();
  let state = syncViews.get(database);
  if (!state) {
    state = { epoch: randomUUID(), views: new Map(), objectCount: 0 };
    syncViews.set(database, state);
  }
  const scope = `${Number(userId)}:${key}:`;
  const previousToken = String(oldToken || '').replace(/^http:\/\/radicale\.org\/ns\/sync\//, '');
  const previous = previousToken ? state.views.get(scope + previousToken) : null;
  // Old/evicted tokens require a standard full resync. Never return the shared
  // journal: its hrefs include objects this principal has never been allowed
  // to see, and it cannot describe visibility-only removals correctly.
  if (oldToken && !previous) {
    throw new CaldavStoreError(409, 'The CalDAV sync token is invalid.', 'caldav_sync_token_invalid');
  }
  const current = new Map(objects.map((object) => [object.href, object.etag]));
  const entries = [...current].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
  const digest = createHash('sha256').update(JSON.stringify([scope, entries])).digest('hex');
  const token = `${state.epoch}-${digest}`;
  const hrefs = previous
    ? [...new Set([...previous.keys(), ...current.keys()])]
      .filter((href) => previous.get(href) !== current.get(href))
    : [...current.keys()];
  const cacheKey = scope + token;
  const cached = state.views.get(cacheKey);
  if (cached) {
    state.views.delete(cacheKey);
    state.objectCount -= cached.size;
  }
  // Keep only bounded href/ETag snapshots, never ICS or passwords. A process
  // restart invalidates tokens safely rather than losing a user's deletions.
  if (current.size <= MAX_SYNC_VIEW_OBJECTS) {
    while (state.views.size >= MAX_SYNC_VIEWS
        || state.objectCount + current.size > MAX_SYNC_VIEW_OBJECTS) {
      const oldest = state.views.keys().next().value;
      state.objectCount -= state.views.get(oldest).size;
      state.views.delete(oldest);
    }
    state.views.set(cacheKey, current);
    state.objectCount += current.size;
  }
  return { token, hrefs };
}

export function writeObject(userId, key, rawInput, {
  href,
  ifMatch = null,
  ifNoneMatch = null,
  occurrenceSource = 'caldav',
  clientProfile = null,
} = {}) {
  const database = db.get();
  const info = collectionInfo(database, userId, key);
  if (!info) throw new CaldavStoreError(404, 'CalDAV collection not found.', 'caldav_collection_not_found');
  assertCollectionWritable(database, userId, info);
  const raw = normalizeIcs(rawInput);
  const existingSnapshot = database.prepare(
    'SELECT * FROM caldav_server_objects WHERE collection_key = ? AND href = ?'
  ).get(key, objectHref(href, 'object'));
  let existing = existingSnapshot;
  if (existingSnapshot) {
    const visible = snapshotCollection(database, userId, key, { clientProfile }).objects.find(
      (object) => object.href === existingSnapshot.href,
    );
    if (!visible) {
      const retained = database.prepare(
        'SELECT 1 FROM caldav_server_objects WHERE collection_key = ? AND href = ?',
      ).get(key, existingSnapshot.href);
      if (retained) {
        throw new CaldavStoreError(404, 'Calendar object not found.', 'caldav_object_not_found');
      }
      existing = null;
    } else {
      existing = visible;
    }
  }
  ensureIfMatch(existing, ifMatch, ifNoneMatch);
  const eventSet = info.component === 'VEVENT' ? parseEventSetForWrite(raw, info) : null;
  const event = eventSet?.master || null;
  const todo = info.component === 'VTODO'
    ? parseTodoForWrite(raw, info, existing?.raw_ics || null)
    : null;
  const uid = event?.uid || todo?.uid;
  const targetHref = objectHref(href, uid);
  const byUid = database.prepare(
    'SELECT * FROM caldav_server_objects WHERE collection_key = ? AND uid = ?'
  ).get(key, uid);
  if (byUid && byUid.href !== targetHref) {
    throw new CaldavStoreError(409, 'A different object already uses this UID.', 'caldav_uid_conflict');
  }
  if (existing && existing.uid !== uid) {
    throw new CaldavStoreError(409, 'The object UID cannot change.', 'caldav_uid_changed');
  }
  const taskListId = taskListIdForKey(key);
  const taskParentId = todo
    ? resolveTaskParentId(database, userId, todo, existing?.entity_id)
    : null;
  const result = withTx(database, () => {
    let row;
    let entityType;
    let entityId;
    if (event) {
      const calendarId = calendarIdForKey(key);
      if (existing?.entity_type === 'event') {
        row = updateEvent(database, userId, existing.entity_id, event, calendarId, info);
        entityId = Number(existing.entity_id);
      } else {
        row = insertEvent(database, userId, event, calendarId);
        entityId = Number(row.id);
      }
      const overrides = applyEventOverrides(database, userId, entityId, eventSet.overrides);
      entityType = 'event';
      // Keep the complete series in the same snapshot object.  `overrides` is
      // deliberately carried outside the DB row so canonical/export paths use
      // the existing occurrence-resolution model without inventing a second
      // recurrence representation for CalDAV.
      row = attachEventRDates(database, [{ ...row, exception_dates: database.prepare(
        'SELECT exception_date FROM calendar_event_exceptions WHERE event_id = ? ORDER BY exception_date'
      ).all(entityId).map((entry) => entry.exception_date) }])[0];
      const object = database.prepare(
        'SELECT * FROM caldav_server_objects WHERE collection_key = ? AND href = ?'
      ).get(key, targetHref);
      const source = { entityType, entityId, href: targetHref, uid, row, overrides };
      // Radicale may normalize the incoming object before handing it to the
      // adapter.  Store the same final representation that a subsequent GET or
      // REPORT will expose, while still patching only Yuvomi-managed fields and
      // retaining the client's unknown properties.
      const storedRaw = normalizeIcs(patchSnapshot(database, source, info, {
        entity_type: entityType,
        entity_id: entityId,
        uid,
        raw_ics: raw,
      }, { clientProfile }));
      const etag = etagFor(storedRaw);
      const lastModified = httpDate();
      if (object) {
        database.prepare(`
          UPDATE caldav_server_objects
             SET entity_type = ?, entity_id = ?, uid = ?, raw_ics = ?, etag = ?, last_modified = ?
           WHERE collection_key = ? AND href = ?
        `).run(entityType, entityId, uid, storedRaw, etag, lastModified, key, targetHref);
      } else {
        database.prepare(`
          INSERT INTO caldav_server_objects
            (collection_key, href, entity_type, entity_id, uid, raw_ics, etag, last_modified)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        `).run(key, targetHref, entityType, entityId, uid, storedRaw, etag, lastModified);
      }
      journal(database, key, targetHref, 'upsert', etag);
      return {
        href: targetHref,
        uid,
        raw_ics: storedRaw,
        etag,
        last_modified: lastModified,
        entity_type: entityType,
        entity_id: entityId,
      };
    } else {
      if (existing?.entity_type === 'task') {
        row = updateTask(
          database,
          userId,
          existing.entity_id,
          todo,
          taskParentId,
          taskListId === null ? undefined : taskListId,
          info,
        );
        entityId = Number(existing.entity_id);
      } else {
        row = insertTask(database, userId, todo, taskParentId, taskListId);
        entityId = Number(row.id);
      }
      replaceTodoOccurrenceProjections(database, entityId, todo.raw || raw, {
        source: occurrenceSource,
      });
      entityType = 'task';
    }
    const object = database.prepare(
      'SELECT * FROM caldav_server_objects WHERE collection_key = ? AND href = ?'
    ).get(key, targetHref);
    const source = {
      entityType,
      entityId,
      href: targetHref,
      uid,
      parentUid: todo.parentUid || null,
      row,
      overrides: [],
    };
    // Radicale may normalize the incoming object before handing it to the
    // adapter.  Store the same final representation that a subsequent GET or
    // REPORT will expose, while still patching only Yuvomi-managed fields and
    // retaining the client's unknown properties.
    const storedRaw = normalizeIcs(patchSnapshot(database, source, info, {
      entity_type: entityType,
      entity_id: entityId,
      uid,
      raw_ics: todo.raw || raw,
    }, { clientProfile }));
    const etag = etagFor(storedRaw);
    const lastModified = httpDate();
    if (object) {
      database.prepare(`
        UPDATE caldav_server_objects
           SET entity_type = ?, entity_id = ?, uid = ?, raw_ics = ?, etag = ?, last_modified = ?
         WHERE collection_key = ? AND href = ?
      `).run(entityType, entityId, uid, storedRaw, etag, lastModified, key, targetHref);
    } else {
      database.prepare(`
        INSERT INTO caldav_server_objects
          (collection_key, href, entity_type, entity_id, uid, raw_ics, etag, last_modified)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `).run(key, targetHref, entityType, entityId, uid, storedRaw, etag, lastModified);
    }
    journal(database, key, targetHref, 'upsert', etag);
    reconcileTaskRelations(database);
    return {
      href: targetHref,
      uid,
      raw_ics: storedRaw,
      etag,
      last_modified: lastModified,
      entity_type: entityType,
      entity_id: entityId,
    };
  });
  return { info, object: result };
}

/**
 * Move one CalDAV object without round-tripping it through a second local
 * entity.  Radicale has already checked the WebDAV destination, overwrite
 * flag, UID collision and collection tag before calling its storage plugin;
 * this transaction keeps the Yuvomi row, snapshot and sync journals aligned.
 */
export function moveObject(
  userId,
  sourceKey,
  sourceHref,
  targetKey,
  targetHref,
  { ifMatch = null, clientProfile = null } = {},
) {
  const database = db.get();
  const sourceResult = getObject(userId, sourceKey, sourceHref, { clientProfile });
  const sourceInfo = sourceResult.info;
  const source = sourceResult.object;
  const targetInfo = collectionInfo(database, userId, targetKey);
  if (!targetInfo) {
    throw new CaldavStoreError(404, 'CalDAV collection not found.', 'caldav_collection_not_found');
  }
  assertCollectionWritable(database, userId, sourceInfo);
  assertCollectionWritable(database, userId, targetInfo);
  if (sourceInfo.component !== targetInfo.component) {
    throw new CaldavStoreError(
      403,
      'Objects cannot move between VEVENT and VTODO collections.',
      'caldav_component_mismatch',
    );
  }
  ensureIfMatch(source, ifMatch, null);
  assertWritableOwner(database, userId, source.entity_type, source.entity_id, sourceInfo);

  const destinationHref = objectHref(targetHref, source.uid);
  if (sourceKey === targetKey && source.href === destinationHref) {
    return { info: targetInfo, object: source };
  }

  // Query the shared snapshot table after refreshing the target collection so
  // an inaccessible private target is not silently overwritten as if it did
  // not exist. Radicale has already applied its Overwrite/UID checks, but the
  // Node boundary remains defensive for direct adapter calls and tests.
  const targetObjects = snapshotCollection(database, userId, targetKey, { clientProfile }).objects;
  const targetSnapshot = database.prepare(`
    SELECT * FROM caldav_server_objects
     WHERE collection_key = ? AND href = ?
  `).get(targetKey, destinationHref);
  const target = targetObjects.find((object) => object.href === destinationHref) || null;
  if (targetSnapshot && !target) {
    throw new CaldavStoreError(409, 'The destination object is not writable for this account.', 'caldav_object_read_only');
  }
  if (target && target.uid !== source.uid) {
    throw new CaldavStoreError(
      409,
      'A different object already uses the destination href.',
      'caldav_uid_conflict',
    );
  }
  const uidCollision = database.prepare(`
    SELECT href FROM caldav_server_objects
     WHERE collection_key = ? AND uid = ? AND href <> ?
       AND NOT (
         collection_key = ? AND href = ? AND entity_type = ? AND entity_id = ?
       )
     LIMIT 1
  `).get(
    targetKey,
    source.uid,
    destinationHref,
    sourceKey,
    source.href,
    source.entity_type,
    source.entity_id,
  );
  if (uidCollision) {
    throw new CaldavStoreError(
      409,
      'A different object already uses this UID in the destination collection.',
      'caldav_uid_conflict',
    );
  }
  if (target && (target.entity_type !== source.entity_type
      || Number(target.entity_id) !== Number(source.entity_id))) {
    assertWritableOwner(database, userId, target.entity_type, target.entity_id, targetInfo);
  }

  const result = withTx(database, () => {
    if (target && (target.entity_type !== source.entity_type
        || Number(target.entity_id) !== Number(source.entity_id))) {
      database.prepare(
        `DELETE FROM ${target.entity_type === 'event' ? 'calendar_events' : 'tasks'} WHERE id = ?`,
      ).run(target.entity_id);
      database.prepare(
        'DELETE FROM caldav_server_objects WHERE collection_key = ? AND href = ?',
      ).run(targetKey, destinationHref);
      journal(database, targetKey, destinationHref, 'delete', null);
    } else if (target) {
      database.prepare(
        'DELETE FROM caldav_server_objects WHERE collection_key = ? AND href = ?',
      ).run(targetKey, destinationHref);
      journal(database, targetKey, destinationHref, 'delete', null);
    }

    if (source.entity_type === 'event') {
      if (!targetInfo.calendarId) {
        throw new CaldavStoreError(403, 'VEVENT objects require a calendar collection.', 'caldav_component_mismatch');
      }
      database.prepare(`
        UPDATE calendar_events
           SET local_calendar_id = ?,
               updated_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now')
         WHERE id = ? OR recurrence_parent_id = ?
      `).run(targetInfo.calendarId, source.entity_id, source.entity_id);
    } else {
      const taskListId = targetInfo.taskListId ?? null;
      database.prepare(`
        UPDATE tasks
           SET task_list_id = ?,
               updated_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now')
         WHERE id = ?
      `).run(taskListId, source.entity_id);
    }

    database.prepare(
      'DELETE FROM caldav_server_objects WHERE collection_key = ? AND href = ?',
    ).run(sourceKey, source.href);
    journal(database, sourceKey, source.href, 'delete', null);

    const lastModified = httpDate();
    database.prepare(`
      INSERT INTO caldav_server_objects
        (collection_key, href, entity_type, entity_id, uid, raw_ics, etag, last_modified)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      targetKey,
      destinationHref,
      source.entity_type,
      source.entity_id,
      source.uid,
      source.raw_ics,
      source.etag,
      lastModified,
    );
    journal(database, targetKey, destinationHref, 'upsert', source.etag);
    return {
      href: destinationHref,
      uid: source.uid,
      raw_ics: source.raw_ics,
      etag: source.etag,
      last_modified: lastModified,
      entity_type: source.entity_type,
      entity_id: source.entity_id,
    };
  });

  return { info: targetInfo, object: result };
}

export function deleteObject(userId, key, href, { ifMatch = null, clientProfile = null } = {}) {
  const database = db.get();
  const found = getObject(userId, key, href, { clientProfile });
  const existing = found.object;
  assertCollectionWritable(database, userId, found.info);
  ensureIfMatch(existing, ifMatch, null);
  withTx(database, () => {
    assertWritableOwner(database, userId, existing.entity_type, existing.entity_id, found.info);
    database.prepare(
      `DELETE FROM ${existing.entity_type === 'event' ? 'calendar_events' : 'tasks'} WHERE id = ?`
    ).run(existing.entity_id);
    database.prepare(
      'DELETE FROM caldav_server_objects WHERE collection_key = ? AND href = ?'
    ).run(key, existing.href);
    journal(database, key, existing.href, 'delete', null);
  });
  return { href: existing.href };
}

function nativeTaskCollectionKey(database, task) {
  if (!task || task.external_source !== 'caldav-server') return null;
  if (task.task_list_id == null) return 'tasks:local';
  const list = database.prepare(
    "SELECT id FROM task_lists WHERE id = ? AND provider = 'local'",
  ).get(task.task_list_id);
  return list ? collectionKeyForTaskList(task.task_list_id) : null;
}

function nativeTodoObjectForTask(userId, taskId) {
  const database = db.get();
  const task = database.prepare('SELECT * FROM tasks WHERE id = ?').get(taskId);
  const key = nativeTaskCollectionKey(database, task);
  if (!key) {
    throw new CaldavStoreError(
      404,
      'This task is not backed by a native CalDAV VTODO.',
      'caldav_native_task_not_found',
    );
  }
  const { info, objects } = listObjects(userId, key);
  const object = objects.find((entry) => Number(entry.entity_id) === Number(taskId));
  if (!object) {
    throw new CaldavStoreError(
      404,
      'This task is not visible in its native CalDAV collection.',
      'caldav_native_task_not_found',
    );
  }
  return { database, task, key, info, object };
}

function ensureTodoOccurrenceProjection(database, taskId, raw) {
  const existing = loadTodoOccurrenceProjections(database, taskId);
  if (existing.length || !/BEGIN:VTODO[\s\S]*RECURRENCE-ID/i.test(String(raw || ''))) {
    return existing;
  }
  return replaceTodoOccurrenceProjections(database, taskId, raw, { recordHistory: false });
}

function publicTodoOccurrence(row, completionHistory = null) {
  const result = {
    recurrence_id: row.recurrence_id,
    title: row.title,
    description: row.description,
    due_date: row.due_date,
    due_time: row.due_time,
    priority: row.priority,
    status: row.status,
    completed_at: row.completed_at,
    updated_at: row.updated_at,
  };
  if (Object.hasOwn(row, 'generated')) result.generated = row.generated;
  if (Object.hasOwn(row, 'generated_from')) result.generated_from = row.generated_from;
  if (completionHistory) result.completion_history = completionHistory;
  return result;
}

function validDateKey(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

function validTimeKey(value) {
  return typeof value === 'string' && /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value);
}

function generatedTodoOccurrenceFor(database, raw, recurrenceId) {
  const day = String(recurrenceId || '').slice(0, 10);
  if (!validDateKey(day)) return null;
  const window = todoOccurrenceWindow(day, day);
  return generatedTodoOccurrences(database, raw, window)
    .find((row) => row.recurrence_id === String(recurrenceId)) || null;
}

function todoOccurrenceFields(database, current, changes) {
  if (!changes || typeof changes !== 'object' || Array.isArray(changes)) {
    throw new CaldavStoreError(400, 'Occurrence changes must be an object.', 'caldav_occurrence_invalid_input');
  }
  const allowed = new Set(['title', 'description', 'due_date', 'due_time', 'priority', 'status']);
  const unknown = Object.keys(changes).filter((key) => !allowed.has(key));
  if (unknown.length) {
    throw new CaldavStoreError(
      400,
      `Unsupported occurrence field: ${unknown[0]}.`,
      'caldav_occurrence_invalid_field',
    );
  }
  if (!Object.keys(changes).length) {
    throw new CaldavStoreError(400, 'At least one occurrence field is required.', 'caldav_occurrence_empty');
  }

  const fields = {};
  if (Object.hasOwn(changes, 'title')) {
    if (typeof changes.title !== 'string' || !changes.title.trim() || changes.title.length > 200) {
      throw new CaldavStoreError(400, 'title must be non-empty text of at most 200 characters.', 'caldav_occurrence_invalid_input');
    }
    fields.SUMMARY = changes.title.trim();
  }
  if (Object.hasOwn(changes, 'description')) {
    if (changes.description !== null && typeof changes.description !== 'string') {
      throw new CaldavStoreError(400, 'description must be text or null.', 'caldav_occurrence_invalid_input');
    }
    if (typeof changes.description === 'string' && changes.description.length > 5000) {
      throw new CaldavStoreError(400, 'description is too long.', 'caldav_occurrence_invalid_input');
    }
    fields.DESCRIPTION = changes.description;
  }
  if (Object.hasOwn(changes, 'priority')) {
    if (!['none', 'low', 'medium', 'high', 'urgent'].includes(changes.priority)) {
      throw new CaldavStoreError(400, 'priority is invalid.', 'caldav_occurrence_invalid_input');
    }
    fields.PRIORITY = priorityToVtodo(changes.priority);
  }

  const dueChanged = Object.hasOwn(changes, 'due_date') || Object.hasOwn(changes, 'due_time');
  if (dueChanged) {
    let date = current.due_date;
    let time = current.due_time;
    if (Object.hasOwn(changes, 'due_date')) {
      if (changes.due_date == null || changes.due_date === '') {
        date = null;
        if (!Object.hasOwn(changes, 'due_time')) time = null;
      }
      else if (!validDateKey(changes.due_date)) {
        throw new CaldavStoreError(400, 'due_date must be a valid YYYY-MM-DD date.', 'caldav_occurrence_invalid_input');
      } else date = changes.due_date;
    }
    if (Object.hasOwn(changes, 'due_time')) {
      if (changes.due_time == null || changes.due_time === '') time = null;
      else if (!validTimeKey(changes.due_time)) {
        throw new CaldavStoreError(400, 'due_time must be a valid HH:MM time.', 'caldav_occurrence_invalid_input');
      } else time = changes.due_time;
    }
    if (time && !date) {
      throw new CaldavStoreError(400, 'due_time requires due_date.', 'caldav_occurrence_invalid_input');
    }
    fields.DUE = dueField(date, time, householdTimeZone(database));
  }

  if (Object.hasOwn(changes, 'status')) {
    if (!['open', 'in_progress', 'done'].includes(changes.status)) {
      throw new CaldavStoreError(400, 'status is invalid.', 'caldav_occurrence_invalid_input');
    }
    if (changes.status === 'done') {
      fields.STATUS = 'COMPLETED';
      fields['PERCENT-COMPLETE'] = '100';
      if (current.status !== 'done') fields.COMPLETED = utcStamp();
    } else {
      fields.STATUS = changes.status === 'in_progress' ? 'IN-PROCESS' : 'NEEDS-ACTION';
      fields.COMPLETED = null;
      fields['PERCENT-COMPLETE'] = null;
    }
  }
  return fields;
}

/**
 * List native VTODO occurrence projections for a task.
 *
 * The default remains explicit-only: those rows have an independent
 * RECURRENCE-ID and can be edited through the occurrence API. Callers that
 * need a read view of the complete bounded series may opt into generated
 * RRULE/RDATE projections; those rows are never materialized in SQLite.
 */
export function listTodoOccurrences(userId, taskId, {
  includeGenerated = false,
  from = null,
  to = null,
} = {}) {
  const context = nativeTodoObjectForTask(userId, taskId);
  const window = includeGenerated ? todoOccurrenceWindow(from, to) : null;
  const rows = ensureTodoOccurrenceProjection(
    context.database,
    taskId,
    context.object.raw_ics,
  );
  const completionHistory = new Map();
  for (const entry of loadTodoOccurrenceCompletions(context.database, taskId)) {
    if (!completionHistory.has(entry.recurrence_id)) completionHistory.set(entry.recurrence_id, []);
    completionHistory.get(entry.recurrence_id).push({
      completed_at: entry.completed_at,
      source: entry.source,
    });
  }
  const explicit = rows
    .filter((row) => todoOccurrenceInWindow(row, window))
    .map((row) => publicTodoOccurrence(row, completionHistory.get(row.recurrence_id) || []));
  const generated = includeGenerated
    ? generatedTodoOccurrences(context.database, context.object.raw_ics, window)
      .map((row) => publicTodoOccurrence(row, completionHistory.get(row.recurrence_id) || []))
    : [];
  return {
    task_id: Number(taskId),
    href: context.object.href,
    uid: context.object.uid,
    etag: context.object.etag,
    occurrences: [...explicit, ...generated].sort((left, right) => (
      String(left.recurrence_id).localeCompare(String(right.recurrence_id))
    )),
  };
}

/**
 * Patch one native VTODO exception while preserving all unknown ICS fields.
 * The complete object is then written through the same ETag/transaction path
 * as a CalDAV PUT, so the protocol representation and local projection cannot
 * diverge.
 */
export function updateTodoOccurrence(userId, taskId, recurrenceId, changes, { ifMatch = null } = {}) {
  const context = nativeTodoObjectForTask(userId, taskId);
  assertWritableOwner(context.database, userId, 'task', taskId, context.info);
  const wantedId = String(recurrenceId || '').trim();
  if (!wantedId) {
    throw new CaldavStoreError(400, 'recurrence_id is required.', 'caldav_occurrence_invalid_id');
  }
  const rows = ensureTodoOccurrenceProjection(context.database, taskId, context.object.raw_ics);
  let current = rows.find((row) => row.recurrence_id === wantedId);
  const generated = !current;
  if (generated) current = generatedTodoOccurrenceFor(context.database, context.object.raw_ics, wantedId);
  if (!current) {
    throw new CaldavStoreError(404, 'VTODO occurrence not found.', 'caldav_occurrence_not_found');
  }
  ensureIfMatch(context.object, ifMatch, null);
  // A generated row has no stored exception to inherit its occurrence DUE
  // from. Materialization therefore pins the inherited fields to the generated
  // projection first; explicit caller changes then override them.
  const effectiveChanges = generated && changes && typeof changes === 'object' && !Array.isArray(changes)
    ? { due_date: current.due_date, due_time: current.due_time, ...changes }
    : changes;
  const fields = todoOccurrenceFields(context.database, current, effectiveChanges);
  let raw = patchICSTodo(context.object.raw_ics, context.object.uid, fields, {
    recurrenceId: wantedId,
  });
  if (!raw && generated) {
    const exception = todoExceptionComponent(context.object.raw_ics, context.object.uid, wantedId);
    if (exception) {
      raw = patchICSTodo(
        appendTodoComponent(context.object.raw_ics, exception),
        context.object.uid,
        fields,
        { recurrenceId: wantedId },
      );
    }
  }
  if (!raw) {
    throw new CaldavStoreError(409, 'The VTODO occurrence is no longer present.', 'caldav_occurrence_not_found');
  }
  const written = writeObject(userId, context.key, raw, {
    href: context.object.href,
    ifMatch: context.object.etag,
    occurrenceSource: 'yuvomi',
  });
  const occurrence = loadTodoOccurrenceProjections(context.database, taskId)
    .find((row) => row.recurrence_id === wantedId);
  const completionHistory = loadTodoOccurrenceCompletions(
    context.database,
    taskId,
    wantedId,
  ).map(({ completed_at, source }) => ({ completed_at, source }));
  return {
    task_id: Number(taskId),
    href: written.object.href,
    uid: written.object.uid,
    etag: written.object.etag,
    occurrence: occurrence ? publicTodoOccurrence(occurrence, completionHistory) : null,
  };
}

/**
 * Keep a native recurring VTODO on its original wire identity after the
 * local task UI completes one occurrence.
 *
 * The ordinary Yuvomi task recurrence chain creates a fresh local row for the
 * next occurrence.  That is correct for local tasks and provider mirrors, but
 * a native CalDAV collection has a client-visible UID and href that must stay
 * attached to the open master.  The completed row therefore becomes a local
 * history object, while the fresh follow-up inherits the existing snapshot,
 * UID, href and explicit exception projections.
 *
 * The caller already holds the task/status transaction.  No remote request is
 * made here; the next PROPFIND/REPORT sees the migrated snapshot atomically.
 */
export function handoffNativeTodoSeries(userId, originId, followupId) {
  const database = db.get();
  const origin = database.prepare('SELECT * FROM tasks WHERE id = ?').get(originId);
  const followup = database.prepare('SELECT * FROM tasks WHERE id = ?').get(followupId);
  if (!origin || !followup || origin.external_source !== 'caldav-server'
    || followup.recurrence_origin_id !== Number(originId)) return false;

  const snapshots = database.prepare(`
    SELECT *
      FROM caldav_server_objects
     WHERE entity_type = 'task' AND entity_id = ?
     ORDER BY id
  `).all(originId);
  if (!snapshots.length) return false;
  const infos = snapshots.map((snapshot) => ({
    snapshot,
    info: collectionInfo(database, userId, snapshot.collection_key),
  }));
  if (infos.some(({ info }) => !info || info.component !== 'VTODO')) return false;

  const oldUid = snapshots[0].uid;
  const taskListId = origin.task_list_id ?? null;
  database.prepare(`
    UPDATE tasks
       SET external_source = 'local',
           external_uid = NULL,
           external_account_id = NULL,
           external_object_url = NULL,
           external_rrule = NULL,
           seen_on_server = 0,
           outbound_dirty = 0,
           outbound_attempts = 0
     WHERE id = ?
  `).run(originId);
  database.prepare(`
    UPDATE tasks
       SET task_list_id = ?,
           external_source = 'caldav-server',
           external_uid = ?,
           external_account_id = NULL,
           external_object_url = NULL,
           external_rrule = NULL,
           seen_on_server = 0,
           outbound_dirty = 0,
           outbound_attempts = 0
     WHERE id = ?
  `).run(taskListId, oldUid, followupId);

  // Exception rows belong to the open master, not to the completed history
  // row.  The unique key makes this safe when an older database already has a
  // projection for the follow-up.
  database.prepare(`
    UPDATE OR REPLACE caldav_server_todo_occurrences
       SET task_id = ?
     WHERE task_id = ?
  `).run(followupId, originId);
  database.prepare(`
    INSERT OR IGNORE INTO caldav_server_todo_occurrence_completions
      (task_id, recurrence_id, completed_at, source)
    SELECT ?, recurrence_id, completed_at, source
      FROM caldav_server_todo_occurrence_completions
     WHERE task_id = ?
  `).run(followupId, originId);
  database.prepare(
    'DELETE FROM caldav_server_todo_occurrence_completions WHERE task_id = ?',
  ).run(originId);

  const freshFollowup = database.prepare('SELECT * FROM tasks WHERE id = ?').get(followupId);
  for (const { snapshot, info } of infos) {
    const source = {
      entityType: 'task',
      entityId: Number(followupId),
      href: snapshot.href,
      uid: snapshot.uid,
      parentUid: taskParentUid(database, freshFollowup, snapshot.collection_key),
      row: freshFollowup,
      overrides: [],
    };
    // Patch against the existing wire object while presenting the new entity
    // identity; otherwise patchSnapshot deliberately falls back to a canonical
    // rebuild and drops client-owned properties before the snapshot UPDATE.
    const raw = normalizeIcs(patchSnapshot(database, source, info, {
      ...snapshot,
      entity_id: followupId,
    }));
    const etag = etagFor(raw);
    database.prepare(`
      UPDATE caldav_server_objects
         SET entity_id = ?, uid = ?, raw_ics = ?, etag = ?, last_modified = ?
       WHERE collection_key = ? AND href = ?
    `).run(
      followupId, snapshot.uid, raw, etag, httpDate(), snapshot.collection_key, snapshot.href,
    );
    journal(database, snapshot.collection_key, snapshot.href, 'upsert', etag);
  }
  return true;
}

export function setCollectionMeta(userId, key, props = {}, { clientProfile = null } = {}) {
  caldavClientProfilePolicy(clientProfile);
  const database = db.get();
  const info = collectionInfo(database, userId, key);
  if (!info) throw new CaldavStoreError(404, 'CalDAV collection not found.', 'caldav_collection_not_found');
  assertCollectionOwner(database, userId, info);
  const before = {
    display_name: info.displayName,
    color: info.color ?? null,
  };
  const calendarId = calendarIdForKey(key);
  const taskListId = taskListIdForKey(key);
  if (!calendarId && !taskListId) return info;
  const hasDisplayName = Object.hasOwn(props, 'D:displayname') || Object.hasOwn(props, 'displayName');
  const hasColor = Object.hasOwn(props, 'ICAL:calendar-color')
    || Object.hasOwn(props, 'I:calendar-color') || Object.hasOwn(props, 'color');
  let displayName = null;
  let color = null;
  if (hasDisplayName) {
    const candidate = props['D:displayname'] ?? props.displayName;
    const result = validateCalendarName(candidate);
    if (result.error) throw new CaldavStoreError(400, result.error, result.reason || 'caldav_display_name_invalid');
    displayName = result.value;
  }
  if (calendarId && hasColor) {
    const candidate = props['ICAL:calendar-color'] ?? props['I:calendar-color'] ?? props.color;
    const result = validateCaldavCalendarColor(candidate);
    if (result.error) throw new CaldavStoreError(400, result.error, 'caldav_calendar_color_invalid');
    color = result.value;
  }
  if (taskListId) {
    if (displayName !== null) {
      database.prepare(`
        UPDATE task_lists
           SET name = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now')
         WHERE id = ? AND provider = 'local'
      `).run(displayName, taskListId);
    }
    const next = collectionInfo(database, userId, key);
    recordCollectionMetadataAudit(database, userId, before, next);
    return next;
  }
  if (displayName !== null || color !== null) {
    database.prepare(`
      UPDATE local_calendars
         SET name = COALESCE(?, name), color = COALESCE(?, color),
             updated_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now')
       WHERE id = ?
    `).run(displayName, color, calendarId);
  }
  const next = collectionInfo(database, userId, key);
  recordCollectionMetadataAudit(database, userId, before, next);
  return next;
}

function replaceSnapshotUids(raw, uid) {
  return normalizeIcs(raw).split('\r\n').map((line) => (
    /^UID(?:;[^:]*)?:/i.test(line)
      ? `${line.slice(0, line.indexOf(':') + 1)}${uid}`
      : line
  )).join('\r\n');
}

function nextSnapshotHref(database, collectionKey, snapshot) {
  const existing = database.prepare(
    'SELECT id FROM caldav_server_objects WHERE collection_key = ? AND href = ?'
  ).get(collectionKey, snapshot.href);
  if (!existing) return snapshot.href;

  const base = `${snapshot.entity_type === 'event' ? 'event' : 'task'}-${snapshot.entity_id}.ics`;
  let href = base;
  let suffix = 2;
  while (database.prepare(
    'SELECT 1 FROM caldav_server_objects WHERE collection_key = ? AND href = ?'
  ).get(collectionKey, href)) {
    href = `${base.replace(/\.ics$/, '')}-${suffix}.ics`;
    suffix += 1;
  }
  return href;
}

function nextSnapshotUid(database, collectionKey, snapshot) {
  const existing = database.prepare(
    'SELECT id FROM caldav_server_objects WHERE collection_key = ? AND uid = ?'
  ).get(collectionKey, snapshot.uid);
  if (!existing) return snapshot.uid;

  let uid = `${snapshot.uid}-moved-${snapshot.entity_id}`;
  let suffix = 2;
  while (database.prepare(
    'SELECT 1 FROM caldav_server_objects WHERE collection_key = ? AND uid = ?'
  ).get(collectionKey, uid)) {
    uid = `${snapshot.uid}-moved-${snapshot.entity_id}-${suffix}`;
    suffix += 1;
  }
  return uid;
}

function rehomeCalendarSnapshots(database, sourceKey, targetKey) {
  if (sourceKey === targetKey) return;
  const snapshots = database.prepare(
    'SELECT * FROM caldav_server_objects WHERE collection_key = ? ORDER BY id'
  ).all(sourceKey);
  for (const snapshot of snapshots) {
    const sameEntity = database.prepare(`
      SELECT id, href
        FROM caldav_server_objects
       WHERE collection_key = ? AND entity_type = ? AND entity_id = ?
    `).get(targetKey, snapshot.entity_type, snapshot.entity_id);
    if (sameEntity) {
      database.prepare('DELETE FROM caldav_server_objects WHERE id = ?').run(sameEntity.id);
      journal(database, targetKey, sameEntity.href, 'delete', null);
    }

    const href = nextSnapshotHref(database, targetKey, snapshot);
    const uid = nextSnapshotUid(database, targetKey, snapshot);
    const raw = uid === snapshot.uid ? snapshot.raw_ics : replaceSnapshotUids(snapshot.raw_ics, uid);
    const etag = etagFor(raw);
    database.prepare(`
      INSERT INTO caldav_server_objects
        (collection_key, href, entity_type, entity_id, uid, raw_ics, etag, last_modified)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      targetKey,
      href,
      snapshot.entity_type,
      snapshot.entity_id,
      uid,
      raw,
      etag,
      uid === snapshot.uid && href === snapshot.href ? snapshot.last_modified : httpDate(),
    );
    journal(database, targetKey, href, 'upsert', etag);
    database.prepare('DELETE FROM caldav_server_objects WHERE id = ?').run(snapshot.id);
  }
  database.prepare('DELETE FROM caldav_server_journal WHERE collection_key = ?').run(sourceKey);
}

function deleteCollectionSnapshots(database, key) {
  database.prepare('DELETE FROM caldav_server_objects WHERE collection_key = ?').run(key);
  database.prepare('DELETE FROM caldav_server_journal WHERE collection_key = ?').run(key);
}

function assertCollectionOwner(database, userId, info) {
  assertCollectionManager(database, userId, info);
}

/**
 * Delete a native collection using the same application semantics as the
 * existing calendar/task-list management routes. Radicale only delegates the
 * DAV request; it never deletes a collection in its own storage.
 */
export function deleteCollection(userId, key, { clientProfile = null } = {}) {
  caldavClientProfilePolicy(clientProfile);
  const database = db.get();
  const info = collectionInfo(database, userId, key);
  if (!info) throw new CaldavStoreError(404, 'CalDAV collection not found.', 'caldav_collection_not_found');
  assertCollectionOwner(database, userId, info);
  if (key === 'tasks:local') {
    throw new CaldavStoreError(403, 'The default task collection cannot be deleted.', 'caldav_collection_protected');
  }

  const calendarId = calendarIdForKey(key);
  const taskListId = taskListIdForKey(key);
  const path = collectionPathRow(database, key);
  const auditDetails = {
    display_name: info.displayName,
    color: info.color ?? null,
    created_by: info.createdBy == null ? null : Number(info.createdBy),
    created_via: path?.created_via ?? 'application',
  };
  return withTx(database, () => {
    if (calendarId) {
      const calendar = database.prepare(
        'SELECT id, is_default FROM local_calendars WHERE id = ?'
      ).get(calendarId);
      if (!calendar) throw new CaldavStoreError(404, 'CalDAV collection not found.', 'caldav_collection_not_found');
      if (calendar.is_default) {
        throw new CaldavStoreError(403, 'The default calendar cannot be deleted.', 'caldav_collection_protected');
      }
      const defaultCalendar = ensureDefaultCalendar(database);
      rehomeCalendarSnapshots(database, key, collectionKeyForCalendar(defaultCalendar.id));
      recordCollectionAudit(database, {
        actorUserId: userId,
        collectionId: path?.id ?? null,
        collectionHref: info.href,
        component: info.component,
        action: 'collection_deleted',
        details: auditDetails,
      });
      database.prepare('DELETE FROM local_calendars WHERE id = ?').run(calendarId);
      restoreInheritedImportColors(database);
      return { href: info.href };
    }

    if (taskListId) {
      const list = database.prepare(
        "SELECT id FROM task_lists WHERE id = ? AND provider = 'local'"
      ).get(taskListId);
      if (!list) throw new CaldavStoreError(404, 'CalDAV collection not found.', 'caldav_collection_not_found');
      const tasks = database.prepare(`
        WITH RECURSIVE task_tree(id) AS (
          SELECT id FROM tasks WHERE task_list_id = ?
          UNION
          SELECT child.id
            FROM tasks child
            JOIN task_tree parent ON parent.id = child.parent_task_id
        )
        SELECT id FROM tasks WHERE id IN (SELECT id FROM task_tree)
      `).all(taskListId);
      if (tasks.length) {
        const ids = tasks.map((task) => Number(task.id));
        const placeholders = ids.map(() => '?').join(', ');
        for (const id of ids) assertWritableOwner(database, userId, 'task', id, info);
        database.prepare(`
          DELETE FROM reminders
           WHERE entity_type = 'task' AND entity_id IN (${placeholders})
        `).run(...ids);
        database.prepare(`DELETE FROM tasks WHERE id IN (${placeholders})`).run(...ids);
      }
      recordCollectionAudit(database, {
        actorUserId: userId,
        collectionId: path?.id ?? null,
        collectionHref: info.href,
        component: info.component,
        action: 'collection_deleted',
        details: auditDetails,
      });
      database.prepare('DELETE FROM task_lists WHERE id = ?').run(taskListId);
      deleteCollectionSnapshots(database, key);
      return { href: info.href };
    }

    throw new CaldavStoreError(400, 'This CalDAV collection cannot be deleted.', 'caldav_collection_protected');
  });
}

export {
  CaldavStoreError,
  MAX_ICS_BYTES,
  collectionFromPath,
  collectionInfo,
  etagFor,
  normalizeIcs,
};
