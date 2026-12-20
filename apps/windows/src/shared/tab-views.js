import { effectiveLastActiveAt } from './live-model.js';
import { nodeMatches } from './search.js';

export const viewTitles = Object.freeze({
  unread: 'Unread Tabs',
  duplicate: 'Duplicate Tabs',
  inactive: 'Inactive Tabs',
  hibernated: 'Hibernated Tabs',
});

const day = 86_400_000;

// DU1 (Decision Log v49, AD5): two tabs are duplicates when they have the same address and the
// same page title. The address keeps its ?query and ignores only the #part and the host's case;
// URL serialization would also normalize the port, path and trailing slash, so it isn't used.
// The page title is the tab's own title, not a custom name.
export function duplicateAddress(url) {
  return String(url ?? '').split('#', 1)[0].replace(
    /^([a-z][a-z0-9+.-]*:\/\/(?:[^/]*@)?)(\[[^\]]+\]|[^/:]+)/i,
    (_, prefix, host) => prefix + host.toLowerCase(),
  );
}
export function duplicateKey(url, title) {
  const address = duplicateAddress(url);
  return address ? JSON.stringify([address, String(title ?? '')]) : '';
}

// VW1–VW8: compute membership across all open windows before applying the search.
// Each entry references the original tab, so views share its identity and actions.
export function collectTabViews(windows, {
  windowNames, windowCount = windows.length, tabDisplay = {}, inactiveDays, query, now = Date.now(),
}) {
  const unread = [];
  const inactive = [];
  const hibernated = [];
  const byAddress = new Map();
  let nextRefresh = Infinity;

  function visit(nodes, window, path, ancestors) {
    for (const node of nodes) {
      if (node.kind !== 'tab') {
        visit(node.children, window, [...path, node.name], [...ancestors, node]);
        continue;
      }
      const entry = { node, path, ancestors, activeId: window.active };
      const matches = !query || nodeMatches(node, query.words, query.options);
      const key = duplicateKey(node.url, node.title);
      if (key) {
        if (!byAddress.has(key)) byAddress.set(key, []);
        byAddress.get(key).push({ ...entry, matches });
      }
      if (!matches) continue;
      if (node.unread) unread.push(entry);
      // --D-- HI1/LT15: Vivaldi's discarded flag determines membership.
      if (tabDisplay[node.id]?.discarded) {
        hibernated.push(entry);
        continue;
      }
      if (node.id === window.active) continue;
      // --D-- IN2/LT14: use Arbora's tracked time, seeded with lastAccessed when absent.
      const lastActive = effectiveLastActiveAt(window, node, now);
      if (lastActive == null) continue;
      const elapsed = now - lastActive;
      const age = Math.floor(elapsed / day);
      if (elapsed > inactiveDays * day) {
        inactive.push({ ...entry, age, lastActive });
        nextRefresh = Math.min(nextRefresh, lastActive + (age + 1) * day);
      } else {
        nextRefresh = Math.min(nextRefresh, lastActive + inactiveDays * day + 1);
      }
    }
  }

  for (const window of windows) {
    const parent = { kind: 'window', id: window.id, name: windowNames?.get(window.id) };
    visit(window.trees, window, windowCount > 1 ? [parent.name] : [], windowCount > 1 ? [parent] : []);
  }
  const duplicate = [];
  for (const [key, entries] of byAddress) {
    if (entries.length < 2) continue;
    const rows = entries.filter(({ matches }) => matches);
    if (rows.length) duplicate.push({ key, first: entries[0].node, rows, ids: entries.map(({ node }) => node.id) });
  }
  unread.sort((a, b) => b.node.openedAt - a.node.openedAt);
  inactive.sort((a, b) => a.lastActive - b.lastActive);
  return { unread, duplicate, inactive, hibernated, nextRefresh };
}
