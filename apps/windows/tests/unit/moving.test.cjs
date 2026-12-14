'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const modules = Promise.all([
  import('../../src/shared/live-model.js'),
  import('../../src/shared/tree-actions.js'),
  import('../../src/panel/tree-selection.js'),
]);

test('MO1/MO2 and DD1/DD3: move selected roots in tree order and keep their subtrees and IDs', async () => {
  const [{ createLiveState, createWindow, createFolder, createTab, copyLiveState, activateTab },
    { applyMove, findItem, moveSources }] = await modules;
  const state = createLiveState();
  const from = createWindow();
  const to = createWindow();
  state.windows.push(from, to);
  const a = createFolder('A');
  const child = createFolder('Child');
  const tab = createTab({ url: 'about:blank', title: 'Synthetic tab' });
  const b = createFolder('B');
  const c = createFolder('C');
  from.trees[0].children.push(a, b);
  to.trees[0].children.push(c);
  a.children.push(child);
  child.children.push(tab);
  activateTab(from, tab.id);

  applyMove(moveSources(state, [b.id, child.id, a.id]), findItem(state, c.id), 'inside');
  assert.deepEqual(c.children, [a, b]);
  assert.deepEqual(a.children, [child]);
  assert.equal(child.children[0], tab);
  assert.equal(from.active, null);
  assert.doesNotThrow(() => copyLiveState(state));
});

test('DD4 and MO3: depth, cycles, window kinds and Default Tree validate the whole move', async () => {
  const [{ createLiveState, createWindow, createFolder, createTree, createTab, FOLDER_DEPTH_ERROR },
    { applyMove, findItem, moveSources, planMove, applyTreeAction }] = await modules;
  const state = createLiveState();
  const window = createWindow();
  const other = createWindow();
  state.windows.push(window, other);
  const [tree] = window.trees;
  const named = createTree('Named');
  window.trees.push(named);
  const a = createFolder('A');
  const b = createFolder('B');
  const child = createFolder('Child');
  b.children.push(child);
  tree.children.push(a, b);
  const levels = [other.trees[0]];
  for (let depth = 1; depth <= 16; depth++) {
    const folder = createFolder('Level ' + depth);
    levels.at(-1).children.push(folder);
    levels.push(folder);
  }
  const tab = createTab({ url: 'about:blank', title: 'Synthetic tab' });
  tree.children.push(tab);
  const item = (node) => findItem(state, node.id);
  const sources = (...nodes) => moveSources(state, nodes.map(({ id }) => id));
  const previous = structuredClone(state);
  assert.throws(() => applyMove(sources(a, b), item(levels[15]), 'inside'), { message: FOLDER_DEPTH_ERROR });
  assert.deepEqual(state, previous);
  assert.equal(planMove(sources(b), item(child), 'inside').allowed, false);
  assert.equal(planMove(sources(named), item(other.trees[0]), 'before').allowed, false);
  assert.equal(planMove(sources(named), item(other.trees[0]), 'after').allowed, true);
  assert.equal(planMove(sources(tree), item(other.trees[0]), 'after').allowed, false);
  assert.equal(planMove(sources(tab), item(levels[16]), 'inside').allowed, true);
  assert.throws(() => applyTreeAction(state, { type: 'new-move-folder', id: levels[16].id, ids: [tab.id] }),
    { message: FOLDER_DEPTH_ERROR });
  const id = applyTreeAction(state, { type: 'new-move-folder', id: levels[15].id, ids: [tab.id] });
  assert.equal(findItem(state, id).depth, 16);
  other.incognito = true;
  assert.equal(planMove(sources(tab), item(levels[16]), 'inside').allowed, false);
});

test('MS1–MS3: selection toggles, replaces and extends visible ranges of the same kind', async () => {
  const [, , { createTreeSelection }] = await modules;
  const { ids, select, modify } = createTreeSelection();
  const tab = (id) => ({ kind: 'tab', id });
  const folder = { kind: 'folder', id: 'folder' };
  const visible = ['a', 'b', 'c'];
  select(tab('a'), false);
  modify(tab('c'), { shiftKey: true }, visible);
  assert.deepEqual([...ids], visible);
  modify(folder, { ctrlKey: true }, []);
  assert.deepEqual([...ids], visible);
  modify(tab('b'), { ctrlKey: true }, []);
  assert.deepEqual([...ids], ['a', 'c']);
  modify(tab('d'), { shiftKey: true }, ['d', 'e']);
  assert.deepEqual([...ids], ['a', 'c']);
  modify(tab('a'), { ctrlKey: true, shiftKey: true }, visible);
  assert.deepEqual([...ids], ['a', 'c', 'b']);
  select(folder);
  modify(tab('b'), { ctrlKey: true }, []);
  assert.deepEqual([...ids], ['folder']);
});
