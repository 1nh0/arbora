/* Android Manager device-local runtime binding policy (issue #34).
 * Pure: decides what an observation or native event MEANS for the canonical
 * session, without performing it. Native tab IDs and the browser-session
 * scope live only here - never in the portable session.
 *
 * Safety rules (issue #45 revised D2, same as Windows):
 *  - outside the session's first browser scope, match observed tabs to saved
 *    records with the shared session-core planRelink (order and URL);
 *  - every tab lives in a Tree: an unmatched observed tab waits through the settle
 *    time after a browser restart, then joins Inbox; unmatched saved records show "not open";
 *  - close only on a reliable individual removal (isWindowClosing === false,
 *    bound, not just replaced); never infer closure from a missing observation. */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.AndroidSessionRuntime = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, () => {
  'use strict';
  const LIMITS = Object.freeze({bindings: 20000, replaced: 64, created: 512, placeHints: 64});
  // Vivaldi Android replays tabs.onCreated for restored tabs while it starts. Only a
  // tab created after this settle time counts as new in this browser session.
  const SETTLE_MS = 30000;
  const validNative = id => Number.isSafeInteger(id) && id >= 0;
  const byNative = (a, b) => a[0] - b[0];

  const empty = () => ({scope: null, creationScope: null, bindings: [], replaced: [],
    pendingNativeOpen: false});
  /** A new session is created in `scope`; that scope may auto-adopt every eligible tab. */
  const initialize = (runtime, scope) => ({...runtime, scope, creationScope: scope, bindings: [], replaced: [], created: [], restoreClose: [], placeHints: []});

  /** Entering a different browser-session scope invalidates every native binding. */
  function enterScope(runtime, scope, session, at = null) {
    if (runtime.scope === scope) return {runtime, scopeChanged: false};
    const closedIds = new Set(session?.closedTabs.map(t => t.id) || []);
    const closedSurvivors = [...new Set([...(runtime.closedSurvivors || []), ...runtime.bindings.map(([, id]) => id)])]
      .filter(id => closedIds.has(id));
    return {runtime: {...runtime, scope, restoreClose: [], restoreReview: runtime.restoreClose?.length || runtime.restoreReview || 0, scopeStartedAt: at, bindings: [], provisional: [], closedSurvivors, replaced: [], created: [], placeHints: [], pendingNativeOpen: false},
      scopeChanged: true};
  }
  const uuidFor = (runtime, nativeId) => runtime.bindings.find(([id]) => id === nativeId)?.[1] ?? null;
  const nativeFor = (runtime, uuid) => runtime.bindings.find(([, u]) => u === uuid)?.[0] ?? null;

  function bind(runtime, pairs) {
    if (!pairs.length) return runtime;
    const added = new Set(pairs.map(([id]) => id));
    const bindings = [...runtime.bindings.filter(([id]) => !added.has(id)), ...pairs].sort(byNative);
    if (bindings.length > LIMITS.bindings) throw Error('Manager: Too many native bindings.');
    return {...runtime, bindings, provisional: (runtime.provisional || []).filter(id => !added.has(id))};
  }
  function unbindNative(runtime, nativeId) {
    return {...runtime, bindings: runtime.bindings.filter(([id]) => id !== nativeId),
      provisional: (runtime.provisional || []).filter(id => id !== nativeId),
      closedSurvivors: (runtime.closedSurvivors || []).filter(id => id !== uuidFor(runtime, nativeId))};
  }

  /** Eligible native observations: non-incognito, valid ID, not this extension's own pages. */
  function eligible(tabs, {extensionBase}) {
    return (Array.isArray(tabs) ? tabs : []).filter(t => t && t.incognito !== true && validNative(t.id) &&
      !String(t.url || t.pendingUrl || '').startsWith(extensionBase))
      .map(t => ({id: t.id, url: typeof t.url === 'string' && t.url ? t.url : (typeof t.pendingUrl === 'string' ? t.pendingUrl : ''),
        title: typeof t.title === 'string' ? t.title : '', pinned: t.pinned === true,
        windowId: Number.isSafeInteger(t.windowId) ? t.windowId : 0, index: Number.isSafeInteger(t.index) ? t.index : 0,
        loading: Boolean(t.pendingUrl && t.pendingUrl !== t.url)}));
  }

  /** A tab this browser session created (tabs.onCreated after the scope is known) may enter Inbox. */
  function noteCreated(runtime, nativeId, at = null) {
    if (!validNative(nativeId) || (runtime.created || []).includes(nativeId)) return runtime;
    const started = Date.parse(runtime.scopeStartedAt || '');
    if (Number.isFinite(started) && !(Date.parse(at || '') - started >= SETTLE_MS)) return runtime;
    return {...runtime, created: [...(runtime.created || []), nativeId].slice(-LIMITS.created)};
  }

  /**
   * 0.9.3: where a tab created in this browser session goes when it joins the Tree (Windows CD1 order).
   * Decided when the tab is CREATED, because the active tab changes right after (the new tab or Arbora's page).
   *  1. opener given -> under the opener, if it is in the Tree (otherwise Dynamic: its parent can't be found);
   *  2. no opener (Vivaldi on Android sends none for long-press links or its + button) -> under the tab
   *     activated just before, only if it is in the same window and the new tab sits right after it (index + 1);
   *  3. otherwise Dynamic.
   * `previous` = {id, windowId, index} of the last activated tab that isn't an Arbora page, or null.
   */
  function placementFor(runtime, tab, previous) {
    const base = {tab: tab.id, newIndex: Number.isSafeInteger(tab.index) ? tab.index : null};
    if (validNative(tab.openerTabId)) {
      const parent = uuidFor(runtime, tab.openerTabId);
      return parent ? {...base, rule: 'opener', parent, parentTab: tab.openerTabId}
        : {...base, rule: 'dynamic', why: 'opener-not-in-tree', parentTab: tab.openerTabId};
    }
    if (!previous || !validNative(previous.id)) return {...base, rule: 'dynamic', why: 'no-previous-active'};
    const out = {...base, parentTab: previous.id, parentIndex: Number.isSafeInteger(previous.index) ? previous.index : null};
    if (previous.id === tab.id) return {...out, rule: 'dynamic', why: 'previous-is-new-tab'};
    if (previous.missing) return {...out, rule: 'dynamic', why: 'previous-closed'};
    if (previous.windowId !== tab.windowId) return {...out, rule: 'dynamic', why: 'other-window'};
    const parent = uuidFor(runtime, previous.id);
    if (!parent) return {...out, rule: 'dynamic', why: 'previous-not-in-tree'};
    if (out.parentIndex === null || base.newIndex === null || base.newIndex !== out.parentIndex + 1)
      return {...out, rule: 'dynamic', why: 'index-not-adjacent'};
    return {...out, rule: 'previous-active', parent};
  }
  function notePlacement(runtime, hint) {
    if (!hint || !validNative(hint.tab)) return runtime;
    const kept = (runtime.placeHints || []).filter(h => h.tab !== hint.tab);
    return {...runtime, placeHints: [...kept, hint].slice(-LIMITS.placeHints)};
  }
  const placementOf = (runtime, nativeId) => (runtime.placeHints || []).find(h => h.tab === nativeId) || null;
  function dropPlacements(runtime, nativeIds) {
    const gone = new Set(nativeIds);
    if (!(runtime.placeHints || []).some(h => gone.has(h.tab))) return runtime;
    return {...runtime, placeHints: runtime.placeHints.filter(h => !gone.has(h.tab))};
  }

  /**
   * Decide what an observation means (issue #45 revised D2):
   *  - bound tabs refresh their saved URL/title;
   *  - in the session's first browser scope every settled tab is adopted into Inbox;
   *  - otherwise the shared core planRelink matches unbound tabs to saved records by
   *    order and URL; a match relinks, a tab this browser session created is adopted,
   *    and any other unmatched tab joins Inbox once the browser scope has settled.
   * Nothing here closes, deletes or opens anything.
   */
  function plan(session, runtime, observed, {represent, core, adoptUnmatched = false, now = null}) {
    const counts = new Map();
    for (const t of observed) counts.set(t.id, (counts.get(t.id) || 0) + 1);
    const active = new Map(session.activeTabs.map(t => [t.id, t]));
    const bindings = new Map(runtime.bindings);
    const provisional = new Set(runtime.provisional || []);
    const created = new Set(runtime.created || []);
    const firstScope = runtime.creationScope !== null && runtime.creationScope === runtime.scope;
    const out = {adopt: [], relink: [], refresh: [], pending: [], device: [], stats: {ambiguous: 0, sanitized: 0},
      why: {}}; // why[nativeId]: the reason for each adopt/pending/relink decision (diagnostics, 0.9.1)
    const settled = [];
    const closing = new Set((runtime.restoreClose || []).map(entry => entry.id));
    for (const t of observed) {
      if (closing.has(t.id)) continue;
      if (counts.get(t.id) > 1) { out.stats.ambiguous++; out.why[t.id] = 'ambiguous-observation'; continue; }
      const id = bindings.get(t.id);
      if (id) {
        const saved = active.get(id);
        if (!saved || t.loading || provisional.has(t.id)) continue;
        const next = represent({...t, title: t.title || saved.title});
        const url = isSpeedDialUrl(saved.url) && isSpeedDialUrl(next.url) ? saved.url : next.url;
        if (next.ok && (url !== saved.url || next.title !== saved.title || next.pinned !== saved.metadata.pinned))
          out.refresh.push({tabId: id, url, title: next.title, pinned: t.pinned});
        continue;
      }
      if (t.loading || runtime.pendingNativeOpen) { out.pending.push(t.id); out.why[t.id] = t.loading ? 'still-loading' : 'native-open-review'; continue; }
      const next = represent(t);
      if (!next.ok) { out.pending.push(t.id); out.why[t.id] = 'not-representable'; continue; }
      settled.push({tab: t, next});
    }
    let unmatched = settled;
    if (!firstScope && settled.length && session.activeTabs.length) {
      const epoch = String(runtime.scope || 'android');
      const matched = new Set();
      // 0.9.2 (decision B): same full address and same title = same tab. Matched first, in tab order; a record
      // in a Tree wins over a copy in Dynamic, and two equal tabs are matched in their order.
      const linkedIds = new Set(runtime.bindings.map(([, logicalId]) => logicalId));
      const taken = new Set();
      const candidates = session.activeTabs.filter(r => !linkedIds.has(r.id))
        .sort((a, b) => (a.folderId === session.inboxId) - (b.folderId === session.inboxId) || a.order - b.order);
      for (const {tab: t} of [...settled].sort((a, b) => (a.tab.windowId - b.tab.windowId) || (a.tab.index - b.tab.index))) {
        if (!t.title || !t.url) continue;
        const record = candidates.find(r => !taken.has(r.id) && r.url === t.url && r.title === t.title);
        if (!record) continue;
        taken.add(record.id); matched.add(t.id);
        out.relink.push({nativeId: t.id, tabId: record.id, ambiguous: false});
        out.why[t.id] = 'relink-url-title';
      }
      // Events report one tab at a time, so a record already linked to any browser tab
      // (seen in this observation or not) is never offered again.
      const live = settled.filter(({tab: t}) => !matched.has(t.id))
        .map(({tab: t}) => ({id: t.id, windowId: t.windowId ?? 0, index: t.index ?? 0, url: t.url, title: t.title}));
      const relink = live.length ? core.planRelink(session, [], live, {epoch, blockedLogicalIds: [...linkedIds, ...taken]}) : {matches: []};
      for (const m of relink.matches) {
        if (bindings.has(m.nativeId) || !active.has(m.logicalId)) continue;
        out.relink.push({nativeId: m.nativeId, tabId: m.logicalId, ambiguous: false});
        out.why[m.nativeId] = 'relink-matched-saved';
        matched.add(m.nativeId);
      }
      // A restored Speed Dial can be reported under a different native alias.
      // Exact matching wins; only pair a unique remaining saved/observed Speed Dial,
      // never a newly created tab or an ambiguous group of aliases.
      const used = new Set(out.relink.map(m => m.tabId));
      const savedDials = candidates.filter(r => !used.has(r.id) && isSpeedDialUrl(r.url));
      const liveDials = settled.filter(({tab:t}) => !matched.has(t.id) && isSpeedDialUrl(t.url));
      if (savedDials.length === 1 && liveDials.length === 1 && !created.has(liveDials[0].tab.id)) {
        const t = liveDials[0].tab;
        out.relink.push({nativeId:t.id,tabId:savedDials[0].id,ambiguous:false});
        out.why[t.id] = 'relink-speed-dial-alias';
        matched.add(t.id);
      }
      unmatched = settled.filter(({tab}) => !matched.has(tab.id));
    }
    // Every tab lives in a Tree: an unmatched tab waits only until the scope has settled
    // (restored tabs are replayed first and must relink), then it joins Inbox.
    const started = Date.parse(runtime.scopeStartedAt || ''), at = Date.parse(now || '');
    // Without a known start (older runtime state) the caller's clock alone decides.
    const scopeSettled = Number.isFinite(at) && (!Number.isFinite(started) || at - started >= SETTLE_MS);
    for (const {tab, next} of unmatched) {
      if (firstScope || adoptUnmatched || created.has(tab.id) || scopeSettled) {
        if (next.sanitized) out.stats.sanitized++;
        out.adopt.push(tab);
        out.why[tab.id] = firstScope ? 'first-browser-session' : adoptUnmatched ? 'adopt-requested' :
          created.has(tab.id) ? 'created-this-session' : 'unmatched-after-settle';
      } else { out.pending.push(tab.id); out.why[tab.id] = 'waiting-for-restart-settle'; }
    }
    return out;
  }

  /** Classifies tabs.onRemoved. Only a reliable individual close of a bound, active tab closes. */
  function classifyRemoval(runtime, session, {tabId, removeInfo}) {
    const uuid = uuidFor(runtime, tabId);
    if ((runtime.provisional || []).includes(tabId)) return {action: 'ignore', reason: 'ambiguous-link'};
    if (runtime.replaced.includes(tabId)) return {action: 'ignore', reason: 'replaced'};
    if (!uuid) return {action: 'ignore', reason: 'unbound'};
    if (!removeInfo || typeof removeInfo.isWindowClosing !== 'boolean') return {action: 'ignore', reason: 'missing-info'};
    if (removeInfo.isWindowClosing) return {action: 'ignore', reason: 'window-closing'};
    if (!session.activeTabs.some(t => t.id === uuid)) return {action: 'ignore', reason: 'not-active'};
    return {action: 'close', tabId: uuid};
  }

  /** tabs.onReplaced (discard/hibernate/prerender): keep the logical UUID on the new native ID. */
  function applyReplacement(runtime, {addedTabId, removedTabId}) {
    const uuid = uuidFor(runtime, removedTabId);
    if (!uuid || !validNative(addedTabId)) return {runtime, conflict: null};
    const displaced = uuidFor(runtime, addedTabId);
    const next = bind(unbindNative(runtime, removedTabId), [[addedTabId, uuid]]);
    const provisional = (runtime.provisional || []).includes(removedTabId) ? [...next.provisional, addedTabId] : next.provisional;
    return {runtime: {...next, provisional, replaced: [...next.replaced.filter(id => id !== removedTabId), removedTabId].slice(-LIMITS.replaced)},
      conflict: displaced && displaced !== uuid ? {tabId: displaced} : null};
  }

  /** 0.9.2 (decision C): links to browser tabs that no longer exist are dropped, so the record shows "not open"
   *  and can be opened again. `liveIds` must be the complete list of the browser's tab IDs. */
  function pruneDead(runtime, liveIds) {
    const dead = runtime.bindings.filter(([id]) => !liveIds.has(id));
    if (!dead.length) return {runtime, dropped: []};
    const gone = new Set(dead.map(([id]) => id));
    return {runtime: {...runtime, bindings: runtime.bindings.filter(([id]) => !gone.has(id)),
      provisional: (runtime.provisional || []).filter(id => !gone.has(id))}, dropped: dead};
  }

  /** Per logical tab: linked (bound and observed now), linked-not-observed, or unlinked. */
  function linkStatus(session, runtime, observedIds) {
    const out = {};
    const provisional = new Set(runtime.provisional || []);
    for (const t of session.activeTabs) {
      const nativeId = nativeFor(runtime, t.id);
      out[t.id] = nativeId === null ? 'unlinked' : !observedIds.has(nativeId) ? 'linked-not-observed' :
        provisional.has(nativeId) ? 'linked-provisional' : 'linked';
    }
    return out;
  }

  /** Android-only opening policy, shared by both Manager surfaces and the worker.
   * Preserve stored addresses. Vivaldi decides which internal pages it actually
   * permits extensions to create; a permitted scheme is not a guarantee of success.
   * The portable session-core policy (including Windows) remains unchanged. */
  // Exact, known native new-tab addresses only. No wildcard chrome-native permission.
  const SPEED_DIAL_URLS = new Set(['chrome-native://newtab/', 'chrome-native://newtab',
    'chrome://newtab/', 'chrome://newtab', 'vivaldi://newtab/', 'vivaldi://newtab',
    'chrome://vivaldi-webui/startpage', 'chrome://vivaldi-webui/startpage/']);
  const isSpeedDialUrl = url => SPEED_DIAL_URLS.has(url);
  // A direct tap may open a video. Automatic opens can start playback on a memory-constrained phone.
  function isYouTubePage(url) {
    try {
      const {protocol, hostname} = new URL(url);
      if (protocol !== 'https:' && protocol !== 'http:') return false;
      const host = hostname.replace(/\.$/, '');
      return ['youtube.com', 'youtu.be', 'youtube-nocookie.com'].some(domain =>
        host === domain || host.endsWith('.' + domain));
    } catch { return false; }
  }
  function savedOpenEligibility(url) {
    if (isSpeedDialUrl(url)) return {eligible:true, reason:null};
    if (url === null) return {eligible:false, reason:'URL_UNAVAILABLE'};
    if (typeof url !== 'string') return {eligible:false, reason:'INVALID_URL'};
    if (url === 'about:blank') return {eligible:true, reason:null};
    try {
      const parsed = new URL(url);
      if (parsed.href !== url) return {eligible:false, reason:'INVALID_URL'};
      if (['http:', 'https:'].includes(parsed.protocol)) return {eligible:true, reason:null};
      if (['vivaldi:', 'chrome:'].includes(parsed.protocol)) {
        if (!parsed.hostname || !/^[a-z0-9.-]+$/i.test(parsed.hostname) ||
            parsed.username || parsed.password || parsed.port)
          return {eligible:false, reason:'INVALID_URL'};
        return {eligible:true, reason:null};
      }
      return {eligible:false, reason:'UNSUPPORTED_SCHEME'};
    } catch (_) { return {eligible:false, reason:'INVALID_URL'}; }
  }

  /** Native creation boundary: explicit, single tab, eligible URL, not already open. */
  function nativeOpenGate(core, tab, {linked}) {
    if (linked) return {allowed: false, reason: 'ALREADY_OPEN'};
    const result = savedOpenEligibility(tab.url);
    return {allowed: result.eligible === true, reason: result.eligible ? null : result.reason};
  }

  function isRuntime(value) {
    const ids = list => Array.isArray(list) && list.every(validNative);
    return Boolean(value) && typeof value === 'object' &&
      (value.scope === null || typeof value.scope === 'string') &&
      (value.creationScope === null || typeof value.creationScope === 'string') &&
      Array.isArray(value.bindings) && value.bindings.length <= LIMITS.bindings &&
      value.bindings.every(p => Array.isArray(p) && p.length === 2 && validNative(p[0]) && typeof p[1] === 'string') &&
      ids(value.replaced) && (value.provisional === undefined || ids(value.provisional)) &&
      (value.closedSurvivors === undefined || (Array.isArray(value.closedSurvivors) &&
        value.closedSurvivors.length <= 5000 && value.closedSurvivors.every(id => typeof id === 'string'))) &&
      (value.created === undefined || (ids(value.created) && value.created.length <= LIMITS.created)) &&
      (value.scopeStartedAt === undefined || value.scopeStartedAt === null || typeof value.scopeStartedAt === 'string') &&
      (value.restoreClose === undefined || (Array.isArray(value.restoreClose) && value.restoreClose.every(
        t => t && validNative(t.id) && typeof t.url === 'string' && Number.isSafeInteger(t.windowId)))) &&
      (value.pendingNativeOpen === undefined || typeof value.pendingNativeOpen === 'boolean') &&
      (value.preventInitialAdoption === undefined || typeof value.preventInitialAdoption === 'boolean') &&
      (value.placeHints === undefined || (Array.isArray(value.placeHints) && value.placeHints.length <= LIMITS.placeHints &&
        value.placeHints.every(h => h && validNative(h.tab) && typeof h.rule === 'string' &&
          (h.parent === undefined || typeof h.parent === 'string'))));
  }

  return Object.freeze({LIMITS, SETTLE_MS, empty, initialize, enterScope, uuidFor, nativeFor, bind, unbindNative,
    eligible, noteCreated, placementFor, notePlacement, placementOf, dropPlacements, plan, pruneDead, classifyRemoval, applyReplacement, linkStatus, isSpeedDialUrl, isYouTubePage, savedOpenEligibility, nativeOpenGate, isRuntime});
});

