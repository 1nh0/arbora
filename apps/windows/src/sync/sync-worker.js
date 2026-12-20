import { openSessionStore } from '../shared/session-store.js';
import { createSyncEngine } from './sync-engine.js';
import { openSyncFolder, SyncLocationUnavailable, validateSyncDirectory } from './sync-folder.js';
import { openSyncStorage, withSyncConnectionLock } from './sync-storage.js';
import { checkAlarm, checkPeriod, uploadAlarm } from './sync-timing.js';

const ignore = () => {};

export function startSync(snapshot) {
  const panels = new Map();
  let panelQueue = Promise.resolve();
  let uploadTimer;
  let scheduledUpload;

  async function schedule(due) {
    if (due === scheduledUpload && (due === null || uploadTimer !== undefined)) return;
    scheduledUpload = due;
    clearTimeout(uploadTimer);
    uploadTimer = undefined;
    if (due === null) {
      await chrome.alarms.clear(uploadAlarm);
      return;
    }
    const delay = Math.max(0, due - Date.now());
    // --D-- YU1/YLT2: the timer handles the 10-second settle time while the
    // worker is awake. The one-shot alarm can wake a stopped worker.
    await chrome.alarms.create(uploadAlarm, { when: Math.max(due, Date.now() + 30_000) });
    uploadTimer = setTimeout(runUpload, delay);
  }

  function runUpload() {
    clearTimeout(uploadTimer);
    uploadTimer = undefined;
    void engine.upload().catch(ignore);
  }

  function notify() {
    void chrome.runtime.sendMessage({ type: 'sync-status-changed' }).catch(ignore);
  }

  const engine = createSyncEngine({
    openStorage: openSyncStorage, openSessions: openSessionStore, openLocation: openSyncFolder,
    snapshot, schedule, notify, unavailable: (error) => error instanceof SyncLocationUnavailable,
    validateLocation: ({ directory }, sessions) => validateSyncDirectory(directory, sessions),
  });

  async function setCheckAlarm() {
    const period = checkPeriod(panels);
    if (period === null) await chrome.alarms.clear(checkAlarm);
    else if ((await chrome.alarms.get(checkAlarm))?.periodInMinutes !== period) {
      await chrome.alarms.create(checkAlarm, { periodInMinutes: period });
    }
  }

  function managePanels(action) {
    const next = panelQueue.then(action);
    panelQueue = next.catch(ignore);
    return next;
  }

  chrome.alarms.onAlarm.addListener(({ name }) => {
    if (name === uploadAlarm) runUpload();
    if (name === checkAlarm && panels.size) void engine.check().catch(ignore);
  });
  void engine.prepare().catch(ignore);

  const actions = {
    'sync-status': ({ takeNotice }) => engine.view({ devices: 'summary', takeNotice: takeNotice === true }),
    'sync-connect': async ({ id, values }) => {
      const result = await withSyncConnectionLock(() => engine.connect(id, values));
      if (result.connected && panels.size) void engine.check().catch(ignore);
      return result;
    },
    'sync-disconnect': ({ remove, connectionId }) =>
      withSyncConnectionLock(() => engine.disconnect(remove === true, connectionId)),
    'sync-remove-device': ({ filename, connectionId }) =>
      withSyncConnectionLock(() => engine.removeDevice(filename, connectionId)),
    'sync-unlock': async ({ passphrase }) => {
      await engine.enterPassphrase(passphrase);
      if (panels.size) void engine.check().catch(ignore);
    },
    'sync-list-files': () => engine.listFiles(),
    'sync-delete-files': ({ connectionId, files }) => withSyncConnectionLock(() => engine.deleteFiles(connectionId, files)),
    'sync-recheck': () => engine.check(),
    'sync-change-passphrase': ({ values }) => engine.rotate('changePassphrase', values),
    'sync-reset-encryption': ({ values }) => engine.rotate('resetEncryption', values),
  };
  chrome.runtime.onMessage.addListener((message, sender, reply) => {
    if (!message || !Object.hasOwn(actions, message.type)) return;
    const allowed = !sender.tab?.incognito && (
      sender.url?.startsWith(chrome.runtime.getURL('src/settings/settings.html'))
    );
    if (!allowed) {
      reply({ ok: false, error: 'This action is unavailable.' });
      return;
    }
    Promise.resolve().then(() => actions[message.type](message))
      .then((value) => reply({ ok: true, value }), (error) => reply({ ok: false, error: error.message }));
    return true;
  });

  return {
    changed: (options) => { void engine.changed(options).catch(ignore); },
    async panelOpened(port, id) {
      return managePanels(async () => {
        const key = 'sync-panel:' + id;
        const current = (await chrome.storage.session.get(key))[key];
        panels.set(port, current?.visible === true);
        await setCheckAlarm();
        // The tree port reconnects after an idle worker stops. That is the same
        // open panel, so its interval continues without an extra folder check.
        if (!current) {
          await chrome.storage.session.set({ [key]: { visible: false } });
          void engine.check().catch(ignore);
        }
      });
    },
    panelClosed(port, id) {
      void managePanels(async () => {
        if (!panels.delete(port)) return;
        await chrome.storage.session.remove('sync-panel:' + id);
        await setCheckAlarm();
      }).catch(ignore);
    },
    async panelRequest(port, id, action) {
      await panelQueue;
      if (!panels.has(port)) throw new Error('This action is unavailable.');
      // S3 can read the ciphertext cache, signal an expanded section becoming
      // visible, or request a Refresh through the existing normal-panel port.
      if (action.type === 'sync-devices') return engine.view({ devices: true });
      if (action.type === 'sync-status') return engine.view({ takeNotice: action.takeNotice === true });
      if (action.type === 'sync-refresh') return engine.check();
      if (action.type === 'sync-visibility') {
        return managePanels(async () => {
          if (!panels.has(port)) return;
          const visible = action.visible === true;
          const expanded = visible && !panels.get(port);
          panels.set(port, visible);
          await chrome.storage.session.set({ ['sync-panel:' + id]: { visible } });
          await setCheckAlarm();
          if (expanded) await engine.check();
        });
      }
    },
  };
}
