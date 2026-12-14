'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

test('one IndexedDB store saves one snapshot per bounded batch and rejects over-depth changes atomically', async (t) => {
  const { createFolder, createTab, createWindow, FOLDER_DEPTH_ERROR } = await import('../../src/shared/live-model.js');
  const { openLiveState } = await import('../../src/shared/live-state.js');
  const indexedDB = fakeIndexedDB(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const state = await openLiveState();
  const window = createWindow();
  const [tree] = window.trees;
  const last = addFolders(tree, 16, createFolder);
  const tab = createTab({ url: 'about:blank', title: 'Deep tab' });
  last.children.push(tab);
  const source = createFolder('Source');
  addFolders(source, 2, createFolder);
  tree.children.push(source);
  const burst = createFolder('Burst');
  for (let number = 1; number <= 50; number++) {
    burst.children.push(createTab({ url: 'about:blank', title: `Synthetic tab ${number}` }));
  }
  tree.children.splice(1, 0, burst);

  const firstSave = state.update(({ windows }) => windows.push(window));
  t.mock.timers.tick(250);
  await firstSave;
  assert.equal(indexedDB.writes, 1);

  const closeOne = () => state.update(({ windows }) => windows[0].trees[0].children[1].children.pop());
  const burstSave = closeOne();
  for (let change = 1; change < 50; change++) {
    t.mock.timers.tick(4);
    assert.equal(closeOne(), burstSave);
  }
  assert.equal(indexedDB.writes, 1);
  const secondSave = state.update(({ windows }) => { windows[0].expanded = false; });
  assert.equal(burstSave, secondSave);
  const allowed = state.snapshot();
  assert.deepEqual(allowed.windows[0].trees[0].children[1].children, []);
  const depthError = { name: 'RangeError', message: FOLDER_DEPTH_ERROR };

  assert.throws(() => state.update((draft) => {
    getFolderAtDepth(draft, 16).children.push(createFolder('Too deep'));
  }), depthError);
  assert.throws(() => state.update((draft) => {
    const moved = draft.windows[0].trees[0].children.pop();
    getFolderAtDepth(draft, 14).children.push(createFolder('Also moving'), moved);
  }), depthError);
  assert.throws(() => state.update((draft) => {
    const duplicate = structuredClone(source);
    replaceFolderIds(duplicate);
    getFolderAtDepth(draft, 14).children.push(duplicate);
  }), depthError);
  assert.deepEqual(state.snapshot(), allowed);

  window.expanded = true;
  t.mock.timers.tick(54);
  await burstSave;
  assert.equal(indexedDB.writes, 2);
  assert.deepEqual([...indexedDB.stores], ['live-state']);
  assert.deepEqual([...indexedDB.records.values()], [{ ...allowed, lastSavedAt: state.lastSavedAt }]);
  assert.deepEqual((await openLiveState()).snapshot(), allowed);
});

test('MW3 / PW3: window names can be set and cleared, and only normal names reach IndexedDB', async (t) => {
  const { createWindow, windowTitles } = await import('../../src/shared/live-model.js');
  const { openLiveState } = await import('../../src/shared/live-state.js');
  const { openPrivateState, privateStateKey } = await import('../../src/background/private-state.js');
  const { applyTreeAction } = await import('../../src/shared/tree-actions.js');
  const indexedDB = fakeIndexedDB(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const rename = (id, name) => (draft) => applyTreeAction(draft, { type: 'rename-window', id, name });
  const flush = async (pending) => {
    t.mock.timers.tick(250);
    await pending;
  };
  const live = await openLiveState();
  const [first, second, third] = Array.from({ length: 3 }, createWindow);
  await flush(live.update(({ windows }) => windows.push(first)));
  await flush(live.update(rename(first.id, 'No header')));
  assert.equal((await openLiveState()).snapshot().windows[0].name, 'No header');
  await flush(live.update(({ windows }) => windows.push(second, third)));
  await flush(live.update(rename(second.id, ' Synthetic Work ')));
  const reopened = (await openLiveState()).snapshot();
  assert.equal(reopened.windows[1].name, 'Synthetic Work');
  assert.deepEqual([...windowTitles(reopened.windows).values()], ['No header', 'Synthetic Work', 'Window 3']);

  const session = {};
  const storage = {
    get: async (key) => ({ [key]: structuredClone(session[key]) }),
    set: async (changes) => Object.assign(session, structuredClone(changes)),
    remove: async (key) => { delete session[key]; },
  };
  const privateState = await openPrivateState(storage);
  const privateWindow = createWindow();
  await privateState.update(({ windows }) => windows.push(privateWindow, createWindow()));
  await privateState.update(rename(privateWindow.id, 'Synthetic Private'));
  await privateState.save({});
  assert.equal(session[privateStateKey].state.windows[0].name, 'Synthetic Private');
  assert.equal((await openPrivateState(storage)).snapshot().windows[0].name, 'Synthetic Private');
  assert.equal((await openPrivateState({ ...storage, get: async () => ({}) })).snapshot().windows.length, 0);
  assert.equal(JSON.stringify(indexedDB.records.get('current')).includes('Synthetic Private'), false);
  await privateState.update(({ windows }) => windows.splice(0));
  await privateState.save({});
  assert.equal(session[privateStateKey], undefined);

  await flush(live.update(rename(second.id, '  ')));
  const cleared = (await openLiveState()).snapshot();
  assert.equal(Object.hasOwn(cleared.windows[1], 'name'), false);
  assert.equal(windowTitles(cleared.windows).get(second.id), 'Window 2');
});

test('RS5 / RS6: the last-save time survives reopening and advances only when a batch saves', async (t) => {
  const { createLiveState, createWindow } = await import('../../src/shared/live-model.js');
  const { openLiveState } = await import('../../src/shared/live-state.js');
  const indexedDB = fakeIndexedDB(t);
  const previous = createLiveState();
  previous.windows.push(createWindow());
  await openLiveState();
  indexedDB.records.set('current', previous);

  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: new Date('2026-11-20T12:00:00Z') });
  const live = await openLiveState();
  assert.deepEqual(live.snapshot(), previous);
  assert.equal(live.lastSavedAt, undefined);

  const saved = live.update(({ windows }) => { windows[0].expanded = false; });
  t.mock.timers.tick(249);
  assert.equal(live.lastSavedAt, undefined);
  assert.deepEqual(indexedDB.records.get('current'), previous);
  t.mock.timers.tick(1);
  await saved;
  const savedAt = '2026-11-20T12:00:00.250Z';
  assert.equal(live.lastSavedAt, savedAt);
  assert.deepEqual(indexedDB.records.get('current'), { ...live.snapshot(), lastSavedAt: savedAt });

  indexedDB.failNextWrite = true;
  const failed = live.update(({ windows }) => { windows[0].expanded = true; });
  t.mock.timers.tick(250);
  await assert.rejects(failed, { name: 'AbortError' });
  assert.equal(live.lastSavedAt, savedAt);
  const reopened = await openLiveState();
  assert.equal(reopened.lastSavedAt, savedAt);
  assert.equal(reopened.snapshot().windows[0].expanded, false);
});

test('EC2: an IndexedDB open failure uses the recovery document and retries the same store', async (t) => {
  const { createLiveState, createWindow } = await import('../../src/shared/live-model.js');
  const { openLiveState } = await import('../../src/shared/live-state.js');
  const indexedDB = fakeIndexedDB(t, { failFirstOpen: true });
  const saved = createLiveState();
  saved.windows.push(createWindow());
  let recoveries = 0;
  const live = await openLiveState(undefined, async () => { recoveries++; return saved; });
  assert.equal(recoveries, 1);
  assert.equal(indexedDB.writes, 1);
  assert.deepEqual(live.snapshot(), saved);
  assert.deepEqual((await openLiveState()).snapshot(), saved);
});

function replaceFolderIds(folder) {
  folder.id = crypto.randomUUID();
  folder.children.forEach(replaceFolderIds);
}

function addFolders(parent, levels, createFolder) {
  for (let level = 0; level < levels; level++) {
    const folder = createFolder(`Folder ${level + 1}`);
    parent.children.push(folder);
    parent = folder;
  }
  return parent;
}

function getFolderAtDepth(state, depth) {
  let node = state.windows[0].trees[0];
  for (let level = 0; level < depth; level++) node = node.children[0];
  return node;
}

function fakeIndexedDB(t, { failFirstOpen = false } = {}) {
  const stores = new Set();
  const records = new Map();
  const stub = { stores, records, writes: 0 };
  const database = {
    createObjectStore(name) {
      assert.ok(!stores.has(name));
      stores.add(name);
    },
    transaction(name, mode) {
      assert.ok(stores.has(name));
      let commit = () => {};
      const transaction = {
        objectStore(requested) {
          assert.equal(requested, name);
          return {
            get(key) { return { result: structuredClone(records.get(key)) }; },
            put(value, key) {
              assert.equal(mode, 'readwrite');
              const snapshot = structuredClone(value);
              commit = () => {
                records.set(key, snapshot);
                stub.writes++;
              };
              return { result: key };
            },
          };
        },
      };
      queueMicrotask(() => {
        if (mode === 'readwrite' && stub.failNextWrite) {
          stub.failNextWrite = false;
          transaction.onabort();
          return;
        }
        commit();
        transaction.oncomplete();
      });
      return transaction;
    },
  };
  const original = Object.getOwnPropertyDescriptor(globalThis, 'indexedDB');
  let opens = 0;
  Object.defineProperty(globalThis, 'indexedDB', { configurable: true, value: {
    open(name, version) {
      assert.equal(name, 'arbora');
      assert.equal(version, 1);
      const request = { result: database };
      const fail = failFirstOpen && opens++ === 0;
      queueMicrotask(() => {
        if (fail) {
          request.error = new Error('Synthetic open failure');
          request.onerror();
          return;
        }
        if (!stores.size) request.onupgradeneeded({ oldVersion: 0 });
        request.onsuccess();
      });
      return request;
    },
  } });
  t.after(() => {
    if (original) Object.defineProperty(globalThis, 'indexedDB', original);
    else delete globalThis.indexedDB;
  });
  return stub;
}
