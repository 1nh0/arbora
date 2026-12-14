// Rev.10: Restore… for synced items. Pure helpers (no browser APIs) so the rules can be unit tested.
// Modes: 'add' = today's Open, 'replace' = replace the current session (rule I4), 'window' = a new window.
export const restoreModes = ['add', 'replace', 'window'];

const defaultTree = () => ({
  id: 'synced-default', kind: 'tree', name: 'Default', isDefault: true, iconId: null, color: null, expanded: true, children: [],
});

const wrapWindow = (tree) => ({
  id: 'synced-part', order: 0, expanded: true, active: null, excluded: false, trees: [defaultTree(), tree],
});

// The Tree a synced Tree or folder becomes: the device's default Tree takes the device name (as Open does);
// a folder comes in inside a Tree named after it.
export function syncedPartTree(scope, item, deviceName) {
  if (scope === 'tree') return item.isDefault ? { ...item, name: deviceName, isDefault: false } : item;
  if (scope === 'folder') {
    return { id: 'synced-folder-root', kind: 'tree', name: item.name, isDefault: false, iconId: null, color: null,
      expanded: true, children: [item] };
  }
  throw new Error('The synced item is no longer available.');
}

// The session-file windows a Replace loads: a whole device one window each, a window one window,
// a Tree or folder one new window.
export function syncedReplaceWindows(scope, { windows, item, deviceName }) {
  if (scope === 'device' || scope === 'window') {
    if (!Array.isArray(windows) || !windows.length || windows.some((window) => !Array.isArray(window?.trees))) {
      throw new Error('The synced item is no longer available.');
    }
    return windows;
  }
  if (!item || item.kind !== scope) throw new Error('The synced item is no longer available.');
  return [wrapWindow(syncedPartTree(scope, item, deviceName))];
}

export function restoreWords(scope) {
  return {
    add: scope === 'tree' ? 'Adds it as a new Tree in this window.'
      : scope === 'folder' ? 'Adds it below the active tab in this window.' : 'Opens it in a new window.',
    replace: scope === 'device' ? 'Closes everything open and opens one window for each synced window.'
      : 'Closes everything open and opens this in one new window.',
    window: scope === 'device' ? 'Opens one new window for each synced window.' : 'Opens it in a new window.',
  };
}
