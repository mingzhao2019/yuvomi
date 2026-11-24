import { api } from '/api.js';
import { t } from '/i18n.js';
import { esc } from '/utils/html.js';
import { safeHexColor } from '/utils/color.js';
import { confirmModal } from '/components/modal.js';
import { createRetryState } from '/settings/components.js';
import { errorSentence, loadErrorSentence } from '/utils/friendly-error.js';

function showToast(message, tone = 'default') {
  window.yuvomi?.showToast(message, tone);
}

function collectionPath(href) {
  return `/caldav-server/collections/${encodeURIComponent(String(href))}`;
}

function collectionCard(collection) {
  const canManage = collection.can_manage === true;
  const isCalendar = collection.component === 'VEVENT';
  const color = safeHexColor(collection.color, '#8E8E93');
  const card = document.createElement('article');
  card.className = 'settings-card';
  card.dataset.collectionHref = collection.href;
  card.innerHTML = `
    <div class="settings-card__header">
      <div>
        <h3 class="settings-card__title">${esc(collection.display_name || collection.href)}</h3>
        <p class="settings-card-description">${esc(collection.component)} · ${esc(collection.href)}</p>
      </div>
      <span class="settings-card__status">${esc(String(collection.object_count ?? 0))}</span>
    </div>
    <div class="row-carrier settings-group">
      <label class="form-label" for="native-caldav-name-${esc(collection.href)}">${esc(t('calendar.localCalendarName'))}</label>
      <input class="form-input js-native-caldav-name" id="native-caldav-name-${esc(collection.href)}" value="${esc(collection.display_name || '')}" maxlength="80"${canManage ? '' : ' disabled'}>
      ${isCalendar ? `
        <label class="form-label" for="native-caldav-color-${esc(collection.href)}">${esc(t('calendar.localCalendarColor'))}</label>
        <input class="form-input js-native-caldav-color" id="native-caldav-color-${esc(collection.href)}" type="color" value="${esc(color)}"${canManage ? '' : ' disabled'}>` : ''}
    </div>
    ${canManage ? `
      <div class="settings-form-actions">
        <button type="button" class="btn btn--secondary js-native-caldav-save">${esc(t('common.save'))}</button>
        ${collection.is_default ? '' : `<button type="button" class="btn btn--danger js-native-caldav-delete">${esc(t('common.delete'))}</button>`}
      </div>` : ''}
  `;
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
      empty.textContent = t('settings.caldavEmptyState');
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

function buildSection() {
  const section = document.createElement('section');
  section.className = 'settings-section';
  section.innerHTML = `
    <h2 class="settings-section__title">${esc(t('settings.caldavTitle'))}</h2>
    <p class="settings-card-description">${esc(t('settings.caldavDescription'))}</p>
    <div id="native-caldav-collections" class="settings-sync-accounts"></div>
  `;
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
      if (!await confirmModal(t('common.delete'), { danger: true, confirmLabel: t('common.delete') })) return;
      remove.disabled = true;
      try {
        await api.delete(collectionPath(href));
        showToast(t('calendar.localCalendarDeleted'), 'success');
        await loadCollections(section);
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
      await loadCollections(section);
    } catch (error) {
      showToast(errorSentence(error), 'danger');
      save.disabled = false;
    }
  });
}

export async function render(container) {
  const section = buildSection();
  container.replaceChildren(section);
  bindEvents(section);
  await loadCollections(section);
}
