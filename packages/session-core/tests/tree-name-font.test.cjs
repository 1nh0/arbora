const test=require('node:test'),assert=require('node:assert/strict'),core=require('..');
const id=n=>`00000000-0000-4000-8000-${String(n).padStart(12,'0')}`;
test('#311 optional font fields round trip without changing legacy sessions; malformed values are rejected',()=>{
  const legacy=core.createSession({sessionId:id(1),inboxId:id(2),createdAt:'2026-11-13T00:00:00.000Z'});
  assert.deepEqual(core.deserializeSession(core.serializeSession(legacy)),legacy);
  assert.equal(Object.hasOwn(legacy,'treeNameBoldDefault'),false);
  const styled={...legacy,treeNameBoldDefault:false,folders:legacy.folders.map(f=>({...f,nameFontWeight:'bold'}))};
  assert.deepEqual(core.deserializeSession(core.serializeSession(styled)),styled);
  for(const value of [null,0,'bold',{},[]])assert.throws(()=>core.validateSession({...styled,treeNameBoldDefault:value}));
  for(const value of [null,700,true,'inherit',{}])assert.throws(()=>core.validateSession({...styled,folders:styled.folders.map(f=>({...f,nameFontWeight:value}))}));
  const folder={id:id(3),type:'folder',name:'Nested',parentId:id(2),order:0,icon:null,color:null,nameFontWeight:'bold'};
  assert.throws(()=>core.validateSession({...styled,folders:[...styled.folders,folder]}));
});
