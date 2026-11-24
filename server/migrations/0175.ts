export default {
    version: 175,
    description: 'Inventory: store asset cost lifecycle fields',
    up: `
      ALTER TABLE inventory_items ADD COLUMN sold_date TEXT;
      ALTER TABLE inventory_items ADD COLUMN sold_price REAL
        CHECK (sold_price IS NULL OR sold_price >= 0);
      ALTER TABLE inventory_items ADD COLUMN retired_date TEXT;
      ALTER TABLE inventory_items ADD COLUMN target_days INTEGER
        CHECK (target_days IS NULL OR target_days > 0);
    `,
  };
