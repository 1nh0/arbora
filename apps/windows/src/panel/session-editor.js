import { windowTitles } from '../shared/live-model.js';
import { defaultSearchOptions, filterLiveState, searchWords } from '../shared/search.js';
import {
  canDelete, changeLine, changesOnly, createMoveFolder, deleteItem, editChanges, editedContents, effectivelyExcluded, expandAll,
  findItem, moveItems, newWindowTrees, renameItem, setExcluded, setExpanded, startEdit, treeView,
} from '../shared/session-edit.js';
import { openSessionStore } from '../shared/session-store.js';
import { editFolderMenu, editTabMenu, editWindowMenu } from './context-menus.js';
import { beginRename, chooseAction, confirmTabAction, copyText, showContextMenu } from './feedback.js';
import { presentLiveState } from './live-layout.js';
import { openPrivateWindow } from '../shared/private-window.js';
import { openMovePicker } from './move-picker.js';
import { renderTreeLayout } from './tree-layout.js';
import { connectTreeDrag } from './tree-drag.js';

const autoTitle = 'Autosaved Session';
export const sessionDisplayName = ({ info }) => info.name || autoTitle;

// ED2: the session search uses the Tree search rules (SE1–SE3) over everything a tab or folder can be found by.
const searchOptions = { ...defaultSearchOptions(), closed: false };

// The session file's icons (FI5) in the shape the Tree rows draw (IC).
function rowIcons(...documents) {
  const icons = new Map();
  for (const document of documents) {
    for (const [key, entry] of Object.entries(document?.icons ?? {})) {
      icons.set(key, entry.emoji !== undefined ? { type: 'emoji', text: entry.emoji } : { type: 'image', ...entry });
    }
  }
  return icons;
}

// What the rows show: excluded is drawn on everything inside an excluded item (ED7, ED9), and ED8 marks.
function displayCopy(document) {
  const copy = structuredClone(document);
  function mark(node, window, ancestors) {
    node.excluded = effectivelyExcluded(window, ancestors, node);
    if (node.change === 'added' || node.change === 'moved') node.mark = node.change === 'added' ? '+' : 'moved';
    if (node.change === 'renamed') node.pathText = node.oldName;
    node.children?.forEach((child) => mark(child, window, [...ancestors, node]));
  }
  for (const window of copy.trees.windows) window.trees.forEach((tree) => mark(tree, window, []));
  return copy;
}

// Session Management Layout ED1–ED13. The Edit view opens a session inside the Session Management panel and
// edits a copy of it; nothing in the browser changes until the user opens something (ED5, ED9).
export function connectSessionEditor({ request, claimEdit, showMessage, openSession, onClose, choosePlace }) {
  const target = document.querySelector('#session-editor');
  const bar = document.querySelector('.edit-bar');
  const back = document.querySelector('#edit-back');
  const title = document.querySelector('#edit-title');
  const search = document.querySelector('#edit-search');
  const changesOption = document.querySelector('.edit-changes');
  const changesBox = document.querySelector('#edit-changes');
  let current = null; // { session, original, edited, parent, icons }
  let opening = false;
  let renaming = false;
  let dirty = false;
  let busy = false;
  let selected;
  let expandForSearch = false;
  let allowPrivate = false;
  let picker;
  const ownWindow = chrome.windows.getCurrent().then(({ id }) => id).catch(() => undefined);
  chrome.extension.isAllowedIncognitoAccess?.().then((allowed) => { allowPrivate = allowed; }, () => {});

  async function useStore(operation) {
    const store = await openSessionStore();
    try {
      return await operation(store);
    } finally {
      store.close();
    }
  }

  async function open(session, parentSession) {
    if (current || opening) return;
    opening = true;
    const name = sessionDisplayName(session);
    try {
      // ED11: claim the one Edit view first; the worker refuses while another window edits.
      const { trashed, sessionId, parentId } = session.info;
      const claim = { name, ...(trashed && { trash: { sessionId, parentId } }) };
      await request({ type: 'begin-edit', ...claim });
      claimEdit(claim);
      try {
        const original = await useStore((store) => store.readListedSession(session.filename));
        const parent = parentSession && await useStore((store) => store.readListedSession(parentSession.filename))
          .catch(() => null);
        current = { session, original, edited: startEdit(original), parent, icons: rowIcons(original, parent) };
      } catch (error) {
        release();
        throw error;
      }
      selected = undefined;
      title.textContent = `Edit "${name}"`;
      search.value = '';
      // ED8: only a version (a full session under its parent, VR1) can show what differs from the parent.
      changesOption.hidden = !current.parent;
      changesBox.checked = false;
      document.body.classList.add('session-editing');
      bar.hidden = false;
      target.hidden = false;
      document.querySelector('.panel-scroll').scrollTop = 0;
      render();
      back.focus();
    } catch (error) {
      showMessage(error.message);
    } finally {
      opening = false;
    }
  }

  function release() {
    claimEdit(null);
    void request({ type: 'end-edit' }).catch(() => {});
  }

  function close() {
    picker?.close();
    current = null;
    release();
    document.body.classList.remove('session-editing');
    bar.hidden = true;
    target.hidden = true;
    target.replaceChildren();
    onClose();
  }

  // ED6: Save writes the session file; the date created stays and the date modified is updated.
  async function save() {
    const { session, original, edited } = current;
    try {
      await useStore((store) => store.saveEdited(session.filename, original.info.sessionId, editedContents(edited)));
      current.original = structuredClone(edited);
      void chrome.runtime.sendMessage({ type: 'session-list-changed' }).catch(() => {});
      return true;
    } catch (error) {
      showMessage(error.message);
      return false;
    }
  }

  async function leave() {
    if (!current || busy) return;
    const changes = editChanges(current.original, current.edited);
    if (!changes.changed) {
      close();
      return;
    }
    busy = true;
    try {
      const choice = await chooseAction({
        title: 'Save Session Changes?',
        text: changeLine(changes),
        choices: [
          { label: 'Save', value: 'save', kind: 'action' },
          { label: 'Cancel', value: 'cancel' },
          { label: 'Continue Editing', value: 'continue' },
        ],
        dismissed: 'continue',
      });
      if (choice === 'cancel' || (choice === 'save' && await save())) close();
    } finally {
      busy = false;
    }
  }

  // ED5 Open: the session being edited replaces what's open (NS5). Unsaved edits are asked about first.
  async function openEdited() {
    if (busy) return;
    busy = true;
    try {
      if (editChanges(current.original, current.edited).changed) {
        const choice = await chooseAction({
          title: 'Open with your unsaved changes?',
          choices: [
            { label: 'Save and Open', value: 'save', kind: 'action' },
            { label: 'Open Last Saved', value: 'last' },
            { label: 'Cancel', value: 'cancel' },
          ],
          dismissed: 'cancel',
        });
        if (choice === 'cancel' || (choice === 'save' && !await save())) return;
      }
      await openSession(current.session);
    } finally {
      busy = false;
    }
  }

  async function openLink(url, active) {
    try {
      if (!await confirmTabAction('Open', 1)) return;
      const windowId = await ownWindow;
      await chrome.tabs.create({ ...(windowId !== undefined && { windowId }), url, active });
    } catch {
      showMessage("Arbora couldn't open the tab.");
    }
  }

  // 5: Open here. A Tree is created in this window, a folder asks where, a tab goes to Dynamic.
  async function openHere(id) {
    try {
      const [part] = newWindowTrees(current.edited, id).filter((tree) => !tree.isDefault);
      const item = part ?? newWindowTrees(current.edited, id)[0].children[0];
      if (!item) return;
      if (item.kind === 'tab') {
        if (await confirmTabAction('Open', 1)) await request({ type: 'open-synced-tabs', tabs: [{ url: item.url, title: item.title, customName: item.customName ?? null }], active: true });
        return;
      }
      const count = [...tabsIn(item)].length;
      if (!await confirmTabAction('Open', count)) return;
      const placeId = item.kind === 'folder' ? await choosePlace?.(`Add "${item.name}" to…`) : undefined;
      if (item.kind === 'folder' && !placeId) return;
      await request({ type: 'open-synced-part', item, icons: current.edited.icons, session: true, ...(placeId && { placeId }) });
    } catch (error) {
      showMessage(error.message);
    }
  }

  function* tabsIn(node) {
    if (node.kind === 'tab') yield node;
    else for (const child of node.children ?? []) yield* tabsIn(child);
  }

  async function openInNewWindow(id) {
    try {
      await request({ type: 'open-session-part', trees: newWindowTrees(current.edited, id), icons: current.edited.icons });
    } catch (error) {
      showMessage(error.message);
    }
  }

  function change(operation) {
    let result;
    try {
      result = operation(current.edited);
    } catch (error) {
      showMessage(error.message);
    }
    render();
    return result;
  }

  // ED4: MO3 uses the whole edited session, even when its visible tree is filtered.
  function pickMoveDestination(id) {
    const { edited, icons } = current;
    const ids = [id];
    picker = openMovePicker({
      ids,
      getSnapshot: () => ({ state: treeView(edited) }),
      getIcons: () => icons,
      createFolder: (targetId) => change((draft) => createMoveFolder(draft, targetId, ids)),
      rename: (folderId, name) => change((draft) => renameItem(draft, folderId, name)),
      move: (targetId) => change((draft) => moveItems(draft, ids, targetId, 'inside')),
      onClose: () => { picker = undefined; },
    });
  }

  const own = (id) => findItem(treeView(current.edited), id)?.node;

  function rename(id, row) {
    const label = (row ?? target.querySelector(`[data-item-id="${CSS.escape(id)}"]`))?.querySelector('.row-title');
    if (!label || renaming) return;
    renaming = true;
    beginRename(label, (name) => {
      try {
        renameItem(current.edited, id, name);
      } catch (error) {
        showMessage(error.message);
      }
    }, () => {
      renaming = false;
      render();
    });
  }

  function showSelected() {
    for (const row of target.querySelectorAll('[data-item-id]')) {
      row.classList.toggle('row-selected', row.dataset.itemId === selected);
    }
  }

  function nodeMenu(event, node) {
    selected = node.id;
    showSelected();
    const { id, kind, isDefault } = node;
    const excluded = Boolean(own(id)?.excluded);
    const common = {
      rename: () => rename(id),
      moveToFolder: () => pickMoveDestination(id),
      toggleExcluded: () => change((edited) => setExcluded(edited, id, !excluded)),
      remove: canDelete(current.edited, id) ? () => change((edited) => deleteItem(edited, id)) : undefined,
      expandAll: () => change((edited) => expandAll(edited, id, true)),
      collapseAll: () => change((edited) => expandAll(edited, id, false)),
      newWindow: () => void openInNewWindow(id),
      openHere: () => void openHere(id),
    };
    if (kind !== 'tab') {
      showContextMenu(event, editFolderMenu(common, { excluded, isDefault, kind }));
      return;
    }
    showContextMenu(event, editTabMenu({
      ...common,
      open: () => void openEdited(),
      openTab: () => void openLink(node.url, true),
      openBackground: () => void openLink(node.url, false),
      openPrivate: () => void openPrivateWindow(node.url)
        .catch(() => showMessage("Arbora couldn't open the private window.")),
      copyLink: () => copyText(node.url, showMessage),
    }, { excluded, allowPrivate, trashed: Boolean(current.session.info.trashed) }));
  }

  function handlers(node) {
    // ED8: rows removed since the parent session are shown for context only.
    if (node.change === 'removed') return { draggable: false };
    const select = () => {
      selected = node.id;
      showSelected();
    };
    return {
      selected: selected === node.id,
      onContextMenu: (event) => nodeMenu(event, node),
      onRename: node.isDefault ? undefined : (row) => rename(node.id, row),
      onSelect: node.kind === 'tab' ? undefined : select,
      onActivate: node.kind === 'tab' ? select : undefined,
      onToggle: (expanded) => {
        try {
          setExpanded(current.edited, node.id, expanded);
        } catch {
          // A removed row (ED8) isn't part of the edited copy.
        }
      },
      draggable: !node.isDefault,
    };
  }

  function windowMenu(window) {
    return (event) => {
      const excluded = Boolean(own(window.id)?.excluded);
      showContextMenu(event, editWindowMenu({
        toggleExcluded: () => change((edited) => setExcluded(edited, window.id, !excluded)),
        remove: () => change((edited) => deleteItem(edited, window.id)),
      }, { excluded }));
    };
  }

  function render() {
    if (!current) return;
    dirty = renaming || dragging();
    if (dirty) return;
    const { edited, parent } = current;
    const words = searchWords(search.value);
    if (words && expandForSearch) {
      // SE3: a new search expands the folders on the path to its matches, once.
      expandForSearch = false;
      for (const { id } of filterLiveState(treeView(edited), words, searchOptions).expansions) {
        try {
          setExpanded(edited, id, true);
        } catch {
          // Only Trees, folders and windows expand.
        }
      }
    }
    const display = displayCopy(changesBox.checked && parent ? changesOnly(parent, edited) : edited);
    const state = { treeNameBoldDefault: display.treeNameBoldDefault, treeNameItalicDefault: display.treeNameItalicDefault, windows: display.trees.windows, closed: { groups: [] } };
    const windowNames = windowTitles(state.windows);
    const context = {
      handlers, windowNames, windowMenu,
      action: (type, id, { expanded }) => {
        if (type === 'expand') setExpanded(current.edited, id, expanded);
      },
    };
    const groupWindows = state.windows.length > 1;
    if (!words) {
      renderTreeLayout(target, { ...presentLiveState(state, current.icons, context), showClosed: false, groupWindows });
      return;
    }
    const found = filterLiveState(state, words, searchOptions);
    const highlight = () => words;
    const shown = presentLiveState({ ...found.state, closed: { groups: [] } }, current.icons, { ...context, highlight, filtered: true });
    renderTreeLayout(target, { ...shown, showClosed: false, groupWindows, noMatches: !found.matches });
  }

  // ED4 / ED13: dragging works inside the Edit view's own tree only (the Trees aren't shown while editing,
  // and another panel's drag never reaches this one).
  const dragging = connectTreeDrag(target, () => ({ ...treeView(current.edited), closed: { groups: [] } }),
    (node) => {
      selected = node.id;
      showSelected();
      return [node.id];
    },
    (ids, id, position) => change((edited) => moveItems(edited, ids, id, position)),
    () => { if (dirty) render(); }, showMessage);

  back.addEventListener('click', () => void leave());
  search.addEventListener('input', () => {
    expandForSearch = true;
    render();
  });
  changesBox.addEventListener('change', render);
  // ED5: Copy Link (Ctrl+C) on the selected tab.
  target.addEventListener('keydown', (event) => {
    if (!current || !(event.ctrlKey && event.key.toLowerCase() === 'c') || renaming) return;
    const node = selected && own(selected);
    if (node?.kind !== 'tab') return;
    event.preventDefault();
    copyText(node.url, showMessage);
  });

  // ED11 / ED12: another window holds the Edit view now (claimed while this panel was reconnecting): close
  // this one without saving and say why.
  function cancel(message) {
    if (!current) return;
    close();
    showMessage(message);
  }

  return { open, cancel, isOpen: () => Boolean(current) };
}
