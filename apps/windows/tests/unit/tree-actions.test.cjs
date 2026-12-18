'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const modules = Promise.all([
  import('../../src/shared/live-model.js'),
  import('../../src/shared/tree-actions.js'),
  import('../../src/background/browser-trees.js'),
  import('../../src/panel/live-layout.js'),
]);

test('CD4 / RM3: New Tree appends in the clicked Tree’s window or the header’s current window', async () => {
  const [{ createLiveState, createWindow, createTree }, { applyTreeAction }] = await modules;
  const state = createLiveState();
  const local = createWindow();
  const remote = createWindow();
  const clicked = createTree('Remote first');
  const last = createTree('Remote last');
  remote.trees.push(clicked, last);
  state.windows.push(local, remote);
  const localBefore = [...local.trees];
  const remoteBefore = [...remote.trees];

  const menuId = applyTreeAction(state, { type: 'new-tree', id: clicked.id }, local.id);
  assert.deepEqual(local.trees, localBefore);
  assert.deepEqual(remote.trees.slice(0, -1), remoteBefore);
  assert.equal(remote.trees.at(-1).id, menuId);
  assert.equal(remote.trees.at(-1).name, 'New Tree');
  assert.deepEqual(remote.trees.at(-1).children, []);

  const remoteAfter = [...remote.trees];
  const headerId = applyTreeAction(state, { type: 'new-tree' }, local.id);
  assert.deepEqual(remote.trees, remoteAfter);
  assert.deepEqual(local.trees.slice(0, -1), localBefore);
  assert.equal(local.trees.at(-1).id, headerId);
  assert.equal(local.trees.at(-1).name, 'New Tree');
  assert.deepEqual(local.trees.at(-1).children, []);
});

test('TF-06: closing the last empty named Tree reveals the empty Default', async () => {
  const [{ createLiveState, createWindow, createTree, visibleTrees }, { applyTreeAction }] = await modules;
  const state = createLiveState();
  const win = createWindow();
  const work = createTree('Work');
  state.windows.push(win);
  win.trees.push(work);
  const originalDefault = win.trees[0];
  assert.deepEqual(visibleTrees(win), [work]);
  assert.throws(() => applyTreeAction(state, { type: 'close-tree', id: originalDefault.id }, win.id));
  applyTreeAction(state, { type: 'close-tree', id: work.id }, win.id);
  assert.deepEqual(visibleTrees(win), [originalDefault]);
});

test('TF1 and DT3: depth guard rejects a whole folder drop and allows a legal mixed drop into Default', async () => {
  const [{ createLiveState, createWindow, createFolder, createTree, createTab, FOLDER_DEPTH_ERROR },
    { applyTreeAction }] = await modules;
  const state = createLiveState();
  const win = createWindow();
  state.windows.push(win);
  const [fallback] = win.trees;
  let parent = fallback;
  for (let depth = 1; depth <= 14; depth++) {
    const folder = createFolder('Level ' + depth);
    parent.children.push(folder);
    parent = folder;
  }

  const work = createTree('Work');
  const a = createFolder('A');
  const b = createFolder('B');
  const c = createFolder('C');
  const tab = createTab({ url: 'about:blank', title: 'Synthetic tab' });
  a.children.push(b, tab);
  b.children.push(c);
  work.children.push(a);
  win.trees.push(work);
  const before = structuredClone(state);
  const action = { type: 'drop', id: a.id, target: parent.id, position: 'inside' };
  assert.throws(() => applyTreeAction(state, action, win.id), { message: FOLDER_DEPTH_ERROR });
  assert.deepEqual(state, before);
  assert.throws(() => applyTreeAction(state, { ...action, target: c.id }, win.id));
  applyTreeAction(state, { ...action, target: fallback.id }, win.id);
  assert.deepEqual(fallback.children[0].children, [b, tab]);
  assert.deepEqual(work.children, []);
});

test('TF-01: the sixteenth folder is accepted and a seventeenth does not modify the tree', async () => {
  const [{ createLiveState, createWindow, FOLDER_DEPTH_ERROR }, { applyTreeAction, findItem }] = await modules;
  const state = createLiveState();
  const win = createWindow();
  state.windows.push(win);
  let id = win.trees[0].id;
  for (let depth = 1; depth <= 16; depth++) {
    id = applyTreeAction(state, { type: 'new-folder', id }, win.id);
    assert.equal(findItem(state, id).depth, depth);
  }
  assert.throws(() => applyTreeAction(state, { type: 'new-folder', id }, win.id), { message: FOLDER_DEPTH_ERROR });
  assert.deepEqual(findItem(state, id).node.children, []);
});

test('DT2, TF7 and DI5: normal internal tabs are tracked with transient discarded state and private tabs stay out', async () => {
  const [{ createLiveState, copyLiveState }, , { reconcileBrowserTrees }] = await modules;
  const state = createLiveState();
  const windows = [{
    id: 1, type: 'normal', tabs: [
      { id: 1, index: 1, url: 'chrome://about', title: 'Synthetic internal' },
      { id: 2, index: 0, url: 'about:blank', title: 'Synthetic inactive', discarded: true },
    ],
  }, { id: 2, type: 'normal', incognito: true, tabs: [{ id: 3, title: 'Synthetic private' }] }];
  const { bindings, hibernated } = reconcileBrowserTrees(state, windows, {});
  assert.equal(state.windows.length, 1);
  const [inactive, internal] = state.windows[0].trees[0].children;
  assert.equal(internal.title, 'Synthetic internal');
  assert.equal(inactive.title, 'Synthetic inactive');
  assert.equal(hibernated[inactive.id], true);
  assert.equal(copyLiveState(state).windows[0].trees[0].children[0].discarded, undefined);

  windows[0].tabs[1].discarded = false;
  assert.deepEqual(reconcileBrowserTrees(state, windows, bindings).hibernated, {});
  assert.deepEqual(state.windows[0].trees[0].children.map(({ id }) => id), [inactive.id, internal.id]);
});

test('DI1: a fully restored window reuses stored expansion and tab names without browser IDs', async () => {
  const [{ createLiveState, copyLiveState }, { applyTreeAction }, { reconcileBrowserTrees }] = await modules;
  const state = createLiveState();
  const browser = { id: 1, type: 'normal', tabs: [{ id: 2, url: 'about:blank#restore', title: 'Synthetic page' }] };
  reconcileBrowserTrees(state, [browser], {});
  const win = state.windows[0];
  const tree = win.trees[0];
  const [tab] = tree.children;
  applyTreeAction(state, { type: 'rename', id: tab.id, name: 'Saved name' }, win.id);
  applyTreeAction(state, { type: 'expand', id: tree.id, expanded: false }, win.id);

  const restored = copyLiveState(state);
  const next = { ...browser, id: 9, tabs: [{ ...browser.tabs[0], id: 10, title: 'Changed title' }] };
  const { bindings } = reconcileBrowserTrees(restored, [next], {}, true);
  assert.equal(restored.windows.length, 1);
  assert.equal(bindings[9].tabs[10], tab.id);
  assert.equal(restored.windows[0].trees[0].expanded, false);
  assert.equal(restored.windows[0].trees[0].children[0].customName, 'Saved name');
  assert.equal(restored.windows[0].trees[0].children[0].title, 'Changed title');
});

test('DI3 and DI6: Tree totals are recursive, folder totals depend on expansion, and ancestors carry the dot marker', async () => {
  const [{ createLiveState, createWindow, createFolder, createTab }, , , { presentLiveState }] = await modules;
  const state = createLiveState();
  const win = createWindow();
  state.windows.push(win);
  const a = createFolder('A');
  const b = createFolder('B');
  a.expanded = true;
  const tab = createTab({ url: 'about:blank', title: 'Synthetic tab', active: true });
  b.children.push(tab);
  a.children.push(b);
  win.trees[0].children.push(a);
  win.active = tab.id;
  const tree = () => presentLiveState(state, new Map()).windows[0].trees[0];
  // Whether an ancestor's dot shows while expanded is the Settings "activeDot" choice, applied in CSS
  // (data-active-dot); presentation always marks every ancestor of the active tab (e2e covers both modes).
  assert.equal(tree().count, 1);
  assert.equal(tree().activeAncestor, true);
  assert.equal(tree().children[0].count, 0);
  assert.equal(tree().children[0].activeAncestor, true);
  assert.equal(tree().children[0].children[0].children[0].active, true);
  a.expanded = false;
  assert.equal(tree().children[0].count, 1);
  assert.equal(tree().children[0].activeAncestor, true);
});

test('TF4 and FB2: submitting an unchanged name is not a rename, clearing still brings back the live title', async () => {
  const { isRenameChange } = await import('../../src/panel/feedback.js');
  const [{ createLiveState, createWindow, createTab }, { applyTreeAction }, , { presentLiveState }] = await modules;
  assert.equal(isRenameChange('Live title', 'Live title'), false);
  assert.equal(isRenameChange('Live title', 'Mine'), true);
  assert.equal(isRenameChange('Mine', ''), true);

  const state = createLiveState();
  const win = createWindow();
  state.windows.push(win);
  const tab = createTab({ url: 'https://example.test/', title: 'Live title' });
  win.trees[0].children.push(tab);
  applyTreeAction(state, { type: 'rename', id: tab.id, name: 'Mine' }, win.id);
  assert.equal(tab.customName, 'Mine');
  applyTreeAction(state, { type: 'rename', id: tab.id, name: '' }, win.id);
  assert.equal(tab.customName, null);
  tab.title = 'New live title';
  assert.equal(presentLiveState(state, new Map()).windows[0].trees[0].children[0].title, 'New live title');
});

test('CL2/CS4: Closed hides group headers only with one open window and no Closed window groups', async () => {
  const [{ createLiveState, createWindow, createTab, windowTitles }, , , { presentLiveState }] = await modules;
  const state = createLiveState();
  const first = createWindow();
  const second = createWindow();
  const group = { windowRef: first.id, items: [createTab({ url: 'about:blank#closed', title: 'Closed tab' })] };
  state.windows.push(first);
  state.closed.groups.push(group);
  const showHeaders = (context) => presentLiveState(state, new Map(), context).closed.showGroupHeaders;

  assert.equal(showHeaders(), false);
  state.windows.push(second);
  assert.equal(showHeaders(), true);
  state.windows.pop();
  assert.equal(showHeaders({ windowNames: windowTitles([first, second]) }), true);
  assert.equal(showHeaders({ hasClosedWindowGroups: true }), true);
  state.closed.groups.push({ closedWindow: { closedAt: '2026-01-01T00:00:00.000Z' }, items: [] });
  assert.equal(showHeaders(), true);
});

test('CL2: a Closed group whose owner window no longer exists is still shown', async () => {
  const [{ createLiveState, createTab }, , , { presentLiveState }] = await modules;
  const state = createLiveState();
  state.closed.groups.push({ windowRef: 'gone-window', expanded: true, items: [createTab({ url: 'https://example.test/', title: 'Old tab' })] });
  const { closed } = presentLiveState(state, new Map());
  assert.equal(closed.groups.length, 1);
  assert.equal(closed.groups[0].items[0].title, 'Old tab');
});

test('CL2/CL3: Closed groups are toggled by a stable key, not by their position in a filtered list', async () => {
  const [{ createLiveState, createTab }, { applyTreeAction }, , { presentLiveState }] = await modules;
  const state = createLiveState();
  const tab = () => createTab({ url: 'https://example.test/', title: 'Old tab' });
  state.closed.groups.push(
    { windowRef: 'closing-window', expanded: true, items: [tab()] },
    { closedWindow: { closedAt: '2026-01-01T00:00:00.000Z' }, expanded: true, items: [tab()] },
    { closedWindow: { closedAt: '2026-01-01T00:00:00.000Z' }, expanded: true, items: [tab()] },
  );
  // The panel is shown the list without the closing window's group (reciprocity snapshot).
  const shown = { ...state, closed: { ...state.closed, groups: state.closed.groups.slice(1) } };
  const { closed } = presentLiveState(shown, new Map(), { action: (type, id, details) => applyTreeAction(state, { type, id, ...details }) });
  closed.groups[1].onToggle(false);
  assert.deepEqual(state.closed.groups.map(({ expanded }) => expanded), [true, true, false]);
  closed.groups[0].onToggle(false);
  assert.deepEqual(state.closed.groups.map(({ expanded }) => expanded), [true, false, false]);
});

test('CS3: only the focused window header shows the blue dot', async () => {
  const [{ createLiveState, createWindow }, , , { presentLiveState }] = await modules;
  const state = createLiveState();
  state.windows.push(createWindow(), createWindow());
  const dots = (focusedWindow) => presentLiveState(state, new Map(), { focusedWindow }).windows.map(({ active }) => active);
  assert.deepEqual(dots(state.windows[0].id), [true, false]);
  assert.deepEqual(dots(state.windows[1].id), [false, true]);
  assert.deepEqual(dots(undefined), [false, false]);
});

test('16: a Tree with only empty folders closes with them; a tab anywhere inside refuses', async () => {
  const [{ createLiveState, createWindow, createTree, createFolder }, { applyTreeAction }] = await modules;
  const state = createLiveState();
  const win = createWindow();
  const work = createTree('Work');
  const outer = createFolder('Outer');
  const inner = createFolder('Inner');
  outer.children.push(inner);
  work.children.push(outer);
  state.windows.push(win);
  win.trees.push(work);
  inner.children.push({ id: 'tab-1', kind: 'tab', url: 'https://example.com/', title: 'Example' });
  assert.throws(() => applyTreeAction(state, { type: 'close-tree', id: work.id }, win.id), /without tabs/);
  inner.children.length = 0;
  applyTreeAction(state, { type: 'close-tree', id: work.id }, win.id);
  assert.equal(win.trees.includes(work), false);
});
