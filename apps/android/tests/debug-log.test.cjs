'use strict';
/* Android debug log: failure reasons are kept (top level and nested), addresses and page data are not. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function load() {
  const store = {}, counts = {writes: 0};
  const context = {
    console: {debug() {}},
    self: {addEventListener() {}},
    chrome: {
      runtime: {getManifest: () => ({version: '0.8.5', version_name: '0.8.5'})},
      storage: {local: {
        async get(keys) { return Object.fromEntries([].concat(keys).map(k => [k, store[k]])); },
        async set(values) { counts.writes++; Object.assign(store, structuredClone(values)); },
        async remove(keys) { for (const k of [].concat(keys)) delete store[k]; },
      }},
    },
    structuredClone, Promise, JSON, Object, String, Error, TypeError, Date,
  };
  context.globalThis = context;
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', 'debug-log.js'), 'utf8'), context);
  return {debug: context.ArboraDebug, logs: context.ArboraLogStore, context, store, counts};
}

test('debug log keeps the error name and message, also inside an object', async () => {
  const {debug} = load();
  await debug.log('sync-failed', {action: 'RESTORE', ms: 3, error: new TypeError('The folder is gone')});
  await debug.log('check-failed', {error: Object.assign(new Error('Nested reason'), {name: 'NotAllowedError'})});
  await debug.log('folder-unreachable', new Error('Top-level reason'));
  const lines = await debug.read();
  const byEvent = Object.fromEntries(lines.map(line => [line.ev, line.d]));
  assert.deepEqual(byEvent['sync-failed'], {action: 'RESTORE', ms: 3, error: {name: 'TypeError', message: 'The folder is gone'}});
  assert.deepEqual(byEvent['check-failed'], {error: {name: 'NotAllowedError', message: 'Nested reason'}});
  assert.deepEqual(byEvent['folder-unreachable'], {name: 'Error', message: 'Top-level reason'});
});

test('debug log drops addresses, titles and passphrases, and hides addresses quoted in a message', async () => {
  const {debug} = load();
  await debug.log('restore-failed', {url: 'https://secret.example/', title: 'Private page', passphrase: 'x'.repeat(20),
    error: new Error('Cannot open https://secret.example/path?q=1 now')});
  const text = JSON.stringify(await debug.read());
  assert.ok(!text.includes('secret.example'), text);
  assert.ok(!text.includes('Private page') && !text.includes('xxxxxxxx'), text);
  assert.ok(text.includes('Cannot open <address> now'), text);
});

test('debug log writes a burst of events together, and shows the last 1000 lines of each part', async () => {
  const {debug, store, counts} = load();
  await debug.log('worker-ready');
  const writesBefore = counts.writes;
  const burst = [];
  for (let n = 0; n < 200; n++) burst.push(debug.log('sync-upload-scheduled', {n}));
  await Promise.all(burst);
  const [part] = debug.PARTS.filter(key => store[key]);
  assert.equal(store[part].filter(e => e.ev === 'sync-upload-scheduled').length, 200, 'every event is kept');
  assert.ok(counts.writes - writesBefore <= 2, 'a burst is written together, not once per event');
  // Each part keeps up to 1000 lines; the view shows both parts, not only the newest 1000 overall.
  const line = (at, n) => ({t: new Date(Date.UTC(2026, 11, 1, 0, 0, 0, n)).toISOString(), at, ev: 'x'});
  for (const [index, key] of debug.PARTS.entries()) store[key] = Array.from({length: 1000}, (_, n) => line(key, n * 2 + index));
  assert.equal((await debug.read()).length, 2000);
});

test('saved diagnostic files list all devices, download exact bytes and delete only the selected matching file', async () => {
  const {logs,context} = load();
  const entries = new Map();
  const add = (name, text, lastModified) => {
    const file = {text:async()=>text, lastModified, size:text.length};
    const handle = {kind:'file', getFile:async()=>file, isSameEntry:async other=>other===handle};
    entries.set(name,handle); return handle;
  };
  const a='journal-phone1-2026-12-01-010000-001-w.jsonl', b='debug-phone2-2026-12-01-010000-001-p.jsonl';
  add(a,'journal',1); add(b,'debug',2); add('unrelated.json','keep',3);
  const folder={async *entries(){yield* entries;},getFileHandle:async name=>entries.get(name),
    isSameEntry:async other=>other===folder,removeEntry:async name=>entries.delete(name)};
  let grant='granted';
  context.ArboraSyncStore={indexedDbStore:()=>({connection:async()=>({location:{directory:{queryPermission:async()=>grant,
    getDirectoryHandle:async name=>{assert.equal(name,'Arbora logs');return folder;}}}}),device:async()=>({deviceId:'phone1'})})};
  const result=await logs.listLogFiles();
  assert.deepEqual(Array.from(result.files, f=>f.name),[b,a]);
  assert.equal(await (await logs.downloadLogFile(result.files[0])).text(),'debug');
  await logs.deleteLogFile(result.files[0]);
  assert.deepEqual([...entries.keys()],[a,'unrelated.json']);
  await assert.rejects(logs.deleteLogFile({name:'unrelated.json'}),/Not an Arbora log/);
  const stale=result.files[1];add(a,'replaced',4);
  await assert.rejects(logs.deleteLogFile(stale),/changed/);
  grant='denied';assert.equal((await logs.listLogFiles()).reason,'permission-denied');
  grant='granted';entries.delete(a);assert.equal((await logs.listLogFiles()).files.length,0);
});

test('all diagnostic folder operations signal access loss, including when diagnostics are off', async () => {
  const {logs,context,store,debug} = load();
  const name='debug-phone1-2026-12-01-010000-001-w.jsonl';
  const denied=Object.assign(new Error('private filesystem path'),{name:'NotAllowedError'});
  let grant='granted', breakRead=false, breakDelete=false;
  const file={size:1,lastModified:1,text:async()=>{if(breakRead)throw denied;return 'x';}};
  const handle={kind:'file',getFile:async()=>{if(breakRead)throw denied;return file;},isSameEntry:async other=>other===handle};
  const folder={async *entries(){yield [name,handle];},getFileHandle:async()=>handle,
    isSameEntry:async other=>other===folder,removeEntry:async()=>{if(breakDelete)throw denied;}};
  context.ArboraSyncStore={indexedDbStore:()=>({connection:async()=>({location:{directory:{
    queryPermission:async()=>grant,getDirectoryHandle:async()=>folder}}}),device:async()=>({deviceId:'phone1'})})};
  const entry=(await logs.listLogFiles()).files[0];
  grant='prompt';
  assert.equal((await logs.listLogFiles()).reason,'permission-prompt');
  assert.equal(store[logs.ACCESS_LOSS].operation,'logs-list');
  await assert.rejects(logs.downloadLogFile(entry),/access lost/);
  assert.equal(store[logs.ACCESS_LOSS].operation,'logs-download');
  await assert.rejects(logs.deleteLogFile(entry),/access lost/);
  assert.equal(store[logs.ACCESS_LOSS].operation,'logs-delete');
  assert.equal((await debug.folderEntries()).reason,'permission-prompt');
  assert.equal(store[logs.ACCESS_LOSS].operation,'debug-export');
  const journal=logs.createLog('synthetic-journal','journal');
  assert.equal((await journal.folderEntries()).reason,'permission-prompt');
  assert.equal(store[logs.ACCESS_LOSS].operation,'journal-export');
  store[journal.QUEUES[0]]=[{first:'2026-12-01T00:00:00.000Z',entries:[{ev:'synthetic'}]}];
  assert.equal((await journal.drain()).reason,'permission-prompt');
  assert.equal(store[logs.ACCESS_LOSS].operation,'journal-write');
  assert.equal(store[journal.QUEUES[0]].length,1,'queued file retained');
  grant='granted'; breakRead=true;
  assert.equal((await logs.listLogFiles()).reason,'NotAllowedError');
  assert.equal(store[logs.ACCESS_LOSS].operation,'logs-list');
  breakRead=false; breakDelete=true;
  await assert.rejects(logs.deleteLogFile(entry),/private filesystem path/);
  assert.equal(store[logs.ACCESS_LOSS].operation,'logs-delete');
  assert.equal(store[logs.ACCESS_LOSS].reason,'NotAllowedError');
  assert.ok(!JSON.stringify(store[logs.ACCESS_LOSS]).includes('private filesystem path'));
  // The privacy filter strips keys containing 'text', so record writer rather than context in exported events.
  await debug.log('test-barrier');
  assert.ok((await debug.read()).some(e=>e.ev==='folder-access-loss'&&e.d.writer==='worker'&&e.d.operation==='logs-list'));
  logs.settings.enabled=false; logs.resetAccessLoss();grant='denied';
  await logs.listLogFiles();
  assert.equal(store[logs.ACCESS_LOSS].reason,'permission-denied','recovery independent of logging preference');
});

test('folder loss reports are deduplicated and ordinary missing files do not trigger permission recovery', async () => {
  const {logs,store,counts}=load();
  logs.reportAccessLoss('logs-list','NotFoundError');
  assert.equal(store[logs.ACCESS_LOSS],undefined);
  logs.reportAccessLoss('logs-list','permission-denied');
  const first=store[logs.ACCESS_LOSS];
  logs.reportAccessLoss('logs-list','permission-denied');
  assert.equal(store[logs.ACCESS_LOSS],first);
  logs.resetAccessLoss();
  logs.reportAccessLoss('logs-list','permission-denied');
  assert.notEqual(store[logs.ACCESS_LOSS],first);
});

test('permission failure during log filename collision check never becomes a create or overwrite', async () => {
  const {logs,store,context}=load();
  let attempts=0;
  const folder={async getFileHandle(name,options) {
    if(options?.create) { attempts++; throw Error('must not create'); }
    throw Object.assign(new Error('permission lost'),{name:'NotAllowedError'});
  },async *entries(){}};
  context.ArboraSyncStore={indexedDbStore:()=>({connection:async()=>({location:{directory:{
    queryPermission:async()=> 'granted',getDirectoryHandle:async()=>folder}}}),device:async()=>({deviceId:'phone1'})})};
  const journal=logs.createLog('synthetic-journal','journal');
  store[journal.QUEUES[0]]=[{first:'2026-12-01T00:00:00.000Z',entries:[{ev:'synthetic'}]}];
  const result=await journal.drain();
  assert.equal(result.failure,'NotAllowedError');
  assert.equal(attempts,0);
  assert.equal(store[journal.QUEUES[0]].length,1);
  assert.equal(store[logs.ACCESS_LOSS].operation,'journal-write');
});

test('prepared clipboard write starts only during a fresh focused gesture and reports failure without discarding the payload', async () => {
  const {logs,context}=load();
  const messages=[], writes=[], handlers={};
  let active=false, complete, fail=true;
  const button={textContent:'Copy',addEventListener:(_,fn)=>handlers.click=fn};
  context.document={visibilityState:'visible',hasFocus:()=>true};
  context.navigator={userActivation:{get isActive(){return active;}},clipboard:{writeText(value){
    assert.ok(active);writes.push(value);return fail?Promise.reject(Error('denied')):Promise.resolve();
  }}};
  logs.wirePreparedCopy({button,prepare:()=>new Promise(resolve=>complete=resolve),say:m=>messages.push(m)});
  active=true;const first=handlers.click();active=false;complete('synthetic full export');await first;
  assert.equal(writes.length,0);assert.equal(button.textContent,'Copy prepared logs');
  await handlers.click();assert.equal(writes.length,0);
  active=true;await handlers.click();assert.equal(writes.length,1);assert.match(messages.at(-1),/failed/);
  fail=false;await handlers.click();assert.equal(writes.length,2);assert.equal(writes[1],'synthetic full export');
  assert.equal(button.textContent,'Copy');assert.match(messages.at(-1),/Copied/);
});

test('limited diagnostic export reads newest N across journal and debug of this phone only; zero does no history I/O', async () => {
  const {logs,context,store}=load();
  let lists=0,lookups=0,grant='granted';
  const reads=[];
  const candidates=[
    ['journal-phone1-2026-12-01-010000-001-w.jsonl','old'],
    ['debug-phone1-2026-12-03-010000-001-p.jsonl','new-debug'],
    ['journal-phone1-2026-12-04-010000-001-w.jsonl','new-journal'],
    ['debug-phone2-2026-12-05-010000-001-p.jsonl','other-device'],
    ['unrelated.json','other-file']
  ];
  const dir={async *entries(){lists++;for (const [name,ev] of candidates)yield [name,{kind:'file',getFile:async()=>{reads.push(name);return {text:async()=>JSON.stringify({ev})+'\n'};}}];}};
  context.ArboraSyncStore={indexedDbStore:()=>({connection:async()=>{lookups++;return {location:{directory:{queryPermission:async()=>grant,getDirectoryHandle:async()=>dir}}};},device:async()=>({deviceId:'phone1'})})};
  const zero=await logs.recentHistoryEntries(0);
  assert.equal(zero.journal.files+zero.debug.files,0);assert.equal(lookups,0);assert.equal(lists,0);
  const recent=await logs.recentHistoryEntries(2);
  assert.equal(recent.journal.files,1);assert.equal(recent.debug.files,1);
  assert.equal(recent.journal.entries[0].ev,'new-journal');assert.equal(recent.debug.entries[0].ev,'new-debug');
  assert.deepEqual(reads,[candidates[2][0],candidates[1][0]]);
  const all=await logs.recentHistoryEntries(100);
  assert.equal(all.journal.files+all.debug.files,3);
  grant='denied';const denied=await logs.recentHistoryEntries(1);
  assert.equal(denied.journal.reason,'permission-denied');
  assert.equal(store[logs.ACCESS_LOSS].operation,'diagnostics-export');
  await assert.rejects(logs.recentHistoryEntries(-1),/non-negative/);
});
