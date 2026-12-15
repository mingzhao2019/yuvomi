/** Management API for the opt-in native CalDAV server. */

import express from 'express';
import { randomBytes } from 'node:crypto';
import { requireAuth, requireAdmin } from '../auth.js';
import { isAdminRequest } from '../middleware/require-admin.js';
import { csrfMiddleware } from '../middleware/csrf.js';
import { validateRequest } from '../api/validate-request.ts';
import * as db from '../db.js';
import { hashPassword } from '../utils/password.js';
import { isRadicaleReady, startRadicale, stopRadicale } from '../services/caldav-radicale.js';
import { createNativeDavManagement } from '../services/caldav-native-management.ts';
import { runDbJob } from '../utils/db-job.ts';
import { SKIPPED_FOR_RESTORE } from '../utils/restore-state.js';

const router = express.Router();
/**
 * @param {keyof ReturnType<typeof createNativeDavManagement>} method
 * @param {unknown[]} args
 */
async function manage(method, ...args) {
  const result = await runDbJob(database => Reflect.apply(createNativeDavManagement(database)[method], undefined, args));
  if (result === SKIPPED_FOR_RESTORE) {
    throw Object.assign(new Error('DAV management is unavailable during restore.'), { status: 503 });
  }
  return result;
}
const CREDENTIAL_NAME_MAX = 80;
let settingsUpdate = Promise.resolve();

function actorId(req) {
  return Number(req.authUserId || req.session?.userId);
}

function serializeCredential(row) {
  return {
    id: row.id,
    user_id: row.user_id,
    username: row.username,
    name: row.name,
    expires_at: row.expires_at,
    revoked_at: row.revoked_at,
    last_used_at: row.last_used_at,
    created_at: row.created_at,
  };
}

function handleStoreError(res, next, error) {
  const status = Number(error?.status);
  if (status >= 400 && status < 500) {
    return res.status(status).json({
      error: error.message || 'CalDAV request rejected.',
      code: status,
      reason: error.code || 'caldav_store_error',
    });
  }
  return next(error);
}

router.get('/settings', requireAuth, requireAdmin, validateRequest(), (_req, res) => {
  const row = db.get().prepare('SELECT enabled, updated_at FROM caldav_server_settings WHERE id = 1').get();
  res.json({
    data: {
      enabled: Boolean(row?.enabled),
      ready: isRadicaleReady(),
      updated_at: row?.updated_at ?? null,
    },
  });
});

router.get('/collections', requireAuth, validateRequest(), async (req, res, next) => {
  try {
    return res.json({ data: await manage('listCollectionMetadata', actorId(req)) });
  } catch (error) {
    return handleStoreError(res, next, error);
  }
});

router.get('/audit', requireAuth, requireAdmin, validateRequest(), async (req, res, next) => {
  try {
    return res.json({
      data: await manage('listCollectionAudit', actorId(req), {
        limit: req.query.limit,
        beforeId: req.query.before_id,
      }),
    });
  } catch (error) {
    return handleStoreError(res, next, error);
  }
});

router.get('/collections/:href/access', requireAuth, validateRequest(), async (req, res, next) => {
  try {
    return res.json({
      data: await manage('getCollectionAccessByHref',
        actorId(req),
        req.params.href,
        req.query.component,
      ),
    });
  } catch (error) {
    return handleStoreError(res, next, error);
  }
});

router.put('/collections/:href/access', requireAuth, csrfMiddleware, validateRequest(), async (req, res, next) => {
  try {
    return res.json({
      data: await manage('replaceCollectionAccessByHref',
        actorId(req),
        req.params.href,
        req.body?.grants,
        req.body?.component,
      ),
    });
  } catch (error) {
    return handleStoreError(res, next, error);
  }
});

router.patch('/collections/:href', requireAuth, csrfMiddleware, validateRequest(), async (req, res, next) => {
  try {
    const body = req.body || {};
    const props = { component: body.component };
    if (Object.hasOwn(body, 'display_name')) {
      if (typeof body.display_name !== 'string') {
        return res.status(400).json({ error: 'display_name must be a string.', code: 400, reason: 'caldav_display_name_invalid' });
      }
      props['D:displayname'] = body.display_name;
    }
    if (Object.hasOwn(body, 'color')) {
      if (typeof body.color !== 'string') {
        return res.status(400).json({ error: 'color must be a string.', code: 400, reason: 'caldav_calendar_color_invalid' });
      }
      props['ICAL:calendar-color'] = body.color;
    }
    if (!Object.hasOwn(props, 'D:displayname') && !Object.hasOwn(props, 'ICAL:calendar-color')) {
      return res.status(400).json({
        error: 'At least one collection metadata field is required.',
        code: 400,
        reason: 'caldav_collection_meta_empty',
      });
    }
    const row = await manage('updateCollectionMetadata', actorId(req), req.params.href, props);
    return res.json({ data: row });
  } catch (error) {
    return handleStoreError(res, next, error);
  }
});

router.delete('/collections/:href', requireAuth, csrfMiddleware, validateRequest(), async (req, res, next) => {
  try {
    const result = await manage('deleteCollectionByHref', actorId(req), req.params.href, req.body?.component);
    return res.json({ data: result });
  } catch (error) {
    return handleStoreError(res, next, error);
  }
});

router.patch('/settings', requireAuth, requireAdmin, csrfMiddleware, validateRequest(), async (req, res, next) => {
  if (typeof req.body?.enabled !== 'boolean') {
    return res.status(400).json({ error: 'enabled must be a boolean.', code: 400, reason: 'caldav_enabled_invalid' });
  }
  const enabled = req.body.enabled;
  const update = settingsUpdate.then(async () => {
    const database = db.get();
    const previous = database.prepare('SELECT enabled FROM caldav_server_settings WHERE id = 1').get();
    const save = database.prepare(`
      UPDATE caldav_server_settings
         SET enabled = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now')
       WHERE id = 1
    `);
    save.run(enabled ? 1 : 0);
    try {
      if (enabled) {
        await startRadicale();
        if (!isRadicaleReady()) throw new Error('CalDAV server could not be started.');
      } else {
        await stopRadicale();
      }
    } catch (error) {
      save.run(previous?.enabled ? 1 : 0);
      throw error;
    }
    return { enabled, ready: isRadicaleReady(), restart_required: false };
  });
  settingsUpdate = update.catch(() => {});
  try {
    return res.json({ data: await update });
  } catch (error) {
    return next(error);
  }
});

router.get('/credentials', requireAuth, validateRequest(), (req, res) => {
  const userId = actorId(req);
  const isAdmin = isAdminRequest(req);
  const rows = db.get().prepare(`
    SELECT id, user_id, username, name, expires_at, revoked_at, last_used_at, created_at
      FROM caldav_server_credentials
     WHERE ${isAdmin ? '1 = 1' : 'user_id = ?'}
     ORDER BY created_at DESC, id DESC
  `).all(...(isAdmin ? [] : [userId]));
  res.json({ data: rows.map(serializeCredential) });
});

router.post('/credentials', requireAuth, csrfMiddleware, validateRequest(), async (req, res, next) => {
  try {
    const name = typeof req.body?.name === 'string' && req.body.name.trim()
      ? req.body.name.trim().slice(0, CREDENTIAL_NAME_MAX)
      : 'CalDAV client';
    const username = `cdav-${actorId(req)}-${randomBytes(8).toString('hex')}`;
    const password = `yuvomi-${randomBytes(30).toString('base64url')}`;
    const passwordHash = await hashPassword(password);
    const result = db.get().prepare(`
      INSERT INTO caldav_server_credentials (user_id, username, name, password_hash)
      VALUES (?, ?, ?, ?)
    `).run(actorId(req), username, name, passwordHash);
    const row = db.get().prepare(
      'SELECT id, user_id, username, name, expires_at, revoked_at, last_used_at, created_at FROM caldav_server_credentials WHERE id = ?'
    ).get(result.lastInsertRowid);
    // The secret is intentionally returned once and never appears in a later
    // list response or log line.
    return res.status(201).json({ data: { ...serializeCredential(row), password } });
  } catch (error) {
    return next(error);
  }
});

router.delete('/credentials/:id', requireAuth, csrfMiddleware, validateRequest(), (req, res) => {
  const id = Number(req.params.id);
  const userId = actorId(req);
  const row = db.get().prepare('SELECT id, user_id FROM caldav_server_credentials WHERE id = ?').get(id);
  if (!row || (Number(row.user_id) !== userId && !isAdminRequest(req))) {
    return res.status(404).json({ error: 'CalDAV credential not found.', code: 404, reason: 'caldav_credential_not_found' });
  }
  db.get().prepare(`
    UPDATE caldav_server_credentials
       SET revoked_at = COALESCE(revoked_at, strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
     WHERE id = ?
  `).run(id);
  return res.status(204).end();
});

export default router;
