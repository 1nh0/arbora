'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const nodeCore=require('..');
const root=path.resolve(__dirname,'../../..');
const canonical=fs.readFileSync(path.join(root,'packages/session-core/dist/arbora-session-core.global.js'),'utf8');
const packaged=fs.readFileSync(path.join(root,'apps/android/arbora-session-core.global.js'),'utf8');
function browserCore(){const context={URL,TextEncoder,atob,btoa};vm.runInNewContext(canonical,context,{filename:'arbora-session-core.global.js'});return context.ArboraSessionCore;}
const id=n=>`00000000-0000-4000-8000-${n.toString(16).padStart(12,'0')}`;
test('browser bundle is identical to the extension artifact and source build',()=>{
 assert.equal(canonical,packaged);assert(!canonical.includes('require('));
 const b=browserCore();assert.deepEqual(Object.keys(b).sort(),Object.keys(nodeCore).sort());
});
test('browser global and Node CommonJS produce identical canonical transitions',()=>{
 const b=browserCore(),t0='2026-11-13T00:00:00.000Z',t1='2026-11-13T00:00:01.000Z';
 let expectedJson;for(const core of [nodeCore,b]){
  const initial=core.createSession({sessionId:id(9),inboxId:id(1),createdAt:t0});
  const tab={id:id(2),folderId:id(1),order:0,url:'vivaldi://startpage/',title:'Start',customLabel:null,icon:null,metadata:{pinned:false},urlUnavailableReason:null};
  const s=core.deserializeSession(JSON.stringify({...initial,activeTabs:[tab]}));
  const result=core.closeTab(s,id(2),{closedAt:t1,updatedAt:t1});
  assert.equal(result.evictedCount,0);assert.equal(core.restorationEligibility(result.session.closedTabs[0].url).eligible,false);
  const json=core.serializeSession(result.session);assert.equal(core.serializeSession(core.deserializeSession(json)),json);
  if(core===nodeCore)expectedJson=json;else assert.equal(json,expectedJson);
 }
});
