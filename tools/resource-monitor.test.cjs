'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const source = name => fs.readFileSync(path.join(__dirname,'..','apps',name,'resources.js'),'utf8');
function fixture(free=50) {
  let time=100000, ticks=0;
  const clock = {tick(){}, free, loaded:true};
  const chrome = {
    storage:{local:{get:async()=>({})}},
    system:{memory:{getInfo:async()=>({capacity:100,availableCapacity:clock.free})},
      cpu:{getInfo:async()=>({numOfProcessors:10,processors:[]})}},
    tabs:{get:async()=>({status:clock.loaded?'complete':'loading'})}
  };
  const ctx=vm.createContext({chrome,crypto,Date:{now:()=>time},console:{debug(){}},
    setTimeout(fn,ms) {
      if (ms===1200) return;
      assert.ok(++ticks<100,'bounded wait');
      time+=ms;
      queueMicrotask(()=>{ clock.tick(); fn(); });
    },clearTimeout(){}});
  vm.runInContext(source('android'),ctx);
  return {r:ctx.ArboraResources,clock,chrome,now:()=>time};
}
test('same resource implementation ships on both platforms',()=>{
  assert.equal(source('android'),source('windows'));
});
test('probe output, empty or invalid counters and a changed core count',async()=>{
  const {r}=fixture(11.2);
  const data=await r.sampler()();
  assert.equal(data.cpu,null);
  assert.equal(data.cores,10);
  const a=[{total:10,idle:1},{total:10,idle:0}];
  assert.equal(r.usage(a,[{total:110,idle:81},{total:110,idle:70}]),25);
  assert.equal(r.usage(a,a),null);
  assert.equal(r.usage(a,a.slice(1)),null);
  assert.equal(r.usage(a,[{total:0,idle:2},a[1]]),null);
  assert.equal(r.policy(data,r.defaults,true).delay,1500);
});
test('all RAM tiers, CPU overrides, invalid preferences and missing data',async()=>{
  const {r}=fixture();
  for(const [free,win,phone] of [[26,100,300],[25,250,750],[15,250,750],[10,500,1500],[5,1000,3000]]) {
    assert.equal(r.policy({free},r.defaults,true).delay,phone);
    assert.equal(r.policy({free},r.defaults,false).delay,win);
  }
  assert.equal(r.policy({free:4},r.defaults,true).hold,true);
  assert.equal(r.policy({free:50,cpu:81},r.defaults,false).delay,500);
  assert.equal(r.policy({free:50,cpu:96},r.defaults,false).hold,true);
  assert.equal(r.settings({slow:20}),null);
  assert.equal(r.settings({cpuPause:79}),null);
  const data=await r.sampler({memory:{getInfo:async()=>{throw Error();}}})();
  assert.equal(r.policy(data,r.defaults,true).delay,1500);
});
test('low memory holds until recovery, load limit and manual pause work',async()=>{
  const {r,clock,now}=fixture(3);
  const events=[];
  const run=await r.create('test',3,true,e=>events.push(e));
  clock.tick=()=>{clock.free=50;};
  const start=now();
  assert.ok(await run.before());
  assert.ok(now()-start>=1000);
  assert.ok(events.includes('resource-resume'));
  run.advance(1);
  clock.loaded=false;
  clock.tick=()=>{clock.loaded=true;};
  assert.ok(await run.before());
  assert.ok(clock.loaded);
  run.control('pause');
  clock.tick=()=>run.control('resume');
  assert.ok(await run.before());
  run.control('cancel');
  assert.equal(await run.before(),false);
  await run.finish();
  assert.equal(events.at(-1),'resource-cancelled');
});
test('a cancelled wait never dispatches another tab',async()=>{
  const {r,clock}=fixture(1);
  const run=await r.create('test',5,true);
  clock.tick=()=>run.control('cancel');
  assert.equal(await run.before(),false);
  await run.finish();
});
