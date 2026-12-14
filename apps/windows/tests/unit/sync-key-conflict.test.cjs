'use strict';

// SF2: YL7, YK6 (Sync Functions List v1.3), Session File Format 8.2.
// SYNC-F10 and SYNC-F17 use a fake clock; nothing waits for real minutes.
const assert = require('node:assert/strict');
const test = require('node:test');

const message = 'Possible sync conflict in your sync folder. Please check it.';
const fiveMinutes = 5 * 60_000;
const conflictName = 'key.sync-conflict-20261202-031500-ABCDEFG.arbora-key';

async function setup(t) {
  globalThis.chrome = { storage: { local: { get: async () => ({}) } } };
  t.after(() => { delete globalThis.chrome; });
  const { createSyncEngine } = await import('../../src/sync/sync-engine.js');
  const { keyFile } = await import('../../src/sync/sync-files.js');
  const { createMasterCredential, newPassphraseKey } = await import('../../src/shared/session-crypto.js');
  const { createLiveState, createWindow, createTab } = await import('../../src/shared/live-model.js');
  const passphrase = 'Synthetic key conflict passphrase';
  let credential = await createMasterCredential(await newPassphraseKey(passphrase, passphrase));
  const other = await createMasterCredential(await newPassphraseKey('Synthetic other phrase', 'Synthetic other phrase'));
  const device = { deviceId: '1234', deviceName: 'Synthetic Own', installKey: btoa('a'.repeat(16)), appVersion: '0.5.0' };
  const state = createLiveState();
  const window = createWindow();
  window.trees[0].children.push(createTab({ url: 'data:,key-conflict', title: 'Tab' }));
  state.windows.push(window);
  const clock = { now: 1_000_000 };
  let connection;
  let downloaded = new Map();
  const entries = new Map();
  const deleted = [];
  const writes = [];
  const adopted = [];
  const location = {
    list: () => new Map(entries),
    read: (entry) => entry?.text,
    write(name, text) {
      writes.push(name);
      entries.set(name, { name, kind: 'file', text, revision: `${writes.length}:${text.length}` });
    },
    delete(name) { deleted.push(name); entries.delete(name); return true; },
    changes: (candidates, previous) => [...candidates].filter(([name, entry]) => entry.revision !== previous.get(name)?.revision),
  };
  // A new engine over the same stored connection is a browser restart.
  const start = () => createSyncEngine({
    openStorage: () => ({
      connection: () => structuredClone(connection),
      saveConnection: (value) => { connection = structuredClone(value); },
      downloads: () => new Map(downloaded),
      saveDownloads: (value) => { downloaded = new Map(value); },
      picked: () => ({ kind: 'synthetic' }),
      disconnect: () => { connection = undefined; },
      close() {},
    }),
    openSessions: () => ({
      syncContext: () => ({ device, credential }),
      adoptSyncKey(lock, passphrase) {
        assert.equal(passphrase, undefined);
        assert.equal(lock.master.keyId, credential.master.keyId);
        adopted.push(lock);
        credential = { ...credential, ...lock };
      },
      close() {},
    }),
    openLocation: () => location,
    snapshot: () => state,
    validateLocation() {},
    unavailable: () => false,
    now: () => clock.now,
  });
  let engine = start();
  await engine.connect('synthetic');
  const put = (name, text, mtime = clock.now) => entries.set(name, {
    name, kind: 'file', text, revision: `${mtime}:${Buffer.byteLength(text)}`,
  });
  const copyText = JSON.stringify(keyFile(other, '4321.arbora', new Date(clock.now + 60_000).toISOString()));
  return {
    get engine() { return engine; }, restart: () => { engine = start(); return engine; },
    clock, entries, deleted, writes, adopted, put, copyText, state, connection: () => connection,
    credential: () => credential,
  };
}

test('SYNC-F10: key.arbora-key is used and a key-file conflict copy is ignored and never deleted', async (t) => {
  const ctx = await setup(t);
  const canonical = ctx.entries.get('key.arbora-key').text;
  ctx.put(conflictName, ctx.copyText); // a newer, different key in the copy
  ctx.deleted.length = 0;
  ctx.writes.length = 0;
  for (const step of ['check', 'check', 'upload']) {
    ctx.clock.now += 61_000;
    if (step === 'upload') { ctx.state.windows[0].trees[0].children[0].title = 'Changed'; await ctx.engine.changed(); ctx.clock.now += 61_000; }
    await ctx.engine[step]();
  }
  assert.equal(ctx.entries.get('key.arbora-key').text, canonical, 'key.arbora-key is not replaced by the copy');
  assert.equal(ctx.entries.get(conflictName).text, ctx.copyText, 'the copy is untouched');
  assert.deepEqual(ctx.deleted, []);
  assert.ok(!ctx.writes.includes('key.arbora-key'), 'key.arbora-key not rewritten');
  const view = await ctx.engine.view({ devices: true });
  assert.equal(view.reset, undefined, 'the copy does not ask for a new passphrase');
  assert.equal(view.notice, undefined, 'the copy is not followed');
});

test('SYNC-F10: a conflict copy is never deleted after 5 minutes, after a restart, or by Disconnect', async (t) => {
  const ctx = await setup(t);
  ctx.put(conflictName, ctx.copyText);
  ctx.put('keyboard-backup.arbora-key', ctx.copyText);
  await ctx.engine.check();
  ctx.clock.now += fiveMinutes + 1;
  await ctx.engine.check();
  let engine = ctx.restart();
  await engine.check();
  ctx.clock.now += 3_600_000;
  await engine.changed({ startup: true });
  await engine.upload();
  await engine.check();
  assert.deepEqual(ctx.deleted, []);
  assert.ok(ctx.entries.has(conflictName) && ctx.entries.has('keyboard-backup.arbora-key'));
  const { connectionId } = await engine.view({ devices: 'summary' });
  await engine.disconnect(true, connectionId);
  assert.deepEqual(ctx.deleted.sort(), ['1234.arbora', 'key.arbora-key'], 'Disconnect removes only this device and key.arbora-key');
  assert.ok(ctx.entries.has(conflictName) && ctx.entries.has('keyboard-backup.arbora-key'), 'conflict copies stay');
});

test('SYNC-F17: the message shows only after 5 minutes (fake clock), again after a restart, and goes with the copy', async (t) => {
  const ctx = await setup(t);
  assert.equal((await ctx.engine.view({})).keyConflict, undefined);
  ctx.put(conflictName, ctx.copyText);
  await ctx.engine.check();
  assert.equal((await ctx.engine.view({})).keyConflict, undefined, 'not at once');
  ctx.clock.now += fiveMinutes - 1;
  await ctx.engine.check();
  assert.equal((await ctx.engine.view({})).keyConflict, undefined, 'not just under 5 minutes');
  ctx.clock.now += 1;
  await ctx.engine.check();
  assert.equal((await ctx.engine.view({})).keyConflict, true);
  // After a browser start the copy is still there: the message shows again.
  const engine = ctx.restart();
  assert.equal((await engine.view({})).keyConflict, true, 'shown again after a restart');
  await engine.check();
  assert.equal((await engine.view({})).keyConflict, true);
  // The user deletes the copy: the message goes.
  ctx.entries.delete(conflictName);
  await engine.check();
  assert.equal((await engine.view({})).keyConflict, undefined);
  // A new copy starts a new 5 minutes.
  ctx.put(conflictName, ctx.copyText);
  await engine.check();
  assert.equal((await engine.view({})).keyConflict, undefined);
  ctx.clock.now += fiveMinutes;
  await engine.check();
  assert.equal((await engine.view({})).keyConflict, true);
});

test('SYNC-F19: a damaged canonical lock is retried while uploads and downloads keep syncing', async (t) => {
  const ctx = await setup(t);
  const { keyFile, keyFilename, keyLock, readDeviceFile, syncDocument } = await import('../../src/sync/sync-files.js');
  const { encryptSession, newPassphraseKey, parseSessionFile, relockMaster } = await import('../../src/shared/session-crypto.js');
  const current = ctx.credential();
  const phrase = 'Synthetic changed key file phrase';
  const changed = await relockMaster(current, await newPassphraseKey(phrase, phrase));
  const key = keyFile(changed, '4321.arbora', new Date(ctx.clock.now).toISOString());
  const bad = JSON.stringify({ ...key, master: { ...key.master, key: btoa('a'.repeat(47)) } });
  ctx.put(keyFilename, bad);
  const device = { deviceId: '4321', deviceName: 'Synthetic Peer', installKey: btoa('b'.repeat(16)), appVersion: '0.5.0' };
  ctx.put('4321.arbora', await encryptSession(await syncDocument(ctx.state, device), changed));

  const { engine } = ctx;
  const status = (takeNotice = false) => engine.view({ devices: true, takeNotice });
  await engine.check();
  assert.equal((await status()).devices[0].name, device.deviceName, 'the peer file was downloaded');
  assert.equal((await status()).keyConflict, undefined);
  ctx.state.windows[0].trees[0].children[0].title = 'Uploaded during damage';
  await engine.changed();
  ctx.clock.now += 60_000;
  await engine.upload();
  const own = ctx.entries.get('1234.arbora').text;
  assert.deepEqual(parseSessionFile(own).header.master, current.master);
  assert.equal((await readDeviceFile(own, current)).trees.windows[0].trees[0].children[0].title, 'Uploaded during damage');
  assert.deepEqual(ctx.adopted, []);
  assert.deepEqual(ctx.deleted, []);
  assert.equal(ctx.entries.get(keyFilename).text, bad);

  ctx.clock.now += fiveMinutes - 60_000 - 1;
  await engine.check();
  assert.equal((await status()).keyConflict, undefined);
  ctx.clock.now++;
  assert.equal((await status()).keyConflict, undefined, 'waits for a failed recheck');
  await engine.check();
  assert.equal((await status()).keyConflict, true);
  assert.equal((await status()).notice, undefined);
  assert.equal((await status()).reset, undefined);

  // Both mtime-only and size-only changes restart the grace period.
  const mtime = ctx.clock.now;
  ctx.put(keyFilename, bad, mtime);
  await engine.check();
  assert.equal((await status()).keyConflict, undefined);
  ctx.clock.now += fiveMinutes - 1;
  ctx.put(keyFilename, bad + ' ', mtime);
  await engine.check();
  ctx.clock.now++;
  await engine.check();
  assert.equal((await status()).keyConflict, undefined);
  ctx.clock.now += fiveMinutes - 1;
  await engine.check();
  assert.equal((await status()).keyConflict, true);
  assert.deepEqual(ctx.adopted, []);

  ctx.put(keyFilename, JSON.stringify(key));
  await engine.check();
  assert.deepEqual(ctx.adopted, [keyLock(key)]);
  assert.match((await status(true)).notice, /Your Arbora passphrase was changed on Synthetic Peer at /);
  assert.equal((await status()).notice, undefined);
  assert.equal((await status()).keyConflict, undefined);
  assert.deepEqual(ctx.deleted, []);

  ctx.put(keyFilename, ctx.copyText);
  await engine.check();
  assert.match((await status()).reset, /^Encryption was reset on Synthetic Peer\./);
  assert.equal((await status()).keyConflict, undefined);
  assert.deepEqual(ctx.adopted, [keyLock(key)]);
});

test('SYNC-F19: key-file shape checks reject unsupported settings, wrong sizes and missing fields', async (t) => {
  const ctx = await setup(t);
  const { keyFilename, readKeyFile } = await import('../../src/sync/sync-files.js');
  const valid = JSON.parse(ctx.entries.get(keyFilename).text);
  for (const iterations of [100_000, 10_000_000]) {
    const key = { ...valid, kdf: { ...valid.kdf, iterations } };
    assert.deepEqual(readKeyFile(JSON.stringify(key)), key);
  }
  for (const [label, invalid] of [
    ['wrong marker', { ...valid, magic: 'ARBORA' }],
    ['unknown format', { ...valid, format: 2 }],
    ['missing key ID', { ...valid, keyId: undefined }],
    ['short key ID', { ...valid, keyId: btoa('a'.repeat(15)) }],
    ['unknown KDF', { ...valid, kdf: { ...valid.kdf, alg: 'PBKDF2-SHA1' } }],
    ...[99_999, 10_000_001, 600_000.5, '600000'].map((iterations) =>
      [`rounds ${iterations}`, { ...valid, kdf: { ...valid.kdf, iterations } }]),
    ['long salt', { ...valid, kdf: { ...valid.kdf, salt: btoa('a'.repeat(17)) } }],
    ['unknown cipher', { ...valid, master: { ...valid.master, alg: 'AES-GCM-128' } }],
    ['short IV', { ...valid, master: { ...valid.master, iv: btoa('a'.repeat(11)) } }],
    ['long key', { ...valid, master: { ...valid.master, key: btoa('a'.repeat(4096)) } }],
    ['malformed base64', { ...valid, master: { ...valid.master, key: '!'.repeat(64) } }],
    ['missing lock', { ...valid, master: undefined }],
  ]) {
    assert.throws(() => readKeyFile(JSON.stringify(invalid)), label);
  }
  assert.throws(() => readKeyFile('{'));
});

test('YL7: a conflict copy of the device\'s own sync file is still deleted at its next upload; others are left', async (t) => {
  const ctx = await setup(t);
  const own = ctx.entries.get('1234.arbora').text;
  ctx.put('1234.sync-conflict-20261202-031500-ABCDEFG.arbora', own);
  ctx.put('4321.sync-conflict-20261202-031500-ABCDEFG.arbora', own);
  ctx.put(conflictName, ctx.copyText);
  ctx.deleted.length = 0;
  ctx.state.windows[0].trees[0].children[0].title = 'Changed';
  await ctx.engine.changed();
  ctx.clock.now += 61_000;
  await ctx.engine.upload();
  assert.deepEqual(ctx.deleted, ['1234.sync-conflict-20261202-031500-ABCDEFG.arbora']);
  assert.ok(ctx.entries.has(conflictName));
});

test('YL7: which names are key-file conflict copies', async () => {
  const { isKeyConflict } = await import('../../src/sync/sync-files.js');
  assert.equal(isKeyConflict(conflictName), true);
  assert.equal(isKeyConflict('key (Synthetic conflicted copy).arbora-key'), true);
  assert.equal(isKeyConflict('key.arbora-key'), false);
  assert.equal(isKeyConflict('other.arbora-key'), false);
  assert.equal(isKeyConflict('key.sync-conflict-x.arbora'), false);
});

test('YL7: the panel bar shows the message with a Fix link to Settings > Sync', async () => {
  const { readFileSync } = require('node:fs');
  const source = readFileSync(require('node:path').join(__dirname, '../../src/panel/sync-status.js'), 'utf8');
  assert.ok(source.includes(`'${message}'`));
  assert.ok(source.includes('state.keyConflict'));
  assert.ok(source.includes("settings.html#sync-folder"));
});
