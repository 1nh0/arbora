/* Arbora for Android sync UI, in two places:
 *  - Settings › Sync: picks the sync folder (the picker only works in this page, after a tap), shows
 *    sync status, the phone name, what this phone syncs (native stacks or my trees) and Disconnect.
 *  - Synced tabs (the ☁ button): other devices' tabs, read-only, as a tree laid out like My Trees:
 *    device › window (only when it has more than one) › Trees › folders › tabs. Collapsed state is
 *    remembered. Tapping a tab opens it here; nothing on the other device changes.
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
  const manualResult = document.createElement('p');
  manualResult.id = 'syncManualResult'; manualResult.className = 'muted';
  manualResult.setAttribute('role', 'status');
  $('syncRefresh').after(manualResult);
  let started = false;
  let pending = null; // {id, needs}: a folder was chosen and Arbora needs a passphrase
  let poll;
  let busy = false;
  let pagePermissionSeen = null; // the folder permission the page last saw (debug watcher and re-ask)
  let lossPending = false, lossEpoch = 0, lossTime = 0, recoveredThrough = 0, lastLoss = null, lastStatusView = null;
  // One notice is accessible on Trees, Settings (including Diagnostics) and Synced tabs.
  const lostNotice = $('syncLostNotice');
  if (lostNotice) document.querySelector('.topbar')?.after(lostNotice);

  const send = (action, extra = {}) => new Promise((resolve, reject) => {
    try {
      chrome.runtime.sendMessage({channel: CHANNEL, action, ...extra}, response => {
        const failure = chrome.runtime.lastError;
        if (failure) {
          // Keep the browser's own reason (no receiver, port closed, ...) so a failure can be diagnosed.
          const reason = String(failure.message || '').trim();
          globalThis.ArboraDebug?.log('sync-no-reply', {action, type: extra.type, reason});
          const error = new Error('Sync is not ready. Try again in a moment.' + (reason ? ' (' + reason + ')' : ''));
          error.notReady = true;
          return reject(error);
        }
        if (!response?.ok) return reject(new Error(response?.error || 'Sync failed.'));
        resolve(response.value);
      });
    } catch (error) { reject(error); }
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
  function error(message) { text('syncError', message); show('syncError', Boolean(message)); }

  const ago = iso => {
    const ms = Date.now() - Date.parse(iso);
    if (!Number.isFinite(ms)) return 'unknown time';
    const minutes = Math.max(0, Math.round(ms / 60000));
    if (minutes < 1) return 'just now';
    if (minutes < 60) return minutes + ' min ago';
    const hours = Math.round(minutes / 60);
    return hours < 48 ? hours + ' h ago' : Math.round(hours / 24) + ' days ago';
  };

  function openUrl(url) {
    let parsed;
    try { parsed = new URL(url); } catch { return; }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return;
    void chrome.tabs.create({url: parsed.href, active: false});
  }

  async function openMany(urls, label) {
    const list = urls.filter(url => /^https?:/i.test(url));
    if (!list.length) return;
    const count = list.length;
    const noun = count === 1 ? 'tab' : 'tabs';
    if (await ManagerTreeUI.needsTabConfirmation(count) &&
        !await ManagerTreeUI.confirmOpen(`Open ${count} ${noun} from ${label} on this phone?`, count)) return;
    for (const url of list) openUrl(url);
  }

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
  const isOpen = key => collapsed?.has(key) === true;
  function toggle(key) {
    if (collapsed.has(key)) collapsed.delete(key); else collapsed.add(key);
    saveCollapsed();
    if (lastView) renderDevices(lastView);
  }

  function faviconUrl(pageUrl) {
    try {
      if (typeof pageUrl !== 'string' || !/^https?:/i.test(pageUrl)) return null;
      const url = new URL(chrome.runtime.getURL('/_favicon/'));
      url.searchParams.set('pageUrl', pageUrl);
      url.searchParams.set('size', '32');
      return url.toString();
    } catch { return null; }
  }

  // One tree row, built like manager-tree-ui.js row(): twist, icon, label, count, optional action.
  function row({title, sub = '', icon = '▫', iconSrc = null, favicon = null, syncedFavicon = null, depth = 0, open = null, count = null, section = false,
    cls = '', label = title, onActivate = null, onToggle = null, action = null, color = null, fontWeight = null}) {
    const r = element('div', 'tree-row' + (section ? ' section' : '') + (cls ? ' ' + cls : ''));
    r.style.setProperty('--depth', String(Math.min(depth, 12)));
    r.setAttribute('role', 'treeitem');
    if (open !== null) r.setAttribute('aria-expanded', String(open));
    const twist = element('button', 'twist');
    twist.type = 'button';
    twist.disabled = open === null;
    twist.setAttribute('aria-label', open === true ? 'Collapse ' + title : open === false ? 'Expand ' + title : 'Not expandable');
    if (open !== null) twist.setAttribute('aria-expanded', String(open));
    twist.addEventListener('click', event => { event.stopPropagation(); onToggle?.(); });
    const ico = element('span', 'node-icon');
    const fallback = element('span', 'icon-fallback', icon);
    const localFavicon = faviconUrl(favicon);
    const src = iconSrc || syncedFavicon || localFavicon;
    if (src) {
      const img = element('img', iconSrc ? 'tree-icon-img' : 'site-favicon');
      img.alt = '';
      img.addEventListener('error', () => {
        if (syncedFavicon && localFavicon && img.src === syncedFavicon) img.src = localFavicon;
        else { img.remove(); ico.append(fallback); }
      });
      img.src = src;
      ico.append(img);
    } else ico.append(fallback);
    const text = element('button', 'node-text');
    text.type = 'button';
    text.setAttribute('aria-label', label);
    const line = element('span', 'line', title);
    if (color) line.style.color = color;
    if (fontWeight) line.style.fontWeight = fontWeight;
    text.append(line);
    if (sub) text.append(element('span', 'sub', sub));
    if (onActivate) text.addEventListener('click', onActivate);
    r.append(twist, ico, text);
    if (count !== null) r.append(element('span', 'pill', String(count)));
    if (action) r.append(action);
    return r;
  }

  // "Open all" stays available on devices, windows, Trees and folders (as before), as a small ↗ button.
  function openAllButton(urls, label) {
    const button = element('button', 'more sync-open-all', '↗');
    button.type = 'button';
    button.title = `Open all ${urls.length} tabs in Vivaldi`;
    button.setAttribute('aria-label', `Open all ${urls.length} tabs from ${label}`);
    button.disabled = !urls.length;
    button.addEventListener('click', event => { event.stopPropagation(); openMany(urls, label); });
    return button;
  }

  let restoring = false;

  function reportRestore(result) {
    $('restoreRetry').hidden = !result.remaining;
    const parts = [];
    if (result.saved) parts.push('Session restored to My Trees.');
    if (result.skipped) parts.push(result.skipped + (result.skipped === 1 ? ' page was' : ' pages were') + ' already in My Trees and ' + (result.skipped === 1 ? 'was' : 'were') + ' skipped.');
    if (result.openFailed) parts.push('The selected page could not be activated. Review it in My Trees.');
    if (result.review) parts.push('Vivaldi restarted. Review up to ' + result.review + ' previously unclosed tab(s) in its tab switcher.');
    if (result.remaining) parts.push(result.remaining + ' old tab(s) still need closing.');
    text('restoreStatus', parts.join(' ') || 'Old tabs closed.');
  }

  function restore(selection, label) {
    if (restoring) return;
    const dialog = $('syncRestoreDialog'), mode = $('restoreMode');
    const accept = $('restoreApply'), cancel = $('restoreCancel');
    let preview = null, working = false, iconPngs = null;
    function feedback(message) { text('restoreFeedback', message); }
    function reset() {
      preview = null;
      accept.textContent = mode.value === 'replace' ? 'Replace' : 'Restore';
      feedback('');
    }
    async function submit() {
      if (working) return;
      working = true;
      mode.disabled = accept.disabled = cancel.disabled = true;
      const request = {...selection, mode:mode.value};
      try {
        request.iconPngs = iconPngs ??= await iconPngsFor(selection);
        if (!preview) {
          feedback('Checking the saved Trees and this phone’s open tabs…');
          globalThis.ArboraDebug?.log('restore-dialog-preview', {mode:request.mode});
          preview = await sendAwake('RESTORE', {...request, type:'preview'});
          globalThis.ArboraDebug?.log('restore-dialog-preview-ok', {tabs:preview.count, closing:preview.closing});
          const affected = preview.count + (request.mode === 'replace' ? preview.closing : 0);
          if (await ManagerTreeUI.needsTabConfirmation(affected)) {
            feedback(request.mode === 'replace'
              ? 'Close ' + preview.closing + ' current Vivaldi tabs and restore ' + preview.count + ' saved tabs on demand?'
              : 'Restore ' + preview.count + ' saved tabs from “' + label + '”?');
            accept.textContent = (request.mode === 'replace' ? 'Replace ' : 'Restore ') + affected +
              (affected === 1 ? ' Tab' : ' Tabs');
            return;
          }
        }
        feedback('Restoring the selected Trees…');
        globalThis.ArboraDebug?.log('restore-dialog-apply', {mode:request.mode});
        // No automatic retry here: the first apply may have run even though its reply was lost, and a
        // retry would then fail its token check and show an error after a restore that worked.
        const applied = await send('RESTORE', {...request, type:'apply', token:preview.token}).catch(failure => {
          if (!failure.notReady) throw failure;
          const reason = failure.message.slice('Sync is not ready. Try again in a moment.'.length).trim();
          throw new Error('Arbora didn’t hear back from the restore, so it may have finished. Check My Trees before restoring again.' +
            (reason ? ' ' + reason : ''));
        });
        globalThis.ArboraDebug?.log('restore-dialog-apply-ok', applied);
        reportRestore(applied);
        dialog.close();
      } catch (error) {
        globalThis.ArboraDebug?.log('restore-failed', {mode: request.mode, step: preview ? 'apply' : 'preview', error});
        reset();
        feedback(error.message || 'Restore failed. Try again.');
      } finally {
        working = false;
        mode.disabled = accept.disabled = cancel.disabled = false;
      }
    }
    function preventBusyCancel(event) { if (working) event.preventDefault(); }
    restoring = true;
    text('restoreSource', label);
    mode.value = 'add';
    reset();
    accept.onclick = submit;
    cancel.onclick = () => dialog.close();
    mode.onchange = reset;
    dialog.addEventListener('cancel', preventBusyCancel);
    dialog.addEventListener('close', () => {
      restoring = false;
      dialog.removeEventListener('cancel', preventBusyCancel);
      accept.onclick = cancel.onclick = mode.onchange = null;
    }, {once:true});
    dialog.showModal();
  }

  function actions(urls, label, selection) {
    const group = element('span', 'sync-actions');
    const button = element('button', '', 'Restore');
    button.type = 'button';
    button.setAttribute('aria-label', 'Restore ' + label + ' to My Trees');
    button.addEventListener('click', () => void restore(selection, label));
    group.append(button, openAllButton(urls, label));
    return group;
  }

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
    const color = node.kind === 'tree' && /^#[\da-f]{6}$/i.test(node.color || '') ? node.color : null;
    const device = lastView?.devices?.find(d => d.filename === selection.filename);
    const weight = node.nameFontWeight ?? 'default';
    const fontWeight = node.kind === 'tree' && (weight !== 'default' || typeof device?.treeNameBoldDefault === 'boolean')
      ? weight === 'bold' || (weight === 'default' && device.treeNameBoldDefault) ? '700' : '400' : null;
    if (entry?.emoji) return {icon: entry.emoji, color, fontWeight};
    if (entry?.mime && entry.data) return {icon: '📁', iconSrc: 'data:' + entry.mime + ';base64,' + entry.data, color, fontWeight};
    return {icon: '📁', color, fontWeight};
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
        collect(tree);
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

  function renderNodes(children, container, depth, prefix, selection, tabFavicons) {
    for (const child of children || []) {
      if (child.kind === 'tab') {
        const title = child.customName || child.title || child.url || 'Untitled';
        const icon = tabFavicons?.[child.faviconId];
        const r = row({title, favicon: child.url, syncedFavicon: icon ? 'data:image/png;base64,' + icon : null,
          depth, cls: 'sync-tab-row', label: title.slice(0, 80),
          onActivate: () => void openMany([child.url], child.title || 'synced tabs')});
        r.title = child.url ? child.url.slice(0, 200) : '';
        container.append(r);
      } else if (child.kind === 'folder' || child.kind === 'tree') {
        const key = prefix + child.id;
        const open = isOpen(key);
        const name = child.kind === 'tree' && child.isDefault ? 'Dynamic' : (child.name || 'Untitled');
        const urls = tabUrls(child.children);
        const box = element('div', 'manager-folder');
        box.append(row({title: name, ...treeIcon(selection, child), depth, open, count: urls.length, cls: 'manager-folder-head',
          onActivate: () => toggle(key), onToggle: () => toggle(key), action: child.kind === 'tree' ? actions(urls, name, {...selection, treeId:child.id}) : openAllButton(urls, name)}));
        if (open) {
          if (!child.children?.length) box.append(element('p', 'hint', child.kind === 'tree' && child.isDefault ? 'Dynamic is empty.' : 'Empty folder'));
          renderNodes(child.children, box, depth + 1, prefix, selection, tabFavicons);
        }
        container.append(box);
      }
    }
  }

  function renderDevices(view) {
    lastView = view;
    const root = $('syncDevices');
    root.replaceChildren();
    const status = $('syncedStatus');
    status.textContent = '';
    if (!view.connected) {
      root.append(element('p', 'hint', 'Connect a sync folder to see tabs from your other devices.'));
      const go = element('button', 'secondary', 'Open Sync settings');
      go.type = 'button';
      go.addEventListener('click', () => globalThis.ArboraSettingsTab?.('sync'));
      root.append(go);
      return;
    }
    const parts = [];
    if (view.lastCheck) parts.push('Last check ' + ago(new Date(view.lastCheck).toISOString()) + '.');
    if (view.unavailable) parts.push('The sync folder isn’t reachable. Tap Choose sync folder again in Settings › Sync.');
    status.textContent = parts.join(' ');
    if (!view.devices?.length) { root.append(element('p', 'hint', 'No other devices yet.')); return; }
    for (const device of view.devices) {
      const title = (device.name || 'Another device') + (device.disambiguator ? ` (${device.disambiguator.slice(0, 8)})` : '');
      const key = 'd:' + device.filename;
      const box = element('div', 'manager-folder sync-device');
      if (device.reason || device.passphraseNeeded) {
        box.append(row({title, icon: '⚠', section: true}));
        box.append(element('p', 'hint', device.reason || 'Enter the passphrase to read this device.'));
        root.append(box);
        continue;
      }
      const windows = (device.windows || []).slice().sort((a, b) => a.order - b.order);
      const urls = windows.flatMap(window => (window.trees || []).flatMap(tree => tabUrls(tree.children)));
      const open = isOpen(key);
      box.append(row({title, sub: `${device.platform || 'device'} · updated ${ago(device.updated)}`,
        icon: device.platform === 'android' ? '📱' : '🖥', section: true, open, count: urls.length,
        onActivate: () => toggle(key), onToggle: () => toggle(key), action: actions(urls, title, {filename:device.filename})}));
      if (open) {
        if (!windows.length) box.append(element('p', 'hint', 'No open tabs.'));
        const several = windows.length > 1;
        windows.forEach((window, index) => {
          const prefix = device.filename + '|';
          if (!several) { for (const tree of window.trees || []) renderNodes([tree], box, 1, prefix, {filename:device.filename, windowId:window.id}, device.tabFavicons); return; }
          const windowKey = prefix + 'w:' + window.id;
          const windowUrls = (window.trees || []).flatMap(tree => tabUrls(tree.children));
          const name = window.name || `Window ${index + 1}`;
          const windowBox = element('div', 'manager-folder sync-window');
          const windowOpen = isOpen(windowKey);
          windowBox.append(row({title: name, icon: '🗔', depth: 1, open: windowOpen, count: windowUrls.length,
            cls: 'manager-folder-head sync-window-head', onActivate: () => toggle(windowKey), onToggle: () => toggle(windowKey),
            action: actions(windowUrls, title + ' · ' + name, {filename:device.filename, windowId:window.id})}));
          if (windowOpen) for (const tree of window.trees || []) renderNodes([tree], windowBox, 2, prefix, {filename:device.filename, windowId:window.id}, device.tabFavicons);
          box.append(windowBox);
        });
      }
      root.append(box);
    }
  }

  function renderSource(view) {
    const source = view.source === 'trees' ? 'trees' : 'stacks';
    for (const input of document.querySelectorAll('input[name="syncSource"]')) input.checked = input.value === source;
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

  function renderStatus(view) {
    updateLost(view);
    renderSource(view);
    const {connected} = view;
    show('syncConnect', !connected && !pending);
    show('syncPassphraseForm', Boolean(pending) || Boolean(connected && view.reset));
    show('syncConnected', connected);
    show('syncReconnect', Boolean(connected && view.unavailable));
    text('syncNotice', Location?.folderNotice);
    $('syncDeviceName').value ||= view.device.deviceName;
    $('syncName').value ||= view.device.deviceName;
    if (!Location?.supported()) {
      text('syncWarning', Location?.noFolderSupport);
      show('syncWarning', true);
      $('syncChoose').disabled = true;
    } else show('syncWarning', false);
    if (!connected) text('syncState', pending ? 'Enter the passphrase for this sync folder.' : 'Not connected. Choose a folder that Syncthing (or similar) syncs.');
    else {
      const parts = ['Connected.'];
      if (view.lastUpload) parts.push('Last upload ' + ago(new Date(view.lastUpload).toISOString()) + '.');
      if (view.lastCheck) parts.push('Last check ' + ago(new Date(view.lastCheck).toISOString()) + '.');
      if (view.lastRead?.tabs !== undefined) parts.push(view.lastRead.source === 'trees'
        ? `Read ${view.lastRead.tabs} tabs from your Trees.` : `Read ${view.lastRead.tabs} tabs.`);
      text('syncState', parts.join(' '));
      const warnings = [];
      if (view.unavailable) warnings.push('The sync folder isn’t reachable. Tap Choose sync folder again and pick the same folder.');
      if (view.failure) warnings.push(!view.unavailable && view.failure.reason === Location.folderUnavailable
        ? 'Folder access restored. Previous upload failed and is waiting to retry.' : 'Last sync problem: ' + view.failure.reason);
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
    if (!accessLost() || regrantState !== 'idle' || fixNeedsPicker || navigator.userActivation?.isActive === false) return;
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
  void loadPendingLoss();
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
      if ((recovery || manual) && view.unavailable && accessLost()) fixWithPicker('folder check failed after regrant');
      error('');
      await loadCollapsed();
      renderStatus(view);
      renderDevices(view);
      if (source === 'refresh-now') {
        const outcomes = {written:'Sync complete. Local tabs uploaded.', unchanged:'Sync complete. Local tabs unchanged.', scheduled:'Remote check complete. Local upload scheduled (once-per-minute limit).', unreachable:'Sync folder unavailable. Choose the same folder again.', failed:'Remote check succeeded, but local upload failed. Try Refresh now again.', 'key-pending':'Sync is waiting for encryption access.', 'not-connected':'Choose a sync folder first.'};
        if (view.manualUpload && outcomes[view.manualUpload]) text('syncManualResult', outcomes[view.manualUpload]);
      }
      if (source === 'refresh-now') globalThis.ArboraDebug?.log('sync-refresh-now-done', {ms: Date.now() - started, manualUpload: view.manualUpload ?? null,
        connected: Boolean(view?.connected), unreachable: Boolean(view?.unavailable), devices: view?.devices?.length ?? null,
        lastCheck: view?.lastCheck ? new Date(view.lastCheck).toISOString() : null,
        lastUpload: view?.lastUpload ? new Date(view.lastUpload).toISOString() : null});
    } catch (failure) {
      globalThis.ArboraDebug?.log('sync-refresh-failed', {source, ms: Date.now() - started, error: failure});
      error(failure.message);
      if (source === 'refresh-now') text('syncManualResult', 'Sync failed. ' + failure.message);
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
      const name = ($('syncDeviceName').value || $('syncName').value).trim();
      if (name) await send('RENAME', {name});
      const result = await send('CONNECT', {id, values: {}});
      if (result?.needs) { pending = {id, needs: result.needs}; configurePassphrase(result.needs); renderStatus({connected: false, device: {deviceName: name}}); }
      else { pending = null; cachedDirectory = directory; pagePermissionSeen = await Location.pagePermission(directory);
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
    $('restoreRetry').addEventListener('click', async () => {
      try { reportRestore(await send('RESTORE', {type:'retry'})); }
      catch (error) { text('restoreStatus', error.message); }
    });
    void send('RESTORE', {type:'pending'}).then(result => {
      if (result.remaining || result.review) reportRestore(result);
    }).catch(() => {});
    $('syncChoose').addEventListener('click', () => void choose());
    $('syncReconnect').addEventListener('click', () => void reconnect());
    $('syncPassphraseForm').addEventListener('submit', event => void submitPassphrase(event));
    $('syncPassphraseCancel').addEventListener('click', () => { pending = null; show('syncPassphraseForm', false); void refresh(); });
    $('syncRefresh').addEventListener('click', async () => {
      globalThis.ArboraDebug?.log('sync-refresh-now-tapped', {busy});
      text('syncManualResult', 'Syncing…');
      // AF: Refresh now first checks the folder permission and asks for it again when it's gone.
      const permission = await pageFolderPermission();
      pagePermissionSeen = permission === 'not-connected' ? null : permission;
      if (permission !== 'not-connected' && (permission !== 'granted' || accessLost())) {
        if (regrantState === 'refused') regrantState = 'idle';
        const result = await regrant('refresh-now');
        if (!result.ok || result.worker !== 'granted') {
          globalThis.ArboraDebug?.log('sync-refresh-now-access', {ok: result.ok, worker: result.worker ?? null});
          if (result.error?.name !== 'SecurityError') fixWithPicker('manual retry did not restore worker access');
        }
      }
      void refresh({check: true, source: 'refresh-now'});
    });
    for (const input of document.querySelectorAll('input[name="syncSource"]')) {
      input.addEventListener('change', () => { if (input.checked) void setSource(input.value); });
    }
    $('syncRename').addEventListener('click', async () => {
      try { await send('RENAME', {name: $('syncName').value.trim()}); error(''); await refresh(); } catch (failure) { error(failure.message); }
    });
    $('syncDisconnect').addEventListener('click', async () => {
      if (!globalThis.confirm('Disconnect this phone from the sync folder?')) return;
      try {
        const result = await send('DISCONNECT', {remove: $('syncRemoveOwn').checked});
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
    globalThis.ArboraDebug?.log('sync-lost-fix-tapped', {picker: fixNeedsPicker});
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
    if (event.target?.closest?.('#syncLostFix, #syncLostClose, #syncRefresh, #syncChoose, #syncReconnect')) return;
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
  void checkLost();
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
