import { demandIdentity } from '../shared/placeholder.js';
import { browserTabUrl } from './restart-matching.js';

// The persisted live model already contains the last saved placement. Take a detached
// inventory before reconciliation can move, remove, or create rows. Positions include
// all siblings, including folders. Paths also detect a parent folder moving as a unit.
export function placementInventory(model) {
  const rows = new Map();
  for (const window of model.windows) {
    function walk(nodes, parents) {
      nodes.forEach((node, index) => {
        const path = [...parents, [node.id, index]];
        if (node.kind === 'tab') {
          rows.set(node.id, {window: window.id, path: JSON.stringify(path), url: node.url});
        }
        if (node.children) walk(node.children, path);
      });
    }
    walk(window.trees, []);
  }
  return rows;
}

export function checkRestartPlacement(expected, model, nativeTabs, bindings, windowBindings) {
  const actual = placementInventory(model);
  const urls = new Map();
  for (const row of expected.values()) urls.set(row.url, (urls.get(row.url) ?? 0) + 1);
  const linked = new Map(), details = [];
  let confirmed = 0, ambiguous = 0, mismatches = 0;
  for (const tab of nativeTabs) {
    const row = bindings.get(tab.id)?.id;
    if (!row) {
      mismatches++;
      details.push({reason:'unbound-native-tab', nativeTab:tab.id});
      continue;
    }
    if (!linked.has(row)) linked.set(row, []);
    linked.get(row).push(tab);
  }
  for (const id of new Set([...expected.keys(), ...actual.keys(), ...linked.keys()])) {
    const before = expected.get(id), after = actual.get(id), tabs = linked.get(id) ?? [];
    const reasons = [];
    if (!before) reasons.push('unexpected-row');
    if (!after) reasons.push('missing-row');
    if (before && after && (before.window !== after.window || before.path !== after.path)) reasons.push('placement-changed');
    if (tabs.length !== 1) reasons.push(tabs.length ? 'multiple-bindings' : 'missing-binding');
    let uncertain = false, token;
    if (tabs.length === 1 && before) {
      const tab = tabs[0];
      if (windowBindings.get(tab.windowId) !== before.window) reasons.push('native-window-mismatch');
      token = demandIdentity(tab.url || tab.pendingUrl);
      const url = browserTabUrl(tab);
      if (token && token.row !== id) reasons.push('placeholder-row-mismatch');
      if (url !== before.url) reasons.push('address-changed');
      uncertain = !token && (!url || urls.get(url) > 1);
    }
    if (reasons.length) mismatches++;
    else if (uncertain) ambiguous++;
    else { confirmed++; continue; }
    details.push({savedRow:id, reason:reasons.join(',') || 'ambiguous-address',
      nativeTabs:tabs.map(t => t.id), placeholderRow:token?.row,
      savedWindow:before?.window, actualWindow:after?.window, savedPath:before?.path, actualPath:after?.path});
  }
  return {summary:{placementStatus:mismatches ? 'mismatch' : ambiguous ? 'ambiguous' : 'pass',
    expectedRows:expected.size, actualRows:actual.size, nativeTabs:nativeTabs.length,
    confirmedRows:confirmed, ambiguousRows:ambiguous, mismatchCases:mismatches}, details};
}
