/* Shared Manager tree controller (issue #34): renders the ONE worker-owned
 * canonical Tree - Inbox, Trees, nested folders, Closed Tabs and open tabs not
 * yet in the Tree. Every change is a worker COMMAND; success is shown only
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
  const page = location.pathname.split('/').pop();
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
    filter: '', busy: false, pendingChanges: [], echoRevision: null};
  // Device-local, shared by Quick Manager and Full Dashboard. Individual keys avoid sibling overwrites.
  const EXPANSION_PREFIX = 'arboraAndroidExpandedV1:';
  const expansionFallback = new Map();
  function isExpanded(key) {
    try { return localStorage.getItem(EXPANSION_PREFIX + key) === '1'; }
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
  let autoCloseSecs = 3, statusTimer = null, statusToken = 0, lingerTimer = null;
  const autoClose = value => (AUTO_CLOSE_CHOICES.includes(Number(value)) ? Number(value) : 3);
  try {
    chrome.storage.local.get(AUTO_CLOSE_KEY).then(r => { autoCloseSecs = autoClose(r[AUTO_CLOSE_KEY]); }).catch(() => {});
    chrome.storage.onChanged?.addListener((changes, area) => { if (area === 'local' && changes[AUTO_CLOSE_KEY]) autoCloseSecs = autoClose(changes[AUTO_CLOSE_KEY].newValue); });
  } catch (_) { /* default 3 s */ }
  const status = (message, kind = 'stay') => {
    const box = $('managerStatus');
    clearTimeout(statusTimer);
    const token = ++statusToken;
    box.replaceChildren();
    if (!message) return;
    const line = document.createElement('span');
    // AD4: the Inbox is shown as "Dynamic" (display only), also inside error messages from the worker.
    line.className = 'status-text'; line.textContent = String(message).replace(/\bInbox\b/g, 'Dynamic');
    box.append(line, dismissButton('Dismiss this message', () => { clearTimeout(statusTimer); box.replaceChildren(); globalThis.ArboraDebug?.log('status-dismissed'); }));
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

  // ---- selection --------------------------------------------------------------
  function clearSelection() {
    state.selected.clear();
    state.selectionMode = false;
  }
  function updateSelectionBar() {
    const bar = $('managerSelectionBar');
    bar.classList.toggle('selection-bar', state.selectionMode);
    for (const id of ['managerTargetFolder', 'managerMoveSelected', 'managerUnassignSelected', 'managerCloseSelected', 'managerCancelSelection']) $(id).classList.toggle('hidden', !state.selectionMode);
    $('managerSelect').classList.toggle('hidden', state.selectionMode);
    $('managerSelectedCount').textContent = state.selectionMode ? state.selected.size + ' tab' + (state.selected.size === 1 ? '' : 's') + ' selected'
      : tapSelects ? 'Tap to select · Tap the selected tab to activate' : 'Tap to activate · Long-press to select';
    const target = $('managerTargetFolder');
    const previous = target.value;
    target.replaceChildren();
    const s = session();
    for (const folder of s?.folders || []) {
      const item = create('option', '', folderLabel(s, folder));
      item.value = folder.id;
      target.append(item);
    }
    if ([...target.options].some(option => option.value === previous)) target.value = previous;
    $('managerMoveSelected').disabled = !state.selected.size || !target.value || state.busy;
    $('managerUnassignSelected').disabled = !state.selected.size || state.busy;
    $('managerCloseSelected').disabled = !state.selected.size || state.busy;
    $('managerCloseSelected').textContent = state.selected.size > 1 ? 'Close ' + state.selected.size + ' tabs' : 'Close';
    $('managerSelect').setAttribute('aria-pressed', String(state.selectionMode));
    $('managerSelect').textContent = 'Select tabs';
  }
  function toggleSelection(tabId) {
    state.selectionMode = true;
    if (state.selected.has(tabId)) state.selected.delete(tabId);
    else state.selected.add(tabId);
    renderTree();
  }

  // ---- commands ---------------------------------------------------------------
  const SUCCESS = {CLOSE_TAB: 'Browser tab closed; the entry moved to Closed Tabs.',
    CLOSE_TABS: 'The saved tab moved to Closed Tabs with its original folder path.',
    REOPEN_TAB: 'Reopened in the Tree. No browser tab was opened.',
    OPEN_IN_BROWSER: 'Opened one browser tab for this Tree entry.',
    ADD_DEVICE_TABS: 'Added to Dynamic and linked. No browser tab changed.',
    OPEN_ALL_NOT_OPEN: 'Opened the saved tabs that were not open.',
    OPEN_NEXT_NOT_OPEN: 'Opened the next saved tab in the background.'};
  async function command(payload, {quiet = false, onError} = {}) {
    if (state.busy) { globalThis.ArboraDebug?.log('command-skipped-busy', {type: payload?.type}); onError?.('Another Tree action is running. Please try again.'); return null; }
    state.busy = true;
    updateSelectionBar();
    try {
      const result = await request('COMMAND', {command: payload});
      // The worker answers only after the durable commit, with the committed view.
      state.data = withInboxLabel({...state.data, ...result});
      void timing(state.data).catch(() => {});
      state.echoRevision = result.revision;
      clearSelection();
      renderTree();
      const r = result.result;
      if (payload.type === 'OPEN_IN_BROWSER' && r?.activatedExisting) status('Activated the already open browser tab. No duplicate was created.', 'auto');
      else if (payload.type === 'OPEN_IN_BROWSER' && r?.activationFailed) status('The browser tab was created but could not be activated. Switch to it in Vivaldi; no second tab will be created.');
      else if (['REOPEN_TAB','REOPEN_AND_OPEN'].includes(payload.type) && r && r.reopened === false) status(REOPEN_TEXT[r.reason] || 'This tab could not be reopened. Nothing changed.');
      else if (payload.type === 'REOPEN_AND_OPEN' && r?.openFailed) status('Restored in its original Tree, but browser opening failed. ' + r.openError);
      else if (payload.type === 'REOPEN_AND_OPEN' && r?.activationFailed) status('Restored and opened in Vivaldi, but activation failed. Switch to the tab manually.');
      else if (payload.type === 'REOPEN_AND_OPEN' && r?.reopened) status('Restored in its original Tree and linked to a Vivaldi tab' + (r.background ? ' in the background.' : '.'), 'auto');
      else if (!quiet && ['REORDER_TAB','REORDER_FOLDER'].includes(payload.type) && r?.moved === false) status('Already at the edge of this folder. Nothing changed.', 'auto');
      else if (!quiet) status((SUCCESS[payload.type] || 'Saved locally. Native Vivaldi tabs and stacks unchanged.') + ' Revision ' + result.revision + '.', 'auto');
      return result;
    } catch (error) { globalThis.ArboraDebug?.log('command-failed', {type: payload?.type, error}); status(error.message); onError?.(error.message); return null; }
    finally {
      state.busy = false;
      updateSelectionBar();
      // Refresh only for changes other than this page's own commit, so its confirmation stays visible.
      const pending = state.pendingChanges;
      state.pendingChanges = [];
      if (pending.some(rev => rev !== state.echoRevision)) void refresh();
      else if (pending.length) state.echoRevision = null;
    }
  }

  // ---- in-page dialog (never a browser-native dialog) --------------------------------
  let pendingDialog = null;
  const dialog = create('dialog', 'manager-dialog'); dialog.id = 'managerDialog';
  const form = create('form'); form.method = 'dialog';
  const title = create('h2'); title.id = 'managerDialogTitle'; dialog.setAttribute('aria-labelledby', title.id);
  const message = create('p'); message.id = 'managerDialogMessage';
  const nameLabel = create('label', '', 'Folder name'); nameLabel.htmlFor = 'managerDialogName';
  const name = create('input'); name.id = 'managerDialogName'; name.type = 'text'; name.maxLength = 128;
  const parentLabel = create('label', '', 'Parent folder'); parentLabel.htmlFor = 'managerDialogParent';
  const parent = create('select'); parent.id = 'managerDialogParent';
  const actions = create('div', 'manager-dialog-actions');
  const cancel = create('button', 'secondary', 'Cancel'); cancel.id = 'managerDialogCancel'; cancel.type = 'button';
  const accept = create('button', 'secondary', 'Confirm'); accept.id = 'managerDialogConfirm'; accept.type = 'submit'; accept.value = 'accept';
  actions.append(cancel, accept); form.append(title, message, nameLabel, name, parentLabel, parent, actions); dialog.append(form); document.body.append(dialog);
  cancel.addEventListener('click', () => dialog.close('cancel'));
  name.addEventListener('input', () => { accept.disabled = pendingDialog?.kind === 'name' && !name.value.trim(); });
  dialog.addEventListener('close', () => {
    const current = pendingDialog; pendingDialog = null; if (!current) return;
    const value = dialog.returnValue === 'accept' ? (current.kind === 'name' ? name.value.trim() : current.kind === 'parent' ? parent.value : true) : undefined;
    if (current.opener?.isConnected) current.opener.focus();
    current.resolve(value);
  });
  function ask(spec) {
    if (pendingDialog || state.busy) return Promise.resolve(undefined);
    title.textContent = spec.title; message.textContent = spec.message || '';
    nameLabel.hidden = name.hidden = spec.kind !== 'name'; parentLabel.hidden = parent.hidden = spec.kind !== 'parent';
    name.value = spec.value || ''; parent.replaceChildren();
    for (const item of spec.choices || []) { const option = create('option', '', item.label); option.value = item.id; parent.append(option); }
    accept.textContent = spec.acceptLabel || 'Confirm';
    accept.disabled = (spec.kind === 'name' && !name.value.trim()) || (spec.kind === 'parent' && !parent.options.length);
    dialog.returnValue = 'cancel';
    return new Promise(resolve => {
      pendingDialog = {...spec, resolve, opener: document.activeElement};
      dialog.showModal();
      (spec.kind === 'name' ? name : spec.kind === 'parent' ? parent : cancel).focus();
    });
  }
  const promptName = (titleText, value = '') => ask({kind: 'name', title: titleText, value});
  const confirmAction = (text, acceptLabel) => ask({kind: 'confirm', title: 'Please confirm', message: text, acceptLabel});
  async function confirmTabs(action, count, message) {
    if (!await ManagerTreeUI.needsTabConfirmation(count)) return true;
    const tabs = count === 1 ? '1 Tab' : count + ' Tabs';
    return confirmAction(message || action + ' ' + tabs + '?', action + ' ' + tabs);
  }

  // The dashboard Sync view uses the same cancellable dialog as the Tree.
  ManagerTreeUI.confirmOpen = (message, count) => confirmAction(message, 'Open ' + count + (count === 1 ? ' Tab' : ' Tabs'));

  // ---- context menu (single column, as on Windows) -------------------------------
  const menuBox = $('contextMenu');
  const createButton = $('managerNewFolder');
  function hideMenu() {
    if (menuBox) { menuBox.classList.add('hidden'); menuBox.replaceChildren(); }
    createButton.setAttribute('aria-expanded', 'false');
  }
  function showMenu(anchor, entries) {
    menuBox.replaceChildren();
    for (const entry of entries) {
      if (entry === null) { menuBox.append(create('div', 'separator')); continue; }
      const [text, fn, disabled = false, danger = false, checked] = entry;
      const button = create('button', danger ? 'danger' : '', text);
      button.type = 'button'; button.setAttribute('role', 'menuitem'); button.disabled = !!disabled;
      if (checked !== undefined) { button.textContent = (checked ? '\u2713 ' : '') + text; button.setAttribute('role', 'menuitemradio'); button.setAttribute('aria-checked', String(checked)); }
      button.addEventListener('click', () => {
        hideMenu();
        if (anchor === createButton) createButton.focus();
        Promise.resolve(fn?.(anchor)).catch(() => status('Change unavailable; previous Tree retained.'));
      });
      menuBox.append(button);
    }
    menuBox.classList.remove('hidden');
    createButton.setAttribute('aria-expanded', String(anchor === createButton));
    if (anchor === createButton) menuBox.querySelector('button:not(:disabled)')?.focus();
    const box = anchor.getBoundingClientRect();
    menuBox.style.left = Math.max(4, Math.min(box.left, innerWidth - menuBox.offsetWidth - 5)) + 'px';
    menuBox.style.top = Math.max(4, Math.min(box.bottom, innerHeight - menuBox.offsetHeight - 5)) + 'px';
  }
  document.addEventListener('pointerdown', event => { if (!event.target.closest?.('#contextMenu')) hideMenu(); });
  document.addEventListener('keydown', event => {
    if (event.key === 'Escape' && createButton.getAttribute('aria-expanded') === 'true') {
      hideMenu();
      createButton.focus();
    }
  });
  addEventListener('blur', hideMenu);
  function menu(label, entries) {
    const more = create('button', 'more manager-menu', '⋯');
    more.type = 'button'; more.title = 'Actions'; more.setAttribute('aria-label', label);
    more.addEventListener('click', event => { event.stopPropagation(); showMenu(more, typeof entries === 'function' ? entries() : entries); });
    return more;
  }
  function copyUrl(url) {
    navigator.clipboard?.writeText(url || '').then(() => status('URL copied.', 'auto'), () => status('Clipboard is not available here.'));
  }
  async function saveIconImage(folderId, source, onError) {
    try {
      const image = new Image();
      image.src = source;
      await image.decode();
      const canvas = document.createElement('canvas');
      canvas.width = canvas.height = 64;
      const scale = 64 / Math.max(image.naturalWidth, image.naturalHeight);
      const width = image.naturalWidth * scale, height = image.naturalHeight * scale;
      canvas.getContext('2d').drawImage(image, (64 - width) / 2, (64 - height) / 2, width, height);
      return await command({type: 'SET_FOLDER_ICON', folderId, mode: 'custom', data: canvas.toDataURL('image/png').split(',')[1]}, {onError});
    } catch { status('Could not read that icon image.'); onError?.('Could not read that icon image.'); return null; }
  }
  function changeFolderIcon(folder) {
    const isTree = folder.type === 'tree';
    const picker = create('dialog', 'manager-dialog');
    picker.setAttribute('aria-label', 'Change icon for ' + folder.name);
    picker.append(create('h2', '', isTree ? 'Change Tree icon' : 'Change folder icon'));
    const feedback = create('p', 'muted');
    feedback.setAttribute('role','status'); feedback.setAttribute('aria-live','polite');
    let saving = false;
    const runSave = async action => {
      if (saving) return;
      saving = true; feedback.textContent = 'Saving icon…';
      const controls = [...picker.querySelectorAll('button,input')].map(control => [control,control.disabled]);
      for (const [control] of controls) control.disabled = true;
      let result;
      try { result = await action(message => { feedback.textContent = message; }); }
      catch (_) { feedback.textContent = 'Could not save the icon. Try again.'; }
      finally { saving = false; for (const [control,disabled] of controls) control.disabled = disabled; }
      if (result) picker.close();
      else if (feedback.textContent === 'Saving icon…') feedback.textContent = 'Icon was not saved. Try again.';
    };
    const save = payload => runSave(onError => command({type: 'SET_FOLDER_ICON', folderId: folder.id, ...payload}, {onError}));
    const button = (label, run) => {
      const item = create('button', '', label);
      item.type = 'button';
      item.addEventListener('click', run);
      return item;
    };
    picker.append(button(isTree ? 'Default Tree icon' : 'Default folder icon', () => save({mode: null})));
    if (!isTree && folderFavicons) {
      picker.append(button('Follow active tab', () => save({mode: 'follow'})));
      picker.append(button('Capture current tab favicon', () => save({mode: 'capture'})));
    }
    if (isTree || customFolderIcons) {
      const builtIns = create('div', 'buttonrow');
      for (const name of ['bookmark', 'briefcase', 'globe', 'home', 'star']) {
        const source = chrome.runtime.getURL('icons/trees/' + name + '.svg');
        const choice = button(name, () => void runSave(onError => saveIconImage(folder.id, source, onError)));
        const preview = create('img');
        preview.src = source; preview.width = 16; preview.height = 16; preview.alt = '';
        choice.prepend(preview, ' ');
        builtIns.append(choice);
      }
      const emoji = create('input');
      emoji.type = 'text'; emoji.maxLength = 32; emoji.placeholder = 'Emoji';
      emoji.setAttribute('aria-label', isTree ? 'Tree icon emoji' : 'Folder icon emoji');
      emoji.value = folder.icon?.type === 'unicode' ? folder.icon.value : '';
      const presets = create('div','buttonrow');
      const choices = [['🌲','Tree'],['⭐','Star'],['📁','Folder'],['🌐','Globe'],['📚','Books'],['💼','Briefcase'],['❤️','Heart'],['🏠','Home']];
      for (const [value,label] of choices) {
        const choice = button(value, () => { emoji.value = value; void save({mode:'custom',emoji:value}); });
        choice.setAttribute('aria-label','Use ' + label + ' emoji');
        presets.append(choice);
      }
      let composing = false;
      emoji.addEventListener('compositionstart', () => { composing = true; });
      emoji.addEventListener('compositionend', () => { composing = false; });
      const useEmoji = () => {
        if (composing) { feedback.textContent = 'Finish entering the emoji, then tap Use emoji.'; return; }
        if (!emoji.value.trim()) { feedback.textContent = 'Enter one emoji or choose one above.'; emoji.focus(); return; }
        void save({mode:'custom',emoji:emoji.value.trim()});
      };
      emoji.addEventListener('keydown', event => {
        if (event.key === 'Enter' && !event.isComposing && !composing) { event.preventDefault(); useEmoji(); }
      });
      const upload = create('input');
      upload.type = 'file'; upload.accept = '.png,.svg,.ico';
      upload.setAttribute('aria-label', isTree ? 'Upload Tree icon' : 'Upload folder icon');
      upload.addEventListener('change', async () => {
        const file = upload.files?.[0];
        if (!file || file.size > 256 * 1024) { feedback.textContent = 'Choose an icon up to 256 KB.'; return; }
        const source = URL.createObjectURL(file);
        try { await runSave(onError => saveIconImage(folder.id, source, onError)); }
        finally { URL.revokeObjectURL(source); }
      });
      picker.append(builtIns, presets, emoji, button('Use emoji', useEmoji), upload);
    }
    picker.append(feedback, button('Cancel', () => picker.close()));
    picker.addEventListener('cancel', event => { if (saving) event.preventDefault(); });
    picker.addEventListener('close', () => picker.remove(), {once: true});
    document.body.append(picker);
    picker.showModal();
  }

  async function newTab(placement) {
    if (await confirmTabs('Open', 1, 'Open a new tab?')) {
      return command({type: 'NEW_TAB', ...placement});
    }
  }
  function folderMenu(s, folder) {
    const isInbox = folder.id === s.inboxId, isTree = folder.type === 'tree';
    // 0.9.3: New Tab at the end of this folder or Tree (Windows CD1, folder and Tree menus).
    const entries = [['New Tab', () => newTab({folderId: folder.id})], ['New Subfolder', async () => {
      const value = await promptName('Name for a folder inside "' + folder.name + '"');
      if (value) await command({type: 'CREATE_FOLDER', parentId: folder.id, name: value});
    }]];
    if (!isInbox) {
      entries.push([isTree ? 'Rename Tree' : 'Rename folder', async () => {
        const value = await promptName('Rename "' + folder.name + '"', folder.name);
        if (value) await command({type: 'RENAME_FOLDER', folderId: folder.id, name: value});
      }]);
      if (!isTree && !options.compact) entries.push(['Move folder', async () => {
        const excluded = descendants(s, folder.id);
        const choices = s.folders.filter(f => !excluded.has(f.id)).map(f => ({id: f.id, label: folderLabel(s, f)}));
        const parentId = await ask({kind: 'parent', title: 'Move "' + folder.name + '" into', choices});
        if (parentId) await command({type: 'MOVE_FOLDER', folderId: folder.id, parentId});
      }]);
      if (!options.compact) {
        entries.push(null, ['Move up', () => command({type: 'REORDER_FOLDER', folderId: folder.id, direction: -1})]);
        entries.push(['Move down', () => command({type: 'REORDER_FOLDER', folderId: folder.id, direction: 1})]);
      }
      entries.push(null, [isTree ? 'Delete empty Tree' : 'Delete empty folder', async () => {
        if (await confirmAction('Delete the empty folder "' + folder.name + '"? This never closes browser tabs.', 'Delete'))
          await command({type: 'DELETE_EMPTY_FOLDER', folderId: folder.id});
      }, false, true]);
    }
    if (isTree || (folder.type === 'folder' && (folderFavicons || customFolderIcons))) {
      entries.push(null, ['Change Icon…', () => changeFolderIcon(folder)]);
    }
    if (isTree || isInbox) entries.push(null, ['Tree name font ›', anchor => {
      showMenu(anchor, [['Use default', 'default'], ['Bold', 'bold'], ['Normal', 'normal']].map(([label, weight]) =>
        [label, () => command({type: 'SET_TREE_NAME_FONT', folderId: folder.id, weight}), false, false,
          (folder.nameFontWeight ?? 'default') === weight]));
    }]);
    return menu('Actions for ' + folder.name, entries);
  }
  async function activate(tab, link) {
    if (link === 'linked' || link === 'linked-provisional') {
      if (!await confirmTabs('Activate', 1)) return;
      return request('FOCUS_TAB', {tabId: tab.id}).then(() => status('Requested activation of the linked browser tab. No tabs were moved or closed.', 'auto'), error => status(error.message));
    }
    if (link === 'unlinked') return openInBrowser(tab);
    status('This saved tab is waiting to be seen by Vivaldi.', 'auto');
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
    log('tapped', {busy: state.busy, dialogOpen: Boolean(pendingDialog)});
    if (!ManagerTreeUI.savedOpenAllowed(tab.url)) { feedback('This browser page cannot be opened automatically. Open it manually in Vivaldi.'); log('unsupported-address'); return; }
    if (state.busy || pendingDialog) {
      feedback('Another Tree action is running. Tap Open again when it finishes.');
      log('blocked-busy'); return;
    }
    feedback('');
    const text = 'Open one new browser tab for "' + tabLabel(tab).slice(0, 80) + '"?' + (tab.url ? '\n' + tab.url.slice(0, 300) : '');
    const confirmed = await confirmTabs('Open', 1, text);
    if (!confirmed) { log('cancelled'); return; }
    log('confirmed');
    const result = await command({type:'OPEN_IN_BROWSER',tabId:tab.id,confirmed:true,activateIfAlreadyOpen:true},
      {onError:message=>feedback(message)});
    log(result ? 'completed' : 'failed', {opened: Boolean(result?.result?.opened), activatedExisting: Boolean(result?.result?.activatedExisting), activationFailed: Boolean(result?.result?.activationFailed)});
    if (result) openFeedback.delete(tab.id);
  }
  function tabMenu(tab, link) {
    // Same order as the Windows tab menu; Android lacks some browser actions, so they are greyed.
    const open = link === 'linked' || link === 'linked-provisional';
    const s = session();
    return menu('Actions for tab ' + tabLabel(tab).slice(0, 60), () => [
      // 0.9.3: New Tab opens directly under this tab (Windows CD1, tab menu).
      ['New Tab', () => newTab({afterTabId: tab.id})], ['New Window', null, true], ['Duplicate', null, true], null,
      [link === 'unlinked' ? 'Open in browser…' : 'Activate', () => activate(tab, link), !open && link !== 'unlinked'],
      ['Reload', null, true], ['Hibernate', null, true], null,
      ['Pin', null, true], null,
      ['Rename', null, true], null,
      ['Copy URL', () => copyUrl(tab.url), !tab.url],
      ['Move to Folder', async () => {
        const choices = (s?.folders || []).filter(f => f.id !== tab.folderId).map(f => ({id: f.id, label: folderLabel(s, f)}));
        const folderId = await ask({kind: 'parent', title: 'Move "' + tabLabel(tab).slice(0, 60) + '" to', choices, acceptLabel: 'Move'});
        if (folderId) await command({type: 'MOVE_TABS', folderId, tabIds: [tab.id]});
      }],
      ...(options.compact ? [] : [['Move up', () => command({type: 'REORDER_TAB', tabId: tab.id, direction: -1})],
        ['Move down', () => command({type: 'REORDER_TAB', tabId: tab.id, direction: 1})]]), null,
      ['Save as bookmark', null, true], ['Save all as Bookmark', null, true], null,
      ['Save Session', null, true], null,
      ['Close…', async () => {
        // A saved tab that isn't open in Vivaldi has no browser tab to close: CLOSE_TAB would refuse it, so it
        // goes to Closed Tabs the same way as Close in the selection bar (CLOSE_TABS).
        const linked = (state.data?.links?.[tab.id] || 'unlinked') !== 'unlinked';
        globalThis.ArboraDebug?.log('close-tab-menu-tapped', {linked});
        const label = '"' + tabLabel(tab).slice(0, 80) + '"';
        if (!linked) {
          const text = label + ' isn’t open in Vivaldi. Move it to Closed Tabs with its original folder path?';
          if (await confirmTabs('Close', 1, text)) await command({type: 'CLOSE_TABS', tabIds: [tab.id], confirmed: true});
          return;
        }
        const text = 'Close the browser tab for ' + label + '? Its record moves to Closed Tabs with its original folder path, like Close on Windows.';
        if (await confirmTabs('Close', 1, text)) await command({type: 'CLOSE_TAB', tabId: tab.id, confirmed: true});
      }, false, true], null,
      ['Expand All Folders', null, true], ['Collapse All Folders', null, true]
    ]);
  }

  // ---- rows (v0.3.10 tree-row design) -----------------------------------------
  function faviconUrl(pageUrl) {
    try {
      if (typeof pageUrl !== 'string' || !/^(https?|file|ftp):/i.test(pageUrl)) return null;
      const url = new URL(chrome.runtime.getURL('/_favicon/'));
      url.searchParams.set('pageUrl', pageUrl); url.searchParams.set('size', '32');
      return url.toString();
    } catch { return null; }
  }
  function row({title, icon = '▫', iconSrc = null, favicon = null, depth = 0, open = null, count = null, section = false, status: mark = '', cls = '', label = title, onActivate = null, onToggle = null, more = null, color = null}) {
    const r = create('div', 'tree-row' + (section ? ' section' : '') + (cls ? ' ' + cls : ''));
    r.style.setProperty('--depth', String(Math.min(depth, 12))); r.setAttribute('role', 'treeitem');
    if (open !== null) r.setAttribute('aria-expanded', String(open));
    const twist = create('button', 'twist'); twist.type = 'button'; twist.disabled = open === null;
    twist.setAttribute('aria-label', open === true ? 'Collapse ' + title : open === false ? 'Expand ' + title : 'Not expandable');
    if (open !== null) twist.setAttribute('aria-expanded', String(open));
    twist.addEventListener('click', event => { event.stopPropagation(); onToggle?.(); });
    const ico = create('span', 'node-icon'), fallback = create('span', 'icon-fallback', icon);
    const src = iconSrc || faviconUrl(favicon);
    if (src) { const img = create('img', iconSrc ? 'tree-icon-img' : 'site-favicon'); img.alt = ''; img.addEventListener('error', () => { img.remove(); ico.append(fallback); }, {once: true}); img.src = src; ico.append(img); }
    else ico.append(fallback);
    const text = create('button', 'node-text'); text.type = 'button'; text.setAttribute('aria-label', label);
    const line = create('span', 'line', title);
    if (color) line.style.color = color;
    text.append(line);
    if (onActivate) text.addEventListener('click', onActivate);
    r.append(twist, ico, text);
    if (mark) r.append(create('span', 'status-icon', mark));
    if (count !== null) r.append(create('span', 'pill', count));
    if (more) r.append(more);
    return r;
  }
  function addActiveDot(row, tabId) {
    if (tabId !== state.data.activeTabId) return;
    const dot = create('span', 'active-indicator');
    dot.setAttribute('role', 'img');
    dot.setAttribute('aria-label', 'Active tab');
    row.querySelector('.node-text').after(dot);
  }

  function renderTab(tab, depth) {
    const link = state.data.links?.[tab.id] || 'unlinked';
    const r = row({title: tabLabel(tab), favicon: tab.url, depth, cls: 'manager-tab-row link-' + link + (state.selected.has(tab.id) ? ' manager-selected' : ''),
      status: link === 'unlinked' ? '○' : link === 'linked-not-observed' ? '◌' : '',
      label: tabLabel(tab).slice(0, 80) + ' (' + LINK_TEXT[link] + ')', more: tabMenu(tab, link)});
    addActiveDot(r, tab.id);
    r.dataset.link = link;
    r.title = LINK_TEXT[link] + (tab.url ? ' · ' + tab.url.slice(0, 200) : ' · no saved address');
    const btn = r.querySelector('.node-text');
    btn.classList.add('manager-tab-button');
    btn.setAttribute('aria-pressed', String(state.selected.has(tab.id)));
    let pressTimer = null, longHeld = false;
    const clearTimer = () => { if (pressTimer !== null) clearTimeout(pressTimer); pressTimer = null; };
    btn.addEventListener('pointerdown', event => {
      if (event.pointerType === 'mouse' || state.busy) return;
      clearTimer(); longHeld = false;
      pressTimer = setTimeout(() => {
        longHeld = true; state.selectionMode = true; state.selected.add(tab.id);
        btn.setAttribute('aria-pressed', 'true'); r.classList.add('manager-selected'); updateSelectionBar();
      }, 450);
    });
    for (const type of ['pointerup', 'pointercancel', 'pointerleave']) btn.addEventListener(type, clearTimer);
    r.addEventListener('contextmenu', event => {
      event.preventDefault(); clearTimer();
      if (event.target.closest('.node-text') && !state.selected.has(tab.id)) toggleSelection(tab.id);
    });
    btn.addEventListener('click', async event => {
      if (longHeld) { longHeld = false; return; }
      if (state.busy) { if (link === 'unlinked') status('Another Tree action is running. Tap the saved tab again when it finishes.'); return; }
      const activateSelected = tapSelects && state.selected.size === 1 && state.selected.has(tab.id);
      if (event.ctrlKey || event.metaKey || ((state.selectionMode || tapSelects) && !activateSelected)) {
        toggleSelection(tab.id);
        return;
      }
      if (activateSelected) { clearSelection(); renderTree(); }
      if (link === 'unlinked' && !ManagerTreeUI.savedOpenAllowed(tab.url)) { await openInBrowser(tab); return; }
      if (link === 'unlinked' && Object.values(state.data.syncedOrder || {}).some(ids => ids.includes(tab.id))) {
        await command({type:'OPEN_IN_BROWSER', tabId:tab.id, confirmed:true});
        return;
      }
      if (link === 'unlinked') { await openInBrowser(tab); return; }
      if (link !== 'linked' && link !== 'linked-provisional') { status('This saved tab is waiting to be seen by Vivaldi.', 'auto'); return; }
      try {
        if (!await confirmTabs('Activate', 1)) return;
        await request('FOCUS_TAB', {tabId: tab.id});
        status('Requested activation of the linked browser tab. No tabs were moved or closed.', 'auto');
      } catch (error) { status(error.message); }
    });
    return r;
  }
  function sectionRow(container, id, title, icon, count, more = null) {
    const key = 'section:' + id;
    const open = Boolean(state.filter) || isExpanded(key);
    const toggle = () => { if (!state.filter) setExpanded(key,!open); renderTree(); };
    const r = row({title, icon, count, section: true, open, onActivate: toggle, onToggle: toggle, more});
    r.dataset.section = id;
    container.append(r);
    return open;
  }
  function hint(container, text) { container.append(create('p', 'hint', text)); }
  const linkOf = tab => state.data.links?.[tab.id] || 'unlinked';
  function viewRow(s, tab, extra = [], twoLines = false) {
    const where = folderLabel(s, s.folders.find(f => f.id === tab.folderId) || {name: '?', parentId: null}, twoLines ? ' › ' : ' / ');
    const r = row({title: twoLines ? tabLabel(tab) : tabLabel(tab) + ' · ' + where, favicon: tab.url, depth: 1, cls: 'manager-tab-row link-' + linkOf(tab) + (twoLines ? ' duplicate-detail-row' : ''),
      label: tabLabel(tab).slice(0, 80) + ' in ' + where, onActivate: () => activate(tab, linkOf(tab)),
      more: menu('Actions for ' + tabLabel(tab).slice(0, 60), [[linkOf(tab) === 'unlinked' ? 'Open in browser…' : 'Activate', () => activate(tab, linkOf(tab))], ...extra])});
    if (twoLines) {
      const text = r.querySelector('.node-text');
      text.append(create('span', 'duplicate-path', where));
    }
    addActiveDot(r, tab.id);
    return r;
  }
  // AD6: Duplicate Tabs, like Windows DU: saved tabs with the same page (same address, ?query included,
  // and the same title). Shown only when there are duplicates. Close other duplicates keeps the tapped one.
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
    const box = create('div', 'manager-folder'); box.id = 'managerDuplicateTabs';
    container.append(box);
    if (!sectionRow(box, 'duplicates', 'Duplicate Tabs', '⧉', dupes.reduce((n, g) => n + g.length, 0))) return;
    for (const group of dupes) {
      for (const tab of group) {
        box.append(viewRow(s, tab, [['Close other duplicates', async () => {
          const others = group.filter(t => t.id !== tab.id).map(t => t.id);
          if (!await confirmTabs('Close', others.length, 'Close ' + others.length + ' other duplicates of "' + tabLabel(tab).slice(0, 60) + '"?')) return;
          const result = await command({type: 'CLOSE_TABS', tabIds: others, confirmed: true}, {quiet: true});
          if (result?.result) status('Closed ' + result.result.closed + ' other duplicate(s); kept this one.', 'auto');
        }]], true));
      }
    }
  }
  // AD6: Hibernated Tabs: saved tabs whose browser tab is hibernated. Tap opens it; Wake all loads them all.
  function renderHibernated(container, s) {
    const ids = new Set(state.data.hibernated || []);
    const tabs = s.activeTabs.filter(t => ids.has(t.id));
    if (!tabs.length) return;
    const box = create('div', 'manager-folder'); box.id = 'managerHibernatedTabs';
    container.append(box);
    const wakeAll = async () => {
      if (!await confirmTabs('Wake', tabs.length, 'Wake ' + tabs.length + ' hibernated tabs? They load again in the background.')) return;
      const result = await command({type: 'WAKE_TABS', tabIds: tabs.map(t => t.id), confirmed: true}, {quiet: true});
      if (result?.result) status('Woke ' + result.result.woken + ' tab(s).', 'auto');
      void refresh();
    };
    if (!sectionRow(box, 'hibernated', 'Hibernated Tabs', '☾', tabs.length, menu('Actions for Hibernated Tabs', [['Wake all', wakeAll]]))) return;
    for (const tab of tabs) box.append(viewRow(s, tab));
  }
  function renderClosed(container, s, q) {
    const closed = [...s.closedTabs].sort((a, b) => b.closedAt.localeCompare(a.closedAt) || a.id.localeCompare(b.id));
    const shown = closed.filter(t => !q || tabLabel(t).toLowerCase().includes(q) || String(t.url || '').toLowerCase().includes(q));
    const box = create('div', 'manager-folder'); box.id = 'managerClosedTabs';
    container.append(box);
    if (!sectionRow(box, 'closed', 'Closed Tabs', '↶', closed.length)) return;
    if (!shown.length) hint(box, q ? 'No matching closed tabs.' : 'No closed tabs.');
    const renderHistorical = (nodes, container, depth) => {
      for (const node of nodes) {
        if (node.kind === 'branch') {
          const key = 'closed-path:' + node.key;
          const open = Boolean(q) || isExpanded(key);
          const toggle = () => { if (!q) setExpanded(key,!open); renderTree(); };
          const branch = create('div','manager-folder closed-branch');
          branch.append(row({title:node.name,icon:'📁',depth,open,count:node.count,onToggle:toggle,onActivate:toggle}));
          container.append(branch);
          if(open) renderHistorical(node.children,branch,depth+1);
          continue;
        }
        const tab=node.tab;
        const names = Array.isArray(tab.sourcePath) && tab.sourcePath.length ? tab.sourcePath.map(f => f.name)
          : Array.isArray(tab.sourcePathNames) ? tab.sourcePathNames : [];
        const where = names.length ? names.join(' / ') : 'unknown place';
        const reopen = async () => {
          if (await confirmTabs('Reopen', 1, 'Reopen "' + tabLabel(tab).slice(0, 80) + '" in its original folder?'))
            await command({type:'REOPEN_AND_OPEN',tabId:tab.id,confirmed:true});
        };
        const r = row({title: tabLabel(tab), favicon: tab.url, depth, label: 'Reopen ' + tabLabel(tab).slice(0, 60) + ' in the Tree',
          more: menu('Actions for closed tab ' + tabLabel(tab).slice(0, 60), [['Reopen', reopen], ['Copy URL', () => copyUrl(tab.url), !tab.url]])});
        r.title = 'Closed ' + tab.closedAt.slice(0, 16).replace('T', ' ') + ' · from ' + where;
        r.querySelector('.node-text').addEventListener('click', () => void reopen());
        container.append(r);
      }
    };
    const displayed=ManagerTreeUI.closedDisplayRows(shown,closedShown);
    renderHistorical(ManagerTreeUI.closedHierarchy(displayed),box,1);
    if (shown.length > displayed.length) hint(box, 'Showing the latest ' + displayed.length + ' of ' + shown.length + '. Search to find older ones.');
  }
  function renderStacks() {
    const list = $('managerNativeCopyList');
    if (!list) return;
    list.replaceChildren();
    const stacks = state.data?.stacks || [];
    if (!stacks.length) { list.append(create('p', 'hint', 'No named native stacks were available in this observation.')); return; }
    for (const stack of stacks) {
      // Read-only reference: plain rows, no controls.
      const r = create('div', 'tree-row'); r.style.setProperty('--depth', '0');
      r.append(create('span', 'twist'), create('span', 'node-icon', '▤'), create('span', 'node-text', stack.title + (stack.metadataAvailable ? '' : ' · name unavailable')), create('span', 'pill', stack.count));
      list.append(r);
    }
  }
  function renderNotices() {
    const box = $('managerWarnings');
    box.replaceChildren();
    const d = state.data, s = session();
    const lines = [];
    if (d.notices?.nativeOpenReviewRequired) lines.push(
      'A browser tab may have opened without a saved Tree link. Review the open tabs before trying to open another. Automatic adoption is paused in this browser session.');
    if (d.pendingNativeTabs) lines.push(d.pendingNativeTabs + ' browser tab(s) will join your Tree shortly (Arbora first matches tabs Vivaldi restores).');
    if (d.notices?.evictedCount) lines.push(d.notices.evictedCount + ' oldest closed tab(s) were removed to stay within the Closed Tabs limit.');
    if (d.notices?.runtimeReset) lines.push('Browser-tab links were reset after damaged local state; the Tree itself was kept.');
    if (options.compact && d.caveat) lines.push(d.caveat);
    for (const line of lines) {
      if (warningsDismissed.includes(line)) continue;
      const n = create('div', 'notice', line);
      n.append(dismissButton('Dismiss this message', () => {
        warningsDismissed = [...warningsDismissed.filter(t => t !== line), line].slice(-20);
        try { localStorage.setItem(WARNINGS_DISMISSED_KEY, JSON.stringify(warningsDismissed)); } catch (_) { /* this page only */ }
        globalThis.ArboraDebug?.log('warning-dismissed');
        n.remove();
      }));
      box.append(n);
    }
    const notOpen = notOpenCount();
    renderOpenAllStatus();
    if (openRun || openLinger) {
      // Open all in progress: a one-line bar (open/total, Stop, × to hide it). The full text is in Settings › Status.
      if (openRun && !openRun.hidden) box.append(openProgressBar());
      else if (!openRun) box.append(openProgressBar(openLinger, true));
    } else if (notOpen && notOpenDismissed !== notOpen) {
      const n = create('div', 'notice', notOpen + ' saved tab' + (notOpen === 1 ? ' is' : 's are') + ' not open. ');
      n.dataset.notOpen = String(notOpen);
      const close = create('button', 'close', '×'); close.type = 'button';
      close.setAttribute('aria-label', 'Hide this message (Open all stays in Settings › Status)');
      close.addEventListener('click', () => {
        notOpenDismissed = notOpen;
        try { localStorage.setItem(NOT_OPEN_DISMISSED_KEY, String(notOpen)); } catch (_) { /* this page only */ }
        renderNotices();
      });
      n.append(openAllButton(notOpen), close, notOpenList('notice')); box.append(n);
    }
  }
  // AD2: the "not open" message can be hidden with ×; it comes back when the number changes. A view
  // preference, kept in the page's own storage (the Tree's state is written only by the worker).
  const NOT_OPEN_DISMISSED_KEY = 'arboraAndroidNotOpenDismissedV1';
  let notOpenDismissed = null;
  try { const saved = Number(localStorage.getItem(NOT_OPEN_DISMISSED_KEY)); if (Number.isSafeInteger(saved) && saved > 0) notOpenDismissed = saved; } catch (_) { /* none */ }
  function notOpenTabs() {
    const s = session();
    return s ? s.activeTabs.filter(t => (state.data.links?.[t.id] || 'unlinked') === 'unlinked' && t.url) : [];
  }
  function notOpenCount() { return notOpenTabs().length; }
  const missingExpanded={notice:true,status:true};
  function notOpenList(surface) {
    const s=session(),tabs=notOpenTabs();
    const details=create('details','not-open-details');
    details.open=missingExpanded[surface];
    details.addEventListener('toggle',()=>{ missingExpanded[surface]=details.open; });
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
      const message=create('small','muted',canOpen ? openFeedback.get(tab.id)||'' : 'Open manually in Vivaldi.');
      message.dataset.savedOpenFeedback=tab.id;
      message.setAttribute('role','status');
      label.append(message);
      open.addEventListener('click',()=>void openInBrowser(tab,'not-open-'+surface));
      row.append(label,open);list.append(row);
    }
    details.append(list);return details;
  }
  function openAllButton(notOpen) {
    const b = create('button', '', 'Open all'); b.type = 'button'; b.setAttribute('aria-label', 'Open all saved tabs that are not open');
    b.disabled = !notOpenTabs().some(t=>ManagerTreeUI.savedOpenAllowed(t.url));
    b.addEventListener('click', async () => {
      const eligible=notOpenTabs().filter(t=>ManagerTreeUI.savedOpenAllowed(t.url)).length;
      if (!eligible) return;
      if (await confirmTabs('Open', eligible, 'Open ' + eligible + ' saved tab(s) in Vivaldi one at a time? Each tab finishes loading before the next opens, in the background. You can stop at any time.'))
        await openAllPaced(eligible);
    });
    return b;
  }

  // ---- Open all, paced ---------------------------------------------------------------
  let openRun = null;
  const stopButton = () => {
    const b = create('button', '', 'Stop'); b.type = 'button'; b.disabled = Boolean(openRun?.stopping);
    b.setAttribute('aria-label', 'Stop opening saved tabs');
    b.addEventListener('click', () => { if (openRun) { openRun.stopping = true; renderNotices(); } });
    return b;
  };
  // After a run that finished, the bar stays at 100% for the Result box time (0 = until ×), then goes.
  let openLinger = null;
  function openProgressBar(run = openRun, finished = false) {
    const line = create('div', 'open-progress');
    line.dataset.openAll = finished ? 'finished' : 'running';
    line.setAttribute('role', 'progressbar');
    line.setAttribute('aria-label', 'Opening saved tabs');
    line.setAttribute('aria-valuemin', '0');
    line.setAttribute('aria-valuemax', String(run.total));
    line.setAttribute('aria-valuenow', String(run.done));
    const bar = create('div', 'bar'), fill = create('span');
    fill.style.width = (run.total ? Math.round(100 * run.done / run.total) : 0) + '%';
    bar.append(fill);
    const close = create('button', 'close', '×'); close.type = 'button';
    close.setAttribute('aria-label', 'Hide progress (tabs keep opening; see Settings › Status)');
    close.addEventListener('click', () => { if (finished) { clearTimeout(lingerTimer); openLinger = null; renderNotices(); } else if (openRun) { openRun.hidden = true; renderNotices(); } });
    line.append(bar, create('span', 'count', run.done + '/' + run.total), ...(finished ? [] : [stopButton()]), close);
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
        line.append(openAllButton(notOpen));
        box.append(line, notOpenList('status'));
      }
      box.append(create('p', 'muted', openAllLast));
      return;
    }
    box.append(create('p', '', openRun.stopping ? 'Stopping after this tab…' :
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
  async function openAllPaced(total) {
    if (openRun) return;
    clearTimeout(lingerTimer); openLinger = null;
    openRun = {done: 0, total, stopping: false};
    globalThis.ArboraDebug?.log('open-all-start', {total});
    renderNotices();
    let ended = 'finished';
    try {
      while (!openRun.stopping) {
        // Another command is running (command() would skip this one): wait for it instead of stopping.
        if (state.busy) { await new Promise(resolve => setTimeout(resolve, 150)); continue; }
        const result = await command({type: 'OPEN_NEXT_NOT_OPEN', confirmed: true}, {quiet: true});
        const r = result?.result;
        if (!r) { ended = 'failed'; break; }      // command() already showed the error
        if (!r.opened) break;                      // nothing left
        openRun.done++;
        openRun.total = Math.max(openRun.total, openRun.done + r.remaining);
        renderNotices();
        const load = await waitForLoad(r.nativeId);
        globalThis.ArboraDebug?.log('open-all-tab', {n: openRun.done, load, remaining: r.remaining});
        if (!r.remaining) break;
      }
      if (openRun.stopping) ended = 'stopped';
    } finally {
      const done = openRun.done, wasHidden = openRun.hidden;
      globalThis.ArboraDebug?.log('open-all-end', {ended, opened: done});
      openRun = null;
      // Finished normally: keep the bar at 100% for a moment (unless the user hid it). Stopped or failed: no bar.
      if (ended === 'finished' && done > 0 && !wasHidden) {
        openLinger = {done, total: done};
        if (autoCloseSecs > 0) lingerTimer = setTimeout(() => { openLinger = null; renderNotices(); }, autoCloseSecs * 1000);
      }
      renderNotices();
      // On a failure command() has already shown the reason; keep it on screen.
      const summary = ended === 'stopped' ? 'Stopped after opening ' + done + ' tab(s).' : ended === 'failed' ? 'Stopped after ' + done + ' tab(s): a tab could not be opened.' : 'Opened ' + done + ' saved tab(s), one at a time.';
      openAllLast = summary + ' (' + new Date().toLocaleTimeString() + ')';
      renderOpenAllStatus();
      if (ended !== 'failed') status(summary, 'auto');
    }
  }

  // ---- tree -------------------------------------------------------------------------
  // A Tree or folder icon: emoji text, or an image kept in the session's assets (PNG/WebP).
  // A Tree's colour tints its name, as on Windows (Sync YT4).
  function folderIcon(s, folder) {
    const color = folder.type === 'tree' && /^#[\da-f]{6}$/i.test(folder.color || '') ? folder.color : null;
    if (folder.type === 'folder' && !(folder.iconMode === 'custom' ? customFolderIcons :
      folder.iconMode ? folderFavicons : customFolderIcons)) return {icon: '📁', color};
    if (folder.icon?.type === 'unicode') return {icon: folder.icon.value, color};
    if (folder.icon?.type === 'asset') {
      const asset = (s.assets || []).find(a => a.id === folder.icon.assetId);
      if (asset && /^image\/(png|webp)$/.test(asset.mime)) return {icon: '📁', iconSrc: 'data:' + asset.mime + ';base64,' + asset.base64, color};
    }
    return {icon: '📁', color};
  }
  function folderNode(container, s, folder, depth, inherited, q) {
    const tabMatches = t => !q || tabLabel(t).toLowerCase().includes(q) || String(t.url || '').toLowerCase().includes(q);
    const matchesFolder = f => !q || f.name.toLowerCase().includes(q) ||
      folderTabs(s, f.id).some(tabMatches) || childFolders(s, f.id).some(matchesFolder);
    const wrapper = create('div', 'manager-folder');
    wrapper.dataset.folderType = folder.type;
    const key = 'folder:' + folder.id;
    const open = isExpanded(key) || Boolean(q);
    const includeAll = inherited || Boolean(q && folder.name.toLowerCase().includes(q));
    const toggle = () => { if (!q) setExpanded(key,!open); renderTree(); };
    const inside = descendants(s, folder.id);
    const r = row({title: folder.name, ...folderIcon(s, folder), depth, open, onToggle: q ? null : toggle,
      onActivate: q ? null : toggle, count: s.activeTabs.filter(t => inside.has(t.folderId)).length, cls: 'manager-folder-head', more: folderMenu(s, folder)});
    r.querySelector('.node-text').classList.add('manager-folder-name');
    if (folder.type !== 'folder') {
      const weight = folder.nameFontWeight ?? 'default';
      if (weight !== 'default' || typeof s.treeNameBoldDefault === 'boolean')
        r.querySelector('.node-text').style.fontWeight = weight === 'bold' || (weight === 'default' && s.treeNameBoldDefault) ? '700' : '400';
      r.addEventListener('contextmenu', event => { event.preventDefault(); r.querySelector('.more')?.click(); });
    }
    r.querySelector('.twist').classList.add('manager-folder-toggle');
    if (q) r.querySelector('.twist').disabled = true;
    wrapper.append(r);
    container.append(wrapper);
    if (!open) return;
    const tabs = folderTabs(s, folder.id).filter(t => includeAll || tabMatches(t));
    const children = childFolders(s, folder.id).filter(f => includeAll || matchesFolder(f));
    if (!tabs.length && !children.length) wrapper.append(create('p', 'hint', folder.id === s.inboxId ? INBOX_LABEL + ' is empty.' : q ? 'No matches here.' : 'Empty folder'));
    const rows = [...children, ...tabs];
    const order = state.data.syncedOrder?.[folder.id];
    const explicit = s.mixedOrder?.find(entry=>entry.folderId===folder.id);
    if (explicit) {
      const ranks = new Map(explicit.children.map((id,i)=>[id,i]));
      rows.sort((a,b)=>(ranks.get(a.id) ?? Infinity)-(ranks.get(b.id) ?? Infinity));
    } else if (Array.isArray(order)) {
      // Preserve the folder/tab slots from sync, respecting subsequent same-kind reorders.
      const slots = new Map(order.map((id, index) => [id, index]));
      const ranks = new Map();
      for (const group of [children, tabs]) {
        const known = group.filter(item => slots.has(item.id));
        const positions = known.map(item => slots.get(item.id)).sort((a,b) => a-b);
        known.forEach((item,i) => ranks.set(item.id, positions[i]));
      }
      rows.sort((a,b) => (ranks.get(a.id) ?? -1) - (ranks.get(b.id) ?? -1));
    }
    for (const item of rows) {
      if (item.type) folderNode(wrapper, s, item, depth + 1, includeAll, q);
      else wrapper.append(renderTab(item, depth + 1));
    }
  }
  function renderTree() {
    const container = $('managerTree');
    const scroll = container.scrollTop;
    container.replaceChildren();
    if (!state.data) return;
    const s = session();
    const fontDefault = $('treeNameBoldDefault');
    if (fontDefault) { fontDefault.disabled = !s; fontDefault.checked = s?.treeNameBoldDefault === true; }
    if (!s) {
      container.append(create('p', 'empty', STORE_TEXT[state.data.store?.status] || STORE_TEXT.unavailable));
      renderStacks(); updateSelectionBar();
      return;
    }
    const q = state.filter.toLowerCase();
    const linked = Object.values(state.data.links || {}).filter(link => link === 'linked' || link === 'linked-provisional').length;
    $('managerCounts').textContent = s.activeTabs.length + ' saved · ' + linked + ' open · ' + s.closedTabs.length + ' closed' +
      (state.data.pendingNativeTabs ? ' · ' + state.data.pendingNativeTabs + ' being added' : '');
    // Tabs wait out the post-restart settle time, then join Inbox; look again once it has passed.
    clearTimeout(state.settleTimer);
    if (state.data.pendingNativeTabs) state.settleTimer = setTimeout(() => void refresh(), 31000);
    // The Inbox always shows; Trees follow in their saved order (only matching ones while searching).
    const matches = f => !q || f.name.toLowerCase().includes(q) || childFolders(s, f.id).some(matches) ||
      folderTabs(s, f.id).some(t => tabLabel(t).toLowerCase().includes(q) || String(t.url || '').toLowerCase().includes(q));
    const mine = create('div', 'manager-folder'); mine.id = 'managerMyTrees';
    container.append(mine);
    if (sectionRow(mine, 'mine', 'My Trees', '▦', s.activeTabs.length, menu('Actions for My Trees', toolEntries))) {
      for (const folder of childFolders(s, null)) {
        if (folder.id === s.inboxId || matches(folder)) folderNode(mine, s, folder, 1, false, q);
      }
    }
    if (!options.compact && !q) { renderDuplicates(container, s); renderHibernated(container, s); }
    renderClosed(container, s, q);
    renderNotices();
    renderStacks();
    updateSelectionBar();
    container.scrollTop = scroll;
  }
  function toolEntries() {
    return [
      ['New Tree', createTree],
      [state.selectionMode ? 'Stop selecting tabs' : 'Select tabs', () => $('managerSelect').click()], null,
      ...(options.tools || []), ...(globalThis.ArboraDashboardShow ? [['Native stacks', () => globalThis.ArboraDashboardShow('stacks')], ['Settings and files', () => globalThis.ArboraDashboardShow('settings')]] : []),
      null, ['Expand All Folders', () => { for (const f of session()?.folders || []) setExpanded('folder:' + f.id,true); renderTree(); }],
      ['Collapse All Folders', () => { for (const f of session()?.folders || []) setExpanded('folder:' + f.id,false); renderTree(); }]
    ];
  }
  $('treeNameBoldDefault')?.addEventListener('change', async event => {
    await command({type: 'SET_TREE_NAME_FONT', boldDefault: event.target.checked});
    renderTree(); // Reset the control to durable state if the write failed.
  });
  $('managerTools')?.addEventListener('click', event => { event.stopPropagation(); showMenu(event.currentTarget, toolEntries()); });
  $('managerClearSearch')?.addEventListener('click', () => { $('managerSearch').value = ''; state.filter = ''; renderTree(); $('managerSearch').focus(); });
  try {
    // Local test builds carry "rev.N" in version_name (e.g. "0.8.4 rev.2"); show the version first so it isn't cut off on a phone.
    const manifest = chrome.runtime.getManifest?.();
    const version = manifest?.version_name || manifest?.version;
    if (version && $('managerVersion')) $('managerVersion').textContent = 'v' + version + ' · Tab and session manager';
    if (version) document.title = 'Arbora ' + version;
  } catch { /* optional */ }

  async function refresh({preserveSelection = false} = {}) {
    try {
      const data = await request('STATE');
      state.data = withInboxLabel(data);
      void timing(data).catch(() => {});
      if ($('scanStatus')) $('scanStatus').textContent = 'Live';
      // A new observation can follow a browser restart: never act on a stale selection.
      if (!preserveSelection) clearSelection();
      renderTree();
      options.onState?.(data);
      const s = data.session;
      const linked = Object.values(data.links || {}).filter(link => link === 'linked' || link === 'linked-provisional').length;
      const coverage = s ? data.queriedTabs + ' eligible browser tabs observed now; ' + s.activeTabs.length + ' tabs in the Tree; ' +
        linked + ' linked now; ' + s.closedTabs.length + ' closed. Coverage remains provisional.'
        : (STORE_TEXT[data.store?.status] || STORE_TEXT.unavailable);
      // Full dashboard: the coverage line lives in Settings › Status. The Quick Manager keeps it in its status line.
      if ($('managerCoverage')) { $('managerCoverage').textContent = coverage; if (!s) status(coverage); }
      else status(coverage);
      return true;
    } catch (error) {
      if ($('scanStatus')) $('scanStatus').textContent = 'Offline';
      status(error.message + ' The saved Tree was not modified.');
      return false;
    }
  }
  async function createTree() {
    const value = await promptName('Name for a new Tree');
    if (value) await command({type: 'CREATE_FOLDER', name: value, parentId: null});
  }
  async function createFolder() {
    const s = session();
    if (!s) return;
    const choices = s.folders.map(folder => ({id: folder.id, label: folderLabel(s, folder)}));
    const parentId = await ask({kind: 'parent', title: 'Choose where to create the folder', choices, acceptLabel: 'Next'});
    if (!parentId) return;
    const name = await promptName('Name for a new folder');
    if (name) await command({type: 'CREATE_FOLDER', parentId, name});
  }
  createButton.addEventListener('click', () => {
    const folderId = session()?.inboxId;
    showMenu(createButton, [
      ['New Tab', () => newTab({folderId}), !folderId],
      ['New Folder', createFolder, !folderId],
      ['New Tree', createTree, !folderId],
    ]);
  });
  $('managerSelect').addEventListener('click', () => {
    if (state.selectionMode) clearSelection(); else state.selectionMode = true;
    renderTree();
  });
  $('managerCancelSelection').addEventListener('click', () => { clearSelection(); renderTree(); });
  $('managerMoveSelected').addEventListener('click', async () => {
    const folderId = $('managerTargetFolder').value, tabIds = [...state.selected];
    if (folderId && tabIds.length) await command({type: 'MOVE_TABS', folderId, tabIds});
  });
  $('managerUnassignSelected').addEventListener('click', async () => {
    const tabIds = [...state.selected], inboxId = session()?.inboxId;
    if (tabIds.length && inboxId) await command({type: 'MOVE_TABS', folderId: inboxId, tabIds});
  });
  // AD3: close selected tabs using the shared confirmation preference.
  $('managerCloseSelected').addEventListener('click', async () => {
    const tabIds = [...state.selected];
    const links = tabIds.map(id => state.data?.links?.[id] || 'unlinked');
    globalThis.ArboraDebug?.log('close-selected-tapped', {count: tabIds.length, busy: state.busy, open: links.filter(l => l !== 'unlinked').length});
    if (!tabIds.length) return;
    const ok = await confirmTabs('Close', tabIds.length, 'Close ' + tabIds.length + ' tabs? Open ones close in Vivaldi, and every entry moves to Closed Tabs with its folder path.');
    globalThis.ArboraDebug?.log('close-selected-confirm', {count: tabIds.length, ok});
    if (!ok) return;
    const result = await command({type: 'CLOSE_TABS', tabIds, confirmed: true}, {quiet: true});
    globalThis.ArboraDebug?.log('close-selected-result', result?.result ? {closed: result.result.closed, failed: result.result.failed} : {noResult: true, status: $('managerStatus').textContent.slice(0, 200)});
    if (result?.result) status('Closed ' + result.result.closed + ' tab(s)' + (result.result.failed ? '; ' + result.result.failed + ' could not be closed.' : '.'), result.result.failed ? 'stay' : 'auto');
  });
  $('managerReload').addEventListener('click', refresh);
  $('managerSearch').addEventListener('input', event => { state.filter = event.target.value.trim(); renderTree(); });
  chrome.storage.onChanged?.addListener((changes, area) => {
    if (area !== 'local' || !(changes[SESSION_KEY] || changes.arboraAndroidSettingsV1)) return;
    // null = a change this page cannot attribute to its own commit (settings, or another surface).
    const rev = changes.arboraAndroidSettingsV1 ? null : (changes[SESSION_KEY]?.newValue?.session?.revision ?? null);
    if (state.busy) { state.pendingChanges.push(rev); return; }
    if (rev !== null && rev === state.echoRevision) { state.echoRevision = null; return; } // late echo of our own commit
    void refresh();
  });
  function setTapAction(value) {
    tapSelects = value === 'select';
    updateSelectionBar();
  }
  chrome.storage.local.get([faviconPref, customIconPref]).then(values => {
    folderFavicons = values[faviconPref] === true;
    customFolderIcons = values[customIconPref] === true;
    if (state.data) renderTree();
  }).catch(() => {});
  chrome.storage.onChanged?.addListener((changes, area) => {
    if (area !== 'local' || !(changes[faviconPref] || changes[customIconPref])) return;
    if (changes[faviconPref]) folderFavicons = changes[faviconPref].newValue === true;
    if (changes[customIconPref]) customFolderIcons = changes[customIconPref].newValue === true;
    if (state.data) renderTree();
  });
  function setClosedShown(value) {
    closedShown=value;
    if (state.data) renderTree();
  }
  chrome.storage.local.get(CLOSED_SHOWN_KEY).then(values=>setClosedShown(values[CLOSED_SHOWN_KEY])).catch(()=>{});
  chrome.storage.onChanged?.addListener((changes,area)=>{
    if (area==='local' && changes[CLOSED_SHOWN_KEY]) setClosedShown(changes[CLOSED_SHOWN_KEY].newValue);
  });
  chrome.storage.local.get(TAP_ACTION_KEY).then(values => setTapAction(values[TAP_ACTION_KEY])).catch(() => {});
  chrome.storage.onChanged?.addListener((changes, area) => {
    if (area === 'local' && changes[TAP_ACTION_KEY]) setTapAction(changes[TAP_ACTION_KEY].newValue);
  });
  chrome.tabs?.onActivated?.addListener(() => { void refresh({preserveSelection: true}); });
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) void refresh({preserveSelection: true});
  });
  void refresh();
  return {refresh, request, status, confirm: confirmAction, get data() { return state.data; }};
};
})();

