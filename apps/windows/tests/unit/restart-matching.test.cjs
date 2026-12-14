'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const modules = Promise.all([
  import('../../src/background/restart-matching.js'),
  import('../../src/shared/live-model.js'),
]);
const url = (name) => 'about:blank#' + name;
const native = (id, names) => ({ id, tabs: names.map((name, index) => ({ id: id * 100 + index, index, url: url(name) })) });

function saved(model, names) {
  const window = model.createWindow();
  window.trees[0].children = names.map((name) => model.createTab({ url: url(name), title: name }));
  window.browserOrder = window.trees[0].children.map(({ id }) => id);
  return window;
}

test('RS2 scores URL overlap by occurrences and claims a saved window once', async () => {
  const [{ matchWindows }, model] = await modules;
  const first = saved(model, ['alpha', 'alpha', 'beta']);
  const second = saved(model, ['alpha', 'gamma']);
  const weak = native(3, ['alpha', 'gamma']);
  const strong = native(2, ['alpha', 'alpha', 'beta', 'new']);
  const unrelated = native(4, ['other']);
  const competing = native(5, ['beta']);
  const matches = matchWindows([first, second], [weak, strong, unrelated, competing], new Map());
  assert.deepEqual([...matches], [[strong.id, first], [weak.id, second]]);
});

test('RS2 / RS6 / EC4: a startup page alone does not match a saved window', async () => {
  const [{ matchWindows }, model] = await modules;
  const shared = 'https://shared.example.test/';
  for (const startup of ['about:blank', 'chrome://newtab/', 'vivaldi://startpage/',
    'chrome://vivaldi-webui/startpage', 'chrome://vivaldi-webui/startpage?source=synthetic']) {
    const window = saved(model, []);
    window.trees[0].children = [startup, shared].map((url) => model.createTab({ url }));
    const fresh = { id: 1, tabs: [{ id: 100, index: 0, url: startup }] };
    assert.equal(matchWindows([window], [fresh], new Map()).size, 0, startup);

    const restored = { ...fresh, tabs: [...fresh.tabs, { id: 101, index: 1, url: shared }] };
    assert.equal(matchWindows([window], [restored], new Map()).get(restored.id), window, startup);
  }
});

test('RS3 matches duplicate URLs using saved browser order across folders', async () => {
  const [{ matchTabs }, model] = await modules;
  const window = saved(model, ['duplicate', 'anchor', 'duplicate']);
  const [first, anchor, second] = window.trees[0].children;
  const folder = model.createFolder('Synthetic folder');
  folder.children.push(first);
  window.trees[0].children = [second, anchor, folder];
  first.customName = 'First native occurrence';
  second.customName = 'Second native occurrence';
  const { tabs } = native(1, ['duplicate', 'anchor', 'duplicate']);
  assert.deepEqual([...matchTabs(window, tabs, new Map())], [
    [tabs[0].id, first], [tabs[1].id, anchor], [tabs[2].id, second],
  ]);
});

test('RS3 requires both original neighbours for a middle tab', async () => {
  const [{ matchTabs }, model] = await modules;
  const window = saved(model, ['left', 'before-navigation', 'right', 'missing', 'another-missing']);
  const [, changed] = window.trees[0].children;
  const { tabs } = native(1, ['left', 'after-navigation', 'right', 'new']);
  const matches = matchTabs(window, tabs, new Map());
  assert.equal(matches.get(tabs[1].id), changed);
  assert.equal(matches.has(tabs[3].id), false);
  assert.equal([...matches.values()].some(({ url: address }) => address === url('missing')), false);

  const ambiguous = native(2, ['right', 'after-navigation', 'left']).tabs;
  assert.equal(matchTabs(window, ambiguous, new Map()).has(ambiguous[1].id), false);
  const { browserOrder, ...older } = window;
  assert.equal(matchTabs(older, tabs, new Map()).has(tabs[1].id), false);
});

test('RS3 matches changed tabs at both native edges with one URL-matched neighbour', async () => {
  const [{ matchTabs }, model] = await modules;
  const window = saved(model, ['old-first', 'anchor', 'old-last']);
  const [first, anchor, last] = window.trees[0].children;
  const folder = model.createFolder('Synthetic folder');
  folder.children = [last, first];
  window.trees[0].children = [anchor, folder];
  const { tabs } = native(1, ['new-first', 'anchor', 'new-last']);
  const matches = matchTabs(window, tabs, new Map());
  assert.deepEqual(tabs.map(({ id }) => matches.get(id)), [first, anchor, last]);
});

test('RS3 edge fallback requires an unclaimed saved edge and a URL-matched neighbour', async () => {
  const [{ matchTabs }, model] = await modules;
  const window = saved(model, ['first', 'anchor', 'last']);
  const scenarios = [
    ['saved candidate is not at the edge', ['new', 'last'], []],
    ['saved candidate is already claimed', ['new', 'anchor', 'last', 'first'], []],
    ['neighbour matched only by binding', ['new', 'changed-anchor', 'last'], [[101, { id: window.browserOrder[1] }]]],
    ['neighbour is unmatched', ['new', 'changed-anchor', 'last'], []],
  ];
  for (const [reason, names, bindings] of scenarios) {
    const { tabs } = native(1, names);
    const matches = matchTabs(window, tabs, new Map(bindings));
    assert.equal(matches.has(tabs[0].id), false, reason);
  }
  const { browserOrder, ...older } = window;
  const { tabs } = native(1, ['new', 'anchor', 'last']);
  assert.equal(matchTabs(older, tabs, new Map()).has(tabs[0].id), false);
});

test('MW-07 leaves an unknown tab near the strip end and a removed interior tab unmatched', async () => {
  const [{ matchTabs }, model] = await modules;
  const window = saved(model, ['panel', 'left', 'removed', 'right', 'tail']);
  const removed = window.trees[0].children[2];
  for (const suffix of [['unknown'], ['unknown', 'panel'], ['panel', 'unknown']]) {
    const { tabs } = native(1, ['left', 'right', 'tail', ...suffix]);
    const unknown = tabs.find((tab) => tab.url === url('unknown'));
    const matches = matchTabs(window, tabs, new Map());
    assert.equal(matches.size, tabs.length - 1);
    assert.equal(matches.has(unknown.id), false);
    assert.equal([...matches.values()].includes(removed), false);
  }
});

test('RS3 matches one saved tab to one restored tab in a matched window', async () => {
  const [{ matchTabs, matchWindows }, model] = await modules;
  const window = saved(model, ['old']);
  const [node] = window.trees[0].children;
  const restored = native(1, ['new']);
  assert.equal(matchWindows([window], [restored], new Map()).size, 0);
  const matched = matchWindows([window], [restored], new Map([[restored.id, window.id]])).get(restored.id);
  assert.equal(matched, window);
  assert.equal(matchTabs(matched, restored.tabs, new Map()).get(restored.tabs[0].id), node);
  const { browserOrder, ...older } = matched;
  assert.equal(matchTabs(older, restored.tabs, new Map()).get(restored.tabs[0].id), node);

  const multiple = saved(model, ['old', 'another']);
  assert.equal(matchTabs(multiple, restored.tabs, new Map()).size, 0);
  assert.equal(matchTabs(matched, native(1, ['new', 'another']).tabs, new Map()).size, 0);
});

test('EC1 matches changed native pages by valid same-session IDs before URLs', async () => {
  const [{ matchTabs, matchWindows }, model] = await modules;
  const window = saved(model, ['original', 'original']);
  const [first, second] = window.trees[0].children;
  const browser = native(1, ['changed', 'original']);
  const [left, right] = browser.tabs;
  const windows = matchWindows([window], [browser], new Map([[browser.id, window.id]]));
  assert.equal(windows.get(browser.id), window);
  const matches = matchTabs(window, browser.tabs, new Map([
    [left.id, { id: second.id }], [right.id, { id: first.id }],
  ]));
  assert.deepEqual([...matches], [[left.id, second], [right.id, first]]);
});
