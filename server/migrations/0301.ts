export default {
  version: 301,
  description: 'CalDAV server: audit native collection administration',
  up: `
    CREATE TABLE IF NOT EXISTS caldav_server_audit_log (
      id              INTEGER PRIMARY KEY AUTOINCREMENT,
      actor_user_id   INTEGER REFERENCES users(id) ON DELETE SET NULL,
      collection_id   INTEGER REFERENCES caldav_server_collection_paths(id) ON DELETE SET NULL,
      collection_href TEXT NOT NULL,
      component       TEXT NOT NULL CHECK(component IN ('VEVENT', 'VTODO')),
      action          TEXT NOT NULL CHECK(action IN (
        'collection_created',
        'collection_metadata_updated',
        'collection_access_replaced',
        'collection_deleted'
      )),
      details_json    TEXT NOT NULL DEFAULT '{}',
      created_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
    );
    CREATE INDEX IF NOT EXISTS idx_caldav_server_audit_log_created
      ON caldav_server_audit_log(id DESC);
    CREATE INDEX IF NOT EXISTS idx_caldav_server_audit_log_collection
      ON caldav_server_audit_log(collection_id, id DESC);
    CREATE INDEX IF NOT EXISTS idx_caldav_server_audit_log_actor
      ON caldav_server_audit_log(actor_user_id, id DESC);
  `,
};
