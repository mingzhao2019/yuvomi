/**
 * Focused tests for the opt-in native CalDAV/VTODO server.
 *
 * These tests exercise the Node-owned side of the Radicale adapter.  The
 * protocol-engine round trip is kept in the focused manual/e2e check because
 * it requires the optional Python Radicale runtime; this suite still locks the
 * database, ETag and raw-ICS invariants without a network listener.
 */

process.env.SESSION_SECRET = process.env.SESSION_SECRET || 'test-secret';
process.env.DB_PATH = ':memory:';
process.env.TZ = 'Europe/Berlin';

import test, { before } from 'node:test';
import assert from 'node:assert/strict';

const dbmod = await import('../server/db.js');
const database = dbmod.get();
const store = await import('../server/services/caldav-server-store.js');
const { createCaldavStore } = await import('../server/services/caldav-dav-store.ts');
const davStore = createCaldavStore(database);
const auth = await import('../server/services/caldav-server-auth.js');
const profiles = await import('../server/services/caldav-client-profiles.js');
const {
  attachEventRDates,
  expandRecurringEvents,
  loadEventExceptions,
  occurrenceSlotOf,
} = await import('../server/services/calendar-events.js');
const { ensureDefaultCalendar } = await import('../server/services/local-calendars.js');
const { setTaskReminderOutboundDirty } = await import('../server/services/caldav-task-reminders.js');
const { hashPassword } = await import('../server/utils/password.js');

/** @type {number} */ let userId;
/** @type {number} */ let memberId;
/** @type {number} */ let calendarId;

before(async () => {
  const user = database.prepare(`
    INSERT INTO users (username, display_name, password_hash, role)
    VALUES ('caldav-admin', 'CalDAV Admin', 'unused', 'admin')
  `).run();
  userId = Number(user.lastInsertRowid);
  const member = database.prepare(`
    INSERT INTO users (username, display_name, password_hash, role)
    VALUES ('caldav-member', 'CalDAV Member', 'unused', 'member')
  `).run();
  memberId = Number(member.lastInsertRowid);
  calendarId = Number(ensureDefaultCalendar(database).id);
});

test('keeps client profiles versioned and observation-only', () => {
  const cases = [
    ['CalendarAgent/1.0', {}, 'apple'],
    ['', { 'x-client-name': 'Tasks.org' }, 'tasks-org'],
    ['DAVx5 Android', {}, 'davx5'],
    ['eM Client/9.2', {}, 'em-client'],
    ['TickTick/8.0', {}, 'dida'],
    ['Lark/7.0', {}, 'feishu'],
    ['Microsoft Outlook/16.0', {}, 'outlook'],
    ['Android CalDAV/1.0', {}, 'android'],
    ['Thunderbird/145.0', {}, 'thunderbird'],
    ['unknown-client', {}, 'generic'],
  ];
  for (const [userAgent, headers, expected] of cases) {
    assert.equal(profiles.detectCaldavClientProfile(userAgent, headers), expected, userAgent || expected);
  }
  assert.equal(profiles.caldavClientProfileInfo('apple').registryVersion, profiles.CALDAV_CLIENT_PROFILE_REGISTRY_VERSION);
  assert.deepEqual(profiles.caldavClientProfileInfo('apple').representationForks, []);
  assert.equal(auth.CALDAV_CLIENT_PROFILE_REGISTRY_VERSION, profiles.CALDAV_CLIENT_PROFILE_REGISTRY_VERSION);
});

test('normalizes the adapter profile context without enabling a semantic fork', () => {
  const apple = profiles.caldavClientProfileContext({
    id: 'apple',
    registryVersion: profiles.CALDAV_CLIENT_PROFILE_REGISTRY_VERSION,
  });
  const stale = profiles.caldavClientProfileContext('apple', 999);
  const unknown = profiles.caldavClientProfileContext('untrusted-client');
  const applePolicy = profiles.caldavClientProfilePolicy(apple);
  const genericPolicy = profiles.caldavClientProfilePolicy(unknown);

  assert.equal(apple.id, 'apple');
  assert.equal(apple.registryVersion, profiles.CALDAV_CLIENT_PROFILE_REGISTRY_VERSION);
  assert.equal(apple.profileVersionCompatible, true);
  assert.equal(stale.id, 'generic');
  assert.equal(stale.profileVersionCompatible, false);
  assert.equal(unknown.id, 'generic');
  assert.equal(applePolicy.preserveClientWireFields, true);
  assert.equal(applePolicy.preserveUnknownProperties, true);
  assert.deepEqual(applePolicy.representationForks, genericPolicy.representationForks);
  assert.equal(Object.isFrozen(applePolicy), true);
});

function calendarKey() {
  return `calendar:${calendarId}`;
}

function eventIcs({ summary = '团队会议', uid = 'event-1@test' } = {}) {
  return [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Client//Native CalDAV Test//EN',
    'BEGIN:VEVENT',
    `UID:${uid}`,
    'DTSTAMP:20261123T080000Z',
    'DTSTART:20261123T090000Z',
    'DTEND:20261123T100000Z',
    `SUMMARY:${summary}`,
    'DESCRIPTION:由客户端维护的说明',
    'LOCATION:会议室',
    'RRULE:FREQ=YEARLY;INTERVAL=2;BYMONTH=11;BYMONTHDAY=23',
    'X-CLIENT-PRIVATE:keep-me',
    'BEGIN:VALARM',
    'ACTION:DISPLAY',
    'DESCRIPTION:提醒',
    'TRIGGER:-PT15M',
    'END:VALARM',
    'END:VEVENT',
    'END:VCALENDAR',
  ].join('\r\n');
}

function todoIcs({ summary = '买牛奶', uid = 'todo-1@test', relatedTo = null } = {}) {
  return [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Client//Native CalDAV Test//EN',
    'BEGIN:VTODO',
    `UID:${uid}`,
    'DTSTAMP:20261123T080000Z',
    `SUMMARY:${summary}`,
    'DUE;TZID=Europe/Berlin:20261124T180000',
    'STATUS:NEEDS-ACTION',
    'PRIORITY:5',
    'CATEGORIES:家庭,采购',
    ...(relatedTo ? [`RELATED-TO:${relatedTo}`] : []),
    'X-APPLE-SORT-ORDER:42',
    'BEGIN:VALARM',
    'ACTION:DISPLAY',
    'DESCRIPTION:提醒',
    'TRIGGER:-PT30M',
    'END:VALARM',
    'END:VTODO',
    'END:VCALENDAR',
  ].join('\r\n');
}

function recurringTodoIcs({
  uid = 'todo-series@test',
  includeExceptions = true,
  rule = 'FREQ=WEEKLY;COUNT=4',
} = {}) {
  const master = [
    'BEGIN:VTODO',
    `UID:${uid}`,
    'DTSTAMP:20261123T080000Z',
    'SUMMARY:每周采购',
    'DUE:20261124T170000Z',
    `RRULE:${rule}`,
    ...(includeExceptions ? ['EXDATE:20261208T170000Z', 'RDATE:20261222T170000Z'] : []),
    'X-CLIENT-SERIES:keep-me',
    'END:VTODO',
  ];
  const override = [
    'BEGIN:VTODO',
    `UID:${uid}`,
    'DTSTAMP:20261123T080000Z',
    'RECURRENCE-ID:20261201T170000Z',
    'SUMMARY:改到周三采购',
    'DUE:20261202T180000Z',
    'STATUS:NEEDS-ACTION',
    'X-CLIENT-OVERRIDE:keep-me',
    'END:VTODO',
  ];
  return [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Client//VTODO Series Test//EN',
    ...master,
    ...(includeExceptions ? override : []),
    'END:VCALENDAR',
  ].join('\r\n');
}

function recurringTodoWithStartIcs({
  uid = 'todo-start-anchor@test',
  includeExceptions = false,
} = {}) {
  const master = [
    'BEGIN:VTODO',
    `UID:${uid}`,
    'DTSTAMP:20261123T080000Z',
    'DTSTART;TZID=Europe/Berlin:20261124T090000',
    'DUE;TZID=Europe/Berlin:20261124T170000',
    'SUMMARY:带开始时间的重复任务',
    'RRULE:FREQ=WEEKLY;COUNT=3',
    'STATUS:NEEDS-ACTION',
    'END:VTODO',
  ];
  const override = [
    'BEGIN:VTODO',
    `UID:${uid}`,
    'DTSTAMP:20261123T080000Z',
    'RECURRENCE-ID;TZID=Europe/Berlin:20261201T090000',
    'DTSTART;TZID=Europe/Berlin:20261201T110000',
    'DUE;TZID=Europe/Berlin:20261201T190000',
    'SUMMARY:调整开始和截止时间',
    'STATUS:NEEDS-ACTION',
    'END:VTODO',
  ];
  return [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Client//VTODO DTSTART Test//EN',
    ...master,
    ...(includeExceptions ? override : []),
    'END:VCALENDAR',
  ].join('\r\n');
}

function todoOverrideIcs({
  uid = 'todo-series@test',
  recurrenceId = '20261201T170000Z',
  summary = '单独更新的采购',
} = {}) {
  return [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Client//VTODO Partial Test//EN',
    'BEGIN:VTODO',
    `UID:${uid}`,
    'DTSTAMP:20261123T080000Z',
    `RECURRENCE-ID:${recurrenceId}`,
    `SUMMARY:${summary}`,
    'DUE:20261203T190000Z',
    'STATUS:NEEDS-ACTION',
    'X-CLIENT-PARTIAL:keep-me',
    'END:VTODO',
    'END:VCALENDAR',
  ].join('\r\n');
}

function seriesEventIcs({ uid = 'series-1@test', includeOverride = true } = {}) {
  const master = [
    'BEGIN:VEVENT',
    `UID:${uid}`,
    'DTSTAMP:20261123T080000Z',
    'DTSTART:20261123T090000Z',
    'DTEND:20261123T100000Z',
    'SUMMARY:每周例会',
    'RRULE:FREQ=WEEKLY;COUNT=4',
    'X-SERIES-CLIENT:keep-me',
    'END:VEVENT',
  ];
  const override = [
    'BEGIN:VEVENT',
    `UID:${uid}`,
    'DTSTAMP:20261123T080000Z',
    'RECURRENCE-ID:20261130T090000Z',
    'DTSTART:20261201T110000Z',
    'DTEND:20261201T120000Z',
    'SUMMARY:周二改期',
    'X-OVERRIDE-CLIENT:keep-me',
    'END:VEVENT',
  ];
  return [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Client//Series Test//EN',
    ...master,
    ...(includeOverride ? override : []),
    'END:VCALENDAR',
  ].join('\r\n');
}

function rdateEventIcs({
  uid = 'rdate-only@test',
  includeRdates = true,
  includeExdate = true,
  period = false,
  rrule = null,
} = {}) {
  return [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Client//RDATE Test//EN',
    'BEGIN:VEVENT',
    `UID:${uid}`,
    'DTSTAMP:20261123T080000Z',
    'DTSTART:20261123T090000Z',
    'DTEND:20261123T100000Z',
    'SUMMARY:显式日期集合',
    ...(rrule ? [`RRULE:${rrule}`] : []),
    ...(includeRdates
      ? [period
        ? 'RDATE;VALUE=PERIOD:20261129T090000Z/20261129T103000Z'
        : 'RDATE:20261125T090000Z,20261127T090000Z']
      : []),
    ...(includeExdate && !period ? ['EXDATE:20261127T090000Z'] : []),
    'END:VEVENT',
    'END:VCALENDAR',
  ].join('\r\n');
}

test('discovers local calendar and VTODO collections with the correct component', () => {
  const result = store.discover(userId, auth.principalForUser(userId), '/', '1');
  assert.equal(result.kind, 'root');
  assert.equal(result.children.length, 1);
  assert.equal(result.children[0].path, `/user-${userId}`);

  const principal = store.discover(userId, auth.principalForUser(userId), `/user-${userId}`, '1');
  assert.equal(principal.kind, 'principal');
  assert.equal(principal.children.find((child) => child.href === 'tasks')?.component, 'VTODO');
  assert.equal(principal.children.find((child) => child.href === `cal-${calendarId}`)?.component, 'VEVENT');
});

test('maps native collection visibility to Radicale rights without widening it', () => {
  const principal = auth.principalForUser(userId);
  assert.equal(store.permissionsForPath(userId, principal, '/'), 'R');
  assert.equal(store.permissionsForPath(userId, principal, `/${principal}/`), 'RW');
  assert.equal(store.permissionsForPath(userId, principal, `/${principal}/cal-${calendarId}/`), 'rw');
  assert.equal(
    store.permissionsForPath(userId, principal, `/${principal}/cal-${calendarId}/event.ics`),
    'rw',
  );
  assert.equal(store.permissionsForPath(userId, principal, `/${principal}/future-calendar/`), 'rw');
  assert.equal(store.permissionsForPath(userId, principal, '/other-user/cal-1/'), '');
});

test('lists native collections for the application management surface', () => {
  const rows = store.listCollectionMetadata(userId);
  const calendar = rows.find((row) => row.href === `cal-${calendarId}`);
  const reminders = rows.find((row) => row.href === 'tasks');
  assert.ok(calendar);
  assert.ok(reminders);
  assert.equal(calendar.component, 'VEVENT');
  assert.equal(reminders.component, 'VTODO');
  assert.equal(calendar.created_by, null);
  assert.equal(calendar.is_default, true);
  assert.equal(calendar.object_count, 0);
  assert.equal(reminders.object_count, 0);
  assert.equal(calendar.can_manage, true);
  assert.equal(reminders.can_manage, false);
  assert.throws(
    () => store.updateCollectionMetadata(userId, 'tasks', { display_name: '不应改名' }),
    (error) => error.status === 403 && error.code === 'caldav_collection_protected',
  );
  assert.equal(Object.hasOwn(calendar, 'key'), false);
});

test('keeps client-created collections read-only for other household members', () => {
  const principal = auth.principalForUser(userId);
  const calendar = store.createCollection(userId, principal, `/${principal}/owned-permission-calendar`, {
    tag: 'VCALENDAR',
    'D:displayname': '仅创建者可写',
    'C:supported-calendar-component-set': 'VEVENT',
  });
  const memberInfo = store.collectionInfo(database, memberId, calendar.info.key);
  assert.equal(memberInfo.readOnly, true);
  assert.equal(
    store.listCollectionMetadata(memberId).some((row) => row.href === 'owned-permission-calendar'),
    false,
  );
  assert.throws(
    () => store.setCollectionMeta(memberId, calendar.info.key, { 'D:displayname': '不应改名' }),
    (error) => error.status === 403 && error.code === 'caldav_collection_read_only',
  );
  assert.throws(
    () => store.writeObject(memberId, calendar.info.key, eventIcs({ uid: 'member-write@test' }), {
      href: 'member-write.ics',
      ifNoneMatch: '*',
    }),
    (error) => error.status === 403 && error.code === 'caldav_collection_read_only',
  );
  assert.throws(
    () => store.deleteCollection(memberId, calendar.info.key),
    (error) => error.status === 403 && error.code === 'caldav_collection_read_only',
  );
});

test('preserves visibility for application-created non-default calendars', () => {
  const inserted = database.prepare(`
    INSERT INTO local_calendars (name, color, is_default, sort_order, created_by)
    VALUES ('应用创建日历', '#123456', 0, 99, ?)
  `).run(userId);
  const applicationCalendarId = Number(inserted.lastInsertRowid);
  const href = `cal-${applicationCalendarId}`;
  database.prepare(`
    INSERT INTO caldav_server_collection_paths (href, calendar_id, created_by)
    VALUES (?, ?, ?)
  `).run(href, applicationCalendarId, userId);
  const key = `calendar:${applicationCalendarId}`;

  try {
    const memberInfo = store.collectionInfo(database, memberId, key);
    assert.equal(memberInfo.access, 'read');
    assert.equal(memberInfo.readOnly, true);
    assert.equal(
      store.listCollectionMetadata(memberId).some((row) => row.href === href),
      true,
    );
    assert.equal(
      store.discover(memberId, auth.principalForUser(memberId), `/${auth.principalForUser(memberId)}/${href}`, '0').kind,
      'collection',
    );
    assert.throws(
      () => store.getCollectionAccessByHref(userId, href),
      (error) => error.status === 403 && error.code === 'caldav_collection_protected',
    );
  } finally {
    store.deleteCollection(userId, key);
  }
});

test('supports explicit read and write grants for client-created collections', () => {
  const principal = auth.principalForUser(userId);
  const calendar = store.createCollection(userId, principal, `/${principal}/shared-permission-calendar`, {
    tag: 'VCALENDAR',
    'D:displayname': '成员共享日历',
    'C:supported-calendar-component-set': 'VEVENT',
  });
  const ownedEvent = store.writeObject(userId, calendar.info.key, eventIcs({
    uid: 'shared-permission-owner@test',
    summary: '只读共享事件',
  }), {
    href: 'shared-permission-owner.ics',
    ifNoneMatch: '*',
  });

  assert.deepEqual(
    store.getCollectionAccessByHref(userId, 'shared-permission-calendar').grants,
    [],
  );
  const readGrant = store.replaceCollectionAccessByHref(userId, 'shared-permission-calendar', [
    { user_id: memberId, access: 'read' },
  ]);
  assert.deepEqual(readGrant.grants.map(({ user_id, access }) => ({ user_id, access })), [
    { user_id: memberId, access: 'read' },
  ]);
  const readMetadata = store.listCollectionMetadata(memberId)
    .find((row) => row.href === 'shared-permission-calendar');
  assert.equal(readMetadata.access, 'read');
  assert.equal(readMetadata.read_only, true);
  assert.equal(readMetadata.can_manage, false);
  assert.equal(
    store.permissionsForPath(
      memberId,
      auth.principalForUser(memberId),
      `/${auth.principalForUser(memberId)}/shared-permission-calendar/`,
    ),
    'r',
  );
  assert.equal(
    store.getObject(memberId, calendar.info.key, ownedEvent.object.href).object.uid,
    'shared-permission-owner@test',
  );
  assert.throws(
    () => store.writeObject(memberId, calendar.info.key, eventIcs({ uid: 'shared-permission-read@test' }), {
      href: 'shared-permission-read.ics',
      ifNoneMatch: '*',
    }),
    (error) => error.status === 403 && error.code === 'caldav_collection_read_only',
  );
  assert.throws(
    () => store.getCollectionAccessByHref(memberId, 'shared-permission-calendar'),
    (error) => error.status === 403 && error.code === 'caldav_collection_read_only',
  );

  store.replaceCollectionAccessByHref(userId, 'shared-permission-calendar', [
    { user_id: memberId, access: 'write' },
  ]);
  const writeMetadata = store.listCollectionMetadata(memberId)
    .find((row) => row.href === 'shared-permission-calendar');
  assert.equal(writeMetadata.access, 'write');
  assert.equal(writeMetadata.read_only, false);
  assert.equal(
    store.permissionsForPath(
      memberId,
      auth.principalForUser(memberId),
      `/${auth.principalForUser(memberId)}/shared-permission-calendar/`,
    ),
    'rw',
  );
  const memberEvent = store.writeObject(memberId, calendar.info.key, eventIcs({
    uid: 'shared-permission-member@test',
    summary: '成员可写事件',
  }), {
    href: 'shared-permission-member.ics',
    ifNoneMatch: '*',
  });
  assert.equal(memberEvent.object.uid, 'shared-permission-member@test');

  assert.throws(
    () => store.replaceCollectionAccessByHref(userId, 'shared-permission-calendar', [
      { user_id: 999999, access: 'read' },
    ]),
    (error) => error.status === 400 && error.code === 'caldav_collection_member_invalid',
  );
  assert.throws(
    () => store.replaceCollectionAccessByHref(userId, 'shared-permission-calendar', [
      { user_id: userId, access: 'read' },
    ]),
    (error) => error.status === 400 && error.code === 'caldav_collection_owner_grant',
  );
  assert.throws(
    () => store.getCollectionAccessByHref(userId, `cal-${calendarId}`),
    (error) => error.status === 403 && error.code === 'caldav_collection_protected',
  );

  store.replaceCollectionAccessByHref(userId, 'shared-permission-calendar', []);
  assert.equal(
    store.listCollectionMetadata(memberId).some((row) => row.href === 'shared-permission-calendar'),
    false,
  );
  assert.throws(
    () => store.listObjects(memberId, calendar.info.key),
    (error) => error.status === 404 && error.code === 'caldav_collection_not_found',
  );
});

test('audits native collection administration without retaining object content', () => {
  const principal = auth.principalForUser(userId);
  const href = 'audited-calendar';
  const calendar = store.createCollection(userId, principal, `/${principal}/${href}`, {
    tag: 'VCALENDAR',
    'D:displayname': '审计日历',
    'C:supported-calendar-component-set': 'VEVENT',
  });
  store.updateCollectionMetadata(userId, href, {
    component: 'VEVENT',
    display_name: '审计日历（改名）',
    color: '#123456',
  });
  store.replaceCollectionAccessByHref(userId, href, [
    { user_id: memberId, access: 'read' },
  ]);

  const beforeDelete = store.listCollectionAudit(userId, { limit: 200 }).items
    .filter((entry) => entry.collection_href === href);
  assert.deepEqual(
    beforeDelete.map((entry) => entry.action),
    ['collection_access_replaced', 'collection_metadata_updated', 'collection_created'],
  );
  const accessAudit = beforeDelete.find((entry) => entry.action === 'collection_access_replaced');
  assert.deepEqual(accessAudit.details, {
    before_grants: [],
    grants: [{ user_id: memberId, access: 'read' }],
  });
  assert.equal(JSON.stringify(beforeDelete).includes('Authorization'), false);
  assert.equal(JSON.stringify(beforeDelete).includes('BEGIN:VCALENDAR'), false);

  assert.throws(
    () => store.listCollectionAudit(memberId),
    (error) => error.status === 403 && error.code === 'admin_required',
  );

  store.deleteCollection(userId, calendar.info.key);
  const afterDelete = store.listCollectionAudit(userId, { limit: 200 }).items
    .find((entry) => entry.collection_href === href && entry.action === 'collection_deleted');
  assert.ok(afterDelete);
  assert.equal(afterDelete.collection_id, null);
  assert.equal(afterDelete.details.display_name, '审计日历（改名）');
});

test('uses Yuvomi shared-write permissions for the default collections', () => {
  const sharedEvent = store.writeObject(userId, calendarKey(), eventIcs({
    uid: 'shared-default-event@test',
    summary: '管理员创建的共享事件',
  }), {
    href: 'shared-default-event.ics',
    ifNoneMatch: '*',
  });
  const memberEvent = store.getObject(memberId, calendarKey(), sharedEvent.object.href).object;
  assert.equal(
    store.permissionsForPath(
      memberId,
      auth.principalForUser(memberId),
      `/${auth.principalForUser(memberId)}/cal-${calendarId}/${memberEvent.href}`,
    ),
    'rw',
  );
  const updatedEvent = store.writeObject(memberId, calendarKey(), eventIcs({
    uid: 'shared-default-event@test',
    summary: '成员更新的共享事件',
  }), {
    href: memberEvent.href,
    ifMatch: memberEvent.etag,
  });
  assert.match(updatedEvent.object.raw_ics, /SUMMARY:成员更新的共享事件/);

  database.prepare(`
    INSERT INTO access_permissions
      (subject_type, subject_id, resource_type, resource_key, access)
    VALUES ('user', ?, 'capability', 'calendar_edit_others', 'none')
    ON CONFLICT(subject_type, subject_id, resource_type, resource_key)
    DO UPDATE SET access = excluded.access
  `).run(String(memberId));
  try {
    const protectedEvent = store.writeObject(userId, calendarKey(), eventIcs({
      uid: 'shared-default-event-protected@test',
      summary: '权限保护事件',
    }), {
      href: 'shared-default-event-protected.ics',
      ifNoneMatch: '*',
    });
    const visibleProtected = store.getObject(memberId, calendarKey(), protectedEvent.object.href).object;
    assert.equal(
      store.permissionsForPath(
        memberId,
        auth.principalForUser(memberId),
        `/${auth.principalForUser(memberId)}/cal-${calendarId}/${visibleProtected.href}`,
      ),
      'r',
    );
    assert.throws(
      () => store.writeObject(memberId, calendarKey(), eventIcs({
        uid: 'shared-default-event-protected@test',
        summary: '不应更新',
      }), {
        href: visibleProtected.href,
        ifMatch: visibleProtected.etag,
      }),
      (error) => error.status === 403 && error.code === 'caldav_object_read_only',
    );
  } finally {
    database.prepare(`
      DELETE FROM access_permissions
       WHERE subject_type = 'user' AND subject_id = ?
         AND resource_type = 'capability' AND resource_key = 'calendar_edit_others'
    `).run(String(memberId));
  }

  const sharedTask = store.writeObject(userId, 'tasks:local', todoIcs({
    uid: 'shared-default-task@test',
    summary: '管理员创建的共享提醒',
  }), {
    href: 'shared-default-task.ics',
    ifNoneMatch: '*',
  });
  const memberTask = store.getObject(memberId, 'tasks:local', sharedTask.object.href).object;
  const updatedTask = store.writeObject(memberId, 'tasks:local', todoIcs({
    uid: 'shared-default-task@test',
    summary: '成员更新的共享提醒',
  }), {
    href: memberTask.href,
    ifMatch: memberTask.etag,
  });
  assert.match(updatedTask.object.raw_ics, /SUMMARY:成员更新的共享提醒/);

  database.prepare('UPDATE tasks SET locked = 1 WHERE id = ?').run(sharedTask.object.entity_id);
  const lockedTask = store.getObject(memberId, 'tasks:local', sharedTask.object.href).object;
  assert.equal(
    store.permissionsForPath(
      memberId,
      auth.principalForUser(memberId),
      `/${auth.principalForUser(memberId)}/tasks/${lockedTask.href}`,
    ),
    'r',
  );
  assert.throws(
    () => store.writeObject(memberId, 'tasks:local', todoIcs({
      uid: 'shared-default-task@test',
      summary: '不应更新锁定提醒',
    }), {
      href: lockedTask.href,
      ifMatch: lockedTask.etag,
    }),
    (error) => error.status === 403 && error.code === 'caldav_object_read_only',
  );
});

test('creates client-requested VEVENT and VTODO collections without exposing database ids', () => {
  const principal = auth.principalForUser(userId);
  const calendar = store.createCollection(userId, principal, `/${principal}/phone-calendar/`, {
    tag: 'VCALENDAR',
    'D:displayname': '手机日历',
    'C:supported-calendar-component-set': 'VEVENT',
    'ICAL:calendar-color': '#102030FF',
  });
  assert.equal(calendar.info.href, 'phone-calendar');
  assert.equal(calendar.info.component, 'VEVENT');
  assert.equal(calendar.info.displayName, '手机日历');
  assert.equal(calendar.info.color, '#102030');
  assert.equal(store.collectionKeyForHref(userId, 'phone-calendar', 'VEVENT'), calendar.info.key);
  assert.equal(
    store.updateCollectionMetadata(userId, 'phone-calendar', {
      component: 'VEVENT',
      display_name: '手机日历（本地别名）',
      'ICAL:calendar-color': '#203040',
    }).display_name,
    '手机日历（本地别名）',
  );
  assert.throws(
    () => store.collectionKeyForHref(userId, 'phone-calendar', 'VTODO'),
    (error) => error.status === 404 && error.code === 'caldav_collection_not_found',
  );
  assert.equal(store.discover(userId, principal, `/${principal}/phone-calendar`, '0').kind, 'collection');

  const taskCollection = store.createCollection(userId, principal, `/${principal}/phone-reminders`, {
    tag: 'VCALENDAR',
    'D:displayname': '手机提醒',
    'C:supported-calendar-component-set': 'VTODO',
  });
  assert.equal(taskCollection.info.href, 'phone-reminders');
  assert.equal(taskCollection.info.component, 'VTODO');
  assert.throws(
    () => store.updateCollectionMetadata(userId, 'phone-reminders', {
      component: 'VTODO',
      color: '#203040',
    }),
    (error) => error.status === 400 && error.code === 'caldav_collection_color_unsupported',
  );
  const task = store.writeObject(userId, taskCollection.info.key, todoIcs({
    uid: 'phone-reminder@test',
    summary: '手机创建的提醒',
  }), { href: 'phone-reminder.ics', ifNoneMatch: '*' });
  assert.equal(
    database.prepare('SELECT task_list_id FROM tasks WHERE id = ?').get(task.object.entity_id).task_list_id,
    taskCollection.info.taskListId,
  );
  assert.equal(store.listObjects(userId, taskCollection.info.key).objects.length, 1);
  assert.equal(
    store.listObjects(userId, 'tasks:local').objects.some((object) => object.uid === 'phone-reminder@test'),
    false,
  );
  assert.equal(
    store.setCollectionMeta(userId, taskCollection.info.key, { 'D:displayname': '手机提醒（改名）' }).displayName,
    '手机提醒（改名）',
  );
  assert.throws(
    () => store.createCollection(userId, principal, `/${principal}/phone-reminders`, {
      'C:supported-calendar-component-set': 'VTODO',
    }),
    (error) => error.status === 409 && error.code === 'caldav_collection_exists',
  );
  assert.throws(
    () => store.createCollection(userId, principal, `/${principal}/mixed`, {
      'C:supported-calendar-component-set': 'VEVENT,VTODO',
    }),
    (error) => error.status === 400 && error.code === 'caldav_invalid_component_set',
  );
});

test('moves native VEVENTs and VTODOs between compatible collections', () => {
  const principal = auth.principalForUser(userId);
  const targetCalendar = store.createCollection(userId, principal, `/${principal}/move-calendar`, {
    tag: 'VCALENDAR',
    'D:displayname': '移动目标日历',
    'C:supported-calendar-component-set': 'VEVENT',
  });
  const targetReminders = store.createCollection(userId, principal, `/${principal}/move-reminders`, {
    tag: 'VCALENDAR',
    'D:displayname': '移动目标提醒',
    'C:supported-calendar-component-set': 'VTODO',
  });

  const event = store.writeObject(userId, calendarKey(), eventIcs({
    uid: 'move-event@test',
    summary: '待移动事件',
  }), { href: 'move-event.ics', ifNoneMatch: '*' });
  const movedEvent = store.moveObject(
    userId,
    calendarKey(),
    event.object.href,
    targetCalendar.info.key,
    'renamed-event.ics',
    { ifMatch: event.object.etag },
  );
  assert.equal(movedEvent.object.href, 'renamed-event.ics');
  assert.equal(movedEvent.object.uid, event.object.uid);
  assert.equal(movedEvent.object.entity_id, event.object.entity_id);
  assert.throws(
    () => store.getObject(userId, calendarKey(), event.object.href),
    (error) => error.status === 404,
  );
  assert.equal(
    database.prepare('SELECT local_calendar_id FROM calendar_events WHERE id = ?')
      .get(event.object.entity_id).local_calendar_id,
    targetCalendar.info.calendarId,
  );
  assert.equal(
    database.prepare("SELECT COUNT(*) AS count FROM caldav_server_objects WHERE entity_type = 'event' AND entity_id = ?")
      .get(event.object.entity_id).count,
    1,
  );
  const renamedEvent = store.moveObject(
    userId,
    targetCalendar.info.key,
    movedEvent.object.href,
    targetCalendar.info.key,
    'renamed-event-again.ics',
    { ifMatch: movedEvent.object.etag },
  );
  assert.equal(renamedEvent.object.href, 'renamed-event-again.ics');
  assert.equal(
    store.getObject(userId, targetCalendar.info.key, 'renamed-event-again.ics').object.uid,
    event.object.uid,
  );
  assert.throws(
    () => store.getObject(userId, targetCalendar.info.key, movedEvent.object.href),
    (error) => error.status === 404,
  );
  assert.throws(
    () => store.moveObject(
      userId,
      targetCalendar.info.key,
      renamedEvent.object.href,
      targetReminders.info.key,
      'wrong-component.ics',
      { ifMatch: renamedEvent.object.etag },
    ),
    (error) => error.status === 403 && error.code === 'caldav_component_mismatch',
  );

  const overwriteSource = store.writeObject(userId, calendarKey(), eventIcs({
    uid: 'overwrite-event@test',
    summary: '移动后的事件',
  }), { href: 'overwrite-source.ics', ifNoneMatch: '*' });
  const overwriteTarget = store.writeObject(userId, targetCalendar.info.key, eventIcs({
    uid: 'overwrite-event@test',
    summary: '即将被覆盖的事件',
  }), { href: 'overwrite-target.ics', ifNoneMatch: '*' });
  const overwritten = store.moveObject(
    userId,
    calendarKey(),
    overwriteSource.object.href,
    targetCalendar.info.key,
    overwriteTarget.object.href,
    { ifMatch: overwriteSource.object.etag },
  );
  assert.equal(overwritten.object.entity_id, overwriteSource.object.entity_id);
  assert.equal(
    database.prepare('SELECT 1 FROM calendar_events WHERE id = ?').get(overwriteTarget.object.entity_id),
    undefined,
  );
  assert.equal(
    store.getObject(userId, targetCalendar.info.key, overwriteTarget.object.href).object.entity_id,
    overwriteSource.object.entity_id,
  );

  const task = store.writeObject(userId, 'tasks:local', todoIcs({
    uid: 'move-task@test',
    summary: '待移动提醒',
  }), { href: 'move-task.ics', ifNoneMatch: '*' });
  const movedTask = store.moveObject(
    userId,
    'tasks:local',
    task.object.href,
    targetReminders.info.key,
    'renamed-task.ics',
    { ifMatch: task.object.etag },
  );
  assert.equal(movedTask.object.href, 'renamed-task.ics');
  assert.equal(movedTask.object.uid, task.object.uid);
  assert.equal(movedTask.object.entity_id, task.object.entity_id);
  assert.equal(
    database.prepare('SELECT task_list_id FROM tasks WHERE id = ?').get(task.object.entity_id).task_list_id,
    targetReminders.info.taskListId,
  );
  assert.equal(
    store.getObject(userId, targetReminders.info.key, 'renamed-task.ics').object.uid,
    task.object.uid,
  );
  assert.throws(
    () => store.moveObject(
      userId,
      targetReminders.info.key,
      'renamed-task.ics',
      'tasks:local',
      'stale-task.ics',
      { ifMatch: '"stale-etag"' },
    ),
    (error) => error.status === 412 && error.code === 'caldav_etag_mismatch',
  );
});

test('deletes native collections while protecting defaults and preserving calendar deletion semantics', () => {
  const principal = auth.principalForUser(userId);
  const calendar = store.createCollection(userId, principal, `/${principal}/deletable-calendar`, {
    tag: 'VCALENDAR',
    'D:displayname': '待删除日历',
    'C:supported-calendar-component-set': 'VEVENT',
  });
  const event = store.writeObject(userId, calendar.info.key, eventIcs({
    uid: 'deletable-event@test',
    summary: '删除日历后仍保留的本地事件',
  }), { href: 'deletable-event.ics', ifNoneMatch: '*' });

  assert.equal(store.deleteCollection(userId, calendar.info.key).href, 'deletable-calendar');
  assert.equal(
    database.prepare('SELECT 1 FROM local_calendars WHERE id = ?').get(calendar.info.calendarId),
    undefined,
  );
  assert.equal(
    database.prepare('SELECT 1 FROM caldav_server_collection_paths WHERE calendar_id = ?')
      .get(calendar.info.calendarId),
    undefined,
  );
  assert.equal(
    database.prepare('SELECT 1 FROM caldav_server_objects WHERE collection_key = ?')
      .get(calendar.info.key),
    undefined,
  );
  assert.equal(
    database.prepare('SELECT local_calendar_id FROM calendar_events WHERE id = ?').get(event.object.entity_id)
      .local_calendar_id,
    null,
  );
  assert.equal(store.listObjects(userId, calendarKey()).objects.some((object) => object.uid === 'deletable-event@test'), true);

  const taskCollection = store.createCollection(userId, principal, `/${principal}/deletable-reminders`, {
    tag: 'VCALENDAR',
    'D:displayname': '待删除提醒',
    'C:supported-calendar-component-set': 'VTODO',
  });
  const task = store.writeObject(userId, taskCollection.info.key, todoIcs({
    uid: 'deletable-reminder@test',
    summary: '删除提醒列表后清理的任务',
  }), { href: 'deletable-reminder.ics', ifNoneMatch: '*' });
  const taskListId = taskCollection.info.taskListId;
  assert.equal(
    store.deleteCollectionByHref(userId, 'deletable-reminders', 'VTODO').href,
    'deletable-reminders',
  );
  assert.equal(database.prepare('SELECT 1 FROM task_lists WHERE id = ?').get(taskListId), undefined);
  assert.equal(database.prepare('SELECT 1 FROM tasks WHERE id = ?').get(task.object.entity_id), undefined);
  assert.equal(
    database.prepare('SELECT 1 FROM caldav_server_collection_paths WHERE task_list_id = ?').get(taskListId),
    undefined,
  );
  assert.equal(
    database.prepare('SELECT 1 FROM caldav_server_objects WHERE collection_key = ?')
      .get(taskCollection.info.key),
    undefined,
  );

  assert.throws(
    () => store.deleteCollection(userId, calendarKey()),
    (error) => error.status === 403 && error.code === 'caldav_collection_protected',
  );
  assert.throws(
    () => store.deleteCollection(userId, 'tasks:local'),
    (error) => error.status === 403 && error.code === 'caldav_collection_protected',
  );
});

test('writes events, preserves unknown properties, and enforces ETag compare-and-swap', () => {
  const key = calendarKey();
  const first = store.writeObject(userId, key, eventIcs(), {
    href: 'from-client.ics',
    ifNoneMatch: '*',
  });
  assert.equal(first.object.href, 'from-client.ics');
  assert.match(first.object.raw_ics, /X-CLIENT-PRIVATE:keep-me/);
  assert.match(first.object.raw_ics, /BEGIN:VALARM/);
  assert.equal(first.object.etag, store.etagFor(first.object.raw_ics));

  const fetched = store.getObject(userId, key, 'from-client.ics').object;
  assert.equal(fetched.etag, first.object.etag);
  assert.match(fetched.raw_ics, /X-CLIENT-PRIVATE:keep-me/);

  assert.throws(
    () => store.writeObject(userId, key, eventIcs({ summary: '已被覆盖' }), {
      href: 'from-client.ics',
      ifMatch: '"stale"',
    }),
    (error) => error.status === 412 && error.code === 'caldav_etag_mismatch',
  );

  const updated = store.writeObject(userId, key, eventIcs({ summary: '已更新' }), {
    href: 'from-client.ics',
    ifMatch: first.object.etag,
  });
  assert.match(updated.object.raw_ics, /SUMMARY:已更新/);
  assert.match(updated.object.raw_ics, /X-CLIENT-PRIVATE:keep-me/);
  assert.notEqual(updated.object.etag, first.object.etag);

  const row = database.prepare(
    'SELECT title, recurrence_rule, local_calendar_id FROM calendar_events WHERE id = ?',
  ).get(updated.object.entity_id);
  assert.deepEqual(
    { title: row.title, recurrence_rule: row.recurrence_rule, local_calendar_id: row.local_calendar_id },
    {
      title: '已更新',
      recurrence_rule: 'RRULE:FREQ=YEARLY;INTERVAL=2;BYMONTH=11;BYMONTHDAY=23',
      local_calendar_id: calendarId,
    },
  );
});

test('writes and reads a VEVENT master with RECURRENCE-ID overrides as one object', () => {
  const key = calendarKey();
  const result = store.writeObject(userId, key, seriesEventIcs(), {
    href: 'series.ics',
    ifNoneMatch: '*',
  });
  assert.equal((result.object.raw_ics.match(/^BEGIN:VEVENT$/gm) || []).length, 2);
  assert.match(result.object.raw_ics, /X-SERIES-CLIENT:keep-me/);
  assert.match(result.object.raw_ics, /X-OVERRIDE-CLIENT:keep-me/);
  assert.match(result.object.raw_ics, /RECURRENCE-ID:20261130T090000Z/);

  const rows = database.prepare(`
    SELECT id, recurrence_parent_id, recurrence_id, title, start_datetime
      FROM calendar_events
     WHERE id = ? OR recurrence_parent_id = ?
     ORDER BY recurrence_parent_id IS NOT NULL, id
  `).all(result.object.entity_id, result.object.entity_id);
  assert.equal(rows.length, 2);
  assert.equal(rows[1].recurrence_parent_id, rows[0].id);
  assert.equal(rows[1].recurrence_id, '2026-11-30T09:00:00Z');
  assert.equal(rows[1].title, '周二改期');

  const fetched = store.getObject(userId, key, 'series.ics').object;
  assert.equal(fetched.etag, result.object.etag);
  assert.equal((fetched.raw_ics.match(/^BEGIN:VEVENT$/gm) || []).length, 2);
  assert.match(fetched.raw_ics, /SUMMARY:周二改期/);

  const collapsed = store.writeObject(userId, key, seriesEventIcs({ includeOverride: false }), {
    href: 'series.ics',
    ifMatch: result.object.etag,
  });
  assert.equal((collapsed.object.raw_ics.match(/^BEGIN:VEVENT$/gm) || []).length, 1);
  assert.equal(
    database.prepare('SELECT COUNT(*) AS count FROM calendar_events WHERE recurrence_parent_id = ?')
      .get(result.object.entity_id).count,
    0,
  );
});

test('persists, expands, and removes native VEVENT RDATE members', () => {
  const key = calendarKey();
  const created = store.writeObject(userId, key, rdateEventIcs(), {
    href: 'rdate-only.ics',
    ifNoneMatch: '*',
  });
  const row = database.prepare('SELECT * FROM calendar_events WHERE id = ?').get(created.object.entity_id);
  const rdates = database.prepare(`
    SELECT recurrence_id, end_datetime, raw_value, is_period
      FROM calendar_event_rdates WHERE event_id = ? ORDER BY recurrence_id
  `).all(row.id);
  assert.deepEqual(rdates, [
    {
      recurrence_id: '2026-11-25T09:00:00Z',
      end_datetime: null,
      raw_value: '20261125T090000Z',
      is_period: 0,
    },
    {
      recurrence_id: '2026-11-27T09:00:00Z',
      end_datetime: null,
      raw_value: '20261127T090000Z',
      is_period: 0,
    },
  ]);
  assert.match(created.object.raw_ics, /RDATE:20261125T090000Z/);
  assert.match(created.object.raw_ics, /RDATE:20261127T090000Z/);

  const hydrated = attachEventRDates(database, [row])[0];
  const exceptions = loadEventExceptions(database, [row.id]);
  const occurrences = expandRecurringEvents(
    [hydrated],
    '2026-11-23',
    '2026-11-30',
    exceptions,
    { includeRecurrenceIdentity: true, householdZone: 'Europe/Berlin', windowZone: 'Europe/Berlin' },
  );
  assert.deepEqual(
    occurrences.map((event) => occurrenceSlotOf(event)?.key),
    ['2026-11-23T09:00:00Z', '2026-11-25T09:00:00Z'],
  );

  const period = store.writeObject(userId, key, rdateEventIcs({
    uid: 'rdate-period@test',
    includeExdate: false,
    period: true,
  }), {
    href: 'rdate-period.ics',
    ifNoneMatch: '*',
  });
  assert.deepEqual(
    database.prepare(`
      SELECT recurrence_id, end_datetime, is_period
        FROM calendar_event_rdates WHERE event_id = ?
    `).get(period.object.entity_id),
    {
      recurrence_id: '2026-11-29T09:00:00Z',
      end_datetime: '2026-11-29T10:30:00Z',
      is_period: 1,
    },
  );
  assert.match(period.object.raw_ics, /RDATE;VALUE=PERIOD:20261129T090000Z\/20261129T103000Z/);

  const updated = store.writeObject(userId, key, rdateEventIcs({
    includeRdates: false,
    includeExdate: false,
  }), {
    href: 'rdate-only.ics',
    ifMatch: created.object.etag,
  });
  assert.equal(
    database.prepare('SELECT COUNT(*) AS count FROM calendar_event_rdates WHERE event_id = ?')
      .get(created.object.entity_id).count,
    0,
  );
  assert.doesNotMatch(updated.object.raw_ics, /^RDATE.*$/m);
});

test('unites RRULE and RDATE members before applying EXDATE', () => {
  const key = calendarKey();
  const result = store.writeObject(userId, key, rdateEventIcs({
    uid: 'rdate-union@test',
    rrule: 'FREQ=DAILY;COUNT=2',
  }), {
    href: 'rdate-union.ics',
    ifNoneMatch: '*',
  });
  const master = attachEventRDates(database, [database.prepare(
    'SELECT * FROM calendar_events WHERE id = ?',
  ).get(result.object.entity_id)])[0];
  const exceptions = loadEventExceptions(database, [master.id]);
  const occurrences = expandRecurringEvents(
    [master],
    '2026-11-23',
    '2026-11-30',
    exceptions,
    { includeRecurrenceIdentity: true, householdZone: 'Europe/Berlin', windowZone: 'Europe/Berlin' },
  );
  assert.deepEqual(
    occurrences.map((event) => occurrenceSlotOf(event)?.key),
    ['2026-11-23T09:00:00Z', '2026-11-24T09:00:00Z', '2026-11-25T09:00:00Z'],
  );
});

test('writes VTODOs as local tasks and keeps client-specific properties', () => {
  const result = store.writeObject(userId, 'tasks:local', todoIcs(), {
    href: 'reminder.ics',
    ifNoneMatch: '*',
  });
  assert.equal(result.object.href, 'reminder.ics');
  assert.match(result.object.raw_ics, /X-APPLE-SORT-ORDER:42/);
  // Non-recurring VTODOs use the same UTC wire representation as Yuvomi's
  // existing CalDAV client; the local wall-clock value is retained in SQL.
  assert.match(result.object.raw_ics, /DUE:20261124T170000Z/);

  const row = database.prepare(`
    SELECT title, due_date, due_time, external_source, external_uid, recurrence_rule
      FROM tasks WHERE id = ?
  `).get(result.object.entity_id);
  assert.deepEqual(
    {
      title: row.title,
      due_date: row.due_date,
      due_time: row.due_time,
      external_source: row.external_source,
      external_uid: row.external_uid,
      recurrence_rule: row.recurrence_rule,
    },
    {
      title: '买牛奶',
      due_date: '2026-11-24',
      due_time: '18:00',
      external_source: 'caldav-server',
      external_uid: 'todo-1@test',
      recurrence_rule: null,
    },
  );
  assert.equal(
    database.prepare(`
      SELECT remind_at FROM reminders
       WHERE entity_type = 'task' AND entity_id = ? AND created_by = ?
    `).get(result.object.entity_id, userId).remind_at,
    '2026-11-24T16:30:00',
    'a relative DISPLAY alarm becomes the same absolute local reminder instant',
  );
});

test('local native reminder edits rebuild DISPLAY alarms without losing provider alarms', () => {
  const raw = todoIcs({ uid: 'todo-local-reminder-edit@test' }).replace(
    'END:VALARM\r\nEND:VTODO',
    [
      'END:VALARM',
      'BEGIN:VALARM',
      'ACTION:EMAIL',
      'ATTENDEE:mailto:alerts@example.test',
      'TRIGGER:-PT5M',
      'END:VALARM',
      'END:VTODO',
    ].join('\r\n'),
  );
  const created = store.writeObject(userId, 'tasks:local', raw, {
    href: 'todo-local-reminder-edit.ics',
    ifNoneMatch: '*',
  });

  database.prepare(`
    DELETE FROM reminders
     WHERE entity_type = 'task' AND entity_id = ? AND created_by = ?
  `).run(created.object.entity_id, userId);
  database.prepare(`
    INSERT INTO reminders (entity_type, entity_id, remind_at, created_by)
    VALUES ('task', ?, '2026-11-24T15:00:00', ?)
  `).run(created.object.entity_id, userId);
  setTaskReminderOutboundDirty(database, created.object.entity_id, true);

  const fetched = store.getObject(userId, 'tasks:local', 'todo-local-reminder-edit.ics').object;
  assert.match(fetched.raw_ics, /TRIGGER;VALUE=DATE-TIME:20261124T150000Z/);
  assert.match(fetched.raw_ics, /ACTION:EMAIL/);
});

test('maps VTODO DTSTART to the local task start date without rewriting its wire time', () => {
  const raw = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Client//Native CalDAV Test//EN',
    'BEGIN:VTODO',
    'UID:todo-start-date@test',
    'DTSTAMP:20261123T080000Z',
    'DTSTART;TZID=Europe/Berlin:20261123T093000',
    'DURATION:PT2H',
    'SUMMARY:项目开始',
    'END:VTODO',
    'END:VCALENDAR',
  ].join('\r\n');
  const result = store.writeObject(userId, 'tasks:local', raw, {
    href: 'todo-start-date.ics',
    ifNoneMatch: '*',
  });
  const row = database.prepare('SELECT start_date, due_date, due_time FROM tasks WHERE id = ?')
    .get(result.object.entity_id);
  assert.deepEqual(row, { start_date: '2026-11-23', due_date: null, due_time: null });
  assert.match(result.object.raw_ics, /DTSTART;TZID=Europe\/Berlin:20261123T093000/);
  assert.match(result.object.raw_ics, /DURATION:PT2H/);
});

test('maps a TZID VTODO start by its wire date across household timezones', () => {
  const raw = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Client//Native CalDAV Test//EN',
    'BEGIN:VTODO',
    'UID:todo-tokyo-start@test',
    'DTSTAMP:20261123T080000Z',
    'DTSTART;TZID=Asia/Tokyo:20261124T003000',
    'SUMMARY:东京开始',
    'END:VTODO',
    'END:VCALENDAR',
  ].join('\r\n');
  const result = store.writeObject(userId, 'tasks:local', raw, {
    href: 'todo-tokyo-start.ics',
    ifNoneMatch: '*',
  });
  assert.equal(
    database.prepare('SELECT start_date FROM tasks WHERE id = ?').get(result.object.entity_id).start_date,
    '2026-11-24',
  );
  assert.match(result.object.raw_ics, /DTSTART;TZID=Asia\/Tokyo:20261124T003000/);
});

test('keeps native VTODO alternating-year recurrence rules intact', () => {
  const rule = 'FREQ=YEARLY;INTERVAL=2;BYMONTH=11;BYMONTHDAY=24';
  const result = store.writeObject(userId, 'tasks:local', recurringTodoIcs({
    uid: 'biennial-reminder@test',
    rule,
    includeExceptions: false,
  }), {
    href: 'biennial-reminder.ics',
    ifNoneMatch: '*',
  });
  assert.deepEqual(
    database.prepare('SELECT is_recurring, recurrence_rule FROM tasks WHERE id = ?')
      .get(result.object.entity_id),
    { is_recurring: 1, recurrence_rule: rule },
  );
  assert.match(result.object.raw_ics, /RRULE:FREQ=YEARLY;INTERVAL=2;BYMONTH=11;BYMONTHDAY=24/);
});

test('round-trips VTODO recurrence exceptions without flattening them into a fake task series', () => {
  const key = 'tasks:local';
  const created = store.writeObject(userId, key, recurringTodoIcs(), {
    href: 'todo-series.ics',
    ifNoneMatch: '*',
  });
  assert.equal((created.object.raw_ics.match(/^BEGIN:VTODO$/gm) || []).length, 2);
  assert.match(created.object.raw_ics, /RRULE:FREQ=WEEKLY;COUNT=4/);
  assert.match(created.object.raw_ics, /EXDATE:20261208T170000Z/);
  assert.match(created.object.raw_ics, /RDATE:20261222T170000Z/);
  assert.match(created.object.raw_ics, /RECURRENCE-ID:20261201T170000Z/);
  assert.match(created.object.raw_ics, /X-CLIENT-OVERRIDE:keep-me/);
  assert.equal(
    database.prepare('SELECT recurrence_rule FROM tasks WHERE id = ?').get(created.object.entity_id)
      .recurrence_rule,
    'FREQ=WEEKLY;COUNT=4',
  );
  const initialProjection = database.prepare(`
    SELECT recurrence_id, title, due_date, due_time, status, priority, raw_ics
      FROM caldav_server_todo_occurrences
     WHERE task_id = ?
  `).get(created.object.entity_id);
  assert.deepEqual(
    {
      recurrence_id: initialProjection.recurrence_id,
      title: initialProjection.title,
      due_date: initialProjection.due_date,
      due_time: initialProjection.due_time,
      status: initialProjection.status,
      priority: initialProjection.priority,
    },
    {
      recurrence_id: '2026-12-01T17:00:00Z',
      title: '改到周三采购',
      due_date: '2026-12-02',
      due_time: '19:00',
      status: 'open',
      priority: 'none',
    },
  );
  assert.match(initialProjection.raw_ics, /X-CLIENT-OVERRIDE:keep-me/);

  const fetched = store.getObject(userId, key, 'todo-series.ics').object;
  assert.equal((fetched.raw_ics.match(/^BEGIN:VTODO$/gm) || []).length, 2);

  const partial = store.writeObject(userId, key, todoOverrideIcs(), {
    href: 'todo-series.ics',
    ifMatch: fetched.etag,
  });
  assert.equal((partial.object.raw_ics.match(/^BEGIN:VTODO$/gm) || []).length, 2);
  assert.match(partial.object.raw_ics, /SUMMARY:每周采购/);
  assert.match(partial.object.raw_ics, /SUMMARY:单独更新的采购/);
  assert.match(partial.object.raw_ics, /DUE:20261203T190000Z/);
  assert.match(partial.object.raw_ics, /X-CLIENT-PARTIAL:keep-me/);
  assert.match(partial.object.raw_ics, /EXDATE:20261208T170000Z/);
  assert.match(partial.object.raw_ics, /RDATE:20261222T170000Z/);
  const partialProjection = database.prepare(`
    SELECT recurrence_id, title, due_date, due_time, raw_ics
      FROM caldav_server_todo_occurrences
     WHERE task_id = ?
  `).get(created.object.entity_id);
  assert.deepEqual(
    {
      recurrence_id: partialProjection.recurrence_id,
      title: partialProjection.title,
      due_date: partialProjection.due_date,
      due_time: partialProjection.due_time,
    },
    {
      recurrence_id: '2026-12-01T17:00:00Z',
      title: '单独更新的采购',
      due_date: '2026-12-03',
      due_time: '20:00',
    },
  );
  assert.match(partialProjection.raw_ics, /X-CLIENT-PARTIAL:keep-me/);

  const appended = store.writeObject(userId, key, todoOverrideIcs({
    recurrenceId: '20261215T170000Z',
    summary: '新增的采购例外',
  }), {
    href: 'todo-series.ics',
    ifMatch: partial.object.etag,
  });
  assert.equal((appended.object.raw_ics.match(/^BEGIN:VTODO$/gm) || []).length, 3);
  assert.match(appended.object.raw_ics, /SUMMARY:单独更新的采购/);
  assert.match(appended.object.raw_ics, /SUMMARY:新增的采购例外/);

  const completed = store.writeObject(userId, key, todoOverrideIcs({
    recurrenceId: '20261215T170000Z',
    summary: '已完成的采购例外',
  }).replace(
    'STATUS:NEEDS-ACTION',
    'STATUS:COMPLETED\r\nCOMPLETED:20261215T180000Z',
  ), {
    href: 'todo-series.ics',
    ifMatch: appended.object.etag,
  });
  const completedProjection = database.prepare(`
    SELECT status, completed_at, title
      FROM caldav_server_todo_occurrences
     WHERE task_id = ? AND recurrence_id = ?
  `).get(created.object.entity_id, '2026-12-15T17:00:00Z');
  assert.deepEqual(completedProjection, {
    status: 'done',
    completed_at: '2026-12-15T18:00:00Z',
    title: '已完成的采购例外',
  });

  const updated = store.writeObject(userId, key, recurringTodoIcs().replace(
    'SUMMARY:每周采购',
    'SUMMARY:每周采购（更新）',
  ), {
    href: 'todo-series.ics',
    ifMatch: completed.object.etag,
  });
  assert.match(updated.object.raw_ics, /SUMMARY:每周采购（更新）/);
  assert.match(updated.object.raw_ics, /SUMMARY:改到周三采购/);
  assert.match(updated.object.raw_ics, /RDATE:20261222T170000Z/);
  assert.equal(
    database.prepare('SELECT COUNT(*) AS count FROM caldav_server_todo_occurrences WHERE task_id = ?')
      .get(created.object.entity_id).count,
    1,
  );

  const collapsed = store.writeObject(userId, key, recurringTodoIcs({ includeExceptions: false }), {
    href: 'todo-series.ics',
    ifMatch: updated.object.etag,
  });
  assert.equal((collapsed.object.raw_ics.match(/^BEGIN:VTODO$/gm) || []).length, 1);
  assert.doesNotMatch(collapsed.object.raw_ics, /RECURRENCE-ID:/);
  assert.doesNotMatch(collapsed.object.raw_ics, /EXDATE:/);
  assert.doesNotMatch(collapsed.object.raw_ics, /RDATE:/);
  assert.equal(
    database.prepare('SELECT COUNT(*) AS count FROM caldav_server_todo_occurrences WHERE task_id = ?')
      .get(created.object.entity_id).count,
    0,
  );
});

test('lists and patches one native VTODO occurrence without losing wire properties', () => {
  const created = store.writeObject(userId, 'tasks:local', recurringTodoIcs({
    uid: 'todo-occurrence-api@test',
  }), {
    href: 'todo-occurrence-api.ics',
    ifNoneMatch: '*',
  });
  const before = store.listTodoOccurrences(userId, created.object.entity_id);
  assert.equal(before.occurrences.length, 1);
  assert.equal(before.occurrences[0].recurrence_id, '2026-12-01T17:00:00Z');

  const updated = store.updateTodoOccurrence(
    userId,
    created.object.entity_id,
    before.occurrences[0].recurrence_id,
    {
      title: '例外已编辑',
      due_date: '2026-12-03',
      due_time: '09:30',
      priority: 'high',
      status: 'done',
    },
    { ifMatch: before.etag },
  );
  assert.notEqual(updated.etag, before.etag);
  assert.deepEqual(
    updated.occurrence && {
      recurrence_id: updated.occurrence.recurrence_id,
      title: updated.occurrence.title,
      due_date: updated.occurrence.due_date,
      due_time: updated.occurrence.due_time,
      priority: updated.occurrence.priority,
      status: updated.occurrence.status,
    },
    {
      recurrence_id: '2026-12-01T17:00:00Z',
      title: '例外已编辑',
      due_date: '2026-12-03',
      due_time: '09:30',
      priority: 'high',
      status: 'done',
    },
  );
  assert.equal(updated.occurrence.completion_history.length, 1);
  assert.equal(updated.occurrence.completion_history[0].source, 'yuvomi');
  assert.match(updated.occurrence.completion_history[0].completed_at, /^2026-/);
  assert.equal(
    database.prepare(`
      SELECT COUNT(*) AS count
        FROM caldav_server_todo_occurrence_completions
       WHERE task_id = ? AND recurrence_id = ?
    `).get(created.object.entity_id, before.occurrences[0].recurrence_id).count,
    1,
  );
  assert.match(store.getObject(userId, 'tasks:local', 'todo-occurrence-api.ics').object.raw_ics, /X-CLIENT-OVERRIDE:keep-me/);
  assert.match(store.getObject(userId, 'tasks:local', 'todo-occurrence-api.ics').object.raw_ics, /SUMMARY:例外已编辑/);
  assert.match(store.getObject(userId, 'tasks:local', 'todo-occurrence-api.ics').object.raw_ics, /DUE:20261203T083000Z/);
  assert.match(store.getObject(userId, 'tasks:local', 'todo-occurrence-api.ics').object.raw_ics, /PRIORITY:2/);
  assert.match(store.getObject(userId, 'tasks:local', 'todo-occurrence-api.ics').object.raw_ics, /STATUS:COMPLETED/);
  assert.match(store.getObject(userId, 'tasks:local', 'todo-occurrence-api.ics').object.raw_ics, /COMPLETED:\d{8}T\d{6}Z/);
  assert.match(store.getObject(userId, 'tasks:local', 'todo-occurrence-api.ics').object.raw_ics, /SUMMARY:每周采购/);

  const clearedDue = store.updateTodoOccurrence(
    userId,
    created.object.entity_id,
    before.occurrences[0].recurrence_id,
    { due_date: null },
    { ifMatch: updated.etag },
  );
  assert.equal(clearedDue.occurrence.due_date, null);
  assert.equal(clearedDue.occurrence.due_time, null);

  assert.throws(
    () => store.updateTodoOccurrence(
      userId,
      created.object.entity_id,
      before.occurrences[0].recurrence_id,
      { title: '过期写入' },
      { ifMatch: before.etag },
    ),
    (error) => error.status === 412 && error.code === 'caldav_etag_mismatch',
  );
});

test('uses default task visibility and lock permissions for VTODO occurrence edits', () => {
  const created = store.writeObject(userId, 'tasks:local', recurringTodoIcs({
    uid: 'todo-occurrence-shared-permission@test',
  }), {
    href: 'todo-occurrence-shared-permission.ics',
    ifNoneMatch: '*',
  });
  const visible = store.listTodoOccurrences(memberId, created.object.entity_id);
  assert.equal(visible.occurrences.length, 1);

  const updated = store.updateTodoOccurrence(
    memberId,
    created.object.entity_id,
    visible.occurrences[0].recurrence_id,
    { title: '成员更新的提醒例外' },
    { ifMatch: visible.etag },
  );
  assert.equal(updated.occurrence.title, '成员更新的提醒例外');

  database.prepare('UPDATE tasks SET locked = 1 WHERE id = ?').run(created.object.entity_id);
  const locked = store.listTodoOccurrences(memberId, created.object.entity_id);
  assert.throws(
    () => store.updateTodoOccurrence(
      memberId,
      created.object.entity_id,
      locked.occurrences[0].recurrence_id,
      { title: '不应更新的锁定例外' },
      { ifMatch: locked.etag },
    ),
    (error) => error.status === 403 && error.code === 'caldav_object_read_only',
  );
});

test('reads generated native VTODO occurrences without materializing tasks', () => {
  const created = store.writeObject(userId, 'tasks:local', recurringTodoIcs({
    uid: 'todo-generated-api@test',
  }), {
    href: 'todo-generated-api.ics',
    ifNoneMatch: '*',
  });

  const result = store.listTodoOccurrences(userId, created.object.entity_id, {
    includeGenerated: true,
    from: '2026-11-20',
    to: '2026-12-25',
  });
  assert.deepEqual(
    result.occurrences.map((row) => row.recurrence_id),
    [
      '2026-11-24T17:00:00Z',
      '2026-12-01T17:00:00Z',
      '2026-12-15T17:00:00Z',
      '2026-12-22T17:00:00Z',
    ],
  );
  assert.deepEqual(result.occurrences.map((row) => Boolean(row.generated)), [true, false, true, true]);
  assert.equal(result.occurrences[1].title, '改到周三采购');
  assert.equal(result.occurrences[3].generated_from, 'rdate');
  assert.equal(result.occurrences.some((row) => row.recurrence_id === '2026-12-08T17:00:00Z'), false);
  assert.equal(
    database.prepare('SELECT COUNT(*) AS count FROM tasks WHERE id = ?').get(created.object.entity_id).count,
    1,
  );
  assert.equal(
    store.listTodoOccurrences(userId, created.object.entity_id).occurrences.length,
    1,
    'the default remains explicit-only',
  );
});

test('anchors generated VTODO occurrences at DTSTART when DUE is a separate boundary', () => {
  const created = store.writeObject(userId, 'tasks:local', recurringTodoWithStartIcs(), {
    href: 'todo-start-anchor.ics',
    ifNoneMatch: '*',
  });
  assert.match(created.object.raw_ics, /DTSTART;TZID=Europe\/Berlin:20261124T090000/);

  const result = store.listTodoOccurrences(userId, created.object.entity_id, {
    includeGenerated: true,
    from: '2026-11-24',
    to: '2026-12-20',
  });
  assert.deepEqual(
    result.occurrences.map((row) => [row.recurrence_id, row.due_date, row.due_time]),
    [
      ['2026-11-24T08:00:00Z', '2026-11-24', '17:00'],
      ['2026-12-01T08:00:00Z', '2026-12-01', '17:00'],
      ['2026-12-08T08:00:00Z', '2026-12-08', '17:00'],
    ],
  );
});

test('keeps a repeated VTODO due wall time across a DST transition', () => {
  const raw = recurringTodoWithStartIcs({
    uid: 'todo-start-anchor-dst@test',
  })
    .replace('20261124T090000', '20260329T090000')
    .replace('20261124T170000', '20260329T170000')
    .replace('RRULE:FREQ=WEEKLY;COUNT=3', 'RRULE:FREQ=DAILY;COUNT=2');
  const created = store.writeObject(userId, 'tasks:local', raw, {
    href: 'todo-start-anchor-dst.ics',
    ifNoneMatch: '*',
  });

  const result = store.listTodoOccurrences(userId, created.object.entity_id, {
    includeGenerated: true,
    from: '2026-03-29',
    to: '2026-03-30',
  });
  assert.deepEqual(
    result.occurrences.map((row) => [row.recurrence_id, row.due_date, row.due_time]),
    [
      ['2026-03-29T07:00:00Z', '2026-03-29', '17:00'],
      ['2026-03-30T07:00:00Z', '2026-03-30', '17:00'],
    ],
  );
});

test('materializes a generated VTODO occurrence as an explicit exception on edit', () => {
  const created = store.writeObject(userId, 'tasks:local', recurringTodoIcs({
    uid: 'todo-generated-edit@test',
    includeExceptions: false,
  }), {
    href: 'todo-generated-edit.ics',
    ifNoneMatch: '*',
  });
  const before = store.listTodoOccurrences(userId, created.object.entity_id, {
    includeGenerated: true,
    from: '2026-11-20',
    to: '2026-12-25',
  });
  const generated = before.occurrences.find((row) => row.generated && row.recurrence_id === '2026-12-01T17:00:00Z');
  assert.ok(generated, 'the requested occurrence is generated by the master rule');
  assert.throws(
    () => store.updateTodoOccurrence(
      userId,
      created.object.entity_id,
      '2026-12-02T17:00:00Z',
      { status: 'done' },
      { ifMatch: before.etag },
    ),
    (error) => error.status === 404 && error.code === 'caldav_occurrence_not_found',
  );

  const changed = store.updateTodoOccurrence(
    userId,
    created.object.entity_id,
    generated.recurrence_id,
    { title: '本次已完成', status: 'done' },
    { ifMatch: before.etag },
  );
  assert.equal(changed.occurrence.recurrence_id, generated.recurrence_id);
  assert.equal(changed.occurrence.title, '本次已完成');
  assert.equal(changed.occurrence.due_date, '2026-12-01');
  assert.equal(changed.occurrence.status, 'done');
  assert.equal(changed.occurrence.completion_history.length, 1);

  const raw = store.getObject(userId, 'tasks:local', 'todo-generated-edit.ics').object.raw_ics;
  assert.match(raw, /RECURRENCE-ID:20261201T170000Z/);
  assert.match(raw, /SUMMARY:本次已完成/);
  assert.match(raw, /DUE:20261201T170000Z/);
  assert.equal((raw.match(/^BEGIN:VTODO$/gm) || []).length, 2);

  const explicit = store.listTodoOccurrences(userId, created.object.entity_id);
  assert.equal(explicit.occurrences.length, 1);
  assert.equal(explicit.occurrences[0].generated, undefined);
  assert.equal(explicit.occurrences[0].status, 'done');
});

test('materialized VTODO exceptions carry the generated DTSTART anchor', () => {
  const created = store.writeObject(userId, 'tasks:local', recurringTodoWithStartIcs({
    uid: 'todo-start-anchor-edit@test',
  }), {
    href: 'todo-start-anchor-edit.ics',
    ifNoneMatch: '*',
  });
  const before = store.listTodoOccurrences(userId, created.object.entity_id, {
    includeGenerated: true,
    from: '2026-11-24',
    to: '2026-12-20',
  });
  const generated = before.occurrences.find((row) => row.generated && row.recurrence_id === '2026-12-01T08:00:00Z');
  assert.ok(generated);

  store.updateTodoOccurrence(
    userId,
    created.object.entity_id,
    generated.recurrence_id,
    { title: '本次改名', status: 'done' },
    { ifMatch: before.etag },
  );
  const raw = store.getObject(userId, 'tasks:local', 'todo-start-anchor-edit.ics').object.raw_ics;
  assert.match(raw, /RECURRENCE-ID;TZID=Europe\/Berlin:20261201T090000/);
  assert.match(raw, /DTSTART;TZID=Europe\/Berlin:20261201T090000/);
  assert.match(raw, /DUE:20261201T160000Z/);
});

test('reads a biennial generated VTODO occurrence in a narrow window', () => {
  const created = store.writeObject(userId, 'tasks:local', recurringTodoIcs({
    uid: 'todo-generated-biennial@test',
    includeExceptions: false,
    rule: 'FREQ=YEARLY;INTERVAL=2;BYMONTH=11;BYMONTHDAY=24',
  }), {
    href: 'todo-generated-biennial.ics',
    ifNoneMatch: '*',
  });
  const storedTodo = created.object.raw_ics.match(/BEGIN:VTODO[\s\S]*?END:VTODO/i)?.[0] || '';
  assert.doesNotMatch(storedTodo, /^DTSTART[;:]/m, 'native server preserves a client that omitted DTSTART');
  const result = store.listTodoOccurrences(userId, created.object.entity_id, {
    includeGenerated: true,
    from: '2028-11-01',
    to: '2028-12-31',
  });
  assert.deepEqual(
    result.occurrences.map((row) => row.recurrence_id),
    ['2028-11-24T17:00:00Z'],
  );
  assert.equal(result.occurrences[0].generated_from, 'rrule');
});

test('expands VTODO TZID RDATE and EXDATE without changing the wire rule', () => {
  const rule = 'FREQ=YEARLY;INTERVAL=2;BYMONTH=11;BYMONTHDAY=24';
  const raw = recurringTodoIcs({
    uid: 'todo-generated-tzid-rdate@test',
    includeExceptions: false,
    rule,
  })
    .replace('DUE:20261124T170000Z', 'DUE;TZID=Europe/Berlin:20261124T180000')
    .replace(
      `RRULE:${rule}\r\n`,
      [
        `RRULE:${rule}`,
        'EXDATE;TZID=Europe/Berlin:20281124T180000',
        'RDATE;TZID=Europe/Berlin:20281126T180000',
      ].join('\r\n') + '\r\n',
    );
  const created = store.writeObject(userId, 'tasks:local', raw, {
    href: 'todo-generated-tzid-rdate.ics',
    ifNoneMatch: '*',
  });
  assert.match(created.object.raw_ics, /EXDATE;TZID=Europe\/Berlin:20281124T180000/);
  assert.match(created.object.raw_ics, /RDATE;TZID=Europe\/Berlin:20281126T180000/);

  const result = store.listTodoOccurrences(userId, created.object.entity_id, {
    includeGenerated: true,
    from: '2028-11-01',
    to: '2028-12-31',
  });
  assert.deepEqual(result.occurrences.map((row) => row.recurrence_id), ['2028-11-26T17:00:00Z']);
  assert.equal(result.occurrences[0].generated_from, 'rdate');
});

test('expands VTODO recurrence from the TZID wall date across a UTC midnight', () => {
  const rule = 'FREQ=YEARLY;INTERVAL=2;BYMONTH=11;BYMONTHDAY=24';
  const raw = recurringTodoIcs({
    uid: 'todo-generated-midnight-tzid@test',
    includeExceptions: false,
    rule,
  })
    .replace('DUE:20261124T170000Z', 'DUE;TZID=Europe/Berlin:20261124T003000')
    .replace(
      `RRULE:${rule}\r\n`,
      [
        `RRULE:${rule}`,
        'EXDATE;TZID=Europe/Berlin:20301124T003000',
        'RDATE;TZID=Europe/Berlin:20281126T003000',
      ].join('\r\n') + '\r\n',
    );
  const created = store.writeObject(userId, 'tasks:local', raw, {
    href: 'todo-generated-midnight-tzid.ics',
    ifNoneMatch: '*',
  });

  const inWindow = store.listTodoOccurrences(userId, created.object.entity_id, {
    includeGenerated: true,
    from: '2028-11-24',
    to: '2028-11-26',
  });
  assert.deepEqual(
    inWindow.occurrences.map((row) => row.recurrence_id),
    ['2028-11-23T23:30:00Z', '2028-11-25T23:30:00Z'],
  );
  assert.deepEqual(
    inWindow.occurrences.map((row) => [row.due_date, row.due_time]),
    [['2028-11-24', '00:30'], ['2028-11-26', '00:30']],
  );

  const excluded = store.listTodoOccurrences(userId, created.object.entity_id, {
    includeGenerated: true,
    from: '2030-11-24',
    to: '2030-11-24',
  });
  assert.equal(excluded.occurrences.length, 0);
});

test('rejects malformed VTODO recurrence exception sets explicitly', () => {
  const key = 'tasks:local';
  const noMasterRule = recurringTodoIcs()
    .replace('RRULE:FREQ=WEEKLY;COUNT=4\r\n', '')
    .replace('EXDATE:20261208T170000Z\r\n', '')
    .replace('RDATE:20261222T170000Z\r\n', '');
  assert.throws(
    () => store.writeObject(userId, key, noMasterRule, {
      href: 'todo-invalid-series.ics',
      ifNoneMatch: '*',
    }),
    (error) => error.status === 400 && error.code === 'caldav_invalid_recurrence_id',
  );

  const differentUid = recurringTodoIcs({ uid: 'todo-invalid-uid@test' }).replace(
    'UID:todo-invalid-uid@test\r\nDTSTAMP:20261123T080000Z\r\nRECURRENCE-ID',
    'UID:other-series@test\r\nDTSTAMP:20261123T080000Z\r\nRECURRENCE-ID',
  );
  assert.throws(
    () => store.writeObject(userId, key, differentUid, {
      href: 'todo-invalid-uid.ics',
      ifNoneMatch: '*',
    }),
    (error) => error.status === 400 && error.code === 'caldav_uid_mismatch',
  );
});

test('round-trips VTODO RELATED-TO and exposes subtasks as linked objects', () => {
  const key = 'tasks:local';
  const parent = store.writeObject(userId, key, todoIcs({
    uid: 'native-parent@test',
    summary: '父任务',
  }), {
    href: 'native-parent.ics',
    ifNoneMatch: '*',
  });
  const child = store.writeObject(userId, key, todoIcs({
    uid: 'native-child@test',
    summary: '子任务',
    relatedTo: 'native-parent@test',
  }), {
    href: 'native-child.ics',
    ifNoneMatch: '*',
  });

  const childRow = database.prepare(
    'SELECT parent_task_id FROM tasks WHERE id = ?',
  ).get(child.object.entity_id);
  assert.equal(childRow.parent_task_id, parent.object.entity_id);
  assert.match(child.object.raw_ics, /RELATED-TO:native-parent@test/);

  const listed = store.listObjects(userId, key).objects.map((object) => object.href);
  assert.ok(listed.includes('native-parent.ics'));
  assert.ok(listed.includes('native-child.ics'));
  assert.match(store.getObject(userId, key, 'native-child.ics').object.raw_ics, /RELATED-TO:native-parent@test/);

  const detached = store.writeObject(userId, key, todoIcs({
    uid: 'native-child@test',
    summary: '子任务已独立',
  }), {
    href: 'native-child.ics',
    ifMatch: child.object.etag,
  });
  assert.equal(
    database.prepare('SELECT parent_task_id FROM tasks WHERE id = ?').get(child.object.entity_id).parent_task_id,
    null,
  );
  assert.doesNotMatch(detached.object.raw_ics, /RELATED-TO:native-parent@test/);
});

test('resolves a VTODO relation when the parent arrives after the child', () => {
  const key = 'tasks:local';
  const child = store.writeObject(userId, key, todoIcs({
    uid: 'late-child@test',
    summary: '先到的子任务',
    relatedTo: 'late-parent@test',
  }), {
    href: 'late-child.ics',
    ifNoneMatch: '*',
  });
  assert.equal(
    database.prepare('SELECT parent_task_id FROM tasks WHERE id = ?').get(child.object.entity_id).parent_task_id,
    null,
  );
  assert.match(store.getObject(userId, key, 'late-child.ics').object.raw_ics, /RELATED-TO:late-parent@test/);

  const parent = store.writeObject(userId, key, todoIcs({
    uid: 'late-parent@test',
    summary: '后到的父任务',
  }), {
    href: 'late-parent.ics',
    ifNoneMatch: '*',
  });
  assert.equal(
    database.prepare('SELECT parent_task_id FROM tasks WHERE id = ?').get(child.object.entity_id).parent_task_id,
    parent.object.entity_id,
  );
});

test('collection metadata updates the local calendar name and color', () => {
  const result = store.setCollectionMeta(userId, calendarKey(), {
    'D:displayname': '家庭日历',
    'ICAL:calendar-color': '#12AB34',
  });
  assert.equal(result.displayName, '家庭日历');
  assert.equal(result.color, '#12AB34');
  assert.deepEqual(
    database.prepare('SELECT name, color FROM local_calendars WHERE id = ?').get(calendarId),
    { name: '家庭日历', color: '#12AB34' },
  );
  assert.throws(
    () => store.setCollectionMeta(userId, calendarKey(), { 'ICAL:calendar-color': 'not-a-color' }),
    (error) => error.status === 400 && error.code === 'caldav_calendar_color_invalid',
  );
  assert.throws(
    () => store.setCollectionMeta(userId, calendarKey(), { 'D:displayname': '   ' }),
    (error) => error.status === 400 && error.code === 'calendar_name_invalid',
  );
});

test('authentication retains enabled, non-revoked legacy app passwords and exposes a client profile', async () => {
  database.prepare('UPDATE caldav_server_settings SET enabled = 1 WHERE id = 1').run();
  const password = 'native-client-password';
  const result = database.prepare(`
    INSERT INTO caldav_server_credentials (user_id, username, name, password_hash)
    VALUES (?, ?, 'test client', ?)
  `).run(userId, 'cdav-test-user', await hashPassword(password));

  const request = (authorization, userAgent = 'Mozilla/5.0 (Android) DAVx5') => ({
    headers: { authorization, 'user-agent': userAgent },
  });
  const encoded = Buffer.from(`cdav-test-user:${password}`).toString('base64');
  const accepted = await auth.authenticateCaldavRequest(request(`Basic ${encoded}`));
  assert.equal(accepted.ok, true);
  assert.equal(accepted.userId, userId);
  assert.equal(accepted.profile, 'davx5');

  const rejected = await auth.authenticateCaldavRequest(request(
    `Basic ${Buffer.from('cdav-test-user:wrong').toString('base64')}`,
  ));
  assert.equal(rejected.ok, false);
  assert.equal(rejected.status, 401);

  database.prepare('UPDATE caldav_server_credentials SET revoked_at = CURRENT_TIMESTAMP WHERE id = ?')
    .run(result.lastInsertRowid);
  const revoked = await auth.authenticateCaldavRequest(request(`Basic ${encoded}`));
  assert.equal(revoked.ok, false);
  assert.equal(revoked.status, 401);
});

test('native CalDAV uses the account password and observes password changes, guest scope and disablement', async () => {
  const username = 'caldav-account-login';
  const password = 'account-password-including:colon';
  const changedPassword = 'changed-account-password';
  const result = database.prepare(`
    INSERT INTO users (username, display_name, password_hash, role)
    VALUES (?, 'CalDAV account login', ?, 'member')
  `).run(username, await hashPassword(password));
  const accountId = Number(result.lastInsertRowid);
  const request = (value = password) => ({ headers: {
    authorization: `Basic ${Buffer.from(`${username}:${value}`).toString('base64')}`,
  } });
  const credentialCount = database.prepare('SELECT COUNT(*) AS n FROM caldav_server_credentials').get().n;
  database.prepare('UPDATE caldav_server_settings SET enabled = 1 WHERE id = 1').run();
  const accepted = await auth.authenticateCaldavRequest(request());
  assert.equal(accepted.ok, true);
  assert.equal(accepted.userId, accountId);
  assert.equal(accepted.principal, `user-${accountId}`);
  assert.equal(accepted.username, username);
  assert.equal((await auth.authenticateCaldavRequest(request('wrong-password'))).status, 401);
  assert.equal(database.prepare('SELECT COUNT(*) AS n FROM caldav_server_credentials').get().n, credentialCount);

  database.prepare('UPDATE users SET password_hash = ? WHERE id = ?')
    .run(await hashPassword(changedPassword), accountId);
  assert.equal((await auth.authenticateCaldavRequest(request())).status, 401);
  assert.equal((await auth.authenticateCaldavRequest(request(changedPassword))).ok, true);

  database.prepare('INSERT INTO split_expense_guest_users (user_id) VALUES (?)').run(accountId);
  try {
    assert.equal((await auth.authenticateCaldavRequest(request(changedPassword))).status, 401);
    assert.deepEqual(store.getCollections(accountId), []);
  } finally {
    database.prepare('DELETE FROM split_expense_guest_users WHERE user_id = ?').run(accountId);
  }

  database.prepare('UPDATE caldav_server_settings SET enabled = 0 WHERE id = 1').run();
  assert.equal((await auth.authenticateCaldavRequest(request(changedPassword))).status, 404);
  database.prepare('UPDATE caldav_server_settings SET enabled = 1 WHERE id = 1').run();
});

test('CalDAV collection grants cannot bypass account module restrictions', () => {
  const principal = auth.principalForUser(memberId);
  const owned = store.createCollection(memberId, principal, `/${principal}/module-restricted-tasks`, {
    'C:supported-calendar-component-set': 'VTODO',
  });
  const permission = database.prepare(`
    INSERT INTO access_permissions (subject_type, subject_id, resource_type, resource_key, access)
    VALUES ('user', ?, 'module', ?, ?)
    ON CONFLICT(subject_type, subject_id, resource_type, resource_key)
    DO UPDATE SET access = excluded.access
  `);
  permission.run(String(memberId), 'calendar', 'none');
  permission.run(String(memberId), 'tasks', 'read');
  try {
    const collections = store.getCollections(memberId);
    assert.ok(collections.every((info) => info.component === 'VTODO' && info.readOnly));
    assert.equal(store.permissionsForPath(memberId, principal, `/${principal}/tasks/`), 'r');
    assert.equal(store.permissionsForPath(memberId, principal, `/${principal}/${owned.info.href}/`), 'r');
    assert.throws(() => store.listObjects(memberId, calendarKey()), (error) => error.status === 404);
    for (const key of ['tasks:local', owned.info.key]) {
      assert.throws(() => store.writeObject(memberId, key, todoIcs({ uid: 'module-denied@test' }), {
        href: 'module-denied.ics', ifNoneMatch: '*',
      }), (error) => error.status === 403);
    }
    assert.throws(() => store.createCollection(memberId, principal, `/${principal}/denied-calendar`),
      (error) => error.status === 403);
    assert.throws(() => store.deleteCollection(memberId, owned.info.key), (error) => error.status === 403);
    assert.equal(store.listCollectionMetadata(memberId).find((row) => row.href === owned.info.href).can_manage, false);
  } finally {
    database.prepare(`DELETE FROM access_permissions
      WHERE subject_type = 'user' AND subject_id = ? AND resource_type = 'module'
        AND resource_key IN ('calendar', 'tasks')`).run(String(memberId));
    store.deleteCollection(memberId, owned.info.key);
  }
});

test('client profile detection accepts native Apple headers without changing authorization semantics', () => {
  assert.equal(auth.detectCaldavClientProfile('CalendarAgent/1.0'), 'apple');
  assert.equal(auth.detectCaldavClientProfile('unknown/1.0', { 'x-client-name': 'Tasks.org' }), 'tasks-org');
  assert.equal(auth.detectCaldavClientProfile('unknown/1.0'), 'generic');
});

test('deleting a server object removes its local task/event and records sync state', () => {
  const object = store.getObject(userId, calendarKey(), 'from-client.ics').object;
  const before = store.syncObjects(userId, calendarKey(), '').token;
  store.deleteObject(userId, calendarKey(), object.href, { ifMatch: object.etag });
  assert.throws(
    () => store.getObject(userId, calendarKey(), object.href),
    (error) => error.status === 404,
  );
  const after = store.syncObjects(userId, calendarKey(), before);
  assert.ok(after.hrefs.includes(object.href));
});

test('incremental sync isolates private hrefs and reports visibility removals', () => {
  const before = store.syncObjects(memberId, calendarKey(), '').token;
  const privateObject = store.writeObject(userId, calendarKey(), eventIcs({
    uid: 'sync-private-isolation@test', summary: 'Private sync object',
  }), { href: 'private-sync-name.ics', ifNoneMatch: '*' });
  database.prepare("UPDATE calendar_events SET visibility = 'private' WHERE id = ?")
    .run(privateObject.object.entity_id);
  const hiddenDelta = store.syncObjects(memberId, calendarKey(), before);
  assert.equal(hiddenDelta.hrefs.includes(privateObject.object.href), false);

  const shared = store.writeObject(userId, calendarKey(), eventIcs({
    uid: 'sync-visibility-removal@test', summary: 'Initially shared',
  }), { href: 'shared-then-private.ics', ifNoneMatch: '*' });
  const visible = store.syncObjects(memberId, calendarKey(), '');
  assert.ok(visible.hrefs.includes(shared.object.href));
  database.prepare("UPDATE calendar_events SET visibility = 'private' WHERE id = ?")
    .run(shared.object.entity_id);
  const removed = store.syncObjects(memberId, calendarKey(), visible.token);
  assert.ok(removed.hrefs.includes(shared.object.href));
  assert.throws(
    () => store.getObject(memberId, calendarKey(), shared.object.href),
    (error) => error.status === 404,
  );
  assert.throws(
    () => store.syncObjects(userId, calendarKey(), removed.token),
    (error) => error.code === 'caldav_sync_token_invalid',
  );
  assert.throws(
    () => store.syncObjects(memberId, calendarKey(), 'invalid-token'),
    (error) => error.code === 'caldav_sync_token_invalid',
  );
});

test('If-Match wildcard must not recreate a deleted object', () => {
  assert.throws(
    () => store.writeObject(userId, 'tasks:local', todoIcs({ uid: 'missing-if-match@test' }), {
      href: 'missing-if-match.ics', ifMatch: '*',
    }),
    (error) => error.status === 412,
  );
});

test('sync refresh journals application-level collection moves and task archives', () => {
  const principal = auth.principalForUser(userId);
  const targetCalendar = store.createCollection(userId, principal, `/${principal}/sync-move-calendar`, {
    tag: 'VCALENDAR',
    'D:displayname': '同步移动目标',
    'C:supported-calendar-component-set': 'VEVENT',
  });
  const event = store.writeObject(userId, calendarKey(), eventIcs({
    uid: 'sync-application-move@test',
    summary: '应用层移动事件',
  }), { href: 'sync-application-move.ics', ifNoneMatch: '*' });
  const eventToken = store.syncObjects(userId, calendarKey(), '').token;
  const targetToken = store.syncObjects(userId, targetCalendar.info.key, '').token;
  database.prepare(`
    UPDATE calendar_events
       SET local_calendar_id = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%S', 'now')
     WHERE id = ?
  `).run(targetCalendar.info.calendarId, event.object.entity_id);

  const moved = store.syncObjects(userId, calendarKey(), eventToken);
  assert.ok(moved.hrefs.includes(event.object.href));
  assert.equal(
    store.listObjects(userId, calendarKey()).objects.some((object) => object.href === event.object.href),
    false,
  );
  const targetDelta = store.syncObjects(userId, targetCalendar.info.key, targetToken);
  assert.ok(targetDelta.hrefs.includes(`event-${event.object.entity_id}.ics`));

  const task = store.writeObject(userId, 'tasks:local', todoIcs({
    uid: 'sync-application-archive@test',
    summary: '应用层归档提醒',
  }), { href: 'sync-application-archive.ics', ifNoneMatch: '*' });
  const taskToken = store.syncObjects(userId, 'tasks:local', '').token;
  database.prepare(`
    UPDATE tasks
       SET archived_at = strftime('%Y-%m-%dT%H:%M:%S', 'now'),
           updated_at = strftime('%Y-%m-%dT%H:%M:%S', 'now')
     WHERE id = ?
  `).run(task.object.entity_id);

  const archived = store.syncObjects(userId, 'tasks:local', taskToken);
  assert.ok(archived.hrefs.includes(task.object.href));
  assert.equal(
    store.listObjects(userId, 'tasks:local').objects.some((object) => object.href === task.object.href),
    false,
  );
});

test('a visibility refresh does not discard another principal\'s snapshot href', () => {
  const created = store.writeObject(userId, calendarKey(), eventIcs({
    summary: '私密事件',
    uid: 'private-event@test',
  }), { href: 'private-event.ics', ifNoneMatch: '*' });
  database.prepare('UPDATE calendar_events SET visibility = \'private\' WHERE id = ?')
    .run(created.object.entity_id);
  const source = store.getObject(userId, calendarKey(), 'private-event.ics').object;

  // The admin-created event remains in the shared snapshot table.  A member
  // who cannot see it must receive an empty collection, not rewrite its href.
  const memberObjects = store.listObjects(memberId, calendarKey()).objects;
  assert.equal(memberObjects.some((item) => item.href === source.href), false);
  assert.equal(
    database.prepare('SELECT href FROM caldav_server_objects WHERE collection_key = ? AND entity_id = ?')
      .get(calendarKey(), source.entity_id)?.href,
    source.href,
  );
  assert.throws(
    () => store.getObject(memberId, calendarKey(), source.href),
    (error) => error.status === 404,
  );
});

test('independent DAV starts empty even when application and legacy collections exist', () => {
  assert.ok(store.getCollections(userId).length > 0);
  assert.deepEqual(davStore.getCollections(userId), []);
  assert.deepEqual(davStore.discover(userId, `user-${userId}`, `/user-${userId}/`, '1').children, []);
  assert.throws(() => davStore.readableCollectionInfo(userId, 'tasks:local'), davStatus(404));
  assert.throws(() => davStore.readableCollectionInfo(userId, calendarKey()), davStatus(404));
});

function applicationState() {
  return Object.fromEntries(['tasks', 'task_lists', 'calendar_events', 'local_calendars', 'caldav_accounts', 'reminders']
    .map((table) => [table, database.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()]));
}

/** @param {number} status */
function davStatus(status) {
  return (/** @type {unknown} */ error) => error instanceof Error && 'status' in error && error.status === status;
}

const newDavCollection = (/** @type {string} */ href, component = 'VTODO', owner = userId) => davStore.createCollection(
  owner, `user-${owner}`, `/user-${owner}/${href}/`,
  { tag: 'VCALENDAR', 'C:supported-calendar-component-set': component, 'D:displayname': href },
);

test('independent DAV CRUD never touches client data, sync accounts, defaults or reminders', () => {
  const before = applicationState();
  const list = newDavCollection('standalone-list');
  const target = newDavCollection('standalone-target');
  const raw = recurringTodoIcs({ uid: 'isolated@test' });
  const created = davStore.writeObject(userId, list.key, raw, { href: 'one.ics', ifNoneMatch: '*' });
  assert.equal(created.object.raw_ics, raw);
  davStore.setCollectionMeta(userId, list.key, { 'D:displayname': 'My list' });
  const moved = davStore.moveObject(userId, list.key, 'one.ics', target.key, 'two.ics', { ifMatch: created.object.etag });
  assert.equal(moved.object.raw_ics, raw);
  davStore.deleteObject(userId, target.key, 'two.ics', { ifMatch: moved.object.etag });
  davStore.deleteCollection(userId, list.key);
  davStore.deleteCollection(userId, target.key);
  assert.deepEqual(applicationState(), before);
  assert.deepEqual(davStore.getCollections(userId), []);
});

test('isolated VEVENT storage preserves full ICS without creating an application event', () => {
  const before = applicationState();
  const list = newDavCollection('standalone-events', 'VEVENT');
  const raw = seriesEventIcs({ uid: 'isolated-event@test' });
  const created = davStore.writeObject(userId, list.key, raw, { href: 'event.ics' });
  assert.equal(davStore.getObject(userId, list.key, 'event.ics').object.raw_ics, raw);
  assert.throws(() => davStore.writeObject(userId, list.key, todoIcs(), { href: 'wrong.ics' }), davStatus(400));
  assert.equal(created.info.displayName, 'standalone-events');
  davStore.deleteCollection(userId, list.key);
  assert.deepEqual(applicationState(), before);
});

test('independent DAV enforces ETags, UID uniqueness, MOVE and deletion sync', () => {
  const list = newDavCollection('standalone-etags');
  const raw = todoIcs({ uid: 'isolated-etag@test' });
  const created = davStore.writeObject(userId, list.key, raw, { href: 'a.ics', ifNoneMatch: '*' });
  assert.throws(() => davStore.writeObject(userId, list.key, raw, { href: 'a.ics', ifNoneMatch: '*' }), davStatus(412));
  assert.throws(() => davStore.writeObject(userId, list.key, raw, { href: 'b.ics' }), davStatus(409));
  assert.throws(() => davStore.deleteObject(userId, list.key, 'a.ics', { ifMatch: '"stale"' }), davStatus(412));
  const initial = davStore.syncObjects(userId, list.key);
  davStore.moveObject(userId, list.key, 'a.ics', list.key, 'b.ics', { ifMatch: created.object.etag });
  const delta = davStore.syncObjects(userId, list.key, initial.token);
  assert.deepEqual(delta.hrefs.sort(), ['a.ics', 'b.ics']);
  davStore.deleteObject(userId, list.key, 'b.ics');
  assert.deepEqual(davStore.syncObjects(userId, list.key, delta.token).hrefs, ['b.ics']);
  assert.throws(() => davStore.syncObjects(memberId, list.key, delta.token), davStatus(404));
  davStore.deleteCollection(userId, list.key);
});

test('independent DAV permissions use collection ACL, never application task visibility', () => {
  const list = newDavCollection('standalone-access');
  davStore.writeObject(userId, list.key, todoIcs(), { href: 'a.ics' });
  assert.throws(() => davStore.listObjects(memberId, list.key), davStatus(404));
  davStore.replaceCollectionAccessByHref(userId, list.href, [{ user_id: memberId, access: 'read' }]);
  assert.equal(davStore.listObjects(memberId, list.key).objects.length, 1);
  assert.equal(davStore.permissionsForPath(memberId, `user-${memberId}`, `/user-${memberId}/${list.href}/a.ics`), 'r');
  assert.throws(() => davStore.deleteObject(memberId, list.key, 'a.ics'), {
    status: 403, code: 'caldav_collection_read_only',
  });
  assert.throws(() => davStore.listCollectionAudit(memberId), {
    status: 403, code: 'admin_required',
  });
  davStore.replaceCollectionAccessByHref(userId, list.href, [{ user_id: memberId, access: 'write' }]);
  davStore.deleteObject(memberId, list.key, 'a.ics');
  assert.throws(() => davStore.deleteCollection(memberId, list.key), {
    status: 403, code: 'caldav_collection_read_only',
  });
  davStore.deleteCollection(userId, list.key);
});

test('hosting stays independent when client calendar and tasks modules are disabled', () => {
  const permission = database.prepare(`INSERT INTO access_permissions
    (subject_type, subject_id, resource_type, resource_key, access)
    VALUES ('user', ?, 'module', ?, 'none')
    ON CONFLICT(subject_type, subject_id, resource_type, resource_key) DO UPDATE SET access = 'none'`);
  permission.run(String(memberId), 'calendar');
  permission.run(String(memberId), 'tasks');
  try {
    const list = newDavCollection('standalone-no-client-module', 'VTODO', memberId);
    const saved = davStore.writeObject(memberId, list.key, todoIcs({ uid: 'no-client-module@test' }), { href: 'a.ics' });
    assert.equal(davStore.listObjects(memberId, list.key).objects.length, 1);
    assert.equal(saved.info.readOnly, false);
    davStore.deleteCollection(memberId, list.key);
  } finally {
    database.prepare(`DELETE FROM access_permissions WHERE subject_type = 'user' AND subject_id = ?
      AND resource_type = 'module' AND resource_key IN ('calendar', 'tasks')`).run(String(memberId));
  }
});

test('isolation migration preserves explicit DAV snapshots without copying application defaults', async () => {
  const { default: Database } = await import('../server/utils/sqlite-driver.js');
  const { default: migration } = await import('../server/migrations/0306.ts');
  const conn = new Database(':memory:');
  try {
    conn.exec(`CREATE TABLE users (id INTEGER PRIMARY KEY);
      INSERT INTO users VALUES (1), (2);
      CREATE TABLE task_lists (id INTEGER PRIMARY KEY, name TEXT);
      INSERT INTO task_lists VALUES (1, 'iOS test');
      CREATE TABLE local_calendars (id INTEGER PRIMARY KEY, name TEXT, color TEXT);
      INSERT INTO local_calendars VALUES (1, 'Application default', '#ffffff');
      CREATE TABLE caldav_server_collection_paths (id INTEGER PRIMARY KEY, href TEXT, calendar_id INTEGER,
        task_list_id INTEGER, created_by INTEGER, created_at TEXT, created_via TEXT);
      INSERT INTO caldav_server_collection_paths VALUES
        (1, 'cal-1', 1, NULL, 1, '2026-12-12', 'application'),
        (2, 'ios-test', NULL, 1, 1, '2026-12-12', 'caldav');
      CREATE TABLE caldav_server_objects (collection_key TEXT, href TEXT, uid TEXT, raw_ics TEXT, etag TEXT, last_modified TEXT);
      INSERT INTO caldav_server_objects VALUES ('calendar:1', 'default.ics', 'default', 'keep legacy', 'a', '2026-12-12'),
        ('task-list:1', 'todo.ics', 'todo', 'keep raw ICS', 'b', '2026-12-12');
      CREATE TABLE caldav_server_collection_access (collection_id INTEGER, user_id INTEGER, access TEXT);
      INSERT INTO caldav_server_collection_access VALUES (2, 2, 'read');`);
    conn.exec(migration.up);
    assert.deepEqual(conn.prepare('SELECT href FROM dav_collections').all(), [{ href: 'ios-test' }]);
    assert.equal(conn.prepare('SELECT raw_ics FROM dav_objects').get().raw_ics, 'keep raw ICS');
    assert.equal(conn.prepare('SELECT access FROM dav_collection_access').get().access, 'read');
    assert.equal(conn.prepare('SELECT COUNT(*) AS n FROM caldav_server_objects').get().n, 2);
    assert.equal(conn.prepare('SELECT COUNT(*) AS n FROM task_lists').get().n, 1);
  } finally { conn.close(); }
});
