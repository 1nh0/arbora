import { directoryEntries, SessionFolderUnavailable, writeSessionAtomically } from '../shared/session-folder.js';
import { isDeviceFile, isKeyConflict, keyFilename, ownConflict } from './sync-files.js';

export const folderNotice = 'Your sync files stay in a folder you control, and a tool like Syncthing copies them between your devices. With a device-to-device tool, no cloud company stores your files. Changing the passphrase needs care: do it on one device while your other devices are on and synced.';
export const folderUnavailable = "Arbora can't reach the sync folder. Syncing is paused until it's back.";

export class SyncLocationUnavailable extends Error {
  constructor() {
    super(folderUnavailable);
  }
}

export function chooseSyncDirectory() {
  // --D-- YL2/YL6, FI1/LT4: pick from the extension page and keep the granted handle in IndexedDB.
  return showDirectoryPicker({ id: 'arbora-sync', mode: 'readwrite' });
}

export async function validateSyncDirectory(directory, sessionDirectory) {
  if (sessionDirectory && await sessionDirectory.resolve(directory) !== null) {
    throw new Error('Choose a folder other than your session folder.');
  }
}

const revision = (file) => file && `${file.lastModified}:${file.size}`;

// The engine consumes list/read/write/delete/changes. Entries carry an opaque revision
// and an implementation-specific handle; changes compares revisions without reading text.
export function openSyncFolder({ directory }) {
  async function list() {
    let handles;
    try {
      handles = await directoryEntries(directory);
    } catch (error) {
      if (error instanceof SessionFolderUnavailable) throw new SyncLocationUnavailable();
      throw error;
    }
    const entries = new Map();
    for (const [name, handle] of handles) {
      if (!isDeviceFile(name) && name !== keyFilename && !isKeyConflict(name) && !ownConflict(name)) continue;
      if (handle.kind !== 'file') {
        entries.set(name, { kind: handle.kind });
        continue;
      }
      let file;
      try {
        file = await handle.getFile();
      } catch (error) {
        if (error.name === 'NotAllowedError') throw new SyncLocationUnavailable();
        if (!['NotFoundError', 'NotReadableError'].includes(error.name)) throw error;
      }
      entries.set(name, { kind: handle.kind, handle, file, revision: revision(file) });
    }
    return entries;
  }

  return {
    list,
    changes(entries, previous) {
      // YL6: a file that can't be opened has no revision; it is listed again so it is retried.
      return [...entries].filter(([name, entry]) => entry.kind === 'file' && (!entry.file || entry.revision !== previous.get(name)?.revision));
    },
    async read(entry) {
      if (!entry?.file) return null;
      try {
        return await entry.file.text();
      } catch (error) {
        // --D-- YL6/YLT7: a sync tool may still be copying or replacing this file.
        if (['NotFoundError', 'NotReadableError'].includes(error.name)) return null;
        if (error.name === 'NotAllowedError') throw new SyncLocationUnavailable();
        throw error;
      }
    },
    async write(name, text, entry, expectedText) {
      if (entry && !entry.file) throw new Error('The sync file name is already in use.');
      try {
        // --D-- YL6: use the same temporary swap and close as session files.
        await writeSessionAtomically(directory, name, text, entry?.handle, entry ? expectedText : '');
      } catch (error) {
        if (error.name === 'NotAllowedError') throw new SyncLocationUnavailable();
        throw error;
      }
    },
    async delete(name, entry) {
      if (!entry?.file) return false;
      try {
        const handle = await directory.getFileHandle(name);
        if (await handle.isSameEntry(entry.handle) && revision(await handle.getFile()) === entry.revision) {
          await directory.removeEntry(name);
          return true;
        }
        return false;
      } catch (error) {
        if (error.name === 'NotAllowedError') throw new SyncLocationUnavailable();
        if (error.name !== 'NotFoundError') throw error;
        return true;
      }
    },
  };
}
