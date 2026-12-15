import { emojiGroups, emojiList } from './emoji-data.js';

const builtIns = [
  ['bookmark', 'Bookmark'], ['briefcase', 'Briefcase'], ['globe', 'Globe'],
  ['home', 'Home'], ['star', 'Star'],
].map(([id, label]) => ({ id, label, type: 'builtin', file: id + '.svg' }));

const emojiPresets = ['⭐', '❤️', '🏠', '💼', '🌐', '📚', '🎨', '🎵', '🎮', '✈️']
  .map((text) => ({ id: 'emoji-' + text, label: text, type: 'emoji', text }));

const uploadPrefix = 'tree-icon:';
const formats = new Map([['png', 'image/png'], ['svg', 'image/svg+xml'], ['ico', 'image/x-icon']]);
export const maxIconSize = 256 * 1024;

export function iconFileType({ name, size }) {
  if (size > maxIconSize) throw new RangeError('Icons must be 256 KB or smaller.');
  const mime = formats.get(name.split('.').pop().toLowerCase());
  if (!mime || !size) throw new TypeError('Choose a PNG, SVG or ICO image.');
  return mime;
}

// Session change 6: every standard emoji can be a Tree icon. Its id is 'emoji-' + the emoji, like the
// ten old presets, so existing Trees, session files and synced files keep working unchanged.
let standardEmoji;
export function isStandardEmoji(text) {
  standardEmoji ??= new Set(emojiGroups.flatMap((group) => emojiList(group).map((emoji) => emoji.text)));
  return standardEmoji.has(text) || emojiPresets.some((preset) => preset.text === text);
}

export function emojiIcon(text) {
  return { id: 'emoji-' + text, label: text, type: 'emoji', text };
}

// A Map of the stored icons (built-in, presets, uploads) that also answers for any standard emoji id,
// without listing all ~1,900 of them in values().
class TreeIcons extends Map {
  get(id) {
    if (super.has(id)) return super.get(id);
    if (typeof id === 'string' && id.startsWith('emoji-') && isStandardEmoji(id.slice(6))) return emojiIcon(id.slice(6));
    return undefined;
  }

  has(id) {
    return this.get(id) !== undefined;
  }
}

export async function readTreeIcons() {
  const values = await chrome.storage.local.get(null);
  const uploads = Object.entries(values).filter(([key]) => key.startsWith(uploadPrefix)).map(([, icon]) => icon);
  return new TreeIcons([...builtIns, ...emojiPresets, ...uploads].map((icon) => [icon.id, icon]));
}

// Session change 6: the picker's Recent tab (the last emoji picked, newest first, kept on this computer).
const recentKey = 'treeIconRecentEmoji';
const recentLimit = 32;

export async function readRecentEmoji() {
  const { [recentKey]: recent } = await chrome.storage.local.get(recentKey);
  return Array.isArray(recent) ? recent.filter(isStandardEmoji) : [];
}

export async function rememberEmoji(text) {
  if (!isStandardEmoji(text)) return;
  const recent = await readRecentEmoji();
  await chrome.storage.local.set({ [recentKey]: [text, ...recent.filter((item) => item !== text)].slice(0, recentLimit) });
}

export function saveTreeIcon(label, mime, data) {
  const id = uploadPrefix + crypto.randomUUID();
  return chrome.storage.local.set({ [id]: { id, label, type: 'image', mime, data } }).then(() => id);
}

export async function uploadTreeIcon(file) {
  const mime = iconFileType(file);
  const data = await new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.addEventListener('load', () => resolve(reader.result.split(',')[1]), { once: true });
    reader.addEventListener('error', () => reject(reader.error), { once: true });
    reader.readAsDataURL(file);
  });
  const image = new Image();
  image.src = 'data:' + mime + ';base64,' + data;
  await image.decode();
  return saveTreeIcon(file.name, mime, data);
}

export function copySyncedTreeIcon(key, entry) {
  const preferred = key.startsWith(uploadPrefix) ? key : uploadPrefix + 'synced:' + key;
  return navigator.locks.request('arbora-synced-tree-icons', async () => {
    const { [preferred]: existing } = await chrome.storage.local.get(preferred);
    const icon = entry.emoji !== undefined ? { type: 'emoji', text: entry.emoji }
      : { type: 'image', mime: entry.mime, data: entry.data };
    if (existing && Object.entries(icon).every(([field, value]) => existing[field] === value)) return preferred;
    const id = existing ? uploadPrefix + crypto.randomUUID() : preferred;
    await chrome.storage.local.set({ [id]: { ...icon, id, label: entry.emoji ?? 'Synced icon' } });
    return id;
  });
}

export function watchTreeIcons(onChange) {
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && Object.keys(changes).some((key) => key.startsWith(uploadPrefix))) onChange();
  });
}
