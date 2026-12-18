'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const modules = Promise.all([
  import('../../src/panel/context-menus.js'),
  import('../../src/shared/live-model.js'),
  import('../../src/shared/tree-actions.js'),
]);

const labels = (entries) => entries.map((entry) => (entry ? entry.label : '|')).join(' / ');
const handlers = new Proxy({}, { get: (_, name) => () => name });
const views = { otherWindows: true };

test('CM6: every menu and submenu has a unique access key on each item', async () => {
  const [menu] = await modules;
  const options = { views, toggleView() {}, allowPrivate: true };
  const incognito = { ...options, incognito: true };
  const variants = [
    menu.tabMenu(handlers, options), menu.tabMenu(handlers, { hibernated: true }), menu.tabMenu(handlers, incognito),
    menu.folderMenu(handlers), menu.folderMenu(handlers, incognito),
    menu.treeMenu(handlers, options), menu.treeMenu(handlers, { ...options, isDefault: true }),
    menu.treeMenu(handlers, incognito), menu.windowMenu(handlers, options), menu.windowMenu(handlers, incognito),
    menu.selectionMenu(2, handlers), menu.selectionMenu(1, handlers, incognito),
    menu.closedMenu(handlers, options), menu.closedWindowMenu(handlers),
    ...['tab', 'folder'].flatMap((kind) => [1, 3].map((count) => menu.closedItemMenu(kind, count, handlers))),
    ...['unread', 'duplicate', 'inactive', 'hibernated'].flatMap((view) => [
      menu.viewTabMenu(view, handlers), menu.viewSelectionMenu(view, 3, handlers),
      menu.viewHeaderMenu(view, handlers, options), menu.viewHeaderMenu(view, handlers, incognito),
    ]),
    menu.sessionMenu(handlers, { canVersion: true, canRename: true, manual: true }), menu.sessionMenu(handlers),
    menu.trashedSessionMenu(handlers), menu.trashHeaderMenu(), menu.trashHeaderMenu(handlers.empty),
    menu.editTabMenu(handlers, { excluded: true, allowPrivate: true }), menu.editTabMenu(handlers, { trashed: true }),
    menu.editFolderMenu(handlers, { excluded: true, kind: 'folder' }), menu.editFolderMenu(handlers, { isDefault: true }),
    menu.editWindowMenu(handlers, { excluded: true }), menu.editWindowMenu(handlers),
  ];
  function check(entries, path) {
    const keys = new Set();
    for (const entry of entries.filter(Boolean)) {
      const description = path + ': ' + entry.label;
      assert.match(entry.accessKey ?? '', /^[A-Z]$/, description);
      assert.ok(entry.label.toUpperCase().includes(entry.accessKey), description);
      assert.ok(!keys.has(entry.accessKey), description + ' repeats ' + entry.accessKey);
      assert.equal(entry.shortcut, undefined, description);
      keys.add(entry.accessKey);
      if (entry.submenu) check(entry.submenu, description);
    }
  }
  for (const entries of variants) check(entries, labels(entries));
});

test('CM6: the native access keys are N for New Tab and W for New Window', async () => {
  const [{ tabMenu, folderMenu, treeMenu, editTabMenu, editFolderMenu }] = await modules;
  for (const entries of [tabMenu(handlers), folderMenu(handlers), treeMenu(handlers, { views })]) {
    assert.equal(entries.find((item) => item?.label === 'New Tab').accessKey, 'N');
    assert.equal(entries.find((item) => item?.label === 'New Window').accessKey, 'W');
  }
  for (const entries of [editTabMenu(handlers), editFolderMenu(handlers)]) {
    assert.equal(entries.find((item) => item?.label === 'New Window').accessKey, 'W');
  }
});

test('RM-01 (RM1): the tab menu items and their order; bookmarks and Pin are greyed placeholders', async () => {
  const [{ tabMenu }] = await modules;
  const entries = tabMenu(handlers, { allowPrivate: true });
  assert.equal(labels(entries), [
    'New Tab / New Folder / New Window / Duplicate / Open in Private Window', '|',
    'Activate / Reload / Hibernate', '|', 'Pin', '|', 'Rename', '|', 'Copy URL / Move to Folder', '|',
    'Save as Bookmark / Save All as Bookmark', '|', 'Close', '|', 'Expand All Folders / Collapse All Folders',
  ].join(' / '));
  for (const label of ['Pin', 'Save as Bookmark', 'Save All as Bookmark']) {
    assert.equal(entries.find((entry) => entry?.label === label).run, undefined);
  }
  assert.ok(!labels(entries).includes('Save Session'));
  // PW1/PW8: Open in Private Window shows only when Arbora is allowed in private windows.
  assert.ok(!labels(tabMenu(handlers)).includes('Open in Private Window'));
  // Reload is only for a loaded tab.
  assert.equal(tabMenu(handlers, { hibernated: true }).find((entry) => entry?.label === 'Reload').run, undefined);
});

test('RM2/RM3: Folder menu has Save Folder; Tree menu has Save Tree and ends with Views; Default Tree limits', async () => {
  const [{ folderMenu, treeMenu }] = await modules;
  const folder = folderMenu(handlers);
  assert.equal(labels(folder), [
    'New Tab / New Folder / New Window / Duplicate', '|', 'Reload / Hibernate', '|', 'Rename / Change Icon…', '|', 'Move to Folder', '|',
    'Save All as Bookmark', '|', 'Save Folder', '|', 'Close', '|', 'Expand All Folders / Collapse All Folders',
  ].join(' / '));
  assert.equal(folder.find((entry) => entry?.label === 'Save All as Bookmark').run, undefined);
  assert.equal(typeof folder.find((entry) => entry?.label === 'Save Folder').run, 'function');

  const iconActions = { changeIcon: () => 'changeIcon' };
  const changeIcon = folderMenu(iconActions).find((entry) => entry?.label === 'Change Icon…');
  assert.equal(changeIcon.run, iconActions.changeIcon);
  assert.equal(changeIcon.submenu, undefined);
  assert.ok(!labels(folderMenu({})).includes('Change Icon…'));
  assert.ok(!labels(folderMenu(iconActions, { incognito: true })).includes('Change Icon…'));

  const toggled = [];
  const tree = treeMenu(handlers, { views, toggleView: (...args) => toggled.push(args) });
  assert.equal(labels(tree), [
    'New Tab / New Folder / New Tree / New Window', '|', 'Reload / Hibernate', '|', 'Rename / Tree name font / Tree name style / Change Icon…', '|', 'Save All as Bookmark', '|',
    'Save Tree', '|', 'Close', '|', 'Expand All Folders / Collapse All Folders', '|', 'Views',
  ].join(' / '));
  const last = tree.at(-1);
  assert.deepEqual(last.submenu.map(({ label, checked }) => [label, checked]), [
    ['Other Windows', true], ['Unread Tabs', true], ['Duplicate Tabs', true],
    ['Inactive Tabs', true], ['Hibernated Tabs', true], ['Synced Tabs', undefined],
  ]);
  assert.equal(last.submenu.at(-1).run, undefined);
  last.submenu[0].run();
  assert.deepEqual(toggled, [['otherWindows', false]]);
  const connected = treeMenu(handlers, { views: { ...views, syncedTabs: true }, syncConnected: true,
    toggleView: (...args) => toggled.push(args) }).at(-1).submenu.at(-1);
  assert.deepEqual([connected.label, connected.checked, typeof connected.run], ['Synced Tabs', true, 'function']);
  connected.run();
  assert.deepEqual(toggled.at(-1), ['syncedTabs', false]);
  // Moving a Tree, duplicating it and Copy URL are not on its menu.
  for (const label of ['Duplicate', 'Move to Folder', 'Copy URL', 'Activate']) assert.ok(!labels(tree).includes(label));

  const standard = treeMenu(handlers, { isDefault: true, views, toggleView() {} });
  assert.equal(standard.find((entry) => entry?.label === 'Rename').run, undefined);
  assert.ok(!labels(standard).includes('Close'));
});

test('RM-04 (RM4): the several-tabs menu counts its tabs and leaves out the single-tab items', async () => {
  const [{ selectionMenu }] = await modules;
  assert.equal(labels(selectionMenu(9, handlers)), [
    'New Folder with 9 Tabs / Duplicate 9 Tabs', '|', 'Reload 9 Tabs', '|', 'Hibernate 9 Tabs', '|', 'Pin 9 Tabs', '|',
    'Move 9 Tabs to Folder', '|', 'Save 9 Tabs as Bookmarks', '|', 'Close 9 Tabs',
  ].join(' / '));
  const entries = selectionMenu(2, handlers);
  for (const label of ['Pin 2 Tabs', 'Save 2 Tabs as Bookmarks']) {
    assert.equal(entries.find((entry) => entry?.label === label).run, undefined);
  }
  for (const word of ['Copy URL', 'Save Session', 'Move to New Window', 'New Tab', 'Rename', 'Activate']) {
    assert.ok(!labels(entries).includes(word));
  }
});

test('RM-05 (CM5): the window and Closed header menus', async () => {
  const [{ windowMenu, closedMenu }] = await modules;
  const options = { views, toggleView() {} };
  const items = windowMenu(handlers, options);
  assert.equal(labels(items), 'Rename / | / Save Window / | / Expand All Folders / Collapse All Folders / | / Views');
  assert.equal(items[0].run(), 'rename');
  assert.equal(labels(closedMenu(handlers, options)), 'Expand All / Collapse All / | / Clear All / | / Views');
});

test('PW-04 and RM-02: private menus omit saves, bookmarks and Views, and the normal copy item invokes its action', async () => {
  const [{ tabMenu, folderMenu, treeMenu, windowMenu, selectionMenu, viewHeaderMenu, closeFolderDialog }] = await modules;
  const options = { views, toggleView() {}, incognito: true, allowPrivate: true };
  for (const menu of [tabMenu(handlers, options), folderMenu(handlers, options), treeMenu(handlers, options),
    selectionMenu(5, handlers, options), ...['unread', 'duplicate', 'inactive', 'hibernated']
      .map((view) => viewHeaderMenu(view, handlers, options))]) {
    assert.doesNotMatch(labels(menu), /Save|Bookmark|Views|Open in Private Window/);
  }
  const window = windowMenu(handlers, options);
  assert.equal(labels(window), 'Rename / | / Expand All Folders / Collapse All Folders');
  assert.equal(window[0].run(), 'rename');
  const normal = tabMenu(handlers, { allowPrivate: true });
  assert.equal(normal[normal.findIndex((entry) => entry?.label === 'Duplicate') + 1].run(), 'openPrivate');
  assert.match(closeFolderDialog({ name: 'Synthetic' }, { tabs: 10, folders: 0 }, true).text, /cannot be undone/);
});

test('CR1: the folder contents counted for the confirmation and its texts', async () => {
  const [{ closeFolderDialog, folderContents }, model] = await modules;
  const folder = model.createFolder('Work');
  const sub = model.createFolder('Sub');
  const tab = () => model.createTab({ url: 'about:blank', title: 'Synthetic' });
  sub.children.push(tab());
  folder.children.push(tab(), tab(), sub);
  const contents = folderContents(folder);
  assert.deepEqual(contents, { tabs: 3, folders: 1, total: 4 });
  assert.deepEqual(closeFolderDialog(folder, contents), {
    title: 'Close folder "Work"?', text: 'This closes 3 tabs and 1 folder. You can restore them from Closed.', action: 'Close Folder',
  });
  assert.match(closeFolderDialog(folder, { tabs: 1, folders: 0 }).text, /^This closes 1 tab\. /);
});

test('Expand All / Collapse All Folders act on the folder below the tab, folder, Tree or window (RM1-RM3, CM5)', async () => {
  const [, model, { applyTreeAction }] = await modules;
  const state = model.createLiveState();
  const window = model.createWindow();
  state.windows.push(window);
  const outer = model.createFolder('Outer');
  const inner = model.createFolder('Inner');
  const sibling = model.createFolder('Sibling');
  const tab = model.createTab({ url: 'about:blank', title: 'Synthetic' });
  outer.children.push(tab, inner);
  window.trees[0].children.push(outer, sibling);
  // This scenario starts with a previously expanded window and folders. Fresh defaults are tested in live-model.
  for (const item of [window,window.trees[0],outer,inner,sibling]) item.expanded = true;
  const flags = () => [window.trees[0], outer, inner, sibling].map(({ expanded }) => expanded);

  applyTreeAction(state, { type: 'expand-all', id: outer.id, expanded: false });
  assert.deepEqual(flags(), [true, true, false, true]);
  applyTreeAction(state, { type: 'expand-all', id: tab.id, expanded: true });
  assert.deepEqual(flags(), [true, true, true, true]);
  applyTreeAction(state, { type: 'expand-all', id: window.trees[0].id, expanded: false });
  assert.deepEqual(flags(), [true, false, false, false]);
  applyTreeAction(state, { type: 'expand-all', id: window.id, expanded: false });
  assert.deepEqual(flags(), [false, false, false, false]);
  assert.equal(window.expanded, true);
  assert.throws(() => applyTreeAction(state, { type: 'expand-all', id: outer.id }), /unavailable/);
});

test('CM5: Expand All / Collapse All in the Closed header cover every group and closed folder', async () => {
  const [, model, { applyTreeAction }] = await modules;
  const state = model.createLiveState();
  const folder = { ...model.createFolder('Closed folder'), expanded:true, closedAt: 'x' };
  state.closed.expanded = true;
  state.closed.groups.push({ closedWindow: { closedAt: 'x' }, expanded: true, items: [folder] });
  applyTreeAction(state, { type: 'expand-all-closed', expanded: false });
  assert.deepEqual([state.closed.groups[0].expanded, folder.expanded, state.closed.expanded], [false, false, true]);
  state.closed.expanded = false;
  applyTreeAction(state, { type: 'expand-all-closed', expanded: true });
  assert.deepEqual([state.closed.groups[0].expanded, folder.expanded, state.closed.expanded], [true, true, true]);
});
