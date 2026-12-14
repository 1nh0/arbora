import { closedEntries, compareClosedPositions, findClosedItem } from '../shared/closed-history.js';
import { createFolder, createTab, createTree, createWindow, MAX_FOLDER_DEPTH } from '../shared/live-model.js';
import { findInWindows } from './tree-operations.js';
import { pageAddress } from '../shared/placeholder.js';

// The Closed tree describes the original slots, including items still closed. Convert a slot to an
// index in the current live list by skipping its vacant sibling slots.
function originalIndex(group, children, index, parentIds, parentNames) {
  if (index === undefined) return children.length;
  const vacant = new Set();
  const existing = new Set(children.map(({ id }) => id));
  for (const { node } of closedEntries(group.items)) {
    if (existing.has(node.id) || node.position?.length !== parentNames.length + 1) continue;
    const sameParent = parentNames.every((name, depth) =>
      node.parentIds?.[depth] && parentIds[depth] ? node.parentIds[depth] === parentIds[depth] : node.path?.[depth] === name);
    if (sameParent && node.position.at(-1) < index) vacant.add(node.position.at(-1));
  }
  return Math.max(0, Math.min(children.length, index - vacant.size));
}

function originalParent(state, window, { group, node, parents }) {
  const prefix = group.items.find((root) => root === parents[0])?.path ?? [];
  const path = node.path ?? [...prefix, ...parents.map(({ name }) => name)];
  const ancestorIds = [...(parents[0]?.parentIds ?? []), ...parents.map(({ id }) => id)];
  let children = window.trees;
  const parentIds = [];
  for (const [depth, name] of path.slice(0, MAX_FOLDER_DEPTH + 1).entries()) {
    const kind = depth ? 'folder' : 'tree';
    const id = node.parentIds?.[depth] ?? ancestorIds[depth];
    const original = id && findInWindows(state, id);
    let parent = children.find((child) => child.kind === kind &&
      (id ? child.id === id || child.restoredFrom === id : child.name === name));
    if (!parent && !depth && name === 'Default') parent = window.trees[0];
    if (!parent) {
      parent = depth ? createFolder(name) : createTree(name);
      if (id) {
        if (!original && !findClosedItem(state.closed.groups, id)) parent.id = id;
        else parent.restoredFrom = id;
      }
      const index = originalIndex(group, children, node.position?.[depth], parentIds, path.slice(0, depth));
      children.splice(depth ? index : Math.max(1, index), 0, parent);
    }
    parentIds.push(parent.restoredFrom ?? parent.id);
    children = parent.children;
  }
  if (!parentIds.length) {
    const tree = window.trees[0];
    return { children: tree.children, index: originalIndex(group, tree.children, node.position?.at(-1), [tree.id], [tree.name]) };
  }
  return { children, index: originalIndex(group, children, node.position?.at(-1), parentIds, path) };
}

function restoreNode(state, node, group, children, index, opened, failed, original) {
  if (node.kind === 'tab') {
    const native = opened.get(node.id);
    if (!native) {
      failed.push(node);
      return false;
    }
    const tab = createTab({
      url: pageAddress(native.pendingUrl || native.url) || node.url, title: native.title || node.title,
      restoredOrCopied: true, lastAccessed: native.lastAccessed,
    });
    tab.id = node.id;
    tab.customName = node.customName;
    children.splice(index, 0, tab);
    return true;
  }
  const existing = original && children.find((child) => child.id === node.id || child.restoredFrom === node.id);
  const folder = existing || { ...node, children: [] };
  if (!existing) {
    if (findInWindows(state, node.id)) folder.id = crypto.randomUUID();
    children.splice(index, 0, folder);
  }
  let next = folder.children.length;
  for (const child of node.children) {
    if (existing) next = originalIndex(group, folder.children, child.position?.at(-1), [...(node.parentIds ?? []), node.id],
      [...(node.path ?? []), node.name]);
    if (restoreNode(state, child, group, folder.children, next, opened, failed, original)) next++;
  }
  return !existing;
}

function removeItem(entry) {
  entry.nodes.splice(entry.nodes.indexOf(entry.node), 1);
}

function keepFailures(group, failed) {
  // Flatten only the unsuccessful tabs. Their saved paths still put them under the right Tree/folders
  // in Closed and allow a retry without reopening any successful tab.
  group.items.push(...failed);
  group.items.sort((a, b) => {
    if (!a.position || !b.position) return 0;
    return compareClosedPositions(a.position, b.position);
  });
}

export function restoreClosedItems(state, ids, window, opened, destination) {
  let next = destination?.index;
  for (const id of ids) {
    const entry = findClosedItem(state.closed.groups, id);
    const { node, group } = entry;
    if (node.kind === 'tab' && !opened.has(id)) continue;
    const { children, index } = destination ? { children: destination.children, index: next } : originalParent(state, window, entry);
    const failed = [];
    if (restoreNode(state, node, group, children, index, opened, failed, !destination) && destination) next++;
    removeItem(entry);
    keepFailures(group, failed);
  }
}

export function restoreClosedWindow(state, group, opened, placeholder) {
  const window = createWindow();
  window.id = group.closedWindow.id ?? window.id;
  if (group.closedWindow.name) window.name = group.closedWindow.name;
  const trees = group.items.filter(({ kind }) => kind === 'tree');
  if (trees[0]?.isDefault) window.trees = [];
  state.windows.push(window);
  const failed = [];
  for (const tree of trees) {
    restoreNode(state, tree, group, window.trees, window.trees.length, opened, failed, true);
  }
  if (placeholder) {
    const tab = createTab({ url: placeholder.pendingUrl || placeholder.url || '', title: placeholder.title ?? '', active: true });
    window.trees[0].children.push(tab);
    opened.set(tab.id, placeholder);
  }
  group.items = group.items.filter(({ kind }) => kind !== 'tree');
  keepFailures(group, failed);
  group.windowRef = window.id;
  delete group.closedWindow;
  return window;
}
