import { openSessionStore } from '../shared/session-store.js';

const clock = () => performance.timeOrigin + performance.now();
const key = 'change4ActiveTrace';
const csv = (rows, columns) => [columns, ...rows.map(row => columns.map(name => row[name] ?? ''))]
  .map(values => values.map(v => '"' + String(v).replaceAll('"','""') + '"').join(',')).join('\r\n');
let trace, timer, writes = Promise.resolve();
const columns = ['run_uuid','route_requested','route_actual','step','occurrence','start_ms','end_ms','duration_ms','status','count','reason','saved_row_id','active','discarded_at_check','observed_address'];
const comparison = ['fixture','profile','lazy_load','pinned_load','driver','eligible','unintended_background_commits','pending','discarded','real','run_uuid','route_requested','route_actual','status','started','expected','bound','file_read_ms','safety_copy_ms','create_ms','durable_ms','usable_ms','activation_ms','user_wait_ms','total_ms','max_queue','worst_panel_wait_ms','native_arrival_ms','native_observed_to_usable_ms','p95_panel_wait_ms','expected_minus_bound','parent_run','auto_save','build','browser','log_status','notes'];
let stepSequence=0;
comparison.push('failure_count','distinct_affected_saved_rows','failures_by_cause');
columns.push('panel_id','window_id','visibility','tab_title','tab_position');
comparison.push('placeholders_confirmed','placeholders_confirmed_late','placeholders_unconfirmed');
const persist = op => { writes = writes.catch(()=>{}).then(op); return writes; };
function checkpoint() {
  if (!trace) return;
  const copy = structuredClone(trace);
  return persist(() => chrome.storage.session.set({[key]:copy}));
}
export const measure = {
  async start(route, id = crypto.randomUUID(), start = clock()) {
    if (trace) throw Error('Another Change 4 measurement is running.');
    trace = {run_uuid:id, route_requested:route, route_actual:route, started:new Date(start).toISOString(), start, rows:[], max_queue:0};
    const config=(await chrome.storage.local.get('change4Series')).change4Series??{};
    for(const k of ['fixture','profile','lazy_load','pinned_load'])trace[k]=config[k];
    trace.driver=route.includes('helper')?'helper':route.includes('manual')?'manual':'extension';
    trace.eligible=true;stepSequence=0;
    await checkpoint();
    timer = setInterval(() => void checkpoint(), 1000);
    return id;
  },
  get id() {return trace?.run_uuid;},
  event(step, details, at = clock()) {
    if (!trace) return;
    const elapsed = Math.round(at - trace.start);
    trace.rows.push({step, occurrence: ++stepSequence, start_ms: elapsed, end_ms: elapsed,
      duration_ms: 0, status: 'ok', ...details});
  },
  failure(step, reason, { savedRow, active, discarded, address, title, tabIndex, windowId, count = 1 } = {}) {
    if (!trace) return;
    const elapsed = Math.round(clock() - trace.start);
    trace.rows.push({step, occurrence: ++stepSequence, start_ms: elapsed, end_ms: elapsed,
      duration_ms: 0, status: 'failure', count, reason, saved_row_id: savedRow,
      active, discarded_at_check: discarded, observed_address: address,
      tab_title: title, tab_position: tabIndex, window_id: windowId});
  },
  sample(step,ms,count) {
    if(!trace || !Number.isFinite(ms))return;
    const end=clock()-trace.start;
    trace.rows.push({step,occurrence:++stepSequence,start_ms:Math.round(end-ms),end_ms:Math.round(end),duration_ms:Math.round(ms),status:'ok',count});
  },
  value(name){return trace?.[name];},
  has(name){return trace?.[name]!==undefined;},
  field(name,value) { if(trace) trace[name]=value; },
  maximum(name,value) {if(trace) trace[name]=Math.max(trace[name]??0,value);},
  elapsed() {return trace ? clock()-trace.start : undefined;},
  point(name, at=clock()) {if(trace) trace[name]??=Math.round(at-trace.start);},
  async step(name, work, count, field) {
    const t=trace;
    if (!t) return work();
    const occurrence=++stepSequence;
    const start=clock(); let status='ok';
    try {return await work();} catch(e) {status='failed';throw e;}
    finally {
      const end=clock();
      t.rows.push({step:name,occurrence,start_ms:Math.round(start-t.start),end_ms:Math.round(end-t.start),duration_ms:Math.round(end-start),status,count});
      if(field) t[field]=Math.round(end-start);
    }
  },
  async finish(status, notes='') {
    if (!trace) return;
    const t=trace; trace=null;clearInterval(timer);
    t.status=status;t.notes=notes;
    const failures = t.rows.filter(row => row.status === 'failure');
    const byCause = {};
    for (const {reason, count} of failures) byCause[reason] = (byCause[reason] ?? 0) + count;
    t.failure_count = failures.reduce((sum, row) => sum + row.count, 0);
    t.distinct_affected_saved_rows = new Set(failures.map(row => row.saved_row_id).filter(Boolean)).size;
    t.failures_by_cause = JSON.stringify(byCause);
    if (t.rows.some(row => row.step === 'verify-local-commits')) {
      t.placeholders_confirmed_late = t.rows.filter(row => row.step === 'placeholder-confirmed-late').length;
      t.placeholders_confirmed = t.rows.filter(row => row.step === 'placeholder-confirmed').length + t.placeholders_confirmed_late;
      t.placeholders_unconfirmed = failures.filter(row => row.step === 'verify-local-commits').length;
    }
    t.build='0.7.5-change-4';t.browser=globalThis.navigator?.userAgent;
    if(t.expected!==undefined && t.bound!==undefined)t.expected_minus_bound=t.expected-t.bound;
    if(t.usable_ms!==undefined && t.native_arrival_ms!==undefined)t.native_observed_to_usable_ms=t.usable_ms-t.native_arrival_ms;
    const waits=t.rows.filter(r=>r.step==='panel-wait').map(r=>r.duration_ms).sort((a,b)=>a-b);
    if(waits.length)t.p95_panel_wait_ms=waits[Math.ceil(waits.length*.95)-1];t.total_ms=Math.round(clock()-t.start);
    return persist(async()=>{
      const saved=(await chrome.storage.local.get('change4Comparisons')).change4Comparisons??{};
      const {rows,start,...summary}=t;
      saved[t.run_uuid]=summary;
      await chrome.storage.local.set({change4Comparisons:saved,['change4Steps.'+t.run_uuid]:rows});
      await chrome.storage.session.remove(key);
      try {
        await exportTimingRun(t.run_uuid);
        await chrome.storage.session.remove('change4ExportIssue');
      } catch(error) {
        saved[t.run_uuid].log_status='export-pending';
        await chrome.storage.local.set({change4Comparisons:saved});
        await chrome.storage.session.set({change4ExportIssue:{run:t.run_uuid,text:'Timing data retained. CSV export failed: '+error.message}});
      }
    });
  },
};
export async function exportTimingRun(id,open=openSessionStore){
      const saved=(await chrome.storage.local.get('change4Comparisons')).change4Comparisons??{};
      const summary=saved[id];if(!summary)throw Error('Timing run unavailable.');summary.log_status='exported';
      const rowKey='change4Steps.'+id,rows=(await chrome.storage.local.get(rowKey))[rowKey]??[];
      const store=await open();
      try {
        const {directory}=await store.configuration();
        if(!directory) throw Error('Choose a session folder to export timings.');
        const folder=await directory.getDirectoryHandle('arbora-debug',{create:true});
        for(const [name,body] of [['change4_'+id+'_steps.csv',csv(rows.map(row=>({...summary,...row})),columns)],['change4_compare.csv',csv(Object.values(saved),comparison)]]) {
          const writer=await (await folder.getFileHandle(name,{create:true})).createWritable();
          await writer.write(body);await writer.close();
        }
        await chrome.storage.local.set({change4Comparisons:saved});
      } finally {store.close();}
}
export async function recoverTrace() {
  const previous=(await chrome.storage.session.get(key))[key];
  if(previous && !trace) {trace=previous;await measure.finish('interrupted','worker restarted');}
}
