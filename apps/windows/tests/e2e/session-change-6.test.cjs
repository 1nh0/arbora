'use strict';

const assert = require('node:assert/strict');
const { reveal } = require('./expansion.cjs');
const { browserTest, withExtension } = require('./harness.cjs');

browserTest('Session change 6 Tree icon picker', async () => {
  await withExtension(async ({ panel }) => {
    // #331: windows start collapsed, so open what hides the Tree row before using it.
    await reveal(panel, panel.locator('.cards .row-tree'));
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

browserTest('IC2: folder and Tree Change Icon windows support upload and inline errors', async () => {
  await withExtension(async ({ panel }) => {
    await panel.setViewportSize({ width: 430, height: 800 });
    const tree = panel.locator('.cards .row-tree').first();
    await reveal(panel, tree);
    const menu = panel.locator('.context-menu:not(.submenu):popover-open');
    const dialog = panel.locator('.icon-window[open]');
    const upload = dialog.getByLabel('Upload icon');
    const error = dialog.getByRole('alert');
    const changeIcon = menu.getByRole('button', { name: 'Change Icon…', exact: true });
    const openMenu = async (row) => {
      await row.locator('.row-title').click({ button: 'right' });
      await menu.waitFor();
    };
    const preferences = async (favicons, custom) => {
      await panel.evaluate(([arboraFolderFavicons, arboraCustomFolderIcons]) =>
        chrome.storage.local.set({ arboraFolderFavicons, arboraCustomFolderIcons }), [favicons, custom]);
      await panel.reload();
      await reveal(panel, folder);
    };
    const svg = {
      name: 'synthetic.svg', mimeType: 'image/svg+xml',
      buffer: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"><rect width="16" height="16" fill="purple"/></svg>'),
    };

    await openMenu(tree);
    await menu.getByRole('button', { name: 'New Folder', exact: true }).click();
    const rename = panel.locator('.inline-rename');
    await rename.fill('Synthetic icon folder');
    await rename.press('Enter');
    const folder = panel.locator('.cards .row-folder').filter({ hasText: 'Synthetic icon folder' });

    await openMenu(folder);
    assert.equal(await changeIcon.count(), 0);
    await panel.keyboard.press('Escape');

    await preferences(true, false);
    await openMenu(folder);
    await changeIcon.click();
    await dialog.getByRole('button', { name: 'Default folder icon' }).waitFor();
    await dialog.getByRole('button', { name: 'Follow active tab' }).waitFor();
    assert.equal(await upload.count(), 0);
    assert.equal(await dialog.getByRole('searchbox').count(), 0);
    await dialog.getByRole('button', { name: 'Capture current tab favicon' }).click();
    await error.filter({ hasText: /couldn't capture a cached favicon/ }).waitFor();
    await dialog.getByRole('button', { name: 'Follow active tab' }).click();
    await dialog.waitFor({ state: 'hidden' });

    await preferences(false, true);
    await openMenu(folder);
    await changeIcon.click();
    await dialog.getByRole('button', { name: 'Default folder icon' }).waitFor();
    assert.equal(await dialog.getByRole('button', { name: 'Follow active tab' }).count(), 0);
    await dialog.getByRole('tab', { name: 'Recently used' }).waitFor();
    await dialog.getByRole('searchbox').waitFor();
    await upload.setInputFiles({ ...svg, buffer: Buffer.alloc(256 * 1024 + 1) });
    await error.filter({ hasText: 'Icons must be 256 KB or smaller.' }).waitFor();
    await upload.setInputFiles(svg);
    await dialog.waitFor({ state: 'hidden' });
    await folder.locator('img.row-icon[src^="data:image/svg+xml;base64,"]').waitFor();

    await openMenu(tree);
    await changeIcon.click();
    await upload.setInputFiles({ ...svg, buffer: Buffer.from('invalid image') });
    await error.filter({ hasText: /Choose a valid PNG, SVG or ICO image/ }).waitFor();
    await upload.setInputFiles(svg);
    await dialog.waitFor({ state: 'hidden' });
    await tree.locator('img.row-icon[src^="data:image/svg+xml;base64,"]').waitFor();
  });
});
