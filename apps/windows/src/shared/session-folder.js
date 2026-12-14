export const folderUnavailable =
  "Arbora can't reach the session folder. Your sessions are kept inside Arbora until it's back.";

export class SessionFolderUnavailable extends Error {
  constructor() {
    super(folderUnavailable);
  }
}

const readWrite = { mode: 'readwrite' };

export function chooseSessionDirectory() {
  // --D-- FI1 / LT4: the picker requires a user gesture in an extension page.
  return showDirectoryPicker({ ...readWrite, id: 'arbora-sessions' });
}

export function requestSessionDirectoryAccess(directory) {
  return directory.requestPermission(readWrite);
}

export async function directoryEntries(directory) {
  if (!directory) throw new SessionFolderUnavailable();
  // --D-- FI1 / LT4: the stored handle is usable by the worker only while write permission persists.
  try {
    if (await directory.queryPermission(readWrite) !== 'granted') throw new SessionFolderUnavailable();
    const entries = new Map();
    for await (const [name, handle] of directory.entries()) entries.set(name, handle);
    return entries;
  } catch {
    throw new SessionFolderUnavailable();
  }
}

export function sessionFilename({ fileType, name, scope, deviceId, created }) {
  if (fileType === 'current') return `session_current_${deviceId}.arbora`;
  const date = new Date(created);
  const pad = (value) => String(value).padStart(2, '0');
  const stamp = `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}_${pad(date.getHours())}-${pad(date.getMinutes())}`;
  const label = fileType === 'auto' ? 'auto_saved' : name.replace(/[\\/:*?"<>|\u0000-\u001f]/g, '-');
  const scopeSuffix = fileType === 'named' && scope !== 'full' ? '_' + scope : '';
  return `session_${label}${scopeSuffix}_${stamp}_${deviceId}.arbora`;
}

export function availableFilename(preferred, entries) {
  const existing = new Set([...entries.keys()].map((name) => name.toLowerCase()));
  let name = preferred;
  let copy = 2;
  while (existing.has(name.toLowerCase())) name = `${preferred.slice(0, -7)} (${copy++}).arbora`;
  return name;
}

export function filenameDeviceId(name) {
  return /_([a-f0-9]{4})(?: \(\d+\))?\.arbora$/i.exec(name)?.[1].toLowerCase();
}

export async function writeSessionAtomically(directory, name, text, previous, expectedText) {
  // A different browser profile or File Explorer can change the folder after the scan.
  const existing = await directory.getFileHandle(name).catch((error) => {
    if (error.name !== 'NotFoundError') throw error;
  });
  if (Boolean(existing) !== Boolean(previous) || (existing && !await existing.isSameEntry(previous))) {
    throw new DOMException('The target file changed before the write.', 'InvalidModificationError');
  }
  const handle = existing ?? await directory.getFileHandle(name, { create: true });
  let writer;
  try {
    // createWritable stages bytes in Chromium's temporary swap file and replaces the
    // target on close. A separate local .tmp rename isn't available in default Chromium.
    writer = await handle.createWritable({ mode: 'exclusive' });
    if (expectedText !== undefined && await (await handle.getFile()).text() !== expectedText) {
      throw new DOMException('The target file changed before the write.', 'InvalidModificationError');
    }
    await writer.write(text);
    await writer.close();
    return handle;
  } catch (error) {
    await writer?.abort().catch(() => {});
    if (!previous) {
      // File System Access can create an empty target before the swap. Remove only our
      // still-empty target if another writer hasn't replaced it.
      try {
        const current = await directory.getFileHandle(name);
        if (await handle.isSameEntry(current) && (await current.getFile()).size === 0) {
          await directory.removeEntry(name);
        }
      } catch {
        // The folder may have disappeared while the write was in progress.
      }
    }
    throw error;
  }
}

export function sessionSaveError(name, error) {
  if (error instanceof SessionFolderUnavailable) return error;
  const reason = {
    NotAllowedError: 'the folder is read-only or write permission was lost',
    NoModificationAllowedError: 'the file is locked or read-only',
    QuotaExceededError: 'the disk is full',
    NotFoundError: 'the folder or file was moved or deleted',
    InvalidModificationError: 'the target file changed before the write',
  }[error.name] ?? 'the file could not be written';
  return new Error(`Arbora couldn't save "${name}": ${reason}. Nothing open was changed.`, { cause: error });
}
