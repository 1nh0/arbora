'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const reason = "Can't read this device's file.";
const fiveMinutes = 5 * 60_000;

async function setup(t) {
  globalThis.chrome = { storage: { local: { get: async () => ({}) } } };
  t.after(() => { delete globalThis.chrome; });
  const { createSyncEngine } = await import('../../src/sync/sync-engine.js');
  const { createMasterCredential, newPassphraseKey } = await import('../../src/shared/session-crypto.js');
  const { createLiveState, createWindow, createTab } = await import('../../src/shared/live-model.js');
  const passphrase = 'Synthetic unreadable file passphrase';
  const credential = await createMasterCredential(await newPassphraseKey(passphrase, passphrase));
  const device = { deviceId: '1234', deviceName: 'Synthetic Own', installKey: btoa('a'.repeat(16)), appVersion: '0.5.0' };
  const state = createLiveState();
  const window = createWindow();
  window.trees[0].children.push(createTab({ url: 'data:,unreadable', title: 'Readable tab' }));
  state.windows.push(window);
  const clock = { now: 1_000_000 };
  let connection;
  let downloaded = new Map();
  const entries = new Map();
  const location = {
    list: () => new Map(entries),
    read: (entry) => entry?.text,
    write(name, text) { entries.set(name, { name, kind: 'file', text, revision: '1:' + text.length }); },
    // Same rule as the folder location: compare revisions only.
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
    now: () => clock.now,
  });
  await engine.connect('synthetic');
  const good = entries.get('1234.arbora').text;
  const other = async () => (await engine.view({ devices: true })).devices.find(({ filename }) => filename === '4321.arbora');
  // A broken file: it has a size and a change time but no readable text.
  const broken = (mtime, size) => entries.set('4321.arbora',
    { name: '4321.arbora', kind: 'file', text: undefined, revision: `${mtime}:${size}` });
  const damaged = (mtime, size) => entries.set('4321.arbora',
    { name: '4321.arbora', kind: 'file', text: 'not an arbora file', revision: `${mtime}:${size}` });
  return { engine, clock, entries, good, other, broken, damaged };
}

test('SYNC-F12, F18: the same unreadable file shows its reason only after 5 minutes (fake clock)', async (t) => {
  const { engine, clock, other, broken } = await setup(t);
  broken(100, 20);
  await engine.check();
  assert.equal(await other(), undefined, 'not shown as broken straight away');
  clock.now += fiveMinutes - 1;
  await engine.check();
  assert.equal(await other(), undefined, 'still retried and hidden just under 5 minutes');
  clock.now += 1;
  await engine.check();
  assert.deepEqual(await other(), { filename: '4321.arbora', reason });
  clock.now += 10 * fiveMinutes;
  await engine.check();
  assert.deepEqual(await other(), { filename: '4321.arbora', reason }, 'stays once shown');
});

test('SYNC-F12, F18: a damaged file (text that is not a session file) follows the same 5-minute rule', async (t) => {
  const { engine, clock, other, damaged } = await setup(t);
  damaged(100, 20);
  await engine.check();
  clock.now += 2 * 60_000;
  await engine.check();
  assert.equal(await other(), undefined);
  clock.now += 3 * 60_000;
  await engine.check();
  assert.deepEqual(await other(), { filename: '4321.arbora', reason });
});

test('SYNC-F18: a changed size or change time resets the timer', async (t) => {
  const { engine, clock, other, broken } = await setup(t);
  broken(100, 20);
  await engine.check();
  clock.now += 4 * 60_000;
  broken(100, 21); // size changed
  await engine.check();
  clock.now += 4 * 60_000;
  await engine.check();
  assert.equal(await other(), undefined, '8 minutes in total, but only 4 for this file');
  broken(101, 21); // change time changed
  await engine.check();
  clock.now += 4 * 60_000;
  await engine.check();
  assert.equal(await other(), undefined);
  clock.now += 60_000;
  await engine.check();
  assert.deepEqual(await other(), { filename: '4321.arbora', reason });
  clock.now += 1000;
  broken(102, 21); // changed after the reason is shown: reset, reason cleared
  await engine.check();
  assert.equal(await other(), undefined);
  clock.now += fiveMinutes;
  await engine.check();
  assert.deepEqual(await other(), { filename: '4321.arbora', reason });
});

test('SYNC-F18: the timer is kept per file name', async (t) => {
  const { engine, clock, entries, other, broken } = await setup(t);
  broken(100, 20);
  entries.set('5555.arbora', { name: '5555.arbora', kind: 'file', text: undefined, revision: '100:20' });
  await engine.check();
  clock.now += 4 * 60_000;
  entries.set('5555.arbora', { name: '5555.arbora', kind: 'file', text: undefined, revision: '101:20' });
  await engine.check();
  clock.now += 60_000;
  await engine.check();
  assert.deepEqual(await other(), { filename: '4321.arbora', reason });
  const second = (await engine.view({ devices: true })).devices.find(({ filename }) => filename === '5555.arbora');
  assert.equal(second, undefined);
});

test('SYNC-F18: once readable again the tabs show and the timer starts over', async (t) => {
  const { engine, clock, entries, good, other, broken } = await setup(t);
  broken(100, 20);
  await engine.check();
  clock.now += fiveMinutes;
  await engine.check();
  assert.equal((await other()).reason, reason);
  entries.set('4321.arbora', { name: '4321.arbora', kind: 'file', text: good, revision: '200:' + good.length });
  await engine.check();
  const shown = await other();
  assert.equal(shown.reason, undefined);
  assert.equal(shown.name, 'Synthetic Own');
  assert.ok(shown.document.trees.windows[0].trees[0].children.length);
  // Broken again later: the 5 minutes start from the new first sighting.
  clock.now += 60_000;
  broken(300, 20);
  await engine.check();
  clock.now += 4 * 60_000;
  await engine.check();
  assert.equal((await other()).reason, undefined, 'the previous good copy stays during the first 5 minutes');
  clock.now += 60_000;
  await engine.check();
  assert.equal((await other()).reason, reason);
});

test('SYNC-F18: the reason goes when the same file (same size and time) is readable again', async (t) => {
  const { engine, clock, entries, good, other, broken } = await setup(t);
  broken(100, good.length);
  await engine.check();
  clock.now += fiveMinutes;
  await engine.check();
  assert.equal((await other()).reason, reason);
  entries.set('4321.arbora', { name: '4321.arbora', kind: 'file', text: good, revision: '100:' + good.length });
  await engine.check();
  assert.equal((await other()).reason, undefined);
});

test('SYNC-F12: temporary files of sync tools are ignored and unreadable files are retried by the folder', async () => {
  const { isDeviceFile } = await import('../../src/sync/sync-files.js');
  const { openSyncFolder } = await import('../../src/sync/sync-folder.js');
  for (const name of ['~syncthing~3fa7.arbora.tmp', '~syncthing~3fa7.tmp', '.syncthing.3fa7.arbora.tmp', '.syncthing.3fa7.tmp']) {
    assert.equal(isDeviceFile(name), false, name);
  }
  const handle = (kind, file, error) => ({
    kind,
    async getFile() { if (error) throw Object.assign(new Error('synthetic'), { name: error }); return file; },
  });
  const file = { lastModified: 5, size: 7, text: async () => 'x' };
  const directory = {
    queryPermission: async () => 'granted',
    async *entries() {
      yield ['~syncthing~3fa7.arbora.tmp', handle('file', file)];
      yield ['.syncthing.3fa7.arbora.tmp', handle('file', file)];
      yield ['3fa7.arbora', handle('file', file)];
      yield ['4321.arbora', handle('file', null, 'NotReadableError')];
    },
  };
  const folder = openSyncFolder({ directory });
  const entries = await folder.list();
  assert.deepEqual([...entries.keys()], ['3fa7.arbora', '4321.arbora']);
  const previous = new Map([['3fa7.arbora', { revision: '5:7' }], ['4321.arbora', { revision: undefined }]]);
  const names = folder.changes(entries, previous).map(([name]) => name);
  assert.deepEqual(names, ['4321.arbora'], 'the unopenable file is listed at every check');
  assert.equal(await folder.read(entries.get('4321.arbora')), null);
});
