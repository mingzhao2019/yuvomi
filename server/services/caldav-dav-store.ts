/** Independent CalDAV storage. Only account identity is shared with Yuvomi.
 * No application task/calendar rows, projections, defaults, or sync accounts.
 * Radicale owns protocol validation; complete ICS is stored without rewriting.
 */
import { createHash, randomUUID } from 'node:crypto';
import { withTx } from '../db/tx.ts';
import { canSignIn, isSplitExpenseGuest } from '../auth/users-shared.ts';
import { activeAccountSql } from './account-state.js';
import { actorForUser, authorize } from '../authorize/index.ts';
import type { SqliteDatabase } from '../db/handle.ts';

type Collection = { id: number; href: string; component: string; props_json: string; created_by: number | null };
type DavObject = { href: string; uid: string; raw_ics: string; etag: string; last_modified: string };
type Props = Record<string, unknown>;
type Context = { clientProfile?: unknown };
type WriteOptions = Context & { href?: unknown; ifMatch?: string | null; ifNoneMatch?: string | null };
type SyncState = { epoch: string; views: Map<string, Map<string, string>>; size: number };

export const MAX_ICS_BYTES = 2 * 1024 * 1024;
const syncViews = new WeakMap<SqliteDatabase, SyncState>();

export function createCaldavStore(database: SqliteDatabase) {
  // A request borrows its current connection. No singleton or retained database
  // survives restore, and tests can use a wholly independent server database.
  const get = <T,>(sql: string, ...params: unknown[]) => database.prepare(sql).get(...params) as T | undefined;
  const all = <T,>(sql: string, ...params: unknown[]) => database.prepare(sql).all(...params) as T[];

  function fail(status: number, message: string, code = 'caldav_store_error'): never {
    throw Object.assign(new Error(message), { status, code });
  }

  function segment(value: unknown) {
    const text = String(value ?? '').trim();
    if (!text || text.length > 255 || ['.', '..'].includes(text) || /[\x00-\x1f\x7f/\\]/.test(text)) {
      fail(400, 'Invalid CalDAV path segment.', 'caldav_invalid_collection_href');
    }
    return text;
  }

  function componentGuard(component: unknown) {
    if (component != null && (typeof component !== 'string' || !['VEVENT', 'VTODO'].includes(component))) {
      fail(400, 'Expected VEVENT or VTODO.', 'caldav_invalid_collection_component');
    }
  }

  function admin(userId: number) {
    return authorize(actorForUser(database, userId), 'manage', { household: true }).allowed;
  }

  function access(userId: number, row: Collection | undefined) {
    if (!row) return null;
    if (Number(row.created_by) === Number(userId) || admin(userId)) return 'write';
    return get<{ access: string }>('SELECT access FROM dav_collection_access WHERE collection_id = ? AND user_id = ?', row.id, userId)?.access ?? null;
  }

  function collection(userId: number, key: unknown, { write = false, manage = false } = {}) {
    const match = /^dav:(\d+)$/.exec(String(key));
    const row = match ? get<Collection>('SELECT * FROM dav_collections WHERE id = ?', Number(match[1])) : undefined;
    const level = access(userId, row);
    if (!row || !level) fail(404, 'CalDAV collection not found.', 'caldav_collection_not_found');
    if ((write && level !== 'write')
        || (manage && Number(row.created_by) !== Number(userId) && !admin(userId))) {
      fail(403, 'This collection is read-only for this account.', 'caldav_collection_read_only');
    }
    return row;
  }

  function info(userId: number, row: Collection) {
    const props = JSON.parse(row.props_json) as Record<string, string>;
    const level = access(userId, row);
    return {
      key: `dav:${row.id}`, href: row.href, tag: 'VCALENDAR', component: row.component,
      displayName: props['D:displayname'] ?? row.href,
      description: props['C:calendar-description'], color: props['ICAL:calendar-color'],
      calendarTimezone: props['C:calendar-timezone'],
      createdBy: row.created_by, access: level, canRead: !!level,
      readOnly: level !== 'write', isDefault: false,
    };
  }

  function audit(userId: number, row: Collection, action: string, details: Props = {}) {
    database.prepare(`INSERT INTO dav_audit_log
      (actor_user_id, collection_href, component, action, details_json) VALUES (?, ?, ?, ?, ?)`)
      .run(userId, row.href, row.component, action, JSON.stringify(details));
  }

  function propsFor(props: Props, previous: Props = {}) {
    const next = { ...previous };
    for (const name of ['D:displayname', 'C:calendar-description', 'C:calendar-timezone', 'ICAL:calendar-color']) {
      if (!Object.hasOwn(props, name)) continue;
      const value = props[name];
      if (value == null) { delete next[name]; continue; }
      if (typeof value !== 'string' || Buffer.byteLength(value) > 32768) fail(400, 'Invalid collection metadata.');
      if (name === 'D:displayname' && (!value.trim() || value.length > 80)) {
        fail(400, 'A collection name of 1–80 characters is required.', 'caldav_display_name_invalid');
      }
      if (name === 'ICAL:calendar-color' && !/^#[0-9a-f]{6}([0-9a-f]{2})?$/i.test(value)) {
        fail(400, 'Invalid calendar color.', 'caldav_calendar_color_invalid');
      }
      next[name] = value;
    }
    return next;
  }

  function getCollections(userId: number) {
    return all<Collection>('SELECT * FROM dav_collections ORDER BY id')
      .filter((row) => access(userId, row)).map((row) => info(userId, row));
  }

  function readableCollectionInfo(userId: number, key: unknown, _context: Context = {}) {
    return info(userId, collection(userId, key));
  }

  function collectionKeyForHref(userId: number, href: unknown, component: unknown = null) {
    componentGuard(component);
    const row = get<Collection>('SELECT * FROM dav_collections WHERE href = ?', segment(href));
    if (!row || !access(userId, row) || (component && row.component !== component)) {
      fail(404, 'CalDAV collection not found.', 'caldav_collection_not_found');
    }
    return `dav:${row.id}`;
  }

  function permissionsForPath(userId: number, principal: string, path: unknown, _context: Context = {}) {
    const parts = String(path).split('/').filter(Boolean);
    if (!parts.length) return 'R';
    if (parts[0] !== principal || parts.length > 3) return '';
    if (parts.length === 1) return 'RW';
    const row = get<Collection>('SELECT * FROM dav_collections WHERE href = ?', parts[1]);
    if (!row) return parts.length === 2 ? 'rw' : '';
    const level = access(userId, row);
    return level === 'write' ? 'rw' : level === 'read' ? 'r' : '';
  }

  function discover(userId: number, principal: string, path: unknown, depth: unknown = '0', _context: Context = {}) {
    const parts = String(path).split('/').filter(Boolean);
    if (!parts.length) return {
      kind: 'root', path: '/',
      children: depth === '0' ? [] : [{ kind: 'principal', path: `/${principal}/`, displayName: principal }],
    };
    if (parts[0] !== principal || parts.length > 3) fail(404, 'CalDAV path not found.');
    if (parts.length === 1) return {
      kind: 'principal', path: `/${principal}/`, displayName: principal,
      children: depth === '0' ? [] : getCollections(userId).map((entry) => ({
        ...entry, kind: 'collection', path: `/${principal}/${entry.href}/`,
      })),
    };
    let key;
    try { key = collectionKeyForHref(userId, parts[1]); }
    catch (error) { if ((error as { status?: number }).status === 404) return { kind: 'empty', path }; throw error; }
    const collectionPath = `/${principal}/${parts[1]}/`;
    if (parts.length === 2) return {
      ...readableCollectionInfo(userId, key), kind: 'collection', path: collectionPath, children: [],
    };
    try {
      return { kind: 'object', path, collectionPath, object: getObject(userId, key, parts[2]).object };
    } catch (error) {
      if ((error as { status?: number }).status === 404) return { kind: 'empty', path, collectionPath };
      throw error;
    }
  }

  function createCollection(userId: number, principal: string, path: unknown, props: Props = {}, _context: Context = {}) {
    const parts = String(path).split('/').filter(Boolean);
    if (parts.length !== 2 || parts[0] !== principal) fail(400, 'Invalid collection path.');
    const href = segment(parts[1]);
    const component = props['C:supported-calendar-component-set'];
    componentGuard(component);
    if (!component || props.tag !== 'VCALENDAR') fail(400, 'A VEVENT or VTODO calendar is required.');
    const metadata = propsFor(props);
    return withTx(database, () => {
      if (get('SELECT 1 FROM dav_collections WHERE href = ?', href)) {
        fail(409, 'Collection already exists.', 'caldav_collection_exists');
      }
      database.prepare(`INSERT INTO dav_collections (href, component, props_json, created_by)
        VALUES (?, ?, ?, ?)`).run(href, component, JSON.stringify(metadata), userId);
      const row = get<Collection>('SELECT * FROM dav_collections WHERE href = ?', href)!;
      audit(userId, row, 'collection_created');
      return info(userId, row);
    });
  }

  function setCollectionMeta(userId: number, key: unknown, props: Props = {}, _context: Context = {}) {
    return withTx(database, () => {
      const row = collection(userId, key, { manage: true });
      const metadata = propsFor(props, JSON.parse(row.props_json));
      database.prepare('UPDATE dav_collections SET props_json = ? WHERE id = ?').run(JSON.stringify(metadata), row.id);
      audit(userId, row, 'collection_metadata_updated');
      return readableCollectionInfo(userId, key);
    });
  }

  function listCollectionMetadata(userId: number) {
    return getCollections(userId).map((entry) => ({
      href: entry.href, display_name: entry.displayName, component: entry.component,
      color: entry.color ?? null, description: entry.description ?? '', is_default: false,
      created_by: entry.createdBy, access: entry.access, read_only: entry.readOnly,
      can_manage: admin(userId) || Number(entry.createdBy) === Number(userId),
      object_count: get<{ n: number }>('SELECT COUNT(*) AS n FROM dav_objects WHERE collection_id = ?', Number(entry.key.slice(4)))!.n,
    }));
  }

  function updateCollectionMetadata(userId: number, href: unknown, props: Props = {}) {
    const key = collectionKeyForHref(userId, href, props.component);
    setCollectionMeta(userId, key, props);
    return listCollectionMetadata(userId).find((entry) => entry.href === href);
  }

  function deleteCollection(userId: number, key: unknown, _context: Context = {}) {
    return withTx(database, () => {
      const row = collection(userId, key, { manage: true });
      audit(userId, row, 'collection_deleted');
      database.prepare('DELETE FROM dav_collections WHERE id = ?').run(row.id);
      return { href: row.href };
    });
  }

  function deleteCollectionByHref(userId: number, href: unknown, component: unknown = null) {
    return deleteCollection(userId, collectionKeyForHref(userId, href, component));
  }

  function listObjects(userId: number, key: unknown, _context: Context = {}) {
    const row = collection(userId, key);
    const objects = all<DavObject>(`SELECT href, uid, raw_ics, etag, last_modified
      FROM dav_objects WHERE collection_id = ? ORDER BY href`, row.id).map((object) => ({
      ...object, last_modified: new Date(object.last_modified).toUTCString(),
    }));
    return { info: info(userId, row), objects };
  }

  function getObject(userId: number, key: unknown, href: unknown, _context: Context = {}) {
    const result = listObjects(userId, key);
    const object = result.objects.find((entry) => entry.href === segment(href));
    if (!object) fail(404, 'Calendar object not found.', 'caldav_object_not_found');
    return { info: result.info, object };
  }

  function checkConditions(existing: DavObject | undefined, ifMatch: string | null, ifNoneMatch: string | null) {
    const matches = (header: string, etag: string) => String(header).split(',').map((value) => value.trim()).includes(etag);
    if (ifMatch && (!existing || (ifMatch !== '*' && !matches(ifMatch, existing.etag)))) {
      fail(412, 'The calendar object changed.', 'caldav_etag_mismatch');
    }
    if (existing && ifNoneMatch && (ifNoneMatch === '*' || matches(ifNoneMatch, existing.etag))) {
      fail(412, 'The calendar object already exists.', 'caldav_etag_mismatch');
    }
  }

  function writeObject(userId: number, key: unknown, input: unknown, { href, ifMatch = null, ifNoneMatch = null }: WriteOptions = {}) {
    const raw = String(input ?? '');
    if (Buffer.byteLength(raw) > MAX_ICS_BYTES) fail(413, 'Calendar object is too large.');
    // Do not translate or patch dates, recurrence, reminders or vendor fields.
    const lines = raw.replace(/\r?\n[ \t]/g, '').split(/\r?\n/);
    const uids = [...new Set(lines.filter((line) => /^UID[;:]/i.test(line))
      .map((line) => line.slice(line.indexOf(':') + 1)))];
    return withTx(database, () => {
      const row = collection(userId, key, { write: true });
      if (uids.length !== 1 || !uids[0] || !lines.includes('BEGIN:VCALENDAR')
          || !lines.includes(`BEGIN:${row.component}`)
          || lines.includes(`BEGIN:${row.component === 'VTODO' ? 'VEVENT' : 'VTODO'}`)) {
        fail(400, 'Expected one complete calendar object with a single UID.', 'caldav_invalid_object');
      }
      const name = segment(href || `${uids[0]}.ics`);
      const existing = get<DavObject>('SELECT * FROM dav_objects WHERE collection_id = ? AND href = ?', row.id, name);
      checkConditions(existing, ifMatch, ifNoneMatch);
      if (get('SELECT 1 FROM dav_objects WHERE collection_id = ? AND uid = ? AND href != ?', row.id, uids[0], name)) {
        fail(409, 'UID already exists.', 'caldav_uid_conflict');
      }
      database.prepare(`INSERT INTO dav_objects (collection_id, href, uid, raw_ics, etag, last_modified)
        VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(collection_id, href) DO UPDATE SET
        uid = excluded.uid, raw_ics = excluded.raw_ics, etag = excluded.etag, last_modified = excluded.last_modified`)
        .run(row.id, name, uids[0], raw, `"${createHash('sha256').update(raw).digest('hex')}"`, new Date().toISOString());
      return getObject(userId, key, name);
    });
  }

  function deleteObject(userId: number, key: unknown, href: unknown, { ifMatch = null }: WriteOptions = {}) {
    return withTx(database, () => {
      const row = collection(userId, key, { write: true });
      const { object } = getObject(userId, key, href);
      checkConditions(object, ifMatch, null);
      database.prepare('DELETE FROM dav_objects WHERE collection_id = ? AND href = ?').run(row.id, object.href);
      return { href: object.href };
    });
  }

  function moveObject(userId: number, sourceKey: unknown, sourceHref: unknown, targetKey: unknown, targetHref: unknown, { ifMatch = null }: WriteOptions = {}) {
    return withTx(database, () => {
      const source = collection(userId, sourceKey, { write: true });
      const target = collection(userId, targetKey, { write: true });
      if (source.component !== target.component) fail(409, 'Incompatible collection component.');
      const { object } = getObject(userId, sourceKey, sourceHref);
      checkConditions(object, ifMatch, null);
      const name = segment(targetHref);
      if (source.id === target.id && object.href === name) return { object };
      const conflict = get<{ href: string }>('SELECT href FROM dav_objects WHERE collection_id = ? AND uid = ?', target.id, object.uid);
      if (conflict && conflict.href !== name && source.id !== target.id) fail(409, 'UID already exists.');
      database.prepare('DELETE FROM dav_objects WHERE collection_id = ? AND href = ?').run(target.id, name);
      database.prepare('UPDATE dav_objects SET collection_id = ?, href = ? WHERE collection_id = ? AND href = ?')
        .run(target.id, name, source.id, object.href);
      return getObject(userId, targetKey, name);
    });
  }

  function syncObjects(userId: number, key: unknown, oldToken: unknown = '', _context: Context = {}) {
    const { objects } = listObjects(userId, key);
    let state = syncViews.get(database);
    if (!state) { state = { epoch: randomUUID(), views: new Map(), size: 0 }; syncViews.set(database, state); }
    const scope = `${userId}:${key}:`;
    const old = String(oldToken).replace(/^http:\/\/radicale\.org\/ns\/sync\//, '');
    const previous = old ? state.views.get(scope + old) : null;
    if (old && !previous) fail(409, 'Invalid sync token.', 'caldav_sync_token_invalid');
    const current = new Map(objects.map((object) => [object.href, object.etag]));
    const digest = createHash('sha256').update(JSON.stringify([scope, [...current]])).digest('hex');
    const token = `${state.epoch}-${digest}`;
    const hrefs = previous ? [...new Set([...previous.keys(), ...current.keys()])]
      .filter((href) => previous.get(href) !== current.get(href)) : [...current.keys()];
    const cacheKey = scope + token;
    if (!state.views.has(cacheKey) && current.size <= 50000) {
      while (state.views.size >= 64 || state.size + current.size > 50000) {
        const oldest = state.views.keys().next().value!;
        state.size -= state.views.get(oldest)!.size;
        state.views.delete(oldest);
      }
      state.views.set(cacheKey, current); state.size += current.size;
    }
    return { token, hrefs };
  }

  function getCollectionAccessByHref(userId: number, href: unknown, component: unknown = null) {
    const row = collection(userId, collectionKeyForHref(userId, href, component), { manage: true });
    return {
      href: row.href, component: row.component, display_name: info(userId, row).displayName, created_by: row.created_by,
      grants: database.prepare(`SELECT a.user_id, a.access, u.display_name, u.username
        FROM dav_collection_access a JOIN users u ON u.id = a.user_id WHERE a.collection_id = ? ORDER BY u.id`).all(row.id),
    };
  }

  function replaceCollectionAccessByHref(userId: number, href: unknown, grants: unknown, component: unknown = null) {
    return withTx(database, () => {
      const row = collection(userId, collectionKeyForHref(userId, href, component), { manage: true });
      if (!Array.isArray(grants) || grants.length > 200) fail(400, 'Invalid collection grants.', 'caldav_collection_access_invalid');
      const ids = new Set();
      for (const grant of grants) {
        if (!Number.isSafeInteger(grant?.user_id) || grant.user_id < 1 || ids.has(grant.user_id)
            || !['read', 'write'].includes(grant.access)) fail(400, 'Invalid collection grant.', 'caldav_collection_access_invalid');
        ids.add(grant.user_id);
        if (grant.user_id === row.created_by) fail(400, 'The owner already has access.', 'caldav_collection_owner_grant');
        const active = get(`SELECT 1 FROM users u WHERE u.id = ? AND ${activeAccountSql('u')}`, grant.user_id);
        if (!active || !canSignIn(database, grant.user_id) || isSplitExpenseGuest(grant.user_id, database)) {
          fail(400, 'Invalid collection member.', 'caldav_collection_member_invalid');
        }
      }
      database.prepare('DELETE FROM dav_collection_access WHERE collection_id = ?').run(row.id);
      for (const grant of grants) database.prepare(`INSERT INTO dav_collection_access (collection_id, user_id, access)
        VALUES (?, ?, ?)`).run(row.id, grant.user_id, grant.access);
      audit(userId, row, 'collection_access_replaced', { grants });
      return getCollectionAccessByHref(userId, href, component);
    });
  }

  function listCollectionAudit(userId: number, { limit = 50, beforeId = null }: { limit?: unknown; beforeId?: unknown } = {}) {
    if (!admin(userId)) fail(403, 'Administrator access required.', 'admin_required');
    const count = Number(limit || 50);
    const before = beforeId ? Number(beforeId) : null;
    if (!Number.isSafeInteger(count) || count < 1 || count > 200
        || (before !== null && (!Number.isSafeInteger(before) || before < 1))) {
      fail(400, 'Invalid audit pagination.', 'caldav_audit_query_invalid');
    }
    const rows = all<{ id: number; details_json: string }>(`SELECT a.*, u.display_name AS actor_display_name FROM dav_audit_log a
      LEFT JOIN users u ON u.id = a.actor_user_id ${before === null ? '' : 'WHERE a.id < ?'}
      ORDER BY a.id DESC LIMIT ?`, ...(before === null ? [count] : [before, count]));
    const items = rows.map(({ details_json, ...row }) => ({ ...row, collection_id: null, details: JSON.parse(details_json) }));
    return { items, next_before_id: items.length === count ? items.at(-1)!.id : null };
  }

  return {
    getCollections, readableCollectionInfo, collectionKeyForHref, permissionsForPath, discover,
    createCollection, setCollectionMeta, listCollectionMetadata, updateCollectionMetadata,
    deleteCollection, deleteCollectionByHref, listObjects, getObject, writeObject, deleteObject,
    moveObject, syncObjects, getCollectionAccessByHref, replaceCollectionAccessByHref, listCollectionAudit,
  };
}
