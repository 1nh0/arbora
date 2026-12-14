'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const core=require('..');
const id=n=>'00000000-0000-4000-8000-'+n.toString(16).padStart(12,'0');
const init=()=>core.createSession({sessionId:id(900),inboxId:id(1),createdAt:'2026-11-18T00:00:00.000Z'});
const record=(n,order,url='https://example.test/'+n)=>({id:id(n),folderId:id(1),order,url,title:'Tab '+n,customLabel:null,icon:null,metadata:{pinned:false},urlUnavailableReason:null});
const native=(n,url,index,windowId=1)=>({id:n,url,index,windowId});
function session(...values){
 const base=init();
 return core.validateSession({...base,activeTabs:values.map((v,i)=>record(i+10,i,v))});
}
const plan=(s,live,options={})=>core.planRelink(s,[],live,{epoch:'current',...options});
const matched=p=>p.matches.map(x=>x.logicalId);
test('complete session matches with no review result and no native mutation',()=>{
 const s=session('https://example.test/a','https://example.test/b');
 const tabs=[native(20,s.activeTabs[0].url,0),native(21,s.activeTabs[1].url,1)];
 const before=JSON.stringify({s,tabs}),p=plan(s,tabs);
 assert.deepEqual(matched(p),s.activeTabs.map(t=>t.id));
 assert.equal(p.unmatchedLive.length,0);assert.equal(p.notOpen.length,0);
 assert.equal(Object.hasOwn(p,'ambiguous'),false);
 assert.equal(JSON.stringify({s,tabs}),before);
});
test('duplicate URLs pair by position and extra live copies stay on this device',()=>{
 const s=session('https://example.test/same','https://example.test/same');
 const p=plan(s,[native(20,'https://example.test/same',0),native(21,'https://example.test/same',1),native(22,'https://example.test/same',2)]);
 assert.deepEqual(p.matches.map(m=>m.nativeId),[20,21]);
 assert.deepEqual(p.unmatchedLive.map(t=>t.id),[22]);
});
test('one of 50 saved tabs seen in a partial inventory leaves 49 not open',()=>{
 const s=session(...Array.from({length:50},(_,i)=>'https://example.test/'+i));
 const p=plan(s,[native(41,'https://example.test/25',0)]);
 assert.equal(p.matches.length,1);assert.equal(p.notOpen.length,49);assert.equal(p.unmatchedLive.length,0);
});
test('unrelated tabs on another device are not position-guessed',()=>{
 const s=session('https://example.test/a','https://example.test/b');
 const p=plan(s,[native(1,'https://other.test/x',0),native(2,'https://other.test/y',1)]);
 assert.equal(p.matches.length,0);assert.equal(p.unmatchedLive.length,2);assert.equal(p.notOpen.length,2);
});
test('navigation change is matched using two URL neighbour anchors',()=>{
 const s=session('https://example.test/left','https://example.test/original','https://example.test/right');
 const p=plan(s,[native(20,'https://example.test/left',0),native(21,'https://example.test/navigated',1),native(22,'https://example.test/right',2)]);
 assert.equal(p.matches.length,3);
 assert.deepEqual(p.matches.find(m=>m.logicalId===s.activeTabs[1].id),{
  logicalId:s.activeTabs[1].id,nativeId:21,windowId:1,epoch:'current',origin:'relinked-slot'
 });
});
test('reordered native window matches by URL even if positions differ',()=>{
 const s=session('https://example.test/a','https://example.test/b','https://example.test/c');
 const p=plan(s,[native(20,'https://example.test/c',0),native(21,'https://example.test/a',1),native(22,'https://example.test/b',2)]);
 assert.equal(p.matches.length,3);assert.equal(p.notOpen.length,0);
});
test('reserved bindings, pending removals, blocked URLs and quarantined tabs are kept separate',()=>{
 const s=session('https://example.test/a','https://example.test/b','https://example.test/c');
 const live=[native(20,s.activeTabs[0].url,0),native(21,s.activeTabs[1].url,1),native(22,s.activeTabs[2].url,2)];
 const p=core.planRelink(s,[{logicalId:s.activeTabs[0].id,nativeId:20,windowId:1,epoch:'current'}],live,{
  epoch:'current',pendingRemovals:[{logicalId:s.activeTabs[1].id}],quarantinedNativeIds:[22]
 });
 assert.equal(p.matches.length,0);assert.equal(p.notOpen.length,2);
 assert.equal(p.unmatchedLive.some(t=>t.id===21),true);
 const q=plan(s,live,{blockedLogicalIds:[s.activeTabs[0].id],blockedUrls:[s.activeTabs[1].url]});
 assert.equal(q.matches.length,1);assert.equal(q.matches[0].logicalId,s.activeTabs[2].id);
});
test('optional saved layout overrides folder fallback to match duplicates in native slot order',()=>{
 const s=session('https://example.test/same','https://example.test/same');
 const options={layout:{
  [s.activeTabs[0].id]:{windowOrder:0,index:1},
  [s.activeTabs[1].id]:{windowOrder:0,index:0}
 }};
 const p=plan(s,[native(20,'https://example.test/same',0),native(21,'https://example.test/same',1)],options);
 assert.deepEqual(p.matches.map(m=>m.logicalId),[s.activeTabs[1].id,s.activeTabs[0].id]);
});

test('native window renumbering does not swap duplicate URLs when unique anchors identify windows',()=>{
 const a='https://example.test/a',dup='https://example.test/dup',b='https://example.test/b';
 const s=session(a,dup,b,dup);
 const layout={
  [s.activeTabs[0].id]:{windowOrder:0,index:0},
  [s.activeTabs[1].id]:{windowOrder:0,index:1},
  [s.activeTabs[2].id]:{windowOrder:1,index:0},
  [s.activeTabs[3].id]:{windowOrder:1,index:1}
 };
 // The browser enumerates the formerly second window first, with new IDs.
 const nativeTabs=[native(50,b,0,10),native(51,dup,1,10),native(52,a,0,20),native(53,dup,1,20)];
 const p=plan(s,nativeTabs,{layout});
 assert.equal(p.matches.find(x=>x.logicalId===s.activeTabs[1].id).nativeId,53);
 assert.equal(p.matches.find(x=>x.logicalId===s.activeTabs[3].id).nativeId,51);
 assert.equal(p.notOpen.length,0);assert.equal(p.unmatchedLive.length,0);
});
test('native stack label is extra evidence for duplicates when saved and observed order differs',()=>{
 const url='https://example.test/duplicate',s=session(url,url);
 const layout={
  [s.activeTabs[0].id]:{windowOrder:0,index:0,stack:{name:'Research'}},
  [s.activeTabs[1].id]:{windowOrder:0,index:1,stack:{name:'Personal'}}
 };
 const first={...native(50,url,0),groupId:9,stack:{name:'Personal'}};
 const second={...native(51,url,1),groupId:7,stack:{name:'Research'}};
 const p=plan(s,[first,second],{layout});
 assert.equal(p.matches.find(x=>x.logicalId===s.activeTabs[0].id).nativeId,51);
 assert.equal(p.matches.find(x=>x.logicalId===s.activeTabs[1].id).nativeId,50);
});
test('unknown epoch and duplicated native IDs are rejected without leaking URLs',()=>{
 const s=session('https://example.test/hidden');
 assert.throws(()=>core.planRelink(s,[],[],{}),e=>e.code==='epoch');
 const tab=native(20,'https://example.test/hidden',0);
 assert.throws(()=>plan(s,[tab,{...tab,index:1}]),e=>e.code==='duplicate-id'&&!e.message.includes('hidden'));
});
test('unsupported browser URLs match exactly but never qualify for automatic creation',()=>{
 const s=session('vivaldi://startpage/');
 const p=plan(s,[native(90,'vivaldi://startpage/',0)]);
 assert.equal(p.matches.length,1);
 assert.equal(core.restorationEligibility('vivaldi://startpage/').eligible,false);
});

test('2 saved copies versus 1 live copy yields a match and notOpen, never an ambiguous review',()=>{
 const u='https://example.test/twice',s=session(u,u);
 const p=plan(s,[native(90,u,0)]);
 assert.equal(p.matches.length,1);assert.equal(p.matches[0].logicalId,s.activeTabs[0].id);
 assert.deepEqual(p.notOpen.map(t=>t.id),[s.activeTabs[1].id]);
 assert.equal(p.unmatchedLive.length,0);assert.equal(Object.hasOwn(p,'ambiguous'),false);
});
test('extra duplicate native copies remain On this device in stable order',()=>{
 const u='https://example.test/twice',s=session(u);
 const p=plan(s,[native(91,u,1),native(90,u,0)]);
 assert.equal(p.matches.length,1);assert.equal(p.matches[0].nativeId,90);
 assert.deepEqual(p.unmatchedLive.map(t=>t.id),[91]);assert.equal(p.notOpen.length,0);
});
test('without saved layout, a partial report of identical copies lands on the copy with the same title',()=>{
 const s=session('https://example.test/same','https://example.test/same');
 const second=s.activeTabs[1];
 const p=plan(s,[{...native(30,'https://example.test/same',0),title:second.title}]);
 assert.deepEqual(p.matches.map(m=>m.logicalId),[second.id]);
 assert.deepEqual(p.notOpen.map(t=>t.id),[s.activeTabs[0].id]);
});
test('among identical copies with no other evidence, a filed record is preferred over an Inbox row',()=>{
 const base=session('https://example.test/same','https://example.test/same');
 const folder={id:id(2),type:'tree',name:'Work',parentId:null,order:1,icon:null,color:null};
 const s=core.validateSession({...base,folders:[...base.folders,folder],
  activeTabs:[base.activeTabs[0],{...base.activeTabs[1],folderId:folder.id,order:0}]});
 const p=plan(s,[{...native(31,'https://example.test/same',0),title:'Something else'}]);
 assert.deepEqual(p.matches.map(m=>m.logicalId),[s.activeTabs[1].id]);
});
