/**
 * Module: Tasks (crud)
 * Purpose: GET /, GET /:id, POST /, PUT /:id and DELETE /:id.
 */

import { normalizeVisibility } from '../../authorize/index.ts';
import * as db from '../../db.js';
import { withTx } from '../../db/tx.ts';
import { documentViewer } from '../../services/document-links.js';
import { syncTaskRewards } from '../../services/rewards.js';
import {
  nextRotationEntry,
  setRotation,
  rotationPoolRows,
  mergeRotationPool,
} from '../../services/task-rotation.js';
import { activeAccountSql } from '../../services/account-state.js';
import { syncTaskCompletion } from '../../services/task-completions.js';
import {
  categoryParam,
  normalizeCategoryFilter,
  taskCategoryWhere,
  taskScopeNeedsToday,
  taskScopeWhere,
} from '../../services/task-scope.js';
import { sqlInList } from '../../utils/sql-in-list.ts';
import { markTodoOutbound, queueTodoDeletion } from '../../services/caldav-todo-outbound.js';
import {
  changesMicrosoftTodoRecurrence,
  markTaskOutbound,
  queueTaskDeletion,
} from '../../services/microsoft-todo.js';
import { ensureCalDavTaskList, taskListsTableExists } from '../../services/task-lists.js';
import {
  listTodoOccurrences,
  updateTodoOccurrence,
  handoffNativeTodoSeries,
} from '../../services/caldav-server-store.js';
import { parseSyncTargetValue } from '../../../public/shared/sync-target.js';
import { rowVisible, taskReader, taskVisibleWhere } from '../../authorize/index.ts';
import { isAdminRequest, refuseAdmin } from '../../middleware/require-admin.js';
import { newNonMembers, nonMemberMessage } from '../../services/household-members.js';
import { loadTags, loadTagsFor, normalizeTags, setTags, tagKey, tagsKey } from '../../utils/task-tags.js';
import * as v from '../../api/formats.ts';
import { validateRequest } from '../../api/validate-request.ts';
import { ARCHIVE_STATUS, MAX_ROTATION_POOL } from '../../services/task-fields.js';
import { personAvatarUrlSql } from '../../services/person-avatar.js';
import { ownReminderIds } from '../../services/reminder-flags.js';
import {
  pushToCalDAV,
  pushToMicrosoftTodo,
  pathId,
  setArchived,
  loadTaskCategories,
  todayInHouseholdZone,
  clampPoints,
  defaultTaskPoints,
  setAssignments,
  syncHousekeepingPaymentStatus,
  reopensSettledVisit,
  mayEditTaskDefinition,
  LOCKED_ERROR,
  FOREIGN_SERIES_ERROR,
  completesForeignSeries,
  DOC_VISIBLE_SQL,
  loadTaskDocuments,
} from './core.ts';
import {
  nextDueDateAfter,
  discardRecurrenceFollowup,
  recurrenceFollowupOf,
  spawnRecurrenceFollowup,
} from './recurrence.ts';

/**
 * Prüft ein gewünschtes Sync-Ziel gegen die tatsächlich freigegebenen Listen (#695).
 *
 * Geprüft wird gegen die Auswahltabelle und nicht nur gegen das Format: sonst
 * ließe sich eine Aufgabe auf eine abgewählte oder gar dem Einkauf zugeordnete
 * Liste richten, und sie bliebe für immer im Wartezustand, ohne dass irgendwo
 * stünde warum.
 *
 * @returns {{ok: true, target: object|null}
 *          |{ok: false, error: string}} target === null heißt "nur lokal".
 */
function resolveTaskSyncTarget(value: any, current: any = null) {
  const parsed = parseSyncTargetValue(value);
  if (parsed === null) {
    return { ok: false, error: 'sync_target must be a valid CalDAV or Microsoft To Do target, or empty.' };
  }
  if (parsed.kind === 'local') return { ok: true, target: null };
  if (parsed.kind === 'microsoft_todo') {
    const allowed = db.get().prepare(`
      SELECT id, name FROM task_lists
       WHERE provider = 'microsoft_todo'
         AND external_account_id = ? AND external_list_id = ? AND enabled = 1
    `).get(parsed.accountId, parsed.listId);
    if (!allowed) {
      return { ok: false, error: 'sync_target: This Microsoft To Do list is not enabled or does not exist.' };
    }
    return {
      ok: true,
      target: {
        provider: 'microsoft_todo',
        accountId: parsed.accountId,
        listId: parsed.listId,
        listName: allowed.name,
        taskListId: allowed.id,
      },
    };
  }
  if (parsed.kind !== 'caldav') {
    // Aufgaben kennen neben CalDAV jetzt Microsoft To Do. Andere Kalenderziele
    // bleiben unzulässig: ein "google:"-Wert wäre eine stille Nullaktion.
    return { ok: false, error: 'sync_target: tasks sync only with an enabled task list.' };
  }

  const allowed = db.get().prepare(`
    SELECT list_name, writable FROM caldav_reminder_selection
     WHERE account_id = ? AND list_url = ? AND enabled = 1 AND target_module = 'tasks'
  `).get(parsed.accountId, parsed.calendarUrl);
  if (!allowed) {
    return { ok: false, error: 'sync_target: this reminder list is not enabled for tasks.' };
  }
  // Preserve existing targets that became read-only, but refuse new uploads.
  const unchanged = current
    && current.target_caldav_account_id === parsed.accountId
    && current.target_caldav_list_url === parsed.calendarUrl;
  if (allowed.writable === 0 && !unchanged) {
    return { ok: false, error: 'sync_target: this list does not accept new entries.' };
  }
  return {
    ok: true,
    target: {
      provider: 'caldav',
      accountId: parsed.accountId,
      listUrl: parsed.calendarUrl,
      listName: allowed.list_name,
    },
  };
}

// --------------------------------------------------------
// Konstanten
// --------------------------------------------------------

// Prioritaeten, Status (die drei echten Zustaende plus `archived`, seit #688
// eine eigene Achse, als Eingabe weiter "ablegen" bzw. "das Archiv zeigen"),
// die Punktgrenze und die Obergrenzen der Sammelaktionen stehen in
// server/services/task-fields.js: dieselben Listen liest das OpenAPI-Dokument,
// gegen das validateRequest() jede Anfrage vor dem Handler prueft (#2810).
const FALLBACK_CATEGORY = 'misc';

/** Nur die Keys — für die dynamische category-Validierung. */
function validTaskCategoryKeys() {
  return loadTaskCategories().map((c: any) => c.key);
}

// --------------------------------------------------------
// Hilfsfunktionen
// --------------------------------------------------------

// Primaerperson (`assigned_to`) zuerst, dann in Eintragungsreihenfolge: so
// sagt es der API-Vertrag (#2569). Dieselbe Form steht in dashboard.js.
const ASSIGNED_USERS_SQL = `(
  SELECT json_group_array(json_object(
    'id', u.id, 'display_name', u.display_name, 'color', u.avatar_color,
    'avatar_data', ${personAvatarUrlSql('u')}
  ) ORDER BY ta.user_id IS NOT t.assigned_to, ta.rowid)
  FROM task_assignments ta JOIN users u ON u.id = ta.user_id
  WHERE ta.task_id = t.id
) AS assigned_users_json`;

function addAssignedUsers(task: any) {
  task.assigned_users = task.assigned_users_json ? JSON.parse(task.assigned_users_json) : [];
  delete task.assigned_users_json;
  return task;
}

// The raw task row keeps task_list_id for filtering and integrations. The
// joined fields are collapsed into one safe, provider-independent object so the
// frontend does not need to know the CalDAV storage shape.
const TASK_LIST_SQL = `
  tl.name AS task_list_name,
  tl.provider AS task_list_provider,
  tl.external_account_id AS task_list_external_account_id,
  tl.external_list_id AS task_list_external_list_id,
  tl.external_list_url AS task_list_external_list_url,
  COALESCE(tla.name, tlo.name) AS task_list_account_name
`;

function attachTaskList(task: any) {
  if (!task) return task;
  const id = task.task_list_id;
  const name = task.task_list_name;
  const list = id != null && name != null
    ? {
      id,
      name,
      provider: task.task_list_provider,
      external_account_id: task.task_list_external_account_id,
      external_list_id: task.task_list_external_list_id,
      external_list_url: task.task_list_external_list_url,
      account_name: task.task_list_account_name,
    }
    : null;
  delete task.task_list_name;
  delete task.task_list_provider;
  delete task.task_list_external_account_id;
  delete task.task_list_external_list_id;
  delete task.task_list_external_list_url;
  delete task.task_list_account_name;
  task.task_list = list;
  return task;
}

/**
 * Hängt jedem Task die Anzahl der für die Person sichtbaren, verknüpften
 * Dokumente an (document_count, #503). Eine einzige gruppierte Abfrage statt
 * pro-Task, damit die Listen-Route günstig bleibt.
 *
 * Auch die ZAHL gehoert dem Dokumente-Modul (#1358): ohne dessen Leserecht
 * (Mitgliedsrecht UND Token-Scope, `documentViewer(req)`) ist sie `null` -
 * "nicht gesagt", nicht 0 ("keine").
 */
function attachDocumentCounts(tasks: any[], viewer: any) {
  if (!tasks.length) return tasks;
  if (!viewer?.readsDocuments) {
    for (const task of tasks) task.document_count = null;
    return tasks;
  }
  const counts = db.get().prepare(`
    SELECT td.task_id AS id, COUNT(*) AS n
    FROM task_documents td
    JOIN family_documents d ON d.id = td.document_id
    WHERE d.status != 'archived' AND ${DOC_VISIBLE_SQL}
    GROUP BY td.task_id
  `).all({ me: viewer.userId });
  const map = new Map(counts.map((r: any) => [r.id, r.n]));
  for (const task of tasks) task.document_count = map.get(task.id) ?? 0;
  return tasks;
}

/**
 * Die Glocke in der Liste: `has_reminder`, wenn sich an der Aufgabe eine eigene,
 * nicht verworfene Erinnerung des Betrachters meldet (services/reminder-flags.js).
 * Eine Abfrage für die ganze Liste, aus demselben Grund wie attachDocumentCounts.
 *
 * NICHT AN ERLEDIGTEN UND ABGELEGTEN AUFGABEN (#2687): sie sollen nicht mehr
 * erinnern, also verspricht die Liste es auch nicht. Die Zeile bleibt stehen,
 * und Wiederöffnen bringt die Glocke zurück - dieselbe Bedingung wie
 * OPEN_TASK_REMINDER_SQL in routes/reminders.js.
 * @param userId Wer liest (`taskReader(req).userId`); der Wandmodus hat niemanden.
 */
function attachReminderFlags(tasks: any[], userId: unknown) {
  if (!tasks.length) return tasks;
  const viewer = typeof userId === 'number' ? userId : null;
  const ids = ownReminderIds(db.get(), 'task', tasks.map((t: any) => t.id), viewer);
  for (const task of tasks) {
    task.has_reminder = task.status !== 'done' && task.archived_at == null && ids.has(Number(task.id));
  }
  return tasks;
}

/**
 * Hängt jeder Aufgabe ihre Tags an (#586). Eine Abfrage für die ganze Liste,
 * aus demselben Grund wie attachDocumentCounts.
 */
function attachTags(tasks: any[]) {
  if (!tasks.length) return tasks;
  const map = loadTagsFor(db.get(), tasks.map((t: any) => t.id));
  for (const task of tasks) task.tags = map.get(task.id) ?? [];
  return tasks;
}

/**
 * Rotation-Pool anhaengen: Modus und die beiden Zeiger-Felder stehen als
 * Spalten schon an jeder Zeile (t.*), nur der Pool braucht eine Abfrage - eine
 * fuer die ganze Liste, aus demselben Grund wie attachTags. Null, wenn keine
 * Rotation laeuft: "nicht gesagt" statt leerer Liste. `rotation_next_user` ist
 * dieselbe Rechnung wie pickRotationTarget (task-rotation.js) - der Server
 * loest sie auf, damit die Leseansicht den naechsten Kopf nennt, ohne eine
 * zweite Quelle der Wahrheit zu besitzen.
 */
function attachRotation(tasks: any[]) {
  if (!tasks.length) return tasks;
  const idList = sqlInList(tasks.map((t: any) => t.id));
  const rows = db.get().prepare(`
    SELECT p.task_id, p.user_id, p.position, ${activeAccountSql('u')} AS active
    FROM task_rotation_pool p
    JOIN users u ON u.id = p.user_id
    WHERE p.task_id IN (${idList.sql})
    ORDER BY p.task_id, p.position ASC
  `).all(idList.param);
  const byTask = new Map();
  for (const r of rows) {
    if (!byTask.has(r.task_id)) byTask.set(r.task_id, []);
    byTask.get(r.task_id).push(r);
  }
  for (const task of tasks) {
    const pool = byTask.get(task.id) ?? [];
    task.rotation_pool = pool.length ? pool.map((r: any) => r.user_id) : null;
    const entry = task.rotation_mode
      ? nextRotationEntry(pool, {
        pointer: task.rotation_last_position ?? null,
        assignee: task.assigned_to ?? null,
        lastUser: task.rotation_last_user ?? null,
      })
      : null;
    task.rotation_next_user = entry ? entry.user_id : null;
  }
  return tasks;
}

function parseAssignedTo(val: any): number[] {
  if (Array.isArray(val)) return val.map(Number).filter(Boolean);
  if (val !== null && val !== undefined && val !== '') return [Number(val)].filter(Boolean);
  return [];
}

/**
 * Wer neu zugewiesen werden soll, aber keine Person des Haushalts ist: ein
 * Konto, das es gibt und das kein Mitglied ist (newNonMembers), und - seit
 * #2810 - eine id ohne Konto. newNonMembers meldet die bewusst nicht (jede
 * Route hat dafuer ihre eigene Antwort); hier lief sie bis dahin in den
 * Fremdschluessel von `task_assignments` und endete als 500. Jetzt nennt sie
 * dieselbe 400 wie ein Nicht-Mitglied, wie bei den Dokumenten.
 * `stored` sind die schon gespeicherten Zuweisungen.
 */
function assigneeStrangers(database: ReturnType<typeof db.get>, userIds: number[], stored: number[] = []): number[] {
  const exists = database.prepare('SELECT 1 FROM users WHERE id = ?');
  const unknown = userIds.filter((id) => !exists.get(id));
  return [...new Set([...unknown, ...newNonMembers(database, userIds, { stored })])];
}

/**
 * Rotation aus dem Request-Body lesen. Rotation ist an eine Serie gebunden:
 * ohne Regel macht ein Pool keinen Sinn (kein zweites Vorkommen, das verteilt
 * wuerde) - also 400 statt stillschweigendem Verwerfen, damit der Dialog den
 * Fehler zeigen kann.
 *
 * `existingRows` (PUT): die Pool-Zeilen des Bestands. Der Dialog sendet den
 * Pool bei jedem Speichern mit, aber er zeigt nur die aktiven Koepfe - also
 * fuehrt mergeRotationPool Request und Bestand zusammen: die Reihenfolge des
 * Requests ist ausdruecklich gemeint (Hoch/Runter), ein abgewaehlter aktiver
 * Kopf geht raus, ein deaktivierter bleibt an seinem Rang (er ist im Dialog
 * nicht zu sehen, seine Abwahl ist keine Aussage). Ein normaler Save
 * (nur Titel) kommt deshalb unveraendert als Bestand zurueck.
 * `database` ist die Verbindung des Aufrufers.
 * Zurueck: { ok, mode, pool } | { ok: false, error }.
 */
function parseRotationInput(database: ReturnType<typeof db.get>, body: any, { isRecurring, assignedUserIds = [], existingRows = null }: { isRecurring: boolean; assignedUserIds?: number[]; existingRows?: any[] | null }) {
  const modePresent = body.rotation_mode !== undefined;
  const poolPresent = body.rotation_pool !== undefined;
  if (!modePresent && !poolPresent) return { ok: true, mode: undefined, pool: undefined };
  // Modus und Form des Pools (Liste von ids >= 1, hoechstens MAX_ROTATION_POOL)
  // prueft das Schema der Operation vorher (#2810). Die Listenpruefung bleibt:
  // dahinter laufen `.map()` und `new Set()` auf dem Rohwert (Senke, nicht Route).
  const mode = body.rotation_mode ?? null;
  let pool = null;
  if (poolPresent) {
    if (!Array.isArray(body.rotation_pool)) {
      return { ok: false, error: 'rotation_pool must be an array of user ids.' };
    }
    const requested = [...new Set(body.rotation_pool.map(Number))];
    pool = existingRows ? mergeRotationPool(existingRows, requested) : requested;
    if (pool.length > MAX_ROTATION_POOL) return { ok: false, error: `rotation_pool allows at most ${MAX_ROTATION_POOL} members.` };
  }
  // Ein Modus braucht einen Pool mit mindestens zwei Koepfen - sonst waere
  // "Rotation" die alte Zuordnung in anderem Kostuem.
  if (mode !== null) {
    if (!isRecurring) return { ok: false, error: 'rotation_mode requires a recurring task.' };
    if (!pool || pool.length < 2) return { ok: false, error: 'rotation_mode requires a pool of at least 2 members.' };
  }
  // Zuweisen darf der Rotation nur, was auch einer Aufgabe zuweisbar waere
  // (#1207): Haushaltsmitglieder. newNonMembers meldet fehlende Konten bewusst
  // nicht (eigene 404-Wege der Routes) - der Pool hat keinen, also prueft der
  // Bestand hier selbst: sonst landete eine unbekannte id als FK-500.
  if (pool) {
    const exists = database.prepare('SELECT 1 FROM users WHERE id = ?');
    const missing = pool.filter((id) => !exists.get(id));
    if (missing.length) return { ok: false, error: `Unknown user in rotation_pool: ${missing.join(', ')}.` };
    // "Schon gespeichert" ist hier der Pool-Bestand, nicht die Zuweisung: ein
    // Client, der ein GET (rotation_pool inklusive deaktiviertem Mitglied)
    // unveraendert zurueckschickt, darf nicht an der Deaktivierung des
    // Mitglieds scheitern - der Bestand wird behalten, nicht neu gewaehlt.
    const strangers = newNonMembers(database, pool, {
      stored: [...assignedUserIds, ...(existingRows ?? []).map((r) => r.user_id)],
    });
    if (strangers.length) return { ok: false, error: nonMemberMessage(strangers) };
  }
  return { ok: true, mode: modePresent ? mode : undefined, pool: poolPresent ? pool : undefined };
}

/** Wertevergleich fuer den Definitionsabgleich: NULL, '' und 0 bleiben unterscheidbar. */
function sameFieldValue(a: any, b: any) {
  return String(a ?? '') === String(b ?? '');
}

function loadSubtasks(taskId: number, reader: ReturnType<typeof taskReader>) {
  // Eine Unteraufgabe trägt eine eigene Sichtbarkeit (POST nimmt das Feld
  // entgegen). Sie hing hier noch nie an der Regel: unter einer geteilten
  // Elternaufgabe wurde eine private Unteraufgabe samt Titel ausgeliefert.
  // Mit den Tags käme deren Freitext dazu.
  const rows = db.get().prepare(`
    SELECT t.*, u.display_name AS assigned_name, u.avatar_color AS assigned_color,
      ${personAvatarUrlSql('u')} AS assigned_avatar, ${ASSIGNED_USERS_SQL}, ${TASK_LIST_SQL},
      cu.display_name AS created_by_name, cu.avatar_color AS created_by_color,
      ${personAvatarUrlSql('cu')} AS created_by_avatar
    FROM tasks t
    LEFT JOIN users u ON t.assigned_to = u.id
    LEFT JOIN users cu ON t.created_by = cu.id
    LEFT JOIN task_lists tl ON tl.id = t.task_list_id
    LEFT JOIN caldav_accounts tla ON tla.id = tl.external_account_id AND tl.provider = 'caldav'
    LEFT JOIN outlook_accounts tlo ON tlo.id = tl.external_account_id AND tl.provider = 'microsoft_todo'
    WHERE t.parent_task_id = ?
      AND ${taskVisibleWhere(reader, 't')}
    ORDER BY t.created_at ASC
  `).all(taskId, { me: reader.userId }).map(addAssignedUsers).map(attachTaskList);
  // Unteraufgaben sind Aufgaben und können Tags tragen - über den CalDAV-Spiegel
  // bekommen sie welche, ohne dass jemand sie hier vergibt. Ohne das Anhängen
  // wären sie in der Antwort einfach nicht da, und ein PUT auf Basis dieser
  // Zeile schriebe sie still weg.
  return attachRotation(attachTags(rows));
}

/**
 * Leere Strings lesen, bevor validiert und geschrieben wird - die eine Stelle
 * fuer POST und PUT. Die Validatoren lassen '' durch (`v.oneOf` definiert es
 * ausdruecklich als "nicht angegeben"), und danach trug die Zeile den Wert roh.
 *
 * - Tagesfelder: '' heisst "kein Wert" und wird NULL - sonst stand '' in der
 *   Zeile, gegen `format: date` in der Spec und gegen jede Abfrage auf `IS NULL`.
 * - Kategorie und Prioritaet: '' heisst "nicht angegeben", wie bei `v.oneOf`.
 *   Das Feld faellt weg, damit dieselbe Vorgabe greift wie beim Weglassen:
 *   beim Anlegen `misc`/`none`, beim Aktualisieren der Bestand. Vorher trug die
 *   Zeile den Kategorie-Key '' (die Waisen, die Migration v114 geputzt hat),
 *   und '' als Prioritaet lief in den CHECK und kam als 500 zurueck. Die App
 *   schickt '' fuer die Kategorie, wenn ihre Kategorienliste leer geladen ist.
 * - Beschreibung: getrimmt, leer oder nur Leerzeichen wird NULL - wie im
 *   Kalender, der den Wert aus `v.str` schreibt. Vorher stand der rohe Wert in
 *   der Zeile. Beim PUT ist '' damit ein gewolltes Leeren.
 *
 * Nur Strings werden angefasst: eine falsche Form bleibt, wie sie ist, und
 * das Schema der Operation weist sie vorher ab (#2810).
 */
function normalizeBlankTaskFields(body: any) {
  if (!body || typeof body !== 'object') return;
  for (const field of ['start_date', 'due_date', 'due_time']) {
    if (body[field] === '') body[field] = null;
  }
  for (const field of ['category', 'priority']) {
    if (body[field] === '') delete body[field];
  }
  if (typeof body.description === 'string') body.description = body.description.trim() || null;
}

/**
 * Eingabe-Validierung für Task-Felder, soweit das Schema sie nicht schon haelt.
 *
 * Form, Laenge und Wertelisten prueft seit #2810 (Gruppe 11a) das Schema der
 * Operation, bevor der Handler laeuft (`validateRequest()`: TaskCreateInput,
 * TaskUpdateInput) - Typ und Laenge der Beschreibung, Prioritaet, Status, das
 * Uhrzeitmuster, die Form der Punkte und der Tags (normalizeTags liest jede
 * andere Form ohnehin als leere Liste). Hier bleibt, was das Schema nicht auf
 * jeder Eingabe sagt:
 * - der Typ des Titels: dahinter laeuft `title.trim()` auf dem Rohwert (Senke,
 *   nicht Route), und ein Titel, der nach dem Trimmen leer ist;
 * - die Kategorie gegen die Kategorien des Haushalts (eine Tabelle, keine
 *   Liste im Dokument);
 * - die Tagesfelder: `format: date` nimmt auch die Jahre 0000-0099 an, die
 *   `v.date` als Kalendertag abweist (sein UTC-Rundweg liest sie als 19xx);
 * - die Wiederholungsregel (das Schema kennt nur ihre Laenge).
 *
 * `currentRule` ist die gespeicherte Wiederholungsregel beim Aktualisieren. Kommt
 * sie unverändert zurück, entfällt ihre Prüfung: Sie steht bereits so in der
 * Datenbank, und der Validator kennt nur das Vokabular dieser Oberfläche. Eine
 * per CalDAV eingelesene Aufgabe (#617) trägt regelmäßig mehr - Präfix, WKST,
 * BYMONTHDAY - und ohne die Ausnahme scheiterte jede Änderung an einem anderen
 * Feld an einer Regel, die niemand angefasst hat (#756, Kalender-Gegenstück).
 */
function validateTaskInput(body: any, isCreate: boolean = true, currentRule: any = undefined) {
  const ruleUnchanged = !isCreate
    && body.recurrence_rule !== undefined
    && body.recurrence_rule === currentRule;
  // Die Form vor dem Inhalt: Eine Zahl als Titel lief sonst in `.trim()` auf
  // einen 500. Ein mitgeschickter Titel darf auch beim Aktualisieren nicht leer
  // sein; fehlt er, bleibt der alte.
  return v.collectErrors([
    v.textShape(body.title,       'title'),
    v.str(body.title,       'title',       { required: isCreate || typeof body.title === 'string' }),
    v.oneOf(body.category,  validTaskCategoryKeys(), 'category'),
    v.date(body.start_date, 'start_date'),
    v.date(body.due_date,   'due_date'),
    ruleUnchanged ? {} as { error: null } : v.rrule(body.recurrence_rule, 'recurrence_rule'),
  ]);
}

class TaskListDeleteError extends Error {
  statusCode: number;
  reason: string;

  constructor(status: number, message: string, reason: string) {
    super(message);
    this.statusCode = status;
    this.reason = reason;
  }
}

const TASK_LIST_ORDER_KEY = 'task_lists_order';
const TASK_LIST_DEFAULT_SOURCE_ORDER = ['local', 'microsoft_todo', 'caldav'];
const TASK_LIST_PROVIDER_RE = /^[a-z][a-z0-9_-]{0,63}$/;

function taskListOrderKey(userId: any) {
  return `${TASK_LIST_ORDER_KEY}:user:${Number(userId)}`;
}

function loadTaskListOrder(database: ReturnType<typeof db.get>, userId: any) {
  const fallback: any = { sources: [], lists: {}, alphabetical: {} };
  if (!userId) return fallback;
  const row = database.prepare('SELECT value FROM sync_config WHERE key = ?').get(taskListOrderKey(userId));
  if (!row?.value) return fallback;
  try {
    const parsed = JSON.parse(row.value);
    const sources = Array.isArray(parsed?.sources)
      ? parsed.sources.filter((value: any) => typeof value === 'string' && TASK_LIST_PROVIDER_RE.test(value))
      : [];
    const lists: Record<string, number[]> = {};
    if (parsed?.lists && typeof parsed.lists === 'object' && !Array.isArray(parsed.lists)) {
      for (const [provider, ids] of Object.entries(parsed.lists)) {
        if (!TASK_LIST_PROVIDER_RE.test(provider) || !Array.isArray(ids)) continue;
        lists[provider] = [...new Set(ids
          .map(Number)
          .filter((id) => Number.isSafeInteger(id) && id > 0))];
      }
    }
    const alphabetical: Record<string, number[]> = {};
    if (parsed?.alphabetical && typeof parsed.alphabetical === 'object'
        && !Array.isArray(parsed.alphabetical)) {
      for (const [provider, ids] of Object.entries(parsed.alphabetical)) {
        if (!TASK_LIST_PROVIDER_RE.test(provider) || !Array.isArray(ids)) continue;
        alphabetical[provider] = [...new Set(ids
          .map(Number)
          .filter((id) => Number.isSafeInteger(id) && id > 0))];
      }
    }
    return { sources: [...new Set(sources)], lists, alphabetical };
  } catch {
    return fallback;
  }
}

function saveTaskListOrder(database: ReturnType<typeof db.get>, userId: any, order: any) {
  database.prepare(`
    INSERT INTO sync_config (key, value)
    VALUES (?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value,
                                   updated_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now')
  `).run(taskListOrderKey(userId), JSON.stringify(order));
}

function taskListProviderOrder(order: any, providers: string[]) {
  const preferred = [...new Set([
    ...(order.sources ?? []),
    ...TASK_LIST_DEFAULT_SOURCE_ORDER,
  ])];
  const fallback = new Map(preferred.map((provider, index) => [provider, index]));
  return [...providers].sort((a, b) =>
    (fallback.get(a) ?? fallback.size) - (fallback.get(b) ?? fallback.size)
    || a.localeCompare(b));
}

function orderTaskLists(database: ReturnType<typeof db.get>, lists: any[], userId: any) {
  const saved = loadTaskListOrder(database, userId);
  const baseIndexes = new Map(lists.map((list, index) => [String(list.id), index]));
  const providers = [...new Set(lists.map((list) => String(list.provider || 'unknown')))];
  const providerRank = new Map(taskListProviderOrder(saved, providers).map((provider, index) => [provider, index]));
  const listRanks = new Map(
    Object.entries(saved.lists ?? {}).map(([provider, ids]) => [
      provider,
      new Map((ids as number[]).map((id, index) => [String(id), index])),
    ]),
  );

  return lists.slice().sort((a, b) => {
    const providerA = String(a.provider || 'unknown');
    const providerB = String(b.provider || 'unknown');
    const providerDelta = (providerRank.get(providerA) ?? providerRank.size)
      - (providerRank.get(providerB) ?? providerRank.size);
    if (providerDelta) return providerDelta;

    const ranks = listRanks.get(providerA) ?? new Map();
    const rankA = ranks.get(String(a.id));
    const rankB = ranks.get(String(b.id));
    if (rankA != null || rankB != null) {
      return (rankA ?? ranks.size) - (rankB ?? ranks.size);
    }
    return (baseIndexes.get(String(a.id)) ?? 0) - (baseIndexes.get(String(b.id)) ?? 0);
  });
}

function tableExists(database: ReturnType<typeof db.get>, name: string) {
  return !!database.prepare(
    "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?"
  ).get(name);
}

function taskListSyncEnabled(database: ReturnType<typeof db.get>, list: any) {
  if (list.provider === 'microsoft_todo') return Number(list.enabled) === 1;
  if (list.provider !== 'caldav') return false;
  return !!database.prepare(`
    SELECT 1
      FROM caldav_reminder_selection
     WHERE account_id = ?
       AND list_url = ?
       AND enabled = 1
       AND target_module = 'tasks'
  `).get(list.external_account_id, list.external_list_url);
}

function loadTaskListTaskRows(database: ReturnType<typeof db.get>, listId: number) {
  return database.prepare(`
    WITH RECURSIVE task_tree(id) AS (
      SELECT id FROM tasks WHERE task_list_id = ?
      UNION
      SELECT child.id
        FROM tasks child
        JOIN task_tree parent ON parent.id = child.parent_task_id
    )
    SELECT t.*
      FROM tasks t
      JOIN task_tree tree ON tree.id = t.id
     ORDER BY t.id
  `).all(listId);
}

function clearTaskListPendingDeletions(database: ReturnType<typeof db.get>, list: any, tasks: any[]) {
  if (tableExists(database, 'caldav_todo_pending_deletions')) {
    const clearCalDav = database.prepare(`
      DELETE FROM caldav_todo_pending_deletions
       WHERE account_id = ? AND module = 'tasks' AND uid = ?
    `);
    for (const task of tasks) {
      if (task.external_source !== 'caldav'
          || task.external_account_id == null || !task.external_uid) continue;
      clearCalDav.run(task.external_account_id, task.external_uid);
    }
  }

  if (tableExists(database, 'microsoft_todo_pending_deletions')) {
    const clearMicrosoft = database.prepare(`
      DELETE FROM microsoft_todo_pending_deletions
       WHERE account_id = ? AND list_id = ? AND task_uid = ?
    `);
    for (const task of tasks) {
      if (task.external_source !== 'microsoft_todo'
          || task.external_account_id == null || !task.external_uid
          || !list.external_list_id) continue;
      clearMicrosoft.run(task.external_account_id, list.external_list_id, task.external_uid);
    }
  }
}

export function registerTaskReadRoutes(router: any) {
  // --------------------------------------------------------
  // GET /api/v1/tasks/lists
  // First-class Task List identities. A null id is the compatibility bucket for
  // existing local tasks that predate Task Lists.
  // --------------------------------------------------------
  router.get('/lists', validateRequest(), (req: any, res: any) => {
    try {
      if (!taskListsTableExists()) return res.json({ data: [] });

      const reader = taskReader(req);
      const visible = taskVisibleWhere(reader, 't');
      const lists = db.get().prepare(`
        SELECT tl.id,
               tl.name,
               tl.provider,
               tl.external_account_id,
               tl.external_list_id,
               tl.external_list_url,
               tl.enabled,
               tl.created_by,
               tl.created_at,
               tl.updated_at,
               COALESCE(tla.name, tlo.name) AS account_name,
               CASE
                 WHEN tl.provider = 'microsoft_todo' THEN COALESCE(tl.enabled, 0)
                 WHEN tl.provider = 'caldav' THEN EXISTS (
                   SELECT 1
                     FROM caldav_reminder_selection s
                    WHERE s.account_id = tl.external_account_id
                      AND s.list_url = tl.external_list_url
                      AND s.enabled = 1
                      AND s.target_module = 'tasks'
                 )
                 ELSE 0
               END AS sync_enabled,
               COUNT(t.id) AS task_count
          FROM task_lists tl
          LEFT JOIN caldav_accounts tla
            ON tla.id = tl.external_account_id AND tl.provider = 'caldav'
          LEFT JOIN outlook_accounts tlo
            ON tlo.id = tl.external_account_id AND tl.provider = 'microsoft_todo'
         LEFT JOIN tasks t
            ON t.task_list_id = tl.id
           AND t.parent_task_id IS NULL
           AND ${visible}
         GROUP BY tl.id
         ORDER BY CASE WHEN tl.provider = 'local' THEN 0 ELSE 1 END,
                  COALESCE(tla.name, tlo.name, ''), tl.name COLLATE NOCASE, tl.id
      `).all({ me: reader.userId });

      const local = db.get().prepare(`
        SELECT COUNT(*) AS task_count
          FROM tasks t
         WHERE t.task_list_id IS NULL
           AND t.parent_task_id IS NULL
           AND ${visible}
      `).get({ me: reader.userId });

      if (local.task_count > 0) {
        lists.unshift({
          id: null,
          name: null,
          provider: 'local',
          external_account_id: null,
          external_list_id: null,
          external_list_url: null,
          enabled: 1,
          created_by: null,
          created_at: null,
          updated_at: null,
          account_name: null,
          sync_enabled: 0,
          task_count: local.task_count,
        });
      }

      const userId = req.authUserId || req.session?.userId;
      const order = loadTaskListOrder(db.get(), userId);
      res.json({ data: orderTaskLists(db.get(), lists, userId), order });
    } catch (err) {
      console.error('GET /lists error:', err);
      res.status(500).json({ error: 'Failed to list task lists.', code: 500 });
    }
  });

  // --------------------------------------------------------
  // PATCH /api/v1/tasks/lists/reorder
  // Store the user's source order or the list order within one source.
  // --------------------------------------------------------
  router.patch('/lists/reorder', validateRequest(), (req: any, res: any) => {
    const userId = req.authUserId || req.session?.userId;
    if (!userId) return res.status(401).json({ error: 'Authentication required.', code: 401 });

    const { provider, order, alphabetical, manualOrder } = req.body ?? {};
    if (typeof provider !== 'string' || !TASK_LIST_PROVIDER_RE.test(provider)) {
      return res.status(400).json({ error: 'A valid task-list provider is required.', code: 400 });
    }
    if (!Array.isArray(order) || order.length > 500) {
      return res.status(400).json({ error: 'Task-list order must be an array of at most 500 items.', code: 400 });
    }

    try {
      const database = db.get();
      const saved = loadTaskListOrder(database, userId);

      if (provider === 'sources') {
        const sourceOrder = order.map(String);
        if (sourceOrder.some((value: string) => !TASK_LIST_PROVIDER_RE.test(value))) {
          return res.status(400).json({ error: 'Source order contains an invalid provider.', code: 400 });
        }
        if (new Set(sourceOrder).size !== sourceOrder.length) {
          return res.status(400).json({ error: 'Source order cannot contain duplicates.', code: 400 });
        }

        const knownProviders = new Set([
          ...TASK_LIST_DEFAULT_SOURCE_ORDER,
          ...database.prepare('SELECT DISTINCT provider FROM task_lists WHERE provider IS NOT NULL').all()
            .map((row: any) => String(row.provider)),
        ]);
        if (sourceOrder.some((value: string) => !knownProviders.has(value))) {
          return res.status(400).json({ error: 'Source order contains an unknown provider.', code: 400 });
        }
        saved.sources = sourceOrder;
      } else {
        const listIds = order.map(Number);
        if (listIds.some((id: number) => !Number.isSafeInteger(id) || id <= 0)) {
          return res.status(400).json({ error: 'Task-list order contains an invalid id.', code: 400 });
        }
        if (new Set(listIds).size !== listIds.length) {
          return res.status(400).json({ error: 'Task-list order cannot contain duplicates.', code: 400 });
        }
        const validIds = new Set(database.prepare(
          'SELECT id FROM task_lists WHERE provider = ?'
        ).all(provider).map((row: any) => Number(row.id)));
        if (listIds.some((id: number) => !validIds.has(id))) {
          return res.status(400).json({ error: 'Task-list order contains a list from another provider.', code: 400 });
        }
        saved.lists[provider] = listIds;
        if (alphabetical === true) {
          if (!Array.isArray(manualOrder) || manualOrder.length > 500) {
            return res.status(400).json({ error: 'Manual task-list order must be an array of at most 500 items.', code: 400 });
          }
          const manualIds = manualOrder.map(Number);
          if (manualIds.some((id: number) => !Number.isSafeInteger(id) || id <= 0 || !validIds.has(id))
              || new Set(manualIds).size !== manualIds.length) {
            return res.status(400).json({ error: 'Manual task-list order contains an invalid id.', code: 400 });
          }
          saved.alphabetical[provider] = manualIds;
        } else {
          delete saved.alphabetical[provider];
        }
      }

      saveTaskListOrder(database, userId, saved);
      return res.json({ data: saved });
    } catch (err) {
      console.error('PATCH /lists/reorder error:', err);
      return res.status(500).json({ error: 'Failed to save task-list order.', code: 500 });
    }
  });

  // --------------------------------------------------------
  // DELETE /api/v1/tasks/lists/:id
  // Remove one concrete list and all of its local tasks. Provider data stays.
  // --------------------------------------------------------
  router.delete('/lists/:id', validateRequest(), (req: any, res: any) => {
    const listId = Number(req.params.id);
    if (!Number.isInteger(listId) || listId <= 0) {
      return res.status(400).json({ error: 'Task list id must be a positive integer.', code: 400 });
    }

    try {
      if (!taskListsTableExists()) {
        return res.status(404).json({ error: 'Task list not found.', code: 404 });
      }

      const result = withTx(db.get(), () => {
        const database = db.get();
        const list = database.prepare('SELECT * FROM task_lists WHERE id = ?').get(listId);
        if (!list) throw new TaskListDeleteError(404, 'Task list not found.', 'task_list_not_found');

        const me = req.authUserId || req.session.userId;
        const readOnly = list.provider === 'local'
          && list.created_by != null
          && Number(list.created_by) !== Number(me)
          && !isAdminRequest(req);
        if (readOnly) return { readOnly: true };

        if (taskListSyncEnabled(database, list)) {
          throw new TaskListDeleteError(
            409,
            'Disconnect task-list synchronization before deleting it.',
            'task_list_sync_active',
          );
        }

        const tasks = loadTaskListTaskRows(database, listId);
        const hasForbiddenTask = tasks.some((task: any) =>
          !rowVisible(database, 'tasks', task, me) || !mayEditTaskDefinition(task, req));
        if (hasForbiddenTask) {
          throw new TaskListDeleteError(
            403,
            'You cannot delete every task in this list.',
            'task_list_tasks_not_deletable',
          );
        }

        clearTaskListPendingDeletions(database, list, tasks);

        if (tasks.length) {
          const ids = tasks.map((task: any) => task.id);
          const placeholders = ids.map(() => '?').join(', ');
          database.prepare(`
            DELETE FROM reminders
             WHERE entity_type = 'task' AND entity_id IN (${placeholders})
          `).run(...ids);
          database.prepare(`DELETE FROM tasks WHERE id IN (${placeholders})`).run(...ids);
        }

        const deletedList = database.prepare('DELETE FROM task_lists WHERE id = ?').run(listId);
        if (deletedList.changes === 0) {
          throw new TaskListDeleteError(404, 'Task list not found.', 'task_list_not_found');
        }
        return { deletedTasks: tasks.length };
      });

      if (result.readOnly) {
        return res.status(403).json({
          error: 'This task list is read-only for this account.',
          code: 403,
          reason: 'task_list_read_only',
        });
      }
      return res.json({ ok: true, deleted_tasks: result.deletedTasks });
    } catch (err) {
      if (err instanceof TaskListDeleteError) {
        return res.status(err.statusCode).json({ error: err.message, code: err.statusCode, reason: err.reason });
      }
      console.error('DELETE /lists/:id error:', err);
      return res.status(500).json({ error: 'Internal server error.', code: 500 });
    }
  });

  // --------------------------------------------------------
  // GET /api/v1/tasks/:id/occurrences
  // Explicit and, on request, generated occurrences of a native CalDAV VTODO.
  // --------------------------------------------------------
  router.get('/:id/occurrences', validateRequest(), (req: any, res: any) => {
    try {
      const taskId = Number(req.params.id);
      const me = req.authUserId || req.session.userId;
      const task = Number.isInteger(taskId) && taskId > 0
        ? db.get().prepare('SELECT * FROM tasks WHERE id = ?').get(taskId)
        : null;
      if (!task || !rowVisible(db.get(), 'tasks', task, me)) {
        return res.status(404).json({ error: 'Task not found.', code: 404, reason: 'tasks_task_not_found' });
      }
      const includeGenerated = ['1', 'true'].includes(
        String(req.query.include_generated || '').toLowerCase(),
      );
      const result = listTodoOccurrences(me, taskId, {
        includeGenerated,
        from: req.query.from || null,
        to: req.query.to || null,
      });
      return res.json({ data: result.occurrences, etag: result.etag, uid: result.uid });
    } catch (err) {
      const error: any = err;
      if (error?.status && String(error.code || '').startsWith('caldav_')) {
        const reason = error.code === 'caldav_native_task_not_found' ? 'tasks_task_not_found' : error.code;
        return res.status(error.status).json({ error: error.message, code: error.status, reason });
      }
      console.error('GET /:id/occurrences error:', err);
      return res.status(500).json({ error: 'Internal server error.', code: 500 });
    }
  });

  // PATCH /api/v1/tasks/:id/occurrences/:recurrenceId
  // Materialize or update one native CalDAV occurrence.
  router.patch('/:id/occurrences/:recurrenceId', validateRequest(), (req: any, res: any) => {
    try {
      const taskId = Number(req.params.id);
      const me = req.authUserId || req.session.userId;
      const task = Number.isInteger(taskId) && taskId > 0
        ? db.get().prepare('SELECT * FROM tasks WHERE id = ?').get(taskId)
        : null;
      if (!task || !rowVisible(db.get(), 'tasks', task, me)) {
        return res.status(404).json({ error: 'Task not found.', code: 404, reason: 'tasks_task_not_found' });
      }
      const result = updateTodoOccurrence(me, taskId, req.params.recurrenceId, req.body, {
        ifMatch: req.get('If-Match') || null,
      });
      return res.json({ data: result.occurrence, etag: result.etag, uid: result.uid });
    } catch (err) {
      const error: any = err;
      if (error?.status && String(error.code || '').startsWith('caldav_')) {
        const reason = error.code === 'caldav_native_task_not_found' ? 'tasks_task_not_found' : error.code;
        return res.status(error.status).json({ error: error.message, code: error.status, reason });
      }
      console.error('PATCH /:id/occurrences/:recurrenceId error:', err);
      return res.status(500).json({ error: 'Internal server error.', code: 500 });
    }
  });

  // --------------------------------------------------------
  // GET /api/v1/tasks
  // Listet Top-Level-Aufgaben mit optionalen Filtern.
  // Query-Parameter: status, priority, assigned_to, category, tag, task_list_id,
  //                  include_future, archived
  // Response: { data: Task[] }  (jede Task enthält subtask_progress)
  // --------------------------------------------------------
  router.get('/', validateRequest(), (req: any, res: any) => {
    const {
      status, priority, assigned_to, category, tag, task_list_id,
      include_future, archived,
    } = req.query;
    // A paired display reads the list under the wall rule (taskReader), the parent
    // rows and the three subtask subqueries alike; people under the task row rule.
    const reader = taskReader(req);

    let sql = `
    SELECT
      t.*,
      u.display_name AS assigned_name,
      u.avatar_color AS assigned_color,
      ${personAvatarUrlSql('u')} AS assigned_avatar,
      ${ASSIGNED_USERS_SQL},
      ${TASK_LIST_SQL},
      (SELECT r.remind_at
         FROM reminders r
        WHERE r.entity_type = 'task'
          AND r.entity_id = t.id
          AND r.created_by = @me
          AND r.dismissed = 0
        ORDER BY r.remind_at ASC
        LIMIT 1) AS remind_at,
      cu.display_name AS created_by_name,
      cu.avatar_color AS created_by_color,
      ${personAvatarUrlSql('cu')} AS created_by_avatar,
      -- Unteraufgaben tragen eine EIGENE Sichtbarkeit, und diese Liste hing nie
      -- an ihr: unter einer geteilten Elternaufgabe lief eine private
      -- Unteraufgabe samt Titel mit, und Zähler wie Fortschrittsbalken zählten
      -- sie mit. loadSubtasks() (Detailansicht) filtert seit jeher richtig -
      -- dieselbe Regel fehlte hier. Ohne den Filter zeigt die Zeile fremde
      -- private Titel und bietet Aktionen darauf an.
      (SELECT COUNT(*) FROM tasks s WHERE s.parent_task_id = t.id
         AND ${taskVisibleWhere(reader, 's')})                           AS subtask_total,
      (SELECT COUNT(*) FROM tasks s WHERE s.parent_task_id = t.id AND s.status = 'done'
         AND ${taskVisibleWhere(reader, 's')})                           AS subtask_done,
      (SELECT json_group_array(json_object('id', s.id, 'title', s.title, 'status', s.status))
         FROM (SELECT s.id, s.title, s.status FROM tasks s WHERE s.parent_task_id = t.id
                 AND ${taskVisibleWhere(reader, 's')}
               ORDER BY s.created_at ASC) s) AS subtasks
    FROM tasks t
    LEFT JOIN users u ON t.assigned_to = u.id
    LEFT JOIN task_lists tl ON tl.id = t.task_list_id
    LEFT JOIN caldav_accounts tla ON tla.id = tl.external_account_id AND tl.provider = 'caldav'
    LEFT JOIN outlook_accounts tlo ON tlo.id = tl.external_account_id AND tl.provider = 'microsoft_todo'
    LEFT JOIN users cu ON t.created_by = cu.id
    WHERE ${taskScopeWhere('t', { includeFuture: !!include_future })}
  `;
    const params = [];

    // DER TAGESSCHLÜSSEL MUSS ALS ERSTER PARAMETER STEHEN: das Scope-Fragment
    // sitzt am Anfang der WHERE-Klausel, also vor jedem Filter unten. The viewer
    // binds by name (@me, the trailing bind object), so it takes no position here.
    if (taskScopeNeedsToday({ includeFuture: !!include_future })) params.push(todayInHouseholdZone());

    // Status, Priorität und Person nehmen mehrere Werte entgegen und verknüpfen
    // sie ODER (#671). Anders als bei den Tags unten ist das keine Geschmacks-
    // frage: eine Aufgabe trägt genau EINE Priorität, ein UND über zwei Werte
    // wäre also garantiert leer. Gemeldet wurde genau das - "medium und high
    // zugleich" ging nicht, weil jede Reihe nur einen Wert zuließ.
    // Zwischen den Gruppen bleibt es UND: jede Reihe engt weiter ein.
    // Ein einzelner Wert kommt weiterhin als String an (API-Token, Bookmarks).
    const asList = (v: any) => (v === undefined ? [] : [v].flat().filter((x) => x !== ''));

    // Archiv (#688): eine eigene Achse, kein Status. Ohne Zutun bleibt es
    // ausgeblendet - eine abgelegte Aufgabe soll sich wie gelöscht anfühlen und
    // nicht mit ihrem Status („offen") durch jede Liste wandern.
    //   ?archived=1     - zusätzlich zeigen (Kanban: die Ablage ist dort eine Spalte)
    //   ?archived=only  - nur das Archiv
    //   ?status=archived - für Bestandsclients und den Filterchip: das Archiv ist
    //                      dort ein Wert neben den Status. Es bleibt deshalb auch
    //                      ODER-verknüpft wie jeder andere Wert dieser Achse -
    //                      „offen und archiviert" muss beides zeigen, nicht den
    //                      Schnitt aus beidem.
    const rawStatuses  = asList(status);
    const statuses     = rawStatuses.filter((s) => s !== ARCHIVE_STATUS);
    const statusArchiv = rawStatuses.includes(ARCHIVE_STATUS);
    const archiveQuery = archived === 'only' ? 'only'
      : (archived === '1' || archived === 'true' ? 'include' : null);

    if (statuses.length && statusArchiv) {
      const statusList = sqlInList(statuses);
      sql += ` AND (t.status IN (${statusList.sql}) OR t.archived_at IS NOT NULL)`;
      params.push(statusList.param);
    } else {
      if (statuses.length) {
        const statusList = sqlInList(statuses);
        sql += ` AND t.status IN (${statusList.sql})`;
        params.push(statusList.param);
      }
      if (statusArchiv || archiveQuery === 'only') sql += ' AND t.archived_at IS NOT NULL';
      else if (!archiveQuery)                      sql += ' AND t.archived_at IS NULL';
    }

    const priorities = asList(priority);
    if (priorities.length) {
      const priorityList = sqlInList(priorities);
      sql += ` AND t.priority IN (${priorityList.sql})`;
      params.push(priorityList.param);
    }

    const assignees = asList(assigned_to).map(Number).filter(Number.isInteger);
    if (assignees.length) {
      const assigneeList = sqlInList(assignees);
      sql += ` AND EXISTS (SELECT 1 FROM task_assignments ta WHERE ta.task_id = t.id
                           AND ta.user_id IN (${assigneeList.sql}))`;
      params.push(assigneeList.param);
    }
    // MEHRERE KATEGORIEN, ODER-verknüpft - dieselbe Regel wie bei Status,
    // Priorität und Person (#671), und seit #814 dasselbe Fragment wie in der
    // Übersicht. Vorher band `?category=a&category=b` das Array von Express in
    // einen einzigen Platzhalter: der zweite Wert war nicht etwa unwirksam,
    // die Abfrage kam gar nicht mehr durch.
    const categories = normalizeCategoryFilter(category);
    const categoryFragment = taskCategoryWhere('t', categories);
    if (categoryFragment) { sql += ` AND ${categoryFragment}`; params.push(categoryParam(categories)); }

    // A task belongs to at most one list. Repeated values are OR-ed within
    // this axis; `local` is the null-compatible bucket for old local tasks.
    const taskListValues = asList(task_list_id).slice(0, 50);
    const taskListIds = [...new Set(taskListValues
      .filter((value: any) => /^\d+$/.test(String(value)))
      .map(Number)
      .filter((value: number) => value > 0))];
    const includeLocalTaskList = taskListValues.includes('local');
    const taskListClauses: string[] = [];
    if (includeLocalTaskList) taskListClauses.push('t.task_list_id IS NULL');
    if (taskListIds.length) {
      const taskList = sqlInList(taskListIds);
      taskListClauses.push(`t.task_list_id IN (${taskList.sql})`);
      params.push(taskList.param);
    }
    if (taskListClauses.length) sql += ` AND (${taskListClauses.join(' OR ')})`;
    // Tag-Filter ohne Rücksicht auf Groß-/Kleinschreibung: die Werte kommen von
    // fremden Servern, dort ist „Garten" und „garten" dasselbe Etikett.
    //
    // Mehrere Tags verbinden sich mit UND, nicht mit ODER: jeder weitere Filter
    // in dieser Leiste engt ein (Status UND Priorität UND Person), und ein Tag,
    // der die Liste plötzlich wachsen ließe, wäre in derselben Reihe ein Bruch.
    // Jedes `tag`-Vorkommen ist genau EIN Tag, nie eine kommaseparierte Liste.
    // Der frühere CSV-Komfort war ein Fehler: Express liefert bei einem einzigen
    // `?tag=` einen String statt eines Arrays, und "Haus, Hof" - ein Tag, den
    // CATEGORIES ausdrücklich erlaubt - zerfiel dabei in zwei, sodass die Suche
    // nach ihm garantiert leer ausging.
    const tagFilters = normalizeTags(tag === undefined ? [] : [tag].flat());
    for (const value of tagFilters) {
      sql += ' AND EXISTS (SELECT 1 FROM task_tags tt WHERE tt.task_id = t.id AND tt.tag_key = ?)';
      params.push(tagKey(value));
    }

    // Sichtbarkeit (#474): eigene + für alle sichtbare + zugewiesene-sichtbare;
    // for a paired display only what the whole household sees (the wall rule).
    sql += ` AND ${taskVisibleWhere(reader, 't')}`;

    sql += `
    ORDER BY
      CASE t.status WHEN 'done' THEN 1 ELSE 0 END,
      CASE t.priority WHEN 'urgent' THEN 0 WHEN 'high' THEN 1
                      WHEN 'medium' THEN 2 WHEN 'low' THEN 3 ELSE 4 END,
      t.due_date ASC NULLS LAST,
      t.created_at DESC
  `;

    const rows = db.get().prepare(sql).all(...params, { me: reader.userId })
      .map((task: any) => ({ ...task, subtasks: JSON.parse(task.subtasks || '[]') }))
      .map(addAssignedUsers)
      .map(attachTaskList);
    res.json({ data: attachReminderFlags(attachRotation(attachTags(attachDocumentCounts(rows, documentViewer(req)))), reader.userId) });
  });

  // --------------------------------------------------------
  // GET /api/v1/tasks/:id
  // Einzelne Aufgabe mit Subtasks.
  // Response: { data: Task & { subtasks: Task[] } }
  // --------------------------------------------------------
  router.get('/:id', validateRequest(), (req: any, res: any) => {
    // A paired display reads the task and its subtasks under the wall rule.
    const reader = taskReader(req);
    const task = db.get().prepare(`
    SELECT t.*, u.display_name AS assigned_name, u.avatar_color AS assigned_color,
      ${personAvatarUrlSql('u')} AS assigned_avatar, ${ASSIGNED_USERS_SQL}, ${TASK_LIST_SQL},
      cu.display_name AS created_by_name, cu.avatar_color AS created_by_color,
      ${personAvatarUrlSql('cu')} AS created_by_avatar
    FROM tasks t
    LEFT JOIN users u ON t.assigned_to = u.id
    LEFT JOIN users cu ON t.created_by = cu.id
    LEFT JOIN task_lists tl ON tl.id = t.task_list_id
    LEFT JOIN caldav_accounts tla ON tla.id = tl.external_account_id AND tl.provider = 'caldav'
    LEFT JOIN outlook_accounts tlo ON tlo.id = tl.external_account_id AND tl.provider = 'microsoft_todo'
    WHERE t.id = ? AND t.parent_task_id IS NULL
      AND ${taskVisibleWhere(reader, 't')}
  `).get(pathId(req), { me: reader.userId });

    if (!task) return res.status(404).json({ error: 'Task not found.', code: 404, reason: 'tasks_task_not_found' });

    addAssignedUsers(task);
    attachTaskList(task);
    task.subtasks = loadSubtasks(task.id, reader);
    const viewer = documentViewer(req);
    attachDocumentCounts([task], viewer);
    // Die verknüpften Dokumente beim Namen, nicht nur gezählt (#733). Die
    // Detailansicht zeigte hier seit jeher eine Zeile „Dokumente" an, las dafür
    // aber ein Feld, das die API nie gefüllt hat - die Zeile war deshalb immer
    // leer, egal wie viele Dokumente an der Aufgabe hingen. Die Liste kommt aus
    // derselben Funktion wie GET /:id/documents, also mit derselben
    // Sichtbarkeitsprüfung - und ohne Dokumentenrecht `null` (#1358).
    task.documents = loadTaskDocuments(task.id, viewer);
    attachTags([task]);
    attachRotation([task]);
    res.json({ data: task });
  });
}

export function registerTaskCreateRoute(router: any) {
  // --------------------------------------------------------
  // POST /api/v1/tasks
  // Neue Aufgabe erstellen.
  // Body: { title, description?, category?, tags?, priority?, due_date?, due_time?,
  //         assigned_to?, parent_task_id? }
  // Response: { data: Task }
  // --------------------------------------------------------
  router.post('/', validateRequest(), (req: any, res: any) => {
    normalizeBlankTaskFields(req.body);
    const errors = validateTaskInput(req.body, true);
    if (errors.length) return res.status(400).json({ error: errors.join(' '), code: 400 });

    const {
      title,
      description     = null,
      category        = FALLBACK_CATEGORY,
      priority        = 'none',
      start_date      = null,
      due_date        = null,
      due_time        = null,
      parent_task_id  = null,
      is_recurring    = 0,
      recurrence_rule = null,
      recurrence_from_completion = 0,
      countdown       = 0,
    } = req.body;
    // Ohne expliziten Wert greift der Haushalt-Standard (#578) — aber nur für
    // Hauptaufgaben: Subtasks sind Checklisten-Punkte der Elternaufgabe und
    // würden den Punktewert sonst vervielfachen. Eine ausdrückliche 0 bleibt 0.
    const points = req.body.points === undefined && !parent_task_id
      ? defaultTaskPoints()
      : clampPoints(req.body.points);
    const visibility = normalizeVisibility(req.body.visibility);

    // Status beim Anlegen (#807). Das Feld stand im Dialog nur im
    // Bearbeiten-Zweig, und hier lag der zweite Halt: validiert wurde ein
    // mitgeschickter Status schon immer, geschrieben nie - er fiel still weg.
    // Wer etwas notiert, das er laengst angefangen hat, brauchte deshalb zwei
    // Schritte.
    //
    // 'archived' faellt auf den Anfangsstatus zurueck, statt abzulegen: das
    // Archiv ist seit #688 eine eigene Achse (archived_at), und eine Aufgabe
    // anzulegen, um sie im selben Zug wegzuraeumen, ist kein Anlegen. PUT deutet
    // den Wert fuer Bestandsclients als "ablegen"; beim Anlegen gibt es nichts,
    // was abzulegen waere.
    //
    // `!req.body.status` statt `=== undefined`: das Schema (TaskCreateInput)
    // laesst `null` als "nicht angegeben" durch (`''` weist es seit #2810 ab).
    // Ein Client, der ein leeres Auswahlfeld mitschickt, haette den Wert damit
    // bis ins INSERT getragen - gegen eine NOT-NULL-Spalte mit CHECK, also als
    // 500 auf eine Eingabe, die die Pruefung eben noch akzeptiert hat.
    const status = (!req.body.status || req.body.status === ARCHIVE_STATUS)
      ? 'open'
      : req.body.status;

    // HIER STEHT ABSICHTLICH KEIN "LEERE SERIE"-GUARD, anders als im Kalender
    // (#960). Die Regel beschreibt bei einer Aufgabe nur den NACHFOLGER: die
    // Liste liest `due_date` direkt, und `spawnRecurrenceFollowup()` fragt die
    // Regel erst beim Abhaken. Eine Aufgabe am 15. mit "am Monatsletzten, endet
    // am 20." ist deshalb kein Fehlzustand, sondern eine gueltige endliche
    // Aufgabe, deren einziges Vorkommen sie selbst ist - der Guard wies genau
    // die ab. Im Kalender ist es umgekehrt: dort zeigt allein die Expansion,
    // eine leere Serie waere unsichtbar. Dieselbe Regel, zwei Bedeutungen.
    //
    // DAS FAELLIGKEITSDATUM SELBST BLEIBT STEHEN. Es auf das erste Vorkommen zu
    // ziehen war der Versuch, das DTSTART im CalDAV-Push eindeutig zu machen -
    // aber `due_date` haengt an Vorlauf, Erinnerung und Folgeinstanz, und jede
    // dieser Stellen rechnete danach auf einem Datum, das der Server hinterher
    // geaendert hat. Welcher Tag der erste ist, beantwortet die Expansion.
    const userIds  = parseAssignedTo(req.body.assigned_to);
    const firstUid = userIds[0] ?? null;
    // Zuweisen nur an Haushaltsmitglieder (#1207) - dieselbe Liste, die
    // `meta/options` anbietet. Eine neue Aufgabe hat noch keinen Stand.
    const strangers = assigneeStrangers(db.get(), userIds);
    if (strangers.length) return res.status(400).json({ error: nonMemberMessage(strangers), code: 400 });

    // Rotation (migration 277). Erst nach der Mitgliederpruefung der regulaeren
    // Zuweisung: fuer den Pool gilt dieselbe Liste, und der Fehler soll den
    // selben Weg nehmen wie bei assigned_to.
    const rotationIn = parseRotationInput(db.get(), req.body, {
      isRecurring: !!is_recurring, assignedUserIds: userIds,
    });
    if (!rotationIn.ok) return res.status(400).json({ error: rotationIn.error, code: 400 });

    // Sync-Ziel (#695). Unteraufgaben bekommen keines: sie gehören zu ihrer
    // Elternaufgabe, und als eigenständiges VTODO stünden sie gleichrangig
    // daneben. Ein mitgeschicktes Ziel wird dort still verworfen statt
    // abgewiesen - der Dialog bietet es gar nicht erst an, und ein 400 mitten im
    // Anlegen einer Checkliste wäre für den Aufrufer nicht nachvollziehbar.
    let syncTarget = null;
    if (req.body.sync_target !== undefined && !parent_task_id) {
      const resolved = resolveTaskSyncTarget(req.body.sync_target);
      if (!resolved.ok) return res.status(400).json({ error: resolved.error, code: 400 });
      syncTarget = resolved.target;
    }

    // Tiefe begrenzen: Subtasks dürfen keine eigenen Subtasks haben (max. 2 Ebenen)
    if (parent_task_id) {
      const parent = db.get().prepare('SELECT id, parent_task_id, locked, created_by, visibility FROM tasks WHERE id = ?')
        .get(parent_task_id);
      // Unsichtbar heisst hier dasselbe wie nicht vorhanden: sonst verriete 201
      // gegen 404 die Kennung, und der Punkt stuende in einer fremden Checkliste.
      // Der Grund (#1909): die Aufgabe, an die der Teilschritt sollte, wurde
      // inzwischen geloescht oder privat gestellt - die Leseansicht sagt das.
      if (!parent || !rowVisible(db.get(), 'tasks', parent, req.authUserId || req.session.userId))
        return res.status(404).json({ error: 'Parent task not found.', code: 404, reason: 'tasks_parent_not_found' });
      if (parent.parent_task_id)
        return res.status(400).json({ error: 'At most 2 levels of nesting are allowed.', code: 400 });
      // Einen Punkt an eine gesperrte Checkliste zu haengen aendert, was die
      // Aufgabe verlangt - der offensichtlichste Weg um die Sperre herum (#830).
      if (!mayEditTaskDefinition(parent, req)) return res.status(403).json(LOCKED_ERROR);
    }

    const taskId = withTx(db.get(), () => {
      const result = db.get().prepare(`
      INSERT INTO tasks
        (title, description, category, priority, status, start_date, due_date, due_time,
         assigned_to, created_by, parent_task_id, is_recurring, recurrence_rule,
         recurrence_from_completion, points, visibility, countdown, locked)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
        title.trim(), description, category, priority, status,
        start_date, due_date, due_time, firstUid, req.authUserId || req.session.userId, parent_task_id,
        is_recurring ? 1 : 0, recurrence_rule, recurrence_from_completion ? 1 : 0, points, visibility,
        countdown ? 1 : 0, req.body.locked ? 1 : 0
      );
      setAssignments(db.get(), result.lastInsertRowid, userIds);
      if (rotationIn.mode !== undefined || rotationIn.pool !== undefined) {
        setRotation(db.get(), result.lastInsertRowid, { mode: rotationIn.mode ?? null, pool: (rotationIn.pool ?? null) as any });
      }
      if (req.body.tags !== undefined) setTags(db.get(), result.lastInsertRowid, req.body.tags);
      if (syncTarget) {
        if (syncTarget.provider === 'caldav') {
          const taskListId = ensureCalDavTaskList({
            accountId: syncTarget.accountId,
            listUrl: syncTarget.listUrl,
            listName: syncTarget.listName,
          }, req.authUserId || req.session.userId);
          db.get().prepare(
            'UPDATE tasks SET target_caldav_account_id = ?, target_caldav_list_url = ?, task_list_id = ? WHERE id = ?'
          ).run(syncTarget.accountId, syncTarget.listUrl, taskListId, result.lastInsertRowid);
        } else {
          db.get().prepare(
            'UPDATE tasks SET target_caldav_account_id = NULL, target_caldav_list_url = NULL, task_list_id = ? WHERE id = ?'
          ).run(syncTarget.taskListId, result.lastInsertRowid);
        }
      }
      // EIN ANLEGEN MIT STATUS IST EIN STATUSWECHSEL - er faengt nur bei 'open'
      // an statt bei einem gespeicherten Wert. Er laeuft deshalb durch dieselben
      // Uebergangsfunktionen wie PUT und PATCH. Wuerde hier nur die Spalte
      // gefuellt, haetten Punktekonto und Verlauf zwei Buchhaltungen: dieselbe
      // erledigte Aufgabe zaehlte, je nachdem ob sie erledigt angelegt oder
      // erledigt abgehakt wurde.
      //
      // syncHousekeepingPaymentStatus steht bewusst nicht dabei: es aktualisiert
      // eine Zahlungszeile, die eine gerade erst angelegte Aufgabe noch nicht hat.
      if (status !== 'open') {
        const actingUserId = req.authUserId || req.session.userId;
        const newId = Number(result.lastInsertRowid);
        syncTaskRewards(db.get(), newId, 'open', status, actingUserId);
      }
      syncTaskCompletion(
        db.get(),
        result.lastInsertRowid,
        'open',
        status,
        req.authUserId || req.session.userId,
      );
      return result.lastInsertRowid;
    });

    const task = db.get().prepare(`
    SELECT t.*, u.display_name AS assigned_name, u.avatar_color AS assigned_color,
      ${personAvatarUrlSql('u')} AS assigned_avatar, ${ASSIGNED_USERS_SQL}, ${TASK_LIST_SQL},
      cu.display_name AS created_by_name, cu.avatar_color AS created_by_color,
      ${personAvatarUrlSql('cu')} AS created_by_avatar
    FROM tasks t
    LEFT JOIN users u ON t.assigned_to = u.id
    LEFT JOIN users cu ON t.created_by = cu.id
    LEFT JOIN task_lists tl ON tl.id = t.task_list_id
    LEFT JOIN caldav_accounts tla ON tla.id = tl.external_account_id AND tl.provider = 'caldav'
    LEFT JOIN outlook_accounts tlo ON tlo.id = tl.external_account_id AND tl.provider = 'microsoft_todo'
    WHERE t.id = ?
  `).get(taskId);

    addAssignedUsers(task);
    attachTaskList(task);
    attachTags([task]);
    attachRotation([task]);
    if (status === 'done') spawnRecurrenceFollowup(task);
    res.status(201).json({ data: task });
    if (syncTarget?.provider === 'microsoft_todo') {
      const microsoftSyncOptions: any = status === 'done'
        ? { queueIfRunning: true, completionTaskIds: [Number(taskId)] }
        : {};
      pushToMicrosoftTodo('Neue Aufgabe', microsoftSyncOptions);
    } else if (syncTarget) {
      pushToCalDAV('Neue Aufgabe');
    }
  });
}

export function registerTaskUpdateRoute(router: any) {
  // --------------------------------------------------------
  // PUT /api/v1/tasks/:id
  // Aufgabe vollständig aktualisieren.
  // Body: { title, description?, category?, tags?, priority?, status?,
  //         due_date?, due_time?, assigned_to? }
  // Response: { data: Task & { next_due_date } }
  // tags fehlt → bleiben unangetastet; tags: [] → alle entfernt.
  // `next_due_date` (#1620) folgt derselben Regel wie in PATCH /:id/status
  // (nextDueDateAfter): gesetzt nur, wenn dieses Speichern eine Serie erledigt
  // hat und ein Vorkommen ansteht, das der Aufrufer sieht - sonst null.
  // --------------------------------------------------------
  router.put('/:id', validateRequest(), (req: any, res: any) => {
    const task = db.get().prepare('SELECT * FROM tasks WHERE id = ?').get(pathId(req));
    if (!task) return res.status(404).json({ error: 'Task not found.', code: 404, reason: 'tasks_task_not_found' });
    // 404 statt 403: ob es die Aufgabe gibt, ist selbst schon eine Auskunft.
    if (!rowVisible(db.get(), 'tasks', task, req.authUserId || req.session.userId)) {
      return res.status(404).json({ error: 'Task not found.', code: 404, reason: 'tasks_task_not_found' });
    }

    // Microsoft Graph owns the recurrence of imported To Do tasks. Reject a
    // local recurrence edit instead of reporting success and letting Delta
    // restore Microsoft's rule on the next sync.
    if (changesMicrosoftTodoRecurrence(task, req.body)) {
      return res.status(409).json({
        error: 'Microsoft To Do manages this task recurrence. Change it in Microsoft To Do.',
        code: 409,
        reason: 'microsoft_todo_recurrence_managed',
      });
    }

    normalizeBlankTaskFields(req.body);
    const errors = validateTaskInput(req.body, false, task.recurrence_rule);
    if (errors.length) return res.status(400).json({ error: errors.join(' '), code: 400 });

    const {
      title           = task.title,
      description     = task.description,
      category        = task.category,
      priority        = task.priority,
      start_date      = task.start_date,
      due_date        = task.due_date,
      due_time        = task.due_time,
      is_recurring    = task.is_recurring,
      recurrence_rule = task.recurrence_rule,
      recurrence_from_completion = task.recurrence_from_completion,
      // Nicht mitgeschickt heisst „nicht angefasst" (#647): ein PATCH aus einer
      // Liste oder ein Modul, das das Feld nicht kennt, darf eine gesetzte
      // Markierung nicht stillschweigend löschen.
      countdown       = task.countdown,
    } = req.body;

    const points = req.body.points !== undefined ? clampPoints(req.body.points) : task.points;
    const visibility = req.body.visibility !== undefined
      ? normalizeVisibility(req.body.visibility, task.visibility)
      : task.visibility;

    // `status: 'archived'` aus einem Bestandsclient legt ab, statt den Status zu
    // überschreiben (#688). Das Statusfeld selbst kennt den Wert nicht mehr.
    const archiveRequested = req.body.status === ARCHIVE_STATUS;
    const status = (req.body.status === undefined || archiveRequested)
      ? task.status
      : req.body.status;
    // Gegen den Stand NACH dieser Anfrage: wer im selben Zug die Wiederholung
    // abschaltet, fuehrt die Serie hier nicht mehr weiter.
    if (completesForeignSeries({ ...task, is_recurring, recurrence_rule, due_date, due_time }, status)) {
      return res.status(409).json(FOREIGN_SERIES_ERROR);
    }
    if (reopensSettledVisit(db.get(), task.id, task.status, status) && !isAdminRequest(req)) {
      return refuseAdmin(req, res);
    }

    // Primaerperson zuerst, dann in Eintragungsreihenfolge (#2569). Ohne
    // ORDER BY liefert der Primaerschluessel (task_id, user_id) nach user_id,
    // und ein PUT ohne `assigned_to` machte so die niedrigste ID zur
    // Primaerperson. Nicht mitgeschickt heisst nicht angefasst, wie bei Terminen.
    const assignedBefore: number[] = db.get().prepare(`
    SELECT user_id FROM task_assignments WHERE task_id = ?
    ORDER BY user_id IS NOT ?, rowid
  `).all(task.id, task.assigned_to).map((r: any) => r.user_id);
    const userIds  = req.body.assigned_to !== undefined
      ? parseAssignedTo(req.body.assigned_to)
      : assignedBefore;
    const firstUid = userIds[0] ?? null;
    // Neu nur Haushaltsmitglieder (#1207). Wer schon zugewiesen ist, bleibt
    // es - auch eine Haushaltskraft an einer aelteren Aufgabe.
    const strangers = assigneeStrangers(db.get(), userIds, assignedBefore);
    if (strangers.length) return res.status(400).json({ error: nonMemberMessage(strangers), code: 400 });

    // Rotation (migration 277). Der Pool darf nur, was auch die Aufgabe selbst duerfte
    // (#1207) - dieselbe Pruefung, dieselbe Fehlermeldung. Der Pool-Bestand
    // reist als existingRows mit: der Merge haelt Positionen und deaktivierte
    // Mitglieder durch Saves durch, die den Pool nicht anfassen (#1763).
    const rotationRows = rotationPoolRows(db.get(), task.id);
    const rotationIn = parseRotationInput(db.get(), req.body, {
      isRecurring: !!is_recurring, assignedUserIds: userIds, existingRows: rotationRows,
    });
    if (!rotationIn.ok) return res.status(400).json({ error: rotationIn.error, code: 400 });

    // Sperre der Aufgabe (#830). Nicht mitgeschickt heisst "nicht angefasst".
    const lockedRequested = req.body.locked !== undefined ? (req.body.locked ? 1 : 0) : null;
    const locked = lockedRequested ?? task.locked;

    // Vor dem Update festhalten: die Rückrichtung vergleicht damit, ob sich die
    // Tags wirklich geändert haben (#586).
    const tagsBefore = loadTags(db.get(), task.id);

    // Sync-Ziel nachträglich setzen oder zurücknehmen (#695). Nur solange die
    // Aufgabe noch lokal ist: ist sie erst hochgeladen, wäre das ein Umzug
    // zwischen Listen, und den gibt es bewusst nicht. Das Feld wird dann still
    // ignoriert statt abgewiesen - der Dialog zeigt es in diesem Zustand als
    // festen Wert, ein 400 träfe also niemanden, der es geändert hätte.
    let syncTarget: any;
    const targetEditable = !['caldav', 'microsoft_todo'].includes(task.external_source);
    if (req.body.sync_target !== undefined && targetEditable && !task.parent_task_id) {
      const resolved = resolveTaskSyncTarget(req.body.sync_target, task);
      if (!resolved.ok) return res.status(400).json({ error: resolved.error, code: 400 });
      syncTarget = resolved.target;
    }

    // GESPERRTE AUFGABE (#830): die Definition ist zu, die Interaktion nicht.
    //
    // Verglichen wird das AUFGELOESTE Ergebnis gegen den Bestand, nicht die
    // blosse Anwesenheit eines Feldes im Rumpf. Der Dialog schickt die ganze
    // Aufgabe zurueck, und "Feld mitgeschickt = Aenderungsversuch" wuerde
    // deshalb genau das abweisen, was offen bleiben soll: das Abhaken aus dem
    // Bearbeiten-Formular schickt Titel und Termin unveraendert mit.
    if (!mayEditTaskDefinition(task, req)) {
      const wanted = {
        title: title.trim(), description, category, priority,
        start_date, due_date, due_time,
        is_recurring: is_recurring ? 1 : 0, recurrence_rule,
        recurrence_from_completion: recurrence_from_completion ? 1 : 0,
        countdown: countdown ? 1 : 0, points, visibility,
      };
      // Die Beschreibung auf BEIDEN Seiten so gelesen, wie normalizeBlankTaskFields
      // die gesendete liest (getrimmt, leer -> NULL). Ein alter Schreibweg liess
      // sie ungetrimmt in der Zeile; wer sie unveraendert zurueckschickt, aendert
      // nichts an der Definition und bekam bisher 200, nicht 403.
      const descriptionKey = (value: any) =>
        (typeof value === 'string' ? (value.trim() || null) : value);
      let touchesDefinition = Object.keys(wanted).some((k) => (k === 'description'
        ? !sameFieldValue(descriptionKey((wanted as any)[k]), descriptionKey(task[k]))
        : !sameFieldValue((wanted as any)[k], task[k])));

      if (req.body.tags !== undefined
          && tagsKey(normalizeTags(req.body.tags)) !== tagsKey(tagsBefore)) touchesDefinition = true;

      if (syncTarget !== undefined
          && (!sameFieldValue(syncTarget?.accountId ?? null, task.target_caldav_account_id)
           || !sameFieldValue(syncTarget?.listUrl   ?? null, task.target_caldav_list_url)
           || (syncTarget?.provider === 'microsoft_todo'
             && !sameFieldValue(syncTarget.taskListId, task.task_list_id))
           || (syncTarget === null && task.task_list_id != null))) touchesDefinition = true;

      // Ablegen nimmt die Aufgabe allen aus der Ansicht - das ist eine
      // Aenderung an ihr, kein Umgang mit ihr.
      if (archiveRequested && !task.archived_at) touchesDefinition = true;

      // Die Sperre selbst zu loesen ist der erste Zug, den jemand versuchen
      // wuerde, der sie umgehen will.
      if (lockedRequested !== null && lockedRequested !== task.locked) touchesDefinition = true;

      // Rotation ist Definition (#830): Modus und Ablieferungsreihenfolge sind
      // genau das, was ein Kind sonst ueber die Sperre hebt - dieselbe
      // Vergleichsart wie bei Punkten und Faelligkeit: das aufgeloeste
      // Ergebnis gegen den Bestand, nicht die blosse Anwesenheit des Feldes.
      // Der gemergte Pool zaehlt: ein Dialog, der den Pool nur mitschickt,
      // bleibt mit dem Bestand identisch und toucht nichts.
      const modeAfter = rotationIn.mode !== undefined ? rotationIn.mode : task.rotation_mode;
      const storedPool = rotationRows.map((r: any) => r.user_id).join(',');
      const poolAfter = rotationIn.pool !== undefined ? rotationIn.pool!.join(',') : storedPool;
      if (modeAfter !== task.rotation_mode) touchesDefinition = true;
      if (poolAfter !== storedPool) touchesDefinition = true;

      // Die EIGENE Zuweisung ist Interaktion - eine offene Aufgabe an sich zu
      // nehmen oder wieder abzugeben. Die FREMDE ist Definition: sonst schoebe
      // ein Kind die Aufgabe einfach seinem Geschwister zu, und die Sperre
      // haette den Fall nicht gehalten, um den es hier geht.
      const me = req.authUserId || req.session.userId;
      const othersBefore = assignedBefore.filter((id) => id !== me);
      const othersAfter  = userIds.filter((id) => id !== me);
      if (othersBefore.length !== othersAfter.length
          || othersBefore.some((id) => !othersAfter.includes(id))) touchesDefinition = true;

      if (touchesDefinition) return res.status(403).json(LOCKED_ERROR);
    }

    // Wie in PATCH umfasst die Transaktion auch die Serien-Bewegung: eine
    // gespeicherte Aufgabe ohne die Folgeinstanz, die zu ihr gehört, wäre
    // derselbe stille Serienabbruch, den dieser Weg gerade erst verloren hat.
    let pending = false;
    let pendingMicrosoft = false;
    let undone = 0;
    let undoneMicrosoft = 0;
    let spawned = false;
    let nextDueDate = null;
    let updated: any;
    withTx(db.get(), () => {
      db.get().prepare(`
        UPDATE tasks SET
          title = ?, description = ?, category = ?, priority = ?,
          status = ?, start_date = ?, due_date = ?, due_time = ?, assigned_to = ?,
          is_recurring = ?, recurrence_rule = ?, recurrence_from_completion = ?,
          points = ?, visibility = ?, countdown = ?, locked = ?,
          sort_order = CASE WHEN category = ? THEN sort_order ELSE NULL END
        WHERE id = ?
      `).run(title.trim(), description, category, priority,
             status, start_date, due_date, due_time, firstUid,
             is_recurring ? 1 : 0, recurrence_rule, recurrence_from_completion ? 1 : 0,
             points, visibility, countdown ? 1 : 0, locked,
             // Der Rang gilt in der alten Nachbarschaft, nicht in der neuen: die
             // Aufgabe landete sonst an einem beliebigen Platz einer Liste, die
             // jemand anderes geordnet hat, meist gleichauf mit der, die diese
             // Zahl schon traegt. Auf NULL zurueck steht sie dort, wo jede neue
             // Aufgabe steht (wie im Einkauf, shopping.js).
             category,
             pathId(req));
      // Derselbe Übergang, ein zweiter Vorgang: der Verlauf hält fest, DASS
      // abgehakt wurde (#791). Der Aufruf bleibt direkt beim Status-Schreiber,
      // damit jeder Schreibweg den Übergang sichtbar durch dieselbe Stelle führt.
      syncTaskCompletion(db.get(), task.id, task.status, status, req.authUserId || req.session.userId);
      setAssignments(db.get(), task.id, userIds);
      // Rotation nur bei ausdruecklichem Feld schreiben (#647: nicht
      // mitgeschickt heisst nicht angefasst); null loescht Modus und Pool.
      if (rotationIn.mode !== undefined || rotationIn.pool !== undefined) {
        // Nicht mitgeschicktes Feld heisst "behalten" (#647): ein Dialog, der
        // nur den Pool tauscht, darf den Modus nicht loeschen - und ein
        // Moduswechsel beginnt die Runde neu (beide Zeiger-Felder auf null).
        // Ein reiner Pool-Tausch laesst die Zeiger dagegen stehen: die
        // Positionen werden neu zugeteilt und der Zeiger laeuft auf der
        // Position weiter, auf der er steht (#1763, offene Frage zwei).
        const mode = rotationIn.mode !== undefined ? rotationIn.mode : task.rotation_mode;
        const sameMode = mode === task.rotation_mode;
        setRotation(db.get(), task.id, {
          mode,
          pool: rotationIn.pool ?? null,
          lastUser: sameMode ? task.rotation_last_user : null,
          lastPosition: sameMode ? task.rotation_last_position : null,
        });
      }
      if (req.body.tags !== undefined) setTags(db.get(), task.id, req.body.tags);
      if (syncTarget !== undefined) {
        let taskListId = null;
        let targetAccountId = null;
        let targetListUrl = null;
        if (syncTarget?.provider === 'caldav') {
          taskListId = ensureCalDavTaskList({
            accountId: syncTarget.accountId,
            listUrl: syncTarget.listUrl,
            listName: syncTarget.listName,
          }, req.authUserId || req.session.userId);
          targetAccountId = syncTarget.accountId;
          targetListUrl = syncTarget.listUrl;
        } else if (syncTarget?.provider === 'microsoft_todo') {
          taskListId = syncTarget.taskListId;
        }
        db.get().prepare(
          'UPDATE tasks SET target_caldav_account_id = ?, target_caldav_list_url = ?, task_list_id = ? WHERE id = ?'
        ).run(targetAccountId, targetListUrl, taskListId, task.id);
      }
      if (archiveRequested && !task.archived_at) setArchived(task.id, true);
      syncHousekeepingPaymentStatus(db.get(), pathId(req), status);
      // Punkte erst nach setAssignments: die Zuständigen werden daraus abgeleitet.
      syncTaskRewards(db.get(), task.id, task.status, status, req.authUserId || req.session.userId);

      // Auch über das Bearbeiten-Formular lässt sich ein Abhaken zurücknehmen -
      // die Folgeinstanz muss dann genauso verschwinden wie beim Klick auf die
      // Checkbox (#650).
      if (task.status === 'done' && status !== 'done') {
        const queuedFollowup = discardRecurrenceFollowup(task.id);
        undone = queuedFollowup.caldav;
        undoneMicrosoft = queuedFollowup.microsoftTodo;
      }

      // Nur was die Schreibarbeit unten braucht, liegt in der Transaktion: die
      // frische Zeile und ihre Tags (der Feldvergleich kennt tags_key). Das
      // Ausschmücken für die Antwort wartet draußen, damit die Schreibsperre
      // nicht über Lesearbeit gehalten wird.
      updated = db.get().prepare(`
        SELECT t.*, u.display_name AS assigned_name, u.avatar_color AS assigned_color,
          ${personAvatarUrlSql('u')} AS assigned_avatar, ${ASSIGNED_USERS_SQL}, ${TASK_LIST_SQL},
          cu.display_name AS created_by_name, cu.avatar_color AS created_by_color,
          ${personAvatarUrlSql('cu')} AS created_by_avatar
        FROM tasks t
        LEFT JOIN users u ON t.assigned_to = u.id
        LEFT JOIN users cu ON t.created_by = cu.id
        LEFT JOIN task_lists tl ON tl.id = t.task_list_id
        LEFT JOIN caldav_accounts tla ON tla.id = tl.external_account_id AND tl.provider = 'caldav'
        LEFT JOIN outlook_accounts tlo ON tlo.id = tl.external_account_id AND tl.provider = 'microsoft_todo'
        WHERE t.id = ?
      `).get(pathId(req));
      attachTaskList(updated);
      attachTags([updated]);
      attachRotation([updated]);

      // Änderung an einer gespiegelten Aufgabe auf dem CalDAV-Server nachziehen (#617).
      // Die Tags reisen als kanonischer Schlüssel mit, weil sie in einer eigenen
      // Tabelle liegen und der Feldvergleich nur die Zeile selbst sieht (#586).
      pending = markTodoOutbound(
        'tasks',
        { ...task, tags_key: tagsKey(tagsBefore) },
        { ...updated, tags_key: tagsKey(updated.tags) },
      );
      pendingMicrosoft = markTaskOutbound(task, updated, db.get());

      // Das Status-Dropdown im Bearbeiten-Formular hakt genauso ab wie die Checkbox -
      // also muss es die Serie genauso weiterschreiben. Grundlage ist die frisch
      // gelesene Zeile, damit im selben Zug geänderte Regel/Fälligkeit schon zählen.
      if (status === 'done' && task.status !== 'done') {
        spawned = spawnRecurrenceFollowup(updated);
        if (task.external_source === 'caldav-server') {
          const followup = recurrenceFollowupOf(task.id);
          if (followup) handoffNativeTodoSeries(
            req.authUserId || req.session.userId,
            task.id,
            followup.id,
          );
        }
      }
      // Und es sagt genauso, wann es weitergeht (#1620): dieselbe Regel wie in
      // PATCH /:id/status, ueber denselben Helfer.
      nextDueDate = nextDueDateAfter(req, task.id, task.status, status);
    });

    addAssignedUsers(updated);
    updated.subtasks = loadSubtasks(updated.id, taskReader(req));
    updated.next_due_date = nextDueDate;

    res.json({ data: updated });

    if (pending || undone || spawned || syncTarget?.provider === 'caldav') pushToCalDAV('Änderung');
    if (pendingMicrosoft || undoneMicrosoft || syncTarget?.provider === 'microsoft_todo') {
      const microsoftSyncOptions: any = { queueIfRunning: true };
      if (status === 'done' && task.status !== 'done') {
        microsoftSyncOptions.completionTaskIds = [Number(task.id)];
      }
      pushToMicrosoftTodo('Änderung', microsoftSyncOptions);
    }
  });
}

export function registerTaskDeleteRoute(router: any) {
  // --------------------------------------------------------
  // DELETE /api/v1/tasks/:id
  // Aufgabe löschen (Subtasks werden per CASCADE mitgelöscht).
  // Response: { ok: true }
  // --------------------------------------------------------
  router.delete('/:id', validateRequest(), (req: any, res: any) => {
    // Vor dem DELETE vormerken (#617): danach sind UID und Objekt-URL weg. Die
    // per CASCADE mitgelöschten Unteraufgaben gehören dazu - eine gespiegelte
    // Aufgabe kann lokal welche bekommen haben, und die stammen dann selbst aus
    // keiner Liste, aber der Fall kostet nichts.
    const victim = db.get().prepare('SELECT * FROM tasks WHERE id = ?').get(pathId(req));
    if (!victim) return res.status(404).json({ error: 'Task not found.', code: 404, reason: 'tasks_task_not_found' });
    // 404 statt 403: ob es die Aufgabe gibt, ist selbst schon eine Auskunft.
    if (!rowVisible(db.get(), 'tasks', victim, req.authUserId || req.session.userId)) {
      return res.status(404).json({ error: 'Task not found.', code: 404, reason: 'tasks_task_not_found' });
    }
    // Loeschen ist der endgueltigste Eingriff in die Definition (#830).
    if (!mayEditTaskDefinition(victim, req)) return res.status(403).json(LOCKED_ERROR);

    const doomed = db.get().prepare(
      `SELECT * FROM tasks
        WHERE (id = ? OR parent_task_id = ?)
          AND external_source IN ('caldav', 'microsoft_todo')`
    ).all(pathId(req), pathId(req));
    const queuedCalDav = doomed.reduce(
      (n: number, row: any) => n + (queueTodoDeletion('tasks', row) ? 1 : 0), 0,
    );
    const queuedMicrosoft = doomed.reduce(
      (n: number, row: any) => n + (queueTaskDeletion(row) ? 1 : 0), 0,
    );

    const result = db.get().prepare('DELETE FROM tasks WHERE id = ?').run(pathId(req));
    if (result.changes === 0)
      return res.status(404).json({ error: 'Task not found.', code: 404, reason: 'tasks_task_not_found' });
    res.json({ ok: true });

    if (queuedCalDav) pushToCalDAV('Löschung');
    if (queuedMicrosoft) pushToMicrosoftTodo('Löschung');
  });
}
