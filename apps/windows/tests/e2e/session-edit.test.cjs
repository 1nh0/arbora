'use strict';

const assert = require('node:assert/strict');
const { browserTest, isArboraWorker, withExtension } = require('./harness.cjs');

const passphrase = 'Synthetic edit passphrase';
const panelPath = '/src/panel/panel.html';
const url = (marker) => 'about:blank#synthetic-' + marker;

async function until(read, ready, message) {
  const deadline = Date.now() + 12_000;
  do {
    const result = await read();
    if (ready(result)) return result;
    await new Promise((resolve) => setTimeout(resolve, 50));
  } while (Date.now() < deadline);
  assert.fail(message);
}

// The synthetic session: Window 1 has Alpha and Beta in its Default Tree and a Tree "Synthetic Work" with
// "Synthetic Folder" (Gamma, Delta) and Epsilon; Window 2 has Zeta.
function createFixture({ passphrase, markers }) {
  return (async () => {
    const { openSessionStore } = await import('/src/shared/session-store.js');
    const { createFolder, createLiveState, createTab, createTree, createWindow } = await import('/src/shared/live-model.js');
    const store = await openSessionStore();
    try {
      const directory = await (await navigator.storage.getDirectory()).getDirectoryHandle('synthetic-sessions', { create: true });
      await store.setup(directory, { passphrase, repeat: passphrase, acknowledged: true });
      const state = createLiveState();
      const tab = (name) => createTab({ url: markers[name], title: 'Synthetic ' + name });
      const first = createWindow();
      first.trees[0].children.push(tab('Alpha'), tab('Beta'));
      const work = createTree('Synthetic Work');
      work.color = '#345678';
      const folder = createFolder('Synthetic Folder');
      folder.children.push(tab('Gamma'), tab('Delta'));
      work.children.push(folder, tab('Epsilon'));
      first.trees.push(work);
      first.active = first.trees[0].children[0].id;
      const second = createWindow();
      second.trees[0].children.push(tab('Zeta'));
      state.windows.push(first, second);
      // #331: new windows, Trees and folders start collapsed; this session was saved with them open.
      const open = (node) => { node.expanded = true; (node.trees ?? node.children ?? []).forEach(open); };
      state.windows.forEach(open);
      return await store.saveNamed(state, { name: 'Synthetic Edit' });
    } finally {
      store.close();
    }
  })();
}

const readFile = (page, filename) => page.evaluate(async (filename) => {
  const { openSessionStore } = await import('/src/shared/session-store.js');
  const store = await openSessionStore();
  try {
    return await store.readListedSession(filename);
  } finally {
    store.close();
  }
}, filename);

function tabsOf(document) {
  const tabs = [];
  (function visit(nodes) {
    for (const node of nodes) {
      if (node.kind === 'tab') tabs.push(node);
      else visit(node.children);
    }
  })(document.trees.windows.flatMap(({ trees }) => trees));
  return tabs;
}

browserTest('SM-11, SM-12 and SM-14: Edit view edits, saves, cancels on close, and excluded tabs stay closed', async (t) => {
  await withExtension(async ({ browser, context, panel: firstPanel, worker: firstWorker, origin, installSettings }) => {
    await installSettings.close();
    let panel = firstPanel;
    let worker = firstWorker;
    const names = ['Alpha', 'Beta', 'Gamma', 'Delta', 'Epsilon', 'Zeta'];
    const markers = Object.fromEntries(names.map((name) => [name, url(name.toLowerCase())]));
    const filename = await panel.evaluate(createFixture, { passphrase, markers });
    const ui = (page) => {
      const editor = page.locator('#session-editor');
      return {
        editor,
        row: (name) => editor.locator('.row', { has: page.locator('.row-title', { hasText: new RegExp('^' + name + '$') }) }),
        session: page.locator('#sessions .session-entry').filter({ has: page.getByText('Synthetic Edit', { exact: true }) }),
        menu: page.locator('.context-menu'),
        sessions: page.getByRole('button', { name: 'Session Management' }),
        edit: page.getByRole('button', { name: 'Edit Session' }),
        back: page.getByRole('button', { name: 'Back' }),
      };
    };
    async function choose(page, target, label, role = 'button') {
      await target.click({ button: 'right' });
      await page.locator('.context-menu').getByRole(role, { name: label, exact: true }).click();
    }
    async function openEditor(page, { fresh = false } = {}) {
      const { sessions, session, edit, editor } = ui(page);
      await sessions.click();
      await session.waitFor();
      if (fresh) assert.equal(await edit.isDisabled(), true, 'PN1: greyed until one session is selected');
      await session.click();
      await edit.click();
      await editor.locator('.row-tab').first().waitFor();
    }
    const original = await readFile(panel, filename);

    await t.test('ED1-ED3: ✎ opens the Edit view over the whole panel, with the session tree and its windows', async () => {
      const { editor, back, row } = ui(panel);
      await openEditor(panel, { fresh: true });
      assert.equal(await panel.locator('.header-bar').isVisible(), false, 'ED1: the normal header is not shown');
      assert.equal(await panel.locator('.session-tools').isVisible(), false, 'ED1: the session top bar is not shown');
      assert.equal(await panel.locator('#trees').isVisible(), false, 'ED13: the Trees are not shown');
      assert.equal(await panel.locator('#edit-title').textContent(), 'Edit "Synthetic Edit"');
      assert.equal(await back.getAttribute('title'), 'Back');
      assert.equal(await panel.locator('.edit-bar').getByRole('button').count(), 1, 'ED2: no × close button');
      assert.deepEqual(await editor.locator('.section-header .section-title').allTextContents(), ['Window 1', 'Window 2']);
      assert.equal(await row('Synthetic Work').locator('.count-pill').textContent(), '3');
      // ED2: the Tree search rules: every word must match, the path to each match expands.
      await row('Synthetic Folder').locator('.triangle').click();
      assert.equal(await row('Synthetic Gamma').isVisible(), false);
      await panel.getByRole('searchbox', { name: 'Search this session' }).fill('gamma synthetic');
      await row('Synthetic Gamma').waitFor();
      assert.equal(await row('Synthetic Alpha').count(), 0);
      await panel.getByRole('searchbox', { name: 'Search this session' }).fill('');
      await row('Synthetic Alpha').waitFor();
      assert.equal(await row('Synthetic Gamma').isVisible(), true, 'SE3: clearing keeps the expanded path');
      // No changes yet: ‹ back returns to the list straight away.
      await back.click();
      await ui(panel).session.waitFor();
      assert.equal(await panel.getByRole('dialog').count(), 0);
    });

    await t.test('#163 ED4 / ED5 / ED9: Move to Folder moves tabs and folders only in the draft', async () => {
      const { row, back } = ui(panel);
      const editor = panel.locator('#session-editor');
      const picker = panel.locator('.move-picker');
      const move = picker.getByRole('button', { name: 'Move', exact: true });
      const pickerRow = (name) => picker.getByRole('button', { name, exact: true });

      await openEditor(panel);
      await choose(panel, row('Synthetic Alpha'), 'Move to Folder');
      assert.deepEqual(await picker.locator('.section-title').allTextContents(), ['Window 1', 'Window 2']);
      await pickerRow('Synthetic Folder').click();
      await picker.getByRole('button', { name: 'New folder here' }).click();
      await picker.locator('.inline-rename').fill('Synthetic Destination');
      await picker.locator('.inline-rename').press('Enter');
      await move.click();
      const destination = await row('Synthetic Destination').getAttribute('data-item-id');
      // #331: the new folder starts collapsed; open it to see what moved into it.
      const destinationToggle = row('Synthetic Destination').locator('.triangle');
      if (await destinationToggle.getAttribute('aria-expanded') === 'false') await destinationToggle.click();
      await editor.locator(`[data-children-of="${destination}"]`).getByText('Synthetic Alpha', { exact: true }).waitFor();

      await choose(panel, row('Synthetic Folder'), 'Move to Folder');
      assert.equal(await pickerRow('Synthetic Destination').isDisabled(), true);
      assert.equal(await move.isDisabled(), true, 'a folder cannot move into its own descendant');
      await picker.locator('.panel-section').filter({ has: panel.getByText('Window 2', { exact: true }) })
        .getByRole('button', { name: 'Default', exact: true }).click();
      await move.click();
      await editor.locator('.panel-section').filter({ has: panel.getByText('Window 2', { exact: true }) })
        .getByText('Synthetic Destination', { exact: true }).waitFor();
      assert.deepEqual(await readFile(panel, filename), original);
      const liveTabs = await worker.evaluate(() => chrome.tabs.query({}));
      assert.ok(liveTabs.every((tab) => !Object.values(markers).includes(tab.url)));

      await back.click();
      await panel.getByRole('dialog', { name: 'Save Session Changes?' }).getByRole('button', { name: 'Cancel' }).click();
      await ui(panel).session.waitFor();
      assert.deepEqual(await readFile(panel, filename), original);
    });

    await t.test('SM-11: rename, exclude 3 tabs, delete one, move; ‹ back asks; Save keeps date created', async () => {
      const { row, menu, back } = ui(panel);
      await openEditor(panel);
      await choose(panel, row('Synthetic Alpha'), 'Rename');
      await panel.locator('.inline-rename').fill('Synthetic Renamed');
      await panel.locator('.inline-rename').press('Enter');
      await row('Synthetic Renamed').waitFor();
      for (const name of ['Synthetic Beta', 'Synthetic Gamma', 'Synthetic Epsilon']) {
        await row(name).click({ button: 'right' });
        assert.equal(await menu.getByRole('button', { name: 'Delete' }).count(), 0, 'ED7: Delete only on excluded tabs');
        await menu.getByRole('menuitemcheckbox', { name: 'Excluded' }).click();
        assert.match(await row(name).getAttribute('class'), /row-excluded/);
        assert.equal(await row(name).locator('.row-title').evaluate((title) => getComputedStyle(title).textDecorationLine), 'line-through');
      }
      // ED7: the tick is shown; clicking it again includes the tab back.
      await row('Synthetic Delta').click({ button: 'right' });
      await menu.getByRole('menuitemcheckbox', { name: 'Excluded' }).click();
      await row('Synthetic Delta').click({ button: 'right' });
      assert.equal(await menu.getByRole('menuitemcheckbox', { name: 'Excluded' }).getAttribute('aria-checked'), 'true');
      await menu.getByRole('menuitemcheckbox', { name: 'Excluded' }).click();
      assert.doesNotMatch(await row('Synthetic Delta').getAttribute('class'), /row-excluded/);
      await choose(panel, row('Synthetic Beta'), 'Delete');
      await row('Synthetic Beta').waitFor({ state: 'detached' });
      // ED4: drag inside the Edit view's own tree (DD): Zeta into Synthetic Folder.
      const folder = row('Synthetic Folder');
      const box = await folder.boundingBox();
      await row('Synthetic Zeta').locator('.row-title').dragTo(folder, { targetPosition: { x: box.width / 2, y: box.height / 2 } });
      await panel.waitForFunction(() => [...document.querySelectorAll('#session-editor [data-children-of] .row-title')]
        .some((title) => title.textContent === 'Synthetic Zeta'));
      const unchanged = await readFile(panel, filename);
      assert.deepEqual(unchanged.trees, original.trees, 'ED4: nothing is written before saving');

      await back.click();
      const dialog = panel.getByRole('dialog', { name: 'Save Session Changes?' });
      await dialog.getByText('3 tabs excluded - 1 tab deleted', { exact: true }).waitFor();
      assert.deepEqual(await dialog.getByRole('button').allTextContents(), ['Save', 'Cancel', 'Continue Editing']);
      assert.match(await dialog.getByRole('button', { name: 'Save' }).getAttribute('class'), /action/);
      await dialog.getByRole('button', { name: 'Continue Editing' }).click();
      await row('Synthetic Renamed').waitFor();
      await back.click();
      await dialog.getByRole('button', { name: 'Save' }).click();
      await ui(panel).session.waitFor();
      const saved = await readFile(panel, filename);
      assert.equal(saved.info.created, original.info.created, 'ED6: date created kept');
      assert.ok(saved.info.modified > original.info.modified, 'ED6: date modified updated');
      assert.equal(saved.info.sessionId, original.info.sessionId);
      const tabs = new Map(tabsOf(saved).map((tab) => [tab.title, tab]));
      assert.equal(tabs.get('Synthetic Alpha').customName, 'Synthetic Renamed');
      assert.equal(tabs.has('Synthetic Beta'), false);
      assert.deepEqual(['Gamma', 'Delta', 'Epsilon', 'Zeta'].map((name) => tabs.get('Synthetic ' + name).excluded), [true, false, true, false]);
      assert.deepEqual(saved.trees.windows[0].trees[1].children[0].children.map(({ title }) => title),
        ['Synthetic Zeta', 'Synthetic Gamma', 'Synthetic Delta'], 'DD: a tab dropped into a folder goes after its subfolders');
      assert.equal(saved.info.summary.tabs, 5);
    });

    let savedOnce;
    await t.test('SM-14 / ED10: closing the panel with unsaved changes cancels the edit; it reopens normally', async () => {
      savedOnce = await readFile(panel, filename);
      const { row, menu } = ui(panel);
      await openEditor(panel);
      await row('Synthetic Delta').click({ button: 'right' });
      await menu.getByRole('menuitemcheckbox', { name: 'Excluded' }).click();
      await panel.close();
      panel = await context.newPage();
      await panel.goto(origin + panelPath);
      await panel.getByRole('button', { name: 'New Tree', exact: true }).waitFor();
      assert.equal(await panel.getByRole('button', { name: 'Tree Management' }).getAttribute('aria-pressed'), 'true');
      assert.equal(await panel.locator('.edit-bar').isVisible(), false);
      assert.equal(await panel.locator('.header-bar').isVisible(), true);
      assert.deepEqual(await readFile(panel, filename), savedOnce, 'the changes were not saved');
      await ui(panel).sessions.click();
      await ui(panel).session.click();
      assert.equal(await panel.locator('#session-edit-note').isVisible(), false, 'ED11: the lock ended with the panel');
      assert.equal(await ui(panel).edit.isDisabled(), false);
    });

    await t.test('SM-12 / ED7 / NS5: excluded tabs are not opened and stay struck through in the Edit view', async () => {
      await worker.evaluate((browser) => {
        // The Playwright Chromium build on Windows can crash in native discard (see session-replacement.test.cjs).
        if (browser === 'vivaldi') return;
        chrome.tabs.discard = async (id) => ({ ...await chrome.tabs.get(id), discarded: true });
      }, browser);
      await ui(panel).session.dblclick();
      const confirm = panel.getByRole('dialog', { name: 'Replace all open windows with Synthetic Edit?', exact: true });
      const closed = panel.waitForEvent('close', { timeout: 12_000 });
      await confirm.getByRole('button', { name: 'Replace' }).click({ noWaitAfter: true });
      await closed;
      worker = context.serviceWorkers().find(isArboraWorker) ?? worker;
      // Zeta was moved into Window 1, so Window 2 opens with only its blank tab (NS5); Gamma and Epsilon are excluded.
      const expected = ['about:blank', markers.Alpha, markers.Delta, markers.Zeta].sort();
      const urls = (list) => list.flatMap(({ tabs }) => tabs.map((tab) => tab.pendingUrl || tab.url)).sort();
      let last = [];
      const windows = await until(async () => (last = await worker.evaluate(() => chrome.windows.getAll({ populate: true, windowTypes: ['normal'] }))),
        (list) => list.length === 2 && JSON.stringify(urls(list)) === JSON.stringify(expected),
        'The session should open in two windows without its excluded tabs.').catch((error) => {
        throw new Error(`${error.message} Last seen: ${JSON.stringify(last.map(({ tabs }) => tabs.map((tab) => tab.pendingUrl || tab.url)))}`);
      });
      const opened = urls(windows);
      const firstWindow = windows.find(({ tabs }) => tabs.length === 3);
      assert.deepEqual(firstWindow.tabs.map((tab) => tab.pendingUrl || tab.url), [markers.Alpha, markers.Zeta, markers.Delta]);
      const known = new Set(context.pages());
      await worker.evaluate(({ windowId, url }) => chrome.tabs.create({ windowId, url }), { windowId: firstWindow.id, url: origin + panelPath });
      panel = await until(async () => context.pages().find((p) => p.url().startsWith(origin + panelPath) && !known.has(p)), Boolean,
        'The panel page should open.');
      await panel.waitForURL(origin + panelPath);
      await panel.getByRole('button', { name: 'New Tree', exact: true }).waitFor();
      const { row } = ui(panel);
      await openEditor(panel);
      for (const name of ['Synthetic Gamma', 'Synthetic Epsilon']) assert.match(await row(name).getAttribute('class'), /row-excluded/);
      assert.doesNotMatch(await row('Synthetic Delta').getAttribute('class'), /row-excluded/);
      await ui(panel).back.click();
      t.diagnostic(`SM-12 in ${browser}: ${opened.length} tabs opened (one is the emptied window's blank tab); the 2 excluded tabs stayed in the file.`);
    });
  });
});
