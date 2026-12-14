/**
 * Native CalDAV endpoint and the loopback-only Node adapter used by Radicale.
 * The public path is intentionally mounted before Express JSON parsing so
 * text/calendar and text/vcard-like payloads reach Radicale byte-for-byte.
 */

import express from 'express';
import http from 'node:http';
import { randomUUID } from 'node:crypto';
import rateLimit from 'express-rate-limit';
import { HttpError } from '../utils/http-error.js';
import { canSignIn, isSplitExpenseGuest } from '../auth/users-shared.ts';
import { isLoopbackAddress, userIdFromPrincipal } from '../services/caldav-server-auth.js';
import { authenticateCaldavRequest } from '../services/caldav-server-auth.js';
import { caldavClientProfileContext } from '../services/caldav-client-profiles.js';
import { createCaldavStore, MAX_ICS_BYTES } from '../services/caldav-dav-store.ts';
import { activeAccountSql } from '../services/account-state.js';
import * as db from '../db.js';
import { getInternalSecret, getRadicaleTarget, isRadicaleReady } from '../services/caldav-radicale.js';

const HOP_BY_HOP = new Set([
  'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
  'te', 'trailer', 'transfer-encoding', 'upgrade',
]);
const activeMutations = new Map();
const store = () => createCaldavStore(db.get());

function errorResponse(res, error) {
  const status = Number.isInteger(error?.status) ? error.status : 500;
  // Preserve a storage refusal across Radicale's exception translation. In
  // particular, a concurrent edit must remain HTTP 412 at the public endpoint.
  if (res.locals?.caldavMutation) res.locals.caldavMutation.error = error;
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

function copyResponseHeaders(upstream, res, { omitContentLength = false } = {}) {
  for (const [name, value] of Object.entries(upstream.headers)) {
    if (HOP_BY_HOP.has(name.toLowerCase()) || value == null) continue;
    if (omitContentLength && name.toLowerCase() === 'content-length') continue;
    res.setHeader(name, value);
  }
}

function rewriteDavHref(req, target, value) {
  const raw = String(value || '').trim();
  if (!raw) return raw;
  const mount = String(req.baseUrl || '/dav').replace(/\/+$/, '') || '/dav';
  const publicOrigin = `${req.protocol || 'http'}://${String(req.headers.host || 'localhost')}`;
  const backendOrigin = `http://${target.host}:${target.port}`;
  let path = raw;
  let absolute = false;
  let query = '';
  let hash = '';
  try {
    if (/^https?:\/\//i.test(raw)) {
      const parsed = new URL(raw);
      if (parsed.origin !== backendOrigin && parsed.origin !== publicOrigin) return raw;
      absolute = true;
      path = parsed.pathname || '/';
      query = parsed.search;
      hash = parsed.hash;
    } else if (!raw.startsWith('/')) {
      path = `/${raw}`;
    }
  } catch {
    return raw;
  }
  if (path === mount || path.startsWith(`${mount}/`)) return raw;
  const publicPath = `${mount}${path === '/' ? '/' : path.startsWith('/') ? path : `/${path}`}`;
  return absolute ? `${publicOrigin}${publicPath}${query}${hash}` : `${publicPath}${query}${hash}`;
}

/**
 * Radicale is mounted on loopback at `/`, while the public proxy is mounted at
 * `/dav`.  Its absolute DAV hrefs therefore need the public mount restored so
 * CalDAV clients can follow principal/home/collection links.  Restrict this
 * rewrite to XML DAV responses; calendar-data and other object bodies must
 * remain byte-for-byte untouched.
 */
function rewriteDavXmlHrefs(req, target, body) {
  return String(body).replace(
    /(<(?:[A-Za-z_][\w.-]*:)?href(?:\s[^>]*)?>)([\s\S]*?)(<\/(?:[A-Za-z_][\w.-]*:)?href>)/gi,
    (_match, open, value, close) => `${open}${rewriteDavHref(req, target, value)}${close}`,
  );
}

function rewriteDavHrefForBackend(req, value) {
  const raw = String(value || '').trim();
  if (!raw) return raw;
  const mount = String(req.baseUrl || '/dav').replace(/\/+$/, '') || '/dav';
  const publicOrigin = `${req.protocol || 'http'}://${String(req.headers.host || 'localhost')}`;
  let path = raw;
  let absolute = false;
  let query = '';
  let hash = '';
  try {
    if (/^https?:\/\//i.test(raw)) {
      const parsed = new URL(raw);
      if (parsed.origin !== publicOrigin) return raw;
      absolute = true;
      path = parsed.pathname || '/';
      query = parsed.search;
      hash = parsed.hash;
    } else if (!raw.startsWith('/')) {
      return raw;
    }
  } catch {
    return raw;
  }
  if (path === mount) path = '/';
  else if (path.startsWith(`${mount}/`)) path = path.slice(mount.length) || '/';
  else if (absolute) return raw;
  return `${path}${query}${hash}`;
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

  const mount = String(req.baseUrl || '/dav').replace(/\/+$/, '') || '/dav';
  let path = parsed.pathname || '/';
  if (path === mount) path = '/';
  else if (path.startsWith(`${mount}/`)) path = path.slice(mount.length) || '/';
  else if (parsed.host) return raw;
  return `${path}${parsed.search || ''}`;
}

async function publicDavProxy(req, res) {
  const auth = await authenticateCaldavRequest(req);
  if (!auth.ok) return sendAuthFailure(res, auth);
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
  // DAV XML hrefs may need the public `/dav` mount restored below.  Ask the
  // loopback backend for an uncompressed representation so the proxy can
  // rewrite XML without copying a stale Content-Encoding header.
  headers['accept-encoding'] = 'identity';
  if (headers.destination) headers.destination = rewriteDavDestination(req, headers.destination);
  headers['x-remote-user'] = auth.principal;
  headers['x-yuvomi-client-profile'] = auth.profile;
  headers['x-yuvomi-client-profile-version'] = String(auth.profileVersion);
  const requestId = randomUUID();
  headers['x-yuvomi-request-id'] = requestId;
  const contentType = String(req.headers['content-type'] || '');
  const rewritesRequestBody = /xml/i.test(contentType)
    && ['ACL', 'MKCALENDAR', 'PROPFIND', 'PROPPATCH', 'REPORT'].includes(String(req.method || '').toUpperCase());
  let requestBody;
  if (rewritesRequestBody) {
    const originalBody = await readRequestBody(req);
    requestBody = Buffer.from(rewriteDavXmlHrefsForBackend(req, originalBody.toString('utf8')));
    headers['content-length'] = String(requestBody.length);
  }

  const mutation = ['PUT', 'DELETE', 'MOVE', 'MKCALENDAR', 'PROPPATCH', 'ACL'].includes(req.method)
    ? { error: null }
    : null;
  if (mutation) {
    activeMutations.set(requestId, mutation);
    res.once('close', () => activeMutations.delete(requestId));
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
    if (mutation?.error) {
      response.resume();
      return errorResponse(res, mutation.error);
    }
    const contentType = String(response.headers['content-type'] || '');
    if (!/xml/i.test(contentType)) {
      res.status(response.statusCode || 502);
      copyResponseHeaders(response, res);
      response.pipe(res);
      return;
    }
    const chunks = [];
    response.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
    response.once('end', () => {
      const body = rewriteDavXmlHrefs(req, target, Buffer.concat(chunks).toString('utf8'));
      res.status(response.statusCode || 502);
      copyResponseHeaders(response, res, { omitContentLength: true });
      res.end(body);
    });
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

function internalRequest(req, res, next) {
  if (!isLoopbackAddress(req.socket.remoteAddress)) return res.status(404).end();
  const secret = req.headers['x-yuvomi-caldav-internal'];
  const expected = getInternalSecret();
  if (!secret || !expected || secret !== expected) return res.status(404).end();
  if (['PUT', 'POST', 'DELETE'].includes(req.method)) {
    res.locals.caldavMutation = activeMutations.get(req.headers['x-yuvomi-request-id']);
  }
  // Radicale calls the health probe before it has a user-bound collection
  // context.  The random loopback secret and socket check are sufficient for
  // this non-data endpoint; all other adapter methods still require a
  // validated principal below.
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

function internalClientProfileOptions(req) {
  return { clientProfile: req.caldavInternalProfileContext };
}

const internal = express.Router();
internal.use(internalRequest);

internal.get('/health', (_req, res) => res.json({ ok: true }));

internal.get('/rights', (req, res) => {
  try {
    return res.json({
      permissions: store().permissionsForPath(
        req.caldavInternalUserId,
        req.caldavInternalPrincipal,
        req.query.path || '/',
        internalClientProfileOptions(req),
      ),
    });
  } catch (error) {
    return errorResponse(res, error);
  }
});

internal.get('/discover', (req, res) => {
  try {
    return res.json(store().discover(
      req.caldavInternalUserId,
      req.caldavInternalPrincipal,
      req.query.path || '/',
      req.query.depth || '0',
      internalClientProfileOptions(req),
    ));
  } catch (error) {
    return errorResponse(res, error);
  }
});

internal.get('/collection', (req, res) => {
  try {
    return res.json(store().readableCollectionInfo(
      req.caldavInternalUserId,
      req.query.collection,
      internalClientProfileOptions(req),
    ));
  } catch (error) {
    return errorResponse(res, error);
  }
});

internal.get('/objects', (req, res) => {
  try {
    const result = store().listObjects(
      req.caldavInternalUserId,
      req.query.collection,
      internalClientProfileOptions(req),
    );
    return res.json({ info: result.info, objects: result.objects });
  } catch (error) {
    return errorResponse(res, error);
  }
});

internal.get('/object', (req, res) => {
  try {
    return res.json(store().getObject(
      req.caldavInternalUserId,
      req.query.collection,
      req.query.href,
      internalClientProfileOptions(req),
    ));
  } catch (error) {
    return errorResponse(res, error);
  }
});

internal.get('/sync', (req, res) => {
  try {
    return res.json(store().syncObjects(
      req.caldavInternalUserId,
      req.query.collection,
      req.query.token || '',
      internalClientProfileOptions(req),
    ));
  } catch (error) {
    return errorResponse(res, error);
  }
});

internal.post('/collection', express.json({ limit: '32kb' }), (req, res) => {
  try {
    return res.status(201).json(store().createCollection(
      req.caldavInternalUserId,
      req.caldavInternalPrincipal,
      req.body?.path,
      req.body?.props || {},
      internalClientProfileOptions(req),
    ));
  } catch (error) {
    return errorResponse(res, error);
  }
});

internal.delete('/collection', (req, res) => {
  try {
    return res.json(store().deleteCollection(
      req.caldavInternalUserId,
      req.query.collection,
      internalClientProfileOptions(req),
    ));
  } catch (error) {
    return errorResponse(res, error);
  }
});

internal.put('/object', express.raw({ type: '*/*', limit: MAX_ICS_BYTES }), (req, res) => {
  try {
    const result = store().writeObject(
      req.caldavInternalUserId,
      req.query.collection,
      req.body,
      {
        href: req.query.href,
        ifMatch: req.headers['x-yuvomi-if-match'] || null,
        ifNoneMatch: req.headers['x-yuvomi-if-none-match'] || null,
        clientProfile: req.caldavInternalProfileContext,
      },
    );
    return res.status(201).json(result);
  } catch (error) {
    return errorResponse(res, error);
  }
});

internal.post('/move', express.json({ limit: '32kb' }), (req, res) => {
  try {
    const result = store().moveObject(
      req.caldavInternalUserId,
      req.body?.source_collection,
      req.body?.source_href,
      req.body?.target_collection,
      req.body?.target_href,
      {
        ifMatch: req.headers['x-yuvomi-if-match'] || null,
        clientProfile: req.caldavInternalProfileContext,
      },
    );
    return res.json(result);
  } catch (error) {
    return errorResponse(res, error);
  }
});

internal.delete('/object', (req, res) => {
  try {
    return res.json(store().deleteObject(
      req.caldavInternalUserId,
      req.query.collection,
      req.query.href,
      {
        ifMatch: req.headers['x-yuvomi-if-match'] || null,
        clientProfile: req.caldavInternalProfileContext,
      },
    ));
  } catch (error) {
    return errorResponse(res, error);
  }
});

internal.post('/meta', express.json({ limit: '32kb' }), (req, res) => {
  try {
    return res.json(store().setCollectionMeta(
      req.caldavInternalUserId,
      req.query.collection,
      req.body || {},
      internalClientProfileOptions(req),
    ));
  } catch (error) {
    return errorResponse(res, error);
  }
});

// The public proxy is gated by the database setting; the internal adapter is
// additionally reachable only from loopback with the process secret.
export {
  caldavWellKnownRouter,
  caldavDavRouter,
  internal as caldavServerInternalRouter,
};
