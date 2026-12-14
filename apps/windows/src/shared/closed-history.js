export function countTabs(nodes) {
  return nodes.reduce((count, node) => count + (node.kind === 'tab' ? 1 : countTabs(node.children)), 0);
}

export function countClosedTabs(groups) {
  return groups.reduce((count, group) => count + countTabs(group.items), 0);
}

export function countClosedItems(nodes) {
  return nodes.reduce((count, node) => count + 1 + (node.children ? countClosedItems(node.children) : 0), 0);
}

export function* closedEntries(nodes, parents = []) {
  for (const [index, node] of nodes.entries()) {
    yield { node, parents, nodes, index };
    if (node.children) yield* closedEntries(node.children, [...parents, node]);
  }
}

export function compareClosedPositions(first, second) {
  for (let depth = 0; depth < Math.min(first.length, second.length); depth++) {
    if (first[depth] !== second[depth]) return first[depth] - second[depth];
  }
  return first.length - second.length;
}

export function findClosedItem(groups, id) {
  for (const group of groups) {
    for (const entry of closedEntries(group.items)) {
      if (entry.node.id === id) return { ...entry, group };
    }
  }
}

export function closedSources(groups, ids) {
  const wanted = new Set(ids);
  const matches = [];
  let kind;
  for (const group of groups) {
    const roots = [];
    for (const entry of closedEntries(group.items)) {
      if (!wanted.delete(entry.node.id)) continue;
      kind ??= entry.node.kind;
      if (entry.node.kind !== kind || kind === 'tree') return [];
      if (!entry.parents.some(({ id }) => ids.includes(id))) roots.push({ ...entry, group });
    }
    if (roots.every(({ node }) => node.position)) {
      roots.sort((a, b) => compareClosedPositions(a.node.position, b.node.position));
    }
    matches.push(...roots);
  }
  return wanted.size ? [] : matches;
}

export function expireClosedGroups(groups, days, now = Date.now()) {
  if (days === null) return groups;
  const cutoff = now - days * 86_400_000;
  function expired(timestamp) {
    return Date.parse(timestamp) < cutoff;
  }
  function pruneNodes(nodes) {
    return prune(nodes, (node) => {
      if (expired(node.closedAt)) return null;
      if (!node.children) return node;
      const children = pruneNodes(node.children);
      if (children === node.children) return node;
      return node.closedAt !== undefined || children.length ? { ...node, children } : null;
    });
  }
  return prune(groups, (group) => {
    if (expired(group.closedWindow?.closedAt)) return null;
    const items = pruneNodes(group.items);
    if (items === group.items) return group;
    return group.closedWindow || items.length ? { ...group, items } : null;
  });
}

function prune(items, map) {
  const kept = items.map(map).filter(Boolean);
  return kept.length === items.length && kept.every((item, index) => item === items[index]) ? items : kept;
}

// A stable key per Closed group, independent of which groups a view hides: an open window's group by its
// window, a closed window's group by its close time and its order among groups closed at that moment.
export function closedGroupKeys(groups) {
  const seen = new Map();
  return groups.map(({ windowRef, closedWindow }) => {
    if (!closedWindow) return 'window:' + windowRef;
    if (closedWindow.id) return 'closed-window:' + closedWindow.id;
    const nth = seen.get(closedWindow.closedAt) ?? 0;
    seen.set(closedWindow.closedAt, nth + 1);
    return `closed:${closedWindow.closedAt}:${nth}`;
  });
}
