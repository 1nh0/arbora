'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { vivaldiSessionFile } = require('../vivaldi-session-fixture.cjs');

const modules = Promise.all([
  import('../../src/shared/vivaldi-session.js'),
  import('../../src/shared/live-model.js'),
  import('../../src/background/vivaldi-session-import.js'),
]);

const PLACEHOLDER = 'chrome-extension://abcdefghijklmnop/src/placeholder/placeholder.html?url=https%3A%2F%2Fparked.example%2F&title=Parked';

test('#75 reads Vivaldi session files: Workspaces, stacks, custom titles, placeholders; panels left out', async () => {
  const [{ parseVivaldiSession, savedSessions }] = await modules;
  const bytes = vivaldiSessionFile([{ id: 5, tabs: [
    { id: 1, url: 'https://a.example/', title: 'A', workspace: 111.0, group: 'g1', groupTitle: 'Stack A' },
    { id: 2, url: 'https://b.example/', title: 'Bé', workspace: 222, customName: 'My B' },
    { id: 3, url: 'https://panel.example/', title: 'Panel', panel: 'WebPanel_1' },
    { id: 4, url: PLACEHOLDER, title: 'Placeholder' },
  ] }]);
  const { windows } = parseVivaldiSession(new Uint8Array(bytes));
  assert.deepEqual(windows, [{ tabs: [
    { url: 'https://a.example/', title: 'A', workspace: '111', group: 'g1', groupTitle: 'Stack A', customName: null },
    { url: 'https://b.example/', title: 'Bé', workspace: '222', group: null, groupTitle: null, customName: 'My B' },
    { url: 'https://parked.example/', title: 'Parked', workspace: null, group: null, groupTitle: null, customName: null },
  ] }]);
  assert.throws(() => parseVivaldiSession(new Uint8Array(Buffer.from('not a session'))), /not a session file/);
  // A damaged tail is skipped, like Vivaldi does.
  assert.equal(parseVivaldiSession(new Uint8Array(Buffer.concat([bytes, Buffer.from([200, 0, 6, 1])]))).windows[0].tabs.length, 3);

  assert.deepEqual(savedSessions({ type: 0, children: [
    { title: 'Saved', filename: '2026-12-24_10_00_00.bin', createtime: 1, workspaces: [{ id: 222.0, name: 'Beta', emoji: '⭐', icon: '' }, { id: 111, name: 'Alpha', emoji: '', icon: '<svg/>' }] },
    { children: [{ title: 'Inner', filename: '../escape.bin' }, { title: 'Nested', filename: 'n.bin' }] },
    { filename: 'backup.bin' },
  ] }), [
    { title: 'Saved', filename: '2026-12-24_10_00_00.bin', created: 1, workspaces: [
      { key: '222', name: 'Beta', emoji: '⭐', icon: null }, { key: '111', name: 'Alpha', emoji: null, icon: '<svg/>' }] },
    { title: 'Nested', filename: 'n.bin', created: null, workspaces: [] },
    { title: 'Vivaldi backup', filename: 'backup.bin', created: null, workspaces: [] },
  ]);
});

// One window open: a1, a2 (stack in Workspace 111), b (Workspace 222, custom title), x (not in the session),
// n (no Workspace). The user had a Tree with a folder.
async function fixture() {
  const [, { createFolder, createTab, createTree }] = await modules;
  const tab = (name) => createTab({ url: `https://${name}.example/`, title: name.toUpperCase() });
  const [a1, a2, b, x, n] = ['a1', 'a2', 'b', 'x', 'n'].map(tab);
  const dynamic = { ...createTree('Dynamic'), isDefault: true, children: [a1, x] };
  const folder = { ...createFolder('Old'), children: [b] };
  const old = { ...createTree('Old Tree'), children: [folder, a2, n] };
  const window = { id: 'w1', title: 'Window 1', trees: [dynamic, old],
    entries: [a1, a2, b, x, n].map((node, index) => ({ nativeId: index + 1, nodeId: node.id, groupId: -1 })) };
  const session = { title: 'Saved', workspaces: [{ key: '222', name: 'Beta' }, { key: '111', name: 'Alpha' }], tabs: [
    { url: 'https://a1.example/#top', workspace: '111', group: 'g', groupTitle: 'Stack A' },
    { url: 'https://a2.example/', workspace: '111', group: 'g', groupTitle: 'Stack A' },
    { url: 'https://b.example/', workspace: '222', customName: 'My B' },
    { url: 'https://n.example/', workspace: null },
    { url: 'https://gone.example/', workspace: '333' },
  ] };
  return { window, session, nodes: { a1, a2, b, x, n } };
}

test('#75 plans one Tree per Workspace in Vivaldi\'s order, stacks as folders, the rest in Dynamic', async () => {
  const [, , { planSessionImport, sessionFromMessage, applySessionImport, sessionPlanToken }] = await modules;
  const { window, session, nodes } = await fixture();
  const plan = planSessionImport([window], sessionFromMessage(session));
  assert.equal(plan.blocked, null);
  assert.deepEqual([plan.tabs, plan.matched, plan.sessionTabs, plan.trees, plan.stacks, plan.removedTrees], [5, 4, 5, 2, 1, 1]);
  const [planned] = plan.windows;
  assert.deepEqual(planned.trees.map(({ key, name, tabs, stacks }) => [key, name, tabs, stacks]), [
    ['222', 'Beta', 1, []],
    ['111', 'Alpha', 2, [{ key: '111|g', name: 'Stack A', named: true, count: 2 }]],
  ]);
  assert.deepEqual([planned.dynamic.tabs, planned.customNames], [2, [[nodes.b.id, 'My B']]]);

  const draft = { windows: [structuredClone(window)] };
  const treeIds = applySessionImport(draft, { ...plan, token: await sessionPlanToken(plan) }, { 111: '  Alpha renamed ' });
  const [dynamic, beta, alpha] = draft.windows[0].trees;
  assert.equal(treeIds.length, 2);
  assert.deepEqual([dynamic.isDefault, dynamic.children.map((node) => node.title)], [true, ['X', 'N']]);
  assert.deepEqual([beta.name, beta.children.map((node) => [node.title, node.customName])], ['Beta', [['B', 'My B']]]);
  assert.equal(alpha.name, 'Alpha renamed');
  assert.deepEqual(alpha.children.map((node) => [node.kind, node.name, node.children?.map((tab) => tab.title)]),
    [['folder', 'Stack A', ['A1', 'A2']]]);
  assert.ok(!draft.windows[0].trees.some((tree) => tree.name === 'Old Tree'));
});

test('#75 blocks until Arbora has caught up, and when nothing open is in the session; unnamed Workspaces are numbered', async () => {
  const [, , { planSessionImport, sessionFromMessage }] = await modules;
  const { window, session } = await fixture();
  const behind = { ...window, entries: window.entries.slice(1) };
  assert.match(planSessionImport([behind], sessionFromMessage(session)).blocked, /catching up/);
  const elsewhere = sessionFromMessage({ title: 'Other', workspaces: [], tabs: [{ url: 'https://elsewhere.example/', workspace: '9' }] });
  assert.match(planSessionImport([window], elsewhere).blocked, /None of the open tabs are in this session/);
  const nameless = planSessionImport([window], sessionFromMessage({ ...session, workspaces: [] }));
  assert.deepEqual(nameless.windows[0].trees.map((tree) => tree.name), ['Workspace 1', 'Workspace 2']);
  // Badly formed input is dropped, not trusted.
  const cleaned = sessionFromMessage({ title: 7, tabs: [{ url: 5 }, { url: 'https://ok.example/', workspace: '../x', group: {} }], workspaces: [{ key: 'x' }] });
  assert.deepEqual(cleaned, { title: 'Vivaldi session', workspaces: [],
    tabs: [{ url: 'https://ok.example/', workspace: null, group: null, groupTitle: null, customName: null }] });
});

test('#75 a stack not renamed in Vivaldi takes the website its tabs share, else the first one', async () => {
  const [, , { planSessionImport, sessionFromMessage }] = await modules;
  const { window } = await fixture();
  const session = sessionFromMessage({ title: 'Saved', workspaces: [{ key: '1', name: 'One' }], tabs: [
    { url: 'https://a1.example/', workspace: '1', group: 's' }, { url: 'https://a2.example/', workspace: '1', group: 's' },
    { url: 'https://b.example/', workspace: '1', group: 't' },
  ] });
  const [tree] = planSessionImport([window], session).windows[0].trees;
  assert.deepEqual(tree.stacks.map(({ name, named, count }) => [name, named, count]),
    [['a1.example', false, 2], ['b.example', false, 1]]);
});

test('#75 Workspace icons: a standard emoji, else the SVG (grey, with xmlns), stored once when importing', async () => {
  const [, , { planSessionImport, sessionFromMessage, workspaceIconIds, applySessionImport }] = await modules;
  const { window } = await fixture();
  const svg = '<svg viewBox="0 0 16 16" stroke="currentColor"><path d="M0 0"/></svg>';
  const session = sessionFromMessage({ title: 'Saved', tabs: [
    { url: 'https://a1.example/', workspace: '1' }, { url: 'https://a2.example/', workspace: '2' },
    { url: 'https://b.example/', workspace: '3' }, { url: 'https://x.example/', workspace: '4' },
  ], workspaces: [
    { key: '1', name: 'Emoji', emoji: '✈️', icon: '' },
    { key: '2', name: 'Svg', emoji: '', icon: svg },
    { key: '3', name: 'Same svg', emoji: 'not an emoji', icon: svg },
    { key: '4', name: 'None', emoji: '', icon: '<script>alert(1)</script>' },
  ] });
  const plan = planSessionImport([window], session);
  const grey = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16" stroke="#5A5A5A"><path d="M0 0"/></svg>';
  assert.deepEqual(plan.windows[0].trees.map((tree) => [tree.name, tree.icon]),
    [['Emoji', { emoji: '✈️' }], ['Svg', { svg: grey }], ['Same svg', { svg: grey }], ['None', null]]);
  const saved = [];
  const store = {
    readTreeIcons: async () => new Map([['tree-icon:old', { id: 'tree-icon:old', type: 'image', mime: 'image/png', data: 'AA==' }]]),
    saveTreeIcon: async (label, mime, data) => { saved.push([label, mime, Buffer.from(data, 'base64').toString()]); return 'tree-icon:new'; },
  };
  const ids = await workspaceIconIds(plan, store);
  assert.deepEqual(ids, { 1: 'emoji-✈️', 2: 'tree-icon:new', 3: 'tree-icon:new' });
  assert.deepEqual(saved, [['Svg (Vivaldi)', 'image/svg+xml', grey]], 'the same image is stored once');
  const draft = { windows: [structuredClone(window)] };
  applySessionImport(draft, plan, {}, ids);
  assert.deepEqual(draft.windows[0].trees.slice(1).map((tree) => tree.iconId), ['emoji-✈️', 'tree-icon:new', 'tree-icon:new', null]);
});
