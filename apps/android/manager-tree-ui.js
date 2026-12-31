/* Shared Manager tree controller (issue #34): renders the ONE worker-owned
 * canonical Tree - Inbox, Trees, nested folders, Closed Tabs and open tabs not
 * yet in the Tree. The same screen is the pop-up and the tab view. Every change is a worker COMMAND; success is shown only
 * after the worker reports the durable commit. No file
 * workflow, settings mutation, browser-native dialog or direct storage write. */
'use strict';
(()=>{globalThis.ManagerTreeUI={};
 // Reconstruct the historical path, not the current location of a folder.
 // Names-only records attach to an unambiguous historical branch; never conflate equal names with distinct IDs.
 ManagerTreeUI.closedHierarchy = function(tabs) {
   const roots=[];
   function insert(tab) {
     const path=tab.sourcePath?.length ? tab.sourcePath.map(f=>({id:f.id,name:f.name,order:f.order})) :
       tab.sourcePathNames?.length ? tab.sourcePathNames.map(name=>({name})) : [{name:'Unknown place'}];
     let nodes=roots, key='';
     for(const part of path) {
       const candidates=nodes.filter(n=>n.kind==='branch' && n.name===part.name);
       let branch=part.id ? nodes.find(n=>n.kind==='branch' && n.id===part.id) :
         (candidates.length===1 ? candidates[0] : candidates.find(n=>!n.id));
       if(!branch) {
         branch={kind:'branch',id:part.id,name:part.name,slot:part.order,children:[],count:0,
           key:key+'/'+JSON.stringify(part.id || ['name',part.name])};
         nodes.push(branch);
       }
       branch.count++;key=branch.key;nodes=branch.children;
     }
     nodes.push({kind:'tab',tab,slot:tab.sourceOrder??undefined});
   }
   tabs.filter(t=>t.sourcePath?.length).forEach(insert);
   tabs.filter(t=>!t.sourcePath?.length).forEach(insert);
   const order=nodes=>{nodes.sort((a,b)=>(a.slot??Infinity)-(b.slot??Infinity));for(const n of nodes)if(n.children)order(n.children);return nodes;};
   return order(roots);
 };

// Both Manager surfaces and the worker use the same Android-only URL policy.
 ManagerTreeUI.savedOpenAllowed = url => globalThis.AndroidSessionRuntime.savedOpenEligibility(url).eligible;
 const batchAllowed = url => ManagerTreeUI.savedOpenAllowed(url) && !globalThis.AndroidSessionRuntime.isYouTubePage(url);
 ManagerTreeUI.closedDisplayLimit = function(value) {
   if (value === 'all') return Infinity;
   const n = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value;
   return [100,200,300,400].includes(n) ? n : 200;
 };
 ManagerTreeUI.closedDisplayRows = function(rows,value) {
   const limit=ManagerTreeUI.closedDisplayLimit(value);
   return limit===Infinity ? rows : rows.slice(0,limit);
 };
 ManagerTreeUI.needsTabConfirmation = async function(count) {
   const key = 'arboraAndroidTabConfirmation';
   const values = await chrome.storage.local.get(key).catch(() => ({}));
   const {enabled = true, threshold = 8} = values[key] ?? {};
   const minimum = Number.isSafeInteger(threshold) && threshold >= 1 ? threshold : 8;
   return enabled !== false && count >= minimum;
 };
ManagerTreeUI.mount=function(options={}){
  const CHANNEL = 'TabTreeManagerV1';
  const TAP_ACTION_KEY = 'arboraAndroidSingleTapAction';
  let tapSelects = false;
  const faviconPref = 'arboraFolderFavicons', customIconPref = 'arboraCustomFolderIcons';
  let folderFavicons = false, customFolderIcons = false;
  const SESSION_KEY = 'arboraAndroidSessionV1';
  const CLOSED_SHOWN_KEY = 'arboraAndroidClosedTabsShownV1';
  let closedShown = '200';
  const LINK_TEXT = {linked: 'Open', 'linked-not-observed': 'Not seen now', 'linked-provisional': 'Open (matching address)', unlinked: 'Not open'};
  const UI = globalThis.ArboraUI;
  const REOPEN_TEXT = {MISSING_FOLDER: 'Its original folder could not be recreated, so it was not reopened. Nothing changed.',
    PARTIAL_HISTORY: 'Its original place is only partly known, so it was not reopened. Nothing changed.'};
  const STORE_TEXT = {unreadable: 'The saved Tree could not be read, so it is protected from changes. Nothing was overwritten.',
    unavailable: 'The Tree could not be saved yet (browser storage may be full). Nothing was changed.'};
  const $ = id => document.getElementById(id);
  const create = (tag, className, value) => {
    const element = document.createElement(tag);
    if (className) element.className = className;
    if (value !== undefined) element.textContent = String(value);
    return element;
  };
  // 0.9.2: failed and slow requests to the worker are logged (all of them at the Detailed level).
  const page = location.pathname.split('/').pop() + (globalThis.ArboraPopup?.popup ? '?popup' : '');
  const request = (action, payload = {}) => new Promise((resolve, reject) => {
    const started = performance.now();
    const done = (ok, error) => {
      const ms = Math.round(performance.now() - started);
      const entry = {action, type: payload.command?.type ?? payload.operation?.type ?? undefined, ok, ms, page, ...(error ? {error: String(error).slice(0, 200)} : {})};
      if (!ok) globalThis.ArboraDebug?.log('request-failed', entry);
      else if (ms > 2000) globalThis.ArboraDebug?.log('request-slow', entry);
      else globalThis.ArboraDebug?.detail?.('request', entry);
    };
    chrome.runtime.sendMessage({channel: CHANNEL, action, ...payload}, reply => {
      if (chrome.runtime.lastError) { done(false, chrome.runtime.lastError.message); return reject(Error('Extension service temporarily unavailable.')); }
      if (!reply?.ok) { done(false, reply?.error); return reject(Error(reply?.error || 'Manager operation failed.')); }
      done(true);
      resolve(reply.data);
    });
  });
  // 0.9.2: time from the tap on the Arbora icon (or from the page starting to load) to the Tree on screen,
  // and any move of the blue dot while this page is on screen (it shouldn't move).
  let firstTreeLogged = false, lastDot;
  async function timing(data) {
    if (!firstTreeLogged) {
      firstTreeLogged = true;
      let sinceClick = null;
      try {
        const click = (await chrome.storage.session?.get('arboraAndroidLaunchClickV1'))?.arboraAndroidLaunchClickV1;
        if (click?.at && Date.now() - click.at < 60000) sinceClick = Date.now() - click.at;
      } catch (_) { /* session storage not available to pages here */ }
      const nav = performance.getEntriesByType?.('navigation')?.[0];
      globalThis.ArboraDebug?.log('page-first-tree', {page, msSinceTap: sinceClick, msSincePageStart: Math.round(performance.now()),
        domReadyMs: nav ? Math.round(nav.domContentLoadedEventEnd) : undefined, tabs: data?.session?.activeTabs?.length});
    }
    const dot = data?.activeTabId ?? null;
    if (lastDot !== undefined && dot !== lastDot && document.visibilityState === 'visible') {
      globalThis.ArboraDebug?.log('blue-dot-moved', {page, from: lastDot, to: dot, source: data?.activeSource});
      globalThis.ArboraTabJournal?.note?.('blue-dot-moved', {page, from: lastDot, to: dot, source: data?.activeSource});
    }
    lastDot = dot;
  }
  const state = {data: null, selected: new Set(), selectionMode: false,
    edit: null, pickedClosed: null, filter: '', busy: false, pendingChanges: [], echoRevision: null};
  // Device-local, shared by the pop-up and the tab view. Individual keys avoid sibling overwrites.
  const EXPANSION_PREFIX = 'arboraAndroidExpandedV1:';
  const expansionFallback = new Map();
  function isExpanded(key) {
    try {
      const saved = localStorage.getItem(EXPANSION_PREFIX + key);
      if (saved === null) return key === 'folder:' + session()?.inboxId; // Dynamic starts open, the rest closed
      return saved === '1';
    }
    catch (_) { return expansionFallback.get(key) === true; }
  }
  function setExpanded(key, value) {
    expansionFallback.set(key, value);
    try { localStorage.setItem(EXPANSION_PREFIX + key,value ? '1' : '0'); } catch (_) { /* page only */ }
  }
  window.addEventListener('storage', event => {
    if (event.key?.startsWith(EXPANSION_PREFIX) && state.data) renderTree();
  });
  // Every message above the tree has × to dismiss it. A status message stays hidden until the next one.
  const dismissButton = (label, onDismiss) => {
    const close = document.createElement('button');
    close.type = 'button'; close.className = 'close'; close.textContent = '×';
    close.setAttribute('aria-label', label);
    close.addEventListener('click', onDismiss);
    return close;
  };
  // Result box (rev.9): confirmations ('auto') close by themselves after Settings › Appearance › Result box;
  // everything else ('stay', the default: errors, partial failures, storage problems) waits for ×.
  const AUTO_CLOSE_KEY = 'arboraAndroidResultAutoCloseV1', AUTO_CLOSE_CHOICES = [0, 2, 3, 5, 8, 10, 15, 30];
  let autoCloseSecs = 3, statusTimer = null, statusToken = 0, persistent = false;
  const autoClose = value => (AUTO_CLOSE_CHOICES.includes(Number(value)) ? Number(value) : 3);
  try {
    chrome.storage.local.get(AUTO_CLOSE_KEY).then(r => { autoCloseSecs = autoClose(r[AUTO_CLOSE_KEY]); }).catch(() => {});
    chrome.storage.onChanged?.addListener((changes, area) => { if (area === 'local' && changes[AUTO_CLOSE_KEY]) autoCloseSecs = autoClose(changes[AUTO_CLOSE_KEY].newValue); });
  } catch (_) { /* default 3 s */ }
  const status = (message, kind = 'stay', code = 'tree-action') => {
    const box = $('managerStatus');
    // A confirmation must never displace an unresolved error.
    const suppressed = kind === 'auto' && persistent;
    globalThis.ArboraDebug?.log('ui-result', {kind, suppressed, code});
    if (suppressed) return;
    persistent = Boolean(message) && kind !== 'auto';
    clearTimeout(statusTimer);
    const token = ++statusToken;
    box.replaceChildren();
    if (!message) return;
    const line = document.createElement('span');
    // AD4: the Inbox is shown as "Dynamic" (display only), also inside error messages from the worker.
    line.className = 'status-text'; line.textContent = String(message).replace(/\bInbox\b/g, 'Dynamic');
    box.append(line, dismissButton('Dismiss this message', () => { persistent = false; clearTimeout(statusTimer); box.replaceChildren(); globalThis.ArboraDebug?.log('status-dismissed'); }));
    if (kind === 'auto' && autoCloseSecs > 0) statusTimer = setTimeout(() => { if (token === statusToken) box.replaceChildren(); }, autoCloseSecs * 1000);
  };
  // Warnings stay hidden after × until their text changes (kept for this browser in localStorage).
  const WARNINGS_DISMISSED_KEY = 'arboraAndroidWarningsDismissedV1';
  let warningsDismissed = [];
  try { const saved = JSON.parse(localStorage.getItem(WARNINGS_DISMISSED_KEY) || '[]'); if (Array.isArray(saved)) warningsDismissed = saved.filter(t => typeof t === 'string'); } catch (_) { /* none */ }
  const session = () => state.data?.session || null;
  const tabLabel = tab => String(tab.customLabel || tab.title || tab.url || '(untitled)');
  const byOrder = (a, b) => a.order - b.order || a.id.localeCompare(b.id);
  const childFolders = (s, parentId) => s.folders.filter(f => f.parentId === parentId).sort(byOrder);
  const folderTabs = (s, folderId) => s.activeTabs.filter(t => t.folderId === folderId).sort(byOrder);
  // AD4: the Inbox is shown as "Dynamic". Display only: the saved session keeps its name, so files,
  // sync and older builds read as before. Closed tabs' paths are relabelled the same way.
  const INBOX_LABEL = 'Dynamic';
  function withInboxLabel(data) {
    const s = data?.session;
    if (!s || !Array.isArray(s.folders)) return data;
    const inboxName = s.folders.find(f => f.id === s.inboxId)?.name;
    const folders = s.folders.map(f => f.id === s.inboxId ? {...f, name: INBOX_LABEL} : f);
    const closedTabs = (s.closedTabs || []).map(t => {
      let next = t;
      if (Array.isArray(t.sourcePath) && t.sourcePath.some(f => f.id === s.inboxId)) {
        next = {...next, sourcePath: t.sourcePath.map(f => f.id === s.inboxId ? {...f, name: INBOX_LABEL} : f)};
      }
      if (Array.isArray(t.sourcePathNames) && t.sourcePathNames[0] === inboxName) {
        next = {...next, sourcePathNames: [INBOX_LABEL, ...t.sourcePathNames.slice(1)]};
      }
      return next;
    });
    return {...data, session: {...s, folders, closedTabs}};
  }
  function folderLabel(s, folder, separator = ' / ') {
    const chain = [folder.id === s.inboxId ? INBOX_LABEL : folder.name];
    let parentId = folder.parentId, depth = 0;
    while (parentId !== null && depth++ < 32) {
      const parent = s.folders.find(f => f.id === parentId);
      if (!parent) break;
      chain.unshift(parent.id === s.inboxId ? INBOX_LABEL : parent.name);
      parentId = parent.parentId;
    }
    return chain.join(separator);
  }
  function descendants(s, folderId) {
    const out = new Set([folderId]);
    for (let grew = true; grew;) {
      grew = false;
      for (const f of s.folders) if (out.has(f.parentId) && !out.has(f.id)) { out.add(f.id); grew = true; }
    }
    return out;
  }

  // ---- selection and the bar ----------------------------------------------------
  const plural = (n, one, many = one + 's') => n + ' ' + (n === 1 ? one : many);
  const tabs = n => plural(n, 'tab');
  const treeBox = $('managerTree');
  let barSmall = false, lastScroll = 0, lastHeight = 0;
  function clearSelection() {
    state.selected.clear();
    state.selectionMode = false;
  }
  function updateBar() {
    const selecting = state.selectionMode, small = barSmall && !selecting && !globalThis.ArboraPopup?.sideways();
    $('logicalManager').classList.toggle('selecting', selecting);
    $('managerSearchBar').classList.toggle('hidden', selecting);
    $('managerSelectedCount').classList.toggle('hidden', !selecting);
    $('managerSelectedCount').textContent = tabs(state.selected.size) + ' selected';
    $('managerSelectionBar').classList.toggle('hidden', !selecting);
    $('managerBar').classList.toggle('hidden', selecting || small);
    $('barHandle').classList.toggle('hidden', !small);
    for (const id of ['managerMoveSelected', 'managerCloseSelected']) $(id).disabled = !state.selected.size || state.busy;
    $('managerOpenSelected').disabled = !selectedNotOpen().length || state.busy || Boolean(openRun);
  }
  // The selected saved tabs that aren't open and that Arbora is allowed to open.
  function selectedNotOpen() {
    if (!state.selected.size || !state.data) return [];
    return notOpenTabs().filter(t => state.selected.has(t.id) && batchAllowed(t.url));
  }
  function setBarSmall(value) {
    barSmall = value;
    lastScroll = treeBox.scrollTop;
    updateBar();
  }
  // Scrolling down makes the bar small. Only a pull or a tap on it brings the buttons back, never scrolling.
  treeBox.addEventListener('scroll', () => {
    const top = treeBox.scrollTop;
    // Not the finger: moved to show the name box, or because the list got a new height (the bar opened at its end).
    if (state.edit || treeBox.clientHeight !== lastHeight) { lastHeight = treeBox.clientHeight; lastScroll = top; return; }
    if (top < lastScroll) { lastScroll = top; return; }
    if (top - lastScroll < 12 || barSmall) return;
    setBarSmall(true);
  }, {passive: true});
  let pullFrom = null;
  $('barHandle').addEventListener('pointerdown', event => { pullFrom = event.clientY; event.currentTarget.setPointerCapture?.(event.pointerId); });
  $('barHandle').addEventListener('pointermove', event => { if (pullFrom !== null && pullFrom - event.clientY > 10) { pullFrom = null; setBarSmall(false); } });
  for (const type of ['pointerup', 'pointercancel']) $('barHandle').addEventListener(type, () => { pullFrom = null; });
  $('barHandle').addEventListener('click', () => setBarSmall(false));
  matchMedia('(orientation: landscape)').addEventListener?.('change', updateBar);

  function toggleSelection(tabId) {
    state.selectionMode = true;
    if (state.selected.has(tabId)) state.selected.delete(tabId);
    else state.selected.add(tabId);
    renderTree();
  }

  // ---- commands ---------------------------------------------------------------
  async function command(payload, {onError} = {}) {
    if (state.busy) {
      globalThis.ArboraDebug?.log('command-skipped-busy', {type: payload?.type});
      status('Another Tree action is running. Tap again when it finishes.', 'auto', 'busy');
      return null;
    }
    state.busy = true;
    updateBar();
    try {
      const result = await request('COMMAND', {command: payload});
      // The worker answers only after the durable commit, with the committed view.
      state.data = withInboxLabel({...state.data, ...result});
      void timing(state.data).catch(() => {});
      state.echoRevision = result.revision;
      clearSelection();
      renderTree();
      const r = result.result;
      if (payload.type === 'OPEN_IN_BROWSER' && r?.activationFailed) status('The tab opened but could not be shown. Switch to it in Vivaldi.');
      else if (payload.type === 'REOPEN_AND_OPEN' && r && r.reopened === false) status(REOPEN_TEXT[r.reason] || 'This tab could not be reopened. Nothing changed.');
      else if (payload.type === 'REOPEN_AND_OPEN' && r?.openFailed) status('The tab is back in its Tree, but Vivaldi did not open it. ' + UI.userMessage(r.openError, 'Try opening it from your Tree.'));
      else if (payload.type === 'REOPEN_AND_OPEN' && r?.activationFailed) status('The tab opened but could not be shown. Switch to it in Vivaldi.');
      else if (payload.type === 'CLOSE_TABS' && r?.failed) {
        status('Closed ' + tabs(r.closed) + '. ' + r.failed + ' could not be closed.', 'stay', 'close-partial');
      } else if (payload.type !== 'OPEN_NEXT_NOT_OPEN') {
        // Log outcomes without folder names, tab labels or addresses.
        globalThis.ArboraDebug?.log('tree-command-complete', {type: payload.type, moved: r?.moved,
          direction: payload.direction, reopened: r?.reopened, closed: r?.closed, failed: r?.failed});
      }
      return result;
    } catch (error) {
      globalThis.ArboraDebug?.log('command-failed', {type: payload.type, error});
      const message = UI.userMessage(error);
      if (onError) onError(message);
      else status(message, 'stay', payload.type);
      return null;
    } finally {
      state.busy = false;
      updateBar();
      // Refresh only for changes other than this page's own commit, so its confirmation stays visible.
      const pending = state.pendingChanges;
      state.pendingChanges = [];
      if (pending.some(rev => rev !== state.echoRevision)) void refresh();
      else if (pending.length) state.echoRevision = null;
    }
  }
  async function confirmTabs(action, count, text, title) {
    if (!await ManagerTreeUI.needsTabConfirmation(count)) return true;
    return UI.confirm({title: title || action + ' ' + tabs(count) + '?', text, accept: action, icon: action === 'Close' ? 'x' : 'check', danger: action === 'Close'});
  }

  // ---- names typed in place --------------------------------------------------------
  // state.edit: {kind: 'rename', id} or {kind: 'new', parentId, afterId}. Its row is kept while the Tree redraws.
  function stopEdit() { state.edit = null; renderTree(); }
  function startEdit(edit, {value = '', label, placeholder = '', save}) {
    if (!session()) return;
    if (state.filter) { $('managerSearch').value = ''; state.filter = ''; $('managerClearSearch').classList.add('hidden'); }
    clearSelection();
    state.edit = {...edit, row: UI.editRow({value, label, placeholder, onCancel: stopEdit, onSave: async name => {
      const result = await command(save(name));
      if (result) stopEdit();
    }})};
    // Open the folder it goes in, and every folder around it.
    const s = session();
    for (let id = edit.kind === 'new' ? edit.parentId : s.folders.find(f => f.id === edit.id)?.parentId; id;) {
      setExpanded('folder:' + id, true);
      id = s.folders.find(f => f.id === id)?.parentId;
    }
    renderTree();
    state.edit.row.begin();
  }
  const rename = folder => startEdit({kind: 'rename', id: folder.id}, {value: folder.name, label: 'New name for ' + folder.name,
    save: name => ({type: 'RENAME_FOLDER', folderId: folder.id, name})});
  const newFolder = (parentId, afterId = null) => startEdit({kind: 'new', parentId, afterId}, {label: 'Name for the new folder', placeholder: 'Folder name',
    save: name => ({type: 'CREATE_FOLDER', parentId, afterId, name})});
  const newTree = () => startEdit({kind: 'new', parentId: null, afterId: null}, {label: 'Name for the new Tree', placeholder: 'Tree name',
    save: name => ({type: 'CREATE_FOLDER', parentId: null, name})});
  function editRowAt(depth) {
    state.edit.row.style.setProperty('--depth', String(Math.min(depth, 12)));
    return state.edit.row;
  }

  // ---- menus ------------------------------------------------------------------------
  /** `tint`: the built-in icons are black drawings; they get a colour that shows on light and dark. */
  async function saveIconImage(folderId, source, {tint} = {}) {
    try {
      const image = new Image();
      image.src = source;
      await image.decode();
      const canvas = document.createElement('canvas');
      canvas.width = canvas.height = 64;
      const scale = 64 / Math.max(image.naturalWidth, image.naturalHeight);
      const width = image.naturalWidth * scale, height = image.naturalHeight * scale;
      const context = canvas.getContext('2d');
      context.drawImage(image, (64 - width) / 2, (64 - height) / 2, width, height);
      if (tint) { context.globalCompositeOperation = 'source-in'; context.fillStyle = tint; context.fillRect(0, 0, 64, 64); }
      return await command({type: 'SET_FOLDER_ICON', folderId, mode: 'custom', data: canvas.toDataURL('image/png').split(',')[1]});
    } catch { status('Could not read that image.'); return null; }
  }
  function iconMenu(folder) {
    const kind = folder.type === 'folder' ? 'folder' : 'tree', title = 'Icon: ' + folder.name;
    const save = payload => void command({type: 'SET_FOLDER_ICON', folderId: folder.id, ...payload});
    const items = [{label: 'Default', icon: kind, on: !folder.icon && !folder.iconMode, run: () => save({mode: null})}];
    if (kind === 'folder' && folderFavicons) items.push(
      {label: 'Follow active tab', icon: 'page', on: folder.iconMode === 'follow', run: () => save({mode: 'follow'})},
      {label: 'Use current tab’s icon', icon: 'image', on: folder.iconMode === 'capture', run: () => save({mode: 'capture'})});
    if (kind === 'tree' || customFolderIcons) {
      for (const name of ['bookmark', 'briefcase', 'globe', 'home', 'star']) {
        const image = chrome.runtime.getURL('icons/trees/' + name + '.svg');
        items.push({label: name[0].toUpperCase() + name.slice(1), image, run: () => void saveIconImage(folder.id, image, {tint: '#d79a1e'})});
      }
      for (const [emoji, name] of [['🌲','Tree'],['⭐','Star'],['📁','Folder'],['🌐','Globe'],['📚','Books'],['💼','Briefcase'],['❤️','Heart'],['🏠','Home']])
        items.push({emoji, say: name + ' emoji', on: folder.icon?.type === 'unicode' && folder.icon.value === emoji, run: () => save({mode: 'custom', emoji})});
      items.push({label: 'Other emoji', icon: 'smile', run: () => otherEmoji(folder, title, save)},
        {label: 'Upload image', icon: 'image', run: () => uploadIcon(folder)});
    }
    UI.sheet({title, items, columns: 4, compact: true});
  }
  function otherEmoji(folder, title, save) {
    const content = UI.create('div');
    let sheet;
    const edit = UI.editRow({value: folder.icon?.type === 'unicode' ? folder.icon.value : '', label: 'Emoji', maxLength: 32,
      onCancel: () => sheet.close(), onSave: emoji => { sheet.close(); save({mode: 'custom', emoji}); }});
    content.append(edit, UI.create('p', 'hint', 'Type one emoji with your keyboard.'));
    sheet = UI.sheet({title, content});
    edit.begin();
  }
  function uploadIcon(folder) {
    const input = create('input');
    input.type = 'file'; input.accept = 'image/*,.ico'; input.hidden = true;
    input.addEventListener('cancel', () => input.remove());
    input.addEventListener('change', async () => {
      const file = input.files?.[0]; input.remove();
      if (!file) return;
      if (file.size > 5 * 1024 * 1024) { status('Choose an image up to 5 MB.'); return; }
      const source = URL.createObjectURL(file);
      try { await saveIconImage(folder.id, source); } finally { URL.revokeObjectURL(source); }
    });
    document.body.append(input); input.click();
  }
  const isBold = (s, folder) => (folder.nameFontWeight ?? 'default') === 'default' ? s.treeNameBoldDefault === true : folder.nameFontWeight === 'bold';
  const isItalic = (s, folder) => (folder.nameFontStyle ?? 'default') === 'default' ? s.treeNameItalicDefault === true : folder.nameFontStyle === 'italic';
  function fontMenu(s, folder) {
    const set = change => command({type: 'SET_TREE_NAME_FONT', folderId: folder.id, ...change}).then(Boolean);
    UI.sheet({title: 'Font: ' + folder.name, items: [
      {label: 'Bold', icon: 'bold', keep: true, on: isBold(s, folder), run: on => set({weight: on ? 'bold' : 'normal'})},
      {label: 'Italic', icon: 'italic', keep: true, on: isItalic(s, folder), run: on => set({style: on ? 'italic' : 'normal'})}]});
  }
  async function newTab(placement) {
    if (await confirmTabs('Open', 1, '', 'Open a new tab?')) await command({type: 'NEW_TAB', ...placement});
  }
  function folderMenu(s, folder) {
    const isInbox = folder.id === s.inboxId, isTree = folder.type !== 'folder';
    // 16: no tab anywhere inside (empty folders may be there; they go too).
    const inside = descendants(s, folder.id), empty = !s.activeTabs.some(t => inside.has(t.folderId));
    const items = [{label: 'New tab', icon: 'plus', run: () => void newTab({folderId: folder.id})},
      {label: 'New subfolder', icon: 'sub', run: () => newFolder(folder.id)}];
    if (!isInbox) items.push({label: 'Rename', icon: 'edit', run: () => rename(folder)});
    if (!isTree) items.push({label: 'Move to…', icon: 'move', run: () => moveScreen({folder})});
    if (isTree || folderFavicons || customFolderIcons) items.push({label: 'Change icon', icon: 'image', run: () => iconMenu(folder)});
    if (isTree) items.push({label: 'Font', icon: 'font', run: () => fontMenu(session(), folder)});
    if (!isInbox) {
      items.push({label: 'Move up', icon: 'up', run: () => void command({type: 'REORDER_FOLDER', folderId: folder.id, direction: -1})},
        {label: 'Move down', icon: 'down', run: () => void command({type: 'REORDER_FOLDER', folderId: folder.id, direction: 1})});
      if (empty) items.push({label: 'Delete', icon: 'trash', danger: true, run: () => void command({type: 'DELETE_EMPTY_FOLDER', folderId: folder.id})});
    }
    UI.sheet({title: folder.name, items});
  }
  const linkOf = tab => state.data.links?.[tab.id] || 'unlinked';
  async function closeTab(tab) {
    // A saved tab that isn't open in Vivaldi has no browser tab to close (CLOSE_TAB would refuse it), so it
    // goes to Closed Tabs the same way as Close for selected tabs (CLOSE_TABS).
    const linked = linkOf(tab) !== 'unlinked';
    globalThis.ArboraDebug?.log('close-tab-menu-tapped', {linked});
    if (!await confirmTabs('Close', 1, tabLabel(tab).slice(0, 80) + '\nIt goes to Closed Tabs.')) return;
    await command(linked ? {type: 'CLOSE_TAB', tabId: tab.id, confirmed: true} : {type: 'CLOSE_TABS', tabIds: [tab.id], confirmed: true});
  }
  function tabMenu(tab) {
    UI.sheet({title: tabLabel(tab), items: [
      {label: 'New tab', icon: 'plus', run: () => void newTab({afterTabId: tab.id})},
      {label: 'New folder', icon: 'sub', run: () => newFolder(tab.folderId, tab.id)},
      {label: 'Move to…', icon: 'move', run: () => moveScreen({tabs: [tab]})},
      {label: 'Copy URL', icon: 'copy', disabled: !tab.url, run: () => UI.copyUrl(tab.url)},
      {label: 'Move up', icon: 'up', run: () => void command({type: 'REORDER_TAB', tabId: tab.id, direction: -1})},
      {label: 'Move down', icon: 'down', run: () => void command({type: 'REORDER_TAB', tabId: tab.id, direction: 1})},
      {label: 'Close', icon: 'x', danger: true, run: () => void closeTab(tab)}]});
  }
  function duplicateMenu(tab, group) {
    UI.sheet({title: tabLabel(tab), items: [
      {label: 'Close others', icon: 'dup', run: async () => {
        const others = group.filter(t => t.id !== tab.id).map(t => t.id);
        if (!await confirmTabs('Close', others.length, 'Other duplicates of ' + tabLabel(tab).slice(0, 80))) return;
        const result = await command({type: 'CLOSE_TABS', tabIds: others, confirmed: true});
        if (result?.result) globalThis.ArboraDebug?.log('close-duplicates', {closed: result.result.closed, failed: result.result.failed});
      }},
      {label: 'Copy URL', icon: 'copy', disabled: !tab.url, run: () => UI.copyUrl(tab.url)},
      {label: 'Close this', icon: 'x', danger: true, run: () => void closeTab(tab)}]});
  }

  // ---- opening a saved tab ------------------------------------------------------------
  async function activate(tab) {
    const link = linkOf(tab);
    if (link === 'unlinked') return openInBrowser(tab);
    if (link !== 'linked' && link !== 'linked-provisional') { status('Vivaldi hasn’t confirmed this tab is open. Check your open tabs before trying again.', 'stay', 'unconfirmed'); return; }
    if (!await confirmTabs('Open', 1, tabLabel(tab).slice(0, 80))) return;
    try { await request('FOCUS_TAB', {tabId: tab.id}); } catch (error) { status(UI.userMessage(error)); }
  }
  const openFeedback = new Map();
  async function openInBrowser(tab, source = 'tree') {
    const log = (result, extra = {}) => globalThis.ArboraDebug?.log('saved-tab-open-ui', {source, result, ...extra});
    const feedback = message => {
      openFeedback.set(tab.id, message);
      // Update any currently displayed warning row, even if a storage event rebuilt it.
      for (const el of document.querySelectorAll('[data-saved-open-feedback]')) {
        if (el.dataset.savedOpenFeedback === tab.id) el.textContent = message;
      }
      if (message) status(message);
    };
    log('tapped', {busy: state.busy});
    if (!ManagerTreeUI.savedOpenAllowed(tab.url)) { feedback('Arbora can’t open this kind of page. Open it in Vivaldi yourself.'); log('unsupported-address'); return; }
    if (state.busy) { status('Another Tree action is running. Tap again when it finishes.', 'auto', 'busy'); log('blocked-busy'); return; }
    feedback('');
    if (!await confirmTabs('Open', 1, tabLabel(tab).slice(0, 80))) { log('cancelled'); return; }
    log('confirmed');
    const result = await command({type:'OPEN_IN_BROWSER',tabId:tab.id,confirmed:true,activateIfAlreadyOpen:true},
      {onError: feedback});
    log(result ? 'completed' : 'failed', {opened: Boolean(result?.result?.opened), activatedExisting: Boolean(result?.result?.activatedExisting), activationFailed: Boolean(result?.result?.activationFailed)});
    if (result) openFeedback.delete(tab.id);
  }

  // ---- rows -----------------------------------------------------------------------------
  let heldUntil = 0; // the finger that held a row for selecting is lifted: that tap does nothing more
  function renderTab(tab, depth, {note = '', menu = () => tabMenu(tab), find = ''} = {}) {
    const link = linkOf(tab), title = tabLabel(tab), picked = state.selected.has(tab.id), selecting = state.selectionMode;
    const byAddress = find && !title.toLowerCase().includes(find) && String(tab.url || '').toLowerCase().includes(find);
    const r = UI.row({title, depth, find, note: byAddress ? tab.url.slice(0, 300) : note, cls: 'tab link-' + link + (picked ? ' picked' : '') + (tab.id === state.data.activeTabId ? ' active' : ''),
      symbol: selecting ? (picked ? 'select' : 'box') : 'page', images: selecting ? [] : [UI.faviconUrl(tab.url)],
      label: title.slice(0, 80) + (note ? ' in ' + note : '') + ' (' + LINK_TEXT[link] + ')', menuLabel: 'Actions for tab ' + title.slice(0, 60), menu: selecting ? null : menu});
    r.dataset.tabId = tab.id; r.dataset.link = link;
    r.title = LINK_TEXT[link] + (tab.url ? ' · ' + tab.url.slice(0, 200) : ' · no saved address');
    const main = r.querySelector('.row-main');
    if (selecting) { main.setAttribute('role', 'checkbox'); main.setAttribute('aria-checked', String(picked)); }
    let pressTimer = null, held = false;
    const clearTimer = () => { clearTimeout(pressTimer); pressTimer = null; };
    main.addEventListener('pointerdown', event => {
      if (event.pointerType === 'mouse' || state.busy || state.selectionMode) return;
      clearTimer(); held = false;
      pressTimer = setTimeout(() => {
        held = true; state.selectionMode = true; state.selected.add(tab.id);
        r.classList.add('picked'); updateBar(); // the checkboxes appear once the finger is lifted, so the touch isn't cut
      }, 450);
    });
    for (const type of ['pointerup', 'pointercancel', 'pointerleave']) main.addEventListener(type, () => {
      clearTimer();
      if (held) { held = false; heldUntil = Date.now() + 400; renderTree(); }
    });
    r.addEventListener('contextmenu', event => {
      event.preventDefault(); clearTimer();
      if (!held && Date.now() > heldUntil && event.target.closest('.row-main') && !state.selected.has(tab.id)) toggleSelection(tab.id);
    });
    main.addEventListener('click', event => {
      if (held || Date.now() < heldUntil) return;
      if (state.busy) { status('Another Tree action is running. Tap again when it finishes.', 'auto'); return; }
      const openPicked = tapSelects && state.selected.size === 1 && state.selected.has(tab.id);
      if (!openPicked && (state.selectionMode || tapSelects || event.ctrlKey || event.metaKey)) { toggleSelection(tab.id); return; }
      if (openPicked) { clearSelection(); renderTree(); }
      void activate(tab);
    });
    return r;
  }
  function section(container, id, title, symbol, count, menu = null) {
    const key = 'section:' + id, open = Boolean(state.filter) || isExpanded(key);
    const r = UI.row({title, symbol, count, open, cls: 'section', menu,
      onTap: () => { if (!state.filter) setExpanded(key, !open); renderTree(); }});
    r.dataset.section = id;
    container.append(r);
    return open;
  }
  function hint(container, text, depth = 0) {
    const p = create('p', 'hint', text); p.style.setProperty('--depth', String(depth)); container.append(p);
  }
  // AD6: Duplicate Tabs, like Windows DU: saved tabs with the same page (same address, ?query included,
  // and the same title). Shown only when there are duplicates.
  let duplicateTree = false;
  // Use original tab and folder objects so icon settings, order and actions match My Trees.
  function duplicateBranch(box, s, group, folders) {
    const first = group[0], key = 'duplicate:' + first.id;
    const expanded = isExpanded(key);
    box.append(UI.row({title:first.title || tabLabel(first), note:first.url, count:group.length,
      depth:1, open:expanded, images:[UI.faviconUrl(first.url)], cls:'holder',
      onTap:()=>{ setExpanded(key, !expanded); renderTree(); }}));
    if (!expanded) return;
    const members = new Map(), counts = new Map();
    for (const tab of group) {
      if (!members.has(tab.folderId)) members.set(tab.folderId, []);
      members.get(tab.folderId).push(tab);
      for (let f = folders.get(tab.folderId); f; f = folders.get(f.parentId)) {
        counts.set(f.id, (counts.get(f.id) || 0) + 1);
      }
    }
    function branch(folder, depth) {
      const closedKey = key + ':collapsed:' + folder.id;
      const open = !isExpanded(closedKey), tree = folder.type !== 'folder';
      box.append(UI.row({title:folder.name, ...folderIcon(s, folder), depth, open, count:counts.get(folder.id),
        cls:'holder', bold:tree ? isBold(s,folder) : null, italic:tree && isItalic(s,folder),
        onTap:()=>{ setExpanded(closedKey, open); renderTree(); }}));
      if (!open) return;
      const children = childFolders(s, folder.id).filter(f => counts.has(f.id));
      const tabs = (members.get(folder.id) || []).sort(byOrder);
      for (const item of folderItems(s, folder, children, tabs)) {
        if (item.type) branch(item, depth + 1);
        else box.append(renderTab(item, depth + 1, {menu:()=>duplicateMenu(item, group)}));
      }
    }
    for (const tree of childFolders(s, null)) if (counts.has(tree.id)) branch(tree, 2);
  }
  function renderDuplicates(container, s) {
    const groups = new Map();
    for (const tab of s.activeTabs) {
      const key = globalThis.ArboraSamePage?.key(tab.url, tab.title);
      if (!key) continue;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(tab);
    }
    const dupes = [...groups.values()].filter(g => g.length > 1);
    if (!dupes.length) return;
    const box = create('div'); box.id = 'managerDuplicateTabs';
    container.append(box);
    if (!section(box, 'duplicates', 'Duplicate Tabs', 'dup', dupes.reduce((n, g) => n + g.length, 0))) return;
    if (duplicateTree) {
      const folders = new Map(s.folders.map(folder => [folder.id, folder]));
      for (const group of dupes) duplicateBranch(box, s, group, folders);
      return;
    }
    for (const group of dupes) for (const tab of group) {
      const folder = s.folders.find(f => f.id === tab.folderId);
      box.append(renderTab(tab, 1, {note: folder ? folderLabel(s, folder, ' › ') : '', menu: () => duplicateMenu(tab, group)}));
    }
  }
  const tabMatches = (t, q) => !q || tabLabel(t).toLowerCase().includes(q) || String(t.url || '').toLowerCase().includes(q);
  function renderClosed(container, s, q) {
    const closed = [...s.closedTabs].sort((a, b) => b.closedAt.localeCompare(a.closedAt) || a.id.localeCompare(b.id));
    const shown = closed.filter(t => tabMatches(t, q));
    if (q && !shown.length) return;
    const box = create('div'); box.id = 'managerClosedTabs';
    container.append(box);
    // 18: Delete on a closed tab, Tree or folder, and Clear all. A Tree or folder, and Clear all, ask first.
    const forget = async (ids, title, ask) => {
      if (!ids.length) return;
      if (ask && !await UI.confirm({title: 'Delete ' + plural(ids.length, 'closed tab') + '?', accept: 'Delete', icon: 'trash', danger: true,
        text: title + '. They can’t be reopened after this.'})) return;
      if (state.pickedClosed && ids.includes(state.pickedClosed)) state.pickedClosed = null;
      await command({type: 'DELETE_CLOSED', ids});
    };
    const clearAll = () => void (async () => {
      if (!closed.length || !await UI.confirm({title: 'Delete all ' + plural(closed.length, 'closed tab') + '?', accept: 'Delete', icon: 'trash', danger: true,
        text: 'Closed Tabs will be empty. They can’t be reopened after this.'})) return;
      state.pickedClosed = null;
      await command({type: 'DELETE_CLOSED', all: true});
    })();
    const sectionMenu = closed.length && !state.selectionMode ? () => UI.sheet({title: 'Closed Tabs', columns: 2,
      items: [{label: 'Clear all', icon: 'trash', danger: true, run: clearAll}]}) : null;
    if (!section(box, 'closed', 'Closed Tabs', 'closed', closed.length, sectionMenu)) return;
    if (!shown.length) hint(box, 'No closed tabs.', 1);
    const closedRow = (tab, depth) => {
      const title = tabLabel(tab), picked = state.pickedClosed === tab.id;
      const byAddress = q && !title.toLowerCase().includes(q);
      const r = UI.row({title, depth, find: q, note: byAddress ? String(tab.url || '').slice(0, 300) : '', images: [UI.faviconUrl(tab.url)], cls: 'closed' + (picked ? ' picked' : ''),
        label: 'Reopen ' + title.slice(0, 60), menuLabel: 'Actions for closed tab ' + title.slice(0, 60),
        menu: state.selectionMode ? null : () => UI.sheet({title, columns: 2, items: [{label: 'Copy URL', icon: 'copy', disabled: !tab.url, run: () => UI.copyUrl(tab.url)},
          {label: 'Delete', icon: 'trash', danger: true, run: () => void forget([tab.id], title, false)}]}),
        onTap: async () => {
          if (state.selectionMode) return; // Move to… and Close are for open and saved tabs
          if (tapSelects && !picked) { state.pickedClosed = tab.id; renderTree(); return; }
          if (await confirmTabs('Reopen', 1, title.slice(0, 80))) { state.pickedClosed = null; await command({type:'REOPEN_AND_OPEN',tabId:tab.id,confirmed:true}); }
        }});
      r.title = 'Closed ' + tab.closedAt.slice(0, 16).replace('T', ' ');
      return r;
    };
    // A Tree or folder here deletes every closed tab under it, also the older ones not shown.
    const under = new Map();
    const gather = nodes => nodes.flatMap(node => {
      if (node.kind !== 'branch') return [node.tab.id];
      const ids = gather(node.children); under.set(node.key, ids); return ids;
    });
    gather(ManagerTreeUI.closedHierarchy(shown));
    const historical = (nodes, depth) => {
      for (const node of nodes) {
        if (node.kind !== 'branch') { box.append(closedRow(node.tab, depth)); continue; }
        const key = 'closed-path:' + node.key, open = Boolean(q) || isExpanded(key);
        const ids = under.get(node.key) || [];
        box.append(UI.row({title: node.name, symbol: depth === 1 ? 'tree' : 'folder', cls: 'holder', depth, open, count: node.count,
          menu: state.selectionMode ? null : () => UI.sheet({title: node.name, columns: 2,
            items: [{label: 'Delete', icon: 'trash', danger: true, run: () => void forget(ids, '“' + node.name + '” and everything in it', true)}]}),
          onTap: () => { if (!q) setExpanded(key, !open); renderTree(); }}));
        if (open) historical(node.children, depth + 1);
      }
    };
    const displayed = ManagerTreeUI.closedDisplayRows(shown, closedShown);
    historical(ManagerTreeUI.closedHierarchy(displayed), 1);
    if (shown.length > displayed.length) hint(box, 'Showing the latest ' + displayed.length + ' of ' + shown.length + '. Search to find older ones.', 1);
  }
  // Only actionable warnings belong above the Tree.
  let lastEvicted = 0, lastWarnings = new Set();
  function renderNotices() {
    const box = $('managerWarnings');
    box.replaceChildren();
    renderOpenAllStatus();
    const n = state.data?.notices || {}, lines = [];
    const evicted = n.evictedCount || 0;
    if (evicted !== lastEvicted) {
      lastEvicted = evicted;
      $('closedEvictions').hidden = !evicted;
      $('closedEvictions').textContent = evicted ? 'Oldest entries removed to stay within the Closed Tabs limit: ' + evicted + '.' : '';
      if (evicted) globalThis.ArboraDebug?.log('closed-history-limit', {evicted});
    }
    if (!session()) return;
    if (n.nativeOpenReviewRequired) lines.push('Vivaldi may have opened a tab that Arbora couldn’t link. Check your open tabs before opening another. New tabs don’t join the Tree until Vivaldi restarts.');
    if (n.runtimeReset) lines.push('The links to open tabs were damaged and were reset. Your Trees were kept.');
    const previous = lastWarnings;
    lastWarnings = new Set(lines);
    for (const text of lines) {
      if (warningsDismissed.includes(text)) continue;
      if (!previous.has(text)) globalThis.ArboraDebug?.log('tree-warning', {message: text});
      const line = create('div', 'notice');
      line.append(create('span', '', text), dismissButton('Dismiss this message', () => {
        warningsDismissed = [...warningsDismissed.filter(t => t !== text), text].slice(-20);
        try { localStorage.setItem(WARNINGS_DISMISSED_KEY, JSON.stringify(warningsDismissed)); } catch (_) { /* this page only */ }
        globalThis.ArboraDebug?.log('warning-dismissed');
        line.remove();
      }));
      box.append(line);
    }
  }
  function notOpenTabs() {
    const s = session();
    return s ? s.activeTabs.filter(t => (state.data.links?.[t.id] || 'unlinked') === 'unlinked' && t.url) : [];
  }
  function notOpenCount() { return notOpenTabs().length; }
  let missingExpanded=false;
  function notOpenList() {
    const s=session(),tabs=notOpenTabs();
    const details=create('details','not-open-details');
    details.open=missingExpanded;
    details.addEventListener('toggle',()=>{ missingExpanded=details.open; });
    details.append(create('summary','','Saved tabs and locations'));
    const manual=tabs.filter(t=>!ManagerTreeUI.savedOpenAllowed(t.url)).length;
    if (manual) details.append(create('p','muted',manual+' browser page(s) cannot be opened automatically. Open them manually in Vivaldi.'));
    const list=create('ul','not-open-list');
    for(const tab of tabs) {
      const row=create('li','not-open-row'), label=create('div','not-open-label');
      label.append(create('span','not-open-title',tabLabel(tab)),
        create('span','not-open-path',folderLabel(s,s.folders.find(f=>f.id===tab.folderId)||{name:'?',parentId:null},' › ')));
      const open=create('button','','Open');open.type='button';
      const canOpen=ManagerTreeUI.savedOpenAllowed(tab.url);
      open.setAttribute('aria-label','Open saved tab '+tabLabel(tab));
      if (!canOpen) { open.disabled=true; open.textContent='Manual only'; open.title='This page cannot be opened automatically.'; }
      const message=create('small','muted',canOpen ? openFeedback.get(tab.id) || (globalThis.AndroidSessionRuntime.isYouTubePage(tab.url) ? 'Skipped by Open all to avoid autoplay. Tap Open to view.' : '') : 'Open manually in Vivaldi.');
      message.dataset.savedOpenFeedback=tab.id;
      message.setAttribute('role','status');
      label.append(message);
      open.addEventListener('click',()=>void openInBrowser(tab,'not-open-status'));
      row.append(label,open);list.append(row);
    }
    details.append(list);return details;
  }
  function openAllButton() {
    const b = create('button', '', 'Open all'); b.type = 'button'; b.setAttribute('aria-label', 'Open all saved tabs that are not open');
    b.disabled = !notOpenTabs().some(t=>batchAllowed(t.url));
    b.addEventListener('click', async () => {
      const eligible=notOpenTabs().filter(t=>batchAllowed(t.url)).length;
      if (!eligible) return;
      if (await confirmTabs('Open', eligible, 'Open ' + eligible + ' saved tabs in Vivaldi, one at a time? Each tab finishes loading before the next opens, in the background. You can stop at any time in Settings › Status.'))
        await openAllPaced(eligible);
    });
    return b;
  }

  // ---- Open all, paced ---------------------------------------------------------------
  let openRun = null;
  const stopButton = () => {
    const b = create('button', '', 'Stop'); b.type = 'button'; b.disabled = Boolean(openRun?.stopping);
    b.setAttribute('aria-label', 'Stop opening saved tabs');
    b.addEventListener('click', () => { if (openRun) { openRun.stopping = true; openRun.pace?.control('cancel'); renderNotices(); } });
    return b;
  };
  function openProgressBar(run) {
    const line = create('div', 'open-progress');
    line.dataset.openAll = 'running';
    line.setAttribute('role', 'progressbar');
    line.setAttribute('aria-label', 'Opening saved tabs');
    line.setAttribute('aria-valuemin', '0');
    line.setAttribute('aria-valuemax', String(run.total));
    line.setAttribute('aria-valuenow', String(run.done));
    const bar = create('div', 'track'), fill = create('span');
    fill.style.width = (run.total ? Math.round(100 * run.done / run.total) : 0) + '%';
    bar.append(fill);
    line.append(bar, create('span', 'count', run.done + '/' + run.total));
    return line;
  }
  // Settings › Status › Open all: the running text and Stop, or the last result.
  let openAllLast = 'No saved tabs are being opened.';
  function renderOpenAllStatus() {
    const box = $('openAllStatus');
    if (!box) return;
    box.replaceChildren();
    if (!openRun) {
      const notOpen = state.data ? notOpenCount() : 0;
      if (notOpen) {
        const line = create('p', '', notOpen + ' saved tab' + (notOpen === 1 ? ' is' : 's are') + ' not open. ');
        line.append(openAllButton());
        box.append(line, notOpenList());
      }
      box.append(create('p', 'muted', openAllLast));
      return;
    }
    box.append(openProgressBar(openRun), create('p', '', openRun.stopping ? 'Stopping after this tab…' :
      'Opening ' + Math.min(openRun.done + 1, openRun.total) + ' of ' + openRun.total + ' — each tab loads before the next opens.'), stopButton());
  }
  const LOAD_TIMEOUT = 30000;
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
  async function waitForLoad(nativeId) {
    if (!Number.isSafeInteger(nativeId)) return 'unknown';
    const until = Date.now() + LOAD_TIMEOUT;
    while (Date.now() < until) {
      if (openRun?.stopping) return 'stopped';
      try { if ((await chrome.tabs.get(nativeId)).status === 'complete') return 'loaded'; }
      catch (_) { return 'gone'; }
      await sleep(400);
    }
    return 'timeout';
  }
  /** Opens something from Synced tabs or a session with its structure. `apply(folderId)` adds it to the Tree and answers
   *  {created, open, already, manual}; then its tabs open one after another. `stay`: a single tab, the page doesn't change. */
  let adding = false;
  async function openFrom({title, count, asksPlace = false, back, stay = false, apply}) {
    if (!stay && (openRun || adding)) { status('Arbora is still opening tabs. Wait until it finishes, or tap Stop in Settings › Status.'); return; }
    if (await ManagerTreeUI.needsTabConfirmation(count) &&
        !await UI.confirm({title: 'Open ' + tabs(count) + '?', text: title, accept: 'Open', icon: 'go'})) return;
    const folderId = asksPlace ? await choosePlace(title, back) : null;
    if (asksPlace && !folderId) return;
    let added;
    adding = true;
    try { added = await apply(folderId); }
    catch (error) { status(UI.userMessage(error)); return; }
    finally { adding = false; }
    if (stay) {
      while (state.busy) await sleep(100);
      if (added.open.length) {
        if ((await command({type: 'OPEN_IN_BROWSER', confirmed: true, tabId: added.open[0], background: true, activateIfAlreadyOpen: true}))?.result?.opened) globalThis.ArboraDebug?.log('opened-in-dynamic');
      } else if (added.already) status('This page is already open, in Dynamic.', 'auto');
    } else {
      for (const id of [folderId, ...added.created]) if (id) setExpanded('folder:' + id, true);
      globalThis.ArboraDashboardShow('tree');
      await refresh();
      const first = added.created[0];
      if (first) treeBox.querySelector('[data-folder-id="' + first + '"]')?.scrollIntoView({block: 'start'});
      if (added.open.length) await openAllPaced(added.open.length, added.open);
      else if (added.already) globalThis.ArboraDebug?.log('added-already-open', {count: Number(added.already)});
    }
    if (added.manual) status(plural(added.manual, 'page') + ' can’t be opened by Arbora. Open ' + (added.manual === 1 ? 'it' : 'them') + ' in Vivaldi yourself.');
  }
  /** `tabIds`: only these, in this order (or in Tree order with `treeOrder`); without it, every saved tab that isn't open. */
  async function openAllPaced(total, tabIds, {treeOrder = false} = {}) {
    if (openRun) return;
    openRun = {done: 0, total, stopping: false};
    updateBar();
    globalThis.ArboraDebug?.log('open-all-start', {total});
    renderNotices();
    let ended = 'finished';
    try {
      if (total > 1 && globalThis.ArboraResources) {
        openRun.pace = await globalThis.ArboraResources.create('Opening tabs', total, true, undefined, () => {
          openRun.stopping = true;
          renderNotices();
        });
      }
      while (!openRun.stopping) {
        // Another command is running (command() would skip this one): wait for it instead of stopping.
        if (state.busy) { await new Promise(resolve => setTimeout(resolve, 150)); continue; }
        if (openRun.pace && !await openRun.pace.before()) break;
        if (openRun.stopping || state.busy) continue;
        const result = await command({type: 'OPEN_NEXT_NOT_OPEN', confirmed: true, ...(tabIds && {tabIds}), ...(treeOrder && {treeOrder})});
        const r = result?.result;
        if (!r) { ended = 'failed'; break; }      // command() already showed the error
        if (!r.opened) break;                      // nothing left
        openRun.done++;
        openRun.pace?.advance(r.nativeId);
        openRun.total = Math.max(openRun.total, openRun.done + r.remaining);
        renderNotices();
        const load = await waitForLoad(r.nativeId);
        globalThis.ArboraDebug?.log('open-all-tab', {n: openRun.done, load, remaining: r.remaining});
        if (!r.remaining) break;
      }
      if (openRun.stopping) ended = 'stopped';
    } finally {
      await openRun.pace?.finish();
      const done = openRun.done;
      globalThis.ArboraDebug?.log('open-all-end', {ended, opened: done});
      openRun = null;
      updateBar();
      const summary = ended === 'stopped' ? 'Stopped after opening ' + tabs(done) + '.' : ended === 'failed' ? 'Stopped after ' + tabs(done) + ': a tab could not be opened.' : 'Opened ' + tabs(done) + '.';
      openAllLast = summary + ' (' + new Date().toLocaleTimeString() + ')';
      renderOpenAllStatus();
    }
  }

  // ---- tree -------------------------------------------------------------------------
  // A Tree or folder icon: emoji text, or an image kept in the session's assets (PNG/WebP).
  // A Tree's colour tints its name, as on Windows (Sync YT4).
  function folderIcon(s, folder) {
    const isFolder = folder.type === 'folder', symbol = isFolder ? 'folder' : 'tree';
    const color = folder.type === 'tree' && /^#[\da-f]{6}$/i.test(folder.color || '') ? folder.color : null;
    if (isFolder && !(folder.iconMode && folder.iconMode !== 'custom' ? folderFavicons : customFolderIcons)) return {symbol, color};
    if (folder.icon?.type === 'unicode') return {symbol, emoji: folder.icon.value, color};
    const asset = folder.icon?.type === 'asset' && (s.assets || []).find(a => a.id === folder.icon.assetId);
    if (asset && /^image\/(png|webp)$/.test(asset.mime)) return {symbol, images: ['data:' + asset.mime + ';base64,' + asset.base64], color};
    return {symbol, color};
  }
  /** Subfolders and tabs of a folder, in the order they are shown. */
  function folderItems(s, folder, children, list) {
    const rows = [...children, ...list];
    const order = state.data.syncedOrder?.[folder.id];
    const explicit = s.mixedOrder?.find(entry => entry.folderId === folder.id);
    if (explicit) {
      const ranks = new Map(explicit.children.map((id, i) => [id, i]));
      rows.sort((a, b) => (ranks.get(a.id) ?? Infinity) - (ranks.get(b.id) ?? Infinity));
    } else if (Array.isArray(order)) {
      // Preserve the folder/tab slots from sync, respecting subsequent same-kind reorders.
      const slots = new Map(order.map((id, index) => [id, index]));
      const ranks = new Map();
      for (const group of [children, list]) {
        const known = group.filter(item => slots.has(item.id));
        const positions = known.map(item => slots.get(item.id)).sort((a, b) => a - b);
        known.forEach((item, i) => ranks.set(item.id, positions[i]));
      }
      rows.sort((a, b) => (ranks.get(a.id) ?? -1) - (ranks.get(b.id) ?? -1));
    }
    return rows;
  }
  function folderNode(container, s, folder, depth, inherited, q) {
    const nameMatches = f => f.name.toLowerCase().includes(q);
    const matchesFolder = f => !q || nameMatches(f) || folderTabs(s, f.id).some(t => tabMatches(t, q)) || childFolders(s, f.id).some(matchesFolder);
    const key = 'folder:' + folder.id, open = isExpanded(key) || Boolean(q);
    const includeAll = inherited || Boolean(q && nameMatches(folder));
    const box = create('div'); box.dataset.folderId = folder.id; box.dataset.folderType = folder.type;
    container.append(box);
    const edit = state.edit;
    if (edit?.kind === 'rename' && edit.id === folder.id) box.append(editRowAt(depth));
    else {
      const inside = descendants(s, folder.id), isTree = folder.type !== 'folder';
      const r = UI.row({title: folder.name, ...folderIcon(s, folder), depth, open, find: q, cls: 'holder',
        count: s.activeTabs.filter(t => inside.has(t.folderId)).length, bold: isTree ? isBold(s, folder) : null, italic: isTree && isItalic(s, folder),
        onTap: () => { if (!q) { setExpanded(key, !open); renderTree(); } }, menu: state.selectionMode ? null : () => folderMenu(session(), folder)});
      r.addEventListener('contextmenu', event => { event.preventDefault(); if (!state.selectionMode) folderMenu(session(), folder); });
      box.append(r);
    }
    if (!open) return;
    const list = folderTabs(s, folder.id).filter(t => includeAll || tabMatches(t, q));
    const children = childFolders(s, folder.id).filter(f => includeAll || matchesFolder(f));
    const creating = edit?.kind === 'new' && edit.parentId === folder.id;
    if (!list.length && !children.length && !creating && !q) hint(box, 'Empty', depth + 1);
    let placed = false;
    for (const item of folderItems(s, folder, children, list)) {
      if (item.type) folderNode(box, s, item, depth + 1, includeAll, q);
      else box.append(renderTab(item, depth + 1, {find: q}));
      if (creating && edit.afterId === item.id) { box.append(editRowAt(depth + 1)); placed = true; }
    }
    if (creating && !placed) box.append(editRowAt(depth + 1));
  }
  function renderTree() {
    const typing = state.edit?.row.contains(document.activeElement) ? document.activeElement : null;
    const scroll = treeBox.scrollTop;
    treeBox.replaceChildren();
    if (!state.data) return;
    const s = session();
    const bold = $('treeNameBoldDefault'), italic = $('treeNameItalicDefault'), example = $('treeNameExample');
    bold.disabled = italic.disabled = !s;
    bold.checked = s?.treeNameBoldDefault === true; italic.checked = s?.treeNameItalicDefault === true;
    example.style.fontWeight = bold.checked ? '700' : '400'; example.style.fontStyle = italic.checked ? 'italic' : 'normal';
    if (!s) {
      renderNotices();
      treeBox.append(create('p', 'empty', STORE_TEXT[state.data.store?.status] || STORE_TEXT.unavailable));
      updateBar();
      return;
    }
    const q = state.filter.toLowerCase();
    const linked = Object.values(state.data.links || {}).filter(link => link === 'linked' || link === 'linked-provisional').length;
    $('managerCounts').textContent = s.activeTabs.length + ' saved · ' + linked + ' open · ' + s.closedTabs.length + ' closed' +
      (state.data.pendingNativeTabs ? ' · ' + state.data.pendingNativeTabs + ' being added' : '');
    // Tabs wait out the post-restart settle time, then join Dynamic; look again once it has passed.
    clearTimeout(state.settleTimer);
    if (state.data.pendingNativeTabs) state.settleTimer = setTimeout(() => void refresh({preserveSelection: true}), 31000);
    const matches = f => !q || f.name.toLowerCase().includes(q) || childFolders(s, f.id).some(matches) || folderTabs(s, f.id).some(t => tabMatches(t, q));
    const mine = create('div'); mine.id = 'managerMyTrees';
    treeBox.append(mine);
    for (const folder of childFolders(s, null)) if (matches(folder)) {
      // Settings › Appearance › Line between Trees (not shown when the style is None)
      if (mine.childElementCount) { const line = create('div', 'tree-line'); line.setAttribute('aria-hidden', 'true'); mine.append(line); }
      folderNode(mine, s, folder, 0, false, q);
    }
    if (state.edit?.kind === 'new' && state.edit.parentId === null) mine.append(editRowAt(0));
    if (!q) renderDuplicates(treeBox, s);
    renderClosed(treeBox, s, q);
    if (q && !treeBox.querySelector('.tree-row')) treeBox.append(create('p', 'empty', 'No matches'));
    renderNotices();
    updateBar();
    treeBox.scrollTop = scroll;
    lastScroll = treeBox.scrollTop; lastHeight = treeBox.clientHeight;
    if (typing?.isConnected) typing.focus({preventScroll: true});
  }

  // ---- Move to… ---------------------------------------------------------------------------
  let move = null; // {tabIds} or {folderId}, with here, hidden, open, target
  function moveScreen({tabs: list, folder}) {
    const s = session();
    const homes = new Set(folder ? [folder.parentId] : list.map(t => t.folderId));
    const here = homes.size === 1 ? [...homes][0] : null, open = new Set(s.folders.filter(f => f.parentId === null).map(f => f.id));
    for (let id = here; id; id = s.folders.find(f => f.id === id)?.parentId) open.add(id);
    move = {tabIds: list?.map(t => t.id), folderId: folder?.id, here, open, target: null, hidden: folder ? descendants(s, folder.id) : new Set()};
    showMove('Move “', folder ? folder.name : list.length === 1 ? tabLabel(list[0]) : tabs(list.length), '” to', 'Move');
  }
  function showMove(before, name, after, action) {
    const [first, , last] = $('moveTitle').children;
    first.textContent = before; $('moveName').textContent = name; last.textContent = after;
    $('moveApply').lastElementChild.textContent = action;
    $('moveSearch').value = '';
    globalThis.ArboraDashboardShow('move');
    $('movePlaces').scrollTop = 0;
    renderPlaces();
  }
  /** Asks where to put a folder that comes from Synced tabs or a session. Resolves to a Tree or folder, or null. */
  function choosePlace(name, back) {
    const s = session();
    if (!s) return Promise.resolve(null);
    return new Promise(pick => {
      move = {pick, back, here: null, open: new Set(s.folders.filter(f => f.parentId === null).map(f => f.id)), target: null, hidden: new Set()};
      showMove('Open “', name, '” in', 'Open');
    });
  }
  function renderPlaces() {
    const s = session(), box = $('movePlaces');
    if (!move || !s) return;
    const scroll = box.scrollTop, q = $('moveSearch').value.trim().toLowerCase();
    box.replaceChildren();
    const places = parentId => childFolders(s, parentId).filter(f => !move.hidden.has(f.id));
    const add = (folder, depth, note = '') => {
      const isHere = folder.id === move.here, picked = folder.id === move.target, inside = q ? [] : places(folder.id), open = move.open.has(folder.id);
      const r = UI.row({title: folder.name, note, ...folderIcon(s, folder), depth, find: q, cls: 'holder' + (isHere ? ' here' : '') + (picked ? ' picked' : ''),
        bold: folder.type === 'folder' ? null : isBold(s, folder), italic: folder.type !== 'folder' && isItalic(s, folder),
        count: isHere ? 'Here' : null, label: folderLabel(s, folder, ' › ') + (isHere ? ' (here now)' : ''),
        onTap: () => { move.target = folder.id; renderPlaces(); }});
      const main = r.querySelector('.row-main');
      main.disabled = isHere; main.setAttribute('aria-pressed', String(picked));
      if (picked) main.append(UI.icon('check'));
      if (inside.length) {
        r.classList.remove('no-menu');
        const toggle = UI.iconButton(open ? 'down2' : 'right', (open ? 'Collapse ' : 'Expand ') + folder.name, 'more');
        toggle.setAttribute('aria-expanded', String(open));
        toggle.addEventListener('click', () => { if (open) move.open.delete(folder.id); else move.open.add(folder.id); renderPlaces(); });
        r.append(toggle);
      }
      box.append(r);
      if (open) for (const child of inside) add(child, depth + 1);
    };
    if (q) {
      const ordered = parentId => places(parentId).flatMap(f => [f, ...ordered(f.id)]);
      const found = ordered(null).filter(f => f.name.toLowerCase().includes(q));
      for (const folder of found) add(folder, 0, folder.parentId ? folderLabel(s, s.folders.find(f => f.id === folder.parentId), ' › ') : '');
      if (!found.length) box.append(create('p', 'empty', 'No matches'));
    } else for (const folder of places(null)) add(folder, 0);
    $('moveApply').disabled = !move.target;
    box.scrollTop = scroll;
  }
  function leaveMove(chosen = null) {
    const {pick, back = 'tree'} = move || {};
    move = null;
    globalThis.ArboraDashboardShow(back);
    pick?.(chosen);
  }
  $('moveSearch').addEventListener('input', renderPlaces);
  $('moveCancel').addEventListener('click', () => leaveMove());
  $('moveApply').addEventListener('click', async () => {
    const {target, tabIds, folderId} = move || {};
    if (!target) return;
    if (move.pick) { leaveMove(target); return; }
    const result = await command(folderId ? {type: 'MOVE_FOLDER', folderId, parentId: target} : {type: 'MOVE_TABS', folderId: target, tabIds});
    if (!result) return;
    leaveMove();
  });

  // ---- the bar's buttons --------------------------------------------------------------------
  $('managerNew').addEventListener('click', () => {
    const s = session();
    if (!s) return;
    const chosen = state.selected.size === 1 ? [...state.selected][0] : null;
    UI.sheet({title: 'New', items: [
      {label: 'Tab', icon: 'page', run: () => void newTab({folderId: s.inboxId})},
      // Just below the selected tab, otherwise the active one; in Dynamic when that tab isn't in the Tree.
      {label: 'Folder', icon: 'folder', run: () => {
        const list = session().activeTabs, beside = list.find(t => t.id === chosen) || list.find(t => t.id === state.data.activeTabId);
        newFolder(beside ? beside.folderId : s.inboxId, beside?.id ?? null);
      }},
      {label: 'Tree', icon: 'tree', run: newTree}]});
  });
  $('managerTools').addEventListener('click', () => {
    const all = open => { for (const f of session()?.folders || []) setExpanded('folder:' + f.id, open); renderTree(); };
    UI.sheet({title: 'More', items: [{label: 'Refresh', icon: 'refresh', run: () => void refresh()},
      {label: 'Expand all', icon: 'expand', run: () => all(true)}, {label: 'Collapse all', icon: 'collapse', run: () => all(false)}]});
  });
  $('managerSelect').addEventListener('click', () => { state.edit = null; state.selectionMode = true; renderTree(); });
  $('managerCancelSelection').addEventListener('click', () => { clearSelection(); renderTree(); });
  $('managerMoveSelected').addEventListener('click', () => {
    const list = session().activeTabs.filter(t => state.selected.has(t.id));
    if (list.length) moveScreen({tabs: list});
  });
  // #62: open only the selected tabs that aren't open, one at a time, each loading before the next.
  // Tabs already open are left as they are; nothing outside the selection opens.
  $('managerOpenSelected').addEventListener('click', async () => {
    if (openRun) { status('Arbora is still opening tabs. Wait until it finishes, or tap Stop in Settings › Status.'); return; }
    const tabIds = selectedNotOpen().map(t => t.id);
    globalThis.ArboraDebug?.log('open-selected-tapped', {selected: state.selected.size, notOpen: tabIds.length});
    if (!tabIds.length) return;
    const already = state.selected.size - tabIds.length;
    if (!await confirmTabs('Open', tabIds.length, 'Open ' + tabs(tabIds.length) + ' in Vivaldi, one at a time? Each tab finishes loading before the next opens, in the background.' +
      (already ? ' ' + plural(already, 'selected tab is', 'selected tabs are') + ' already open or excluded from automatic opening.' : '') +
      ' You can stop at any time in Settings › Status.')) return;
    clearSelection();
    renderTree();
    await openAllPaced(tabIds.length, tabIds, {treeOrder: true});
  });
  // AD3: close selected tabs using the shared confirmation preference.
  $('managerCloseSelected').addEventListener('click', async () => {
    const tabIds = [...state.selected];
    globalThis.ArboraDebug?.log('close-selected-tapped', {count: tabIds.length, busy: state.busy});
    if (!tabIds.length) return;
    const ok = await confirmTabs('Close', tabIds.length, 'They go to Closed Tabs.');
    globalThis.ArboraDebug?.log('close-selected-confirm', {count: tabIds.length, ok});
    if (!ok) return;
    const result = await command({type: 'CLOSE_TABS', tabIds, confirmed: true});
    const r = result?.result;
    globalThis.ArboraDebug?.log('close-selected-result', r ? {closed: r.closed, failed: r.failed} : {noResult: true});
  });
  function search(value) {
    state.filter = value.trim();
    state.edit = null;
    $('managerClearSearch').classList.toggle('hidden', !value);
    renderTree();
  }
  $('managerSearch').addEventListener('input', event => search(event.target.value));
  $('managerClearSearch').addEventListener('click', () => { $('managerSearch').value = ''; search(''); $('managerSearch').focus(); });
  for (const [id, key] of [['treeNameBoldDefault', 'boldDefault'], ['treeNameItalicDefault', 'italicDefault']]) {
    $(id).addEventListener('change', async event => {
      await command({type: 'SET_TREE_NAME_FONT', [key]: event.target.checked});
      renderTree(); // Reset the control to durable state if the write failed.
    });
  }
  try {
    const manifest = chrome.runtime.getManifest?.();
    const version = manifest?.version_name || manifest?.version;
    if (version) { $('managerVersion').textContent = version; document.title = 'Arbora ' + version; }
  } catch { /* optional */ }

  function live(on) {
    $('scanStatus').textContent = on ? 'Live' : 'Offline';
    $('scanStatus').classList.toggle('down', !on);
  }
  // Opening many tabs reports dozens of changes at once. One reading runs at a time; whatever is asked for
  // meanwhile shares the next one, which starts after it and so sees every change.
  let reading = null, queued = null;
  function refresh({preserveSelection = false} = {}) {
    if (!reading) { reading = read(preserveSelection).finally(() => { reading = null; }); return reading; }
    if (!queued) {
      queued = {keep: true};
      queued.done = reading.then(() => { const {keep} = queued; queued = null; return refresh({preserveSelection: keep}); });
    }
    queued.keep &&= preserveSelection;
    return queued.done;
  }
  async function read(preserveSelection) {
    try {
      const data = await request('STATE');
      state.data = withInboxLabel(data);
      void timing(data).catch(() => {});
      live(true);
      // A new observation can follow a browser restart: never act on a stale selection.
      if (!preserveSelection) clearSelection();
      else for (const id of [...state.selected]) if (!data.session?.activeTabs.some(t => t.id === id)) state.selected.delete(id);
      renderTree();
      options.onState?.(data);
      $('managerCoverage').textContent = data.session ? '' : STORE_TEXT[data.store?.status] || STORE_TEXT.unavailable;
      return true;
    } catch (error) {
      live(false);
      status(UI.userMessage(error) + ' Your saved Trees were not changed.');
      return false;
    }
  }
  chrome.storage.onChanged?.addListener((changes, area) => {
    if (area !== 'local' || !(changes[SESSION_KEY] || changes.arboraAndroidSettingsV1)) return;
    // null = a change this page cannot attribute to its own commit (settings, or another surface).
    const rev = changes.arboraAndroidSettingsV1 ? null : (changes[SESSION_KEY]?.newValue?.session?.revision ?? null);
    if (state.busy) { state.pendingChanges.push(rev); return; }
    if (rev !== null && rev === state.echoRevision) { state.echoRevision = null; return; } // late echo of our own commit
    void refresh({preserveSelection: true});
  });
  // Preferences that change how the Tree looks or reacts.
  const PREFERENCES = {duplicateTree: v => { duplicateTree = v === true; }, [faviconPref]: v => { folderFavicons = v === true; }, [customIconPref]: v => { customFolderIcons = v === true; },
    [CLOSED_SHOWN_KEY]: v => { closedShown = v; }, [TAP_ACTION_KEY]: v => { tapSelects = v === 'select'; state.pickedClosed = null; }};
  chrome.storage.local.get(Object.keys(PREFERENCES)).then(values => {
    for (const [key, set] of Object.entries(PREFERENCES)) set(values[key]);
    renderTree();
  }).catch(() => {});
  chrome.storage.onChanged?.addListener((changes, area) => {
    const changed = area === 'local' ? Object.keys(PREFERENCES).filter(key => changes[key]) : [];
    for (const key of changed) PREFERENCES[key](changes[key].newValue);
    if (changed.length) renderTree();
  });
  chrome.tabs?.onActivated?.addListener(() => { void refresh({preserveSelection: true}); });
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) void refresh({preserveSelection: true});
  });
  void refresh();
  /** Open these Trees or folders and show the first one (#70: the Tree an import just made). */
  async function reveal(folderIds) {
    for (const id of folderIds) setExpanded('folder:' + id, true);
    globalThis.ArboraDashboardShow?.('tree');
    await refresh();
    if (folderIds[0]) treeBox.querySelector('[data-folder-id="' + folderIds[0] + '"]')?.scrollIntoView({block: 'start'});
  }
  return {refresh, reveal, request, status, openFrom, get opening() { return Boolean(openRun) || adding; }, get data() { return state.data; }};
};
})();
