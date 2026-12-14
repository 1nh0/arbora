import { autoSaveKey, openSessionStore } from '../shared/session-store.js';

export const dailyCopyAlarm = 'session-daily-copy';
// PN6 owns the Auto Save Sessions checkbox, which is on by default.
export { autoSaveKey };

const startedKey = 'sessionStartupCopy';
const isEmpty = (state) => !state.windows.length && !state.closed.groups.length;

// SS2 / SS4: keeps the Current session file up to date after every saved change, and takes the
// startup and daily safety copies. The session store keeps the copies inside Arbora while there
// is no folder or it can't be reached, and keeps only the newest 5 safety copies.
export function createSessionAutosave(liveState, {
  open = openSessionStore, storage = chrome.storage.local, currentReady, snapshot,
} = {}) {
  let running = null;
  let dirty = false;
  let started = null;

  async function withSessions(action) {
    const sessions = await open();
    try {
      return await action(sessions);
    } finally {
      sessions.close();
    }
  }

  async function writeCurrent() {
    const live = await liveState;
    await currentReady;
    await withSessions(async (sessions) => {
      // SS4: before a folder is set there is no Current file.
      if (!(await sessions.configuration()).directory) return;
      await sessions.keepAutomatic(snapshot ? await snapshot() : live.snapshot(), { fileType: 'current' });
    });
  }

  // Changes that arrive while a write is running are written once more afterwards.
  function scheduleCurrent() {
    dirty = true;
    running ??= (async () => {
      while (dirty) {
        dirty = false;
        try {
          await writeCurrent();
        } catch {
          // The store retries from its own waiting queue; the next change writes again.
        }
      }
      running = null;
    })();
    return running;
  }

  async function writeSafetyCopy(startupSnapshot) {
    const values = await storage.get(autoSaveKey);
    if (values[autoSaveKey] === false) return;
    const snapshot = startupSnapshot ? await startupSnapshot : (await liveState).snapshot();
    // An empty state has nothing to protect and would push a useful copy out of the 5.
    if (isEmpty(snapshot)) return;
    await withSessions((sessions) => sessions.keepAutomatic(snapshot, { fileType: 'auto' }));
  }

  return {
    scheduleCurrent,
    safetyCopy: () => writeSafetyCopy().catch(() => {}),
    // One safety copy per browser run, even if both the install and startup events arrive.
    // Session storage is cleared when the browser restarts.
    startup(startupSnapshot) {
      started ??= (async () => {
        const { [startedKey]: done } = await chrome.storage.session.get(startedKey);
        if (!done) {
          await writeSafetyCopy(startupSnapshot);
          await chrome.storage.session.set({ [startedKey]: true });
        }
      })().catch(() => {});
      return started;
    },
    async ensureDailyAlarm() {
      if (!await chrome.alarms.get(dailyCopyAlarm)) {
        await chrome.alarms.create(dailyCopyAlarm, { periodInMinutes: 24 * 60 });
      }
    },
  };
}
