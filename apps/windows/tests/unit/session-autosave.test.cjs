'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const shared = '../../src/shared/';

async function sampleDocument() {
  const { createLiveState, createWindow, createTab, createTree, createFolder, copyLiveState } = await import(shared + 'live-model.js');
  const { buildSessionDocument } = await import(shared + 'session-document.js');
  const state = createLiveState();
  const window = createWindow();
  const folder = createFolder('Synthetic Folder');
  const tab = createTab({ url: 'about:blank#a', title: 'Synthetic A', active: true });
  folder.children.push(tab);
  window.trees[0].children.push(folder);
  const tree = createTree('Synthetic Tree');
  tree.color = '#123456';
  tree.iconId = 'star';
  window.trees.push(tree);
  window.active = tab.id;
  state.windows.push(window);
  const closedTab = { ...createTab({ url: 'about:blank#closed', title: 'Closed', active: true }), closedAt: '2026-11-27T10:00:00.000Z', path: [], vivaldiSessionId: null };
  state.closed.groups.push({ windowRef: window.id, expanded: true, items: [closedTab] });
  const loadIcons = async () => new Map([['star', { id: 'star', type: 'emoji', text: '⭐' }]]);
  const device = { deviceId: 'abcd', deviceName: 'Windows abcd', installKey: Buffer.alloc(16).toString('base64'), appVersion: '1' };
  const document = await buildSessionDocument(state, { fileType: 'current' }, device, loadIcons);
  return { document, window, tab, copyLiveState };
}

test('EC2: a Current file document becomes valid live state with the same Trees, tabs, colours and Closed items', async () => {
  const { liveStateFromDocument } = await import(shared + 'session-recovery.js');
  const { document, window, tab, copyLiveState } = await sampleDocument();
  const [iconKey] = Object.keys(document.icons);
  const state = liveStateFromDocument(document, new Map([[iconKey, 'emoji-⭐']]), 1234);
  copyLiveState(state);
  assert.equal(state.windows[0].id, window.id);
  assert.equal(state.windows[0].active, tab.id);
  assert.equal(state.windows[0].trees[1].name, 'Synthetic Tree');
  assert.equal(state.windows[0].trees[1].color, '#123456');
  assert.equal(state.windows[0].trees[1].iconId, 'emoji-⭐');
  const restored = state.windows[0].trees[0].children[0].children[0];
  assert.deepEqual([restored.url, restored.title, restored.unread, restored.openedAt], ['about:blank#a', 'Synthetic A', false, 1234]);
  assert.equal(state.closed.groups[0].windowRef, window.id);
  assert.equal(state.closed.groups[0].items[0].url, 'about:blank#closed');
});

test('EC2: the message names the date and time', async () => {
  const { recoveryMessage } = await import(shared + 'session-recovery.js');
  const iso = new Date(2026, 10, 24, 16, 20).toISOString();
  assert.equal(recoveryMessage(iso), 'Arbora restored your tree from 2026-11-24 16:20.');
});

test('SS4: Tree icons from a file match known icons and save an upload only when none matches', async () => {
  const { matchTreeIcons } = await import(shared + 'session-recovery.js');
  const known = new Map([
    ['emoji-⭐', { id: 'emoji-⭐', type: 'emoji', text: '⭐' }],
    ['star', { id: 'star', type: 'builtin', file: 'star.svg' }],
    ['tree-icon:1', { id: 'tree-icon:1', type: 'image', mime: 'image/png', data: 'AAAA' }],
  ]);
  const saved = [];
  const ids = await matchTreeIcons({
    a: { emoji: '⭐' }, b: { emoji: '🚀' }, c: { mime: 'image/svg+xml', data: 'U1ZH' },
    d: { mime: 'image/png', data: 'AAAA' }, e: { mime: 'image/png', data: 'BBBB' },
  }, {
    read: async () => known,
    save: async (label, mime, data) => { saved.push(data); return 'tree-icon:new'; },
    loadBuiltIn: async () => 'U1ZH',
  });
  assert.deepEqual([...ids], [['a', 'emoji-⭐'], ['b', null], ['c', 'star'], ['d', 'tree-icon:1'], ['e', 'tree-icon:new']]);
  assert.deepEqual(saved, ['BBBB']);
});

function fakeAutosave(options = {}) {
  const calls = [];
  const sessions = {
    close() {},
    configuration: async () => ({ directory: options.directory === undefined ? {} : options.directory }),
    async keepAutomatic(snapshot, info) {
      calls.push(info.fileType);
      if (options.delay) await new Promise((resolve) => setTimeout(resolve, options.delay));
    },
  };
  return { calls, sessions };
}

async function create(options, snapshot) {
  const { createSessionAutosave } = await import('../../src/background/session-autosave.js');
  const { createLiveState } = await import(shared + 'live-model.js');
  const fake = fakeAutosave(options);
  const live = Promise.resolve({ snapshot: () => snapshot ?? { ...createLiveState(), windows: [{ id: 'w' }] } });
  const store = { values: options.values ?? {}, get: async () => store.values };
  return { ...fake, autosave: createSessionAutosave(live, { open: async () => fake.sessions, storage: store }) };
}

test('SM-01: a burst of changes is written at most twice, and the last one is always written', async () => {
  const { autosave, calls } = await create({ delay: 20 });
  await Promise.all([1, 2, 3, 4, 5].map(() => autosave.scheduleCurrent()));
  assert.ok(calls.length >= 1 && calls.length <= 2, String(calls.length));
  assert.deepEqual(new Set(calls), new Set(['current']));
});

test('SS4: no Current file before a folder is set', async () => {
  const { autosave, calls } = await create({ directory: null });
  await autosave.scheduleCurrent();
  assert.deepEqual(calls, []);
});

test('SS4: safety copies follow Auto Save Sessions and skip an empty state', async () => {
  const on = await create({});
  await on.autosave.safetyCopy();
  assert.deepEqual(on.calls, ['auto']);
  const off = await create({ values: { autoSaveSessions: false } });
  await off.autosave.safetyCopy();
  assert.deepEqual(off.calls, []);
  const empty = await create({}, { windows: [], closed: { groups: [] } });
  await empty.autosave.safetyCopy();
  assert.deepEqual(empty.calls, []);
});

test('NS11 and #133: a Current file keeps Closed groups whose window isn\'t open, and they survive a round trip', async () => {
  const { createLiveState, createWindow, createTab } = await import(shared + 'live-model.js');
  const { buildSessionDocument, readSessionDocument } = await import(shared + 'session-document.js');
  const state = createLiveState();
  const window = createWindow();
  state.windows.push(window);
  const closedAt = '2026-11-27T10:00:00.000Z';
  const make = (url) => ({ ...createTab({ url, title: url }), closedAt, path: [], vivaldiSessionId: null });
  state.closed.groups.push(
    { windowRef: window.id, expanded: true, items: [make('about:blank#open')] },
    { windowRef: 'saved-window-not-matched', expanded: true, items: [{ ...make('about:blank#orphan'), closedAt: '2026-11-27T08:00:00.000Z' }, { ...make('about:blank#orphan2'), closedAt: '2026-11-27T12:00:00.000Z' }, { ...make('about:blank#orphan3'), closedAt: '2026-11-27T09:00:00.000Z' }] },
    { closedWindow: { closedAt }, expanded: true, items: [make('about:blank#gone')] });
  const device = { deviceId: 'abcd', deviceName: 'Windows abcd', installKey: Buffer.alloc(16).toString('base64'), appVersion: '1' };
  const document = await buildSessionDocument(state, { fileType: 'current' }, device, async () => new Map());
  const again = readSessionDocument(JSON.parse(JSON.stringify(document)));
  assert.deepEqual(again.closed.groups.map((group) => group.items[0].url),
    ['about:blank#open', 'about:blank#orphan', 'about:blank#gone']);
  assert.equal(again.closed.groups[1].items.length, 3);
  // CL9: the group's time is its newest item's, not the first item's.
  assert.equal(again.closed.groups[1].closedWindow.closedAt, '2026-11-27T12:00:00.000Z');
});
