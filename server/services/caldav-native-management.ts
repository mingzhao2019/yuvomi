/** Management talks DAV to native Radicale. No object parsing, storage or sync implementation. */
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { propfind, davRequest } from 'tsdav';
import { withTx } from '../db/tx.ts';
import { actorForUser, authorize } from '../authorize/index.ts';
import { canSignIn, isSplitExpenseGuest } from '../auth/users-shared.ts';
import { userIdFromPrincipal, principalForUser } from './caldav-server-auth.js';
import { getNativeDavDirectory, getRadicaleTarget, getInternalSecret, isRadicaleReady } from './caldav-radicale.js';
import type { SqliteDatabase } from '../db/handle.ts';
import type { DAVResponse, DAVDepth } from 'tsdav';
import type { Dirent } from 'node:fs';

type Location = { ownerId: number; principal: string; name: string; path: string };
type Props = Record<string, unknown>;
type Metadata = { href: string; component: string; display_name: string; color: string | null;
  description: string | null; created_by: number; access: 'read' | 'write'; is_default: boolean;
  read_only: boolean; can_manage: boolean; object_count?: number };
type AuditRow = { id: number; details_json: string; [key: string]: unknown };

function fail(status: number, message: string, code = 'caldav_store_error'): never {
  throw Object.assign(new Error(message), { status, code });
}

// Same owner boundary as native owner_only rights, plus explicit household grants.
// This integration never looks at application task/calendar rows or DAV objects.
export function nativeDavPermissions(database: SqliteDatabase, userId: number, path: unknown) {
  const parts = String(path).split('/').filter(Boolean);
  if (!parts.length) return 'R';
  const owner = userIdFromPrincipal(parts[0]);
  if (!owner) return '';
  if (owner === userId) return parts.length === 1 ? 'RW' : 'rw';
  const grants = database.prepare('SELECT href, access FROM dav_native_access WHERE owner_id = ? AND user_id = ?')
    .all(owner, userId) as Array<{ href: string; access: string }>;
  if (parts.length === 1) return grants.length ? 'R' : '';
  const grant = grants.find((entry) => entry.href === parts[1]);
  // Native flags: object writes remain allowed; deny collection deletion (d),
  // wholesale replacement (o), and property changes (l) for a grantee.
  return grant?.access === 'write' ? 'rwdol' : grant?.access === 'read' ? 'r' : '';
}

export function createNativeDavManagement(database: SqliteDatabase) {
  const all = <T,>(sql: string, ...args: unknown[]) => database.prepare(sql).all(...args) as T[];
  const admin = (userId: number) => authorize(actorForUser(database, userId), 'manage', { household: true }).allowed;
  const text = (value: unknown): string => typeof value === 'string' ? value
    : value && typeof value === 'object' && '_text' in value ? String(value._text) : '';
  const array = <T,>(value: T | T[] | null | undefined): T[] => value == null ? [] : Array.isArray(value) ? value : [value];
  const props = { 'd:displayname': {}, 'd:resourcetype': {}, 'c:supported-calendar-component-set': {},
    'ca:calendar-color': {}, 'c:calendar-description': {} };

  function location(userId: number, href: unknown): Location {
    const parts = String(href).split('/');
    if (parts.length === 1) parts.unshift(principalForUser(userId));
    const ownerId = userIdFromPrincipal(parts[0]);
    if (parts.length !== 2 || !ownerId || !parts[1]
        || parts[1].length > 255 || ['.', '..'].includes(parts[1]) || parts[1].includes('\\')
        || Array.from(parts[1]).some(character => {
          const code = character.charCodeAt(0);
          return code < 32 || code === 127;
        })) {
      fail(400, 'Invalid collection path.', 'caldav_invalid_collection_href');
    }
    return { ownerId, principal: parts[0], name: parts[1],
      path: `/${parts.map(encodeURIComponent).join('/')}/` };
  }

  function transport(principal: string) {
    const target = getRadicaleTarget();
    if (!target || !isRadicaleReady()) fail(503, 'The DAV server is not ready.', 'caldav_server_not_ready');
    const origin = `http://${target.host}:${target.port}`;
    return { origin, fetch: (url: Parameters<typeof fetch>[0], init: RequestInit = {}) => {
      const address = typeof url === 'string' || url instanceof URL ? url : url.url;
      if (new URL(address).origin !== origin) fail(400, 'Unexpected DAV target.');
      const headers = new Headers(init.headers);
      headers.set('X-Remote-User', principal);
      headers.set('X-Yuvomi-Caldav-Internal', getInternalSecret() || '');
      return fetch(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(15000), headers });
    } };
  }

  async function read(userId: number, loc: Pick<Location, 'path'>, depth: DAVDepth = '0', requestedProps: Props = props) {
    const wire = transport(principalForUser(userId));
    const result = await propfind({ url: wire.origin + loc.path, depth, props: requestedProps, fetch: wire.fetch });
    if (result.some((entry) => !entry.ok)) {
      const status = result.find((entry) => !entry.ok)!.status;
      fail(status, 'DAV collection request failed.', status === 404 ? 'caldav_collection_not_found' : 'caldav_store_error');
    }
    return result;
  }

  function metadata(userId: number, loc: Location, entry: DAVResponse): Metadata | null {
    const p = entry.props || {};
    const resource = p.resourcetype || {};
    const components = array<{ _attributes?: { name?: string } }>(p.supportedCalendarComponentSet?.comp).map((c) => c?._attributes?.name);
    const component = Object.hasOwn(resource, 'addressbook') ? 'VCARD'
      : components.includes('VTODO') && !components.includes('VEVENT') ? 'VTODO' : 'VEVENT';
    if (!Object.hasOwn(resource, 'calendar') && component !== 'VCARD') return null;
    const access = loc.ownerId === userId || admin(userId)
      || nativeDavPermissions(database, userId, loc.path).includes('w') ? 'write' : 'read';
    return { href: loc.ownerId === userId ? loc.name : `${loc.principal}/${loc.name}`,
      component, display_name: text(p.displayname) || loc.name, color: text(p.calendarColor) || null,
      description: text(p.calendarDescription) || null, created_by: loc.ownerId, access,
      is_default: false, read_only: access !== 'write', can_manage: loc.ownerId === userId || admin(userId) };
  }

  async function find(userId: number, href: unknown, component: unknown = null, manage = false) {
    if (component != null && (typeof component !== 'string' || !['VEVENT', 'VTODO', 'VCARD'].includes(component))) {
      fail(400, 'Invalid collection component.', 'caldav_invalid_collection_component');
    }
    const loc = location(userId, href);
    if (manage && loc.ownerId !== userId && !admin(userId)) fail(403, 'Only the owner can manage this collection.', 'caldav_collection_read_only');
    const actor = manage ? loc.ownerId : userId;
    if (!manage && !nativeDavPermissions(database, userId, loc.path)) fail(404, 'Collection not found.', 'caldav_collection_not_found');
    const result = await read(actor, loc);
    const info = metadata(userId, loc, result[0]);
    if (!info || (component && info.component !== component)) fail(404, 'Collection not found.', 'caldav_collection_not_found');
    return { loc, info };
  }

  function audit(userId: number, info: Metadata, action: string, details: Props = {}) {
    database.prepare(`INSERT INTO dav_audit_log (actor_user_id, collection_href, component, action, details_json)
      VALUES (?, ?, ?, ?, ?)`).run(userId, info.href, info.component, action, JSON.stringify(details));
  }

  async function listCollectionMetadata(userId: number) {
    const owners = new Set([userId, ...all<{ owner_id: number }>('SELECT DISTINCT owner_id FROM dav_native_access WHERE user_id = ?', userId).map(r => r.owner_id)]);
    if (admin(userId)) {
      let directories: Dirent[];
      try { directories = await readdir(join(getNativeDavDirectory(), 'collection-root'), { withFileTypes: true }); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; directories = []; }
      for (const entry of directories) {
        const owner = userIdFromPrincipal(entry.name);
        if (entry.isDirectory() && owner) owners.add(owner);
      }
    }
    const result: Metadata[] = [];
    for (const owner of owners) {
      const principal = principalForUser(owner);
      const loc = { path: `/${principal}/` };
      const entries = await read(admin(userId) ? owner : userId, loc, '1');
      for (const entry of entries) {
        if (!entry.href) continue;
        const parts = new URL(entry.href, 'http://localhost').pathname.split('/').filter(Boolean).map(decodeURIComponent);
        if (parts.length !== 2 || parts[0] !== principal) continue;
        const collection = location(userId, parts.join('/'));
        const info = metadata(userId, collection, entry);
        if (!info) continue;
        const objects = await read(admin(userId) ? owner : userId, collection, '1', { 'd:resourcetype': {} });
        info.object_count = objects.filter((object) => !Object.hasOwn(object.props?.resourcetype || {}, 'collection')).length;
        result.push(info);
      }
    }
    return result;
  }

  async function updateCollectionMetadata(userId: number, href: unknown, changes: Props) {
    const { loc, info } = await find(userId, href, changes.component, true);
    const values: Record<string, { _text: string }> = {};
    if (Object.hasOwn(changes, 'D:displayname')) {
      if (typeof changes['D:displayname'] !== 'string' || !changes['D:displayname'].trim() || changes['D:displayname'].length > 80) fail(400, 'Invalid name.', 'caldav_display_name_invalid');
      values['d:displayname'] = { _text: changes['D:displayname'] };
    }
    if (Object.hasOwn(changes, 'ICAL:calendar-color')) {
      if (info.component !== 'VEVENT') fail(400, 'Only event calendars have editable colors.', 'caldav_collection_color_unsupported');
      if (typeof changes['ICAL:calendar-color'] !== 'string' || !/^#[0-9a-f]{6}([0-9a-f]{2})?$/i.test(changes['ICAL:calendar-color'])) fail(400, 'Invalid color.', 'caldav_calendar_color_invalid');
      values['ca:calendar-color'] = { _text: changes['ICAL:calendar-color'] };
    }
    const wire = transport(loc.principal);
    const response = await davRequest({ url: wire.origin + loc.path, fetch: wire.fetch,
      init: { method: 'PROPPATCH', namespace: 'd', body: { propertyupdate: {
        _attributes: { 'xmlns:d': 'DAV:', 'xmlns:ca': 'http://apple.com/ns/ical/' }, set: { prop: values },
      } } } });
    if (response.some((entry) => !entry.ok || entry.propStats?.some((p) => !p.ok))) fail(400, 'Metadata update refused.');
    audit(userId, info, 'collection_metadata_updated', changes);
    return (await find(userId, href, changes.component, true)).info;
  }

  async function deleteCollectionByHref(userId: number, href: unknown, component: unknown = null) {
    const { loc, info } = await find(userId, href, component, true);
    const wire = transport(loc.principal);
    const response = await wire.fetch(wire.origin + loc.path, { method: 'DELETE' });
    if (!response.ok) fail(response.status, 'Collection deletion refused.');
    await response.arrayBuffer();
    database.prepare('DELETE FROM dav_native_access WHERE owner_id = ? AND href = ?').run(loc.ownerId, loc.name);
    audit(userId, info, 'collection_deleted');
    return { href: info.href };
  }

  async function getCollectionAccessByHref(userId: number, href: unknown, component: unknown = null) {
    const { loc, info } = await find(userId, href, component, true);
    const grants = database.prepare(`SELECT a.user_id, a.access, u.display_name, u.username
      FROM dav_native_access a JOIN users u ON u.id = a.user_id WHERE a.owner_id = ? AND a.href = ? ORDER BY u.id`).all(loc.ownerId, loc.name);
    return { ...info, grants };
  }

  async function replaceCollectionAccessByHref(userId: number, href: unknown, grants: unknown, component: unknown = null) {
    const { loc, info } = await find(userId, href, component, true);
    if (!Array.isArray(grants) || grants.length > 200) fail(400, 'Invalid grants.', 'caldav_collection_access_invalid');
    const seen = new Set<number>();
    for (const grant of grants) {
      if (!Number.isSafeInteger(grant?.user_id) || grant.user_id < 1
          || seen.has(grant.user_id) || !['read', 'write'].includes(grant.access)) {
        fail(400, 'Invalid grants.', 'caldav_collection_access_invalid');
      }
      if (grant.user_id === loc.ownerId) fail(400, 'The owner already has access.', 'caldav_collection_owner_grant');
      if (!canSignIn(database, grant.user_id) || isSplitExpenseGuest(grant.user_id, database)) {
        fail(400, 'The member is not eligible.', 'caldav_collection_member_invalid');
      }
      seen.add(grant.user_id);
    }
    withTx(database, () => {
      database.prepare('DELETE FROM dav_native_access WHERE owner_id = ? AND href = ?').run(loc.ownerId, loc.name);
      const insert = database.prepare('INSERT INTO dav_native_access (owner_id, href, user_id, access) VALUES (?, ?, ?, ?)');
      for (const grant of grants) insert.run(loc.ownerId, loc.name, grant.user_id, grant.access);
      audit(userId, info, 'collection_access_replaced', { grants });
    });
    return getCollectionAccessByHref(userId, href, component);
  }

  function listCollectionAudit(userId: number, { limit = 50, beforeId = null }: { limit?: unknown; beforeId?: unknown } = {}) {
    if (!admin(userId)) fail(403, 'Administrator required.', 'admin_required');
    if (!Number.isInteger(Number(limit)) || Number(limit) < 1 || Number(limit) > 200
        || (beforeId != null && (!Number.isSafeInteger(Number(beforeId)) || Number(beforeId) < 1))) {
      fail(400, 'Invalid audit query.', 'caldav_audit_query_invalid');
    }
    const rows = all<AuditRow>(`SELECT a.*, u.display_name AS actor_display_name FROM dav_audit_log a
      LEFT JOIN users u ON u.id = a.actor_user_id WHERE (? IS NULL OR a.id < ?) ORDER BY a.id DESC LIMIT ?`,
    beforeId, beforeId, Number(limit));
    const items = rows.map(({ details_json, ...row }) => ({ ...row, collection_id: null, details: JSON.parse(details_json) }));
    return { items, next_before_id: items.length === Number(limit) ? items.at(-1)!.id : null };
  }

  return { listCollectionMetadata, updateCollectionMetadata, deleteCollectionByHref,
    getCollectionAccessByHref, replaceCollectionAccessByHref, listCollectionAudit };
}
