import { createLiveState } from './live-model.js';
import { copySyncedTreeIcon, readTreeIcons, saveTreeIcon } from './tree-icons.js';
import { encodeBase64 } from './session-crypto.js';

// EC2: the panel shows this message once after the live state was rebuilt from a session file.
export const recoveryNoticeKey = 'recoveryNotice';
export const replacementNoticeKey = 'sessionReplacementNotice';

const pad = (value) => String(value).padStart(2, '0');

export function recoveryMessage(isoDate) {
  const date = new Date(isoDate);
  const text = `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
  return `Arbora restored your tree from ${text}.`;
}

function openNode(node, iconIds, now) {
  if (node.kind === 'tab') {
    return {
      id: node.id, kind: 'tab', url: node.url, title: node.title, customName: node.customName,
      openedAt: now, unread: false, lastActiveAt: null,
    };
  }
  const copy = { id: node.id, kind: node.kind, name: node.name, expanded: node.expanded };
  if (node.kind === 'tree') {
    Object.assign(copy, { ...(node.nameFontWeight !== undefined && {nameFontWeight: node.nameFontWeight}), ...(node.nameFontStyle !== undefined && {nameFontStyle: node.nameFontStyle}), isDefault: node.isDefault, iconId: iconIds.get(node.iconId) ?? null, color: node.color });
  }
  if (node.kind === 'folder' && node.iconMode) {
    Object.assign(copy, { iconMode: node.iconMode, iconId: iconIds.get(node.iconId) ?? null });
  }
  copy.children = node.children.map((child) => openNode(child, iconIds, now));
  return copy;
}

function closedNode(node, iconIds, useHistory) {
  const copy = { id: node.id, kind: node.kind, closedAt: node.closedAt, path: node.path };
  if (node.kind === 'tab') {
    Object.assign(copy, {
      url: node.url, title: node.title, customName: node.customName,
      vivaldiSessionId: useHistory ? node.vivaldiSessionId : null,
    });
  } else {
    Object.assign(copy, { name: node.name, expanded: node.expanded });
    if (node.kind === 'tree') {
      Object.assign(copy, { ...(node.nameFontWeight !== undefined && {nameFontWeight: node.nameFontWeight}), ...(node.nameFontStyle !== undefined && {nameFontStyle: node.nameFontStyle}), isDefault: node.isDefault, iconId: iconIds.get(node.iconId) ?? null, color: node.color });
    }
    if (node.kind === 'folder' && node.iconMode) {
      Object.assign(copy, { iconMode: node.iconMode, iconId: iconIds.get(node.iconId) ?? null });
    }
    copy.children = node.children.map((child) => closedNode(child, iconIds, useHistory));
  }
  return copy;
}

// Turn a full session document (the Current file or a safety copy) back into live state.
// Unread marks and last-active times aren't saved in files (NS11), so tabs come back read.
// `iconIds` maps the file's icon keys to this browser's Tree icon IDs.
export function liveStateFromDocument(document, iconIds = new Map(), now = Date.now()) {
  const state = createLiveState();
  if (typeof document.treeNameBoldDefault === 'boolean') state.treeNameBoldDefault = document.treeNameBoldDefault;
  if (typeof document.treeNameItalicDefault === 'boolean') state.treeNameItalicDefault = document.treeNameItalicDefault;
  state.windows = document.trees.windows.map((window) => ({
    id: window.id, ...(window.browserOrder && { browserOrder: [...window.browserOrder] }), ...(window.name != null && { name: window.name }), expanded: window.expanded, active: window.active,
    trees: window.trees.map((tree) => openNode(tree, iconIds, now)),
  }));
  state.closed.expanded = document.closed?.expanded ?? false;
  state.closed.groups = (document.closed?.groups ?? []).map((group) => ({
    ...(group.closedWindow ? { closedWindow: { ...group.closedWindow } } : { windowRef: group.windowRef }),
    expanded: group.expanded ?? false,
    items: group.items.map((item) => closedNode(item, iconIds, !document.info.importedCurrent)),
  }));
  return state;
}

// Map a file's icons to icons this browser already has (presets, built-ins, uploads), saving
// an uploaded copy only when none matches.
export async function matchTreeIcons(fileIcons, { read = readTreeIcons, save = saveTreeIcon, loadBuiltIn, synced = false } = {}) {
  const known = await read();
  const builtIns = new Map();
  const fetchBuiltIn = loadBuiltIn ?? (async (file) => {
    const response = await fetch(chrome.runtime.getURL('icons/trees/' + file));
    return response.ok ? encodeBase64(new Uint8Array(await response.arrayBuffer())) : null;
  });
  const ids = new Map();
  for (const [key, entry] of Object.entries(fileIcons)) {
    if (entry.emoji !== undefined) {
      const id = 'emoji-' + entry.emoji;
      const match = [...known.values()].find((icon) => icon.type === 'emoji' && icon.text === entry.emoji);
      ids.set(key, synced ? match?.id ?? await copySyncedTreeIcon(key, entry) : known.has(id) ? id : null);
      continue;
    }
    let match = null;
    for (const icon of known.values()) {
      if (icon.type === 'image' && icon.mime === entry.mime && icon.data === entry.data) match = icon.id;
      else if (icon.type === 'builtin' && entry.mime === 'image/svg+xml') {
        if (!builtIns.has(icon.id)) builtIns.set(icon.id, await fetchBuiltIn(icon.file).catch(() => null));
        if (builtIns.get(icon.id) === entry.data) match = icon.id;
      }
      if (match) break;
    }
    ids.set(key, match ?? (synced ? await copySyncedTreeIcon(key, entry) : await save('Recovered icon', entry.mime, entry.data)));
  }
  return ids;
}
