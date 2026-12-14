/* Arbora for Android sync: its own storage. IndexedDB, because it holds the non-exportable device key,
 * the folder handle and the downloaded (still encrypted) device files. Never decrypted data (YD3, YP3). */
'use strict';
(() => {
  const DB = 'arbora-android-sync';
  const STORE = 'state';

  function wrap(store) {
    return {
      device: () => store.get('device'),
      saveDevice: value => store.put('device', value),
      credential: () => store.get('credential'),
      saveCredential: value => store.put('credential', value),
      connection: () => store.get('connection'),
      saveConnection: value => store.put('connection', value),
      // Settings › Sync › "What this phone syncs": 'stacks' (default) or 'trees'. Kept on Disconnect.
      source: async () => (await store.get('source')) === 'trees' ? 'trees' : 'stacks',
      saveSource: value => store.put('source', value === 'trees' ? 'trees' : 'stacks'),
      downloads: async () => (await store.get('downloads')) ?? new Map(),
      saveDownloads: value => store.put('downloads', value),
      disconnect: async () => { await store.delete('connection'); await store.delete('downloads'); },
      // The dashboard page picks the folder; the worker reads the handle from here.
      stage: (id, location) => store.put('picker:' + id, location),
      picked: id => store.get('picker:' + id),
      unstage: id => store.delete('picker:' + id),
    };
  }

  let opening;
  function database() {
    opening ??= new Promise((resolve, reject) => {
      const request = indexedDB.open(DB, 1);
      request.onupgradeneeded = () => request.result.createObjectStore(STORE);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => { opening = undefined; reject(request.error); };
    });
    return opening;
  }

  async function run(mode, action) {
    const db = await database();
    return new Promise((resolve, reject) => {
      const transaction = db.transaction(STORE, mode);
      const request = action(transaction.objectStore(STORE));
      transaction.oncomplete = () => resolve(request.result);
      transaction.onerror = transaction.onabort = () => reject(transaction.error);
    });
  }

  function indexedDbStore() {
    return wrap({
      get: key => run('readonly', store => store.get(key)),
      put: (key, value) => run('readwrite', store => store.put(value, key)),
      delete: key => run('readwrite', store => store.delete(key)),
    });
  }

  // For tests: the same interface, kept in memory.
  function memoryStore() {
    const values = new Map();
    return wrap({
      get: async key => values.get(key),
      put: async (key, value) => { values.set(key, value); },
      delete: async key => { values.delete(key); },
    });
  }

  globalThis.ArboraSyncStore = {indexedDbStore, memoryStore};
})();
