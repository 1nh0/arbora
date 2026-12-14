/* Quick Manager only: no file, settings write or diagnostic workflow. */
'use strict';
(()=>{
 // Settings › Appearance › Text size (set in the Full Dashboard) applies here too.
 const FONT_KEY='arboraAndroidFontSizeV1',FONT_SIZES=[11,12,13,14,15,16,17,18,19,20,22,24];
 const applyFont=value=>document.documentElement.style.setProperty('--tree-font-size',(FONT_SIZES.includes(Number(value))?Number(value):16)+'px');
 try{chrome.storage.local.get(FONT_KEY).then(r=>applyFont(r[FONT_KEY])).catch(()=>{});
  chrome.storage.onChanged?.addListener((changes,area)=>{if(area==='local'&&changes[FONT_KEY])applyFont(changes[FONT_KEY].newValue);});}catch{}
 const tools=[];
 const tree=ManagerTreeUI.mount({compact:true,tools});
 const status=(message,kind)=>{if(tree.status)tree.status(message,kind);else document.getElementById('managerStatus').textContent=message;};
 async function open(section){
  try{
   const result=await tree.request('OPEN_DASHBOARD',{section});
   const messages={activated:'Full Dashboard activation requested.',created:'Full Dashboard opened.',unverified:'An existing dashboard could not be verified. No duplicate was created. Open extension options to review.','activation-failed':'The existing dashboard could not be activated. No duplicate was created.','creation-failed':'The dashboard could not be opened.'};
   status(result.windowFocused===false?'Dashboard tab activated; browser window focus unavailable.':messages[result.outcome]||'Dashboard opening unavailable.',['activated','created'].includes(result.outcome)||result.windowFocused===false?'auto':'stay');
  }catch{status('Full Dashboard unavailable. Existing logical data was retained.');}
 }
 document.getElementById('quickOpenDashboard').addEventListener('click',()=>open('tree'));
 document.getElementById('quickSettings').addEventListener('click',()=>open('settings'));
 tools.push(['Files and backups in Full Dashboard',()=>open('files')],
  ['Native stacks reference',()=>{document.getElementById('quickNative').classList.toggle('hidden');}]);
})();
