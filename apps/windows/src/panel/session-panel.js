import { needsConfirmation, readPreferences } from '../shared/settings-preferences.js';
import { folderUnavailable } from '../shared/session-folder.js';
import { autoSaveKey, openSessionStore } from '../shared/session-store.js';
import { bindContextMenu, beginRename, confirmAction, showContextMenu } from './feedback.js';
import { sessionMenu, trashedSessionMenu, trashHeaderMenu } from './context-menus.js';
import { drawIcon } from './icons.js';
import { listSessions, sessionDate, sessionScopes, sessionSummary } from './session-list.js';
import { sessionSaveDialog } from './session-save-dialog.js';
import { compareSessions, versionChangeLine } from '../shared/session-edit.js';
import { createTreeSelection } from './tree-selection.js';

const sortKey = 'sessionSort';
const autoTitle = 'Autosaved Session';
const displayName = ({ info }) => info.name || autoTitle;

export function connectSessionPanel({ request, showMessage, refresh, edit }) {
  const list = document.querySelector('#sessions');
  const search = document.querySelector('#session-search');
  const add = document.querySelector('#session-new');
  const remove = document.querySelector('#session-delete');
  const editButton = document.querySelector('#session-edit');
  const note = document.querySelector('#session-edit-note');
  const sort = document.querySelector('#session-sort');
  const autoSave = document.querySelector('#session-auto-save');
  const selection = createTreeSelection();
  const expanded = new Map();
  let sessions = [];
  let displayed = new Map();
  let dragging;
  let confirmingOpen = false;
  let changing = false;
  let renaming = false;
  let pendingList = null;
  // ED11 / ED12: the worker's Edit view lock, including the session identity for a Trash edit.
  let editLock = null;
  let dismissTrashMenu;
  const lockedElsewhere = () => Boolean(editLock && !editLock.own);
  const emptyTrashLocked = () => Boolean(editLock?.trash);
  const restoreLocked = ({ sessionId }) => {
    const editing = editLock?.trash;
    // Restoring a parent also restores its versions (SM5).
    return editing && (sessionId === editing.sessionId || sessionId === editing.parentId);
  };
  // VR3: the change line of each version, worked out when its parent's versions are shown.
  const versionLines = new Map();
  const pendingLines = new Set();

  async function useStore(operation) {
    const store = await openSessionStore();
    try {
      return await operation(store);
    } finally {
      store.close();
    }
  }

  function report(error) {
    showMessage(error.message);
    if (error.message === folderUnavailable) void refresh();
  }

  function changed() {
    void refresh();
    void chrome.runtime.sendMessage({ type: 'session-list-changed' }).catch(() => {});
  }

  async function mutate(operation) {
    if (changing) return;
    changing = true;
    try {
      await useStore(operation);
      selection.select();
    } catch (error) {
      report(error);
    } finally {
      changing = false;
      changed();
    }
  }

  async function canSave() {
    const { directory, unavailable } = await useStore((store) => store.configuration());
    if (!directory) throw new Error('Choose a session folder in Settings first.');
    if (unavailable || await directory.queryPermission({ mode: 'readwrite' }).catch(() => 'denied') !== 'granted') {
      throw new Error(folderUnavailable);
    }
  }

  async function saveSession(scope, id, name) {
    try {
      await canSave();
      sessionSaveDialog({
        title: scope ? 'Save as Session' : 'Save Open Tabs as Session',
        name, chooseScope: !scope, showMessage: report,
        async save(name, selectedScope) {
          await request({ type: 'save-session', scope: scope ?? selectedScope, id, name });
          changed();
        },
      });
    } catch (error) {
      report(error);
    }
  }

  async function saveSyncedSession(document, scope, name) {
    try {
      await canSave();
      sessionSaveDialog({
        title: 'Save as Session', name, showMessage: report,
        async save(sessionName) {
          await request({ type: 'save-synced-session', document, scope, name: sessionName });
          changed();
        },
      });
    } catch (error) {
      report(error);
    }
  }

  async function open(session) {
    if (confirmingOpen || session.info.trashed) return;
    if (lockedElsewhere()) {
      // ED12: double-click and Open do nothing while another window edits a session.
      showMessage(`Finish editing "${editLock.name}" first.`);
      return;
    }
    confirmingOpen = true;
    try {
      const enabled = (await chrome.storage.local.get(autoSaveKey))[autoSaveKey] !== false;
      const count = session.info.summary?.tabs ?? 0;
      const tabCount = session.info.scope !== 'full' && needsConfirmation('restore', count, await readPreferences()) ? count : 0;
      const safetyNote = enabled ? "What's open now will be saved and can be restored from the Auto Saved files."
        : "What's open now will be closed and won't be saved, because Auto Save Sessions is off.";
      if (!await confirmAction({
        title: `Replace all open windows with ${displayName(session)}?`, // NS5 wording, without quotation marks
        text: tabCount ? `This restores ${tabCount} ${tabCount === 1 ? 'tab' : 'tabs'}. ${safetyNote}` : safetyNote,
        action: tabCount ? `Replace with ${tabCount} ${tabCount === 1 ? 'Tab' : 'Tabs'}` : 'Replace', destructive: !enabled,
      })) return;
      // Debug timing log (measurement build): start the timer at the user's confirmation.
      void chrome.runtime.sendMessage({ type: 'arbora-timing-start', kind: 'replace', clickedAt: Date.now(),
        info: { from: 'panel', session: displayName(session) } }).catch(() => {});
      await request({ type: 'open-session', scope: session.info.scope, clickedAt: Date.now(), runId: crypto.randomUUID(), filename: session.filename, sessionId: session.info.sessionId, autoSave: enabled });
    } catch (error) {
      report(error);
    } finally {
      confirmingOpen = false;
    }
  }

  function duplicate(session) {
    void canSave().then(() => sessionSaveDialog({
      title: 'Duplicate as New Session', showMessage: report,
      async save(name) {
        const order = sort.value === 'manual' ? manualOrder() : undefined;
        await useStore((store) => store.duplicate(session.filename, name, order));
        changed();
      },
    })).catch(report);
  }

  const manualOrder = () => listSessions(sessions, 'manual').roots.map(({ filename }) => filename);

  function move(filename, target, after = false) {
    if (filename === target) return;
    const order = manualOrder().filter((name) => name !== filename);
    const at = target ? order.indexOf(target) + Number(after) : 0;
    order.splice(at, 0, filename);
    void mutate((store) => store.reorder(order));
  }

  // NS6 / VR2 / FB2: Rename on a named parent session (not a version, a safety copy or a Trash row).
  function rename(session) {
    const entry = displayed.get(session.filename);
    const title = entry?.querySelector('.session-details > strong');
    if (!title || renaming) return;
    renaming = true;
    entry.draggable = false;
    const input = () => entry.querySelector('.inline-rename');
    beginRename(title, (name) => {
      if (!name.trim()) showMessage('Enter a session name.');
      else void mutate((store) => store.rename(session.filename, name));
    }, () => {
      renaming = false;
      entry.draggable = sort.value === 'manual';
      if (pendingList) {
        const listed = pendingList;
        pendingList = null;
        api.showSessions(listed);
      }
    });
    // The text box sits inside the row button: keep its clicks and keys from selecting or opening the row.
    for (const type of ['click', 'dblclick', 'mousedown', 'keydown', 'keyup']) {
      input()?.addEventListener(type, (event) => event.stopPropagation());
    }
  }

  const trash = (filenames, action) => mutate((store) => store.changeTrash(filenames, action));

  async function deletePermanently(filenames, session) {
    if (await confirmAction({
      title: session ? `Permanently delete "${displayName(session)}"?` : 'Empty Trash?',
      text: session ? 'This permanently deletes the session and any versions in the Trash.' : 'This permanently deletes all sessions in the Trash.',
      action: session ? 'Delete' : 'Empty Trash', destructive: true,
    }) && (session || !emptyTrashLocked())) await trash(filenames, 'delete');
  }

  function syncSelection() {
    for (const [filename, row] of displayed) {
      const selected = selection.ids.has(filename);
      row.classList.toggle('session-selected', selected);
      row.firstElementChild?.setAttribute('aria-pressed', String(selected));
    }
    const locked = lockedElsewhere();
    remove.disabled = locked || ![...selection.ids].some((filename) => displayed.has(filename) &&
      !sessions.find((session) => session.filename === filename)?.info.trashed);
    // PN1: ✎ is greyed unless exactly one session is selected (and, ED11, while another window edits).
    const chosen = [...selection.ids].filter((filename) => displayed.has(filename));
    editButton.disabled = locked || chosen.length !== 1;
  }

  // ED1 / SM1 / SM5: open the Edit view. A version is edited with its parent at hand (ED8).
  function editSession(session) {
    if (lockedElsewhere()) return;
    const parent = session.info.parentId &&
      sessions.find(({ info }) => info.sessionId === session.info.parentId && info.parentId === null);
    void edit(session, parent || undefined);
  }

  // VR2: Save New Version… saves all open windows as a new version under this parent session.
  async function saveVersion(session) {
    try {
      await canSave();
      await request({ type: 'save-version', filename: session.filename });
      expanded.set('versions:' + session.info.sessionId, true);
      changed();
    } catch (error) {
      report(error);
    }
  }

  function menu(event, session, sortable) {
    const { info, filename } = session;
    if (!selection.ids.has(filename)) selection.select({ kind: 'session', id: filename });
    syncSelection();
    // ED11: while another window edits, these are greyed for every session.
    const unlocked = (run) => (lockedElsewhere() ? undefined : run);
    const edit = unlocked(() => editSession(session));
    if (info.trashed) {
      dismissTrashMenu = showContextMenu(event, trashedSessionMenu({
        edit,
        restore: restoreLocked(info) ? undefined : () => {
          if (!restoreLocked(info)) void trash([filename], 'restore');
        },
        remove: unlocked(() => void deletePermanently([filename], session)),
      }));
      return;
    }
    showContextMenu(event, sessionMenu({
      open: () => void open(session),
      save: () => void saveSession(),
      edit,
      saveVersion: () => void saveVersion(session),
      duplicate: unlocked(() => duplicate(session)),
      rename: unlocked(() => rename(session)),
      move: sortable ? () => move(filename) : undefined,
      remove: unlocked(() => trash([filename], 'trash')),
    }, {
      canVersion: info.fileType === 'named' && info.scope === 'full' && !info.parentId,
      canRename: info.fileType === 'named' && !info.parentId,
      manual: sort.value === 'manual',
    }));
  }

  // VR3: worked out from the two files when the versions are shown (versions are full copies, VR1), not stored.
  const lineKey = (parent, version) => [parent.filename, parent.info.modified, version.filename, version.info.modified].join('\n');
  function versionLine(parent, version) {
    const key = lineKey(parent, version);
    if (versionLines.has(key) || pendingLines.has(key)) return versionLines.get(key);
    pendingLines.add(key);
    void useStore(async (store) => {
      const [before, after] = [await store.readListedSession(parent.filename), await store.readListedSession(version.filename)];
      return versionChangeLine(compareSessions(before, after));
    }).catch(() => '').then((line) => {
      pendingLines.delete(key);
      versionLines.set(key, line);
      if (!renaming) render();
    });
  }

  function infoLines(info, label, changes) {
    const lines = document.createElement('span');
    lines.className = 'session-details';
    if (label) {
      const title = document.createElement('strong');
      title.textContent = label;
      lines.append(title);
    }
    if (info) {
      const counts = document.createElement('span');
      counts.textContent = sessionSummary(info.summary);
      const date = document.createElement('time');
      date.dateTime = sort.value === 'modified' ? info.modified : info.created;
      date.textContent = sessionDate(date.dateTime);
      lines.append(counts);
      if (changes) lines.append(Object.assign(document.createElement('span'), { className: 'session-changes', textContent: changes }));
      lines.append(date);
    }
    return lines;
  }

  function iconFor(scope) {
    const icon = document.createElement('span');
    icon.dataset.icon = sessionScopes[scope][1];
    drawIcon(icon, icon.dataset.icon);
    return icon;
  }

  function row(session, { sortable = false, hideName = false, changes } = {}) {
    const { filename, info } = session;
    const container = document.createElement('div');
    container.className = 'session-entry';
    container.dataset.sessionFile = filename;
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'session-row';
    button.append(iconFor(info.scope), infoLines(info, hideName ? '' : displayName(session), changes));
    button.addEventListener('click', (event) => {
      const node = { kind: 'session', id: filename };
      if (event.ctrlKey || event.shiftKey) selection.modify(node, event, [...displayed.keys()], 'session-list');
      else selection.select(node, true, 'session-list');
      syncSelection();
    });
    button.addEventListener('dblclick', () => void open(session));
    bindContextMenu(container, (event) => menu(event, session, sortable));
    container.append(button);
    displayed.set(filename, container);
    if (sort.value === 'manual' && sortable) {
      container.draggable = true;
      container.addEventListener('dragstart', (event) => {
        dragging = filename;
        event.dataTransfer.setData('text/plain', 'Arbora session');
        event.dataTransfer.effectAllowed = 'move';
      });
      container.addEventListener('dragend', () => { dragging = undefined; });
      container.addEventListener('dragover', (event) => {
        if (dragging && dragging !== filename) event.preventDefault();
      });
      container.addEventListener('drop', (event) => {
        if (!dragging || dragging === filename) return;
        event.preventDefault();
        const box = container.getBoundingClientRect();
        move(dragging, filename, event.clientY >= box.top + box.height / 2);
        dragging = undefined;
      });
    }
    return container;
  }

  function group(key, label, info, children, { open = false, onMenu } = {}) {
    const section = document.createElement('section');
    section.className = 'session-group';
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'session-row session-group-toggle';
    const showing = expanded.get(key) ?? open;
    const arrow = document.createElement('span');
    arrow.className = 'session-arrow';
    arrow.setAttribute('aria-hidden', 'true');
    button.setAttribute('aria-expanded', String(showing));
    button.append(arrow, infoLines(info, label));
    button.addEventListener('click', () => {
      expanded.set(key, !showing);
      render();
      [...list.querySelectorAll('.session-group-toggle')].find((el) => el.dataset.group === key)?.focus();
      void refresh();
    });
    button.dataset.group = key;
    const openMenu = (event) => {
      event.preventDefault();
      onMenu?.(event);
    };
    if (onMenu) bindContextMenu(button, openMenu);
    else button.addEventListener('contextmenu', openMenu);
    section.append(button);
    if (showing) {
      const content = document.createElement('div');
      content.className = 'session-group-items';
      content.append(...children());
      section.append(content);
    }
    return section;
  }

  function render() {
    displayed = new Map();
    const { roots, versions, auto, trash: trashed } = listSessions(sessions, sort.value);
    const query = search.value.trim().toLocaleLowerCase();
    const matches = ({ info }) => info.name.toLocaleLowerCase().includes(query);
    const named = roots.filter((session) => matches(session) || versions.get(session.filename)?.some(matches));
    function namedRow(session) {
      const entry = row(session, { sortable: true });
      const children = versions.get(session.filename);
      if (!children?.length) return entry;
      const key = 'versions:' + session.info.sessionId; // kept across a rename (VR2)
      const showing = expanded.get(key) ?? Boolean(query);
      const toggle = document.createElement('button');
      toggle.className = 'session-version-toggle';
      toggle.setAttribute('aria-label', 'Versions');
      toggle.setAttribute('aria-expanded', String(showing));
      toggle.append(Object.assign(document.createElement('span'), { className: 'session-arrow' }));
      toggle.addEventListener('click', () => {
        expanded.set(key, !showing);
        render();
        displayed.get(session.filename)?.querySelector('.session-version-toggle')?.focus();
        void refresh();
      });
      entry.append(toggle);
      const wrapper = document.createElement('div');
      wrapper.append(entry);
      if (showing) {
        const items = document.createElement('div');
        items.className = 'session-group-items';
        // VR2 / VR3: each version shows its summary, its changes against the parent and its date (no name).
        items.append(...children.filter(matches).map((child) =>
          row(child, { hideName: true, changes: versionLine(session, child) ?? ' ' })));
        wrapper.append(items);
      }
      return wrapper;
    }
    const nodes = [];
    if (sort.value === 'type') {
      for (const [scope, [label]] of Object.entries(sessionScopes)) {
        const groupSessions = named.filter(({ info }) => info.scope === scope);
        if (groupSessions.length) nodes.push(group(scope, label, null, () => groupSessions.map(namedRow), { open: true }));
      }
    } else nodes.push(...named.map(namedRow));
    nodes.push(group('autosaved', 'Autosaved Sessions', auto[0]?.info, () => auto.filter(matches)
      .map((session) => row(session, { hideName: true }))));
    nodes.push(group('trash', '🗑 Trash', null, () => trashed.filter(matches).map((session) => row(session)), {
      onMenu: (event) => {
        dismissTrashMenu = showContextMenu(event, trashHeaderMenu(trashed.length && !emptyTrashLocked()
          ? () => void deletePermanently(trashed.map(({ filename }) => filename)) : undefined));
      },
    }));
    list.replaceChildren(...nodes);
    for (const filename of selection.ids) if (!displayed.has(filename)) selection.ids.delete(filename);
    syncSelection();
  }

  function applyPreferences(values) {
    autoSave.checked = values[autoSaveKey] !== false;
    sort.value = [...sort.options].some((option) => option.value === values[sortKey]) ? values[sortKey] : 'created';
    render();
  }
  autoSave.addEventListener('change', () => void chrome.storage.local.set({ [autoSaveKey]: autoSave.checked }).catch(report));
  sort.addEventListener('change', () => {
    render();
    void chrome.storage.local.set({ [sortKey]: sort.value }).catch(report);
  });
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && (changes[autoSaveKey] || changes[sortKey])) {
      applyPreferences({
        [autoSaveKey]: changes[autoSaveKey] ? changes[autoSaveKey].newValue : autoSave.checked,
        [sortKey]: changes[sortKey] ? changes[sortKey].newValue : sort.value,
      });
    }
  });
  void chrome.storage.local.get([autoSaveKey, sortKey]).then(applyPreferences).catch(report);
  search.addEventListener('input', render);
  add.addEventListener('click', () => void saveSession());
  remove.addEventListener('click', () => void trash(sessions.filter(({ filename, info }) =>
    selection.ids.has(filename) && !info.trashed).map(({ filename }) => filename), 'trash'));
  editButton.addEventListener('click', () => {
    const [filename] = [...selection.ids].filter((name) => displayed.has(name));
    const session = sessions.find((entry) => entry.filename === filename);
    if (session && !editButton.disabled) editSession(session);
  });
  render();
  const api = {
    saveSession,
    saveSyncedSession,
    openSession: open,
    // ED11: another window's Edit view shows a note here and greys the editing actions.
    setEditLock(lock) {
      if (editLock?.trash || lock?.trash) {
        dismissTrashMenu?.();
        dismissTrashMenu = undefined;
      }
      editLock = lock;
      note.hidden = !lockedElsewhere();
      note.textContent = lockedElsewhere() ? `Editing "${lock.name}" in another window.` : '';
      syncSelection();
    },
    showSessions(listed) {
      if (renaming) { pendingList = listed; return; }
      if (JSON.stringify(listed) === JSON.stringify(sessions)) return;
      sessions = listed;
      render();
    },
  };
  return api;
}
