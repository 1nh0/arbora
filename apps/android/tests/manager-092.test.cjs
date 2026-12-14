'use strict';
/* Android 0.9.2: reader tabs (custom-tab windows) stay out of the Tree, a rebuilt main window relinks instead
 * of adding copies, dead links are dropped so Open works again, the one-time repair after an update, and the
 * log files written to "Arbora logs/" in the sync folder. Synthetic tabs only. */
const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto').webcrypto;
const root = path.resolve(__dirname, '..');
const SCRIPTS = ['debug-log.js', 'tab-journal.js', 'arbora-session-core.global.js', 'manager-session-model.js', 'manager-session-runtime.js',
  'manager-session-store.js', 'manager-session-service.js', 'manager-background.js'];
const sources = SCRIPTS.map(file => [file, fs.readFileSync(path.join(root, file), 'utf8')]);
const KEY = 'arboraAndroidSessionV1';
const flush = () => new Promise(r => setImmediate(r));
const settle = async () => { for (let n = 0; n < 300; n++) await flush(); };
const event = () => { const handlers = []; return {addListener(fn) { handlers.push(fn); }, fire(...a) { return handlers.map(fn => fn(...a)); }}; };

function harness(initial = {}, session = {}, tabsInit) {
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
  const context = vm.createContext({crypto, URL, TextEncoder, atob, btoa, setTimeout, clearTimeout, console, self: {addEventListener() {}}});
  const own = vm.runInContext('v=>v===undefined?undefined:JSON.parse(JSON.stringify(v))', context);
  const chrome = {
    runtime: {id: 'x', getURL: p => 'chrome-extension://x/' + p, getManifest: () => ({version: '0.9.2'}),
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
  return {ev, saved, session, windows, send, creates, journal: () => context.ArboraTabJournal, debug: () => context.ArboraDebug,
    setTabs(next) { tabs = next; }, get tabs() { return tabs; }};
}
const command = (h, cmd) => h.send('COMMAND', {command: cmd});
const journalEvents = async h => (await h.journal().read()).map(e => e.ev);

test('A: a reader tab (custom-tab window) never enters the Tree; "Open in Vivaldi" (attached to the main window) adds it', async () => {
  const h = harness();
  assert.equal((await h.send('STATE')).data.session.activeTabs.length, 3);
  h.windows.set(9, 'custom-tab');
  h.ev.winCreated.fire({id: 9, type: 'custom-tab'});
  const reader = {id: 40, windowId: 9, groupId: -1, index: 0, title: 'Article', url: 'https://news.example.test/a'};
  h.setTabs([...h.tabs, reader]);
  h.ev.onCreated.fire(reader);
  h.ev.onUpdated.fire(40, {url: reader.url}, reader);
  await settle();
  let state = (await h.send('STATE')).data;
  assert.equal(state.session.activeTabs.length, 3, 'the reader tab is not adopted');
  assert.ok((await journalEvents(h)).includes('tree-skip-reader'));
  // Open in Vivaldi: same tab ID, now in the main window.
  h.setTabs(h.tabs.map(t => t.id === 40 ? {...t, windowId: 1, index: 3} : t));
  h.ev.onAttached.fire(40, {newWindowId: 1, newPosition: 3});
  await settle();
  state = (await h.send('STATE')).data;
  assert.equal(state.session.activeTabs.length, 4);
  assert.equal(state.session.activeTabs.find(t => t.url === reader.url)?.folderId, state.session.inboxId, 'it joins Dynamic');
});

test('B: a rebuilt main window relinks every tab by address and title instead of adding copies', async () => {
  const h = harness();
  const before = (await h.send('STATE')).data.session;
  const ids = before.activeTabs.map(t => t.id).sort();
  // Vivaldi removes the window and recreates it with the same tabs under new IDs (no browser restart).
  h.ev.winRemoved.fire(1);
  h.windows.set(2, 'normal');
  h.ev.winCreated.fire({id: 2, type: 'normal'});
  const rebuilt = h.tabs.map((t, i) => ({...t, id: 60 + i, windowId: 2}));
  h.setTabs(rebuilt);
  for (const t of rebuilt) h.ev.onCreated.fire(t);
  await settle();
  const state = (await h.send('STATE')).data;
  assert.deepEqual(state.session.activeTabs.map(t => t.id).sort(), ids, 'same records, no copies');
  assert.deepEqual(Object.values(state.links), ['linked', 'linked', 'linked']);
  assert.ok((await journalEvents(h)).includes('tree-rescope'));
});

test('C: a dead link no longer blocks Open, and is dropped on refresh', async () => {
  const h = harness();
  const s = (await h.send('STATE')).data.session;
  const gamma = s.activeTabs.find(t => t.title === 'Gamma');
  h.setTabs(h.tabs.filter(t => t.id !== 19)); // gone, without any event
  const state = (await h.send('STATE')).data;
  assert.equal(state.links[gamma.id], 'unlinked');
  assert.equal(state.session.activeTabs.length, 3, 'the record is kept');
  const opened = await command(h, {type: 'OPEN_IN_BROWSER', tabId: gamma.id, confirmed: true});
  assert.equal(opened.ok, true, opened.error);
  assert.equal(h.creates.length, 1);
});

test('D: the one-time repair after an update moves live tabs back to their Tree records and removes the Dynamic copies', async () => {
  let h = harness();
  const s = (await h.send('STATE')).data.session;
  const created = await command(h, {type: 'CREATE_FOLDER', name: 'S25', parentId: null});
  const folderId = created.data.result.folderId;
  await command(h, {type: 'MOVE_TABS', tabIds: s.activeTabs.map(t => t.id), folderId});
  // The pre-0.9.2 bug: the window is rebuilt without any window event; the new tab IDs are added again as copies.
  const rebuilt = h.tabs.map((t, i) => ({...t, id: 70 + i}));
  h.setTabs(rebuilt);
  for (const t of rebuilt) h.ev.onCreated.fire(t);
  await settle();
  let state = (await h.send('STATE')).data;
  assert.equal(state.session.activeTabs.length, 6, 'copies were added (the bug)');
  // Update from 0.9.1: the worker restarts with the pending repair flag.
  h.ev.onInstalled.fire({reason: 'update', previousVersion: '0.9.1'});
  await settle();
  assert.equal(h.saved.arboraAndroidRepair092V1?.pending, true);
  h = harness(h.saved, h.session, h.tabs);
  state = (await h.send('STATE')).data;
  assert.equal(state.session.activeTabs.length, 3, 'copies removed');
  assert.ok(state.session.activeTabs.every(t => t.folderId === folderId), 'every record is back in S25');
  assert.deepEqual(Object.values(state.links), ['linked', 'linked', 'linked']);
  assert.equal(h.saved.arboraAndroidRepair092V1.moved, 3);
  assert.equal(h.saved.arboraAndroidRepair092V1.pending, undefined, 'runs once');
  assert.equal(state.session.closedTabs.length, 0);
});

test('a new install never runs the repair', async () => {
  const h = harness();
  h.ev.onInstalled.fire({reason: 'install'});
  await settle();
  await h.send('STATE');
  assert.equal(h.saved.arboraAndroidRepair092V1, undefined);
});

test('problem checks log a new duplicate once, and Diagnostics off stops all logging', async () => {
  const dup = [{id: 17, windowId: 1, groupId: -1, index: 0, title: 'Alpha', url: 'https://a.example.test/'}];
  const h = harness({}, {}, dup);
  await h.send('STATE');
  const extra = {id: 18, windowId: 1, groupId: -1, index: 1, title: 'Alpha', url: 'https://a.example.test/'};
  h.setTabs([...h.tabs, extra]);
  h.ev.onCreated.fire(extra);
  await settle();
  await h.send('STATE');
  await settle();
  const problems = (await h.journal().read()).filter(e => e.ev === 'problem');
  assert.equal(problems.length, 1);
  assert.equal(problems[0].type, 'duplicate');
  await h.send('STATE');
  await settle();
  assert.equal((await h.journal().read()).filter(e => e.ev === 'problem').length, 1, 'logged once');
  h.saved.arboraAndroidDiagnosticsOnV1 = false;
  h.ev.onChanged.fire({arboraAndroidDiagnosticsOnV1: {newValue: false}}, 'local');
  const before = (await h.journal().read()).length + (await h.debug().read()).length;
  h.ev.onActivated.fire({tabId: 17, windowId: 1});
  await h.send('STATE');
  await settle();
  assert.equal((await h.journal().read()).length + (await h.debug().read()).length, before);
});

test('log files: full files go to "Arbora logs" in the sync folder, named by kind, phone and time; old files are deleted', async () => {
  const files = new Map([['debug-d4f2-2026-10-01-101010-w.jsonl', 'old\n'], ['notes.txt', 'keep']]);
  const folder = {
    async getFileHandle(name, options) { if (!options?.create && !files.has(name)) throw Object.assign(new Error('Missing fixture file'), {name:'NotFoundError'}); return {async createWritable() { let text = ''; return {async write(t) { text += t; }, async close() { files.set(name, text); }}; }}; },
    async *entries() { for (const name of [...files.keys()]) yield [name, {kind: 'file', async getFile() { return {text: async () => files.get(name)}; }}]; },
    async removeEntry(name) { files.delete(name); }};
  const directory = {async queryPermission() { return 'granted'; }, async getDirectoryHandle(name) { assert.equal(name, 'Arbora logs'); return folder; }};
  const h = harness();
  const ctx = h.debug();
  // The worker finds the folder through the Sync store (installed in the worker's realm).
  const store = {indexedDbStore: () => ({connection: async () => ({location: {directory}}), device: async () => ({deviceId: 'd4f2'})})};
  ctx.log.constructor('return this')().ArboraSyncStore = store;
  for (let i = 0; i < 650; i++) ctx.log('step', {i});
  await settle();
  await ctx.drain();
  await settle();
  const written = [...files.keys()].filter(n => /^debug-d4f2-\d{4}-\d{2}-\d{2}-\d{6}-\d{3}-w\.jsonl$/.test(n));
  assert.equal(written.length, 2, 'two full files of 300');
  assert.equal(files.get(written[0]).trim().split('\n').length, 300);
  assert.ok(!files.has('debug-d4f2-2026-10-01-101010-w.jsonl'), 'a file older than 30 days is deleted');
  assert.ok(files.has('notes.txt'), 'other files are never touched');
  assert.equal((await ctx.counts()).heldFiles, 0);
  // A name that already exists is never overwritten.
  files.set('debug-d4f2-2030-01-01-000000-000-w.jsonl', 'taken\n');
  for (let i = 0; i < 300; i++) ctx.log('again', {i});
  await settle(); await ctx.drain(); await settle();
  assert.equal(files.get('debug-d4f2-2030-01-01-000000-000-w.jsonl'), 'taken\n');
});
