export const MAX_FOLDER_DEPTH = 16;
export const FOLDER_DEPTH_ERROR = "Can't go deeper than 16 folder levels.";

const DEFAULT_TREE_NAME = 'Default';
const ARBORA_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export function createLiveState() {
  return {
    windows: [],
    closed: { expanded: false, groups: [] },
    viewExpanded: { unread: false, duplicate: false, inactive: false, hibernated: false },
  };
}

export function createWindow() {
  const defaultTree = createTree(DEFAULT_TREE_NAME);
  defaultTree.isDefault = true;
  return { id: crypto.randomUUID(), expanded: false, active: null, trees: [defaultTree] };
}

export function createTree(name) {
  return {
    id: crypto.randomUUID(), kind: 'tree', name, isDefault: false,
    iconId: null, color: null, expanded: false, children: [],
  };
}

export function createFolder(name) {
  return { id: crypto.randomUUID(), kind: 'folder', name, expanded: false, children: [] };
}

export function createTab({ url, title, active = false, restoredOrCopied = false, lastAccessed, now = Date.now() }) {
  const tab = {
    id: crypto.randomUUID(), kind: 'tab', url, title, customName: null,
    openedAt: now, unread: !active && !restoredOrCopied,
    lastActiveAt: active && !restoredOrCopied ? now : null,
  };
  seedLastActive(tab, lastAccessed);
  return tab;
}

export function seedLastActive(tab, lastAccessed) {
  // --D-- IN2/LT14: use Vivaldi's lastAccessed only when Arbora has no saved time.
  if (tab.lastActiveAt == null && Number.isFinite(lastAccessed)) tab.lastActiveAt = lastAccessed;
}

export function activateTab(window, tabId, now = Date.now()) {
  const tab = findTab(window.trees, tabId);
  if (!tab) throw new Error('The active tab must belong to its window.');
  // IN2: the tab being left records the time it stopped being active.
  if (window.active && window.active !== tabId) deactivateTab(window, now);
  window.active = tabId;
  tab.unread = false;
  tab.lastActiveAt = now;
}

// IN2: stamp the window's active tab with the time it stops being active, then clear it.
export function deactivateTab(window, now = Date.now()) {
  const tab = window.active && findTab(window.trees, window.active);
  if (tab) tab.lastActiveAt = now;
  window.active = null;
}

// IN1/IN2: the active tab of a window is never inactive; its time counts as "now".
export function effectiveLastActiveAt(window, tab, now = Date.now()) {
  return window.active === tab.id ? now : tab.lastActiveAt;
}

// MW3: an unnamed window keeps its number even if windows before it have names.
export function windowTitles(windows) {
  return new Map(windows.map(({ id, name }, index) => [id, name || 'Window ' + (index + 1)]));
}

function findTab(nodes, tabId) {
  for (const node of nodes) {
    if (node.kind === 'tab') {
      if (node.id === tabId) return node;
      continue;
    }
    const tab = findTab(node.children, tabId);
    if (tab) return tab;
  }
}

export function visibleTrees(window) {
  const [defaultTree] = window.trees;
  return window.trees.length === 1 || defaultTree.children.length ? window.trees.slice() : window.trees.slice(1);
}

// Copy the live-state fields and check the whole change before it becomes visible or is saved.
// Callers pass normal-window state here. Private windows never enter the persistent model.
export function copyLiveState(state, previous = state) {
  const previousDefaults = new Map(previous.windows.map(({ id, trees }) => [id, trees[0]?.id]));
  const previousOwners = new Map([...previousDefaults].map(([windowId, treeId]) => [treeId, windowId]));
  const ids = new Set();
  const windows = copyList(state.windows, (window) => {
    if (window.incognito) throw new TypeError('Private windows cannot enter live storage.');
    const { id, name, expanded, active } = window;
    claimId(ids, id);
    const openTabs = new Map();
    const trees = copyList(window.trees, (tree, index) => {
      if (tree.kind !== 'tree' || tree.isDefault !== (index === 0)) {
        throw new Error('Each window must have one Default Tree in first position.');
      }
      if (previousOwners.has(tree.id) && (!tree.isDefault || previousOwners.get(tree.id) !== id)) {
        throw new Error('The Default Tree stays with its window.');
      }
      return copyNode(tree, 0, ids, openTabs);
    });
    const [defaultTree] = trees;
    if (!defaultTree || defaultTree.name !== DEFAULT_TREE_NAME ||
        (previousDefaults.has(id) && previousDefaults.get(id) !== defaultTree.id)) {
      throw new Error('The Default Tree stays with its window and cannot be renamed, replaced or removed.');
    }
    if (active !== null) {
      if (!openTabs.has(active)) throw new Error('The active tab must belong to its window.');
      if (openTabs.get(active).unread) throw new Error('The active tab must be read.');
    }
    // RS3: native tab strip order can differ from Tree order. Keep it using model IDs.
    const browserOrder = window.browserOrder === undefined ? undefined :
      [...new Set(copyList(window.browserOrder, string))].filter((tabId) => openTabs.has(tabId));
    return { id, ...(name != null && { name: string(name) }), expanded: flag(expanded), active, trees,
      ...(browserOrder && { browserOrder }) };
  });

  const { closed, viewExpanded } = state;
  return {
    windows,
    ...(Object.hasOwn(state, 'treeNameBoldDefault') && { treeNameBoldDefault: flag(state.treeNameBoldDefault) }),
    ...(Object.hasOwn(state, 'treeNameItalicDefault') && { treeNameItalicDefault: flag(state.treeNameItalicDefault) }),
    closed: { expanded: flag(closed.expanded), groups: copyList(closed.groups, (group) => copyClosedGroup(group, windows)) },
    viewExpanded: {
      unread: flag(viewExpanded.unread), duplicate: flag(viewExpanded.duplicate),
      inactive: flag(viewExpanded.inactive), hibernated: flag(viewExpanded.hibernated),
    },
  };
}

function copyNode(node, depth, ids, openTabs) {
  if (node.incognito) throw new TypeError('Private items cannot enter live storage.');
  const { id, kind } = node;
  claimId(ids, id);
  const copy = { id, kind };

  if (kind === 'tab') {
    if (node.children !== undefined) throw new Error('Tabs cannot contain other items.');
    copy.url = string(node.url);
    copy.title = string(node.title);
    copy.customName = nullableString(node.customName);
    if (openTabs) {
      copy.openedAt = time(node.openedAt);
      copy.unread = flag(node.unread);
      copy.lastActiveAt = node.lastActiveAt === null ? null : time(node.lastActiveAt);
      openTabs.set(id, copy);
    }
  } else {
    if (kind !== 'tree' && kind !== 'folder') throw new TypeError('Unknown node kind.');
    if (depth > MAX_FOLDER_DEPTH) throw new RangeError(FOLDER_DEPTH_ERROR);
    copy.name = string(node.name);
    copy.expanded = flag(node.expanded);
    if (node.restoredFrom !== undefined) {
      claimId(new Set(), node.restoredFrom);
      copy.restoredFrom = node.restoredFrom;
    }
    if (kind === 'tree') {
      if (node.nameFontWeight !== undefined) {
        if (!['default', 'bold', 'normal'].includes(node.nameFontWeight)) throw new TypeError('Invalid Tree name font.');
        copy.nameFontWeight = node.nameFontWeight;
      }
      if (node.nameFontStyle !== undefined) {
        if (!['default', 'italic', 'normal'].includes(node.nameFontStyle)) throw new TypeError('Invalid Tree name font.');
        copy.nameFontStyle = node.nameFontStyle;
      }
      copy.isDefault = flag(node.isDefault);
      copy.iconId = nullableString(node.iconId);
      copy.color = nullableString(node.color);
    }
    if (kind === 'folder' && ['custom', 'capture', 'follow'].includes(node.iconMode)) {
      copy.iconMode = node.iconMode;
      if (node.iconId) copy.iconId = string(node.iconId);
      if (typeof node.folderFavicon === 'string' && node.folderFavicon.length <= 43692 &&
          /^iVBORw0KGgo[A-Za-z0-9+/]*={0,2}$/.test(node.folderFavicon)) copy.folderFavicon = node.folderFavicon;
    }
    copy.children = copyList(node.children, (child) => {
      if (child.kind === 'tree') throw new Error('A Tree must be at the top level of a window.');
      return copyNode(child, depth + 1, ids, openTabs);
    });
  }

  if (!openTabs) {
    if (node.closedAt !== undefined) copy.closedAt = string(node.closedAt);
    if (node.path !== undefined) copy.path = copyList(node.path, string);
    if (node.parentIds !== undefined) copy.parentIds = copyList(node.parentIds, string);
    if (node.position !== undefined) {
      copy.position = copyList(node.position, (index) => {
        if (!Number.isSafeInteger(index) || index < 0) throw new TypeError('Expected a tree position.');
        return index;
      });
    }
    if (kind === 'tab' && node.vivaldiSessionId !== undefined) {
      copy.vivaldiSessionId = nullableString(node.vivaldiSessionId);
    }
  }
  return copy;
}

function copyClosedGroup(group, windows) {
  if (group.incognito) throw new TypeError('Private windows cannot enter live storage.');
  const { windowRef, closedWindow, expanded, items } = group;
  let owner;
  if (closedWindow) {
    owner = { closedWindow: { closedAt: string(closedWindow.closedAt) } };
    if (closedWindow.name != null) owner.closedWindow.name = string(closedWindow.name);
    if (closedWindow.id !== undefined) {
      claimId(new Set(), closedWindow.id);
      owner.closedWindow.id = closedWindow.id;
    }
    if (closedWindow.active !== undefined) owner.closedWindow.active = nullableString(closedWindow.active);
  } else {
    if (!windows.some(({ id }) => id === windowRef)) throw new Error('Unknown Closed section window.');
    owner = { windowRef };
  }
  return {
    ...owner,
    expanded: flag(expanded),
    ...(group.pathExpansion && { pathExpansion: {
      default: flag(group.pathExpansion.default),
      paths: Object.fromEntries(Object.entries(group.pathExpansion.paths).map(([key, expanded]) => [key, flag(expanded)])),
    } }),
    items: copyList(items, (node) => copyNode(node, node.kind === 'tree' ? 0 : 1, new Set())),
  };
}

function copyList(items, copy) {
  if (!Array.isArray(items)) throw new TypeError('Expected an ordered array.');
  return Array.from(items, copy);
}

function claimId(ids, id) {
  if (typeof id !== 'string' || !ARBORA_ID.test(id)) throw new TypeError('Expected an Arbora ID.');
  if (ids.has(id)) throw new Error('A window, Tree, folder or tab can occur only once.');
  ids.add(id);
}

function string(value) {
  if (typeof value !== 'string') throw new TypeError('Expected a string.');
  return value;
}

function nullableString(value) {
  return value === null ? null : string(value);
}

function flag(value) {
  if (typeof value !== 'boolean') throw new TypeError('Expected a boolean.');
  return value;
}

function time(value) {
  if (!Number.isFinite(value)) throw new TypeError('Expected a timestamp.');
  return value;
}
