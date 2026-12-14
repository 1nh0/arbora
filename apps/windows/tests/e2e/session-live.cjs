'use strict';

// Run directly with ARBORA_E2E_BROWSER=vivaldi. Select the printed disposable
// folder in the native picker. The default suite runs session-files.test.cjs instead.
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { extension, extensionHost, extensionOrigin, isArboraWorker, withProfile } = require('./harness.cjs');

const passphrase = 'Synthetic live-test passphrase';
const originPrivate = process.argv.includes('--origin-private');

async function openSettings(context, { pick = false } = {}) {
  const origin = await extensionHost(context, isArboraWorker);
  await context.route('**/*', (route) => extensionOrigin(route.request().url()) === origin
    ? route.continue() : route.abort());
  const page = await context.newPage();
  await page.goto(origin + '/src/settings/settings.html#sessions');
  if (pick) {
    await page.evaluate(() => { document.title = 'Arbora Disposable Session Test'; });
  }
  return page;
}

async function saveAutomatic(context) {
  const worker = context.serviceWorkers().find(isArboraWorker) ??
    await context.waitForEvent('serviceworker', { predicate: isArboraWorker });
  return worker.evaluate(() => self.saveSyntheticCurrent());
}

async function readOriginPrivateCurrent(page) {
  return page.evaluate(async () => {
    const { openSessionStore } = await import('/src/shared/session-store.js');
    const store = await openSessionStore();
    try {
      const { directory, deviceId } = await store.configuration();
      const handle = await directory.getFileHandle(`session_current_${deviceId}.arbora`);
      return (await handle.getFile()).text();
    } finally {
      store.close();
    }
  });
}

async function prepareExtension(profile) {
  const copy = path.join(profile, 'extension');
  await fs.cp(extension, copy, { recursive: true, filter: (entry) => entry !== path.join(extension, 'tests') });
  // Service workers accept static ES module imports only. Add the test call
  // to a disposable copy and leave the production worker entry point intact.
  await fs.appendFile(path.join(copy, 'src', 'background', 'service-worker.js'), `
import { createLiveState } from '../shared/live-model.js';
self.saveSyntheticCurrent = async () => {
  const store = await openSessionStore();
  try {
    const { directory } = await store.configuration();
    return {
      permission: await directory.queryPermission({ mode: 'readwrite' }),
      result: await store.keepAutomatic(createLiveState(), { fileType: 'current' }),
    };
  } finally {
    store.close();
  }
};
`);
  return copy;
}

withProfile(async (context, browser, { profile, restart }) => {
  const directory = path.join(profile, 'synthetic-sessions');
  await fs.mkdir(directory);
  const marker = path.basename(profile);
  await fs.writeFile(path.join(directory, 'synthetic-folder-marker.txt'), marker);
  const settings = await openSettings(context, { pick: true });
  if (originPrivate) {
    await settings.evaluate(async () => {
      const root = await navigator.storage.getDirectory();
      const directory = await root.getDirectoryHandle('synthetic-sessions', { create: true });
      window.showDirectoryPicker = async () => directory;
    });
  }
  await settings.getByRole('button', { name: 'Choose folder' }).click();
  if (!originPrivate) console.log(`Select the disposable ${browser} folder: ${directory}`);
  const dialog = settings.getByRole('dialog', { name: 'Set up passphrase' });
  await dialog.waitFor({ timeout: 180_000 });
  await dialog.getByLabel('Passphrase', { exact: true }).fill(passphrase);
  await dialog.getByLabel('Repeat passphrase').fill(passphrase);
  await dialog.getByRole('checkbox').check();
  await dialog.getByRole('button', { name: 'Set up' }).click();
  await dialog.waitFor({ state: 'hidden' });
  await settings.getByText('synthetic-sessions', { exact: true }).waitFor();
  if (!originPrivate) {
    const selected = await settings.evaluate(async () => {
      const { openSessionStore } = await import('/src/shared/session-store.js');
      const sessions = await openSessionStore();
      try {
        const { directory } = await sessions.configuration();
        const handle = await directory.getFileHandle('synthetic-folder-marker.txt');
        return (await handle.getFile()).text();
      } finally {
        sessions.close();
      }
    });
    assert.equal(selected, marker, 'The native picker must select this run’s disposable folder.');
  }
  const first = await saveAutomatic(context);
  assert.deepEqual(first, { permission: 'granted', result: { waiting: 0, unavailable: false } });
  if (originPrivate) {
    const before = JSON.parse((await readOriginPrivateCurrent(settings)).split('\n')[0]);
    context = await restart();
    const reopened = await openSettings(context);
    assert.deepEqual(await saveAutomatic(context), first);
    const after = JSON.parse((await readOriginPrivateCurrent(reopened)).split('\n')[0]);
    assert.equal(after.kdf.salt, before.kdf.salt);
    assert.notEqual(after.wrap.iv, before.wrap.iv);
    assert.notEqual(after.body.iv, before.body.iv);
    console.log(`LT4 partial: ${browser} reopened the stored origin-private directory and the worker wrote the Current file after restart.`);
    return;
  }
  const current = (await fs.readdir(directory)).find((name) => name.startsWith('session_current_'));
  assert.ok(current);
  const old = await fs.readFile(path.join(directory, current), 'utf8');
  console.log('LT4: picked a local directory; the service worker wrote the Current file.');

  context = await restart();
  const reopened = await openSettings(context);
  const second = await saveAutomatic(context);
  console.log(`LT4 after restart: read/write permission ${second.permission}; waiting ${second.result.waiting}.`);
  if (second.permission !== 'granted') {
    console.log('Restore access in the disposable Settings window to run the remaining checks.');
    await reopened.getByRole('button', { name: 'Restore folder access' }).waitFor();
    await reopened.getByRole('button', { name: 'Restore folder access' }).waitFor({ state: 'hidden', timeout: 180_000 });
  }
  const latest = await fs.readFile(path.join(directory, current), 'utf8');
  assert.notEqual(latest, old);
  console.log('LT4: stored handle and CryptoKey reopened and the queued Current write reached disk.');

  const fixture = await reopened.evaluate(async (phrase) => {
    const files = await import('/src/shared/session-crypto.js');
    const { createLiveState } = await import('/src/shared/live-model.js');
    const { openSessionStore } = await import('/src/shared/session-store.js');
    const sessions = await openSessionStore();
    const filename = await sessions.saveNamed(createLiveState(), { name: 'Synthetic Live Check' });
    const data = await sessions.openFile(filename);
    const { directory } = await sessions.configuration();
    const saved = await (await directory.getFileHandle(filename)).getFile();
    const { header } = files.parseSessionFile(await saved.text());
    const key = await files.derivePassphraseKey(phrase, header.kdf);
    data.info.installKey = files.encodeBase64(files.randomBytes(16));
    const clash = await files.encryptSession(data, await files.createMasterCredential(key));
    window.sessions = sessions;
    return { filename, clash, deviceId: data.info.deviceId };
  }, passphrase);
  const copy = 'synthetic-external-copy_' + fixture.deviceId + '.arbora';
  const clash = 'synthetic-external-clash_' + fixture.deviceId + '.arbora';
  await fs.rename(path.join(directory, fixture.filename), path.join(directory, copy));
  await fs.writeFile(path.join(directory, clash), fixture.clash);
  const scan = () => reopened.evaluate(async () => {
    const result = await window.sessions.checkFolder();
    return { names: result.sessions.map(({ filename }) => filename), clashes: result.clashes.map(({ name }) => name) };
  });
  assert.deepEqual(await scan(), { names: [copy], clashes: [clash] });
  await fs.unlink(path.join(directory, copy));
  assert.deepEqual(await scan(), { names: [], clashes: [clash] });
  console.log('LT5: out-of-browser rename and removal appeared on the next folder check.');
  console.log('LT13: the same device ID and passphrase with a different install key was classified as a clash.');
}, prepareExtension, { headless: originPrivate, runTimeout: 400_000 }).catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
