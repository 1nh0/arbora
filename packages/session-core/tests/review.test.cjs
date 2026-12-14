'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const core=require('..');
const id=n=>`00000000-0000-4000-8000-${n.toString(16).padStart(12,'0')}`;
const t0='2026-11-13T00:00:00.000Z',t1='2026-11-13T00:00:01.000Z',t2='2026-11-13T00:00:02.000Z',t3='2026-11-13T00:00:03.000Z';
const clone=x=>structuredClone(x);
function session(){const s=core.createSession({sessionId:id(900),inboxId:id(1),createdAt:t0});s.folders.push({id:id(2),type:'tree',name:'Work',parentId:null,order:1,icon:null,color:'#123456'});s.activeTabs.push({id:id(100),folderId:id(2),order:0,url:'https://example.test/',title:'Sample',customLabel:null,icon:null,metadata:{pinned:false},urlUnavailableReason:null});return s;}
function closed(){return core.closeTab(session(),id(100),{closedAt:t1,updatedAt:t1}).session;}
function rejects(change,code){const s=closed();change(s);assert.throws(()=>core.validateSession(s),e=>e instanceof core.SessionFormatError&&e.code===code&&typeof e.path==='string'&&!e.message.includes('example.test'));}

test('storage and restoration eligibility are distinct for internal pages',()=>{
 for(const url of ['https://example.test/','http://example.test/','about:blank']){const s=session();s.activeTabs[0].url=url;assert.equal(core.validateSession(s).activeTabs[0].url,url);assert.deepEqual(core.restorationEligibility(url),{eligible:true,reason:null});}
 for(const url of ['chrome://newtab/','vivaldi://startpage/','about:Blank','mailto:user@example.test']){const s=session();s.activeTabs[0].url=url;assert.equal(core.validateSession(s).activeTabs[0].url,url);assert.equal(core.restorationEligibility(url).eligible,false);}
 assert.equal(core.restorationEligibility(null).reason,'URL_UNAVAILABLE');
});
test('executable URL schemes from portable imports are rejected',()=>{
 for(const url of ['javascript:alert(1)','data:text/html,hi','file:///etc/passwd']){const s=session();s.activeTabs[0].url=url;assert.throws(()=>core.validateSession(s),e=>e.code==='url');assert.equal(core.restorationEligibility(url).eligible,false);}
});
test('Unicode names and emoji icons allow visible text but reject spoofing controls',()=>{
 const s=session();s.folders[1].name='Café 📚';s.folders[1].icon={type:'unicode',value:'👩‍💻'};s.activeTabs[0].title='日本語 🌳';assert.equal(core.validateSession(s).folders[1].name,'Café 📚');
 for(const bad of ['\u202e','\u2066','\u200b','\u2028','\u200d']){const x=clone(s);x.folders[1].name='Work'+bad+'safe';assert.throws(()=>core.validateSession(x),e=>e.code==='text');x.folders[1].name='Work';x.folders[1].icon={type:'unicode',value:'🌳'+bad};assert.throws(()=>core.validateSession(x),e=>e.code==='text');}
});
test('partial historical names and Tree color round trip without fabricated IDs/order',()=>{
 const s=closed(),c=s.closedTabs[0];c.sourcePathEvidence='names-only';c.sourcePath=null;c.sourcePathNames=['Former Tree','Renamed 📚'];c.sourceFolderId=null;c.sourceOrder=null;
 const round=core.deserializeSession(core.serializeSession(s));assert.deepEqual(round.closedTabs[0].sourcePathNames,['Former Tree','Renamed 📚']);assert.equal(round.closedTabs[0].sourceFolderId,null);assert.equal(round.folders[1].color,'#123456');
 assert.deepEqual(core.reopenTab(round,c.id,{updatedAt:t2}),{ok:false,reason:'PARTIAL_HISTORY',folderId:null});
});
test('partial history may retain a source folder hint but never auto-reopen',()=>{
 const s=closed(),c=s.closedTabs[0];c.sourcePathEvidence='names-only';c.sourcePath=null;c.sourcePathNames=['Old Work'];c.sourceOrder=null;
 assert.equal(core.validateSession(s).closedTabs[0].sourceFolderId,id(2));assert.equal(core.reopenTab(s,c.id,{updatedAt:t2}).reason,'PARTIAL_HISTORY');
});
test('partial history rejects holes, accessors and contradictory full fields',()=>{
 rejects(s=>{const c=s.closedTabs[0];c.sourcePathEvidence='names-only';c.sourcePath=null;c.sourceOrder=null;c.sourcePathNames=['Work',,];},'array');
 rejects(s=>{const c=s.closedTabs[0];c.sourcePathEvidence='names-only';c.sourcePathNames=['Work'];},'path-evidence');
 rejects(s=>{const c=s.closedTabs[0];c.sourcePathEvidence='names-only';c.sourcePath=null;c.sourceOrder=null;c.sourcePathNames=[];},'path');
 rejects(s=>{const c=s.closedTabs[0];c.sourcePathEvidence='names-only';c.sourcePath=null;c.sourceOrder=null;c.sourcePathNames=['Work'];c.sourceFolderId=c.id;},'path');
 const missing=closed();Object.assign(missing.closedTabs[0],{sourcePathEvidence:'missing',sourcePath:null,sourcePathNames:null,sourceOrder:null,sourceFolderId:null});assert.equal(core.validateSession(missing).closedTabs[0].sourcePathEvidence,'missing');
});
test('historical path verifies Inbox identity, root type, parent links and collisions',()=>{
 rejects(s=>{s.closedTabs[0].sourcePath[0].id=s.inboxId;},'path');
 rejects(s=>{const c=s.closedTabs[0];c.sourcePath=[{...s.folders[0],name:'Other'}];c.sourceFolderId=s.inboxId;},'path');
 rejects(s=>{const c=s.closedTabs[0];c.sourcePath[0].id=s.sessionId;c.sourceFolderId=s.sessionId;},'path');
 rejects(s=>{const c=s.closedTabs[0];c.sourcePath[0].id=id(500);c.sourceFolderId=id(500);c.sourcePath[0].order=0;},'path');
 rejects(s=>{const c=s.closedTabs[0];c.sourcePath.push({...s.folders[1],id:id(400),type:'folder',parentId:id(999)});c.sourceFolderId=id(400);},'path');
 rejects(s=>{const c=s.closedTabs[0];c.sourcePath[0].id=c.id;c.sourceFolderId=c.id;},'path');
 rejects(s=>{const c=s.closedTabs[0];c.sourcePath.push({...s.folders[1],id:s.inboxId,type:'folder',parentId:id(2)});c.sourceFolderId=s.inboxId;},'path');
 rejects(s=>{const c=s.closedTabs[0];c.sourcePath.push({...s.folders[1],id:id(401),type:'folder',parentId:id(2)});c.sourcePath.push({...s.folders[1],id:id(401),type:'folder',parentId:id(401)});c.sourceFolderId=id(401);},'path');
});
test('renamed historical path is valid and color is retained',()=>{const s=closed();s.closedTabs[0].sourcePath[0].name='Former name';s.closedTabs[0].sourcePath[0].color='#abcdef';assert.equal(core.validateSession(s).closedTabs[0].sourcePath[0].name,'Former name');});
test('invalid Tree color is rejected',()=>rejects(s=>{s.folders[1].color='url(javascript:alert(1))';},'color'));
test('Proxy traps can run; their thrown values become value-free structural errors',()=>{
 const s=session();let calls=0;s.activeTabs[0]=new Proxy(s.activeTabs[0],{ownKeys(){calls++;throw Error('private title');}});
 assert.throws(()=>core.validateSession(s),e=>e instanceof core.SessionFormatError&&e.code==='object'&&e.path==='session'&&!e.message.includes('private title'));assert.equal(calls,1);
 s.activeTabs[0]=new Proxy(session().activeTabs[0],{ownKeys(){throw new core.SessionFormatError('private-title','private-url');}});
 assert.throws(()=>core.validateSession(s),e=>e.code==='object'&&e.path==='session'&&!e.message.includes('private'));
});
test('at the 5000-history cap close evicts oldest with deterministic ID tie-break and reports it',()=>{
 const s=closed(),template=s.closedTabs[0];s.closedTabs=Array.from({length:core.LIMITS.closedTabs},(_,i)=>({...template,id:id(10000+i)}));
 s.activeTabs=Array.from({length:2000},(_,i)=>({...session().activeTabs[0],id:id(20000+i),order:i}));
 const image=Buffer.alloc(core.LIMITS.assetBytes);Buffer.from([137,80,78,71,13,10,26,10]).copy(image);s.assets=Array.from({length:8},(_,i)=>({id:id(30000+i),mime:'image/png',base64:image.toString('base64')}));
 const start=performance.now(),first=core.closeTab(s,id(21999),{closedAt:t2,updatedAt:t2}),closeMs=performance.now()-start;
 assert.equal(s.closedTabs.length,5000);assert.equal(first.session.closedTabs.length,5000);assert.equal(first.session.activeTabs.length,1999);assert.deepEqual(first.evictedIds,[id(10000)]);assert.equal(first.evictedCount,1);assert.equal(first.session.closedTabs.at(-1).id,id(21999));
 first.session.activeTabs.push({...session().activeTabs[0],id:id(50000),order:1999});
 const second=core.closeTab(first.session,id(50000),{closedAt:t3,updatedAt:t3});assert.deepEqual(second.evictedIds,[id(10001)]);assert.equal(second.session.closedTabs.length,5000);
 const reopenedStart=performance.now(),reopened=core.reopenTab(second.session,id(50000),{updatedAt:'2026-11-13T00:00:04.000Z'}),reopenMs=performance.now()-reopenedStart;
 assert.equal(reopened.ok,true);assert.equal(reopened.session.activeTabs.at(-1).id,id(50000));assert.equal(core.validateSession(reopened.session).activeTabs.length,2000);
 console.log(`session-core near-cap benchmark: close=${closeMs.toFixed(1)}ms reopen=${reopenMs.toFixed(1)}ms closed=5000 active=2000 assets=256KiB`);
 const imported=clone(s);imported.closedTabs.push({...template,id:id(30000)});assert.throws(()=>core.validateSession(imported),e=>e.code==='array');
});
