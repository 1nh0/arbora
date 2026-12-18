import { closedGroupKeys } from './closed-history.js';

// Search (SE1-SE3). Pure functions over the live model; the panel decides how to show the results.

// SE2: what to search. Anything added in the future (labels, tags) gets an entry here, in the ⋯ menu and in `fields`.
export const searchOptionLabels = Object.freeze({
  title: 'Title',
  url: 'URL',
  folders: 'Folder names',
  custom: 'Custom names',
  closed: 'Closed items',
  synced: 'Synced tabs',
});

export function defaultSearchOptions() {
  return Object.fromEntries(Object.keys(searchOptionLabels).map((key) => [key, true]));
}

// SE1: case-insensitive, every word must match, in any order, from 2 characters. Returns null below that.
export function searchWords(text) {
  const trimmed = text.trim();
  if (trimmed.length < 2) return null;
  return [...new Set(trimmed.toLowerCase().split(/\s+/))];
}

function containsAll(fields, words) {
  const text = fields.filter((field) => typeof field === 'string' && field).join('\n').toLowerCase();
  return words.every((word) => text.includes(word));
}

// The text a node can be found by, according to the ticked options (SE2). `extra` adds names of the
// folders above a tab (list mode).
function fields(node, options, extra = []) {
  if (node.kind === 'tab') {
    return [options.title && node.title, options.url && node.url, options.custom && node.customName,
      ...(options.folders ? extra : [])];
  }
  return [options.folders && node.name];
}

export function nodeMatches(node, words, options, extra) {
  return containsAll(fields(node, options, extra), words);
}

// Filter mode (SE1, SB3): only matching rows and their ancestors stay. `expansions` lists what SE3 expands:
// only the windows, Trees, folders and Closed groups on the path to a match, and only if collapsed.
export function filterLiveState(state, words, options) {
  const expansions = [];
  let matches = 0;

  const seen = new Set();
  function expand(action, key) {
    if (seen.has(key)) return;
    seen.add(key);
    expansions.push(action);
  }

  // `above`: names of the folders above the node, so "CLIENT old" finds a tab in Clients > Old (SE1) in
  // filter mode as it does in list mode. `group` is set inside Closed (SE3: its folders expand too).
  function filterNode(node, above = [], group = null) {
    if (node.kind === 'tab') {
      if (!nodeMatches(node, words, options, [...above, ...(node.path ?? [])])) return null;
      matches++;
      if (group && node.path?.length) {
        const ancestors = [];
        node.path.forEach((name, depth) => {
          ancestors.push(node.parentIds?.[depth] ?? name);
          const pathKey = JSON.stringify(ancestors);
          const shown = group.item.pathExpansion?.paths[pathKey] ?? group.item.pathExpansion?.default ?? false;
          if (!shown) expand({ type: 'expand-closed-path', key: group.key, pathKey, expanded: true }, 'p' + group.key + pathKey);
        });
      }
      return node;
    }
    const own = nodeMatches(node, words, options);
    const children = node.children.map((child) => filterNode(child, [...above, node.name], group)).filter(Boolean);
    if (!own && !children.length) return null;
    if (own) matches++;
    if (children.length && !node.expanded) {
      expand(group ? { type: 'expand-closed-item', id: node.id, expanded: true } : { type: 'expand', id: node.id, expanded: true },
        'n' + node.id);
    }
    return { ...node, children };
  }

  const windows = [];
  for (const window of state.windows) {
    const trees = window.trees.map((tree) => filterNode(tree)).filter(Boolean);
    if (!trees.length) continue;
    if (!window.expanded) expansions.push({ type: 'expand', id: window.id, expanded: true });
    windows.push({ ...window, trees });
  }

  const groups = [];
  if (options.closed) {
    const keys = closedGroupKeys(state.closed.groups);
    state.closed.groups.forEach((group, index) => {
      const items = group.items.map((item) => filterNode(item, [], { item: group, key: keys[index] })).filter(Boolean);
      if (!items.length) return;
      if (!group.expanded) expansions.push({ type: 'expand-closed-group', key: keys[index], expanded: true });
      groups.push({ ...group, items, key: keys[index] });
    });
    if (groups.length && !state.closed.expanded) expansions.push({ type: 'expand-closed', expanded: true });
  }
  return { state: { ...(Object.hasOwn(state, 'treeNameBoldDefault') && {treeNameBoldDefault: state.treeNameBoldDefault}), ...(Object.hasOwn(state, 'treeNameItalicDefault') && {treeNameItalicDefault: state.treeNameItalicDefault}), windows, closed: { ...state.closed, groups } }, expansions, matches };
}

// List mode (SE1, SB3): matching tabs as a flat list, open ones first, then closed ones. Each entry has the
// names above it. The window name only shows when more than one window is open (VW6).
export function listSearchResults(state, words, options, windowNames, openWindowCount = state.windows.length) {
  const open = [];
  const closed = [];
  const several = openWindowCount > 1;

  function walk(nodes, path, found, entry) {
    for (const node of nodes) {
      if (node.kind === 'tab') {
        const above = [...path, ...(node.path ?? [])];
        if (nodeMatches(node, words, options, above)) found.push({ node, path: entry(above) });
      } else {
        walk(node.children, [...path, node.name], found, entry);
      }
    }
  }

  for (const window of state.windows) {
    const prefix = several ? [windowNames.get(window.id)] : [];
    walk(window.trees, [], open, (above) => [...prefix, ...above]);
    for (const entry of open) entry.activeId ??= window.active;
  }
  if (options.closed) {
    for (const group of state.closed.groups) walk(group.items, [], closed, (above) => ['Closed', ...above]);
  }
  return { open, closed };
}

// SB3: the parts of a title to highlight. Returns [{ text, hit }].
export function highlightParts(text, words) {
  const lower = text.toLowerCase();
  if (lower.length !== text.length) return [{ text, hit: false }];
  const marked = new Array(text.length).fill(false);
  for (const word of words) {
    for (let at = lower.indexOf(word); at !== -1; at = lower.indexOf(word, at + 1)) {
      marked.fill(true, at, at + word.length);
    }
  }
  const parts = [];
  for (let index = 0; index < text.length; index++) {
    const last = parts.at(-1);
    if (last && last.hit === marked[index]) last.text += text[index];
    else parts.push({ text: text[index], hit: marked[index] });
  }
  return parts;
}
