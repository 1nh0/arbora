const panelSnapshot = Symbol('panel snapshot');

// Vivaldi panel WebContents are not native tab-strip entries.
export function isPanelTab(tab) {
  if (tab.index < 0 || tab[panelSnapshot]) return true;
  // Legacy Vivaldi fallback. Windows 8.3 can omit vivExtData entirely.
  if (!tab.vivExtData) return false;
  try {
    const { panelId } = JSON.parse(tab.vivExtData) ?? {};
    return typeof panelId === 'string' && panelId.length > 0;
  } catch {
    return false;
  }
}

// Query first so a tab closed between reads is absent from the populated snapshot.
// Confirm discrepancies per window to allow tabs created between the two reads.
// Preserve panel IDs for worker wake-up cleanup without changing browser objects.
export async function readNativeWindows(browser) {
  const options = { populate: true, windowTypes: ['normal'] };
  let listed;
  try {
    listed = new Map((await browser.tabs.query({})).map(tab => [tab.id, tab]));
  } catch {
    return browser.windows.getAll(options);
  }
  const windows = await browser.windows.getAll(options);
  return Promise.all(windows.map(async window => {
    if (!window.tabs) return window;
    let confirmed;
    if (window.tabs.some(tab => !isPanelTab(tab) && !listed.has(tab.id))) {
      try {
        const tabs = await browser.tabs.query({ windowId: window.id });
        confirmed = new Map(tabs.map(tab => [tab.id, tab]));
      } catch {
        // A failed lookup must never discard a real tab.
      }
    }
    return { ...window, tabs: window.tabs.map(tab => {
      const candidate = listed.get(tab.id) ?? confirmed?.get(tab.id);
      const panel = candidate ? isPanelTab(candidate) : Boolean(confirmed);
      return panel ? { ...tab, [panelSnapshot]: true } : tab;
    }) };
  }));
}
