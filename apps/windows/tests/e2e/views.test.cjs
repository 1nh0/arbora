'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { expandAll, reveal } = require('./expansion.cjs');
const { arboraWorker, browserTest, extension, extensionHost, isArboraWorker, withProfile } = require('./harness.cjs');

const panelPath = '/src/panel/panel.html';
const site = 'https://arbora-views.invalid';
const day = 86_400_000;
const pageUrl = (title) => 'data:text/html,' + encodeURIComponent('<title>' + title + '</title>');

async function fixtureExtension(profile) {
  const copy = path.join(profile, 'extension');
  await fs.mkdir(copy);
  for (const entry of ['src', 'icons', 'resources.js']) {
    await fs.cp(path.join(extension, entry), path.join(copy, entry), { recursive: true });
  }
  await fs.copyFile(path.join(extension, 'manifest.json'), path.join(copy, 'manifest.json'));
  const background = path.join(copy, 'src', 'background');
  await fs.rename(path.join(background, 'service-worker.js'), path.join(background, 'views-real-worker.js'));
  await fs.copyFile(path.join(__dirname, 'views-native-fixture.js'), path.join(background, 'views-native-fixture.js'));
  await fs.writeFile(path.join(background, 'service-worker.js'),
    "import './views-native-fixture.js';\nimport { liveState } from './views-real-worker.js';\n" +
    "import { findItem } from '../shared/tree-actions.js';\n" +
    "viewsFixture.setLastActive = async (times) => (await liveState).update((draft) => {\n" +
    "  for (const [id, time] of times) findItem(draft, id).node.lastActiveAt = time;\n" +
    "});\n");
  return copy;
}

async function eventually(read, check) {
  const end = Date.now() + 12_000;
  do {
    const value = await read();
    if (check(value)) return value;
    await new Promise((resolve) => setTimeout(resolve, 40));
  } while (Date.now() < end);
  assert.fail('Timed out waiting for the synthetic view state.');
}

function modelId(panel, nativeId) {
  return eventually(() => panel.evaluate(async (id) => {
    const { reciprocityBindings } = await chrome.storage.session.get('reciprocityBindings');
    return new Map(reciprocityBindings?.tabs).get(id)?.id;
  }, nativeId), Boolean);
}

function action(panel, action) {
  return panel.evaluate((command) => new Promise((resolve, reject) => {
    const port = chrome.runtime.connect({ name: 'tree-panel' });
    let created;
    port.onMessage.addListener((reply) => {
      created ??= reply.rename;
      if (reply.done !== 1) return;
      port.disconnect();
      if (reply.error) reject(new Error(reply.error));
      else resolve(created);
    });
    port.postMessage({ action: command, ack: 1 });
  }), action);
}

async function openPanel(context, origin) {
  const panel = await context.newPage();
  await panel.goto(origin + panelPath);
  await panel.locator('#new-tree:enabled').waitFor();
  return panel;
}

browserTest('Windows views through the panel and the shared browser state', async () => {
  await withProfile(async (context, _browser, { restart }) => {
    const origin = await extensionHost(context, isArboraWorker);
    await context.route(site + '/**', (route) => {
      const url = new URL(route.request().url());
      const content = url.pathname === '/opener'
        ? '<title>Synthetic Opener</title><a href="/cross-lens">Cross Lens</a>'
        : '<title>Synthetic ' + (url.pathname === '/cross-lens' ? 'Cross Lens' : 'Duplicate Page') + '</title>';
      return route.fulfill({ contentType: 'text/html', body: content });
    });
    const panel = await openPanel(context, origin);
    await panel.setViewportSize({ width: 580, height: 970 });
    const worker = await arboraWorker(context);
    const view = (key, inPanel = panel) => inPanel.locator(`[data-tab-view="${key}"]`);
    const row = (id, key) => (key ? view(key) : panel.locator('#trees .cards')).locator(`[data-item-id="${id}"]`);
    const title = (id, key) => row(id, key).locator('.row-title');
    const header = (key) => view(key).locator('.section-header');
    const menu = panel.locator('.context-menu:not(.submenu):popover-open');
    const submenu = panel.locator('.context-menu.submenu:popover-open');
    const closed = panel.locator('.section-header', { hasText: 'Closed' });
    const active = () => panel.evaluate(async () => (await chrome.tabs.query({ active: true, currentWindow: true }))[0].id);
    const open = async (url, windowId) => {
      const tab = await panel.evaluate(({ url, windowId }) => chrome.tabs.create({ url, windowId, active: false }), { url, windowId });
      return { native: tab.id, id: await modelId(panel, tab.id) };
    };
    async function rightClick(locator) {
      await locator.click({ button: 'right' });
      await menu.waitFor();
    }
    const choose = (name) => menu.getByRole('button', { name, exact: true }).click();
    const readAll = async () => { await rightClick(header('unread')); await choose('Mark All as Read'); };
    const root = await panel.locator('.cards .row-tree').getAttribute('data-item-id');
    assert.equal(await panel.locator('[data-tab-view]').count(), 0); // VW-11
    assert.equal(await closed.locator('.count-pill').innerText(), '0');
    // #331: the window, Trees, Views and Closed start collapsed; these checks start from open sections.
    await expandAll(panel);

    const source = await context.newPage();
    await source.goto(site + '/opener');
    await source.getByRole('link', { name: 'Cross Lens' }).click({ modifiers: ['Control'] });
    const native = await eventually(() => panel.evaluate(async (url) => (await chrome.tabs.query({ url }))[0]?.id,
      site + '/cross-lens'), Number.isInteger);
    const linked = await modelId(panel, native);
    await panel.bringToFront();
    await title(linked, 'unread').waitFor(); // VW-01
    const waitForWeight = (locator, expected) => eventually(
      () => locator.evaluate((node) => getComputedStyle(node).fontWeight), (weight) => weight === expected,
    );
    await waitForWeight(title(linked), '600');
    await panel.evaluate(() => chrome.storage.local.set({ unreadInTrees: false }));
    await panel.waitForFunction(() => document.documentElement.dataset.unreadInTrees === 'false');
    await waitForWeight(title(linked), '400');
    await waitForWeight(title(linked, 'unread'), '600');
    await panel.evaluate(() => chrome.storage.local.set({ unreadInTrees: true }));

    const destination = await action(panel, { type: 'new-folder', id: root });
    await action(panel, { type: 'rename', id: destination, name: 'Synthetic Destination' });
    await action(panel, { type: 'drop', ids: [linked], target: destination, position: 'inside' });
    // #331: the new folder starts collapsed, so the tab is hidden in the Tree without a click.
    await title(linked).waitFor({ state: 'hidden' });
    await rightClick(title(linked, 'unread'));
    assert.deepEqual(await menu.locator('button').allTextContents(),
      ['Activate', 'Mark as Read', 'Show in Tree', 'Copy URL', 'Move to Folder', 'Close']);
    const activeBeforeReveal = await active();
    await choose('Show in Tree'); // VW-03
    await row(linked).and(panel.locator('.row-selected')).waitFor();
    await title(linked).waitFor();
    assert.equal(await active(), activeBeforeReveal);
    await title(linked, 'unread').dblclick();
    const editor = row(linked, 'unread').locator('input.inline-rename');
    await editor.waitFor();
    await editor.press('Escape');
    await row(linked, 'unread').waitFor({ state: 'detached' });
    await waitForWeight(title(linked), '400');
    await panel.bringToFront();

    const neverRead = await open(pageUrl('Synthetic Never Read'));
    const selected = await open(pageUrl('Synthetic Selection'));
    await title(neverRead.id, 'unread').waitFor();
    const selectionStart = await panel.locator('#trees .cards .row-tab.row-active').getAttribute('data-item-id');
    await title(neverRead.id, 'unread').click({ modifiers: ['Control'] });
    await title(selected.id).click({ modifiers: ['Control'] });
    // MS3 starts the selection with the active tab. Remove it without marking either unread tab as read.
    await title(selectionStart).click({ modifiers: ['Control'] });
    assert.equal(await row(selectionStart).evaluate((node) => node.classList.contains('row-selected')), false);
    assert.ok(await row(neverRead.id).evaluate((node) => node.classList.contains('row-selected')));
    await rightClick(title(neverRead.id, 'unread'));
    await panel.evaluate(() => chrome.storage.local.set({ closeThreshold: 1 }));
    await choose('Close 2 Tabs'); // VW-10 / CR2
    const closeTwo = panel.getByRole('dialog', { name: 'Close 2 tabs?' });
    await closeTwo.getByRole('button', { name: 'Cancel' }).click();
    await panel.evaluate(() => chrome.storage.local.set({ closeThreshold: 8 }));

    const draggable = await open(pageUrl('Synthetic View Drag'));
    await title(draggable.id, 'unread').waitFor();
    await title(draggable.id, 'unread').dragTo(row(destination));
    await panel.locator(`[data-children-of="${destination}"] > [data-item-id="${draggable.id}"]`).waitFor();
    await title(draggable.id).dragTo(title(selected.id, 'unread'));
    assert.equal(await panel.locator(`[data-children-of="${destination}"] > [data-item-id="${draggable.id}"]`).count(), 1);

    await rightClick(title(draggable.id, 'unread'));
    await choose('Mark as Read');
    await row(draggable.id, 'unread').waitFor({ state: 'detached' });
    await readAll();
    await view('unread').waitFor({ state: 'detached' });

    // VW-02: middle-clicking in Closed restores the same tab in the background as read.
    const activeBeforeRestore = await active();
    await rightClick(title(draggable.id));
    await choose('Close');
    const closedTab = panel.locator(`[data-closed-id="${draggable.id}"]`);
    // #331: its Closed group and path start collapsed.
    await reveal(panel, closedTab);
    await closedTab.locator('.row-title').click({ button: 'middle' });
    await row(draggable.id).waitFor();
    await closedTab.waitFor({ state: 'detached' });
    assert.equal(await active(), activeBeforeRestore);
    assert.equal(await row(draggable.id).evaluate((element) => element.classList.contains('row-unread')), false);
    assert.equal(await view('unread').count(), 0);

    // VW-02: Arbora's Duplicate creates a read tab, even when copying a background tab.
    await action(panel, { type: 'tab-command', command: { type: 'duplicate', ids: [neverRead.id] } });
    const duplicateOf = () => panel.locator('.cards .row-title', { hasText: 'Synthetic Never Read' }).count();
    await eventually(duplicateOf, (count) => count === 2);
    assert.equal(await view('unread').count(), 0);

    // DU1 (AD5): the same address (#part ignored) and the same title. data: pages carry their title in the
    // address, so a tab in a background window has it before it loads. `sameTitle` has the same title at
    // another address, so it is not a duplicate.
    const dupPage = pageUrl('Synthetic Duplicate Page');
    const first = await open(dupPage + '#top');
    const otherWindow = await panel.evaluate((url) => chrome.windows.create({ url, focused: false }), dupPage);
    const second = await modelId(panel, otherWindow.tabs[0].id);
    const slash = await open(dupPage + encodeURIComponent('<p>another address</p>'), otherWindow.id);
    // #331: each duplicate group starts collapsed.
    await reveal(panel, row(first.id, 'duplicate')); // VW-04
    await reveal(panel, row(second, 'duplicate'));
    assert.equal(await row(slash.id, 'duplicate').count(), 0);
    assert.match(await row(second, 'duplicate').locator('.row-path').innerText(), /^Window 2 › /);
    const group = view('duplicate').locator(`.section-subheader:has(+ div > [data-item-id="${first.id}"])`);
    assert.equal(await group.locator('.count-pill').innerText(), '2 tabs');
    await group.click();
    await row(first.id, 'duplicate').waitFor({ state: 'hidden' });
    await group.click();
    await row(first.id, 'duplicate').waitFor();

    const extra = await Promise.all(Array.from({ length: 8 }, (_, n) => open(dupPage + '#extra' + n)));
    for (const { id } of extra) await reveal(panel, row(id, 'duplicate'));
    const closedBefore = Number(await closed.locator('.count-pill').innerText());
    const keptTitle = await title(first.id, 'duplicate').textContent();
    await rightClick(title(first.id, 'duplicate'));
    await choose('Close Other Duplicates');
    const closeNine = panel.getByRole('dialog', { name: 'Close 9 other tabs?' });
    await closeNine.getByText(`This keeps "${keptTitle}" and closes the other tabs with the same address and title. You can restore them from Closed.`).waitFor();
    await closeNine.getByRole('button', { name: 'Close 9 Tabs' }).click();
    await row(first.id, 'duplicate').waitFor({ state: 'detached' });
    await row(first.id).waitFor();
    await eventually(() => closed.locator('.count-pill').innerText(), (count) => Number(count) === closedBefore + 9);
    await rightClick(header('duplicate'));
    assert.deepEqual(await menu.locator(':scope > button').allTextContents(), ['Views']);
    await panel.keyboard.press('Escape');
    // VW-06: a tab that moves to the same page (same address, #part aside, and title) joins a group.
    // Web pages in the main window, so both load and get their titles.
    // (In the test browser a routed page opened as a new tab keeps the host as its title, so both tabs are
    // navigated to the page instead.)
    const target = await open(site + '/cross-lens');
    const moved = await open(site + '/cross-lens');
    await panel.evaluate(({ id, url }) => chrome.tabs.update(id, { url }), { id: target.native, url: site + '/page?v=6' });
    await panel.evaluate(({ id, url }) => chrome.tabs.update(id, { url }), { id: moved.native, url: site + '/page?v=6#moved' });
    await reveal(panel, row(moved.id, 'duplicate'));
    await reveal(panel, row(target.id, 'duplicate'));
    assert.equal(await row(slash.id, 'duplicate').count(), 0, 'same title at another address is not a duplicate');
    // A duplicate of `first` in the other window, for the split-pair checks (#148) below.
    const partner = await open(dupPage + '#partner', otherWindow.id);
    await reveal(panel, row(partner.id, 'duplicate'));

    const lens = await open(pageUrl('Synthetic Saved Lens'));
    await panel.evaluate(async (title) => {
      const { createLiveState, createWindow, createTab } = await import('/src/shared/live-model.js');
      const { openSessionStore } = await import('/src/shared/session-store.js');
      const directory = await (await navigator.storage.getDirectory()).getDirectoryHandle('views-sessions', { create: true });
      const sessions = await openSessionStore();
      const passphrase = 'Synthetic Views setup';
      await sessions.setup(directory, { passphrase, repeat: passphrase, acknowledged: true });
      const state = createLiveState();
      const window = createWindow();
      window.trees[0].children.push(
        createTab({ url: 'about:blank', title }), createTab({ url: 'about:blank', title: 'Saved Only Canary' }),
      );
      state.windows.push(window);
      await sessions.saveNamed(state, { name: 'Synthetic Views Session' });
    }, 'Synthetic Saved Lens');
    const search = panel.locator('#search');
    await search.fill('saved lens');
    await row(lens.id, 'unread').waitFor();
    await view('duplicate').waitFor({ state: 'detached' });
    await search.fill('saved only canary');
    await panel.getByText('No tabs match').waitFor(); // SE-05
    await panel.evaluate(() => chrome.storage.local.set({ searchMode: 'list' }));
    await search.fill('saved lens');
    await panel.locator('.search-list .row').waitFor();
    assert.equal(await panel.locator('[data-tab-view]').count(), 0);
    await search.fill('');
    await panel.evaluate(() => chrome.storage.local.set({ searchMode: 'filter' }));

    const secondPanelPage = context.waitForEvent('page');
    await panel.evaluate(({ windowId, url }) => chrome.tabs.create({ windowId, url }), { windowId: otherWindow.id, url: origin + panelPath });
    const secondPanel = await secondPanelPage;
    await secondPanel.waitForURL(origin + panelPath);
    await view('duplicate', secondPanel).waitFor();
    await panel.bringToFront();
    await rightClick(closed);
    await choose('Views');
    await submenu.waitFor();
    const checkbox = (name) => submenu.getByRole('menuitemcheckbox', { name, exact: true });
    assert.deepEqual(await submenu.getByRole('menuitemcheckbox').allTextContents(),
      ['Other Windows', 'Unread Tabs', 'Duplicate Tabs', 'Inactive Tabs', 'Hibernated Tabs']);
    assert.equal(await submenu.getByRole('menuitemcheckbox', { checked: true }).count(), 5);
    assert.ok(await submenu.getByRole('button', { name: 'Synced Tabs' }).isDisabled()); // Disconnected Sync keeps this placeholder disabled; connected behavior is covered by SYNC-T02.
    assert.equal(await submenu.getByRole('menuitemcheckbox', { name: 'Synced Tabs', exact: true }).count(), 0);
    assert.equal(await panel.locator('[data-synced-tabs]').count(), 0);
    assert.equal(await submenu.getByText('Closed Tabs', { exact: true }).count(), 0); // RM-06
    await panel.keyboard.press('Escape');
    await panel.getByRole('button', { name: 'Search options' }).click();
    const searchOptions = panel.getByRole('menu');
    assert.equal(await searchOptions.getByRole('menuitemcheckbox', { name: 'Synced tabs', exact: true }).count(), 0);
    await panel.keyboard.press('Escape');
    await rightClick(closed);
    await choose('Views');
    await submenu.waitFor();
    await checkbox('Duplicate Tabs').click();
    await Promise.all([panel, secondPanel].map((p) => view('duplicate', p).waitFor({ state: 'detached' })));
    await rightClick(closed);
    await choose('Views');
    await checkbox('Other Windows').click();
    await Promise.all([panel, secondPanel].map((p) =>
      eventually(() => p.locator('[data-window-id]').count(), (count) => count === 1))); // RM-07
    assert.notEqual(await panel.locator('[data-window-id]').getAttribute('data-window-id'),
      await secondPanel.locator('[data-window-id]').getAttribute('data-window-id'));
    // SV3/VW3 (#148, owner decision): with Other Windows unticked, views list only this window's tabs.
    // This replaces the old assertion "Remote tabs continue to qualify for global views".
    assert.equal(await row(slash.id).count(), 0);
    const local = await open(pageUrl('Synthetic Local Unread'));
    const remote = await open(pageUrl('Synthetic Remote Unread'), otherWindow.id);
    await row(local.id, 'unread').waitFor();
    assert.equal(await row(remote.id, 'unread').count(), 0);
    assert.equal(await row(remote.id).count(), 0);
    // #148: a duplicate pair split across windows (first here, partner in the other window) is not shown with Other Windows unticked.
    await rightClick(closed);
    await choose('Views');
    await checkbox('Duplicate Tabs').click();
    await eventually(() => panel.locator('[data-window-id]').count(), (count) => count === 1);
    await row(local.id, 'unread').waitFor();
    // Other duplicates inside this window may still show; the split pair must not.
    assert.equal(await row(first.id, 'duplicate').count(), 0);
    assert.equal(await row(partner.id, 'duplicate').count(), 0);
    // #148: the same in filter-mode search.
    await search.fill('Synthetic Remote Unread');
    await panel.locator('.section-header', { hasText: 'Closed' }).waitFor();
    assert.equal(await panel.locator('[data-tab-view]').count(), 0);
    await search.fill('');
    // Ticked again, the split pair and the remote tab show.
    await rightClick(closed);
    await choose('Views');
    await checkbox('Other Windows').click();
    await reveal(panel, row(first.id, 'duplicate'));
    await reveal(panel, row(partner.id, 'duplicate'));
    await row(remote.id, 'unread').waitFor();
    // UN5: with Other Windows ticked, Show in Tree for another window's tab works without the message.
    await rightClick(title(remote.id, 'unread'));
    await choose('Show in Tree');
    await row(remote.id).waitFor();
    assert.equal(await panel.locator('.message-bar').getByText('Turn on Other Windows to show this tab in its Tree.').count(), 0);
    await rightClick(closed);
    await choose('Views');
    await checkbox('Other Windows').click();
    await eventually(() => panel.locator('[data-window-id]').count(), (count) => count === 1);
    await row(remote.id, 'unread').waitFor({ state: 'detached' });
    await rightClick(closed);
    await choose('Views');
    await checkbox('Duplicate Tabs').click();
    await view('duplicate').waitFor({ state: 'detached' });

    // Full profile restart with the already-open synthetic URLs restored.
    // In the panel's own window: Other Windows is off here, so a tab landing in the other window would be hidden.
    const panelWindow = await panel.evaluate(async () => (await chrome.windows.getCurrent()).id);
    const oldest = await open(pageUrl('Synthetic Oldest'), panelWindow);
    const old = await open(pageUrl('Synthetic Old'), panelWindow);
    const now = Date.now();
    const times = [[oldest.id, now - 3 * day - 60_000], [old.id, now - 2 * day - 60_000]];
    await worker.evaluate((times) => viewsFixture.setLastActive(times), times);
    await panel.evaluate((time) => { Date.now = () => time; }, now);
    await panel.evaluate(() => chrome.storage.local.set({ inactiveDays: 1 }));
    // A late tab update in the background can still replace the fixture's times with the browser's own
    // last-accessed time (seen with several pages loading), so set them again until both tabs show.
    await eventually(async () => {
      if (await row(old.id, 'inactive').count() && await row(oldest.id, 'inactive').count()) return true;
      await worker.evaluate((times) => viewsFixture.setLastActive(times), times);
      return false;
    }, Boolean);
    await row(old.id, 'inactive').waitFor();
    assert.deepEqual(await view('inactive').locator('.row-age').allTextContents(), ['3 d', '2 d']); // VW-07
    await rightClick(title(oldest.id, 'inactive'));
    await choose('Hibernate');
    await row(oldest.id, 'inactive').waitFor({ state: 'detached' });
    await row(oldest.id, 'hibernated').waitFor();
    await rightClick(header('inactive'));
    await choose('Hibernate All');
    await view('inactive').waitFor({ state: 'detached' }); // VW-08
    const activeBeforeWake = await active();
    await rightClick(title(old.id, 'hibernated'));
    await choose('Wake');
    await row(old.id, 'inactive').waitFor();
    assert.equal(await active(), activeBeforeWake);
    assert.ok(await worker.evaluate((nativeId) => viewsFixture.changes.some(([kind, id]) =>
      kind === 'reload' && id === nativeId), old.native));
    const extraCold = await Promise.all(Array.from({ length: 24 }, (_, n) => open(pageUrl('Synthetic Cold ' + n))));
    await worker.evaluate((ids) => ids.forEach((id) => viewsFixture.setDiscarded(id, true)),
      extraCold.map(({ native: id }) => id));
    await eventually(() => header('hibernated').locator('.count-pill').innerText(), (count) => count === '25');
    assert.deepEqual(await panel.locator('#trees > [data-tab-view], #trees > .panel-section').evaluateAll((sections) =>
      sections.filter((section) => section.dataset.tabView || section.querySelector('.section-title')?.textContent === 'Closed')
        .map((section) => section.dataset.tabView || 'closed')), ['unread', 'inactive', 'hibernated', 'closed']);
    await rightClick(header('hibernated'));
    await choose('Wake All');
    const wake = panel.getByRole('dialog', { name: 'Wake 25 tabs?' });
    // #20: the shared tab confirmation states the action and the count, with Cancel and "Wake 25 Tabs".
    await wake.waitFor();
    await wake.getByRole('button', { name: 'Wake 25 Tabs' }).click();
    await view('hibernated').waitFor({ state: 'detached' }); // VW-09
    assert.equal(await active(), activeBeforeWake);
    await panel.evaluate(async (ids) => {
      const own = (await chrome.tabs.getCurrent()).id;
      const closing = (await chrome.tabs.query({ currentWindow: true })).filter(({ id }) => id !== own && !ids.includes(id));
      await chrome.tabs.remove(closing.map(({ id }) => id));
    }, [old.native, oldest.native, first.native]);
    await row(lens.id).waitFor({ state: 'detached' });
    await header('unread').click();
    await row(old.id, 'unread').waitFor({ state: 'hidden' });
    await eventually(() => panel.evaluate(async () => {
      const { openLiveState } = await import('/src/shared/live-state.js');
      return (await openLiveState()).snapshot().viewExpanded.unread;
    }),
      (expanded) => expanded === false);

    // Playwright routes belong to the current context. Keep restored tabs on local synthetic URLs.
    await panel.evaluate(async (site) => {
      const tabs = await chrome.tabs.query({});
      await Promise.all(tabs.filter((tab) => (tab.pendingUrl || tab.url)?.startsWith(site + '/'))
        .map((tab) => chrome.tabs.update(tab.id, { url: 'about:blank#synthetic-duplicate' })));
    }, site);
    await panel.waitForFunction(async (site) => (await chrome.tabs.query({}))
      .every((tab) => !tab.url?.startsWith(site + '/')), site);
    context = await restart();
    // Both windows restore a panel, in no fixed page order. With Other Windows unticked (#148) the views
    // list only the panel's own window, so check the panel restored next to the Synthetic Old tab.
    const holdsOld = async (page) => {
      await page.locator('#new-tree:enabled').waitFor();
      return page.evaluate(async (url) => (await chrome.tabs.query({ currentWindow: true }))
        .some((tab) => tab.url === url), pageUrl('Synthetic Old'));
    };
    let restored;
    for (const page of context.pages().filter((page) => page.url() === origin + panelPath)) {
      if (await holdsOld(page)) {
        restored = page;
        break;
      }
    }
    restored ??= await openPanel(context, origin);
    await restored.locator('#new-tree:enabled').waitFor();
    await restored.locator(`[data-tab-view="inactive"] [data-item-id="${old.id}"] .row-age`).waitFor();
    assert.equal(await restored.locator(`[data-tab-view="inactive"] [data-item-id="${old.id}"] .row-age`).innerText(), '2 d');
    await view('unread', restored).locator('.section-header[aria-expanded="false"]').waitFor();
    assert.equal(await view('unread', restored).locator(`[data-item-id="${old.id}"]`).count(), 1); // VW-12
    assert.equal(await view('duplicate', restored).count(), 0);
    assert.equal(await restored.evaluate(async () => (await chrome.storage.local.get('views')).views.duplicate), false);
    assert.equal(await restored.locator('[data-window-id]').count(), 1);
  }, fixtureExtension, { restoreLastSession: true });
});
