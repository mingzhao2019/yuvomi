export default {
  version: 296,
  description: 'Calendar: persist explicit RDATE occurrence members for native CalDAV',
  up: `
    CREATE TABLE IF NOT EXISTS calendar_event_rdates (
      event_id       INTEGER NOT NULL REFERENCES calendar_events(id) ON DELETE CASCADE,
      recurrence_id  TEXT NOT NULL,
      end_datetime   TEXT,
      raw_value      TEXT NOT NULL,
      tzid           TEXT,
      is_date        INTEGER NOT NULL DEFAULT 0 CHECK(is_date IN (0,1)),
      is_period      INTEGER NOT NULL DEFAULT 0 CHECK(is_period IN (0,1)),
      PRIMARY KEY (event_id, recurrence_id)
    );
    CREATE INDEX IF NOT EXISTS idx_calendar_event_rdates_event
      ON calendar_event_rdates(event_id, recurrence_id);
  `,
};
