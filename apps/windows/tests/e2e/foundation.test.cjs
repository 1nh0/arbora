'use strict';

const assert = require('node:assert/strict');
const { once } = require('node:events');
const fs = require('node:fs/promises');
const path = require('node:path');
const manifest = require('../../manifest.json');
const panelChecks = require('./panel-checks.cjs');
const settingsChecks = require('./settings-checks.cjs');
const treeChecks = require('./tree-checks.cjs');
const { profileProcesses, withDeadline } = require('./browser-cleanup.cjs');
const { browserTest, extension, extensionHost, extensionOrigin, withExtension, withProfile } = require('./harness.cjs');

browserTest('unpacked extension starts, renders the Arbora panel shell and stays on its own origin', async (t) => {
  await withExtension(async ({ context, panel, worker, origin, requests }) => {
    assert.equal(await panel.title(), 'Arbora');
    assert.equal(await panel.locator('header strong').innerText(), 'Arbora');
    assert.deepEqual(await panel.locator('body > *').evaluateAll((elements) => elements.map((element) => element.tagName)),
      ['HEADER', 'MAIN', 'FOOTER']);
    assert.equal((await panel.locator('.brand').innerText()).trim().replace(/\s+/g, ' '), `Arbora v${manifest.version}`);
    const emptyLayout = await panel.evaluate(async () => {
      const { renderTreeLayout } = await import('/src/panel/tree-layout.js');
      const target = document.createElement('div');
      renderTreeLayout(target);
      return [target.querySelectorAll('.tree-card').length, target.querySelector('.count-pill').textContent];
    });
    assert.deepEqual(emptyLayout, [0, '0']);
    assert.equal(await panel.locator('#sessions').isHidden(), true);
    assert.equal(await panel.locator('footer').isHidden(), true);
    assert.equal(await panel.locator('#trees .section-header .count-pill').last().innerText(), '0');

    const treeIcons = (await fs.readdir(path.join(extension, 'icons', 'trees')))
      .filter((file) => file.endsWith('.svg'));
    assert.ok(treeIcons.length > 1, 'Built-in Tree icons are missing');
    const icons = ['/icons/folder.svg', ...treeIcons.map((file) => `/icons/trees/${file}`)];
    const sizes = await panel.evaluate(async (files) => Promise.all(files.map(async (file) => {
      const image = new Image();
      image.src = file;
      await image.decode();
      return [image.naturalWidth, image.naturalHeight];
    })), icons);
    assert.deepEqual(sizes, icons.map(() => [16, 16]));

    await testStorage(panel);
    await t.test('live state survives reopening one real IndexedDB store', async () => {
      await testLiveState(worker, panel);
    });
    await panelChecks(t, context, panel, manifest.side_panel.default_path);
    const offOriginCount = [...requests].filter((url) => extensionOrigin(url) !== origin).length;
    assert.equal(offOriginCount, 0, 'Browser requested resources outside the Arbora extension origin');
  });
});

browserTest('a synced tab favicon is normalized and renders offline', async () => {
  await withExtension(async ({ panel }) => {
    const result = await panel.evaluate(async () => {
      const { captureTabFavicons } = await import('/src/sync/tab-favicons.js');
      const { renderSearchList } = await import('/src/panel/tree-layout.js');
      const png = 'iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAYAAABzenr0AAAAL0lEQVR4nO3OIQEAAAgDMMIRjnB0ghg3E/Ornr2kEhAQEBAQEBAQEBAQEBAQSAceyutcl27q+AMAAAAASUVORK5CYII=';
      const tab = { id: 'synthetic', kind: 'tab', title: 'Synthetic', url: 'https://synthetic.example.test/' };
      const wire = { info: { fileType: 'current', scope: 'full' }, trees: { windows: [{ trees: [
        { kind: 'tree', children: [tab] },
      ] }] } };
      const requests = [];
      const originalFetch = globalThis.fetch;
      globalThis.fetch = async (url) => {
        requests.push(url.href);
        const bytes = url.searchParams.get('pageUrl') === tab.url
          ? Uint8Array.from(atob(png), (byte) => byte.charCodeAt(0)) : new Uint8Array(80);
        return new Response(bytes);
      };
      try {
        await captureTabFavicons(wire);
        const normalized = wire.tabFavicons?.[tab.faviconId];
        if (!normalized) throw Error('No favicon exported by native Chromium rasterizer');
        const target = document.createElement('div');
        renderSearchList(target, [{ ...tab, syncedFavicon: 'data:image/png;base64,' + normalized }]);
        const image = target.querySelector('img.row-icon');
        await image.decode();
        return { width: image.naturalWidth, height: image.naturalHeight, requests };
      } finally {
        globalThis.fetch = originalFetch;
      }
    });
    assert.equal(result.width, 32);
    assert.equal(result.height, 32);
    assert.equal(result.requests.length, 2);
    assert.ok(result.requests.every((url) => {
      const request = new URL(url);
      return request.protocol === 'chrome-extension:' && request.pathname === '/_favicon/';
    }));
  });
});

browserTest('live Trees and folders in an unpacked extension', async (t) => {
  await withExtension((fixture) => treeChecks(t, fixture));
});

browserTest('Settings applies preferences and changes to the live model in Chromium', async (t) => {
  const fixtureWorkerPath = 'src/background/settings-worker-fixture.js';
  await withProfile(async (context) => {
    const isFixtureWorker = (worker) => new URL(worker.url()).pathname === '/' + fixtureWorkerPath;
    const origin = await extensionHost(context, isFixtureWorker);
    const requests = new Set();
    context.on('request', (request) => requests.add(request.url()));
    await context.route('**/*', (route) => extensionOrigin(route.request().url()) === origin
      ? route.continue() : route.abort());
    await settingsChecks(t, context, origin, manifest.side_panel.default_path);
    assert.equal([...requests].filter((url) => extensionOrigin(url) !== origin).length, 0);
  }, async (profile) => {
    // Only the disposable copy has a worker entry point for loading synthetic model fixtures.
    const copy = path.join(profile, 'extension');
    await fs.mkdir(copy);
    for (const entry of ['src', 'icons', 'resources.js']) {
      await fs.cp(path.join(extension, entry), path.join(copy, entry), { recursive: true });
    }
    await fs.copyFile(path.join(__dirname, 'settings-worker-fixture.js'), path.join(copy, fixtureWorkerPath));
    const fixtureManifest = { ...manifest, background: { ...manifest.background, service_worker: fixtureWorkerPath } };
    await fs.writeFile(path.join(copy, 'manifest.json'), JSON.stringify(fixtureManifest));
    return copy;
  });
});

browserTest('a stalled final close force-closes Chromium and removes its disposable profile', async () => {
  let profile;
  let closed;
  await withProfile(async (context, _browser, fixture) => {
    profile = fixture.profile;
    closed = once(context, 'close');
    context.close = () => new Promise(() => {});
  });
  await withDeadline(closed, 5_000, 'Force-closed browser stayed connected');
  assert.deepEqual(await liveProfileProcesses(profile), []);
  await assert.rejects(fs.access(profile), { code: 'ENOENT' });
});

browserTest('a successful close still sweeps live Chromium processes before removing the profile', async () => {
  let profile;
  let closed;
  await withProfile(async (context, _browser, fixture) => {
    profile = fixture.profile;
    closed = once(context, 'close');
    // Reproduce a close acknowledgement while processes still use the profile.
    context.close = async () => {};
  });
  await withDeadline(closed, 5_000, 'Browser survived a successful close acknowledgement');
  assert.deepEqual(await liveProfileProcesses(profile), []);
  await assert.rejects(fs.access(profile), { code: 'ENOENT' });
});

browserTest('a scenario timeout fails the scenario and still removes its disposable browser', async () => {
  let profile;
  let closed;
  await assert.rejects(withProfile((context, _browser, fixture) => {
    profile = fixture.profile;
    closed = once(context, 'close');
    return new Promise(() => {});
  }, undefined, { runTimeout: 100 }), /Disposable browser scenario timed out/);
  await withDeadline(closed, 5_000, 'Timed-out scenario left its browser connected');
  assert.deepEqual(await liveProfileProcesses(profile), []);
  await assert.rejects(fs.access(profile), { code: 'ENOENT' });
});

async function liveProfileProcesses(profile) {
  return (await profileProcesses(profile) ?? []).filter(({ exited }) => !exited);
}

async function testStorage(panel) {
  const result = await panel.evaluate(async () => {
    const { openDatabase, runTransaction } = await import('/src/shared/indexed-db.js');
    const database = await openDatabase('foundation-test', 1, (db) => db.createObjectStore('records'));
    try {
      await runTransaction(database, 'records', 'readwrite', (tx) => {
        return tx.objectStore('records').add({ label: 'Synthetic record' }, 'example');
      });
      try {
        await runTransaction(database, 'records', 'readwrite', (tx) => {
          const records = tx.objectStore('records');
          const first = records.add('roll back', 'temporary');
          records.add('duplicate key', 'example');
          return first;
        });
        throw new Error('Conflicting write unexpectedly committed');
      } catch (error) {
        if (error.name !== 'ConstraintError') throw error;
      }
      const read = (key) => runTransaction(database, 'records', 'readonly', (tx) => tx.objectStore('records').get(key));
      return { record: await read('example'), rolledBack: (await read('temporary')) === undefined };
    } finally {
      database.close();
    }
  });
  assert.deepEqual(result, { record: { label: 'Synthetic record' }, rolledBack: true });
}

async function testLiveState(worker, panel) {
  const workerStores = await worker.evaluate(() => new Promise((resolve, reject) => {
    const request = indexedDB.open('arbora');
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      const database = request.result;
      const stores = Array.from(database.objectStoreNames);
      database.close();
      resolve(stores);
    };
  }));
  assert.deepEqual(workerStores, ['live-state']);

  await panel.locator('#new-tree:enabled').waitFor();
  // Exercise the wrapper in a real, isolated database. The running app keeps
  // the service worker as the sole writer to its own live state.
  function useFixtureDatabase() {
    const open = indexedDB.open.bind(indexedDB);
    indexedDB.open = (name, ...args) => open(name === 'arbora' ? 'foundation-live-state' : name, ...args);
  }
  await panel.addInitScript(useFixtureDatabase);
  await panel.evaluate(useFixtureDatabase);
  const { saved, fixtureWindowId } = await panel.evaluate(async () => {
    const { activateTab, createFolder, createTab, createTree, createWindow } = await import('/src/shared/live-model.js');
    const { openLiveState } = await import('/src/shared/live-state.js');
    const live = await openLiveState();
    const window = createWindow();
    window.expanded = false;
    const work = createTree('Work');
    work.iconId = 'star';
    work.color = '#123456';
    work.expanded = false;
    const folder = createFolder('Projects');
    folder.expanded = false;
    const active = createTab({ url: 'about:blank', title: 'Synthetic active tab', now: 100 });
    active.customName = 'Reference';
    folder.children.push(active);
    const unread = createTab({ url: 'about:blank#unread', title: 'Synthetic unread tab', now: 110 });
    work.children.push(unread, folder);
    window.trees.push(work);
    activateTab(window, active.id, 120);
    const closedTab = createTab({ url: 'about:blank#closed', title: 'Synthetic closed tab', now: 90 });
    closedTab.closedAt = '2026-01-01T00:00:00Z';
    closedTab.path = ['Work', 'Projects'];
    closedTab.vivaldiSessionId = 'synthetic-session';
    window.browserWindowId = 101;
    active.browserTabId = 202;

    await live.update((draft) => {
      draft.windows.push(window);
      draft.closed.expanded = false;
      draft.closed.groups.push({ windowRef: window.id, expanded: false, items: [closedTab] });
      draft.viewExpanded.unread = false;
    });
    return { saved: live.snapshot(), fixtureWindowId: window.id };
  });

  await panel.reload();
  const restored = await panel.evaluate(async () => {
    const { openLiveState } = await import('/src/shared/live-state.js');
    return (await openLiveState()).snapshot();
  });
  assert.deepEqual(restored, saved);
  const window = restored.windows.find(({ id }) => id === fixtureWindowId);
  assert.ok(window);
  const [, work] = window.trees;
  const [unread, folder] = work.children;
  const [active] = folder.children;
  assert.deepEqual([window.expanded, work.expanded, folder.expanded], [false, false, false]);
  assert.deepEqual([work.name, work.iconId, work.color], ['Work', 'star', '#123456']);
  assert.equal(unread.unread, true);
  assert.equal(active.unread, false);
  assert.equal(active.lastActiveAt, 120);
  assert.equal(active.customName, 'Reference');
  assert.equal(window.active, active.id);
  assert.equal('browserWindowId' in window, false);
  assert.equal('browserTabId' in active, false);
  assert.equal(restored.closed.expanded, false);
  const [group] = restored.closed.groups;
  assert.equal(group.windowRef, window.id);
  assert.equal(group.expanded, false);
  assert.deepEqual(group.items[0].path, ['Work', 'Projects']);
  assert.equal(group.items[0].vivaldiSessionId, 'synthetic-session');
  assert.equal(restored.viewExpanded.unread, false);
}
