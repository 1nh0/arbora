// CA4-CA6: what a double-click or middle-click does, decided from the item and the current selection.
// `selection` is the Set of selected item ids; an item is "multi-selected" when it is one of several.
export const MIDDLE_CLICK_COMMANDS = Object.freeze({
  hibernate: 'hibernate',
  duplicate: 'duplicate',
  reload: 'reload',
});

export function inMultiSelection(selection, id) {
  return selection.size > 1 && selection.has(id);
}

// CA4: single tab, folder or Tree opens inline rename; the Default Tree (DT4) and a multi-selection do nothing.
export function canRenameOnDoubleClick(node, selection) {
  return !node.isDefault && !inMultiSelection(selection, node.id);
}

// CA5: only a single tab (not part of a multi-selection) runs the Settings action.
// Returns { type: 'close-tab' } or { type: 'tab-command', command } for the service worker, or undefined.
export function middleClickAction(node, selection, setting) {
  if (node.kind !== 'tab' || inMultiSelection(selection, node.id)) return undefined;
  if (setting === 'close') return { type: 'close-tab' };
  const type = MIDDLE_CLICK_COMMANDS[setting];
  return type && { type: 'tab-command', command: { type, tabId: node.id } };
}
