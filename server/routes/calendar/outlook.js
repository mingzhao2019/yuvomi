/**
 * Modul: Kalender (Calendar) - Outlook-Sync (Microsoft Graph, bidirektional)
 * OAuth-Connect, Konten, Kalenderauswahl, manueller Sync, Status.
 *
 * Konten entstehen ausschließlich über den OAuth-Callback (kein POST /accounts).
 * Alle Verwaltungsrouten sind admin-only (Parität caldav_accounts); Familien-
 * mitglieder erhalten die wählbaren Ziele über die gemeinsame Lese-Route
 * GET /calendar/sync-targets (#618).
 */

import { refuseWhileRestoring } from '../../middleware/restore-gate.js';
import { createLogger } from '../../logger.js';
import { integrationDetailsVisible } from '../../scopes.js';
import express from 'express';
import { validateRequest } from '../../api/validate-request.ts';
import * as outlookCalendar from '../../services/outlook-calendar.js';
import * as microsoftTodo from '../../services/microsoft-todo.js';
import { requireAdmin } from '../../auth.js';
import * as db from '../../db.js';
import { withTx } from '../../db/tx.ts';
import { remoteFailure } from '../../utils/http.js';

const log = createLogger('Calendar');
const router = express.Router();

/**
 * An account in the path that does not exist (#2810, group 10b, decision 11):
 * asked before the service, whose plain Error for it answered 500.
 * @param {ReturnType<typeof db.get>} conn
 * @param {{ status: (code: number) => { json: (body: unknown) => unknown } }} res
 * @param {number} accountId
 * @returns {boolean} true when the answer is sent
 */
function refuseUnknownAccount(conn, res, accountId) {
  if (outlookCalendar.accountExists(conn, accountId)) return false;
  res.status(404).json({ error: 'Outlook account not found.', code: 404, reason: 'outlook_account_not_found' });
  return true;
}

/**
 * The answer of a route that may ask Microsoft Graph, once its own named cases
 * are handled (Phase 0 section H): missing configuration and an expired sign-in
 * as own cases, a refusal of Graph as its class (502, `reason` + `detail`).
 * Never the text of Graph or of the token endpoint - it names request paths and
 * account details. Anything local (a database error, which remoteFailure()
 * does not take for a refusal) goes on to the central error handler (#2810,
 * group 10b).
 */
function sendOutlookFailure(res, err) {
  if (err?.code === 'outlook_not_configured') {
    log.error('', err);
    return res.status(503).json({ error: 'Outlook is not configured on this server.', code: 503, reason: 'outlook_not_configured' });
  }
  if (err instanceof outlookCalendar.ReauthRequiredError) {
    log.error('', err);
    return res.status(409).json({ error: 'Outlook sign-in expired - reconnect required.', code: 409, reason: 'outlook_reauth_required' });
  }
  const failure = remoteFailure(err);
  if (!failure) throw err;
  log.error('', err);
  return res.status(502).json({ error: 'Microsoft refused the request or could not be reached.', code: 502, ...failure });
}

/**
 * The account id in the path: the schema lets plain decimal digits through only
 * (`idParam()`, #2810).
 * @param {any} req
 * @param {string} [name]
 */
function pathId(req, name = 'id') {
  return Number(req.params[name]);
}

function sendOutlookConflictFailure(res, err) {
  if (err?.message === 'Pending Outlook conflict not found.') {
    return res.status(404).json({ error: 'Pending Outlook conflict not found.', code: 404 });
  }
  if (err?.message === 'Outlook conflict link not found.') {
    return res.status(404).json({ error: 'Outlook conflict link not found.', code: 404 });
  }
  if (err?.message === 'resolution must be local or remote.') {
    return res.status(400).json({ error: 'resolution must be local or remote.', code: 400 });
  }
  return sendOutlookFailure(res, err, 'Failed to resolve Outlook conflict.');
}

/**
 * GET /api/v1/calendar/outlook/auth
 * Admin only. Leitet zum Microsoft-Consent-Screen weiter (persönliche Konten).
 */
router.get('/outlook/auth', requireAdmin, refuseWhileRestoring, validateRequest(), (req, res) => {
  try {
    const url = outlookCalendar.getAuthUrl(req.session);
    res.redirect(url);
  } catch (err) {
    log.error('', err);
    if (err?.code === 'outlook_not_configured') {
      return res.status(503).json({ error: 'Outlook is not configured on this server.', code: 503, reason: 'outlook_not_configured' });
    }
    res.status(503).json({ error: 'Outlook sign-in could not be started.', code: 503 });
  }
});

/**
 * GET /api/v1/calendar/outlook/callback
 * OAuth-Callback von Microsoft. Tauscht Code gegen Tokens und lädt nur die
 * Auswahl-Metadaten. Ein Daten-Sync beginnt erst nach der Benutzer-Auswahl.
 * Query: ?code=...&state=...
 */
router.get('/outlook/callback', refuseWhileRestoring, validateRequest(), async (req, res) => {
  try {
    const { code, error, state } = req.query;
    if (error) return res.redirect('/settings?sync_error=outlook');
    if (!code)  return res.status(400).json({ error: 'No authorization code received.', code: 400 });

    // OAuth CSRF-Schutz: state-Parameter validieren
    if (!state || !req.session.outlookOAuthState || state !== req.session.outlookOAuthState) {
      log.error('Outlook OAuth state mismatch');
      return res.redirect('/settings?sync_error=outlook');
    }
    delete req.session.outlookOAuthState;

    await outlookCalendar.handleCallback(db.get(), code);

    res.redirect('/settings?sync_ok=outlook');
  } catch (err) {
    log.error('', err);
    res.redirect('/settings?sync_error=outlook');
  }
});

/**
 * GET /api/v1/calendar/outlook/accounts
 * Admin only (Kontoverwaltung in den Einstellungen; der Termin-Dialog liest
 * über /calendar/sync-targets).
 * Response: { data: [{ id, name, email, needsReauth, lastSync, lastError,
 *                      autoSyncCalendarId, ownerUserId }] }
 */
router.get('/outlook/accounts', requireAdmin, validateRequest(), (req, res) => {
  try {
    // Laut wie Google (/google/calendars): fehlende Konfiguration wirft und
    // landet als Error im Log, statt still eine leere Liste zu liefern.
    outlookCalendar.assertConfigured();
    res.json({ data: outlookCalendar.listAccounts(db.get()) });
  } catch (err) {
    if (err?.code === 'outlook_not_configured') {
      log.error('', err);
      return res.status(503).json({ error: 'Outlook is not configured on this server.', code: 503, reason: 'outlook_not_configured' });
    }
    throw err;
  }
});

/**
 * PUT /api/v1/calendar/outlook/accounts/:id
 * Admin only. Partial-Update: Name, Auto-Sync-Zielkalender, Konto-Owner.
 * Body: { name?, autoSyncCalendarId?: string|null, ownerUserId?: number|null }
 * Auto-Sync ist aktiv, sobald Zielkalender UND Owner gesetzt sind; null
 * deaktiviert das jeweilige Feld.
 */
router.put('/outlook/accounts/:id', requireAdmin, validateRequest(), (req, res) => {
  try {
    const accountId = pathId(req);
    const { name, autoSyncCalendarId, ownerUserId } = req.body;
    const conn = db.get();
    if (refuseUnknownAccount(conn, res, accountId)) return;
    const result = outlookCalendar.updateAccount(conn, accountId, { name, autoSyncCalendarId, ownerUserId });
    res.json({ data: result });
  } catch (err) {
    if (err.code === 'not_household_member') {
      return res.status(400).json({ error: err.message, code: 400, reason: 'calendar_assignee_not_member' });
    }
    if (err.code === 'outlook_auto_sync_overrides') {
      log.error('Outlook account update failed:', err);
      return res.status(409).json({
        error: err.message,
        code: 409,
        conflict: err.code,
        reason: 'outlook_auto_sync_overrides',
        linked_override_count: err.linkedOverrideCount,
      });
    }
    throw err;
  }
});

/**
 * DELETE /api/v1/calendar/outlook/accounts/:id
 * Admin only. Konto trennen und löschen. Bereits gepushte Events bleiben
 * in Outlook stehen; lokale Events verlieren ihr Outlook-Ziel.
 */
router.delete('/outlook/accounts/:id', requireAdmin, validateRequest(), (req, res) => {
  const accountId = pathId(req);
  const conn = db.get();
  if (refuseUnknownAccount(conn, res, accountId)) return;
  const result = outlookCalendar.deleteAccount(conn, accountId);
  res.json({ data: result });
});

/**
 * GET /api/v1/calendar/outlook/accounts/:id/calendars
 * Admin only. Kalenderliste eines Kontos (aus der DB; ?refresh=true lädt neu
 * von Graph). Mit `?refresh=true` schreibt sie Token und Auswahl nach dem Warten
 * auf Microsoft - deshalb `refuseWhileRestoring` (#1551).
 */
router.get('/outlook/accounts/:id/calendars', requireAdmin, refuseWhileRestoring, validateRequest(), async (req, res) => {
  try {
    outlookCalendar.assertConfigured();
    const accountId = pathId(req);
    const refresh = req.query.refresh === 'true';
    const conn = db.get();
    if (refuseUnknownAccount(conn, res, accountId)) return;
    const calendars = await outlookCalendar.listCalendars(conn, accountId, { refresh });
    res.json({ data: calendars });
  } catch (err) {
    sendOutlookFailure(res, err);
  }
});

/**
 * PATCH /api/v1/calendar/outlook/accounts/:id/calendars
 * Admin only. Kalender für den bidirektionalen Sync aktivieren/deaktivieren
 * und den absoluten Beginn des Importfensters setzen.
 * Body: { calendarId: string, enabled?: boolean, syncStartDate?: string|null }
 */
router.patch('/outlook/accounts/:id/calendars', requireAdmin, validateRequest(), (req, res) => {
  try {
    const accountId = pathId(req);
    const { calendarId, enabled, syncStartDate } = req.body;
    // The schema validates the required string and optional boolean/date fields.
    if (!calendarId) {
      return res.status(400).json({ error: 'calendarId is missing or invalid.', code: 400 });
    }
    const conn = db.get();
    if (refuseUnknownAccount(conn, res, accountId)) return;
    if (syncStartDate !== undefined
        && syncStartDate !== null
        && typeof syncStartDate !== 'string') {
      return res.status(400).json({ error: 'syncStartDate must be a date or null.', code: 400 });
    }
    if (enabled === undefined && syncStartDate === undefined) {
      return res.status(400).json({ error: 'No calendar setting was provided.', code: 400 });
    }
    const result = syncStartDate !== undefined
      ? outlookCalendar.setCalendarSyncStartDate(conn, accountId, calendarId, syncStartDate)
      : enabled !== undefined
        ? outlookCalendar.setCalendarEnabled(conn, accountId, calendarId, enabled)
        : { success: true };
    if (enabled !== undefined && syncStartDate !== undefined) {
      outlookCalendar.setCalendarEnabled(conn, accountId, calendarId, enabled);
    }
    res.json({ data: result });
  } catch (err) {
    if (err.code === 'outlook_auto_sync_overrides') {
      log.error('Outlook calendar selection update failed:', err);
      return res.status(409).json({
        error: err.message,
        code: 409,
        conflict: err.code,
        reason: 'outlook_auto_sync_overrides',
        linked_override_count: err.linkedOverrideCount,
      });
    }
    throw err;
  }
});

/**
 * GET /api/v1/calendar/outlook/conflicts
 * Admin only. Liefert ungeklärte Zwei-Wege-Konflikte inklusive lokaler und
 * Outlook-Version, damit die Settings-Seite eine Auswahl anbieten kann.
 */
router.get('/outlook/conflicts', requireAdmin, validateRequest(), (req, res) => {
  try {
    const status = req.query.status || 'pending';
    if (!['pending', 'resolved'].includes(status)) {
      return res.status(400).json({ error: 'status must be pending or resolved.', code: 400 });
    }
    res.json({ data: outlookCalendar.listConflicts(db.get(), { status }) });
  } catch (err) {
    log.error('Outlook conflict list failed:', err);
    res.status(500).json({ error: 'Failed to list Outlook conflicts.', code: 500 });
  }
});

/**
 * POST /api/v1/calendar/outlook/conflicts/:id/resolve
 * Admin only. Resolution is deliberately explicit: local or remote wins.
 */
router.post('/outlook/conflicts/:id/resolve', requireAdmin, validateRequest(), async (req, res) => {
  try {
    const conflictId = parseInt(req.params.id, 10);
    if (!Number.isInteger(conflictId) || conflictId < 1) {
      return res.status(400).json({ error: 'Invalid conflict ID.', code: 400 });
    }
    const result = outlookCalendar.resolveConflict(db.get(), conflictId, req.body?.resolution);
    // A resolution is an explicit user decision. Push it immediately so the
    // chosen version does not wait for the next scheduled synchronization.
    const sync = await outlookCalendar.flushOutbound();
    res.json({ data: { ...result, sync } });
  } catch (err) {
    log.error('Outlook conflict resolution failed:', err);
    sendOutlookConflictFailure(res, err);
  }
});

/**
 * GET /api/v1/calendar/outlook/accounts/:id/todo-lists
 * Admin only. Lists are materialized as Yuvomi Task Lists; refresh=true
 * discovers new Microsoft To Do lists while retaining enabled state.
 */
router.get('/outlook/accounts/:id/todo-lists', requireAdmin, refuseWhileRestoring, validateRequest(), async (req, res) => {
  try {
    outlookCalendar.assertConfigured();
    const accountId = parseInt(req.params.id, 10);
    const conn = db.get();
    if (refuseUnknownAccount(conn, res, accountId)) return;
    const lists = await microsoftTodo.listTaskLists(accountId, {
      refresh: req.query.refresh === 'true',
    });
    res.json({ data: lists });
  } catch (err) {
    log.error('', err);
    sendOutlookFailure(res, err, 'Failed to fetch Microsoft To Do lists.');
  }
});

/**
 * PATCH /api/v1/calendar/outlook/accounts/:id/todo-lists
 * Admin only. Enable or disable one discovered remote list.
 * Body: { listId: string, enabled: boolean }
 */
router.patch('/outlook/accounts/:id/todo-lists', requireAdmin, validateRequest(), (req, res) => {
  try {
    const accountId = parseInt(req.params.id, 10);
    const { listId, enabled } = req.body;
    if (!listId || typeof listId !== 'string') {
      return res.status(400).json({ error: 'listId is missing or invalid.', code: 400 });
    }
    if (typeof enabled !== 'boolean') {
      return res.status(400).json({ error: 'enabled must be a boolean.', code: 400 });
    }
    const conn = db.get();
    if (refuseUnknownAccount(conn, res, accountId)) return;
    const result = microsoftTodo.setTaskListEnabled(accountId, listId, enabled);
    res.json({ data: result });
  } catch (err) {
    log.error('Microsoft To Do list selection update failed:', err);
    res.status(500).json({ error: 'Failed to update Microsoft To Do list.', code: 500 });
  }
});

/**
 * PUT /api/v1/calendar/outlook/accounts/:id/selections
 * Admin only. Replace the complete calendar and To Do selection atomically.
 * Body: { calendarIds: string[], todoListIds: string[] }
 */
router.put('/outlook/accounts/:id/selections', requireAdmin, validateRequest(), (req, res) => {
  try {
    const accountId = parseInt(req.params.id, 10);
    const { calendarIds, todoListIds } = req.body || {};
    const validIds = (value) => Array.isArray(value)
      && value.every((id) => typeof id === 'string' && id.length > 0);
    if (!validIds(calendarIds) || !validIds(todoListIds)) {
      return res.status(400).json({
        error: 'calendarIds and todoListIds must be arrays of non-empty strings.',
        code: 400,
      });
    }
    const connection = db.get();
    if (refuseUnknownAccount(connection, res, accountId)) return;

    // Both services use the same SQLite connection. Validate all identifiers
    // before changing either table, then commit both selections together.
    withTx(connection, () => {
      outlookCalendar.setCalendarSelection(accountId, calendarIds, connection, { transactional: false });
      microsoftTodo.setTaskListSelection(accountId, todoListIds, {
        database: connection,
        transactional: false,
      });
    });
    res.json({ data: { success: true } });
  } catch (err) {
    log.error('Outlook selection update failed:', err);
    res.status(400).json({ error: 'Failed to save Outlook selections.', code: 400 });
  }
});

/** POST /api/v1/calendar/outlook/todo/sync - manual Microsoft To Do sync. */
router.post('/outlook/todo/sync', requireAdmin, validateRequest(), async (req, res) => {
  try {
    outlookCalendar.assertConfigured();
    // A user-triggered check must repair missing remote deletions immediately;
    // scheduled runs use the cheaper delta path and periodically force a full
    // reconciliation themselves.
    const result = await microsoftTodo.sync({ forceFull: true });
    res.json({ data: result });
  } catch (err) {
    log.error('', err);
    sendOutlookFailure(res, err, 'Microsoft To Do sync failed.');
  }
});

/** GET /api/v1/calendar/outlook/todo/status - non-secret To Do status. */
router.get('/outlook/todo/status', validateRequest(), (req, res) => {
  try {
    res.json({ data: microsoftTodo.getStatus() });
  } catch (err) {
    log.error('Microsoft To Do status failed:', err);
    res.status(500).json({ error: 'Failed to get Microsoft To Do status.', code: 500 });
  }
});

/**
 * POST /api/v1/calendar/outlook/sync
 * Admin only. Manueller bidirektionaler Sync-Trigger.
 * Response: { data: { success, syncedAccounts, imported, pushed, updated, deleted, conflicts } }
 */
router.post('/outlook/sync', requireAdmin, validateRequest(), async (req, res) => {
  try {
    outlookCalendar.assertConfigured();
    const result = await outlookCalendar.sync();
    res.json({ data: result });
  } catch (err) {
    sendOutlookFailure(res, err);
  }
});

/**
 * GET /api/v1/calendar/outlook/status
 * Response: { data: { configured, accounts, totalAccounts } }
 */
router.get('/outlook/status', validateRequest(), (req, res) => {
  const status = outlookCalendar.getStatus(db.get());
  // Kontomailadresse und letzter Fehlertext sind Verwaltungsdaten - dieselbe
  // Erwaegung wie bei /caldav/status daneben, dieselbe Regel aus scopes.js.
  const data = integrationDetailsVisible(req)
    ? status
    : {
      ...status,
      accounts: (status.accounts || []).map(({ email, lastError, ...rest }) => rest),
    };
  res.json({ data });
});

export default router;
