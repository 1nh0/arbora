import { isPanelTab } from './native-tab-filter.js';
import { browserTabsInOrder } from './restart-matching.js';
import { tabsInOrder } from './tree-operations.js';
import { measure } from './experiment-timing.js';
import { readPendingUrl } from '../shared/placeholder.js';

export const markerBase = () => chrome.runtime.getURL('src/placeholder/session-marker.html');
export function marker(url) {
  if (!url?.startsWith(markerBase()+'?')) return null;
  const q=new URL(url).searchParams;
  return {pair:q.get('pair'),win:q.get('win')};
}
const same=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
export const delay=ms=>new Promise(resolve=>setTimeout(resolve,ms));
export async function inventory() {
  return (await chrome.windows.getAll({populate:true,windowTypes:['normal']}))
    .filter(w=>!w.incognito)
    .map(w=>({...w,tabs:browserTabsInOrder(w).filter(t=>!isPanelTab(t))}));
}
export function fingerprint(w) {return w.tabs.map(t=>[t.id,t.pendingUrl||t.url]);}
export async function digest(doc) {
  function sorted(x) {return Array.isArray(x)?x.map(sorted):x && typeof x==='object'?Object.fromEntries(Object.keys(x).sort().map(k=>[k,sorted(x[k])])):x;}
  const data=new TextEncoder().encode(JSON.stringify(sorted([doc.trees,doc.icons,doc.closed])));
  return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',data)),x=>x.toString(16).padStart(2,'0')).join('');
}
export function layout(doc) {
  return doc.trees.windows.map(w=>{
    const nodes=new Map([...tabsInOrder(w.trees)].map(node=>[node.id,node]));
    const excluded=items=>items.some(n=>n.excluded || (n.children && excluded(n.children)));
    if(w.excluded || excluded(w.trees) || !w.browserOrder?.length || w.browserOrder.length!==nodes.size) throw Error('Save a full named session with complete native strip order and no excluded tabs.');
    return {id:w.id,rows:[...w.browserOrder],urls:w.browserOrder.map(id=>nodes.get(id).url)};
  });
}
export async function preparePair(doc, filename, modelWindow) {
  const saved=layout(doc), native=await inventory();
  if(native.length!==saved.length) throw Error('Open exactly the windows in the saved session.');
  const revision=await digest(doc), pair=crypto.randomUUID(), ids=[];
  const nativeName='Arbora '+pair;
  await chrome.storage.session.set({change4Preparing:{ids,pair,nativeName,filename,sessionId:doc.info.sessionId,revision}});
  try {
    for(const w of native) {
      const dest=saved.find(item=>item.id===modelWindow(w.id));
      const reject=(reason,text,count=1)=>{measure.failure('prepare-pair-validation',reason,{count});throw Error(text);};
      if(!dest) reject('window-binding','Saved window is not linked to this browser window. Save a new session.');
      const placeholders=w.tabs.filter(t=>readPendingUrl(t.url)||readPendingUrl(t.pendingUrl));
      if(placeholders.length) {
        const labels=placeholders.map(t=>{
          const page=readPendingUrl(t.url)||readPendingUrl(t.pendingUrl);
          const title=page.title?.trim()||t.title?.trim()||'(untitled)';
          const position=w.tabs.indexOf(t)+1;
          measure.failure('prepare-pair-validation','placeholder-tabs',{
            title,tabIndex:position,windowId:w.id,active:t.active,discarded:t.discarded,
          });
          return `Tab ${position}: “${title}”`;
        });
        throw Error(`${placeholders.length} Arbora placeholder tab(s) remain: ${labels.join('; ')}. Open those tabs to load their genuine pages, then save a new session.`);
      }
      const navigating=w.tabs.filter(t=>t.pendingUrl);
      if(navigating.length) reject('pending-navigation',`${navigating.length} tab(s) have a pending navigation. Wait for them to settle, then save a new session.`,navigating.length);
      if(w.tabs.length!==dest.urls.length) reject('tab-count',`Native tab count (${w.tabs.length}) differs from the saved session (${dest.urls.length}). Save a new session.`);
      const mismatch=w.tabs.findIndex((t,i)=>t.url!==dest.urls[i]);
      if(mismatch!==-1) reject('ordered-url-mismatch',`Tab ${mismatch+1} has a different address or position from the saved session. Save a new session.`);
      const url=new URL(markerBase());url.searchParams.set('pair',pair);url.searchParams.set('win',dest.id);
      const tab=await chrome.tabs.create({windowId:w.id,url:url.href,active:false});ids.push(tab.id);
      await chrome.storage.session.set({change4Preparing:{ids:[...ids],pair,nativeName,filename,sessionId:doc.info.sessionId,revision,windows:native.map(w=>[w.id,fingerprint(w)])}});
      const end=Date.now()+5000;
      while((await chrome.tabs.get(tab.id)).url!==url.href) {if(Date.now()>=end)throw Error('Marker did not commit.');await delay(40);}
    }
    await chrome.storage.session.set({change4Status:{phase:'save',text:'Save all windows as '+nativeName+' in Vivaldi, then choose Finish paired save.'}});
    return nativeName;
  } catch(e){await finishPair(false);throw e;}
}
export async function finishPair(success) {
  const {change4Preparing:p}=await chrome.storage.session.get('change4Preparing');
  if(!p)throw Error('No paired save in progress.');
  try {
    if(success){
      const list=await inventory();
      if(list.length!==p.windows.length || p.windows.some(([id,expected])=>{
        const w=list.find(w=>w.id===id);
        return !w || w.tabs.filter(t=>marker(t.url)?.pair===p.pair).length!==1 || !same(fingerprint({...w,tabs:w.tabs.filter(t=>!p.ids.includes(t.id))}),expected);
      }))throw Error('Tabs changed during the native save.');
      await chrome.storage.local.set({['change4Pair.'+p.sessionId]:{pair:p.pair,nativeName:p.nativeName,revision:p.revision}});
    }
  } finally {
    for(const id of p.ids){const tab=await chrome.tabs.get(id).catch(()=>null);if(marker(tab?.url||tab?.pendingUrl)?.pair===p.pair)await chrome.tabs.remove(id);}
    await chrome.storage.session.remove('change4Preparing');
    await chrome.storage.session.remove('change4Status');
  }
}
export async function verifyIncoming(saved,outgoing,pair,recent,onArrival) {
  const list=await inventory();
  if(outgoing.some(w=>!same(fingerprint(w),fingerprint(list.find(n=>n.id===w.id)??{tabs:[]})))) throw Error('Outgoing window changed; Replace cancelled.');
  const incoming=list.filter(w=>!outgoing.some(old=>old.id===w.id));
  if(incoming.length)onArrival?.();
  if(incoming.length!==saved.length)return null;
  const result=[];
  for(const dest of saved) {
    const w=incoming.find(w=>recent ? recent.get(dest.id)===w.id : w.tabs.some(t=>{
      const m=marker(t.url||t.pendingUrl);return m?.pair===pair && m.win===dest.id;
    }));
    if(!w || result.some(x=>x.id===w.id))return null;
    const markers=w.tabs.filter(t=>marker(t.url||t.pendingUrl));
    if(markers.length!==(recent?0:1))return null;
    const tabs=w.tabs.filter(t=>!markers.includes(t));
    if(!same(tabs.map(t=>t.url||t.pendingUrl),dest.urls))return null;
    result.push({id:w.id,saved:dest.id,tabs,rows:dest.rows,markers:markers.map(t=>t.id)});
  }
  return result;
}
export async function waitForIncoming(saved,outgoing,pair,recent,timeout,signal) {
  const start=Date.now();let end=start+timeout,prior,arrival;
  while(Date.now()<end) {
    if(signal?.aborted)throw Error('Native restore cancelled.');
    const plan=await verifyIncoming(saved,outgoing,pair,recent,()=>{
      if(arrival!==undefined)return;
      arrival=Date.now();end=Math.min(end,arrival+15000);
      measure.point('native_arrival_ms');
      if(timeout>15000)measure.field('user_wait_ms',arrival-start);
    });
    if(plan){const key=JSON.stringify(plan.map(w=>[w.id,w.tabs.map(t=>t.id)]));if(key===prior){measure.sample('native-arrival-to-verified',Date.now()-arrival);return plan;}prior=key;}else prior=null;
    await delay(150);
  }
  throw Error('Native session unavailable or ordered tabs did not match. Outgoing windows retained.');
}
export async function rememberRecent(window,closedAt) {
  if(!window?.browserOrder?.length)return;
  const nodes=new Map([...tabsInOrder(window.trees)].map(n=>[n.id,n.url]));
  if(nodes.size!==window.browserOrder.length)return;
  const urls=window.browserOrder.map(id=>nodes.get(id));
  const end=Date.now()+2000;
  do {
    const available=await chrome.sessions.getRecentlyClosed();
    const candidates=available.filter(e=>e.window?.sessionId && !e.window.incognito && Math.abs(e.lastModified*1000-closedAt)<=5000 && same(e.window.tabs?.map(t=>t.url),urls));
    if(candidates.length===1){
      await chrome.storage.session.set({['change4Recent.'+window.id]:{parent:candidates[0].window.sessionId,rows:window.browserOrder,urls}});
      return;
    }
    if(candidates.length>1)return;
    await delay(100);
  }while(Date.now()<end);
}
export async function recentParents(saved) {
  const entries=await chrome.sessions.getRecentlyClosed();
  const parents=new Map();
  for(const w of saved){
    const key='change4Recent.'+w.id,record=(await chrome.storage.session.get(key))[key];
    const entry=entries.find(e=>record && e.window?.sessionId===record.parent);
    if(!entry || !same(record.rows,w.rows) || !same(entry.window.tabs?.map(t=>t.url),w.urls) || [...parents.values()].includes(record.parent))throw Error('No exact recent parent entry for every saved window.');
    parents.set(w.id,record.parent);
  }
  return parents;
}
