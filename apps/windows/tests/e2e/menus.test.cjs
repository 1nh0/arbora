'use strict';

const assert = require('node:assert/strict');
const { isDeepStrictEqual } = require('node:util');
const { expandAll, reveal } = require('./expansion.cjs');
const { browserTest, withExtension } = require('./harness.cjs');

// RM-01, RM-03, RM-04, RM-05, RM-08: the right-click menus, in a disposable profile with synthetic tabs.
browserTest('right-click menus on tabs, folders, Trees, several tabs and headers', async (t) => {
  await withExtension(async ({ context, panel, worker }) => {
    await panel.setViewportSize({ width: 430, height: 900 });
    await panel.locator('#new-tree:enabled').waitFor();
    const root = await panel.locator('#trees .row-tree').first().getAttribute('data-item-id');
    const row = (id) => panel.locator(`#trees .cards [data-item-id="${id}"]`);
    const title = (id) => row(id).locator('.row-title');
    const menu = panel.locator('.context-menu:not(.submenu):popover-open');
    const submenu = panel.locator('.context-menu.submenu:popover-open');
    const children = (id) => panel.locator(`[data-children-of="${id}"] > .row[data-item-id]`);
    const childIds = (id) => children(id).evaluateAll((rows) => rows.map((item) => item.dataset.itemId));
    const selected = () => panel.locator('#trees .cards .row-selected').evaluateAll((rows) => rows.map((item) => item.dataset.itemId));
    const selectTabs = async (ids) => {
      const active = await panel.locator('#trees .cards .row-tab.row-active').getAttribute('data-item-id');
      const toggle = async (id) => {
        await reveal(panel, title(id));
        await title(id).click({ modifiers: ['Control'] });
      };
      // If the active tab is in the set, start with it so the later clicks cannot toggle it off.
      if (ids.includes(active)) await toggle(active);
      for (const id of ids) if (id !== active) await toggle(id);
      if (!ids.includes(active)) await toggle(active);
      assert.deepEqual((await selected()).sort(), [...ids].sort());
    };
    const nativeTabs = () => panel.evaluate(() => chrome.tabs.query({}));
    const modelId = (nativeId) => eventually(() => worker.evaluate(async (id) => {
      const { reciprocityBindings } = await chrome.storage.session.get('reciprocityBindings');
      return new Map(reciprocityBindings.tabs).get(id)?.id;
    }, nativeId), Boolean);
    const open = async (name) => {
      const tab = await worker.evaluate((url) => chrome.tabs.create({ url, active: false }), 'about:blank#' + name);
      return { native: tab.id, id: await modelId(tab.id) };
    };
    // #331: rows start collapsed (new folders and Trees, Closed groups); open what hides the target.
    const rightClick = async (locator) => {
      await reveal(panel, locator);
      await locator.click({ button: 'right' });
      await menu.waitFor();
    };
    // The menu as text: items in order, '|' for a separator; a greyed item ends with ' (grey)'.
    const items = () => menu.locator(':scope > button, :scope > hr').evaluateAll((nodes) => nodes.map((node) =>
      node.tagName === 'HR' ? '|' : node.textContent + (node.disabled ? ' (grey)' : '')));
    const choose = (label) => menu.getByRole('button', { name: label, exact: true }).click();
    const rename = panel.locator('.inline-rename');
    const folderIn = async (parent, name) => {
      await rightClick(title(parent));
      await choose('New Folder');
      await rename.waitFor();
      const id = await rename.evaluate((input) => input.closest('[data-item-id]').dataset.itemId);
      await rename.fill(name);
      await rename.press('Enter');
      await row(id).getByText(name, { exact: true }).waitFor();
      await expandAll(panel);
      return id;
    };
    const place = (id, target, position = 'inside') => panel.evaluate((message) => new Promise((resolve) => {
      const port = chrome.runtime.connect({ name: 'tree-panel' });
      port.onMessage.addListener((reply) => { if (reply.done === 1) { port.disconnect(); resolve(); } });
      port.postMessage({ action: { type: 'drop', ...message }, ack: 1 });
    }), { ids: [id], target, position });

    // The pinned Chromium exits after a native discard, so hibernate and reload are only recorded.
    await worker.evaluate(() => {
      globalThis.recorded = [];
      for (const name of ['discard', 'reload']) {
        chrome.tabs[name] = (id) => { recorded.push([name, id]); return Promise.resolve(); };
      }
    });
    const recorded = () => worker.evaluate(() => recorded.splice(0));
    await expandAll(panel);
    const work = await folderIn(root, 'Work');
    const single = await open('single');
    await place(single.id, work);
    await eventually(() => childIds(work), [single.id]);

    await t.test('FB3 and TH2: native menu geometry, colours, focus and font size', async () => {
      await panel.waitForFunction(() => document.documentElement.style.fontSize === '13px');
      await panel.evaluate(() => chrome.storage.local.set({ appearance: { theme: 'light' } }));
      await panel.locator('html[data-theme="light"]').waitFor();
      await rightClick(title(single.id));
      const item = menu.getByRole('button', { name: 'New Tab', exact: true });
      const style = (locator, ...properties) => locator.evaluate((element, names) =>
        names.map((name) => getComputedStyle(element)[name]), properties);
      assert.deepEqual(await style(menu, 'backgroundColor', 'borderTopColor', 'borderTopWidth',
        'borderRadius', 'padding', 'minWidth', 'boxShadow', 'outlineStyle'),
      ['rgb(255, 255, 255)', 'rgb(208, 208, 208)', '1px', '8px', '4px', '220px', 'rgba(0, 0, 0, 0.133) 0px 4px 12px 0px', 'none']);
      assert.deepEqual(await style(item, 'height', 'fontSize', 'color', 'borderRadius', 'outlineStyle'),
        ['28px', '13px', 'rgb(26, 26, 26)', '4px', 'none']);
      assert.equal(await menu.locator('[data-highlighted]').count(), 0);
      const label = await item.locator('.menu-label').boundingBox();
      assert.equal(label.x - (await menu.boundingBox()).x, 48);
      assert.deepEqual(await style(menu.locator('hr').first(), 'borderTopWidth', 'borderTopColor', 'marginTop', 'marginBottom'),
        ['1px', 'rgb(229, 229, 229)', '8px', '8px']);
      assert.deepEqual(await style(menu.getByRole('button', { name: 'Pin', exact: true }), 'color'), ['rgb(160, 160, 160)']);
      assert.equal(await item.locator('u').textContent(), 'N');
      assert.deepEqual(await style(item.locator('u'), 'textDecorationLine'), ['underline']);
      assert.equal(await menu.getByRole('button', { name: 'New Window', exact: true }).locator('u').textContent(), 'W');
      assert.ok((await menu.locator('.menu-shortcut').allTextContents()).every((hint) => hint === ''));
      assert.deepEqual(await style(item.locator('.menu-shortcut'), 'textAlign', 'color'), ['end', 'rgb(107, 107, 107)']);
      await item.hover();
      assert.deepEqual(await style(item, 'backgroundColor', 'outlineStyle'), ['rgb(223, 246, 249)', 'none']);
      await panel.evaluate(() => chrome.storage.local.set({ appearance: { fontSize: 17, theme: 'dark' } }));
      await panel.waitForFunction(() => document.documentElement.style.fontSize === '17px');
      assert.deepEqual(await style(item, 'fontSize', 'color', 'backgroundColor'),
        ['17px', 'rgb(230, 230, 230)', 'rgb(23, 58, 64)']);
      assert.equal((await item.boundingBox()).height, 28);
      assert.deepEqual(await style(menu, 'backgroundColor'), ['rgb(42, 42, 46)']);
      await panel.keyboard.press('Escape');
      await menu.waitFor({ state: 'hidden' });
      await panel.evaluate(() => chrome.storage.local.remove('appearance'));
      await panel.waitForFunction(() => document.documentElement.style.fontSize === '13px');
    });

    await t.test('SV3: hovering opens a separate Views card on the right or left, aligned to its item', async () => {
      await panel.setViewportSize({ width: 850, height: 900 });
      const source = await row(root).boundingBox();
      const owner = menu.getByRole('button', { name: 'Views', exact: true });
      for (const side of ['right', 'left']) {
        const x = side === 'right' ? source.x + 16 : source.x + source.width - 16;
        await panel.mouse.click(x, source.y + source.height / 2, { button: 'right' });
        await owner.hover();
        await submenu.waitFor();
        assert.equal(await menu.locator('.submenu').count(), 0);
        const [parentBox, childBox, itemBox] = await Promise.all([menu, submenu, owner].map((locator) => locator.boundingBox()));
        assert.equal(childBox.y, itemBox.y);
        if (side === 'right') assert.ok(childBox.x >= parentBox.x + parentBox.width);
        else assert.ok(childBox.x + childBox.width <= parentBox.x);
        assert.equal(await submenu.getByRole('menuitemcheckbox', { name: 'Other Windows' }).getAttribute('aria-checked'), 'true');
        await menu.getByRole('button', { name: 'Expand All Folders' }).hover();
        await submenu.waitFor({ state: 'hidden' });
        await panel.keyboard.press('Escape');
        await menu.waitFor({ state: 'hidden' });
      }
      await panel.setViewportSize({ width: 430, height: 900 });
    });

    await t.test('CM6: Shift+F10, navigation, submenu keys, Enter, access keys and Escape', async () => {
      const source = title(root);
      const focused = (name) => menu.locator('button:focus').getAttribute('aria-label').then((label) => assert.equal(label, name));
      await source.focus();
      await panel.keyboard.press('Shift+F10');
      await menu.waitFor();
      await focused('New Tab');
      await panel.keyboard.press('ArrowUp');
      await focused('Views');
      await panel.keyboard.press('ArrowRight');
      await submenu.waitFor();
      const subFocus = () => submenu.locator('button:focus').getAttribute('aria-label');
      assert.equal(await subFocus(), 'Other Windows');
      await panel.keyboard.press('ArrowUp');
      assert.equal(await subFocus(), 'Hibernated Tabs'); // Synced Tabs is a greyed placeholder here because Sync is disconnected.
      await panel.keyboard.press('ArrowDown');
      assert.equal(await subFocus(), 'Other Windows');
      await panel.keyboard.press('ArrowLeft');
      await submenu.waitFor({ state: 'hidden' });
      await focused('Views');
      await panel.keyboard.press('Enter');
      await submenu.waitFor();
      await panel.keyboard.press('Escape');
      await menu.waitFor({ state: 'hidden' });
      await submenu.waitFor({ state: 'hidden' });
      assert.equal(await source.evaluate((element) => element === document.activeElement), true);

      await panel.keyboard.press('Shift+F10');
      for (const expected of ['New Folder', 'New Tree', 'New Window', 'Reload', 'Hibernate', 'Tree name font', 'Change Icon…', 'Save Tree']) {
        await panel.keyboard.press('ArrowDown');
        await focused(expected);
      }
      assert.equal(await menu.locator('button:focus').evaluate((item) => getComputedStyle(item).backgroundColor),
        'rgb(223, 246, 249)');
      await panel.keyboard.press('Enter');
      await menu.waitFor({ state: 'hidden' });
      await panel.getByText('Choose a session folder in Settings first.', { exact: true }).waitFor();

      await source.press('Shift+F10');
      await panel.keyboard.press('V');
      await submenu.waitFor();
      await panel.keyboard.press('s'); // Disabled placeholder access key cannot run.
      assert.equal(await submenu.isVisible(), true);
      await panel.keyboard.press('u');
      await submenu.waitFor({ state: 'hidden' });
      await panel.waitForFunction(async () => (await chrome.storage.local.get('views')).views?.unread === false);
      await source.press('Shift+F10');
      await panel.keyboard.press('v');
      assert.equal(await submenu.getByRole('menuitemcheckbox', { name: 'Unread Tabs' }).getAttribute('aria-checked'), 'false');
      await panel.keyboard.press('u');
      await menu.waitFor({ state: 'hidden' });

      await source.press('Shift+F10');
      await panel.keyboard.press('f');
      await menu.waitFor({ state: 'hidden' });
      await rename.waitFor();
      const folderId = await rename.evaluate((input) => input.closest('[data-item-id]').dataset.itemId);
      await rename.press('Escape');
      await rightClick(title(folderId));
      await choose('Close');
      await row(folderId).waitFor({ state: 'detached' });
    });

    await t.test('RM-01: the tab menu has the RM1 items in order, with Pin and bookmarks greyed', async () => {
      await rightClick(title(single.id));
      assert.deepEqual(await items(), [
        'New Tab', 'New Folder', 'New Window', 'Duplicate', '|',
        'Activate', 'Reload', 'Hibernate', '|', 'Pin (grey)', '|', 'Rename', '|', 'Copy URL', 'Move to Folder', '|',
        'Save as Bookmark (grey)', 'Save All as Bookmark (grey)', '|', 'Close', '|',
        'Expand All Folders', 'Collapse All Folders',
      ]);
      assert.equal(await menu.getByText('Save Session').count(), 0);
      await panel.keyboard.press('Escape');
      await menu.waitFor({ state: 'hidden' });
    });

    await t.test('RM1: New Tab, Duplicate and Close from the tab menu act on the right-clicked tab', async () => {
      const before = new Set((await nativeTabs()).map(({ id }) => id));
      await rightClick(title(single.id));
      await choose('New Tab');
      const created = await eventually(() => nativeTabs().then((tabs) => tabs.find((tab) => !before.has(tab.id))?.id), Number.isInteger);
      const createdId = await modelId(created);
      await eventually(() => childIds(work), [single.id, createdId]);
      await rightClick(title(createdId));
      await choose('Close');
      await eventually(() => childIds(work), [single.id]);
      await eventually(() => nativeTabs().then((tabs) => tabs.some(({ id }) => id === created)), false);
      // Chromium can pick a fixture tab when the active new tab closes.
      await panel.bringToFront();
    });

    await t.test('RM1/RM2: Reload, Hibernate and Expand / Collapse All Folders', async () => {
      const inner = await folderIn(work, 'Inner');
      await rightClick(title(work));
      await choose('Collapse All Folders');
      await eventually(() => row(inner).count(), 1);
      await eventually(() => panel.locator(`[data-children-of="${inner}"]`).count(), 1);
      await rightClick(title(single.id));
      await choose('Expand All Folders');
      await recorded();
      await rightClick(title(single.id));
      await choose('Reload');
      await eventually(recorded, [['reload', single.native]]);
      await rightClick(title(single.id));
      await choose('Hibernate');
      await eventually(recorded, [['discard', single.native]]);
      // Folder: reloads and hibernates every tab below it.
      await rightClick(title(work));
      await choose('Reload');
      await eventually(recorded, [['reload', single.native]]);
      await rightClick(title(work));
      await choose('Hibernate');
      await eventually(recorded, [['discard', single.native]]);
    });

    await t.test('RM-03: the folder menu has Save Folder; Close asks only above the set number of items', async () => {
      await rightClick(title(work));
      assert.deepEqual(await items(), [
        'New Tab', 'New Folder', 'New Window', 'Duplicate', '|', 'Reload', 'Hibernate', '|', 'Rename', '|',
        'Move to Folder', '|', 'Save All as Bookmark (grey)', '|', 'Save Folder', '|', 'Close', '|',
        'Expand All Folders', 'Collapse All Folders',
      ]);
      // A greyed placeholder cannot be run. Save Folder needs a configured folder (NS7).
      assert.equal(await menu.getByRole('button', { name: 'Save All as Bookmark' }).isDisabled(), true);
      await choose('Save Folder');
      await menu.waitFor({ state: 'hidden' });
      await panel.getByText('Choose a session folder in Settings first.', { exact: true }).waitFor();

      const closedTabs = await panel.locator('.closed-card .row-tab').count();
      const closing = await folderIn(root, 'To close');
      const tab = await open('in-closing-folder');
      await place(tab.id, closing);
      await eventually(() => childIds(closing), [tab.id]);
      await rightClick(title(closing));
      await choose('Close');
      await eventually(() => row(closing).count(), 0);
      await eventually(() => nativeTabs().then((tabs) => tabs.some(({ id }) => id === tab.native)), false);
      // CR1: the folder with its tab is in the Closed section, once.
      await reveal(panel, panel.locator('.closed-card .row-folder').getByText('To close', { exact: true }));
      assert.equal(await panel.locator('.closed-card .row-tab').count(), closedTabs + 1);
    });

    await t.test('RM-03: the Tree menu has Save Tree and ends with Views; Default Tree has no Close; Rename greyed', async () => {
      await rightClick(title(root));
      assert.deepEqual(await items(), [
        'New Tab', 'New Folder', 'New Tree', 'New Window', '|', 'Reload', 'Hibernate', '|', 'Rename (grey)', 'Tree name font', 'Change Icon…', '|',
        'Save All as Bookmark (grey)', '|', 'Save Tree', '|', 'Expand All Folders', 'Collapse All Folders', '|', 'Views',
      ]);
      await panel.keyboard.press('Escape');

      await panel.locator('#new-tree').click();
      await rename.waitFor();
      const tree = await rename.evaluate((input) => input.closest('[data-item-id]').dataset.itemId);
      await rename.fill('Second');
      await rename.press('Enter');
      await title(tree).getByText('Second', { exact: true }).waitFor();
      await rightClick(title(tree));
      assert.deepEqual((await items()).filter((item) => /Close|Rename/.test(item)), ['Rename', 'Close']);
      assert.equal(await menu.getByRole('button', { name: 'Save Tree' }).isEnabled(), true);
      // Views › is a submenu of checkboxes; Other Windows is ticked.
      await menu.getByRole('button', { name: /^Views/ }).click();
      const other = submenu.getByRole('menuitemcheckbox', { name: 'Other Windows' });
      assert.equal(await other.getAttribute('aria-checked'), 'true');
      await panel.keyboard.press('Escape');
      await menu.waitFor({ state: 'hidden' });

      // CR3: a Tree with a folder in it can't be closed; the message shows and the item stays enabled.
      const inside = await folderIn(tree, 'Not empty');
      await rightClick(title(tree));
      await choose('Close');
      await panel.getByRole('status').filter({ hasText: 'Only empty Trees can be closed.' }).waitFor();
      await rightClick(title(inside));
      await choose('Close');
      await eventually(() => row(inside).count(), 0);
      await rightClick(title(tree));
      await choose('Close');
      await eventually(() => row(tree).count(), 0);
    });

    await t.test('RM-04: the several-tabs menu, Close 9 Tabs confirmation and New Folder with 9 Tabs', async () => {
      const group = await folderIn(root, 'Nine');
      const nine = [];
      for (let index = 1; index <= 9; index++) {
        const tab = await open('nine-' + index);
        await place(tab.id, group, 'inside');
        nine.push(tab);
      }
      const order = await eventually(() => childIds(group), (ids) => ids.length === 9);
      await selectTabs(order);
      assert.equal((await selected()).length, 9);
      const anchor = order[3];
      await rightClick(title(anchor));
      assert.deepEqual(await items(), [
        'New Folder with 9 Tabs', 'Duplicate 9 Tabs', '|', 'Reload 9 Tabs', '|', 'Hibernate 9 Tabs', '|',
        'Pin 9 Tabs (grey)', '|', 'Move 9 Tabs to Folder', '|', 'Save 9 Tabs as Bookmarks (grey)', '|', 'Close 9 Tabs',
      ]);
      // After a non-closing action the selection stays: Reload 9 Tabs.
      await choose('Reload 9 Tabs');
      assert.equal((await selected()).length, 9);

      // CR2: 9 is above the default 8, so closing asks first. Cancel keeps everything.
      await rightClick(title(anchor));
      await choose('Close 9 Tabs');
      const dialog = panel.getByRole('dialog', { name: 'Close 9 tabs?' });
      await dialog.getByText('You can restore them from Closed.', { exact: true }).waitFor();
      await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
      await dialog.waitFor({ state: 'detached' });
      assert.equal((await selected()).length, 9);
      assert.equal((await childIds(group)).length, 9);

      // New Folder with 9 Tabs: the folder takes the right-clicked tab's place, the tabs follow in tree order,
      // rename opens and the selection is empty.
      await rightClick(title(anchor));
      await choose('New Folder with 9 Tabs');
      await rename.waitFor();
      const made = await rename.evaluate((input) => input.closest('[data-item-id]').dataset.itemId);
      assert.deepEqual(await childIds(made), order);
      assert.equal((await childIds(group))[0], made);
      assert.deepEqual(await selected(), []);
      await rename.press('Escape');

      // Close N Tabs for real: select again, confirm.
      await selectTabs(order);
      await rightClick(title(order[0]));
      await choose('Close 9 Tabs');
      await dialog.getByRole('button', { name: 'Close 9 Tabs', exact: true }).click();
      await eventually(() => childIds(made), []);
      assert.deepEqual(await selected(), []);
      await eventually(() => nativeTabs().then((tabs) => tabs.filter(({ url }) => url.includes('#nine-')).length), 0);
    });

    await t.test('RM-08 (CM1, CM3): an unselected tab clears the selection; Esc, a click elsewhere or another menu closes', async () => {
      const [a, b, c, d] = await Promise.all(['a', 'b', 'c', 'd'].map(open));
      for (const tab of [a, b, c, d]) await place(tab.id, root, 'inside');
      await eventually(() => childIds(root).then((ids) => [a, b, c, d].every(({ id }) => ids.includes(id))), true);
      await selectTabs([a.id, b.id, c.id]);
      assert.equal((await selected()).length, 3);
      await rightClick(title(d.id));
      assert.deepEqual(await selected(), []);
      assert.ok((await items()).includes('Close'));
      await panel.keyboard.press('Escape');
      await menu.waitFor({ state: 'hidden' });

      // Cancelling a menu on a selected tab keeps the selection (CM1).
      await selectTabs([a.id, b.id]);
      await rightClick(title(a.id));
      assert.ok((await items()).includes('Close 2 Tabs'));
      await panel.keyboard.press('Escape');
      await menu.waitFor({ state: 'hidden' });
      assert.equal((await selected()).length, 2);

      // A click elsewhere in the panel closes it; only one menu is open at a time.
      const brand = panel.locator('.header-bar .brand').getByText('Arbora', { exact: true });
      await rightClick(title(a.id));
      await brand.click();
      await menu.waitFor({ state: 'hidden' });
      await rightClick(title(work));
      await title(d.id).click({ button: 'right' });
      await panel.getByRole('button', { name: 'Activate', exact: true }).waitFor();
      assert.equal(await menu.count(), 1);
      await panel.evaluate(() => window.dispatchEvent(new Event('blur')));
      await menu.waitFor({ state: 'hidden' });
      await rightClick(title(root));
      await menu.getByRole('button', { name: 'Views', exact: true }).click();
      await submenu.waitFor();
      await brand.click();
      await menu.waitFor({ state: 'hidden' });
      await submenu.waitFor({ state: 'hidden' });
      await panel.keyboard.press('Escape');
    });

    await t.test('RM-05: the window header menu, and no menu on open-window sub-headers in Closed', async () => {
      const second = await worker.evaluate(() => chrome.windows.create({ url: 'about:blank#second-window', focused: false }));
      await panel.locator('.section-header', { hasText: 'Window 2' }).waitFor();
      await rightClick(panel.locator('.section-header', { hasText: 'Window 2' }));
      assert.deepEqual(await items(), [
        'Rename', '|', 'Save Window', '|', 'Expand All Folders', 'Collapse All Folders', '|', 'Views',
      ]);
      // Other Windows is a shared setting: unticking it leaves only this window's section.
      await menu.getByRole('button', { name: /^Views/ }).click();
      await submenu.getByRole('menuitemcheckbox', { name: 'Other Windows' }).click();
      await eventually(() => panel.locator('.section-header', { hasText: 'Window 2' }).count(), 0);
      // SV3/SE1: with Other Windows unticked, search finds only this window's tabs, in filter and list mode.
      const search = panel.locator('#search');
      const noMatch = panel.getByText('No tabs match', { exact: true });
      for (const mode of ['filter', 'list']) {
        await panel.evaluate((value) => chrome.storage.local.set({ searchMode: value }), mode);
        await search.fill('second-window');
        if (mode === 'list') await noMatch.waitFor();
        // Filter mode: no Tree row of the other window. Its tab may still show in a global view (VW).
        else await panel.locator('.section-header', { hasText: 'Closed' }).waitFor();
        assert.equal(await panel.locator('[data-window-id] .row, .search-list .row').count(), 0);
        await search.fill('');
      }
      await panel.evaluate(() => chrome.storage.local.set({ searchMode: 'filter' }));
      await rightClick(title(root));
      await menu.getByRole('button', { name: /^Views/ }).click();
      await submenu.getByRole('menuitemcheckbox', { name: 'Other Windows' }).click();
      await panel.locator('.section-header', { hasText: 'Window 2' }).waitFor();

      // Closed: the section header has a menu; the sub-headers of open windows have none.
      await panel.locator('.section-header', { hasText: 'Closed' }).click({ button: 'right' });
      await menu.waitFor();
      assert.deepEqual(await items(), ['Expand All', 'Collapse All', '|', 'Clear All', '|', 'Views']);
      await panel.keyboard.press('Escape');
      await menu.waitFor({ state: 'hidden' });
      const subheader = panel.locator('.closed-card .section-subheader').first();
      await subheader.waitFor();
      await subheader.click({ button: 'right' });
      await panel.waitForTimeout(200);
      assert.equal(await menu.count(), 0);
      await worker.evaluate((id) => chrome.windows.remove(id), second.id);
    });

    await t.test('RM2/RM3: New Window opens a Vivaldi window', async () => {
      const before = (await worker.evaluate(() => chrome.windows.getAll())).length;
      await rightClick(title(work));
      await choose('New Window');
      await eventually(() => worker.evaluate(() => chrome.windows.getAll()).then((windows) => windows.length), before + 1);
    });

    await t.test('CD4 / RM3 / RM-03: New Tree appends in the other window and opens inline rename', async () => {
      const local = row(root).locator('xpath=ancestor::div[@data-window-id]');
      const localTrees = () => local.locator('.row-tree').evaluateAll((trees) => trees.map((tree) => tree.dataset.itemId));
      const before = await localTrees();
      const other = await worker.evaluate(() => chrome.windows.create({ url: 'about:blank#other-tree', focused: false }));
      try {
        const tab = row(await modelId(other.tabs[0].id));
        const remote = tab.locator('xpath=ancestor::div[@data-window-id]');
        const remoteTrees = remote.locator('.row-tree');
        await remoteTrees.first().waitFor();
        const previous = await remoteTrees.count();
        await rightClick(remoteTrees.first().locator('.row-title'));
        const newTree = menu.getByRole('button', { name: 'New Tree', exact: true });
        assert.equal(await newTree.locator('u').textContent(), 'T');
        await newTree.click();
        await rename.waitFor();
        assert.equal(await remoteTrees.count(), previous + 1);
        assert.equal(await remoteTrees.last().locator('.inline-rename').inputValue(), 'New Tree');
        assert.equal(await remoteTrees.last().locator('.count-pill').textContent(), '0');
        assert.deepEqual(await localTrees(), before);
        await rename.press('Escape');
      } finally {
        await worker.evaluate((id) => chrome.windows.remove(id), other.id);
      }
    });

    void context;
  });
});

async function eventually(read, expected) {
  const check = typeof expected === 'function' ? expected : (value) => isDeepStrictEqual(value, expected);
  const end = Date.now() + 8_000;
  let value;
  do {
    value = await read();
    if (check(value)) return value;
    await new Promise((resolve) => setTimeout(resolve, 50));
  } while (Date.now() < end);
  if (typeof expected === 'function') assert.ok(check(value), `Condition failed for ${JSON.stringify(value)}`);
  else assert.deepEqual(value, expected);
}
