'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { arboraWorker, browserTest, extension, extensionHost, extensionOrigin, withProfile } = require('./harness.cjs');
const { profileRoot, removeProfile, syncFolderPrefix, syncProfilePrefixes, withDeadline } = require('./browser-cleanup.cjs');
const { encryptionSecrets, scanStorage } = require('./storage-leaks.cjs');
const { expandAll } = require('./expansion.cjs');

const settingsPath = '/src/settings/settings.html#sessions';
const panelPath = '/src/panel/panel.html';
const remoteUrl = 'data:text/html,<title>Synthetic Sync Remote Canary</title>';
const remoteTitle = 'Synthetic Sync Remote Canary';
const privateUrl = 'data:text/html,<title>Synthetic Sync Private Canary</title>';
const initial = 'Synthetic shared folder phrase';
const originalB = 'Synthetic local B phrase';
const changed = 'Synthetic shared phrase changed';
const reset = 'Synthetic shared phrase reset';
const notice = 'Your sync files stay in a folder you control, and a tool like Syncthing copies them between your devices. With a device-to-device tool, no cloud company stores your files. Changing the passphrase needs care: do it on one device while your other devices are on and synced.';
const unreachable = "Arbora can't reach the sync folder. Syncing is paused until it's back.";

async function until(read, matches, description, limit = 8000) {
  const deadline = Date.now() + limit;
  do {
    const value = await read();
    if (matches(value)) return value;
    await new Promise((resolve) => setTimeout(resolve, 75));
  } while (Date.now() < deadline);
  assert.fail(description);
}

async function prepareProfile(profile) {
  // --D-- Chromium headless test only (from web search, unverified in Vivaldi).
  // Grant writes in this disposable profile so a real dropped directory handle
  // is usable without a native permission bubble. No production test hook.
  await fs.mkdir(path.join(profile, 'Default'), { recursive: true });
  await fs.writeFile(path.join(profile, 'Default', 'Preferences'), JSON.stringify({
    profile: { default_content_setting_values: { file_system_write_guard: 1 } },
  }));
  return extension;
}

async function openDevice(context) {
  const origin = await extensionHost(context);
  const localManager = 'chrome://extensions/';
  await context.route('**/*', (route) => extensionOrigin(route.request().url()) === origin ||
    route.request().url().startsWith(localManager) ? route.continue() : route.abort());
  for (const page of context.pages()) {
    if (page.url().startsWith(origin)) await page.close();
  }
  const settings = await context.newPage();
  await settings.goto(origin + settingsPath);
  await settings.getByRole('button', { name: 'Choose folder', exact: true }).waitFor();
  for (const page of context.pages()) {
    if (page !== settings && page.url().startsWith(origin)) await page.close();
  }
  return { context, origin, settings };
}

async function supplyFolder({ context, settings }, directory) {
  await settings.bringToFront();
  await settings.evaluate(() => {
    delete window.dropReady;
    const allowDrop = (event) => event.preventDefault();
    window.addEventListener('dragover', allowDrop);
    window.addEventListener('drop', (event) => {
      event.preventDefault();
      window.removeEventListener('dragover', allowDrop);
      const handle = event.dataTransfer.items[0].getAsFileSystemHandle();
      window.showDirectoryPicker = () => handle;
      window.dropReady = handle.then((directory) => directory.queryPermission({ mode: 'readwrite' }));
    }, { once: true });
  });
  const cdp = await context.newCDPSession(settings);
  try {
    for (const type of ['dragEnter', 'dragOver', 'drop']) {
      await cdp.send('Input.dispatchDragEvent', { type, x: 100, y: 100,
        data: { items: [], files: [directory], dragOperationsMask: 1 } });
    }
    await settings.waitForFunction(() => window.dropReady !== undefined, undefined, { timeout: 5000 });
    assert.equal(await settings.evaluate(() => window.dropReady), 'granted');
  } finally {
    await cdp.detach();
  }
}

async function acceptNotice(settings) {
  await settings.getByRole('button', { name: 'Use a sync folder' }).click();
  const dialog = settings.getByRole('dialog', { name: 'Use a sync folder', exact: true });
  assert.equal(await dialog.locator('p').textContent(), notice);
  assert.deepEqual(await dialog.getByRole('button').allTextContents(), ['OK']);
  await dialog.getByRole('button', { name: 'OK' }).click();
}

const settingsTab = (settings, name) => settings.getByRole('tab', { name, exact: true });

async function setPassphrase(dialog, phrase, action, label = 'New passphrase') {
  await dialog.getByLabel(label, { exact: true }).fill(phrase);
  await dialog.getByLabel('Repeat passphrase', { exact: true }).fill(phrase);
  if (action === 'Set up') await dialog.getByRole('checkbox').check();
  await dialog.getByRole('button', { name: action, exact: true }).click();
  await dialog.waitFor({ state: 'hidden' });
}

function split(text) {
  const [header, body] = text.split('\n');
  return { header: JSON.parse(header), body };
}

const syncStatus = (settings) => settings.evaluate(async () =>
  (await chrome.runtime.sendMessage({ type: 'sync-status' })).value);

async function checkSettingsSync(settings) {
  const reply = await settings.evaluate(() => chrome.runtime.sendMessage({ type: 'sync-recheck' }));
  assert.equal(reply.ok, true, reply.error);
}

async function readPlain(settings, text) {
  return settings.evaluate(async (text) => {
    const { openSessionStore } = await import('/src/shared/session-store.js');
    const { decryptSession, parseSessionFile } = await import('/src/shared/session-crypto.js');
    const store = await openSessionStore();
    try {
      return decryptSession(parseSessionFile(text), (await store.syncContext()).credential);
    } finally {
      store.close();
    }
  }, text);
}

// Synced Tabs › Expand All: opens the section, every device and everything in them, as listed now.
async function expandSynced(panel) {
  const header = panel.locator('[data-synced-tabs] .synced-header');
  await header.waitFor({ timeout: 8000 });
  await header.click({ button: 'right' });
  await panel.locator('.context-menu').first().getByRole('button', { name: 'Expand All', exact: true }).click();
  await panel.waitForFunction(async () =>
    (await chrome.storage.local.get('syncedExpansion')).syncedExpansion?.section === true);
}

async function openPanel({ context, origin }) {
  const panel = await context.newPage();
  await panel.goto(origin + panelPath);
  await panel.locator('#new-tree:enabled').waitFor();
  await panel.evaluate(async () => {
    const port = chrome.runtime.connect({ name: 'tree-panel' });
    let id = 0;
    window.syncPanelRequest = (action) => new Promise((resolve, reject) => {
      const ack = ++id;
      function receive(message) {
        if (message.done !== ack) return;
        port.onMessage.removeListener(receive);
        if (message.error) reject(new Error(message.error));
        else resolve(message.result);
      }
      port.onMessage.addListener(receive);
      port.postMessage({ action, ack });
    });
    await window.syncPanelRequest({ type: 'connect', windowId: (await chrome.windows.getCurrent()).id,
      panelId: crypto.randomUUID() });
  });
  return panel;
}

const panelAction = (panel, type, fields) => panel.evaluate(({ type, fields }) =>
  window.syncPanelRequest({ type, ...fields }), { type, fields });

async function allowUpload(settings, { fireAlarm = false } = {}) {
  // Advance just the persisted deadline. Timing and latest-only behavior are
  // asserted with the fake clock in the unit test. The actual worker alarm performs the upload.
  await settings.evaluate(async (fireAlarm) => {
    const { openSyncStorage } = await import('/src/sync/sync-storage.js');
    const store = await openSyncStorage();
    try {
      const connection = await store.connection();
      await store.saveConnection({ ...connection, lastUpload: 0, ...(fireAlarm && { uploadDue: Date.now() }) });
      if (fireAlarm) await chrome.alarms.create('sync-upload', { when: Date.now() + 100 });
    } finally { store.close(); }
  }, fireAlarm);
}

async function assertNoStorageLeaks(settings, secrets) {
  assert.deepEqual(await settings.evaluate(scanStorage, secrets), [],
    'Extension storage contains plaintext or raw key material');
}

async function inspectEncryptedCache(settings, filename, ciphertext) {
  const result = await settings.evaluate(async ({ filename, ciphertext }) => {
    const { openSyncStorage } = await import('/src/sync/sync-storage.js');
    const { parseSessionFile } = await import('/src/shared/session-crypto.js');
    const storage = await openSyncStorage();
    let entry;
    try {
      entry = (await storage.downloads()).get(filename);
      parseSessionFile(entry.text);
    } finally { storage.close(); }
    return { encryptedCopy: entry.text === ciphertext, fields: Object.keys(entry).sort() };
  }, { filename, ciphertext });
  assert.deepEqual(result, { encryptedCopy: true, fields: ['revision', 'text'] });
}

// #252: this scenario has grown to ~105–112 s, so it gets its own larger deadline. Device B's part can take ~88–89 s, so its runTimeout is 140 s, below device A's 180 s.
browserTest('SYNC-F01–F05, F07–F16: two Chromium installs share one real sync folder', async (t) => {
  const root = await profileRoot();
  const directory = await fs.mkdtemp(path.join(root, syncFolderPrefix));
  const parked = directory + '-parked';
  let nextDirectory;
  const read = (name) => fs.readFile(path.join(directory, name), 'utf8');
  const write = (name, contents) => fs.writeFile(path.join(directory, name), contents, 'utf8');
  const settingsAlarm = (settings) => settings.evaluate(() => chrome.alarms.get('sync-check'));
  let fileA;
  let fileB;
  let initialA;
  let initialBSession;
  let initialKey;
  let initialSecrets;
  let changedSecrets;
  let panelB;
  try {
    await withProfile(async (contextA) => {
      const a = await openDevice(contextA);
      const nameA = 'Synthetic Sync Device A';
      await a.settings.getByLabel('Device name').fill(nameA);
      await a.settings.getByLabel('Device name').press('Tab');
      const id = await a.settings.locator('[data-device-id]').textContent();
      fileA = id + '.arbora';
      fileB = id + '_2.arbora';

      await t.test('SYNC-F16: the real private panel has no sync controls and private tabs are excluded', async () => {
        await verifyPrivatePanel(a);
      });

      await t.test('SYNC-S01, S02 and S04: six tabs, three cards, local folder action and read-only identity', async () => {
        assert.deepEqual(await a.settings.getByRole('tab').allTextContents(),
          ['Appearance', 'Behaviour', 'Search', 'Closed tabs', 'Sessions', 'Sync', 'Debug']); // Session change 5 D: Debug settings tab
        await settingsTab(a.settings, 'Sessions').press('ArrowDown');
        const sync = a.settings.getByRole('tabpanel', { name: 'Sync', exact: true });
        await sync.getByRole('button', { name: 'Use a sync folder' }).waitFor();
        assert.equal(await settingsTab(a.settings, 'Sync').getAttribute('aria-selected'), 'true');
        assert.deepEqual(await sync.locator('.setting h2').allTextContents(), ['Sync location', 'This device', 'Manage sync files']);
        assert.equal(await sync.locator('.setting').first().evaluate((node) =>
          getComputedStyle(node).backgroundColor === getComputedStyle(node.parentElement.previousElementSibling.querySelector('.setting')).backgroundColor), true);
        for (const label of ['Connect Google Drive', 'Connect OneDrive']) {
          const button = sync.getByRole('button', { name: label });
          assert.equal(await button.isDisabled(), true);
          assert.equal(await button.getAttribute('title'), 'Coming soon');
          assert.equal(await button.locator('svg').count(), 1);
        }
        assert.equal(await sync.getByRole('button', { name: 'Use a sync folder' }).isEnabled(), true);
        assert.equal(await sync.getByText("Your tabs are encrypted on this device before they're synced.", { exact: true }).isVisible(), true);
        assert.equal(await sync.getByText('No other devices yet. Connect Arbora on another device to see its tabs here.', { exact: true }).isVisible(), true);
        assert.equal(await sync.locator('[data-sync-name]').textContent(), nameA);
        assert.equal(await sync.locator('[data-sync-id]').textContent(), id);
        assert.equal(await sync.locator('[data-sync-filename-row]').isVisible(), false);
        assert.equal(await sync.getByRole('textbox').count(), 0);
        await sync.getByRole('link', { name: 'Change in Sessions' }).click();
        assert.equal(await settingsTab(a.settings, 'Sessions').getAttribute('aria-selected'), 'true');
        assert.equal(await a.settings.getByLabel('Device name').inputValue(), nameA);
      });

      await t.test('SYNC-F01–F03: exact notice, first key and live format without a session folder', async (t) => {
        await settingsTab(a.settings, 'Sync').click();
        const remote = await a.context.newPage();
        await remote.goto(remoteUrl);
        const closed = await a.context.newPage();
        await closed.goto('data:,synthetic-sync-closed-canary');
        await closed.close();
        await supplyFolder(a, directory);
        await acceptNotice(a.settings);
        await setPassphrase(a.settings.getByRole('dialog', { name: 'Set up passphrase' }), initial, 'Set up', 'Passphrase');
        await a.settings.getByRole('button', { name: 'Stop using this folder' }).waitFor();
        initialKey = JSON.parse(await read('key.arbora-key'));
        assert.deepEqual(Object.keys(initialKey), ['magic', 'format', 'keyId', 'kdf', 'master', 'changed', 'changedBy']);
        assert.deepEqual(Object.keys(initialKey.master), ['alg', 'iv', 'key']);
        assert.equal(initialKey.magic, 'ARBORA-KEY');
        assert.equal(initialKey.format, 1);
        assert.equal(initialKey.changedBy, fileA);
        assert.equal(initialKey.kdf.iterations, 600_000);
        assert.equal(Buffer.from(initialKey.keyId, 'base64').length, 16);
        assert.ok(initialKey.changed.endsWith('Z'));
        initialSecrets = await encryptionSecrets(initial, initialKey);
        await t.test('H5: no secrets in extension storage after setup', () =>
          assertNoStorageLeaks(a.settings, initialSecrets));
        initialA = await read(fileA);
        assert.equal(split(initialA).header.wrap.keyId, initialKey.keyId);
        const document = await readPlain(a.settings, initialA);
        assert.equal(document.info.fileType, 'current');
        assert.equal(document.info.scope, 'full');
        assert.equal(document.info.platform, 'windows');
        assert.equal(document.info.name, '');
        assert.equal(Object.hasOwn(document, 'closed'), false);
        assert.ok(JSON.stringify(document).includes(remoteTitle));
        assert.ok(!JSON.stringify(document).includes('Synthetic Sync Private Canary'));
        assert.ok(!JSON.stringify(document).includes('synthetic-sync-closed-canary'));
        assert.equal(await a.settings.locator('[data-folder]').textContent(), 'No folder chosen');
        assert.equal(await settingsAlarm(a.settings), undefined);
        const emptyDevicesPanel = await openPanel(a);
        await assert.equal(await emptyDevicesPanel.locator('[data-synced-tabs]').count(), 0);
        await emptyDevicesPanel.close();
      });
      if (!initialA) return;

      await t.test('SYNC-S03 and S08: connected status, Sessions encryption actions and backup exclusion', async () => {
        const sync = a.settings.getByRole('tabpanel', { name: 'Sync', exact: true });
        assert.equal(await sync.locator('[data-sync-location]').textContent(), path.basename(directory));
        await until(() => sync.locator('[data-sync-status]').textContent(),
          (value) => /^Last upload: today \d\d:\d\d · Last check: today \d\d:\d\d$/.test(value),
          'Sync upload and check timestamps did not appear');
        assert.equal(await sync.getByRole('button', { name: 'Stop using this folder' }).isVisible(), true);
        assert.equal(await sync.getByRole('button', { name: 'Use a sync folder' }).isVisible(), false);
        await sync.getByRole('link', { name: 'Change in Sessions' }).click();
        const sessions = a.settings.getByRole('tabpanel', { name: 'Sessions', exact: true });
        assert.equal(await sessions.getByRole('button', { name: 'Change passphrase' }).isVisible(), true);
        const resetButton = sessions.getByRole('button', { name: 'Reset encryption' });
        assert.equal(await resetButton.evaluate((node) => getComputedStyle(node).backgroundColor), 'rgb(198, 40, 40)');
        const downloaded = a.settings.waitForEvent('download', { timeout: 5000 });
        await sessions.getByRole('button', { name: 'Download settings backup' }).click();
        const download = await downloaded;
        try {
          assert.equal(download.suggestedFilename(), 'arbora-settings.json');
          const text = await fs.readFile(await download.path(), 'utf8');
          const backup = JSON.parse(text);
          assert.equal(backup.settings.deviceName, nameA);
          assert.ok(Object.hasOwn(backup.settings, 'views'));
          assert.ok(Object.keys(backup.settings).every((key) => !/sync|location|permission|sign.?in/i.test(key)));
          assert.ok(!text.includes(path.basename(directory)));
        } finally {
          await download.delete();
        }
      });

      await withProfile(async (contextB, browser) => {
        const b = await openDevice(contextB);
        await allowIncognito(b);
        await b.settings.evaluate(async ({ id, originalB }) => {
          const { openSessionStore } = await import('/src/shared/session-store.js');
          const { openDatabase, runTransaction } = await import('/src/shared/indexed-db.js');
          const { createLiveState } = await import('/src/shared/live-model.js');
          const db = await openDatabase('arbora-session-files', 1);
          try {
            await navigator.locks.request('arbora-session-files', async () => {
              const install = await runTransaction(db, 'files', 'readonly', (tx) => tx.objectStore('files').get('installation'));
              install.device.deviceId = id;
              install.device.deviceName = 'Synthetic Sync Device B';
              await runTransaction(db, 'files', 'readwrite', (tx) => tx.objectStore('files').put(install, 'installation'));
            });
          } finally { db.close(); }
          const sessionFolder = await (await navigator.storage.getDirectory()).getDirectoryHandle('synthetic-sessions', { create: true });
          const child = await sessionFolder.getDirectoryHandle('synthetic-child', { create: true });
          const store = await openSessionStore();
          await store.setup(sessionFolder, { passphrase: originalB, repeat: originalB, acknowledged: true });
          const filename = await store.saveNamed(createLiveState(), { name: 'Synthetic B Local Session' });
          store.close();
          window.testSessionFolder = sessionFolder;
          window.testChildFolder = child;
          window.readLocalSession = async () => (await (await sessionFolder.getFileHandle(filename)).getFile()).text();
        }, { id, originalB });
        initialBSession = await b.settings.evaluate(() => window.readLocalSession());
        const bSecrets = await encryptionSecrets(originalB, split(initialBSession).header);
        await t.test('SYNC-F01, F04, F05: overlap refusal, passphrase join, header-only adoption and an ID clash', async () => {
          await settingsTab(b.settings, 'Sync').click();
          for (const key of ['testSessionFolder', 'testChildFolder']) {
            await b.settings.evaluate((key) => { window.showDirectoryPicker = async () => window[key]; }, key);
            await b.settings.getByRole('button', { name: 'Use a sync folder' }).click();
            await b.settings.getByText('Choose a folder other than your session folder.', { exact: true }).waitFor();
          }
          await supplyFolder(b, directory);
          await acceptNotice(b.settings);
          const join = b.settings.getByRole('dialog', { name: 'Enter your Arbora passphrase' });
          await join.getByText('Enter the passphrase you use on your other devices.', { exact: true }).waitFor();
          await join.getByLabel('Passphrase', { exact: true }).fill(originalB);
          await join.getByRole('button', { name: 'Open' }).click();
          await join.getByText('Wrong passphrase. Try again.', { exact: true }).waitFor();
          assert.equal(await join.getByLabel('Passphrase', { exact: true }).inputValue(), '');
          await join.getByLabel('Passphrase', { exact: true }).fill(initial);
          await join.getByRole('button', { name: 'Open' }).click();
          await join.waitFor({ state: 'hidden' });
          const filename = b.settings.locator('[data-sync-filename]');
          await filename.waitFor();
          assert.equal(await filename.textContent(), fileB, 'SYNC-S04: the sync filename shows the clash suffix');
          await b.settings.getByRole('button', { name: 'Remove ' + nameA, exact: true }).waitFor();
          const { devices } = await syncStatus(b.settings);
          assert.equal(devices.length, 1);
          assert.equal(devices[0].platform, 'windows');
          assert.equal(Object.hasOwn(devices[0], 'document'), false);
          const bSync = await readPlain(b.settings, await read(fileB));
          const aSync = await readPlain(b.settings, await read(fileA));
          assert.equal(bSync.info.deviceId, id);
          assert.notEqual(bSync.info.installKey, aSync.info.installKey);
          assert.equal(await b.settings.locator('[data-device-id]').textContent(), id);
          const bLocal = split(await b.settings.evaluate(() => window.readLocalSession()));
          assert.equal(bLocal.header.wrap.keyId, initialKey.keyId);
          assert.equal(bLocal.body, split(initialBSession).body);
          assert.deepEqual(bLocal.header.body, split(initialBSession).header.body);
        });

        await t.test('SYNC-T01–T11 / SYNC-F07, F08, F14: Synced Tabs, panel deadlines, encrypted cache and folder recovery', async (t) => {
          assert.equal(await settingsAlarm(b.settings), undefined);
          panelB = await openPanel(b);
          // #331: Synced Tabs and its devices start collapsed, and a collapsed section keeps the five-minute check.
          await expandSynced(panelB);
          await until(() => settingsAlarm(b.settings), (alarm) => alarm?.periodInMinutes === 1,
            'Visible Synced Tabs did not switch to the one-minute check');
          await panelB.locator('[data-synced-tabs]').waitFor({ timeout: 8000 });
          const otherId = (offset) => ((parseInt(id, 16) + offset) % 65536).toString(16).padStart(4, '0');
          const duplicateFile = otherId(7) + '.arbora';
          const duplicateText = await b.settings.evaluate(async ({ text, modified }) => {
            const { openSessionStore } = await import('/src/shared/session-store.js');
            const { decryptSession, encryptSession, parseSessionFile } = await import('/src/shared/session-crypto.js');
            const store = await openSessionStore();
            try {
              const credential = (await store.syncContext()).credential;
              const document = await decryptSession(parseSessionFile(text), credential);
              document.info.modified = modified;
              document.info.deviceId = '0007';
              document.info.installKey = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(16))));
              const customTab = { id: crypto.randomUUID(), kind: 'tab', excluded: false,
                url: 'data:,synthetic-custom-tab', title: 'Synthetic page title', customName: 'Synthetic custom tab name' };
              const folder = { id: crypto.randomUUID(), kind: 'folder', excluded: false,
                name: 'Synthetic Test Folder', expanded: true, children: [customTab] };
              const customTree = { id: crypto.randomUUID(), kind: 'tree', excluded: false,
                name: 'Synthetic Icon Tree', expanded: true, isDefault: false,
                iconId: 'synthetic-sync-tree', color: '#336699', children: [folder] };
              const defaultTree = { id: crypto.randomUUID(), kind: 'tree', excluded: false,
                name: 'Default', expanded: true, isDefault: true, iconId: null, color: null, children: [] };
              document.icons['synthetic-sync-tree'] = { emoji: '🌲' };
              document.trees.windows.push({ id: crypto.randomUUID(), order: 1, expanded: true,
                active: customTab.id, excluded: false, trees: [defaultTree, customTree] });
              document.info.summary = { tabs: document.info.summary.tabs + 1,
                trees: document.info.summary.trees + 2, windows: document.info.summary.windows + 1 };
              return encryptSession(document, credential);
            } finally { store.close(); }
          }, { text: await read(fileA), modified: new Date(Date.now() + 60_000).toISOString() });
          await write(duplicateFile, duplicateText);
          await panelAction(panelB, 'sync-refresh');
          await panelB.locator('[data-synced-tabs] .synced-header').click({ button: 'right' });
          await panelB.locator('.context-menu').first().getByRole('button', { name: 'Refresh', exact: true }).click();
          const sameNameRows = panelB.locator('[data-synced-tabs] .synced-device-name').filter({ hasText: nameA });
          await sameNameRows.nth(1).waitFor();
          await panelB.locator('[data-synced-tabs] .synced-filename').first().waitFor();
          assert.equal(await sameNameRows.count(), 2);
          assert.deepEqual(await panelB.locator('[data-synced-tabs] .synced-device').evaluateAll((cards) =>
            cards.map((card) => card.querySelector('.synced-filename')?.textContent)),
          [`(${duplicateFile.slice(0, -7)})`, `(${fileA.slice(0, -7)})`]);
          const richerDevice = panelB.locator('[data-synced-tabs] .synced-device').first();
          assert.equal(await richerDevice.locator('.synced-window-header').count(), 2);
          const customTree = richerDevice.locator('.row-tree').filter({ hasText: 'Synthetic Icon Tree' });
          assert.equal(await customTree.locator('.row-emoji').textContent(), '🌲');
          assert.equal(await customTree.locator('.count-pill').textContent(), '1');
          assert.equal(await customTree.locator('.row-title').evaluate((node) => node.style.getPropertyValue('--tree-color')), '#336699');
          assert.equal(await richerDevice.locator('.row-folder .row-title').filter({ hasText: 'Synthetic Test Folder' }).count(), 1);
          assert.equal(await richerDevice.locator('.row-tab .row-title').filter({ hasText: 'Synthetic custom tab name' }).count(), 1);
          const defaultPageIcon = await panelB.locator('[data-synced-tabs] .row-tab img').first().getAttribute('src');
          assert.equal(new URL(defaultPageIcon).searchParams.has('icon'), false);
          const fileColourLocator = panelB.locator('[data-synced-tabs] .synced-filename').first();
          const fileColour = await until(() => fileColourLocator.evaluate((node) => ({ connected: node.isConnected,
            actual: getComputedStyle(node).color,
            secondary: getComputedStyle(document.querySelector('[data-synced-tabs] .synced-status')).color,
          })), (value) => value.connected && value.actual === value.secondary, 'The device file name is not using secondary text colour');
          assert.equal(fileColour.actual, fileColour.secondary);
          const deviceCounts = (await panelB.locator('[data-synced-tabs] .synced-device-header .count-pill').allTextContents()).map(Number);
          assert.equal(deviceCounts.length, 2);
          assert.ok(deviceCounts.every((count) => count > 0));
          assert.equal(Number(await panelB.locator('[data-synced-tabs] .synced-header .count-pill').textContent()),
            deviceCounts.reduce((sum, count) => sum + count, 0));
          await fs.rm(path.join(directory, duplicateFile));
          await panelAction(panelB, 'sync-refresh');
          await panelB.locator('[data-synced-tabs] .synced-header').click({ button: 'right' });
          await panelB.locator('.context-menu').first().getByRole('button', { name: 'Refresh', exact: true }).click();
          await panelB.getByText('Synthetic Sync Device A', { exact: false }).waitFor();
          const sectionOrder = await panelB.locator('#trees > .panel-section').evaluateAll((sections) =>
            sections.map((section) => section.dataset.syncedTabs !== undefined ? 'Synced Tabs' :
              section.textContent.includes('Hibernated') ? 'Hibernated' : section.textContent.includes('Closed') ? 'Closed' : 'other'));
          assert.ok(sectionOrder.indexOf('Hibernated') < sectionOrder.indexOf('Synced Tabs'));
          assert.ok(sectionOrder.indexOf('Synced Tabs') < sectionOrder.indexOf('Closed'));
          assert.equal(await panelB.locator('[data-synced-tabs] .synced-header [data-icon="cloud"]').count(), 1);
          await panelB.locator('[data-synced-tabs] .synced-device-header .synced-status').filter({ hasText: 'updated' }).waitFor();
          assert.equal(await panelB.locator('[data-synced-tabs] .row-close').count(), 0);
          assert.equal(await panelB.locator('[data-synced-tabs] [draggable="true"]').count(), 0);
          assert.equal(await panelB.locator('[data-synced-tabs] .active-dot, [data-synced-tabs] .row-hibernated, [data-synced-tabs] .row-unread').count(), 0);
          await expandAll(panelB); // #331: the local window and Trees start collapsed
          const localTab = panelB.locator('.cards .row-tab').first();
          const remoteTab = panelB.locator('[data-synced-tabs] .row-tab').filter({ hasText: remoteTitle }).first();
          await localTab.click({ modifiers: ['Control'] });
          await remoteTab.click({ modifiers: ['Control'] });
          assert.ok(await localTab.evaluate((row) => row.classList.contains('row-selected')));
          assert.ok(!(await remoteTab.evaluate((row) => row.classList.contains('row-selected'))));
          await remoteTab.click();
          assert.ok(await remoteTab.evaluate((row) => row.classList.contains('row-selected')));
          await panelB.locator('[data-synced-tabs] .synced-device-toggle').first().click({ button: 'right' });
          const deviceMenu = panelB.locator('.context-menu').first();
          assert.deepEqual((await deviceMenu.locator('button').allTextContents()).map((text) => text.trim()).filter(Boolean),
            ['Open All in New Window', 'Restore…', 'Save as Session', 'Expand All Folders', 'Collapse All Folders']);
          await panelB.keyboard.press('Escape');
          await panelB.locator('[data-synced-tabs] .synced-header').click({ button: 'right' });
          await panelB.locator('.context-menu').first().getByRole('button', { name: 'Views', exact: true }).hover();
          const visibilityMenu = panelB.locator('.context-menu.submenu').last();
          await visibilityMenu.getByRole('menuitemcheckbox', { name: 'Other Windows', exact: true }).click();
          await panelB.locator('[data-synced-tabs]').waitFor({ state: 'visible' });
          await panelB.keyboard.press('Escape');
          assert.equal(await panelB.locator('[data-tab-view] .row-tab').filter({ hasText: remoteTitle }).count(), 0);
          await panelB.getByRole('button', { name: 'Search options' }).click();
          const searchMenu = panelB.getByRole('menu');
          assert.equal(await searchMenu.getByRole('menuitemcheckbox', { name: 'Synced tabs', exact: true }).isChecked(), true);
          await panelB.keyboard.press('Escape');
          await panelB.locator('[data-synced-tabs] .synced-header').click({ button: 'right' });
          const syncedMenu = panelB.locator('.context-menu').first();
          assert.deepEqual((await syncedMenu.locator('button').allTextContents()).map((text) => text.trim()).filter(Boolean),
            ['Refresh', 'Expand All', 'Collapse All', 'Views']);
          await syncedMenu.getByRole('button', { name: 'Refresh', exact: true }).waitFor();
          await syncedMenu.getByRole('button', { name: 'Views', exact: true }).hover();
          const viewsMenu = panelB.locator('.context-menu.submenu').last();
          const syncedViewCheckbox = viewsMenu.getByRole('menuitemcheckbox', { name: 'Synced Tabs', exact: true });
          await syncedViewCheckbox.waitFor();
          await syncedViewCheckbox.click();
          await panelB.locator('[data-synced-tabs]').waitFor({ state: 'detached' });
          const closedHeader = panelB.locator('#trees .section-header').filter({ hasText: 'Closed' });
          await closedHeader.click({ button: 'right' });
          const closedMenu = panelB.locator('.context-menu').first();
          await closedMenu.getByRole('button', { name: 'Views', exact: true }).hover();
          const closedViews = panelB.locator('.context-menu.submenu').last();
          await closedViews.getByRole('menuitemcheckbox', { name: 'Synced Tabs', exact: true }).click();
          await panelB.locator('[data-synced-tabs]').waitFor();
          await panelB.keyboard.press('Escape');
          await panelB.evaluate(() => chrome.storage.local.set({ searchMode: 'filter' }));
          await panelB.locator('#search').fill(remoteTitle);
          await panelB.locator('[data-synced-tabs] .row-tab').filter({ hasText: remoteTitle }).waitFor();
          await until(() => panelB.locator('[data-synced-tabs] .row-tab').count(), (count) => count === 1,
            'Filter search did not restrict Synced Tabs to matching rows');
          await panelB.locator('#search').fill('');
          await panelB.evaluate(() => chrome.storage.local.set({ searchMode: 'list' }));
          await panelB.locator('#search').fill(remoteTitle);
          await panelB.locator('.search-list .row-path').filter({ hasText: 'Synced › Synthetic Sync Device A' }).waitFor();
          await panelB.locator('#search').fill('');
          await panelB.evaluate(() => chrome.storage.local.set({ searchMode: 'filter' }));
          await panelB.evaluate(async () => chrome.storage.local.set({ appearance: { theme: 'dark' } }));
          await panelB.waitForFunction(() => document.documentElement.dataset.theme === 'dark');
          assert.equal(await panelB.locator('[data-synced-tabs] .synced-header svg path').getAttribute('stroke'), 'currentColor');
          await panelB.evaluate(async () => chrome.storage.local.remove('appearance'));
          await panelB.locator('[data-synced-tabs] .synced-header').click();
          await until(() => settingsAlarm(b.settings), (alarm) => alarm?.periodInMinutes === 5,
            'Collapsed Synced Tabs did not switch to the five-minute check');
          await panelB.locator('[data-synced-tabs] .synced-header').click();
          await until(() => settingsAlarm(b.settings), (alarm) => alarm?.periodInMinutes === 1,
            'Expanded Synced Tabs did not switch back to the one-minute check');
          const firstDeviceToggle = panelB.locator('[data-synced-tabs] .synced-device-toggle').first();
          await firstDeviceToggle.click();
          assert.equal(await firstDeviceToggle.getAttribute('aria-expanded'), 'false');
          await panelB.close();
          panelB = await openPanel(b);
          const reopenedDeviceToggle = panelB.locator('[data-synced-tabs] .synced-device-toggle').first();
          await reopenedDeviceToggle.waitFor();
          assert.equal(await reopenedDeviceToggle.getAttribute('aria-expanded'), 'false');
          await reopenedDeviceToggle.click();
          let view = await panelAction(panelB, 'sync-devices');
          assert.deepEqual(view.devices.map(({ filename }) => filename), [fileA]);
          assert.ok(JSON.stringify(view.devices[0].document).includes(remoteTitle));
          await inspectEncryptedCache(b.settings, fileA, await read(fileA));
          await assertNoStorageLeaks(b.settings, [
            { kind: 'decrypted remote URL', text: remoteUrl },
            { kind: 'decrypted remote title', text: remoteTitle },
          ]);
          const identicalLocalTab = await b.context.newPage();
          await identicalLocalTab.goto(remoteUrl);
          await panelB.locator('.cards .row-tab').filter({ hasText: remoteTitle }).waitFor();
          const secondIdenticalLocalTab = await b.context.newPage();
          await secondIdenticalLocalTab.goto(remoteUrl);
          // The Views rebuild after the second tab loads; wait for that before checking any View.
          await until(() => panelB.locator('[data-tab-view="duplicate"] .row-tab').count(), (count) => count === 2,
            'Duplicate counted the synced tab alongside the two identical local tabs');
          for (const viewName of ['unread', 'duplicate', 'inactive', 'hibernated']) {
            const viewRows = panelB.locator(`[data-tab-view="${viewName}"]`);
            assert.equal(await viewRows.locator('[data-synced-item]').count(), 0, `${viewName} contains a synced item`);
            if (viewName === 'duplicate') {
              assert.equal(await viewRows.locator('.row-tab').count(), 2,
                'Duplicate counted the synced tab alongside the two identical local tabs');
            } else assert.equal(await viewRows.locator('.row-tab').filter({ hasText: remoteTitle }).count(), 0,
              `${viewName} counted a synced tab with the same URL as a local tab`);
          }
          const previousUpload = await read(fileB);
          await fs.rename(directory, parked);
          try {
            await panelAction(panelB, 'sync-refresh');
            view = await panelAction(panelB, 'sync-devices');
            assert.equal(view.unavailable, true);
            assert.ok(JSON.stringify(view.devices[0].document).includes(remoteTitle));
            assert.equal(view.devices[0].offline, undefined);
            await panelB.getByText(unreachable, { exact: true }).waitFor();
            assert.equal(await panelB.getByRole('link', { name: 'Fix', exact: true }).count(), 1);
            await allowUpload(b.settings);
            const pending = await contextB.newPage();
            await pending.goto('data:text/html,<title>Synthetic Sync Pending</title>');
            await panelB.locator('#trees .row-tab').filter({ hasText: 'Synthetic Sync Pending' }).waitFor();
            await until(() => b.settings.evaluate(async () => {
              const { openSyncStorage } = await import('/src/sync/sync-storage.js');
              const store = await openSyncStorage();
              try { return Boolean((await store.connection()).failure); } finally { store.close(); }
            }), Boolean, 'The attempted upload did not record its retry', 18_000);
          } finally {
            await fs.rename(parked, directory);
          }
          await panelAction(panelB, 'sync-refresh');
          await panelB.getByText(unreachable, { exact: true }).waitFor({ state: 'hidden' });
          const uploaded = await until(() => read(fileB), (text) => text !== previousUpload, 'Upload did not resume on folder recovery');
          assert.ok(JSON.stringify(await readPlain(b.settings, uploaded)).includes('Synthetic Sync Pending'));
          await t.test('H5: no secrets in extension storage after an upload', async () => {
            await until(() => syncStatus(b.settings), (status) => status.lastUpload > 0,
              'The recovered upload did not record its completion');
            await assertNoStorageLeaks(b.settings, [...initialSecrets, ...bSecrets]);
          });
          await panelB.bringToFront();
        });

        await t.test('SYNC-F09, F10: changes follow once, and a key-file conflict copy is ignored and kept', async (t) => {
          await settingsTab(a.settings, 'Sessions').click();
          await a.settings.getByRole('button', { name: 'Set a new passphrase' }).click();
          await setPassphrase(a.settings.getByRole('dialog', { name: 'Change passphrase' }), changed, 'Change passphrase');
          const key = JSON.parse(await read('key.arbora-key'));
          assert.equal(key.keyId, initialKey.keyId);
          assert.notDeepEqual(key.master, initialKey.master);
          changedSecrets = await encryptionSecrets(changed, key);
          await t.test('H5: no secrets in extension storage after Change passphrase', () =>
            assertNoStorageLeaks(a.settings, [...initialSecrets, ...changedSecrets]));
          const before = split(await b.settings.evaluate(() => window.readLocalSession()));
          await panelAction(panelB, 'sync-refresh');
          const message = panelB.getByText(`Your Arbora passphrase was changed on ${nameA} at`, { exact: false });
          await message.waitFor();
          const followed = split(await b.settings.evaluate(() => window.readLocalSession()));
          assert.equal(followed.body, before.body);
          assert.deepEqual(followed.header.wrap, before.header.wrap);
          assert.deepEqual(followed.header.body, before.header.body);
          assert.equal(followed.header.master.key, key.master.key);
          assert.equal(await panelAction(panelB, 'sync-status', { takeNotice: true }).then((state) => state.notice), undefined);

          const panelA = await openPanel(a);
          try {
            await panelA.bringToFront();
            await panelAction(panelA, 'sync-refresh');
            const conflict = 'key.sync-conflict-20261201-TEST.arbora-key';
            const winner = await b.settings.evaluate(async ({ fileB, timestamp }) => {
              const { openSessionStore } = await import('/src/shared/session-store.js');
              const { newPassphraseKey, relockMaster } = await import('/src/shared/session-crypto.js');
              const { keyFile } = await import('/src/sync/sync-files.js');
              const sessions = await openSessionStore();
              try {
                const passphrase = 'Synthetic concurrent B passphrase';
                const freshLock = await newPassphraseKey(passphrase, passphrase);
                return keyFile(await relockMaster((await sessions.syncContext()).credential, freshLock), fileB, timestamp);
              } finally { sessions.close(); }
            }, { fileB, timestamp: new Date(Date.parse(key.changed) + 1000).toISOString() });
            // YL7/YK6 (SF2): a key-file conflict copy is ignored and never deleted.
            const canonical = await read('key.arbora-key');
            const copy = JSON.stringify(winner);
            await write(conflict, copy);
            await panelAction(panelA, 'sync-refresh');
            await panelAction(panelB, 'sync-refresh');
            assert.equal(await read('key.arbora-key'), canonical, 'key.arbora-key is still used as it is');
            assert.equal(await read(conflict), copy, 'the conflict copy is not deleted');
            assert.notEqual(split(await b.settings.evaluate(() => window.readLocalSession())).header.master.key, winner.master.key);
            assert.equal(await panelAction(panelA, 'sync-status').then((state) => state.notice), undefined);
            await fs.rm(path.join(directory, conflict));
          } finally { await panelA.close(); }
        });

        await t.test('SYNC-F19: a damaged canonical key uses the existing Fix bar and a repaired key updates headers', async () => {
          const keyName = 'key.arbora-key';
          // Prepare A's next lock before publishing so B first sees the damaged file.
          const key = await a.settings.evaluate(async (filename) => {
            const { openSessionStore } = await import('/src/shared/session-store.js');
            const { newPassphraseKey, relockMaster } = await import('/src/shared/session-crypto.js');
            const { keyFile } = await import('/src/sync/sync-files.js');
            const sessions = await openSessionStore();
            try {
              const phrase = 'Synthetic repaired shared phrase';
              const lock = await relockMaster((await sessions.syncContext()).credential, await newPassphraseKey(phrase, phrase));
              return keyFile(lock, filename, '2026-01-01T00:00:00.000Z');
            } finally { sessions.close(); }
          }, fileA);
          const local = () => b.settings.evaluate(() => window.readLocalSession());
          const before = await local();
          assert.equal(split(before).header.master.keyId, key.keyId);
          const damaged = JSON.stringify({ ...key, kdf: { ...key.kdf, iterations: 10_000_001 } });
          await write(keyName, damaged);
          await panelAction(panelB, 'sync-refresh');
          const warning = panelB.getByText('Possible sync conflict in your sync folder. Please check it.', { exact: true });
          assert.equal(await warning.isVisible(), false);
          assert.equal(await local(), before);
          // Advance the persisted timer only. The unit test drives the clock and checks the boundary.
          await b.settings.evaluate(async () => {
            const { openSyncStorage } = await import('/src/sync/sync-storage.js');
            const store = await openSyncStorage();
            try {
              const connection = await store.connection();
              connection.damagedKey.since -= 5 * 60_000;
              await store.saveConnection(connection);
            } finally { store.close(); }
          });
          await panelAction(panelB, 'sync-refresh');
          await warning.waitFor();
          const fix = warning.locator('..').getByRole('link', { name: 'Fix', exact: true });
          assert.equal(await fix.getAttribute('href'), b.origin + '/src/settings/settings.html#sync-folder');
          assert.equal(await read(keyName), damaged);
          assert.equal(await local(), before);

          await panelB.bringToFront();
          const changedAt = await panelB.evaluate((time) => new Date(time).toLocaleString(), key.changed);
          await write(keyName, JSON.stringify(key));
          await panelAction(panelB, 'sync-refresh');
          await warning.waitFor({ state: 'hidden' });
          await panelB.getByText(`Your Arbora passphrase was changed on ${nameA} at ${changedAt}. Use the new passphrase from now on.`,
            { exact: true }).waitFor();
          const followed = split(await local());
          const original = split(before);
          assert.deepEqual(followed.header, { ...original.header, kdf: key.kdf, master: { ...key.master, keyId: key.keyId } });
          assert.equal(followed.body, original.body);
        });

        await t.test('SYNC-F11: Reset blocks the other install until it enters the new passphrase', async (t) => {
          await a.settings.getByRole('button', { name: 'Reset encryption' }).click();
          const confirm = a.settings.getByRole('dialog', { name: 'Reset encryption?' });
          await confirm.getByRole('button', { name: 'Reset encryption' }).click();
          await setPassphrase(a.settings.getByRole('dialog', { name: 'Reset encryption', exact: true }), reset, 'Reset encryption');
          const key = JSON.parse(await read('key.arbora-key'));
          assert.notEqual(key.keyId, initialKey.keyId);
          const resetSecrets = await encryptionSecrets(reset, key);
          await t.test('H5: no secrets in extension storage after Reset encryption', () =>
            assertNoStorageLeaks(a.settings, [...initialSecrets, ...changedSecrets, ...resetSecrets]));
          const lockedFile = ((parseInt(id, 16) + 6) % 65536).toString(16).padStart(4, '0') + '.arbora';
          const lockedParts = split(await read(fileA));
          lockedParts.header.master.keyId = key.keyId;
          lockedParts.header.wrap.keyId = key.keyId;
          await panelAction(panelB, 'sync-refresh');
          await b.settings.evaluate(async ({ filename, text }) => {
            const { openSyncStorage } = await import('/src/sync/sync-storage.js');
            const store = await openSyncStorage();
            try {
              const downloads = await store.downloads();
              downloads.set(filename, { revision: 'synthetic-lock', text });
              await store.saveDownloads(downloads);
            } finally { store.close(); }
          }, { filename: lockedFile, text: JSON.stringify(lockedParts.header) + '\n' + lockedParts.body });
          await panelB.getByText(`Encryption was reset on ${nameA}. Enter the new passphrase to keep syncing.`, { exact: true }).waitFor();
          await panelB.locator('[data-synced-tabs] .synced-header').click({ button: 'right' });
          await panelB.locator('.context-menu').first().getByRole('button', { name: 'Refresh', exact: true }).click();
          const resetDevices = await panelAction(panelB, 'sync-devices');
          const passphraseDevice = panelB.locator('[data-synced-tabs] .synced-device').filter({ hasText: lockedFile.slice(0, -7) });
          await passphraseDevice.locator('[data-icon="lock"]').waitFor();
          assert.equal(await passphraseDevice.locator('[data-icon="lock"]').count(), 1, JSON.stringify(resetDevices.devices));
          assert.equal(await passphraseDevice.locator('.triangle').count(), 0);
          assert.equal(await passphraseDevice.locator('.row').count(), 0);
          const passphraseLink = passphraseDevice.getByRole('link', { name: 'Enter passphrase', exact: true });
          assert.equal(await passphraseLink.textContent(), 'Enter passphrase');
          const linkColour = await until(() => passphraseLink.evaluate((node) => ({ connected: node.isConnected,
            actual: getComputedStyle(node).color })), (value) => value.connected && value.actual === 'rgb(0, 55, 255)',
          'The passphrase link is not using the accent colour');
          assert.equal(linkColour.actual, 'rgb(0, 55, 255)');
          const unlockPagePromise = b.context.waitForEvent('page');
          await passphraseLink.click();
          const unlockPage = await unlockPagePromise;
          const unlock = unlockPage.getByRole('dialog', { name: 'Enter your Arbora passphrase' });
          await unlock.waitFor();
          assert.equal(await b.settings.evaluate(() => chrome.alarms.get('sync-upload')), undefined);
          const before = await read(fileB);
          await allowUpload(b.settings, { fireAlarm: true });
          assert.equal(await read(fileB), before);
          await unlock.getByLabel('Passphrase', { exact: true }).fill(reset);
          await unlock.getByRole('button', { name: 'Open' }).click();
          await unlock.waitFor({ state: 'hidden' });
          await b.settings.evaluate(async (filename) => {
            const { openSyncStorage } = await import('/src/sync/sync-storage.js');
            const store = await openSyncStorage();
            try { const downloads = await store.downloads(); downloads.delete(filename); await store.saveDownloads(downloads); }
            finally { store.close(); }
          }, lockedFile);
          await allowUpload(a.settings, { fireAlarm: true });
          await until(() => read(fileA), (text) => split(text).header.wrap.keyId === key.keyId, 'Device A did not upload with its reset key');
          await until(() => read(fileB), (text) => split(text).header.wrap.keyId === key.keyId, 'Device B did not upload with the reset key');
          const session = split(await b.settings.evaluate(() => window.readLocalSession()));
          assert.equal(session.header.wrap.keyId, key.keyId);
          assert.equal(session.body, split(initialBSession).body);
        });

        await t.test('SYNC-F12, F13, F15: partial and temporary files, own conflicts and incompatible device states', async () => {
          let cleanupFiles = [];
          try {
          const text = await read(fileA);
          const { header, body } = split(text);
          const otherId = (offset) => ((parseInt(id, 16) + offset) % 65536).toString(16).padStart(4, '0');
          const partial = otherId(1) + '.arbora';
          const newer = otherId(2) + '.arbora';
          const rounds = otherId(3) + '.arbora';
          const tmp = `.syncthing.${otherId(4)}.arbora.tmp`;
          const conflict = fileA.replace('.arbora', '.sync-conflict-20261201-TEST.arbora');
          const foreignConflict = fileB.replace('.arbora', '.sync-conflict-20261201-TEST.arbora');
          cleanupFiles = [partial, newer, rounds, tmp, conflict, foreignConflict];
          await write(partial, text.slice(0, 25));
          await write(newer, JSON.stringify({ ...header, format: 2 }) + '\n' + body);
          await write(rounds, JSON.stringify({ ...header, kdf: { ...header.kdf, iterations: 99_999 } }) + '\n' + body);
          await write(tmp, text);
          await write(conflict, text);
          await write(foreignConflict, await read(fileB));
          await panelAction(panelB, 'sync-refresh');
          const view = await panelAction(panelB, 'sync-devices');
          assert.deepEqual(new Set(view.devices.map(({ filename }) => filename)), new Set([fileA, newer, rounds]));
          await panelB.locator('[data-synced-tabs] .synced-header').click({ button: 'right' });
          await panelB.locator('.context-menu').first().getByRole('button', { name: 'Refresh', exact: true }).click();
          assert.deepEqual(new Set(view.devices.map(({ filename }) => filename)), new Set([fileA, newer, rounds]));
          assert.deepEqual(view.devices.find(({ filename }) => filename === newer), {
            filename: newer, reason: 'This session was saved by a newer version of Arbora.',
          });
          assert.deepEqual(view.devices.find(({ filename }) => filename === rounds), {
            filename: rounds, reason: "This session file uses encryption settings Arbora can't open.",
          });
          await write(partial, text);
          await panelAction(panelB, 'sync-refresh');
          await panelB.locator('[data-synced-tabs] .synced-header').click({ button: 'right' });
          await panelB.locator('.context-menu').first().getByRole('button', { name: 'Refresh', exact: true }).click();
          const recovered = (await panelAction(panelB, 'sync-devices')).devices.find(({ filename }) => filename === partial);
          assert.equal(recovered.name, nameA);
          assert.ok(recovered.disambiguator);
          await panelB.locator('[data-synced-tabs] .synced-filename').first().waitFor();
          assert.equal(await panelB.locator('[data-synced-tabs] .synced-device-name').filter({ hasText: nameA }).count(), 2);
          const fileColour = await until(() => panelB.locator('[data-synced-tabs] .synced-filename').first().evaluate((node) => ({
            connected: node.isConnected,
            actual: getComputedStyle(node).color,
            secondary: getComputedStyle(document.querySelector('[data-synced-tabs] .synced-status')).color,
          })), (value) => value.connected && value.actual === value.secondary, 'The recovered file name is not secondary grey');
          assert.equal(fileColour.actual, fileColour.secondary);
          for (const filename of [newer, rounds]) {
            const card = panelB.locator('[data-synced-tabs] .synced-device').filter({ hasText: filename.slice(0, -7) });
            const reason = card.locator('.synced-status');
            await reason.waitFor();
            assert.equal(await card.locator('.triangle').count(), 0);
            assert.equal(await card.locator('.row').count(), 0);
            const reasonColour = await until(() => reason.evaluate((node) => ({ connected: node.isConnected,
              actual: getComputedStyle(node).color,
              secondary: getComputedStyle(document.querySelector('[data-synced-tabs] .synced-filename')).color })),
            (value) => value.connected && value.actual === value.secondary,
            'The incompatible device reason is not using secondary text colour');
            assert.equal(reasonColour.actual, reasonColour.secondary);
          }
          await a.settings.bringToFront();
          const changedName = nameA + ' New';
          await a.settings.getByLabel('Device name').fill(changedName);
          await a.settings.getByLabel('Device name').press('Tab');
          await until(() => a.settings.evaluate(async () => {
            const { openSyncStorage } = await import('/src/sync/sync-storage.js');
            const storage = await openSyncStorage();
            try {
              const { uploadDue, lastUpload } = await storage.connection();
              return Boolean(lastUpload && uploadDue > lastUpload);
            } finally { storage.close(); }
          }), Boolean, 'The changed device name did not schedule an upload');
          await allowUpload(a.settings, { fireAlarm: true });
          const uploaded = await until(() => read(fileA), (current) => current !== text,
            'The changed device name did not upload', 18_000);
          assert.equal((await readPlain(a.settings, uploaded)).info.deviceName, changedName);
          await until(() => fs.access(path.join(directory, conflict)).then(() => false, () => true), Boolean,
            'Own conflict survived the upload', 18_000);
          assert.equal(await read(tmp), text);
          assert.ok(await read(foreignConflict));
          await panelB.close();
          await until(() => settingsAlarm(b.settings), (alarm) => alarm === undefined, 'Check alarm survived the last panel');
          } finally {
            await Promise.all(cleanupFiles.map((filename) => fs.rm(path.join(directory, filename), { force: true })));
            if (panelB && !panelB.isClosed()) await panelB.close();
          }
        });

        await t.test('Opening and saving from Synced Tabs', async (t) => {
          const panel = await openPanel(b);
          try {
            await verifySyncedOpenSave(t, { a, b, browser, panel, read: () => read(fileA),
              write: (text) => write(fileA, text), readOwn: () => read(fileB), directory });
          } finally { await panel.close(); }
        });

        await t.test('SYNC-S05: old device row and exact Remove confirmation delete only the selected file', async () => {
          const name = 'Synthetic older device';
          const filename = ((parseInt(id, 16) + 8) % 65536).toString(16).padStart(4, '0') + '.arbora';
          const document = await readPlain(b.settings, await read(fileA));
          document.info.deviceName = name;
          document.info.modified = new Date(Date.now() - 12 * 24 * 60 * 60_000).toISOString();
          await write(filename, await b.settings.evaluate(async (document) => {
            const { openSessionStore } = await import('/src/shared/session-store.js');
            const { encryptSession } = await import('/src/shared/session-crypto.js');
            const sessions = await openSessionStore();
            try { return await encryptSession(document, (await sessions.syncContext()).credential); }
            finally { sessions.close(); }
          }, document));
          await settingsTab(b.settings, 'Sync').click();
          await checkSettingsSync(b.settings);
          const remove = b.settings.getByRole('button', { name: 'Remove ' + name, exact: true });
          await remove.waitFor();
          const row = b.settings.locator('.sync-devices li').filter({ has: remove });
          assert.equal(await row.locator('svg').count(), 1);
          assert.equal(await row.locator('strong').evaluate((node) => getComputedStyle(node).fontWeight), '600');
          assert.ok((await row.textContent()).includes(filename));
          assert.equal(await row.locator('time').count(), 1);
          assert.equal(await row.getByRole('checkbox').count(), 1);
          assert.equal(await remove.evaluate((node) => getComputedStyle(node).color), 'rgb(198, 40, 40)');
          const question = `Remove "${name}" from sync?`;
          const confirmation = b.settings.getByRole('dialog', { name: question, exact: true });
          await remove.click();
          await confirmation.waitFor();
          assert.equal(await confirmation.locator('h2').textContent(), question);
          const explanation = await confirmation.locator('p').textContent();
          assert.ok(explanation.includes(filename));
          assert.match(explanation, /Connected devices may recreate/);
          assert.equal(await confirmation.getByRole('button', { name: 'Remove' }).evaluate((node) =>
            getComputedStyle(node).backgroundColor), 'rgb(198, 40, 40)');
          await confirmation.getByRole('button', { name: 'Cancel' }).click();
          assert.ok(await read(filename));
          const key = await read('key.arbora-key');
          await remove.click();
          await confirmation.getByRole('button', { name: 'Remove' }).click();
          await remove.waitFor({ state: 'hidden' });
          await assert.rejects(read(filename), { code: 'ENOENT' });
          assert.equal(await read('key.arbora-key'), key);
          assert.ok(await read(fileA));
          assert.ok(await read(fileB));
          assert.ok((await syncStatus(b.settings)).devices.every((other) => other.filename !== filename));
        });

        await t.test('SYNC-S06 / YA4: disconnect removes this install’s file and preserves the other device and key', async () => {
          await settingsTab(b.settings, 'Sync').click();
          const key = await read('key.arbora-key');
          await b.settings.getByRole('button', { name: 'Stop using this folder' }).click();
          const dialog = b.settings.getByRole('dialog', { name: 'Stop syncing this device?' });
          assert.equal(await dialog.getByLabel("Also remove this device's tabs from the cloud", { exact: true }).count(), 1);
          assert.equal(await dialog.getByRole('checkbox').isChecked(), true);
          assert.equal(await dialog.getByRole('button', { name: 'Disconnect' }).evaluate((node) =>
            getComputedStyle(node).backgroundColor), 'rgb(198, 40, 40)');
          await dialog.getByRole('button', { name: 'Disconnect' }).click();
          await b.settings.getByRole('button', { name: 'Use a sync folder' }).waitFor();
          await assert.rejects(read(fileB), { code: 'ENOENT' });
          assert.equal(await read('key.arbora-key'), key);
          assert.ok(await read(fileA));
          const cacheSize = await b.settings.evaluate(async () => {
            const { openSyncStorage } = await import('/src/sync/sync-storage.js');
            const store = await openSyncStorage();
            try { return (await store.downloads()).size; } finally { store.close(); }
          });
          assert.equal(cacheSize, 0);
        });
      }, prepareProfile, { prefix: syncProfilePrefixes[1], runTimeout: 140_000 });

      await t.test('SYNC-S09: Sync shows the latest error and its local time after an hour', async () => {
        const latest = Date.now() - 1000;
        const reason = 'Synthetic S5 upload error';
        await a.settings.evaluate(async ({ latest, reason }) => {
          const { openSyncStorage } = await import('/src/sync/sync-storage.js');
          const storage = await openSyncStorage();
          try {
            const connection = await storage.connection();
            connection.failure = { since: latest - 3_600_001, time: latest, reason, attempts: 7, retryAt: latest + 120_000 };
            await storage.saveConnection(connection);
          } finally { storage.close(); }
        }, { latest, reason });
        await settingsTab(a.settings, 'Sync').click();
        const failure = a.settings.locator('[data-sync-failure]');
        await failure.waitFor();
        assert.equal(await failure.textContent(), await a.settings.evaluate(({ latest, reason }) =>
          `${new Date(latest).toLocaleString()} · ${reason}`, { latest, reason }));
      });

      await t.test('SYNC-S06, S07: cancel, last-device cleanup, switch folders with the same key and keep files if unticked', async () => {
        const key = JSON.parse(await read('key.arbora-key'));
        // Earlier checks wrote synthetic remote copies. Leave just the real local device and key.
        const { isDeviceFile } = await import('../../src/sync/sync-files.js');
        for (const name of await fs.readdir(directory)) {
          if (name !== fileA && isDeviceFile(name)) await fs.rm(path.join(directory, name));
        }
        const stop = a.settings.getByRole('button', { name: 'Stop using this folder' });
        const dialog = a.settings.getByRole('dialog', { name: 'Stop syncing this device?' });
        const pick = a.settings.getByRole('button', { name: 'Use a sync folder' });
        await stop.click();
        await dialog.getByRole('button', { name: 'Cancel' }).click();
        assert.equal((await syncStatus(a.settings)).connected, true);
        assert.ok(await read(fileA));
        await stop.click();
        await dialog.getByRole('button', { name: 'Disconnect' }).click();
        await pick.waitFor();
        await assert.rejects(read(fileA), { code: 'ENOENT' });
        await assert.rejects(read('key.arbora-key'), { code: 'ENOENT' });

        nextDirectory = await fs.mkdtemp(path.join(root, syncFolderPrefix));
        await supplyFolder(a, nextDirectory);
        await acceptNotice(a.settings);
        await stop.waitFor();
        const nextKeyPath = path.join(nextDirectory, 'key.arbora-key');
        const nextFilePath = path.join(nextDirectory, fileA);
        const nextKey = JSON.parse(await fs.readFile(nextKeyPath, 'utf8'));
        assert.equal(nextKey.keyId, key.keyId);
        assert.equal(split(await fs.readFile(nextFilePath, 'utf8')).header.wrap.keyId, key.keyId);
        assert.equal(await a.settings.locator('[data-sync-location]').textContent(), path.basename(nextDirectory));
        await stop.click();
        const checkbox = dialog.getByRole('checkbox');
        assert.equal(await checkbox.isChecked(), true);
        await checkbox.uncheck();
        await dialog.getByRole('button', { name: 'Disconnect' }).click();
        await pick.waitFor();
        assert.ok(await fs.readFile(nextKeyPath));
        assert.ok(await fs.readFile(nextFilePath));
      });
    }, prepareProfile, { prefix: syncProfilePrefixes[0], runTimeout: 180_000 });
  } finally {
    await removeProfile(directory, root);
    await removeProfile(parked, root);
    if (nextDirectory) await removeProfile(nextDirectory, root);
  }
}, { timeout: 240_000 });

async function verifySyncedOpenSave(t, { a, b, browser, panel, read, write, readOwn, directory }) {
  const tab = (title) => ({ id: crypto.randomUUID(), kind: 'tab', excluded: false,
    // Session change 5 B: only http(s) tabs are hibernated (by background registering); data: pages open loaded. These
    // synthetic web pages are served by the harness route below (never the network), so they are hibernated as before.
    url: `https://arbora-sync-open.invalid/${encodeURIComponent(title)}`, title, customName: null });
  const single = tab('Synthetic S4 single');
  const first = { ...tab('Synthetic S4 first'), customName: 'Synthetic S4 custom name' };
  const second = tab('Synthetic S4 second');
  const third = tab('Synthetic S4 third');
  const last = tab('Synthetic S4 tree tail');
  const other = { ...tab('Synthetic S4 other window'), url: 'about:blank#synthetic-s4-window' };
  const blockedTab = { ...tab('Synthetic S4 vivaldi page'), url: 'vivaldi://settings' };
  const folder = (name, children) => ({ id: crypto.randomUUID(), kind: 'folder', excluded: false,
    name, expanded: true, children });
  const nested = folder('Synthetic S4 nested', [second]);
  const group = folder('Synthetic S4 folder', [first, nested, third]);
  const iconId = 'tree-icon:synthetic-s4';
  const icon = { mime: 'image/svg+xml', data: Buffer.from(
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 4 4"><circle cx="2" cy="2" r="1"/></svg>').toString('base64') };
  const tree = (name, children, isDefault = false) => ({ id: crypto.randomUUID(), kind: 'tree', excluded: false,
    name, expanded: true, isDefault, iconId: isDefault ? null : iconId, color: isDefault ? null : '#336699', children });
  const firstWindowTrees = [tree('Default', [single], true), tree('Synthetic S4 Tree', [group, last])];
  const window = (name, order, trees, active) => ({ id: crypto.randomUUID(), name, order, trees, active,
    excluded: false, expanded: true });
  const sourceWindows = [window('Synthetic S4 Window One', 0, firstWindowTrees, single.id),
    window('Synthetic S4 Window Two', 1, [tree('Default', [other], true)], other.id)];

  const original = await read();
  const source = await readPlain(a.settings, original);
  const nameA = source.info.deviceName;
  source.trees.windows = sourceWindows;
  source.icons = { [iconId]: icon };
  source.info.summary = { tabs: 6, trees: 3, windows: 2 };
  const publish = async () => {
    source.info.modified = new Date().toISOString();
    const text = await a.settings.evaluate(async (document) => {
      const { openSessionStore } = await import('/src/shared/session-store.js');
      const { encryptSession } = await import('/src/shared/session-crypto.js');
      const store = await openSessionStore();
      try { return await encryptSession(document, (await store.syncContext()).credential); }
      finally { store.close(); }
    }, source);
    await write(text);
    await panelAction(panel, 'sync-refresh');
  };

  const selectMenu = async (row, label, page = panel) => {
    await row.click({ button: 'right' });
    await page.locator('.context-menu').first().getByRole('button', { name: label, exact: true }).click();
  };
  const device = panel.locator('.synced-device').filter({ has: panel.getByText(nameA, { exact: true }) });
  const deviceRow = device.locator('.synced-device-toggle');
  const row = (kind, title) => device.locator(`.row-${kind}`).filter({ has: panel.getByText(title, { exact: true }) });
  const windowRow = device.locator('.synced-window-header').filter({ hasText: sourceWindows[0].name });
  const nativeWindows = () => panel.evaluate(() => chrome.windows.getAll({ populate: true, windowTypes: ['normal'] }));
  const local = await panel.evaluate(() => chrome.tabs.getCurrent());
  const makeActive = async () => panel.evaluate(async (id) => {
    const tab = await chrome.tabs.update(id, { active: true });
    await chrome.windows.update(tab.windowId, { focused: true });
  }, local.id);
  const readLayout = (windowId) => panel.evaluate(async (windowId) => {
    const { openDatabase, runTransaction } = await import('/src/shared/indexed-db.js');
    const { reciprocityBindings } = await chrome.storage.session.get('reciprocityBindings');
    const id = new Map(reciprocityBindings.windows).get(windowId);
    const db = await openDatabase('arbora', 1);
    try {
      const state = await runTransaction(db, 'live-state', 'readonly', (tx) => tx.objectStore('live-state').get('current'));
      return { window: state.windows.find((window) => window.id === id),
        anchorId: new Map(reciprocityBindings.tabs).get((await chrome.tabs.getCurrent()).id)?.id };
    } finally { db.close(); }
  }, windowId);
  const localLayout = (matches, message) => until(() => readLayout(local.windowId),
    (result) => result.window && matches(result.window, result.anchorId), message);
  const below = ({ trees }, anchorId) => {
    for (const { children } of trees) {
      const index = children.findIndex(({ id }) => id === anchorId);
      if (index !== -1) return children.slice(index + 1);
    }
    return [];
  };
  // 5: a synced tab goes to Dynamic; a folder goes into the Tree or folder the user picks (here Dynamic).
  const dynamicTabs = ({ trees }) => trees.find(({ isDefault }) => isDefault)?.children ?? [];
  const lastInDynamic = (window) => dynamicTabs(window).at(-1);
  const addToDynamic = async () => {
    const picker = panel.locator('dialog.move-picker');
    await picker.waitFor({ timeout: 5000 });
    const label = await picker.getAttribute('aria-label');
    await picker.locator('.row-tree .row-title').first().click();
    await picker.getByRole('button', { name: 'Add', exact: true }).click();
    await picker.waitFor({ state: 'detached', timeout: 5000 });
    return label;
  };
  const urls = (nodes) => nodes.flatMap((node) => node.kind === 'tab' ? [node.url] : urls(node.children));
  const nativeUrl = ({ url, pendingUrl }) => url || pendingUrl;
  // Headless Chromium reports every tab as visible, so a pending placeholder would open its page by itself. In
  // Vivaldi a background tab is hidden (section B), and background registering hibernates it. Report the Arbora
  // placeholder page as hidden, as a background tab is. Pages created after this call are affected.
  await b.context.route('https://arbora-sync-open.invalid/**', (route) =>
    route.fulfill({ contentType: 'text/html', body: '<title>Synthetic synced page</title>' }));
  await b.context.addInitScript(() => {
    if (location.protocol === 'chrome-extension:' && location.pathname.endsWith('/placeholder/placeholder.html')) {
      Object.defineProperty(Document.prototype, 'visibilityState', { get: () => 'hidden' });
    }
  });
  const stubDiscard = browser === 'chromium' && (process.platform === 'win32' || process.env.GITHUB_ACTIONS === 'true');
  const worker = stubDiscard ? await arboraWorker(b.context) : null;
  const readDiscards = () => worker?.evaluate(() => self.s4Discard.calls) ?? [];
  const assertDiscards = async (tabs, before) => {
    if (worker) {
      // Session change 5 (section B): background registering hibernates each pending web tab once Vivaldi
      // records it, so the discards can arrive a little after the open. Wait for them, then check them.
      const ids = new Set(tabs.map(({ id }) => id));
      const expected = tabs.slice(1).map((tab) => ({ id: tab.id, active: false, url: nativeUrl(tab) }));
      const calls = await until(async () => (await readDiscards()).slice(before), (calls) =>
        calls.filter(({ id }) => ids.has(id)).length >= expected.length,
      'Background tabs were not hibernated after Vivaldi recorded them (session change 5 B).');
      // Section B: registering starts "5 pages at once", so the discards arrive in the order the pages are
      // recorded, not in tab order. Every tab is still discarded exactly once, with the exact ID, state and page.
      const byId = (a, b) => a.id - b.id;
      assert.deepEqual(calls.filter(({ id }) => ids.has(id)).sort(byId), expected.sort(byId));
    } else {
      assert.deepEqual(tabs.map(({ discarded }) => discarded), [false, ...tabs.slice(1).map(() => true)]);
    }
  };
  // Session change 5 (YO8 ruling, section B): non-web pages (placeholders, data:, internal) open loaded on
  // their own address and are not hibernated by the open; only pending web tabs are hibernated, later.
  const assertNotDiscarded = async (tabs, before) => {
    if (worker) {
      const ids = new Set(tabs.map(({ id }) => id));
      assert.deepEqual((await readDiscards()).slice(before).filter(({ id }) => ids.has(id)), []);
    } else {
      assert.deepEqual(tabs.map(({ discarded }) => discarded), tabs.map(() => false));
    }
  };
  const localTabs = async () => (await nativeWindows()).find(({ id }) => id === local.windowId).tabs;
  const openedAfter = async (expected, after = local.id) => {
    const opened = await until(localTabs, (tabs) => {
      const offset = tabs.findIndex(({ id }) => id === after) + 1;
      return expected.every((url, index) => nativeUrl(tabs[offset + index] ?? {}) === url &&
        tabs[offset + index].status === 'complete');
    }, 'The expected native tabs did not load directly below the active tab');
    const offset = opened.findIndex(({ id }) => id === after) + 1;
    return opened.slice(offset, offset + expected.length);
  };
  const before = await nativeWindows();
  try {
    await worker?.evaluate(() => {
      // Playwright Chromium can exit during native discard on Windows and in GitHub Actions.
      // Keep the real browser tabs and check the exact IDs sent to the native API and the resulting Tree rows.
      self.s4Discard = { original: chrome.tabs.discard, calls: [] };
      chrome.tabs.discard = async (id) => {
        const tab = await chrome.tabs.get(id);
        self.s4Discard.calls.push({ id, active: tab.active, url: tab.url });
        return { ...tab, discarded: true };
      };
    });
    const privateWindow = await panel.evaluate(async (url) => chrome.windows.create({ url, incognito: true, focused: false }), privateUrl);
    const privateBefore = await until(nativeWindows, (windows) => windows.some(({ id, incognito, tabs }) =>
      id === privateWindow.id && incognito && tabs.length === 1 && tabs[0].url === privateUrl), 'Private canary did not load');
    await makeActive();
    const originalLayout = await localLayout((window, anchorId) => window.active === anchorId, 'Local anchor did not become active');
    const originalTabs = await localTabs();
    await publish();
    const defaultRow = row('tree', 'Dynamic').first(); // AD9: another device's Default Tree is shown as Dynamic
    const treeRow = row('tree', firstWindowTrees[1].name);
    const folderRow = row('folder', group.name);
    const tabRow = (item) => row('tab', item.customName ?? item.title);
    await windowRow.waitFor({ timeout: 8000 });
    // #331: synced windows, Trees and folders start collapsed.
    await expandSynced(panel);

    await t.test('SYNC-O01: a synced tab opens at the end of Dynamic, active and read (5)', async () => {
      await tabRow(single).dblclick();
      const [native] = await openedAfter([single.url]);
      assert.equal(native.active, true);
      const result = await localLayout((window) => lastInDynamic(window)?.url === single.url,
        'The synced tab was not the last row in Dynamic');
      const opened = lastInDynamic(result.window);
      assert.equal(result.window.active, opened.id);
      assert.equal(opened.unread, false);
    });

    await t.test('SYNC-O02: a folder asks where, goes there with ordered contents, first loaded and the rest hibernated and unread', async () => {
      const before = (await readDiscards()).length;
      await makeActive();
      await selectMenu(folderRow, 'Open');
      assert.equal(await addToDynamic(), `Add "${group.name}" to…`);
      const result = await localLayout((window) => lastInDynamic(window)?.name === group.name,
        'The synced folder was not the last item in Dynamic');
      const opened = lastInDynamic(result.window);
      assert.equal(opened.kind, 'folder');
      assert.deepEqual(opened.children.map(({ kind }) => kind), ['tab', 'folder', 'tab']);
      assert.equal(opened.children[1].name, nested.name);
      assert.deepEqual(urls([opened]), [first.url, second.url, third.url]);
      assert.equal(result.window.active, opened.children[0].id);
      assert.equal(opened.children[0].customName, first.customName);
      assert.deepEqual([opened.children[0], opened.children[1].children[0], opened.children[2]].map(({ unread }) => unread),
        [false, true, true]);
      const expected = [first.url, second.url, third.url];
      const tabs = await until(localTabs, (tabs) => expected.every((url, index) => tabs.some((tab) =>
        nativeUrl(tab) === url && (index === 0 ? tab.status === 'complete' && tab.active && !tab.discarded : worker || tab.discarded))),
      'Folder tabs did not reach the specified native load states');
      const offset = tabs.findIndex(({ id }) => id === local.id) + 1;
      const openedTabs = tabs.slice(offset, offset + 3);
      assert.deepEqual(openedTabs.map(nativeUrl), expected);
      await assertDiscards(openedTabs, before);
      for (const { id } of [opened.children[1].children[0], opened.children[2]]) {
        // Session change 5 B: the row turns grey when the browser reports the tab as discarded (an event). The
        // Chromium run replaces the native discard (assertDiscards checks the exact calls) and no event follows,
        // so there the row can only be checked as unread; Vivaldi checks the grey row too.
        await panel.locator(`.cards [data-item-id="${id}"]${worker ? '' : '.row-hibernated'}.row-unread`).waitFor({ timeout: 5000 });
      }
    });

    await t.test('SYNC-O03: a synced Tree opens last with its name, colour and icon copied by ID', async () => {
      assert.deepEqual(await panel.evaluate((id) => chrome.storage.local.get(id), iconId), {});
      await treeRow.dblclick();
      const { window } = await localLayout((window) => window.trees.at(-1).name === firstWindowTrees[1].name,
        'The synced Tree did not appear last in the local window');
      assert.deepEqual(window.trees.slice(0, -1).map(({ id }) => id), originalLayout.window.trees.map(({ id }) => id));
      const copied = window.trees.at(-1);
      assert.equal(copied.isDefault, false);
      assert.equal(copied.color, firstWindowTrees[1].color);
      assert.equal(copied.iconId, iconId);
      assert.deepEqual(await panel.evaluate(async (id) => (await chrome.storage.local.get(id))[id], iconId),
        { id: iconId, label: 'Synced icon', type: 'image', ...icon });
      assert.deepEqual(urls([copied]), [first.url, second.url, third.url, last.url]);
    });

    await t.test('SYNC-O04: the remote Default opens as a normal Tree named after the device', async () => {
      await defaultRow.dblclick();
      const { window } = await localLayout((window) => window.trees.at(-1).name === nameA,
        'The remote Default did not open as a Tree named after the device');
      const copied = window.trees.at(-1);
      assert.equal(copied.isDefault, false);
      assert.deepEqual(urls([copied]), [single.url]);
      assert.equal(window.trees[0].id, originalLayout.window.trees[0].id);
    });

    await t.test('SYNC-O05: window Open and Open All each create windows with their own empty Default Trees', async () => {
      const before = (await readDiscards()).length;
      const ids = new Set((await nativeWindows()).map(({ id }) => id));
      const createdWindows = async (previous, count) => until(async () => (await nativeWindows())
        .filter(({ id, incognito }) => !incognito && !previous.has(id)), (windows) => windows.length === count,
      `Expected ${count} new normal window(s)`);
      const assertWindow = async (native, source) => {
        const expectedUrls = urls(source.trees);
        const { window } = await until(() => readLayout(native.id), ({ window }) => window &&
          urls(window.trees).length === expectedUrls.length, 'The synced window model did not finish opening');
        assert.deepEqual(window.trees.map(({ name }) => name), ['Default', nameA, ...source.trees.slice(1).map(({ name }) => name)]);
        assert.equal(window.trees[0].isDefault, true);
        assert.deepEqual(window.trees[0].children, []);
        assert.equal(window.trees[1].isDefault, false);
        assert.deepEqual(urls(window.trees), expectedUrls);
        assert.equal(window.active, window.trees[1].children[0].id);
        const tabs = await until(() => panel.evaluate((id) => chrome.tabs.query({ windowId: id }), native.id),
          // Session change 5 B: the background tabs are pending placeholders until background registering loads
          // and hibernates them, so wait until each shows its saved page before the discards are checked.
          (tabs) => tabs.length === expectedUrls.length && tabs[0].status === 'complete' &&
            tabs.every((tab, index) => nativeUrl(tab) === expectedUrls[index]) &&
            (worker || tabs.slice(1).every(({ discarded }) => discarded)),
          'The first tab did not load or the remaining tabs did not hibernate in the new window');
        await assertDiscards(tabs, before);
        assert.deepEqual(tabs.map(nativeUrl), expectedUrls);
        assert.equal(tabs[0].active, true);
      };
      await selectMenu(windowRow, 'Open');
      const [opened] = await createdWindows(ids, 1);
      await assertWindow(opened, sourceWindows[0]);
      ids.add(opened.id);
      await makeActive();
      await selectMenu(deviceRow, 'Open All in New Window');
      const both = await createdWindows(ids, 2);
      assert.equal(both.filter(({ tabs }) => tabs.some((tab) => nativeUrl(tab) === other.url)).length, 1);
      for (const native of both) await assertWindow(native, native.tabs.some((tab) => nativeUrl(tab) === other.url)
        ? sourceWindows[1] : sourceWindows[0]);
    });

    await t.test('SYNC-O06: Open N Tabs keeps tree order and middle-click opens loaded, unread and in the background', async () => {
      const before = await readDiscards();
      await makeActive();
      await tabRow(third).click();
      await tabRow(first).click({ modifiers: ['Control'] });
      await selectMenu(tabRow(third), 'Open 2 Tabs');
      const selected = await openedAfter([first.url, third.url]);
      assert.deepEqual(selected.map(({ active, discarded }) => [active, discarded]), [[true, false], [false, false]]);
      const ordered = await localLayout((window) => lastInDynamic(window)?.url === third.url,
        'Selected tabs were not added to Dynamic in tree order');
      assert.deepEqual(dynamicTabs(ordered.window).slice(-2).map(({ url }) => url), [first.url, third.url]);
      await makeActive();
      await tabRow(last).click({ button: 'middle' });
      const [background] = await openedAfter([last.url]);
      assert.equal(background.active, false);
      assert.equal(background.discarded, false);
      const result = await localLayout((window) => lastInDynamic(window)?.url === last.url,
        'Middle-click did not add the synced tab to Dynamic');
      const opened = lastInDynamic(result.window);
      assert.equal(result.window.active, result.anchorId);
      assert.equal(opened.unread, true);
      await panel.evaluate((id) => chrome.tabs.update(id, { active: true }), background.id);
      const activated = await localLayout((window) => window.active === opened.id, 'Background tab activation was not recorded');
      assert.equal(lastInDynamic(activated.window).unread, false);
      assert.deepEqual(await readDiscards(), before);
    });

    await t.test('SYNC-O07: all locally open tabs and windows survive and the private window is untouched', async () => {
      const after = await nativeWindows();
      assert.ok(before.every(({ id }) => after.some((window) => window.id === id)));
      const all = (windows) => windows.flatMap(({ tabs }) => tabs.map(({ id, windowId, url }) => ({ id, windowId, url })));
      const afterTabs = all(after);
      for (const tab of all(before)) assert.deepEqual(afterTabs.find(({ id }) => id === tab.id), tab);
      assert.ok(originalTabs.every(({ id }) => afterTabs.some((tab) => tab.id === id)));
      const privateState = (windows) => windows.filter(({ incognito }) => incognito).map(({ id, tabs }) => ({ id,
        tabs: tabs.map(({ id, url, active, discarded, index }) => ({ id, url, active, discarded, index })) }));
      assert.deepEqual(privateState(after), privateState(privateBefore));
    });

    await t.test('SYNC-O08: Copy sends the tab URL or all folder, Tree and window URLs to the clipboard in tree order', async () => {
      await makeActive();
      await panel.evaluate(() => {
        window.s4Clipboard = [];
        Object.defineProperty(navigator.clipboard, 'writeText', { configurable: true, value: async (text) => window.s4Clipboard.push(text) });
      });
      const cases = [[tabRow(single), [single.url]], [folderRow, urls([group])],
        [treeRow, urls([firstWindowTrees[1]])], [windowRow, urls(firstWindowTrees)]];
      for (const [index, [target, expected]] of cases.entries()) {
        await selectMenu(target, 'Copy');
        const copied = await until(() => panel.evaluate(() => window.s4Clipboard), (calls) => calls.length > index,
          'Copy did not call the clipboard API');
        assert.equal(copied[index], expected.join('\n'));
      }
    });

    await t.test('SYNC-O09: Save as Session prefills and saves frozen device and window copies, and requires a session folder', async () => {
      const panelA = await openPanel(a);
      try {
        await panelAction(panelA, 'sync-refresh');
        const otherDevice = panelA.locator('.synced-device-toggle').filter({ hasText: 'Synthetic Sync Device B' });
        await otherDevice.waitFor({ state: 'attached', timeout: 8000 });
        await expandSynced(panelA); // #331: Synced Tabs starts collapsed
        await selectMenu(otherDevice, 'Save as Session', panelA);
        await panelA.getByText('Choose a session folder in Settings first.', { exact: true }).waitFor({ timeout: 5000 });
      } finally { await panelA.close(); }
      await makeActive();

      const readSaved = (name) => b.settings.evaluate(async (name) => {
        const { openSessionStore } = await import('/src/shared/session-store.js');
        const store = await openSessionStore();
        try {
          const entry = (await store.checkFolder()).sessions.find(({ info }) => info.name === name);
          if (!entry) return null;
          const file = await (await window.testSessionFolder.getFileHandle(entry.filename)).getFile();
          return { document: await store.readListedSession(entry.filename), text: await file.text() };
        } finally { store.close(); }
      }, name);
      const saved = [];
      for (const [target, scope, expected] of [[deviceRow, 'full', sourceWindows], [windowRow, 'window', sourceWindows.slice(0, 1)]]) {
        await selectMenu(target, 'Save as Session');
        const dialog = panel.getByRole('dialog', { name: 'Save as Session' });
        const input = dialog.getByLabel('Session Name');
        assert.equal(await input.inputValue({ timeout: 5000 }), nameA);
        assert.equal(await dialog.getByRole('radio').count(), 0);
        const name = `Synthetic S4 saved ${scope}`;
        await input.fill(name);
        await dialog.getByRole('button', { name: 'Save', exact: true }).click();
        await dialog.waitFor({ state: 'hidden', timeout: 5000 });
        const entry = await readSaved(name);
        assert.ok(entry);
        assert.equal(entry.document.info.fileType, 'named');
        assert.equal(entry.document.info.scope, scope);
        assert.deepEqual(entry.document.trees.windows.map(({ trees }) => urls(trees)), expected.map(({ trees }) => urls(trees)));
        saved.push([name, entry]);
      }
      const updated = tab('Synthetic S4 remote replacement');
      firstWindowTrees[0].children = [updated];
      sourceWindows[0].active = updated.id;
      await publish();
      await tabRow(updated).waitFor({ timeout: 5000 });
      assert.equal(await tabRow(single).count(), 0);
      for (const [name, previous] of saved) assert.deepEqual(await readSaved(name), previous);
    });

    await t.test('SYNC-O10: synced tabs that cannot be opened here open as the placeholder page, in place, with no message bar', async () => {
      const cantOpen = [blockedTab, ...[['chrome://flags', 'Synthetic S4 chrome page'],
        ['chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/src/page.html', 'Synthetic S4 other install page'],
        ['', 'Synthetic S4 empty address']].map(([url, title]) => ({ ...tab(title), url }))];
      const blocked = folder('Synthetic S4 blocked folder', cantOpen);
      firstWindowTrees[0].children = [blocked];
      sourceWindows[0].active = cantOpen[0].id;
      await publish();
      await makeActive();
      const before = (await readDiscards()).length;
      const placeholderPage = `chrome-extension://${new URL(panel.url()).host}/src/placeholder/placeholder.html`;
      await selectMenu(row('folder', blocked.name), 'Open');
      await addToDynamic();
      const opened = await until(localTabs, (tabs) => {
        const offset = tabs.findIndex(({ id }) => id === local.id) + 1;
        return cantOpen.every((_, index) => nativeUrl(tabs[offset + index] ?? {}).startsWith(placeholderPage + '?') &&
          (index > 0 || tabs[offset].status === 'complete'));
      }, 'The tabs that cannot be opened did not open as placeholder pages directly below the active tab');
      const offset = opened.findIndex(({ id }) => id === local.id) + 1;
      const placeholders = opened.slice(offset, offset + cantOpen.length);
      assert.deepEqual(placeholders.map((native) => {
        const { searchParams } = new URL(nativeUrl(native));
        return [searchParams.get('title'), searchParams.get('url')];
      }), cantOpen.map(({ title, url }) => [title, url]));
      await assertNotDiscarded(placeholders, before);
      assert.equal(await panel.locator('[role="status"]:visible').filter({ hasText: /couldn't open/ }).count(), 0);
      const result = await localLayout((window) => lastInDynamic(window)?.name === blocked.name,
        'The folder of placeholder tabs was not the last item in Dynamic');
      const copied = lastInDynamic(result.window);
      assert.equal(copied.children.length, cantOpen.length, 'no tab is skipped');
      for (const [index, node] of copied.children.entries()) {
        await panel.locator(`.cards [data-item-id="${node.id}"]`).waitFor({ timeout: 5000 });
        await until(() => readLayout(local.windowId), ({ window }) => urls([lastInDynamic(window)])[index]?.startsWith(placeholderPage + '?'),
          'The Tree row did not follow the placeholder address');
      }
      const final = await readLayout(local.windowId);
      assert.deepEqual(lastInDynamic(final.window).children.map(({ title }) => title), cantOpen.map(({ title }) => title));
    });

    await t.test('SYNC-O11: a third install opens the original address from a synced placeholder', async () => {
      await allowUpload(b.settings, { fireAlarm: true });
      const findTab = (nodes) => {
        for (const node of nodes) {
          if (node.kind === 'tab' && node.title === blockedTab.title) return node;
          if (node.children) {
            const found = findTab(node.children);
            if (found) return found;
          }
        }
      };
      const upload = await until(async () => readPlain(b.settings, await readOwn()),
        ({ trees }) => trees.windows.some((window) => findTab(window.trees)),
        'Device B did not upload the opened tab', 12_000);
      const uploadedTab = upload.trees.windows.map((window) => findTab(window.trees)).find(Boolean);
      assert.equal(uploadedTab.title, blockedTab.title);
      assert.equal(uploadedTab.url, blockedTab.url);
      assert.ok((await localTabs()).some((native) => {
        const url = nativeUrl(native);
        return url?.startsWith(b.origin + '/src/placeholder/placeholder.html?') &&
          new URL(url).searchParams.get('url') === blockedTab.url;
      }), 'Device B still has its local placeholder after uploading');

      let fileC;
      try {
        await withProfile(async (contextC) => {
          const c = await openDevice(contextC);
          assert.notEqual(c.origin, b.origin);
          await settingsTab(c.settings, 'Sync').click();
          await supplyFolder(c, directory);
          await acceptNotice(c.settings);
          const join = c.settings.getByRole('dialog', { name: 'Enter your Arbora passphrase' });
          await join.getByLabel('Passphrase', { exact: true }).fill(reset);
          await join.getByRole('button', { name: 'Open', exact: true }).click();
          await join.waitFor({ state: 'hidden' });
          fileC = (await syncStatus(c.settings)).filename;
          assert.ok(fileC);

          const panelC = await openPanel(c);
          const cardB = panelC.locator('.synced-device')
            .filter({ has: panelC.getByText(upload.info.deviceName, { exact: true }) });
          const row = cardB.locator('.row-tab').filter({ has: panelC.getByText(blockedTab.title, { exact: true }) });
          await row.waitFor({ state: 'attached', timeout: 8000 });
          await expandSynced(panelC); // #331: Synced Tabs and its devices start collapsed
          const [page] = await Promise.all([c.context.waitForEvent('page', { timeout: 5000 }), row.dblclick({ timeout: 8000 })]);
          await page.waitForURL((url) => url.href.startsWith(c.origin + '/src/placeholder/placeholder.html?'), { timeout: 5000 });
          await page.getByText(blockedTab.url, { exact: true }).waitFor({ timeout: 5000 });
          assert.equal(await page.locator('#address').textContent(), blockedTab.url);
          assert.equal(await page.locator('#original-title').textContent(), blockedTab.title);
        }, async (profile) => {
          await prepareProfile(profile);
          // An unpacked copy at a different path gives Chromium a different extension ID.
          const copy = path.join(profile, 'arbora-extension');
          await fs.mkdir(copy);
          for (const entry of ['manifest.json', 'src', 'icons', 'resources.js']) {
            await fs.cp(path.join(extension, entry), path.join(copy, entry), { recursive: true });
          }
          return copy;
        });
      } finally {
        if (fileC) await fs.rm(path.join(directory, fileC), { force: true });
      }
    });
  } finally {
    await write(original);
    if (!panel.isClosed()) {
      await worker?.evaluate(() => {
        chrome.tabs.discard = self.s4Discard.original;
        delete self.s4Discard;
      });
      await panel.evaluate(async (before) => {
        const existing = new Map(before.map(({ id, tabs }) => [id, new Set(tabs.map(({ id }) => id))]));
        for (const window of await chrome.windows.getAll({ populate: true, windowTypes: ['normal'] })) {
          const originalTabs = existing.get(window.id);
          if (!originalTabs) await chrome.windows.remove(window.id);
          else for (const tab of window.tabs) if (!originalTabs.has(tab.id)) await chrome.tabs.remove(tab.id);
        }
      }, before);
      await panelAction(panel, 'sync-refresh');
      await panel.bringToFront();
    }
  }
}

async function allowIncognito(device) {
  const { context, origin } = device;
  const manager = await context.newPage();
  try {
    await manager.goto(`chrome://extensions/?id=${new URL(origin).host}`);
    await manager.evaluate(() => chrome.developerPrivate.updateProfileConfiguration({ inDeveloperMode: true }));
    await manager.locator('extensions-detail-view #allow-incognito cr-toggle').click({ timeout: 5000 });
  } finally { await manager.close(); }
  if (!device.settings.isClosed()) await device.settings.close();
  const settings = device.settings = await context.newPage();
  await settings.goto(origin + settingsPath);
  await settings.getByRole('button', { name: 'Choose folder', exact: true }).waitFor();
  assert.equal(await settings.evaluate(() => chrome.extension.isAllowedIncognitoAccess()), true);
}

async function verifyPrivatePanel(device) {
  await allowIncognito(device);
  const { context, origin, settings } = device;
  const privateId = await settings.evaluate(async (url) => (await chrome.windows.create({ incognito: true, url })).id, privateUrl);
  await settings.bringToFront();
  await settings.evaluate((id) => {
    const button = document.createElement('button');
    button.textContent = 'Open synthetic sync test panel';
    button.onclick = () => { window.openedTestPanel = chrome.sidePanel.open({ windowId: id }); };
    document.body.prepend(button);
  }, privateId);
  const open = settings.getByRole('button', { name: 'Open synthetic sync test panel' });
  await open.click();
  await settings.evaluate(() => window.openedTestPanel);
  const cdp = await context.newCDPSession(settings);
  let sessionId;
  try {
    const target = await until(async () => (await cdp.send('Target.getTargets')).targetInfos
      .find(({ url }) => url === origin + panelPath), Boolean, 'Private side panel target did not open');
    ({ sessionId } = await cdp.send('Target.attachToTarget', { targetId: target.targetId, flatten: false }));
    const result = await withDeadline(new Promise((resolve, reject) => {
      cdp.on('Target.receivedMessageFromTarget', (event) => {
        const { id, result, error } = JSON.parse(event.message);
        if (id !== 1) return;
        if (error || result.exceptionDetails) reject(new Error('Private panel did not evaluate.'));
        else resolve(result.result.value);
      });
      cdp.send('Target.sendMessageToTarget', { sessionId, message: JSON.stringify({
        id: 1, method: 'Runtime.evaluate', params: { awaitPromise: true, returnByValue: true,
          expression: `(async () => {
            const deadline = Date.now() + 4000;
            while (document.querySelector('#new-tree').disabled && Date.now() < deadline) {
              await new Promise(resolve => setTimeout(resolve, 50));
            }
            return { private: (await chrome.windows.getCurrent()).incognito,
              settings: document.querySelector('#settings').checkVisibility(),
              syncedTabs: document.body.innerText.includes('Synced Tabs'),
              syncBar: document.querySelector('a[href*="#sync-folder"]') !== null };
          })()` },
      }) }).catch(reject);
    }), 6000, 'Private panel did not respond');
    assert.deepEqual(result, { private: true, settings: false, syncedTabs: false, syncBar: false });
  } finally {
    if (sessionId) await cdp.send('Target.detachFromTarget', { sessionId }).catch(() => {});
    await cdp.detach();
    await open.evaluate((button) => button.remove());
  }
}
