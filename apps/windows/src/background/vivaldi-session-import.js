// #75: Import a Vivaldi session. Vivaldi doesn't tell extensions about Workspaces, but a session it saved
// knows each tab's Workspace and stack. Its tabs are matched to the tabs open now by address, in order, and
// each open window is rebuilt: one Tree per Workspace (in Vivaldi's order), each stack as a folder, in Vivaldi's
// tab order. Dynamic keeps the tabs that are in no Workspace or not in the session. Tab nodes are moved, never
// recreated, so every native binding stays valid, and nothing is opened, closed or moved in Vivaldi.
import { createFolder, createTree } from '../shared/live-model.js';
import { findNode, tabsInOrder } from './tree-operations.js';
import { isStandardEmoji, maxIconSize, readTreeIcons, saveTreeIcon } from '../shared/tree-icons.js';

export const NAME_LIMIT = 128;

export function hostOf(url) {
  try {
    const { protocol, hostname } = new URL(url);
    return /^(https?|ftp):$/.test(protocol) ? hostname.replace(/^www\./, '') : '';
  } catch {
    return '';
  }
}

// A renamed stack keeps its name. The session file doesn't hold the name Vivaldi shows for the others, so they
// take the website all their tabs share, else the first tab's website, else the first tab's title.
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

export const CATCHING_UP = 'Arbora is still catching up with the tabs open in Vivaldi. Try again in a moment.';

// The window's tab nodes by ID, and whether Vivaldi's tabs and the model's tab nodes are the same set.
export function windowTabs(window) {
  const nodes = new Map([...tabsInOrder(window.trees)].map((node) => [node.id, node]));
  const listed = window.entries.map((entry) => entry.nodeId);
  const settled = !listed.some((id) => !id) && new Set(listed).size === listed.length && listed.length === nodes.size &&
    listed.every((id) => nodes.has(id));
  return { nodes, listed, settled };
}

const LIMITS = { tabs: 10000, workspaces: 1000, url: 8192, text: 1024 };
const DYNAMIC = '';

const bounded = (value, limit) => (typeof value === 'string' && value.length <= limit ? value : null);

// A Workspace's icon as a Tree can show it: one of Arbora's standard emoji, else Vivaldi's SVG icon.
// The SVG is shown as an image, which never runs scripts; currentColor has no color there, so it takes grey.
function workspaceIcon(emoji, icon) {
  const text = bounded(emoji, 32)?.trim();
  if (text && isStandardEmoji(text)) return { emoji: text };
  let svg = bounded(icon, maxIconSize)?.trim();
  if (!svg?.startsWith('<svg')) return null;
  svg = svg.replaceAll('currentColor', '#5A5A5A');
  if (!svg.includes('xmlns=')) svg = svg.replace('<svg', '<svg xmlns="http://www.w3.org/2000/svg"');
  return { svg };
}

// What Settings sent: the parsed session, kept only as far as it is well formed.
export function sessionFromMessage(value) {
  const session = value && typeof value === 'object' ? value : {};
  const tabs = (Array.isArray(session.tabs) ? session.tabs : []).slice(0, LIMITS.tabs).flatMap((tab) => {
    const url = bounded(tab?.url, LIMITS.url);
    if (!url) return [];
    const workspace = typeof tab.workspace === 'string' && /^\d{1,20}$/.test(tab.workspace) ? tab.workspace : null;
    return [{
      url, workspace,
      group: bounded(tab.group, 128),
      groupTitle: bounded(tab.groupTitle, LIMITS.text)?.trim().slice(0, NAME_LIMIT) || null,
      customName: bounded(tab.customName, LIMITS.text)?.trim() || null,
    }];
  });
  const workspaces = (Array.isArray(session.workspaces) ? session.workspaces : []).slice(0, LIMITS.workspaces)
    .filter((workspace) => typeof workspace?.key === 'string' && /^\d{1,20}$/.test(workspace.key))
    .map(({ key, name, emoji, icon }) => ({ key, name: bounded(name, LIMITS.text)?.trim().slice(0, NAME_LIMIT) ?? '', icon: workspaceIcon(emoji, icon) }));
  return { title: bounded(session.title, LIMITS.text)?.trim() || 'Vivaldi session', tabs, workspaces };
}

// The same page: the fragment (#…) doesn't tell tabs apart.
const pageKey = (url) => String(url ?? '').replace(/#.*$/, '');

/**
 * `windows`: as for planStackImport. `session`: from sessionFromMessage. Returns the preview:
 * { blocked, title, windows: [{ id, title, tabs, matched, trees: [{ key, name, tabs, stacks, order }],
 *   dynamic: { tabs, stacks, order }, customNames, removedTrees }], tabs, matched, sessionTabs, trees, removedTrees, stacks }.
 */
export function planSessionImport(windows, session) {
  let blocked = null;
  // Each page's tabs in the session, in its order; an open tab takes the first one not taken yet.
  const queues = new Map();
  for (const tab of session.tabs) {
    const key = pageKey(tab.url);
    (queues.get(key) ?? queues.set(key, []).get(key)).push(tab);
  }
  const named = new Map(session.workspaces.map(({ key, name, icon }, index) => [key, { name, icon, index }]));
  const unnamed = [];
  const workspaceName = (key) => {
    const name = named.get(key)?.name;
    if (name) return name;
    if (!unnamed.includes(key)) unnamed.push(key);
    return `Workspace ${unnamed.indexOf(key) + 1}`;
  };
  const planned = windows.map((window) => {
    const { nodes, listed, settled } = windowTabs(window);
    if (!settled) blocked ??= CATCHING_UP;
    const places = new Map(); // workspace key (DYNAMIC for none) -> { order, stacks }
    const place = (key) => places.get(key) ?? places.set(key, { order: [], stacks: new Map() }).get(key);
    const customNames = [];
    let matched = 0;
    for (const nodeId of listed) {
      const node = nodes.get(nodeId);
      const found = node && queues.get(pageKey(node.url))?.shift();
      if (found) matched += 1;
      if (found?.customName && !node.customName) customNames.push([nodeId, found.customName]);
      const target = place(found?.workspace ?? DYNAMIC);
      if (!found?.group) { target.order.push({ nodeId }); continue; }
      const key = `${found.workspace ?? DYNAMIC}|${found.group}`;
      if (!target.stacks.has(key)) {
        const stack = { key, title: found.groupTitle, nodeIds: [] };
        target.stacks.set(key, stack);
        target.order.push(stack);
      }
      target.stacks.get(key).nodeIds.push(nodeId);
    }
    const describe = (key, { order, stacks }) => {
      for (const stack of stacks.values()) {
        Object.assign(stack, stackName(stack.title, stack.nodeIds.map((id) => nodes.get(id)).filter(Boolean)));
      }
      return {
        key, order,
        tabs: order.reduce((total, item) => total + (item.nodeId ? 1 : item.nodeIds.length), 0),
        stacks: [...stacks.values()].map(({ key: stack, name, named: renamed, nodeIds }) => ({ key: stack, name, named: renamed, count: nodeIds.length })),
      };
    };
    // Workspaces in Vivaldi's order; any it didn't name follow in the order their tabs come.
    const keys = [...places.keys()].filter((key) => key !== DYNAMIC)
      .sort((a, b) => (named.get(a)?.index ?? Infinity) - (named.get(b)?.index ?? Infinity));
    return {
      id: window.id, title: window.title, tabs: listed.length, matched, customNames,
      trees: keys.map((key) => ({ ...describe(key, places.get(key)), name: workspaceName(key), icon: named.get(key)?.icon ?? null })),
      dynamic: describe(DYNAMIC, places.get(DYNAMIC) ?? { order: [], stacks: new Map() }),
      removedTrees: Math.max(0, window.trees.length - 1),
    };
  });
  const sum = (pick) => planned.reduce((total, window) => total + pick(window), 0);
  const tabs = sum((window) => window.tabs);
  const matched = sum((window) => window.matched);
  if (!blocked && !tabs) blocked = 'Vivaldi did not report any open tabs.';
  if (!blocked && !matched) blocked = 'None of the open tabs are in this session. In Vivaldi, save your open tabs as a session, then pick it here.';
  return {
    blocked, title: session.title, windows: planned, tabs, matched, sessionTabs: session.tabs.length,
    trees: sum((window) => window.trees.length), removedTrees: sum((window) => window.removedTrees),
    stacks: sum((window) => window.trees.reduce((total, tree) => total + tree.stacks.length, window.dynamic.stacks.length)),
  };
}

export async function sessionPlanToken(plan) {
  const shape = plan.windows.map(({ id, removedTrees, customNames, trees, dynamic }) => [id, removedTrees, customNames,
    [dynamic, ...trees].map(({ key, name, order }) => [key, name ?? null, order.map((item) => item.nodeId ?? [item.key, item.name, item.nodeIds])])]);
  const bytes = new TextEncoder().encode(JSON.stringify(shape));
  return [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))].map((b) => b.toString(16).padStart(2, '0')).join('');
}

// The Tree icon ID for each planned Workspace icon, by Workspace key. An SVG is stored as an uploaded Tree icon,
// reusing a stored copy that is the same image. Runs only when importing, so a cancelled preview stores nothing.
export async function workspaceIconIds(plan, store = { readTreeIcons, saveTreeIcon }) {
  const ids = {};
  const toBase64 = (text) => {
    const bytes = new TextEncoder().encode(text);
    let binary = '';
    for (let at = 0; at < bytes.length; at += 0x8000) binary += String.fromCharCode(...bytes.subarray(at, at + 0x8000));
    return btoa(binary);
  };
  let stored;
  for (const tree of plan.windows.flatMap((window) => window.trees)) {
    if (!tree.icon || Object.hasOwn(ids, tree.key)) continue;
    if (tree.icon.emoji) { ids[tree.key] = 'emoji-' + tree.icon.emoji; continue; }
    const data = toBase64(tree.icon.svg);
    stored ??= [...(await store.readTreeIcons()).values()];
    const same = stored.find((icon) => icon.type === 'image' && icon.mime === 'image/svg+xml' && icon.data === data);
    ids[tree.key] = same?.id ?? await store.saveTreeIcon(`${tree.name} (Vivaldi)`, 'image/svg+xml', data);
    if (!same) stored.push({ id: ids[tree.key], type: 'image', mime: 'image/svg+xml', data });
  }
  return ids;
}

// Rebuilds each planned window of `draft`. `names`: optional Tree names, `iconIds`: Tree icons, by Workspace key.
// Returns the new Tree IDs.
export function applySessionImport(draft, plan, names = {}, iconIds = {}) {
  const treeIds = [];
  for (const planned of plan.windows) {
    const window = draft.windows.find(({ id }) => id === planned.id);
    if (!window) throw new Error('A window closed. Preview again.');
    const take = (id) => {
      const node = findNode(window.trees, id)?.node;
      if (node?.kind !== 'tab') throw new Error('The tabs changed. Preview again.');
      return node;
    };
    const build = (order) => order.map((item) => {
      if (item.nodeId) return take(item.nodeId);
      const folder = createFolder(item.name);
      folder.children = item.nodeIds.map(take);
      return folder;
    });
    // Take every node before any Tree changes, so a failure leaves the draft as it was.
    const dynamicChildren = build(planned.dynamic.order);
    const trees = planned.trees.map((plannedTree) => {
      const tree = createTree(cleanName(names[plannedTree.key], plannedTree.name));
      tree.iconId = iconIds[plannedTree.key] ?? null;
      tree.children = build(plannedTree.order);
      return tree;
    });
    for (const [nodeId, customName] of planned.customNames) {
      const node = take(nodeId);
      if (!node.customName) node.customName = customName;
    }
    const [dynamic] = window.trees;
    dynamic.children = dynamicChildren;
    window.trees = [dynamic, ...trees];
    window.expanded = true;
    treeIds.push(...trees.map((tree) => tree.id));
  }
  return treeIds;
}
