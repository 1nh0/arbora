import { activateTab, createTab, deactivateTab, createWindow } from '../shared/live-model.js';

function tabLocations(trees) {
  const locations = [];
  function visit(children) {
    for (const node of children) {
      if (node.kind === 'tab') locations.push({ node, children });
      else visit(node.children);
    }
  }
  visit(trees);
  return locations;
}

// When all saved tabs in a window return, reuse its layout. Partial restoration
// and recovery of unbound windows belong to restart matching (RS).
export function bindRestoredWindow(windows, tabs, claimed) {
  for (const win of windows) {
    if (claimed.has(win.id)) continue;
    const locations = tabLocations(win.trees);
    if (!locations.length) continue;
    const remaining = tabs.slice();
    const matches = {};
    for (const { node } of locations) {
      const index = remaining.findIndex((tab) => (tab.url ?? tab.pendingUrl ?? '') === node.url);
      if (index < 0) break;
      matches[remaining.splice(index, 1)[0].id] = node.id;
    }
    if (Object.keys(matches).length === locations.length) return { window: win.id, tabs: matches };
  }
}

export function reconcileBrowserTrees(state, browserWindows, previous, restoring = false) {
  // Keep unbound saved windows for restart recovery. Only bound windows are
  // shown in the live panel, and the browser IDs live in session storage.
  const bindings = {};
  const hibernated = {};
  const claimed = new Set(Object.values(previous).map((binding) => binding.window));
  const browserTabs = new Map();

  for (const browser of browserWindows) {
    if (browser.incognito || browser.type !== 'normal') continue;
    const tabs = (browser.tabs ?? []).filter((tab) => !tab.incognito).sort((a, b) => a.index - b.index);
    let binding = previous[browser.id];
    if (!binding && restoring) binding = bindRestoredWindow(state.windows, tabs, claimed);
    let win = state.windows.find(({ id }) => id === binding?.window);
    if (!win) {
      win = createWindow();
      state.windows.push(win);
      binding = undefined;
    }

    const live = { window: win.id, tabs: {} };
    claimed.add(win.id);
    bindings[browser.id] = live;
    const locations = tabLocations(win.trees);
    const byId = new Map(locations.map((location) => [location.node.id, location]));
    let active = null;
    for (const tab of tabs) {
      const url = tab.url ?? tab.pendingUrl ?? '';
      const title = tab.title ?? '';
      let node = byId.get(binding?.tabs[tab.id])?.node;
      if (!node) {
        node = createTab({ url, title, active: tab.active, lastAccessed: tab.lastAccessed });
        win.trees[0].children.push(node);
      }
      node.url = url;
      node.title = title;
      live.tabs[tab.id] = node.id;
      browserTabs.set(node.id, tab.id);
      if (tab.discarded) hibernated[node.id] = true;
      if (tab.active) active = node.id;
    }
    for (const { node, children } of locations) {
      if (!browserTabs.has(node.id)) children.splice(children.indexOf(node), 1);
    }
    if (active && active !== win.active) activateTab(win, active);
    else if (!active) deactivateTab(win);
    else win.active = active;
  }
  return { bindings, hibernated, browserTabs };
}
