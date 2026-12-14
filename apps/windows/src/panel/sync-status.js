import { watchSyncStatus } from '../sync/sync-client.js';
import { folderUnavailable } from '../sync/sync-folder.js';

export const keyConflictMessage = 'Possible sync conflict in your sync folder. Please check it.';

export function connectSyncStatus(header, controller, showMessage) {
  const bar = document.createElement('div');
  bar.className = 'session-folder-bar';
  bar.hidden = true;
  const text = document.createElement('span');
  text.setAttribute('role', 'status');
  const fix = document.createElement('a');
  fix.href = chrome.runtime.getURL('src/settings/settings.html#sync-folder');
  fix.target = '_blank';
  fix.textContent = 'Fix';
  bar.append(text, fix);
  header.append(bar);

  async function refresh() {
    try {
      const state = await controller.requestSync({ type: 'sync-status', takeNotice: !document.hidden });
      controller.setSyncAvailability?.(Boolean(state.connected));
      if (state.connected) {
        const devices = await controller.requestSync({ type: 'sync-devices' });
        controller.setSyncDevices?.(devices?.devices ?? []);
      } else controller.setSyncDevices?.([]);
      bar.hidden = !state.unavailable && !state.reset && !state.keyConflict;
      text.textContent = state.unavailable ? folderUnavailable : state.reset ?? (state.keyConflict ? keyConflictMessage : '');
      if (state.notice && !document.hidden) showMessage(state.notice);
    } catch {
      // The Trees port can reconnect after the worker stops.
    }
  }
  controller.onSyncConnect(refresh);
  watchSyncStatus(refresh);
  document.addEventListener('visibilitychange', refresh);
}
