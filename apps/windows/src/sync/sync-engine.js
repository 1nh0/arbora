import {
  encryptSession, invalidSessionFile, newerSessionFile, parseSessionFile, rewrapSession,
  unsupportedEncryptionSettings, usesPassphraseLock,
} from '../shared/session-crypto.js';
import {
  isDeviceFile, isKeyConflict, keyFile, keyFilename, keyLock, ownConflict, readDeviceFile, readKeyFile,
  syncDigest, syncDocument,
} from './sync-files.js';
import { nextUpload, settleTime, uploadFailure, uploadInterval } from './sync-timing.js';
import { captureTabFavicons } from './tab-favicons.js';

const sameLock = (key, credential) => key && credential && usesPassphraseLock(keyLock(key), credential);
const copyInProgress = "Arbora is waiting for the sync key file to finish copying.";
const wrongDeviceKey = "Arbora couldn't read the encrypted sync data.";
export const unreadableAfter = 5 * 60_000;
export const unreadableDevice = "Can't read this device's file.";
const deviceReason = (error) => [newerSessionFile, unsupportedEncryptionSettings].includes(error.message)
  ? error.message : wrongDeviceKey;

class PendingSyncKey extends Error {}

async function textDigest(text) {
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)));
  return Array.from(hash, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

// The location owns file revisions, conditional writes, and connectivity. This module
// works with opaque location descriptors and never uses a filesystem or a provider API.
export function createSyncEngine({
  openStorage, openSessions, openLocation, snapshot, validateLocation, unavailable, now = Date.now,
  schedule = async () => {}, notify = () => {},
}) {
  let queue = Promise.resolve();

  async function access(action) {
    const storage = await openStorage();
    let sessions;
    try {
      sessions = await openSessions();
      return await action(storage, sessions, await storage.connection());
    } finally {
      sessions?.close();
      storage.close();
    }
  }

  function run(action) {
    const next = queue.then(() => access(action));
    queue = next.catch(() => {});
    return next;
  }

  async function save(storage, connection, changed = false) {
    await storage.saveConnection(connection);
    await schedule(nextUpload(connection));
    if (changed) notify();
  }

  // YL7/YK6: in a sync folder only key.arbora-key counts. Key-file conflict copies are
  // never read for their key and never deleted; check() only watches how long they stay.
  async function keyAt(location, entries) {
    const entry = entries.get(keyFilename);
    if (!entry) return { canonical: undefined, winner: undefined, candidates: [] };
    const text = await location.read(entry);
    let key;
    try {
      key = readKeyFile(text);
    } catch {
      throw new PendingSyncKey(copyInProgress);
    }
    const canonical = { name: keyFilename, text, key };
    return { canonical, winner: canonical, candidates: [canonical] };
  }

  async function writeKey(location, entries, { canonical }, key) {
    if (key !== canonical?.key) {
      await location.write(keyFilename, JSON.stringify(key), entries.get(keyFilename), canonical?.text);
    }
  }

  async function inspectOwn(location, entries, context, connection, name) {
    if (!entries.has(name)) return { name };
    const text = await location.read(entries.get(name));
    if (!text) return null;
    if (name === connection?.filename && connection.cipherDigest === await textDigest(text)) return { name, text };
    const document = await readDeviceFile(text, context.credential).catch(() => null);
    return document?.info.installKey === context.device.installKey ? { name, text } : null;
  }

  async function ownFile(location, entries, context, connection) {
    const { deviceId } = context.device;
    if (connection?.filename) {
      const own = await inspectOwn(location, entries, context, connection, connection.filename);
      if (own) return own;
    }
    const candidates = [...entries.keys()].filter((name) =>
      isDeviceFile(name) && name.toLowerCase().split(/[_.]/)[0] === deviceId);
    for (const name of candidates) {
      if (name === connection?.filename) continue;
      const own = await inspectOwn(location, entries, context, connection, name);
      if (own) return own;
    }
    const taken = new Set([...entries.keys()].map((name) => name.toLowerCase()));
    let index = 1;
    let name = deviceId + '.arbora';
    while (taken.has(name)) name = `${deviceId}_${++index}.arbora`;
    return { name };
  }

  async function reconcile(storage, sessions, connection, location, entries, context) {
    const versions = await keyAt(location, entries).catch((error) => {
      if (!(error instanceof PendingSyncKey)) throw error;
      return null;
    });
    // --D-- YK5/YLT7: retry the canonical file, tracking the folder revision
    // (change time and size) separately from the presence of conflict copies.
    const damagedKeyChanged = watchDamagedKey(connection, versions ? undefined : entries.get(keyFilename)?.revision);
    if (!versions) {
      if (damagedKeyChanged) await save(storage, connection, true);
      // Keep syncing with the last accepted key. A known reset still requires
      // its passphrase, and a locally reset key must be published before use.
      return connection.requiredKey || context.credential.master.keyId !== connection.key.keyId ? null : context;
    }
    const remote = versions.winner?.key;
    if (!remote) {
      if (damagedKeyChanged) await save(storage, connection, true);
      throw new PendingSyncKey(copyInProgress);
    }
    const marker = context.syncChange;
    const pending = marker && marker.id !== connection.rotation && !sameLock(connection.key, context.credential);
    let next = remote;
    if (pending && !sameLock(remote, context.credential) &&
        remote.keyId === connection.key.keyId) {
      const own = await ownFile(location, entries, context, connection);
      connection.filename = own.name;
      next = keyFile(context.credential, own.name, marker.changed);
    }
    await writeKey(location, entries, versions, next);

    if (next.keyId !== context.credential.master.keyId) {
      const changed = !sameLock(next, connection.requiredKey && keyLock(connection.requiredKey));
      connection.requiredKey = next;
      if (changed || damagedKeyChanged) await save(storage, connection, true);
      return null;
    }
    const followed = !sameLock(next, context.credential);
    if (followed) {
      // --D-- YK5/YLT5: S1 rewrites the passphrase lock without unwrapping file keys.
      await sessions.adoptSyncKey(keyLock(next));
      context = await sessions.syncContext();
    }
    const keyChanged = !sameLock(next, keyLock(connection.key));
    if (followed || (keyChanged && next.changedBy !== connection.filename)) connection.notice = next;
    const changed = keyChanged || Boolean(connection.requiredKey);
    connection.requiredKey = null;
    connection.rotation = marker?.id;
    connection.key = next;
    if (changed) connection.uploadDue ??= now();
    if (changed || damagedKeyChanged) await save(storage, connection, true);
    return context;
  }

  async function download(storage, connection, location, entries, credential) {
    const previous = await storage.downloads();
    const candidates = new Map([...entries].filter(([name, entry]) =>
      isDeviceFile(name) && name !== connection.filename && entry.kind === 'file'));
    const downloads = new Map([...previous].filter(([name]) => candidates.has(name)));
    let changed = previous.size !== downloads.size;
    // YL6/YE4: a file that can't be read is retried at every check. The same file (name, size
    // and change time) still unreadable after 5 minutes shows the reason; any change resets it.
    const timers = connection.unreadable ?? {};
    const stillUnreadable = {};
    const retry = new Map(await location.changes(candidates, previous));
    for (const [name, entry] of candidates) if (previous.get(name)?.unreadable) retry.set(name, entry);
    for (const [name, entry] of retry) {
      const text = await location.read(entry);
      let unreadable = !text;
      if (text) {
        try {
          await readDeviceFile(text, credential);
          downloads.set(name, { revision: entry.revision, text });
        } catch (error) {
          if (error.message === newerSessionFile || error.message === unsupportedEncryptionSettings) {
            downloads.set(name, { revision: entry.revision, reason: deviceReason(error) });
          } else {
            unreadable = true; // incomplete or damaged: it may still be copying
          }
        }
      }
      if (unreadable) {
        const key = `${name}|${entry.revision ?? 'unreadable'}`;
        const since = timers[name]?.key === key ? timers[name].since : now();
        stillUnreadable[name] = { key, since };
        if (now() - since >= unreadableAfter) {
          downloads.set(name, { revision: entry.revision, reason: unreadableDevice, unreadable: true });
        } else if (previous.get(name)?.unreadable) {
          downloads.delete(name);
        }
      }
      changed = true;
    }
    if (JSON.stringify(timers) !== JSON.stringify(stillUnreadable)) connection.unreadable = stillUnreadable;
    if (changed) await storage.saveDownloads(downloads);
    return changed;
  }

  // YL7: a key-file conflict copy that is still there after 5 minutes is shown (the bar in
  // the panel); it goes when the copy is gone. The start time is kept with the connection,
  // so it also shows again after each browser start while the copy is there.
  function watchKeyConflicts(connection, entries) {
    const copies = [...entries].some(([name, entry]) => entry.kind === 'file' && isKeyConflict(name));
    if (copies && !connection.keyConflict) connection.keyConflict = { since: now() };
    else if (!copies && connection.keyConflict) connection.keyConflict = null;
  }

  function watchDamagedKey(connection, revision) {
    const previous = connection.damagedKey;
    if (revision === undefined) {
      if (!previous) return false;
      connection.damagedKey = null;
      return true;
    }
    const time = now();
    const since = previous?.revision === revision ? previous.since : time;
    const warning = time - since >= unreadableAfter;
    if (previous?.revision === revision && previous.warning === warning) return false;
    connection.damagedKey = { revision, since, warning };
    return true;
  }

  async function check(storage, sessions, connection) {
    if (!connection) return;
    const location = openLocation(connection.location);
    let changed = connection.unavailable;
    try {
      const entries = await location.list();
      if (connection.unavailable && connection.failure) connection.failure.retryAt = now();
      connection.unavailable = false;
      watchKeyConflicts(connection, entries);
      const context = await sessions.syncContext();
      let reconciled = context;
      try {
        reconciled = await reconcile(storage, sessions, connection, location, entries, context);
      } catch (error) {
        if (!(error instanceof PendingSyncKey)) throw error;
      }
      // Keep the last readable copies available, including the resetting device's
      // name, while its new master key is waiting for the user's passphrase.
      if (reconciled && !connection.requiredKey) {
        changed = await download(storage, connection, location, entries, reconciled.credential) || changed;
      }
      connection.lastCheck = now();
    } catch (error) {
      if (!unavailable(error)) throw error;
      changed ||= !connection.unavailable;
      connection.unavailable = true;
    }
    await save(storage, connection, changed || !connection.unavailable);
  }

  async function upload(storage, sessions, connection) {
    if (!connection || nextUpload(connection) === null) return;
    if (nextUpload(connection) > now()) return schedule(nextUpload(connection));
    const location = openLocation(connection.location);
    try {
      const entries = await location.list();
      const context = await reconcile(storage, sessions, connection, location, entries, await sessions.syncContext());
      if (!context) return;
      const own = await ownFile(location, entries, context, connection);
      const document = await syncDocument(await snapshot(), context.device);
      const digest = await syncDigest(document);
      const previous = own.text && parseSessionFile(own.text);
      const keepBody = previous && connection.lastDigest === digest &&
        previous.header.wrap.keyId === context.credential.master.keyId;
      if (!keepBody || !usesPassphraseLock(previous.header, context.credential)) {
        // --D-- YU1/YLT2: a worker alarm backs up the settle timer. Each attempt
        // builds the current snapshot and uses S1's temporary swap and fresh IVs.
        const text = keepBody ? await rewrapSession(previous, context.credential, context.credential) :
          await encryptSession(await captureTabFavicons(document), context.credential);
        await location.write(own.name, text, entries.get(own.name), own.text);
        connection.filename = own.name;
        connection.cipherDigest = await textDigest(text);
        connection.lastDigest = digest;
        connection.lastUpload = now();
        // --D-- YL7/YLT7: only this install's conflict copies can be removed.
        for (const [name, entry] of entries) {
          if (ownConflict(name)?.toLowerCase() !== own.name.toLowerCase()) continue;
          const copy = await location.read(entry);
          const copiedDevice = copy && await readDeviceFile(copy, context.credential).catch(() => null);
          if (copy && (copy === own.text || copiedDevice?.info.installKey === context.device.installKey)) {
            await location.delete(name, entry);
          }
        }
      }
      connection.unavailable = false;
      connection.failure = null;
      connection.uploadDue = null;
    } catch (error) {
      if (unavailable(error)) connection.unavailable = true;
      connection.failure = uploadFailure(connection.failure, now(), error);
    }
    await save(storage, connection, true);
  }

  async function connect(storage, sessions, descriptor, values, id) {
    let context = await sessions.syncContext();
    await validateLocation(descriptor, context.directory);
    const location = openLocation(descriptor);
    const entries = await location.list();
    const versions = await keyAt(location, entries);
    const remote = versions.winner?.key;
    if (!remote && [...entries].some(([name, entry]) => isDeviceFile(name) && entry.kind === 'file')) {
      throw new PendingSyncKey(copyInProgress);
    }
    if (remote && values?.mode !== 'join') return { needs: 'join' };
    if (!remote && !context.credential && values?.mode !== 'setup') return { needs: 'setup' };
    if (remote) await sessions.adoptSyncKey(keyLock(remote), values.passphrase);
    else if (!context.credential) await sessions.setup(null, values);
    context = await sessions.syncContext();
    const own = await ownFile(location, entries, context);
    const key = remote ?? keyFile(context.credential, own.name, new Date(now()).toISOString());
    await writeKey(location, entries, versions, key);
    const connection = {
      id, location: descriptor, filename: own.name, key, rotation: context.syncChange?.id,
      lastCheck: now(), uploadDue: now(),
    };
    // Seed Settings with the files already found while joining. Subsequent checks use the panel schedule.
    await download(storage, connection, location, entries, context.credential);
    await save(storage, connection, true);
    await upload(storage, sessions, connection);
    return { connected: true };
  }

  // File management reads the actual directory, including files not yet in the download cache.
  async function listFiles(connection, credential) {
    if (!connection) return null;
    const location = openLocation(connection.location);
    const files = [];
    for (const [filename, entry] of await location.list()) {
      if (!isDeviceFile(filename) || entry.kind !== 'file') continue;
      const own = filename.toLowerCase() === connection.filename.toLowerCase();
      const file = { filename, own, modified: entry.file?.lastModified, revision: entry.revision };
      files.push(file);
      if (own) continue;
      const text = await location.read(entry);
      if (text == null) { file.reason = unreadableDevice; continue; }
      file.digest = await textDigest(text);
      try {
        const doc = await readDeviceFile(text, credential);
        if (doc) Object.assign(file, { name: doc.info.deviceName, platform: doc.info.platform, updated: doc.info.modified });
        else file.reason = 'Passphrase needed';
      } catch (error) { file.reason = deviceReason(error); }
    }
    files.sort((a, b) => Number(b.own) - Number(a.own) || (b.modified || 0) - (a.modified || 0));
    return { connectionId: connection.id ?? null, files };
  }

  async function deleteFiles(storage, connection, connectionId, files) {
    const changed = 'The sync files changed. Refresh and review your selection.';
    if (!connection || (connection.id ?? null) !== connectionId || !Array.isArray(files) || !files.length) {
      throw new Error(changed);
    }
    const location = openLocation(connection.location);
    const entries = await location.list();
    const selected = new Set();
    // Check the whole selection before the first delete. The location checks the handle
    // and revision again immediately before removing each entry.
    for (const { filename, revision, digest } of files) {
      const entry = entries.get(filename);
      if (typeof filename !== 'string' || !isDeviceFile(filename) || selected.has(filename) ||
          filename.toLowerCase() === connection.filename.toLowerCase() || entry?.kind !== 'file' ||
          !revision || entry.revision !== revision || !digest) throw new Error(changed);
      const text = await location.read(entry);
      if (text == null || await textDigest(text) !== digest) throw new Error(changed);
      selected.add(filename);
    }
    const downloads = await storage.downloads();
    let removed = 0;
    try {
      for (const name of selected) {
        if (!await location.delete(name, entries.get(name))) throw new Error(changed);
        downloads.delete(name);
        removed++;
      }
    } catch (error) {
      if (removed) throw new Error('Deleted ' + removed + ' of ' + selected.size + ' files. ' + error.message);
      throw error;
    } finally {
      if (removed) {
        await storage.saveDownloads(downloads);
        notify();
      }
    }
  }

  async function view(storage, sessions, connection, { devices = false, takeNotice = false } = {}) {
    if (!connection) return { connected: false };
    const { credential } = await sessions.syncContext({ finishPending: false });
    const downloads = devices || connection.notice || connection.requiredKey ? await storage.downloads() : new Map();
    const otherDevices = [];
    for (const [filename, { text, reason }] of downloads) {
      if (filename === connection.filename) continue;
      if (!devices && filename !== connection.notice?.changedBy && filename !== connection.requiredKey?.changedBy) continue;
      try {
        const document = text && await readDeviceFile(text, credential);
        otherDevices.push({ filename, ...(document ? {
          ...(devices !== 'summary' && { document }),
          name: document.info.deviceName, updated: document.info.modified,
          ...(devices === 'summary' && { platform: document.info.platform }),
        } : reason ? { reason } : { passphraseNeeded: true }) });
      } catch (error) {
        otherDevices.push({ filename, reason: deviceReason(error) });
      }
    }
    const names = new Map();
    for (const { name } of otherDevices) names.set(name, (names.get(name) ?? 0) + 1);
    for (const device of otherDevices) {
      if (names.get(device.name) > 1 && device.name) device.disambiguator = device.filename.slice(0, -7);
    }
    const changedOn = (key) =>
      otherDevices.find(({ filename }) => filename === key.changedBy)?.name ?? key.changedBy.slice(0, -7);
    const notice = connection.notice;
    const required = connection.requiredKey;
    const failure = connection.failure;
    const keyConflict = connection.damagedKey?.warning ||
      (connection.keyConflict && now() - connection.keyConflict.since >= unreadableAfter);
    if (notice && takeNotice) {
      connection.notice = null;
      await storage.saveConnection(connection);
    }
    return {
      connected: true, filename: connection.filename, unavailable: Boolean(connection.unavailable),
      ...(keyConflict && { keyConflict: true }),
      ...(devices === 'summary' && { connectionId: connection.id ?? null }),
      lastUpload: connection.lastUpload, lastCheck: connection.lastCheck,
      ...(devices && { devices: otherDevices }),
      ...(required && { reset: `Encryption was reset on ${changedOn(required)}. Enter the new passphrase to keep syncing.` }),
      ...(notice && { notice: `Your Arbora passphrase was changed on ${changedOn(notice)} at ${new Date(notice.changed).toLocaleString()}. Use the new passphrase from now on.` }),
      ...(failure && now() - failure.since > 60 * uploadInterval && { failure: { time: failure.time, reason: failure.reason } }),
    };
  }

  return {
    listFiles: () => run(async (storage, sessions, connection) =>
      listFiles(connection, (await sessions.syncContext({ finishPending: false })).credential)),
    deleteFiles: (id, files) => run((storage, sessions, connection) => deleteFiles(storage, connection, id, files)),
    prepare: () => run((storage, sessions, connection) => schedule(nextUpload(connection))),
    changed: ({ startup = false } = {}) => run(async (storage, sessions, connection) => {
      if (!connection) return;
      connection.uploadDue = now() + (startup ? 0 : settleTime);
      await save(storage, connection);
    }),
    upload: () => run(upload),
    check: () => run(check),
    view: (options) => (options?.takeNotice ? run : access)(
      (storage, sessions, connection) => view(storage, sessions, connection, options)),
    connect: (id, values) => run(async (storage, sessions, connection) => {
      if (connection) throw new Error('Stop using this sync location before choosing another one.');
      const descriptor = await storage.picked(id);
      if (!descriptor) throw new Error('Choose a sync folder first.');
      return connect(storage, sessions, descriptor, values, id);
    }),
    async rotate(method, values) {
      return run(async (storage, sessions, connection) => {
        if (!connection) return sessions[method](values);
        const location = openLocation(connection.location);
        try {
          await reconcile(storage, sessions, connection, location, await location.list(), await sessions.syncContext());
        } catch (error) {
          if (!unavailable(error) && !(error instanceof PendingSyncKey)) throw error;
        }
        if (connection.requiredKey) throw new Error('Enter the new sync passphrase first.');
        await sessions[method](values, { id: crypto.randomUUID(), changed: new Date(now()).toISOString() });
        connection.uploadDue ??= now();
        await save(storage, connection);
        // The key lock follows immediately. The normal schedule still limits uploads.
        try {
          await reconcile(storage, sessions, connection, location, await location.list(), await sessions.syncContext());
        } catch (error) {
          if (!unavailable(error) && !(error instanceof PendingSyncKey)) throw error;
          if (unavailable(error)) {
            connection.unavailable = true;
            await save(storage, connection, true);
          }
        }
      });
    },
    enterPassphrase: (passphrase) => run(async (storage, sessions, connection) => {
      if (!connection?.requiredKey) return;
      const location = openLocation(connection.location);
      const entries = await location.list();
      const versions = await keyAt(location, entries);
      const key = versions.winner?.key;
      if (!key) throw new PendingSyncKey(copyInProgress);
      await sessions.adoptSyncKey(keyLock(key), passphrase);
      await writeKey(location, entries, versions, key);
      connection.requiredKey = null;
      connection.damagedKey = null;
      connection.key = key;
      connection.uploadDue = now();
      await save(storage, connection, true);
      await upload(storage, sessions, connection);
    }),
    removeDevice: (filename, connectionId) => run(async (storage, sessions, connection) => {
      const downloads = await storage.downloads();
      if (!connection || (connection.id ?? null) !== connectionId || typeof filename !== 'string' ||
          !isDeviceFile(filename) || filename.toLowerCase() === connection.filename.toLowerCase() ||
          !downloads.has(filename)) {
        throw new Error('This synced device is no longer available to remove.');
      }
      const location = openLocation(connection.location);
      const entry = (await location.list()).get(filename);
      if (entry && (entry.revision !== downloads.get(filename).revision || !await location.delete(filename, entry))) {
        await check(storage, sessions, connection);
        throw new Error('The synced device file changed. Review the device and try again.');
      }
      downloads.delete(filename);
      await storage.saveDownloads(downloads);
      notify();
    }),
    disconnect: (removeOwnFile, connectionId) => run(async (storage, sessions, connection) => {
      if (!connection) return;
      if ((connection.id ?? null) !== connectionId) throw new Error('The sync location changed. Try again.');
      if (removeOwnFile) {
        const location = openLocation(connection.location);
        let entries = await location.list();
        const own = await inspectOwn(location, entries, await sessions.syncContext(), connection, connection.filename);
        if (own?.text) {
          if (!await location.delete(own.name, entries.get(own.name))) {
            throw new Error('This device’s sync file changed. Try again.');
          }
          entries = await location.list();
        }
        if (![...entries].some(([name, entry]) => isDeviceFile(name) && entry.kind === 'file')) {
          for (const [name, entry] of entries) {
            // YL7: only key.arbora-key; key-file conflict copies are never deleted.
            if (name === keyFilename && entry.kind === 'file' && !await location.delete(name, entry)) {
              throw new Error('The sync key file changed. Try again.');
            }
          }
        }
      }
      await storage.disconnect();
      await schedule(null);
      notify();
    }),
  };
}
