'use strict';

const assert = require('node:assert/strict');
const { isDeepStrictEqual } = require('node:util');
const { expandAll, reveal } = require('./expansion.cjs');
const { browserTest, rowBox, withExtension } = require('./harness.cjs');

browserTest('Closed actions in a disposable browser', async (t) => {
  await withExtension(async ({ context, panel, worker }) => {
    await panel.setViewportSize({ width: 550, height: 1800 });
    await panel.locator('#new-tree:enabled').waitFor();
    const windowId = await panel.evaluate(async () => (await chrome.windows.getCurrent()).id);
    const panelTabId = await panel.evaluate(async () => (await chrome.tabs.getCurrent()).id);
    const root = await panel.locator('.cards .row-tree').first().getAttribute('data-item-id');
    const live = (id) => panel.locator(`.cards [data-item-id="${id}"]`);
    const closed = (id) => panel.locator(`[data-closed-id="${id}"]`);
    const title = (row) => row.locator('.row-title');
    const menu = panel.locator('.context-menu:not(.submenu):popover-open');
    const submenu = panel.locator('.context-menu.submenu:popover-open');
    const header = panel.locator('.section-header').filter({ hasText: 'Closed' });
    const rightClick = (item) => item.click({ button: 'right' });
    const choose = (name) => menu.getByRole('button', { name, exact: true }).click();
    const menuItems = () => menu.locator(':scope > button').allTextContents();
    const nativeTabs = () => worker.evaluate(() => chrome.tabs.query({}));
    const state = () => panel.evaluate(async () => (await chrome.runtime.sendMessage({ type: 'panel-state' })).value);
    const children = (id) => panel.locator(`[data-children-of="${id}"] > [data-item-id]`);
    const idsIn = (id) => children(id).evaluateAll((rows) => rows.map((row) => row.dataset.itemId));
    const modelId = (nativeId) => eventually(() => worker.evaluate(async (id) => {
      const { reciprocityBindings } = await chrome.storage.session.get('reciprocityBindings');
      return new Map(reciprocityBindings.tabs).get(id)?.id;
    }, nativeId), Boolean);
    const open = async (name, owner = windowId, url = 'about:blank#' + name) => {
      const native = await worker.evaluate((options) => chrome.tabs.create(options), { windowId: owner, url, active: false });
      return { native: native.id, id: await modelId(native.id), url };
    };
    const action = (request) => panel.evaluate((action) => new Promise((resolve, reject) => {
      const port = chrome.runtime.connect({ name: 'tree-panel' });
      port.onMessage.addListener((reply) => {
        if (reply.done !== 1) return;
        port.disconnect();
        if (reply.error) reject(new Error(reply.error));
        else resolve(reply.result);
      });
      port.postMessage({ action, ack: 1 });
    }), request);
    const move = (ids, target) => action({ type: 'drop', ids, target, position: 'inside' });
    // #331: new folders and Closed groups, paths and folders start collapsed; these checks act on open rows.
    const closeTab = async (id) => {
      const result = await action({ type: 'close-tab', id });
      await expandAll(panel);
      return result;
    };
    const nameNew = async (name) => {
      const input = panel.locator('.inline-rename');
      await input.waitFor();
      const id = await input.evaluate((field) => field.closest('[data-item-id]').dataset.itemId);
      await input.fill(name);
      await input.press('Enter');
      await title(live(id)).getByText(name, { exact: true }).waitFor();
      return id;
    };
    const folder = async (parent, name) => {
      await rightClick(title(live(parent)));
      await choose('New Folder');
      const id = await nameNew(name);
      await expandAll(panel);
      return id;
    };
    const closeMenu = async (id) => {
      await rightClick(title(live(id)));
      await choose('Close');
      await expandAll(panel);
    };
    await expandAll(panel);
    const createTabs = (count, prefix) =>
      Promise.all(Array.from({ length: count }, (_, index) => open(prefix + '-' + index)));

    await t.test('BF6 / CS4 / CS8 / RW1 / ST-10: one Closed card with flat rows or nested window group rows', async () => {
      await panel.emulateMedia({ colorScheme: 'light' });
      const section = panel.locator('.boxed-section').filter({ has: header });
      const groups = section.locator(':scope > .section-body > .closed-card');
      const headings = groups.locator('.section-subheader .section-title');
      const background = (locator) => locator.evaluate((node) => getComputedStyle(node).backgroundColor);
      const firstRowIconOffset = async (group) => {
        const icon = group.locator(':scope > div > .row').first().locator('.row-icon');
        return (await rowBox(icon)).x - (await rowBox(section)).x;
      };
      const tabs = await createTabs(2, 'bf6-first');
      for (const { id } of tabs) {
        await closeTab(id);
        await closed(id).waitFor();
      }
      assert.equal(await header.locator('.count-pill').textContent(), '2');
      assert.equal(await section.count(), 1);
      assert.equal(await groups.count(), 1);
      assert.deepEqual(await headings.allTextContents(), []);
      assert.equal(await background(section), 'rgb(255, 255, 255)');
      assert.equal(await background(groups.first()), 'rgba(0, 0, 0, 0)');
      assert.equal((await rowBox(header)).height, 34);
      assert.equal(await background(header), 'rgb(236, 236, 238)');
      // Closed preserves the tab's Tree path, so measure the first top-level row in the card.
      const flatOffset = await firstRowIconOffset(groups.first());
      // At depth zero the icon follows 3 px row padding, 6 px inner padding, a 10 px triangle and a 6 px gap.
      assert.equal(flatOffset, 3 + 6 + 10 + 6 + 16);
      const cardTabs = () => groups.first().locator('.row-tab').evaluateAll(
        (rows) => rows.map((row) => row.dataset.closedId).sort());
      const expected = tabs.map(({ id }) => id).sort();
      assert.deepEqual(await cardTabs(), expected);

      const second = await worker.evaluate(() => chrome.windows.create({ url: 'about:blank#bf6-window', focused: false }));
      await eventually(() => headings.allTextContents(), ['Window 1']);
      const other = await open('bf6-second', second.id);
      await closeTab(other.id);
      await closed(other.id).waitFor();
      await eventually(() => headings.allTextContents(), ['Window 1', 'Window 2']);
      assert.deepEqual(await cardTabs(), expected);
      assert.equal(await groups.count(), 2);
      for (const subheader of await groups.locator('.section-subheader').all()) {
        const box = await rowBox(subheader);
        assert.equal(box.height, 28);
        assert.equal((await rowBox(subheader.locator('.triangle'))).x - box.x, 25);
      }
      assert.equal(await firstRowIconOffset(groups.first()), flatOffset + 16);
      assert.equal(await firstRowIconOffset(groups.last()), flatOffset + 16);
      const firstGroup = await rowBox(groups.first());
      assert.equal((await rowBox(groups.last())).y, firstGroup.y + firstGroup.height);

      await worker.evaluate((id) => chrome.windows.remove(id), second.id);
      await eventually(() => headings.allTextContents(), (titles) =>
        titles.length === 2 && titles[0] === 'Window 1' && titles[1].startsWith('Window · closed '));
      assert.deepEqual(await cardTabs(), expected);
      assert.ok(await groups.nth(1).getByText('about:blank#bf6-window', { exact: true }).isVisible());

      await header.click();
      await groups.first().waitFor({ state: 'hidden' });
      assert.equal((await rowBox(section)).height, 34);
      const corners = await header.evaluate((node) => {
        const style = getComputedStyle(node);
        return [style.borderTopLeftRadius, style.borderTopRightRadius,
          style.borderBottomRightRadius, style.borderBottomLeftRadius];
      });
      assert.deepEqual(corners, ['6px', '6px', '6px', '6px']);
      await header.click();
      await groups.first().waitFor();

      await panel.evaluate(() => chrome.runtime.sendMessage({ type: 'clear-closed-history' }));
      await panel.getByRole('button', { name: 'Closed 0', exact: true }).waitFor();
    });

    await t.test('CL-01: closing six items keeps the folder hierarchy and closes its native tabs without a dialog', async () => {
      const clients = await folder(root, 'Clients');
      const old = await folder(clients, 'Old');
      const tabs = await createTabs(5, 'client');
      await move(tabs.slice(0, 3).map(({ id }) => id), clients);
      await move(tabs.slice(3).map(({ id }) => id), old);
      await closeMenu(clients);
      await reveal(panel, closed(clients));
      assert.equal(await panel.locator('dialog[open]').count(), 0);
      assert.equal(await panel.locator(`[data-closed-children-of="${clients}"]`).locator(`[data-closed-id="${old}"]`).count(), 1);
      assert.equal((await nativeTabs()).filter(({ id }) => tabs.some(({ native }) => native === id)).length, 0);
    });

    await t.test('CL-02: closing 12 tabs and 3 subfolders asks first, and Cancel leaves them open', async () => {
      const work = await folder(root, 'Work');
      const subfolders = [];
      for (const name of ['North', 'South', 'West']) subfolders.push(await folder(work, name));
      const tabs = await createTabs(12, 'work');
      for (const [index, subfolder] of subfolders.entries()) {
        await move(tabs.slice(index * 4, index * 4 + 4).map(({ id }) => id), subfolder);
      }
      await closeMenu(work);
      const dialog = panel.getByRole('dialog', { name: 'Close folder "Work"?' });
      await dialog.getByText('This closes 12 tabs and 3 folders. You can restore them from Closed.').waitFor();
      await dialog.getByRole('button', { name: 'Cancel' }).click();
      await live(work).waitFor();
      assert.equal((await nativeTabs()).filter(({ id }) => tabs.some(({ native }) => native === id)).length, 12);
      assert.equal(await closed(work).count(), 0);
    });

    await t.test('CL-03: a populated Tree is protected and an empty Tree leaves no history', async () => {
      await panel.locator('#new-tree').click();
      const home = await nameNew('Home');
      const tab = await open('home');
      await move([tab.id], home);
      await closeMenu(home);
      await panel.getByRole('status').filter({ hasText: 'Only Trees without tabs can be closed.' }).waitFor();
      await closeTab(tab.id);
      await closed(tab.id).waitFor();
      await closeMenu(home);
      await live(home).waitFor({ state: 'detached' });
      assert.equal(await panel.locator('.closed-card .row-tree').getByText('Home', { exact: true }).count(), 1);
      const saved = await state();
      assert.equal(saved.closed.groups.flatMap(({ items }) => items).some(({ id }) => id === home), false);
    });

    await t.test('CL-04 and TH2: double-click recreates missing parents and reopens browser back history', async () => {
      const before = 'https://arbora-closed.invalid/before';
      const after = 'https://arbora-closed.invalid/after';
      await context.route('https://arbora-closed.invalid/**', (route) =>
        route.fulfill({ contentType: 'text/html', body: '<title>Synthetic history</title>' }));
      const outer = await folder(root, 'Outer');
      const inner = await folder(outer, 'Inner');
      const tab = await open('history', windowId, before);
      await eventually(nativeTabs, (tabs) => tabs.some(({ id, url, status }) =>
        id === tab.native && url === before && status === 'complete'));
      await worker.evaluate(({ id, url }) => chrome.tabs.update(id, { url }), { id: tab.native, url: after });
      await eventually(nativeTabs, (tabs) => tabs.some(({ id, url, status }) =>
        id === tab.native && url === after && status === 'complete'));
      await move([tab.id], inner);
      await closeTab(tab.id);
      await closed(tab.id).waitFor();
      const saved = await state();
      assert.ok(saved.closed.groups.flatMap(({ items }) => items).find(({ id }) => id === tab.id).vivaldiSessionId);
      await closeMenu(outer);
      await closed(outer).waitFor();
      await title(closed(tab.id)).dblclick();
      await live(tab.id).waitFor();
      const recreated = await live(tab.id).evaluate((row) => {
        const inner = row.parentElement.previousElementSibling;
        const outer = inner.parentElement.previousElementSibling;
        return [outer.querySelector('.row-title').textContent, inner.querySelector('.row-title').textContent];
      });
      assert.deepEqual(recreated, ['Outer', 'Inner']);
      const reopened = await eventually(nativeTabs, (tabs) => tabs.some(({ url, active }) => url === after && active));
      await worker.evaluate((id) => chrome.tabs.goBack(id), reopened.find(({ url }) => url === after).id);
      await eventually(nativeTabs, (tabs) => tabs.some(({ url, active }) => url === before && active));
      await closed(tab.id).waitFor({ state: 'detached' });
      await worker.evaluate((id) => chrome.tabs.update(id, { active: true }), panelTabId);

      // Repeat with the browser session still available, but request a background restore this time.
      await closeTab(tab.id);
      await closed(tab.id).waitFor();
      await title(closed(tab.id)).click({ button: 'middle' });
      await live(tab.id).waitFor();
      const background = (await nativeTabs()).find(({ url }) => url === before);
      assert.equal(background.active, false);
      await worker.evaluate((id) => chrome.tabs.goForward(id), background.id);
      await eventually(nativeTabs, (tabs) => tabs.some(({ url, active }) => url === after && !active));
    });

    await t.test('CL-05 and UN2: middle-click reopens in the background, using the URL when the native session is gone', async () => {
      const tab = await open('background');
      await closeTab(tab.id);
      await closed(tab.id).waitFor();
      await worker.evaluate(() => {
        self.readRecentForClosedTest = chrome.sessions.getRecentlyClosed.bind(chrome.sessions);
        chrome.sessions.getRecentlyClosed = async () => [];
      });
      try {
        const active = (await nativeTabs()).find((tab) => tab.windowId === windowId && tab.active).id;
        await title(closed(tab.id)).click({ button: 'middle' });
        await live(tab.id).waitFor();
        const browserTabs = await eventually(nativeTabs, (tabs) => tabs.some(({ url }) => url === tab.url));
        assert.equal(browserTabs.find((tab) => tab.windowId === windowId && tab.active).id, active);
        assert.equal(browserTabs.find(({ url }) => url === tab.url).active, false);
        assert.equal(await live(tab.id).evaluate((row) => row.classList.contains('row-unread')), false);
      } finally {
        await worker.evaluate(() => { chrome.sessions.getRecentlyClosed = self.readRecentForClosedTest; });
      }
    });

    await t.test('CL-06: dragging a closed folder into another Tree restores its whole subtree there', async () => {
      await panel.locator('#new-tree').click();
      const home = await nameNew('Drop Home');
      const client = closed(await eventually(async () => {
        const { closed: history } = await state();
        return history.groups.flatMap(({ items }) => items).find(({ name }) => name === 'Clients')?.id;
      }, Boolean));
      const id = await client.getAttribute('data-closed-id');
      const box = await rowBox(live(home));
      await title(client).dragTo(live(home), { targetPosition: { x: box.width / 2, y: box.height / 2 } });
      await reveal(panel, live(id));
      await eventually(() => idsIn(home), [id]);
      await eventually(() => panel.locator(`[data-children-of="${id}"] .row-tab`).count(), 5);
      await closed(id).waitFor({ state: 'detached' });
    });

    await t.test('CL6 and CL7: drag restores into another browser window; group Delete removes its history', async () => {
      const second = await worker.evaluate(() => chrome.windows.create({ url: 'about:blank#destination', focused: false }));
      const remainingId = await modelId(second.tabs[0].id);
      await live(remainingId).waitFor();
      const destination = await live(remainingId).evaluate((row) => row.parentElement.dataset.childrenOf);
      const drop = await folder(destination, 'Cross-window destination');
      const tab = await open('cross-window');
      await closeTab(tab.id);
      const sourceRow = closed(tab.id);
      // Scroll the full row into view before pressing the mouse on its title.
      await sourceRow.evaluate((row) => row.scrollIntoView({ block: 'nearest' }));
      const source = title(sourceRow);
      const from = await rowBox(source);
      const to = await rowBox(live(drop));
      await source.dragTo(live(drop), {
        sourcePosition: { x: from.width / 2, y: from.height / 2 },
        targetPosition: { x: to.width / 2, y: to.height / 2 },
        steps: 3,
      });
      await live(tab.id).waitFor();
      await eventually(() => idsIn(drop), [tab.id]);
      const restored = await eventually(nativeTabs, (tabs) => tabs.some(({ url }) => url === tab.url));
      assert.equal(restored.find(({ url }) => url === tab.url).windowId, second.id);

      await worker.evaluate((id) => chrome.windows.remove(id), second.id);
      const groupHeader = panel.locator('.section-subheader', { hasText: 'Window · closed' });
      await groupHeader.waitFor();
      await rightClick(groupHeader);
      await choose('Clear');
      await groupHeader.waitFor({ state: 'detached' });
      assert.equal(await closed(tab.id).count(), 0);
    });

    await t.test('CL-07: item menu, permanent delete, and red confirmation for nine selected tabs', async () => {
      const tabs = await createTabs(10, 'delete');
      for (const { id } of tabs) {
        await closeTab(id);
        await closed(id).waitFor();
      }
      await rightClick(title(closed(tabs[0].id)));
      assert.deepEqual(await menuItems(), ['Restore', 'Copy URL', 'Clear', 'Clear All']);
      await choose('Clear');
      await closed(tabs[0].id).waitFor({ state: 'detached' });
      for (const { id } of tabs.slice(1)) await title(closed(id)).click({ modifiers: ['Control'] });
      await rightClick(title(closed(tabs[1].id)));
      assert.deepEqual(await menuItems(), ['Restore 9 Tabs', 'Clear 9 Tabs', 'Clear All']);
      await choose('Clear 9 Tabs');
      const dialog = panel.getByRole('dialog', { name: 'Clear 9 closed items permanently?' });
      const remove = dialog.getByRole('button', { name: 'Clear 9 Items' });
      assert.equal(await remove.evaluate((button) => getComputedStyle(button).backgroundColor), 'rgb(198, 40, 40)');
      await dialog.getByRole('button', { name: 'Cancel' }).click();
      assert.equal(await panel.locator('.row-closed.row-selected').count(), 9);
      await rightClick(title(closed(tabs[1].id)));
      await choose('Clear 9 Tabs');
      await remove.click();
      for (const { id } of tabs.slice(1)) await closed(id).waitFor({ state: 'detached' });
    });

    await t.test('CL-08: Closed header expands and collapses; Views has no Closed toggle or Delete All', async () => {
      await rightClick(header);
      assert.deepEqual(await menuItems(), ['Expand All', 'Collapse All', 'Clear All', 'Views']);
      await choose('Collapse All');
      const homeTree = panel.locator('.closed-card .row-tree').filter({ hasText: 'Home' });
      const homeToggle = homeTree.locator('.triangle');
      const homeTab = homeTree.locator('xpath=following-sibling::div[1]').locator('.row-tab');
      await eventually(() => homeToggle.getAttribute('aria-expanded'), 'false');
      await homeTab.waitFor({ state: 'hidden' });
      assert.equal(await panel.locator('.closed-card .section-subheader').count(), 0);
      await rightClick(header);
      await choose('Expand All');
      await eventually(() => homeToggle.getAttribute('aria-expanded'), 'true');
      await homeTab.waitFor();
      await rightClick(header);
      await choose('Views');
      await submenu.waitFor();
      assert.deepEqual(await submenu.getByRole('menuitemcheckbox').allTextContents(),
        ['Other Windows', 'Unread Tabs', 'Duplicate Tabs', 'Inactive Tabs', 'Hibernated Tabs']);
      assert.ok(await submenu.getByRole('button', { name: 'Synced Tabs' }).isDisabled()); // Disconnected Sync keeps this placeholder disabled.
      await panel.keyboard.press('Escape');
    });

    await t.test('CL2 and CL5: the earlier history follows its window, and group restore recreates the whole window', async () => {
      const second = await worker.evaluate(() => chrome.windows.create({ url: 'about:blank#remaining', focused: false }));
      const remainingId = await modelId(second.tabs[0].id);
      const earlier = await open('earlier', second.id);
      await closeTab(earlier.id);
      await closed(earlier.id).waitFor();
      await worker.evaluate((id) => chrome.windows.remove(id), second.id);
      const groupHeader = panel.locator('.section-subheader', { hasText: 'Window · closed' });
      await groupHeader.waitFor();
      assert.equal(await closed(earlier.id).locator('xpath=ancestor::div[contains(@class,"closed-card")]').getByText('about:blank#remaining', { exact: true }).count(), 1);
      await rightClick(groupHeader);
      assert.deepEqual(await menuItems(), ['Restore Window', 'Clear', 'Clear All']);
      await panel.keyboard.press('Escape');
      await groupHeader.dblclick();
      await live(remainingId).waitFor();
      assert.equal(await groupHeader.count(), 0);
      assert.equal(await closed(earlier.id).count(), 1);
      const earlierGroup = await eventually(state, (value) =>
        value.closed.groups.some(({ windowRef, items }) => windowRef && items.some(({ id }) => id === earlier.id)));
      const restored = earlierGroup.windows.find(({ trees }) => trees.some(({ children }) => children.some(({ id }) => id === remainingId)));
      assert.equal(earlierGroup.closed.groups.find(({ items }) => items.some(({ id }) => id === earlier.id)).windowRef, restored.id);
    });

    await t.test('CL5: restoring an item in a closed window brings back its owner window', async () => {
      const second = await worker.evaluate(() => chrome.windows.create({ url: 'about:blank#last-tab', focused: false }));
      const last = await modelId(second.tabs[0].id);
      await closeTab(last);
      const groupHeader = panel.locator('.section-subheader', { hasText: 'Window · closed' });
      await groupHeader.waitFor();
      await reveal(panel, closed(last));
      await title(closed(last)).dblclick();
      await live(last).waitFor();
      assert.equal(await groupHeader.count(), 0);
    });

    await t.test('CL4/CL5 (#161): every published reopened window contains only its restored tabs', async () => {
      const source = await worker.evaluate(() => chrome.windows.create({ url: 'about:blank#reopen-first', focused: false }));
      const first = await modelId(source.tabs[0].id);
      const second = await open('reopen-second', source.id);
      await worker.evaluate((id) => chrome.windows.remove(id), source.id);
      const groupHeader = panel.locator('.section-subheader', { hasText: 'Window · closed' });
      await groupHeader.waitFor();
      const flatTabs = (nodes) => nodes.flatMap((node) => node.kind === 'tab' ? [node] : flatTabs(node.children));
      const group = (await state()).closed.groups.find(({ closedWindow, items }) =>
        closedWindow && flatTabs(items).some(({ id }) => id === first));
      const restoredId = group.closedWindow.id;
      const expected = [first, second.id];

      // Read every publication. A state poll can miss a row inserted and removed by queued events.
      await panel.evaluate((id) => new Promise((resolve) => {
        const port = chrome.runtime.connect({ name: 'tree-panel' });
        const publications = [];
        const tabs = (nodes) => nodes.flatMap((node) => node.kind === 'tab' ? [node.id] : tabs(node.children));
        port.onMessage.addListener((message) => {
          const window = message.state?.windows.find((item) => item.id === id);
          if (window) publications.push(tabs(window.trees));
          if (message.done === 1) resolve();
        });
        window.finishReopenObservation = () => new Promise((done) => {
          port.onMessage.addListener((message) => {
            if (message.done !== 2) return;
            port.disconnect();
            delete window.finishReopenObservation;
            done(publications);
          });
          port.postMessage({ action: { type: 'refresh' }, ack: 2 });
        });
        port.postMessage({ action: { type: 'connect' }, ack: 1 });
      }), restoredId);
      await groupHeader.dblclick();
      await eventually(async () => {
        const restored = (await state()).windows.find(({ id }) => id === restoredId);
        return restored && flatTabs(restored.trees).map(({ id }) => id);
      }, expected);
      const publications = await panel.evaluate(() => window.finishReopenObservation());
      assert.ok(publications.length);
      for (const ids of publications) assert.deepEqual(ids, expected);
    });

    await t.test('CL-10: the Closed section stays visible with count 0', async () => {
      await panel.evaluate(() => chrome.runtime.sendMessage({ type: 'clear-closed-history' }));
      await panel.getByRole('button', { name: 'Closed 0', exact: true }).waitFor();
    });

    await t.test('SW2: Closed heading Clear All asks first, Cancel keeps history, and confirmation clears it', async () => {
      const item = await open('clear-all-heading');
      await closeTab(item.id);
      await closed(item.id).waitFor();
      await rightClick(header);
      await choose('Clear All');
      const cancelDialog = panel.getByRole('dialog', { name: 'Clear all closed items?' });
      await cancelDialog.getByRole('button', { name: 'Cancel' }).click();
      await closed(item.id).waitFor();
      await rightClick(header);
      await choose('Clear All');
      const confirmDialog = panel.getByRole('dialog', { name: 'Clear all closed items?' });
      await confirmDialog.getByRole('button', { name: 'Clear All', exact: true }).click();
      await closed(item.id).waitFor({ state: 'detached' });
      await panel.getByRole('button', { name: 'Closed 0', exact: true }).waitFor();
    });
  });
});

async function eventually(read, expected) {
  const check = typeof expected === 'function' ? expected : (value) => isDeepStrictEqual(value, expected);
  const end = Date.now() + 8000;
  let value;
  do {
    value = await read();
    if (check(value)) return value;
    await new Promise((resolve) => setTimeout(resolve, 40));
  } while (Date.now() < end);
  if (typeof expected === 'function') assert.ok(check(value), `Condition failed for ${JSON.stringify(value)}`);
  else assert.deepEqual(value, expected);
}
