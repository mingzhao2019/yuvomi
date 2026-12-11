import { api } from '/api.js';
import { t } from '/i18n.js';
import { esc } from '/utils/html.js';
import { safeHexColor } from '/utils/color.js';
import { colorPickerHtml, wireColorPicker } from '/utils/color-picker.js';
import { confirmModal } from '/components/modal.js';
import { createRetryState, settingRowHtml, settingSwitchRowHtml } from '/settings/components.js';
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
  const color = safeHexColor(collection.color, '#8E8E93');
  const nameId = `native-caldav-name-${encodeURIComponent(String(collection.href))}`;
  const colorId = `native-caldav-color-${encodeURIComponent(String(collection.href))}`;
  const card = document.createElement('article');
  card.className = 'settings-card';
  card.dataset.collectionHref = collection.href;
  card.insertAdjacentHTML('beforeend', `
    <div class="settings-card__header">
      <div>
        <h3 class="settings-card__title">${esc(collection.display_name || collection.href)}</h3>
        <p class="settings-card-description">${esc(collection.component)} · ${esc(collection.href)}</p>
      </div>
      <span class="settings-card__status">${esc(String(collection.object_count ?? 0))}</span>
    </div>
    <div class="row-carrier settings-group">
      <label class="form-label" for="${esc(nameId)}">${esc(t('calendar.localCalendarName'))}</label>
      <input class="form-input js-native-caldav-name" id="${esc(nameId)}" value="${esc(collection.display_name || '')}" maxlength="80"${canManage ? '' : ' disabled'}>
      ${isCalendar ? `
        <label class="form-label" id="${esc(`${colorId}-label`)}">${esc(t('calendar.localCalendarColor'))}</label>
        ${colorPickerHtml({
          id: colorId,
          value: color,
          labelledBy: `${colorId}-label`,
          inputClass: 'js-native-caldav-color',
        })}` : ''}
    </div>
    ${canManage ? `
      <div class="settings-form-actions">
        <button type="button" class="btn btn--secondary js-native-caldav-save">${esc(t('common.save'))}</button>
        ${collection.is_default ? '' : `<button type="button" class="btn btn--danger js-native-caldav-delete">${esc(t('common.delete'))}</button>`}
      </div>` : ''}
  `);
  if (isCalendar) {
    wireColorPicker(card);
    if (!canManage) {
      card.querySelectorAll('.color-picker__native, .color-swatch').forEach((control) => {
        control.disabled = true;
        control.setAttribute('aria-disabled', 'true');
      });
    }
  }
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

async function loadCredentials(section, user) {
  const list = section.querySelector('#native-caldav-credentials');
  try {
    const { data } = await api.get('/caldav-server/credentials');
    list.replaceChildren();
    for (const credential of data.filter((row) => Number(row.user_id) === Number(user?.id)
      && !row.revoked_at && (!row.expires_at || row.expires_at > new Date().toISOString()))) {
      const item = document.createElement('li');
      item.className = 'settings-member';
      item.insertAdjacentHTML('beforeend', `
        <div class="settings-member__info">
          <span class="settings-member__name">${esc(credential.name)}</span>
          <span class="settings-member__meta">${esc(credential.username)}</span>
        </div>
        <button type="button" class="btn btn--danger-outline" data-revoke-caldav="${credential.id}">${esc(t('settings.nativeCaldav.revoke'))}</button>
      `);
      list.appendChild(item);
    }
  } catch (error) {
    list.replaceChildren(createRetryState({
      message: loadErrorSentence(error) ?? t('settings.nativeCaldav.loadFailed'),
      onRetry: () => loadCredentials(section, user),
    }));
  }
}

function buildSection(user) {
  const section = document.createElement('section');
  section.className = 'settings-section';
  section.insertAdjacentHTML('beforeend', `
    <h2 class="settings-section__title">${esc(t('settings.nativeCaldav.title'))}</h2>
    <p class="settings-card-description">${esc(t('settings.nativeCaldav.description'))}</p>
    ${user?.role === 'admin' ? '<div id="native-caldav-service" class="row-carrier settings-group" aria-live="polite"></div>' : ''}
    <div class="row-carrier settings-group">
      ${settingRowHtml({
        label: t('settings.nativeCaldav.address'),
        labelFor: 'native-caldav-address',
        stacked: true,
        control: `<input class="form-input" id="native-caldav-address" readonly value="${esc(new URL('/dav/', window.location.origin).href)}">`,
      })}
    </div>
    <h3 class="settings-card__title">${esc(t('settings.nativeCaldav.credentials'))}</h3>
    <p class="form-hint">${esc(t('settings.nativeCaldav.credentialsHint'))}</p>
    <form id="native-caldav-create">
      <div class="row-carrier settings-group">
        ${settingRowHtml({
          label: t('settings.nativeCaldav.clientName'),
          labelFor: 'native-caldav-client-name',
          stacked: true,
          control: '<input class="form-input" id="native-caldav-client-name" name="name" maxlength="80">',
        })}
      </div>
      <div class="settings-form-actions">
        <button type="submit" class="btn btn--primary">${esc(t('settings.nativeCaldav.create'))}</button>
      </div>
      <p class="form-hint" id="native-caldav-create-error" role="alert" hidden></p>
    </form>
    <div id="native-caldav-new-credential" hidden>
      <p class="form-hint">${esc(t('settings.nativeCaldav.passwordOnce'))}</p>
      <div class="row-carrier settings-group">
        ${settingRowHtml({
          label: t('settings.nativeCaldav.username'), labelFor: 'native-caldav-username', stacked: true,
          control: '<input class="form-input" id="native-caldav-username" readonly autocomplete="off">',
        })}
        ${settingRowHtml({
          label: t('settings.nativeCaldav.password'), labelFor: 'native-caldav-password', stacked: true,
          control: '<input class="form-input" id="native-caldav-password" readonly autocomplete="off">',
        })}
      </div>
      <div class="settings-form-actions">
        <button type="button" class="btn btn--secondary" id="native-caldav-hide-password">${esc(t('common.close'))}</button>
      </div>
    </div>
    <ul id="native-caldav-credentials" class="settings-member-list"></ul>
    <h3 class="settings-card__title">${esc(t('settings.nativeCaldav.collections'))}</h3>
    <div id="native-caldav-collections" class="settings-sync-accounts"></div>
  `);
  return section;
}

function bindEvents(section, user) {
  const form = section.querySelector('#native-caldav-create');
  const generated = section.querySelector('#native-caldav-new-credential');
  const clearPassword = () => {
    generated.hidden = true;
    generated.querySelectorAll('input').forEach((input) => { input.value = ''; });
  };
  section.querySelector('#native-caldav-hide-password').addEventListener('click', clearPassword);
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const button = form.querySelector('button[type="submit"]');
    const errorBox = section.querySelector('#native-caldav-create-error');
    button.disabled = true;
    errorBox.hidden = true;
    clearPassword();
    try {
      const name = form.elements.namedItem('name').value.trim();
      const { data } = await api.post('/caldav-server/credentials', { name });
      section.querySelector('#native-caldav-username').value = data.username;
      section.querySelector('#native-caldav-password').value = data.password;
      generated.hidden = false;
      await loadCredentials(section, user);
    } catch (error) {
      errorBox.textContent = errorSentence(error);
      errorBox.hidden = false;
    } finally {
      button.disabled = false;
    }
  });
  section.addEventListener('click', async (event) => {
    const revoke = event.target.closest('[data-revoke-caldav]');
    if (revoke) {
      if (!await confirmModal(t('settings.nativeCaldav.revoke'), {
        danger: true, detail: t('settings.nativeCaldav.revokeHint'),
      })) return;
      revoke.disabled = true;
      try {
        await api.delete(`/caldav-server/credentials/${encodeURIComponent(revoke.dataset.revokeCaldav)}`);
        clearPassword();
        await loadCredentials(section, user);
      } catch (error) {
        showToast(errorSentence(error), 'danger');
        revoke.disabled = false;
      }
      return;
    }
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
  bindEvents(section, user);
  await Promise.all([loadServiceState(section), loadCredentials(section, user), loadCollections(section)]);
}
