'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const shared = '../../src/shared/';
const device = {
  deviceName: 'Synthetic Device', deviceId: 'abcd', installKey: 'AAAAAAAAAAAAAAAAAAAAAA==', appVersion: '1.0.0',
};

// A synthetic full session: Window 1 has a Default Tree with tabs 1-2 and a Tree "Synthetic Work" with a folder
// (tabs 3-4) and tab 5; Window 2 has tab 6. Closed has one group for each window.
async function fixture() {
  const { createFolder, createLiveState, createTab, createTree, createWindow } = await import(shared + 'live-model.js');
  const { buildSessionDocument } = await import(shared + 'session-document.js');
  const state = createLiveState();
  const tab = (n) => createTab({ url: 'about:blank#synthetic-' + n, title: 'Synthetic Tab ' + n });
  const first = createWindow();
  const tabs = [1, 2, 3, 4, 5, 6].map(tab);
  first.trees[0].children.push(tabs[0], tabs[1]);
  const tree = createTree('Synthetic Work');
  const folder = createFolder('Synthetic Folder');
  folder.children.push(tabs[2], tabs[3]);
  tree.children.push(folder, tabs[4]);
  first.trees.push(tree);
  first.active = tabs[0].id;
  const second = createWindow();
  second.trees[0].children.push(tabs[5]);
  second.active = tabs[5].id;
  state.windows.push(first, second);
  for (const window of [first, second]) {
    state.closed.groups.push({ windowRef: window.id, items: [{ ...tab('closed'), closedAt: '2026-11-27T01:00:00.000Z' }] });
  }
  const document = await buildSessionDocument(state, { fileType: 'named', name: 'Synthetic Edit' }, device, async () => new Map());
  const ids = { tabs: tabs.map(({ id }) => id), tree: tree.id, folder: folder.id, first: first.id, second: second.id, default: first.trees[0].id };
  return { document, ids, state };
}

test('SM-11 / ED4 / ED6 / ED7: rename, exclude 3 tabs, delete one excluded -> "3 tabs excluded - 1 tab deleted"', async () => {
  const edit = await import(shared + 'session-edit.js');
  const { readSessionDocument } = await import(shared + 'session-document.js');
  const { document, ids } = await fixture();
  const edited = edit.startEdit(document);
  assert.deepEqual(edit.editChanges(document, edited).changed, false);
  // Expanding is only a view change.
  edit.setExpanded(edited, ids.folder, false);
  assert.equal(edit.editChanges(document, edited).changed, false);

  edit.renameItem(edited, ids.tabs[0], 'Synthetic Renamed');
  const renamedOnly = edit.editChanges(document, edited);
  assert.equal(renamedOnly.changed, true);
  assert.equal(edit.changeLine(renamedOnly), '', 'only renames or moves: no line');

  for (const id of ids.tabs.slice(1, 4)) edit.setExcluded(edited, id, true);
  assert.equal(edit.canDelete(edited, ids.tabs[0]), false);
  assert.throws(() => edit.deleteItem(edited, ids.tabs[0]), /Exclude the item/);
  assert.equal(edit.canDelete(edited, ids.tabs[1]), true);
  edit.deleteItem(edited, ids.tabs[1]);
  const changes = edit.editChanges(document, edited);
  assert.equal(edit.changeLine(changes), '3 tabs excluded - 1 tab deleted');

  const saved = readSessionDocument({ ...document, ...edit.editedContents(edited) });
  const [window] = saved.trees.windows;
  assert.equal(window.trees[0].children[0].customName, 'Synthetic Renamed');
  assert.deepEqual(window.trees[0].children.map(({ id }) => id), [ids.tabs[0]]);
  assert.deepEqual(window.trees[1].children[0].children.map(({ excluded }) => excluded), [true, true]);
  assert.equal(saved.info.summary.tabs, 5, 'excluded tabs still count; the deleted one is gone');
  // The original is untouched until saved.
  assert.equal(document.trees.windows[0].trees[0].children.length, 2);
});

test('ED6 and VR3: each count of one displays a singular noun', async () => {
  const { changeLine, versionChangeLine } = await import(shared + 'session-edit.js');
  assert.equal(changeLine({ excluded: 1, tabs: 1, folders: 1, trees: 1, windows: 1 }),
    '1 tab excluded - 1 tab deleted - 1 folder deleted - 1 Tree deleted - 1 window deleted');
  assert.equal(versionChangeLine({ tabsAdded: 1, tabsRemoved: 1, treesChanged: 1 }), '+1 tab · −1 tab · 1 Tree changed');
});

test('ED7 / ED9: Excluded is a toggle; an excluded folder, Tree or window excludes all its tabs', async () => {
  const edit = await import(shared + 'session-edit.js');
  const { document, ids } = await fixture();
  const edited = edit.startEdit(document);
  edit.setExcluded(edited, ids.tabs[0], true);
  edit.setExcluded(edited, ids.tabs[0], false);
  assert.equal(edit.editChanges(document, edited).changed, false);
  edit.setExcluded(edited, ids.folder, true);
  assert.equal(edit.isExcluded(edited, ids.tabs[2]), true);
  assert.equal(edit.isExcluded(edited, ids.tabs[4]), false);
  assert.equal(edit.changeLine(edit.editChanges(document, edited)), '2 tabs excluded');
  edit.setExcluded(edited, ids.second, true);
  assert.equal(edit.isExcluded(edited, ids.tabs[5]), true);
  assert.equal(edit.changeLine(edit.editChanges(document, edited)), '3 tabs excluded');
});

test('ED9: deleting a folder, a Tree, the Window row and a window; counts and file references stay valid', async () => {
  const edit = await import(shared + 'session-edit.js');
  const { readSessionDocument } = await import(shared + 'session-document.js');
  const { document, ids } = await fixture();
  const edited = edit.startEdit(document);
  edit.setExcluded(edited, ids.folder, true);
  edit.deleteItem(edited, ids.folder);
  assert.equal(edit.changeLine(edit.editChanges(document, edited)), '2 tabs excluded - 1 folder deleted');
  edit.setExcluded(edited, ids.tree, true);
  edit.deleteItem(edited, ids.tree);
  // Window row: its tabs and folders go; the window keeps an empty Default Tree (DT1); its active tab is cleared.
  edit.setExcluded(edited, ids.default, true);
  edit.deleteItem(edited, ids.default);
  assert.equal(edited.trees.windows[0].trees.length, 1);
  assert.deepEqual(edited.trees.windows[0].trees[0].children, []);
  assert.equal(edited.trees.windows[0].trees[0].excluded, false);
  assert.equal(edited.trees.windows[0].active, null);
  edit.setExcluded(edited, ids.second, true);
  edit.deleteItem(edited, ids.second);
  assert.equal(edit.changeLine(edit.editChanges(document, edited)),
    '6 tabs excluded - 2 tabs deleted - 1 Tree deleted - 1 window deleted', 'the folder went with its Tree: only the Tree counts');
  const saved = readSessionDocument({ ...document, ...edit.editedContents(edited) });
  assert.equal(saved.trees.windows.length, 1);
  assert.equal(saved.closed.groups.length, 2);
  assert.ok(saved.closed.groups[1].closedWindow, 'the deleted window\'s Closed group became a closed-window group');
});

test('ED4 / DD: moves use the Tree view rules inside the edited copy', async () => {
  const edit = await import(shared + 'session-edit.js');
  const { document, ids } = await fixture();
  const edited = edit.startEdit(document);
  edit.moveItems(edited, [ids.tabs[0]], ids.folder, 'inside');
  const folder = edited.trees.windows[0].trees[1].children[0];
  assert.ok(folder.children.some(({ id }) => id === ids.tabs[0]));
  assert.equal(edited.trees.windows[0].active, ids.tabs[0], 'a move inside the same window keeps the active tab');
  assert.throws(() => edit.moveItems(edited, [ids.default], ids.tree, 'before'), /cannot be dropped/);
  assert.throws(() => edit.renameItem(edited, ids.default, 'Synthetic'), /unavailable/, 'DT4');
  const changes = edit.editChanges(document, edited);
  assert.equal(changes.changed, true);
  assert.equal(edit.changeLine(changes), '');
});

test('ED9 New Window: a tab or folder goes into a Default Tree, a Tree keeps its own row', async () => {
  const edit = await import(shared + 'session-edit.js');
  const { document, ids } = await fixture();
  const edited = edit.startEdit(document);
  edit.setExcluded(edited, ids.folder, true);
  const folder = edit.newWindowTrees(edited, ids.folder);
  assert.equal(folder.length, 1);
  assert.equal(folder[0].isDefault, true);
  assert.equal(folder[0].children[0].name, 'Synthetic Folder');
  assert.equal(folder[0].children[0].excluded, false, 'the item asked for opens even when excluded');
  const tree = edit.newWindowTrees(edited, ids.tree);
  assert.deepEqual(tree.map(({ name }) => name), ['Default', 'Synthetic Work']);
  assert.deepEqual(edit.newWindowTrees(edited, ids.default).map(({ id }) => id), [ids.default]);
  assert.throws(() => edit.newWindowTrees(edited, ids.first), /no longer/);
});

test('VR3 / ED8: changes against the parent, matched by ID and by address when IDs changed', async () => {
  const edit = await import(shared + 'session-edit.js');
  const { createTab, createTree } = await import(shared + 'live-model.js');
  const { buildSessionDocument } = await import(shared + 'session-document.js');
  const { document: parent, ids, state } = await fixture();
  // The version: tab 2 closed, tab 5 renamed, tab 1 moved into the folder, a new Tree with 2 tabs.
  const next = structuredClone(state);
  const [first] = next.windows;
  const tab1 = first.trees[0].children.shift();
  first.trees[0].children.shift();
  first.trees[1].children[0].children.push(tab1);
  first.trees[1].children[1].customName = 'Synthetic Renamed 5';
  const added = createTree('Synthetic Added');
  added.children.push(createTab({ url: 'about:blank#synthetic-new-1', title: 'New 1' }),
    createTab({ url: 'about:blank#synthetic-new-2', title: 'New 2' }));
  first.trees.push(added);
  first.active = null;
  const version = await buildSessionDocument(next, { fileType: 'named', name: 'Synthetic Edit', parentId: parent.info.sessionId },
    device, async () => new Map());
  const result = edit.compareSessions(parent, version);
  assert.equal(result.tabsAdded, 2);
  assert.equal(result.tabsRemoved, 1);
  assert.equal(result.treesChanged, 3, 'Default (removed and moved tab), Synthetic Work, Synthetic Added');
  assert.equal(edit.versionChangeLine(result), '+2 tabs · −1 tab · 3 Trees changed');
  assert.equal(result.changes.get(ids.tabs[0]).change, 'moved');
  assert.deepEqual(result.changes.get(ids.tabs[4]), { change: 'renamed', oldName: 'Synthetic Tab 5' });
  assert.equal(edit.versionChangeLine(edit.compareSessions(parent, parent)), 'No changes');

  // The same version after the parent was opened (NS5 gives every item a new ID): matched by address and name.
  const rekeyed = structuredClone(version);
  const fresh = new Map();
  const key = (id) => fresh.get(id) ?? fresh.set(id, crypto.randomUUID()).get(id);
  for (const window of rekeyed.trees.windows) {
    window.id = key(window.id);
    window.active = null;
    (function visit(nodes) {
      for (const node of nodes) {
        node.id = key(node.id);
        if (node.children) visit(node.children);
      }
    })(window.trees);
  }
  for (const group of rekeyed.closed.groups) if (group.windowRef) group.windowRef = key(group.windowRef);
  assert.equal(edit.versionChangeLine(edit.compareSessions(parent, rekeyed)), '+2 tabs · −1 tab · 3 Trees changed');

  // ED8: only the changed rows, with their path; the removed tab is shown in its old place.
  const shown = edit.changesOnly(parent, version);
  const [window] = shown.trees.windows;
  const titles = (nodes) => nodes.map((node) => [node.name ?? node.title, node.change ?? '', ...(node.children ? [titles(node.children)] : [])]);
  assert.deepEqual(titles(window.trees), [
    ['Default', '', [['Synthetic Tab 2', 'removed']]],
    ['Synthetic Work', '', [['Synthetic Folder', '', [['Synthetic Tab 1', 'moved']]], ['Synthetic Tab 5', 'renamed']]],
    ['Synthetic Added', 'added', [['New 1', 'added'], ['New 2', 'added']]],
  ]);
  assert.match(window.trees[0].children[0].id, /^removed:/);
  assert.equal(shown.trees.windows[1].trees[0].children.length, 0, 'unchanged rows are hidden');
});

test('ED8 / VR3: a page-title change alone is hidden and does not count as a changed Tree', async () => {
  const edit = await import(shared + 'session-edit.js');
  const { document: parent, ids } = await fixture();
  const version = edit.startEdit(parent);
  edit.findItem(edit.treeView(version), ids.tabs[0]).node.title = 'Synthetic Updated Page';

  const result = edit.compareSessions(parent, version);
  assert.equal(result.changes.has(ids.tabs[0]), false);
  assert.equal(result.treesChanged, 0);
  assert.equal(edit.versionChangeLine(result), 'No changes');
  assert.equal(edit.findItem(edit.treeView(edit.changesOnly(parent, version)), ids.tabs[0]), undefined);
});

test('ED8 / VR3 / TF4: adding, changing or clearing a custom name marks a rename and counts its Tree', async (t) => {
  const edit = await import(shared + 'session-edit.js');
  const title = 'Synthetic Tab 1';
  const customName = 'Synthetic Custom Name';
  for (const [action, before, after] of [
    ['add a custom name equal to the page title', '', title],
    ['change a custom name', title, customName],
    ['clear a custom name equal to the page title', title, ''],
  ]) {
    await t.test(action, async () => {
      const { document: parent, ids } = await fixture();
      edit.renameItem(parent, ids.tabs[0], before);
      const version = edit.startEdit(parent);
      edit.renameItem(version, ids.tabs[0], after);

      const result = edit.compareSessions(parent, version);
      const mark = { change: 'renamed', oldName: before || title };
      assert.deepEqual(result.changes.get(ids.tabs[0]), mark);
      assert.equal(result.treesChanged, 1);
      assert.equal(edit.versionChangeLine(result), '1 Tree changed');
      const { change, oldName } = edit.findItem(edit.treeView(edit.changesOnly(parent, version)), ids.tabs[0]).node;
      assert.deepEqual({ change, oldName }, mark);
    });
  }
});

test('ED5 / ED9 / ED11 menus: Excluded is a tick, Delete only when excluded, Window row Rename greyed', async () => {
  const { editFolderMenu, editTabMenu, editWindowMenu } = await import('../../src/panel/context-menus.js');
  const run = () => {};
  const a = new Proxy({}, { get: () => run });
  const labels = (entries) => entries.map((entry) => entry?.label ?? '---');
  assert.deepEqual(labels(editTabMenu(a)), ['Open', 'Open Link', 'Copy Link', '---', 'New Window', '---', 'Rename', 'Move to Folder', '---',
    'Excluded', '---', 'Expand All Folders', 'Collapse All Folders']);
  const excluded = editTabMenu(a, { excluded: true, allowPrivate: true });
  assert.equal(excluded.find((entry) => entry?.label === 'Excluded').checked, true);
  assert.ok(labels(excluded).includes('Delete'));
  assert.deepEqual(labels(excluded[1].submenu), ['Open in Dynamic', 'Open Link in New Tab', 'Open Link in Background Tab',
    '---', 'Open in New Window', 'Open in New Private Window']);
  assert.ok(!labels(editTabMenu(a)[1].submenu).includes('Open in New Private Window'), 'PW8');
  assert.ok(!labels(editTabMenu(a)).some((label) => ['Pin', 'New Workspace'].includes(label)));
  assert.equal(editFolderMenu(a, { isDefault: true }).find((entry) => entry?.label === 'Rename').run, undefined);
  assert.deepEqual(labels(editFolderMenu(a, { excluded: true })), ['Add to my Trees', 'New Window', '---', 'Rename', '---', 'Excluded', 'Delete', '---',
    'Expand All Folders', 'Collapse All Folders']);
  assert.deepEqual(labels(editWindowMenu(a)), ['Excluded']);
  assert.deepEqual(labels(editWindowMenu(a, { excluded: true })), ['Excluded', '---', 'Delete']);
});

test('#163 ED4 / ED5 / ED9: tabs and folders offer Move to Folder, and only Trash tabs grey out Open', async () => {
  const { editFolderMenu, editTabMenu } = await import('../../src/panel/context-menus.js');
  const actions = { open() {}, moveToFolder() {} };
  const entry = (items, label) => items.find((item) => item?.label === label);
  assert.equal(entry(editTabMenu(actions), 'Open').run, actions.open);
  assert.equal(entry(editTabMenu(actions, { trashed: true }), 'Open').run, undefined);
  assert.equal(entry(editTabMenu(actions), 'Move to Folder').run, actions.moveToFolder);
  assert.equal(entry(editFolderMenu(actions, { kind: 'folder' }), 'Move to Folder').run, actions.moveToFolder);
  assert.equal(entry(editFolderMenu(actions, { kind: 'tree' }), 'Move to Folder'), undefined);
});


// The worker side of the tree-panel port (tree-panel-service.js) with fake panel ports.
async function workerPanels() {
  let connect;
  globalThis.chrome = {
    runtime: {
      onConnect: { addListener: (listener) => { connect = listener; } },
      onMessage: { addListener() {} },
    },
    windows: { get: async (id) => ({ id, type: 'normal', incognito: id === 3 }) },
    storage: { session: { get: async () => ({}) } },
    extension: { isAllowedIncognitoAccess: async () => true },
  };
  const { connectTreePanels } = await import('../../src/background/tree-panel-service.js');
  const trees = (id) => ({ panelSnapshot: async () => ({ windows: [{ id }] }), modelWindow: () => id });
  connectTreePanels(trees('normal'), trees('private'));
  function panel(windowId) {
    const messages = [];
    const listeners = {};
    const port = {
      name: 'tree-panel', sender: { tab: { windowId, incognito: windowId === 3 } },
      postMessage: (message) => messages.push(message),
      onDisconnect: { addListener: (listener) => { listeners.disconnect = listener; } },
      onMessage: { addListener: (listener) => { listeners.message = listener; } },
    };
    connect(port);
    let ack = 0;
    const request = async (action) => {
      const id = ++ack;
      listeners.message({ action, ack: id });
      for (let tries = 0; tries < 50; tries++) {
        const reply = messages.find((message) => message.done === id);
        if (reply) return reply;
        await new Promise((resolve) => setImmediate(resolve));
      }
      throw new Error('no reply');
    };
    const lock = () => messages.findLast((message) => message.editLock !== undefined)?.editLock;
    return { request, lock, state: () => messages.findLast((message) => message.state)?.state,
      disconnect: () => listeners.disconnect() };
  }
  return panel;
}

test('PW2 / PW5: direct Tree port requests use the sender window kind and keep private ports out of Edit', async () => {
  const panel = await workerPanels();
  const normal = panel(1);
  const privatePanel = panel(3);
  try {
    assert.equal((await normal.request({ type: 'begin-edit', name: 'Synthetic Edit' })).error, undefined);
    assert.deepEqual(normal.state().windows, [{ id: 'normal' }]);
    assert.equal((await privatePanel.request({ type: 'connect', windowId: 1 })).error, undefined);
    assert.deepEqual(privatePanel.state().windows, [{ id: 'private' }]);
    assert.equal(privatePanel.lock(), undefined);
    assert.equal((await privatePanel.request({ type: 'begin-edit', name: 'Synthetic Private Edit' })).error,
      'This action is unavailable.');
  } finally { delete globalThis.chrome; }
});

test('ED10 / ED11 / ED12: one Edit view at a time; the lock ends on end-edit or when its panel disconnects', async () => {
  const panel = await workerPanels();
  const one = panel(1);
  const two = panel(2);
  await one.request({ type: 'connect' });
  await two.request({ type: 'connect' });
  assert.equal(one.lock(), null);
  assert.equal((await one.request({ type: 'begin-edit', name: 'Synthetic Edit' })).error, undefined);
  assert.deepEqual(one.lock(), { name: 'Synthetic Edit', own: true });
  assert.deepEqual(two.lock(), { name: 'Synthetic Edit', own: false });
  assert.equal((await two.request({ type: 'begin-edit', name: 'Other' })).error, 'Finish editing "Synthetic Edit" first.');
  assert.equal((await two.request({ type: 'open-session', filename: 'x', sessionId: 'y', autoSave: true })).error,
    'Finish editing "Synthetic Edit" first.');
  await two.request({ type: 'end-edit' });
  assert.deepEqual(two.lock(), { name: 'Synthetic Edit', own: false }, 'only the holder ends its lock');
  await one.request({ type: 'end-edit' });
  assert.equal(two.lock(), null);
  await two.request({ type: 'begin-edit', name: 'Synthetic Two' });
  assert.deepEqual(one.lock(), { name: 'Synthetic Two', own: false });
  two.disconnect();
  assert.equal(one.lock(), null, 'ED10: closing or reloading the panel cancels the edit and ends the lock');
  delete globalThis.chrome;
});

test('ED11: after a reconnect the panel claims its Edit view again and closes it when another window took it', async () => {
  const { reclaimEdit } = await import('../../src/panel/edit-claim.js');
  const panel = await workerPanels();
  const asker = (port) => (action) => port.request(action).then((reply) => (reply.error ? Promise.reject(new Error(reply.error)) : reply.result));
  const first = panel(1);
  const second = panel(2);
  await first.request({ type: 'connect' });
  await second.request({ type: 'connect' });
  await first.request({ type: 'begin-edit', name: 'Synthetic One' });
  // The worker restarted: the first panel's port is gone and the second window claims in the gap.
  first.disconnect();
  assert.equal((await second.request({ type: 'begin-edit', name: 'Synthetic Two' })).error, undefined);
  const again = panel(1);
  await again.request({ type: 'connect' });
  const refusals = [];
  assert.equal(await reclaimEdit(asker(again), { name: 'Synthetic One' }, (message) => refusals.push(message)), false);
  assert.deepEqual(refusals, ['Finish editing "Synthetic Two" first.']);
  assert.deepEqual(second.lock(), { name: 'Synthetic Two', own: true }, 'the other window keeps its Edit view');
  // Nobody claimed in the gap: the claim is taken again.
  await second.request({ type: 'end-edit' });
  const trash = { sessionId: 'synthetic-version', parentId: 'synthetic-parent' };
  assert.equal(await reclaimEdit(asker(again), { name: 'Synthetic One', trash }, (message) => refusals.push(message)), true);
  assert.deepEqual(again.lock(), { name: 'Synthetic One', own: true, trash });
  assert.deepEqual(second.lock(), { name: 'Synthetic One', own: false, trash });
  // A connection that drops again isn't a refusal; the next reconnect claims again.
  const dropped = () => Promise.reject(Object.assign(new Error('The connection to Arbora closed.'), { disconnected: true }));
  assert.equal(await reclaimEdit(dropped, { name: 'Synthetic One' }, (message) => refusals.push(message)), null);
  assert.equal(refusals.length, 1);
  assert.equal(await reclaimEdit(dropped, null, () => assert.fail()), true, 'no Edit view open: nothing to claim');
  delete globalThis.chrome;
});

test('5: in the Edit view a Tree is added to my Trees, a folder asks where, a tab opens in Dynamic', async () => {
  const { editFolderMenu, editTabMenu } = await import('../../src/panel/context-menus.js');
  const labels = (entries) => entries.map((entry) => entry?.label ?? '---');
  const a = { openHere() {}, newWindow() {} };
  assert.equal(labels(editFolderMenu(a, { kind: 'tree' }))[0], 'Add to my Trees');
  assert.equal(labels(editFolderMenu(a, { kind: 'folder' }))[0], 'Add to a Tree…');
  assert.equal(labels(editFolderMenu(a, { isDefault: true }))[0], 'New Window', 'the Window row has no Add');
  assert.equal(labels(editFolderMenu({ newWindow() {} }, { kind: 'tree' }))[0], 'New Window', 'no Add without the action');
  assert.equal(editTabMenu(a)[1].submenu[0].label, 'Open in Dynamic');
});
