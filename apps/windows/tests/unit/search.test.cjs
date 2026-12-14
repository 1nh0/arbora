'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const search = import('../../src/shared/search.js');
const model = import('../../src/shared/live-model.js');
const layout = import('../../src/panel/live-layout.js');

async function fixture() {
  const { createFolder, createLiveState, createTab, createTree, createWindow } = await model;
  const state = createLiveState();
  const one = createWindow();
  const two = createWindow();
  state.windows.push(one, two);
  const work = createTree('Work');
  const clients = createFolder('Clients');
  const deep = createFolder('Deep');
  clients.expanded = false;
  deep.expanded = false;
  const old = createTab({ url: 'https://example.invalid/a', title: 'Old client notes' });
  const urlOnly = createTab({ url: 'https://example.invalid/zebra-page', title: 'Unrelated' });
  const named = createTab({ url: 'https://example.invalid/b', title: 'Plain' });
  named.customName = 'Quokka board';
  deep.children.push(old);
  clients.children.push(deep, urlOnly);
  work.children.push(clients, named);
  work.expanded = false;
  one.trees.push(work);
  const other = createTab({ url: 'https://example.invalid/c', title: 'Second window page' });
  two.trees[0].children.push(other);
  const closedTab = createTab({ url: 'https://example.invalid/d', title: 'Client archive' });
  closedTab.closedAt = '2026-01-01T00:00:00Z';
  closedTab.path = ['Work', 'Clients'];
  state.closed.groups.push({ windowRef: one.id, expanded: false, items: [closedTab] });
  return { state, ids: { work, clients, deep, old, urlOnly, named, other, one, two } };
}

test('SE1: words match case-insensitively, anywhere, in any order; fewer than 2 characters do not search', async () => {
  const { searchWords, nodeMatches, defaultSearchOptions } = await search;
  assert.equal(searchWords('c'), null);
  assert.equal(searchWords('  c '), null);
  assert.deepEqual(searchWords('CL'), ['cl']);
  assert.deepEqual(searchWords('CLIENT old'), ['client', 'old']);
  const { ids } = await fixture();
  const options = defaultSearchOptions();
  assert.equal(nodeMatches(ids.old, searchWords('CLIENT old'), options), true);
  assert.equal(nodeMatches(ids.old, searchWords('old missing'), options), false);
  assert.equal(nodeMatches(ids.old, searchWords('ote'), options), true);
});

test('SE2: each option decides what is searched', async () => {
  const { searchWords, nodeMatches, defaultSearchOptions } = await search;
  const { ids } = await fixture();
  const all = defaultSearchOptions();
  assert.equal(nodeMatches(ids.urlOnly, searchWords('zebra'), all), true);
  assert.equal(nodeMatches(ids.urlOnly, searchWords('zebra'), { ...all, url: false }), false);
  assert.equal(nodeMatches(ids.named, searchWords('quokka'), all), true);
  assert.equal(nodeMatches(ids.named, searchWords('quokka'), { ...all, custom: false }), false);
  assert.equal(nodeMatches(ids.old, searchWords('client'), { ...all, title: false }), false);
  assert.equal(nodeMatches(ids.clients, searchWords('clients'), all), true);
  assert.equal(nodeMatches(ids.clients, searchWords('clients'), { ...all, folders: false }), false);
});

test('SE1/SB3: filter mode keeps matches and their ancestors, and Closed matches stay in Closed', async () => {
  const { searchWords, filterLiveState, defaultSearchOptions } = await search;
  const { state, ids } = await fixture();
  const all = defaultSearchOptions();
  const found = filterLiveState(state, searchWords('old'), all);
  assert.equal(found.matches, 1);
  assert.deepEqual(found.state.windows.map((win) => win.id), [ids.one.id]);
  const [work] = found.state.windows[0].trees;
  assert.deepEqual(work.children.map((node) => node.name), ['Clients']);
  assert.deepEqual(work.children[0].children.map((node) => node.name), ['Deep']);
  assert.equal(found.state.closed.groups.length, 0);

  const closed = filterLiveState(state, searchWords('archive'), all);
  assert.equal(closed.state.windows.length, 0);
  assert.equal(closed.state.closed.groups[0].items[0].title, 'Client archive');
  assert.equal(filterLiveState(state, searchWords('archive'), { ...all, closed: false }).matches, 0);
  assert.equal(filterLiveState(state, searchWords('nothing here'), all).matches, 0);
});

test('SE3: only collapsed folders on the path to a match are expanded', async () => {
  const { searchWords, filterLiveState, defaultSearchOptions } = await search;
  const { state, ids } = await fixture();
  // Explicit previously expanded windows: only the requested Work path should be expanded.
  ids.one.expanded = ids.two.expanded = ids.two.trees[0].expanded = true;
  const noClosed = { ...defaultSearchOptions(), closed: false };
  const found = filterLiveState(state, searchWords('old'), noClosed);
  assert.deepEqual(found.expansions.map((item) => item.id).sort(),
    [ids.work.id, ids.clients.id, ids.deep.id].sort());
  // Nothing already expanded is touched.
  ids.deep.expanded = true;
  const again = filterLiveState(state, searchWords('old'), noClosed);
  assert.equal(again.expansions.some((item) => item.id === ids.deep.id), false);
  const second = filterLiveState(state, searchWords('second window'), defaultSearchOptions());
  assert.deepEqual(second.expansions, []);
});

test('SB3: list mode lists open tabs first, then closed ones, with paths', async () => {
  const { searchWords, listSearchResults, defaultSearchOptions } = await search;
  const { windowTitles } = await model;
  const { state } = await fixture();
  const names = windowTitles(state.windows);
  const { open, closed } = listSearchResults(state, searchWords('client'), defaultSearchOptions(), names);
  assert.deepEqual(open.map(({ node, path }) => [node.title, path.join(' › ')]), [
    ['Old client notes', 'Window 1 › Work › Clients › Deep'],
    ['Unrelated', 'Window 1 › Work › Clients'],
  ]);
  assert.deepEqual(closed.map(({ node, path }) => [node.title, path.join(' › ')]),
    [['Client archive', 'Closed › Work › Clients']]);
  const alone = structuredClone(state);
  alone.windows.pop();
  const [first] = listSearchResults(alone, searchWords('old'), defaultSearchOptions(), names).open;
  assert.equal(first.path.join(' › '), 'Work › Clients › Deep');
});

test('VW6/SB3: list paths count all open windows when Other Windows filters the list', async () => {
  const { searchWords, listSearchResults, defaultSearchOptions } = await search;
  const { windowTitles } = await model;
  const { state, ids } = await fixture();
  const names = windowTitles(state.windows);
  const currentOnly = { ...state, windows: [ids.one] };
  const [twoOpen] = listSearchResults(currentOnly, searchWords('old'), defaultSearchOptions(), names, 2).open;
  assert.equal(twoOpen.path.join(' › '), 'Window 1 › Work › Clients › Deep');
  const [oneOpen] = listSearchResults(currentOnly, searchWords('old'), defaultSearchOptions(), names, 1).open;
  assert.equal(oneOpen.path.join(' › '), 'Work › Clients › Deep');
});

test('SB3: matching text is highlighted without changing the title', async () => {
  const { highlightParts } = await search;
  const parts = highlightParts('Old Client notes', ['client', 'o']);
  assert.equal(parts.map((part) => part.text).join(''), 'Old Client notes');
  assert.deepEqual(parts.filter((part) => part.hit).map((part) => part.text), ['O', 'Client', 'o']);
});

test('search presentation keeps the window numbers of the unfiltered model', async () => {
  const { searchWords, filterLiveState, defaultSearchOptions } = await search;
  const { windowTitles } = await model;
  const { presentLiveState } = await layout;
  const { state } = await fixture();
  const found = filterLiveState(state, searchWords('second window'), defaultSearchOptions());
  const shown = presentLiveState(found.state, new Map(), {
    filtered: true, windowNames: windowTitles(state.windows),
  });
  assert.deepEqual(shown.windows.map((win) => win.title), ['Window 2']);
});

async function standardSet() {
  const { createFolder, createLiveState, createTab, createTree, createWindow } = await model;
  const state = createLiveState();
  const win = createWindow();
  state.windows.push(win);
  const work = createTree('Work');
  const clients = createFolder('Clients');
  const old = createFolder('Old');
  old.children.push(createTab({ url: 'https://example.invalid/o1', title: 'Archive one' }),
    createTab({ url: 'https://example.invalid/o2', title: 'Archive two' }));
  clients.children.push(createTab({ url: 'https://example.invalid/c1', title: 'Client alpha' }),
    createTab({ url: 'https://example.invalid/c2', title: 'Client beta' }),
    createTab({ url: 'https://example.invalid/c3', title: 'Client gamma' }), old);
  work.children.push(clients, createTab({ url: 'https://example.invalid/l1', title: 'Loose one' }));
  win.trees.push(work);
  return { state, work, clients, old };
}

test('SE-01 (#131): "CLIENT old" on the Standard set gives the same tabs in filter and list mode', async () => {
  const { searchWords, filterLiveState, listSearchResults, defaultSearchOptions } = await search;
  const { windowTitles } = await model;
  const { state } = await standardSet();
  const words = searchWords('CLIENT old');
  const listed = listSearchResults(state, words, defaultSearchOptions(), windowTitles(state.windows)).open
    .map(({ node }) => node.title).sort();
  assert.deepEqual(listed, ['Archive one', 'Archive two']);
  const found = filterLiveState(state, words, defaultSearchOptions());
  const titles = [];
  (function collect(nodes) {
    for (const node of nodes) if (node.kind === 'tab') titles.push(node.title); else collect(node.children);
  })(found.state.windows.flatMap((win) => win.trees));
  assert.deepEqual(titles.sort(), listed);
  const noFolders = filterLiveState(state, words, { ...defaultSearchOptions(), folders: false });
  assert.equal(noFolders.state.windows.length, 0);
});

test('SE3 (#130): a match in a collapsed closed folder or Closed path is shown, its path expanded', async () => {
  const { searchWords, filterLiveState, defaultSearchOptions } = await search;
  const { createFolder, createTab, createLiveState } = await model;
  const state = createLiveState();
  state.closed.expanded = false;
  // A closed folder with children, collapsed.
  const folder = createFolder('Archive');
  folder.expanded = false;
  const inner = createFolder('Inner');
  inner.expanded = false;
  inner.children.push(createTab({ url: 'https://example.invalid/z', title: 'Quokka closed' }));
  folder.children.push(inner);
  state.closed.groups.push({ windowRef: 'w', expanded: false, items: [folder] });
  // A closed tab stored with a path, whose path is collapsed.
  const stored = createTab({ url: 'https://example.invalid/y', title: 'Wombat closed' });
  stored.path = ['Work', 'Old'];
  state.closed.groups.push({ windowRef: 'w', expanded: false, items: [stored],
    pathExpansion: { default: true, paths: { '["Work"]': false } } });
  const found = filterLiveState(state, searchWords('quokka'), defaultSearchOptions());
  assert.equal(found.matches, 1);
  assert.deepEqual(found.expansions.map((item) => [item.type, item.id ?? item.key]).sort(), [
    ['expand-closed', undefined], ['expand-closed-group', found.state.closed.groups[0].key],
    ['expand-closed-item', folder.id], ['expand-closed-item', inner.id]].sort());
  const path = filterLiveState(state, searchWords('wombat'), defaultSearchOptions());
  assert.deepEqual(path.expansions.filter((item) => item.type === 'expand-closed-path')
    .map((item) => item.pathKey), ['["Work"]']);
  // Folder names above a closed tab count in filter mode too.
  assert.equal(filterLiveState(state, searchWords('work old wombat'), defaultSearchOptions()).matches, 1);
});
