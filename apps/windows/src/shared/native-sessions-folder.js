// #75 Import Vivaldi session: the folder that holds Vivaldi's saved sessions (…\User Data\Default\Sessions).
// Arbora only reads it (mode 'read'); nothing is written there. The folder handle is kept in
// IndexedDB (a handle can't be stored in chrome.storage), in its own database so it doesn't touch
// the session folder or sync storage.
import { openDatabase, runTransaction } from './indexed-db.js';

const store = 'native-sessions';
const folderKey = 'folder';
const readOnly = { mode: 'read' };

async function access(mode, action) {
  const database = await openDatabase('arbora-native-sessions', 1, (db) => db.createObjectStore(store));
  try {
    return await runTransaction(database, store, mode, (tx) => action(tx.objectStore(store)));
  } finally {
    database.close();
  }
}

export function readNativeSessionsFolder() {
  return access('readonly', (records) => records.get(folderKey));
}

// Needs a user gesture (a click in an extension page).
export async function chooseNativeSessionsFolder() {
  const directory = await showDirectoryPicker({ ...readOnly, id: 'arbora-native-sessions' });
  // If it can't be remembered, it still works until the page closes.
  await access('readwrite', (records) => records.put(directory, folderKey)).catch(() => {});
  return directory;
}

export function forgetNativeSessionsFolder() {
  return access('readwrite', (records) => records.delete(folderKey));
}

// 'granted', 'prompt' or 'denied'.
export function nativeSessionsPermission(directory) {
  return directory.queryPermission(readOnly);
}

// Needs a user gesture.
export function requestNativeSessionsAccess(directory) {
  return directory.requestPermission(readOnly);
}

// Files directly in the folder (not in subfolders), for the Settings line that shows the link works.
export async function nativeSessionFiles(directory) {
  const files = [];
  for await (const [name, handle] of directory.entries()) if (handle.kind === 'file') files.push(name);
  return files.sort();
}

// Everything directly in the folder, for the contents box in Settings: folders first, then files,
// each sorted by name. Files carry their size and last-modified time (null if a file can't be read).
export async function nativeFolderContents(directory) {
  const entries = [];
  for await (const [name, handle] of directory.entries()) {
    if (handle.kind === 'directory') {
      entries.push({ name, kind: 'directory' });
      continue;
    }
    try {
      const file = await handle.getFile();
      entries.push({ name, kind: 'file', size: file.size, modified: file.lastModified });
    } catch {
      entries.push({ name, kind: 'file', size: null, modified: null });
    }
  }
  const byName = (a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' });
  return [
    ...entries.filter(({ kind }) => kind === 'directory').sort(byName),
    ...entries.filter(({ kind }) => kind === 'file').sort(byName),
  ];
}
