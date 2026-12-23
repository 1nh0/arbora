'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const modules = Promise.all([
  import('../../src/shared/live-model.js'),
  import('../../src/background/stack-import.js'),
]);

// One window: a (stack 7), b (no stack), c (stack 7), d (stack 9, unnamed). The user had a Tree with a folder.
async function fixture() {
  const [{ createLiveState, createWindow, createTree, createFolder, createTab }] = await modules;
  const state = createLiveState();
  const window = createWindow();
  const tab = (name, url = `https://${name}.example/page`) => createTab({ url, title: name.toUpperCase() });
  const [a, b, c, d] = ['a', 'b', 'c', 'd'].map((name) => tab(name));
  const old = createTree('My old Tree');
  const folder = createFolder('Old folder');
  folder.children.push(c, d);
  old.children.push(b, folder);
  window.trees[0].children.push(a);
  window.trees.push(old);
  window.active = b.id;
  state.windows.push(window);
  const entries = [[a, 7], [b, -1], [c, 7], [d, 9]].map(([node, groupId], index) => ({ nativeId: 100 + index, nodeId: node.id, groupId }));
  return { state, window, a, b, c, d, entries };
}

test('#72 plan: a folder per stack in Vivaldi order, renamed stacks keep their name, others take the website', async () => {
  const [, { planStackImport }] = await modules;
  const { window, entries } = await fixture();
  const plan = planStackImport([{ id: window.id, title: 'Window 1', trees: window.trees, entries }], new Map([[7, 'Work'], [9, '']]));
  assert.equal(plan.blocked, null);
  assert.deepEqual([plan.tabs, plan.stacks, plan.loose, plan.removedTrees, plan.fresh], [4, 2, 1, 1, false]);
  assert.deepEqual(plan.windows[0].stacks, [
    { key: '7', name: 'Work', named: true, count: 2 },
    { key: '9', name: 'd.example', named: false, count: 1 },
  ]);
});

test('#72 apply: one Tree per window, nodes and bindings kept, Dynamic empty, old Trees gone', async () => {
  const [, { planStackImport, applyStackImport, IMPORT_TREE_NAME }] = await modules;
  const { state, window, a, b, c, d, entries } = await fixture();
  const plan = planStackImport([{ id: window.id, title: 'Window 1', trees: window.trees, entries }], new Map([[7, 'Work']]));
  const dynamicId = window.trees[0].id;
  const [treeId] = applyStackImport(state, plan, { 9: '  Renamed in preview ' });
  assert.equal(window.trees.length, 2);
  const [dynamic, tree] = window.trees;
  assert.deepEqual([dynamic.id, dynamic.isDefault, dynamic.children.length], [dynamicId, true, 0]);
  assert.deepEqual([tree.id, tree.name, tree.isDefault, tree.expanded], [treeId, IMPORT_TREE_NAME, false, true]);
  assert.deepEqual(tree.children.map((node) => node.kind === 'folder' ? node.name : node.id), ['Work', b.id, 'Renamed in preview']);
  assert.deepEqual(tree.children[0].children.map((node) => node.id), [a.id, c.id]);
  assert.deepEqual(tree.children[2].children.map((node) => node.id), [d.id]);
  assert.equal(window.active, b.id, 'the active tab is still the same node');
});

test('#72 a window whose tabs Arbora has not caught up with blocks the import; tokens follow the plan', async () => {
  const [, { planStackImport, planToken }] = await modules;
  const { window, entries } = await fixture();
  const plan = (list, groups = new Map()) => planStackImport([{ id: window.id, title: 'Window 1', trees: window.trees, entries: list }], groups);
  assert.match(plan(entries.slice(0, 3)).blocked, /catching up/);
  assert.match(plan([...entries.slice(0, 3), { nativeId: 9, nodeId: undefined, groupId: -1 }]).blocked, /catching up/);
  const same = await planToken(plan(entries));
  assert.equal(await planToken(plan(entries)), same);
  assert.notEqual(await planToken(plan(entries.map((entry) => ({ ...entry, groupId: -1 })))), same, 'a tab left its stack');
  assert.notEqual(await planToken(plan(entries, new Map([[7, 'Renamed']]))), same, 'a stack was renamed in Vivaldi');
});

test('#72 fresh: only Dynamic with tabs; stack names fall back to the shared website, then the first website', async () => {
  const [{ createWindow, createTab }, { planStackImport, stackName }] = await modules;
  const window = createWindow();
  const tab = createTab({ url: 'https://news.example/a', title: 'A' });
  window.trees[0].children.push(tab);
  const plan = planStackImport([{ id: window.id, title: 'Window 1', trees: window.trees, entries: [{ nativeId: 1, nodeId: tab.id, groupId: 3 }] }], new Map());
  assert.equal(plan.fresh, true);
  assert.equal(stackName('', [{ url: 'https://www.a.example/1' }, { url: 'https://a.example/2' }]).name, 'a.example');
  assert.equal(stackName('', [{ url: 'chrome://settings' }, { url: 'https://b.example/' }]).name, 'b.example');
  assert.equal(stackName('', [{ url: 'about:blank', title: 'Blank page' }]).name, 'Blank page');
  assert.equal(stackName('  Mine ', []).name, 'Mine');
});
