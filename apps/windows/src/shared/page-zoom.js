'use strict';

export async function ensure100PercentZoom(tabs, tabId, { requirePerTab = true } = {}) {
  if (typeof tabId !== 'number') return false;
  try {
    const settings = await tabs.getZoomSettings(tabId);
    let factor = await tabs.getZoom(tabId);
    if (!requirePerTab && factor === 1) return true;
    if (settings.mode !== 'automatic' || settings.scope !== 'per-tab') {
      await tabs.setZoomSettings(tabId, { mode: 'automatic', scope: 'per-tab' });
      // Changing scope can also change the effective zoom.
      factor = await tabs.getZoom(tabId);
    }
    if (factor !== 1) await tabs.setZoom(tabId, 1);
    return true;
  } catch {
    // A zoom API may be unavailable or the tab may have closed.
    return false;
  }
}
