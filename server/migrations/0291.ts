export default {
    version: 291,
    description: 'split expenses: budget category (upstream v271, append-only)',
    up(database) {
      const map = [
        ['groceries', 'food'], ['rent', 'housing'], ['utilities', 'housing'], ['home', 'housing'],
        ['school', 'education'], ['travel', 'leisure'], ['subscriptions', 'leisure'],
        ['shopping', 'shopping_clothing'], ['health', 'personal_health'],
      ];
      const hasBudgetCategories = database
        .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'budget_categories'").get();
      for (const table of ['expenses', 'recurring_expenses']) {
        const cols = database.prepare(`PRAGMA table_info(${table})`).all();
        if (!cols.length) continue;
        if (!cols.some((c) => c.name === 'budget_category')) {
          database.exec(`ALTER TABLE ${table} ADD COLUMN budget_category TEXT`);
        }
        if (!hasBudgetCategories) continue;
        const update = database.prepare(`
          UPDATE ${table} SET budget_category = @to
           WHERE category = @from AND budget_category IS NULL
             AND EXISTS (SELECT 1 FROM budget_categories WHERE key = @to AND type = 'expense')`);
        for (const [from, to] of map) update.run({ from, to });
      }
    },
  };
