export default {
    version: 176,
    description: 'Inventory: add family and personal asset visibility',
    up: `
      ALTER TABLE inventory_items ADD COLUMN asset_scope TEXT NOT NULL DEFAULT 'family'
        CHECK(asset_scope IN ('family', 'personal'));
      ALTER TABLE inventory_items ADD COLUMN visibility TEXT NOT NULL DEFAULT 'all'
        CHECK(visibility IN ('all', 'assignees', 'private'));

      CREATE TABLE inventory_item_assignments (
        item_id INTEGER NOT NULL REFERENCES inventory_items(id) ON DELETE CASCADE,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        PRIMARY KEY (item_id, user_id)
      );
      CREATE INDEX idx_inventory_item_assignments_user
        ON inventory_item_assignments(user_id);
    `,
  };
