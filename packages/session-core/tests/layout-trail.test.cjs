'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const core=require('..');
const id=n=>'00000000-0000-4000-8000-'+n.toString(16).padStart(12,'0');
const at='2026-11-18T00:00:00.000Z',later='2026-11-18T00:00:01.000Z',after='2026-11-18T00:00:02.000Z';
const url=n=>'https://example.test/'+n;
function fixture(){
 const base=core.createSession({sessionId:id(900),inboxId:id(1),createdAt:at});
 return {...base,windows:[{key:id(80),order:0},{key:id(81),order:1}],
  activeTabs:[0,1].map((n)=>({id:id(20+n),folderId:id(1),order:n,url:url(n),title:'Page '+n,
   customLabel:null,icon:null,metadata:{pinned:false},urlUnavailableReason:null,
   layout:{windowKey:id(80+n),windowOrder:n,index:0,stack:n?null:{name:'Work',order:0}},
   trail:[{url:url(n),title:'Page '+n}]}))};
}
test('v1 without optional windows/layout/trail still loads and round trips byte-identically',()=>{
 const base=core.createSession({sessionId:id(900),inboxId:id(1),createdAt:at});
 const loaded=core.deserializeSession(core.serializeSession(base));
 assert.equal(Object.hasOwn(loaded,'windows'),false);
 assert.equal(core.serializeSession(loaded),core.serializeSession(base));
});
test('portable windows, indexes, native stack name/order and bounded trail round trip',()=>{
 const s=core.validateSession(fixture()),copy=core.deserializeSession(core.serializeSession(s));
 assert.deepEqual(copy,s);
 assert.deepEqual(s.windows.map(w=>w.order),[0,1]);
 assert.deepEqual(s.activeTabs[0].layout.stack,{name:'Work',order:0});
 assert.equal(Object.hasOwn(s.activeTabs[0].layout,'windowId'),false);
});
test('saved layout directly informs duplicate-URL pairing in planRelink',()=>{
 const s=fixture();s.activeTabs.forEach(tab=>tab.url=url('same'));
 s.activeTabs[0].layout={windowKey:id(80),windowOrder:0,index:1,stack:null};
 s.activeTabs[1].layout={windowKey:id(80),windowOrder:0,index:0,stack:null};
 s.windows=[{key:id(80),order:0}];
 const result=core.planRelink(s,[],[{id:100,windowId:7,index:0,url:url('same')},
  {id:101,windowId:7,index:1,url:url('same')}],{epoch:'current'});
 assert.equal(result.matches.find(m=>m.logicalId===id(20)).nativeId,101);
 assert.equal(result.matches.find(m=>m.logicalId===id(21)).nativeId,100);
});
test('window keys and window order are structural; saved layout positions may overlap',()=>{
 const s=fixture();s.activeTabs[0].layout.windowKey=id(999);
 assert.throws(()=>core.validateSession(s),e=>e.code==='window');
 s.activeTabs[0].layout.windowKey=id(80);s.windows[1].order=0;
 assert.throws(()=>core.validateSession(s),e=>e.code==='order');
 s.windows[1].order=1;s.activeTabs[1].layout={windowKey:id(80),windowOrder:0,index:0,stack:null};
 // A not-open tab can retain the same saved slot a live tab now occupies.
 const valid=core.validateSession(s);
 assert.equal(valid.activeTabs[0].layout.index,0);
 assert.equal(valid.activeTabs[1].layout.index,0);
 assert.equal(valid.activeTabs[0].layout.windowKey,valid.activeTabs[1].layout.windowKey);
});
test('trail rejects forbidden schemes, oversized entry counts, unsafe controls and unknown fields',()=>{
 const s=fixture();s.activeTabs[0].trail.push({url:'javascript:alert(1)',title:'bad'});
 assert.throws(()=>core.validateSession(s),e=>e.code==='url');
 s.activeTabs[0].trail=Array.from({length:21},(_,i)=>({url:url(i),title:'ok'}));
 assert.throws(()=>core.validateSession(s),e=>e.code==='array');
 s.activeTabs[0].trail=[{url:url(0),title:'\u202e'}];
 assert.throws(()=>core.validateSession(s),e=>e.code==='text');
 s.activeTabs[0].trail=[{url:url(0),title:'ok',nativeId:12}];
 assert.throws(()=>core.validateSession(s),e=>e.code==='fields');
});
test('trail byte cap rejects huge imported data without leaking URL',()=>{
 const s=fixture();s.activeTabs[0].trail=Array.from({length:20},(_,i)=>({url:url(i)+'x'.repeat(2100),title:'page'}));
 assert.throws(()=>core.validateSession(s),e=>e.code==='size'&&!e.message.includes('example.test'));
});
test('appendTrail coalesces title updates, retains last 20 and enforces bytes',()=>{
 let trail=[];
 for(let i=0;i<25;i++)trail=core.appendTrail(trail,url(i),'First');
 assert.equal(trail.length,20);assert.equal(trail[0].url,url(5));
 trail=core.appendTrail(trail,url(24),'Latest');
 assert.equal(trail.length,20);assert.equal(trail.at(-1).title,'Latest');
 const before=JSON.stringify(trail);
 trail=core.appendTrail(trail,'javascript:alert(1)','Unsafe');
 assert.equal(JSON.stringify(trail),before);
});
test('closing removes active layout but keeps navigation trail through reopening',()=>{
 const s=fixture(),closed=core.closeTab(s,id(20),{closedAt:later,updatedAt:later});
 assert.equal(Object.hasOwn(closed.session.closedTabs[0],'layout'),false);
 assert.deepEqual(closed.session.closedTabs[0].trail,[{url:url(0),title:'Page 0'}]);
 const reopened=core.reopenTab(closed.session,id(20),{updatedAt:after});
 assert.equal(reopened.ok,true);
 assert.deepEqual(reopened.session.activeTabs.find(t=>t.id===id(20)).trail,[{url:url(0),title:'Page 0'}]);
});
