import { closedGroupKeys, countClosedItems } from '../shared/closed-history.js';
import { visibleTrees, windowTitles } from '../shared/live-model.js';
import { viewTitles } from '../shared/tab-views.js';

// The one renderer input for the whole live model (Trees, folders, Default Tree, Closed).
// `context` is optional and only adds what the browser knows or what the panel can do:
//   currentWindow: id of this panel's window (TF/MW3 "this window" marker)
//   focusedWindow: model id of the focused browser window (CS3: only its header shows the blue dot)
//   hibernated:    { [tabId]: true } (DI5)
//   tabDisplay:    { [tabId]: { favIconUrl, discarded } } what the browser reports (NR5, NR7); discarded
//                  tabs are greyed out like `hibernated`
//   handlers(node): row handlers for a Tree, folder or tab (menus, rename, drag, close)
//   action(type, id, details): sends an action to the service worker (expand state, DI1)
//   windowMenu(window), closedMenu(): the right-click menu handlers of the window and Closed headers (CM5)
//   renameWindow(window): opens inline rename on a live window section header (MW3, FB2)
//   windowNames:   Map of window id to name, when `windows` is a filtered list (search keeps the real numbers)
//   windowCounts:  Map of window id to total tabs when search only shows matching rows (CS3)
//   highlight(node): words to highlight in the row's title, or nothing (SB3)
//   filtered:      `windows` come from a search: show their Trees as given (no Default Tree hiding)
export function presentLiveState({ windows, closed, viewExpanded, treeNameBoldDefault, treeNameItalicDefault }, icons, context = {}) {
  const { currentWindow, focusedWindow, handlers, action, filtered, highlight } = context;
  const windowNames = context.windowNames ?? windowTitles(windows);

  function decorate(node) {
    const enabled = node.kind === 'tree' || (node.iconMode === 'custom'
      ? context.folderIconPreferences?.arboraCustomFolderIcons : context.folderIconPreferences?.arboraFolderFavicons);
    const icon = enabled && (node.folderFavicon
      ? { type: 'image', mime: 'image/png', data: node.folderFavicon } : icons.get(node.iconId));
    return {
      kind: node.kind, color: node.color, title: node.name, icon, highlight: highlight?.(node),
      ...(node.kind === 'tree' && { nameFontWeight: node.nameFontWeight === 'bold' ||
        ((node.nameFontWeight ?? 'default') === 'default' && treeNameBoldDefault) ? 'bold' : 'normal',
      nameSlant: node.nameFontStyle === 'italic' || ((node.nameFontStyle ?? 'default') === 'default' && treeNameItalicDefault) ? 'italic' : 'normal' }),
    };
  }

  function present(node, activeId, live = true) {
    if (node.kind === 'tab') return presentTab(node, activeId, live, context);
    const children = node.children.map((child) => present(child, activeId, live));
    // DI3: a Tree always counts all its tabs; a folder counts its own tabs when expanded and every
    // tab in its subfolders when collapsed.
    const total = children.reduce((sum, child) => sum + (child.kind === 'tab' ? 1 : child.total), 0);
    const own = children.filter((child) => child.kind === 'tab').length;
    return {
      ...node, children, ...decorate(node),
      total, count: node.kind === 'folder' && node.expanded ? own : total,
      activeAncestor: children.some((child) => child.active || child.activeAncestor),
      ...(live && handlers?.(node)),
      ...(!live && context.closedHandlers?.(node)),
    };
  }

  const groupKeys = closedGroupKeys(closed.groups);
  return {
    windows: windows.map((window) => {
      const trees = (filtered ? window.trees : visibleTrees(window)).map((tree) => present(tree, window.active));
      return {
        ...window, title: windowNames.get(window.id), trees, active: window.id === focusedWindow,
        current: window.id === currentWindow,
        count: context.windowCounts?.get(window.id) ?? trees.reduce((total, tree) => total + tree.count, 0),
        onToggle: action && ((expanded) => action('expand', window.id, { expanded })),
        onContextMenu: context.windowMenu?.(window),
        onRename: context.renameWindow && (() => context.renameWindow(window)),
      };
    }),
    views: presentViews(viewExpanded, context, decorate),
    closed: {
      expanded: closed.expanded,
      showGroupHeaders: windowNames.size !== 1 ||
        (context.hasClosedWindowGroups ?? closed.groups.some((group) => group.closedWindow)),
      count: closed.groups.reduce((count, group) => count + countClosedItems(group.items), 0),
      onToggle: action && ((expanded) => action('expand-closed', undefined, { expanded })),
      onContextMenu: context.closedMenu?.(),
      groups: closed.groups.map((group, index) => {
        const key = group.key ?? groupKeys[index];
        const items = closedHierarchy(group, key, action).map((item) => present(item, undefined, false));
        return {
          ...group, items,
          count: countClosedItems(group.items),
          // CL2: a group whose window no longer exists stays visible; it has no number to show.
          title: group.closedWindow ? closedWindowTitle(group.closedWindow) :
            windowNames.get(group.windowRef) ?? 'Closed window',
          onToggle: action && ((expanded) => action('expand-closed-group', undefined, { key, expanded })),
          ...(group.closedWindow && context.closedWindowHandlers?.(key)),
        };
      }),
    },
  };
}

function presentViews(expanded, context, decorate) {
  const { tabViews, viewVisibility, viewHandlers, viewMenu, action, isGroupExpanded, setGroupExpanded } = context;
  if (!tabViews) return [];

  function row(view, { node, path, activeId, age }, group) {
    return {
      ...presentTab(node, activeId, true, { ...context, handlers: undefined }),
      ...viewHandlers(node, view, group),
      pathText: path.join(' › '),
      ...(age !== undefined && { ageText: `${age} d` }),
    };
  }

  // Project the filtered rows onto their original ancestors. Presentation-only
  // branches have no live item ID, drag target or editing handlers.
  function hierarchy(view, entries, rows, scope) {
    const roots = [], branches = new Map();
    entries.forEach(({ ancestors }, index) => {
      let children = roots;
      for (const node of ancestors) {
        let branch = branches.get(node);
        if (!branch) {
          const key = JSON.stringify([scope, node.kind, node.id]);
          branch = { ...decorate(node), key, children: [], count: 0, ids: [],
            expanded: context.filtered || (context.branchExpanded?.(key) ?? true),
            onToggle: (open) => { if (!context.filtered) context.setBranchExpanded?.(key, open); } };
          branches.set(node, branch);
          children.push(branch);
          if (view === 'hibernated' && node.kind !== 'window') {
            branch.onContextMenu = event => context.branchMenu?.(event, branch, context.filtered);
          }
        }
        branch.count++;
        branch.ids.push(rows[index].id);
        children = branch.children;
      }
      delete rows[index].pathText;
      children.push(rows[index]);
    });
    return roots;
  }

  return Object.entries(viewTitles).flatMap(([key, title]) => {
    if (!viewVisibility[key] || !tabViews[key].length) return [];
    const groups = key === 'duplicate' ? tabViews[key].map((group) => ({
      title: group.first.title || group.first.url,
      url: group.first.url,
      favIconUrl: context.tabDisplay?.[group.first.id]?.favIconUrl,
      expanded: isGroupExpanded?.(group.key) === true,
      onToggle(isExpanded) {
        setGroupExpanded?.(group.key, isExpanded);
      },
      count: `${group.rows.length} ${group.rows.length === 1 ? 'tab' : 'tabs'}`,
      rows: group.rows.map((entry) => row(key, entry, group)),
    })) : undefined;
    if (groups && context.folderIconPreferences?.duplicateTree) {
      groups.forEach((group, i) => {
        const source = tabViews.duplicate[i];
        group.branches = hierarchy(key, source.rows, group.rows, ['duplicate', source.first.id]);
        if (context.filtered) { group.expanded = true; group.onToggle = undefined; }
      });
    }
    const rows = groups ? groups.flatMap((group) => group.rows) : tabViews[key].map((entry) => row(key, entry));
    return [{
      ...(key === 'hibernated' && context.folderIconPreferences?.hibernatedTree &&
        { branches: hierarchy(key, tabViews[key], rows, key) }),
      key, title, groups, rows, expanded: expanded?.[key], count: rows.length,
      onToggle: (value) => action('expand-view', undefined, { key, expanded: value }),
      onContextMenu: viewMenu(key, rows.map(({ id }) => id)),
    }];
  });
}

function closedWindowTitle({ closedAt, name }) {
  const date = new Date(closedAt);
  return (name || 'Window') + ' · closed ' + date.toLocaleDateString() + ', ' +
    date.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
}

// Closed tabs are stored one by one with the path they had (names, ids and positions of the Trees and
// folders above them, NR3). Rebuild that hierarchy so they show in their original place (CL1).
function closedHierarchy(group, key, action) {
  const roots = [];
  function findParent(siblings, id, name, kind, position) {
    let parent = siblings.find((node) => node.kind === kind &&
      (id && node.id ? node.id === id : node.name === name));
    if (!parent) {
      parent = { id, name, kind, slot: position, children: [], virtual: true };
      siblings.push(parent);
    } else if (parent.slot === undefined) parent.slot = position;
    return parent;
  }

  function add(siblings, item, position) {
    if (item.kind === 'tab') {
      siblings.push({ ...item, slot: position });
      return;
    }
    const parent = findParent(siblings, item.id, item.name, item.kind, position);
    const { children, ...fields } = item;
    Object.assign(parent, fields, { virtual: false });
    children.forEach((child, index) => add(parent.children, child, child.position?.at(-1) ?? index));
  }

  for (const item of group.items) {
    let siblings = roots;
    const ancestors = [];
    for (const [depth, name] of (item.path ?? []).entries()) {
      const id = item.parentIds?.[depth];
      const parent = findParent(siblings, id, name, depth ? 'folder' : 'tree', item.position?.[depth]);
      ancestors.push(id ?? name);
      if (parent.virtual) {
        const pathKey = JSON.stringify(ancestors);
        parent.expanded = group.pathExpansion?.paths[pathKey] ?? group.pathExpansion?.default ?? false;
        parent.onToggle = action && ((expanded) => action('expand-closed-path', undefined, { key, pathKey, expanded }));
      }
      siblings = parent.children;
    }
    add(siblings, item, item.position?.at(-1));
  }
  function order(nodes) {
    nodes.sort((a, b) => (a.slot ?? Infinity) - (b.slot ?? Infinity));
    for (const node of nodes) if (node.children) order(node.children);
    return nodes;
  }
  return order(roots);
}

function presentTab(node, activeId, live, { hibernated = {}, tabDisplay = {}, handlers, closedHandlers, highlight }) {
  const { favIconUrl, discarded } = tabDisplay[node.id] ?? {};
  return {
    ...node, title: node.customName ?? (node.title || node.url), active: node.id === activeId, favIconUrl,
    hibernated: live && Boolean(hibernated[node.id] || discarded), highlight: highlight?.(node),
    ...(live && handlers?.(node)),
    ...(!live && closedHandlers?.(node)),
  };
}

// SB3 list mode: matching tabs as normal rows with the path under the title. `results` is what
// listSearchResults returns.
export function presentSearchList({ open, closed }, context = {}) {
  const row = (live) => ({ node, path, activeId }) =>
    ({ ...presentTab(node, activeId, live, context), pathText: path.join(' › '), closedRow: !live });
  return [...open.map(row(true)), ...closed.map(row(false))];
}
