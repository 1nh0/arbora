'use strict';

const assert = require('node:assert/strict');
const { browserTest, withExtension } = require('./harness.cjs');

const localPhrase = 'Synthetic local passphrase';
const foreignPhrase = 'Synthetic foreign passphrase';

async function choose(page, target, label) {
  await target.click({ button: 'right' });
  await page.locator('.context-menu').getByRole('button', { name: label, exact: true }).click();
}

browserTest('Session Management saves, lists, imports and trashes encrypted sessions', async (t) => {
  await withExtension(async ({ context, panel, worker, origin, installSettings }) => {
    await installSettings.close();
    const sessionsButton = panel.getByRole('button', { name: 'Session Management' });
    const treesButton = panel.getByRole('button', { name: 'Tree Management' });
    const session = (name) => panel.locator('.session-entry').filter({ has: panel.getByText(name, { exact: true }) });
    const menu = panel.locator('.context-menu');
    const trash = panel.getByRole('button', { name: '🗑 Trash' });
    const auto = panel.getByRole('button', { name: /^Autosaved Sessions/ });
    const tree = panel.locator('.row-tree .row-title', { hasText: /^Synthetic Work$/ });
    const folder = panel.locator('.row-folder .row-title', { hasText: /^Synthetic Folder$/ });
    const sort = panel.getByRole('combobox', { name: 'Sort sessions' });

    await panel.getByRole('button', { name: 'New Tree', exact: true }).click();
    const rename = panel.locator('.inline-rename');
    await rename.fill('Synthetic Work');
    await rename.press('Enter');

    await t.test('SM-03: Save Tree without a configured folder shows the Settings message', async () => {
      await choose(panel, tree, 'Save Tree');
      await panel.getByText('Choose a session folder in Settings first.', { exact: true }).waitFor();
      assert.equal(await panel.getByRole('dialog').count(), 0);
    });

    const settings = await context.newPage();
    await settings.goto(origin + '/src/settings/settings.html#sessions');
    await settings.getByRole('button', { name: 'Choose folder' }).waitFor();
    await settings.evaluate(async () => {
      const root = await navigator.storage.getDirectory();
      const directory = await root.getDirectoryHandle('synthetic-sessions', { create: true });
      const { openSessionStore } = await import('/src/shared/session-store.js');
      const store = await openSessionStore();
      const { createLiveState, createWindow, createTab } = await import('/src/shared/live-model.js');
      const { buildSessionDocument } = await import('/src/shared/session-document.js');
      const cryptoFiles = await import('/src/shared/session-crypto.js');
      const state = createLiveState();
      const window = createWindow();
      const tab = createTab({ url: 'about:blank#synthetic-fixture', title: 'Synthetic Fixture' });
      window.trees[0].children.push(tab);
      window.active = tab.id;
      state.windows.push(window);
      state.closed.groups.push({ windowRef: window.id, expanded: false, items: [{
        ...tab, id: crypto.randomUUID(), closedAt: '2026-11-27T03:00:00.000Z', vivaldiSessionId: 'synthetic-history',
      }] });
      globalThis.showDirectoryPicker = async () => directory;
      globalThis.fixture = {
        directory, store, state, cryptoFiles,
        async foreign(phrase, clash, fileType = 'named') {
          const { deviceId } = await store.configuration();
          const document = await buildSessionDocument(state,
            { fileType, name: fileType === 'current' ? '' : 'Synthetic Foreign' }, {
              deviceId: clash ? deviceId : deviceId === 'eeee' ? 'dddd' : 'eeee',
              deviceName: 'Synthetic External Device', installKey: cryptoFiles.encodeBase64(cryptoFiles.randomBytes(16)),
              appVersion: '1.0.0',
            });
          const credential = await cryptoFiles.createMasterCredential(await cryptoFiles.newPassphraseKey(phrase, phrase));
          return { document, text: await cryptoFiles.encryptSession(document, credential) };
        },
        async write(name, text) {
          const handle = await directory.getFileHandle(name, { create: true });
          const writer = await handle.createWritable();
          await writer.write(text);
          await writer.close();
        },
      };
    });
    await settings.getByRole('button', { name: 'Choose folder' }).click();
    const setup = settings.getByRole('dialog', { name: 'Set up passphrase' });
    await setup.getByLabel('Passphrase', { exact: true }).fill(localPhrase);
    await setup.getByLabel('Repeat passphrase').fill(localPhrase);
    await setup.getByRole('checkbox').check();
    await setup.getByRole('button', { name: 'Set up' }).click();
    await setup.waitFor({ state: 'hidden' });
    await panel.bringToFront();

    const newSession = panel.getByRole('button', { name: 'New Session', exact: true });
    const book = panel.getByRole('dialog', { name: 'Save Open Tabs as Session' });
    const scoped = panel.getByRole('dialog', { name: 'Save as Session' });
    const fileFor = (name) => settings.evaluate(async (name) => {
      const { store } = fixture;
      const row = (await store.checkFolder()).sessions.find(({ info }) => info.name === name);
      return { ...row, document: await store.openFile(row.filename) };
    }, name);

    await t.test('SM-04: New Session saves All Windows or Only This Window from the save dialog', async () => {
      await worker.evaluate(() => chrome.windows.create({ url: 'about:blank#synthetic-second', focused: false }));
      await sessionsButton.click();
      await newSession.click();
      await book.waitFor();
      assert.equal(await book.getByRole('button', { name: 'Save' }).isDisabled(), true);
      assert.equal(await book.getByRole('radio', { name: 'All Windows' }).isChecked(), true);
      await book.getByLabel('Session Name').fill('Synthetic Full');
      await book.getByLabel('Session Name').press('Enter');
      await book.waitFor({ state: 'hidden' });
      await session('Synthetic Full').waitFor();
      const full = await fileFor('Synthetic Full');
      assert.match(full.filename, /^session_Synthetic Full_.*_[a-f0-9]{4}\.arbora$/);
      assert.equal(full.document.trees.windows.length, 2);
      assert.ok(full.document.closed);

      await newSession.click();
      await book.getByLabel('Session Name').fill('Synthetic Local Window');
      await book.getByRole('radio', { name: 'Only This Window' }).check();
      await book.getByRole('button', { name: 'Save' }).click();
      await book.waitFor({ state: 'hidden' });
      const one = await fileFor('Synthetic Local Window');
      assert.match(one.filename, /_window_/);
      assert.equal(one.document.trees.windows.length, 1);
      assert.equal(one.document.closed, undefined);
    });

    await t.test('SM-05: Folder, Tree and Window menus prefill and save their own scope', async () => {
      await treesButton.click();
      await choose(panel, tree, 'New Folder');
      await rename.fill('Synthetic Folder');
      await rename.press('Enter');
      const window = panel.locator('.section-header', { hasText: 'Window 2' });
      for (const [target, kind, initial] of [[folder, 'Folder', 'Synthetic Folder'],
        [tree, 'Tree', 'Synthetic Work'], [window, 'Window', 'Window 2']]) {
        await choose(panel, target, 'Save ' + kind);
        const field = scoped.getByLabel('Session Name');
        assert.equal(await field.inputValue(), initial);
        assert.equal(await field.evaluate((input) => input.selectionEnd - input.selectionStart), initial.length);
        assert.equal(await scoped.getByRole('radio').count(), 0);
        const name = 'Synthetic Menu ' + kind;
        await field.fill(name);
        await scoped.getByRole('button', { name: 'Save' }).click();
        await scoped.waitFor({ state: 'hidden' });
        const saved = await fileFor(name);
        assert.match(saved.filename, new RegExp('_' + kind.toLowerCase() + '_'));
        assert.equal(saved.document.trees.windows.length, 1);
        assert.equal(saved.document.closed, undefined);
      }
    });

    await t.test('SM-09: summary, type, date, search and all sorts, including remembered manual order', async () => {
      await sessionsButton.click();
      const full = session('Synthetic Full');
      await full.waitFor();
      assert.equal(await full.locator('svg').count(), 1);
      assert.match(await full.innerText(), /\d+ tabs?, \d+ Trees? in 2 windows/);
      assert.ok(await full.locator('time').getAttribute('datetime'));
      const titles = () => panel.locator('#sessions .session-entry strong').allTextContents();
      assert.equal(await sort.inputValue(), 'created');
      assert.equal((await titles())[0], 'Synthetic Menu Window');
      await sort.selectOption('title');
      assert.deepEqual(await titles(), ['Synthetic Full', 'Synthetic Local Window', 'Synthetic Menu Folder',
        'Synthetic Menu Tree', 'Synthetic Menu Window']);
      const search = panel.getByRole('searchbox', { name: 'Search sessions' });
      await search.fill('menu tree');
      assert.deepEqual(await titles(), ['Synthetic Menu Tree']);
      await search.clear();
      await sort.selectOption('modified');
      assert.equal((await titles())[0], 'Synthetic Menu Window');
      await sort.selectOption('type');
      assert.deepEqual(await panel.locator('.session-group-toggle strong').allTextContents(),
        ['Full Sessions', 'Windows', 'Trees', 'Folders', 'Autosaved Sessions', '🗑 Trash']);
      await panel.getByRole('button', { name: 'Folders', exact: true }).click();
      assert.equal(await session('Synthetic Menu Folder').count(), 0);
      await sort.selectOption('manual');
      await choose(panel, full, 'Move to Top');
      await panel.waitForFunction(() => document.querySelector('#sessions .session-entry strong')?.textContent === 'Synthetic Full');
      await choose(panel, full, 'Duplicate as New Session');
      const duplicate = panel.getByRole('dialog', { name: 'Duplicate as New Session' });
      await duplicate.getByLabel('Session Name').fill('Synthetic Duplicate');
      await duplicate.getByRole('button', { name: 'Save' }).click();
      await duplicate.waitFor({ state: 'hidden' });
      await session('Synthetic Duplicate').waitFor();
      assert.deepEqual((await titles()).slice(0, 2), ['Synthetic Full', 'Synthetic Duplicate']);
      await session('Synthetic Duplicate').dragTo(full, { targetPosition: { x: 20, y: 5 } });
      await panel.waitForFunction(() => document.querySelector('#sessions .session-entry strong')?.textContent === 'Synthetic Duplicate');
      await panel.reload();
      await sessionsButton.click();
      await session('Synthetic Duplicate').waitFor();
      assert.equal(await sort.inputValue(), 'manual');
      assert.deepEqual((await titles()).slice(0, 2), ['Synthetic Duplicate', 'Synthetic Full']);
    });

    await t.test('NS6, VR2 and FB2: Rename in the session menu renames the session and its file, and keeps the dates', async () => {
      await sort.selectOption('created');
      const before = await fileFor('Synthetic Local Window');
      const row = session('Synthetic Local Window');
      await row.click({ button: 'right' });
      const labels = await menu.getByRole('button').allTextContents();
      assert.deepEqual(labels, ['Open', 'New…', 'Edit / View Contents', 'Duplicate as New Session', 'Rename', 'Delete']);
      await panel.keyboard.press('Escape');
      // Esc cancels.
      await row.locator('.session-row').press('Shift+F10');
      await menu.getByRole('button', { name: 'Open', exact: true }).waitFor();
      await panel.keyboard.press('r');
      assert.equal(await rename.inputValue(), 'Synthetic Local Window');
      assert.equal(await rename.evaluate((input) => input.selectionEnd - input.selectionStart), 'Synthetic Local Window'.length);
      await rename.fill('Synthetic Cancelled');
      await rename.press('Escape');
      await session('Synthetic Local Window').waitFor();
      assert.equal(await panel.locator('.inline-rename').count(), 0);
      // A blank name is refused and changes nothing.
      await choose(panel, session('Synthetic Local Window'), 'Rename');
      await rename.fill('   ');
      await rename.press('Enter');
      await panel.getByText('Enter a session name.', { exact: true }).waitFor();
      await session('Synthetic Local Window').waitFor();
      // Enter saves.
      await choose(panel, session('Synthetic Local Window'), 'Rename');
      await rename.fill('Synthetic Renamed Window');
      await rename.press('Enter');
      await session('Synthetic Renamed Window').waitFor();
      assert.equal(await session('Synthetic Local Window').count(), 0);
      const after = await fileFor('Synthetic Renamed Window');
      assert.match(after.filename, /^session_Synthetic Renamed Window_window_.*_[a-f0-9]{4}\.arbora$/);
      assert.notEqual(after.filename, before.filename);
      assert.equal(after.info.sessionId, before.info.sessionId);
      assert.equal(after.info.created, before.info.created);
      assert.equal(after.info.modified, before.info.modified);
      const names = await settings.evaluate(async () => {
        const entries = [];
        for await (const name of fixture.directory.keys()) entries.push(name);
        return entries;
      });
      assert.ok(!names.includes(before.filename), 'the old file name is gone');
    });

    await t.test('SM-10: minus, Restore, red permanent Delete and Empty Trash', async () => {
      const remove = panel.getByRole('button', { name: 'Delete Session' });
      assert.equal(await remove.isDisabled(), true);
      await session('Synthetic Duplicate').click();
      await remove.click();
      await session('Synthetic Duplicate').waitFor({ state: 'hidden' });
      await trash.click();
      const inTrash = panel.locator('[data-group="trash"] + div .session-entry');
      await choose(panel, inTrash, 'Restore');
      await inTrash.waitFor({ state: 'hidden' });
      await session('Synthetic Duplicate').waitFor();
      await choose(panel, session('Synthetic Duplicate'), 'Delete');
      await inTrash.getByText('Synthetic Duplicate').waitFor();
      await choose(panel, inTrash, 'Delete');
      const confirmation = panel.getByRole('dialog', { name: /^Permanently delete/ });
      assert.match(await confirmation.getByRole('button', { name: 'Delete' }).getAttribute('class'), /destructive/);
      await confirmation.getByRole('button', { name: 'Delete' }).click();
      await inTrash.waitFor({ state: 'hidden' });

      await session('Synthetic Menu Tree').click();
      await session('Synthetic Menu Window').click({ modifiers: ['Control'] });
      await remove.click();
      await inTrash.getByText('Synthetic Menu Tree').waitFor();
      await inTrash.getByText('Synthetic Menu Window').waitFor();
      await choose(panel, trash, 'Empty Trash');
      const empty = panel.getByRole('dialog', { name: 'Empty Trash?' });
      await empty.getByRole('button', { name: 'Empty Trash' }).click();
      await inTrash.first().waitFor({ state: 'hidden' });
      await trash.click({ button: 'right' });
      assert.equal(await menu.getByRole('button', { name: 'Empty Trash' }).isDisabled(), true);
      await panel.keyboard.press('Escape');
    });

    await t.test('#128: import Current through Settings, decrypt locally, list under Autosaved and preserve through rotation', async () => {
      const original = await settings.evaluate((phrase) => fixture.foreign(phrase, false, 'current'), foreignPhrase);
      await settings.locator('[data-import-file]').setInputFiles({
        name: 'synthetic-current.arbora', mimeType: 'application/octet-stream', buffer: Buffer.from(original.text),
      });
      const passphrase = settings.getByRole('dialog', { name: 'Enter passphrase' });
      await passphrase.getByLabel('Passphrase', { exact: true }).fill(foreignPhrase);
      await passphrase.getByRole('button', { name: 'Open' }).click();
      await passphrase.waitFor({ state: 'hidden' });
      const result = await settings.evaluate(async (phrase) => {
        const { store, directory, cryptoFiles, state } = fixture;
        const { deviceId } = await store.configuration();
        const copies = (await store.checkFolder()).sessions.filter(({ info }) => info.importedCurrent);
        const [copy] = copies;
        const raw = await (await (await directory.getFileHandle(copy.filename)).getFile()).text();
        const file = cryptoFiles.parseSessionFile(raw);
        const document = await cryptoFiles.decryptSession(file, await cryptoFiles.derivePassphraseKey(phrase, file.header.kdf));
        let unexpectedCurrent = false;
        for await (const name of directory.keys()) unexpectedCurrent ||= /^session_current_.* \(\d+\)/.test(name);
        for (let day = 1; day <= 7; day++) {
          const created = new Date(Date.UTC(2026, 10, day)).toISOString();
          await store.keepAutomatic(state, { fileType: 'auto', created });
        }
        const remaining = (await store.checkFolder()).sessions.filter(({ info }) => info.fileType === 'auto');
        await chrome.runtime.sendMessage({ type: 'session-folder-checked' }).catch(() => {});
        return { copies, deviceId, document, unexpectedCurrent, remaining };
      }, localPhrase);
      assert.equal(result.copies.length, 1);
      const [copy] = result.copies;
      assert.match(copy.filename, new RegExp('^session_auto_saved_.*_' + result.deviceId + '\\.arbora$'));
      assert.equal(result.document.info.deviceId, result.deviceId);
      assert.equal(result.document.info.fileType, 'auto');
      assert.deepEqual(result.document.trees, original.document.trees);
      assert.deepEqual(result.document.closed, original.document.closed);
      assert.deepEqual(result.document.icons, original.document.icons);
      assert.equal(result.unexpectedCurrent, false);
      assert.equal(result.remaining.filter(({ info }) => !info.importedCurrent).length, 5);
      assert.ok(result.remaining.some(({ filename }) => filename === copy.filename));
      await panel.bringToFront();
      await auto.click();
      await panel.locator('[data-group="autosaved"] + div [data-session-file="' + copy.filename + '"]').waitFor();
    });

    await t.test('SM-16 and LT5/LT13 in the test folder: foreign IDs are ignored and a same-ID installation prompts', async () => {
      await settings.evaluate(async (phrase) => {
        const { foreign, write } = fixture;
        for (const clash of [false, true]) {
          const { document, text } = await foreign(phrase, clash);
          await write('synthetic-' + (clash ? 'clash_' : 'foreign_') + document.info.deviceId + '.arbora', text);
        }
        await chrome.runtime.sendMessage({ type: 'session-folder-checked' }).catch(() => {});
      }, foreignPhrase);
      const dialog = panel.getByRole('dialog', { name: 'Session folder device ID clash' });
      await dialog.getByText(/has 1 session files/).waitFor();
      for (const name of ['Import', 'Delete', 'Later']) await dialog.getByRole('button', { name }).waitFor();
      assert.equal(await session('Synthetic Foreign').count(), 0);
      await dialog.getByRole('button', { name: 'Later' }).click();
      await dialog.waitFor({ state: 'hidden' });
    });

    await t.test('PF-03: reopening with 100 indexed sessions reads no file bodies and an external change reads one', async () => {
      const measurements = await settings.evaluate(async (phrase) => {
        const { store, state, directory, write, cryptoFiles } = fixture;
        let filename;
        for (let index = 0; index < 100; index++) {
          filename = await store.saveNamed(state, { name: 'Synthetic Index ' + index });
        }
        const saved = await (await (await directory.getFileHandle(filename)).getFile()).text();
        const file = cryptoFiles.parseSessionFile(saved);
        const credential = await cryptoFiles.derivePassphraseKey(phrase, file.header.kdf);
        const document = await cryptoFiles.decryptSession(file, credential);
        document.info.name += ' External';
        const { openDatabase, runTransaction } = await import('/src/shared/indexed-db.js');
        const database = await openDatabase('arbora-session-files', 1);
        const installation = await runTransaction(database, 'files', 'readonly', (tx) => tx.objectStore('files').get('installation'));
        database.close();
        const edited = await cryptoFiles.encryptSession(document, installation.credential);
        const { openSessionStore } = await import('/src/shared/session-store.js');
        const reopened = await openSessionStore();
        const text = File.prototype.text;
        let reads = 0;
        File.prototype.text = function () { reads++; return text.call(this); };
        try {
          const started = performance.now();
          const original = await reopened.checkFolder({ retry: false });
          const initialMs = performance.now() - started;
          const initialReads = reads;
          await write(filename, edited);
          const refreshed = await reopened.checkFolder({ retry: false });
          return { initialMs, initialReads, changeReads: reads - initialReads, before: original.sessions.length,
            after: refreshed.sessions.length };
        } finally {
          File.prototype.text = text;
          reopened.close();
        }
      }, localPhrase);
      assert.ok(measurements.before >= 100);
      assert.equal(measurements.initialReads, 0);
      assert.equal(measurements.changeReads, 1);
      assert.equal(measurements.after, measurements.before);
      t.diagnostic(`Indexed opening scan of ${measurements.before} listed sessions took ${Math.round(measurements.initialMs)} ms.`);
      await treesButton.click();
      await sessionsButton.click();
      await panel.getByRole('searchbox', { name: 'Search sessions' }).fill('Synthetic Index');
      await panel.getByText('Synthetic Index 99 External', { exact: true }).waitFor();
    });
  });
});
