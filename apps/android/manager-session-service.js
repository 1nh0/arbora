/* Android Manager canonical-session service (issue #34): the ONE worker-owned
 * Tree used by both Quick Popup and Full Dashboard. Browser access is
 * injected so the behaviour is testable in Node. Every entry point - UI
 * messages and tabs events - runs through one serial queue against the store.
 *
 * Never calls tabs.move/group or any tabGroups mutation. Native tab mutations
 * are explicit user actions only: NEW_TAB (0.9.3, a menu tap) creates one tab, OPEN_IN_BROWSER creates one tab (confirmed,
 * URL re-checked by the Android nativeOpenGate immediately before tabs.create) and
 * CLOSE_TAB closes exactly the linked native tab after the user's confirmation
 * (issue #45 D1, same as Windows) before the record moves to Closed Tabs. */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.AndroidSessionService = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, () => {
  'use strict';
  const MAX_SELECTION = 500;
  const MAX_OPEN_ALL = 50;
  const CAVEAT = 'Native tab observation is provisional and may be incomplete. Unobserved tabs are never treated as closed.';
  const REASON_TEXT = {
    ALREADY_OPEN: 'This tab is already open in this browser session.',
    URL_UNAVAILABLE: 'This tab has no saved URL, so it cannot be opened automatically.',
    UNSUPPORTED_SCHEME: 'This page type cannot be opened automatically. Supported schemes are http, https, vivaldi and chrome, plus about:blank.',
    INVALID_URL: 'This URL cannot be opened automatically.'
  };
  const fail = message => { throw Error('Manager: ' + message); };
  const isUuid = v => typeof v === 'string' && v.length <= 64;

  function create({chrome, core, model: Model, runtime: Runtime, store, extensionBase, browserScope, observe, newId, now,
    readerWindow = async () => false, resetScope = null}) {
    const notices = {sanitizedTitles: 0, evictedCount: 0, evictedIds: [], replacementConflicts: 0, eventErrors: 0,
      runtimeReset: false, ignoredRemovals: {},
      // 0.9.3: how new tabs were filed since the worker started (opener, previous-active, menu, dynamic).
      placement: {opener: 0, 'previous-active': 0, menu: 0, dynamic: 0}};
    let queue = Promise.resolve();
    function serial(task) {
      const run = queue.then(task);
      queue = run.catch(() => {});
      return run;
    }
    const represent = tab => Model.representTab(tab);
    // ---- 0.9.2 diagnostics: store health and problem checks after every saved change -------------
    const debug = () => globalThis.ArboraDebug;
    const journal = () => globalThis.ArboraTabJournal;
    const logsOn = () => globalThis.ArboraLogStore?.enabled !== false;
    async function commit(mutate) {
      const started = Date.now();
      try {
        const result = await store.commit(mutate);
        const ms = Date.now() - started;
        if (logsOn()) {
          const {session} = store.snapshot();
          if (ms > 500) debug()?.log('store-save-slow', {ms, revision: session?.revision, active: session?.activeTabs.length});
          else debug()?.detail?.('store-save', {ms, revision: session?.revision, active: session?.activeTabs.length, closed: session?.closedTabs.length});
          audit();
        }
        return result;
      } catch (error) {
        debug()?.log('store-save-failed', {ms: Date.now() - started, code: error?.code, error});
        throw error;
      }
    }
    const fullKey = t => String(t.url ?? '') + '\u0000' + String(t.title ?? '');
    let knownProblems = null;
    /** Looks for known-bad states and logs each new one once (with its records), so the moment it appears is in the logs. */
    function audit() {
      const {session, runtime} = store.snapshot();
      if (!session) return;
      const problems = new Map();
      const groups = new Map();
      for (const t of session.activeTabs) { const k = fullKey(t); if (!groups.has(k)) groups.set(k, []); groups.get(k).push(t); }
      const linked = new Map(runtime.bindings.map(([nativeId, uuid]) => [uuid, nativeId]));
      const folders = new Set(session.folders.map(f => f.id));
      for (const [k, list] of groups) if (list.length > 1) problems.set('dup:' + k, {type: 'duplicate', url: journal()?.addr(list[0].url),
        records: list.map(t => ({uuid: t.id, folder: t.folderId === session.inboxId ? 'Dynamic' : t.folderId, linked: linked.has(t.id)}))});
      const active = new Set(session.activeTabs.map(t => t.id));
      for (const [nativeId, uuid] of runtime.bindings) if (!active.has(uuid)) problems.set('orphan:' + uuid, {type: 'link-to-missing-record', tab: nativeId, uuid});
      const seenUuid = new Map();
      for (const [nativeId, uuid] of runtime.bindings) { if (seenUuid.has(uuid)) problems.set('twice:' + uuid, {type: 'record-linked-twice', uuid, tabs: [seenUuid.get(uuid), nativeId]}); seenUuid.set(uuid, nativeId); }
      for (const t of session.activeTabs) if (!folders.has(t.folderId)) problems.set('folder:' + t.id, {type: 'missing-folder', uuid: t.id});
      for (const t of session.closedTabs) if (active.has(t.id)) problems.set('both:' + t.id, {type: 'open-and-closed', uuid: t.id});
      if (knownProblems === null) {
        const byType = {};
        for (const p of problems.values()) byType[p.type] = (byType[p.type] || 0) + 1;
        journal()?.note('problem-summary', {byType, revision: session.revision});
        debug()?.log('problem-summary', {byType, revision: session.revision});
      } else {
        for (const [key, p] of problems) if (!knownProblems.has(key)) {
          journal()?.note('problem', {...p, revision: session.revision});
          debug()?.log('problem', {type: p.type, revision: session.revision, count: p.records?.length});
        }
        for (const key of knownProblems.keys()) if (!problems.has(key)) journal()?.note('problem-gone', {key: key.split(':')[0], revision: session.revision});
      }
      knownProblems = problems;
    }
    const eligible = tabs => Runtime.eligible(tabs, {extensionBase});

    /** Loads the store and synchronises the browser-session scope. */
    async function ready() {
      const loaded = await store.load();
      if (loaded.notices?.includes('RUNTIME_RESET')) notices.runtimeReset = true;
      if (store.status().status !== 'ready') return false;
      const scope = await browserScope();
      await commit(({session, runtime}) => {
        // A session without any tab cannot be duplicated: this scope may adopt everything.
        if (!runtime.preventInitialAdoption && !session.activeTabs.length && !session.closedTabs.length && runtime.creationScope !== scope) {
          return {runtime: Runtime.initialize(runtime, scope)};
        }
        const entered = Runtime.enterScope(runtime, scope, session, now());
        const ordered = Model.migrateOrder(session, runtime.syncedOrder, now());
        return entered.scopeChanged || ordered !== session ? {session: ordered, runtime: entered.runtime} : null;
      });
      return true;
    }
    function requireReady(ok) {
      if (ok) return;
      const {status} = store.status();
      fail(status === 'unreadable' ? 'The saved Tree could not be read, so it is protected from changes. Nothing was overwritten.'
        : 'The Tree is not available yet. Nothing was changed.');
    }

    /** "S25 / Receitas": a folder's path for the logs; Inbox is shown as Dynamic, as in the Tree. */
    function folderPath(session, folderId) {
      const names = [];
      for (let id = folderId, guard = 0; id !== null && id !== undefined && guard < 20; guard++) {
        const f = session.folders.find(x => x.id === id);
        if (!f) break;
        names.unshift(f.id === session.inboxId ? 'Dynamic' : f.name);
        id = f.parentId;
      }
      return names.join(' / ') || null;
    }
    /** 0.9.3: one `tree-place` line per new tab filed in the Tree, with the rule used and, for Dynamic, why. */
    function notePlaced(session, uuid, hint, {rule, why, nativeId, source}) {
      notices.placement[rule] = (notices.placement[rule] || 0) + 1;
      const record = session.activeTabs.find(t => t.id === uuid);
      const entry = {tab: nativeId, uuid, rule, why, parentTab: hint?.parentTab, parentIndex: hint?.parentIndex,
        newIndex: hint?.newIndex, into: record ? folderPath(session, record.folderId) : null, source};
      journal()?.note('tree-place', entry);
      debug()?.log('tree-place', {rule, why, into: entry.into});
    }

    /** Store mutation: refresh and relink saved records; adopt only tabs this browser session may adopt. */
    const reconcile = (tabs, source = 'view') => ({session, runtime}) => {
      const observed = eligible(tabs);
      const plan = Runtime.plan(session, runtime, observed, {represent, core, now: now()});
      const j = journal();
      if (j && source === 'event') {
        const bound = new Set(runtime.bindings.map(([,uuid])=>uuid));
        for (const t of observed.filter(t=>!Runtime.uuidFor(runtime,t.id))) {
          const count=session.activeTabs.filter(r=>r.url===t.url && !bound.has(r.id)).length;
          j.noteDetail?.('tree-relink-attempt',{tab:t.id,exactUnbound:count,reason:plan.why?.[t.id] || 'no-decision'});
        }
      }
      if (j && source === 'event') for (const id of plan.pending) j.note('tree-wait', {tab: id, reason: plan.why?.[id], source});
      if (!plan.adopt.length && !plan.relink.length && !plan.refresh.length) return null;
      const at = now();
      const pairs = plan.adopt.map(t => [t.id, newId()]);
      if (j) {
        const byNative = new Map(eligible(tabs).map(t => [t.id, t]));
        pairs.forEach(([nativeId, uuid]) => {
          const t = byNative.get(nativeId);
          j.note('tree-adopt', {tab: nativeId, uuid, reason: plan.why?.[nativeId], placement: Runtime.placementOf(runtime, nativeId)?.rule || 'dynamic',
            url: j.addr(t?.url), win: t?.windowId, source});
          j.origin(uuid, {how: plan.why?.[nativeId] || 'adopted', nativeId, windowId: t?.windowId, url: j.addr(t?.url), source});
        });
        for (const r of plan.relink) j.note('tree-relink', {tab: r.nativeId, uuid: r.tabId, reason: plan.why?.[r.nativeId], source});
        for (const r of plan.refresh) {
          const old = session.activeTabs.find(t => t.id === r.tabId);
          if (old?.url !== r.url) j.note('tree-refresh-url', {uuid: r.tabId, from: j.addr(old?.url), to: j.addr(r.url), source});
        }
      }
      // 0.9.3: a tab created in this browser session goes where its placement (decided at creation) says.
      const hints = new Map(plan.adopt.map(t => [t.id, Runtime.placementOf(runtime, t.id)]));
      let next = Model.adoptTabs(session, {tabs: plan.adopt.map((t, i) => {
        const hint = hints.get(t.id);
        return {...t, id: pairs[i][1], ...(hint?.parent ? {place: {afterTabId: hint.parent}} : {})};
      }), now: at});
      pairs.forEach(([nativeId, uuid]) => {
        const hint = hints.get(nativeId);
        // Only tabs created in this browser session have a placement; restored or relinked tabs keep the tree-adopt line.
        if (!hint) return;
        const parent = hint?.parent ? next.activeTabs.find(t => t.id === hint.parent) : null;
        const record = next.activeTabs.find(t => t.id === uuid);
        const placed = Boolean(parent && record && record.folderId === parent.folderId);
        notePlaced(next, uuid, hint, {nativeId, source, rule: placed ? hint.rule : 'dynamic',
          why: placed ? undefined : hint.parent ? 'parent-gone' : hint.why});
      });
      for (const r of plan.refresh) next = Model.refreshTab(next, {...r, now: at});
      notices.sanitizedTitles += plan.stats.sanitized;
      const linked = Runtime.bind(Runtime.dropPlacements(runtime, pairs.map(([nativeId]) => nativeId)),
        [...plan.relink.map(t => [t.nativeId, t.tabId]), ...pairs]);
      return {session: next, runtime: {...linked, provisional: [...(linked.provisional || []),
        ...plan.relink.filter(t => t.ambiguous).map(t => t.nativeId)]}};
    };

    async function view(live) {
      const {session, runtime} = store.snapshot();
      const tabs = eligible(live.tabs);
      const plan = Runtime.plan(session, runtime, tabs, {represent, core, now: now()});
      return {
        // Diagnostics (0.9.1): browser tab ID per saved tab, and the browser-session state behind each decision.
        nativeIds: Object.fromEntries(runtime.bindings.map(([nativeId, uuid]) => [uuid, nativeId])),
        runtimeInfo: {firstBrowserSession: runtime.creationScope !== null && runtime.creationScope === runtime.scope,
          scopeStartedAt: runtime.scopeStartedAt ?? null, createdThisSession: (runtime.created || []).length,
          replaced: (runtime.replaced || []).length, provisional: (runtime.provisional || []).length, settleMs: Runtime.SETTLE_MS},
        activeTabId: Runtime.uuidFor(runtime, live.activeNativeTabId), activeSource: live.activeSource,
        session, scope: runtime.scope, syncedOrder: session.mixedOrder === undefined ? runtime.syncedOrder || {} : Object.fromEntries(session.mixedOrder.map(entry=>[entry.folderId,entry.children])),
        links: Runtime.linkStatus(session, runtime, new Set(tabs.map(t => t.id))),
        pendingNativeTabs: plan.pending.length,
        // Browser tabs that match nothing saved and were not created in this browser session.
        onDevice: plan.device.slice(0, MAX_SELECTION).map(t => ({nativeId: t.id, url: t.url, title: t.title})),
        onDeviceCount: plan.device.length,
        stacks: (live.stacks || []).map(s => ({key: s.key, title: s.title, count: s.tabIds?.length ?? s.count ?? 0,
          metadataAvailable: s.metadataAvailable !== false})),
        metadataAvailable: live.metadataAvailable !== false, queriedTabs: live.queriedTabs,
        store: store.status(), notices: structuredCloneSafe({...notices, nativeOpenReviewRequired: runtime.pendingNativeOpen === true}),
        caveat: CAVEAT
      };
    }
    const structuredCloneSafe = value => JSON.parse(JSON.stringify(value));

    function state({readOnly = false} = {}) {
      return serial(async () => {
        const live = await observe();
        if (readOnly) await store.load({createIfMissing: false});
        if (readOnly ? store.status().status !== 'ready' : !await ready()) {
          return {session: null, links: {}, pendingNativeTabs: 0, stacks: [], queriedTabs: live.queriedTabs,
            metadataAvailable: live.metadataAvailable !== false, store: store.status(), notices: structuredCloneSafe(notices), caveat: CAVEAT};
        }
        if (readOnly) return view(live);
        try { await commit(reconcile(live.tabs)); }
        catch (_) { notices.eventErrors++; } // keep showing the last-good Tree
        try { await pruneDead(live, 'refresh'); await repairOnce(live); }
        catch (error) { notices.eventErrors++; debug()?.log('repair-or-prune-failed', {error}); }
        return view(live);
      });
    }

    // ---- commands ------------------------------------------------------------
    function selection(ids) {
      if (!Array.isArray(ids) || !ids.length || ids.length > MAX_SELECTION || !ids.every(isUuid)) fail('Select 1 to 500 tabs.');
      return ids;
    }
    const sessionEdit = edit => ({session, runtime}) => ({session: edit(session), runtime});

    async function openInBrowser(op) {
      const log = (step, details = {}) => debug()?.log('saved-tab-open-worker', {step, background: op.background === true, ...details});
      if (op.confirmed !== true) { log('not-confirmed'); fail('Opening a browser tab requires explicit confirmation.'); }
      const {runtime} = store.snapshot();
      log('started', {reviewRequired: runtime.pendingNativeOpen === true});
      if (runtime.pendingNativeOpen) { log('blocked-review'); fail('A previous browser open needs review before another tab can be opened. Restart Vivaldi and review the open tabs.'); }
      // A restored tab may have become observable since the panel was rendered.
      await commit(reconcile((await observe()).tabs));
      const current = store.snapshot();
      const tab = current.session.activeTabs.find(t => t.id === op.tabId);
      if (!tab) { log('missing-record'); fail('Tab not found in the Tree.'); }
      const linkedNative = Runtime.nativeFor(current.runtime, tab.id);
      if (linkedNative !== null) {
        let existing, knownMissing=false;
        try { existing = await chrome.tabs.get(linkedNative); }
        catch (error) {
          // A generic API/permission error is not evidence that the native tab is gone.
          if (!/no tab with id|invalid tab id/i.test(String(error?.message||''))) {
            log('existing-lookup-uncertain',{reason:error?.name||'error'});
            fail('Vivaldi could not verify the existing browser tab. Refresh and try again; no duplicate was opened.');
          }
          knownMissing=true;
        }
        if (!existing && !knownMissing) { log('existing-lookup-unconfirmed'); fail('Vivaldi could not verify the existing browser tab. Refresh and try again; no duplicate was opened.'); }
        if (knownMissing) {
          await commit(({runtime: rt}) => ({runtime: Runtime.unbindNative(rt, linkedNative)}));
          journal()?.note('tree-dead-link-dropped', {tab: linkedNative, uuid: tab.id, source: 'open'});
          return openInBrowser(op);
        }
        // Only the explicit interactive Open action may focus a verified existing tab.
        // A normal OPEN_IN_BROWSER command and paced/background opens retain their old gate.
        if (op.acceptAlreadyOpen === true && op.background === true && eligible([existing]).length === 1) {
          log('already-open-background');
          return {result:{opened:false,linked:true,nativeId:linkedNative}};
        }
        if (op.activateIfAlreadyOpen === true && op.background !== true && eligible([existing]).length === 1) {
          try {
            const focused=await chrome.tabs.update(linkedNative, {active:true});
            if (focused?.active === false) throw Error('activation-unconfirmed');
            log('activated-existing',{active:focused?.active ?? null});
            return {result:{opened:false,linked:true,activatedExisting:true,nativeId:linkedNative}};
          } catch (error) { log('existing-activation-failed',{reason:error?.name||'error'}); fail('The tab is already open, but Vivaldi did not activate it. Switch to it in the browser.'); }
        }
      }
      const gate = Runtime.nativeOpenGate(core, tab, {linked: Runtime.nativeFor(current.runtime, tab.id) !== null});
      if (!gate.allowed) { log('eligibility-rejected',{reason:gate.reason}); fail(REASON_TEXT[gate.reason] || REASON_TEXT.INVALID_URL); }
      // Reserve uncertainty durably before the browser action. Never replay an uncertain create.
      await commit(({runtime: rt}) => ({runtime: {...rt, pendingNativeOpen: true}}));
      log('reserved');
      let created;
      try {
        const props = {active: op.background !== true};
        // Browser-owned Speed Dial is not navigable. Use Vivaldi's native new-tab action.
        if (!Runtime.isSpeedDialUrl(tab.url)) props.url = tab.url;
        created = await chrome.tabs.create(props);
      } catch (error) {
        log('create-rejected',{reason:error?.name||'error'});
        // A rejected API call is not proof that no tab was created. Do not retry
        // or rewrite an internal address to a different scheme.
        const internal = Runtime.isSpeedDialUrl(tab.url) || tab.url.startsWith('vivaldi://') || tab.url.startsWith('chrome://');
        fail('The browser did not confirm whether this tab opened. Review open tabs before trying again.' +
          (internal ? ' If Vivaldi does not allow this internal page to be opened by Arbora, open it manually after reviewing your tabs.' : ''));
      }
      if (!Number.isSafeInteger(created?.id)) {
        log('create-unconfirmed');
        fail('The browser opened a tab but its identity is uncertain. Review open tabs before trying again.');
      }
      if (Runtime.isSpeedDialUrl(tab.url)) {
        let reported = created.pendingUrl || created.url;
        if (!Runtime.isSpeedDialUrl(reported)) {
          try { const observed = await chrome.tabs.get(created.id); reported = observed?.pendingUrl || observed?.url || reported; }
          catch (_) { /* a missing address is not proof of Speed Dial */ }
        }
        if (!Runtime.isSpeedDialUrl(reported)) {
          log('speed-dial-default-not-confirmed');
          fail('Vivaldi created a new tab but did not report Speed Dial. Review the new tab and browser new-tab settings before trying again.');
        }
      }
      log('created',{active:created.active === true});
      journal()?.note('tree-open-in-browser', {tab: created.id, uuid: tab.id, win: created.windowId});
      const result = await commit(({runtime: rt}) => ({
        runtime: {...Runtime.bind(rt, [[created.id, tab.id]]), pendingNativeOpen: false},
        result: {opened: true, linked: true, nativeId: created.id}
      }));
      // Some Android builds create the tab but report it inactive. Verify activation
      // separately, after saving the binding, so a focus error never opens a second tab.
      if (op.activateIfAlreadyOpen === true && op.background !== true) {
        try {
          const focused=await chrome.tabs.update(created.id,{active:true});
          if (focused?.active === false) throw Error('activation-unconfirmed');
          log('activated-created',{active:focused?.active ?? null});
        } catch (error) {
          log('created-activation-failed',{reason:error?.name||'error'});
          return {...result,result:{...result.result,activationFailed:true}};
        }
      }
      log('finished');
      return result;
    }

    /** 0.9.3: New Tab from a tab menu (directly under that tab) or a folder/Tree menu (end of that folder).
     *  Opens in the background unless Settings › Behavior › New Tab opens says Active. */
    const NEW_TAB_KEY = 'arboraAndroidNewTabOpensV1';
    async function newTabActive() {
      try { return (await chrome.storage?.local?.get(NEW_TAB_KEY))?.[NEW_TAB_KEY] === 'active'; }
      catch (_) { return false; }
    }
    async function reopenLogical(op) {
      let outcome;
      const saved = await commit(({session, runtime}) => {
        const r = Model.reopenTab(session, {tabId: op.tabId, now: now(), newId});
        outcome = r.ok ? {reopened:true} : {reopened:false,reason:r.reason,folderId:r.folderId};
        return {session:r.ok ? r.session : session,runtime,result:outcome};
      });
      // Store.commit intentionally omits results on no-op; retain the model's failure reason.
      return {...saved,result:outcome};
    }
    async function reopenAndOpen(op) {
      if (op.confirmed !== true) fail('Reopening a browser tab requires explicit confirmation.');
      const restored = await reopenLogical(op);
      if (!restored.result?.reopened) return restored;
      const active = await newTabActive();
      try {
        const opened = await openInBrowser({tabId:op.tabId, confirmed:true, background:!active,
          activateIfAlreadyOpen:active, acceptAlreadyOpen:true});
        return {...opened,result:{...opened.result,reopened:true,background:!active}};
      } catch (error) {
        // The Tree restore committed. Keep the same UUID/path and report the browser
        // failure separately. Never replay an uncertain create or roll back the saved entry.
        debug()?.log('closed-tab-open-failed',{reason:error?.name||'error'});
        return {result:{reopened:true,opened:false,openFailed:true,
          openError:String(error?.message || 'Vivaldi could not open the saved tab.')}};
      }
    }
    async function newTab(op) {
      const {session, runtime} = store.snapshot();
      if (runtime.pendingNativeOpen) fail('A previous browser open needs review before another tab can be opened.');
      let place;
      if (op.afterTabId) { if (!session.activeTabs.some(t => t.id === op.afterTabId)) fail('Tab not found in the Tree.'); place = {afterTabId: op.afterTabId}; }
      else if (op.folderId) { if (!session.folders.some(f => f.id === op.folderId)) fail('Choose an existing folder.'); place = {folderId: op.folderId}; }
      else fail('Choose where the new tab goes.');
      const active = await newTabActive();
      // Same safety as Open in browser: if the worker stops before the tab is linked, it is left for review.
      await commit(({runtime: rt}) => ({runtime: {...rt, pendingNativeOpen: true}}));
      let created;
      try { created = await chrome.tabs.create({active}); }
      catch (_) { fail('The browser did not confirm whether this tab opened. Review open tabs before trying again.'); }
      if (!Number.isSafeInteger(created?.id)) fail('The browser opened a tab but its identity is uncertain. Review open tabs before trying again.');
      const id = newId();
      const observed = created.pendingUrl || created.url;
      const url = observed && Model.representTab({url: observed}).ok ? observed : 'about:blank';
      const result = await commit(({session: s, runtime: rt}) => ({
        session: Model.adoptTabs(s, {tabs: [{id, url, title: created.title || '', pinned: false, place}], now: now()}),
        runtime: {...Runtime.bind(rt, [[created.id, id]]), pendingNativeOpen: false},
        result: {opened: true, nativeId: created.id, active}
      }));
      notePlaced(store.snapshot().session, id, null, {nativeId: created.id, source: 'menu', rule: 'menu',
        why: op.afterTabId ? 'under-tab' : 'end-of-folder'});
      return result;
    }

    async function cachedFavicon(tab) {
      // 0.9.2: every step is logged (favicon-fetch), so "folder icon doesn't follow" can be traced.
      const step = {tab: tab?.id, hasFavicon: Boolean(tab?.favIconUrl), scheme: String(tab?.url || '').split(':')[0] || null};
      // 0.9.3: Vivaldi on Android never fills favIconUrl (0.9.2 logs: every fetch stopped at tab-has-no-favicon).
      // The browser's favicon cache is looked up by page address alone, as the Tree rows already do.
      if (!/^https?:/.test(tab?.url || '')) { debug()?.log('favicon-fetch', {...step, result: 'not-a-web-page'}); return null; }
      try {
        const response = await fetch(faviconUrl(tab.url));
        step.status = response.status; step.type = response.headers?.get?.('content-type') || null;
        if (!response.ok) { debug()?.log('favicon-fetch', {...step, result: 'cache-refused'}); return null; }
        const bytes = new Uint8Array(await response.arrayBuffer());
        step.bytes = bytes.length;
        step.magic = Array.from(bytes.slice(0, 4), b => b.toString(16).padStart(2, '0')).join('');
        if (bytes.length > 32768) { debug()?.log('favicon-fetch', {...step, result: 'too-large'}); return null; }
        const data = btoa(String.fromCharCode(...bytes));
        const ok = validPng(data);
        // The cache answers with its generic globe for a page it has no icon for: that is not the page's icon.
        if (ok && data === await defaultFavicon()) { debug()?.log('favicon-fetch', {...step, result: 'generic-icon'}); return null; }
        debug()?.log('favicon-fetch', {...step, result: ok ? 'ok' : 'not-png'});
        return ok ? data : null;
      } catch (error) { debug()?.log('favicon-fetch', {...step, result: 'fetch-failed', error}); return null; }
    }
    function faviconUrl(pageUrl) {
      const url = new URL(chrome.runtime.getURL('/_favicon/'));
      url.searchParams.set('pageUrl', pageUrl);
      url.searchParams.set('size', '32');
      return url;
    }
    let genericIcon;
    async function defaultFavicon() {
      genericIcon ??= (async () => {
        try {
          const response = await fetch(faviconUrl('https://arbora-no-icon.invalid/'));
          if (!response.ok) return null;
          const bytes = new Uint8Array(await response.arrayBuffer());
          return bytes.length <= 32768 ? btoa(String.fromCharCode(...bytes)) : null;
        } catch (_) { return null; }
      })();
      return genericIcon;
    }
    const validPng = data => typeof data === 'string' && data.length <= 43692 &&
      /^iVBORw0KGgo[A-Za-z0-9+/]*={0,2}$/.test(data);
    function emojiProblem(value) {
      if (typeof value !== 'string' || !value) return 'empty';
      if ([...value].length > 8) return 'too-many-codepoints';
      if (!/^[\p{Extended_Pictographic}\p{Emoji_Component}\p{Emoji_Presentation}\u200d]+$/u.test(value)) return 'non-emoji-character';
      if (![...value].some(char => /[\p{Extended_Pictographic}\p{Emoji_Presentation}]/u.test(char)) && !value.includes('\u20e3')) return 'no-emoji-base';
      if ([...new Intl.Segmenter(undefined, {granularity:'grapheme'}).segment(value)].length !== 1) return 'multiple-emoji';
      return null;
    }
    function folderIconChange(session, folderId, mode, data, text) {
      const folder = session.folders.find(f => f.id === folderId);
      if (!folder || (folder.type !== 'folder' && ![null, 'custom'].includes(mode))) fail('Choose an existing folder or Tree.');
      const existing = session.assets.find(asset => asset.id === folder.icon?.assetId);
      if (folder.iconMode === mode && existing?.base64 === data &&
          (folder.icon?.value ?? null) === (text ?? null)) return session;
      const asset = data ? {id: newId(), mime: 'image/png', base64: data} : null;
      const icon = asset ? {type: 'asset', assetId: asset.id} : text ? {type: 'unicode', value: text} : null;
      return Model.setFolderIcon(session, {folderId, mode, icon, asset, now: now()});
    }
    async function changeFolderIcon(op) {
      if (![null, 'custom', 'capture', 'follow'].includes(op.mode)) fail('Unknown folder icon choice.');
      let data, text;
      const targetType = store.snapshot().session.folders.find(f => f.id === op.folderId)?.type ?? 'missing';
      if (op.mode === 'custom') {
        if (validPng(op.data)) data = op.data;
        else {
          const candidate = typeof op.emoji === 'string' ? op.emoji.trim() : '';
          const reason = emojiProblem(candidate);
          if (reason) {
            debug()?.log('folder-icon-save', {targetType, mode:op.mode, result:'rejected', reason, codePoints:[...candidate].length});
            fail('Choose a supported image or a single emoji.');
          }
          text = candidate;
        }
      }
      if (op.mode === 'capture' || op.mode === 'follow') {
        const live = await observe();
        const current = live.tabs.find(t => t.id === live.activeNativeTabId);
        const {session, runtime} = store.snapshot();
        const logical = session.activeTabs.find(t => t.id === Runtime.uuidFor(runtime, current?.id));
        const folder = session.folders.find(f => f.id === op.folderId);
        if (op.mode === 'capture' || logical?.folderId === op.folderId) data = await cachedFavicon(current) || undefined;
        if (op.mode === 'follow' && !data && folder?.iconMode === 'follow') return null;
        if (op.mode === 'capture' && !data) fail('The active tab has no cached favicon.');
      }
      try {
        const result = await commit(sessionEdit(s => folderIconChange(s, op.folderId, op.mode, data, text)));
        debug()?.log('folder-icon-save', {targetType, mode:op.mode, result:result.changed ? 'saved' : 'unchanged', kind:data ? 'image' : text ? 'emoji' : 'default'});
        return result;
      } catch (error) {
        debug()?.log('folder-icon-save', {targetType, mode:op.mode, result:'failed', reason:error?.code || error?.name || 'error'});
        throw error;
      }
    }

    async function reorder(op, folder) {
      const result = await commit(sessionEdit(s => folder
        ? Model.reorderFolder(s,{folderId:op.folderId,direction:op.direction,now:now()})
        : Model.reorderTab(s,{tabId:op.tabId,direction:op.direction,now:now()})));
      debug()?.log('tree-reorder',{kind:folder?'folder':'tab',direction:op.direction,changed:result.changed});
      return {...result,result:{moved:result.changed}};
    }
    const COMMANDS = {
      SET_FOLDER_ICON: changeFolderIcon,
      SET_TREE_NAME_FONT: op => commit(sessionEdit(s => Model.setTreeNameFont(s, {...op, now: now()}))),
      CREATE_FOLDER: op => { const id = newId(); return commit(({session, runtime}) =>
        ({session: Model.createFolder(session, {id, name: op.name, parentId: op.parentId ?? null, afterId: op.afterId ?? null, now: now()}), runtime, result: {folderId: id}})); },
      RENAME_FOLDER: op => commit(sessionEdit(s => Model.renameFolder(s, {folderId: op.folderId, name: op.name, now: now()}))),
      MOVE_FOLDER: op => commit(sessionEdit(s => Model.moveFolder(s, {folderId: op.folderId, parentId: op.parentId ?? null, now: now()}))),
      REORDER_FOLDER: op => reorder(op, true),
      DELETE_CLOSED: op => {
        if (op.all !== true && (!Array.isArray(op.ids) || !op.ids.length || !op.ids.every(id => typeof id === 'string'))) fail('Choose closed tabs to delete.');
        return commit(({session, runtime}) => {
          const next = Model.deleteClosed(session, {ids: op.all === true ? null : op.ids, now: now()});
          const kept = new Set(next.closedTabs.map(t => t.id)), gone = new Set(session.closedTabs.filter(t => !kept.has(t.id)).map(t => t.id));
          return {session: next, runtime: runtime.closedSurvivors ? {...runtime, closedSurvivors: runtime.closedSurvivors.filter(id => !gone.has(id))} : runtime,
            result: {deleted: gone.size}};
        });
      },
      DELETE_EMPTY_FOLDER: op => commit(sessionEdit(s => Model.deleteEmptyFolder(s, {folderId: op.folderId, now: now()}))),
      MOVE_TABS: async op => {
        const tabIds = selection(op.tabIds);
        const {session: before, runtime} = store.snapshot();
        const out = await commit(sessionEdit(s => Model.moveTabs(s, {tabIds, folderId: op.folderId, now: now()})));
        // 0.9.3: which tabs moved, from where and to where (the 0.9.2 action line only had a count).
        const to = folderPath(before, op.folderId);
        const moved = tabIds.map(id => ({uuid: id, tab: Runtime.nativeFor(runtime, id) ?? undefined,
          from: folderPath(before, before.activeTabs.find(t => t.id === id)?.folderId)}));
        const tabsPerEntry = 50;
        const parts = Math.ceil(moved.length / tabsPerEntry);
        const moveId = parts > 1 ? newId() : null;
        for (let part = 1; part <= parts; part++) {
          const start = (part - 1) * tabsPerEntry;
          journal()?.note('tree-move', {count: moved.length, to, tabs: moved.slice(start, start + tabsPerEntry),
            ...(moveId ? {moveId, part, parts} : {})});
        }
        debug()?.log('tree-move', {count: tabIds.length, to, from: [...new Set(moved.map(m => m.from))]});
        return out;
      },
      NEW_TAB: newTab,
      REORDER_TAB: op => reorder(op, false),
      // Confirmed Close (issue #45 D1): after the user's confirmation, verify the
      // linked native tab, close that one tab, and only then move the record to
      // Closed Tabs with its UUID and full original path. Same meaning as the
      // Windows CLOSE_TAB: no binding, no verification, no closure.
      CLOSE_TAB: op => closeTabConfirmed(op),
      REOPEN_TAB: reopenLogical,
      REOPEN_AND_OPEN: reopenAndOpen,
      OPEN_IN_BROWSER: openInBrowser,
      ADD_DEVICE_TABS: addDeviceTabs,
      OPEN_ALL_NOT_OPEN: openAllNotOpen,
      OPEN_NEXT_NOT_OPEN: openNextNotOpen,
      CLOSE_TABS: closeTabs
    };
    /** Explicit (AD3, Close other duplicates): close several saved tabs. An open tab's browser tab is
     *  closed first; every record moves to Closed Tabs with its path, as Close does for one tab. */
    async function closeTabs(op) {
      if (op?.confirmed !== true) fail('Confirm closing these tabs first. Nothing changed.');
      const ids = selection(op.tabIds);
      let closed = 0, failed = 0;
      globalThis.ArboraDebug?.log('close-tabs-start', {count: ids.length});
      for (const tabId of ids) {
        const {session, runtime} = store.snapshot();
        if (!session.activeTabs.some(t => t.id === tabId)) continue; // closed meanwhile
        const nativeId = Runtime.nativeFor(runtime, tabId);
        if (nativeId !== null) {
          try { await chrome.tabs.remove(nativeId); }
          catch (error) {
            // Already gone is fine; anything else keeps this tab and its record.
            if (!/no tab with id|invalid tab id/i.test(String(error?.message))) { failed++; globalThis.ArboraDebug?.log('close-tabs-tab-failed', {error}); continue; }
          }
        }
        await commit(({session: s, runtime: rt}) => {
          const r = Model.closeTab(s, {tabId, now: now()});
          recordEviction(r);
          return {session: r.session, runtime: nativeId === null ? rt : Runtime.unbindNative(rt, nativeId)};
        });
        closed++;
      }
      globalThis.ArboraDebug?.log('close-tabs-done', {closed, failed});
      return {result: {closed, failed}};
    }
    /** Saved tabs that aren't open, in the order the Tree shows them (Inbox, then each Tree, folders before tabs). */
    function notOpenInTreeOrder(session, runtime) {
      const byOrder = (a, b) => (a.order - b.order) || String(a.id).localeCompare(String(b.id));
      const out = [];
      const walk = folderId => {
        for (const folder of session.folders.filter(f => f.parentId === folderId && (folderId !== null || f.id !== session.inboxId)).sort(byOrder)) walk(folder.id);
        for (const tab of session.activeTabs.filter(t => t.folderId === folderId).sort(byOrder)) out.push(tab);
      };
      for (const tab of session.activeTabs.filter(t => t.folderId === session.inboxId).sort(byOrder)) out.push(tab);
      walk(null);
      return out.filter(t => Runtime.nativeFor(runtime, t.id) === null && !Runtime.isYouTubePage(t.url) && Runtime.nativeOpenGate(core, t, {linked: false}).allowed);
    }
    /** Explicit, one at a time (Open all, paced by the dashboard): open the next saved tab that isn't open, in the background. */
    async function openNextNotOpen(op) {
      if (op.confirmed !== true) fail('Opening browser tabs requires explicit confirmation.');
      // Match the saved tabs with the open browser tabs first, so a tab that is already open isn't
      // picked (opening it would fail with ALREADY_OPEN and stop Open all).
      await commit(reconcile((await observe()).tabs));
      const {session, runtime} = store.snapshot();
      const waiting = notOpenInTreeOrder(session, runtime);
      // Only these, in this order: the tabs that were just brought in from Synced tabs or a session.
      // `treeOrder` (#62, Open for selected tabs): only these, in the order they appear in the Tree.
      const wanted = Array.isArray(op.tabIds) ? new Set(op.tabIds) : null;
      const targets = !wanted ? waiting : op.treeOrder === true ? waiting.filter(t => wanted.has(t.id))
        : op.tabIds.map(id => waiting.find(t => t.id === id)).filter(Boolean);
      if (!targets.length) return {result: {opened: false, remaining: 0}};
      const opened = await openInBrowser({tabId: targets[0].id, confirmed: true, background: true});
      return {result: {opened: true, nativeId: opened?.result?.nativeId ?? null, remaining: targets.length - 1}};
    }
    /** Explicit: put chosen "On this device" tabs into the Tree (Inbox, or a chosen folder). */
    async function addDeviceTabs(op) {
      const wanted = Array.isArray(op.nativeIds) && op.nativeIds.length && op.nativeIds.length <= MAX_SELECTION &&
        op.nativeIds.every(id => Number.isSafeInteger(id)) ? new Set(op.nativeIds) : fail('Choose 1 to 500 browser tabs.');
      const live = await observe();
      return commit(({session, runtime}) => {
        const plan = Runtime.plan(session, runtime, eligible(live.tabs), {represent, core, now: now()});
        const chosen = plan.device.filter(t => wanted.has(t.id));
        if (!chosen.length) fail('Those browser tabs are no longer waiting outside the Tree. Refresh and try again.');
        const at = now(), pairs = chosen.map(t => [t.id, newId()]);
        let next = Model.adoptTabs(session, {tabs: chosen.map((t, i) => ({...t, id: pairs[i][1]})), now: at});
        if (op.folderId && op.folderId !== next.inboxId) next = Model.moveTabs(next, {tabIds: pairs.map(([, id]) => id), folderId: op.folderId, now: at});
        for (const [nativeId, uuid] of pairs) journal()?.origin(uuid, {how: 'added-from-device', nativeId});
        return {session: next, runtime: Runtime.bind(runtime, pairs), result: {added: chosen.length}};
      });
    }
    /** Explicit: open every saved "not open" tab, one verified browser open at a time. */
    async function openAllNotOpen(op) {
      if (op.confirmed !== true) fail('Opening browser tabs requires explicit confirmation.');
      const {session, runtime} = store.snapshot();
      const targets = session.activeTabs.filter(t => Runtime.nativeFor(runtime, t.id) === null &&
        !Runtime.isYouTubePage(t.url) && Runtime.nativeOpenGate(core, t, {linked: false}).allowed).slice(0, MAX_OPEN_ALL);
      let opened = 0;
      const pace = targets.length > 1 && await globalThis.ArboraResources?.create('Opening tabs', targets.length, true);
      try {
        for (const tab of targets) {
          if (Runtime.nativeFor(store.snapshot().runtime, tab.id) !== null) continue;
          if (pace && !await pace.before()) break;
          const outcome = await openInBrowser({tabId: tab.id, confirmed: true});
          if (pace) pace.advance(outcome?.result?.nativeId);
          opened++;
        }
      } finally {
        if (pace) await pace.finish();
      }
      return {result: {opened, remaining: Math.max(0, targets.length - opened)}};
    }
    async function closeTabConfirmed(op) {
      if (op?.confirmed !== true) fail('Confirm closing this browser tab first. Nothing changed.');
      const {runtime} = store.snapshot();
      const nativeId = Runtime.nativeFor(runtime, op.tabId);
      if (nativeId === null) fail('Tab has no verified current browser binding. Nothing was closed.');
      try { await chrome.tabs.get(nativeId); }
      catch (_) { fail('The linked browser tab is no longer open. Nothing changed; refresh the Tree.'); }
      try { await chrome.tabs.remove(nativeId); }
      catch (_) { fail('The browser did not close the linked browser tab. Nothing changed.'); }
      return commit(({session, runtime: rt}) => {
        const r = Model.closeTab(session, {tabId: op.tabId, now: now()});
        recordEviction(r);
        // The removal event for this native ID later arrives as 'not-active'
        // and can never close the record a second time.
        return {session: r.session, runtime: Runtime.unbindNative(rt, nativeId),
          result: {closed: true, nativeClosed: true, evictedIds: r.evictedIds, evictedCount: r.evictedCount}};
      });
    }
    function recordEviction(r) {
      if (!r.evictedCount) return;
      notices.evictedCount += r.evictedCount;
      notices.evictedIds = [...notices.evictedIds, ...r.evictedIds].slice(-50);
    }

    function command(op) {
      return serial(async () => {
        if (!op || typeof op !== 'object' || Array.isArray(op)) fail('Invalid command.');
        const handler = Object.prototype.hasOwnProperty.call(COMMANDS, op.type) ? COMMANDS[op.type] : null;
        if (!handler) fail('Unsupported command.');
        requireReady(await ready());
        const out = await handler(op);
        return {...await view(await observe()), revision: store.snapshot().session.revision, result: out?.result ?? null};
      });
    }

    function validatedSource(canonical) {
      try { return core.deserializeSession(canonical); }
      catch { return fail('Choose a valid Arbora v1 session JSON file. Nothing changed.'); }
    }
    async function portableSource(op, session) {
      if (op.source === 'active') return session;
      if (op.source === 'file') return validatedSource(op.canonical);
      if (op.source === 'rollback' && store.rollbackSource() !== null) return validatedSource(store.rollbackSource());
      if (op.source === 'named') {
        const entry = (await store.namedEntries()).find(candidate => candidate.id === op.id);
        if (entry) return validatedSource(entry.canonical);
      }
      return fail('That session copy is unavailable.');
    }
    function requireRevision(op, session) {
      if (op.expectedRevision !== session.revision) fail('The Tree changed. Preview again.');
    }
    function namedLabel(value) {
      const name = typeof value === 'string' ? value.trim() : '';
      if (!name || name.length > 128 || /[\u0000-\u001f\u007f-\u009f\u2028\u2029\p{Cf}]/u.test(name)) {
        fail('Enter a visible name of up to 128 characters.');
      }
      return name;
    }
    /** Before a replace: if the current session can't be saved, the replace doesn't run. */
    const activeLogical = async runtime => { try { return Runtime.uuidFor(runtime, (await observe()).activeNativeTabId); } catch (_) { return null; } };
    async function saveBefore(what, session) {
      const at = now(), activeTabId = await activeLogical(store.snapshot().runtime);
      const day = new Date(at).toLocaleDateString('en-GB', {day: 'numeric', month: 'short'});
      try {
        await store.saveAutomatic({id: newId(), name: `Before ${what}, ${day}`, savedAt: at, activeTabId, canonical: core.serializeSession(session)});
      } catch (error) {
        debug()?.log('automatic-save-failed', {what, code: error?.code});
        fail('Arbora couldn’t save your current session first, so nothing was changed. ' +
          (error?.code === 'STORAGE_FULL' ? 'Browser storage is full: remove a saved session and try again.' : 'Try again.'));
      }
    }
    function sessionFiles(op) {
      return serial(async () => {
        requireReady(await ready());
        const {session, runtime} = store.snapshot();
        switch (op?.type) {
          case 'LIST':
            return {entries: (await store.namedEntries()).map(({id, name, savedAt, automatic}) => ({id, name, savedAt, automatic: automatic === true})),
              rollback: store.rollbackSource() !== null};
          case 'SAVE':
            await store.saveNamed({id: newId(), name: namedLabel(op.name), savedAt: now(),
              activeTabId: await activeLogical(runtime), canonical: core.serializeSession(session)});
            return {saved: true};
          case 'REMOVE':
            await store.removeNamed(op.id);
            return {removed: true};
          case 'EXPORT': {
            const source = await portableSource(op, session);
            return {canonical: core.serializeSession(source), name: 'arbora-session-' + source.sessionId + '.json'};
          }
          // What is inside a saved session, to choose from; and opening the chosen parts.
          case 'CONTENTS':
          case 'OPEN_PARTS': {
            const entry = (await store.namedEntries()).find(candidate => candidate.id === op.id);
            if (!entry) fail('That session copy is unavailable.');
            const device = parts().fromSession(validatedSource(entry.canonical), entry.name);
            if (op.type === 'CONTENTS') return device;
            if (!Array.isArray(op.ids) || !op.ids.length) fail('Choose what to open first.');
            return openParts(device, op);
          }
          case 'PREVIEW_RESTORE':
          case 'RESTORE': return restoreSaved(op);
          case 'PREVIEW': {
            const source = await portableSource(op, session);
            return {expectedRevision: session.revision, folders: source.folders.length,
              active: source.activeTabs.length, closed: source.closedTabs.length, updatedAt: source.updatedAt};
          }
          case 'REPLACE': {
            if (runtime.restoreClose?.length) fail('Finish closing the old tabs in Synced tabs before replacing the Tree.');
            if (op.confirmed !== true) fail('Confirm the preview before replacing the Tree.');
            requireRevision(op, session);
            const source = await portableSource(op, session);
            if (core.serializeSession(source) === core.serializeSession(session)) return {unchanged: true};
            const updatedAt = new Date(Math.max(Date.parse(source.updatedAt), Date.parse(Model.stamp(session, now())))).toISOString();
            const next = core.validateSession({...source, revision: session.revision + 1, updatedAt});
            const before = new Map([...session.activeTabs, ...session.closedTabs].map(tab => [tab.id, tab.url]));
            const retained = new Set([...next.activeTabs, ...next.closedTabs]
              .filter(tab => before.has(tab.id) && before.get(tab.id) === tab.url).map(tab => tab.id));
            const bindings = runtime.bindings.filter(([, id]) => retained.has(id));
            const bound = new Set(bindings.map(([id]) => id));
            const cleared = {...Runtime.empty(), scope: runtime.scope, bindings,
              syncedOrder: op.source === 'rollback' ? store.rollbackOrder() : {},
              provisional: (runtime.provisional || []).filter(id => bound.has(id)),
              closedSurvivors: (runtime.closedSurvivors || []).filter(id => next.closedTabs.some(tab => tab.id === id)),
              pendingNativeOpen: runtime.pendingNativeOpen === true};
            await saveBefore(op.source === 'file' ? 'import' : 'replace', session);
            return commit(() => ({session: next, runtime: cleared, keepRollback: true}));
          }
          default: return fail('Unsupported session file operation.');
        }
      });
    }
    const parts = () => typeof module === 'object' && module.exports ? require('./open-parts.js') : globalThis.ArboraOpenParts;
    function requireNoPending() {
      const {runtime} = store.snapshot();
      if (runtime.pendingNativeOpen || runtime.restoreClose?.length) fail('Review the unfinished browser operation first.');
    }
    /** Puts the chosen Trees, folders and tabs into the Tree. The page then opens `open`, one tab after another. */
    async function openParts(device, op, merge = false) {
      requireNoPending();
      await commit(reconcile((await observe()).tabs)); // know which tabs are open before looking for the same page
      const {session, runtime} = store.snapshot();
      const plan = await parts().plan({device, merge, pick: {windowId: op.windowId, nodeId: op.nodeId, ids: op.ids}, folderId: op.folderId ?? null,
        session, runtime, core, model: Model, newId, now: now(), iconPngs: op.iconPngs, defer: Runtime.isYouTubePage,
        openable: url => Runtime.savedOpenEligibility(url).eligible});
      await commit(() => ({session: plan.session}));
      const {created, open, count, moved, already, manual} = plan;
      debug()?.log('open-parts', {folders: created.length, tabs: count, open: open.length, moved, already, manual});
      return {created, open, count, moved, already, manual};
    }
    /** Every open tab, for a replace. Refused unless Vivaldi's list is complete and matches the Tree. */
    async function tabsToClose() {
      const {session, runtime} = store.snapshot();
      const log = (event, details) => debug()?.log('restore-' + event, details);
      const live = await observe(), old = eligible(live.tabs).sort((a, b) => a.id - b.id);
      log('old-tabs', {tabs: old.length, loading: old.filter(t => t.loading).length, noUrl: old.filter(t => !t.url).length, bindings: runtime.bindings.length});
      // A saved tab that now shows an Arbora page is still reported: it isn't missing, and it stays open.
      const observed = new Set(old.map(t => t.id)), reported = new Set(live.allIds || live.tabs.map(t => t.id)), bound = new Map(runtime.bindings), saved = new Map(session.activeTabs.map(t => [t.id, t.url]));
      const mismatch = t => saved.get(bound.get(t.id)) !== t.url, unbound = runtime.bindings.filter(([id]) => !reported.has(id)).length;
      if (observed.size !== old.length || old.some(t => !t.url || t.loading || mismatch(t)) || unbound) {
        log('unstable', {duplicates: old.length - observed.size, loading: old.filter(t => t.loading).length, noUrl: old.filter(t => !t.url).length,
          urlMismatch: old.filter(t => t.url && !t.loading && mismatch(t)).length, bindingsNotOpen: unbound});
        fail('Vivaldi has not reported a stable inventory of the old tabs. Refresh before replacing.');
      }
      return old.map(({id, url, windowId}) => ({id, url, windowId}));
    }
    /** Restore a saved session: the open tabs close, and its Trees, folders and tabs take their place. */
    async function restoreSaved(op) {
      requireNoPending();
      if (op.type === 'PREVIEW_RESTORE') await commit(reconcile((await observe()).tabs));
      const {session, runtime: before} = store.snapshot();
      const entry = (await store.namedEntries()).find(candidate => candidate.id === op.id);
      if (!entry) fail('That session copy is unavailable.');
      const source = validatedSource(entry.canonical), close = await tabsToClose();
      const token = await evidenceToken([session.revision, entry.id, close]);
      if (op.type === 'PREVIEW_RESTORE') return {token, closing: close.length, count: source.activeTabs.length};
      if (op.confirmed !== true || op.token !== token) fail('The open tabs or the Tree changed. Try Restore again.');
      const updatedAt = new Date(Math.max(Date.parse(source.updatedAt), Date.parse(Model.stamp(session, now())))).toISOString();
      const next = core.validateSession({...source, revision: session.revision + 1, updatedAt});
      const runtime = {...Runtime.empty(), scope: before.scope, preventInitialAdoption: true, restoreClose: close, syncedOrder: {}};
      await saveBefore('restore', session);
      await commit(() => ({session: next, runtime, keepRollback: true}));
      // The tab that was in front when the session was saved; the rest open when tapped.
      const waiting = notOpenInTreeOrder(next, runtime), first = waiting.find(t => t.id === entry.activeTabId) || waiting[0];
      if (first) {
        try { await openInBrowser({tabId: first.id, confirmed: true}); }
        catch (error) { debug()?.log('restore-first-tab-failed', {error}); return {saved: true, openFailed: true, remaining: close.length}; }
      }
      return {saved: true, ...await finishRestoreClose()};
    }
    function uniqueUrls(records) {
      const index = new Map();
      for (const tab of records) {
        if (typeof tab.url !== 'string' || !tab.url) continue;
        index.set(tab.url, index.has(tab.url) ? null : tab);
      }
      return index;
    }
    async function evidenceToken(value) {
      const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(value)));
      return Array.from(new Uint8Array(digest), n => n.toString(16).padStart(2, '0')).join('');
    }
    async function relinkObserved(op, session, runtime) {
      if (runtime.pendingNativeOpen) fail('A previous native open needs review. Restart Vivaldi before relinking.');
      const raw = (await observe()).tabs;
      const live = raw.filter(tab => typeof tab?.url === 'string' && tab.url &&
        (!tab.pendingUrl || tab.pendingUrl === tab.url));
      const candidates = eligible(live);
      const nativeIdCounts = new Map();
      for (const tab of candidates) nativeIdCounts.set(tab.id, (nativeIdCounts.get(tab.id) || 0) + 1);
      const pairs = [];
      const logicalByUrl = uniqueUrls(session.activeTabs);
      for (const [url, native] of uniqueUrls(candidates)) {
        const logical = logicalByUrl.get(url);
        if (!native || !logical || nativeIdCounts.get(native.id) !== 1 ||
            Runtime.uuidFor(runtime, native.id) !== null || Runtime.nativeFor(runtime, logical.id) !== null) continue;
        pairs.push([native.id, logical.id]);
      }
      const token = await evidenceToken([runtime.scope, session.revision, candidates.map(tab => [tab.id, tab.url]), pairs]);
      if (op.type === 'PREVIEW_RELINK') return {count: pairs.length, token, expectedRevision: session.revision};
      if (op.confirmed !== true || token !== op.token) fail('The observed tabs changed. Preview again.');
      if (!pairs.length) return {count: 0};
      await commit(() => ({runtime: Runtime.bind(runtime, pairs)}));
      return {count: pairs.length};
    }
    async function nativeStructure(op, session, runtime) {
      // Read Vivaldi's native stacks now, on explicit request. A partial browser
      // result only means fewer tabs move: nothing is deleted, closed, opened or regrouped.
      const live = await observe();
      const tabs = Array.isArray(live?.tabs) ? live.tabs : [];
      const stacks = Array.isArray(live?.stacks) ? live.stacks : [];
      if (tabs.length > core.LIMITS.activeTabs) fail('Too many browser tabs to import native stacks.');
      const byNative = new Map(tabs.map(tab => [tab.id, tab]));
      const linked = new Map(runtime.bindings);
      const activeIds = new Set(session.activeTabs.map(tab => tab.id));
      const logicalByUrl = uniqueUrls(session.activeTabs);
      const liveByUrl = uniqueUrls(tabs);
      const used = new Set();
      const label = stack => {
        try { return stack.metadataAvailable ? namedLabel(String(stack.title || '').slice(0, 128)) : 'Unnamed Vivaldi stack'; }
        catch (_) { return 'Unnamed Vivaldi stack'; }
      };
      // A verified browser link wins; otherwise only a URL that is unique on both sides.
      const logicalFor = tab => {
        const bound = linked.get(tab.id);
        if (bound && activeIds.has(bound)) return bound;
        return liveByUrl.get(tab.url) === tab ? logicalByUrl.get(tab.url)?.id : undefined;
      };
      const groups = stacks.map(stack => ({
        name: label(stack),
        ids: (Array.isArray(stack.tabIds) ? stack.tabIds : []).map(id => byNative.get(id)).filter(Boolean)
          .sort((a, b) => a.index - b.index).map(logicalFor)
          .filter(id => id && !used.has(id) && used.add(id))
      })).filter(group => group.ids.length);
      const count = groups.reduce((total, group) => total + group.ids.length, 0);
      const token = await evidenceToken([session.revision, groups]);
      if (op.type === 'PREVIEW_STRUCTURE') return {token, count, expectedRevision: session.revision,
        observedTabs: tabs.length, groups: groups.map(group => ({name: group.name, count: group.ids.length}))};
      if (op.confirmed !== true || token !== op.token) fail('The browser stacks or Tree changed. Preview again.');
      if (!count) return {count: 0};
      const parentId = newId();
      const folders = [...session.folders, {id:parentId,type:'tree',name:'Imported Vivaldi stacks',
        parentId:null,order:session.folders.filter(folder=>folder.parentId===null).length,icon:null,color:null}];
      const destinations = new Map();
      groups.forEach((group, order) => {
        const id = newId();
        folders.push({id,type:'folder',name:group.name,parentId,order,icon:null,color:null});
        group.ids.forEach((logicalId, order) => destinations.set(logicalId, {folderId:id,order}));
      });
      const byFolder = new Map();
      for (const tab of session.activeTabs) {
        const record = {...tab, ...destinations.get(tab.id)};
        if (!byFolder.has(record.folderId)) byFolder.set(record.folderId, []);
        byFolder.get(record.folderId).push(record);
      }
      const activeTabs = [...byFolder.values()].flatMap(tabs => tabs.sort((a,b)=>a.order-b.order).map((tab,order)=>({...tab,order})));
      const next = core.validateSession({...session, folders, activeTabs,
        revision: session.revision+1, updatedAt: Model.stamp(session, now())});
      await commit(() => ({session: next, runtime, keepRollback: true}));
      return {count};
    }
    async function inboxCleanup(op, session, runtime) {
      if (runtime.pendingNativeOpen) fail('Review the previous browser open before cleaning Inbox.');
      const observed = eligible((await observe()).tabs).sort((a, b) => a.id - b.id);
      const bindings = new Map(runtime.bindings);
      const boundIds = new Set(bindings.values());
      const activeById = new Map(session.activeTabs.map(tab => [tab.id, tab]));
      const known = new Map(), unsettled = new Set(), observedIds = new Set();
      for (const tab of observed) {
        if (observedIds.has(tab.id)) fail('Vivaldi returned conflicting tab IDs. Refresh before cleaning Inbox.');
        observedIds.add(tab.id);
        const saved = activeById.get(bindings.get(tab.id));
        if (tab.loading || saved?.url !== tab.url) {
          unsettled.add(tab.url);
          continue;
        }
        if (!known.has(tab.url)) known.set(tab.url, []);
        known.get(tab.url).push(saved);
      }
      const groupsByUrl = new Map();
      for (const tab of session.activeTabs) {
        if (!tab.url || tab.folderId !== session.inboxId || boundIds.has(tab.id) ||
            tab.customLabel !== null || tab.icon !== null || unsettled.has(tab.url)) continue;
        const matches = known.get(tab.url);
        if (!matches?.some(saved => saved.title === tab.title && saved.metadata.pinned === tab.metadata.pinned)) continue;
        if (!groupsByUrl.has(tab.url)) groupsByUrl.set(tab.url, {url: tab.url, observed: matches.length, ids: []});
        groupsByUrl.get(tab.url).ids.push(tab.id);
      }
      const groups = [...groupsByUrl.values()];
      const token = await evidenceToken([runtime.scope, session.revision, observed.map(t => [t.id, t.url, t.loading]),
        runtime.bindings, groups]);
      if (op.type === 'PREVIEW_INBOX_CLEANUP') return {
        token, expectedRevision: session.revision, count: groups.reduce((sum, group) => sum + group.ids.length, 0),
        groups: groups.map(group => ({key: group.ids[0], url: group.url, count: group.ids.length, observed: group.observed}))
      };
      if (op.confirmed !== true || token !== op.token) fail('The browser observation or Tree changed. Preview again.');
      if (!Array.isArray(op.groupKeys)) fail('Select the Inbox groups you want to clean.');
      const keys = new Set(op.groupKeys);
      if (!keys.size || keys.size !== op.groupKeys.length ||
          keys.size > groups.length || [...keys].some(key => !groups.some(group => group.ids[0] === key)))
        fail('Select the Inbox groups you want to clean.');
      const remove = new Set(groups.filter(group => keys.has(group.ids[0])).flatMap(group => group.ids));
      const inboxOrder = new Map(session.activeTabs.filter(tab => tab.folderId === session.inboxId && !remove.has(tab.id))
        .sort((a, b) => a.order - b.order).map((tab, order) => [tab.id, order]));
      const activeTabs = session.activeTabs.filter(tab => !remove.has(tab.id))
        .map(tab => inboxOrder.has(tab.id) ? {...tab, order: inboxOrder.get(tab.id)} : tab);
      const next = core.validateSession({...session, activeTabs,
        revision: session.revision + 1, updatedAt: Model.stamp(session, now())});
      await commit(() => ({session: next, runtime, keepRollback: true}));
      return {count: remove.size};
    }
    async function resetFromBrowser(op, session, runtime) {
      const live = await observe();
      const tabs = eligible(live.tabs).sort((a, b) => a.id - b.id);
      const observed = live.browserTabCount ?? live.queriedTabs ?? tabs.length;
      const current = new Map(tabs.map(tab => [tab.id, tab]));
      const savedById = new Map(session.activeTabs.map(tab => [tab.id, tab]));
      const pending = tabs.filter(tab => tab.loading || !represent(tab).ok).length;
      const blocked = runtime.pendingNativeOpen ? 'A previous browser open is unresolved. Restart Vivaldi and preview again.'
        : current.size !== tabs.length ? 'Vivaldi reported conflicting tab IDs. Preview again.'
        : !tabs.length ? 'Vivaldi did not expose any eligible tabs. Open your tabs and preview again.'
        : tabs.length > core.LIMITS.activeTabs ? 'Too many browser tabs to rebuild the Tree.'
        : pending ? 'Some browser tabs have no settled, supported address yet. Preview again after they load.' : null;
      const bindings = runtime.bindings.filter(([id, logical]) => current.get(id)?.url === savedById.get(logical)?.url && current.has(id) && savedById.has(logical));
      const included = new Set(bindings.map(([id]) => id));
      const base = {...Runtime.empty(), scope: runtime.scope, bindings,
        provisional: (runtime.provisional || []).filter(id => included.has(id))};
      // Planning input only: relink candidates never come from Closed Tabs,
      // while the committed session below keeps Closed Tabs unchanged.
      const plan = Runtime.plan({...session, closedTabs: []}, base, tabs, {represent, core, adoptUnmatched: true});
      const keep = new Set([...bindings.map(([, logical]) => logical), ...plan.relink.map(t => t.tabId)]);
      const token = await evidenceToken([runtime.scope, session.revision, observed, tabs.map(t => [t.id, t.url, t.loading]), bindings, plan.relink]);
      const summary = {observed, eligible: tabs.length - pending, excluded: Math.max(0, observed - tabs.length),
        pending, kept: keep.size, removed: session.activeTabs.length - keep.size, closed: session.closedTabs.length, blocked};
      if (op.type === 'PREVIEW_BROWSER_RESET') return {...summary, token, expectedRevision: session.revision};
      if (op.confirmed !== true || token !== op.token) fail('The browser observation or Tree changed. Preview again.');
      if (blocked) fail(blocked);
      const orders = new Map();
      const activeTabs = session.activeTabs.filter(tab => keep.has(tab.id)).map(tab => {
        const order = orders.get(tab.folderId) || 0;
        orders.set(tab.folderId, order + 1);
        return {...tab, order};
      });
      const at = now(), added = plan.adopt.map(tab => ({...tab, id: newId()}));
      // issue #45: the reset rebuilds the active Tree from the browser but
      // keeps Closed Tabs untouched as the session's retained history.
      const source = core.validateSession({...session, activeTabs,
        revision: session.revision + 1, updatedAt: Model.stamp(session, at)});
      const next = Model.adoptTabs(source, {tabs: added, now: at});
      if (next.activeTabs.length !== tabs.length) fail('The browser tabs could not be matched one-to-one. Nothing changed.');
      const linked = Runtime.bind(base, [...plan.relink.map(t => [t.nativeId, t.tabId]),
        ...plan.adopt.map((t, i) => [t.id, added[i].id])]);
      const nextRuntime = {...linked, provisional: [...(linked.provisional || []),
        ...plan.relink.filter(t => t.ambiguous).map(t => t.nativeId)]};
      // Refuse to apply unless two consecutive browser inventories agree: the
      // fresh observation this apply just made must still report the same tab
      // set, because a single Vivaldi enumeration can omit dormant tabs.
      const again = await observe();
      const againTabs = eligible(again.tabs).sort((a, b) => a.id - b.id);
      const inventory = list => JSON.stringify(list.map(tab => [tab.id, tab.url, !!tab.loading]));
      if ((again.browserTabCount ?? again.queriedTabs ?? againTabs.length) !== observed ||
          inventory(againTabs) !== inventory(tabs))
        fail('The browser did not report the same inventory twice in a row. Preview again.');
      await saveBefore('reset', session);
      await commit(() => ({session: next, runtime: nextRuntime, keepRollback: true}));
      return {...summary, count: next.activeTabs.length};
    }
    /** #70 Import native stacks: start clean from what is open in Vivaldi. Every Tree, folder and saved tab
     *  goes; one Tree, "Imported from Vivaldi", holds a folder per native stack and the other tabs, in
     *  Vivaldi's order. Dynamic ends empty; Closed Tabs are kept. The session is saved first. */
    const IMPORT_TREE_NAME = 'Imported from Vivaldi';
    async function stackImport(op, session, runtime) {
      const live = await observe();
      const tabs = eligible(live.tabs).sort((a, b) => (a.windowId - b.windowId) || (a.index - b.index) || (a.id - b.id));
      const observed = live.browserTabCount ?? live.queriedTabs ?? tabs.length;
      const ids = new Set(tabs.map(tab => tab.id));
      const pending = tabs.filter(tab => tab.loading || !represent(tab).ok).length;
      const blocked = runtime.pendingNativeOpen ? 'A previous browser open is unresolved. Restart Vivaldi and preview again.'
        : ids.size !== tabs.length ? 'Vivaldi reported conflicting tab IDs. Preview again.'
        : !tabs.length ? 'Vivaldi did not expose any eligible tabs. Open your tabs and preview again.'
        : tabs.length > core.LIMITS.activeTabs ? 'Too many browser tabs to import.'
        : pending ? 'Some browser tabs have no settled, supported address yet. Preview again after they load.' : null;
      const label = stack => {
        try { return stack.metadataAvailable ? namedLabel(String(stack.title || '').slice(0, 128)) : 'Unnamed Vivaldi stack'; }
        catch (_) { return 'Unnamed Vivaldi stack'; }
      };
      const stackOf = new Map();
      for (const stack of Array.isArray(live.stacks) ? live.stacks : []) for (const id of stack.tabIds || []) if (ids.has(id)) stackOf.set(id, stack);
      // Tree children in Vivaldi's order: a stack's folder takes the place of its first tab.
      const entries = [], folderEntry = new Map();
      for (const tab of tabs) {
        const stack = stackOf.get(tab.id);
        if (!stack) { entries.push({tab}); continue; }
        if (!folderEntry.has(stack.key)) { const entry = {stack, name: label(stack), tabs: []}; folderEntry.set(stack.key, entry); entries.push(entry); }
        folderEntry.get(stack.key).tabs.push(tab);
      }
      const stacks = entries.filter(entry => entry.stack);
      // A short read (#52): far fewer tabs than Arbora last had linked. The preview warns; apply needs acceptShort.
      const lastSeen = runtime.bindings.length;
      const short = lastSeen >= 5 && tabs.length < lastSeen / 2;
      const bound = new Map(runtime.bindings);
      const savedById = new Map(session.activeTabs.map(tab => [tab.id, tab]));
      const keptIds = tabs.map(tab => bound.get(tab.id)).filter(id => savedById.has(id));
      const token = await evidenceToken([runtime.scope, session.revision, observed,
        tabs.map(tab => [tab.id, tab.url, !!tab.loading, stackOf.get(tab.id)?.key ?? null]), stacks.map(entry => entry.name)]);
      const summary = {observed, eligible: tabs.length, pending, blocked, lastSeen, short,
        stacks: stacks.map(entry => ({name: entry.name, count: entry.tabs.length})), loose: entries.length - stacks.length,
        removedTrees: session.folders.filter(folder => folder.type === 'tree').length,
        removedSaved: session.activeTabs.length - keptIds.length, closed: session.closedTabs.length};
      // #70 first run: the user has made nothing yet (no Trees, no Closed Tabs). Dynamic may hold a few
      // records of pages that are gone already (a new tab's first blank page); the offer lists them.
      summary.fresh = summary.removedTrees === 0 && summary.closed === 0;
      if (op.type === 'PREVIEW_STACK_IMPORT') return {...summary, token, expectedRevision: session.revision};
      if (op.confirmed !== true || token !== op.token) fail('The browser tabs, stacks or Tree changed. Preview again.');
      if (blocked) fail(blocked);
      if (short && op.acceptShort !== true) fail('Vivaldi reports far fewer tabs than Arbora last saw. Confirm the import again.');
      // Two consecutive reads must agree, as for Reset: one Vivaldi read can omit tabs.
      const again = await observe();
      const againTabs = eligible(again.tabs).sort((a, b) => (a.windowId - b.windowId) || (a.index - b.index) || (a.id - b.id));
      const againStack = new Map();
      for (const stack of Array.isArray(again.stacks) ? again.stacks : []) for (const id of stack.tabIds || []) againStack.set(id, stack.key);
      const inventory = (list, groups) => JSON.stringify(list.map(tab => [tab.id, tab.url, !!tab.loading, groups(tab.id)]));
      if ((again.browserTabCount ?? again.queriedTabs ?? againTabs.length) !== observed ||
          inventory(againTabs, id => againStack.get(id) ?? null) !== inventory(tabs, id => stackOf.get(id)?.key ?? null))
        fail('The browser did not report the same tabs twice in a row. Preview again.');
      // A tab already linked keeps its ID, so its link and history stay; any other tab gets a new one.
      const used = new Set(), at = now();
      const logical = tab => { const id = bound.get(tab.id); if (savedById.has(id) && !used.has(id)) { used.add(id); return id; } return newId(); };
      const treeId = newId(), inbox = session.folders.find(folder => folder.id === session.inboxId);
      const folders = [inbox, {id: treeId, type: 'tree', name: IMPORT_TREE_NAME, parentId: null, order: 1, icon: null, color: null}];
      const adopt = [], pairs = [], treeChildren = [];
      stacks.forEach((entry, order) => { entry.id = newId(); folders.push({id: entry.id, type: 'folder', name: entry.name, parentId: treeId, order, icon: null, color: null}); });
      for (const entry of entries) {
        const members = entry.stack ? entry.tabs : [entry.tab];
        for (const tab of members) {
          const id = logical(tab);
          adopt.push({...tab, id, place: {folderId: entry.stack ? entry.id : treeId}});
          pairs.push([tab.id, id]);
          if (!entry.stack) treeChildren.push(id);
        }
        if (entry.stack) treeChildren.push(entry.id);
      }
      const {mixedOrder: _dropped, ...rest} = session;
      const clean = core.validateSession({...rest, folders, activeTabs: [], revision: session.revision + 1, updatedAt: Model.stamp(session, at)});
      const filled = Model.adoptTabs(clean, {tabs: adopt, now: at});
      const next = core.validateSession({...filled, mixedOrder: [...(filled.mixedOrder || []).filter(entry => entry.folderId !== treeId),
        {folderId: treeId, children: treeChildren}]});
      if (next.activeTabs.length !== tabs.length) fail('The browser tabs could not be matched one-to-one. Nothing changed.');
      const nextRuntime = Runtime.bind({...Runtime.empty(), scope: runtime.scope}, pairs);
      await saveBefore('stack import', session);
      await commit(() => ({session: next, runtime: nextRuntime, keepRollback: true}));
      for (const [nativeId, uuid] of pairs) if (!savedById.has(uuid)) journal()?.origin(uuid, {how: 'stack-import', nativeId});
      debug()?.log('stack-import', {tabs: next.activeTabs.length, stacks: stacks.length, loose: summary.loose, short});
      return {...summary, count: next.activeTabs.length, treeId};
    }
    function nativeReview(op) {
      return serial(async () => {
        requireReady(await ready());
        const {session, runtime} = store.snapshot();
        if (!['PREVIEW_RELINK','RELINK','PREVIEW_STRUCTURE','IMPORT_STRUCTURE','PREVIEW_INBOX_CLEANUP','APPLY_INBOX_CLEANUP','PREVIEW_BROWSER_RESET','APPLY_BROWSER_RESET','PREVIEW_STACK_IMPORT','APPLY_STACK_IMPORT'].includes(op?.type)) {
          fail('Unsupported native review action.');
        }
        if (!op.type.startsWith('PREVIEW_')) requireRevision(op, session);
        if (op.type.endsWith('STACK_IMPORT')) return stackImport(op, session, runtime);
        if (op.type.endsWith('BROWSER_RESET')) return resetFromBrowser(op, session, runtime);
        if (op.type.endsWith('INBOX_CLEANUP')) return inboxCleanup(op, session, runtime);
        return op.type.endsWith('RELINK') ? relinkObserved(op, session, runtime) : nativeStructure(op, session, runtime);
      });
    }
    async function finishRestoreClose() {
      const remaining = [];
      const list = store.snapshot().runtime.restoreClose || [];
      const counts = {closed:0, gone:0, changed:0, loading:0, failed:0};
      globalThis.ArboraDebug?.log('restore-close-start', {tabs:list.length});
      for (const old of list) {
        try {
          const tab = await chrome.tabs.get(old.id);
          const verified = eligible([tab])[0];
          if (!verified || verified.loading || verified.url !== old.url || verified.windowId !== old.windowId) {
            counts[verified?.loading ? 'loading' : 'changed']++;
            remaining.push(old);
            continue;
          }
          await chrome.tabs.remove(old.id);
          counts.closed++;
        } catch (error) {
          // A worker can stop between remove() and saving the shortened list.
          if (!/no tab with id|invalid tab id/i.test(String(error?.message))) {
            counts.failed++;
            globalThis.ArboraDebug?.log('restore-close-tab-failed', {tabId:old.id, error});
            remaining.push(old);
          } else counts.gone++;
        }
      }
      await commit(({runtime}) => ({runtime:{...runtime, restoreClose:remaining}}));
      globalThis.ArboraDebug?.log('restore-close-done', {...counts, remaining:remaining.length});
      return {remaining:remaining.length};
    }

    function syncRestore(op) {
      const log = (event, details) => globalThis.ArboraDebug?.log('restore-' + event, {type:op.type, mode:op.mode, ...details});
      log('queued', {windowId:op.windowId ?? null, treeId:op.treeId ?? null, device:op.device?.filename || null});
      return serial(async () => {
        log('start');
        const isReady = await ready();
        log('tree-ready', {ready:Boolean(isReady), status:store.status().status});
        requireReady(isReady);
        if (op.type === 'preview' && !store.snapshot().runtime.restoreClose?.length) {
          const observedTabs = (await observe()).tabs;
          log('observed', {tabs:observedTabs.length});
          await commit(reconcile(observedTabs));
        }
        const {session, runtime} = store.snapshot();
        if (op.type === 'pending') return {remaining:runtime.restoreClose?.length || 0, review:runtime.restoreReview || 0};
        if (op.type === 'retry') { log('retry-close'); return finishRestoreClose(); }
        if (op.type === 'open') return openParts(op.device, op, true);
        if (!['preview','apply'].includes(op.type) || !['add','replace'].includes(op.mode)) fail('Unknown restore option.');
        if (runtime.pendingNativeOpen || runtime.restoreClose?.length) {
          log('blocked', {pendingNativeOpen:Boolean(runtime.pendingNativeOpen), restoreClose:runtime.restoreClose?.length || 0});
          fail('Review the unfinished browser operation first.');
        }
        const replace = op.mode === 'replace';
        const planner = typeof module === 'object' && module.exports ? require('./sync-restore.js') : globalThis.AndroidSyncRestore;
        const plan = await planner.plan({...op, replace, core, model:Model, session, runtime, now:now()});
        log('planned', {tabs:plan.count, folders:plan.session.folders.length, treeIcons:plan.icons, first:Boolean(plan.first)});
        const close = replace ? await tabsToClose() : [];
        const token = await evidenceToken([session.revision,runtime.scope,op.mode,op.device.sourceId,op.windowId,
          op.treeId,op.device.windows,close]);
        if (op.type === 'preview') {
          log('preview-ready', {tabs:plan.count, closing:close.length, skipped:plan.skipped});
          return {token, count:plan.count, closing:close.length, skipped:plan.skipped};
        }
        if (op.token !== token) {
          log('token-changed');
          fail('The source or phone session changed. Preview the restore again.');
        }
        const nextRuntime = replace ? {...Runtime.empty(), scope:runtime.scope, preventInitialAdoption:true,
          restoreClose:close, syncedOrder:plan.mixed} : {...runtime, syncedOrder:plan.mixed};
        if (replace) await saveBefore('replace', session);
        await commit(() => ({session:plan.session, runtime:nextRuntime, keepRollback:replace}));
        log('saved', {tabs:plan.count, closing:close.length});
        if (plan.first) {
          const native = Runtime.nativeFor(nextRuntime, plan.first);
          try {
            if (native === null) await openInBrowser({tabId:plan.first, confirmed:true});
            else await chrome.tabs.update(native, {active:true});
            log('first-tab-shown', {alreadyOpen:native !== null});
          } catch (error) {
            log('first-tab-failed', {error});
            return {saved:true, openFailed:true, skipped:plan.skipped, remaining:close.length};
          }
        }
        const result = {saved:true, skipped:plan.skipped, ...(replace ? await finishRestoreClose() : {remaining:0})};
        log('finished', result);
        return result;
      });
    }

    function focus(tabId) {
      return serial(async () => {
        requireReady(await ready());
        const nativeId = Runtime.nativeFor(store.snapshot().runtime, tabId);
        if (nativeId === null) fail('This tab is not linked to an open tab in this browser session.');
        const observed = eligible((await observe()).tabs).some(t => t.id === nativeId);
        if (!observed) fail('This tab is not linked to an open tab in this browser session.');
        await chrome.tabs.update(nativeId, {active: true}); // explicit user request only
        return {activated: true};
      });
    }

    // ---- native events (never throw into the browser) ------------------------
    function event(task) {
      return serial(async () => {
        try { if (await ready()) return await task(); }
        catch (error) { notices.eventErrors++; journal()?.note('tree-event-error', {error: journal().errorText(error)}); }
        return null;
      });
    }
    // A tab created in this browser session (after its scope is known) may enter Inbox.
    // 0.9.2 (decision A): tabs in the in-app reader (custom-tab windows, e.g. Flipboard) never enter the Tree.
    const skipReader = async (tab, source) => {
      if (!tab || !await readerWindow(tab.windowId)) return false;
      journal()?.note('tree-skip-reader', {tab: tab.id, win: tab.windowId, source});
      return true;
    };
    // `context` (0.9.3) is a promise from the background: {previous: {id, windowId, index}} = the tab activated
    // just before this one was created (Arbora pages skipped). It is read when the event arrives, before the new
    // tab is activated, and decides where the tab goes when it joins the Tree (Runtime.placementFor).
    const onCreated = (tab, context) => event(async () => {
      if (await skipReader(tab, 'created')) return null;
      let previous = null;
      try { previous = (await context)?.previous ?? null; } catch (_) { previous = null; }
      return commit(state => {
        let runtime = Runtime.noteCreated(state.runtime, tab?.id, now());
        const countsAsNew = runtime !== state.runtime;
        const known = Runtime.uuidFor(state.runtime, tab?.id);
        if (countsAsNew && !known && tab && !tab.incognito) runtime = Runtime.notePlacement(runtime, Runtime.placementFor(runtime, tab, previous));
        if (tab && !tab.incognito) journal()?.note('tree-created-seen', {tab: tab.id, countsAsNew,
          known: known ?? undefined, placement: Runtime.placementOf(runtime, tab.id)?.rule});
        return reconcile([tab], 'event')({...state, runtime}) || (runtime === state.runtime ? null : {runtime});
      });
    });
    /** "Open in Vivaldi" moves a reader tab (same ID) into the main window: it joins the Tree now. */
    const onAttached = (tabId, info) => event(async () => {
      let tab;
      try { tab = await chrome.tabs.get(tabId); } catch (_) { return null; }
      if (await skipReader(tab, 'attached')) return null;
      journal()?.note('tree-attached', {tab: tabId, win: info?.newWindowId});
      return commit(state => {
        const runtime = Runtime.noteCreated(state.runtime, tabId, now());
        return reconcile([tab], 'event')({...state, runtime}) || (runtime === state.runtime ? null : {runtime});
      });
    });
    /** 0.9.2 (decision B): a new main window (Vivaldi rebuilt its window, or started) is a new browser session:
     *  links are cleared and the re-created tabs relink by address and title instead of being added again. */
    const rescope = reason => serial(async () => {
      if (typeof resetScope !== 'function') return null;
      try {
        const scope = await resetScope();
        const ok = await ready();
        journal()?.note('tree-rescope', {reason, ok, scope: String(scope).slice(0, 8)});
        debug()?.log('tree-rescope', {reason, ok});
      } catch (error) { notices.eventErrors++; debug()?.log('tree-rescope-failed', {reason, error}); }
      return null;
    });
    /** 0.9.2 (decision C): drop links to tabs that no longer exist. Needs the browser's complete tab list. */
    async function pruneDead(live, source) {
      const ids = live?.allIds;
      if (!Array.isArray(ids) || !ids.length || store.snapshot().runtime.pendingNativeOpen) return 0;
      let dropped = [];
      await commit(({runtime}) => {
        const r = Runtime.pruneDead(runtime, new Set(ids));
        dropped = r.dropped;
        return r.runtime === runtime ? null : {runtime: r.runtime};
      });
      if (dropped.length) {
        journal()?.note('tree-dead-links-dropped', {count: dropped.length, source, links: dropped.slice(0, 200)});
        journal()?.note('tree-link-lost', {reason:'absent-from-observed-inventory',source,count:dropped.length,links:dropped.slice(0,200)});
      }
      return dropped.length;
    }
    const pruneNow = source => event(async () => pruneDead(await observe(), source));
    /** 0.9.2 health check (worker start and every 15 minutes): counts only, to see when things drift. */
    const health = reason => event(async () => {
      const live = await observe();
      const {session, runtime} = store.snapshot();
      const ids = new Set(live.allIds || []);
      const links = Runtime.linkStatus(session, runtime, new Set((live.tabs || []).map(t => t.id)));
      const count = status => Object.values(links).filter(v => v === status).length;
      const keys = new Map();
      for (const t of session.activeTabs) keys.set(fullKey(t), (keys.get(fullKey(t)) || 0) + 1);
      let bytes = null;
      try { bytes = await chrome.storage.local.getBytesInUse?.(null) ?? null; } catch (_) { bytes = null; }
      const summary = {reason, browserTabs: live.queriedTabs, readerTabs: live.readerTabs ?? 0, saved: session.activeTabs.length,
        linked: count('linked'), notOpen: count('unlinked'), linkedNotSeen: count('linked-not-observed'),
        deadLinks: runtime.bindings.filter(([id]) => !ids.has(id)).length, duplicateGroups: [...keys.values()].filter(n => n > 1).length,
        closed: session.closedTabs.length, revision: session.revision, storageBytes: bytes, activeSource: live.activeSource};
      journal()?.note('health', summary);
      debug()?.log('health', summary);
      return summary;
    });
    /** 0.9.2 (decision D): one-time repair of the duplicates the earlier builds made. Runs once, after the
     *  browser session has settled, and only after an update from an older build. A live tab linked to a Dynamic copy moves its link to the matching record in a
     *  Tree (same address and title) and the copy is removed; not-open Dynamic copies of a record that exists
     *  elsewhere, and not-open reader records, go to Closed. Nothing in a Tree is removed. */
    const REPAIR_KEY = 'arboraAndroidRepair092V1';
    let repairChecked = false;
    async function repairOnce(live) {
      if (repairChecked) return;
      const {runtime} = store.snapshot();
      const started = Date.parse(runtime.scopeStartedAt || '');
      const firstScope = runtime.creationScope !== null && runtime.creationScope === runtime.scope;
      if (!firstScope && Number.isFinite(started) && Date.now() - started < Runtime.SETTLE_MS) return; // tabs may still be relinking
      // Set by the worker when Arbora is updated from a build older than 0.9.2; a new install never repairs.
      const pending = (await chrome.storage.local.get(REPAIR_KEY))[REPAIR_KEY];
      repairChecked = true;
      if (pending?.pending !== true) return;
      const origins = await (journal()?.origins?.() ?? Promise.resolve({})).catch(() => ({}));
      const liveIds = new Set(live.allIds || []);
      let result = null;
      await commit(({session, runtime: rt}) => {
        const linkOf = new Map(rt.bindings.filter(([id]) => liveIds.has(id)).map(([nativeId, uuid]) => [uuid, nativeId]));
        const groups = new Map();
        for (const t of session.activeTabs) { const k = fullKey(t); if (!groups.has(k)) groups.set(k, []); groups.get(k).push(t); }
        const remove = new Set(), close = new Set(), moves = [];
        for (const list of groups.values()) {
          if (list.length < 2) continue;
          const inTree = list.filter(t => t.folderId !== session.inboxId).sort((a, b) => a.order - b.order);
          const dynamic = list.filter(t => t.folderId === session.inboxId).sort((a, b) => a.order - b.order);
          const treeFree = inTree.filter(t => !linkOf.has(t.id));
          for (const copy of dynamic.filter(t => linkOf.has(t.id))) {
            const target = treeFree.shift();
            if (!target) break;
            moves.push([linkOf.get(copy.id), target.id, copy.id]);
            remove.add(copy.id);
          }
          const keeperExists = inTree.length > 0 || dynamic.some(t => linkOf.has(t.id));
          if (keeperExists) for (const copy of dynamic) if (!linkOf.has(copy.id) && !remove.has(copy.id)) close.add(copy.id);
        }
        for (const t of session.activeTabs) {
          if (t.folderId === session.inboxId && !linkOf.has(t.id) && !remove.has(t.id) && origins[t.id]?.windowType === 'custom-tab') close.add(t.id);
        }
        if (!remove.size && !close.size) { result = {moved: 0, removed: 0, closed: 0}; return null; }
        let next = session;
        if (remove.size) {
          const kept = next.activeTabs.filter(t => !remove.has(t.id));
          const inbox = kept.filter(t => t.folderId === next.inboxId).sort((a, b) => a.order - b.order).map((t, i) => [t.id, i]);
          const order = new Map(inbox);
          next = core.validateSession({...next, activeTabs: kept.map(t => order.has(t.id) ? {...t, order: order.get(t.id)} : t),
            revision: next.revision + 1, updatedAt: Model.stamp(next, now())});
        }
        for (const id of close) if (next.activeTabs.some(t => t.id === id)) next = Model.closeTab(next, {tabId: id, now: now()});
        let nextRt = rt;
        for (const [nativeId, treeId, copyId] of moves) nextRt = Runtime.bind(Runtime.unbindNative(nextRt, nativeId), [[nativeId, treeId]]);
        nextRt = {...nextRt, bindings: nextRt.bindings.filter(([, uuid]) => !remove.has(uuid) && !close.has(uuid))};
        result = {moved: moves.length, removed: remove.size, closed: close.size};
        return {session: next, runtime: nextRt};
      });
      await chrome.storage.local.set({[REPAIR_KEY]: {at: now(), ...result}});
      journal()?.note('tree-repair', result || {});
      debug()?.log('tree-repair', result || {});
    }
    const onUpdated = (tabId, changeInfo, tab) => event(async () => {
      if (!changeInfo || !['url', 'title', 'pinned'].some(k => Object.prototype.hasOwnProperty.call(changeInfo, k))) return null;
      if (await readerWindow(tab?.windowId)) return null;
      return commit(reconcile([tab], 'event'));
    });
    const onRemoved = (tabId, removeInfo) => event(() => commit(({session, runtime}) => {
      const decision = Runtime.classifyRemoval(runtime, session, {tabId, removeInfo});
      const savedId = Runtime.uuidFor(runtime, tabId);
      const j = journal();
      if (savedId || j?.windowType(removeInfo?.windowId)) j?.note('tree-remove', {tab: tabId, uuid: savedId ?? undefined, action: decision.action,
        reason: decision.reason, windowClosing: removeInfo?.isWindowClosing,
        result: decision.action === 'close' ? 'moved to Closed' : savedId ? 'record kept as not open' : 'nothing saved'});
      if (decision.action !== 'close') {
        notices.ignoredRemovals[decision.reason] = (notices.ignoredRemovals[decision.reason] || 0) + 1;
        // A confirmed Close already closed the native tab and cleared the
        // binding. An individual native removal still ends any other binding
        // for a record that is already in Closed Tabs.
        if (decision.reason === 'not-active' || (decision.reason === 'ambiguous-link' && removeInfo?.isWindowClosing === false)) return {runtime: Runtime.unbindNative(runtime, tabId)};
        return null;
      }
      const r = Model.closeTab(session, {tabId: decision.tabId, now: now()});
      recordEviction(r);
      return {session: r.session, runtime: Runtime.unbindNative(runtime, tabId), result: {closed: decision.tabId}};
    }));
    const onReplaced = (addedTabId, removedTabId) => event(() => commit(({runtime}) => {
      const r = Runtime.applyReplacement(runtime, {addedTabId, removedTabId});
      if (r.conflict) notices.replacementConflicts++;
      const savedId = Runtime.uuidFor(runtime, removedTabId);
      if (savedId) journal()?.note('tree-replace', {added: addedTabId, removed: removedTabId, uuid: savedId,
        conflict: r.conflict ? r.conflict.tabId : undefined, moved: r.runtime !== runtime});
      return r.runtime === runtime ? null : {runtime: r.runtime};
    }));

    const followFavicon = tab => event(async () => {
      const {session, runtime} = store.snapshot();
      const id = Runtime.uuidFor(runtime, tab.id);
      const folderId = session.activeTabs.find(row => row.id === id)?.folderId;
      const folder = session.folders.find(row => row.id === folderId);
      const step = {tab: tab.id, inTree: Boolean(id), folderMode: folder ? (folder.iconMode ?? 'none') : null};
      if (folder?.iconMode !== 'follow') { debug()?.detail?.('favicon-follow', {...step, result: id ? 'folder-not-following' : 'tab-not-in-tree'}); return false; }
      const data = await cachedFavicon(tab);
      if (!data) { debug()?.log('favicon-follow', {...step, result: 'no-usable-icon'}); return false; }
      const next = folderIconChange(session, folderId, 'follow', data);
      if (next === session) { debug()?.detail?.('favicon-follow', {...step, result: 'unchanged'}); return false; }
      await commit(sessionEdit(() => next));
      debug()?.log('favicon-follow', {...step, result: 'icon-updated'});
      return true;
    });

    return Object.freeze({state, command, followFavicon, sessionFiles, nativeReview, syncRestore, focus, onCreated, onUpdated, onRemoved, onReplaced,
      onAttached, rescope, pruneNow, health});
  }
  return Object.freeze({create});
});


