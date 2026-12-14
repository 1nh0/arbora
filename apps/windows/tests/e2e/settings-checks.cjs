'use strict';

const assert = require('node:assert/strict');

async function applyFixture(page, type) {
  assert.equal(await page.evaluate((type) => chrome.runtime.sendMessage({ type }), type), true);
}

module.exports = async function settingsChecks(t, context, origin, panelPath) {
  const panel = await context.newPage();
  await panel.goto(origin + '/' + panelPath);
  await applyFixture(panel, 'fixture-seed');
  const trees = panel.locator('.trees-section > .section-header');
  await trees.waitFor();
  if (await trees.getAttribute('aria-expanded') === 'false') await trees.click();
  await panel.getByText('Synthetic Tree appearance', { exact: true }).waitFor();
  const opened = context.waitForEvent('page');
  await panel.getByRole('button', { name: 'Settings' }).click();
  const settings = await opened;
  await settings.waitForURL('**/src/settings/settings.html');
  await settings.waitForFunction(() => document.documentElement.dataset.activeDot !== undefined);
  const tab = (name) => settings.getByRole('tab', { name, exact: true });
  const title = (text) => panel.getByText(text, { exact: true });
  const row = (text) => panel.locator('.row').filter({ has: title(text) });

  await t.test('ST-01: Settings opens in a full tab and Behaviour and Search changes persist immediately', async () => {
    assert.equal(await settings.title(), 'Arbora Settings');
    assert.deepEqual(await settings.locator('.settings-tabs [role="tab"]').allTextContents(),
      ['Appearance', 'Behaviour', 'Search', 'Closed tabs', 'Sessions', 'Sync', 'Debug']); // Session change 5 D: Debug settings tab
    assert.equal(await settings.locator('.settings-tabs').getAttribute('aria-orientation'), 'horizontal');
    await tab('Sessions').click();
    assert.equal(await tab('Sessions').getAttribute('aria-selected'), 'true');
    await settings.getByRole('button', { name: 'Choose folder' }).waitFor();
    await tab('Appearance').press('ArrowDown');
    assert.equal(await tab('Behaviour').getAttribute('aria-selected'), 'true');
    await tab('Behaviour').press('ArrowRight');
    assert.equal(await tab('Search').getAttribute('aria-selected'), 'true');
    await tab('Search').press('ArrowLeft');
    assert.equal(await tab('Behaviour').getAttribute('aria-selected'), 'true');
    await settings.getByLabel('Middle-click on a tab').selectOption('reload');
    await settings.getByLabel('Confirm at this many tabs or more').fill('3');
    await settings.getByLabel('Confirm when duplicating more than N tabs').fill('12');
    await settings.getByLabel('Consider a tab inactive after N days').fill('30');
    await settings.getByLabel('Show unread tabs in semi-bold in the Trees').uncheck();
    await panel.waitForFunction(() => document.documentElement.dataset.unreadInTrees === 'false');
    const unreadTitle = panel.locator('.cards').getByText('Synthetic Unread', { exact: true });
    assert.equal(await unreadTitle.evaluate((node) => getComputedStyle(node).fontWeight), '400');
    await tab('Search').click();
    await settings.getByLabel('Search results').selectOption('list');
    const preferences = await settings.evaluate(async () => {
      const { readPreferences, needsConfirmation } = await import('/src/shared/settings-preferences.js');
      const { closeThreshold, duplicateThreshold, inactiveDays, middleClick, unreadInTrees, searchMode } = await readPreferences();
      return {
        closeThreshold, duplicateThreshold, inactiveDays, middleClick, unreadInTrees, searchMode,
        requiresConfirmation: needsConfirmation('close-folder', 4, { closeThreshold }),
      };
    });
    assert.deepEqual(preferences, {
      closeThreshold: 3, duplicateThreshold: 12, inactiveDays: 30, middleClick: 'reload',
      unreadInTrees: false, searchMode: 'list', requiresConfirmation: true,
    });
    await settings.reload();
    await tab('Search').click();
    assert.equal(await settings.getByLabel('Search results').inputValue(), 'list');
    await tab('Behaviour').click();
    assert.equal(await settings.getByLabel('Confirm at this many tabs or more').inputValue(), '3');
    const confirmation = settings.getByRole('checkbox', { name: 'Confirm tab actions' });
    assert.equal(await confirmation.isChecked(), true);
    await confirmation.uncheck();
    await settings.waitForFunction(async () => (await chrome.storage.local.get('confirmTabActions')).confirmTabActions === false);
    await settings.reload();
    await tab('Behaviour').click();
    assert.equal(await confirmation.isChecked(), false);
    await confirmation.check();

    const restoreMode = settings.getByRole('group', { name: 'Restore mode' });
    assert.equal(await restoreMode.getByRole('radio').count(), 3);
    assert.equal(await restoreMode.getByRole('radio', { name: 'Fresh restore session' }).isChecked(), true);
    await restoreMode.getByRole('radio', { name: 'On-demand tabs' }).check();
    await settings.waitForFunction(async () => (await chrome.storage.local.get('arboraRestoreMode')).arboraRestoreMode === 'demand');
    await settings.reload();
    await tab('Debug').click();
    assert.equal(await restoreMode.isVisible(), false);
    await tab('Behaviour').click();
    assert.equal(await restoreMode.getByRole('radio', { name: 'On-demand tabs' }).isChecked(), true);
    await restoreMode.getByRole('radio', { name: 'Fresh restore session' }).check();
  });

  await t.test('ST-04: Light and Dark row colours are independent and reset together', async () => {
    await tab('Appearance').click();
    const theme = settings.getByLabel('Theme');
    const light = settings.getByLabel('Light hover background');
    const dark = settings.getByLabel('Dark hover background');
    const root = panel.locator('html');
    const colour = () => root.evaluate((node) => getComputedStyle(node).getPropertyValue('--hover').trim());
    await theme.selectOption('light');
    await light.fill('#126780');
    await panel.waitForFunction(() => getComputedStyle(document.documentElement).getPropertyValue('--hover').trim() === '#126780');
    assert.equal(await dark.inputValue(), '#173a40');
    await theme.selectOption('dark');
    await panel.waitForFunction(() => document.documentElement.dataset.theme === 'dark');
    assert.equal(await colour(), '#173a40');
    await dark.fill('#405060');
    await panel.waitForFunction(() => getComputedStyle(document.documentElement).getPropertyValue('--hover').trim() === '#405060');
    await settings.getByRole('button', { name: 'Reset to defaults' }).click();
    await panel.waitForFunction(() => getComputedStyle(document.documentElement).getPropertyValue('--hover').trim() === '#173a40');
    assert.equal(await dark.inputValue(), '#173a40');
    assert.equal(await light.inputValue(), '#dff6f9');
    await theme.selectOption('light');
    await panel.waitForFunction(() => document.documentElement.dataset.theme === 'light');
    assert.equal(await colour(), '#dff6f9');
  });

  await t.test('LS1 / CS4 / CS6 / CS7 / ST-04: section header colour applies to Light headings and resets', async () => {
    const theme = settings.getByLabel('Theme');
    const light = settings.getByLabel('Light section header background');
    const dark = settings.getByLabel('Dark section header background');
    const headings = [
      '.trees-section > .section-header',
      '[data-tab-view="unread"] > .section-header',
      '.boxed-section > .section-header:has([data-icon="closed"])',
    ];
    const waitForColour = (color) => panel.waitForFunction(({ headings, color }) => headings.every((selector) => {
      const header = document.querySelector(selector);
      return header && getComputedStyle(header).backgroundColor === color;
    }), { headings, color });

    await light.fill('#ff0000');
    await waitForColour('rgb(255, 0, 0)');
    assert.equal(await dark.inputValue(), '#26262a');
    await theme.selectOption('dark');
    await waitForColour('rgb(38, 38, 42)');
    await settings.getByRole('button', { name: 'Reset to defaults' }).click();
    await theme.selectOption('light');
    await waitForColour('rgb(236, 236, 238)');
    assert.equal(await light.inputValue(), '#ececee');
  });

  await t.test('ST-05: oversized PNG is refused, 20 KiB SVG is an image, and saved Tree styling appears live', async () => {
    await applyFixture(panel, 'fixture-add-tree');
    const tree = settings.getByLabel('Tree', { exact: true });
    await settings.waitForFunction(() => [...document.querySelector('select[name="tree"]').options]
      .some((option) => option.text === 'Synthetic Newly added'));
    await tree.selectOption({ label: 'Synthetic Tree appearance' });
    const upload = settings.getByLabel('Upload icon');
    const status = settings.locator('#upload-status');
    await upload.setInputFiles({ name: 'oversized.png', mimeType: 'image/png', buffer: Buffer.alloc(300 * 1024) });
    await status.getByText('Icons must be 256 KB or smaller.').waitFor();
    const start = '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"><rect width="16" height="16"/><!--';
    const end = '--></svg>';
    const buffer = Buffer.from(start + 'x'.repeat(20 * 1024 - start.length - end.length) + end);
    await upload.setInputFiles({ name: 'synthetic.svg', mimeType: 'image/svg+xml', buffer });
    await status.getByText('Icon added to the picker.').waitFor();
    await settings.getByRole('tab', { name: 'Icons and uploads' }).click();
    const uploaded = settings.locator('button.ip-choice[aria-label="synthetic.svg"]');
    assert.equal(await uploaded.getAttribute('aria-selected'), 'true');
    const icon = uploaded.locator('img');
    assert.match(await icon.getAttribute('src'), /^data:image\/svg\+xml;base64,/);
    assert.equal((await icon.boundingBox()).width, 20);
    await settings.getByLabel('Use a Tree colour').check();
    await settings.getByLabel('Tree colour', { exact: true }).fill('#217643');
    await settings.getByRole('button', { name: 'Save Tree icon' }).click();
    await panel.waitForFunction(() => {
      const label = [...document.querySelectorAll('.row-title')].find((node) => node.textContent === 'Synthetic Tree appearance');
      return getComputedStyle(label).color === 'rgb(33, 118, 67)';
    });
    assert.match(await row('Synthetic Tree appearance').locator('img').getAttribute('src'), /^data:image\/svg\+xml;base64,/);
    assert.equal(await row('Synthetic Folder').locator('img').getAttribute('src'), '/icons/folder.svg');
    await settings.reload();
    await settings.getByLabel('Tree', { exact: true }).selectOption({ label: 'Synthetic Tree appearance' });
    await settings.getByRole('tab', { name: 'Icons and uploads' }).click();
    assert.equal(await settings.locator('button.ip-choice[aria-label="synthetic.svg"]').getAttribute('aria-selected'), 'true');
    assert.equal(await settings.getByLabel('Tree colour', { exact: true }).inputValue(), '#217643');
    await settings.getByLabel('Blue active-tab indicator on folders').selectOption('collapsed');
    await panel.waitForFunction(() => document.documentElement.dataset.activeDot === 'collapsed');
    const folder = row('Synthetic Folder');
    assert.equal(await folder.locator('.active-dot').isVisible(), false);
    await folder.getByRole('button', { name: 'Toggle Synthetic Folder' }).click();
    assert.equal(await folder.locator('.active-dot').isVisible(), true);
  });

  await t.test('CL9: changing retention expires old history and updates the tracked count', async () => {
    await tab('Closed tabs').click();
    const keep = settings.getByLabel('Keep closed items');
    assert.equal(await keep.inputValue(), 'forever');
    await settings.getByText('3 tracked closed tabs', { exact: true }).waitFor();
    await keep.selectOption('days');
    const days = settings.getByLabel('Days', { exact: true });
    await days.fill('2');
    await days.press('Tab');
    await settings.getByText('2 tracked closed tabs', { exact: true }).waitFor();
    await title('Synthetic Old').waitFor({ state: 'detached' });
    await title('Synthetic Recent').waitFor();
    await title('Synthetic Window').waitFor();
  });

  await t.test('CL-09: Cancel preserves history and red Delete All clears every group without closing browser tabs', async () => {
    const erase = settings.getByRole('button', { name: 'Delete all closed items' });
    const listTabs = () => settings.evaluate(async () => (await chrome.tabs.query({})).map(({ id }) => id).sort());
    const before = await listTabs();
    await erase.click();
    const dialog = settings.getByRole('dialog', { name: 'Delete all closed items?' });
    const confirm = dialog.getByRole('button', { name: 'Delete All', exact: true });
    assert.equal(await confirm.evaluate((node) => getComputedStyle(node).backgroundColor), 'rgb(198, 40, 40)');
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    assert.equal(await settings.getByText('2 tracked closed tabs', { exact: true }).isVisible(), true);
    await erase.click();
    await confirm.click();
    await settings.getByText('0 tracked closed tabs', { exact: true }).waitFor();
    await panel.getByRole('button', { name: 'Closed 0', exact: true }).waitFor();
    assert.equal(await panel.locator('.closed-card').count(), 0);
    assert.deepEqual(await listTabs(), before);
    assert.deepEqual(await settings.evaluate(async () => {
      const { openLiveState } = await import('/src/shared/live-state.js');
      return (await openLiveState()).snapshot().closed.groups;
    }), []);
    await settings.reload();
    await tab('Closed tabs').click();
    await settings.getByText('0 tracked closed tabs', { exact: true }).waitFor();
    assert.equal(await settings.getByLabel('Keep closed items').inputValue(), 'days');
    assert.equal(await settings.getByLabel('Days', { exact: true }).inputValue(), '2');
  });
};
