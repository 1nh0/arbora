'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const vm=require('node:vm');
const fs=require('node:fs');
const path=require('node:path');
const crypto=require('node:crypto').webcrypto;
const root=path.resolve(__dirname,'..');
// Same load order as background.js: the shared core bundle, the session modules, then the worker.
const SCRIPTS=['arbora-session-core.global.js','manager-session-model.js','manager-session-runtime.js',
 'manager-session-store.js','manager-session-service.js','manager-background.js'];
const sources=SCRIPTS.map(file=>[file,fs.readFileSync(path.join(root,file),'utf8')]);
const SESSION_KEY='arboraAndroidSessionV1';
const flush=()=>new Promise(r=>setImmediate(r));
function event() {
 const handlers=[];
 return {addListener(fn){handlers.push(fn);},fire(...args){return handlers.map(fn=>fn(...args));},handlers};
}
function harness(initial={},session={}){
 const saved=structuredClone(initial);
 const events={onInstalled:event(),onStartup:event(),onChanged:event(),onClicked:event(),onMessage:event(),
  onRemoved:event(),onCreated:event(),onUpdated:event(),onReplaced:event()};
 const calls={popup:[],creates:[],updates:[],removes:[],tabsQueries:[],groupsQueries:0,gets:[],windows:[],forbidden:[]};
 const controls={queryEmpty:false};
 let actionPopup='';
 let tabs=[
  {id:17,windowId:1,groupId:4,index:0,title:'Duplicate',url:'https://example.test/same'},
  {id:18,windowId:1,groupId:4,index:1,title:'Duplicate',url:'https://example.test/same'},
  {id:19,windowId:1,groupId:-1,index:2,title:'Other',url:'https://example.test/other'}
 ];
 const context=vm.createContext({crypto,URL,TextEncoder,atob,btoa,setTimeout,clearTimeout});
 // Like the browser, storage returns objects of the extension's own realm.
 const own=vm.runInContext('value=>value===undefined?undefined:JSON.parse(JSON.stringify(value))',context);
 const forbidden=name=>()=>{calls.forbidden.push(name);throw Error('forbidden native mutation');};
 const chrome={
  runtime:{id:'manager-test-extension',getURL:path=>'chrome-extension://manager-test-extension/'+path,
   onInstalled:events.onInstalled,onStartup:events.onStartup,onMessage:events.onMessage},
  storage:{local:{
   async get(keys){const output={};for(const key of typeof keys==='string'?[keys]:keys)output[key]=own(saved[key]);return output;},
   async set(data){if(controls.failWrites)throw Error('QUOTA_BYTES quota exceeded for private https://example.test/');
    Object.assign(saved,structuredClone(data));
    events.onChanged.fire(Object.fromEntries(Object.keys(data).map(k=>[k,{newValue:data[k]}])),'local');
   }
  },session:{
   async get(k){return {[k]:session[k]};},
   async set(data){Object.assign(session,data);}
  },onChanged:events.onChanged},
  action:{onClicked:events.onClicked,async setPopup({popup}){actionPopup=popup;calls.popup.push(popup);},
   async getPopup(){return actionPopup;}},
  windows:{async update(id,values){calls.windows.push({id,values})}},
  tabs:{onRemoved:events.onRemoved,onCreated:events.onCreated,onUpdated:events.onUpdated,onReplaced:events.onReplaced,
   async get(id){calls.gets.push(id);const tab=tabs.find(t=>t.id===id);if(!tab)throw Error('No tab with id: '+id);return {...tab}},async query(query){calls.tabsQueries.push(query);
    if(query.url&&controls.queryError)throw Error('private browser query failure');
    if(query.url&&controls.queryEmpty)return [];
    if(query.url)return tabs.filter(t=>t.url===query.url).map(t=>({...t}));
    return tabs.map(t=>({...t}));},
   async update(id,values){calls.updates.push({id,values});return {id,...values};},
   async create(values){calls.creates.push(values);const tab={id:100,windowId:1,...values};tabs.push(tab);return tab;},
   async remove(...ids){for(const id of [].concat(...ids)){calls.removes.push(id);const i=tabs.findIndex(t=>t.id===id);
    if(i<0)throw Error('No tab with id: '+id);tabs.splice(i,1);events.onRemoved.fire(id,{windowId:1,isWindowClosing:false});}},
   move:forbidden('tabs.move'),group:forbidden('tabs.group'),ungroup:forbidden('tabs.ungroup')},
  tabGroups:{async query(){calls.groupsQueries+=1;return [{id:4,windowId:1,title:'Research'}];},
   update:forbidden('tabGroups.update'),move:forbidden('tabGroups.move')}
 };
 context.chrome=chrome;
 for(const [filename,source] of sources)vm.runInContext(source,context,{filename});
 async function send(action,options={},from='manager-test-extension',senderUrl='chrome-extension://manager-test-extension/dashboard.html') {
  const message={channel:'TabTreeManagerV1',action,...options};
  // Await the worker's actual reply instead of polling a fixed number of
  // event-loop flushes; a slower storage commit can no longer flake as
  // 'No worker response'.
  let accepted;
  const reply=await new Promise((resolve,reject)=>{
   accepted=events.onMessage.fire(message,{id:from,url:senderUrl},resolve);
   if(!accepted.some(x=>x===true))reject(Error('Message channel unavailable'));
  });
  return JSON.parse(JSON.stringify(reply));
 }
 return {chrome,events,send,saved,calls,session,controls,setTabs(next){tabs=next},get tabs(){return tabs},
  async drain(){for(let n=0;n<200;n++)await flush();}};
}
// Keys this extension does not own (for example left by an earlier build) must never be read or changed.
const FOREIGN={ttAndroidAcceptedV1:{secret:'protected'},ttAndroidManagerV1:{schemaVersion:1,folders:[{id:'f',name:'Old',parentId:null,order:0}]},otherExtensionDataV1:{o:1}};
const command=(h,cmd,url)=>h.send('COMMAND',{command:cmd},undefined,url);

test('starting the Manager creates one fresh Tree with an Inbox and touches no foreign key',async()=>{
 const h=harness({...FOREIGN});
 await h.drain();
 const before=structuredClone(h.saved);
 const result=await h.send('STATE');
 assert.equal(result.ok,true);
 const {session,stacks,mode,store}=result.data;
 assert.equal(store.status,'ready');
 assert.deepEqual(session.folders.map(f=>[f.type,f.name]),[['inbox','Inbox']],'fresh start: legacy hierarchy not imported');
 assert.equal(session.activeTabs.length,3,'creation scope adopts every eligible tab into the Inbox');
 assert.ok(session.activeTabs.every(t=>t.folderId===session.inboxId));
 assert.equal(stacks[0].title,'Research');assert.equal(stacks[0].count,2);
 assert.equal(mode.launchMode,'popup','27: the pop-up is the default');
 for(const key of Object.keys(before))assert.deepEqual(h.saved[key],before[key],key+' untouched');
 assert.deepEqual(Object.keys(h.saved).filter(k=>!(k in before)),[SESSION_KEY]);
 assert.equal(h.calls.creates.length,0);assert.equal(h.calls.updates.length,0);assert.deepEqual(h.calls.forbidden,[]);
});
test('duplicate native tabs get distinct logical IDs; moving them never touches native stacks',async()=>{
 const h=harness();
 const initial=(await h.send('STATE')).data;
 const ids=initial.session.activeTabs.map(t=>t.id);
 assert.equal(new Set(ids).size,3);
 const created=await command(h,{type:'CREATE_FOLDER',name:'Work',parentId:null});
 assert.equal(created.ok,true);
 const folderId=created.data.result.folderId;
 const moved=await command(h,{type:'MOVE_TABS',tabIds:ids.slice(0,2),folderId});
 assert.equal(moved.ok,true);
 assert.deepEqual(moved.data.session.activeTabs.filter(t=>t.folderId===folderId).map(t=>t.id),ids.slice(0,2));
 assert.equal(moved.data.revision,h.saved[SESSION_KEY].session.revision,'success only after the durable write');
 const current=(await h.send('STATE')).data;
 assert.equal(current.stacks[0].count,2,'native stack membership unchanged');
 assert.deepEqual([h.calls.updates.length,h.calls.creates.length,h.calls.forbidden.length],[0,0,0]);
});
test('unknown or duplicate logical IDs are refused and nothing changes',async()=>{
 const h=harness();
 const s=(await h.send('STATE')).data;const id=s.session.activeTabs[0].id;
 const before=structuredClone(h.saved[SESSION_KEY]);
 for(const tabIds of [[id,'00000000-0000-4000-8000-00000000ffff'],[id,id],[],'x']){
  const r=await command(h,{type:'MOVE_TABS',tabIds,folderId:s.session.inboxId});
  assert.equal(r.ok,false);assert.match(r.error,/^Manager: /);
 }
 assert.deepEqual(h.saved[SESSION_KEY],before);
});
test('after a restart, a reused native ID with a different URL waits to join the Tree and its saved tab shows not open',async()=>{
 const h=harness(FOREIGN,{});
 const old=(await h.send('STATE')).data;
 const next=harness(structuredClone(h.saved),{});
 next.setTabs(next.tabs.map(t=>t.id===17?{...t,url:'https://different.example.test/'}:t));
 const now=(await next.send('STATE')).data;
 assert.notEqual(old.scope,now.scope);
 assert.deepEqual(now.session.activeTabs,old.session.activeTabs,'nothing is adopted or removed');
 assert.deepEqual(now.onDevice,[]);
 assert.equal(now.pendingNativeTabs,1,'it waits through the settle time, then joins Inbox');
 assert.ok(Object.values(now.links).includes('unlinked'),'the saved tab that no longer matches shows not open');
 assert.deepEqual(next.calls.creates,[]);
});

test('action switch persists popup mode and icon never enumerates native inventory for navigation',async()=>{
 const h=harness();await h.drain();
 let mode=await h.send('SET_MODE',{mode:'popup'});
 assert.equal(mode.ok,true);
 assert.equal(mode.data.expectedPopup,'dashboard.html?popup');
 assert.equal(h.saved.arboraAndroidSettingsV1.launchMode,'popup');
 h.events.onClicked.fire();await h.drain();
 assert.equal(h.calls.creates.length,0);
 mode=await h.send('SET_MODE',{mode:'tab'});await h.drain();
 assert.equal(mode.data.launchMode,'tab');
 h.events.onClicked.fire();await h.drain();
 assert.equal(h.calls.creates.length,1);
 assert.equal(h.calls.creates[0].url,'chrome-extension://manager-test-extension/dashboard.html');
 assert.equal(h.calls.creates[0].active,true);
 assert.deepEqual(structuredClone(h.calls.tabsQueries.at(-1)),{url:'chrome-extension://manager-test-extension/dashboard.html'});
});
test('only explicit FOCUS_TAB on a linked, observed tab activates it',async()=>{
 const h=harness();
 const s=(await h.send('STATE')).data;
 assert.equal(h.calls.updates.length,0);
 for(const tabId of [17,'00000000-0000-4000-8000-00000000ffff']){
  const invalid=await h.send('FOCUS_TAB',{tabId});assert.equal(invalid.ok,false);
 }
 assert.equal(h.calls.updates.length,0);
 const first=s.session.activeTabs[0].id;
 const valid=await h.send('FOCUS_TAB',{tabId:first});
 assert.equal(valid.ok,true);
 assert.deepEqual(structuredClone(h.calls.updates),[{id:17,values:{active:true}}]);
});

test('untrusted sender and malformed commands are refused',async()=>{
 const h=harness();
 assert.equal((await h.send('STATE',{},'untrusted-extension')).ok,false);
 assert.equal((await h.send('SET_MODE',{mode:'none'})).ok,false);
 assert.equal((await h.send('COMMAND',{command:{type:'SCAN'}})).ok,false);
 assert.equal(h.calls.updates.length,0);
});
const FULL='chrome-extension://manager-test-extension/dashboard.html';
const QUICK='chrome-extension://manager-test-extension/dashboard.html?popup';
const NAVKEY='arboraAndroidDashboardTabsV1';
test('legacy restore, legacy export and native stack copy are gone',async()=>{
 const h=harness({...FOREIGN});
 for(const action of ['IMPORT_MANAGER_BACKUP','EXPORT_MANAGER_BACKUP']){
  const r=await h.send(action,{backup:{}});assert.equal(r.ok,false);assert.match(r.error,/Unsupported action/);
 }
 const copy=await command(h,{type:'COPY_NATIVE_STACK',stackKey:'1:4'});
 assert.equal(copy.ok,false);assert.match(copy.error,/Unsupported command/);
 assert.deepEqual(h.saved.ttAndroidManagerV1,FOREIGN.ttAndroidManagerV1);
 assert.deepEqual((await h.send('STATE')).data.session.folders.map(f=>f.type),['inbox']);
});
test('native events: close only on an individual removal; window closing and replacement keep the tab',async()=>{
 const h=harness();
 const s=(await h.send('STATE')).data;
 const uuid=native=>s.session.activeTabs[[17,18,19].indexOf(native)].id;
 h.events.onRemoved.fire(17,{windowId:1,isWindowClosing:true});await h.drain();
 h.events.onReplaced.fire(40,18);await h.drain();
 h.events.onRemoved.fire(18,{windowId:1,isWindowClosing:false});await h.drain();
 h.events.onRemoved.fire(19,{windowId:1,isWindowClosing:false});await h.drain();
 const after=h.saved[SESSION_KEY];
 assert.deepEqual(after.session.activeTabs.map(t=>t.id),[uuid(17),uuid(18)]);
 assert.deepEqual(after.session.closedTabs.map(t=>t.id),[uuid(19)]);
 assert.deepEqual(after.runtime.bindings.find(([n])=>n===40),[40,uuid(18)],'replacement keeps the logical tab');
 h.setTabs([...h.tabs,{id:50,windowId:1,groupId:-1,index:3,title:'New',url:'https://example.test/new'}]);
 h.events.onCreated.fire(h.tabs.at(-1));await h.drain();
 assert.equal(h.saved[SESSION_KEY].session.activeTabs.length,3,'a genuinely new tab is adopted');
 assert.deepEqual(h.calls.forbidden,[]);
});
test('close, reopen and confirmed native open: explicit, eligibility-gated, one tab',async()=>{
 const h=harness();
 const s=(await h.send('STATE')).data;
 const id=s.session.activeTabs[2].id;
 const stillOpen=s.session.activeTabs[0].id;
 // Close fires only after the in-page confirmation, and only for a verified binding.
 const unconfirmed=await command(h,{type:'CLOSE_TAB',tabId:id});
 assert.equal(unconfirmed.ok,false);assert.match(unconfirmed.error,/confirm/i);
 assert.deepEqual(h.calls.removes,[]);
 const closed=await command(h,{type:'CLOSE_TAB',tabId:id,confirmed:true});
 assert.equal(closed.ok,true);assert.equal(closed.data.session.closedTabs[0].id,id);
 assert.equal(closed.data.result.nativeClosed,true);
 assert.deepEqual(h.calls.removes,[19],'the confirmed Close closes the linked browser tab');
 assert.equal(h.saved[SESSION_KEY].runtime.bindings.some(([,u])=>u===id),false,'the binding is cleared with the tab');
 const reopened=await command(h,{type:'REOPEN_TAB',tabId:id});
 assert.equal(reopened.data.result.reopened,true);
 assert.equal(h.calls.creates.length,0,'logical reopen never opens a native tab');
 const linked=await command(h,{type:'OPEN_IN_BROWSER',tabId:stillOpen,confirmed:true});
 assert.equal(linked.ok,false);assert.match(linked.error,/already open/i,'still bound to the observed tab 17');
 const unconfirmedOpen=await command(h,{type:'OPEN_IN_BROWSER',tabId:id});
 assert.equal(unconfirmedOpen.ok,false);assert.match(unconfirmedOpen.error,/confirm/i);
 const opened=await command(h,{type:'OPEN_IN_BROWSER',tabId:id,confirmed:true});
 assert.equal(opened.ok,true);
 assert.deepEqual(structuredClone(h.calls.creates),[{url:'https://example.test/other',active:true}]);
 assert.equal(opened.data.links[id],'linked');
 assert.deepEqual(h.calls.forbidden,[]);
});
test('a partial observation never closes or reassigns missing tabs',async()=>{
 const h=harness();const initial=(await h.send('STATE')).data;
 h.setTabs([{id:17,windowId:1,index:0,groupId:4,title:'Duplicate',url:'https://example.test/same'}]);
 const state=(await h.send('STATE')).data;
 assert.equal(state.session.activeTabs.length,3);
 assert.equal(state.session.revision,initial.session.revision,'idle observation does not bump the revision');
 // 0.9.2 decision C (Nelson, 11 Dec 2026): links to tabs the browser no longer has are dropped, so those records
 // show "not open" and can be opened again. The records themselves are kept, never closed or reassigned.
 assert.deepEqual(Object.values(state.links).sort(),['linked','unlinked','unlinked']);
 assert.deepEqual(h.calls.removes,[],'observation is never a browser removal');
});
test('worker wake retains the browser-session scope; no session API conservatively invalidates it',async()=>{
 const session={};let h=harness({},session);const first=(await h.send('STATE')).data.scope;
 h=harness(h.saved,session);assert.equal((await h.send('STATE')).data.scope,first);
 h=harness({},{});h.chrome.storage.session=undefined;const fallback=(await h.send('STATE')).data.scope;
 const next=harness(h.saved,{});next.chrome.storage.session=undefined;
 assert.notEqual((await next.send('STATE')).data.scope,fallback);
});
test('failed mode/storage operations preserve saved values and redact browser error details',async()=>{
 const h=harness(FOREIGN);
 await h.send('STATE');
 const before=structuredClone(h.saved);
 h.chrome.action.setPopup=async()=>{throw Error('private browser URL must not escape');};
 const mode=await h.send('SET_MODE',{mode:'popup'});assert.equal(mode.ok,false);
 assert(!mode.error.includes('private browser'));assert.deepEqual(h.saved,before);
 h.controls.failWrites=true;
 const write=await command(h,{type:'CREATE_FOLDER',name:'Not saved',parentId:null});
 assert.equal(write.ok,false);assert.match(write.error,/storage is full/i);assert(!write.error.includes('example.test'));
 assert.deepEqual(h.saved,before);
 h.controls.failWrites=false;
 assert.equal((await h.send('STATE')).data.session.revision,before[SESSION_KEY].session.revision);
});
test('an unreadable saved Tree is reported and protected',async()=>{
 const h=harness({...FOREIGN,[SESSION_KEY]:'corrupt'});
 const s=await h.send('STATE');
 assert.equal(s.ok,true);assert.equal(s.data.session,null);assert.equal(s.data.store.status,'unreadable');
 const w=await command(h,{type:'CREATE_FOLDER',name:'x',parentId:null});
 assert.equal(w.ok,false);assert.match(w.error,/protected/);
 assert.equal(h.saved[SESSION_KEY],'corrupt');
});
test('concurrent commands from Quick Popup and Full Dashboard commit in order on one Tree',async()=>{
 const h=harness();await h.send('STATE');
 const results=await Promise.all(Array.from({length:8},(_,i)=>
  command(h,{type:'CREATE_FOLDER',name:'F'+i,parentId:null},i%2?QUICK:FULL)));
 assert.ok(results.every(r=>r.ok));
 const revisions=results.map(r=>r.data.revision);
 assert.deepEqual(revisions,[...revisions].sort((a,b)=>a-b));assert.equal(new Set(revisions).size,8);
 assert.equal(h.saved[SESSION_KEY].session.folders.length,9);
});

test('27: the pop-up is the default and opens the same page; tab mode keeps no action popup',async()=>{
 const h=harness();await h.drain();assert.equal(h.calls.popup.at(-1),'dashboard.html?popup');
 const mode=await h.send('SET_MODE',{mode:'tab'});assert.equal(mode.data.expectedPopup,'');assert.equal(h.calls.popup.at(-1),'');
});
test('shared opener reuses known dashboard when own-URL query is empty',async()=>{
 const h=harness();await h.send('OPEN_DASHBOARD');h.controls.queryEmpty=true;
 assert.equal((await h.send('OPEN_DASHBOARD')).data.outcome,'activated');
 assert.equal(h.calls.creates.length,1);assert.equal(h.calls.updates.at(-1).id,100);assert.equal(h.calls.windows.length,1);
});
test('popup Full Dashboard action and toolbar use one serialized opener',async()=>{
 const h=harness();h.controls.queryEmpty=true;
 await Promise.all([h.send('OPEN_DASHBOARD',{},undefined,QUICK),h.send('OPEN_DASHBOARD')]);
 h.events.onClicked.fire();await h.drain();assert.equal(h.calls.creates.length,1);
 assert(h.calls.tabsQueries.every(q=>q.url===FULL));
});
test('foreign/stale IDs are never activated and uncertain/failed activation never spawns a copy',async()=>{
 for(const kind of ['foreign','missing-url','get-unavailable','get-failed','update-unavailable','update-failed']){
  const h=harness({[NAVKEY]:[80]});h.controls.queryEmpty=true;
  h.setTabs([{id:80,windowId:1,url:kind==='foreign'?'https://unrelated.example/':FULL}]);
  if(kind==='missing-url')h.setTabs([{id:80,windowId:1}]);
  if(kind==='get-unavailable')h.chrome.tabs.get=undefined;
  if(kind==='get-failed')h.chrome.tabs.get=async()=>{throw Error('unknown private details');};
  if(kind==='update-unavailable')h.chrome.tabs.update=undefined;
  if(kind==='update-failed')h.chrome.tabs.update=async()=>{throw Error('private failure');};
  const result=await h.send('OPEN_DASHBOARD');
  if(kind==='foreign'){assert.equal(h.calls.updates.length,0);assert.equal(result.data.outcome,'created');}
  else{assert(['unverified','activation-failed'].includes(result.data.outcome));assert.equal(h.calls.creates.length,0,kind);}
 }
});
test('own URL fallback, closed IDs and registration handle previous copies conservatively',async()=>{
 const h=harness();h.setTabs([{id:80,windowId:1,url:FULL},{id:81,windowId:1,url:FULL}]);
 await h.send('REGISTER_DASHBOARD',{tabId:80});await h.send('REGISTER_DASHBOARD',{tabId:81});
 h.controls.queryEmpty=true;await h.send('OPEN_DASHBOARD');assert.equal(h.calls.updates.at(-1).id,81);
 h.events.onRemoved.fire(81);await h.drain();h.setTabs([{id:80,windowId:1,url:FULL}]);
 await h.send('OPEN_DASHBOARD');assert.equal(h.calls.updates.at(-1).id,80);assert.equal(h.calls.creates.length,0);
 h.setTabs([]);await h.send('OPEN_DASHBOARD');assert.equal(h.calls.creates.length,1);
});
test('persisted dashboard IDs survive worker wake but foreign IDs in a new browser are rejected',async()=>{
 let h=harness();await h.send('OPEN_DASHBOARD');const saved=structuredClone(h.saved);
 h=harness(saved);h.setTabs([{id:100,url:FULL,windowId:1}]);h.controls.queryEmpty=true;
 await h.send('OPEN_DASHBOARD');assert.equal(h.calls.creates.length,0);
 h=harness(saved);h.setTabs([{id:100,url:'https://unrelated.example/'}]);h.controls.queryEmpty=true;
 await h.send('OPEN_DASHBOARD');assert.equal(h.calls.updates.length,0);
});
test('the pop-up is the same page as the tab view and may do everything it does; other pages may not',async()=>{
 const h=harness();await h.send('STATE');
 for(const action of ['LAUNCH_DIAGNOSTIC','CHECK_LAUNCH_CAPABILITIES','JOURNAL_SNAPSHOT'])assert.equal((await h.send(action,{},undefined,QUICK)).ok,true,action);
 assert.equal((await h.send('SESSION_FILES',{operation:{type:'LIST'}},undefined,QUICK)).ok,true);
 const before=structuredClone(h.saved);
 for(const url of [FULL+'?other',FULL.replace('dashboard','other')]){
  const r=await h.send('SET_MODE',{mode:'popup'},undefined,url);assert.equal(r.ok,false);assert.match(r.error,/Open Arbora/);
 }
 assert.deepEqual(h.saved,before);
 const created=await command(h,{type:'CREATE_FOLDER',name:'Quick folder',parentId:null},QUICK);
 assert.equal(created.ok,true);
 assert.deepEqual((await h.send('STATE')).data.session.folders.map(f=>f.name),['Inbox','Quick folder']);
});
test('Pop-up button: sets the pop-up, opens it, and restores what the icon opens, also after a failure',async()=>{
 const h=harness();await h.drain();await h.send('SET_MODE',{mode:'tab'}); // the icon opens the tab view, so there is something to restore
 assert.match((await h.send('OPEN_POPUP')).error,/can’t open the pop-up/,'a browser without openPopup says so');
 const seen=[];h.chrome.action.openPopup=async()=>{seen.push(h.calls.popup.at(-1));};
 assert.equal((await h.send('OPEN_POPUP')).ok,true);
 assert.deepEqual(seen,['dashboard.html?popup']);assert.equal(h.calls.popup.at(-1),'');
 h.chrome.action.openPopup=async()=>{throw Error('no');};
 assert.match((await h.send('OPEN_POPUP')).error,/didn’t open/);assert.equal(h.calls.popup.at(-1),'');
});
test('full-only launch diagnostics are aggregate and deep links never perform file operations',async()=>{
 const h=harness();await h.send('OPEN_DASHBOARD',{section:'files'},undefined,QUICK);
 const d=(await h.send('LAUNCH_DIAGNOSTIC')).data;const serialized=JSON.stringify(d);
 for(const secret of ['chrome-extension','Duplicate','example.test','manager-test-extension'])assert(!serialized.includes(secret));
 assert(Object.values(d.counters).every(Number.isSafeInteger));
 assert.equal((await h.send('CONSUME_DASHBOARD_INTENT')).data.section,'files');
 assert.equal(h.saved.arboraAndroidSettingsV1,undefined);
});
test('one page for both views; browser dialogs and direct Tree writes are never used',()=>{
 const html=fs.readFileSync(path.join(root,'dashboard.html'),'utf8');
 assert.match(html,/<head>[\s\S]*popup-size\.js[\s\S]*<\/head>/,'the size is set before anything is drawn');
 for(const file of ['manager-tree-ui.js','manager-ui.js','sync-ui.js','tab-journal.js'])
  assert.doesNotMatch(fs.readFileSync(path.join(root,file),'utf8'),/(?:window|globalThis)\.(?:confirm|prompt|alert)\(/,file);
 assert.doesNotMatch(fs.readFileSync(path.join(root,'manager-tree-ui.js'),'utf8'),/storage\.local\.set|FileReader|Blob/);
});

test('failed dashboard lookup without cached IDs fails conservatively',async()=>{
 const h=harness();h.controls.queryError=true;
 const r=await h.send('OPEN_DASHBOARD');assert.equal(r.data.outcome,'unverified');
 assert.equal(h.calls.creates.length,0);assert.equal(h.calls.updates.length,0);
 const d=(await h.send('LAUNCH_DIAGNOSTIC')).data;assert.equal(d.counters.queryFailures,1);
 assert(!JSON.stringify(d).includes('private browser'));
});

test('verified inactive fallback focuses only its own tab and reports missing window focus',async()=>{
 const h=harness();h.setTabs([{id:70,url:FULL,windowId:7,active:false}]);
 h.chrome.windows.update=async()=>{throw Error('private focus error');};
 const r=await h.send('OPEN_DASHBOARD');assert.equal(r.data.outcome,'activated');assert.equal(r.data.windowFocused,false);
 assert.deepEqual(JSON.parse(JSON.stringify(h.calls.updates)),[{id:70,values:{active:true}}]);assert.equal(h.calls.creates.length,0);
 assert.equal((await h.send('LAUNCH_DIAGNOSTIC')).data.counters.windowFocusUnavailable,1);
});
test('dashboard registration requires full document and verified ownership',async()=>{
 const h=harness();h.setTabs([{id:70,url:FULL,windowId:7},{id:71,url:'https://foreign.example/'}]);
 assert.equal((await h.send('REGISTER_DASHBOARD',{tabId:70},undefined,QUICK)).data.registered,false);
 assert.equal((await h.send('REGISTER_DASHBOARD',{tabId:71})).data.registered,false);
 assert.equal((await h.send('REGISTER_DASHBOARD',{tabId:70})).data.registered,true);
 assert.deepEqual(h.saved[NAVKEY],[70]);
});

test('every Manager operation, including files and native review, writes only arboraAndroid* keys and leaves foreign data intact',async()=>{
 const h=harness(structuredClone(FOREIGN),{});
 const written=new Set();const set=h.chrome.storage.local.set;
 h.chrome.storage.local.set=async values=>{Object.keys(values).forEach(k=>written.add(k));return set(values);};
 const ok=async promise=>{const r=await promise;assert.equal(r.ok,true,r.error);return r.data;};
 const s=await ok(h.send('STATE'));const [a,b,c]=s.session.activeTabs.map(t=>t.id);
 const work=(await ok(command(h,{type:'CREATE_FOLDER',name:'Work',parentId:null}))).result.folderId;
 await ok(command(h,{type:'MOVE_TABS',tabIds:[a],folderId:work}));
 await ok(command(h,{type:'REORDER_TAB',tabId:b,direction:1}));
 await ok(command(h,{type:'CLOSE_TAB',tabId:c,confirmed:true}));
 await ok(command(h,{type:'REOPEN_TAB',tabId:c}));
 await ok(h.send('FOCUS_TAB',{tabId:a}));
 const files=op=>ok(h.send('SESSION_FILES',{operation:op}));
 await files({type:'SAVE',name:'Copy'});await files({type:'LIST'});
 const exported=await files({type:'EXPORT',source:'active'});
 const p=await files({type:'PREVIEW',source:'file',canonical:exported.canonical});
 await files({type:'REPLACE',source:'file',canonical:exported.canonical,expectedRevision:p.expectedRevision,confirmed:true});
 assert.equal((await h.send('SESSION_FILES',{operation:{type:'PREVIEW',source:'file',canonical:'{}'}})).ok,false);
 const review=op=>ok(h.send('NATIVE_REVIEW',{operation:op}));
 const relink=await review({type:'PREVIEW_RELINK'});
 await review({type:'RELINK',token:relink.token,expectedRevision:relink.expectedRevision,confirmed:true});
 const structure=await review({type:'PREVIEW_STRUCTURE'});
 // Both duplicate-URL tabs are verified browser links, so both move: no URL guess is needed.
 assert.deepEqual(structure.groups,[{name:'Research',count:2}]);
 await review({type:'IMPORT_STRUCTURE',token:structure.token,expectedRevision:structure.expectedRevision,confirmed:true});
 await ok(h.send('SET_MODE',{mode:'popup'}));
 h.events.onRemoved.fire(19,{windowId:1,isWindowClosing:false});h.events.onReplaced.fire(40,18);await h.drain();
 for(const key of Object.keys(FOREIGN))assert.deepEqual(h.saved[key],FOREIGN[key],key+' unchanged');
 assert.deepEqual([...written].filter(k=>!k.startsWith('arboraAndroid')),[],'only arboraAndroid* keys are written');
 assert.deepEqual(h.calls.forbidden,[]);assert.equal(h.calls.creates.length,0);
});


test('native stack import reads live stacks on request; a partial browser report moves fewer tabs and removes nothing',async()=>{
 const h=harness();
 const ok=async promise=>{const r=await promise;assert.equal(r.ok,true,r.error);return r.data;};
 const before=(await ok(h.send('STATE'))).session;
 assert.equal(before.activeTabs.length,3);
 // Vivaldi now reports only one of the three tabs (a partial enumeration).
 h.setTabs(h.tabs.filter(t=>t.id===17));
 const review=op=>ok(h.send('NATIVE_REVIEW',{operation:op}));
 const preview=await review({type:'PREVIEW_STRUCTURE'});
 assert.equal(preview.observedTabs,1);
 assert.deepEqual(preview.groups,[{name:'Research',count:1}]);
 const result=await review({type:'IMPORT_STRUCTURE',token:preview.token,expectedRevision:preview.expectedRevision,confirmed:true});
 assert.equal(result.count,1);
 const after=(await ok(h.send('STATE'))).session;
 assert.equal(after.activeTabs.length,3,'unreported tabs keep their records');
 assert.equal(after.closedTabs.length,0,'nothing is treated as closed');
 const research=after.folders.find(f=>f.name==='Research');
 assert.ok(research);assert.equal(after.activeTabs.filter(t=>t.folderId===research.id).length,1);
 assert.equal(after.activeTabs.filter(t=>t.folderId===after.inboxId).length,2);
 assert.deepEqual(h.calls.forbidden,[]);assert.equal(h.calls.creates.length,0);assert.deepEqual(h.calls.removes,[]);
 // A stale preview token is refused after the Tree changed.
 const stale=await h.send('NATIVE_REVIEW',{operation:{type:'IMPORT_STRUCTURE',token:preview.token,expectedRevision:preview.expectedRevision,confirmed:true}});
 assert.equal(stale.ok,false);
});
