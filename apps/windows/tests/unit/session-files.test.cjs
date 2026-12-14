'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const shared = '../../src/shared/';
const firstPhrase = 'synthetic passphrase A';
const nextPhrase = 'synthetic passphrase B';

test('EN-02: version 1 encrypts all session content, validates the plain header and authenticates the body', async () => {
  const {
    decodeBase64, decryptSession, encryptSession, localMasterKey, parseSessionFile,
  } = await import(shared + 'session-crypto.js');
  const credential = await newMaster();
  const masterKey = await localMasterKey(credential);
  assert.equal(credential.deviceKey.extractable, false);
  assert.equal(masterKey.extractable, false);
  await assert.rejects(
    crypto.subtle.exportKey('raw', masterKey),
    { name: /^(?:InvalidAccessError|InvalidAccessException)$/ },
  );
  const document = { name: 'Synthetic Session', title: 'Synthetic Page', url: 'about:blank#sample', deviceName: 'Synthetic Device' };
  const text = await encryptSession(document, credential);
  for (const pattern of Object.values(document)) assert.equal(text.includes(pattern), false);
  const { header, ciphertext } = parseSessionFile(text);
  assert.deepEqual(Object.keys(header), ['magic', 'format', 'kdf', 'master', 'wrap', 'body']);
  assert.equal(header.magic, 'ARBORA');
  assert.equal(header.format, 1);
  assert.equal(header.kdf.alg, 'PBKDF2-SHA256');
  assert.equal(header.kdf.iterations, 600_000);
  assert.equal(decodeBase64(header.kdf.salt).length, 16);
  assert.equal(decodeBase64(header.master.keyId).length, 16);
  assert.equal(header.wrap.keyId, header.master.keyId);
  assert.equal(decodeBase64(header.master.iv).length, 12);
  assert.equal(decodeBase64(header.wrap.iv).length, 12);
  assert.equal(decodeBase64(header.body.iv).length, 12);
  assert.deepEqual(await decryptSession({ header, ciphertext }, credential), document);
  const fileKey = await crypto.subtle.unwrapKey('raw', decodeBase64(header.wrap.key), masterKey,
    { name: 'AES-GCM', iv: decodeBase64(header.wrap.iv) }, { name: 'AES-GCM', length: 256 }, false, ['decrypt']);
  const iv = decodeBase64(header.body.iv);
  await assert.rejects(crypto.subtle.decrypt({ name: 'AES-GCM', iv }, fileKey, decodeBase64(ciphertext)), { name: 'OperationError' });
  assert.throws(() => parseSessionFile(text.replace('"format":1', '"format":2')), /newer version/);
  assert.throws(() => parseSessionFile(text.replace('ARBORA', 'EXAMPLE')), /isn't an Arbora/);
  await assert.rejects(decryptSession({ header, ciphertext: (ciphertext[0] === 'A' ? 'B' : 'A') + ciphertext.slice(1) }, credential),
    /couldn't read the encrypted session data/);
  const savedAgain = parseSessionFile(await encryptSession(document, credential));
  assert.equal(savedAgain.header.kdf.salt, header.kdf.salt);
  assert.deepEqual(savedAgain.header.master, header.master);
  assert.notEqual(savedAgain.header.wrap.iv, header.wrap.iv);
  assert.notEqual(savedAgain.header.body.iv, header.body.iv);
});

test('SYNC-K04: Change passphrase changes only KDF and master metadata and leaves the old copy readable', async () => {
  const { decryptSession, derivePassphraseKey, encryptSession, newPassphraseKey, parseSessionFile, relockMaster, rewrapSession } =
    await import(shared + 'session-crypto.js');
  const current = await newMaster();
  const next = await relockMaster(current, await newPassphraseKey(nextPhrase, nextPhrase));
  const document = { sample: 'Synthetic body' };
  const old = parseSessionFile(await encryptSession(document, current));
  const fresh = parseSessionFile(await rewrapSession(old, current, next));
  assert.equal(fresh.ciphertext, old.ciphertext);
  assert.deepEqual(fresh.header, { ...old.header, kdf: next.kdf, master: next.master });
  assert.deepEqual(fresh.header.wrap, old.header.wrap);
  assert.notEqual(fresh.header.master.iv, old.header.master.iv);
  const open = async (file, passphrase) => decryptSession(file, await derivePassphraseKey(passphrase, file.header.kdf));
  assert.deepEqual(await open(fresh, nextPhrase), document);
  assert.deepEqual(await open(old, firstPhrase), document);
  await assert.rejects(open(old, nextPhrase), /Wrong passphrase\. Try again\./);
  await assert.rejects(open(fresh, firstPhrase), /Wrong passphrase\. Try again\./);
});

test('SYNC-K11: opens version 1 files using 100000, 600000 and 10000000 PBKDF2 rounds', { timeout: 300_000 }, async () => {
  const { createMasterCredential, decryptSession, derivePassphraseKey, encryptSession, parseSessionFile } =
    await import(shared + 'session-crypto.js');
  const { readSessionDocument } = await import(shared + 'session-document.js');
  const document = await closedFileDocument();
  const material = await crypto.subtle.importKey('raw', new TextEncoder().encode(firstPhrase), 'PBKDF2', false, ['deriveKey']);
  for (const iterations of [100_000, 600_000, 10_000_000]) {
    const salt = crypto.getRandomValues(new Uint8Array(16));
    const kdf = { alg: 'PBKDF2-SHA256', iterations, salt: Buffer.from(salt).toString('base64') };
    const key = await crypto.subtle.deriveKey({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations }, material,
      { name: 'AES-GCM', length: 256 }, false, ['wrapKey']);
    const file = parseSessionFile(await encryptSession(document, await createMasterCredential({ key, kdf })));
    assert.deepEqual(file.header.kdf, kdf);
    const credential = await derivePassphraseKey(firstPhrase, file.header.kdf);
    assert.deepEqual(readSessionDocument(await decryptSession(file, credential)), document);
  }
});

test('EN3 / F5: rejects out-of-range and noninteger round counts with the encryption settings message', async () => {
  const { encryptSession, parseSessionFile } = await import(shared + 'session-crypto.js');
  const key = await newMaster();
  const [headerText, ciphertext] = (await encryptSession(await closedFileDocument(), key)).split('\n');
  for (const iterations of [99_999, 10_000_001, 1.5, '600000']) {
    const header = JSON.parse(headerText);
    header.kdf.iterations = iterations;
    assert.throws(() => parseSessionFile(JSON.stringify(header) + '\n' + ciphertext), {
      message: "This session file uses encryption settings Arbora can't open.",
    }, JSON.stringify(iterations));
  }
});

test('F6 / CL4: a compact Closed file inherits metadata and restores a nested tab to its full path', async () => {
  const { restoreClosedItems } = await import('../../src/background/restore-closed.js');
  const { readSessionDocument } = await import(shared + 'session-document.js');
  const { decryptSession, encryptSession, parseSessionFile } = await import(shared + 'session-crypto.js');
  const document = await closedFileDocument();
  const [open, closed] = document.closed.groups;
  const [folder, tree] = open.items;
  const [intermediate] = folder.children;
  const [windowTree, windowTab] = closed.items;
  const expected = structuredClone(document.closed);
  // Keep a nearer explicit timestamp to check propagation through the intermediate folder.
  const nearer = '2026-11-27T02:00:00Z';
  intermediate.closedAt = nearer;
  const expectedIntermediate = expected.groups[0].items[0].children[0];
  expectedIntermediate.closedAt = expectedIntermediate.children[0].closedAt = nearer;
  delete intermediate.path;
  for (const node of [intermediate.children[0], tree.children[0], windowTree, windowTree.children[0], windowTab]) {
    delete node.closedAt;
    delete node.path;
  }
  const credential = await newMaster();
  const file = parseSessionFile(await encryptSession(document, credential));
  const opened = readSessionDocument(await decryptSession(file, credential));
  assert.deepEqual(opened.closed, expected);
  const state = { windows: opened.trees.windows, closed: opened.closed };
  const [window] = state.windows;
  const [tab] = intermediate.children;
  restoreClosedItems(state, [tab.id], window, new Map([[tab.id, { url: tab.url, title: tab.title }]]));
  const [restoredFolder] = window.trees[0].children;
  assert.equal(restoredFolder.name, 'Synthetic Outer');
  assert.equal(restoredFolder.children[0].name, 'Synthetic Inner');
  assert.equal(restoredFolder.children[0].children[0].id, tab.id);
});

test('F6: a top-level closed item still requires both closedAt and path', async () => {
  const { readSessionDocument } = await import(shared + 'session-document.js');
  const { decryptSession, encryptSession, parseSessionFile } = await import(shared + 'session-crypto.js');
  const original = await closedFileDocument();
  const credential = await newMaster();
  for (const field of ['closedAt', 'path']) {
    const document = structuredClone(original);
    delete document.closed.groups[0].items[0][field];
    const file = parseSessionFile(await encryptSession(document, credential));
    const decrypted = await decryptSession(file, credential);
    assert.throws(() => readSessionDocument(decrypted), { message: "Arbora couldn't read the session data." }, field);
  }
});

test('NS11 / F7: format 1 writes and restores open and Closed window names, accepting missing and null names', async () => {
  const { decryptSession, encryptSession, parseSessionFile } = await import(shared + 'session-crypto.js');
  const { readSessionDocument } = await import(shared + 'session-document.js');
  const { replacementState } = await import(shared + 'session-scope.js');
  const named = await closedFileDocument('Synthetic Work', 'Synthetic Archive');
  assert.equal(named.trees.windows[0].name, 'Synthetic Work');
  assert.equal(named.closed.groups[1].closedWindow.name, 'Synthetic Archive');
  const credential = await newMaster();
  const legacy = await closedFileDocument();
  assert.equal(Object.hasOwn(legacy.trees.windows[0], 'name'), false);
  assert.equal(Object.hasOwn(legacy.closed.groups[1].closedWindow, 'name'), false);
  const nullable = structuredClone(legacy);
  nullable.trees.windows[0].name = null;
  nullable.closed.groups[1].closedWindow.name = null;
  for (const document of [named, legacy, nullable]) {
    const file = parseSessionFile(await encryptSession(document, credential));
    assert.equal(file.header.format, 1);
    const read = readSessionDocument(await decryptSession(file, credential));
    assert.deepEqual(read, document === named ? named : legacy);
    const restored = replacementState(read, new Map());
    assert.equal(restored.windows[0].name, document === named ? 'Synthetic Work' : undefined);
    assert.equal(restored.closed.groups[1].closedWindow.name, document === named ? 'Synthetic Archive' : undefined);
  }
});

async function newMaster() {
  const { createMasterCredential, newPassphraseKey } = await import(shared + 'session-crypto.js');
  return createMasterCredential(await newPassphraseKey(firstPhrase, firstPhrase));
}

async function closedFileDocument(windowName, closedWindowName) {
  const { createFolder, createLiveState, createTab, createTree, createWindow } = await import(shared + 'live-model.js');
  const { buildSessionDocument } = await import(shared + 'session-document.js');
  const state = createLiveState();
  const window = createWindow();
  if (windowName !== undefined) window.name = windowName;
  const closedAt = '2026-11-27T03:00:00Z';
  const groupTime = '2026-11-28T01:00:00Z';
  const tab = (name) => createTab({ url: 'about:blank#' + name, title: 'Synthetic ' + name });
  const outer = { ...createFolder('Synthetic Outer'), closedAt, path: ['Default'] };
  const inner = createFolder('Synthetic Inner');
  inner.children.push(tab('Nested Tab'));
  outer.children.push(inner);
  const tree = { ...createTree('Synthetic Closed Tree'), closedAt, path: [] };
  tree.children.push(tab('Tree Tab'));
  const windowTree = createTree('Synthetic Window Tree');
  windowTree.children.push(tab('Window Tree Tab'));
  state.windows.push(window);
  state.closed.groups.push({ windowRef: window.id, items: [outer, tree] },
    { closedWindow: { closedAt: groupTime, ...(closedWindowName !== undefined && { name: closedWindowName }) },
      items: [windowTree, tab('Window Tab')] });
  const device = { deviceName: 'Synthetic Device', deviceId: 'abcd', installKey: 'AAAAAAAAAAAAAAAAAAAAAA==', appVersion: '1.0.0' };
  return buildSessionDocument(state, { fileType: 'current' }, device, async () => new Map());
}

test('EN2: the passphrase length and confirmation accept spaces, punctuation and Unicode', async () => {
  const { validatePassphrase } = await import(shared + 'session-crypto.js');
  for (const value of ['x'.repeat(15), 'x'.repeat(61)]) assert.throws(() => validatePassphrase(value, value), /16 to 60/);
  for (const value of ['⭐ '.repeat(8), '😺'.repeat(60), ' '.repeat(16)]) validatePassphrase(value, value);
  assert.throws(() => validatePassphrase('x'.repeat(16), 'y'.repeat(16)), /must match/);
});

test('FI4 and FI5: Windows file projection preserves scoped hierarchy, excludes private data and embeds only referenced icons', async () => {
  const { createFolder, createLiveState, createTab, createTree, createWindow } = await import(shared + 'live-model.js');
  const { buildSessionDocument, readSessionDocument } = await import(shared + 'session-document.js');
  const state = createLiveState();
  const normal = createWindow();
  const privateWindow = { ...createWindow(), incognito: true };
  const work = createTree('Synthetic Work');
  const other = createTree('Synthetic Second Tree');
  work.iconId = other.iconId = 'emoji-key';
  work.expanded = false;
  work.color = '#123456';
  normal.trees.push(work, other);
  normal.expanded = false;
  const folder = createFolder('Synthetic Folder');
  const visible = createTab({ url: 'about:blank#sample', title: 'Synthetic Tab' });
  visible.excluded = true;
  visible.customName = 'Synthetic Alias';
  visible.browserTabId = 42;
  folder.children.push(visible, { ...visible, id: crypto.randomUUID(), incognito: true });
  work.children.push(folder);
  normal.active = visible.id;
  normal.browserOrder = [visible.id];
  state.windows.push(normal, privateWindow);
  state.closed.expanded = false;
  const closedAt = '2026-11-27T03:00:00Z';
  const older = { ...visible, id: crypto.randomUUID(), closedAt, path: ['Example'], position: [1, 0],
    parentIds: [work.id], vivaldiSessionId: 'synthetic-history' };
  const closedTree = { ...createTree('Synthetic Closed'), iconId: 'image-key', closedAt, path: ['Synthetic Parent'],
    children: [{ ...folder, children: [{ ...visible, id: crypto.randomUUID() }] }] };
  state.closed.groups.push({ windowRef: normal.id, items: [older], expanded: false },
    { closedWindow: { closedAt }, items: [closedTree, { ...older, id: crypto.randomUUID() }], expanded: false },
    { windowRef: privateWindow.id, items: [older] });
  const device = { deviceName: 'Synthetic Device', deviceId: 'abcd', installKey: 'AAAAAAAAAAAAAAAAAAAAAA==', appVersion: '0.5.0' };
  const loadIcons = async () => new Map([
    ['emoji-key', { type: 'emoji', text: '👩🏽‍💻' }],
    ['image-key', { type: 'image', mime: 'image/svg+xml', data: 'PHN2Zy8+' }],
    ['unused', { type: 'emoji', text: '⭐' }],
  ]);
  const result = await buildSessionDocument(state, { fileType: 'current' }, device, loadIcons);
  assert.equal(result.trees.windows.length, 1);
  const [window] = result.trees.windows;
  assert.deepEqual(Object.keys(window).sort(), ['active', 'browserOrder', 'excluded', 'expanded', 'id', 'order', 'trees']);
  assert.deepEqual(window.browserOrder, [visible.id]);
  assert.equal(window.expanded, false);
  assert.equal(window.active, visible.id);
  assert.equal(window.trees[1].expanded, false);
  assert.equal(window.trees[1].color, '#123456');
  assert.equal(window.trees[1].iconId, window.trees[2].iconId);
  assert.notEqual(window.trees[1].iconId, work.iconId);
  assert.deepEqual(Object.values(result.icons), [{ emoji: '👩🏽‍💻' }, { mime: 'image/svg+xml', data: 'PHN2Zy8+' }]);
  const [fileFolder] = window.trees[1].children;
  assert.deepEqual(fileFolder.children, [{ id: visible.id, kind: 'tab', excluded: true, url: visible.url,
    title: visible.title, customName: visible.customName }]);
  assert.deepEqual(result.info.summary, { tabs: 1, trees: 3, windows: 1 });
  assert.deepEqual(Object.keys(result.closed), ['expanded', 'groups']);
  assert.equal(result.closed.expanded, false);
  assert.deepEqual(Object.keys(result.closed.groups[0]), ['windowRef', 'expanded', 'items']);
  assert.deepEqual(Object.keys(result.closed.groups[1]), ['closedWindow', 'expanded', 'items']);
  assert.equal(result.closed.groups[0].expanded, false);
  assert.equal(result.closed.groups[1].expanded, false);
  assert.equal(result.closed.groups[1].items.length, 2);
  const closed = result.closed.groups[0].items[0];
  assert.deepEqual(Object.keys(closed).sort(),
    ['id', 'kind', 'url', 'title', 'customName', 'excluded', 'closedAt', 'path', 'vivaldiSessionId'].sort());
  assert.deepEqual(closed.path, ['Example']);
  assert.equal(closed.vivaldiSessionId, 'synthetic-history');
  assert.equal(result.closed.groups[1].items[0].children[0].children[0].closedAt, closedAt);
  // 3.3: a child's path lists all of its missing parents, including the closed folder's own path.
  assert.deepEqual(result.closed.groups[1].items[0].children[0].path, ['Synthetic Parent', 'Synthetic Closed']);
  assert.deepEqual(result.closed.groups[1].items[0].children[0].children[0].path,
    ['Synthetic Parent', 'Synthetic Closed', folder.name]);
  result.icons[window.trees[1].iconId] = { emoji: '⭐', data: 'AAAA' };
  result.futureField = 'Synthetic future value';
  const read = readSessionDocument(result);
  assert.equal(read.trees.windows[0].trees[1].iconId, null);
  assert.equal(read.futureField, undefined);
  const partial = await buildSessionDocument({ windows: [normal] }, { fileType: 'named', scope: 'window', name: 'Example' }, device, loadIcons);
  assert.equal(Object.hasOwn(partial, 'closed'), false);
  assert.equal(Object.keys(partial.icons).length, 1);
});

test('FI2: session names preserve the label, sanitize Windows characters and put the counter before the extension', async () => {
  const { availableFilename, filenameDeviceId, sessionFilename } = await import(shared + 'session-folder.js');
  const info = { fileType: 'named', scope: 'tree', name: 'Synthetic / Tree?', deviceId: 'abcd',
    created: new Date(2026, 10, 27, 13, 46).toISOString() };
  const filename = sessionFilename(info);
  assert.equal(filename, 'session_Synthetic - Tree-_tree_2026-11-27_13-46_abcd.arbora');
  assert.equal(sessionFilename({ ...info, fileType: 'current' }), 'session_current_abcd.arbora');
  assert.equal(sessionFilename({ ...info, fileType: 'auto' }), 'session_auto_saved_2026-11-27_13-46_abcd.arbora');
  const second = availableFilename(filename, new Map([[filename.toUpperCase(), {}]]));
  assert.equal(second, 'session_Synthetic - Tree-_tree_2026-11-27_13-46_abcd (2).arbora');
  assert.equal(filenameDeviceId(second), 'abcd');
});

test('IC2-03: nested favicon modes and images survive file projection and recovery', async () => {
  const { createFolder, createLiveState, createWindow } = await import(shared + 'live-model.js');
  const { buildSessionDocument } = await import(shared + 'session-document.js');
  const { liveStateFromDocument } = await import(shared + 'session-recovery.js');
  const { syncDigest } = await import('../../src/sync/sync-files.js');
  const state = createLiveState();
  const window = createWindow();
  state.windows.push(window);
  const outer = createFolder('Synthetic Outer');
  const inner = createFolder('Synthetic Inner');
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a/9sAAAAASUVORK5CYII=';
  Object.assign(inner, { iconMode: 'follow', folderFavicon: png });
  outer.children.push(inner);
  window.trees[0].children.push(outer);
  const device = { deviceName: 'Synthetic Device', deviceId: 'abcd', installKey: 'AAAAAAAAAAAAAAAAAAAAAA==', appVersion: '1.0.0', platform: 'windows' };
  const build = () => buildSessionDocument(state, { fileType: 'current', platform: 'windows' }, device, async () => new Map(), { sync: true });
  const first = await build();
  const node = first.trees.windows[0].trees[0].children[0].children[0];
  assert.equal(node.iconMode, 'follow');
  assert.equal(first.icons[node.iconId].data, png);
  const restored = liveStateFromDocument(first, new Map([[node.iconId, 'local-icon']]));
  const restoredNode = restored.windows[0].trees[0].children[0].children[0];
  assert.equal(restoredNode.iconMode, 'follow');
  assert.equal(restoredNode.iconId, 'local-icon');
  assert.equal(await syncDigest(first), await syncDigest(await build()));
  inner.iconMode = 'capture';
  assert.notEqual(await syncDigest(first), await syncDigest(await build()));
});
