import { needsConfirmation, readPreferences } from '../shared/settings-preferences.js';

export function setupMessages(bar) {
  const status = bar.querySelector('[role="status"]');
  let timeout;
  function dismiss() {
    clearTimeout(timeout);
    bar.hidden = true;
    status.textContent = '';
  }
  bar.querySelector('button').addEventListener('click', dismiss);
  return function showMessage(text) {
    clearTimeout(timeout);
    status.textContent = text;
    bar.hidden = false;
    timeout = setTimeout(dismiss, 5000);
  };
}

// FB2 and TF4: submitting the text that was already shown is not a change (a tab without a custom name
// must not freeze its live page title as one).
export function isRenameChange(shown, submitted) {
  return submitted !== shown;
}

export function beginRename(title, onSave, onFinish) {
  const input = document.createElement('input');
  input.className = 'inline-rename';
  input.type = 'text';
  input.setAttribute('aria-label', 'Rename ' + title.textContent);
  input.value = title.textContent;
  const shown = title.textContent;
  let finished = false;
  function finish(save) {
    if (finished) return;
    finished = true;
    input.replaceWith(title);
    if (save && isRenameChange(shown, input.value)) onSave(input.value);
    onFinish?.();
  }
  input.addEventListener('blur', () => finish(true));
  input.addEventListener('keydown', (event) => {
    if (event.isComposing || !['Enter', 'Escape'].includes(event.key)) return;
    event.preventDefault();
    event.stopPropagation();
    finish(event.key === 'Enter');
  });
  title.replaceWith(input);
  input.focus();
  input.select();
}

let openMenu;

const menuMargin = 4;
const submenuDelay = 200;

export function bindContextMenu(trigger, open) {
  trigger.addEventListener('contextmenu', open);
  trigger.addEventListener('keydown', (event) => {
    if (event.defaultPrevented || event.target.closest('input, textarea, [contenteditable]')) return;
    if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) {
      event.preventDefault();
      if (!event.repeat) open(event);
    }
  });
}

function menuItem(entry) {
  const button = document.createElement('button');
  button.type = 'button';
  button.tabIndex = -1;
  button.disabled = !entry.run && !entry.submenu;

  const label = document.createElement('span');
  label.className = 'menu-label';
  const key = entry.accessKey?.toUpperCase();
  const exact = key ? entry.label.indexOf(key) : -1;
  const index = key && exact === -1 ? entry.label.toLowerCase().indexOf(key.toLowerCase()) : exact;
  if (index < 0) label.textContent = entry.label;
  else {
    const letter = document.createElement('u');
    letter.textContent = entry.label[index];
    label.append(entry.label.slice(0, index), letter, entry.label.slice(index + 1));
    button.setAttribute('aria-keyshortcuts', key);
  }
  const shortcut = document.createElement('span');
  shortcut.className = 'menu-shortcut';
  shortcut.textContent = entry.shortcut ?? '';
  shortcut.setAttribute('aria-hidden', 'true');
  button.append(label, shortcut);
  button.setAttribute('aria-label', entry.label);
  if (entry.checked !== undefined) {
    button.setAttribute('role', 'menuitemcheckbox');
    button.setAttribute('aria-checked', String(entry.checked));
  }
  if (entry.submenu) {
    button.setAttribute('aria-haspopup', 'menu');
    button.setAttribute('aria-expanded', 'false');
  }
  return button;
}

// FB3: try each side from the parent's current position, then use the roomier panel edge.
export function submenuLeft(card, width, panelWidth) {
  const leftSpace = card.left - menuMargin;
  const rightSpace = panelWidth - card.right - menuMargin;
  if (rightSpace >= width) return card.right;
  if (leftSpace >= width) return card.left - width;
  return rightSpace >= leftSpace ? panelWidth - menuMargin - width : menuMargin;
}

function placeSubmenu(menu, parent, button) {
  const card = parent.getBoundingClientRect();
  const item = button.getBoundingClientRect();
  const left = submenuLeft(card, menu.getBoundingClientRect().width, innerWidth);

  // Keep the card aligned with its trigger and scroll long menus within the remaining height.
  const firstItem = menu.querySelector('button');
  const rowHeight = firstItem?.getBoundingClientRect().height ?? 28;
  const top = Math.max(menuMargin, Math.min(item.top, innerHeight - menuMargin - rowHeight - 10));
  menu.style.left = left + 'px';
  menu.style.top = top + 'px';
  menu.style.maxHeight = (innerHeight - top - menuMargin) + 'px';
}

// FB3, SV3, CM3 and CM6. Each level is its own top-layer card. Dismissal treats the
// parent and its open submenu as one menu.
function createMenu(entries, dismiss, owner) {
  const menu = document.createElement('div');
  menu.className = owner ? 'context-menu submenu' : 'context-menu';
  menu.popover = 'manual';
  menu.tabIndex = -1;
  const enabled = [];
  let highlighted;
  let usingPointer = false;
  let pending;
  let child;

  function highlight(button, keyboard) {
    usingPointer = !keyboard;
    if (highlighted !== button) {
      highlighted?.removeAttribute('data-highlighted');
      highlighted = button;
      button?.setAttribute('data-highlighted', '');
    }
    (button ?? menu).focus({ preventScroll: true });
    if (keyboard) button?.scrollIntoView({ block: 'nearest' });
  }

  function closeChild() {
    clearTimeout(pending);
    if (!child) return;
    child.button.setAttribute('aria-expanded', 'false');
    child.popup.remove();
    child = undefined;
  }

  function openChild(button, submenu, keyboard) {
    clearTimeout(pending);
    if (child?.button !== button || !child.popup.menu.matches(':popover-open')) {
      closeChild();
      const popup = createMenu(submenu, dismiss, button);
      child = { button, popup };
      button.setAttribute('aria-expanded', 'true');
      popup.menu.showPopover({ source: button });
      placeSubmenu(popup.menu, menu, button);
      popup.menu.addEventListener('toggle', () => {
        if (child?.popup === popup && !popup.menu.matches(':popover-open')) closeChild();
      });
    }
    if (keyboard) child.popup.focusFirst();
  }

  function activate({ button, entry }, keyboard) {
    if (entry.submenu) openChild(button, entry.submenu, keyboard);
    else if (entry.keepOpen) {
      entry.checked = !entry.checked;
      button.setAttribute('aria-checked', String(entry.checked));
      entry.run(entry.checked);
    } else {
      dismiss();
      entry.run();
    }
  }

  for (const entry of entries) {
    if (entry === null) {
      menu.append(document.createElement('hr'));
      continue;
    }
    const button = menuItem(entry);
    menu.append(button);
    const item = { button, entry };
    if (!button.disabled) enabled.push(item);
    button.addEventListener('click', (event) => {
      if (!button.disabled) activate(item, event.detail === 0);
    });
    button.addEventListener('pointermove', () => {
      if (highlighted === button) return;
      closeChild();
      highlight(button.disabled ? undefined : button, false);
      if (entry.submenu) pending = setTimeout(() => openChild(button, entry.submenu, false), submenuDelay);
    });
  }

  menu.addEventListener('pointerleave', () => {
    clearTimeout(pending);
    if (usingPointer && !child && menu.contains(document.activeElement)) highlight(undefined, false);
  });
  menu.addEventListener('scroll', () => {
    if (child) closeChild();
  });
  menu.addEventListener('keydown', (event) => {
    if (event.isComposing || event.altKey || event.ctrlKey || event.metaKey) return;
    const index = enabled.findIndex(({ button }) => button === document.activeElement);
    const key = event.key;
    let action;
    if (key === 'ArrowDown' || key === 'ArrowUp') {
      if (!enabled.length) return;
      const next = key === 'ArrowDown' ? index + 1 : (index < 0 ? -1 : index - 1);
      action = () => {
        closeChild();
        highlight(enabled[(next + enabled.length) % enabled.length].button, true);
      };
    } else if (key === 'Tab') {
      dismiss(true);
    } else if (key === 'ArrowLeft') {
      action = () => {
        if (owner) {
          menu.hidePopover();
          owner.focus({ preventScroll: true });
        } else closeChild();
      };
    } else if (key === 'ArrowRight' && enabled[index]?.entry.submenu) {
      action = () => activate(enabled[index], true);
    } else if (enabled[index] && (key === 'Enter' || (key === ' ' && enabled[index].entry.keepOpen))) {
      action = () => activate(enabled[index], true);
    } else if (key.length === 1) {
      const item = enabled.find(({ entry }) => entry.accessKey?.toLowerCase() === key.toLowerCase());
      if (item) action = () => {
        highlight(item.button, true);
        activate(item, true);
      };
    }
    if (action) {
      event.preventDefault();
      event.stopPropagation();
      action();
    }
  });
  document.body.append(menu);
  return {
    menu,
    contains: (target) => menu.contains(target) || child?.popup.contains(target),
    focusFirst: () => highlight(enabled[0]?.button, true),
    remove() {
      closeChild();
      if (menu.matches(':popover-open')) menu.hidePopover();
      menu.remove();
    },
  };
}

export function showContextMenu(event, entries) {
  event.preventDefault();
  const keyboard = event.type === 'keydown' || event.button === 0;
  const anchor = (keyboard ? event.target : event.currentTarget) ?? event.target;
  const point = keyboard ? anchor?.getBoundingClientRect() : event;
  return showMenu(entries, {
    keyboard,
    left: keyboard ? point?.left ?? 0 : point.clientX,
    top: keyboard ? point?.bottom ?? 0 : point.clientY,
  });
}

// SB2: anchor the card below the button and clamp it to the panel.
export function anchoredMenuPosition(anchor, menu, viewport) {
  return {
    left: Math.max(menuMargin, Math.min(anchor.right, viewport.width - menuMargin) - menu.width),
    top: Math.max(menuMargin, Math.min(anchor.bottom + menuMargin, viewport.height - menu.height - menuMargin)),
  };
}

export function bindMenuButton(trigger, label, entries) {
  trigger.setAttribute('aria-haspopup', 'menu');
  trigger.setAttribute('aria-expanded', 'false');
  trigger.addEventListener('click', (event) => {
    if (trigger.getAttribute('aria-expanded') === 'true') openMenu?.(true);
    else showMenu(entries(), { trigger, label, keyboard: event.detail === 0 });
  });
}

// CM3: Vivaldi's side panel needs explicit light dismissal for every menu.
export function bindMenuDismissal(popup, trigger, dismiss, signal) {
  const capture = { signal, capture: true };
  const dismissOutside = (event) => {
    if (popup.contains(event.target)) return;
    if (event.type === 'click' && trigger?.contains(event.target)) return;
    dismiss();
  };
  document.addEventListener('click', dismissOutside, capture);
  document.addEventListener('contextmenu', dismissOutside, capture);
  document.addEventListener('keydown', (event) => {
    if (event.isComposing || event.key !== 'Escape') return;
    event.preventDefault();
    event.stopPropagation();
    dismiss(true);
  }, capture);
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) dismiss();
  }, { signal });
  window.addEventListener('blur', () => dismiss(), { signal });
}

function showMenu(entries, { trigger, label, keyboard, left, top }) {
  openMenu?.();
  if (!entries.length) return;
  const returnFocus = trigger ?? document.activeElement;
  const listeners = new AbortController();
  const popup = createMenu(entries, dismiss);
  const { menu } = popup;
  const listenerOptions = { signal: listeners.signal };

  function dismiss(restoreFocus = false) {
    if (listeners.signal.aborted) return;
    listeners.abort();
    popup.remove();
    if (openMenu === dismiss) openMenu = undefined;
    trigger?.setAttribute('aria-expanded', 'false');
    if (restoreFocus && returnFocus?.isConnected) returnFocus.focus({ preventScroll: true });
  }

  function place() {
    const position = trigger
      ? anchoredMenuPosition(trigger.getBoundingClientRect(), menu.getBoundingClientRect(),
        { width: innerWidth, height: innerHeight })
      : {
        left: Math.max(menuMargin, Math.min(left, innerWidth - menu.offsetWidth - menuMargin)),
        top: Math.max(menuMargin, Math.min(top, innerHeight - menu.offsetHeight - menuMargin)),
      };
    menu.style.left = position.left + 'px';
    menu.style.top = position.top + 'px';
  }

  bindMenuDismissal(popup, trigger, dismiss, listeners.signal);
  menu.addEventListener('toggle', () => {
    if (!menu.matches(':popover-open')) dismiss();
  }, listenerOptions);
  if (trigger) {
    menu.setAttribute('role', 'menu');
    menu.setAttribute('aria-label', label);
    trigger.setAttribute('aria-expanded', 'true');
    window.addEventListener('resize', place, listenerOptions);
  }
  menu.showPopover();
  openMenu = dismiss;
  place();
  if (keyboard) popup.focusFirst();
  else menu.focus({ preventScroll: true });
  return dismiss;
}

export function confirmAction({ title, text, action, destructive = false }) {
  const dialog = document.createElement('dialog');
  dialog.className = 'confirmation';
  dialog.setAttribute('aria-label', title);
  const question = document.createElement('h2');
  question.textContent = title;
  const explanation = document.createElement('p');
  explanation.textContent = text;
  const buttons = document.createElement('form');
  buttons.method = 'dialog';
  buttons.className = 'confirmation-actions';
  const cancel = document.createElement('button');
  cancel.textContent = 'Cancel';
  cancel.value = 'cancel';
  cancel.autofocus = true;
  const confirm = document.createElement('button');
  confirm.textContent = action;
  confirm.value = 'confirm';
  confirm.className = destructive ? 'action destructive' : 'action';
  buttons.append(cancel, confirm);
  dialog.append(question, explanation, buttons);
  document.body.append(dialog);
  return new Promise((resolve) => {
    dialog.addEventListener('close', () => {
      const confirmed = dialog.returnValue === 'confirm';
      dialog.remove();
      resolve(confirmed);
    }, { once: true });
    dialog.showModal();
  });
}

// Rev.10: the Restore… question for a synced item. Resolves to 'add', 'replace' or 'window', or null when cancelled.
// `autoSave` tells the Replace note whether what's open will be saved first (rule I4).
export async function confirmTabAction(action, count, { force = false } = {}) {
  if (!force && !needsConfirmation(action.toLowerCase(), count, await readPreferences())) return true;
  return confirmAction({
    title: `${action} ${count} ${count === 1 ? 'tab' : 'tabs'}?`,
    action: `${action} ${count} ${count === 1 ? 'Tab' : 'Tabs'}`,
  });
}

export function restoreChoice({ title, words, autoSave, tabCount }) {
  const dialog = document.createElement('dialog');
  dialog.className = 'confirmation restore-choice';
  dialog.setAttribute('aria-label', title);
  const question = document.createElement('h2');
  question.textContent = title;
  const form = document.createElement('form');
  form.method = 'dialog';
  const choices = [
    ['add', 'Add to current session'],
    ['replace', 'Replace current session'],
    ['window', 'New window'],
  ];
  const note = document.createElement('p');
  note.className = 'restore-note';
  const update = () => {
    const mode = form.elements.mode.value;
    note.textContent = words[mode] + (mode === 'replace'
      ? (autoSave ? " What's open now will be saved and can be restored from the Auto Saved files."
        : " What's open now won't be saved, because Auto Save Sessions is off.") : '');
    const action = mode === 'replace' ? 'Replace' : 'Restore';
    if (tabCount) note.append(` This restores ${tabCount} ${tabCount === 1 ? 'tab' : 'tabs'}.`);
    confirm.textContent = tabCount ? `${action} ${tabCount} ${tabCount === 1 ? 'Tab' : 'Tabs'}` : action;
    confirm.className = mode === 'replace' && !autoSave ? 'action destructive' : 'action';
  };
  const confirm = document.createElement('button');
  confirm.value = 'confirm';
  for (const [value, label] of choices) {
    const row = document.createElement('label');
    row.className = 'restore-option';
    const radio = document.createElement('input');
    radio.type = 'radio';
    radio.name = 'mode';
    radio.value = value;
    radio.checked = value === 'add';
    radio.addEventListener('change', update);
    row.append(radio, ' ', label);
    form.append(row);
  }
  const cancel = document.createElement('button');
  cancel.textContent = 'Cancel';
  cancel.value = 'cancel';
  const buttons = document.createElement('div');
  buttons.className = 'confirmation-actions';
  buttons.append(cancel, confirm);
  form.append(note, buttons);
  update();
  dialog.append(question, form);
  document.body.append(dialog);
  return new Promise((resolve) => {
    dialog.addEventListener('close', () => {
      const mode = dialog.returnValue === 'confirm' ? form.elements.mode.value : null;
      dialog.remove();
      resolve(mode);
    }, { once: true });
    dialog.showModal();
  });
}

// Session change 6 (SW3): a small text question, used to rename the only window (it has no header row
// to rename inline). Resolves to the text, or undefined when cancelled.
export function askText({ title, label, value = '', action = 'Save', placeholder = '' }) {
  const dialog = document.createElement('dialog');
  dialog.className = 'confirmation';
  dialog.setAttribute('aria-label', title);
  const question = document.createElement('h2');
  question.textContent = title;
  const form = document.createElement('form');
  form.method = 'dialog';
  const field = document.createElement('label');
  field.className = 'session-password';
  field.textContent = label;
  const input = document.createElement('input');
  input.type = 'text';
  input.value = value;
  input.placeholder = placeholder;
  input.maxLength = 60;
  input.autofocus = true;
  field.append(input);
  const buttons = document.createElement('div');
  buttons.className = 'confirmation-actions';
  const cancel = document.createElement('button');
  cancel.type = 'button';
  cancel.textContent = 'Cancel';
  cancel.addEventListener('click', () => dialog.close('cancel'));
  const confirm = document.createElement('button');
  confirm.textContent = action;
  confirm.value = 'confirm';
  confirm.className = 'action';
  buttons.append(cancel, confirm);
  form.append(field, buttons);
  dialog.append(question, form);
  document.body.append(dialog);
  return new Promise((resolve) => {
    dialog.addEventListener('close', () => {
      const confirmed = dialog.returnValue === 'confirm';
      dialog.remove();
      resolve(confirmed ? input.value : undefined);
    }, { once: true });
    dialog.showModal();
    input.select();
  });
}

// FB5 with more than one action (Session Management Layout ED5, ED6). `choices` are { label, value, kind },
// in the order shown; kind 'action' is the blue button. Esc gives `dismissed`.
export function chooseAction({ title, text, choices, dismissed }) {
  const dialog = document.createElement('dialog');
  dialog.className = 'confirmation';
  dialog.setAttribute('aria-label', title);
  const question = document.createElement('h2');
  question.textContent = title;
  dialog.append(question);
  if (text) {
    const explanation = document.createElement('p');
    explanation.textContent = text;
    dialog.append(explanation);
  }
  const buttons = document.createElement('form');
  buttons.method = 'dialog';
  buttons.className = 'confirmation-actions';
  for (const { label, value, kind } of choices) {
    const button = document.createElement('button');
    button.textContent = label;
    button.value = value;
    if (kind === 'action') {
      button.className = 'action';
      button.autofocus = true;
    }
    buttons.append(button);
  }
  dialog.append(buttons);
  document.body.append(dialog);
  return new Promise((resolve) => {
    dialog.addEventListener('close', () => {
      const value = dialog.returnValue || dismissed;
      dialog.remove();
      resolve(value);
    }, { once: true });
    dialog.showModal();
  });
}

// RM1 Copy URL and ED5 Copy Link.
export function copyText(text, showMessage) {
  const legacy = () => {
    const field = document.createElement('textarea');
    field.value = text;
    document.body.append(field);
    field.select();
    const copied = document.execCommand('copy');
    field.remove();
    if (!copied) showMessage("Arbora couldn't copy the URL.");
  };
  if (navigator.clipboard?.writeText) navigator.clipboard.writeText(text).catch(legacy);
  else legacy();
}
