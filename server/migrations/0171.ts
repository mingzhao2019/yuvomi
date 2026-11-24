export default {
    version: 171,
    description: 'Calendar: track explicit event color changes',
    up: `
      ALTER TABLE calendar_events ADD COLUMN color_modified INTEGER NOT NULL DEFAULT 0;
      UPDATE calendar_events SET color_modified = user_modified;
    `,
  };
