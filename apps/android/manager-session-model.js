/* Android Manager canonical-session transitions (issue #34).
 * Pure: no browser API, clock or randomness - IDs and times are injected.
 * Builds the folder/tab edits the shared core does not provide and passes
 * EVERY result through core.validateSession, so nothing invalid is returned.
 * Close/reopen delegate to the core's own transitions. */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.AndroidSessionModel = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, () => {
  'use strict';
  const PROBE = {sessionId: '00000000-0000-4000-8000-0000000000a1', inboxId: '00000000-0000-4000-8000-0000000000a2',
    tabId: '00000000-0000-4000-8000-0000000000a3', at: '2000-01-01T00:00:00.000Z'};
  const UNSAFE_TITLE_CHARS = /[\p{Cf}\p{Cc}\u2028\u2029]/gu;

  function fail(code, message) {
    const error = Error('Manager: ' + message);
    error.code = code;
    throw error;
  }

  function create(core) {
    const probeBase = core.createSession({sessionId: PROBE.sessionId, inboxId: PROBE.inboxId, createdAt: PROBE.at});

    /** Monotonic: never earlier than or equal to the previous revision's time. */
    function stamp(session, now) {
      const previous = Date.parse(session.updatedAt);
      const wanted = Date.parse(now);
      return new Date(Number.isFinite(wanted) && wanted > previous ? wanted : previous + 1).toISOString();
    }
    function commit(session, changes, now) {
      return core.validateSession({...session, ...changes, revision: session.revision + 1, updatedAt: stamp(session, now)});
    }
    const folderOf = (s, id) => s.folders.find(f => f.id === id) || fail('FOLDER_NOT_FOUND', 'Folder not found.');
    const tabOf = (s, id) => s.activeTabs.find(t => t.id === id) || fail('TAB_NOT_FOUND', 'Tab not found in the Tree.');
    const isInbox = (s, id) => id === s.inboxId;
    function cleanName(name) {
      const value = typeof name === 'string' ? name.trim() : '';
      return value || fail('INVALID_NAME', 'Enter a folder name.');
    }
    /** Reassigns contiguous orders within every parent group, preserving relative order. */
    function compactFolders(folders) {
      const groups = new Map();
      for (const f of folders) groups.set(f.parentId, [...(groups.get(f.parentId) || []), f]);
      const order = new Map();
      for (const list of groups.values()) list.sort((a, b) => a.order - b.order).forEach((f, i) => order.set(f.id, i));
      return folders.map(f => (f.order === order.get(f.id) ? f : {...f, order: order.get(f.id)}));
    }
    function compactTabs(tabs) {
      const groups = new Map();
      for (const t of tabs) groups.set(t.folderId, [...(groups.get(t.folderId) || []), t]);
      const order = new Map();
      for (const list of groups.values()) list.sort((a, b) => a.order - b.order).forEach((t, i) => order.set(t.id, i));
      return tabs.map(t => (t.order === order.get(t.id) ? t : {...t, order: order.get(t.id)}));
    }

    // ---- observation -> representable tab content -------------------------
    function probe(tab) {
      try {
        core.validateSession({...probeBase, revision: 1, updatedAt: '2000-01-01T00:00:00.001Z',
          activeTabs: [{id: PROBE.tabId, folderId: PROBE.inboxId, order: 0, customLabel: null, icon: null,
            metadata: {pinned: false}, urlUnavailableReason: null, ...tab}]});
        return true;
      } catch (_) { return false; }
    }
    function truncateTitle(title) {
      let out = title.slice(0, core.LIMITS.titleChars);
      if (/[\uD800-\uDBFF]$/.test(out)) out = out.slice(0, -1); // never split a surrogate pair
      return out;
    }
    /**
     * Converts a native observation into v1 tab content WITHOUT inventing data.
     * URL: kept exactly or rejected (never rewritten). Title: if the core rejects
     * it, unsafe control/format characters are removed and it is truncated; the
     * caller must report `sanitized`.
     */
    function representTab(observed) {
      const url = observed?.url;
      if (typeof url !== 'string' || !url) return {ok: false, reason: 'URL_MISSING'};
      if (!probe({url, title: ''})) return {ok: false, reason: 'URL_UNREPRESENTABLE'};
      const raw = typeof observed.title === 'string' ? observed.title : '';
      let title = raw, sanitized = false;
      if (!probe({url: 'about:blank', title: raw})) {
        sanitized = true;
        title = truncateTitle(raw.replace(UNSAFE_TITLE_CHARS, ''));
        if (!probe({url: 'about:blank', title})) title = '';
      }
      return {ok: true, url, title, pinned: observed.pinned === true, sanitized};
    }

    // ---- folders -------------------------------------------------------------
    /** `afterId`: a tab or folder in the same parent; the new folder goes just below it. Otherwise at the end. */
    function createFolder(s, {id, name, parentId = null, afterId = null, now}) {
      const clean = cleanName(name);
      if (parentId !== null) folderOf(s, parentId);
      const siblings = s.folders.filter(f => f.parentId === parentId).length;
      const folder = {id, type: parentId === null ? 'tree' : 'folder', name: clean, parentId, order: siblings, icon: null, color: null};
      if (parentId === null || afterId === null) return commit(s, {folders: [...s.folders, folder]}, now);
      const ids = orderedChildren(s, parentId).map(item => item.id), index = ids.indexOf(afterId);
      if (index < 0) fail('ITEM_NOT_FOUND', 'That tab or folder moved. Try again.');
      ids.splice(index + 1, 0, id);
      const ranks = new Map(ids.filter(item => item === id || s.folders.some(f => f.id === item)).map((item, i) => [item, i]));
      return commit(s, {folders: [...s.folders, folder].map(f => f.parentId === parentId ? {...f, order: ranks.get(f.id)} : f),
        mixedOrder: mixedChildren(s, parentId, ids)}, now);
    }
    function setFolderIcon(s, {folderId, mode, icon, asset, now}) {
      const target = folderOf(s, folderId);
      if (target.type !== 'folder' && ![null, 'custom'].includes(mode)) fail('INVALID_FOLDER', 'Choose a folder or a Tree custom icon.');
      const {iconMode, ...previous} = target;
      const folders = s.folders.map(f => f.id === folderId ? {
        ...previous, icon, ...(target.type === 'folder' && mode && {iconMode: mode}),
      } : f);
      const oldId = target.icon?.assetId;
      const uses = item => item.icon?.assetId === oldId;
      const keepOld = s.treeIcon?.assetId === oldId ||
        [...folders, ...s.activeTabs, ...s.closedTabs].some(uses) ||
        s.closedTabs.some(tab => tab.sourcePath?.some(uses));
      const assets = s.assets.filter(entry => entry.id !== oldId || keepOld);
      if (asset) assets.push(asset);
      return commit(s, {folders, assets}, now);
    }
    /** One Tree (weight and/or style) or the default for all (boldDefault and/or italicDefault). */
    function setTreeNameFont(s, {folderId, weight, style, boldDefault, italicDefault, now}) {
      if (folderId !== undefined) {
        const folder = folderOf(s, folderId);
        if (folder.type === 'folder' || (weight === undefined && style === undefined) ||
            (weight !== undefined && !['default', 'bold', 'normal'].includes(weight)) ||
            (style !== undefined && !['default', 'italic', 'normal'].includes(style))) fail('INVALID_FONT', 'Choose a Tree name font.');
        return commit(s, {folders: s.folders.map(f => f.id === folderId ? {...f,
          ...(weight !== undefined && {nameFontWeight: weight}), ...(style !== undefined && {nameFontStyle: style})} : f)}, now);
      }
      if ((boldDefault === undefined && italicDefault === undefined) ||
          [boldDefault, italicDefault].some(value => value !== undefined && typeof value !== 'boolean')) fail('INVALID_FONT', 'Choose a default Tree name font.');
      return commit(s, {...(boldDefault !== undefined && {treeNameBoldDefault: boldDefault}),
        ...(italicDefault !== undefined && {treeNameItalicDefault: italicDefault})}, now);
    }
    function renameFolder(s, {folderId, name, now}) {
      if (isInbox(s, folderId)) fail('INBOX_PROTECTED', 'The Inbox cannot be renamed.');
      folderOf(s, folderId);
      const clean = cleanName(name);
      return commit(s, {folders: s.folders.map(f => (f.id === folderId ? {...f, name: clean} : f))}, now);
    }
    function moveFolder(s, {folderId, parentId, now}) {
      if (isInbox(s, folderId)) fail('INBOX_PROTECTED', 'The Inbox cannot be moved.');
      const folder = folderOf(s, folderId);
      if (folder.type === 'tree') fail('TREE_IS_ROOT', 'Trees stay at the top level; reorder them instead.');
      if (parentId === null || parentId === undefined) fail('TREE_IS_ROOT', 'Folders must stay inside a Tree, Inbox or folder.');
      folderOf(s, parentId);
      for (let cursor = parentId; cursor !== null; cursor = folderOf(s, cursor).parentId) {
        if (cursor === folderId) fail('CYCLE', 'A folder cannot move into itself or its subfolders.');
      }
      if (folder.parentId === parentId) return s;
      const order = s.folders.filter(f => f.parentId === parentId).length;
      const moved = s.folders.map(f => (f.id === folderId ? {...f, parentId, order} : f));
      return commit(s, {folders: compactFolders(moved)}, now);
    }
    function orderedChildren(s, folderId, legacy) {
      const folders=s.folders.filter(f=>f.parentId===folderId).sort((a,b)=>a.order-b.order);
      const tabs=s.activeTabs.filter(t=>t.folderId===folderId).sort((a,b)=>a.order-b.order);
      const items=[...folders,...tabs], byId=new Map(items.map(item=>[item.id,item]));
      const explicit=s.mixedOrder?.find(entry=>entry.folderId===folderId)?.children;
      const previous=explicit ?? legacy?.[folderId];
      if (!Array.isArray(previous)) return items;
      // Legacy restores stored mixed slots; same-kind moves could subsequently change the item occupying each slot.
      let order=previous;
      if (!explicit) {
        const ranks=new Map(previous.map((id,i)=>[id,i]));
        const slots=new Map();
        for (const group of [folders,tabs]) {
          const known=group.filter(item=>ranks.has(item.id));
          const positions=known.map(item=>ranks.get(item.id)).sort((a,b)=>a-b);
          known.forEach((item,i)=>slots.set(positions[i],item.id));
        }
        order=previous.map((_,i)=>slots.get(i)).filter(Boolean);
        return [...items.filter(item=>!ranks.has(item.id)),...order.map(id=>byId.get(id)).filter(Boolean)];
      }
      const known=new Set(order);
      return [...order.map(id=>byId.get(id)).filter(Boolean),...items.filter(item=>!known.has(item.id))];
    }
    function mixedChildren(s, folderId, ids) {
      return [...(s.mixedOrder || []).filter(entry=>entry.folderId!==folderId), {folderId,children:ids}];
    }
    function migrateOrder(s, legacy, now) {
      if (s.mixedOrder !== undefined || !legacy || !Object.keys(legacy).length) return s;
      const mixedOrder=s.folders.filter(f=>Array.isArray(legacy[f.id])).map(f=>({folderId:f.id,children:orderedChildren(s,f.id,legacy).map(item=>item.id)}));
      return commit(s,{mixedOrder},now);
    }
    function reorderChild(s, folderId, id, direction, now) {
      const rows=orderedChildren(s,folderId), index=rows.findIndex(item=>item.id===id), other=index+direction;
      if(index<0 || other<0 || other>=rows.length) return s;
      [rows[index],rows[other]]=[rows[other],rows[index]];
      const folders=new Map(),tabs=new Map();
      for(const item of rows) { const ranks=item.type?folders:tabs;ranks.set(item.id,ranks.size); }
      return commit(s,{mixedOrder:mixedChildren(s,folderId,rows.map(item=>item.id)),
        folders:s.folders.map(f=>folders.has(f.id)?{...f,order:folders.get(f.id)}:f),
        activeTabs:s.activeTabs.map(t=>tabs.has(t.id)?{...t,order:tabs.get(t.id)}:t)},now);
    }
    function reorderFolder(s, {folderId, direction, now}) {
      if (direction !== -1 && direction !== 1) fail('INVALID_DIRECTION', 'Invalid reorder direction.');
      const folder = folderOf(s, folderId);
      if (isInbox(s, folderId)) fail('INBOX_PROTECTED', 'The Inbox stays first.');
      if (folder.parentId !== null) return reorderChild(s,folder.parentId,folderId,direction,now);
      const siblings = s.folders.filter(f => f.parentId === folder.parentId).sort((a, b) => a.order - b.order);
      const index = siblings.findIndex(f => f.id === folderId), other = siblings[index + direction];
      if (!other) return s;
      if (isInbox(s, other.id)) fail('INBOX_PROTECTED', 'The Inbox stays first.');
      return commit(s, {folders: s.folders.map(f => (f.id === folder.id ? {...f, order: other.order}
        : f.id === other.id ? {...f, order: folder.order} : f))}, now);
    }
    function deleteEmptyFolder(s, {folderId, now}) {
      if (isInbox(s, folderId)) fail('INBOX_PROTECTED', 'The Inbox cannot be deleted.');
      folderOf(s, folderId);
      // 16: a Tree or folder that holds only empty folders goes with all of them; any tab inside refuses.
      const gone = new Set([folderId]);
      for (let grew = true; grew;) {
        grew = false;
        for (const f of s.folders) if (gone.has(f.parentId) && !gone.has(f.id)) { gone.add(f.id); grew = true; }
      }
      if (s.activeTabs.some(t => gone.has(t.folderId))) fail('FOLDER_NOT_EMPTY', 'Move its tabs first.');
      const changes = {folders: compactFolders(s.folders.filter(f => !gone.has(f.id)))};
      if (s.mixedOrder !== undefined) changes.mixedOrder = s.mixedOrder.filter(entry => !gone.has(entry.folderId))
        .map(entry => ({...entry, children: entry.children.filter(id => !gone.has(id))}));
      return commit(s, changes, now);
    }

    /** 18: forgets closed tabs for good: `ids`, or every one when `ids` is null (Clear all). */
    function deleteClosed(s, {ids, now}) {
      const gone = ids === null ? null : new Set(ids);
      const closedTabs = gone ? s.closedTabs.filter(t => !gone.has(t.id)) : [];
      if (closedTabs.length === s.closedTabs.length) return s;
      return commit(s, {closedTabs}, now);
    }

    // ---- tabs ------------------------------------------------------------------
    /**
     * New saved records. Each tab goes to the end of Inbox (Dynamic) unless it carries `place` (0.9.3):
     *  - {afterTabId}: directly under that saved tab, in its folder (CD1: under the opener / active tab);
     *  - {folderId}: at the end of that folder or Tree (New Tab from a folder or Tree menu).
     * A place whose tab or folder no longer exists falls back to Inbox.
     */
    function adoptTabs(s, {tabs, now}) {
      if (!tabs.length) return s;
      let list = s.activeTabs, mixedOrder = s.mixedOrder;
      for (const tab of tabs) {
        const r = representTab(tab);
        if (!r.ok) fail('URL_UNREPRESENTABLE', 'Tab URL cannot be stored in a session.');
        const parent = tab.place?.afterTabId ? list.find(t => t.id === tab.place.afterTabId) : null;
        const folder = !parent && tab.place?.folderId ? s.folders.find(f => f.id === tab.place.folderId) : null;
        const folderId = parent ? parent.folderId : folder ? folder.id : s.inboxId;
        // On mixed Trees, placing a tab must also set its exact visible sibling slot.
        // Otherwise a newly created tab is unknown to the imported order and can render at the top.
        if (parent || folder || mixedOrder?.some(entry=>entry.folderId===folderId)) {
          const before={...s,activeTabs:list,mixedOrder};
          const ids=orderedChildren(before,folderId).map(item=>item.id);
          const position=parent ? ids.indexOf(parent.id)+1 : ids.length;
          ids.splice(position,0,tab.id);
          mixedOrder=mixedChildren(before,folderId,ids);
        }
        // Under the parent: just after its order; the newest tab ends up closest to its parent.
        const order = parent ? parent.order + 0.5 : list.filter(t => t.folderId === folderId).length;
        list = compactTabs([...list, {id: tab.id, folderId, order, url: r.url, title: r.title, customLabel: null,
          icon: null, metadata: {pinned: r.pinned}, urlUnavailableReason: null}]);
      }
      return commit(s, {activeTabs: list, ...(mixedOrder !== undefined && {mixedOrder})}, now);
    }
    /** Observation of a BOUND tab. Unchanged or unrepresentable -> same object (no revision). */
    function refreshTab(s, {tabId, url, title, pinned, now}) {
      const current = tabOf(s, tabId);
      const r = representTab({url, title, pinned});
      if (!r.ok || (r.url === current.url && r.title === current.title && r.pinned === current.metadata.pinned)) return s;
      return commit(s, {activeTabs: s.activeTabs.map(t => (t.id === tabId
        ? {...t, url: r.url, title: r.title, metadata: {...t.metadata, pinned: r.pinned}} : t))}, now);
    }
    function moveTabs(s, {tabIds, folderId, now}) {
      if (!Array.isArray(tabIds) || !tabIds.length) fail('EMPTY_SELECTION', 'Select at least one tab.');
      if (new Set(tabIds).size !== tabIds.length) fail('DUPLICATE_SELECTION', 'Duplicate selected tab.');
      folderOf(s, folderId);
      const moving = tabIds.map(id => tabOf(s, id));
      const staying = s.activeTabs.filter(t => !tabIds.includes(t.id));
      const base = staying.filter(t => t.folderId === folderId).length;
      const moved = moving.map((t, i) => ({...t, folderId, order: base + i}));
      return commit(s, {activeTabs: compactTabs([...staying, ...moved])}, now);
    }
    function reorderTab(s, {tabId, direction, now}) {
      if (direction !== -1 && direction !== 1) fail('INVALID_DIRECTION', 'Invalid reorder direction.');
      const tab = tabOf(s, tabId);
      return reorderChild(s,tab.folderId,tabId,direction,now);
    }
    /** Core transition: same UUID, full path snapshot, reported eviction at the cap. */
    function closeTab(s, {tabId, now}) {
      tabOf(s, tabId);
      const when = stamp(s, now);
      return core.closeTab(s, tabId, {closedAt: when, updatedAt: when});
    }
    function reopenTab(s, {tabId, now, newId}) {
      const closed=s.closedTabs.find(t=>t.id===tabId);
      if (!closed) fail('TAB_NOT_FOUND', 'Closed tab not found.');
      if(closed.sourcePathEvidence!=='names-only') return core.reopenTab(s,tabId,{updatedAt:stamp(s,now),restoreMissingPath:true});
      // Legacy records know names but not IDs or positions. Reuse only an unambiguous matching path,
      // otherwise recreate missing named folders explicitly on Reopen. Never guess between duplicate names.
      const folders=[...s.folders],recreatedFolderIds=[];
      let parentId=null;
      for(const name of closed.sourcePathNames) {
        const matches=folders.filter(f=>f.parentId===parentId && f.name===name);
        if(matches.length>1) return {ok:false,reason:'PARTIAL_HISTORY',folderId:null};
        if(matches.length===1) {parentId=matches[0].id;continue;}
        if(typeof newId!=='function') return {ok:false,reason:'PARTIAL_HISTORY',folderId:null};
        const id=newId();
        folders.push({id,type:parentId===null?'tree':'folder',name,parentId,order:folders.filter(f=>f.parentId===parentId).length,icon:null,color:null});
        recreatedFolderIds.push(id);parentId=id;
      }
      if(parentId===null) return {ok:false,reason:'PARTIAL_HISTORY',folderId:null};
      const {closedAt,sourceFolderId,sourceOrder,sourcePath,sourcePathNames,sourcePathEvidence,...tab}=closed;
      try {
        const session=commit(s,{folders,closedTabs:s.closedTabs.filter(t=>t.id!==tabId),
          activeTabs:[...s.activeTabs,{...tab,folderId:parentId,order:s.activeTabs.filter(t=>t.folderId===parentId).length}]},now);
        return {ok:true,session,recreatedFolderIds};
      } catch (_) { return {ok:false,reason:'MISSING_FOLDER',folderId:null}; }
    }
    function newSession({sessionId, inboxId, createdAt}) {
      return core.createSession({sessionId, inboxId, createdAt});
    }

    return Object.freeze({orderedChildren,mixedChildren,migrateOrder,setTreeNameFont, newSession, stamp, representTab, createFolder, setFolderIcon, renameFolder, moveFolder, reorderFolder,
      deleteEmptyFolder, deleteClosed, adoptTabs, refreshTab, moveTabs, reorderTab, closeTab, reopenTab});
  }
  return Object.freeze({create});
});
