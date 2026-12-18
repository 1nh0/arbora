'use strict';
// AF: asking for the stored sync folder again without the picker, and the worker's permission probe.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const dir = path.join(__dirname, '..');
function load(files) {
  for (const file of files) vm.runInThisContext(fs.readFileSync(path.join(dir, file), 'utf8'), {filename: file});
}

function handle(before, answer) {
  const calls = [];
  return {calls, queryPermission: async options => { calls.push(['query', options.mode]); return before; },
    requestPermission: async options => { calls.push(['request', options.mode]); if (answer instanceof Error) throw answer; return answer; }};
}

test('regrant: asks for read-write access again only when it is missing', async () => {
  load(['sync-crypto.js', 'sync-files.js', 'sync-location.js']);
  const {regrant} = globalThis.ArboraSyncLocation;

  const granted = handle('granted', 'granted');
  assert.deepEqual((({ok, before, after}) => ({ok, before, after}))(await regrant(granted)), {ok: true, before: 'granted', after: 'granted'});
  assert.deepEqual(granted.calls, [['query', 'readwrite']]);
  const split = handle('granted','granted');
  assert.equal((await regrant(split,{knownLoss:true})).ok,true);
  assert.deepEqual(split.calls,[['query','readwrite'],['request','readwrite']], 'known worker/I/O loss still asks for the same stored handle');

  const lost = handle('prompt', 'granted');
  const back = await regrant(lost);
  assert.equal(back.ok, true);
  assert.equal(back.before, 'prompt');
  assert.deepEqual(lost.calls, [['query', 'readwrite'], ['request', 'readwrite']]);

  const refused = await regrant(handle('prompt', 'denied'));
  assert.equal(refused.ok, false);
  assert.equal(refused.after, 'denied');

  const noTap = await regrant(handle('prompt', Object.assign(new Error('needs a tap'), {name: 'SecurityError'})));
  assert.equal(noTap.ok, false);
  assert.equal(noTap.error.name, 'SecurityError');

  assert.deepEqual((({ok, before}) => ({ok, before}))(await regrant(null)), {ok: false, before: 'no-handle'});
});

test('worker: the dashboard can ask what the worker sees for the folder (PROBE)', async () => {
  const listeners = {};
  const hook = name => ({addListener: fn => { listeners[name] = fn; }});
  globalThis.chrome = {
    runtime: {id: 'x', getManifest: () => ({version: '0.5.0'}), getURL: p => 'chrome-extension://x/' + p,
      onMessage: hook('message'), onStartup: hook('startup'), onInstalled: hook('installed'), sendMessage: () => Promise.resolve()},
    tabs: {onCreated: hook('tabs'), onUpdated: hook('tabs2')}, tabGroups: {}, alarms: {onAlarm: hook('alarm'), create: async () => {}, clear: async () => {}},
  };
  globalThis.indexedDB = undefined;
  load(['sync-crypto.js', 'sync-files.js', 'tab-favicons.js', 'sync-document.js', 'sync-location.js', 'sync-store.js', 'sync-engine.js', 'sync-worker.js']);
  const reply = await new Promise(resolve => {
    assert.equal(listeners.message({channel: 'ArboraSyncV1', action: 'PROBE', reason: 'test'},
      {id: 'x', url: 'chrome-extension://x/dashboard.html'}, resolve), true);
  });
  assert.equal(reply.ok, true);
  // No IndexedDB in this test, so the worker reports why it couldn't read the folder handle.
  assert.match(reply.value.permission, /^error: /);
  let refused;
  listeners.message({channel: 'ArboraSyncV1', action: 'PROBE'}, {id: 'x', url: 'chrome-extension://x/other.html'}, r => { refused = r; });
  assert.equal(refused.ok, false);
  const fromAccess = await new Promise(resolve => {
    assert.equal(listeners.message({channel: 'ArboraSyncV1', action: 'PROBE'}, {id: 'x', url: 'chrome-extension://x/access.html?do=fix&back=7'}, resolve), true);
  });
  assert.equal(fromAccess.ok, true, 'the small access page may use Sync');
});

test('sync location signals loss on list and later read/write/delete failures, not a missing individual file', async () => {
  load(['sync-crypto.js','sync-files.js','sync-location.js']);
  const seen=[];
  const prior=globalThis.ArboraLogStore;
  globalThis.ArboraLogStore={reportAccessLoss:(operation,reason)=>seen.push([operation,reason])};
  const permission=Object.assign(new Error('private path'),{name:'NotAllowedError'});
  const missing=Object.assign(new Error('missing'),{name:'NotFoundError'});
  try {
    const location=globalThis.ArboraSyncLocation.open({directory:{queryPermission:async()=> 'prompt'}});
    await assert.rejects(location.list(),/can't reach/);
    assert.deepEqual(seen.pop(),['sync-list','permission-prompt']);
    const failing=globalThis.ArboraSyncLocation.open({directory:{getFileHandle:async()=>{throw permission;}}});
    await assert.rejects(failing.read({file:{text:async()=>{throw permission;}}}),/can't reach/);
    await assert.rejects(failing.write('synthetic.arbora','data'),/can't reach/);
    await assert.rejects(failing.delete('synthetic.arbora',{file:{}}),/can't reach/);
    assert.deepEqual(seen,[['sync-read','NotAllowedError'],['sync-write','NotAllowedError'],['sync-delete','NotAllowedError']]);
    assert.equal(await failing.read({file:{text:async()=>{throw missing;}}}),null);
    assert.equal(seen.length,3);
  } finally { globalThis.ArboraLogStore=prior; }
});

test('dashboard queues a diagnostic access loss until a tap, verifies worker access, and drains both local writers', async () => {
  const hooks={}, elements=new Map(), calls=[], logs=[];
  let permission='prompt', activation=false, requests=0, drains=0, workerGrant='granted';
  const storage={loss:{operation:'journal-write',reason:'permission-prompt',context:'worker',time:1}};
  const listeners=name=>({addListener:fn=>(hooks[name]??=[]).push(fn)});
  const fire=(name,...args)=>(hooks[name]??[]).forEach(fn=>fn(...args));
  function element(id) {
    if(!elements.has(id)) {
      const classes=new Set(['hidden']);
      elements.set(id,{id,dataset:{},textContent:'',classList:{contains:x=>classes.has(x),add:x=>classes.add(x),
        toggle:(x,on)=>on?classes.add(x):classes.delete(x)},after(){},setAttribute(){},
        addEventListener:(type,fn)=>listeners(id+':'+type).addListener(fn),querySelector:()=>element(id+'-label')});
    }
    return elements.get(id);
  }
  const view={connected:true,unavailable:false,device:{deviceName:'Synthetic'}};
  const context={
    document:{getElementById:element,querySelector:()=>element('topbar'),createElement:()=>element('created'),
      visibilityState:'visible',addEventListener:(type,fn)=>listeners('document:'+type).addListener(fn)},
    navigator:{userActivation:{get isActive(){return activation;}}},
    window:{addEventListener(){}},localStorage:{getItem:()=>null,setItem(){}},
    MutationObserver:class{observe(){}},setInterval:()=>0,clearInterval(){},console,
    chrome:{runtime:{onMessage:listeners('runtime'),sendMessage(msg,cb){calls.push(msg);
      cb({ok:true,value:msg.action==='PROBE'?{permission:workerGrant}:view});}},storage:{onChanged:listeners('storage'),local:{get:async()=>({...storage}),set:async values=>Object.assign(storage,values)}}},
    ArboraSyncStore:{indexedDbStore:()=>({connection:async()=>({location:{directory:{}}})})},
    ArboraSyncLocation:{pagePermission:async()=>permission,regrant:async()=>{requests++;permission='granted';return {ok:true,before:'prompt',after:'granted'};}},
    ArboraLogStore:{ACCESS_LOSS:'loss',ACCESS_RECOVERED:'recovered',reportAccessLoss(){},resetAccessLoss(){}},
    ArboraDebug:{log:(event,data)=>logs.push({event,data}),drain:async()=>{drains++;}},
    ArboraTabJournal:{drain:async()=>{drains++;}}
  };
  context.globalThis=context;
  vm.runInNewContext(fs.readFileSync(path.join(dir,'sync-ui.js'),'utf8'),context);
  const settle=()=>new Promise(resolve=>setImmediate(resolve));
  await settle();
  permission='prompt';
  // The earlier worker's persisted signal is restored even though the page did not see its event.
  assert.equal(element('syncLostNotice').dataset.lost,'true');
  fire('storage',{loss:{newValue:storage.loss}},'local');
  await settle();
  assert.equal(requests,0,'no unsolicited prompt');
  assert.equal(element('syncLostNotice').dataset.lost,'true');
  activation=true;
  fire('document:click',{target:{closest:()=>null}});
  fire('document:click',{target:{closest:()=>null}});
  await settle();await settle();
  assert.equal(requests,1,'overlapping taps do not prompt twice');
  assert.equal(calls.filter(c=>c.action==='PROBE').length,1);
  assert.equal(calls.filter(c=>c.action==='CHECK'&&c.recovery).length,1);
  assert.equal(drains,2);
  assert.equal(storage.recovered,1);
  assert.equal(element('syncLostNotice').dataset.lost,'false');
  assert.ok(logs.some(l=>l.event==='folder-recovery-confirmed'));
  // A button that discovers loss while the tap is still active asks immediately.
  permission='prompt';
  fire('storage',{loss:{newValue:{operation:'logs-list',reason:'permission-prompt',context:'page',time:2}}},'local');
  await settle();await settle();
  assert.equal(requests,2); assert.equal(drains,4);
  assert.equal(storage.recovered,2);
  // If the worker still has no permission, don't automatically re-prompt on every click.
  activation=false;permission='prompt';workerGrant='prompt';
  fire('storage',{loss:{newValue:{operation:'logs-delete',reason:'permission-prompt',context:'page',time:3}}},'local');
  activation=true;fire('document:click',{target:{closest:()=>null}});
  await settle();await settle();
  assert.equal(element('syncLostFix').textContent,'Choose folder');
  fire('document:click',{target:{closest:()=>null}});
  await settle();
  assert.equal(requests,3);
});

// The page as the pop-up or the tab view, with an access loss stored by an earlier page.
async function pageWithLoss({popup, permission, worker = permission, answer = 'prompt', tabs = [], firstPlace = true}) {
  const elements = new Map(), clicks = {}, sent = [], opened = [], created = [], updated = [], saved = {loss: {operation: 'sync-list', reason: 'permission-prompt', context: 'worker', time: 5}};
  const activation = {isActive: false}; // no tap while the page loads
  let requests = 0, pickers = 0;
  const element = id => {
    if (!elements.has(id)) {
      const classes = new Set(['hidden']);
      elements.set(id, {id, dataset: {}, textContent: '', after() {}, setAttribute() {}, querySelector: () => element(id + '-label'),
        addEventListener: (type, fn) => { if (type === 'click') clicks[id] = fn; },
        classList: {contains: x => classes.has(x), add: x => classes.add(x), toggle: (x, on) => on ? classes.add(x) : classes.delete(x)}});
    }
    return elements.get(id);
  };
  const ignore = {addListener() {}};
  const context = {
    document: {getElementById: element, visibilityState: 'visible', addEventListener: (type, fn) => { if (type === 'click') clicks.page = fn; }},
    navigator: {userActivation: activation}, window: {addEventListener() {}, close() {}}, localStorage: {getItem: () => null, setItem() {}},
    MutationObserver: class { observe() {} }, setInterval: () => 0, clearInterval() {}, console,
    chrome: {tabs: {query: async () => [{id: 7, url: 'https://example.com/'}, ...tabs], update: async (id, change) => { updated.push({id, ...change}); },
      create: async options => { if (options.index === 0 && !firstPlace) throw new Error('not here'); opened.push(options.url); created.push(options); }},
      runtime: {getURL: file => 'chrome-extension://x/' + file, onMessage: ignore, sendMessage(message, reply) { sent.push(message.action);
      reply({ok: true, value: message.action === 'PROBE' ? {permission: worker} : {connected: true, unavailable: worker !== 'granted', device: {deviceName: 'Synthetic'}}}); }},
      storage: {onChanged: ignore, local: {get: async () => ({...saved}), set: async values => Object.assign(saved, values)}}},
    ArboraPopup: {popup},
    ArboraSyncStore: {indexedDbStore: () => ({connection: async () => ({location: {directory: {}}})})},
    ArboraSyncLocation: {pagePermission: async () => permission, chooseDirectory: async () => { pickers++; throw Object.assign(new Error('closed'), {name: 'AbortError'}); },
      regrant: async () => { requests++; if (answer === 'granted') permission = worker = 'granted'; return {ok: answer === 'granted', before: 'prompt', after: answer}; }},
    ArboraLogStore: {ACCESS_LOSS: 'loss', ACCESS_RECOVERED: 'recovered', reportAccessLoss() {}, resetAccessLoss() {}},
  };
  context.globalThis = context;
  vm.runInNewContext(fs.readFileSync(path.join(dir, 'sync-ui.js'), 'utf8'), context);
  const settle = async () => { for (let i = 0; i < 5; i++) await new Promise(resolve => setImmediate(resolve)); };
  await settle();
  activation.isActive = true;
  return {saved, sent, opened, created, updated, settle, clicks, lost: () => element('syncLostNotice').dataset.lost, asked: () => requests + pickers};
}

test('pop-up: Fix opens the small access page, which asks; no tap asks in the pop-up itself', async () => {
  const page = await pageWithLoss({popup: true, permission: 'prompt'});
  assert.equal(page.lost(), 'true');
  page.clicks.page({target: {closest: () => null}});
  await page.settle();
  assert.equal(page.asked(), 0, 'an ordinary tap does nothing about the folder');
  await page.clicks.syncLostFix();
  assert.deepEqual(page.opened, ['chrome-extension://x/access.html?do=fix&back=7&new=1']);
  assert.equal(page.asked(), 0);
  const tab = await pageWithLoss({popup: false, permission: 'prompt'});
  tab.clicks.page({target: {closest: () => null}});
  await tab.settle();
  assert.equal(tab.asked(), 1, 'the tab view asks on any tap');
});

test('an old access loss is dropped without a tap once the page and the worker both reach the folder', async () => {
  for (const popup of [true, false]) {
    const page = await pageWithLoss({popup, permission: 'granted'});
    assert.equal(page.lost(), 'false');
    assert.equal(page.saved.recovered, 5, 'the next page does not show it again');
    assert.equal(page.asked(), 0);
  }
  const split = await pageWithLoss({popup: true, permission: 'granted', worker: 'prompt'});
  assert.equal(split.lost(), 'true', 'the worker still has no access');
  assert.equal(split.saved.recovered, undefined);
});

test('the small access page stays open: first place, one only, and Full opens it in the background', async () => {
  const keepUrl = 'chrome-extension://x/access.html?do=keep';
  const full = await pageWithLoss({popup: false, permission: 'prompt', answer: 'granted'});
  await full.clicks.syncLostFix(); await full.settle();
  assert.deepEqual(full.created.map(o => ({...o})), [{url: keepUrl + '&new=1', active: false, index: 0}]);
  const refused = await pageWithLoss({popup: false, permission: 'prompt'});
  await refused.clicks.syncLostFix(); await refused.settle();
  assert.deepEqual(refused.created, [], 'nothing to keep without access');
  const already = await pageWithLoss({popup: false, permission: 'prompt', answer: 'granted', tabs: [{id: 9, url: keepUrl}]});
  await already.clicks.syncLostFix(); await already.settle();
  assert.deepEqual(already.created, [], 'never two');
  const reuse = await pageWithLoss({popup: true, permission: 'prompt', tabs: [{id: 9, url: keepUrl}]});
  await reuse.clicks.syncLostFix();
  assert.deepEqual(reuse.created, []);
  assert.deepEqual(reuse.updated, [{id: 9, url: 'chrome-extension://x/access.html?do=fix&back=7', active: true}]);
  const other = await pageWithLoss({popup: true, permission: 'prompt', firstPlace: false});
  await other.clicks.syncLostFix();
  assert.deepEqual(other.opened, ['chrome-extension://x/access.html?do=fix&back=7&new=1'], 'opens elsewhere when first place is refused');
});
