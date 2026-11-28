export default {
  version: 298,
  description: 'CalDAV server: normalize native VTODO occurrence exceptions',
  up: `
    CREATE TABLE IF NOT EXISTS caldav_server_todo_occurrences (
      id             INTEGER PRIMARY KEY AUTOINCREMENT,
      task_id        INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
      recurrence_id  TEXT NOT NULL,
      title          TEXT NOT NULL,
      description    TEXT,
      due_date       TEXT,
      due_time       TEXT,
      priority       TEXT NOT NULL DEFAULT 'none'
                               CHECK(priority IN ('none', 'low', 'medium', 'high', 'urgent')),
      status         TEXT NOT NULL DEFAULT 'open'
                               CHECK(status IN ('open', 'in_progress', 'done')),
      completed_at   TEXT,
      raw_ics        TEXT NOT NULL,
      created_at     TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
      updated_at     TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
      UNIQUE(task_id, recurrence_id)
    );
    CREATE INDEX IF NOT EXISTS idx_caldav_server_todo_occurrences_task
      ON caldav_server_todo_occurrences(task_id, recurrence_id);
  `,
};
