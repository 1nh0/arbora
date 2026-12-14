'use strict';

const assert = require('node:assert/strict');
const { isDeepStrictEqual } = require('node:util');
const { arboraWorker, browserTest, withBrowser } = require('./harness.cjs');
const { expandAll } = require('./expansion.cjs');
const movingChecks = require('./moving-checks.cjs');

const panelPath = '/src/panel/panel.html';

browserTest('clicks and activation in a disposable profile', async (t) => {
  await withBrowser(async ({ context, origin }) => {
    const panel = await context.newPage();
    await panel.addInitScript(() => {
      const scroll = Element.prototype.scrollIntoView;
      Element.prototype.scrollIntoView = function (options) {
        document.body.dataset.revealedTabId = this.dataset.itemId;
        scroll.call(this, options);
      };
    });
    await panel.setViewportSize({ width: 350, height: 320 });
    await panel.goto(origin + panelPath);
    await panel.locator('#new-tree:enabled').waitFor();
    const worker = await arboraWorker(context, (candidate) => candidate.url().startsWith(origin));
    // Record what the worker asks the browser to do; hibernate and reload are only recorded.
    await worker.evaluate(() => {
      globalThis.recorded = [];
      for (const [area, name] of [['tabs', 'discard'], ['tabs', 'reload'], ['windows', 'update']]) {
        const original = chrome[area][name].bind(chrome[area]);
        chrome[area][name] = (...args) => {
          recorded.push(name);
          return name === 'update' ? original(...args) : Promise.resolve();
        };
      }
    });
    const calls = () => worker.evaluate(() => recorded.splice(0));
    const seen = () => worker.evaluate(() => [...recorded]);

    const row = (id) => panel.locator(`.cards [data-item-id="${id}"]`);
    const newTab = async (url) => {
      const tab = await panel.evaluate((url) => chrome.tabs.create({ url, active: false }), url);
      return { tab, id: await bindingId(panel, tab.id) };
    };
    const defaultTree = await eventually(() => panel.locator('.row-tree').first().getAttribute('data-item-id'), Boolean);
    const folderId = await newFolder(panel, defaultTree);
    // #331: the window, Default Tree and new folder start collapsed; these checks start from open rows.
    await expandAll(panel);
    const move = (tabId, parentId) => arboraAction(panel, { type: 'move', tabId, parentId, index: 0 });
    const expanded = (id) => panel.locator(`[data-children-of="${id}"]`).evaluate((node) => !node.hidden);

    await t.test('CA-05: single-click on a folder selects it only; its triangle expands and collapses', async () => {
      const folder = row(folderId);
      await folder.locator('.row-title').click();
      await eventually(() => folder.evaluate((node) => node.classList.contains('row-selected')), true);
      assert.equal(await expanded(folderId), true);
      await folder.locator('.row-title').click();
      assert.equal(await expanded(folderId), true, 'a second click still does not collapse it');
      await folder.locator('.triangle').click();
      assert.equal(await expanded(folderId), false);
      await folder.locator('.triangle').click();
      assert.equal(await expanded(folderId), true);
    });

    await t.test('CA4: double-click renames a single tab and does nothing on the Default Tree', async () => {
      const { id } = await newTab('about:blank#rename-me');
      await row(id).dblclick();
      await panel.locator('.inline-rename').waitFor();
      await panel.locator('.inline-rename').press('Escape');
      await row(defaultTree).locator('.row-title').dblclick();
      assert.equal(await panel.locator('.inline-rename').count(), 0, 'DT4: the Default Tree has no rename');
    });

    await t.test('CA-02: a tab activated in the tab bar expands its folders and scrolls into view', async () => {
      const { tab, id } = await newTab('about:blank#reveal-me');
      await move(id, folderId);
      await panel.locator(`[data-item-id="${folderId}"] .triangle`).click();
      await eventually(() => expanded(folderId), false);
      await panel.evaluate((id) => chrome.tabs.update(id, { active: true }), tab.id);
      await eventually(() => expanded(folderId), true);
      await eventually(() => panel.locator('body').getAttribute('data-revealed-tab-id'), id);
      await eventually(() => row(id).evaluate((node) => node.classList.contains('row-active')), true);
    });

    await t.test('CA-03: Jump to active tab scrolls back, opening what hides it', async () => {
      const active = await panel.locator('.cards .row-active').getAttribute('data-item-id');
      const rows = panel.locator('.cards .row-tab');
      const before = await rows.count();
      const fillers = [];
      try {
        // A native tabs.create acknowledgement can precede the worker's queued tree update.
        // Let the panel render each filler before creating the next one.
        for (let index = 0; index < 25; index++) {
          const { tab, id } = await newTab('about:blank#scroll-' + index);
          fillers.push(tab.id);
          await row(id).waitFor({ state: 'attached' });
        }
        assert.equal(await rows.count(), before + 25);
        await panel.locator(`[data-item-id="${folderId}"] .triangle`).click();
        await eventually(() => expanded(folderId), false);
        const inView = () => panel.evaluate((id) => {
          const row = document.querySelector(`.cards [data-item-id="${id}"]`);
          if (!row?.getClientRects().length) return false;
          const box = row.getBoundingClientRect();
          const view = document.querySelector('.panel-scroll').getBoundingClientRect();
          return box.top >= view.top && box.bottom <= view.bottom;
        }, active);
        const scrollArea = panel.locator('.panel-scroll');
        await scrollArea.evaluate((node) => { node.scrollTop = node.scrollHeight; });
        await eventually(() => scrollArea.evaluate((node) =>
          node.scrollTop > 0 && Math.abs(node.scrollHeight - node.clientHeight - node.scrollTop) <= 1), true);
        assert.equal(await inView(), false);
        await panel.getByRole('button', { name: 'Jump to active tab', exact: true }).click();
        await eventually(() => expanded(folderId), true);
        await eventually(inView, true);
      } finally {
        // Subsequent cases need only their own tabs and renderers.
        if (!panel.isClosed() && fillers.length) {
          await panel.evaluate((ids) => chrome.tabs.remove(ids), fillers);
          await eventually(() => rows.count(), before);
        }
      }
    });

    await t.test('CA-01: clicking a tab in another window activates it and focuses that window', async () => {
      const other = await panel.evaluate(() => chrome.windows.create({ url: 'about:blank#other-window', focused: false }));
      const id = await bindingId(panel, other.tabs[0].id);
      await expandAll(panel);
      await calls();
      await row(id).locator('.row-title').click();
      await eventually(() => panel.evaluate((tabId) => chrome.tabs.get(tabId).then((tab) => tab.active), other.tabs[0].id), true);
      await eventually(calls, (names) => names.includes('update'));
      await panel.evaluate((id) => chrome.windows.remove(id), other.id);
    });

    await t.test('CA-04: middle-click runs each Settings value on a tab and does nothing on a folder', async () => {
      await panel.bringToFront();
      await calls();
      const folder = row(folderId);
      await panel.evaluate(() => chrome.storage.local.set({ middleClick: 'close' }));
      await folder.locator('.row-title').click({ button: 'middle' });
      assert.deepEqual([await expanded(folderId), await folder.count()], [true, 1]);
      const count = (url) => panel.evaluate(async (url) => (await chrome.tabs.query({})).filter((tab) => tab.url === url).length, url);
      for (const value of ['hibernate', 'reload', 'nothing', 'duplicate', 'close']) {
        const url = 'about:blank#middle-' + value;
        const { id } = await newTab(url);
        await panel.evaluate((middleClick) => chrome.storage.local.set({ middleClick }), value);
        await calls();
        await row(id).locator('.row-title').click({ button: 'middle' });
        if (value === 'hibernate') await eventually(seen, ['discard']);
        else if (value === 'reload') await eventually(seen, ['reload']);
        else if (value === 'duplicate') await eventually(() => count(url), 2);
        else if (value === 'close') await eventually(() => row(id).count(), 0);
        else {
          await new Promise((resolve) => setTimeout(resolve, 300));
          assert.equal(await row(id).count(), 1);
          assert.deepEqual(await calls(), []);
        }
      }
    });

    await t.test('CA-06: Ctrl+click two tabs, then double-click one without opening rename', async () => {
      await panel.bringToFront();
      const first = await newTab('about:blank#selected-first');
      const second = await newTab('about:blank#selected-second');
      await row(first.id).locator('.row-title').click();
      await eventually(() => row(first.id).evaluate((node) => node.classList.contains('row-active')), true);
      await row(second.id).locator('.row-title').click({ modifiers: ['Control'] });
      assert.equal(await panel.locator('.cards .row-tab.row-selected').count(), 2);
      await row(first.id).locator('.row-title').dblclick();
      assert.equal(await panel.locator('.inline-rename').count(), 0);
      assert.equal(await panel.locator('.cards .row-tab.row-selected').count(), 2);
    });

    await t.test('MS3 / DD-07: Ctrl and Shift start an empty selection from the active tab', async () => {
      const ids = [];
      for (const name of ['alpha', 'beta', 'gamma']) {
        ids.push((await newTab('about:blank#anchor-' + name)).id);
      }
      const visibleTabs = panel.locator('.cards .row-tab:visible');
      const order = await eventually(() => visibleTabs.evaluateAll((rows) => rows.map((node) => node.dataset.itemId)),
        (tabIds) => ids.every((id) => tabIds.includes(id)));
      const ordered = order.filter((id) => ids.includes(id));
      const [a, b, c] = ordered;
      assert.deepEqual(order.slice(order.indexOf(a), order.indexOf(c) + 1), ordered);
      const click = (id, modifiers = []) => row(id).locator('.row-title').click({ modifiers });
      const selected = () => panel.locator('.cards .row-tab.row-selected').evaluateAll((rows) =>
        rows.map((node) => node.dataset.itemId));
      const active = () => panel.locator('.cards .row-tab.row-active').getAttribute('data-item-id');
      await click(a);
      await eventually(active, a);
      assert.deepEqual(await selected(), []);
      await click(b, ['Control']);
      assert.deepEqual(await selected(), [a, b]);
      await click(b, ['Control']);
      await click(a, ['Control']);
      assert.deepEqual(await selected(), []);
      await click(c, ['Shift']);
      assert.deepEqual(await selected(), ordered);
      assert.equal(await active(), a);
    });
  });
});

// Exercise clicks and moving in separate profiles without launching both Chromium instances in parallel.
browserTest('moving and selection in a disposable profile', movingChecks);

function arboraAction(panel, command) {
  return panel.evaluate((command) => new Promise((resolve, reject) => {
    const port = chrome.runtime.connect({ name: 'tree-panel' });
    port.onMessage.addListener((message) => {
      if (message.done !== 1) return;
      port.disconnect();
      if (message.error) reject(new Error(message.error));
      else resolve();
    });
    port.postMessage({ action: { type: 'tab-command', command }, ack: 1 });
  }), command);
}

// A new folder under `parentId` through the panel's port; resolves to its id.
function newFolder(panel, parentId) {
  return panel.evaluate((parentId) => new Promise((resolve, reject) => {
    const port = chrome.runtime.connect({ name: 'tree-panel' });
    port.onMessage.addListener((message) => {
      if (message.error) reject(new Error(message.error));
      if (message.rename) {
        port.disconnect();
        resolve(message.rename);
      }
    });
    chrome.windows.getCurrent().then(({ id }) => {
      port.postMessage({ action: { type: 'connect', windowId: id } });
      port.postMessage({ action: { type: 'new-folder', id: parentId } });
    });
  }), parentId);
}

function bindingId(panel, nativeId) {
  return eventually(() => panel.evaluate(async (nativeId) => {
    const { reciprocityBindings } = await chrome.storage.session.get('reciprocityBindings');
    return new Map(reciprocityBindings?.tabs).get(nativeId)?.id;
  }, nativeId), Boolean);
}

async function eventually(read, expected) {
  const check = typeof expected === 'function' ? expected : (value) => isDeepStrictEqual(value, expected);
  const end = Date.now() + 5_000;
  let value;
  do {
    value = await read();
    if (check(value)) return value;
    await new Promise((resolve) => setTimeout(resolve, 50));
  } while (Date.now() < end);
  if (typeof expected === 'function') assert.ok(check(value), `Condition failed for ${JSON.stringify(value)}`);
  else assert.deepEqual(value, expected);
  return value;
}
