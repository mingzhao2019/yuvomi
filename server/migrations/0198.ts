export default {
    version: 198,
    description: 'Inventory and subscriptions: store the account username',
    up: `
      ALTER TABLE inventory_items ADD COLUMN account_username TEXT;
      ALTER TABLE budget_subscriptions ADD COLUMN account_username TEXT;
    `,
  };
