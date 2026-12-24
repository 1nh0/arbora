import { saveAppearance, watchAppearance } from '../shared/appearance.js';
import { requestLiveState, watchLiveState } from '../shared/live-client.js';
import { ensure100PercentZoom } from '../shared/page-zoom.js';
import {
  applyLookPreferences, paletteDefaults, resetPalette, rowColours, savePreference, watchPreferences,
} from '../shared/settings-preferences.js';
import { confirmAction } from '../panel/feedback.js';
import { setupTreeAppearance } from './tree-appearance.js';
import { mountSessionSettings } from './session-settings.js';
import { mountStackImport } from './stack-import-settings.js';
import { mountVivaldiSessionImport } from './vivaldi-session-settings.js';
import { mountSyncFolderSettings } from './sync-folder-settings.js';
import { readRestoreMode, restoreModeKey } from '../shared/debug-settings.js';

async function setSettingsZoom() {
  try {
    const tab = await chrome.tabs?.getCurrent?.();
    // Chromium resets scope on reload. Rewriting it at 100% disrupts rendering in background tabs.
    const reloading = performance.getEntriesByType('navigation')[0]?.type === 'reload';
    await ensure100PercentZoom(chrome.tabs, tab?.id, { requirePerTab: !reloading });
  } catch {
    // The tabs API may be unavailable or the page may be closing.
  }
}

void setSettingsZoom();

const form = document.querySelector('#appearance-form');
const { fontSize, theme, hoverClose, dividerStyle, dividerColor, dividerWidth, dividerLength, dividerAlign } = form.elements;
const output = form.querySelector('output');
const error = document.querySelector('#error');

function showError(text) {
  error.textContent = text;
  error.hidden = !text;
}

async function save(change) {
  showError('');
  try {
    await change();
  } catch {
    showError("Arbora couldn't save the change.");
  }
}

function setupAppearance() {
  watchAppearance((values) => {
    fontSize.value = values.fontSize;
    output.value = values.fontSize + ' px';
    theme.value = values.theme;
    hoverClose.checked = values.hoverClose;
    dividerStyle.value = values.dividerStyle;
    dividerColor.value = values.dividerColor;
    dividerWidth.value = values.dividerWidth;
    dividerLength.value = values.dividerLength;
    dividerAlign.value = values.dividerAlign;
  }).catch(() => showError("Arbora couldn't read Appearance settings."));

  form.addEventListener('submit', (event) => event.preventDefault());
  fontSize.addEventListener('input', () => {
    output.value = fontSize.value + ' px';
    document.documentElement.style.fontSize = fontSize.value + 'px';
  });
  form.addEventListener('change', ({ target }) => {
    if (!target.name || !target.reportValidity()) return;
    save(() => saveAppearance({ [target.name]: controlValue(target) }));
  });
}

function setupTabs() {
  const tabs = [...document.querySelectorAll('[role="tab"]:not(:disabled)')];
  function selectTab(selected) {
    for (const tab of tabs) {
      const active = tab === selected;
      tab.setAttribute('aria-selected', String(active));
      tab.tabIndex = active ? 0 : -1;
      document.getElementById(tab.getAttribute('aria-controls')).hidden = !active;
    }
    showError('');
    selected.dispatchEvent(new Event('settings-tab-selected'));
  }
  for (const [index, tab] of tabs.entries()) {
    tab.addEventListener('click', () => selectTab(tab));
    tab.addEventListener('keydown', (event) => {
      const target = {
        ArrowDown: (index + 1) % tabs.length, ArrowUp: (index + tabs.length - 1) % tabs.length,
        ArrowRight: (index + 1) % tabs.length, ArrowLeft: (index + tabs.length - 1) % tabs.length,
        Home: 0, End: tabs.length - 1,
      }[event.key];
      if (target === undefined) return;
      event.preventDefault();
      selectTab(tabs[target]);
      tabs[target].focus();
    });
  }
  function selectFromHash() {
    if (location.hash === '#sessions') selectTab(document.querySelector('#sessions-tab'));
    if (['#sync', '#sync-folder', '#sync-folder-unlock'].includes(location.hash)) {
      selectTab(document.querySelector('#sync-tab'));
    }
  }
  window.addEventListener('hashchange', selectFromHash);
  selectFromHash();
}

function controlValue(control) {
  if (control.type === 'checkbox') return control.checked;
  if (['number', 'range'].includes(control.type)) return control.valueAsNumber;
  // Native colour inputs edit RGB. Preserve the active background's current transparency.
  if (control.type === 'color') return control.value + (control.dataset.alpha ?? '');
  return control.value;
}

function setupPreferences() {
  const palettes = document.querySelector('#palettes');
  const themes = Object.keys(paletteDefaults);
  for (const mode of themes) {
    const heading = document.createElement('strong');
    heading.textContent = mode === 'light' ? 'Light' : 'Dark';
    palettes.append(heading);
  }
  for (const [name, text] of Object.entries(rowColours)) {
    for (const mode of themes) {
      const label = document.createElement('label');
      label.className = 'palette-colour';
      const input = document.createElement('input');
      input.type = 'color';
      input.dataset.preference = mode + '.' + name;
      input.setAttribute('aria-label', (mode === 'light' ? 'Light' : 'Dark') + ' ' + text.toLowerCase());
      label.append(input, text);
      palettes.append(label);
    }
  }
  document.querySelector('#reset-colours').addEventListener('click', () => save(resetPalette));

  const controls = new Map([...document.querySelectorAll('[data-preference]')]
    .map((control) => [control.dataset.preference, control]));
  const retention = document.querySelector('#retention');
  const retentionDays = document.querySelector('#retention-days');
  const daysControl = document.querySelector('#retention-days-control');

  retention.addEventListener('change', () => {
    daysControl.hidden = retention.value === 'forever';
    if (daysControl.hidden) save(() => savePreference('closedDays', null));
    else retentionDays.focus();
  });
  retentionDays.addEventListener('change', () => {
    if (retentionDays.reportValidity()) save(() => savePreference('closedDays', retentionDays.valueAsNumber));
  });

  for (const [key, control] of controls) {
    control.addEventListener('change', () => {
      if (control.reportValidity()) save(() => savePreference(key, controlValue(control)));
    });
  }

  return watchPreferences((values, keys) => {
    applyLookPreferences(document.documentElement, values);
    for (const key of keys) {
      const control = controls.get(key);
      if (!control) continue;
      if (control.type === 'checkbox') {
        control.checked = values[key];
      } else if (control.type === 'color') {
        control.value = values[key].slice(0, 7);
        control.dataset.alpha = values[key].slice(7);
      } else {
        control.value = values[key];
      }
    }
    if (keys.includes('closedDays')) {
      daysControl.hidden = values.closedDays === null;
      retention.value = daysControl.hidden ? 'forever' : 'days';
      retentionDays.value = values.closedDays ?? '';
    }
  });
}

function setupLiveControls() {
  const setTrees = setupTreeAppearance(showError);
  const fontDefault = document.querySelector('#tree-name-bold-default');
  const italicDefault = document.querySelector('#tree-name-italic-default');
  italicDefault.addEventListener('change', async () => {
    await save(() => requestLiveState('set-tree-name-default', {italic: italicDefault.checked}));
  });
  fontDefault.addEventListener('change', async () => {
    await save(() => requestLiveState('set-tree-name-default', {bold: fontDefault.checked}));
    await refresh();
  });
  const count = document.querySelector('#closed-count');
  const clear = document.querySelector('#clear-closed');
  let refreshVersion = 0;
  async function refresh() {
    const version = ++refreshVersion;
    try {
      const state = await requestLiveState('settings-state');
      if (version !== refreshVersion) return;
      setTrees(state.windows);
      fontDefault.checked = state.treeNameBoldDefault;
      fontDefault.disabled = false;
      italicDefault.checked = state.treeNameItalicDefault;
      italicDefault.disabled = false;
      count.value = state.closedCount + ' tracked closed tabs';
      clear.disabled = false;
    } catch {
      showError("Arbora couldn't read the Trees and Closed history.");
    }
  }
  watchLiveState(refresh);
  refresh();
  clear.addEventListener('click', async () => {
    const confirmed = await confirmAction({
      title: 'Delete all closed items?',
      text: "Every window's closed tabs, folders and windows will be deleted permanently. This can't be undone.",
      action: 'Delete All',
      destructive: true,
    });
    if (confirmed) await save(() => requestLiveState('clear-closed-history'));
  });
}

// Settings > Behaviour > Restore mode.
async function setupRestoreMode() {
  const form = document.querySelector('#restore-mode-form');
  const mode = await readRestoreMode();
  form.elements.restoreMode.value = mode;
  form.addEventListener('change', ({ target }) => {
    if (target.name !== 'restoreMode') return;
    save(() => chrome.storage.local.set({ [restoreModeKey]: target.value }));
  });
}

if ((await chrome.windows.getCurrent()).incognito) {
  document.querySelector('main').hidden = true;
} else {
  setupTabs();
  setupAppearance();
  setupPreferences().catch(() => showError("Arbora couldn't read Settings."));
  setupLiveControls();
  setupRestoreMode().catch(() => showError("Arbora couldn't read Restore mode."));
  mountSessionSettings(document.querySelector('#sessions'), showError)
    .then(({ refresh, configuration }) => {
      void mountStackImport(document.querySelector('#sessions'), showError);
      mountVivaldiSessionImport(document.querySelector('#sessions'), showError);
      return mountSyncFolderSettings(document.querySelector('#sync'), {
        showError, refreshSessions: refresh, sessionConfiguration: configuration,
      });
    })
    .catch(() => showError("Arbora couldn't read session settings."));
}

if (!(await chrome.windows.getCurrent()).incognito) {
const probeCheckbox=document.querySelector('#change4-probe');
chrome.storage.local.get('change4Probe').then(v=>{probeCheckbox.checked=!!v.change4Probe;});
probeCheckbox.onchange=()=>chrome.storage.local.set({change4Probe:probeCheckbox.checked});

const seriesKeys=['fixture','profile','lazy_load','pinned_load'];
async function setupSeries(){
  const initial=(await chrome.storage.local.get('change4Series')).change4Series??{};
  for(const field of seriesKeys){
    const control=document.querySelector('#change4-'+field);
    if(initial[field]!==undefined)control.value=initial[field];
    control.onchange=()=>chrome.storage.local.set({change4Series:Object.fromEntries(seriesKeys.map(k=>[k,document.querySelector('#change4-'+k).value]))});
  }
}
void setupSeries();
document.querySelector('#change4-export').onclick=async()=>{
  try{
    const summaries=(await chrome.storage.local.get('change4Comparisons')).change4Comparisons??{};
    const latest=Object.values(summaries).filter(s=>['bulk','demand'].includes(s.route_requested)).sort((a,b)=>b.started.localeCompare(a.started))[0]?.run_uuid;
    if(!latest)throw Error('No recorded experiment yet.');
    const {exportTimingRun}=await import('../background/experiment-timing.js');
    await exportTimingRun(latest);
    await chrome.storage.session.remove('change4ExportIssue');
    document.querySelector('#restore-export-status').textContent='Timing CSVs exported to arbora-debug.';
  }catch(e){showError(e.message);}
};

}
