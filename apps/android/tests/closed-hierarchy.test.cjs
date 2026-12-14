'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),vm=require('node:vm'),path=require('node:path');
const context={};vm.runInNewContext(fs.readFileSync(path.join(__dirname,'..','manager-tree-ui.js'),'utf8'),context);
test('closed paths group root, nested and legacy rows, retaining identities',()=>{
 const path1=[{id:'a',name:'Tree A',order:0}], path2=[...path1,{id:'b',name:'Nested',order:0}];
 const items=[{id:'t1',sourcePath:path1,sourceOrder:1},{id:'t2',sourcePath:path2,sourceOrder:0},
  {id:'t3',sourcePath:path2,sourceOrder:1},{id:'t4',sourcePathNames:['Tree A','Nested']},
  {id:'t5',sourcePath:[{id:'c',name:'Tree B',order:1}]}];
 const result=context.ManagerTreeUI.closedHierarchy(items);
 assert.equal(result.length,2);assert.equal(result[0].count,4);
 const nested=result[0].children.find(x=>x.kind==='branch');
 assert.equal(nested.count,3);assert.deepEqual(Array.from(nested.children,n=>n.tab.id),['t2','t3','t4']);
 assert.equal(result[0].children.find(x=>x.kind==='tab').tab.id,'t1');
 assert.equal(result[1].children[0].tab.id,'t5');
 assert.equal(context.ManagerTreeUI.closedHierarchy([{id:'t6'}])[0].name,'Unknown place');
 const ambiguous=context.ManagerTreeUI.closedHierarchy([items[0],{id:'t7',sourcePath:[{id:'c',name:'Tree A'}]},items[3]]);
 assert.equal(ambiguous.length,3,'names-only legacy paths cannot safely choose between equal-name identities');
});

test('closed tabs display limit handles 100, 200, 300, 400, All and invalid settings without deleting records',()=>{
 const rows=Array.from({length:501},(_,i)=>({id:'t'+i}));
 for(const limit of [100,200,300,400]){assert.equal(context.ManagerTreeUI.closedDisplayRows(rows,String(limit)).length,limit);}
 assert.equal(context.ManagerTreeUI.closedDisplayRows(rows,'all').length,501);
 assert.equal(context.ManagerTreeUI.closedDisplayRows(rows,'invalid').length,200);
 assert.equal(context.ManagerTreeUI.closedDisplayRows(rows,undefined).length,200);
 assert.equal(context.ManagerTreeUI.closedDisplayRows(rows.slice(0,5),'400').length,5);
 assert.equal(rows.length,501);
});
