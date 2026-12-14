import { confirmAction } from '../panel/feedback.js';
import { oldCopiesNote } from '../shared/session-crypto.js';
import { deviceNameDialog, importSessionWithPrompt, sessionPassphraseDialog } from '../shared/session-dialogs.js';
import { chooseSessionDirectory, requestSessionDirectoryAccess } from '../shared/session-folder.js';
import { openSessionStore, sessionFolderAlarm } from '../shared/session-store.js';
import { createSettingsBackup, restoreSettingsBackup } from '../shared/settings-backup.js';
import { syncRequest } from '../sync/sync-client.js';
import { validateSyncDirectory } from '../sync/sync-folder.js';
import { openSyncStorage, withSyncConnectionLock } from '../sync/sync-storage.js';

const settingsMarkup = `
  <section class="setting">
    <h2>Session folder</h2>
    <output data-folder></output>
    <div class="control">
      <button type="button" class="action" data-choose>Choose folder</button>
      <button type="button" class="action" data-reconnect hidden>Restore folder access</button>
    </div>
    <p>Uninstalling Arbora keeps the files in this folder. Safety copies kept inside Arbora before a folder is set are lost.</p>
  </section>
  <section class="setting" data-passphrase hidden>
    <h2>Passphrase</h2>
    <div class="control">
      <button type="button" class="action" data-change>Change passphrase</button>
      <button type="button" class="action" data-forgot>Set a new passphrase</button>
    </div>
    <p data-old-copies hidden></p>
    <button type="button" class="action destructive" data-reset>Reset encryption</button>
  </section>
  <section class="setting">
    <h2>This device</h2>
    <label>Device name <input type="text" data-device-name required></label>
    <p>Device ID <output data-device-id></output></p>
  </section>
  <section class="setting">
    <h2>Import session</h2>
    <input type="file" accept=".arbora" data-import-file hidden>
    <button type="button" class="action" data-import>Import session</button>
  </section>
  <section class="setting">
    <h2>Settings backup</h2>
    <div class="control">
      <button type="button" class="action" data-download>Download settings backup</button>
      <button type="button" class="action" data-restore>Restore settings backup</button>
    </div>
    <input type="file" accept=".json,application/json" data-backup-file hidden>
  </section>`;

// Mounted by Settings → Sessions. File controls use an extension page to keep
// the user's gesture for the picker and the permission prompt.
export async function mountSessionSettings(container, showError, sessions = null) {
  const live = !sessions;
  sessions ??= await openSessionStore();
  function rotatePassphrase(method, request, values) {
    return withSyncConnectionLock(async () => {
      const storage = await openSyncStorage();
      try {
        if (await storage.connection()) return await syncRequest(request, { values });
        return await sessions[method](values);
      } finally {
        storage.close();
      }
    });
  }
  const passphrases = live ? {
    changePassphrase: (values) => rotatePassphrase('changePassphrase', 'sync-change-passphrase', values),
    resetEncryption: (values) => rotatePassphrase('resetEncryption', 'sync-reset-encryption', values),
  } : sessions;
  container.innerHTML = settingsMarkup;
  const find = (attribute) => container.querySelector('[data-' + attribute + ']');
  const name = find('device-name');
  const imported = find('import-file');
  const backup = find('backup-file');
  const oldCopies = find('old-copies');
  let configuration;

  async function refresh() {
    configuration = await sessions.configuration();
    find('folder').value = configuration.directory?.name ?? 'No folder chosen';
    find('device-id').value = configuration.deviceId;
    name.value = configuration.deviceName;
    find('passphrase').hidden = !configuration.configured;
    find('reconnect').hidden = !configuration.directory ||
      await configuration.directory.queryPermission({ mode: 'readwrite' }) === 'granted';
    find('import').disabled = !configuration.configured;
  }

  async function folderChanged() {
    if (!await chrome.alarms.get(sessionFolderAlarm)) {
      await chrome.alarms.create(sessionFolderAlarm, { periodInMinutes: 3 });
    }
    await chrome.runtime.sendMessage({ type: 'session-folder-checked' }).catch(() => {});
    await chrome.runtime.sendMessage({ type: 'session-folder-changed' }).catch(() => {});
  }

  function listen(element, event, action) {
    element.addEventListener(event, async () => {
      showError('');
      try {
        await action();
      } catch (error) {
        if (error.name !== 'AbortError') showError(error.message);
      }
    });
  }

  listen(find('choose'), 'click', async () => {
    const directory = await chooseSessionDirectory();
    if (live) {
      const storage = await openSyncStorage();
      try {
        const connection = await storage.connection();
        if (connection) await validateSyncDirectory(connection.location.directory, directory);
      } finally {
        storage.close();
      }
    }
    if (configuration.configured) await sessions.setDirectory(directory);
    else if (!await sessionPassphraseDialog(sessions, directory, 'setup', name.value)) return;
    await refresh();
    await folderChanged();
  });
  listen(find('reconnect'), 'click', async () => {
    if (await requestSessionDirectoryAccess(configuration.directory) === 'granted') {
      await sessions.checkFolder();
      await refresh();
      await folderChanged();
    }
  });
  for (const [button, mode] of [['change', 'change'], ['forgot', 'forgotten']]) {
    listen(find(button), 'click', async () => {
      if (await sessionPassphraseDialog(passphrases, configuration.directory, mode)) {
        oldCopies.textContent = oldCopiesNote;
        oldCopies.hidden = false;
      }
    });
  }
  listen(find('reset'), 'click', async () => {
    if (await confirmAction({
      title: 'Reset encryption?',
      text: 'Arbora makes a new key. Your other devices will each ask for the new passphrase before they can sync again.',
      action: 'Reset encryption',
      destructive: true,
    }) && await sessionPassphraseDialog(passphrases, configuration.directory, 'reset')) {
      oldCopies.textContent = oldCopiesNote;
      oldCopies.hidden = false;
    }
  });
  async function setDeviceName(value) {
    await sessions.setDeviceName(value);
    if (live) await chrome.runtime.sendMessage({ type: 'sync-device-changed' }).catch(() => {});
  }
  listen(name, 'change', () => setDeviceName(name.value));
  find('import').addEventListener('click', () => imported.click());
  listen(imported, 'change', async () => {
    const [file] = imported.files;
    imported.value = '';
    if (file && await importSessionWithPrompt(sessions, file)) await folderChanged();
  });
  listen(find('download'), 'click', async () => {
    const text = await createSettingsBackup(sessions);
    const url = URL.createObjectURL(new Blob([text], { type: 'application/json' }));
    const download = document.createElement('a');
    download.href = url;
    download.download = 'arbora-settings.json';
    download.click();
    setTimeout(() => URL.revokeObjectURL(url), 30_000);
  });
  find('restore').addEventListener('click', () => backup.click());
  listen(backup, 'change', async () => {
    const [file] = backup.files;
    backup.value = '';
    if (file && await restoreSettingsBackup(await file.text(), sessions, () => confirmAction({
      title: 'Restore settings backup?',
      text: 'The backup will replace your current settings.',
      action: 'Restore',
    }))) await refresh();
  });
  await refresh();
  document.querySelector('#sessions-tab')?.addEventListener('settings-tab-selected', () =>
    refresh().catch((error) => showError(error.message)));
  const url = new URL(location.href);
  if (url.searchParams.has('install')) {
    url.searchParams.delete('install');
    history.replaceState(null, '', url);
    if (await deviceNameDialog({ setDeviceName }, configuration)) await refresh();
  }
  return { refresh, configuration: sessions.configuration };
}
