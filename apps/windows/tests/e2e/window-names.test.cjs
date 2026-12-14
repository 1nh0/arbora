'use strict';

const assert = require('node:assert/strict');
const { reveal } = require('./expansion.cjs');
const { browserTest, withExtension } = require('./harness.cjs');

const work = 'Synthetic Work Window';
const archive = 'Synthetic Archive Window';
const sessionName = 'Synthetic Window Name Round Trip';
const unreadUrl = 'data:text/html,<title>Synthetic Window Name Result</title>';

browserTest('BF5: rename window headers, keep their names in paths and Closed, and reopen a full session', async (t) => {
  await withExtension(async ({ context, installSettings, panel, worker }) => {
    await installSettings.close();
    await panel.locator('#new-tree:enabled').waitFor();
    const panelUrl = panel.url();
    const header = (page, name) => page.locator('#trees .section-header .window-name').filter({ hasText: new RegExp('^' + name + '$') });
    const headers = panel.locator('#trees .section-header:has([data-icon="window"])');
    const closedLabel = (page, name) => page.locator('#trees .closed-card .section-title')
      .filter({ hasText: new RegExp('^' + name + ' · closed ') });
    const rename = panel.locator('.section-renaming .inline-rename');
    const menu = panel.locator('.context-menu:popover-open');
    const openWindow = (url) => panel.evaluate((url) => chrome.windows.create({ url, focused: false }), url);
    const closeWindow = (id) => panel.evaluate((id) => chrome.windows.remove(id), id);
    const renameByDoubleClick = async (before, after) => {
      await header(panel, before).dblclick();
      await rename.fill(after);
      await rename.press('Enter');
      await header(panel, after).waitFor();
    };
    assert.equal(await headers.count(), 0, 'one window has no renameable section header');
    assert.equal(await rename.count(), 0);

    await t.test('SW3: the Trees heading menu renames the only window', async () => {
      const treesHeading = panel.locator('#trees .section-header').filter({ hasText: /^Trees/ });
      await treesHeading.click({ button: 'right' });
      await menu.getByRole('button', { name: 'Rename Window', exact: true }).click();
      const dialog = panel.getByRole('dialog', { name: 'Rename window' });
      await dialog.getByRole('textbox').fill('Synthetic Single Window');
      await dialog.getByRole('button', { name: 'Rename', exact: true }).click();
      await panel.getByText('Trees · Synthetic Single Window', { exact: true }).waitFor();
      await treesHeading.click({ button: 'right' });
      await menu.getByRole('button', { name: 'Rename Window', exact: true }).click();
      const clearDialog = panel.getByRole('dialog', { name: 'Rename window' });
      await clearDialog.getByRole('textbox').fill('');
      await clearDialog.getByRole('button', { name: 'Rename', exact: true }).click();
      await panel.getByText('Trees', { exact: true }).waitFor();
    });

    const second = await openWindow('about:blank#bf5-work');
    await t.test('MW3 / CA4 / FB2: double-click and access key rename, Esc cancels, blur saves, and empty clears', async () => {
      await header(panel, 'Window 2').dblclick();
      assert.equal(await rename.inputValue(), 'Window 2');
      assert.deepEqual(await rename.evaluate((input) => [input.selectionStart, input.selectionEnd]), [0, 8]);
      await rename.fill('Synthetic Cancelled');
      await rename.press('Escape');
      await header(panel, 'Window 2').waitFor();
      assert.equal(await header(panel, 'Synthetic Cancelled').count(), 0);
      await renameByDoubleClick('Window 2', work);
      await header(panel, work).dblclick();
      await rename.fill('');
      await rename.press('Enter');
      await header(panel, 'Window 2').waitFor();
      await header(panel, 'Window 2').locator('xpath=../..').press('Shift+F10');
      await menu.getByRole('button', { name: 'Rename', exact: true }).waitFor();
      await panel.evaluate((windowId) => chrome.tabs.create({ windowId, url: 'about:blank#bf5-menu-refresh', active: false }),
        second.id);
      await panel.locator('.cards .row-title').filter({ hasText: 'bf5-menu-refresh' }).waitFor();
      await panel.keyboard.press('r');
      await rename.fill(work);
      await panel.locator('#search').click();
      await header(panel, work).waitFor();
      assert.equal(await header(panel, work).locator('xpath=../..').getAttribute('aria-expanded'), 'true');
      await renameByDoubleClick('Window 1', 'Synthetic First Window');
    });

    await t.test('CS3 / CS4 / MO3 / VW6 / SB3: use the name in Closed, the destination picker, and result paths', async () => {
      const createTab = (url) => panel.evaluate(({ windowId, url }) => chrome.tabs.create({ windowId, url, active: false }),
        { windowId: second.id, url });
      const closed = await createTab('about:blank#bf5-closed-tab');
      await panel.locator('.cards .row-title').filter({ hasText: 'bf5-closed-tab' }).waitFor();
      await panel.evaluate((id) => chrome.tabs.remove(id), closed.id);
      await createTab(unreadUrl);
      // #331: windows, Trees, the Views and Closed start collapsed; open what hides each row.
      await reveal(panel, panel.locator('.closed-card .section-title').filter({ hasText: work }));
      const path = work + ' › Dynamic'; // AD9: the Default Tree is shown as Dynamic
      await reveal(panel, panel.locator('[data-tab-view="unread"] .row-path').filter({ hasText: path }));
      const tab = panel.locator('.cards .row-tab').filter({ hasText: 'Synthetic Window Name Result' });
      await reveal(panel, tab);
      await tab.click({ button: 'right' });
      await menu.getByRole('button', { name: 'Move to Folder', exact: true }).click();
      await panel.locator('.move-picker .section-title').filter({ hasText: work }).waitFor();
      await panel.getByRole('button', { name: 'Cancel', exact: true }).click();
      await panel.evaluate(() => chrome.storage.local.set({ searchMode: 'list' }));
      await panel.locator('#search').fill('Synthetic Window Name Result');
      await panel.locator('.search-list .row-path').filter({ hasText: path }).waitFor();
      await panel.locator('#search').clear();
      await header(panel, work).waitFor();
    });

    await t.test('MW3 / CL2 / CL5: a named window has a dated Closed label and gets its name back on restore', async () => {
      await closeWindow(second.id);
      await reveal(panel, closedLabel(panel, work));
      assert.match(await closedLabel(panel, work).textContent(), /^Synthetic Work Window · closed .+,.+$/u);
      assert.equal(await headers.count(), 0, 'the remaining named window has no header');
      assert.equal(await rename.count(), 0);
      await closedLabel(panel, work).dblclick();
      await header(panel, work).waitFor();
      await header(panel, 'Synthetic First Window').waitFor();
      await closedLabel(panel, work).waitFor({ state: 'detached' });
    });

    await t.test('SD2 / NS11 / F7: Save Window prefills its name and a full save/open restores open and Closed names', async () => {
      const third = await openWindow('about:blank#bf5-archive');
      await renameByDoubleClick('Window 3', archive);
      await closeWindow(third.id);
      await reveal(panel, closedLabel(panel, archive));
      await panel.evaluate(async () => {
        const { openSessionStore } = await import('/src/shared/session-store.js');
        const store = await openSessionStore();
        try {
          const directory = await (await navigator.storage.getDirectory()).getDirectoryHandle('synthetic-bf5', { create: true });
          const passphrase = 'Synthetic BF5 test passphrase';
          await store.setup(directory, { passphrase, repeat: passphrase, acknowledged: true });
        } finally { store.close(); }
      });

      await header(panel, work).click({ button: 'right' });
      await menu.getByRole('button', { name: 'Save Window', exact: true }).click();
      const scoped = panel.getByRole('dialog', { name: 'Save as Session' });
      assert.equal(await scoped.getByLabel('Session Name').inputValue(), work);
      await scoped.getByRole('button', { name: 'Cancel', exact: true }).click();

      await panel.getByRole('button', { name: 'Session Management' }).click();
      await panel.getByRole('button', { name: 'New Session', exact: true }).click();
      const full = panel.getByRole('dialog', { name: 'Save Open Tabs as Session' });
      assert.equal(await full.getByRole('radio', { name: 'All Windows' }).isChecked(), true);
      await full.getByLabel('Session Name').fill(sessionName);
      await full.getByLabel('Session Name').press('Enter');
      const saved = panel.locator('.session-entry').filter({ hasText: sessionName });
      await saved.waitFor();

      // The Windows Chromium build can crash in native discard. The replacement suite checks
      // the discard calls separately. This scenario only needs the real close and reopen.
      await worker.evaluate(() => {
        chrome.tabs.discard = async (id) => ({ ...await chrome.tabs.get(id), discarded: true });
      });
      // #16: a full session opens with Fresh restore session by default. Every saved window opens first, then
      // every old normal window closes whole, without reusing its tabs. So the saved panel tab comes back as a
      // new page, and an extra window that is not in the session closes too.
      const extra = await openWindow('about:blank#bf5-not-in-session');
      await saved.dblclick();
      const confirmation = panel.getByRole('dialog', { name: 'Replace all open windows with ' + sessionName + '?' });
      await confirmation.getByRole('button', { name: 'Replace', exact: true }).click({ noWaitAfter: true });
      const deadline = Date.now() + 12_000;
      while (await worker.evaluate((id) => chrome.windows.get(id).then(() => true, () => false), extra.id)) {
        assert.ok(Date.now() < deadline, 'The Replace should close the window that is not in the session.');
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      if (!panel.isClosed()) await panel.waitForEvent('close');
      let reopened;
      while (!(reopened = context.pages().find((page) => page !== panel && !page.isClosed() && page.url() === panelUrl))) {
        assert.ok(Date.now() < deadline, 'Fresh restore should reopen the saved panel tab.');
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      // A reopened panel starts on the Trees view; its Closed section starts collapsed (#331).
      await header(reopened, work).waitFor();
      await header(reopened, 'Synthetic First Window').waitFor();
      await reveal(reopened, closedLabel(reopened, archive));
    });
  });
});
