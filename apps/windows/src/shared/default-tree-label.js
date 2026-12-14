// Decision Log v49 (AD9): each window's Default Tree is shown as "Dynamic". Display only: the live
// state, session files and sync files keep the name "Default" (Session File Format §3.2), so nothing
// stored changes and older files and other devices read as before.
export const DEFAULT_TREE_STORED_NAME = 'Default';
export const DEFAULT_TREE_LABEL = 'Dynamic';

function relabelNode(node) {
  if (!node || typeof node !== 'object') return node;
  const children = Array.isArray(node.children) ? node.children.map(relabelNode) : node.children;
  const renamed = node.kind === 'tree' && node.isDefault ? { name: DEFAULT_TREE_LABEL } : {};
  // A closed item keeps the names of the folders it was in; the first is its Tree.
  const path = Array.isArray(node.path) && node.path[0] === DEFAULT_TREE_STORED_NAME
    ? [DEFAULT_TREE_LABEL, ...node.path.slice(1)] : node.path;
  return { ...node, ...renamed, ...(children !== node.children && { children }), ...(path !== node.path && { path }) };
}

// The panel's copy of the live state, with every Default Tree (open windows and Closed) relabelled.
export function withDefaultTreeLabel(state) {
  if (!state || !Array.isArray(state.windows)) return state;
  const windows = state.windows.map((window) => ({ ...window, trees: (window.trees ?? []).map(relabelNode) }));
  const closed = state.closed && Array.isArray(state.closed.groups)
    ? { ...state.closed, groups: state.closed.groups.map((group) => ({
      ...group, ...(Array.isArray(group.items) && { items: group.items.map(relabelNode) }),
      ...(Array.isArray(group.trees) && { trees: group.trees.map(relabelNode) }),
    })) }
    : state.closed;
  return { ...state, windows, closed };
}
