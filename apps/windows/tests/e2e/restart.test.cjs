'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { arboraWorker, browserTest, extension, extensionHost, isArboraWorker, withProfile } = require('./harness.cjs');
const { withDeadline } = require('./browser-cleanup.cjs');
const { reveal } = require('./expansion.cjs');

const panelPath = '/src/panel/panel.html';
const synthetic = (name) => 'data:text/html,' + encodeURIComponent('<title>Synthetic ' + name + '</title>');
const standard = (name) => Array.from({ length: 11 }, (_, index) => synthetic(name + ' ' + index));

async function fixtureExtension(profile) {
  const copy = path.join(profile, 'extension');
  await fs.mkdir(copy);
  for (const entry of ['src', 'icons', 'resources.js']) {
    await fs.cp(path.join(extension, entry), path.join(copy, entry), { recursive: true });
  }
  await fs.copyFile(path.join(extension, 'manifest.json'), path.join(copy, 'manifest.json'));
  await fs.appendFile(path.join(copy, 'src', 'background', 'service-worker.js'), `
import { createFolder, createTree } from '../shared/live-model.js';
import { findInWindows } from './tree-operations.js';
globalThis.restartSnapshot = () => reciprocity.snapshot();
globalThis.restartFlush = () => reciprocity.edit(() => {});
const previousSave = liveState.then((live) => live.lastSavedAt);
globalThis.restartPreviousSave = () => previousSave;
const observeStarted = performance.now();
let lastCreated = observeStarted;
let arrivals = 0;
function observeCreation(tab) {
  if (tab.incognito) return;
  arrivals++;
  lastCreated = performance.now();
}
chrome.tabs.onCreated.addListener(observeCreation);
const startupObservation = reciprocity.snapshot().then(() => {
  chrome.tabs.onCreated.removeListener(observeCreation);
  return { arrivals, quietMs: Math.round(performance.now() - lastCreated) };
});
globalThis.restartObservation = () => startupObservation;
globalThis.restartFixture = async (urls) => {
  const tabIds = new Map();
  await reciprocity.edit((draft) => {
    for (const window of draft.windows) {
      const work = createTree('Work');
      const home = createTree('Home');
      const clients = createFolder('Clients');
      const old = createFolder('Old');
      const current = window.trees[0].children.filter((tab) => urls.includes(tab.url));
      if (current.length !== 11) continue;
      const tabs = urls.map((url) => current.find((node) => node.url === url)).filter(Boolean);
      for (const tab of tabs) {
        const { siblings, index } = findInWindows(draft, tab.id);
        siblings.splice(index, 1);
        tabIds.set(tab.url, tab.id);
      }
      tabs[0].customName = 'Synthetic first tab';
      tabs[1].customName = 'Synthetic custom tab';
      tabs[10].customName = 'Synthetic last tab';
      clients.expanded = old.expanded = home.expanded = false;
      old.children = [tabs[4], tabs[3]];
      clients.children = [tabs[2], old, tabs[1], tabs[0]];
      work.children = [clients, ...tabs.slice(5, 7)];
      home.children = tabs.slice(7);
      window.trees.push(work, home);
    }
  });
  return [...tabIds];
};
`);
  return copy;
}

async function workerFor(context) {
  return arboraWorker(context, isArboraWorker, 8000);
}

async function openPanel(context, origin) {
  const page = context.pages().find((tab) => tab.url() === origin + panelPath) ?? await context.newPage();
  if (page.url() !== origin + panelPath) await page.goto(origin + panelPath);
  return page;
}

async function openTabFrom(context, anchor) {
  const opened = context.waitForEvent('page', { timeout: 8000 });
  await anchor.evaluate(() => { window.open('about:blank', '_blank'); });
  return opened;
}

const state = (panel) => panel.evaluate(async () => {
  const reply = await chrome.runtime.sendMessage({ type: 'panel-state' });
  if (!reply?.ok) throw new Error('No live state from the worker');
  return reply.value;
});

function windowLayout({ windows }) {
  // Browser titles can finish loading after startup. Compare Arbora's persistent layout and tracking.
  const layout = ({ title, children, ...node }) => children ? { ...node, children: children.map(layout) } : node;
  return windows.filter(({ trees }) => trees.length > 1)
    .map(({ id, name, expanded, trees }) => ({ id, name, expanded, trees: trees.slice(1).map(layout) }));
}

function tabAt(nodes, id) {
  for (const node of nodes) {
    if (node.id === id) return node;
    const tab = node.children && tabAt(node.children, id);
    if (tab) return tab;
  }
}

function liveTabs({ windows }, id) {
  return tabAt(windows.flatMap(({ trees }) => trees), id);
}

async function eventually(read, predicate) {
  const deadline = Date.now() + 10000;
  do {
    const value = await read();
    if (predicate(value)) return value;
    await new Promise((resolve) => setTimeout(resolve, 50));
  } while (Date.now() < deadline);
  assert.fail('Timed out waiting for the synthetic restart fixture');
}

async function startWithNewTab(profile) {
  const file = path.join(profile, 'Default', 'Preferences');
  const preferences = JSON.parse(await fs.readFile(file, 'utf8'));
  preferences.session = { ...preferences.session, restore_on_startup: 5 };
  await fs.writeFile(file, JSON.stringify(preferences));
}

// The browser's session log is written asynchronously, independently of Arbora's save.
async function waitForSessionWrite(profile, since) {
  const folder = path.join(profile, 'Default', 'Sessions');
  await eventually(async () => {
    const files = (await fs.readdir(folder)).filter((name) => name.startsWith('Session_'));
    for (const name of files) {
      if ((await fs.stat(path.join(folder, name))).mtimeMs >= since) return true;
    }
    return false;
  }, Boolean);
}

async function checkStep(t, name, run) {
  let passed = false;
  await t.test(name, async () => {
    await run();
    passed = true;
  });
  return passed;
}

browserTest('MW-06–MW-08: restart, extension reload, changed session and dated Closed windows', async (t) => {
  await withProfile(async (context, browser, { profile, restart }) => {
    const origin = await extensionHost(context, isArboraWorker);
    await context.pages()[0].goto(synthetic('startup anchor'));
    let panel = await openPanel(context, origin);
    await panel.locator('#new-tree:enabled').waitFor();
    const first = standard('first window');
    const second = standard('second window');
    const urls = [...first, ...second];
    const { nativeWindows, lastCreation } = await panel.evaluate(async ([first, second]) => {
      const owner = (await chrome.tabs.getCurrent()).windowId;
      const { id: other } = await chrome.windows.create({ url: second[0], focused: false });
      for (const url of first) await chrome.tabs.create({ windowId: owner, url, active: false });
      for (const url of second.slice(1, -1)) await chrome.tabs.create({ windowId: other, url, active: false });
      const lastCreation = Date.now();
      await chrome.tabs.create({ windowId: other, url: second.at(-1), active: false });
      return { nativeWindows: [owner, other], lastCreation };
    }, [first, second]);
    await eventually(() => panel.evaluate(async (urls) => {
      const tabs = await chrome.tabs.query({});
      return urls.every((url) => tabs.some((tab) => tab.url === url && tab.status === 'complete'));
    }, urls), Boolean);
    await waitForSessionWrite(profile, lastCreation);
    const tabIds = new Map(await (await workerFor(context)).evaluate((urls) => restartFixture(urls), urls));
    assert.equal(tabIds.size, 22);
    const syntheticName = 'Synthetic Restart Window';
    await panel.getByText('Window 2', { exact: true }).dblclick();
    const rename = panel.locator('.inline-rename');
    await rename.fill(syntheticName);
    await rename.press('Enter');
    await panel.getByText(syntheticName, { exact: true }).waitFor();
    await (await workerFor(context)).evaluate(() => restartFlush());
    const seeded = await state(panel);
    const layout = windowLayout(seeded);
    assert.equal(layout.length, 2);
    assert.deepEqual(seeded.closed.groups, []);

    if (!await checkStep(t, 'MW-06 / RS2 / LT1 / LT7: native restart preserves both layouts and the renamed window', async () => {
      context = await restart();
      panel = await openPanel(context, origin);
      await panel.locator('#new-tree:enabled').waitFor();
      const restored = await state(panel);
      assert.deepEqual(windowLayout(restored), layout);
      await panel.getByText(syntheticName, { exact: true }).waitFor();
      assert.deepEqual(restored.closed.groups, []);
      const reopened = await panel.evaluate(() => chrome.windows.getAll({ windowTypes: ['normal'] }));
      assert.equal(reopened.length, 2);
      assert.ok(reopened.every(({ id }) => !nativeWindows.includes(id)));
      const order = restored.windows.find(({ id }) => id === layout[1].id).browserOrder;
      assert.equal(order[0], tabIds.get(second[0]), 'The first synthetic tab is first in saved native order');
      assert.equal(order.at(-1), tabIds.get(second.at(-1)), 'The last synthetic tab is last in saved native order');
      const { arrivals, quietMs } = await (await workerFor(context)).evaluate(() => restartObservation());
      console.log(`LT1 / LT7 (${browser}): all 22 tabs in both windows matched; ${arrivals} creation events after worker load; ${quietMs} ms quiet before publication.`);
    })) return;

    const changedUrl = synthetic('last-minute navigation');
    const unknownUrl = synthetic('previously unknown tab');
    const changedEdges = [
      [second[0], synthetic('first tab navigation')],
      [second.at(-1), synthetic('last tab navigation')],
    ];
    if (!await checkStep(t, 'MW-07 / LT2: independently navigate, remove and add tabs before matching', async () => {
      const removedUrl = first[8];
      const removedId = tabIds.get(removedUrl);
      const tailUrl = first.at(-1);
      const tailId = tabIds.get(tailUrl);
      // --D-- RS3 / LT2: keep a URL-matched tab at the saved edge, beyond any panel tabs.
      // The unknown opens from that tab, away from the gap left by the interior removal.
      await panel.evaluate(async (tailUrl) => {
        const tab = (await chrome.tabs.query({})).find(({ url }) => url === tailUrl);
        await chrome.tabs.move(tab.id, { index: -1 });
      }, tailUrl);
      await eventually(() => state(panel), ({ windows }) =>
        windows.find(({ id }) => id === layout[0].id)?.browserOrder.at(-1) === tailId);
      await (await workerFor(context)).evaluate(() => restartFlush());
      // Change the native session while Arbora is absent. Omit Playwright's
      // startup about:blank so the restored edge tabs stay at the strip edges.
      context = await restart({ loadExtension: false, useStartupPreference: true });
      assert.equal(context.serviceWorkers().filter(isArboraWorker).length, 0);
      const changed = await eventually(() => context.pages().find((page) => page.url() === first[1]), Boolean);
      const removed = await eventually(() => context.pages().find((page) => page.url() === removedUrl), Boolean);
      const last = await eventually(() => context.pages().find((page) => page.url() === tailUrl), Boolean);
      await changed.goto(changedUrl);
      for (const [oldUrl, newUrl] of changedEdges) {
        const edge = await eventually(() => context.pages().find((page) => page.url() === oldUrl), Boolean);
        await edge.goto(newUrl);
      }
      // A tab opened by this page joins its native window.
      await (await openTabFrom(context, last)).goto(unknownUrl);
      const editing = Date.now();
      await removed.close();
      await waitForSessionWrite(profile, editing);
      let restartedAt;
      context = await restart({ useStartupPreference: true, beforeLaunch: () => { restartedAt = Date.now(); } });
      // Open the fixture panel in the primary window to preserve the other window's edges.
      const anchor = await eventually(() => context.pages().find((page) => page.url() === synthetic('startup anchor')), Boolean);
      panel = await openTabFrom(context, anchor);
      await panel.goto(origin + panelPath);
      await panel.locator('#new-tree:enabled').waitFor();
      const restoredEdges = await panel.evaluate(async (first) => {
        const tabs = await chrome.tabs.query({});
        const window = tabs.find(({ url }) => url === first)?.windowId;
        const ordered = tabs.filter(({ windowId }) => windowId === window).sort((a, b) => a.index - b.index);
        return [ordered[0]?.url, ordered.at(-1)?.url];
      }, changedEdges[0][1]);
      assert.deepEqual(restoredEdges, changedEdges.map(([, newUrl]) => newUrl));
      const result = await state(panel);
      const [owner, other] = layout;
      const primary = result.windows.find(({ id }) => id === owner.id);
      const newTab = primary.trees[0].children.find(({ url }) => url === unknownUrl);
      if (!newTab) {
        const labels = [[unknownUrl, 'unknown'], [changedUrl, 'changed'],
          ...first.map((url, index) => [url, `first[${index}]`])];
        const restoredOrder = await panel.evaluate(async (known) => {
          const labels = new Map(known);
          const tabs = await chrome.tabs.query({});
          const windowId = tabs.find(({ url, pendingUrl }) => (url || pendingUrl) === known[0][0])?.windowId;
          return tabs.filter((tab) => tab.windowId === windowId).sort((a, b) => a.index - b.index)
            .map(({ url, pendingUrl }) => labels.get(url || pendingUrl) ?? 'other');
        }, labels);
        console.log('MW-07 restored native order:', restoredOrder);
        console.log('MW-07 removed identity now has unknown URL:', liveTabs(result, removedId)?.url === unknownUrl);
      }
      assert.ok(newTab, 'Unknown tab is in Default in its native window');
      const moved = liveTabs(result, tabIds.get(first[1]));
      assert.equal(moved.url, changedUrl);
      assert.equal(moved.customName, 'Synthetic custom tab');
      assert.equal(tabAt(primary.trees[1].children[0].children, moved.id)?.id, moved.id);
      assert.equal(liveTabs(result, removedId), undefined);
      const closed = result.closed.groups.find(({ windowRef }) => windowRef === owner.id);
      const closedTab = closed.items.find(({ id }) => id === removedId);
      assert.deepEqual(closedTab.path, ['Home']);
      const lastSavedAt = await (await workerFor(context)).evaluate(() => restartPreviousSave());
      assert.ok(Date.parse(lastSavedAt) <= restartedAt, 'The saved timestamp predates startup matching');
      assert.equal(closedTab.closedAt, lastSavedAt);
      const expected = structuredClone(other);
      for (const [oldUrl, newUrl] of changedEdges) {
        tabAt(expected.trees, tabIds.get(oldUrl)).url = newUrl;
      }
      assert.deepEqual(windowLayout(result).find(({ id }) => id === other.id), expected);
      assert.equal(result.closed.groups.some(({ windowRef }) => windowRef === other.id), false);
      console.log(`LT2 (${browser}): the new URL kept its model ID, custom name and Clients folder between its original neighbours.`);
      console.log(`LT2 (${browser}): the first and last changed tabs kept their model IDs, custom names and places in the Tree.`);
    })) return;

    if (!await checkStep(t, 'EC1 / LT6: reloading an extension update keeps both Trees and folder paths', async () => {
      // Open the control tabs from the Default Tree so they don't alter either saved layout.
      const anchor = await eventually(() => context.pages().find((page) => page.url() === synthetic('startup anchor')), Boolean);
      await anchor.bringToFront();
      const beforeReload = windowLayout(await state(panel));
      const extensions = await openTabFrom(context, anchor);
      await extensions.goto('chrome://extensions/');
      const file = path.join(profile, 'extension', 'manifest.json');
      const manifest = JSON.parse(await fs.readFile(file, 'utf8'));
      const version = manifest.version + '.1';
      await fs.writeFile(file, JSON.stringify({ ...manifest, version }));
      await withDeadline(extensions.evaluate(async (id) => {
        await chrome.developerPrivate.updateProfileConfiguration({ inDeveloperMode: true });
        await chrome.developerPrivate.reload(id, { failQuietly: true });
      }, new URL(origin).host), 5000, 'The browser did not start the extension reload');
      await eventually(() => extensions.evaluate(async ({ id, version }) =>
        (await chrome.developerPrivate.getExtensionsInfo()).some((item) => item.id === id && item.version === version),
      { id: new URL(origin).host, version }), Boolean);
      const fresh = await openTabFrom(context, anchor);
      await fresh.goto(origin + panelPath);
      await fresh.locator('#new-tree:enabled').waitFor();
      assert.deepEqual(windowLayout(await state(fresh)), beforeReload);
      await extensions.close();
      panel = fresh;
      console.log(`LT6 (${browser}): reloading the updated extension preserved both saved layouts.`);
    })) return;

    await t.test('MW-08 / #104: a startup with fresh tabs files both saved layouts as dated Closed window groups', async () => {
      const nativeStartId = await panel.evaluate(async (modelId) => {
        const { reciprocityBindings } = await chrome.storage.session.get('reciprocityBindings');
        const [windowId] = reciprocityBindings.windows.find(([, id]) => id === modelId);
        return (await chrome.tabs.create({ windowId, active: false })).id;
      }, layout[0].id);
      const savedStartTab = await eventually(async () => {
        const start = await panel.evaluate(async (id) => {
          const { url, status } = await chrome.tabs.get(id);
          const { reciprocityBindings } = await chrome.storage.session.get('reciprocityBindings');
          const binding = new Map(reciprocityBindings.tabs).get(id);
          if (status === 'complete' && url && binding) return { url, id: binding.id };
        }, nativeStartId);
        const tab = start && liveTabs(await state(panel), start.id);
        return tab && tab.url === start.url && tab;
      }, Boolean);

      // Allow the browser to open its configured page without Playwright's about:blank argument.
      let restartedAt;
      context = await restart({
        restoreLastSession: false, useStartupPreference: true,
        async beforeLaunch(profile) {
          await startWithNewTab(profile);
          restartedAt = Date.now();
        },
      });
      // Let matching see only the browser's fresh startup tab, before creating an extension panel tab.
      const worker = await workerFor(context);
      const freshUrls = await worker.evaluate(async () => (await chrome.tabs.query({})).map(({ url, pendingUrl }) => url || pendingUrl));
      assert.deepEqual(freshUrls, [savedStartTab.url]);
      const startup = await worker.evaluate(() => restartSnapshot());
      panel = await openPanel(context, origin);
      const result = await state(panel);
      assert.deepEqual(windowLayout(result), []);
      assert.equal(startup.windows.length, 1);
      const [freshStartTab] = startup.windows[0].trees[0].children;
      assert.equal(freshStartTab.url, savedStartTab.url);
      assert.notEqual(freshStartTab.id, savedStartTab.id);
      const groups = result.closed.groups.filter(({ closedWindow }) => closedWindow);
      assert.deepEqual(groups.map(({ closedWindow }) => closedWindow.id), layout.map(({ id }) => id));
      assert.ok(tabAt(groups[0].items, savedStartTab.id), 'The saved startup tab is in its Closed window group');
      const headings = panel.locator('.closed-card .section-title').filter({ hasText: 'Window · closed' });
      const lastSavedAt = await worker.evaluate(() => restartPreviousSave());
      assert.ok(Date.parse(lastSavedAt) <= restartedAt, 'The saved timestamp predates startup matching');
      for (const group of groups) {
        assert.equal(group.closedWindow.closedAt, lastSavedAt);
        assert.deepEqual(group.items.filter(({ kind }) => kind === 'tree').map(({ name }) => name),
          ['Default', 'Work', 'Home']);
        const title = await panel.evaluate((time) => {
          const date = new Date(time);
          return 'Window · closed ' + date.toLocaleDateString() + ', ' +
            date.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
        }, group.closedWindow.closedAt);
        // #331: the Closed section starts collapsed.
        await reveal(panel, headings.filter({ hasText: title }));
      }
      assert.equal(await headings.count(), 2);
      await headings.last().dblclick();
      // #20: reopening 8 or more tabs asks first; this window has more.
      const reopen = panel.getByRole('dialog').getByRole('button', { name: /^Reopen \d+ Tabs$/ });
      await reopen.click();
      const id = layout.at(-1).id;
      await eventually(() => state(panel), ({ windows }) => windows.some((window) => window.id === id));
      // LT7: explicitly closing one window while another is open does file a Closed group.
      const native = await panel.evaluate(async (id) => {
        const { reciprocityBindings } = await chrome.storage.session.get('reciprocityBindings');
        return reciprocityBindings.windows.find(([, modelId]) => modelId === id)[0];
      }, id);
      await panel.evaluate((id) => chrome.windows.remove(id), native);
      await eventually(() => state(panel), ({ closed }) => closed.groups.some(({ closedWindow }) => closedWindow?.id === id));
      console.log(`LT7 (${browser}): an explicit close with another window open created a restorable Closed group.`);
    });
  }, fixtureExtension, {
    restoreLastSession: true, runTimeout: 100_000,
    // A multi-window profile can take longer to flush its native session during a suite run.
    restartCloseTimeout: 20_000,
  });
});
