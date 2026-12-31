// Identical in both packages. No persistent polling or access to tab content.
(() => {
  'use strict';
  const api = globalThis.chrome;
  const key = 'arboraAdaptiveV1';
  const defaults = {enabled: true, pause: 5, slow: 10, medium: 15, fast: 25, cpuSlow: 80, cpuPause: 95};
  const valid = x => Number.isInteger(x) && x > 0 && x < 100;
  function settings(raw) {
    const s = {...defaults, ...raw};
    const limits = [s.pause, s.slow, s.medium, s.fast];
    if (!limits.every((v,i) => valid(v) && (!i || v > limits[i-1])) ||
        !valid(s.cpuSlow) || !valid(s.cpuPause) || s.cpuPause <= s.cpuSlow) return null;
    return s;
  }
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
  async function read(area) {
    let timer;
    try {
      return await Promise.race([area?.getInfo(), new Promise(resolve => { timer = setTimeout(resolve, 1200); })]);
    } catch { return undefined; }
    finally { clearTimeout(timer); }
  }
  function usage(before, after) {
    if (!before?.length || before.length !== after?.length) return null;
    let total = 0, idle = 0;
    for (let i=0; i<before.length; i++) {
      const t = after[i]?.total - before[i]?.total;
      const d = after[i]?.idle - before[i]?.idle;
      if (!Number.isFinite(t+d) || t < d || d < 0) return null;
      total += t;
      idle += d;
    }
    return total ? 100 * (total-idle) / total : null;
  }
  function sampler(system = api?.system) {
    let last;
    return async () => {
      const [ram, cpu] = await Promise.all([read(system?.memory), read(system?.cpu)]);
      const counters = cpu?.processors?.map(p => p.usage);
      const info = {cpu: usage(last, counters), cores: cpu?.numOfProcessors};
      last = counters;
      const {capacity, availableCapacity: available} = ram || {};
      if (Number.isFinite(capacity) && capacity > 0 && Number.isFinite(available) && available >= 0 && available <= capacity)
        Object.assign(info, {capacity, available, free: 100 * available / capacity});
      return info;
    };
  }
  function policy({free,cpu}, s, android) {
    const waits = android ? [300,750,1500,3000] : [100,250,500,1000];
    if (Number.isFinite(free) && free < s.pause) return {hold:true, reason:'Low available RAM'};
    if (!android && cpu > s.cpuPause) return {hold:true, reason:'High CPU'};
    const tier = !Number.isFinite(free) ? 2 : free < s.slow ? 3 : free < s.medium ? 2 : free <= s.fast ? 1 : 0;
    if (!android && cpu > s.cpuSlow) return {delay:Math.max(500,waits[tier]), reason:'Busy CPU'};
    return {delay:waits[tier], reason:!Number.isFinite(free) ? 'RAM unavailable' : tier ? 'Reduced available RAM' : 'Normal'};
  }
  const runs = new Map();
  const channel = api?.runtime?.id && typeof BroadcastChannel === 'function' ?
    new BroadcastChannel('arbora-loading-v1') : null;
  const views = new Map();
  function send(msg) {
    receive(msg);
    channel?.postMessage(msg);
  }
  function receive(msg) {
    if (msg.action === 'query') {
      for (const run of runs.values()) run.paint();
    } else if (msg.action === 'show') {
      views.set(msg.id,msg);
      draw();
    } else if (msg.action === 'end') {
      views.delete(msg.id);
      draw();
    } else runs.get(msg.id)?.control(msg.action);
  }
  if (channel) channel.onmessage = ({data}) => receive(data);
  async function create(label,total,android=false,log=()=>{},cancel=()=>{},binding=false) {
    let config;
    try { config = settings((await api.storage.local.get(key))[key]); } catch {}
    config ||= defaults;
    const id = crypto.randomUUID();
    const sample = sampler();
    let done=0, paused=false, stopped=false, previous='', lastStart=0, state='Checking resources';
    let lastRecord=0, override=false;
    const loading = new Set();
    // Retain a baseline long enough for OS counters to advance.
    let latest, sampledAt=0;
    async function measure() {
      if (!latest || Date.now()-sampledAt>=200) {
        latest=await sample();
        sampledAt=Date.now();
      }
      return latest;
    }
    const paint = () => send({action:'show',id,label,total,done,paused,stopped,state,binding});
    function record(event,info) {
      const data = {label, done, total, state, ...info};
      lastRecord=Date.now();
      log('resource-'+event,data);
      if (android) globalThis.ArboraDebug?.log('resource-'+event,data);
      else console.debug('[Arbora resources]',event,data);
    }
    function control(action) {
      if (binding && action==='cancel') return;
      if (action==='continue' && binding) override=true;
      if (action === 'cancel') { stopped=true; cancel(); }
      if (action === 'pause' || action === 'resume') paused=action==='pause';
      previous=paused?'Paused manually':'';
      sampledAt=0;
      state = stopped ? 'Stopping' : paused ? 'Paused manually' : 'Rechecking resources';
      record(action);
      paint();
    }
    runs.set(id,{paint,control});
    paint();
    record('start',await measure());
    if (!android && config.enabled && latest.cores) await sleep(210);
    async function before(obsolete=()=>false) {
      while (!stopped && !obsolete()) {
        if (paused) {
          // Calls also keep a paused MV3 worker alive while the controls are visible.
          if (Date.now()-sampledAt>=5000) await measure();
          await sleep(150);
          continue;
        }
        const info=await measure();
        if (stopped || paused) continue;
        const rule=config.enabled ? policy(info,config,android) : {delay:0,reason:'Adaptive delays off'};
        if (override && rule.hold) {
          rule.hold=false;
          rule.reason='Manual continuation';
          rule.delay=1000;
        }
        if (loading.size >= (android ? 1 : 3)) {
          await Promise.all([...loading].map(async tabId=>{
            try {
              const tab = await api.tabs.get(tabId);
              if (tab.status !== 'loading' || tab.discarded) loading.delete(tabId);
            } catch { loading.delete(tabId); }
          }));
        }
        if (stopped || paused) continue;
        const full = loading.size >= (android ? 1 : 3) && !(override && binding);
        state = rule.hold ? 'Paused · '+rule.reason : full ? 'Waiting for pages' : rule.reason+' · '+rule.delay+' ms';
        if (state!==previous || Date.now()-lastRecord>=5000) {
          record(previous.startsWith('Paused') && !rule.hold ? 'resume' : 'sample',info);
          previous=state;
          paint();
        }
        const remaining=lastStart+rule.delay-Date.now();
        if (!rule.hold && !full && remaining<=0) {
          lastStart=Date.now();
          override=false;
          return !obsolete();
        }
        await sleep(rule.hold ? 1000 : full ? 400 : Math.min(remaining,250));
      }
      return false;
    }
    return {before,control,get stopped(){return stopped;},
      enabled:config.enabled, advance(tabId,count=1) {
        if (Number.isInteger(tabId)) loading.add(tabId);
        if (android) sampledAt=0;
        done+=count;
        paint();
      },
      async finish() {
        runs.delete(id);
        send({action:'end',id});
        record(stopped?'cancelled':'end',await sample());
      }
    };
  }
  globalThis.ArboraResources = {sampler,usage,policy,settings,defaults,create};
  function draw() {
    if (typeof document==='undefined') return;
    for (const box of document.querySelectorAll('[data-resource-progress]')) {
      box.hidden=!views.size;
      box.replaceChildren();
      for (const v of views.values()) {
        const line=document.createElement('div');
        line.textContent=v.label+' '+v.done+'/'+v.total+' · '+v.state;
        if (v.binding) line.textContent+=' · Preparing saved tabs. Cancellation is unavailable during this step.';
        const bar=document.createElement('progress');
        bar.max=Math.max(v.total,v.done,1);
        bar.value=v.done;
        bar.style.width='100%';
        bar.setAttribute('aria-label',v.label);
        box.append(line,bar);
        const actions=[v.paused?'resume':'pause'];
        if (!v.binding) actions.push('cancel');
        else if (v.state.startsWith('Paused ·') || v.state==='Waiting for pages') actions.push('continue');
        for (const action of actions) {
          const button=document.createElement('button');
          button.type='button';
          button.textContent=action[0].toUpperCase()+action.slice(1);
          button.disabled=v.stopped;
          button.onclick=()=>send({action,id:v.id});
          box.append(button);
        }
      }
    }
  }
  if (typeof document==='undefined') return;
  addEventListener('pagehide',()=>{
    for (const id of runs.keys()) channel?.postMessage({action:'end',id});
  });
  channel?.postMessage({action:'query'});
  const card=document.querySelector('[data-resources]');
  if (!card) return;
  const android=card.dataset.resources==='android';
  const metrics=document.createElement('div');
  const title=document.createElement('strong');
  title.textContent='System resources';
  card.append(title,metrics);
  const gib=n=>(n/1073741824).toFixed(2)+' GiB';
  function render({capacity,available,free,cpu,cores}) {
    metrics.replaceChildren();
    function line(text,percent) {
      const row=document.createElement('div');
      row.textContent=text;
      metrics.append(row);
      if (Number.isFinite(percent)) {
        const bar=document.createElement('progress');
        bar.max=100; bar.value=percent;
        bar.setAttribute('aria-label',text);
        bar.style.width='100%';
        bar.style.accentColor=percent>=95?'#c33c42':percent>=80?'#cc850e':'#199975';
        metrics.append(bar);
      }
    }
    if (capacity) {
      line('RAM used '+gib(capacity-available)+' / '+gib(capacity)+' ('+(100-free).toFixed(1)+'%)',100-free);
      line('Available '+gib(available)+' ('+free.toFixed(1)+'%)');
    }
    if (cores) line(cores+' logical processors');
    if (cpu!==null) line('CPU '+cpu.toFixed(1)+'%',cpu);
    const heap=performance.memory?.usedJSHeapSize;
    if (Number.isFinite(heap)) line('This page’s JS heap (estimate) '+(heap/1048576).toFixed(1)+' MiB');
    if (!capacity && !cores) line('Device readings unavailable');
  }
  let timer, generation=0, active=false;
  function refresh() {
    const visible=!document.hidden && card.getClientRects().length>0;
    if (active===visible) return;
    active=visible;
    clearTimeout(timer);
    const token=++generation;
    if (!visible) return;
    const sample=sampler();
    async function tick() {
      const data=await sample();
      if (token!==generation) return;
      render(data);
      timer=setTimeout(tick,2000);
    }
    void tick();
  }
  document.addEventListener('visibilitychange',refresh);
  const observer=new MutationObserver(refresh);
  for(let node=card;node;node=node.parentElement) observer.observe(node,{attributes:true,attributeFilter:['class','hidden','style']});
  refresh();
  async function controls() {
    const current=settings((await api.storage.local.get(key))[key]) || defaults;
    const details=document.createElement('details');
    const summary=document.createElement('summary');
    summary.textContent='Adaptive tab opening';
    details.append(summary);
    const fields={};
    const labels={enabled:'Enable adaptive delays',pause:'Pause below',slow:'Very slow below',medium:'Slow below',fast:'Full speed above',
      cpuSlow:'Slow above CPU',cpuPause:'Pause above CPU'};
    for (const [name,label] of Object.entries(labels)) {
      if (android && name.startsWith('cpu')) continue;
      const row=document.createElement('label');
      row.style.display='block';
      const input=fields[name]=document.createElement('input');
      input.type=name==='enabled'?'checkbox':'number';
      input.setAttribute('aria-label',label);
      if (name==='enabled') {input.checked=current.enabled;row.append(input,' '+label);}
      else {
        input.min=1;input.max=99;input.value=current[name];input.style.width='5em';
        row.append(label+' ',input,name.startsWith('cpu')?'%':'% free RAM');
      }
      details.append(row);
    }
    const save=document.createElement('button'), status=document.createElement('span');
    save.type='button';save.textContent='Save';
    status.setAttribute('role','status');
    save.onclick=async()=>{
      const next={};
      for (const [k,v] of Object.entries(fields)) next[k]=k==='enabled'?v.checked:v.valueAsNumber;
      if (!settings(next)) {status.textContent=' Use increasing whole percentages from 1 to 99 for each group.';return;}
      try {await api.storage.local.set({[key]:next});status.textContent=' Saved for the next operation.';}
      catch {status.textContent=' Could not save.';}
    };
    details.append(save,status);
    card.append(details);
  }
  void controls().catch(()=>{});
  if (!android && api.storage.session) {
    const history=document.createElement('details');
    const heading=document.createElement('summary'), text=document.createElement('pre');
    heading.textContent='Recent tab opening activity';
    text.style.cssText='white-space:pre-wrap;overflow-wrap:anywhere;max-height:14em;overflow:auto';
    history.append(heading,text);
    card.append(history);
    const show=rows=>{text.textContent=(rows||[]).join('\n') || 'No activity this session.';};
    api.storage.session.get('resourceActivity').then(data=>show(data.resourceActivity)).catch(()=>{});
    api.storage.onChanged.addListener((changes,area)=>{
      if (area==='session' && changes.resourceActivity) show(changes.resourceActivity.newValue);
    });
  }
})();
