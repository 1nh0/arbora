const test=require('node:test'), assert=require('node:assert/strict');
const {core,uuid,idSource,loadBrowserScript}=require('./session-helpers.cjs');
const Model=require('../manager-session-model.js').create(core);
const Runtime=require('../manager-session-runtime.js');
const Store=require('../manager-session-store.js');
const Service=require('../manager-session-service.js');

function fixture() {
  const data={}; let fail=false,tick=0;
  const storage={async get(key){return {[key]:structuredClone(data[key])};}, async set(values){if(fail){fail=false;throw Error('quota');}Object.assign(data,structuredClone(values));}};
  const newId=idSource(), now=()=>new Date(Date.UTC(2026,10,13,0,0,tick++)).toISOString();
  const worker=()=>{const store=Store.create({storage,core,model:Model,runtime:Runtime,newId,now});
    return Service.create({chrome:{},core,model:Model,runtime:Runtime,store,extensionBase:'chrome-extension://synthetic/',
      browserScope:async()=>uuid(999),observe:async()=>({tabs:[],stacks:[]}),newId,now});};
  return {data,worker,failNext:()=>{fail=true;}};
}

test('#311: worker persists defaults and overrides, named/export/import/restart round trip and write rollback',async()=>{
  const env=fixture(); let svc=env.worker(); let view=await svc.state();
  assert.equal(Object.hasOwn(view.session,'treeNameBoldDefault'),false,'legacy appearance unchanged');
  let result=await svc.command({type:'CREATE_FOLDER',name:'Tree'}); const treeId=result.result.folderId;
  await svc.command({type:'SET_TREE_NAME_FONT',boldDefault:true});
  await svc.command({type:'SET_TREE_NAME_FONT',folderId:treeId,weight:'normal'});
  await svc.sessionFiles({type:'SAVE',name:'Styled'});
  const exported=await svc.sessionFiles({type:'EXPORT',source:'active'});
  const saved=core.deserializeSession(exported.canonical);
  assert.equal(saved.treeNameBoldDefault,true);assert.equal(saved.folders.find(f=>f.id===treeId).nameFontWeight,'normal');
  svc=env.worker();view=await svc.state();assert.deepEqual(view.session,saved);
  env.failNext();await assert.rejects(svc.command({type:'SET_TREE_NAME_FONT',boldDefault:false}));
  assert.equal((await svc.state()).session.treeNameBoldDefault,true);
  await svc.command({type:'SET_TREE_NAME_FONT',boldDefault:false});
  const preview=await svc.sessionFiles({type:'PREVIEW',source:'file',canonical:exported.canonical});
  await svc.sessionFiles({type:'REPLACE',source:'file',canonical:exported.canonical,confirmed:true,expectedRevision:preview.expectedRevision});
  view=await svc.state();assert.equal(view.session.treeNameBoldDefault,true);
  assert.equal(view.session.folders.find(f=>f.id===treeId).nameFontWeight,'normal');
  result=await svc.command({type:'CREATE_FOLDER',name:'New'});
  assert.equal(result.session.folders.find(f=>f.id===result.result.folderId).nameFontWeight,undefined,'new Trees inherit');
  await assert.rejects(svc.command({type:'SET_TREE_NAME_FONT',boldDefault:'true'}));
  await assert.rejects(svc.command({type:'SET_TREE_NAME_FONT',folderId:treeId,weight:'invalid'}));
  const bad=structuredClone(saved);bad.folders.find(f=>f.id===treeId).nameFontWeight=700;
  assert.throws(()=>core.validateSession(bad));
  assert.throws(()=>core.validateSession({...saved,treeNameBoldDefault:1}));
});

test('#311: portable Windows/Android documents and synced replacement keep Tree font choices',async()=>{
  const {ArboraSyncDocument:D}=loadBrowserScript('sync-document.js', {Intl,
    ArboraSyncCrypto:{decodeBase64:()=>new Uint8Array(16)},
    ArboraSyncFiles:{sha256Hex:async value=>value}});
  let session=core.createSession({sessionId:uuid(1),inboxId:uuid(2),createdAt:'2026-11-13T00:00:00.000Z'});
  session=Model.createFolder(session,{id:uuid(3),name:'Synthetic',now:'2026-11-13T00:00:01.000Z'});
  session=Model.setTreeNameFont(session,{boldDefault:true,now:'2026-11-13T00:00:02.000Z'});
  session=Model.setTreeNameFont(session,{folderId:uuid(3),weight:'normal',now:'2026-11-13T00:00:03.000Z'});
  const device={deviceId:'abcd',deviceName:'Synthetic',installKey:'AAAAAAAAAAAAAAAAAAAAAA==',appVersion:'1.0.0'};
  const exported=JSON.parse(JSON.stringify(D.buildFromTrees(session,device,{newId:()=>uuid(99)})));
  const {readSessionDocument}=await import('../../windows/src/shared/session-document.js');
  const windows=readSessionDocument(exported,{sync:true});
  assert.equal(windows.treeNameBoldDefault,true);
  assert.equal(windows.trees.windows[0].trees[1].nameFontWeight,'normal');
  const read=JSON.parse(JSON.stringify(D.read(windows)));
  assert.equal(read.treeNameBoldDefault,true);
  assert.notEqual(await D.digest(exported),await D.digest({...exported,treeNameBoldDefault:false}));
  const {plan}=require('../sync-restore.js');
  const restored=await plan({device:{...read,sourceId:device.installKey},replace:true,session,runtime:{syncedOrder:{}},core,model:Model,now:'2026-11-13T00:00:04.000Z'});
  assert.equal(restored.session.treeNameBoldDefault,true);
  assert.equal(restored.session.folders.find(f=>f.name==='Synthetic').nameFontWeight,'normal');
});

test('italic Tree names: saved, exported, synced and restored; Windows reads the same file and skips it',async()=>{
  const env=fixture(), svc=env.worker(); await svc.state();
  const treeId=(await svc.command({type:'CREATE_FOLDER',name:'Tree'})).result.folderId;
  await svc.command({type:'SET_TREE_NAME_FONT',folderId:treeId,style:'italic'});
  const session=(await svc.command({type:'SET_TREE_NAME_FONT',italicDefault:true})).session;
  const tree=core.deserializeSession((await svc.sessionFiles({type:'EXPORT',source:'active'})).canonical).folders.find(f=>f.id===treeId);
  assert.equal(tree.nameFontStyle,'italic');assert.equal(tree.nameFontWeight,undefined,'bold is a separate choice');
  assert.equal(session.treeNameItalicDefault,true);
  await assert.rejects(svc.command({type:'SET_TREE_NAME_FONT',folderId:treeId,style:'slanted'}));
  await assert.rejects(svc.command({type:'SET_TREE_NAME_FONT',folderId:treeId}));
  const {ArboraSyncDocument:D}=loadBrowserScript('sync-document.js',{Intl,ArboraSyncCrypto:{decodeBase64:()=>new Uint8Array(16)},ArboraSyncFiles:{sha256Hex:async value=>value}});
  const device={deviceId:'abcd',deviceName:'Synthetic',installKey:'AAAAAAAAAAAAAAAAAAAAAA==',appVersion:'1.0.0'};
  const doc=JSON.parse(JSON.stringify(D.buildFromTrees(session,device,{newId:()=>uuid(99)})));
  const {readSessionDocument}=await import('../../windows/src/shared/session-document.js');
  assert.equal(readSessionDocument(doc,{sync:true}).trees.windows[0].trees[1].name,'Tree');
  const read=JSON.parse(JSON.stringify(D.read(doc)));
  assert.equal(read.treeNameItalicDefault,true);assert.equal(read.windows[0].trees[1].nameFontStyle,'italic');
  assert.notEqual(await D.digest(doc),await D.digest({...doc,treeNameItalicDefault:undefined}));
  const {plan}=require('../sync-restore.js');
  const restore=replace=>plan({device:{...read,sourceId:device.installKey},replace,session:core.createSession({sessionId:uuid(1),inboxId:uuid(2),createdAt:'2026-11-13T00:00:00.000Z'}),runtime:{syncedOrder:{}},core,model:Model,now:'2026-11-13T00:00:04.000Z'});
  assert.equal((await restore(true)).session.treeNameItalicDefault,true);
  assert.equal((await restore(false)).session.folders.find(f=>f.name==='Tree').nameFontStyle,'italic');
});
