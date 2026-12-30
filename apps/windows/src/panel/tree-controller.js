import { findItem } from '../shared/tree-actions.js';
import { countTabs, findClosedItem } from '../shared/closed-history.js';
import { askText, beginRename, confirmAction, confirmTabAction, copyText, restoreChoice, showContextMenu } from './feedback.js';
import { openIconWindow } from './icon-window.js';
import { renderNoMatches, renderSearchList, renderTreeLayout } from './tree-layout.js';
import { panelId, panelLifecycle, panelMark } from './timing-client.js';
import { presentLiveState, presentSearchList } from './live-layout.js';
import { filterLiveState, listSearchResults, nodeMatches } from '../shared/search.js';
import { windowTitles } from '../shared/live-model.js';
import { canRenameOnDoubleClick, middleClickAction } from '../shared/click-actions.js';
import { needsConfirmation, normalizePreferences, normalizeViewVisibility, readPreferences, watchPreferences } from '../shared/settings-preferences.js';
import { collectTabViews, duplicateKey } from '../shared/tab-views.js';
import { DEFAULT_TREE_LABEL, withDefaultTreeLabel } from '../shared/default-tree-label.js';
import {
  closeFolderDialog, closedItemMenu, closedMenu, closedWindowMenu, treesMenu, folderMenu, selectionMenu, tabMenu, treeMenu, windowMenu,
  viewHeaderMenu, viewSelectionMenu, viewTabMenu, viewsEntry, syncedDeviceMenu, syncedItemMenu, syncedSelectionMenu,
} from './context-menus.js';
import { readTreeIcons } from '../shared/tree-icons.js';
import { restoreWords, syncedPartTree } from '../shared/synced-restore.js';
import { autoSaveKey } from '../shared/session-store.js';
import { connectTreeDrag } from './tree-drag.js';
import { createTreeSelection } from './tree-selection.js';
import { openMovePicker } from './move-picker.js';
import { reclaimEdit } from './edit-claim.js';
import { updatedSince } from '../sync/sync-presentation.js';
import { requestLiveState } from '../shared/live-client.js';

export function updatedText(timestamp, now = Date.now()) {
  return '· ' + updatedSince(timestamp, now);
}

function syncedNode(node, device, icons, expansion, handlers, folderIconPreferences, searching) {
  const id = `${device.filename}:${node.id}`;
  const title = node.kind === 'tab' ? node.customName ?? (node.title || node.url)
    : node.kind === 'tree' && node.isDefault ? DEFAULT_TREE_LABEL : node.name;
  const children = node.children?.map((child) => syncedNode(child, device, icons, expansion, handlers, folderIconPreferences, searching)) ?? [];
  const showIcon = node.kind === 'tree' || (node.kind === 'folder' && (node.iconMode === 'custom'
    ? folderIconPreferences.arboraCustomFolderIcons : folderIconPreferences.arboraFolderFavicons));
  const entry = showIcon ? icons[node.iconId] : undefined;
  const icon = entry?.emoji ? { type: 'emoji', text: entry.emoji } : entry?.data
    ? { type: 'image', mime: entry.mime, data: entry.data } : undefined;
  const expanded = node.kind === 'tab' ? undefined : expansion[id] ?? searching;
  const total = countTabs(node.children ?? []);
  const count = node.kind === 'folder' && expanded ? (node.children ?? []).filter(({ kind }) => kind === 'tab').length : total;
  const favicon = node.kind === 'tab' && device.document?.tabFavicons?.[node.faviconId];
  const item = {
    ...node, id, sourceId: node.id, title, children, count, total,
    ...(favicon && { syncedFavicon: 'data:image/png;base64,' + favicon }),
    ...(node.kind !== 'tab' && { icon }),
    ...(node.kind === 'tree' && { nameFontWeight: node.nameFontWeight === 'bold' ||
      ((node.nameFontWeight ?? 'default') === 'default' && device.document?.treeNameBoldDefault) ? 'bold' : 'normal',
    nameSlant: node.nameFontStyle === 'italic' || ((node.nameFontStyle ?? 'default') === 'default' && device.document?.treeNameItalicDefault) ? 'italic' : 'normal' }),
    ...(node.kind !== 'tab' && { expanded }),
  };
  return { ...item, ...handlers(item, device, node) };
}

function matchingSyncedNodes(nodes, words, options, above = []) {
  return nodes.map((node) => {
    const children = node.kind === 'tab' ? [] : matchingSyncedNodes(node.children, words, options, [...above, node.name]);
    const match = node.kind === 'tab' && nodeMatches(node, words, options, above);
    const ownMatch = node.kind !== 'tab' && nodeMatches(node, words, options, above);
    if (!match && !ownMatch && !children.length) return null;
    return { ...node, children };
  }).filter(Boolean);
}

function syncedListRows(nodes, words, options, deviceName) {
  const rows = [];
  function walk(items, path) {
    for (const node of items) {
      if (node.kind === 'tab') {
        if (!nodeMatches(node, words, options, path)) continue;
        rows.push({ ...node, title: node.customName ?? (node.title || node.url), pathText: ['Synced', deviceName, ...path].join(' › '),
          favIconUrl: undefined, draggable: false });
      } else walk(node.children ?? [], [...path, node.name]);
    }
  }
  walk(nodes, []);
  return rows;
}

export function connectTrees(target, newTree, showMessage, search, jumpActive, restoringNote, saveSession,
  { id: windowId, incognito }) {
  let connectReason = 'initial-document-connection';
  let port;
  let snapshot;
  let lastShownText; // the state as the background sent it, before the Default Tree is relabelled
  let renderVersion = 0;
  let editing = false;
  let pendingRename;
  let dirty = false;
  let stopped = false;
  const { ids: selection, select, modify } = createTreeSelection();
  let selectingClosed = false;
  let picker;
  let treeIcons = new Map();
  let folderIconPreferences = normalizePreferences();
  let folderRequest;
  let nextAck = 0;
  const sessionRequests = new Map();
  let confirmingDuplicate = false;
  let confirmingDelete = false;
  let confirmingClose = false;
  // SE3: a new search (text or options) expands the folders on the path to its matches, once.
  let expandForSearch = false;
  // SV3: one setting for all panels, kept in storage ('views').
  let views = normalizeViewVisibility();
  // Layout CS7: the Trees heading's expanded state, one for all panels, kept in storage ('treesExpanded').
  let treesExpanded = false;
  const branchMemory = new Map();
  const branchPrefix = 'arboraViewBranchV1:';
  function branchExpanded(key) {
    if (!incognito) try { return localStorage.getItem(branchPrefix + key) !== '0'; } catch {}
    return branchMemory.get(key) ?? true;
  }
  function setBranchExpanded(key, open) {
    branchMemory.set(key, open);
    if (!incognito) try { localStorage.setItem(branchPrefix + key, open ? '1' : '0'); } catch {}
  }
  function branchMenu(event, branch, filtered) {
    const count = branch.ids.length;
    function expand(open) {
      function visit(node) {
        if (node.kind === 'tab') return;
        setBranchExpanded(node.key, open);
        node.children.forEach(visit);
      }
      visit(branch);
      render();
    }
    showContextMenu(event, [
      { label: 'Wake ' + count + (count === 1 ? ' Tab' : ' Tabs'), run: () => wakeTabs(branch.ids) },
      { label: 'Expand All', run: filtered ? undefined : () => expand(true) },
      { label: 'Collapse All', run: filtered ? undefined : () => expand(false) },
    ]);
  }
  const groupExpansion = new Map();
  const groupPrefix = 'arboraDuplicateExpandedV1:';
  const isGroupExpanded = key => {
    if (incognito) return groupExpansion.get(key) === true;
    try { return localStorage.getItem(groupPrefix + key) === '1'; } catch { return groupExpansion.get(key) === true; }
  };
  const setGroupExpanded = (key, expanded) => {
    groupExpansion.set(key, expanded);
    if (!incognito) try { localStorage.setItem(groupPrefix + key,expanded?'1':'0'); } catch { /* page only */ }
  };
  window.addEventListener('storage', event => {
    if (!incognito && (event.key?.startsWith(groupPrefix) || event.key?.startsWith(branchPrefix))) render();
  });
  let { inactiveDays } = normalizePreferences();
  let inactiveTimer;
  let viewClickTimer;
  let pendingReveal;
  // PW1: Open in Private Window shows only when Arbora is allowed in private windows.
  let allowPrivate = false;
  // Session Management Layout ED11: the Edit view lock, as the worker reports it, and this panel's own claim
  // (sent again after a reconnect, for example when the worker restarted).
  let editLock = null;
  let editLockListener;
  let editClaim = null;
  let editClaimLost;
  let syncConnected;
  let syncAvailable = false;
  let syncDevices = [];
  let syncExpanded = false;
  // Search starts fully expanded. Manual toggles last only until the next query.
  let searchExpansion = {};
  let syncSectionVisible = false;
  let selectionDomain = 'local';

  function syncVisibility() {
    const query = search?.query();
    const expanded = query ? (searchExpansion.section ?? true) : syncExpanded;
    const visible = syncAvailable && syncDevices.length > 0 && views.syncedTabs && expanded &&
      syncSectionVisible && !document.hidden && (!query || query.options.synced);
    void ask({ type: 'sync-visibility', visible }).catch(() => {});
  }

  function syncToggleView(key, value) {
    toggleView(key, value);
    if (key === 'syncedTabs') {
      views = { ...views, syncedTabs: value };
      syncVisibility();
      render();
    }
  }

  function setSyncAvailability(connected) {
    syncAvailable = connected;
    search?.setSyncConnected(connected);
    syncVisibility();
    render();
  }

  function setSyncDevices(devices) {
    syncDevices = Array.isArray(devices) ? devices : [];
    syncVisibility();
    render();
  }

  function send(type, id, details) {
    // Debug timing log (measurement build): a click on a tab row, and whether it was dropped here.
    if (type === 'connect') panelMark('panel: connecting to the worker');
    if (type === 'activate-tab') {
      panelMark('panel: click on a tab row', { ...(!port && { ignored: 'not connected' }), ...(snapshot?.restoring && { ignored: 'Trees restoring' }), ...(!snapshot && { ignored: 'no Trees yet' }) });
    }
    if (!port) return;
    if (snapshot?.restoring && type !== 'connect' && type !== 'refresh') return;
    port.postMessage({ action: { type, id, ...details } });
  }

  async function requestSession(action) {
    if (!port || (snapshot?.restoring && action.type!=='cancel-native')) return Promise.reject(new Error('The Trees are still loading.'));
    if (action.type === 'open-session') action = {...action, panelContext:{id:panelId, visibility:document.visibilityState}};
    if (action.type === 'open-session-part' && !await confirmTabAction('Open', countTabs(action.trees))) return;
    return ask(action);
  }

  // A request with an answer (`done`), also while the Trees are restoring (the Edit view lock, ED11).
  function ask(action) {
    if (!port) return Promise.reject(Object.assign(new Error('The connection to Arbora closed.'), { disconnected: true }));
    const ack = ++nextAck;
    return new Promise((resolve, reject) => {
      port.postMessage({ action, ack });
      sessionRequests.set(ack, { resolve, reject });
    });
  }

  const treeRow = (id) => target.querySelector(`.cards [data-item-id="${CSS.escape(id)}"]`);
  const treeOrSearchRow = (id) => treeRow(id) ??
    target.querySelector(`.search-list [data-item-id="${CSS.escape(id)}"]`);

  function rename(id, row) {
    const label = (row ?? treeRow(id) ?? target.querySelector(`[data-item-id="${CSS.escape(id)}"]`))
      ?.querySelector('.row-title');
    return editTitle(label, (name) => send('rename', id, { name }));
  }

  function editTitle(label, onSave, onFinish) {
    if (!label || editing) return false;
    editing = true;
    beginRename(label, onSave, () => {
      onFinish?.();
      editing = false;
      if (dirty) render();
    });
    return true;
  }

  // Marks the selection in the rows without redrawing, so a double-click still reaches the same row.
  function showSelection() {
    for (const row of target.querySelectorAll('[data-item-id], [data-closed-id]')) {
      const synced = Boolean(row.closest('.synced-section')) || row.dataset.syncedItem === 'true';
      const domainMatches = synced ? selectionDomain === 'synced' : selectionDomain !== 'synced';
      row.classList.toggle('row-selected', domainMatches && selection.has(selectingClosed ? row.dataset.closedId : row.dataset.itemId));
    }
  }

  function selectionArea(closed) {
    const domain = closed ? 'closed' : 'local';
    if (selectionDomain !== domain || selectingClosed !== closed) select();
    selectionDomain = domain;
    selectingClosed = closed;
  }

  function selectSynced(node, event, visible, sectionId) {
    if ((event.ctrlKey || event.shiftKey) && selection.size && selectionDomain !== 'synced') return;
    if (selectionDomain !== 'synced') select();
    selectionDomain = 'synced';
    selectingClosed = false;
    if (!event.ctrlKey && !event.shiftKey) select(node, true, sectionId);
    else modify(node, event, visible, sectionId);
    showSelection();
  }

  function syncedHandlers(node, device, sectionId, document, windowIndex, windowCount, source) {
    return {
      selected: selectionDomain === 'synced' && selection.has(node.id),
      onSelect(row, event) {
        const visible = event.shiftKey
          ? [...row.closest('.synced-device')?.querySelectorAll(`.row-${node.kind}[data-item-id]`) ?? []]
            .map((item) => item.dataset.itemId)
          : [];
        selectSynced(node, event, visible, sectionId);
      },
      onToggle(expanded) {
        // syncedNode already prefixes the source ID with the filename.
        const key = node.id;
        if (search?.query()) { searchExpansion[key] = expanded; return; }
        void chrome.storage.local.get('syncedExpansion').then(({ syncedExpansion = {} }) => {
          syncedExpansion[key] = expanded;
          return chrome.storage.local.set({ syncedExpansion });
        }).catch(() => {});
      },
      onOpen: node.kind === 'tab' ? () => openSyncedTab(node, true) : () => openSyncedPart(source, device, document),
      onMiddleClick: node.kind === 'tab' ? () => openSyncedTab(node, false) : undefined,
      onContextMenu(event) {
        if (node.kind === 'tab') {
          if (!selection.has(node.id)) selectSynced(node, { ctrlKey: false, shiftKey: false }, [], sectionId);
          if (selectionDomain === 'synced' && selection.size > 1) {
            const selected = selectedSyncedTabs(device);
            showContextMenu(event, syncedSelectionMenu(selected.length, {
              open: () => openSyncedTabs(selected),
            }));
            return;
          }
        }
        showContextMenu(event, syncedItemMenu(node.kind, {
          open: () => node.kind === 'tab' ? openSyncedTab(node, true) : openSyncedPart(source, device, document),
          restore: () => restoreSynced(node.kind, { item: source, device, icons: document.icons ?? {}, label: source.name }),
          copy: () => copyText(syncedUrls(node).join('\n'), showMessage),
          save: () => saveSession('synced', { document: syncedWindowDocument(document, windowIndex), scope: 'window' }, device.name),
          expandAll: () => setSyncedExpansion(device.filename, true),
          collapseAll: () => setSyncedExpansion(device.filename, false),
          views: viewsEntry(views, syncToggleView, syncAvailable).submenu,
        }, { windowHasMultiple: windowCount > 1 }));
      },
    };
  }

  // Rev.10 Restore…: the same three choices as Android's Restore dialog, plus New window (Windows only).
  // Add merges into this window. New window explicitly opens independent copies.
  async function restoreSynced(scope, { item, windows, device, icons, label }) {
    const deviceName = device.name ?? device.filename.slice(0, -7);
    try {
      const autoSave = (await chrome.storage.local.get(autoSaveKey))[autoSaveKey] !== false;
      const count = windows ? windows.reduce((sum, entry) => sum + countTabs(entry.trees), 0) : countTabs([item]);
      const tabCount = needsConfirmation('restore', count, await readPreferences()) ? count : 0;
      const mode = await restoreChoice({ title: `Restore ${label || deviceName}`, words: restoreWords(scope), autoSave, tabCount });
      if (!mode) return;
      if (mode === 'replace') {
        await ask({ type: 'replace-synced', scope, item, windows, deviceName, icons, autoSave, treeNameBoldDefault: device.document?.treeNameBoldDefault, treeNameItalicDefault: device.document?.treeNameItalicDefault });
      } else if (mode === 'add' && (scope === 'device' || scope === 'window')) {
        // One operation across the whole selection. A tab can be claimed only once.
        const trees = windows.flatMap(source => source.trees.map(tree =>
          tree.isDefault ? { ...tree, name: deviceName, isDefault: false } : tree));
        if (trees.length) await ask({type:'open-synced-part', trees, icons, merge:true});
      } else if (mode === 'window') {
        const sources = scope === 'device' || scope === 'window' ? windows : [null];
        for (const source of sources) {
          const trees = source
            ? source.trees.map((tree) => tree.isDefault ? { ...tree, name: deviceName, isDefault: false } : tree)
            : [syncedPartTree(scope, item, deviceName)];
          await ask({ type: 'open-session-part', trees, icons, synced: true });
        }
      } else await openSyncedPart(item, device, { icons }, { confirmed: true });
    } catch {
      showMessage("Arbora couldn't restore the synced item.");
    }
  }

  function openSyncedTab(node, active) {
    const { url, title, customName } = node;
    return openSyncedTabs([{ url, title, customName }], active);
  }

  async function openSyncedTabs(tabs, active) {
    try {
      if (await confirmTabAction('Open', tabs.length)) await ask({ type: 'open-synced-tabs', tabs, active });
    } catch {
      showMessage("Arbora couldn't open the selected synced tabs.");
    }
  }

  async function openSyncedPart(node, device, document, { confirmed = false } = {}) {
    const copied = node.kind === 'tree' && node.isDefault ? { ...node, name: device.name, isDefault: false } : node;
    try {
      if (confirmed || await confirmTabAction('Open', countTabs([copied]))) {
        const placeId = copied.kind === 'folder' ? await choosePlace(`Add "${copied.name}" to…`) : undefined;
        if (copied.kind === 'folder' && !placeId) return;
        await ask({ type: 'open-synced-part', item: copied, icons: document.icons ?? {}, merge: confirmed, ...(placeId && { placeId }) });
      }
    } catch {
      showMessage("Arbora couldn't open the synced item.");
    }
  }

  function syncedUrls(node) {
    if (node.kind === 'tab') return [node.url];
    return (node.children ?? []).flatMap(syncedUrls);
  }

  function selectedSyncedTabs(device) {
    const selected = new Set(selection);
    const result = [];
    const walk = (nodes) => nodes.forEach((node) => {
      if (node.kind === 'tab') {
        if (selected.has(`${device.filename}:${node.id}`)) result.push({ url: node.url, title: node.title, customName: node.customName });
      } else walk(node.children ?? []);
    });
    for (const window of device.document?.trees?.windows ?? []) walk(window.trees ?? []);
    return result;
  }

  function syncedWindowDocument(document, index) {
    return { ...document, trees: { ...document.trees, windows: [document.trees.windows[index]] } };
  }

  function clickItem(node, event, view) {
    if ((event.ctrlKey || event.shiftKey) && selectionDomain === 'synced' && selection.size) return;
    selectionArea(false);
    const { id, kind } = node;
    const section = event.currentTarget.closest('[data-window-id], [data-tab-view], .search-list');
    const sectionId = section?.dataset.windowId ?? section?.dataset.tabView ?? 'search';
    if (!event.ctrlKey && !event.shiftKey) {
      // Keep a multi-selected item selected through both clicks so CA4 can suppress rename.
      if (!selection.has(id) || selection.size < 2) select(node, kind !== 'tab', sectionId);
      showSelection();
      // VW7/CA4: activation can remove the row (Unread, Inactive or Hibernated).
      // Keep the clicked view row in place briefly so a second click can still rename it.
      if (view && event.detail > 1) return;
      if (view && event.detail === 1) {
        clearTimeout(viewClickTimer);
        viewClickTimer = setTimeout(() => {
          viewClickTimer = undefined;
          if (dirty || pendingReveal) render();
        }, 500);
      }
      if (kind === 'tab') send('activate-tab', id);
      return;
    }
    const visible = event.shiftKey && section
      ? [...section.querySelectorAll(`.row-${kind}[data-item-id]`)]
        .filter((row) => !row.closest('[hidden]')).map((row) => row.dataset.itemId)
      : [];
    // Layout change 3 (MS3): with nothing selected, Ctrl/Shift+click on a tab starts the selection from the
    // active tab of that tab's window, like Vivaldi's tab bar. Shift needs the active tab in the same section.
    if (kind === 'tab' && !selection.size) {
      const active = findItem(snapshot.state, id)?.window?.active;
      if (active && active !== id && findItem(snapshot.state, active)?.node.kind === 'tab'
        && (!event.shiftKey || visible.includes(active))) {
        select({ id: active, kind: 'tab' }, true, sectionId);
      }
    }
    modify(node, event, visible, sectionId);
    showSelection();
  }

  // 5: a folder from Synced tabs or a session asks where to go: a Tree or folder in this window.
  function choosePlace(title) {
    return new Promise((resolve) => {
      let chosen = null;
      picker?.close();
      picker = openMovePicker({
        ids: [], place: { title, action: 'Add' },
        getSnapshot: () => snapshot,
        getIcons: () => treeIcons,
        createFolder: () => undefined,
        rename: (id, name) => send('rename', id, { name }),
        move: (id) => { chosen = id; },
        onClose: () => { picker = undefined; resolve(chosen); },
      });
    });
  }

  function pickMoveDestination(ids) {
    picker = openMovePicker({
      ids,
      getSnapshot: () => snapshot,
      getIcons: () => treeIcons,
      createFolder(id) {
        if (!port) return;
        return new Promise((resolve) => {
          const ack = ++nextAck;
          folderRequest = { ack, resolve };
          try {
            port.postMessage({ action: { type: 'new-move-folder', id, ids }, ack });
          } catch {
            folderRequest = undefined;
            showMessage("Arbora couldn't create the folder.");
            resolve();
          }
        });
      },
      rename: (id, name) => send('rename', id, { name }),
      move: (id) => send('drop', undefined, { ids, target: id, position: 'inside' }),
      onClose: () => { picker = undefined; },
    });
  }

  async function confirmDuplicate(count, command) {
    if (confirmingDuplicate) return;
    confirmingDuplicate = true;
    try {
      const noun = count === 1 ? 'tab' : 'tabs';
      const accepted = await confirmAction({
        title: `Duplicate ${count} ${noun}?`,
        text: `This opens ${count} new ${noun}.`,
        action: `Duplicate ${count} ${count === 1 ? 'Tab' : 'Tabs'}`,
      });
      if (accepted) send('tab-command', undefined, { command: { ...command, confirmedCount: count } });
    } finally {
      confirmingDuplicate = false;
    }
  }

  async function confirmDelete(count, details) {
    if (confirmingDelete) return;
    confirmingDelete = true;
    try {
      const noun = count === 1 ? 'Item' : 'Items';
      if (await confirmAction({
        // Session change 6: closed items are cleared, not deleted (same action, new wording).
        title: `Clear ${count} closed ${noun.toLowerCase()} permanently?`,
        text: "This can't be undone.",
        action: `Clear ${count} ${noun}`,
        destructive: true,
      })) command({ ...details, confirmedCount: count });
    } finally {
      confirmingDelete = false;
    }
  }

  async function middleClick(node) {
    try {
      const action = middleClickAction(node, selectingClosed ? new Set() : selection, (await readPreferences()).middleClick);
      if (action) send(action.type, node.id, { command: action.command });
    } catch {
      showMessage("Arbora couldn't read Settings.");
    }
  }

  const command = (details) => send('tab-command', undefined, { command: details });

  function isHibernated(id) {
    return Boolean(snapshot?.hibernated?.[id] || snapshot?.tabDisplay?.[id]?.discarded);
  }

  // The worker counts the current contents before asking, and checks again if the user confirms.
  async function confirmClose(contents, details) {
    if (confirmingClose) return;
    confirmingClose = true;
    try {
      const { tabs } = contents;
      const noun = tabs === 1 ? 'tab' : 'tabs';
      const action = `Close ${tabs} ${tabs === 1 ? 'Tab' : 'Tabs'}`;
      const note = incognito ? 'This cannot be undone.' : 'You can restore them from Closed.';
      const other = contents.keepTitle !== undefined;
      const dialog = contents.folder ? { ...closeFolderDialog(contents.folder, contents, incognito), action } : {
        title: `Close ${tabs} ${other ? 'other ' : ''}${noun}?`,
        text: other ? `This keeps "${contents.keepTitle}" and closes the other ${noun} with the same address and title. ${note}` : note,
        action,
      };
      if (await confirmAction(dialog)) command({ ...details, confirmedCount: tabs });
    } finally {
      confirmingClose = false;
    }
  }

  async function confirmWorkerTabs({ action, count }, details) {
    if (confirmingClose) return;
    confirmingClose = true;
    try {
      if (await confirmTabAction(action, count, { force: true })) command({ ...details, confirmedCount: count });
    } finally {
      confirmingClose = false;
    }
  }

  function copyUrl(url) {
    copyText(url, showMessage);
  }

  function toggleView(key, value) {
    command({ type: 'set-view-visibility', key, value });
  }

  const expandActions = (id) => ({
    expandAll: () => send('expand-all', id, { expanded: true }),
    collapseAll: () => send('expand-all', id, { expanded: false }),
  });

  // RM1-RM3: what each item of a single tab, folder or Tree menu runs. The operations already exist
  // (creating, duplicating, moving, clicks); the menu only calls them.
  function nodeActions(node) {
    const { id, kind } = node;
    const onTab = kind === 'tab';
    return {
      newTab: () => command({ type: 'open', ...(onTab ? { tabId: id } : { parentId: id }) }),
      newFolder: () => send('new-folder', id),
      newWindow: () => command({ type: 'new-window' }),
      // Layout change 3: New Tree on a Tree's menu adds a Tree last in that Tree's window (E3).
      newTree: () => send('new-tree', id),
      duplicate: () => command({ type: 'duplicate', ids: [id] }),
      openPrivate: () => command({ type: 'open-private-window', tabId: id }),
      activate: () => send('activate-tab', id),
      reload: () => command(onTab ? { type: 'reload', tabId: id } : { type: 'reload-items', ids: [id] }),
      hibernate: () => command(onTab ? { type: 'hibernate', tabId: id } : { type: 'hibernate-items', ids: [id] }),
      rename: () => rename(id),
      copyUrl: () => copyUrl(node.url),
      moveToFolder: () => pickMoveDestination([id]),
      close: onTab ? () => send('close-tab', id) : kind === 'folder' ? () => command({ type: 'close-folder', ids: [id] }) :
        () => send('close-tree', id),
      ...expandActions(id),
    };
  }

  // RM4: what each item of the several-tabs menu runs.
  function selectionActions(ids, anchorId) {
    return {
      // After New Folder with N Tabs and Close N Tabs the selection is empty; after the others it stays.
      newFolder: () => {
        select();
        showSelection();
        command({ type: 'group-tabs', tabId: anchorId, ids });
      },
      duplicate: () => command({ type: 'duplicate', ids }),
      reload: () => command({ type: 'reload-items', ids }),
      hibernate: () => command({ type: 'hibernate-items', ids }),
      moveToFolder: () => pickMoveDestination(ids),
      close: () => command({ type: 'close-tabs', ids }),
    };
  }

  function renameWindow(window) {
    if (editing) return;
    // Session change 6 (SW3): every window can be renamed. The only window has no header row, so it is
    // renamed in a small dialog (from the Trees heading menu); empty text brings back "Window 1".
    if (snapshot.state.windows.length < 2) {
      void renameOnlyWindow(window);
      return;
    }
    // Browser events can redraw the header while its context menu is open.
    const cards = target.querySelector(`.cards[data-window-id="${CSS.escape(window.id)}"]`);
    const header = cards?.previousElementSibling;
    const label = header?.querySelector('.window-name');
    if (!label) return;
    // FB2: the text field occupies the title's place outside the toggle button while editing.
    const editor = document.createElement('div');
    editor.className = 'section-header section-renaming';
    editor.append(...header.childNodes);
    header.replaceWith(editor);
    editTitle(label, (name) => send('rename-window', window.id, { name }), () => {
      header.append(...editor.childNodes);
      editor.replaceWith(header);
    });
  }

  async function renameOnlyWindow(window) {
    editing = true;
    try {
      const name = await askText({
        title: 'Rename window',
        label: 'Name',
        value: window.name ?? '',
        placeholder: 'Window 1',
        action: 'Rename',
      });
      if (name !== undefined && name.trim() !== (window.name ?? '')) send('rename-window', window.id, { name });
    } finally {
      editing = false;
      if (dirty) render();
    }
  }

  // CM5: the menus of the window section headers and of the Closed header.
  const windowMenuHandler = (window) => (event) =>
    showContextMenu(event, windowMenu({
      ...expandActions(window.id),
      rename: () => renameWindow(window),
      save: () => saveSession('window', window.id, windowTitles(snapshot.state.windows).get(window.id)),
    }, { views, toggleView: syncToggleView, incognito, syncConnected: syncAvailable }));
  // Layout CS7, CM5: the Trees heading. Its menu acts on every window shown in this panel (SV3).
  const shownWindows = () => (views.otherWindows || !snapshot.currentWindow ? snapshot.state.windows
    : snapshot.state.windows.filter(({ id }) => id === snapshot.currentWindow));
  const expandWindows = (expanded) => {
    for (const { id } of shownWindows()) send('expand-all', id, { expanded });
  };
  const onlyWindow = () => (snapshot.state.windows.length === 1 ? snapshot.state.windows[0] : undefined);
  const treesHeading = () => ({
    // Session change 6 (SW3): with one window its custom name shows after "Trees" (there is no window row).
    ...(onlyWindow()?.name && { title: 'Trees · ' + onlyWindow().name }),
    expanded: treesExpanded,
    onToggle: (expanded) => {
      treesExpanded = expanded;
      void chrome.storage.local.set({ treesExpanded: expanded });
    },
    onContextMenu: (event) => showContextMenu(event, treesMenu({
      expandAll: () => expandWindows(true), collapseAll: () => expandWindows(false),
      ...(onlyWindow() && { renameWindow: () => renameWindow(onlyWindow()) }),
    }, { views, toggleView: syncToggleView, incognito, syncConnected: syncAvailable })),
  });
  const closedMenuHandler = () => (event) => showContextMenu(event, closedMenu({
    expandAll: () => send('expand-all-closed', undefined, { expanded: true }),
    collapseAll: () => send('expand-all-closed', undefined, { expanded: false }),
    // Session change 6: Clear All on the Closed heading (same question as on the closed items' menus).
    clearAll: clearAllClosed,
  }, { views, toggleView: syncToggleView, syncConnected: syncAvailable }));

  function showInTree(node) {
    const { window } = findItem(snapshot.state, node.id) ?? {};
    if (!window) return;
    if (!views.otherWindows && snapshot.currentWindow && window.id !== snapshot.currentWindow) {
      showMessage('Turn on Other Windows to show this tab in its Tree.');
      return;
    }
    select(node, true, window.id);
    showSelection();
    if (search?.query() && !treeRow(node.id)) search.clearQuery();
    send('show-in-tree', node.id);
  }

  function closeOthers(node, { key, ids }) {
    const otherIds = ids.filter((id) => {
      const tab = findItem(snapshot.state, id)?.node;
      return id !== node.id && tab && duplicateKey(tab.url, tab.title) === key;
    });
    if (otherIds.length) command({ type: 'close-other-duplicates', tabId: node.id, ids: otherIds, key });
  }

  function wakeTabs(ids) {
    const discarded = ids.filter((id) => snapshot.tabDisplay?.[id]?.discarded);
    if (discarded.length) command({ type: 'wake-tabs', ids: discarded });
  }

  const markRead = (ids) => send('mark-read', undefined, { ids });
  const viewMenu = (view, ids) => (event) => showContextMenu(event, viewHeaderMenu(view, {
    markRead: () => markRead(ids),
    hibernate: () => command({ type: 'hibernate-items', ids }),
    wake: () => wakeTabs(ids),
  }, { views, toggleView: syncToggleView, incognito, syncConnected: syncAvailable }));

  const restoreClosed = (details, active = true) => command({ type: 'restore-closed', ...details, active });
  const deleteClosed = (details) => command({ type: 'delete-closed', ...details });
  // Session change 4: Clear All on a closed item's right-click menu empties the whole Closed section,
  // after the same question as Settings > Closed tabs > Delete All. Not in private windows.
  // Session change 6: also on the Closed heading's menu, and worded "Clear".
  const clearAllClosed = incognito ? undefined : async () => {
    const confirmed = await confirmAction({
      title: 'Clear all closed items?',
      text: "Every window's closed tabs, folders and windows will be removed permanently. This can't be undone.",
      action: 'Clear All',
      destructive: true,
    });
    if (confirmed) await requestLiveState('clear-closed-history').catch(() => {});
  };

  function closedWindowHandlers(groupKey) {
    const restore = () => restoreClosed({ groupKey });
    return {
      onRestore: restore,
      onContextMenu(event) {
        select();
        showSelection();
        showContextMenu(event, closedWindowMenu({ restore, remove: () => deleteClosed({ groupKey }), clearAll: clearAllClosed }));
      },
    };
  }

  function closedHandlers(node) {
    if (node.virtual) return;
    const { id, kind } = node;
    const onToggle = (expanded) => send('expand-closed-item', id, { expanded });
    if (kind === 'tree') return { onToggle };
    return {
      closedId: id,
      draggable: true,
      selected: selectingClosed && selection.has(id),
      onToggle,
      onSelect(row, event) {
        selectionArea(true);
        if (!event.ctrlKey && !event.shiftKey) select(node);
        else {
          const section = row.closest('.panel-section, .search-list');
          const visible = event.shiftKey && section
            ? [...section.querySelectorAll(`.row-${kind}[data-closed-id]`)]
              .filter((item) => !item.closest('[hidden]')).map((item) => item.dataset.closedId)
            : [];
          modify(node, event, visible);
        }
        showSelection();
      },
      onRestore: () => restoreClosed({ ids: [id] }),
      onMiddleClick: () => restoreClosed({ ids: [id] }, false),
      onContextMenu(event) {
        selectionArea(true);
        if (!selection.has(id)) select(node);
        showSelection();
        const ids = [...selection];
        showContextMenu(event, closedItemMenu(kind, ids.length, {
          restore: () => restoreClosed({ ids }),
          copyUrl: () => copyUrl(node.url),
          remove: () => deleteClosed({ ids }),
          clearAll: clearAllClosed,
        }));
      },
    };
  }

  function handlers(node, view, group) {
    const { id, kind, isDefault } = node;
    function menu(event) {
      selectionArea(false);
      // CM1: the folder menu always acts on the clicked folder, even after a multi-selection.
      if (!selection.has(id) || kind === 'folder' && selection.size > 1) {
        select(selection.has(id) ? node : undefined);
        showSelection();
      }
      // RM4: right-clicking a selected tab, with several selected, opens the several-tabs menu.
      if (kind === 'tab' && selection.size > 1) {
        const ids = [...selection];
        const actions = selectionActions(ids, id);
        showContextMenu(event, view ? viewSelectionMenu(view, ids.length, {
          ...actions, markRead: () => markRead(ids), wake: () => wakeTabs(ids),
        }) : selectionMenu(ids.length, actions, { incognito }));
        return;
      }
      const actions = nodeActions(node);
      if (kind === 'folder' || kind === 'tree') actions.save = () => saveSession(kind, id, node.name);
      if (kind === 'folder' && (folderIconPreferences.arboraFolderFavicons || folderIconPreferences.arboraCustomFolderIcons)) {
        actions.changeIcon = () => openIconWindow(node, event, showMessage, {
          nativeWindowId: windowId,
          allowFavicons: folderIconPreferences.arboraFolderFavicons,
          allowCustom: folderIconPreferences.arboraCustomFolderIcons,
        });
      }
      if (kind === 'tree') actions.setNameFont = weight => send('set-tree-name-font', id, {weight});
      if (kind === 'tree') actions.setNameStyle = style => send('set-tree-name-font', id, {style});
      if (kind === 'tree') actions.changeIcon = () => openIconWindow(node, event, showMessage);
      if (view) {
        showContextMenu(event, viewTabMenu(view, {
          ...actions,
          showInTree: () => showInTree(node),
          markRead: () => markRead([id]),
          closeOthers: () => closeOthers(node, group),
          wake: () => wakeTabs([id]),
        }));
        return;
      }
      showContextMenu(event, kind === 'tab'
        ? tabMenu(actions, { hibernated: isHibernated(id), allowPrivate, incognito })
        : kind === 'folder' ? folderMenu(actions, { incognito }) : treeMenu(actions,
          { isDefault, views, toggleView: syncToggleView, incognito, syncConnected: syncAvailable, nameFontWeight: node.nameFontWeight, nameFontStyle: node.nameFontStyle ?? 'default' }));
    }
    return {
      onContextMenu: menu,
      selected: !selectingClosed && selectionDomain === 'local' && selection.has(id),
      // CA4: not on the Default Tree, and not on a multi-selection.
      onRename: isDefault ? undefined : (row) => {
        if (!selectingClosed && canRenameOnDoubleClick(node, selection)) rename(id, row);
      },
      // CA6: a click on a folder selects it only.
      onSelect: kind === 'folder' ? (_row, event) => clickItem(node, event) : undefined,
      // CA5: middle-click on a single tab runs the action chosen in Settings.
      onMiddleClick: kind === 'tab' ? () => middleClick(node) : undefined,
      onToggle: (expanded) => send('expand', id, { expanded }),
      // NR13: clicking a tab activates it in the browser and focuses its window.
      onActivate: kind === 'tab' ? (event) => clickItem(node, event, view) : undefined,
      onClose: kind === 'tab' ? () => send('close-tab', id) : undefined,
      draggable: !isDefault,
    };
  }

  // An explicit navigation or rename must not be hidden by the collapsed Trees heading.
  function ensureTreesHeadingOpen() {
    if (treesExpanded) return false;
    treesExpanded = true;
    void chrome.storage.local.set({ treesExpanded: true });
    return true;
  }

  function revealActive() {
    if (!pendingReveal || dirty || viewClickTimer) return;
    treeOrSearchRow(pendingReveal)?.scrollIntoView({ block: 'nearest' });
    pendingReveal = undefined;
  }

  let rendering = Promise.resolve();
  function render() {
    const drawn = draw();
    rendering = drawn;
    void drawn.then(() => {
      // Browser tab events during a duplicate can supersede the render that first shows the new folder.
      if (rendering !== drawn || editing || dragging() || viewClickTimer) return;
      revealActive();
      if (!pendingRename) return;
      if (rename(pendingRename) || !findItem(snapshot.state, pendingRename)) pendingRename = undefined;
      else if (search?.query()) search.clearQuery();
    });
    return drawn;
  }

  // Debug timing log (measurement build): tell the worker when the Trees are drawn (the first time, and each
  // time the number of rows changes), with how many drawings were dropped since (overtaken by newer data or
  // put off while editing/dragging), and when the first Trees data arrives.
  let reportedRows = -1;
  let cancelledDraws = 0;
  let deferredDraws = 0;
  let firstData = true;
  let lastReportedRun, loadingIcons;
  function reportDraw(state, started) {
    const run = snapshot?.experimentRun;
    if(run && !snapshot.restoring && run!==lastReportedRun && (!snapshot.currentWindow || snapshot.currentWindow===snapshot.focusedWindow)){
      requestAnimationFrame(()=>{if(snapshot?.experimentRun===run && !document.hidden && lastReportedRun!==run){lastReportedRun=run;panelMark("change4: usable", {run, panelId, windowId});if(snapshot.experimentProbe && findItem(snapshot.state,snapshot.experimentProbe))send("activate-tab",snapshot.experimentProbe,{run,clickedAt:Date.now()});}});
    }
    const rows = state.windows.reduce((sum, { trees }) => sum + countTabs(trees), 0);
    if (rows === reportedRows) return;
    reportedRows = rows;
    panelMark('panel: Trees drawn', { rows, drawMs: Math.round(performance.now() - started), cancelledBefore: cancelledDraws, deferredBefore: deferredDraws });
    cancelledDraws = 0;
    deferredDraws = 0;
  }

  async function draw() {
    if (!snapshot) return;
    const drawStarted = performance.now();
    const version = ++renderVersion;
    dirty = Boolean(editing || dragging() || viewClickTimer);
    if (dirty) {
      deferredDraws++;
      return;
    }
    const { currentWindow, focusedWindow, hibernated, tabDisplay } = snapshot;
    // SV3/VW3: unticking Other Windows leaves only this panel's own window, views included. Window names keep their real numbers.
    const windowNames = windowTitles(snapshot.state.windows);
    const openWindowCount = snapshot.state.windows.length;
    const state = views.otherWindows || !currentWindow
      ? snapshot.state
      : { ...snapshot.state, windows: snapshot.state.windows.filter(({ id }) => id === currentWindow) };
    newTree.disabled = !currentWindow;
    if (jumpActive) jumpActive.disabled = !currentWindow;
    try {
      // PW10: private Trees always show the default icon and colour.
      const icons = incognito ? new Map() : await (loadingIcons ??= readTreeIcons().finally(()=>{loadingIcons=undefined;}));
      if (version !== renderVersion) {
        cancelledDraws++;
        return;
      }
      if (editing || dragging() || viewClickTimer) {
        dirty = true;
        return;
      }
      treeIcons = icons;
      picker?.refresh();
      const query = search?.query();
      clearTimeout(inactiveTimer);
      const tabViews = query?.mode === 'list' ? undefined : collectTabViews(state.windows, {
        windowNames, windowCount: openWindowCount, tabDisplay, inactiveDays, query,
      });
      if (views.inactive && Number.isFinite(tabViews?.nextRefresh)) {
        const delay = Math.max(1, tabViews.nextRefresh - Date.now());
        inactiveTimer = setTimeout(render, Math.min(delay, 2 ** 31 - 1));
      }
      const context = {
        currentWindow, focusedWindow, hibernated, tabDisplay, handlers, action: send, windowNames, folderIconPreferences,
        windowMenu: windowMenuHandler, renameWindow, closedMenu: closedMenuHandler, closedHandlers, closedWindowHandlers,
        branchExpanded, setBranchExpanded, branchMenu,
        tabViews, viewVisibility: views, viewHandlers: handlers, viewMenu, isGroupExpanded, setGroupExpanded,
      };
      const synced = await buildSyncedView(query);
      if (version !== renderVersion) {
        cancelledDraws++;
        return;
      }
      const sectionVisible = Boolean(synced) && query?.mode !== 'list';
      if (sectionVisible !== syncSectionVisible || expandForSearch) {
        syncSectionVisible = sectionVisible;
        syncVisibility();
      }
      const groupWindows = windowNames.size > 1;
      if (!query) {
        expandForSearch = false;
        renderTreeLayout(target, { ...presentLiveState(state, icons, context), groupWindows, showClosed: !incognito, synced, trees: treesHeading() });
        reportDraw(state, drawStarted);
        return;
      }
      const { words, options, mode } = query;
      // SB3: the matching text in a title is highlighted; folder and Tree names only when they are searched.
      const highlight = (node) => (node.kind === 'tab' || options.folders ? words : undefined);
      if (mode === 'list') {
        const results = listSearchResults(state, words, options, windowNames, openWindowCount);
        const rows = presentSearchList(results, { ...context, highlight });
        if (options.synced && synced?.listRows?.length) rows.splice(results.open.length, 0, ...synced.listRows);
        if (rows.length) renderSearchList(target, rows);
        else renderNoMatches(target);
        reportDraw(state,drawStarted);
        return;
      }
      const found = filterLiveState(state, words, options);
      if (expandForSearch) {
        expandForSearch = false;
        for (const { type, ...details } of found.expansions) send(type, details.id, details);
        if (found.matches && !treesExpanded) {
          treesExpanded = true;
          void chrome.storage.local.set({ treesExpanded: true });
        }
      }
      const shown = presentLiveState({ ...found.state, viewExpanded: state.viewExpanded }, icons, {
        ...context, highlight, filtered: true,
        // A Closed window group still affects the layout when none of its rows match.
        hasClosedWindowGroups: state.closed.groups.some((group) => group.closedWindow),
        windowCounts: new Map(state.windows.map(({ id, trees }) => [id, countTabs(trees)])),
      });
      shown.synced = synced;
      if (!found.matches && !shown.views.length && !synced) {
        renderTreeLayout(target, { ...shown, windows: [], views: [], noMatches: true, showClosed: !incognito });
        reportDraw(state,drawStarted);
        return;
      }
      renderTreeLayout(target, { ...shown, groupWindows, showClosed: !incognito, trees: treesHeading() });
      reportDraw(state,drawStarted);
    } catch {
      showMessage("Arbora couldn't read its live state.");
    }
  }

  async function buildSyncedView(query) {
    if (incognito || !syncAvailable || !views.syncedTabs) return undefined;
    if (query && !query.options.synced) return undefined;
    const requested = syncDevices;
    if (!requested.length) return undefined;
    const searching = Boolean(query);
    const syncedExpansion = searching ? searchExpansion
      : (await chrome.storage.local.get('syncedExpansion').catch(() => ({}))).syncedExpansion ?? {};
    function remember(key, expanded) {
      syncedExpansion[key] = expanded;
      if (!searching) void chrome.storage.local.set({ syncedExpansion });
    }
    const devices = [...requested].sort((a, b) => Date.parse(b.updated ?? 0) - Date.parse(a.updated ?? 0));
    const prepared = [];
    const listRows = [];
    for (const device of devices) {
      const doc = device.document;
      const displayName = device.name ?? device.filename.slice(0, -7);
      const treeWindows = doc?.trees?.windows ?? [];
      const trees = [];
      for (let index = 0; index < treeWindows.length; index++) {
        const window = treeWindows[index];
        const windowLabel = treeWindows.length > 1 ? (window.name || `Window ${index + 1}`) : '';
        const roots = window.trees.map((tree) => syncedNode(tree, device, doc.icons ?? {}, syncedExpansion,
          (node, currentDevice, source) => syncedHandlers(node, currentDevice, currentDevice.filename + ':' + index,
            doc, index, treeWindows.length, source), folderIconPreferences, searching));
        const matched = query?.options?.synced && query.words
          ? matchingSyncedNodes(roots, query.words, query.options, [displayName]) : roots;
        if (query?.options?.synced && query.words && !matched.length) continue;
        if (windowLabel) trees.push({ id: `${device.filename}:window:${index}`, kind: 'window', title: windowLabel,
          expanded: syncedExpansion[`${device.filename}:window:${index}`] ?? searching, children: matched,
          onContextMenu: (event) => showContextMenu(event, syncedItemMenu('window', {
            restore: () => restoreSynced('window', { windows: [window], device, icons: doc.icons ?? {}, label: windowLabel }),
            open: async () => {
              const roots = window.trees.map((tree) => tree.isDefault ? { ...tree, name: displayName, isDefault: false } : tree);
              try {
                if (await confirmTabAction('Open', countTabs(roots))) {
                  await ask({ type: 'open-session-part', trees: roots, icons: doc.icons ?? {}, synced: true });
                }
              } catch { showMessage("Arbora couldn't open the synced window."); }
            },
            copy: () => copyText(window.trees.flatMap(syncedUrls).join('\n'), showMessage),
            save: () => saveSession('synced', { document: syncedWindowDocument(doc, index), scope: 'window' }, displayName),
            expandAll: () => setSyncedExpansion(device.filename, true),
            collapseAll: () => setSyncedExpansion(device.filename, false),
            views: viewsEntry(views, syncToggleView, syncAvailable).submenu,
          }, { windowHasMultiple: true })),
        });
        else trees.push(...matched);
        if (query?.mode === 'list' && query.options.synced && query.words) {
          const matches = syncedListRows(window.trees, query.words, query.options, displayName);
          const sectionId = device.filename + ':list';
          for (const row of matches) {
            const item = { ...row, id: `${device.filename}:${row.id}`, onActivate: undefined, onClose: undefined,
              onOpen: () => openSyncedTab(row, true), onMiddleClick: () => openSyncedTab(row, false),
              draggable: false, synced: true,
              selected: selectionDomain === 'synced' && selection.has(`${device.filename}:${row.id}`) };
            item.onSelect = (_element, event) => selectSynced(item, event,
              listRows.map((result) => result.id).concat(item.id), sectionId);
            listRows.push(item);
          }
        }
      }
      if (searching && !trees.length && !device.reason && !device.passphraseNeeded) continue;
      const count = treeWindows.reduce((sum, window) => sum + countTabs(window.trees), 0);
      const statusText = device.reason ?? (device.passphraseNeeded ? '' : updatedText(device.updated));
      prepared.push({ ...device, displayName, trees, count, statusText, platform: doc?.info?.platform,
        reason: device.reason, passphraseNeeded: device.passphraseNeeded,
        expanded: syncedExpansion['device:' + device.filename] ?? searching,
        onToggle: (expanded) => remember('device:' + device.filename, expanded),
        onWindowToggle: remember,
        onUnlock: () => chrome.tabs.create({ url: chrome.runtime.getURL('src/settings/settings.html#sync-folder-unlock') }),
        onContextMenu: (event) => showContextMenu(event, syncedDeviceMenu({
          restore: () => restoreSynced('device', { windows: treeWindows, device, icons: doc.icons ?? {}, label: displayName }),
          openAll: async () => {
            const count = treeWindows.reduce((sum, entry) => sum + countTabs(entry.trees), 0);
            try {
              if (!await confirmTabAction('Open', count)) return;
            } catch {
              showMessage("Arbora couldn't read Settings.");
              return;
            }
            let failed = false;
            for (const source of treeWindows) {
              const roots = source.trees.map((tree) => tree.isDefault
                ? { ...tree, name: displayName, isDefault: false } : tree);
              try { await ask({ type: 'open-session-part', trees: roots, icons: doc.icons ?? {}, synced: true }); }
              catch { failed = true; }
            }
            if (failed) showMessage("Arbora couldn't open every synced window.");
          },
          save: () => saveSession('synced', { document: doc, scope: 'full' }, displayName),
          expandAll: () => setSyncedExpansion(device.filename, true),
          collapseAll: () => setSyncedExpansion(device.filename, false),
        })),
      });
    }
    const total = prepared.reduce((sum, device) => sum + device.count, 0);
    if (query?.options?.synced && query.words && query.mode !== 'list' && !prepared.some((d) => d.trees.length)) return undefined;
    return {
      devices: prepared.filter((device) => device.count || device.reason || device.passphraseNeeded || (searching && device.trees.length)), count: total,
      expanded: syncedExpansion.section ?? searching,
      listRows,
      onToggle: (expanded) => {
        remember('section', expanded);
        if (!searching) syncExpanded = expanded;
        syncVisibility();
      },
      onContextMenu: (event) => showContextMenu(event, [
        { label: 'Refresh', accessKey: 'R', run: async () => {
          try { await ask({ type: 'sync-refresh' }); setSyncDevices((await ask({ type: 'sync-devices' }))?.devices ?? []); }
          catch { showMessage("Arbora couldn't refresh Synced Tabs."); }
        } }, null,
        { label: 'Expand All', accessKey: 'E', run: () => setSyncedExpansion(undefined, true) },
        { label: 'Collapse All', accessKey: 'C', run: () => setSyncedExpansion(undefined, false) }, null,
        viewsEntry(views, syncToggleView, syncAvailable),
      ]),
    };
  }

  function setSyncedExpansion(filename, expanded) {
    const searching = Boolean(search?.query());
    const preferences = searching ? Promise.resolve({ syncedExpansion: searchExpansion })
      : chrome.storage.local.get('syncedExpansion');
    void preferences.then(({ syncedExpansion = {} }) => {
      for (const device of syncDevices) {
        if (filename && device.filename !== filename) continue;
        const visit = nodes => { for (const node of nodes || []) if (node.kind !== 'tab') {
          syncedExpansion[device.filename + ':' + node.id] = expanded; visit(node.children);
        } };
        for (const [index, window] of (device.document?.trees?.windows || []).entries()) {
          syncedExpansion[device.filename + ':window:' + index] = expanded; visit(window.trees);
        }
      }
      if (filename) {
        for (const key of Object.keys(syncedExpansion)) if (key.startsWith(filename + ':')) syncedExpansion[key] = expanded;
        syncedExpansion['device:' + filename] = true;
      } else {
        syncedExpansion.section = expanded;
        for (const device of syncDevices) {
          syncedExpansion['device:' + device.filename] = expanded;
          for (const key of Object.keys(syncedExpansion)) if (key.startsWith(device.filename + ':')) syncedExpansion[key] = expanded;
        }
      }
      if (!filename) {
        if (!searching) syncExpanded = expanded;
        syncVisibility();
      }
      if (!searching) return chrome.storage.local.set({ syncedExpansion });
    }).then(() => render()).catch(() => {});
  }

  search?.onChange(() => {
    searchExpansion = {};
    expandForSearch = true;
    render();
  });
  document.addEventListener('visibilitychange', syncVisibility);
  newTree.addEventListener('click', () => send('new-tree'));

  // CA3: scroll back to this window's active tab, opening whatever hides it.
  jumpActive?.addEventListener('click', async () => {
    if (!snapshot?.currentWindow) return;
    const { state, currentWindow } = snapshot;
    const win = state.windows.find(({ id }) => id === currentWindow);
    const active = win?.active && findItem(state, win.active);
    if (!active) return;
    if (ensureTreesHeadingOpen()) render();
    const hidden = [];
    if (win.expanded === false) hidden.push(win);
    for (let node = active.parent; node && node !== win; node = findItem(state, node.id)?.parent) {
      if (node.expanded === false) hidden.push(node);
    }
    if (hidden.length) {
      for (const node of hidden) send('expand', node.id, { expanded: true });
      await new Promise((resolve) => {
        const timer = setTimeout(done, 2000);
        function done() {
          clearTimeout(timer);
          port?.onMessage.removeListener(wait);
          resolve();
        }
        function wait(message) {
          if (message.state && hidden.every(({ id }) => findItem(message.state, id)?.node.expanded !== false)) done();
        }
        port?.onMessage.addListener(wait);
      });
    }
    await rendering;
    treeOrSearchRow(win.active)?.scrollIntoView({ block: 'center' });
  });
  const dragging = connectTreeDrag(target, () => snapshot?.state, (node, closed) => {
    selectionArea(closed);
    if (node.kind === 'tree') {
      select();
      showSelection();
      return [node.id];
    }
    if (!selection.has(node.id)) {
      select();
      showSelection();
      return [node.id];
    }
    return [...selection];
  }, (ids, id, position, closed) => {
    if (closed) restoreClosed({ ids, target: id, position }, false);
    else send('drop', undefined, { ids, target: id, position });
  },
  () => { if (dirty) render(); }, showMessage);

  async function connect() {
    panelLifecycle('panel-connect-attempt', connectReason, windowId);
    const panelTab = await chrome.tabs?.getCurrent?.().catch(() => undefined);
    if (stopped) return;
    port = chrome.runtime.connect({ name: 'tree-panel' });
    port.onMessage.addListener((message) => {
      const request = sessionRequests.get(message.done);
      if (request) {
        sessionRequests.delete(message.done);
        if (message.error) request.reject(new Error(message.error));
        else request.resolve(message.result);
        return;
      }
      if (message.error) showMessage(message.error);
      if (folderRequest && message.done === folderRequest.ack) {
        folderRequest.resolve(message.result);
        folderRequest = undefined;
      }
      if (message.confirmDuplicate !== undefined) void confirmDuplicate(message.confirmDuplicate, message.command);
      if (message.confirmDelete !== undefined) void confirmDelete(message.confirmDelete, message.command);
      if (message.confirmClose) void confirmClose(message.confirmClose, message.command);
      if (message.confirmTabs) void confirmWorkerTabs(message.confirmTabs, message.command);
      if (message.editLock !== undefined) {
        editLock = message.editLock;
        editLockListener?.(editLock);
        return;
      }
      const { reveal, ...shown } = message;
      if (message.state && firstData) {
        firstData = false;
        panelMark('panel: first Trees data received', { rows: message.state.windows.reduce((sum, { trees }) => sum + countTabs(trees), 0), restoring: Boolean(message.restoring) });
      }
      const shownText = message.state ? JSON.stringify(shown) : undefined;
      if (message.state && shownText !== lastShownText) {
        lastShownText = shownText;
        snapshot = { ...shown, state: withDefaultTreeLabel(shown.state) };
        restoringNote.hidden = !shown.restoring;
        target.inert = Boolean(shown.restoring);
        for (const id of selection) {
          const item = selectingClosed ? findClosedItem(snapshot.state.closed.groups, id) : findItem(snapshot.state, id);
          if (!item) selection.delete(id);
        }
        render();
      }
      if (message.rename) {
        pendingRename = message.rename;
        ensureTreesHeadingOpen();
        render();
      }
      // NR4: wait for the tree path to render, even if the view row is still handling a click.
      if (reveal) {
        pendingReveal = reveal;
        if (ensureTreesHeadingOpen()) render();
        const drawn = rendering;
        void drawn.then(() => { if (rendering === drawn) revealActive(); });
      }
      if (message.showInTree && ensureTreesHeadingOpen()) render();
      if (message.showInTree) void rendering.then(() => {
        const row = treeRow(message.showInTree);
        row?.scrollIntoView({ block: 'nearest' });
        row?.querySelector('.row-title')?.focus({ preventScroll: true });
      });
    });
    port.onDisconnect.addListener(() => {
      void chrome.runtime.lastError;
      panelLifecycle('panel-port-disconnected', stopped ? 'document-leaving' : 'port-disconnected', windowId);
      connectReason = 'retry-after-disconnect';
      port = undefined;
      for (const request of sessionRequests.values()) request.reject(Object.assign(new Error('The connection to Arbora closed.'), { disconnected: true }));
      sessionRequests.clear();
      folderRequest?.resolve();
      folderRequest = undefined;
      newTree.disabled = true;
      if (!stopped) setTimeout(start, 500);
    });
    send('connect', undefined, { windowId, panelTabId: panelTab?.id, panelId });
    syncConnected?.();
    const claim = editClaim;
    void reclaimEdit(ask, claim, (message) => {
      if (editClaim !== claim) return;
      editClaim = null;
      editClaimLost?.(message);
    });
  }

  function start() {
    connect().catch(() => showMessage("Arbora couldn't load its Trees."));
  }
  window.addEventListener('pagehide', () => {
    stopped = true;
    clearTimeout(inactiveTimer);
    clearTimeout(viewClickTimer);
    port?.disconnect();
  });
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local' || !changes.treesExpanded) return;
    treesExpanded = changes.treesExpanded.newValue === true;
    render();
  });
  chrome.storage.local.get('treesExpanded').then(({ treesExpanded: stored }) => {
    treesExpanded = stored === true;
    render();
  }, () => {});
  let visibilityChanged = false;
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local' || !changes.views) return;
    visibilityChanged = true;
    views = normalizeViewVisibility(changes.views.newValue);
    syncVisibility();
    render();
  });
  chrome.storage.local.get('views').then(({ views: stored }) => {
    if (visibilityChanged) return;
    views = normalizeViewVisibility(stored);
    syncExpanded = false;
    chrome.storage.local.get('syncedExpansion').then(({ syncedExpansion = {} }) => {
      syncExpanded = syncedExpansion.section === true;
      syncVisibility();
    }).catch(() => {});
    syncVisibility();
    render();
  }, () => {});
  if (!incognito) chrome.extension.isAllowedIncognitoAccess?.().then((allowed) => { allowPrivate = allowed; }, () => {});
  if (!incognito) watchPreferences((values, keys) => {
    if (!keys.some((key) => ['arboraFolderFavicons', 'arboraCustomFolderIcons', 'duplicateTree', 'hibernatedTree'].includes(key))) return;
    folderIconPreferences = values;
    render();
  }).catch(() => {});
  start();
  // Called when the saved live state or the Tree icons changed elsewhere (for example in Settings).
  return {
    requestSession,
    choosePlace,
    onSyncConnect(listener) {
      syncConnected = listener;
    },
    requestSync: ask,
    setSyncAvailability,
    setSyncDevices,
    // ED11: the session panel and the Edit view follow the lock; `claimEdit` keeps this panel's claim.
    onEditLock(listener) {
      editLockListener = listener;
      listener(editLock);
    },
    claimEdit(claim) { editClaim = claim; },
    // ED11: the worker refused this panel's claim after a reconnect (another window is editing).
    onEditClaimLost(listener) { editClaimLost = listener; },
    refresh: () => send('refresh'),
    setInactiveDays(days) {
      if (days === inactiveDays) return;
      inactiveDays = days;
      render();
    },
  };
}
