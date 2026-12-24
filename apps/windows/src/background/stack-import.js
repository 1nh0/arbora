// #72: Import native stacks. Vivaldi's stacks are tab groups (groupId); Workspaces are not exposed.
// Each window gets one Tree, "Imported from Vivaldi", with a folder per stack in Vivaldi's tab order and the
// other tabs directly in the Tree. Tab nodes are moved, never recreated, so every native binding stays valid
// and no tab is opened, closed or moved in Vivaldi.
import { createFolder, createTree } from '../shared/live-model.js';
import { findNode, tabsInOrder } from './tree-operations.js';

export const IMPORT_TREE_NAME = 'Imported from Vivaldi';
export const NAME_LIMIT = 128;

export function hostOf(url) {
  try {
    const { protocol, hostname } = new URL(url);
    return /^(https?|ftp):$/.test(protocol) ? hostname.replace(/^www\./, '') : '';
  } catch {
    return '';
  }
}

// A renamed stack keeps its name. Vivaldi doesn't expose the name it shows for the others, so they take the
// website all their tabs share, else the first tab's website, else the first tab's title.
export function stackName(title, nodes) {
  const named = typeof title === 'string' ? title.trim() : '';
  if (named) return { name: named.slice(0, NAME_LIMIT), named: true };
  const hosts = nodes.map((node) => hostOf(node.url));
  const shared = hosts[0] && hosts.every((host) => host === hosts[0]) ? hosts[0] : '';
  const name = shared || hosts.find(Boolean) || String(nodes[0]?.customName || nodes[0]?.title || '').trim().slice(0, 40) || 'Stack';
  return { name, named: false };
}

export function cleanName(value, fallback) {
  const name = typeof value === 'string' ? value.trim() : '';
  return name ? name.slice(0, NAME_LIMIT) : fallback;
}

/**
 * `windows`: [{ id (model), title, trees (model), entries: [{ nativeId, nodeId, groupId }] }] in panel order,
 * entries in Vivaldi's tab order. `groups`: Map of groupId to Vivaldi's title.
 * Returns the preview, `blocked` when the model and Vivaldi don't agree yet.
 */
export const CATCHING_UP = 'Arbora is still catching up with the tabs open in Vivaldi. Try again in a moment.';

// The window's tab nodes by ID, and whether Vivaldi's tabs and the model's tab nodes are the same set.
export function windowTabs(window) {
  const nodes = new Map([...tabsInOrder(window.trees)].map((node) => [node.id, node]));
  const listed = window.entries.map((entry) => entry.nodeId);
  const settled = !listed.some((id) => !id) && new Set(listed).size === listed.length && listed.length === nodes.size &&
    listed.every((id) => nodes.has(id));
  return { nodes, listed, settled };
}

export function planStackImport(windows, groups) {
  let blocked = null;
  const planned = windows.map((window) => {
    const { nodes, listed, settled } = windowTabs(window);
    if (!settled) blocked ??= CATCHING_UP;
    const order = [];
    const stacks = new Map();
    for (const entry of window.entries) {
      const stack = Number.isSafeInteger(entry.groupId) && entry.groupId >= 0 ? String(entry.groupId) : null;
      if (!stack) { order.push({ nodeId: entry.nodeId }); continue; }
      if (!stacks.has(stack)) { const item = { key: stack, nodeIds: [] }; stacks.set(stack, item); order.push(item); }
      stacks.get(stack).nodeIds.push(entry.nodeId);
    }
    for (const stack of stacks.values()) {
      Object.assign(stack, stackName(groups.get(Number(stack.key)), stack.nodeIds.map((id) => nodes.get(id)).filter(Boolean)));
    }
    const [dynamic, ...trees] = window.trees;
    return {
      id: window.id, title: window.title, order, tabs: listed.length,
      stacks: [...stacks.values()].map(({ key, name, named, nodeIds }) => ({ key, name, named, count: nodeIds.length })),
      loose: order.filter((item) => item.nodeId).length,
      removedTrees: trees.length,
      fresh: !trees.length && !(dynamic?.children ?? []).some((child) => child.kind !== 'tab'),
    };
  });
  const sum = (key) => planned.reduce((total, window) => total + window[key], 0);
  return {
    blocked: blocked ?? (sum('tabs') ? null : 'Vivaldi did not report any open tabs.'),
    windows: planned,
    tabs: sum('tabs'), loose: sum('loose'), removedTrees: sum('removedTrees'),
    stacks: planned.reduce((total, window) => total + window.stacks.length, 0),
    fresh: planned.every((window) => window.fresh),
  };
}

// What the preview showed; an apply refuses when a second read gives anything else.
export async function planToken(plan) {
  const shape = plan.windows.map(({ id, order, removedTrees, stacks }) =>
    [id, removedTrees, order.map((item) => item.nodeId ?? [item.key, item.nodeIds]), stacks.map(({ key, name }) => [key, name])]);
  const bytes = new TextEncoder().encode(JSON.stringify(shape));
  return [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))].map((b) => b.toString(16).padStart(2, '0')).join('');
}

// Rebuilds each planned window of `draft`: Dynamic (kept, emptied) and the one imported Tree.
// `names`: optional renames by stack key. Returns the new Tree IDs.
export function applyStackImport(draft, plan, names = {}) {
  const treeIds = [];
  for (const planned of plan.windows) {
    const window = draft.windows.find(({ id }) => id === planned.id);
    if (!window) throw new Error('A window closed. Preview again.');
    const take = (id) => {
      const node = findNode(window.trees, id)?.node;
      if (node?.kind !== 'tab') throw new Error('The tabs changed. Preview again.');
      return node;
    };
    const tree = createTree(IMPORT_TREE_NAME);
    tree.expanded = true;
    const byKey = new Map(planned.stacks.map((stack) => [stack.key, stack]));
    tree.children = planned.order.map((item) => {
      if (item.nodeId) return take(item.nodeId);
      const folder = createFolder(cleanName(names[item.key], byKey.get(item.key)?.name ?? 'Stack'));
      folder.children = item.nodeIds.map(take);
      return folder;
    });
    const [dynamic] = window.trees;
    dynamic.children = [];
    window.trees = [dynamic, tree];
    window.expanded = true;
    treeIds.push(tree.id);
  }
  return treeIds;
}
