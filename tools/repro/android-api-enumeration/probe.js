(function(root,factory){
  const api=factory();if(typeof module==='object'&&module.exports)module.exports=api;
  else root.EnumerationRepro=api;
})(typeof globalThis!=='undefined'?globalThis:this,()=>{
  'use strict';
  async function collect(api,{nativeCount=0,browserVersion='',stage='baseline'}={}){
    const errors=[];
    async function read(name,fn){try{return await fn();}catch{errors.push({api:name,kind:'failed'});return [];}}
    const tabs=await read('tabs.query',()=>api.tabs.query({}));
    const windows=await read('windows.getAll',()=>api.windows.getAll({populate:true}));
    const groups=await read('tabGroups.query',()=>api.tabGroups.query({}));
    const members=[];
    for(const group of groups){
      const queried=await read('tabs.query(groupId)',()=>api.tabs.query({groupId:group.id}));
      members.push(queried.filter(t=>t.incognito!==true).length);
    }
    const count=tabs.filter(t=>t.incognito!==true).length;
    const expected=Number.isSafeInteger(nativeCount)&&nativeCount>=0?nativeCount:null;
    return {reportType:'VIVALDI_ANDROID_ENUMERATION_REPRO',reproVersion:'0.0.1',
      capturedAt:new Date().toISOString(),
      browserVersion:/^\d+(\.\d+){1,4}$/.test(browserVersion)?browserVersion:'not-entered',
      stage:['baseline','after-force-stop','after-reboot'].includes(stage)?stage:'baseline',
      independentlyObservedNativeTabs:expected,tabsQuery:count,
      populatedWindowTabs:windows.flatMap(w=>w.tabs||[]).filter(t=>t.incognito!==true).length,
      windows:windows.length,groupMetadata:groups.length,
      enumeratedGroupMembers:members.reduce((sum,n)=>sum+n,0),
      groupsWithoutMembers:members.filter(n=>n===0).length,errors,
      conclusion:expected!==null&&count<expected?'incomplete-observation':'completeness-unverified',
      privacy:'Counts only. No URLs, titles, native IDs, device names, profile paths or signing material.'};
  }
  return {collect};
});
