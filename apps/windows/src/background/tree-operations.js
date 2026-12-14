import { compareClosedPositions } from '../shared/closed-history.js';

export function findNode(nodes, id, parents = [], indices = []) {
  for (const [index, node] of nodes.entries()) {
    const position = [...indices, index];
    if (node.id === id) return { node, siblings: nodes, index, parents, position };
    if (node.children) {
      const match = findNode(node.children, id, [...parents, node], position);
      if (match) return match;
    }
  }
}

export function findInWindows(state, id) {
  for (const window of state.windows) {
    const match = findNode(window.trees, id);
    if (match) return { window, ...match };
  }
}

export function* tabsInOrder(nodes) {
  for (const node of nodes) {
    if (node.kind === 'tab') yield node;
    else yield* tabsInOrder(node.children);
  }
}

export function removeTab({ window, node, siblings, index }) {
  siblings.splice(index, 1);
  if (window.active === node.id) {
    node.lastActiveAt = Date.now(); // IN2: the time it stopped being active
    window.active = null;
  }
}

function closedGroupFor(state, window) {
  let group = state.closed.groups.find(({ windowRef }) => windowRef === window.id);
  if (!group) {
    group = { windowRef: window.id, expanded: false, items: [] };
    state.closed.groups.push(group);
  }
  return group;
}

// Files `node` in the window's Closed group at the place it had (CL1): the names, IDs and position of the
// Trees and folders above it, in the order the other closed items there leave it.
function fileClosed(group, node, parents, position, closedAt, mark) {
  const path = parents.map(({ name }) => name);
  const parentIds = parents.map(({ id }) => id);
  // Closed items no longer occupy a slot in any of the live sibling arrays on this path.
  for (let depth = 1; depth < position.length; depth++) {
    for (const item of group.items) {
      if (item.position?.length === depth + 1 && item.parentIds?.every((id, index) => id === parentIds[index]) &&
          position.slice(0, depth).every((index, level) => index === item.position[level]) &&
          item.position[depth] <= position[depth]) {
        position[depth]++;
      }
    }
  }
  const item = mark(node, path, parentIds, position);
  const next = group.items.findIndex((other) => other.position && compareClosedPositions(position, other.position) < 0);
  group.items.splice(next === -1 ? group.items.length : next, 0, item);
}

export function closeTab(state, match, closedAt, sessionId = null) {
  const { window, node, parents, position } = match;
  const group = closedGroupFor(state, window);
  removeTab(match);
  fileClosed(group, node, parents, position, closedAt, markClosed(group, closedAt, new Map([[node.id, sessionId]])));
}

// CR1: a folder with its whole subtree leaves the live Trees and goes to the Closed section.
export function closeFolder(state, match, closedAt, sessionIds = new Map()) {
  const { window, node, parents, position, siblings, index } = match;
  const group = closedGroupFor(state, window);
  for (const tab of tabsInOrder([node])) {
    if (window.active === tab.id) removeTab({ window, node: tab, siblings: [], index: 0 });
  }
  siblings.splice(index, 1);
  fileClosed(group, node, parents, position, closedAt, markClosed(group, closedAt, sessionIds));
}

function markClosed(group, closedAt, sessionIds) {
  function mark(node, path, parentIds, position) {
    const item = { ...node, closedAt, path, parentIds, position };
    if (!node.children) return { ...item, vivaldiSessionId: sessionIds.get(node.id) ?? null };
    const childParents = [...parentIds, node.id];
    const closedPositions = group.items.filter((other) => other.parentIds?.length === childParents.length &&
      other.position && other.parentIds.every((id, index) => id === childParents[index]))
      .map((other) => other.position.at(-1)).sort((a, b) => a - b);
    let index = 0;
    item.children = node.children.map((child) => {
      while (closedPositions.includes(index)) index++;
      return mark(child, [...path, node.name], childParents, [...position, index++]);
    });
    return item;
  }
  return mark;
}

export function closeWindow(state, windowId, closedAt, emptiedByMove, sessionIds = new Map()) {
  const index = state.windows.findIndex(({ id }) => id === windowId);
  if (index === -1) return;
  const [window] = state.windows.splice(index, 1);
  const existing = state.closed.groups.find(({ windowRef }) => windowRef === windowId);
  if (emptiedByMove && !existing) return;
  const group = existing ?? { items: [], expanded: false };
  delete group.windowRef;
  group.closedWindow = { closedAt, id: window.id, active: window.active, ...(window.name && { name: window.name }) };
  if (!emptiedByMove) {
    const mark = markClosed(group, closedAt, sessionIds);
    group.items.unshift(...window.trees.map((tree, index) => mark(tree, [], [], [index])));
    if (group.items.every((item) => item.position)) {
      group.items.sort((a, b) => compareClosedPositions(a.position, b.position));
    }
  }
  if (!existing) state.closed.groups.push(group);
}
