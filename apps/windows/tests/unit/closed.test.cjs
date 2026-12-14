'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const modules = Promise.all([
  import('../../src/shared/live-model.js'),
  import('../../src/shared/closed-history.js'),
  import('../../src/shared/tree-actions.js'),
  import('../../src/background/tree-operations.js'),
  import('../../src/background/restore-closed.js'),
  import('../../src/background/closed-sessions.js'),
  import('../../src/panel/live-layout.js'),
]);
const now = Date.UTC(2026, 10, 27, 12);
const timestamp = new Date(now).toISOString();
const syntheticTab = (createTab, name) => createTab({ url: 'about:blank#' + name, title: name });
const openedTab = ({ id, url, title }) => [id, { url, title }];

test('CL1, CL4, CL10: the Closed hierarchy combines earlier history and a later folder close in original order', async () => {
  const [model, , , { closeFolder, closeTab, findInWindows }, { restoreClosedItems }, , { presentLiveState }] = await modules;
  const state = model.createLiveState();
  const window = model.createWindow();
  const [tree] = window.trees;
  const outer = model.createFolder('Outer');
  const inner = model.createFolder('Inner');
  const [a, b, c] = ['First', 'Second', 'Third'].map((name) => syntheticTab(model.createTab, name));
  inner.children.push(a, b, c);
  outer.children.push(inner);
  tree.children.push(outer);
  state.windows.push(window);

  closeTab(state, findInWindows(state, c.id), timestamp);
  closeTab(state, findInWindows(state, a.id), timestamp);
  closeFolder(state, findInWindows(state, outer.id), timestamp);
  const [{ items: [closedTree] }] = presentLiveState(state, new Map()).closed.groups;
  assert.deepEqual(closedTree.children.map(({ name }) => name), ['Outer']);
  assert.deepEqual(closedTree.children[0].children[0].children.map(({ title }) => title), ['First', 'Second', 'Third']);

  restoreClosedItems(state, [c.id], window, new Map([openedTab(c)]));
  restoreClosedItems(state, [a.id], window, new Map([openedTab(a)]));
  restoreClosedItems(state, [outer.id], window, new Map([openedTab(b)]));
  assert.equal(tree.children.length, 1);
  assert.equal(tree.children[0].children.length, 1);
  assert.deepEqual(tree.children[0].children[0].children.map(({ id }) => id), [a.id, b.id, c.id]);
  assert.ok(tree.children[0].children[0].children.every(({ unread }) => unread === false));
  assert.deepEqual(state.closed.groups[0].items, []);
  assert.doesNotThrow(() => model.copyLiveState(state));
});

test('CL4: a failed tab remains individually restorable after the rest of its folder opens', async () => {
  const [model, { findClosedItem }, , { closeFolder, findInWindows }, { restoreClosedItems }] = await modules;
  const state = model.createLiveState();
  const window = model.createWindow();
  const folder = model.createFolder('Folder');
  const [a, b, c] = ['First', 'Fails', 'Last'].map((name) => syntheticTab(model.createTab, name));
  folder.children.push(a, b, c);
  window.trees[0].children.push(folder);
  state.windows.push(window);
  closeFolder(state, findInWindows(state, folder.id), timestamp);

  restoreClosedItems(state, [folder.id], window, new Map([openedTab(a), openedTab(c)]));
  assert.deepEqual(findInWindows(state, folder.id).node.children.map(({ id }) => id), [a.id, c.id]);
  const failed = findClosedItem(state.closed.groups, b.id);
  assert.deepEqual(failed.node.path, ['Default', 'Folder']);
  assert.equal(findClosedItem(state.closed.groups, a.id), undefined);
  restoreClosedItems(state, [b.id], window, new Map([openedTab(b)]));
  assert.deepEqual(findInWindows(state, folder.id).node.children.map(({ id }) => id), [a.id, b.id, c.id]);
});

test('CL6: selected Closed items follow saved order and use the Trees drop depth guard', async () => {
  const [model, { closedSources }, { findItem, planClosedDrop }, { closeFolder, closeTab, findInWindows }] = await modules;
  const state = model.createLiveState();
  const source = model.createWindow();
  const destination = model.createWindow();
  state.windows.push(source, destination);
  const outer = model.createFolder('Source');
  const inner = model.createFolder('Nested');
  const [a, b] = ['First', 'Second'].map((name) => syntheticTab(model.createTab, name));
  outer.children.push(a, b, inner);
  source.trees[0].children.push(outer);
  closeTab(state, findInWindows(state, b.id), timestamp);
  closeTab(state, findInWindows(state, a.id), timestamp);
  closeFolder(state, findInWindows(state, outer.id), timestamp);
  assert.deepEqual(closedSources(state.closed.groups, [b.id, a.id]).map(({ node }) => node.id), [a.id, b.id]);
  assert.deepEqual(closedSources(state.closed.groups, [outer.id, a.id]), []);
  assert.deepEqual(closedSources(state.closed.groups, [inner.id, outer.id]).map(({ node }) => node.id), [outer.id]);

  let current = destination.trees[0];
  for (let level = 1; level <= 16; level++) {
    const folder = model.createFolder('Depth ' + level);
    current.children.push(folder);
    current = folder;
  }
  const target = findItem(state, current.id);
  assert.deepEqual(planClosedDrop(state, [outer.id], target, 'inside'), {
    allowed: false, message: model.FOLDER_DEPTH_ERROR,
  });
  assert.equal(planClosedDrop(state, [a.id, b.id], target, 'inside').allowed, true);
});

test('CL-10: a fake clock expires items over one day old, including closed windows', async () => {
  const [model, { expireClosedGroups }] = await modules;
  const window = model.createWindow();
  const history = (name, days) => ({
    ...syntheticTab(model.createTab, name),
    closedAt: new Date(now - days * 86_400_000).toISOString(),
  });
  const old = history('Two days old', 2);
  const recent = history('Half a day old', .5);
  const groups = [
    { windowRef: window.id, items: [old, recent] },
    { closedWindow: { closedAt: old.closedAt }, items: [old] },
  ];
  assert.equal(expireClosedGroups(groups, null, now), groups);
  assert.deepEqual(expireClosedGroups(groups, 1, now), [{ windowRef: window.id, items: [recent] }]);
});

test('TH2 and TH3: native session capture is one-to-one, including tabs in the same closed window', async () => {
  const [, , , , , { closedSessions }] = await modules;
  const native = (sessionId, name) => ({ sessionId, url: 'about:blank#' + name, title: name });
  const entry = (fields) => ({ ...fields, lastModified: now / 1000 });
  const baseline = native('older-id', 'A');
  let recent = [entry({ tab: baseline })];
  const restored = [];
  const sessions = closedSessions({ sessions: {
    getRecentlyClosed: async () => recent,
    restore: async (id) => { restored.push(id); return { tab: { id: 123 } }; },
  } });
  await sessions.seed();
  const a = { id: 'a', ...native('new-id', 'A') };
  const b = { id: 'b', ...native('window-child', 'B') };
  recent = [
    entry({ window: { tabs: [b] } }), entry({ tab: a }), entry({ tab: baseline }),
  ];
  assert.deepEqual(await sessions.capture([a], now), new Map([['a', 'new-id']]));
  assert.deepEqual(await sessions.capture([a], now), new Map());
  assert.deepEqual(await sessions.capture([b], now, true), new Map([['b', 'window-child']]));
  const backed = { ...b, vivaldiSessionId: 'window-child' };
  assert.deepEqual(await sessions.restore(backed), { id: 123 });
  recent = [];
  assert.equal(await sessions.restore(backed), undefined);
  assert.deepEqual(restored, ['window-child']);
});
