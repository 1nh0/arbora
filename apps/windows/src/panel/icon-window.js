import { createIconPicker } from '../shared/icon-picker.js';
import { readRecentEmoji, readTreeIcons, rememberEmoji, uploadTreeIcon } from '../shared/tree-icons.js';
import { requestLiveState } from '../shared/live-client.js';

let openWindow;

function pointFrom(event) {
  if (event && (event.clientX || event.clientY)) return { x: event.clientX, y: event.clientY };
  const rect = event?.target?.getBoundingClientRect?.();
  return rect ? { x: rect.left + 16, y: rect.bottom } : { x: 8, y: 8 };
}

function place(dialog, { x, y }) {
  const margin = 4;
  const { width, height } = dialog.getBoundingClientRect();
  const left = Math.min(Math.max(margin, x), window.innerWidth - width - margin);
  const below = y + height + margin <= window.innerHeight;
  const top = below ? y : Math.max(margin, Math.min(y - height, window.innerHeight - height - margin));
  dialog.style.left = Math.max(margin, left) + 'px';
  dialog.style.top = Math.max(margin, top) + 'px';
}

function makeDraggable(dialog, handle) {
  handle.addEventListener('pointerdown', (event) => {
    if (event.button !== 0 || event.target.closest('button')) return;
    const start = { x: event.clientX, y: event.clientY, left: dialog.offsetLeft, top: dialog.offsetTop };
    handle.setPointerCapture(event.pointerId);
    const move = (moved) => {
      const left = start.left + moved.clientX - start.x;
      const top = start.top + moved.clientY - start.y;
      dialog.style.left = Math.min(Math.max(0, left), window.innerWidth - dialog.offsetWidth) + 'px';
      dialog.style.top = Math.min(Math.max(0, top), window.innerHeight - dialog.offsetHeight) + 'px';
    };
    const stop = () => {
      handle.removeEventListener('pointermove', move);
      handle.removeEventListener('pointerup', stop);
      handle.removeEventListener('pointercancel', stop);
    };
    handle.addEventListener('pointermove', move);
    handle.addEventListener('pointerup', stop);
    handle.addEventListener('pointercancel', stop);
  });
}

export async function openIconWindow(tree, event, showMessage, {
  nativeWindowId, allowFavicons = false, allowCustom = true,
} = {}) {
  const folder = tree.kind === 'folder';
  openWindow?.close();
  const point = pointFrom(event);
  let icons;
  let recent;
  try {
    if (allowCustom) [icons, recent] = await Promise.all([readTreeIcons(), readRecentEmoji()]);
  } catch {
    showMessage?.("Arbora couldn't read Tree icons.");
    return;
  }

  const dialog = document.createElement('dialog');
  dialog.className = 'icon-window';
  dialog.setAttribute('aria-label', `Change icon of ${tree.name ?? tree.title ?? 'Tree'}`);
  const title = document.createElement('div');
  title.className = 'icon-window-title';
  const name = document.createElement('span');
  name.textContent = `Icon for ${tree.name ?? tree.title ?? 'Tree'}`;
  const close = document.createElement('button');
  close.type = 'button';
  close.className = 'icon-window-close';
  close.textContent = '×';
  close.title = 'Close';
  close.setAttribute('aria-label', 'Close');
  close.addEventListener('click', () => dialog.close());
  title.append(name, close);

  const error = document.createElement('p');
  error.className = 'icon-window-error';
  error.setAttribute('role', 'alert');

  let saving = false;
  async function save(action, failure = "Arbora couldn't save the icon.") {
    if (saving) return;
    saving = true;
    error.textContent = '';
    try {
      await action();
      if (dialog.open) dialog.close();
    } catch (cause) {
      error.textContent = cause instanceof RangeError || cause instanceof TypeError ? cause.message : failure;
      error.scrollIntoView({ block: 'nearest' });
    } finally {
      saving = false;
    }
  }

  function setIcon(iconId, mode = iconId ? 'custom' : null) {
    return folder
      ? requestLiveState('set-folder-icon', { id: tree.id, mode, iconId, nativeWindowId })
      : requestLiveState('set-tree-appearance', { id: tree.id, iconId: iconId || null, color: tree.color ?? null });
  }

  dialog.append(title);
  if (folder) {
    const choices = document.createElement('div');
    choices.className = 'icon-window-choices';
    const add = (label, mode, failure) => {
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = label;
      button.addEventListener('click', () => void save(() => setIcon(null, mode), failure));
      choices.append(button);
    };
    add('Default folder icon', null);
    if (allowFavicons) {
      add('Follow active tab', 'follow');
      add('Capture current tab favicon', 'capture', "Arbora couldn't capture a cached favicon from the active tab.");
    }
    dialog.append(choices);
  }

  let picker;
  if (allowCustom) {
    picker = createIconPicker({
      icons,
      selected: tree.iconId ?? '',
      recent,
      includeDefault: !folder,
      onPick(iconId, icon) {
        void save(async () => {
          await setIcon(iconId);
          if (icon?.type === 'emoji' && iconId.startsWith('emoji-')) await rememberEmoji(icon.text).catch(() => {});
        });
      },
    });
    const footer = document.createElement('div');
    footer.className = 'icon-window-footer';
    const label = document.createElement('label');
    label.textContent = 'Upload icon';
    const upload = document.createElement('input');
    upload.type = 'file';
    upload.accept = '.png,.svg,.ico';
    upload.addEventListener('change', async () => {
      const [file] = upload.files;
      upload.value = '';
      if (!file) return;
      await save(async () => {
        const iconId = await uploadTreeIcon(file);
        picker.setIcons(await readTreeIcons(), iconId);
        await setIcon(iconId);
      }, "Arbora couldn't use this icon. Choose a valid PNG, SVG or ICO image.");
    });
    label.append(upload);
    footer.append(label);

    if (!folder) {
      const settings = document.createElement('a');
      settings.href = chrome.runtime.getURL('src/settings/settings.html');
      settings.className = 'ip-settings-link';
      settings.textContent = 'Set a colour in Settings';
      settings.addEventListener('click', (click) => {
        click.preventDefault();
        dialog.close();
        void chrome.tabs.create({ url: settings.href });
      });
      footer.append(settings);
    }
    dialog.append(picker.element, footer);
  }

  dialog.append(error);
  document.body.append(dialog);
  makeDraggable(dialog, title);
  // A click on the transparent backdrop (outside the window) closes it.
  dialog.addEventListener('click', (click) => {
    if (click.target !== dialog) return;
    const rect = dialog.getBoundingClientRect();
    const inside = click.clientX >= rect.left && click.clientX <= rect.right && click.clientY >= rect.top && click.clientY <= rect.bottom;
    if (!inside) dialog.close();
  });
  dialog.addEventListener('close', () => {
    dialog.remove();
    if (openWindow === dialog) openWindow = undefined;
  }, { once: true });
  openWindow = dialog;
  dialog.showModal();
  place(dialog, point);
  picker?.focus();
}
