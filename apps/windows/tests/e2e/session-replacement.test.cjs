'use strict';

const assert = require('node:assert/strict');
const { browserTest, isArboraWorker, withExtension } = require('./harness.cjs');

const passphrase = 'Synthetic replacement passphrase';
const panelPath = '/src/panel/panel.html';
// NS5 / section B: the background tabs are synthetic web pages that the harness routes (no network), so they go
// through pending -> registering -> hibernated.
const webHost = 'https://arbora-replace.invalid/';
const webUrl = (marker) => webHost + marker;
// A routed synthetic page that keeps loading for 5 s after its navigation commits. It is a web page now: section B says
// only pending http/https tabs are hibernated (by background registering); a data: page opens loaded.
const slowUrl = webUrl('slow');
const slowBody = '<title>Synthetic Slow</title><script>const end = Date.now() + 5000; while (Date.now() < end);</script>';

async function until(read, ready, message, timeout = 12_000) {
  const deadline = Date.now() + timeout;
  do {
    const result = await read();
    if (ready(result)) return result;
    await new Promise((resolve) => setTimeout(resolve, 50));
  } while (Date.now() < deadline);
  assert.fail(message);
}

browserTest('SM-06, SM-07, SM-08 and LT8: replace all regular windows without quitting', async (t) => {
  await withExtension(async ({ browser, context, panel: firstPanel, worker: firstWorker, origin, installSettings }) => {
    await installSettings.close();
    await context.route(webHost + '**', (route) => route.fulfill({ contentType: 'text/html',
      body: route.request().url() === slowUrl ? slowBody : '<title>Synthetic page</title>' }));
    // Headless Chromium reports every tab as visible, so a pending placeholder would open its page by itself.
    // In Vivaldi a background tab is hidden (section B: the page loads when the tab is opened or registered).
    // Report the Arbora placeholder page as hidden, as a background tab is, so background registering does the work.
    await context.addInitScript(() => {
      if (location.protocol === 'chrome-extension:' && location.pathname.endsWith('/placeholder/placeholder.html')) {
        Object.defineProperty(Document.prototype, 'visibilityState', { get: () => 'hidden' });
      }
    });
    let panel = firstPanel;
    let worker = firstWorker;
    const fixture = await panel.evaluate(async ({ passphrase, slowUrl, webHost }) => {
      const { openSessionStore } = await import('/src/shared/session-store.js');
      const { createLiveState, createWindow, createTab, createTree } = await import('/src/shared/live-model.js');
      const store = await openSessionStore();
      const directory = await (await navigator.storage.getDirectory()).getDirectoryHandle('synthetic-sessions', { create: true });
      await store.setup(directory, { passphrase, repeat: passphrase, acknowledged: true });
      const state = createLiveState();
      const makeTab = (marker) => createTab({ url: /^(next-1|first-2)$/.test(marker) ? webHost + marker : 'about:blank#' + marker, title: 'Synthetic ' + marker });
      for (let index = 1; index <= 2; index++) {
        const window = createWindow();
        const first = makeTab('first-' + index);
        first.customName = 'Synthetic Alias ' + index;
        const next = makeTab('next-' + index);
        window.active = index === 1 ? first.id : next.id;
        window.trees[0].children.push(first, next);
        window.trees[0].expanded = index === 2;
        state.windows.push(window);
      }
      const closed = { ...makeTab('original-closed'), closedAt: '2026-11-27T01:00:00.000Z' };
      state.closed.expanded = false;
      state.closed.groups.push({ windowRef: state.windows[0].id, items: [closed], expanded: false });
      await store.saveNamed(state, { name: 'Synthetic Replacement' });
      const window = createWindow();
      const tree = createTree('Synthetic Restored Tree');
      tree.color = '#345678';
      tree.iconId = 'star';
      tree.children.push(makeTab('tree-only'));
      window.trees.push(tree);
      await store.saveNamed({ windows: [window] }, { name: 'Synthetic Tree Only', scope: 'tree' });
      const slowWindow = createWindow();
      const slowFirst = makeTab('slow-first');
      slowWindow.active = slowFirst.id;
      slowWindow.trees[0].children.push(slowFirst, createTab({ url: slowUrl, title: 'Synthetic Slow' }));
      await store.saveNamed({ windows: [slowWindow] }, { name: 'Synthetic Slow', scope: 'window' });
      const counts = (await store.checkFolder()).sessions.filter(({ info }) => info.fileType === 'auto').length;
      store.close();
      return { counts };
    }, { passphrase, slowUrl, webHost });

    const browserWindows = () => worker.evaluate(() => chrome.windows.getAll({ populate: true, windowTypes: ['normal'] }));
    const live = () => worker.evaluate(() => new Promise((resolve, reject) => {
      const db = indexedDB.open('arbora');
      db.onerror = () => reject(db.error);
      db.onsuccess = () => {
        const request = db.result.transaction('live-state').objectStore('live-state').get('current');
        request.onerror = () => reject(request.error);
        request.onsuccess = () => { db.result.close(); resolve(request.result); };
      };
    }));
    const readFolderAutos = () => panel.evaluate(async () => {
      const { openSessionStore } = await import('/src/shared/session-store.js');
      const store = await openSessionStore();
      try {
        const listed = (await store.checkFolder()).sessions.filter(({ info }) => info.fileType === 'auto');
        return await Promise.all(listed.map(({ filename }) => store.readListedSession(filename)));
      } finally {
        store.close();
      }
    });
    const openPanel = async (windowId) => {
      const known = new Set(context.pages());
      await worker.evaluate(({ windowId, url }) => chrome.tabs.create({ windowId, url }), { windowId, url: origin + panelPath });
      const opened = await until(async () => context.pages().find((p) => p.url().startsWith(origin + panelPath) && !known.has(p)), Boolean,
        'The panel page should open.');
      await opened.waitForURL(origin + panelPath);
      await opened.getByRole('button', { name: 'New Tree', exact: true }).waitFor();
      return opened;
    };
    const confirm = (name = 'Synthetic Replacement') => panel.getByRole('dialog', { name: `Replace all open windows with ${name}?`, exact: true });
    const sessionRow = (label) => panel.locator('.session-entry').filter({ has: panel.getByText(label, { exact: true }) });
    const nativeUrl = (tab) => tab.pendingUrl || tab.url;

    const old = await worker.evaluate(async (browser) => {
      await chrome.windows.create({ url: 'about:blank#old-window', focused: false });
      const ids = (await chrome.windows.getAll({ windowTypes: ['normal'] })).map(({ id }) => id);
      self.replacementTrace = [];
      chrome.windows.onCreated.addListener(({ id }) => self.replacementTrace.push(['create', id]));
      chrome.windows.onRemoved.addListener((id) => self.replacementTrace.push(['remove', id]));
      const discard = chrome.tabs.discard;
      self.discardRequests = [];
      self.discardAttempts = {};
      chrome.tabs.discard = async (id) => {
        // #154: the first discard of every tab fails; Arbora must retry.
        self.discardAttempts[id] = (self.discardAttempts[id] ?? 0) + 1;
        if (self.discardAttempts[id] === 1) throw new Error('Synthetic first discard failure');
        const tab = await chrome.tabs.get(id);
        // The Playwright Chromium build on Windows can crash in native discard.
        // LT8 runs the real API in Vivaldi. In Chromium verify every requested native ID.
        const result = browser === 'vivaldi' ? await discard(id) : { ...tab, discarded: true };
        self.discardRequests.push({ id: result.id, active: tab.active, status: tab.status });
        return result;
      };
      return ids;
    }, browser);
    await panel.getByRole('button', { name: 'Session Management' }).click();

    await t.test('FI11: if the replacement safety write fails nothing closes', async () => {
      await worker.evaluate(() => {
        const prototype = FileSystemFileHandle.prototype;
        self.realWritable = prototype.createWritable;
        prototype.createWritable = function (options) {
          if (this.name.startsWith('session_auto_saved_')) throw new DOMException('Synthetic write denied', 'NotAllowedError');
          return self.realWritable.call(this, options);
        };
      });
      try {
        await sessionRow('Synthetic Replacement').dblclick();
        await confirm().getByRole('button', { name: 'Replace' }).click();
        await panel.getByText(/Arbora couldn't save what's open, so the session wasn't opened/).waitFor();
        assert.deepEqual((await browserWindows()).map(({ id }) => id).sort(), old.slice().sort());
      } finally {
        await worker.evaluate(() => { FileSystemFileHandle.prototype.createWritable = self.realWritable; });
      }
    });

    await t.test('SM-06 / LT8: confirm, save, create bridge, close old windows, load hibernated tabs, close bridge', async () => {
      await sessionRow('Synthetic Replacement').dblclick();
      const dialog = confirm();
      await dialog.getByText(/will be saved and can be restored/).waitFor();
      assert.doesNotMatch(await dialog.getByRole('button', { name: 'Replace' }).getAttribute('class'), /destructive/);
      const closed = panel.waitForEvent('close', { timeout: 12_000 });
      await dialog.getByRole('button', { name: 'Replace' }).click({ noWaitAfter: true });
      await closed;
      worker = context.serviceWorkers().find(isArboraWorker) ?? worker;
      // Section A: "if no open window matches, a temporary blank window keeps Vivaldi open". No open window holds a
      // saved tab here, so the old windows close, the two saved windows open and the temporary window goes last.
      const restored = await until(browserWindows, (windows) => windows.length === 2 && windows.every(({ id, tabs }) =>
        !old.includes(id) && tabs.length === 2),
      'Both replacement windows should have two native tabs and the temporary window should be gone.');
      const state = await until(live, (state) => state?.closed.groups[0]?.items[0]?.url === 'about:blank#original-closed',
        'The saved Closed section should replace the live Closed section.');
      await until(() => worker.evaluate(() => self.replacementTrace), (trace) =>
        trace.at(-1)?.[0] === 'remove' && trace.at(-1)[1] === trace[0][1], 'The bridge must close after loading.');
      const trace = await worker.evaluate(() => self.replacementTrace);
      const [bridgeAction, bridgeId] = trace[0];
      assert.equal(bridgeAction, 'create');
      const startLoad = trace.findIndex(([kind, id]) => kind === 'create' && id !== bridgeId);
      for (const id of old) {
        const removed = trace.findIndex(([kind, nativeId]) => kind === 'remove' && nativeId === id);
        assert.ok(removed > 0 && removed < startLoad);
      }
      assert.deepEqual(trace.at(-1), ['remove', bridgeId]);
      restored.sort((a, b) => nativeUrl(a.tabs[0]).localeCompare(nativeUrl(b.tabs[0])));
      // Section B: "each pending tab loads its page, is hibernated once Vivaldi records it"; section A: "then
      // checked, with one retry". Wait (bounded) for both background web tabs to be hibernated by registering.
      const backgroundIds = restored.map(({ tabs }) => tabs[1].id).sort();
      const requested = await until(() => worker.evaluate(() => self.discardRequests), (requests) =>
        requests.length >= backgroundIds.length, 'Background registering should hibernate both background web tabs.', 40_000);
      assert.deepEqual(requested.map(({ id }) => id).sort(), backgroundIds);
      assert.ok(requested.every(({ active }) => !active));
      // #154: each background tab failed its first discard, was retried once and ended up discarded.
      const attempts = await worker.evaluate(() => self.discardAttempts);
      assert.deepEqual(Object.values(attempts), requested.map(() => 2));
      // The background tabs were pending placeholders at first; read them again now that their pages are recorded.
      const settled = (await until(browserWindows, (windows) => windows.every(({ tabs }) => nativeUrl(tabs[1]).startsWith(webHost)),
        'The background tabs should show their saved web pages.', 40_000))
        .sort((a, b) => nativeUrl(a.tabs[0]).localeCompare(nativeUrl(b.tabs[0])));
      for (const [index, window] of settled.entries()) {
        const [first, next] = window.tabs;
        assert.equal(nativeUrl(first), index === 0 ? 'about:blank#first-1' : 'about:blank#next-2');
        assert.equal(first.active, true);
        assert.equal(first.discarded, false);
        assert.equal(nativeUrl(next), index === 0 ? webUrl('next-1') : webUrl('first-2'));
        if (browser === 'vivaldi') await until(browserWindows, (windows) => windows.every(({ tabs }) => tabs[1].discarded),
          'Vivaldi should report the background web tabs as hibernated.', 40_000);
      }
      assert.equal(state.closed.expanded, false);
      assert.equal(state.closed.groups.length, 1);
      assert.equal(state.closed.groups[0].expanded, false);
      assert.deepEqual(state.windows.map(({ trees }) => trees[0].expanded), [false, true]);
      assert.equal(state.windows[0].trees[0].children[0].customName, 'Synthetic Alias 1');
      assert.deepEqual(state.windows[1].trees[0].children.map(({ url }) => url), [webUrl('first-2'), 'about:blank#next-2']);
      assert.equal(state.windows[1].active, state.windows[1].trees[0].children[1].id);
      t.diagnostic(`LT8 in ${browser}: bridge created before all old windows closed, two saved windows loaded, then bridge closed.`);
      panel = await openPanel(restored[0].id);
      const auto = await readFolderAutos();
      assert.equal(auto.length, fixture.counts + 1);
      const saved = auto.find(({ trees }) => trees.windows.some(({ trees }) => trees.some(({ children }) =>
        children.some(({ url }) => url === 'about:blank#old-window'))));
      assert.equal(saved.trees.windows.length, 2);
      assert.ok(saved.closed);
    });

    await t.test('SM-07 and SM-08: Auto Save off gives a red confirmation and a Tree session replaces Closed', async () => {
      await panel.getByRole('button', { name: 'Session Management' }).click();
      await panel.getByRole('checkbox', { name: 'Auto Save Sessions' }).uncheck();
      const before = await browserWindows();
      await sessionRow('Synthetic Tree Only').click({ button: 'right' });
      await panel.locator('.context-menu').getByRole('button', { name: 'Open', exact: true }).click();
      const dialog = confirm('Synthetic Tree Only');
      await dialog.getByText(/won't be saved, because Auto Save Sessions is off/).waitFor();
      const replace = dialog.getByRole('button', { name: 'Replace' });
      assert.match(await replace.getAttribute('class'), /destructive/);
      const closed = panel.waitForEvent('close', { timeout: 12_000 });
      await replace.click({ noWaitAfter: true });
      await closed;
      const [window] = await until(browserWindows, (windows) => windows.length === 1 &&
        !before.some(({ id }) => id === windows[0].id) && nativeUrl(windows[0].tabs[0]) === 'about:blank#tree-only',
      'A Tree session must replace the previous two windows with one.');
      const state = await until(live, (state) => state?.windows[0]?.trees[1]?.name === 'Synthetic Restored Tree',
        'The named Tree must be written to the live state.');
      assert.deepEqual(state.closed.groups, []);
      assert.deepEqual(state.windows[0].trees.map(({ name }) => name), ['Default', 'Synthetic Restored Tree']);
      assert.equal(state.windows[0].trees[1].color, '#345678');
      assert.equal(state.windows[0].trees[1].iconId, 'star');
      panel = await openPanel(window.id);
      assert.equal((await readFolderAutos()).length, fixture.counts + 1);
      await panel.getByRole('button', { name: 'Session Management' }).click();
      assert.equal(await panel.getByRole('checkbox', { name: 'Auto Save Sessions' }).isChecked(), false);
      await sessionRow('Synthetic Tree Only').waitFor();
    });

    await t.test('NS5 / SM-06: a background tab whose page is still loading is hibernated, not left loaded', async () => {
      await worker.evaluate(() => { self.discardRequests = []; });
      await panel.getByRole('button', { name: 'Session Management' }).click();
      await sessionRow('Synthetic Slow').dblclick();
      const closed = panel.waitForEvent('close', { timeout: 12_000 });
      await confirm('Synthetic Slow').getByRole('button', { name: 'Replace' }).click({ noWaitAfter: true });
      await closed;
      const [window] = await until(browserWindows, (windows) => windows.length === 1 && windows[0].tabs.length === 2 &&
        nativeUrl(windows[0].tabs[1]) === slowUrl, 'The slow session should open one window with two tabs.', 30_000);
      const slow = window.tabs[1];
      const requested = await until(() => worker.evaluate(() => self.discardRequests), (requests) =>
        requests.some(({ id }) => id === slow.id), 'The slow background tab must be hibernated while its page still loads.', 30_000);
      // The discard came while the page was still loading, well inside its 5 s (the old wait gave up after 2 s).
      assert.deepEqual(requested.map(({ id, status }) => [id, status]), [[slow.id, 'loading']]);
      assert.equal(window.tabs[0].active, true);
      if (browser === 'vivaldi') {
        await until(browserWindows, (windows) => windows[0].tabs[1].discarded, 'Vivaldi should report the slow tab as hibernated.');
      }
      const notice = await worker.evaluate(async () => (await chrome.storage.local.get('sessionReplacementNotice')).sessionReplacementNotice);
      assert.equal(notice, undefined);
    });
  });
});
