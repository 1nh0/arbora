'use strict';
/* Android sync: "What this phone syncs" (native stacks or my trees). Synthetic data only. */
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
const {createEngine} = globalThis.ArboraSyncEngine;
const {memoryStore} = globalThis.ArboraSyncStore;
const PASS = 'correct horse battery staple';

const id = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const INBOX = id(1);
// Inbox (1 tab), Tree "Work" (folder "Docs" with 1 tab, then 1 loose tab), Tree "Home" (empty).
const session = () => ({
  inboxId: INBOX,
  folders: [
    {id: INBOX, type: 'inbox', name: 'Inbox', parentId: null, order: 0, icon: null, color: null},
    {id: id(2), type: 'tree', name: 'Work', parentId: null, order: 1, icon: null, color: '#336699'},
    {id: id(3), type: 'folder', name: 'Docs', parentId: id(2), order: 0, icon: null, color: null},
    {id: id(4), type: 'tree', name: 'Home', parentId: null, order: 2, icon: null, color: 'red'},
  ],
  activeTabs: [
    {id: id(10), folderId: INBOX, order: 0, url: 'https://inbox.test/', title: 'Inbox tab', customLabel: null},
    {id: id(11), folderId: id(3), order: 0, url: 'https://docs.test/', title: 'Docs', customLabel: 'My docs'},
    {id: id(12), folderId: id(2), order: 0, url: 'https://work.test/', title: 'Work', customLabel: null},
  ],
});
const device = {deviceId: 'ab12', deviceName: 'S25', installKey: C.encodeBase64(C.randomBytes(16)), appVersion: '0.5.0'};

function fakeFolder() {
  const files = new Map();
  let clock = 1;
  return {
    files,
    location: () => ({
      async list() {
        return new Map([...files].filter(([name]) => F.isDeviceFile(name) || name === F.keyFilename)
          .map(([name, f]) => [name, {kind: 'file', file: true, revision: f.revision, name}]));
      },
      changes: (entries, previous) => [...entries].filter(([name, entry]) => entry.revision !== previous.get(name)?.revision),
      async read(entry) { return files.get(entry.name)?.text ?? null; },
      async write(name, text) { files.set(name, {text, revision: `${clock++}:${text.length}`}); },
      async delete(name) { return files.delete(name); },
    }),
  };
}

test('document: my trees become Default (Inbox) plus each Tree, folders before tabs', () => {
  const document = D.buildFromTrees(session(), device);
  const [window] = document.trees.windows;
  assert.equal(document.trees.windows.length, 1);
  assert.deepEqual(window.trees.map(tree => [tree.name, tree.isDefault]), [['Default', true], ['Work', false], ['Home', false]]);
  assert.deepEqual(window.trees[1].children.map(node => node.kind === 'tab' ? node.url : node.name), ['Docs', 'https://work.test/']);
  assert.equal(window.trees[1].children[0].children[0].customName, 'My docs');
  assert.equal(window.trees[1].color, '#336699');
  assert.equal(window.trees[2].color, null, 'only #rrggbb colours travel');
  assert.deepEqual(document.info.summary, {tabs: 3, trees: 3, windows: 1});
  assert.equal(D.read(JSON.parse(JSON.stringify(document))).info.tabs, 3);
  assert.throws(() => D.buildFromTrees(null, device), /Tree isn’t available/);
});

test('document: folders deeper than 16 levels are flattened, and Windows reads the file', async () => {
  const s = session();
  let parent = id(3);
  for (let n = 0; n < 20; n++) {
    const folder = id(100 + n);
    s.folders.push({id: folder, type: 'folder', name: 'L' + n, parentId: parent, order: 0, icon: null, color: null});
    parent = folder;
  }
  s.activeTabs.push({id: id(13), folderId: parent, order: 0, url: 'https://deep.test/', title: 'Deep', customLabel: null});
  const document = D.buildFromTrees(s, device);
  assert.equal(D.read(JSON.parse(JSON.stringify(document))).info.tabs, 4);
  const [{readDeviceFile}, windowsCrypto] = await Promise.all([
    import(pathToFileURL(path.join(WINDOWS, 'sync', 'sync-files.js'))),
    import(pathToFileURL(path.join(WINDOWS, 'shared', 'session-crypto.js'))),
  ]);
  const credential = await C.createMasterCredential(await C.newPassphraseKey(PASS, PASS));
  const text = await C.encryptSession(document, credential);
  const windowsCredential = await windowsCrypto.importMasterCredential(F.keyLock({kdf: credential.kdf, master: credential.master, keyId: credential.master.keyId}), PASS);
  const parsed = await readDeviceFile(text, windowsCredential);
  assert.deepEqual(parsed.trees.windows[0].trees.map(tree => tree.name), ['Default', 'Work', 'Home']);
});

test('engine: native stacks by default; switching to my trees uploads the Trees at once and is remembered', async () => {
  const folder = fakeFolder();
  const store = memoryStore();
  const time = {now: 1_000_000};
  const engine = createEngine({store, openLocation: () => folder.location(), appVersion: '0.5.0', now: () => time.now,
    getLive: async () => ({tabs: [{id: 1, windowId: 1, groupId: -1, index: 0, title: 'Native', url: 'https://native.test/'}],
      stacks: [], metadataAvailable: true}),
    getTrees: async () => session()});
  assert.equal((await engine.view()).source, 'stacks');
  await engine.setSource('trees'); // not connected yet: just saved
  assert.equal((await engine.view()).source, 'trees');
  await engine.setSource('stacks');
  await store.stage('x', {directory: {}});
  assert.deepEqual(await engine.connect('x', {mode: 'setup', passphrase: PASS, repeat: PASS}), {connected: true});
  const credential = await store.credential();
  const own = () => [...folder.files].find(([name]) => F.isDeviceFile(name))[1].text;
  const read = async () => D.read(await C.decryptSession(C.parseSessionFile(own()), credential));
  assert.equal((await read()).info.tabs, 1);
  assert.equal((await engine.view()).lastRead.source, 'stacks');
  time.now += 1000;
  await engine.setSource('trees');
  const trees = await read();
  assert.deepEqual(trees.windows[0].trees.map(tree => tree.name), ['Default', 'Work', 'Home']);
  assert.equal((await engine.view()).lastRead.source, 'trees');
  assert.equal((await engine.view()).lastRead.tabs, 3);
  await assert.rejects(engine.setSource('other'), /native stacks or my trees/);
  await engine.disconnect(false);
  assert.equal((await engine.view()).source, 'trees', 'the choice survives Disconnect');
});

test('YI1: Windows and Android readers retain nested folder icon mode and data', async () => {
  const source = session();
  const folder = source.folders.find(node => node.type === 'folder');
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a/9sAAAAASUVORK5CYII=';
  const assetId = id(30);
  folder.icon = {type: 'asset', assetId};
  folder.iconMode = 'capture';
  source.assets = [{id: assetId, mime: 'image/png', base64: png}];
  const file = D.buildFromTrees(source, device);
  const node = D.read(file).windows[0].trees[1].children[0];
  assert.equal(node.iconMode, 'capture');
  assert.equal(file.icons[node.iconId].data, png);
  const {readSessionDocument} = await import(pathToFileURL(path.join(WINDOWS, 'shared/session-document.js')));
  const windows = readSessionDocument(file, {sync: true});
  const copy = windows.trees.windows[0].trees[1].children[0];
  assert.equal(copy.iconMode, 'capture');
  assert.equal(windows.icons[copy.iconId].data, png);
});

test('synced document preserves mixed folder/tab order', () => {
  const s=session();s.mixedOrder=[{folderId:id(2),children:[id(12),id(3)]}];
  assert.deepEqual(D.buildFromTrees(s,device).trees.windows[0].trees[1].children.map(n=>n.id),[id(12),id(3)]);
});
