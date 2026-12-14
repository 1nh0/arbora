'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const {EXT, core, uuid, at, idSource} = require('./session-helpers.cjs');
const Model = require(path.join(EXT, 'manager-session-model.js')).create(core);
const Runtime = require(path.join(EXT, 'manager-session-runtime.js'));
const Store = require(path.join(EXT, 'manager-session-store.js'));

const KEY = 'arboraAndroidSessionV1';
const FOREIGN = {ttAndroidAcceptedV1: {secret: 'protected'}, ttAndroidAcceptedHistoryV1: [{s: 1}], ttAndroidObservedV1: {o: 1},
  ttAndroidManagerV1: {schemaVersion: 1, folders: [], bindings: [], revision: 3}, ttAndroidSettingsV1: {schemaVersion: 1, launchMode: 'popup'}};

function fakeStorage(initial = {}) {
  const data = structuredClone(initial);
  const control = {fail: null, writes: [], reads: 0};
  return {data, control,
    async get(key) { control.reads++; return {[key]: structuredClone(data[key])}; },
    async set(values) {
      control.writes.push(Object.keys(values));
      if (control.fail) {
        const kind = control.fail; control.fail = null;
        throw Error(kind === 'quota' ? 'QUOTA_BYTES quota exceeded' : 'Synthetic write failure https://private.example.test/');
      }
      Object.assign(data, structuredClone(values));
    }};
}
function open(storage, ids = idSource(0x100)) {
  let clock = 0;
  return Store.create({storage, core, model: Model, runtime: Runtime, newId: ids, now: () => at(++clock)});
}
const addFolder = (name, id) => ({session, runtime}) =>
  ({session: Model.createFolder(session, {id, name, parentId: null, now: at(50)}), runtime, result: {folderId: id}});

test('first load creates and persists one fresh session with a real Inbox, touching only its own key', async () => {
  const storage = fakeStorage(FOREIGN);
  const store = open(storage);
  const loaded = await store.load();
  assert.equal(loaded.status, 'created');
  const record = storage.data[KEY];
  assert.deepEqual([record.kind, record.storeVersion], ['arbora-android-session-store', 1]);
  assert.equal(record.session.folders[0].type, 'inbox');
  assert.deepEqual(record.runtime, Runtime.empty());
  assert.deepEqual(storage.control.writes, [[KEY]]);
  for (const key of Object.keys(FOREIGN)) assert.deepEqual(storage.data[key], FOREIGN[key], `${key} untouched`);
});

test('commits are acknowledged only after storage resolves, and a worker restart reloads them intact', async () => {
  const storage = fakeStorage();
  const store = open(storage);
  await store.load();
  const out = await store.commit(addFolder('Work', uuid(10)));
  assert.deepEqual(out, {changed: true, revision: 1, result: {folderId: uuid(10)}});
  const restarted = open(storage, idSource(0x900));
  assert.equal((await restarted.load()).status, 'ready');
  assert.deepEqual(restarted.snapshot().session, store.snapshot().session);
  assert.equal(restarted.snapshot().session.sessionId, store.snapshot().session.sessionId, 'durable session ID');
});

test('quota or write failure keeps the last-good revision in memory and storage; later commits continue from it', async () => {
  const storage = fakeStorage();
  const store = open(storage);
  await store.load();
  await store.commit(addFolder('Work', uuid(10)));
  const lastGood = structuredClone(storage.data[KEY]);
  storage.control.fail = 'quota';
  await assert.rejects(store.commit(addFolder('Lost', uuid(11))), err =>
    err.code === 'STORAGE_FULL' && err.message.startsWith('Manager: ') && !err.message.includes('example.test'));
  assert.deepEqual(storage.data[KEY], lastGood);
  assert.deepEqual(store.snapshot().session, lastGood.session);
  storage.control.fail = 'error';
  await assert.rejects(store.commit(addFolder('Lost', uuid(11))), err =>
    err.code === 'STORAGE_WRITE_FAILED' && !err.message.includes('private.example.test'));
  const next = await store.commit(addFolder('Home', uuid(12)));
  assert.equal(next.revision, 2);
  assert.deepEqual(storage.data[KEY].session.folders.map(f => f.name), ['Inbox', 'Work', 'Home']);
});

test('an unreadable or future store is never reset or overwritten; every write is refused', async () => {
  for (const bad of [{kind: 'arbora-android-session-store', storeVersion: 2, session: {}, runtime: {}},
    {kind: 'arbora-android-session-store', storeVersion: 1, session: {kind: 'arbora.session', schemaVersion: 1}, runtime: Runtime.empty()},
    'corrupt', {kind: 'something-else'}]) {
    const storage = fakeStorage({...FOREIGN, [KEY]: bad});
    const before = structuredClone(storage.data);
    const store = open(storage);
    const loaded = await store.load();
    assert.equal(loaded.status, 'unreadable');
    assert.ok(['UNSUPPORTED_STORE', 'SESSION_INVALID'].includes(loaded.code));
    await assert.rejects(store.commit(addFolder('x', uuid(10))), {code: 'STORE_UNREADABLE'});
    assert.deepEqual(storage.data, before);
    assert.deepEqual(storage.control.writes, []);
  }
});

test('a damaged device-local runtime is reset with a notice; the portable session is kept', async () => {
  const storage = fakeStorage();
  const first = open(storage);
  await first.load();
  await first.commit(addFolder('Work', uuid(10)));
  storage.data[KEY].runtime = {scope: 5};
  const store = open(storage);
  const loaded = await store.load();
  assert.deepEqual([loaded.status, loaded.notices], ['ready', ['RUNTIME_RESET']]);
  assert.deepEqual(store.snapshot().runtime, Runtime.empty(), 'conservative: no creation scope, so no auto-adoption');
  assert.equal(store.snapshot().session.folders.length, 2);
});

test('rapid concurrent commits are serialised with strictly increasing revisions', async () => {
  const storage = fakeStorage();
  const store = open(storage);
  await store.load();
  const results = await Promise.all(Array.from({length: 20}, (_, i) => store.commit(addFolder(`F${i}`, uuid(100 + i)))));
  assert.deepEqual(results.map(r => r.revision), Array.from({length: 20}, (_, i) => i + 1));
  assert.equal(storage.data[KEY].session.revision, 20);
  const stamps = storage.data[KEY].session.folders.length;
  assert.equal(stamps, 21);
});

test('failed transitions, no-ops and non-monotonic results leave everything untouched', async () => {
  const storage = fakeStorage();
  const store = open(storage);
  await store.load();
  const writes = storage.control.writes.length;
  await assert.rejects(store.commit(({session}) => ({session: Model.deleteEmptyFolder(session, {folderId: session.inboxId, now: at(9)})})),
    {code: 'INBOX_PROTECTED'});
  assert.deepEqual(await store.commit(() => null), {changed: false});
  await assert.rejects(store.commit(({session, runtime}) => ({session: {...session, revision: 0, folders: []}, runtime})),
    {code: 'REVISION_NOT_MONOTONIC'});
  await assert.rejects(store.commit(({session}) => ({session, runtime: {scope: 7}})), {code: 'RUNTIME_INVALID'});
  assert.equal(storage.control.writes.length, writes);
  const ok = await store.commit(({session, runtime}) => ({session, runtime: Runtime.initialize(runtime, 'scope-a'), result: 'runtime-only'}));
  assert.deepEqual([ok.changed, ok.revision, ok.result], [true, 0, 'runtime-only'], 'device-local changes do not bump the session revision');
});

test('initial create failure leaves nothing persisted and can be retried', async () => {
  const storage = fakeStorage();
  storage.control.fail = 'quota';
  const store = open(storage);
  const loaded = await store.load();
  assert.deepEqual([loaded.status, loaded.code], ['unavailable', 'STORAGE_FULL']);
  assert.equal(storage.data[KEY], undefined);
  await assert.rejects(store.commit(addFolder('x', uuid(10))), {code: 'STORE_UNAVAILABLE'});
  assert.equal((await store.load()).status, 'created');
});
