'use strict';

const assert = require('node:assert/strict');
const { reveal } = require('./expansion.cjs');
const { rowBox } = require('./harness.cjs');

// Window headers also carry a count pill, so the accessible name is the title followed by the count.
const windowTwo = /^Window 2 \d+$/;

function row(panel, title) {
  // The same tab can also be listed in a view (VW1) or in Closed history (CL1).
  return panel.locator('.cards .row').filter({ has: panel.getByText(title, { exact: true }) });
}

function card(panel, title) {
  return panel.locator('.tree-card').filter({ has: panel.locator('.row-tree').getByText(title, { exact: true }) });
}

async function renameCurrent(panel, name, key = 'Enter') {
  const input = panel.locator('.inline-rename');
  await input.fill(name);
  if (key === 'blur') await panel.locator('#search').click();
  else await input.press(key);
  if (key !== 'Escape' && name) await row(panel, name).waitFor();
}

async function menu(panel, title, action) {
  const label = row(panel, title).locator('.row-title');
  await label.waitFor();
  await label.dispatchEvent('contextmenu', { button: 2, bubbles: true, cancelable: true });
  await panel.locator('.context-menu').getByRole('button', { name: action, exact: true }).click();
}

async function addTree(panel, name) {
  await panel.getByRole('button', { name: 'New Tree', exact: true }).click();
  await renameCurrent(panel, name);
}

async function addFolder(panel, parent, name) {
  await menu(panel, parent, 'New Folder');
  await renameCurrent(panel, name);
}

async function seedFolderChain(panel, root) {
  const id = await row(panel, root).getAttribute('data-item-id');
  await panel.evaluate(async (rootId) => {
    const port = chrome.runtime.connect({ name: 'tree-panel' });
    function request(action, matches) {
      return new Promise((resolve, reject) => {
        function receive(message) {
          if (!message.error && !matches(message)) return;
          port.onMessage.removeListener(receive);
          if (message.error) reject(new Error(message.error));
          else resolve(message);
        }
        port.onMessage.addListener(receive);
        port.postMessage({ action });
      });
    }
    try {
      const { id: windowId } = await chrome.windows.getCurrent();
      await request({ type: 'connect', windowId }, (response) => response.currentWindow);
      let id = rootId;
      for (let depth = 1; depth <= 16; depth++) {
        const result = await request({ type: 'new-folder', id }, (response) => response.rename);
        id = result.rename;
        const name = 'Target ' + depth;
        await request({ type: 'rename', id, name }, (response) => {
          if (!response.state) return false;
          const hasName = (node) => node.id === id && node.name === name || node.children?.some(hasName);
          return response.state.windows.some((win) => win.trees.some(hasName));
        });
      }
    } finally {
      port.disconnect();
    }
  }, id);
}

async function drag(panel, source, destination, fraction, accepted = false) {
  const from = row(panel, source);
  const to = row(panel, destination);
  await from.evaluate((node) => node.scrollIntoView({ block: 'nearest' }));
  await to.evaluate((node) => node.scrollIntoView({ block: 'nearest' }));
  const origin = await rowBox(from);
  const box = await rowBox(to);
  const x = origin.x + 350;
  const y = origin.y + origin.height / 2;
  const targetY = box.y + box.height * fraction;
  await panel.mouse.move(x, y);
  await panel.mouse.down();
  try {
    await panel.mouse.move(x + 20, y, { steps: 4 });
    await panel.mouse.move(x, targetY);
    await panel.mouse.move(x + 1, targetY);
    const marker = panel.locator('[data-drop]');
    if (accepted) await marker.waitFor({ timeout: 2000 });
    else assert.equal(await marker.count(), 0);
  } finally {
    await panel.mouse.up();
  }
}

async function dragToEmptyArea(panel, source) {
  const origin = await rowBox(row(panel, source));
  const last = await panel.locator('.tree-card').last().boundingBox();
  const targetY = last.y + last.height + 30;
  assert.ok(targetY < 1070, 'The panel must have empty space below the last Tree');
  const x = origin.x + 350;
  const y = origin.y + origin.height / 2;
  await panel.mouse.move(x, y);
  await panel.mouse.down();
  try {
    await panel.mouse.move(x + 20, y, { steps: 4 });
    await panel.mouse.move(x, targetY);
    await panel.mouse.move(x + 1, targetY);
    assert.equal(await panel.locator('[data-drop]').count(), 0);
  } finally {
    await panel.mouse.up();
  }
}

async function createTabs(context, worker, count) {
  const tabs = [];
  for (let index = 1; index <= count; index++) {
    const page = await context.newPage();
    const title = 'Synthetic sample ' + index;
    await page.setContent('<title>' + title + '</title>');
    const id = await worker.evaluate(async (title) => {
      const [tab] = await chrome.tabs.query({ title });
      return tab?.id;
    }, title);
    assert.ok(Number.isInteger(id), 'The synthetic page must be a real browser tab');
    tabs.push({ id, page });
  }
  return tabs;
}

module.exports = async function treeChecks(t, { panel, worker, context }) {
  await panel.setViewportSize({ width: 850, height: 1080 });
  panel.setDefaultTimeout(5000);
  panel.on('pageerror', (error) => t.diagnostic(error.message));
  await panel.locator('#new-tree:enabled').waitFor();

  await t.test('TF-05 and CD-08: Default protection and header creates the last Tree with inline rename', async () => {
    await row(panel, 'Dynamic').waitFor();
    await row(panel, 'Dynamic').dblclick();
    assert.equal(await panel.locator('.inline-rename').count(), 0);
    await row(panel, 'Dynamic').click({ button: 'right' });
    const popup = panel.locator('.context-menu');
    assert.equal(await popup.getByRole('button', { name: 'Rename' }).isDisabled(), true);
    assert.equal(await popup.getByRole('button', { name: 'Close', exact: true }).count(), 0);
    assert.equal(await popup.getByRole('button', { name: 'New Tree', exact: true }).isEnabled(), true);
    await panel.keyboard.press('Escape');
    await addTree(panel, 'Work');
    await panel.getByRole('button', { name: 'New Tree', exact: true }).click();
    const edit = panel.locator('.inline-rename');
    await edit.waitFor();
    assert.equal(await panel.locator('.tree-card').last().locator('.inline-rename').count(), 1);
    assert.equal(await panel.locator('.row-tree .row-title').first().innerText(), 'Dynamic');
    assert.deepEqual(await edit.evaluate((input) => [input.selectionStart, input.selectionEnd]), [0, 8]);
    assert.equal(await panel.locator('.tree-card').last().locator('.count-pill').innerText(), '0');
    await renameCurrent(panel, 'Home', 'blur');

    const created = await worker.evaluate(async () => (await chrome.windows.create({ url: 'about:blank' })).id);
    await panel.getByRole('button', { name: windowTwo }).waitFor();
    assert.equal(await panel.locator('.panel-section').filter({
      has: panel.getByRole('button', { name: windowTwo }),
    }).locator('.row-tree .row-title').first().innerText(), 'Dynamic');
    await worker.evaluate((id) => chrome.windows.remove(id), created);
    await panel.getByRole('button', { name: windowTwo }).waitFor({ state: 'detached' });
    await panel.bringToFront();
  });

  await t.test('TF-01 and TF-02: excessive creation and folder subtree drop stay atomic', async () => {
    await seedFolderChain(panel, 'Work');
    assert.equal(await row(panel, 'Target 16').locator('.row-inner')
      .evaluate((node) => node.style.getPropertyValue('--depth')), '16');
    await menu(panel, 'Target 16', 'New Folder');
    const depthMessage = "Can't go deeper than 16 folder levels.";
    const feedback = panel.locator('.message-bar');
    await feedback.waitFor();
    assert.equal(await feedback.getByRole('status').innerText(), depthMessage);
    assert.equal(await panel.locator('.row-folder').count(), 16);
    await panel.getByRole('button', { name: 'Dismiss message' }).click();

    await addFolder(panel, 'Home', 'A');
    await addFolder(panel, 'A', 'B');
    await addFolder(panel, 'B', 'C');
    await drag(panel, 'A', 'Target 14', .5);
    await feedback.waitFor();
    assert.equal(await feedback.getByRole('status').innerText(), depthMessage);
    const home = card(panel, 'Home');
    assert.equal(await home.locator('.row-folder .row-title').allTextContents().then((names) => names.join(' ')), 'A B C');
    assert.equal(await panel.locator('[data-drop]').count(), 0);
    await panel.getByRole('button', { name: 'Dismiss message' }).click();
  });

  await t.test('TF-03: Tree cannot enter a folder, folder cannot become a Tree, and Tree can reorder', async () => {
    await addFolder(panel, 'Work', 'Clients');
    const toggle = row(panel, 'Target 1').getByRole('button', { name: 'Toggle Target 1', exact: true });
    await toggle.click();
    await toggle.and(panel.locator('[aria-expanded="false"]')).waitFor();
    await drag(panel, 'Home', 'Clients', .5);
    await drag(panel, 'Clients', 'Home', .9);
    assert.equal(await panel.locator('[data-drop]').count(), 0);
    assert.deepEqual(await panel.locator('.row-tree:not(.row-closed) .row-title').allTextContents(), ['Dynamic', 'Work', 'Home']);
    assert.equal(await card(panel, 'Work').locator('.row-folder')
      .filter({ hasText: 'Clients' }).count(), 1);
    // TF-03: dropping 'Clients' outside any Tree (empty panel area) is rejected and nothing changes.
    await dragToEmptyArea(panel, 'Clients');
    assert.deepEqual(await panel.locator('.row-tree:not(.row-closed) .row-title').allTextContents(), ['Dynamic', 'Work', 'Home']);
    assert.equal(await card(panel, 'Work').locator('.row-folder')
      .filter({ hasText: 'Clients' }).count(), 1);
    await drag(panel, 'Home', 'Work', .08, true);
    await panel.waitForFunction(() => [...document.querySelectorAll('.row-tree:not(.row-closed) .row-title')]
      .map((title) => title.textContent).join(',') === 'Dynamic,Home,Work');
  });

  await t.test('TF-04, TF-07 and TF-08: real tabs stay in Trees, custom names survive reload, and empty folders stay', async () => {
    const tabs = await createTabs(context, worker, 10);
    await panel.bringToFront();
    const defaultCard = card(panel, 'Dynamic');
    await row(panel, 'Synthetic sample 10').waitFor();
    const samples = defaultCard.locator('.row-tab').filter({ hasText: /Synthetic sample / });
    assert.equal(await samples.count(), 10);
    // TF4 and FB2: opening rename and leaving it unchanged must not freeze the live page title.
    const fifth = row(panel, 'Synthetic sample 5');
    await fifth.dblclick();
    await panel.locator('.inline-rename').waitFor();
    await panel.locator('#search').click();
    await panel.locator('.inline-rename').waitFor({ state: 'detached' });
    await fifth.dblclick();
    await panel.locator('.inline-rename').press('Enter');
    await panel.locator('.inline-rename').waitFor({ state: 'detached' });
    await tabs[4].page.setContent('<title>Synthetic live five</title>');
    await row(panel, 'Synthetic live five').waitFor();
    await tabs[4].page.setContent('<title>Synthetic sample 5</title>');
    await row(panel, 'Synthetic sample 5').waitFor();

    const firstTitle = 'Synthetic sample 1';
    const first = row(panel, firstTitle);
    assert.equal(await first.locator('img').evaluate((image) =>
      new URL(image.src).pathname), '/_favicon/');
    await first.dblclick();
    await renameCurrent(panel, 'Mine');
    await worker.evaluate((id) => chrome.tabs.reload(id), tabs[0].id);
    await panel.reload();
    await row(panel, 'Mine').waitFor();
    await tabs[0].page.setContent('<title>' + firstTitle + '</title>');
    await row(panel, 'Mine').dblclick();
    await renameCurrent(panel, 'Unused', 'Escape');
    await row(panel, 'Mine').dblclick();
    await renameCurrent(panel, '');
    await first.waitFor();

    await first.dblclick();
    await renameCurrent(panel, 'First');
    const second = row(panel, 'Synthetic sample 2');
    await second.dblclick();
    await renameCurrent(panel, 'Second');
    await drag(panel, 'First', 'Clients', .5, true);
    const work = card(panel, 'Work');
    // #331: Clients starts collapsed; open it to see what was dropped into it.
    await reveal(panel, work.getByText('First', { exact: true }));
    await drag(panel, 'Second', 'Clients', .5, true);
    await reveal(panel, work.getByText('Second', { exact: true }));
    assert.equal(await row(panel, 'Clients').locator('.count-pill').innerText(), '2');
    await worker.evaluate((id) => chrome.tabs.remove(id), tabs[0].id);
    await row(panel, 'First').waitFor({ state: 'detached' });
    await worker.evaluate((id) => chrome.tabs.remove(id), tabs[1].id);
    await row(panel, 'Second').waitFor({ state: 'detached' });
    assert.equal(await row(panel, 'Clients').locator('.count-pill').innerText(), '0');
  });

  await t.test('DI1, DI3, DI4 and DI6: collapse sync, counts, title and active dots', async () => {
    const secondPanel = await context.newPage();
    await secondPanel.goto(panel.url());
    await secondPanel.locator('#new-tree:enabled').waitFor();
    await panel.bringToFront();
    const work = row(panel, 'Work');
    const clients = row(panel, 'Clients');
    const toggle = clients.getByRole('button', { name: 'Toggle Clients' });
    assert.equal(await clients.locator('.count-pill').innerText(), '0');
    await toggle.click();
    await secondPanel.waitForFunction(() => [...document.querySelectorAll('.triangle')]
      .some((button) => button.getAttribute('aria-label') === 'Toggle Clients' &&
        button.getAttribute('aria-expanded') === 'false'));
    await panel.reload();
    assert.equal(await toggle.getAttribute('aria-expanded'), 'false');
    await toggle.click();
    await work.getByRole('button', { name: 'Toggle Work' }).click();
    assert.equal(await work.locator('.count-pill').innerText(), '0');
    await work.getByRole('button', { name: 'Toggle Work' }).click();

    await worker.evaluate(() => chrome.storage.local.set({ activeDot: 'collapsed' }));
    // Settings' activeDot choice hides ancestor dots in CSS while the ancestor is expanded.
    await panel.waitForFunction(() => {
      const ancestor = document.querySelector('.row-tree .active-dot');
      return document.querySelector('.row-active .active-dot') && ancestor &&
        getComputedStyle(ancestor).display === 'none';
    });
    const defaultTree = row(panel, 'Dynamic');
    await defaultTree.getByRole('button', { name: 'Toggle Dynamic' }).click();
    await defaultTree.locator('.active-dot').waitFor();
    await defaultTree.getByRole('button', { name: 'Toggle Dynamic' }).click();

    const label = row(panel, 'Synthetic sample 3').locator('.row-title');
    assert.equal(await label.getAttribute('title'), 'Synthetic sample 3');
    const css = await label.evaluate((node) => getComputedStyle(node).textOverflow);
    assert.equal(css, 'ellipsis');
  });
};
