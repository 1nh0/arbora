'use strict';
/* Opening from Synced tabs or a saved session keeps the structure, and Restore of a saved session.
 * Synthetic tabs only. */
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const {EXT, core, idSource} = require('./session-helpers.cjs');
const Model = require(path.join(EXT, 'manager-session-model.js')).create(core);
const Runtime = require(path.join(EXT, 'manager-session-runtime.js'));
const Store = require(path.join(EXT, 'manager-session-store.js'));
const Service = require(path.join(EXT, 'manager-session-service.js'));
const KEY = Store.KEY;
const url = name => `https://${name}.example.test/`;
const nativeTab = (id, name) => ({id, windowId: 1, index: id, groupId: -1, url: url(name), title: `Title ${name}`, pinned: false, incognito: false});

function browser(names) {
  const env = {tabs: names.map((name, i) => nativeTab(i + 1, name)), storage: {}, created: [], removed: [], active: 1, next: 9000};
  env.chrome = {
    storage: {local: {
      async get(key) { return {[key]: structuredClone(env.storage[key])}; },
      async set(values) { if (env.failSave && Object.keys(values).some(key => key !== KEY)) throw Error('QUOTA_BYTES quota exceeded'); Object.assign(env.storage, structuredClone(values)); }}},
    tabs: {
      async create(props) { const tab = {...nativeTab(++env.next, 'x'), url: props.url, title: 'Title ' + new URL(props.url).hostname.split('.')[0]}; env.created.push(props); env.tabs.push(tab); return {...tab}; },
      async update(id) { return {id}; },
      async get(id) { const tab = env.tabs.find(t => t.id === id); if (!tab) throw Error('No tab with id: ' + id); return {...tab}; },
      async remove(id) { env.removed.push(id); env.tabs = env.tabs.filter(t => t.id !== id); }}};
  const newId = idSource(0x1000);
  let clock = Date.parse('2026-12-17T00:00:00.000Z');
  const now = () => new Date(clock += 1000).toISOString();
  const store = Store.create({storage: env.chrome.storage.local, core, model: Model, runtime: Runtime, newId, now});
  env.svc = Service.create({chrome: env.chrome, core, model: Model, runtime: Runtime, store, extensionBase: 'chrome-extension://synthetic-ext/',
    browserScope: async () => 'b5000000-0000-4000-8000-000000000001',
    observe: async () => ({tabs: structuredClone(env.tabs), stacks: [], metadataAvailable: true, queriedTabs: env.tabs.length, activeNativeTabId: env.active}), newId, now});
  env.session = () => env.storage[KEY].session;
  return env;
}
const tab = name => ({kind: 'tab', id: 'tab-' + name, url: url(name), title: `Title ${name}`, customName: null});
const device = () => ({name: 'Office PC', sourceId: 'synthetic', icons: {e1: {emoji: '🌳'}}, treeNameItalicDefault: true, windows: [{id: 'w', order: 0, trees: [
  {kind: 'tree', id: 'dyn', name: 'Inbox', isDefault: true, children: [tab('d')]},
  {kind: 'tree', id: 'trip', name: 'Trip', iconId: 'e1', color: '#112233', nameFontWeight: 'bold', children: [
    tab('a'), {kind: 'folder', id: 'hotels', name: 'Hotels', children: [tab('b'), {kind: 'folder', id: 'empty', name: 'Later', children: []}]}, tab('c')]}]}]});
/** The Tree as text: names of folders with their contents in the order shown. */
function outline(session, folder) {
  const rows = [...session.folders.filter(f => f.parentId === folder.id), ...session.activeTabs.filter(t => t.folderId === folder.id)].sort((a, b) => a.order - b.order);
  const order = session.mixedOrder?.find(entry => entry.folderId === folder.id)?.children;
  if (order) rows.sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id));
  return rows.map(item => item.type ? {[item.name]: outline(session, item)} : new URL(item.url).hostname.split('.')[0]);
}
const named = (session, name) => session.folders.find(f => f.name === name);
const inbox = session => session.folders.find(f => f.id === session.inboxId);
const open = (env, op) => env.svc.syncRestore({type: 'open', device: device(), ...op});

test('a Tree is created with its folders, order, icon, colour and font; only its tabs open, one by one', async () => {
  const env = browser(['x', 'a']);
  await env.svc.state();
  const result = await open(env, {windowId: 'w', nodeId: 'trip', treeId: 'trip'});
  const s = env.session(), trip = named(s, 'Trip');
  assert.deepEqual(outline(s, trip), ['a', {Hotels: ['b', {Later: []}]}, 'c']);
  assert.deepEqual([trip.type, trip.icon, trip.color, trip.nameFontWeight, trip.nameFontStyle], ['tree', {type: 'unicode', value: '🌳'}, '#112233', 'bold', 'italic']);
  assert.deepEqual(outline(s, inbox(s)), ['x'], 'the page that waited in Dynamic moved into the Tree');
  assert.deepEqual([result.count, result.open.length, result.moved, result.already], [3, 2, 1, 1]);
  assert.equal(env.created.length, 0, 'opening is left to the paced opener');
  let r;
  do { ({result: r} = await env.svc.command({type: 'OPEN_NEXT_NOT_OPEN', confirmed: true, tabIds: result.open})); } while (r.remaining);
  assert.deepEqual(env.created.map(c => c.url), [url('b'), url('c')]);
  assert.ok(env.created.every(c => c.active === false));
  assert.equal((await env.svc.state()).session.activeTabs.length, 4, 'no duplicates');
});

test('synced Add moves live tabs out of other Trees and nested folders, preserving unrelated tabs', async () => {
  const env = browser(['x', 'a', 'b']);
  await saved(env);
  const before = env.session();
  const result = await open(env, {nodeId: 'trip'});
  const s = env.session();
  assert.deepEqual(outline(s, named(s, 'Work')), [{Sub: []}]);
  assert.deepEqual(outline(s, inbox(s)), ['x']);
  assert.deepEqual(outline(s, named(s, 'Trip')), ['a', {Hotels: ['b', {Later: []}]}, 'c']);
  assert.deepEqual([result.moved, result.already, result.open.length], [2, 2, 1]);
  assert.ok(before.activeTabs.every(t => s.activeTabs.some(row => row.id === t.id)));
  await env.svc.command({type: 'OPEN_NEXT_NOT_OPEN', confirmed: true, tabIds: result.open});
  assert.deepEqual(env.created.map(c => c.url), [url('c')]);
  const again = await open(env, {nodeId: 'trip'});
  assert.deepEqual([again.created, again.open, again.moved, again.already], [[], [], 0, 3]);
  assert.deepEqual(env.session().folders, s.folders);
  assert.deepEqual(outline(env.session(), named(s, 'Trip')), outline(s, named(s, 'Trip')));
  assert.deepEqual(env.removed, []);
});

test('one match per URL occurrence across synced windows, including repeated paths', async () => {
  const env = browser(['a', 'b', 'c', 'd']);
  await env.svc.state();
  const source = device();
  source.windows.push({id: 'second', order: 1, trees: [
    {kind: 'tree', id: 'other', name: 'Trip', children: [
      {kind: 'folder', id: 'nested', name: 'Hotels', children: [{...tab('a'), id: 'second-a'}]}]}]});
  const result = await open(env, {device: source});
  assert.deepEqual([result.already, result.open.length], [4, 1]);
  assert.deepEqual(outline(env.session(), named(env.session(), 'Trip')), ['a', {Hotels: ['b', {Later: []}, 'a']}, 'c']);
  const again = await open(env, {device: source});
  assert.deepEqual(again.open, result.open);
  assert.deepEqual(again.created, []);
  assert.equal(env.session().activeTabs.length, 5);
});

test('a folder goes where the user chose, with its subfolders, and is refused without a place', async () => {
  const env = browser(['x']);
  await env.svc.state();
  const {result: {folderId}} = await env.svc.command({type: 'CREATE_FOLDER', name: 'Mine', parentId: null});
  await assert.rejects(open(env, {nodeId: 'hotels'}), /Choose where/);
  await open(env, {nodeId: 'hotels', folderId});
  assert.deepEqual(outline(env.session(), named(env.session(), 'Mine')), [{Hotels: ['b', {Later: []}]}]);
  await open(env, {nodeId: 'hotels', folderId: env.session().inboxId});
  assert.deepEqual(outline(env.session(), inbox(env.session())), ['x', {Hotels: ['b', {Later: []}]}]);
});

test('a tab goes to Dynamic; when it is already open there, nothing is added', async () => {
  const env = browser(['x']);
  await env.svc.state();
  const first = await open(env, {nodeId: 'tab-b'});
  assert.deepEqual(outline(env.session(), inbox(env.session())), ['x', 'b']);
  assert.equal(first.open.length, 1);
  await env.svc.command({type: 'OPEN_NEXT_NOT_OPEN', confirmed: true, tabIds: first.open});
  const again = await open(env, {nodeId: 'tab-b'});
  assert.deepEqual([again.open.length, again.already], [0, 1]);
  assert.equal(env.session().activeTabs.length, 2);
});

test('a whole device: all Trees, and its Dynamic becomes a Tree with the name of the device', async () => {
  const env = browser(['x']);
  await env.svc.state();
  await open(env, {});
  const s = env.session();
  assert.deepEqual(s.folders.filter(f => f.parentId === null).sort((a, b) => a.order - b.order).map(f => f.name), ['Inbox', 'Office PC', 'Trip']);
  assert.deepEqual(outline(s, named(s, 'Office PC')), ['d']);
});

/** Saves a session with Dynamic [x], Work [a, {Sub: [b]}] and returns its id. */
async function saved(env) {
  const {session} = await env.svc.state(), id = name => session.activeTabs.find(t => t.url === url(name)).id;
  const work = (await env.svc.command({type: 'CREATE_FOLDER', name: 'Work', parentId: null})).result.folderId;
  const sub = (await env.svc.command({type: 'CREATE_FOLDER', name: 'Sub', parentId: work})).result.folderId;
  await env.svc.command({type: 'MOVE_TABS', tabIds: [id('a')], folderId: work});
  await env.svc.command({type: 'MOVE_TABS', tabIds: [id('b')], folderId: sub});
  await env.svc.sessionFiles({type: 'SAVE', name: 'Monday'});
  return (await env.svc.sessionFiles({type: 'LIST'})).entries[0].id;
}

test('a saved session can be looked into, and ticked parts open by the same rules', async () => {
  const env = browser(['x', 'a', 'b']), id = await saved(env), before = structuredClone(env.session());
  const contents = await env.svc.sessionFiles({type: 'CONTENTS', id});
  assert.equal(contents.name, 'Monday');
  const [dynamic, work] = contents.windows[0].trees, sub = work.children.find(c => c.kind === 'folder');
  assert.deepEqual([dynamic.isDefault, work.name, sub.children.length], [true, 'Work', 1]);
  assert.deepEqual(env.session(), before, 'looking changes nothing');
  await assert.rejects(env.svc.sessionFiles({type: 'OPEN_PARTS', id, ids: []}), /Choose what/);
  // Work without its folder Sub: an unticked part stays out.
  const [a] = work.children.filter(c => c.kind === 'tab');
  await env.svc.sessionFiles({type: 'OPEN_PARTS', id, ids: [work.id, a.id]});
  const copies = env.session().folders.filter(f => f.name === 'Work');
  assert.equal(copies.length, 2);
  assert.deepEqual(outline(env.session(), copies.find(f => f.id !== work.id)), ['a']);
  // Dynamic becomes a Tree named after the session; a folder by itself needs a place.
  await env.svc.sessionFiles({type: 'OPEN_PARTS', id, ids: [dynamic.id, dynamic.children[0].id]});
  assert.deepEqual(outline(env.session(), named(env.session(), 'Monday')), ['x']);
  await assert.rejects(env.svc.sessionFiles({type: 'OPEN_PARTS', id, ids: [sub.id]}), /Choose where/);
});

test('Restore closes every open tab, recreates the session and opens only its active tab; the old session is saved first', async () => {
  const env = browser(['x', 'a', 'b']);
  env.active = 2; // a was in front when the session was saved
  const id = await saved(env), original = structuredClone(env.session());
  env.tabs = [...env.tabs, nativeTab(4, 'new')];
  await env.svc.state();
  const preview = await env.svc.sessionFiles({type: 'PREVIEW_RESTORE', id});
  assert.deepEqual([preview.closing, preview.count], [4, 3]);
  const op = {type: 'RESTORE', id, token: preview.token, confirmed: true};
  await assert.rejects(env.svc.sessionFiles({...op, confirmed: false}), /Try Restore again/);
  env.failSave = true;
  await assert.rejects(env.svc.sessionFiles(op));
  assert.deepEqual([env.removed, env.created], [[], []], 'nothing closes when the current session cannot be saved');
  env.failSave = false;
  const result = await env.svc.sessionFiles(op);
  assert.equal(result.remaining, 0);
  assert.deepEqual(env.removed, [1, 2, 3, 4]);
  assert.deepEqual(env.created.map(c => c.url), [url('a')]);
  const state = await env.svc.state();
  assert.deepEqual(state.session.folders, original.folders);
  assert.deepEqual(state.session.activeTabs.map(t => t.id).sort(), original.activeTabs.map(t => t.id).sort());
  const entries = (await env.svc.sessionFiles({type: 'LIST'})).entries;
  assert.deepEqual(entries.map(e => Boolean(e.automatic)).sort(), [false, true]);
});

test('Restore leaves a tab open that now shows an Arbora page', async () => {
  const env = browser(['x', 'a', 'b']), id = await saved(env);
  Object.assign(env.tabs[0], {url: 'chrome-extension://synthetic-ext/dashboard.html'});
  const {token, closing} = await env.svc.sessionFiles({type: 'PREVIEW_RESTORE', id});
  assert.equal(closing, 2);
  await env.svc.sessionFiles({type: 'RESTORE', id, token, confirmed: true});
  assert.deepEqual(env.removed, [2, 3]);
});

test('Restore is refused when the open tabs changed after the question', async () => {
  const env = browser(['x', 'a', 'b']), id = await saved(env);
  const {token} = await env.svc.sessionFiles({type: 'PREVIEW_RESTORE', id});
  env.tabs = env.tabs.filter(t => t.id !== 3);
  await assert.rejects(env.svc.sessionFiles({type: 'RESTORE', id, token, confirmed: true}));
  assert.deepEqual(env.removed, []);
});

const video = 'https://www.youtube.com/watch?v=test';
test('YouTube detection uses the hostname, including short and privacy-enhanced URLs', () => {
  for (const host of ['youtube.com', 'M.YouTube.com', 'music.youtube.com.', 'youtu.be', 'www.youtube-nocookie.com']) {
    assert.ok(Runtime.isYouTubePage('https://' + host + '/test'));
  }
  for (const url of [null, 'https://notyoutube.com/', 'https://youtube.com.example.org/', 'https://example.org/?next=youtu.be']) {
    assert.equal(Runtime.isYouTubePage(url), false);
  }
});

test('a synced Tree saves YouTube without queuing it, but a direct tap can open it', async () => {
  const env = browser(['x']), source = device();
  await env.svc.state();
  source.windows[0].trees[1].children[0].url = video;
  const group = await open(env, {device:source, nodeId:'trip'});
  const id = env.session().activeTabs.find(t => t.url === video).id;
  assert.equal(group.open.length, 2);
  assert.ok(!group.open.includes(id));
  assert.equal(group.manual, 0);
  const single = await open(env, {device:source, nodeId:'tab-a'});
  assert.equal(single.open.length, 1);
  assert.equal(env.session().activeTabs.find(t => t.id === single.open[0]).url, video);
});

test('local restore skips an active YouTube tab and batch commands never start playback', async () => {
  const env = browser(['a', 'b']);
  env.tabs[0].url = video;
  await env.svc.state();
  await env.svc.sessionFiles({type:'SAVE', name:'YouTube'});
  const id = (await env.svc.sessionFiles({type:'LIST'})).entries[0].id;
  const {token} = await env.svc.sessionFiles({type:'PREVIEW_RESTORE', id});
  await env.svc.sessionFiles({type:'RESTORE', id, token, confirmed:true});
  assert.deepEqual(env.created.map(t => t.url), [url('b')]);
  const tabId = env.session().activeTabs.find(t => t.url === video).id;
  for (const op of [{type:'OPEN_ALL_NOT_OPEN'}, {type:'OPEN_NEXT_NOT_OPEN'}, {type:'OPEN_NEXT_NOT_OPEN', treeOrder:true, tabIds:[tabId]}]) {
    const {result} = await env.svc.command({...op, confirmed:true});
    assert.ok(!result.opened);
    assert.equal(result.remaining, 0);
  }
  await env.svc.command({type:'OPEN_IN_BROWSER', tabId, confirmed:true});
  assert.deepEqual(env.created.map(t => t.url), [url('b'),video]);
});

test('synced restore chooses a non-video tab even if YouTube was active', async () => {
  const env = browser(['x']), source = device();
  await env.svc.state();
  source.windows[0].trees[0].children[0].url = video;
  source.windows[0].active = 'tab-d';
  const op = {mode:'add', device:source};
  const {token} = await env.svc.syncRestore({...op, type:'preview'});
  await env.svc.syncRestore({...op, type:'apply', token});
  assert.ok(env.session().activeTabs.some(t => t.url === video));
  assert.deepEqual(env.created.map(t => t.url), [url('a')]);
});
