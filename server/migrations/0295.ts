export default {
  version: 295,
  description: 'Yuvomi CalDAV server: settings, app passwords, object snapshots, and sync journal',
  up: `
    -- Keep native DAV credentials separate from browser passwords and API tokens.
    CREATE TABLE IF NOT EXISTS caldav_server_settings (
      id          INTEGER PRIMARY KEY CHECK (id = 1),
      enabled     INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1)),
      created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
      updated_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
    );
    INSERT OR IGNORE INTO caldav_server_settings (id, enabled) VALUES (1, 0);

    CREATE TABLE IF NOT EXISTS caldav_server_credentials (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id       INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      username      TEXT NOT NULL UNIQUE,
      name          TEXT NOT NULL,
      password_hash TEXT NOT NULL,
      expires_at    TEXT,
      revoked_at    TEXT,
      last_used_at  TEXT,
      created_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
    );
    CREATE INDEX IF NOT EXISTS idx_caldav_server_credentials_user
      ON caldav_server_credentials(user_id, revoked_at);

    CREATE TABLE IF NOT EXISTS caldav_server_objects (
      id              INTEGER PRIMARY KEY AUTOINCREMENT,
      collection_key  TEXT NOT NULL,
      href            TEXT NOT NULL,
      entity_type     TEXT NOT NULL CHECK (entity_type IN ('event', 'task')),
      entity_id       INTEGER,
      uid             TEXT NOT NULL,
      raw_ics         TEXT NOT NULL,
      etag            TEXT NOT NULL,
      last_modified   TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
      UNIQUE (collection_key, href),
      UNIQUE (collection_key, uid)
    );
    CREATE INDEX IF NOT EXISTS idx_caldav_server_objects_entity
      ON caldav_server_objects(entity_type, entity_id);

    CREATE TABLE IF NOT EXISTS caldav_server_journal (
      id              INTEGER PRIMARY KEY AUTOINCREMENT,
      collection_key  TEXT NOT NULL,
      href            TEXT NOT NULL,
      action          TEXT NOT NULL CHECK (action IN ('upsert', 'delete')),
      etag            TEXT,
      changed_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
    );
    CREATE INDEX IF NOT EXISTS idx_caldav_server_journal_collection
      ON caldav_server_journal(collection_key, id);
  `,
};
