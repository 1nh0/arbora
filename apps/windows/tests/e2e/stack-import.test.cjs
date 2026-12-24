'use strict';

const assert = require('node:assert/strict');
const { browserTest, withExtension } = require('./harness.cjs');

const page = (title) => `data:text/html,<title>${title}</title>${title}`;

browserTest('#72 Import native stacks: first-run offer, preview with renaming, one Tree per window', async (t) => {
  await withExtension(async ({ context, installSettings, panel, worker, origin }) => {
    await installSettings.close();
    await panel.locator('#new-tree:enabled').waitFor();
    for (const title of ['Synthetic Stack A', 'Synthetic Stack B', 'Synthetic Loose']) {
      await panel.evaluate((url) => chrome.tabs.create({ url, active: false }), page(title));
    }
    await panel.locator('.row-title', { hasText: /^Synthetic Loose$/ }).first().waitFor();
    await worker.evaluate(async () => {
      const ids = (await chrome.tabs.query({})).filter((tab) => /Synthetic Stack/.test(tab.title)).map((tab) => tab.id);
      await chrome.tabGroups.update(await chrome.tabs.group({ tabIds: ids }), { title: 'Synthetic stack' });
      // Like Vivaldi 8.3: windows.getAll({populate}) tabs carry no groupId; only tabs.query reports it.
      const getAll = chrome.windows.getAll.bind(chrome.windows);
      chrome.windows.getAll = async (...args) => (await getAll(...args))
        .map((window) => ({ ...window, tabs: window.tabs?.map(({ groupId, ...tab }) => tab) }));
    });
    const offered = await worker.evaluate(async () => (await chrome.storage.local.get('stackImportOffer')).stackImportOffer);
    assert.deepEqual(offered, { pending: true }, 'a new installation keeps the offer until Settings can show it');

    const settings = await context.newPage();
    await settings.goto(origin + '/src/settings/settings.html#sessions');

    await t.test('the first opening offers the import once; Not now changes nothing', async () => {
      const offer = settings.getByRole('dialog', { name: 'Import your 1 stack?' });
      await offer.waitFor({ timeout: 20_000 });
      assert.equal(await offer.getByRole('textbox').inputValue(), 'Synthetic stack');
      await offer.getByRole('button', { name: 'Not now', exact: true }).click();
      await offer.waitFor({ state: 'detached' });
      assert.equal(await settings.evaluate(async () => (await chrome.storage.local.get('stackImportOffer')).stackImportOffer), undefined);
      await settings.reload();
      await settings.getByRole('button', { name: 'Import native stacks', exact: true }).waitFor();
      await settings.waitForTimeout(1000);
      assert.equal(await settings.getByRole('dialog').count(), 0, 'asked once only');
      assert.equal(await panel.locator('.row-tree .row-title', { hasText: /^Imported from Vivaldi$/ }).count(), 0);
    });

    await t.test('Import native stacks previews, renames a stack and rebuilds the window', async () => {
      await panel.evaluate((url) => chrome.windows.create({ url, focused: false }), page('Synthetic Second Window'));
      await panel.locator('.row-title', { hasText: /^Synthetic Second Window$/ }).first().waitFor();
      await settings.getByRole('button', { name: 'Import native stacks', exact: true }).click();
      const preview = settings.getByRole('dialog', { name: 'Import native stacks?' });
      await preview.waitFor();
      assert.match(await preview.textContent(), /Window 1: \d+ tabs.*Window 2: 1 tab(?!s)/s);
      // ARBORA_SHOTS=<folder>: keep a picture of the preview for review.
      if (process.env.ARBORA_SHOTS) await settings.screenshot({ path: require('node:path').join(process.env.ARBORA_SHOTS, 'windows-stack-import-preview.png') });
      await preview.getByRole('textbox').fill('Synthetic renamed stack');
      await preview.getByRole('button', { name: 'Import', exact: true }).click();
      await settings.getByText(/^Imported \d+ tabs and 1 stack into “Imported from Vivaldi”/).waitFor();
      await panel.locator('.row-tree .row-title', { hasText: /^Imported from Vivaldi$/ }).nth(1).waitFor();
      await panel.locator('.row-folder .row-title', { hasText: /^Synthetic renamed stack$/ }).waitFor();
      const state = (await settings.evaluate(() => chrome.runtime.sendMessage({ type: 'panel-state' }))).value;
      assert.equal(state.windows.length, 2);
      const second = state.windows[1].trees;
      assert.deepEqual([second.length, second[0].children.length, second[1].name, second[1].children.map((node) => node.title)],
        [2, 0, 'Imported from Vivaldi', ['Synthetic Second Window']]);
      const [dynamic, tree] = state.windows[0].trees;
      assert.deepEqual([state.windows[0].trees.length, dynamic.isDefault, dynamic.children.length, tree.name], [2, true, 0, 'Imported from Vivaldi']);
      const folder = tree.children.find((node) => node.kind === 'folder');
      assert.deepEqual(folder.children.map((node) => node.title), ['Synthetic Stack A', 'Synthetic Stack B']);
      assert.ok(tree.children.some((node) => node.title === 'Synthetic Loose'));
      const groups = await worker.evaluate(async () => (await chrome.tabGroups.query({})).map((group) => group.title));
      assert.deepEqual(groups, ['Synthetic stack'], 'Vivaldi is not changed');
    });
  });
});
