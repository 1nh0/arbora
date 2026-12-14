import { openDatabase, runTransaction } from './indexed-db.js';
import { copyLiveState, createLiveState } from './live-model.js';

const STORE = 'live-state';
const KEY = 'current';
const SAVE_DELAY_MS = 250;

// Open once in the service worker. Changes from other extension contexts go through that owner.
// EC2: if the saved state can't be read, `recover` may return a state from the Current file or a
// safety copy. It is checked like any change and saved in place of the broken one.
export async function openLiveState(onSaved = () => {}, recover = async () => null) {
  const open = () => openDatabase('arbora', 1, (db) => db.createObjectStore(STORE));
  let database;
  let state;
  let lastSavedAt;
  try {
    database = await open();
    const saved = await runTransaction(database, STORE, 'readonly', (tx) => tx.objectStore(STORE).get(KEY));
    state = saved === undefined ? createLiveState() : copyLiveState(saved);
    if (typeof saved?.lastSavedAt === 'string' && Number.isFinite(Date.parse(saved.lastSavedAt))) {
      lastSavedAt = saved.lastSavedAt;
    }
  } catch (error) {
    try {
      const recovered = await recover();
      if (!recovered) throw error;
      state = copyLiveState(recovered);
      // An open failure gets one chance to recover the connection before writing the fallback.
      database ??= await open();
      await runTransaction(database, STORE, 'readwrite', (tx) => tx.objectStore(STORE).put(state, KEY));
    } catch {
      database?.close();
      throw error;
    }
  }

  let pending;
  return {
    snapshot: () => structuredClone(state),
    get lastSavedAt() { return lastSavedAt; },
    update(change) {
      const draft = structuredClone(state);
      const result = change(draft);
      if (typeof result?.then === 'function') {
        Promise.resolve(result).catch(() => {});
        throw new TypeError('Live-state changes must be synchronous.');
      }
      state = copyLiveState(draft, state);

      // Start the timer at the first change, so ongoing bursts cannot postpone a save.
      // The promise is shared by the batch and resolves only when the transaction commits.
      pending ??= new Promise((resolve, reject) => {
        setTimeout(() => {
          pending = undefined;
          // Keep the timestamp in the same record as the layout it dates (RS5, RS6).
          const savedAt = new Date().toISOString();
          runTransaction(database, STORE, 'readwrite', (tx) => {
            tx.objectStore(STORE).put({ ...state, lastSavedAt: savedAt }, KEY);
          }).then(() => {
            lastSavedAt = savedAt;
            resolve();
            onSaved();
          }, reject);
        }, SAVE_DELAY_MS);
      });
      return pending;
    },
  };
}
