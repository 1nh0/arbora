'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const modules = Promise.all([
  import('../../src/background/reciprocity.js'),
  import('../../src/shared/live-model.js'),
  import('../../src/background/private-state.js'),
]);

const tf7Tabs = [
  { id: 2, index: 0, title: 'Synthetic Arbora panel', url: 'chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/src/panel/panel.html',
    vivExtData: '{"panelId":"WEBPANEL_arbora"}' },
  { id: 3, index: 1, title: 'Synthetic web panel', url: 'data:text/plain,shared-address',
    vivExtData: '{"panelId":"WEBPANEL_synthetic"}' },
  { id: 4, index: -1, title: 'Synthetic extension panel', url: 'chrome-extension://bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb/synthetic.html' },
  { id: 5, index: 2, title: 'Synthetic web tab', url: 'data:text/plain,shared-address',
    vivExtData: '{"workspaceId":42,"group":"synthetic"}' },
  { id: 6, index: 3, title: 'Synthetic Vivaldi tab', url: 'vivaldi://settings/', vivExtData: '{malformed' },
  { id: 7, index: 4, title: 'Synthetic Chromium tab', url: 'chrome://version/' },
];

test('TF7 / CL / SS1: native panels stay out of Trees, Views, Search, Closed and Current files', async () => {
  const { collectTabViews } = await import('../../src/shared/tab-views.js');
  const { defaultSearchOptions, filterLiveState, listSearchResults, searchWords } = await import('../../src/shared/search.js');
  const { buildSessionDocument } = await import('../../src/shared/session-document.js');
  const [ownPanel, webPanel, extensionPanel, webTab, vivaldiTab, chromiumTab] = tf7Tabs;
  const { add, browser, engine, nativeTabs, state } = await setup({ unlistedTabIds: new Set([extensionPanel.id]) });
  const expected = ['Synthetic 1', webTab.title, vivaldiTab.title, chromiumTab.title];
  const lastAccessed = Date.now() - 2 * 86_400_000;
  for (const tab of tf7Tabs) {
    // Exercise membership at event time even when the extension panel has no marker and a non-negative index.
    const index = tab === extensionPanel ? 5 : tab.index;
    add({ ...tab, index, windowId: 1, openerTabId: 1, lastAccessed, discarded: tab === ownPanel || tab === webTab });
  }
  for (const tab of [ownPanel, webPanel, extensionPanel]) {
    browser.tabs.onAttached.emit(tab.id, { newWindowId: 1 });
    browser.tabs.onUpdated.emit(tab.id, { title: tab.title }, nativeTabs.get(tab.id));
  }
  const open = await engine.snapshot();
  const titles = (nodes) => nodes.map(({ title }) => title).sort();
  assert.deepEqual(titles(open.windows[0].trees[0].children), expected.sort());
  const views = collectTabViews(open.windows, { tabDisplay: open.tabDisplay, inactiveDays: 1 });
  assert.deepEqual(titles(views.unread.map(({ node }) => node)), expected.filter((title) => title !== 'Synthetic 1'));
  assert.deepEqual(titles(views.hibernated.map(({ node }) => node)), [webTab.title]);
  assert.deepEqual(titles(views.inactive.map(({ node }) => node)), [chromiumTab.title, vivaldiTab.title]);
  assert.deepEqual(views.duplicate, []);

  const options = defaultSearchOptions();
  assert.equal(filterLiveState(open, searchWords('synthetic'), options).matches, expected.length);
  assert.deepEqual(titles(listSearchResults(open, searchWords('synthetic'), options).open.map(({ node }) => node)), expected);
  for (const tab of [ownPanel, webPanel, extensionPanel, vivaldiTab]) {
    nativeTabs.delete(tab.id);
    browser.tabs.onRemoved.emit(tab.id, { windowId: 1, isWindowClosing: false });
  }
  const closed = await engine.snapshot();
  assert.deepEqual(titles(closed.closed.groups.flatMap(({ items }) => items)), [vivaldiTab.title]);
  assert.deepEqual(titles(listSearchResults(closed, searchWords('synthetic'), options).closed.map(({ node }) => node)), [vivaldiTab.title]);
  const device = { deviceName: 'Synthetic Device', deviceId: 'abcd', installKey: 'AAAAAAAAAAAAAAAAAAAAAA==', appVersion: '1.0.0' };
  const file = await buildSessionDocument(state.snapshot(), { fileType: 'current' }, device, async () => new Map());
  assert.deepEqual(titles(file.trees.windows[0].trees[0].children), expected.filter((title) => title !== vivaldiTab.title));
  assert.deepEqual(titles(file.closed.groups.flatMap(({ items }) => items)), [vivaldiTab.title]);
});

test('TF7: a normal tab appears in the tree when the tab-bar query rejects', async () => {
  const { add, browser, engine } = await setup();
  browser.tabs.query = async () => { throw new Error('Synthetic tab query failure'); };
  add({ id: 2, index: 1, windowId: 1 });

  const { windows: [window] } = await engine.snapshot();
  assert.deepEqual(window.trees[0].children.map(({ title }) => title), ['Synthetic 1', 'Synthetic 2']);
});

test('TF7: transient negative tab indices during a move do not discard the binding', async () => {
  const { browser, engine, nativeTabs, nativeWindows } = await setup();
  const { windows: [source] } = await engine.snapshot();
  const [original] = source.trees[0].children;
  nativeWindows.set(2, nativeWindow(2));

  browser.tabs.onDetached.emit(1, { oldWindowId: 1 });
  const moving = { ...nativeTabs.get(1), windowId: 2, index: -1 };
  nativeTabs.set(2, { ...moving, id: 2 });
  browser.tabs.onReplaced.emit(2, 1);
  nativeTabs.set(1, moving);
  browser.tabs.onAttached.emit(1, { newWindowId: 2 });
  const inTransit = await engine.snapshot();
  assert.equal(inTransit.windows[0].trees[0].children[0]?.id, original.id);

  nativeTabs.delete(2);
  nativeTabs.set(1, { ...moving, index: 0 });
  browser.tabs.onAttached.emit(1, { newWindowId: 2 });
  const settled = await engine.snapshot();
  assert.equal(settled.windows[1].trees[0].children[0]?.id, original.id);
  assert.deepEqual(settled.closed.groups, []);
});

test('TF7 / RS: panel snapshots cannot claim a saved tab at the same URL on restart', async () => {
  const [, , , webTab, vivaldiTab, chromiumTab] = tf7Tabs;
  const initial = await setup({ startupUrl: webTab.url });
  const savedId = (await initial.engine.snapshot()).windows[0].active;
  const initialTabs = new Map(tf7Tabs.map((tab) => [tab.id, nativeTab({ ...tab, windowId: 1, active: tab === webTab })]));
  const { engine, stored } = await setup({ state: initial.state, initialTabs });
  const snapshot = await engine.snapshot();
  const [window] = snapshot.windows;
  assert.deepEqual(window.trees[0].children.map(({ url }) => url), [webTab.url, vivaldiTab.url, chromiumTab.url]);
  assert.equal(window.trees[0].children[0].id, savedId);
  assert.equal(window.active, savedId);
  assert.deepEqual(snapshot.closed.groups, []);
  const nativeIds = stored.reciprocityBindings.tabs.map(([id]) => id);
  assert.deepEqual(nativeIds, [webTab.id, vivaldiTab.id, chromiumTab.id]);
});

test('TF7 / CL: a late panel marker or a previous binding is removed without recording a close', async () => {
  const [ownPanel, webPanel] = tf7Tabs;
  const initial = await setup();
  for (const { vivExtData, ...tab } of [ownPanel, webPanel]) initial.add({ ...tab, windowId: 1 });
  await initial.engine.snapshot();

  const webPanelUpdate = { ...initial.nativeTabs.get(webPanel.id), vivExtData: webPanel.vivExtData };
  initial.nativeTabs.set(webPanel.id, webPanelUpdate);
  initial.browser.tabs.onUpdated.emit(webPanel.id, { vivExtData: webPanel.vivExtData }, webPanelUpdate);
  let snapshot = await initial.engine.snapshot();
  assert.equal(snapshot.windows[0].trees[0].children.length, 2);
  assert.deepEqual(snapshot.closed.groups, []);

  initial.nativeTabs.set(ownPanel.id, { ...initial.nativeTabs.get(ownPanel.id), vivExtData: ownPanel.vivExtData });
  const { engine } = await setup({ state: initial.state, stored: initial.stored, initialTabs: initial.nativeTabs });
  snapshot = await engine.snapshot();
  assert.deepEqual(snapshot.windows[0].trees[0].children.map(({ title }) => title), ['Synthetic 1']);
  assert.deepEqual(snapshot.closed.groups, []);
});

test('new native tabs use the opener, the active tab or the Default Tree in CD1 order', async () => {
  const { add, engine, model, state, browser } = await setup();
  const original = (await engine.snapshot()).windows[0].active;
  const folder = model.createFolder('Synthetic folder');
  const work = model.createTree('Synthetic Tree');
  state.update(({ windows: [window] }) => {
    folder.children.push(window.trees[0].children.pop());
    work.children.push(folder);
    window.trees.push(work);
  });

  add({ id: 2, windowId: 1, openerTabId: 1 });
  browser.tabs.onActivated.emit({ tabId: 3, windowId: 1 });
  add({ id: 3, windowId: 1 });
  add({ id: 4, windowId: 1, openerTabId: 999 });
  add({ id: 5, windowId: 1, incognito: true });

  const { windows: [window] } = await engine.snapshot();
  const nested = window.trees[1].children[0].children;
  assert.equal(nested[0].id, original);
  assert.deepEqual(nested.map(({ title }) => title), ['Synthetic 1', 'Synthetic 3', 'Synthetic 2']);
  assert.equal(window.active, nested[1].id);
  assert.equal(nested[1].unread, false);
  assert.equal(nested[2].unread, true);
  assert.deepEqual(window.trees[0].children.map(({ title }) => title), ['Synthetic 4']);
});

test('native activation expands the complete path and requests reveal (NR4)', async () => {
  const { add, engine, model, state, browser, reveals } = await setup();
  add({ id: 2, windowId: 1 });
  const { windows: [window] } = await engine.snapshot();
  const [, tab] = window.trees[0].children;
  const outer = model.createFolder('Outer');
  const inner = model.createFolder('Inner');
  state.update(({ windows: [draft] }) => {
    draft.expanded = draft.trees[0].expanded = outer.expanded = inner.expanded = false;
    outer.children.push(inner);
    inner.children.push(draft.trees[0].children.pop());
    draft.trees[0].children.push(outer);
  });
  browser.tabs.onActivated.emit({ tabId: 2, windowId: 1 });
  const { windows: [selected] } = await engine.snapshot();
  const { children: [, parent] } = selected.trees[0];
  assert.equal(selected.active, tab.id);
  assert.ok([selected, selected.trees[0], parent, parent.children[0]].every(({ expanded }) => expanded));
  assert.equal(reveals.at(-1), tab.id);
});

test('browser updates leave the custom name intact and display state stays out of storage (NR5–NR7)', async () => {
  const { engine, state, browser, model } = await setup();
  const original = (await engine.snapshot()).windows[0].trees[0].children[0];
  const parent = model.createFolder('Synthetic folder');
  state.update(({ windows: [window] }) => {
    const [tree] = window.trees;
    parent.children.push(tree.children.pop());
    tree.children.push(parent);
  });
  await engine.run({ type: 'rename', tabId: original.id, name: 'My synthetic name' });
  const updates = {
    title: 'New synthetic page', url: 'about:blank#changed',
    favIconUrl: 'data:image/png,synthetic', discarded: true,
  };
  browser.tabs.onUpdated.emit(1, updates);
  const result = await engine.snapshot();
  const [folder] = result.windows[0].trees[0].children;
  assert.equal(folder.id, parent.id);
  const [tab] = folder.children;
  assert.deepEqual([tab.id, tab.title, tab.url, tab.customName], [
    original.id, updates.title, updates.url, 'My synthetic name',
  ]);
  assert.deepEqual(result.tabDisplay[tab.id], { favIconUrl: updates.favIconUrl, discarded: true, pending: undefined });
  assert.ok(!('discarded' in tab) && !('favIconUrl' in tab));
  browser.tabs.onUpdated.emit(1, { discarded: false });
  assert.equal((await engine.snapshot()).tabDisplay[tab.id].discarded, false);
});

test('tab close records the full path and preserves original order across close order (NR3)', async () => {
  const { add, engine, model, state, browser } = await setup();
  add({ id: 2, windowId: 1 });
  add({ id: 3, windowId: 1 });
  await engine.snapshot();
  state.update(({ windows: [window] }) => {
    const tree = window.trees[0];
    const folder = model.createFolder('Synthetic folder');
    const [active, earlier, later] = tree.children;
    folder.children.push(earlier, later);
    tree.children = [active, folder];
  });
  browser.tabs.onRemoved.emit(2, { windowId: 1, isWindowClosing: false });
  browser.tabs.onRemoved.emit(3, { windowId: 1, isWindowClosing: false });
  const { windows: [open], closed } = await engine.snapshot();
  assert.deepEqual(open.trees[0].children[1].children, []);
  assert.equal(closed.groups[0].windowRef, open.id);
  assert.deepEqual(closed.groups[0].items.map(({ title }) => title), ['Synthetic 3', 'Synthetic 2']);
  assert.deepEqual(closed.groups[0].items.map(({ path }) => path), [['Default', 'Synthetic folder'], ['Default', 'Synthetic folder']]);
});

test('a window closed while another stays open becomes a Closed window group (NR12)', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { add, engine, state, browser, nativeWindows } = await setup();
  add({ id: 2, windowId: 1 });
  await engine.snapshot();
  browser.tabs.onRemoved.emit(2, { windowId: 1, isWindowClosing: false });
  nativeWindows.set(2, nativeWindow(2));
  browser.windows.onCreated.emit(nativeWindows.get(2));
  add({ id: 3, windowId: 2, active: true });
  const before = await engine.snapshot();

  nativeWindows.delete(1);
  browser.tabs.onRemoved.emit(1, { windowId: 1, isWindowClosing: true });
  browser.windows.onRemoved.emit(1);
  await engine.snapshot();
  t.mock.timers.tick(250);
  const closed = await engine.snapshot();
  assert.deepEqual(closed.windows, [before.windows[1]]);
  assert.ok(closed.closed.groups[0].closedWindow.closedAt);
  assert.deepEqual(closed.closed.groups[0].items.map(({ kind }) => kind), ['tree', 'tab']);
  assert.equal(closed.closed.groups[0].items[0].children[0].title, 'Synthetic 1');
  assert.equal(closed.closed.groups[0].items[1].title, 'Synthetic 2');

  nativeWindows.delete(2);
  browser.tabs.onRemoved.emit(3, { windowId: 2, isWindowClosing: true });
  browser.windows.onRemoved.emit(2);
  await engine.snapshot();
  t.mock.timers.tick(250);
  assert.deepEqual((await engine.snapshot()).closed, closed.closed);
  assert.deepEqual(state.snapshot().windows, [before.windows[1]]);
});

test('a native cross-window attach leaves a last-tab source out of Closed (NR8, MW4)', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { engine, browser, nativeWindows, nativeTabs } = await setup();
  const tab = (await engine.snapshot()).windows[0].trees[0].children[0];
  nativeWindows.set(2, nativeWindow(2));
  const moved = { ...nativeTabs.get(1), windowId: 2 };
  nativeTabs.set(1, moved);
  browser.tabs.onDetached.emit(1, { oldWindowId: 1 });
  nativeWindows.delete(1);
  browser.windows.onRemoved.emit(1);
  await engine.snapshot();
  t.mock.timers.tick(250);
  browser.tabs.onAttached.emit(1, { newWindowId: 2 });
  await engine.snapshot();
  t.mock.timers.tick(250);
  const result = await engine.snapshot();
  assert.equal(result.windows.length, 1);
  assert.equal(result.windows[0].trees[0].children[0].id, tab.id);
  assert.deepEqual(result.closed.groups, []);
});

test('MW6: quit events from all normal windows keep both complete layouts', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { add, engine, state, browser, nativeWindows } = await setup();
  nativeWindows.set(2, nativeWindow(2));
  browser.windows.onCreated.emit(nativeWindows.get(2));
  add({ id: 2, windowId: 2, active: true });
  await engine.snapshot();
  const before = state.snapshot();
  for (const id of [1, 2]) {
    nativeWindows.delete(id);
    browser.tabs.onRemoved.emit(id, { windowId: id, isWindowClosing: true });
    browser.windows.onRemoved.emit(id);
  }
  await engine.snapshot();
  t.mock.timers.tick(250);
  assert.deepEqual((await engine.snapshot()).windows, []);
  assert.deepEqual(state.snapshot(), before);
});

test('MW4: a last-tab transfer discards its source even if the destination closes during the close delay', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { add, engine, browser, model, nativeWindows, nativeTabs, state } = await setup();
  nativeWindows.set(2, nativeWindow(2));
  browser.windows.onCreated.emit(nativeWindows.get(2));
  add({ id: 2, windowId: 2, active: true });
  const folder = model.createFolder('Synthetic source folder');
  await engine.edit(({ windows: [source] }) => {
    const [tree] = source.trees;
    folder.children.push(tree.children.pop());
    tree.children.push(folder);
  });
  const [source, destination] = (await engine.snapshot()).windows;
  browser.tabs.move = async (id, { windowId }) => {
    const tab = { ...nativeTabs.get(id), windowId, active: false };
    nativeTabs.set(id, tab);
    nativeWindows.delete(1);
    browser.windows.onRemoved.emit(1);
    return tab;
  };

  await engine.run({ type: 'move-items', ids: [folder.children[0].id], target: destination.trees[0].id, position: 'inside' });
  assert.deepEqual((await engine.snapshot()).windows.map(({ id }) => id), [destination.id]);
  nativeWindows.delete(2);
  browser.windows.onRemoved.emit(2);
  await engine.snapshot();
  t.mock.timers.tick(250);
  assert.deepEqual((await engine.snapshot()).closed.groups, []);
  assert.deepEqual(state.snapshot().windows.map(({ id }) => id), [destination.id]);
  assert.deepEqual(state.snapshot().windows[0].trees[0].children.map(({ id }) => id),
    [source.active, destination.active]);
});

test('MW5: closing a folder with the last tab keeps that folder inside the restorable window', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { add, engine, browser, model, nativeWindows, nativeTabs } = await setup();
  nativeWindows.set(2, nativeWindow(2));
  browser.windows.onCreated.emit(nativeWindows.get(2));
  add({ id: 2, windowId: 2, active: true });
  const folder = model.createFolder('Synthetic last folder');
  await engine.edit(({ windows: [source] }) => {
    const [tree] = source.trees;
    folder.children.push(tree.children.pop());
    tree.children.push(folder);
  });
  const [source] = (await engine.snapshot()).windows;
  browser.sessions = { getRecentlyClosed: async () => [{
    lastModified: Math.floor(Date.now() / 1000),
    tab: { ...nativeTab({ id: 1 }), sessionId: 'synthetic-session' },
  }] };
  browser.tabs.remove = async ([id]) => {
    nativeTabs.delete(id);
    nativeWindows.delete(1);
    browser.tabs.onRemoved.emit(id, { windowId: 1, isWindowClosing: false });
    browser.windows.onRemoved.emit(1);
  };

  await engine.run({ type: 'close-folder', ids: [folder.id] });
  await engine.snapshot();
  t.mock.timers.tick(250);
  const [group] = (await engine.snapshot()).closed.groups;
  assert.equal(group.closedWindow.id, source.id);
  assert.deepEqual(group.items.map(({ kind }) => kind), ['tree']);
  const [closedFolder] = group.items[0].children;
  assert.equal(closedFolder.id, folder.id);
  assert.equal(closedFolder.children[0].id, source.active);
  assert.equal(closedFolder.children[0].vivaldiSessionId, 'synthetic-session');
});

test('CL4/CL5 (#161): a failed first tab stays closed and the next tab seeds the window with its native history', async () => {
  const { browser, engine, model, nativeTabs, nativeWindows, stored } = await setup();
  const { closeWindow } = await import('../../src/background/tree-operations.js');
  const source = model.createWindow();
  const [failed, historical, last] = ['failed', 'historical', 'last'].map((name) =>
    model.createTab({ url: 'about:blank#' + name, title: name }));
  source.trees[0].children.push(failed, historical, last);
  source.active = last.id;
  await engine.edit((draft) => {
    draft.windows.push(source);
    closeWindow(draft, source.id, new Date().toISOString(), false, new Map([[historical.id, 'synthetic-history']]));
  });

  const calls = [];
  const restored = nativeTab({ id: 2, windowId: 1, url: historical.url });
  browser.sessions = {
    getRecentlyClosed: async () => [{ tab: { url: historical.url, sessionId: 'synthetic-history' } }],
    restore: async (id) => {
      calls.push(['restore', id]);
      nativeTabs.set(restored.id, restored);
      browser.tabs.onCreated.emit(restored);
      return { tab: restored };
    },
  };
  browser.windows.create = async (options) => {
    calls.push(['window', options]);
    if (options.url === failed.url) throw new Error('Synthetic URL failure');
    assert.equal(options.tabId, restored.id);
    const window = nativeWindow(2);
    const first = { ...restored, windowId: 2, active: true };
    nativeWindows.set(window.id, window);
    nativeTabs.set(first.id, first);
    browser.windows.onCreated.emit(window);
    browser.tabs.onAttached.emit(first.id, { newWindowId: window.id });
    return { ...window, tabs: [first] };
  };
  browser.tabs.create = async (options) => {
    calls.push(['tab', options]);
    const tab = nativeTab({ id: 3, ...options });
    nativeTabs.set(tab.id, tab);
    browser.tabs.onCreated.emit(tab);
    return tab;
  };
  browser.tabs.query = async () => [...nativeTabs.values()].filter(({ active }) => active);
  browser.tabs.update = async (id, { active }) => {
    const target = nativeTabs.get(id);
    for (const tab of nativeTabs.values()) {
      if (tab.windowId === target.windowId) tab.active = active && tab.id === id;
    }
  };
  browser.windows.update = async () => {};

  await assert.rejects(engine.run({ type: 'restore-closed', ids: [historical.id], active: true }),
    /Those tabs are still in Closed/);
  assert.deepEqual(calls, [
    ['window', { url: failed.url, focused: false }],
    ['restore', 'synthetic-history'],
    ['window', { tabId: 2, focused: false }],
    ['tab', { url: last.url, windowId: 2, active: false }],
  ]);
  const { windows, closed } = await engine.snapshot();
  const reopened = windows.find(({ id }) => id === source.id);
  assert.deepEqual(reopened.trees[0].children.map(({ id }) => id), [historical.id, last.id]);
  assert.equal(reopened.active, last.id);
  assert.deepEqual(closed.groups[0].items.map(({ id }) => id), [failed.id]);
  assert.equal(closed.groups[0].windowRef, reopened.id);
  const bindings = new Map(stored.reciprocityBindings.tabs);
  assert.equal(bindings.get(2).id, historical.id);
  assert.equal(bindings.get(3).id, last.id);
});

test('a tab that never re-attaches does not hold a closing window forever (CL2, MW5)', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const { add, engine, browser, nativeWindows } = await setup();
  nativeWindows.set(2, nativeWindow(2));
  browser.windows.onCreated.emit(nativeWindows.get(2));
  add({ id: 3, windowId: 2, active: true });
  await engine.snapshot();
  browser.tabs.onDetached.emit(1, { oldWindowId: 1 });
  nativeWindows.delete(1);
  browser.windows.onRemoved.emit(1);
  await engine.snapshot();
  for (let elapsed = 0; elapsed < 4000; elapsed += 250) {
    t.mock.timers.tick(250);
    await engine.snapshot();
  }
  assert.deepEqual((await engine.snapshot()).closed.groups, []);
  for (let elapsed = 0; elapsed < 2000; elapsed += 250) {
    t.mock.timers.tick(250);
    await engine.snapshot();
  }
  const { windows, closed } = await engine.snapshot();
  assert.equal(windows.length, 1);
  assert.equal(closed.groups.length, 1);
  assert.ok(closed.groups[0].closedWindow.closedAt);
});

test('a failed start rejects queued work cleanly and is reported once', async () => {
  const [{ startReciprocity }] = await modules;
  const errors = [];
  const failure = new Error('Synthetic storage failure');
  const none = { addListener() {} };
  const browser = {
    windows: { onCreated: none, onRemoved: none, onFocusChanged: none, getAll: async () => [] },
    tabs: {
      onCreated: none, onUpdated: none, onActivated: none, onRemoved: none, onDetached: none, onAttached: none,
      onReplaced: none,
    },
    storage: { session: { get: async () => ({}), set: async () => {} } },
  };
  const engine = startReciprocity(browser, Promise.reject(failure), { onError: (error) => errors.push(error) });
  await assert.rejects(engine.snapshot(), failure);
  await assert.rejects(engine.run({ type: 'close', tabId: 'x' }), failure);
  await assert.rejects(engine.edit(() => {}), failure);
  assert.deepEqual(errors, [failure]);
});

test('CS3: only the focused window is reported; no focused window keeps the last one', async () => {
  const { engine, browser, nativeWindows, add } = await setup();
  nativeWindows.set(2, nativeWindow(2));
  browser.windows.onCreated.emit(nativeWindows.get(2));
  add({ id: 3, windowId: 2, active: true });
  const ids = async () => (await engine.snapshot()).windows.map(({ id }) => id);
  const [one, two] = await ids();
  browser.windows.onFocusChanged.emit(1);
  assert.equal((await engine.snapshot()).focusedWindow, one);
  browser.windows.onFocusChanged.emit(2);
  assert.equal((await engine.snapshot()).focusedWindow, two);
  browser.windows.onFocusChanged.emit(-1);
  assert.equal((await engine.snapshot()).focusedWindow, two);
  browser.windows.onFocusChanged.emit(99);
  assert.equal((await engine.snapshot()).focusedWindow, two);
});

test('native IDs are reused only with browser-session bindings', async () => {
  const first = await setup();
  const original = (await first.engine.snapshot()).windows[0];
  const woke = await setup({ state: first.state, stored: first.stored });
  assert.deepEqual((await woke.engine.snapshot()).windows, [original]);
  // MW6 and DI1: when every saved tab comes back after a restart, matching by URL reuses the layout.
  const restored = await setup({ state: first.state });
  assert.deepEqual((await restored.engine.snapshot()).windows[0].trees, original.trees);
  assert.equal((await restored.engine.snapshot()).windows[0].id, original.id);
  // The same native IDs with different content belong to a new window. RS6 files the saved one in Closed.
  const restarted = await setup({ state: first.state, startupUrl: 'about:blank#other' });
  const result = await restarted.engine.snapshot();
  assert.notEqual(result.windows[0].id, original.id);
  assert.equal(result.closed.groups[0].closedWindow.id, original.id);
  assert.equal(result.closed.groups[0].items[0].children[0].id, original.active);
});

test('RS2: URL matching keeps the saved name; an unmatched named window keeps its name in Closed', async () => {
  const first = await setup();
  const missingWindow = first.model.createWindow();
  missingWindow.name = 'Synthetic Missing';
  missingWindow.trees[0].children.push(first.model.createTab({ url: 'about:blank#missing', title: 'Synthetic Missing Tab' }));
  await first.engine.edit(({ windows }) => {
    windows[0].name = 'Synthetic Matched';
    windows.push(missingWindow);
  });
  const { engine } = await setup({ state: first.state });
  const restored = await engine.snapshot();
  assert.equal(restored.windows[0].name, 'Synthetic Matched');
  assert.equal(restored.closed.groups[0].closedWindow.name, 'Synthetic Missing');
});

test('RS5 / RS6 / CL9: missing tabs and windows use the pre-quit save time for Closed retention', async () => {
  const { expireClosedGroups } = await import('../../src/shared/closed-history.js');
  const first = await setup();
  const { createTab, createWindow } = first.model;
  const missingTab = createTab({ url: 'about:blank#missing-tab', title: 'Missing tab' });
  const missingWindow = createWindow();
  missingWindow.trees[0].children.push(createTab({ url: 'about:blank#missing-window', title: 'Missing window tab' }));
  await first.engine.edit(({ windows }) => {
    windows[0].trees[0].children.push(missingTab);
    windows.push(missingWindow);
  });
  const lastSavedAt = '2026-11-20T12:00:00.000Z';
  const { engine } = await setup({ state: { ...first.state, lastSavedAt } });
  const { windows: [restored], closed: { groups } } = await engine.snapshot();
  const tabGroup = groups.find(({ windowRef }) => windowRef === restored.id);
  assert.deepEqual(tabGroup.items.map(({ id, closedAt }) => [id, closedAt]), [[missingTab.id, lastSavedAt]]);
  const windowGroup = groups.find(({ closedWindow }) => closedWindow?.id === missingWindow.id);
  assert.equal(windowGroup.closedWindow.closedAt, lastSavedAt);
  assert.equal(windowGroup.items[0].children[0].closedAt, lastSavedAt);
  assert.deepEqual(expireClosedGroups(groups, 1, Date.parse('2026-11-21T11:59:00Z')), groups);
  assert.deepEqual(expireClosedGroups(groups, 1, Date.parse('2026-11-21T12:01:00Z')), []);
});

test('RS6: a legacy snapshot without a save time uses the time of startup matching', async (t) => {
  const now = new Date('2026-11-24T12:00:00Z');
  t.mock.timers.enable({ apis: ['Date'], now });
  const first = await setup();
  const { engine } = await setup({ state: first.state, startupUrl: 'about:blank#fresh' });
  assert.equal((await engine.snapshot()).closed.groups[0].closedWindow.closedAt, now.toISOString());
});

test('EC1: matching on a worker wake uses the current time for a newly missing tab', async (t) => {
  const now = new Date('2026-11-24T12:00:00Z');
  t.mock.timers.enable({ apis: ['Date'], now });
  const first = await setup();
  first.add({ id: 2, windowId: 1, index: 1 });
  const [window] = (await first.engine.snapshot()).windows;
  const { engine } = await setup({
    state: { ...first.state, lastSavedAt: '2026-11-20T12:00:00.000Z' }, stored: first.stored,
  });
  const [group] = (await engine.snapshot()).closed.groups;
  assert.equal(group.windowRef, window.id);
  assert.equal(group.items[0].id, window.trees[0].children[1].id);
  assert.equal(group.items[0].closedAt, now.toISOString());
});

test('EC1 / CD1 / UN2: tab events that wake the worker keep their live placement and unread state', async () => {
  const first = await setup();
  const folder = first.model.createFolder('Synthetic folder');
  await first.engine.edit(({ windows: [window] }) => {
    folder.children.push(window.trees[0].children.pop());
    window.trees[0].children.push(folder);
  });
  const original = first.state.snapshot().windows[0];
  const { engine, browser, stored } = await setup({
    state: first.state, stored: first.stored, startupQuietMs: 1000,
    duringStartup({ browser, nativeTabs }) {
      const opener = nativeTab({ id: 2, windowId: 1, index: 1, openerTabId: 1 });
      const openerless = nativeTab({ id: 3, windowId: 1, index: 2 });
      for (const tab of [opener, openerless]) {
        nativeTabs.set(tab.id, tab);
        browser.tabs.onCreated.emit(tab);
      }
    },
  });
  const shown = await engine.panelSnapshot();
  assert.equal(shown.restoring, undefined);
  const [window] = shown.windows;
  assert.equal(window.id, original.id);
  const [nested] = window.trees[0].children;
  assert.equal(nested.id, folder.id);
  assert.deepEqual(nested.children.map(({ title, unread }) => [title, unread]),
    [['Synthetic 1', false], ['Synthetic 3', true], ['Synthetic 2', true]]);
  assert.equal(stored.reciprocityBindings.tabs.find(([id]) => id === 3)[1].awaitingFirstCommit, true);
  browser.webNavigation.onCommitted.emit({ tabId: 3, frameId: 0, transitionType: 'auto_toplevel' });
  const children = (await engine.snapshot()).windows[0].trees[0].children;
  assert.deepEqual(children[0].children.map(({ title }) => title), ['Synthetic 1', 'Synthetic 2']);
  assert.equal(children[1].id, nested.children[1].id);
});

test('RS1 / RS6: a normal window arriving after the first quiet period can still restore its layout', async () => {
  const first = await setup();
  const original = first.state.snapshot();
  const { engine } = await setup({
    state: first.state, initialWindows: new Map(), startupQuietMs: 5, startupMaxWaitMs: 500,
    async duringStartup({ browser, engine, nativeWindows, nativeTabs }) {
      const getAll = browser.windows.getAll;
      let firstRead;
      const checked = new Promise((resolve) => { firstRead = resolve; });
      browser.windows.getAll = async (options) => {
        const result = await getAll(options);
        firstRead();
        return result;
      };
      await checked;
      assert.deepEqual((await engine.panelSnapshot()).windows, original.windows);
      assert.deepEqual(first.state.snapshot(), original);
      nativeWindows.set(1, nativeWindow(1));
      browser.windows.onCreated.emit(nativeWindows.get(1));
      browser.tabs.onCreated.emit(nativeTabs.get(1));
    },
  });
  assert.deepEqual((await engine.snapshot()).windows, original.windows);
  assert.deepEqual(first.state.snapshot().closed.groups, []);
});

test('RS1 / RS6: reaching the startup cap with no normal window defers matching without closing the saved window', async () => {
  const first = await setup();
  const original = first.state.snapshot();
  const { engine, browser, stored, nativeWindows, nativeTabs } = await setup({
    state: first.state, initialWindows: new Map(), startupMaxWaitMs: 0,
  });
  assert.deepEqual(first.state.snapshot(), original);
  assert.equal(stored.reciprocityBindings, undefined);
  nativeWindows.set(1, nativeWindow(1));
  browser.windows.onCreated.emit(nativeWindows.get(1));
  browser.tabs.onCreated.emit(nativeTabs.get(1));
  const shown = await engine.snapshot();
  assert.deepEqual(shown.windows, original.windows);
  assert.deepEqual(shown.closed.groups, []);
});

test('SS4: matching waits for the startup safety copy to finish', async () => {
  const first = await setup();
  const original = first.state.snapshot();
  let finishCopy;
  let signalCopy;
  const copying = new Promise((resolve) => { signalCopy = resolve; });
  const copy = new Promise((resolve) => { finishCopy = resolve; });
  const { engine } = await setup({
    state: first.state, startupUrl: 'about:blank#new',
    beforeStartupMatch() {
      signalCopy();
      return copy;
    },
    async duringStartup({ engine }) {
      await copying;
      assert.deepEqual(first.state.snapshot(), original);
      assert.equal((await engine.panelSnapshot()).restoring, true);
      finishCopy();
    },
  });
  const result = await engine.snapshot();
  assert.equal(result.closed.groups[0].closedWindow.id, original.windows[0].id);
});

test('RS1: the panel sees the saved layout while native restore events settle', async () => {
  const first = await setup();
  const original = first.state.snapshot();
  const edits = [];
  const state = { ...first.state, update(edit) { edits.push(edit); return first.state.update(edit); } };
  const added = nativeTab({ id: 20, windowId: 1, active: false, index: 1 });
  const { engine } = await setup({
    state, startupQuietMs: 50,
    async duringStartup({ browser, engine, nativeTabs }) {
      const shown = await engine.panelSnapshot();
      assert.equal(shown.restoring, true);
      assert.deepEqual(shown.windows, original.windows);
      assert.deepEqual(edits, []);
      nativeTabs.set(20, added);
      browser.tabs.onCreated.emit(added);
      browser.tabs.onActivated.emit({ tabId: 20, windowId: 1 });
      assert.deepEqual((await engine.panelSnapshot()).windows, original.windows);
    },
  });
  const shown = await engine.snapshot();
  assert.equal(shown.restoring, undefined);
  assert.equal(edits.length, 1);
  assert.equal(shown.windows[0].active, original.windows[0].active);
  assert.deepEqual(shown.windows[0].trees[0].children.map(({ url }) => url),
    [original.windows[0].trees[0].children[0].url, added.url]);
});

test('RS3: native reordering saves browser order without changing Tree order', async () => {
  const { add, engine, browser, nativeTabs } = await setup();
  add({ id: 2, windowId: 1, index: 1 });
  nativeTabs.get(1).index = 0;
  const [before] = (await engine.snapshot()).windows;
  const originalOrder = before.browserOrder;
  assert.equal(originalOrder.length, 2);
  nativeTabs.get(1).index = 1;
  nativeTabs.get(2).index = 0;
  browser.tabs.onMoved.emit(2, { windowId: 1, fromIndex: 1, toIndex: 0 });
  const [after] = (await engine.snapshot()).windows;
  assert.deepEqual(after.browserOrder, originalOrder.toReversed());
  assert.deepEqual(after.trees, before.trees);
});

test('Workspace and stack metadata have no effect on tab membership or tree order (NR1)', async () => {
  const { add, engine, browser } = await setup();
  add({ id: 2, windowId: 1, workspaceId: 'Synthetic A', groupId: 7 });
  add({ id: 3, windowId: 1, workspaceId: 'Synthetic B', groupId: -1 });
  add({ id: 4, windowId: 1, workspaceId: 'Synthetic A', groupId: 7 });
  const original = await engine.snapshot();
  assert.deepEqual(original.windows[0].trees[0].children.map(({ title }) => title), [
    'Synthetic 1', 'Synthetic 4', 'Synthetic 3', 'Synthetic 2',
  ]);
  browser.tabs.onUpdated.emit(3, { workspaceId: 'Synthetic A', groupId: 7, index: 0 });
  assert.deepEqual(await engine.snapshot(), original);
});

test('hibernate and reload target the tracked tab, including after native replacement (NR16)', async () => {
  const { engine, browser, nativeTabs } = await setup();
  const tabId = (await engine.snapshot()).windows[0].active;
  const calls = [];
  browser.tabs.discard = async (id) => { calls.push(['discard', id]); };
  browser.tabs.reload = async (id) => { calls.push(['reload', id]); };
  await engine.run({ type: 'hibernate', tabId });
  const replacement = { ...nativeTabs.get(1), id: 8, discarded: true };
  nativeTabs.delete(1);
  nativeTabs.set(8, replacement);
  browser.tabs.onReplaced.emit(8, 1);
  await engine.run({ type: 'reload', tabId });
  assert.deepEqual(calls, [['discard', 1], ['reload', 8]]);
  assert.equal((await engine.snapshot()).tabDisplay[tabId].discarded, true);
});

// YO8 / SYNC-O10 (updated from "synced opens skip ... URLs"): addresses Arbora can't open here open as the
// placeholder page, in the same place, instead of being skipped; no "couldn't open" message is raised.
// Session change 5 section B: non-web pages open loaded on their own address and are not hibernated by the
// open; only pending web tabs are hibernated, later, by background registering.
test('YO8: synced opens put a placeholder page where a tab cannot be opened here', async () => {
  const { browser, engine, model, nativeTabs, nativeWindows } = await setup();
  const { readPlaceholderUrl } = await import('../../src/shared/placeholder.js');
  const base = 'chrome-extension://cccccccccccccccccccccccccccccccc/src/placeholder/placeholder.html';
  const own = 'chrome-extension://cccccccccccccccccccccccccccccccc/src/settings/settings.html';
  const canary = 'data:,synthetic-safe-synced-tab';
  const unsafeUrls = ['', ':', 'data:missing-comma', 'about:crash', 'chrome://crash/', 'vivaldi://settings/',
    'chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/src/settings/settings.html', 'javascript:alert(1)'];
  const urls = [...unsafeUrls, canary, own];
  const source = urls.map((url, index) => model.createTab({ url, title: `Synthetic synced page ${index}` }));
  const calls = [];
  const create = ({ windowId, url, active, index }) => {
    calls.push({ windowId, url, active });
    if (active) for (const tab of nativeTabs.values()) if (tab.windowId === windowId) tab.active = false;
    const tab = nativeTab({ id: nativeTabs.size + 1, windowId, url, active, index });
    nativeTabs.set(tab.id, tab);
    return tab;
  };
  browser.tabs.create = async (options) => create(options);
  browser.windows.create = async ({ url }) => {
    const window = nativeWindow(2);
    nativeWindows.set(2, window);
    return { ...window, tabs: [create({ windowId: 2, url, active: true, index: 0 })] };
  };
  const discards = [];
  browser.tabs.discard = async (id) => { discards.push(id); return { ...nativeTabs.get(id), discarded: true }; };
  const checkPlaceholders = (opened) => {
    const found = opened.filter((url) => readPlaceholderUrl(url, base));
    assert.deepEqual(found.map((url) => readPlaceholderUrl(url, base)),
      unsafeUrls.map((address, index) => ({ title: `Synthetic synced page ${index}`, address })));
  };

  // Open N Tabs / middle-click: nothing is skipped, nothing rejects, in order.
  await engine.run({ type: 'open-synced-tabs', targetNativeWindowId: 1, tabs: source });
  assert.equal(calls.length, source.length);
  checkPlaceholders(calls.map(({ url }) => url));
  assert.deepEqual(calls.map(({ url }) => url).filter((url) => !readPlaceholderUrl(url, base)), [canary, own]);
  assert.deepEqual(calls.map(({ active }) => active), [true, ...source.slice(1).map(() => false)]);
  // An empty address still opens a placeholder (nothing is skipped).
  calls.length = 0;
  await engine.run({ type: 'open-synced-tabs', targetNativeWindowId: 1, tabs: [{ url: '', title: 'Empty' }, {}], active: false });
  assert.deepEqual(calls.map(({ url }) => readPlaceholderUrl(url, base)), [{ title: 'Empty', address: '' }, { title: '', address: '' }]);

  // Close the tabs opened above, so the folder below opens every page again (5 would move loose ones into it).
  browser.tabs.remove = async (ids) => {
    for (const id of [ids].flat()) {
      const tab = nativeTabs.get(id);
      nativeTabs.delete(id);
      browser.tabs.onRemoved.emit(id, { windowId: tab?.windowId, isWindowClosing: false });
    }
  };
  const loose = (await engine.snapshot()).windows[0].trees[0].children.filter(({ kind }) => kind === 'tab');
  await engine.run({ type: 'close-tabs', ids: loose.map(({ id }) => id), confirmedCount: loose.length });
  await new Promise((resolve) => setTimeout(resolve, 20));
  // A folder (same window, hibernated except the first) and a Tree; the model keeps every tab, no message.
  calls.length = 0;
  const folder = { ...model.createFolder('Synthetic synced folder'), children: source };
  await engine.run({ type: 'open-synced-items', targetNativeWindowId: 1, items: [folder] });
  assert.equal(calls.length, source.length);
  checkPlaceholders(calls.map(({ url }) => url));
  assert.equal(discards.length, 0, 'session change 5 B: non-web pages (placeholders, data:, internal) open loaded on their own address; only pending web tabs are hibernated, by background registering');
  const tree = { ...model.createTree('Synthetic synced Tree'), children: source };
  calls.length = 0;
  await engine.run({ type: 'open-trees-window', synced: true, trees: [tree] });
  assert.equal(calls.length, source.length);
  assert.equal(calls[0].windowId, 2);
  checkPlaceholders(calls.map(({ url }) => url));

  const { windows: [local, opened] } = await engine.snapshot();
  const copiedFolder = local.trees[0].children.find(({ kind }) => kind === 'folder');
  assert.deepEqual(copiedFolder.children.map(({ title }) => title), source.map(({ title }) => title));
  assert.equal(local.active, copiedFolder.children[0].id);
  assert.deepEqual(opened.trees[0].children, []);
  // The placeholder tabs keep the original titles (the native mock reports its own for the openable pages).
  assert.deepEqual(opened.trees[1].children.map(({ title }) => title).slice(0, unsafeUrls.length),
    source.slice(0, unsafeUrls.length).map(({ title }) => title));
  assert.equal(opened.trees[1].children.length, source.length);
});

test('5: a synced tab opens in Dynamic; a folder goes where asked; a page loose in Dynamic moves in, one in a Tree stays', async () => {
  const { browser, engine, model, nativeTabs } = await setup();
  const calls = [];
  let nextId = 100;
  browser.tabs.create = async ({ windowId, url, active, index }) => {
    calls.push(url);
    const tab = nativeTab({ id: nextId++, windowId, url, active, index });
    nativeTabs.set(tab.id, tab);
    return tab;
  };
  const page = (n) => ({ url: `data:,synthetic-${n}`, title: `Synthetic page ${n}` });
  await engine.run({ type: 'open-synced-tabs', targetNativeWindowId: 1, tabs: [page(1), page(2)] });
  let [window] = (await engine.snapshot()).windows;
  const dynamic = () => window.trees.find(({ isDefault }) => isDefault);
  assert.deepEqual(dynamic().children.filter(({ kind }) => kind === 'tab').slice(-2).map(({ title }) => title), ['Synthetic page 1', 'Synthetic page 2']);
  const loose = dynamic().children.find(({ title }) => title === 'Synthetic page 1');

  // A Tree to put the folder in; page 2 moves into it, so it is no longer loose.
  const own = { ...model.createTree('Synthetic own Tree'), children: [] };
  await engine.run({ type: 'open-synced-items', targetNativeWindowId: 1, items: [own] });
  [window] = (await engine.snapshot()).windows;
  const ownTree = window.trees.find(({ name }) => name === 'Synthetic own Tree');
  const second = dynamic().children.find(({ title }) => title === 'Synthetic page 2');
  await engine.run({ type: 'move-items', ids: [second.id], target: ownTree.id, position: 'inside' });

  calls.length = 0;
  const folder = { ...model.createFolder('Synthetic folder'), children: [1, 2, 3].map((n) => model.createTab(page(n))) };
  await engine.run({ type: 'open-synced-items', targetNativeWindowId: 1, items: [folder], placeId: ownTree.id });
  [window] = (await engine.snapshot()).windows;
  assert.deepEqual(calls, ['data:,synthetic-2', 'data:,synthetic-3'], 'page 1 was loose and moved; page 2 is in a Tree, so a copy opens');
  const tree = window.trees.find(({ id }) => id === ownTree.id);
  const added = tree.children.find(({ name }) => name === 'Synthetic folder');
  assert.deepEqual(added.children.map(({ title }) => title), ['Synthetic page 1', 'Synthetic page 2', 'Synthetic page 3']);
  assert.equal(added.children[0].id, loose.id, 'the loose tab itself moved, it did not open again');
  assert.ok(!dynamic().children.some(({ id }) => id === loose.id));
  assert.ok(tree.children.some(({ id }) => id === second.id), 'the tab in my Tree stays');
  await assert.rejects(engine.run({ type: 'open-synced-items', targetNativeWindowId: 1, items: [folder], placeId: loose.id }),
    /Choose a Tree or folder/);
});

// Session change 5 section B: a synced folder's web pages open as pending tabs (placeholder pages that keep
// the saved address and title); a data: page opens on its own address. Nothing is fetched: fake browser only.
test('SC5-B: synced web tabs open as pending placeholders, other pages open on their own address', async () => {
  const { browser, engine, model, nativeTabs, nativeWindows } = await setup();
  const { readPendingUrl } = await import('../../src/shared/placeholder.js');
  const base = 'chrome-extension://cccccccccccccccccccccccccccccccc/src/placeholder/placeholder.html';
  const https = 'https://example.com/synthetic-a';
  const http = 'http://example.com/synthetic-b';
  const dataUrl = 'data:,synthetic-own-page';
  // The data: page comes first, so it is the active tab (the first tab of a synced open opens on its own
  // address); the two web pages behind it are the ones that open as pending tabs.
  const source = [
    model.createTab({ url: dataUrl, title: 'Synthetic data' }),
    model.createTab({ url: https, title: 'Synthetic A' }),
    model.createTab({ url: http, title: 'Synthetic B' }),
  ];
  const calls = [];
  const create = ({ windowId, url, active, index }) => {
    calls.push({ url, active });
    const tab = nativeTab({ id: nativeTabs.size + 1, windowId, url, active, index });
    nativeTabs.set(tab.id, tab);
    return tab;
  };
  browser.tabs.create = async (options) => create(options);
  browser.tabs.discard = async (id) => ({ ...nativeTabs.get(id), discarded: true });
  // Background registering loads a pending tab, which Vivaldi records, then hibernates it (not asserted here).
  browser.tabs.update = async (id, { url }) => {
    const tab = nativeTabs.get(id);
    tab.url = url;
    browser.webNavigation.onCommitted.emit({ tabId: id, frameId: 0, url, transitionType: 'auto_toplevel' });
    return { ...tab };
  };
  const folder = { ...model.createFolder('Synthetic synced folder'), children: source };
  await engine.run({ type: 'open-synced-items', targetNativeWindowId: 1, items: [folder] });

  assert.equal(calls.length, source.length);
  // The data: page opens on its own address, not as a placeholder.
  assert.equal(calls[0].url, dataUrl);
  assert.equal(readPendingUrl(calls[0].url), null);
  // The web pages open as pending placeholder pages that keep the saved address and title.
  assert.deepEqual(readPendingUrl(calls[1].url), { title: 'Synthetic A', address: https });
  assert.deepEqual(readPendingUrl(calls[2].url), { title: 'Synthetic B', address: http });

  // The Trees keep the saved address and title, never the placeholder URL.
  const { windows: [local] } = await engine.snapshot();
  const copied = local.trees[0].children.find(({ kind }) => kind === 'folder');
  assert.deepEqual(copied.children.map(({ url, title }) => [url, title]), [
    [dataUrl, 'Synthetic data'], [https, 'Synthetic A'], [http, 'Synthetic B'],
  ]);
});

test('YO8: a placeholder tab shows the original title in the Trees, not the page title', async () => {
  const { add, browser, engine, nativeTabs } = await setup();
  const { placeholderUrl } = await import('../../src/shared/placeholder.js');
  const base = 'chrome-extension://cccccccccccccccccccccccccccccccc/src/placeholder/placeholder.html';
  const url = placeholderUrl(base, 'Original <b>title</b>', 'vivaldi://settings/');
  add({ id: 2, windowId: 1, index: 1, url: 'about:blank', title: 'about:blank' });
  nativeTabs.get(2).url = url;
  browser.tabs.onUpdated.emit(2, { url, title: 'Arbora' }, nativeTabs.get(2));
  await engine.snapshot();
  browser.tabs.onUpdated.emit(2, { title: 'This tab can\'t be opened here' }, nativeTabs.get(2));
  const { windows: [window] } = await engine.snapshot();
  const node = window.trees[0].children.find((child) => child.url === url);
  assert.equal(node.title, 'Original <b>title</b>');
});

test('IC2: folder favicons come from the local cache on activation and load completion', async (t) => {
  async function waitFor(check) {
    for (let attempt = 0; attempt < 100; attempt++) {
      if (await check()) return;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.fail('The favicon update did not arrive.');
  }

  const firstPng = 'iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAYAAABzenr0AAAAL0lEQVR4nO3OIQEAAAgDMMIRjnB0ghg3E/Ornr2kEhAQEBAQEBAQEBAQEBAQSAceyutcl27q+AMAAAAASUVORK5CYII=';
  const nextPng = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aEn0AAAAASUVORK5CYII=';
  const genericPng = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQImWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==';
  const firstPage = 'https://first.example/';
  const nextPage = 'https://next.example/';
  const missingPage = 'https://no-favicon.example/';
  const defaultPage = 'https://arbora-no-icon.invalid/';
  const cache = new Map([[firstPage, firstPng], [nextPage, nextPng], [defaultPage, genericPng]]);
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url) => {
    const page = url.searchParams.get('pageUrl');
    requests.push({ endpoint: url.href.split('?')[0], size: url.searchParams.get('size'), page });
    return new Response(Buffer.from(cache.get(page) ?? genericPng, 'base64'));
  });

  const { add, browser, model, state, engine, nativeTabs } = await setup();
  browser.storage.local.get = async () => ({ arboraFolderFavicons: true });
  add({ id: 2, index: 1, windowId: 1, url: firstPage });
  await engine.snapshot();
  const following = model.createFolder('Following');
  const capture = model.createFolder('Capture here');
  await state.update(({ windows: [window] }) => {
    const children = window.trees[0].children;
    following.children.push(children.pop());
    children.push(following, capture);
  });
  await engine.setFolderIcon(following.id, 'follow', null, 1);

  const folderIcon = async (id) => (await engine.snapshot()).windows[0].trees[0].children
    .find((node) => node.id === id).folderFavicon;
  const complete = (url) => {
    const tab = { ...nativeTabs.get(2), url };
    nativeTabs.set(2, tab);
    browser.tabs.onUpdated.emit(2, { status: 'complete' }, tab);
  };

  nativeTabs.get(1).active = false;
  nativeTabs.get(2).active = true;
  browser.tabs.onActivated.emit({ tabId: 2, windowId: 1 });
  await waitFor(async () => await folderIcon(following.id) === firstPng);
  await engine.setFolderIcon(capture.id, 'capture', null, 1);
  assert.equal(await folderIcon(capture.id), firstPng);

  complete(nextPage);
  await waitFor(async () => await folderIcon(following.id) === nextPng);

  complete(missingPage);
  await waitFor(() => requests.some(({ page }) => page === missingPage));
  await assert.rejects(engine.setFolderIcon(capture.id, 'capture', null, 1), /no cached favicon/);
  assert.equal(await folderIcon(following.id), nextPng);
  assert.equal(await folderIcon(capture.id), firstPng);

  complete('about:blank');
  await assert.rejects(engine.setFolderIcon(capture.id, 'capture', null, 1), /no cached favicon/);
  nativeTabs.get(2).incognito = true;
  complete('https://private.example/');
  await assert.rejects(engine.setFolderIcon(capture.id, 'capture', null, 1), /no cached favicon/);
  assert.ok(requests.every(({ endpoint, size }) =>
    endpoint === browser.runtime.getURL('/_favicon/') && size === '32'));
  assert.deepEqual(new Set(requests.map(({ page }) => page)), new Set([firstPage, defaultPage, nextPage, missingPage]));
});

async function setup({
  state, stored = {}, startupUrl, onError, initialTabs, initialWindows,
  startupQuietMs = 0, startupMaxWaitMs, duringStartup, beforeStartupMatch, unlistedTabIds = new Set(),
} = {}) {
  const [{ startReciprocity }, model] = await modules;
  let contents = model.createLiveState();
  state ??= {
    snapshot: () => structuredClone(contents),
    update(edit) {
      const draft = structuredClone(contents);
      edit(draft);
      contents = model.copyLiveState(draft, contents);
      return Promise.resolve();
    },
  };
  const startup = nativeTab({ id: 1, windowId: 1, active: true, ...(startupUrl && { url: startupUrl }) });
  const nativeTabs = initialTabs ?? new Map([[1, startup]]);
  const nativeWindows = initialWindows ?? new Map([[1, nativeWindow(1)]]);
  const browser = {
    webNavigation: events('Committed'),
    windows: {
      ...events('Created', 'Removed', 'FocusChanged'),
      getAll: async ({ populate }) => [...nativeWindows.values()].map((window) => ({
        ...window, tabs: populate ? [...nativeTabs.values()].filter(({ windowId }) => windowId === window.id) : undefined,
      })),
      get: async (id) => nativeWindows.get(id),
    },
    tabs: {
      ...events('Created', 'Updated', 'Activated', 'Removed', 'Detached', 'Attached', 'Replaced', 'Moved'),
      get: async (id) => nativeTabs.get(id),
      query: async ({ windowId, active }) => [...nativeTabs.values()].filter((tab) =>
        !unlistedTabIds.has(tab.id) && (windowId === undefined || windowId === tab.windowId) &&
        (active === undefined || active === tab.active)),
    },
    runtime: { getURL: (path) => `chrome-extension://cccccccccccccccccccccccccccccccc/${path}` },
    storage: { local: { get: async () => ({}), set: async () => {} }, session: {
      get: async () => structuredClone(stored),
      set: async (value) => Object.assign(stored, structuredClone(value)),
      remove: async (key) => { delete stored[key]; },
    } },
  };
  const reveals = [];
  const errors = [];
  const engine = startReciprocity(browser, Promise.resolve(state), {
    startupQuietMs, startupMaxWaitMs, beforeStartupMatch,
    onError: onError ?? ((error) => errors.push(error)),
    publish: (_, reveal) => { if (reveal) reveals.push(reveal); },
  });
  if (duringStartup) await duringStartup({ browser, engine, nativeTabs, nativeWindows });
  await engine.snapshot();
  assert.deepEqual(errors, []);
  const add = (fields) => {
    const tab = nativeTab(fields);
    nativeTabs.set(tab.id, tab);
    browser.tabs.onCreated.emit(tab);
  };
  return { add, engine, browser, model, state, reveals, stored, nativeTabs, nativeWindows };
}

function events(...names) {
  return Object.fromEntries(names.map((name) => {
    const listeners = [];
    return [`on${name}`, {
      addListener: (fn) => { listeners.push(fn); },
      removeListener: (fn) => { const at = listeners.indexOf(fn); if (at >= 0) listeners.splice(at, 1); },
      emit: (...args) => listeners.forEach((listener) => listener(...args)),
    }];
  }));
}

function nativeWindow(id) {
  return { id, type: 'normal', incognito: false };
}

function nativeTab(fields) {
  return {
    active: false, incognito: false, title: `Synthetic ${fields.id}`, url: `about:blank#${fields.id}`,
    ...fields,
  };
}

test('PW-02, PW-06, PW-08 / LT10: private layout uses its own bindings and survives only within a browser session', async () => {
  const [{ startReciprocity }, , { openPrivateState, privateStateKey }] = await modules;
  const { engine, browser, stored, add, nativeWindows, nativeTabs } = await setup();
  nativeWindows.set(2, { ...nativeWindow(2), incognito: true });
  nativeWindows.set(3, { ...nativeWindow(3), incognito: true });
  add({ id: 2, windowId: 2, incognito: true, active: true });
  add({ id: 3, windowId: 3, incognito: true, active: true });
  const startPrivate = () => startReciprocity(browser, openPrivateState(browser.storage.session), { incognito: true });
  const privateEngine = startPrivate();
  const { windows: [regular] } = await engine.snapshot();
  const [first, second] = (await privateEngine.snapshot()).windows;
  const [tab] = first.trees[0].children;
  assert.equal(first.trees[0].name, 'Default');
  assert.equal(second.trees[0].name, 'Default');
  assert.equal(regular.trees[0].children[0].title, 'Synthetic 1');
  assert.equal(tab.title, 'Synthetic 2');
  await assert.rejects(privateEngine.run({
    type: 'move-items', ids: [tab.id], target: regular.trees[0].id, position: 'inside',
  }), /cannot be moved/);
  await assert.rejects(engine.run({
    type: 'move-items', ids: [tab.id], target: regular.trees[0].id, position: 'inside',
  }), /cannot be moved/);
  await assert.rejects(privateEngine.run({ type: 'set-view-visibility', key: 'otherWindows', value: false }), /unavailable/);

  // Model-only edits, made without a change to native bindings, are still written to session storage.
  await privateEngine.run({ type: 'rename', tabId: tab.id, name: 'Synthetic private alias' });
  const woken = startPrivate();
  assert.equal((await woken.snapshot()).windows[0].trees[0].children[0].customName, 'Synthetic private alias');
  assert.equal(stored[privateStateKey].state.windows.length, 2);
  assert.equal(stored.reciprocityBindings.windows.length, 1);

  // A newly opened native ID at the same URL must never inherit a closed private layout.
  nativeTabs.delete(2);
  nativeTabs.set(4, nativeTab({ id: 4, windowId: 2, incognito: true, active: true, url: tab.url }));
  const afterMissingTab = await startPrivate().snapshot();
  assert.equal(afterMissingTab.windows[0].trees[0].children[0].customName, null);
  assert.deepEqual(afterMissingTab.closed.groups, []);

  nativeWindows.delete(2);
  nativeWindows.delete(3);
  nativeTabs.delete(3);
  nativeTabs.delete(4);
  browser.windows.onRemoved.emit(2);
  browser.windows.onRemoved.emit(3);
  assert.deepEqual((await privateEngine.snapshot()).windows, []);
  assert.deepEqual((await woken.snapshot()).windows, []);
  assert.equal(stored[privateStateKey], undefined);
  assert.equal((await engine.snapshot()).windows[0].id, regular.id);
});

test('PW-05 / CR1: closing a private folder still confirms and discards the subtree', async () => {
  const [{ startReciprocity }, model, { openPrivateState }] = await modules;
  const { browser, nativeWindows, nativeTabs } = await setup();
  nativeWindows.set(2, { ...nativeWindow(2), incognito: true });
  for (let id = 2; id <= 12; id++) nativeTabs.set(id, nativeTab({ id, windowId: 2, incognito: true, active: id === 2 }));
  browser.tabs.remove = async ([id]) => {
    nativeTabs.delete(id);
    browser.tabs.onRemoved.emit(id, { windowId: 2, isWindowClosing: false });
  };
  const privateEngine = startReciprocity(browser, openPrivateState(browser.storage.session), { incognito: true });
  const folder = model.createFolder('Synthetic private folder');
  await privateEngine.edit(({ windows: [window] }) => {
    const [tree] = window.trees;
    folder.children = tree.children.splice(1);
    tree.children.push(folder);
  });
  const command = { type: 'close-folder', ids: [folder.id] };
  assert.equal((await privateEngine.run(command)).confirmClose.total, 10);
  assert.equal(nativeTabs.size, 12);
  await privateEngine.run({ ...command, confirmedCount: 10 });
  const state = await privateEngine.snapshot();
  assert.deepEqual(state.closed.groups, []);
  assert.deepEqual(state.windows[0].trees[0].children.map(({ kind }) => kind), ['tab']);
  assert.equal(nativeTabs.size, 2);
});

test('LT11: closing the last normal window while a private window stays open creates a normal Closed group', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { engine, browser, state, nativeWindows, nativeTabs } = await setup();
  nativeWindows.set(2, { ...nativeWindow(2), incognito: true });
  nativeTabs.delete(1);
  nativeWindows.delete(1);
  browser.windows.onRemoved.emit(1);
  await engine.snapshot();
  t.mock.timers.tick(250);
  const live = await engine.snapshot();
  assert.deepEqual(state.snapshot().windows, []);
  assert.equal(live.closed.groups[0].items[0].children[0].title, 'Synthetic 1');
});

test('CD-03: only the first active top-level auto_toplevel commit of a new openerless tab goes to Default', async () => {
  const { add, engine, browser, model, state, stored, nativeTabs } = await setup();
  const folder = model.createFolder('Home');
  await engine.edit(({ windows: [window] }) => {
    folder.children.push(window.trees[0].children.pop());
    window.trees[0].children.push(folder);
  });
  const commit = (tabId, transitionType, details) =>
    browser.webNavigation.onCommitted.emit({ tabId, transitionType, frameId: 0, ...details });
  commit(1, 'auto_toplevel'); // A startup tab is already bound.
  add({ id: 2, windowId: 1 });
  commit(2, 'auto_toplevel', { frameId: 3 });
  commit(2, 'auto_toplevel', { documentLifecycle: 'prerender' });
  commit(2, 'typed');
  commit(2, 'auto_toplevel');
  add({ id: 3, windowId: 1, openerTabId: 1 });
  commit(3, 'auto_toplevel');
  const early = { id: 4, windowId: 1 };
  nativeTabs.set(early.id, nativeTab(early));
  commit(4, 'auto_toplevel');
  add(early);
  add({ id: 5, windowId: 1 });
  add({ id: 6, windowId: 1 });
  const before = await engine.snapshot();
  commit(5, 'auto_toplevel');
  const { windows: [window] } = await engine.snapshot();
  const [parent, fromOtherApp, moved] = window.trees[0].children;
  assert.deepEqual(parent.children.map(({ title }) => title), ['Synthetic 1', 'Synthetic 6', 'Synthetic 3', 'Synthetic 2']);
  assert.equal(fromOtherApp.title, 'Synthetic 4');
  assert.equal(moved.id, before.windows[0].trees[0].children[0].children[2].id);
  assert.equal(moved.title, 'Synthetic 5');

  const woke = await setup({ state, stored, initialTabs: nativeTabs });
  woke.browser.webNavigation.onCommitted.emit({ tabId: 6, frameId: 0, transitionType: 'auto_toplevel' });
  const children = (await woke.engine.snapshot()).windows[0].trees[0].children;
  assert.equal(children.at(-1).title, 'Synthetic 6');
});

test('CD3: a changed count requires fresh confirmation, copies use native duplicate and discarded copies reload', async () => {
  const { add, engine, model, browser } = await setup();
  add({ id: 2, windowId: 1 });
  add({ id: 3, windowId: 1 });
  const folder = model.createFolder('Synthetic source');
  const subfolder = model.createFolder('Synthetic nested');
  await engine.edit(({ windows: [window] }) => {
    const [tree] = window.trees;
    subfolder.children.push(tree.children.pop());
    folder.children.push(tree.children.pop(), subfolder);
    folder.children[0].customName = 'Synthetic custom name';
    tree.children.push(folder);
  });
  browser.storage.local.get = async () => ({ duplicateThreshold: 1 });
  const calls = [];
  browser.tabs.duplicate = async (id) => {
    calls.push(['duplicate', id]);
    return nativeTab({ id: id + 10, windowId: 1, discarded: id === 3 });
  };
  browser.tabs.reload = async (id) => { calls.push(['reload', id]); };

  const command = { type: 'duplicate', ids: [folder.id] };
  assert.deepEqual(await engine.run(command), { confirmDuplicate: 2 });
  assert.deepEqual(await engine.run({ ...command, confirmedCount: 3 }), { confirmDuplicate: 2 });
  assert.deepEqual(calls, []);
  const { rename } = await engine.run({ ...command, confirmedCount: 2 });
  assert.deepEqual(calls, [['duplicate', 3], ['reload', 13], ['duplicate', 2]]);
  const [tree] = (await engine.snapshot()).windows[0].trees;
  const [, original, copy] = tree.children;
  assert.equal(copy.id, rename);
  assert.equal(copy.name, original.name);
  assert.equal(copy.children[0].customName, 'Synthetic custom name');
  assert.equal(copy.children[1].name, original.children[1].name);
  assert.equal(copy.children[1].children[0].title, original.children[1].children[0].title);
  assert.notEqual(copy.children[1].children[0].id, original.children[1].children[0].id);
  await assert.rejects(engine.run({ type: 'duplicate', ids: [tree.id] }), /Choose a folder or one or more tabs/);
});

test('CD2: grouping across windows keeps tree order and blocks depth 17 before native moves', async () => {
  const { add, engine, browser, model, nativeWindows, nativeTabs } = await setup();
  add({ id: 2, windowId: 1 });
  nativeWindows.set(2, nativeWindow(2));
  browser.windows.onCreated.emit(nativeWindows.get(2));
  add({ id: 3, windowId: 2, active: true });
  const { windows: [first, second] } = await engine.snapshot();
  const [left, anchor] = first.trees[0].children;
  const right = second.trees[0].children[0];
  const calls = [];
  browser.tabs.move = async (nativeId, options) => {
    calls.push([nativeId, options]);
    browser.tabs.onDetached.emit(nativeId, { oldWindowId: 2 });
    const moved = { ...nativeTabs.get(nativeId), windowId: options.windowId, active: false };
    nativeTabs.set(nativeId, moved);
    browser.tabs.onAttached.emit(nativeId, { newWindowId: options.windowId });
    return moved;
  };

  await engine.edit(({ windows: [window] }) => {
    let parent = window.trees[0];
    const tab = parent.children.pop();
    for (let depth = 1; depth <= 16; depth++) {
      const folder = model.createFolder(`Level ${depth}`);
      parent.children.push(folder);
      parent = folder;
    }
    parent.children.push(tab);
  });
  const command = { type: 'group-tabs', tabId: anchor.id, ids: [right.id, anchor.id, left.id] };
  await assert.rejects(engine.run(command), { message: model.FOLDER_DEPTH_ERROR });
  assert.deepEqual(calls, []);

  const { rename } = await engine.run({ ...command, tabId: left.id });
  const { windows: [destination, source], closed } = await engine.snapshot();
  const [folder, oldParent] = destination.trees[0].children;
  assert.equal(folder.id, rename);
  assert.deepEqual(folder.children.map(({ id }) => id), [left.id, anchor.id, right.id]);
  assert.equal(oldParent.name, 'Level 1');
  assert.equal(destination.active, left.id);
  assert.equal(source.active, null);
  assert.deepEqual(source.trees[0].children, []);
  assert.deepEqual(closed.groups, []);
  assert.deepEqual(calls, [[3, { windowId: 1, index: -1 }]]);
});

test('MO1/DD1: a partial cross-window move reconciles the transferred tab and reports failure', async () => {
  const { add, engine, browser, model, nativeWindows, nativeTabs } = await setup();
  add({ id: 3, windowId: 1 });
  add({ id: 2, windowId: 1 });
  nativeWindows.set(2, nativeWindow(2));
  browser.windows.onCreated.emit(nativeWindows.get(2));
  add({ id: 4, windowId: 2, active: true });
  const target = model.createFolder('Synthetic destination');
  await engine.edit(({ windows: [, destination] }) => {
    destination.trees[0].children.push(target);
  });
  const before = await engine.snapshot();
  const [source, destination] = before.windows;
  const [active, transferred, remaining] = source.trees[0].children;
  const calls = [];
  browser.tabs.move = async (id, options) => {
    calls.push([id, options]);
    if (id === 3) throw new Error('Synthetic native move failure');
    const moved = { ...nativeTabs.get(id), windowId: options.windowId };
    nativeTabs.set(id, moved);
    // Leave attachment events pending so recovery has to use the completed move result.
    return moved;
  };

  await assert.rejects(engine.run({
    type: 'move-items', ids: [transferred.id, remaining.id], target: target.id, position: 'inside',
  }), { message: 'Arbora could not move all the selected tabs.' });

  assert.deepEqual(calls, [[2, { windowId: 2, index: -1 }], [3, { windowId: 2, index: -1 }]]);
  const after = await engine.snapshot();
  assert.deepEqual(after.windows[0].trees[0].children, [active, remaining]);
  assert.deepEqual(after.windows[1].trees[0].children, [...destination.trees[0].children, transferred]);
  assert.deepEqual(after.closed, before.closed);
});

test('IN2 (#101): a native activation stamps the tab that was left (#75)', async () => {
  const { add, engine, browser } = await setup();
  add({ id: 2, windowId: 1 });
  const { windows: [before] } = await engine.snapshot();
  const [first, second] = before.trees[0].children;
  await new Promise((resolve) => setTimeout(resolve, 5));
  browser.tabs.onActivated.emit({ tabId: 2, windowId: 1 });
  const { windows: [after] } = await engine.snapshot();
  const [left, entered] = after.trees[0].children;
  assert.equal(after.active, second.id);
  assert.ok(left.lastActiveAt > (first.lastActiveAt ?? 0));
  assert.equal(left.lastActiveAt, entered.lastActiveAt);
});

test('CS3 (#115): when the focused window closes the dot falls back to the last focused open window', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { engine, browser, nativeWindows, add } = await setup();
  for (const id of [2, 3]) {
    nativeWindows.set(id, nativeWindow(id));
    browser.windows.onCreated.emit(nativeWindows.get(id));
    add({ id: 10 + id, windowId: id, active: true });
  }
  const [one, two] = (await engine.snapshot()).windows.map(({ id }) => id);
  browser.windows.onFocusChanged.emit(1);
  browser.windows.onFocusChanged.emit(2);
  browser.windows.onFocusChanged.emit(3);
  nativeWindows.delete(3);
  browser.tabs.onRemoved.emit(13, { windowId: 3, isWindowClosing: true });
  browser.windows.onRemoved.emit(3);
  browser.windows.onFocusChanged.emit(-1);
  assert.equal((await engine.snapshot()).focusedWindow, two);
  t.mock.timers.tick(250);
  assert.equal((await engine.snapshot()).focusedWindow, two);
  assert.notEqual(one, two);
});

test('#115: each closing window gets its own 5 s re-attach wait', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const { add, engine, browser, nativeWindows } = await setup();
  for (const id of [2, 3, 4]) {
    nativeWindows.set(id, nativeWindow(id));
    browser.windows.onCreated.emit(nativeWindows.get(id));
    add({ id: 10 + id, windowId: id, active: true });
  }
  await engine.snapshot();
  const tick = async (ms) => {
    for (let elapsed = 0; elapsed < ms; elapsed += 250) { t.mock.timers.tick(250); await engine.snapshot(); }
  };
  // Window 1 starts closing with a tab that never re-attaches; window 2 starts closing 4 s later.
  browser.tabs.onDetached.emit(1, { oldWindowId: 1 });
  nativeWindows.delete(1);
  browser.windows.onRemoved.emit(1);
  await tick(4000);
  browser.tabs.onDetached.emit(12, { oldWindowId: 2 });
  nativeWindows.delete(2);
  browser.windows.onRemoved.emit(2);
  await tick(1250);
  // Window 1 has waited 5 s and is closed; window 2 has waited only 1.25 s and is still held.
  let { windows, closed } = await engine.snapshot();
  assert.equal(windows.length, 2);
  assert.equal(closed.groups.length, 1);
  await tick(4000);
  ({ windows, closed } = await engine.snapshot());
  assert.equal(windows.length, 2);
  assert.equal(closed.groups.length, 2);
});

test('RM1-RM4: batch commands reload loaded tabs, hibernate, close tabs and open a window', async () => {
  const { add, engine, model, browser } = await setup();
  add({ id: 2, windowId: 1 });
  add({ id: 3, windowId: 1, discarded: true });
  const folder = model.createFolder('Synthetic folder');
  await engine.edit(({ windows: [window] }) => {
    const [tree] = window.trees;
    folder.children.push(tree.children.pop(), tree.children.pop());
    tree.children.push(folder);
  });
  browser.tabs.onUpdated.emit(3, { discarded: true });
  const calls = [];
  browser.tabs.reload = async (id) => { calls.push(['reload', id]); };
  browser.tabs.discard = async (id) => { calls.push(['discard', id]); if (id === 3) throw new Error('synthetic'); };
  browser.tabs.remove = async (ids) => { calls.push(['remove', ids]); };
  browser.windows.create = async (options) => { calls.push(['window', options]); };
  const tree = (await engine.snapshot()).windows[0].trees[0];
  const [first, second] = tree.children.find(({ kind }) => kind === 'folder').children.map(({ id }) => id);

  await engine.run({ type: 'reload-items', ids: [folder.id] });
  await engine.run({ type: 'hibernate-items', ids: [folder.id, tree.children[0].id] });
  await engine.run({ type: 'close-tabs', ids: [second, first] });
  await engine.run({ type: 'new-window' });
  // only the loaded tab (2) reloads; hibernating asks the browser for every tab and ignores failures
  assert.deepEqual(calls.filter(([name]) => name === 'reload'), [['reload', 2]]);
  assert.deepEqual(calls.filter(([name]) => name === 'discard').map(([, id]) => id).sort(), [1, 2, 3]);
  assert.deepEqual(calls.find(([name]) => name === 'remove')[1].sort(), [2, 3]);
  assert.deepEqual(calls.at(-1), ['window', {}]);
  await assert.rejects(engine.run({ type: 'close-tabs', ids: [folder.id] }), /Expected an open tab/);
});

test('tab confirmations leave live and Closed state unchanged until the command is approved', async () => {
  const { add, engine, browser, nativeTabs } = await setup();
  add({ id: 2, windowId: 1 });
  const [first, second] = (await engine.snapshot()).windows[0].trees[0].children;
  let preferences = { confirmTabActions: true, closeThreshold: 1 };
  browser.storage.local.get = async () => preferences;
  const removed = [];
  const opened = [];
  browser.tabs.remove = async (ids) => { removed.push(ids); };
  browser.tabs.create = async (options) => { opened.push(options); };

  const before = await engine.snapshot();
  assert.deepEqual(await engine.run({ type: 'close', tabId: second.id }), { confirmClose: { tabs: 1, total: 1 } });
  assert.deepEqual(await engine.run({ type: 'activate', tabId: second.id }), { confirmTabs: { action: 'Activate', count: 1 } });
  assert.deepEqual(await engine.run({ type: 'open', tabId: first.id }), { confirmTabs: { action: 'Open', count: 1 } });
  assert.deepEqual((await engine.snapshot()).windows, before.windows);
  assert.deepEqual(removed, []);
  assert.deepEqual(opened, []);

  await engine.run({ type: 'close', tabId: second.id, confirmedCount: 1 });
  assert.deepEqual(removed, [2]);
  nativeTabs.delete(2);
  browser.tabs.onRemoved.emit(2, { windowId: 1, isWindowClosing: false });
  const closed = (await engine.snapshot()).closed.groups;
  assert.equal(closed.flatMap(({ items }) => items).length, 1);
  assert.deepEqual(await engine.run({ type: 'restore-closed', ids: [second.id], active: true }),
    { confirmTabs: { action: 'Reopen', count: 1 } });
  assert.deepEqual((await engine.snapshot()).closed.groups, closed);
  assert.deepEqual(opened, []);

  preferences = { confirmTabActions: false, closeThreshold: 1 };
  await engine.run({ type: 'close', tabId: first.id });
  assert.deepEqual(removed, [2, 1]);
});

test('CR1: closing a folder files it with its subtree in Closed and does not file its tabs twice', async () => {
  const { add, engine, model, browser } = await setup();
  add({ id: 2, windowId: 1 });
  add({ id: 3, windowId: 1 });
  const folder = model.createFolder('Synthetic folder');
  const nested = model.createFolder('Synthetic nested');
  await engine.edit(({ windows: [window] }) => {
    const [tree] = window.trees;
    nested.children.push(tree.children.pop());
    folder.children.push(tree.children.pop(), nested);
    tree.children.push(folder);
  });
  const removed = [];
  browser.tabs.remove = async (ids) => {
    removed.push(ids);
    for (const id of ids) browser.tabs.onRemoved.emit(id, { windowId: 1, isWindowClosing: false });
  };
  await engine.run({ type: 'close-folder', ids: [folder.id] });
  assert.deepEqual(removed.flat().sort(), [2, 3]);
  const { windows: [window], closed } = await engine.snapshot();
  assert.deepEqual(window.trees[0].children.map(({ kind }) => kind), ['tab']);
  const [group] = closed.groups;
  assert.equal(group.items.length, 1);
  const [item] = group.items;
  assert.deepEqual([item.kind, item.name, item.path, item.position], ['folder', 'Synthetic folder', ['Default'], [0, 1]]);
  assert.equal(item.children.length, 2);
  assert.deepEqual(item.children[1].children[0].path, ['Default', 'Synthetic folder', 'Synthetic nested']);
  await assert.rejects(engine.run({ type: 'close-folder', ids: [window.trees[0].id] }), /Expected an open folder/);
});

test('#74: startup and session preview ignore an unlisted panel sharing a real tab URL', async () => {
  const url = 'https://example.org/shared';
  const initialTabs = new Map([1, 2].map(id =>
    [id, nativeTab({ id, index: id - 1, windowId: 1, active: id === 2, url })]));
  const { engine, stored } = await setup({ initialTabs, unlistedTabIds: new Set([1]), startupUrl: url });
  const snapshot = await engine.snapshot();
  assert.equal(snapshot.windows[0].trees[0].children.length, 1);
  assert.deepEqual(stored.reciprocityBindings.tabs.map(([id]) => id), [2]);
  assert.deepEqual(snapshot.closed.groups, []);
  const preview = await engine.sessionImport({}, { tabs: [{ url }], workspaces: [] });
  assert.equal(preview.windows[0].tabs, 1);
  assert.equal(preview.windows[0].matched, 1);
});

test('#74: worker wake forgets a previously bound unlisted panel without recording a close', async () => {
  const initial = await setup();
  initial.add({ id: 2, windowId: 1, index: 1 });
  await initial.engine.snapshot();
  const { engine } = await setup({ state: initial.state, stored: initial.stored,
    initialTabs: initial.nativeTabs, unlistedTabIds: new Set([2]) });
  const snapshot = await engine.snapshot();
  assert.equal(snapshot.windows[0].trees[0].children.length, 1);
  assert.deepEqual(snapshot.closed.groups, []);
});

test('a tree click activates a tab before a paused bulk wake resumes, without a second reload', async (t) => {
  const { engine, browser, add, nativeTabs } = await setup();
  for (const id of [3, 2]) add({ id, windowId: 1, discarded: true });
  const [, second, third] = (await engine.snapshot()).windows[0].trees[0].children;
  const held = Promise.withResolvers(), release = Promise.withResolvers();
  const calls = [];
  browser.runtime.id = 'test';
  t.mock.method(globalThis.ArboraResources, 'create', async () => ({
    before: async () => {
      if (calls.length) { held.resolve(); await release.promise; }
      return true;
    },
    advance() {}, finish() {},
  }));
  browser.tabs.reload = async id => { calls.push(['wake',id]); };
  browser.tabs.update = async (id, args) => {
    assert.equal(args.active, true);
    calls.push(['activate',id]);
    Object.assign(nativeTabs.get(id), {active:true, discarded:false});
    browser.tabs.onActivated.emit({tabId:id, windowId:1});
  };
  browser.windows.update = async () => {};
  const batch = engine.run({type:'wake-tabs', ids:[second.id,third.id], confirmedCount:2});
  await Promise.race([held.promise, batch.then(()=>assert.fail('wake did not pause'))]);
  const click = engine.run({type:'activate',tabId:third.id,confirmedCount:1});
  try {
    await new Promise(resolve=>setImmediate(resolve));
    assert.deepEqual(calls, [['wake',2],['activate',3]]);
  } finally {
    release.resolve();
    await Promise.all([batch,click]);
  }
  assert.equal((await engine.snapshot()).windows[0].active, third.id);
  assert.deepEqual(calls, [['wake',2],['activate',3]]);
});

test('activating a bound tab during a paused synced selection does not wait for cancellation', async t => {
  const {engine, browser, add, nativeTabs} = await setup();
  add({id:2,windowId:1});
  const second = (await engine.snapshot()).windows[0].trees[0].children[1];
  const held = Promise.withResolvers(), release = Promise.withResolvers();
  const activated = [];
  browser.runtime.id = 'test';
  t.mock.method(globalThis.ArboraResources, 'create', async () => ({
    before: async () => { held.resolve(); await release.promise; return false; },
    finish() {},
  }));
  browser.tabs.update = async id => {
    activated.push(id);
    nativeTabs.get(id).active = true;
    browser.tabs.onActivated.emit({tabId:id,windowId:1});
  };
  browser.windows.update = async () => {};
  const batch = engine.run({type:'open-synced-tabs', targetNativeWindowId:1,
    tabs:[{url:'https://a.example/'},{url:'https://b.example/'}]});
  await Promise.race([held.promise, batch.then(()=>assert.fail('selection did not pause'))]);
  const click = engine.run({type:'activate',tabId:second.id,confirmedCount:1});
  try {
    await new Promise(resolve=>setImmediate(resolve));
    assert.deepEqual(activated,[2]);
  } finally {
    release.resolve();
    await Promise.all([batch,click]);
  }
  assert.equal((await engine.snapshot()).windows[0].active,second.id);
  assert.deepEqual(activated,[2]);
});

test('Synced Add prefers local matches, moves hibernated tabs once and reuses existing paths on repeat', async () => {
  const { add, engine, browser, model, nativeWindows, nativeTabs } = await setup();
  const url = 'data:,same';
  add({id: 2, windowId: 1, url});
  nativeWindows.set(2, nativeWindow(2));
  browser.windows.onCreated.emit(nativeWindows.get(2));
  add({id: 3, windowId: 2, url, discarded: true});
  add({id: 4, windowId: 2, active: true});
  add({id: 5, windowId: 2, url, vivExtData: '{"panelId":"WEBPANEL_test"}'});
  const [dest, source] = (await engine.snapshot()).windows;
  const local = dest.trees[0].children.find(n => n.url === url);
  const remote = source.trees[0].children.find(n => n.url === url);
  const moves = [], creates = [];
  browser.tabs.move = async (id, {windowId}) => {
    moves.push(id);
    browser.tabs.onDetached.emit(id, {oldWindowId: 2});
    const tab = {...nativeTabs.get(id), windowId};
    nativeTabs.set(id, tab);
    browser.tabs.onAttached.emit(id, {newWindowId: windowId});
    return tab;
  };
  browser.tabs.create = async options => {
    creates.push(options.url);
    const tab = nativeTab({id: 100 + creates.length, ...options});
    nativeTabs.set(tab.id, tab);
    return tab;
  };
  const tree = model.createTree('Projects'), folder = model.createFolder('Work');
  folder.children.push(...[1,2,3].map(i => model.createTab({url, title: 'Synced ' + i})));
  tree.children.push(folder);
  for (let i = 0; i < 2; i++) {
    await engine.run({type: 'open-synced-items', targetNativeWindowId: 1, merge: true, items: [tree]});
    const after = await engine.snapshot();
    assert.deepEqual(moves, [3]);
    assert.deepEqual(creates, [url]);
    assert.equal(after.windows.length, 2);
    const [win, other] = after.windows;
    assert.equal(win.active, dest.active);
    assert.equal(win.trees.length, 2);
    assert.equal(win.trees[1].children.length, 1);
    const children = win.trees[1].children[0].children;
    assert.equal(children.length, 3);
    assert.deepEqual(new Set(children.map(n => n.id).filter(id => [local.id,remote.id].includes(id))), new Set([local.id,remote.id]));
    assert.equal(nativeTabs.get(3).discarded, true);
    assert.deepEqual(other.trees[0].children.map(n => n.title), ['Synthetic 4']);
    assert.deepEqual(after.closed.groups, []);
  }
});

test('Synced Add does not duplicate a refused move or file a last-tab transfer in Closed', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { add, engine, browser, model, nativeWindows, nativeTabs } = await setup();
  nativeWindows.set(2, nativeWindow(2));
  browser.windows.onCreated.emit(nativeWindows.get(2));
  const url = 'data:,only';
  add({id: 2, windowId: 2, url, active: true});
  const tree = model.createTree('Work');
  tree.children.push(model.createTab({title: 'Only', url}));
  const command = {type: 'open-synced-items', targetNativeWindowId: 1, merge: true, items: [tree]};
  let creates = 0;
  browser.tabs.create = async () => { creates++; };
  browser.tabs.move = async () => { throw new Error('Refused'); };
  await assert.rejects(engine.run(command), /could not be moved/);
  assert.equal(creates, 0);
  assert.equal((await engine.snapshot()).windows[1].trees[0].children.length, 1);
  browser.tabs.move = async (id, {windowId}) => {
    const tab = {...nativeTabs.get(id), windowId, active: false};
    nativeTabs.set(id, tab);
    nativeWindows.delete(2);
    browser.windows.onRemoved.emit(2);
    return tab;
  };
  await engine.run(command);
  await engine.snapshot();
  t.mock.timers.tick(250);
  const after = await engine.snapshot();
  assert.equal(after.windows.length, 1);
  assert.equal(after.windows[0].trees[1].children[0].url, url);
  assert.deepEqual(after.closed.groups, []);
});
