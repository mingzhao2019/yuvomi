/**
 * Versioned, observation-only registry for native CalDAV clients.
 *
 * A profile is an interoperability routing hint, not an authorization or
 * data-model decision.  Keep the registry deliberately boring until a real
 * request/response sample and a focused regression test justify a
 * representation fork.
 */

export const CALDAV_CLIENT_PROFILE_REGISTRY_VERSION = 1;

const PROFILE_DEFINITIONS = Object.freeze([
  { id: 'feishu', family: 'feishu', platform: 'web-or-mobile', signals: ['feishu', 'lark'] },
  { id: 'davx5', family: 'davx5', platform: 'android', signals: ['davx5'] },
  { id: 'tasks-org', family: 'tasks-org', platform: 'android', signals: ['tasks.org'] },
  { id: 'jtx-board', family: 'jtx-board', platform: 'android', signals: ['jtx board'] },
  { id: 'dida', family: 'dida', platform: 'web-or-mobile', signals: ['ticktick', 'dida'] },
  { id: 'thunderbird', family: 'thunderbird', platform: 'desktop', signals: ['thunderbird', 'lightning'] },
  { id: 'em-client', family: 'em-client', platform: 'desktop', signals: ['em client'] },
  { id: 'outlook', family: 'outlook', platform: 'desktop-or-mobile', signals: ['outlook'] },
  {
    id: 'apple',
    family: 'apple-calendar-reminders',
    platform: 'apple',
    signals: ['calendaragent', 'dataaccessd', 'icloud', 'mac os', 'iphone', 'ipad', 'ios'],
  },
  { id: 'android', family: 'android-generic', platform: 'android', signals: ['android'] },
  { id: 'generic', family: 'generic', platform: 'unknown', signals: [] },
]);

const PROFILE_BY_ID = new Map(PROFILE_DEFINITIONS.map((profile) => [profile.id, profile]));

function signalText(userAgent = '', requestHeaders = {}) {
  const headers = requestHeaders && typeof requestHeaders === 'object' ? requestHeaders : {};
  return [
    userAgent,
    headers['x-client'],
    headers['x-client-name'],
    headers['x-app-name'],
    headers['x-ical-client'],
  ].filter((value) => value != null).map(String).join(' ').toLowerCase();
}

/** Return a known profile id, or generic for untrusted/unknown input. */
export function normalizeCaldavClientProfile(value) {
  const candidate = String(value || '').trim().toLowerCase();
  return PROFILE_BY_ID.has(candidate) ? candidate : 'generic';
}

/** Detect identity only; this function must not encode RFC behavior. */
export function detectCaldavClientProfile(userAgent = '', requestHeaders = {}) {
  const text = signalText(userAgent, requestHeaders);
  return PROFILE_DEFINITIONS.find((profile) => profile.signals.some((signal) => text.includes(signal)))?.id || 'generic';
}

export function caldavClientProfileInfo(value) {
  const profile = PROFILE_BY_ID.get(normalizeCaldavClientProfile(value));
  return {
    id: profile.id,
    family: profile.family,
    platform: profile.platform,
    registryVersion: CALDAV_CLIENT_PROFILE_REGISTRY_VERSION,
    // No behavior fork is enabled by registration alone.
    representationForks: [],
  };
}

export function caldavClientProfiles() {
  return PROFILE_DEFINITIONS.map(({ id, family, platform }) => ({
    id,
    family,
    platform,
    registryVersion: CALDAV_CLIENT_PROFILE_REGISTRY_VERSION,
    representationForks: [],
  }));
}

