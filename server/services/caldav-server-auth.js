/**
 * Authentication and client-profile detection for Yuvomi's native CalDAV
 * endpoint.
 *
 * CalDAV clients use the existing Yuvomi username and password over HTTP
 * Basic authentication. Password verification shares the application's hash
 * implementation; no second account or plaintext password is stored.
 * Previously issued app passwords remain valid for existing clients.
 */

import * as db from '../db.js';
import { verifyPassword } from '../utils/password.js';
import { activeAccountSql } from './account-state.js';
import { canSignIn, isPasswordLoginEnabled, isSplitExpenseGuest } from '../auth/users-shared.ts';
import {
  CALDAV_CLIENT_PROFILE_REGISTRY_VERSION,
  detectCaldavClientProfile,
} from './caldav-client-profiles.js';

const REALM = 'Yuvomi CalDAV';
const PRINCIPAL_PREFIX = 'user-';

function serverEnabled(database = db.get()) {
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

  const account = database.prepare(`
    SELECT u.id AS user_id, u.username, u.username AS account_username,
           u.password_hash, u.display_name, u.role
      FROM users u
     WHERE u.username = ? AND ${activeAccountSql('u')}
  `).get(credentials.username);
  // Account usernames take precedence if an old app-password name collides.
  const row = account || database.prepare(`
    SELECT c.*, u.username AS account_username, u.display_name, u.role,
           u.avatar_color
      FROM caldav_server_credentials c
      JOIN users u ON u.id = c.user_id
     WHERE c.username = ? AND ${activeAccountSql('u')}
  `).get(credentials.username);
  let verified = false;
  try {
    // Unknown accounts do the same password work as an invalid password.
    verified = (await verifyPassword(credentials.password, row?.password_hash)).valid;
  } catch {
    verified = false;
  }
  if (!row || !verified) return unauthorized('caldav_auth_invalid');
  if (!serverEnabled(database)) return { ok: false, status: 404, reason: 'caldav_disabled' };

  // Verification awaits hashing. Re-read the live credential so a concurrent
  // password change, revocation or account deactivation invalidates this request.
  const current = account
    ? database.prepare(`
      SELECT u.password_hash, u.username FROM users u
       WHERE u.id = ? AND ${activeAccountSql('u')}
    `).get(row.user_id)
    : database.prepare(`
      SELECT c.password_hash, c.revoked_at, c.expires_at
        FROM caldav_server_credentials c
        JOIN users u ON u.id = c.user_id
       WHERE c.id = ? AND ${activeAccountSql('u')}
    `).get(row.id);
  if (!current || current.password_hash !== row.password_hash
      || (account && current.username !== credentials.username)
      || current.revoked_at
      || (current.expires_at && current.expires_at <= new Date().toISOString())
      || !canSignIn(database, row.user_id)
      || isSplitExpenseGuest(row.user_id, database)) {
    return unauthorized('caldav_auth_invalid');
  }
  if (account && !isPasswordLoginEnabled(database)) {
    return unauthorized('caldav_auth_invalid');
  }

  if (!account && touch && !db.isRestoreRunning()) {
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
    profileVersion: CALDAV_CLIENT_PROFILE_REGISTRY_VERSION,
  };
}

/** Internal adapter guard: only the loopback Radicale process may use it. */
export function isLoopbackAddress(address) {
  return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1';
}

export {
  REALM,
  PRINCIPAL_PREFIX,
  CALDAV_CLIENT_PROFILE_REGISTRY_VERSION,
  detectCaldavClientProfile,
  principalForUser,
  userIdFromPrincipal,
  parseBasicAuthorization,
  serverEnabled,
};
