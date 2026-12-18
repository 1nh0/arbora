'use strict';
/* Android tab journal (0.9.1): raw tab events and Arbora's decisions are recorded; addresses are reduced
 * to site + fingerprint unless full addresses are chosen; the ring and the origins stay bounded. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function load(initial = {}) {
  const store = {...initial}, listeners = {};
  const ev = name => ({addListener: fn => (listeners[name] ||= []).push(fn)});
  const fire = (name, ...args) => (listeners[name] || []).forEach(fn => fn(...args));
  const context = {
    console, URL, Math, Map, Set, Object, String, Number, JSON, Promise, Date, Error, Blob, TextEncoder,
    chrome: {
      runtime: {getManifest: () => ({version: '0.9.1', version_name: '0.9.1'}), onStartup: ev('runtime.onStartup')},
      storage: {local: {
        async get(keys) { return Object.fromEntries([].concat(keys).map(k => [k, structuredClone(store[k])])); },
        async set(values) { Object.assign(store, structuredClone(values)); },
        async remove(keys) { for (const k of [].concat(keys)) delete store[k]; },
      }, onChanged: ev('storage.onChanged')},
      tabs: {onCreated: ev('tabs.onCreated'), onUpdated: ev('tabs.onUpdated'), onRemoved: ev('tabs.onRemoved'),
        onReplaced: ev('tabs.onReplaced'), onAttached: ev('tabs.onAttached'), onDetached: ev('tabs.onDetached'), onActivated: ev('tabs.onActivated')},
      windows: {onCreated: ev('windows.onCreated'), onRemoved: ev('windows.onRemoved'),
        async get(id) { return {id, type: id === 9 ? 'popup' : 'normal', state: 'normal', incognito: id === 99}; }},
    },
    structuredClone, setTimeout, clearTimeout, self: {addEventListener() {}},
  };
  context.globalThis = context;
  for (const file of ['debug-log.js', 'tab-journal.js']) vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', file), 'utf8'), context);
  return {journal: context.ArboraTabJournal, store, fire};
}
const settle = () => new Promise(resolve => setTimeout(resolve, 20));

test('site + fingerprint by default: two pages on one site differ, the page itself is not stored', () => {
  const {journal} = load();
  const a = journal.addr('https://article.example.test/nvidia-secret?x=1'), b = journal.addr('https://article.example.test/other');
  assert.match(a, /^https:\/\/article\.example\.test #[0-9a-f]{8}$/);
  assert.notEqual(a, b);
  assert.ok(!a.includes('nvidia'));
  assert.equal(journal.addr('https://article.example.test/nvidia-secret?x=1', true), 'https://article.example.test/nvidia-secret?x=1');
});

test('raw tab and window events are recorded with window type, and a removal keeps windowClosing', async () => {
  const {journal, fire} = load();
  fire('windows.onCreated', {id: 9, type: 'popup', state: 'normal'});
  fire('tabs.onCreated', {id: 51, windowId: 9, openerTabId: undefined, index: 0, active: true, url: 'https://article.example.test/a', title: 'Secret title'});
  fire('tabs.onUpdated', 51, {title: 'ignored'}, {id: 51, windowId: 9});
  fire('tabs.onUpdated', 51, {url: 'https://article.example.test/b'}, {id: 51, windowId: 9});
  fire('tabs.onRemoved', 51, {windowId: 9, isWindowClosing: true});
  await settle();
  const lines = await journal.read();
  const evs = lines.map(l => l.ev);
  assert.equal(evs.filter(e => e.startsWith('tab-') || e.startsWith('window-created')).join(','), 'window-created,tab-created,tab-updated,tab-removed');
  const removed = lines.find(l => l.ev === 'tab-removed');
  assert.equal(removed.windowClosing, true);
  assert.equal(removed.windowType, 'popup');
  assert.ok(!JSON.stringify(lines).includes('Secret title'), 'titles are kept only with full addresses');
});

test('origins record how a saved tab entered the Tree, with what the browser said at creation', async () => {
  const {journal, fire} = load();
  fire('windows.onCreated', {id: 9, type: 'popup'});
  fire('tabs.onCreated', {id: 52, windowId: 9, index: 0, url: 'https://article.example.test/a'});
  journal.origin('uuid-1', {how: 'created-this-session', nativeId: 52, windowId: 9});
  await settle();
  const origins = await journal.origins();
  assert.equal(origins['uuid-1'].how, 'created-this-session');
  assert.equal(origins['uuid-1'].windowType, 'popup');
  assert.equal(origins['uuid-1'].created.windowId, 9);
});

test('private-window events and addresses are excluded even in full-address mode', async () => {
  const {journal, fire} = load({arboraAndroidTabJournalUrlsV1: 'full'});
  await settle();
  assert.equal(journal.fullUrls, true);
  const tab = {id: 900, windowId: 99, incognito: true, url: 'https://private.example.test/path', title: 'Synthetic private title'};
  fire('windows.onCreated', {id: 99, type: 'normal', incognito: true});
  fire('tabs.onCreated', tab);
  fire('tabs.onUpdated', tab.id, {url: tab.url}, tab);
  fire('tabs.onActivated', {tabId: tab.id, windowId: tab.windowId});
  fire('tabs.onRemoved', tab.id, {windowId: tab.windowId, isWindowClosing: true});
  fire('windows.onRemoved', 99);
  await settle();
  assert.deepEqual(Array.from(await journal.read(), line => line.ev), ['worker-start']);
});

test('Diagnostics off records nothing; files rotate every 300 entries and at most 20 wait without a folder', async () => {
  const {journal, store, fire} = load({arboraAndroidDiagnosticsOnV1: false});
  await settle();
  fire('tabs.onRemoved', 1, {windowId: 1, isWindowClosing: false});
  await settle();
  assert.equal((await journal.read()).length, 0, 'nothing at all, not even the worker start');
  store['arboraAndroidDiagnosticsOnV1'] = true;
  fire('storage.onChanged', {arboraAndroidDiagnosticsOnV1: {newValue: true}}, 'local');
  for (let i = 0; i < 300 * 25; i++) journal.note('tree-wait', {tab: i});
  await settle();
  // Files of 300 entries; with no sync folder at most 20 full files wait in Arbora, plus the current one.
  const counts = await journal.counts();
  assert.equal(counts.heldFiles, 20);
  assert.ok(counts.current < 300);
  assert.equal((await journal.read()).length, 20 * 300 + counts.current);
});

test('single-tap Journal Copy writes exactly the visible text, without historical reads', async () => {
  const events = Array.from({length: 350}, (_, i) => ({t: new Date(1700000000000 + i*1000).toISOString(), at:'page', ev:'mark', i}));
  const handlers = {}, copied = [], view = {textContent:''}, status = {};
  const copyButton={textContent:'Copy',addEventListener:(_,fn)=>handlers.journalCopy=fn};
  let historicalReads=0;
  const context = {document:{readyState:'complete',visibilityState:'visible',hasFocus:()=>true,addEventListener(){},getElementById(id) {
    if (id === 'journalLog') return view;
    if (id === 'journalStatus') return status;
    if (id === 'journalCopy') return copyButton;
    return null;
  }}, window:{addEventListener(){}}, chrome:{runtime:{getManifest:()=>({version:'0.9.5'})},storage:{local:{async get(){return {};},async set(){}}}},
  navigator:{userActivation:{isActive:true},clipboard:{async writeText(value){copied.push(value);}}},
  setTimeout:()=>{}, console};
  const sandbox=vm.createContext(context);
  vm.runInContext(fs.readFileSync(path.join(__dirname,'..','debug-log.js'),'utf8'),sandbox);
  const helper=context.ArboraLogStore.wirePreparedCopy;
  context.ArboraLogStore={wirePreparedCopy:helper,createLog:()=>({read:async()=>events,drain:async()=>{},folderEntries:async()=>{historicalReads++;return {entries:[]};}}),settings:{},enabled:true};
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'tab-journal.js'),'utf8'),sandbox);
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(view.textContent.split('\n').length,300);
  assert.match(view.textContent,/"i":349/);
  assert.doesNotMatch(view.textContent,/"i":0\}/);
  assert.equal(handlers.journalCopyVisible,undefined);
  await handlers.journalCopy();
  assert.deepEqual(copied,[view.textContent]);assert.equal(historicalReads,0);
  assert.match(status.textContent,/Copied/);assert.equal(copyButton.textContent,'Copy');
  context.navigator.clipboard.writeText=async()=>{throw Error('synthetic rejection');};
  await handlers.journalCopy();assert.match(status.textContent,/Copy failed/);
});

test('missing-tab evidence distinguishes unobserved internal page and unbound exact candidate without leaking URLs', () => {
  const {journal}=load();
  const rows=[{id:'one',url:'chrome://synthetic-start/'},{id:'two',url:'https://synthetic.example.test/a'},{id:'three',url:'https://synthetic.example.test/b'}];
  const links={one:'unlinked',two:'unlinked',three:'unlinked'};
  const native=[{id:1,url:rows[1].url},{id:2,url:rows[2].url,incognito:true}];
  const result=journal.unlinkedEvidence(rows,links,{},native,'chrome-extension://self/');
  assert.deepEqual(Array.from(result,r=>r.reason),['no-exact-url-observed','unbound-exact-candidate','no-exact-url-observed']);
  assert.equal(JSON.stringify(result).includes('synthetic'),false);
  assert.equal(journal.unlinkedEvidence(rows,links,{},native,'chrome-extension://self/',[],true)[0].reason,'inventory-query-failed');
});

test('bulk ZIP contains exactly selected file names and original bytes, not unrelated logs', async () => {
  const {journal}=load();
  const selected=[{name:'debug-selected.jsonl',size:3},{name:'journal-selected.jsonl',size:4}];
  const requested=[];
  const blob=await journal.buildLogZip(selected,async entry=>{requested.push(entry.name);return new Blob([entry===selected[0]?'abc':'test']);});
  const buf=Buffer.from(await blob.arrayBuffer());
  const files=[];
  let offset=0;
  while(buf.readUInt32LE(offset)===0x04034b50){
    const length=buf.readUInt16LE(offset+26),size=buf.readUInt32LE(offset+18);
    const base=offset+30+length;
    files.push([buf.subarray(offset+30,base).toString(),buf.subarray(base,base+size).toString()]);
    offset=base+size;
  }
  assert.deepEqual(requested,selected.map(x=>x.name));
  assert.deepEqual(files,[['debug-selected.jsonl','abc'],['journal-selected.jsonl','test']]);
  assert.equal(buf.readUInt32LE(offset),0x02014b50);
  assert.equal(buf.readUInt32LE(buf.length-22),0x06054b50);
  assert.equal(buf.readUInt16LE(buf.length-12),2);
  await assert.rejects(journal.buildLogZip([],async()=>{}),/Select between/);
  await assert.rejects(journal.buildLogZip([{name:'../bad.jsonl',size:1}],async()=>{}),/Invalid/);
  await assert.rejects(journal.buildLogZip(selected,async()=>new Blob(['different size'])),/changed/);
});
test('bulk delete calls only selected entries and reports partial failures', async () => {
  const {journal}=load(), calls=[];
  const entries=[{name:'first.jsonl'},{name:'second.jsonl'},{name:'third.jsonl'}];
  const result=await journal.deleteSelectedLogs(entries,async entry=>{
    calls.push(entry.name);if(entry.name==='second.jsonl')throw Error('stale');
  });
  assert.deepEqual(calls,entries.map(x=>x.name));
  assert.equal(result.deleted,2);
  assert.deepEqual(Array.from(result.failed),['second.jsonl']);
});

test('saved log controls select, clear, download and confirm only selected files', async () => {
  const ids=['journalLog','journalStatus','diagFilesList','diagFilesStatus','diagFilesRefresh',
    'diagFilesSelectAll','diagFilesDownloadSelected','diagFilesDeleteSelected','diagFilesSelectedCount','diagFilesTotalCount'];
  function element(tag) {
    const el={tag,type:'',children:[],dataset:{},handlers:{},checked:false,disabled:false,
      append(...children){this.children.push(...children);},replaceChildren(){this.children=[];},
      setAttribute(){},addEventListener(event,fn){this.handlers[event]=fn;},
      querySelectorAll(){return this.children.flatMap(x=>[...(x.tag==='input'||x.tag==='button'?[x]:[]),...x.querySelectorAll()]);},
      click(){return this.handlers.click?.();},remove(){}};
    return el;
  }
  const elements=Object.fromEntries(ids.map(id=>[id,element('div')]));
  const initial=['journal-first.jsonl','debug-second.jsonl','debug-third.jsonl'].map(name=>({name,size:1,lastModified:0}));
  let files=[...initial],confirm=false,downloads=[],deleted=[],archives=[], staleListing=false;
  const body=element('body'),doc={readyState:'complete',getElementById:id=>elements[id]||null,body,createElement:element};
  const logs={createLog:()=>({read:async()=>[],drain:async()=>{}}),settings:{},enabled:true,
    listLogFiles:async()=>({files:staleListing ? [...initial] : [...files]}),
    downloadLogFile:async e=>{downloads.push(e.name);return new Blob(['x']);},
    deleteLogFile:async e=>{deleted.push(e.name);if(e.name==='debug-third.jsonl')throw Error('stale');files=files.filter(f=>f!==e);}};
  const context={document:doc,ArboraUI:{confirm:async()=>confirm},chrome:{storage:{local:{async get(){return {};}}}},
    ArboraLogStore:logs,Blob,TextEncoder,URL:{createObjectURL:b=>{archives.push(b);return 'blob:synthetic';},revokeObjectURL(){}},
    setTimeout:()=>{},console};
  vm.runInNewContext(fs.readFileSync(path.join(__dirname,'..','tab-journal.js'),'utf8'),context);
  await new Promise(resolve=>setImmediate(resolve));
  const {diagFilesSelectAll:all,diagFilesDownloadSelected:download,diagFilesDeleteSelected:remove,diagFilesList:list}=elements;
  const boxes=()=>list.children.map(line=>line.children[0]);
  assert.equal(download.disabled,true);assert.equal(remove.disabled,true);
  assert.equal(elements.diagFilesTotalCount.textContent,'3 saved log files · 1 journal · 2 debug');
  all.checked=true;all.handlers.change();assert.equal(boxes().every(b=>b.checked),true);
  boxes()[1].checked=false;boxes()[1].handlers.change();
  assert.equal(all.indeterminate,true);
  await download.handlers.click();
  assert.deepEqual(downloads,['journal-first.jsonl','debug-third.jsonl']);assert.equal(archives.length,1);
  await remove.handlers.click();assert.deepEqual(deleted,[]);
  confirm=true;staleListing=true;await remove.handlers.click();
  assert.deepEqual(deleted,['journal-first.jsonl','debug-third.jsonl']);
  assert.deepEqual(files.map(f=>f.name),['debug-second.jsonl','debug-third.jsonl']);
  assert.deepEqual(boxes().map(b=>b.dataset.logName),['debug-second.jsonl','debug-third.jsonl']);
  assert.equal(elements.diagFilesTotalCount.textContent,'2 saved log files · 0 journal · 2 debug');
  assert.equal(points(),0); assert.match(elements.diagFilesStatus.textContent,/Deleted 1.*Failed \(1\): debug-third\.jsonl/);
  function points(){return boxes().filter(b=>b.checked).length;}
  staleListing=false;
  all.checked=true;all.handlers.change();
  elements.diagFilesRefresh.handlers.click();
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(points(),0);assert.equal(download.disabled,true);
});

test('debug-only storage changes refresh current and waiting counts without inventing a new write time', async () => {
  let listener, debugCount=2;
  const callbacks=[], view={textContent:''}, folder={textContent:''};
  const context={document:{readyState:'complete',getElementById:id=>id==='journalLog'?view:id==='diagFolderStatus'?folder:null},
    chrome:{storage:{local:{async get(){return {status:{lastWrite:'2026-01-01T00:00:00.000Z'}};}},onChanged:{addListener(fn){listener=fn;}}}},
    ArboraLogStore:{createLog:()=>({read:async()=>[],drain:async()=>{},counts:async()=>({current:1,heldFiles:0})}),settings:{},enabled:true,FOLDER_STATUS:'status',FOLDER:'Arbora logs'},
    ArboraDebug:{counts:async()=>({current:debugCount,heldFiles:1})},
    setTimeout:fn=>callbacks.push(fn),console};
  vm.runInNewContext(fs.readFileSync(path.join(__dirname,'..','tab-journal.js'),'utf8'),context);
  await new Promise(resolve=>setImmediate(resolve));
  assert.match(folder.textContent,/3 entries in current files, 1 full file/);
  debugCount=5;
  listener({'arboraAndroidDebugLogV1:page':{}},'local');
  for(const cb of callbacks.splice(0)) cb();
  await new Promise(resolve=>setImmediate(resolve));
  assert.match(folder.textContent,/6 entries in current files, 1 full file/);
  assert.match(folder.textContent,/Last successful write by this device/);
});

test('Export file selector includes current/queued events and passes selected history count; All remains default', async () => {
  const handlers={},blobs=[],limits=[];
  const elements={journalLog:{textContent:''},journalExportStatus:{textContent:''},
    journalHistoryMode:{value:'all'},journalHistoryCount:{value:'10'},journalExport:{}};
  for(const [id,el] of Object.entries(elements)) el.addEventListener=(type,fn)=>handlers[id+':'+type]=fn;
  const live={t:'2026-12-04T00:00:00Z',ev:'current',at:'page'}, waiting={t:'2026-12-03T00:00:00Z',ev:'queued',at:'worker'};
  const older={t:'2026-12-01T00:00:00Z',ev:'old',at:'worker'};
  const context={document:{readyState:'complete',getElementById:id=>elements[id]||null,
    body:{append(){}},createElement:()=>({click(){},remove(){}})},
    chrome:{runtime:{getManifest:()=>({version:'0.9.5'})},storage:{local:{get:async()=>({})}}},
    navigator:{userAgent:'synthetic'},Blob,URL:{createObjectURL:b=>{blobs.push(b);return 'blob:test';},revokeObjectURL(){}},
    ArboraLogStore:{enabled:true,settings:{},createLog:()=>({read:async()=>[live,waiting],folderEntries:async()=>({entries:[older],files:1}),drain:async()=>{}}),
      recentHistoryEntries:async limit=>{limits.push(limit);return {journal:{entries:limit?[older]:[],files:limit?1:0},debug:{entries:[],files:0}};}},
    setTimeout:()=>{},console};
  vm.runInNewContext(fs.readFileSync(path.join(__dirname,'..','tab-journal.js'),'utf8'),context);
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(elements.journalHistoryCount.disabled,true);
  await handlers['journalExport:click']();
  let exported=JSON.parse(await blobs[0].text());
  assert.equal(exported.folder.history.mode,'all');assert.equal(exported.journal.length,3);
  elements.journalHistoryMode.value='latest';handlers['journalHistoryMode:change']();
  assert.equal(elements.journalHistoryCount.disabled,false);
  elements.journalHistoryCount.value='0';
  await handlers['journalExport:click']();
  exported=JSON.parse(await blobs[1].text());
  assert.deepEqual(limits,[0]);
  assert.equal(exported.folder.history.maxSavedFiles,0);
  assert.deepEqual(exported.journal.map(e=>e.ev),['queued','current']);
  elements.journalHistoryCount.value='2';
  await handlers['journalExport:click']();
  exported=JSON.parse(await blobs[2].text());
  assert.deepEqual(limits,[0,2]);
  assert.equal(exported.folder.history.maxSavedFiles,2);
  assert.equal(exported.journal.length,3);
  elements.journalHistoryCount.value='-2';
  await handlers['journalExport:click']();
  assert.equal(blobs.length,3);assert.match(elements.journalExportStatus.textContent,/non-negative/);
});
