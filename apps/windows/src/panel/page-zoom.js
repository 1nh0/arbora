'use strict';

import { ensure100PercentZoom } from '../shared/page-zoom.js';

// --D-- LT16: Vivaldi may not expose a side-panel tab ID or may reject zoom calls.
export async function setPanelZoom(chromeApi) {
  try {
    const tab = await chromeApi.tabs?.getCurrent?.();
    // Changing scope at 100% still updates rendering when Chromium hosts the panel in a tab.
    return ensure100PercentZoom(chromeApi.tabs, tab?.id, { requirePerTab: false });
  } catch {
    return false;
  }
}
