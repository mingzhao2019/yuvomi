/**
 * Native CalDAV/CardDAV proxy and loopback-only identity/permission integration.
 * The public path is intentionally mounted before Express JSON parsing so
 * text/calendar and text/vcard-like payloads reach Radicale byte-for-byte.
 */

import express from 'express';
import http from 'node:http';
import rateLimit from 'express-rate-limit';
import { createLogger } from '../logger.js';
import { HttpError } from '../utils/http-error.js';
import { canSignIn, isSplitExpenseGuest } from '../auth/users-shared.ts';
import { isLoopbackAddress, userIdFromPrincipal } from '../services/caldav-server-auth.js';
import { authenticateCaldavRequest } from '../services/caldav-server-auth.js';
import { caldavClientProfileContext } from '../services/caldav-client-profiles.js';
import { nativeDavPermissions } from '../services/caldav-native-management.ts';
import { activeAccountSql } from '../services/account-state.js';
import * as db from '../db.js';
import { getInternalSecret, getRadicaleTarget, isRadicaleReady } from '../services/caldav-radicale.js';

const HOP_BY_HOP = new Set([
  'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
  'te', 'trailer', 'transfer-encoding', 'upgrade',
]);
const MAX_ICS_BYTES = 2 * 1024 * 1024;
const DAV_MOUNT = '/dav';
const log = createLogger('DAVRequests');
const DAV_WRITE_METHODS = new Set(['PUT', 'DELETE', 'MKCALENDAR', 'MKCOL', 'PROPPATCH', 'MOVE', 'COPY', 'ACL']);
function errorResponse(res, error) {
  const status = Number.isInteger(error?.status) ? error.status : 500;
  const body = {
    error: status >= 500 ? 'CalDAV server error.' : (error?.message || 'CalDAV request rejected.'),
    code: status,
    reason: error?.code || 'caldav_server_error',
  };
  return res.status(status).json(body);
}

function sendAuthFailure(res, result) {
  if (result.status === 401) res.setHeader('WWW-Authenticate', `Basic realm="${result.realm}"`);
  return res.status(result.status).json({
    error: result.status === 401 ? 'CalDAV authentication required.' : 'CalDAV server is disabled.',
    code: result.status,
    reason: result.reason,
  });
}

function copyResponseHeaders(upstream, res) {
  for (const [name, value] of Object.entries(upstream.headers)) {
    if (HOP_BY_HOP.has(name.toLowerCase()) || value == null) continue;
    res.setHeader(name, value);
  }
}

// Native Radicale receives the public script name and therefore expects
// mounted hrefs in REPORT and MOVE too. Only normalize the old, unmounted
// principal namespace; leave foreign URLs, mailto identities and other DAV
// property values untouched.
function rewriteDavHrefForBackend(req, value) {
  const raw = String(value || '').trim();
  if (!raw) return raw;
  const publicOrigin = `${req.protocol || 'http'}://${String(req.headers.host || 'localhost')}`;
  let path = raw;
  let query = '';
  let hash = '';
  try {
    if (/^https?:\/\//i.test(raw)) {
      const parsed = new URL(raw);
      if (parsed.origin !== publicOrigin) return raw;
      path = parsed.pathname || '/';
      query = parsed.search;
      hash = parsed.hash;
    } else if (!raw.startsWith('/')) {
      return raw;
    }
  } catch {
    return raw;
  }
  if (!/^\/user-[1-9]\d*(?:\/|$)/.test(path)) return raw;
  return `${DAV_MOUNT}${path}${query}${hash}`;
}

function rewriteDavXmlHrefsForBackend(req, body) {
  return String(body).replace(
    /(<(?:[A-Za-z_][\w.-]*:)?href(?:\s[^>]*)?>)([\s\S]*?)(<\/(?:[A-Za-z_][\w.-]*:)?href>)/gi,
    (_match, open, value, close) => `${open}${rewriteDavHrefForBackend(req, value)}${close}`,
  );
}

function readRequestBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_ICS_BYTES) {
        chunks.length = 0;
        reject(new HttpError(413, 'The CalDAV request body is too large.', { reason: 'caldav_body_too_large' }));
        return;
      }
      chunks.push(Buffer.from(chunk));
    });
    req.once('end', () => resolve(Buffer.concat(chunks)));
    req.once('error', reject);
    req.once('aborted', () => reject(new Error('CalDAV client aborted the request.')));
  });
}

function rewriteDavDestination(req, value) {
  const raw = String(value || '').trim();
  if (!raw) return raw;
  const publicHost = String(req.headers.host || '').toLowerCase();
  let parsed;
  try {
    parsed = new URL(raw, `${req.protocol || 'http'}://${publicHost || 'localhost'}`);
  } catch {
    return raw;
  }
  if (parsed.host && publicHost && parsed.host.toLowerCase() !== publicHost) return raw;

  let path = parsed.pathname || '/';
  if (/^\/user-[1-9]\d*(?:\/|$)/.test(path)) path = `${DAV_MOUNT}${path}`;
  if (path !== DAV_MOUNT && !path.startsWith(`${DAV_MOUNT}/`)) return raw;
  // Same-host destinations become origin-relative for the loopback Host;
  // Radicale validates and strips the script name itself.
  return `${path}${parsed.search || ''}`;
}

async function publicDavProxy(req, res) {
  const method = String(req.method || '').toUpperCase();
  const startedAt = Date.now();
  let profile = 'generic';
  res.once('finish', () => {
    if (res.statusCode < 400 && !DAV_WRITE_METHODS.has(method)) return;
    // Metadata only: enough to distinguish an Apple upload from a provider
    // read without recording credentials, object paths or calendar contents.
    const details = { method, profile, status: res.statusCode, durationMs: Date.now() - startedAt };
    if (res.statusCode >= 400) log.warn('DAV request failed.', details);
    else log.info('DAV write completed.', details);
  });
  const auth = await authenticateCaldavRequest(req);
  if (!auth.ok) return sendAuthFailure(res, auth);
  profile = caldavClientProfileContext(auth.profile).id;
  if (!isRadicaleReady()) {
    return res.status(503).json({
      error: 'The CalDAV server is not ready.',
      code: 503,
      reason: 'caldav_server_not_ready',
    });
  }
  const target = getRadicaleTarget();
  if (!target) return res.status(503).end();

  const headers = {};
  for (const [name, value] of Object.entries(req.headers)) {
    const lower = name.toLowerCase();
    if (lower === 'host' || lower === 'authorization' || HOP_BY_HOP.has(lower)) continue;
    if (value !== undefined) headers[name] = value;
  }
  headers.host = `127.0.0.1:${target.port}`;
  // Let native Radicale generate all public hrefs and redirects. Never trust
  // a client-supplied script name, and never regex-rewrite response object data.
  headers['x-script-name'] = DAV_MOUNT;
  headers['accept-encoding'] = 'identity';
  if (headers.destination) headers.destination = rewriteDavDestination(req, headers.destination);
  headers['x-remote-user'] = auth.principal;
  headers['x-yuvomi-client-profile'] = auth.profile;
  headers['x-yuvomi-client-profile-version'] = String(auth.profileVersion);
  headers['x-yuvomi-caldav-internal'] = getInternalSecret() || '';
  const contentType = String(req.headers['content-type'] || '');
  const rewritesRequestBody = /xml/i.test(contentType)
    && ['ACL', 'MKCALENDAR', 'PROPFIND', 'PROPPATCH', 'REPORT'].includes(String(req.method || '').toUpperCase());
  let requestBody;
  if (rewritesRequestBody) {
    const originalBody = await readRequestBody(req);
    requestBody = Buffer.from(rewriteDavXmlHrefsForBackend(req, originalBody.toString('utf8')));
    headers['content-length'] = String(requestBody.length);
  }

  const upstream = http.request({
    host: '127.0.0.1',
    port: target.port,
    method: req.method,
    path: req.url,
    headers,
  }, (response) => {
    const failResponse = () => {
      if (res.writableEnded || res.destroyed) return;
      if (!res.headersSent) return res.status(502).json({ error: 'CalDAV backend response interrupted.', code: 502 });
      res.destroy();
    };
    response.once('error', failResponse);
    response.once('aborted', failResponse);
    res.status(response.statusCode || 502);
    copyResponseHeaders(response, res);
    response.pipe(res);
  });
  upstream.once('error', (error) => {
    if (!res.headersSent) return res.status(502).json({ error: 'CalDAV backend unavailable.', code: 502, reason: error.code || 'caldav_proxy_error' });
    res.destroy(error);
  });
  upstream.setTimeout(60_000, () => upstream.destroy(new Error('CalDAV backend timed out.')));
  req.once('aborted', () => upstream.destroy());
  if (requestBody !== undefined) upstream.end(requestBody);
  else req.pipe(upstream);
}

// CalDAV discovery uses PROPFIND as well as GET/HEAD (RFC 6764). Redirect
// before authentication so clients can find the DAV mount for every method.
const caldavWellKnownRouter = express.Router();
caldavWellKnownRouter.all('/', (_req, res) => res.redirect(301, '/dav/'));

// Keep the public proxy on an explicit mount path.  Apart from making the
// Express stack easier to audit, this prevents a root-mounted router from
// looking like a database-free global middleware during restore gating.
const caldavDavRouter = express.Router();
caldavDavRouter.use(rateLimit({
  windowMs: Number.parseInt(process.env.RATE_LIMIT_WINDOW_MS, 10) || 60_000,
  max: Number.parseInt(process.env.RATE_LIMIT_MAX_ATTEMPTS, 10) || 20,
  skip: (req) => !req.headers.authorization,
  skipSuccessfulRequests: true,
  requestWasSuccessful: (_req, res) => res.statusCode !== 401,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many CalDAV sign-in attempts. Please wait.', code: 429, reason: 'caldav_auth_rate_limited' },
}));
caldavDavRouter.use(publicDavProxy);

// Existing Apple Calendar requests have been observed using /user-N/... even
// after discovery at /dav/. Accept that exact namespace through the SAME
// authentication, rate limit and native rights checks; no generic root proxy
// and no redirect that might discard a PUT body. Responses remain canonical.
const caldavLegacyPathRouter = express.Router({ mergeParams: true });
caldavLegacyPathRouter.use((req, res, next) => {
  if (!/^[1-9]\d*$/.test(String(req.params.principalId || ''))) return next('router');
  const originalUrl = req.url;
  req.url = `${req.baseUrl}${req.url}`;
  return caldavDavRouter(req, res, (error) => {
    req.url = originalUrl;
    next(error);
  });
});

function internalRequest(req, res, next) {
  if (!isLoopbackAddress(req.socket.remoteAddress)) return res.status(404).end();
  const secret = req.headers['x-yuvomi-caldav-internal'];
  const expected = getInternalSecret();
  if (!secret || !expected || secret !== expected) return res.status(404).end();
  // Only identity/permission checks remain here. All object data, ETags and
  // sync tokens are handled by native Radicale without a Node storage adapter.
  if (req.path === '/health') return next();
  const principal = String(req.headers['x-yuvomi-principal'] || '');
  const userId = userIdFromPrincipal(principal);
  if (!userId) return res.status(401).json({ error: 'Invalid CalDAV principal.', code: 401 });
  const active = db.get().prepare(
    `SELECT 1 FROM users u WHERE u.id = ? AND ${activeAccountSql('u')}`
  ).get(userId);
  if (!active || !canSignIn(db.get(), userId) || isSplitExpenseGuest(userId, db.get())) {
    return res.status(401).json({ error: 'Invalid CalDAV principal.', code: 401 });
  }
  req.caldavInternalUserId = userId;
  req.caldavInternalPrincipal = principal;
  req.caldavInternalProfileContext = caldavClientProfileContext(
    String(req.headers['x-yuvomi-client-profile'] || 'generic').slice(0, 40),
    String(req.headers['x-yuvomi-client-profile-version'] || '').slice(0, 20),
  );
  req.caldavInternalProfile = req.caldavInternalProfileContext.id;
  req.caldavInternalProfileVersion = String(req.caldavInternalProfileContext.registryVersion);
  return next();
}

const internal = express.Router();
internal.use(internalRequest);

internal.get('/health', (_req, res) => res.json({ ok: true }));

internal.get('/rights', (req, res) => {
  try {
    return res.json({
      permissions: nativeDavPermissions(
        db.get(),
        req.caldavInternalUserId,
        req.query.path || '/',
      ),
    });
  } catch (error) {
    return errorResponse(res, error);
  }
});


// The public proxy is gated by the database setting; the internal adapter is
// additionally reachable only from loopback with the process secret.
export {
  caldavWellKnownRouter,
  caldavDavRouter,
  caldavLegacyPathRouter,
  internal as caldavServerInternalRouter,
};
