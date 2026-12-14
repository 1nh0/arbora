'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

test('SYNC-F06, F07: settle, rate limit, retry latest only and read only changed devices', async (t) => {
  globalThis.chrome = { storage: { local: { get: async () => ({}) } } };
  t.after(() => { delete globalThis.chrome; });
  const { createSyncEngine } = await import('../../src/sync/sync-engine.js');
  const { checkPeriod } = await import('../../src/sync/sync-timing.js');
  const { readDeviceFile } = await import('../../src/sync/sync-files.js');
  const { createMasterCredential, newPassphraseKey, parseSessionFile } = await import('../../src/shared/session-crypto.js');
  const { createLiveState, createWindow, createTab } = await import('../../src/shared/live-model.js');
  const passphrase = 'Synthetic upload timing passphrase';
  const credential = await createMasterCredential(await newPassphraseKey(passphrase, passphrase));
  const device = { deviceId: '1234', deviceName: 'Synthetic Timing', installKey: btoa('a'.repeat(16)), appVersion: '0.5.0' };
  const state = createLiveState();
  const window = createWindow();
  const tab = createTab({ url: 'data:,sync-timing', title: 'First' });
  window.trees[0].children.push(tab);
  state.windows.push(window);

  let now = 1_000_000;
  let connection;
  let downloaded = new Map();
  let due;
  let failure = false;
  const writes = [];
  const reads = [];
  const entries = new Map();
  const location = {
    list: () => new Map(entries),
    read(entry) {
      if (entry) reads.push(entry.name);
      return entry?.text;
    },
    write(name, text) {
      if (failure) throw new Error('Synthetic write failure');
      writes.push(name);
      entries.set(name, { name, kind: 'file', text, revision: writes.length });
    },
    changes: (candidates, previous) => [...candidates].filter(([name, entry]) => entry.revision !== previous.get(name)?.revision),
  };
  const engine = createSyncEngine({
    openStorage: () => ({
      connection: () => structuredClone(connection),
      saveConnection: (value) => { connection = structuredClone(value); },
      downloads: () => new Map(downloaded),
      saveDownloads: (value) => { downloaded = new Map(value); },
      picked: () => ({ kind: 'synthetic' }),
      close() {},
    }),
    openSessions: () => ({ syncContext: () => ({ device, credential }), close() {} }),
    openLocation: () => location,
    snapshot: () => state,
    validateLocation() {},
    unavailable: () => false,
    now: () => now,
    schedule: (when) => { due = when; },
  });
  assert.deepEqual(await engine.connect('synthetic'), { connected: true });
  assert.deepEqual(writes, ['key.arbora-key', '1234.arbora']);
  const first = entries.get('1234.arbora').text;
  now += 54_000;
  tab.title = 'Settling';
  await engine.changed();
  assert.equal(due, now + 10_000);
  now += 4_000;
  tab.title = 'Settled';
  await engine.changed();
  assert.equal(due, now + 10_000);
  now += 9999;
  await engine.upload();
  assert.equal(writes.length, 2);
  now++;
  await engine.upload();
  assert.equal(writes.length, 3);
  const second = entries.get('1234.arbora').text;
  assert.notEqual(parseSessionFile(first).header.body.iv, parseSessionFile(second).header.body.iv);
  assert.equal((await readDeviceFile(second, credential)).trees.windows[0].trees[0].children[0].title, 'Settled');

  now += 1;
  await engine.changed();
  assert.equal(due, now + 59_999);
  now = due;
  await engine.upload();
  assert.equal(writes.length, 3, 'unchanged startup or live state sends nothing');
  tab.title = 'Fails';
  failure = true;
  await engine.changed();
  now = due;
  await engine.upload();
  assert.equal(due, now + 60_000);
  assert.equal(writes.length, 3);
  tab.title = 'Superseded';
  await engine.changed();
  tab.title = 'Newest';
  await engine.changed();
  now = due;
  await engine.upload();
  assert.equal(due, now + 120_000);
  failure = false;
  now = due;
  await engine.upload();
  assert.equal(writes.length, 4);
  assert.equal((await readDeviceFile(entries.get('1234.arbora').text, credential)).trees.windows[0].trees[0].children[0].title, 'Newest');

  entries.set('4321.arbora', { name: '4321.arbora', kind: 'file', text: second, revision: 'first' });
  reads.length = 0;
  await engine.check();
  assert.deepEqual(reads, ['key.arbora-key', '4321.arbora']);
  reads.length = 0;
  await engine.check();
  assert.deepEqual(reads, ['key.arbora-key']);
  entries.set('4321.arbora', { ...entries.get('4321.arbora'), revision: 'changed' });
  await engine.check();
  assert.deepEqual(reads, ['key.arbora-key', 'key.arbora-key', '4321.arbora']);
  assert.equal(checkPeriod(new Map()), null);
  assert.equal(checkPeriod(new Map([['p1', false]])), 5);
  assert.equal(checkPeriod(new Map([['p1', false], ['p2', true]])), 1);
});

test('SYNC-F03, F12, F13: sync projects only used icons and ignores unrelated names', async () => {
  const { isDeviceFile, isKeyConflict, ownConflict, syncDigest } = await import('../../src/sync/sync-files.js');
  const { buildSessionDocument, readSessionDocument } = await import('../../src/shared/session-document.js');
  const { createLiveState, createWindow, createTab } = await import('../../src/shared/live-model.js');
  const snapshot = createLiveState();
  const window = createWindow();
  window.trees[0].iconId = 'used';
  window.trees[0].children.push(createTab({ url: 'data:,regular', title: 'Regular' }));
  snapshot.windows.push(window, { ...createWindow(), incognito: true });
  snapshot.closed.groups.push({ windowRef: window.id, items: [{ ...createTab({ url: 'data:,closed' }), closedAt: new Date().toISOString() }] });
  const device = { deviceId: '1234', deviceName: 'Synthetic', installKey: btoa('a'.repeat(16)), appVersion: '0.5.0' };
  const icons = () => new Map([['used', { type: 'emoji', text: '🌲' }], ['unused', { type: 'emoji', text: '⭐' }]]);
  const build = () => buildSessionDocument(snapshot, { fileType: 'current', platform: 'windows' }, device, icons, { sync: true });
  const first = await build();
  const second = await build();
  assert.equal(first.info.platform, 'windows');
  assert.equal(first.info.scope, 'full');
  assert.equal(first.info.summary.tabs, 1);
  assert.equal(first.trees.windows.length, 1);
  assert.deepEqual(Object.values(first.icons), [{ emoji: '🌲' }]);
  assert.equal(Object.hasOwn(first, 'closed'), false);
  assert.deepEqual(readSessionDocument(first, { sync: true }), first);
  assert.notDeepEqual(Object.keys(first.icons), Object.keys(second.icons));
  assert.equal(await syncDigest(first), await syncDigest(second));
  assert.equal(isDeviceFile('3fa7_10.arbora'), true);
  assert.equal(isDeviceFile('3fa7_1.arbora'), false);
  assert.equal(isDeviceFile('.syncthing.3fa7.arbora.tmp'), false);
  assert.equal(isDeviceFile('session_current_3fa7.arbora'), false);
  assert.equal(isKeyConflict('key.sync-conflict-20261201-ABC.arbora-key'), true);
  assert.equal(isKeyConflict('unrelated.sync-conflict-20261201-ABC.arbora-key'), false);
  assert.equal(ownConflict('3fa7_2 (Synthetic conflicted copy).arbora'), '3fa7_2.arbora');
  assert.equal(ownConflict('3fa7_2.sync-conflict-20261201-ABC.arbora'), '3fa7_2.arbora');
});

test('SYNC-O11: only sync files restore the original fields of this install’s placeholder tabs', async (t) => {
  const { syncDocument } = await import('../../src/sync/sync-files.js');
  const { buildSessionDocument } = await import('../../src/shared/session-document.js');
  const { PLACEHOLDER_PATH, placeholderUrl } = await import('../../src/shared/placeholder.js');
  const { createLiveState, createWindow, createFolder, createTab } = await import('../../src/shared/live-model.js');
  const getURL = (path) => 'chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/' + path;
  const own = getURL(PLACEHOLDER_PATH);
  const foreign = 'chrome-extension://bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb/' + PLACEHOLDER_PATH;
  globalThis.chrome = { runtime: { getURL }, storage: { local: { get: async () => ({}) } } };
  t.after(() => { delete globalThis.chrome; });

  const original = { url: 'vivaldi://settings/?synthetic=a%26b#test', title: 'Synthetic title & +' };
  const regular = { url: 'data:,synthetic', title: 'Synthetic normal tab' };
  const foreignTab = { url: placeholderUrl(foreign, original.title, original.url), title: 'Synthetic foreign tab' };
  const cases = [
    [{ url: placeholderUrl(own, original.title, original.url), title: 'Synthetic placeholder tab' }, original],
    [{ url: placeholderUrl(own, '', original.url), title: 'Synthetic placeholder tab' }, { ...original, title: '' }],
    [{ url: placeholderUrl(own, 'Synthetic saved title', 'http://['), title: 'Synthetic browser title' },
      { url: '', title: 'Synthetic saved title' }],
    [{ url: own + '?title=Synthetic+saved+title', title: 'Synthetic browser title' },
      { url: '', title: 'Synthetic saved title' }],
    [{ url: own + '?url=%ZZ', title: 'Synthetic browser title' }, { url: '', title: 'Synthetic browser title' }],
    [regular, regular],
    [foreignTab, foreignTab],
  ];
  const snapshot = createLiveState();
  const window = createWindow();
  const folder = createFolder('Synthetic nested folder');
  folder.children.push(...cases.map(([input]) => createTab(input)));
  window.trees[0].children.push(folder);
  snapshot.windows.push(window);
  const before = structuredClone(snapshot);
  const device = { deviceId: '1234', deviceName: 'Synthetic', installKey: btoa('a'.repeat(16)), appVersion: '0.5.0' };
  const fields = (document) => document.trees.windows[0].trees[0].children[0].children
    .map(({ url, title }) => ({ url, title }));

  assert.deepEqual(fields(await syncDocument(snapshot, device)), cases.map(([, expected]) => expected));
  assert.deepEqual(snapshot, before);
  for (const info of [{ fileType: 'current' }, { fileType: 'named', name: 'Synthetic named session' }]) {
    assert.deepEqual(fields(await buildSessionDocument(snapshot, info, device)), cases.map(([input]) => input));
  }
});
