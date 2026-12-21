/* Arbora's page, for the pop-up and the tab view: which view or Settings page shows, and the simple settings.
 * All Tree, session file and sync work lives in manager-*.js and sync-ui.js. */
'use strict';
(()=>{
 const $=id=>document.getElementById(id),UI=globalThis.ArboraUI;
 UI.paintIcons();
 UI.wireChoices();
 const views={tree:'logicalManager',move:'moveView',settings:'settingsPanel',sync:'syncPanel',session:'sessionView'};
 function show(view){
   UI.maskPassphrases();
   if(!views[view])view='tree';
   for(const [name,id] of Object.entries(views))$(id).classList.toggle('hidden',name!==view);
 }
 // Settings: a list of pages (Status · Appearance · Behavior · Sync · Sessions and Backups · Diagnostics); Diagnostics has its own pages.
 const pages=[...document.querySelectorAll('[data-settings-section]')];
 let page=null;
 function settingsPage(name){
   UI.maskPassphrases();
   page=pages.find(section=>section.dataset.settingsSection===name)||pages[0];
   for(const section of pages)section.classList.toggle('hidden',section!==page);
   $('settingsPanel').dataset.tab=page.dataset.settingsSection;
   $('settingsTitle').textContent=page.dataset.title;
   $('settingsBack').setAttribute('aria-label',page===pages[0]?'Back to Trees':'Back');
   $('diagFilesBar').classList.toggle('hidden',page.dataset.settingsSection!=='files');
   $('settingsScroll').scrollTop=0;
 }
 $('settingsBack').addEventListener('click',()=>{if(page===pages[0])show('tree');else settingsPage(page.dataset.parent||'list');});
 globalThis.ArboraDashboardShow=show;
 globalThis.ArboraSettingsTab=name=>{settingsPage(name);show('settings');};
 document.addEventListener('click',event=>{
   const tab=event.target.closest?.('button[data-settings-tab]');if(tab){settingsPage(tab.dataset.settingsTab);return;}
   const button=event.target.closest?.('button[data-view]');if(!button)return;
   if(button.dataset.view==='settings')settingsPage('list');
   show(button.dataset.view);
 });

 // One setting in chrome.storage.local: read it, show it, save it, follow changes made in the other view.
 const local=chrome.storage.local;
 function setting(key,paint){
   local.get(key).then(values=>paint(values[key])).catch(()=>paint(undefined));
   chrome.storage.onChanged?.addListener((changes,area)=>{if(area==='local'&&changes[key])paint(changes[key].newValue);});
   return value=>void local.set({[key]:value}).catch(()=>{});
 }
 function choice(id,key,allowed,standard,{paint,store=value=>value}={}){
   const select=$(id),clean=value=>allowed.includes(String(value))?String(value):standard;
   const save=setting(key,value=>{select.value=clean(value);paint?.(select.value);});
   select.addEventListener('change',()=>{paint?.(select.value);save(store(clean(select.value)));});
 }
 for(const box of document.querySelectorAll('[data-folder-icon-pref]')){
   const save=setting(box.dataset.folderIconPref,value=>{box.checked=value===true;});
   box.addEventListener('change',()=>save(box.checked));
 }
 choice('singleTapAction','arboraAndroidSingleTapAction',['open','select'],'open');
 choice('newTabOpens','arboraAndroidNewTabOpensV1',['background','active'],'background');
 choice('closedTabsShown','arboraAndroidClosedTabsShownV1',['100','200','300','400','all'],'200',
   {paint:value=>$('closedTabsShownWarning').classList.toggle('hidden',value!=='all')});
 // How long confirmations stay on screen (0 = until ×).
 choice('appearanceResultClose','arboraAndroidResultAutoCloseV1',['0','2','3','5','8','10','15','30'],'3',{store:Number});
 // One text size for the whole extension; rows, icons and buttons follow it. Down and up change it by 1 px, 6–24 px.
 {
   const min=6,max=24,standard=17,value=$('fontSizeValue'),down=$('fontSizeDown'),up=$('fontSizeUp'),note=$('fontSizeNote');
   const clean=raw=>Number.isInteger(raw)&&raw>=min&&raw<=max?raw:standard;
   let size=standard;
   const paint=()=>{
     document.documentElement.style.setProperty('--tree-font-size',size+'px');
     value.textContent=size+' px';
     note.textContent=size===standard?'Standard':'Standard: '+standard+' px';
     down.disabled=size<=min;up.disabled=size>=max;
   };
   const save=setting('arboraAndroidFontSizeV1',raw=>{size=clean(raw);paint();});
   const move=by=>{size=Math.min(max,Math.max(min,size+by));paint();save(size);};
   down.addEventListener('click',()=>move(-1));up.addEventListener('click',()=>move(1));
 }
 {
   const on=$('confirmTabActions'),from=$('tabConfirmationThreshold');
   const save=setting('arboraAndroidTabConfirmation',value=>{
     on.checked=value?.enabled!==false;
     UI.setChoice(from,Number.isSafeInteger(value?.threshold)&&value.threshold>=1?value.threshold:8);
     $('confirmFromRow').classList.toggle('off',!on.checked);from.disabled=!on.checked;
   });
   for(const control of [on,from])control.addEventListener('change',()=>save({enabled:on.checked,threshold:Number(from.value)}));
 }
 // Line between Trees: one setting for both views. Rows that don't apply are hidden.
 {
   const ids={style:'treeLineStyle',color:'treeLineColor',width:'treeLineWidth',length:'treeLineLength',align:'treeLineAlign'};
   const standard={style:'none',color:'auto',width:1,length:100,align:'center'},picker=$('treeLinePicker'),root=document.documentElement;
   const listed=(id,value)=>value!=='other'&&[...$(id).options].some(option=>option.value===String(value));
   let line={...standard};
   const save=setting('arboraTreeLineV1',value=>{
     line={...standard};
     for(const [key,id] of Object.entries(ids))if(value&&listed(id,value[key]))line[key]=value[key];
     const own=/^#[\da-f]{6}$/i.test(value?.color)&&!listed(ids.color,value.color);
     if(own)line.color=value.color;
     for(const [key,id] of Object.entries(ids))$(id).value=own&&key==='color'?'other':String(line[key]);
     const drawn=!['none','space'].includes(line.style);
     for(const row of document.querySelectorAll('.line-part'))row.classList.toggle('hidden',!drawn||(row.classList.contains('line-align')&&Number(line.length)===100));
     $('treeLineExample').classList.toggle('hidden',line.style==='none');
     if(line.style==='none')delete root.dataset.treeLine;else root.dataset.treeLine=line.style;
     root.dataset.lineAlign=line.align;
     const parts={style:drawn?line.style:'solid',color:line.color==='auto'?'var(--muted)':line.color,width:line.width+'px',length:line.length+'%'};
     for(const [name,text] of Object.entries(parts))root.style.setProperty('--line-'+name,text);
   });
   for(const [key,id] of Object.entries(ids))$(id).addEventListener('change',()=>{
     const value=$(id).value;
     if(value==='other'){picker.value=line.color==='auto'?'#2f8f83':line.color;if(listed(id,line.color))$(id).value=line.color;picker.click();return;}
     save({...line,[key]:['width','length'].includes(key)?Number(value):value});
   });
   picker.addEventListener('change',()=>save({...line,color:picker.value}));
 }
 // 2: Row spacing = the height of a row in px, the same in both views, 22–72 px. Unset is the standard, 36 px; a row still
 // grows to fit bigger text.
 // Down and up change it by 2 px; the two example rows below change with it.
 {
   const root=document.documentElement,min=22,max=72,step=2,key='arboraRowSpacingV1';
   const example=$('rowSpacingExample'),value=$('rowSpacingValue'),down=$('rowSpacingDown'),up=$('rowSpacingUp'),note=$('rowSpacingNote');
   for(const title of ['Arbora: Tab Tree Manager','Vivaldi Forum'])example.append(UI.row({title,symbol:'page',menu:()=>{}}));
   const standard=()=>36;
   const clean=raw=>Number.isInteger(raw)&&raw>=min&&raw<=max?raw:raw==='compact'?Math.round(2.8*(parseFloat(getComputedStyle(document.body).fontSize)||17)):null;
   let height=null;
   const paint=()=>{
     const shown=height??standard();
     if(height===null)root.style.removeProperty('--row-h');else root.style.setProperty('--row-h',height+'px');
     value.textContent=shown+' px';
     note.textContent=height===null||height===standard()?'Standard':'Standard: '+standard()+' px';
     down.disabled=shown<=min;up.disabled=shown>=max;
   };
   const save=setting(key,raw=>{height=clean(raw);paint();});
   const move=by=>{const next=Math.min(max,Math.max(min,(height??standard())+by));height=next===standard()?null:next;paint();save(height);};
   down.addEventListener('click',()=>move(-step));up.addEventListener('click',()=>move(step));
   chrome.storage.onChanged?.addListener((changes,area)=>{if(area==='local'&&changes.arboraAndroidFontSizeV1)requestAnimationFrame(paint);});
 }
 // 8: Theme, this phone only (theme.js reads it before anything is drawn).
 {
   const theme=$('appearanceTheme');theme.value=globalThis.ArboraTheme.get();
   theme.addEventListener('change',()=>globalThis.ArboraTheme.set(theme.value));
   addEventListener('storage',event=>{if(event.key==='arboraThemeV1')theme.value=globalThis.ArboraTheme.get();});
 }
 // This phone only: kept in this page's own storage because it is needed before anything is drawn.
 const size=$('popupSize');size.value=globalThis.ArboraPopup.get();
 size.addEventListener('change',()=>{globalThis.ArboraPopup.set(size.value);$('popupSizeNote').classList.remove('hidden');});
 // release-notices.js (shared with Windows) works with a number of hours; here it is a list of choices.
 {
   const hours=document.querySelector('[data-release-settings] input'),select=$('releaseInterval');
   const paint=()=>UI.setChoice(select,hours.value||0,hours.value+' hours');
   select.addEventListener('change',()=>{hours.value=select.value;hours.dispatchEvent(new Event('change'));});
   new MutationObserver(paint).observe(document.querySelector('[data-release-settings]'),{attributes:true,attributeFilter:['hidden'],childList:true,subtree:true,characterData:true});
   setting('arboraReleaseCheckHours',value=>{if(Number.isFinite(value))hours.value=String(value);paint();});
 }
 UI.wirePassphrases();
 {
   const box=$('duplicateTree');
   const save=setting('duplicateTree',value=>{box.checked=value===true;});
   box.addEventListener('change',()=>save(box.checked));
 }
 {
   const root=document.documentElement, down=$('indentDown'), up=$('indentUp'), reset=$('indentReset');
   for(const [depth,title,symbol] of [[0,'Work','tree'],[1,'Projects','folder'],[2,'Vivaldi Forum','page']]){
     $('indentExample').append(UI.row({title,symbol,depth}));
   }
   let custom=null;
   const automatic=()=>parseFloat(getComputedStyle(document.body).fontSize)*1.18;
   function paint(){
     if(custom===null)root.style.removeProperty('--tree-indent');
     else root.style.setProperty('--tree-indent',custom+'px');
     const px=custom??automatic();
     $('indentValue').textContent=Math.round(px)+' px';
     $('indentNote').textContent=custom===null?'Automatic':'Per level';
     down.disabled=px<=4;up.disabled=px>=32;reset.disabled=custom===null;
   }
   const save=setting('arboraTreeIndentV1',v=>{
     custom=Number.isInteger(v)&&v>=4&&v<=32?v:null;
     paint();
   });
   function change(value){ custom=value;paint();save(value); }
   down.addEventListener('click',()=>change(Math.max(4,Math.round(custom??automatic())-2)));
   up.addEventListener('click',()=>change(Math.min(32,Math.round(custom??automatic())+2)));
   reset.addEventListener('click',()=>change(null));
   chrome.storage.onChanged?.addListener((changes,area)=>{
     if(area==='local' && changes.arboraAndroidFontSizeV1 && custom===null)requestAnimationFrame(paint);
   });
 }
 settingsPage('list');
 // Record inline notices by surface only. Never log rendered device names, file names or URLs.
 const notices = new MutationObserver(records => {
   for (const target of new Set(records.map(record => record.target))) {
     if (target.textContent) globalThis.ArboraDebug?.log('ui-notice', {
       source: target.id || (target.closest('[data-release-notice]') ? 'release' : 'release-check')
     });
   }
 });
 for (const target of document.querySelectorAll(
   '#managerModeStatus, #syncError, #syncManualResult, #syncFilesStatus, #restoreStatus, ' +
   '#journalStatus, #journalExportStatus, #debugStatus, #diagFilesStatus, ' +
   '[data-release-notice] [role=status], [data-release-settings] [role=status]')) {
   notices.observe(target, {childList:true});
 }
 show('tree');
})();
