/* Arbora for Android: own state, browser UI action and the live inventory
 * read on demand. Every storage key here is owned by this extension.
 */
'use strict';
(() => {
  const CHANNEL = 'TabTreeManagerV1';
  const SETTINGS_KEY = 'arboraAndroidSettingsV1';
  const ACTIVE_TAB_KEY = 'arboraAndroidActiveTabV1';
  let pendingActiveTab;
  const SCOPE_KEY = 'arboraAndroidSessionScopeV1';
  const DASHBOARD = 'dashboard.html';
  const QUICK_POPUP = 'dashboard.html?popup'; // the same page, laid out as the pop-up
  const INTENT_KEY = 'arboraAndroidDashboardIntentV1';
  const MODES = new Set(['tab','popup']);
  let pending = Promise.resolve();
  const fallbackScope = crypto.randomUUID();
  function serial(task) {
    const next = pending.catch(() => {}).then(task);
    pending = next.catch(() => {});
    return next;
  }
  function activeTabId() {
    pendingActiveTab ??= (async () => {
      try { return (await chrome.storage.session?.get(ACTIVE_TAB_KEY))?.[ACTIVE_TAB_KEY] ?? null; }
      catch (_) { return null; }
    })();
    return pendingActiveTab;
  }
  function safeError(error) {
    return error && typeof error.message === 'string' &&
      error.message.startsWith('Manager: ') ? error.message : 'Manager operation unavailable; previous data retained.';
  }
  async function settings() {
    const raw = (await chrome.storage.local.get(SETTINGS_KEY))[SETTINGS_KEY];
    const mode = raw && MODES.has(raw.launchMode) ? raw.launchMode : 'popup'; // 27: a fresh install opens the pop-up
    return {schemaVersion: 1, launchMode: mode};
  }
  async function applyActionMode(mode) {
    if (!MODES.has(mode)) throw Error('Manager: Unsupported dashboard opening mode.');
    if (!chrome.action?.setPopup) throw Error('Manager: Browser action popup API unavailable.');
    await chrome.action.setPopup({popup: mode === 'popup' ? QUICK_POPUP : ''});
  }
  async function modeState() {
    const result = await settings();
    let actualPopup = null;
    try { actualPopup = await chrome.action.getPopup({}); } catch (_) {}
    return {launchMode: result.launchMode, actualPopup,
      expectedPopup: result.launchMode === 'popup' ? QUICK_POPUP : ''};
  }
  async function changeMode(mode) {
    if (!MODES.has(mode)) throw Error('Manager: Unsupported dashboard opening mode.');
    const previous = await settings();
    await applyActionMode(mode);
    try {
      await chrome.storage.local.set({[SETTINGS_KEY]: {schemaVersion: 1, launchMode: mode}});
    } catch (error) {
      try { await applyActionMode(previous.launchMode); } catch (_) {}
      throw error;
    }
    return modeState();
  }
  function reconcile() { return serial(async () => applyActionMode((await settings()).launchMode)); }
  if (chrome.runtime.onInstalled?.addListener) chrome.runtime.onInstalled.addListener(() => { void reconcile().catch(() => {}); });
  if (chrome.runtime.onStartup?.addListener) chrome.runtime.onStartup.addListener(() => { void reconcile().catch(() => {}); });
  if (chrome.storage.onChanged?.addListener) chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && Object.prototype.hasOwnProperty.call(changes, SETTINGS_KEY)) {
      void reconcile().catch(() => {});
    }
  });
  // Reapply saved popup mode on MV3 worker wake. In a new installation the
  // manifest defaults to "no popup", so the very first click opens a tab.
  void reconcile().catch(() => {});
// Internal IDs refer ONLY to dashboards we created or verified. Never export
// this cache; every activation rechecks exact ownership, including after restart.
const TABS_KEY = 'arboraAndroidDashboardTabsV1';
const DIAG_KEY = 'arboraAndroidLaunchDiagnosticsV1';
const COUNTERS = ['knownIdAttempts','knownIdRejected','ownUrlQueries','ownUrlMatches',
  'queryFailures','ownUrlCandidates','ownUrlMissingUrl','ownUrlMismatch','knownIdMissingUrl','activationSuccess','activationFailure','createdNew','creationFailure',
  'unverifiedReuse','lookupChecks','checkedKnownMatches','checkedQueryMatches','emptyQueryWithKnown','cacheReadFailure','cacheWriteFailure','windowFocusSuccess',
  'windowFocusUnavailable','closedKnown','knownIdNotFound','registeredOwnDocument'];
let ids, counts, cacheUncertain = false;
const validId = id => Number.isInteger(id) && id >= 0;
const ownUrl = () => chrome.runtime.getURL(DASHBOARD);
const isOwn = tab => tab && validId(tab.id) && tab.url === ownUrl() &&
  (!tab.pendingUrl || tab.pendingUrl === ownUrl());
async function navigationState() {
  if (!counts) {
    counts = Object.fromEntries(COUNTERS.map(key => [key,0]));
    try {
      const stored = (await chrome.storage.local.get(DIAG_KEY))[DIAG_KEY];
      for (const key of COUNTERS) if (Number.isSafeInteger(stored?.[key]) && stored[key] >= 0)
        counts[key] = stored[key];
    } catch (_) { counts.cacheReadFailure++; }
  }
  if (!ids) {
    try {
      const stored = (await chrome.storage.local.get(TABS_KEY))[TABS_KEY];
      ids = Array.isArray(stored) ? [...new Set(stored.filter(validId))].slice(0,8) : [];
    } catch (_) { ids = []; cacheUncertain = true; counts.cacheReadFailure++; }
  }
}
async function remember(next) {
  ids = [...new Set(next.filter(validId))].slice(0,8);
  try { await chrome.storage.local.set({[TABS_KEY]:ids}); }
  catch (_) { counts.cacheWriteFailure++; }
}
async function saveCounters() {
  try { await chrome.storage.local.set({[DIAG_KEY]:counts}); } catch (_) { /* aggregate memory fallback */ }
}
async function badge(uncertain) {
  try {
    await chrome.action.setBadgeText?.({text:uncertain?'!':''});
    await chrome.action.setTitle?.({title:uncertain?
      'Dashboard reuse unavailable. Open extension options to review.':'Tab Tree Manager'});
  } catch (_) { /* This browser may not expose badge/title APIs. */ }
}
async function activate(tab) {
  if (!isOwn(tab)) return {outcome:'unverified'};
  await remember([tab.id,...ids]);
  try {
    await chrome.tabs.update(tab.id,{active:true});
    counts.activationSuccess++;
  } catch (_) {
    counts.activationFailure++;
    return {outcome:'activation-failed'}; // Never create a duplicate on activation failure.
  }
  let windowFocused = false;
  try {
    if (!Number.isInteger(tab.windowId) || !chrome.windows?.update) throw Error('unavailable');
    await chrome.windows.update(tab.windowId,{focused:true});
    counts.windowFocusSuccess++; windowFocused = true;
  } catch (_) { counts.windowFocusUnavailable++; }
  return {outcome:'activated',windowFocused};
}
async function openDashboard() {
  await navigationState();
  let uncertain = cacheUncertain;
  const finish = async result => {
    await saveCounters();
    await badge(!['activated','created'].includes(result.outcome) || result.windowFocused === false);
    return result;
  };
  for (const id of [...ids]) {
    counts.knownIdAttempts++;
    if (!chrome.tabs.get) { uncertain = true; continue; }
    let tab;
    try { tab = await chrome.tabs.get(id); }
    catch (error) {
      if (/no tab with id|invalid tab id/i.test(String(error?.message || ''))) {
        counts.knownIdNotFound++; await remember(ids.filter(value => value !== id));
      } else { uncertain = true; }
      continue;
    }
    if (!tab || tab.id !== id || typeof tab.url !== 'string' || !tab.url) {
      counts.knownIdMissingUrl++; uncertain = true; continue;
    }
    if (!isOwn(tab)) {
      counts.knownIdRejected++; await remember(ids.filter(value => value !== id));
      continue;
    }
    return finish(await activate(tab));
  }
  try {
    counts.ownUrlQueries++;
    const candidates = await chrome.tabs.query({url:ownUrl()});
    const list = Array.isArray(candidates) ? candidates : [];
    counts.ownUrlCandidates += list.length;
    counts.ownUrlMissingUrl += list.filter(tab=>typeof tab?.url !== 'string' || !tab.url).length;
    counts.ownUrlMismatch += list.filter(tab=>typeof tab?.url === 'string' && tab.url !== ownUrl()).length;
    const matches = list.filter(isOwn);
    if (list.length && !matches.length) uncertain = true;
    counts.ownUrlMatches += matches.length;
    if (matches.length) return finish(await activate(matches[0]));
  } catch (_) { counts.queryFailures++; uncertain = true; }
  if (uncertain) {
    counts.unverifiedReuse++;
    return finish({outcome:'unverified'}); // Keep inaccessible known dashboards; do not spawn silently.
  }
  try {
    const tab = await chrome.tabs.create({url:ownUrl(),active:true});
    counts.createdNew++;
    if (tab && validId(tab.id)) await remember([tab.id,...ids]);
    else cacheUncertain = true;
    return finish({outcome:'created'});
  } catch (_) { counts.creationFailure++; return finish({outcome:'creation-failed'}); }
}
async function registerDashboard(message,sender) {
  await navigationState();
  if (sender.url !== ownUrl() || !validId(message.tabId)) return {registered:false};
  let verified = sender.tab?.id === message.tabId && sender.tab?.url === ownUrl();
  if (!verified && chrome.tabs.get) {
    try { verified = isOwn(await chrome.tabs.get(message.tabId)); } catch (_) {}
  }
  if (!verified) return {registered:false};
  await remember([message.tabId,...ids]); cacheUncertain = false; counts.registeredOwnDocument++;
  await saveCounters(); return {registered:true};
}
async function redactedDiagnostics() {
  await navigationState();
  return {report:'MANAGER LAUNCH COUNTERS ONLY',counters:{...counts},capabilities:{
    get:typeof chrome.tabs.get==='function',getCurrent:typeof chrome.tabs.getCurrent==='function',query:typeof chrome.tabs.query==='function',
    update:typeof chrome.tabs.update==='function',windowFocus:typeof chrome.windows?.update==='function'
  }};
}
// Explicit read-only comparison for later Android evidence; never activates.
async function checkDashboardLookup() {
  await navigationState(); counts.lookupChecks++;
  let verified = 0;
  for (const id of ids) {
    try { if (isOwn(await chrome.tabs.get?.(id))) verified++; } catch (_) {}
  }
  counts.checkedKnownMatches += verified;
  try {
    const found = await chrome.tabs.query({url:ownUrl()});
    const matching = Array.isArray(found) ? found.filter(isOwn).length : 0;
    counts.checkedQueryMatches += matching;
    if (verified && !matching) counts.emptyQueryWithKnown++;
  } catch (_) { counts.queryFailures++; }
  await saveCounters(); return redactedDiagnostics();
}
chrome.tabs.onRemoved?.addListener(id => {
  void serial(async () => {
    await navigationState();
    if (ids.includes(id)) { counts.closedKnown++; await remember(ids.filter(value => value!==id)); await saveCounters(); }
  }).catch(() => {});
});
chrome.action.onClicked.addListener(() => {
  // 0.9.2: time from the tap on the Arbora icon to the page (the page logs its own side as page-first-tree).
  const clickAt = Date.now();
  try { void chrome.storage.session?.set({arboraAndroidLaunchClickV1: {at: clickAt}}); } catch (_) { /* older browser */ }
  globalThis.ArboraDebug?.log('launch-click');
  void serial(async () => {
    if ((await settings()).launchMode !== 'tab') return;
    const result = await openDashboard();
    globalThis.ArboraDebug?.log('launch-open', {outcome: result?.outcome, ms: Date.now() - clickAt});
  }).catch(() => { void badge(true); });
});

  async function browserScope() {
    try {
      if (chrome.storage.session) {
        const entry = await chrome.storage.session.get(SCOPE_KEY);
        if (typeof entry[SCOPE_KEY] === 'string' && entry[SCOPE_KEY].length >= 6) return entry[SCOPE_KEY];
        const id = crypto.randomUUID();
        await chrome.storage.session.set({[SCOPE_KEY]: id});
        return id;
      }
    } catch (_) { /* Worker-local fallback is conservative across restarts. */ }
    return fallbackScope;
  }
  // ---- 0.9.2: window types (reader windows) and browser-session scope reset ------------------------
  const windowTypes = new Map();
  async function windowType(windowId) {
    if (!Number.isSafeInteger(windowId)) return 'unknown';
    if (windowTypes.has(windowId)) return windowTypes.get(windowId);
    if (!chrome.windows?.get) return 'unknown';
    try { const w = await chrome.windows.get(windowId); windowTypes.set(windowId, w?.type || 'unknown'); }
    catch (_) { return 'unknown'; }
    return windowTypes.get(windowId);
  }
  const readerWindow = async windowId => (await windowType(windowId)) === 'custom-tab';
  async function resetScope() {
    const id = crypto.randomUUID();
    try { await chrome.storage.session?.set({[SCOPE_KEY]: id}); } catch (_) { /* worker-local fallback */ }
    return id;
  }
  // ---- Canonical session (issue #34) ----------------------------------------
  const SESSION_MODULES = ['ArboraSessionCore','AndroidSessionModel','AndroidSessionRuntime','AndroidSessionStore','AndroidSessionService'];
  let sessionService = null;
  function service() {
    if (sessionService) return sessionService;
    if (SESSION_MODULES.some(name => !globalThis[name])) throw Error('Manager: The Tree is not available yet. Nothing was changed.');
    const core = globalThis.ArboraSessionCore;
    const model = AndroidSessionModel.create(core);
    const newId = () => crypto.randomUUID();
    const now = () => new Date().toISOString();
    const store = AndroidSessionStore.create({storage: chrome.storage.local, core, model,
      runtime: AndroidSessionRuntime, newId, now});
    sessionService = AndroidSessionService.create({chrome, core, model, runtime: AndroidSessionRuntime, store,
      extensionBase: chrome.runtime.getURL(''), browserScope, observe: rawLive, newId, now, readerWindow, resetScope});
    return sessionService;
  }
  async function rawLive() {
    const ownExtensionBase = chrome.runtime.getURL('');
    const queried = (await chrome.tabs.query({})).filter(t => t && t.incognito !== true);
    // Every tab ID the browser has (own pages and reader tabs included): a link to anything else is dead (0.9.2 C).
    const allIds = queried.map(t => t.id).filter(id => Number.isSafeInteger(id));
    // 0.9.2 (decision A): tabs in the in-app reader (custom-tab windows) are not part of the Tree or of Sync.
    const readers = new Set();
    for (const id of new Set(queried.map(t => t.windowId))) if (await readerWindow(id)) readers.add(id);
    const browserTabs = queried.filter(t => !readers.has(t.windowId));
    const activeNativeTab = browserTabs.find(t => t.active && !String(t.url || t.pendingUrl || '').startsWith(ownExtensionBase));
    const tabs = browserTabs.filter(t =>
      Number.isSafeInteger(t.id) && t.id >= 0 && !String(t.url || t.pendingUrl || '').startsWith(ownExtensionBase));
    tabs.sort((a,b) => (a.windowId - b.windowId) || (a.index - b.index) || (a.id - b.id));
    let groups = [], metadataAvailable = true;
    try {
      if (!chrome.tabGroups?.query) throw Error('unavailable');
      groups = await chrome.tabGroups.query({});
    } catch (_) { metadataAvailable = false; }
    const stackMetadata = new Map(groups.map(g => [String(g.windowId) + ':' + String(g.id),g]));
    // Exact evidence: the session model decides representability; nothing is truncated here.
    const liveTabs = tabs.map(t => ({
      id: t.id, windowId: t.windowId, groupId: t.groupId, index: t.index,
      title: typeof t.title === 'string' ? t.title : '',
      url: typeof t.url === 'string' ? t.url : '',
      favIconUrl: t.favIconUrl,
      pendingUrl: typeof t.pendingUrl === 'string' ? t.pendingUrl : undefined,
      pinned: t.pinned === true, active: t.active === true, discarded: t.discarded === true
    }));
    const stacks = new Map();
    for (const t of liveTabs) {
      if (!Number.isSafeInteger(t.groupId) || t.groupId < 0) continue;
      const key = String(t.windowId) + ':' + String(t.groupId);
      if (!stacks.has(key)) {
        const m = stackMetadata.get(key);
        stacks.set(key, {key, title: String(m?.title || 'Untitled stack').slice(0,200),
          metadataAvailable: Boolean(m), tabIds: []});
      }
      stacks.get(key).tabIds.push(t.id);
    }
    const lastActiveTabId = await activeTabId();
    const lastAccessed = tabs.filter(t => t.lastAccessed > 0).sort((a, b) => b.lastAccessed - a.lastAccessed)[0];
    const activeNativeTabId = activeNativeTab?.id ??
      (tabs.some(t => t.id === lastActiveTabId) ? lastActiveTabId : lastAccessed?.id ?? null);
    // 0.9.2: which rule chose the blue dot (the browser's active tab, the last one activated, or the most recently used).
    const activeSource = activeNativeTab ? 'browser-active' : tabs.some(t => t.id === lastActiveTabId) ? 'last-activated'
      : lastAccessed ? 'last-accessed' : 'none';
    return {tabs: liveTabs, activeNativeTabId, activeSource, allIds, readerTabs: queried.length - browserTabs.length,
      stacks: [...stacks.values()], metadataAvailable, queriedTabs: tabs.length, browserTabCount: browserTabs.length};
  }
  // Sync (sync-worker.js) builds its file from the same read, so both always agree.
  globalThis.ArboraAndroidLive = rawLive;
  // Sync in "My trees" mode uploads the canonical Tree (Inbox and every Tree).
  globalThis.ArboraAndroidTrees = async () => (await service().state()).session;
  // Tree edits don't fire tab events, so tell Sync after every change; it uploads only if the file differs.
  const treeChanged = () => { try { globalThis.ArboraSyncWorker?.changed(); } catch (_) { /* sync not loaded */ } };
  globalThis.ArboraAndroidRestore = async op => {
    const result = await service().syncRestore(op);
    if (['apply', 'open'].includes(op.type)) treeChanged();
    return result;
  };
  async function state() {
    const [tree, mode] = await Promise.all([service().state(), modeState()]);
    return {...tree, mode};
  }
  // Native events feed the one canonical Tree. Registered synchronously so MV3 can wake for them.
  const forward = (name, args) => {
    let svc;
    try { svc = service(); } catch (_) { return; }
    void svc[name](...args).catch(() => {});
  };
  chrome.tabs.onActivated?.addListener(({tabId}) => {
    const previous = activeTabId();
    const lookup = chrome.tabs.get(tabId).then(tab =>
      tab && !tab.incognito && !String(tab.url || tab.pendingUrl || '').startsWith(chrome.runtime.getURL('')) ? tab : null
    ).catch(() => null);
    // Publish the lookup before the next native event, independently of queued favicon and storage work.
    pendingActiveTab = lookup.then(tab => tab ? tabId : previous);
    void serial(async () => {
      const tab = await lookup;
      if (!tab) return;
      await chrome.storage.session?.set({[ACTIVE_TAB_KEY]: tabId});
      await followFolderFavicon(tab);
    }).catch(() => {});
  });
  // 0.9.3: the tab activated just before a new tab appears is its likely parent (Vivaldi on Android sends no
  // opener for long-press links or its + button). It is read now, before the new tab is activated, and handed
  // to the service as a promise so the event keeps its place in the queue.
  async function previousActive(tab) {
    const id = await activeTabId();
    if (!Number.isSafeInteger(id) || id === tab?.id) return {previous: null};
    try {
      const parent = await chrome.tabs.get(id);
      return {previous: {id: parent.id, windowId: parent.windowId, index: parent.index}};
    } catch (_) { return {previous: {id, missing: true}}; }
  }
  chrome.tabs.onCreated?.addListener(tab => forward('onCreated', [tab, previousActive(tab)]));
  async function followFolderFavicon(tab) {
    const {arboraFolderFavicons} = await chrome.storage.local.get('arboraFolderFavicons');
    // 0.9.2: why a folder icon did or didn't follow (the rest of the steps are favicon-follow / favicon-fetch).
    if (arboraFolderFavicons !== true) { globalThis.ArboraDebug?.detail?.('favicon-follow', {tab: tab?.id, result: 'setting-off'}); return; }
    if (!tab.incognito && await service().followFavicon(tab)) treeChanged();
  }
  chrome.tabs.onUpdated?.addListener((...args) => {
    forward('onUpdated', args);
    // 0.9.3: Vivaldi on Android never sends favIconUrl, so a finished page load also triggers the follow.
    if ((args[1]?.favIconUrl || args[1]?.status === 'complete') && args[2]?.active) void serial(() => followFolderFavicon(args[2])).catch(() => {});
  });
  chrome.tabs.onRemoved?.addListener((...args) => forward('onRemoved', args));
  chrome.tabs.onReplaced?.addListener((...args) => forward('onReplaced', args));
  chrome.tabs.onAttached?.addListener((...args) => forward('onAttached', args));
  // 0.9.2 (decision B): a new main window means Vivaldi rebuilt its window (or started): relink, don't add again.
  chrome.windows?.onCreated?.addListener(w => {
    if (Number.isSafeInteger(w?.id)) windowTypes.set(w.id, w.type || 'unknown');
    if (w?.type === 'normal' && w.incognito !== true) forward('rescope', ['window-created']);
  });
  // A removed window takes its tabs with it, often without tab events (reader windows never send them).
  chrome.windows?.onRemoved?.addListener(id => { forward('pruneNow', ['window-removed:' + (windowTypes.get(id) || 'unknown')]); windowTypes.delete(id); });
  // 0.9.2 (decision D): the one-time repair runs only after an update from a build older than 0.9.2.
  chrome.runtime.onInstalled?.addListener(details => {
    // #70: a new installation offers, once, to import Vivaldi's native stacks (manager-ui.js).
    if (details?.reason === 'install') void chrome.storage.local.set({arboraAndroidStackOfferV1: {pending: true}}).catch(() => {});
    if (details?.reason !== 'update') return;
    const [a = 0, b = 0, c = 0] = String(details.previousVersion || '0').split('.').map(Number);
    if (a * 1e6 + b * 1e3 + c < 9002) void chrome.storage.local.set({arboraAndroidRepair092V1: {pending: true, from: details.previousVersion}}).catch(() => {});
  });
  // 0.9.2 diagnostics: folder-access check every 5 minutes and a health check every 15, only while Diagnostics is on.
  const DIAG_ALARM = 'arbora-diagnostics';
  let diagTicks = 0;
  async function diagnosticsAlarm() {
    const on = (await chrome.storage.local.get('arboraAndroidDiagnosticsOnV1')).arboraAndroidDiagnosticsOnV1 !== false;
    try {
      if (on) { if (!(await chrome.alarms?.get(DIAG_ALARM))) await chrome.alarms?.create(DIAG_ALARM, {periodInMinutes: 5}); }
      else await chrome.alarms?.clear(DIAG_ALARM);
    } catch (_) { /* alarms unavailable */ }
    return on;
  }
  chrome.alarms?.onAlarm?.addListener(({name}) => {
    if (name !== DIAG_ALARM) return;
    void globalThis.ArboraSyncWorker?.probe?.('periodic');
    if (++diagTicks % 3 === 0) forward('health', ['periodic']);
    void globalThis.ArboraDebug?.drain?.(); void globalThis.ArboraTabJournal?.drain?.();
  });
  chrome.storage.onChanged?.addListener((changes, area) => { if (area === 'local' && changes.arboraAndroidDiagnosticsOnV1) void diagnosticsAlarm(); });
  void diagnosticsAlarm().then(on => { if (on) setTimeout(() => forward('health', ['worker-start']), 10000); }).catch(() => {});
  chrome.runtime.onMessage.addListener((message, sender, respond) => {
    if (message?.channel !== CHANNEL) return false;
    if (sender?.id !== chrome.runtime.id) {
      respond({ok: false, error: 'Manager: Untrusted sender.'});
      return false;
    }
    // 0.9.2: every Tree action is logged with its result and time (STATE only at the Detailed level).
    const actionStarted = Date.now();
    const actionStep = {action: message.action, type: message.command?.type ?? message.operation?.type ?? undefined,
      count: Array.isArray(message.command?.tabIds) ? message.command.tabIds.length : undefined,
      page: String(sender?.url || '').split('/').pop() || undefined};
    const logAction = (ok, error) => {
      const entry = {...actionStep, ok, ms: Date.now() - actionStarted, ...(error ? {error: String(error.message || error).slice(0, 200)} : {})};
      if (message.action === 'STATE' || message.action === 'GET_MODE') { if (!ok) globalThis.ArboraDebug?.log('action', entry); else globalThis.ArboraDebug?.detail?.('action', entry); }
      else globalThis.ArboraDebug?.log('action', entry);
    };
    serial(async () => {
      const fullOnly=['SET_MODE','LAUNCH_DIAGNOSTIC','CHECK_LAUNCH_CAPABILITIES','SESSION_FILES','NATIVE_REVIEW','JOURNAL_SNAPSHOT'];
      if (fullOnly.includes(message.action) && ![DASHBOARD,QUICK_POPUP].some(page=>sender.url===chrome.runtime.getURL(page)))
        throw Error('Manager: Open Arbora for this operation.');
      switch (message.action) {
        case 'STATE': return state();
        case 'JOURNAL_SNAPSHOT': {
          if (sender.tab?.incognito) throw Error('Manager: Open the Tab journal in a regular window.');
          return service().state({readOnly: true});
        }
        case 'REGISTER_DASHBOARD': return registerDashboard(message,sender);
        case 'LAUNCH_DIAGNOSTIC': return redactedDiagnostics();
        case 'CHECK_LAUNCH_CAPABILITIES': return checkDashboardLookup();
        case 'OPEN_DASHBOARD': {
          if (['tree','settings','diagnostics','files'].includes(message.section))
            await chrome.storage.local.set({[INTENT_KEY]:{section:message.section}});
          return openDashboard();
        }
        case 'OPEN_POPUP': {
          if (typeof chrome.action.openPopup !== 'function') throw Error('Manager: This browser can’t open the pop-up from here.');
          // With the Dashboard as the icon's action there is no pop-up set, so set it just for this.
          await applyActionMode('popup');
          try { await chrome.action.openPopup(); }
          catch (_) { throw Error('Manager: The browser didn’t open the pop-up.'); }
          finally { await applyActionMode((await settings()).launchMode); }
          return {opened: true};
        }
        case 'CONSUME_DASHBOARD_INTENT': {
          if (sender.url !== chrome.runtime.getURL(DASHBOARD)) throw Error('Manager: Full dashboard required.');
          const raw=(await chrome.storage.local.get(INTENT_KEY))[INTENT_KEY];
          if(raw)await chrome.storage.local.set({[INTENT_KEY]:null});
          return {section:['tree','settings','diagnostics','files'].includes(raw?.section)?raw.section:null};
        }
        case 'GET_MODE': return modeState();
        case 'SET_MODE': return changeMode(message.mode);
        case 'COMMAND': { const result = await service().command(message.command); treeChanged(); return result; }
        case 'SESSION_FILES': { const result = await service().sessionFiles(message.operation); treeChanged(); return result; }
        case 'NATIVE_REVIEW': { const result = await service().nativeReview(message.operation); treeChanged(); return result; }
        case 'FOCUS_TAB': return service().focus(message.tabId);
        default: throw Error('Manager: Unsupported action.');
      }
    }).then(data => { logAction(true); respond({ok: true, data}); },
      error => { logAction(false, error); respond({ok: false, error: safeError(error)}); });
    return true;
  });
})();
