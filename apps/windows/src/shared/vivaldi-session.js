// #75: reads a session that Vivaldi saved (a .bin file in its Sessions folder) and the list of saved sessions
// (sessions.json next to them). Same reading as tools/vivaldi-to-arbora.mjs, without Node: the file is
// Chromium's session log (SNSS), where later commands win, and Vivaldi's command 21 carries each tab's
// Workspace, stack and custom title. Only reads; nothing is written back.

const utf8 = new TextDecoder('utf-8');
const utf16 = new TextDecoder('utf-16le');
const PLACEHOLDER = '/src/placeholder/placeholder.html';

// Command numbers in Chromium's session service, as the script reads them.
const TAB_WINDOW = 0, TAB_INDEX = 2, NAVIGATION = 6, SELECTED_NAVIGATION = 7, WINDOW_TYPE = 9, PINNED = 12,
  TAB_CLOSED = 16, WINDOW_CLOSED = 17, VIVALDI_TAB_DATA = 21;

function pickle(body) {
  const view = new DataView(body.buffer, body.byteOffset, body.byteLength);
  let at = 4; // payload size
  const int = () => { const value = view.getInt32(at, true); at += 4; return value; };
  const bytes = (length) => {
    if (length < 0 || at + length > body.length) throw new RangeError('Damaged record');
    const value = body.subarray(at, at + length);
    at += (length + 3) & ~3;
    return value;
  };
  return { int, string: () => utf8.decode(bytes(int())), string16: () => utf16.decode(bytes(int() * 2)) };
}

// An Arbora placeholder stands for the page it holds.
function page(url, title) {
  try {
    const address = new URL(url);
    if (address.protocol === 'chrome-extension:' && address.pathname === PLACEHOLDER && address.searchParams.get('url')) {
      return { url: address.searchParams.get('url'), title: address.searchParams.get('title') || title };
    }
  } catch { /* not a URL: kept as it is */ }
  return { url, title };
}

const text = (value) => (typeof value === 'string' ? value : '');
// Workspace IDs are numbers that JSON may give as 123.0; the key is their integer part as text.
export const workspaceKey = (id) => (Number.isFinite(id) ? String(Math.trunc(id)) : null);

/**
 * `bytes`: the .bin file as a Uint8Array. Returns { windows: [{ tabs: [{ url, title, workspace, group,
 * groupTitle, customName }] }] }, normal windows only, tabs in tab-strip order; web panels are left out.
 */
export function parseVivaldiSession(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes.length < 8 || utf8.decode(bytes.subarray(0, 4)) !== 'SNSS' || ![1, 3].includes(view.getInt32(4, true))) {
    throw new Error('This is not a session file that Vivaldi saved.');
  }
  const tabs = new Map();
  const windows = new Map();
  const tabOf = (id) => tabs.get(id) ?? tabs.set(id, { id, nav: new Map(), ext: {} }).get(id);
  const windowOf = (id) => windows.get(id) ?? windows.set(id, { id, type: 0 }).get(id);
  for (let at = 8; at + 2 <= bytes.length;) {
    const size = view.getUint16(at, true);
    at += 2;
    if (!size || at + size > bytes.length) break;
    const command = bytes[at];
    const body = bytes.subarray(at + 1, at + size);
    at += size;
    try {
      const data = new DataView(body.buffer, body.byteOffset, body.byteLength);
      const n = (offset) => data.getInt32(offset, true);
      if (command === TAB_WINDOW) tabOf(n(4)).window = n(0);
      else if (command === TAB_INDEX) tabOf(n(0)).index = n(4);
      else if (command === NAVIGATION) {
        const p = pickle(body);
        const tab = tabOf(p.int());
        const entry = p.int();
        tab.nav.set(entry, { url: p.string(), title: p.string16() });
      } else if (command === SELECTED_NAVIGATION) tabOf(n(0)).selected = n(4);
      else if (command === WINDOW_TYPE) windowOf(n(0)).type = n(4);
      else if (command === PINNED) tabOf(n(0)).pinned = body[4] !== 0;
      else if (command === TAB_CLOSED) tabs.delete(n(0));
      else if (command === WINDOW_CLOSED) {
        windows.delete(n(0));
        for (const tab of [...tabs.values()]) if (tab.window === n(0)) tabs.delete(tab.id);
      } else if (command === VIVALDI_TAB_DATA) {
        const p = pickle(body);
        const tab = tabOf(p.int());
        const ext = JSON.parse(p.string());
        tab.ext = ext && typeof ext === 'object' ? ext : {};
      }
    } catch { /* a damaged record is skipped, as Vivaldi does */ }
  }
  const byWindow = new Map();
  for (const tab of tabs.values()) {
    if (tab.window === undefined || tab.ext.panelId || !tab.nav.size) continue; // web panels are not tabs
    if (windows.get(tab.window)?.type) continue; // popups, app windows
    const entry = tab.nav.get(tab.selected) ?? tab.nav.get(Math.max(...tab.nav.keys()));
    const { url, title } = page(entry.url, entry.title);
    if (!url) continue;
    const list = byWindow.get(tab.window) ?? byWindow.set(tab.window, []).get(tab.window);
    list.push({
      index: Number.isInteger(tab.index) ? tab.index : Infinity, url, title,
      workspace: workspaceKey(tab.ext.workspaceId),
      group: text(tab.ext.group) || null,
      groupTitle: text(tab.ext.fixedGroupTitle).trim() || null,
      customName: text(tab.ext.fixedTitle).trim() || null,
    });
  }
  return {
    windows: [...byWindow.keys()].sort((a, b) => a - b).map((id) => ({
      tabs: byWindow.get(id).sort((a, b) => a.index - b.index).map(({ index, ...tab }) => tab),
    })),
  };
}

/**
 * `json`: Vivaldi's sessions.json. Returns its saved sessions: [{ title, filename, created (ms or null),
 * workspaces: [{ key, name, emoji, icon (SVG text) }] }], folders flattened, in the file's order.
 */
export function savedSessions(json) {
  const found = [];
  (function walk(items) {
    for (const item of Array.isArray(items) ? items : []) {
      if (!item || typeof item !== 'object') continue;
      if (typeof item.filename === 'string' && /^[^\\/]+\.bin$/i.test(item.filename)) {
        found.push({
          title: text(item.title).trim() || (/^backup\.bin$/i.test(item.filename) ? 'Vivaldi backup' : item.filename),
          filename: item.filename,
          created: Number.isFinite(item.createtime) ? item.createtime : null,
          workspaces: (Array.isArray(item.workspaces) ? item.workspaces : [])
            .map((workspace) => ({
              key: workspaceKey(workspace?.id), name: text(workspace?.name).trim(),
              emoji: text(workspace?.emoji).trim() || null,
              icon: text(workspace?.icon).trim().startsWith('<svg') ? text(workspace.icon).trim() : null,
            }))
            .filter(({ key }) => key),
        });
      }
      walk(item.children);
    }
  })(Array.isArray(json) ? json : [json]);
  return found;
}
