import { delay } from './native-adoption.js';
import { measure } from './experiment-timing.js';

export async function bindDriver(windowId) {
  if(!await chrome.permissions.contains({permissions:['nativeMessaging']}))throw Error('Enable the Windows helper in Restore experiments first.');
  if(typeof chrome.runtime.connectNative!=='function')throw Error('Native messaging is unavailable. Reload the extension after enabling the Windows helper permission, then try again.');
  const port=chrome.runtime.connectNative('org.arbora.change4'), requests=new Map();
  let disconnected;
  const fail=()=>{disconnected=chrome.runtime.lastError?.message || 'Windows helper disconnected.';for(const p of requests.values())p.reject(Error(disconnected));requests.clear();};
  port.onDisconnect.addListener(fail);
  port.onMessage.addListener(m=>{const p=requests.get(m.id);if(!p)return;requests.delete(m.id);for(const stage of m.stages??[])measure.sample('uia-'+stage.name,stage.durationMs);m.ok?p.resolve(m):p.reject(Error(m.resultCode));});
  const send=(action,fields={})=>measure.step('helper-'+action,()=>new Promise((resolve,reject)=>{
    if(disconnected)return reject(Error(disconnected));
    const id=crypto.randomUUID(),timeout=setTimeout(()=>{requests.delete(id);reject(Error('Windows helper timed out.'));},32000);
    requests.set(id,{resolve:v=>{clearTimeout(timeout);resolve(v);},reject:e=>{clearTimeout(timeout);reject(e);}});
    port.postMessage({v:1,id,action,...fields});
  }));
  const [before]=await chrome.tabs.query({active:true,windowId});
  let controller;
  try {
    const token=crypto.randomUUID();
    controller=await chrome.tabs.create({windowId,active:true,url:chrome.runtime.getURL('src/placeholder/controller.html#'+token)});
    const end=Date.now()+5000;
    while((await chrome.tabs.get(controller.id)).title!=='Arbora control '+token){if(Date.now()>end)throw Error('Controller title unavailable.');await delay(50);}
    await send('bind',{targetTitle:'Arbora control '+token});
  }catch(e){port.disconnect();throw e;}
  finally {
    if(before) await chrome.tabs.update(before.id,{active:true}).catch(()=>{});
    if(controller) await chrome.tabs.remove(controller.id).catch(()=>{});
  }
  return {send,close:()=>port.disconnect()};
}
