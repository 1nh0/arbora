'use strict';

const assert = require('node:assert/strict');
const { arboraWorker, browserTest, withBrowser } = require('./harness.cjs');

const panelPath = '/src/panel/panel.html';
const first = 'https://arbora-first.invalid/';
const second = 'https://arbora-second.invalid/';
const favicon = (color) => `data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"><rect width="16" height="16" fill="${color}"/></svg>`)}`;

browserTest('browser and Arbora reciprocate in a disposable profile', async (t) => {
  await withBrowser(async ({ browser, context, origin, requests }) => {
    await context.route((url) => url.href === first || url.href === second, async (route) => {
      const initial = route.request().url() === first;
      await route.fulfill({
        contentType: 'text/html',
        body: `<!doctype html><title>${initial ? 'Synthetic first site' : 'Synthetic second site'}</title>
          <link rel="icon" href="${favicon(initial ? 'red' : 'blue')}">`,
      });
    });
    const panel = await context.newPage();
    await panel.addInitScript((browser) => {
      const scroll = Element.prototype.scrollIntoView;
      Element.prototype.scrollIntoView = function (options) {
        document.body.dataset.revealedTabId = this.dataset.itemId;
        scroll.call(this, options);
      };
      if (browser === 'vivaldi') return;
      // The pinned Windows Chromium exits after native discard. Replay the panel's state with the tab
      // marked discarded, and use the Vivaldi run for the real discard and wake.
      const connect = chrome.runtime.connect.bind(chrome.runtime);
      chrome.runtime.connect = (options) => {
        const port = connect(options);
        if (globalThis.setDiscarded) return port;
        const add = port.onMessage.addListener.bind(port.onMessage);
        port.onMessage.addListener = (listener) => {
          let latest;
          add((message) => {
            if (message.state) latest = message;
            listener(message);
          });
          globalThis.setDiscarded = (id, discarded) => {
            const replay = structuredClone(latest);
            replay.tabDisplay[id].discarded = discarded;
            listener(replay);
          };
        };
        return port;
      };
    }, browser);
    await panel.goto(origin + panelPath);
    const worker = await arboraWorker(context);
    const syntheticPage = await context.newPage();
    await syntheticPage.goto(first);
    const firstTab = await panel.evaluate(async (url) => (await chrome.tabs.query({ url }))[0], first);
    const secondTab = await createNativeTab(panel, 'about:blank#reciprocity-second');
    await panel.evaluate(async () => chrome.tabs.update((await chrome.tabs.getCurrent()).id, { active: true }));
    const [firstId, secondId] = await Promise.all([bindingId(panel, firstTab.id), bindingId(panel, secondTab.id)]);
    const home = await eventually(() => readTab(panel, firstId), (tab) => tab?.title === 'Synthetic first site');
    const { parentId } = home;
    await arboraAction(panel, { type: 'rename', tabId: firstId, name: 'Named reference' });
    await arboraAction(panel, { type: 'move', tabId: firstId, parentId, index: 0 });
    await arboraAction(panel, { type: 'move', tabId: secondId, parentId, index: 1 });

    await panel.locator('#new-tree:enabled').waitFor();
    const row = (id) => panel.locator(`.cards [data-item-id="${id}"]`);
    const folder = panel.locator(`[data-children-of="${parentId}"]`);
    const waitForArboraRows = async (...ids) => {
      await eventually(() => folder.locator(':scope > .row-tab').evaluateAll((items, length) => {
        return items.slice(0, length).map((item) => item.dataset.itemId);
      }, ids.length), ids);
    };

    await t.test('NR-01: browser order and tree order are independent', async () => {
      await waitForArboraRows(firstId, secondId);
      const order = () => panel.evaluate(async (windowId) => (await chrome.tabs.query({ windowId })).map(({ id }) => id), firstTab.windowId);
      const originalOrder = await order();
      await arboraAction(panel, { type: 'move', tabId: secondId, parentId, index: 0 });
      await waitForArboraRows(secondId, firstId);
      assert.deepEqual(await order(), originalOrder);
      await panel.evaluate((id) => chrome.tabs.move(id, { index: 0 }), firstTab.id);
      assert.equal((await order())[0], firstTab.id);
      await waitForArboraRows(secondId, firstId);
    });

    await t.test('NR-03: native navigation changes title and favicon within the original folder', async () => {
      const firstRow = row(firstId);
      assert.equal(await firstRow.getByRole('button', { name: 'Named reference', exact: true }).innerText(), 'Named reference');
      const icon = firstRow.locator('img');
      await eventually(() => icon.getAttribute('src'), favicon('red'));
      await panel.evaluate(({ id, url }) => chrome.tabs.update(id, { url }), { id: firstTab.id, url: second });
      await eventually(() => icon.getAttribute('src'), favicon('blue'));
      await eventually(() => readTab(panel, firstId), {
        ...home, title: 'Synthetic second site', url: second, customName: 'Named reference',
      });
      await waitForArboraRows(secondId, firstId);
      assert.equal(await firstRow.getByRole('button', { name: 'Named reference', exact: true }).innerText(), 'Named reference');
    });

    await t.test('NR-04: native discard greys a row and activation wakes and reveals it', async () => {
      const openTab = row(firstId);
      const activate = openTab.getByRole('button', { name: 'Named reference', exact: true });
      if (browser === 'vivaldi') await panel.evaluate((id) => chrome.tabs.discard(id), firstTab.id);
      else await panel.evaluate((id) => globalThis.setDiscarded(id, true), firstId);
      const title = openTab.locator('.row-title');
      await eventually(() => title.evaluate((element) => getComputedStyle(element).color), 'rgb(138, 138, 138)');
      assert.equal(await openTab.locator('img').evaluate((image) => getComputedStyle(image).opacity), '0.5');
      await activate.click();
      await eventually(() => title.evaluate((element) => getComputedStyle(element).color === 'rgb(138, 138, 138)'), false);
      await eventually(() => panel.locator('body').getAttribute('data-revealed-tab-id'), firstId);
      assert.equal(await activate.getAttribute('aria-current'), 'true');
      await eventually(() => trackedNativeTab(panel, firstId).then((tab) => tab?.active), true);
    });

    await t.test('NR-02: a browser closure records the full path and the row close button closes natively', async () => {
      await panel.evaluate((id) => chrome.tabs.remove(id), secondTab.id);
      const closed = panel.locator('.closed-card');
      await eventually(() => row(secondId).count(), 0);
      const closedTree = closed.locator('.row-tree').filter({ hasText: 'Dynamic' }); // AD9: shown as Dynamic
      await eventually(() => closedTree.locator('xpath=following-sibling::div[1]').getByText('about:blank#reciprocity-second', { exact: true }).count(), 1);
      const closingId = (await trackedNativeTab(panel, firstId)).id;
      await row(firstId).hover();
      await row(firstId).getByRole('button', { name: 'Close Named reference' }).click();
      await eventually(() => panel.evaluate(async (id) => chrome.tabs.get(id).then(() => true, () => false), closingId), false);
      await eventually(() => row(firstId).count(), 0);
      await eventually(() => closed.getByText('Named reference', { exact: true }).count(), 1);
    });

    await t.test('NR-05: native tab detach to a new window lands in its Default Tree', async () => {
      const tab = await createNativeTab(panel, 'about:blank#reciprocity-detach');
      const id = await bindingId(panel, tab.id);
      await arboraAction(panel, { type: 'move', tabId: id, parentId, index: 0 });
      const other = await panel.evaluate((tabId) => chrome.windows.create({ tabId, focused: false }), tab.id);
      const destination = await bindingId(panel, other.id, 'windows');
      const list = panel.locator(`[data-window-id="${destination}"]`);
      const defaultTree = list.locator('.row-tree').filter({ hasText: 'Dynamic' }).locator('xpath=following-sibling::div[1]');
      await eventually(() => defaultTree.locator(`[data-item-id="${id}"]`).count(), 1);
      assert.equal(await panel.locator(`[data-window-id="${home.windowId}"]`).locator(`[data-item-id="${id}"]`).count(), 0);

      await arboraAction(panel, { type: 'move', tabId: id, parentId, index: 0 });
      await eventually(() => panel.evaluate(async (tabId) => (await chrome.tabs.get(tabId)).windowId, tab.id), tab.windowId);
      await waitForArboraRows(id);
      assert.equal(await list.locator(`[data-item-id="${id}"]`).count(), 0);
    });

    await t.test('NR-06: native grouped and ungrouped tabs remain visible with their logical order', async () => {
      const tabs = [];
      for (const name of ['stack-one', 'stack-two', 'ungrouped']) {
        tabs.push(await createNativeTab(panel, `about:blank#${name}`));
      }
      const ids = await Promise.all(tabs.map((tab) => bindingId(panel, tab.id)));
      for (const id of ids) {
        await arboraAction(panel, { type: 'move', tabId: id, parentId, index: 0 });
      }
      const expected = [...ids].reverse();
      await waitForArboraRows(...expected);
      const grouped = await panel.evaluate(async ([firstId, secondId, ungrouped]) => {
        const group = await chrome.tabs.group({ tabIds: [firstId, secondId] });
        const tabs = await Promise.all([firstId, secondId, ungrouped].map((id) => chrome.tabs.get(id)));
        return { group, membership: tabs.map(({ groupId }) => groupId) };
      }, tabs.map(({ id }) => id));
      assert.deepEqual(grouped.membership, [grouped.group, grouped.group, -1]);
      await waitForArboraRows(...expected);
      for (const id of ids) assert.equal(await row(id).count(), 1);
    });

    await t.test('NR-14/NR-16: open, duplicate, reload and hibernate call browser actions', async () => {
      const url = 'about:blank#native-action';
      await arboraAction(panel, { type: 'open', parentId, active: false, url });
      const nativeTabs = () => panel.evaluate(async (url) => (await chrome.tabs.query({})).filter((tab) => tab.url === url), url);
      const native = await eventually(() => nativeTabs().then((tabs) => tabs[0]?.id), (id) => Number.isInteger(id));
      const tabId = await bindingId(panel, native);
      await arboraAction(panel, { type: 'duplicate', tabId });
      await eventually(() => nativeTabs().then((tabs) => tabs.length), 2);
      if (browser === 'vivaldi') {
        await arboraAction(panel, { type: 'hibernate', tabId });
        await eventually(() => trackedNativeTab(panel, tabId).then((tab) => tab?.discarded), true);
      }
      await arboraAction(panel, { type: 'reload', tabId });
      await eventually(() => trackedNativeTab(panel, tabId).then((tab) => tab?.discarded), false);
    });

    await t.test('NR-11/NR-12: opening and closing a second window creates a Default Tree and a Closed window group', async () => {
      const url = 'about:blank#reciprocity-window';
      const native = await panel.evaluate((url) => chrome.windows.create({ url, focused: false }), url);
      const id = await bindingId(panel, native.id, 'windows');
      const window = panel.locator(`[data-window-id="${id}"]`);
      await eventually(() => window.getByText('Dynamic', { exact: true }).count(), 1);
      await eventually(() => window.getByText(url, { exact: true }).count(), 1);
      await panel.evaluate((id) => chrome.windows.remove(id), native.id);
      await eventually(() => window.count(), 0);
      const group = panel.locator('.closed-card').filter({ hasText: /Window · closed/ });
      await eventually(() => group.getByText(url, { exact: true }).count(), 1);
    });

    await t.test('CS3: only the focused window header shows the blue dot', async () => {
      const own = await panel.evaluate(() => chrome.windows.getCurrent());
      const other = await panel.evaluate(() => chrome.windows.create({ url: 'about:blank#reciprocity-focus' }));
      const [ownId, otherId] = await Promise.all([bindingId(panel, own.id, 'windows'), bindingId(panel, other.id, 'windows')]);
      const dot = (id) => panel.locator(`section:has(> [data-window-id="${id}"]) > .section-header .active-dot`).count();
      // Headless Chromium focuses a new window (a real event) but cannot switch focus afterwards, so the
      // later focus changes are delivered to the worker's own listener as the browser would send them.
      const focus = (id) => worker.evaluate((id) => chrome.windows.onFocusChanged.dispatch(id), id);
      const dots = () => Promise.all([dot(ownId), dot(otherId)]);
      await eventually(dots, [0, 1]);
      await focus(own.id);
      await eventually(dots, [1, 0]);
      await focus(other.id);
      await eventually(dots, [0, 1]);
      await focus(-1);
      await focus(own.id);
      await focus(-1);
      await eventually(dots, [1, 0]);
      await panel.evaluate((id) => chrome.windows.remove(id), other.id);
      await eventually(() => dot(otherId), 0);
    });

    assert.equal([...requests].filter((url) => !url.startsWith(`${origin}/`) && url !== first && url !== second).length, 0);
  });
});

// Tab commands travel over the panel's Trees port, like the panel's own actions.
async function arboraAction(panel, command) {
  const error = await panel.evaluate((command) => new Promise((resolve) => {
    const port = chrome.runtime.connect({ name: 'tree-panel' });
    port.onMessage.addListener((message) => {
      if (message.done !== 1) return;
      port.disconnect();
      resolve(message.error ?? null);
    });
    port.postMessage({ action: { type: 'tab-command', command }, ack: 1 });
  }), command);
  assert.equal(error, null);
}

function createNativeTab(panel, url) {
  return panel.evaluate((url) => chrome.tabs.create({ url, active: false }), url);
}

function bindingId(panel, nativeId, kind = 'tabs') {
  return eventually(() => panel.evaluate(async ({ nativeId, kind }) => {
    const { reciprocityBindings } = await chrome.storage.session.get('reciprocityBindings');
    const binding = new Map(reciprocityBindings?.[kind]).get(nativeId);
    return binding?.id ?? binding;
  }, { nativeId, kind }), Boolean);
}

function trackedNativeTab(panel, tabId) {
  return panel.evaluate(async (tabId) => {
    const { reciprocityBindings } = await chrome.storage.session.get('reciprocityBindings');
    const binding = reciprocityBindings.tabs.find(([, { id }]) => id === tabId);
    if (binding) return chrome.tabs.get(binding[0]).catch(() => null);
    return null;
  }, tabId);
}

function readTab(panel, tabId) {
  return panel.evaluate(async (id) => {
    const { openDatabase, runTransaction } = await import('/src/shared/indexed-db.js');
    const { findInWindows } = await import('/src/background/tree-operations.js');
    const database = await openDatabase('arbora', 1);
    try {
      const state = await runTransaction(database, 'live-state', 'readonly', (tx) => tx.objectStore('live-state').get('current'));
      const match = state && findInWindows(state, id);
      if (!match) return null;
      const { title, url, customName } = match.node;
      return { title, url, customName, parentId: match.parents.at(-1).id, windowId: match.window.id };
    } finally {
      database.close();
    }
  }, tabId);
}

async function eventually(read, expected) {
  const check = typeof expected === 'function' ? expected : (value) => require('node:util').isDeepStrictEqual(value, expected);
  const end = Date.now() + 5_000;
  let value;
  do {
    value = await read();
    if (check(value)) return value;
    await new Promise((resolve) => setTimeout(resolve, 50));
  } while (Date.now() < end);
  if (typeof expected === 'function') assert.ok(check(value), `Condition failed for ${JSON.stringify(value)}`);
  else assert.deepEqual(value, expected);
}
