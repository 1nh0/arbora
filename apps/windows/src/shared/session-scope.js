import { createTree, createWindow } from './live-model.js';
import { findItem } from './tree-actions.js';
import { liveStateFromDocument } from './session-recovery.js';

export function scopeSession(state, scope, id) {
  if (scope === 'full') return state;
  if (scope === 'window') {
    const window = state.windows.find((window) => window.id === id && !window.incognito);
    if (window) return { ...state, windows: [window] };
  } else if (scope === 'tree' || scope === 'folder') {
    const match = findItem(state, id);
    if (match?.node.kind === scope && !match.window.incognito) {
      const { node, window } = match;
      const saved = { ...window, trees: createWindow().trees };
      if (node.isDefault) saved.trees = [node];
      else if (scope === 'tree') saved.trees.push(node);
      else saved.trees.push({ ...createTree(node.name), expanded: node.expanded, children: node.children });
      return { ...state, windows: [saved] };
    }
  }
  throw new Error('The item you tried to save is no longer open.');
}

// `sourceIds`, when given, is filled with each new window/node ID → its ID in the session file, so a
// Replace can recognise tabs that are still open under Arbora's own IDs (NS5).
export function replacementState(document, iconIds, sourceIds) {
  const prepared = structuredClone(document);
  const windowIds = new Map();
  const windowNames = new Map(prepared.trees.windows.map(({ id, name }) => [id, name]));

  function included(node, ids) {
    const before = node.id;
    node.id = crypto.randomUUID();
    ids.set(before, node.id);
    sourceIds?.set(node.id, before);
    if (node.children) {
      node.children = node.excluded ? [] : node.children.filter((child) => !child.excluded);
      node.children.forEach((child) => included(child, ids));
    }
  }

  prepared.trees.windows = prepared.trees.windows.filter((window) => !window.excluded);
  for (const window of prepared.trees.windows) {
    const id = crypto.randomUUID();
    windowIds.set(window.id, id);
    sourceIds?.set(id, window.id);
    window.id = id;
    const ids = new Map();
    window.trees = window.trees.filter((tree) => tree.isDefault || !tree.excluded);
    window.trees.forEach((tree) => included(tree, ids));
    if (window.browserOrder) window.browserOrder = window.browserOrder.map(id => ids.get(id)).filter(Boolean);
    window.active = ids.get(window.active) ?? null;
  }
  if (prepared.closed) {
    for (const group of prepared.closed.groups) {
      if (group.windowRef !== undefined) {
        const ref = windowIds.get(group.windowRef);
        if (ref) group.windowRef = ref;
        else {
          const name = windowNames.get(group.windowRef);
          delete group.windowRef;
          group.closedWindow = { closedAt: document.info.modified, ...(name && { name }) };
        }
      }
      function rekey(node) {
        node.id = crypto.randomUUID();
        node.children?.forEach(rekey);
      }
      group.items.forEach(rekey);
    }
  }
  const state = liveStateFromDocument(prepared, iconIds);
  if (!state.windows.length) state.windows.push(createWindow());
  return state;
}
