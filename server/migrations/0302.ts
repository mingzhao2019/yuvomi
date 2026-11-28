export default {
  version: 302,
  description: 'CalDAV VTODO: track explicit local reminder edits',
  up: `
    ALTER TABLE tasks ADD COLUMN reminder_outbound_dirty INTEGER NOT NULL DEFAULT 0
      CHECK (reminder_outbound_dirty IN (0, 1));
  `,
};
