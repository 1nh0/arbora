const test = require('node:test');
const assert = require('node:assert/strict');
const shared = '../../src/shared/';
const device = {deviceName:'Synthetic', deviceId:'abcd', installKey:'AAAAAAAAAAAAAAAAAAAAAA==', appVersion:'1.0.0'};

test('#311: defaults, explicit overrides, new Trees and search retain font choices', async () => {
  const {createLiveState, createWindow, createTree, createFolder, copyLiveState} = await import(shared+'live-model.js');
  const {applyTreeAction} = await import(shared+'tree-actions.js');
  const {presentLiveState} = await import('../../src/panel/live-layout.js');
  const {filterLiveState} = await import(shared+'search.js');
  let state=createLiveState(); const w=createWindow();
  w.trees.push(createTree('Bold'), createTree('Normal')); state.windows.push(w);
  w.trees[1].children.push(createFolder('Folder'));
  const apply=(type, fields={})=>applyTreeAction(state,{type,...fields},w.id);
  apply('set-tree-name-font',{id:w.trees[1].id,weight:'bold'});
  apply('set-tree-name-font',{id:w.trees[2].id,weight:'normal'});
  apply('set-tree-name-default',{bold:true});
  apply('new-tree'); state=copyLiveState(state);
  const shown=()=>presentLiveState(state,new Map(),{filtered:true}).windows[0].trees;
  assert.deepEqual(shown().map(t=>t.nameFontWeight),['bold','bold','normal','bold']);
  assert.equal(shown()[1].children[0].nameFontWeight,undefined,'folders keep existing styling');
  state.treeNameBoldDefault=false;
  assert.deepEqual(shown().map(t=>t.nameFontWeight),['normal','bold','normal','normal']);
  state.treeNameBoldDefault=true;
  const filtered=filterLiveState(state,['new'],{closed:false}).state;
  assert.equal(filtered.treeNameBoldDefault,true);
  assert.throws(()=>apply('set-tree-name-font',{id:w.trees[1].id,weight:'700'}));
  assert.throws(()=>apply('set-tree-name-default',{bold:'true'}));
  assert.throws(()=>apply('set-tree-name-font',{id:w.trees[1].children[0].id,weight:'bold'}));
});

test('#311: full and partial files preserve default and overrides through validation and replacement', async () => {
  const {createLiveState,createWindow,createTree,copyLiveState}=await import(shared+'live-model.js');
  const {buildSessionDocument,readSessionDocument}=await import(shared+'session-document.js');
  const {scopeSession,replacementState}=await import(shared+'session-scope.js');
  const {syncDigest}=await import('../../src/sync/sync-files.js');
  const state=createLiveState(), w=createWindow(); state.windows.push(w);
  state.treeNameBoldDefault=true; w.trees[0].nameFontWeight='normal';
  w.trees.push({...createTree('Synthetic'),nameFontWeight:'default'});
  for(const [scope,id] of [['full',null],['window',w.id],['tree',w.trees[1].id]]) {
    const doc=await buildSessionDocument(scopeSession(state,scope,id),{fileType:'named',scope,name:'Synthetic'},device,async()=>new Map());
    const read=readSessionDocument(JSON.parse(JSON.stringify(doc)));
    const restored=copyLiveState(replacementState(read,new Map()));
    assert.notEqual(await syncDigest(doc),await syncDigest({...doc,treeNameBoldDefault:false}));
    assert.equal(restored.treeNameBoldDefault,true);
    assert.equal(restored.windows[0].trees[1].nameFontWeight,'default');
    if(scope!=='tree')assert.equal(restored.windows[0].trees[0].nameFontWeight,'normal');
    assert.throws(()=>readSessionDocument({...doc,treeNameBoldDefault:'yes'}));
  }
  delete state.treeNameBoldDefault; delete w.trees[0].nameFontWeight; delete w.trees[1].nameFontWeight;
  const old=await buildSessionDocument(state,{fileType:'named',scope:'full',name:'Legacy'},device,async()=>new Map());
  assert.equal(Object.hasOwn(old,'treeNameBoldDefault'),false);
  assert.equal(Object.hasOwn(replacementState(old),'treeNameBoldDefault'),false);
});

test('#311: font submenu is mutually exclusive and routes all three choices', async () => {
  const {treeMenu,folderMenu}=await import('../../src/panel/context-menus.js');
  for(const weight of ['default','bold','normal']) {
    const calls=[];
    const menu=treeMenu({setNameFont:w=>calls.push(w)},{nameFontWeight:weight});
    const sub=menu.find(e=>e?.label==='Tree name font').submenu;
    assert.deepEqual(sub.map(e=>[e.label,e.checked]),[['Use default',weight==='default'],['Bold',weight==='bold'],['Normal',weight==='normal']]);
    sub.forEach(e=>e.run()); assert.deepEqual(calls,['default','bold','normal']);
  }
  assert.equal(folderMenu({}).some(e=>e?.label==='Tree name font'),false);
});

test('italic Tree names on Windows: default, overrides, menu, files, sync digest and the Android file', async () => {
  const {createLiveState,createWindow,createTree,createFolder,copyLiveState}=await import(shared+'live-model.js');
  const {applyTreeAction}=await import(shared+'tree-actions.js');
  const {presentLiveState}=await import('../../src/panel/live-layout.js');
  const {buildSessionDocument,readSessionDocument}=await import(shared+'session-document.js');
  const {replacementState}=await import(shared+'session-scope.js');
  const {syncDigest}=await import('../../src/sync/sync-files.js');
  const {treeMenu}=await import('../../src/panel/context-menus.js');
  let state=createLiveState(); const w=createWindow();
  w.trees.push(createTree('Italic'),createTree('Upright')); state.windows.push(w);
  w.trees[1].children.push(createFolder('Folder'));
  const apply=(type,fields={})=>applyTreeAction(state,{type,...fields},w.id);
  apply('set-tree-name-font',{id:w.trees[1].id,style:'italic'});
  apply('set-tree-name-font',{id:w.trees[2].id,style:'normal'});
  apply('set-tree-name-default',{italic:true});
  state=copyLiveState(state);
  const shown=()=>presentLiveState(state,new Map(),{filtered:true}).windows[0].trees;
  assert.deepEqual(shown().map(t=>t.nameSlant),['italic','italic','normal']);
  assert.deepEqual(shown().map(t=>t.nameFontWeight),['normal','normal','normal'],'bold is a separate choice');
  assert.equal(shown()[1].children[0].nameSlant,undefined,'folders are not styled');
  state.treeNameItalicDefault=false;
  assert.deepEqual(shown().map(t=>t.nameSlant),['normal','italic','normal']);
  assert.throws(()=>apply('set-tree-name-font',{id:w.trees[1].id,style:'oblique'}));
  assert.throws(()=>apply('set-tree-name-default',{italic:'yes'}));
  assert.throws(()=>apply('set-tree-name-default',{}));
  const calls=[];
  const style=treeMenu({setNameStyle:s=>calls.push(s)},{nameFontStyle:'italic'}).find(e=>e?.label==='Tree name style');
  assert.deepEqual(style.submenu.map(e=>[e.label,e.checked]),[['Use default',false],['Italic',true],['Normal',false]]);
  style.submenu.forEach(e=>e.run()); assert.deepEqual(calls,['default','italic','normal']);
  state.treeNameItalicDefault=true;
  const doc=await buildSessionDocument(state,{fileType:'named',scope:'full',name:'Synthetic'},device,async()=>new Map());
  const read=readSessionDocument(JSON.parse(JSON.stringify(doc)));
  assert.equal(read.treeNameItalicDefault,true); assert.equal(read.trees.windows[0].trees[1].nameFontStyle,'italic');
  const restored=copyLiveState(replacementState(read,new Map()));
  assert.equal(restored.treeNameItalicDefault,true); assert.equal(restored.windows[0].trees[2].nameFontStyle,'normal');
  assert.notEqual(await syncDigest(doc),await syncDigest({...doc,treeNameItalicDefault:false}));
  assert.throws(()=>readSessionDocument({...doc,treeNameItalicDefault:'yes'}));
});
