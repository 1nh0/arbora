'use strict';

const assert = require('node:assert/strict');

async function populatePanel(panel) {
  await panel.evaluate(async () => {
    const { renderTreeLayout } = await import('/src/panel/tree-layout.js');
    const tab = (title, state) => ({
      kind: 'tab', title, url: 'about:blank', ...state,
      onClose: () => { document.body.dataset.closedTab = title; },
    });
    renderTreeLayout(document.querySelector('#trees'), {
      trees: {},
      windows: [{
        title: 'Window 1', current: true, active: true, count: 28,
        trees: [{
          kind: 'tree', title: 'Default', count: 28, activeAncestor: true,
          children: [
            { kind: 'folder', title: 'Samples', count: 1, children: [tab('Nested tab')] },
            tab('Normal tab'),
            tab('Active tab', { active: true }),
            tab('Selected tab', { selected: true }),
            tab('Active and selected tab', { active: true, selected: true }),
            tab('Hibernated tab', { hibernated: true }),
            ...Array.from({ length: 20 }, (_, index) => tab('Sample ' + index)),
          ],
        }, {
          kind: 'tree', title: 'Synthetic Tree', count: 0, color: '#217643',
          icon: { type: 'builtin', file: 'star.svg' },
        }],
      }, {
        title: 'Window 2', count: 1, expanded: false,
        trees: [{ kind: 'tree', title: 'Other Default', count: 1 }],
      }],
      closed: {
        count: 1,
        groups: [{ title: 'Window · closed 24 Nov, 16:20', closedWindow: true, items: [tab('Closed tab')] }],
      },
    });
  });
}

function row(panel, title) {
  return panel.locator('.row').filter({ has: panel.getByText(title, { exact: true }) });
}

async function style(locator, property) {
  return locator.evaluate((node, name) => getComputedStyle(node)[name], property);
}

async function waitForRoot(panel, property, value) {
  await panel.waitForFunction(([key, expected]) => document.documentElement.dataset[key] === expected, [property, value]);
}

module.exports = async function panelChecks(t, context, panel, panelPath) {
  await panel.setViewportSize({ width: 350, height: 420 });
  await panel.emulateMedia({ colorScheme: 'light' });
  let settings;

  await t.test('ST-09 / CS7: one Trees heading holds every Tree, collapses them and remembers it', async () => {
    const card = panel.locator('.trees-section');
    const heading = card.locator(':scope > .section-header');
    const body = card.locator(':scope > .section-body');
    const waitForStored = (expanded) => panel.waitForFunction(async (value) =>
      (await chrome.storage.local.get('treesExpanded')).treesExpanded === value, expanded);
    await panel.evaluate(() => chrome.tabs.create({ active: false, url: 'data:text/html,<title>Synthetic Trees match</title>' }));
    const tab = body.getByText('Synthetic Trees match', { exact: true });
    // A fresh heading/tree starts collapsed, but activating a tab reveals it (NR4), and the harness
    // brings the panel tab to the front. Start from a stored collapsed heading, then expand
    // deliberately before checking styling and persistence.
    await heading.waitFor();
    await panel.evaluate(() => chrome.storage.local.set({ treesExpanded: false }));
    await panel.waitForFunction(() =>
      document.querySelector('.trees-section > .section-header')?.getAttribute('aria-expanded') === 'false');
    await heading.click();
    const firstTriangle = body.locator('.row-tree .triangle').first();
    if (await firstTriangle.getAttribute('aria-expanded') === 'false') await firstTriangle.click();
    await tab.waitFor();
    assert.equal(await card.count(), 1);
    assert.equal((await heading.locator('.section-title').innerText()).trim(), 'Trees');
    assert.equal(await heading.locator('[data-icon="trees"]').count(), 1);
    assert.equal((await heading.boundingBox()).height, 34);
    assert.equal(await body.locator('.tree-card').count(), await panel.locator('#trees .tree-card').count());
    assert.equal(await heading.locator('.count-pill').innerText(), String(await body.locator('.row-tab').count()));
    const treeTriangle = body.locator('.row-tree .triangle').first();
    assert.equal((await treeTriangle.boundingBox()).x - (await card.boundingBox()).x, 25);

    await heading.click({ button: 'right' });
    const menu = panel.locator('.context-menu:popover-open');
    assert.deepEqual(await menu.getByRole('button').allTextContents(),
      ['Rename Window', 'Expand All Folders', 'Collapse All Folders', 'Views']);
    assert.equal(await menu.getByRole('button', { name: 'Views', exact: true }).getAttribute('aria-haspopup'), 'menu');
    await panel.keyboard.press('Escape');

    await heading.click();
    await body.waitFor({ state: 'hidden' });
    await waitForStored(false);
    await panel.reload();
    await heading.waitFor();
    assert.equal(await heading.getAttribute('aria-expanded'), 'false');
    assert.equal(await body.isHidden(), true);
    const search = panel.getByRole('textbox', { name: 'Search tabs and Trees' });
    await search.fill('Synthetic Trees match');
    await tab.waitFor();
    await waitForStored(true);
    await search.clear();
    await heading.click();
    await body.waitFor({ state: 'hidden' });
    await waitForStored(false);
    await heading.click();
    await body.waitFor({ state: 'visible' });
    await waitForStored(true);
  });

  await t.test('ST-07: branded fixed header, Session Management, full Settings tab and Tree Management on reopen', async () => {
    const brand = panel.locator('.brand');
    assert.equal(await brand.locator('img').getAttribute('src'), '/icons/icon48.png');
    assert.equal((await brand.locator('img').boundingBox()).width, 24);
    assert.equal(await style(brand.locator('strong'), 'fontSize'), '15px');
    assert.equal(await style(brand.locator('.version'), 'fontSize'), '11px');
    assert.equal((await panel.locator('.header-bar').boundingBox()).height, 48);
    const tree = panel.getByRole('button', { name: 'Tree Management', exact: true });
    const session = panel.getByRole('button', { name: 'Session Management', exact: true });
    assert.equal(await tree.getAttribute('aria-pressed'), 'true');
    const switcherBox = await panel.locator('.view-switcher').boundingBox();
    const actionsBox = await panel.locator('.header-actions').boundingBox();
    const barBox = await panel.locator('.header-bar').boundingBox();
    assert.ok(Math.abs(switcherBox.x + switcherBox.width / 2 - (barBox.x + barBox.width / 2)) <= 1, 'Switcher is centred in the header');
    assert.ok(actionsBox.x > switcherBox.x + switcherBox.width, 'Header buttons stay to the right of the switcher');
    await tree.hover();
    assert.equal(await style(tree, 'backgroundColor'), 'rgb(255, 255, 255)');
    await session.hover();
    assert.equal(await style(session, 'backgroundColor'), 'rgb(223, 246, 249)');
    const search = panel.getByRole('textbox', { name: 'Search tabs and Trees' });
    const clear = panel.getByRole('button', { name: 'Clear search' });
    assert.equal(await search.getAttribute('placeholder'), 'Search tabs and Trees');
    assert.equal(await clear.isVisible(), false);
    await search.fill('synthetic');
    await clear.click();
    assert.equal(await search.inputValue(), '');
    assert.equal(await clear.isVisible(), false);
    await session.click();
    assert.equal(await session.getAttribute('aria-pressed'), 'true');
    assert.equal(await tree.getAttribute('aria-pressed'), 'false');
    assert.deepEqual(await panel.locator('.header-actions button:visible').evaluateAll((buttons) => {
      return buttons.map((button) => button.title);
    }), ['Settings']);
    assert.equal(await search.isVisible(), false);
    assert.equal(await panel.locator('#sessions').evaluate((view) => view.hidden), false);
    assert.deepEqual(await panel.locator('#sessions .session-group-toggle strong').allTextContents(), ['Autosaved Sessions', '🗑 Trash']);
    assert.equal(await panel.getByRole('searchbox', { name: 'Search sessions' }).getAttribute('placeholder'), 'Search');
    assert.equal(await panel.getByRole('checkbox', { name: 'Auto Save Sessions' }).isChecked(), true);

    const opened = context.waitForEvent('page');
    await panel.getByRole('button', { name: 'Settings' }).click();
    settings = await opened;
    await settings.waitForURL('**/src/settings/settings.html');
    assert.equal(await settings.title(), 'Arbora Settings');

    const panelUrl = new URL('/' + panelPath, panel.url()).href;
    await tree.click();
    assert.equal(await search.isVisible(), true);
    assert.equal(await panel.locator('#trees').isVisible(), true);
    assert.equal(await panel.locator('footer').isHidden(), true);
    await session.click();
    await panel.close();
    panel = await context.newPage();
    await panel.setViewportSize({ width: 350, height: 420 });
    await panel.emulateMedia({ colorScheme: 'light' });
    await panel.goto(panelUrl);
    assert.equal(await panel.getByRole('button', { name: 'Tree Management' }).getAttribute('aria-pressed'), 'true');
    assert.equal(await panel.locator('#sessions').isVisible(), false);

    await panel.locator('#new-tree:enabled').waitFor();
    await populatePanel(panel);
    const beforeScroll = await panel.locator('header').boundingBox();
    await panel.locator('.panel-scroll').evaluate((area) => { area.scrollTop = area.scrollHeight; });
    assert.ok(await panel.locator('.panel-scroll').evaluate((area) => area.scrollTop > 0));
    assert.deepEqual(await panel.locator('header').boundingBox(), beforeScroll);
    assert.equal(await panel.locator('body').evaluate((body) => body.scrollTop), 0);
    await panel.locator('.panel-scroll').evaluate((area) => { area.scrollTop = 0; });
  });

  await t.test('ST-02: rows, indent, icons and triangles stay native size at every font size', async () => {
    const size = settings.getByRole('slider', { name: 'Font size' });
    const folder = row(panel, 'Samples');
    const tree = row(panel, 'Default');
    const normal = row(panel, 'Normal tab');
    const active = row(panel, 'Active tab');
    const pitch = async () => (await active.boundingBox()).y - (await normal.boundingBox()).y;
    async function measure(fontSize) {
      await size.fill(String(fontSize));
      await panel.waitForFunction((size) => document.documentElement.style.fontSize === size + 'px', fontSize);
      const folderBox = await folder.locator('.triangle').boundingBox();
      const treeBox = await tree.locator('.triangle').boundingBox();
      return {
        row: (await folder.boundingBox()).height,
        indent: folderBox.x - treeBox.x,
        icon: (await folder.locator('img').boundingBox()).width,
        column: folderBox.width,
        triangle: await folder.locator('.triangle').evaluate((element) =>
          parseFloat(getComputedStyle(element, '::before').width)),
      };
    }
    await panel.waitForFunction(() => document.documentElement.style.fontSize === '13px');
    await settings.waitForFunction(() => document.documentElement.style.fontSize === '13px');
    assert.equal(await size.inputValue(), '13');
    const native = { row: 28, indent: 16, icon: 16, column: 10, triangle: 4 };
    assert.deepEqual(await measure(13), native);
    assert.equal(await pitch(), 28);
    assert.equal((await tree.boundingBox()).height, 28);
    assert.equal((await panel.locator('.trees-section > .section-header').boundingBox()).height, 34);
    const outer = await active.boundingBox();
    const highlight = await active.locator('.row-inner').boundingBox();
    assert.equal(highlight.height, 28);
    assert.equal(highlight.y - outer.y, 0);
    const triangle = await folder.locator('.triangle').boundingBox();
    const icon = await folder.locator('.row-icon').boundingBox();
    const title = await folder.locator('.row-title').boundingBox();
    assert.equal(icon.x - triangle.x - triangle.width, 6);
    assert.equal(title.x - icon.x - icon.width, 6);
    const tabIcon = await normal.locator('.row-icon').boundingBox();
    const tabTitle = await normal.locator('.row-title').boundingBox();
    assert.equal(tabTitle.x - tabIcon.x - tabIcon.width, 6);
    assert.equal(await style(normal.locator('.row-title'), 'fontSize'), '13px');
    assert.equal(await style(settings.locator('body'), 'fontSize'), '13px');

    for (const fontSize of [10, 17, 20]) {
      assert.deepEqual(await measure(fontSize), native, fontSize + ' px changed the row geometry');
      assert.equal(await pitch(), 28);
      assert.equal(await style(normal.locator('.row-title'), 'fontSize'), fontSize + 'px');
    }
    await settings.reload();
    await settings.waitForFunction(() => document.querySelector('#font-size').value === '20');
    await measure(13);
  });

  await t.test('ST-03: Follow Windows reacts to OS preference and Light/Dark override it', async () => {
    const theme = settings.getByLabel('Theme');
    const root = panel.locator('html');
    assert.equal(await theme.inputValue(), 'system');
    await waitForRoot(panel, 'theme', 'light');
    assert.equal(await style(root, 'backgroundColor'), 'rgb(244, 244, 245)');

    await panel.emulateMedia({ colorScheme: 'dark' });
    await waitForRoot(panel, 'theme', 'dark');
    async function assertDarkPalette() {
      assert.equal(await style(root, 'backgroundColor'), 'rgb(28, 28, 31)');
      assert.equal(await style(panel.locator('.trees-section'), 'backgroundColor'), 'rgb(42, 42, 46)');
      assert.equal(await style(row(panel, 'Selected tab').locator('.row-inner'), 'backgroundColor'), 'rgb(35, 64, 106)');
      assert.equal(await style(row(panel, 'Active tab').locator('.active-dot'), 'backgroundColor'), 'rgb(76, 141, 240)');
    }
    await assertDarkPalette();
    await theme.selectOption('light');
    await waitForRoot(panel, 'theme', 'light');
    assert.equal(await style(root, 'backgroundColor'), 'rgb(244, 244, 245)');
    await panel.emulateMedia({ colorScheme: 'light' });
    await theme.selectOption('dark');
    await waitForRoot(panel, 'theme', 'dark');
    await assertDarkPalette();
    await theme.selectOption('system');
    await waitForRoot(panel, 'theme', 'light');
  });

  await t.test('ST-08: row state colours, Tree cards and configurable tab-only hover close', async () => {
    const normal = row(panel, 'Normal tab');
    const active = row(panel, 'Active tab');
    const selected = row(panel, 'Selected tab');
    const both = row(panel, 'Active and selected tab');
    const sleeping = row(panel, 'Hibernated tab');
    const closed = row(panel, 'Closed tab');
    const colored = row(panel, 'Synthetic Tree');
    const close = normal.getByRole('button', { name: 'Close Normal tab' });
    assert.equal(await close.isVisible(), false);
    await normal.hover();
    assert.equal(await style(normal.locator('.row-inner'), 'backgroundColor'), 'rgb(223, 246, 249)');
    assert.equal(await style(normal.locator('.row-title'), 'color'), 'rgb(0, 55, 255)');
    assert.equal(await close.isVisible(), true);
    await close.click();
    assert.equal(await panel.locator('body').getAttribute('data-closed-tab'), 'Normal tab');
    assert.equal(await style(active.locator('.active-dot'), 'backgroundColor'), 'rgb(47, 123, 235)');
    assert.equal((await active.locator('.active-dot').boundingBox()).width, 6);
    assert.equal(await style(active.locator('.row-inner'), 'backgroundColor'), 'rgba(162, 0, 255, 0.145)');
    assert.equal(await style(active.locator('.row-title'), 'color'), 'rgb(255, 0, 204)');
    assert.match(await style(active.locator('.row-inner'), 'boxShadow'), /rgb\(161, 161, 161\).*1px inset/);
    await selected.hover();
    assert.equal(await style(selected.locator('.row-inner'), 'backgroundColor'), 'rgb(204, 224, 250)');
    assert.equal(await style(selected.locator('.row-title'), 'color'), 'rgb(26, 26, 26)');
    assert.equal(await style(both.locator('.row-inner'), 'backgroundColor'), 'rgb(204, 224, 250)');
    assert.equal(await style(both.locator('.row-title'), 'color'), 'rgb(255, 0, 204)');
    assert.equal(await style(sleeping.locator('.row-title'), 'color'), 'rgb(138, 138, 138)');
    assert.equal(await style(sleeping.locator('img'), 'opacity'), '0.5');
    assert.equal(await style(closed.locator('.row-title'), 'color'), 'rgb(107, 107, 107)');
    assert.equal(await style(closed.locator('img'), 'opacity'), '0.7');
    assert.equal(await colored.locator('img').getAttribute('src'), '/icons/trees/star.svg');
    await colored.hover();
    assert.equal(await style(colored.locator('.row-title'), 'color'), 'rgb(33, 118, 67)');
    assert.equal(await colored.locator('.row-close').count(), 0);
    assert.equal(await row(panel, 'Samples').locator('.row-close').count(), 0);
    assert.deepEqual(await panel.locator('.trees-section').evaluateAll((sections) => sections.map((section) => {
      return [getComputedStyle(section).backgroundColor, getComputedStyle(section).borderRadius];
    })), [['rgb(255, 255, 255)', '6px']]);
    assert.deepEqual(await panel.locator('.tree-card').evaluateAll((cards) => cards.map((card) => {
      return getComputedStyle(card).backgroundColor;
    })), Array(3).fill('rgba(0, 0, 0, 0)'));
    const settingsToggle = settings.getByRole('checkbox', { name: 'Hover close button on tabs' });
    await settingsToggle.uncheck();
    await waitForRoot(panel, 'hoverClose', 'false');
    await normal.hover();
    assert.equal(await close.isVisible(), false);
    await settingsToggle.check();
    await waitForRoot(panel, 'hoverClose', 'true');
  });

  await t.test('CS2–CS4: divider stays between cards, window headers toggle, and Closed has its own card', async () => {
    const treeCards = panel.locator('.tree-card');
    const first = treeCards.nth(0);
    const second = treeCards.nth(1);
    const divider = panel.locator('.tree-divider');
    assert.equal(await divider.isVisible(), false);
    const gap = async () => {
      const above = await first.boundingBox();
      return (await second.boundingBox()).y - above.y - above.height;
    };
    assert.equal(await gap(), 0);
    const separator = settings.getByLabel('Divider style');
    await separator.selectOption('dashed');
    await waitForRoot(panel, 'treeDivider', 'dashed');
    assert.equal(await gap(), 8);
    assert.equal(await divider.evaluate((node) => getComputedStyle(node, '::before').borderTopStyle), 'dashed');
    await separator.selectOption('spacing');
    await waitForRoot(panel, 'treeDivider', 'spacing');
    assert.ok(await gap() > 8);
    const window = panel.getByRole('button', { name: 'Window 1 (this window) 28' });
    const left = (await panel.locator('.trees-section').boundingBox()).x;
    assert.equal((await window.locator('.triangle').boundingBox()).x - left, 25);
    assert.equal((await first.locator('.row-tree .triangle').boundingBox()).x - left, 41);
    await window.click();
    assert.equal(await first.isVisible(), false);
    await window.click();
    assert.equal(await first.isVisible(), true);
    assert.equal(await style(panel.locator('.boxed-section').filter({ has: panel.locator('.closed-card') }), 'backgroundColor'),
      'rgb(255, 255, 255)');
    assert.equal(await style(panel.locator('.closed-card'), 'backgroundColor'), 'rgba(0, 0, 0, 0)');
    const closedIcon = panel.getByRole('button', { name: 'Closed 1', exact: true }).locator('[data-icon="closed"] path');
    assert.equal(await closedIcon.getAttribute('d'), 'M2.5 4h11M6 4V2.5h4V4M4 4l.7 9.5h6.6L12 4M6.8 6.5v4.5M9.2 6.5v4.5');
  });

  await t.test('CS2 / LS1 / ST-08: solid dividers fill half the card and align left, right and centre', async () => {
    const width = settings.getByLabel('Divider width (%)');
    const alignment = settings.getByLabel('Divider alignment');
    await settings.getByLabel('Divider style').selectOption('solid');
    await waitForRoot(panel, 'treeDivider', 'solid');
    await width.fill('50');
    await width.press('Tab');
    await panel.waitForFunction(() => document.documentElement.style.getPropertyValue('--tree-divider-length') === '50%');
    const divider = panel.locator('.tree-divider');
    const measure = () => divider.evaluate((node) => {
      const line = getComputedStyle(node, '::before');
      const card = node.closest('.trees-section').getBoundingClientRect();
      const divider = node.getBoundingClientRect();
      const left = divider.left + parseFloat(line.insetInlineStart);
      const width = parseFloat(line.width);
      return { left: left - card.left, right: card.right - left - width, width, cardWidth: card.width };
    });
    for (const [value, offset] of [['left', 0], ['right', 0.5], ['center', 0.25]]) {
      await alignment.selectOption(value);
      await waitForRoot(panel, 'treeDividerAlign', value);
      const { left, right, width, cardWidth } = await measure();
      assert.ok(Math.abs(width - cardWidth / 2) <= 0.1, value + ' width');
      assert.ok(Math.abs(left - cardWidth * offset) <= 0.1, value + ' left edge');
      assert.ok(Math.abs(right - cardWidth * (0.5 - offset)) <= 0.1, value + ' right edge');
    }
    await width.fill('100');
    await width.press('Tab');
    await panel.waitForFunction(() => document.documentElement.style.getPropertyValue('--tree-divider-length') === '100%');
    const full = await measure();
    assert.deepEqual(full, { left: 0, right: 0, width: full.cardWidth, cardWidth: full.cardWidth });
  });

  await t.test('FB2–FB6: rename, menu, timed message, dialog and scrolling-area scrollbar', async () => {
    await panel.evaluate(async () => {
      const { beginRename, showContextMenu, setupMessages } = await import('/src/panel/feedback.js');
      const title = [...document.querySelectorAll('.row-title')].find((label) => label.textContent === 'Samples');
      title.addEventListener('dblclick', () => beginRename(title, (name) => { title.textContent = name; }));
      title.addEventListener('contextmenu', (event) => showContextMenu(event, [
        { label: 'Synthetic action', run: () => { title.dataset.ran = 'true'; } },
        null,
        { label: 'Unavailable action' },
      ]));
      setupMessages(document.querySelector('.message-bar'))('Synthetic message.');
    });
    assert.equal(await panel.locator('.message-bar').isVisible(), true);
    assert.equal(await panel.locator('.panel-scroll').evaluate((area) => getComputedStyle(area, '::-webkit-scrollbar').width), '8px');
    await panel.getByText('Samples', { exact: true }).dblclick();
    const rename = panel.getByRole('textbox', { name: 'Rename Samples' });
    assert.deepEqual(await rename.evaluate((input) => [input.selectionStart, input.selectionEnd]), [0, 7]);
    await rename.fill('Discard this');
    await rename.press('Escape');
    const label = panel.getByText('Samples', { exact: true });
    assert.equal(await label.isVisible(), true);
    await label.dblclick();
    await rename.fill('Renamed folder');
    await rename.press('Enter');
    const renamed = panel.getByText('Renamed folder');
    await renamed.click({ button: 'right' });
    assert.equal(await panel.getByRole('button', { name: 'Unavailable action' }).isDisabled(), true);
    await panel.keyboard.press('Escape');
    await panel.locator('.context-menu').waitFor({ state: 'hidden' });
    await renamed.click({ button: 'right' });
    await panel.getByRole('button', { name: 'Synthetic action' }).click();
    assert.equal(await renamed.getAttribute('data-ran'), 'true');

    const result = panel.evaluate(async () => {
      const { confirmAction } = await import('/src/panel/feedback.js');
      return confirmAction({ title: 'Delete 11 items permanently?', text: "This can't be undone.",
        action: 'Delete 11 Items', destructive: true });
    });
    const action = panel.getByRole('button', { name: 'Delete 11 Items' });
    assert.equal(await style(action, 'backgroundColor'), 'rgb(198, 40, 40)');
    await panel.getByRole('button', { name: 'Cancel' }).click();
    assert.equal(await result, false);
    await panel.locator('.message-bar').waitFor({ state: 'hidden', timeout: 6500 });
  });

  await t.test('CS6 / CS8 / RW1 / RW6 / ST-10 / YT2 / YT3 / SL1 / SL2 / SL4: views and Synced Tabs render as section cards', async () => {
    await panel.evaluate(async () => {
      const { renderTreeLayout } = await import('/src/panel/tree-layout.js');
      const target = document.createElement('div');
      target.id = 'section-card-fixture';
      document.querySelector('.panel-scroll').append(target);
      const tab = { kind: 'tab', title: 'Synthetic tab', url: 'about:blank' };
      renderTreeLayout(target, {
        showClosed: false,
        views: [
          ...['unread', 'inactive', 'hibernated'].map((key) => ({ key, title: key, count: 1, rows: [tab] })),
          { key: 'duplicate', title: 'Duplicate', count: 2,
            groups: [{ title: 'Synthetic duplicate group', url: 'about:blank', rows: [tab, tab] }] },
        ],
        synced: {
          count: 2,
          devices: ['Synthetic desktop', 'Synthetic laptop'].map((displayName) => ({
            displayName, platform: 'windows', statusText: '· updated just now', count: 1,
            trees: [{ kind: 'tree', title: 'Default', children: [tab], count: 1 }],
          })),
        },
      });
    });
    const fixture = panel.locator('#section-card-fixture');
    const sections = fixture.locator(':scope > .boxed-section');
    assert.deepEqual(await sections.evaluateAll((nodes) => nodes.map((node) => node.dataset.tabView ?? 'synced')),
      ['unread', 'inactive', 'hibernated', 'duplicate', 'synced']);
    const cardLeft = async (card, item) => (await item.boundingBox()).x - (await card.boundingBox()).x;
    for (const section of await sections.all()) {
      const heading = section.locator(':scope > .section-header');
      const body = section.locator(':scope > .section-body');
      assert.equal(await style(section, 'backgroundColor'), 'rgb(255, 255, 255)');
      assert.equal(await style(heading, 'backgroundColor'), 'rgb(236, 236, 238)');
      assert.equal((await heading.boundingBox()).height, 34);
      assert.equal(await style(heading.locator('.count-pill'), 'borderRadius'), '3px');
      assert.equal(await style(body, 'backgroundColor'), 'rgba(0, 0, 0, 0)');
      const subheaders = body.locator('.section-subheader');
      for (const subheader of await subheaders.all()) {
        assert.equal((await subheader.boundingBox()).height, 28);
        assert.equal(await cardLeft(section, subheader.locator('.triangle')), 25);
      }
      if (await section.getAttribute('data-synced-tabs') !== null) {
        assert.equal(await heading.locator('[data-icon="cloud"]').count(), 1);
        const devices = body.locator('.synced-device');
        assert.equal(await devices.count(), 2);
        const first = await devices.first().boundingBox();
        assert.equal((await devices.last().boundingBox()).y, first.y + first.height);
        for (const device of await devices.all()) {
          assert.equal(await style(device, 'backgroundColor'), 'rgba(0, 0, 0, 0)');
          assert.equal(await cardLeft(section, device.locator('.row-tree .row-icon')), 57);
        }
      } else {
        const row = body.locator('.row-tab').first();
        assert.equal((await row.boundingBox()).height, 40);
        const indent = (await subheaders.count()) ? 32 : 16;
        assert.equal(await cardLeft(section, row.locator('.row-icon')), 25 + indent);
      }
      await heading.click();
      await body.waitFor({ state: 'hidden' });
      assert.equal((await section.boundingBox()).height, 34);
      assert.equal(await style(heading, 'borderRadius'), '6px');
    }
    await fixture.evaluate((node) => node.remove());
  });
};
