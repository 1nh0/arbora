/* Arbora for Android sync engine. It follows the Windows engine's rules (Sync Functions List v1.6:
 * YK key and passphrase, YF files, YU uploads, YD other devices) for what an Android phone does today:
 * upload this phone's tabs, read other devices' files, follow a passphrase change, ask again after
 * Reset encryption. Changing or resetting the passphrase is done on Windows for now.
 * The location (a folder) owns file revisions and connectivity; this module never touches a filesystem. */
'use strict';
(() => {
  const C = globalThis.ArboraSyncCrypto;
  const F = globalThis.ArboraSyncFiles;
  const D = globalThis.ArboraSyncDocument;
  const {captureTabFavicons, readTabFavicons} = globalThis.ArboraTabFavicons;

  const settleTime = 10000;        // YU1: 10 seconds after changes settle...
  const uploadInterval = 60000;    // ...and at most once a minute.
  const unreadableAfter = 5 * 60000;
  const copyInProgress = 'Arbora is waiting for the sync key file to finish copying.';
  const wrongDeviceKey = "Arbora couldn't read the encrypted sync data.";
  const unreadableDevice = "Can't read this device's file.";
  const deviceReason = error => [C.messages.newerSessionFile, C.messages.unsupportedEncryptionSettings].includes(error.message)
    ? error.message : wrongDeviceKey;

  class PendingSyncKey extends Error {}

  function nextUpload(connection) {
    if (!connection?.uploadDue || connection.requiredKey) return null;
    return Math.max(connection.uploadDue, (connection.lastUpload ?? 0) + uploadInterval, connection.failure?.retryAt ?? 0);
  }

  function uploadFailure(previous, time, error) {
    const attempts = (previous?.attempts ?? 0) + 1;
    const gap = Math.min(60, 2 ** Math.min(attempts - 1, 6)) * uploadInterval;
    return {attempts, since: previous?.since ?? time, time, retryAt: time + gap, reason: error.message};
  }

  function newDevice() {
    const deviceId = Array.from(C.randomBytes(2), byte => byte.toString(16).padStart(2, '0')).join('');
    return {deviceId, deviceName: 'Android ' + deviceId, installKey: C.encodeBase64(C.randomBytes(16))};
  }

  async function readDeviceFile(text, credential) {
    const file = C.parseSessionFile(text);
    if (!file.header.master) throw new Error(wrongDeviceKey);
    if (!C.matchesSessionKey(file.header, credential)) return null;
    const source = await C.decryptSession(file, credential);
    const document = D.read(source);
    const icons = readTabFavicons(source, document.windows);
    if (icons) document.tabFavicons = icons;
    return document;
  }

  const dbg = (event, details) => globalThis.ArboraDebug?.log('sync-' + event, details);

  function createEngine({store, openLocation, getLive, getTrees = async () => null, appVersion = '0.0.0', now = Date.now,
    schedule = async () => {}, notify = () => {}, unavailable = () => false}) {
    let queue = Promise.resolve();

    function run(action) {
      const next = queue.then(action);
      queue = next.catch(() => {});
      return next;
    }

    async function context() {
      let device = await store.device();
      if (!device) {
        device = newDevice();
        await store.saveDevice(device);
      }
      return {device: {...device, appVersion}, credential: await store.credential()};
    }

    async function save(connection, changed = false) {
      await store.saveConnection(connection);
      await schedule(nextUpload(connection));
      if (changed) notify();
    }

    async function keyAt(location, entries) {
      const entry = entries.get(F.keyFilename);
      if (!entry) return {};
      const text = await location.read(entry);
      try {
        return {key: F.readKeyFile(text), text};
      } catch {
        throw new PendingSyncKey(copyInProgress);
      }
    }

    async function writeKey(location, entries, versions, key) {
      if (key !== versions.key) await location.write(F.keyFilename, JSON.stringify(key), entries.get(F.keyFilename), versions.text);
    }

    async function inspectOwn(location, entries, ctx, connection, name) {
      if (!entries.has(name)) return {name};
      const text = await location.read(entries.get(name));
      if (!text) return null;
      if (name === connection?.filename && connection.cipherDigest === await F.sha256Hex(text)) return {name, text};
      const document = await readDeviceFile(text, ctx.credential).catch(() => null);
      return document?.info.installKey === ctx.device.installKey ? {name, text} : null;
    }

    // YF1: <device ID>.arbora, or _2, _3… when that name belongs to another install. Cloud name only.
    async function ownFile(location, entries, ctx, connection) {
      const {deviceId} = ctx.device;
      if (connection?.filename) {
        const own = await inspectOwn(location, entries, ctx, connection, connection.filename);
        if (own) return own;
      }
      for (const name of [...entries.keys()]) {
        if (!F.isDeviceFile(name) || name === connection?.filename || name.toLowerCase().split(/[_.]/)[0] !== deviceId) continue;
        const own = await inspectOwn(location, entries, ctx, connection, name);
        if (own) return own;
      }
      const taken = new Set([...entries.keys()].map(name => name.toLowerCase()));
      let index = 1;
      let name = deviceId + '.arbora';
      while (taken.has(name)) name = `${deviceId}_${++index}.arbora`;
      return {name};
    }

    // YK5 / YK7: follow a passphrase change; stop and ask after Reset encryption. Returns the context
    // to use, or null when this device must not upload (reset on another device, key file not ready).
    async function reconcile(connection, location, entries, ctx) {
      if (!ctx.credential) return null;
      const versions = await keyAt(location, entries).catch(error => {
        if (!(error instanceof PendingSyncKey)) throw error;
        return null;
      });
      if (!versions) {
        dbg('key-file-still-copying');
        return connection.requiredKey || ctx.credential.master.keyId !== connection.key.keyId ? null : ctx;
      }
      const remote = versions.key;
      if (!remote) { dbg('key-file-missing'); throw new PendingSyncKey(copyInProgress); }
      if (remote.keyId !== ctx.credential.master.keyId) {
        dbg('key-reset-elsewhere', {changedBy:remote.changedBy || null});
        const changed = !F.sameLock(remote, connection.requiredKey);
        connection.requiredKey = remote;
        if (changed) await save(connection, true);
        return null;
      }
      const followed = !F.sameLock(F.keyLock(remote), ctx.credential);
      if (followed) {
        dbg('passphrase-change-followed', {changedBy:remote.changedBy || null});
        // The master key is the same, so nothing is re-encrypted: only the passphrase lock is copied.
        const credential = {...ctx.credential, kdf: remote.kdf, master: {keyId: remote.keyId, ...remote.master}};
        await store.saveCredential(credential);
        ctx = {...ctx, credential};
        connection.notice = remote;
        connection.uploadDue ??= now();
      }
      const keyChanged = !F.sameLock(remote, connection.key);
      connection.requiredKey = null;
      connection.key = remote;
      if (followed || keyChanged) await save(connection, true);
      return ctx;
    }

    // YD2 / YL6: download the other devices' files that changed; keep them encrypted (YD3).
    async function download(connection, location, entries, credential) {
      const previous = await store.downloads();
      const candidates = new Map([...entries].filter(([name, entry]) =>
        F.isDeviceFile(name) && name !== connection.filename && entry.kind === 'file'));
      const downloads = new Map([...previous].filter(([name]) => candidates.has(name)));
      let changed = previous.size !== downloads.size;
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
            downloads.set(name, {revision: entry.revision, text});
          } catch (error) {
            dbg('download-file-not-readable', {file:name, error});
            if (error.message === C.messages.newerSessionFile || error.message === C.messages.unsupportedEncryptionSettings) {
              downloads.set(name, {revision: entry.revision, reason: deviceReason(error)});
            } else {
              unreadable = true; // incomplete or damaged: it may still be copying
            }
          }
        }
        if (unreadable) {
          const key = `${name}|${entry.revision ?? 'unreadable'}`;
          const since = timers[name]?.key === key ? timers[name].since : now();
          stillUnreadable[name] = {key, since};
          if (now() - since >= unreadableAfter) {
            downloads.set(name, {revision: entry.revision, reason: unreadableDevice, unreadable: true});
          } else if (previous.get(name)?.unreadable) {
            downloads.delete(name);
          }
        }
        changed = true;
      }
      if (JSON.stringify(timers) !== JSON.stringify(stillUnreadable)) connection.unreadable = stillUnreadable;
      if (changed) await store.saveDownloads(downloads);
      dbg('download', {otherDevices:candidates.size, read:retry.size, kept:downloads.size,
        unreadable:Object.keys(stillUnreadable).length, changed});
      return changed;
    }

    async function check() {
      const connection = await store.connection();
      if (!connection) { dbg('check-skipped', {reason:'not connected'}); return; }
      dbg('check-start', {lastCheck:connection.lastCheck ? new Date(connection.lastCheck).toISOString() : null});
      const location = openLocation(connection.location);
      let changed = connection.unavailable;
      try {
        const entries = await location.list();
        dbg('check-listed', {files:entries.size});
        connection.unavailable = false;
        const ctx = await context();
        let reconciled = ctx;
        try {
          reconciled = await reconcile(connection, location, entries, ctx);
        } catch (error) {
          if (!(error instanceof PendingSyncKey)) throw error;
          dbg('check-key-pending');
        }
        if (reconciled && !connection.requiredKey) {
          changed = await download(connection, location, entries, reconciled.credential) || changed;
        }
        connection.lastCheck = now();
        dbg('check-done', {changed: Boolean(changed), passphraseNeeded: Boolean(connection.requiredKey)});
      } catch (error) {
        if (!unavailable(error)) { dbg('check-failed', {error}); throw error; }
        dbg('check-folder-unreachable');
        changed ||= !connection.unavailable;
        connection.unavailable = true;
      }
      await save(connection, changed || !connection.unavailable);
    }

    // force: a changed Sync setting uploads at once, without waiting out the once-a-minute limit.
    async function upload(connectionIn, {force = false} = {}) {
      const connection = connectionIn ?? await store.connection();
      if (!connection || nextUpload(connection) === null) return 'skipped';
      if (!force && nextUpload(connection) > now()) {
        dbg('upload-waiting', {inSeconds:Math.round((nextUpload(connection) - now()) / 1000)});
        await schedule(nextUpload(connection)); return 'scheduled';
      }
      dbg('upload-start', {force});
      const location = openLocation(connection.location);
      let outcome = 'unchanged';
      try {
        const entries = await location.list();
        const ctx = await reconcile(connection, location, entries, await context());
        if (!ctx) { dbg('upload-skipped', {reason:'key not ready or reset on another device'}); return 'key-pending'; }
        const own = await ownFile(location, entries, ctx, connection);
        const source = await store.source();
        let document;
        if (source === 'trees') {
          document = D.buildFromTrees(await getTrees(), ctx.device);
          connection.lastRead = {tabs: D.countTabs(document.trees.windows.flatMap(window => window.trees)),
            source, time: now()};
        } else {
          const live = await getLive();
          document = D.build(live, ctx.device);
          connection.lastRead = {tabs: D.countTabs(document.trees.windows.flatMap(window => window.trees)),
            stacks: (live.stacks || []).length, stackNames: live.metadataAvailable !== false, source, time: now()};
        }
        const digest = await D.digest(document);
        const previous = own.text && C.parseSessionFile(own.text);
        const keepBody = previous && connection.lastDigest === digest &&
          previous.header.wrap.keyId === ctx.credential.master.keyId;
        if (!keepBody || !C.usesPassphraseLock(previous.header, ctx.credential)) {
          const text = keepBody ? C.relockSession(previous, ctx.credential) :
            await C.encryptSession(await captureTabFavicons(document), ctx.credential);
          await location.write(own.name, text, entries.get(own.name), own.text);
          connection.filename = own.name;
          connection.cipherDigest = await F.sha256Hex(text);
          connection.lastDigest = digest;
          connection.lastUpload = now();
          outcome = 'written';
          dbg('upload-written', {file:own.name, source, tabs:connection.lastRead.tabs, relocked:keepBody});
        } else dbg('upload-unchanged', {source, tabs:connection.lastRead.tabs});
        connection.unavailable = false;
        connection.failure = null;
        connection.uploadDue = null;
      } catch (error) {
        outcome = 'failed';
        dbg('upload-failed', {folderUnreachable:unavailable(error), keyPending:error instanceof PendingSyncKey, error});
        if (error instanceof PendingSyncKey) {
          connection.failure = uploadFailure(connection.failure, now(), error);
        } else {
          if (unavailable(error)) connection.unavailable = true;
          connection.failure = uploadFailure(connection.failure, now(), error);
        }
      }
      await save(connection, true);
      return outcome;
    }

    // A user-initiated sync checks remote files and attempts the latest local upload in the same worker lifetime.
    // YU1 still limits successful writes to once a minute. Explicit retry can shorten failure backoff.
    async function syncNow({retryOnly = false} = {}) {
      await check();
      const connection = await store.connection();
      if (!connection) return 'not-connected';
      if (connection.unavailable) return 'unreachable';
      if (connection.requiredKey) return 'key-pending';
      if (retryOnly && !connection.uploadDue) return 'unchanged';
      connection.uploadDue = now();
      const earliest = (connection.lastUpload ?? 0) + uploadInterval;
      if (earliest > now()) {
        if (connection.failure) connection.failure.retryAt = earliest;
        await save(connection, true);
        return 'scheduled';
      }
      // Save the due marker before attempting, including if the worker stops mid-write.
      await save(connection);
      return upload(connection, {force: true});
    }

    async function connect(id, values = {}) {
      const descriptor = await store.picked(id);
      dbg('connect-start', {folderPicked:Boolean(descriptor), mode:values.mode || null});
      if (!descriptor) throw new Error('Choose a sync folder first.');
      let ctx = await context();
      const location = openLocation(descriptor);
      const entries = await location.list();
      const versions = await keyAt(location, entries);
      const remote = versions.key;
      if (!remote && [...entries].some(([name, entry]) => F.isDeviceFile(name) && entry.kind === 'file')) {
        throw new PendingSyncKey(copyInProgress);
      }
      const sameKey = remote && ctx.credential?.master.keyId === remote.keyId;
      dbg('connect-folder', {files:entries.size, keyFile:Boolean(remote), sameKey:Boolean(sameKey)});
      if (remote && !sameKey && values.mode !== 'join') return {needs: 'join'};
      if (!remote && !ctx.credential && values.mode !== 'setup') return {needs: 'setup'};
      let credential = ctx.credential;
      if (remote) {
        credential = sameKey ? {...credential, kdf: remote.kdf, master: {keyId: remote.keyId, ...remote.master}}
          : await C.importMasterCredential(F.keyLock(remote), values.passphrase, credential?.deviceKey);
      } else if (!credential) {
        credential = await C.createMasterCredential(await C.newPassphraseKey(values.passphrase, values.repeat));
      }
      await store.saveCredential(credential);
      ctx = {...ctx, credential};
      const own = await ownFile(location, entries, ctx);
      const key = remote ?? F.keyFile(credential, own.name, new Date(now()).toISOString());
      await writeKey(location, entries, versions, key);
      const connection = {id, location: descriptor, filename: own.name, key, lastCheck: now(), uploadDue: now()};
      await download(connection, location, entries, credential);
      await save(connection, true);
      await upload(connection);
      await store.unstage(id);
      dbg('connect-done', {file:own.name});
      return {connected: true};
    }

    async function enterPassphrase(passphrase) {
      const connection = await store.connection();
      if (!connection?.requiredKey) return;
      dbg('passphrase-entered');
      const location = openLocation(connection.location);
      const entries = await location.list();
      const versions = await keyAt(location, entries);
      if (!versions.key) throw new PendingSyncKey(copyInProgress);
      const previous = await store.credential();
      const credential = await C.importMasterCredential(F.keyLock(versions.key), passphrase, previous?.deviceKey);
      await store.saveCredential(credential);
      connection.requiredKey = null;
      connection.key = versions.key;
      connection.uploadDue = now();
      await save(connection, true);
      await upload(connection);
    }

    // File management reads the actual directory, including files not yet in the download cache.
    async function listFiles(connection, credential) {
      if (!connection) return null;
      const location = openLocation(connection.location);
      const files = [];
      for (const [filename, entry] of await location.list()) {
        if (!F.isDeviceFile(filename) || entry.kind !== 'file') continue;
        const own = filename.toLowerCase() === connection.filename.toLowerCase();
        const file = { filename, own, modified: entry.file?.lastModified, revision: entry.revision };
        files.push(file);
        if (own) continue;
        const text = await location.read(entry);
        if (text == null) { file.reason = unreadableDevice; continue; }
        file.digest = await F.sha256Hex(text);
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
        if (typeof filename !== 'string' || !F.isDeviceFile(filename) || selected.has(filename) ||
            filename.toLowerCase() === connection.filename.toLowerCase() || entry?.kind !== 'file' ||
            !revision || entry.revision !== revision || !digest) throw new Error(changed);
        const text = await location.read(entry);
        if (text == null || await F.sha256Hex(text) !== digest) throw new Error(changed);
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

    async function disconnect(removeOwnFile) {
      const connection = await store.connection();
      if (!connection) return;
      let fileKept = false, ownGone = false;
      if (removeOwnFile) try {
        const location = openLocation(connection.location);
        let entries = await location.list();
        const own = await inspectOwn(location, entries, await context(), connection, connection.filename);
        if (own?.text) {
          if (!await location.delete(own.name, entries.get(own.name))) throw new Error('This phone’s sync file changed. Try again.');
          ownGone = true;
          entries = await location.list();
        } else ownGone = true;
        if (![...entries].some(([name, entry]) => F.isDeviceFile(name) && entry.kind === 'file')) {
          const key = entries.get(F.keyFilename);
          if (key?.kind === 'file' && !await location.delete(F.keyFilename, key)) throw new Error('The sync key file changed. Try again.');
        }
      } catch (error) {
        // An unreachable folder must not trap the phone: disconnect here and leave its file in the folder.
        if (!unavailable(error)) throw error;
        // Only say the phone's file is still there if it wasn't already deleted (or never there).
        fileKept = !ownGone;
        globalThis.ArboraDebug?.log('sync-disconnect-folder-unreachable');
      }
      await store.disconnect();
      await schedule(null);
      notify();
      dbg('disconnected', {removeOwnFile, fileKept});
      return {fileKept};
    }

    async function view({devices = false} = {}) {
      const {device} = await context();
      const connection = await store.connection();
      const base = {device: {deviceId: device.deviceId, deviceName: device.deviceName}, source: await store.source()};
      if (!connection) return {...base, connected: false};
      const {credential} = await context();
      const downloads = devices ? await store.downloads() : new Map();
      const others = [];
      for (const [filename, {text, reason}] of downloads) {
        if (filename === connection.filename) continue;
        try {
          const document = text && await readDeviceFile(text, credential);
          others.push({filename, ...(document ? {name: document.info.deviceName, sourceId: document.info.installKey, platform: document.info.platform,
            updated: document.info.modified, tabs: document.info.tabs, windows: document.windows, icons: document.icons ?? {},
            ...(document.tabFavicons && {tabFavicons: document.tabFavicons}),
            ...(typeof document.treeNameBoldDefault === 'boolean' && {treeNameBoldDefault: document.treeNameBoldDefault}),
            ...(document.treeNameItalicDefault === true && {treeNameItalicDefault: true})} :
            reason ? {reason} : {passphraseNeeded: true})});
        } catch (error) {
          others.push({filename, reason: deviceReason(error)});
        }
      }
      const names = new Map();
      for (const {name} of others) names.set(name, (names.get(name) ?? 0) + 1);
      for (const other of others) if (other.name && names.get(other.name) > 1) other.disambiguator = other.filename.slice(0, -7);
      others.sort((a, b) => Date.parse(b.updated ?? 0) - Date.parse(a.updated ?? 0));
      const failure = connection.failure;
      return {
        ...base, connected: true, filename: connection.filename, unavailable: Boolean(connection.unavailable),
        lastUpload: connection.lastUpload, lastCheck: connection.lastCheck, lastRead: connection.lastRead,
        ...(devices && {devices: others}),
        ...(connection.requiredKey && {reset: `Encryption was reset on ${connection.requiredKey.changedBy.slice(0, -7)}. Enter the new passphrase to keep syncing.`}),
        ...(connection.notice && {notice: `Your Arbora passphrase was changed on ${connection.notice.changedBy.slice(0, -7)} at ${new Date(connection.notice.changed).toLocaleString()}. Use the new passphrase from now on.`}),
        ...(failure && now() - failure.since > 60 * uploadInterval && {failure: {time: failure.time, reason: failure.reason}}),
      };
    }

    return {
      listFiles: () => run(async () => listFiles(await store.connection(), await store.credential())),
      deleteFiles: (id, files) => run(async () => deleteFiles(store, await store.connection(), id, files)),
      prepare: () => run(async () => schedule(nextUpload(await store.connection()))),
      changed: ({startup = false} = {}) => run(async () => {
        const connection = await store.connection();
        if (!connection) return;
        connection.uploadDue = now() + (startup ? 0 : settleTime);
        await save(connection);
      }),
      upload: () => run(() => upload()),
      // Switching what this phone syncs uploads the new file at once (if connected).
      setSource: source => run(async () => {
        if (!['stacks', 'trees'].includes(source)) throw new Error('Choose native stacks or my trees.');
        await store.saveSource(source);
        const connection = await store.connection();
        if (!connection) return;
        connection.uploadDue = now();
        await save(connection, true);
        await upload(connection, {force: true});
      }),
      check: () => run(check),
      syncNow: options => run(() => syncNow(options)),
      view: options => run(() => view(options)),
      dismissNotice: () => run(async () => {
        const connection = await store.connection();
        if (connection?.notice) {
          connection.notice = null;
          await store.saveConnection(connection);
        }
      }),
      connect: (id, values) => run(() => connect(id, values)),
      enterPassphrase: passphrase => run(() => enterPassphrase(passphrase)),
      disconnect: removeOwnFile => run(() => disconnect(removeOwnFile === true)),
      setDeviceName: name => run(async () => {
        if (!D.validDeviceName(name)) throw new Error('Use 1 to 30 characters for the device name.');
        const {device} = await context();
        await store.saveDevice({deviceId: device.deviceId, deviceName: name.trim(), installKey: device.installKey});
        const connection = await store.connection();
        if (connection) {
          connection.uploadDue = now() + settleTime;
          await save(connection, true);
        }
      }),
    };
  }

  globalThis.ArboraSyncEngine = {createEngine, nextUpload, settleTime, uploadInterval, unreadableAfter, PendingSyncKey};
})();
