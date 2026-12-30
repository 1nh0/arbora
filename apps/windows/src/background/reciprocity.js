import { encodeBase64 } from '../shared/session-crypto.js';
import { isPanelTab, readNativeWindows } from './native-tab-filter.js';
import { measure } from './experiment-timing.js';
import { placementInventory, checkRestartPlacement } from './restart-placement.js';
import { activateTab, createFolder, createTab, createWindow, FOLDER_DEPTH_ERROR, MAX_FOLDER_DEPTH, seedLastActive, windowTitles } from '../shared/live-model.js';
import { applySessionImport, planSessionImport, sessionPlanToken, workspaceIconIds } from './vivaldi-session-import.js';
import { closedGroupKeys, closedSources, countClosedItems, countTabs } from '../shared/closed-history.js';
import { needsConfirmation, normalizePreferences, normalizeViewVisibility } from '../shared/settings-preferences.js';
import { duplicateKey } from '../shared/tab-views.js';
import { closedSessions } from './closed-sessions.js';
import { browserTabsInOrder, browserTabUrl, matchTabs, matchWindows } from './restart-matching.js';
import { restoreClosedItems, restoreClosedWindow } from './restore-closed.js';
import { closeFolder, closeTab, closeWindow, findInWindows, findNode, removeTab, tabsInOrder } from './tree-operations.js';
import { applyMove, findItem, folderContents, moveSources, planClosedDrop, planMove } from '../shared/tree-actions.js';
import { openPrivateWindow } from '../shared/private-window.js';
import { timing } from './timing.js';
import { demandIdentity, canWaitAsPending, PLACEHOLDER_PATH, pendingUrl, placeholderUrl, readPendingUrl, readPlaceholderUrl } from '../shared/placeholder.js';

import '../../resources.js';

const BINDINGS = 'reciprocityBindings';
const STARTUP_QUIET_MS = 2000;
const STARTUP_MAX_WAIT_MS = 20000;
const WINDOW_CLOSE_DELAY_MS = 250;
const DISCARD_ATTEMPTS = 3;
const DISCARD_RETRY_DELAY_MS = 300;
// NS5: a Replace loads this many background tabs at a time, and waits this long for each page to be
// recorded before leaving the tab loaded. A tab still empty after hibernating is reloaded this many times.
const LOAD_BATCH = 10;
const COMMIT_WAIT_MS = 30000;
const RECORD_ATTEMPTS = 2;
// NS5 (session change 2): saved web pages first open as pending tabs (Arbora's placeholder page, no network),
// this many created at a time, without waiting for them. Then they are registered in the background: each loads
// its page, is hibernated as soon as Vivaldi records it, and the next one starts. REGISTER sets how many
// pages load at once: it starts at `start` and moves between `min` and `max` with how fast pages answer
// (an answer within `fastMs` adds one, one slower than `slowMs` or none at all takes one away).
// For a fixed number, set start = min = max.
const PENDING_BATCH = 20;
const REGISTER = { start: 5, min: 3, max: 15, fastMs: 1500, slowMs: 5000 };
// A pending tab that fails to register this many times is left for the next run (a new session or restart).
const REGISTER_ATTEMPTS = 2;
const REGISTER_PAUSE_MS = 200;
// How long registering waits for a page to answer before taking the tab back to its pending page.
const REGISTER_WAIT_MS = 10000;
// A detached tab that never re-attaches must not keep its window open forever (CL2, MW5).
const WINDOW_CLOSE_MAX_WAIT_MS = 5000;
const NO_WINDOW = -1; // chrome.windows.WINDOW_ID_NONE
const NORMAL_WINDOWS = { windowTypes: ['normal'] };
const normal = (window) => window?.type === 'normal' && !window.incognito;
// A hibernated tab holds its page when it still reports a real address.
const holdsPage = (current, url) => Boolean(current) && (current !== 'about:blank' || url === 'about:blank');

// Run `run` over `items`, at most `size` (LOAD_BATCH) at a time.
async function inBatches(items, run, size = LOAD_BATCH) {
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(size, items.length) }, async () => {
    while (next < items.length) await run(items[next++]);
  }));
}

// Run `run` over `items` keeping a steady number in progress: a new one starts as soon as one finishes.
// `run` resolves with how long the page took to answer (ms), or null when it didn't; the number in
// progress follows REGISTER (see above).
function inRhythm(items, run, rhythm = REGISTER, onTarget = () => {}) {
  let next = 0;
  let running = 0;
  let target = rhythm.start;
  onTarget(target);
  return new Promise((resolve) => {
    function fill() {
      while (running < target && next < items.length) {
        running++;
        void run(items[next++], { inFlight: running, target }).catch(() => null).then((answered) => {
          running--;
          const before = target;
          if (answered === undefined) { /* skipped: no change */ } else if (answered === null || answered > rhythm.slowMs) {
            target = Math.max(rhythm.min, target - 1);
          } else if (answered < rhythm.fastMs) target = Math.min(rhythm.max, target + 1);
          if (target !== before) onTarget(target);
          fill();
        });
      }
      if (!running && next >= items.length) resolve();
    }
    fill();
  });
}

// Session change 2: let websites take turns, so many tabs don't wait on one server.
function takeTurns(nodes) {
  const byHost = new Map();
  for (const node of nodes) {
    const host = URL.canParse(node.url) ? new URL(node.url).host : '';
    if (!byHost.has(host)) byHost.set(host, []);
    byHost.get(host).push(node);
  }
  const queues = [...byHost.values()];
  const turns = [];
  for (let round = 0; turns.length < nodes.length; round++) {
    for (const queue of queues) if (round < queue.length) turns.push(queue[round]);
  }
  return turns;
}

const reportError = () => console.error('Arbora could not sync a browser change.');

function canOpenSyncedUrl(url, ownHost) {
  if (typeof url !== 'string' || !URL.canParse(url)) return false;
  const parsed = new URL(url);
  if (['http:', 'https:', 'file:', 'ftp:'].includes(parsed.protocol)) return true;
  // Another install's extension page can't be opened here; this install's own pages can.
  if (parsed.protocol === 'chrome-extension:') return Boolean(ownHost) && parsed.host === ownHost;
  if (parsed.protocol === 'data:') return parsed.pathname.includes(',');
  return parsed.protocol === 'about:' && parsed.pathname === 'blank';
}

// --D-- TF7 / LT17: Vivaldi can expose panel WebContents as tabs inside a normal window.
// Use the panel ID in browser metadata or the absence of a tab-strip index, independent of URL.


export function startReciprocity(browser, liveState, {
  publish = () => {}, onError = reportError, startupQuietMs = STARTUP_QUIET_MS,
  startupMaxWaitMs = STARTUP_MAX_WAIT_MS, beforeStartupMatch = () => {}, incognito = false,
} = {}) {
  const tracksTab = (tab) => tab && Boolean(tab.incognito) === incognito && !isPanelTab(tab);
  const tracksWindow = (window) => window?.type === 'normal' && Boolean(window.incognito) === incognito;
  // Debug timing log (measurement build, timing.js): normal windows only.
  const T = incognito ? { mark() {}, start() {}, end() {}, active: () => false, placeholderCreated() {}, count() {}, add() {}, max() {}, elapsed: () => 0 } : timing;
  if (!incognito) timing.attach(browser);

  // A replacement must finish binding its placeholders before it can be
  // cancelled safely. Pace actual page requests, including pending registration.
  let logTail = Promise.resolve();
  function recordResources(event, data) {
    T.mark(event, data);
    if (!browser.storage?.session) return;
    const {label,done,total,state,free,cpu} = data;
    const line = [new Date().toISOString(), label, done+'/'+total, event, state,
      Number.isFinite(free) ? free.toFixed(1)+'% RAM free' : '',
      Number.isFinite(cpu) ? cpu.toFixed(1)+'% CPU' : ''].filter(Boolean).join(' · ');
    logTail = logTail.then(async () => {
      const {resourceActivity = []} = await browser.storage.session.get('resourceActivity');
      await browser.storage.session.set({resourceActivity:[...resourceActivity.slice(-99),line]});
    }).catch(()=>{});
  }

  async function pacing(label, count, binding=false) {
    if (count < 2 || incognito || !browser.runtime?.id) return null;
    return globalThis.ArboraResources.create(label, count, false, recordResources, undefined, binding);
  }

  // After old windows have closed, dropping queued rows would lose saved state.
  // Keep binding cancellable only before replacement starts. Group local
  // placeholders, but pace direct navigations individually.
  async function bindRows(jobs, open, local) {
    const pace = await pacing('Preparing session', jobs.length, true);
    try {
      if (!pace?.enabled) return await inBatches(jobs, open, PENDING_BATCH);
      for (let i=0; i<jobs.length;) {
        await pace.before();
        let end=i+1;
        if (local(jobs[i])) {
          while (end<jobs.length && end-i<8 && local(jobs[end])) end++;
        }
        if (local(jobs[i])) {
          await inBatches(jobs.slice(i,end),open,3);
          pace.advance(undefined,end-i);
        } else {
          const tab = await open(jobs[i]);
          pace.advance(tab?.id);
        }
        i=end;
      }
    } finally {
      await pace?.finish();
    }
  }

  async function openSeries(label, items, open, obsolete = () => false) {
    const pace = await pacing(label, items.length);
    try {
      for (const item of items) {
        if (obsolete() || (pace && !await pace.before(obsolete))) return false;
        const tab = await open(item);
        pace?.advance(tab?.id);
      }
      return true;
    } finally {
      await pace?.finish();
    }
  }
  // v0.2 timing: operations waiting in the queue below (sampled each second).
  let queueLength = 0;
  let waking = false;
  let opening = false;
  let directActivation = Promise.resolve();

  function dispatch(command) {
    if (command.type === 'wake-tabs') return wakeTabs(command);
    // Tree imports must bind a complete set of native IDs in one transaction.
    // The activate command only calls browser APIs. The onActivated listener
    // still serializes the model update and checks which tab remains active.
    if (opening && command.type === 'activate' && !command.probe) {
      const result = directActivation.then(() => run(command));
      directActivation = result.catch(() => {});
      return result;
    }
    return enqueue(async () => {
      if (!['open-synced-tabs', 'open-synced-items', 'open-trees-window', 'restore-closed'].includes(command.type)) {
        return run(command);
      }
      opening = true;
      try { return await run(command); }
      finally {
        opening = false;
        await directActivation;
      }
    }, false);
  }
  let activationProbe, experimentReplacing=false, restoreGeneration=0;
  const observedDemand=new Map();
  const selectedDemand=new Set();
  if(!incognito){
    browser.tabs.onActivated.addListener(({tabId})=>{if(observedDemand.has(tabId))selectedDemand.add(tabId);});
    browser.webNavigation?.onCommitted.addListener(({tabId,frameId,url})=>{
      if(frameId!==0 || observedDemand.get(tabId)!==measure.id || !measure.id || !/^https?:/.test(url))return;
      if(!selectedDemand.has(tabId))measure.field("unintended_background_commits",(measure.value("unintended_background_commits")??0)+1);
      observedDemand.delete(tabId);selectedDemand.delete(tabId);
    });
  }
  let lastPublished, publishedRun, publishedProbe, readyBulkWindows=0;
  const deliver = publish;
  publish = (get, reveal) => {
    if ((experimentReplacing) && lastPublished) { deliver(()=>({...lastPublished,restoring:true}),reveal); return; }
    lastPublished = {...get(), experimentRun:publishedRun, experimentProbe:publishedProbe};
    deliver(() => lastPublished, reveal);
  };
  if (!incognito) timing.setQueueProbe(() => queueLength);
  const since = (started) => Math.round((performance.now() - started) * 10) / 10;
  const matchOptions = { bindingsOnly: incognito };
  // Native IDs are valid across worker wakeups within one browser session only.
  const windows = new Map();
  const tabs = new Map();
  const detached = new Set();
  const arriving = new Set();
  const commitsBeforeCreation = new Map();
  const activations = new Map();
  const closing = new Set();
  // YO8: a synced tab Arbora can't open here opens as this install's placeholder page instead.
  const placeholderBase = browser.runtime?.getURL?.(PLACEHOLDER_PATH);
  const ownHost = placeholderBase && URL.canParse(placeholderBase) ? new URL(placeholderBase).host : '';
  function syncedTarget(source) {
    const url = source?.url;
    if (canOpenSyncedUrl(url, ownHost)) return url;
    if (!placeholderBase) return null;
    return placeholderUrl(placeholderBase, source?.title ?? '', typeof url === 'string' ? url : '');
  }
  // NS5 (session change 2): the address a saved tab opens at first: its pending placeholder page for a web
  // address, otherwise the address itself (internal and file pages load as before).
  function firstAddress(url, title, identity) {
    return placeholderBase && canWaitAsPending(url) ? pendingUrl(placeholderBase, title ?? '', url, identity) : url;
  }
  // Background registration of pending tabs: one run at a time; Arbora tab ID → failed attempts.
  const registration = { running: false, failed: new Map() };
  const emptiedByMove = new Set();
  const closingFolderSessions = new Map();
  const sessions = incognito ? null : closedSessions(browser);
  const discardedRestores = new Set();
  // Native tabs a session Replace or a synced open made itself and binds to their rows. Their queued
  // onCreated must not add a second row (and the later onReplaced from the discard then finds no binding
  // to move away from the right row).
  const sessionOpened = new Set();
  const replacementBridges = new Set();
  let restoring = false;
  let closeTimer;
  // Per closing window: when it started closing, for the bounded re-attach wait.
  const closeStarted = new Map();
  let state;
  // CS3: the browser window that has focus (native ID, this browser session only, never persisted).
  // When no Vivaldi window has focus the last focused one is kept.
  let focused;
  // Windows that had focus, oldest first; used to fall back when the focused window closes.
  const focusOrder = [];
  function setFocused(nativeId) {
    focused = nativeId;
    const at = focusOrder.indexOf(nativeId);
    if (at >= 0) focusOrder.splice(at, 1);
    focusOrder.push(nativeId);
  }
  // Only the Settings e2e fixture pauses this (it shows a seeded model that has no browser windows).
  let paused = false;
  let startupEvents = [];
  let startupRestoring = false;
  let startupLastSavedAt;
  let startupPlacement;
  let deferredStartup = false;
  let startupRevision = 0;
  let lastStartupCreation = performance.now();
  const initialState = loadStartup();
  let tail = initialize();
  // A failed start rejects every queued operation with the same error, reported once (not with undefined state).
  let startFailure;
  tail = tail.catch((error) => {
    startFailure = error ?? new Error('Arbora could not read its live state.');
    onError(startFailure);
  });

  // The one queue for every change to the live state. Browser events report their failures here;
  // a panel or Settings request returns its own failure to the caller.
  function enqueue(operation, report = true) {
    queueLength++;
    measure.maximum("max_queue", queueLength);
    T.add('queued');
    const enqueued=performance.now(), traceId=measure.id;
    const result = tail.then(() => {
      if(traceId && traceId===measure.id)measure.sample("queue-wait",performance.now()-enqueued);
      if (startFailure) throw startFailure;
      return operation();
    });
    void result.catch(() => {}).finally(() => { queueLength--; });
    // The start failure is already reported; do not report it again for each queued operation.
    tail = report ? result.catch((error) => { if (error !== startFailure) onError(error); }) : result.catch(() => {});
    return result;
  }

  // During a browser restart the final populated snapshot accounts for these events. Replaying
  // intermediate activations or page updates would expand saved folders or restore old URLs.
  function collectEvent(created = false) {
    if (paused) return true;
    if (deferredStartup) {
      if (created) void enqueue(resumeStartupRestore);
      return true;
    }
    if (!startupRestoring) return false;
    startupRevision++;
    if (created) lastStartupCreation = performance.now();
    return true;
  }

  function queueBrowserEvent(operation) {
    if (startupEvents) startupEvents.push(operation);
    else void enqueue(operation);
  }

  function listen(event, operation, created = () => false) {
    event.addListener((...args) => {
      if (!collectEvent(created(...args))) queueBrowserEvent(() => operation(...args));
    });
  }

  // A native restore can create a window that disappears as soon as its tab moves to the drop target.
  listen(browser.windows.onCreated, ({ id }) => ensureWindowBinding(id), tracksWindow);
  listen(browser.windows.onRemoved, queueWindowClose);
  browser.windows.onFocusChanged?.addListener((nativeId) => {
    if (collectEvent()) return;
    queueBrowserEvent(async () => {
      // The browser can report the focus of a new window before its creation event.
      if (nativeId === NO_WINDOW || !await ensureWindowBinding(nativeId) || focused === nativeId) return;
      setFocused(nativeId);
      publish(snapshot);
    });
  });
  browser.tabs.onCreated.addListener((tab) => {
    if (!tracksTab(tab) || collectEvent(true)) return;
    arriving.add(tab.id);
    // Begin the lookup at event time, before the queue can delay it past a native close.
    const inTabBar = restoring ? null : tabBarContains(tab);
    queueBrowserEvent(() => {
      arriving.delete(tab.id);
      const external = commitsBeforeCreation.get(tab.id);
      commitsBeforeCreation.delete(tab.id);
      if (discardedRestores.has(tab.id)) return;
      if (sessionOpened.delete(tab.id)) return;
      return addTab(tab, { external, awaitingFirstCommit: tab.openerTabId === undefined && external === undefined }, inTabBar ?? tabBarContains(tab));
    });
  });
  let genericFolderFavicon;
  const appearanceChanges=new Map();
  let appearanceTimer;
  function drainAppearance(){
    clearTimeout(appearanceTimer);appearanceTimer=undefined;
    const pending=[...appearanceChanges];appearanceChanges.clear();
    if(!pending.length)return;
    queueBrowserEvent(()=>{
      let changed=false;
      for(const [id,{binding,updates}] of pending){
        if(binding!==tabs.get(id))continue;
        if(updates.favIconUrl!==undefined) {
          binding.favIconUrl=updates.favIconUrl;
          if (!incognito) void updateFollowingFolder(id);
        }
        if(updates.discarded!==undefined)binding.discarded=updates.discarded;
        changed=true;
      }
      if(changed)publish(snapshot);
    });
  }
  browser.tabs.onUpdated.addListener((id, updates, tab) => {
    if(!startupEvents && !startupRestoring && !restoring && tabs.has(id) && tab && tracksTab(tab) && updates.title===undefined && updates.url===undefined &&
      updates.status !== 'complete' && (updates.discarded!==undefined || updates.favIconUrl!==undefined)){
      const binding=tabs.get(id);
      appearanceChanges.set(id,{binding,updates:{...appearanceChanges.get(id)?.updates,...updates}});
      appearanceTimer??=setTimeout(drainAppearance,16);
      return;
    }
    if(appearanceChanges.has(id))drainAppearance();
    if (!['url','title','favIconUrl','discarded'].some(key => key in updates) &&
        (incognito || updates.status !== 'complete') && !(tab && isPanelTab(tab))) return;
    if (!collectEvent()) queueBrowserEvent(() => updateTab(id, updates, tab));
  });
  browser.tabs.onActivated.addListener(({ tabId, windowId }) => {
    if(activationProbe?.nativeId===tabId && activationProbe.run===measure.id){measure.field('activation_ms',Date.now()-activationProbe.start);measure.sample('probe-activation',Date.now()-activationProbe.start);activationProbe=null;}
    if (collectEvent()) return;
    const duringRestore = restoring;
    queueBrowserEvent(async () => {
      if (!windows.has(windowId)) return;
      // chrome.sessions activates a reopened tab before we can put it in the background. Ignore
      // that intermediate event, which would otherwise expand its path and change last-active times.
      if (duringRestore) {
        const tab = await browser.tabs.get(tabId).catch(() => null);
        if (!tab?.active || tab.windowId !== windowId) return;
        const window = state.snapshot().windows.find(({ id }) => id === windows.get(windowId));
        if (window?.active === tabs.get(tabId)?.id) return;
      }
      if (tabs.get(tabId)?.windowId === windowId) return selectTab(tabId);
      activations.set(windowId, tabId);
    });
  });
  browser.tabs.onRemoved.addListener((id, info) => {
    appearanceChanges.delete(id);
    if (collectEvent()) return;
    const at = Date.now();
    queueBrowserEvent(() => tabRemoved(id, info, at));
  });
  listen(browser.tabs.onDetached, (tabId) => {
    appearanceChanges.delete(tabId);
    if (tabs.has(tabId)) detached.add(tabId);
  });
  browser.tabs.onAttached.addListener((tabId, { newWindowId }) => {
    if (collectEvent()) return;
    arriving.add(tabId);
    queueBrowserEvent(async () => {
      arriving.delete(tabId);
      try {
        const tab = await browser.tabs.get(tabId).catch(() => null);
        if (tab?.windowId === newWindowId) await attachTab(tab);
      } finally {
        detached.delete(tabId);
      }
    });
  });
  listen(browser.tabs.onReplaced, (added,removed)=>{appearanceChanges.delete(removed);return replaceTab(added,removed);});
  // NR9: store the native order for RS3 without moving any of the rows in the Trees.
  if (browser.tabs.onMoved) listen(browser.tabs.onMoved, async (tabId) => {
    if (!tabs.has(tabId) || incognito) return;
    const nativeWindows = await getNativeWindows();
    await change(() => {}, { nativeWindows });
  });
  if (browser.webNavigation) listen(browser.webNavigation.onCommitted, firstNavigation);
  // Reordering, pinning, Workspaces and stacks have no effect on the logical tree (NR1, NR9, NR10).

  return {
    sessionSnapshot: () => enqueue(async()=>{
      const current=snapshot();
      for(const w of (await getNativeWindows()).filter(tracksWindow)){
        const model=current.windows.find(m=>m.id===windows.get(w.id));
        if(!model)continue;
        const order=browserTabsInOrder(w).filter(tracksTab).map(t=>tabs.get(t.id)?.id);
        const ids=new Set([...tabsInOrder(model.trees)].map(n=>n.id));
        if(order.length===ids.size && new Set(order).size===ids.size && order.every(id=>ids.has(id)))model.browserOrder=order;
        else delete model.browserOrder;
      }
      return current;
    },false),
    snapshot: () => enqueue(()=>snapshot(), false),
    async panelSnapshot() {
      await initialState;
      const asked = performance.now();
      T.mark('worker: panel asks for the Trees', { queue: queueLength });
      const result = ((experimentReplacing) && lastPublished ? {...lastPublished,restoring:true}:lastPublished) ?? (startupRestoring ? snapshot() : await enqueue(snapshot, false));
      measure.maximum("worst_panel_wait_ms", performance.now()-asked);
      measure.sample("panel-wait",performance.now()-asked);
      T.mark('worker: panel Trees ready to send', { waitedInQueueMs: Math.round(performance.now() - asked) });
      return result;
    },
    run: dispatch,
    // v0.2 timing: how many operations wait in the queue.
    queueLength: () => queueLength,
    replaceSession: (prepare, observeVerification) => enqueue(async () => {
      T.mark('replace: started (queue reached)');
      const { state, modified, sourceIds, experiment, fresh } = await prepare(snapshot());
      const count = state.windows.reduce((n, win) => n + [...tabsInOrder(win.trees)].length, 0);
      const preflight = await pacing('Checking session', count);
      if (preflight) {
        try {
          if (!await preflight.before()) throw new Error('Restore cancelled before changing windows.');
        } finally {
          await preflight.finish();
        }
      }
      if (!experiment) return replaceStandardSession(state, modified, sourceIds, { fresh });
      return replaceSession(state, modified, sourceIds, experiment);
    }, false).then(async ({failures, verification = 0}) => {
      if (observeVerification) {
        observeVerification(verification);
        return {failures};
      }
      return {failures: failures + await verification};
    }),
    // Any other change to the live state (Trees and folders, Settings) goes through this same queue, so the
    // model has one writer order. Resolves with the change's result once it is saved.
    edit(operation) {
      let saved;
      let value;
      const options = { saved: (promise) => { saved = promise; } };
      return enqueue(() => change((draft) => { value = operation(draft); }, options), false)
        .then(() => saved).then(() => value);
    },
    setFolderIcon(id, mode, iconId, nativeWindowId) {
      return enqueue(async () => {
        if (incognito) throw new Error('Private folders use the default icon.');
        const found = findItem(state.snapshot(), id);
        if (found?.node.kind !== 'folder') throw new Error('The folder no longer exists.');
        let favicon;
        if (mode === 'capture' || mode === 'follow') {
          const query = Number.isInteger(nativeWindowId) ? { windowId: nativeWindowId } : { lastFocusedWindow: true };
          const [active] = await browser.tabs.query({ ...query, active: true });
          const linked = active && findItem(state.snapshot(), tabs.get(active.id)?.id);
          if (mode === 'capture' || linked?.parent?.id === id) favicon = await cachedFolderFavicon(active);
          if (mode === 'capture' && !favicon) throw new Error('The active tab has no cached favicon.');
          if (mode === 'follow' && !favicon && found.node.iconMode === 'follow') return;
        }
        let saved;
        await change((draft) => {
          const { node } = findItem(draft, id);
          delete node.iconMode;
          delete node.iconId;
          delete node.folderFavicon;
          if (mode) node.iconMode = mode;
          if (mode === 'custom') node.iconId = iconId;
          if (favicon) node.folderFavicon = favicon;
        }, { saved: (promise) => { saved = promise; } });
        await saved;
      }, false);
    },
    // #75 Import Vivaldi session (parsed in Settings): one Tree per Workspace, stacks as folders. `op.apply` false
    // previews; true applies the previewed `op.token`, after `beforeApply` (the session save) succeeds.
    // Vivaldi is only read: no tab is opened, closed, moved or regrouped.
    sessionImport: (op, session, beforeApply) => enqueue(async () => {
      const open = await importWindows();
      const plan = open.blocked ? open : planSessionImport(open.planned, session);
      if (!plan.blocked) plan.token = await sessionPlanToken(plan);
      const tree = ({ key, name, icon, tabs: count, stacks }) => ({ key, name, icon, tabs: count, stacks });
      const summary = ({ windows: list = [], ...rest }) => ({ ...rest,
        windows: list.map(({ id, title, tabs: count, matched, trees, dynamic, customNames, removedTrees }) => ({
          id, title, tabs: count, matched, trees: trees.map(tree), dynamic: tree(dynamic), customNames: customNames.length, removedTrees })) });
      if (!op?.apply) return summary(plan);
      // Icons are stored after the token check and the save, just before the Trees change.
      let iconIds = {};
      const prepare = async (current) => { await beforeApply?.(current); iconIds = await workspaceIconIds(plan); };
      const treeIds = await applyImport(plan, op, prepare, (draft) => applySessionImport(draft, plan, op.names ?? {}, iconIds));
      return { tabs: plan.tabs, matched: plan.matched, trees: plan.trees, treeIds };
    }, false),
    // The model window shown for a native window, so a panel knows which window is "this window".
    modelTab: (nativeId) => tabs.get(nativeId)?.id,
    modelWindow: (nativeId) => (paused ? undefined : windows.get(nativeId)),
    pause() { paused = true; },
  };

  // #75: the open windows with their Vivaldi tabs in order, for the import to plan from; or why not now.
  async function importWindows() {
    if (incognito) throw new Error('This action is unavailable.');
    if (paused || startupRestoring || experimentReplacing) return { blocked: 'Arbora is still restoring tabs. Try again when it has finished.' };
    const native = await getNativeWindows();
    const current = state.snapshot();
    const titles = windowTitles(current.windows.filter(({ id }) => [...windows.values()].includes(id)));
    const bound = new Map(native.filter(tracksWindow).map((window) => [windows.get(window.id), window]));
    if (native.filter(tracksWindow).some((window) => !windows.has(window.id))) {
      return { blocked: 'Arbora is still catching up with the windows open in Vivaldi. Try again in a moment.' };
    }
    return { planned: current.windows.filter(({ id }) => bound.has(id)).map((model) => ({
      id: model.id, title: titles.get(model.id), trees: model.trees,
      entries: browserTabsInOrder(bound.get(model.id)).filter(tracksTab)
        .map((tab) => ({ nativeId: tab.id, nodeId: tabs.get(tab.id)?.id })),
    })) };
  }

  // Applies what the preview showed: refuses when a second read differs, saves what's open first.
  async function applyImport(plan, op, beforeApply, apply) {
    if (plan.blocked) throw new Error(plan.blocked);
    if (op.token !== plan.token) throw new Error('The tabs or Trees changed since the preview. Preview again.');
    await beforeApply?.(snapshot());
    let treeIds, saved;
    await change((draft) => { treeIds = apply(draft); }, { saved: (promise) => { saved = promise; } });
    await saved;
    return treeIds;
  }

  function getNativeWindows() {
    return readNativeWindows(browser);
  }

  // --D-- LT17: an extension panel can fire onCreated without being listed by tabs.query.
  async function tabBarContains(tab) {
    try {
      const listed = await browser.tabs.query({ windowId: tab.windowId });
      return listed.some((candidate) => candidate.id === tab.id && tracksTab(candidate));
    } catch {
      // An unavailable tab-bar listing must not drop a real tab.
      return true;
    }
  }

  async function loadStartup() {
    if (incognito) {
      state = await liveState;
      return state.bindings;
    }
    const [loaded, stored] = await Promise.all([liveState, browser.storage.session.get(BINDINGS)]);
    state = loaded;
    const saved = stored[BINDINGS];
    startupRestoring = !paused && !saved?.windows?.length && state.snapshot().windows.length > 0;
    if (startupRestoring) {
      startupPlacement = placementInventory(state.snapshot());
      T.start('startup', { savedTabs: state.snapshot().windows.reduce((sum, { trees }) => sum + [...tabsInOrder(trees)].length, 0) });
      // RS5 / RS6 (#143): retain the pre-startup save time even if matching is deferred.
      startupLastSavedAt = state.lastSavedAt;
      startupEvents = null;
      arriving.clear();
      lastStartupCreation = performance.now();
      publish(snapshot);
    }
    return saved;
  }

  async function readStartupWindows() {
    // --D-- RS1 / LT1: give Vivaldi two seconds without a new tab or window, with a
    // deadline so continuous tab creation cannot hold the panel in Restoring forever.
    const deadline = performance.now() + startupMaxWaitMs;
    for (;;) {
      let remaining;
      while ((remaining = Math.min(deadline, lastStartupCreation + startupQuietMs) - performance.now()) > 0) {
        await new Promise((resolve) => setTimeout(resolve, remaining));
      }
      const revision = startupRevision;
      await beforeStartupMatch();
      const nativeWindows = (await getNativeWindows()).filter(normal);
      const timeLeft = deadline - performance.now();
      if (timeLeft <= 0) return nativeWindows;
      if (revision !== startupRevision) continue;
      if (nativeWindows.length) return nativeWindows;
      // Vivaldi can start without any normal windows. Check again even if no creation event arrives.
      await new Promise((resolve) => {
        setTimeout(resolve, Math.min(timeLeft, startupQuietMs || STARTUP_QUIET_MS));
      });
    }
  }

  function seedBindings(saved) {
    const current = state.snapshot();
    for (const [nativeId, id] of saved?.windows ?? []) {
      if (current.windows.some((window) => window.id === id)) windows.set(nativeId, id);
    }
    for (const [nativeId, binding] of saved?.tabs ?? []) {
      if (windows.has(binding.windowId) &&
          findInWindows(current, binding.id)?.window.id === windows.get(binding.windowId)) {
        tabs.set(nativeId, binding);
      }
    }
  }

  async function replayStartupEvents(events) {
    for (const operation of events) {
      try {
        await operation();
      } catch (error) {
        onError(error);
      }
    }
  }

  async function initialize() {
    const saved = await initialState;
    if (paused) return;
    await sessions?.seed(saved?.closedSessions);
    if (startupRestoring) return finishStartupRestore();

    // --D-- EC1 / LT6: seed this browser session's bindings so wakeup events can use the
    // normal handlers before reconciling the remaining differences against the browser.
    seedBindings(saved);
    let nativeWindows = (await getNativeWindows()).filter(tracksWindow);
    const panels = nativeWindows.flatMap(({ tabs }) => (tabs ?? []).filter(isPanelTab).map(({ id }) => id))
      .filter((id) => tabs.has(id));
    // A worker waking with pre-TF7 bindings can identify those rows by their live tab IDs.
    if (panels.length) await forgetTabs(panels);
    await beforeStartupMatch();
    for (let attempt = 0; windows.size && startupEvents.length && attempt < 3; attempt++) {
      await replayStartupEvents(startupEvents.splice(0));
      nativeWindows = (await getNativeWindows()).filter(tracksWindow);
    }
    const pending = startupEvents;
    startupEvents = null;
    await reconcileWindows(nativeWindows);
    await replayStartupEvents(pending);
  }

  async function finishStartupRestore() {
    const nativeWindows = await readStartupWindows();
    T.mark('startup: Vivaldi finished restoring (quiet)', { windows: nativeWindows.length,
      tabs: nativeWindows.reduce((sum, { tabs: list }) => sum + (list?.length ?? 0), 0),
      pending: nativeWindows.reduce((sum, { tabs: list }) => sum + (list ?? []).filter((tab) => readPendingUrl(tab.url || tab.pendingUrl)).length, 0) });
    startupRestoring = false;
    deferredStartup = !nativeWindows.length;
    // No normal window means there is nothing to match. Preserve the saved state and leave
    // session bindings unset until a normal window appears.
    if (!deferredStartup) {
      await reconcileWindows(nativeWindows, startupLastSavedAt);
      if (startupPlacement) {
        const nativeTabs = nativeWindows.flatMap(window => browserTabsInOrder(window).filter(tracksTab));
        const report = checkRestartPlacement(startupPlacement, state.snapshot(), nativeTabs, tabs, windows);
        T.mark('startup: placement check', report.summary);
        for (const detail of report.details) T.mark('startup: placement detail', detail);
        startupPlacement = undefined;
      }
    } else {
      T.mark('startup: placement check', {placementStatus:'deferred', expectedRows:startupPlacement?.size});
    }
    T.mark('startup: Trees matched', { rows: [...tabs.keys()].length, pending: [...tabs.values()].filter(({ pending }) => pending).length });
    if (T.active('startup') && ![...tabs.values()].some(({ pending, demand }) => pending && !demand) && !registration.running) T.end('nothing to load');
  }

  async function resumeStartupRestore() {
    if (!deferredStartup || !(await getNativeWindows()).some(normal)) return;
    if (!T.active('startup')) T.start('startup', {savedTabs:startupPlacement?.size, resumed:true});
    deferredStartup = false;
    startupRestoring = true;
    lastStartupCreation = performance.now();
    publish(snapshot);
    await finishStartupRestore();
  }

  async function reconcileWindows(nativeWindows, closedAt = new Date().toISOString()) {
    // --D-- PW4 / MW6 / LT11: a surviving private window keeps the browser running.
    const keepNormalLayout = !incognito && !nativeWindows.length &&
      !(windows.size && (await browser.windows.getAll(NORMAL_WINDOWS)).some(({ incognito }) => incognito));
    const focusedNow = nativeWindows.find((window) => window.focused)?.id;
    if (focusedNow !== undefined) setFocused(focusedNow);
    const previousWindows = new Map(windows);
    const previousTabs = new Map(tabs);
    const closingModels = new Set([...closing].map((id) => windows.get(id)));
    const candidates = nativeWindows.filter(({ id }) => !closing.has(id)).map((window) => ({
      ...window, tabs: browserTabsInOrder(window).filter((tab) =>
        tracksTab(tab) && (!arriving.has(tab.id) || previousTabs.has(tab.id))),
    }));
    await change((draft) => {
      for (const id of windows.keys()) if (!closing.has(id)) windows.delete(id);
      for (const [id, { windowId }] of tabs) if (!closing.has(windowId)) tabs.delete(id);
      const matchedWindows = matchWindows(draft.windows.filter(({ id }) => !closingModels.has(id)), candidates,
        previousWindows, matchOptions);
      const movedFrom = new Set();
      for (const nativeWindow of candidates) {
        const window = matchedWindows.get(nativeWindow.id);
        // RS2: rebind the saved model window itself, keeping its name and layout.
        if (window) windows.set(nativeWindow.id, window.id);
        else matchedWindows.set(nativeWindow.id, ensureWindow(draft, nativeWindow.id));
        for (const tab of browserTabsInOrder(nativeWindow)) {
          const binding = previousTabs.get(tab.id);
          if (!binding || binding.windowId === nativeWindow.id) continue;
          const match = findInWindows(draft, binding.id);
          const destination = matchedWindows.get(nativeWindow.id);
          if (!match || match.window === destination) continue;
          movedFrom.add(match.window);
          removeTab(match);
          destination.trees[0].children.push(match.node);
        }
      }
      for (const nativeWindow of candidates) {
        const window = matchedWindows.get(nativeWindow.id);
        reconcileTabs(draft, window, nativeWindow.tabs, previousTabs, closedAt);
      }
      // MW6: a worker that wakes after the last window closed still keeps the
      // layout. When windows are present, any saved window without a match goes to Closed.
      if (!keepNormalLayout) {
        const open = new Set(matchedWindows.values());
        for (const window of [...draft.windows]) {
          if (open.has(window) || closingModels.has(window.id)) continue;
          if (incognito) draft.windows.splice(draft.windows.indexOf(window), 1);
          else closeWindow(draft, window.id, closedAt, movedFrom.has(window) && tabsInOrder(window.trees).next().done);
        }
      }
    }, { bindings: true, nativeWindows, waitForSave: true });
  }

  function reconcileTabs(draft, window, nativeTabs, previousTabs, closedAt) {
    const matches = matchTabs(window, nativeTabs, previousTabs, matchOptions);
    const kept = new Set(matches.values());
    for (const node of [...tabsInOrder(window.trees)]) {
      if (!kept.has(node)) removeManagedTab(draft, { window, ...findNode(window.trees, node.id) }, closedAt);
    }
    let active = null;
    for (const tab of nativeTabs) {
      const matched = matches.get(tab.id);
      // --D-- UN2/LT15: tabs already present at startup are restored, not newly background-opened.
      const node = matched ?? insertTab(window, tab, { startup: true });
      if (tab.url !== undefined || tab.pendingUrl !== undefined) node.url = browserTabUrl(tab);
      const pending = readPendingUrl(tab.url || tab.pendingUrl);
      if (pending) node.title = node.title || pending.title;
      else if (tab.title !== undefined) node.title = tab.title;
      seedLastActive(node, tab.lastAccessed);
      const binding = previousTabs.get(tab.id);
      tabs.set(tab.id, {
        ...tabBinding(node.id, tab),
        awaitingFirstCommit: matched?.id === binding?.id && binding?.windowId === tab.windowId && binding?.awaitingFirstCommit,
      });
      if (tab.active) {
        active = node.id;
        node.unread = false;
      }
    }
    // Do not replay activation: keep saved expansion and last-active times.
    if (active !== null || !kept.has(findNode(window.trees, window.active)?.node)) window.active = active;
  }

  function snapshot() {
    const draft = state.snapshot();
    if (paused) return { ...draft, tabDisplay: {} };
    if (startupRestoring) return { ...draft, tabDisplay: {}, restoring: true };
    const open = new Set([...windows].filter(([id]) => !closing.has(id)).map(([, id]) => id));
    // CL2: closed items of windows that no longer exist stay visible. Only a window that is closing right
    // now is held back, until its Trees join its own Closed group.
    const closingNow = new Set([...windows].filter(([id]) => closing.has(id)).map(([, id]) => id));
    // CS3: when the focused window is closing, the dot goes to the last focused window still open.
    const focusedNative = (closing.has(focused) || !windows.has(focused)) ? [...focusOrder].reverse().find((id) => windows.has(id) && !closing.has(id)) : focused;
    const focusedWindow = windows.get(focusedNative);
    draft.windows = draft.windows.filter(({ id }) => open.has(id));
    draft.closed.groups = draft.closed.groups.filter(({ windowRef }) => !closingNow.has(windowRef));
    return {
      ...draft,
      focusedWindow,
      tabDisplay: Object.fromEntries([...tabs.values()].map(({ id, favIconUrl, discarded, pending }) => [
        id, { favIconUrl, discarded, pending },
      ])),
    };
  }

  async function change(edit, { bindings = false, reveal, saved, nativeWindows, waitForSave = false } = {}) {
    const changeStarted = performance.now();
    const native = incognito ? [] : nativeWindows ?? (bindings ? await browser.windows.getAll({ ...NORMAL_WINDOWS, populate: true }).catch(() => []) : []);
    if (bindings && !nativeWindows) T.add('readWindowsMs', performance.now() - changeStarted);
    const saveStarted = performance.now();
    const save = state.update((draft) => {
      edit(draft);
      if (!native.length) return;
      const byId = new Map(draft.windows.map((window) => [window.id, window]));
      for (const nativeWindow of native) {
        const window = byId.get(windows.get(nativeWindow.id));
        if (!window) continue;
        window.browserOrder = browserTabsInOrder(nativeWindow).filter(tracksTab)
          .map(({ id }) => tabs.get(id)?.id).filter(Boolean);
      }
    });
    saved?.(save);
    // v0.2 timing: how long saving the live state takes (also when nothing waits for it).
    void save.then(() => { T.add('saves'); T.add('saveMs', performance.now() - saveStarted); T.max('slowestSaveMs', performance.now() - saveStarted); }, () => {});
    if (waitForSave) await measure.step('save-live',()=>save);
    else save.catch(onError);
    const bindingsStarted = performance.now();
    if (incognito || bindings) await measure.step('save-bindings',saveBindings);
    if (bindings) T.add('saveBindingsMs', performance.now() - bindingsStarted);
    const publishStarted = performance.now();
    publish(snapshot, reveal?.());
    T.add('publishMs', performance.now() - publishStarted);
    T.add('changes');
    T.add('changeMs', performance.now() - changeStarted);
    T.max('slowestChangeMs', performance.now() - changeStarted);
    startRegistration();
  }

  function saveBindings() {
    const tabIds = [...tabs].map(([nativeId, { id, windowId, awaitingFirstCommit }]) => [
      nativeId, { id, windowId, ...(awaitingFirstCommit && { awaitingFirstCommit }) },
    ]);
    if (incognito) return state.save({ windows: [...windows], tabs: tabIds });
    return browser.storage.session.set({ [BINDINGS]: {
      windows: [...windows], tabs: tabIds, closedSessions: sessions.known(),
    } });
  }

  function ensureWindow(draft, nativeId) {
    const id = windows.get(nativeId);
    if (id) return draft.windows.find((window) => window.id === id);
    const window = createWindow();
    draft.windows.push(window);
    windows.set(nativeId, window.id);
    return window;
  }

  async function addWindow(window) {
    if (!tracksWindow(window) || windows.has(window.id) || replacementBridges.has(window.id)) return;
    if (window.focused) setFocused(window.id);
    await change((draft) => ensureWindow(draft, window.id), { bindings: true });
  }

  async function ensureWindowBinding(nativeId) {
    if (!windows.has(nativeId)) await addWindow(await browser.windows.get(nativeId).catch(() => null));
    return windows.has(nativeId);
  }

  // NS5 / NS11: open a saved session in place of what is open. Arbora keeps its own IDs, so a saved tab
  // that is still open (same Arbora ID, otherwise same URL in the matching window) is kept and moved to
  // its saved place in the Trees; if it has gone to another page since, it loads the saved URL again.
  // In this order:
  //   1. match the saved tabs to open tabs (nothing changes in the browser yet);
  //   2. close the open tabs and windows that aren't in the session, first, so the browser never holds
  //      both sets of tabs (they are in the safety copy when Auto Save is on, not in Closed);
  //   3. open the saved tabs that weren't open, and send kept tabs that moved on back to their saved URL
  //      (background tabs hibernated);
  //   4. close the temporary tab or window that kept a window, or the browser, open during step 2.
  async function waitForWindows(ids) {
    if (!ids.size) return false;
    const until = performance.now() + 3000;
    while (performance.now() < until) {
      const listed = await browser.windows.getAll({ populate: true }).catch(() => []);
      if (listed.some((window) => ids.has(window.id) && normal(window) && window.tabs?.length)) return true;
      await new Promise((done) => setTimeout(done, 50));
    }
    return false;
  }

  async function replaceStandardSession(replacement, modified, sourceIds = new Map(), { fresh = false } = {}) {
    restoreGeneration++;
    registration.failed.clear();
    const before = (await getNativeWindows()).filter((window) => normal(window) && tracksWindow(window));
    T.mark('replace: read open windows', { windows: before.length, tabs: before.reduce((sum, { tabs: list }) => sum + (list?.length ?? 0), 0) });
    const opened = [];
    const temporaryTabs = [];
    let bridge;
    let failures = 0;
    const commits = watchCommits();
    restoring = true;
    try {
      // 1. Match. Arbora's live IDs → the saved session's IDs (the file keeps the IDs it was saved with).
      // Session change 4: Fresh restore skips matching. No open window or tab is kept; every saved window
      // is created new, then the old windows are closed whole (step 2).
      const savedId = new Map([...sourceIds].map(([id, source]) => [source, id]));
      const windowBindings = new Map();
      for (const [nativeId, id] of windows) if (savedId.has(id)) windowBindings.set(nativeId, savedId.get(id));
      const tabBindings = new Map();
      for (const [nativeId, { id }] of tabs) if (savedId.has(id)) tabBindings.set(nativeId, { id: savedId.get(id) });
      const candidates = before.map((window) => ({
        ...window, tabs: browserTabsInOrder(window).filter(tracksTab),
      }));
      const matchedWindows = fresh ? new Map() : matchWindows(replacement.windows, candidates, windowBindings);
      const nativeFor = new Map([...matchedWindows].map(([nativeId, window]) => [window, nativeId]));
      const plans = replacement.windows.map((window) => {
        const modelTabs = new Map();
        const extra = [];
        const navigate = [];
        const nativeId = nativeFor.get(window);
        const nativeWindow = candidates.find(({ id }) => id === nativeId);
        if (nativeWindow) {
          const matches = matchTabs(window, nativeWindow.tabs, tabBindings);
          for (const tab of nativeWindow.tabs) {
            // Keep a tab only when it is the saved tab itself (Arbora ID) or shows the saved URL, not a
            // tab matched by position alone.
            const node = matches.get(tab.id);
            if (node && (tabBindings.get(tab.id)?.id === node.id || browserTabUrl(tab) === node.url)) {
              modelTabs.set(node.id, tab);
              if (node.url && browserTabUrl(tab) !== node.url) navigate.push(node);
            } else extra.push(tab.id);
          }
        }
        return { window, nativeId, modelTabs, extra, navigate };
      });
      T.mark('replace: matched open tabs', { savedWindows: plans.length, windowsKept: plans.filter(({ nativeId }) => nativeId !== undefined).length,
        tabsKept: plans.reduce((sum, { modelTabs }) => sum + modelTabs.size, 0), toClose: plans.reduce((sum, { extra }) => sum + extra.length, 0),
        sendBack: plans.reduce((sum, { navigate }) => sum + navigate.length, 0) });

      // Session change 4: Fresh restore creates every saved window (with its active tab) before anything is
      // closed, so the browser never runs out of windows and no temporary window is needed.
      const openWindow = async (plan, focused = false) => {
        const savedTabs = [...tabsInOrder(plan.window.trees)];
        const first = savedTabs.find(({ id }) => id === plan.window.active) ?? savedTabs[0];
        const started = performance.now();
        let native;
        try {
          native = await browser.windows.create({ url: first?.url || 'about:blank', focused });
        } catch {
          failures++;
          return false;
        }
        T.mark('replace: window created', { ms: since(started), withActiveTab: Boolean(first), fresh });
        plan.nativeId = native.id;
        for (const { id } of native.tabs ?? []) sessionOpened.add(id);
        if (first) plan.modelTabs.set(first.id, native.tabs[0]);
        else plan.ownBlank = native.tabs?.[0]; // emptied saved window: reuse its own blank tab (Nelson, 2026-12-07)
        return true;
      };
      const newWindows = new Set();
      if (fresh) {
        // v0.2: Vivaldi shut down when the old windows closed right after unfocused new windows were
        // created (it didn't yet count them as open browser windows). The first new window opens focused,
        // and nothing is closed until Vivaldi lists a new window as a normal window.
        for (const plan of plans) if (await openWindow(plan, !newWindows.size)) newWindows.add(plan.nativeId);
        T.mark('replace: fresh windows created', { windows: newWindows.size });
        const ready = await waitForWindows(newWindows);
        T.mark('replace: fresh windows ready', { ready });
        if (!ready) newWindows.clear(); // fall back to a temporary window (below), as in As is
      }

      // 2. Close what isn't in the session. Forget its bindings first, so its removal isn't filed in Closed.
      const kept = new Set(plans.map(({ nativeId }) => nativeId).filter((id) => id !== undefined && (!fresh || newWindows.has(id))));
      const closeWindows = before.filter(({ id }) => !kept.has(id));
      const closeTabs = plans.flatMap(({ extra }) => extra);
      if (!kept.size && closeWindows.length) {
        // --D-- NS5 / LT8: no open window stays, so keep the browser open with a temporary window. It
        // has no model binding, so it cannot enter the panel, Closed, or a Current file.
        bridge = await browser.windows.create({ url: 'about:blank', focused: true });
        replacementBridges.add(bridge.id);
        for (const { id } of bridge.tabs ?? []) sessionOpened.add(id);
        T.mark('replace: temporary window created');
      }
      for (const plan of plans) {
        // A window that stays but would lose every tab gets a temporary tab, so the browser keeps it.
        if (plan.nativeId === undefined || plan.modelTabs.size || !plan.extra.length) continue;
        try {
          const tab = await browser.tabs.create({ windowId: plan.nativeId, url: 'about:blank', active: false });
          sessionOpened.add(tab.id);
          temporaryTabs.push(tab.id);
          T.mark('replace: temporary tab created');
        } catch {
          failures++;
        }
      }
      for (const id of closeTabs) {
        tabs.delete(id);
        detached.delete(id);
      }
      for (const { id } of closeWindows) {
        windows.delete(id);
        activations.delete(id);
        emptiedByMove.delete(id);
        closing.delete(id);
        closeStarted.delete(id);
        closingFolderSessions.delete(id);
        const focusIndex = focusOrder.indexOf(id);
        if (focusIndex >= 0) focusOrder.splice(focusIndex, 1);
        for (const [tabId, binding] of tabs) {
          if (binding.windowId !== id) continue;
          tabs.delete(tabId);
          detached.delete(tabId);
        }
      }
      T.mark('replace: closing start', { tabs: closeTabs.length, windows: closeWindows.length,
        tabsInWindows: closeWindows.reduce((sum, { tabs: list }) => sum + (list?.length ?? 0), 0) });
      if (closeTabs.length) await browser.tabs.remove(closeTabs).catch(() => { failures++; });
      if (closeTabs.length) T.mark('replace: tabs closed', { tabs: closeTabs.length });
      const removeWindow = async ({ id }) => {
        try {
          await browser.windows.remove(id);
        } catch {
          if (await browser.windows.get(id).catch(() => null)) failures++;
        }
        T.mark('replace: window closed', { windowId: id });
      };
      // v0.2: old windows close one after another in both modes (closing them all at once is riskier in Vivaldi).
      for (const window of closeWindows) await removeWindow(window);
      T.mark('replace: closing done');

      // 3. Open the saved tabs that weren't open, each saved window with its saved active tab first. The
      // background tabs open without waiting for any page: web pages as pending tabs (registered later),
      // other pages loaded.
      const jobs = [];
      for (const plan of plans) {
        const { window, modelTabs } = plan;
        const savedTabs = [...tabsInOrder(window.trees)];
        const first = savedTabs.find(({ id }) => id === window.active) ?? savedTabs[0];
        plan.first = first;
        if (plan.nativeId === undefined) {
          if (!await openWindow(plan)) continue;
        } else if (newWindows.has(plan.nativeId)) {
          // Fresh restore: created in step 1 with its active tab.
        } else if (first && !modelTabs.has(first.id)) {
          const started = performance.now();
          try {
            const tab = await browser.tabs.create({ windowId: plan.nativeId, url: first.url, active: true });
            sessionOpened.add(tab.id);
            modelTabs.set(first.id, tab);
            T.mark('replace: active tab created', { ms: since(started) });
          } catch {
            failures++;
          }
        } else if (first && plan.navigate.includes(first)) {
          // The saved active tab is open on another page now: load its saved URL.
          const tab = await browser.tabs.update(modelTabs.get(first.id).id, { url: first.url }).catch(() => null);
          if (tab) modelTabs.set(first.id, tab);
          else failures++;
          T.mark('replace: active tab sent back to its saved page');
        }
        plan.opened = true;
        for (const node of savedTabs) {
          if (node === first) continue;
          if (!modelTabs.has(node.id)) jobs.push({ plan, node, kind: 'create' });
          else if (plan.navigate.includes(node)) jobs.push({ plan, node, kind: 'navigate' });
        }
      }
      // Session change 2: a web page opens first as a pending tab (no network) and is registered in the
      // background after the Replace (startRegistration). Nothing here waits for a page: the Trees are shown
      // as soon as every tab exists. Internal and file pages open loaded, as Vivaldi gives extensions no
      // "page recorded" signal for some of them (chrome://, vivaldi://).
      const openJob = async ({ plan, node, kind }) => {
        const url = firstAddress(node.url, node.title);
        const placeholder = url !== node.url;
        const started = performance.now();
        let tab;
        try {
          if (kind === 'navigate') {
            // The saved tab is open on another page now: load its saved URL.
            const current = plan.modelTabs.get(node.id);
            commits.forget(current.id);
            tab = await browser.tabs.update(current.id, { url });
          } else {
            tab = await browser.tabs.create({ windowId: plan.nativeId, url, active: false });
            sessionOpened.add(tab.id);
          }
        } catch {
          failures++;
          T.mark('tab could not be opened', { tab: true, kind, url: node.url });
          return;
        }
        plan.modelTabs.set(node.id, tab);
        if (placeholder && kind !== 'navigate') T.placeholderCreated(tab.id);
        T.mark(kind === 'navigate' ? `kept tab sent back (${placeholder ? 'placeholder' : 'loaded'})` : `tab created (${placeholder ? 'placeholder' : 'loaded'})`,
          { tab: true, ms: since(started), tabId: tab.id, ...(!placeholder && { url: node.url }) });
        return tab;
      };
      T.mark('replace: creating tabs', { tabs: jobs.length,
        placeholders: jobs.filter(({ node }) => firstAddress(node.url, node.title) !== node.url).length,
        sendBack: jobs.filter(({ kind }) => kind === 'navigate').length, batch: PENDING_BATCH });
      await bindRows(jobs, openJob, ({node}) => canWaitAsPending(node.url));
      T.mark('replace: all tabs created');
      for (const plan of plans) {
        if (!plan.opened) continue;
        const { window, modelTabs, first } = plan;
        function keepOpened(nodes) {
          return nodes.filter((node) => node.kind !== 'tab' || modelTabs.has(node.id)).map((node) => {
            if (node.children) node.children = keepOpened(node.children);
            return node;
          });
        }
        window.trees = keepOpened(window.trees);
        if (!modelTabs.size) {
          const blank = createTab({ url: 'about:blank', title: '', active: true, restoredOrCopied: true });
          window.trees[0].children.push(blank);
          try {
            const tab = plan.ownBlank ?? await browser.tabs.create({ windowId: plan.nativeId, url: 'about:blank', active: true });
            sessionOpened.add(tab.id);
            modelTabs.set(blank.id, tab);
          } catch {
            failures++;
            continue;
          }
        }
        window.active = first && modelTabs.has(first.id) ? first.id : modelTabs.keys().next().value;
        const active = modelTabs.get(window.active);
        if (!active.active) await browser.tabs.update(active.id, { active: true }).catch(() => { failures++; });
        opened.push(plan);
      }

      if (!opened.length) {
        // Native window creation failed. Keep a usable browser window as a last resort.
        bridge ??= await browser.windows.create({ url: 'about:blank', focused: true });
        for (const { id } of bridge.tabs ?? []) sessionOpened.add(id);
        const window = createWindow();
        const blank = createTab({ url: 'about:blank', title: '', active: true, restoredOrCopied: true });
        window.active = blank.id;
        window.trees[0].children.push(blank);
        opened.push({ nativeId: bridge.id, window, modelTabs: new Map([[blank.id, bridge.tabs[0]]]) });
        replacementBridges.delete(bridge.id);
        bridge = undefined;
      }

      T.mark('replace: active tabs set');
      // 4. Close the temporary tabs and window.
      if (temporaryTabs.length) await browser.tabs.remove(temporaryTabs).catch(() => { failures++; });
      if (bridge) {
        await browser.windows.remove(bridge.id).catch(() => { failures++; });
        if (!await browser.windows.get(bridge.id).catch(() => null)) replacementBridges.delete(bridge.id);
      }
      if (temporaryTabs.length || bridge) T.mark('replace: temporary tab/window removed');

      const { nativeId: last } = opened.at(-1);
      await browser.windows.update(last, { focused: true }).catch(() => {});
      setFocused(last);
      T.mark('replace: window focused');
      await change((draft) => {
        for (const { nativeId } of opened) {
          activations.delete(nativeId);
          for (const [tabId, binding] of tabs) if (binding.windowId === nativeId) tabs.delete(tabId);
        }
        draft.windows = opened.map(({ nativeId, window, modelTabs }) => {
          windows.set(nativeId, window.id);
          for (const [id, tab] of modelTabs) tabs.set(tab.id, tabBinding(id, tab));
          return window;
        });
        const activeWindows = new Set(draft.windows.map(({ id }) => id));
        draft.closed = replacement.closed;
        draft.closed.groups = draft.closed.groups.map((group) => {
          if (!group.windowRef || activeWindows.has(group.windowRef)) return group;
          const { windowRef, ...closed } = group;
          const name = replacement.windows.find(({ id }) => id === windowRef)?.name;
          return { ...closed, closedWindow: { closedAt: modified, ...(name && { name }) } };
        });
        if (Object.hasOwn(replacement, 'treeNameBoldDefault')) draft.treeNameBoldDefault = replacement.treeNameBoldDefault;
        else delete draft.treeNameBoldDefault;
        if (Object.hasOwn(replacement, 'treeNameItalicDefault')) draft.treeNameItalicDefault = replacement.treeNameItalicDefault;
        else delete draft.treeNameItalicDefault;
        draft.viewExpanded = replacement.viewExpanded;
      }, { bindings: true, waitForSave: true });
      T.mark('replace: Trees shown (rows bound, state saved)', { windows: opened.length, rows: opened.reduce((sum, { modelTabs }) => sum + modelTabs.size, 0) });
    } finally {
      commits.stop();
      restoring = false;
      // Leave a usable window after an unexpected failure during replacement.
      if (bridge && replacementBridges.has(bridge.id) && await browser.windows.get(bridge.id).catch(() => null)) {
        const remaining = await getNativeWindows().catch(() => []);
        if (remaining.some((window) => window.id !== bridge.id && normal(window))) {
          await browser.windows.remove(bridge.id).catch(() => { failures++; });
        } else {
          replacementBridges.delete(bridge.id);
          await ensureWindowBinding(bridge.id).catch(() => {});
          await addTab(bridge.tabs[0], { startup: true }).catch(() => {});
        }
      }
      if (bridge && !await browser.windows.get(bridge.id).catch(() => null)) replacementBridges.delete(bridge.id);
    }
    T.mark('replace: returned', { failures });
    if (T.active('replace') && ![...tabs.values()].some(({ pending }) => pending) && !registration.running) T.end('nothing to load');
    return { failures };
  }

  async function replaceSession(replacement, modified, sourceIds = new Map(), experiment = {}) {
    registration.failed.clear();
    restoreGeneration++;readyBulkWindows=0;observedDemand.clear();selectedDemand.clear();measure.field("unintended_background_commits",0);
    const matchStart=performance.now();
    const before = (await measure.step('enumerate',getNativeWindows)).filter((window) => normal(window) && tracksWindow(window));
    T.mark('replace: read open windows', { windows: before.length, tabs: before.reduce((sum, { tabs: list }) => sum + (list?.length ?? 0), 0) });
    const opened = [];
    const temporaryTabs = [];
    let bridge;
    let failures = 0;
    const writtenDemand = new Map();
    let verifyFrom;
    const commits = watchCommits(true);
    function failed(step, reason, liveRow, observation) {
      failures++;
      measure.failure(step, reason, {savedRow: sourceIds.get(liveRow), ...observation});
    }
    restoring = true;experimentReplacing=Boolean(experiment.id);
    if(experimentReplacing)publish(snapshot);
    try {
      // 1. Match. Arbora's live IDs → the saved session's IDs (the file keeps the IDs it was saved with).
      const savedId = new Map([...sourceIds].map(([id, source]) => [source, id]));
      const windowBindings = new Map();
      for (const [nativeId, id] of windows) if (savedId.has(id)) windowBindings.set(nativeId, savedId.get(id));
      const tabBindings = new Map();
      for (const [nativeId, { id }] of tabs) if (savedId.has(id)) tabBindings.set(nativeId, { id: savedId.get(id) });
      const candidates = before.map((window) => ({
        ...window, tabs: browserTabsInOrder(window).filter(tracksTab),
      }));
      const matchedWindows = matchWindows(replacement.windows, candidates, windowBindings);
      const nativeFor = new Map([...matchedWindows].map(([nativeId, window]) => [window, nativeId]));
      const plans = replacement.windows.map((window) => {
        const modelTabs = new Map();
        const extra = [];
        const navigate = [];
        const nativeId = nativeFor.get(window);
        const nativeWindow = candidates.find(({ id }) => id === nativeId);
        if (nativeWindow) {
          const matches = matchTabs(window, nativeWindow.tabs, tabBindings);
          for (const tab of nativeWindow.tabs) {
            // Keep a tab only when it is the saved tab itself (Arbora ID) or shows the saved URL, not a
            // tab matched by position alone.
            const node = matches.get(tab.id);
            if (node && (tabBindings.get(tab.id)?.id === node.id || browserTabUrl(tab) === node.url)) {
              modelTabs.set(node.id, tab);
              if (node.url && browserTabUrl(tab) !== node.url) navigate.push(node);
            } else extra.push(tab.id);
          }
        }
        return { window, nativeId, modelTabs, extra, navigate };
      });
      measure.sample('enumerate-and-match',performance.now()-matchStart,plans.length);
      T.mark('replace: matched open tabs', { savedWindows: plans.length, windowsKept: plans.filter(({ nativeId }) => nativeId !== undefined).length,
        tabsKept: plans.reduce((sum, { modelTabs }) => sum + modelTabs.size, 0), toClose: plans.reduce((sum, { extra }) => sum + extra.length, 0),
        sendBack: plans.reduce((sum, { navigate }) => sum + navigate.length, 0) });

      // 2. Close what isn't in the session. Forget its bindings first, so its removal isn't filed in Closed.
      const closeStart=performance.now();
      const kept = new Set(plans.map(({ nativeId }) => nativeId).filter((id) => id !== undefined));
      const closeWindows = before.filter(({ id }) => !kept.has(id));
      const closeTabs = plans.flatMap(({ extra }) => extra);
      if (!kept.size && closeWindows.length) {
        // --D-- NS5 / LT8: no open window stays, so keep the browser open with a temporary window. It
        // has no model binding, so it cannot enter the panel, Closed, or a Current file.
        bridge = await browser.windows.create({ url: 'about:blank', focused: true });
        replacementBridges.add(bridge.id);
        for (const { id } of bridge.tabs ?? []) sessionOpened.add(id);
        T.mark('replace: temporary window created');
      }
      for (const plan of plans) {
        // A window that stays but would lose every tab gets a temporary tab, so the browser keeps it.
        if (plan.nativeId === undefined || plan.modelTabs.size || !plan.extra.length) continue;
        try {
          const tab = await browser.tabs.create({ windowId: plan.nativeId, url: 'about:blank', active: false });
          sessionOpened.add(tab.id);
          temporaryTabs.push(tab.id);
          T.mark('replace: temporary tab created');
        } catch {
          failed('close-outgoing', 'temporary-tab-create-failed');
        }
      }
      for (const id of closeTabs) {
        tabs.delete(id);
        detached.delete(id);
      }
      for (const { id } of closeWindows) {
        windows.delete(id);
        activations.delete(id);
        emptiedByMove.delete(id);
        closing.delete(id);
        closeStarted.delete(id);
        closingFolderSessions.delete(id);
        const focusIndex = focusOrder.indexOf(id);
        if (focusIndex >= 0) focusOrder.splice(focusIndex, 1);
        for (const [tabId, binding] of tabs) {
          if (binding.windowId !== id) continue;
          tabs.delete(tabId);
          detached.delete(tabId);
        }
      }
      T.mark('replace: closing start', { tabs: closeTabs.length, windows: closeWindows.length,
        tabsInWindows: closeWindows.reduce((sum, { tabs: list }) => sum + (list?.length ?? 0), 0) });
      if (closeTabs.length) await browser.tabs.remove(closeTabs).catch(() => failed('close-outgoing', 'outgoing-tabs-remove-failed'));
      if (closeTabs.length) T.mark('replace: tabs closed', { tabs: closeTabs.length });
      for (const { id } of closeWindows) {
        try {
          await browser.windows.remove(id);
          measure.event('restore-window-removed', {window_id:id, reason:'outgoing-window'});
        } catch {
          if (await browser.windows.get(id).catch(() => null)) failed('close-outgoing', 'outgoing-window-still-open');
        }
        T.mark('replace: window closed', { windowId: id });
      }
      measure.sample('close-outgoing',performance.now()-closeStart,closeWindows.length+closeTabs.length);
      T.mark('replace: closing done');
      const createStart=performance.now();

      // 3. Open the saved tabs that weren't open, each saved window with its saved active tab first. The
      // background tabs open without waiting for any page: web pages as pending tabs (registered later),
      // other pages loaded.
      const jobs = [];

      for (const plan of plans) {
        const { window, modelTabs } = plan;
        const treeRows = [...tabsInOrder(window.trees)];
        const byId = new Map(treeRows.map(row => [row.id, row]));
        const savedTabs = window.browserOrder?.length === treeRows.length ? window.browserOrder.map(id => byId.get(id)) : treeRows;
        const first = savedTabs.find(({ id }) => id === window.active) ?? savedTabs[0];
        plan.first = first;
        if (plan.nativeId === undefined) {
          let native;
          const started = performance.now();
          try {
            // Special background pages use individual jobs without excluding web tabs from bulk.
            const bulkRows = savedTabs.filter(node => node !== first && canWaitAsPending(node.url));
            const bulk = experiment.route === 'bulk' && bulkRows.length > 0;
            if (bulk) {
              // Limit the initial native batch. Remaining placeholders keep
              // their demand identities and are placed by the normal jobs below.
              const rows = [first, ...(browser.runtime?.id && !incognito ? bulkRows.slice(0,7) : bulkRows)];
              const urls = rows.map((row, i) => i ? firstAddress(row.url, row.title, { run: experiment.id, win: window.id, row: row.id }) : row.url);
              native = await measure.step('bulk-window-create',()=>browser.windows.create({ url: urls, focused: false }),urls.length);
              rows.slice(1).forEach((row,i)=>writtenDemand.set(row.id,urls[i+1]));
              let list;
              const deadline=Date.now()+5000;
              do {
                list=browserTabsInOrder(await browser.windows.get(native.id,{populate:true}));
                if(list.length===rows.length && list.filter(t=>demandIdentity(t.pendingUrl)||demandIdentity(t.url)).length===rows.length-1)break;
                await new Promise(resolve=>setTimeout(resolve,50));
              }while(Date.now()<deadline);
              const unmatched = [];
              for (const tab of list) {
                sessionOpened.add(tab.id);
                const identity = demandIdentity(tab.pendingUrl) ?? demandIdentity(tab.url);
                if (identity?.run === experiment.id && identity.win === window.id && byId.has(identity.row) && !modelTabs.has(identity.row)) modelTabs.set(identity.row, tab);
                else unmatched.push(tab);
              }
              if (unmatched.length !== 1 || modelTabs.size !== rows.length - 1) throw Error('Bulk window identity check failed.');
              modelTabs.set(first.id, unmatched[0]);
              // Put the active row in its position among the bulk subset first. This avoids
              // shifting every web tab individually when the active row belongs near the end.
              const bulkActiveIndex = savedTabs.filter(row => modelTabs.has(row.id)).indexOf(first);
              if (bulkActiveIndex !== unmatched[0].index) await browser.tabs.move(unmatched[0].id, {index:bulkActiveIndex});
              // Position remaining special rows after their individual creation jobs finish.
              plan.savedOrder = savedTabs.map(row => row.id);
              for(const [row,t] of modelTabs)if(row!==first.id)observedDemand.set(t.id,experiment.id);
              plan.bulk=true;
              readyBulkWindows++;
              T.mark('replace: bulk window created', { count: rows.length, individualTabs: savedTabs.length - rows.length });
              measure.event('bulk-window-content', {count: rows.length, reason: savedTabs.length === rows.length ? 'all-eligible' : 'mixed-special-tabs'});
            } else native = await browser.windows.create({ url: first?.url || 'about:blank', focused: false });
          } catch (error) {
            if(native){for(const tab of await browser.tabs.query({windowId:native.id}).catch(()=>[]))sessionOpened.delete(tab.id);throw error;}
            failed('create-all', 'saved-window-create-failed', first?.id);
            continue;
          }
          T.mark('replace: window created', { ms: since(started), withActiveTab: Boolean(first) });
          plan.nativeId = native.id;
          measure.event('restore-window-created', {window_id:native.id, reason:'saved-window'});
          for (const { id } of native.tabs ?? []) sessionOpened.add(id);
          if (first && !modelTabs.has(first.id)) modelTabs.set(first.id, native.tabs[0]);
          else if (!first) plan.ownBlank = native.tabs?.[0]; // emptied saved window: reuse its own blank tab (Nelson, 2026-12-07)
        } else if (first && !modelTabs.has(first.id)) {
          const started = performance.now();
          try {
            const tab = await browser.tabs.create({ windowId: plan.nativeId, url: first.url, active: true });
            sessionOpened.add(tab.id);
            modelTabs.set(first.id, tab);
            T.mark('replace: active tab created', { ms: since(started) });
          } catch {
            failed('create-all', 'active-tab-create-failed', first.id);
          }
        } else if (first && plan.navigate.includes(first)) {
          // The saved active tab is open on another page now: load its saved URL.
          const tab = await browser.tabs.update(modelTabs.get(first.id).id, { url: first.url }).catch(() => null);
          if (tab) modelTabs.set(first.id, tab);
          else failed('create-all', 'active-tab-navigation-failed', first.id);
          T.mark('replace: active tab sent back to its saved page');
        }
        plan.opened = true;
        for (const node of savedTabs) {
          if (node === first) continue;
          if (!modelTabs.has(node.id)) jobs.push({ plan, node, kind: 'create' });
          else if (plan.navigate.includes(node) || (readPendingUrl(modelTabs.get(node.id)?.url || modelTabs.get(node.id)?.pendingUrl) && !plan.bulk)) jobs.push({ plan, node, kind: 'navigate' });
        }
      }
      // Session change 2: a web page opens first as a pending tab (no network) and is registered in the
      // background after the Replace (startRegistration). Nothing here waits for a page: the Trees are shown
      // as soon as every tab exists. Internal and file pages open loaded, as Vivaldi gives extensions no
      // "page recorded" signal for some of them (chrome://, vivaldi://).
      const openJob = async ({ plan, node, kind }) => {
        const url = firstAddress(node.url, node.title, { run: experiment.id, win: plan.window.id, row: node.id });
        const placeholder = url !== node.url;
        const started = performance.now();
        let tab;
        try {
          if (kind === 'navigate') {
            // The saved tab is open on another page now: load its saved URL.
            const current = plan.modelTabs.get(node.id);
            commits.forget(current.id);
            tab = await browser.tabs.update(current.id, { url });
          } else {
            tab = await browser.tabs.create({ windowId: plan.nativeId, url, active: false });
            sessionOpened.add(tab.id);
          }
        } catch {
          failed('tab-' + kind, kind === 'create' ? 'tab-create-failed' : 'tab-navigation-failed', node.id);
          T.mark('tab could not be opened', { tab: true, kind, url: node.url });
          return;
        }
        plan.modelTabs.set(node.id, tab);
        if (placeholder){writtenDemand.set(node.id,url);observedDemand.set(tab.id,experiment.id);}
        if (placeholder && kind !== 'navigate') T.placeholderCreated(tab.id);
        T.mark(kind === 'navigate' ? `kept tab sent back (${placeholder ? 'placeholder' : 'loaded'})` : `tab created (${placeholder ? 'placeholder' : 'loaded'})`,
          { tab: true, ms: since(started), tabId: tab.id, ...(!placeholder && { url: node.url }) });
        return tab;
      };
      T.mark('replace: creating tabs', { tabs: jobs.length,
        placeholders: jobs.filter(({ node }) => firstAddress(node.url, node.title) !== node.url).length,
        sendBack: jobs.filter(({ kind }) => kind === 'navigate').length, batch: PENDING_BATCH });
      await measure.step('create-batches',()=>bindRows(jobs, job=>measure.step('tab-'+job.kind,()=>openJob(job)), ({node})=>canWaitAsPending(node.url)),jobs.length,'create_ms');
      // Bulk starts with the active page and leaves special background pages for individual jobs.
      // Restore and verify the complete native strip order once every requested tab exists.
      for (const plan of plans.filter(plan => plan.bulk)) {
        await measure.step('bulk-restore-order', async () => {
          const desired = plan.savedOrder.map(id => plan.modelTabs.get(id)?.id);
          if (desired.some(id => id === undefined)) {
            failed('bulk-restore-order', 'bulk-order-missing-row');
            return;
          }
          try {
            const current = browserTabsInOrder(await browser.windows.get(plan.nativeId, {populate:true})).map(tab => tab.id);
            if (current.length !== desired.length || desired.some(id => !current.includes(id))) {
              failed('bulk-restore-order', 'bulk-order-membership-mismatch');
              return;
            }
            for (let index = 0; index < desired.length; index++) {
              if (current[index] === desired[index]) continue;
              await browser.tabs.move(desired[index], {index});
              current.splice(current.indexOf(desired[index]), 1);
              current.splice(index, 0, desired[index]);
            }
            const observed = browserTabsInOrder(await browser.windows.get(plan.nativeId, {populate:true})).map(tab => tab.id);
            if (observed.length !== desired.length || observed.some((id, index) => id !== desired[index])) {
              failed('bulk-restore-order', 'bulk-order-verification-failed');
            }
          } catch {
            failed('bulk-restore-order', 'bulk-order-api-failed');
          }
        }, plan.savedOrder.length);
      }
      measure.field('create_ms',Math.round(performance.now()-createStart));
      measure.sample('create-all',performance.now()-createStart);
      T.mark('replace: all tabs created');
      for (const plan of plans) {
        if (!plan.opened) continue;
        const { window, modelTabs, first } = plan;
        function keepOpened(nodes) {
          return nodes.filter((node) => node.kind !== 'tab' || modelTabs.has(node.id)).map((node) => {
            if (node.children) node.children = keepOpened(node.children);
            return node;
          });
        }
        window.trees = keepOpened(window.trees);
        if (!modelTabs.size) {
          const blank = createTab({ url: 'about:blank', title: '', active: true, restoredOrCopied: true });
          window.trees[0].children.push(blank);
          try {
            const tab = plan.ownBlank ?? await browser.tabs.create({ windowId: plan.nativeId, url: 'about:blank', active: true });
            sessionOpened.add(tab.id);
            modelTabs.set(blank.id, tab);
          } catch {
            failed('create-all', 'fallback-tab-create-failed');
            continue;
          }
        }
        window.active = first && modelTabs.has(first.id) ? first.id : modelTabs.keys().next().value;
        const active = modelTabs.get(window.active);
        if (!active.active) await browser.tabs.update(active.id, { active: true }).catch(() => failed('set-active', 'tab-activation-failed', window.active));
        opened.push(plan);
      }

      if (!opened.length) {
        // Native window creation failed. Keep a usable browser window as a last resort.
        bridge ??= await browser.windows.create({ url: 'about:blank', focused: true });
        for (const { id } of bridge.tabs ?? []) sessionOpened.add(id);
        const window = createWindow();
        const blank = createTab({ url: 'about:blank', title: '', active: true, restoredOrCopied: true });
        window.active = blank.id;
        window.trees[0].children.push(blank);
        opened.push({ nativeId: bridge.id, window, modelTabs: new Map([[blank.id, bridge.tabs[0]]]) });
        replacementBridges.delete(bridge.id);
        bridge = undefined;
      }

      T.mark('replace: active tabs set');
      verifyFrom = Date.now();
      // 4. Close the temporary tabs and window.
      if (temporaryTabs.length) await browser.tabs.remove(temporaryTabs).catch(() => failed('cleanup', 'temporary-tabs-remove-failed'));
      if (bridge) {
        await browser.windows.remove(bridge.id).catch(() => failed('cleanup', 'bridge-remove-failed'));
        if (!await browser.windows.get(bridge.id).catch(() => null)) replacementBridges.delete(bridge.id);
      }
      if (temporaryTabs.length || bridge) T.mark('replace: temporary tab/window removed');

      const { nativeId: last } = opened.at(-1);
      await browser.windows.update(last, { focused: true }).then(
        () => measure.event('restore-window-focused', {window_id:last, reason:'replace-focus'}), () => {});
      setFocused(last);
      T.mark('replace: window focused');
      await change((draft) => {
        for (const { nativeId } of opened) {
          activations.delete(nativeId);
          for (const [tabId, binding] of tabs) if (binding.windowId === nativeId) tabs.delete(tabId);
        }
        draft.windows = opened.map(({ nativeId, window, modelTabs }) => {
          windows.set(nativeId, window.id);
          for (const [id, tab] of modelTabs) tabs.set(tab.id, tabBinding(id, tab));
          return window;
        });
        const activeWindows = new Set(draft.windows.map(({ id }) => id));
        draft.closed = replacement.closed;
        draft.closed.groups = draft.closed.groups.map((group) => {
          if (!group.windowRef || activeWindows.has(group.windowRef)) return group;
          const { windowRef, ...closed } = group;
          const name = replacement.windows.find(({ id }) => id === windowRef)?.name;
          return { ...closed, closedWindow: { closedAt: modified, ...(name && { name }) } };
        });
        if (Object.hasOwn(replacement, 'treeNameBoldDefault')) draft.treeNameBoldDefault = replacement.treeNameBoldDefault;
        else delete draft.treeNameBoldDefault;
        if (Object.hasOwn(replacement, 'treeNameItalicDefault')) draft.treeNameItalicDefault = replacement.treeNameItalicDefault;
        else delete draft.treeNameItalicDefault;
        draft.viewExpanded = replacement.viewExpanded;
      }, { bindings: true, waitForSave: true });
      T.mark('replace: Trees shown (rows bound, state saved)', { windows: opened.length, rows: opened.reduce((sum, { modelTabs }) => sum + modelTabs.size, 0) });
    } catch(error){commits.stop();experimentReplacing=false;publish(snapshot);throw error;} finally {
      restoring = false;experimentReplacing=false;
      // Leave a usable window after an unexpected failure during replacement.
      if (bridge && replacementBridges.has(bridge.id) && await browser.windows.get(bridge.id).catch(() => null)) {
        const remaining = await getNativeWindows().catch(() => []);
        if (remaining.some((window) => window.id !== bridge.id && normal(window))) {
          await browser.windows.remove(bridge.id).catch(() => failed('cleanup', 'recovery-bridge-remove-failed'));
        } else {
          replacementBridges.delete(bridge.id);
          await ensureWindowBinding(bridge.id).catch(() => {});
          await addTab(bridge.tabs[0], { startup: true }).catch(() => {});
        }
      }
      if (bridge && !await browser.windows.get(bridge.id).catch(() => null)) replacementBridges.delete(bridge.id);
    }
    if(experiment.route==="bulk" && !readyBulkWindows){measure.field("eligible",false);measure.field("route_actual","demand-no-eligible-window");}
    publishedRun=experiment.id;
    publishedProbe=experiment.probe ? opened.flatMap(p=>[...p.modelTabs.keys()].filter(id=>id!==p.window.active))[0] : undefined;
    publish(snapshot);
    T.mark('replace: returned', { failures });
    if (!experiment.id && T.active('replace') && !registration.running) T.end('nothing to load');
    const expected = opened.flatMap(({modelTabs}) => [...modelTabs].filter(([row]) => writtenDemand.has(row)));
    const verification = measure.step('verify-local-commits', async () => {
      try {
        const results = await Promise.all(expected.map(async ([row, tab]) => {
          const placeholder = writtenDemand.get(row);
          const destination = readPendingUrl(placeholder)?.address;
          const savedRow = sourceIds.get(row);
          const deadline = verifyFrom + 5000;
          const end = deadline + 5000;
          let last, reason = 'verification-timeout', at, source;
          do {
            let id = commits.current(tab.id);
            const recorded = commits.recorded(id, placeholder);
            if (recorded !== undefined) { at = recorded; source = 'main-frame-commit'; break; }
            try {
              last = await browser.tabs.get(id);
            } catch (error) {
              if (commits.current(tab.id) !== id) continue;
              reason = /no tab with id|invalid tab id|tab (?:was )?not found/i.test(error?.message ?? '') ? 'tab-disappeared' : 'tab-lookup-error';
              break;
            }
            if (!last) { reason = 'tab-disappeared'; break; }
            if (last.url === placeholder || (last.active && last.url === destination)) {
              at = Date.now(); source = last.url === placeholder ? 'placeholder-address' : 'active-destination';
              break;
            }
            if (Date.now() >= end) break;
            await new Promise(resolve => setTimeout(resolve, Math.min(200, end - Date.now())));
          } while (true);
          // An event can arrive during a lookup, including the final one.
          const recorded = commits.recorded(commits.current(tab.id), placeholder);
          if (recorded !== undefined && (at === undefined || recorded <= at)) { at = recorded; source = 'main-frame-commit'; }
          if (at !== undefined && at <= end) {
            measure.event(at > deadline ? 'placeholder-confirmed-late' : 'placeholder-confirmed',
              {saved_row_id: savedRow, reason: source}, at);
            return 0;
          }
          const address = !last?.url ? 'unavailable' : last.url === destination ? 'destination' : last.url === placeholder ? 'expected-placeholder' : 'other';
          measure.failure('verify-local-commits', reason, {savedRow, active:last?.active, discarded:last?.discarded, address});
          return 1;
        }));
        return results.reduce((sum, n) => sum + n, 0);
      } finally { commits.stop(); }
    });
    return { failures, verification };
  }

  // NS5: load a background tab, wait until Vivaldi has recorded its page, hibernate it, and check the
  // hibernated tab still holds its page. A tab hibernated before its page is recorded holds nothing, and
  // the browser drops it at the next restart. A tab that can't be recorded and hibernated is left loaded.
  async function hibernateRecorded(commits, tab, url, waitMs = COMMIT_WAIT_MS, valid = () => true) {
    for (let attempt = 0; attempt < RECORD_ATTEMPTS; attempt++) {
      if(!valid())return {tab,cancelled:true};
      if (attempt) {
        commits.forget(tab.id);
        tab = await browser.tabs.update(tab.id, { url }).catch(() => null) ?? tab;
      }
      const waitStarted = performance.now();
      const recorded = await commits.wait(tab.id, url, waitMs);
      const loadMs = since(waitStarted);
      tab = await browser.tabs.get(commits.current(tab.id)).catch(() => null) ?? tab;
      if (!recorded) return { tab, hibernated: false, recorded: false, loadMs };
      T.mark('loading: page recorded', { tab: true, tabId: tab.id, attempt: attempt + 1, loadMs });
      const discardStarted = performance.now();
      // #88 decision 2: always attempt the discard and retry on failure (bounded, short delay).
      let discarded = null;
      for (let retry = 0; retry < DISCARD_ATTEMPTS && !discarded?.discarded; retry++) {
        if (retry) await new Promise((resolve) => setTimeout(resolve, DISCARD_RETRY_DELAY_MS));
        if(!valid())return {tab,cancelled:true};
        discarded = await browser.tabs.discard(tab.id).catch(() => null);
      }
      if (!discarded?.discarded) {
        T.mark('loading: could not hibernate', { tab: true, tabId: tab.id });
        return { tab, hibernated: false };
      }
      const discardMs = since(discardStarted);
      const check = await browser.tabs.get(discarded.id).catch(() => null);
      if (holdsPage(check?.url ?? discarded.url, url)) return { tab: check ?? discarded, hibernated: true, loadMs, discardMs };
      T.mark('loading: empty after hibernating, loading again', { tab: true, tabId: discarded.id, discardMs });
      tab = discarded;
    }
    // Still empty after hibernating: load the saved page once more and leave it loaded.
    if(!valid())return {tab,cancelled:true};
    commits.forget(tab.id);
    tab = await browser.tabs.update(tab.id, { url }).catch(() => null) ?? tab;
    await commits.wait(tab.id, url);
    tab = await browser.tabs.get(commits.current(tab.id)).catch(() => null) ?? tab;
    return { tab, hibernated: false };
  }

  // Main-frame commits seen while a Replace loads tabs: the moment Vivaldi records a tab's page.
  // A tab can get a new native ID when it is hibernated or reloaded; waiting follows it.
  function watchCommits(trackAddresses = false) {
    const addresses = new Map();
    const seen = new Set();
    const waiting = new Map();
    const renamed = new Map();
    const current = (tabId) => {
      while (renamed.has(tabId)) tabId = renamed.get(tabId);
      return tabId;
    };
    function committed({ tabId, frameId, url }) {
      if (frameId !== 0 || url === 'about:blank') return;
      if (trackAddresses && readPendingUrl(url)) addresses.set(tabId, {url, at: Date.now()});
      seen.add(tabId);
      waiting.get(tabId)?.(true);
    }
    function replaced(added, removed) {
      renamed.set(removed, added);
      if (addresses.has(removed)) {
        if (!addresses.has(added)) addresses.set(added, addresses.get(removed));
        addresses.delete(removed);
      }
      if (seen.delete(removed)) seen.add(added);
      const finish = waiting.get(removed);
      if (!finish) return;
      waiting.delete(removed);
      waiting.set(added, finish);
      if (seen.has(added)) finish(true);
    }
    browser.webNavigation?.onCommitted.addListener(committed);
    browser.tabs.onReplaced?.addListener(replaced);
    return {
      current,
      recorded(tabId, url) {
        const entry = addresses.get(current(tabId));
        return entry?.url === url ? entry.at : undefined;
      },
      forget(tabId) { seen.delete(current(tabId)); addresses.delete(current(tabId)); },
      wait(tabId, url, waitMs = COMMIT_WAIT_MS) {
        tabId = current(tabId);
        if (url === 'about:blank' || seen.has(tabId)) return Promise.resolve(true);
        if (!browser.webNavigation) return navigationCommitted(tabId).then(() => true);
        return new Promise((resolve) => {
          const timeout = setTimeout(() => finish(false), waitMs);
          function finish(result) {
            clearTimeout(timeout);
            for (const [id, waiter] of waiting) if (waiter === finish) waiting.delete(id);
            resolve(result);
          }
          waiting.set(tabId, finish);
        });
      },
      stop() {
        browser.webNavigation?.onCommitted.removeListener(committed);
        browser.tabs.onReplaced?.removeListener(replaced);
        for (const finish of [...waiting.values()]) finish(false);
      },
    };
  }

  function navigationCommitted(tabId) {
    // Give Vivaldi a navigation entry for the native tab before discarding it: wait until the navigation
    // has committed (the tab reports its first URL), not for the page to finish. After 2 s the discard is
    // tried anyway.
    return new Promise((resolve) => {
      const timeout = setTimeout(done, 2000);
      function done() {
        clearTimeout(timeout);
        browser.tabs.onUpdated.removeListener(updated);
        resolve();
      }
      function updated(id, change, tab) {
        if (id === tabId && (change.url || tab?.url)) done();
      }
      browser.tabs.onUpdated.addListener(updated);
      void browser.tabs.get(tabId).then((tab) => {
        if (tab.url) done();
      }, done);
    });
  }

  // NS5 (session change 2): register pending tabs in the background. Each pending tab loads its saved page
  // and is hibernated as soon as Vivaldi records it, and the next one starts (inRhythm, REGISTER). The
  // active tab is left alone: its placeholder page opens the page itself. Shown tabs (in expanded Trees and
  // folders) of the focused window go first, and websites take turns. This runs outside the change queue;
  // what it changes reaches the Trees as ordinary browser events. It runs again while pending tabs remain,
  // and starts again after any change that leaves a pending tab (a new session, a restart, a reopened tab).
  function startRegistration() {
    if (incognito || paused || registration.running) return;
    if (![...tabs.values()].some(({ pending, demand }) => pending && !demand)) return;
    registration.running = true;
    void registerPending().catch(onError).finally(() => { registration.running = false; });
  }

  async function registerPending() {
    const commits = watchCommits();
    let round = 0;
    try {
      for (;;) {
        await whileRestoring();
        const queue = pendingInOrder();
        if (!queue.length) return;
        if (!round) T.mark('loading: start', { pending: queue.length, rhythm: REGISTER, waitMs: REGISTER_WAIT_MS });
        T.mark('loading: round', { round: ++round, tabs: queue.length });
        const pace = await pacing('Loading saved pages', queue.length);
        if (!pace) {
          await inRhythm(queue, (id, state) => registerTab(commits, id, state), REGISTER,
            (target) => T.mark('loading: rhythm', { target }));
        } else {
          const pending = new Set();
          const generation = restoreGeneration;
          try {
            for (const id of queue) {
              if (pending.size >= 3) await Promise.race(pending);
              if (generation !== restoreGeneration || restoring) break;
              if (!await pace.before(() => generation !== restoreGeneration || restoring)) {
                if (generation !== restoreGeneration || restoring) break;
                // Keep the placeholders usable on demand. Do not requeue on the next event.
                for (const row of queue) registration.failed.set(row, REGISTER_ATTEMPTS);
                break;
              }
              if (generation !== restoreGeneration || restoring) break;
              const job = registerTab(commits, id, {inFlight: pending.size + 1, target: 3})
                .catch(onError).finally(() => pending.delete(job));
              pending.add(job);
              pace.advance();
            }
          } finally {
            await Promise.allSettled(pending);
            await pace.finish();
          }
        }
        // Let the browser events of this round reach the Trees before looking for pending tabs again.
        await new Promise((resolve) => setTimeout(resolve, REGISTER_PAUSE_MS));
        await enqueue(() => {}, false).catch(() => {});
      }
    } finally {
      commits.stop();
      if (round) {
        const left = [...tabs.values()].filter(({ pending }) => pending).length;
        T.mark('loading: done', { rounds: round, stillPending: left });
        if (T.active()) T.end('loading done', { stillPending: left });
      }
    }
  }

  async function whileRestoring() {
    while (restoring || startupRestoring) await new Promise((resolve) => setTimeout(resolve, REGISTER_PAUSE_MS));
  }

  function pendingInOrder() {
    const waiting = new Set([...tabs.values()].filter(({ pending, demand }) => pending && !demand).map(({ id }) => id)
      .filter((id) => (registration.failed.get(id) ?? 0) < REGISTER_ATTEMPTS));
    if (!waiting.size) return [];
    const focusedWindow = windows.get(focused);
    const ordered = [...state.snapshot().windows].sort((a, b) => (b.id === focusedWindow) - (a.id === focusedWindow));
    const shown = [];
    const hidden = [];
    function walk(nodes, visible) {
      for (const node of nodes) {
        if (node.kind === 'tab') {
          if (waiting.has(node.id)) (visible ? shown : hidden).push(node);
        } else walk(node.children ?? [], visible && node.expanded !== false);
      }
    }
    for (const window of ordered) walk(window.trees, true);
    return [...takeTurns(shown), ...takeTurns(hidden)].map(({ id }) => id);
  }

  // Resolves with how long the page took to be recorded (ms), null when it wasn't, or undefined when the
  // tab had nothing to register (closed, already on its page, or the active tab).
  async function registerTab(commits, id, { inFlight, target } = {}) {
    await whileRestoring();
    const generation=restoreGeneration;
    const valid=()=>generation===restoreGeneration && !restoring;
    const nativeId = nativeIdFor(tabs, id);
    const binding = nativeId === undefined ? undefined : tabs.get(nativeId);
    if (!binding?.pending) return undefined;
    const tab = await browser.tabs.get(nativeId).catch(() => null);
    const page = tab && readPendingUrl(tab.url || tab.pendingUrl);
    if (!page) {
      if (tab) delete binding.pending;
      return undefined;
    }
    const fail = () => {
      registration.failed.set(id, (registration.failed.get(id) ?? 0) + 1);
      return null;
    };
    if (!valid() || demandIdentity(tab.url || tab.pendingUrl) || binding !== tabs.get(nativeId)) return undefined;
    if (tab.active) {
      fail();
      return undefined;
    }
    const started = performance.now();
    T.mark('loading: tab start', { tab: true, tabId: tab.id, inFlight, target, wasHibernated: Boolean(tab.discarded),
      host: URL.canParse(page.address) ? new URL(page.address).host : '' });
    commits.forget(tab.id);
    const loading = await browser.tabs.update(tab.id, { url: page.address }).catch(() => null);
    if (!loading) {
      T.mark('loading: could not load', { tab: true, tabId: tab.id });
      return fail();
    }
    const result = await hibernateRecorded(commits, loading, page.address, REGISTER_WAIT_MS, valid);
    if(result.cancelled || !valid())return undefined;
    if (result.hibernated) T.mark('loading: hibernated', { tab: true, tabId: result.tab.id, loadMs: result.loadMs, discardMs: result.discardMs, totalMs: since(started) });
    else if (result.recorded !== false) T.mark('loading: left loaded', { tab: true, tabId: result.tab.id, totalMs: since(started) });
    if (result.recorded !== false) return result.hibernated ? performance.now() - started : null;
    T.mark('loading: no answer → back to pending', { tab: true, tabId: result.tab.id, waitedMs: result.loadMs, attempt: registration.failed.get(id) ? 2 : 1 });
    // The page didn't answer in time: hibernate the tab, which takes it back to its pending page (the last
    // page Vivaldi recorded), and try again later (REGISTER_ATTEMPTS); after that it stays pending and opens
    // when the user opens it. If it doesn't come back pending, load the saved page and leave it loaded.
    fail();
    const back = await browser.tabs.discard(commits.current(result.tab.id)).catch(() => null);
    const check = back && await browser.tabs.get(back.id).catch(() => null);
    if (valid() && !readPendingUrl(check?.url ?? back?.url)) {
      await browser.tabs.update(commits.current(result.tab.id), { url: page.address }).catch(() => {});
    }
    return null;
  }

  async function addTab(tab, placement, inTabBar) {
    if (tabs.has(tab.id) || !tracksTab(tab) || !await (inTabBar ?? tabBarContains(tab)) ||
        !await ensureWindowBinding(tab.windowId)) return;
    const windowId = windows.get(tab.windowId);
    const selected = tab.active || activations.get(tab.windowId) === tab.id;
    const save = change((draft) => {
      const window = draft.windows.find(({ id }) => id === windowId);
      const node = insertTab(window, tab, placement);
      tabs.set(tab.id, { ...tabBinding(node.id, tab), awaitingFirstCommit: placement?.awaitingFirstCommit });
      emptiedByMove.delete(tab.windowId);
      if (selected) {
        expandAndActivate(window, node.id);
        activations.delete(tab.windowId);
      }
    }, { bindings: true, reveal: () => selected ? tabs.get(tab.id).id : undefined });
    await save;
  }

  function insertTab(window, tab, { after, parentId, startup, external } = {}) {
    const opener = tabs.get(tab.openerTabId);
    const anchor = after ?? (tab.openerTabId === undefined ? window.active : opener?.id);
    const match = !startup && !(external && tab.openerTabId === undefined) && anchor && findNode(window.trees, anchor);
    const parent = parentId && findNode(window.trees, parentId)?.node;
    const node = createTab({
      url: browserTabUrl(tab), title: readPendingUrl(tab.url || tab.pendingUrl)?.title || (tab.title ?? ''),
      active: !!tab.active, restoredOrCopied: startup, lastAccessed: tab.lastAccessed,
    });
    if (parent) parent.children.push(node);
    else if (match) match.siblings.splice(match.index + 1, 0, node);
    else window.trees[0].children.push(node);
    return node;
  }

  async function firstNavigation({ tabId, frameId, documentLifecycle, transitionType }) {
    if (frameId !== 0 || (documentLifecycle && documentLifecycle !== 'active')) return;
    // --D-- CD1 (#76): a new tab with no opener and an auto_toplevel first commit came from another app.
    const external = transitionType === 'auto_toplevel';
    const binding = tabs.get(tabId);
    if (!binding) {
      if (commitsBeforeCreation.has(tabId)) return;
      const tab = await browser.tabs.get(tabId).catch(() => null);
      if (tracksTab(tab) && tab.openerTabId === undefined) commitsBeforeCreation.set(tabId, external);
      return;
    }
    if (!binding.awaitingFirstCommit) return;
    delete binding.awaitingFirstCommit;
    if (!external) return saveBindings();

    // Keep a tab in its provisional CD1 location while it loads. Move the same node on commit.
    const match = findInWindows(state.snapshot(), binding.id);
    if (!match || match.window.trees[0].children.at(-1) === match.node) return saveBindings();
    const selected = match.window.active === binding.id;
    return change((draft) => {
      const { window, siblings, node, index } = findInWindows(draft, binding.id);
      siblings.splice(index, 1);
      window.trees[0].children.push(node);
      if (selected) window.trees[0].expanded = true;
    }, { bindings: true, reveal: () => selected ? binding.id : undefined });
  }

  function updateTab(nativeId, updates, tab) {
    const binding = tabs.get(nativeId);
    if (!binding) return;
    if (tab && !detached.has(nativeId) && isPanelTab(tab)) return forgetTabs([nativeId]);
    if (!incognito && (updates.status === 'complete' || updates.favIconUrl !== undefined)) {
      void updateFollowingFolder(nativeId);
    }
    if (!['url', 'title', 'favIconUrl', 'discarded'].some((field) => field in updates)) return;
    const { id } = binding;
    if (updates.favIconUrl !== undefined) binding.favIconUrl = updates.favIconUrl;
    if (updates.discarded !== undefined) binding.discarded = updates.discarded;
    if (updates.url !== undefined) {
      binding.demand = Boolean(demandIdentity(updates.url));
      if (readPendingUrl(updates.url)) binding.pending = true;
      else delete binding.pending;
    }
    if (updates.url === undefined && updates.title === undefined) {
      publish(snapshot);
      return;
    }
    return change((draft) => {
      const { node } = findInWindows(draft, id);
      if (updates.url !== undefined && browserTabUrl(updates) !== node.url && updates.favIconUrl === undefined) binding.favIconUrl = '';
      applyPage(node, updates, placeholderBase);
    });
  }

  // Chromium serves both page icons and its generic fallback from this local endpoint.
  async function readFaviconCache(pageUrl) {
    try {
      const url = new URL(browser.runtime.getURL('/_favicon/'));
      url.searchParams.set('pageUrl', pageUrl);
      url.searchParams.set('size', '32');
      const response = await fetch(url);
      if (!response.ok) return;
      const bytes = new Uint8Array(await response.arrayBuffer());
      if (bytes.length > 32768) return;
      const png = encodeBase64(bytes);
      if (png.startsWith('iVBORw0KGgo')) return png;
    } catch { /* unavailable in the browser's local cache */ }
  }

  async function cachedFolderFavicon(tab) {
    if (incognito || !tracksTab(tab) || !/^https?:\/\//i.test(tab.url || '')) return;
    const png = await readFaviconCache(tab.url);
    if (!png) return;
    genericFolderFavicon ??= readFaviconCache('https://arbora-no-icon.invalid/');
    const generic = await genericFolderFavicon;
    if (!generic) genericFolderFavicon = undefined;
    if (generic && png !== generic) return png;
  }

  async function updateFollowingFolder(nativeId) {
    try {
      const binding = tabs.get(nativeId);
      const found = binding && findItem(state.snapshot(), binding.id);
      if (found?.window.active !== binding?.id || found?.parent?.iconMode !== 'follow') return;
      const settings = await browser.storage.local.get('arboraFolderFavicons');
      if (settings.arboraFolderFavicons !== true) return;
      const tab = await browser.tabs.get(nativeId);
      if (!tab.active) return;
      const png = await cachedFolderFavicon(tab);
      if (!png) return;
      void enqueue(async () => {
        const current = findItem(state.snapshot(), binding.id);
        if (tabs.get(nativeId) !== binding || current?.window.active !== binding.id ||
            current.parent?.id !== found.parent.id || current.parent.iconMode !== 'follow' ||
            current.parent.folderFavicon === png) return;
        const latest = await browser.tabs.get(nativeId).catch(() => null);
        if (!latest?.active || latest.url !== tab.url) return;
        return change((draft) => {
          const folder = findItem(draft, binding.id).parent;
          folder.folderFavicon = png;
          delete folder.iconId;
        });
      }, false).catch(onError);
    } catch { /* a tab or its window may have closed */ }
  }

  async function selectTab(nativeId) {
    const { id, windowId } = tabs.get(nativeId);
    activations.delete(windowId);
    await change((draft) => expandAndActivate(findInWindows(draft, id).window, id), { reveal: () => id });
    if (!incognito) void updateFollowingFolder(nativeId);
  }

  async function attachTab(tab, placement) {
    const binding = tabs.get(tab.id);
    if (binding && !detached.has(tab.id) && isPanelTab(tab)) return forgetTabs([tab.id]);
    if (!binding) return addTab(tab, placement ?? { startup: true });
    if (!tracksTab(tab) || !await ensureWindowBinding(tab.windowId)) return;
    if (binding.windowId === tab.windowId && !placement) return;
    const selected = tab.active || activations.get(tab.windowId) === tab.id;
    await change((draft) => {
      const match = findInWindows(draft, binding.id);
      const window = draft.windows.find(({ id }) => id === windows.get(tab.windowId));
      const parent = placement ? findNode(window.trees, placement.parentId).node : window.trees[0];
      const index = placement?.index ?? parent.children.length;
      relocateTab(match, window, parent, index, tab);
    }, { bindings: true, reveal: () => selected ? binding.id : undefined });
  }

  function relocateTab(match, window, parent, index, tab) {
    removeTab(match);
    parent.children.splice(index, 0, match.node);
    recordTransfer(tab, window);
  }

  function recordTransfer(tab, window) {
    const { id, windowId: previousWindow } = tabs.get(tab.id);
    tabs.set(tab.id, tabBinding(id, tab));
    emptiedByMove.delete(tab.windowId);
    if (![...tabs.values()].some(({ windowId }) => windowId === previousWindow)) emptiedByMove.add(previousWindow);
    if (tab.active || activations.get(tab.windowId) === tab.id) {
      expandAndActivate(window, id);
      activations.delete(tab.windowId);
    }
  }

  function removeManagedTab(draft, match, closedAt, sessionId) {
    if (incognito) removeTab(match);
    else closeTab(draft, match, closedAt, sessionId);
  }

  function forgetTabs(ids) {
    return change((draft) => {
      for (const id of ids) {
        const binding = tabs.get(id);
        const match = binding && findInWindows(draft, binding.id);
        if (match) removeTab(match);
        tabs.delete(id);
        detached.delete(id);
        commitsBeforeCreation.delete(id);
        if (binding && activations.get(binding.windowId) === id) activations.delete(binding.windowId);
      }
    }, { bindings: true });
  }

  async function tabRemoved(nativeId, { isWindowClosing }, closedAt = Date.now()) {
    const binding = tabs.get(nativeId);
    commitsBeforeCreation.delete(nativeId);
    detached.delete(nativeId);
    discardedRestores.delete(nativeId);
    sessionOpened.delete(nativeId);
    if (!binding || isWindowClosing) return;
    // Closing the last tab can arrive as an ordinary tab removal followed by a window removal.
    // Leave its tab in the Tree so the window close can file the complete window (CL2, CL5).
    const owner = await browser.windows.get(binding.windowId, { populate: true }).catch(() => null);
    if (!owner || (owner.tabs && !owner.tabs.some(tracksTab))) return;
    const match = findInWindows(state.snapshot(), binding.id);
    const ids = await sessions?.capture([match.node], closedAt);
    return change((draft) => {
      removeManagedTab(draft, findInWindows(draft, binding.id), new Date(closedAt).toISOString(), ids?.get(binding.id));
      tabs.delete(nativeId);
      if (activations.get(binding.windowId) === nativeId) activations.delete(binding.windowId);
    }, { bindings: true });
  }

  async function queueWindowClose(nativeId) {
    if (!windows.has(nativeId)) return;
    closing.add(nativeId);
    if (!closeStarted.has(nativeId)) closeStarted.set(nativeId, Date.now());
    // MW3: update window numbers while Closed waits for any native tab transfers to settle.
    publish(snapshot);
    clearTimeout(closeTimer);
    if (incognito && [...windows.keys()].every((id) => closing.has(id))) {
      const remaining = await browser.windows.getAll(NORMAL_WINDOWS).catch(() => null);
      if (remaining && !remaining.some(tracksWindow)) return finishWindowClosures({ discardAll: true });
    }
    closeTimer = setTimeout(() => { void enqueue(finishWindowClosures); }, WINDOW_CLOSE_DELAY_MS);
  }

  async function finishWindowClosures({ discardAll = false } = {}) {
    // --D-- PW4 / MW5 / MW6 (LT7, LT11): either window kind can keep the browser running.
    const otherWindows = !incognito && (await browser.windows.getAll(NORMAL_WINDOWS)).length > 0;
    // A tab still detached after the bounded wait is not coming back: finish the close without it.
    const now = Date.now();
    const ready = [];
    for (const nativeId of closing) {
      const id = windows.get(nativeId);
      const remaining = [...tabs].filter(([, tab]) => tab.windowId === nativeId);
      if (!discardAll && now - closeStarted.get(nativeId) < WINDOW_CLOSE_MAX_WAIT_MS &&
          remaining.some(([tabId]) => detached.has(tabId))) continue;
      const window = state.snapshot().windows.find((item) => item.id === id);
      const moved = emptiedByMove.has(nativeId);
      const ids = otherWindows && !moved
        ? await sessions.capture([...tabsInOrder(window.trees)], closeStarted.get(nativeId), true) : undefined;
      ready.push({ nativeId, id, remaining, moved, ids, closedAt: new Date(closeStarted.get(nativeId)).toISOString() });
    }
    await change((draft) => {
      for (const { nativeId, id, remaining, moved, ids, closedAt } of ready) {
        for (const [tabId] of remaining) detached.delete(tabId);
        // MW4: a source emptied by a transfer is gone even if its destination also closed.
        if (incognito) {
          draft.windows = draft.windows.filter((window) => window.id !== id);
        } else if (otherWindows || moved) {
          const folderSessions = closingFolderSessions.get(nativeId);
          const sessionIds = folderSessions ? new Map([...folderSessions, ...(ids ?? [])]) : ids;
          closeWindow(draft, id, closedAt, moved, sessionIds);
        }
        for (const [tabId] of remaining) tabs.delete(tabId);
        windows.delete(nativeId);
        activations.delete(nativeId);
        emptiedByMove.delete(nativeId);
        closingFolderSessions.delete(nativeId);
        closing.delete(nativeId);
        closeStarted.delete(nativeId);
        const at = focusOrder.indexOf(nativeId);
        if (at >= 0) focusOrder.splice(at, 1);
      }
    }, { bindings: true });
    if (incognito && !windows.size) commitsBeforeCreation.clear();
    if (closing.size) {
      closeTimer = setTimeout(() => { void enqueue(finishWindowClosures); }, WINDOW_CLOSE_DELAY_MS);
    }
  }

  async function replaceTab(added, removed) {
    const binding = tabs.get(removed);
    commitsBeforeCreation.delete(added);
    commitsBeforeCreation.delete(removed);
    const tab = await browser.tabs.get(added).catch(() => null);
    if (binding && tab && !detached.has(removed) && isPanelTab(tab)) return forgetTabs([removed]);
    if (!tracksTab(tab)) return;
    if (!binding) return addTab(tab);
    return change((draft) => {
      applyPage(findInWindows(draft, binding.id).node, tab, placeholderBase);
      tabs.delete(removed);
      tabs.set(added, tabBinding(binding.id, tab));
    }, { bindings: true });
  }

  function openWindow(window) {
    const id = nativeIdFor(windows, window?.id);
    if (id === undefined || closing.has(id)) throw new Error('Expected an open window.');
    return id;
  }

  function openTab(id, windowId) {
    const nativeId = nativeIdFor(tabs, id);
    if (tabs.get(nativeId)?.windowId !== windowId) throw new Error('Expected an open tab.');
    return nativeId;
  }

  async function duplicateItems(current, ids, confirmedCount) {
    const matches = [...new Set(ids)].map((id) => findInWindows(current, id));
    if (!matches.length || matches.some((match) => !match || match.node.kind === 'tree') ||
        (matches.length > 1 && matches.some(({ node }) => node.kind !== 'tab'))) {
      throw new Error('Choose a folder or one or more tabs to duplicate.');
    }
    const originals = new Map();
    for (const { node, window } of matches) {
      const windowId = openWindow(window);
      for (const tab of tabsInOrder([node])) originals.set(tab.id, openTab(tab.id, windowId));
    }
    const count = originals.size;
    const preferences = normalizePreferences(await browser.storage.local.get('duplicateThreshold'));
    if (count !== confirmedCount && needsConfirmation('duplicate', count, preferences)) return { confirmDuplicate: count };

    let failures = 0;
    const copies = new Map();
    async function copyNode(original) {
      if (original.kind === 'folder') {
        const folder = createFolder(original.name);
        folder.expanded = original.expanded;
        for (const child of original.children) {
          const copy = await copyNode(child);
          if (copy) folder.children.push(copy);
        }
        return folder;
      }
      const tab = await browser.tabs.duplicate(originals.get(original.id)).catch(() => null);
      if (!tab) {
        failures++;
        return;
      }
      if (tab.discarded) await browser.tabs.reload(tab.id).catch(() => { failures++; });
      const copy = createTab({ url: browserTabUrl(tab) || original.url, title: original.title,
        restoredOrCopied: true, lastAccessed: tab.lastAccessed });
      copy.customName = original.customName;
      copies.set(copy.id, tab);
      return copy;
    }

    const roots = [];
    for (const { node } of matches) {
      const copy = await copyNode(node);
      if (copy) roots.push({ source: node.id, copy });
    }
    if (!roots.length || (count && !copies.size)) throw new Error('Arbora could not duplicate the tabs.');
    const rename = roots[0].copy.kind === 'folder' ? roots[0].copy.id : undefined;
    let reveal;
    await change((draft) => {
      for (const { source, copy } of roots) {
        const { window, siblings, index, parents } = findInWindows(draft, source);
        siblings.splice(index + 1, 0, copy);
        if (rename) expandPath(window, parents);
        for (const node of tabsInOrder([copy])) {
          const tab = copies.get(node.id);
          tabs.set(tab.id, tabBinding(node.id, tab));
          if (tab.active) {
            expandAndActivate(window, node.id);
            reveal = node.id;
          }
        }
      }
    }, { bindings: true, reveal: () => reveal });
    return { rename, ...(failures && { error: 'Arbora could not duplicate or load all the tabs.' }) };
  }

  async function groupTabs(current, anchorId, ids) {
    const selected = new Set(ids);
    const anchor = findInWindows(current, anchorId);
    if (anchor?.node.kind !== 'tab' || !selected.has(anchorId) || selected.size < 2) {
      throw new Error('Choose two or more tabs to put in a folder.');
    }
    if (anchor.parents.length > MAX_FOLDER_DEPTH) throw new RangeError(FOLDER_DEPTH_ERROR);
    const destination = openWindow(anchor.window);
    const ordered = current.windows.flatMap((window) => [...tabsInOrder(window.trees)]
      .filter(({ id }) => selected.has(id)).map(({ id }) => ({ id, windowId: openWindow(window) })));
    if (ordered.length !== selected.size) throw new Error('Some selected tabs are no longer open.');
    for (const item of ordered) item.nativeId = openTab(item.id, item.windowId);

    const moved = new Map();
    for (const { id, nativeId, windowId } of ordered) {
      if (windowId === destination) continue;
      const tab = await browser.tabs.move(nativeId, { windowId: destination, index: -1 }).catch(() => null);
      if (tab) moved.set(id, tab);
    }
    const folder = createFolder('New Folder');
    let failures = 0;
    await change((draft) => {
      const { window, index, siblings, parents } = findInWindows(draft, anchorId);
      siblings.splice(index, 0, folder);
      expandPath(window, parents);
      for (const { id, nativeId, windowId } of ordered) {
        const match = findInWindows(draft, id);
        if (windowId === destination) {
          match.siblings.splice(match.index, 1);
          folder.children.push(match.node);
        } else if (moved.has(id)) {
          relocateTab(match, window, folder, folder.children.length, moved.get(id));
        } else {
          failures++;
          continue;
        }
        delete tabs.get(nativeId).awaitingFirstCommit;
      }
    }, { bindings: true });
    return { rename: folder.id, ...(failures && { error: 'Arbora could not move all the selected tabs.' }) };
  }

  // MO1/DD3: validate the whole placement before moving native tabs. The existing attachment
  // listener sees the updated bindings after this queued command and leaves the chosen layout alone.
  async function moveItems(current, ids, targetId, position) {
    const sources = moveSources(current, ids);
    const target = findItem(current, targetId);
    const plan = planMove(sources, target, position);
    if (!plan.allowed) throw new Error(plan.message ?? 'These items cannot be moved here.');
    const destination = openWindow(target.window);
    const originals = new Map();
    for (const { window, node } of sources) {
      const windowId = openWindow(window);
      for (const { id } of tabsInOrder([node])) originals.set(id, { windowId, nativeId: openTab(id, windowId) });
    }

    const transfers = new Map();
    for (const [id, { windowId, nativeId }] of originals) {
      if (windowId === destination) continue;
      const moved = await browser.tabs.move(nativeId, { windowId: destination, index: -1 }).catch(() => null);
      if (!moved) {
        // Native moves can fail after another tab has already left (even closing its source window).
        // Keep the remaining layout intact and account for every tab the browser did transfer.
        for (const tab of transfers.values()) await attachTab(tab);
        throw new Error('Arbora could not move all the selected tabs.');
      }
      transfers.set(id, moved);
    }
    await change((draft) => {
      const to = findItem(draft, targetId);
      applyMove(moveSources(draft, ids), to, position);
      for (const [id, { nativeId }] of originals) {
        if (transfers.has(id)) recordTransfer(transfers.get(id), to.window);
        delete tabs.get(nativeId).awaitingFirstCommit;
      }
    }, { bindings: Boolean(originals.size) });
  }

  // RM1-RM4: the open tabs of the chosen tabs, folders and Trees, in tree order, each with its browser ID.
  function openTabsOf(current, ids, { onlyTabs = false } = {}) {
    const found = new Map();
    for (const id of new Set(ids)) {
      const match = findInWindows(current, id);
      if (!match || (onlyTabs && match.node.kind !== 'tab')) throw new Error('Expected an open tab.');
      const windowId = openWindow(match.window);
      for (const tab of tabsInOrder([match.node])) found.set(tab.id, openTab(tab.id, windowId));
    }
    const order = [...tabsInOrder(current.windows.flatMap((window) => window.trees))];
    return order.filter(({ id }) => found.has(id)).map(({ id }) => ({ id, nativeId: found.get(id) }));
  }

  // CR1: close the native tabs, then file the folder and its subtree once. Queued browser events see
  // the bindings have already been removed. If the browser only closes some tabs, file those alone.
  async function closeFolderItem(current, id) {
    const match = findInWindows(current, id);
    if (match?.node.kind !== 'folder') throw new Error('Expected an open folder.');
    const natives = openTabsOf(current, [id]);
    const closedAt = Date.now();
    const removed = [];
    const sessionIds = new Map();
    for (const { nativeId, id: tabId } of natives) {
      try {
        await browser.tabs.remove([nativeId]);
      } catch {
        if (await browser.tabs.get(nativeId).catch(() => null)) continue;
      }
      removed.push({ nativeId, id: tabId });
      const ids = await sessions?.capture([findInWindows(current, tabId).node], Date.now());
      if (ids?.has(tabId)) sessionIds.set(tabId, ids.get(tabId));
    }
    const complete = removed.length === natives.length;
    if (!incognito && removed.length) {
      const windowId = openWindow(match.window);
      const owner = await browser.windows.get(windowId, { populate: true }).catch(() => null);
      if (!owner || owner.tabs?.length === 0) {
        // MW5: leave the live hierarchy intact so the window close can restore it as a whole.
        closingFolderSessions.set(windowId, sessionIds);
        return;
      }
    }
    const timestamp = new Date(closedAt).toISOString();
    await change((draft) => {
      if (complete && !incognito) closeFolder(draft, findInWindows(draft, id), timestamp, sessionIds);
      else {
        for (const { id } of removed) removeManagedTab(draft, findInWindows(draft, id), timestamp, sessionIds.get(id));
        if (complete) {
          const { siblings, index } = findInWindows(draft, id);
          siblings.splice(index, 1);
        }
      }
      for (const { nativeId } of removed) tabs.delete(nativeId);
    }, { bindings: true });
    if (!complete) throw new Error("Arbora couldn't close every tab in this folder.");
  }

  async function restoreTabWithHistory(node, priorActive) {
    const restored = await sessions.restore(node);
    if (restored) {
      const previous = priorActive.get(restored.windowId);
      if (previous !== undefined && previous !== restored.id) {
        await browser.tabs.update(previous, { active: true }).catch(() => {});
      }
    }
    return restored;
  }

  async function discardRestoredTab(id) {
    discardedRestores.add(id);
    try {
      await browser.tabs.remove(id);
    } catch (error) {
      discardedRestores.delete(id);
      throw error;
    }
  }

  async function openClosedTab(node, windowId, priorActive) {
    const restored = await restoreTabWithHistory(node, priorActive);
    if (restored) {
      if (restored.windowId === windowId) return restored;
      try {
        return await browser.tabs.move(restored.id, { windowId, index: -1 });
      } catch {
        const current = await browser.tabs.get(restored.id).catch(() => null);
        if (current?.windowId === windowId) return current;
        if (current) await discardRestoredTab(restored.id);
      }
    }
    return browser.tabs.create({ windowId, url: node.url, active: false });
  }

  async function reopenTabs(nodes, windowId, priorActive, opened, pace) {
    for (const node of tabsInOrder(nodes)) {
      if (pace && !await pace.before()) break;
      try {
        const tab = await openClosedTab(node, windowId, priorActive);
        opened.set(node.id, tab);
        pace?.advance(tab.id);
      } catch {
        // Failed and cancelled tabs stay in Closed.
        pace?.advance();
      }
    }
  }

  async function openWindowWithClosedTab(node, priorActive) {
    // --D-- TH3 / LT3: open the window with the restored native tab when its history is available.
    const restored = await restoreTabWithHistory(node, priorActive);
    if (restored) {
      const native = await browser.windows.create({ tabId: restored.id, focused: false }).catch(() => null);
      if (native) return native;
      if (await browser.tabs.get(restored.id).catch(() => null)) await discardRestoredTab(restored.id);
    }
    return browser.windows.create({ url: node.url, focused: false });
  }

  async function activateRestored(tab, windowId, focusWindow) {
    if (tab) await browser.tabs.update(tab.id, { active: true }).catch(() => {});
    if (focusWindow) await browser.windows.update(windowId, { focused: true }).catch(() => {});
  }

  function bindReopened(draft, opened, activeTabs) {
    const activeIds = new Set(activeTabs.map(({ id }) => id));
    let activated;
    for (const [id, tab] of opened) {
      tabs.set(tab.id, tabBinding(id, tab));
      emptiedByMove.delete(tab.windowId);
      if (!activeIds.has(tab.id)) continue;
      const match = findInWindows(draft, id);
      expandAndActivate(match.window, id);
      activated = id;
    }
    return activated;
  }

  async function reopen(original, nodes, windowId, priorActive, active, pace) {
    const opened = new Map();
    await reopenTabs(nodes, windowId, priorActive, opened, pace);
    if (!opened.size && pace?.stopped) return false;
    if (active && opened.size) await activateRestored(opened.values().next().value, windowId, true);
    const nativeActive = await browser.tabs.query({ active: true });
    let reveal;
    await change((draft) => {
      original(draft, opened);
      reveal = bindReopened(draft, opened, nativeActive);
      dropEmptyClosedGroups(draft);
    }, { bindings: true, reveal: () => active ? reveal : undefined });
    return opened.size < [...tabsInOrder(nodes)].length;
  }

  async function reopenWindow(group, key, active, priorActive, pace) {
    const trees = group.items.filter(({ kind }) => kind === 'tree');
    const nodes = [...tabsInOrder(trees)];
    const opened = new Map();
    let native;
    for (const [index, node] of nodes.entries()) {
      if (pace && !await pace.before()) return false;
      native = await openWindowWithClosedTab(node, priorActive).catch(() => null);
      pace?.advance(native?.tabs?.[0]?.id);
      if (!native) continue; // CL4: try the next tab; this one remains in Closed.
      opened.set(node.id, native.tabs[0]);
      priorActive.set(native.id, native.tabs[0].id);
      await reopenTabs(nodes.slice(index + 1), native.id, priorActive, opened, pace);
      break;
    }
    const failed = opened.size < nodes.length;
    // If no tab can open, keep the window's native blank tab bound in its Default Tree.
    const empty = !native;
    native ??= await browser.windows.create({ url: 'about:blank', focused: false });
    const first = opened.get(group.closedWindow.active) ?? opened.values().next().value;
    await activateRestored(first, native.id, active);
    const nativeActive = await browser.tabs.query({ active: true });
    let reveal;
    await change((draft) => {
      const restored = restoreClosedWindow(draft, closedGroup(draft, key), opened, empty ? native.tabs[0] : null);
      windows.set(native.id, restored.id);
      reveal = bindReopened(draft, opened, nativeActive);
      dropEmptyClosedGroups(draft);
    }, { bindings: true, reveal: () => active ? reveal : undefined });
    return failed;
  }

  // Session Management Layout ED5 / ED9 New Window: open Trees from a session in one new, focused window,
  // with their folders, the same way a closed window is reopened (CL4). Nothing else is closed or changed.
  async function openTreesWindow(trees, { synced = false } = {}) {
    if (!Array.isArray(trees) || !trees.length || trees.some((tree) => tree?.kind !== 'tree')) {
      throw new TypeError('Expected the Trees to open.');
    }
    // The window opens with the first tab itself, so no unbound placeholder tab exists: a placeholder's
    // creation event would run after this command and insert it next to the active tab until it closes.
    const sourceTabs = [...tabsInOrder(trees)];
    const openUrl = (node) => synced ? syncedTarget(node) : node.url;
    const nodes = synced ? sourceTabs.filter((node) => syncedTarget(node)) : sourceTabs;
    restoring = true;
    try {
      let native;
      let firstIndex = 0;
      if (synced) {
        for (; firstIndex < nodes.length; firstIndex++) {
          native = await browser.windows.create({ url: openUrl(nodes[firstIndex]), focused: true }).catch(() => null);
          if (native) break;
        }
      }
      native ??= await browser.windows.create({ url: (nodes[firstIndex] && openUrl(nodes[firstIndex])) || 'about:blank', focused: true });
      const [first] = native.tabs;
      const opened = new Map(nodes[firstIndex] ? [[nodes[firstIndex].id, first]] : []);
      let complete = true;
      if (synced) {
        // NS5 / YO: synced background tabs open as pending tabs and are registered later (session change 2).
        T.start('synced', { into: 'new window', tabs: nodes.length });
        await openRecorded(nodes.slice(firstIndex + 1), openUrl,
          (node, url) => browser.tabs.create({ windowId: native.id, url, active: false }), opened);
      } else {
        complete = await openSeries('Opening saved tabs', nodes.slice(firstIndex + 1), async node => {
          try {
            const tab = await browser.tabs.create({ windowId: native.id, url: openUrl(node), active: false });
            opened.set(node.id, tab);
            return tab;
          } catch {
            // Bind the tabs that did open.
          }
        });
      }
      const failed = opened.size < sourceTabs.length;
      const nativeActive = await browser.tabs.query({ active: true });
      await change((draft) => {
        // An empty part opens with the window's blank tab in its Default Tree (DT1).
        const window = restoreClosedWindow(draft, { closedWindow: {}, items: structuredClone(trees) }, opened,
          opened.size ? null : first);
        windows.set(native.id, window.id);
        bindReopened(draft, opened, nativeActive);
        if (synced) {
          // YO8: a placeholder tab shows the original title, not the page's own title.
          for (const id of opened.keys()) {
            const { node } = findInWindows(draft, id);
            const original = placeholderBase && readPlaceholderUrl(node.url, placeholderBase);
            if (original) node.title = original.title || original.address;
          }
          const markUnread = (items) => items.forEach((item) => {
            if (item.kind === 'tab') item.unread = item.id !== window.active;
            else markUnread(item.children ?? []);
          });
          markUnread(window.trees);
        }
      }, { bindings: true });
      if (T.active('synced')) {
        T.mark('synced: Trees shown', { rows: opened.size });
        if (![...tabs.values()].some(({ pending, demand }) => pending && !demand) && !registration.running) T.end('nothing to load');
      }
      if (complete && failed) throw new Error("Arbora couldn't open every tab.");
    } finally {
      restoring = false;
    }
  }

  // Open background tabs in order, PENDING_BATCH at a time, without waiting for their pages: web pages as
  // pending tabs, registered later (session change 2). Arbora binds these tabs itself, so their creation
  // events add no rows. Fills and returns `opened` (node ID → tab, in node order).
  async function openRecorded(nodes, urlOf, create, opened = new Map()) {
    const commits = watchCommits();
    let creating = Promise.resolve();
    try {
      await bindRows(nodes, async (node) => {
        // Session change 2: a web page opens first as a pending tab and is registered later; nothing waits
        // for a page here.
        const url = firstAddress(urlOf(node), node.title);
        const started = performance.now();
        const made = creating.then(() => create(node, url));
        creating = made.catch(() => {});
        const tab = await made.catch(() => null);
        // A tab that fails to open is left out; the caller tells the user.
        if (!tab) return;
        sessionOpened.add(tab.id);
        opened.set(node.id, tab);
        const placeholder = url !== urlOf(node);
        if (placeholder) T.placeholderCreated(tab.id);
        T.mark(`tab created (${placeholder ? 'placeholder' : 'loaded'})`, { tab: true, ms: since(started), tabId: tab.id });
        return tab;
      }, node => canWaitAsPending(urlOf(node)));
      T.mark('synced: all tabs created', { tabs: opened.size });
    } finally {
      commits.stop();
    }
    return opened;
  }

  async function syncedPlacement(nativeWindowId) {
    const nativeWindow = await browser.windows.get(nativeWindowId).catch(() => null);
    const modelWindowId = windows.get(nativeWindowId);
    if (!normal(nativeWindow) || !modelWindowId) throw new Error('This window is no longer open.');
    const [activeTab] = await browser.tabs.query({ windowId: nativeWindowId, active: true });
    return { modelWindowId, anchorId: tabs.get(activeTab?.id)?.id,
      index: Number.isInteger(activeTab?.index) ? activeTab.index + 1 : -1 };
  }

  function insertSyncedBelowActive(window, anchorId, copies) {
    const anchor = findNode(window.trees, anchorId ?? window.active);
    const siblings = anchor?.siblings ?? window.trees.find(({ isDefault }) => isDefault).children;
    siblings.splice(anchor ? anchor.index + 1 : siblings.length, 0, ...copies);
  }

  // 5: a page that already waits loose in Dynamic moves into the new Tree or folder instead of opening twice.
  // Tabs in the user's own Trees stay where they are, and a second copy opens.
  function looseInDynamic(modelWindowId, sourceTabs) {
    const window = snapshot().windows.find(({ id }) => id === modelWindowId);
    const loose = (window?.trees.find(({ isDefault }) => isDefault)?.children ?? []).filter((node) => node.kind === 'tab');
    const taken = new Set();
    const reuse = new Map();
    for (const node of sourceTabs) {
      if (!node.url) continue;
      const key = duplicateKey(node.url, node.title);
      const found = loose.find((tab) => !taken.has(tab.id) && duplicateKey(tab.url, tab.title) === key) ??
        loose.find((tab) => !taken.has(tab.id) && tab.url === node.url);
      if (found) { taken.add(found.id); reuse.set(node.id, found.id); }
    }
    return reuse;
  }

  // Restore > Add owns a single pool for the entire device, including all
  // source windows. Each real tab can satisfy just one occurrence of a URL.
  async function mergeSynced(items, sourceTabs, nativeWindowId, modelWindowId, targetId) {
    if (incognito) throw new Error('Private windows cannot restore synced tabs.');
    const current = snapshot();
    const destination = current.windows.find(w => w.id === modelWindowId);
    const parent = targetId && findNode(destination.trees, targetId);
    const depth = parent ? parent.parents.length + 1 : items[0].kind === 'folder' ? 1 : 0;
    function validate(nodes, level) {
      for (const node of nodes) {
        if (node.kind === 'tab') continue;
        if (level > MAX_FOLDER_DEPTH) throw new Error(FOLDER_DEPTH_ERROR);
        validate(node.children, level + 1);
      }
    }
    validate(items, depth);

    const byUrl = new Map();
    const normalWindows = (await getNativeWindows()).filter(w =>
      normal(w) && windows.has(w.id) && !closing.has(w.id));
    if (!normalWindows.some(w => w.id === nativeWindowId)) throw new Error('This window is no longer open.');
    normalWindows.sort((a,b) => Number(b.id === nativeWindowId) - Number(a.id === nativeWindowId));
    const address = tab => browserTabUrl({url:tab.pendingUrl || tab.url});
    for (const owner of normalWindows) {
      for (const tab of browserTabsInOrder(owner)) {
        const binding = tabs.get(tab.id);
        if (!tracksTab(tab) || binding?.windowId !== owner.id || detached.has(tab.id)) continue;
        const url = address(tab);
        if (!url) continue;
        if (!byUrl.has(url)) byUrl.set(url, []);
        byUrl.get(url).push({id:binding.id, tab});
      }
    }
    const chosen = new Map(), missing = [], opened = new Map();
    const transfers = [];
    let failures = 0;
    restoring = true;
    try {
      for (const node of sourceTabs) {
        const match = byUrl.get(node.url)?.shift();
        if (!match) {
          if (syncedTarget(node)) missing.push(node);
          else failures++;
          continue;
        }
        if (match.tab.windowId !== nativeWindowId) {
          // Never open a second copy if a native move is refused.
          try {
            const live = await browser.tabs.get(match.tab.id);
            if (!tracksTab(live) || live.windowId !== match.tab.windowId || address(live) !== node.url) {
              failures++;
              continue;
            }
            const moved = await browser.tabs.move(live.id, {windowId:nativeWindowId, index:-1});
            if (moved?.id !== live.id || moved.windowId !== nativeWindowId) { failures++; continue; }
            transfers.push(moved);
          } catch { failures++; continue; }
        }
        chosen.set(node.id, match.id);
      }
      // Keep foreground and hibernation state intact. Only missing pages enter
      // the existing placeholder and resource-aware registration pipeline.
      if (missing.length) {
        T.start('synced', {into:'current session', tabs:missing.length});
        await openRecorded(missing, syncedTarget,
          (_,url) => browser.tabs.create({windowId:nativeWindowId, url, active:false}), opened);
      }
      await change(draft => {
        const win = draft.windows.find(w => w.id === modelWindowId);
        const reused = new Map();
        for (const [sourceId, localId] of chosen) {
          const match = findInWindows(draft,localId);
          if (!match) { failures++; continue; }
          // A local reparent is not a close or deactivation.
          if (match.window === win) match.siblings.splice(match.index,1);
          else removeTab(match);
          reused.set(sourceId,match.node);
        }
        function mergeInto(nodes, siblings) {
          for (const node of nodes) {
            if (node.kind === 'tab') {
              const existing = reused.get(node.id);
              if (existing) siblings.push(existing);
              else if (opened.has(node.id)) {
                const native = opened.get(node.id);
                const copy = {...node, id:crypto.randomUUID(), unread:true};
                siblings.push(copy);
                tabs.set(native.id,tabBinding(copy.id,native));
              }
              continue;
            }
            let branch = siblings.find(child => child.kind === node.kind &&
              !child.isDefault && child.name === node.name);
            if (!branch) {
              branch = {...node,id:crypto.randomUUID(),children:[]};
              siblings.push(branch);
            }
            mergeInto(node.children,branch.children);
          }
        }
        const place = targetId && findNode(win.trees,targetId);
        mergeInto(items, place ? place.node.children : items[0].kind === 'tree' ? win.trees : win.trees[0].children);
        for (const tab of transfers) recordTransfer(tab,win);
      }, {bindings:true, waitForSave:true});
      if (missing.length && T.active('synced')) {
        T.mark('synced: Trees shown', { rows: opened.size, reused: chosen.size });
        if (![...tabs.values()].some(({ pending, demand }) => pending && !demand) && !registration.running) T.end('nothing to load');
      }
      if (failures || opened.size < missing.length) throw new Error('Some synced tabs could not be moved or opened.');
    } finally {
      restoring = false;
    }
  }

  // `targetId`: the Tree or folder the user chose for a synced or saved folder (5: a folder asks where).
  async function openSyncedItems(items, nativeWindowId, targetId, merge = false) {
    if (!Array.isArray(items) || !items.length || items.some((item) => !['tree', 'folder'].includes(item?.kind))) {
      throw new TypeError('Expected a synced Tree or folder.');
    }
    const { modelWindowId, anchorId, index } = await syncedPlacement(nativeWindowId);
    if (targetId !== undefined) {
      const place = findInWindows(snapshot(), targetId);
      if (!place || place.node.kind === 'tab' || place.window.id !== modelWindowId) throw new Error('Choose a Tree or folder in this window.');
    }
    const sourceTabs = [...tabsInOrder(items)];
    if (merge) return mergeSynced(items, sourceTabs, nativeWindowId, modelWindowId, targetId);
    const reuse = looseInDynamic(modelWindowId, sourceTabs);
    const opened = new Map();
    restoring = true;
    try {
      const openable = sourceTabs.filter((node) => !reuse.has(node.id) && syncedTarget(node));
      const at = (node) => (items[0].kind === 'folder' && index >= 0 ? { index: index + openable.indexOf(node) } : {});
      let next = 0;
      // The first tab that opens is the active one; the rest open in the background.
      for (; next < openable.length && !opened.size; next++) {
        const node = openable[next];
        try {
          opened.set(node.id, await browser.tabs.create({ windowId: nativeWindowId, url: syncedTarget(node), ...at(node), active: true }));
        } catch { /* Keep the rest of the synced item available if one tab fails. */ }
      }
      // NS5 / YO: background tabs open as pending tabs and are registered later (session change 2).
      T.start('synced', { into: 'this window', tabs: openable.length });
      await openRecorded(openable.slice(next), syncedTarget,
        (node, url) => browser.tabs.create({ windowId: nativeWindowId, url, ...at(node), active: false }), opened);
      const firstId = opened.keys().next().value;
      const cloned = new Map();
      let moved = 0;
      await change((draft) => {
        const window = draft.windows.find(({ id }) => id === modelWindowId);
        if (!window) throw new Error('This window is no longer open.');
        const dynamic = window.trees.find(({ isDefault }) => isDefault);
        const take = (id) => {
          const at = dynamic ? dynamic.children.findIndex((node) => node.id === id) : -1;
          return at < 0 ? null : dynamic.children.splice(at, 1)[0];
        };
        function clone(node) {
          if (node.kind === 'tab' && reuse.has(node.id)) {
            const existing = take(reuse.get(node.id));
            if (existing) { moved++; cloned.set(node.id, existing.id); }
            return existing;
          }
          const copy = { ...node, id: crypto.randomUUID() };
          if (node.kind === 'tab') {
            if (!opened.has(node.id)) return null;
            copy.unread = node.id !== firstId;
            cloned.set(node.id, copy.id);
          } else copy.children = node.children.map(clone).filter(Boolean);
          return copy;
        }
        const copies = items.map(clone);
        const place = targetId === undefined ? null : findInWindows(draft, targetId);
        if (copies[0].kind === 'tree') window.trees.push(...copies);
        else if (place?.node.children) {
          place.node.children.push(...copies);
          place.node.expanded = true;
        } else insertSyncedBelowActive(window, anchorId, copies);
        for (const [sourceId, tab] of opened) tabs.set(tab.id, tabBinding(cloned.get(sourceId), tab));
        if (opened.size) expandAndActivate(window, cloned.get(firstId));
      }, { bindings: true });
      if (T.active('synced')) {
        T.mark('synced: Trees shown', { rows: opened.size });
        if (![...tabs.values()].some(({ pending, demand }) => pending && !demand) && !registration.running) T.end('nothing to load');
      }
      if (opened.size + moved < sourceTabs.length) throw new Error("Arbora couldn't open every tab.");
    } finally {
      restoring = false;
    }
  }

  async function openSyncedTabs(sourceTabs, nativeWindowId, active = true) {
    if (!Array.isArray(sourceTabs) || !sourceTabs.length) {
      throw new TypeError('Expected synced tabs to open.');
    }
    const { modelWindowId, anchorId, index } = await syncedPlacement(nativeWindowId);
    const opened = [];
    restoring = true;
    try {
      const complete = await openSeries('Opening selected tabs', sourceTabs, async source => {
        const url = syncedTarget(source);
        if (!url) return;
        const foreground = active && !opened.length;
        try {
          const native = await browser.tabs.create({ windowId: nativeWindowId, url, active: foreground,
            index: index < 0 ? index : index + opened.length });
          const tab = createTab({ url: typeof source.url === 'string' ? source.url : '',
            title: source.title ?? source.url ?? '', active: foreground });
          tab.customName = source.customName ?? null;
          opened.push({ native, tab });
          return native;
        } catch { /* Other selected tabs can still open if one URL fails. */ }
      });
      if (opened.length) await change((draft) => {
        const window = draft.windows.find(({ id }) => id === modelWindowId);
        if (!window) throw new Error('This window is no longer open.');
        // 5: a tab opened from Synced tabs or a session goes to Dynamic.
        const dynamic = window.trees.find(({ isDefault }) => isDefault);
        if (dynamic) dynamic.children.push(...opened.map(({ tab }) => tab));
        else insertSyncedBelowActive(window, anchorId, opened.map(({ tab }) => tab));
        for (const { native, tab } of opened) tabs.set(native.id, tabBinding(tab.id, native));
        if (active) expandAndActivate(window, opened[0].tab.id);
      }, { bindings: true });
      if (complete && opened.length < sourceTabs.length) throw new Error("Arbora couldn't open every selected tab.");
    } finally {
      restoring = false;
    }
  }

  function closedGroup(current, key) {
    return current.closed.groups[closedGroupKeys(current.closed.groups).indexOf(key)];
  }

  function dropEmptyClosedGroups(draft) {
    draft.closed.groups = draft.closed.groups.filter((group) => group.closedWindow || group.items.length);
  }

  async function needsTabConfirmation(type, count, confirmedCount) {
    const preferences = normalizePreferences(await browser.storage.local.get(['closeThreshold', 'confirmTabActions']));
    return needsConfirmation(type, count, preferences) && confirmedCount !== count;
  }

  async function restoreClosed(current, { ids = [], groupKey, targetId, position, active, confirmedCount }) {
    const sources = closedSources(current.closed.groups, ids);
    const group = groupKey && closedGroup(current, groupKey);
    if (groupKey ? !group?.closedWindow : !sources.length) throw new Error('These items are no longer in Closed.');
    const count = targetId ? countTabs(sources.map(({ node }) => node))
      : current.closed.groups.reduce((total, entry) => {
        const selected = sources.filter(({ group: owner }) => owner === entry).map(({ node }) => node);
        if (group !== entry && !selected.length) return total;
        return total + countTabs(entry.closedWindow ? entry.items : selected);
      }, 0);
    if (await needsTabConfirmation('restore-closed', count, confirmedCount)) return { confirmTabs: { action: 'Reopen', count } };
    const priorActive = new Map((await browser.tabs.query({ active: true })).map(({ windowId, id }) => [windowId, id]));
    const priorFocus = focused;
    let failed = false;
    const pace = await pacing('Reopening tabs', count);
    restoring = true;
    try {
      if (targetId) {
        const target = findItem(current, targetId);
        const plan = planClosedDrop(current, ids, target, position);
        if (!plan.allowed) throw new Error(plan.message ?? 'This item cannot be dropped here.');
        failed = await reopen((draft, opened) => {
          const destination = planClosedDrop(draft, ids, findItem(draft, targetId), position);
          restoreClosedItems(draft, sources.map(({ node }) => node.id), undefined, opened, destination);
        }, sources.map(({ node }) => node), openWindow(target.window), priorActive, false, pace);
      } else {
        const keys = closedGroupKeys(current.closed.groups);
        for (const [index, entry] of current.closed.groups.entries()) {
          const selected = sources.filter(({ group }) => group === entry).map(({ node }) => node);
          if (pace?.stopped) break;
          if (group !== entry && !selected.length) continue;
          if (entry.closedWindow) {
            if (await reopenWindow(entry, keys[index], active, priorActive, pace)) failed = true;
          } else {
            const window = current.windows.find(({ id }) => id === entry.windowRef);
            if (await reopen((draft, opened) => {
              const destination = draft.windows.find(({ id }) => id === window.id);
              restoreClosedItems(draft, selected.map(({ id }) => id), destination, opened);
            }, selected, openWindow(window), priorActive, active, pace)) failed = true;
          }
        }
      }
    } finally {
      if (!active && priorFocus !== undefined) {
        await browser.windows.update(priorFocus, { focused: true }).catch(() => {});
      }
      restoring = false;
      await pace?.finish();
    }
    if (failed && !pace?.stopped) throw new Error("Arbora couldn't reopen every tab. Those tabs are still in Closed.");
  }

  async function deleteClosed(current, { ids = [], groupKey, confirmedCount }) {
    const group = groupKey && closedGroup(current, groupKey);
    const sources = closedSources(current.closed.groups, ids);
    if (groupKey ? !group?.closedWindow : !sources.length) throw new Error('These items are no longer in Closed.');
    const count = countClosedItems(group ? group.items : sources.map(({ node }) => node));
    if (await needsTabConfirmation('delete-closed', count, confirmedCount)) return { confirmDelete: count };
    await change((draft) => {
      if (group) {
        draft.closed.groups.splice(closedGroupKeys(draft.closed.groups).indexOf(groupKey), 1);
      } else {
        for (const { nodes, node } of closedSources(draft.closed.groups, ids)) nodes.splice(nodes.indexOf(node), 1);
      }
      dropEmptyClosedGroups(draft);
    });
  }

  // Keep resource waits off the live-state queue. Only validation and each
  // individual browser command need serialization with panel and native events.
  async function wakeTabs({ids, confirmedCount}) {
    const plan = await enqueue(async () => {
      if (waking) throw new Error('A wake operation is already in progress.');
      const open = snapshot();
      const discarded = ids.filter(id => (open.tabDisplay[id]?.pending || open.tabDisplay[id]?.discarded) && findInWindows(open, id));
      const targets = openTabsOf(open, discarded, {onlyTabs:true});
      if (await needsTabConfirmation('wake-tabs', targets.length, confirmedCount)) {
        return {confirmTabs:{action:'Wake', count:targets.length}};
      }
      waking = true;
      return {targets, generation:restoreGeneration};
    }, false);
    if (plan.confirmTabs) return plan;
    try {
      let failed = false;
      await openSeries('Waking tabs', plan.targets, ({id, nativeId}) => enqueue(async () => {
        if (plan.generation !== restoreGeneration || tabs.get(nativeId)?.id !== id) return;
        try {
          const tab = await browser.tabs.get(nativeId);
          if (!tab || tab.active) return;
          const page = readPendingUrl(tab.pendingUrl || tab.url);
          if (page) await browser.tabs.update(nativeId, {url:page.address});
          else if (tab.discarded) await browser.tabs.reload(nativeId);
          else return; // Already woken manually while waiting.
          return {id:nativeId};
        } catch {
          if (tabs.get(nativeId)?.id === id) failed = true;
        }
      }, false), () => plan.generation !== restoreGeneration);
      if (failed) throw new Error("Arbora couldn't wake every requested tab.");
    } finally {
      waking = false;
    }
  }

  async function run({
    type, tabId, parentId, index, url, active, name, ids, confirmedCount, target: targetId, position, groupKey, key, value, trees, synced,
    items, targetNativeWindowId, placeId, merge, tabs: syncedTabs, receivedAt,probe,
  }) {
    if (incognito && ['set-view-visibility', 'restore-closed', 'delete-closed', 'open-trees-window', 'open-private-window'].includes(type)) {
      throw new Error('This action is unavailable.');
    }
    if (type === 'set-view-visibility') {
      const stored = await browser.storage.local.get('views');
      const views = normalizeViewVisibility(stored.views);
      if (!Object.hasOwn(views, key) || typeof value !== 'boolean') throw new TypeError('Invalid Views setting.');
      return browser.storage.local.set({ views: { ...views, [key]: value } });
    }
    const current = state.snapshot();
    if (type === 'restore-closed') return restoreClosed(current, { ids, groupKey, targetId, position, active, confirmedCount });
    if (type === 'delete-closed') return deleteClosed(current, { ids, groupKey, confirmedCount });
    if (type === 'duplicate') return duplicateItems(current, ids ?? [tabId], confirmedCount);
    if (type === 'group-tabs') return groupTabs(current, tabId, ids);
    if (type === 'move-items') return moveItems(current, ids, targetId, position);
    if (type === 'new-window') return browser.windows.create(incognito ? { incognito: true } : {}).then(() => undefined);
    if (type === 'open-trees-window') return openTreesWindow(trees, { synced });
    if (type === 'open-synced-items') return openSyncedItems(items, targetNativeWindowId, placeId, merge);
    if (type === 'open-synced-tabs') return openSyncedTabs(syncedTabs, targetNativeWindowId, active);
    if (type === 'close-folder') {
      const folder = findInWindows(current, ids[0])?.node;
      if (folder?.kind !== 'folder') throw new Error('Expected an open folder.');
      const contents = folderContents(folder);
      if (await needsTabConfirmation(type, contents.tabs, confirmedCount)) {
        return { confirmClose: { folder: { name: folder.name }, ...contents } };
      }
      return closeFolderItem(current, ids[0]);
    }
    if (type === 'close-tabs' || type === 'close-other-duplicates') {
      let targets = ids, keepTitle;
      if (type === 'close-other-duplicates') {
        // DU5: close only tabs still at the address shown in the duplicate menu.
        const open = snapshot();
        const kept = findInWindows(open, tabId)?.node;
        if (!key || !kept || duplicateKey(kept.url, kept.title) !== key) return;
        keepTitle = kept.customName ?? (kept.title || kept.url);
        targets = ids.filter((id) => {
          const tab = findInWindows(open, id)?.node;
          return id !== tabId && tab?.kind === 'tab' && duplicateKey(tab.url, tab.title) === key;
        });
      }
      const natives = openTabsOf(current, targets, { onlyTabs: true }).map(({ nativeId }) => nativeId);
      if (natives.length && await needsTabConfirmation(type, natives.length, confirmedCount)) {
        return { confirmClose: { tabs: natives.length, total: natives.length, ...(keepTitle !== undefined && { keepTitle }) } };
      }
      return natives.length ? browser.tabs.remove(natives) : undefined;
    }
    if (type === 'show-in-tree') {
      if (!findInWindows(snapshot(), tabId)) return;
      return change((draft) => {
        const { window, parents } = findInWindows(draft, tabId);
        expandPath(window, parents);
      });
    }
    if (type === 'reload-items') {
      // Only tabs that are loaded: reloading a hibernated tab would wake it.
      const loaded = openTabsOf(current, ids).filter(({ nativeId }) => !tabs.get(nativeId).discarded);
      await Promise.all(loaded.map(({ nativeId }) => browser.tabs.reload(nativeId).catch(() => {})));
      return;
    }
    if (type === 'hibernate-items') {
      await Promise.all(openTabsOf(current, ids).map(({ nativeId }) => browser.tabs.discard(nativeId).catch(() => {})));
      return;
    }
    const target = parentId && findInWindows(current, parentId);
    if (parentId && !target?.node.children) throw new Error('Expected an open Tree or folder.');
    const match = tabId && findInWindows(current, tabId);
    const nativeId = tabId && nativeIdFor(tabs, tabId);
    if ((type !== 'open' || tabId) && (nativeId == null || match?.node.kind !== 'tab')) {
      throw new Error('Expected an open tab.');
    }
    const destination = type === 'open' || type === 'move' ? target ?? match : match;
    const windowId = openWindow(destination?.window);

    switch (type) {
      case 'open-private-window':
        if (await needsTabConfirmation('open', 1, confirmedCount)) return { confirmTabs: { action: 'Open', count: 1 } };
        return openPrivateWindow(match.node.url, browser);
      case 'activate': {
        if (!probe && await needsTabConfirmation(type, 1, confirmedCount)) return { confirmTabs: { action: 'Activate', count: 1 } };
        if(probe){
          if(probe.id!==measure.id || measure.has('activation_ms') || activationProbe?.run===probe.id)return;
          activationProbe={run:probe.id,start:probe.clickedAt,nativeId};
        }
        // v0.2 timing: a click on a row, from the queue to Vivaldi.
        if (receivedAt !== undefined) T.mark('worker: activate running', { tabId: nativeId, waitedInQueueMs: Math.round(performance.now() - receivedAt) });
        const started = performance.now();
        await browser.tabs.update(nativeId, { active: true });
        if (receivedAt !== undefined) T.mark('worker: tab made active', { tabId: nativeId, ms: Math.round(performance.now() - started) });
        await browser.windows.update(windowId, { focused: true });
        return;
      }
      case 'open': {
        if (await needsTabConfirmation(type, 1, confirmedCount)) return { confirmTabs: { action: 'Open', count: 1 } };
        const tab = await browser.tabs.create({
          windowId, ...(url !== undefined && { url }), ...(active !== undefined && { active }),
        });
        return addTab(tab, { after: tabId, parentId });
      }
      case 'close':
        if (await needsTabConfirmation('close-tabs', 1, confirmedCount)) return { confirmClose: { tabs: 1, total: 1 } };
        return browser.tabs.remove(nativeId);
      case 'rename':
        if (typeof name !== 'string') throw new TypeError('Expected a tab name.');
        return change((draft) => { findInWindows(draft, tabId).node.customName = name || null; });
      case 'reload':
        return browser.tabs.reload(nativeId);
      case 'hibernate':
        return browser.tabs.discard(nativeId).then(() => undefined);
      case 'move': {
        if (!match || !target) throw new Error('Expected a tab and its destination.');
        const sameParent = match.siblings === target.node.children;
        if (!Number.isSafeInteger(index) || index < 0 || index > target.node.children.length - Number(sameParent)) {
          throw new RangeError('Invalid destination position.');
        }
        if (match.window === target.window) {
          return change((draft) => {
            const from = findInWindows(draft, tabId);
            const to = findInWindows(draft, parentId);
            from.siblings.splice(from.index, 1);
            to.node.children.splice(index, 0, from.node);
          });
        }
        const moved = await browser.tabs.move(nativeId, { windowId, index: -1 });
        return attachTab(moved, { parentId, index });
      }
      default:
        throw new Error('Unknown Arbora action.');
    }
  }
}

function nativeIdFor(bindings, id) {
  for (const [nativeId, binding] of bindings) {
    if ((binding.id ?? binding) === id) return nativeId;
  }
}

function tabBinding(id, tab) {
  // --D-- HI1/LT15: use the browser's discarded flag, including on startup.
  const binding = { id, demand: Boolean(demandIdentity(tab.url) || demandIdentity(tab.pendingUrl)), windowId: tab.windowId, favIconUrl: tab.favIconUrl ?? '', discarded: !!tab.discarded };
  // NS5 (session change 2): the tab is still a pending placeholder page, waiting to be registered.
  if (readPendingUrl(tab.url || tab.pendingUrl)) binding.pending = true;
  return binding;
}

function applyPage(node, tab, placeholderBase) {
  // NS5 (session change 2): a pending tab keeps the saved page's address and title in the Trees.
  const pending = readPendingUrl(tab.url || tab.pendingUrl);
  if (pending) {
    if (tab.url !== undefined || tab.pendingUrl !== undefined) node.url = pending.address;
    if (!node.title && pending.title) node.title = pending.title;
    return;
  }
  if (tab.url !== undefined) node.url = tab.url || tab.pendingUrl || '';
  if (tab.title !== undefined) node.title = tab.title;
  // YO8: in the Trees a placeholder tab shows the original title, whatever the page reports while it loads.
  const original = placeholderBase && readPlaceholderUrl(node.url, placeholderBase);
  if (original && (tab.title !== undefined || tab.url !== undefined)) node.title = original.title || original.address;
}

function expandAndActivate(window, id) {
  const { parents } = findNode(window.trees, id);
  expandPath(window, parents);
  activateTab(window, id);
}

function expandPath(window, parents) {
  window.expanded = true;
  for (const parent of parents) parent.expanded = true;
}
