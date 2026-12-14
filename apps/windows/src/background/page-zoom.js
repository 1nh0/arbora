'use strict';

const settingsPath = '/src/settings/settings.html';

// --D-- LT16: confirm 100% zoom in Vivaldi while Settings and the side panel stay open.
export function createPageZoom(chromeApi) {
  const settingsTabs = new Set();
  const panelTabs = new Map();
  const zoomResets = new Map();
  const settingsUrl = `chrome-extension://${chromeApi.runtime.id}${settingsPath}`;
  const panelUrl = `chrome-extension://${chromeApi.runtime.id}/src/panel/panel.html`;
  const isSettingsUrl = (url) => typeof url === 'string' && url.split(/[?#]/, 1)[0] === settingsUrl;
  const isSettingsTab = (tab) => typeof tab?.id === 'number' && isSettingsUrl(tab.url);
  const isPanelUrl = (url) => typeof url === 'string' && url.split(/[?#]/, 1)[0] === panelUrl;
  const tracksZoom = (tabId) => settingsTabs.has(tabId) || panelTabs.has(tabId);

  async function resetZoom(tabId) {
    // Serialize changes to each tab. Queued events read the current factor after earlier writes.
    const previous = zoomResets.get(tabId);
    const reset = (async () => {
      if (previous) await previous;
      if (!tracksZoom(tabId) || await chromeApi.tabs.getZoom(tabId) === 1) return;
      if (panelTabs.has(tabId)) {
        // Isolate the panel's zoom before resetting it so sibling extension pages keep theirs.
        const { mode, scope } = await chromeApi.tabs.getZoomSettings(tabId);
        if ((mode !== 'automatic' || scope !== 'per-tab') && panelTabs.has(tabId)) {
          await chromeApi.tabs.setZoomSettings(tabId, { mode: 'automatic', scope: 'per-tab' });
          if (await chromeApi.tabs.getZoom(tabId) === 1) return;
        }
      }
      if (tracksZoom(tabId)) await chromeApi.tabs.setZoom(tabId, 1);
    })().catch(() => {
      // The tab may have closed or the zoom API may be unavailable.
    });
    zoomResets.set(tabId, reset);
    await reset;
    if (zoomResets.get(tabId) === reset) zoomResets.delete(tabId);
  }

  async function inspect(tabId) {
    if (typeof tabId !== 'number' || !chromeApi.tabs?.get) return;
    try {
      const tab = await chromeApi.tabs.get(tabId);
      if (!isSettingsTab(tab)) {
        settingsTabs.delete(tabId);
        return;
      }
      settingsTabs.add(tabId);
    } catch {
      // The tab may have gone away before it could be inspected.
    }
  }

  try {
    chromeApi.runtime.onConnect?.addListener((port) => {
      if (port.name !== 'tree-panel' || port.sender?.id !== chromeApi.runtime.id || !isPanelUrl(port.sender.url)) return;
      // Vivaldi's panel can report its own tab ID even when it is not in the tab strip.
      let registeredTabId;
      port.onMessage.addListener(({ action }) => {
        const tabId = action?.panelTabId;
        if (registeredTabId !== undefined || action?.type !== 'connect' || !Number.isInteger(tabId) || tabId < 0) return;
        registeredTabId = tabId;
        panelTabs.set(tabId, port);
        void resetZoom(tabId);
      });
      port.onDisconnect.addListener(() => {
        if (panelTabs.get(registeredTabId) === port) panelTabs.delete(registeredTabId);
      });
    });
    chromeApi.tabs?.onCreated?.addListener((tab) => { void inspect(tab?.id); });
    chromeApi.tabs?.onUpdated?.addListener((tabId, changeInfo, tab) => {
      if (changeInfo.url && !isSettingsUrl(changeInfo.url)) settingsTabs.delete(tabId);
      if (changeInfo.url && !isPanelUrl(changeInfo.url)) panelTabs.delete(tabId);
      if (changeInfo.status !== 'loading' && changeInfo.status !== 'complete' && !changeInfo.url) return;
      if (isSettingsTab(tab) || isSettingsUrl(changeInfo.url)) {
        void inspect(tabId);
      }
    });
    chromeApi.tabs?.onRemoved?.addListener((tabId) => {
      settingsTabs.delete(tabId);
      panelTabs.delete(tabId);
    });
    chromeApi.tabs?.onZoomChange?.addListener(({ tabId, newZoomFactor }) => {
      if (newZoomFactor !== 1 && tracksZoom(tabId)) return resetZoom(tabId);
    });
    chromeApi.tabs?.query?.({}).then((tabs) => {
      for (const tab of tabs ?? []) if (isSettingsTab(tab)) void inspect(tab.id);
    }).catch(() => {});
  } catch {
    // Missing or unavailable APIs must not prevent the service worker from starting.
  }

  return { inspect };
}
