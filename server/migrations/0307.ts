export default {
  version: 307,
  description: 'Native Radicale: collection grants only; objects and sync remain in native storage',
  up: `
    CREATE TABLE dav_native_access (
      owner_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      href TEXT NOT NULL,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      access TEXT NOT NULL CHECK(access IN ('read', 'write')),
      PRIMARY KEY(owner_id, href, user_id)
    );
  `,
};
