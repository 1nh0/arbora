// Debug timing log (measurement build, background/timing.js): the panel's side. Lines are sent to the worker
// with the panel's clock time (Date.now()), so they land in the right place of the run that is going; the
// worker drops them when no run is going. Errors and warnings are kept by the worker in any case.
function post(message) {
  try {
    void chrome.runtime.sendMessage(message)?.catch?.(() => {});
  } catch { /* the worker may be restarting */ }
}

export function panelMark(step, info = {}, wall = Date.now()) {
  post({ type: 'arbora-timing-mark', step, info, wall });
}

export const panelId = crypto.randomUUID();
let panelWindow;
export function panelLifecycle(step, reason, windowId, wall = Date.now()) {
  if (chrome.extension.inIncognitoContext) return;
  if (windowId !== undefined) panelWindow = windowId;
  post({type:'arbora-panel-lifecycle', step, reason, panelId, windowId:panelWindow,
    visibility:document.visibilityState, wall});
}

function panelError(source, message) {
  post({ type: 'arbora-timing-error', source, message: String(message).slice(0, 2000), wall: Date.now() });
}

// When the panel page started loading, a check every half second that records when the panel was too busy
// to respond (more than 150 ms late), and the panel's errors and warnings.
export function startPanelTiming() {
  panelLifecycle('panel-document-start', performance.getEntriesByType('navigation')[0]?.type ?? 'unknown',
    undefined, Math.round(performance.timeOrigin));
  panelLifecycle('panel-visibility', 'initial-observation');
  document.addEventListener('visibilitychange', () => panelLifecycle('panel-visibility', 'visibilitychange'));
  addEventListener('pageshow', event => panelLifecycle('panel-pageshow', event.persisted ? 'page-cache' : 'page-load'));
  addEventListener('pagehide', event => panelLifecycle('panel-pagehide', event.persisted ? 'page-cache' : 'document-leaving'));
  panelMark('panel: page started', { loadedForMs: Math.round(performance.now()) }, Math.round(performance.timeOrigin));
  const TICK = 500;
  let expected = performance.now() + TICK;
  setInterval(() => {
    const lag = performance.now() - expected;
    if (lag > 150) panelMark('panel: busy', { lagMs: Math.round(lag) }, Date.now() - Math.round(lag));
    expected = performance.now() + TICK;
  }, TICK);
  const text = (args) => args.map((arg) => (arg instanceof Error ? `${arg.message}\n${arg.stack ?? ''}` : typeof arg === 'string' ? arg : JSON.stringify(arg))).join(' ');
  for (const level of ['error', 'warn']) {
    const original = console[level].bind(console);
    console[level] = (...args) => {
      original(...args);
      try { panelError(`panel ${level}`, text(args)); } catch { /* never break logging */ }
    };
  }
  addEventListener('error', (event) => panelError('panel error', `${event.message} (${event.filename}:${event.lineno})`));
  addEventListener('unhandledrejection', (event) => panelError('panel error', event.reason?.stack ?? String(event.reason)));
}
