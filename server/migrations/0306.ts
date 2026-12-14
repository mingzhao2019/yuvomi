export default {
  version: 306,
  description: 'Isolate CalDAV server collections and raw objects from application calendars and tasks',
  up: `
    CREATE TABLE dav_collections (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      href TEXT NOT NULL UNIQUE,
      component TEXT NOT NULL CHECK(component IN ('VEVENT', 'VTODO')),
      props_json TEXT NOT NULL DEFAULT '{}',
      created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
    );
    CREATE TABLE dav_objects (
      collection_id INTEGER NOT NULL REFERENCES dav_collections(id) ON DELETE CASCADE,
      href TEXT NOT NULL,
      uid TEXT NOT NULL,
      raw_ics TEXT NOT NULL,
      etag TEXT NOT NULL,
      last_modified TEXT NOT NULL,
      PRIMARY KEY(collection_id, href),
      UNIQUE(collection_id, uid)
    );
    CREATE TABLE dav_collection_access (
      collection_id INTEGER NOT NULL REFERENCES dav_collections(id) ON DELETE CASCADE,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      access TEXT NOT NULL CHECK(access IN ('read', 'write')),
      PRIMARY KEY(collection_id, user_id)
    );
    CREATE TABLE dav_audit_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      actor_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
      collection_href TEXT NOT NULL,
      component TEXT NOT NULL,
      action TEXT NOT NULL,
      details_json TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
    );

    -- Preserve explicitly client-created collections and their wire snapshots.
    -- Never export application/default calendars or synthesize a Tasks list.
    -- Legacy application rows and snapshots are retained, not deleted or bridged.
    INSERT INTO dav_collections (id, href, component, props_json, created_by, created_at)
    SELECT cp.id, cp.href,
           CASE WHEN cp.task_list_id IS NOT NULL THEN 'VTODO' ELSE 'VEVENT' END,
           json_object('D:displayname', COALESCE(tl.name, lc.name, cp.href),
                       'ICAL:calendar-color', lc.color),
           cp.created_by, cp.created_at
      FROM caldav_server_collection_paths cp
      LEFT JOIN task_lists tl ON tl.id = cp.task_list_id
      LEFT JOIN local_calendars lc ON lc.id = cp.calendar_id
     WHERE cp.created_via = 'caldav';
    INSERT INTO dav_objects (collection_id, href, uid, raw_ics, etag, last_modified)
    SELECT cp.id, o.href, o.uid, o.raw_ics, o.etag, o.last_modified
      FROM caldav_server_collection_paths cp
      JOIN dav_collections dc ON dc.id = cp.id
      JOIN caldav_server_objects o ON o.collection_key =
           CASE WHEN cp.task_list_id IS NOT NULL THEN 'task-list:' || cp.task_list_id
                ELSE 'calendar:' || cp.calendar_id END;
    INSERT INTO dav_collection_access (collection_id, user_id, access)
    SELECT a.collection_id, a.user_id, a.access
      FROM caldav_server_collection_access a
      JOIN dav_collections dc ON dc.id = a.collection_id;
  `,
};
