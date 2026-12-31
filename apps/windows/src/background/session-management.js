import { autoSaveKey, openSessionStore } from '../shared/session-store.js';
import { liveStateFromDocument, matchTreeIcons, replacementNoticeKey } from '../shared/session-recovery.js';
import { replacementState, scopeSession } from '../shared/session-scope.js';
import { timing } from './timing.js';
import { readRestoreMode } from '../shared/debug-settings.js';
import { syncedReplaceWindows } from '../shared/synced-restore.js';

function matchSyncedTreeIcons(trees, icons) {
  const used = Object.create(null);
  function collect(nodes) {
    for (const node of nodes) {
      if (node.iconId && Object.hasOwn(icons, node.iconId)) used[node.iconId] = icons[node.iconId];
      if (node.children) collect(node.children);
    }
  }
  collect(trees);
  return matchTreeIcons(used, { synced: true });
}

import { measure, recoverTrace } from './experiment-timing.js';
import { tabsInOrder } from './tree-operations.js';

const traceReady=recoverTrace().catch(console.error);
const delay=ms=>new Promise(resolve=>setTimeout(resolve,ms));
let busy=false;
chrome.runtime.onMessage.addListener((msg,sender)=>{
  if(sender.tab?.incognito || sender.id!==chrome.runtime.id)return;
  if(msg.type==='arbora-timing-mark' && msg.step==='change4: usable' && measure.id && msg.info?.run===measure.id) {
    measure.point('usable_ms',msg.wall);
    measure.event('panel-first-restored-frame', {panel_id:msg.info.panelId, window_id:msg.info.windowId, visibility:'visible'}, msg.wall);
  }
  if (msg.type === 'arbora-panel-lifecycle' && measure.id && Number.isFinite(msg.wall) && msg.wall >= measure.value('start')) {
    measure.event(msg.step, {panel_id: msg.panelId, window_id: msg.windowId,
      visibility: msg.visibility, reason: msg.reason}, msg.wall);
  }
});
export async function manageSession(action,nativeWindowId,reciprocity) {
  await traceReady;
  if(action.type!=='open-session')return manageStandardSession(action,nativeWindowId,reciprocity);
  if(busy)throw Error('Another restore is in progress.');
  busy=true;
  let tracing=false, verification;
  try {
    const route=await readRestoreMode();
    if(!['demand','bulk'].includes(route))return await manageStandardSession(action,nativeWindowId,reciprocity);
    const store=await openSessionStore();
    try {
      if(action.scope!=='full')return await manageStandardSession(action,nativeWindowId,reciprocity);
    const { filename, sessionId, autoSave } = action;
    const id=action.runId??crypto.randomUUID();
    const probe=Boolean((await chrome.storage.local.get('change4Probe')).change4Probe);
    await measure.start(route,id,action.clickedAt);tracing=true;
    if (action.panelContext) measure.event('panel-at-replace', {panel_id:action.panelContext.id,
      visibility:action.panelContext.visibility, window_id:nativeWindowId, reason:'replace-request'}, action.clickedAt);
    measure.field("auto_save",autoSave);measure.field("parent_run",action.parentRun);
    timing.start('replace',{route,id},action.clickedAt);
    // Debug timing log: the panel starts the run when the user confirms; start here if it didn't.
    if (!timing.active('replace') || timing.elapsed() > 10000) timing.start('replace', { from: 'worker' });
    timing.mark('replace: request received', { filename, autoSave });
    const prepare=async (current) => {
      timing.mark('replace: reading session file');
      const document = await measure.step('read-file',()=>store.readListedSession(filename,measure),undefined,'file_read_ms');
      timing.mark('replace: session file read', { tabs: document.trees.windows.reduce((sum, window) => sum + JSON.stringify(window.trees).split('"kind":"tab"').length - 1, 0) });
      if(document.info.scope!=='full')throw Error('Session scope changed. Reopen the session.');
      if (document.info.sessionId !== sessionId || document.info.trashed) throw new Error('The session was moved or replaced.');
      if (((await chrome.storage.local.get(autoSaveKey))[autoSaveKey] !== false) !== autoSave) {
        throw new Error('Auto Save Sessions changed. Open the session again to confirm.');
      }
      const sourceIds = new Map();
      const icons=await measure.step('icons',()=>matchTreeIcons(document.icons));
      const replacement = await measure.step('prepare-tree',()=>replacementState(document, icons, sourceIds));
      measure.field('expected',replacement.windows.reduce((n,w)=>n+[...tabsInOrder(w.trees)].length,0));
      timing.mark('replace: Trees prepared');
      if (autoSave) {
        try {
          timing.mark('replace: auto-save start');
          await measure.step('safety-copy',()=>store.saveReplacementCopy(current, filename),undefined,'safety_copy_ms'); // #155: the copy being opened stays listed
          timing.mark('replace: auto-save done');
        } catch (error) {
          throw new Error(`Arbora couldn't save what's open, so the session wasn't opened: ${error.message}`, { cause: error });
        }
      }
      return { state: replacement, modified: document.info.modified, sourceIds, document, experiment:{id,route,probe} };
    };
    const result=await measure.step('replace',()=>reciprocity.replaceSession(prepare,task=>{verification=task;}));
    measure.point('durable_ms');
    const after=await reciprocity.snapshot();
    const displays=Object.values(after.tabDisplay);
    const bound=displays.length;
    measure.field('pending',displays.filter(x=>x.pending).length);measure.field('real',displays.filter(x=>!x.pending).length);measure.field('discarded',displays.filter(x=>x.discarded).length);
    measure.field('bound',bound);
    const difference = measure.value('expected') - bound;
    // Verification runs alongside panel rendering and the idle observation, outside the worker queue.
    const timeout=Date.now()+15000;
    while(Date.now()<timeout && (!measure.has('usable_ms') || (probe && !measure.has('activation_ms'))))await delay(100);
    await measure.step('idle-observation',()=>delay(5000));
    if (verification) result.failures += await verification;
    // Preserve the existing total: only count the part of the discrepancy beyond counted failures.
    const additional = Math.abs(difference) - result.failures;
    if (additional > 0) {
      measure.failure('check-bindings', difference > 0 ? 'too-few-bindings' : 'too-many-bindings', {count: additional});
      result.failures += additional;
    }
    timing.end('Change 4 finished',{failures:result.failures});
    await measure.finish(result.failures?'partial':(probe && !measure.has('activation_ms'))?'probe-unverified':'ok');

    if (result.failures) {
      await chrome.storage.local.set({ [replacementNoticeKey]: "Arbora couldn't open or hibernate every tab or close every window." });
    }
    return result;
    } finally {store.close();}
  } catch(error){if(tracing)await measure.finish('failed',error.message);throw error;}
  finally {busy=false;}
}

async function manageStandardSession(action, nativeWindowId, reciprocity) {
  const store = await openSessionStore();
  try {
    if (action.type === 'save-session') {
      const { directory } = await store.configuration();
      if (!directory) throw new Error('Choose a session folder in Settings first.');
      const { scope, name, id } = action;
      const state = await reciprocity.sessionSnapshot();
      if (!name.trim()) throw new Error('Enter a session name.');
      return await store.saveNamed(scopeSession(state, scope, id ?? reciprocity.modelWindow(nativeWindowId)), { scope, name });
    }
    if (action.type === 'save-synced-session') {
      const { directory } = await store.configuration();
      if (!directory) throw new Error('Choose a session folder in Settings first.');
      if (!['full', 'window'].includes(action.scope) || !action.document?.trees?.windows?.length) {
        throw new Error('The synced session is no longer available.');
      }
      if (!action.name?.trim()) throw new Error('Enter a session name.');
      const { document } = action;
      const iconIds = await matchSyncedTreeIcons(document.trees.windows.flatMap(({ trees }) => trees), document.icons ?? {});
      const state = liveStateFromDocument(document, iconIds);
      const scoped = action.scope === 'full' ? state : { windows: [state.windows[0]] };
      return await store.saveNamed(scoped, { scope: action.scope, name: action.name });
    }
    if (action.type === 'save-version') {
      // VR2: Save New Version… saves all open windows (private windows are left out, PW4) under the parent.
      return await store.saveVersion(action.filename, await reciprocity.sessionSnapshot());
    }
    const { filename, sessionId, autoSave } = action;
    // Debug timing log: the panel starts the run when the user confirms; start here if it didn't.
    if (!timing.active('replace') || timing.elapsed() > 10000) timing.start('replace', { from: 'worker' });
    timing.mark('replace: request received', { filename, autoSave });
    const result = await reciprocity.replaceSession(async (current) => {
      timing.mark('replace: reading session file');
      const document = await store.readListedSession(filename);
      timing.mark('replace: session file read', { tabs: document.trees.windows.reduce((sum, window) => sum + JSON.stringify(window.trees).split('"kind":"tab"').length - 1, 0) });
      if (document.info.sessionId !== sessionId || document.info.trashed) throw new Error('The session was moved or replaced.');
      if (((await chrome.storage.local.get(autoSaveKey))[autoSaveKey] !== false) !== autoSave) {
        throw new Error('Auto Save Sessions changed. Open the session again to confirm.');
      }
      const sourceIds = new Map();
      const replacement = replacementState(document, await matchTreeIcons(document.icons), sourceIds);
      timing.mark('replace: Trees prepared');
      if (autoSave) {
        try {
          timing.mark('replace: auto-save start');
          await store.saveReplacementCopy(current, filename); // #155: the copy being opened stays listed
          timing.mark('replace: auto-save done');
        } catch (error) {
          throw new Error(`Arbora couldn't save what's open, so the session wasn't opened: ${error.message}`, { cause: error });
        }
      }
      // Session change 4: Fresh restore (Settings > Behaviour) applies to full sessions only.
      const fresh = document.info.scope === 'full' && await readRestoreMode() === 'fresh';
      timing.mark('replace: restore mode', { mode: fresh ? 'fresh' : 'as-is', scope: document.info.scope });
      return { state: replacement, modified: document.info.modified, sourceIds, fresh };
    });
    if (result.failures) {
      await chrome.storage.local.set({ [replacementNoticeKey]: "Arbora couldn't open or hibernate every tab or close every window." });
    }
    return result;
  } finally {
    store.close();
  }
}

// Session Management Layout ED5 / ED9 New Window: open part of the session being edited in a new window,
// without closing anything. The window joins the live session like any new window (DT1). Excluded items
// aren't opened (NS5). `trees` are in session-file shape; `icons` are the session file's icons (FI5).
export async function openSessionPart({ trees, icons, synced = false }, reciprocity) {
  const document = {
    info: { modified: new Date().toISOString() },
    trees: { windows: [{ id: 'part', order: 0, expanded: true, active: null, excluded: false, trees }] },
    icons: icons ?? {},
  };
  const iconIds = await (synced ? matchSyncedTreeIcons(trees, document.icons) : matchTreeIcons(document.icons));
  const [window] = replacementState(document, iconIds).windows;
  if (synced) {
    let first = true;
    const markUnread = (nodes) => nodes.forEach((node) => {
      if (node.kind === 'tab') {
        node.unread = !first;
        first = false;
      } else markUnread(node.children);
    });
    markUnread(window.trees);
  }
  return reciprocity.run({ type: 'open-trees-window', trees: window.trees, synced });
}

// `placeId`: where a folder goes (5). `session`: the item comes from a saved session, whose icons are this browser's kind.
export async function openSyncedPart({ item, trees, icons = {}, placeId, session = false, merge = false }, nativeWindowId, reciprocity) {
  if (merge && !session && Array.isArray(trees)) {
    if (!trees.length || trees.some(tree => tree?.kind !== 'tree' || tree.isDefault)) throw new Error('Invalid synced Trees.');
    const iconIds = await matchSyncedTreeIcons(trees, icons);
    const document = { trees: { windows: [{ id: 'part', trees }] } };
    const items = replacementState(document, iconIds).windows[0].trees;
    if (!items.length) return;
    return reciprocity.run({type:'open-synced-items', items, merge:true, targetNativeWindowId:nativeWindowId});
  }
  if (!item || !['tree', 'folder'].includes(item.kind)) throw new Error('The synced item is no longer available.');
  const wrapper = item.kind === 'tree' ? item : {
    id: 'synced-folder-root', kind: 'tree', name: item.name, isDefault: false,
    iconId: null, color: null, expanded: true, children: [item],
  };
  const document = {
    info: { modified: new Date().toISOString() },
    trees: { windows: [{ id: 'synced-part', order: 0, expanded: true, active: null, excluded: false, trees: [wrapper] }] },
    icons,
  };
  const [window] = replacementState(document, await (session ? matchTreeIcons(icons) : matchSyncedTreeIcons([wrapper], icons))).windows;
  const namedTrees = window.trees.filter((tree) => !tree.isDefault);
  const items = item.kind === 'folder' ? [namedTrees[0]?.children[0]] : namedTrees;
  return reciprocity.run({ type: 'open-synced-items', items, merge: merge && !session, targetNativeWindowId: nativeWindowId,
    ...(typeof placeId === 'string' && { placeId }) });
}

// Rev.10 Restore… > Replace current session, for a synced device, window, Tree or folder. Same rule as opening a
// saved session (I4/NS5): what's open is saved first when Auto Save Sessions is on, then everything is replaced.
export async function replaceWithSynced({ scope, windows, item, deviceName, icons = {}, autoSave, treeNameBoldDefault, treeNameItalicDefault }, reciprocity) {
  const loaded = syncedReplaceWindows(scope, { windows, item, deviceName });
  const document = { info: { modified: new Date().toISOString() }, trees: { windows: loaded }, icons,
    ...(typeof treeNameBoldDefault === 'boolean' && {treeNameBoldDefault}), ...(typeof treeNameItalicDefault === 'boolean' && {treeNameItalicDefault}) };
  const iconIds = await matchSyncedTreeIcons(loaded.flatMap(({ trees }) => trees), icons);
  const store = await openSessionStore();
  try {
    const result = await reciprocity.replaceSession(async (current) => {
      if (((await chrome.storage.local.get(autoSaveKey))[autoSaveKey] !== false) !== autoSave) {
        throw new Error('Auto Save Sessions changed. Restore again to confirm.');
      }
      const sourceIds = new Map();
      const state = replacementState(document, iconIds, sourceIds);
      if (autoSave) {
        try {
          await store.saveReplacementCopy(current);
        } catch (error) {
          throw new Error(`Arbora couldn't save what's open, so nothing was replaced: ${error.message}`, { cause: error });
        }
      }
      return { state, modified: document.info.modified, sourceIds, fresh: false };
    });
    if (result.failures) {
      await chrome.storage.local.set({ [replacementNoticeKey]: "Arbora couldn't open or hibernate every tab or close every window." });
    }
    return result;
  } finally {
    store.close();
  }
}
