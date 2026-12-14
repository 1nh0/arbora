'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const {EXT, core, uuid, at, idSource} = require('./session-helpers.cjs');
const Model = require(path.join(EXT, 'manager-session-model.js')).create(core);

const INBOX = uuid(1);
const fresh = () => Model.newSession({sessionId: uuid(9), inboxId: INBOX, createdAt: at(0)});
const obs = (n, extra = {}) => ({url: `https://site${n}.example.test/page`, title: `Synthetic ${n}`, pinned: false, ...extra});
const inFolder = (s, folderId) => s.activeTabs.filter(t => t.folderId === folderId).sort((a, b) => a.order - b.order);
const roots = s => s.folders.filter(f => f.parentId === null).sort((a, b) => a.order - b.order);

test('new session has a real Inbox and nothing logically unassigned', () => {
  const s = fresh();
  assert.equal(s.revision, 0);
  assert.deepEqual(s.folders.map(f => [f.id, f.type, f.name, f.order]), [[INBOX, 'inbox', 'Inbox', 0]]);
  assert.deepEqual(s.activeTabs, []);
});

test('adoption appends distinct UUIDs to Inbox, duplicates included, in one validated revision', () => {
  const ids = idSource(0x100);
  const tabs = [obs(1), obs(2), obs(1), {url: 'vivaldi://startpage/', title: 'Start Page', pinned: true}];
  const s = Model.adoptTabs(fresh(), {tabs: tabs.map(t => ({...t, id: ids()})), now: at(1)});
  assert.equal(s.revision, 1);
  assert.equal(s.updatedAt, at(1));
  const inbox = inFolder(s, INBOX);
  assert.deepEqual(inbox.map(t => t.order), [0, 1, 2, 3]);
  assert.equal(new Set(inbox.map(t => t.id)).size, 4, 'duplicate URLs keep distinct UUIDs');
  assert.equal(inbox[0].url, inbox[2].url);
  assert.equal(inbox[3].url, 'vivaldi://startpage/', 'Start Page is representable as non-restorable data');
  assert.deepEqual(inbox[3].metadata, {pinned: true}, 'pinned comes from observation evidence');
  assert.equal(inbox[3].urlUnavailableReason, null);
  assert.equal(core.restorationEligibility(inbox[3].url).eligible, false);
});

test('representTab accepts real browser pages, rejects unrepresentable URLs and reports title sanitising', () => {
  assert.deepEqual(Model.representTab(obs(1)), {ok: true, url: obs(1).url, title: 'Synthetic 1', pinned: false, sanitized: false});
  assert.equal(Model.representTab({url: 'chrome://newtab/', title: 'New tab'}).ok, true);
  for (const url of ['', undefined, 'data:text/html,x', 'javascript:alert(1)', 'file:///synthetic', 'not a url',
    'https://big.example.test/' + 'x'.repeat(17000)]) {
    const r = Model.representTab({url, title: 'x'});
    assert.equal(r.ok, false, String(url).slice(0, 30));
    assert.ok(['URL_MISSING', 'URL_UNREPRESENTABLE'].includes(r.reason));
  }
  const spoof = Model.representTab({url: 'https://a.example.test/', title: 'Invoice\u202Egnp.exe'});
  assert.deepEqual([spoof.ok, spoof.title, spoof.sanitized], [true, 'Invoicegnp.exe', true]);
  const long = Model.representTab({url: 'https://a.example.test/', title: '😀'.repeat(300)});
  assert.equal(long.sanitized, true);
  assert.ok(long.title.length <= core.LIMITS.titleChars && !/[\uD800-\uDBFF]$/.test(long.title), 'no split surrogate');
  const emoji = Model.representTab({url: 'https://a.example.test/', title: 'Family 👨‍👩‍👧'});
  assert.deepEqual([emoji.title, emoji.sanitized], ['Family 👨‍👩‍👧', false], 'valid emoji ZWJ sequences untouched');
  assert.deepEqual(Model.representTab({url: 'https://a.example.test/', title: undefined}).title, '');
});

test('Trees, nested folders, rename, reorder and move keep contiguous orders; Inbox is protected', () => {
  let s = Model.createFolder(fresh(), {id: uuid(10), name: 'Work', parentId: null, now: at(1)});
  s = Model.createFolder(s, {id: uuid(11), name: 'Home', parentId: null, now: at(2)});
  s = Model.createFolder(s, {id: uuid(12), name: 'Projects', parentId: uuid(10), now: at(3)});
  s = Model.createFolder(s, {id: uuid(13), name: 'Archive', parentId: uuid(10), now: at(4)});
  s = Model.createFolder(s, {id: uuid(14), name: 'Deep', parentId: uuid(12), now: at(5)});
  assert.deepEqual(roots(s).map(f => [f.name, f.type, f.order]), [['Inbox', 'inbox', 0], ['Work', 'tree', 1], ['Home', 'tree', 2]]);
  assert.equal(s.folders.find(f => f.id === uuid(14)).type, 'folder');
  s = Model.reorderFolder(s, {folderId: uuid(11), direction: -1, now: at(6)});
  assert.deepEqual(roots(s).map(f => f.name), ['Inbox', 'Home', 'Work']);
  assert.throws(() => Model.reorderFolder(s, {folderId: uuid(11), direction: -1, now: at(7)}), {code: 'INBOX_PROTECTED'});
  s = Model.reorderFolder(s, {folderId: uuid(13), direction: -1, now: at(7)});
  assert.deepEqual(s.folders.filter(f => f.parentId === uuid(10)).sort((a, b) => a.order - b.order).map(f => f.name), ['Archive', 'Projects']);
  s = Model.renameFolder(s, {folderId: uuid(12), name: '  Renamed  ', now: at(8)});
  assert.equal(s.folders.find(f => f.id === uuid(12)).name, 'Renamed');
  s = Model.moveFolder(s, {folderId: uuid(12), parentId: uuid(11), now: at(9)});
  assert.deepEqual(s.folders.filter(f => f.parentId === uuid(10)).map(f => [f.name, f.order]), [['Archive', 0]]);
  assert.equal(s.folders.find(f => f.id === uuid(14)).parentId, uuid(12), 'subtree moves with its folder');
  assert.throws(() => Model.moveFolder(s, {folderId: uuid(12), parentId: uuid(14), now: at(10)}), {code: 'CYCLE'});
  assert.throws(() => Model.moveFolder(s, {folderId: uuid(10), parentId: uuid(11), now: at(10)}), {code: 'TREE_IS_ROOT'});
  assert.throws(() => Model.renameFolder(s, {folderId: INBOX, name: 'Mine', now: at(10)}), {code: 'INBOX_PROTECTED'});
  assert.throws(() => Model.moveFolder(s, {folderId: INBOX, parentId: uuid(10), now: at(10)}), {code: 'INBOX_PROTECTED'});
  assert.throws(() => Model.createFolder(s, {id: uuid(15), name: '   ', parentId: null, now: at(10)}), {code: 'INVALID_NAME'});
  assert.throws(() => Model.createFolder(s, {id: uuid(15), name: 'x', parentId: uuid(99), now: at(10)}), {code: 'FOLDER_NOT_FOUND'});
});

test('only empty non-Inbox folders can be deleted; siblings are compacted', () => {
  let s = Model.createFolder(fresh(), {id: uuid(10), name: 'A', parentId: null, now: at(1)});
  s = Model.createFolder(s, {id: uuid(11), name: 'B', parentId: null, now: at(2)});
  s = Model.adoptTabs(s, {tabs: [{...obs(1), id: uuid(0x100)}], now: at(3)});
  s = Model.moveTabs(s, {tabIds: [uuid(0x100)], folderId: uuid(11), now: at(4)});
  assert.throws(() => Model.deleteEmptyFolder(s, {folderId: uuid(11), now: at(5)}), {code: 'FOLDER_NOT_EMPTY'});
  assert.throws(() => Model.deleteEmptyFolder(s, {folderId: INBOX, now: at(5)}), {code: 'INBOX_PROTECTED'});
  s = Model.deleteEmptyFolder(s, {folderId: uuid(10), now: at(5)});
  assert.deepEqual(roots(s).map(f => [f.name, f.order]), [['Inbox', 0], ['B', 1]]);
});

test('moving and reordering tabs keeps every tab in exactly one folder with contiguous order', () => {
  const ids = idSource(0x100);
  let s = Model.createFolder(fresh(), {id: uuid(10), name: 'Work', parentId: null, now: at(1)});
  s = Model.adoptTabs(s, {tabs: [obs(1), obs(2), obs(3), obs(4)].map(t => ({...t, id: ids()})), now: at(2)});
  s = Model.moveTabs(s, {tabIds: [uuid(0x102), uuid(0x100)], folderId: uuid(10), now: at(3)});
  assert.deepEqual(inFolder(s, uuid(10)).map(t => t.id), [uuid(0x102), uuid(0x100)], 'selection order kept');
  assert.deepEqual(inFolder(s, INBOX).map(t => [t.id, t.order]), [[uuid(0x101), 0], [uuid(0x103), 1]]);
  s = Model.reorderTab(s, {tabId: uuid(0x100), direction: -1, now: at(4)});
  assert.deepEqual(inFolder(s, uuid(10)).map(t => t.id), [uuid(0x100), uuid(0x102)]);
  assert.throws(() => Model.moveTabs(s, {tabIds: [uuid(0x100), uuid(0x100)], folderId: INBOX, now: at(5)}), {code: 'DUPLICATE_SELECTION'});
  assert.throws(() => Model.moveTabs(s, {tabIds: [uuid(0x999)], folderId: INBOX, now: at(5)}), {code: 'TAB_NOT_FOUND'});
});

test('observation refresh updates real URL/title/pinned changes and is a no-op otherwise', () => {
  let s = Model.adoptTabs(fresh(), {tabs: [{...obs(1), id: uuid(0x100)}], now: at(1)});
  assert.equal(Model.refreshTab(s, {tabId: uuid(0x100), ...obs(1), now: at(2)}), s, 'unchanged -> same object, no revision');
  const next = Model.refreshTab(s, {tabId: uuid(0x100), url: 'https://moved.example.test/', title: 'Moved', pinned: true, now: at(2)});
  assert.equal(next.revision, s.revision + 1);
  assert.deepEqual([next.activeTabs[0].url, next.activeTabs[0].title, next.activeTabs[0].metadata.pinned], ['https://moved.example.test/', 'Moved', true]);
  assert.equal(Model.refreshTab(s, {tabId: uuid(0x100), url: 'data:x', title: 'x', now: at(2)}), s, 'unrepresentable URL never overwrites evidence');
});

test('close goes to Closed Tabs with the same UUID and full path; reopen restores it logically', () => {
  let s = Model.createFolder(fresh(), {id: uuid(10), name: 'Work', parentId: null, now: at(1)});
  s = Model.createFolder(s, {id: uuid(12), name: 'Projects', parentId: uuid(10), now: at(2)});
  s = Model.adoptTabs(s, {tabs: [{...obs(1), id: uuid(0x100)}, {...obs(2), id: uuid(0x101)}], now: at(3)});
  s = Model.moveTabs(s, {tabIds: [uuid(0x100), uuid(0x101)], folderId: uuid(12), now: at(4)});
  const closed = Model.closeTab(s, {tabId: uuid(0x100), now: at(5)});
  assert.equal(closed.evictedCount, 0);
  const record = closed.session.closedTabs[0];
  assert.deepEqual([record.id, record.sourceFolderId, record.sourceOrder, record.sourcePathEvidence],
    [uuid(0x100), uuid(12), 0, 'complete']);
  assert.deepEqual(record.sourcePath.map(f => f.name), ['Work', 'Projects']);
  assert.deepEqual(inFolder(closed.session, uuid(12)).map(t => [t.id, t.order]), [[uuid(0x101), 0]]);
  const reopened = Model.reopenTab(closed.session, {tabId: uuid(0x100), now: at(6)});
  assert.equal(reopened.ok, true);
  assert.deepEqual(inFolder(reopened.session, uuid(12)).map(t => t.id), [uuid(0x100), uuid(0x101)]);
  const gone = Model.deleteEmptyFolder(Model.moveTabs(closed.session, {tabIds: [uuid(0x101)], folderId: INBOX, now: at(6)}),
    {folderId: uuid(12), now: at(7)});
  const restored = Model.reopenTab(gone, {tabId: uuid(0x100), now: at(8)});
  assert.equal(restored.ok, true, 'a deleted folder is recreated, never guessed as Inbox');
  assert.deepEqual([...restored.recreatedFolderIds], [uuid(12)]);
  assert.deepEqual(inFolder(restored.session, uuid(12)).map(t => t.id), [uuid(0x100)]);
  assert.equal(restored.session.folders.find(f => f.id === uuid(12)).name, 'Projects');
});

test('timestamps are monotonic even when the clock goes backwards or repeats', () => {
  let s = Model.adoptTabs(fresh(), {tabs: [{...obs(1), id: uuid(0x100)}], now: at(5)});
  const stamps = [];
  for (let i = 0; i < 5; i++) {
    s = Model.createFolder(s, {id: uuid(20 + i), name: `F${i}`, parentId: null, now: at(1)}); // clock behind
    stamps.push(s.updatedAt);
  }
  assert.deepEqual(stamps, [1, 2, 3, 4, 5].map(ms => new Date(Date.parse(at(5)) + ms).toISOString()));
  assert.equal(s.revision, 6);
});

test('inputs are never mutated and results are fresh validated copies', () => {
  const s = Object.freeze(fresh());
  const before = JSON.stringify(s);
  Model.adoptTabs(s, {tabs: [{...obs(1), id: uuid(0x100)}], now: at(1)});
  Model.createFolder(s, {id: uuid(10), name: 'x', parentId: null, now: at(1)});
  assert.equal(JSON.stringify(s), before);
});

test('Tree custom icon persists in portable session without folder icon mode', () => {
  let s = Model.createFolder(fresh(), {id: uuid(101), name:'Synthetic Tree', now:at(1)});
  s = Model.setFolderIcon(s, {folderId:uuid(101),mode:'custom',icon:{type:'unicode',value:'🌲'},now:at(2)});
  const restored=core.deserializeSession(core.serializeSession(s));
  const tree=restored.folders.find(f=>f.id===uuid(101));
  assert.deepEqual(tree.icon,{type:'unicode',value:'🌲'});
  assert.equal(tree.iconMode,undefined);
  assert.throws(()=>Model.setFolderIcon(s,{folderId:uuid(101),mode:'follow',icon:null,now:at(3)}),{code:'INVALID_FOLDER'});
  s=Model.setFolderIcon(s,{folderId:uuid(101),mode:null,icon:null,now:at(3)});
  assert.equal(s.folders.find(f=>f.id===uuid(101)).icon,null);
});

test('mixed sibling moves cross folder/tab boundaries and persist through saved session', () => {
  let s=Model.createFolder(fresh(),{id:uuid(201),name:'Group',parentId:INBOX,now:at(1)});
  s=Model.adoptTabs(s,{tabs:[{...obs(1),id:uuid(202)},{...obs(2),id:uuid(203)}],now:at(2)});
  const order=()=>Model.orderedChildren(s,INBOX).map(x=>x.id);
  assert.deepEqual(order(),[uuid(201),uuid(202),uuid(203)]);
  s=Model.reorderTab(s,{tabId:uuid(202),direction:-1,now:at(3)});
  assert.deepEqual(order(),[uuid(202),uuid(201),uuid(203)]);
  s=Model.reorderFolder(s,{folderId:uuid(201),direction:1,now:at(4)});
  assert.deepEqual(order(),[uuid(202),uuid(203),uuid(201)]);
  s=core.deserializeSession(core.serializeSession(s));
  assert.deepEqual(order(),[uuid(202),uuid(203),uuid(201)]);
  assert.equal(Model.reorderFolder(s,{folderId:uuid(201),direction:1,now:at(5)}),s);
  s=Model.reorderFolder(s,{folderId:uuid(201),direction:-1,now:at(6)});
  s=Model.reorderTab(s,{tabId:uuid(202),direction:1,now:at(7)});
  assert.deepEqual(order(),[uuid(201),uuid(202),uuid(203)]);
});

test('new tab under a saved tab in a mixed Tree occupies the adjacent visible slot', () => {
  let s=Model.createFolder(fresh(),{id:uuid(211),name:'Group',parentId:INBOX,now:at(1)});
  s=Model.adoptTabs(s,{tabs:[{...obs(1),id:uuid(212)},{...obs(2),id:uuid(213)}],now:at(2)});
  s=Model.reorderTab(s,{tabId:uuid(212),direction:-1,now:at(3)});
  s=Model.adoptTabs(s,{tabs:[{...obs(3),id:uuid(214),place:{afterTabId:uuid(212)}}],now:at(4)});
  assert.deepEqual(Model.orderedChildren(s,INBOX).map(t=>t.id),[uuid(212),uuid(214),uuid(211),uuid(213)]);
  s=Model.adoptTabs(s,{tabs:[{...obs(4),id:uuid(215),place:{folderId:INBOX}}],now:at(5)});
  assert.equal(Model.orderedChildren(s,INBOX).at(-1).id,uuid(215));
});

test('older names-only closed entries reopen in matching or recreated named paths without guessing duplicates', () => {
  let s=Model.adoptTabs(fresh(),{tabs:[{...obs(1),id:uuid(221)}],now:at(1)});
  s=Model.closeTab(s,{tabId:uuid(221),now:at(2)}).session;
  s=core.validateSession({...s,closedTabs:s.closedTabs.map(t=>({...t,sourceFolderId:null,sourceOrder:null,sourcePath:null,sourcePathNames:['Legacy Tree','Old folder'],sourcePathEvidence:'names-only'}))});
  const out=Model.reopenTab(s,{tabId:uuid(221),now:at(3),newId:idSource(0x300)});
  assert.equal(out.ok,true);
  assert.equal(out.session.closedTabs.length,0);
  const tab=out.session.activeTabs.find(t=>t.id===uuid(221));
  const folder=out.session.folders.find(f=>f.id===tab.folderId);
  assert.equal(folder.name,'Old folder');
  assert.equal(out.session.folders.find(f=>f.id===folder.parentId).name,'Legacy Tree');
  const ambiguous=Model.createFolder(Model.createFolder(s,{id:uuid(222),name:'Legacy Tree',now:at(3)}),{id:uuid(223),name:'Legacy Tree',now:at(4)});
  assert.equal(Model.reopenTab(ambiguous,{tabId:uuid(221),now:at(5),newId:idSource(0x400)}).ok,false);
});
