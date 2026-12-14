'use strict';

const assert = require('node:assert/strict');
const { isDeepStrictEqual } = require('node:util');
const { rowBox, withExtension } = require('./harness.cjs');

module.exports = async function movingChecks(t) {
  await withExtension(async ({ panel }) => {
    await panel.setViewportSize({ width: 430, height: 720 });
    await panel.locator('#new-tree:enabled').waitFor();
    const tree = panel.locator('#trees .row-tree').first();
    const root = await tree.getAttribute('data-item-id');
    const row = (id) => panel.locator(`#trees .cards [data-item-id="${id}"]`);
    const title = (id) => row(id).locator('.row-title');
    const mouse = panel.mouse;
    t.afterEach(() => mouse.up());
    const badge = panel.locator('.drag-count');
    const marker = panel.locator('#trees [data-drop]');
    const selected = () => panel.locator('#trees .cards .row-selected').evaluateAll((rows) => rows.map((item) => item.dataset.itemId));
    const children = (id) => panel.locator(`#trees [data-children-of="${id}"]`).evaluate((group) =>
      Array.from(group.children, (child) => child.dataset.itemId).filter(Boolean));
    const click = (id, ...modifiers) => title(id).click({ modifiers });
    const folder = async (parent, name) => {
      const id = await action(panel, { type: 'new-folder', id: parent });
      if (name) await action(panel, { type: 'rename', id, name });
      return id;
    };
    const place = (id, target, position) => action(panel, { type: 'drop', id, target, position });
    const createTab = async (name) => {
      const tab = await panel.evaluate((name) => chrome.tabs.create({ url: 'about:blank#' + name, active: false }), name);
      return { native: tab.id, id: await bindingId(panel, tab.id) };
    };
    async function start(id) {
      const box = await rowBox(row(id), { scroll: true });
      await mouse.move(box.x + box.width * .6, box.y + box.height / 2);
      await mouse.down();
      await mouse.move(box.x + box.width * .6 + 14, box.y + box.height / 2, { steps: 3 });
      await badge.waitFor();
    }
    async function point(id, fraction, x) {
      const box = await rowBox(row(id));
      await hover(x ?? box.x + box.width * .6, box.y + box.height * fraction);
    }
    async function hover(x, y) {
      await mouse.move(x, y, { steps: 2 });
      // Chromium can use the first move to dispatch dragenter and the second for dragover.
      await mouse.move(x, y);
    }
    async function expectMarker(id, position) {
      await eventually(() => row(id).getAttribute('data-drop'), position);
      const width = await row(id).locator('.row-inner').evaluate((item) => getComputedStyle(item, '::after').height);
      assert.equal(width, '2px');
    }

    const clients = await folder(root, 'Clients');
    const old = await folder(clients, 'Old');
    const movable = await folder(root, 'Movable');
    const a = (await createTab('alpha')).id;
    const b = (await createTab('beta')).id;
    const { id: c, native: nativeC } = await createTab('gamma');
    const { id: d, native: nativeD } = await createTab('delta');
    const tail = (await createTab('tail')).id;

    await t.test('BF3 / FB1: sibling tab and folder drop lines start at the same level indent', async () => {
      async function lineStart(id, fraction) {
        await point(id, fraction);
        await expectMarker(id, 'before');
        return row(id).locator('.row-inner').evaluate((inner) => {
          const left = inner.getBoundingClientRect().left;
          return {
            line: left + parseFloat(getComputedStyle(inner, '::after').left),
            indent: left + parseFloat(getComputedStyle(inner).paddingLeft),
          };
        });
      }

      await start(a);
      try {
        const tab = await lineStart(b, .25);
        const folder = await lineStart(clients, .15);
        assert.ok(Math.abs(tab.line - folder.line) <= .5, `Tab line ${tab.line}, folder line ${folder.line}`);
        assert.ok(Math.abs(tab.line - tab.indent) <= .5);
        assert.ok(Math.abs(folder.line - folder.indent) <= .5);
      } finally {
        await mouse.move(10, 10);
        await mouse.up();
      }
    });

    await t.test('DD-01: the upper and lower halves place a tab before and after the target', async () => {
      await start(a);
      await point(b, .25);
      await expectMarker(b, 'before');
      await mouse.up();
      await eventually(() => children(root), (ids) => ids.indexOf(a) + 1 === ids.indexOf(b));
      await start(a);
      await point(b, .65);
      await expectMarker(b, 'after');
      await mouse.up();
      await eventually(() => children(root), (ids) => ids.indexOf(b) + 1 === ids.indexOf(a));
    });

    await t.test('DD-02: a tab dropped into Clients lands after Old and the folder is outlined', async () => {
      await place(tail, clients, 'inside');
      await start(a);
      await point(clients, .5);
      await expectMarker(old, 'after');
      assert.equal(await row(clients).evaluate((node) => node.hasAttribute('data-drop-into')), true);
      await mouse.up();
      await eventually(() => children(clients), [old, a, tail]);
    });

    await t.test('DD-03: a folder dropped into Clients becomes the first subfolder', async () => {
      await start(movable);
      await point(clients, .5);
      await expectMarker(clients, 'after');
      await mouse.up();
      await eventually(() => children(clients), [movable, old, a, tail]);
    });

    await t.test('DD-04: the line and drop follow the pointer indent at the end of a folder', async () => {
      await start(b);
      const left = await row(clients).locator('.row-inner').evaluate((node) =>
        node.getBoundingClientRect().left + parseFloat(getComputedStyle(node).paddingLeft));
      await point(tail, .93, left + 3);
      await expectMarker(tail, 'after');
      const indent = () => row(tail).locator('.row-inner').evaluate((node) => parseFloat(getComputedStyle(node, '::after').left));
      const outer = await indent();
      await point(tail, .93, left + 48);
      const inner = await eventually(indent, (value) => value > outer);
      assert.ok(inner > outer);
      await mouse.up();
      await eventually(() => children(clients), [movable, old, a, tail, b]);
      await start(b);
      await point(tail, .93, left + 3);
      // Now b is the last row. Dropping there at the parent indent moves it out of Clients.
      await point(b, .93, left + 3);
      await expectMarker(b, 'after');
      assert.equal(await row(b).evaluate((node) => node.style.getPropertyValue('--drop-depth')), '1');
      await mouse.up();
      await eventually(() => children(root), (ids) => ids.indexOf(clients) + 1 === ids.indexOf(b));
    });

    await t.test('DD-05: dragging a selected tab moves the three tabs together in tree order', async () => {
      await click(b);
      await eventually(() => row(b).evaluate((node) => node.classList.contains('row-active')), true);
      await click(a, 'Control');
      await click(tail, 'Control');
      assert.deepEqual(await selected(), [a, tail, b]);
      await start(b);
      assert.equal(await badge.textContent(), '3 tabs');
      assert.equal(await panel.locator('#trees .cards .row-dragging').count(), 3);
      await point(c, .65);
      await mouse.up();
      await eventually(() => children(root), (ids) => isDeepStrictEqual(ids.slice(ids.indexOf(c) + 1, ids.indexOf(c) + 4), [a, tail, b]));
      await start(d);
      assert.equal(await badge.textContent(), '1 tab');
      assert.deepEqual(await selected(), []);
      await point(clients, .5);
      await mouse.up();
      await eventually(() => children(clients), [movable, old, d]);
      assert.ok((await children(root)).includes(b));
    });

    await t.test('DD-06: Ctrl+click a folder while a tab is selected leaves only the tab selected', async () => {
      await click(b, 'Control');
      await click(clients, 'Control');
      assert.deepEqual(await selected(), [b]);
      await click(b, 'Control');
    });

    await t.test('DD-07: Shift selects the visible range and preserves the active tab', async () => {
      await click(c);
      await eventually(() => row(c).evaluate((node) => node.classList.contains('row-active')), true);
      const active = await panel.locator('#trees .cards .row-active').getAttribute('data-item-id');
      await click(c, 'Control');
      await click(b, 'Shift');
      assert.deepEqual(await selected(), [c, a, tail, b]);
      assert.equal(await panel.locator('#trees .cards .row-active').getAttribute('data-item-id'), active);
    });

    await panel.bringToFront();
    await t.test('DD-08: empty area, Closed and outside the panel all cancel without creating a window', async () => {
      const before = await children(root);
      const windowCount = () => panel.evaluate(async () => (await chrome.windows.getAll()).length);
      const windows = await windowCount();
      const card = await panel.locator('#trees .tree-card').boundingBox();
      const closed = panel.locator('#trees .section-header').filter({ hasText: 'Closed' });
      const header = await closed.boundingBox();
      assert.ok(header.y > card.y + card.height);
      for (const [x, y] of [[200, (card.y + card.height + header.y) / 2], [200, header.y + 12], [-5, header.y]]) {
        await start(d);
        await point(b, .6);
        await expectMarker(b, 'after');
        await hover(x, y);
        await eventually(() => marker.count(), 0);
        await mouse.up();
        await badge.waitFor({ state: 'hidden' });
        assert.deepEqual(await children(root), before);
        assert.equal(await windowCount(), windows);
      }
    });

    await t.test('DD-09: drag near both scroll edges and hold the pointer steady', async () => {
      await panel.evaluate(() => Promise.all(Array.from({ length: 25 }, (_, index) =>
        chrome.tabs.create({ url: 'about:blank#scroll-' + index, active: false }))));
      await eventually(() => panel.locator('#trees .cards .row-tab').count(), (count) => count >= 31);
      await panel.setViewportSize({ width: 430, height: 330 });
      const scroller = panel.locator('.panel-scroll');
      const visibleTab = await scroller.evaluate((node) => {
        node.scrollTop = node.scrollHeight / 3;
        const box = node.getBoundingClientRect();
        return document.elementFromPoint(box.left + 200, box.top + box.height / 2).closest('.row-tab').dataset.itemId;
      });
      await start(visibleTab);
      const view = await scroller.boundingBox();
      const scrollTop = () => scroller.evaluate((node) => node.scrollTop);
      const first = await scrollTop();
      await hover(240, view.y + view.height - 10);
      const down = await eventually(scrollTop, (value) => value >= first + 60);
      await hover(240, view.y + 10);
      await eventually(scrollTop, (value) => value <= down - 60);
      await hover(240, view.y - 4);
      await mouse.up();
      await badge.waitFor({ state: 'hidden' });
      await panel.setViewportSize({ width: 430, height: 720 });
    });

    let destinationWindow;
    let destinationTree;
    await t.test('DD-10: picker groups windows, checks depth, searches, creates, renames and moves', async () => {
      // MW3/MO3/FB7: with one window open the picker has no window headers.
      await title(movable).click({ button: 'right' });
      await panel.getByRole('button', { name: 'Move to Folder', exact: true }).click();
      const single = panel.getByRole('dialog', { name: 'Move to…' });
      await single.waitFor();
      assert.equal(await single.locator('.section-header').count(), 0);
      await single.getByRole('searchbox').press('Escape');
      await single.waitFor({ state: 'hidden' });
      const other = await panel.evaluate(() => chrome.windows.create({ url: 'about:blank#destination-window', focused: false }));
      const otherTab = await bindingId(panel, other.tabs[0].id);
      const otherTree = await row(otherTab).evaluate((node) => node.closest('.tree-card').firstElementChild.dataset.itemId);
      destinationWindow = other.id;
      destinationTree = otherTree;
      let deepest = otherTree;
      for (let depth = 1; depth <= 16; depth++) deepest = await folder(deepest);
      await action(panel, { type: 'rename', id: deepest, name: 'Deepest' });

      async function pickerFor(id) {
        await title(id).click({ button: 'right' });
        await panel.getByRole('button', { name: 'Move to Folder', exact: true }).click();
        const dialog = panel.getByRole('dialog', { name: 'Move to…' });
        await dialog.waitFor();
        return dialog;
      }
      let dialog = await pickerFor(movable);
      assert.equal(await dialog.locator('.section-header').count(), 2);
      const search = dialog.getByRole('searchbox');
      await search.fill('deepest');
      assert.equal(await dialog.getByRole('button', { name: 'Deepest', exact: true }).getAttribute('aria-disabled'), 'true');
      assert.equal(await dialog.getByRole('button', { name: 'Move', exact: true }).isDisabled(), true);
      await search.press('Escape');
      await dialog.waitFor({ state: 'hidden' });

      dialog = await pickerFor(d);
      const move = dialog.getByRole('button', { name: 'Move', exact: true });
      assert.equal(await move.isDisabled(), true);
      const destination = dialog.locator(`[data-item-id="${otherTree}"] .row-title`);
      await destination.click();
      await dialog.getByRole('button', { name: 'New folder here', exact: true }).click();
      const rename = dialog.locator('.inline-rename');
      await rename.fill('Moved tabs');
      const created = await rename.evaluate((node) => node.closest('[data-item-id]').dataset.itemId);
      await rename.press('Enter');
      await dialog.getByRole('button', { name: 'Moved tabs', exact: true }).waitFor();
      await move.click();
      await dialog.waitFor({ state: 'hidden' });
      await eventually(() => children(created), [d]);
      assert.equal(await panel.evaluate((id) => chrome.tabs.get(id).then((tab) => tab.windowId), nativeD), other.id);
    });

    await t.test('DD3: a named Tree can cross windows with its native tab and cannot go above Default', async () => {
      await panel.getByRole('button', { name: 'New Tree', exact: true }).click();
      const rename = panel.locator('#trees .inline-rename');
      await rename.fill('Travel');
      const named = await rename.evaluate((node) => node.closest('[data-item-id]').dataset.itemId);
      await rename.press('Enter');
      await eventually(() => title(named).textContent(), 'Travel');
      await place(c, named, 'inside');
      await eventually(() => children(named), [c]);
      for (const id of [root, destinationTree]) {
        await action(panel, { type: 'expand', id, expanded: false });
        await eventually(() => row(id).locator('.triangle').getAttribute('aria-expanded'), 'false');
      }

      await start(named);
      await point(destinationTree, .1);
      assert.equal(await marker.count(), 0);
      await point(destinationTree, .9);
      const cardMarker = panel.locator('#trees .tree-card[data-drop]');
      await cardMarker.waitFor();
      assert.equal(await cardMarker.getAttribute('data-drop'), 'after');
      assert.equal(await cardMarker.evaluate((node) => getComputedStyle(node, '::after').left), '0px');
      await mouse.up();
      const window = await row(destinationTree).evaluate((node) => node.closest('[data-window-id]').dataset.windowId);
      await eventually(() => row(named).evaluate((node) => node.closest('[data-window-id]').dataset.windowId), window);
      assert.deepEqual(await children(named), [c]);
      assert.equal(await panel.evaluate((id) => chrome.tabs.get(id).then((tab) => tab.windowId), nativeC), destinationWindow);
    });
  });
};

function action(panel, action) {
  return panel.evaluate((action) => new Promise((resolve, reject) => {
    const port = chrome.runtime.connect({ name: 'tree-panel' });
    let created;
    port.onMessage.addListener((message) => {
      created ??= message.rename;
      if (message.done !== 1) return;
      port.disconnect();
      if (message.error) reject(new Error(message.error));
      else resolve(created);
    });
    port.postMessage({ action, ack: 1 });
  }), action);
}

function bindingId(panel, nativeId) {
  return eventually(() => panel.evaluate(async (id) => {
    const { reciprocityBindings } = await chrome.storage.session.get('reciprocityBindings');
    return new Map(reciprocityBindings?.tabs).get(id)?.id;
  }, nativeId), Boolean);
}

async function eventually(read, expected) {
  const check = typeof expected === 'function' ? expected : (value) => isDeepStrictEqual(value, expected);
  const end = Date.now() + 4000;
  let value;
  do {
    value = await read();
    if (check(value)) return value;
    await new Promise((resolve) => setTimeout(resolve, 25));
  } while (Date.now() < end);
  if (typeof expected === 'function') assert.ok(check(value), `Condition failed for ${JSON.stringify(value)}`);
  else assert.deepEqual(value, expected);
}
