'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const shared = '../../src/shared/';
const device = {
  deviceName: 'Synthetic Device', deviceId: 'abcd', installKey: 'AAAAAAAAAAAAAAAAAAAAAA==', appVersion: '1.0.0',
};

test('NS2 and NS11: scope the live tree with its mandatory Default and keep the whole Closed section only in full files', async () => {
  const { createFolder, createLiveState, createTab, createTree, createWindow } = await import(shared + 'live-model.js');
  const { buildSessionDocument } = await import(shared + 'session-document.js');
  const { scopeSession } = await import(shared + 'session-scope.js');
  const state = createLiveState();
  const window = createWindow();
  const tree = createTree('Synthetic Tree');
  const folder = createFolder('Synthetic Folder');
  const leaf = createTab({ url: 'about:blank#synthetic', title: 'Synthetic Tab' });
  folder.children.push(leaf);
  tree.children.push(folder);
  window.trees.push(tree);
  window.active = leaf.id;
  state.windows.push(window, { ...createWindow(), incognito: true });
  state.closed.expanded = false;
  const saved = (scope, id) => buildSessionDocument(scopeSession(state, scope, id),
    { fileType: 'named', scope, name: 'Synthetic Saved' }, device, async () => new Map());
  const full = await saved('full');
  assert.equal(full.trees.windows.length, 1);
  assert.deepEqual(full.closed, { expanded: false, groups: [] });
  for (const [scope, id, name] of [['window', window.id, tree.name], ['tree', tree.id, tree.name], ['folder', folder.id, folder.name]]) {
    const document = await saved(scope, id);
    assert.equal(document.closed, undefined);
    const [only] = document.trees.windows;
    assert.equal(only.active, leaf.id);
    assert.deepEqual(only.trees.map(({ name }) => name), ['Default', name]);
  }
  assert.deepEqual((await saved('tree', window.trees[0].id)).trees.windows[0].trees.map(({ name }) => name), ['Default']);
  assert.throws(() => scopeSession(state, 'window', state.windows[1].id), /no longer open/);
  assert.equal(window.trees[1].children[0], folder);
});

test('#128 and NS5: imported Current metadata survives reading, and replacement skips exclusions and foreign history IDs', async () => {
  const { copyLiveState, createLiveState, createTab, createTree, createWindow } = await import(shared + 'live-model.js');
  const { buildSessionDocument, readSessionDocument } = await import(shared + 'session-document.js');
  const { replacementState } = await import(shared + 'session-scope.js');
  const state = createLiveState();
  const window = createWindow();
  state.windows.push(window, { ...createWindow(), excluded: true });
  const keep = createTab({ url: 'about:blank#keep', title: 'Synthetic Tab' });
  const skip = { ...createTab({ url: 'about:blank#skip', title: 'Synthetic Excluded Tab' }), excluded: true };
  window.trees[0].children.push(keep, skip);
  window.trees.push({ ...createTree('Synthetic Excluded Tree'), excluded: true });
  window.active = keep.id;
  const closed = { ...keep, id: crypto.randomUUID(), closedAt: '2026-11-28T12:00:00.000Z', vivaldiSessionId: 'synthetic-history' };
  state.closed.groups.push({ windowRef: window.id, expanded: false, items: [closed] });
  const original = await buildSessionDocument(state, { fileType: 'current' }, device, async () => new Map());
  const imported = readSessionDocument({
    ...original, info: { ...original.info, fileType: 'auto', importedCurrent: true },
  });
  assert.equal(imported.info.importedCurrent, true);
  assert.deepEqual(imported.closed, original.closed);
  assert.deepEqual(imported.trees, original.trees);
  const replacement = copyLiveState(replacementState(imported));
  assert.equal(replacement.windows.length, 1);
  const [restored] = replacement.windows;
  assert.notEqual(restored.id, window.id);
  assert.equal(restored.trees.length, 1);
  assert.deepEqual(restored.trees[0].children.map(({ url }) => url), [keep.url]);
  assert.equal(restored.active, restored.trees[0].children[0].id);
  assert.equal(replacement.closed.groups[0].windowRef, restored.id);
  assert.equal(replacement.closed.groups[0].expanded, false);
  assert.equal(replacement.closed.groups[0].items[0].vivaldiSessionId, null);
});

test('PN7: sorts named roots and keeps versions under their parent, with safety copies and Trash separate', async () => {
  const { listSessions } = await import('../../src/panel/session-list.js');
  const row = (name, day, fields = {}) => ({
    filename: name, info: { sessionId: name, parentId: null, name, fileType: 'named', order: null,
      created: '2026-11-' + day, modified: '2026-11-' + day, ...fields },
  });
  const source = [row('Alpha', '01'), row('Zulu', '03', { order: 0 }), row('Version', '05', { parentId: 'Alpha' }),
    row('Auto', '06', { fileType: 'auto' }), row('Trash', '07', { fileType: 'auto', trashed: '2026-11-10' })];
  for (const [sort, expected] of [['created', ['Alpha', 'Zulu']], ['modified', ['Alpha', 'Zulu']],
    ['title', ['Alpha', 'Zulu']], ['type', ['Alpha', 'Zulu']], ['manual', ['Zulu', 'Alpha']]]) {
    const listed = listSessions(source, sort);
    assert.deepEqual(listed.roots.map(({ filename }) => filename), expected);
    assert.deepEqual(listed.versions.get('Alpha').map(({ filename }) => filename), ['Version']);
    assert.deepEqual(listed.auto.map(({ filename }) => filename), ['Auto']);
    assert.deepEqual(listed.trash.map(({ filename }) => filename), ['Trash']);
  }
});

test('PN2: recent dates use one locale for the relative day, the joining word and the time (#103)', async () => {
  const { sessionDate } = await import('../../src/panel/session-list.js');
  const now = new Date(2026, 10, 29, 20, 0);
  const at = (day, hour, minute) => new Date(2026, 10, day, hour, minute).toISOString();
  assert.equal(sessionDate(at(29, 17, 2), now, 'en-GB'), 'Today at 17:02');
  assert.equal(sessionDate(at(28, 9, 30), now, 'en-GB'), 'Yesterday at 9:30');
  assert.equal(sessionDate(at(29, 17, 2), now, 'en-US'), 'Today at 5:02 PM');
  assert.equal(sessionDate(at(9, 17, 13), now, 'en-GB'), 'Monday, 09 November 2026 at 17:13');
  assert.equal(sessionDate(at(29, 17, 2), now, 'de'), 'Heute um 17:02');
  assert.equal(sessionDate(at(28, 17, 2), now, 'fr'), 'Hier à 17:02');
  assert.doesNotMatch(sessionDate(at(29, 17, 2), now, 'de'), / at /);
});
