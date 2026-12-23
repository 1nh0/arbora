/* Starts the Tree, and wires what is around it: the Full / Pop-up button, what the icon opens, and
 * Settings › Sessions and Backups with its repairs. */
'use strict';
(()=>{
  const $ = id => document.getElementById(id), UI = globalThis.ArboraUI;
  const popup = globalThis.ArboraPopup.popup;
  const tree = ManagerTreeUI.mount({onState: data => showMode(data.mode)});
  const {request, status} = tree;
  globalThis.ArboraTree = tree; // Synced tabs opens through it
  const plain = UI.userMessage;
  const count = (n, one, many = one + 's') => n + ' ' + (n === 1 ? one : many);

  // ---- pop-up and tab view ------------------------------------------------------------------
  const swap = $('managerSwap');
  if (!popup) { swap.firstElementChild.replaceWith(UI.icon('small')); swap.lastElementChild.textContent = 'Pop-up'; }
  swap.setAttribute('aria-label', popup ? 'Open the tab view' : 'Open the pop-up');
  swap.addEventListener('click', async () => {
    try {
      if (!popup) { await request('OPEN_POPUP'); return; }
      const {outcome} = await request('OPEN_DASHBOARD');
      if (['activated', 'created'].includes(outcome)) window.close();
      else status('Vivaldi could not open the tab view. Look for an Arbora tab among your open tabs.');
    } catch (error) { status(plain(error)); }
  });
  const mode = $('dashboardOpeningMode'), modeStatus = text => { $('managerModeStatus').textContent = text; $('managerModeStatus').classList.toggle('hidden', !text); };
  function showMode(value) {
    if (!value) return;
    mode.value = value.launchMode;
    const actual = value.actualPopup, expected = value.expectedPopup;
    const matches = typeof actual === 'string' && (expected === '' ? actual === '' : actual === expected || actual.endsWith('/' + expected));
    modeStatus(matches ? '' : 'Saved, but Vivaldi did not confirm it. Tap the Arbora icon to check.');
  }
  mode.addEventListener('change', async () => {
    try { showMode(await request('SET_MODE', {mode: mode.value})); }
    catch (error) { modeStatus(plain(error)); void tree.refresh({preserveSelection: true}); }
  });

  // ---- Sessions and Backups -----------------------------------------------------------------
  const files = operation => request('SESSION_FILES', {operation});
  const review = operation => request('NATIVE_REVIEW', {operation});
  let busy = false;
  async function run(task) {
    if (busy) return;
    busy = true;
    try { await task(); } catch (error) { status(plain(error)); } finally { busy = false; }
  }
  async function exportSession(source, name) {
    const file = await files({type: 'EXPORT', ...source});
    const url = URL.createObjectURL(new Blob([file.canonical], {type: 'application/json'}));
    const link = UI.create('a');
    link.href = url; link.download = name ? 'arbora-' + name.replace(/[^\p{L}\p{N}]+/gu, '-').slice(0, 60) + '.json' : file.name;
    document.body.append(link); link.click(); link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
    status('Export started. Check your Downloads.', 'auto', 'export');
  }
  async function replaceWith(source, name) {
    const next = await files({type: 'PREVIEW', ...source});
    if (!await UI.confirm({title: 'Replace my Trees?', accept: 'Replace', icon: 'refresh', danger: true,
      text: `This replaces your Trees with “${name}”: ${next.folders} Trees and folders, ${count(next.active, 'saved tab')}, ${count(next.closed, 'closed tab')}. Tabs open in Vivaldi stay open. Arbora saves your session first.`})) return;
    const result = await files({type: 'REPLACE', ...source, expectedRevision: next.expectedRevision, confirmed: true});
    await tree.refresh();
    await listSessions();
    status(result.unchanged ? 'Your Trees already match this session.' : 'Session imported.', 'auto', 'import');
  }
  const savedWhen = entry => new Date(entry.savedAt).toLocaleString(undefined, {day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit'});
  async function restoreSession(entry) {
    if (tree.opening) { status('Arbora is still opening tabs. Wait until it finishes, or tap Stop in Settings › Status.'); return; }
    const next = await files({type: 'PREVIEW_RESTORE', id: entry.id});
    if (!await UI.confirm({title: 'Replace all my tabs?', accept: 'Replace', icon: 'refresh', danger: true,
      text: `This closes the ${count(next.closing, 'tab')} open on this phone and replaces your Trees with “${entry.name}” (${count(next.count, 'tab')}). One tab opens now, the others when you tap them. Arbora saves your session first.`})) return;
    const result = await files({type: 'RESTORE', id: entry.id, token: next.token, confirmed: true});
    globalThis.ArboraDashboardShow('tree');
    await tree.refresh();
    if (result.openFailed) status('Session restored, but its tab did not open, so your old tabs were not closed. To close them, use Retry in Synced tabs.');
    else if (result.remaining) status('Session restored. ' + count(result.remaining, 'old tab') + ' could not be closed. Use Retry in Synced tabs, or close them in Vivaldi.');
    else status('Session restored.', 'auto', 'restore');
  }

  // What is inside a saved session, with a tick for everything that should open.
  let inside = null; // {entry, device, roots, parents, ticked, open}
  async function lookInside(entry) {
    const device = await files({type: 'CONTENTS', id: entry.id});
    const roots = device.windows[0].trees.filter(t => !t.isDefault || t.children.length), parents = new Map();
    const walk = (list, parent) => { for (const node of list) { parents.set(node.id, parent); if (node.children) walk(node.children, node); } };
    walk(roots, null);
    inside = {entry, device, roots, parents, ticked: new Set(), open: new Set(roots.length === 1 ? [roots[0].id] : [])};
    $('sessionTitle').textContent = entry.name;
    globalThis.ArboraDashboardShow('session');
    $('sessionParts').scrollTop = 0;
    drawInside();
  }
  const within = node => [node, ...(node.children || []).flatMap(within)];
  const tabsIn = node => within(node).filter(n => n.kind === 'tab').length;
  const nameOf = node => node.kind === 'tab' ? node.customName || node.title || node.url || 'Untitled' : node.isDefault ? 'Dynamic' : node.name;
  function tick(node) {
    const {ticked, parents} = inside, on = !ticked.has(node.id);
    for (const n of within(node)) if (on) ticked.add(n.id); else ticked.delete(n.id);
    // Inside a Tree or folder that opens too, the folders in between come along.
    if (on) {
      const above = [];
      for (let p = parents.get(node.id); p; p = parents.get(p.id)) above.push(p.id);
      for (const id of above.slice(0, above.findLastIndex(p => ticked.has(p)) + 1)) ticked.add(id);
    }
    drawInside();
  }
  /** What will open: a ticked Tree or folder, or a ticked tab outside one. */
  const chosenParts = (list = inside.roots) => list.flatMap(n => inside.ticked.has(n.id) ? [n] : chosenParts(n.children || []));
  const tickedTabs = () => inside.roots.flatMap(within).filter(n => n.kind === 'tab' && inside.ticked.has(n.id)).length;
  function drawInside() {
    const box = $('sessionParts'), scroll = box.scrollTop, {device, ticked, open, roots, entry} = inside;
    box.replaceChildren();
    const font = (own, standard, value) => (own ?? 'default') === 'default' ? standard === true : own === value;
    const add = (node, depth) => {
      const isTab = node.kind === 'tab', isTree = node.kind === 'tree', expanded = open.has(node.id), on = ticked.has(node.id), title = nameOf(node);
      const icon = isTree ? device.icons[node.iconId] : null;
      const look = isTree ? {color: node.color, bold: font(node.nameFontWeight, device.treeNameBoldDefault, 'bold'), italic: font(node.nameFontStyle, device.treeNameItalicDefault, 'italic')} : {};
      const r = UI.row({title, depth, symbol: isTab ? 'page' : isTree ? 'tree' : 'folder', emoji: icon?.emoji, cls: isTab ? 'tab' : 'holder', ...look,
        images: isTab ? [UI.faviconUrl(node.url)] : icon?.data ? ['data:' + icon.mime + ';base64,' + icon.data] : [],
        count: isTab ? null : tabsIn(node), onTap: () => tick(node)});
      const main = r.querySelector('.row-main'), mark = UI.icon(on ? 'select' : 'box');
      mark.classList.add('tick'); main.prepend(mark);
      main.setAttribute('role', 'checkbox'); main.setAttribute('aria-checked', String(on));
      if (node.children?.length) {
        r.classList.remove('no-menu');
        const toggle = UI.iconButton(expanded ? 'down2' : 'right', (expanded ? 'Collapse ' : 'Expand ') + title, 'more');
        toggle.setAttribute('aria-expanded', String(expanded));
        toggle.addEventListener('click', () => { if (expanded) open.delete(node.id); else open.add(node.id); drawInside(); });
        r.append(toggle);
      }
      box.append(r);
      if (expanded) for (const child of node.children) add(child, depth + 1);
    };
    for (const root of roots) add(root, 0);
    if (!roots.length) box.append(UI.create('p', 'empty', 'This session is empty.'));
    $('sessionNote').textContent = ticked.size ? count(tickedTabs(), 'tab') + ' selected'
      : savedWhen(entry) + ' · ' + count(roots.reduce((n, root) => n + tabsIn(root), 0), 'tab');
    $('sessionOpen').disabled = !ticked.size;
    box.scrollTop = scroll;
  }
  const leaveInside = () => { inside = null; globalThis.ArboraDashboardShow('settings'); };
  $('sessionBack').addEventListener('click', leaveInside);
  $('sessionCancel').addEventListener('click', leaveInside);
  $('sessionOpen').addEventListener('click', () => {
    const {entry, ticked} = inside, chosen = chosenParts(), folders = chosen.filter(n => n.kind === 'folder');
    const title = folders.length > 1 ? folders.length + ' folders' : folders.length ? folders[0].name : chosen.length === 1 ? nameOf(chosen[0]) : entry.name;
    void tree.openFrom({title, count: tickedTabs(), asksPlace: folders.length > 0, back: 'session',
      apply: folderId => files({type: 'OPEN_PARTS', id: entry.id, ids: [...ticked], folderId})});
  });

  async function listSessions() {
    const {entries} = await files({type: 'LIST'});
    const box = $('sessionList');
    box.replaceChildren();
    if (!entries.length) box.append(UI.create('p', 'text', 'No saved sessions yet.'));
    for (const entry of entries) {
      const source = {source: 'named', id: entry.id};
      const menu = () => UI.sheet({title: entry.name, columns: 2, items: [
        {label: 'Add to my Trees', icon: 'plus', note: 'Choose what to add. Your tabs stay open.', run: () => void run(() => lookInside(entry))},
        {label: 'Replace all my tabs', icon: 'refresh', danger: true, note: 'Closes every tab on this phone and opens this session instead.', run: () => void run(() => restoreSession(entry))},
        {label: 'Export', icon: 'out', run: () => void run(() => exportSession(source, entry.name))},
        {label: 'Remove', icon: 'trash', danger: true, run: () => void run(async () => {
          if (!await UI.confirm({title: 'Remove this session?', text: entry.name, accept: 'Remove', icon: 'trash', danger: true})) return;
          await files({type: 'REMOVE', id: entry.id}); await listSessions();
        })}]});
      const when = savedWhen(entry);
      box.append(UI.row({title: entry.name, note: entry.automatic ? 'Saved automatically · ' + when : when, onTap: menu, menu}));
    }
  }
  UI.inline($('sessionSaveRow'), close => UI.editRow({label: 'Session name', placeholder: 'Session name', onCancel: close,
    onSave: name => run(async () => { await files({type: 'SAVE', name}); close(); await listSessions(); })}));
  $('sessionExport').addEventListener('click', () => void run(() => exportSession({source: 'active'})));
  $('sessionImport').addEventListener('click', () => $('sessionFile').click());
  $('sessionFile').addEventListener('change', event => void run(async () => {
    const file = event.target.files?.[0];
    if (!file) return;
    try {
      if (file.size > globalThis.ArboraSessionCore.LIMITS.jsonBytes) throw Error('The session file is too large.');
      await replaceWith({source: 'file', canonical: await file.text()}, file.name);
    } finally { event.target.value = ''; }
  }));
  $('sessionRelink').addEventListener('click', () => void run(async () => {
    const found = await review({type: 'PREVIEW_RELINK'});
    if (!found.count) { status('Nothing to relink: no saved tab matches a page that isn’t linked yet.', 'auto', 'no-match'); return; }
    if (!await UI.confirm({title: 'Relink ' + count(found.count, 'tab') + '?', accept: 'Relink', icon: 'link',
      text: 'These saved tabs have the same address as a page open in Vivaldi. No tab is opened, closed or moved.'})) return;
    const result = await review({type: 'RELINK', token: found.token, expectedRevision: found.expectedRevision, confirmed: true});
    await tree.refresh();
    status('Relinked ' + count(result.count, 'tab') + '.', 'auto', 'relink');
  }));
  $('treeReset').addEventListener('click', () => void run(async () => {
    const found = await review({type: 'PREVIEW_BROWSER_RESET'});
    if (found.blocked) { status(found.blocked); return; }
    if (!await UI.confirm({title: 'Reset Tree and rescan?', accept: 'Reset', icon: 'trash', danger: true,
      text: `Vivaldi reports ${count(found.eligible, 'open tab')}. Compare this with the number Vivaldi shows: tabs it doesn’t report are removed from the Tree.\n` +
        `${found.kept} stay in their folders, ${count(found.removed, 'saved tab is', 'saved tabs are')} removed, and Closed Tabs are kept. Arbora saves your session first.`})) return;
    const result = await review({type: 'APPLY_BROWSER_RESET', token: found.token, expectedRevision: found.expectedRevision, confirmed: true});
    await tree.refresh();
    status('Done. The Tree has ' + count(result.count, 'tab') + '.', 'auto', 'reset');
  }));
  const sessions = $('arboraSessionFiles');
  // #70: replace the Trees with what is open in Vivaldi: one Tree, its native stacks as folders.
  async function applyStackImport(found) {
    const result = await review({type: 'APPLY_STACK_IMPORT', token: found.token, expectedRevision: found.expectedRevision,
      confirmed: true, acceptShort: found.short === true});
    if (!sessions.classList.contains('hidden')) await listSessions();
    await tree.reveal([result.treeId]);
    status('Imported ' + count(result.count, 'tab') + ' into “Imported from Vivaldi”.', 'auto', 'stack-import');
  }
  $('stackImport').addEventListener('click', () => void run(async () => {
    const found = await review({type: 'PREVIEW_STACK_IMPORT'});
    if (found.blocked) { status(found.blocked); return; }
    const stacks = found.stacks.map(s => '• ' + s.name + ' (' + s.count + ')').join('\n');
    const text = (found.short ? `Warning: Vivaldi reports only ${count(found.eligible, 'tab')}, but Arbora last saw ${found.lastSeen}. ` +
        'If Vivaldi is still starting, cancel and try again in a minute.\n\n' : '') +
      `Arbora saves your session, then replaces your Trees with one Tree, “Imported from Vivaldi”, holding the ${count(found.eligible, 'open tab')}:\n` +
      (stacks ? stacks + '\n' : 'No native stacks.\n') +
      `${count(found.loose, 'tab')} not in a stack ${found.loose === 1 ? 'goes' : 'go'} directly in the Tree.\n\n` +
      `${count(found.removedTrees, 'Tree')} and ${count(found.removedSaved, 'saved tab')} that ${found.removedSaved === 1 ? 'isn’t' : 'aren’t'} open will be removed. Dynamic ends empty. Closed Tabs are kept.`;
    if (!await UI.confirm({title: found.short ? 'Import only ' + count(found.eligible, 'tab') + '?' : 'Import native stacks?',
      accept: 'Import', icon: 'in', danger: true, text})) return;
    await applyStackImport(found);
  }));
  // #70 first run: a new installation asks once, when Vivaldi has stacks and Arbora holds nothing to lose.
  // An unsettled read (blocked, or far fewer tabs than expected) keeps the offer for the next opening.
  const OFFER = 'arboraAndroidStackOfferV1';
  async function stackOffer() {
    if (!(await chrome.storage.local.get(OFFER))[OFFER]?.pending) return;
    await tree.refresh();
    const found = await review({type: 'PREVIEW_STACK_IMPORT'});
    if (found.blocked || found.short) { globalThis.ArboraDebug?.log('stack-offer-later', {blocked: !!found.blocked, short: found.short}); return; }
    await chrome.storage.local.remove(OFFER);
    globalThis.ArboraDebug?.log('stack-offer', {stacks: found.stacks.length, fresh: found.fresh});
    if (!found.fresh || !found.stacks.length) return;
    const stacks = found.stacks.map(s => '• ' + s.name + ' (' + s.count + ')').join('\n');
    if (!await UI.confirm({title: 'Import your ' + count(found.stacks.length, 'stack') + '?', accept: 'Import', icon: 'in', cancel: 'Not now',
      text: `Vivaldi has native stacks. Arbora can put your ${count(found.eligible, 'open tab')} in one Tree, “Imported from Vivaldi”, with each stack as a folder:\n` +
        stacks + '\n' + `${count(found.loose, 'tab')} not in a stack ${found.loose === 1 ? 'goes' : 'go'} directly in the Tree.\n\n` +
        (found.removedSaved ? `${count(found.removedSaved, 'saved tab')} in Dynamic that ${found.removedSaved === 1 ? 'isn’t' : 'aren’t'} open will be removed. Arbora saves your session first.\n` : '') +
        'Nothing is opened, closed or moved in Vivaldi. You can do this later in Settings › Sessions and Backups › Import native stacks.'})) return;
    await applyStackImport(found);
  }
  void (async () => { if (busy) return; busy = true; try { await stackOffer(); } catch (error) { status(plain(error)); } finally { busy = false; } })();
  new MutationObserver(() => { if (!sessions.classList.contains('hidden')) void listSessions().catch(error => status(plain(error))); })
    .observe(sessions, {attributes: true, attributeFilter: ['class']});

  // ---- opening this page at a given place -----------------------------------------------------
  async function navigationIntent() {
    try {
      const {section} = await request('CONSUME_DASHBOARD_INTENT');
      if (section === 'tree') globalThis.ArboraDashboardShow('tree');
      else if (section) globalThis.ArboraSettingsTab({files: 'sessions', settings: 'list'}[section] || section);
    } catch { /* The page stays where it is. */ }
  }
  if (!popup) {
    chrome.storage.onChanged?.addListener((changes, area) => {
      if (area === 'local' && changes.arboraAndroidDashboardIntentV1?.newValue) void navigationIntent();
    });
    void (async () => {
      try { const current = await chrome.tabs.getCurrent?.(); if (Number.isInteger(current?.id)) await request('REGISTER_DASHBOARD', {tabId: current.id}); } catch { /* not a tab */ }
      await navigationIntent();
    })();
  }
})();
