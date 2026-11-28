export default {
  version: 300,
  description: 'CalDAV server: distinguish client-created collections and per-member access',
  up: `
    ALTER TABLE caldav_server_collection_paths ADD COLUMN created_via TEXT NOT NULL DEFAULT 'application'
      CHECK(created_via IN ('application', 'caldav'));

    CREATE TABLE IF NOT EXISTS caldav_server_collection_access (
      collection_id INTEGER NOT NULL REFERENCES caldav_server_collection_paths(id) ON DELETE CASCADE,
      user_id       INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      access        TEXT NOT NULL CHECK(access IN ('read', 'write')),
      granted_by    INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
      updated_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
      PRIMARY KEY (collection_id, user_id)
    );
    CREATE INDEX IF NOT EXISTS idx_caldav_server_collection_access_user
      ON caldav_server_collection_access(user_id, collection_id);
  `,
};
