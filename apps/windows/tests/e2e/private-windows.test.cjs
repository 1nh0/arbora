'use strict';

const assert = require('node:assert/strict');
const { withDeadline } = require('./browser-cleanup.cjs');
const { arboraWorker, browserTest, extensionHost, extensionOrigin, withProfile } = require('./harness.cjs');

const panelPath = '/src/panel/panel.html';
const regularUrl = 'data:text/html,<title>Synthetic Normal Source</title>';
const privateUrl = 'data:text/html,<title>Synthetic Private Target</title>';
const passphrase = 'Synthetic private test passphrase';

async function until(read, matches) {
  const deadline = Date.now() + 8000;
  do {
    const result = await read();
    if (matches(result)) return result;
    await new Promise((resolve) => setTimeout(resolve, 50));
  } while (Date.now() < deadline);
  assert.fail('Private-window browser state did not settle.');
}

async function openPanel(context, origin) {
  const page = await context.newPage();
  // Chromium unloads the extension when its incognito permission changes.
  await until(async () => {
    try {
      await page.goto(origin + panelPath, { timeout: 5000 });
      return true;
    } catch (error) {
      if (!error.message.includes('ERR_BLOCKED_BY_CLIENT')) throw error;
      return false;
    }
  }, Boolean);
  await page.locator('#new-tree:enabled').waitFor();
  return page;
}

// The browser's own local extension manager toggles the permission in the disposable profile.
async function allowPrivate(context, extensionId) {
  const settings = await context.newPage();
  try {
    await settings.goto(`chrome://extensions/?id=${extensionId}`);
    // The permission change reloads the unpacked extension, which requires Developer mode.
    await settings.evaluate(() => chrome.developerPrivate.updateProfileConfiguration({ inDeveloperMode: true }));
    await settings.locator('extensions-detail-view #allow-incognito cr-toggle').click({ timeout: 5000 });
  } finally {
    await settings.close();
  }
}

// Playwright does not expose Chrome's native side-panel target as a Page.
async function withNativePanel(context, controls, windowId, check) {
  const cdp = await context.newCDPSession(controls);
  const targets = async () => (await cdp.send('Target.getTargets')).targetInfos;
  let sessionId;
  try {
    const existing = new Set((await targets()).map(({ targetId }) => targetId));
    await controls.evaluate((windowId) => {
      const button = document.createElement('button');
      button.textContent = 'Open synthetic test panel';
      button.addEventListener('click', () => { window.panelOpening = chrome.sidePanel.open({ windowId }); });
      document.body.prepend(button);
    }, windowId);
    await controls.getByRole('button', { name: 'Open synthetic test panel' }).click();
    await controls.evaluate(() => window.panelOpening);
    const { targetId } = await until(async () => (await targets()).find((target) =>
      target.url === controls.url() && !existing.has(target.targetId)), Boolean);
    ({ sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: false }));
    let nextId = 0;
    await check(async (read) => {
      const id = ++nextId;
      let receive;
      const response = new Promise((resolve) => {
        receive = ({ sessionId: sender, message }) => {
          if (sender !== sessionId) return;
          const reply = JSON.parse(message);
          if (reply.id === id) resolve(reply);
        };
      });
      cdp.on('Target.receivedMessageFromTarget', receive);
      try {
        await cdp.send('Target.sendMessageToTarget', { sessionId, message: JSON.stringify({
          id, method: 'Runtime.evaluate', params: { expression: `(${read})()`, awaitPromise: true, returnByValue: true },
        }) });
        const { result, error } = await withDeadline(response, 5000, 'Private side panel did not answer.');
        assert.equal(error, undefined);
        assert.equal(result.exceptionDetails, undefined, result.exceptionDetails?.exception?.description);
        return result.result.value;
      } finally { cdp.off('Target.receivedMessageFromTarget', receive); }
    });
  } finally {
    if (sessionId) await cdp.send('Target.detachFromTarget', { sessionId }).catch(() => {});
    await cdp.detach();
    await controls.getByRole('button', { name: 'Open synthetic test panel' }).evaluate((button) => button.remove());
  }
}

browserTest('PW-01–PW-04, PW-06–PW-09 and RM-02: Chromium private panel, lifecycle and copying', async () => {
  await withProfile(async (context, browser, { restart }) => {
    const origin = await extensionHost(context);
    const routeRequests = (context) => context.route('**/*', (route) => extensionOrigin(route.request().url()) === origin ||
      route.request().url().startsWith('chrome://extensions/')
      ? route.continue() : route.abort());
    await routeRequests(context);
    let panel = await openPanel(context, origin);
    const permission = () => panel.evaluate(() => chrome.extension.isAllowedIncognitoAccess());
    const normalTab = () => panel.evaluate(async (url) => {
      const { id: windowId } = await chrome.windows.getCurrent();
      return chrome.tabs.create({ windowId, url, active: false });
    }, regularUrl);
    const openMenu = () => panel.locator('#trees .row-tab').filter({ hasText: 'Synthetic Normal Source' }).first().click({ button: 'right' });
    const menuItem = () => panel.getByRole('button', { name: 'Open in Private Window', exact: true });
    const privateRecord = () => panel.evaluate(async () => (await chrome.storage.session.get('privateTreeState')).privateTreeState);
    const openEditor = async () => {
      await panel.getByRole('button', { name: 'Session Management' }).click();
      await panel.locator('.session-entry').filter({ hasText: 'Synthetic Private Copy Fixture' }).click();
      await panel.getByRole('button', { name: 'Edit Session' }).click();
      await panel.locator('#session-editor .row-tab').click({ button: 'right' });
      await panel.getByRole('button', { name: 'Open Link', exact: true }).click();
      return panel.getByRole('button', { name: 'Open in New Private Window', exact: true });
    };
    const fixture = await panel.evaluate(async ({ url, passphrase }) => {
      const { openSessionStore } = await import('/src/shared/session-store.js');
      const { createLiveState, createWindow, createTab } = await import('/src/shared/live-model.js');
      const store = await openSessionStore();
      try {
        const directory = await (await navigator.storage.getDirectory()).getDirectoryHandle('synthetic-sessions', { create: true });
        await store.setup(directory, { passphrase, repeat: passphrase, acknowledged: true });
        const state = createLiveState();
        const window = createWindow();
        const tab = createTab({ url, title: 'Synthetic Normal Source', active: true });
        // #331: a new window and Tree start collapsed; this saved session was saved with them open.
        window.expanded = window.trees[0].expanded = true;
        window.trees[0].children.push(tab);
        window.active = tab.id;
        state.windows.push(window);
        return await store.saveNamed(state, { name: 'Synthetic Private Copy Fixture' });
      } finally { store.close(); }
    }, { url: regularUrl, passphrase });
    assert.equal(await permission(), false);
    assert.equal(await panel.evaluate((url) => chrome.windows.create({ incognito: true, url }), privateUrl), null);
    assert.equal(await panel.evaluate(async () => (await chrome.windows.getAll()).some(({ incognito }) => incognito)), false);
    assert.equal(await panel.getByText(/allow in private|incognito access/i).count(), 0);
    await normalTab();
    await openMenu();
    assert.equal(await menuItem().count(), 0);
    await panel.keyboard.press('Escape');
    assert.equal(await (await openEditor()).count(), 0);
    await panel.keyboard.press('Escape');
    await panel.getByRole('button', { name: 'Back', exact: true }).click();
    assert.equal(await privateRecord(), undefined);

    const extensionId = new URL(panel.url()).host;
    await allowPrivate(context, extensionId);
    panel = await openPanel(context, origin);
    assert.equal(await permission(), true, `${browser} did not allow private extension access`);
    const other = await panel.evaluate(async () => (await chrome.windows.getAll()).find(({ incognito }) => incognito));
    assert.ok(other?.incognito);
    await panel.evaluate(() => chrome.windows.create({ url: 'about:blank#synthetic-second-normal', focused: false }));
    const original = await normalTab();
    await openMenu();
    await menuItem().click();
    const hasUrl = (window, url) => window?.trees[0].children.some((tab) => tab.url === url);
    const record = await until(privateRecord, (value) => value?.state.windows.length === 2 &&
      value.state.windows.some((window) => hasUrl(window, regularUrl)));
    const copied = record.state.windows.find((window) => hasUrl(window, regularUrl));
    assert.equal(copied.trees[0].name, 'Default');
    assert.equal(copied.trees[0].children[0].unread, false);
    assert.equal(await panel.evaluate((id) => chrome.tabs.get(id).then(({ incognito }) => incognito), original.id), false);
    assert.equal(await panel.locator('#trees .row-tab').filter({ hasText: 'Synthetic Private Target' }).count(), 0);
    await withNativePanel(context, panel, other.id, async (evaluate) => {
      await until(() => evaluate(() => document.querySelectorAll('#trees .cards[data-window-id]').length), (count) => count === 2);
      const layout = await evaluate(async () => ({
        window: (await chrome.windows.getCurrent()).id,
        headings: [...document.querySelectorAll('#trees .section-title')].map((label) => label.textContent),
        visible: ['#new-tree', '#jump-active', '#search', '#settings', '.view-switcher', '#sessions']
          .filter((selector) => document.querySelector(selector).checkVisibility()),
        titles: [...document.querySelectorAll('#trees .cards .row-tab .row-title')].map((label) => label.textContent),
      }));
      assert.equal(layout.window, other.id);
      assert.deepEqual(layout.headings.slice(0, 3), ['Trees', 'Window 1 (this window)', 'Window 2']);
      assert.ok(layout.headings.every((title) => title !== 'Closed' && title !== 'Synced Tabs'));
      assert.deepEqual(layout.visible, ['#new-tree', '#jump-active', '#search']);
      assert.deepEqual(layout.titles.sort(), ['Synthetic Normal Source', 'Synthetic Private Target']);

      const menu = await evaluate(() => {
        document.querySelector('#trees .trees-section .panel-section > .section-header').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true }));
        return [...document.querySelectorAll('.context-menu button')].map((button) => button.textContent);
      });
      assert.deepEqual(menu, ['Rename', 'Expand All Folders', 'Collapse All Folders']);
      const rename = await evaluate(() => {
        document.querySelector('.context-menu [aria-keyshortcuts="R"]').click();
        const input = document.querySelector('.inline-rename');
        const before = input.value;
        input.value = 'Synthetic Private Window';
        input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
        return before;
      });
      assert.equal(rename, 'Window 1');
      await until(() => evaluate(() => document.querySelector('#trees .trees-section .panel-section .section-title').textContent),
        (title) => title === 'Synthetic Private Window (this window)');
      await until(privateRecord, (value) => value?.state.windows[0]?.name === 'Synthetic Private Window');
      const treesMenu = await evaluate(() => {
        document.querySelector('#trees .trees-section > .section-header').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true }));
        return [...document.querySelectorAll('.context-menu button')].map((button) => button.textContent);
      });
      assert.deepEqual(treesMenu, ['Expand All Folders', 'Collapse All Folders']);
      const pickerWindows = await evaluate(() => {
        document.querySelector('#trees .row-tab .row-title').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true }));
        [...document.querySelectorAll('.context-menu button')].find((button) => button.textContent === 'Move to Folder').click();
        const ids = [...document.querySelectorAll('.move-destinations .cards')].map((cards) => cards.dataset.windowId);
        document.querySelector('dialog.move-picker').close();
        return ids;
      });
      assert.deepEqual(pickerWindows, record.state.windows.map(({ id }) => id));

      // PW10 (decision on #90): no icon/colour picker in private panels; Trees keep the default icon and colour.
      const appearance = await evaluate(async () => {
        const tree = document.querySelector('#trees .row-tree');
        const icon = tree.querySelector('img');
        const label = tree.querySelector('.row-title');
        const hadButton = Boolean(document.querySelector('.tree-appearance-button') || icon.closest('button'));
        icon.click();
        tree.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true }));
        const items = [...document.querySelectorAll('.context-menu button')].map((button) => button.textContent);
        document.querySelector('.context-menu')?.hidePopover?.();
        return {
          hadButton, items, dialogs: document.querySelectorAll('dialog[open]').length,
          color: label.style.getPropertyValue('--tree-color'), icon: icon.getAttribute('src'),
        };
      });
      assert.equal(appearance.hadButton, false);
      assert.equal(appearance.dialogs, 0);
      assert.equal(appearance.color, '');
      assert.ok(appearance.items.length > 0, 'the private Tree context menu did not open');
      assert.ok(!appearance.items.some((text) => /icon|colou?r/i.test(text)), appearance.items.join(', '));
      const stored = (await privateRecord()).state.windows[0].trees[0];
      assert.deepEqual([stored.iconId, stored.color], [null, null]);

      await evaluate(() => {
        const search = document.querySelector('#search');
        search.value = 'synthetic private target';
        search.dispatchEvent(new Event('input', { bubbles: true }));
      });
      const shown = await until(() => evaluate(() =>
        [...document.querySelectorAll('#trees .cards .row-tab .row-title')].map((label) => label.textContent)),
      (titles) => titles.length === 1);
      assert.deepEqual(shown, ['Synthetic Private Target']);

      await evaluate(() => document.querySelector('#clear-search').click());
      const viewTitles = () => evaluate(() => Object.fromEntries(['unread', 'duplicate'].map((view) => [view,
        [...document.querySelectorAll(`#trees [data-tab-view="${view}"] .row-tab .row-title`)]
          .map((label) => label.textContent),
      ])));
      assert.deepEqual(await viewTitles(), { unread: [], duplicate: [] });
      const extra = await panel.evaluate(({ windowId, url }) => chrome.tabs.create({ windowId, url, active: false }),
        { windowId: other.id, url: privateUrl });
      const views = await until(viewTitles, ({ unread, duplicate }) => unread[0] === 'Synthetic Private Target' &&
        duplicate.length === 2 && duplicate.every((title) => title === 'Synthetic Private Target'));
      assert.deepEqual(views.unread, ['Synthetic Private Target']);
      assert.deepEqual(views.duplicate, ['Synthetic Private Target', 'Synthetic Private Target']);
      await panel.evaluate(() => chrome.storage.local.set({ views: { unread: false, duplicate: false } }));
      await until(viewTitles, ({ unread, duplicate }) => !unread.length && !duplicate.length);
      await panel.evaluate((id) => chrome.tabs.remove(id), extra.id);
    });
    await (await openEditor()).click();
    await until(privateRecord, (value) => value?.state.windows.length === 3 &&
      hasUrl(value.state.windows[2], regularUrl));
    await panel.getByRole('button', { name: 'Back', exact: true }).click();

    const normalOnDisk = await panel.evaluate(async () => {
      const { openDatabase, runTransaction } = await import('/src/shared/indexed-db.js');
      const db = await openDatabase('arbora', 1);
      try {
        return await runTransaction(db, 'live-state', 'readonly', (tx) => tx.objectStore('live-state').get('current'));
      } finally { db.close(); }
    });
    assert.ok(!JSON.stringify(normalOnDisk).includes('Synthetic Private Target'));
    assert.ok(!JSON.stringify(normalOnDisk).includes('Synthetic Private Window'));
    assert.equal(await panel.evaluate((id) => chrome.tabs.get(id).then(({ id }) => id), original.id), original.id);

    await panel.getByRole('button', { name: 'New Session', exact: true }).click();
    const dialog = panel.getByRole('dialog', { name: 'Save Open Tabs as Session' });
    assert.equal(await dialog.getByRole('radio', { name: 'All Windows' }).isChecked(), true);
    await dialog.getByLabel('Session Name').fill('Synthetic Full Private Check');
    await dialog.getByLabel('Session Name').press('Enter');
    await panel.locator('.session-entry').filter({ hasText: 'Synthetic Full Private Check' }).waitFor();
    const privateBeforeOpen = (await privateRecord()).bindings.windows;
    const worker = await arboraWorker(context);
    const replacement = panel.locator('.session-entry').filter({ hasText: 'Synthetic Private Copy Fixture' });
    await replacement.dblclick();
    await Promise.all([
      panel.waitForEvent('close', { timeout: 8000 }),
      panel.getByRole('dialog', { name: 'Replace all open windows with Synthetic Private Copy Fixture?' })
        .getByRole('button', { name: 'Replace', exact: true }).click({ noWaitAfter: true }),
    ]);
    await until(() => worker.evaluate(async () => (await chrome.windows.getAll({ populate: true, windowTypes: ['normal'] }))
      .filter(({ incognito }) => !incognito)), (windows) => windows.length === 1 && windows[0].tabs[0].url === regularUrl);
    panel = await openPanel(context, origin);
    assert.deepEqual((await privateRecord()).bindings.windows, privateBeforeOpen);
    const documents = await until(() => panel.evaluate(async (fixture) => {
      const { openSessionStore } = await import('/src/shared/session-store.js');
      const store = await openSessionStore();
      try {
        const { directory } = await store.configuration();
        const files = [];
        for await (const name of directory.keys()) if (name.endsWith('.arbora')) files.push(name);
        return await Promise.all(files.filter((name) => name !== fixture).map((name) => store.openFile(name)));
      } finally { store.close(); }
    }, fixture), (files) => ['named', 'current', 'auto'].every((kind) =>
      files.some((file) => file.info.fileType === kind)));
    assert.ok(documents.every((document) => !JSON.stringify(document).includes('Synthetic Private Target')));
    assert.ok(documents.every((document) => !JSON.stringify(document).includes('Synthetic Private Window')));

    assert.ok(privateBeforeOpen.some(([id]) => id === other.id));
    await panel.evaluate((bindings) => Promise.all(bindings.map(([id]) => chrome.windows.remove(id))), privateBeforeOpen);
    await until(privateRecord, (value) => value === undefined);
    await panel.evaluate((url) => chrome.windows.create({ url, incognito: true }), privateUrl);
    const fresh = await until(privateRecord, (value) => hasUrl(value?.state.windows[0], privateUrl));
    assert.equal(fresh.state.windows[0].name, undefined);
    const [freshTree] = fresh.state.windows[0].trees;
    assert.equal(freshTree.iconId, null);
    assert.equal(freshTree.color, null);
    assert.equal(freshTree.children.length, 1);
    context = await restart();
    await routeRequests(context);
    panel = await openPanel(context, origin);
    assert.equal(await privateRecord(), undefined);
  });
});
