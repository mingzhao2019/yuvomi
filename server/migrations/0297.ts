export default {
  version: 297,
  description: 'CalDAV server: map client-created native calendar and task collections',
  up: `
    CREATE TABLE IF NOT EXISTS caldav_server_collection_paths (
      id           INTEGER PRIMARY KEY AUTOINCREMENT,
      href         TEXT NOT NULL UNIQUE,
      calendar_id  INTEGER REFERENCES local_calendars(id) ON DELETE CASCADE,
      task_list_id INTEGER REFERENCES task_lists(id) ON DELETE CASCADE,
      created_by   INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at   TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
      CHECK ((calendar_id IS NOT NULL) != (task_list_id IS NOT NULL)
             OR (calendar_id IS NULL AND task_list_id IS NULL))
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_caldav_server_collection_calendar
      ON caldav_server_collection_paths(calendar_id)
      WHERE calendar_id IS NOT NULL;
    CREATE UNIQUE INDEX IF NOT EXISTS idx_caldav_server_collection_task_list
      ON caldav_server_collection_paths(task_list_id)
      WHERE task_list_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_caldav_server_collection_created_by
      ON caldav_server_collection_paths(created_by);

    INSERT OR IGNORE INTO caldav_server_collection_paths (href, calendar_id, created_by)
    SELECT 'cal-' || id, id, created_by FROM local_calendars;
  `,
};
