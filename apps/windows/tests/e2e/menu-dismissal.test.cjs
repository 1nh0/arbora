'use strict';

const assert = require('node:assert/strict');
const { expandAll, reveal } = require('./expansion.cjs');
const { browserTest, withExtension } = require('./harness.cjs');

browserTest('CM3: panel menus share explicit dismissal', async (t) => {
  await withExtension(async ({ panel, worker }) => {
    await panel.setViewportSize({ width: 850, height: 950 });
    await panel.locator('#new-tree:enabled').waitFor();
    for (const title of ['Synthetic Menu Tab', 'Synthetic Closed Tab']) {
      await worker.evaluate((url) => chrome.tabs.create({ url, active: false }),
        'data:text/html,' + encodeURIComponent(`<title>${title}</title>`));
    }

    const treeTab = (title) => panel.locator('.tree-card .row-tab').filter({ hasText: title });
    // #331: the window, Trees, Views and Closed start collapsed; these checks need their rows shown.
    await expandAll(panel);
    const closingTab = treeTab('Synthetic Closed Tab');
    await closingTab.hover();
    await closingTab.locator('.row-close').click();
    const tree = panel.locator('.row-tree .row-title').first();
    const closed = panel.locator('.closed-card');
    const search = panel.locator('#search');
    const menu = panel.locator('.context-menu:not(.submenu):popover-open');
    const cards = panel.locator('.context-menu:popover-open');
    await reveal(panel, panel.locator('[data-tab-view="unread"] .row-tab').filter({ hasText: 'Synthetic Menu Tab' }));
    await reveal(panel, closed.locator('.row-tab').filter({ hasText: 'Synthetic Closed Tab' }));

    async function checkDismissal(target, outside, item) {
      for (const [reason, dismiss] of [
        ['outside click', () => outside.click()],
        ['outside right-click', () => outside.click({ button: 'right' })],
        ['Esc', () => panel.keyboard.press('Escape')],
        ['window blur', () => panel.evaluate(() => window.dispatchEvent(new Event('blur')))],
        ['document becoming hidden', () => panel.evaluate(() => {
          Object.defineProperty(document, 'hidden', { configurable: true, value: true });
          try {
            document.dispatchEvent(new Event('visibilitychange'));
          } finally {
            delete document.hidden;
          }
        })],
      ]) {
        await target.click({ button: 'right' });
        await menu.getByRole('button', { name: item, exact: true }).waitFor();
        assert.equal(await menu.getAttribute('popover'), 'manual');
        await dismiss();
        assert.equal(await cards.count(), 0, reason);
      }
    }

    for (const [name, target, item] of [
      ['tree row', treeTab('Synthetic Menu Tab'), 'New Tab'],
      ['view row', panel.locator('[data-tab-view="unread"] .row-tab').filter({ hasText: 'Synthetic Menu Tab' }), 'Mark as Read'],
      ['Closed row', closed.locator('.row-tab').filter({ hasText: 'Synthetic Closed Tab' }), 'Restore'],
      ['section header', panel.locator('.section-header').filter({ hasText: /^Closed/ }), 'Expand All'],
    ]) {
      await t.test(`${name} closes on outside click, right-click, Esc, blur and visibility loss`, () =>
        checkDismissal(target, search, item));
    }

    await t.test('Views submenu stays open under the pointer and closes with its parent', async () => {
      await tree.click({ button: 'right', position: { x: 16, y: 10 } });
      const views = menu.getByRole('button', { name: 'Views', exact: true });
      await views.hover();
      const submenu = panel.locator('.context-menu.submenu:popover-open');
      const option = submenu.getByRole('menuitemcheckbox', { name: 'Other Windows', exact: true });
      await option.hover();
      assert.equal(await submenu.getAttribute('popover'), 'manual');
      assert.equal(await views.getAttribute('aria-expanded'), 'true');
      assert.equal(await cards.count(), 2);
      await submenu.click({ position: { x: 2, y: 2 } });
      assert.equal(await cards.count(), 2);
      await search.click({ button: 'right' });
      assert.equal(await cards.count(), 0);
    });

    await t.test('opening another context menu replaces the first menu', async () => {
      const row = treeTab('Synthetic Menu Tab');
      // Open the first card to the left of the next right-click target.
      await tree.click({ button: 'right', position: { x: 16, y: 10 } });
      await menu.getByRole('button', { name: 'Save Tree', exact: true }).waitFor();
      await row.click({ button: 'right' });
      await menu.getByRole('button', { name: 'Copy URL', exact: true }).waitFor();
      assert.equal(await cards.count(), 1);
      assert.equal(await menu.getByRole('button', { name: 'Save Tree', exact: true }).count(), 0);
      await panel.keyboard.press('Escape');
    });

    await t.test('session panel menu closes on outside click, right-click, Esc, blur and visibility loss', async () => {
      await panel.getByRole('button', { name: 'Session Management', exact: true }).click();
      await checkDismissal(panel.getByRole('button', { name: '🗑 Trash', exact: true }),
        panel.locator('#session-search'), 'Empty Trash');
    });
  });
});
