import { api } from '/api.js';
import { t } from '/i18n.js';
import { esc } from '/utils/html.js';
import { safeHexColor } from '/utils/color.js';
import { colorPickerHtml, wireColorPicker } from '/utils/color-picker.js';
import { confirmModal } from '/components/modal.js';
import { createDisclosure, createRetryState, createStatusSummary, settingRowHtml, settingSwitchRowHtml } from '/settings/components.js';
import { errorSentence, loadErrorSentence } from '/utils/friendly-error.js';
import { reloadAfterSave } from '/utils/reload-after-save.js';

function showToast(message, tone = 'default') {
  window.yuvomi?.showToast(message, tone);
}

function collectionPath(href) {
  return `/caldav-server/collections/${encodeURIComponent(String(href))}`;
}

function collectionCard(collection) {
  const canManage = collection.can_manage === true;
  const isCalendar = collection.component === 'VEVENT';
  const isAddressbook = collection.component === 'VCARD';
  const name = collection.display_name || collection.href;
  const status = t(isAddressbook ? (collection.object_count === 1 ? 'contacts.countOne' : 'contacts.countMany')
    : isCalendar ? 'calendar.localCalendarEventCount' : 'tasks.tagUsageCount', {
    count: collection.object_count ?? 0,
  });
  if (!canManage) {
    const card = createStatusSummary({ title: name, status });
    card.dataset.collectionHref = collection.href;
    return card;
  }
  const color = safeHexColor(collection.color, '#8E8E93');
  const nameId = `native-caldav-name-${encodeURIComponent(String(collection.href))}`;
  const colorId = `native-caldav-color-${encodeURIComponent(String(collection.href))}`;
  const editor = document.createElement('div');
  editor.insertAdjacentHTML('beforeend', `
    <div class="row-carrier settings-group">
      ${settingRowHtml({
        label: t('common.nameLabel'),
        labelFor: nameId,
        control: `<input class="form-input js-native-caldav-name" id="${esc(nameId)}" value="${esc(name)}" maxlength="80">`,
      })}
      ${isCalendar ? settingRowHtml({
        label: t('calendar.localCalendarColor'),
        labelId: `${colorId}-label`,
        stacked: true,
        control: colorPickerHtml({
          id: colorId,
          value: color,
          labelledBy: `${colorId}-label`,
          inputClass: 'js-native-caldav-color',
        }),
      }) : ''}
    </div>
    <div class="settings-form-actions">
      <button type="button" class="btn btn--secondary js-native-caldav-save">${esc(t('common.save'))}</button>
      ${collection.is_default ? '' : `<button type="button" class="btn btn--danger js-native-caldav-delete">${esc(t('common.delete'))}</button>`}
    </div>
  `);
  const card = createDisclosure({
    id: `native-caldav-${encodeURIComponent(String(collection.href))}`,
    summary: `${name} · ${status}`,
    content: editor,
  });
  card.dataset.collectionHref = collection.href;
  if (isCalendar) wireColorPicker(card);
  return card;
}

async function loadCollections(section) {
  const list = section.querySelector('#native-caldav-collections');
  if (!list) return;
  list.replaceChildren();
  try {
    const response = await api.get('/caldav-server/collections');
    const collections = Array.isArray(response.data) ? response.data : [];
    if (!collections.length) {
      const empty = document.createElement('p');
      empty.className = 'form-hint';
      empty.textContent = t('shopping.noLists');
      list.appendChild(empty);
      return;
    }
    collections.forEach((collection) => list.appendChild(collectionCard(collection)));
    window.lucide?.createIcons({ el: list });
  } catch (error) {
    list.appendChild(createRetryState({
      message: loadErrorSentence(error) ?? t('settings.caldavConnectionFailed'),
      onRetry: () => loadCollections(section),
    }));
  }
}

function serviceStateHtml(state) {
  const status = !state.enabled ? 'disabled' : state.ready ? 'ready' : 'notReady';
  return settingSwitchRowHtml({
    label: t('settings.nativeCaldav.enable'),
    checked: state.enabled,
    description: t(`settings.nativeCaldav.${status}`),
    descriptionId: 'native-caldav-status',
    attrs: { id: 'native-caldav-enable' },
  });
}

async function loadServiceState(section) {
  const host = section.querySelector('#native-caldav-service');
  if (!host) return;
  try {
    const { data } = await api.get('/caldav-server/settings');
    host.replaceChildren();
    host.insertAdjacentHTML('beforeend', serviceStateHtml(data));
    const input = host.querySelector('#native-caldav-enable');
    input.addEventListener('change', async () => {
      const enabled = input.checked;
      input.disabled = true;
      const status = host.querySelector('#native-caldav-status');
      status.textContent = t('settings.nativeCaldav.applying');
      try {
        const { data: updated } = await api.patch('/caldav-server/settings', { enabled });
        input.checked = updated.enabled;
        status.textContent = t(`settings.nativeCaldav.${updated.ready ? 'ready' : 'disabled'}`);
      } catch (error) {
        input.checked = !enabled;
        status.textContent = errorSentence(error);
      } finally {
        input.disabled = false;
      }
    });
  } catch (error) {
    host.replaceChildren(createRetryState({
      message: loadErrorSentence(error) ?? t('settings.nativeCaldav.loadFailed'),
      onRetry: () => loadServiceState(section),
    }));
  }
}

function buildSection(user) {
  const section = document.createElement('section');
  section.className = 'settings-section';
  section.insertAdjacentHTML('beforeend', `
    <p class="settings-card-description">${esc(t('settings.nativeCaldav.description'))}</p>
    <p class="form-hint">${esc(t('settings.nativeCaldav.backupHint'))}</p>
    ${user?.role === 'admin' ? '<div id="native-caldav-service" class="row-carrier settings-group" aria-live="polite"></div>' : ''}
    <div class="row-carrier settings-group">
      ${settingRowHtml({
        label: t('settings.nativeCaldav.address'),
        labelFor: 'native-caldav-address',
        stacked: true,
        control: `<input class="form-input" id="native-caldav-address" readonly value="${esc(new URL('/dav/', window.location.origin).href)}">`,
      })}
      ${settingRowHtml({
        label: t('settings.nativeCaldav.username'), labelFor: 'native-caldav-username', stacked: true,
        control: `<input class="form-input" id="native-caldav-username" readonly value="${esc(user?.username || '')}" autocomplete="off">`,
      })}
    </div>
    <p class="form-hint">${esc(t('settings.nativeCaldav.credentialsHint'))}</p>
    <h3 class="settings-card__title">${esc(t('settings.nativeCaldav.collections'))}</h3>
    <div id="native-caldav-collections" class="settings-sync-accounts"></div>
  `);
  return section;
}

function bindEvents(section) {
  section.addEventListener('click', async (event) => {
    const card = event.target.closest('[data-collection-href]');
    if (!card) return;
    const href = card.dataset.collectionHref;
    const save = event.target.closest('.js-native-caldav-save');
    const remove = event.target.closest('.js-native-caldav-delete');
    if (!save && !remove) return;

    if (remove) {
      if (!await confirmModal(t('common.delete'), {
        danger: true,
        confirmLabel: t('common.delete'),
        detail: t('settings.caldavCollectionDeleteDetail'),
      })) return;
      remove.disabled = true;
      try {
        await api.delete(collectionPath(href));
        showToast(t('calendar.localCalendarDeleted'), 'success');
        await reloadAfterSave(() => loadCollections(section));
      } catch (error) {
        showToast(errorSentence(error), 'danger');
        remove.disabled = false;
      }
      return;
    }

    const name = card.querySelector('.js-native-caldav-name')?.value.trim() || '';
    const color = card.querySelector('.js-native-caldav-color')?.value;
    const body = { display_name: name };
    if (color) body.color = color;
    save.disabled = true;
    try {
      await api.patch(collectionPath(href), body);
      showToast(t('calendar.localCalendarSaved'), 'success');
      await reloadAfterSave(() => loadCollections(section));
    } catch (error) {
      showToast(errorSentence(error), 'danger');
      save.disabled = false;
    }
  });
}

export async function render(container, { user } = {}) {
  const section = buildSection(user);
  container.replaceChildren(section);
  bindEvents(section);
  await Promise.all([loadServiceState(section), loadCollections(section)]);
}
