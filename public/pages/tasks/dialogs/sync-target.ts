/**
 * Part of the tasks page; the entry and the order of the layers: tasks/index.ts.
 */

import { api } from '/api.js';
import { t } from '/i18n.js';
import { state } from '../state.ts';
import { selectedTaskListSyncTarget } from '../task-lists.ts';
import type { Task } from '../types.ts';

// --------------------------------------------------------
// Sync-Ziel einer neuen Aufgabe (#695)
// --------------------------------------------------------

/**
 * Das Ziel-Feld des Aufgaben-Dialogs.
 *
 * Es fehlt in zwei Faellen, und beide sind Aussagen ueber die Aufgabe, nicht
 * ueber die Oberflaeche:
 *
 * - Unteraufgaben tragen kein eigenes Ziel. Sie gehoeren zu ihrer Elternaufgabe,
 *   und als eigenstaendiges VTODO stuenden sie auf dem Server gleichrangig
 *   daneben.
 * - Eine bereits hochgeladene Aufgabe kann ihre Liste nicht mehr wechseln: einen
 *   Umzug zwischen Listen gibt es bewusst nicht. Statt eines toten Dropdowns
 *   steht dort ein Satz, der sagt, dass sie abgeglichen wird - sonst sieht die
 *   Maske aus, als haette man die Wahl vergessen.
 */
export function syncTargetFieldHtml(task: Task | null) {
  if (task?.parent_task_id) return '';

  if (['caldav', 'microsoft_todo'].includes(task?.external_source ?? '')) {
    return `
      <div class="form-group">
        <span class="label">${t('tasks.syncTargetLabel')}</span>
        <p class="form-hint">${t('tasks.syncTargetMirrored')}</p>
      </div>
`;
  }

  return `
      <div class="form-group">
        <label class="label" for="task-sync-target">${t('tasks.syncTargetLabel')}</label>
        <select class="input" id="task-sync-target" name="sync_target">
          <option value="">${t('tasks.syncTargetLocal')}</option>
        </select>
        <small class="form-hint">${t('tasks.syncTargetHint')}</small>
      </div>
`;
}

/**
 * Fuellt das Ziel-Feld aus /tasks/sync-targets.
 *
 * Faellt der Aufruf aus, bleibt die einzige Option "nur lokal" stehen - das ist
 * derselbe Zustand wie ohne eingerichtete Erinnerungsliste und verliert nichts:
 * ein nicht gesetztes Ziel laesst die Aufgabe lokal, so wie bisher jede.
 *
 * Ein gespeichertes, aber nicht mehr angebotenes Ziel wird nachgetragen, damit
 * die Maske nicht "nur lokal" behauptet, waehrend die Aufgabe auf eine Liste
 * wartet. Der persoenliche Standard dagegen wird NICHT nachgetragen: er soll
 * eine neue Aufgabe nicht auf eine Liste richten, die es nicht mehr gibt.
 */
export async function wireSyncTarget(panel: HTMLElement, task: Task | null) {
  const select = panel.querySelector<HTMLSelectElement>('#task-sync-target');
  if (!select) return;

  let lists: any[] = [];
  try {
    const res = await api.get('/tasks/sync-targets');
    const targets = res.data ?? {};
    lists = [
      ...(targets.caldav ?? []).map((list: any) => ({ ...list, provider: 'caldav' })),
      ...(targets.microsoft_todo ?? []).map((list: any) => ({ ...list, provider: 'microsoft_todo' })),
    ];
  } catch (err) {
    console.warn('[Tasks] Sync-Ziele nicht ladbar:', err);
  }

  const taskList = task?.task_list as any;
  const current = taskList?.provider === 'microsoft_todo' && taskList.external_account_id && taskList.external_list_id
    ? `microsoft_todo:${taskList.external_account_id}|${taskList.external_list_id}`
    : taskList?.provider === 'caldav' && taskList.external_account_id && taskList.external_list_url
      ? `caldav:${taskList.external_account_id}|${taskList.external_list_url}`
      : task?.target_caldav_account_id && task?.target_caldav_list_url
        ? `caldav:${task.target_caldav_account_id}|${task.target_caldav_list_url}`
    : '';

  const byAccount = new Map();
  for (const list of lists) {
    const groupName = `${list.provider === 'microsoft_todo' ? 'Microsoft To Do' : 'CalDAV'} · ${list.accountName}`;
    if (!byAccount.has(groupName)) byAccount.set(groupName, []);
    byAccount.get(groupName).push(list);
  }

  for (const [accountName, group] of byAccount) {
    const optgroup = document.createElement('optgroup');
    optgroup.label = accountName;
    for (const list of group) {
      const option = document.createElement('option');
      option.value = list.provider === 'microsoft_todo'
        ? `microsoft_todo:${list.accountId}|${list.listId}`
        : `caldav:${list.accountId}|${list.listUrl}`;
      option.textContent = list.listName || list.listUrl || list.listId;
      optgroup.appendChild(option);
    }
    select.appendChild(optgroup);
  }

  if (current && !Array.from(select.options).some((o) => o.value === current)) {
    const option = document.createElement('option');
    option.value = current;
    option.textContent = t('tasks.syncTargetUnavailable');
    select.appendChild(option);
  }

  const selectedListTarget = task ? null : selectedTaskListSyncTarget();
  const wanted = current || (task
    ? ''
    : selectedListTarget !== null ? selectedListTarget : state.defaultSyncTarget);
  if (wanted && Array.from(select.options).some((o) => o.value === wanted)) {
    select.value = wanted;
  }
}
