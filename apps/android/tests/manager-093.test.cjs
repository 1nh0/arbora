'use strict';
/* Android 0.9.3 (issue #325): new tabs go under the page they came from (opener, else the tab activated just
 * before when the new tab sits right after it), New Tab in Arbora's menus with the Background/Active setting,
 * folder favicons without favIconUrl, and the placement/move log lines. Synthetic tabs only. */
const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto').webcrypto;
const root = path.resolve(__dirname, '..');
const Runtime = require(path.join(root, 'manager-session-runtime.js'));
// Two different 1x1 PNGs: a page's own icon, and the cache's generic globe.
const PAGE_ICON = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
const GENERIC = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';
const SCRIPTS = ['debug-log.js', 'tab-journal.js', 'arbora-session-core.global.js', 'manager-session-model.js', 'manager-session-runtime.js',
  'manager-session-store.js', 'manager-session-service.js', 'manager-background.js'];
const sources = SCRIPTS.map(file => [file, fs.readFileSync(path.join(root, file), 'utf8')]);
const KEY = 'arboraAndroidSessionV1';
const flush = () => new Promise(r => setImmediate(r));
const settle = async () => { for (let n = 0; n < 300; n++) await flush(); };
const event = () => { const handlers = []; return {addListener(fn) { handlers.push(fn); }, fire(...a) { return handlers.map(fn => fn(...a)); }}; };

function harness(initial = {}, session = {}, tabsInit, icons = null) {
  const saved = structuredClone(initial);
  const ev = {};
  for (const name of ['onInstalled', 'onStartup', 'onChanged', 'onClicked', 'onMessage', 'onRemoved', 'onCreated', 'onUpdated', 'onReplaced',
    'onAttached', 'onDetached', 'onActivated', 'winCreated', 'winRemoved', 'winFocus', 'onAlarm']) ev[name] = event();
  const windows = new Map([[1, 'normal']]);
  let tabs = tabsInit || [
    {id: 17, windowId: 1, groupId: -1, index: 0, title: 'Alpha', url: 'https://a.example.test/'},
    {id: 18, windowId: 1, groupId: -1, index: 1, title: 'Beta', url: 'https://b.example.test/'},
    {id: 19, windowId: 1, groupId: -1, index: 2, title: 'Gamma', url: 'https://c.example.test/'}];
  const creates = [];
  const fetched = [];
  // The browser's favicon cache (/_favicon/?pageUrl=…): a page's icon, or the generic globe for an unknown page.
  async function fetch(url) {
    const page = new URL(String(url)).searchParams.get('pageUrl');
    fetched.push(page);
    const data = (icons && icons[page]) || GENERIC;
    const bytes = Buffer.from(data, 'base64');
    return {ok: true, status: 200, headers: {get: () => 'image/png'}, arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.length)};
  }
  const context = vm.createContext({crypto, URL, TextEncoder, atob, btoa, setTimeout, clearTimeout, console, fetch, self: {addEventListener() {}}});
  const own = vm.runInContext('v=>v===undefined?undefined:JSON.parse(JSON.stringify(v))', context);
  const chrome = {
    runtime: {id: 'x', getURL: p => 'chrome-extension://x/' + p, getManifest: () => ({version: '0.9.3'}),
      onInstalled: ev.onInstalled, onStartup: ev.onStartup, onMessage: ev.onMessage},
    storage: {local: {
      async get(keys) { const out = {}; for (const k of typeof keys === 'string' ? [keys] : keys) out[k] = own(saved[k]); return out; },
      async set(data) { Object.assign(saved, structuredClone(data)); ev.onChanged.fire(Object.fromEntries(Object.keys(data).map(k => [k, {newValue: data[k]}])), 'local'); }},
    session: {async get(k) { return {[k]: session[k]}; }, async set(d) { Object.assign(session, d); }}, onChanged: ev.onChanged},
    action: {onClicked: ev.onClicked, async setPopup() {}, async getPopup() { return ''; }},
    alarms: {onAlarm: ev.onAlarm, async get() { return null; }, async create() {}, async clear() {}},
    windows: {onCreated: ev.winCreated, onRemoved: ev.winRemoved, onFocusChanged: ev.winFocus, async update() {},
      async get(id) { if (!windows.has(id)) throw Error('No window with id: ' + id); return {id, type: windows.get(id), state: 'maximized'}; }},
    tabs: {onRemoved: ev.onRemoved, onCreated: ev.onCreated, onUpdated: ev.onUpdated, onReplaced: ev.onReplaced, onAttached: ev.onAttached,
      onDetached: ev.onDetached, onActivated: ev.onActivated,
      async get(id) { const t = tabs.find(x => x.id === id); if (!t) throw Error('No tab with id: ' + id); return {...t}; },
      async query(q) { return q.url ? tabs.filter(t => t.url === q.url).map(t => ({...t})) : tabs.map(t => ({...t})); },
      async create(values) { const tab = {id: 500 + creates.length, windowId: 1, index: tabs.length, groupId: -1, title: '', ...values}; creates.push(values); tabs.push(tab); return tab; },
      async update(id, v) { return {id, ...v}; }, async remove() {}},
    tabGroups: {async query() { return []; }}
  };
  context.chrome = chrome;
  for (const [filename, source] of sources) vm.runInContext(source, context, {filename});
  async function send(action, options = {}) {
    const reply = await new Promise(resolve => ev.onMessage.fire({channel: 'TabTreeManagerV1', action, ...options}, {id: 'x', url: 'chrome-extension://x/dashboard.html'}, resolve));
    return JSON.parse(JSON.stringify(reply));
  }
  return {ev, saved, session, windows, send, creates, fetched, nativeTabs: chrome.tabs,
    journal: () => context.ArboraTabJournal, debug: () => context.ArboraDebug,
    setTabs(next) { tabs = next; }, get tabs() { return tabs; }};
}
const command = (h, cmd) => h.send('COMMAND', {command: cmd});
const lines = async (h, ev) => (await h.journal().read()).filter(e => e.ev === ev);
const byTitle = (s, title) => s.activeTabs.find(t => t.title === title);
const folderTabs = (s, folderId) => s.activeTabs.filter(t => t.folderId === folderId).sort((a, b) => a.order - b.order).map(t => t.title);

/** A Tree "S25" with folder "Recipes" holding Beta (tab 18); Alpha and Gamma stay in Dynamic. */
async function setup(h) {
  let s = (await h.send('STATE')).data.session;
  const tree = (await command(h, {type: 'CREATE_FOLDER', name: 'S25', parentId: null})).data.result.folderId;
  const folderId = (await command(h, {type: 'CREATE_FOLDER', name: 'Recipes', parentId: tree})).data.result.folderId;
  await command(h, {type: 'MOVE_TABS', folderId, tabIds: [byTitle(s, 'Beta').id]});
  s = (await h.send('STATE')).data.session;
  return {s, tree, folderId};
}
/** Long-press › Open in new tab on `parentId`: Vivaldi activates the page, creates the tab (no opener) loading, then loads it. */
async function longPress(h, parentId, tab) {
  h.ev.onActivated.fire({tabId: parentId, windowId: 1});
  await settle();
  const loading = {groupId: -1, windowId: 1, title: '', url: '', pendingUrl: tab.url, ...tab};
  h.setTabs([...h.tabs.map(t => t.index >= tab.index ? {...t, index: t.index + 1} : t), loading]);
  h.ev.onCreated.fire(loading);
  h.ev.onActivated.fire({tabId: tab.id, windowId: 1}); // "Open in new tab" switches to it right away
  await settle();
  const loaded = {...loading, url: tab.url, pendingUrl: undefined, title: tab.title};
  h.setTabs(h.tabs.map(t => t.id === tab.id ? loaded : t));
  h.ev.onUpdated.fire(tab.id, {url: tab.url}, loaded);
  await settle();
  return (await h.send('STATE')).data.session;
}

test('runtime placementFor: opener first, then the previous tab only when the new tab sits right after it', () => {
  const rt = {...Runtime.empty(), bindings: [[17, 'uuid-a'], [18, 'uuid-b']]};
  const tab = {id: 40, windowId: 1, index: 2};
  assert.deepEqual(Runtime.placementFor(rt, {...tab, openerTabId: 17}, null),
    {tab: 40, newIndex: 2, rule: 'opener', parent: 'uuid-a', parentTab: 17});
  assert.equal(Runtime.placementFor(rt, {...tab, openerTabId: 99}, null).why, 'opener-not-in-tree');
  assert.equal(Runtime.placementFor(rt, tab, {id: 18, windowId: 1, index: 1}).rule, 'previous-active');
  assert.equal(Runtime.placementFor(rt, tab, {id: 18, windowId: 1, index: 1}).parent, 'uuid-b');
  assert.equal(Runtime.placementFor(rt, tab, {id: 18, windowId: 1, index: 0}).why, 'index-not-adjacent');
  assert.equal(Runtime.placementFor(rt, tab, {id: 18, windowId: 2, index: 1}).why, 'other-window');
  assert.equal(Runtime.placementFor(rt, tab, {id: 77, windowId: 1, index: 1}).why, 'previous-not-in-tree');
  assert.equal(Runtime.placementFor(rt, tab, {id: 18, missing: true}).why, 'previous-closed');
  assert.equal(Runtime.placementFor(rt, tab, null).why, 'no-previous-active');
  // Hints are kept (at most 64) and validated with the runtime.
  let r = rt;
  for (let i = 0; i < 70; i++) r = Runtime.notePlacement(r, {tab: 100 + i, rule: 'dynamic', why: 'x'});
  assert.equal(r.placeHints.length, 64);
  assert.equal(Runtime.isRuntime(r), true);
  assert.equal(Runtime.placementOf(Runtime.dropPlacements(r, [169]), 169), null);
  assert.equal(Runtime.isRuntime({...rt, placeHints: [{tab: 'x', rule: 'dynamic'}]}), false);
});

test('long-press › Open in new tab (no opener): the new tab goes directly under the page, in its folder', async () => {
  const h = harness();
  const {folderId} = await setup(h);
  const s = await longPress(h, 18, {id: 41, index: 2, title: 'Recipe', url: 'https://recipe.example.test/r'});
  assert.equal(byTitle(s, 'Recipe').folderId, folderId, 'in the page’s folder, not Dynamic');
  assert.deepEqual(folderTabs(s, folderId), ['Beta', 'Recipe']);
  const place = (await lines(h, 'tree-place')).find(e => e.tab === 41);
  assert.equal(place.rule, 'previous-active');
  assert.equal(place.parentTab, 18);
  assert.equal(place.parentIndex, 1);
  assert.equal(place.newIndex, 2);
  assert.equal(place.into, 'S25 / Recipes');
  const created = (await lines(h, 'tab-created')).find(e => e.tab === 41);
  assert.equal(created.opener, null, 'the missing opener is written as null');
  assert.equal(created.group, -1, 'no stack is written as -1');
});

test('creation uses the preceding activation even when its tab lookup finishes late', async () => {
  const h = harness();
  const {folderId} = await setup(h);
  h.ev.onActivated.fire({tabId: 17, windowId: 1});
  await settle();

  const {promise, resolve} = Promise.withResolvers();
  const get = h.nativeTabs.get;
  h.nativeTabs.get = async id => id === 18 ? promise : get(id);
  h.ev.onActivated.fire({tabId: 18, windowId: 1});
  const child = {id: 41, windowId: 1, index: 2, title: 'Recipe', url: 'https://recipe.example.test/'};
  h.setTabs([...h.tabs.map(t => t.index >= child.index ? {...t, index: t.index + 1} : t), child]);
  h.ev.onCreated.fire(child);
  h.ev.onActivated.fire({tabId: child.id, windowId: 1});
  await flush();
  resolve(h.tabs.find(t => t.id === 18));
  await settle();

  const s = (await h.send('STATE')).data.session;
  assert.deepEqual(folderTabs(s, folderId), ['Beta', 'Recipe']);
  const place = (await lines(h, 'tree-place')).find(e => e.tab === child.id);
  assert.deepEqual([place.rule, place.parentTab], ['previous-active', 18]);
});

test('a second link from the same page goes directly under it too (newest closest), before older children', async () => {
  const h = harness();
  const {folderId} = await setup(h);
  await longPress(h, 18, {id: 41, index: 2, title: 'First', url: 'https://one.example.test/'});
  const s = await longPress(h, 18, {id: 42, index: 2, title: 'Second', url: 'https://two.example.test/'});
  assert.deepEqual(folderTabs(s, folderId), ['Beta', 'Second', 'First']);
});

test('opener given: the tab goes under the opener even when another tab was active', async () => {
  const h = harness();
  const {folderId} = await setup(h);
  h.ev.onActivated.fire({tabId: 17, windowId: 1});
  await settle();
  const tab = {id: 43, windowId: 1, groupId: -1, index: 3, openerTabId: 18, title: 'Child', url: 'https://child.example.test/'};
  h.setTabs([...h.tabs, tab]);
  h.ev.onCreated.fire(tab);
  await settle();
  const s = (await h.send('STATE')).data.session;
  assert.equal(byTitle(s, 'Child').folderId, folderId);
  assert.equal((await lines(h, 'tree-place'))[0].rule, 'opener');
});

test('a tab that does not sit right after the previous tab (e.g. from another app) goes to Dynamic, with the reason', async () => {
  const h = harness();
  await setup(h);
  h.ev.onActivated.fire({tabId: 18, windowId: 1});
  await settle();
  const tab = {id: 44, windowId: 1, groupId: -1, index: 3, title: 'Shared', url: 'https://shared.example.test/'};
  h.setTabs([...h.tabs, tab]);
  h.ev.onCreated.fire(tab);
  await settle();
  const s = (await h.send('STATE')).data.session;
  assert.equal(byTitle(s, 'Shared').folderId, s.inboxId);
  const [place] = await lines(h, 'tree-place');
  assert.deepEqual([place.rule, place.why, place.into], ['dynamic', 'index-not-adjacent', 'Dynamic']);
  // The counts the snapshot shows ("New tabs placed: …") come from the state's notices.
  assert.equal((await h.send('STATE')).data.notices.placement.dynamic, 1);
});

test('tabs adopted when the Tree starts are not placed by this rule and get no tree-place line', async () => {
  const h = harness();
  assert.equal((await h.send('STATE')).data.session.activeTabs.length, 3);
  assert.equal((await lines(h, 'tree-place')).length, 0);
  assert.deepEqual((await h.send('STATE')).data.notices.placement, {opener: 0, 'previous-active': 0, menu: 0, dynamic: 0});
});

test('New Tab from a tab menu opens in the background by default, directly under that tab', async () => {
  const h = harness();
  const {s: before, folderId} = await setup(h);
  const out = await command(h, {type: 'NEW_TAB', afterTabId: byTitle(before, 'Beta').id});
  assert.equal(out.ok, true, out.error);
  assert.equal(h.creates.length, 1);
  assert.equal(h.creates[0].active, false, 'Background is the default');
  const s = out.data.session;
  assert.equal(s.activeTabs.length, 4);
  assert.deepEqual(folderTabs(s, folderId).length, 2);
  assert.equal(folderTabs(s, folderId)[0], 'Beta');
  const added = s.activeTabs.find(t => t.folderId === folderId && t.title !== 'Beta');
  assert.equal(out.data.links[added.id], 'linked');
  const place = (await lines(h, 'tree-place')).at(-1);
  assert.deepEqual([place.rule, place.why, place.into], ['menu', 'under-tab', 'S25 / Recipes']);
  // Its onCreated arrives later: it is already linked, so it is neither placed again nor copied.
  const native = h.tabs.find(t => t.id === out.data.result.nativeId);
  h.ev.onCreated.fire(native);
  await settle();
  assert.equal((await h.send('STATE')).data.session.activeTabs.length, 4);
});

test('New Tab opens active when Settings › Behavior › New Tab opens is Active; from a folder menu it goes last', async () => {
  const h = harness({arboraAndroidNewTabOpensV1: 'active'});
  const {folderId, tree} = await setup(h);
  const out = await command(h, {type: 'NEW_TAB', folderId});
  assert.equal(out.ok, true, out.error);
  assert.equal(h.creates[0].active, true);
  const titles = folderTabs(out.data.session, folderId);
  assert.equal(titles[0], 'Beta', 'the new tab goes at the end of the folder');
  assert.equal(titles.length, 2);
  const fromTree = await command(h, {type: 'NEW_TAB', folderId: tree});
  assert.equal(fromTree.data.session.activeTabs.filter(t => t.folderId === tree).length, 1);
  assert.equal((await lines(h, 'tree-place')).at(-1).why, 'end-of-folder');
  assert.equal((await command(h, {type: 'NEW_TAB'})).ok, false, 'a place is required');
});

test('moves are logged with each tab, where it came from and where it went', async () => {
  const h = harness();
  const {s, folderId} = await setup(h);
  await command(h, {type: 'MOVE_TABS', folderId, tabIds: [byTitle(s, 'Alpha').id]});
  const move = (await lines(h, 'tree-move')).at(-1);
  assert.equal(move.to, 'S25 / Recipes');
  assert.deepEqual(JSON.parse(JSON.stringify(move.tabs.map(t => [t.from, t.tab]))), [['Dynamic', 17]]);
});

test('a bulk move logs every selected tab and source folder across journal entries', async () => {
  const tabs = Array.from({length: 55}, (_, index) => ({
    id: index + 1, windowId: 1, index, title: 'Tab ' + index, url: 'https://example.test/' + index
  }));
  const h = harness({}, {}, tabs);
  const initial = (await h.send('STATE')).data.session;
  const tabIds = initial.activeTabs.map(t => t.id);
  const createFolder = async name =>
    (await command(h, {type: 'CREATE_FOLDER', name, parentId: null})).data.result.folderId;
  const sourceFolder = await createFolder('Source');
  const destination = await createFolder('Destination');
  await command(h, {type: 'MOVE_TABS', folderId: sourceFolder, tabIds: tabIds.slice(50)});
  const result = await command(h, {type: 'MOVE_TABS', folderId: destination, tabIds});
  assert.equal(result.ok, true, result.error);

  const entries = (await lines(h, 'tree-move')).filter(e => e.to === 'Destination');
  assert.deepEqual(JSON.parse(JSON.stringify(entries.map(e => [e.part, e.parts, e.count]))),
    [[1, 2, 55], [2, 2, 55]]);
  assert.equal(entries[0].moveId, entries[1].moveId);
  const recorded = entries.flatMap(e => e.tabs.map(t => [t.uuid, t.tab, t.from]));
  assert.deepEqual(JSON.parse(JSON.stringify(recorded)),
    tabIds.map((id, i) => [id, tabs[i].id, i < 50 ? 'Dynamic' : 'Source']));
});

test('folder favicon follows without favIconUrl (Vivaldi on Android never sends it); the generic globe is not used', async () => {
  const h = harness({arboraFolderFavicons: true}, {}, undefined, {'https://b.example.test/': PAGE_ICON});
  const {folderId, s} = await setup(h);
  assert.equal((await command(h, {type: 'SET_FOLDER_ICON', folderId, mode: 'follow'})).ok, true);
  h.ev.onActivated.fire({tabId: 18, windowId: 1}); // Beta: no favIconUrl at all
  await settle();
  let state = (await h.send('STATE')).data.session;
  let folder = state.folders.find(f => f.id === folderId);
  assert.equal(folder.iconMode, 'follow');
  assert.equal(state.assets.find(a => a.id === folder.icon?.assetId)?.base64, PAGE_ICON, 'the page icon from the cache');
  // A page the cache has no icon for: the generic globe is ignored and the folder keeps its icon.
  await command(h, {type: 'MOVE_TABS', folderId, tabIds: [byTitle(s, 'Gamma').id]});
  h.ev.onActivated.fire({tabId: 19, windowId: 1});
  await settle();
  state = (await h.send('STATE')).data.session;
  folder = state.folders.find(f => f.id === folderId);
  assert.equal(state.assets.find(a => a.id === folder.icon?.assetId)?.base64, PAGE_ICON);
  const results = (await h.debug().read()).filter(e => e.ev === 'favicon-fetch').map(e => e.d.result);
  assert.ok(results.includes('ok') && results.includes('generic-icon'), JSON.stringify(results));
  assert.ok(!results.includes('tab-has-no-favicon'));
});

test('a finished page load (status complete) also makes the folder icon follow', async () => {
  const h = harness({arboraFolderFavicons: true}, {}, undefined, {'https://b.example.test/': PAGE_ICON});
  const {folderId} = await setup(h);
  await command(h, {type: 'SET_FOLDER_ICON', folderId, mode: 'follow'});
  const beta = {...h.tabs.find(t => t.id === 18), active: true};
  h.ev.onUpdated.fire(18, {status: 'complete'}, beta);
  await settle();
  const state = (await h.send('STATE')).data.session;
  const folder = state.folders.find(f => f.id === folderId);
  assert.equal(state.assets.find(a => a.id === folder.icon?.assetId)?.base64, PAGE_ICON);
});

test('Change Icon supports a Tree when folder settings are off', async () => {
  const h=harness();
  const {tree}=await setup(h);
  const out=await command(h,{type:'SET_FOLDER_ICON',folderId:tree,mode:'custom',emoji:'🌲'});
  assert.equal(out.ok,true,out.error);
  assert.equal(out.data.session.folders.find(f=>f.id===tree).icon.value,'🌲');
  assert.equal(out.data.session.folders.find(f=>f.id===tree).iconMode,undefined);
  assert.equal((await h.send('STATE')).data.session.folders.find(f=>f.id===tree).icon.value,'🌲');
});

test('Tree custom emoji saves independently of both folder preferences, rejects invalid input without changing the previous icon', async () => {
  const h=harness({arboraFolderFavicons:false,arboraCustomFolderIcons:false});
  const {tree}=await setup(h);
  for(const emoji of ['❤️','🌲','🏠',' 👩‍💻 ']) {
    const result=await command(h,{type:'SET_FOLDER_ICON',folderId:tree,mode:'custom',emoji});
    assert.equal(result.ok,true,result.error);
    assert.equal(result.data.session.folders.find(f=>f.id===tree).icon.value,emoji.trim());
    assert.equal(result.data.session.folders.find(f=>f.id===tree).iconMode,undefined);
  }
  for(const emoji of ['','🌲⭐','not an emoji','1']) {
    const result=await command(h,{type:'SET_FOLDER_ICON',folderId:tree,mode:'custom',emoji});
    assert.equal(result.ok,false);
    assert.equal((await h.send('STATE')).data.session.folders.find(f=>f.id===tree).icon.value,'👩‍💻');
  }
  await settle();
  const steps=(await h.debug().read()).filter(e=>e.ev==='folder-icon-save');
  assert.ok(steps.some(e=>e.d.targetType==='tree'&&e.d.result==='saved'));
  assert.ok(steps.some(e=>e.d.reason==='empty'));
  assert.ok(steps.some(e=>e.d.reason==='multiple-emoji'));
  assert.ok(!JSON.stringify(steps).includes('👩‍💻'),'no icon contents in diagnostics');
});
