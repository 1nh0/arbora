import { findItem, moveSources, planMove } from '../shared/tree-actions.js';
import { windowTitles } from '../shared/live-model.js';
import { beginRename } from './feedback.js';
import { presentLiveState } from './live-layout.js';
import { renderTreeLayout } from './tree-layout.js';

function button(label, run) {
  const button = document.createElement('button');
  button.type = 'button';
  button.textContent = label;
  button.addEventListener('click', run);
  return button;
}

// `place`: choose where a folder from Synced tabs or a session goes (5), {title, action}: any Tree or folder
// in this window, no New folder button.
export function openMovePicker({ ids, getSnapshot, getIcons, createFolder, rename, move, onClose, place }) {
  const dialog = document.createElement('dialog');
  dialog.className = 'confirmation move-picker';
  const heading = document.createElement('h2');
  heading.textContent = place ? place.title : ids.length > 1 ? `Move ${ids.length} tabs to…` : 'Move to…';
  dialog.setAttribute('aria-label', heading.textContent);
  const search = document.createElement('input');
  search.type = 'search';
  search.placeholder = 'Search folders';
  search.setAttribute('aria-label', search.placeholder);
  search.autofocus = true;
  const list = document.createElement('div');
  list.className = 'move-destinations';
  const create = button('New folder here', addFolder);
  const actions = document.createElement('div');
  actions.className = 'confirmation-actions';
  const cancel = button('Cancel', () => dialog.close());
  const confirm = button(place ? place.action : 'Move', submit);
  create.hidden = Boolean(place);
  confirm.className = 'action';
  actions.append(cancel, confirm);
  dialog.append(heading, search, list, create, actions);
  document.body.append(dialog);

  const expanded = new Map();
  let chosen;
  let creating = false;
  let editing = false;

  function submit() {
    if (confirm.disabled) return;
    move(chosen);
    dialog.close();
  }

  function allowed(id, extraDepth = 0) {
    const { state, currentWindow } = getSnapshot();
    if (place) {
      const item = findItem(state, id);
      return Boolean(item && item.node !== item.window && item.node.kind !== 'tab' && (currentWindow == null || item.window.id === currentWindow));
    }
    return planMove(moveSources(state, ids), findItem(state, id), 'inside', extraDepth).allowed;
  }

  function showChoice() {
    for (const row of list.querySelectorAll('[data-item-id]')) {
      const selected = row.dataset.itemId === chosen;
      row.classList.toggle('row-selected', selected);
      row.querySelector('.row-title').setAttribute('aria-pressed', String(selected));
    }
    confirm.disabled = !chosen || !allowed(chosen) || creating;
    create.disabled = confirm.disabled || !allowed(chosen, 1);
  }

  function draw() {
    if (editing || !dialog.open) return;
    const { state, currentWindow } = getSnapshot();
    const word = search.value.trim().toLocaleLowerCase();
    const source = moveSources(state, ids);
    const names = windowTitles(state.windows);
    function filter(node) {
      const children = node.children.filter((child) => child.kind === 'folder').map(filter).filter(Boolean);
      if (word && !node.name.toLocaleLowerCase().includes(word) && !children.length) return;
      return { ...node, children, expanded: Boolean(word) || (expanded.get(node.id) ?? node.expanded) };
    }
    const windows = state.windows.map((win) => ({
      ...win, active: null, expanded: Boolean(word) || (expanded.get(win.id) ?? true),
      trees: win.trees.map(filter).filter(Boolean),
    })).filter(({ trees }) => trees.length);
    const focused = document.activeElement;
    const focusedId = focused.closest('[data-item-id]')?.dataset.itemId;
    function select(id, finish) {
      if (creating || editing || !allowed(id)) return;
      chosen = id;
      showChoice();
      if (finish) submit();
    }
    const shown = presentLiveState({ ...state, windows, closed: { groups: [] } }, getIcons(), {
      currentWindow, filtered: true, windowNames: names,
      action: (_type, id, value) => expanded.set(id, value.expanded),
      handlers(node) {
        const { id } = node;
        const disabled = !allowed(id);
        return {
          destination: true, count: null, selected: id === chosen, hibernated: disabled,
          onActivate(event) {
            if (!event.target.closest('button')) select(id, event.key === 'Enter');
          },
          onRename: () => select(id, true),
          onToggle: (value) => expanded.set(id, value),
        };
      },
    });
    shown.windows.forEach((window) => { window.count = undefined; });
    renderTreeLayout(list, { ...shown, showClosed: false, groupWindows: state.windows.length > 1 });
    showChoice();
    if (focusedId) list.querySelector(`[data-item-id="${CSS.escape(focusedId)}"] .row-title`)?.focus();
  }

  async function addFolder() {
    const parent = chosen;
    creating = true;
    showChoice();
    const id = await createFolder(parent);
    creating = false;
    if (!dialog.open) return;
    if (id) {
      chosen = id;
      const { state } = getSnapshot();
      for (let item = findItem(state, parent); item; item = item.parent && findItem(state, item.parent.id)) {
        expanded.set(item.node.id, true);
      }
      search.value = '';
    }
    draw();
    if (!id) return;
    const label = list.querySelector(`[data-item-id="${CSS.escape(id)}"] .row-title`);
    if (!label) return;
    editing = true;
    showChoice();
    beginRename(label, (name) => rename(id, name), () => {
      editing = false;
      draw();
    });
    list.querySelector('.inline-rename')?.scrollIntoView({ block: 'nearest' });
  }

  search.addEventListener('input', draw);
  search.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && !event.isComposing) submit();
  });
  dialog.addEventListener('keydown', (event) => {
    // A focused search field otherwise consumes Escape to clear its text.
    if (event.key === 'Escape' && !event.isComposing) {
      event.preventDefault();
      dialog.close();
    }
  });
  dialog.addEventListener('close', () => {
    dialog.remove();
    onClose();
  }, { once: true });
  dialog.showModal();
  draw();
  return { refresh: draw, close: () => dialog.close() };
}
