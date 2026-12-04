/**
 * Module: Calendar - event CRUD (series)
 * Purpose: POST /:id/reset, POST /:id/exceptions and DELETE /:id.
 *          registerSeriesRoutes is called by index.ts on the one router.
 */

import { validateRequest } from '../../../api/validate-request.ts';
import { sqlInList } from '../../../utils/sql-in-list.ts';
import * as db from '../../../db.js';
import { withTx } from '../../../db/tx.ts';
import { DATE_RE } from '../../../api/formats.ts';
import { householdTimeZone } from '../../../utils/timezone.js';
import * as outlookCalendar from '../../../services/outlook-calendar.js';
import { runExternalJob } from '../../../utils/restore-state.js';
import { clearReminderSuppression } from '../../../services/calendar-event-reminders.js';
import { queueEventDeletion, flushOutbound } from '../../../services/calendar-outbound.js';
import { isOccurrenceKey, occurrenceSlotOf } from '../../../services/calendar-events.js';
import {
  baseOccurrenceFor,
  CalendarOccurrenceError,
  isEligibleLocalSeries,
  isLocallyOwnedSeries,
  followInboundStartChange,
} from '../../../services/calendar-occurrence-overrides.js';
import { isAdminRequest } from '../../../middleware/require-admin.js';
import { getUserId } from '../helpers.js';
import {
  log,
  pathId,
  sendEventGone,
  loadVisibleEvent,
  refuseForeignEvent,
  sendCalendarOccurrenceError,
  linkedOccurrenceRefusal,
} from './core.ts';

function rejectLinkedOccurrenceResource(res: any, event: any, req: any) {
  if (event.recurrence_parent_id == null) return false;
  sendCalendarOccurrenceError(res, linkedOccurrenceRefusal(event, req));
  return true;
}

export function registerSeriesRoutes(router: any) {
  // --------------------------------------------------------
  // POST /api/v1/calendar/:id/reset
  // ICS-Event auf Original zurücksetzen (user_modified = 0).
  // Nur Event-Creator, Subscription-Creator oder Admin.
  // Response: { data: { reset: true } }
  // --------------------------------------------------------
  router.post('/:id/reset', validateRequest(), (req: any, res: any) => {
    const id    = pathId(req);
    const event = db.get().prepare(`
    SELECT e.*, s.created_by AS sub_created_by
    FROM calendar_events e
    LEFT JOIN ics_subscriptions s ON s.id = e.subscription_id
    WHERE e.id = ?
  `).get(id) as any;
    // Unsichtbar heisst auch hier "gibt es nicht" (wie GET/PUT/DELETE /:id):
    // sonst verriete die 400 einen fremden privaten Termin und die 403 einen
    // Termin aus einem fremden ungeteilten Abo, und ein Admin setzte einen
    // Termin zurueck, den er nicht sieht. Die Rechteregel darunter bleibt.
    if (!event || !loadVisibleEvent(id, req)) return sendEventGone(res);
    if (event.external_source !== 'ics')
      return res.status(400).json({ error: 'Only events from an ICS subscription can be reset.', code: 400 });

    const userId  = getUserId(req);
    const isAdmin = isAdminRequest(req);
    if (!isAdmin && event.created_by !== userId && event.sub_created_by !== userId)
      return res.status(403).json({ error: 'Not authorized.', code: 403 });

    // D#2330: der gespeicherte Feed-Stand stellt den Termin sofort her, ohne Netz.
    // Fehlt er (Altbestand vor lokaler Migration 280 / upstream v273 oder unlesbar), wird nur das Flag
    // zurückgenommen und restored=false gemeldet: der nächste Abgleich schreibt
    // den Stand, bis dahin ist der Reset nicht vollständig.
    let feed = null;
    if (event.feed_original) {
      try { feed = JSON.parse(event.feed_original); } catch { feed = null; }
    }

    // `color_modified` geht mit: Zurücksetzen heisst "der Feed führt diesen
    // Termin wieder", und das schliesst seine Farbe ein (#899).
    withTx(db.get(), () => {
      if (feed) {
        // Titel und Start sind NOT NULL: fehlt der Wert im Feed-Stand, bleibt der aktuelle.
        const startDt = feed.start_datetime ?? event.start_datetime;
        db.get().prepare(`
        UPDATE calendar_events
        SET user_modified = 0, color_modified = 0,
            title = ?, description = ?, start_datetime = ?, end_datetime = ?,
            all_day = ?, location = ?, color = ?
        WHERE id = ?
      `).run(
          feed.title ?? event.title, feed.description ?? null, startDt, feed.end_datetime ?? null,
          feed.all_day ? 1 : 0, feed.location ?? null, feed.color ?? null, id,
        );
        // Ein verlegter Start zieht die Erinnerungen mit, wie beim Abgleich (#1377).
        if (startDt !== event.start_datetime)
          followInboundStartChange(db.get(), id, event.start_datetime, startDt);
      } else {
        db.get().prepare('UPDATE calendar_events SET user_modified = 0, color_modified = 0 WHERE id = ?').run(id);
      }
      clearReminderSuppression(db.get(), id);
      // A 304 after reset would otherwise leave the local reminder override in
      // place forever. Drop the validators so the next subscription run reads
      // the source VALARM (or its absence) again.
      if (event.subscription_id) {
        db.get().prepare(`
          UPDATE ics_subscriptions
             SET etag = NULL, last_modified = NULL
           WHERE id = ?
        `).run(event.subscription_id);
      }
    });
    res.json({ data: { reset: true, restored: feed !== null } });
  });

  // --------------------------------------------------------
  // POST /api/v1/calendar/:id/exceptions
  // Nimmt ein einzelnes Vorkommen einer lokalen Serie aus (EXDATE, #489).
  // Body: { recurrence_id } - das Vorkommen, wie GET /calendar es nennt (#2034,
  // Format A: `YYYY-MM-DD`, `YYYY-MM-DDTHH:MM:SSZ` oder `YYYY-MM-DDTHH:MM:SS`).
  // Weiter angenommen: { date: 'YYYY-MM-DD' } in der alten Lesart; trifft sie
  // zwei Vorkommen (Umstellungsnacht), 409 `ambiguous_recurrence_id`.
  // Gespeichert wird immer der exakte Schluessel des getroffenen Vorkommens.
  // Nur lokale (nicht extern synchronisierte) wiederkehrende Termine.
  // Response: 201 { data: { event_id, exception_date } }
  // --------------------------------------------------------
  router.post('/:id/exceptions', validateRequest(), (req: any, res: any) => {
    try {
      const id = pathId(req);

      const requested = req.body?.recurrence_id ?? req.body?.date;
      // Beide Formfehler tragen einen Grund (#1909-Muster): der Browser sagt dazu
      // einen eigenen Satz statt des Servertexts.
      const malformed = req.body?.recurrence_id === undefined
        ? !DATE_RE.test(requested || '')
        : !isOccurrenceKey(requested);
      if (malformed) {
        return sendCalendarOccurrenceError(res, new CalendarOccurrenceError(
          'recurrence_id (or date) is not an occurrence key.',
          { status: 400, code: 'malformed_recurrence_id' },
        ));
      }

      const event = loadVisibleEvent(id, req);
      if (!event) return sendEventGone(res);
      if (refuseForeignEvent(req, res, event)) return;
      if (!event.recurrence_rule)
        return res.status(400).json({ error: 'The event is not a series.', code: 400 });
      const hasOutboundTarget = event.target_google_calendar_id != null
        || event.target_caldav_account_id != null
        || !!event.target_caldav_calendar_url
        || event.target_outlook_account_id != null
        || !!event.target_outlook_calendar_id;
      if (event.external_source !== 'local'
          || event.calendar_ref_id || event.subscription_id || hasOutboundTarget) {
        return res.status(400).json({ error: 'External series cannot exclude individual occurrences.', code: 400 });
      }

      const userId = getUserId(req);
      const isAdmin = isAdminRequest(req);
      if (!isAdmin && Number(event.created_by) !== Number(userId)) {
        return res.status(403).json({ error: 'Not authorized.', code: 403 });
      }
      if (!isLocallyOwnedSeries(db.get(), event)) {
        return res.status(400).json({ error: 'External series cannot exclude individual occurrences.', code: 400 });
      }

      // A legacy EXDATE can coexist with a local outbound target or generated
      // owner, but once linked children exist the old path would create a second
      // representation of the same occurrence. Keep the linked route authoritative
      // in that case instead of silently mixing both models.
      const hasLinkedOverrides = db.get().prepare(
        'SELECT 1 FROM calendar_events WHERE recurrence_parent_id = ? LIMIT 1'
      ).get(id);
      const eligibility = isEligibleLocalSeries(db.get(), event, userId);
      if (!eligibility.eligible && hasLinkedOverrides) {
        return res.status(400).json({
          error: 'This series cannot use single exceptions.',
          code: 400,
          reason: eligibility.reason,
        });
      }

      // Das Vorkommen aufloesen und seinen exakten Schluessel speichern: eine
      // Ausnahme in Format A blendet genau dieses aus, auch in der
      // Umstellungsnacht (#2034). Kein Vorkommen: 400; alte Form mit zwei
      // Treffern: 409.
      const slot = baseOccurrenceFor(event, requested, householdTimeZone(db.get()) as any, { ambiguous: 'reject' });
      const exceptionKey = occurrenceSlotOf(slot)?.key ?? requested;
      db.get().prepare(
        'INSERT OR IGNORE INTO calendar_event_exceptions (event_id, exception_date) VALUES (?, ?)'
      ).run(id, exceptionKey);

      res.status(201).json({ data: { event_id: id, exception_date: exceptionKey, recurrence_id: exceptionKey } });
    } catch (err) {
      if (err instanceof CalendarOccurrenceError) return sendCalendarOccurrenceError(res, err);
      throw err;
    }
  });

  // --------------------------------------------------------
  // DELETE /api/v1/calendar/:id
  // Termin löschen. Ein nach Google gespiegelter Termin wird dort ebenfalls
  // gelöscht (#593) - vorgemerkt vor dem lokalen DELETE (danach ist die Zeile
  // mitsamt der Google-Event-ID weg), ausgeführt asynchron nach der Antwort.
  // Response: 204 No Content
  // --------------------------------------------------------
  router.delete('/:id', validateRequest(), (req: any, res: any) => {
    const id    = pathId(req);
    const event = loadVisibleEvent(id, req);
    if (!event) return sendEventGone(res);
    if (refuseForeignEvent(req, res, event)) return;
    const genericQueued = queueEventDeletion(db.get(), event);
    const outlookQueued = outlookCalendar.queueEventDeletion(event);
    if (rejectLinkedOccurrenceResource(res, event, req)) return;
    const queued = genericQueued || outlookQueued;

    // Die Erinnerungen abzuraeumen ist seit Migration v217 Sache eines
    // AFTER-DELETE-Triggers auf `calendar_events` - dieser Block hier ist
    // seitdem der Guertel zum Hosentraeger und findet im Normalfall nichts
    // mehr. Er bleibt stehen, weil er die Absicht an der Stelle ausspricht, an
    // der sie entsteht; die Regel selbst darf nur nicht in dieser Route WOHNEN
    // (Google-/ICS-/CalDAV-Sync und calendar-prune.js loeschen Termine ohne je
    // hier vorbeizukommen).
    const result = withTx(db.get(), () => {
      const ownedIds = db.get().prepare(`
      SELECT id FROM calendar_events
      WHERE id = ? OR recurrence_parent_id = ?
    `).all(id, id).map((row: any) => Number(row.id));
      if (ownedIds.length) {
        const ownedList = sqlInList(ownedIds);
        db.get().prepare(`
        DELETE FROM reminders
        WHERE entity_type = 'event'
          AND entity_id IN (${ownedList.sql})
      `).run(ownedList.param);
      }
      return db.get().prepare('DELETE FROM calendar_events WHERE id = ?').run(id);
    });
    if (result.changes === 0) return sendEventGone(res);

    res.status(204).end();

    // Bewusst nach der Antwort: der Provider-Aufruf darf das lokale Löschen weder
    // verzögern noch scheitern lassen. Schlägt er fehl, bleibt der Tombstone
    // liegen und der nächste Sync-Lauf holt die Löschung nach.
    if (queued) {
      runExternalJob(() => Promise.all([
        genericQueued ? flushOutbound() : null,
        outlookQueued ? outlookCalendar.flushOutbound() : null,
      ]))
        .catch((err) => log.warn('Löschung vorgemerkt, Sofortversuch fehlgeschlagen:', err.message));
    }
  });
}
