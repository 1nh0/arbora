'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const modules = Promise.all([
  import('../../src/shared/tab-views.js'),
  import('../../src/shared/live-model.js'),
  import('../../src/shared/search.js'),
  import('../../src/panel/tree-selection.js'),
  import('../../src/shared/tree-actions.js'),
  import('../../src/panel/live-layout.js'),
  import('../../src/shared/settings-preferences.js'),
]);
const day = 86_400_000;

test('DU1: duplicates need the same address (query kept, #part and host case ignored) and the same title', async () => {
  const [{ duplicateKey, duplicateAddress }] = await modules;
  assert.equal(duplicateAddress('https://Example.invalid/Page?ref=mail#top'), 'https://example.invalid/Page?ref=mail');
  assert.equal(duplicateAddress('https://User@Example.invalid:443/Page/'), 'https://User@example.invalid:443/Page/');
  assert.equal(duplicateAddress('https://[2001:DB8::1]:443/Page'), 'https://[2001:db8::1]:443/Page');
  assert.equal(duplicateAddress('about:blank#sample'), 'about:blank');
  const page = duplicateKey('https://example.invalid/Page?v=1', 'Title');
  assert.equal(duplicateKey('https://EXAMPLE.invalid/Page?v=1#later', 'Title'), page, 'host case and #part are ignored');
  assert.notEqual(duplicateKey('https://example.invalid/Page?v=2', 'Title'), page, 'a different query is a different page');
  assert.notEqual(duplicateKey('https://example.invalid/Page?v=1', 'Other title'), page, 'a different title is not a duplicate');
  for (const difference of ['http://example.invalid/Page?v=1', 'https://www.example.invalid/Page?v=1',
    'https://example.invalid/page?v=1', 'https://example.invalid/Page/?v=1', 'https://example.invalid:443/Page?v=1']) {
    assert.notEqual(duplicateKey(difference, 'Title'), page);
  }
  assert.equal(duplicateKey('', 'Title'), '', 'a tab with no address is never a duplicate');
});

test('VW3–VW8: view membership uses all windows, native discard, search fields and logical order', async () => {
  const [
    { collectTabViews }, model, { defaultSearchOptions }, , , { presentLiveState }, { normalizeViewVisibility },
  ] = await modules;
  const windows = [model.createWindow(), model.createWindow()];
  const now = 10 * day;
  const [first, second] = windows;
  const work = model.createFolder('Work');
  first.trees[0].children.push(work);
  const add = (parent, title, url, openedAt, accessed) => {
    const tab = model.createTab({ url, title, now: openedAt, lastAccessed: accessed });
    parent.children.push(tab);
    return tab;
  };
  // DU1 (AD5): the same address (?query included, #part ignored) and the same title.
  const older = add(work, 'Same page', 'https://site.invalid/Page?ref=x#older', now - 6 * day, now - 4 * day);
  const newer = add(second.trees[0], 'Same page', 'https://site.invalid/Page?ref=x#newer', now - 2 * day, now - 2 * day);
  const cold = add(first.trees[0], 'Cold', 'https://site.invalid/Page/', now - day, now - 5 * day);
  const active = add(second.trees[0], 'Active', 'about:blank', now - 7 * day, now - 6 * day);
  model.activateTab(second, active.id, now - 6 * day);
  const boundary = add(work, 'Boundary', 'about:blank#b', now - day, now - day);
  const unknown = add(work, 'Unknown time', 'about:blank#c', now - day, undefined);
  const args = { windowNames: model.windowTitles(windows), tabDisplay: { [cold.id]: { discarded: true } }, inactiveDays: 1, now };
  const result = collectTabViews(windows, args);
  const ids = (entries) => entries.map(({ node }) => node.id);
  assert.deepEqual(ids(result.unread), [boundary.id, unknown.id, cold.id, newer.id, older.id]);
  assert.deepEqual(result.inactive.map(({ node, age }) => [node.id, age]), [[older.id, 4], [newer.id, 2]]);
  assert.equal(result.nextRefresh, now + 1);
  assert.deepEqual(ids(result.hibernated), [cold.id]);
  assert.deepEqual(result.duplicate[0].ids, [older.id, newer.id]);
  assert.deepEqual(result.duplicate[0].rows[0].path, ['Window 1', 'Default', 'Work']);
  const state = { ...model.createLiveState(), windows };
  const shown = presentLiveState(state, new Map(), {
    tabViews: result, viewVisibility: normalizeViewVisibility(), collapsedGroups: new Set(),
    viewHandlers: () => ({}), viewMenu: () => undefined,
  });
  assert.deepEqual(shown.views.map(({ key }) => key), ['unread', 'duplicate', 'inactive', 'hibernated']);
  const options = defaultSearchOptions();
  const filtered = collectTabViews(windows, { ...args, query: { words: ['newer'], options } });
  assert.deepEqual(ids(filtered.duplicate[0].rows), [newer.id]);
  assert.deepEqual(filtered.duplicate[0].ids, [older.id, newer.id]);
  assert.deepEqual(filtered.hibernated, []);
  const later = collectTabViews(windows, { ...args, tabDisplay: {}, now: now + 1 });
  assert.deepEqual(ids(later.inactive), [cold.id, older.id, newer.id, boundary.id]);
});

test('VW6: view paths count all open windows when Other Windows filters the list', async () => {
  const [{ collectTabViews }, model] = await modules;
  const windows = [model.createWindow(), model.createWindow()];
  const tab = model.createTab({ url: 'about:blank', title: 'Synthetic', now: 1 });
  windows[0].trees[0].children.push(tab);
  const windowNames = model.windowTitles(windows);
  const twoOpen = collectTabViews([windows[0]], { windowNames, windowCount: 2, inactiveDays: 1, now: 2 });
  assert.deepEqual(twoOpen.unread[0].path, ['Window 1', 'Default']);
  const oneOpen = collectTabViews([windows[0]], { windowNames, windowCount: 1, inactiveDays: 1, now: 2 });
  assert.deepEqual(oneOpen.unread[0].path, ['Default']);
});

test('MS3 and VW7: repeated rows share selected IDs but range anchors belong to one section', async () => {
  const [, , , { createTreeSelection }] = await modules;
  const { ids, select, modify } = createTreeSelection();
  const tab = (id) => ({ id, kind: 'tab' });
  select(tab('a'), true, 'unread');
  modify(tab('b'), { shiftKey: true }, ['a', 'b'], 'window');
  assert.deepEqual([...ids], ['a']);
  modify(tab('b'), { ctrlKey: true, shiftKey: true }, ['a', 'b'], 'unread');
  assert.deepEqual([...ids], ['a', 'b']);
  modify(tab('a'), { ctrlKey: true }, [], 'window');
  assert.deepEqual([...ids], ['b']);
  modify(tab('c'), { ctrlKey: true, shiftKey: true }, ['a', 'b', 'c'], 'window');
  assert.deepEqual([...ids], ['b', 'a', 'c']);
});

test('VW9 and UN3: view expansion and read marks copy into live state without a hierarchy edit', async () => {
  const [, model, , , { applyTreeAction }] = await modules;
  const state = model.createLiveState();
  const window = model.createWindow();
  state.windows.push(window);
  const tab = model.createTab({ url: 'about:blank', title: 'Synthetic' });
  window.trees[0].children.push(tab);
  applyTreeAction(state, { type: 'expand-view', key: 'unread', expanded: false });
  applyTreeAction(state, { type: 'mark-read', ids: [tab.id, 'closed-in-the-meantime'] });
  const persisted = model.copyLiveState(state);
  assert.equal(persisted.viewExpanded.unread, false);
  assert.deepEqual(persisted.windows[0].trees[0].children, [{ ...tab, unread: false }]);
  assert.equal(persisted.windows[0].active, null);
});

test('optional tab trees merge common paths, retain identity and prune empty branches', async () => {
  const [{collectTabViews}, model, , , , {presentLiveState}, settings] = await modules;
  const [one, two] = [model.createWindow(), model.createWindow()];
  const [parent, folder] = ['Parent', 'Nested'].map(name => model.createFolder(name));
  one.trees[0].children.push(parent);
  parent.children.push(folder);
  const copies = Array.from({length:3}, () => model.createTab({title:'Shared', url:'https://example.test/', now:10}));
  folder.children.push(...copies.slice(0,2));
  two.trees[0].children.push(copies[2]);
  const display = Object.fromEntries(copies.map(tab => [tab.id, {discarded:true}]));
  let menuIds;
  const collapsed = new Set();
  function show(windows, options) {
    const context = {windowNames:model.windowTitles(windows), tabDisplay:display};
    const state = {...model.createLiveState(), windows};
    return presentLiveState(state, new Map(), {...context, tabViews:collectTabViews(windows, context),
      folderIconPreferences:settings.normalizePreferences(options), viewVisibility:settings.normalizeViewVisibility(),
      viewHandlers:()=>({}), viewMenu:()=>{}, branchExpanded:key=>!collapsed.has(key),
      setBranchExpanded:(key, open)=>open ? collapsed.delete(key) : collapsed.add(key),
      branchMenu:(_,branch)=>{ menuIds=branch.ids; }}).views;
  }
  const opts = {duplicateTree:true, hibernatedTree:true};
  const views = show([one,two], opts);
  const group = views.find(v=>v.key==='duplicate').groups[0];
  assert.deepEqual(group.branches.map(n=>n.title), ['Window 1','Window 2']);
  const nested = group.branches[0].children[0].children[0].children[0];
  assert.equal(nested.title, 'Nested');
  assert.equal(nested.count, 2);
  assert.deepEqual(nested.children.map(t=>t.id), copies.slice(0,2).map(t=>t.id));
  assert.equal(nested.children[0].pathText, undefined);
  assert.equal(nested.onRename, undefined);
  const tree = show([one], opts).find(v=>v.key==='hibernated').branches[0];
  assert.equal(tree.kind, 'tree');
  tree.onContextMenu({});
  assert.deepEqual(menuIds, copies.slice(0,2).map(t=>t.id));
  tree.onToggle(false);
  assert.equal(show([one], opts).find(v=>v.key==='hibernated').branches[0].expanded, false);
  assert.equal(show([one], opts).find(v=>v.key==='duplicate').groups[0].branches[0].expanded, true);
  for (const view of show([one], {}).filter(v=>['duplicate','hibernated'].includes(v.key))) {
    assert.match(view.rows[0].pathText, /Parent › Nested/);
  }
  for (const tab of folder.children) display[tab.id].discarded=false;
  assert.equal(show([one],opts).some(v=>v.key==='hibernated'), false);
  assert.equal(folder.children.length,2);
  folder.children.pop();
  assert.equal(show([one],opts).some(v=>v.key==='duplicate'), false);
});
