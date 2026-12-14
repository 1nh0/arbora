'use strict';

const assert = require('node:assert/strict');
const { browserTest, withExtension } = require('./harness.cjs');

browserTest('Session change 6 Tree icon picker', async () => {
  await withExtension(async ({ panel }) => {
    await panel.locator('.cards .row-tree').first().waitFor();
    const tree = panel.locator('.cards .row-tree').first();
    const title = tree.locator('.row-title');
    const treeId = await tree.getAttribute('data-item-id');
    const state = () => panel.evaluate(async () => (await chrome.runtime.sendMessage({ type: 'panel-state' })).value);
    await panel.evaluate((id) => chrome.runtime.sendMessage({
      type: 'set-tree-appearance', id, iconId: null, color: '#217643',
    }), treeId);
    const iconId = async () => (await state()).windows.flatMap((window) => window.trees)
      .find((item) => item.id === treeId).iconId ?? null;
    const menu = panel.locator('.context-menu:not(.submenu):popover-open');
    await title.click({ button: 'right' });
    await menu.getByRole('button', { name: 'Change Icon…', exact: true }).click();
    const picker = panel.locator('.icon-window[open]');
    await picker.waitFor();
    await panel.keyboard.press('Escape');
    await picker.waitFor({ state: 'hidden' });
    assert.equal(await iconId(), null);
    assert.equal(await title.evaluate((node) => getComputedStyle(node).color), 'rgb(33, 118, 67)');

    await title.click({ button: 'right' });
    await menu.getByRole('button', { name: 'Change Icon…', exact: true }).click();
    const openPicker = panel.locator('.icon-window[open]');
    const search = openPicker.getByRole('searchbox', { name: 'Search emoji' });
    await search.fill('unicorn');
    const choice = openPicker.locator('.ip-choice[aria-label*="🦄"]').first();
    await choice.waitFor();
    await choice.click();
    await openPicker.waitFor({ state: 'hidden' });
    await assert.doesNotReject(() => title.waitFor());
    assert.match(await tree.locator('.row-icon').innerText(), /🦄/);
    assert.equal(await iconId(), 'emoji-🦄');
    assert.equal(await title.evaluate((node) => getComputedStyle(node).color), 'rgb(33, 118, 67)');
  });
});
