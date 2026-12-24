'use strict';

import { windowTitles } from '../shared/live-model.js';
import { openLiveState } from '../shared/live-state.js';
import { countClosedTabs, expireClosedGroups } from '../shared/closed-history.js';
import { watchPreferences } from '../shared/settings-preferences.js';
import { readTreeIcons } from '../shared/tree-icons.js';
import { openSessionStore, sessionFolderAlarm } from '../shared/session-store.js';
import { liveStateFromDocument, matchTreeIcons, recoveryNoticeKey } from '../shared/session-recovery.js';
import { createSessionAutosave, dailyCopyAlarm } from './session-autosave.js';
import { startReciprocity } from './reciprocity.js';
import { connectTreePanels } from './tree-panel-service.js';
import { openPrivateState } from './private-state.js';
import { createPageZoom } from './page-zoom.js';
import { startSync } from '../sync/sync-worker.js';
import { timing } from './timing.js';
import { sessionFromMessage } from './vivaldi-session-import.js';

createPageZoom(chrome);

// Debug timing log (measurement build, timing.js): each finished run is written to the session folder,
// subfolder "arbora-debug" (Settings → Sessions shows where the session folder is).
timing.setWriter(async (files) => {
  const sessions = await openSessionStore();
  try {
    const { directory } = await sessions.configuration();
    if (!directory) throw new Error('no session folder is set (Settings → Sessions)');
    if (await directory.queryPermission({ mode: 'readwrite' }) !== 'granted') throw new Error('no permission for the session folder');
    const folder = await directory.getDirectoryHandle('arbora-debug', { create: true });
    for (const [name, text] of files) {
      const writable = await (await folder.getFileHandle(name, { create: true })).createWritable();
      await writable.write(text);
      await writable.close();
    }
  } finally {
    sessions.close();
  }
});

// EC2: if the live state can't be read, start from the Current file or the newest safety copy.
let restoredFrom = null;
async function recoverLiveState() {
  const sessions = await openSessionStore();
  try {
    const document = await sessions.recoveryDocument();
    if (!document) return null;
    const state = liveStateFromDocument(document, await matchTreeIcons(document.icons));
    restoredFrom = document.info.modified;
    return state;
  } finally {
    sessions.close();
  }
}

export const liveState = openLiveState(() => {
  chrome.runtime.sendMessage({ type: 'live-state-saved' }).catch(() => {});
  // SS2: the Current file follows every saved change.
  void autosave.scheduleCurrent();
  sync.changed();
}, recoverLiveState);
liveState.catch(() => console.error('Arbora could not load its live state.'));
liveState.then(() => restoredFrom && chrome.storage.local.set({ [recoveryNoticeKey]: restoredFrom })).catch(() => {});

// SS4: use the state as loaded even if the browser delivers its startup event later.
const startupSnapshot = liveState.then((live) => live.snapshot());
startupSnapshot.catch(() => {});
let startupCopy;
const currentReady = liveState.then(() => reciprocity.snapshot());
currentReady.catch(() => {});
const autosave = createSessionAutosave(liveState, { currentReady, snapshot:()=>reciprocity.snapshot() });
const sync = startSync(() => reciprocity.snapshot());

// The worker is the only writer of the live state (src/shared/live-state.js). Browser windows and tabs are
// mapped to it by reciprocity.js, and every change goes through its one queue.
export const reciprocity = startReciprocity(chrome, liveState, {
  beforeStartupMatch: () => startupCopy,
  publish: (snapshot, reveal) => treePanels.publish(false, snapshot, reveal),
});
export const privateReciprocity = startReciprocity(chrome, openPrivateState(chrome.storage.session), {
  incognito: true,
  publish: (snapshot, reveal) => treePanels.publish(true, snapshot, reveal),
});

let closedDays = null;
const retentionAlarm = 'closed-retention';
const reportRetentionError = () => console.error('Arbora could not apply its Closed retention setting.');

async function expireClosedHistory() {
  const live = await liveState;
  const { groups } = live.snapshot().closed;
  const kept = expireClosedGroups(groups, closedDays);
  if (kept !== groups) await reciprocity.edit((draft) => { draft.closed.groups = expireClosedGroups(draft.closed.groups, closedDays); });
}

const retentionReady = watchPreferences(async (values, keys) => {
  if (!keys.includes('closedDays')) return;
  closedDays = values.closedDays;
  try {
    if (closedDays === null) {
      await chrome.alarms.clear(retentionAlarm);
    } else {
      // Recreate the alarm on startup if Chromium did not preserve it.
      if (!await chrome.alarms.get(retentionAlarm) && closedDays !== null) {
        await chrome.alarms.create(retentionAlarm, { periodInMinutes: 60 });
      }
      await expireClosedHistory();
    }
  } catch {
    reportRetentionError();
  }
});
retentionReady.catch(reportRetentionError);
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === retentionAlarm) retentionReady.then(expireClosedHistory).catch(reportRetentionError);
  if (alarm.name === sessionFolderAlarm) void checkSessionFolder().catch(() => {});
  if (alarm.name === dailyCopyAlarm) void autosave.safetyCopy();
});

async function checkSessionFolder(options) {
  const sessions = await openSessionStore();
  try {
    await sessions.checkFolder(options);
    await chrome.runtime.sendMessage({ type: 'session-folder-checked' }).catch(() => {});
  } finally {
    sessions.close();
  }
}

async function ensureSessionFolderAlarm() {
  const sessions = await openSessionStore();
  try {
    if ((await sessions.configuration()).configured && !await chrome.alarms.get(sessionFolderAlarm)) {
      await chrome.alarms.create(sessionFolderAlarm, { periodInMinutes: 3 });
    }
  } finally {
    sessions.close();
  }
}

function startSessionFiles() {
  // --D-- EN8 / LT18: an update or browser start converts older files without a prompt.
  void checkSessionFolder({ retry: false }).catch(() => {});
  void ensureSessionFolderAlarm().catch(() => {});
  void autosave.ensureDailyAlarm().catch(() => {});
}

function copyAtStartup() {
  // Matching waits for this copy. Current must wait for matching, so schedule it separately.
  startupCopy = autosave.startup(startupSnapshot);
  void autosave.scheduleCurrent();
  void reciprocity.snapshot().then(() => sync.changed({ startup: true })).catch(() => {});
}

async function openDeviceNameSetup() {
  // Some unpacked-extension launches report another install for the same profile.
  const key = 'deviceNameSetupOpened';
  if ((await chrome.storage.local.get(key))[key]) return;
  await chrome.tabs.create({ url: chrome.runtime.getURL('src/settings/settings.html?install#sessions') });
  await chrome.storage.local.set({ [key]: true });
}

// SS4: one safety copy at each browser startup. A reload or update (EC1) only refreshes the Current file.
// A first install counts as a start (a browser that loads Arbora as a new install on each launch,
// such as the test browser, reports it as one).
chrome.runtime.onInstalled.addListener(({ reason }) => {
  startSessionFiles();
  if (reason === 'install') {
    copyAtStartup();
    // #72: a new installation offers, once, to import Vivaldi's native stacks (Settings, stack-import-settings.js).
    void chrome.storage.local.set({ stackImportOffer: { pending: true } }).catch(() => {});
    // FI9: show the new ID and ask for the device name on fresh install.
    void openDeviceNameSetup().catch(() => console.error('Arbora could not open device name setup.'));
  } else void autosave.scheduleCurrent();
});
chrome.runtime.onStartup.addListener(() => {
  startSessionFiles();
  copyAtStartup();
});
chrome.runtime.onMessage.addListener((message, sender) => {
  if (message?.type === 'sync-device-changed' && !sender.tab?.incognito) sync.changed();
  // Settings set or changed the session folder: write the Current file there now.
  if (message?.type === 'session-folder-changed' && !sender.tab?.incognito) {
    void autosave.scheduleCurrent();
    void checkSessionFolder().catch(() => {});
  }
});

const settingsRequests = new Set(['stack-import', 'vivaldi-session-import', 'settings-state', 'panel-state', 'set-tree-appearance', 'set-folder-icon', 'set-tree-name-default', 'clear-closed-history']);
chrome.runtime.onMessage.addListener((message, sender, reply) => {
  if (!settingsRequests.has(message?.type)) return;
  if (sender.tab?.incognito) {
    reply({ ok: false });
    return;
  }
  handleRequest(message).then((value) => reply({ ok: true, value }), (error) => reply({ ok: false, error: error?.message }));
  return true;
});

async function handleRequest(message) {
  await retentionReady;
  const live = await liveState;
  switch (message.type) {
    case 'settings-state': {
      // The same windows, in the same order, as the panel shows (MW3): only windows that are open now.
      const { windows, closed, treeNameBoldDefault, treeNameItalicDefault } = await reciprocity.snapshot();
      const titles = windowTitles(windows);
      return {
        windows: windows.map(({ id, trees }) => ({
          title: titles.get(id),
          trees: trees.map(({ id, name, iconId, color }) => ({ id, name, iconId, color })),
        })),
        treeNameBoldDefault: treeNameBoldDefault ?? false,
        treeNameItalicDefault: treeNameItalicDefault ?? false,
        closedCount: countClosedTabs(closed.groups),
      };
    }
    case 'stack-import':
    case 'vivaldi-session-import': {
      // #72 / #75: preview, or apply what was previewed. Applying saves what's open first; a failed save changes nothing.
      const names = message.names && typeof message.names === 'object' ? Object.fromEntries(Object.entries(message.names)
        .filter(([key, value]) => /^\d+$/.test(key) && typeof value === 'string')) : {};
      const op = { apply: message.apply === true, token: message.token, names };
      const saveFirst = async (current) => {
        const sessions = await openSessionStore();
        try {
          await sessions.saveReplacementCopy(current);
        } catch (error) {
          throw new Error(`Arbora couldn't save what's open, so nothing was imported: ${error.message}`, { cause: error });
        } finally {
          sessions.close();
        }
      };
      return message.type === 'stack-import' ? reciprocity.stackImport(op, saveFirst)
        : reciprocity.sessionImport(op, sessionFromMessage(message.session), saveFirst);
    }
    case 'panel-state':
      await reciprocity.snapshot();
      return live.snapshot();
    case 'clear-closed-history':
      await reciprocity.edit((draft) => { draft.closed.groups = []; });
      return;
    case 'set-folder-icon': {
      const { id, mode, iconId, nativeWindowId } = message;
      if (![null, 'follow', 'capture', 'custom'].includes(mode)) throw new TypeError('Invalid folder icon mode.');
      if (mode === 'custom' && !(await readTreeIcons()).has(iconId)) throw new TypeError('Unknown folder icon.');
      return reciprocity.setFolderIcon(id, mode, iconId, nativeWindowId);
    }
    case 'set-tree-name-default':
      if (typeof message.bold !== 'boolean' && typeof message.italic !== 'boolean') throw new TypeError('Invalid Tree name default.');
      await reciprocity.edit(draft => {
        if (typeof message.bold === 'boolean') draft.treeNameBoldDefault = message.bold;
        if (typeof message.italic === 'boolean') draft.treeNameItalicDefault = message.italic;
      });
      return;
    case 'set-tree-appearance': {
      const { id, iconId, color } = message;
      if (color !== null && !/^#[\da-f]{6}$/i.test(color)) throw new TypeError('Invalid Tree colour.');
      if (iconId !== null && !(await readTreeIcons()).has(iconId)) throw new TypeError('Unknown Tree icon.');
      await reciprocity.edit((draft) => {
        const tree = draft.windows.flatMap((window) => window.trees).find((tree) => tree.id === id);
        if (!tree) throw new Error('The Tree no longer exists.');
        tree.iconId = iconId;
        tree.color = color;
      });
      return;
    }
  }
}

export const treePanels = connectTreePanels(reciprocity, privateReciprocity, sync);
