'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const model = import('../../src/shared/live-model.js');

test('Default Tree is unique, first, visible when needed, and stays with its window', async () => {
  const { copyLiveState, createFolder, createLiveState, createTree, createWindow, visibleTrees } = await model;
  const state = createLiveState();
  const first = createWindow();
  const second = createWindow();
  state.windows.push(first, second);
  const [defaultTree] = first.trees;
  assert.equal(defaultTree.name, 'Default');
  assert.equal(defaultTree.isDefault, true);
  assert.notEqual(second.trees[0].id, defaultTree.id);
  assert.deepEqual(visibleTrees(first), [defaultTree]);

  const work = createTree('Work');
  first.trees.push(work);
  assert.deepEqual(visibleTrees(first), [work]);
  defaultTree.children.push(createFolder('Projects'));
  assert.deepEqual(visibleTrees(first), [defaultTree, work]);

  for (const change of [
    ({ trees }) => { trees[0].name = 'Renamed'; },
    ({ trees }) => trees.reverse(),
    ({ trees }) => trees.shift(),
    ({ trees }) => { trees[0] = createWindow().trees[0]; },
    ({ trees }) => trees.push(createWindow().trees[0]),
  ]) {
    const draft = structuredClone(state);
    change(draft.windows[0]);
    assert.throws(() => copyLiveState(draft, state), /Default Tree/);
  }

  const reassigned = structuredClone(state);
  const [closedWindow] = reassigned.windows.splice(0, 1);
  const newWindow = createWindow();
  newWindow.trees[0] = closedWindow.trees[0];
  reassigned.windows.push(newWindow);
  assert.throws(() => copyLiveState(reassigned, state), /stays with its window/);

  const closed = structuredClone(state);
  closed.windows.shift();
  assert.deepEqual(copyLiveState(closed, state).windows, [second]);
});

test('mixed contents keep their order and Trees and tabs have exactly one owner', async () => {
  const { activateTab, copyLiveState, createFolder, createLiveState, createTab, createTree, createWindow } = await model;
  const state = createLiveState();
  const first = createWindow();
  const second = createWindow();
  state.windows.push(first, second);
  const [tree] = first.trees;
  const folder = createFolder('Projects');
  const tab = createTab({ url: 'about:blank', title: 'Synthetic tab', now: 100 });
  const other = createTab({ url: 'about:blank', title: 'Other tab', now: 101 });
  tree.children.push(tab, folder, other);
  activateTab(first, tab.id, 110);

  assert.deepEqual(copyLiveState(state), state);
  assert.deepEqual(copyLiveState(state).windows[0].trees[0].children.map(({ id }) => id), [tab.id, folder.id, other.id]);
  assert.throws(() => activateTab(second, tab.id, 111), /belong to its window/);
  second.active = tab.id;
  assert.throws(() => copyLiveState(state), /belong to its window/);
  second.active = null;
  second.trees[0].children.push(tab);
  assert.throws(() => copyLiveState(state), /occur only once/);
  second.trees[0].children.pop();
  folder.children.push(createTree('Nested Tree'));
  assert.throws(() => copyLiveState(state), /top level/);
  folder.children.pop();
  tab.children = [createFolder('Nested under tab')];
  assert.throws(() => copyLiveState(state), /Tabs cannot contain other items/);
});

test('view tracking records background opens and activations and only seeds missing times', async () => {
  const { activateTab, copyLiveState, createLiveState, createTab, createWindow, seedLastActive } = await model;
  const state = createLiveState();
  const window = createWindow();
  state.windows.push(window);
  const makeTab = (options) => createTab({ url: 'about:blank', title: 'Synthetic tab', now: 200, ...options });
  const background = makeTab();
  const restored = makeTab({ restoredOrCopied: true, active: true, lastAccessed: 125 });
  const active = makeTab({ active: true, lastAccessed: 130 });
  window.trees[0].children.push(background, restored, active);
  assert.deepEqual(window.trees[0].children.map(({ unread }) => unread), [true, false, false]);
  assert.deepEqual(window.trees[0].children.map(({ lastActiveAt }) => lastActiveAt), [null, 125, 200]);

  seedLastActive(background, 150);
  seedLastActive(restored, 175);
  assert.equal(background.lastActiveAt, 150);
  assert.equal(restored.lastActiveAt, 125);
  background.title = 'Updated synthetic title';
  background.customName = 'Custom name';
  assert.equal(copyLiveState(state).windows[0].trees[0].children[0].unread, true);

  activateTab(window, background.id, 300);
  seedLastActive(background, 400);
  assert.equal(window.active, background.id);
  assert.equal(background.unread, false);
  assert.equal(background.lastActiveAt, 300);
  assert.equal(background.openedAt, 200);
  assert.deepEqual(copyLiveState(state), state);
});

test('the persisted model excludes private data, browser IDs and derived tab fields', async () => {
  const { copyLiveState, createLiveState, createTab, createWindow } = await model;
  const state = createLiveState();
  const window = createWindow();
  const tab = createTab({ url: 'about:blank', title: 'Synthetic tab' });
  state.windows.push(window);
  window.trees[0].children.push(tab);
  const expected = structuredClone(state);
  window.browserWindowId = 12;
  tab.browserTabId = 18;
  tab.favIconUrl = 'data:,synthetic';
  tab.discarded = true;
  assert.deepEqual(copyLiveState(state), expected);

  window.incognito = true;
  assert.throws(() => copyLiveState(state), /Private windows/);
  window.incognito = false;
  tab.incognito = true;
  assert.throws(() => copyLiveState(state), /Private items/);
  tab.incognito = false;
  tab.id = 18;
  assert.throws(() => copyLiveState(state), /Expected an Arbora ID/);
});

test('IN2 (#101): the tab you leave is stamped with the time it stopped being active', async () => {
  const { activateTab, copyLiveState, createLiveState, createTab, createWindow, deactivateTab, effectiveLastActiveAt } = await model;
  const state = createLiveState();
  const window = createWindow();
  state.windows.push(window);
  const a = createTab({ url: 'about:blank', title: 'A', active: true, now: 100 });
  const b = createTab({ url: 'about:blank', title: 'B', now: 100 });
  window.trees[0].children.push(a, b);
  activateTab(window, a.id, 100);
  // A is used for a long time, then the active tab changes A -> B.
  activateTab(window, b.id, 900);
  assert.equal(a.lastActiveAt, 900);
  assert.equal(b.lastActiveAt, 900);
  // Re-activating the already active tab does not move anything else.
  activateTab(window, b.id, 950);
  assert.equal(a.lastActiveAt, 900);
  // The active tab is never counted as inactive.
  assert.equal(effectiveLastActiveAt(window, b, 5000), 5000);
  assert.equal(effectiveLastActiveAt(window, a, 5000), 900);
  // A window that loses its active tab stamps it too.
  deactivateTab(window, 1200);
  assert.equal(window.active, null);
  assert.equal(b.lastActiveAt, 1200);
  assert.deepEqual(copyLiveState(state), state);
});

test('MW3 (#105): window titles number the windows in the list the panel shows', async () => {
  const { windowTitles } = await model;
  const titles = windowTitles([{ id: 'x' }, { id: 'y' }]);
  assert.equal(titles.get('x'), 'Window 1');
  assert.equal(titles.get('y'), 'Window 2');
});

test('new expandable sections start collapsed, persisted choices remain independent', async () => {
  const {createLiveState,createWindow,createTree,createFolder,copyLiveState}=await model;
  const state=createLiveState(),win=createWindow(),tree=createTree('Synthetic Tree'),folder=createFolder('Synthetic Folder');
  state.windows.push(win);win.trees.push(tree);tree.children.push(folder);
  assert.equal(win.expanded,false);assert.equal(win.trees[0].expanded,false);
  assert.equal(tree.expanded,false);assert.equal(folder.expanded,false);
  assert.equal(state.closed.expanded,false);assert.ok(Object.values(state.viewExpanded).every(x=>x===false));
  tree.expanded=true;state.viewExpanded.duplicate=true;
  const restored=copyLiveState(JSON.parse(JSON.stringify(state)));
  assert.equal(restored.windows[0].trees[1].expanded,true);
  assert.equal(restored.windows[0].trees[1].children[0].expanded,false);
  assert.equal(restored.viewExpanded.duplicate,true);assert.equal(restored.viewExpanded.hibernated,false);
});
