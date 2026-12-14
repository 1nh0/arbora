import { tabsInOrder } from './tree-operations.js';
import { demandIdentity, pageAddress } from '../shared/placeholder.js';

const BROWSER_START_PAGE = /^(?:(?:chrome|vivaldi):\/\/(?:newtab|new-tab-page|new-tab-page-third-party|startpage)|chrome:\/\/vivaldi-webui\/startpage)\/?(?:[?#].*)?$/;

// A pending tab (session change 2) counts as the saved page it stands for.
export const browserTabUrl = (tab) => pageAddress(tab.url || tab.pendingUrl || '');
export function browserTabsInOrder(window) {
  return (window.tabs ?? []).filter((tab) => Boolean(tab.incognito) === Boolean(window.incognito))
    .sort((a, b) => a.index - b.index);
}

function urls(tabs, urlOf) {
  const counts = new Map();
  for (const tab of tabs) {
    const url = urlOf(tab);
    // RS2 / EC4: a fresh startup tab cannot identify a saved window.
    if (!url || url === 'about:blank' || BROWSER_START_PAGE.test(url)) continue;
    counts.set(url, (counts.get(url) ?? 0) + 1);
  }
  return counts;
}

export function matchWindows(savedWindows, restoredWindows, bindings, { bindingsOnly = false } = {}) {
  const matches = new Map();
  const claimed = new Set();
  const saved = new Map(savedWindows.map((window) => [window.id, window]));
  // EC1: native bindings are meaningful only when supplied from this browser session.
  for (const { id } of restoredWindows) {
    const window = saved.get(bindings.get(id));
    if (!window || claimed.has(window)) continue;
    matches.set(id, window);
    claimed.add(window);
  }
  if (bindingsOnly) return matches;
  const hints = new Map();
  for (const restored of restoredWindows.filter(w => !matches.has(w.id))) {
    const ids = new Set(browserTabsInOrder(restored).map(t => demandIdentity(t.url || t.pendingUrl)?.win).filter(Boolean));
    if (ids.size !== 1) continue;
    const [id] = ids;
    if (saved.has(id) && !claimed.has(saved.get(id))) hints.set(id, [...(hints.get(id) ?? []), restored.id]);
  }
  for (const [id, targets] of hints) if (targets.length === 1) {
    matches.set(targets[0], saved.get(id));
    claimed.add(saved.get(id));
  }
  const candidates = [...saved.values()].filter((window) => !claimed.has(window)).map((window) => ({
    window, counts: urls(tabsInOrder(window.trees), (tab) => tab.url),
  }));
  const pairs = [];
  for (const restored of restoredWindows) {
    if (matches.has(restored.id)) continue;
    const counts = urls(browserTabsInOrder(restored), browserTabUrl);
    for (const { window, counts: savedCounts } of candidates) {
      let overlap = 0;
      for (const [url, count] of counts) overlap += Math.min(count, savedCounts.get(url) ?? 0);
      if (overlap) pairs.push({ restored, window, overlap });
    }
  }
  // RS2: award stronger matches first. Equal overlaps retain browser and saved window order.
  pairs.sort((a, b) => b.overlap - a.overlap);
  for (const { restored, window } of pairs) {
    if (matches.has(restored.id) || claimed.has(window)) continue;
    matches.set(restored.id, window);
    claimed.add(window);
  }
  return matches;
}

export function matchTabs(window, restored, bindings, { bindingsOnly = false } = {}) {
  const nodes = new Map([...tabsInOrder(window.trees)].map((node) => [node.id, node]));
  const saved = (window.browserOrder ?? []).map((id) => nodes.get(id));
  const completeOrder = saved.length === nodes.size;
  const indexed = new Set(saved);
  for (const node of nodes.values()) if (!indexed.has(node)) saved.push(node);

  const matches = new Map();
  const claimed = new Set();
  for (const tab of restored) {
    const node = nodes.get(bindings.get(tab.id)?.id);
    if (!node || claimed.has(node)) continue;
    matches.set(tab.id, node);
    claimed.add(node);
  }
  if (bindingsOnly) return matches;

  // RS3: consume each URL's saved tabs in browser order. Older states and session
  // files only have Tree order, so use it for any tab without a saved browser position.
  const hints = new Map();
  for (const tab of restored) {
    const token = demandIdentity(tab.url || tab.pendingUrl);
    const node = nodes.get(token?.row);
    if (token?.win === window.id && node && node.url === browserTabUrl(tab)) hints.set(node, [...(hints.get(node) ?? []), tab]);
  }
  for (const [node, list] of hints) if (list.length === 1 && !claimed.has(node) && !matches.has(list[0].id)) {
    matches.set(list[0].id, node);
    claimed.add(node);
  }
  const byUrl = new Map();
  for (const node of saved) {
    if (!node.url || claimed.has(node)) continue;
    if (!byUrl.has(node.url)) byUrl.set(node.url, []);
    byUrl.get(node.url).push(node);
  }
  for (const tab of restored) {
    if (matches.has(tab.id)) continue;
    const node = byUrl.get(browserTabUrl(tab))?.shift();
    if (node) {
      matches.set(tab.id, node);
      claimed.add(node);
    }
  }

  // --D-- RS3 / LT2: in a matched window, a single tab needs no neighbour.
  // Otherwise use the same URL-matched neighbours and strip edges in both orders.
  if (saved.length === 1 && restored.length === 1) {
    const [tab] = restored;
    if (!matches.has(tab.id)) matches.set(tab.id, saved[0]);
  } else if (completeOrder) {
    const positions = new Map(saved.map((node, index) => [node, index]));
    for (let index = 0; index < restored.length; index++) {
      const tab = restored[index];
      if (matches.has(tab.id) || !browserTabUrl(tab)) continue;
      const left = restored[index - 1];
      const right = restored[index + 1];
      const before = left && matches.get(left.id);
      const after = right && matches.get(right.id);
      if (left && (!before || before.url !== browserTabUrl(left))) continue;
      if (right && (!after || after.url !== browserTabUrl(right))) continue;
      const at = left ? positions.get(before) + 1 : 0;
      const next = right ? positions.get(after) : saved.length;
      const node = saved[at];
      if (at + 1 === next && !claimed.has(node)) {
        matches.set(tab.id, node);
        claimed.add(node);
      }
    }
  }
  return matches;
}
