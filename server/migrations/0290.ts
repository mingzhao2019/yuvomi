export default {
    version: 290,
    description: 'recipes: servings count (upstream v270, append-only)',
    up(database) {
      const has = database.prepare('PRAGMA table_info(recipes)').all().some((c) => c.name === 'servings');
      if (!has) {
        database.exec('ALTER TABLE recipes ADD COLUMN servings INTEGER CHECK (servings IS NULL OR servings BETWEEN 1 AND 99)');
      }
    },
  };
