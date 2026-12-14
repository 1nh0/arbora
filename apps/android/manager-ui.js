/* Full Dashboard controller: settings, session files and launch diagnostics only here. */
'use strict';
(()=>{
 const $=id=>document.getElementById(id),create=(tag)=>document.createElement(tag);
 const tree=ManagerTreeUI.mount({onState:data=>updateMode(data.mode)});
 const request=tree.request;
 const modeStatus=message=>{$('managerModeStatus').textContent=message;};
  function updateMode(mode) {
    const radios = [...document.querySelectorAll('input[name=dashboardOpeningMode]')];
    radios.forEach(radio => {radio.checked = radio.value === mode.launchMode;});
    const expected = mode.launchMode === 'popup' ? 'quick-popup.html' : '';
    const actual = mode.actualPopup;
    const matches = typeof actual === 'string' &&
      (expected === '' ? actual === '' : actual === expected || actual.endsWith('/' + expected));
    modeStatus((mode.launchMode === 'popup' ? 'Quick Tab Manager' : 'Full Dashboard') +
      ' preference saved. ' + (matches ? 'Browser action matches.' : 'Browser action not independently confirmed.'));
  }
  document.querySelectorAll('input[name=dashboardOpeningMode]').forEach(radio => {
    radio.addEventListener('change',async () => {
      if (!radio.checked) return;
      modeStatus('Applying dashboard opening mode…');
      try { updateMode(await request('SET_MODE',{mode:radio.value})); }
      catch (error) { modeStatus(error.message); }
    });
  });
  $('managerOpenTab').addEventListener('click',async () => {
    try {
      await request('OPEN_DASHBOARD');
    } catch (_) { modeStatus('Could not open the full dashboard tab.'); }
  });
  const filesBody = $('arboraFilesActions');
  const filesStatus = $('arboraFilesStatus');
  const fileOperation = operation => request('SESSION_FILES', {operation});
  const nativeReview = operation => request('NATIVE_REVIEW', {operation});
  let fileBusy = false;
  async function fileAction(task) {
    if (fileBusy) return;
    fileBusy = true;
    filesStatus.textContent = '';
    try { await task(); }
    catch (error) { filesStatus.textContent = error.message; }
    finally { fileBusy = false; }
  }
  function fileButton(label, task, disabled = false) {
    const button = create('button');
    button.className = 'secondary';
    button.type = 'button';
    button.textContent = label;
    button.disabled = disabled;
    button.addEventListener('click', () => { void fileAction(task); });
    return button;
  }
  function fileText(text) {
    const paragraph = create('p');
    paragraph.textContent = text;
    return paragraph;
  }
  async function exportSession(source) {
    const file = await fileOperation({type:'EXPORT', ...source});
    const url = URL.createObjectURL(new Blob([file.canonical], {type:'application/json'}));
    const link = create('a');
    link.href = url; link.download = file.name;
    document.body.append(link); link.click(); link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
    filesStatus.textContent = 'Export requested. Check your Downloads for completion.';
  }
  async function previewReplacement(source) {
    const next = await fileOperation({type:'PREVIEW', ...source});
    filesBody.replaceChildren(
      fileText(`Replace the active Tree with ${next.folders} folders, ${next.active} active tabs and ${next.closed} closed tabs?`),
      fileText('Arbora keeps the previous Tree for rollback. Current browser tabs remain open.'),
      fileButton('Replace active Tree', async () => {
        await fileOperation({type:'REPLACE', ...source, expectedRevision:next.expectedRevision, confirmed:true});
        await tree.refresh();
        await showSessionFiles();
        filesStatus.textContent = 'Session loaded.';
      }),
      fileButton('Back', showSessionFiles)
    );
  }
  async function previewNative(applyStructure) {
    const preview = await nativeReview({type:applyStructure ? 'PREVIEW_STRUCTURE' : 'PREVIEW_RELINK'});
    filesBody.replaceChildren(fileText(applyStructure
      ? `${preview.count} tabs can be moved into folders that copy Vivaldi's native stacks. Vivaldi reported ${preview.observedTabs} open tabs.`
      : `${preview.count} observed tabs match individual Arbora records by exact URL.`),
      fileText('Vivaldi on Android may not report every tab; unreported tabs simply stay where they are. Linked tabs match exactly; others only by a URL that appears once. This opens, closes and regroups no browser tabs.'));
    if (applyStructure) {
      const list = create('ul');
      for (const group of preview.groups) {
        const item = create('li'); item.textContent = `${group.name} (${group.count})`; list.append(item);
      }
      filesBody.append(list);
    }
    filesBody.append(fileButton(applyStructure ? 'Move matching tabs into folders' : 'Relink matching tabs', async () => {
      const result = await nativeReview({type:applyStructure ? 'IMPORT_STRUCTURE' : 'RELINK',
        token:preview.token, expectedRevision:preview.expectedRevision, confirmed:true});
      await tree.refresh(); await showSessionFiles();
      filesStatus.textContent = `${result.count} matching tabs updated in Arbora.`;
    }, !preview.count), fileButton('Back', showSessionFiles));
  }
  async function previewInboxCleanup() {
    const preview = await nativeReview({type:'PREVIEW_INBOX_CLEANUP'});
    filesBody.replaceChildren(
      fileText(`${preview.count} possible duplicate Inbox entries.`),
      fileText('Review each group. Vivaldi may hide some tabs, so entries with the same address can still represent separate tabs. Arbora keeps a rollback copy. This only removes selected saved Inbox entries.'));
    const selected = new Set(), inputs = [];
    const apply = fileButton('Remove selected Inbox entries', async () => {
      const result = await nativeReview({type:'APPLY_INBOX_CLEANUP', groupKeys:[...selected],
        token:preview.token, expectedRevision:preview.expectedRevision, confirmed:true});
      await tree.refresh();
      await showSessionFiles();
      filesStatus.textContent = `Removed ${result.count} saved Inbox entries. Restore previous Tree is available.`;
    }, true);
    const list = create('ul');
    for (const group of preview.groups) {
      const item = create('li'), label = create('label'), pick = create('input');
      pick.type = 'checkbox';
      inputs.push([pick, group.key]);
      pick.addEventListener('change', () => {
        if (pick.checked) selected.add(group.key); else selected.delete(group.key);
        apply.disabled = !selected.size;
      });
      label.append(pick, document.createTextNode(` ${group.count} possible duplicates, ${group.observed} observed: ${group.url}`));
      item.append(label); list.append(item);
    }
    if (inputs.length) filesBody.append(fileButton('Select all suggestions', () => {
      for (const [pick, key] of inputs) { pick.checked = true; selected.add(key); }
      apply.disabled = false;
    }));
    filesBody.append(list, apply, fileButton('Back', showSessionFiles));
  }
  async function previewBrowserReset() {
    const preview = await nativeReview({type:'PREVIEW_BROWSER_RESET'});
    filesBody.replaceChildren(
      fileText(`Vivaldi exposed ${preview.observed} tabs to Arbora. ${preview.eligible} can be included in the rebuilt Tree.`),
      fileText(`${preview.excluded} dashboard or otherwise excluded tabs. ${preview.pending} tabs without a settled, supported address.`),
      fileText(`Keep ${preview.kept} matched entries in their folders, remove ${preview.removed} saved entries without a current match, and keep ${preview.closed} Closed Tabs entries. New entries go to Inbox.`),
      fileText('Compare the observed count with Vivaldi before confirming. Restored or dormant tabs may be missing. Folder structure and native tabs stay intact. Restore previous Tree can undo the reset.'));
    if (preview.blocked) filesBody.append(fileText(preview.blocked));
    filesBody.append(fileButton('Confirm reset and rescan', async () => {
      const result = await nativeReview({type:'APPLY_BROWSER_RESET', token:preview.token,
        expectedRevision:preview.expectedRevision, confirmed:true});
      await tree.refresh();
      await showSessionFiles();
      filesStatus.textContent = `Reset complete. Rebuilt ${result.count} saved entries from ${result.observed} observed browser tabs. Kept ${result.closed} Closed Tabs entries.`;
    }, !!preview.blocked), fileButton('Back', showSessionFiles));
  }
  async function showSessionFiles() {
    const library = await fileOperation({type:'LIST'});
    const chooser = create('input');
    chooser.type = 'file'; chooser.accept = 'application/json,.json'; chooser.hidden = true;
    chooser.addEventListener('change', () => void fileAction(async () => {
      const file = chooser.files?.[0];
      if (!file) return;
      if (file.size > globalThis.ArboraSessionCore.LIMITS.jsonBytes) throw Error('The session file is too large.');
      await previewReplacement({source:'file',canonical:await file.text()});
    }));
    const named = create('form'),label = create('label'),name = create('input'),save = create('button');
    label.textContent = 'Snapshot name';
    name.type = 'text'; name.maxLength = 128; name.required = true;
    save.type = 'submit'; save.className='secondary'; save.textContent='Save named copy';
    label.append(name); named.append(label,save);
    named.addEventListener('submit', event => {
      event.preventDefault();
      void fileAction(async () => {
        await fileOperation({type:'SAVE',name:name.value});
        await showSessionFiles();
        filesStatus.textContent = 'Named copy saved.';
      });
    });
    filesBody.replaceChildren(named,
      fileButton('Export active session', () => exportSession({source:'active'})),
      fileButton('Import Arbora session', () => chooser.click()), chooser);
    if (library.rollback) filesBody.append(fileButton('Restore previous Tree', () => previewReplacement({source:'rollback'})));
    const list = create('ul');
    for (const entry of library.entries) {
      const item = create('li');
      item.append(fileText(entry.name), fileButton('Open', () => previewReplacement({source:'named',id:entry.id})),
        fileButton('Export', () => exportSession({source:'named',id:entry.id})), fileButton('Remove', async () => {
          if (!window.confirm('Remove this named copy?')) return;
          await fileOperation({type:'REMOVE',id:entry.id}); await showSessionFiles();
        }));
      list.append(item);
    }
    filesBody.append(list,
      fileButton('Reset Tree and rescan', previewBrowserReset),
      fileButton('Review possible Inbox duplicates', previewInboxCleanup),
      fileButton('Review observed tabs for relinking', () => previewNative(false)),
      fileButton('Import native stacks as folders', () => previewNative(true)));
  }
  const loadFiles = fileButton('Manage session files', showSessionFiles);
  filesBody.append(loadFiles);
  async function navigationIntent(){
    try{const data=await request('CONSUME_DASHBOARD_INTENT');if(!data.section)return;
      if(['files','diagnostics','settings'].includes(data.section)){
        globalThis.ArboraSettingsTab?.(data.section==='files'?'storage':data.section==='diagnostics'?'diagnostics':'appearance');return;}
      document.querySelector(`button[data-view="${data.section}"]`)?.click();
    }catch{ /* No automatic file selection or restore. */ }
  }
  chrome.storage.onChanged?.addListener((changes,area)=>{
    if(area==='local' && changes.arboraAndroidDashboardIntentV1?.newValue)void navigationIntent();
  });
  // 0.9.2: the Dashboard launch diagnostics card was removed; its counters are in the Diagnostics export.
  (async()=>{
    try{const current=await chrome.tabs.getCurrent?.();if(Number.isInteger(current?.id))await request('REGISTER_DASHBOARD',{tabId:current.id});}catch{}
    await navigationIntent();
  })();
})();

