'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const manifest = require('../../manifest.json');
const { extensionHost, extensionOrigin, isArboraWorker, withProfile } = require('./harness.cjs');

const passphrase = 'Synthetic autosave passphrase';
const marker = '#123456';
const settingsPath = '/src/settings/settings.html#sessions';

async function open(context, path) {
  const origin = await extensionHost(context, isArboraWorker);
  await context.route('**/*', (route) => extensionOrigin(route.request().url()) === origin
    ? route.continue() : route.abort());
  const page = await context.newPage();
  await page.goto(origin + path);
  return page;
}

async function openSettings(context) {
  const page = await open(context, settingsPath);
  await page.getByRole('button', { name: 'Choose folder' }).waitFor();
  return page;
}

const sessionsInFolder = (page) => page.evaluate(async () => {
  const { openSessionStore } = await import('/src/shared/session-store.js');
  const store = await openSessionStore();
  try {
    const { sessions } = await store.checkFolder();
    return sessions.map(({ filename, info }) => ({ filename, type: info.fileType, id: info.sessionId, created: info.created }));
  } finally {
    store.close();
  }
});

const folderNames = (page) => page.evaluate(async () => {
  const directory = await (await navigator.storage.getDirectory()).getDirectoryHandle('synthetic-sessions');
  const names = [];
  for await (const name of directory.keys()) names.push(name);
  return names;
});

const readCurrent = (page) => page.evaluate(async () => {
  const { openSessionStore } = await import('/src/shared/session-store.js');
  const store = await openSessionStore();
  try {
    const { deviceId } = await store.configuration();
    return await store.openFile(`session_current_${deviceId}.arbora`);
  } finally {
    store.close();
  }
});

const currentColour = async (page) => (await readCurrent(page)).trees.windows[0].trees[0].color;

async function until(check, message, timeout = 15_000) {
  const end = Date.now() + timeout;
  let last;
  while (Date.now() < end) {
    try {
      last = await check();
      if (last) return last;
    } catch (error) {
      last = error;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.fail(message + (last instanceof Error ? ': ' + last.message : ''));
}

// Changes the first window's Default Tree colour through the worker, like Settings does.
const colourTree = (page, color) => page.evaluate(async (value) => {
  const state = await chrome.runtime.sendMessage({ type: 'panel-state' });
  const tree = state.value.windows[0].trees[0];
  const reply = await chrome.runtime.sendMessage({ type: 'set-tree-appearance', id: tree.id, iconId: null, color: value });
  return reply.ok;
}, color);

// SM-01: the same change, made several times in a row from the page. Date.now() in the page and in
// Node read the same system clock, so the times can be compared with Node's.
const colourTreeFiveTimes = (page, colours) => page.evaluate(async (values) => {
  const state = await chrome.runtime.sendMessage({ type: 'panel-state' });
  const tree = state.value.windows[0].trees[0];
  const replies = [];
  const started = Date.now();
  for (const color of values) {
    const reply = await chrome.runtime.sendMessage({ type: 'set-tree-appearance', id: tree.id, iconId: null, color });
    replies.push(reply.ok);
  }
  return { started, lastChange: Date.now(), replies };
}, colours);

const treeColours = (page) => page.evaluate(async () => {
  const state = (await chrome.runtime.sendMessage({ type: 'panel-state' })).value;
  const colours = state.windows.flatMap(({ trees }) => trees.map(({ color }) => color));
  const visit = (node) => { colours.push(node.color); node.children?.forEach(visit); };
  state.closed.groups.forEach(({ items }) => items.forEach(visit));
  return colours;
});

const breakLiveState = (page) => page.evaluate(() => new Promise((resolve, reject) => {
  const request = indexedDB.open('arbora', 1);
  request.onerror = () => reject(request.error);
  request.onsuccess = () => {
    const transaction = request.result.transaction('live-state', 'readwrite');
    transaction.objectStore('live-state').put({ broken: true }, 'current');
    transaction.oncomplete = () => { request.result.close(); resolve(); };
  };
}));

test('SM-01, SM-02, EN-01, EN-03, EC2: Current file, safety copies, passphrase setup and recovery', async (t) => {
  await withProfile(async (initial, browser, { restart }) => {
    let context = initial;
    let settings = await openSettings(context);
    await settings.evaluate(async () => {
      const directory = await (await navigator.storage.getDirectory()).getDirectoryHandle('synthetic-sessions', { create: true });
      window.showDirectoryPicker = async () => directory;
    });

    await t.test('EN-01: passphrase length, typing twice, the tick and the password-manager line', async (setup) => {
      await settings.getByRole('button', { name: 'Choose folder' }).click();
      const dialog = settings.getByRole('dialog', { name: 'Set up passphrase' });
      const fill = async (first, second) => {
        await dialog.getByLabel('Passphrase', { exact: true }).fill(first);
        await dialog.getByLabel('Repeat passphrase').fill(second);
      };
      const lengthError = dialog.getByText('Use 16 to 60 characters for the passphrase.');
      await dialog.getByRole('checkbox').check();
      await fill('x'.repeat(15), 'x'.repeat(15));
      await dialog.getByRole('button', { name: 'Set up' }).click();
      await lengthError.waitFor();
      await fill('x'.repeat(61), 'x'.repeat(61));
      await dialog.getByRole('button', { name: 'Set up' }).click();
      await lengthError.waitFor();
      await fill('y'.repeat(16), 'z'.repeat(16));
      await dialog.getByRole('button', { name: 'Set up' }).click();
      await dialog.locator('.session-error').filter({ hasNotText: 'Use 16 to 60' }).waitFor();
      // The warning must be ticked before setup continues.
      await dialog.getByRole('checkbox').uncheck();
      await fill('y'.repeat(16), 'y'.repeat(16));
      await dialog.getByRole('button', { name: 'Set up' }).click();
      assert.equal(await dialog.isVisible(), true);
      assert.equal(await dialog.getByRole('checkbox').evaluate((box) => box.validity.valueMissing), true);
      // The password-manager line is on its own line, bigger, bold and red.
      const styles = await dialog.evaluate((element) => {
        const note = element.querySelector('.password-manager-note');
        const warning = [...element.querySelectorAll('label')].find((label) => label.querySelector('input[type=checkbox]'));
        const style = getComputedStyle(note);
        return {
          text: note.textContent, weight: Number(style.fontWeight), size: parseFloat(style.fontSize),
          warningSize: parseFloat(getComputedStyle(warning).fontSize), color: style.color, display: style.display,
        };
      });
      assert.equal(styles.text, "It's recommended to use a password manager to save this passphrase.");
      assert.ok(styles.weight >= 700 && styles.size > styles.warningSize && styles.display === 'block', JSON.stringify(styles));
      const [red, green, blue] = styles.color.match(/\d+/g).map(Number);
      assert.ok(red > 150 && green < 80 && blue < 80, styles.color);
      await setup.test('SP1: the password-manager line is bold 15 px and #C62828 in both themes', async () => {
        const appearance = await dialog.locator('.password-manager-note').evaluate((note) => {
          const root = document.documentElement;
          const original = root.getAttribute('data-theme');
          try {
            return ['light', 'dark'].map((theme) => {
              root.dataset.theme = theme;
              const { color, fontSize, fontWeight } = getComputedStyle(note);
              return { color, fontSize, fontWeight };
            });
          } finally {
            if (original === null) root.removeAttribute('data-theme');
            else root.dataset.theme = original;
          }
        });
        const expected = { color: 'rgb(198, 40, 40)', fontSize: '15px', fontWeight: '700' };
        assert.deepEqual(appearance, [expected, expected]);
      });
      await dialog.getByRole('checkbox').check();
      await fill('p'.repeat(60), 'p'.repeat(60));
      await dialog.getByRole('button', { name: 'Set up' }).click();
      await dialog.waitFor({ state: 'hidden' });
      await settings.getByText('synthetic-sessions', { exact: true }).waitFor();
      // 16 characters are accepted by the same rules (60 was accepted just above).
      const sixteen = await settings.evaluate(async () => {
        const { validatePassphrase } = await import('/src/shared/session-crypto.js');
        validatePassphrase('p'.repeat(16), 'p'.repeat(16));
        return true;
      });
      assert.equal(sixteen, true);
    });

    await t.test('SM-01: five changes in one second reach the Current file within about a second', async () => {
      await until(async () => (await folderNames(settings)).some((name) => /^session_current_[0-9a-f]{4}\.arbora$/.test(name)),
        'the Current file appears when the folder is set');
      const colours = ['#111111', '#222222', '#333333', '#444444', '#555555'];
      // The five changes are sent from the page one after another, each waiting for the worker's
      // reply, as Settings does. Timing them in the page leaves out Playwright's own round trips,
      // which grow under machine load; lastChange is when the worker confirmed the fifth change.
      const { started, lastChange, replies } = await colourTreeFiveTimes(settings, colours);
      assert.deepEqual(replies, [true, true, true, true, true]);
      // SM-01: the five changes are made within about a second (1.5 s allows the message round trips)...
      assert.ok(lastChange - started < 1500, `The five changes took ${lastChange - started} ms.`);
      // ...and the Current file follows within about a second of the last one (1 s plus a 0.5 s margin).
      let updated = null;
      for (let tries = 0; tries < 60 && updated === null; tries += 1) {
        if ((await currentColour(settings)) === colours.at(-1)) updated = Date.now() - lastChange;
        else await new Promise((resolve) => setTimeout(resolve, 50));
      }
      assert.notEqual(updated, null, 'the Current file holds the fifth change');
      assert.ok(updated < 1500, `The Current file followed the last change after ${updated} ms.`);
      const document = await readCurrent(settings);
      assert.equal(document.info.fileType, 'current');
      assert.equal(document.info.scope, 'full');
      assert.equal((await folderNames(settings)).filter((name) => name.startsWith('session_current_')).length, 1);
      assert.equal(await colourTree(settings, marker), true);
      await until(async () => (await currentColour(settings)) === marker, 'the marker reaches the Current file');
    });

    await t.test('SM-02 and EN-03: six restarts keep 5 safety copies and never ask for the passphrase', async () => {
      // The first launch counts as a start too, so a copy may already exist before the first restart.
      const seen = (await sessionsInFolder(settings)).filter(({ type }) => type === 'auto').map(({ id }) => id);
      assert.ok(seen.length <= 1);
      for (let restarts = 1; restarts <= 6; restarts += 1) {
        context = await restart();
        settings = await openSettings(context);
        const expected = Math.min(seen.length + 1, 5);
        const copies = await until(async () => {
          const found = (await sessionsInFolder(settings)).filter(({ type }) => type === 'auto');
          return found.length === expected && found;
        }, `${expected} safety copies after restart ${restarts}`, 25_000);
        // Each restart adds one new copy; the oldest is the one replaced.
        const added = copies.filter(({ id }) => !seen.includes(id));
        assert.equal(added.length, 1);
        seen.push(added[0].id);
        assert.deepEqual(new Set(copies.map(({ id }) => id)), new Set(seen.slice(-5)));
        // EN-03: no passphrase asked, and the stored key is ready.
        assert.equal(await settings.getByRole('dialog').count(), 0);
        assert.equal(await settings.evaluate(async () => {
          const { openSessionStore } = await import('/src/shared/session-store.js');
          const store = await openSessionStore();
          try {
            return (await store.configuration()).configured;
          } finally {
            store.close();
          }
        }), true);
      }
      assert.equal((await folderNames(settings)).filter((name) => name.startsWith('session_auto_saved_')).length, 5);
      assert.equal((await readCurrent(settings)).info.fileType, 'current');
    });

    for (const source of ['Current file', 'newest safety copy']) {
      await t.test(`EC2: a broken live state is rebuilt from the ${source} and the panel says so`, async () => {
        assert.equal(await colourTree(settings, marker), true);
        await until(async () => (await currentColour(settings)) === marker, 'the marker is saved');
        if (source !== 'Current file') {
          await settings.evaluate(async () => {
            const directory = await (await navigator.storage.getDirectory()).getDirectoryHandle('synthetic-sessions');
            for await (const name of directory.keys()) if (name.startsWith('session_current_')) await directory.removeEntry(name);
          });
        }
        await breakLiveState(settings);
        context = await restart();
        const panel = await open(context, '/' + manifest.side_panel.default_path);
        await panel.locator('.message-bar [role="status"]')
          .getByText(/^Arbora restored your tree from \d{4}-\d{2}-\d{2} \d{2}:\d{2}\.$/).waitFor();
        assert.ok((await treeColours(panel)).includes(marker), 'The restored state keeps the Tree colour.');
        settings = await openSettings(context);
      });
    }
  });
});
