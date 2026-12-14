import { measure } from './experiment-timing.js';
import { bindDriver } from './native-ui-client.js';
import { delay } from './native-adoption.js';
import { tabsInOrder } from './tree-operations.js';

export async function parkedWorkspace(action,windowId,reciprocity) {
  const name=String(action.name??'').trim();
  if(!name || ['__proto__','constructor','prototype'].includes(name))throw Error('Enter the exact Vivaldi Workspace name.');
  const {change4Workspaces:records={}}=await chrome.storage.session.get('change4Workspaces');
  const modelId=reciprocity.modelWindow(windowId);
  const snapshot=await reciprocity.snapshot();
  const model=snapshot.windows.find(w=>w.id===modelId);
  if(!model)throw Error('No active Arbora window.');
  const current=async()=>chrome.tabs.query({windowId});
  const rows=await current();
  const active=rows.find(t=>t.active);
  const witness=active && reciprocity.modelTab(active.id);
  if(action.type==='register-workspace'){
    const tree=model.trees.find(t=>[...tabsInOrder([t])].some(n=>n.id===witness));
    if(!tree)throw Error('Activate a witness tab in its Arbora tree first.');
    if(Object.values(records).some(r=>r.name!==name && r.tree===tree.id))throw Error('This Tree is registered to another Workspace.');
    records[name]={name,modelId,tree:tree.id,witness};
    await chrome.storage.session.set({change4Workspaces:records});return 'Registered '+name;
  }
  if(!Object.hasOwn(records,name) || records[name].modelId!==modelId)throw Error('Register this Workspace for this window.');
  const target=records[name];
  const others=Object.values(records).filter(r=>r!==target && r.modelId===modelId);
  if(!others.length || witness===target.witness)throw Error('Start in the other registered Workspace.');
  const signature=list=>JSON.stringify(list.map(t=>[t.id,reciprocity.modelTab(t.id)]).sort((a,b)=>a[0]-b[0]));
  const before=signature(rows);
  const inactive=new Set(model.trees.filter(t=>others.some(o=>o.tree===t.id)).flatMap(t=>[...tabsInOrder([t])].map(n=>n.id)));
  await measure.start(action.helper?'park-helper':'park-manual');
  let driver;
  try{
    if(action.helper)driver=await bindDriver(windowId);
    if(driver)await driver.send('switchWorkspace',{workspaceName:name});
    await measure.step('switch-to-witness',async()=>{
      const end=Date.now()+60000;
      while(Date.now()<end){
        const [t]=await chrome.tabs.query({windowId,active:true});
        if(t && reciprocity.modelTab(t.id)===target.witness)return;
        await delay(100);
      }
      throw Error('Workspace switch was not verified.');
    });
    await reciprocity.run({type:'show-in-tree',tabId:target.witness});
    measure.point('usable_ms');
    if(driver)await driver.send('hibernateInactive');
    const discarded=await measure.step('verify-hibernate',async()=>{
      const end=Date.now()+10000;
      while(Date.now()<end){
        const list=await current();
        if(signature(list)!==before)throw Error('Workspace membership changed or became hidden.');
        const old=list.filter(t=>inactive.has(reciprocity.modelTab(t.id)));
        if(old.length===inactive.size && old.every(t=>t.discarded)){
          await delay(250);const confirmed=await current();
          if(signature(confirmed)===before && confirmed.filter(t=>inactive.has(reciprocity.modelTab(t.id)) && t.discarded).length===inactive.size)return old.length;
        }
        await delay(250);
      }
      throw Error('Hibernation could not be verified for each registered inactive row.');
    });
    await measure.finish('ok');return 'Workspace verified. Hibernated '+discarded+' tabs.';
  }catch(e){await measure.finish('unverified');throw e;}finally{driver?.close();}
}
