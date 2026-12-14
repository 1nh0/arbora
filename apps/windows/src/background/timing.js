// Debug timing log (session change 2, measurement build). Not part of the spec: it only measures.
//
// A "run" starts when the user confirms Replace (the panel sends the click time), when a synced Tree or
// folder is opened, or when the browser starts and Arbora matches the restored tabs. Every step then adds a
// line with the time since the run started. Per-tab lines (placeholder created, page recorded, hibernated…)
// are marked `tab`. A run ends when background loading has finished (or a new run starts).
//
// In the service worker console (vivaldi://extensions → Arbora → service worker):
//   arboraTiming.label('lazy load off')  label the next runs, to compare scenarios
//   arboraTiming.verbose('steps')        print only the main steps ('all' = every line, 'off' = nothing)
//   arboraTiming.summary()               summary of the last run (or summary(n) for run n)
//   arboraTiming.compare()               one line per saved run, side by side
//   copy(arboraTiming.csv())             every line of the last run as CSV (csv(n) for run n, csv('all') for all)
//   copy(arboraTiming.json())            all saved runs as JSON
//   arboraTiming.clear()                 forget the saved runs
//   arboraTiming.errors()                the last errors and warnings (also written to arbora-errors.csv)
// The last MAX_RUNS runs are kept in chrome.storage.local (key arboraTiming), so they survive restarts.
//
// FILES: when a run ends, it is written to the session folder (Arbora Settings → Sessions), in a subfolder
// "arbora-debug": timing_run-<n>_<kind>_<date>.csv (every line of the run) and timing_compare.csv (one row
// per saved run, rewritten each time). Arbora only lists .arbora files, so the subfolder doesn't show in the
// session list. arboraTiming.write() writes all saved runs again.

const STORAGE_KEY = 'arboraTiming';
const SETTINGS_KEY = 'arboraTimingSettings';
const MAX_RUNS = 25;
const MAX_LINES = 20000;
const RUN_MAX_MS = 15 * 60 * 1000;
const SAVE_EVERY_MS = 15000;

let browserApi = null;
let runs = null;
let current = null;
let nextId = 1;
let label = '';
let verbosity = 'all';
let saveTimer = null;
let writer = null; // async (files: [name, text][]) → writes into <session folder>\arbora-debug
const placeholderCreated = new Map(); // tab ID → ms when its placeholder was created
const opening = new Map(); // tab ID → ms when the user opened a pending tab
const activated = new Map(); // tab ID → ms when any tab became active during a run (its page not yet recorded)
// v0.2: per-second load of the worker while a run is going (queue length, changes, saves, publishes).
let second = {};
let secondTimer = null;
let queueProbe = () => undefined;
// v0.2: errors and warnings from the worker and the panels, kept also outside runs (last MAX_ERRORS).
const ERRORS_KEY = 'arboraTimingErrors';
const MAX_ERRORS = 300;
let errors = null;

const now = () => performance.now();
const round = (ms) => Math.round(ms * 10) / 10;
const isPending = (url) => typeof url === 'string' && url.startsWith('chrome-extension:') && url.includes('pending=1');

function print(line) {
  if (verbosity === 'off' || (line.tab && verbosity !== 'all')) return;
  const { t, step, tab, ...info } = line;
  const details = Object.keys(info).length ? '  ' + JSON.stringify(info) : '';
  console.log(`[Arbora timing #${current?.id ?? '-'} ${current?.kind ?? ''}] +${t.toFixed(1)} ms  ${step}${details}`);
}

async function load() {
  if (runs) return runs;
  runs = [];
  try {
    const stored = await browserApi?.storage?.local?.get([STORAGE_KEY, SETTINGS_KEY]);
    runs = stored?.[STORAGE_KEY] ?? [];
    ({ label = '', verbosity = 'all' } = stored?.[SETTINGS_KEY] ?? {});
    nextId = Math.max(0, ...runs.map(({ id }) => id)) + 1;
  } catch { /* storage unavailable (tests): keep runs in memory */ }
  return runs;
}

function save() {
  clearTimeout(saveTimer);
  saveTimer = null;
  if (!runs) return;
  const kept = runs.slice(-MAX_RUNS);
  runs.length = 0;
  runs.push(...kept);
  void browserApi?.storage?.local?.set({ [STORAGE_KEY]: kept })?.catch?.(() => {});
}

function saveSoon() {
  if (!saveTimer) saveTimer = setTimeout(save, SAVE_EVERY_MS);
}

function saveSettings() {
  void browserApi?.storage?.local?.set({ [SETTINGS_KEY]: { label, verbosity } })?.catch?.(() => {});
}

export const timing = {
  // Called once with the browser API (normal windows only). Watches page commits and activations, so the
  // log has the moment each placeholder and each opened page is recorded.
  attach(browser) {
    if (browserApi) return;
    browserApi = browser;
    void load();
    browser.webNavigation?.onCommitted?.addListener(({ tabId, frameId, url }) => {
      if (!current || frameId !== 0) return;
      if (isPending(url)) {
        const created = placeholderCreated.get(tabId);
        timing.mark('placeholder recorded', { tab: true, tabId, ...(created !== undefined && { afterCreateMs: round(now() - created) }) });
      } else if (opening.has(tabId)) {
        const at = opening.get(tabId);
        opening.delete(tabId);
        timing.mark('opened pending tab: page recorded', { tab: true, tabId, afterClickMs: round(now() - at) });
      } else if (activated.has(tabId)) {
        const at = activated.get(tabId);
        activated.delete(tabId);
        timing.mark('activated tab: page recorded', { tabId, afterActivatedMs: round(now() - at) });
      }
    });
    browser.tabs?.onActivated?.addListener(({ tabId }) => {
      if (!current) return;
      const at = now();
      void browser.tabs.get(tabId).then((tab) => {
        if (isPending(tab?.url || tab?.pendingUrl)) {
          opening.set(tabId, at);
          timing.mark('user opened a pending tab', { tab: true, tabId, discarded: Boolean(tab.discarded) });
          return;
        }
        // v0.2: any other tab that becomes active (a hibernated tab reloads its page).
        activated.set(tabId, at);
        timing.mark('tab activated', { tabId, discarded: Boolean(tab?.discarded), status: tab?.status, host: URL.canParse(tab?.url) ? new URL(tab.url).host : '' });
      }).catch(() => {});
    });
    // The panel sends the moment the user confirmed Replace, and when it has drawn the Trees.
    browser.runtime?.onMessage?.addListener((message) => {
      if (message?.type === 'arbora-timing-start') timing.start(message.kind, message.info, message.clickedAt);
      else if (message?.type === 'arbora-timing-mark') timing.mark(message.step, message.info, message.wall);
      else if (message?.type === 'arbora-timing-error') timing.error(message.source ?? 'panel', message.message, message.wall);
    });
    browser.tabs?.onReplaced?.addListener((added, removed) => {
      if (placeholderCreated.has(removed)) placeholderCreated.set(added, placeholderCreated.get(removed));
      if (opening.has(removed)) opening.set(added, opening.get(removed));
    });
    const host = typeof globalThis !== 'undefined' ? globalThis : null;
    if (host && !host.arboraTiming) host.arboraTiming = consoleApi;
    // v0.2: the worker's own errors and warnings (the console isn't kept after a restart).
    if (host?.ServiceWorkerGlobalScope && host instanceof host.ServiceWorkerGlobalScope && !host.arboraTimingErrors) {
      host.arboraTimingErrors = true;
      const text = (args) => args.map((arg) => (arg instanceof Error ? `${arg.message}\n${arg.stack ?? ''}` : typeof arg === 'string' ? arg : JSON.stringify(arg))).join(' ');
      for (const level of ['error', 'warn']) {
        const original = console[level].bind(console);
        console[level] = (...args) => {
          original(...args);
          try { timing.error(`worker ${level}`, text(args)); } catch { /* never break logging */ }
        };
      }
      host.addEventListener('error', (event) => timing.error('worker error', `${event.message} (${event.filename}:${event.lineno})`));
      host.addEventListener('unhandledrejection', (event) => timing.error('worker error', event.reason?.stack ?? String(event.reason)));
    }
  },

  // Start a run. `startedWallMs` (Date.now() of the user's click) puts the start at the click.
  start(kind, info = {}, startedWallMs) {
    if (current) timing.end('a new run started');
    const offset = startedWallMs ? Math.max(0, Date.now() - startedWallMs) : 0;
    current = { id: nextId++, kind, label, startedAt: new Date(Date.now() - offset).toISOString(), t0: now() - offset,
      wallStart: Date.now() - offset, lines: [], counters: {} };
    placeholderCreated.clear();
    opening.clear();
    activated.clear();
    second = {};
    clearInterval(secondTimer);
    secondTimer = setInterval(sampleSecond, 1000);
    void load().then((list) => { if (current && !list.includes(current)) list.push(current); saveSoon(); });
    timing.mark(`${kind}: start`, { ...info, ...(label && { label }), ...(offset && { clickToWorkerMs: offset }) });
    return current.id;
  },

  // Is a run going (and of this kind)?
  active(kind) {
    if (current && now() - current.t0 > RUN_MAX_MS) timing.end('15-minute limit');
    return Boolean(current && (!kind || current.kind === kind));
  },

  // Milliseconds since the run started (for callers that time their own spans).
  elapsed() {
    return current ? now() - current.t0 : 0;
  },

  // `wall` (Date.now() in a panel) places a line sent from a panel on the run's own clock.
  mark(step, info = {}, wall) {
    if (!current) return;
    const t = wall === undefined ? now() - current.t0 : wall - current.wallStart;
    const line = { t: round(t), step, ...info };
    if (current.lines.length < MAX_LINES) current.lines.push(line);
    print(line);
    saveSoon();
  },

  // Remember when a placeholder tab was created, to time when Vivaldi records it.
  placeholderCreated(tabId) {
    if (current) placeholderCreated.set(tabId, now());
  },

  count(name, by = 1) {
    if (current) current.counters[name] = (current.counters[name] ?? 0) + by;
  },

  end(reason = 'done', info = {}) {
    if (!current) return;
    timing.mark(`${current.kind}: end (${reason})`, info);
    current.summary = summarize(current);
    const ended = current;
    current = null;
    clearInterval(secondTimer);
    secondTimer = null;
    placeholderCreated.clear();
    opening.clear();
    activated.clear();
    if (verbosity !== 'off') printSummary(ended);
    save();
    void writeRuns([ended]);
  },

  // v0.2: add to this second's load figures (summed), or keep the largest value (`max`).
  add(name, value = 1) {
    if (current) second[name] = (second[name] ?? 0) + value;
  },
  max(name, value) {
    if (current) second[name] = Math.max(second[name] ?? 0, value);
  },
  // v0.2: how many operations wait in reciprocity's queue (sampled each second).
  setQueueProbe(probe) {
    queueProbe = probe;
  },

  // v0.2: an error or warning from the worker or a panel. Kept in its own list (also outside runs) and
  // added to the run as an "error" line.
  error(source, message, wall) {
    const entry = { at: new Date(wall ?? Date.now()).toISOString(), source, message: String(message).slice(0, 2000) };
    void loadErrors().then((list) => {
      list.push(entry);
      if (list.length > MAX_ERRORS) list.splice(0, list.length - MAX_ERRORS);
      void browserApi?.storage?.local?.set({ [ERRORS_KEY]: list })?.catch?.(() => {});
    });
    timing.mark(`error (${source})`, { message: entry.message.slice(0, 500) }, wall);
  },

  // The service worker gives the function that writes files into the session folder.
  setWriter(write) {
    writer = write;
  },
};

function sampleSecond() {
  if (!current) return;
  const queue = queueProbe();
  const figures = { ...(queue !== undefined && { queue }), ...Object.fromEntries(Object.entries(second).map(([key, value]) => [key, round(value)])) };
  second = {};
  timing.mark('worker: last second', figures);
}

async function loadErrors() {
  if (errors) return errors;
  errors = [];
  try {
    errors = (await browserApi?.storage?.local?.get(ERRORS_KEY))?.[ERRORS_KEY] ?? [];
  } catch { /* storage unavailable (tests) */ }
  return errors;
}

function errorsCsv(list) {
  const cell = (value) => (/[",\n]/.test(String(value)) ? `"${String(value).replaceAll('"', '""')}"` : String(value));
  return ['at,source,message', ...list.map(({ at, source, message }) => [at, source, message].map(cell).join(','))].join('\n');
}

function stats(values) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const pick = (p) => sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))];
  return {
    count: values.length,
    min: round(sorted[0]), median: round(pick(0.5)), p90: round(pick(0.9)), max: round(sorted.at(-1)),
    avg: round(values.reduce((sum, value) => sum + value, 0) / values.length),
  };
}

function summarize(run) {
  const first = (step) => run.lines.find((line) => line.step === step)?.t ?? null;
  const last = (step) => run.lines.findLast((line) => line.step === step)?.t ?? null;
  const field = (step, name) => run.lines.filter((line) => line.step === step && typeof line[name] === 'number').map((line) => line[name]);
  const lines = (step) => run.lines.filter((line) => line.step === step).length;
  const kind = run.kind;
  return {
    milestones: {
      requestReceived: first('replace: request received'),
      sessionRead: first('replace: session file read'),
      autoSaveDone: first('replace: auto-save done'),
      replaceStarted: first('replace: started (queue reached)'),
      matched: first('replace: matched open tabs'),
      closeDone: first('replace: closing done'),
      windowsCreated: last('replace: window created'),
      tabsCreated: first('replace: all tabs created'),
      treesShown: first('replace: Trees shown (rows bound, state saved)') ?? first('synced: Trees shown') ?? first('startup: Trees matched'),
      panelDrawn: run.lines.findLast((line) => line.step === 'panel: Trees drawn')?.t ?? null,
      panelStarted: first('panel: page started'),
      panelConnected: first('worker: panel connected'),
      panelFirstData: first('panel: first Trees data received'),
      panelFirstDrawn: first('panel: Trees drawn'),
      firstClick: first('panel: click on a tab row'),
      firstClickRunning: first('worker: activate running'),
      firstTabActivated: first('tab activated') ?? first('user opened a pending tab'),
      returned: first(`${kind}: returned`),
      lastPlaceholderRecorded: last('placeholder recorded'),
      registrationStart: first('loading: start'),
      registrationEnd: last('loading: done'),
      runEnd: run.lines.at(-1)?.t ?? null,
    },
    tabs: {
      placeholdersCreated: lines('tab created (placeholder)'),
      loadedCreated: lines('tab created (loaded)'),
      sentBack: lines('kept tab sent back (placeholder)') + lines('kept tab sent back (loaded)'),
      registered: lines('loading: hibernated'),
      timedOut: lines('loading: no answer → back to pending'),
      leftLoaded: lines('loading: left loaded'),
      openedByUser: lines('user opened a pending tab'),
    },
    ms: {
      tabCreate: stats(field('tab created (placeholder)', 'ms').concat(field('tab created (loaded)', 'ms'))),
      placeholderRecorded: stats(field('placeholder recorded', 'afterCreateMs')),
      pageLoadToRecorded: stats(field('loading: page recorded', 'loadMs')),
      hibernate: stats(field('loading: hibernated', 'discardMs')),
      perTabTotal: stats(field('loading: hibernated', 'totalMs')),
      clickToPage: stats(field('opened pending tab: page recorded', 'afterClickMs')),
    },
    peakLoading: Math.max(0, ...field('loading: tab start', 'inFlight')),
    rhythmTargets: [...new Set(field('loading: rhythm', 'target'))],
    counters: run.counters,
  };
}

function printSummary(run) {
  const s = run.summary ?? summarize(run);
  console.log(`[Arbora timing #${run.id} ${run.kind}] summary${run.label ? ` (${run.label})` : ''}`);
  console.table(s.milestones);
  console.table(s.tabs);
  console.table(Object.fromEntries(Object.entries(s.ms).filter(([, value]) => value)));
  console.log('peak pages loading at once:', s.peakLoading, ' rhythm targets used:', s.rhythmTargets.join(', '));
}

function fileName(run) {
  const stamp = run.startedAt.slice(0, 19).replace('T', '_').replaceAll(':', '-');
  const name = run.label ? '_' + run.label.replace(/[^\w.-]+/g, '-').slice(0, 40) : '';
  return `timing_run-${run.id}_${run.kind}${name}_${stamp}.csv`;
}

function compareCsv() {
  const rows = compareRows();
  if (!rows.length) return '';
  const columns = Object.keys(rows[0]);
  const cell = (value) => (value === undefined || value === null ? '' : /[",\n]/.test(String(value)) ? `"${String(value).replaceAll('"', '""')}"` : String(value));
  return [columns.join(','), ...rows.map((row) => columns.map((column) => cell(row[column])).join(','))].join('\n');
}

async function writeRuns(list) {
  if (!writer || !list.length) return 'No session folder writer.';
  try {
    await load();
    const errorList = await loadErrors();
    await writer([...list.map((run) => [fileName(run), toCsv([run])]), ['timing_compare.csv', compareCsv()],
      ['arbora-errors.csv', errorsCsv(errorList)]]);
    return `Written to the session folder, subfolder arbora-debug (${list.length} run(s) + timing_compare.csv).`;
  } catch (error) {
    console.warn('[Arbora timing] could not write to the session folder:', error?.message ?? error);
    return `Could not write: ${error?.message ?? error}`;
  }
}

function compareRows() {
  return (runs ?? []).map((run) => {
    const s = run.summary ?? summarize(run);
    return {
      run: run.id, kind: run.kind, label: run.label, started: run.startedAt,
      'tabs created': s.tabs.placeholdersCreated + s.tabs.loadedCreated, 'kept tabs sent back': s.tabs.sentBack,
      'request ms': s.milestones.requestReceived, 'file read ms': s.milestones.sessionRead, 'auto-save done ms': s.milestones.autoSaveDone,
      'replace started ms': s.milestones.replaceStarted, 'matched ms': s.milestones.matched, 'closing done ms': s.milestones.closeDone,
      'windows created ms': s.milestones.windowsCreated, 'tabs created ms': s.milestones.tabsCreated,
      'Trees shown ms': s.milestones.treesShown, 'returned ms': s.milestones.returned,
      'panel started ms': s.milestones.panelStarted, 'panel connected ms': s.milestones.panelConnected,
      'panel first data ms': s.milestones.panelFirstData, 'panel first drawn ms': s.milestones.panelFirstDrawn,
      'panel last drawn ms': s.milestones.panelDrawn, 'first click ms': s.milestones.firstClick,
      'first click running ms': s.milestones.firstClickRunning, 'first tab activated ms': s.milestones.firstTabActivated,
      'last placeholder recorded ms': s.milestones.lastPlaceholderRecorded,
      'loading start ms': s.milestones.registrationStart, 'loading done ms': s.milestones.registrationEnd,
      registered: s.tabs.registered, 'no answer': s.tabs.timedOut, 'left loaded': s.tabs.leftLoaded, 'opened by user': s.tabs.openedByUser,
      'peak loading': s.peakLoading,
      'create avg ms': s.ms.tabCreate?.avg, 'create p90 ms': s.ms.tabCreate?.p90,
      'placeholder recorded avg ms': s.ms.placeholderRecorded?.avg,
      'page avg ms': s.ms.pageLoadToRecorded?.avg, 'page p90 ms': s.ms.pageLoadToRecorded?.p90,
      'hibernate avg ms': s.ms.hibernate?.avg, 'per tab avg ms': s.ms.perTabTotal?.avg, 'click to page avg ms': s.ms.clickToPage?.avg,
    };
  });
}

function pickRun(n) {
  const list = runs ?? [];
  if (n === undefined) return current ?? list.at(-1);
  return list.find(({ id }) => id === n) ?? (current?.id === n ? current : undefined);
}

function toCsv(list) {
  const keys = new Set(['run', 'kind', 'label', 't', 'step']);
  for (const run of list) for (const line of run.lines) for (const key of Object.keys(line)) keys.add(key);
  const columns = [...keys];
  const cell = (value) => {
    if (value === undefined || value === null) return '';
    const text = typeof value === 'object' ? JSON.stringify(value) : String(value);
    return /[",\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
  };
  const rows = [columns.join(',')];
  for (const run of list) {
    for (const line of run.lines) rows.push(columns.map((column) => cell({ run: run.id, kind: run.kind, label: run.label, ...line }[column])).join(','));
  }
  return rows.join('\n');
}

const consoleApi = {
  label(text = '') { label = String(text); saveSettings(); return `Next runs labelled "${label}".`; },
  verbose(level = 'all') {
    if (!['all', 'steps', 'off'].includes(level)) return "Use 'all', 'steps' or 'off'.";
    verbosity = level; saveSettings(); return `Timing log: ${level}.`;
  },
  runs() { return (runs ?? []).map(({ id, kind, label: name, startedAt, lines }) => ({ id, kind, label: name, startedAt, lines: lines.length })); },
  summary(n) { const run = pickRun(n); if (!run) return 'No run yet.'; printSummary(run); return run.summary ?? summarize(run); },
  compare() {
    const table = compareRows();
    console.table(table);
    return table;
  },
  write() { return writeRuns(runs ?? []); },
  csv(n) { const list = n === 'all' ? (runs ?? []) : [pickRun(n)].filter(Boolean); return toCsv(list); },
  json() { return JSON.stringify(runs ?? [], null, 1); },
  clear() { if (runs) runs.length = 0; save(); return 'Timing runs cleared.'; },
  async errors() { const list = await loadErrors(); console.table(list.slice(-50)); return list.length; },
  end() { timing.end('ended from the console'); return 'Run ended.'; },
};
