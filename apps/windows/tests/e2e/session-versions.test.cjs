'use strict';

const assert = require('node:assert/strict');
const { browserTest, withExtension } = require('./harness.cjs');

const passphrase = 'Synthetic versions passphrase';
const panelPath = '/src/panel/panel.html';
// Synthetic pages with their own title, so the live tabs read like the saved ones (no network involved).
const url = (marker) => 'data:text/html,' + encodeURIComponent(`<title>Synthetic ${marker[0].toUpperCase() + marker.slice(1)}</title>`);

async function until(read, ready, message) {
  const deadline = Date.now() + 12_000;
  do {
    const result = await read();
    if (ready(result)) return result;
    await new Promise((resolve) => setTimeout(resolve, 50));
  } while (Date.now() < deadline);
  assert.fail(message);
}

// Store calls in the panel page (extension pages allow no eval, so each call is spelled out).
const listed = (page) => page.evaluate(async () => {
  const { openSessionStore } = await import('/src/shared/session-store.js');
  const sessions = await openSessionStore();
  try {
    return (await sessions.checkFolder()).sessions.filter(({ info }) => info.fileType === 'named');
  } finally {
    sessions.close();
  }
});
const renameRefusal = (page, filename) => page.evaluate(async (filename) => {
  const { openSessionStore } = await import('/src/shared/session-store.js');
  const sessions = await openSessionStore();
  try {
    return await sessions.rename(filename, 'Synthetic Version Name').then(() => null, (error) => error.message);
  } finally {
    sessions.close();
  }
}, filename);

browserTest('SM-13 and SM-15: versions under their parent, Show only changes, one Edit view at a time', async (t) => {
  await withExtension(async ({ context, panel, worker, origin, installSettings }) => {
    await installSettings.close();
    const markers = { one: url('one'), two: url('two'), three: url('three'), added: url('added') };
    await panel.evaluate(async ({ passphrase, markers }) => {
      const { openSessionStore } = await import('/src/shared/session-store.js');
      const { createLiveState, createTab, createTree, createWindow } = await import('/src/shared/live-model.js');
      const sessions = await openSessionStore();
      try {
        const directory = await (await navigator.storage.getDirectory()).getDirectoryHandle('synthetic-sessions', { create: true });
        await sessions.setup(directory, { passphrase, repeat: passphrase, acknowledged: true });
        const state = createLiveState();
        const window = createWindow();
        window.trees[0].children.push(createTab({ url: markers.one, title: 'Synthetic One' }),
          createTab({ url: markers.two, title: 'Synthetic Two' }));
        const work = createTree('Synthetic Work');
        work.children.push(createTab({ url: markers.three, title: 'Synthetic Three' }));
        window.trees.push(work);
        state.windows.push(window);
        // #331: a new window and Trees start collapsed; this session was saved with them open.
        window.expanded = true;
        for (const tree of window.trees) tree.expanded = true;
        await sessions.saveNamed(state, { name: 'Synthetic Parent' });
      } finally {
        sessions.close();
      }
    }, { passphrase, markers });
    // What is open now: One and Two (as in the parent) and one tab the parent doesn't have.
    await worker.evaluate(async (markers) => {
      for (const url of [markers.one, markers.two, markers.added]) await chrome.tabs.create({ url, active: false });
    }, markers);
    const ui = (page) => ({
      session: (name) => page.locator('#sessions .session-entry').filter({ has: page.getByText(name, { exact: true }) }),
      row: (name) => page.locator('#session-editor .row', { has: page.locator('.row-title', { hasText: new RegExp('^' + name + '$') }) }),
      menu: page.locator('.context-menu'),
      sessions: page.getByRole('button', { name: 'Session Management' }),
      back: page.getByRole('button', { name: 'Back' }),
    });
    const { session, row, menu, back } = ui(panel);
    async function choose(page, target, label) {
      await target.click({ button: 'right' });
      await page.locator('.context-menu').getByRole('button', { name: label, exact: true }).click();
    }
    // Each subtest leaves no Edit view open (and so no ED11 lock held), also when it fails.
    async function leaveEditor(page) {
      if (page.isClosed()) return;
      await page.keyboard.press('Escape').catch(() => {});
      const bar = page.locator('.edit-bar');
      if (!await bar.isVisible()) return;
      await page.getByRole('button', { name: 'Back' }).click();
      const dialog = page.getByRole('dialog', { name: 'Save Session Changes?' });
      await Promise.race([bar.waitFor({ state: 'hidden' }), dialog.waitFor()]);
      if (await dialog.isVisible()) await dialog.getByRole('button', { name: 'Cancel' }).click();
      await bar.waitFor({ state: 'hidden' });
    }
    const isolated = (name, run) => t.test(name, async (context) => {
      try {
        await run(context);
      } finally {
        await leaveEditor(panel);
      }
    });
    const liveState = () => worker.evaluate(() => new Promise((resolve, reject) => {
      const db = indexedDB.open('arbora');
      db.onerror = () => reject(db.error);
      db.onsuccess = () => {
        const request = db.result.transaction('live-state').objectStore('live-state').get('current');
        request.onsuccess = () => { db.result.close(); resolve(request.result); };
      };
    }));
    const liveTabs = (state) => {
      const found = [];
      (function visit(nodes) {
        for (const node of nodes) node.kind === 'tab' ? found.push(node) : visit(node.children);
      })((state?.windows ?? []).flatMap(({ trees }) => trees));
      return found;
    };
    // Save New Version… saves the live state: wait until it holds the three pages with their titles.
    await until(liveState, (state) => ['One', 'Two', 'Added'].every((name) =>
      liveTabs(state).some(({ title }) => title === 'Synthetic ' + name)), 'The synthetic tabs should load with their titles.');
    await ui(panel).sessions.click();
    await session('Synthetic Parent').waitFor();
    let parent;
    let version;

    await t.test('SM-15 / VR2 / VR3: Save New Version… lists a version under the parent with its change line', async () => {
      await session('Synthetic Parent').click({ button: 'right' });
      assert.ok((await menu.getByRole('button').allTextContents()).includes('Save New Version…'));
      await menu.getByRole('button', { name: 'Save New Version…' }).click();
      const files = await until(() => listed(panel), (list) => list.length === 2, 'The version should be saved.');
      parent = files.find(({ info }) => info.parentId === null);
      version = files.find(({ info }) => info.parentId === parent.info.sessionId);
      assert.equal(version.info.name, 'Synthetic Parent');
      assert.equal(version.info.scope, 'full');
      const versionRow = panel.locator(`[data-session-file="${version.filename}"]`);
      await versionRow.waitFor();
      assert.equal(await versionRow.locator('strong').count(), 0, 'VR2: a version shows no name');
      assert.equal(await panel.locator(`[data-session-file="${parent.filename}"] .session-version-toggle`).getAttribute('aria-expanded'), 'true');
      const line = await until(() => versionRow.locator('.session-changes').textContent(), (text) => /tab/.test(text),
        'VR3: the version shows its change line.');
      assert.match(line, /^\+\d+ tabs? · −1 tab · \d+ Trees? changed$/);
      t.diagnostic(`VR3 line: ${line}`);
      // VR2: only the parent has versions; a version's menu has no Save New Version… and no Rename.
      await versionRow.click({ button: 'right' });
      const labels = await menu.getByRole('button').allTextContents();
      assert.ok(!labels.includes('Save New Version…') && !labels.includes('Rename'));
      await panel.keyboard.press('Escape');
    });

    await isolated('ED8: Show only changes in the version’s Edit view', async () => {
      const versionRow = panel.locator(`[data-session-file="${version.filename}"]`);
      await choose(panel, versionRow, 'Edit / View Contents');
      await row('Synthetic One').waitFor().catch(async (error) => {
        t.diagnostic('Edit view rows: ' + JSON.stringify(await panel.locator('#session-editor .row-title').allTextContents()));
        throw error;
      });
      const option = panel.getByRole('checkbox', { name: 'Show only changes' });
      assert.equal(await option.isChecked(), false);
      await option.check();
      await row('Synthetic Three').waitFor();
      assert.equal(await row('Synthetic One').count(), 0, 'unchanged rows are hidden');
      assert.equal(await row('Synthetic Three').getAttribute('data-change'), 'removed');
      assert.equal(await row('Synthetic Three').locator('.row-title').evaluate((title) => getComputedStyle(title).textDecorationLine), 'line-through');
      const added = panel.locator('#session-editor .row[data-change="added"]');
      assert.ok(await added.count() >= 1);
      assert.equal(await added.first().locator('.row-mark').textContent(), '+');
      await option.uncheck();
      await row('Synthetic One').waitFor();
      assert.equal(await row('Synthetic Three').count(), 0);
      await back.click();
      await session('Synthetic Parent').waitFor();
      // ED8 is only for versions: the parent's Edit view has no checkbox.
      await choose(panel, session('Synthetic Parent'), 'Edit / View Contents');
      await row('Synthetic Three').waitFor();
      assert.equal(await option.isVisible(), false);
    });

    await isolated('ED5 / ED9: Open Link opens just that tab; New Window opens a Tree with its tabs in a new window', async () => {
      const submenu = panel.locator('.context-menu.submenu:popover-open');
      const links = () => worker.evaluate(async (marker) => (await chrome.tabs.query({}))
        .filter((tab) => (tab.pendingUrl || tab.url) === marker), markers.three);
      await choose(panel, session('Synthetic Parent'), 'Edit / View Contents');
      await row('Synthetic Three').waitFor();
      const before = await links();
      const windows = (await worker.evaluate(() => chrome.windows.getAll({ windowTypes: ['normal'] }))).length;
      await row('Synthetic Three').click({ button: 'right' });
      await menu.getByRole('button', { name: 'Open Link', exact: true }).click();
      await submenu.getByRole('button', { name: 'Open Link in Background Tab', exact: true }).click();
      const background = await until(links, (tabs) => tabs.length === before.length + 1, 'Open Link opens the tab.');
      assert.equal(background.find(({ id }) => !before.some((tab) => tab.id === id)).active, false);
      await row('Synthetic Three').locator('.row-title').press('Shift+F10');
      await panel.keyboard.press('l');
      await submenu.getByRole('button', { name: 'Open Link in New Tab', exact: true }).waitFor();
      await panel.keyboard.press('n');
      const foreground = await until(links, (tabs) => tabs.length === background.length + 1, 'Open Link opens another tab.');
      assert.equal(foreground.find(({ id }) => !background.some((tab) => tab.id === id)).active, true);
      await panel.bringToFront();
      await choose(panel, row('Synthetic Work'), 'New Window');
      const opened = await until(() => worker.evaluate(() => chrome.windows.getAll({ populate: true, windowTypes: ['normal'] })),
        (list) => list.length === windows + 1 && list.at(-1).tabs.length === 1 &&
          (list.at(-1).tabs[0].pendingUrl || list.at(-1).tabs[0].url) === markers.three,
        'New Window opens one window with the Tree tab (its blank first tab is closed).');
      assert.equal(opened.at(-1).tabs[0].active, true);
      const live = await until(liveState, (state) => state?.windows.some(({ trees }) => trees.some(({ name, children }) => name === 'Synthetic Work' &&
        JSON.stringify(children.map(({ url }) => url)) === JSON.stringify([markers.three]))),
      'The new window has the Tree with its own name and only its own tab.');
      const window = live.windows.find(({ trees }) => trees.some(({ name }) => name === 'Synthetic Work'));
      assert.equal(window.trees[0].isDefault, true, 'DT1: the window has its Default Tree');
      assert.deepEqual(window.trees[0].children, [], 'no blank tab was left in the new window');
      assert.deepEqual(window.trees[1].children.map(({ url }) => url), [markers.three]);
      // Nothing in the session changed.
      await panel.bringToFront();
      await back.click();
      await session('Synthetic Parent').waitFor();
      assert.equal(await panel.getByRole('dialog').count(), 0);
    });

    await isolated('SM-13 / ED11 / ED12: an Edit view in one window locks editing and opening in another', async () => {
      const second = await worker.evaluate(async (marker) => (await chrome.windows.create({ url: marker, focused: false })).id, url('second'));
      const known = new Set(context.pages());
      await worker.evaluate(({ windowId, url }) => chrome.tabs.create({ windowId, url }), { windowId: second, url: origin + panelPath });
      const other = await until(async () => context.pages().find((p) => p.url().startsWith(origin + panelPath) && !known.has(p)), Boolean,
        'The panel page should open.');
      await other.waitForURL(origin + panelPath);
      await other.getByRole('button', { name: 'New Tree', exact: true }).waitFor();
      const them = ui(other);
      await them.sessions.click();
      await them.session('Synthetic Parent').waitFor();
      await panel.bringToFront();
      await choose(panel, session('Synthetic Parent'), 'Edit / View Contents');
      await row('Synthetic One').waitFor();
      await other.bringToFront();
      const note = other.locator('#session-edit-note');
      await note.getByText('Editing "Synthetic Parent" in another window.', { exact: true }).waitFor();
      await them.session('Synthetic Parent').click();
      assert.equal(await other.getByRole('button', { name: 'Edit Session' }).isDisabled(), true);
      assert.equal(await other.getByRole('button', { name: 'Delete Session' }).isDisabled(), true);
      await them.session('Synthetic Parent').click({ button: 'right' });
      for (const label of ['Edit / View Contents', 'Duplicate as New Session', 'Rename', 'Delete']) {
        assert.equal(await them.menu.getByRole('button', { name: label, exact: true }).isDisabled(), true, label + ' is greyed');
      }
      assert.equal(await them.menu.getByRole('button', { name: 'Open', exact: true }).isDisabled(), false);
      await other.keyboard.press('Escape');
      await them.session('Synthetic Parent').dblclick();
      await other.getByText('Finish editing "Synthetic Parent" first.', { exact: true }).waitFor();
      assert.equal(await other.getByRole('dialog').count(), 0, 'ED12: double-click does nothing else');
      await panel.bringToFront();
      await back.click();
      await session('Synthetic Parent').waitFor();
      await other.bringToFront();
      await note.waitFor({ state: 'hidden' });
      await them.session('Synthetic Parent').click();
      assert.equal(await other.getByRole('button', { name: 'Edit Session' }).isDisabled(), false, 'the lock ended with ‹ back');
      await other.close();
      await panel.bringToFront();
    });

    await t.test('VR2 / NS6 (#155, #156): Rename on the parent renames its versions; a version can\'t be renamed', async () => {
      const refused = await renameRefusal(panel, version.filename);
      assert.equal(refused, "This session can't be renamed.");
      await choose(panel, session('Synthetic Parent'), 'Rename');
      await panel.locator('.inline-rename').fill('Synthetic Renamed Parent');
      await panel.locator('.inline-rename').press('Enter');
      await session('Synthetic Renamed Parent').waitFor();
      const files = await until(() => listed(panel), (list) => list.every(({ info }) => info.name === 'Synthetic Renamed Parent'),
        'The version follows the parent\'s name.');
      const renamedVersion = files.find(({ info }) => info.sessionId === version.info.sessionId);
      assert.match(renamedVersion.filename, /^session_Synthetic Renamed Parent_/);
      assert.equal(renamedVersion.info.parentId, parent.info.sessionId);
      assert.equal(renamedVersion.info.created, version.info.created);
      version = renamedVersion;
      parent = files.find(({ info }) => info.sessionId === parent.info.sessionId);
      await panel.locator(`[data-session-file="${version.filename}"]`).waitFor();
    });

    await t.test('SM-15 / VR4: deleting the parent moves it with its versions to the Trash; Restore brings both back', async (t) => {
      await session('Synthetic Renamed Parent').click();
      await panel.getByRole('button', { name: 'Delete Session' }).click();
      await session('Synthetic Renamed Parent').waitFor({ state: 'hidden' });
      await panel.getByRole('button', { name: '🗑 Trash' }).click();
      const trash = panel.locator('[data-group="trash"] + div');
      await trash.locator(`[data-session-file="${parent.filename}"]`).waitFor();
      await trash.locator(`[data-session-file="${version.filename}"]`).waitFor();
      const files = await listed(panel);
      assert.ok(files.every(({ info }) => info.trashed));
      await t.test('#163 ED5 / ED11: editing a Trash version greys Open and locks Restore and Empty Trash across windows', async () => {
        const known = new Set(context.pages());
        await worker.evaluate((url) => chrome.windows.create({ url, focused: false }), origin + panelPath);
        const other = await until(async () => context.pages().find((p) => p.url().startsWith(origin + panelPath) && !known.has(p)), Boolean,
          'The panel page should open.');
        try {
          await other.waitForURL(origin + panelPath);
          await ui(other).sessions.click();
          const otherTrash = other.locator('[data-group="trash"]');
          await otherTrash.click();
          const trashRow = (page, filename) => page.locator(`[data-group="trash"] + div [data-session-file="${filename}"]`);
          await trashRow(other, version.filename).waitFor();
          await panel.bringToFront();
          await choose(panel, trashRow(panel, version.filename), 'Edit / View Contents');
          await row('Synthetic One').click({ button: 'right' });
          assert.equal(await menu.getByRole('button', { name: 'Open', exact: true }).isDisabled(), true);
          assert.equal(await menu.getByRole('button', { name: 'Open Link', exact: true }).isEnabled(), true);
          await panel.keyboard.press('Escape');
          await other.bringToFront();
          const note = other.locator('#session-edit-note');
          await note.waitFor();
          const assertAction = async (target, name, disabled) => {
            await target.click({ button: 'right' });
            assert.equal(await ui(other).menu.getByRole('button', { name, exact: true }).isDisabled(), disabled, name);
            await other.keyboard.press('Escape');
          };
          await assertAction(trashRow(other, version.filename), 'Restore', true);
          await assertAction(trashRow(other, parent.filename), 'Restore', true);
          await assertAction(otherTrash, 'Empty Trash', true);
          await panel.bringToFront();
          await back.click();
          await other.bringToFront();
          await note.waitFor({ state: 'hidden' });
          await assertAction(trashRow(other, version.filename), 'Restore', false);
          await assertAction(otherTrash, 'Empty Trash', false);
        } finally {
          await other.close();
          await panel.bringToFront();
          await leaveEditor(panel);
        }
      });
      await choose(panel, trash.locator(`[data-session-file="${parent.filename}"]`), 'Restore');
      await trash.locator(`[data-session-file="${version.filename}"]`).waitFor({ state: 'detached' });
      await session('Synthetic Renamed Parent').waitFor();
      await panel.locator(`#sessions .session-group-items [data-session-file="${version.filename}"]`).waitFor();
      assert.ok((await listed(panel)).every(({ info }) => !info.trashed), 'SM5: restored with its versions');
    });

    await t.test('VR2 (#168): rename updates the version in Trash and Restore keeps the new name', async () => {
      const trash = panel.locator('[data-group="trash"] + div');
      const versionRow = (filename) => panel.locator(`[data-session-file="${filename}"]`);
      await choose(panel, versionRow(version.filename), 'Delete');
      await trash.locator(versionRow(version.filename)).getByText('Synthetic Renamed Parent', { exact: true }).waitFor();

      const name = 'Synthetic Final Parent';
      await choose(panel, panel.locator(`[data-session-file="${parent.filename}"]`), 'Rename');
      await panel.locator('.inline-rename').fill(name);
      await panel.locator('.inline-rename').press('Enter');
      const renamedRow = trash.locator('.session-entry').filter({ hasText: name });
      const filename = await renamedRow.getAttribute('data-session-file');
      assert.match(filename, /^session_Synthetic Final Parent_/);
      await versionRow(version.filename).waitFor({ state: 'detached' });

      await choose(panel, renamedRow, 'Restore');
      await renamedRow.waitFor({ state: 'detached' });
      await panel.getByRole('searchbox', { name: 'Search sessions' }).fill(name);
      await panel.locator('#sessions .session-group-items').locator(versionRow(filename)).waitFor();
    });
  });
});
