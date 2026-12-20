'use strict';
/* Android sync: crypto, document, engine and a round trip with the Windows readers. Synthetic data only. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const {pathToFileURL} = require('node:url');

const EXT = path.resolve(__dirname, '..');
const WINDOWS = path.resolve(EXT, '..', 'windows', 'src');
for (const file of ['sync-crypto.js', 'sync-files.js', 'tab-favicons.js', 'sync-document.js', 'sync-location.js', 'sync-store.js', 'sync-engine.js']) {
  vm.runInThisContext(fs.readFileSync(path.join(EXT, file), 'utf8'), {filename: file});
}
const C = globalThis.ArboraSyncCrypto;
const F = globalThis.ArboraSyncFiles;
const D = globalThis.ArboraSyncDocument;
const {createEngine, settleTime, uploadInterval, unreadableAfter} = globalThis.ArboraSyncEngine;
const {memoryStore} = globalThis.ArboraSyncStore;

const PASS = 'correct horse battery staple';
const PASS2 = 'a different pass phrase 22';

const tab = (id, index, extra = {}) => ({id, windowId: 1, groupId: -1, index, title: 'Title ' + id,
  url: `https://example.test/${id}`, pinned: false, active: false, discarded: false, ...extra});
const live = (tabs, stacks = []) => ({tabs, stacks, metadataAvailable: true});

// A shared in-memory folder. Each engine gets its own view with its own clock for revisions.
function fakeFolder() {
  const files = new Map();
  let clock = 1;
  const api = {
    files,
    set: (name, text) => files.set(name, {text, revision: `${clock++}:${text.length}`}),
    location() {
      return {
        async list() {
          return new Map([...files].filter(([name]) => F.isDeviceFile(name) || name === F.keyFilename)
            .map(([name, f]) => [name, {kind: 'file', file: true, revision: f.revision, name}]));
        },
        changes: (entries, previous) => [...entries].filter(([name, entry]) => entry.revision !== previous.get(name)?.revision),
        async read(entry) { return files.get(entry.name)?.text ?? null; },
        async write(name, text) { api.set(name, text); api.writes.push(name); },
        async delete(name) { return files.delete(name); },
      };
    },
    writes: [],
  };
  return api;
}

function phone(folder, {name, getTabs, time = {now: 1_000_000}} = {}) {
  const store = memoryStore();
  let tabs = getTabs ?? [tab(1, 0)];
  const engine = createEngine({
    store, openLocation: () => folder.location(), getLive: async () => { const value = typeof tabs === 'function' ? tabs() : tabs; return Array.isArray(value) ? live(value) : value; },
    appVersion: '0.5.0', now: () => time.now, schedule: async () => {},
  });
  return {store, engine, time, setTabs: value => { tabs = value; },
    pick: async () => { await store.stage('x', {directory: {}}); },
    async join(values) {
      await store.stage('x', {directory: {}});
      return engine.connect('x', values);
    }};
}

const setup = {mode: 'setup', passphrase: PASS, repeat: PASS};

test('crypto: a file round-trips and the wrong key is refused', async () => {
  const credential = await C.createMasterCredential(await C.newPassphraseKey(PASS, PASS));
  const text = await C.encryptSession({hello: 'world'}, credential);
  assert.deepEqual(await C.decryptSession(C.parseSessionFile(text), credential), {hello: 'world'});
  const other = await C.createMasterCredential(await C.newPassphraseKey(PASS2, PASS2));
  await assert.rejects(C.decryptSession(C.parseSessionFile(text), other), /Wrong passphrase/);
  assert.throws(() => C.validatePassphrase('short', 'short'), /16 to 60/);
  assert.throws(() => C.validatePassphrase(PASS, PASS2), /must match/);
  assert.throws(() => C.parseSessionFile('not a file'), /isn't an Arbora session file/);
});

test('crypto: joining with the passphrase gives the same master key; a wrong passphrase fails', async () => {
  const first = await C.createMasterCredential(await C.newPassphraseKey(PASS, PASS));
  const joined = await C.importMasterCredential(F.keyLock({kdf: first.kdf, master: first.master, keyId: first.master.keyId}), PASS);
  const text = await C.encryptSession({n: 1}, first);
  assert.deepEqual(await C.decryptSession(C.parseSessionFile(text), joined), {n: 1});
  await assert.rejects(C.importMasterCredential({kdf: first.kdf, master: first.master}, PASS2), /Wrong passphrase/);
});

test('document: stacks become folders, loose tabs stay under the Default Tree', () => {
  const device = {deviceId: 'ab12', deviceName: 'Android ab12', installKey: C.encodeBase64(C.randomBytes(16)), appVersion: '0.5.0'};
  const document = D.build(live([
    tab(10, 0), tab(11, 1, {groupId: 7, active: true}), tab(12, 2, {groupId: 7}), tab(13, 3, {groupId: 9}),
    tab(14, 4, {url: '', pendingUrl: 'https://pending.test/'}), tab(15, 5, {groupId: 7}),
  ], [{key: '1:7', title: 'Reading'}]), device, {newId: () => '00000000-0000-4000-8000-000000000001'});
  const [window] = document.trees.windows;
  assert.equal(document.trees.windows.length, 1);
  assert.equal(window.active, 't11');
  const [tree] = window.trees;
  assert.equal(tree.name, 'Default');
  assert.equal(tree.isDefault, true);
  assert.deepEqual(tree.children.map(node => node.kind === 'tab' ? node.id : node.name), ['t10', 'Reading', 'Untitled stack', 't14']);
  assert.deepEqual(tree.children[1].children.map(node => node.id), ['t11', 't12', 't15']);
  assert.equal(tree.children[3].url, 'https://pending.test/');
  assert.deepEqual(document.info.summary, {tabs: 6, trees: 1, windows: 1});
  assert.equal(document.info.platform, 'android');
  assert.equal(Object.hasOwn(document, 'closed'), false);
  const copy = D.read(JSON.parse(JSON.stringify(document)));
  assert.equal(copy.info.tabs, 6);
  assert.equal(copy.windows[0].trees[0].children[1].name, 'Reading');
});

test('document: no tabs gives no windows, and a damaged document is refused', () => {
  const device = {deviceId: 'ab12', deviceName: 'Android ab12', installKey: C.encodeBase64(C.randomBytes(16)), appVersion: '0.5.0'};
  const empty = D.build(live([]), device);
  assert.deepEqual(empty.trees.windows, []);
  assert.doesNotThrow(() => D.read(JSON.parse(JSON.stringify(empty))));
  const bad = JSON.parse(JSON.stringify(D.build(live([tab(1, 0)]), device)));
  bad.trees.windows[0].trees[0].name = 'Other';
  assert.throws(() => D.read(bad), /couldn't read the session data/);
});

test('Windows reads a file written by Android, and Android reads one written by Windows', async () => {
  const [{readDeviceFile}, windowsCrypto, windowsDocument] = await Promise.all([
    import(pathToFileURL(path.join(WINDOWS, 'sync', 'sync-files.js'))),
    import(pathToFileURL(path.join(WINDOWS, 'shared', 'session-crypto.js'))),
    import(pathToFileURL(path.join(WINDOWS, 'shared', 'session-document.js'))),
  ]);
  // Android writes; Windows opens with its own credential from the same key lock.
  const folder = fakeFolder();
  const a = phone(folder, {getTabs: [tab(1, 0), tab(2, 1, {groupId: 4})]});
  await a.join(setup);
  const key = F.readKeyFile(folder.files.get(F.keyFilename).text);
  const windowsCredential = await windowsCrypto.importMasterCredential(F.keyLock(key), PASS);
  const own = [...folder.files].find(([name]) => F.isDeviceFile(name));
  const parsed = await readDeviceFile(own[1].text, windowsCredential);
  assert.equal(parsed.info.platform, 'android');
  assert.equal(parsed.trees.windows[0].trees[0].children.length, 2);
  // Windows writes; Android opens.
  const windowsDevice = {deviceId: 'cd34', deviceName: 'Windows cd34', installKey: windowsCrypto.encodeBase64(windowsCrypto.randomBytes(16)), appVersion: '1.0.0'};
  const snapshot = {windows: [{id: 'w1', expanded: true, excluded: false, active: 'a', trees: [{id: 'tr', kind: 'tree', name: 'Default',
    isDefault: true, iconId: null, color: null, expanded: true, children: [{id: 'a', kind: 'tab', url: 'https://w.test/', title: 'W', customName: null}]}]}],
  closed: {groups: []}};
  const document = await windowsDocument.buildSessionDocument(snapshot, {fileType: 'current', platform: 'windows'}, windowsDevice, async () => new Map(), {sync: true});
  const text = await windowsCrypto.encryptSession(document, windowsCredential);
  const credential = await a.store.credential();
  const read = D.read(await C.decryptSession(C.parseSessionFile(text), credential));
  assert.equal(read.info.platform, 'windows');
  assert.equal(read.windows[0].trees[0].children[0].url, 'https://w.test/');
});

test('Tree icons travel both ways between Windows and Android sync files', async () => {
  const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';
  const windowsDocument = await import(pathToFileURL(path.join(WINDOWS, 'shared', 'session-document.js')));
  const windowsDevice = {deviceId: 'cd34', deviceName: 'Windows cd34', installKey: C.encodeBase64(C.randomBytes(16)), appVersion: '1.0.0'};
  const tree = (id, name, iconId, isDefault = false) => ({id, kind: 'tree', name, isDefault, iconId, color: isDefault ? null : '#336699', expanded: true,
    children: [{id: id + '-tab', kind: 'tab', url: 'https://' + id + '.test/', title: 'T', customName: null}]});
  const snapshot = {windows: [{id: 'w1', expanded: true, excluded: false, active: null,
    trees: [tree('d', 'Default', null, true), tree('e', 'Emoji', 'k-emoji'), tree('i', 'Image', 'k-image')]}], closed: {groups: []}};
  const liveIcons = new Map([['k-emoji', {type: 'emoji', text: '🌳'}], ['k-image', {type: 'image', mime: 'image/png', data: PNG}]]);
  const document = await windowsDocument.buildSessionDocument(snapshot, {fileType: 'current', platform: 'windows'}, windowsDevice, async () => liveIcons, {sync: true});
  // Android keeps both icons, and the Tree colour.
  const read = D.read(JSON.parse(JSON.stringify(document)));
  const [, emojiTree, imageTree] = read.windows[0].trees;
  assert.deepEqual(read.icons[emojiTree.iconId], {emoji: '🌳'});
  assert.deepEqual(read.icons[imageTree.iconId], {mime: 'image/png', data: PNG});
  assert.equal(emojiTree.color, '#336699');
  // Session File Format §3.4: an entry with both an emoji and an image, or neither, is a missing icon.
  assert.equal(D.iconEntry({emoji: '🌳', mime: 'image/png', data: PNG}), null);
  assert.equal(D.iconEntry({emoji: '🌳', data: PNG}), null);
  assert.equal(D.iconEntry({}), null);
  // Exactly one emoji (§3.4, v0.12): skin tones, ZWJ sequences, flags and keycaps count as one; two emoji or text don't.
  for (const one of ['🌳', '⭐', '👍🏽', '👩‍💻', '🇧🇷', '#️⃣', '❤️']) assert.deepEqual(D.iconEntry({emoji: one}), {emoji: one}, one);
  for (const bad of ['🌳🌳', 'A', 'ab', '<b>', '', '🌳 ']) assert.equal(D.iconEntry({emoji: bad}), null, JSON.stringify(bad));
  // Only PNG, SVG and ICO images are read from a sync file (§3.4); WebP is a missing icon.
  assert.equal(D.iconEntry({mime: 'image/webp', data: PNG}), null);
  assert.deepEqual(D.iconEntry({mime: 'image/x-icon', data: PNG}), {mime: 'image/x-icon', data: PNG});
  // A missing icon entry is dropped, not an error.
  const broken = JSON.parse(JSON.stringify(document));
  broken.icons = {};
  assert.equal(D.read(broken).windows[0].trees[1].iconId, undefined);
  // Android "My trees" uploads its Tree icons in a form Windows reads.
  const session = {inboxId: 'in', folders: [
      {id: 'in', parentId: null, order: 0, type: 'inbox', name: 'Inbox', icon: null, color: null},
      {id: 'f-emoji', parentId: null, order: 1, type: 'tree', name: 'Emoji', icon: {type: 'unicode', value: '🌳'}, color: null},
      {id: 'f-image', parentId: null, order: 2, type: 'tree', name: 'Image', icon: {type: 'asset', assetId: 'a1'}, color: '#aabbcc'}],
    activeTabs: [{id: 'x', folderId: 'f-emoji', order: 0, url: 'https://x.test/', title: 'X', customLabel: null}],
    assets: [{id: 'a1', mime: 'image/png', base64: PNG}]};
  const phone = {deviceId: 'ab12', deviceName: 'Phone', installKey: C.encodeBase64(C.randomBytes(16)), appVersion: '0.8.3'};
  const built = D.buildFromTrees(session, phone);
  const windowsRead = windowsDocument.readSessionDocument(JSON.parse(JSON.stringify(built)), {sync: true});
  const [, wEmoji, wImage] = windowsRead.trees.windows[0].trees;
  assert.deepEqual(windowsRead.icons[wEmoji.iconId], {emoji: '🌳'});
  assert.deepEqual(windowsRead.icons[wImage.iconId], {mime: 'image/png', data: PNG});
  // A changed icon changes the digest, so it uploads.
  const before = await D.digest(built);
  session.folders[1].icon = {type: 'unicode', value: '🍀'};
  assert.notEqual(await D.digest(D.buildFromTrees(session, phone)), before);
});

test('engine: the first phone creates the key file and its sync file; nothing is written when nothing changed', async () => {
  const folder = fakeFolder();
  const a = phone(folder);
  assert.deepEqual(await a.join({}), {needs: 'setup'});
  assert.deepEqual(await a.join(setup), {connected: true});
  const names = [...folder.files.keys()].sort();
  assert.equal(names.length, 2);
  assert.ok(names.includes(F.keyFilename));
  const deviceFile = names.find(name => F.isDeviceFile(name));
  const view = await a.engine.view();
  assert.equal(view.connected, true);
  assert.equal(view.filename, deviceFile);
  assert.equal(view.lastRead.tabs, 1);
  const writes = folder.writes.length;
  a.time.now += uploadInterval + 1;
  await a.engine.changed();
  a.time.now += settleTime + 1;
  await a.engine.upload();
  assert.equal(folder.writes.length, writes, 'no change, no write');
  a.setTabs([tab(1, 0), tab(2, 1)]);
  a.time.now += uploadInterval + 1;
  await a.engine.changed();
  a.time.now += settleTime + 1;
  await a.engine.upload();
  assert.equal(folder.writes.length, writes + 1, 'a new tab is written once');
  assert.equal(folder.writes.at(-1), deviceFile);
  assert.equal((await a.engine.view()).lastRead.tabs, 2);
});

test('engine: the upload waits for the settle time and the one-a-minute limit', async () => {
  const folder = fakeFolder();
  const a = phone(folder);
  await a.join(setup);
  const writes = folder.writes.length;
  a.setTabs([tab(1, 0), tab(3, 1)]);
  a.time.now += 1000;
  await a.engine.changed();
  await a.engine.upload();
  assert.equal(folder.writes.length, writes, 'too soon after the last upload');
  a.time.now += uploadInterval + settleTime;
  await a.engine.upload();
  assert.equal(folder.writes.length, writes + 1);
});

test('engine: a second phone joins with the passphrase and sees the first phone\'s tabs', async () => {
  const folder = fakeFolder();
  const a = phone(folder, {getTabs: [tab(1, 0, {title: 'First phone tab'}), tab(2, 1, {groupId: 3})]});
  await a.join(setup);
  const b = phone(folder, {getTabs: [tab(9, 0)]});
  assert.deepEqual(await b.join({}), {needs: 'join'});
  await assert.rejects(b.join({mode: 'join', passphrase: PASS2}), /Wrong passphrase/);
  assert.deepEqual(await b.join({mode: 'join', passphrase: PASS}), {connected: true});
  const seen = await b.engine.view({devices: true});
  assert.equal(seen.devices.length, 1);
  assert.equal(seen.devices[0].platform, 'android');
  assert.equal(seen.devices[0].tabs, 2);
  assert.equal(seen.devices[0].windows[0].trees[0].children[0].title, 'First phone tab');
  assert.equal(seen.devices.some(device => device.filename === seen.filename), false, 'never shows itself');
  // The first phone sees the second after its next check.
  await a.engine.check();
  assert.equal((await a.engine.view({devices: true})).devices.length, 1);
});

test('a Windows sync file renders validated tab icons on Android without changing the base reader', async () => {
  const folder = fakeFolder();
  const receiver = phone(folder);
  await receiver.join(setup);
  const {encryptSession} = await import(pathToFileURL(path.join(WINDOWS, 'shared/session-crypto.js')));
  const {captureTabFavicons} = await import(pathToFileURL(path.join(WINDOWS, 'sync/tab-favicons.js')));
  const credential = await receiver.store.credential();
  const doc = D.build(live([tab(1, 0), tab(2, 1, {url: 'about:blank'})]), {
    deviceId:'abcd', deviceName:'Synthetic sender', installKey:btoa('s'.repeat(16)), appVersion:'0.9.9',
  });
  doc.info.platform = 'windows';
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAYAAABzenr0AAAAL0lEQVR4nO3OIQEAAAgDMMIRjnB0ghg3E/Ornr2kEhAQEBAQEBAQEBAQEBAQSAceyutcl27q+AMAAAAASUVORK5CYII=',
    'base64',
  );
  const androidWrite = await globalThis.ArboraTabFavicons.captureTabFavicons(structuredClone(doc), async () => png);
  await captureTabFavicons(doc, async () => png);
  assert.deepEqual(androidWrite, doc, 'Windows and Android write the same optional fields');
  const id = doc.trees.windows[0].trees[0].children[0].faviconId;
  const bad = 'f'.repeat(64);
  doc.trees.windows[0].trees[0].children[1].faviconId = bad;
  doc.tabFavicons[bad] = 'not a PNG';

  folder.set('abcd.arbora', await encryptSession(doc, credential));
  await receiver.engine.check();
  const {devices} = await receiver.engine.view({devices:true});
  const record = devices.find(device => device.filename === 'abcd.arbora');
  assert.deepEqual(record.tabFavicons, {[id]:png.toString('base64')});
  assert.deepEqual(record.windows[0].trees[0].children.map(tab => tab.faviconId), [id, undefined]);
  const base = D.read(doc);
  assert.equal(base.info.tabs, 2);
  assert.equal(base.tabFavicons, undefined);
  assert.ok(base.windows[0].trees[0].children.every(tab => tab.faviconId === undefined));
});

test('engine: a changed passphrase lock is followed; Reset encryption asks for the new passphrase', async () => {
  const folder = fakeFolder();
  const a = phone(folder);
  await a.join(setup);
  const b = phone(folder, {getTabs: [tab(8, 0)]});
  await b.join({mode: 'join', passphrase: PASS});
  // Windows-style passphrase change: same master key, new lock.
  const key = F.readKeyFile(folder.files.get(F.keyFilename).text);
  const credential = await b.store.credential();
  const masterKey = await crypto.subtle.unwrapKey('raw', C.decodeBase64(credential.deviceLock.key, 48), credential.deviceKey,
    {name: 'AES-GCM', iv: C.decodeBase64(credential.deviceLock.iv, 12)}, {name: 'AES-GCM', length: 256}, true, ['wrapKey', 'unwrapKey']);
  const next = await C.newPassphraseKey(PASS2, PASS2);
  const iv = C.randomBytes(12);
  const wrapped = await crypto.subtle.wrapKey('raw', masterKey, next.key, {name: 'AES-GCM', iv});
  const changedKey = F.keyFile({kdf: next.kdf, master: {alg: 'AES-GCM-256', keyId: key.keyId, iv: C.encodeBase64(iv),
    key: C.encodeBase64(new Uint8Array(wrapped))}}, 'cd34.arbora', '2026-12-07T01:00:00.000Z');
  folder.set(F.keyFilename, JSON.stringify(changedKey));
  await a.engine.check();
  const view = await a.engine.view();
  assert.match(view.notice, /passphrase was changed on cd34/);
  assert.ok(F.sameLock(F.keyLock(changedKey), await a.store.credential()), 'copied the new lock');
  // It still reads and writes: the master key did not change.
  a.setTabs([tab(1, 0), tab(5, 1)]);
  a.time.now += uploadInterval + settleTime + 1;
  await a.engine.changed();
  a.time.now += settleTime + 1;
  await a.engine.upload();
  const own = folder.files.get((await a.engine.view()).filename).text;
  assert.ok(C.usesPassphraseLock(C.parseSessionFile(own).header, await a.store.credential()));
  // Reset encryption: a new master key. This phone stops and asks.
  const reset = await C.createMasterCredential(await C.newPassphraseKey(PASS2, PASS2));
  folder.set(F.keyFilename, JSON.stringify(F.keyFile(reset, 'cd34.arbora', '2026-12-07T02:00:00.000Z')));
  const writes = folder.writes.length;
  await a.engine.check();
  const after = await a.engine.view();
  assert.match(after.reset, /Encryption was reset/);
  a.setTabs([tab(6, 0)]);
  a.time.now += uploadInterval * 3;
  await a.engine.changed();
  a.time.now += settleTime + 1;
  await a.engine.upload();
  assert.equal(folder.writes.length, writes, 'stops uploading until the new passphrase is entered');
  await assert.rejects(a.engine.enterPassphrase(PASS), /Wrong passphrase/);
  await a.engine.enterPassphrase(PASS2);
  assert.equal((await a.engine.view()).reset, undefined);
  assert.ok(folder.writes.length > writes, 'uploads again with the new key');
});

test('engine: an unreadable device file is shown after five minutes; a broken key file waits', async () => {
  const folder = fakeFolder();
  const a = phone(folder);
  await a.join(setup);
  folder.set('ee99.arbora', 'half a file');
  await a.engine.check();
  assert.equal((await a.engine.view({devices: true})).devices.length, 0);
  a.time.now += unreadableAfter + 1;
  await a.engine.check();
  const devices = (await a.engine.view({devices: true})).devices;
  assert.equal(devices.length, 1);
  assert.equal(devices[0].reason, "Can't read this device's file.");
  const key = folder.files.get(F.keyFilename).text;
  folder.set(F.keyFilename, '{"half');
  await a.engine.check();
  assert.equal((await a.engine.view()).connected, true, 'keeps syncing with the last accepted key');
  folder.set(F.keyFilename, key);
});

test('engine: a name taken by another install gets _2; disconnect removes this phone\'s files', async () => {
  const folder = fakeFolder();
  const a = phone(folder);
  await a.join(setup);
  const idA = (await a.engine.view()).device.deviceId;
  const b = phone(folder);
  await b.store.saveDevice({deviceId: idA, deviceName: 'Android clash', installKey: C.encodeBase64(C.randomBytes(16))});
  await b.join({mode: 'join', passphrase: PASS});
  assert.equal((await b.engine.view()).filename, `${idA}_2.arbora`);
  await b.engine.disconnect(true);
  assert.equal((await b.engine.view()).connected, false);
  assert.ok(!folder.files.has(`${idA}_2.arbora`));
  assert.ok(folder.files.has(`${idA}.arbora`), "never touches another phone's file");
  assert.ok(folder.files.has(F.keyFilename), 'the key file stays while another device remains');
  await a.engine.disconnect(true);
  assert.equal([...folder.files.keys()].length, 0, 'the last device removes the key file too');
});

test('engine: an unreachable folder pauses syncing instead of failing', async () => {
  const folder = fakeFolder();
  const store = memoryStore();
  const unavailable = new globalThis.ArboraSyncLocation.SyncLocationUnavailable();
  let broken = false, listsBeforeBreak = null;
  const engine = createEngine({
    store, getLive: async () => live([tab(1, 0)]), appVersion: '0.5.0', now: () => 1_000_000,
    openLocation: () => {
      const location = folder.location();
      return {...location, list: async () => {
        if (broken || (listsBeforeBreak !== null && listsBeforeBreak-- <= 0)) throw unavailable;
        return location.list();
      }};
    },
    unavailable: error => error === unavailable,
  });
  await store.stage('x', {directory: {}});
  await engine.connect('x', setup);
  broken = true;
  await engine.check();
  assert.equal((await engine.view()).unavailable, true);
  broken = false;
  await engine.check();
  assert.equal((await engine.view()).unavailable, false);
  // Choosing the folder again while connected reconnects: same file, no passphrase, reachable again.
  broken = true;
  await engine.check();
  const before = await engine.view();
  assert.equal(before.unavailable, true);
  broken = false;
  await store.stage('y', {directory: {}});
  assert.deepEqual(await engine.connect('y', {}), {connected: true});
  const after = await engine.view();
  assert.equal(after.unavailable, false);
  assert.equal(after.filename, before.filename, 'keeps this phone\'s sync file');
  // Disconnect still works while the folder is unreachable; the phone's file stays in the folder.
  broken = true;
  assert.deepEqual(await engine.disconnect(true), {fileKept: true});
  assert.equal((await engine.view()).connected, false);
  assert.ok([...folder.files.keys()].some(name => F.isDeviceFile(name)), 'nothing was deleted');
  // The folder goes away after the phone's file was deleted: Disconnect doesn't claim the file is still there.
  broken = false;
  await store.stage('z', {directory: {}});
  await engine.connect('z', setup);
  listsBeforeBreak = 1;
  assert.deepEqual(await engine.disconnect(true), {fileKept: false});
  assert.ok(![...folder.files.keys()].some(name => F.isDeviceFile(name)), "this phone's file was deleted");
  assert.equal((await engine.view()).connected, false);
});

test('engine: renaming the device marks an upload', async () => {
  const folder = fakeFolder();
  const a = phone(folder);
  await a.join(setup);
  await assert.rejects(a.engine.setDeviceName('  '), /1 to 30/);
  await a.engine.setDeviceName('My phone');
  assert.equal((await a.engine.view()).device.deviceName, 'My phone');
  const writes = folder.writes.length;
  a.time.now += uploadInterval + settleTime + 1;
  await a.engine.upload();
  assert.equal(folder.writes.length, writes + 1);
});

test('manual sync retries a pending upload immediately after folder access recovers, respecting the write interval', async () => {
  const folder = fakeFolder(), store = memoryStore();
  const unavailable = new globalThis.ArboraSyncLocation.SyncLocationUnavailable();
  let broken = false, now = 1_000_000, tabs = [tab(1, 0)];
  const engine = createEngine({store, now:()=>now, getLive:async()=>live(tabs), unavailable:e=>e===unavailable,
    openLocation:()=>({...folder.location(), list:async()=>{if(broken) throw unavailable; return folder.location().list();}})});
  await store.stage('x',{directory:{}}); await engine.connect('x',setup);
  const original = (await engine.view()).lastUpload;
  now += uploadInterval + settleTime;
  tabs = [tab(2,0)];
  await engine.changed({startup:true});
  broken = true;
  await engine.upload();
  assert.ok((await store.connection()).failure.retryAt > now);
  assert.equal(await engine.syncNow(), 'unreachable');
  broken = false;
  assert.equal(await engine.syncNow(), 'written');
  assert.equal((await engine.view()).lastUpload,now);
  assert.ok(now > original);
  assert.equal((await store.connection()).failure,null);
  const writes = folder.writes.length;
  tabs = [tab(3,0)];
  assert.equal(await engine.syncNow(), 'scheduled');
  assert.equal(folder.writes.length,writes);
  now += uploadInterval;
  assert.equal(await engine.syncNow(), 'written');
  now += uploadInterval;
  assert.equal(await engine.syncNow(), 'unchanged');
  assert.equal(folder.writes.length,writes+1);
});

test('manage sync files lists actual names, validates the whole selection and removes only remote files', async () => {
  const folder = fakeFolder(), a = phone(folder), b = phone(folder);
  await a.join(setup);
  await b.join({mode:'join',passphrase:PASS});
  const own = (await a.store.connection()).filename, remote = (await b.store.connection()).filename;
  const old = 'ffff_8.arbora';
  folder.set(old, 'incomplete');
  await a.engine.check();
  const {connectionId,files} = await a.engine.listFiles();
  assert.equal(files.length,3);
  assert.equal(files[0].filename,own);
  assert.ok(files[0].own);
  const other = files.find(f=>f.filename===remote);
  assert.equal(other.name,(await b.store.device()).deviceName);
  assert.ok(files.find(f=>f.filename===old).reason);
  for (const filename of [own,F.keyFilename,'../'+remote]) {
    await assert.rejects(a.engine.deleteFiles(connectionId,[{...other,filename}]));
  }
  await assert.rejects(a.engine.deleteFiles('stale',[other]));
  folder.set(old,'new version');
  await assert.rejects(a.engine.deleteFiles(connectionId,files.slice(1)));
  assert.ok(folder.files.has(remote));
  await a.engine.deleteFiles(connectionId,(await a.engine.listFiles()).files.slice(1));
  assert.deepEqual(new Set(folder.files.keys()),new Set([own,F.keyFilename]));
  assert.equal((await a.store.downloads()).size,0);
});
