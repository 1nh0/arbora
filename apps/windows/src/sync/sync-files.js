import {
  decodeBase64, decryptSession, matchesSessionKey, parseSessionFile, validatePassphraseKdf,
} from '../shared/session-crypto.js';
import { buildSessionDocument, readSessionDocument } from '../shared/session-document.js';
import { PLACEHOLDER_PATH, readPlaceholderUrl } from '../shared/placeholder.js';
import { readTabFavicons } from './tab-favicons.js';

export const keyFilename = 'key.arbora-key';
export const isDeviceFile = (name) => /^[a-f0-9]{4}(?:_(?:[2-9]|[1-9]\d+))?\.arbora$/i.test(name);
const conflict = /(?:\.sync-conflict-[^.]+| \([^)]*conflicted copy[^)]*\))$/i;
// YL7: a name that starts with `key` and ends with `.arbora-key` but isn't exactly key.arbora-key.
export const isKeyConflict = (name) => /^key.*\.arbora-key$/i.test(name) && name !== keyFilename;
export function ownConflict(name) {
  if (!/\.arbora$/i.test(name)) return null;
  const stem = name.slice(0, -7);
  const original = stem.replace(conflict, '') + '.arbora';
  return original !== name && isDeviceFile(original) && conflict.test(stem) ? original : null;
}

export function readKeyFile(text) {
  const { magic, format, keyId, kdf, master, changed, changedBy } = JSON.parse(text);
  // SFF §2 and §8.2: bound the encoded lengths before decoding. The wrapped
  // key is 32 bytes plus the 16-byte AES-GCM tag used by WebCrypto.
  if (magic !== 'ARBORA-KEY' || format !== 1 || master?.alg !== 'AES-GCM-256' ||
      keyId?.length !== 24 || kdf?.salt?.length !== 24 ||
      master.iv?.length !== 16 || master.key?.length !== 64 ||
      typeof changed !== 'string' || typeof changedBy !== 'string' ||
      !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/.test(changed) ||
      !Number.isFinite(Date.parse(changed)) || !isDeviceFile(changedBy)) {
    throw new Error("Arbora couldn't read the sync key file.");
  }
  validatePassphraseKdf(kdf);
  decodeBase64(keyId, 16);
  decodeBase64(master.iv, 12);
  decodeBase64(master.key, 48);
  return keyFile({ kdf, master: { ...master, keyId } }, changedBy, changed);
}

export function keyFile({ kdf, master }, changedBy, changed) {
  return { magic: 'ARBORA-KEY', format: 1, keyId: master.keyId,
    kdf: { alg: kdf.alg, salt: kdf.salt, iterations: kdf.iterations },
    master: { alg: master.alg, iv: master.iv, key: master.key }, changed, changedBy };
}

export function keyLock({ kdf, master, keyId }) {
  return { kdf, master: { keyId, ...master } };
}

export async function syncDocument(snapshot, device) {
  // --D-- YF6/YLT8: size and upload time are measured with the full live projection.
  const document = await buildSessionDocument(snapshot, { fileType: 'current', platform: 'windows' }, device, undefined, { sync: true });
  const placeholderBase = globalThis.chrome?.runtime?.getURL?.(PLACEHOLDER_PATH);
  if (placeholderBase) {
    for (const { trees } of document.trees.windows) restorePlaceholderFields(trees, placeholderBase);
  }
  return document;
}

// YF3 / YO8: only this install's placeholders are projected back to their original tab fields.
function restorePlaceholderFields(nodes, base) {
  for (const node of nodes) {
    if (node.kind !== 'tab') {
      restorePlaceholderFields(node.children, base);
      continue;
    }
    const original = readPlaceholderUrl(node.url, base);
    if (!original) continue;
    if (original.title || new URL(node.url).searchParams.has('title')) node.title = original.title;
    node.url = URL.canParse(original.address) ? original.address : '';
  }
}

export async function syncDigest({ info, trees, icons, treeNameBoldDefault, treeNameItalicDefault }) {
  // File-local icon IDs and the generated session ID/timestamps change on each build.
  const iconIds = new Map(Object.keys(icons).map((id, index) => [id, index]));
  function normalizeIcons(node) {
    if (node.kind === 'tab') return node;
    return {
      ...node, ...(Object.hasOwn(node, 'iconId') && { iconId: iconIds.get(node.iconId) ?? null }),
      children: node.children.map(normalizeIcons),
    };
  }
  const windows = trees.windows.map((window) => ({ ...window, trees: window.trees.map(normalizeIcons) }));
  const bytes = new TextEncoder().encode(JSON.stringify([info.deviceName, info.appVersion, windows, Object.values(icons),
    ...(typeof treeNameBoldDefault === 'boolean' ? [treeNameBoldDefault] : []),
    ...(typeof treeNameItalicDefault === 'boolean' ? [{ italic: treeNameItalicDefault }] : [])]));
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return Array.from(hash, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

export async function readDeviceFile(text, credential) {
  const file = parseSessionFile(text);
  if (!file.header.master) throw new Error("Arbora couldn't read the encrypted sync data.");
  if (!matchesSessionKey(file.header, credential)) return null;
  const source = await decryptSession(file, credential);
  const document = readSessionDocument(source, { sync: true });
  const icons = readTabFavicons(source, document.trees.windows);
  if (icons) document.tabFavicons = icons;
  return document;
}
