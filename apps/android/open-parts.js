/* Opening from Synced tabs or from a saved session keeps the structure: synced Add merges matching paths,
 * a folder goes where the user chose, loose tabs go to Dynamic. Pure planning: no browser tab is touched here.
 * A source ("device") is {name, icons, treeNameBoldDefault, treeNameItalicDefault, windows: [{id, order, trees}]}. */
'use strict';
(() => {
  const node = typeof module === 'object' && module.exports;
  const SamePage = () => node ? require('./same-page.js') : globalThis.ArboraSamePage;
  const Restore = () => node ? require('./sync-restore.js') : globalThis.AndroidSyncRestore;
  const byOrder = (a, b) => a.order - b.order || String(a.id).localeCompare(String(b.id));
  const label = value => String(value || '').slice(0, 128).trim() || 'Untitled';

  /** A saved session in the shape of a source, with its own images as icons. */
  function fromSession(session, name) {
    const icons = {};
    const iconId = icon => {
      if (icon?.type === 'unicode') { const id = 'e:' + icon.value; icons[id] = {emoji: icon.value}; return id; }
      const asset = icon?.type === 'asset' && session.assets.find(a => a.id === icon.assetId);
      if (!asset) return null;
      icons[asset.id] = {mime: asset.mime, data: asset.base64};
      return asset.id;
    };
    const style = folder => Object.fromEntries(['nameFontWeight', 'nameFontStyle', 'iconMode'].filter(key => folder[key] !== undefined).map(key => [key, folder[key]]));
    const children = parent => {
      const rows = [...session.folders.filter(f => f.parentId === parent.id).sort(byOrder), ...session.activeTabs.filter(t => t.folderId === parent.id).sort(byOrder)];
      const order = session.mixedOrder?.find(entry => entry.folderId === parent.id)?.children;
      if (order) { const ranks = new Map(order.map((id, i) => [id, i])); rows.sort((a, b) => (ranks.get(a.id) ?? Infinity) - (ranks.get(b.id) ?? Infinity)); }
      return rows.map(item => item.type ? holder(item, 'folder') : {id: item.id, kind: 'tab', url: item.url, title: item.title, customName: item.customLabel});
    };
    const holder = (folder, kind) => ({id: folder.id, kind, name: folder.name, isDefault: folder.id === session.inboxId, iconId: iconId(folder.icon),
      color: folder.color, ...style(folder), children: children(folder)});
    return {name, sourceId: session.sessionId, icons, ownIcons: true, treeNameBoldDefault: session.treeNameBoldDefault, treeNameItalicDefault: session.treeNameItalicDefault,
      windows: [{id: 'session', order: 0, trees: session.folders.filter(f => f.parentId === null).sort(byOrder).map(f => holder(f, 'tree'))}]};
  }

  /** The chosen parts: one node, a set of ticked ids, or everything in the window or device. */
  function choose(device, {windowId, nodeId, ids}) {
    const trees = [...device.windows].sort((a, b) => a.order - b.order).filter(w => windowId == null || w.id === windowId).flatMap(w => w.trees);
    if (nodeId != null) {
      const find = list => { for (const item of list || []) { if (item.id === nodeId) return item; const inside = find(item.children); if (inside) return inside; } return null; };
      const found = find(trees);
      return found ? [found] : [];
    }
    if (!ids) return trees;
    const wanted = new Set(ids);
    const prune = item => item.kind === 'tab' ? item : {...item, children: item.children.filter(child => wanted.has(child.id)).map(prune)};
    const collect = item => wanted.has(item.id) ? [prune(item)] : (item.children || []).flatMap(collect);
    return trees.flatMap(collect);
  }

  async function plan({device, merge = false, pick, folderId = null, session, runtime, core, model, newId, now, iconPngs, openable, defer = () => false}) {
    // An empty Dynamic brings nothing.
    const parts = choose(device, pick).filter(part => !(part.isDefault && !part.children.length));
    if (!parts.length) throw Error('Nothing to open here. Refresh and try again.');
    if (parts.some(part => part.kind === 'folder') && !session.folders.some(f => f.id === folderId)) throw Error('Choose where to put the folder.');
    const assets = [...session.assets];
    const iconFor = Restore().iconReader({device, assets, iconPngs});
    const folders = [...session.folders], created = [], opened = [], taken = new Map();
    const loose = session.activeTabs.filter(t => t.folderId === session.inboxId).sort(byOrder);
    const linked = new Set(runtime.bindings.map(([, id]) => id));
    loose.sort((a, b) => linked.has(b.id) - linked.has(a.id)); // an open one before a closed one
    const key = SamePage().key;
    // A synced Tree or folder claims each local tab only once across the whole device.
    // Single-page opens and saved-session copies retain the Dynamic-only behaviour.
    const mergePaths = merge && parts.some(part => part.kind !== 'tab');
    const byUrl = new Map();
    if (mergePaths) {
      for (const tab of session.activeTabs) {
        if (!tab.url) continue;
        if (!byUrl.has(tab.url)) byUrl.set(tab.url, []);
        byUrl.get(tab.url).push(tab);
      }
    }
    const take = (tab, parent) => {
      if (mergePaths) {
        const candidates = byUrl.get(tab.url) || [];
        // Prefer a live binding, then the intended location, then a loose tab.
        const score = t => (linked.has(t.id) ? 4 : 0) +
          (t.folderId === parent ? 2 : t.folderId === session.inboxId ? 1 : 0);
        let best = null;
        for (const t of candidates) {
          if (!taken.has(t.id) && (!best || score(t) > score(best))) best = t;
        }
        return best;
      }
      const free = loose.filter(t => !taken.has(t.id) && t.url && tab.url);
      const found = free.find(t => key(t.url, t.title) === key(tab.url, tab.title)) || free.find(t => t.url === tab.url);
      return found || null;
    };
    const added = [], order = new Map(), depth = new Map();
    const depthOf = id => { let n = 0; for (let f = folders.find(x => x.id === id); f; f = folders.find(x => x.id === f.parentId)) n++; return n; };
    const place = (parent, id) => { if (!order.has(parent)) order.set(parent, []); order.get(parent).push(id); };
    function addTab(tab, parent) {
      const found = take(tab, parent);
      const customLabel = typeof tab.customName === 'string' && tab.customName ? tab.customName.slice(0, core.LIMITS.labelChars) : null;
      if (found) {
        taken.set(found.id, {folderId: parent, customLabel: found.customLabel ?? customLabel});
        if (parent !== session.inboxId) place(parent, found.id);
        opened.push(found.id);
        return;
      }
      const url = typeof tab.url === 'string' && tab.url && tab.url.length <= core.LIMITS.urlChars ? tab.url : null;
      const id = newId();
      added.push({id, folderId: parent, url, title: String(tab.title || '').slice(0, core.LIMITS.titleChars), customLabel,
        metadata: {pinned: false}, icon: null, urlUnavailableReason: url ? null : 'legacy-title-only'});
      place(parent, id);
      opened.push(id);
    }
    async function addFolder(item, parent) {
      // Deeper than a session allows: its contents go into the folder above.
      const level = parent === null ? 1 : (depth.get(parent) ?? depthOf(parent)) + 1;
      if (level > core.LIMITS.depth) { for (const child of item.children) await add(child, parent); return; }
      const name = label(item.isDefault ? device.name : item.name);
      const existing = mergePaths && folders.find(f =>
        f.id !== session.inboxId && f.parentId === parent && f.name === name);
      if (existing) {
        if (parent !== null && !order.get(parent)?.includes(existing.id)) place(parent, existing.id);
        for (const child of item.children) await add(child, existing.id);
        return;
      }
      const id = newId(), isTree = parent === null;
      const folder = {id, type: isTree ? 'tree' : 'folder', name, parentId: parent,
        order: folders.filter(f => f.parentId === parent).length, icon: await iconFor(item.iconId),
        color: isTree && typeof item.color === 'string' && /^#[\da-f]{6}$/i.test(item.color) ? item.color : null, ...(!isTree && item.iconMode && {iconMode: item.iconMode})};
      if (isTree) {
        // It keeps the look it has there, also when that comes from the source's own default.
        const bold = item.nameFontWeight ?? 'default', italic = item.nameFontStyle ?? 'default';
        folder.nameFontWeight = bold === 'default' && typeof device.treeNameBoldDefault === 'boolean' ? (device.treeNameBoldDefault ? 'bold' : 'normal') : bold;
        if (italic !== 'default' || device.treeNameItalicDefault === true) folder.nameFontStyle = italic === 'default' ? 'italic' : italic;
      }
      folders.push(folder); created.push(id); depth.set(id, level);
      if (parent !== null) place(parent, id);
      for (const child of item.children) await add(child, id);
    }
    const add = (item, parent) => item.kind === 'tab' ? addTab(item, parent) : addFolder(item, parent);
    for (const part of parts) {
      if (part.kind === 'tab') addTab(part, session.inboxId);
      else await addFolder(part, part.kind === 'tree' ? null : folderId);
    }
    const groups = new Map();
    const tabs = [...session.activeTabs.filter(t => !(taken.has(t.id) && taken.get(t.id).folderId !== t.folderId)).sort((a, b) => a.order - b.order),
      ...session.activeTabs.filter(t => taken.has(t.id) && taken.get(t.id).folderId !== t.folderId), ...added];
    // The order inside each folder follows the source.
    const rank = new Map([...order.values()].flatMap(list => list).map((id, i) => [id, i]));
    const activeTabs = tabs.map((t, i) => [taken.has(t.id) ? {...t, ...taken.get(t.id)} : t, rank.has(t.id) ? 1e7 + rank.get(t.id) : i])
      .sort((a, b) => a[1] - b[1]).map(([t]) => { const n = groups.get(t.folderId) || 0; groups.set(t.folderId, n + 1); return {...t, order: n}; });
    const mixed = new Map((session.mixedOrder || []).map(entry => [entry.folderId, entry.children]));
    // Rebuild source ordering too, so moved tabs leave no stale mixed-order IDs.
    let moved = 0;
    for (const t of session.activeTabs) {
      if (taken.has(t.id) && taken.get(t.id).folderId !== t.folderId) {
        moved++;
        if (!order.has(t.folderId)) order.set(t.folderId, []);
      }
    }
    for (const [parent, ids] of order) {
      const shown = [...folders.filter(f => f.parentId === parent).sort(byOrder), ...activeTabs.filter(t => t.folderId === parent)].map(x => x.id);
      const before = mixed.get(parent) || runtime.syncedOrder?.[parent] || [];
      const fresh = new Set(ids);
      mixed.set(parent, [...new Set([...before, ...shown])].filter(id => shown.includes(id) && !fresh.has(id)).concat(ids));
    }
    const next = core.validateSession({...session, folders, activeTabs, assets,
      mixedOrder: [...mixed].map(([id, children]) => ({folderId: id, children})), revision: session.revision + 1, updatedAt: model.stamp(session, now)});
    const byId = new Map(next.activeTabs.map(t => [t.id, t]));
    // A folder with one tab is still a batch. A direct tap on a synced tab is explicit.
    const direct = pick.nodeId != null && parts[0].kind === 'tab';
    return {session: next, created, count: opened.length, moved,
      already: [...taken.keys()].filter(id => linked.has(id)).length,
      open: opened.filter(id => !linked.has(id) && openable(byId.get(id).url) && (direct || !defer(byId.get(id).url))),
      manual: opened.filter(id => !openable(byId.get(id).url)).length};
  }
  const api = {fromSession, choose, plan};
  if (node) module.exports = api; else globalThis.ArboraOpenParts = api;
})();
