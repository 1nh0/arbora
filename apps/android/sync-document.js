/* Arbora for Android sync: the sync file's document (Session File Format v0.11 §3).
 * build():  the live native tabs and stacks -> a document Windows can read (platform "android").
 * read():   a decrypted document from any device -> a plain, checked copy for display.
 * Two sources, chosen in Settings › Sync ("What this phone syncs"):
 * build() — native stacks (default), an export only:
 *   each native window -> one window with its Default Tree;
 *   a native stack     -> a folder named after the stack;
 *   a tab in no stack  -> directly under the Default Tree.
 * Private tabs and Arbora's own pages are already left out by the live read. */
'use strict';
(() => {
  const crypto = globalThis.ArboraSyncCrypto;
  const files = globalThis.ArboraSyncFiles;
  const MAX_FOLDER_DEPTH = 16;
  const MAX_NODES = 100000;
  const deviceIdPattern = /^[\da-f]{4}$/i;
  const uuid = /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i;
  const utc = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;

  // Tree icons (Session File Format "icons"): {emoji} or {mime, data}. Windows writes PNG, SVG and ICO
  // images up to 256 KB; Android shows them as they are and converts them to small PNGs on restore.
  // Session File Format v0.12 §3.4: exactly one emoji (one grapheme cluster, skin tones and ZWJ sequences
  // allowed), at most 32 UTF-16 code units. The same rule as Windows (apps/windows/src/shared/session-document.js).
  const graphemes = typeof Intl === 'object' && Intl.Segmenter ? new Intl.Segmenter(undefined, {granularity: 'grapheme'}) : null;
  const emojiUnit = /^(?:\p{Emoji_Presentation}|\p{Emoji}\u{FE0F}|[#*0-9]\u{FE0F}?\u{20E3}|\p{Extended_Pictographic})\p{Emoji_Modifier}?$/u;
  const singleEmoji = value => {
    if (typeof value !== 'string' || !value || value.length > 32 || !graphemes || [...graphemes.segment(value)].length !== 1) return false;
    if (/^\p{Regional_Indicator}{2}$/u.test(value) || /^\u{1F3F4}[\u{E0061}-\u{E007A}]+\u{E007F}$/u.test(value)) return true;
    return value.split('\u{200D}').every(unit => !/^\p{Emoji_Component}$/u.test(unit) && emojiUnit.test(unit));
  };
  const MAX_ICON_BYTES = 256 * 1024;
  // Session File Format §3.4: only these three image types; anything else (WebP included) is a missing icon.
  const iconImageTypes = new Set(['image/png', 'image/svg+xml', 'image/x-icon']);
  function iconEntry(entry) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null;
    // Session File Format §3.4: either mime and data, or emoji, never both; both means the icon is missing.
    if (Object.hasOwn(entry, 'emoji') && (Object.hasOwn(entry, 'mime') || Object.hasOwn(entry, 'data'))) return null;
    if (Object.hasOwn(entry, 'emoji')) {
      const {emoji} = entry;
      return singleEmoji(emoji) ? {emoji} : null;
    }
    const {mime, data} = entry;
    if (!iconImageTypes.has(mime) || typeof data !== 'string' || data.length > 4 * Math.ceil(MAX_ICON_BYTES / 3) ||
        !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) return null;
    return {mime, data};
  }
  const hexColor = value => typeof value === 'string' && /^#[\da-f]{6}$/i.test(value) ? value : null;

  const validDeviceName = value => typeof value === 'string' && value.trim().length > 0 && Array.from(value).length <= 30;

  function countTabs(nodes) {
    let count = 0;
    for (const node of nodes) count += node.kind === 'tab' ? 1 : countTabs(node.children);
    return count;
  }

  function build(live, device, options = {}) {
    const stackTitles = new Map((live.stacks || []).map(stack => [stack.key, stack.title]));
    const byWindow = new Map();
    for (const tab of live.tabs || []) {
      if (!byWindow.has(tab.windowId)) byWindow.set(tab.windowId, []);
      byWindow.get(tab.windowId).push(tab);
    }
    const windows = [];
    for (const windowId of [...byWindow.keys()].sort((a, b) => a - b)) {
      const tabs = byWindow.get(windowId).slice().sort((a, b) => (a.index - b.index) || (a.id - b.id));
      const children = [];
      const folders = new Map();
      let active = null;
      for (const tab of tabs) {
        const node = {id: 't' + tab.id, kind: 'tab', excluded: false,
          url: String(tab.url || tab.pendingUrl || ''), title: typeof tab.title === 'string' ? tab.title : '',
          customName: null};
        if (tab.active === true && active === null) active = node.id;
        if (Number.isSafeInteger(tab.groupId) && tab.groupId >= 0) {
          const key = String(windowId) + ':' + String(tab.groupId);
          if (!folders.has(key)) {
            const folder = {id: `f${windowId}-${tab.groupId}`, kind: 'folder', excluded: false,
              name: String(stackTitles.get(key) || 'Untitled stack').slice(0, 200), expanded: false, children: []};
            folders.set(key, folder);
            children.push(folder);
          }
          folders.get(key).children.push(node);
        } else {
          children.push(node);
        }
      }
      windows.push({id: 'w' + windowId, order: windows.length, expanded: true, active, excluded: false,
        trees: [{id: 'd' + windowId, kind: 'tree', excluded: false, name: 'Default', expanded: true,
          isDefault: true, iconId: null, color: null, children}]});
    }
    return wrap(windows, device, options);
  }

  // "My trees" (Sync setting): the phone's Arbora Trees instead of its native stacks.
  // Android has one window. Inbox is the Default Tree (the file format names it "Default"),
  // then the Trees in their saved order. In each folder: subfolders first, then tabs, as on screen.
  // Folders deeper than the format allows (16) are flattened into the deepest allowed folder.
  function buildFromTrees(session, device, options = {}) {
    if (!session || !Array.isArray(session.folders) || !Array.isArray(session.activeTabs)) {
      throw new Error('The Tree isn’t available yet, so nothing was uploaded.');
    }
    const byOrder = (a, b) => (a.order - b.order) || String(a.id).localeCompare(String(b.id));
    const childFolders = parentId => session.folders.filter(folder => folder.parentId === parentId).sort(byOrder);
    const folderTabs = folderId => session.activeTabs.filter(tab => tab.folderId === folderId).sort(byOrder);
    const color = hexColor;
    const icons = {};
    const assets = new Map((Array.isArray(session.assets) ? session.assets : []).map(asset => [asset.id, asset]));
    // Container icons are stored under stable, file-local keys.
    const treeIcon = folder => {
      let entry = null;
      if (folder.icon?.type === 'unicode') entry = iconEntry({emoji: folder.icon.value});
      else if (folder.icon?.type === 'asset') {
        const asset = assets.get(folder.icon.assetId);
        // Windows reads PNG, SVG and ICO; Android also keeps WebP, which isn't uploaded.
        if (asset?.mime === 'image/png') entry = iconEntry({mime: asset.mime, data: asset.base64});
      }
      if (!entry) return null;
      const key = 'i-' + folder.id;
      icons[key] = entry;
      return key;
    };
    const tabNode = tab => ({id: String(tab.id), kind: 'tab', excluded: false, url: String(tab.url || ''),
      title: typeof tab.title === 'string' ? tab.title : '',
      customName: typeof tab.customLabel === 'string' && tab.customLabel ? tab.customLabel : null});
    const contents = (folderId, depth) => {
      const out = [];
      const children = [...childFolders(folderId), ...folderTabs(folderId)];
      const order = session.mixedOrder?.find(entry=>entry.folderId===folderId)?.children;
      if (order) { const ranks=new Map(order.map((id,i)=>[id,i])); children.sort((a,b)=>(ranks.get(a.id)??Infinity)-(ranks.get(b.id)??Infinity)); }
      for (const folder of children) {
        if (!folder.type) { out.push(tabNode(folder)); continue; }
        if (depth < MAX_FOLDER_DEPTH) {
          out.push({id: String(folder.id), kind: 'folder', excluded: false, name: String(folder.name || 'Untitled').slice(0, 200),
            expanded: true, ...(folder.iconMode && {iconMode: folder.iconMode, iconId: treeIcon(folder)}), children: contents(folder.id, depth + 1)});
        } else {
          out.push(...contents(folder.id, depth));
        }
      }
      return out;
    };
    // Written only when a Tree uses it: readers that don't know italic skip it.
    const italic = folder => folder?.nameFontStyle !== undefined ? {nameFontStyle: folder.nameFontStyle} : {};
    const inbox = {id: String(session.inboxId), kind: 'tree', excluded: false, name: 'Default', expanded: true,
      isDefault: true, ...(session.folders.find(f => f.id === session.inboxId)?.nameFontWeight !== undefined &&
        {nameFontWeight: session.folders.find(f => f.id === session.inboxId).nameFontWeight}),
      ...italic(session.folders.find(f => f.id === session.inboxId)), iconId: null, color: null, children: contents(session.inboxId, 0)};
    const trees = childFolders(null).filter(folder => folder.id !== session.inboxId).map(folder => ({
      id: String(folder.id), kind: 'tree', excluded: false, name: String(folder.name || 'Untitled').slice(0, 200), expanded: true,
      isDefault: false, ...(folder.nameFontWeight !== undefined && {nameFontWeight: folder.nameFontWeight}), ...italic(folder), iconId: treeIcon(folder), color: color(folder.color), children: contents(folder.id, 0)}));
    const windows = [{id: 'w1', order: 0, expanded: true, active: null, excluded: false, trees: [inbox, ...trees]}];
    return {...wrap(windows, device, options, icons),
      ...(typeof session.treeNameBoldDefault === 'boolean' && {treeNameBoldDefault: session.treeNameBoldDefault}),
      ...(session.treeNameItalicDefault === true && {treeNameItalicDefault: true})};
  }

  function wrap(windows, device, {now = new Date(), newId = () => globalThis.crypto.randomUUID()} = {}, icons = {}) {
    const stamp = now.toISOString();
    const summary = {tabs: 0, trees: 0, windows: windows.length};
    for (const window of windows) {
      summary.tabs += countTabs(window.trees);
      summary.trees += window.trees.length;
    }
    return {
      info: {
        deviceId: device.deviceId, deviceName: device.deviceName, installKey: device.installKey,
        fileType: 'current', scope: 'full', sessionId: newId(), parentId: null, name: '',
        created: stamp, modified: stamp, trashed: null, order: null, summary,
        appVersion: device.appVersion, platform: 'android',
      },
      trees: {windows}, icons,
    };
  }

  // What counts as a change: not the session ID or the timestamps, which differ on every build.
  function digest({info, trees, icons = {}, treeNameBoldDefault, treeNameItalicDefault}) {
    // Icons count too, so a changed Tree icon uploads (an empty icons map keeps older digests).
    const parts = [info.deviceName, info.appVersion, trees.windows];
    if (typeof treeNameBoldDefault === 'boolean') parts.push(treeNameBoldDefault);
    if (treeNameItalicDefault === true) parts.push('italic');
    if (Object.keys(icons).length) parts.push(Object.entries(icons).sort(([a], [b]) => a.localeCompare(b)));
    return files.sha256Hex(JSON.stringify(parts));
  }

  function fail() {
    throw new TypeError("Arbora couldn't read the session data.");
  }
  const string = value => typeof value === 'string' ? value : fail();
  const boolean = value => typeof value === 'boolean' ? value : fail();
  const list = value => Array.isArray(value) ? value : fail();
  const record = value => value && typeof value === 'object' && !Array.isArray(value) ? value : fail();
  const date = value => utc.test(string(value)) && Number.isFinite(Date.parse(value)) ? value : fail();

  function copyNode(node, depth, kinds, seen) {
    record(node);
    const kind = node.kind;
    if (!kinds.includes(kind) || (kind === 'folder' && depth > MAX_FOLDER_DEPTH)) fail();
    const id = string(node.id);
    if (!id || seen.has(id) || seen.size > MAX_NODES) fail();
    seen.add(id);
    if (kind === 'tab') {
      return {id, kind, url: string(node.url), title: string(node.title),
        customName: node.customName === null || node.customName === undefined ? null : string(node.customName)};
    }
    const copy = {id, kind, name: string(node.name), expanded: boolean(node.expanded)};
    if (kind === 'tree') {
      if (node.nameFontWeight !== undefined) {
        if (!['default', 'bold', 'normal'].includes(node.nameFontWeight)) fail();
        copy.nameFontWeight = node.nameFontWeight;
      }
      if (['default', 'italic', 'normal'].includes(node.nameFontStyle)) copy.nameFontStyle = node.nameFontStyle;
      copy.isDefault = boolean(node.isDefault);
      if (typeof node.iconId === 'string' && node.iconId) copy.iconId = node.iconId;
      const treeColor = hexColor(node.color);
      if (treeColor) copy.color = treeColor;
    }
    if (kind === 'folder' && ['custom', 'capture', 'follow'].includes(node.iconMode)) {
      copy.iconMode = node.iconMode;
      if (typeof node.iconId === 'string' && node.iconId) copy.iconId = node.iconId;
    }
    copy.children = list(node.children).map(child => copyNode(child, depth + 1, ['folder', 'tab'], seen));
    return copy;
  }

  // The same checks as Windows' readSessionDocument for a sync file (sync: true). Tree icons are kept
  // when valid; a missing or unreadable icon just shows the folder icon.
  function read(document) {
    record(document);
    const info = record(document.info);
    const {deviceId, deviceName, installKey, fileType, scope, name} = info;
    if (!deviceIdPattern.test(string(deviceId)) || !validDeviceName(deviceName) ||
        fileType !== 'current' || scope !== 'full' || name !== '' || !['windows', 'android'].includes(info.platform) ||
        Object.hasOwn(document, 'closed')) fail();
    crypto.decodeBase64(installKey, 16);
    if (!uuid.test(string(info.sessionId))) fail();
    const seen = new Set();
    const windows = list(record(document.trees).windows).map(window => {
      record(window);
      const id = string(window.id);
      if (!id || seen.has(id)) fail();
      seen.add(id);
      const tabIds = new Set();
      const trees = list(window.trees).map((tree, index) => {
        const copy = copyNode(tree, 0, ['tree'], seen);
        if (copy.isDefault !== (index === 0) || (copy.isDefault && copy.name !== 'Default')) fail();
        collectTabs(copy.children, tabIds);
        return copy;
      });
      if (!trees.length || !Number.isSafeInteger(window.order) || window.order < 0 ||
          (window.active !== null && !tabIds.has(window.active))) fail();
      return {id, ...(window.name != null && {name: string(window.name)}), order: window.order,
        expanded: boolean(window.expanded), active: window.active, trees};
    });
    const sourceIcons = document.icons && typeof document.icons === 'object' && !Array.isArray(document.icons) ? document.icons : {};
    const icons = {};
    const keepIcons = nodes => {
      for (const node of nodes) {
        if (node.kind === 'tab') continue;
        if (node.iconId !== undefined) {
          const entry = Object.hasOwn(sourceIcons, node.iconId) ? iconEntry(sourceIcons[node.iconId]) : null;
          if (entry) icons[node.iconId] = entry;
          else delete node.iconId;
        }
        keepIcons(node.children);
      }
    };
    for (const window of windows) keepIcons(window.trees);
    return {
      info: {deviceId: deviceId.toLowerCase(), deviceName, platform: info.platform, modified: date(info.modified),
        installKey, tabs: windows.reduce((sum, window) => sum + countTabs(window.trees), 0)},
      ...(Object.hasOwn(document, 'treeNameBoldDefault') && {treeNameBoldDefault: boolean(document.treeNameBoldDefault)}),
      ...(document.treeNameItalicDefault === true && {treeNameItalicDefault: true}),
      windows, icons,
    };
  }

  function collectTabs(nodes, into) {
    for (const node of nodes) {
      if (node.kind === 'tab') into.add(node.id);
      else collectTabs(node.children, into);
    }
  }

  globalThis.ArboraSyncDocument = {build, buildFromTrees, digest, read, countTabs, validDeviceName, iconEntry, singleEmoji};
})();
