import { MAX_FOLDER_DEPTH } from './live-model.js';
import { countTabs } from './closed-history.js';
import { maxIconSize, readTreeIcons } from './tree-icons.js';
import { decodeBase64, encodeBase64 } from './session-crypto.js';

const deviceIdPattern = /^[\da-f]{4}$/i;
const uuid = /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i;
const utc = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;
const imageTypes = new Set(['image/png', 'image/svg+xml', 'image/x-icon']);
const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
const emojiUnit = /^(?:\p{Emoji_Presentation}|\p{Emoji}\uFE0F|[#*0-9]\uFE0F?\u20E3|\p{Extended_Pictographic})\p{Emoji_Modifier}?$/u;
const flag = /^\p{Regional_Indicator}{2}$/u;
const subdivisionFlag = /^\u{1F3F4}[\u{E0061}-\u{E007A}]+\u{E007F}$/u;

function fail() {
  throw new TypeError("Arbora couldn't read the session data.");
}

function string(value) {
  return typeof value === 'string' ? value : fail();
}

function boolean(value) {
  return typeof value === 'boolean' ? value : fail();
}

function id(value) {
  return string(value) || fail();
}

function date(value) {
  return utc.test(string(value)) && Number.isFinite(Date.parse(value)) ? value : fail();
}

function list(value) {
  return Array.isArray(value) ? value : fail();
}

function record(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : fail();
}

function nullable(value, check) {
  return value === null ? null : check(value);
}

export function validDeviceName(value) {
  return typeof value === 'string' && value.trim().length > 0 && Array.from(value).length <= 30;
}

function iconEntry(entry) {
  if (!entry || typeof entry !== 'object') return null;
  if (Object.hasOwn(entry, 'emoji')) {
    const { emoji } = entry;
    if (Object.hasOwn(entry, 'mime') || Object.hasOwn(entry, 'data') || typeof emoji !== 'string' ||
        emoji.length > 32 || [...graphemes.segment(emoji)].length !== 1) return null;
    const sequence = emoji.split('\u200D');
    if (flag.test(emoji) || subdivisionFlag.test(emoji) ||
        sequence.every((unit) => !/^\p{Emoji_Component}$/u.test(unit) && emojiUnit.test(unit))) return { emoji };
    return null;
  }
  const { mime, data } = entry;
  if (!imageTypes.has(mime) || typeof data !== 'string' || data.length > 4 * Math.ceil(maxIconSize / 3)) return null;
  try {
    const bytes = decodeBase64(data);
    return bytes.length > 0 && bytes.length <= maxIconSize ? { mime, data } : null;
  } catch {
    return null;
  }
}

function copyNode(node, depth, kinds, icon, closed, seen, tabs) {
  record(node);
  const { kind } = node;
  if (!kinds.includes(kind) || (kind === 'folder' && depth > MAX_FOLDER_DEPTH)) fail();
  const copy = { id: id(node.id), kind, excluded: boolean(node.excluded) };
  if (seen.has(copy.id)) fail();
  seen.add(copy.id);
  if (closed) {
    const { closedAt = closed.closedAt, path = closed.path } = node;
    copy.closedAt = date(closedAt);
    copy.path = list(path).map(string);
    if (kind === 'tab') copy.vivaldiSessionId = nullable(node.vivaldiSessionId, string);
  }
  if (kind === 'tab') {
    copy.url = string(node.url);
    copy.title = string(node.title);
    copy.customName = nullable(node.customName, string);
    tabs?.add(copy.id);
  } else {
    copy.name = string(node.name);
    copy.expanded = boolean(node.expanded);
    if (kind === 'tree') {
      if (node.nameFontWeight !== undefined) {
        if (!['default', 'bold', 'normal'].includes(node.nameFontWeight)) fail();
        copy.nameFontWeight = node.nameFontWeight;
      }
      if (node.nameFontStyle !== undefined) {
        if (!['default', 'italic', 'normal'].includes(node.nameFontStyle)) fail();
        copy.nameFontStyle = node.nameFontStyle;
      }
      copy.isDefault = boolean(node.isDefault);
      copy.iconId = icon(node.iconId);
      copy.color = nullable(node.color, (value) => /^#[\da-f]{6}$/i.test(string(value)) ? value : fail());
    }
    if (kind === 'folder' && ['custom', 'capture', 'follow'].includes(node.iconMode)) {
      copy.iconMode = node.iconMode;
      copy.iconId = icon(node.iconId);
    }
    const childDefaults = closed ? { closedAt: copy.closedAt, path: [...copy.path, copy.name] } : undefined;
    copy.children = list(node.children).map((child) =>
      copyNode(child, depth + 1, ['folder', 'tab'], icon, childDefaults, seen, tabs));
  }
  return copy;
}

function copyInfo(info) {
  record(info);
  const { deviceId, deviceName, installKey, fileType, scope, name, order } = info;
  if (!deviceIdPattern.test(string(deviceId)) || !validDeviceName(deviceName) ||
      !['current', 'auto', 'named'].includes(fileType) || !['full', 'window', 'tree', 'folder'].includes(scope) ||
      (fileType !== 'named' && (name !== '' || scope !== 'full')) || (order !== null && !Number.isFinite(order))) fail();
  decodeBase64(installKey, 16);
  const sessionId = uuid.test(string(info.sessionId)) ? info.sessionId : fail();
  const parentId = nullable(info.parentId, (value) => uuid.test(string(value)) && value !== sessionId ? value : fail());
  return {
    deviceId: deviceId.toLowerCase(), deviceName, installKey, fileType, scope, sessionId, parentId,
    name: string(name), created: date(info.created), modified: date(info.modified), trashed: nullable(info.trashed, date),
    order, appVersion: string(info.appVersion),
    ...(['windows', 'android'].includes(info.platform) && { platform: info.platform }),
    ...(fileType === 'auto' && info.importedCurrent === true && { importedCurrent: true }),
  };
}

// Copy exactly the portable fields. The caller can pass the result across browser contexts
// without pulling in live browser IDs, preferences, or fields a newer writer added.
export function readSessionDocument(document, { sync = false } = {}) {
  record(document);
  const info = copyInfo(document.info);
  if (sync && (info.fileType !== 'current' || info.scope !== 'full' || !info.platform ||
      Object.hasOwn(document, 'closed'))) fail();
  const sourceIcons = record(document.icons);
  const icons = Object.create(null);
  function icon(key) {
    if (typeof key !== 'string' || !Object.hasOwn(sourceIcons, key)) return null;
    if (Object.hasOwn(icons, key)) return key;
    const entry = iconEntry(sourceIcons[key]);
    if (!entry) return null;
    icons[key] = entry;
    return key;
  }
  const seen = new Set();
  const windows = list(record(document.trees).windows).map((window) => {
    const key = id(record(window).id);
    if (seen.has(key)) fail();
    seen.add(key);
    const tabs = new Set();
    const trees = list(window.trees).map((tree, index) => {
      const copy = copyNode(tree, 0, ['tree'], icon, undefined, seen, tabs);
      if (copy.isDefault !== (index === 0) || (copy.isDefault && copy.name !== 'Default')) fail();
      return copy;
    });
    if (!trees.length || !Number.isSafeInteger(window.order) || window.order < 0 ||
        (window.active !== null && !tabs.has(window.active))) fail();
    // Session change 6 (SW1, File Format §3.2): browserOrder is optional. One that doesn't list exactly
    // this window's tabs, each once, is ignored (the tab-bar order is lost); the rest of the file still opens.
    const saved = window.browserOrder;
    const order = Array.isArray(saved) && saved.length === tabs.size && new Set(saved).size === tabs.size &&
      saved.every((tabId) => tabs.has(tabId)) ? saved : undefined;
    return { id: key, ...(order && { browserOrder: [...order] }), ...(window.name != null && { name: string(window.name) }),
      order: window.order, expanded: boolean(window.expanded), active: window.active,
      excluded: boolean(window.excluded), trees };
  });
  if (info.scope !== 'full' && windows.length !== 1) fail();
  const summary = record(document.info.summary);
  const counts = { tabs: 0, trees: 0, windows: windows.length };
  for (const window of windows) {
    counts.tabs += countTabs(window.trees);
    counts.trees += window.trees.length;
  }
  if (Object.keys(counts).some((key) => !Number.isSafeInteger(summary[key]) || summary[key] < 0)) fail();
  const result = {
    ...(Object.hasOwn(document, 'treeNameBoldDefault') && { treeNameBoldDefault: boolean(document.treeNameBoldDefault) }),
    ...(Object.hasOwn(document, 'treeNameItalicDefault') && { treeNameItalicDefault: boolean(document.treeNameItalicDefault) }),
    info: { ...info, summary: counts },
    trees: { windows },
    icons,
  };
  if (info.scope === 'full' && !sync) {
    const remaining = new Set(windows.map(({ id: key }) => key));
    result.closed = {
      ...(document.closed?.expanded === false && { expanded: false }),
      groups: list(record(document.closed).groups).map((group) => {
        const { closedWindow, windowRef } = record(group);
        const closedAt = closedWindow === undefined ? undefined : date(record(closedWindow).closedAt);
        if (closedAt === undefined ? !remaining.delete(windowRef) : windowRef !== undefined) fail();
        const groupIds = new Set();
        const inherited = closedAt === undefined ? {} : { closedAt, path: [] };
        const items = list(group.items).map((node) =>
          copyNode(node, node.kind === 'tree' ? 0 : 1, ['tree', 'folder', 'tab'], icon, inherited, groupIds));
        return {
          ...(closedAt === undefined ? { windowRef } : { closedWindow: {
            closedAt, ...(closedWindow.name != null && { name: string(closedWindow.name) }),
          } }),
          ...(group.expanded === false && { expanded: false }),
          items,
        };
      }),
    };
  }
  return result;
}

async function portableIcon(icon) {
  if (icon?.type === 'emoji') return iconEntry({ emoji: icon.text });
  if (icon?.type === 'image') return iconEntry({ mime: icon.mime, data: icon.data });
  if (icon?.type === 'builtin') {
    const response = await fetch(chrome.runtime.getURL('icons/trees/' + icon.file));
    if (!response.ok) return null;
    return iconEntry({ mime: 'image/svg+xml', data: encodeBase64(new Uint8Array(await response.arrayBuffer())) });
  }
  return null;
}

// For partial sessions the caller supplies the already-scoped window, including its Default
// Tree. Browser selection and opening a file into the live model are Session Management work.
export async function buildSessionDocument(state, info, device, loadIcons = readTreeIcons, { sync = false } = {}) {
  state = structuredClone(state);
  const liveIcons = await loadIcons();
  const keys = new Map();
  const icons = Object.create(null);
  async function mapIcon(key, storedImage) {
    if (!keys.has(key)) {
      const entry = storedImage ? iconEntry({ mime: 'image/png', data: storedImage }) : await portableIcon(liveIcons.get(key));
      const fileKey = entry ? 'i-' + crypto.randomUUID() : null;
      if (fileKey) icons[fileKey] = entry;
      keys.set(key, fileKey);
    }
    return keys.get(key);
  }
  async function project(node, closedAt, path = [], depth = 0) {
    if (node.incognito) return null;
    if (depth > MAX_FOLDER_DEPTH + 1) fail();
    const copy = { ...node, excluded: node.excluded ?? false };
    if (node.kind === 'tree') copy.iconId = await mapIcon(node.iconId);
    if (node.kind === 'folder' && node.iconMode) {
      copy.iconId = node.folderFavicon ? await mapIcon(node.folderFavicon, node.folderFavicon) : await mapIcon(node.iconId);
    }
    if (node.children) {
      copy.children = [];
      const ownPath = closedAt !== undefined ? node.path ?? path : path;
      for (const child of node.children) {
        const projected = await project(child, closedAt, [...ownPath, node.name], depth + 1);
        if (projected) copy.children.push(projected);
      }
    }
    if (closedAt !== undefined) {
      copy.closedAt = node.closedAt ?? closedAt;
      copy.path = node.path ?? path;
      if (node.kind === 'tab') copy.vivaldiSessionId = node.vivaldiSessionId ?? null;
    }
    return copy;
  }
  const windows = [];
  for (const window of state.windows) {
    if (window.incognito) continue;
    const trees = [];
    for (const tree of window.trees) {
      const projected = await project(tree);
      if (projected) trees.push(projected);
    }
    const rows = new Set();
    function collect(nodes) { for (const node of nodes) { if (node.kind === "tab") rows.add(node.id); else collect(node.children); } }
    collect(trees);
    const order = window.browserOrder?.filter(id => rows.has(id));
    windows.push({ id: window.id, ...(order?.length === rows.size && new Set(order).size === rows.size && { browserOrder: order }), ...(window.name != null && { name: window.name }),
      order: windows.length, expanded: window.expanded, excluded: window.excluded ?? false,
      active: containsTab(trees, window.active) ? window.active : null, trees });
  }
  const now = new Date().toISOString();
  const { deviceId, deviceName, installKey, appVersion } = device;
  const file = {
    ...(Object.hasOwn(state, 'treeNameBoldDefault') && { treeNameBoldDefault: state.treeNameBoldDefault }),
    ...(Object.hasOwn(state, 'treeNameItalicDefault') && { treeNameItalicDefault: state.treeNameItalicDefault }),
    info: {
      name: '', scope: 'full', sessionId: crypto.randomUUID(), parentId: null,
      created: now, modified: now, trashed: null, order: null,
      ...info, deviceId, deviceName, installKey, appVersion, summary: { tabs: 0, trees: 0, windows: 0 },
    },
    trees: { windows }, icons,
  };
  if (file.info.scope === 'full' && !sync) {
    const open = new Set(windows.map(({ id: key }) => key));
    const privateWindows = new Set(state.windows.filter((window) => window.incognito).map(({ id: key }) => key));
    file.closed = { expanded: state.closed.expanded, groups: [] };
    for (const group of state.closed.groups) {
      if (group.incognito || privateWindows.has(group.windowRef)) continue;
      // NS11 / #133: the whole Closed section is kept. A file can only point at open windows, so a
      // group whose window isn't open is kept as a closed-window group and its items survive.
      const orphan = !group.closedWindow && !open.has(group.windowRef);
      const closedAt = group.closedWindow?.closedAt ?? (orphan ? newestClosedAt(group.items) ?? now : undefined);
      const items = [];
      for (const item of group.items) {
        const projected = await project(item, closedAt ?? item.closedAt ?? now);
        if (projected) items.push(projected);
      }
      const { windowRef, ...rest } = group;
      file.closed.groups.push(orphan ? { ...rest, closedWindow: { closedAt }, items } : { ...group, items });
    }
  }
  return readSessionDocument(file, { sync });
}

function containsTab(nodes, active) {
  return active !== null && nodes.some((node) =>
    node.kind === 'tab' ? node.id === active : containsTab(node.children, active));
}

// CL9 expires a closed-window group by its time, so an orphan group takes its newest item's time.
function newestClosedAt(items) {
  const times = items.map((item) => item.closedAt).filter((time) => typeof time === 'string' && !Number.isNaN(Date.parse(time)));
  return times.sort((a, b) => Date.parse(b) - Date.parse(a))[0];
}
