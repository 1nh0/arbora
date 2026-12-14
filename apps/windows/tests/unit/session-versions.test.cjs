'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

test('VR2 (#168): a trashed version follows its parent’s rename and keeps the new name after Restore', async (t) => {
  const { openSessionStore } = await import('../../src/shared/session-store.js');
  const { createLiveState, createWindow } = await import('../../src/shared/live-model.js');
  const { directory, files, locks } = fakeSessionStorage();
  const sessions = await openSessionStore('1');
  t.after(() => sessions.close());

  const passphrase = 'Synthetic versions passphrase';
  await sessions.setup(directory, { passphrase, repeat: passphrase, acknowledged: true });
  const state = createLiveState();
  state.windows.push(createWindow());
  const parent = await sessions.saveNamed(state, { name: 'Synthetic Parent' });
  const oldFilename = await sessions.saveVersion(parent, state);
  await sessions.changeTrash([oldFilename], 'trash');
  const { info: original } = await sessions.openFile(oldFilename);
  assert.ok(original.trashed);

  const name = 'Synthetic Renamed Parent';
  const beforeRename = locks.length;
  await sessions.rename(parent, name);
  assert.deepEqual(locks.slice(beforeRename), ['arbora-session-files']);
  assert.equal(files.has(oldFilename), false);
  const listed = (await sessions.checkFolder()).sessions.find(({ info }) => info.sessionId === original.sessionId);
  assert.match(listed.filename, /^session_Synthetic Renamed Parent_.*\.arbora$/);
  assert.ok(files.has(listed.filename));
  assert.equal(listed.info.name, name);
  assert.equal(listed.info.trashed, original.trashed);

  await sessions.changeTrash([listed.filename], 'restore');
  const { info: restored } = await sessions.openFile(listed.filename);
  assert.deepEqual(restored, { ...original, name, trashed: null });
});

function fakeSessionStorage() {
  const records = new Map();
  const database = {
    close() {},
    transaction() {
      const transaction = {
        objectStore: () => ({
          get: (key) => ({ result: records.get(key) }),
          put: (value, key) => records.set(key, value),
        }),
      };
      queueMicrotask(() => transaction.oncomplete());
      return transaction;
    },
  };
  globalThis.indexedDB = {
    open() {
      const request = { result: database };
      queueMicrotask(() => request.onsuccess());
      return request;
    },
  };
  globalThis.chrome = { storage: { local: { get: async () => ({}) } } };
  const locks = [];
  Object.defineProperty(navigator, 'locks', { value: {
    async request(name, run) {
      locks.push(name);
      return run();
    },
  } });

  const files = new Map();
  let revision = 0;
  const directory = {
    queryPermission: async () => 'granted',
    entries: () => files.entries(),
    async getFileHandle(name, { create } = {}) {
      if (create && !files.has(name)) {
        let text = '';
        let lastModified = 0;
        const handle = {
          kind: 'file',
          isSameEntry: async (other) => other === handle,
          getFile: async () => ({ size: text.length, lastModified, text: async () => text }),
          async createWritable() {
            let pending;
            return {
              write: async (value) => { pending = value; },
              close: async () => { text = pending; lastModified = ++revision; },
            };
          },
        };
        files.set(name, handle);
      }
      if (!files.has(name)) throw new DOMException('Missing synthetic file', 'NotFoundError');
      return files.get(name);
    },
    removeEntry: async (name) => { files.delete(name); },
  };
  return { directory, files, locks };
}
