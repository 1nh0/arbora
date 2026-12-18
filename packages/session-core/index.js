'use strict';
const KIND='arbora.session', VERSION=1;
const LIMITS=Object.freeze({jsonBytes:4_000_000,folders:2000,activeTabs:5000,closedTabs:5000,depth:16,assets:32,assetBytes:32768,totalAssetBytes:262144,urlChars:16384,nameChars:128,titleChars:512,labelChars:256,iconChars:32,iconCodePoints:8,colorChars:7,windows:128,trailEntries:20,trailBytes:32768});
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const ISO=/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/;
const B64=/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
class SessionFormatError extends Error{constructor(code,path){super(`Session ${code} at ${path}`);this.name='SessionFormatError';this.code=code;this.path=path;}}
const INTERNAL_ERROR=Symbol('session-format-internal-error');
const fail=(code,path)=>{const error=new SessionFormatError(code,path);error[INTERNAL_ERROR]=true;throw error;};
const UNSAFE_TEXT=/[\u0000-\u001f\u007f-\u009f\u2028\u2029\p{Cf}]/u;
const EMOJI_JOIN=/\p{Extended_Pictographic}\uFE0F?\u200D(?=\p{Extended_Pictographic})/gu;
const BLOCKED_URL_SCHEMES=new Set(['javascript:','data:','file:']);
function restorationEligibility(url){
 if(url===null)return {eligible:false,reason:'URL_UNAVAILABLE'};
 if(typeof url!=='string')return {eligible:false,reason:'INVALID_URL'};
 if(url==='about:blank')return {eligible:true,reason:null};
 try{const parsed=new URL(url);if(parsed.href!==url)return {eligible:false,reason:'INVALID_URL'};return ['http:','https:'].includes(parsed.protocol)?{eligible:true,reason:null}:{eligible:false,reason:'UNSUPPORTED_SCHEME'};}catch{return {eligible:false,reason:'INVALID_URL'};}
}
function obj(v,fields,p){
 if(!v||typeof v!=='object'||Array.isArray(v)||![Object.prototype,null].includes(Object.getPrototypeOf(v)))fail('type',p);
 const d=Object.getOwnPropertyDescriptors(v),keys=Object.keys(d);
 if(Reflect.ownKeys(d).length!==fields.length||keys.some(k=>!fields.includes(k))||fields.some(k=>!Object.hasOwn(d,k)))fail('fields',p);
 if(Object.values(d).some(x=>!Object.hasOwn(x,'value')))fail('accessor',p);
 return Object.fromEntries(fields.map(k=>[k,d[k].value]));
}
function optionalObj(v,required,optional,p){
 if(!v||typeof v!=='object'||Array.isArray(v)||![Object.prototype,null].includes(Object.getPrototypeOf(v)))fail('type',p);
 const d=Object.getOwnPropertyDescriptors(v),keys=Object.keys(d);
 if(Reflect.ownKeys(d).length!==keys.length||required.some(k=>!Object.hasOwn(d,k))||
    keys.some(k=>!required.includes(k)&&!optional.includes(k)))fail('fields',p);
 if(Object.values(d).some(x=>!Object.hasOwn(x,'value')))fail('accessor',p);
 return Object.fromEntries(keys.map(k=>[k,d[k].value]));
}
function arr(v,max,p){if(!Array.isArray(v)||v.length>max)fail('array',p);const d=Object.getOwnPropertyDescriptors(v);if(Reflect.ownKeys(d).length!==v.length+1)fail('array',p);return Array.from({length:v.length},(_,i)=>{if(!d[i]||!Object.hasOwn(d[i],'value'))fail('accessor',`${p}[${i}]`);return d[i].value;});}
function uuid(v,p){if(typeof v!=='string'||!UUID.test(v))fail('uuid',p);return v;}
function str(v,max,p,empty=false){if(typeof v!=='string'||v.length>max||(!empty&&!v.length)||UNSAFE_TEXT.test(v.replace(EMOJI_JOIN,'')))fail('text',p);return v;}
function time(v,p){if(typeof v!=='string'||!ISO.test(v)||!Number.isFinite(Date.parse(v))||new Date(v).toISOString()!==v)fail('timestamp',p);return v;}
function num(v,p){if(!Number.isSafeInteger(v)||v<0)fail('integer',p);return v;}
function icon(v,p){
 if(v===null)return null;
 if(!v||typeof v!=='object'||Array.isArray(v)||![Object.prototype,null].includes(Object.getPrototypeOf(v)))fail('icon',p);
 const type=Object.getOwnPropertyDescriptor(v,'type');if(!type||!Object.hasOwn(type,'value'))fail('accessor',p);
 if(type.value==='unicode'){v=obj(v,['type','value'],p);str(v.value,LIMITS.iconChars,p+'.value');if([...v.value].length>LIMITS.iconCodePoints||/[<>]/u.test(v.value))fail('icon',p);return {type:'unicode',value:v.value};}
 if(type.value==='asset'){v=obj(v,['type','assetId'],p);return {type:'asset',assetId:uuid(v.assetId,p+'.assetId')};}
 fail('icon',p);
}
function nameFontWeight(v,p){if(!['default','bold','normal'].includes(v))fail('font-weight',p);return v;}
function nameFontStyle(v,p){if(!['default','italic','normal'].includes(v))fail('font-style',p);return v;}
function folder(v,p){v=optionalObj(v,['id','type','name','parentId','order','icon','color'],['nameFontWeight','nameFontStyle','iconMode'],p);if(Object.hasOwn(v,'nameFontWeight')&&v.type==='folder')fail('font-weight',p);if(Object.hasOwn(v,'nameFontStyle')&&v.type==='folder')fail('font-style',p);if(!['inbox','tree','folder'].includes(v.type))fail('folder-type',p);if(v.color!==null&&(typeof v.color!=='string'||v.color.length!==LIMITS.colorChars||!/^#[0-9a-fA-F]{6}$/.test(v.color)))fail('color',p+'.color');if(Object.hasOwn(v,'iconMode')&&(v.type!=='folder'||!['custom', 'capture', 'follow'].includes(v.iconMode)))fail('icon-mode',p+'.iconMode');return {id:uuid(v.id,p+'.id'),type:v.type,name:str(v.name,LIMITS.nameChars,p+'.name'),parentId:v.parentId===null?null:uuid(v.parentId,p+'.parentId'),order:num(v.order,p+'.order'),icon:icon(v.icon,p+'.icon'),color:v.color,...(v.iconMode?{iconMode:v.iconMode}:{}),...(Object.hasOwn(v,'nameFontWeight')?{nameFontWeight:nameFontWeight(v.nameFontWeight,p+'.nameFontWeight')}:{}),...(Object.hasOwn(v,'nameFontStyle')?{nameFontStyle:nameFontStyle(v.nameFontStyle,p+'.nameFontStyle')}:{})};}
function navigationEntry(v,p){
 v=obj(v,['url','title'],p);
 const url=str(v.url,LIMITS.urlChars,p+'.url');
 try{const parsed=new URL(url);if(parsed.href!==url||BLOCKED_URL_SCHEMES.has(parsed.protocol))fail('url',p+'.url');}
 catch(e){if(e instanceof SessionFormatError)throw e;fail('url',p+'.url');}
 return {url,title:str(v.title,LIMITS.titleChars,p+'.title',true)};
}
function trail(v,p){
 const entries=arr(v,LIMITS.trailEntries,p).map((x,i)=>navigationEntry(x,`${p}[${i}]`));
 if(new TextEncoder().encode(JSON.stringify(entries)).length>LIMITS.trailBytes)fail('size',p);
 return entries;
}
// Retains an observed navigation, updating a loading title in place and bounding privacy data.
function appendTrail(existing,url,title){
 const previous=Array.isArray(existing)?existing:[];
 let entry;
 try{entry=navigationEntry({url,title},'trail');}catch{return previous;}
 const result=previous.map(x=>({...x}));
 if(result.length&&result.at(-1).url===url)result[result.length-1]=entry;
 else result.push(entry);
 while(result.length>LIMITS.trailEntries||new TextEncoder().encode(JSON.stringify(result)).length>LIMITS.trailBytes)result.shift();
 return result;
}
function tab(v,p){
 const url=v.url===null?null:str(v.url,LIMITS.urlChars,p+'.url');
 if(url===null){if(v.urlUnavailableReason!=='legacy-title-only')fail('url-state',p);}else{
  try{const parsed=new URL(url);if(parsed.href!==url||BLOCKED_URL_SCHEMES.has(parsed.protocol))fail('url',p);}catch(e){if(e instanceof SessionFormatError)throw e;fail('url',p);}
  if(v.urlUnavailableReason!==null)fail('url-state',p);
 }
 const metadata=obj(v.metadata,['pinned'],p+'.metadata');if(typeof metadata.pinned!=='boolean')fail('boolean',p+'.metadata');
 return {id:uuid(v.id,p+'.id'),url,title:str(v.title,LIMITS.titleChars,p+'.title',true),customLabel:v.customLabel===null?null:str(v.customLabel,LIMITS.labelChars,p+'.customLabel'),icon:icon(v.icon,p+'.icon'),metadata:{pinned:metadata.pinned},urlUnavailableReason:v.urlUnavailableReason,...(Object.hasOwn(v,'trail')?{trail:trail(v.trail,p+'.trail')}:{})};
}
function layout(v,p){
 v=obj(v,['windowKey','windowOrder','index','stack'],p);
 const stack=v.stack===null?null:obj(v.stack,['name','order'],p+'.stack');
 return {windowKey:uuid(v.windowKey,p+'.windowKey'),windowOrder:num(v.windowOrder,p+'.windowOrder'),
  index:num(v.index,p+'.index'),stack:stack===null?null:{name:str(stack.name,LIMITS.nameChars,p+'.stack.name',true),order:num(stack.order,p+'.stack.order')}};
}
function windowRecord(v,p){v=obj(v,['key','order'],p);return {key:uuid(v.key,p+'.key'),order:num(v.order,p+'.order')};}
function active(v,p){
 v=optionalObj(v,['id','folderId','order','url','title','customLabel','icon','metadata','urlUnavailableReason'],['layout','trail'],p);
 return {...tab(v,p),folderId:uuid(v.folderId,p+'.folderId'),order:num(v.order,p+'.order'),
  ...(Object.hasOwn(v,'layout')?{layout:layout(v.layout,p+'.layout')}:{})};
}
function closed(v,p){
 v=optionalObj(v,['id','url','title','customLabel','icon','metadata','urlUnavailableReason','closedAt','sourceFolderId','sourceOrder','sourcePath','sourcePathNames','sourcePathEvidence'],['trail'],p);
 if(!['complete','names-only','missing'].includes(v.sourcePathEvidence))fail('path-evidence',p+'.sourcePathEvidence');
 const complete=v.sourcePathEvidence==='complete',names=v.sourcePathEvidence==='names-only';
 if(complete&&(v.sourceFolderId===null||v.sourceOrder===null||v.sourcePath===null||v.sourcePathNames!==null))fail('path-evidence',p);
 if(names&&(v.sourcePath!==null||v.sourceOrder!==null||v.sourcePathNames===null))fail('path-evidence',p);
 if(!complete&&!names&&(v.sourcePath!==null||v.sourcePathNames!==null||v.sourceOrder!==null))fail('path-evidence',p);
 return {...tab(v,p),closedAt:time(v.closedAt,p+'.closedAt'),sourceFolderId:v.sourceFolderId===null?null:uuid(v.sourceFolderId,p+'.sourceFolderId'),sourceOrder:v.sourceOrder===null?null:num(v.sourceOrder,p+'.sourceOrder'),sourcePath:complete?arr(v.sourcePath,LIMITS.depth,p+'.sourcePath').map((x,i)=>folder(x,`${p}.sourcePath[${i}]`)):null,sourcePathNames:names?arr(v.sourcePathNames,LIMITS.depth,p+'.sourcePathNames').map((x,i)=>str(x,LIMITS.nameChars,`${p}.sourcePathNames[${i}]`)):null,sourcePathEvidence:v.sourcePathEvidence};
}
function asset(v,p){
 v=obj(v,['id','mime','base64'],p);if(!['image/png','image/webp'].includes(v.mime))fail('asset-mime',p);
 str(v.base64,Math.ceil(LIMITS.assetBytes/3)*4,p+'.base64');if(!B64.test(v.base64))fail('asset-data',p);
 const size=v.base64.length/4*3-(v.base64.endsWith('==')?2:v.base64.endsWith('=')?1:0);
 if(size<12||size>LIMITS.assetBytes||btoa(atob(v.base64.slice(-4)))!==v.base64.slice(-4))fail('asset-data',p);
 const bytes=Uint8Array.from(atob(v.base64.slice(0,16)),c=>c.charCodeAt(0));
 const png=[137,80,78,71,13,10,26,10].every((n,i)=>bytes[i]===n),webp=[82,73,70,70].every((n,i)=>bytes[i]===n)&&[87,69,66,80].every((n,i)=>bytes[i+8]===n);
 if(v.mime==='image/png'?!png:!webp)fail('asset-signature',p);
 return {value:{id:uuid(v.id,p+'.id'),mime:v.mime,base64:v.base64},bytes:size};
}
function orders(items,key,p){const groups=new Map();for(const item of items){const id=item[key];if(!groups.has(id))groups.set(id,[]);groups.get(id).push(item.order);}for(const values of groups.values())if(values.sort((a,b)=>a-b).some((n,i)=>n!==i))fail('order',p);}
function validateSession(input){
 try{return validateSessionObject(input);}catch(e){if(e instanceof SessionFormatError&&e[INTERNAL_ERROR])throw e;fail('object','session');}
}
function validateSessionObject(input){
 input=optionalObj(input,['kind','schemaVersion','sessionId','revision','createdAt','updatedAt','inboxId','treeIcon','folders','activeTabs','closedTabs','assets'],['windows','treeNameBoldDefault','treeNameItalicDefault','mixedOrder'],'session');
 for(const key of ['treeNameBoldDefault','treeNameItalicDefault'])if(Object.hasOwn(input,key)&&typeof input[key]!=='boolean')fail('boolean',key);
 if(input.kind!==KIND||input.schemaVersion!==VERSION)fail('version','session');
 const sessionId=uuid(input.sessionId,'sessionId'),inboxId=uuid(input.inboxId,'inboxId'),revision=num(input.revision,'revision');
 const createdAt=time(input.createdAt,'createdAt'),updatedAt=time(input.updatedAt,'updatedAt');if(updatedAt<createdAt)fail('timestamp-order','updatedAt');
 const treeIcon=icon(input.treeIcon,'treeIcon');
 const folders=arr(input.folders,LIMITS.folders,'folders').map((v,i)=>folder(v,`folders[${i}]`));
 const activeTabs=arr(input.activeTabs,LIMITS.activeTabs,'activeTabs').map((v,i)=>active(v,`activeTabs[${i}]`));
 const closedTabs=arr(input.closedTabs,LIMITS.closedTabs,'closedTabs').map((v,i)=>closed(v,`closedTabs[${i}]`));
 const windows=Object.hasOwn(input,'windows')?arr(input.windows,LIMITS.windows,'windows').map((v,i)=>windowRecord(v,`windows[${i}]`)):undefined;
 if(windows){
  if(new Set(windows.map(w=>w.key)).size!==windows.length)fail('duplicate-id','windows');
  if(windows.some((w,i)=>!windows.some(x=>x.order===i)))fail('order','windows');
  const byWindow=new Map(windows.map(w=>[w.key,w]));
  // Layout positions are observations, not unique logical slots. A tab left
  // not open after a partial browser restart keeps its saved index while a
  // relinked neighbour can now occupy that same native index. Never reject
  // the session for this overlap; only window references/order are structural.
  for(const t of activeTabs)if(t.layout){
   const target=byWindow.get(t.layout.windowKey);
   if(!target||target.order!==t.layout.windowOrder)fail('window','activeTabs.layout');
  }
 }
 let bytes=0;const assets=arr(input.assets,LIMITS.assets,'assets').map((v,i)=>{const a=asset(v,`assets[${i}]`);bytes+=a.bytes;return a.value;});if(bytes>LIMITS.totalAssetBytes)fail('asset-size','assets');
 const byId=new Map();for(const f of folders){if(byId.has(f.id))fail('duplicate-id','folders');byId.set(f.id,f);}
 if(byId.get(inboxId)?.type!=='inbox'||byId.get(inboxId)?.parentId!==null||byId.get(inboxId)?.name!=='Inbox'||byId.get(inboxId)?.order!==0||folders.filter(f=>f.type==='inbox').length!==1)fail('inbox','folders');
 const depths=new Map();function visit(id,seen=new Set()){
  if(depths.has(id))return depths.get(id);if(seen.has(id))fail('cycle','folders');seen.add(id);
  const f=byId.get(id);if(!f)fail('parent','folders');
  if(f.type==='folder'&&f.parentId===null||f.type!=='folder'&&f.parentId!==null)fail('root','folders');
  const n=f.parentId===null?1:visit(f.parentId,seen)+1;if(n>LIMITS.depth)fail('depth','folders');depths.set(id,n);seen.delete(id);return n;
 }
 for(const f of folders)visit(f.id);orders(folders,'parentId','folders');
 if(byId.has(sessionId))fail('duplicate-id','sessionId');
 const ids=new Set([sessionId]);for(const t of [...activeTabs,...closedTabs]){if(ids.has(t.id)||byId.has(t.id))fail('duplicate-id','tabs');ids.add(t.id);}
 for(const t of activeTabs)if(!byId.has(t.folderId))fail('folder','activeTabs');orders(activeTabs,'folderId','activeTabs');
 const assetIds=new Set();for(const a of assets){if(assetIds.has(a.id)||ids.has(a.id)||byId.has(a.id))fail('duplicate-id','assets');assetIds.add(a.id);}
 for(const t of closedTabs){const path=t.sourcePath;
  if(t.closedAt<createdAt||t.closedAt>updatedAt)fail('timestamp-order','closedTabs');
  if(t.sourcePathEvidence==='complete'){
   if(!path.length||path.at(-1).id!==t.sourceFolderId||path[0].parentId!==null||path.some((f,i)=>i&&f.parentId!==path[i-1].id)||new Set(path.map(f=>f.id)).size!==path.length||path[0].type==='folder'||path.slice(1).some(f=>f.type!=='folder')||path.some(f=>f.type==='inbox'&&f.id!==inboxId)||path[0].type==='tree'&&(path[0].id===inboxId||path[0].order===0)||path[0].type==='inbox'&&(path[0].name!=='Inbox'||path[0].order!==0||path[0].color!==null)||path.some(f=>ids.has(f.id)||assetIds.has(f.id)||f.id===inboxId&&f.type!=='inbox'))fail('path','closedTabs');
  }else if(t.sourcePathEvidence==='names-only'&&!t.sourcePathNames.length)fail('path','closedTabs');
  if(t.sourceFolderId!==null&&(ids.has(t.sourceFolderId)||assetIds.has(t.sourceFolderId)))fail('path','closedTabs');
 }
 const icons=[treeIcon,...folders.map(f=>f.icon),...activeTabs.map(t=>t.icon),...closedTabs.map(t=>t.icon),...closedTabs.flatMap(t=>(t.sourcePath??[]).map(f=>f.icon))];if(icons.some(i=>i?.type==='asset'&&!assetIds.has(i.assetId)))fail('asset-reference','icons');
 // Optional presentation order: only current direct children are retained after moves or closes.
 // Old sessions without this field keep their separate folder/tab orders.
 let mixedOrder;
 if(Object.hasOwn(input,'mixedOrder')){
  const parents=new Set();
  mixedOrder=arr(input.mixedOrder,LIMITS.folders,'mixedOrder').flatMap((raw,i)=>{
   const p='mixedOrder['+i+']',v=obj(raw,['folderId','children'],p),folderId=uuid(v.folderId,p+'.folderId');
   if(parents.has(folderId))fail('duplicate-id',p);parents.add(folderId);
   const children=arr(v.children,LIMITS.folders+LIMITS.activeTabs,p+'.children').map(id=>uuid(id,p+'.children'));
   if(new Set(children).size!==children.length)fail('duplicate-id',p+'.children');
   if(!byId.has(folderId))return [];
   const members=new Set([...folders.filter(f=>f.parentId===folderId),...activeTabs.filter(t=>t.folderId===folderId)].map(x=>x.id));
   return [{folderId,children:children.filter(id=>members.has(id))}];
  });
 }
 const result={kind:KIND,schemaVersion:VERSION,sessionId,revision,createdAt,updatedAt,inboxId,treeIcon,folders,activeTabs,closedTabs,assets,...(Object.hasOwn(input,'treeNameBoldDefault')?{treeNameBoldDefault:input.treeNameBoldDefault}:{}),...(Object.hasOwn(input,'treeNameItalicDefault')?{treeNameItalicDefault:input.treeNameItalicDefault}:{}),...(windows===undefined?{}:{windows}),...(mixedOrder===undefined?{}:{mixedOrder})};
 if(new TextEncoder().encode(JSON.stringify(result)).length>LIMITS.jsonBytes)fail('size','session');return result;
}
function createSession({sessionId,inboxId,createdAt}){return validateSession({kind:KIND,schemaVersion:VERSION,sessionId,revision:0,createdAt,updatedAt:createdAt,inboxId,treeIcon:null,folders:[{id:inboxId,type:'inbox',name:'Inbox',parentId:null,order:0,icon:null,color:null}],activeTabs:[],closedTabs:[],assets:[]});}
const canonicalizeSession=validateSession;
function serializeSession(v){return JSON.stringify(validateSession(v));}
function deserializeSession(json){if(typeof json!=='string'||new TextEncoder().encode(json).length>LIMITS.jsonBytes)fail('size','session');let data;try{data=JSON.parse(json);}catch{fail('json','session');}return validateSession(data);}
function revision(s,updatedAt){time(updatedAt,'updatedAt');if(updatedAt<=s.updatedAt||s.revision===Number.MAX_SAFE_INTEGER)fail('revision','updatedAt');return {revision:s.revision+1,updatedAt};}
// Input has been fully validated and copied. These transitions only move its validated
// records and preserve contiguous orders; enforce the remaining collection/byte caps.
function finishTransition(s){if(s.activeTabs.length>LIMITS.activeTabs)fail('array','activeTabs');if(s.closedTabs.length>LIMITS.closedTabs)fail('array','closedTabs');if(new TextEncoder().encode(JSON.stringify(s)).length>LIMITS.jsonBytes)fail('size','session');return s;}
function closeTab(value,id,{closedAt,updatedAt}){const s=validateSession(value),t=s.activeTabs.find(x=>x.id===id);if(!t)fail('tab','activeTabs');time(closedAt,'closedAt');if(closedAt<s.createdAt||closedAt>updatedAt)fail('timestamp-order','closedAt');
 const path=[],byId=new Map(s.folders.map(f=>[f.id,f]));let f=byId.get(t.folderId);while(f){path.unshift({...f,icon:f.icon===null?null:{...f.icon}});f=f.parentId===null?null:byId.get(f.parentId);}
 const {folderId,order,layout:unusedLayout,...base}=t;let history=s.closedTabs,evictedIds=[];
 if(history.length===LIMITS.closedTabs){const oldest=history.reduce((a,b)=>b.closedAt<a.closedAt||b.closedAt===a.closedAt&&b.id<a.id?b:a);evictedIds=[oldest.id];history=history.filter(x=>x.id!==oldest.id);}
 const session=finishTransition({...s,...revision(s,updatedAt),activeTabs:s.activeTabs.filter(x=>x.id!==id).map(x=>x.folderId===folderId&&x.order>order?{...x,order:x.order-1}:x),closedTabs:[...history,{...base,closedAt,sourceFolderId:folderId,sourceOrder:order,sourcePath:path,sourcePathNames:null,sourcePathEvidence:'complete'}]});
 return {session,evictedIds,evictedCount:evictedIds.length};}
/* Reopen a closed tab into its original folder. When that folder was deleted and
   restoreMissingPath is set, the missing part of its recorded path is recreated
   (same IDs, names, icons, colours) under the deepest folder that still exists. */
function reopenTab(value,id,{updatedAt,restoreMissingPath=false}){const s=validateSession(value),t=s.closedTabs.find(x=>x.id===id);if(!t)fail('tab','closedTabs');if(t.sourcePathEvidence!=='complete')return {ok:false,reason:'PARTIAL_HISTORY',folderId:t.sourceFolderId};
 const missing=!s.folders.some(f=>f.id===t.sourceFolderId);if(missing&&!restoreMissingPath)return {ok:false,reason:'MISSING_FOLDER',folderId:t.sourceFolderId};
 const {closedAt,sourceFolderId,sourceOrder,sourcePath,sourcePathNames,sourcePathEvidence,...base}=t;
 const recreated=[];
 if(missing){
  let keep=-1;for(let i=sourcePath.length-1;i>=0;i--)if(s.folders.some(f=>f.id===sourcePath[i].id)){keep=i;break;}
  let parentId=keep<0?null:sourcePath[keep].id;
  for(const snap of sourcePath.slice(keep+1)){
   const siblings=ordered(s.folders.filter(f=>f.parentId===parentId)),min=parentId===null?1:0;
   const folder={id:snap.id,type:parentId===null?'tree':'folder',name:snap.name,parentId,order:0,icon:snap.icon===null?null:{...snap.icon},color:snap.color};
   siblings.splice(Math.max(min,Math.min(snap.order,siblings.length)),0,folder);siblings.forEach((f,i)=>{f.order=i;});
   s.folders.push(folder);recreated.push(folder.id);parentId=folder.id;
  }
 }
 const count=s.activeTabs.filter(x=>x.folderId===sourceFolderId).length,order=Math.min(sourceOrder,count);
 let session;
 try{session=validateSession(finishTransition({...s,...revision(s,updatedAt),closedTabs:s.closedTabs.filter(x=>x.id!==id),activeTabs:[...s.activeTabs.map(x=>x.folderId===sourceFolderId&&x.order>=order?{...x,order:x.order+1}:x),{...base,folderId:sourceFolderId,order}]}));}
 catch(e){if(missing)return {ok:false,reason:'MISSING_FOLDER',folderId:sourceFolderId};throw e;}
 return {ok:true,session,recreatedFolderIds:recreated};}

// Canonical, immutable edits. Identity and timestamp are always supplied by the
// caller. One edit means exactly one validated revision, even for a no-op.
function editSession(value,updatedAt,change){
 const session=validateSession(value);
 change(session);
 return validateSession({...session,...revision(session,updatedAt)});
}
function validateTab(record){
 try{return active(record,'tab');}
 catch(error){if(error instanceof SessionFormatError&&error[INTERNAL_ERROR])throw error;fail('object','tab');}
}
function requireFolder(session,id,editable=false){
 const found=session.folders.find(f=>f.id===id);
 if(!found)fail('folder','folderId');
 if(editable&&found.type==='inbox')fail('inbox','folderId');
 return found;
}
function ordered(items){return [...items].sort((a,b)=>a.order-b.order||a.id.localeCompare(b.id));}
function compact(items){ordered(items).forEach((item,order)=>{item.order=order;});}
function createFolder(value,{id,parentId=null,name,icon=null,color=null,updatedAt}){
 return editSession(value,updatedAt,s=>{
  if(parentId!==null){const parent=requireFolder(s,parentId);if(parent.type==='inbox')fail('inbox','parentId');}
  if(s.folders.some(f=>f.id===id)||s.activeTabs.some(t=>t.id===id)||s.closedTabs.some(t=>t.id===id)||s.assets.some(a=>a.id===id)||s.sessionId===id)fail('duplicate-id','folderId');
  s.folders.push({id,type:parentId===null?'tree':'folder',name,parentId,
   order:s.folders.filter(f=>f.parentId===parentId).length,icon,color});
 });
}
function renameFolder(value,{folderId,name,updatedAt}){
 return editSession(value,updatedAt,s=>{requireFolder(s,folderId,true).name=name;});
}
function setFolderStyle(value,{folderId,icon,color,updatedAt}){
 return editSession(value,updatedAt,s=>{
  const target=requireFolder(s,folderId,true);
  target.icon=icon;target.color=color;
 });
}
function moveFolder(value,{folderId,parentId,order,updatedAt}){
 return editSession(value,updatedAt,s=>{
  const selected=requireFolder(s,folderId,true);
  if(parentId!==null){const parent=requireFolder(s,parentId);if(parent.type==='inbox')fail('inbox','parentId');}
  let ancestor=parentId;
  while(ancestor!==null){
   if(ancestor===folderId)fail('cycle','folders');
   ancestor=requireFolder(s,ancestor).parentId;
  }
  const previous=selected.parentId;
  if(previous!==parentId){
   compact(s.folders.filter(f=>f.parentId===previous&&f.id!==folderId));
   selected.parentId=parentId;
   selected.type=parentId===null?'tree':'folder';
  }
  const siblings=ordered(s.folders.filter(f=>f.parentId===parentId&&f.id!==folderId));
  const min=parentId===null?1:0;
  const position=order===undefined?siblings.length:Math.max(min,Math.min(order,siblings.length));
  siblings.splice(position,0,selected);
  siblings.forEach((f,index)=>{f.order=index;});
  // Root Inbox must retain order zero.
  if(parentId===null)compact(s.folders.filter(f=>f.parentId===null));
 });
}
function reorderFolder(value,{folderId,order,updatedAt}){
 return editSession(value,updatedAt,s=>{
  const selected=requireFolder(s,folderId,true);
  if(!Number.isSafeInteger(order)||order<0)fail('order','folder');
  const siblings=ordered(s.folders.filter(f=>f.parentId===selected.parentId&&f.id!==folderId));
  const min=selected.parentId===null?1:0;
  siblings.splice(Math.max(min,Math.min(order,siblings.length)),0,selected);
  siblings.forEach((f,index)=>{f.order=index;});
 });
}
function deleteEmptyFolder(value,{folderId,updatedAt}){
 return editSession(value,updatedAt,s=>{
  const selected=requireFolder(s,folderId,true);
  if(s.folders.some(f=>f.parentId===folderId)||s.activeTabs.some(t=>t.folderId===folderId))fail('not-empty','folderId');
  s.folders=s.folders.filter(f=>f.id!==folderId);
  compact(s.folders.filter(f=>f.parentId===selected.parentId));
 });
}
/* Safe delete: the folder goes, nothing else does. Its tabs move to the parent
   folder (or to Inbox when a whole Tree is deleted) and its sub-folders take its
   place, in order. No tab is closed and nothing moves to Closed Tabs. */
function deleteFolder(value,{folderId,updatedAt}){
 return editSession(value,updatedAt,s=>{
  const selected=requireFolder(s,folderId,true);
  const parentId=selected.parentId,tabTarget=parentId===null?s.inboxId:parentId;
  let next=s.activeTabs.filter(t=>t.folderId===tabTarget).length;
  for(const t of ordered(s.activeTabs.filter(t=>t.folderId===folderId))){t.folderId=tabTarget;t.order=next++;}
  const siblings=ordered(s.folders.filter(f=>f.parentId===parentId));
  const position=siblings.findIndex(f=>f.id===folderId);
  const children=ordered(s.folders.filter(f=>f.parentId===folderId));
  for(const child of children){child.parentId=parentId;child.type=parentId===null?'tree':'folder';}
  siblings.splice(position,1,...children);
  siblings.forEach((f,index)=>{f.order=index;});
  s.folders=s.folders.filter(f=>f.id!==folderId);
 });
}
/* Delete and close: the folder and every sub-folder go, and every tab inside them
   is archived to Closed Tabs with its full path (the runtime closes the browser
   tabs first). Reopening such a tab later needs a fallback folder because its
   original folder no longer exists. Returns the archived tab ids. */
function deleteFolderAndCloseTabs(value,{folderId,closedAt,updatedAt}){
 const s=validateSession(value),selected=requireFolder(s,folderId,true);
 time(closedAt,'closedAt');if(closedAt<s.createdAt||closedAt>updatedAt)fail('timestamp-order','closedAt');
 const byId=new Map(s.folders.map(f=>[f.id,f])),subtree=[];
 const walk=id=>{subtree.push(id);for(const child of ordered(s.folders.filter(f=>f.parentId===id)))walk(child.id);};
 walk(folderId);
 const inside=new Set(subtree),pathOf=id=>{const path=[];let f=byId.get(id);while(f){path.unshift({...f,icon:f.icon===null?null:{...f.icon}});f=f.parentId===null?null:byId.get(f.parentId);}return path;};
 const archived=[];
 for(const id of subtree)for(const t of ordered(s.activeTabs.filter(x=>x.folderId===id))){
  const {folderId:sourceFolderId,order:sourceOrder,layout:unusedLayout,...base}=t;
  archived.push({...base,closedAt,sourceFolderId,sourceOrder,sourcePath:pathOf(sourceFolderId),sourcePathNames:null,sourcePathEvidence:'complete'});
 }
 let history=[...s.closedTabs];const evictedIds=[];
 const overflow=history.length+archived.length-LIMITS.closedTabs;
 if(overflow>0){const oldest=[...history].sort((a,b)=>a.closedAt.localeCompare(b.closedAt)||a.id.localeCompare(b.id)).slice(0,overflow).map(x=>x.id);evictedIds.push(...oldest);history=history.filter(x=>!oldest.includes(x.id));}
 if(archived.length>LIMITS.closedTabs)fail('array','closedTabs');
 const folders=s.folders.filter(f=>!inside.has(f.id));
 compact(folders.filter(f=>f.parentId===selected.parentId));
 const session=validateSession(finishTransition({...s,...revision(s,updatedAt),folders,activeTabs:s.activeTabs.filter(t=>!inside.has(t.folderId)),closedTabs:[...history,...archived]}));
 return {session,closedIds:archived.map(t=>t.id),evictedIds,evictedCount:evictedIds.length};
}
/* Forget every Closed Tabs record. Active tabs and folders are untouched. */
function clearClosedTabs(value,{updatedAt}){return editSession(value,updatedAt,s=>{s.closedTabs=[];});}
function moveTabs(value,{tabIds,folderId,order,updatedAt}){
 return editSession(value,updatedAt,s=>{
  requireFolder(s,folderId);
  if(!Array.isArray(tabIds)||!tabIds.length||new Set(tabIds).size!==tabIds.length)fail('tabs','tabIds');
  if(order!==undefined&&(!Number.isSafeInteger(order)||order<0))fail('order','order');
  const chosen=new Set(tabIds),byId=new Map(s.activeTabs.map(t=>[t.id,t]));
  const moving=tabIds.map(id=>{const tab=byId.get(id);if(!tab)fail('tab','tabIds');return tab;});
  const sources=new Set(moving.map(t=>t.folderId));
  const retained=ordered(s.activeTabs.filter(t=>t.folderId===folderId&&!chosen.has(t.id)));
  const at=order===undefined?retained.length:Math.min(order,retained.length);
  retained.splice(at,0,...moving);
  for(const tab of moving)tab.folderId=folderId;
  retained.forEach((tab,index)=>{tab.order=index;});
  for(const id of sources)if(id!==folderId)compact(s.activeTabs.filter(t=>t.folderId===id&&!chosen.has(t.id)));
 });
}
function reorderTab(value,{tabId,order,updatedAt}){
 const validated=validateSession(value),tab=validated.activeTabs.find(t=>t.id===tabId);
 if(!tab)fail('tab','tabId');
 return moveTabs(validated,{tabIds:[tabId],folderId:tab.folderId,order,updatedAt});
}
function setCustomLabel(value,{tabId,label,updatedAt}){
 return editSession(value,updatedAt,s=>{
  const tab=s.activeTabs.find(t=>t.id===tabId);if(!tab)fail('tab','tabId');
  tab.customLabel=label;
 });
}
function adoptTabs(value,{records,updatedAt}){
 return editSession(value,updatedAt,s=>{
  if(!Array.isArray(records)||records.length>LIMITS.activeTabs)fail('array','records');
  const seen=new Set([...s.folders.map(f=>f.id),...s.activeTabs.map(t=>t.id),...s.closedTabs.map(t=>t.id),...s.assets.map(a=>a.id),s.sessionId]);
  let next=s.activeTabs.filter(t=>t.folderId===s.inboxId).length;
  for(const incoming of records){
   const t=validateTab(incoming);
   if(seen.has(t.id))fail('duplicate-id','records');
   seen.add(t.id);
   s.activeTabs.push({...t,folderId:s.inboxId,order:next++});
  }
 });
}

/* Deterministic restart/import matching. Produces device-local bindings only;
   unmatched native tabs stay outside the canonical session. A mismatch never
   deletes, closes, moves or auto-adopts a tab. */
function planRelink(value,bindings,observedTabs,options={}){
 const session=validateSession(value);
 const epoch=options.epoch;
 if(!Array.isArray(bindings)||!Array.isArray(observedTabs))fail('array','relink');
 if(typeof options.epoch!=='string'||!options.epoch.length)fail('epoch','relink');
 const quarantined=new Set(options.quarantinedNativeIds||[]);
 const pending=new Set((options.pendingRemovals||[]).map(x=>x.logicalId));
 const blockedIds=new Set(options.blockedLogicalIds||[]);
 const blockedUrls=new Set(options.blockedUrls||[]);
 const savedById=new Map(session.activeTabs.map(t=>[t.id,t]));
 const live=observedTabs.filter(t=>Number.isInteger(t?.id)&&Number.isInteger(t.windowId)&&
  Number.isInteger(t.index)&&typeof t.url==='string'&&t.url.length>0&&!quarantined.has(t.id))
  .slice().sort((a,b)=>a.windowId-b.windowId||a.index-b.index||a.id-b.id);
 const liveById=new Map(live.map(t=>[t.id,t]));
 if(liveById.size!==live.length)fail('duplicate-id','observedTabs');
 const usedLive=new Set(),usedSaved=new Set();
 for(const binding of bindings){
  if(binding.epoch!==epoch)continue;
  if(!savedById.has(binding.logicalId)||!liveById.has(binding.nativeId))continue;
  if(pending.has(binding.logicalId)||quarantined.has(binding.nativeId))continue;
  if(usedLive.has(binding.nativeId)||usedSaved.has(binding.logicalId))continue;
  usedLive.add(binding.nativeId);usedSaved.add(binding.logicalId);
 }
 const folders=new Map(session.folders.map(f=>[f.id,f]));
 const path=f=>{const result=[];let current=folders.get(f);while(current){result.unshift(current.order);current=current.parentId===null?null:folders.get(current.parentId);}return result;};
 const fallback=(a,b)=>{const x=path(a.folderId),y=path(b.folderId);
  for(let i=0;i<Math.min(x.length,y.length);i++)if(x[i]!==y[i])return x[i]-y[i];
  return x.length-y.length||a.order-b.order||a.id.localeCompare(b.id);
 };
 const layout=options.layout||{};
 const slot=t=>layout[t.id]||t.layout||null;
 const saved=session.activeTabs.slice().sort((a,b)=>{
  const x=slot(a),y=slot(b);
  if(x&&y)return (x.windowOrder??0)-(y.windowOrder??0)||x.index-y.index||fallback(a,b);
  if(x)return -1;if(y)return 1;return fallback(a,b);
 });
 const candidates=saved.filter(t=>!usedSaved.has(t.id)&&!pending.has(t.id)&&
  !blockedIds.has(t.id)&&!blockedUrls.has(t.url));
 const eligibleLive=live.filter(t=>!usedLive.has(t.id)&&!blockedUrls.has(t.url));
 const matches=[];
 const associate=(record,native,origin='relinked')=>{
  if(usedSaved.has(record.id)||usedLive.has(native.id))return;
  usedSaved.add(record.id);usedLive.add(native.id);
  matches.push({logicalId:record.id,nativeId:native.id,windowId:native.windowId,epoch,origin});
 };
 // Exact-URL occurrence order is the primary evidence, including duplicate URLs.
 const savedByUrl=new Map(),liveByUrl=new Map();
 for(const record of candidates){
  if(typeof record.url!=='string')continue;
  const q=savedByUrl.get(record.url)||[];q.push(record);savedByUrl.set(record.url,q);
 }
 for(const native of eligibleLive){
  const q=liveByUrl.get(native.url)||[];q.push(native);liveByUrl.set(native.url,q);
 }
 // First associate unique URL anchors. They identify corresponding windows even
 // if the browser gives windows different IDs or enumerates them in new order.
 for(const [url,records] of savedByUrl){
  const q=liveByUrl.get(url)||[];
  if(records.length===1&&q.length===1)associate(records[0],q[0]);
 }
 const nativeWindowOrder=new Map([...new Set(live.map(t=>t.windowId))].map((id,i)=>[id,i]));
 const stackName=t=>{
  const embedded=t.stack?.name;
  if(typeof embedded==='string')return embedded;
  const lookup=options.nativeStacks;
  const value=lookup instanceof Map?lookup.get(t.groupId):lookup?.[t.groupId];
  return typeof value?.name==='string'?value.name:null;
 };
 const layoutStack=t=>slot(t)?.stack?.name??slot(t)?.stackName??null;
 function windowVotes(record,native){
  const position=slot(record)?.windowOrder;
  if(!Number.isInteger(position))return null;
  let selected=null;
  for(const match of matches){
   const savedRecord=session.activeTabs.find(t=>t.id===match.logicalId);
   if(slot(savedRecord)?.windowOrder!==position)continue;
   if(!selected)selected=new Map();
   selected.set(match.windowId,(selected.get(match.windowId)||0)+1);
  }
  if(!selected?.size)return nativeWindowOrder.get(native.windowId)===position?0:80;
  const high=Math.max(...selected.values());
  return (high-(selected.get(native.windowId)||0))*200;
 }
 function duplicateScore(record,native){
  const layoutData=slot(record);
  // With no saved layout (for example Android), a matching title breaks the tie;
  // otherwise saved/native occurrence order decides.
  const titlePenalty=typeof record.title==='string'&&typeof native.title==='string'&&record.title!==native.title?0.5:0;
  // Among identical copies, prefer a record the user has filed over an Inbox row.
  const inboxPenalty=record.folderId===session.inboxId?0.25:0;
  if(!layoutData)return titlePenalty+inboxPenalty;
  const vote=windowVotes(record,native)??0;
  const nativeStack=stackName(native),expectedStack=layoutStack(record);
  const stackPenalty=expectedStack&&nativeStack&&expectedStack!==nativeStack?120:0;
  const nativeIndex=Number.isInteger(native.index)?native.index:0;
  const position=Number.isInteger(layoutData.index)?Math.abs(layoutData.index-nativeIndex):0;
  return vote+stackPenalty+position+titlePenalty+inboxPenalty;
 }
 // Additional copies of the same URL are paired by saved and native order.
 // Saved layout and stack names refine the pairing; mismatched counts simply
 // leave unmatchedLive and notOpen records, never an "ambiguous" review result.
 // Pair the best-scoring (saved, live) combination first, so a partial report
 // (fewer live copies than saved ones) still lands on the most similar record.
 for(const [url,records] of savedByUrl){
  const open=records.filter(r=>!usedSaved.has(r.id));
  const queue=(liveByUrl.get(url)||[]).filter(t=>!usedLive.has(t.id));
  if(!open.length||!queue.length)continue;
  const pairs=[];
  open.forEach((record,si)=>queue.forEach((native,li)=>pairs.push({record,native,score:duplicateScore(record,native),si,li})));
  pairs.sort((a,b)=>a.score-b.score||a.si-b.si||a.li-b.li);
  for(const pair of pairs)associate(pair.record,pair.native);
 }
 // A navigation change can match by its unique slot between two URL anchors.
 // Never guess on an unrelated device or when unequal gaps allow many pairings.
 const anchors=matches.map(m=>({si:saved.findIndex(t=>t.id===m.logicalId),li:live.findIndex(t=>t.id===m.nativeId)}))
  .sort((a,b)=>a.si-b.si);
 for(let i=0;i+1<anchors.length;i++){
  const left=anchors[i],right=anchors[i+1];
  if(right.li<=left.li||right.si-left.si<2||right.si-left.si!==right.li-left.li)continue;
  const sectionSaved=saved.slice(left.si+1,right.si).filter(t=>!usedSaved.has(t.id)&&!blockedIds.has(t.id));
  const sectionLive=live.slice(left.li+1,right.li).filter(t=>!usedLive.has(t.id)&&!quarantined.has(t.id));
  if(sectionSaved.length!==right.si-left.si-1||sectionLive.length!==sectionSaved.length)continue;
  if(live[left.li].windowId!==live[right.li].windowId||sectionLive.some(t=>t.windowId!==live[left.li].windowId))continue;
  sectionSaved.forEach((t,j)=>associate(t,sectionLive[j],'relinked-slot'));
 }
 matches.sort((a,b)=>saved.findIndex(t=>t.id===a.logicalId)-saved.findIndex(t=>t.id===b.logicalId));
 return {matches,unmatchedLive:live.filter(t=>!usedLive.has(t.id)),
  notOpen:saved.filter(t=>!usedSaved.has(t.id)),unresolvedBindings:0};
}
module.exports={KIND,VERSION,LIMITS,SessionFormatError,createSession,validateSession,canonicalizeSession,serializeSession,deserializeSession,restorationEligibility,appendTrail,closeTab,reopenTab,validateTab,createFolder,renameFolder,setFolderStyle,moveFolder,reorderFolder,clearClosedTabs,deleteEmptyFolder,deleteFolder,deleteFolderAndCloseTabs,moveTabs,reorderTab,setCustomLabel,adoptTabs,planRelink};
