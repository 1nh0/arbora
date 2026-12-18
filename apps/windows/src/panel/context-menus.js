import { viewTitles } from '../shared/tab-views.js';
import { normalizeViewVisibility } from '../shared/settings-preferences.js';

// RM1-RM4 and CM5: the entries of every right-click menu, as data. The panel gives it the callbacks
// (`a`) that call the existing operations; this module only decides which items show, in which order, and
// which are greyed placeholders (CM4: no `run`). Nothing here touches the page, so it can be unit-tested.
//
// An entry is { label, run, checked?, submenu?, accessKey?, shortcut? }; `null` is a separator (FB3).

const placeholder = (label, accessKey) => ({ label, accessKey });
// Keep menu entries enabled when a caller supplies only a subset of actions (menu previews).
const pending = (label, accessKey) => ({ label, accessKey, run: () => {} });
const saveEntry = (label, accessKey, run) => ({ ...pending(label, accessKey), ...(run && { run }) });

// SV3: Views › is a submenu of checkboxes shared by all section menus.
export function viewsEntry(views, toggle, syncConnected = false) {
  const visibility = normalizeViewVisibility(views);
  const accessKeys = { otherWindows: 'O', unread: 'U', duplicate: 'D', inactive: 'I', hibernated: 'H' };
  return {
    label: 'Views', accessKey: 'V',
    submenu: [
      ...Object.entries({ otherWindows: 'Other Windows', ...viewTitles }).map(([key, label]) => ({
        label, accessKey: accessKeys[key], checked: visibility[key], run: () => toggle(key, !visibility[key]),
      })),
      ...(syncConnected ? [{ label: 'Synced Tabs', accessKey: 'S', checked: visibility.syncedTabs,
        run: () => toggle('syncedTabs', !visibility.syncedTabs) }] : [placeholder('Synced Tabs', 'S')]),
    ],
  };
}

const plural = (count, noun) => `${count} ${noun}${count === 1 ? '' : 's'}`;

// RM1: a single tab. `hibernated` greys out Reload (only if it's loaded).
export function tabMenu(a, { hibernated = false, allowPrivate = false, incognito = false } = {}) {
  return [
    { label: 'New Tab', accessKey: 'N', run: a.newTab },
    { label: 'New Folder', accessKey: 'F', run: a.newFolder },
    { label: 'New Window', accessKey: 'W', run: a.newWindow },
    { label: 'Duplicate', accessKey: 'D', run: a.duplicate },
    // --D-- LT12: the private-copy callback is available only on normal tabs with private access.
    ...(!incognito && allowPrivate ? [{ label: 'Open in Private Window', accessKey: 'I', run: a.openPrivate }] : []),
    null,
    { label: 'Activate', accessKey: 'A', run: a.activate },
    { label: 'Reload', accessKey: 'R', run: hibernated ? undefined : a.reload },
    { label: 'Hibernate', accessKey: 'H', run: a.hibernate },
    null,
    placeholder('Pin', 'P'),
    null,
    { label: 'Rename', accessKey: 'E', run: a.rename },
    null,
    { label: 'Copy URL', accessKey: 'U', run: a.copyUrl },
    { label: 'Move to Folder', accessKey: 'M', run: a.moveToFolder },
    ...(incognito ? [] : [null, placeholder('Save as Bookmark', 'B'), placeholder('Save All as Bookmark', 'S')]),
    null,
    { label: 'Close', accessKey: 'C', run: a.close },
    null,
    { label: 'Expand All Folders', accessKey: 'X', run: a.expandAll },
    { label: 'Collapse All Folders', accessKey: 'L', run: a.collapseAll },
  ];
}

// RM2: a folder.
export function folderMenu(a, { incognito = false } = {}) {
  return [
    { label: 'New Tab', accessKey: 'N', run: a.newTab },
    { label: 'New Folder', accessKey: 'F', run: a.newFolder },
    { label: 'New Window', accessKey: 'W', run: a.newWindow },
    { label: 'Duplicate', accessKey: 'D', run: a.duplicate },
    null,
    { label: 'Reload', accessKey: 'R', run: a.reload },
    { label: 'Hibernate', accessKey: 'H', run: a.hibernate },
    null,
    { label: 'Rename', accessKey: 'E', run: a.rename },
    ...(!incognito && a.changeIcon ? [{ label: 'Change Icon…', accessKey: 'I', run: a.changeIcon }] : []),
    null,
    { label: 'Move to Folder', accessKey: 'M', run: a.moveToFolder },
    ...(incognito ? [] : [null, placeholder('Save All as Bookmark', 'S'), null, saveEntry('Save Folder', 'A', a.save)]),
    null,
    { label: 'Close', accessKey: 'C', run: a.close },
    null,
    { label: 'Expand All Folders', accessKey: 'X', run: a.expandAll },
    { label: 'Collapse All Folders', accessKey: 'L', run: a.collapseAll },
  ];
}

// RM3: a Tree. The Default Tree can't be renamed (DT4) and has no Close item (DT7).
export function treeMenu(a, { isDefault = false, views, toggleView, incognito = false, syncConnected = false, nameFontWeight = 'default', nameFontStyle = 'default' }) {
  return [
    { label: 'New Tab', accessKey: 'N', run: a.newTab },
    { label: 'New Folder', accessKey: 'F', run: a.newFolder },
    { label: 'New Tree', accessKey: 'T', run: a.newTree },
    { label: 'New Window', accessKey: 'W', run: a.newWindow },
    null,
    { label: 'Reload', accessKey: 'R', run: a.reload },
    { label: 'Hibernate', accessKey: 'H', run: a.hibernate },
    null,
    { label: 'Rename', accessKey: 'E', run: isDefault ? undefined : a.rename },
    { label: 'Tree name font', accessKey: 'O', submenu: [['Use default', 'default', 'U'], ['Bold', 'bold', 'B'], ['Normal', 'normal', 'N']].map(([label, weight, accessKey]) =>
      ({ label, accessKey, checked: nameFontWeight === weight, run: a.setNameFont && (() => a.setNameFont(weight)) })) },
    { label: 'Tree name style', accessKey: 'Y', submenu: [['Use default', 'default', 'U'], ['Italic', 'italic', 'I'], ['Normal', 'normal', 'N']].map(([label, style, accessKey]) =>
      ({ label, accessKey, checked: nameFontStyle === style, run: a.setNameStyle && (() => a.setNameStyle(style)) })) },
    // Session change 6: Change Icon opens the Tree icon picker in a floating window (not in private windows, PW10).
    ...(incognito ? [] : [{ label: 'Change Icon…', accessKey: 'I', run: a.changeIcon }]),
    ...(incognito ? [] : [null, placeholder('Save All as Bookmark', 'S'), null, saveEntry('Save Tree', 'A', a.save)]),
    null,
    ...(isDefault ? [] : [{ label: 'Close', accessKey: 'C', run: a.close }, null]),
    { label: 'Expand All Folders', accessKey: 'X', run: a.expandAll },
    { label: 'Collapse All Folders', accessKey: 'L', run: a.collapseAll },
    ...(incognito ? [] : [null, viewsEntry(views, toggleView, syncConnected)]),
  ];
}

// RM4: several selected tabs (N is the number of selected tabs, CM2).
export function selectionMenu(count, a, { incognito = false } = {}) {
  const tabs = plural(count, 'Tab');
  return [
    { label: `New Folder with ${tabs}`, accessKey: 'F', run: a.newFolder },
    { label: `Duplicate ${tabs}`, accessKey: 'D', run: a.duplicate },
    null,
    { label: `Reload ${tabs}`, accessKey: 'R', run: a.reload },
    null,
    { label: `Hibernate ${tabs}`, accessKey: 'H', run: a.hibernate },
    null,
    placeholder(`Pin ${tabs}`, 'P'),
    null,
    { label: `Move ${tabs} to Folder`, accessKey: 'M', run: a.moveToFolder },
    ...(incognito ? [] : [null, placeholder(`Save ${plural(count, 'Tab')} as Bookmarks`, 'S')]),
    null,
    { label: `Close ${tabs}`, accessKey: 'C', run: a.close },
  ];
}

// SY3 / YO1 / YO5 / YO7: Synced Tabs are read-only, so their menus expose only
// actions that copy the remote data into this device or copy URLs to the clipboard.
export function syncedItemMenu(kind, a, { windowHasMultiple = false } = {}) {
  if (kind === 'tab') return [
    { label: 'Open', accessKey: 'O', run: a.open }, null,
    { label: 'Copy', accessKey: 'C', run: a.copy },
  ];
  return [
    { label: 'Open', accessKey: 'O', run: a.open },
    { label: 'Restore…', accessKey: 'R', run: a.restore },
    ...(kind === 'window' && windowHasMultiple ? [{ label: 'Save as Session', accessKey: 'S', run: a.save }] : []),
    null,
    { label: 'Copy', accessKey: 'C', run: a.copy }, null,
    { label: 'Expand All Folders', accessKey: 'E', run: a.expandAll },
    { label: 'Collapse All Folders', accessKey: 'L', run: a.collapseAll }, null,
    { label: 'Views', accessKey: 'V', submenu: a.views },
  ];
}

export function syncedDeviceMenu(a) {
  return [
    { label: 'Open All in New Window', accessKey: 'O', run: a.openAll },
    { label: 'Restore…', accessKey: 'R', run: a.restore }, null,
    { label: 'Save as Session', accessKey: 'S', run: a.save }, null,
    { label: 'Expand All Folders', accessKey: 'E', run: a.expandAll },
    { label: 'Collapse All Folders', accessKey: 'L', run: a.collapseAll },
  ];
}

export function syncedSelectionMenu(count, a) {
  return [{ label: `Open ${count} Tabs`, accessKey: 'O', run: a.open }];
}

// CM5: a window section header.
export function windowMenu(a, { views, toggleView, incognito = false, syncConnected = false }) {
  return [
    { label: 'Rename', accessKey: 'R', run: a.rename }, null,
    ...(incognito ? [] : [saveEntry('Save Window', 'S', a.save), null]),
    { label: 'Expand All Folders', accessKey: 'X', run: a.expandAll },
    { label: 'Collapse All Folders', accessKey: 'L', run: a.collapseAll },
    ...(incognito ? [] : [null, viewsEntry(views, toggleView, syncConnected)]),
  ];
}

// CM5: the Trees section header (Layout CS7): acts on every window shown in this panel.
// Session change 6 (SW3): with only one window there is no window header, so Rename Window is here.
export function treesMenu(a, { views, toggleView, incognito = false, syncConnected = false }) {
  return [
    ...(a.renameWindow ? [{ label: 'Rename Window', accessKey: 'R', run: a.renameWindow }, null] : []),
    { label: 'Expand All Folders', accessKey: 'X', run: a.expandAll },
    { label: 'Collapse All Folders', accessKey: 'L', run: a.collapseAll },
    ...(incognito ? [] : [null, viewsEntry(views, toggleView, syncConnected)]),
  ];
}

// CM5: the Closed section header. Session change 6: Clear All empties the whole Closed section (it asks first).
export function closedMenu(a, { views, toggleView, syncConnected = false }) {
  return [
    { label: 'Expand All', accessKey: 'X', run: a.expandAll },
    { label: 'Collapse All', accessKey: 'L', run: a.collapseAll },
    ...clearAll(a),
    null,
    viewsEntry(views, toggleView, syncConnected),
  ];
}

// UN5, DU5, IN5, HI4: view rows share the ordinary tab actions and add actions
// specific to the view where the user opened the menu.
export function viewTabMenu(view, a) {
  return [
    { label: 'Activate', accessKey: 'A', run: a.activate },
    ...(view === 'unread' ? [{ label: 'Mark as Read', accessKey: 'K', run: a.markRead }] : []),
    ...(view === 'hibernated' ? [{ label: 'Wake', accessKey: 'W', run: a.wake }] : []),
    null,
    { label: 'Show in Tree', accessKey: 'S', run: a.showInTree },
    null,
    ...(view === 'duplicate' ? [{ label: 'Close Other Duplicates', accessKey: 'D', run: a.closeOthers }, null] : []),
    ...(view === 'inactive' ? [{ label: 'Hibernate', accessKey: 'H', run: a.hibernate }, { label: 'Reload', accessKey: 'R', run: a.reload }, null] : []),
    { label: 'Copy URL', accessKey: 'U', run: a.copyUrl },
    { label: 'Move to Folder', accessKey: 'M', run: a.moveToFolder },
    null,
    { label: 'Close', accessKey: 'C', run: a.close },
  ];
}

export function viewSelectionMenu(view, count, a) {
  const tabs = plural(count, 'Tab');
  return [
    ...(view === 'unread' ? [{ label: `Mark ${count} as Read`, accessKey: 'R', run: a.markRead }] : []),
    ...(view === 'inactive' ? [{ label: `Hibernate ${tabs}`, accessKey: 'H', run: a.hibernate }] : []),
    ...(view === 'hibernated' ? [{ label: `Wake ${tabs}`, accessKey: 'W', run: a.wake }] : []),
    { label: `Move ${tabs} to Folder`, accessKey: 'M', run: a.moveToFolder },
    { label: `Close ${tabs}`, accessKey: 'C', run: a.close },
  ];
}

export function viewHeaderMenu(view, a, { views, toggleView, incognito = false, syncConnected = false }) {
  const action = {
    unread: { label: 'Mark All as Read', accessKey: 'M', run: a.markRead },
    inactive: { label: 'Hibernate All', accessKey: 'H', run: a.hibernate },
    hibernated: { label: 'Wake All', accessKey: 'W', run: a.wake },
  }[view];
  if (incognito) return action ? [action] : [];
  return [...(action ? [action, null] : []), viewsEntry(views, toggleView, syncConnected)];
}

export function closedItemMenu(kind, count, a) {
  if (count > 1) {
    const items = plural(count, kind === 'tab' ? 'Tab' : 'Folder');
    return [
      { label: 'Restore ' + items, accessKey: 'R', run: a.restore },
      null,
      { label: 'Clear ' + items, accessKey: 'C', run: a.remove },
      ...clearAll(a),
    ];
  }
  return [
    { label: 'Restore', accessKey: 'R', run: a.restore },
    ...(kind === 'tab' ? [{ label: 'Copy URL', accessKey: 'U', run: a.copyUrl }] : []),
    null,
    { label: 'Clear', accessKey: 'C', run: a.remove },
    ...clearAll(a),
  ];
}

// Session change 4: Clear All empties the whole Closed section (it asks first).
// Session change 6: Delete is now called Clear in the Closed menus; Clear All moves to the A key.
function clearAll(a) {
  return a.clearAll ? [null, { label: 'Clear All', accessKey: 'A', run: a.clearAll }] : [];
}

export function closedWindowMenu(a) {
  return [{ label: 'Restore Window', accessKey: 'R', run: a.restore }, null, { label: 'Clear', accessKey: 'C', run: a.remove }, ...clearAll(a)];
}

export { folderContents } from '../shared/tree-actions.js';

// FB5: the texts of "Close folder".
export function closeFolderDialog(folder, { tabs, folders }, incognito = false) {
  const parts = [plural(tabs, 'tab'), ...(folders ? [plural(folders, 'folder')] : [])];
  return {
    title: `Close folder "${folder.name}"?`,
    text: `This closes ${parts.join(' and ')}. ${incognito ? 'This cannot be undone.' : 'You can restore them from Closed.'}`,
    action: 'Close Folder',
  };
}

// Session Management Layout ED5: a tab in the Edit view. `excluded` ticks Excluded and adds Delete (ED7).
// Open in New Private Window shows only when Arbora is allowed in private windows (PW8).
export function editTabMenu(a, { excluded = false, allowPrivate = false, trashed = false } = {}) {
  return [
    { label: 'Open', accessKey: 'O', run: trashed ? undefined : a.open },
    {
      label: 'Open Link', accessKey: 'L',
      submenu: [
        // ED5: Open Link in Active Tab removed — owner decision #89 (2b), doc to be updated
        // 5: a tab from a session goes to Dynamic.
        ...(a.openHere ? [{ label: 'Open in Dynamic', accessKey: 'D', run: a.openHere }] : []),
        { label: 'Open Link in New Tab', accessKey: 'N', run: a.openTab },
        { label: 'Open Link in Background Tab', accessKey: 'B', run: a.openBackground },
        null,
        { label: 'Open in New Window', accessKey: 'W', run: a.newWindow },
        // --D-- LT12: the private-window callback is available only with private access.
        ...(allowPrivate ? [{ label: 'Open in New Private Window', accessKey: 'P', run: a.openPrivate }] : []),
      ],
    },
    { label: 'Copy Link', accessKey: 'C', run: a.copyLink },
    null,
    { label: 'New Window', accessKey: 'W', run: a.newWindow },
    null,
    { label: 'Rename', accessKey: 'R', run: a.rename },
    { label: 'Move to Folder', accessKey: 'M', run: a.moveToFolder },
    null,
    { label: 'Excluded', accessKey: 'E', checked: excluded, run: a.toggleExcluded },
    ...(excluded ? [{ label: 'Delete', accessKey: 'D', run: a.remove }] : []),
    null,
    { label: 'Expand All Folders', accessKey: 'X', run: a.expandAll },
    { label: 'Collapse All Folders', accessKey: 'A', run: a.collapseAll },
  ];
}

// ED9: a folder, a Tree or the Window row (the Default Tree: Rename greyed, DT4) in the Edit view.
export function editFolderMenu(a, { excluded = false, isDefault = false, kind } = {}) {
  return [
    // 5: a Tree opens in this window, a folder asks where.
    ...(a.openHere && !isDefault ? [{ label: kind === 'folder' ? 'Add to a Tree…' : 'Add to my Trees', accessKey: 'O', run: a.openHere }] : []),
    { label: 'New Window', accessKey: 'W', run: a.newWindow },
    null,
    { label: 'Rename', accessKey: 'R', run: isDefault ? undefined : a.rename },
    ...(kind === 'folder' ? [{ label: 'Move to Folder', accessKey: 'M', run: a.moveToFolder }] : []),
    null,
    { label: 'Excluded', accessKey: 'E', checked: excluded, run: a.toggleExcluded },
    ...(excluded ? [{ label: 'Delete', accessKey: 'D', run: a.remove }] : []),
    null,
    { label: 'Expand All Folders', accessKey: 'X', run: a.expandAll },
    { label: 'Collapse All Folders', accessKey: 'L', run: a.collapseAll },
  ];
}

// ED9: a window section header in the Edit view (sessions with several windows).
export function editWindowMenu(a, { excluded = false } = {}) {
  return [
    { label: 'Excluded', accessKey: 'E', checked: excluded, run: a.toggleExcluded },
    ...(excluded ? [null, { label: 'Delete', accessKey: 'D', run: a.remove }] : []),
  ];
}

// Session list menus (SM1, SM4, SM5).
export function sessionMenu(a, { canVersion = false, canRename = false, manual = false } = {}) {
  return [
    { label: 'Open', accessKey: 'O', run: a.open }, null,
    { label: 'New…', accessKey: 'N', run: a.save }, null,
    { label: 'Edit / View Contents', accessKey: 'E', run: a.edit }, null,
    ...(canVersion ? [{ label: 'Save New Version…', accessKey: 'S', run: a.saveVersion }] : []),
    { label: 'Duplicate as New Session', accessKey: 'U', run: a.duplicate },
    ...(canRename ? [{ label: 'Rename', accessKey: 'R', run: a.rename }] : []),
    ...(manual ? [{ label: 'Move to Top', accessKey: 'M', run: a.move }] : []),
    null, { label: 'Delete', accessKey: 'D', run: a.remove },
  ];
}

export function trashedSessionMenu(a) {
  return [
    { label: 'Edit / View Contents', accessKey: 'E', run: a.edit }, null,
    { label: 'Restore', accessKey: 'R', run: a.restore }, null,
    { label: 'Delete', accessKey: 'D', run: a.remove },
  ];
}

export function trashHeaderMenu(empty) {
  return [{ label: 'Empty Trash', accessKey: 'E', run: empty }];
}
