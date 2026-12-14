'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const {EXT, core, uuid, at, idSource} = require('./session-helpers.cjs');
const Model = require(path.join(EXT, 'manager-session-model.js')).create(core);
const R = require(path.join(EXT, 'manager-session-runtime.js'));

const OWN = 'chrome-extension://synthetic-extension-id/';
const S1 = 'b5000000-0000-4000-8000-000000000001', S2 = 'b5000000-0000-4000-8000-000000000002';
const native = (id, extra = {}) => ({id, windowId: 1, index: id, groupId: -1, url: `https://n${id}.example.test/`,
  title: `Synthetic native ${id}`, pinned: false, incognito: false, ...extra});
const represent = t => Model.representTab(t);
const fresh = () => Model.newSession({sessionId: uuid(9), inboxId: uuid(1), createdAt: at(0)});

/** Applies a plan the way the worker does: adopt, bind, refresh. */
function apply(session, runtime, plan, ids) {
  const pairs = plan.adopt.map(t => [t.id, ids()]);
  let next = Model.adoptTabs(session, {tabs: plan.adopt.map((t, i) => ({...t, id: pairs[i][1]})), now: at(1)});
  for (const r of plan.refresh) next = Model.refreshTab(next, {...r, now: at(1)});
  return {session: next, runtime: R.bind(runtime, pairs)};
}

test('first launch: every eligible observed tab is adopted once; own pages, incognito and invalid IDs are not', () => {
  const ids = idSource(0x100);
  let rt = R.initialize(R.empty(), S1);
  const tabs = [native(1), native(2), native(2, {url: 'https://n1.example.test/'}), native(3, {incognito: true}),
    native(4, {url: OWN + 'dashboard.html'}), native(-1), native(5, {url: 'vivaldi://startpage/', title: 'Start Page'})];
  const plan = R.plan(fresh(), rt, R.eligible(tabs, {extensionBase: OWN}), {represent, core});
  assert.deepEqual(plan.adopt.map(t => t.id), [1, 5], 'duplicate native ID in one observation is ambiguous, never adopted');
  assert.equal(plan.why[1], 'first-browser-session');
  assert.equal(plan.why[2], 'ambiguous-observation');
  assert.equal(plan.stats.ambiguous, 2);
  const state = apply(fresh(), rt, plan, ids);
  assert.equal(state.session.activeTabs.length, 2);
  const again = R.plan(state.session, state.runtime, R.eligible([native(1), native(5, {url: 'vivaldi://startpage/', title: 'Start Page'})], {extensionBase: OWN}), {represent, core});
  assert.deepEqual([again.adopt.length, again.refresh.length], [0, 0], 'repeated scans never duplicate');
});

test('incomplete 1-of-50 first scan: later scans in the creation scope adopt the rest, nothing is closed', () => {
  const ids = idSource(0x100);
  let session = fresh(), rt = R.initialize(R.empty(), S1);
  const all = Array.from({length: 50}, (_, i) => native(i + 1));
  ({session, runtime: rt} = apply(session, rt, R.plan(session, rt, R.eligible(all.slice(0, 1), {extensionBase: OWN}), {represent, core}), ids));
  assert.equal(session.activeTabs.length, 1);
  ({session, runtime: rt} = apply(session, rt, R.plan(session, rt, R.eligible(all, {extensionBase: OWN}), {represent, core}), ids));
  assert.equal(session.activeTabs.length, 50);
  const partial = R.plan(session, rt, R.eligible(all.slice(10, 11), {extensionBase: OWN}), {represent, core});
  assert.deepEqual([partial.adopt.length, partial.refresh.length], [0, 0]);
  assert.equal(session.closedTabs.length, 0, 'unobserved tabs are never treated as closed');
  const status = R.linkStatus(session, rt, new Set([11]));
  assert.equal(Object.values(status).filter(v => v === 'linked').length, 1);
  assert.equal(Object.values(status).filter(v => v === 'linked-not-observed').length, 49);
});

test('browser restart (new scope): bindings are dropped, logical tabs kept, exact URL matches relink and other tabs wait, then join Inbox', () => {
  const ids = idSource(0x100);
  let session = fresh(), rt = R.initialize(R.empty(), S1);
  ({session, runtime: rt} = apply(session, rt, R.plan(session, rt, R.eligible([native(1), native(2)], {extensionBase: OWN}), {represent, core}), ids));
  const entered = R.enterScope(rt, S2);
  assert.equal(entered.scopeChanged, true);
  rt = entered.runtime;
  assert.deepEqual(rt.bindings, []);
  assert.equal(rt.creationScope, S1);
  // Same URL reappears with a new ID: it relinks (shared core planRelink). A tab that
  // matches nothing saved and was not created in this browser session is not adopted.
  const plan = R.plan(session, rt, R.eligible([native(40, {url: 'https://n1.example.test/', title: 'Synthetic native 1'}), native(41)], {extensionBase: OWN}), {represent, core});
  assert.deepEqual(plan.adopt.map(t => t.id), []);
  assert.deepEqual(plan.pending, [41], 'inside the settle time an unmatched tab waits');
  // Every tab lives in a Tree: once the scope has settled, the unmatched tab joins Inbox.
  const settledPlan = R.plan(session, {...rt, scopeStartedAt: at(0)}, R.eligible([native(41)], {extensionBase: OWN}),
    {represent, core, now: new Date(Date.parse(at(0)) + R.SETTLE_MS).toISOString()});
  assert.deepEqual(settledPlan.adopt.map(t => t.id), [41]);
  // The same tab, once created in this browser session after it settled, enters Inbox.
  const created = R.noteCreated({...rt, scopeStartedAt: at(0)}, 41, new Date(Date.parse(at(0)) + R.SETTLE_MS).toISOString());
  assert.deepEqual(R.plan(session, created, R.eligible([native(41)], {extensionBase: OWN}), {represent, core}).adopt.map(t => t.id), [41]);
  // A creation replayed while Vivaldi restores tabs (inside the settle time) grants nothing.
  const replay = R.noteCreated({...rt, scopeStartedAt: at(0)}, 41, at(1));
  assert.deepEqual(replay.created || [], []);
  assert.deepEqual(plan.relink, [{nativeId: 40, tabId: session.activeTabs[0].id, ambiguous: false}]);
  // Diagnostics (0.9.1): each decision carries its reason for the tab journal.
  assert.equal(plan.why[40], 'relink-url-title', 'same full address and title = same tab (0.9.2 decision B)');
  assert.equal(plan.why[41], 'waiting-for-restart-settle');
  assert.equal(settledPlan.why[41], 'unmatched-after-settle');
  assert.deepEqual(Object.values(R.linkStatus(session, rt, new Set([40, 41]))), ['unlinked', 'unlinked']);
  assert.equal(R.enterScope(rt, S2).scopeChanged, false, 'same scope (worker restart) keeps bindings');
});

test('first-scope loading tabs wait for a representable URL; old creation markers grant no adoption', () => {
  const rt = R.initialize(R.empty(), S1);
  const observed = tabs => R.eligible(tabs, {extensionBase: OWN});
  const blank = R.plan(fresh(), rt, observed([native(77, {url: ''})]), {represent, core});
  assert.deepEqual([blank.adopt.length, blank.pending], [0, [77]]);
  assert.deepEqual(R.plan(fresh(), rt, observed([native(77)]), {represent, core}).adopt.map(t => t.id), [77]);
  const data = R.plan(fresh(), rt, observed([native(78, {url: 'data:text/html,x'})]), {represent, core});
  assert.deepEqual([data.adopt.length, data.pending], [0, [78]]);
  const legacy = {...R.enterScope(rt, S2).runtime, pendingCreated: [77]};
  assert.ok(R.isRuntime(legacy));
  // An empty saved Tree has nothing to relink; outside its first scope the tab waits for the settle time.
  const afterRestart = R.plan(fresh(), legacy, observed([native(77)]), {represent, core});
  assert.deepEqual([afterRestart.relink.length, afterRestart.adopt.length, afterRestart.pending], [0, 0, [77]]);
});

test('bound tabs refresh real URL/title/pinned changes; logically closed bindings never re-adopt', () => {
  const ids = idSource(0x100);
  let session = fresh(), rt = R.initialize(R.empty(), S1);
  ({session, runtime: rt} = apply(session, rt, R.plan(session, rt, R.eligible([native(1)], {extensionBase: OWN}), {represent, core}), ids));
  const moved = R.plan(session, rt, R.eligible([native(1, {url: 'https://moved.example.test/', pinned: true})], {extensionBase: OWN}), {represent, core});
  assert.deepEqual(moved.refresh, [{tabId: uuid(0x100), url: 'https://moved.example.test/', title: 'Synthetic native 1', pinned: true}]);
  const closed = Model.closeTab(session, {tabId: uuid(0x100), now: at(2)}).session;
  const after = R.plan(closed, rt, R.eligible([native(1)], {extensionBase: OWN}), {represent, core});
  assert.deepEqual([after.adopt.length, after.refresh.length, after.relink.length], [0, 0, 0]);
});

test('closure only for a reliable individual removal of a bound, active tab', () => {
  const session = Model.adoptTabs(fresh(), {tabs: [{...native(1), id: uuid(0x100)}], now: at(1)});
  let rt = R.bind(R.initialize(R.empty(), S1), [[1, uuid(0x100)]]);
  const close = (tabId, removeInfo, runtime = rt) => R.classifyRemoval(runtime, session, {tabId, removeInfo});
  assert.deepEqual(close(1, {windowId: 1, isWindowClosing: false}), {action: 'close', tabId: uuid(0x100)});
  assert.deepEqual(close(1, {windowId: 1, isWindowClosing: true}), {action: 'ignore', reason: 'window-closing'});
  assert.deepEqual(close(1, undefined), {action: 'ignore', reason: 'missing-info'});
  assert.deepEqual(close(1, {windowId: 1}), {action: 'ignore', reason: 'missing-info'});
  assert.deepEqual(close(2, {windowId: 1, isWindowClosing: false}), {action: 'ignore', reason: 'unbound'});
  const replaced = R.applyReplacement(rt, {addedTabId: 5, removedTabId: 1});
  assert.deepEqual(replaced.runtime.bindings, [[5, uuid(0x100)]], 'hibernation keeps the logical UUID');
  assert.deepEqual(close(1, {windowId: 1, isWindowClosing: false}, replaced.runtime), {action: 'ignore', reason: 'replaced'});
  assert.deepEqual(close(5, {windowId: 1, isWindowClosing: false}, replaced.runtime), {action: 'close', tabId: uuid(0x100)});
  const closedSession = Model.closeTab(session, {tabId: uuid(0x100), now: at(2)}).session;
  assert.deepEqual(R.classifyRemoval(rt, closedSession, {tabId: 1, removeInfo: {isWindowClosing: false}}), {action: 'ignore', reason: 'not-active'});
});

test('replacement onto an already-bound ID is reported as a conflict without dropping either tab', () => {
  const rt = R.bind(R.initialize(R.empty(), S1), [[1, uuid(0x100)], [5, uuid(0x101)]]);
  const result = R.applyReplacement(rt, {addedTabId: 5, removedTabId: 1});
  assert.deepEqual(result.conflict, {tabId: uuid(0x101)});
  assert.deepEqual(result.runtime.bindings, [[5, uuid(0x100)]]);
  assert.equal(R.applyReplacement(rt, {addedTabId: 9, removedTabId: 3}).runtime, rt, 'unbound replacement is a no-op');
});

test('native open gate: only eligible http/https/about:blank, never already-linked or title-only tabs', () => {
  const tab = (url, extra = {}) => ({id: uuid(0x100), url, urlUnavailableReason: url === null ? 'legacy-title-only' : null, ...extra});
  assert.deepEqual(R.nativeOpenGate(core, tab('https://ok.example.test/'), {linked: false}), {allowed: true, reason: null});
  assert.deepEqual(R.nativeOpenGate(core, tab('about:blank'), {linked: false}), {allowed: true, reason: null});
  // Android policy extends the shared core's restoration gate without changing it.
  for (const url of ['vivaldi://startpage/', 'vivaldi://synthetic', 'chrome://synthetic/', 'chrome://synthetic/subpage#section', 'chrome-native://newtab/', 'chrome://vivaldi-webui/startpage', 'vivaldi://newtab']) {
    assert.deepEqual(R.nativeOpenGate(core, tab(url), {linked: false}), {allowed: true, reason: null}, url);
    assert.equal(core.restorationEligibility(url).eligible, false);
    assert.deepEqual(R.nativeOpenGate(core, tab(url), {linked: true}), {allowed:false, reason:'ALREADY_OPEN'});
  }
  for (const url of ['chrome-native://unsupported/', 'chrome-native://newtab/?x=1', 'file:///x', 'about:newtab', 'javascript:alert(1)', 'chrome-extension://synthetic/']) {
    assert.deepEqual(R.nativeOpenGate(core, tab(url), {linked: false}), {allowed: false, reason: 'UNSUPPORTED_SCHEME'}, url);
  }
  for (const url of ['vivaldi:synthetic','vivaldi:///synthetic','chrome://user@synthetic/','chrome://synthetic:123/','chrome://']) {
    assert.deepEqual(R.nativeOpenGate(core, tab(url), {linked:false}), {allowed:false, reason:'INVALID_URL'}, url);
  }
  assert.deepEqual(R.nativeOpenGate(core, tab(null), {linked: false}), {allowed: false, reason: 'URL_UNAVAILABLE'});
  assert.deepEqual(R.nativeOpenGate(core, tab('https://ok.example.test/'), {linked: true}), {allowed: false, reason: 'ALREADY_OPEN'});
});

test('runtime records are deterministic, bounded and never mutated', () => {
  const rt = Object.freeze(R.initialize(R.empty(), S1));
  const bound = R.bind(rt, [[9, uuid(3)], [2, uuid(1)]]);
  assert.deepEqual(bound.bindings, [[2, uuid(1)], [9, uuid(3)]], 'sorted by native ID');
  assert.deepEqual(rt.bindings, []);
  assert.ok(R.isRuntime(bound) && !R.isRuntime({scope: 5}));
});

test('a loading tab with an empty title never erases the saved title; real title changes still refresh', () => {
  const ids = idSource(0x100);
  let {session, runtime} = apply(fresh(), R.initialize(R.empty(), S1),
    R.plan(fresh(), R.initialize(R.empty(), S1), R.eligible([native(5)], {extensionBase: OWN}), {represent, core}), ids);
  const loading = R.plan(session, runtime, R.eligible([native(5, {title: ''})], {extensionBase: OWN}), {represent, core});
  assert.deepEqual(loading.refresh, [], 'empty observed title is "not known yet", not a change');
  const moved = R.plan(session, runtime, R.eligible([native(5, {title: '', url: 'https://moved.example.test/'})], {extensionBase: OWN}), {represent, core});
  assert.equal(moved.refresh.length, 1);
  ({session} = apply(session, runtime, moved, ids));
  assert.deepEqual([session.activeTabs[0].url, session.activeTabs[0].title], ['https://moved.example.test/', 'Synthetic native 5']);
  const renamed = R.plan(session, runtime, R.eligible([native(5, {title: 'New title', url: 'https://moved.example.test/'})], {extensionBase: OWN}), {represent, core});
  assert.equal(renamed.refresh[0].title, 'New title');
});

test('0.9.2 B: same address and title relinks to the Tree record before a Dynamic copy; a different title falls back to address matching', () => {
  const ids = idSource(0x900);
  let rt = R.initialize(R.empty(), S1);
  let session = fresh();
  ({session, runtime: rt} = apply(session, rt, R.plan(session, rt, R.eligible([native(1), native(2)], {extensionBase: OWN}), {represent, core}), ids));
  const [first, second] = session.activeTabs;
  // Put the first record in a Tree; the second record (same address and title) stays in Dynamic as a copy.
  session = Model.createFolder(session, {id: ids(), name: 'Tree', parentId: null, now: at(2)});
  const tree = session.folders.find(f => f.name === 'Tree');
  session = Model.moveTabs(session, {tabIds: [first.id], folderId: tree.id, now: at(2)});
  session = Model.refreshTab(session, {tabId: second.id, url: first.url, title: first.title, pinned: false, now: at(2)});
  rt = R.enterScope(rt, S2, session, at(3)).runtime;
  const plan = R.plan(session, rt, R.eligible([native(50, {url: first.url, title: first.title})], {extensionBase: OWN}), {represent, core});
  assert.equal(plan.relink.length, 1);
  assert.equal(plan.relink[0].tabId, first.id, 'the Tree record wins over the Dynamic copy');
  assert.equal(plan.why[50], 'relink-url-title');
  const other = R.plan(session, rt, R.eligible([native(51, {url: first.url, title: 'Changed title'})], {extensionBase: OWN}), {represent, core});
  assert.equal(other.why[51], 'relink-matched-saved', 'a changed title still relinks by address');
});

test('0.9.2 C: links to tabs that no longer exist are dropped; live links stay', () => {
  const rt = {...R.initialize(R.empty(), S1), bindings: [[1, 'a'], [2, 'b'], [3, 'c']], provisional: [2]};
  const {runtime, dropped} = R.pruneDead(rt, new Set([1, 3]));
  assert.deepEqual(runtime.bindings, [[1, 'a'], [3, 'c']]);
  assert.deepEqual(runtime.provisional, []);
  assert.deepEqual(dropped, [[2, 'b']]);
  assert.equal(R.pruneDead(runtime, new Set([1, 3])).runtime, runtime, 'nothing dead: same object');
});

test('restart Speed Dial aliases relink only one unambiguous non-new tab and retain saved address', () => {
 const ids=idSource(0x100);
 const first=R.initialize(R.empty(),S1);
 const a=native(1,{url:'chrome-native://newtab/',title:'Speed Dial'});
 const saved=apply(fresh(),first,R.plan(fresh(),first,[a],{represent,core}),ids).session;
 const rt=R.enterScope(first,S2).runtime;
 const b=native(42,{url:'chrome://vivaldi-webui/startpage',title:'Start Page'});
 const plan=R.plan(saved,rt,[b],{represent,core});
 assert.deepEqual(plan.relink,[{nativeId:42,tabId:saved.activeTabs[0].id,ambiguous:false}]);
 const bound=R.bind(rt,[[42,saved.activeTabs[0].id]]);
 const refresh=R.plan(saved,bound,[b],{represent,core}).refresh;
 assert.equal(refresh[0].url,a.url,'alias must not rewrite saved address');
 assert.equal(R.plan(saved,rt,[b,{...b,id:43}],{represent,core}).relink.length,0,'ambiguous aliases must not be guessed');
 assert.equal(R.plan(saved,{...rt,created:[42]},[b],{represent,core}).relink.length,0,'newly created alias must not steal a saved record');
});
