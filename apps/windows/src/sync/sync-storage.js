import { openDatabase, runTransaction } from '../shared/indexed-db.js';

const store = 'sync';
const connectionKey = 'connection';
const cacheKey = 'downloads';

export function withSyncConnectionLock(action) {
  return navigator.locks.request('arbora-sync-connection', action);
}

export async function openSyncStorage() {
  const database = await openDatabase('arbora-sync', 1, (db) => db.createObjectStore(store));
  function access(mode, action) {
    return runTransaction(database, store, mode, (tx) => action(tx.objectStore(store)));
  }
  return {
    close: () => database.close(),
    connection: () => access('readonly', (records) => records.get(connectionKey)),
    saveConnection: (value) => access('readwrite', (records) => records.put(value, connectionKey)),
    // YD3/YP3: callers hand in downloaded ciphertext and storage revisions only.
    downloads: async () => (await access('readonly', (records) => records.get(cacheKey))) ?? new Map(),
    saveDownloads: (value) => access('readwrite', (records) => records.put(value, cacheKey)),
    disconnect: () => access('readwrite', (records) => {
      records.delete(connectionKey);
      records.delete(cacheKey);
    }),
    stage: (id, location) => access('readwrite', (records) => records.put(location, 'picker:' + id)),
    picked: (id) => access('readonly', (records) => records.get('picker:' + id)),
    unstage: (id) => access('readwrite', (records) => records.delete('picker:' + id)),
  };
}
