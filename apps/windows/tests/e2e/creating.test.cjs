'use strict';

const assert = require('node:assert/strict');
const { isDeepStrictEqual } = require('node:util');
const { browserTest, withExtension } = require('./harness.cjs');

const site = 'https://arbora-creating.invalid/';

browserTest('creating and duplicating from the browser and panel', async (t) => {
  await withExtension(async ({ context, panel, worker }) => {
    await context.route((url) => url.href === site + 'source' || url.href === site + 'linked', (route) => {
      const path = new URL(route.request().url()).pathname.slice(1);
      return route.fulfill({
        contentType: 'text/html',
        body: `<title>Synthetic ${path}</title><a href="/linked" target="_blank" rel="opener">Open link</a>`,
      });
    });
    await panel.locator('#new-tree:enabled').waitFor();
    const root = await panel.locator('.row-tree').first().getAttribute('data-item-id');
    const row = (id) => panel.locator(`.cards [data-item-id="${id}"]`);
    const rename = panel.locator('.inline-rename');
    const children = (id) => panel.locator(`[data-children-of="${id}"] > .row[data-item-id]`);
    const childIds = (id) => children(id).evaluateAll((rows) => rows.map((row) => row.dataset.itemId));
    const menu = async (id, label) => {
      const target = row(id).locator('.row-title');
      await target.waitFor();
      await target.dispatchEvent('contextmenu', { button: 2, bubbles: true, cancelable: true });
      await panel.locator('.context-menu').getByRole('button', { name: label, exact: true }).click();
    };
    const renameFolder = async (name) => {
      await rename.waitFor();
      const id = await rename.evaluate((input) => input.closest('[data-item-id]').dataset.itemId);
      await rename.fill(name);
      await rename.press('Enter');
      await row(id).getByText(name, { exact: true }).waitFor();
      return id;
    };
    const folderAt = async (parent, name) => {
      await menu(parent, 'New Folder');
      return renameFolder(name);
    };
    const nativeTabs = () => worker.evaluate(() => chrome.tabs.query({}));
    const modelId = (nativeId) => eventually(() => worker.evaluate(async (id) => {
      const { reciprocityBindings } = await chrome.storage.session.get('reciprocityBindings');
      return new Map(reciprocityBindings.tabs).get(id)?.id;
    }, nativeId), Boolean);
    const open = async ({ url, active = false } = {}) => {
      const tab = await worker.evaluate((options) => chrome.tabs.create(options), { url, active });
      return { ...tab, model: await modelId(tab.id) };
    };
    const move = (tabId, parentId, index) => action(panel, { type: 'move', tabId, parentId, index });
    const activate = (id) => worker.evaluate((tabId) => chrome.tabs.update(tabId, { active: true }), id);
    const openFromMenu = async (id) => {
      const before = new Set((await nativeTabs()).map(({ id }) => id));
      await menu(id, 'New Tab');
      const newNativeId = await eventually(() => nativeTabs().then((tabs) => tabs.find((tab) => !before.has(tab.id))?.id), Number.isInteger);
      return modelId(newNativeId);
    };

    const clients = await folderAt(root, 'Clients');
    const page = await context.newPage();
    await page.goto(site + 'source');
    const sourceTab = await eventually(() => nativeTabs().then((tabs) => tabs.find((tab) => tab.url === site + 'source')), Boolean);
    const source = { ...sourceTab, model: await modelId(sourceTab.id) };
    await move(source.model, clients, 0);

    await t.test('CD-01: following a page link inserts the new tab directly under its opener', async () => {
      await activate(source.id);
      const [linked] = await Promise.all([page.waitForEvent('popup'), page.getByText('Open link').click()]);
      await linked.waitForURL(site + 'linked');
      const native = await eventually(() => nativeTabs().then((tabs) => tabs.find((tab) => tab.url === site + 'linked')), Boolean);
      assert.equal(native.openerTabId, source.id);
      await eventually(() => childIds(clients), [source.model, await modelId(native.id)]);
    });

    const home = await folderAt(root, 'Home');
    const homeTab = await open({ url: 'about:blank#synthetic-home' });
    await move(homeTab.model, home, 0);
    await t.test('CD-02: the browser opens a normal new tab directly under the previous active tab', async () => {
      await activate(homeTab.id);
      await eventually(() => row(homeTab.model).evaluate((node) => node.classList.contains('row-active')), true);
      // The headless browser has no tab bar. tabs.create with no URL opens its native new-tab page.
      const created = await open({ active: true });
      assert.equal(created.openerTabId, undefined);
      await eventually(() => childIds(home), [homeTab.model, created.model]);
    });

    await t.test('CD-04: New Tab uses the right-clicked tab, folder or Tree as its destination', async () => {
      await activate(homeTab.id);
      const before = await childIds(clients);
      const fromTab = await openFromMenu(source.model);
      await eventually(() => childIds(clients), [source.model, fromTab, ...before.slice(1)]);
      const fromFolder = await openFromMenu(clients);
      await eventually(() => childIds(clients), [source.model, fromTab, ...before.slice(1), fromFolder]);
      const beforeTree = await childIds(root);
      const fromTree = await openFromMenu(root);
      await eventually(() => childIds(root), [...beforeTree, fromTree]);
    });

    await t.test('CD-05: New Folder inserts first in a folder, last in a Tree with rename, or after a tab', async () => {
      await panel.bringToFront();
      const before = await childIds(clients);
      const nested = await folderAt(clients, 'Nested');
      await eventually(() => childIds(clients), [nested, ...before]);
      const beforeTree = await childIds(root);
      const treeFolder = await folderAt(root, 'Tree folder');
      await eventually(() => childIds(root), [...beforeTree, treeFolder]);
      const beneathTab = await folderAt(source.model, 'Below source');
      await eventually(() => childIds(clients), [nested, source.model, beneathTab, ...before.slice(1)]);
    });

    async function seedFolder(name, count, nested = false) {
      const folder = await folderAt(root, name);
      const subfolder = nested ? await folderAt(folder, name + ' nested') : folder;
      const pages = Array.from({ length: count }, (_, index) => {
        const title = `Synthetic ${name} ${index + 1}`;
        return { title, url: 'data:text/html,' + encodeURIComponent(`<title>${title}</title><p>Test page</p>`) };
      });
      const ids = [];
      for (const [index, { url }] of pages.entries()) {
        const tab = await open({ url });
        ids.push(tab.model);
        await move(tab.model, nested && index < 2 ? subfolder : folder, index < 2 || !nested ? index : index - 1);
      }
      await checkLoaded(pages, 1);
      await eventually(() => childIds(folder), nested ? [subfolder, ...ids.slice(2)] : ids);
      if (nested) await eventually(() => childIds(subfolder), ids.slice(0, 2));
      return { folder, pages };
    }

    async function checkLoaded(pages, number) {
      await eventually(async () => {
        const tabs = await nativeTabs();
        return pages.map(({ url, title }) => tabs.filter((tab) =>
          tab.url === url && tab.title === title && tab.status === 'complete' && !tab.discarded).length);
      }, pages.map(() => number));
    }

    await t.test('CD-06: Duplicate copies the five-tab folder below itself, loads its tabs and opens rename', async () => {
      const { folder, pages } = await seedFolder('Sample', 5, true);
      await menu(folder, 'Duplicate');
      await rename.waitFor();
      assert.equal(await rename.inputValue(), 'Sample');
      const copy = await renameFolder('Sample copy');
      const siblings = await childIds(root);
      assert.equal(siblings[siblings.indexOf(folder) + 1], copy);
      const [nested] = await childIds(copy);
      assert.equal(await row(nested).locator('.row-title').textContent(), 'Sample nested');
      await eventually(async () => (await childIds(nested)).length, 2);
      await eventually(async () => (await childIds(copy)).length, 4);
      await checkLoaded(pages, 2);
    });

    await t.test('CD-07: 14-tab duplicate confirmation cancels cleanly or opens exactly 14 copies', async () => {
      const { folder, pages } = await seedFolder('Large', 14);
      const ids = await childIds(root);
      await menu(folder, 'Duplicate');
      const dialog = panel.getByRole('dialog', { name: 'Duplicate 14 tabs?' });
      await dialog.getByText('This opens 14 new tabs.', { exact: true }).waitFor();
      await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
      await dialog.waitFor({ state: 'detached' });
      await checkLoaded(pages, 1);
      assert.deepEqual(await childIds(root), ids);
      await menu(folder, 'Duplicate');
      await dialog.getByRole('button', { name: 'Duplicate 14 Tabs', exact: true }).click();
      await rename.waitFor();
      assert.equal(await rename.inputValue(), 'Large');
      const copy = await renameFolder('Large copy');
      await eventually(async () => (await childIds(copy)).length, 14);
      await checkLoaded(pages, 2);
    });

    await t.test('CD2/CD3: selected tabs duplicate in place and group in tree order at the right-clicked tab', async () => {
      const first = await open({ url: 'about:blank#synthetic-first' });
      const second = await open({ url: 'about:blank#synthetic-second' });
      await move(first.model, home, 0);
      await move(second.model, clients, 0);
      await row(first.model).locator('.row-title').click();
      await eventually(() => row(first.model).evaluate((node) => node.classList.contains('row-active')), true);
      await row(second.model).locator('.row-title').click({ modifiers: ['Control'] });
      await menu(first.model, 'Duplicate 2 Tabs');
      for (const [parent, original] of [[home, first], [clients, second]]) {
        const url = original.url || original.pendingUrl;
        const copy = await eventually(() => nativeTabs().then((tabs) => tabs.find((tab) => tab.id !== original.id && tab.url === url)), Boolean);
        const id = await modelId(copy.id);
        await eventually(() => childIds(parent).then((ids) => ids.slice(0, 2)), [original.model, id]);
        assert.equal(await row(original.model).evaluate((row) => row.classList.contains('row-selected')), true);
      }
      assert.equal(await rename.count(), 0);
      await menu(first.model, 'New Folder with 2 Tabs');
      const grouped = await renameFolder('Grouped');
      await eventually(() => childIds(grouped), [second.model, first.model]);
      assert.equal((await childIds(home))[0], grouped);
    });
  });
});

function action(panel, command) {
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
}
