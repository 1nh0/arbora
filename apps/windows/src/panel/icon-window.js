import { createIconPicker } from '../shared/icon-picker.js';
import { readRecentEmoji, readTreeIcons, rememberEmoji } from '../shared/tree-icons.js';
import { requestLiveState } from '../shared/live-client.js';

// Session change 6: Change Icon… on the Tree menu opens the icon picker in a small floating window
// next to where the menu was, instead of opening Settings. Clicking an icon saves it for that Tree
// at once (same message as Settings' "Save Tree icon", keeping the Tree's colour) and closes the window.
// Esc, the × button or a click outside close it without a change. The title bar can be dragged.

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

export async function openIconWindow(tree, event, showMessage) {
  const folder = tree.kind === 'folder';
  openWindow?.close();
  const point = pointFrom(event);
  let icons;
  let recent;
  try {
    [icons, recent] = await Promise.all([readTreeIcons(), readRecentEmoji()]);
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

  let saving = false;
  const picker = createIconPicker({
    icons,
    selected: tree.iconId ?? '',
    recent,
    async onPick(iconId, icon) {
      if (saving) return;
      saving = true;
      try {
        if (folder) await requestLiveState('set-folder-icon', { id: tree.id, mode: iconId ? 'custom' : null, iconId });
        else await requestLiveState('set-tree-appearance', { id: tree.id, iconId: iconId || null, color: tree.color ?? null });
        if (icon?.type === 'emoji' && iconId.startsWith('emoji-')) await rememberEmoji(icon.text).catch(() => {});
        dialog.close();
      } catch {
        showMessage?.("Arbora couldn't save the icon.");
      } finally {
        saving = false;
      }
    },
  });

  const footer = document.createElement('div');
  footer.className = 'icon-window-footer';
  const settings = document.createElement('a');
  settings.href = '#';
  settings.className = 'ip-settings-link';
  settings.textContent = 'Upload icons or set a colour in Settings';
  settings.addEventListener('click', (click) => {
    click.preventDefault();
    dialog.close();
    void chrome.tabs.create({ url: chrome.runtime.getURL('src/settings/settings.html') });
  });
  footer.append(settings);

  dialog.append(title, picker.element, footer);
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
  picker.focus();
}
