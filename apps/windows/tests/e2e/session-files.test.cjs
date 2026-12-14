'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const { browserTest, withExtension } = require('./harness.cjs');

const passphrase = 'Synthetic device passphrase';
const foreignPhrase = 'Synthetic external passphrase';
const changedPhrase = 'Synthetic changed passphrase';
const recoveredPhrase = 'Synthetic recovered passphrase';

browserTest('session files, recovery and Settings backup in the unpacked extension', async (t) => {
  await withExtension(async ({ browser, context, installSettings, panel, origin }) => {
    await t.test('FI9: fresh install opens Settings and asks for a prefilled device name beside the new ID', async () => {
      await installSettings.bringToFront();
      const dialog = installSettings.getByRole('dialog', { name: 'Name this device' });
      const deviceId = await installSettings.locator('[data-device-id]').textContent();
      assert.match(deviceId, /^[0-9a-f]{4}$/);
      assert.equal(await dialog.getByText('Device ID ' + deviceId, { exact: true }).isVisible(), true);
      const field = dialog.getByLabel('Device name');
      assert.equal(await field.inputValue(), 'Windows ' + deviceId);
      await field.fill('Synthetic Install Device');
      await dialog.getByRole('button', { name: 'Save' }).click();
      await dialog.waitFor({ state: 'hidden' });
      await installSettings.reload();
      const storedName = installSettings.locator('[data-device-name]');
      await installSettings.waitForFunction(() => document.querySelector('[data-device-name]')?.value);
      assert.equal(await storedName.inputValue(), 'Synthetic Install Device');
      assert.equal(await installSettings.locator('[data-device-id]').textContent(), deviceId);
      assert.equal(await dialog.count(), 0);
      await installSettings.close();
    });

    const settings = await context.newPage();
    await settings.goto(origin + '/src/settings/settings.html#sessions');
    await settings.getByRole('button', { name: 'Choose folder' }).waitFor();
    await settings.evaluate(async () => {
      const cryptoFiles = await import('/src/shared/session-crypto.js');
      const { buildSessionDocument } = await import('/src/shared/session-document.js');
      const { openSessionStore } = await import('/src/shared/session-store.js');
      const { createLiveState, createWindow, createTab, createTree } = await import('/src/shared/live-model.js');
      const directory = await (await navigator.storage.getDirectory()).getDirectoryHandle('synthetic-sessions', { create: true });
      window.showDirectoryPicker = async () => directory;
      const sessions = await openSessionStore();
      const state = createLiveState();
      const open = createWindow();
      const tab = createTab({ url: 'about:blank#synthetic-saved', title: 'Synthetic Saved Tab' });
      open.trees[0].children.push(tab);
      const tree = createTree('Synthetic Tree');
      tree.iconId = 'star';
      open.trees.push(tree);
      open.active = tab.id;
      state.windows.push(open);
      window.files = {
        directory, sessions, state, buildSessionDocument, ...cryptoFiles,
        async read(name) { return (await (await directory.getFileHandle(name)).getFile()).text(); },
        async write(name, text) {
          const handle = await directory.getFileHandle(name, { create: true });
          const writer = await handle.createWritable();
          await writer.write(text);
          await writer.close();
        },
        async foreign(phrase, clash, rounds = 600_000, name = 'Synthetic Foreign') {
          const { deviceId } = await sessions.configuration();
          const passphraseKey = await cryptoFiles.derivePassphraseKey(phrase, {
            alg: 'PBKDF2-SHA256', iterations: rounds, salt: cryptoFiles.encodeBase64(cryptoFiles.randomBytes(16)),
          });
          const credential = await cryptoFiles.createMasterCredential(passphraseKey);
          const document = await buildSessionDocument(state, { fileType: 'named', name }, {
            deviceId: clash ? deviceId : deviceId === 'eeee' ? 'dddd' : 'eeee',
            deviceName: 'Synthetic Foreign Device',
            installKey: cryptoFiles.encodeBase64(cryptoFiles.randomBytes(16)),
            appVersion: '0.5.0',
          });
          return { info: document.info, text: await cryptoFiles.encryptSession(document, credential) };
        },
      };
    });

    await t.test('SYNC-K01: setup validates the warning and writes matching master and wrap key IDs', async () => {
      await settings.getByLabel('Device name').fill('Synthetic Local Device');
      await settings.getByLabel('Device name').press('Tab');
      await settings.getByRole('button', { name: 'Choose folder' }).click();
      const dialog = settings.getByRole('dialog', { name: 'Set up passphrase' });
      await dialog.getByLabel('Passphrase', { exact: true }).fill('x'.repeat(15));
      await dialog.getByLabel('Repeat passphrase').fill('x'.repeat(15));
      await dialog.getByRole('checkbox').check();
      await dialog.getByRole('button', { name: 'Set up' }).click();
      await dialog.getByText('Use 16 to 60 characters for the passphrase.').waitFor();
      await dialog.getByLabel('Passphrase', { exact: true }).fill(passphrase);
      await dialog.getByLabel('Repeat passphrase').fill(passphrase);
      await dialog.getByRole('button', { name: 'Set up' }).click();
      await dialog.waitFor({ state: 'hidden' });
      const result = await settings.evaluate(async () => {
        const { sessions, state, read } = window.files;
        const filename = await sessions.saveNamed(state, { name: 'Synthetic Local Session' });
        const text = await read(filename);
        const saved = await sessions.openFile(filename);
        return { filename, text, icons: saved.icons };
      });
      assert.match(result.filename, /^session_Synthetic Local Session_.*_[a-f0-9]{4}\.arbora$/);
      assert.equal(result.text.split('\n').length, 2);
      const header = JSON.parse(result.text.split('\n')[0]);
      assert.deepEqual(Object.keys(header), ['magic', 'format', 'kdf', 'master', 'wrap', 'body']);
      assert.equal(header.wrap.keyId, header.master.keyId);
      assert.equal(Buffer.from(header.master.keyId, 'base64').length, 16);
      for (const secret of [passphrase, 'Synthetic Local Session', 'Synthetic Saved Tab',
        'about:blank#synthetic-saved', 'Synthetic Local Device']) assert.equal(result.text.includes(secret), false);
      assert.deepEqual(Object.values(result.icons).map(({ mime }) => mime), ['image/svg+xml']);
    });

    await t.test('SYNC-K03: foreign import prompts, clears a wrong entry and writes a listed copy for this device', async () => {
      const foreign = await settings.evaluate((phrase) => window.files.foreign(phrase, false), foreignPhrase);
      await settings.locator('[data-import-file]').setInputFiles({
        name: 'synthetic-foreign.arbora', mimeType: 'application/octet-stream', buffer: Buffer.from(foreign.text),
      });
      const dialog = settings.getByRole('dialog', { name: 'Enter passphrase' });
      const field = dialog.getByLabel('Passphrase', { exact: true });
      await field.fill('Synthetic incorrect passphrase');
      await dialog.getByRole('button', { name: 'Open' }).click();
      await dialog.getByText('Wrong passphrase. Try again.').waitFor();
      assert.equal(await field.inputValue(), '');
      await field.fill(foreignPhrase);
      await dialog.getByRole('button', { name: 'Show passphrase' }).click();
      assert.equal(await field.getAttribute('type'), 'text');
      await dialog.getByRole('button', { name: 'Open' }).click();
      await dialog.waitFor({ state: 'hidden' });
      const { info, filename, deviceId } = await settings.evaluate(async () => {
        const { sessions } = window.files;
        const { sessions: listed, deviceId } = await sessions.checkFolder();
        const copy = listed.find(({ info }) => info.name === 'Synthetic Foreign');
        return { ...copy, deviceId };
      });
      assert.equal(info.deviceId, deviceId);
      assert.equal(info.sessionId, foreign.info.sessionId);
      assert.match(filename, new RegExp(deviceId + '\\.arbora$'));
      assert.notEqual(info.deviceId, foreign.info.deviceId);
    });

    await t.test('EN3 / EN5: a 100000-round file with a different salt opens through Enter passphrase', async () => {
      const { foreign, localKdf } = await settings.evaluate(async (phrase) => {
        const { sessions, read, parseSessionFile } = window.files;
        const { sessions: listed } = await sessions.checkFolder();
        const local = listed.find(({ info }) => info.name === 'Synthetic Local Session');
        return {
          foreign: await window.files.foreign(phrase, false, 100_000, 'Synthetic Lower Rounds'),
          localKdf: parseSessionFile(await read(local.filename)).header.kdf,
        };
      }, foreignPhrase);
      const { kdf } = JSON.parse(foreign.text.split('\n')[0]);
      assert.equal(localKdf.iterations, 600_000);
      assert.equal(kdf.iterations, 100_000);
      assert.notEqual(kdf.salt, localKdf.salt);
      await settings.locator('[data-import-file]').setInputFiles({
        name: 'synthetic-lower-rounds.arbora', mimeType: 'application/octet-stream', buffer: Buffer.from(foreign.text),
      });
      const dialog = settings.getByRole('dialog', { name: 'Enter passphrase' });
      await dialog.getByLabel('Passphrase', { exact: true }).fill(foreignPhrase);
      await dialog.getByRole('button', { name: 'Open' }).click();
      await dialog.waitFor({ state: 'hidden' });
      const result = await settings.evaluate(async (id) => {
        const { sessions, read, parseSessionFile } = window.files;
        const { sessions: listed } = await sessions.checkFolder();
        const { filename } = listed.find(({ info }) => info.sessionId === id);
        const document = await sessions.openFile(filename);
        return { name: document.info.name, kdf: parseSessionFile(await read(filename)).header.kdf };
      }, foreign.info.sessionId);
      assert.deepEqual(result, { name: 'Synthetic Lower Rounds', kdf: localKdf });
    });

    await t.test('EN3 / FB4: unsupported iterations appear in the Settings message bar', async () => {
      const { text } = await settings.evaluate((phrase) => window.files.foreign(phrase, false), foreignPhrase);
      const [headerText, ciphertext] = text.split('\n');
      const header = JSON.parse(headerText);
      header.kdf.iterations = 99_999;
      await settings.locator('[data-import-file]').setInputFiles({
        name: 'synthetic-invalid-rounds.arbora', mimeType: 'application/octet-stream',
        buffer: Buffer.from(JSON.stringify(header) + '\n' + ciphertext),
      });
      await settings.locator('#error').filter({ hasText: /^This session file uses encryption settings Arbora can't open\.$/ }).waitFor();
      assert.equal(await settings.getByRole('dialog', { name: 'Enter passphrase' }).count(), 0);
    });

    await t.test('SYNC-K04/K05: changing and recovering the passphrase relocks the master without rewriting file keys or bodies', async () => {
      const before = await snapshotFiles(settings);
      await settings.getByRole('button', { name: 'Change passphrase' }).click();
      const dialog = settings.getByRole('dialog', { name: 'Change passphrase' });
      await dialog.getByLabel('Current passphrase').fill(passphrase);
      await dialog.getByLabel('New passphrase').fill(changedPhrase);
      await dialog.getByLabel('Repeat passphrase').fill(changedPhrase);
      await dialog.getByRole('button', { name: 'Change passphrase' }).click();
      await dialog.waitFor({ state: 'hidden' });
      await settings.getByText('Copies saved elsewhere before the change still open with the old passphrase.').waitFor();
      await compareRotation(settings, before, passphrase, changedPhrase);
      const changed = await snapshotFiles(settings);
      await settings.getByRole('button', { name: 'Set a new passphrase' }).click();
      assert.equal(await dialog.getByLabel('Current passphrase').count(), 0);
      await dialog.getByLabel('New passphrase').fill(recoveredPhrase);
      await dialog.getByLabel('Repeat passphrase').fill(recoveredPhrase);
      await settings.evaluate(() => {
        const prototype = FileSystemFileHandle.prototype;
        window.writable = prototype.createWritable;
        let count = 0;
        prototype.createWritable = function (options) {
          if (++count === 2) throw new DOMException('Synthetic interrupted rewrap', 'NoModificationAllowedError');
          return window.writable.call(this, options);
        };
      });
      await dialog.getByRole('button', { name: 'Change passphrase' }).click();
      await dialog.getByText('Synthetic interrupted rewrap').waitFor();
      await settings.evaluate(() => { FileSystemFileHandle.prototype.createWritable = window.writable; });
      await dialog.getByRole('button', { name: 'Change passphrase' }).click();
      await dialog.waitFor({ state: 'hidden' });
      await compareRotation(settings, changed, changedPhrase, recoveredPhrase);
    });

    await t.test('SYNC-K06: Reset encryption confirms in red and replaces the master and every file-key wrap', async () => {
      const next = 'Synthetic reset passphrase';
      const button = settings.getByRole('button', { name: 'Reset encryption', exact: true });
      const red = (control) => control.evaluate((element) => getComputedStyle(element).backgroundColor);
      const before = await snapshotFiles(settings);
      assert.equal(await red(button), 'rgb(198, 40, 40)');
      await button.click();
      const confirmation = settings.getByRole('dialog', { name: 'Reset encryption?', exact: true });
      assert.equal(await confirmation.locator('h2').textContent() + ' ' + await confirmation.locator('p').textContent(),
        'Reset encryption? Arbora makes a new key. Your other devices will each ask for the new passphrase before they can sync again.');
      const confirm = confirmation.getByRole('button', { name: 'Reset encryption', exact: true });
      assert.equal(await red(confirm), 'rgb(198, 40, 40)');
      await confirmation.getByRole('button', { name: 'Cancel' }).click();
      await confirmation.waitFor({ state: 'hidden' });
      assert.deepEqual(await snapshotFiles(settings), before);
      await button.click();
      await confirm.click();
      const form = settings.getByRole('dialog', { name: 'Reset encryption', exact: true });
      assert.equal(await form.getByLabel('Current passphrase').count(), 0);
      await form.getByLabel('New passphrase').fill(next);
      await form.getByLabel('Repeat passphrase').fill(next);
      await form.getByRole('button', { name: 'Reset encryption', exact: true }).click();
      await form.waitFor({ state: 'hidden' });
      await compareRotation(settings, before, recoveredPhrase, next, { reset: true });
    });

    await t.test('EN-07: loss of permission retains Current and safety copies, then flushes them and clears Fix', async () => {
      // SS4 (#87): the worker also takes a startup safety copy, so count only the copies this test adds.
      const autoCopies = () => settings.evaluate(async () => {
        const names = [];
        for await (const name of window.files.directory.keys()) if (/^session_auto_saved_/.test(name)) names.push(name);
        return names.length;
      });
      const autoBefore = await autoCopies();
      const waiting = await settings.evaluate(async () => {
        const { state, sessions } = window.files;
        const prototype = FileSystemDirectoryHandle.prototype;
        const permission = prototype.queryPermission;
        prototype.queryPermission = async () => 'denied';
        try {
          await sessions.keepAutomatic(state, { fileType: 'current' });
          return await sessions.keepAutomatic(state, { fileType: 'auto' });
        } finally {
          prototype.queryPermission = permission;
          await chrome.runtime.sendMessage({ type: 'session-folder-checked' }).catch(() => {});
        }
      });
      assert.deepEqual(waiting, { waiting: 2, unavailable: true });
      const fix = panel.getByRole('link', { name: 'Fix' });
      await fix.waitFor();
      assert.match(await fix.getAttribute('href'), /settings\.html#sessions$/);
      const saved = await settings.evaluate(async () => {
        const { sessions, directory } = window.files;
        await sessions.checkFolder();
        await chrome.runtime.sendMessage({ type: 'session-folder-checked' }).catch(() => {});
        const names = [];
        for await (const entry of directory.keys()) names.push(entry);
        return names;
      });
      assert.equal(saved.filter((name) => /^session_current_/.test(name)).length, 1);
      assert.equal(saved.filter((name) => /^session_auto_saved_/.test(name)).length - autoBefore, 1);
      await fix.waitFor({ state: 'hidden' });
    });

    await t.test('EN-08: a denied atomic write leaves the previous bytes intact and keeps the import dialog open', async () => {
      const [before, foreign] = await Promise.all([
        snapshotFiles(settings),
        settings.evaluate((phrase) => window.files.foreign(phrase, false), foreignPhrase),
      ]);
      await settings.evaluate(() => {
        window.writable = FileSystemFileHandle.prototype.createWritable;
        FileSystemFileHandle.prototype.createWritable = async () => {
          throw new DOMException('Synthetic access denied', 'NotAllowedError');
        };
      });
      try {
        await settings.locator('[data-import-file]').setInputFiles({
          name: 'synthetic-foreign.arbora', mimeType: 'application/octet-stream', buffer: Buffer.from(foreign.text),
        });
        const dialog = settings.getByRole('dialog', { name: 'Enter passphrase' });
        await dialog.getByLabel('Passphrase', { exact: true }).fill(foreignPhrase);
        await dialog.getByRole('button', { name: 'Open' }).click();
        await dialog.getByText('Arbora couldn\'t save "Synthetic Foreign": the folder is read-only or write permission was lost. Nothing open was changed.').waitFor();
        assert.equal(await dialog.isVisible(), true);
        assert.deepEqual(await snapshotFiles(settings), before);
        await dialog.getByRole('button', { name: 'Cancel' }).click();
      } finally {
        await settings.evaluate(() => { FileSystemFileHandle.prototype.createWritable = window.writable; });
      }
      await settings.evaluate(async () => {
        const { sessions, state, directory, read } = window.files;
        const { filename, info } = (await sessions.checkFolder()).sessions[0];
        const before = await read(filename);
        const handle = await directory.getFileHandle(filename);
        const locked = await handle.createWritable({ mode: 'exclusive' });
        try {
          let error;
          try {
            await sessions.saveNamed(state, info, filename);
          } catch (failure) {
            error = failure;
          }
          if (!error?.message.includes('the file is locked or read-only') || await read(filename) !== before) {
            throw new Error('The named save did not preserve the locked file.');
          }
        } finally {
          await locked.abort();
        }
      });
    });

    await t.test('EN-09: download plain Settings JSON and replace changed settings only after confirmation', async () => {
      await settings.evaluate(() => chrome.storage.local.set({ appearance: { fontSize: 18 }, views: { unread: false },
        searchMode: 'list', 'tree-icon:synthetic': { data: 'synthetic-icon-data' } }));
      const text = await downloadBackup(settings, browser);
      const backup = JSON.parse(text);
      assert.equal(backup.magic, 'ARBORA-SETTINGS');
      assert.equal(backup.settings.appearance.fontSize, 18);
      assert.equal(backup.settings.views.unread, false);
      for (const secret of ['about:blank#', 'Synthetic Saved Tab', 'synthetic-icon-data', 'installKey',
        'deviceId', 'passphrase']) assert.equal(text.includes(secret), false);
      await settings.evaluate(() => chrome.storage.local.set({ appearance: { fontSize: 10 }, views: { unread: true }, searchMode: 'filter' }));
      await settings.locator('[data-backup-file]').setInputFiles({
        name: 'synthetic-settings.json', mimeType: 'application/json', buffer: Buffer.from(text),
      });
      const dialog = settings.getByRole('dialog', { name: 'Restore settings backup?' });
      await dialog.waitFor();
      assert.equal(await settings.evaluate(async () => (await chrome.storage.local.get('appearance')).appearance.fontSize), 10);
      await dialog.getByRole('button', { name: 'Restore' }).click();
      await dialog.waitFor({ state: 'hidden' });
      await settings.waitForFunction(async () => {
        const { appearance, searchMode, views } = await chrome.storage.local.get(['appearance', 'searchMode', 'views']);
        return appearance.fontSize === 18 && searchMode === 'list' && views.unread === false;
      });
    });

    await t.test('FI8 and FI9: add/remove after a scan and distinguish matching device IDs using the decrypted install key', async () => {
      const filename = await settings.evaluate(async () => {
        const { directory, sessions, state, read, write, buildSessionDocument, encryptSession,
          encodeBase64, randomBytes } = window.files;
        const own = await sessions.saveNamed(state, { name: 'Synthetic Added' });
        const moved = 'synthetic-external-copy.arbora';
        await write(moved, await read(own));
        await directory.removeEntry(own);
        const { sessions: first } = await sessions.checkFolder();
        if (!first.some(({ filename }) => filename === moved) || first.some(({ filename }) => filename === own)) {
          throw new Error('The folder check did not pick up the external change.');
        }
        const { openDatabase, runTransaction } = await import('/src/shared/indexed-db.js');
        const database = await openDatabase('arbora-session-files', 1);
        const installation = await runTransaction(database, 'files', 'readonly', (tx) => tx.objectStore('files').get('installation'));
        database.close();
        const document = await sessions.openFile(moved);
        const clash = await buildSessionDocument(state, { fileType: 'named', name: 'Synthetic Clash' }, {
          ...document.info, installKey: encodeBase64(randomBytes(16)),
        });
        const filename = 'synthetic-clash_' + document.info.deviceId + '.arbora';
        await write(filename, await encryptSession(clash, installation.credential));
        return filename;
      });
      await panel.getByRole('button', { name: 'Session Management' }).click();
      const clash = panel.getByRole('dialog', { name: 'Session folder device ID clash' });
      await clash.getByText(/1 session files with this device's ID/).waitFor();
      await clash.getByRole('button', { name: 'Later' }).click();
      await panel.reload();
      await clash.waitFor();
      await clash.getByRole('button', { name: 'Import' }).click();
      await settings.waitForFunction(async (source) => {
        const { sessions } = window.files;
        const check = await sessions.checkFolder();
        return !check.clashes.some(({ name }) => name === source) &&
          check.sessions.some(({ info }) => info.name === 'Synthetic Clash');
      }, filename);
    });

    await t.test('FI11: a zero-byte leftover is replaceable, and clashes stay visible while the folder is unavailable', async () => {
      const result = await settings.evaluate(async () => {
        const { sessions, state, directory, write } = window.files;
        const { deviceId } = await sessions.configuration();
        const currentName = 'session_current_' + deviceId + '.arbora';
        await directory.removeEntry(currentName).catch(() => {});
        const emptyName = 'synthetic-empty_' + deviceId + '.arbora';
        await write(currentName, '');
        await write(emptyName, '');
        const first = await sessions.keepAutomatic(state, { fileType: 'current' });
        const size = (await (await directory.getFileHandle(currentName)).getFile()).size;
        const afterEmpty = await sessions.checkFolder({ retry: false });
        await directory.removeEntry(emptyName);
        const clashName = 'synthetic-unreadable_' + deviceId + '.arbora';
        await write(clashName, 'Synthetic bytes that are not an Arbora file');
        const prototype = FileSystemDirectoryHandle.prototype;
        const permission = prototype.queryPermission;
        prototype.queryPermission = async () => 'denied';
        let denied;
        try {
          denied = await sessions.keepAutomatic(state, { fileType: 'auto' });
        } finally {
          prototype.queryPermission = permission;
        }
        const unavailable = await sessions.checkFolder({ retry: false });
        await directory.removeEntry(clashName);
        await sessions.checkFolder();
        await chrome.runtime.sendMessage({ type: 'session-folder-checked' }).catch(() => {});
        return {
          first, replaced: size > 0, emptyListed: afterEmpty.clashes.some(({ name }) => name === emptyName), denied,
          unavailable: unavailable.unavailable, clashes: unavailable.clashes.map(({ name }) => name), clashName,
        };
      });
      assert.deepEqual(result.first, { waiting: 0, unavailable: false });
      assert.equal(result.replaced, true);
      assert.equal(result.emptyListed, false);
      assert.equal(result.denied.unavailable, true);
      assert.equal(result.unavailable, true);
      assert.equal(result.clashes.includes(result.clashName), true);
    });
  });
});

async function downloadBackup(page, browser) {
  const button = page.getByRole('button', { name: 'Download settings backup' });
  if (browser === 'vivaldi') {
    // The harness disables Vivaldi's native UI, including its download manager.
    // Observe the Blob that the real button hands to the browser in this mode.
    await page.evaluate(() => {
      const createObjectURL = URL.createObjectURL;
      URL.createObjectURL = (blob) => {
        window.downloadedBackup = blob;
        return createObjectURL(blob);
      };
    });
    await button.click();
    await page.waitForFunction(() => window.downloadedBackup instanceof Blob);
    return page.evaluate(() => window.downloadedBackup.text());
  }
  const [download] = await Promise.all([page.waitForEvent('download'), button.click()]);
  return fs.readFile(await download.path(), 'utf8');
}

async function snapshotFiles(page) {
  return page.evaluate(async () => {
    const { directory, read } = window.files;
    const files = {};
    for await (const name of directory.keys()) files[name] = await read(name);
    return files;
  });
}

async function compareRotation(page, before, oldPassphrase, newPassphrase, { reset = false } = {}) {
  const after = await snapshotFiles(page);
  assert.deepEqual(Object.keys(after).sort(), Object.keys(before).sort());
  for (const [name, oldText] of Object.entries(before)) {
    const [oldLine, oldBody] = oldText.split('\n');
    const [newLine, newBody] = after[name].split('\n');
    const oldHeader = JSON.parse(oldLine);
    const newHeader = JSON.parse(newLine);
    assert.equal(oldBody, newBody);
    assert.deepEqual(oldHeader.body, newHeader.body);
    assert.notEqual(oldHeader.master.iv, newHeader.master.iv);
    assert.notEqual(oldHeader.kdf.salt, newHeader.kdf.salt);
    assert.equal(newHeader.wrap.keyId, newHeader.master.keyId);
    if (reset) {
      assert.notEqual(oldHeader.master.keyId, newHeader.master.keyId);
      assert.notEqual(oldHeader.wrap.iv, newHeader.wrap.iv);
      assert.notEqual(oldHeader.wrap.key, newHeader.wrap.key);
    } else {
      assert.deepEqual(newHeader, { ...oldHeader, kdf: newHeader.kdf, master: newHeader.master });
      assert.equal(oldHeader.master.keyId, newHeader.master.keyId);
    }
  }
  const example = Object.keys(before)[0];
  const result = await page.evaluate(async ({ oldText, newText, oldPassphrase, newPassphrase, example }) => {
    const { sessions, parseSessionFile, derivePassphraseKey, decryptSession } = window.files;
    const opens = async (text, phrase) => {
      const file = parseSessionFile(text);
      try {
        await decryptSession(file, await derivePassphraseKey(phrase, file.header.kdf));
        return true;
      } catch {
        return false;
      }
    };
    return [await opens(oldText, oldPassphrase), await opens(oldText, newPassphrase),
      await opens(newText, newPassphrase), await opens(newText, oldPassphrase), Boolean(await sessions.openFile(example))];
  }, { oldText: before[example], newText: after[example], oldPassphrase, newPassphrase, example });
  assert.deepEqual(result, [true, false, true, false, true]);
}
