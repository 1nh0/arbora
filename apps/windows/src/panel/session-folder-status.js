import { confirmAction } from './feedback.js';
import { importSessionWithPrompt } from '../shared/session-dialogs.js';
import { folderUnavailable } from '../shared/session-folder.js';
import { openSessionStore } from '../shared/session-store.js';

const clashWarning = "If another computer that's still in use shares this folder and this ID, these may be its sessions. Deleting them removes them for that computer too. Import keeps them safe.";

function clashChoice(count, deviceId) {
  const dialog = document.createElement('dialog');
  dialog.className = 'confirmation';
  dialog.setAttribute('aria-label', 'Session folder device ID clash');
  const explanation = document.createElement('p');
  explanation.textContent = `The session folder has ${count} session files with this device's ID (${deviceId}) that weren't saved by this installation of Arbora. Import them to keep them, or delete them.`;
  const form = document.createElement('form');
  form.className = 'confirmation-actions';
  form.method = 'dialog';
  for (const choice of ['Later', 'Delete', 'Import']) {
    const button = document.createElement('button');
    button.textContent = button.value = choice;
    button.autofocus = choice === 'Later';
    if (choice === 'Import') button.className = 'action';
    form.append(button);
  }
  dialog.append(explanation, form);
  document.body.append(dialog);
  return new Promise((resolve) => {
    dialog.addEventListener('close', () => {
      dialog.remove();
      resolve(dialog.returnValue || 'Later');
    }, { once: true });
    dialog.showModal();
  });
}

export async function connectSessionFolder({ header, switcher, showMessage, showSessions }) {
  const sessions = await openSessionStore();
  let deferred = false;
  let checking = false;
  let pendingRetry;
  const bar = document.createElement('div');
  bar.className = 'session-folder-bar';
  bar.hidden = true;
  const status = document.createElement('span');
  status.setAttribute('role', 'status');
  status.textContent = folderUnavailable;
  const fix = document.createElement('a');
  fix.href = chrome.runtime.getURL('src/settings/settings.html#sessions');
  fix.target = '_blank';
  fix.textContent = 'Fix';
  bar.append(status, fix);
  header.append(bar);

  async function scan(retry = true) {
    if (checking) {
      pendingRetry = retry || (pendingRetry ?? false);
      return;
    }
    checking = true;
    try {
      let { sessions: listed, clashes, deviceId, unavailable } = await sessions.checkFolder({ retry });
      bar.hidden = !unavailable;
      showSessions(listed);
      if (!clashes.length || deferred) return;
      const choice = await clashChoice(clashes.length, deviceId);
      if (choice === 'Later') {
        deferred = true;
        return;
      }
      if (choice === 'Delete' && !await confirmAction({
        title: 'Delete session files?',
        text: clashWarning,
        action: 'Delete',
        destructive: true,
      })) return;
      for (const { name, handle } of clashes) {
        const file = await handle.getFile();
        if (choice === 'Import' && !await importSessionWithPrompt(sessions, file)) break;
        await sessions.removeClash(name, { handle, file });
      }
      ({ sessions: listed, unavailable } = await sessions.checkFolder({ retry: false }));
      bar.hidden = !unavailable;
      showSessions(listed);
    } catch (error) {
      showMessage(error.message);
    } finally {
      checking = false;
      if (pendingRetry !== undefined) {
        const retry = pendingRetry;
        pendingRetry = undefined;
        void scan(retry);
      }
    }
  }

  // --D-- FI8 / LT5: check on panel open, when showing Sessions, and on the worker's periodic check.
  switcher.addEventListener('click', () => void scan());
  chrome.runtime.onMessage.addListener((message) => {
    if (['session-folder-checked', 'session-list-changed'].includes(message?.type)) void scan(false);
  });
  void scan();
  return scan;
}
