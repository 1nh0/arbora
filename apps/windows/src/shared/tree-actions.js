import { closedGroupKeys, closedSources, findClosedItem } from './closed-history.js';
import { createFolder, createTree, deactivateTab, FOLDER_DEPTH_ERROR, MAX_FOLDER_DEPTH } from './live-model.js';

export function findItem(state, id) {
  function search(nodes, window, parent, depth) {
    for (const node of nodes) {
      if (node.id === id) return { node, window, parent, nodes, depth };
      if (node.children) {
        const found = search(node.children, window, node, depth + 1);
        if (found) return found;
      }
    }
  }
  for (const window of state.windows) {
    if (window.id === id) return { node: window, window };
    const found = search(window.trees, window, window, 0);
    if (found) return found;
  }
}

function subtreeDepth(node) {
  if (node.kind !== 'folder') return 0;
  return 1 + Math.max(0, ...node.children.map(subtreeDepth));
}

// 16: a Tree that holds only empty folders can be closed with them.
function hasTab(node) {
  return node.kind === 'tab' || Boolean(node.children?.some(hasTab));
}

function contains(node, id) {
  return node.id === id || node.children?.some((child) => contains(child, id));
}

export function checkDrop(source, target, position, extraDepth = 0, closed = false) {
  if (!source?.parent || !target?.parent || Boolean(source.window.incognito) !== Boolean(target.window.incognito) ||
      !['before', 'after', 'inside', 'first'].includes(position) ||
      source.node.isDefault || (!closed && contains(source.node, target.node.id))) return { allowed: false };

  const tree = source.node.kind === 'tree';
  const into = position === 'inside' || position === 'first';
  if (tree && (target.node.kind !== 'tree' || into || (target.node.isDefault && position === 'before'))) {
    return { allowed: false };
  }
  if (!tree && (into ? !target.node.children : !target.parent.children)) return { allowed: false };

  const depth = target.depth + Number(into);
  const levels = subtreeDepth(source.node);
  const deepestFolder = depth + extraDepth + levels - 1;
  if ((levels || extraDepth) && deepestFolder > MAX_FOLDER_DEPTH) {
    return { allowed: false, message: FOLDER_DEPTH_ERROR };
  }
  return { allowed: true };
}

// Resolve selected roots in model order. A selected ancestor already carries its selected descendants.
export function moveSources(state, ids) {
  const wanted = new Set(ids);
  const sources = [];
  let found = 0;
  let kind;
  function visit(window, nodes, parent, depth, covered = false) {
    for (const node of nodes) {
      const selected = wanted.has(node.id);
      if (selected) {
        found++;
        kind ??= node.kind;
        if (node.kind !== kind) return false;
        if (!covered) sources.push({ node, window, parent, nodes, depth });
      }
      if (node.children && !visit(window, node.children, node, depth + 1, covered || selected)) return false;
    }
    return true;
  }
  for (const window of state.windows) if (!visit(window, window.trees, window, 0)) return [];
  return found === wanted.size && (kind !== 'tree' || found === 1) ? sources : [];
}

export function planMove(sources, target, position, extraDepth = 0, closed = false) {
  if (!sources.length) return { allowed: false };
  // Check every root before calculating the position or changing either window.
  for (const source of sources) {
    const result = checkDrop(source, target, position, extraDepth, closed);
    if (!result.allowed) return result;
  }
  const into = position === 'inside' || position === 'first';
  const parent = into ? target.node : target.parent;
  const children = into ? target.node.children : target.nodes;
  const moving = new Set(sources.map(({ node }) => node));
  const remaining = children.filter((child) => !moving.has(child));
  const index = into
    ? position === 'first' || sources[0].node.kind === 'folder' ? 0 :
      remaining.findLastIndex((child) => child.kind === 'folder') + 1
    : remaining.indexOf(target.node) + Number(position === 'after');
  return { allowed: true, parent, children, remaining, index, depth: target.depth + Number(into) };
}

export function planClosedDrop(state, ids, target, position) {
  const sources = closedSources(state.closed.groups, ids).map((source) => ({
    ...source, window: {}, parent: source.group,
  }));
  // A Closed folder and its live counterpart can share an ID after a path is recreated.
  // Their nodes are distinct, so the ordinary move cycle check does not apply to this source.
  return planMove(sources, target, position, 0, true);
}

// CR1 counts the contents of the folder, including all descendants.
export function folderContents(folder) {
  let tabs = 0;
  let folders = 0;
  const visit = (nodes) => {
    for (const node of nodes) {
      if (node.kind === 'tab') tabs++;
      else {
        folders++;
        visit(node.children);
      }
    }
  };
  visit(folder.children);
  return { tabs, folders, total: tabs + folders };
}

export function applyMove(sources, target, position) {
  const plan = planMove(sources, target, position);
  if (!plan.allowed) throw new Error(plan.message ?? 'This item cannot be dropped here.');
  for (const { window, node, nodes } of sources) {
    if (window !== target.window && window.active && contains(node, window.active)) {
      deactivateTab(window);
    }
    nodes.splice(nodes.indexOf(node), 1);
  }
  plan.children.splice(plan.index, 0, ...sources.map(({ node }) => node));
}

export function applyTreeAction(state, action, currentWindowId) {
  const { type, id } = action;
  if (type === 'set-tree-name-default') {
    const bold = typeof action.bold === 'boolean', italic = typeof action.italic === 'boolean';
    if ((!bold && !italic) || (action.bold !== undefined && !bold) || (action.italic !== undefined && !italic)) throw new TypeError('Invalid Tree name default.');
    if (bold) state.treeNameBoldDefault = action.bold;
    if (italic) state.treeNameItalicDefault = action.italic;
    return;
  }
  if (type === 'expand-view') {
    if (!Object.hasOwn(state.viewExpanded, action.key) || typeof action.expanded !== 'boolean') {
      throw new TypeError('Invalid view expansion.');
    }
    state.viewExpanded[action.key] = action.expanded;
    return;
  }
  if (type === 'mark-read') {
    for (const tabId of action.ids) {
      const tab = findItem(state, tabId)?.node;
      if (tab?.kind === 'tab') tab.unread = false;
    }
    return;
  }
  if (type === 'new-tree') {
    // From a Tree's menu (id = that Tree): the Tree's own window; from the header button: this panel's window.
    const win = id !== undefined ? findItem(state, id)?.window : state.windows.find((item) => item.id === currentWindowId);
    if (!win) throw new Error('This window is no longer open.');
    const tree = createTree('New Tree');
    win.trees.push(tree);
    win.expanded = true;
    return tree.id;
  }
  if (type === 'expand-closed') {
    state.closed.expanded = action.expanded;
    return;
  }
  if (type === 'expand-closed-group') {
    // Addressed by a stable key, not by the position in the (possibly filtered) list the panel shows.
    const group = state.closed.groups[closedGroupKeys(state.closed.groups).indexOf(action.key)];
    if (group) group.expanded = action.expanded;
    return;
  }

  if (type === 'expand-closed-path') {
    const group = state.closed.groups[closedGroupKeys(state.closed.groups).indexOf(action.key)];
    if (group && typeof action.expanded === 'boolean' && typeof action.pathKey === 'string') {
      group.pathExpansion ??= { default: false, paths: {} };
      Object.defineProperty(group.pathExpansion.paths, action.pathKey, {
        value: action.expanded, enumerable: true, configurable: true, writable: true,
      });
    }
    return;
  }

  if (type === 'expand-closed-item') {
    const item = findClosedItem(state.closed.groups, id);
    if (item?.node.children && typeof action.expanded === 'boolean') item.node.expanded = action.expanded;
    return;
  }

  if (type === 'expand-all-closed') {
    // CM5, Closed section header: every closed window group and every closed folder opens or closes.
    if (typeof action.expanded !== 'boolean') throw new TypeError('Expected an expanded flag.');
    if (action.expanded) state.closed.expanded = true;
    const apply = (nodes) => {
      for (const node of nodes) {
        if (node.kind === 'tab') continue;
        node.expanded = action.expanded;
        apply(node.children);
      }
    };
    for (const group of state.closed.groups) {
      group.expanded = action.expanded;
      group.pathExpansion = { default: action.expanded, paths: {} };
      apply(group.items);
    }
    return;
  }

  const item = findItem(state, id);
  if (!item) throw new Error('This item is no longer open.');
  const { node, nodes, depth } = item;
  switch (type) {
    case 'set-tree-name-font':
      if (node.kind !== 'tree') break;
      if (action.style !== undefined) {
        if (!['default', 'italic', 'normal'].includes(action.style)) break;
        node.nameFontStyle = action.style;
        return;
      }
      if (!['default', 'bold', 'normal'].includes(action.weight)) break;
      node.nameFontWeight = action.weight;
      return;
    case 'expand-all': {
      // RM1-RM3, CM5: a tab acts on its own folder (or Tree); a folder or Tree on everything below it;
      // a window on its Trees and everything below them.
      const root = node.kind === 'tab' ? item.parent : node;
      if (typeof action.expanded !== 'boolean' || !(root.children ?? root.trees)) break;
      const apply = (children) => {
        for (const child of children) {
          if (child.kind === 'tab') continue;
          child.expanded = action.expanded;
          apply(child.children);
        }
      };
      apply(root.children ?? root.trees);
      return;
    }
    case 'new-move-folder': {
      const plan = planMove(moveSources(state, action.ids), item, 'inside', 1);
      if (!plan.allowed) {
        throw new Error(plan.message ?? 'A folder cannot be created here for this move.');
      }
      const folder = createFolder('New Folder');
      node.children.unshift(folder);
      return folder.id;
    }
    case 'rename':
      if (node.isDefault || !node.kind || typeof action.name !== 'string') break;
      if (node.kind === 'tab') node.customName = action.name.trim() || null;
      else if (action.name.trim()) node.name = action.name.trim();
      return;
    case 'rename-window': {
      // Session change 6 (SW3): the only window can be renamed too (from the Trees heading menu).
      if (node !== item.window || typeof action.name !== 'string') break;
      const name = action.name.trim();
      if (name) node.name = name;
      else delete node.name;
      return;
    }
    case 'expand':
      if (node.kind === 'tab') break;
      node.expanded = action.expanded;
      return;
    case 'new-folder': {
      if (!node.children && node.kind !== 'tab') break;
      const inTabParent = node.kind === 'tab';
      if (depth + Number(!inTabParent) > MAX_FOLDER_DEPTH) throw new RangeError(FOLDER_DEPTH_ERROR);
      const folder = createFolder('New Folder');
      const children = inTabParent ? nodes : node.children;
      const index = inTabParent ? nodes.indexOf(node) + 1 : node.kind === 'tree' ? children.length : 0;
      children.splice(index, 0, folder);
      (inTabParent ? item.parent : node).expanded = true;
      return folder.id;
    }
    case 'close-tree':
      if (node.kind !== 'tree' || node.isDefault) break;
      if (node.children.some(hasTab)) throw new Error('Only Trees without tabs can be closed.');
      nodes.splice(nodes.indexOf(node), 1);
      return;
    case 'drop': {
      return applyMove([item], findItem(state, action.target), action.position);
    }
  }
  throw new Error('This action is unavailable for this item.');
}
