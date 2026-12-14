/* Arbora for Android sync: the sync folder (a folder that Syncthing or a similar tool keeps in step
 * between devices). It uses the browser's File System Access API. Whether Vivaldi on Android offers it
 * is the open live test (Sync Functions List YLT6); when it doesn't, Arbora says so and does nothing else. */
'use strict';
(() => {
  const files = globalThis.ArboraSyncFiles;
  const readWrite = {mode: 'readwrite'};

  const folderUnavailable = "Arbora can't reach the sync folder. Syncing is paused until it's back.";
  const noFolderSupport = "This browser can't choose a folder for Arbora, so this phone can't sync yet.";
  const folderNotice = 'Your sync files stay in a folder you control, and a tool like Syncthing copies them between your devices. With a device-to-device tool, no cloud company stores your files. Changing the passphrase needs care: do it on one device while your other devices are on and synced.';

  class SyncLocationUnavailable extends Error {
    constructor() { super(folderUnavailable); }
  }

  const supported = () => typeof globalThis.showDirectoryPicker === 'function';

  // Must be called from the dashboard page, in response to a tap (the picker needs a user gesture).
  function chooseDirectory() {
    if (!supported()) throw new Error(noFolderSupport);
    return globalThis.showDirectoryPicker({id: 'arbora-sync', mode: 'readwrite'});
  }

  // Must be called from the dashboard page after a tap: asks again for the folder chosen before.
  async function requestAccess(directory) {
    if (!directory || typeof directory.requestPermission !== 'function') return false;
    try {
      const before = await directory.queryPermission(readWrite);
      if (before === 'granted') return true;
      const after = await directory.requestPermission(readWrite);
      globalThis.ArboraDebug?.log('folder-permission-asked', {before, after});
      return after === 'granted';
    } catch (error) {
      globalThis.ArboraDebug?.log('folder-permission-ask-failed', error);
      return false;
    }
  }

  // AF: grant the stored folder again without the picker. Called from the dashboard page in response to a
  // tap (requestPermission needs one). Vivaldi may show a short Allow prompt, or grant it at once.
  async function regrant(directory, {knownLoss = false} = {}) {
    const started = Date.now();
    if (!directory || typeof directory.requestPermission !== 'function') return {ok: false, before: 'no-handle', after: null, ms: 0};
    let before;
    try { before = await directory.queryPermission(readWrite); } catch (error) { before = 'error: ' + String(error?.name || error); }
    if (before === 'granted' && !knownLoss) return {ok: true, before, after: 'granted', ms: Date.now() - started};
    try {
      const after = await directory.requestPermission(readWrite);
      return {ok: after === 'granted', before, after, ms: Date.now() - started};
    } catch (error) {
      return {ok: false, before, after: null, ms: Date.now() - started, error};
    }
  }

  const loss = (operation, reason) => globalThis.ArboraLogStore?.reportAccessLoss(operation, reason);
  const accessError = (operation, error) => {
    if (['NotAllowedError','SecurityError'].includes(error?.name)) { loss(operation, error.name); return true; }
    return false;
  };
  const revision = file => file && `${file.lastModified}:${file.size}`;

  // Debug (AE): when this context last reached the folder, so a lost permission shows how long it lasted.
  const startedAt = Date.now();
  let lastOkAt = null, lostAt = null;
  const seconds = ms => ms === null ? null : Math.round(ms / 1000);
  async function directoryEntries(directory) {
    if (!directory) { loss('sync-list','no-handle'); globalThis.ArboraDebug?.log('folder-no-handle'); throw new SyncLocationUnavailable(); }
    try {
      // The stored handle only works in the worker while write permission persists.
      const permission = await directory.queryPermission(readWrite);
      if (permission !== 'granted') {
        lostAt ??= Date.now();
        loss('sync-list','permission-' + permission);
        globalThis.ArboraDebug?.log('folder-permission', {permission, sinceLastOkSec: seconds(lastOkAt === null ? null : Date.now() - lastOkAt),
          contextAgeSec: seconds(Date.now() - startedAt), okInThisContext: lastOkAt !== null,
          where: typeof document === 'undefined' ? 'worker' : 'page'});
        throw new SyncLocationUnavailable();
      }
      const entries = new Map();
      for await (const [name, handle] of directory.entries()) entries.set(name, handle);
      if (lostAt !== null || lastOkAt === null) {
        globalThis.ArboraDebug?.log('folder-ok', {files: entries.size, wasLostSec: seconds(lostAt === null ? null : Date.now() - lostAt),
          contextAgeSec: seconds(Date.now() - startedAt)});
      }
      lastOkAt = Date.now(); lostAt = null;
      return entries;
    } catch (error) {
      if (!(error instanceof SyncLocationUnavailable)) {
        if (!accessError('sync-list',error)) loss('sync-list','root-unreachable');
        globalThis.ArboraDebug?.log('folder-unreachable', {error, sinceLastOkSec: seconds(lastOkAt === null ? null : Date.now() - lastOkAt)});
      }
      throw new SyncLocationUnavailable();
    }
  }
  // Page side (debug): the permission the dashboard itself sees for the stored folder, to compare with the worker.
  async function pagePermission(directory) {
    try { return directory ? await directory.queryPermission(readWrite) : 'no-handle'; } catch (error) { return 'error: ' + String(error?.name || error); }
  }

  // The engine uses list / changes / read / write / delete and opaque entries with a revision.
  function open({directory}) {
    async function list() {
      const handles = await directoryEntries(directory);
      const entries = new Map();
      for (const [name, handle] of handles) {
        // Temporary files and conflict copies of sync tools are ignored.
        if (!files.isDeviceFile(name) && name !== files.keyFilename) continue;
        if (handle.kind !== 'file') {
          entries.set(name, {kind: handle.kind});
          continue;
        }
        let file;
        try {
          file = await handle.getFile();
        } catch (error) {
          if (accessError('sync-list',error)) throw new SyncLocationUnavailable();
          if (!['NotFoundError', 'NotReadableError'].includes(error.name)) throw error;
        }
        entries.set(name, {kind: handle.kind, handle, file, revision: revision(file)});
      }
      return entries;
    }

    return {
      list,
      // A file that can't be opened has no revision, so it is listed again and retried.
      changes: (entries, previous) => [...entries].filter(([name, entry]) =>
        entry.kind === 'file' && (!entry.file || entry.revision !== previous.get(name)?.revision)),
      async read(entry) {
        if (!entry?.file) return null;
        try {
          return await entry.file.text();
        } catch (error) {
          // The sync tool may still be copying or replacing this file.
          if (['NotFoundError', 'NotReadableError'].includes(error.name)) return null;
          if (accessError('sync-read',error)) throw new SyncLocationUnavailable();
          throw error;
        }
      },
      async write(name, text, entry, expectedText) {
        if (entry && !entry.file) throw new Error('The sync file name is already in use.');
        try {
          const existing = await directory.getFileHandle(name).catch(error => {
            if (error.name !== 'NotFoundError') throw error;
          });
          if (Boolean(existing) !== Boolean(entry?.handle) || (existing && !await existing.isSameEntry(entry.handle))) {
            throw new DOMException('The target file changed before the write.', 'InvalidModificationError');
          }
          const handle = existing ?? await directory.getFileHandle(name, {create: true});
          let writer;
          try {
            // createWritable stages the bytes in a temporary swap file and replaces the target on close.
            writer = await handle.createWritable({mode: 'exclusive'}).catch(error => {
              if (error instanceof TypeError) return handle.createWritable();
              throw error;
            });
            if (existing && expectedText !== undefined && await (await handle.getFile()).text() !== expectedText) {
              throw new DOMException('The target file changed before the write.', 'InvalidModificationError');
            }
            await writer.write(text);
            await writer.close();
          } catch (error) {
            await writer?.abort().catch(() => {});
            if (!existing) await directory.removeEntry(name).catch(() => {});
            throw error;
          }
        } catch (error) {
          if (accessError('sync-write',error)) throw new SyncLocationUnavailable();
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
          if (accessError('sync-delete',error)) throw new SyncLocationUnavailable();
          if (error.name !== 'NotFoundError') throw error;
          return true;
        }
      },
    };
  }

  globalThis.ArboraSyncLocation = {
    open, chooseDirectory, requestAccess, regrant, pagePermission, supported, SyncLocationUnavailable, folderUnavailable, noFolderSupport, folderNotice,
  };
})();
