'use strict';
/* Worker-level behaviour of the canonical Android session, with a fake browser.
 * Synthetic tabs only. Native tab movement/creation and group mutation are
 * trapped: the service may create a tab only on an explicit confirmed open and
 * may remove a native tab only on an explicit confirmed Close (issue #45 D1). */
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const {EXT, core, uuid, idSource} = require('./session-helpers.cjs');
const Model = require(path.join(EXT, 'manager-session-model.js')).create(core);
const Runtime = require(path.join(EXT, 'manager-session-runtime.js'));
const Store = require(path.join(EXT, 'manager-session-store.js'));
const Service = require(path.join(EXT, 'manager-session-service.js'));

const OWN = 'chrome-extension://synthetic-ext/';
const FOREIGN = {ttAndroidAcceptedV1: {secret: 'protected'}, ttAndroidAcceptedHistoryV1: [{s: 1}], ttAndroidObservedV1: {o: 1},
  ttAndroidPassiveV1: {p: 1}, ttAndroidSequenceV1: 77, ttAndroidManagerV1: {schemaVersion: 1, folders: [], bindings: [], revision: 2},
  ttAndroidSettingsV1: {schemaVersion: 1, launchMode: 'popup'}};
const nativeTab = (id, extra = {}) => ({id, windowId: 1, index: id, groupId: -1, url: `https://n${id}.example.test/`,
  title: `Synthetic ${id}`, pinned: false, incognito: false, ...extra});

/** One browser profile: storage persists across worker instances; scope persists until "restart". */
function browser({tabs = [], storage = structuredClone(FOREIGN)} = {}) {
  const env = {tabs, storage, scope: 'b5000000-0000-4000-8000-000000000001', calls: {create: [], update: [], remove: [], forbidden: []},
    failNextWrite: null, failWriteAfter: null};
  env.chrome = {
    storage: {local: {
      async get(key) { return {[key]: structuredClone(env.storage[key])}; },
      async set(values) {
        if (env.failWriteAfter !== null && --env.failWriteAfter === 0) env.failNextWrite = true;
        if (env.failNextWrite) { env.failNextWrite = null; throw Error('QUOTA_BYTES quota exceeded'); }
        Object.assign(env.storage, structuredClone(values));
      }}},
    tabs: {
      async create(props) { env.calls.create.push(props); const tab = nativeTab(9000 + env.calls.create.length, {url: props.url}); env.tabs.push(tab); return tab; },
      async update(id, props) { env.calls.update.push([id, props]); return {id}; },
      async get(id) { const tab = env.tabs.find(t => t.id === id); if (!tab) throw Error('No tab with id: ' + id); return {...tab}; },
      async remove(...ids) { for (const id of [].concat(...ids)) { env.calls.remove.push(id); env.tabs = env.tabs.filter(t => t.id !== id); } },
      async reload(id) { (env.calls.reload ??= []).push(id); const tab = env.tabs.find(t => t.id === id); if (!tab) throw Error('No tab with id: ' + id); tab.discarded = false; },
      move() { env.calls.forbidden.push('tabs.move'); throw Error('forbidden'); },
      group() { env.calls.forbidden.push('tabs.group'); throw Error('forbidden'); }
    }
  };
  env.newId = idSource(0x1000);          // one ID source per profile: no collisions across worker restarts
  env.clock = Date.parse('2026-11-13T00:00:00.000Z');
  const now = () => new Date(env.clock += 1000).toISOString();
  /** A fresh worker instance over the same persistent storage (MV3 worker restart). */
  env.worker = () => {
    const store = Store.create({storage: env.chrome.storage.local, core, model: Model, runtime: Runtime, newId: env.newId, now});
    return Service.create({chrome: env.chrome, core, model: Model, runtime: Runtime, store, extensionBase: OWN,
      browserScope: async () => env.scope,
      observe: async () => ({tabs: structuredClone(env.tabs), activeNativeTabId: env.activeNativeTabId, stacks: [], metadataAvailable: true, queriedTabs: env.tabs.length}),
      newId: env.newId, now});
  };
  env.restartBrowser = () => { env.scope = 'b5000000-0000-4000-8000-' + String(Number(env.scope.slice(-12)) + 1).padStart(12, '0'); };
  return env;
}
const inbox = state => state.session.activeTabs.filter(t => t.folderId === state.session.inboxId);

test('journal snapshots do not initialise or reconcile the saved Tree', async () => {
  const env = browser({tabs: [nativeTab(1)]});
  const svc = env.worker();
  assert.equal((await svc.state({readOnly: true})).session, null);
  assert.equal(env.storage[Store.KEY], undefined);
  await svc.state();
  const before = structuredClone(env.storage[Store.KEY]);
  env.tabs[0].url = 'https://changed.example.test/';
  assert.equal((await env.worker().state({readOnly: true})).session.activeTabs[0].url, before.session.activeTabs[0].url);
  assert.deepEqual(env.storage[Store.KEY], before);
});

test('failed reservation prevents native creation; failed binding save blocks duplicate adoption across worker restart', async () => {
  const env = browser({tabs: [nativeTab(1)]});
  const svc = env.worker();
  const id = (await svc.state()).session.activeTabs[0].id;
  await svc.onRemoved(1, {windowId: 1, isWindowClosing: false});
  env.tabs = [];
  await svc.command({type: 'REOPEN_TAB', tabId: id});
  env.failNextWrite = true;
  await assert.rejects(svc.command({type: 'OPEN_IN_BROWSER', tabId: id, confirmed: true}), /storage is full/i);
  assert.equal(env.calls.create.length, 0);
  env.failWriteAfter = 2;
  await assert.rejects(svc.command({type: 'OPEN_IN_BROWSER', tabId: id, confirmed: true}), /storage is full/i);
  assert.equal(env.calls.create.length, 1);
  await svc.onCreated(env.tabs[0]);
  assert.deepEqual((await svc.state()).session.activeTabs.map(t => t.id), [id]);
  assert.equal(env.storage.arboraAndroidSessionV1.runtime.pendingNativeOpen, true);
  assert.deepEqual((await env.worker().state()).session.activeTabs.map(t => t.id), [id]);
  assert.equal((await env.worker().state()).pendingNativeTabs, 1);
  await assert.rejects(svc.command({type: 'OPEN_IN_BROWSER', tabId: id, confirmed: true}), /needs review/);
});

test('uncertain browser create failure stays guarded even if a native tab appeared', async () => {
  const env = browser({tabs: [nativeTab(1)]});
  const svc = env.worker();
  const id = (await svc.state()).session.activeTabs[0].id;
  await svc.onRemoved(1, {windowId: 1, isWindowClosing: false});
  env.tabs = [];
  await svc.command({type: 'REOPEN_TAB', tabId: id});
  env.chrome.tabs.create = async props => {
    env.tabs.push(nativeTab(999, {url: props.url}));
    throw Error('synthetic browser failure after creation');
  };
  await assert.rejects(svc.command({type: 'OPEN_IN_BROWSER', tabId: id, confirmed: true}), /did not confirm/);
  await env.worker().onCreated(env.tabs[0]);
  const state = await env.worker().state();
  assert.deepEqual(state.session.activeTabs.map(t => t.id), [id]);
  assert.equal(state.notices.nativeOpenReviewRequired, true);
  assert.equal(state.pendingNativeTabs, 1);
});

test('confirmed Close closes exactly the linked native tab and archives the record (issue #45 D1)', async () => {
  const env = browser({tabs: [nativeTab(1), nativeTab(2)]});
  const svc = env.worker();
  const start = await svc.state();
  const [uuid1] = start.session.activeTabs.map(t => t.id);
  await assert.rejects(svc.command({type: 'CLOSE_TAB', tabId: uuid1}), /confirm/i, 'Close fires only after confirmation');
  assert.deepEqual(env.calls.remove, []);
  await assert.rejects(svc.command({type: 'CLOSE_TAB', tabId: uuid(0x999), confirmed: true}), /no verified current browser binding/i);
  assert.deepEqual(env.calls.remove, []);
  await assert.rejects(svc.command({type: 'CLOSE_TAB', tabId: uuid(0x555), confirmed: true}), /not found|no verified current browser binding/i);
  assert.deepEqual(env.calls.remove, [], 'a Close that cannot find its entry touches no browser tab');
  const closed = await svc.command({type: 'CLOSE_TAB', tabId: uuid1, confirmed: true});
  assert.deepEqual(env.calls.remove, [1], 'one native tab removed, never more');
  assert.equal(env.tabs.some(t => t.id === 1), false);
  assert.equal(closed.result.closed, true);
  const state = await svc.state();
  assert.deepEqual(state.session.closedTabs.map(t => t.id), [uuid1]);
  assert.equal(state.session.closedTabs[0].sourcePathEvidence, 'complete', 'the record keeps its full original path');
  assert.equal(env.storage.arboraAndroidSessionV1.runtime.bindings.some(([, u]) => u === uuid1), false, 'the binding is cleared');
  assert.equal(env.storage.arboraAndroidSessionV1.runtime.bindings.length, 1, 'the other tab stays bound');
  // An entry without a live binding cannot close any native tab.
  await assert.rejects(svc.command({type: 'CLOSE_TAB', tabId: uuid1, confirmed: true}), /closedTabs|verified|not found|Manager: /);
});

test('review: after confirmed close and native removal, reopen can open in browser', async () => {
  const env = browser({tabs: [nativeTab(1)]});
  const svc = env.worker();
  const id = (await svc.state()).session.activeTabs[0].id;
  await svc.command({type: 'CLOSE_TAB', tabId: id, confirmed: true});
  env.tabs = [];
  await svc.onRemoved(1, {windowId: 1, isWindowClosing: false});
  await svc.command({type: 'REOPEN_TAB', tabId: id});
  await svc.command({type: 'OPEN_IN_BROWSER', tabId: id, confirmed: true});
  assert.equal(env.calls.create.length, 1);
});

test('first launch adopts 51 observed tabs (12 stacks, Start Page, duplicates) into a real Inbox; foreign keys untouched', async () => {
  const tabs = Array.from({length: 50}, (_, i) => nativeTab(i + 1, {groupId: i < 48 ? i % 12 : -1,
    url: i % 10 === 0 ? 'https://dup.example.test/same' : `https://n${i + 1}.example.test/`}));
  tabs.push(nativeTab(51, {url: 'vivaldi://startpage/', title: 'Start Page'}));
  tabs.push(nativeTab(52, {url: OWN + 'dashboard.html'}), nativeTab(53, {incognito: true}));
  const env = browser({tabs});
  const state = await env.worker().state();
  assert.equal(state.store.status, 'ready');
  assert.equal(inbox(state).length, 51);
  assert.equal(new Set(state.session.activeTabs.map(t => t.id)).size, 51, 'duplicate URLs keep distinct UUIDs');
  assert.deepEqual(state.session.folders.map(f => f.type), ['inbox'], 'stacks are reference only, never imported');
  assert.ok(Object.values(state.links).every(v => v === 'linked'));
  assert.equal(JSON.stringify(state.session).includes('groupId'), false, 'no native fields in the portable session');
  for (const key of Object.keys(FOREIGN)) assert.deepEqual(env.storage[key], FOREIGN[key], `${key} untouched`);
  assert.deepEqual([env.calls.create, env.calls.forbidden, env.calls.remove], [[], [], []]);
  const again = await env.worker().state();
  assert.equal(again.session.activeTabs.length, 51, 'worker reload: same Tree, no duplicates');
  assert.equal(again.session.revision, state.session.revision, 'idle re-scan writes no revision');
});

test('incomplete 1-of-50 enumeration never closes or erases; later scans complete adoption', async () => {
  const all = Array.from({length: 50}, (_, i) => nativeTab(i + 1));
  const env = browser({tabs: all.slice(0, 1)});
  const svc = env.worker();
  assert.equal((await svc.state()).session.activeTabs.length, 1);
  env.tabs = all;
  assert.equal((await svc.state()).session.activeTabs.length, 50);
  env.tabs = all.slice(0, 1);
  const partial = await svc.state();
  assert.equal(partial.session.activeTabs.length, 50);
  assert.equal(partial.session.closedTabs.length, 0);
  assert.equal(Object.values(partial.links).filter(v => v === 'linked-not-observed').length, 49);
  assert.deepEqual(env.calls.remove, [], 'observation never removes a native tab');
});

test('browser restart: logical Tree kept, existing tabs recover folders, other tabs wait then join Inbox', async () => {
  const env = browser({tabs: [nativeTab(1), nativeTab(2)]});
  let svc = env.worker();
  const before = await svc.state();
  const work = (await svc.command({type: 'CREATE_FOLDER', name: 'Work', parentId: null})).session.folders[1].id;
  const moved = (await svc.command({type: 'MOVE_TABS', tabIds: [before.session.activeTabs[0].id], folderId: work})).session;
  env.restartBrowser();
  env.tabs = [nativeTab(101, {url: 'https://n1.example.test/', title: 'Synthetic 1'}), nativeTab(102)];
  svc = env.worker();
  const after = await svc.state();
  assert.deepEqual(after.session, moved, 'nothing adopted or removed');
  assert.equal(after.session.activeTabs.find(t => t.folderId === work).id, before.session.activeTabs[0].id, 'identity and folder kept');
  assert.equal(after.links[before.session.activeTabs[0].id], 'linked');
  assert.equal(after.links[before.session.activeTabs[1].id], 'unlinked');
  assert.deepEqual(after.onDevice, [], 'there is no On This Device list: tabs always live in a Tree');
  assert.equal(after.pendingNativeTabs, 1, 'inside the settle time the unmatched tab waits');
  assert.deepEqual((await svc.state()).session, after.session);
  env.clock += 60000;
  const settled = await svc.state();
  assert.equal(settled.session.activeTabs.length, 3);
  assert.equal(settled.session.activeTabs[2].folderId, settled.session.inboxId, 'the unmatched tab joins Inbox');
  assert.equal(settled.links[before.session.activeTabs[1].id], 'unlinked', 'the saved tab that did not reappear still shows not open');
});

test('after a restart settles, a newly created tab enters Inbox once its address is available', async () => {
  const env = browser({tabs: [nativeTab(1)]});
  await env.worker().state();
  env.restartBrowser();
  const svc = env.worker();
  await svc.state();
  // A creation replayed while Vivaldi restores tabs is not "new".
  env.tabs.push(nativeTab(300));
  await svc.onCreated(nativeTab(300));
  let state = await svc.state();
  assert.equal(state.session.activeTabs.length, 1);
  assert.equal(state.pendingNativeTabs, 1, 'the replayed tab waits through the settle time');
  // After the settle time the waiting tab joins Inbox; a real new tab gets nothing invented while it has no URL.
  env.clock += 60000;
  env.tabs.push(nativeTab(200, {url: ''}));
  await svc.onCreated(nativeTab(200, {url: ''}));
  assert.equal((await svc.state()).session.activeTabs.length, 2, 'the settled tab 300 joined; tab 200 has no URL yet');
  env.tabs[2] = nativeTab(200);
  await svc.onUpdated(200, {url: env.tabs[2].url}, env.tabs[2]);
  await svc.onUpdated(200, {title: 'Synthetic 200'}, env.tabs[2]);
  state = await svc.state();
  assert.equal(state.session.activeTabs.length, 3);
  assert.equal(state.session.activeTabs[2].folderId, state.session.inboxId);
  assert.equal(state.links[state.session.activeTabs[2].id], 'linked');
  assert.deepEqual(state.onDevice, [], 'nothing is left outside the Tree');
});

test('Open all opens each not-open saved tab once and links it', async () => {
  const env = browser({tabs: [nativeTab(1), nativeTab(2), nativeTab(3)]});
  await env.worker().state();
  env.restartBrowser();
  env.tabs = [nativeTab(11, {url: 'https://n1.example.test/', title: 'Synthetic 1'})];
  const svc = env.worker();
  const before = await svc.state();
  assert.equal(Object.values(before.links).filter(v => v === 'unlinked').length, 2);
  await assert.rejects(svc.command({type: 'OPEN_ALL_NOT_OPEN'}), /confirmation/);
  const out = await svc.command({type: 'OPEN_ALL_NOT_OPEN', confirmed: true});
  assert.deepEqual(out.result, {opened: 2, remaining: 0});
  assert.equal(env.calls.create.length, 2);
  assert.ok(Object.values(out.links).every(v => v === 'linked'));
  assert.deepEqual(out.session.activeTabs.map(t => t.id), before.session.activeTabs.map(t => t.id), 'no record added or removed');
});

test('closure: individual close only; window close, replacement and missing events never close', async () => {
  const env = browser({tabs: [nativeTab(1), nativeTab(2), nativeTab(3)]});
  const svc = env.worker();
  const start = await svc.state();
  const [a, b, c] = start.session.activeTabs.map(t => t.id);
  await svc.onRemoved(2, {windowId: 1, isWindowClosing: true});
  await svc.onReplaced(30, 3);
  await svc.onRemoved(3, {windowId: 1, isWindowClosing: false});
  env.tabs = [];
  let state = await svc.state();
  assert.equal(state.session.closedTabs.length, 0, 'window close / replacement / empty scan do not close');
  await svc.onRemoved(1, {windowId: 1, isWindowClosing: false});
  state = await svc.state();
  assert.deepEqual(state.session.closedTabs.map(t => [t.id, t.sourcePathEvidence]), [[a, 'complete']]);
  assert.deepEqual(state.session.activeTabs.map(t => t.id).sort(), [b, c].sort());
  assert.deepEqual(env.calls.forbidden, []);
  assert.deepEqual(env.calls.remove, [], 'events never remove native tabs');
  assert.deepEqual([state.notices.ignoredRemovals['window-closing'], state.notices.ignoredRemovals.replaced], [1, 1]);
});

/** Seeds storage with a valid session already holding `count` Closed Tabs (equal timestamps for ties). */
function seedFullHistory(env, count) {
  const record = env.storage.arboraAndroidSessionV1;
  const s = record.session, inboxSnap = {...s.folders[0]};
  const closedTabs = Array.from({length: count}, (_, i) => ({
    id: uuid(0x200000 + count - i), url: `https://old${i}.example.test/`, title: `Old ${i}`, customLabel: null, icon: null,
    metadata: {pinned: false}, urlUnavailableReason: null, closedAt: s.updatedAt, sourceFolderId: s.inboxId, sourceOrder: 0,
    sourcePath: [inboxSnap], sourcePathNames: null, sourcePathEvidence: 'complete'}));
  record.session = core.validateSession({...s, closedTabs});
  return record.session;
}

test('Closed Tabs cap: eviction of the oldest entry (UUID tie-break) is reported explicitly', async () => {
  const env = browser({tabs: [nativeTab(1)]});
  await env.worker().state();
  const seeded = seedFullHistory(env, core.LIMITS.closedTabs);
  const oldest = seeded.closedTabs.reduce((m, t) => (t.closedAt < m.closedAt || (t.closedAt === m.closedAt && t.id < m.id) ? t : m)).id;
  const svc = env.worker();
  await svc.onRemoved(1, {windowId: 1, isWindowClosing: false});
  const state = await svc.state();
  assert.equal(state.session.closedTabs.length, core.LIMITS.closedTabs);
  assert.deepEqual([state.notices.evictedCount, state.notices.evictedIds], [1, [oldest]]);
});

test('explicit reopen keeps the UUID; native open is confirmed, single and eligibility-gated', async () => {
  const env = browser({tabs: [nativeTab(1), nativeTab(2, {url: 'vivaldi://startpage/', title: 'Start'})]});
  const svc = env.worker();
  const [web, start] = (await svc.state()).session.activeTabs.map(t => t.id);
  await svc.onRemoved(1, {windowId: 1, isWindowClosing: false});
  await svc.onRemoved(2, {windowId: 1, isWindowClosing: false});
  env.tabs = [];
  const reopened = await svc.command({type: 'REOPEN_TAB', tabId: web});
  assert.ok(reopened.session.activeTabs.some(t => t.id === web));
  assert.equal(env.calls.create.length, 0, 'logical reopen creates no native tab');
  await assert.rejects(svc.command({type: 'OPEN_IN_BROWSER', tabId: web}), /confirm/i);
  const opened = await svc.command({type: 'OPEN_IN_BROWSER', tabId: web, confirmed: true});
  assert.deepEqual(env.calls.create, [{url: 'https://n1.example.test/', active: true}]);
  assert.equal(opened.links[web], 'linked');
  await assert.rejects(svc.command({type: 'OPEN_IN_BROWSER', tabId: web, confirmed: true}), /already open/i);
  await svc.command({type: 'REOPEN_TAB', tabId: start});
  const internal = await svc.command({type:'OPEN_IN_BROWSER',tabId:start,confirmed:true});
  assert.equal(internal.links[start], 'linked');
  assert.deepEqual(env.calls.create, [{url:'https://n1.example.test/',active:true},{url:'vivaldi://startpage/',active:true}]);
  assert.equal(internal.session.activeTabs.find(t=>t.id===start).url,'vivaldi://startpage/');
  await assert.rejects(svc.command({type:'OPEN_IN_BROWSER',tabId:start,confirmed:true}),/already open/i);
  await svc.onCreated(env.tabs.at(-1));
  assert.equal((await svc.state()).session.activeTabs.length, 2, 'the tab we opened is bound, not re-adopted');
});

test('folders: nested create, move, reorder and Inbox protection through commands', async () => {
  const env = browser({tabs: [nativeTab(1), nativeTab(2)]});
  const svc = env.worker();
  await svc.state();
  const work = (await svc.command({type: 'CREATE_FOLDER', name: 'Work', parentId: null})).result.folderId;
  const a = (await svc.command({type: 'CREATE_FOLDER', name: 'A', parentId: work})).result.folderId;
  const b = (await svc.command({type: 'CREATE_FOLDER', name: 'B', parentId: work})).result.folderId;
  let out = await svc.command({type: 'REORDER_FOLDER', folderId: b, direction: -1});
  const kids = out.session.folders.filter(f => f.parentId === work).sort((x, y) => x.order - y.order).map(f => f.name);
  assert.deepEqual(kids, ['B', 'A']);
  out = await svc.command({type: 'MOVE_FOLDER', folderId: a, parentId: b});
  assert.equal(out.session.folders.find(f => f.id === a).parentId, b);
  await assert.rejects(svc.command({type: 'DELETE_EMPTY_FOLDER', folderId: out.session.inboxId}), /Inbox/);
  await assert.rejects(svc.command({type: 'NOT_A_COMMAND'}), /Unsupported/);
  await assert.rejects(svc.command({type: 'MOVE_TABS', tabIds: 'x', folderId: work}), /Select/);
});

test('rapid concurrent changes produce strictly increasing revisions and one coherent final state', async () => {
  const env = browser({tabs: Array.from({length: 10}, (_, i) => nativeTab(i + 1))});
  const svc = env.worker();
  const start = await svc.state();
  const ids = start.session.activeTabs.map(t => t.id);
  const work = (await svc.command({type: 'CREATE_FOLDER', name: 'Work', parentId: null})).result.folderId;
  env.tabs[2] = nativeTab(3, {title: 'Changed'}); // the browser's own state changes before it reports the event
  const results = await Promise.all([
    ...ids.map(id => svc.command({type: 'MOVE_TABS', tabIds: [id], folderId: work})),
    svc.onUpdated(3, {title: 'Changed'}, env.tabs[2])]);
  const revisions = results.filter(Boolean).map(r => r.revision).filter(Number.isInteger);
  assert.deepEqual(revisions, [...revisions].sort((x, y) => x - y));
  assert.equal(new Set(revisions).size, revisions.length);
  const final = await svc.state();
  assert.equal(final.session.activeTabs.filter(t => t.folderId === work).length, 10);
  assert.ok(final.session.activeTabs.some(t => t.title === 'Changed'));
});

test('storage quota failure keeps the last-good Tree and returns a privacy-safe error', async () => {
  const env = browser({tabs: [nativeTab(1)]});
  const svc = env.worker();
  const before = await svc.state();
  env.failNextWrite = true;
  await assert.rejects(svc.command({type: 'CREATE_FOLDER', name: 'Lost', parentId: null}), err =>
    /storage is full/i.test(err.message) && !err.message.includes('example.test'));
  const after = await svc.state();
  assert.deepEqual(after.session, before.session);
  assert.equal(env.worker && (await env.worker().state()).session.revision, before.session.revision, 'reload sees last-good');
});

test('an unreadable store is reported and protected; nothing is reset', async () => {
  const env = browser({tabs: [nativeTab(1)], storage: {...structuredClone(FOREIGN), arboraAndroidSessionV1: 'corrupt'}});
  const svc = env.worker();
  const state = await svc.state();
  assert.deepEqual([state.session, state.store.status], [null, 'unreadable']);
  await assert.rejects(svc.command({type: 'CREATE_FOLDER', name: 'x', parentId: null}), /protected from changes/);
  await svc.onRemoved(1, {windowId: 1, isWindowClosing: false});
  assert.equal(env.storage.arboraAndroidSessionV1, 'corrupt');
});

test('focus only activates a tab linked and observed in the current scope', async () => {
  const env = browser({tabs: [nativeTab(1)]});
  const svc = env.worker();
  const id = (await svc.state()).session.activeTabs[0].id;
  await svc.focus(id);
  assert.deepEqual(env.calls.update, [[1, {active: true}]]);
  env.restartBrowser();
  const fresh = env.worker();
  await fresh.state();
  await fresh.focus(id);
  assert.deepEqual(env.calls.update, [[1, {active: true}], [1, {active: true}]]);
  await assert.rejects(fresh.focus(uuid(0x999)), /not linked/i);
});


test('restored tabs replayed as created across Android restarts do not grow the Tree', async () => {
  const original = Array.from({length: 59}, (_, i) => nativeTab(i + 1));
  original[1].url = original[0].url;
  const env = browser({tabs: original});
  let svc = env.worker();
  const before = await svc.state();
  const work = (await svc.command({type: 'CREATE_FOLDER', name: 'Arbora Test', parentId: null})).session.folders[1].id;
  const stable = (await svc.command({type: 'MOVE_TABS', tabIds: [before.session.activeTabs[0].id], folderId: work})).session;
  for (const offset of [100, 200]) {
    env.restartBrowser();
    env.tabs = [];
    svc = env.worker();
    for (const [index, tab] of original.entries()) {
      const restored = {...tab, id: offset + index};
      // Restores can publish a loaded tab immediately or send its URL on update.
      const loading = index === 1 ? {...restored, url: ''} : restored;
      env.tabs.push(loading);
      await svc.onCreated(loading);
      env.tabs[index] = restored;
      await svc.onUpdated(restored.id, {url: restored.url}, restored);
      await svc.onCreated(restored);
      if (index === 0) assert.deepEqual((await svc.state()).session, stable, 'partial first scan preserves the Tree');
    }
    const after = await svc.state();
    assert.deepEqual(after.session, stable, 'replayed events must not change folder, IDs, order or revision');
    assert.equal(Object.keys(after.links).length, original.length);
    assert.ok(Object.values(after.links).every(status => status.startsWith('linked')));
  }
  assert.deepEqual(env.calls.create, []);
  assert.deepEqual(env.calls.forbidden, []);
});

test('restored identical copies reported one event at a time link to different saved records', async () => {
  const env = browser({tabs: [nativeTab(1, {url: 'https://same.example.test/'}), nativeTab(2, {url: 'https://same.example.test/'})]});
  const before = (await env.worker().state()).session;
  env.restartBrowser();
  env.tabs = [];
  const svc = env.worker();
  await svc.state();
  for (const id of [11, 12]) {
    const tab = nativeTab(id, {url: 'https://same.example.test/'});
    env.tabs.push(tab);
    await svc.onUpdated(id, {url: tab.url}, tab); // one tab per event, as Vivaldi restores them
  }
  const state = await svc.state();
  assert.deepEqual(before.activeTabs.map(t => state.links[t.id]), ['linked', 'linked']);
  assert.deepEqual(state.onDevice, []);
  assert.deepEqual(state.session.activeTabs.map(t => [t.id, t.folderId, t.url]), before.activeTabs.map(t => [t.id, t.folderId, t.url]));
});

function syncedDevice() {
  const tabs = Array.from({length:49}, (_,i) => ({id:'t'+i, kind:'tab', url:'https://shared.example.test/',
    title:'Entry '+i, customName:null}));
  return {sourceId:'synthetic-install', windows:[{id:'w', order:0, active:'t37', trees:[
    {kind:'tree', id:'in', isDefault:true, children:[{kind:'tab', id:'in1', url:'https://in.example.test/', title:'Inbox entry'}]},
    {kind:'tree', id:'tree', name:'Work', children:[tabs[0], {kind:'folder', id:'folder', name:'Nested',
      children:[{kind:'folder', id:'empty', name:'Empty', children:[]}, ...tabs.slice(1)]}]}
  ]}]};
}
async function restore(svc, mode, device, select={}) {
  const op = {mode, device, ...select};
  const preview = await svc.syncRestore({...op,type:'preview'});
  return svc.syncRestore({...op,type:'apply',token:preview.token});
}

test('restore 50 synced tabs on demand, preserve folders and duplicate URLs, reuse identities across worker restarts', async () => {
  const env = browser({tabs:[nativeTab(11)]});
  const svc = env.worker(), device = syncedDevice();
  await svc.state();
  await restore(svc, 'add', device);
  let state = await svc.state();
  const {folders,activeTabs,inboxId} = state.session;
  assert.equal(activeTabs.length,51);
  assert.equal(activeTabs.filter(t=>t.folderId===inboxId).length,2);
  const nested = folders.find(f=>f.name==='Nested');
  assert.equal(folders.find(f=>f.name==='Empty').parentId,nested.id);
  assert.equal(activeTabs.filter(t=>t.folderId===nested.id).length,48);
  assert.equal(state.links[activeTabs.find(t=>t.folderId===nested.id && t.order===36).id],'linked');
  assert.equal(env.calls.create.length,1);
  assert.deepEqual(env.calls.remove,[]);
  const next = env.worker();
  await restore(next,'add',device,{windowId:'w',treeId:'tree'});
  state = await next.state();
  assert.deepEqual(state.session.activeTabs.map(t=>t.id),activeTabs.map(t=>t.id));
  assert.equal(env.calls.create.length,1);
  const other = activeTabs.find(t=>t.title==='Entry 15');
  await next.command({type:'OPEN_IN_BROWSER',tabId:other.id,confirmed:true});
  assert.equal(env.calls.create.length,2);
  assert.equal((await next.state()).session.activeTabs.length,51);
});

test('replace checks preview and storage, saves rollback before closing and retries without reimporting', async () => {
  const env = browser({tabs:[nativeTab(11),nativeTab(12),nativeTab(13,{incognito:true}),nativeTab(14,{url:OWN+'dashboard.html'})]});
  const svc = env.worker(), device = syncedDevice(), op={mode:'replace',device,windowId:'w',treeId:'tree'};
  const original=(await svc.state()).session;
  const preview=await svc.syncRestore({...op,type:'preview'});
  assert.equal(preview.closing,2);
  assert.equal(preview.count,49);
  env.tabs[0].url='https://changed.example.test/';
  await assert.rejects(svc.syncRestore({...op,type:'apply',token:preview.token}),/stable inventory/);
  env.tabs[0]=nativeTab(11);
  env.failNextWrite=true;
  await assert.rejects(svc.syncRestore({...op,type:'apply',token:preview.token}),/storage is full/i);
  assert.deepEqual(env.calls.remove,[]);
  const remove=env.chrome.tabs.remove;
  env.chrome.tabs.remove=async id=>{
    assert.equal(JSON.parse(env.storage[Store.KEY].rollback).sessionId,original.sessionId);
    assert.equal(env.storage[Store.KEY].session.activeTabs.length,49);
    if(id===11)throw Error('busy');
    return remove(id);
  };
  const result=await svc.syncRestore({...op,type:'apply',token:preview.token});
  assert.equal(result.remaining,1);
  assert.equal((await svc.state()).session.activeTabs.length,49);
  const next=env.worker();
  env.chrome.tabs.remove=remove;
  assert.equal((await next.syncRestore({type:'retry'})).remaining,0);
  assert.deepEqual(env.calls.remove,[12,11]);
  assert.equal(env.calls.create.length,1);
  assert.equal((await next.state()).session.activeTabs.length,49);
  assert.equal(JSON.parse(env.storage[Store.KEY].rollback).activeTabs.length,2);
});

test('a restart never retries previous-scope native IDs and empty Trees load no pages', async () => {
  const env = browser({tabs:[nativeTab(11)]}), svc=env.worker(), device=syncedDevice();
  device.windows[0].trees.push({kind:'tree', id:'blank', name:'Empty Tree', children:[]});
  await svc.state();
  env.chrome.tabs.remove = async () => { throw Error('busy'); };
  assert.equal((await restore(svc,'replace',device,{treeId:'blank'})).remaining,1);
  assert.equal(env.calls.create.length,0);
  env.restartBrowser();
  env.tabs=[nativeTab(11,{url:'https://different.example.test/'})];
  const next=env.worker();
  assert.equal((await next.syncRestore({type:'retry'})).remaining,0);
  assert.deepEqual(env.calls.remove,[]);
  assert.ok((await next.state()).session.folders.some(f=>f.name==='Empty Tree'));
});

test('Open all, paced: opens the next not-open tab in the background, one per command, in Tree order', async () => {
  const env = browser({tabs: [nativeTab(1), nativeTab(2), nativeTab(3)]});
  await env.worker().state();
  env.restartBrowser();
  env.tabs = [nativeTab(11, {url: 'https://n1.example.test/', title: 'Synthetic 1'})];
  const svc = env.worker();
  await svc.state();
  await assert.rejects(svc.command({type: 'OPEN_NEXT_NOT_OPEN'}), /confirmation/);
  const first = await svc.command({type: 'OPEN_NEXT_NOT_OPEN', confirmed: true});
  assert.equal(first.result.opened, true);
  assert.equal(first.result.remaining, 1);
  assert.ok(Number.isSafeInteger(first.result.nativeId));
  assert.equal(env.calls.create.length, 1);
  assert.equal(JSON.stringify(env.calls.create[0]).includes('"active":false'), true, 'opened in the background');
  const second = await svc.command({type: 'OPEN_NEXT_NOT_OPEN', confirmed: true});
  assert.equal(second.result.remaining, 0);
  const done = await svc.command({type: 'OPEN_NEXT_NOT_OPEN', confirmed: true});
  assert.deepEqual(done.result, {opened: false, remaining: 0});
  assert.equal(env.calls.create.length, 2);
  assert.ok(Object.values(done.links).every(v => v === 'linked'));
});

test('Open for selected tabs (#62): only the selected not-open tabs, in Tree order; open ones are left alone', async () => {
  const env = browser({tabs: [nativeTab(1), nativeTab(2), nativeTab(3)]});
  await env.worker().state();
  env.restartBrowser();
  env.tabs = [nativeTab(11, {url: 'https://n1.example.test/', title: 'Synthetic 1'})];
  const svc = env.worker();
  const saved = (await svc.state()).session.activeTabs;
  const id = n => saved.find(t => t.url === 'https://n' + n + '.example.test/').id;
  // Selected backwards and with the open tab included: only n3 is selected and not open.
  const first = await svc.command({type: 'OPEN_NEXT_NOT_OPEN', confirmed: true, treeOrder: true, tabIds: [id(3), id(1)]});
  assert.equal(first.result.opened, true);
  assert.equal(first.result.remaining, 0);
  assert.equal(env.calls.create.length, 1);
  assert.match(JSON.stringify(env.calls.create[0]), /n3\.example\.test/);
  const done = await svc.command({type: 'OPEN_NEXT_NOT_OPEN', confirmed: true, treeOrder: true, tabIds: [id(3), id(1)]});
  assert.deepEqual(done.result, {opened: false, remaining: 0});
  assert.equal(env.calls.create.length, 1, 'n2 was not selected and stays closed');
});

test('restore brings Tree icons and colours: emoji as text, images as small PNG assets, pruned on replace', async () => {
  const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';
  const env = browser({tabs:[nativeTab(11)]});
  const svc = env.worker();
  await svc.state();
  const device = {sourceId:'synthetic-install', icons:{e:{emoji:'🌳'}, p:{mime:'image/svg+xml', data:'PHN2Zy8+'}, bad:{mime:'image/png', data:'AAAA'}},
    windows:[{id:'w', order:0, active:null, trees:[
      {kind:'tree', id:'in', isDefault:true, children:[]},
      {kind:'tree', id:'t1', name:'Emoji', iconId:'e', color:'#112233', children:[{kind:'tab', id:'a', url:'https://a.example.test/', title:'A'}]},
      {kind:'tree', id:'t2', name:'Picture', iconId:'p', children:[{kind:'tab', id:'b', url:'https://b.example.test/', title:'B'}]},
      {kind:'tree', id:'t3', name:'Broken', iconId:'bad', children:[]}]}]};
  await restore(svc, 'add', device, {iconPngs:{p:PNG, bad:'AAAA'}});
  let {session} = await svc.state();
  const byName = name => session.folders.find(f => f.name === name);
  assert.deepEqual(byName('Emoji').icon, {type:'unicode', value:'🌳'});
  assert.equal(byName('Emoji').color, '#112233');
  assert.equal(byName('Picture').icon.type, 'asset');
  assert.equal(session.assets.length, 1);
  assert.equal(session.assets[0].id, byName('Picture').icon.assetId);
  assert.equal(session.assets[0].mime, 'image/png');
  assert.equal(byName('Broken').icon, null, 'an icon that is not a PNG keeps the folder icon');
  // Replace without the converted PNG: the image icon falls back and the unused asset goes.
  const preview = await svc.syncRestore({mode:'replace', device, type:'preview'});
  await svc.syncRestore({mode:'replace', device, type:'apply', token:preview.token});
  ({session} = await svc.state());
  assert.equal(session.folders.find(f => f.name === 'Picture').icon, null);
  assert.deepEqual(session.assets, []);
  assert.deepEqual(session.folders.find(f => f.name === 'Emoji').icon, {type:'unicode', value:'🌳'});
});

test('restore Replace keeps the images still used by the Inbox and the session icon (no asset-reference failure)', async () => {
  const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';
  const env = browser({tabs:[nativeTab(11)]});
  const svc = env.worker();
  const {session: base, runtime} = await svc.state();
  const Restore = require(path.join(EXT, 'sync-restore.js'));
  const keep = {id: uuid(0x7001), mime: 'image/png', base64: PNG}, unused = {id: uuid(0x7002), mime: 'image/png', base64: PNG};
  const session = core.validateSession({...base, assets: [keep, unused], treeIcon: {type: 'asset', assetId: keep.id},
    folders: base.folders.map(f => f.id === base.inboxId ? {...f, icon: {type: 'asset', assetId: keep.id}} : f)});
  const device = {sourceId: 'synthetic-install', icons: {}, windows: [{id: 'w', order: 0, active: null, trees: [
    {kind: 'tree', id: 't1', name: 'Synced', iconId: null, children: [{kind: 'tab', id: 'a', url: 'https://a.example.test/', title: 'A'}]}]}]};
  const planned = await Restore.plan({device, replace: true, session, runtime: runtime || {}, core, model: Model, now: '2026-11-13T00:10:00.000Z'});
  assert.deepEqual(planned.session.assets.map(a => a.id), [keep.id], 'the used image stays, the unused one is pruned');
  assert.deepEqual(planned.session.treeIcon, {type: 'asset', assetId: keep.id});
  assert.deepEqual(planned.session.folders.find(f => f.id === base.inboxId).icon, {type: 'asset', assetId: keep.id});
});

test('Open all, paced: a saved tab that is already open in the browser is matched first, not opened again', async () => {
  const env = browser({tabs: [nativeTab(1), nativeTab(2)]});
  await env.worker().state();
  env.restartBrowser();
  env.tabs = [];
  const svc = env.worker();
  await svc.state();
  // The browser reopens tab 1 by itself before Open all runs (the worker hasn't reconciled yet).
  env.tabs = [nativeTab(21, {url: 'https://n1.example.test/', title: 'Synthetic 1'})];
  const first = await svc.command({type: 'OPEN_NEXT_NOT_OPEN', confirmed: true});
  assert.equal(first.result.opened, true);
  assert.equal(first.result.remaining, 0);
  assert.equal(env.calls.create.length, 1);
  assert.equal(env.calls.create[0].url, 'https://n2.example.test/');
  const done = await svc.command({type: 'OPEN_NEXT_NOT_OPEN', confirmed: true});
  assert.deepEqual(done.result, {opened: false, remaining: 0});
});

test('same page: address with ?query, without #part or host case, and the same title', () => {
  const SamePage = require('../same-page.js');
  const base = SamePage.key('https://example.test/Page?v=1', 'Title');
  assert.equal(SamePage.key('https://EXAMPLE.test/Page?v=1#later', 'Title'), base);
  assert.notEqual(SamePage.key('https://example.test/Page?v=2', 'Title'), base);
  assert.notEqual(SamePage.key('https://example.test/Page?v=1', 'Other'), base);
  assert.notEqual(SamePage.key('https://example.test/page?v=1', 'Title'), base);
  assert.equal(SamePage.key('', 'Title'), '');
});

test('restore Add skips pages already in My Trees (same address and title); Replace does not', async () => {
  const env = browser({tabs:[nativeTab(11, {url:'https://same.example.test/a?x=1', title:'Same page'}),
    nativeTab(12, {url:'https://other.example.test/', title:'Kept title'})]});
  const svc = env.worker();
  await svc.state();
  const device = {sourceId:'synthetic-install', windows:[{id:'w', order:0, active:null, trees:[
    {kind:'tree', id:'in', isDefault:true, children:[]},
    {kind:'tree', id:'t', name:'Remote', children:[
      {kind:'tab', id:'a', url:'https://same.example.test/a?x=1#frag', title:'Same page'},
      {kind:'tab', id:'b', url:'https://other.example.test/', title:'Different title'},
      {kind:'tab', id:'c', url:'https://same.example.test/a?x=2', title:'Same page'},
      {kind:'tab', id:'d', url:'https://new.example.test/', title:'New'}]}]}]};
  const preview = await svc.syncRestore({mode:'add', device, type:'preview'});
  assert.equal(preview.skipped, 1);
  const result = await svc.syncRestore({mode:'add', device, type:'apply', token:preview.token});
  assert.equal(result.skipped, 1);
  let {session} = await svc.state();
  const remote = session.folders.find(f => f.name === 'Remote');
  assert.deepEqual(session.activeTabs.filter(t => t.folderId === remote.id).map(t => t.url),
    ['https://other.example.test/', 'https://same.example.test/a?x=2', 'https://new.example.test/'], 'only the same page (address and title) was skipped');
  assert.equal(session.activeTabs.filter(t => t.title === 'Same page' && t.url === 'https://same.example.test/a?x=1').length, 1);
  // Restoring again adds nothing (Arbora IDs), and nothing more is skipped by address.
  const again = await svc.syncRestore({mode:'add', device, type:'preview'});
  await svc.syncRestore({mode:'add', device, type:'apply', token:again.token});
  assert.equal((await svc.state()).session.activeTabs.length, session.activeTabs.length);
  // Replace empties My Trees first, so nothing is skipped.
  const replace = await svc.syncRestore({mode:'replace', device, type:'preview'});
  assert.equal(replace.skipped, 0);
});

test('CLOSE_TABS closes several saved tabs: open ones in the browser too; all move to Closed Tabs', async () => {
  const env = browser({tabs: [nativeTab(1), nativeTab(2), nativeTab(3)]});
  await env.worker().state();
  env.restartBrowser();
  env.tabs = [nativeTab(11, {url: 'https://n1.example.test/', title: 'Synthetic 1'})];
  const svc = env.worker();
  const before = await svc.state();
  const linkedId = before.session.activeTabs.find(t => before.links[t.id] === 'linked').id;
  const unlinkedId = before.session.activeTabs.find(t => before.links[t.id] === 'unlinked').id;
  await assert.rejects(svc.command({type: 'CLOSE_TABS', tabIds: [linkedId]}), /Confirm/);
  const out = await svc.command({type: 'CLOSE_TABS', tabIds: [linkedId, unlinkedId], confirmed: true});
  assert.deepEqual(out.result, {closed: 2, failed: 0});
  assert.deepEqual(env.calls.remove, [11], 'only the open tab is closed in the browser');
  assert.deepEqual(out.session.closedTabs.map(t => t.id).sort(), [linkedId, unlinkedId].sort());
  assert.equal(out.session.activeTabs.length, before.session.activeTabs.length - 2);
});

test('a new folder goes just below the chosen tab or folder, keeps that place after a restart, and nothing else moves', async () => {
  const env = browser({tabs: [nativeTab(1), nativeTab(2), nativeTab(3)]});
  let svc = env.worker();
  const {session} = await svc.state();
  const ids = session.activeTabs.map(t => t.id), inbox = session.inboxId;
  const first = (await svc.command({type: 'CREATE_FOLDER', name: 'A', parentId: inbox, afterId: ids[0]})).result.folderId;
  const second = (await svc.command({type: 'CREATE_FOLDER', name: 'B', parentId: inbox, afterId: first})).result.folderId;
  svc = env.worker();
  const after = await svc.state();
  assert.deepEqual(after.session.mixedOrder.find(e => e.folderId === inbox).children, [ids[0], first, second, ids[1], ids[2]]);
  assert.deepEqual(after.session.activeTabs.map(t => [t.id, t.folderId]), ids.map(id => [id, inbox]), 'the tab itself isn’t moved');
  assert.deepEqual(after.session.folders.filter(f => f.parentId === inbox).sort((a, b) => a.order - b.order).map(f => f.name), ['A', 'B']);
  await assert.rejects(svc.command({type: 'CREATE_FOLDER', name: 'C', parentId: first, afterId: ids[0]}), /moved/);
});

test('active marker uses the linked logical tab and folder icons survive a worker restart', async () => {
  const env = browser({tabs: [nativeTab(1), nativeTab(2)]});
  const svc = env.worker();
  const initial = await svc.state();
  // The current native ID is separate from the portable canonical session.
  assert.equal(initial.activeTabId, null);
  const parent = await svc.command({type: 'CREATE_FOLDER', name: 'Synthetic Tree'});
  const child = await svc.command({type: 'CREATE_FOLDER', name: 'Synthetic Folder', parentId: parent.result.folderId});
  const folderId = child.result.folderId;
  await svc.command({type: 'SET_FOLDER_ICON', folderId, mode: 'custom', emoji: '⭐'});
  env.activeNativeTabId = 2;
  const restarted = env.worker();
  const result = await restarted.state();
  assert.equal(result.activeTabId, initial.session.activeTabs[1].id);
  const folder = core.deserializeSession(core.serializeSession(result.session)).folders.find(f => f.id === folderId);
  assert.equal(folder.iconMode, 'custom');
  assert.deepEqual(folder.icon, {type: 'unicode', value: '⭐'});
  await restarted.command({type: 'SET_FOLDER_ICON', folderId, mode: null});
  const reset = (await restarted.state()).session.folders.find(f => f.id === folderId);
  assert.equal(reset.iconMode, undefined);
  assert.equal(reset.icon, null);
});

test('explicit saved-tab Open focuses a freshly reconciled existing tab without duplicating it', async () => {
  const env=browser({tabs:[nativeTab(1)]});
  const initial=env.worker();const id=(await initial.state()).session.activeTabs[0].id;
  env.restartBrowser();env.tabs=[];
  const svc=env.worker();await svc.state();
  env.tabs=[nativeTab(21,{url:'https://n1.example.test/',title:'Synthetic 1'})];
  const result=await svc.command({type:'OPEN_IN_BROWSER',tabId:id,confirmed:true,activateIfAlreadyOpen:true});
  assert.equal(result.result.activatedExisting,true);
  assert.equal(env.calls.create.length,0);
  assert.deepEqual(env.calls.update,[[21,{active:true}]]);
  assert.equal(result.session.activeTabs.length,1);
  assert.equal(result.session.activeTabs[0].id,id);
});

test('explicit saved row Open links exactly one tab before attempting activation, even if activation fails', async () => {
  const env=browser({tabs:[nativeTab(1)]});
  const svc=env.worker();const id=(await svc.state()).session.activeTabs[0].id;
  await svc.onRemoved(1,{windowId:1,isWindowClosing:false});env.tabs=[];
  await svc.command({type:'REOPEN_TAB',tabId:id});
  env.chrome.tabs.update=async()=>{throw Error('synthetic focus failure');};
  const result=await svc.command({type:'OPEN_IN_BROWSER',tabId:id,confirmed:true,activateIfAlreadyOpen:true});
  assert.equal(result.result.opened,true);
  assert.equal(result.result.activationFailed,true);
  assert.equal(result.session.activeTabs.length,1);
  assert.equal(env.calls.create.length,1);
  assert.equal(env.storage[Store.KEY].runtime.pendingNativeOpen,false);
  await assert.rejects(svc.command({type:'OPEN_IN_BROWSER',tabId:id,confirmed:true,activateIfAlreadyOpen:true}),/already open/);
  assert.equal(env.calls.create.length,1);
});

test('a transient native lookup failure never drops an existing binding or creates a duplicate', async () => {
  const env=browser({tabs:[nativeTab(1)]});
  const svc=env.worker();const id=(await svc.state()).session.activeTabs[0].id;
  env.chrome.tabs.get=async()=>{throw Error('synthetic transient API error');};
  await assert.rejects(svc.command({type:'OPEN_IN_BROWSER',tabId:id,confirmed:true,activateIfAlreadyOpen:true}),/could not verify/);
  assert.equal(env.calls.create.length,0);
  assert.equal((await svc.state()).links[id],'linked');
});


test('saved Chromium internal address is preserved, confirmed and opened exactly once', async () => {
  const url='chrome://synthetic/subpage#section';
  const env=browser({tabs:[nativeTab(1,{url})]});
  const svc=env.worker(); const id=(await svc.state()).session.activeTabs[0].id;
  await svc.onRemoved(1,{windowId:1,isWindowClosing:false}); env.tabs=[];
  await svc.command({type:'REOPEN_TAB',tabId:id});
  await assert.rejects(svc.command({type:'OPEN_IN_BROWSER',tabId:id}),/confirm/i);
  const out=await svc.command({type:'OPEN_IN_BROWSER',tabId:id,confirmed:true,activateIfAlreadyOpen:true});
  assert.equal(out.session.activeTabs.find(t=>t.id===id).url,url);
  assert.deepEqual(env.calls.create,[{url,active:true}]);
  assert.deepEqual(env.calls.update,[[out.result.nativeId,{active:true}]]);
  assert.equal(out.session.activeTabs.length,1);
});

test('internal page rejected by browser retains uncertain-create guard and explains manual fallback', async () => {
  const url='vivaldi://synthetic';
  const env=browser({tabs:[nativeTab(1,{url})]});
  const svc=env.worker(); const id=(await svc.state()).session.activeTabs[0].id;
  await svc.onRemoved(1,{windowId:1,isWindowClosing:false}); env.tabs=[];
  await svc.command({type:'REOPEN_TAB',tabId:id});
  env.chrome.tabs.create=async props=>{env.calls.create.push(props);throw Error('synthetic prohibited by browser');};
  await assert.rejects(svc.command({type:'OPEN_IN_BROWSER',tabId:id,confirmed:true}),/open it manually/);
  assert.equal(env.storage[Store.KEY].runtime.pendingNativeOpen,true);
  await assert.rejects(svc.command({type:'OPEN_IN_BROWSER',tabId:id,confirmed:true}),/needs review/);
  assert.deepEqual(env.calls.create,[{url,active:true}]);
});

test('on-demand Android synced restore opens its selected internal address and preserves the remaining address', async () => {
  const env=browser(); const svc=env.worker(); await svc.state();
  const device={sourceId:'synthetic-install',windows:[{id:'w',order:0,active:'b',trees:[
    {kind:'tree',id:'t',name:'Remote',children:[
      {kind:'tab',id:'a',url:'vivaldi://synthetic',title:'A'},
      {kind:'tab',id:'b',url:'chrome://synthetic/subpage',title:'B'}]}]}]};
  const preview=await svc.syncRestore({mode:'add',device,type:'preview'});
  await svc.syncRestore({mode:'add',device,type:'apply',token:preview.token});
  const state=await svc.state();
  assert.deepEqual(state.session.activeTabs.map(t=>t.url).sort(),['chrome://synthetic/subpage','vivaldi://synthetic']);
  assert.equal(env.calls.create.length,1);
  assert.equal(env.calls.create[0].url,'chrome://synthetic/subpage');
});

test('confirmed Closed Tabs reopen directly creates one native tab in preferred mode, preserving UUID and folder',async()=>{
 for(const active of [false,true]){
  const env=browser({tabs:[nativeTab(1)]});const svc=env.worker();
  const id=(await svc.state()).session.activeTabs[0].id;
  const folder=(await svc.command({type:'CREATE_FOLDER',name:'Synthetic tree',parentId:null})).result.folderId;
  await svc.command({type:'MOVE_TABS',tabIds:[id],folderId:folder});
  await svc.command({type:'CLOSE_TAB',tabId:id,confirmed:true});
  env.storage.arboraAndroidNewTabOpensV1=active?'active':'background';
  await assert.rejects(svc.command({type:'REOPEN_AND_OPEN',tabId:id}),/confirmation/);
  assert.equal((await svc.state()).session.closedTabs.length,1);
  assert.equal(env.calls.create.length,0);
  const out=await svc.command({type:'REOPEN_AND_OPEN',tabId:id,confirmed:true});
  assert.equal(out.result.reopened,true);assert.equal(out.result.opened,true);
  assert.equal(out.session.closedTabs.length,0);assert.equal(out.session.activeTabs[0].id,id);
  assert.equal(out.session.activeTabs[0].folderId,folder);
  assert.equal(out.links[id],'linked');
  assert.deepEqual(env.calls.create,[{url:'https://n1.example.test/',active}]);
  assert.equal(env.calls.update.length,active?1:0);
  await assert.rejects(svc.command({type:'REOPEN_AND_OPEN',tabId:id,confirmed:true}),/Closed tab not found/);
  assert.equal(env.calls.create.length,1,'repeat must not create a duplicate');
 }
});

test('failed direct reopen keeps saved UUID and durable uncertainty guard; no automatic retry',async()=>{
 const env=browser({tabs:[nativeTab(1)]});const svc=env.worker();
 const id=(await svc.state()).session.activeTabs[0].id;
 await svc.command({type:'CLOSE_TAB',tabId:id,confirmed:true});
 env.chrome.tabs.create=async p=>{env.calls.create.push(p);throw Error('synthetic rejection');};
 const out=await svc.command({type:'REOPEN_AND_OPEN',tabId:id,confirmed:true});
 assert.equal(out.result.reopened,true);assert.equal(out.result.openFailed,true);
 assert.match(out.result.openError,/did not confirm/);assert.equal(out.session.activeTabs[0].id,id);
 assert.equal(out.links[id],'unlinked');assert.equal(out.session.closedTabs.length,0);
 assert.equal(env.storage[Store.KEY].runtime.pendingNativeOpen,true);
 await assert.rejects(svc.command({type:'OPEN_IN_BROWSER',tabId:id,confirmed:true}),/needs review/);
 assert.equal(env.calls.create.length,1);
});

test('saved Speed Dial opens browser default without URL, retains UUID and original address',async()=>{
 const url='chrome-native://newtab/';
 const env=browser({tabs:[nativeTab(1,{url,title:'Speed Dial'})]});const svc=env.worker();
 const id=(await svc.state()).session.activeTabs[0].id;
 await svc.command({type:'CLOSE_TAB',tabId:id,confirmed:true});
 env.chrome.tabs.create=async props=>{env.calls.create.push(props);const t=nativeTab(99,{url:'chrome://vivaldi-webui/startpage',title:'Speed Dial'});env.tabs.push(t);return t;};
 const out=await svc.command({type:'REOPEN_AND_OPEN',tabId:id,confirmed:true});
 assert.deepEqual(env.calls.create,[{active:false}]);assert.equal(out.result.opened,true);
 assert.equal(out.links[id],'linked');assert.equal(out.session.activeTabs[0].id,id);
 assert.equal((await svc.state()).session.activeTabs[0].url,url);
});

test('Speed Dial default landing elsewhere must not bind unrelated page or retry',async()=>{
 const env=browser({tabs:[nativeTab(1,{url:'chrome-native://newtab/',title:'Speed Dial'})]});const svc=env.worker();
 const id=(await svc.state()).session.activeTabs[0].id;await svc.command({type:'CLOSE_TAB',tabId:id,confirmed:true});
 env.chrome.tabs.create=async props=>{env.calls.create.push(props);const t=nativeTab(99);env.tabs.push(t);return t;};
 const out=await svc.command({type:'REOPEN_AND_OPEN',tabId:id,confirmed:true});
 assert.equal(out.result.openFailed,true);assert.match(out.result.openError,/did not report Speed Dial/);
 assert.equal(out.links[id],'unlinked');assert.equal(env.storage[Store.KEY].runtime.pendingNativeOpen,true);
 assert.equal(env.calls.create.length,1);
});

test('16: Delete takes a Tree with only empty folders; 18: closed tabs are deleted one, several or all', async () => {
  const env = browser({tabs: [nativeTab(1), nativeTab(2), nativeTab(3)]});
  const svc = env.worker();
  const start = await svc.state();
  const tree = (await svc.command({type: 'CREATE_FOLDER', name: 'T', parentId: null})).result.folderId;
  const a = (await svc.command({type: 'CREATE_FOLDER', name: 'A', parentId: tree})).result.folderId;
  await svc.command({type: 'CREATE_FOLDER', name: 'B', parentId: a});
  const [t1, t2, t3] = start.session.activeTabs.map(t => t.id);
  await svc.command({type: 'MOVE_TABS', tabIds: [t1], folderId: a});
  await assert.rejects(svc.command({type: 'DELETE_EMPTY_FOLDER', folderId: tree}), /tabs first/, 'a tab inside refuses');
  await svc.command({type: 'MOVE_TABS', tabIds: [t1], folderId: start.session.inboxId});
  let out = await svc.command({type: 'DELETE_EMPTY_FOLDER', folderId: tree});
  assert.equal(out.session.folders.some(f => ['T', 'A', 'B'].includes(f.name)), false, 'the Tree goes with its empty folders');
  for (const id of [t1, t2, t3]) await svc.command({type: 'CLOSE_TAB', tabId: id, confirmed: true});
  assert.equal((await svc.state()).session.closedTabs.length, 3);
  await assert.rejects(svc.command({type: 'DELETE_CLOSED', ids: []}), /Choose/);
  out = await svc.command({type: 'DELETE_CLOSED', ids: [t2]});
  assert.equal(out.result.deleted, 1);
  assert.deepEqual(out.session.closedTabs.map(t => t.id).sort(), [t1, t3].sort());
  out = await svc.command({type: 'DELETE_CLOSED', all: true});
  assert.equal(out.session.closedTabs.length, 0);
  assert.equal(out.session.activeTabs.length, 0, 'saved tabs are not touched');
});
