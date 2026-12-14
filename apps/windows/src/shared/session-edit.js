import { applyMove, applyTreeAction, findItem, moveSources } from './tree-actions.js';

// Session Management Layout ED4–ED9 and VR3: pure operations over a session document (session-file-format
// §3.2) for the Edit view. The Edit view keeps one edited copy; nothing here touches the browser or a file.
// A document's `trees.windows` has the shape of the live model's windows, so the Tree view's own actions
// (rename TF4, move DD/MO, expand) are reused through `treeView`.

export const treeView = (document) => ({ windows: document.trees.windows });

export function startEdit(document) {
  return structuredClone(document);
}

function* walk(nodes, ancestors = []) {
  for (const node of nodes) {
    yield { node, ancestors };
    if (node.children) yield* walk(node.children, [...ancestors, node]);
  }
}

function* windowNodes(document) {
  for (const window of document.trees.windows) {
    for (const entry of walk(window.trees)) yield { ...entry, window };
  }
}

// ED7 / ED9: an excluded folder, Tree or window excludes everything in it.
export function effectivelyExcluded(window, ancestors, node) {
  return Boolean(window?.excluded || ancestors.some(({ excluded }) => excluded) || node.excluded);
}

export function isExcluded(document, id) {
  const item = findItem(treeView(document), id);
  if (!item) return false;
  if (item.node === item.window) return Boolean(item.window.excluded);
  for (const { node, ancestors } of walk(item.window.trees)) {
    if (node.id === id) return effectivelyExcluded(item.window, ancestors, node);
  }
  return false;
}

// TF4: a tab gets a custom name (empty brings back the page title); folders and Trees a new name.
// The Default Tree can't be renamed (DT4).
export function renameItem(document, id, name) {
  applyTreeAction(treeView(document), { type: 'rename', id, name });
}

// ED7 / ED9: Excluded is a tick toggle on tabs, folders, Trees (the Window row too) and windows.
export function setExcluded(document, id, excluded) {
  const item = findItem(treeView(document), id);
  if (!item) throw new Error('This item is no longer in the session.');
  item.node.excluded = Boolean(excluded);
}

// ED7 / ED9: Delete is only offered on an item that is itself excluded, so one stray click can't remove it.
export function canDelete(document, id) {
  return Boolean(findItem(treeView(document), id)?.node.excluded);
}

function containsTab(nodes, id) {
  return nodes.some((node) => node.kind === 'tab' ? node.id === id : containsTab(node.children, id));
}

export function deleteItem(document, id) {
  const view = treeView(document);
  const item = findItem(view, id);
  if (!item?.node.excluded) throw new Error('Exclude the item before deleting it.');
  const { node, window } = item;
  if (node === window) {
    // ED9: removes the whole window on save. Its Closed group can no longer point at it (format §3.3).
    document.trees.windows = document.trees.windows.filter((entry) => entry !== window);
    document.trees.windows.forEach((entry, order) => { entry.order = order; });
    const now = new Date().toISOString();
    for (const group of document.closed?.groups ?? []) {
      if (group.windowRef !== window.id) continue;
      delete group.windowRef;
      group.closedWindow = { closedAt: now, ...(window.name && { name: window.name }) };
    }
    return;
  }
  if (node.isDefault) {
    // ED9: deleting the Window row removes its tabs and folders; the window keeps an empty Default Tree (DT1).
    node.children = [];
    node.excluded = false;
  } else {
    item.nodes.splice(item.nodes.indexOf(node), 1);
  }
  if (window.active && !containsTab(window.trees, window.active)) window.active = null;
}

// DD / MO: the same move rules and limits as the Tree view (TF1, TF2), inside the edited copy only.
export function moveItems(document, ids, targetId, position) {
  const view = treeView(document);
  applyMove(moveSources(view, ids), findItem(view, targetId), position);
}

export function createMoveFolder(document, id, ids) {
  return applyTreeAction(treeView(document), { type: 'new-move-folder', id, ids });
}

export function setExpanded(document, id, expanded) {
  applyTreeAction(treeView(document), { type: 'expand', id, expanded });
}

export function expandAll(document, id, expanded) {
  applyTreeAction(treeView(document), { type: 'expand-all', id, expanded });
}

// Expanding and collapsing only changes what is shown; it alone doesn't make the edit "changed" (ED6).
function content(document) {
  return JSON.stringify(document.trees.windows, (key, value) => (key === 'expanded' ? undefined : value)) +
    JSON.stringify(document.closed ?? null, (key, value) => (key === 'expanded' ? undefined : value));
}

function index(document) {
  const nodes = new Map();
  for (const window of document.trees.windows) {
    nodes.set(window.id, { node: window, window, ancestors: [], kind: 'window' });
    for (const entry of walk(window.trees)) nodes.set(entry.node.id, { ...entry, window, kind: entry.node.kind });
  }
  return nodes;
}

// ED6: what the save confirmation counts. A tab counts as excluded when this edit excluded it, also when it
// was then deleted (SM-11: "exclude 3 tabs, delete one excluded" reads "3 tabs excluded - 1 tab deleted").
// Deletions count the item the user deleted, not its contents; deleting the Window row counts what it held.
export function editChanges(original, edited) {
  const before = index(original);
  const after = index(edited);
  const counts = { excluded: 0, tabs: 0, folders: 0, trees: 0, windows: 0 };
  for (const [id, { node, window, ancestors, kind }] of before) {
    const now = after.get(id);
    if (kind === 'tab') {
      const wasExcluded = effectivelyExcluded(window, ancestors, node);
      const isNow = !now || effectivelyExcluded(now.window, now.ancestors, now.node);
      if (!wasExcluded && isNow) counts.excluded++;
    }
    if (now) continue;
    const parent = kind === 'window' ? null : ancestors.at(-1) ?? window;
    if (parent && !after.has(parent.id)) continue;
    counts[{ tab: 'tabs', folder: 'folders', tree: 'trees', window: 'windows' }[kind]]++;
  }
  return { changed: content(original) !== content(edited), ...counts };
}

const counted = (count, noun) => `${count} ${count === 1 ? noun : noun + 's'}`;

// ED6: show only nonzero counts, with singular nouns for a count of one.
export function changeLine({ excluded, tabs, folders, trees, windows }) {
  return [
    [excluded, 'tab', 'excluded'], [tabs, 'tab', 'deleted'], [folders, 'folder', 'deleted'],
    [trees, 'Tree', 'deleted'], [windows, 'window', 'deleted'],
  ].filter(([count]) => count).map(([count, noun, action]) => `${counted(count, noun)} ${action}`).join(' - ');
}

// What a saved edit writes: the edited Trees (and Closed, whose window references follow a deleted window).
export function editedContents(edited) {
  return { trees: edited.trees, ...(edited.closed && { closed: edited.closed }) };
}

// ED9 / ED5 New Window: the Trees a new window opens with, in session-file shape. A tab or folder goes into
// the window's Default Tree; a Tree keeps its own row next to an empty Default Tree; the Window row is the
// Default Tree itself.
export function newWindowTrees(document, id) {
  const item = findItem(treeView(document), id);
  if (!item || item.node === item.window) throw new Error('This item is no longer in the session.');
  const { node } = item;
  const defaultTree = (children = []) => ({
    id: 'new-default', kind: 'tree', name: 'Default', isDefault: true, iconId: null, color: null,
    expanded: true, excluded: false, children,
  });
  const copy = structuredClone(node);
  copy.excluded = false; // the user asked for this item; excluded items inside it stay closed (NS5)
  if (node.kind === 'tree') return node.isDefault ? [copy] : [defaultTree(), copy];
  return [defaultTree([copy])];
}

// --- VR1 / VR3 / ED8: differences between a version and its parent session ---------------------------
// Versions are full copies (VR1), so the differences are worked out here. Items are matched by their ID in
// the file first. A version saved after its parent was opened has new IDs (NS5 opens with fresh ones), so
// the rest are matched by address (tabs) or by name (folders and Trees) under a matched parent.

const label = (node) => node.kind === 'tab' ? node.customName ?? node.title : node.name;
// TF4: a tab rename changes its custom name. The old label is used for display in ED8.
const renameName = (node) => node.kind === 'tab' ? node.customName ?? null : node.name;

function matchDocuments(parent, version) {
  const before = index(parent);
  const after = index(version);
  const pairs = new Map(); // version id -> parent id
  const used = new Set();
  for (const id of after.keys()) {
    if (before.has(id) && before.get(id).kind === after.get(id).kind) {
      pairs.set(id, id);
      used.add(id);
    }
  }
  const windows = (document) => document.trees.windows;
  windows(version).forEach((window, order) => {
    const other = windows(parent)[order];
    if (!pairs.has(window.id) && other && !used.has(other.id)) {
      pairs.set(window.id, other.id);
      used.add(other.id);
    }
  });
  const parentOf = (entry) => entry.kind === 'window' ? null : (entry.ancestors.at(-1) ?? entry.window).id;
  const key = ({ node, kind }) => kind === 'tab' ? 'tab\n' + node.url : kind + '\n' + node.name;
  // Two passes: first under the matched parent, then anywhere (a moved tab keeps its address).
  for (const anywhere of [false, true]) {
    for (const [id, entry] of after) {
      if (pairs.has(id) || entry.kind === 'window') continue;
      const wantedParent = pairs.get(parentOf(entry));
      for (const [otherId, other] of before) {
        if (used.has(otherId) || other.kind !== entry.kind || key(other) !== key(entry)) continue;
        if (!anywhere && parentOf(other) !== wantedParent) continue;
        if (anywhere && entry.kind !== 'tab') continue;
        pairs.set(id, otherId);
        used.add(otherId);
        break;
      }
    }
  }
  return { before, after, pairs, used, parentOf };
}

export function compareSessions(parent, version) {
  const { before, after, pairs, used, parentOf } = matchDocuments(parent, version);
  const changes = new Map(); // version id -> { change, oldName }
  const removed = [];
  for (const [id, entry] of after) {
    if (entry.kind === 'window') continue;
    const match = pairs.get(id);
    if (!match) {
      changes.set(id, { change: 'added' });
      continue;
    }
    const old = before.get(match);
    if (pairs.get(parentOf(entry)) !== parentOf(old)) changes.set(id, { change: 'moved' });
    else if (renameName(old.node) !== renameName(entry.node)) {
      changes.set(id, { change: 'renamed', oldName: label(old.node) });
    }
  }
  for (const [id, entry] of before) {
    if (entry.kind === 'window' || used.has(id)) continue;
    const parentId = parentOf(entry);
    if (parentId !== null && !used.has(parentId) && before.get(parentId).kind !== 'window') continue; // inside a removed item
    removed.push({ entry, parentId });
  }
  const treeOf = (entry) => entry.node.kind === 'tree' ? entry.node : entry.ancestors[0];
  const trees = new Set();
  let added = 0;
  let gone = 0;
  for (const [id, { change }] of changes) {
    const entry = after.get(id);
    trees.add(treeOf(entry).id);
    if (change === 'added' && entry.node.kind === 'tab') added++; // an added folder's tabs are added rows too
  }
  for (const { entry } of removed) {
    gone += entry.node.kind === 'tab' ? 1 : countTabs(entry.node);
    const tree = treeOf(entry);
    const inVersion = [...pairs].find(([, otherId]) => otherId === tree.id)?.[0];
    trees.add(inVersion ?? 'removed:' + tree.id);
  }
  const pairsBack = new Map([...pairs].map(([versionId, parentId]) => [parentId, versionId]));
  return { changes, removed, pairsBack, tabsAdded: added, tabsRemoved: gone, treesChanged: trees.size };
}

function countTabs(node) {
  return node.kind === 'tab' ? 1 : node.children.reduce((sum, child) => sum + countTabs(child), 0);
}

// VR3: "+12 tabs · −3 tabs · 2 Trees changed".
export function versionChangeLine({ tabsAdded, tabsRemoved, treesChanged }) {
  const parts = [];
  if (tabsAdded) parts.push('+' + counted(tabsAdded, 'tab'));
  if (tabsRemoved) parts.push('−' + counted(tabsRemoved, 'tab'));
  if (treesChanged) parts.push(`${counted(treesChanged, 'Tree')} changed`);
  return parts.length ? parts.join(' · ') : 'No changes';
}

// ED8 "Show only changes": the version's windows with only the changed rows and the folders and Trees on
// their path. Rows get `change` ('added', 'removed', 'renamed', 'moved') and renamed ones `oldName`.
// Removed rows come from the parent and are shown in their old place (IDs prefixed, so they can't be edited).
export function changesOnly(parent, version) {
  const { changes, removed, pairsBack } = compareSessions(parent, version);
  const extra = new Map(); // version parent id (or window id) -> removed copies
  const removedCopy = (node) => ({
    ...node, id: 'removed:' + node.id, change: 'removed',
    ...(node.children && { children: node.children.map(removedCopy) }),
  });
  for (const { entry, parentId } of removed) {
    const target = pairsBack.get(parentId) ?? version.trees.windows[0]?.id;
    if (!extra.has(target)) extra.set(target, []);
    extra.get(target).push(removedCopy(entry.node));
  }
  function keep(node) {
    const mark = changes.get(node.id);
    if (node.kind === 'tab') return mark ? { ...node, ...mark } : null;
    const children = [...node.children.map(keep).filter(Boolean), ...(extra.get(node.id) ?? [])];
    if (!mark && !children.length) return null;
    return { ...node, ...mark, children, ...(children.length && !mark && { expanded: true }) };
  }
  const windows = version.trees.windows.map((window) => {
    const trees = window.trees.map(keep).map((tree, at) => tree ?? (at === 0 ? { ...window.trees[0], children: [] } : null))
      .filter(Boolean);
    const removedTrees = (extra.get(window.id) ?? []).filter(({ kind }) => kind === 'tree');
    const removedItems = (extra.get(window.id) ?? []).filter(({ kind }) => kind !== 'tree');
    if (removedItems.length) trees[0] = { ...trees[0], children: [...trees[0].children, ...removedItems], expanded: true };
    return { ...window, trees: [...trees, ...removedTrees] };
  });
  return { ...version, trees: { windows } };
}

export { findItem };
