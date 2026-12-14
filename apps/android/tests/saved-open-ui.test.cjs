'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),vm=require('node:vm'),path=require('node:path');
const context={URL};
for(const file of ['manager-session-runtime.js','manager-tree-ui.js']) vm.runInNewContext(fs.readFileSync(path.join(__dirname,'..',file),'utf8'),context);
const core=require('./session-helpers.cjs').core;
test('saved-open UI and worker use the same Android policy, extending only supported internal schemes',()=>{
  const supported=['https://example.test/','http://example.test/','about:blank','chrome://synthetic/','vivaldi://synthetic','vivaldi://synthetic/subpage#section','chrome-native://newtab/','chrome://vivaldi-webui/startpage','vivaldi://newtab'];
  const unsupported=['chrome-native://unsupported/','chrome-native://newtab/?x=1','file:///synthetic','javascript:alert(1)','https://example.test',null,'invalid','vivaldi:synthetic','chrome://user@synthetic/','vivaldi:///synthetic'];
  for(const [urls,allowed] of [[supported,true],[unsupported,false]]) for(const url of urls) {
    assert.equal(context.ManagerTreeUI.savedOpenAllowed(url),allowed,url);
    assert.equal(context.AndroidSessionRuntime.nativeOpenGate(core,{url},{linked:false}).allowed,allowed,url);
    if(!/^(chrome|vivaldi):/.test(String(url)) && !context.AndroidSessionRuntime.isSpeedDialUrl(url)) assert.equal(core.restorationEligibility(url).eligible,allowed,url);
  }
});

test('Android tab confirmation triggers at the saved threshold and can be switched off', async () => {
  let confirmation;
  context.chrome = {storage:{local:{get:async key => ({[key]:confirmation})}}};
  const needsConfirmation = context.ManagerTreeUI.needsTabConfirmation;
  assert.equal(await needsConfirmation(7),false);
  assert.equal(await needsConfirmation(8),true);
  confirmation = {enabled:true,threshold:1};
  assert.equal(await needsConfirmation(1),true);
  confirmation = {enabled:false,threshold:1};
  assert.equal(await needsConfirmation(100),false);
  confirmation = {enabled:true,threshold:0};
  assert.equal(await needsConfirmation(1),false);
});
