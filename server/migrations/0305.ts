export default {
  version: 305,
  description: 'Family: user availability status with expiry (#1591; renumbered after local v287)',
  // An availability status belongs to one member and expires automatically.
  // The upstream migration used v287, but this repository already has a
  // published local v287, so the schema change is appended at the next free
  // version to preserve migration history.
  up: `
    CREATE TABLE IF NOT EXISTS user_availability (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      state      TEXT    NOT NULL CHECK (state IN ('available', 'busy', 'do_not_disturb', 'away')),
      note       TEXT,
      expires_at TEXT    NOT NULL,
      created_at TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
      updated_at TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
      UNIQUE (user_id)
    );
  `,
};
