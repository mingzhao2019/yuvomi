export default {
  version: 299,
  description: 'CalDAV server: retain native VTODO occurrence completion history',
  up: `
    CREATE TABLE IF NOT EXISTS caldav_server_todo_occurrence_completions (
      id             INTEGER PRIMARY KEY AUTOINCREMENT,
      task_id        INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
      recurrence_id  TEXT NOT NULL,
      completed_at   TEXT NOT NULL,
      source         TEXT NOT NULL DEFAULT 'caldav',
      created_at     TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
      UNIQUE(task_id, recurrence_id, completed_at)
    );
    CREATE INDEX IF NOT EXISTS idx_caldav_server_todo_occurrence_completions
      ON caldav_server_todo_occurrence_completions(task_id, recurrence_id, completed_at);
    INSERT OR IGNORE INTO caldav_server_todo_occurrence_completions
      (task_id, recurrence_id, completed_at, source)
    SELECT task_id, recurrence_id,
           COALESCE(completed_at, strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
           'caldav'
      FROM caldav_server_todo_occurrences
     WHERE status = 'done';
  `,
};
