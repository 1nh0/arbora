'use strict';

const assert = require('node:assert/strict');
const { isDeepStrictEqual } = require('node:util');
const { reveal } = require('./expansion.cjs');
const { browserTest, rowBox, withExtension } = require('./harness.cjs');

browserTest('Multiple windows in a disposable browser', async (t) => {
  await withExtension(async ({ context, panel, worker }) => {
    await panel.setViewportSize({ width: 550, height: 1200 });
    await panel.locator('#new-tree:enabled').waitFor();
    const first = await panel.evaluate(() => chrome.windows.getCurrent());
    const openWindow = (url) => worker.evaluate((url) => chrome.windows.create({ url, focused: false }), url);
    const closeWindow = (id) => worker.evaluate((id) => chrome.windows.remove(id), id);
    const windows = () => worker.evaluate(() => chrome.windows.getAll({ windowTypes: ['normal'], populate: true }));
    const bindings = () => panel.evaluate(async () =>
      (await chrome.storage.session.get('reciprocityBindings')).reciprocityBindings);
    const modelId = (kind, id) => eventually(async () => {
      const match = new Map((await bindings())?.[kind]).get(id);
      return match?.id ?? match;
    }, Boolean);
    const windowHeader = (page) => page.locator('#trees .section-header:has([data-icon="window"])');
    const headers = (page) => windowHeader(page).evaluateAll((rows) => rows.map((header) => [
      header.nextElementSibling.dataset.windowId, header.querySelector('.section-title').textContent,
    ]));
    const row = (id) => panel.locator(`#trees .cards [data-item-id="${id}"]`);
    const cards = (id) => panel.locator(`#trees .cards[data-window-id="${id}"]`);
    const treeIn = (owner) => cards(owner).locator('.row-tree').first().getAttribute('data-item-id');
    const children = (id) => panel.locator(`#trees [data-children-of="${id}"] > [data-item-id]`)
      .evaluateAll((rows) => rows.map((item) => item.dataset.itemId));
    const groups = panel.locator('.closed-card').filter({ hasText: 'Window · closed' });
    const firstId = await modelId('windows', first.id);

    async function openPanel() {
      const page = await openWindow(panel.url());
      const view = await eventually(() => context.pages().find((candidate) =>
        candidate !== panel && candidate.url() === panel.url() && !otherPanels.has(candidate)), Boolean);
      otherPanels.add(view);
      await view.locator('#new-tree:enabled').waitFor();
      assert.equal(await view.evaluate(async () => (await chrome.tabs.getCurrent()).windowId), page.id);
      return { view, native: page.id, tab: page.tabs[0].id, id: await modelId('windows', page.id) };
    }
    const otherPanels = new Set();

    let second, third;
    await t.test('MW-01: opening order and own-window labels agree in all three panels', async () => {
      await cards(firstId).locator('.row-tree').first().waitFor();
      assert.deepEqual(await headers(panel), []);
      second = await openPanel();
      third = await openPanel();
      const ordering = [firstId, second.id, third.id];
      const views = [[panel, firstId], [second.view, second.id], [third.view, third.id]];
      for (const [view, own] of views) {
        await eventually(() => headers(view), labels(ordering, own));
      }
      const header = windowHeader(panel).nth(2);
      assert.equal(await header.locator('.count-pill').textContent(), '1');
      await header.click();
      await eventually(() => windowHeader(third.view).nth(2).getAttribute('aria-expanded'), 'false');
      await header.click();
      await eventually(() => windowHeader(third.view).nth(2).getAttribute('aria-expanded'), 'true');
    });

    await t.test('MW-02: closing Window 2 renumbers Window 3 in both surviving panels', async () => {
      await closeWindow(second.native);
      const ordering = [firstId, third.id];
      await eventually(() => headers(panel), labels(ordering, firstId));
      await eventually(() => headers(third.view), labels(ordering, third.id));
      // #331: the Closed section starts collapsed.
      await reveal(panel, groups.locator('.section-subheader'));
    });

    await t.test('MW3 and CM5: the window header menu expands and collapses only its own Trees and folders', async () => {
      const firstTree = await treeIn(firstId);
      const thirdTree = await treeIn(third.id);
      const folder = await addFolder(panel, thirdTree, 'Window menu folder');
      const expanded = (id) => row(id).locator('.triangle').getAttribute('aria-expanded');
      for (const [name, value] of [['Collapse All Folders', 'false'], ['Expand All Folders', 'true']]) {
        await windowHeader(panel).nth(1).click({ button: 'right' });
        await panel.locator('.context-menu:popover-open').getByRole('button', { name, exact: true }).click();
        await eventually(() => expanded(thirdTree), value);
        assert.equal(await expanded(folder), value);
        assert.equal(await expanded(firstTree), 'true');
      }
    });

    await t.test('MW-03: dragging a tab preserves its exact tree placement and moves the native tab', async () => {
      const moving = await worker.evaluate((windowId) =>
        chrome.tabs.create({ windowId, url: 'about:blank#moving', active: false }), first.id);
      const anchor = await worker.evaluate((windowId) =>
        chrome.tabs.create({ windowId, url: 'about:blank#anchor', active: false }), third.native);
      const movingId = await modelId('tabs', moving.id);
      const anchorId = await modelId('tabs', anchor.id);
      const destination = await treeIn(third.id);
      const before = await eventually(() => children(destination), (ids) => ids.includes(anchorId));
      const at = before.indexOf(anchorId);
      await drag(row(movingId), row(anchorId), .25);
      await eventually(() => children(destination), [...before.slice(0, at), movingId, ...before.slice(at)]);
      assert.equal(await cards(firstId).locator(`[data-item-id="${movingId}"]`).count(), 0);
      const nativeTabs = (await windows()).find(({ id }) => id === third.native).tabs;
      assert.equal(nativeTabs.at(-1).id, moving.id);

      const search = panel.locator('#search');
      await search.fill('about:blank#anchor');
      await eventually(() => cards(third.id).locator('.row-tab').count(), 1);
      assert.equal(await windowHeader(panel).locator('.count-pill').textContent(), String(nativeTabs.length));
      await search.fill('');
      await eventually(() => windowHeader(panel).count(), 2);
    });

    await t.test('MW-04: moving the last tab discards its source window and empty hierarchy', async () => {
      const source = await openWindow('about:blank#last');
      const sourceId = await modelId('windows', source.id);
      const tabId = await modelId('tabs', source.tabs[0].id);
      const sourceTree = await treeIn(sourceId);
      const folder = await addFolder(panel, sourceTree, 'Empty after move');
      await action(panel, { type: 'drop', ids: [tabId], target: folder, position: 'inside' });
      await eventually(() => children(folder), [tabId]);
      const history = await groups.locator('.section-subheader').allTextContents();
      const destination = await treeIn(third.id);
      await drag(row(tabId), row(destination), .5);
      await eventually(async () => (await windows()).some(({ id }) => id === source.id), false);
      await eventually(async () => new Map((await bindings()).windows).has(source.id), false);
      await cards(sourceId).waitFor({ state: 'detached' });
      await cards(third.id).locator(`[data-item-id="${tabId}"]`).waitFor();
      assert.deepEqual(await groups.locator('.section-subheader').allTextContents(), history);
      assert.equal(await panel.locator(`[data-closed-id="${folder}"]`).count(), 0);
    });

    await t.test('MW-05: a dated Closed window group restores its Trees, nested folders, and tabs', async () => {
      const urls = ['about:blank#restore-one', 'about:blank#restore-two'];
      const source = await openPanel();
      await source.view.locator('#new-tree').click();
      const rename = source.view.locator('.inline-rename');
      const tree = await rename.evaluate((node) => node.closest('[data-item-id]').dataset.itemId);
      await rename.fill('Synthetic restore Tree');
      await rename.press('Enter');
      const outer = await addFolder(panel, tree, 'Outer');
      const inner = await addFolder(panel, outer, 'Inner');
      const ids = [];
      for (const url of urls) {
        const tab = await worker.evaluate((options) => chrome.tabs.create(options),
          { windowId: source.native, url, active: false });
        const id = await modelId('tabs', tab.id);
        await action(panel, { type: 'drop', ids: [id], target: ids.at(-1) ?? inner,
          position: ids.length ? 'after' : 'inside' });
        ids.push(id);
      }
      // Keep only the two synthetic tabs in the window being closed.
      const panelTab = await modelId('tabs', source.tab);
      await worker.evaluate((id) => chrome.tabs.remove(id), source.tab);
      await row(panelTab).waitFor({ state: 'detached' });
      await closeWindow(source.native);
      const group = groups.filter({ has: panel.getByText('Synthetic restore Tree', { exact: true }) });
      const heading = group.locator('.section-subheader .section-title');
      await reveal(panel, heading);
      assert.match(await heading.textContent(), /^Window · closed .*\p{Decimal_Number}.*, .*\p{Decimal_Number}.*$/u);
      assert.equal(await group.locator(`[data-closed-children-of="${inner}"] > .row-tab`).count(), 2);
      await heading.dblclick();
      await cards(source.id).getByText('Synthetic restore Tree', { exact: true }).waitFor();
      assert.deepEqual(await children(tree), [outer]);
      assert.deepEqual(await children(outer), [inner]);
      assert.deepEqual(await children(inner), ids);
      const reopened = await eventually(windows, (items) => items.some(({ tabs }) =>
        urls.every((url) => tabs.some((tab) => tab.url === url))));
      const restored = reopened.find(({ tabs }) => tabs.some(({ url }) => url === urls[0]));
      assert.notEqual(restored.id, source.native);
      assert.deepEqual(restored.tabs.map(({ url }) => url).sort(), urls);
      await group.waitFor({ state: 'detached' });
    });
  });
});

function labels(ordering, own) {
  return ordering.map((id, index) => [id, `Window ${index + 1}${id === own ? ' (this window)' : ''}`]);
}

async function addFolder(panel, parent, name) {
  const id = await action(panel, { type: 'new-folder', id: parent });
  await action(panel, { type: 'rename', id, name });
  return id;
}

function action(panel, action) {
  return panel.evaluate((action) => new Promise((resolve, reject) => {
    const port = chrome.runtime.connect({ name: 'tree-panel' });
    let created;
    port.onMessage.addListener((reply) => {
      created ??= reply.rename;
      if (reply.done !== 1) return;
      port.disconnect();
      if (reply.error) reject(new Error(reply.error));
      else resolve(created);
    });
    port.postMessage({ action, ack: 1 });
  }), action);
}

async function drag(source, target, y) {
  // #331: open whatever collapsed parent hides either row.
  await reveal(source.page(), source);
  await reveal(target.page(), target);
  const box = await rowBox(target);
  await source.dragTo(target, { targetPosition: { x: box.width / 2, y: box.height * y } });
}

async function eventually(read, expected) {
  const check = typeof expected === 'function' ? expected : (value) => isDeepStrictEqual(value, expected);
  const deadline = Date.now() + 8000;
  let value;
  do {
    value = await read();
    if (check(value)) return value;
    await new Promise((resolve) => setTimeout(resolve, 40));
  } while (Date.now() < deadline);
  if (typeof expected === 'function') assert.ok(check(value), `Condition failed for ${JSON.stringify(value)}`);
  else assert.deepEqual(value, expected);
}
