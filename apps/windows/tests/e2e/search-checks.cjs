'use strict';

const assert = require('node:assert/strict');

module.exports = async function searchChecks(t, context, origin, panelPath) {
  const panel = await context.newPage();
  await panel.setViewportSize({ width: 400, height: 700 });
  await panel.goto(origin + '/' + panelPath);
  assert.equal(await panel.evaluate(() => chrome.runtime.sendMessage({ type: 'fixture-seed' })), true);
  // #331: the Trees heading starts collapsed; the example is about folders inside it.
  await panel.evaluate(() => chrome.storage.local.set({ treesExpanded: true }));
  const search = panel.locator('#search');
  const optionsButton = panel.getByRole('button', { name: 'Search options' });
  const optionsMenu = panel.getByRole('menu', { name: 'What to search' });
  const checkbox = (name) => optionsMenu.getByRole('menuitemcheckbox', { name, exact: true });
  const live = panel.locator('.cards .row');
  const title = (text) => live.filter({ has: panel.getByText(text, { exact: true }) });
  const toggle = (name) => panel.getByRole('button', { name: 'Toggle ' + name, exact: true });
  await title('Filler 1.1').waitFor();

  async function expandedStates() {
    return panel.locator('.row-folder:not(.row-closed) .triangle').evaluateAll((buttons) =>
      Object.fromEntries(buttons.map((button) => [button.getAttribute('aria-label').replace('Toggle ', ''),
        button.getAttribute('aria-expanded')])));
  }
  async function setSearchMode(mode) {
    await panel.evaluate((value) => chrome.storage.local.set({ searchMode: value }), mode);
  }
  async function option(label, checked) {
    await optionsButton.click();
    const item = checkbox(label);
    if (await item.getAttribute('aria-checked') !== String(checked)) await item.click();
    assert.equal(await item.getAttribute('aria-checked'), String(checked));
    await panel.keyboard.press('Escape');
  }

  await t.test('BF7: shared search menu fits a 250 px panel and keeps mouse and keyboard ticks open', async () => {
    await panel.setViewportSize({ width: 250, height: 700 });
    try {
      await optionsButton.click();
      await optionsMenu.waitFor();
      const card = await optionsMenu.boundingBox();
      const trigger = await optionsButton.boundingBox();
      assert.ok(card.x >= 0 && card.y >= 0 && card.x + card.width <= 250 && card.y + card.height <= 700);
      assert.ok(Math.abs(card.x + card.width - trigger.x - trigger.width) <= 1, 'Right edges align');
      assert.equal(card.y, trigger.y + trigger.height + 4);
      assert.equal((await checkbox('URL').boundingBox()).height, 28);
      assert.equal(await optionsMenu.locator('[data-highlighted]').count(), 0);

      const url = checkbox('URL');
      for (const checked of ['false', 'true']) {
        await url.click();
        assert.equal(await optionsMenu.isVisible(), true);
        assert.equal(await url.getAttribute('aria-checked'), checked);
      }
      await panel.keyboard.press('ArrowDown');
      assert.equal(await checkbox('Folder names').evaluate((item) => item === document.activeElement), true);
      await panel.keyboard.press('ArrowUp');
      assert.equal(await url.evaluate((item) => item === document.activeElement), true);
      for (const checked of ['false', 'true']) {
        await panel.keyboard.press('Space');
        assert.equal(await optionsMenu.isVisible(), true);
        assert.equal(await url.getAttribute('aria-checked'), checked);
      }
      await panel.keyboard.press('l');
      assert.equal(await checkbox('Closed items').getAttribute('aria-checked'), 'false');
      await panel.keyboard.press('l');
      assert.equal(await checkbox('Closed items').getAttribute('aria-checked'), 'true');
    } finally {
      await panel.keyboard.press('Escape');
      await panel.setViewportSize({ width: 400, height: 700 });
    }
  });

  await t.test('BF7: clicks, right-clicks, Esc, the trigger and focus loss dismiss the search menu at 250 px', async () => {
    await panel.setViewportSize({ width: 250, height: 700 });
    const tree = title('Search Tree');
    const rightClickTree = () => tree.click({ button: 'right', position: { x: 2, y: 10 } });
    const contextMenu = panel.locator('.context-menu').filter({ has: panel.getByLabel('New Folder', { exact: true }) });
    try {
      for (const [name, dismiss] of [
        ['outside click', () => search.click()],
        ['outside right-click', () => search.click({ button: 'right' })],
        ['Esc and focus restoration', async () => {
          await panel.keyboard.press('Escape');
          assert.equal(await optionsButton.evaluate((button) => button === document.activeElement), true);
        }],
        ['clicking the trigger again', () => optionsButton.click()],
        ['opening a right-click menu', async () => {
          await rightClickTree();
          await contextMenu.waitFor();
        }],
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
        await optionsButton.click();
        await optionsMenu.waitFor();
        await dismiss();
        assert.equal(await optionsMenu.isVisible(), false, name);
        assert.equal(await optionsButton.getAttribute('aria-expanded'), 'false', name);
      }

      await rightClickTree();
      await contextMenu.waitFor();
      await optionsButton.click();
      await optionsMenu.waitFor();
      assert.equal(await contextMenu.isVisible(), false);
    } finally {
      await panel.keyboard.press('Escape');
      await panel.setViewportSize({ width: 400, height: 700 });
    }
  });

  function closeTo(actual, expected, description) {
    assert.ok(Math.abs(actual - expected) <= .5, `${description}: expected ${expected}, got ${actual}`);
  }

  await t.test('BF3 / RW4: sibling tab and subfolder icons align at 17 px and 13 px', async () => {
    const tab = title('Alignment sample');
    const subfolder = title('Sub 1.1');
    const parentIcon = title('Folder 1').locator('.row-icon');
    const spacer = tab.locator('.triangle-spacer');
    const triangle = subfolder.locator('.triangle');
    await tab.waitFor();
    assert.equal(await spacer.getAttribute('aria-hidden'), 'true');
    assert.equal(await spacer.evaluate((node) => getComputedStyle(node).pointerEvents), 'none');
    try {
      for (const fontSize of [17, 13]) {
        await panel.evaluate((fontSize) => chrome.storage.local.set({ appearance: { fontSize } }), fontSize);
        await panel.waitForFunction((fontSize) => document.documentElement.style.fontSize === `${fontSize}px`, fontSize);
        const tabIcon = await tab.locator('.row-icon').boundingBox();
        const folderIcon = await subfolder.locator('.row-icon').boundingBox();
        closeTo(tabIcon.x, folderIcon.x, `Sibling icon columns at ${fontSize} px`);
        closeTo(tabIcon.x - (await parentIcon.boundingBox()).x, 16, 'Child icon indent');
        const width = await spacer.evaluate((node) => node.getBoundingClientRect().width);
        closeTo(width, (await triangle.boundingBox()).width, 'Spacer width matches the triangle');
        closeTo(width, 10, 'Triangle column width');
      }
    } finally {
      await panel.evaluate(() => chrome.storage.local.remove('appearance'));
      await panel.waitForFunction(() => document.documentElement.style.fontSize === '13px');
    }
  });

  await t.test('SE-03: only the path to a match expands, and clearing keeps that state', async () => {
    const before = await expandedStates();
    assert.equal(before['Folder 1'], 'true');
    assert.equal(before['Folder 3'], 'false');
    await search.fill('target');
    await title('Target Client page').waitFor();
    await search.fill('');
    await title('Filler 1.1').waitFor();
    await title('Target Client page').waitFor();
    const after = await expandedStates();
    const expected = { ...before, 'Folder 3': 'true', 'Sub 3.4': 'true' };
    assert.deepEqual(after, expected);
    assert.equal(after['Folder 2'], 'false');
    assert.equal(after['Sub 3.1'], 'false');
    await panel.reload();
    await title('Filler 1.1').waitFor();
    assert.deepEqual(await expandedStates(), expected);
    assert.equal(await toggle('Folder 3').getAttribute('aria-expanded'), 'true');
  });

  await t.test('SE-01: filtering starts at 2 characters; case and word order do not matter', async () => {
    const everything = await live.count();
    await search.fill('c');
    await panel.waitForTimeout(300);
    assert.equal(await live.count(), everything);
    await search.fill('cl');
    await title('Target Client page').waitFor();
    assert.ok(await live.count() < everything);
    await search.fill('PAGE client');
    await title('Target Client page').waitFor();
    await title('Unrelated').waitFor({ state: 'detached' });
    // CL10: the Closed section stays shown although nothing in it matches.
    await panel.locator('.section-header', { hasText: 'Closed' }).waitFor();
    assert.equal(await panel.locator('.row-closed').count(), 0);
    await search.fill('CLIENT target');
    await title('Target Client page').waitFor();
    assert.equal(await panel.locator('mark.search-hit').first().evaluate((node) => getComputedStyle(node).backgroundColor),
      'rgb(255, 243, 160)');
    // SE1 (#131): names of the folders above a tab count in filter mode too.
    await search.fill('FOLDER 3 target');
    await title('Target Client page').waitFor();
    await title('Unrelated').waitFor({ state: 'detached' });
    await search.fill('');
    await title('Filler 1.1').waitFor();
    assert.equal(await panel.locator('#clear-search').isHidden(), true);
  });

  await t.test('SE-02: the options menu changes what is found', async () => {
    assert.equal(await optionsButton.isEnabled(), true);
    await optionsButton.click();
    assert.deepEqual(await optionsMenu.getByRole('menuitemcheckbox').locator('.menu-label').allTextContents(),
      ['Title', 'URL', 'Folder names', 'Custom names', 'Closed items']);
    assert.equal(await optionsMenu.getByRole('menuitemcheckbox', { checked: true }).count(), 5);
    await panel.keyboard.press('Escape');
    await search.fill('zebra');
    await title('Unrelated').waitFor();
    await option('URL', false);
    await panel.getByText('No tabs match', { exact: true }).waitFor();
    // CL10/SB3 (#149, owner decision): the zero-match message comes with the Closed header, count 0.
    await panel.locator('.section-header', { hasText: 'Closed' }).waitFor();
    assert.equal(await panel.locator('.section-header', { hasText: 'Closed' }).locator('.count-pill').innerText(), '0');
    await option('URL', true);
    await title('Unrelated').waitFor();
    await search.fill('archive');
    await panel.locator('.row-closed').filter({ hasText: 'Old client archive' }).waitFor();
    assert.equal(await live.count(), 0);
    // SE3 (#130): the collapsed Closed section, window group and path are open only as far as the match.
    assert.equal(await panel.locator('.row-closed .triangle[aria-expanded="false"]').count(), 0);
    await option('Closed items', false);
    await panel.getByText('No tabs match', { exact: true }).waitFor();
    // CL10/SB3 (#149, owner decision): the zero-match message comes with the Closed header, count 0.
    await panel.locator('.section-header', { hasText: 'Closed' }).waitFor();
    assert.equal(await panel.locator('.section-header', { hasText: 'Closed' }).locator('.count-pill').innerText(), '0');
    assert.equal(await panel.locator('.row-closed').count(), 0);
    await option('Closed items', true);
    await search.fill('');
  });

  await t.test('SE-04: list mode shows a flat list with paths, open tabs before closed, and clearing brings the tree back', async () => {
    await setSearchMode('list');
    await search.fill('client');
    const rows = panel.locator('.search-list .row');
    await rows.first().waitFor();
    assert.equal(await panel.locator('.tree-card').count(), 0);
    assert.equal(await panel.locator('.section-header').count(), 0);
    const items = await rows.evaluateAll((nodes) => nodes.map((node) =>
      [node.querySelector('.row-title').textContent, node.querySelector('.row-path').textContent.replace(/^Window \d+ › /, ''),
        node.classList.contains('row-closed')]));
    assert.deepEqual(items, [
      ['Target Client page', 'Search Tree › Folder 3 › Sub 3.4', false],
      ['Old client archive', 'Closed › Search Tree › Folder 2', true],
    ]);
    const path = panel.locator('.search-list .row-path').first();
    assert.equal(await path.evaluate((node) => getComputedStyle(node).fontSize), '11px');
    assert.equal(await path.evaluate((node) => getComputedStyle(node).color), 'rgb(107, 107, 107)');
    // RW: dark theme path text is #A0A0A0.
    await panel.emulateMedia({ colorScheme: 'dark' });
    await panel.waitForFunction(() => document.documentElement.dataset.theme === 'dark');
    assert.equal(await path.evaluate((node) => getComputedStyle(node).color), 'rgb(160, 160, 160)');
    await panel.emulateMedia({ colorScheme: 'light' });
    await search.fill('');
    await title('Filler 1.1').waitFor();
    assert.equal(await panel.locator('.search-list').count(), 0);
    await setSearchMode('filter');
  });

  await t.test('SB3 / RW3–RW5: flat search results use the icon column one level before a Tree', async () => {
    const tree = title('Search Tree').locator('.row-icon');
    const { x: treeIconLeft } = await tree.boundingBox();
    // CS7 and RW3: a Tree starts one level in; the flat list has no Trees card.
    const flatIconLeft = treeIconLeft - 16;
    await setSearchMode('list');
    try {
      await search.fill('client');
      const open = panel.locator('.search-list .row-tab:not(.row-closed) .row-icon');
      const closed = panel.locator('.search-list .row-tab.row-closed .row-icon');
      await open.waitFor();
      await closed.waitFor();
      closeTo((await open.boundingBox()).x, flatIconLeft, 'Open result icon column');
      closeTo((await closed.boundingBox()).x, flatIconLeft, 'Closed result icon column');
    } finally {
      await search.fill('');
      await setSearchMode('filter');
    }
  });
};
