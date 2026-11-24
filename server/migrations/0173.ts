export default {
    version: 173,
    description: 'Reminders: inherit shared event reminders for assignees',
    up: `
      ALTER TABLE reminders ADD COLUMN assigned_from INTEGER REFERENCES users(id) ON DELETE SET NULL;
      CREATE INDEX IF NOT EXISTS idx_reminders_assigned_from ON reminders(assigned_from);
    `,
  };
