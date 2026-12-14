/* Arbora for Android debug log and the shared log store (0.9.2).
 *
 * Debug log: recent steps (worker start, Sync messages, folder access, restore, Tree actions, health)
 * shown in Settings › Diagnostics. Only actions, counts and error messages: never URLs, titles or passphrases.
 *
 * Log store (used by this debug log and by the tab journal): each writer (worker, page) appends to its own
 * current file of up to 300 entries in extension storage. A full file is sealed and written to the sync folder
 * as "Arbora logs/<kind>-<device>-<date>-<time>-<w|p>.jsonl" (unencrypted). While the folder can't be reached,
 * sealed files wait in extension storage (up to 20 per writer; the oldest is dropped after that). Files in the
 * folder older than 30 days are deleted; only Arbora's own log files are ever touched.
 * Settings › Diagnostics has a master switch (on by default): when it is off nothing is recorded at all. */
'use strict';
(() => {
  const KEY = 'arboraAndroidDebugLogV1';
  const SETTING_ON = 'arboraAndroidDiagnosticsOnV1';
  const SETTING_LEVEL = 'arboraAndroidDiagnosticsLevelV1';
  const FOLDER_STATUS = 'arboraAndroidLogFolderStatusV1';
  const ACCESS_LOSS = 'arboraAndroidFolderAccessLossV1';
  const ACCESS_RECOVERED = 'arboraAndroidFolderAccessRecoveredV1';
  const SEGMENT = 300;        // entries per file
  const HELD = 20;            // sealed files kept per writer while the folder is unavailable
  const KEEP_DAYS = 30;       // files in the folder
  const FOLDER = 'Arbora logs';
  const where = typeof document === 'undefined' ? 'worker' : 'page';
  const local = () => globalThis.chrome?.storage?.local;

  // ---- settings shared by every log ------------------------------------------------------------
  const settings = {enabled: true, detailed: false};
  // Nothing is recorded until the master switch has been read, so a disabled phone never logs its first events.
  let settingsReady = null;
  try {
    settingsReady = local()?.get([SETTING_ON, SETTING_LEVEL]).then(r => {
      settings.enabled = r[SETTING_ON] !== false; settings.detailed = r[SETTING_LEVEL] === 'detailed';
    }).catch(() => {}).finally(() => { settingsReady = null; }) ?? null;
    globalThis.chrome?.storage?.onChanged?.addListener((changes, area) => {
      if (area !== 'local') return;
      if (changes[SETTING_ON]) settings.enabled = changes[SETTING_ON].newValue !== false;
      if (changes[SETTING_LEVEL]) settings.detailed = changes[SETTING_LEVEL].newValue === 'detailed';
    });
  } catch (_) { /* storage unavailable: defaults */ }

  // ---- folder writer ---------------------------------------------------------------------------
  let cleanedOn = null;
  const pad = n => String(n).padStart(2, '0');
  const stamp = iso => { const d = new Date(iso); return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}-${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}-${String(d.getUTCMilliseconds()).padStart(3, '0')}`; };
  const ownFile = /^(journal|debug)-([a-z0-9]{1,16})-(\d{4})-(\d{2})-(\d{2})-\d{6}(?:-n?\d+)*-[wp]\.jsonl$/i;
  // One notification channel for all folder users, independent of Diagnostics being enabled.
  // Never prompt from a worker or include file names, paths, page data or raw exception messages.
  const recentLoss = new Map();
  const permissionError = reason => ['permission-prompt','permission-denied','NotAllowedError','SecurityError','no-handle','root-unreachable'].includes(reason);
  function reportAccessLoss(operation, reason) {
    if (!permissionError(reason)) return;
    const key = operation + ':' + reason;
    const now = Date.now();
    if (now - (recentLoss.get(key) ?? -Infinity) < 15000) return;
    recentLoss.set(key, now);
    const event = {operation, reason, context: where, time: now};
    // Never await the debug append here: this may be called from that very log's drain.
    void globalThis.ArboraDebug?.log('folder-access-loss', {operation, reason, writer: where, time: now});
    try { void local()?.set({[ACCESS_LOSS]: event}).catch(() => {}); } catch (_) { /* storage unavailable */ }
  }
  function resetAccessLoss() { recentLoss.clear(); }
  async function logsFolder(create = true, operation = 'logs-list') {
    const store = globalThis.ArboraSyncStore?.indexedDbStore?.();
    if (!store) return {reason: 'sync-not-loaded'};
    const connection = await store.connection();
    const directory = connection?.location?.directory;
    if (!connection) return {reason: 'no-sync-folder'};
    if (!directory) { reportAccessLoss(operation, 'no-handle'); return {reason: 'no-sync-folder'}; }
    try {
      const permission = await directory.queryPermission({mode: 'readwrite'});
      if (permission !== 'granted') {
        reportAccessLoss(operation, 'permission-' + permission);
        return {reason: 'permission-' + permission};
      }
      const device = (await store.device())?.deviceId || 'phone';
      return {folder: await directory.getDirectoryHandle(FOLDER, {create}), device};
    } catch (error) {
      reportAccessLoss(operation, create && error?.name === 'NotFoundError' ? 'root-unreachable' : error?.name);
      throw error;
    }
  }
  /** Newest N saved files across both log kinds for this device only. The filename
   * timestamp is the first entry time, not the sync provider's modification time. */
  async function recentHistoryEntries(limit) {
    if (!Number.isSafeInteger(limit) || limit < 0) throw Error('Choose a non-negative saved file count.');
    const result={journal:{entries:[],files:0},debug:{entries:[],files:0}};
    // Current-only exports must not enumerate or open the historical folder.
    if (limit === 0) return result;
    try {
      const target=await logsFolder(false,'diagnostics-export');
      if (!target.folder) {
        result.journal.reason=target.reason; result.debug.reason=target.reason;
        return result;
      }
      const candidates=[];
      for await (const [name,handle] of target.folder.entries()) {
        const m=handle.kind==='file' && name.match(ownFile);
        if (!m || m[2]!==target.device) continue;
        const timestamp=name.slice(m[1].length+m[2].length+2);
        candidates.push({name,handle,kind:m[1],timestamp});
      }
      candidates.sort((a,b)=>b.timestamp.localeCompare(a.timestamp)||b.name.localeCompare(a.name));
      for (const entry of candidates.slice(0,limit)) {
        let text;
        try { text=await (await entry.handle.getFile()).text(); }
        catch (error) { if (error?.name==='NotFoundError') continue; throw error; }
        const group=result[entry.kind];
        group.files++;
        for (const line of text.split('\n')) if (line.trim()) {
          try { group.entries.push(JSON.parse(line)); } catch (_) { /* partial line */ }
        }
      }
    } catch (error) {
      reportAccessLoss('diagnostics-export',error?.name);
      result.journal.reason=result.debug.reason=String(error?.name||'error');
    }
    return result;
  }
  // The diagnostic file manager is deliberately confined to recognised files inside Arbora logs.
  async function listLogFiles() {
    try {
      const target = await logsFolder(false, 'logs-list');
      if (!target.folder) return {files: [], reason: target.reason};
      const files = [];
      for await (const [name, handle] of target.folder.entries()) {
        if (handle.kind !== 'file' || !ownFile.test(name)) continue;
        try {
          const file = await handle.getFile();
          files.push({name, lastModified: file.lastModified, size: file.size, folder: target.folder, handle});
        } catch (error) {
          if (error?.name !== 'NotFoundError') throw error;
        }
      }
      files.sort((a,b) => b.lastModified - a.lastModified || a.name.localeCompare(b.name));
      return {files};
    } catch (error) {
      reportAccessLoss('logs-list', error?.name);
      return {files: [], reason: error?.name === 'NotFoundError' ? undefined : String(error?.name || 'error')};
    }
  }
  async function checkedLogFile(entry, operation) {
    if (!entry || !ownFile.test(entry.name)) throw Error('Not an Arbora log file.');
    const target = await logsFolder(false, operation);
    if (!target.folder && permissionError(target.reason)) throw Error('Sync folder access lost. Grant access again, then retry.');
    if (!target.folder || !(await target.folder.isSameEntry(entry.folder))) throw Error('The logs folder changed; refresh the list.');
    const handle = await target.folder.getFileHandle(entry.name);
    if (!(await handle.isSameEntry(entry.handle))) throw Error('The log file changed; refresh the list.');
    const file = await handle.getFile();
    if (file.lastModified !== entry.lastModified || file.size !== entry.size) throw Error('The log file changed; refresh the list.');
    return {folder: target.folder, file};
  }
  async function downloadLogFile(entry) {
    try { return (await checkedLogFile(entry, 'logs-download')).file; }
    catch (error) { reportAccessLoss('logs-download', error?.name); throw error; }
  }
  async function deleteLogFile(entry) {
    try {
      const {folder} = await checkedLogFile(entry, 'logs-delete');
      await folder.removeEntry(entry.name);
    } catch (error) { reportAccessLoss('logs-delete', error?.name); throw error; }
  }
  async function setStatus(change) {
    try {
      const current = (await local().get(FOLDER_STATUS))[FOLDER_STATUS] || {};
      await local().set({[FOLDER_STATUS]: {...current, ...change, at: new Date().toISOString(), by: where}});
    } catch (_) { /* status is informational */ }
  }
  async function writeFile(folder, name, entries) {
    // Never overwrite: a name already in the folder gets -2, -3 … before the writer letter.
    for (let n = 2; n < 100; n++) {
      const exists = await folder.getFileHandle(name).then(() => true, error => {
        if (error?.name === 'NotFoundError') return false;
        throw error;
      });
      if (!exists) break;
      name = name.replace(/(?:-n\d+)?-([wp])\.jsonl$/, `-n${n}-$1.jsonl`);
    }
    const handle = await folder.getFileHandle(name, {create: true});
    const writer = await handle.createWritable();
    try { await writer.write(entries.map(e => JSON.stringify(e)).join('\n') + '\n'); await writer.close(); }
    catch (error) { await writer.abort?.().catch(() => {}); throw error; }
  }
  async function cleanup(folder) {
    const today = new Date().toISOString().slice(0, 10);
    if (cleanedOn === today) return;
    cleanedOn = today;
    const cutoff = Date.now() - KEEP_DAYS * 86400000;
    let removed = 0;
    for await (const [name, handle] of folder.entries()) {
      const m = handle.kind === 'file' && name.match(ownFile);
      if (!m || Date.parse(`${m[3]}-${m[4]}-${m[5]}T23:59:59Z`) >= cutoff) continue;
      try { await folder.removeEntry(name); removed++; } catch (error) { reportAccessLoss('logs-cleanup', error?.name); /* next time */ }
    }
    if (removed) await setStatus({removedOld: removed});
  }

  // ---- one log (debug or journal) ---------------------------------------------------------------
  function createLog(base, kind) {
    const PARTS = [base + ':worker', base + ':page'];
    const QUEUES = [base + ':held:worker', base + ':held:page'];
    const own = base + ':' + where, queue = base + ':held:' + where;
    let chain = Promise.resolve(), pending = [], queued = false, draining = false;

    function append(entry) {
      if (settingsReady) return settingsReady.then(() => append(entry));
      if (!settings.enabled || !local()) return chain;
      pending.push(entry);
      if (queued) return chain;
      queued = true;
      chain = chain.then(async () => {
        queued = false;
        const batch = pending.splice(0);
        const stored = await local().get([own, queue]);
        let list = [...(stored[own] || []), ...batch];
        const held = stored[queue] || [];
        let sealed = 0;
        while (list.length >= SEGMENT) { held.push({first: list[0].t, entries: list.slice(0, SEGMENT)}); list = list.slice(SEGMENT); sealed++; }
        const dropped = Math.max(0, held.length - HELD);
        const values = {[own]: list};
        if (sealed || dropped) values[queue] = held.slice(dropped);
        await local().set(values);
        if (sealed) void drain();
      }).catch(() => {});
      return chain;
    }
    /** Writes this writer's sealed files to the sync folder. Returns what happened, for Diagnostics. */
    function drain() {
      if (draining || !settings.enabled) return Promise.resolve({skipped: true});
      draining = true;
      const run = chain.then(async () => {
        const held = (await local().get(queue))[queue] || [];
        if (!held.length) return {written: 0};
        let target;
        try { target = await logsFolder(true, kind + '-write'); } catch (error) { target = {reason: String(error?.name || 'error')}; }
        if (!target.folder) { await setStatus({waiting: held.length, reason: target.reason}); return {written: 0, reason: target.reason}; }
        let written = 0, failure = null;
        for (const segment of held) {
          const name = `${kind}-${target.device}-${stamp(segment.first)}-${where === 'worker' ? 'w' : 'p'}.jsonl`;
          try { await writeFile(target.folder, name, segment.entries); written++; }
          catch (error) { failure = String(error?.name || 'error'); reportAccessLoss(kind + '-write', failure); break; }
        }
        // Only this writer changes its own queue; new files sealed meanwhile stay after the written ones.
        const now = (await local().get(queue))[queue] || [];
        await local().set({[queue]: now.slice(written)});
        await setStatus({...(written ? {lastWrite: new Date().toISOString(), lastWritten: written} : {}), waiting: now.length - written, reason: failure || 'ok'});
        try { await cleanup(target.folder); } catch (error) { reportAccessLoss('logs-cleanup', error?.name); /* next time */ }
        return {written, failure};
      }).catch(error => ({written: 0, failure: String(error?.name || 'error')})).finally(() => { draining = false; });
      chain = run.then(() => {}, () => {});
      return run;
    }
    async function read() {
      const stored = await local().get([...PARTS, ...QUEUES]);
      return [...QUEUES.flatMap(key => (stored[key] || []).flatMap(s => s.entries)), ...PARTS.flatMap(key => stored[key] || [])]
        .sort((a, b) => a.t.localeCompare(b.t));
    }
    async function counts() {
      const stored = await local().get([...PARTS, ...QUEUES]);
      return {current: PARTS.reduce((n, key) => n + (stored[key] || []).length, 0),
        heldFiles: QUEUES.reduce((n, key) => n + (stored[key] || []).length, 0)};
    }
    async function clear() {
      const empty = Object.fromEntries([...PARTS, ...QUEUES].map(key => [key, []]));
      await local().set(empty);
    }
    /** Every entry of this kind in the folder (this phone only), for the export. */
    async function folderEntries() {
      const target = await logsFolder(false, kind + '-export').catch(error => ({reason: String(error?.name || 'error')}));
      if (!target.folder) return {entries: [], files: 0, reason: target.reason};
      const out = [];
      let files = 0;
      try {
        for await (const [name, handle] of target.folder.entries()) {
          const m = handle.kind === 'file' && name.match(ownFile);
          if (!m || m[1] !== kind || m[2] !== target.device) continue;
          let text;
          try { text = await (await handle.getFile()).text(); }
          catch (error) { if (error?.name === 'NotFoundError') continue; throw error; }
          files++;
          for (const line of text.split('\n')) if (line.trim()) { try { out.push(JSON.parse(line)); } catch (_) { /* partial line */ } }
        }
      } catch (error) {
        reportAccessLoss(kind + '-export', error?.name);
        return {entries: out, files, reason: String(error?.name || 'error')};
      }
      return {entries: out.sort((a, b) => String(a.t).localeCompare(String(b.t))), files};
    }
    return {append, drain, read, counts, clear, folderEntries, PARTS, QUEUES};
  }

  // Full log preparation can take seconds. Copy only on a fresh, focused user tap,
  // never on completion of the asynchronous folder reads.
  function wirePreparedCopy({button, prepare, say, kind = 'diagnostics'}) {
    if (!button) return () => {};
    let prepared = null, busy = false, generation = 0;
    const focused = () => document.visibilityState !== 'hidden' &&
      (typeof document.hasFocus !== 'function' || document.hasFocus()) && navigator.userActivation?.isActive !== false;
    function invalidate() {
      generation++; prepared = null; button.textContent = 'Copy';
    }
    // Vivaldi Android may delay the asynchronous clipboard API. Try the synchronous
    // browser copy command during the explicit tap first, if available.
    function copyDuringTap(text) {
      if (typeof document.execCommand === 'function' && document.body) {
        const active = document.activeElement;
        const area = document.createElement('textarea');
        area.value = text; area.readOnly = true;
        area.style.cssText = 'position:fixed;left:0;top:0;width:1px;height:1px;opacity:0;pointer-events:none';
        area.setAttribute('aria-label','Prepared diagnostic text');
        try {
          document.body.append(area);
          area.focus({preventScroll:true}); area.select(); area.setSelectionRange(0,text.length);
          if (document.execCommand('copy')) return Promise.resolve('command');
        } catch (_) { /* use Clipboard API on the same click */ }
        finally { area.remove(); active?.focus?.({preventScroll:true}); }
      }
      if (!navigator.clipboard?.writeText) return Promise.reject(Error('Clipboard is unavailable.'));
      // Invoke before awaiting anything else.
      return navigator.clipboard.writeText(text).then(() => 'clipboard-api');
    }
    button.addEventListener('click', async () => {
      if (busy || !settings.enabled) return;
      const token = generation;
      if (prepared === null) {
        busy = true; button.disabled = true;
        say('Preparing logs…');
        try {
          const value = await prepare();
          if (token !== generation || !settings.enabled) return;
          prepared = String(value);
          button.textContent = 'Copy prepared logs';
          say('Logs prepared. Tap Copy prepared logs to copy to the clipboard.');
          void globalThis.ArboraDebug?.log('diagnostic-copy-prepared',{kind,characters:prepared.length});
        } catch (_) {
          if (token === generation) say('Could not prepare logs. Try Copy again or Export file.');
        } finally { busy = false; button.disabled = !settings.enabled; }
        return;
      }
      if (!focused()) { say('Return to this tab and tap Copy prepared logs again.'); return; }
      busy = true; button.disabled = true;
      try {
        const method = await copyDuringTap(prepared);
        if (token !== generation) return;
        if (document.visibilityState === 'hidden' || (typeof document.hasFocus === 'function' && !document.hasFocus())) {
          say('Copy was requested while leaving this tab. Tap Copy prepared logs again if needed.');
          void globalThis.ArboraDebug?.log('diagnostic-copy-result',{kind,method,result:'focus-lost'});
          return;
        }
        invalidate(); say('Copied. Paste to verify.');
        void globalThis.ArboraDebug?.log('diagnostic-copy-result',{kind,method,result:'accepted'});
      } catch (error) {
        if (token === generation) say('Copy failed. Tap Copy prepared logs again, or use Export file.');
        void globalThis.ArboraDebug?.log('diagnostic-copy-result',{kind,result:'failed',reason:error?.name || 'error'});
      } finally { busy = false; button.disabled = !settings.enabled; }
    });
    chrome.storage.onChanged?.addListener((changes,area) => {
      if (area === 'local' && (changes[SETTING_ON] || changes.arboraAndroidTabJournalUrlsV1)) invalidate();
    });
    globalThis.window?.addEventListener?.('pagehide',invalidate);
    return invalidate;
  }

  globalThis.ArboraLogStore = {recentHistoryEntries, wirePreparedCopy, ACCESS_LOSS, ACCESS_RECOVERED, reportAccessLoss, resetAccessLoss, createLog, listLogFiles, downloadLogFile, deleteLogFile, settings, SETTING_ON, SETTING_LEVEL, FOLDER_STATUS, FOLDER, SEGMENT, HELD, KEEP_DAYS,
    get enabled() { return settings.enabled; }, get detailed() { return settings.detailed; }};

  // ---- the debug log --------------------------------------------------------------------------
  const store = createLog(KEY, 'debug');
  const PARTS = store.PARTS;
  // An error's name and message aren't enumerable, so JSON would save it as {}. Keep both, wherever the
  // error sits in the details (top level or inside an object, for example {step, error}). A message can
  // quote an address, so web addresses in it are replaced; keys that could hold page data are dropped.
  const isError = v => v instanceof Error || (v && typeof v === 'object' && typeof v.message === 'string' &&
    typeof v.name === 'string' && (typeof v.stack === 'string' || Object.prototype.toString.call(v) === '[object DOMException]'));
  const safeText = text => String(text).replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s'")]+/gi, '<address>').slice(0, 300);
  const errorDetails = e => ({name: String(e.name || 'Error'), message: safeText(e.message)});
  const clean = value => {
    if (value === undefined) return undefined;
    if (isError(value)) return errorDetails(value);
    try {
      return JSON.parse(JSON.stringify(value, (k, v) => {
        if (/url|title|passphrase|text|repeat/i.test(k)) return undefined;
        return isError(v) ? errorDetails(v) : v;
      }));
    } catch { return safeText(value); }
  };

  function log(event, details) {
    if (!settings.enabled) return Promise.resolve();
    const entry = {t: new Date().toISOString(), at: where, ev: String(event)};
    const d = clean(details);
    if (d !== undefined) entry.d = d;
    try { console.debug('[Arbora]', entry.at, entry.ev, entry.d ?? ''); } catch (_) { /* no console */ }
    return store.append(entry);
  }
  /** Detailed level only (Settings › Diagnostics › Detail). */
  const detail = (event, details) => settings.detailed ? log(event, details) : Promise.resolve();
  const read = store.read;
  const clear = store.clear;
  const format = list => list.map(e => `${e.t.slice(5, 23).replace('T', ' ')} ${e.at} ${e.ev}${e.d === undefined ? '' : ' ' + JSON.stringify(e.d)}`).join('\n');

  globalThis.ArboraDebug = {log, detail, read, clear, format, drain: store.drain, counts: store.counts, folderEntries: store.folderEntries, KEY, PARTS};

  if (where === 'worker') {
    self.addEventListener?.('error', event => void log('worker-error', {message: event.message, file: event.filename, line: event.lineno}));
    self.addEventListener?.('unhandledrejection', event => void log('worker-unhandled', event.reason));
    void log('worker-start', {version: chrome.runtime.getManifest().version_name || chrome.runtime.getManifest().version});
    return;
  }

  window.addEventListener('error', event => void log('page-error', {message: event.message, file: event.filename, line: event.lineno}));
  window.addEventListener('unhandledrejection', event => void log('page-unhandled', event.reason));
  // Detailed level: taps on buttons (their id, role and class only; labels can hold page titles).
  document.addEventListener('click', event => {
    if (!settings.detailed) return;
    const el = event.target?.closest?.('button,[role=menuitem],[role=treeitem],a,input,select');
    if (el) void log('tap', {tag: el.tagName.toLowerCase(), id: el.id || undefined, role: el.getAttribute('role') || undefined,
      cls: String(el.className || '').split(' ')[0] || undefined, page: location.pathname.split('/').pop()});
  }, true);
  // Settings › Diagnostics: show, copy and clear the log.
  function wire() {
    const view = document.getElementById('debugLog');
    if (!view) return;
    const show = async () => {
      const list = await read();
      view.textContent = list.length ? format(list.slice(-300).reverse()) : 'The debug log is empty.';
    };
    document.getElementById('debugRefresh')?.addEventListener('click', () => void show());
    document.getElementById('debugClear')?.addEventListener('click', async () => { globalThis.ArboraTabJournal?.resetPreparedCopy?.(); await clear(); await show(); });
    // The owner verified this one-tap Debug log Copy works in Vivaldi 0.9.5.
    document.getElementById('debugCopy')?.addEventListener('click', async () => {
      const status = document.getElementById('debugStatus');
      try { await navigator.clipboard.writeText(format(await read())); status.textContent = 'Copied.'; }
      catch { status.textContent = 'Copy failed. Select the text and copy it by hand.'; }
    });
    let showQueued = false;
    chrome.storage.onChanged?.addListener((changes, area) => {
      if (area !== 'local' || ![...PARTS, ...store.QUEUES].some(key => changes[key]) || showQueued) return;
      showQueued = true; setTimeout(() => { showQueued = false; void show(); }, 500);
    });
    void show();
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', wire);
  else wire();
  // A page that has the folder open writes its own sealed files.
  setTimeout(() => void store.drain(), 3000);
})();
