'use strict';
/* PR #39 regressions: portable export/import with rollback, invalid imports,
 * stale previews, exact-URL relinking with ambiguous duplicates, and stack
 * import from the live native stacks read on request. Synthetic tabs only; native tab
 * creation and activation are recorded, removal runs only on a confirmed
 * Close (issue #45 D1), movement and grouping are trapped. */
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const {EXT, core, idSource} = require('./session-helpers.cjs');
const Model = require(path.join(EXT, 'manager-session-model.js')).create(core);
const Runtime = require(path.join(EXT, 'manager-session-runtime.js'));
const Store = require(path.join(EXT, 'manager-session-store.js'));
const Service = require(path.join(EXT, 'manager-session-service.js'));

const OWN = 'chrome-extension://synthetic-ext/';
const KEY = 'arboraAndroidSessionV1';
const url = name => `https://${name}.example.test/`;
const nativeTab = (id, name, extra = {}) => ({id, windowId: 1, index: id, groupId: -1, url: url(name),
  title: `Synthetic ${name}`, pinned: false, incognito: false, ...extra});

/** A live native stack as manager-background.js rawLive() reports it. */
const stack = (title, tabIds, metadataAvailable = true) => ({key: '1:' + title, title, metadataAvailable, tabIds});

function browser({tabs = [], stacks = []} = {}) {
  const storage = {};
  const env = {tabs, stacks, storage, scope: 'b5000000-0000-4000-8000-000000000001', writes: [],
    calls: {create: [], update: [], remove: [], forbidden: []}};
  const forbidden = name => () => { env.calls.forbidden.push(name); throw Error('forbidden'); };
  env.chrome = {
    storage: {local: {
      async get(key) { return {[key]: structuredClone(env.storage[key])}; },
      async set(values) { if (env.failNextSet) { const why = env.failNextSet; env.failNextSet = null; throw Error(why); } env.writes.push(...Object.keys(values)); Object.assign(env.storage, structuredClone(values)); }}},
    tabs: {
      async create(props) { env.calls.create.push(props); return nativeTab(9000 + env.calls.create.length, 'created', {url: props.url}); },
      async update(id, props) { env.calls.update.push([id, props]); return {id}; },
      async get(id) { const tab = env.tabs.find(t => t.id === id); if (!tab) throw Error('No tab with id: ' + id); return {...tab}; },
      async remove(...ids) { for (const id of [].concat(...ids)) { env.calls.remove.push(id); env.tabs = env.tabs.filter(t => t.id !== id); } },
      move: forbidden('tabs.move'), group: forbidden('tabs.group'), ungroup: forbidden('tabs.ungroup')},
    tabGroups: {update: forbidden('tabGroups.update'), move: forbidden('tabGroups.move')}
  };
  env.newId = idSource(0x1000);
  env.clock = Date.parse('2026-11-16T00:00:00.000Z');
  const now = () => new Date(env.clock += 1000).toISOString();
  env.worker = () => {
    const store = Store.create({storage: env.chrome.storage.local, core, model: Model, runtime: Runtime, newId: env.newId, now});
    return Service.create({chrome: env.chrome, core, model: Model, runtime: Runtime, store, extensionBase: OWN,
      browserScope: async () => env.scope,
      observe: async () => ({tabs: structuredClone(env.tabs), stacks: structuredClone(env.stacks), metadataAvailable: true, queriedTabs: env.tabs.length}),
      newId: env.newId, now});
  };
  env.restartBrowser = () => { env.scope = env.scope.slice(0, -1) + String(Number(env.scope.at(-1)) + 1); };
  env.noNative = () => assert.deepEqual([env.calls.create, env.calls.update, env.calls.forbidden], [[], [], []], 'no native tab opened, activated, moved or closed');
  return env;
}
const ids = session => session.activeTabs.map(t => t.id).sort();
const byUrl = (session, u) => session.activeTabs.filter(t => t.url === u);

test('portable export, file import (replace) and rollback round-trip without native effects', async () => {
  const env = browser({tabs: [nativeTab(1, 'a'), nativeTab(2, 'b'), nativeTab(3, 'b')]});
  const svc = env.worker();
  const start = (await svc.state()).session;
  const work = (await svc.command({type: 'CREATE_FOLDER', name: 'Work', parentId: null})).result.folderId;
  await svc.command({type: 'MOVE_TABS', tabIds: [start.activeTabs[0].id], folderId: work});
  await svc.command({type: 'CLOSE_TAB', tabId: start.activeTabs[2].id, confirmed: true});
  assert.deepEqual(env.calls.remove, [3], 'confirmed Close closes the one linked native tab (issue #45 D1)');
  const exported = await svc.sessionFiles({type: 'EXPORT', source: 'active'});
  const original = core.deserializeSession(exported.canonical);
  assert.match(exported.name, /^arbora-session-[0-9a-f-]+\.json$/);
  assert.deepEqual([original.folders.length, original.activeTabs.length, original.closedTabs.length], [2, 2, 1]);

  // Diverge, then import the exported file.
  await svc.command({type: 'CREATE_FOLDER', name: 'Later', parentId: null});
  const diverged = env.storage[KEY].session;
  const preview = await svc.sessionFiles({type: 'PREVIEW', source: 'file', canonical: exported.canonical});
  assert.deepEqual([preview.folders, preview.active, preview.closed, preview.expectedRevision], [2, 2, 1, diverged.revision]);
  await svc.sessionFiles({type: 'REPLACE', source: 'file', canonical: exported.canonical, expectedRevision: preview.expectedRevision, confirmed: true});
  const imported = env.storage[KEY];
  assert.equal(imported.session.revision, diverged.revision + 1, 'replacement is a new monotonic revision');
  assert.deepEqual(imported.session.folders, original.folders, 'imported folders keep their logical IDs');
  assert.deepEqual(imported.session.activeTabs, original.activeTabs, 'imported tabs keep their logical IDs and order');
  assert.deepEqual(imported.session.closedTabs, original.closedTabs);
  assert.equal(imported.runtime.bindings.length, 2, 'same IDs and URLs keep verified local bindings; the closed tab was unbound at Close');
  assert.equal(core.deserializeSession(imported.rollback).revision, diverged.revision, 'previous Tree kept for rollback');
  assert.equal((await svc.state()).session.activeTabs.length, 2, 'refresh after import adopts nothing');

  // Roll back to the pre-import Tree.
  const back = await svc.sessionFiles({type: 'PREVIEW', source: 'rollback'});
  await svc.sessionFiles({type: 'REPLACE', source: 'rollback', expectedRevision: back.expectedRevision, confirmed: true});
  const restored = env.storage[KEY].session;
  assert.deepEqual(restored.folders, diverged.folders);
  assert.deepEqual(restored.activeTabs, diverged.activeTabs);
  assert.ok(restored.revision > imported.session.revision);
  // A worker restart reloads the restored Tree and its rollback copy intact.
  const again = await env.worker().sessionFiles({type: 'LIST'});
  assert.equal(again.rollback, true);
  assert.deepEqual((await env.worker().state()).session.folders, diverged.folders);
  env.noNative();
});

test('named copies save, list, export and replace by ID; removal is explicit', async () => {
  const env = browser({tabs: [nativeTab(1, 'a')]});
  const svc = env.worker();
  await svc.state();
  await svc.sessionFiles({type: 'SAVE', name: 'Before travel'});
  await assert.rejects(svc.sessionFiles({type: 'SAVE', name: 'bad‮name'}), /visible name/);
  const list = await svc.sessionFiles({type: 'LIST'});
  assert.deepEqual(list.entries.map(e => e.name), ['Before travel']);
  const {id} = list.entries[0];
  const saved = (await svc.sessionFiles({type: 'EXPORT', source: 'named', id})).canonical;
  await svc.command({type: 'CREATE_FOLDER', name: 'After', parentId: null});
  const p = await svc.sessionFiles({type: 'PREVIEW', source: 'named', id});
  await svc.sessionFiles({type: 'REPLACE', source: 'named', id, expectedRevision: p.expectedRevision, confirmed: true});
  assert.deepEqual(env.storage[KEY].session.folders, core.deserializeSession(saved).folders);
  await svc.sessionFiles({type: 'REMOVE', id});
  assert.deepEqual((await svc.sessionFiles({type: 'LIST'})).entries.map(e => e.automatic), [true], 'only the automatic save from before the replace is left');
  await assert.rejects(svc.sessionFiles({type: 'EXPORT', source: 'named', id}), /unavailable/);
  env.noNative();
});

test('automatic saves: made before every replace, only the 5 newest are kept, manual saves are never removed', async () => {
  const env = browser({tabs: [nativeTab(1, 'a')]});
  const svc = env.worker();
  await svc.state();
  const canonical = (await svc.sessionFiles({type: 'EXPORT', source: 'active'})).canonical;
  for (let i = 0; i < 30; i++) await svc.sessionFiles({type: 'SAVE', name: 'Mine ' + i});
  await assert.rejects(svc.sessionFiles({type: 'SAVE', name: 'One too many'}), /Export or remove/);
  const replace = async () => {
    const {expectedRevision} = await svc.sessionFiles({type: 'PREVIEW', source: 'file', canonical});
    return svc.sessionFiles({type: 'REPLACE', source: 'file', canonical, expectedRevision, confirmed: true});
  };
  let before;
  for (let i = 0; i < 7; i++) {
    await svc.command({type: 'CREATE_FOLDER', name: 'Step ' + i, parentId: null});
    before = env.storage[KEY].session;
    await replace();
  }
  const {entries} = await svc.sessionFiles({type: 'LIST'});
  const automatic = entries.filter(e => e.automatic);
  assert.equal(automatic.length, 5);
  assert.equal(entries.length, 35);
  assert.match(automatic[0].name, /^Before import, \d{1,2} \p{L}+$/u);
  const newest = core.deserializeSession((await svc.sessionFiles({type: 'EXPORT', source: 'named', id: automatic[0].id})).canonical);
  assert.deepEqual(newest, before, 'the newest one is the session as it was just before the replace');
});

test('if the automatic save fails, the replace does not run', async () => {
  const env = browser({tabs: [nativeTab(1, 'a')]});
  const svc = env.worker();
  await svc.state();
  const canonical = (await svc.sessionFiles({type: 'EXPORT', source: 'active'})).canonical;
  await svc.command({type: 'CREATE_FOLDER', name: 'Keep me', parentId: null});
  const {expectedRevision} = await svc.sessionFiles({type: 'PREVIEW', source: 'file', canonical});
  const before = structuredClone(env.storage[KEY]);
  env.failNextSet = 'QUOTA_BYTES quota exceeded';
  await assert.rejects(svc.sessionFiles({type: 'REPLACE', source: 'file', canonical, expectedRevision, confirmed: true}), /save your current session first.*nothing was changed/);
  assert.deepEqual(env.storage[KEY], before);
});

test('invalid or unconfirmed imports change nothing: Tree, rollback and bindings stay intact', async () => {
  const env = browser({tabs: [nativeTab(1, 'a')]});
  const svc = env.worker();
  await svc.state();
  const good = (await svc.sessionFiles({type: 'EXPORT', source: 'active'})).canonical;
  const parsed = JSON.parse(good);
  const before = structuredClone(env.storage[KEY]);
  const writes = env.writes.length;
  const bad = [
    'not json', '', '{}', JSON.stringify({...parsed, kind: 'something-else'}), JSON.stringify({...parsed, schemaVersion: 2}),
    JSON.stringify({...parsed, activeTabs: [{...parsed.activeTabs[0], url: 'javascript:alert(1)'}]}),
    JSON.stringify({...parsed, activeTabs: [{...parsed.activeTabs[0], folderId: 'missing-folder'}]}),
    JSON.stringify({...parsed, activeTabs: [parsed.activeTabs[0], parsed.activeTabs[0]]}),
    JSON.stringify(parsed).replace(/}$/, ',"extra":true}')];
  for (const canonical of bad) {
    await assert.rejects(svc.sessionFiles({type: 'PREVIEW', source: 'file', canonical}), /valid Arbora v1 session/, canonical.slice(0, 40));
    await assert.rejects(svc.sessionFiles({type: 'REPLACE', source: 'file', canonical, expectedRevision: before.session.revision, confirmed: true}),
      /valid Arbora v1 session/);
  }
  await assert.rejects(svc.sessionFiles({type: 'REPLACE', source: 'file', canonical: good, expectedRevision: before.session.revision}), /Confirm the preview/);
  await assert.rejects(svc.sessionFiles({type: 'REPLACE', source: 'rollback', expectedRevision: before.session.revision, confirmed: true}), /unavailable/);
  await assert.rejects(svc.sessionFiles({type: 'NOPE'}), /Unsupported/);
  assert.deepEqual(env.storage[KEY], before);
  assert.equal(env.writes.length, writes, 'no storage write at all');
  env.noNative();
});

test('stale previews are refused: Tree changes after preview block replace, relink and stack import', async () => {
  const tabs = [nativeTab(1, 'a'), nativeTab(2, 'b')];
  const env = browser({tabs, stacks: [stack('Stack', [1, 2])]});
  const svc = env.worker();
  await svc.state();
  const exported = (await svc.sessionFiles({type: 'EXPORT', source: 'active'})).canonical;
  const filePreview = await svc.sessionFiles({type: 'PREVIEW', source: 'file', canonical: exported});
  const structure = await svc.nativeReview({type: 'PREVIEW_STRUCTURE'});
  assert.equal(structure.count, 2);
  await svc.command({type: 'CREATE_FOLDER', name: 'Changed meanwhile', parentId: null});
  const before = structuredClone(env.storage[KEY]);
  await assert.rejects(svc.sessionFiles({type: 'REPLACE', source: 'file', canonical: exported, expectedRevision: filePreview.expectedRevision, confirmed: true}),
    /changed\. Preview again/);
  await assert.rejects(svc.nativeReview({type: 'IMPORT_STRUCTURE', token: structure.token, expectedRevision: structure.expectedRevision, confirmed: true}),
    /changed\. Preview again/);
  // Same revision but changed live stacks also invalidate the stack preview.
  const fresh = await svc.nativeReview({type: 'PREVIEW_STRUCTURE'});
  env.stacks = [stack('Renamed in Vivaldi', [1, 2])];
  await assert.rejects(svc.nativeReview({type: 'IMPORT_STRUCTURE', token: fresh.token, expectedRevision: fresh.expectedRevision, confirmed: true}),
    /changed\. Preview again/);
  // Relink: the observed tabs change between preview and confirm.
  env.restartBrowser();
  const relink = await svc.nativeReview({type: 'PREVIEW_RELINK'});
  assert.equal(relink.count, 2);
  env.tabs = [nativeTab(5, 'a'), nativeTab(6, 'b')];
  await assert.rejects(svc.nativeReview({type: 'RELINK', token: relink.token, expectedRevision: relink.expectedRevision, confirmed: true}),
    /changed\. Preview again/);
  await assert.rejects(svc.nativeReview({type: 'RELINK', token: relink.token, expectedRevision: relink.expectedRevision}), /changed\. Preview again/);
  const after = env.storage[KEY];
  assert.deepEqual(after.session, before.session, 'no stale action changed the Tree');
  assert.deepEqual(after.runtime.bindings, [], 'no stale relink bound anything');
  env.noNative();
});

test('restart relinks by shared order/URL matching; unmatched tabs wait through the settle time', async () => {
  const env = browser({tabs: [nativeTab(1, 'a'), nativeTab(2, 'b'), nativeTab(3, 'c'), nativeTab(4, 'c'), nativeTab(5, 'd')]});
  const svc = env.worker();
  const before = (await svc.state()).session;
  env.restartBrowser();
  env.tabs = [nativeTab(11, 'a'), nativeTab(12, 'b'), nativeTab(13, 'b'), nativeTab(14, 'c'),
    nativeTab(15, 'd-changed', {title: 'Synthetic d'}), nativeTab(16, 'e'),
    nativeTab(17, 'loading', {url: url('x'), pendingUrl: url('a')})];
  const state = await svc.state();
  assert.deepEqual(state.session, before, 'the Tree is unchanged: no adoption, no removal');
  assert.deepEqual(before.activeTabs.map(t => state.links[t.id]), ['linked', 'linked', 'linked', 'unlinked', 'unlinked'],
    'a, b and one c relink; the second c and d show not open');
  assert.deepEqual(state.onDevice, []);
  assert.equal(state.pendingNativeTabs, 4, 'three unmatched tabs and one loading tab wait');
  assert.deepEqual((await svc.state()).session, state.session);
  // The relinked c tab closing on its own in Vivaldi is a verified individual close.
  env.tabs = env.tabs.filter(t => t.id !== 14);
  await svc.onRemoved(14, {windowId: 1, isWindowClosing: false});
  const closed = (await svc.state()).session;
  assert.equal(closed.closedTabs.length, 1);
  assert.equal(closed.closedTabs[0].url, url('c'));
  assert.equal(closed.activeTabs.length, 4);
  env.noNative();
});

test('a tab Vivaldi reports late links to its saved record automatically', async () => {
  const env = browser({tabs: [nativeTab(1, 'a'), nativeTab(2, 'b'), nativeTab(3, 'c')]});
  const svc = env.worker();
  const before = (await svc.state()).session;
  env.restartBrowser();
  env.tabs = [nativeTab(11, 'a')]; // a partial report
  let state = await svc.state();
  assert.deepEqual(before.activeTabs.map(t => state.links[t.id]), ['linked', 'unlinked', 'unlinked']);
  env.tabs.push(nativeTab(12, 'b'), nativeTab(13, 'c'));
  state = await svc.state();
  assert.deepEqual(before.activeTabs.map(t => state.links[t.id]), ['linked', 'linked', 'linked']);
  assert.deepEqual(state.session, before);
  env.noNative();
});

test('stack import from live native stacks preserves logical IDs, uses browser links and never touches native tabs', async () => {
  // Vivaldi's order: c, a, b, dup, dup, solo. All six are linked when the Tree first adopts them.
  const live = [nativeTab(1, 'a', {index: 1}), nativeTab(2, 'b', {index: 2}), nativeTab(3, 'c', {index: 0}),
    nativeTab(4, 'dup', {index: 3}), nativeTab(5, 'dup', {index: 4}), nativeTab(6, 'solo', {index: 5})];
  const env = browser({tabs: live});
  const svc = env.worker();
  const before = (await svc.state()).session;
  // Stack "Research" = a, c (+ a native ID Vivaldi no longer reports); a stack whose name is unavailable = b and one dup.
  env.stacks = [stack('Research', [1, 3, 36]), stack('Untitled stack', [2, 4], false)];
  const preview = await svc.nativeReview({type: 'PREVIEW_STRUCTURE'});
  assert.deepEqual(preview.groups, [{name: 'Research', count: 2}, {name: 'Unnamed Vivaldi stack', count: 2}]);
  assert.equal(preview.count, 4);
  assert.equal(preview.observedTabs, 6);
  await assert.rejects(svc.nativeReview({type: 'IMPORT_STRUCTURE', token: preview.token, expectedRevision: preview.expectedRevision}), /Preview again/);
  const out = await svc.nativeReview({type: 'IMPORT_STRUCTURE', token: preview.token, expectedRevision: preview.expectedRevision, confirmed: true});
  assert.equal(out.count, 4);
  const after = env.storage[KEY].session;
  assert.deepEqual(ids(after), ids(before), 'same logical tab IDs; nothing added or removed');
  assert.equal(after.revision, before.revision + 1);
  const parent = after.folders.find(f => f.name === 'Imported Vivaldi stacks');
  assert.equal(parent.type, 'tree');
  const research = after.folders.find(f => f.name === 'Research');
  const unnamed = after.folders.find(f => f.name === 'Unnamed Vivaldi stack');
  assert.deepEqual([research.parentId, unnamed.parentId], [parent.id, parent.id]);
  const inFolder = id => after.activeTabs.filter(t => t.folderId === id).sort((x, y) => x.order - y.order).map(t => t.url);
  assert.deepEqual(inFolder(research.id), [url('c'), url('a')], 'Vivaldi stack order is kept');
  assert.deepEqual(inFolder(unnamed.id), [url('b'), url('dup')], 'a linked duplicate moves exactly; its twin stays');
  assert.deepEqual(inFolder(after.inboxId), [url('dup'), url('solo')], 'unstacked tabs stay put');
  for (const t of before.activeTabs) {
    const moved = after.activeTabs.find(x => x.id === t.id);
    assert.deepEqual([moved.url, moved.title], [t.url, t.title], 'tab evidence unchanged');
  }
  assert.ok(core.deserializeSession(env.storage[KEY].rollback), 'the pre-import Tree is kept for rollback');
  assert.deepEqual([...new Set(env.writes)], [KEY], 'only the Arbora session key is written');
  env.noNative();
});

test('stack import with no native stacks reports zero and changes nothing', async () => {
  const env = browser({tabs: [nativeTab(1, 'a')]});
  const svc = env.worker();
  await svc.state();
  const before = structuredClone(env.storage[KEY]);
  const preview = await svc.nativeReview({type: 'PREVIEW_STRUCTURE'});
  assert.deepEqual([preview.count, preview.groups], [0, []]);
  const out = await svc.nativeReview({type: 'IMPORT_STRUCTURE', token: preview.token, expectedRevision: preview.expectedRevision, confirmed: true});
  assert.equal(out.count, 0);
  assert.deepEqual(env.storage[KEY], before);
  env.noNative();
});

test('Inbox cleanup previews matching excess rows, protects filed and observed copies, and keeps rollback', async () => {
  const tabs = [nativeTab(1, 'a'), nativeTab(2, 'a'), nativeTab(3, 'a'), nativeTab(4, 'b'),
    nativeTab(5, 'b'), nativeTab(6, 'c'), nativeTab(7, 'c'), nativeTab(8, 'a', {title: 'Older title'})];
  const env = browser({tabs});
  let svc = env.worker();
  const initial = (await svc.state()).session;
  const a = byUrl(initial, url('a'));
  const work = (await svc.command({type: 'CREATE_FOLDER', name: 'Arbora Test', parentId: null})).result.folderId;
  await svc.command({type: 'MOVE_TABS', tabIds: [a[1].id], folderId: work});
  env.restartBrowser();
  env.tabs = [nativeTab(101, 'a'), nativeTab(102, 'b')];
  svc = env.worker();
  const before = (await svc.state()).session;
  const preview = await svc.nativeReview({type: 'PREVIEW_INBOX_CLEANUP'});
  assert.equal(preview.count, 3);
  assert.deepEqual(preview.groups.map(g => [g.url, g.count, g.observed]), [[url('a'), 2, 1], [url('b'), 1, 1]]);
  const apply = {type: 'APPLY_INBOX_CLEANUP', expectedRevision: preview.expectedRevision, token: preview.token,
    groupKeys: [preview.groups[0].key], confirmed: true};
  await assert.rejects(svc.nativeReview({...apply, confirmed:false}), /Preview again/);
  env.tabs.push(nativeTab(103, 'a'));
  await assert.rejects(svc.nativeReview(apply), /Preview again/);
  env.tabs.pop();
  const saved = await svc.nativeReview(apply);
  assert.equal(saved.count, 2);
  const record = env.storage[KEY];
  assert.deepEqual(byUrl(record.session, url('a')).map(t => t.id).sort(), [a[1].id, a[3].id].sort());
  assert.equal(record.session.activeTabs.find(t => t.id === a[1].id).folderId, work);
  assert.equal(byUrl(record.session, url('b')).length, 2);
  assert.equal(byUrl(record.session, url('c')).length, 2, 'unobserved addresses are outside cleanup');
  assert.deepEqual(record.session.closedTabs, before.closedTabs);
  assert.deepEqual(core.deserializeSession(record.rollback), before);
  assert.deepEqual((await svc.state()).session, record.session);
  const back = await svc.sessionFiles({type: 'PREVIEW', source: 'rollback'});
  await svc.sessionFiles({type: 'REPLACE', source: 'rollback', expectedRevision: back.expectedRevision, confirmed: true});
  assert.deepEqual(env.storage[KEY].session.activeTabs, before.activeTabs);
  env.noNative();
});

test('reset and rescan rebuilds 59 managed tabs out of 60 observed, keeps Closed Tabs and preserves folders', async () => {
  const native = Array.from({length: 72}, (_, i) => nativeTab(i + 1, i < 2 ? 'duplicate' : 'n' + i));
  const env = browser({tabs: native});
  let svc = env.worker();
  const initial = (await svc.state()).session;
  const folder = (await svc.command({type: 'CREATE_FOLDER', name: 'Arbora Test', parentId: null})).result.folderId;
  const filed = initial.activeTabs[0].id;
  await svc.command({type: 'MOVE_TABS', tabIds: [filed], folderId: folder});
  const closed = await svc.command({type: 'CLOSE_TAB', tabId: initial.activeTabs.at(-1).id, confirmed: true});
  assert.deepEqual(env.calls.remove, [72]);
  await svc.sessionFiles({type: 'SAVE', name: 'Pre-reset copy'});
  env.restartBrowser();
  env.tabs = [...native.slice(0, 59).map(tab => ({...tab, id:tab.id + 100})),
    nativeTab(999, 'dashboard', {url: OWN + 'dashboard.html'})];
  svc = env.worker();
  const preview = await svc.nativeReview({type: 'PREVIEW_BROWSER_RESET'});
  assert.deepEqual([preview.observed, preview.eligible, preview.excluded, preview.removed, preview.closed], [60, 59, 1, 12, 1]);
  assert.equal(preview.blocked, null);
  const apply = {type:'APPLY_BROWSER_RESET', token:preview.token, expectedRevision:preview.expectedRevision, confirmed:true};
  await assert.rejects(svc.nativeReview({...apply, confirmed:false}), /Preview again/);
  env.tabs[20] = {...env.tabs[20], url:url('new')};
  await assert.rejects(svc.nativeReview(apply), /Preview again/);
  env.tabs[20] = {...native[20], id:native[20].id + 100};
  const result = await svc.nativeReview(apply);
  assert.equal(result.count, 59);
  const after = await svc.state();
  assert.equal(after.session.activeTabs.length, 59);
  assert.equal(after.session.closedTabs.length, 1, 'reset keeps Closed Tabs untouched (issue #45 D2)');
  assert.equal(after.session.closedTabs[0].id, closed.session.closedTabs[0].id);
  assert.equal(after.session.activeTabs.find(tab => tab.id === filed).folderId, folder);
  assert.equal(byUrl(after.session, url('duplicate')).length, 2);
  assert.deepEqual((await svc.sessionFiles({type:'LIST'})).entries.map(e => e.automatic), [true, false], 'the reset saved the session first');
  assert.deepEqual(core.deserializeSession(env.storage[KEY].rollback), closed.session);
  assert.equal(env.storage[KEY].runtime.bindings.length, 59);
  env.noNative();
});

test('reset blocks a missing or unsettled browser inventory and keeps the canonical Tree', async () => {
  const env = browser({tabs: [nativeTab(1, 'a')]});
  const svc = env.worker();
  await svc.state();
  const before = structuredClone(env.storage[KEY]);
  for (const [tabs, message] of [[[], /any eligible/], [[nativeTab(3, 'loading', {pendingUrl:url('b')})], /settled/]]) {
    env.tabs = tabs;
    const p = await svc.nativeReview({type: 'PREVIEW_BROWSER_RESET'});
    assert.match(p.blocked, message);
    await assert.rejects(svc.nativeReview({type: 'APPLY_BROWSER_RESET', token:p.token,
      expectedRevision:p.expectedRevision, confirmed:true}), message);
    assert.deepEqual(env.storage[KEY], before);
  }
  env.noNative();
});

test('#70 Import native stacks: saves first, starts clean, one Tree with a folder per stack in Vivaldi order', async () => {
  // Vivaldi's order: a (Work), b (no stack), c (Work), d (stack without a name).
  const live = [nativeTab(1, 'a', {index: 0}), nativeTab(2, 'b', {index: 1}), nativeTab(3, 'c', {index: 2}), nativeTab(4, 'd', {index: 3})];
  const env = browser({tabs: live});
  const svc = env.worker();
  const first = (await svc.state()).session;
  await svc.command({type: 'CREATE_FOLDER', name: 'My old Tree', parentId: null});
  const before = (await svc.state()).session;
  env.stacks = [stack('Work', [1, 3]), stack('Untitled stack', [4], false)];
  const preview = await svc.nativeReview({type: 'PREVIEW_STACK_IMPORT'});
  assert.deepEqual(preview.stacks, [{name: 'Work', count: 2}, {name: 'Unnamed Vivaldi stack', count: 1}]);
  assert.deepEqual([preview.loose, preview.eligible, preview.removedTrees, preview.removedSaved, preview.short, preview.blocked],
    [1, 4, 1, 0, false, null]);
  assert.equal(preview.fresh, false, 'a Tree of the user’s would be lost: no first-run offer');
  assert.deepEqual(env.storage[KEY].session, before, 'the preview changes nothing');
  await assert.rejects(svc.nativeReview({type: 'APPLY_STACK_IMPORT', token: preview.token, expectedRevision: preview.expectedRevision}), /Preview again/);
  const out = await svc.nativeReview({type: 'APPLY_STACK_IMPORT', token: preview.token, expectedRevision: preview.expectedRevision, confirmed: true});
  assert.equal(out.count, 4);
  const after = env.storage[KEY].session;
  assert.deepEqual(ids(after), ids(first), 'linked tabs keep their IDs');
  assert.deepEqual(after.closedTabs, before.closedTabs);
  assert.equal(after.folders.some(f => f.name === 'My old Tree'), false, 'old Trees are gone');
  const tree = after.folders.find(f => f.name === 'Imported from Vivaldi');
  assert.equal(tree.type, 'tree');
  const work = after.folders.find(f => f.name === 'Work'), unnamed = after.folders.find(f => f.name === 'Unnamed Vivaldi stack');
  assert.deepEqual([work.parentId, unnamed.parentId], [tree.id, tree.id]);
  assert.equal(after.folders.length, 4, 'Dynamic, the new Tree and two stack folders');
  const urlOf = id => after.activeTabs.find(t => t.id === id)?.url;
  const children = after.mixedOrder.find(e => e.folderId === tree.id).children;
  assert.deepEqual(children.map(id => id === work.id ? 'Work' : id === unnamed.id ? 'Unnamed' : urlOf(id)), ['Work', url('b'), 'Unnamed']);
  const inFolder = id => after.activeTabs.filter(t => t.folderId === id).sort((x, y) => x.order - y.order).map(t => t.url);
  assert.deepEqual(inFolder(work.id), [url('a'), url('c')]);
  assert.deepEqual(inFolder(unnamed.id), [url('d')]);
  assert.deepEqual(inFolder(after.inboxId), [], 'Dynamic ends empty');
  const state = await svc.state();
  assert.ok(Object.values(state.links).every(v => v === 'linked'));
  const saved = await svc.sessionFiles({type: 'LIST'});
  assert.ok(saved.entries.some(e => e.automatic && /^Before stack import/.test(e.name)), 'the session was saved first');
  env.noNative();
});

test('#70 Import native stacks: a short read warns and applies only when accepted; changed stacks need a new preview', async () => {
  const env = browser({tabs: [1, 2, 3, 4, 5, 6].map(id => nativeTab(id, 't' + id))});
  const svc = env.worker();
  await svc.state();
  assert.equal((await svc.nativeReview({type: 'PREVIEW_STACK_IMPORT'})).fresh, true, 'a new installation: only open tabs, in Dynamic');
  env.tabs = env.tabs.slice(0, 2);
  const short = await svc.nativeReview({type: 'PREVIEW_STACK_IMPORT'});
  assert.deepEqual([short.short, short.lastSeen, short.eligible], [true, 6, 2]);
  const op = {type: 'APPLY_STACK_IMPORT', token: short.token, expectedRevision: short.expectedRevision, confirmed: true};
  await assert.rejects(svc.nativeReview(op), /far fewer tabs/);
  env.stacks = [stack('New', [1])];
  await assert.rejects(svc.nativeReview({...op, acceptShort: true}), /Preview again/);
  const again = await svc.nativeReview({type: 'PREVIEW_STACK_IMPORT'});
  const out = await svc.nativeReview({type: 'APPLY_STACK_IMPORT', token: again.token, expectedRevision: again.expectedRevision, confirmed: true, acceptShort: true});
  assert.equal(out.count, 2);
  assert.equal(env.storage[KEY].session.activeTabs.length, 2);
  env.noNative();
});
