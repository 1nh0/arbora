#!/usr/bin/env node
// Converts a Vivaldi saved session (.bin) into an Arbora session file (.arbora).
//   Workspace -> Tree, tab stack -> folder, tabs without a workspace -> Default ("Dynamic").
//
//   node vivaldi-to-arbora.mjs "<file.bin>"    converts that session
//   node vivaldi-to-arbora.mjs                 asks for the path (Enter = newest of the Default profile)
//
// The .arbora file is written to the folder this script is in. For workspace names, keep Vivaldi's
// sessions.json in the same folder as the .bin.
//
// The input is only read. The output is encrypted with a one-off passphrase that is printed once;
// Arbora asks for it at Import and then re-locks the copy with your own passphrase.
// Needs Node 18 or newer, no packages.
import { webcrypto as crypto, randomInt } from 'node:crypto';
import { readFileSync, writeFileSync, readdirSync, statSync, existsSync } from 'node:fs';
import { join, dirname, basename, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline/promises';

const die = (message) => { console.error(message); process.exit(1); };
const readJson = (path) => { try { return JSON.parse(readFileSync(path, 'utf8')); } catch { return null; } };

// ---------- input ----------
// Quotes come along when a path is pasted or copied with "Copy as path".
const unquote = (path) => (path ?? '').trim().replace(/^(["'])(.*)\1$/, '$2');
let input = unquote(process.argv[2]);
if (!input && process.stdin.isTTY) {
  const prompt = createInterface({ input: process.stdin, output: process.stdout });
  input = unquote(await prompt.question('Path of the Vivaldi session (.bin) file, or Enter for the newest: '));
  prompt.close();
}
if (!input) {
  const dir = join(process.env.LOCALAPPDATA ?? '', 'Vivaldi', 'User Data', 'Default', 'Sessions');
  if (!existsSync(dir)) die('Give the path of the Vivaldi session (.bin) file.');
  input = readdirSync(dir).filter((f) => f.toLowerCase().endsWith('.bin'))
    .map((f) => join(dir, f)).sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)[0];
  if (!input) die('No saved session (.bin) in ' + dir);
}
input = resolve(input);
if (!existsSync(input) || !statSync(input).isFile()) die('No such file: ' + input);
const data = readFileSync(input);
if (data.subarray(0, 4).toString() !== 'SNSS' || ![1, 3].includes(data.readInt32LE(4))) {
  die('Not a readable Vivaldi session file: ' + input);
}

// ---------- parse the Chromium session log (later commands win) ----------
const tabs = new Map();
const windows = new Map();
const tabOf = (id) => tabs.get(id) ?? tabs.set(id, { id, nav: new Map(), ext: {} }).get(id);
const windowOf = (id) => windows.get(id) ?? windows.set(id, { id, type: 0 }).get(id);

function pickle(buffer) {
  let at = 4; // payload size
  const int = () => { const v = buffer.readInt32LE(at); at += 4; return v; };
  const bytes = (n) => { const v = buffer.subarray(at, at + n); at += (n + 3) & ~3; return v; };
  return { int, string: () => bytes(int()).toString('utf8'), string16: () => bytes(int() * 2).toString('utf16le') };
}

for (let at = 8; at + 2 <= data.length;) {
  const size = data.readUInt16LE(at); at += 2;
  if (!size || at + size > data.length) break;
  const command = data[at];
  const body = data.subarray(at + 1, at + size);
  at += size;
  const n = (offset) => body.readInt32LE(offset);
  try {
    if (command === 0) tabOf(n(4)).window = n(0);
    else if (command === 2) tabOf(n(0)).index = n(4);
    else if (command === 6) {
      const p = pickle(body);
      const tab = tabOf(p.int());
      const entry = p.int();
      tab.nav.set(entry, { url: p.string(), title: p.string16() });
    } else if (command === 7) tabOf(n(0)).selected = n(4);
    else if (command === 8) windowOf(n(0)).activeIndex = n(4);
    else if (command === 9) windowOf(n(0)).type = n(4);
    else if (command === 12) tabOf(n(0)).pinned = body[4] !== 0;
    else if (command === 16) tabs.delete(n(0));
    else if (command === 17) windows.delete(n(0)), [...tabs.values()].filter((t) => t.window === n(0)).forEach((t) => tabs.delete(t.id));
    else if (command === 21) { // Vivaldi per-tab data: workspace, stack, custom title
      const p = pickle(body);
      const tab = tabOf(p.int());
      tab.ext = JSON.parse(p.string());
    }
  } catch { /* a damaged record is skipped */ }
}

// A pending/placeholder Arbora tab stands for its original page.
function page(url, title) {
  if (url.startsWith('chrome-extension:') && URL.canParse(url)) {
    const u = new URL(url);
    if (u.pathname === '/src/placeholder/placeholder.html' && u.searchParams.get('url')) {
      return { url: u.searchParams.get('url'), title: u.searchParams.get('title') || title };
    }
  }
  return { url, title };
}

const open = [];
for (const tab of tabs.values()) {
  if (tab.window === undefined || tab.ext.panelId || !tab.nav.size) continue; // web panels are not tabs
  if (windows.get(tab.window)?.type) continue; // popups, app windows
  const entry = tab.nav.get(tab.selected) ?? tab.nav.get(Math.max(...tab.nav.keys()));
  open.push({ ...tab, ...page(entry.url, entry.title) });
}
if (!open.length) die('No tabs found in ' + input);

// ---------- workspace names ----------
const folder = dirname(input);
const saved = [];
(function walk(items) {
  for (const item of items ?? []) { saved.push(item); walk(item.children); }
})(readJson(join(folder, 'sessions.json')));
const sessionEntry = saved.find((item) => item.filename === basename(input));
const preferences = readJson(join(folder, '..', 'Preferences'));
const workspaces = new Map(); // id -> { name, emoji, icon }, in Vivaldi's order
for (const list of [sessionEntry?.workspaces, preferences?.vivaldi?.workspaces?.list]) {
  for (const w of list ?? []) if (!workspaces.has(w.id)) workspaces.set(w.id, w);
}

// ---------- build the document ----------
const uuid = () => crypto.randomUUID();
const icons = {};
const graphemes = new Intl.Segmenter();
function iconFor(w) {
  const key = 'i-' + uuid();
  if (w.emoji && w.emoji.length <= 32 && [...graphemes.segment(w.emoji)].length === 1) icons[key] = { emoji: w.emoji };
  else if (w.icon?.trim().startsWith('<svg')) {
    let svg = w.icon.replaceAll('currentColor', '#5A5A5A');
    if (!svg.includes('xmlns=')) svg = svg.replace('<svg', '<svg xmlns="http://www.w3.org/2000/svg"');
    icons[key] = { mime: 'image/svg+xml', data: Buffer.from(svg).toString('base64') };
  } else return null;
  return key;
}
const tree = (name, isDefault, iconId = null) =>
  ({ id: uuid(), kind: 'tree', excluded: false, name, expanded: true, isDefault, iconId, color: null, children: [] });

function folderName(tabsInStack) {
  const fixed = tabsInStack.find((t) => t.ext.fixedGroupTitle)?.ext.fixedGroupTitle;
  if (fixed) return fixed;
  const first = tabsInStack[0];
  let host = '';
  try { host = new URL(first.url).hostname.replace(/^www\./, ''); } catch {}
  return host || first.title.slice(0, 40) || 'Stack';
}

const report = [];
const documentWindows = [];
const byWindow = new Map();
for (const tab of open) (byWindow.get(tab.window) ?? byWindow.set(tab.window, []).get(tab.window)).push(tab);

for (const [windowId, list] of byWindow) {
  list.sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
  const defaultTree = tree('Default', true);
  const used = [...new Set(list.map((t) => t.ext.workspaceId).filter((id) => id != null))];
  const order = [...[...workspaces.keys()].filter((id) => used.includes(id)), ...used.filter((id) => !workspaces.has(id))];
  const trees = new Map(order.map((id, i) => {
    const w = workspaces.get(id) ?? { name: 'Workspace ' + (i + 1) };
    return [id, tree(w.name, false, iconFor(w))];
  }));
  const stacks = new Map(); // workspace + stack -> tabs
  for (const t of list) {
    if (!t.ext.group) continue;
    const key = `${t.ext.workspaceId ?? ''}|${t.ext.group}`;
    (stacks.get(key) ?? stacks.set(key, []).get(key)).push(t);
  }
  const placed = new Set();
  const nodes = new Map(); // Vivaldi tab id -> Arbora id
  const node = (t) => {
    const id = uuid();
    nodes.set(t.id, id);
    return { id, kind: 'tab', excluded: false, url: t.url, title: t.title, customName: t.ext.fixedTitle || null };
  };
  for (const t of list) {
    const parent = trees.get(t.ext.workspaceId) ?? defaultTree;
    const key = `${t.ext.workspaceId ?? ''}|${t.ext.group}`;
    const stack = t.ext.group ? stacks.get(key) : null;
    if (!stack || stack.length < 2) parent.children.push(node(t));
    else if (!placed.has(key)) {
      placed.add(key);
      parent.children.push({ id: uuid(), kind: 'folder', excluded: false, name: folderName(stack),
        expanded: false, children: stack.map(node) });
    }
  }
  const all = [defaultTree, ...trees.values()];
  const activeTab = list[windows.get(windowId)?.activeIndex ?? 0] ?? list[0];
  documentWindows.push({
    id: uuid(), order: documentWindows.length, expanded: true, excluded: false,
    active: nodes.get(activeTab.id) ?? null, browserOrder: list.map((t) => nodes.get(t.id)), trees: all,
  });
  for (const t of all) {
    const count = (items) => items.reduce((sum, c) => sum + (c.kind === 'tab' ? 1 : count(c.children)), 0);
    report.push(`  Window ${documentWindows.length}  ${(t.isDefault ? 'Dynamic' : t.name).padEnd(24)}` +
      `${String(count(t.children)).padStart(4)} tabs  ${t.children.filter((c) => c.kind === 'folder').length} folders`);
  }
}

const now = new Date();
const title = sessionEntry?.title || 'Vivaldi import';
const deviceId = Buffer.from(crypto.getRandomValues(new Uint8Array(2))).toString('hex');
const base64 = (bytes) => Buffer.from(bytes).toString('base64');
const random = (length) => crypto.getRandomValues(new Uint8Array(length));
const document = {
  info: {
    deviceId, deviceName: 'Vivaldi converter', installKey: base64(random(16)), fileType: 'named', scope: 'full',
    sessionId: uuid(), parentId: null, name: title, created: now.toISOString(), modified: now.toISOString(),
    trashed: null, order: null, appVersion: '0.9.0', platform: 'windows',
    summary: { tabs: open.length, trees: documentWindows.reduce((s, w) => s + w.trees.length, 0), windows: documentWindows.length },
  },
  trees: { windows: documentWindows },
  closed: { groups: [] },
  icons,
};

// ---------- encrypt (Session File Format sections 2 and 4) ----------
const alphabet = 'abcdefghijkmnpqrstuvwxyz23456789';
const passphrase = Array.from({ length: 4 }, () => Array.from({ length: 5 }, () => alphabet[randomInt(alphabet.length)]).join('')).join('-');
const subtle = crypto.subtle;
const salt = random(16);
const material = await subtle.importKey('raw', new TextEncoder().encode(passphrase), 'PBKDF2', false, ['deriveKey']);
const aes = { name: 'AES-GCM', length: 256 };
const passKey = await subtle.deriveKey({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations: 600000 }, material, aes, false, ['wrapKey']);
const masterKey = await subtle.generateKey(aes, true, ['wrapKey']);
const fileKey = await subtle.generateKey(aes, true, ['encrypt']);
const keyId = base64(random(16));
async function wrap(key, withKey) {
  const iv = random(12);
  return { alg: 'AES-GCM-256', iv: base64(iv), key: base64(await subtle.wrapKey('raw', key, withKey, { name: 'AES-GCM', iv })) };
}
const iv = random(12);
const encrypted = await subtle.encrypt({ name: 'AES-GCM', iv, additionalData: new TextEncoder().encode('ARBORA:1') },
  fileKey, new TextEncoder().encode(JSON.stringify(document)));
const header = {
  magic: 'ARBORA', format: 1,
  kdf: { alg: 'PBKDF2-SHA256', iterations: 600000, salt: base64(salt) },
  master: { keyId, ...await wrap(masterKey, passKey) },
  wrap: { keyId, ...await wrap(fileKey, masterKey) },
  body: { alg: 'AES-GCM-256', iv: base64(iv) },
};
const stamp = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}` +
  `_${String(now.getHours()).padStart(2, '0')}-${String(now.getMinutes()).padStart(2, '0')}-${String(now.getSeconds()).padStart(2, '0')}`;
const output = join(dirname(fileURLToPath(import.meta.url)), `session_${title.replace(/[\\/:*?"<>|]/g, '-')}_${stamp}_${deviceId}.arbora`);
writeFileSync(output, JSON.stringify(header) + '\n' + base64(encrypted), { flag: 'wx' });

console.log(`Read:    ${input}`);
if (sessionEntry) console.log(`Session: "${title}", saved ${new Date(sessionEntry.createtime).toLocaleString()}`);
if (!workspaces.size) console.log('Warning: workspace names not found; Trees are numbered.');
console.log(report.join('\n'));
console.log(`Total:   ${open.length} tabs\nWrote:   ${output}\nPassphrase for Import: ${passphrase}`);
