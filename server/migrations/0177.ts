export default {
    version: 177,
    description: 'Calendar: persist reminder suppression and refresh provider reminder state',
    up: `
      ALTER TABLE calendar_events ADD COLUMN reminder_suppressed INTEGER NOT NULL DEFAULT 0;

      -- Existing provider cursors were created before event reminders were
      -- imported. Clear only the incremental state; the next normal sync
      -- rereads the provider's existing synchronization window.
      UPDATE google_calendar_selection
         SET sync_token = NULL, last_sync = NULL;
      UPDATE outlook_calendar_selection
         SET sync_cursor = NULL, last_inbound_sync = NULL, sync_error = NULL;
      UPDATE outlook_event_links
         SET content_hash = NULL, remote_content_hash = NULL;
      UPDATE ics_subscriptions
         SET etag = NULL, last_modified = NULL;
    `,
  };
