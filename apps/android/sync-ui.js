/* Arbora for Android sync UI, in two places:
 *  - Settings › Sync: picks the sync folder (the picker needs a tap in this page), shows the connection,
 *    the phone name, what this phone syncs (native stacks or my trees) and Disconnect.
 *  - Synced tabs: other devices' tabs, read-only, laid out like the Trees: device › window (only when it
 *    has more than one) › Trees › folders › tabs. What is open is remembered. Opening a tab here changes
 *    nothing on the other device.
 * Text from other devices is only ever set with textContent. */
'use strict';
(() => {
  const CHANNEL = 'ArboraSyncV1';
  const $ = id => document.getElementById(id);
  const panel = $('syncPanel');
  const setup = $('syncSetup');
  if (!panel || !setup || typeof chrome === 'undefined' || !chrome.runtime) return;
  const COLLAPSED_KEY = 'arboraAndroidSyncedExpandedV1';
  const COLLAPSED_MAX = 2000;
  let collapsed = null; // Set of explicitly expanded keys; no preference means collapsed
  let lastView = null;
  const Location = globalThis.ArboraSyncLocation;
  const UI = globalThis.ArboraUI;
  // Vivaldi closes the pop-up when it shows its Allow message or the folder picker, and then doesn't keep the answer.
  // So the pop-up opens a small page that asks (access.html), and only from Fix or Choose folder, never another tap.
  const popup = Boolean(globalThis.ArboraPopup?.popup);
  // Vivaldi takes folder access away about 5 s after the last Arbora tab closes, and the pop-up isn't a tab. So the
  // small page stays open, first in the tab bar, for as long as sync is connected.
  const accessBase = chrome.runtime.getURL?.('access.html');
  const isAccessPage = tab => String(tab.url || tab.pendingUrl || '').startsWith(accessBase);
  // Vivaldi ignores the place and puts the tab last (phone log 2026-12-17), so a new page also moves itself (&new=1).
  async function createAccessPage(address, active) {
    const url = address + '&new=1';
    let tab;
    try { tab = await chrome.tabs.create({url, active, index: 0}); }
    catch (failure) {
      globalThis.ArboraDebug?.log('access-page-first-place-failed', {error: failure});
      tab = await chrome.tabs.create({url, active});
    }
    globalThis.ArboraDebug?.log('access-page-created', {active, index: tab?.index ?? null});
  }
  // Full has access now: open the small page in the background, so closing Full doesn't lose it.
  let keeping = null;
  const keepAccessPage = () => keeping ??= (async () => {
    try {
      if (!(await chrome.tabs.query({})).some(isAccessPage)) await createAccessPage(accessBase + '?do=keep', false);
    } catch (failure) { globalThis.ArboraDebug?.log('access-page-keep-failed', {error: failure}); }
    keeping = null;
  })();
  async function closeAccessPage() {
    try { for (const tab of (await chrome.tabs.query({})).filter(isAccessPage)) await chrome.tabs.remove(tab.id); }
    catch (failure) { globalThis.ArboraDebug?.log('access-page-close-failed', {error: failure}); }
  }
  async function openAccessPage(what) {
    globalThis.ArboraDebug?.log('access-page-open', {what});
    try {
      const open = (await chrome.tabs.query({})).find(isAccessPage);
      const [active] = await chrome.tabs.query({active: true, currentWindow: true});
      const url = accessBase + '?do=' + what + (active && !isAccessPage(active) ? '&back=' + active.id : '');
      if (open) await chrome.tabs.update(open.id, {url, active: true});
      else await createAccessPage(url, true);
      window.close();
    } catch (failure) {
      globalThis.ArboraDebug?.log('access-page-open-failed', {error: failure});
      const text = 'Arbora couldn’t open the page that asks for the folder. Tap Full and try there.';
      error(text);
      const message = $('syncLostNotice')?.querySelector('span');
      if (message) message.textContent = text;
    }
  }
  let started = false;
  let pending = null; // {id, needs}: a folder was chosen and Arbora needs a passphrase
  let poll;
  let busy = false;
  let pagePermissionSeen = null; // the folder permission the page last saw (debug watcher and re-ask)
  let lossPending = false, lossEpoch = 0, lossTime = 0, recoveredThrough = 0, lastLoss = null, lastStatusView = null;

  const send = (action, extra = {}) => new Promise((resolve, reject) => {
    try {
      chrome.runtime.sendMessage({channel: CHANNEL, action, ...extra}, response => {
        const failure = chrome.runtime.lastError;
        if (failure) {
          // Keep the browser's own reason (no receiver, port closed, ...) so a failure can be diagnosed.
          const reason = String(failure.message || '').trim();
          globalThis.ArboraDebug?.log('sync-no-reply', {action, type: extra.type, reason});
          const error = new Error('Sync is not ready. Try again in a moment.');
          error.notReady = true;
          return reject(error);
        }
        if (!response?.ok) return reject(new Error(UI.userMessage(response?.error, 'Sync failed. Try again.')));
        resolve(response.value);
      });
    } catch (error) { reject(new Error(UI.userMessage(error, 'Sync failed. Try again.'))); }
  });

  // A stopped or restarting worker may miss the first message: wake it with STATUS and try once more.
  async function sendAwake(action, extra) {
    try { return await send(action, extra); }
    catch (error) {
      if (!error.notReady) throw error;
      globalThis.ArboraDebug?.log('sync-retry-after-wake', {action, type: extra?.type});
      try { await send('STATUS'); } catch (_) { /* the retry below reports the real reason */ }
      return send(action, extra);
    }
  }

  const show = (id, visible) => $(id).classList.toggle('hidden', !visible);
  function text(id, value) { $(id).textContent = value || ''; }
  function error(message) { text('syncError', message && UI.userMessage(message, 'Sync failed. Try again.')); show('syncError', Boolean(message)); }

  const ago = iso => {
    const ms = Date.now() - Date.parse(iso);
    if (!Number.isFinite(ms)) return 'at an unknown time';
    const some = (n, unit) => n + ' ' + unit + (n === 1 ? '' : 's') + ' ago';
    const minutes = Math.max(0, Math.round(ms / 60000));
    if (minutes < 1) return 'just now';
    if (minutes < 60) return some(minutes, 'minute');
    const hours = Math.round(minutes / 60);
    if (hours < 24) return some(hours, 'hour');
    return hours < 48 ? 'yesterday' : some(Math.round(hours / 24), 'day');
  };

  /** Opens a tab, folder, Tree, window or device with its structure (see open-parts.js). */
  const openHere = ({title, count, kind, selection}) => globalThis.ArboraTree.openFrom({title, count, asksPlace: kind === 'folder', back: 'sync', stay: kind === 'tab',
    apply: async folderId => {
      const iconPngs = kind === 'tab' ? {} : await iconPngsFor(selection);
      await sendAwake('STATUS'); // wakes the worker; the open itself is sent only once, so nothing is added twice
      return send('RESTORE', {...selection, type: 'open', folderId, iconPngs});
    }});

  const element = (tag, className, content) => {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (content !== undefined) node.textContent = content;
    return node;
  };

  function tabUrls(children) {
    const urls = [];
    for (const child of children || []) {
      if (child.kind === 'tab') urls.push(child.url);
      else urls.push(...tabUrls(child.children));
    }
    return urls;
  }

  // ---- Synced tabs tree (same row layout as My Trees) -----------------------------------
  async function loadCollapsed() {
    if (collapsed) return;
    try {
      const stored = (await chrome.storage.local.get(COLLAPSED_KEY))[COLLAPSED_KEY];
      collapsed = new Set(Array.isArray(stored) ? stored.filter(key => typeof key === 'string') : []);
    } catch { collapsed = new Set(); }
  }
  function saveCollapsed() {
    const keys = [...collapsed].slice(-COLLAPSED_MAX);
    collapsed = new Set(keys);
    try { void chrome.storage.local.set({[COLLAPSED_KEY]: keys}); } catch { /* kept for this page only */ }
  }
  // Search expands the visible path without touching the saved keys, just like My Trees.
  let find = '';
  const isOpen = key => Boolean(find) || collapsed?.has(key) === true;
  function toggle(key) {
    if (find) return;
    if (collapsed.has(key)) collapsed.delete(key); else collapsed.add(key);
    saveCollapsed();
    if (lastView) renderDevices(lastView);
  }

  let restoring = false;
  const notify = message => { text('restoreStatus', message && UI.userMessage(message, 'Restore failed. Try again.')); show('restoreNotice', Boolean(message)); };
  function reportRestore(result) {
    $('restoreRetry').hidden = !result.remaining;
    const parts = [];
    if (result.saved) parts.push('Restored to your Trees.');
    if (result.skipped) parts.push(result.skipped + (result.skipped === 1 ? ' page was' : ' pages were') + ' already there and ' + (result.skipped === 1 ? 'was' : 'were') + ' skipped.');
    if (result.openFailed) parts.push('The selected page could not be shown. Find it in your Trees.');
    if (result.review) parts.push('Vivaldi restarted. Review up to ' + result.review + ' previously unclosed tab(s) in its tab switcher.');
    if (result.remaining) parts.push(result.remaining + (result.remaining === 1 ? ' old tab still needs' : ' old tabs still need') + ' closing.');
    if (result.openFailed || result.review || result.remaining) {
      notify(parts.join(' ')); // Keep the warning and Retry together.
      return;
    }
    notify('');
    if (parts.length) globalThis.ArboraTree.status(parts.join(' '), 'auto', 'remote-restore');
    else globalThis.ArboraDebug?.log('old-tabs-closed');
  }

  async function restore(selection, label, mode) {
    if (restoring) return;
    if (globalThis.ArboraTree?.opening) { notify('Arbora is still opening tabs. Wait until it finishes, or tap Stop in Settings › Status.'); return; }
    restoring = true;
    $('restoreRetry').hidden = true;
    let preview = null;
    try {
      notify('Checking the saved Trees and the tabs open on this phone…');
      const request = {...selection, mode, iconPngs: await iconPngsFor(selection)};
      globalThis.ArboraDebug?.log('restore-dialog-preview', {mode});
      preview = await sendAwake('RESTORE', {...request, type:'preview'});
      globalThis.ArboraDebug?.log('restore-dialog-preview-ok', {tabs:preview.count, closing:preview.closing});
      // Replacing closes tabs and changes every Tree, so it always asks.
      const agreed = mode === 'replace'
        ? await UI.confirm({title: 'Replace all my tabs?', accept: 'Replace', icon: 'refresh', danger: true,
          text: 'This closes the ' + (preview.closing === 1 ? '1 tab' : preview.closing + ' tabs') + ' open on this phone and replaces your Trees with “' + label + '”. Arbora saves your session first.'})
        : !await ManagerTreeUI.needsTabConfirmation(preview.count) ||
          await UI.confirm({title: 'Add ' + preview.count + (preview.count === 1 ? ' tab?' : ' tabs?'), accept: 'Add', icon: 'plus', text: 'From “' + label + '”. They open when you tap them.'});
      if (!agreed) { notify(''); return; }
      notify('Restoring…');
      globalThis.ArboraDebug?.log('restore-dialog-apply', {mode});
      // No automatic retry here: the first apply may have run even though its reply was lost, and a
      // retry would then fail its token check and show an error after a restore that worked.
      const applied = await send('RESTORE', {...request, type:'apply', token:preview.token}).catch(failure => {
        if (!failure.notReady) throw failure;
        throw new Error('Arbora didn’t hear back from the restore, so it may have finished. Check your Trees before restoring again.');
      });
      globalThis.ArboraDebug?.log('restore-dialog-apply-ok', applied);
      reportRestore(applied);
    } catch (error) {
      globalThis.ArboraDebug?.log('restore-failed', {mode, step: preview ? 'apply' : 'preview', error});
      notify(String(error.message || 'Restore failed. Try again.').replace(/^Manager: /, ''));
    } finally { restoring = false; }
  }
  // 17: each choice says what it does. Add keeps the tabs that are open; Replace closes them (it was Restore,
  // whose "Add" skipped pages already open: 15). A folder only adds, after asking where.
  const nodeMenu = (title, urls, kind, selection) => () => UI.sheet({title, columns: 2, items: kind === 'folder'
    ? [{label: 'Add to a Tree…', icon: 'go', note: 'Asks where to put it.', run: () => void openHere({title, count: urls.length, kind, selection})}]
    : [{label: 'Add to my Trees', icon: 'plus', note: 'Your tabs stay open. Pages already open move into it.', run: () => void openHere({title, count: urls.length, kind, selection})},
      {label: 'Replace all my tabs', icon: 'refresh', danger: true, note: 'Closes every tab on this phone and opens this instead.', run: () => void restore(selection, title, 'replace')}]});

  const folderIconSettings = {};
  const folderIconKeys = ['arboraCustomFolderIcons', 'arboraFolderFavicons'];
  chrome.storage.local.get(folderIconKeys).then(values => Object.assign(folderIconSettings, values)).catch(() => {});
  chrome.storage.onChanged?.addListener((changes, area) => {
    if (area !== 'local') return;
    for (const key of folderIconKeys) if (changes[key]) folderIconSettings[key] = changes[key].newValue;
  });

  // A synced Tree's icon (Sync YT4): emoji as text, an image as a data: URL. Otherwise the folder icon.
  function treeIcon(selection, node) {
    const key = node.iconMode === 'custom' ? 'arboraCustomFolderIcons' : 'arboraFolderFavicons';
    const enabled = node.kind === 'tree' || (node.kind === 'folder' && folderIconSettings[key]);
    const entry = enabled && node.iconId
      ? lastView?.devices?.find(device => device.filename === selection.filename)?.icons?.[node.iconId] : null;
    const style = {symbol: node.kind === 'tree' ? 'tree' : 'folder', italic: false};
    style.color = node.kind === 'tree' && /^#[\da-f]{6}$/i.test(node.color || '') ? node.color : null;
    const device = lastView?.devices?.find(d => d.filename === selection.filename);
    if (node.kind === 'tree') style.italic = (node.nameFontStyle ?? 'default') === 'default' ? device?.treeNameItalicDefault === true : node.nameFontStyle === 'italic';
    const weight = node.nameFontWeight ?? 'default';
    style.bold = node.kind === 'tree' ? weight === 'bold' || (weight === 'default' && device?.treeNameBoldDefault === true) : null;
    if (entry?.emoji) style.emoji = entry.emoji;
    if (entry?.mime && entry.data) style.images = ['data:' + entry.mime + ';base64,' + entry.data];
    return style;
  }

  function findNode(list, id) {
    for (const node of list || []) { const found = node.id === id ? node : findNode(node.children, id); if (found) return found; }
    return null;
  }
  // Restore: image icons become small PNGs here (the worker can't draw SVG), so Android can keep them.
  async function iconPngsFor(selection) {
    const device = lastView?.devices?.find(d => d.filename === selection.filename);
    const result = {};
    if (!device?.icons) return result;
    const wanted = new Set();
    const collect = node => {
      if (node.iconId && device.icons[node.iconId]?.data) wanted.add(node.iconId);
      for (const child of node.children || []) collect(child);
    };
    for (const window of device.windows || []) {
      if (selection.windowId != null && window.id !== selection.windowId) continue;
      for (const tree of window.trees || []) {
        if (selection.treeId != null && tree.id !== selection.treeId) continue;
        const part = selection.nodeId != null ? findNode([tree], selection.nodeId) : tree;
        if (part) collect(part);
      }
    }
    for (const iconId of wanted) {
      const {mime, data} = device.icons[iconId];
      try {
        const image = new Image();
        image.src = 'data:' + mime + ';base64,' + data;
        await image.decode();
        for (const size of [64, 48, 32, 24]) {
          const canvas = document.createElement('canvas');
          canvas.width = canvas.height = size;
          const scale = Math.min(size / (image.naturalWidth || size), size / (image.naturalHeight || size));
          const w = (image.naturalWidth || size) * scale, h = (image.naturalHeight || size) * scale;
          canvas.getContext('2d').drawImage(image, (size - w) / 2, (size - h) / 2, w, h);
          const png = canvas.toDataURL('image/png').split(',')[1];
          if (png.length * 3 / 4 <= 32768) { result[iconId] = png; break; }
        }
      } catch (error) {
        globalThis.ArboraDebug?.log('restore-icon-convert-failed', {iconId, mime, error});
      }
    }
    globalThis.ArboraDebug?.log('restore-icons-converted', {wanted: wanted.size, converted: Object.keys(result).length});
    return result;
  }

  // Tabs follow Settings › Behavior › Single tap: a tap opens the tab, or selects it and the next tap opens it.
  const TAP_KEY = 'arboraAndroidSingleTapAction';
  let tapSelects = false, picked = null;
  chrome.storage.local.get(TAP_KEY).then(values => { tapSelects = values[TAP_KEY] === 'select'; }).catch(() => {});
  chrome.storage.onChanged?.addListener((changes, area) => {
    if (area === 'local' && changes[TAP_KEY]) { tapSelects = changes[TAP_KEY].newValue === 'select'; picked = null; }
  });
  const redraw = () => { if (lastView) renderDevices(lastView); };
  const line = (value, depth = 0) => { const p = element('p', 'hint', value); p.style.setProperty('--depth', String(depth)); return p; };

  const nodeName = node => node.kind === 'tree' && node.isDefault ? 'Dynamic' : (node.name || 'Untitled');
  const matches = value => Boolean(value && value.toLowerCase().includes(find));

  // Keep original nodes for counts, menus and restore. A matching container includes its whole subtree.
  function searchPaths(windows, deviceTitle) {
    if (!find) return null;
    const visible = new Set();
    function visit(node, inherited) {
      const hit = inherited || (node.kind === 'tab'
        ? [node.customName, node.title, node.url].some(matches) : matches(nodeName(node)));
      for (const child of node.children || []) visit(child, hit);
      if (hit || node.children?.some(child => visible.has(child))) visible.add(node);
    }
    windows.forEach((win, index) => {
      const hit = matches(deviceTitle) || (windows.length > 1 && matches(win.name || `Window ${index + 1}`));
      for (const tree of win.trees || []) visit(tree, hit);
      if (hit || win.trees?.some(tree => visible.has(tree))) visible.add(win);
    });
    return visible;
  }

  function renderNodes(children, container, depth, prefix, selection, tabFavicons, paths) {
    for (const child of children || []) {
      if (paths && !paths.has(child)) continue;
      const key = prefix + child.id;
      if (child.kind === 'tab') {
        const title = child.customName || child.title || child.url || 'Untitled';
        const icon = tabFavicons?.[child.faviconId];
        const open = () => void openHere({title, count: 1, kind: 'tab', selection: {...selection, nodeId: child.id}});
        const note = find && !matches(title) ? [child.title, child.url].find(matches)?.slice(0, 300) : '';
        const r = UI.row({title, depth, find, note, images: [icon ? 'data:image/png;base64,' + icon : null, UI.faviconUrl(child.url)], label: title.slice(0, 80),
          cls: 'tab' + (picked === key ? ' picked' : ''), menuLabel: 'Actions for tab ' + title.slice(0, 60),
          menu: () => UI.sheet({title, columns: 2, items: [{label: 'Open in Dynamic', icon: 'go', run: open}, {label: 'Copy URL', icon: 'copy', disabled: !child.url, run: () => {
            void UI.copyUrl(child.url);
          }}]}),
          onTap: () => {
            if (tapSelects && picked !== key) { picked = key; redraw(); return; }
            if (picked) { picked = null; redraw(); }
            open();
          }});
        r.title = child.url ? child.url.slice(0, 200) : '';
        container.append(r);
      } else if (child.kind === 'folder' || child.kind === 'tree') {
        const open = isOpen(key), isTree = child.kind === 'tree';
        const name = nodeName(child);
        const urls = tabUrls(child.children);
        container.append(UI.row({title: name, find, ...treeIcon(selection, child), depth, open, count: urls.length, cls: 'holder',
          onTap: () => toggle(key), menu: nodeMenu(name, urls, child.kind, {...selection, nodeId:child.id, ...(isTree && {treeId:child.id})})}));
        if (!open) continue;
        if (!child.children?.length) container.append(line('Empty', depth + 1));
        renderNodes(child.children, container, depth + 1, prefix, selection, tabFavicons, paths);
      }
    }
  }

  function renderDevices(view) {
    lastView = view;
    const root = $('syncDevices');
    const scroll = root.scrollTop;
    root.replaceChildren();
    $('syncedSearchBar').parentElement.classList.toggle('hidden', !view.connected);
    $('syncedRefresh').classList.toggle('hidden', !view.connected);
    text('syncedStatus', view.connected && view.lastCheck ? 'Last check ' + ago(new Date(view.lastCheck).toISOString()) : '');
    if (!view.connected) {
      const box = element('div', 'not-connected'), go = element('button', 'wide-button', 'Open Sync settings');
      go.type = 'button';
      go.addEventListener('click', () => globalThis.ArboraSettingsTab?.('sync'));
      box.append(element('p', '', 'Connect a sync folder to see tabs from your other devices.'), go);
      root.append(box);
      return;
    }
    if (!view.devices?.length) { root.append(line('No other devices yet.')); return; }
    for (const device of view.devices) {
      const title = (device.name || 'Another device') + (device.disambiguator ? ` (${device.disambiguator.slice(0, 8)})` : '');
      if (device.reason || device.passphraseNeeded) {
        root.append(UI.row({title, symbol: 'warn', cls: 'device', note: device.reason || 'Enter the passphrase to read this device.'}));
        continue;
      }
      const key = 'd:' + device.filename, open = isOpen(key);
      const windows = (device.windows || []).slice().sort((a, b) => a.order - b.order);
      const paths = searchPaths(windows, title);
      if (paths && !paths.size) continue;
      const urls = windows.flatMap(window => (window.trees || []).flatMap(tree => tabUrls(tree.children)));
      const platform = {android: 'Android', windows: 'Windows'}[device.platform] || 'Device';
      root.append(UI.row({title, find, note: `${platform} · updated ${ago(device.updated)}`, symbol: device.platform === 'android' ? 'phone' : 'screen', cls: 'device',
        open, count: urls.length, onTap: () => toggle(key), menu: nodeMenu(title, urls, 'device', {filename:device.filename})}));
      if (!open) continue;
      if (!windows.length) root.append(line('No open tabs.', 1));
      windows.forEach((window, index) => {
        if (paths && !paths.has(window)) return;
        const prefix = device.filename + '|', selection = {filename:device.filename, windowId:window.id};
        if (windows.length === 1) { renderNodes(window.trees, root, 1, prefix, selection, device.tabFavicons, paths); return; }
        const windowKey = prefix + 'w:' + window.id, windowOpen = isOpen(windowKey);
        const windowUrls = (window.trees || []).flatMap(tree => tabUrls(tree.children));
        const name = window.name || `Window ${index + 1}`;
        root.append(UI.row({title: name, find, symbol: 'window', depth: 1, open: windowOpen, count: windowUrls.length,
          onTap: () => toggle(windowKey), menu: nodeMenu(name, windowUrls, 'window', selection)}));
        if (windowOpen) renderNodes(window.trees, root, 2, prefix, selection, device.tabFavicons, paths);
      });
    }
    if (find && !root.querySelector('.device')) root.append(line('No matches'));
    root.scrollTop = scroll;
  }

  function renderSource(view) {
    $('syncSource').value = view.source === 'trees' ? 'trees' : 'stacks';
  }

  async function setSource(source) {
    text('syncSourceStatus', 'Saving…');
    try {
      const view = await send('SET_SOURCE', {source});
      error('');
      text('syncSourceStatus', !lastView?.connected ? 'Saved. It applies once this phone is connected.'
        : source === 'trees' ? 'Other devices now see your Arbora Trees (after their next check).'
        : 'Other devices now see your open tabs grouped by native stacks (after their next check).');
      if (view) renderSource(view);
      await refresh();
    } catch (failure) {
      text('syncSourceStatus', '');
      error(failure.message);
      await refresh();
    }
  }

  // AE: when the worker can't reach the folder, the main page says so, with Fix (choose the folder
  // again; the tap opens the picker) and × (hidden until access is lost again after a good check).
  const LOST_KEY = 'arboraAndroidSyncLostDismissedV1';
  const lostKey = view => String(view?.lastCheck ?? '') + '|' + String(view?.filename ?? '');
  function updateLost(view) {
    const box = $('syncLostNotice');
    if (!box || !view) return;
    let dismissed = null;
    try { dismissed = localStorage.getItem(LOST_KEY); } catch (_) { /* none */ }
    lastStatusView = view;
    if (!view.connected) { lossPending = false; lastLoss = null; cachedDirectory = null; pagePermissionSeen = null; }
    const lost = Boolean(view.connected && (view.unavailable || lossPending));
    const key = lastLoss ? 'loss:' + lastLoss.time : lostKey(view);
    const showIt = lost && dismissed !== key;
    if (lost !== Boolean(box.dataset.lost === 'true')) globalThis.ArboraDebug?.log(lost ? 'sync-lost-shown' : 'sync-lost-cleared', {dismissed: lost && !showIt});
    box.dataset.lost = String(lost);
    show('syncLive', Boolean(view.connected && !lost));
    if (!lost) { resetFix(); if (regrantState === 'refused') regrantState = 'idle'; }
    box.dataset.key = key;
    box.classList.toggle('hidden', !showIt);
  }
  // Fix first asks for the stored folder again (no picker). If Vivaldi refuses, or the worker still can't
  // reach it, the button becomes Choose folder and the next tap opens the picker.
  const LOST_TEXT = 'Arbora lost access to the sync folder, so syncing is paused.';
  let fixNeedsPicker = false;
  function resetFix() {
    if (!fixNeedsPicker) return;
    fixNeedsPicker = false;
    const button = $('syncLostFix');
    if (button) button.textContent = 'Fix';
    const message = $('syncLostNotice')?.querySelector('span');
    if (message) message.textContent = LOST_TEXT;
  }
  function fixWithPicker(reason) {
    fixNeedsPicker = true;
    globalThis.ArboraDebug?.log('sync-lost-fix-needs-picker', {reason});
    const button = $('syncLostFix');
    if (button) button.textContent = 'Choose folder';
    const message = $('syncLostNotice')?.querySelector('span');
    if (message) message.textContent = 'Vivaldi didn’t give the folder back. Tap Choose folder and pick the same sync folder.';
  }
  async function checkLost() {
    try { updateLost(await send('STATUS')); } catch (_) { /* the worker is starting; next time */ }
  }

  let filesVersion = 0;
  const modified = file => file.modified == null ? 'Date unavailable' : new Date(file.modified).toLocaleString();
  async function refreshFiles() {
    const version = ++filesVersion;
    const list = $('syncFileList'), remove = $('syncFilesDelete');
    const status = message => text('syncFilesStatus', message);
    const selected = new Set();
    list.replaceChildren();
    remove.disabled = true;
    remove.onclick = null;
    remove.textContent = 'Delete selected';
    if (!$('syncFiles').open) return;
    if (accessLost()) { status('Restore folder access with Fix, then refresh.'); return; }
    status('Reading sync files…');
    try {
      const result = await send('LIST_FILES');
      if (version !== filesVersion) return;
      if (!result?.files?.length) { status('No sync files found.'); return; }
      status('');
      const {connectionId, files} = result;
      async function confirmDelete(items) {
        const labels = items.map(f => [f.name || f.reason, f.filename, modified(f)].join(' · '));
        const ok = await UI.confirm({title: items.length === 1 ? 'Delete sync file?' : 'Delete ' + items.length + ' sync files?',
          text: labels.join('\n') + '\n\nSynced tabs disappear from other devices. Local tabs and saved sessions stay intact. Connected devices may recreate their files.',
          accept:'Delete', icon:'trash', danger:true});
        if (!ok) return;
        let failure;
        try {
          await send('DELETE_FILES', {connectionId, files:items.map(({filename, revision, digest}) => ({filename, revision, digest}))});
        } catch (error) { failure = error.message; }
        await refreshFiles();
        if (failure) status(failure);
        void refresh();
      }
      remove.onclick = () => void confirmDelete([...selected]);
      for (const file of files) {
        const row = element('div', 'row');
        const label = element('label', 'grow', file.own ? lastView.device.deviceName + ' · This device' : file.name || 'Unknown device');
        label.append(element('small', '', file.filename));
        const relative = file.modified == null ? '' : ' · ' + ago(new Date(file.modified).toISOString());
        label.append(element('small', '', modified(file) + relative));
        if (file.reason) label.append(element('small', 'warn', file.reason));
        if (!file.own && file.revision && file.digest) {
          const check = element('input');
          check.type = 'checkbox';
          check.id = 'sync-select-' + file.filename;
          label.htmlFor = check.id;
          check.addEventListener('change', () => {
            if (check.checked) selected.add(file); else selected.delete(file);
            remove.disabled = !selected.size;
            remove.textContent = selected.size ? 'Delete selected (' + selected.size + ')' : 'Delete selected';
          });
          const del = UI.iconButton('trash', 'Delete ' + file.filename, 'icon-button danger');
          del.addEventListener('click', () => void confirmDelete([file]));
          row.append(check, label, del);
        } else row.append(label);
        list.append(row);
      }
    } catch (error) { if (version === filesVersion) status(UI.userMessage(error)); }
  }

  function renderStatus(view) {
    updateLost(view);
    renderSource(view);
    const {connected} = view;
    show('syncConnect', !connected && !pending);
    show('syncPassphraseForm', Boolean(pending) || Boolean(connected && view.reset));
    show('syncConnected', connected);
    if (!connected) $('syncFiles').open = false;
    show('syncActions', connected);
    show('syncLive', Boolean(connected && !view.unavailable));
    if (!connected) text('syncDetails', '');
    show('syncReconnect', Boolean(connected && view.unavailable));
    text('syncName', view.device.deviceName);
    if (!Location?.supported()) {
      text('syncWarning', Location?.noFolderSupport);
      show('syncWarning', true);
      $('syncChoose').disabled = true;
    } else show('syncWarning', false);
    if (!connected) text('syncState', pending ? 'Enter the passphrase for this sync folder.' : 'Not connected');
    else {
      const parts = [];
      if (view.lastUpload) parts.push('Last upload ' + ago(new Date(view.lastUpload).toISOString()) + '.');
      if (view.lastCheck) parts.push('Last check ' + ago(new Date(view.lastCheck).toISOString()) + '.');
      if (view.lastRead?.tabs !== undefined) parts.push(view.lastRead.source === 'trees'
        ? `Read ${view.lastRead.tabs} tabs from your Trees.` : `Read ${view.lastRead.tabs} tabs.`);
      text('syncState', parts.join(' '));
      const warnings = [];
      if (view.unavailable) warnings.push('The sync folder isn’t reachable. Tap Choose sync folder again and pick the same folder.');
      if (view.failure) warnings.push(!view.unavailable && view.failure.reason === Location.folderUnavailable
        ? 'Folder access restored. Previous upload failed and is waiting to retry.' : 'Last sync problem: ' + UI.userMessage(view.failure.reason, 'Sync failed. Try again.'));
      if (view.lastRead?.incomplete) warnings.push('The tab list may be incomplete; it was uploaded anyway.');
      if (view.notice) warnings.push(view.notice);
      text('syncDetails', warnings.join(' '));
      if (view.reset) {
        pending = null;
        configurePassphrase('reset', view.reset);
      }
    }
  }

  function configurePassphrase(mode, message) {
    UI.maskPassphrases?.();
    const create = mode === 'setup';
    text('syncPassphraseText', message || (create ? 'Create a passphrase for your sync files.' : 'Enter your Arbora passphrase.'));
    show('syncRepeatLabel', create);
    text('syncPassphraseNote', create ? 'If you forget it, nobody can recover your synced files. Use a password manager to keep it.' : '');
    $('syncPassphrase').value = '';
    $('syncRepeat').value = '';
    show('syncPassphraseForm', true);
    show('syncConnect', false);
    $('syncPassphraseForm').dataset.mode = mode;
  }

  // Debug (AE): what the dashboard itself sees for the folder, next to the worker's own check.
  async function logPagePermission() {
    try {
      const connection = await globalThis.ArboraSyncStore.indexedDbStore().connection();
      if (!connection) return;
      globalThis.ArboraDebug?.log('folder-permission-page', {permission: await Location.pagePermission(connection.location?.directory),
        visibility: document.visibilityState});
    } catch (error) { globalThis.ArboraDebug?.log('folder-permission-page-failed', {error}); }
  }

  // AF: give the stored folder access back without the picker. requestPermission needs a tap, so this runs
  // from a tap: Fix, Refresh now, or any tap in Arbora while access is lost. Vivaldi may show a short
  // Allow prompt or grant it at once. Afterwards the worker reports what it sees (PROBE).
  const syncStore = () => globalThis.ArboraSyncStore.indexedDbStore();
  let cachedDirectory = null;
  async function storedDirectory() {
    try { cachedDirectory = (await syncStore().connection())?.location?.directory ?? null; } catch (_) { /* keep the last one */ }
    return cachedDirectory;
  }
  async function pageFolderPermission() {
    const directory = await storedDirectory();
    return directory ? Location.pagePermission(directory) : 'not-connected';
  }
  let regrantState = 'idle'; // idle | asking | refused (no automatic asking until Fix or Refresh now is tapped)
  async function regrant(trigger) {
    if (regrantState === 'asking') { globalThis.ArboraDebug?.log('folder-regrant-skipped', {trigger, reason: 'already asking'}); return {ok: false}; }
    regrantState = 'asking';
    // Use the handle already in memory when there is one, so the request runs while the tap still counts.
    const directory = cachedDirectory ?? await storedDirectory();
    globalThis.ArboraDebug?.log('folder-regrant-start', {trigger, handle: Boolean(directory), visibility: document.visibilityState,
      userActivation: navigator.userActivation?.isActive ?? null, detectedBy: lastLoss?.operation ?? null, detectedIn: lastLoss?.context ?? null});
    // The page can report granted while the worker (or a real file operation) lost access.
    // In that case explicitly ask for the same handle again, then verify the worker.
    const result = await Location.regrant(directory, {knownLoss: accessLost()});
    globalThis.ArboraDebug?.log('folder-regrant-result', {trigger, ok: result.ok, before: result.before, after: result.after,
      ms: result.ms, error: result.error});
    if (!result.ok) { regrantState = result.error?.name === 'SecurityError' ? 'idle' : 'refused'; return result; }
    pagePermissionSeen = 'granted';
    try { result.worker = (await send('PROBE', {reason: 'after-regrant-' + trigger})).permission; }
    catch (failure) { result.worker = 'no-reply'; globalThis.ArboraDebug?.log('folder-regrant-probe-failed', {trigger, error: failure}); }
    globalThis.ArboraDebug?.log('folder-regrant-worker', {trigger, worker: result.worker});
    regrantState = result.worker === 'granted' ? 'idle' : 'refused';
    if (result.worker === 'granted') void keepAccessPage();
    return result;
  }
  // After permission is granted, verify real I/O in the worker before declaring recovery,
  // then flush queued diagnostic files on the dashboard too. Never replay a file deletion.
  async function recovered(view, epoch) {
    if (!view?.connected || view.unavailable || lossEpoch !== epoch) return;
    const permission = await pageFolderPermission();
    pagePermissionSeen = permission === 'not-connected' ? null : permission;
    if (permission !== 'granted' || lossEpoch !== epoch) return;
    if (lossPending || lastStatusView?.unavailable) globalThis.ArboraDebug?.log('folder-recovery-confirmed', {workerReachable: true});
    lossPending = false; lastLoss = null;
    recoveredThrough = Math.max(recoveredThrough, lossTime);
    const recoveryKey = globalThis.ArboraLogStore?.ACCESS_RECOVERED;
    if (recoveryKey && recoveredThrough) {
      try { await chrome.storage.local.set({[recoveryKey]: recoveredThrough}); } catch (_) { /* informational */ }
    }
    globalThis.ArboraLogStore?.resetAccessLoss();
    await Promise.all([globalThis.ArboraTabJournal?.drain?.(), globalThis.ArboraDebug?.drain?.()]);
  }
  async function afterRegrant(trigger) {
    const epoch = lossEpoch;
    try {
      if (visible()) await refresh({check: true, source: trigger});
      else {
        const view = await send('CHECK', {recovery: true});
        await recovered(view, epoch);
        updateLost(view);
        if (view.unavailable) fixWithPicker('folder check failed after regrant');
      }
    } catch (failure) { globalThis.ArboraDebug?.log('folder-regrant-check-failed', {trigger, error: failure}); }
  }
  const accessLost = () => lastStatusView?.connected !== false && (lossPending || $('syncLostNotice')?.dataset.lost === 'true' || ['prompt', 'denied'].includes(pagePermissionSeen));
  async function automaticRecovery(trigger) {
    if (popup || !accessLost() || regrantState !== 'idle' || fixNeedsPicker || navigator.userActivation?.isActive === false) return;
    const result = await regrant(trigger);
    if (result.ok && result.worker === 'granted') await afterRegrant(trigger);
    else if (result.error?.name !== 'SecurityError') fixWithPicker(!result.ok ? 'refused: ' + String(result.after ?? result.before) : 'worker still sees ' + String(result.worker));
  }
  // Worker, sync-location and both diagnostic writers report a shared, privacy-safe signal.
  // The page can ask during a current tap; otherwise it remembers the loss for the next tap.
  function reportPageLoss(permission) {
    const reason = ['prompt','denied'].includes(permission) ? 'permission-' + permission :
      ['error: NotAllowedError','error: SecurityError'].includes(permission) ? permission.slice(7) : null;
    if (reason) globalThis.ArboraLogStore?.reportAccessLoss('page-probe', reason);
  }
  function onFolderLoss(event) {
    if (!event || !Number.isFinite(event.time) || event.time <= recoveredThrough || event.time <= lossTime) return;
    lossTime = event.time;
    if (!lossPending) {
      lastLoss = event;
      globalThis.ArboraDebug?.log('folder-recovery-queued', {operation: event.operation, detectedIn: event.context, reason: event.reason});
    }
    lossPending = true; lossEpoch++;
    if (lastStatusView?.connected !== false) updateLost({...lastStatusView, connected: true});
    if (document.visibilityState === 'visible' && navigator.userActivation?.isActive) void automaticRecovery('operation');
  }
  chrome.storage.onChanged?.addListener((changes, area) => {
    if (area === 'local' && changes[globalThis.ArboraLogStore?.ACCESS_LOSS]) onFolderLoss(changes[globalThis.ArboraLogStore.ACCESS_LOSS].newValue);
  });
  // A loss detected while no dashboard was open survives worker/page restarts.
  async function loadPendingLoss() {
    const {ACCESS_LOSS,ACCESS_RECOVERED} = globalThis.ArboraLogStore || {};
    if (!ACCESS_LOSS || !ACCESS_RECOVERED) return;
    try {
      const stored = await chrome.storage.local.get([ACCESS_LOSS,ACCESS_RECOVERED]);
      recoveredThrough = Math.max(recoveredThrough, Number(stored[ACCESS_RECOVERED]) || 0);
      // A disconnected phone must not ask for an old folder.
      if (await storedDirectory()) onFolderLoss(stored[ACCESS_LOSS]);
    } catch (_) { /* the live signal and normal status/probe checks remain active */ }
  }
  // The loss can be over already: access was given back, but the page closed before it could confirm it.
  // Ask the worker to really use the folder, and drop the message when that works. This never prompts.
  async function clearOldLoss() {
    if (!lossPending && !lastStatusView?.unavailable) return;
    const epoch = lossEpoch;
    try {
      if (await pageFolderPermission() !== 'granted' || (await send('PROBE', {reason: 'old-loss'})).permission !== 'granted') return;
      const view = await send('CHECK', {recovery: true});
      await recovered(view, epoch);
      updateLost(view);
    } catch (failure) { globalThis.ArboraDebug?.log('folder-old-loss-check-failed', {error: failure}); }
  }
  void Promise.all([loadPendingLoss(), checkLost()]).then(clearOldLoss);
  // A tap on Refresh now while another check runs isn't dropped: it runs once that check ends.
  let refreshNowWaiting = false, recoveryWaiting = false;
  async function refresh({check = false, source = 'auto'} = {}) {
    if (busy) {
      globalThis.ArboraDebug?.log('sync-refresh-skipped', {reason: 'busy', source, ...(source === 'refresh-now' && {willRunAfter: true})});
      if (source === 'refresh-now') refreshNowWaiting = true;
      if (['fix','tap','operation'].includes(source)) recoveryWaiting = true;
      return;
    }
    busy = true;
    const started = Date.now();
    if (source === 'refresh-now') globalThis.ArboraDebug?.log('sync-refresh-now-start', {check});
    try {
      if (check) await logPagePermission();
      const manual = source === 'refresh-now';
      const recovery = ['fix','tap','operation'].includes(source);
      const epoch = lossEpoch;
      const view = await send(check ? 'CHECK' : 'DEVICES', {manual, recovery});
      if ((recovery || manual) && !view?.unavailable) await recovered(view, epoch);
      updateLost(view);
      if ((recovery || manual && !popup) && view.unavailable && accessLost()) fixWithPicker('folder check failed after regrant');
      error('');
      await loadCollapsed();
      renderStatus(view);
      renderDevices(view);
      if ($('syncFiles').open && (!view.connected || view.unavailable || recovery || manual)) void refreshFiles();
      if (source === 'refresh-now') {
        const outcomes = {written:'Sync complete. Local tabs uploaded.', unchanged:'Sync complete. Local tabs unchanged.', scheduled:'Remote check complete. Local upload scheduled (once-per-minute limit).', unreachable: popup ? 'Sync folder unavailable. Tap Fix.' : 'Sync folder unavailable. Choose the same folder again.', failed:'Remote check succeeded, but local upload failed. Try Refresh now again.', 'key-pending':'Sync is waiting for encryption access.', 'not-connected':'Choose a sync folder first.'};
        if (view.manualUpload && outcomes[view.manualUpload]) text('syncManualResult', outcomes[view.manualUpload]);
      }
      if (source === 'refresh-now') globalThis.ArboraDebug?.log('sync-refresh-now-done', {ms: Date.now() - started, manualUpload: view.manualUpload ?? null,
        connected: Boolean(view?.connected), unreachable: Boolean(view?.unavailable), devices: view?.devices?.length ?? null,
        lastCheck: view?.lastCheck ? new Date(view.lastCheck).toISOString() : null,
        lastUpload: view?.lastUpload ? new Date(view.lastUpload).toISOString() : null});
    } catch (failure) {
      globalThis.ArboraDebug?.log('sync-refresh-failed', {source, ms: Date.now() - started, error: failure});
      error(failure.message);
      if (source === 'refresh-now') text('syncManualResult', UI.userMessage(failure, 'Sync failed. Try again.'));
    }
    busy = false;
    if (refreshNowWaiting) {
      refreshNowWaiting = false; recoveryWaiting = false;
      void refresh({check: true, source: 'refresh-now'});
    } else if (recoveryWaiting) {
      recoveryWaiting = false; void refresh({check:true, source:'operation'});
    }
  }

  async function choose({rethrow = false} = {}) {
    if (popup) { await openAccessPage('choose'); return; }
    error('');
    let directory;
    try { directory = await Location.chooseDirectory(); } catch (failure) {
      if (rethrow && failure?.name !== 'AbortError') throw failure;
      if (failure?.name !== 'AbortError') error(failure.message || Location.noFolderSupport);
      return;
    }
    try {
      const id = crypto.randomUUID();
      await globalThis.ArboraSyncStore.indexedDbStore().stage(id, {directory});
      const name = $('syncName').textContent;
      const result = await send('CONNECT', {id, values: {}});
      if (result?.needs) { pending = {id, needs: result.needs}; configurePassphrase(result.needs); renderStatus({connected: false, device: {deviceName: name}}); }
      else { pending = null; cachedDirectory = directory; pagePermissionSeen = await Location.pagePermission(directory);
        void keepAccessPage();
        await refresh({check: true, source:'operation'}); }
    } catch (failure) { error(failure.message); }
  }

  // Folder access lost (for example after an update). Asking again for the stored folder grants the
  // page but not the sync worker on Vivaldi Android (seen in the debug log), so choose the folder again:
  // the connection, passphrase and this phone's file name are kept.
  async function reconnect() {
    globalThis.ArboraDebug?.log('reconnect-tapped');
    await choose();
  }

  async function submitPassphrase(event) {
    event.preventDefault();
    error('');
    const passphrase = $('syncPassphrase').value;
    const repeat = $('syncRepeat').value;
    try {
      if ($('syncPassphraseForm').dataset.mode === 'reset') await send('UNLOCK', {passphrase});
      else {
        const result = await send('CONNECT', {id: pending.id, values: {mode: pending.needs, passphrase, repeat}});
        if (result?.needs) throw new Error('Could not connect. Try again.');
        void keepAccessPage();
      }
      pending = null;
      $('syncPassphrase').value = '';
      $('syncRepeat').value = '';
      show('syncPassphraseForm', false);
      await refresh({check: true, source:'operation'});
    } catch (failure) { error(failure.message); }
  }

  function start() {
    if (started) return;
    started = true;
    $('syncFiles').addEventListener('toggle', refreshFiles);
    $('syncFilesRefresh').addEventListener('click', refreshFiles);
    const input = $('syncedSearch');
    input.addEventListener('input', () => {
      find = input.value.trim().toLowerCase();
      show('syncedClearSearch', Boolean(input.value));
      $('syncDevices').scrollTop = 0;
      redraw();
    });
    $('syncedClearSearch').addEventListener('click', () => {
      input.value = '';
      input.dispatchEvent(new Event('input'));
      input.focus();
    });
    $('restoreRetry').addEventListener('click', async () => {
      try { reportRestore(await send('RESTORE', {type:'retry'})); }
      catch (error) { notify(error.message); }
    });
    void send('RESTORE', {type:'pending'}).then(result => {
      if (result.remaining || result.review) reportRestore(result);
    }).catch(() => {});
    $('syncChoose').addEventListener('click', () => void choose());
    $('syncReconnect').addEventListener('click', () => void reconnect());
    $('syncPassphraseForm').addEventListener('submit', event => void submitPassphrase(event));
    $('syncPassphraseCancel').addEventListener('click', () => { pending = null; show('syncPassphraseForm', false); void refresh(); });
    for (const id of ['syncRefresh', 'syncedRefresh']) $(id).addEventListener('click', async () => {
      text('syncedStatus', 'Checking…');
      globalThis.ArboraDebug?.log('sync-refresh-now-tapped', {busy});
      text('syncManualResult', 'Syncing…');
      // AF: Refresh now first checks the folder permission and asks for it again when it's gone.
      const permission = await pageFolderPermission();
      pagePermissionSeen = permission === 'not-connected' ? null : permission;
      if (!popup && permission !== 'not-connected' && (permission !== 'granted' || accessLost())) {
        if (regrantState === 'refused') regrantState = 'idle';
        const result = await regrant('refresh-now');
        if (!result.ok || result.worker !== 'granted') {
          globalThis.ArboraDebug?.log('sync-refresh-now-access', {ok: result.ok, worker: result.worker ?? null});
          if (result.error?.name !== 'SecurityError') fixWithPicker('manual retry did not restore worker access');
        }
      }
      void refresh({check: true, source: 'refresh-now'});
    });
    $('syncSource').addEventListener('change', () => void setSource($('syncSource').value));
    $('restoreClose').addEventListener('click', () => notify(''));
    UI.inline($('syncNameRow'), close => UI.editRow({value: $('syncName').textContent, label: 'Name of this phone', maxLength: 30, onCancel: close,
      onSave: async name => {
        try { await send('RENAME', {name}); error(''); text('syncName', name); close(); await refresh(); }
        catch (failure) { error(failure.message); }
      }}));
    $('syncDisconnect').addEventListener('click', async () => {
      if (!await UI.confirm({title: 'Disconnect this phone?', accept: 'Disconnect', icon: 'x', danger: true, text: $('syncRemoveOwn').checked
        ? 'This phone’s tabs are removed from the sync folder.' : 'This phone’s tabs stay in the sync folder.'})) return;
      try {
        const result = await send('DISCONNECT', {remove: $('syncRemoveOwn').checked});
        await closeAccessPage();
        await refresh();
        if (result?.fileKept) error('Disconnected. The sync folder wasn’t reachable, so this phone’s tabs are still in it. Other devices keep showing them until the file is deleted.');
      } catch (failure) { error(failure.message); }
    });
    chrome.runtime.onMessage.addListener(message => { if (message?.channel === CHANNEL && message.event === 'status-changed' && visible()) void refresh(); });
  }

  const settingsPanel = $('settingsPanel');
  const visible = () => !panel.classList.contains('hidden') ||
    (!settingsPanel.classList.contains('hidden') && !setup.classList.contains('hidden'));

  function onShow() {
    try {
      start();
      void refresh({check: true});
      clearInterval(poll);
      poll = setInterval(() => { if (visible()) void refresh({check: true}); else clearInterval(poll); }, 60000);
    } catch (failure) { error(failure.message); }
  }

  // The dashboard toggles the "hidden" class on views and Settings tabs; start when either Sync place is shown.
  // The lost-access message works on every page of the dashboard, so it's wired here, not in start().
  $('syncLostFix')?.addEventListener('click', async () => {
    globalThis.ArboraDebug?.log('sync-lost-fix-tapped', {picker: fixNeedsPicker, popup});
    if (popup) { await openAccessPage('fix'); return; }
    if (fixNeedsPicker) {
      const picking = choose(); // the picker needs this tap, so it opens first
      globalThis.ArboraSettingsTab?.('sync');
      void picking.then(() => checkLost());
      return;
    }
    if (regrantState === 'refused') regrantState = 'idle';
    const result = await regrant('fix');
    if (result.ok && result.worker === 'granted') { await afterRegrant('fix'); return; }
    if (result.error?.name !== 'SecurityError') fixWithPicker(!result.ok ? 'refused: ' + String(result.after ?? result.before) : 'worker still sees ' + String(result.worker));
  });
  // AF: while access is lost, the next tap anywhere in Arbora asks for the folder again (once; if Vivaldi
  // refuses, only Fix or Refresh now ask again). Taps on the sync buttons handle it themselves.
  document.addEventListener('click', event => {
    if (!accessLost() || regrantState !== 'idle') return;
    if (event.target?.closest?.('#syncLostFix, #syncLostClose, #syncRefresh, #syncedRefresh, #syncChoose, #syncReconnect')) return;
    void automaticRecovery('tap');
  }, true);
  $('syncLostClose')?.addEventListener('click', () => {
    const box = $('syncLostNotice');
    try { localStorage.setItem(LOST_KEY, box.dataset.key || ''); } catch (_) { /* this page only */ }
    globalThis.ArboraDebug?.log('sync-lost-dismissed');
    box.classList.add('hidden');
  });
  chrome.runtime.onMessage.addListener(message => { if (message?.channel === CHANNEL && message.event === 'status-changed') void checkLost(); });
  document.addEventListener('visibilitychange', () => {
    globalThis.ArboraDebug?.log('page-visibility', {state: document.visibilityState});
    if (document.visibilityState === 'visible') void checkLost();
  });
  setInterval(() => { if (document.visibilityState === 'visible') void checkLost(); }, 60000);
  // Debug (AE): the page checks its own folder permission every 10 s while visible and logs each change,
  // to pin down when Vivaldi withdraws access. queryPermission never prompts.
  // AF debug: page life events (frozen, restored, hidden) and the permission when the page loads.
  for (const name of ['freeze', 'resume', 'pagehide', 'pageshow']) {
    (name.startsWith('page') ? window : document).addEventListener(name, event => globalThis.ArboraDebug?.log('page-' + name, {persisted: event.persisted ?? null}));
  }
  void pageFolderPermission().then(permission => {
    globalThis.ArboraDebug?.log('page-load', {permission, visibility: document.visibilityState});
    pagePermissionSeen ??= permission === 'not-connected' ? null : permission;
    reportPageLoss(permission);
  });
  setInterval(async () => {
    if (document.visibilityState !== 'visible') return;
    try {
      const connection = await globalThis.ArboraSyncStore.indexedDbStore().connection();
      if (!connection) return;
      cachedDirectory = connection.location?.directory ?? null;
      const now = await Location.pagePermission(cachedDirectory);
      if (now !== pagePermissionSeen) {
        globalThis.ArboraDebug?.log('folder-permission-page-changed', {from: pagePermissionSeen, to: now, visibility: document.visibilityState});
        pagePermissionSeen = now;
        reportPageLoss(now);
      }
    } catch (_) { /* next time */ }
  }, 10000);

  let shown = false;
  const watch = () => { const now = visible(); if (now && !shown) onShow(); shown = now; };
  for (const node of [panel, settingsPanel, setup]) new MutationObserver(watch).observe(node, {attributes: true, attributeFilter: ['class']});
  watch();
})();
