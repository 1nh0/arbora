/* Build an Android session from a checked sync document, before touching native tabs. */
'use strict';
(() => {
  async function localId(source, node) {
    const bytes = new Uint8Array(await crypto.subtle.digest('SHA-256',
      new TextEncoder().encode(JSON.stringify(['arbora-sync-restore', source, node.kind, node.id]))));
    bytes[6] = (bytes[6] & 15) | 128;
    bytes[8] = (bytes[8] & 63) | 128;
    const hex = Array.from(bytes.slice(0, 16), b => b.toString(16).padStart(2, '0')).join('');
    return [hex.slice(0,8), hex.slice(8,12), hex.slice(12,16), hex.slice(16,20), hex.slice(20)].join('-');
  }

  // A restored Tree's icon: an emoji stays text; an image becomes the small PNG the dashboard made
  // (Android keeps PNG/WebP up to 32 KB, at most 32 icons). Anything else keeps the folder icon.
  // Session File Format v0.12 §3.4: exactly one emoji (one grapheme cluster, skin tones and ZWJ sequences
  // allowed), at most 32 UTF-16 code units. The same rule as Windows (apps/windows/src/shared/session-document.js).
  const graphemes = typeof Intl === 'object' && Intl.Segmenter ? new Intl.Segmenter(undefined, {granularity: 'grapheme'}) : null;
  const emojiUnit = /^(?:\p{Emoji_Presentation}|\p{Emoji}\u{FE0F}|[#*0-9]\u{FE0F}?\u{20E3}|\p{Extended_Pictographic})\p{Emoji_Modifier}?$/u;
  const singleEmoji = value => {
    if (typeof value !== 'string' || !value || value.length > 32 || !graphemes || [...graphemes.segment(value)].length !== 1) return false;
    if (/^\p{Regional_Indicator}{2}$/u.test(value) || /^\u{1F3F4}[\u{E0061}-\u{E007A}]+\u{E007F}$/u.test(value)) return true;
    return value.split('\u{200D}').every(unit => !/^\p{Emoji_Component}$/u.test(unit) && emojiUnit.test(unit));
  };
  const MAX_ASSETS = 32, MAX_ASSET_BYTES = 32768, MAX_TOTAL_ASSET_BYTES = 262144;
  const assetBytes = asset => Math.floor(asset.base64.length * 3 / 4) - (asset.base64.endsWith('==') ? 2 : asset.base64.endsWith('=') ? 1 : 0);
  const isPng = base64 => { try { return atob(base64.slice(0, 12)).startsWith('\x89PNG\r\n\x1a\n'); } catch { return false; } };

  function usedAssetIds(session) {
    const ids = new Set();
    const note = icon => { if (icon?.type === 'asset') ids.add(icon.assetId); };
    note(session.treeIcon);
    for (const folder of session.folders) note(folder.icon);
    for (const tab of [...session.activeTabs, ...session.closedTabs]) note(tab.icon);
    for (const tab of session.closedTabs) for (const folder of tab.sourcePath ?? []) note(folder.icon);
    return ids;
  }

  /** Reads a source's icon for a session, adding its image to `assets`. A saved session's own images are used as they are. */
  function iconReader({device, assets, iconPngs = {}}) {
    return async (iconId) => {
      const entry = iconId && device.icons?.[iconId];
      if (!entry) return null;
      if (typeof entry.emoji === 'string') {
        const value = entry.emoji;
        return singleEmoji(value) ? {type:'unicode', value} : null;
      }
      const own = device.ownIcons === true;
      const base64 = own ? entry.data : typeof iconPngs?.[iconId] === 'string' ? iconPngs[iconId] : null;
      if (!base64 || !/^[A-Za-z0-9+/]+={0,2}$/.test(base64) || !own && !isPng(base64)) return null;
      const id = await localId(device.sourceId, {kind:'icon', id:[iconId, base64]});
      const same = assets.find(asset => asset.base64 === base64);
      if (same) return {type:'asset', assetId:same.id};
      if (!assets.some(asset => asset.id === id)) {
        const asset = {id, mime:own ? entry.mime : 'image/png', base64};
        const size = assetBytes(asset);
        const total = assets.reduce((sum, a) => sum + assetBytes(a), 0);
        if (size < 12 || size > MAX_ASSET_BYTES || assets.length >= MAX_ASSETS || total + size > MAX_TOTAL_ASSET_BYTES) return null;
        assets.push(asset);
      }
      return {type:'asset', assetId:id};
    };
  }

  async function plan({device, windowId, treeId, replace, session, runtime, core, model, now, iconPngs = {}}) {
    // Replace keeps the Inbox and the session's own icon, so it keeps the images they use; the rest is
    // pruned below. Starting from no images at all made such a session fail validation (asset-reference).
    const kept = replace
      ? usedAssetIds({...session, folders: session.folders.filter(f => f.id === session.inboxId), activeTabs: [], closedTabs: []})
      : null;
    let assets = (session.assets || []).filter(asset => !kept || kept.has(asset.id));
    const iconFor = iconReader({device, assets, iconPngs});
    const inbox = session.folders.find(f => f.id === session.inboxId);
    const folders = replace ? [inbox] : [...session.folders];
    const activeTabs = replace ? [] : [...session.activeTabs];
    const closedTabs = replace ? [] : [...session.closedTabs];
    const folderIds = new Set(folders.map(f => f.id));
    const tabIds = new Set(activeTabs.map(t => t.id));
    const restored = new Set();
    const OpenPolicy = typeof module === 'object' && module.exports ? require('./manager-session-runtime.js') : globalThis.AndroidSessionRuntime;
    // Add (AD1): a synced tab whose page is already in My Trees (same address and title) is skipped.
    const SamePage = typeof module === 'object' && module.exports ? require('./same-page.js') : globalThis.ArboraSamePage;
    const already = new Set(replace ? [] : session.activeTabs.map(t => SamePage.key(t.url, t.title)).filter(Boolean));
    let skipped = 0;
    const mixed = replace ? {} : {...runtime.syncedOrder, ...Object.fromEntries((session.mixedOrder || []).map(entry=>[entry.folderId,entry.children]))};
    const folderCounts = new Map(), tabCounts = new Map();
    function next(counts, parent) {
      const n = counts.get(parent) || 0;
      counts.set(parent, n + 1);
      return n;
    }
    for (const folder of folders) next(folderCounts, folder.parentId);
    for (const tab of activeTabs) next(tabCounts, tab.folderId);
    let first = null, preferred = null, matched = false;
    async function visit(node, parent, active) {
      const id = node.isDefault ? inbox.id : await localId(device.sourceId, node);
      if (node.kind === 'tab') {
        if (!tabIds.has(id) && already.has(SamePage.key(node.url, node.title))) { skipped++; return null; }
        restored.add(id);
        if (!tabIds.has(id)) {
          const tab = {id, folderId:parent, order:next(tabCounts, parent), url:node.url || null,
            title:node.title, customLabel:node.customName || null, metadata:{pinned:false}, icon:null,
            urlUnavailableReason:node.url ? null : 'legacy-title-only'};
          activeTabs.push(tab);
          tabIds.add(id);
        }
        if (!OpenPolicy.isYouTubePage(node.url) && OpenPolicy.savedOpenEligibility(node.url).eligible) {
          first ??= id;
          if (node.id === active) preferred ??= id;
        }
      } else {
        // A Tree brings its style. A folder can bring a stored icon and mode.
        const style = node.kind === 'tree' && !node.isDefault
          ? {icon: await iconFor(node.iconId), color: typeof node.color === 'string' && /^#[\da-f]{6}$/i.test(node.color) ? node.color : null}
          : node.kind === 'folder' ? {icon: await iconFor(node.iconId), color: null, iconMode: node.iconMode} : null;
        if (!folderIds.has(id)) {
          folders.push({id, parentId:parent, order:next(folderCounts,parent), type:parent === null ? 'tree' : 'folder',
            name:node.name, icon:style?.icon ?? null, color:style?.color ?? null, ...(style?.iconMode && {iconMode:style.iconMode})});
          folderIds.add(id);
        } else if (style) {
          const index = folders.findIndex(folder => folder.id === id);
          const {iconMode, ...previous} = folders[index];
          folders[index] = {...previous, icon:style.icon, color:style.color, ...(style.iconMode && {iconMode:style.iconMode})};
        }
        if (node.kind === 'tree') {
          const index = folders.findIndex(f => f.id === id);
          const weight = node.nameFontWeight ?? 'default';
          // An added Tree keeps its source appearance without changing the other Trees' default.
          folders[index] = {...folders[index], nameFontWeight: !replace && weight === 'default' && typeof device.treeNameBoldDefault === 'boolean'
            ? device.treeNameBoldDefault ? 'bold' : 'normal' : weight};
          const slant = node.nameFontStyle ?? 'default';
          const style = !replace && slant === 'default' && device.treeNameItalicDefault === true ? 'italic' : slant;
          if (style !== 'default' || folders[index].nameFontStyle !== undefined) folders[index] = {...folders[index], nameFontStyle: style};
        }
        const children = [];
        for (const child of node.children) { const childId = await visit(child, id, active); if (childId) children.push(childId); }
        // The portable Android model orders tabs and subfolders separately. Keep their interleaving for My Trees.
        const previous = mixed[id] || [];
        mixed[id] = [...new Set([...previous, ...children])];
      }
      return id;
    }
    for (const w of [...device.windows].sort((a,b) => a.order - b.order)) {
      if (windowId != null && w.id !== windowId) continue;
      for (const tree of w.trees) {
        if (treeId != null && tree.id !== treeId) continue;
        matched = true;
        await visit(tree, null, w.active);
      }
    }
    if (!matched) throw Error('The selected synced Trees are no longer available.');
    const draft = {...session, ...(replace && {treeNameBoldDefault: device.treeNameBoldDefault ?? false,
      ...((device.treeNameItalicDefault === true || session.treeNameItalicDefault !== undefined) && {treeNameItalicDefault: device.treeNameItalicDefault === true})}), folders, activeTabs, closedTabs:closedTabs.filter(t => !restored.has(t.id))};
    const used = usedAssetIds(draft);
    assets = assets.filter(asset => used.has(asset.id));
    const nextSession = core.validateSession({...draft, mixedOrder:Object.entries(mixed).map(([folderId,children])=>({folderId,children})), assets, revision:session.revision + 1, updatedAt:model.stamp(session, now)});
    const icons = folders.filter(folder => folder.icon).length;
    return {session:nextSession, mixed, first:preferred || first, count:restored.size, icons, skipped};
  }
  const api = {plan, iconReader};
  if (typeof module === 'object' && module.exports) module.exports = api;
  else globalThis.AndroidSyncRestore = api;
})();
