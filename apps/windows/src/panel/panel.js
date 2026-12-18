import { watchAppearance } from '../shared/appearance.js';
import { drawIcon } from './icons.js';
import { setupMessages } from './feedback.js';
import { renderTreeLayout } from './tree-layout.js';
import { watchLiveState } from '../shared/live-client.js';
import { applyLookPreferences, watchPreferences } from '../shared/settings-preferences.js';
import { watchTreeIcons } from '../shared/tree-icons.js';
import { connectTrees } from './tree-controller.js';
import { setupSearch } from './search-bar.js';
import { connectSessionFolder } from './session-folder-status.js';
import { connectSyncStatus } from './sync-status.js';
import { connectSessionPanel } from './session-panel.js';
import { connectSessionEditor } from './session-editor.js';
import { setPanelZoom } from './page-zoom.js';
import { recoveryMessage, recoveryNoticeKey, replacementNoticeKey } from '../shared/session-recovery.js';
import { startPanelTiming } from './timing-client.js';

// Debug timing log (measurement build): when this panel started, when it was busy, and its errors.
startPanelTiming();

void setPanelZoom(chrome);

document.querySelector('#version').textContent = 'v' + chrome.runtime.getManifest().version;
for (const element of document.querySelectorAll('[data-icon]')) drawIcon(element, element.dataset.icon);

const switcher = [...document.querySelectorAll('[data-view]')];
const treeOnly = document.querySelectorAll('[data-tree-only]');
const sessionOnly = document.querySelectorAll('[data-session-only]');
const trees = document.querySelector('#trees');
const sessions = document.querySelector('#sessions');
const scroll = document.querySelector('.panel-scroll');
let treeScroll = 0;
const ownWindow = await chrome.windows.getCurrent();
const { incognito } = ownWindow;
const showMessage = setupMessages(document.querySelector('.message-bar'));
const settingsButton = document.querySelector('#settings');
settingsButton.hidden = incognito;
document.querySelector('.view-switcher').hidden = incognito;

for (const button of switcher) {
  button.addEventListener('click', () => {
    if (incognito || button.getAttribute('aria-pressed') === 'true') return;
    const showingTrees = button.dataset.view === 'trees';
    if (!showingTrees) treeScroll = scroll.scrollTop;
    for (const option of switcher) option.setAttribute('aria-pressed', String(option === button));
    for (const control of treeOnly) control.hidden = !showingTrees;
    for (const control of sessionOnly) control.hidden = showingTrees;
    trees.hidden = !showingTrees;
    sessions.hidden = showingTrees;
    scroll.scrollTop = showingTrees ? treeScroll : 0;
  });
}

const search = setupSearch({
  input: document.querySelector('#search'),
  clear: document.querySelector('#clear-search'),
  optionsButton: document.querySelector('#search-options'),
  incognito,
});

// EC2: tell the user once when the tree was rebuilt from a session file.
async function showRecoveryNotice() {
  const values = await chrome.storage.local.get(recoveryNoticeKey);
  if (!values[recoveryNoticeKey]) return;
  await chrome.storage.local.remove(recoveryNoticeKey);
  showMessage(recoveryMessage(values[recoveryNoticeKey]));
}
async function showReplacementNotice() {
  const { [replacementNoticeKey]: message } = await chrome.storage.local.get(replacementNoticeKey);
  if (!message) return;
  await chrome.storage.local.remove(replacementNoticeKey);
  showMessage(message);
}
const sessionFolder = incognito ? undefined : Promise.resolve().then(() => {
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && changes[recoveryNoticeKey]?.newValue) void showRecoveryNotice().catch(() => {});
    if (area === 'local' && changes[replacementNoticeKey]?.newValue) void showReplacementNotice().catch(() => {});
  });
  void showRecoveryNotice().catch(() => {});
  void showReplacementNotice().catch(() => {});
  return connectSessionFolder({
    header: document.querySelector('header'),
    switcher: document.querySelector('[data-view="sessions"]'),
    showMessage,
    showSessions: (listed) => sessionPanel.showSessions(listed),
  });
}).catch(() => { showMessage("Arbora couldn't check the session folder."); });
settingsButton.addEventListener('click', async () => {
  try {
    if (incognito) return;
    await chrome.tabs.create({ url: chrome.runtime.getURL('src/settings/settings.html') });
  } catch {
    showMessage("Arbora couldn't open Settings.");
  }
});

renderTreeLayout(trees, { showClosed: !incognito });
const controller = connectTrees(
  trees, document.querySelector('#new-tree'), showMessage, search, document.querySelector('#jump-active'),
  document.querySelector('#restoring'), (...args) => args[0] === 'synced'
    ? sessionPanel.saveSyncedSession(args[1].document, args[1].scope, args[2])
    : sessionPanel.saveSession(...args), ownWindow,
);
const { refresh, requestSession, setInactiveDays, onEditLock, onEditClaimLost, claimEdit, choosePlace } = controller;
if (!incognito) connectSyncStatus(document.querySelector('header'), controller, showMessage);
const refreshSessions = async () => (await sessionFolder)?.();
let sessionEditor;
const sessionPanel = incognito ? undefined : connectSessionPanel({
  showMessage, request: requestSession, refresh: refreshSessions,
  edit: (session, parent) => sessionEditor.open(session, parent),
});
if (sessionPanel) {
  // Session Management Layout ED1-ED13: the Edit view, and the one-edit-at-a-time lock (ED11) it shares.
  sessionEditor = connectSessionEditor({
    request: requestSession, claimEdit, showMessage, choosePlace,
    openSession: (session) => sessionPanel.openSession(session),
    onClose: () => void refreshSessions(),
  });
  onEditLock((lock) => sessionPanel.setEditLock(lock));
  onEditClaimLost((message) => sessionEditor.cancel(message));
}
watchAppearance().catch(() => showMessage("Arbora couldn't read Appearance settings."));
watchPreferences((values) => {
  applyLookPreferences(document.documentElement, values);
  search.setMode(values.searchMode);
  setInactiveDays(values.inactiveDays);
})
  .catch(() => showMessage("Arbora couldn't read Settings."));
// The service worker owns the live state and sends it over the Trees port; saved changes made elsewhere
// (Settings, other panels) and icon changes ask it to send the state again.
if (!incognito) {
  watchLiveState(refresh);
  watchTreeIcons(refresh);
}
