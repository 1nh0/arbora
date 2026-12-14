import { applyTreeAction } from '../shared/tree-actions.js';
import { manageSession, openSessionPart, openSyncedPart, replaceWithSynced } from './session-management.js';
import { timing } from './timing.js';
import { measure } from './experiment-timing.js';

// The one channel between the panels and the service worker (port "tree-panel"). The worker owns the live
// state and the mapping to browser windows and tabs (reciprocity.js); this module only sends what the panels
// show and passes their actions on. Every change goes through reciprocity's queue.
export function connectTreePanels(normalTrees, privateTrees, sync) {
  const panels = new Map();
  // Session Management Layout ED11: one Edit view at a time, in all windows together. The lock belongs to the
  // panel's port, so it ends when that Edit view closes (‹ back) or its panel closes or reloads (ED10).
  // It is kept in memory only: a browser quit cancels the edit too.
  let editLock = null;

  const lockFor = (port) => editLock && {
    name: editLock.name, own: editLock.port === port, ...(editLock.trash && { trash: editLock.trash }),
  };
  function announceLock() {
    for (const [port, connection] of panels) {
      if (connection?.reciprocity === normalTrees) send(port, { editLock: lockFor(port) });
    }
  }
  function releaseLock(port) {
    if (editLock?.port !== port) return;
    editLock = null;
    announceLock();
  }

  function send(port, message) {
    if (!panels.has(port)) return;
    try {
      port.postMessage(message);
    } catch {
      panels.delete(port);
    }
  }

  function present({ browserWindowId, reciprocity }, { tabDisplay, focusedWindow, restoring, experimentRun, experimentProbe, ...state }, reveal) {
    return {
      state,
      tabDisplay,
      focusedWindow,
      restoring, experimentRun, experimentProbe,
      currentWindow: reciprocity.modelWindow(browserWindowId),
      ...(reveal && { reveal }),
    };
  }

  // Called by reciprocity after every change; `snapshot` reads the state the panels may show.
  function publish(incognito, snapshot, reveal) {
    const kind = incognito ? privateTrees : normalTrees;
    const recipients = [...panels].filter(([, connection]) => connection?.reciprocity === kind);
    if (!recipients.length) return;
    const state = snapshot();
    for (const [port, connection] of recipients) send(port, present(connection, state, reveal));
  }

  async function refresh(port) {
    const connection = panels.get(port);
    if (!connection) return;
    const state = await connection.reciprocity.panelSnapshot();
    send(port, present(connection, state));
  }

  async function connect(port, windowId, panelId) {
    const senderTab = port.sender.tab;
    const window = await chrome.windows.get(senderTab?.windowId ?? windowId).catch(() => null);
    if (!window || window.type !== 'normal' || (senderTab && Boolean(senderTab.incognito) !== window.incognito)) return;
    if (window.incognito && !await chrome.extension.isAllowedIncognitoAccess()) return;
    if (!panels.has(port)) return;
    panels.set(port, { browserWindowId: window.id, panelId, reciprocity: window.incognito ? privateTrees : normalTrees });
    if (!window.incognito) {
      timing.mark('worker: panel connected', { windowId: window.id });
      measure.event('panel-worker-connected', {panel_id:panelId, window_id:window.id});
    }
    if (!window.incognito) send(port, { editLock: lockFor(port) });
    if (!window.incognito && typeof panelId === 'string') void sync?.panelOpened(port, panelId).catch(() => {});
    return refresh(port);
  }

  // Ordinary Tree and folder actions change the model; tab actions run in the browser (NR13, NR15) and
  // the browser's event then updates the model.
  async function handle(port, action) {
    const { type, id } = action;
    const connection = panels.get(port);
    if (!connection) return;
    const { browserWindowId, panelId, reciprocity } = connection;
    const incognito = reciprocity === privateTrees;
    if (type.startsWith('sync-')) {
      if (incognito) throw new Error('This action is unavailable.');
      return sync?.panelRequest(port, panelId, action);
    }
    if (type === 'refresh') return refresh(port);
    if (incognito && (type.includes('closed') || ['begin-edit', 'end-edit', 'open-session-part',
      'open-synced-part', 'open-synced-tabs', 'replace-synced', 'save-session', 'save-synced-session', 'open-session', 'save-version'].includes(type))) {
      throw new Error('This action is unavailable.');
    }
    if (type === 'begin-edit') {
      if (typeof action.name !== 'string') throw new TypeError('Expected the session name.');
      if (editLock && editLock.port !== port) throw new Error(`Finish editing "${editLock.name}" first.`);
      editLock = { port, name: action.name, trash: action.trash };
      announceLock();
      return;
    }
    if (type === 'end-edit') return releaseLock(port);
    if (type === 'open-session-part') return openSessionPart(action, reciprocity);
    if (type === 'open-synced-part') return openSyncedPart(action, browserWindowId, reciprocity);
    if (type === 'replace-synced') return replaceWithSynced(action, reciprocity);
    if (type === 'open-synced-tabs') return reciprocity.run({ ...action, targetNativeWindowId: browserWindowId });
    const runTabCommand = async (command) => {
      const result = await reciprocity.run(command);
      if (result?.confirmDuplicate !== undefined) send(port, { confirmDuplicate: result.confirmDuplicate, command });
      if (result?.confirmDelete !== undefined) send(port, { confirmDelete: result.confirmDelete, command });
      if (result?.confirmClose) send(port, { confirmClose: result.confirmClose, command });
      if (result?.confirmTabs) send(port, { confirmTabs: result.confirmTabs, command });
      if (result?.rename) send(port, { rename: result.rename });
      if (result?.error) throw new Error(result.error);
    };
    if (type === 'activate-tab') {
      // v0.2 timing: the click reached the worker; it now waits its turn in the queue.
      timing.mark('worker: click received', { queue: reciprocity.queueLength?.() });
      return runTabCommand({ type: 'activate', tabId: id, receivedAt: performance.now(),probe:action.run && {id:action.run,clickedAt:action.clickedAt} });
    }
    if (type === 'close-tab') return runTabCommand({ type: 'close', tabId: id });
    if (type === 'show-in-tree') {
      await reciprocity.run({ type, tabId: id });
      send(port, { showInTree: id });
      return;
    }
    if (type === 'drop') {
      const { ids = [id], target, position } = action;
      return reciprocity.run({ type: 'move-items', ids, target, position });
    }
    // A tab command (open, duplicate, reload, hibernate, move, ...) in reciprocity's own vocabulary.
    if (type === 'tab-command') return runTabCommand(action.command);

    // ED12: while an Edit view is open, only that panel can open a session (its own Open asks first, ED5).
    if (type === 'open-session' && editLock && editLock.port !== port) {
      throw new Error(`Finish editing "${editLock.name}" first.`);
    }
    if (type === 'save-session' || type === 'save-synced-session' || type === 'open-session' || type === 'save-version') {
      return manageSession(action, browserWindowId, reciprocity);
    }
    const created = await reciprocity.edit((draft) => {
      const window = reciprocity.modelWindow(browserWindowId);
      if (type === 'new-tree' && action.id === undefined && window === undefined) throw new Error('This window is no longer open.');
      return applyTreeAction(draft, action, window);
    });
    if (type === 'new-move-folder') return created;
    if (created) send(port, { rename: created });
  }

  chrome.runtime.onConnect.addListener((port) => {
    if (port.name !== 'tree-panel') return;
    panels.set(port, undefined);
    let connecting;
    port.onDisconnect.addListener(() => {
      const connection = panels.get(port);
      if (connection?.reciprocity === normalTrees) {
        measure.event('panel-worker-disconnected', {panel_id:connection.panelId, window_id:connection.browserWindowId});
        sync?.panelClosed(port, connection.panelId);
      }
      panels.delete(port);
      releaseLock(port); // ED10: closing or reloading the panel cancels its edit.
    });
    port.onMessage.addListener(({ action, ack }) => {
      // Extension tabs can also send commands directly. Their sender identifies the window.
      if (action.type === 'connect' || port.sender.tab) connecting ??= connect(port, action.windowId, action.panelId);
      const result = action.type === 'connect' ? connecting : connecting?.then(() => handle(port, action));
      result?.then(
        (result) => { if (ack !== undefined) send(port, { done: ack, result }); },
        (error) => send(port, { error: error.message, ...(ack !== undefined && { done: ack }) }),
      );
    });
  });

  return {
    publish,
    // Only for the Settings e2e fixture: show the live model as seeded, without matching it to browser windows.
    pauseBrowserSync() {
      normalTrees.pause();
      for (const port of panels.keys()) void refresh(port);
    },
  };
}
