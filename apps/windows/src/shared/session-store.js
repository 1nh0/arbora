import { openDatabase, runTransaction } from './indexed-db.js';
import {
  createMasterCredential, decryptSession, derivePassphraseKey, encodeBase64, encryptSession as encrypt,
  importMasterCredential,
  matchesSessionKey, newPassphraseKey, parseSessionFile, randomBytes, relockMaster, rewrapSession,
  usesPassphraseLock, validatePassphrase, verifyMasterPassphrase, wrongPassphrase,
} from './session-crypto.js';
import { buildSessionDocument, readSessionDocument, validDeviceName } from './session-document.js';
import {
  availableFilename, directoryEntries, filenameDeviceId, sessionFilename, SessionFolderUnavailable,
  sessionSaveError, writeSessionAtomically,
} from './session-folder.js';

const store = 'files';
const stateKey = 'installation';
const summaryKey = 'session-summaries';
const lockName = 'arbora-session-files';
export const maxSafetyCopies = 5;
export const sessionFolderAlarm = 'session-folder-check';
export const autoSaveKey = 'autoSaveSessions';

// Native Closed history IDs belong to the profile that issued them.
function clearClosedHistoryIds(document) {
  function clear(node) {
    if (node.kind === 'tab') node.vivaldiSessionId = null;
    else node.children.forEach(clear);
  }
  document.closed?.groups.forEach(({ items }) => items.forEach(clear));
}

function createInstallation() {
  const deviceId = Array.from(randomBytes(2), (byte) => byte.toString(16).padStart(2, '0')).join('');
  return {
    device: { deviceId, deviceName: 'Windows ' + deviceId, installKey: encodeBase64(randomBytes(16)) },
    waiting: [], failures: 0, unavailable: false,
  };
}

export async function openSessionStore(appVersion = chrome.runtime.getManifest().version) {
  const database = await openDatabase('arbora-session-files', 1, (db) => db.createObjectStore(store));

  function persist(state, { clearIndex = false } = {}) {
    return runTransaction(database, store, 'readwrite', (tx) => {
      const files = tx.objectStore(store);
      if (clearIndex) files.delete(summaryKey);
      return files.put(state, stateKey);
    });
  }

  // FI8 / PF-03: the file fingerprints cover the current directory only. The index
  // contains list metadata and ownership results, never the decrypted tab data.
  function readIndex() {
    return runTransaction(database, store, 'readonly', (tx) => tx.objectStore(store).get(summaryKey))
      .then((index) => index ?? new Map());
  }

  function writeIndex(index) {
    return runTransaction(database, store, 'readwrite', (tx) => tx.objectStore(store).put(index, summaryKey));
  }

  function summary(filename, { info }) {
    const { installKey, ...listed } = info;
    return { filename, info: listed };
  }

  const fingerprint = ({ size, lastModified }) => ({ size, lastModified });
  const sameFile = (a, b) => a?.size === b.size && a.lastModified === b.lastModified;
  const internalKey = (sessionId) => 'internal:' + sessionId;

  // Settings, the panel and the worker share a lock. Only the worker's existing queue
  // changes live state. These operations never change the browser or the live model.
  function run(action) {
    return navigator.locks.request(lockName, async () => {
      let state = await runTransaction(database, store, 'readonly', (tx) => tx.objectStore(store).get(stateKey));
      if (!state) {
        state = createInstallation();
        await persist(state);
      }
      if (state.credential && !state.credential.master) {
        const legacy = state.credential;
        state.credential = await createMasterCredential(legacy, { retainLegacyKey: true });
        if (state.rotation) {
          const pending = state.rotation.credential;
          const next = await relockMaster(state.credential, pending);
          state.rotation = { credential: { ...next, legacy: { ...pending, master: next.master } } };
        }
        // Commit both keys before converting any file so restart can read either layout.
        delete state.check;
        await persist(state, { clearIndex: true });
      }
      return action(state);
    });
  }

  // Retained for review of the older layout. New wraps use fully random IVs.
  // The old writer reserved each wrap nonce before encryption under the same cross-context lock.
  // A failed write or worker restart consumes the reservation, so it cannot repeat.
  // The body uses a different, freshly generated file key on each encryption.
  async function reserveWrapIv(credential) {
    const key = 'wrap-iv:' + credential.kdf.salt;
    const saved = await runTransaction(database, store, 'readonly', (tx) => tx.objectStore(store).get(key));
    const { prefix, next } = saved ?? { prefix: randomBytes(8), next: 0 };
    if (next > 0xffff_ffff) throw new Error('Change the passphrase before writing more session files.');
    const iv = new Uint8Array(12);
    iv.set(prefix);
    new DataView(iv.buffer).setUint32(8, next);
    await runTransaction(database, store, 'readwrite', (tx) => tx.objectStore(store).put({ prefix, next: next + 1 }, key));
    return iv;
  }

  const writerInfo = (state) => ({ ...state.device, appVersion });
  const owns = (state, { info }) =>
    info.deviceId === state.device.deviceId && info.installKey === state.device.installKey;

  function requireKey(state) {
    if (!state.credential) throw new Error('Set up a passphrase to save session files.');
  }

  async function readWithKeys(handle, credentials, diskFile, recorder) {
    const read = async () => (diskFile ?? await handle.getFile()).text();
    const text = recorder ? await recorder.step('read-bytes',read) : await read();
    return openWithKeys(text, credentials,recorder);
  }

  async function openWithKeys(text, credentials,recorder) {
    const file = parseSessionFile(text);
    for (const credential of credentials) {
      if (!matchesSessionKey(file.header, credential)) continue;
      try {
        const decoded = recorder ? await recorder.step('decrypt',()=>decryptSession(file,credential)) : await decryptSession(file,credential);
        const document = recorder ? await recorder.step('validate',()=>readSessionDocument(decoded)) : readSessionDocument(decoded);
        return { document, file, credential, text };
      } catch (error) {
        if (error.message !== wrongPassphrase) throw error;
      }
    }
    return null;
  }

  // An interrupted write can leave a zero-byte file. It is replaceable leftover, not a clash.
  const isEmptyFile = async (handle) => handle.kind === 'file' && (await handle.getFile()).size === 0;

  async function readOwned(state, handle, credentials,recorder) {
    const entry = await readWithKeys(handle, credentials,undefined,recorder);
    return entry && owns(state, entry.document) ? entry : null;
  }

  // --D-- FI8 / LT5 and FI9 / LT13: re-enumerate so external changes are seen
  // and verify ownership with the decrypted install key. The suffix is only a
  // filter for unreadable candidates. A readable file's info decides ownership.
  async function classify(state, entries, credentials, files = new Map()) {
    const owned = [];
    const clashes = [];
    const readable = [];
    for (const [name, handle] of entries) {
      if (handle.kind !== 'file' || !/\.arbora$/i.test(name)) continue;
      const file = files.get(name) ?? await handle.getFile().catch((error) => {
        if (error.name !== 'NotFoundError') throw error;
      });
      if (!file?.size) continue;
      const suffix = filenameDeviceId(name);
      const match = await readWithKeys(handle, credentials, file).catch((error) => {
        if (error.name === 'NotFoundError') return undefined;
        if (error instanceof DOMException) throw error;
        return null;
      });
      if (match) readable.push({ name, handle, ...match });
      if (match && owns(state, match.document)) owned.push(readable.at(-1));
      else if ((match ? match.document.info.deviceId : match === null && suffix) === state.device.deviceId) {
        clashes.push({ name, handle });
      }
    }
    return { owned, clashes, readable };
  }

  // --D-- EN8 / LT18: the existing file key is re-wrapped and the original
  // ciphertext is carried through the same atomic replacement as other writes.
  function convertLegacy(file, credential) {
    // After an ordinary passphrase change, a restored backup must still open
    // with its original passphrase. Reset retires this compatibility key.
    return rewrapSession(file, credential, credential, { kdf: file.header.kdf, master: credential.legacy.master });
  }

  // --D-- FI8 / LT5 and FI9 / LT13: re-enumerate and recheck changed files using their install key.
  async function indexFolder(state, entries) {
    const previous = await readIndex();
    const index = new Map();
    let changed = false;
    for (const [name, handle] of entries) {
      if (handle.kind !== 'file' || !/\.arbora$/i.test(name)) continue;
      let file = await handle.getFile().catch((error) => {
        if (error.name !== 'NotFoundError') throw error;
      });
      if (!file?.size) continue;
      const cached = previous.get(name);
      if (sameFile(cached, file) && !cached.retryConversion) {
        index.set(name, cached);
        continue;
      }
      const { owned, clashes, readable } = await classify(
        state, new Map([[name, handle]]), [state.credential], new Map([[name, file]]));
      const [entry] = readable;
      let retryConversion = false;
      if (entry && !entry.file.header.master) {
        try {
          const converted = await convertLegacy(entry.file, entry.credential);
          await writeSessionAtomically(state.directory, name, converted, handle, entry.text);
          file = await handle.getFile();
        } catch {
          // Keep the entry readable and try conversion again, even with the same fingerprint.
          retryConversion = true;
        }
      }
      index.set(name, {
        ...fingerprint(file),
        ...(retryConversion && { retryConversion }),
        ...(owned.length && { session: summary(name, owned[0].document) }),
        ...(clashes.length && { clash: true }),
      });
      changed = true;
    }
    if (changed || previous.size !== index.size) await writeIndex(index);
    return index;
  }

  async function indexWritten(state, name, document, handle) {
    const index = await readIndex();
    try {
      const file = await (handle ?? await state.directory.getFileHandle(name)).getFile();
      index.set(name, { ...fingerprint(file), session: summary(name, document) });
    } catch {
      // A file moved immediately after the write will be picked up at the next folder check.
      index.delete(name);
    }
    await writeIndex(index);
  }

  async function removeFile(state, filename) {
    await state.directory.removeEntry(filename);
    const index = await readIndex();
    if (index.delete(filename)) await writeIndex(index);
  }

  async function finishRotation(state, entries = null) {
    if (!state.rotation) return;
    entries ??= state.directory ? await directoryEntries(state.directory) : new Map();
    const next = state.rotation.credential;
    const { owned, readable } = await classify(state, entries, [state.credential, next]);
    const targets = state.rotation.reset || state.rotation.syncAdoption ? owned : readable;
    for (const { name, handle, file, credential, document, text } of targets) {
      if (usesPassphraseLock(file.header, next)) continue;
      await writeSessionAtomically(state.directory, name, await rewrapSession(file, credential, next), handle, text);
      if (owns(state, document)) await indexWritten(state, name, document, handle);
    }
    const waiting = [];
    for (const entry of state.waiting) {
      const match = await openWaiting(entry, [state.credential, next]);
      const text = match ? await rewrapSession(match.file, match.credential, next) : entry.text;
      waiting.push({ ...entry, text });
    }
    if (state.rotation.syncChange) state.syncChange = state.rotation.syncChange;
    await persist({ ...state, credential: next, rotation: null, waiting });
    state.credential = next;
    state.rotation = null;
    state.waiting = waiting;
  }

  function openWaiting(entry, credentials) {
    return entry.text ? openWithKeys(entry.text, credentials).catch(() => null) : null;
  }

  async function convertWaiting(state) {
    if (state.rotation || !state.credential?.legacy) return;
    let changed = false;
    const waiting = [];
    for (const entry of state.waiting) {
      const match = await openWaiting(entry, [state.credential]);
      if (match && !match.file.header.master) {
        waiting.push({ ...entry, text: await convertLegacy(match.file, state.credential) });
        changed = true;
      } else waiting.push(entry);
    }
    if (changed) {
      await persist({ ...state, waiting });
      state.waiting = waiting;
    }
  }

  // SS4: keep the newest 5 safety copies. Copies the user moved to the Trash are theirs to delete.
  // NS5 (#155, owner decision (c)): `keep` is the safety copy being opened. It is never removed by the
  // rotation its own opening causes, so the list may hold 6 for that moment; the next automatic
  // safety copy brings it back to 5.
  async function pruneWaitingCopies(state, keep = null) {
    const autos = state.waiting.filter((entry) => entry.type === 'auto' && !entry.trashed);
    const surplus = new Set();
    for (const entry of autos.slice(0, Math.max(0, autos.length - maxSafetyCopies))) {
      if (keep && internalKey((await waitingDocument(state, entry)).info.sessionId) === keep) continue;
      surplus.add(entry);
    }
    if (surplus.size) state.waiting = state.waiting.filter((entry) => !surplus.has(entry));
  }

  async function pruneFolderCopies(state, entries, keep = null) {
    try {
      const index = await indexFolder(state, entries);
      const copies = [...index.values()].map(({ session }) => session)
        .filter((session) => session?.info.fileType === 'auto' && !session.info.trashed && !session.info.importedCurrent)
        .sort((a, b) => b.info.created.localeCompare(a.info.created) || b.filename.localeCompare(a.filename));
      for (const { filename } of copies.slice(maxSafetyCopies)) {
        if (filename === keep) continue;
        await removeFile(state, filename);
        entries.delete(filename);
      }
    } catch {
      // The extra copies are removed the next time a safety copy is written.
    }
  }

  async function saveDocument(state, document, entries, { current = false, text, filename } = {}) {
    const preferred = sessionFilename(document.info);
    let name = filename ?? preferred;
    let handle;
    if (current) {
      name = [...entries.keys()].find((entry) => entry.toLowerCase() === preferred) ?? preferred;
      handle = entries.get(name);
      if (handle?.kind !== 'file' && handle) throw new Error('The Current file name is already in use.');
      if (handle && text === await (await handle.getFile()).text()) return name;
      if (handle && !await isEmptyFile(handle) && !await readOwned(state, handle, [state.credential])) {
        throw new Error('The Current file name is held by another installation.');
      }
    } else if (filename) {
      handle = entries.get(filename);
      const previous = handle?.kind === 'file' && await readOwned(state, handle, [state.credential]);
      if (!previous || previous.document.info.sessionId !== document.info.sessionId) {
        throw new Error('The session file was moved or replaced.');
      }
    } else {
      name = availableFilename(preferred, entries);
    }
    text ??= await encrypt(document, state.credential);
    const written = await writeSessionAtomically(state.directory, name, text, handle);
    entries.set(name, written);
    await indexWritten(state, name, document, written);
    return name;
  }

  async function flush(state) {
    let entries;
    let wroteSafetyCopy = false;
    try {
      await convertWaiting(state);
      entries = state.directory ? await directoryEntries(state.directory) : null;
      await finishRotation(state, entries);
      if (!entries) return;
      for (const entry of state.waiting) {
        const match = await openWaiting(entry, [state.credential]);
        if (!match) continue;
        const { document } = match;
        if (document.info.fileType === 'current') {
          await saveDocument(state, document, entries, { current: true, text: entry.text });
        } else {
          const name = entry.filename ?? availableFilename(sessionFilename(document.info), entries);
          if (!entry.filename) {
            entry.filename = name;
            await persist(state);
          }
          const previous = entries.get(name);
          const existing = previous?.kind === 'file' && await (await previous.getFile()).text();
          const alreadySaved = existing === entry.text || Boolean(existing &&
            (await readOwned(state, previous, [state.credential]).catch(() => null))
              ?.document.info.sessionId === document.info.sessionId);
          if (!alreadySaved) {
            if (previous) {
              delete entry.filename;
              await persist(state);
              throw new Error('The safety copy name is already in use.');
            }
            await writeSessionAtomically(state.directory, name, entry.text, previous);
          }
          const handle = await state.directory.getFileHandle(name);
          entries.set(name, handle);
          if (!alreadySaved) await indexWritten(state, name, document, handle);
          wroteSafetyCopy ||= document.info.fileType === 'auto';
        }
        state.waiting = state.waiting.filter((pending) => pending !== entry);
        await persist(state);
      }
      if (state.failures || state.unavailable) {
        state.failures = 0;
        state.unavailable = false;
        await persist(state);
      }
      if (wroteSafetyCopy) await pruneFolderCopies(state, entries);
    } catch (error) {
      state.failures = Math.min(state.failures + 1, 3);
      state.unavailable ||= error instanceof SessionFolderUnavailable || state.failures >= 3;
      await persist(state);
    }
  }

  async function writableEntries(state) {
    requireKey(state);
    try {
      const entries = await directoryEntries(state.directory);
      if (state.unavailable && state.waiting.length) throw new SessionFolderUnavailable();
      await finishRotation(state, entries);
      return entries;
    } catch (error) {
      if (state.directory && error instanceof SessionFolderUnavailable) {
        state.unavailable = true;
        await persist(state);
      }
      throw error;
    }
  }

  const waitingDocument = (state, entry) => entry.document ??
    decryptSession(parseSessionFile(entry.text), state.credential).then(readSessionDocument);

  async function waitingSessions(state) {
    const sessions = [];
    for (const entry of state.waiting.filter((entry) => entry.type === 'auto')) {
      const document = entry.document ?? (await openWaiting(entry, [state.credential]))?.document;
      if (document) sessions.push(summary(internalKey(document.info.sessionId), document));
    }
    return sessions;
  }

  async function locate(state, filename, entries,recorder) {
    if (filename.startsWith('internal:')) {
      for (const entry of state.waiting.filter((entry) => entry.type === 'auto')) {
        const document = await waitingDocument(state, entry);
        if (internalKey(document.info.sessionId) === filename) return { document, entry };
      }
    } else {
      const handle = (entries ?? await writableEntries(state)).get(filename);
      const owned = handle?.kind === 'file' && await readOwned(state, handle, [state.credential],recorder);
      if (owned && owned.document.info.fileType !== 'current') return owned;
    }
    throw new Error("Arbora couldn't open this session.");
  }

  async function updateOrder(state, entries, filenames) {
    for (const [order, filename] of filenames.entries()) {
      if (!filename) continue;
      const { document } = await locate(state, filename, entries);
      if (document.info.order === order || document.info.trashed) continue;
      document.info.order = order;
      await saveDocument(state, document, entries, { filename });
    }
  }

  async function rotate(state, { current, passphrase, repeat, forgotten }, reset, syncChange) {
    requireKey(state);
    validatePassphrase(passphrase, repeat);
    const entries = state.directory ? await directoryEntries(state.directory) : new Map();
    if (state.rotation) {
      try {
        if (Boolean(state.rotation.reset) !== reset) throw new Error(wrongPassphrase);
        await verifyMasterPassphrase(state.rotation.credential, passphrase);
      } catch (error) {
        if (error.message !== wrongPassphrase) throw error;
        const action = state.rotation.reset ? 'An encryption reset' : 'A passphrase change';
        throw new Error(`${action} is in progress. Re-enter the new passphrase from that operation to finish it.`);
      }
      return finishRotation(state, entries);
    }
    if (!reset && !forgotten) {
      if (typeof current !== 'string') throw new Error(wrongPassphrase);
      await verifyMasterPassphrase(state.credential, current);
    }
    const passphraseKey = await newPassphraseKey(passphrase, repeat);
    const credential = reset
      ? await createMasterCredential(passphraseKey, { deviceKey: state.credential.deviceKey })
      : await relockMaster(state.credential, passphraseKey);
    state.rotation = { credential, reset, syncChange };
    await persist(state);
    await finishRotation(state, entries);
  }

  async function configureCredential(state, credential, directory = state.directory) {
    const waiting = [];
    for (const entry of state.waiting) {
      entry.document.info.deviceName = state.device.deviceName;
      waiting.push({ ...entry, document: undefined, text: await encrypt(entry.document, credential) });
    }
    const configured = { ...state, credential, directory, waiting };
    await persist(configured);
    await flush(configured);
  }

  return {
    close: () => database.close(),
    configuration: () => run((state) => ({
      deviceId: state.device.deviceId, deviceName: state.device.deviceName,
      directory: state.directory, configured: Boolean(state.credential), unavailable: state.unavailable,
    })),

    setDeviceName(deviceName) {
      if (!validDeviceName(deviceName)) throw new Error('Use 1 to 30 characters for the device name.');
      return run((state) => persist({ ...state, device: { ...state.device, deviceName } }));
    },

    async setup(directory, { passphrase, repeat, acknowledged, deviceName }) {
      if (!acknowledged) throw new Error('Confirm that you have read the passphrase warning.');
      if (deviceName !== undefined && !validDeviceName(deviceName)) {
        throw new Error('Use 1 to 30 characters for the device name.');
      }
      if (directory) await directoryEntries(directory);
      const passphraseKey = await newPassphraseKey(passphrase, repeat);
      return run(async (state) => {
        if (state.credential) throw new Error('A passphrase is already set.');
        const credential = await createMasterCredential(passphraseKey);
        state.device.deviceName = deviceName ?? state.device.deviceName;
        await configureCredential(state, credential, directory);
      });
    },

    setDirectory(directory) {
      return run(async (state) => {
        requireKey(state);
        const sameDirectory = state.directory && await directory.isSameEntry(state.directory);
        if (state.rotation && !sameDirectory) {
          throw new Error('Finish the passphrase change in the original session folder first.');
        }
        await directoryEntries(directory);
        if (!sameDirectory) {
          state.waiting.forEach((entry) => delete entry.filename);
          await writeIndex(new Map());
        }
        state.directory = directory;
        await persist(state);
        await flush(state);
      });
    },

    changePassphrase(values, syncChange) {
      return run((state) => rotate(state, values, false, syncChange));
    },

    resetEncryption(values, syncChange) {
      return run((state) => rotate(state, values, true, syncChange));
    },

    syncContext({ finishPending = true } = {}) {
      return run(async (state) => {
        if (finishPending) await finishRotation(state);
        return { device: writerInfo(state), directory: state.directory,
          credential: state.credential, syncChange: state.syncChange };
      });
    },

    adoptSyncKey(lock, passphrase) {
      return run(async (state) => {
        await finishRotation(state);
        const previous = state.credential;
        const sameKey = previous?.master.keyId === lock.master.keyId;
        if (!sameKey && passphrase === undefined) throw new Error(wrongPassphrase);
        const imported = passphrase === undefined ? previous :
          await importMasterCredential(lock, passphrase, previous?.deviceKey);
        if (sameKey && usesPassphraseLock(lock, previous)) return;
        const credential = { ...(sameKey ? previous : imported), ...lock };
        if (!previous) return configureCredential(state, credential);
        state.rotation = { credential, syncAdoption: true };
        await persist(state);
        await finishRotation(state);
      });
    },

    // SS4 decides when to call this. Store the waiting copy before attempting the folder
    // so a browser restart after a failed write can resume without losing any changes.
    keepAutomatic(stateSnapshot, info) {
      if (!['current', 'auto'].includes(info.fileType)) throw new TypeError('Expected a Current file or safety copy.');
      return run(async (state) => {
        const snapshotInfo = info.fileType === 'current' ? { ...state.currentInfo, ...info } : info;
        const document = await buildSessionDocument(stateSnapshot, snapshotInfo, writerInfo(state));
        const type = info.fileType;
        if (type === 'current') {
          const { sessionId, created } = document.info;
          state.currentInfo = { sessionId, created };
          state.waiting = state.waiting.filter((entry) => entry.type !== 'current');
        }
        const copy = state.credential
          ? { type, text: await encrypt(document, state.credential) }
          : { type, document };
        state.waiting.push(copy);
        await pruneWaitingCopies(state);
        await persist(state);
        await flush(state);
        return { waiting: state.waiting.length, unavailable: state.unavailable };
      });
    },

    // NS5 / FI11: replacement may proceed only after this copy is committed.
    // `keep` is the file name of the safety copy being opened (#155): rotation leaves it in the list.
    saveReplacementCopy(snapshot, keep = null) {
      return run(async (state) => {
        const document = await buildSessionDocument(snapshot, { fileType: 'auto' }, writerInfo(state));
        if (!state.directory) {
          state.waiting.push(state.credential
            ? { type: 'auto', text: await encrypt(document, state.credential) }
            : { type: 'auto', document });
          await pruneWaitingCopies(state, keep);
          return persist(state);
        }
        const entries = await writableEntries(state);
        await saveDocument(state, document, entries);
        await pruneFolderCopies(state, entries, keep);
      });
    },

    checkFolder({ retry = true } = {}) {
      return run(async (state) => {
        if (retry) await flush(state);
        else await convertWaiting(state);
        const result = {
          sessions: await waitingSessions(state), clashes: [], unavailable: state.unavailable, deviceId: state.device.deviceId,
        };
        if (!state.directory || state.rotation) return result;
        try {
          const entries = await directoryEntries(state.directory);
          for (const [name, { session, clash }] of await indexFolder(state, entries)) {
            if (clash) result.clashes.push({ name, handle: entries.get(name) });
            if (session && session.info.fileType !== 'current' && (!state.unavailable || session.info.fileType === 'auto')) {
              result.sessions.push(session);
            }
          }
          return result;
        } catch (error) {
          if (!(error instanceof SessionFolderUnavailable)) throw error;
          state.unavailable = true;
          await persist(state);
          return { ...result, unavailable: true };
        }
      });
    },

    retryAutomatic: () => run(flush),

    // EC2: the Current file, or if there is none the newest safety copy, from the folder or from
    // the copies kept inside Arbora. Returns the session document, or null.
    recoveryDocument() {
      return run(async (state) => {
        const found = [];
        const credentials = [state.credential, state.rotation?.credential].filter(Boolean);
        for (const entry of state.waiting) {
          try {
            found.push(entry.document ??
              readSessionDocument(await decryptSession(parseSessionFile(entry.text), state.credential)));
          } catch {
            // An unreadable waiting copy is skipped.
          }
        }
        if (state.directory && credentials.length) {
          try {
            const { owned } = await classify(state, await directoryEntries(state.directory), credentials);
            found.push(...owned.map(({ document }) => document));
          } catch {
            // The folder can't be reached; use what is kept inside Arbora.
          }
        }
        const newest = (type, field) => found.filter(({ info }) => info.fileType === type)
          .sort((a, b) => b.info[field].localeCompare(a.info[field]))[0];
        return newest('current', 'modified') ?? newest('auto', 'created') ?? null;
      });
    },

    saveNamed(stateSnapshot, info, filename) {
      return run(async (state) => {
        try {
          const entries = await writableEntries(state);
          const document = await buildSessionDocument(stateSnapshot, { ...info, fileType: 'named' }, writerInfo(state));
          return await saveDocument(state, document, entries, { filename });
        } catch (error) {
          throw sessionSaveError(info.name, error);
        }
      });
    },

    openFile(filename) {
      return run(async (state) => {
        const entries = await writableEntries(state);
        const handle = entries.get(filename);
        const entry = handle?.kind === 'file' && await readOwned(state, handle, [state.credential]);
        if (!entry) throw new Error("Arbora couldn't open this session.");
        return entry.document;
      });
    },

    readListedSession(filename,recorder) {
      return run(async (state) => (await locate(state, filename,undefined,recorder)).document);
    },

    changeTrash(filenames, action) {
      return run(async (state) => {
        const entries = filenames.some((name) => !name.startsWith('internal:')) ? await writableEntries(state) : null;
        const targets = new Map();
        for (const filename of new Set(filenames)) targets.set(filename, await locate(state, filename, entries));
        const parents = new Set([...targets.values()].map(({ document }) => document.info)
          .filter(({ parentId }) => parentId === null).map(({ sessionId }) => sessionId));
        if (entries && parents.size) {
          for (const [name, { session }] of await indexFolder(state, entries)) {
            if (parents.has(session?.info.parentId) && !targets.has(name)) {
              targets.set(name, await locate(state, name, entries));
            }
          }
        }
        const now = new Date().toISOString();
        for (const [filename, { document, entry }] of targets) {
          if (action === 'delete' && !document.info.trashed) continue;
          if (action === 'trash' && document.info.trashed) continue;
          document.info.trashed = action === 'trash' ? now : null;
          if (entry) {
            if (action === 'delete') state.waiting = state.waiting.filter((item) => item !== entry);
            else {
              entry.trashed = document.info.trashed;
              if (entry.document) entry.document = document;
              else entry.text = await encrypt(document, state.credential);
            }
            await persist(state);
          } else if (action === 'delete') {
            await removeFile(state, filename);
          } else {
            await saveDocument(state, document, entries, { filename });
          }
        }
      });
    },

    // NS6 / VR2: a parent's name and file name change, its versions follow; dates, order and contents stay.
    // Safety copies can't be renamed (NS10); versions are renamed through their parent (VR2).
    rename(filename, name) {
      return run(async (state) => {
        name = name.trim();
        if (!name) throw new Error('Enter a session name.');
        try {
          const entries = await writableEntries(state);
          const { document } = await locate(state, filename, entries);
          const { info } = document;
          if (info.fileType !== 'named' || info.parentId !== null || info.trashed) throw Object.assign(new Error("This session can't be renamed."), { plain: true });
          const targets = new Map([[filename, document]]);
          for (const [other, { session }] of await indexFolder(state, entries)) {
            if (session?.info.parentId === info.sessionId) {
              targets.set(other, (await locate(state, other, entries)).document);
            }
          }
          for (const [oldName, target] of targets) {
            if (target.info.name === name) continue;
            target.info.name = name;
            if (sessionFilename(target.info).toLowerCase() === oldName.toLowerCase()) {
              await saveDocument(state, target, entries, { filename: oldName });
              continue;
            }
            await saveDocument(state, target, entries);
            await removeFile(state, oldName);
            entries.delete(oldName);
          }
        } catch (error) {
          throw error.plain ? error : sessionSaveError(name, error);
        }
      });
    },

    // ED6 / NS6: write the Edit view's Trees (and Closed) into the same session file. The date created, name,
    // file name, Trash state and order stay; the date modified becomes now. Works for Trash rows (SM5) and for
    // safety copies still kept inside Arbora.
    saveEdited(filename, sessionId, contents) {
      return run(async (state) => {
        let name = '';
        try {
          const entries = filename.startsWith('internal:') ? null : await writableEntries(state);
          const { document, entry } = await locate(state, filename, entries);
          name = document.info.name || 'Autosaved Session';
          if (document.info.sessionId !== sessionId) throw Object.assign(new Error('The session was moved or replaced.'), { plain: true });
          const edited = readSessionDocument({
            ...document,
            info: { ...document.info, modified: new Date().toISOString() },
            trees: contents.trees,
            ...(document.closed && { closed: contents.closed ?? document.closed }),
          });
          if (entry) {
            if (entry.document) entry.document = edited;
            else entry.text = await encrypt(edited, state.credential);
            await persist(state);
            return filename;
          }
          return await saveDocument(state, edited, entries, { filename });
        } catch (error) {
          throw error.plain ? error : sessionSaveError(name, error);
        }
      });
    },

    // VR1 / VR2: a version is a full copy of all open windows under a parent full session. Only a named full
    // session that isn't itself a version can have versions; the version takes the parent's name (FI2).
    saveVersion(filename, stateSnapshot) {
      return run(async (state) => {
        let name = '';
        try {
          const entries = await writableEntries(state);
          const { info } = (await locate(state, filename, entries)).document;
          name = info.name;
          if (info.fileType !== 'named' || info.scope !== 'full' || info.parentId !== null || info.trashed) {
            throw Object.assign(new Error('Only full sessions can have versions.'), { plain: true });
          }
          const document = await buildSessionDocument(stateSnapshot,
            { fileType: 'named', scope: 'full', name: info.name, parentId: info.sessionId }, writerInfo(state));
          return await saveDocument(state, document, entries);
        } catch (error) {
          throw error.plain ? error : sessionSaveError(name, error);
        }
      });
    },

    reorder(filenames) {
      return run(async (state) => updateOrder(state, await writableEntries(state), filenames));
    },

    duplicate(filename, name, manualOrder) {
      return run(async (state) => {
        try {
          const entries = await writableEntries(state);
          const { document } = await locate(state, filename, entries);
          const now = new Date().toISOString();
          if (document.info.importedCurrent) clearClosedHistoryIds(document);
          delete document.info.importedCurrent;
          Object.assign(document.info, writerInfo(state), {
            fileType: 'named', name, sessionId: crypto.randomUUID(), parentId: null,
            created: now, modified: now, trashed: null, order: null,
          });
          if (manualOrder) {
            const order = [...manualOrder];
            const at = order.indexOf(filename);
            document.info.order = at === -1 ? order.length : at + 1;
            order.splice(document.info.order, 0, null);
            await updateOrder(state, entries, order);
          }
          return await saveDocument(state, document, entries);
        } catch (error) {
          throw sessionSaveError(name, error);
        }
      });
    },

    // Return null to let the caller open the EN5 dialog. A supplied wrong
    // passphrase rejects, so the same dialog can clear the field and retry.
    importFile(text, passphrase) {
      return run(async (state) => {
        requireKey(state);
        let credentials = [state.credential, state.rotation?.credential];
        if (passphrase !== undefined) {
          const { header } = parseSessionFile(text);
          credentials = [await derivePassphraseKey(passphrase, header.kdf)];
        }
        const match = await openWithKeys(text, credentials);
        if (!match && passphrase === undefined) return null;
        if (!match) throw new Error(wrongPassphrase);
        const { document } = match;
        try {
          const entries = await writableEntries(state);
          if (document.info.fileType === 'current') {
            // #128: retain the complete portable contents and identify this copy by encrypted metadata.
            Object.assign(document.info, { fileType: 'auto', importedCurrent: true });
          } else if (!owns(state, document) && document.closed) {
            clearClosedHistoryIds(document);
          }
          Object.assign(document.info, writerInfo(state));
          return await saveDocument(state, document, entries);
        } catch (error) {
          throw sessionSaveError(document.info.name, error);
        }
      });
    },

    // Only called after an import committed or after the user confirms Delete.
    removeClash(filename, original) {
      return run(async (state) => {
        const entries = await writableEntries(state);
        const handle = entries.get(filename);
        if (handle?.kind !== 'file' || !await handle.isSameEntry(original.handle)) return;
        const file = await handle.getFile();
        if (file.size !== original.file.size || file.lastModified !== original.file.lastModified ||
            await file.text() !== await original.file.text()) return;
        const { clashes } = await classify(state, new Map([[filename, handle]]), [state.credential]);
        if (!clashes.length) return;
        await removeFile(state, filename);
      });
    },
  };
}
