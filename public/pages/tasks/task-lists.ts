/**
 * Task-List-Navigation and its local filtering state.
 *
 * Task Lists are a permanent navigation scope, not another filter chip. The
 * page keeps the catalog in state because switching between lists must not
 * re-query /tasks, and the selected scope must survive a route visit.
 */

import { api } from '/api.js';
import { getLocale, t } from '/i18n.js';
import { esc } from '/utils/html.js';
import { confirmModal, refocusAfterRender } from '/components/modal.js';
import { mountLoadError } from '/utils/empty-state.js';
import { errorSentence } from '/utils/friendly-error.js';
import { refresh as refreshReminders } from '/reminders.js';
import { makeSortable } from '/utils/sortable.js';
import { taskHooks, state } from './state.ts';
import type { Task, TaskList, TaskListOrder } from './types.ts';

export const TASK_LIST_SOURCE_SCOPE_PREFIX = 'source:';
export const ACTIVE_TASK_LIST_KEY = 'yuvomi:activeTaskList';
export const TASK_LIST_SIDEBAR_WIDTH_KEY = 'yuvomi:taskListSidebarWidth';
export const TASK_LIST_SIDEBAR_MIN = 208;
export const TASK_LIST_SIDEBAR_MAX = 420;
export const TASK_LIST_DEFAULT_SOURCE_ORDER = ['local', 'microsoft_todo', 'caldav'];

let taskListSortables: any[] = [];
const taskListOrderRuns = new Map<string, {
  again: boolean;
  rollback: TaskListOrder;
  readOrder: () => Array<string | number>;
  extraPayload: Record<string, unknown>;
}>();

function array(value: unknown) {
  return Array.isArray(value) ? value : [];
}

export function normalizeTaskListOrder(order: any = {}): TaskListOrder {
  const sources = [...new Set(array(order?.sources).map(String).filter(Boolean))];
  const lists: Record<string, number[]> = {};
  const alphabetical: Record<string, number[]> = {};
  for (const [provider, ids] of Object.entries(order?.lists ?? {})) {
    if (!Array.isArray(ids)) continue;
    lists[provider] = [...new Set(ids.map(Number).filter((id) => Number.isSafeInteger(id) && id > 0))];
  }
  for (const [provider, ids] of Object.entries(order?.alphabetical ?? {})) {
    if (!Array.isArray(ids)) continue;
    alphabetical[provider] = [...new Set(ids.map(Number).filter((id) => Number.isSafeInteger(id) && id > 0))];
  }
  return { sources, lists, alphabetical };
}

export function restoreActiveTaskList() {
  try {
    const saved = localStorage.getItem(ACTIVE_TASK_LIST_KEY);
    if (saved) state.activeTaskListId = saved;
  } catch { /* storage may be unavailable in private browsing */ }
}

function persistActiveTaskList() {
  try { localStorage.setItem(ACTIVE_TASK_LIST_KEY, String(state.activeTaskListId)); } catch {}
}

function taskListAccountKey(list: TaskList) {
  return list?.external_account_id != null
    ? `id:${list.external_account_id}`
    : list?.account_name ? `name:${list.account_name}` : null;
}

function taskListProviderAccountCount(provider: string | null | undefined) {
  if (!provider || provider === 'local') return 0;
  return new Set(
    state.taskLists.filter((list) => list.provider === provider)
      .map(taskListAccountKey).filter(Boolean),
  ).size;
}

export function taskListLabel(list: TaskList | null | undefined) {
  if (!list) return t('tasks.taskListLocal');
  const name = list.name || t('tasks.taskListLocal');
  return list.account_name && taskListProviderAccountCount(list.provider) > 1
    ? `${list.account_name} · ${name}` : name;
}

export function taskListSourceLabel(provider: string) {
  if (provider === 'local') return t('tasks.taskListLocal');
  if (provider === 'caldav') {
    const names = [...new Set(state.taskLists.filter((list) => list.provider === provider)
      .map((list) => list.account_name?.trim()).filter(Boolean))];
    return names.length ? names.join(' / ') : 'CalDAV';
  }
  if (provider === 'microsoft_todo') return 'Microsoft To Do';
  return provider || t('tasks.taskListLabel');
}

export function taskListForTask(task: Task | null | undefined): TaskList | null {
  if (task?.task_list) return task.task_list as TaskList;
  if (task?.task_list_id == null) return null;
  return state.taskLists.find((list) => Number(list.id) === Number(task.task_list_id)) ?? null;
}

export function taskListMatches(task: Task) {
  const scope = String(state.activeTaskListId);
  if (scope === 'all') return true;
  if (scope === 'local') return task.task_list_id == null;
  if (scope.startsWith(TASK_LIST_SOURCE_SCOPE_PREFIX)) {
    const provider = scope.slice(TASK_LIST_SOURCE_SCOPE_PREFIX.length);
    if (provider === 'local') {
      return task.task_list_id == null || taskListForTask(task)?.provider === 'local';
    }
    return taskListForTask(task)?.provider === provider;
  }
  return task.task_list_id != null && String(task.task_list_id) === scope;
}

/** The concrete selected list is the natural default for a new task. */
export function selectedTaskListSyncTarget() {
  const scope = String(state.activeTaskListId);
  if (scope === 'all') return null;
  if (scope === 'local') return '';
  if (scope.startsWith(TASK_LIST_SOURCE_SCOPE_PREFIX)) return null;
  const list = state.taskLists.find((entry) => entry.id != null && String(entry.id) === scope);
  if (!list || list.external_account_id == null) return null;
  if (list.provider === 'microsoft_todo' && Number(list.enabled) === 0) return '';
  if (list.provider === 'microsoft_todo' && list.external_list_id) {
    return `microsoft_todo:${list.external_account_id}|${list.external_list_id}`;
  }
  if (list.provider === 'caldav' && list.external_list_url) {
    return `caldav:${list.external_account_id}|${list.external_list_url}`;
  }
  return null;
}

export function taskListAlphabeticalKey(value: unknown) {
  const normalized = String(value ?? '').normalize('NFKC').trim();
  const withoutDecoration = normalized.replace(/^[^\p{L}\p{N}]+/u, '').trim();
  return withoutDecoration || normalized;
}

export function taskListNameComparator(locale = getLocale()) {
  const collator = new Intl.Collator(locale, {
    sensitivity: 'base', numeric: true, ignorePunctuation: true,
  });
  return (a: TaskList, b: TaskList) =>
    collator.compare(taskListAlphabeticalKey(a?.name), taskListAlphabeticalKey(b?.name))
    || collator.compare(String(a?.name || ''), String(b?.name || ''))
    || collator.compare(String(a?.account_name || ''), String(b?.account_name || ''))
    || String(a?.id).localeCompare(String(b?.id));
}

export function taskListSourceGroups() {
  const local = state.taskLists.find((list) => list.id == null);
  const byProvider = new Map<string, TaskList[]>([
    ['local', [{
      id: 'local', compatibility: true,
      name: local?.name || t('tasks.taskListLocal'), provider: 'local',
      account_name: null, sync_enabled: 0, task_count: local?.task_count ?? 0,
    }]],
  ]);

  for (const rawList of state.taskLists) {
    if (rawList.id == null) continue;
    // Empty, disconnected Microsoft lists are catalog records, not useful
    // navigation targets until they contain a task or are selected.
    if (rawList.provider === 'microsoft_todo'
        && Number(rawList.enabled) !== 1 && Number(rawList.task_count) === 0) continue;
    const provider = String(rawList.provider || 'unknown');
    if (!byProvider.has(provider)) byProvider.set(provider, []);
    byProvider.get(provider)!.push({ ...rawList, id: String(rawList.id) });
  }

  const preferred = [...new Set([
    ...(state.taskListOrder?.sources ?? []),
    ...TASK_LIST_DEFAULT_SOURCE_ORDER,
  ])];
  const sourceRank = (provider: string) => {
    const rank = preferred.indexOf(provider);
    return rank < 0 ? preferred.length : rank;
  };
  const compare = taskListNameComparator();
  const orderLists = (provider: string, lists: TaskList[]) => {
    if (Object.prototype.hasOwnProperty.call(state.taskListOrder?.alphabetical ?? {}, provider)) {
      return lists.slice().sort(compare);
    }
    const preferredIds = state.taskListOrder?.lists?.[provider] ?? [];
    const ranks = new Map(preferredIds.map((id, index) => [String(id), index]));
    return lists.slice().sort((a, b) =>
      (ranks.get(String(a.id)) ?? ranks.size) - (ranks.get(String(b.id)) ?? ranks.size)
      || compare(a, b));
  };

  const groups: Array<{ key: string; provider: string; name: string; lists: TaskList[] }> = [
    { key: 'all', provider: 'all', name: t('common.all'), lists: [] },
  ];
  for (const provider of [...byProvider.keys()].sort((a, b) =>
    sourceRank(a) - sourceRank(b) || a.localeCompare(b))) {
    groups.push({
      key: provider, provider, name: taskListSourceLabel(provider),
      lists: orderLists(provider, byProvider.get(provider)!),
    });
  }
  return groups;
}

function taskListSourceKeyForScope(scope = state.activeTaskListId) {
  const value = String(scope);
  if (value === 'all' || value === 'local') return value;
  if (value.startsWith(TASK_LIST_SOURCE_SCOPE_PREFIX)) return value.slice(TASK_LIST_SOURCE_SCOPE_PREFIX.length);
  return state.taskLists.find((list) => list.id != null && String(list.id) === value)?.provider || 'all';
}

function normalizeActiveTaskList() {
  const scope = String(state.activeTaskListId);
  if (scope === 'all' || scope === 'local') return;
  if (scope.startsWith(TASK_LIST_SOURCE_SCOPE_PREFIX)) {
    const source = scope.slice(TASK_LIST_SOURCE_SCOPE_PREFIX.length);
    if (taskListSourceGroups().some((group) => group.key === source && group.lists.length)) return;
  } else if (state.taskLists.some((list) => list.id != null && String(list.id) === scope)) {
    return;
  }
  state.activeTaskListId = 'all';
  persistActiveTaskList();
}

function isConcreteTaskList(item: TaskList | null | undefined) {
  return item?.id != null && item.compatibility !== true;
}

function taskListCanManage(item: TaskList) {
  if (!isConcreteTaskList(item)) return false;
  if (item.provider !== 'local' || item.created_by == null) return true;
  return state.isAdmin || Number(item.created_by) === Number(state.currentUserId);
}

function taskListIsDisconnected(item: TaskList) {
  return Number(item.sync_enabled) === 0;
}

function taskListOptionLabel(item: TaskList) {
  return isConcreteTaskList(item) && taskListIsDisconnected(item)
    ? `${taskListLabel(item)} · ${t('tasks.taskListSyncDisabled')}` : taskListLabel(item);
}

function makeTaskListDeleteButton(item: TaskList, container: HTMLElement) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'task-list-nav__delete';
  button.setAttribute('aria-label', `${t('tasks.taskListDelete')}: ${taskListLabel(item)}`);
  button.title = taskListIsDisconnected(item) ? t('tasks.taskListDelete') : t('tasks.taskListSyncRequired');
  button.disabled = !taskListIsDisconnected(item);
  button.insertAdjacentHTML('beforeend', '<i data-lucide="trash-2" class="icon-sm" aria-hidden="true"></i>');
  button.addEventListener('click', (event) => {
    event.preventDefault(); event.stopPropagation(); handleDeleteTaskList(item, container);
  });
  return button;
}

export function makeTaskListResetButton(provider: string, container: HTMLElement) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'task-list-nav__reset';
  button.title = t('tasks.taskListResetToSource');
  button.setAttribute('aria-label', `${button.title}: ${taskListSourceLabel(provider)}`);
  button.insertAdjacentHTML('beforeend', '<i data-lucide="rotate-ccw" class="icon-sm" aria-hidden="true"></i>');
  button.addEventListener('click', (event) => {
    event.preventDefault(); event.stopPropagation();
    activateTaskListScope(`${TASK_LIST_SOURCE_SCOPE_PREFIX}${provider}`, container);
  });
  return button;
}

function cloneTaskListOrder(order: TaskListOrder = state.taskListOrder): TaskListOrder {
  return {
    sources: [...(order?.sources ?? [])],
    lists: Object.fromEntries(
      Object.entries(order?.lists ?? {}).map(([provider, ids]) => [provider, [...ids]]),
    ),
    alphabetical: Object.fromEntries(
      Object.entries(order?.alphabetical ?? {}).map(([provider, ids]) => [provider, [...ids]]),
    ),
  };
}

function setTaskListOrder(scope: string, order: Array<string | number>) {
  if (scope === 'sources') {
    state.taskListOrder.sources = [...new Set(order.map(String))];
    return;
  }
  state.taskListOrder.lists[scope] = [...new Set(order.map(Number))]
    .filter((id) => Number.isSafeInteger(id) && id > 0);
}

function taskListOrderKey(scope: string) {
  return scope === 'sources' ? 'sources' : `lists:${scope}`;
}

function restoreTaskListOrderScope(scope: string, order: TaskListOrder) {
  if (scope === 'sources') {
    state.taskListOrder.sources = [...(order?.sources ?? [])];
    return;
  }
  if (Object.prototype.hasOwnProperty.call(order?.lists ?? {}, scope)) {
    state.taskListOrder.lists[scope] = [...order.lists[scope]];
  } else {
    delete state.taskListOrder.lists[scope];
  }
  if (Object.prototype.hasOwnProperty.call(order?.alphabetical ?? {}, scope)) {
    state.taskListOrder.alphabetical[scope] = [...order.alphabetical[scope]];
  } else {
    delete state.taskListOrder.alphabetical[scope];
  }
}

/** Send one order at a time; a quick second move is folded into the next run. */
function persistTaskListOrder(
  container: HTMLElement,
  scope: string,
  readOrder: () => Array<string | number>,
  rollbackOrder = cloneTaskListOrder(),
  extraPayload: Record<string, unknown> = {},
) {
  const key = taskListOrderKey(scope);
  const running = taskListOrderRuns.get(key);
  if (running) {
    running.again = true;
    running.readOrder = readOrder;
    running.extraPayload = extraPayload;
    return;
  }

  const run = { again: false, rollback: rollbackOrder, readOrder, extraPayload };
  taskListOrderRuns.set(key, run);
  (async () => {
    try {
      do {
        run.again = false;
        const order = run.readOrder();
        setTaskListOrder(scope, order);
        const data = await api.patch('/tasks/lists/reorder', {
          provider: scope === 'sources' ? 'sources' : scope,
          order,
          ...run.extraPayload,
        });
        if (data?.data && !run.again) {
          const saved = normalizeTaskListOrder(data.data);
          if (scope === 'sources') state.taskListOrder.sources = saved.sources;
          else {
            state.taskListOrder.lists[scope] = saved.lists[scope] ?? [];
            if (Object.prototype.hasOwnProperty.call(saved.alphabetical, scope)) {
              state.taskListOrder.alphabetical[scope] = saved.alphabetical[scope];
            } else {
              delete state.taskListOrder.alphabetical[scope];
            }
          }
        }
      } while (run.again);
    } catch (error) {
      restoreTaskListOrderScope(scope, run.rollback);
      renderTaskLists(container);
      window.yuvomi?.showToast?.(errorSentence(error, 'tasks.taskListOrderSaveError'), 'danger');
    } finally {
      taskListOrderRuns.delete(key);
    }
  })();
}

function destroyTaskListSortables() {
  taskListSortables.forEach((sortable) => {
    try { sortable.destroy(); } catch { /* the old DOM may already be gone */ }
  });
  taskListSortables = [];
}

function taskListOrderElements(parent: Element | null, selector: string) {
  return [...(parent?.children ?? [])].filter((element) => (element as Element).matches(selector)) as HTMLElement[];
}

function taskListOrderFromElements(parent: Element | null, selector: string, attribute: string) {
  return taskListOrderElements(parent, selector)
    .map((element) => element.dataset[attribute])
    .filter((value): value is string => value != null);
}

function announceTaskListMove(container: HTMLElement, element: HTMLElement | null, position: number, total: number) {
  const live = container.querySelector<HTMLElement>('#task-list-reorder-announce');
  if (!live || !element) return;
  const name = element.dataset.taskSource
    ? element.querySelector('.task-list-nav__label')?.textContent?.trim()
    : taskListLabel(state.taskLists.find((list) => String(list.id) === String(element.dataset.taskListId)));
  live.textContent = t('tasks.taskListReorderAnnounce', {
    name: name || t('tasks.taskListLabel'), position, total,
  });
}

function disableTaskListAlphabeticalMode(provider: string, container: HTMLElement) {
  if (!Object.prototype.hasOwnProperty.call(state.taskListOrder?.alphabetical ?? {}, provider)) return;
  delete state.taskListOrder.alphabetical[provider];
  container.querySelectorAll<HTMLElement>('.task-list-nav__sort').forEach((button) => {
    if (button.dataset.taskListProvider !== provider) return;
    button.classList.remove('task-list-nav__sort--active');
    button.setAttribute('aria-pressed', 'false');
    button.title = t('tasks.taskListSortAlphabetical');
    button.setAttribute('aria-label', `${button.title}: ${taskListSourceLabel(provider)}`);
  });
}

function makeTaskListDragHandle(name: string, kind: string, provider = '') {
  const handle = document.createElement('span');
  handle.className = 'task-list-nav__drag-handle';
  handle.dataset.reorderKind = kind;
  if (provider) handle.dataset.taskListProvider = provider;
  handle.tabIndex = 0;
  handle.setAttribute('role', 'button');
  handle.setAttribute('aria-label', t('tasks.taskListReorderHandle', { name }));
  handle.title = t('tasks.taskListReorderHint');
  handle.insertAdjacentHTML('beforeend', '<i data-lucide="grip-vertical" class="icon-sm" aria-hidden="true"></i>');
  handle.addEventListener('click', (event) => event.stopPropagation());
  return handle;
}

function makeTaskListSortButton(group: { key: string; name: string; lists: TaskList[] }, container: HTMLElement) {
  const button = document.createElement('button');
  button.type = 'button';
  const active = Object.prototype.hasOwnProperty.call(state.taskListOrder?.alphabetical ?? {}, group.key);
  button.className = `task-list-nav__sort${active ? ' task-list-nav__sort--active' : ''}`;
  button.dataset.taskListProvider = group.key;
  button.title = t(active ? 'tasks.taskListSortAlphabeticalDisable' : 'tasks.taskListSortAlphabetical');
  button.setAttribute('aria-label', `${button.title}: ${group.name}`);
  button.setAttribute('aria-pressed', String(active));
  button.insertAdjacentHTML('beforeend', '<i data-lucide="arrow-down-a-z" class="icon-sm" aria-hidden="true"></i>');
  button.addEventListener('click', (event) => {
    event.preventDefault(); event.stopPropagation();
    sortTaskListGroup(group, container);
  });
  return button;
}

function sortTaskListGroup(group: { key: string; name: string; lists: TaskList[] }, container: HTMLElement) {
  if (!group || group.key === 'local') return;
  const rollback = cloneTaskListOrder();
  const alphabetical = Object.prototype.hasOwnProperty.call(state.taskListOrder?.alphabetical ?? {}, group.key);
  const visibleOrder = group.lists.filter(isConcreteTaskList).map((item) => Number(item.id));
  let order: number[];
  let extraPayload: Record<string, unknown>;
  if (alphabetical) {
    const savedManual = state.taskListOrder.alphabetical[group.key] ?? [];
    const visibleIds = new Set(visibleOrder);
    order = [
      ...savedManual.filter((id) => visibleIds.has(Number(id))).map(Number),
      ...visibleOrder.filter((id) => !savedManual.some((savedId) => Number(savedId) === id)),
    ];
    delete state.taskListOrder.alphabetical[group.key];
    extraPayload = { alphabetical: false };
  } else {
    order = group.lists.slice().sort(taskListNameComparator())
      .filter(isConcreteTaskList).map((item) => Number(item.id));
    state.taskListOrder.alphabetical[group.key] = visibleOrder;
    extraPayload = { alphabetical: true, manualOrder: visibleOrder };
  }
  setTaskListOrder(group.key, order);
  renderTaskLists(container);
  persistTaskListOrder(container, group.key, () => state.taskListOrder.lists[group.key], rollback, extraPayload);
  window.yuvomi?.showToast?.(t(alphabetical ? 'tasks.taskListSortAlphabeticalOff' : 'tasks.taskListSortAlphabeticalOn'), 'success');
}

function moveTaskListElement(element: HTMLElement | null, delta: number, container: HTMLElement) {
  if (!element) return;
  const isSource = element.dataset.reorderKind === 'source';
  const isGroup = element.classList.contains('task-list-nav__group');
  const selector = isSource
    ? (isGroup
      ? '.task-list-nav__group[data-task-source]:not([data-task-source="all"])'
      : '.task-list-nav__menu-row[data-task-source]:not([data-task-source="all"])')
    : (element.classList.contains('task-list-nav__item-row')
      ? '.task-list-nav__item-row[data-task-list-id]'
      : '.task-list-nav__menu-row[data-task-list-id][data-sortable="true"]');
  const siblings = taskListOrderElements(element.parentElement, selector);
  const index = siblings.indexOf(element);
  const targetIndex = index + delta;
  if (index < 0 || targetIndex < 0 || targetIndex >= siblings.length) return;
  if (delta < 0) element.parentElement?.insertBefore(element, siblings[targetIndex]);
  else element.parentElement?.insertBefore(element, siblings[targetIndex].nextSibling);
  const scope = isSource ? 'sources' : element.dataset.taskListProvider;
  const attribute = isSource ? 'taskSource' : 'taskListId';
  const readOrder = () => taskListOrderFromElements(element.parentElement, selector, attribute)
    .map((value) => isSource ? value : Number(value));
  const rollback = cloneTaskListOrder();
  if (!isSource && scope) disableTaskListAlphabeticalMode(scope, container);
  announceTaskListMove(container, element, taskListOrderElements(element.parentElement, selector).indexOf(element) + 1, siblings.length);
  element.querySelector<HTMLElement>('.task-list-nav__drag-handle')?.focus();
  if (scope) persistTaskListOrder(container, scope, readOrder, rollback);
}

function activateTaskListScope(scope: string | number, container: HTMLElement) {
  const next = String(scope);
  if (next === String(state.activeTaskListId)) return;
  state.activeTaskListId = next;
  persistActiveTaskList();
  state.selectedTaskIds.clear();
  renderTaskLists(container);
  taskHooks.renderTaskList?.(container);
  taskHooks.updateBulkActionsBar?.(container);
}

function activateTaskListSource(source: { key: string; lists: TaskList[] }, container: HTMLElement) {
  if (source.key === 'all') return activateTaskListScope('all', container);
  if (source.lists.length) activateTaskListScope(`${TASK_LIST_SOURCE_SCOPE_PREFIX}${source.key}`, container);
}

function appendTaskListNavButton(parent: HTMLElement, item: any, container: HTMLElement, source = false, draggable = false) {
  const button = document.createElement('button');
  button.type = 'button';
  const scope = source ? (item.key === 'all' ? 'all' : `${TASK_LIST_SOURCE_SCOPE_PREFIX}${item.key}`) : String(item.id);
  const active = String(state.activeTaskListId) === scope;
  button.className = `${source ? 'task-list-nav__source' : 'task-list-nav__item'}${active ? (source ? ' task-list-nav__source--active' : ' task-list-nav__item--active') : ''}`;
  button.setAttribute('aria-pressed', String(active));
  button.setAttribute('aria-label', source ? item.name : taskListLabel(item));
  if (source) button.dataset.taskSource = item.key;
  else button.dataset.taskListId = String(item.id);
  const icon = source
    ? (item.key === 'all' ? 'inbox' : item.key === 'local' ? 'hard-drive' : item.key === 'microsoft_todo' ? 'list-checks' : 'cloud')
    : 'list';
  button.insertAdjacentHTML('beforeend', `<i data-lucide="${icon}" class="task-list-nav__icon" aria-hidden="true"></i><span class="task-list-nav__text"><span class="task-list-nav__label">${esc(taskListLabel(item))}</span>${!source && taskListIsDisconnected(item) && isConcreteTaskList(item) ? `<span class="task-list-nav__status">${t('tasks.taskListSyncDisabled')}</span>` : ''}</span>`);
  button.addEventListener('click', () => source ? activateTaskListSource(item, container) : activateTaskListScope(item.id, container));
  if (source) {
    parent.appendChild(button);
    if (draggable) parent.appendChild(makeTaskListDragHandle(item.name, 'source'));
    return;
  }
  const row = document.createElement('div');
  row.className = 'task-list-nav__item-row';
  row.dataset.taskListId = String(item.id);
  row.dataset.taskListProvider = String(item.provider ?? '');
  row.appendChild(button);
  if (draggable && isConcreteTaskList(item)) row.appendChild(makeTaskListDragHandle(taskListLabel(item), 'list', String(item.provider ?? '')));
  if (taskListCanManage(item)) row.appendChild(makeTaskListDeleteButton(item, container));
  parent.appendChild(row);
}

function renderMobileTaskListNav(parent: HTMLElement, groups: ReturnType<typeof taskListSourceGroups>, container: HTMLElement) {
  const mobile = document.createElement('div');
  mobile.className = 'task-list-nav__mobile';
  const source = document.createElement('select');
  source.className = 'form-input task-list-mobile-select';
  source.id = 'task-source-mobile-select';
  source.setAttribute('aria-label', t('tasks.taskSourceLabel'));
  source.insertAdjacentHTML('beforeend', groups.map((group) => `<option value="${esc(group.key)}"${taskListSourceKeyForScope() === group.key ? ' selected' : ''}>${esc(group.name)}</option>`).join(''));
  source.addEventListener('change', () => {
    const group = groups.find((entry) => entry.key === source.value);
    if (group) activateTaskListSource(group, container);
  });
  const list = document.createElement('select');
  list.className = 'form-input task-list-mobile-select';
  list.id = 'task-list-mobile-select';
  list.setAttribute('aria-label', t('tasks.taskListShortLabel'));
  const group = groups.find((entry) => entry.key === taskListSourceKeyForScope());
  list.disabled = !group || group.key === 'all';
  const resetProvider = group?.key && group.key !== 'all' && group.lists.some((item) => String(item.id) === String(state.activeTaskListId))
    ? group.key : '';
  list.insertAdjacentHTML('beforeend', group?.lists.map((item) => `<option value="${esc(item.id)}"${String(state.activeTaskListId) === String(item.id) ? ' selected' : ''}>${esc(taskListOptionLabel(item))}</option>`).join('') || `<option value="">${t('tasks.taskListSelect')}</option>`);
  list.addEventListener('change', () => { if (list.value) activateTaskListScope(list.value, container); });
  mobile.append(source, list);
  if (resetProvider) mobile.appendChild(makeTaskListResetButton(resetProvider, container));
  parent.appendChild(mobile);
}

/** Render the two-level desktop navigation and the mobile selectors. */
export function renderTaskLists(container: HTMLElement) {
  const nav = container.querySelector<HTMLElement>('#task-lists-nav');
  if (!nav) return;
  destroyTaskListSortables();
  nav.replaceChildren();
  if (state.taskListsError) {
    mountLoadError(nav, {
      title: t('tasks.taskListLabel'), error: state.taskListsError,
      retryLabel: t('common.retry'),
      onRetry: async () => {
        try { await loadTaskLists(container); } catch { return; }
        taskHooks.renderTaskList?.(container);
      },
    });
    return;
  }
  normalizeActiveTaskList();
  const title = document.createElement('h2');
  title.className = 'task-lists-sidebar__title';
  title.id = 'task-lists-title';
  title.textContent = t('tasks.taskSourceLabel');
  const desktop = document.createElement('div');
  desktop.className = 'task-list-nav__desktop';
  const groups = taskListSourceGroups();
  const draggableSourceCount = groups.filter((group) => group.key !== 'all').length;
  const activeScope = String(state.activeTaskListId);
  const focusedSource = activeScope === 'all' ? 'all' : taskListSourceKeyForScope(activeScope);
  for (const group of groups) {
    const groupEl = document.createElement('div');
    groupEl.className = 'task-list-nav__group';
    groupEl.dataset.taskSource = group.key;
    groupEl.dataset.reorderKind = 'source';
    const sourceRow = document.createElement('div');
    sourceRow.className = 'task-list-nav__source-row';
    appendTaskListNavButton(sourceRow, group, container, true, group.key !== 'all' && draggableSourceCount > 1);
    if (group.key !== 'all' && group.lists.filter(isConcreteTaskList).length > 1) {
      sourceRow.appendChild(makeTaskListSortButton(group, container));
    }
    groupEl.appendChild(sourceRow);
    const showChildren = group.lists.length > 0 && (focusedSource === 'all' || focusedSource === group.key);
    if (showChildren) {
      const children = document.createElement('div');
      children.className = 'task-list-nav__children';
      children.dataset.taskListProvider = group.key;
      for (const item of group.lists) appendTaskListNavButton(children, item, container, false, isConcreteTaskList(item));
      groupEl.appendChild(children);
    }
    desktop.appendChild(groupEl);
  }
  const live = document.createElement('div');
  live.className = 'sr-only';
  live.id = 'task-list-reorder-announce';
  live.setAttribute('role', 'status');
  live.setAttribute('aria-live', 'polite');
  nav.append(title, desktop, live);
  renderMobileTaskListNav(nav, groups, container);
  if (window.lucide) window.lucide.createIcons({ el: nav });
  wireTaskListReorder(container);
}

function wireTaskListReorder(container: HTMLElement) {
  const nav = container.querySelector<HTMLElement>('#task-lists-nav');
  if (!nav) return;
  const desktop = nav.querySelector<HTMLElement>('.task-list-nav__desktop');
  if (desktop) {
    makeSortable(desktop, {
      handle: '.task-list-nav__drag-handle',
      draggable: '.task-list-nav__group[data-task-source]:not([data-task-source="all"])',
      onEnd: (event: any) => {
        const element = event?.item as HTMLElement | undefined;
        const selector = '.task-list-nav__group[data-task-source]:not([data-task-source="all"])';
        const siblings = taskListOrderElements(desktop, selector);
        const rollback = cloneTaskListOrder();
        announceTaskListMove(container, element ?? null, siblings.indexOf(element as HTMLElement) + 1, siblings.length);
        persistTaskListOrder(container, 'sources', () => taskListOrderFromElements(desktop, selector, 'taskSource'), rollback);
      },
    }).then((sortable: any) => {
      if (sortable && desktop.isConnected) taskListSortables.push(sortable);
      else sortable?.destroy?.();
    }).catch(() => {});

    desktop.querySelectorAll<HTMLElement>('.task-list-nav__children[data-task-list-provider]').forEach((children) => {
      const provider = children.dataset.taskListProvider;
      if (!provider) return;
      const selector = '.task-list-nav__item-row[data-task-list-id]';
      makeSortable(children, {
        handle: '.task-list-nav__drag-handle',
        draggable: selector,
        onEnd: (event: any) => {
          const element = event?.item as HTMLElement | undefined;
          const siblings = taskListOrderElements(children, selector);
          const rollback = cloneTaskListOrder();
          disableTaskListAlphabeticalMode(provider, container);
          announceTaskListMove(container, element ?? null, siblings.indexOf(element as HTMLElement) + 1, siblings.length);
          persistTaskListOrder(container, provider, () => taskListOrderFromElements(children, selector, 'taskListId').map(Number), rollback);
        },
      }).then((sortable: any) => {
        if (sortable && children.isConnected) taskListSortables.push(sortable);
        else sortable?.destroy?.();
      }).catch(() => {});
    });
  }

  if (nav.dataset.reorderWired === 'true') return;
  nav.dataset.reorderWired = 'true';
  nav.addEventListener('keydown', (event) => {
    if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
    const handle = (event.target as HTMLElement | null)?.closest?.('.task-list-nav__drag-handle') as HTMLElement | null;
    if (!handle || !nav.contains(handle)) return;
    event.preventDefault();
    const element = handle.dataset.reorderKind === 'source'
      ? handle.closest<HTMLElement>('.task-list-nav__group[data-task-source], .task-list-nav__menu-row[data-task-source]')
      : handle.closest<HTMLElement>('.task-list-nav__item-row[data-task-list-id], .task-list-nav__menu-row[data-task-list-id]');
    moveTaskListElement(element, event.key === 'ArrowUp' ? -1 : 1, container);
  });
}

export async function loadTaskLists(container: HTMLElement | null) {
  try {
    const data = await api.get('/tasks/lists');
    state.taskLists = data.data ?? [];
    state.taskListOrder = normalizeTaskListOrder(data.order);
    state.taskListsError = null;
    if (container) renderTaskLists(container);
    return data;
  } catch (error) {
    state.taskListsError = error;
    if (container) renderTaskLists(container);
    throw error;
  }
}

export async function handleDeleteTaskList(item: TaskList, container: HTMLElement) {
  if (!taskListCanManage(item)) return;
  if (!taskListIsDisconnected(item)) {
    window.yuvomi?.showToast?.(t('tasks.taskListSyncRequired'), 'warning');
    return;
  }
  const ok = await confirmModal(t('tasks.taskListDeleteConfirm', { name: taskListLabel(item) }), {
    confirmLabel: t('common.delete'), danger: true, detail: t('tasks.taskListDeleteDetail'),
  });
  if (!ok) return;
  const wasActive = String(state.activeTaskListId) === String(item.id);
  try {
    await api.delete(`/tasks/lists/${encodeURIComponent(String(item.id))}`);
    state.taskLists = state.taskLists.filter((list) => String(list.id) !== String(item.id));
    if (wasActive) { state.activeTaskListId = 'all'; persistActiveTaskList(); }
    state.selectedTaskIds.clear();
    renderTaskLists(container);
    await loadTaskLists(container).catch(() => {});
    const refresh = taskHooks.loadTasks?.(container);
    if (refresh) await refresh.catch(() => {});
    refocusAfterRender();
    refreshReminders();
    window.yuvomi?.showToast?.(t('tasks.taskListDeleted'), 'success');
  } catch (error) {
    window.yuvomi?.showToast?.(errorSentence(error, 'tasks.taskListDeleteError'), 'danger');
  }
}

export function taskListSidebarWidthFromDrag(startWidth: number, startClientX: number, currentClientX: number) {
  return Math.max(TASK_LIST_SIDEBAR_MIN, Math.min(TASK_LIST_SIDEBAR_MAX, Math.round(startWidth + currentClientX - startClientX)));
}

export function wireTaskListResizer(container: HTMLElement) {
  const layout = container.querySelector<HTMLElement>('.tasks-layout');
  const resizer = container.querySelector<HTMLElement>('#task-list-resizer');
  if (!layout || !resizer || resizer.dataset.wired === 'true') return;
  resizer.dataset.wired = 'true';
  let saved = 288;
  try { saved = Number(localStorage.getItem(TASK_LIST_SIDEBAR_WIDTH_KEY)) || saved; } catch {}
  const setWidth = (width: number, persist = false) => {
    const next = Math.max(TASK_LIST_SIDEBAR_MIN, Math.min(TASK_LIST_SIDEBAR_MAX, Math.round(width)));
    layout.style.setProperty('--task-list-sidebar-width', `${next}px`);
    resizer.setAttribute('aria-valuenow', String(next));
    if (persist) try { localStorage.setItem(TASK_LIST_SIDEBAR_WIDTH_KEY, String(next)); } catch {}
  };
  setWidth(saved);
  let startX = 0; let startWidth = saved; let dragging = false;
  const stop = () => {
    if (!dragging) return;
    dragging = false;
    document.body.classList.remove('task-list-resizing');
    const current = parseFloat(getComputedStyle(layout).getPropertyValue('--task-list-sidebar-width')) || startWidth;
    setWidth(current, true);
  };
  resizer.addEventListener('pointerdown', (event: any) => {
    if (event.button !== 0) return; event.preventDefault(); dragging = true; startX = event.clientX; startWidth = parseFloat(getComputedStyle(layout).getPropertyValue('--task-list-sidebar-width')) || saved; document.body.classList.add('task-list-resizing'); resizer.setPointerCapture?.(event.pointerId);
  });
  resizer.addEventListener('pointermove', (event: any) => { if (dragging) setWidth(taskListSidebarWidthFromDrag(startWidth, startX, event.clientX)); });
  resizer.addEventListener('pointerup', stop); resizer.addEventListener('pointercancel', stop);
  resizer.addEventListener('keydown', (event: KeyboardEvent) => {
    const current = parseFloat(getComputedStyle(layout).getPropertyValue('--task-list-sidebar-width')) || saved;
    if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') { event.preventDefault(); setWidth(current + (event.key === 'ArrowRight' ? 16 : -16), true); }
    if (event.key === 'Home' || event.key === 'End') { event.preventDefault(); setWidth(event.key === 'End' ? TASK_LIST_SIDEBAR_MAX : TASK_LIST_SIDEBAR_MIN, true); }
  });
}
