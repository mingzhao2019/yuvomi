/**
 * Protocol-level smoke tests for the embedded Radicale/Yuvomi server.
 *
 * `test-caldav-server.js` covers the application-side DAV integration
 * without a Python runtime. This file exercises the real public HTTP path so
 * regressions in Radicale discovery, collection properties, ETag handling or
 * VTODO transport cannot hide behind a green storage-only suite.
 *
 * The pinned Radicale virtualenv is present in the production image, but is
 * intentionally optional in a normal Node checkout.  When it is unavailable
 * the test is reported as skipped rather than installing anything or making
 * the ordinary focused test suite depend on Python.
 *
 * Run in the production-style image (or with YUVOMI_CALDAV_PYTHON set):
 *   npm run test:caldav-server-http
 */

process.env.SESSION_SECRET = process.env.SESSION_SECRET || 'test-secret';
process.env.DB_PATH = ':memory:';

import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tempDir } from './tmp-dir.js';
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';

function radicalePython() {
  const candidates = [
    process.env.YUVOMI_CALDAV_PYTHON,
    '/opt/yuvomi-radicale/bin/python',
  ].filter(Boolean);
  for (const candidate of candidates) {
    if (!existsSync(candidate)) continue;
    try {
      execFileSync(candidate, ['-c', 'import radicale'], { stdio: 'ignore' });
      return candidate;
    } catch {
      // Try the next explicitly configured/default runtime.
    }
  }
  return null;
}

const python = radicalePython();

if (!python) {
  console.warn(
    '# SKIP native CalDAV public HTTP smoke: no Python runtime containing radicale==3.9.2; '
    + 'set YUVOMI_CALDAV_PYTHON in a production-style environment to run it.',
  );
  test('native CalDAV public HTTP smoke (Radicale runtime unavailable)', {
    skip: 'set YUVOMI_CALDAV_PYTHON to a Python runtime containing radicale==3.9.2',
  }, () => {});
} else {
  process.env.YUVOMI_CALDAV_PYTHON = python;

  const { default: express } = await import('express');
  const dbmod = await import('../server/db.js');
  const database = dbmod.get();
  database.prepare('UPDATE caldav_server_settings SET enabled = 1 WHERE id = 1').run();
  const { hashPassword } = await import('../server/utils/password.js');
  const { ensureDefaultCalendar } = await import('../server/services/local-calendars.js');
  const {
    caldavWellKnownRouter,
    caldavDavRouter,
    caldavServerInternalRouter,
  } = await import('../server/routes/caldav-server.js');
  const { startRadicale, stopRadicale } = await import('../server/services/caldav-radicale.js');
  const { createCalDAVClient } = await import('../server/utils/caldav-client.js');
  const { createTasksApp } = await import('./tasks-app.js');

  /** @type {import('node:http').Server} */ let server;
  /** @type {string} */ let base;
  /** @type {number} */ let userId;
  /** @type {string} */ let username;
  /** @type {string} */ let password;
  /** @type {number} */ let calendarId;
  /** @type {string} */ let authHeader;
  /** @type {string} */ let nativeDirectory;

  const listen = (app) => new Promise((resolve) => {
    const handle = app.listen(0, '127.0.0.1', () => resolve(handle));
  });

  const close = (handle) => new Promise((resolve, reject) => {
    if (!handle) return resolve();
    handle.close((error) => error ? reject(error) : resolve());
  });

  const propfind = (depth = '0') => ({
    method: 'PROPFIND',
    headers: {
      Authorization: authHeader,
      Depth: depth,
      'Content-Type': 'application/xml; charset=utf-8',
      'User-Agent': 'CalendarAgent/1.0',
    },
    body: `<?xml version="1.0" encoding="utf-8"?>
      <D:propfind xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav"
        xmlns:ICAL="http://apple.com/ns/ical/">
        <D:prop>
          <D:displayname/>
          <D:resourcetype/>
          <D:getetag/>
          <D:current-user-privilege-set/>
          <D:supported-report-set/>
          <C:supported-calendar-component-set/>
          <C:calendar-description/>
          <C:calendar-timezone/>
          <ICAL:calendar-color/>
          <C:calendar-data/>
        </D:prop>
      </D:propfind>`,
  });

  const eventIcs = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Yuvomi//CalDAV HTTP Smoke//EN',
    'BEGIN:VEVENT',
    'UID:http-event-smoke@yuvomi.test',
    'DTSTAMP:20261124T080000Z',
    'DTSTART:20261201T090000Z',
    'DTEND:20261201T100000Z',
    'SUMMARY:HTTP smoke event',
    'END:VEVENT',
    'END:VCALENDAR',
  ].join('\r\n') + '\r\n';

  const todoIcs = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Yuvomi//CalDAV HTTP Smoke//EN',
    'BEGIN:VTODO',
    'UID:http-todo-smoke@yuvomi.test',
    'DTSTAMP:20261124T080000Z',
    'DTSTART;TZID=Asia/Tokyo:20261202T003000',
    'DUE:20261202T170000Z',
    'SUMMARY:HTTP smoke reminder',
    'STATUS:NEEDS-ACTION',
    'END:VTODO',
    'END:VCALENDAR',
  ].join('\r\n') + '\r\n';

  const untimedTodoIcs = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Yuvomi//CalDAV HTTP Smoke//EN',
    'BEGIN:VTODO',
    'UID:http-untimed-todo@yuvomi.test',
    'DTSTAMP:20261124T080000Z',
    'SUMMARY:没有日期的提醒事项',
    'STATUS:NEEDS-ACTION',
    'END:VTODO',
    'END:VCALENDAR',
  ].join('\r\n') + '\r\n';

  const intervalTwoIcs = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Yuvomi//CalDAV HTTP Smoke//EN',
    'BEGIN:VEVENT',
    'UID:http-interval-two@yuvomi.test',
    'DTSTAMP:20261124T080000Z',
    'DTSTART:20261123T090000Z',
    'DTEND:20261123T100000Z',
    'RRULE:FREQ=YEARLY;INTERVAL=2;COUNT=3',
    'RDATE:20271123T090000Z',
    'EXDATE:20301123T090000Z',
    'SUMMARY:隔两年重复的协议测试',
    'BEGIN:VALARM',
    'ACTION:DISPLAY',
    'DESCRIPTION:重复事件提醒',
    'TRIGGER:-P1D',
    'END:VALARM',
    'END:VEVENT',
    'END:VCALENDAR',
  ].join('\r\n') + '\r\n';

  const intervalTwoTodoIcs = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Yuvomi//CalDAV HTTP Smoke//EN',
    'BEGIN:VTODO',
    'UID:http-todo-interval-two@yuvomi.test',
    'DTSTAMP:20261124T080000Z',
    'DUE:20261124T170000Z',
    'RRULE:FREQ=YEARLY;INTERVAL=2;COUNT=3',
    'RDATE:20271124T170000Z',
    'EXDATE:20301124T170000Z',
    'SUMMARY:隔两年重复的提醒测试',
    'STATUS:NEEDS-ACTION',
    'BEGIN:VALARM',
    'ACTION:DISPLAY',
    'DESCRIPTION:提醒事项通知',
    'TRIGGER:-PT30M',
    'END:VALARM',
    'END:VTODO',
    'END:VCALENDAR',
  ].join('\r\n') + '\r\n';

  const calendarQuery = `<?xml version="1.0" encoding="utf-8"?>
    <C:calendar-query xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav">
      <D:prop><D:getetag/><C:calendar-data/></D:prop>
      <C:filter>
        <C:comp-filter name="VCALENDAR">
          <C:comp-filter name="VEVENT"/>
        </C:comp-filter>
      </C:filter>
    </C:calendar-query>`;

  const todoCalendarQuery = `<?xml version="1.0" encoding="utf-8"?>
    <C:calendar-query xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav">
      <D:prop><D:getetag/><C:calendar-data/></D:prop>
      <C:filter>
        <C:comp-filter name="VCALENDAR">
          <C:comp-filter name="VTODO"/>
        </C:comp-filter>
      </C:filter>
    </C:calendar-query>`;

  const todoCalendarQueryForRange = (start, end) => `<?xml version="1.0" encoding="utf-8"?>
    <C:calendar-query xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav">
      <D:prop><D:getetag/><C:calendar-data/></D:prop>
      <C:filter>
        <C:comp-filter name="VCALENDAR">
          <C:comp-filter name="VTODO">
            <C:time-range start="${start}" end="${end}"/>
          </C:comp-filter>
        </C:comp-filter>
      </C:filter>
    </C:calendar-query>`;

  const calendarQueryForRange = (start, end) => `<?xml version="1.0" encoding="utf-8"?>
    <C:calendar-query xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav">
      <D:prop><D:getetag/><C:calendar-data/></D:prop>
      <C:filter>
        <C:comp-filter name="VCALENDAR">
          <C:comp-filter name="VEVENT">
            <C:time-range start="${start}" end="${end}"/>
          </C:comp-filter>
        </C:comp-filter>
      </C:filter>
    </C:calendar-query>`;

  const calendarMultiget = (href) => `<?xml version="1.0" encoding="utf-8"?>
    <C:calendar-multiget xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav">
      <D:prop><D:getetag/><C:calendar-data/></D:prop>
      <D:href>${href}</D:href>
    </C:calendar-multiget>`;

  const syncReport = (token = '') => ({
    method: 'REPORT',
    headers: {
      Depth: '1',
      'Content-Type': 'application/xml; charset=utf-8',
      'User-Agent': 'DAVx5/4.4',
    },
    body: `<?xml version="1.0" encoding="utf-8"?>
      <D:sync-collection xmlns:D="DAV:">
        <D:sync-token>${token}</D:sync-token>
        <D:prop><D:getetag/></D:prop>
      </D:sync-collection>`,
  });

  async function request(path, init = {}) {
    const headers = new Headers(init.headers || {});
    if (!headers.has('Authorization')) headers.set('Authorization', authHeader);
    const response = await fetch(`${base}${path}`, { ...init, headers });
    return {
      status: response.status,
      headers: response.headers,
      body: await response.text(),
    };
  }

  before(async () => {
    nativeDirectory = tempDir('yuvomi-native-dav-test-');
    process.env.YUVOMI_DAV_STORAGE_DIR = nativeDirectory;
    username = 'caldav-http-smoke';
    password = 'caldav-http-smoke-password';
    const user = database.prepare(`
      INSERT INTO users (username, display_name, password_hash, role)
      VALUES (?, 'CalDAV HTTP Smoke', ?, 'admin')
    `).run(username, await hashPassword(password));
    userId = Number(user.lastInsertRowid);
    calendarId = Number(ensureDefaultCalendar(database).id);
    authHeader = `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}`;

    const app = express();
    // Keep both routers before any JSON parser, matching server/index.js.
    app.use('/.well-known/caldav', caldavWellKnownRouter);
    app.use('/.well-known/carddav', caldavWellKnownRouter);
    app.use('/dav', caldavDavRouter);
    app.use('/__internal/caldav', caldavServerInternalRouter);
    app.use(await createTasksApp({
      auth: (req, _res, next) => {
        req.authUserId = userId;
        req.authRole = 'admin';
        next();
      },
    }));
    server = await listen(app);
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    base = `http://127.0.0.1:${address.port}`;
    await startRadicale({ internalPort: address.port });
  });

  after(async () => {
    await stopRadicale();
    await close(server);
    await rm(nativeDirectory, { recursive: true, force: true });
  });

  test('redirects CalDAV discovery methods without requiring authentication', async () => {
    for (const method of ['GET', 'HEAD', 'OPTIONS', 'PROPFIND']) {
      const response = await fetch(`${base}/.well-known/caldav`, { method, redirect: 'manual' });
      assert.equal(response.status, 301, method);
      assert.equal(response.headers.get('location'), '/dav/', method);
      await response.arrayBuffer();
    }
    const discovered = await request('/.well-known/caldav', propfind('1'));
    assert.equal(discovered.status, 207, discovered.body);
    assert.match(discovered.body, new RegExp(`/dav/user-${userId}/`));
  });

  test('server starts empty and never exports application calendars', async () => {
    const home = await request(`/dav/user-${userId}/`, propfind('1'));
    assert.equal(home.status, 207, home.body);
    assert.doesNotMatch(home.body, /Yuvomi Tasks|supported-calendar-component-set[^>]*>[\s\S]*VTODO/);
    assert.doesNotMatch(home.body, new RegExp(`/cal-${calendarId}/`));
    const { createCalDAVClient } = await import('../server/utils/caldav-client.js');
    const client = await createCalDAVClient({ caldav_url: `${base}/dav/`, username, password });
    assert.deepEqual(await client.fetchCalendars(), []);
    const { addAccount, deleteAccount } = await import('../server/services/caldav-sync/accounts.js');
    const account = await addAccount(database, 'Empty server', `${base}/dav/`, username, password);
    assert.deepEqual(account.calendars, []);
    assert.equal(database.prepare('SELECT COUNT(*) AS n FROM caldav_calendar_selection').get().n, 0);
    deleteAccount(database, account.accountId);
    const { testConnection } = await import('../server/services/cardav-sync.js');
    const emptyCarddav = await testConnection(`${base}/dav/`, username, password);
    assert.deepEqual(emptyCarddav, { ok: true, addressbooks: [] });
  });

  test('DAV-created empty lists and objects stay isolated from client task data', async () => {
    const beforeLists = await request('/api/v1/tasks/lists');
    const beforeTasks = await request('/api/v1/tasks');
    const collection = `/dav/user-${userId}/ios-created-test/`;
    const created = await request(collection, {
      method: 'MKCALENDAR',
      headers: { 'Content-Type': 'application/xml; charset=utf-8', 'User-Agent': 'iOS dataaccessd' },
      body: `<?xml version="1.0" encoding="utf-8"?>
        <C:mkcalendar xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav">
          <D:set><D:prop>
            <D:displayname>test</D:displayname>
            <C:supported-calendar-component-set><C:comp name="VTODO"/></C:supported-calendar-component-set>
          </D:prop></D:set>
        </C:mkcalendar>`,
    });
    assert.equal(created.status, 201, created.body);

    const listed = await request('/api/v1/tasks/lists');
    assert.equal(listed.status, 200, listed.body);
    assert.deepEqual(JSON.parse(listed.body), JSON.parse(beforeLists.body));

    const home = await request(`/dav/user-${userId}/`, propfind('1'));
    assert.equal(home.status, 207, home.body);
    assert.match(home.body, /ios-created-test/);
    const put = await request(`${collection}test.ics`, {
      method: 'PUT',
      headers: { 'Content-Type': 'text/calendar; charset=utf-8', 'If-None-Match': '*' },
      body: todoIcs.replace('http-todo-smoke@yuvomi.test', 'ios-created-test@yuvomi.test'),
    });
    assert.equal(put.status, 201, put.body);
    const tasks = await request('/api/v1/tasks');
    assert.equal(tasks.status, 200, tasks.body);
    assert.deepEqual(JSON.parse(tasks.body), JSON.parse(beforeTasks.body));
    assert.equal(database.prepare('SELECT COUNT(*) AS n FROM caldav_accounts').get().n, 0);
    const removed = await request(collection, { method: 'DELETE' });
    assert.equal(removed.status, 200, removed.body);
  });

  test('discovers principal and both native collection component types', async () => {
    // Collections exist only after a client explicitly creates them.
    for (const [href, component, name] of [[`cal-${calendarId}`, 'VEVENT', 'Work'], ['tasks', 'VTODO', 'My reminders']]) {
      const created = await request(`/dav/user-${userId}/${href}/`, {
        method: 'MKCALENDAR', headers: { 'Content-Type': 'application/xml; charset=utf-8' },
        body: `<C:mkcalendar xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav"><D:set><D:prop>
          <D:displayname>${name}</D:displayname><C:supported-calendar-component-set><C:comp name="${component}"/></C:supported-calendar-component-set>
          </D:prop></D:set></C:mkcalendar>`,
      });
      assert.equal(created.status, 201, created.body);
    }
    const root = await request('/dav/', propfind('1'));
    assert.equal(root.status, 207, root.body);
    assert.match(root.body, new RegExp(`user-${userId}`));

    const principal = await request(`/dav/user-${userId}/`, propfind('1'));
    assert.equal(principal.status, 207, principal.body);
    assert.match(principal.body, new RegExp(`cal-${calendarId}`));
    assert.match(principal.body, /<[^>]*supported-calendar-component-set[^>]*>[\s\S]*VEVENT/);
    assert.match(principal.body, /supported-report-set/i);
    assert.match(principal.body, /sync-collection/i);
    assert.match(principal.body, /calendar-query/i);
    assert.match(principal.body, /calendar-multiget/i);
    assert.match(principal.body, /My reminders/);
    assert.match(principal.body, /tasks/);
    assert.match(principal.body, /VTODO/);
  });

  test('round-trips VEVENT over PUT, GET, REPORT and ETag conflict handling', async () => {
    const collection = `/dav/user-${userId}/cal-${calendarId}/`;
    const href = `${collection}http-event-smoke.ics`;
    const put = await request(href, {
      method: 'PUT',
      headers: {
        'Content-Type': 'text/calendar; charset=utf-8',
        'If-None-Match': '*',
        'User-Agent': 'CalendarAgent/1.0',
      },
      body: eventIcs,
    });
    assert.ok([201, 204].includes(put.status), put.body);
    assert.ok(put.headers.get('etag'), 'PUT must return an ETag');

    const fetched = await request(href, { headers: { 'User-Agent': 'CalendarAgent/1.0' } });
    assert.equal(fetched.status, 200, fetched.body);
    assert.match(fetched.body, /UID:http-event-smoke@yuvomi\.test/);
    const etag = fetched.headers.get('etag');
    assert.ok(etag);

    const report = await request(collection, {
      method: 'REPORT',
      headers: {
        Depth: '1',
        'Content-Type': 'application/xml; charset=utf-8',
        'User-Agent': 'CalendarAgent/1.0',
      },
      body: calendarQuery,
    });
    assert.equal(report.status, 207, report.body);
    assert.match(report.body, /http-event-smoke\.ics/);
    assert.match(report.body, /UID:http-event-smoke@yuvomi\.test/);

    const multiget = await request(collection, {
      method: 'REPORT',
      headers: {
        Depth: '1',
        'Content-Type': 'application/xml; charset=utf-8',
        'User-Agent': 'DAVx5/4.4',
      },
      body: calendarMultiget(`${base}${href}`),
    });
    assert.equal(multiget.status, 207, multiget.body);
    assert.match(multiget.body, /\/dav\/user-\d+\/cal-\d+\/http-event-smoke\.ics/);
    assert.match(multiget.body, /UID:http-event-smoke@yuvomi\.test/);

    const conflict = await request(href, {
      method: 'PUT',
      headers: {
        'Content-Type': 'text/calendar; charset=utf-8',
        'If-Match': '"stale-etag"',
        'User-Agent': 'CalendarAgent/1.0',
      },
      body: eventIcs.replace('HTTP smoke event', 'stale update'),
    });
    assert.equal(conflict.status, 412, conflict.body);

    const update = await request(href, {
      method: 'PUT',
      headers: {
        'Content-Type': 'text/calendar; charset=utf-8',
        'If-Match': etag,
        'User-Agent': 'Thunderbird/145.0',
      },
      body: eventIcs.replace('HTTP smoke event', 'updated event'),
    });
    assert.ok([200, 204].includes(update.status), update.body);
  });

  test('creates a native VEVENT collection, updates its metadata, moves and deletes an object', async () => {
    const collection = `/dav/user-${userId}/http-created-calendar/`;
    const mkcalendar = await request(collection, {
      method: 'MKCALENDAR',
      headers: {
        'Content-Type': 'application/xml; charset=utf-8',
        'User-Agent': 'Thunderbird/145.0',
      },
      body: `<?xml version="1.0" encoding="utf-8"?>
        <C:mkcalendar xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav"
          xmlns:ICAL="http://apple.com/ns/ical/">
          <D:set><D:prop>
            <D:displayname>HTTP created calendar</D:displayname>
            <C:calendar-description>Created by the protocol smoke test</C:calendar-description>
            <C:supported-calendar-component-set><C:comp name="VEVENT"/></C:supported-calendar-component-set>
            <ICAL:calendar-color>#102030</ICAL:calendar-color>
          </D:prop></D:set>
        </C:mkcalendar>`,
    });
    assert.ok([201, 204].includes(mkcalendar.status), mkcalendar.body);

    const metadata = await request(collection, propfind('0'));
    assert.equal(metadata.status, 207, metadata.body);
    assert.match(metadata.body, /HTTP created calendar/);
    assert.match(metadata.body, /#102030/i);

    const renamed = await request(collection, {
      method: 'PROPPATCH',
      headers: {
        'Content-Type': 'application/xml; charset=utf-8',
        'User-Agent': 'CalendarAgent/1.0',
      },
      body: `<?xml version="1.0" encoding="utf-8"?>
        <D:propertyupdate xmlns:D="DAV:" xmlns:ICAL="http://apple.com/ns/ical/">
          <D:set><D:prop>
            <D:displayname>HTTP renamed calendar</D:displayname>
            <ICAL:calendar-color>#203040</ICAL:calendar-color>
          </D:prop></D:set>
        </D:propertyupdate>`,
    });
    assert.equal(renamed.status, 207, renamed.body);
    const renamedMetadata = await request(collection, propfind('0'));
    assert.match(renamedMetadata.body, /HTTP renamed calendar/);
    assert.match(renamedMetadata.body, /#203040/i);

    const source = `/dav/user-${userId}/cal-${calendarId}/http-event-smoke.ics`;
    const moved = await request(source, {
      method: 'MOVE',
      headers: {
        Destination: `${base}${collection}moved-event.ics`,
        Overwrite: 'F',
        'User-Agent': 'Thunderbird/145.0',
      },
    });
    assert.ok([201, 204].includes(moved.status), moved.body);
    const movedObject = await request(`${collection}moved-event.ics`, {
      headers: { 'User-Agent': 'Thunderbird/145.0' },
    });
    assert.equal(movedObject.status, 200, movedObject.body);
    assert.match(movedObject.body, /UID:http-event-smoke@yuvomi\.test/);
    const sourceAfterMove = await request(source);
    assert.equal(sourceAfterMove.status, 404, sourceAfterMove.body);

    const deleted = await request(`${collection}moved-event.ics`, {
      method: 'DELETE',
      headers: { 'User-Agent': 'CalendarAgent/1.0' },
    });
    assert.equal(deleted.status, 200, deleted.body);
    const deletedObject = await request(`${collection}moved-event.ics`);
    assert.equal(deletedObject.status, 404, deletedObject.body);

    const deletedCollection = await request(collection, {
      method: 'DELETE',
      headers: { 'User-Agent': 'Thunderbird/145.0' },
    });
    assert.ok([200, 204].includes(deletedCollection.status), deletedCollection.body);
    const missingCollection = await request(collection, propfind('0'));
    assert.equal(missingCollection.status, 404, missingCollection.body);
  });

  test('round-trips a native VTODO through the public collection', async () => {
    const href = `/dav/user-${userId}/tasks/http-todo-smoke.ics`;
    const put = await request(href, {
      method: 'PUT',
      headers: {
        'Content-Type': 'text/calendar; charset=utf-8',
        'If-None-Match': '*',
        'User-Agent': 'Tasks.org/4.9 DAVx5',
      },
      body: todoIcs,
    });
    assert.ok([201, 204].includes(put.status), put.body);

    const fetched = await request(href, { headers: { 'User-Agent': 'Tasks.org/4.9' } });
    assert.equal(fetched.status, 200, fetched.body);
    assert.match(fetched.body, /UID:http-todo-smoke@yuvomi\.test/);
    assert.match(fetched.body, /DTSTART;TZID=Asia\/Tokyo:20261202T003000/);
    assert.match(fetched.body, /STATUS:NEEDS-ACTION/);

    const report = await request(`/dav/user-${userId}/tasks/`, {
      method: 'REPORT',
      headers: {
        Depth: '1',
        'Content-Type': 'application/xml; charset=utf-8',
        'User-Agent': 'Tasks.org/4.9 DAVx5',
      },
      body: todoCalendarQuery,
    });
    assert.equal(report.status, 207, report.body);
    assert.match(report.body, /http-todo-smoke\.ics/);
    assert.match(report.body, /UID:http-todo-smoke@yuvomi\.test/);

    const multiget = await request(`/dav/user-${userId}/tasks/`, {
      method: 'REPORT',
      headers: {
        Depth: '1',
        'Content-Type': 'application/xml; charset=utf-8',
        'User-Agent': 'DAVx5/4.4',
      },
      body: calendarMultiget(`${base}${href}`),
    });
    assert.equal(multiget.status, 207, multiget.body);
    assert.match(multiget.body, /\/dav\/user-\d+\/tasks\/http-todo-smoke\.ics/);
    assert.match(multiget.body, /UID:http-todo-smoke@yuvomi\.test/);
  });

  test('returns untimed VTODOs from a time-range calendar query', async () => {
    const href = `/dav/user-${userId}/tasks/http-untimed-todo.ics`;
    const put = await request(href, {
      method: 'PUT',
      headers: {
        'Content-Type': 'text/calendar; charset=utf-8',
        'If-None-Match': '*',
        'User-Agent': 'Tasks.org/4.9 DAVx5',
      },
      body: untimedTodoIcs,
    });
    assert.ok([201, 204].includes(put.status), put.body);

    const report = await request(`/dav/user-${userId}/tasks/`, {
      method: 'REPORT',
      headers: {
        Depth: '1',
        'Content-Type': 'application/xml; charset=utf-8',
        'User-Agent': 'DAVx5/4.4',
      },
      body: todoCalendarQueryForRange('20350101T000000Z', '20350201T000000Z'),
    });
    assert.equal(report.status, 207, report.body);
    assert.match(report.body, /http-untimed-todo\.ics/);
    assert.match(report.body, /UID:http-untimed-todo@yuvomi\.test/);
  });

  test('round-trips biennial VTODO recurrence, exceptions and VALARM', async () => {
    const href = `/dav/user-${userId}/tasks/http-todo-interval-two.ics`;
    const put = await request(href, {
      method: 'PUT',
      headers: {
        'Content-Type': 'text/calendar; charset=utf-8',
        'If-None-Match': '*',
        'User-Agent': 'Tasks.org/4.9 DAVx5',
      },
      body: intervalTwoTodoIcs,
    });
    assert.ok([201, 204].includes(put.status), put.body);

    const fetched = await request(href, { headers: { 'User-Agent': 'Tasks.org/4.9' } });
    assert.equal(fetched.status, 200, fetched.body);
    assert.match(fetched.body, /RRULE:FREQ=YEARLY;INTERVAL=2;COUNT=3/);
    assert.match(fetched.body, /RDATE:20271124T170000Z/);
    assert.match(fetched.body, /EXDATE:20301124T170000Z/);
    assert.match(fetched.body, /BEGIN:VALARM/);
    assert.match(fetched.body, /STATUS:NEEDS-ACTION/);
  });

  test('a complete VTODO PUT is authoritative, without application-side series rewriting', async () => {
    const href = `/dav/user-${userId}/tasks/http-todo-interval-two.ics`;
    const current = await request(href, { headers: { 'User-Agent': 'Tasks.org/4.9' } });
    assert.equal(current.status, 200, current.body);
    const etag = current.headers.get('etag');
    assert.ok(etag);

    const exception = [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'PRODID:-//Yuvomi//CalDAV HTTP Smoke//EN',
      'BEGIN:VTODO',
      'UID:http-todo-interval-two@yuvomi.test',
      'RECURRENCE-ID:20271124T170000Z',
      'DUE:20271124T180000Z',
      'SUMMARY:已调整的重复提醒例外',
      'STATUS:COMPLETED',
      'COMPLETED:20271124T180000Z',
      'END:VTODO',
      'END:VCALENDAR',
    ].join('\r\n') + '\r\n';
    const updated = await request(href, {
      method: 'PUT',
      headers: {
        'Content-Type': 'text/calendar; charset=utf-8',
        'If-Match': etag,
        'User-Agent': 'Tasks.org/4.9 DAVx5',
      },
      body: exception,
    });
    assert.ok([200, 204].includes(updated.status), updated.body);

    const fetched = await request(href, { headers: { 'User-Agent': 'Tasks.org/4.9' } });
    assert.equal(fetched.status, 200, fetched.body);
    assert.doesNotMatch(fetched.body, /RRULE:|RDATE:|EXDATE:/);
    assert.match(fetched.body, /SUMMARY:已调整的重复提醒例外/);
    assert.match(fetched.body, /RECURRENCE-ID:20271124T170000Z/);
    assert.match(fetched.body, /STATUS:COMPLETED/);
    assert.doesNotMatch(fetched.body, /BEGIN:VALARM/);
  });

  test('preserves隔两年 recurrence, exceptions and VALARM through time-range REPORT', async () => {
    const collection = `/dav/user-${userId}/cal-${calendarId}/`;
    const href = `${collection}http-interval-two.ics`;
    const put = await request(href, {
      method: 'PUT',
      headers: {
        'Content-Type': 'text/calendar; charset=utf-8',
        'If-None-Match': '*',
        'User-Agent': 'CalendarAgent/1.0',
      },
      body: intervalTwoIcs,
    });
    assert.ok([201, 204].includes(put.status), put.body);

    const fetched = await request(href);
    assert.equal(fetched.status, 200, fetched.body);
    assert.match(fetched.body, /RRULE:FREQ=YEARLY;INTERVAL=2;COUNT=3/);
    assert.match(fetched.body, /RDATE:20271123T090000Z/);
    assert.match(fetched.body, /EXDATE:20301123T090000Z/);
    assert.match(fetched.body, /BEGIN:VALARM/);

    const inRruleYear = await request(collection, {
      method: 'REPORT',
      headers: {
        Depth: '1',
        'Content-Type': 'application/xml; charset=utf-8',
        'User-Agent': 'CalendarAgent/1.0',
      },
      body: calendarQueryForRange('20281101T000000Z', '20281201T000000Z'),
    });
    assert.equal(inRruleYear.status, 207, inRruleYear.body);
    assert.match(inRruleYear.body, /http-interval-two\.ics/);

    const inRdateYear = await request(collection, {
      method: 'REPORT',
      headers: {
        Depth: '1',
        'Content-Type': 'application/xml; charset=utf-8',
        'User-Agent': 'CalendarAgent/1.0',
      },
      body: calendarQueryForRange('20271101T000000Z', '20271201T000000Z'),
    });
    assert.equal(inRdateYear.status, 207, inRdateYear.body);
    assert.match(inRdateYear.body, /http-interval-two\.ics/);

    const excludedYear = await request(collection, {
      method: 'REPORT',
      headers: {
        Depth: '1',
        'Content-Type': 'application/xml; charset=utf-8',
        'User-Agent': 'CalendarAgent/1.0',
      },
      body: calendarQueryForRange('20301101T000000Z', '20301201T000000Z'),
    });
    assert.equal(excludedYear.status, 207, excludedYear.body);
    assert.doesNotMatch(excludedYear.body, /http-interval-two\.ics/);
  });

  test('reports MOVE as a sync-token deletion plus target insertion', async () => {
    const collection = `/dav/user-${userId}/cal-${calendarId}/`;
    const source = `${collection}http-sync-source.ics`;
    const target = `${collection}http-sync-target.ics`;
    const put = await request(source, {
      method: 'PUT',
      headers: {
        'Content-Type': 'text/calendar; charset=utf-8',
        'If-None-Match': '*',
        'User-Agent': 'DAVx5/4.4',
      },
      body: eventIcs.replace(/http-event-smoke/g, 'http-sync-smoke'),
    });
    assert.ok([201, 204].includes(put.status), put.body);

    const initial = await request(collection, syncReport());
    assert.equal(initial.status, 207, initial.body);
    assert.match(initial.body, /http-sync-source\.ics/);
    const token = initial.body.match(/<[^>]*sync-token[^>]*>([^<]+)<\/[^>]*sync-token>/i)?.[1];
    assert.ok(token, `initial sync response must contain a token: ${initial.body}`);

    const moved = await request(source, {
      method: 'MOVE',
      headers: {
        Destination: `${base}${target}`,
        Overwrite: 'F',
        'User-Agent': 'DAVx5/4.4',
      },
    });
    assert.equal(moved.status, 201, moved.body);

    const delta = await request(collection, syncReport(token));
    assert.equal(delta.status, 207, delta.body);
    assert.match(delta.body, /http-sync-source\.ics/);
    assert.match(delta.body, /http-sync-target\.ics/);
    assert.match(delta.body, /404 Not Found/);

    const deleted = await request(target, {
      method: 'DELETE',
      headers: { 'User-Agent': 'DAVx5/4.4' },
    });
    assert.equal(deleted.status, 200, deleted.body);
  });

  test('works through Yuvomi\'s tsdav client for VEVENT and VTODO lifecycle', async () => {
    const homeProperties = await request(`/dav/user-${userId}/`, {
      method: 'PROPFIND',
      headers: {
        Depth: '0',
        'Content-Type': 'application/xml; charset=utf-8',
        'User-Agent': 'tsdav/2.5.0',
      },
      body: `<?xml version="1.0" encoding="utf-8"?>
        <D:propfind xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav">
          <D:prop><C:calendar-home-set/></D:prop>
        </D:propfind>`,
    });
    assert.equal(homeProperties.status, 207, homeProperties.body);
    assert.match(homeProperties.body, /calendar-home-set/i, homeProperties.body);
    assert.match(homeProperties.body, new RegExp(`/dav/user-${userId}/`), homeProperties.body);

    const eventPut = await request(`/dav/user-${userId}/cal-${calendarId}/tsdav-event.ics`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'text/calendar; charset=utf-8',
        'If-None-Match': '*',
        'User-Agent': 'tsdav/2.5.0',
      },
      body: eventIcs.replace('http-event-smoke@yuvomi.test', 'tsdav-event@yuvomi.test'),
    });
    assert.ok([201, 204].includes(eventPut.status), eventPut.body);
    const todoPut = await request(`/dav/user-${userId}/tasks/tsdav-todo.ics`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'text/calendar; charset=utf-8',
        'If-None-Match': '*',
        'User-Agent': 'tsdav/2.5.0',
      },
      body: todoIcs.replace('http-todo-smoke@yuvomi.test', 'tsdav-todo@yuvomi.test'),
    });
    assert.ok([201, 204].includes(todoPut.status), todoPut.body);

    const client = await createCalDAVClient({
      caldav_url: `${base}/`,
      username,
      password,
    });
    const calendars = await client.fetchCalendars();
    const eventCalendar = calendars.find((calendar) => calendar.url.endsWith(`/cal-${calendarId}/`));
    const todoCalendar = calendars.find((calendar) => calendar.url.endsWith('/tasks/'));
    assert.ok(eventCalendar, `tsdav did not discover the native VEVENT calendar: ${JSON.stringify(calendars)}`);
    assert.ok(todoCalendar, `tsdav did not discover the native VTODO calendar: ${JSON.stringify(calendars)}`);

    const events = await client.fetchCalendarObjects({ calendar: eventCalendar });
    assert.ok(events.some((object) => object.data?.includes('UID:tsdav-event@yuvomi.test')));

    const clientEventData = eventIcs.replace('http-event-smoke@yuvomi.test', 'tsdav-client-event@yuvomi.test');
    const clientEventCreate = await client.createCalendarObject({
      calendar: eventCalendar,
      filename: 'tsdav-client-event.ics',
      iCalString: clientEventData,
    });
    assert.equal(clientEventCreate.ok, true, JSON.stringify(clientEventCreate));
    const createdEvents = await client.fetchCalendarObjects({ calendar: eventCalendar });
    const createdEvent = createdEvents.find((object) => object.data?.includes('UID:tsdav-client-event@yuvomi.test'));
    assert.ok(createdEvent?.etag, `tsdav did not read back its created VEVENT: ${JSON.stringify(createdEvents)}`);
    const clientEventUpdate = await client.updateCalendarObject({
      calendarObject: {
        url: createdEvent.url,
        etag: createdEvent.etag,
        data: createdEvent.data.replace('HTTP smoke event', 'tsdav client updated event'),
      },
    });
    assert.equal(clientEventUpdate.ok, true, JSON.stringify(clientEventUpdate));
    const updatedEvents = await client.fetchCalendarObjects({ calendar: eventCalendar });
    const updatedEvent = updatedEvents.find((object) => object.data?.includes('UID:tsdav-client-event@yuvomi.test'));
    assert.match(updatedEvent?.data || '', /tsdav client updated event/);
    const clientEventDelete = await client.deleteCalendarObject({
      calendarObject: { url: updatedEvent.url, etag: updatedEvent.etag },
    });
    assert.equal(clientEventDelete.ok, true, JSON.stringify(clientEventDelete));

    const todos = await client.fetchCalendarObjects({
      calendar: todoCalendar,
      filters: [{
        'comp-filter': {
          _attributes: { name: 'VCALENDAR' },
          'comp-filter': { _attributes: { name: 'VTODO' } },
        },
      }],
    });
    assert.ok(todos.some((object) => object.data?.includes('UID:tsdav-todo@yuvomi.test')));

    const clientTodoCreate = await client.createCalendarObject({
      calendar: todoCalendar,
      filename: 'tsdav-client-todo.ics',
      iCalString: todoIcs.replace('http-todo-smoke@yuvomi.test', 'tsdav-client-todo@yuvomi.test'),
    });
    assert.equal(clientTodoCreate.ok, true, JSON.stringify(clientTodoCreate));
    const createdTodos = await client.fetchCalendarObjects({ calendar: todoCalendar, filters: [{
      'comp-filter': {
        _attributes: { name: 'VCALENDAR' },
        'comp-filter': { _attributes: { name: 'VTODO' } },
      },
    }] });
    const createdTodo = createdTodos.find((object) => object.data?.includes('UID:tsdav-client-todo@yuvomi.test'));
    assert.ok(createdTodo?.etag, `tsdav did not read back its created VTODO: ${JSON.stringify(createdTodos)}`);
    const clientTodoDelete = await client.deleteCalendarObject({
      calendarObject: { url: createdTodo.url, etag: createdTodo.etag },
    });
    assert.equal(clientTodoDelete.ok, true, JSON.stringify(clientTodoDelete));
  });

  test('Yuvomi only imports server data after a manually named CalDAV account and list selection', async () => {
    const { addAccount } = await import('../server/services/caldav-sync/accounts.js');
    const reminders = await import('../server/services/caldav-reminders-sync.js');
    const before = database.prepare('SELECT COUNT(*) AS n FROM tasks').get().n;
    const name = '我自己起的来源名';
    const account = await addAccount(database, name, `${base}/dav/`, username, password);
    const accountId = account.accountId;
    assert.ok(accountId);
    const lists = await reminders.getReminderLists(database, accountId, { refresh: true });
    const selected = lists.find((/** @type {{listUrl: string, enabled: boolean}} */ list) => list.listUrl.endsWith('/tasks/'));
    assert.ok(selected);
    assert.equal(selected.enabled, false, 'account discovery must not enable sync automatically');
    await reminders.sync();
    assert.equal(database.prepare('SELECT COUNT(*) AS n FROM tasks').get().n, before);
    reminders.updateReminderSelection(database, accountId, selected.listUrl, { enabled: true, targetModule: 'tasks' });
    await reminders.sync();
    const imported = /** @type {Array<{id: number, external_uid: string, external_source: string}>} */ (
      database.prepare("SELECT * FROM tasks WHERE external_source = 'caldav' AND external_account_id = ?").all(accountId)
    );
    assert.ok(imported.some((task) => task.external_uid === 'http-todo-smoke@yuvomi.test'));
    assert.equal(imported.some((task) => task.external_source === 'caldav-server'), false);
    const catalog = await request('/api/v1/tasks/lists');
    assert.ok(JSON.parse(catalog.body).data.some((/** @type {{provider: string, account_name: string}} */ list) => list.provider === 'caldav' && list.account_name === name));
    const serverObject = await request(`/dav/user-${userId}/tasks/http-todo-smoke.ics`);
    assert.equal(serverObject.status, 200);
    assert.match(serverObject.body, /UID:http-todo-smoke@yuvomi.test/);

    const mirror = imported.find((task) => task.external_uid === 'http-todo-smoke@yuvomi.test');
    assert.ok(mirror);
    const completed = await request(`/api/v1/tasks/${mirror.id}/status`, {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ status: 'done' }),
    });
    assert.equal(completed.status, 200, completed.body);
    await reminders.sync();
    const updatedOnServer = await request(`/dav/user-${userId}/tasks/http-todo-smoke.ics`);
    assert.equal(updatedOnServer.status, 200);
    assert.match(updatedOnServer.body, /STATUS:COMPLETED/);
    assert.equal(database.prepare("SELECT COUNT(*) AS n FROM tasks WHERE external_source = 'caldav-server'").get().n, 0);
  });

  test('native storage accepts Apple alarm UIDs and preserves task dates, recurrence and stale-write conflicts', async () => {
    const path = `/dav/user-${userId}/apple-interop/`;
    const created = await request(path, {
      method: 'MKCALENDAR', headers: { 'Content-Type': 'application/xml' },
      body: `<C:mkcalendar xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav"><D:set><D:prop>
        <D:displayname>Apple interoperability</D:displayname>
        <C:supported-calendar-component-set><C:comp name="VTODO"/></C:supported-calendar-component-set>
        </D:prop></D:set></C:mkcalendar>`,
    });
    assert.equal(created.status, 201, created.body);
    const raw = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Apple Inc.//iOS//EN',
      'BEGIN:VTODO', 'UID:apple-recurring@test', 'DTSTAMP:20261215T060000Z',
      'DTSTART;TZID=Europe/Helsinki:20261215T090000', 'DUE;TZID=Europe/Helsinki:20261215T100000',
      'RRULE:FREQ=DAILY;COUNT=3', 'EXDATE;TZID=Europe/Helsinki:20261216T090000',
      'SUMMARY:Apple recurrence', 'X-APPLE-SORT-ORDER:42',
      'BEGIN:VALARM', 'UID:apple-alarm@test', 'X-WR-ALARMUID:apple-alarm@test',
      'ACTION:DISPLAY', 'TRIGGER:-PT15M', 'DESCRIPTION:Reminder', 'END:VALARM', 'END:VTODO',
      'BEGIN:VTODO', 'UID:apple-recurring@test', 'DTSTAMP:20261215T060000Z',
      'RECURRENCE-ID;TZID=Europe/Helsinki:20261217T090000', 'DUE;TZID=Europe/Helsinki:20261217T110000',
      'SUMMARY:Rescheduled occurrence', 'END:VTODO', 'END:VCALENDAR', ''].join('\r\n');
    const put = await request(`${path}apple.ics`, { method: 'PUT',
      headers: { 'Content-Type': 'text/calendar', 'If-None-Match': '*', 'User-Agent': 'iOS dataaccessd' }, body: raw });
    assert.equal(put.status, 201, put.body);
    const fetched = await request(`${path}apple.ics`, { headers: { 'User-Agent': 'Tasks.org/4.9' } });
    assert.equal(fetched.status, 200, fetched.body);
    for (const field of ['UID:apple-alarm@test', 'DTSTART;TZID=Europe/Helsinki:20261215T090000',
      'DUE;TZID=Europe/Helsinki:20261215T100000', 'RRULE:FREQ=DAILY;COUNT=3',
      'EXDATE;TZID=Europe/Helsinki:20261216T090000', 'RECURRENCE-ID;TZID=Europe/Helsinki:20261217T090000',
      'X-APPLE-SORT-ORDER:42']) assert.ok(fetched.body.includes(field), field);
    const changed = await request(`${path}apple.ics`, { method: 'PUT', headers: {
      'Content-Type': 'text/calendar', 'If-Match': fetched.headers.get('etag'), 'User-Agent': 'Thunderbird/145.0',
    }, body: fetched.body.replace('SUMMARY:Apple recurrence', 'SUMMARY:Edited in another client') });
    assert.equal(changed.status, 204, changed.body);
    const conflict = await request(`${path}apple.ics`, { method: 'PUT', headers: {
      'Content-Type': 'text/calendar', 'If-Match': fetched.headers.get('etag'), 'User-Agent': 'iOS dataaccessd',
    }, body: raw });
    assert.equal(conflict.status, 412, conflict.body);
    const final = await request(`${path}apple.ics`);
    assert.match(final.body, /SUMMARY:Edited in another client/);
    assert.match(final.body, /RRULE:FREQ=DAILY;COUNT=3/);
    assert.match(final.body, /UID:apple-alarm@test/);
    const { parseVTODO } = await import('../server/services/ics-parser.js');
    const parsed = parseVTODO(final.body).find(todo => !todo.override);
    assert.ok(parsed);
    assert.equal(parsed.dtstartDate, '2026-12-15');
    assert.equal(parsed.dtstart, '2026-12-15T07:00:00Z');
    assert.equal(parsed.due, '2026-12-15T08:00:00Z');
    assert.equal(parsed.rrule, 'FREQ=DAILY;COUNT=3');
    assert.equal('seriesExceptions' in parsed && parsed.seriesExceptions, true);
    const reminders = await import('../server/services/caldav-reminders-sync.js');
    const accountId = database.prepare('SELECT id FROM caldav_accounts ORDER BY id DESC LIMIT 1').get().id;
    const lists = await reminders.getReminderLists(database, accountId, { refresh: true });
    const selected = lists.find((/** @type {{listUrl: string}} */ list) => list.listUrl.endsWith('/apple-interop/'));
    assert.ok(selected);
    reminders.updateReminderSelection(database, accountId, selected.listUrl, { enabled: true, targetModule: 'tasks' });
    await reminders.sync();
    const mirror = database.prepare('SELECT * FROM tasks WHERE external_uid = ?').get('apple-recurring@test');
    assert.equal(mirror.start_date, '2026-12-15');
    assert.equal(mirror.external_rrule, 'FREQ=DAILY;COUNT=3');
    const { householdTimeZone, utcToWall } = await import('../server/utils/timezone.js');
    const expectedDue = utcToWall('2026-12-15T08:00:00Z', householdTimeZone(database));
    assert.ok(expectedDue);
    assert.equal(mirror.due_date, expectedDue.date);
    assert.equal(mirror.due_time, expectedDue.time.slice(0, 5));
    const completion = await request(`/api/v1/tasks/${mirror.id}/status`, { method: 'PATCH',
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ status: 'done' }) });
    assert.equal(completion.status, 409, completion.body);
    assert.equal(JSON.parse(completion.body).reason, 'task_foreign_series');
    const stillOriginal = await request(`${path}apple.ics`);
    assert.equal(stillOriginal.body, final.body, 'a refused completion must not rewrite the series');
    // A supported recurrence must also complete through the real native server,
    // advancing its master rather than ending the entire series.
    const { todayKey, shiftDateKey } = await import('../server/utils/timezone.js');
    const today = todayKey(database);
    const nextDay = shiftDateKey(today, 1).replaceAll('-', '');
    const simple = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'BEGIN:VTODO', 'UID:apple-simple@test',
      'DTSTAMP:20261215T060000Z', `DTSTART;VALUE=DATE:${today.replaceAll('-', '')}`,
      `DUE;VALUE=DATE:${today.replaceAll('-', '')}`, 'RRULE:FREQ=DAILY',
      'SUMMARY:Simple Apple recurrence', 'STATUS:NEEDS-ACTION', 'BEGIN:VALARM', 'UID:simple-alarm@test',
      'ACTION:DISPLAY', 'TRIGGER:-PT15M', 'DESCRIPTION:Reminder', 'END:VALARM', 'END:VTODO', 'END:VCALENDAR', ''].join('\r\n');
    const simplePut = await request(`${path}simple.ics`, { method: 'PUT',
      headers: { 'Content-Type': 'text/calendar', 'If-None-Match': '*', 'User-Agent': 'iOS dataaccessd' }, body: simple });
    assert.equal(simplePut.status, 201, simplePut.body);
    await reminders.sync();
    const simpleMirror = database.prepare('SELECT id,is_recurring FROM tasks WHERE external_uid = ?').get('apple-simple@test');
    assert.equal(simpleMirror.is_recurring, 1);
    const finished = await request(`/api/v1/tasks/${simpleMirror.id}/status`, { method: 'PATCH',
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ status: 'done' }) });
    assert.equal(finished.status, 200, finished.body);
    await reminders.sync();
    const advanced = await request(`${path}simple.ics`, { headers: { 'User-Agent': 'iOS dataaccessd' } });
    assert.equal(advanced.status, 200, advanced.body);
    assert.match(advanced.body, /UID:apple-simple@test/);
    assert.match(advanced.body, /RRULE:FREQ=DAILY/);
    assert.match(advanced.body, /STATUS:NEEDS-ACTION/);
    assert.ok(advanced.body.includes(`DUE;VALUE=DATE:${nextDay}`), advanced.body);
    assert.match(advanced.body, /UID:simple-alarm@test/);
    assert.doesNotMatch(advanced.body, /STATUS:COMPLETED/);
    assert.equal(database.prepare('SELECT COUNT(*) AS n FROM dav_objects').get().n, 0);
    assert.equal((await request(path, { method: 'DELETE' })).status, 200);
  });

  test('native CardDAV stores contacts independently and advertises addressbook discovery', async () => {
    const discovery = await fetch(`${base}/.well-known/carddav`, { method: 'PROPFIND', redirect: 'manual' });
    assert.equal(discovery.status, 301);
    assert.equal(discovery.headers.get('location'), '/dav/');
    await discovery.arrayBuffer();
    const path = `/dav/user-${userId}/contacts-test/`;
    const created = await request(path, { method: 'MKCOL', headers: { 'Content-Type': 'application/xml' },
      body: `<D:mkcol xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:carddav"><D:set><D:prop>
        <D:resourcetype><D:collection/><C:addressbook/></D:resourcetype><D:displayname>Contacts</D:displayname>
        </D:prop></D:set></D:mkcol>` });
    assert.equal(created.status, 201, created.body);
    const before = database.prepare('SELECT COUNT(*) AS n FROM contacts').get().n;
    const put = await request(`${path}test.vcf`, { method: 'PUT', headers: { 'Content-Type': 'text/vcard', 'If-None-Match': '*' },
      body: 'BEGIN:VCARD\r\nVERSION:3.0\r\nUID:native-contact@test\r\nFN:Native test contact\r\nN:Contact;Test;;;\r\nEND:VCARD\r\n' });
    assert.equal(put.status, 201, put.body);
    const fetched = await request(`${path}test.vcf`);
    assert.equal(fetched.status, 200, fetched.body);
    assert.match(fetched.body, /UID:native-contact@test/);
    const report = await request(path, { method: 'REPORT', headers: { 'Content-Type': 'application/xml', Depth: '1' },
      body: `<C:addressbook-query xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:carddav">
        <D:prop><D:getetag/><C:address-data/></D:prop><C:filter/></C:addressbook-query>` });
    assert.equal(report.status, 207, report.body);
    assert.match(report.body, /native-contact@test/);
    assert.equal(database.prepare('SELECT COUNT(*) AS n FROM contacts').get().n, before);
    const { createNativeDavManagement } = await import('../server/services/caldav-native-management.ts');
    const management = createNativeDavManagement(database);
    const listed = await management.listCollectionMetadata(userId);
    const addressbook = listed.find(row => row.href === 'contacts-test');
    assert.ok(addressbook);
    assert.equal(addressbook?.component, 'VCARD');
    assert.equal(addressbook.object_count, 1);
    const renamed = await management.updateCollectionMetadata(userId, 'contacts-test', { 'D:displayname': 'Renamed contacts' });
    assert.equal(renamed.display_name, 'Renamed contacts');
    await management.deleteCollectionByHref(userId, 'contacts-test', 'VCARD');
    assert.equal((await request(`${path}test.vcf`)).status, 404);
  });

  test('native collection grants do not bypass ownership, and metadata management never writes object tables', async () => {
    const { createNativeDavManagement } = await import('../server/services/caldav-native-management.ts');
    const management = createNativeDavManagement(database);
    const memberName = 'native-dav-member';
    const member = database.prepare(`INSERT INTO users (username, display_name, password_hash, role)
      SELECT ?, 'Native DAV Member', password_hash, 'member' FROM users WHERE id = ?`).run(memberName, userId);
    const memberId = Number(member.lastInsertRowid);
    const memberAuth = `Basic ${Buffer.from(`${memberName}:${password}`).toString('base64')}`;
    const href = 'tasks';
    const path = `/dav/user-${userId}/${href}/http-todo-smoke.ics`;
    const denied = await request(path, { headers: { Authorization: memberAuth } });
    assert.equal(denied.status, 403);
    await management.replaceCollectionAccessByHref(userId, href, [{ user_id: memberId, access: 'read' }]);
    const readable = await request(path, { headers: { Authorization: memberAuth } });
    assert.equal(readable.status, 200, readable.body);
    const writeDenied = await request(path, { method: 'PUT', headers: {
      Authorization: memberAuth, 'Content-Type': 'text/calendar', 'If-Match': readable.headers.get('etag'),
    }, body: readable.body });
    assert.equal(writeDenied.status, 403);
    await assert.rejects(() => management.updateCollectionMetadata(memberId, `user-${userId}/${href}`, { 'D:displayname': 'Not allowed' }), { status: 403 });
    const visible = await management.listCollectionMetadata(memberId);
    assert.ok(visible.some(row => row.href === `user-${userId}/${href}` && row.read_only));
    await management.replaceCollectionAccessByHref(userId, href, [{ user_id: memberId, access: 'write' }]);
    const write = await request(path, { method: 'PUT', headers: {
      Authorization: memberAuth, 'Content-Type': 'text/calendar', 'If-Match': readable.headers.get('etag'),
    }, body: readable.body });
    assert.equal(write.status, 204, write.body);
    await management.replaceCollectionAccessByHref(userId, href, []);
    const revoked = await request(path, { headers: { Authorization: memberAuth } });
    assert.equal(revoked.status, 403);
    assert.equal(database.prepare('SELECT COUNT(*) AS n FROM dav_collections').get().n, 0);
    assert.equal(database.prepare('SELECT COUNT(*) AS n FROM dav_objects').get().n, 0);
  });

  test('native management rejects unsafe collection paths before making a DAV request', async () => {
    const { createNativeDavManagement } = await import('../server/services/caldav-native-management.ts');
    const management = createNativeDavManagement(database);
    for (const href of ['..', 'bad\\path', 'bad\u0000path', 'bad\npath', 'bad\u007fpath']) {
      await assert.rejects(() => management.getCollectionAccessByHref(userId, href), {
        status: 400, code: 'caldav_invalid_collection_href',
      });
    }
  });

  test('native storage overrides reject relative directories and configuration line breaks', async () => {
    const { getNativeDavDirectory } = await import('../server/services/caldav-radicale.js');
    const original = process.env.YUVOMI_DAV_STORAGE_DIR;
    try {
      for (const directory of ['relative', '/tmp/native\nother', '/tmp/native\rother']) {
        process.env.YUVOMI_DAV_STORAGE_DIR = directory;
        assert.throws(() => getNativeDavDirectory(), /absolute persistent directory/);
      }
    } finally {
      process.env.YUVOMI_DAV_STORAGE_DIR = original;
    }
  });

  test('a native write grant permits object edits but never collection administration', async () => {
    const { createNativeDavManagement } = await import('../server/services/caldav-native-management.ts');
    const management = createNativeDavManagement(database);
    const member = database.prepare('SELECT id FROM users WHERE username = ?').get('native-dav-member');
    const memberAuth = `Basic ${Buffer.from(`native-dav-member:${password}`).toString('base64')}`;
    const path = `/dav/user-${userId}/grant-boundary/`;
    const created = await request(path, { method: 'MKCALENDAR', headers: { 'Content-Type': 'application/xml' },
      body: '<C:mkcalendar xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav"><D:set><D:prop><C:supported-calendar-component-set><C:comp name="VTODO"/></C:supported-calendar-component-set></D:prop></D:set></C:mkcalendar>' });
    assert.equal(created.status, 201, created.body);
    const raw = todoIcs.replaceAll('http-todo-smoke', 'grant-boundary');
    const put = await request(`${path}one.ics`, { method: 'PUT',
      headers: { 'Content-Type': 'text/calendar', 'If-None-Match': '*' }, body: raw });
    assert.equal(put.status, 201, put.body);
    await management.replaceCollectionAccessByHref(userId, 'grant-boundary', [{ user_id: member.id, access: 'write' }]);
    const read = await request(`${path}one.ics`, { headers: { Authorization: memberAuth } });
    assert.equal(read.status, 200, read.body);
    const edit = await request(`${path}one.ics`, { method: 'PUT', headers: {
      Authorization: memberAuth, 'Content-Type': 'text/calendar', 'If-Match': read.headers.get('etag'),
    }, body: read.body });
    assert.equal(edit.status, 204, edit.body);
    const rename = await request(path, { method: 'PROPPATCH', headers: {
      Authorization: memberAuth, 'Content-Type': 'application/xml',
    }, body: '<D:propertyupdate xmlns:D="DAV:"><D:set><D:prop><D:displayname>Not the owner</D:displayname></D:prop></D:set></D:propertyupdate>' });
    assert.equal(rename.status, 403, rename.body);
    const replace = await request(path, { method: 'PUT', headers: {
      Authorization: memberAuth, 'Content-Type': 'text/calendar',
    }, body: raw });
    assert.equal(replace.status, 403, replace.body);
    assert.equal((await request(path, { method: 'DELETE', headers: { Authorization: memberAuth } })).status, 403);
    const retained = await request(`${path}one.ics`);
    assert.equal(retained.status, 200, retained.body);
    assert.equal(retained.body, read.body);
    await management.deleteCollectionByHref(userId, 'grant-boundary');
  });

  test('native objects and sync tokens survive a Radicale process restart; retired storage endpoints are absent', async () => {
    const { getRadicaleTarget } = await import('../server/services/caldav-radicale.js');
    const target = getRadicaleTarget();
    const forged = await fetch(`http://${target.host}:${target.port}/user-${userId}/`, {
      method: 'PROPFIND', headers: { 'X-Remote-User': `user-${userId}`, Depth: '0' },
    });
    assert.ok([401, 403].includes(forged.status), 'an untrusted remote-user header must not authorize access');
    await forged.arrayBuffer();
    const path = `/dav/user-${userId}/tasks/http-todo-smoke.ics`;
    const before = await request(path);
    assert.equal(before.status, 200, before.body);
    const initial = await request(`/dav/user-${userId}/tasks/`, syncReport());
    assert.equal(initial.status, 207, initial.body);
    const token = initial.body.match(/<[^>]*sync-token[^>]*>([^<]+)<\/[^>]*sync-token>/i)?.[1];
    assert.ok(token);
    await stopRadicale();
    await startRadicale({ internalPort: Number(new URL(base).port) });
    const after = await request(path);
    assert.equal(after.status, 200, after.body);
    assert.equal(after.body, before.body);
    assert.equal(after.headers.get('etag'), before.headers.get('etag'));
    const incremental = await request(`/dav/user-${userId}/tasks/`, syncReport(token));
    assert.equal(incremental.status, 207, incremental.body);
    assert.doesNotMatch(incremental.body, /http-todo-smoke\.ics/);
    assert.equal(database.prepare('SELECT COUNT(*) AS n FROM dav_objects').get().n, 0);
  });
}
