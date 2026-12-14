/* Full Dashboard view and Settings-tab switching only. All Tree, settings and file work lives in manager-*.js. */
'use strict';
(()=>{
 const views={tree:'logicalManager',stacks:'inventory',settings:'settingsPanel',sync:'syncPanel'};
 function show(view){
   if(!views[view])view='tree';
   for(const button of document.querySelectorAll('button[data-view]'))button.setAttribute('aria-selected',String(button.dataset.view===view));
   for(const [name,id] of Object.entries(views))document.getElementById(id).classList.toggle('hidden',name!==view);
 }
 // Settings tabs: Status · Appearance · Sync · Storage & backup · Diagnostics. One card shows at a time.
 const tabs=['status','appearance','behavior','sync','storage','diagnostics'];
 function settingsTab(name){
   if(!tabs.includes(name))name='status';
   for(const button of document.querySelectorAll('button[data-settings-tab]'))button.setAttribute('aria-selected',String(button.dataset.settingsTab===name));
   for(const section of document.querySelectorAll('[data-settings-section]'))section.classList.toggle('hidden',section.dataset.settingsSection!==name);
   document.getElementById('settingsPanel').dataset.tab=name;
 }
 globalThis.ArboraDashboardShow=show;
 globalThis.ArboraSettingsTab=(name)=>{settingsTab(name);show('settings');};
 document.addEventListener('click',event=>{
   const tab=event.target.closest?.('button[data-settings-tab]');if(tab){settingsTab(tab.dataset.settingsTab);return;}
   const button=event.target.closest?.('button[data-view]');if(button)show(button.dataset.view);
 });
 for (const checkbox of document.querySelectorAll('[data-folder-icon-pref]')) {
   const key = checkbox.dataset.folderIconPref;
   chrome.storage.local.get(key).then(values => { checkbox.checked = values[key] === true; }).catch(() => {});
   checkbox.addEventListener('change', () => {
     void chrome.storage.local.set({[key]: checkbox.checked}).catch(() => {});
   });
 }
 const tapAction = document.getElementById('singleTapAction');
 const tapKey = 'arboraAndroidSingleTapAction';
 if (tapAction) {
   chrome.storage.local.get(tapKey).then(values => {
     tapAction.value = values[tapKey] === 'select' ? 'select' : 'open';
   }).catch(() => {});
   tapAction.addEventListener('change', () => {
     void chrome.storage.local.set({[tapKey]: tapAction.value}).catch(() => {});
   });
 }
 // Settings › Behavior › New Tab opens (0.9.3): New Tab from Arbora's menus, in the background (default) or active.
 const newTabOpens = document.getElementById('newTabOpens');
 const newTabKey = 'arboraAndroidNewTabOpensV1';
 if (newTabOpens) {
   chrome.storage.local.get(newTabKey).then(values => {
     newTabOpens.value = values[newTabKey] === 'active' ? 'active' : 'background';
   }).catch(() => {});
   newTabOpens.addEventListener('change', () => {
     void chrome.storage.local.set({[newTabKey]: newTabOpens.value === 'active' ? 'active' : 'background'}).catch(() => {});
   });
 }
 const confirmActions = document.getElementById('confirmTabActions');
 const confirmThreshold = document.getElementById('tabConfirmationThreshold');
 const confirmationKey = 'arboraAndroidTabConfirmation';
 const updateConfirmation = value => {
   confirmActions.checked = value?.enabled !== false;
   confirmThreshold.value = Number.isSafeInteger(value?.threshold) && value.threshold >= 1 ? value.threshold : 8;
 };
 chrome.storage.local.get(confirmationKey).then(values => updateConfirmation(values[confirmationKey])).catch(() => {});
 for (const control of [confirmActions, confirmThreshold]) {
   control.addEventListener('change', () => {
     if (!confirmThreshold.reportValidity()) return;
     void chrome.storage.local.set({[confirmationKey]: {enabled: confirmActions.checked, threshold: confirmThreshold.valueAsNumber}}).catch(() => {});
   });
 }
 chrome.storage.onChanged?.addListener((changes, area) => {
   if (area === 'local' && changes[confirmationKey]) updateConfirmation(changes[confirmationKey].newValue);
 });

 // Closed history display only; retention and portable session are not changed.
 const closedShown = document.getElementById('closedTabsShown');
 const closedKey = 'arboraAndroidClosedTabsShownV1';
 const validClosed = value=>['100','200','300','400','all'].includes(String(value))?String(value):'200';
 if (closedShown) {
   chrome.storage.local.get(closedKey).then(values=>{closedShown.value=validClosed(values[closedKey]);}).catch(()=>{});
   closedShown.addEventListener('change',()=>void chrome.storage.local.set({[closedKey]:validClosed(closedShown.value)}).catch(()=>{}));
   chrome.storage.onChanged?.addListener((changes,area)=>{if(area==='local'&&changes[closedKey])closedShown.value=validClosed(changes[closedKey].newValue);});
 }
 // Settings › Appearance › Text size: one size for the whole extension (dashboard and Quick Manager).
 const FONT_KEY='arboraAndroidFontSizeV1',FONT_SIZES=[11,12,13,14,15,16,17,18,19,20,22,24],FONT_DEFAULT=16;
 const fontSize=value=>FONT_SIZES.includes(Number(value))?Number(value):FONT_DEFAULT;
 const applyFont=value=>document.documentElement.style.setProperty('--tree-font-size',fontSize(value)+'px');
 try{
  chrome.storage.local.get(FONT_KEY).then(r=>{applyFont(r[FONT_KEY]);const select=document.getElementById('appearanceFontSize');if(select)select.value=String(fontSize(r[FONT_KEY]));}).catch(()=>{});
  chrome.storage.onChanged?.addListener((changes,area)=>{if(area==='local'&&changes[FONT_KEY]){applyFont(changes[FONT_KEY].newValue);const select=document.getElementById('appearanceFontSize');if(select)select.value=String(fontSize(changes[FONT_KEY].newValue));}});
  document.getElementById('appearanceFontSize')?.addEventListener('change',event=>{const value=fontSize(event.target.value);applyFont(value);void chrome.storage.local.set({[FONT_KEY]:value});});
 }catch{applyFont(FONT_DEFAULT);}
 // Settings › Appearance › Result box: how long confirmations stay above the Tree (0 = until ×; default 3).
 const CLOSE_KEY='arboraAndroidResultAutoCloseV1',CLOSE_CHOICES=[0,2,3,5,8,10,15,30];
 const closeSecs=value=>CLOSE_CHOICES.includes(Number(value))?Number(value):3;
 try{
  const sel=()=>document.getElementById('appearanceResultClose');
  chrome.storage.local.get(CLOSE_KEY).then(r=>{if(sel())sel().value=String(closeSecs(r[CLOSE_KEY]));}).catch(()=>{});
  chrome.storage.onChanged?.addListener((changes,area)=>{if(area==='local'&&changes[CLOSE_KEY]&&sel())sel().value=String(closeSecs(changes[CLOSE_KEY].newValue));});
  sel()?.addEventListener('change',event=>{void chrome.storage.local.set({[CLOSE_KEY]:closeSecs(event.target.value)});});
 }catch{}
 // Eye icon on every passphrase field: press to show or hide what is typed (rev.10).
 const EYE='<svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M1 12s4-7 11-7 11 7 11 7-4 7-11 7S1 12 1 12z"/><circle cx="12" cy="12" r="3"/></svg>';
 const EYE_OFF='<svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M1 12s4-7 11-7 11 7 11 7-4 7-11 7S1 12 1 12z"/><circle cx="12" cy="12" r="3"/><path d="M3 3l18 18"/></svg>';
 for(const input of document.querySelectorAll('input[type="password"]')){
   const wrap=document.createElement('span');wrap.className='pw-wrap';
   input.replaceWith(wrap);wrap.append(input);
   const eye=document.createElement('button');eye.type='button';eye.className='pw-eye';
   const paint=()=>{const shown=input.type==='text';eye.innerHTML=shown?EYE_OFF:EYE;eye.setAttribute('aria-label',shown?'Hide passphrase':'Show passphrase');eye.setAttribute('aria-pressed',String(shown));};
   eye.addEventListener('click',()=>{input.type=input.type==='text'?'password':'text';paint();input.focus();});
   paint();wrap.append(eye);
 }
 settingsTab('status');
 show('tree');
})();
