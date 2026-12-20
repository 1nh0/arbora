import { chooseAction, confirmAction, setupMessages } from '../panel/feedback.js';
import { drawIcon } from '../panel/icons.js';
import { sessionPassphraseDialog, syncPassphraseDialog } from '../shared/session-dialogs.js';
import { requestSessionDirectoryAccess } from '../shared/session-folder.js';
import { syncRequest, watchSyncStatus } from '../sync/sync-client.js';
import { chooseSyncDirectory, folderNotice, folderUnavailable, validateSyncDirectory } from '../sync/sync-folder.js';
import { openSyncStorage } from '../sync/sync-storage.js';
import { syncTimestamp, updatedSince } from '../sync/sync-presentation.js';

const sectionMarkup = `
  <div class="sync-message sync-notice" data-sync-notice hidden>
    <span role="status"></span>
    <button type="button" class="sync-link" aria-label="Dismiss message">×</button>
  </div>
  <section class="setting">
    <h2>Sync location</h2>
    <div class="control" data-sync-options hidden>
      <span title="Coming soon"><button type="button" class="action sync-location-button" title="Coming soon" data-sync-google disabled>Connect Google Drive</button></span>
      <span title="Coming soon"><button type="button" class="action sync-location-button" title="Coming soon" data-sync-onedrive disabled>Connect OneDrive</button></span>
      <button type="button" class="action sync-location-button" data-sync-pick>Use a sync folder</button>
    </div>
    <p class="sync-muted" data-sync-encryption hidden>Your tabs are encrypted on this device before they're synced.</p>
    <p class="sync-location" data-sync-location hidden></p>
    <p class="sync-muted" data-sync-status hidden></p>
    <button type="button" class="sync-stop" data-sync-stop hidden>Stop using this folder</button>
    <div class="sync-message" data-sync-problem hidden>
      <span data-sync-problem-text role="status"></span>
      <button type="button" class="sync-link" data-sync-fix hidden>Fix</button>
      <button type="button" class="sync-link" data-sync-unlock hidden>Enter passphrase</button>
    </div>
    <p class="sync-message" data-sync-failure role="status" hidden></p>
  </section>
  <section class="setting">
    <h2>This device</h2>
    <div class="control">
      <span>Device name <span data-sync-name></span></span>
      <a class="sync-link" href="#sessions">Change in Sessions</a>
    </div>
    <p>Device ID <span data-sync-id></span></p>
    <p data-sync-filename-row hidden>Sync file name <span data-sync-filename></span></p>
  </section>
  <section class="setting">
    <h2>Manage sync files</h2>
    <div class="control" data-sync-file-actions hidden>
      <button type="button" data-sync-refresh-files>Refresh</button>
      <button type="button" class="sync-remove" data-sync-delete-files disabled>Delete selected</button>
    </div>
    <p class="sync-muted" data-sync-empty>No other devices yet. Connect Arbora on another device to see its tabs here.</p>
    <ul class="sync-devices" data-sync-devices hidden></ul>
  </section>`;

function disconnectDialog() {
  const dialog = document.createElement('dialog');
  dialog.className = 'confirmation';
  dialog.setAttribute('aria-label', 'Stop syncing this device?');
  dialog.innerHTML = `<h2>Stop syncing this device?</h2>
    <form method="dialog">
      <label><input type="checkbox" checked> Also remove this device's tabs from the cloud</label>
      <div class="confirmation-actions">
        <button value="cancel" autofocus>Cancel</button>
        <button value="disconnect" class="action destructive">Disconnect</button>
      </div>
    </form>`;
  document.body.append(dialog);
  return new Promise((resolve) => {
    dialog.addEventListener('close', () => {
      resolve(dialog.returnValue === 'disconnect' ? dialog.querySelector('input').checked : null);
      dialog.remove();
    }, { once: true });
    dialog.showModal();
  });
}

export async function mountSyncFolderSettings(container, { showError, refreshSessions, sessionConfiguration }) {
  container.innerHTML = sectionMarkup;
  const find = (key) => container.querySelector('[data-sync-' + key + ']');
  const showNotice = setupMessages(find('notice'));
  for (const [key, icon] of [['google', 'cloud'], ['onedrive', 'cloud'], ['pick', 'folder']]) {
    const symbol = document.createElement('span');
    drawIcon(symbol, icon);
    find(key).prepend(symbol);
  }
  container.querySelector('a[href="#sessions"]').addEventListener('click', (event) => {
    event.preventDefault();
    const tab = document.querySelector('#sessions-tab');
    history.replaceState(null, '', '#sessions');
    tab.click();
    tab.focus();
  });
  let connectedDirectory;
  let connectionId;
  let resetMessage;
  let refreshVersion = 0;
  let renderedDevices;

  function show(key, text) {
    const element = find(key);
    element.hidden = !text;
    element.textContent = text ?? '';
  }

  function renderDevices(files, id, ownName) {
    const list = find('devices'), bulk = find('delete-files');
    const signature = JSON.stringify([id, files, ownName]);
    if (renderedDevices === signature) {
      for (const time of list.querySelectorAll('time')) time.textContent = updatedSince(time.dateTime);
      return;
    }
    renderedDevices = signature;
    list.replaceChildren();
    list.hidden = !files.length;
    find('empty').hidden = files.some(file => !file.own);
    const selected = new Set();
    const modified = file => file.modified == null ? 'Date unavailable' : new Date(file.modified).toLocaleString();
    async function removeFiles(items) {
      const names = items.map(file => [file.name || file.reason, file.filename, modified(file)].join(' · '));
      const title = items.length === 1 ? 'Remove "' + (items[0].name || items[0].filename) + '" from sync?' :
        'Remove ' + items.length + ' sync files?';
      if (!await confirmAction({title, action:'Remove', destructive:true,
        text: names.join('\n') + '\n\nSynced tabs disappear from other devices. Local tabs and saved sessions stay intact. Connected devices may recreate their files.'})) return;
      try {
        await syncRequest('sync-delete-files', {connectionId:id, files:items.map(({filename, revision, digest}) => ({filename, revision, digest}))});
      } finally { await refresh(); }
    }
    bulk.disabled = true;
    bulk.textContent = 'Delete selected';
    bulk.onclick = () => removeFiles([...selected]).catch(error => showError(error.message));
    for (const file of files) {
      const row = document.createElement('li');
      const icon = document.createElement('span');
      drawIcon(icon, file.platform === 'android' ? 'phone' : 'monitor');
      const label = document.createElement('span');
      const name = document.createElement('strong');
      name.textContent = file.own ? ownName + ' · This device' : file.name || 'Unknown device';
      label.append(name, document.createElement('br'), file.filename);
      const description = document.createElement('span');
      description.className = 'sync-muted';
      description.append(modified(file));
      if (file.modified != null) {
        const time = document.createElement('time');
        time.dateTime = new Date(file.modified).toISOString();
        time.textContent = updatedSince(time.dateTime);
        description.append(' · ', time);
      }
      if (file.reason) description.append(' · ', file.reason);
      row.append(icon, label, description);
      if (!file.own && file.revision && file.digest) {
        const check = document.createElement('input');
        check.type = 'checkbox';
        check.setAttribute('aria-label', 'Select ' + file.filename);
        check.addEventListener('change', () => {
          if (check.checked) selected.add(file); else selected.delete(file);
          bulk.disabled = !selected.size;
          bulk.textContent = selected.size ? 'Delete selected (' + selected.size + ')' : 'Delete selected';
        });
        row.prepend(check);
        const remove = document.createElement('button');
        remove.type = 'button';
        remove.className = 'sync-link sync-remove';
        remove.textContent = 'Remove';
        remove.setAttribute('aria-label', 'Remove ' + (file.name || file.filename));
        remove.onclick = () => removeFiles([file]).catch(error => showError(error.message));
        row.append(remove);
      }
      list.append(row);
    }
  }

  async function refresh() {
    if (container.hidden) return;
    const version = ++refreshVersion;
    const storage = await openSyncStorage();
    try {
      const takeNotice = !document.hidden;
      const state = await syncRequest('sync-status', { takeNotice });
      const { deviceName, deviceId } = await sessionConfiguration();
      const connection = state.connected ? await storage.connection() : null;
      const directory = connection?.location.directory;
      const needsAccess = directory && await directory.queryPermission({ mode: 'readwrite' }) !== 'granted';
      if (version !== refreshVersion) return;
      connectedDirectory = directory;
      connectionId = state.connectionId;
      resetMessage = state.reset;
      find('options').hidden = state.connected;
      find('encryption').hidden = state.connected;
      find('stop').hidden = !state.connected;
      const unavailable = state.unavailable || needsAccess;
      find('fix').hidden = !unavailable;
      find('unlock').hidden = !resetMessage;
      find('problem').hidden = !unavailable && !resetMessage;
      find('problem-text').textContent = unavailable ? folderUnavailable : resetMessage ?? '';
      // --D-- YS1/SG2-1: the directory handle exposes its selected folder name.
      show('location', directory?.name);
      show('status', state.connected ? `Last upload: ${syncTimestamp(state.lastUpload)} · Last check: ${syncTimestamp(state.lastCheck)}` : '');
      find('name').textContent = deviceName;
      find('id').textContent = deviceId;
      const differentFilename = state.filename && state.filename !== deviceId + '.arbora';
      find('filename-row').hidden = !differentFilename;
      find('filename').textContent = differentFilename ? state.filename : '';
      find('file-actions').hidden = !connection || unavailable;
      if (connection && !unavailable) {
        let inventory;
        try { inventory = await syncRequest('sync-list-files'); }
        catch (error) {
          if (version !== refreshVersion) return;
          renderDevices([], null, deviceName);
          find('empty').hidden = true;
          throw error;
        }
        if (version !== refreshVersion) return;
        renderDevices(inventory?.files ?? [], inventory?.connectionId, deviceName);
      } else renderDevices([], null, deviceName);
      if (state.notice && takeNotice) showNotice(state.notice);
      if (!state.connected) find('notice').hidden = true;
      show('failure', state.failure && `${new Date(state.failure.time).toLocaleString()} · ${state.failure.reason}`);
    } finally {
      storage.close();
    }
  }

  function bind(button, action) {
    button.addEventListener('click', async () => {
      showError('');
      try {
        await action();
        await refresh();
      } catch (error) {
        if (error.name !== 'AbortError') showError(error.message);
      }
    });
  }

  bind(find('refresh-files'), () => syncRequest('sync-recheck'));
  bind(find('pick'), async () => {
    const directory = await chooseSyncDirectory();
    await validateSyncDirectory(directory, (await sessionConfiguration()).directory);
    if (!await chooseAction({ title: 'Use a sync folder', text: folderNotice,
      choices: [{ label: 'OK', value: 'ok', kind: 'action' }] })) return;
    const storage = await openSyncStorage();
    const id = crypto.randomUUID();
    try {
      await storage.stage(id, { kind: 'folder', directory });
      const connect = (values) => syncRequest('sync-connect', { id, values });
      const { needs } = await connect();
      if (needs === 'setup') {
        await sessionPassphraseDialog({
          setup: async (_, values) => {
            const result = await connect({ ...values, mode: 'setup' });
            if (result.needs) throw new Error('Another device has set up sync. Choose the folder again to join.');
          },
        }, null, 'setup');
      } else if (needs === 'join') {
        await syncPassphraseDialog('Enter the passphrase you use on your other devices.', (passphrase) =>
          connect({ mode: 'join', passphrase }));
      }
      await refreshSessions();
    } finally {
      try {
        await storage.unstage(id);
      } finally {
        storage.close();
      }
    }
  });
  bind(find('fix'), async () => {
    if (connectedDirectory && await requestSessionDirectoryAccess(connectedDirectory) === 'granted') {
      await syncRequest('sync-recheck');
    }
  });
  bind(find('unlock'), async () => {
    if (resetMessage) {
      await syncPassphraseDialog(resetMessage, (passphrase) => syncRequest('sync-unlock', { passphrase }));
      await refreshSessions();
    }
  });
  bind(find('stop'), async () => {
    const id = connectionId;
    const remove = await disconnectDialog();
    if (remove !== null) await syncRequest('sync-disconnect', { remove, connectionId: id });
  });
  const refreshStatus = () => { void refresh().catch((error) => showError(error.message)); };
  watchSyncStatus(refreshStatus);
  document.addEventListener('visibilitychange', refreshStatus);
  document.querySelector('#sync-tab').addEventListener('settings-tab-selected', refreshStatus);
  await refresh();
  if (location.hash === '#sync-folder-unlock') {
    container.scrollIntoView();
    if (!find('unlock').hidden) find('unlock').click();
  } else if (location.hash === '#sync-folder') container.scrollIntoView();
}
