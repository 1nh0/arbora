/* Arbora for Android sync: the worker side. Wires the engine to the browser: tab changes schedule an
 * upload (10 s after changes settle, at most once a minute, YU1), an alarm wakes a stopped worker, and
 * the dashboard talks to it over its own message channel. Listeners are registered synchronously so
 * the browser can wake the worker for them. No network: the only place it writes is the sync folder. */
'use strict';
(() => {
  const CHANNEL = 'ArboraSyncV1';
  const UPLOAD_ALARM = 'arbora-sync-upload';
  const PAGES = ['dashboard.html', 'dashboard.html?popup'];
  const ACCESS = 'access.html'; // opened with ?do=…&back=…
  const ignore = () => {};
  const Engine = globalThis.ArboraSyncEngine;
  const Location = globalThis.ArboraSyncLocation;

  let engine = null;
  let timer;
  let scheduled;
  // AF: a burst of tab events reschedules the upload many times; log the first, then one summary line.
  let burst = null; // {count, lastInSeconds}
  function logScheduled(inSeconds) {
    if (burst) { burst.count += 1; burst.lastInSeconds = inSeconds; return; }
    burst = {count: 1, lastInSeconds: inSeconds};
    globalThis.ArboraDebug?.log('sync-upload-scheduled', {inSeconds});
  }
  function endBurst(reason) {
    if (burst?.count > 1) globalThis.ArboraDebug?.log('sync-upload-rescheduled', {times: burst.count - 1, lastInSeconds: burst.lastInSeconds, reason});
    burst = null;
  }

  async function schedule(due) {
    if (due === scheduled && (due === null || timer !== undefined)) return;
    scheduled = due;
    clearTimeout(timer);
    timer = undefined;
    if (due === null) {
      endBurst('cleared');
      await chrome.alarms?.clear(UPLOAD_ALARM);
      return;
    }
    logScheduled(Math.round((due - Date.now()) / 1000));
    // The timer handles the settle time while the worker is awake; a one-shot alarm can wake a stopped worker.
    await chrome.alarms?.create(UPLOAD_ALARM, {when: Math.max(due, Date.now() + 30000)});
    timer = setTimeout(runUpload, Math.max(0, due - Date.now()));
  }

  function runUpload() {
    endBurst('upload-start');
    clearTimeout(timer);
    timer = undefined;
    void getEngine().upload().catch(error => globalThis.ArboraDebug?.log('sync-upload-crashed', error));
  }

  function getEngine() {
    if (engine) return engine;
    if (typeof globalThis.ArboraAndroidLive !== 'function') {
      globalThis.ArboraDebug?.log('sync-engine-not-ready', {reason: 'tab reader not loaded'});
      throw Error('Sync: the tab reader is not available yet.');
    }
    engine = Engine.createEngine({
      store: globalThis.ArboraSyncStore.indexedDbStore(),
      openLocation: Location.open,
      getLive: () => globalThis.ArboraAndroidLive(),
      getTrees: () => typeof globalThis.ArboraAndroidTrees === 'function' ? globalThis.ArboraAndroidTrees() : null,
      appVersion: chrome.runtime.getManifest().version,
      schedule,
      notify: () => { void chrome.runtime.sendMessage({channel: CHANNEL, event: 'status-changed'}).catch(ignore); },
      unavailable: error => error instanceof Location.SyncLocationUnavailable,
    });
    return engine;
  }

  // AF debug: what the worker itself sees for the folder. Logged at worker start, on request from the page
  // (after it asks for access again) and shortly after tab events, only when the answer changes, to find
  // which event makes Vivaldi withdraw access.
  let workerPermissionSeen = null;
  let grantedAt = null;
  const eventsSinceProbe = {};
  let probeTimer;
  async function workerPermission() {
    try {
      const connection = await globalThis.ArboraSyncStore.indexedDbStore().connection();
      const directory = connection?.location?.directory;
      if (!connection) return 'not-connected';
      if (!directory || typeof directory.queryPermission !== 'function') return 'no-handle';
      return await directory.queryPermission({mode: 'readwrite'});
    } catch (error) { return 'error: ' + String(error?.name || error); }
  }
  async function probe(reason, always = false) {
    const permission = await workerPermission();
    const reasonCode = ['prompt','denied'].includes(permission) ? 'permission-' + permission :
      permission === 'no-handle' ? permission : ['error: NotAllowedError','error: SecurityError'].includes(permission) ? permission.slice(7) : null;
    if (reasonCode) globalThis.ArboraLogStore?.reportAccessLoss('worker-probe', reasonCode);
    const events = {...eventsSinceProbe};
    for (const key of Object.keys(eventsSinceProbe)) delete eventsSinceProbe[key];
    if (always || permission !== workerPermissionSeen) {
      const entry = {reason, from: workerPermissionSeen, to: permission, eventsBefore: events};
      // 0.9.2: when access changes, also record what happened just before it and how many Arbora pages are open,
      // to find the exact cause (suspect: the browser withdraws access when no Arbora page is open).
      if (workerPermissionSeen !== null && permission !== workerPermissionSeen) {
        entry.sinceGrantedSec = grantedAt === null ? null : Math.round((Date.now() - grantedAt) / 1000);
        try { entry.arboraPagesOpen = (await chrome.tabs.query({})).filter(t => String(t.url || t.pendingUrl || '').startsWith(chrome.runtime.getURL(''))).length; }
        catch (_) { entry.arboraPagesOpen = null; }
        entry.recent = globalThis.ArboraTabJournal?.recent?.() ?? [];
        globalThis.ArboraTabJournal?.note?.('folder-access-changed', {from: workerPermissionSeen, to: permission, reason,
          sinceGrantedSec: entry.sinceGrantedSec, arboraPagesOpen: entry.arboraPagesOpen, recent: entry.recent});
      }
      globalThis.ArboraDebug?.log(always ? 'folder-permission-worker' : 'folder-permission-worker-changed', entry);
    }
    if (permission === 'granted' && workerPermissionSeen !== 'granted') grantedAt = Date.now();
    workerPermissionSeen = permission;
    return permission;
  }
  function probeSoon(eventName) {
    eventsSinceProbe[eventName] = (eventsSinceProbe[eventName] || 0) + 1;
    clearTimeout(probeTimer);
    probeTimer = setTimeout(() => void probe('tab-events'), 1500);
  }

  function changed(options) {
    let current;
    try { current = getEngine(); } catch (_) { return; }
    void current.changed(options).catch(ignore);
  }

  // Any change to the open tabs may change the file; the engine decides if anything needs uploading.
  for (const name of ['onCreated', 'onUpdated', 'onRemoved', 'onMoved', 'onAttached', 'onDetached', 'onReplaced']) {
    chrome.tabs?.[name]?.addListener(() => { changed(); if (name !== 'onUpdated') probeSoon(name); });
  }
  chrome.tabs?.onActivated?.addListener(() => probeSoon('onActivated'));
  chrome.windows?.onFocusChanged?.addListener(() => probeSoon('onFocusChanged'));
  for (const name of ['onCreated', 'onUpdated', 'onRemoved']) chrome.tabGroups?.[name]?.addListener(() => changed());
  chrome.alarms?.onAlarm.addListener(({name}) => {
    if (name !== UPLOAD_ALARM) return;
    globalThis.ArboraDebug?.log('sync-alarm-woke-worker');
    runUpload();
  });
  chrome.runtime.onStartup?.addListener(() => { globalThis.ArboraDebug?.log('browser-started'); changed({startup: true}); });
  chrome.runtime.onInstalled?.addListener(details => { globalThis.ArboraDebug?.log('extension-installed', {reason: details?.reason}); changed({startup: true}); });
  void probe('worker-start', true);
  // A woken worker picks up an upload that was already due.
  try { void getEngine().prepare().catch(ignore); } catch (_) { /* the tab reader loads with the Manager */ }

  const actions = {
    RESTORE: async ({type, mode, filename, windowId, treeId, nodeId, folderId, token, iconPngs}) => {
      if (type === 'retry' || type === 'pending') return globalThis.ArboraAndroidRestore({type});
      const view = await getEngine().view({devices:true});
      const device = view.devices?.find(d => d.filename === filename && d.sourceId && d.windows);
      if (!device) throw Error('The synced device is unavailable. Refresh and try again.');
      return globalThis.ArboraAndroidRestore({type, mode, windowId, treeId, nodeId, folderId, device, token,
        iconPngs: iconPngs && typeof iconPngs === 'object' && !Array.isArray(iconPngs) ? iconPngs : {}});
    },
    STATUS: () => getEngine().view({devices: false}),
    PROBE: async ({reason}) => ({permission: await probe(String(reason || 'page'), true)}),
    DEVICES: () => getEngine().view({devices: true}),
    CHECK: async ({manual, recovery}) => {
      const engine = getEngine();
      if (manual || recovery) {
        const manualUpload = await engine.syncNow({retryOnly: !manual});
        const view = await engine.view({devices: true});
        if (view.connected && !view.unavailable) {
          globalThis.ArboraLogStore?.resetAccessLoss();
          await Promise.all([globalThis.ArboraTabJournal?.drain?.(), globalThis.ArboraDebug?.drain?.()]);
        }
        return {...view, manualUpload};
      }
      await engine.check(); return engine.view({devices: true});
    },
    CONNECT: ({id, values}) => getEngine().connect(id, values),
    UNLOCK: ({passphrase}) => getEngine().enterPassphrase(passphrase),
    LIST_FILES: () => getEngine().listFiles(),
    DELETE_FILES: ({connectionId, files}) => getEngine().deleteFiles(connectionId, files),
    DISCONNECT: ({remove}) => getEngine().disconnect(remove === true),
    RENAME: ({name}) => getEngine().setDeviceName(name),
    SET_SOURCE: ({source}) => getEngine().setSource(source),
    DISMISS_NOTICE: () => getEngine().dismissNotice(),
    UPLOAD_NOW: async () => { await getEngine().changed({startup: true}); return getEngine().upload(); },
  };

  chrome.runtime.onMessage.addListener((message, sender, respond) => {
    if (message?.channel !== CHANNEL || !Object.hasOwn(actions, message.action)) return false;
    // Only Arbora's own page, as the tab view or as the pop-up, and its small access page may use Sync.
    if (sender?.id !== chrome.runtime.id || ![...PAGES, ACCESS].some(page => (page === ACCESS ? String(sender.url).split('?')[0] : sender.url) === chrome.runtime.getURL(page)) || sender.tab?.incognito) {
      globalThis.ArboraDebug?.log('sync-rejected-sender', {action: message.action});
      respond({ok: false, error: 'Sync: Open Arbora for this.'});
      return false;
    }
    const started = Date.now();
    const step = {action: message.action, type: message.type, mode: message.mode};
    if (message.action !== 'STATUS') globalThis.ArboraDebug?.log('sync-request', step);
    Promise.resolve().then(() => actions[message.action](message))
      .then(value => {
        if (message.action !== 'STATUS') globalThis.ArboraDebug?.log('sync-done', {...step, ms: Date.now() - started});
        respond({ok: true, value});
      }, error => {
        globalThis.ArboraDebug?.log('sync-failed', {...step, ms: Date.now() - started, error});
        respond({ok: false, error: String(error?.message || 'Sync failed.')});
      })
      .catch(error => globalThis.ArboraDebug?.log('sync-reply-failed', {...step, error}));
    return true;
  });

  globalThis.ArboraSyncWorker = {CHANNEL, changed, probe};
})();
