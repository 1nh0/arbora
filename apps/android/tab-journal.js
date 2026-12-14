/* Arbora for Android tab journal (0.9.1, extended in 0.9.2): a diagnostic record of every tab and window event
 * the browser sends, what Arbora decided about each one (adopted into a Tree, relinked, kept waiting, closed or
 * ignored and why), where each saved tab came from, health checks, problem checks and snapshots comparing the
 * open tabs with the Tree. Stored with the shared log store (debug-log.js): files of 300 entries, written to
 * "Arbora logs/" in the sync folder, unencrypted.
 *
 * Addresses are kept as "site + fingerprint" by default (https://example.com #1a2b3c4d: the fingerprint is a
 * short hash of the full address, so two different pages on one site can be told apart without storing them).
 * "Full addresses" (Settings › Diagnostics) keeps whole addresses and titles; the logs then hold browsing
 * history. Settings › Diagnostics › Diagnostics off stops all recording. */
'use strict';
(() => {
  const LOG = 'arboraAndroidTabJournalV1';
  const ORIGINS = 'arboraAndroidTabOriginsV1';
  const MODE = 'arboraAndroidTabJournalUrlsV1';
  const MAX_ORIGINS = 3000;
  const where = typeof document === 'undefined' ? 'worker' : 'page';
  const Logs = globalThis.ArboraLogStore;
  const store = Logs?.createLog(LOG, 'journal');
  let fullUrls = false;

  // FNV-1a, 32 bit: a stable short fingerprint of a full address.
  function fingerprint(text) {
    let h = 0x811c9dc5;
    for (let i = 0; i < text.length; i++) { h ^= text.charCodeAt(i); h = Math.imul(h, 0x01000193); }
    return (h >>> 0).toString(16).padStart(8, '0');
  }
  function addr(url, full = fullUrls) {
    if (typeof url !== 'string' || !url) return '';
    if (full) return url.slice(0, 600);
    try {
      const u = new URL(url);
      const site = u.protocol === 'data:' || u.protocol === 'blob:' ? u.protocol : u.protocol + '//' + u.host;
      return site + ' #' + fingerprint(url);
    } catch { return '? #' + fingerprint(url); }
  }
  const title = text => fullUrls && typeof text === 'string' ? text.slice(0, 200) : undefined;
  const enabled = () => Logs ? Logs.enabled : false;
  const detailed = () => Boolean(Logs?.detailed);

  function note(ev, data) {
    if (!enabled() || !store) return Promise.resolve();
    const entry = {t: new Date().toISOString(), at: where, ev: String(ev)};
    if (data && typeof data === 'object') {
      for (const [k, v] of Object.entries(data)) if (v !== undefined) entry[k] = v;
    }
    return store.append(entry);
  }
  const noteDetail = (ev, data) => detailed() ? note(ev, data) : Promise.resolve();

  // Saved-tab origins: a separate small map, not part of the rotating log.
  let originPending = {}, originQueued = false, originChain = Promise.resolve();
  const createdInfo = new Map();
  const windowTypes = new Map();
  function rememberCreated(id, info) {
    createdInfo.set(id, info);
    if (createdInfo.size > 400) createdInfo.delete(createdInfo.keys().next().value);
  }
  /** Records where a saved tab came from (called by the Manager when it adopts a tab). */
  function origin(uuid, info) {
    if (!enabled() || typeof uuid !== 'string') return;
    const raw = createdInfo.get(info?.nativeId);
    originPending[uuid] = {t: new Date().toISOString(), ...info,
      ...(raw ? {created: raw} : {}), windowType: windowTypes.get(raw?.windowId ?? info?.windowId)};
    if (originQueued) return;
    originQueued = true;
    originChain = originChain.then(async () => {
      originQueued = false;
      const add = originPending; originPending = {};
      const stored = (await chrome.storage.local.get(ORIGINS))[ORIGINS] || {};
      const merged = {...stored, ...add};
      const keys = Object.keys(merged);
      if (keys.length > MAX_ORIGINS) {
        keys.sort((a, b) => String(merged[a].t).localeCompare(String(merged[b].t)));
        for (const k of keys.slice(0, keys.length - MAX_ORIGINS)) delete merged[k];
      }
      await chrome.storage.local.set({[ORIGINS]: merged});
    }).catch(() => {});
  }
  async function origins() { return (await chrome.storage.local.get(ORIGINS))[ORIGINS] || {}; }
  const errorText = error => String(error?.message || error || '').replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s'")]+/gi, '<address>').slice(0, 200);

  // Recent worker events, attached to a folder-access change so we can see what happened just before it.
  const recent = [];
  const remember = (ev, data) => { recent.push({t: new Date().toISOString().slice(11, 23), ev, ...data}); if (recent.length > 50) recent.shift(); };
  const ownTabs = new Set();

  // Classify missing bindings using exact raw addresses in memory, never put raw addresses into this evidence.
  function unlinkedEvidence(saved, links, natives, tabs, extensionBase, windows = [], queryFailed = false) {
    const byWindow=new Map(windows.map(w=>[w.id,w.type]));
    const bound=new Set(Object.values(natives));
    const observed=tabs.filter(t=>!t.incognito && !String(t.url||t.pendingUrl||'').startsWith(extensionBase));
    const scheme = url => { const p=String(url||'').split(':')[0];return ['http','https','chrome','chrome-native','vivaldi','about','chrome-extension'].includes(p)?p:'other'; };
    return saved.filter(t=>links[t.id]==='unlinked').map(t=>{
      const exact=observed.filter(b=>Boolean(t.url) && (b.url===t.url || b.pendingUrl===t.url));
      const available=exact.filter(b=>!bound.has(b.id) && byWindow.get(b.windowId)!=='custom-tab');
      return {uuid:t.id,scheme:scheme(t.url),exactObserved:exact.length,unboundCandidates:available.length,
        candidateIds:available.slice(0,20).map(b=>b.id),reason:queryFailed?'inventory-query-failed':
          !exact.length?'no-exact-url-observed':available.length?'unbound-exact-candidate':'all-exact-candidates-bound-or-excluded'};
    });
  }
  // One uncompressed ZIP avoids multiple automatic download prompts. Bounded to keep
  // memory use predictable on Android; names and bytes are preserved exactly.
  async function buildLogZip(entries, readFile) {
    const limit = 128 * 1024 * 1024;
    if (!entries.length || entries.length > 65535) throw Error('Select between 1 and 65535 log files.');
    const names = new Set();
    let total = 0;
    for (const entry of entries) {
      if (!/^[a-z0-9][a-z0-9._-]*\.jsonl$/i.test(entry.name) || names.has(entry.name)) throw Error('Invalid or duplicate log filename.');
      names.add(entry.name);
      if (!Number.isSafeInteger(entry.size) || entry.size < 0 || (total += entry.size) > limit)
        throw Error('Selected logs exceed 128 MB. Select fewer files.');
    }
    const table = Array.from({length:256}, (_, i) => {
      for (let j=0;j<8;j++) i=(i>>>1)^((i&1)?0xedb88320:0);
      return i>>>0;
    });
    const crc = bytes => {
      let value=0xffffffff;
      for (const byte of bytes) value=(value>>>8)^table[(value^byte)&255];
      return (value^0xffffffff)>>>0;
    };
    const local=[], central=[];
    let offset=0, centralSize=0;
    const header=(size, signature) => { const bytes=new Uint8Array(size); const view=new DataView(bytes.buffer);view.setUint32(0,signature,true);return {bytes,view}; };
    for (const entry of entries) {
      const file = await readFile(entry); // Existing stale-handle/size/date validation.
      const data = new Uint8Array(await file.arrayBuffer());
      if (data.length !== entry.size) throw Error('A selected log changed. Refresh the list.');
      const name = new TextEncoder().encode(entry.name);
      const checksum=crc(data);
      const h=header(30,0x04034b50), c=header(46,0x02014b50);
      h.view.setUint16(4,20,true); h.view.setUint16(12,33,true);
      h.view.setUint32(14,checksum,true); h.view.setUint32(18,data.length,true); h.view.setUint32(22,data.length,true);h.view.setUint16(26,name.length,true);
      c.view.setUint16(4,20,true); c.view.setUint16(6,20,true); c.view.setUint16(14,33,true);
      c.view.setUint32(16,checksum,true);c.view.setUint32(20,data.length,true);c.view.setUint32(24,data.length,true);c.view.setUint16(28,name.length,true);c.view.setUint32(42,offset,true);
      local.push(h.bytes,name,data); central.push(c.bytes,name);offset+=30+name.length+data.length;centralSize+=46+name.length;
    }
    const end=header(22,0x06054b50);
    end.view.setUint16(8,entries.length,true);end.view.setUint16(10,entries.length,true);
    end.view.setUint32(12,centralSize,true);end.view.setUint32(16,offset,true);
    return new Blob([...local,...central,end.bytes],{type:'application/zip'});
  }
  async function deleteSelectedLogs(entries, remove, onDeleted = () => {}) {
    const failed=[]; let deleted=0;
    for (const entry of entries) {
      try { await remove(entry); }
      catch (_) { failed.push(entry.name); continue; }
      deleted++; onDeleted(entry);
    }
    return {deleted,failed};
  }
  const api = {buildLogZip, deleteSelectedLogs, unlinkedEvidence, note, noteDetail, origin, origins, addr, fingerprint, errorText, recent: () => recent.slice(), ownTabs: () => [...ownTabs],
    read: () => store ? store.read() : Promise.resolve([]), clear: () => store?.clear(), drain: () => store?.drain(),
    counts: () => store ? store.counts() : Promise.resolve({current: 0, heldFiles: 0}), folderEntries: () => store?.folderEntries(),
    LOG, ORIGINS, MODE, windowType: id => windowTypes.get(id), get fullUrls() { return fullUrls; }, get enabled() { return enabled(); }};
  globalThis.ArboraTabJournal = api;
  if (typeof chrome === 'undefined' || !chrome?.storage?.local) return;
  try {
    chrome.storage.local.get(MODE).then(r => { fullUrls = r[MODE] === 'full'; }).catch(() => {});
    chrome.storage.onChanged?.addListener((changes, area) => { if (area === 'local' && changes[MODE]) fullUrls = changes[MODE].newValue === 'full'; });
  } catch (_) { /* defaults */ }

  if (where === 'worker') {
    const base = chrome.runtime.getURL?.('') || 'chrome-extension://';
    const isOwn = tab => String(tab?.url || tab?.pendingUrl || '').startsWith(base);
    // Which event woke the worker (it restarts often on Android).
    const startedAt = Date.now();
    let woke = false;
    const wake = (ev, extra) => {
      if (woke) return;
      woke = true;
      void note('worker-woke-by', {event: ev, msAfterStart: Date.now() - startedAt, ...extra});
    };
    setTimeout(() => wake('none-within-5s'), 5000);
    // Registered synchronously at worker start, before the Manager's own listeners, so the raw event is
    // always written before Arbora's decision about it.
    // 0.9.3: opener and stack are always written (null / -1 when the browser gives none), so their absence is visible.
    const tabFields = tab => ({tab: tab?.id, win: tab?.windowId, opener: Number.isSafeInteger(tab?.openerTabId) ? tab.openerTabId : null, index: tab?.index,
      active: tab?.active, status: tab?.status, discarded: tab?.discarded || undefined,
      url: addr(tab?.url), pending: tab?.pendingUrl ? addr(tab.pendingUrl) : undefined, title: title(tab?.title),
      group: Number.isSafeInteger(tab?.groupId) && tab.groupId >= 0 ? tab.groupId : -1, own: isOwn(tab) || undefined});
    // Private windows are never recorded: an event is kept only once its window is known to be a regular one.
    async function lookupWindow(windowId) {
      if (!Number.isSafeInteger(windowId)) return false;
      if (windowTypes.has(windowId)) return true;
      if (!chrome.windows?.get) return false;
      try {
        const w = await chrome.windows.get(windowId);
        if (!w || w.incognito) return false;
        windowTypes.set(windowId, w.type || 'unknown');
        void note('window-info', {win: windowId, type: w.type, state: w.state});
        return true;
      } catch { return false; }
    }
    const regularWindowEvent = (win, event, data, then) => {
      const go = () => { wake('tabs.' + event); then?.(); void note(event, {win, ...data}); };
      if (windowTypes.has(win)) go();
      else void lookupWindow(win).then(regular => { if (regular) go(); });
    };
    chrome.tabs?.onCreated?.addListener(tab => {
      if (!tab || tab.incognito) return;
      wake('tabs.onCreated');
      if (isOwn(tab)) ownTabs.add(tab.id);
      const f = tabFields(tab);
      rememberCreated(tab?.id, {at: new Date().toISOString(), windowId: tab?.windowId, opener: tab?.openerTabId,
        index: tab?.index, active: tab?.active, url: f.url, pending: f.pending});
      remember('tab-created', {tab: tab?.id, own: f.own, windowType: windowTypes.get(tab?.windowId)});
      void note('tab-created', f);
      void lookupWindow(tab?.windowId);
    });
    chrome.tabs?.onUpdated?.addListener((tabId, change, tab) => {
      if (!tab || tab.incognito) return;
      wake('tabs.onUpdated');
      if (isOwn(tab)) ownTabs.add(tabId);
      const keys = ['url', 'discarded', 'pinned', 'groupId', 'autoDiscardable'].filter(k => Object.prototype.hasOwnProperty.call(change || {}, k));
      if (!keys.length) {
        // Title, status and favicon changes are frequent: Detailed level only.
        const minor = ['title', 'status', 'favIconUrl'].filter(k => Object.prototype.hasOwnProperty.call(change || {}, k));
        if (minor.length) void noteDetail('tab-updated', {tab: tabId, win: tab?.windowId, changed: minor, status: change.status,
          title: change.title !== undefined ? title(change.title) : undefined, favicon: change.favIconUrl !== undefined ? Boolean(change.favIconUrl) : undefined});
        return;
      }
      if (change.url !== undefined) remember('tab-url', {tab: tabId, own: isOwn(tab) || undefined});
      void note('tab-updated', {tab: tabId, win: tab?.windowId, changed: keys, url: change.url ? addr(change.url) : undefined,
        discarded: change.discarded, pinned: change.pinned, group: change.groupId});
    });
    chrome.tabs?.onRemoved?.addListener((tabId, info) => {
      const own = ownTabs.delete(tabId) || undefined;
      regularWindowEvent(info?.windowId, 'tab-removed', {tab: tabId, windowClosing: info?.isWindowClosing, windowType: windowTypes.get(info?.windowId), own},
        () => remember('tab-removed', {tab: tabId, own, windowClosing: info?.isWindowClosing}));
    });
    chrome.tabs?.onReplaced?.addListener((added, removed) => {
      if (!chrome.tabs?.get) return;
      void chrome.tabs.get(added).then(tab => { if (tab && !tab.incognito) { wake('tabs.onReplaced'); return note('tab-replaced', {added, removed}); } }).catch(() => {});
    });
    chrome.tabs?.onAttached?.addListener((tabId, info) => {
      regularWindowEvent(info?.newWindowId, 'tab-attached', {tab: tabId, index: info?.newPosition, windowType: windowTypes.get(info?.newWindowId)},
        () => remember('tab-attached', {tab: tabId, win: info?.newWindowId}));
    });
    chrome.tabs?.onDetached?.addListener((tabId, info) => {
      regularWindowEvent(info?.oldWindowId, 'tab-detached', {tab: tabId, index: info?.oldPosition, windowType: windowTypes.get(info?.oldWindowId)});
    });
    chrome.tabs?.onActivated?.addListener(info => {
      const own = ownTabs.has(info?.tabId) || undefined;
      regularWindowEvent(info?.windowId, 'tab-activated', {tab: info?.tabId, own}, () => remember('tab-activated', {tab: info?.tabId, own}));
    });
    chrome.windows?.onCreated?.addListener(w => {
      if (!Number.isSafeInteger(w?.id) || w.incognito) return;
      wake('windows.onCreated');
      windowTypes.set(w.id, w.type || 'unknown');
      remember('window-created', {win: w.id, type: w.type});
      void note('window-created', {win: w.id, type: w.type, state: w.state});
    });
    chrome.windows?.onRemoved?.addListener(id => {
      const type = windowTypes.get(id);
      if (!windowTypes.delete(id)) return;
      wake('windows.onRemoved');
      remember('window-removed', {win: id, type});
      void note('window-removed', {win: id, type});
    });
    chrome.windows?.onFocusChanged?.addListener(id => { if (!windowTypes.has(id)) return; wake('windows.onFocusChanged'); remember('window-focus', {win: id}); });
    chrome.runtime?.onStartup?.addListener(() => { wake('runtime.onStartup'); remember('browser-startup', {}); void note('browser-startup'); });
    chrome.alarms?.onAlarm?.addListener(({name}) => { wake('alarm', {alarm: name}); remember('alarm', {name}); });
    // Observe only: never answers, so other listeners handle the message.
    chrome.runtime?.onMessage?.addListener(message => {
      wake('message', {action: message?.action, channel: message?.channel});
      if (message?.action && message.action !== 'STATE' && message.action !== 'STATUS') remember('message', {action: message.action});
      return false;
    });
    const manifest = chrome.runtime?.getManifest?.() || {};
    void note('worker-start', {version: manifest.version_name || manifest.version});
    setTimeout(() => { void store?.drain(); void globalThis.ArboraDebug?.drain?.(); }, 4000);
    return;
  }

  // ---- Page: Settings › Diagnostics ---------------------------------------------------------------
  const CHANNEL = 'TabTreeManagerV1';
  const ask = (action, extra = {}) => new Promise((resolve, reject) => {
    try {
      chrome.runtime.sendMessage({channel: CHANNEL, action, ...extra}, response => {
        const error = chrome.runtime.lastError;
        if (error) reject(Error(error.message));
        else if (!response?.ok) reject(Error(response?.error || 'No answer from Arbora.'));
        else resolve(response.data);
      });
    } catch (error) { reject(error); }
  });
  // Duplicates as the Android Duplicate Tabs section counts them: same address ignoring #part, and same title.
  const dupKey = tab => String(tab.url || '').split('#')[0] + '\u0000' + String(tab.title || '');

  /** Compares the browser's open tabs and windows with the Tree. Read-only: nothing is opened or closed. */
  async function snapshot() {
    const base = chrome.runtime.getURL('');
    let tabs = [], windows = [], windowError, queryFailed = false;
    try { tabs = await chrome.tabs.query({}); } catch (error) { windowError = errorText(error); queryFailed = true; }
    try { windows = await chrome.windows.getAll({windowTypes: ['normal', 'popup', 'panel', 'app', 'devtools']}); }
    catch (_) { try { windows = await chrome.windows.getAll(); } catch (error) { windowError = errorText(error); } }
    const state = await ask('JOURNAL_SNAPSHOT');
    const session = state?.session;
    const origin = await origins();
    const links = state?.links || {}, natives = state?.nativeIds || {};
    const folders = new Map((session?.folders || []).map(f => [f.id, f]));
    const path = id => { const out = []; let f = folders.get(id), guard = 0;
      while (f && guard++ < 20) { out.unshift(f.id === session.inboxId ? 'Dynamic' : f.name); f = folders.get(f.parentId); }
      return out.join(' / '); };
    const saved = (session?.activeTabs || []).map(t => ({id: t.id, url: addr(t.url), title: title(t.title), path: path(t.folderId),
      link: links[t.id] || 'unknown', nativeId: natives[t.id] ?? null, origin: origin[t.id]}));
    const groups = new Map();
    for (const t of session?.activeTabs || []) {
      const key = dupKey(t);
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(t.id);
    }
    const byId = new Map(saved.map(t => [t.id, t]));
    const duplicates = [...groups.values()].filter(ids => ids.length > 1).map(ids => ids.map(id => byId.get(id)));
    const browserTabs = tabs.filter(t => !t.incognito).map(t => ({id: t.id, win: t.windowId, index: t.index, opener: t.openerTabId,
      active: t.active, discarded: t.discarded || undefined, url: addr(t.url || t.pendingUrl), title: title(t.title),
      own: String(t.url || t.pendingUrl || '').startsWith(base) || undefined}));
    const linkedNative = new Set(Object.values(natives));
    const notInTree = browserTabs.filter(t => !t.own && !linkedNative.has(t.id));
    const count = status => saved.filter(t => t.link === status).length;
    const summary = {
      browserTabs: browserTabs.filter(t => !t.own).length,
      windows: windows.filter(w => !w.incognito).map(w => ({win: w.id, type: w.type, state: w.state,
        tabs: browserTabs.filter(t => t.win === w.id && !t.own).length})),
      savedInTree: saved.length, linked: count('linked'), notOpen: count('unlinked'), linkedButNotSeen: count('linked-not-observed'),
      provisional: count('linked-provisional'), closedTabs: session?.closedTabs?.length ?? 0,
      openButNotInTree: notInTree.length, duplicateGroups: duplicates.length,
      duplicateEntries: duplicates.reduce((n, g) => n + g.length, 0),
      pendingNativeTabs: state?.pendingNativeTabs, ignoredRemovals: state?.notices?.ignoredRemovals,
      replacementConflicts: state?.notices?.replacementConflicts, eventErrors: state?.notices?.eventErrors,
      activeSource: state?.activeSource, runtime: state?.runtimeInfo, windowError,
      // 0.9.3: how new tabs were filed since the worker started.
      placement: state?.notices?.placement};
    const missing = unlinkedEvidence(session?.activeTabs || [], links, natives, tabs, base, windows, queryFailed);
    const snap = {t: new Date().toISOString(), summary, duplicates, notInTree, browserTabs, saved, missing};
    if (missing.length) await note('tree-not-open',{count:missing.length,entries:missing.slice(0,100)});
    await note('snapshot', {summary});
    return snap;
  }
  function describe(snap) {
    const s = snap.summary, lines = [];
    lines.push(`Snapshot ${snap.t.slice(0, 19).replace('T', ' ')}`);
    lines.push(`Browser: ${s.browserTabs} tabs in ${s.windows.length} window(s): ` +
      s.windows.map(w => `#${w.win} ${w.type || '?'} (${w.tabs})`).join(', '));
    lines.push(`Tree: ${s.savedInTree} saved · ${s.linked} linked · ${s.notOpen} not open · ${s.linkedButNotSeen} linked but not seen · ${s.closedTabs} closed`);
    lines.push(`Open but not in the Tree: ${s.openButNotInTree} · waiting: ${s.pendingNativeTabs ?? '?'}`);
    lines.push(`Duplicates: ${s.duplicateGroups} groups, ${s.duplicateEntries} entries`);
    if (s.placement) lines.push(`New tabs placed: under opener ${s.placement.opener ?? 0} · under previous tab ${s.placement['previous-active'] ?? 0}` +
      ` · from menu ${s.placement.menu ?? 0} · to Dynamic ${s.placement.dynamic ?? 0}`);
    lines.push(`Ignored removals: ${JSON.stringify(s.ignoredRemovals || {})} · replacement conflicts: ${s.replacementConflicts ?? 0} · event errors: ${s.eventErrors ?? 0}`);
    for (const group of snap.duplicates.slice(0, 30)) {
      lines.push('');
      for (const t of group) {
        const o = t.origin;
        lines.push(`${t.link === 'linked' ? '●' : '○'} ${t.url} · ${t.path} · ${t.link}` +
          (o ? ` · came from: ${o.how}${o.windowType ? ' in ' + o.windowType + ' window' : ''}${o.created?.opener !== undefined ? ', opener ' + o.created.opener : ''}` : ' · origin not recorded'));
      }
    }
    if (snap.duplicates.length > 30) lines.push('', `…and ${snap.duplicates.length - 30} more groups (in the export).`);
    return lines.join('\n');
  }
  const formatLine = e => {
    const {t, at, ev, ...rest} = e;
    const text = ev === 'snapshot' ? JSON.stringify({savedInTree: rest.summary?.savedInTree, notOpen: rest.summary?.notOpen,
      duplicateEntries: rest.summary?.duplicateEntries}) : JSON.stringify(rest);
    return `${t.slice(11, 23)} ${at === 'page' ? 'P' : 'W'} ${ev} ${text === '{}' ? '' : text}`;
  };
  // Folder files and entries still held in Arbora are combined, without repeats.
  const combine = (folder, held) => {
    const seen = new Set(), out = [];
    for (const e of [...(folder || []), ...held]) { const key = e.t + '|' + e.at + '|' + e.ev; if (!seen.has(key)) { seen.add(key); out.push(e); } }
    return out.sort((a, b) => String(a.t).localeCompare(String(b.t)));
  };
  async function bundle(historyLimit = null) {
    const manifest = chrome.runtime.getManifest();
    let snap, snapError, launch;
    try { snap = await snapshot(); } catch (error) { snapError = errorText(error); }
    try { launch = await ask('LAUNCH_DIAGNOSTIC'); } catch (_) { launch = null; }
    const failed=()=>({entries:[],reason:'error'});
    const limited = historyLimit === null ? null : await Logs.recentHistoryEntries(historyLimit);
    const journalFolder = limited ? limited.journal : await store.folderEntries().catch(failed);
    const debugFolder = limited ? limited.debug : await (globalThis.ArboraDebug?.folderEntries?.() ?? Promise.resolve({entries: []})).catch(failed);
    return {kind: 'arbora-android-diagnostics', version: manifest.version_name || manifest.version, exportedAt: new Date().toISOString(),
      addresses: fullUrls ? 'full' : 'site + fingerprint', level: detailed() ? 'detailed' : 'normal', userAgent: navigator.userAgent,
      folder: {journalFiles: journalFolder.files ?? 0, debugFiles: debugFolder.files ?? 0, reason: journalFolder.reason || debugFolder.reason,
        history: historyLimit === null ? {mode:'all'} : {mode:'latest',maxSavedFiles:historyLimit},
        status: (await chrome.storage.local.get(Logs.FOLDER_STATUS))[Logs.FOLDER_STATUS] || null},
      snapshot: snap, snapshotError: snapError, launchCounters: launch,
      journal: combine(journalFolder.entries, await store.read()), origins: await origins(),
      debugLog: combine(debugFolder.entries, globalThis.ArboraDebug ? await globalThis.ArboraDebug.read() : [])};
  }
  const fileName = () => 'arbora-android-diagnostics-' + new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-') + '.json';

  function wire() {
    const view = document.getElementById('journalLog');
    if (!view || !store) return;
    const status = document.getElementById('journalStatus');
    const say = text => { if (status) status.textContent = text; };
    const exportStatus = document.getElementById('journalExportStatus');
    const historyMode = document.getElementById('journalHistoryMode');
    const historyCount = document.getElementById('journalHistoryCount');
    function updateHistoryControls(enabled = Logs.enabled) {
      if (historyMode) historyMode.disabled = !enabled;
      if (historyCount) historyCount.disabled = !enabled || historyMode?.value !== 'latest';
    }
    historyMode?.addEventListener('change',()=>updateHistoryControls());
    const sayExport = text => { if (exportStatus) exportStatus.textContent = text; };
    const content = document.getElementById('diagContent');
    const onBox = document.getElementById('diagOn'), levelBox = document.getElementById('diagLevel'), modeBox = document.getElementById('journalUrls');
    const folderLine = document.getElementById('diagFolderStatus');
    const paintEnabled = on => {
      if (onBox) onBox.checked = on;
      const label = document.getElementById('diagOnLabel');
      if (label) label.textContent = on ? 'Enabled' : 'Disabled';
      const exportButton = document.getElementById('journalExport');
      if (exportButton) exportButton.disabled = !on;
      updateHistoryControls(on);
      if (!content) return;
      content.classList.toggle('diag-disabled', !on);
      content.setAttribute('aria-disabled', String(!on));
      for (const el of content.querySelectorAll('button,input,select')) el.disabled = !on;
      updateFileControls(on);
    };
    chrome.storage.local.get([Logs.SETTING_ON, Logs.SETTING_LEVEL, MODE]).then(r => {
      paintEnabled(r[Logs.SETTING_ON] !== false);
      if (levelBox) levelBox.value = r[Logs.SETTING_LEVEL] === 'detailed' ? 'detailed' : 'normal';
      if (modeBox) modeBox.value = r[MODE] === 'full' ? 'full' : 'site';
    }).catch(() => {});
    onBox?.addEventListener('change', async () => {
      const on = onBox.checked;
      if (!on) { await globalThis.ArboraDebug?.log('diagnostics-off'); await note('diagnostics-off'); }
      await chrome.storage.local.set({[Logs.SETTING_ON]: on});
      Logs.settings.enabled = on;
      paintEnabled(on);
      if (on) { await globalThis.ArboraDebug?.log('diagnostics-on'); await note('diagnostics-on'); }
    });
    levelBox?.addEventListener('change', () => void chrome.storage.local.set({[Logs.SETTING_LEVEL]: levelBox.value === 'detailed' ? 'detailed' : 'normal'}));
    modeBox?.addEventListener('change', () => void chrome.storage.local.set({[MODE]: modeBox.value === 'full' ? 'full' : 'site'}));
    const fileList = document.getElementById('diagFilesList');
    const fileStatus = document.getElementById('diagFilesStatus');
    const refreshFiles = document.getElementById('diagFilesRefresh');
    const selectAllFiles = document.getElementById('diagFilesSelectAll');
    const bulkDownload = document.getElementById('diagFilesDownloadSelected');
    const bulkDelete = document.getElementById('diagFilesDeleteSelected');
    const selectedCount = document.getElementById('diagFilesSelectedCount');
    const totalCount = document.getElementById('diagFilesTotalCount');
    let fileCountState = 'pending';
    const selectedFiles = new Set();
    const removedFiles = new Map();
    let files = [], fileRefresh = 0, fileBusy = false, listing = 0;
    function updateFileControls(enabled = Logs.enabled) {
      const disabled = !enabled || fileBusy;
      if (refreshFiles) refreshFiles.disabled = disabled;
      if (selectAllFiles) {
        selectAllFiles.disabled = disabled || !files.length;
        selectAllFiles.checked = files.length > 0 && selectedFiles.size === files.length;
        selectAllFiles.indeterminate = selectedFiles.size > 0 && selectedFiles.size < files.length;
      }
      if (bulkDownload) bulkDownload.disabled = disabled || !selectedFiles.size;
      if (bulkDelete) bulkDelete.disabled = disabled || !selectedFiles.size;
      if (selectedCount) selectedCount.textContent = selectedFiles.size + ' selected';
      if (totalCount) {
        const journals=files.filter(entry=>entry.name.startsWith('journal-')).length;
        const debugs=files.filter(entry=>entry.name.startsWith('debug-')).length;
        totalCount.textContent = fileCountState === 'pending' ? 'Counting saved log files…' :
          fileCountState === 'unavailable' ? 'Saved log file count unavailable.' :
          files.length + ' saved log file' + (files.length===1?'':'s') + ' · ' + journals + ' journal · ' + debugs + ' debug';
      }
      for (const input of fileList?.querySelectorAll('input,button') || []) {
        input.disabled = disabled;
        if (input.type === 'checkbox') input.checked = selectedFiles.has(input.dataset.logName);
      }
    }
    function saveDownload(file, name) {
      const link = document.createElement('a'); link.href = URL.createObjectURL(file); link.download = name;
      document.body.append(link); link.click(); link.remove();
      setTimeout(() => URL.revokeObjectURL(link.href), 60000);
    }
    function removeDisplayed(entry) {
      ++fileRefresh;
      removedFiles.set(entry.name, entry);
      files = files.filter(file => file.name !== entry.name);
      selectedFiles.delete(entry.name);
      for (const input of fileList.querySelectorAll('input[data-log-name]')) {
        if (input.dataset.logName === entry.name) input.closest?.('.diag-file-row')?.remove();
      }
      updateFileControls();
    }
    const showFiles = async ({force = false} = {}) => {
      if (!fileList || !fileStatus || (!force && (fileBusy || selectedFiles.size))) return;
      const generation = ++fileRefresh;
      let result;
      listing++;
      try { result = await Logs.listLogFiles(); }
      finally { listing--; }
      if (generation !== fileRefresh || (!force && (fileBusy || selectedFiles.size))) return;
      // Some providers briefly list a deleted entry. Do not resurrect that same revision.
      if (!result.reason) for (const [name, deleted] of removedFiles) {
        if (!result.files.some(entry => entry.name === name && entry.lastModified === deleted.lastModified && entry.size === deleted.size)) removedFiles.delete(name);
      }
      files = result.files.filter(entry => {
        const deleted = removedFiles.get(entry.name);
        return !deleted || entry.lastModified !== deleted.lastModified || entry.size !== deleted.size;
      });
      fileCountState = result.reason ? 'unavailable' : 'known';
      selectedFiles.clear();
      fileList.replaceChildren();
      fileStatus.textContent = result.reason ? 'Logs folder unavailable: ' + String(result.reason).replace(/-/g, ' ') :
        files.length ? '' : 'No saved diagnostic logs.';
      for (const entry of files) {
        const line = document.createElement('div'); line.className = 'diag-file-row';
        const check = document.createElement('input');check.type = 'checkbox';check.dataset.logName = entry.name;
        check.setAttribute('aria-label','Select ' + entry.name);
        check.addEventListener('change', () => {
          if (check.checked) selectedFiles.add(entry.name); else selectedFiles.delete(entry.name);
          updateFileControls();
        });
        const name = document.createElement('span');
        name.className = 'diag-file-name'; name.textContent = entry.name;
        const date = document.createElement('small'); date.textContent = new Date(entry.lastModified).toLocaleString();
        const download = document.createElement('button'); download.type = 'button'; download.textContent = 'Download';
        const remove = document.createElement('button'); remove.type = 'button'; remove.textContent = '🗑';
        remove.setAttribute('aria-label', 'Delete ' + entry.name);
        download.addEventListener('click', async () => {
          if (fileBusy || !Logs.enabled) return;
          try { saveDownload(await Logs.downloadLogFile(entry), entry.name); }
          catch (error) { fileStatus.textContent = 'Download failed: ' + errorText(error); }
        });
        remove.addEventListener('click', async () => {
          if (fileBusy || !Logs.enabled || !window.confirm('Delete this saved diagnostic log?\n' + entry.name)) return;
          fileBusy = true; updateFileControls();
          try { await Logs.deleteLogFile(entry); removeDisplayed(entry); await showFiles({force:true}); }
          catch (error) { fileStatus.textContent = 'Delete failed: ' + errorText(error); }
          finally { fileBusy = false; updateFileControls(); }
        });
        const description = document.createElement('div'); description.append(name, date);
        line.append(check, description, download, remove); fileList.append(line);
      }
      updateFileControls();
    };
    refreshFiles?.addEventListener('click', () => {
      if (fileBusy || !Logs.enabled) return;
      selectedFiles.clear();updateFileControls();void showFiles();
    });
    selectAllFiles?.addEventListener('change', () => {
      selectedFiles.clear();
      if (selectAllFiles.checked) for (const entry of files) selectedFiles.add(entry.name);
      updateFileControls();
    });
    bulkDownload?.addEventListener('click', async () => {
      if (fileBusy || !Logs.enabled || !selectedFiles.size) return;
      const entries=files.filter(entry=>selectedFiles.has(entry.name));
      fileBusy=true;updateFileControls();
      try {
        const archive=await buildLogZip(entries, entry=>Logs.downloadLogFile(entry));
        saveDownload(archive, 'arbora-logs-' + new Date().toISOString().slice(0,19).replace(/[:T]/g,'-') + '.zip');
        fileStatus.textContent=entries.length + ' selected log(s) downloaded as ZIP.';
      } catch (error) { fileStatus.textContent='Download failed: ' + errorText(error); }
      finally { fileBusy=false;updateFileControls(); }
    });
    bulkDelete?.addEventListener('click', async () => {
      if (fileBusy || !Logs.enabled || !selectedFiles.size) return;
      const entries=files.filter(entry=>selectedFiles.has(entry.name));
      if (!window.confirm('Delete ' + entries.length + ' selected diagnostic log(s)? This also removes them from the shared folder.')) return;
      fileBusy=true;updateFileControls();
      try {
        const result=await deleteSelectedLogs(entries, entry=>Logs.deleteLogFile(entry), removeDisplayed);
        await showFiles({force:true});
        fileStatus.textContent='Deleted ' + result.deleted + ' log(s).' + (result.failed.length ? ' Failed (' + result.failed.length + '): ' + result.failed.join(', ') : '');
      } finally {fileBusy=false;updateFileControls();}
    });
    updateFileControls();
    void showFiles();
    let folderGeneration = 0;
    const showFolder = async () => {
      if (!folderLine) return;
      const generation = ++folderGeneration;
      const st = (await chrome.storage.local.get(Logs.FOLDER_STATUS))[Logs.FOLDER_STATUS];
      const j = await store.counts(), d = await (globalThis.ArboraDebug?.counts?.() ?? Promise.resolve({current: 0, heldFiles: 0}));
      if (generation !== folderGeneration) return;
      const held = j.heldFiles + d.heldFiles;
      const written = st?.lastWrite ? `Last successful write by this device to "${Logs.FOLDER}" at ${new Date(st.lastWrite).toLocaleString()}.`
        : `Nothing written to "${Logs.FOLDER}" in the sync folder yet.`;
      const why = st?.reason && st.reason !== 'ok' ? ` Last attempt: ${String(st.reason).replace(/-/g, ' ')}.` : '';
      folderLine.textContent = `${written}${why} In Arbora now: ${j.current + d.current} entries in current files, ${held} full file(s) waiting.`;
    };
    let journalGeneration = 0;
    const show = async () => {
      const generation = ++journalGeneration;
      const list = await store.read();
      if (generation !== journalGeneration) return;
      view.textContent = list.length ? list.slice(-300).reverse().map(formatLine).join('\n') : 'The tab journal is empty.';
      await showFolder();
    };
    let showQueued = false;
    const watched = [LOG, 'arboraAndroidDebugLogV1'].flatMap(key => [key + ':worker', key + ':page', key + ':held:worker', key + ':held:page']).concat(Logs.FOLDER_STATUS);
    chrome.storage.onChanged?.addListener((changes, area) => {
      if (area === 'local' && changes[Logs.FOLDER_STATUS] && !listing) void showFiles();
      if (area !== 'local' || showQueued || !watched.some(key => changes[key])) return;
      showQueued = true; setTimeout(() => { showQueued = false; void show(); }, 500);
    });
    const refreshVisible = () => {
      const panel = document.getElementById('settingsPanel');
      if (document.visibilityState === 'visible' && panel?.dataset.tab === 'diagnostics' && !panel.classList.contains('hidden')) {
        void showFolder(); if (!listing) void showFiles();
      }
    };
    document.addEventListener?.('visibilitychange', refreshVisible);
    document.addEventListener?.('click', event => { if (event.target.closest?.('[data-settings-tab="diagnostics"]')) refreshVisible(); });
    if (typeof setInterval === 'function') setInterval(refreshVisible, 5000);
    const markInput = document.getElementById('journalMarkText');
    document.getElementById('journalMark')?.addEventListener('click', async () => {
      const text = (markInput?.value || '').trim().slice(0, 200) || 'mark';
      await note('mark', {note: text});
      await globalThis.ArboraDebug?.log('mark', {note: text});
      if (markInput) markInput.value = '';
      say('Mark added.');
    });
    const report = document.getElementById('journalSnapshot');
    document.getElementById('journalTakeSnapshot')?.addEventListener('click', async () => {
      say('Taking a snapshot…');
      try { const snap = await snapshot(); if (report) report.textContent = describe(snap); say('Snapshot added to the journal.'); }
      catch (error) { say('Snapshot failed: ' + errorText(error)); }
    });
    document.getElementById('journalWriteNow')?.addEventListener('click', async () => {
      const results = [await store.drain(), await globalThis.ArboraDebug?.drain?.()];
      const written = results.reduce((n, r) => n + (r?.written || 0), 0);
      const reason = results.find(r => r?.reason)?.reason;
      say(written ? `${written} file(s) written to the sync folder.` : reason ? `Not written: ${String(reason).replace(/-/g, ' ')}.`
        : 'No full files waiting (a file is written every 300 entries).');
      await showFolder(); await showFiles();
    });
    document.getElementById('journalExport')?.addEventListener('click', async () => {
      let limit=null;
      if (historyMode?.value==='latest') {
        const raw=historyCount?.value?.trim() || '';
        if (!/^\d+$/.test(raw) || !Number.isSafeInteger(Number(raw))) { sayExport('Enter a non-negative whole number of saved files.'); return; }
        limit=Number(raw);
      }
      sayExport('Preparing the export…');
      try {
        const blob = new Blob([JSON.stringify(await bundle(limit), null, 1)], {type: 'application/json'});
        const link = document.createElement('a');
        link.href = URL.createObjectURL(blob); link.download = fileName();
        document.body.append(link); link.click(); link.remove();
        setTimeout(() => URL.revokeObjectURL(link.href), 60000);
        sayExport('Saved to Downloads as ' + link.download + '.');
      } catch (error) { sayExport('Export failed: ' + errorText(error)); }
    });
    document.getElementById('journalShare')?.addEventListener('click', async () => {
      try {
        const file = new File([JSON.stringify(await bundle(), null, 1)], fileName(), {type: 'application/json'});
        if (!navigator.canShare?.({files: [file]})) { say('Sharing files isn\'t available here. Use Export file or Copy.'); return; }
        await navigator.share({files: [file], title: 'Arbora diagnostics'});
        say('Shared.');
      } catch (error) { if (error?.name !== 'AbortError') say('Share failed: ' + errorText(error)); }
    });
    // Copy exactly the rendered Journal, immediately in the user's tap. Export/Share
    // remain the way to retrieve the full diagnostic bundle and historical files.
    const resetJournalCopy = () => {}; // compatibility with Debug Clear; no prepared payload remains
    document.getElementById('journalCopy')?.addEventListener('click', async () => {
      if (!Logs.enabled) return;
      try { await navigator.clipboard.writeText(view.textContent || ''); say('Copied.'); }
      catch (_) { say('Copy failed. Select the text and copy it by hand.'); }
    });
    api.resetPreparedCopy = resetJournalCopy;

    document.getElementById('journalClear')?.addEventListener('click', async () => {
      resetJournalCopy?.(); await store.clear(); await globalThis.ArboraDebug?.clear(); await note('journal-cleared');
      if (report) report.textContent = '';
      say('Logs kept in Arbora cleared. Files already in the sync folder and saved-tab origins are kept.');
      await show();
    });
    void show();
    setTimeout(() => void store.drain(), 3000);
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', wire);
  else wire();
})();
