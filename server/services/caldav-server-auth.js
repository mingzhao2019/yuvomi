/**
 * Authentication and client-profile detection for Yuvomi's native CalDAV
 * endpoint.
 *
 * CalDAV clients use HTTP Basic authentication and usually cannot carry the
 * browser session's CSRF token.  They therefore receive a separate, revocable
 * app password.  The password is never logged and is never stored in plain
 * text.
 */

import * as db from '../db.js';
import { verifyPassword } from '../utils/password.js';
import { activeAccountSql } from './account-state.js';

const REALM = 'Yuvomi CalDAV';
const PRINCIPAL_PREFIX = 'user-';

function serverEnabled(database = db.get()) {
  if (process.env.CALDAV_SERVER_ENABLED === 'true') return true;
  try {
    return Boolean(database.prepare(
      'SELECT enabled FROM caldav_server_settings WHERE id = 1'
    ).get()?.enabled);
  } catch {
    // A database before migration 293 must not accidentally expose DAV.
    return false;
  }
}

function parseBasicAuthorization(value) {
  if (typeof value !== 'string' || !/^Basic\s+/i.test(value)) return null;
  const encoded = value.replace(/^Basic\s+/i, '').trim();
  if (!encoded || encoded.length > 4096) return null;
  let decoded;
  try {
    decoded = Buffer.from(encoded, 'base64').toString('utf8');
  } catch {
    return null;
  }
  const separator = decoded.indexOf(':');
  if (separator <= 0) return null;
  const username = decoded.slice(0, separator);
  const password = decoded.slice(separator + 1);
  if (!username || !password || username.length > 160 || password.length > 4096) return null;
  return { username, password };
}

/**
 * Detects only a compatibility profile. It is an input to future, narrowly
 * scoped representation quirks; RFC semantics must never depend on this value.
 *
 * Some Apple/Android clients do not use a browser-like User-Agent. Keep the
 * optional header map deliberately small and untrusted: it is only a routing
 * hint, never an authorization or data-model decision.
 */
function detectCaldavClientProfile(userAgent = '', requestHeaders = {}) {
  const headerSignals = [
    requestHeaders['x-client'],
    requestHeaders['x-client-name'],
    requestHeaders['x-app-name'],
    requestHeaders['x-ical-client'],
  ].filter(Boolean).join(' ');
  const ua = `${String(userAgent)} ${headerSignals}`.toLowerCase();
  if (ua.includes('feishu') || ua.includes('lark')) return 'feishu';
  if (ua.includes('davx5')) return 'davx5';
  if (ua.includes('tasks.org')) return 'tasks-org';
  if (ua.includes('jtx board')) return 'jtx-board';
  if (ua.includes('ticktick') || ua.includes('dida')) return 'dida';
  if (ua.includes('thunderbird') || ua.includes('lightning')) return 'thunderbird';
  if (ua.includes('em client')) return 'em-client';
  if (ua.includes('outlook')) return 'outlook';
  if (ua.includes('calendaragent') || ua.includes('dataaccessd') || ua.includes('icloud')
    || ua.includes('mac os') || ua.includes('iphone') || ua.includes('ipad') || ua.includes('ios')) return 'apple';
  if (ua.includes('android')) return 'android';
  return 'generic';
}

function principalForUser(userId) {
  return `${PRINCIPAL_PREFIX}${Number(userId)}`;
}

function userIdFromPrincipal(principal) {
  const match = new RegExp(`^${PRINCIPAL_PREFIX}(\\d+)$`).exec(String(principal || ''));
  const id = match ? Number(match[1]) : NaN;
  return Number.isInteger(id) && id > 0 ? id : null;
}

function unauthorized(reason = 'caldav_auth_required') {
  return { ok: false, status: 401, reason, realm: REALM };
}

/**
 * Authenticate one public DAV request.  The returned principal is safe for a
 * Radicale path segment and is the only identity forwarded to the storage
 * adapter.
 */
export async function authenticateCaldavRequest(req, { touch = true } = {}) {
  const database = db.get();
  if (!serverEnabled(database)) return { ok: false, status: 404, reason: 'caldav_disabled' };

  const credentials = parseBasicAuthorization(req.headers.authorization);
  if (!credentials) return unauthorized();

  const row = database.prepare(`
    SELECT c.*, u.username AS account_username, u.display_name, u.role,
           u.avatar_color, u.deactivated_at
      FROM caldav_server_credentials c
      JOIN users u ON u.id = c.user_id
     WHERE c.username = ? AND ${activeAccountSql('u')}
  `).get(credentials.username);
  if (!row || row.revoked_at || (row.expires_at && row.expires_at <= new Date().toISOString())) {
    // Keep the response indistinguishable from an invalid password.  Do not
    // reveal whether a credential name exists.
    return unauthorized('caldav_auth_invalid');
  }

  let verified = false;
  try {
    verified = (await verifyPassword(credentials.password, row.password_hash)).valid;
  } catch {
    verified = false;
  }
  if (!verified) return unauthorized('caldav_auth_invalid');

  if (touch && !db.isRestoreRunning()) {
    database.prepare(
      "UPDATE caldav_server_credentials SET last_used_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now') WHERE id = ?"
    ).run(row.id);
  }

  return {
    ok: true,
    userId: Number(row.user_id),
    principal: principalForUser(row.user_id),
    username: row.username,
    accountUsername: row.account_username,
    displayName: row.display_name,
    role: row.role,
    profile: detectCaldavClientProfile(req.headers['user-agent'], req.headers),
  };
}

/** Internal adapter guard: only the loopback Radicale process may use it. */
export function isLoopbackAddress(address) {
  return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1';
}

export {
  REALM,
  PRINCIPAL_PREFIX,
  detectCaldavClientProfile,
  principalForUser,
  userIdFromPrincipal,
  parseBasicAuthorization,
  serverEnabled,
};
