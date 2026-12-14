'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const core=require('..');
const id=n=>'00000000-0000-4000-8000-'+n.toString(16).padStart(12,'0');
const start=()=>core.createSession({sessionId:id(900),inboxId:id(1),createdAt:'2026-11-13T00:00:00.000Z'});
const tab=(n,folderId=id(1),order=0)=>({id:id(n),folderId,order,url:'https://example.test/'+n,title:'Synthetic '+n,customLabel:null,icon:null,metadata:{pinned:false},urlUnavailableReason:null});
const change=(s,op,args)=>core[op](s,{...args,updatedAt:new Date(Date.parse(s.updatedAt)+1).toISOString()});
const advance=(before,after)=>{assert.equal(after.revision,before.revision+1);assert(core.validateSession(after));assert(before.updatedAt<after.updatedAt);};
const tree=(s,n,name)=>change(s,'createFolder',{id:id(n),name});
test('validateTab accepts exact canonical records, rejects privacy-hostile values and accessors',()=>{
 const t=tab(10);assert.deepEqual(core.validateTab(t),t);
 assert.throws(()=>core.validateTab({...t,extra:1}),e=>e.code==='fields');
 assert.throws(()=>core.validateTab({...t,url:'javascript:alert(1)'}),e=>e.code==='url');
 assert.throws(()=>core.validateTab({...t,title:'Secret\u202eTitle'}),e=>e.code==='text'&&!e.message.includes('Secret'));
 let accessed=false;const hostile={...t};Object.defineProperty(hostile,'url',{enumerable:true,get(){accessed=true;throw Error('secret');}});
 assert.throws(()=>core.validateTab(hostile),e=>e.code==='accessor'&&!e.message.includes('secret'));assert.equal(accessed,false);
});
test('all folder edits are immutable and a single-revision validated transition',()=>{
 const startState=start(),a=tree(startState,2,'Work');advance(startState,a);assert.equal(startState.folders.length,1);
 const b=tree(a,3,'Home'),c=change(b,'createFolder',{id:id(4),parentId:id(2),name:'Research'});
 const d=change(c,'renameFolder',{folderId:id(4),name:'Notes'});advance(c,d);assert.equal(c.folders.at(-1).name,'Research');
 const e=change(d,'setFolderStyle',{folderId:id(4),icon:{type:'unicode',value:'📚'},color:'#abcdef'});advance(d,e);
 const f=change(e,'moveFolder',{folderId:id(4),parentId:id(3),order:0});advance(e,f);
 assert.equal(f.folders.find(x=>x.id===id(4)).parentId,id(3));
 const g=change(f,'reorderFolder',{folderId:id(3),order:1});advance(f,g);
 assert.equal(g.folders.find(x=>x.id===id(1)).order,0);
 assert.deepEqual(g.folders.filter(x=>x.parentId===null).map(x=>x.order),[0,2,1]);
});
test('Inbox and hierarchy protections prevent destructive edits, cycles and excessive depth',()=>{
 let s=tree(start(),2,'Work');s=change(s,'createFolder',{id:id(3),parentId:id(2),name:'Child'});
 for(const fn of ['renameFolder','setFolderStyle','reorderFolder','deleteEmptyFolder','moveFolder'])
  assert.throws(()=>change(s,fn,{folderId:id(1),name:'Bad',icon:null,color:null,order:1,parentId:id(2)}),e=>e.code==='inbox');
 assert.throws(()=>change(s,'createFolder',{id:id(4),parentId:id(1),name:'Wrong'}),e=>e.code==='inbox');
 assert.throws(()=>change(s,'moveFolder',{folderId:id(2),parentId:id(3)}),e=>e.code==='cycle');
 let parent=id(3);
 for(let i=0;i<14;i++){const child=id(100+i);s=change(s,'createFolder',{id:child,parentId:parent,name:'Deep'});parent=child;}
 assert.throws(()=>change(s,'createFolder',{id:id(777),parentId:parent,name:'Too deep'}),e=>e.code==='depth');
});
test('deleteEmptyFolder checks children and tabs, compacts the survivor orders',()=>{
 let s=tree(start(),2,'Work');s=tree(s,3,'Home');s=tree(s,4,'Archive');
 const a=change(s,'deleteEmptyFolder',{folderId:id(3)});advance(s,a);
 assert.deepEqual(a.folders.filter(f=>f.parentId===null).map(f=>f.order),[0,1,2]);
 const nested=change(a,'createFolder',{id:id(5),parentId:id(2),name:'Nested'});
 assert.throws(()=>change(nested,'deleteEmptyFolder',{folderId:id(2)}),e=>e.code==='not-empty');
 const cleared=change(nested,'deleteEmptyFolder',{folderId:id(5)});
 const adopted=change(cleared,'adoptTabs',{records:[tab(101)]});
 const moved=change(adopted,'moveTabs',{tabIds:[id(101)],folderId:id(2)});
 assert.throws(()=>change(moved,'deleteEmptyFolder',{folderId:id(2)}),e=>e.code==='not-empty');
});
test('adoptTabs, moveTabs and reorderTab keep logical IDs and compact multiple sibling groups',()=>{
 let s=tree(start(),2,'Work');const before=s;
 s=change(s,'adoptTabs',{records:[tab(101),tab(102),tab(103),tab(104)]});advance(before,s);
 assert.deepEqual(s.activeTabs.map(t=>t.order),[0,1,2,3]);
 const original=s;s=change(s,'moveTabs',{tabIds:[id(103),id(101)],folderId:id(2)});advance(original,s);
 assert.deepEqual(s.activeTabs.filter(t=>t.folderId===id(1)).sort((a,b)=>a.order-b.order).map(t=>t.order),[0,1]);
 assert.deepEqual(s.activeTabs.filter(t=>t.folderId===id(2)).sort((a,b)=>a.order-b.order).map(t=>t.id),[id(103),id(101)]);
 const reordered=change(s,'reorderTab',{tabId:id(101),order:0});advance(s,reordered);
 assert.deepEqual(reordered.activeTabs.filter(t=>t.folderId===id(2)).sort((a,b)=>a.order-b.order).map(t=>t.id),[id(101),id(103)]);
 assert(original.activeTabs.every(t=>t.folderId===id(1)));
});
test('setCustomLabel alters only logical label and protects text; invalid edits leave input pristine',()=>{
 let s=tree(start(),2,'Work');s=change(s,'adoptTabs',{records:[tab(101)]});
 const previous=core.serializeSession(s),labeled=change(s,'setCustomLabel',{tabId:id(101),label:'Personal'});
 advance(s,labeled);assert.equal(labeled.activeTabs[0].title,'Synthetic 101');assert.equal(labeled.activeTabs[0].customLabel,'Personal');
 assert.equal(change(labeled,'setCustomLabel',{tabId:id(101),label:null}).activeTabs[0].customLabel,null);
 assert.throws(()=>change(s,'setCustomLabel',{tabId:id(101),label:'secret\u202e'}),e=>e.code==='text'&&!e.message.includes('secret'));
 assert.throws(()=>change(s,'moveTabs',{tabIds:[id(101),id(101)],folderId:id(2)}),e=>e.code==='tabs');
 assert.throws(()=>change(s,'adoptTabs',{records:[tab(101)]}),e=>e.code==='duplicate-id');
 assert.equal(core.serializeSession(s),previous);
});

test('root and nested moves exercise insertion, reparenting, style reset and order compaction',()=>{
 let s=tree(start(),2,'First');s=tree(s,3,'Second');s=tree(s,4,'Third');
 s=change(s,'createFolder',{id:id(5),parentId:id(2),name:'Nested'});
 s=change(s,'createFolder',{id:id(6),parentId:id(2),name:'Also nested'});
 let next=change(s,'moveFolder',{folderId:id(4),parentId:null,order:1});
 advance(s,next);s=next;
 next=change(s,'moveFolder',{folderId:id(6),parentId:id(2),order:0});
 advance(s,next);s=next;
 next=change(s,'moveFolder',{folderId:id(5),parentId:null,order:2});
 advance(s,next);assert.equal(next.folders.find(f=>f.id===id(5)).type,'tree');s=next;
 next=change(s,'moveFolder',{folderId:id(5),parentId:id(3),order:0});
 advance(s,next);assert.equal(next.folders.find(f=>f.id===id(5)).type,'folder');s=next;
 next=change(s,'setFolderStyle',{folderId:id(5),icon:null,color:null});
 advance(s,next);s=next;
 next=change(s,'reorderFolder',{folderId:id(5),order:0});
 advance(s,next);s=next;
 next=change(s,'deleteEmptyFolder',{folderId:id(5)});
 advance(s,next);assert(!next.folders.some(f=>f.id===id(5)));
});
test('invalid and boundary edit requests never corrupt input',()=>{
 let s=tree(start(),2,'Work'),before;
 s=change(s,'adoptTabs',{records:[tab(101),tab(102)]});
 before=core.serializeSession(s);
 const bad=[
  ['createFolder',{id:id(2),name:'Duplicate folder'}],
  ['createFolder',{id:id(101),name:'Duplicate tab'}],
  ['createFolder',{id:id(900),name:'Duplicate session'}],
  ['createFolder',{id:id(10),parentId:id(999),name:'Missing parent'}],
  ['renameFolder',{folderId:id(999),name:'Missing'}],
  ['setFolderStyle',{folderId:id(999),icon:null,color:null}],
  ['moveFolder',{folderId:id(999),parentId:null}],
  ['moveFolder',{folderId:id(2),parentId:id(999)}],
  ['reorderFolder',{folderId:id(2),order:-1}],
  ['deleteEmptyFolder',{folderId:id(999)}],
  ['moveTabs',{tabIds:[],folderId:id(2)}],
  ['moveTabs',{tabIds:[id(999)],folderId:id(2)}],
  ['moveTabs',{tabIds:[id(101)],folderId:id(999)}],
  ['moveTabs',{tabIds:[id(101)],folderId:id(2),order:-1}],
  ['reorderTab',{tabId:id(999),order:0}],
  ['setCustomLabel',{tabId:id(999),label:'Never'}],
  ['adoptTabs',{records:null}],
  ['adoptTabs',{records:[tab(103),tab(103)]}],
  ['adoptTabs',{records:[{...tab(103),title:'Unsafe'+String.fromCodePoint(0x202e)+'Title'}]}]
 ];
 for(const [name,args] of bad)assert.throws(()=>change(s,name,args),undefined,name);
 assert.equal(core.serializeSession(s),before);
 assert.throws(()=>core.validateTab(null));
 assert.throws(()=>core.validateTab({...tab(110),metadata:{pinned:'yes'}}));
});
test('batch moves preserve source sibling order and support requested insertion positions',()=>{
 let s=tree(start(),2,'Work');
 s=change(s,'adoptTabs',{records:[tab(101),tab(102),tab(103),tab(104)]});
 s=change(s,'moveTabs',{tabIds:[id(101),id(103)],folderId:id(2),order:0});
 const mixed=change(s,'moveTabs',{tabIds:[id(102),id(101)],folderId:id(2),order:1});
 advance(s,mixed);
 assert.deepEqual(mixed.activeTabs.filter(t=>t.folderId===id(2)).sort((a,b)=>a.order-b.order).map(t=>t.id),
 [id(103),id(102),id(101)]);
 assert.deepEqual(mixed.activeTabs.filter(t=>t.folderId===id(1)).map(t=>t.order),[0]);
 const appended=change(mixed,'moveTabs',{tabIds:[id(104)],folderId:id(2),order:99});
 advance(mixed,appended);
 assert.deepEqual(appended.activeTabs.filter(t=>t.folderId===id(2)).map(t=>t.order).sort(),[0,1,2,3]);
});
test('deleteFolder keeps every tab and sub-folder: tabs move up (a Tree\'s to Inbox) and sub-folders take its place',()=>{
 let s=tree(start(),2,'Work');s=tree(s,3,'Home');
 s=change(s,'createFolder',{id:id(4),parentId:id(2),name:'Projects'});
 s=change(s,'createFolder',{id:id(5),parentId:id(4),name:'Alpha'});
 s=change(s,'createFolder',{id:id(6),parentId:id(4),name:'Beta'});
 s=change(s,'createFolder',{id:id(7),parentId:id(2),name:'Later'});
 s=change(s,'adoptTabs',{records:[tab(10),tab(11),tab(12),tab(13)]});
 s=change(s,'moveTabs',{tabIds:[id(11)],folderId:id(2)});s=change(s,'moveTabs',{tabIds:[id(12),id(13)],folderId:id(4)});
 // Delete a nested folder: its tabs go to the parent, its children take its slot.
 const a=change(s,'deleteFolder',{folderId:id(4)});advance(s,a);
 assert.equal(a.folders.some(f=>f.id===id(4)),false);
 assert.deepEqual(a.folders.filter(f=>f.parentId===id(2)).sort((x,y)=>x.order-y.order).map(f=>f.name),['Alpha','Beta','Later']);
 assert.deepEqual(a.activeTabs.filter(t=>t.folderId===id(2)).sort((x,y)=>x.order-y.order).map(t=>t.id),[id(11),id(12),id(13)]);
 assert.equal(a.activeTabs.length,4);assert.equal(a.closedTabs.length,0);
 // Delete a whole Tree: its tabs go to Inbox, its folders become Trees in its place.
 const b=change(a,'deleteFolder',{folderId:id(2)});advance(a,b);
 assert.deepEqual(b.folders.filter(f=>f.parentId===null).sort((x,y)=>x.order-y.order).map(f=>[f.name,f.type]),
  [['Inbox','inbox'],['Alpha','tree'],['Beta','tree'],['Later','tree'],['Home','tree']]);
 assert.deepEqual(b.activeTabs.filter(t=>t.folderId===id(1)).sort((x,y)=>x.order-y.order).map(t=>t.id),[id(10),id(11),id(12),id(13)]);
 assert.throws(()=>change(b,'deleteFolder',{folderId:id(1)}),e=>e.code==='inbox');
 assert.throws(()=>change(b,'deleteFolder',{folderId:id(999)}),e=>e.code==='folder'||e.code==='folderId');
});

test('deleteFolderAndCloseTabs removes the subtree and archives every tab with its path; reopen falls back only when asked',()=>{
 let s=tree(start(),2,'Work');s=tree(s,3,'Home');
 s=change(s,'createFolder',{id:id(4),parentId:id(2),name:'Projects'});
 s=change(s,'adoptTabs',{records:[tab(10),tab(11),tab(12)]});
 s=change(s,'moveTabs',{tabIds:[id(11)],folderId:id(2)});s=change(s,'moveTabs',{tabIds:[id(12)],folderId:id(4)});
 const when=new Date(Date.parse(s.updatedAt)+1).toISOString();
 const r=core.deleteFolderAndCloseTabs(s,{folderId:id(2),closedAt:when,updatedAt:when});advance(s,r.session);
 assert.deepEqual([...r.closedIds],[id(11),id(12)]);
 assert.equal(r.session.folders.some(f=>f.id===id(2)||f.id===id(4)),false);
 assert.deepEqual(r.session.folders.filter(f=>f.parentId===null).sort((a,b)=>a.order-b.order).map(f=>f.name),['Inbox','Home']);
 assert.deepEqual(r.session.activeTabs.map(t=>t.id),[id(10)]);
 const archived=r.session.closedTabs.find(t=>t.id===id(12));
 assert.deepEqual(archived.sourcePath.map(f=>f.name),['Work','Projects']);assert.equal(archived.sourcePathEvidence,'complete');
 const later=new Date(Date.parse(when)+1).toISOString();
 assert.deepEqual(core.reopenTab(r.session,id(12),{updatedAt:later}),{ok:false,reason:'MISSING_FOLDER',folderId:id(4)});
 // Restoring recreates the missing Tree and folder with their IDs, names and place.
 const back=core.reopenTab(r.session,id(12),{updatedAt:later,restoreMissingPath:true});
 assert.equal(back.ok,true);assert.deepEqual([...back.recreatedFolderIds],[id(2),id(4)]);
 const t=back.session.activeTabs.find(x=>x.id===id(12));assert.equal(t.folderId,id(4));
 assert.deepEqual(back.session.folders.filter(f=>f.parentId===null).sort((a,b)=>a.order-b.order).map(f=>[f.name,f.type]),[['Inbox','inbox'],['Work','tree'],['Home','tree']]);
 assert.deepEqual(back.session.folders.find(f=>f.id===id(4)),{id:id(4),type:'folder',name:'Projects',parentId:id(2),order:0,icon:null,color:null});
 // The sibling from the Tree root now reopens normally, without recreating anything.
 const both=core.reopenTab(back.session,id(11),{updatedAt:new Date(Date.parse(later)+1).toISOString(),restoreMissingPath:true});
 assert.equal(both.session.activeTabs.find(x=>x.id===id(11)).folderId,id(2));assert.deepEqual([...both.recreatedFolderIds],[]);
 assert.throws(()=>core.deleteFolderAndCloseTabs(s,{folderId:id(1),closedAt:when,updatedAt:when}),e=>e.code==='inbox');
});

test('closed-tab history does not block moving or safe-deleting folders across Tree level',()=>{
 let s=tree(start(),2,'Work');s=change(s,'createFolder',{id:id(3),parentId:id(2),name:'Projects'});
 s=change(s,'adoptTabs',{records:[tab(10),tab(11)]});s=change(s,'moveTabs',{tabIds:[id(10)],folderId:id(3)});
 const when=new Date(Date.parse(s.updatedAt)+1).toISOString();s=core.closeTab(s,id(10),{closedAt:when,updatedAt:when}).session;
 const moved=change(s,'moveFolder',{folderId:id(3),parentId:null});assert.equal(moved.folders.find(f=>f.id===id(3)).type,'tree');
 const deleted=change(s,'deleteFolder',{folderId:id(2)});assert.equal(deleted.folders.find(f=>f.id===id(3)).type,'tree');
 const back=core.reopenTab(deleted,id(10),{updatedAt:new Date(Date.parse(deleted.updatedAt)+1).toISOString()});
 assert.equal(back.ok,true);assert.equal(back.session.activeTabs.find(t=>t.id===id(10)).folderId,id(3));
});
