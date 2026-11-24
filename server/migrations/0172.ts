export default {
    version: 172,
    description: 'Users: remember onboarding walkthrough per account',
    // The walkthrough used to live only in localStorage. Existing accounts
    // have already seen it in the browser-based implementation; new accounts
    // start at zero and are shown the current version once.
    up: `
      ALTER TABLE users ADD COLUMN onboarding_version INTEGER NOT NULL DEFAULT 0;
      UPDATE users SET onboarding_version = 1;
    `,
  };
