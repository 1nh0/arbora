'use strict';

const assert = require('node:assert/strict');
const { browserTest, extensionHost, withExtension, withProfile } = require('./harness.cjs');
const { withDeadline } = require('./browser-cleanup.cjs');

const original = 'Synthetic upgrade passphrase';
const foreign = 'Synthetic legacy passphrase';
const changed = 'Synthetic new passphrase';
const reset = 'Synthetic reset passphrase';
const settingsPath = '/src/settings/settings.html#sessions';

async function attachFixture() {
  const files = await import('/src/shared/session-crypto.js');
  const { createLiveState } = await import('/src/shared/live-model.js');
  const { buildSessionDocument } = await import('/src/shared/session-document.js');
  const { openSessionStore } = await import('/src/shared/session-store.js');
  const { openDatabase, runTransaction } = await import('/src/shared/indexed-db.js');
  const sessions = await openSessionStore();
  const database = await openDatabase('arbora-session-files', 1);
  const readInstallation = () => runTransaction(database, 'files', 'readonly', (tx) => tx.objectStore('files').get('installation'));
  const writeInstallation = (state) => runTransaction(database, 'files', 'readwrite',
    (tx) => tx.objectStore('files').put(state, 'installation'));
  const directory = await (await navigator.storage.getDirectory()).getDirectoryHandle('synthetic-key-tests', { create: true });
  window.showDirectoryPicker = async () => directory;
  const read = async (name) => (await (await directory.getFileHandle(name)).getFile()).text();
  async function write(name, text) {
    const handle = await directory.getFileHandle(name, { create: true });
    const writer = await handle.createWritable();
    await writer.write(text);
    await writer.close();
    return handle.getFile();
  }
  // Small copy of the older writer. The file key goes directly under the
  // synthetic passphrase key and the format-1 body uses its original AAD.
  async function legacyFile(credential, device, name, fileType = 'named') {
    const document = await buildSessionDocument(createLiveState(), { fileType, name }, { ...device, appVersion: '1.0.0' });
    const aes = { name: 'AES-GCM', length: 256 };
    const fileKey = await crypto.subtle.generateKey(aes, true, ['encrypt', 'decrypt']);
    const wrapIv = files.randomBytes(12);
    const bodyIv = files.randomBytes(12);
    const wrapped = await crypto.subtle.wrapKey('raw', fileKey, credential.key, { name: 'AES-GCM', iv: wrapIv });
    const encoder = new TextEncoder();
    const encrypted = await crypto.subtle.encrypt({
      name: 'AES-GCM', iv: bodyIv, additionalData: encoder.encode('ARBORA:1'),
    }, fileKey, encoder.encode(JSON.stringify(document)));
    const header = {
      magic: 'ARBORA', format: 1, kdf: credential.kdf,
      wrap: { alg: 'AES-GCM-256', iv: files.encodeBase64(wrapIv), key: files.encodeBase64(new Uint8Array(wrapped)) },
      body: { alg: 'AES-GCM-256', iv: files.encodeBase64(bodyIv) },
    };
    return { document, text: JSON.stringify(header) + '\n' + files.encodeBase64(new Uint8Array(encrypted)) };
  }
  window.keyTests = { ...files, sessions, directory, read, write, readInstallation, writeInstallation, legacyFile };
}

async function openSettings(context, origin) {
  const page = await context.newPage();
  await page.goto(origin + settingsPath);
  await page.getByRole('button', { name: 'Choose folder' }).waitFor();
  await page.evaluate(attachFixture);
  return page;
}

function split(text) {
  const [header, ciphertext] = text.split('\n');
  return { header: JSON.parse(header), ciphertext };
}

function assertConverted(before, after) {
  const a = split(before);
  const b = split(after);
  assert.equal(a.header.master, undefined);
  assert.deepEqual(b.header.kdf, a.header.kdf);
  assert.equal(b.header.format, a.header.format);
  assert.equal(b.header.wrap.keyId, b.header.master.keyId);
  assert.notEqual(b.header.wrap.iv, a.header.wrap.iv);
  assert.deepEqual(b.header.body, a.header.body);
  assert.deepEqual(Buffer.from(b.ciphertext), Buffer.from(a.ciphertext));
}

browserTest('SYNC-K02/K03/K04/K06–K10: persist, convert and rotate master-key session files', async (t) => {
  let portable;
  let relockedCopy;
  await withProfile(async (initial, _browser, { restart }) => {
    const origin = await extensionHost(initial);
    const initialPage = await openSettings(initial, origin);
    const seeded = await initialPage.evaluate(async (phrase) => {
      const { directory, readInstallation, writeInstallation, newPassphraseKey, write, legacyFile } = window.keyTests;
      await chrome.storage.local.set({ deviceNameSetupOpened: true });
      return navigator.locks.request('arbora-session-files', async () => {
        const installation = await readInstallation();
        installation.credential = await newPassphraseKey(phrase, phrase);
        installation.directory = directory;
        const first = await legacyFile(installation.credential, installation.device, 'Synthetic Startup A');
        const second = await legacyFile(installation.credential, installation.device, 'Synthetic Startup B');
        const internal = await legacyFile(installation.credential, installation.device, '', 'auto');
        installation.waiting = [{ type: 'auto', text: internal.text }];
        await write('startup-a.arbora', first.text);
        await write('startup-b.arbora', second.text);
        await writeInstallation(installation);
        return { a: first.text, b: second.text, waiting: internal.text };
      });
    }, original);
    const restarted = await restart();
    let page = await openSettings(restarted, origin);

    await t.test('SYNC-K02/K07: startup converts folder and internal copies and opens without a prompt', async () => {
      await page.waitForFunction(async () => {
        const { read, parseSessionFile } = window.keyTests;
        return Boolean(parseSessionFile(await read('startup-a.arbora')).header.master &&
          parseSessionFile(await read('startup-b.arbora')).header.master);
      });
      const observed = await page.evaluate(async ({ phrase, oldInternal }) => {
        const { read, parseSessionFile, derivePassphraseKey, decryptSession, localMasterKey,
          readInstallation, sessions, directory } = window.keyTests;
        const a = await read('startup-a.arbora');
        const b = await read('startup-b.arbora');
        const state = await readInstallation();
        const findInternal = async () => {
          const ciphertext = parseSessionFile(oldInternal).ciphertext;
          const texts = state.waiting.map(({ text }) => text).filter(Boolean);
          for await (const filename of directory.keys()) {
            if (filename.startsWith('session_auto_saved_')) texts.push(await read(filename));
          }
          return texts.find((text) => parseSessionFile(text).ciphertext === ciphertext);
        };
        const internal = await findInternal();
        const unlock = async (text) => {
          const file = parseSessionFile(text);
          return decryptSession(file, await derivePassphraseKey(phrase, file.header.kdf));
        };
        return {
          a, b, internal, portable: a, names: [(await unlock(a)).info.name, (await unlock(b)).info.name],
          localName: (await sessions.openFile('startup-a.arbora')).info.name,
          keys: [state.credential.deviceKey.extractable, (await localMasterKey(state.credential)).extractable],
          hasRawMaster: Object.values(state.credential).filter((value) => value instanceof CryptoKey).length !== 1,
        };
      }, { phrase: original, oldInternal: seeded.waiting });
      assertConverted(seeded.a, observed.a);
      assertConverted(seeded.b, observed.b);
      assertConverted(seeded.waiting, observed.internal);
      assert.deepEqual(observed.names, ['Synthetic Startup A', 'Synthetic Startup B']);
      assert.equal(observed.localName, observed.names[0]);
      assert.deepEqual(observed.keys, [false, false]);
      assert.equal(observed.hasRawMaster, false);
      assert.equal(await page.getByRole('dialog', { name: 'Enter passphrase' }).count(), 0);
      portable = observed.portable;
    });

    await t.test('SYNC-K08/K09: a later folder check converts matching files and Import leaves the source alone', async () => {
      const result = await page.evaluate(async (phrase) => {
        const { newPassphraseKey, readInstallation, legacyFile, write, read, sessions } = window.keyTests;
        const state = await readInstallation();
        const later = await legacyFile(state.credential.legacy, state.device, 'Synthetic Later');
        const foreignKey = await newPassphraseKey(phrase, phrase);
        const other = await legacyFile(foreignKey, state.device, 'Synthetic Foreign Legacy');
        await write('late.arbora', later.text);
        await write('foreign-legacy.arbora', other.text);
        const listed = await sessions.checkFolder({ retry: false });
        return { old: later.text, converted: await read('late.arbora'), other: other.text,
          unchanged: await read('foreign-legacy.arbora'), otherId: other.document.info.sessionId,
          listed: listed.sessions.some(({ filename }) => filename === 'late.arbora') };
      }, foreign);
      assertConverted(result.old, result.converted);
      assert.equal(result.listed, true);
      assert.equal(result.unchanged, result.other);
      await page.locator('[data-import-file]').setInputFiles({
        name: 'foreign-legacy.arbora', mimeType: 'application/octet-stream', buffer: Buffer.from(result.other),
      });
      const prompt = page.getByRole('dialog', { name: 'Enter passphrase' });
      await prompt.getByLabel('Passphrase', { exact: true }).fill(foreign);
      await prompt.getByRole('button', { name: 'Open' }).click();
      await prompt.waitFor({ state: 'hidden' });
      const imported = await page.evaluate(async (id) => {
        const { sessions, read } = window.keyTests;
        const result = await sessions.checkFolder({ retry: false });
        const { filename } = result.sessions.find(({ info }) => info.sessionId === id);
        return { text: await read(filename), source: await read('foreign-legacy.arbora') };
      }, result.otherId);
      const { header } = split(imported.text);
      assert.equal(header.master.keyId, split(result.converted).header.master.keyId);
      assert.equal(header.wrap.keyId, header.master.keyId);
      assert.equal(imported.source, result.other);
    });

    await t.test('SYNC-K10: killing the converting page leaves committed and untouched files readable', async () => {
      const originals = await page.evaluate(async () => {
        const { readInstallation, legacyFile, write } = window.keyTests;
        const state = await readInstallation();
        const originals = {};
        for (const name of ['interrupt-a.arbora', 'interrupt-b.arbora', 'interrupt-c.arbora']) {
          originals[name] = (await legacyFile(state.credential.legacy, state.device, 'Synthetic ' + name)).text;
          await write(name, originals[name]);
        }
        return originals;
      });
      const paused = Promise.withResolvers();
      await page.exposeBinding('conversionPaused', () => paused.resolve());
      const interrupted = page.evaluate(() => {
        const create = FileSystemFileHandle.prototype.createWritable;
        let writes = 0;
        FileSystemFileHandle.prototype.createWritable = async function (...args) {
          if (this.name.startsWith('interrupt-') && ++writes === 2) {
            await window.conversionPaused();
            await new Promise((_, reject) => setTimeout(() => reject(new Error('Test did not interrupt conversion')), 5000));
          }
          return create.apply(this, args);
        };
        return window.keyTests.sessions.checkFolder({ retry: false });
      }).then(() => null, (error) => error);
      await withDeadline(paused.promise, 5000, 'Conversion did not reach the second file');
      await page.close();
      assert.match((await interrupted)?.message, /closed/i);
      page = await openSettings(restarted, origin);
      const check = (retry) => page.evaluate(async ({ names, retry }) => {
        const { sessions, read } = window.keyTests;
        if (retry) await sessions.checkFolder({ retry: false });
        return Promise.all(names.map(async (name) => ({ name, text: await read(name), info: (await sessions.openFile(name)).info })));
      }, { names: Object.keys(originals), retry });
      const partial = await check(false);
      assert.equal(partial.filter(({ text }) => split(text).header.master).length, 1);
      for (const { name, text, info } of partial) {
        assert.equal(info.name, 'Synthetic ' + name);
        if (split(text).header.master) assertConverted(originals[name], text);
        else assert.equal(text, originals[name]);
      }
      for (const { name, text, info } of await check(true)) {
        assert.equal(info.name, 'Synthetic ' + name);
        assertConverted(originals[name], text);
        if (split(partial.find((entry) => entry.name === name).text).header.master) {
          assert.equal(text, partial.find((entry) => entry.name === name).text);
        }
      }
    });

    await t.test('SYNC-K04/K06: internal safety copies keep their body across Change passphrase and Reset', async () => {
      const result = await page.evaluate(async ({ original, changed, reset }) => {
        const { readInstallation, writeInstallation, legacyFile, sessions, parseSessionFile,
          derivePassphraseKey, decryptSession } = window.keyTests;
        let directory;
        const older = await navigator.locks.request('arbora-session-files', async () => {
          const state = await readInstallation();
          // Keep the queued copy inside Arbora while exercising both rotations.
          directory = state.directory;
          const file = await legacyFile(state.credential.legacy, state.device, '', 'auto');
          await writeInstallation({ ...state, directory: undefined, waiting: [{ type: 'auto', text: file.text }] });
          return file.text;
        });
        try {
          await sessions.checkFolder({ retry: false });
          const converted = (await readInstallation()).waiting[0].text;
          await sessions.changePassphrase({ current: original, passphrase: changed, repeat: changed });
          const relocked = (await readInstallation()).waiting[0].text;
          await sessions.resetEncryption({ passphrase: reset, repeat: reset });
          const rewrapped = (await readInstallation()).waiting[0].text;
          const read = async (text, phrase) => {
            const file = parseSessionFile(text);
            return (await decryptSession(file, await derivePassphraseKey(phrase, file.header.kdf))).info.sessionId;
          };
          return { older, converted, relocked, rewrapped,
            ids: [await read(older, original), await read(relocked, changed), await read(rewrapped, reset)] };
        } finally {
          await navigator.locks.request('arbora-session-files', async () => {
            await writeInstallation({ ...await readInstallation(), directory });
          });
        }
      }, { original, changed, reset });
      assertConverted(result.older, result.converted);
      const before = split(result.converted);
      const afterChange = split(result.relocked);
      const afterReset = split(result.rewrapped);
      assert.deepEqual(afterChange.header, { ...before.header, kdf: afterChange.header.kdf, master: afterChange.header.master });
      assert.equal(afterChange.header.master.keyId, before.header.master.keyId);
      assert.equal(afterChange.ciphertext, before.ciphertext);
      assert.deepEqual(afterReset.header.body, before.header.body);
      assert.equal(afterReset.ciphertext, before.ciphertext);
      assert.notEqual(afterReset.header.master.keyId, afterChange.header.master.keyId);
      assert.equal(afterReset.header.wrap.keyId, afterReset.header.master.keyId);
      assert.notEqual(afterReset.header.wrap.iv, afterChange.header.wrap.iv);
      assert.deepEqual(result.ids, [result.ids[0], result.ids[0], result.ids[0]]);
      relockedCopy = { text: result.relocked, id: result.ids[0] };
    });
  });

  await t.test('SYNC-K03/K04: a fresh profile accepts source and changed passphrases for their respective files', async () => {
    await withExtension(async ({ context, origin, installSettings }) => {
      await installSettings.close();
      const page = await openSettings(context, origin);
      await page.getByRole('button', { name: 'Choose folder' }).click();
      const setup = page.getByRole('dialog', { name: 'Set up passphrase' });
      await setup.getByLabel('Passphrase', { exact: true }).fill(foreign);
      await setup.getByLabel('Repeat passphrase').fill(foreign);
      await setup.getByRole('checkbox').check();
      await setup.getByRole('button', { name: 'Set up' }).click();
      await setup.waitFor({ state: 'hidden' });
      const prompt = page.getByRole('dialog', { name: 'Enter passphrase' });
      const input = prompt.getByLabel('Passphrase', { exact: true });
      for (const { text, wrong, correct } of [
        { text: portable, wrong: foreign, correct: original },
        { text: relockedCopy.text, wrong: original, correct: changed },
      ]) {
        await page.locator('[data-import-file]').setInputFiles({
          name: 'synthetic-portable.arbora', mimeType: 'application/octet-stream', buffer: Buffer.from(text),
        });
        await input.fill(wrong);
        await prompt.getByRole('button', { name: 'Open' }).click();
        await prompt.getByText('Wrong passphrase. Try again.').waitFor();
        assert.equal(await input.inputValue(), '');
        await input.fill(correct);
        await prompt.getByRole('button', { name: 'Open' }).click();
        await prompt.waitFor({ state: 'hidden' });
      }
      const saved = await page.evaluate(async (id) => {
        const { sessions } = window.keyTests;
        const result = await sessions.checkFolder({ retry: false });
        return [result.sessions.some(({ info }) => info.name === 'Synthetic Startup A'),
          result.sessions.some(({ info }) => info.sessionId === id)];
      }, relockedCopy.id);
      assert.deepEqual(saved, [true, true]);
    });
  });
});
