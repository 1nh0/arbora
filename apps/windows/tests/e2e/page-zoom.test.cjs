'use strict';

const assert = require('node:assert/strict');
const { setTimeout: delay } = require('node:timers/promises');
const { browserTest, withExtension } = require('./harness.cjs');

async function expectZoom(worker, tabId, factor, scope) {
  const deadline = Date.now() + 5000;
  let actual;
  do {
    actual = await worker.evaluate(async (id) => ({
      factor: await chrome.tabs.getZoom(id),
      scope: (await chrome.tabs.getZoomSettings(id)).scope,
    }), tabId);
    if (actual.factor === factor && (scope === undefined || actual.scope === scope)) return;
    await delay(50);
  } while (Date.now() < deadline);
  assert.equal(actual.factor, factor, `Tab ${tabId} zoom`);
  if (scope !== undefined) assert.equal(actual.scope, scope, `Tab ${tabId} zoom scope`);
}

browserTest('Settings tab zoom stays at 100% on load and user zoom changes', async () => {
  await withExtension(async ({ context, installSettings, origin, worker }) => {
    async function tabId(page) {
      const id = await worker.evaluate(async (url) => {
        return (await chrome.tabs.query({})).find((tab) => tab.url === url)?.id;
      }, page.url());
      assert.equal(typeof id, 'number');
      return id;
    }
    const setZoom80 = (id) => worker.evaluate((id) => chrome.tabs.setZoom(id, 0.8), id);
    await expectZoom(worker, await tabId(installSettings), 1, 'per-tab');

    // Per-origin zoom is shared by extension pages. Seed the Settings origin from a sibling tab
    // so Settings' own per-tab zoom correction does not intercept the saved origin preference.
    const originPage = await context.newPage();
    await originPage.goto(`${origin}/manifest.json`);
    const originId = await tabId(originPage);
    await worker.evaluate((id) => chrome.tabs.setZoomSettings(id, { mode: 'automatic', scope: 'per-origin' }), originId);
    await setZoom80(originId);
    await expectZoom(worker, originId, 0.8, 'per-origin');
    await installSettings.close();
    await originPage.close();

    const settings = await context.newPage();
    await settings.goto(`${origin}/src/settings/settings.html`);
    const settingsId = await tabId(settings);
    await expectZoom(worker, settingsId, 1, 'per-tab');

    const normal = await context.newPage();
    await normal.goto('data:text/html,<title>Synthetic zoom fixture</title>');
    const normalId = await tabId(normal);
    await worker.evaluate((id) => chrome.tabs.setZoomSettings(id, { mode: 'automatic', scope: 'per-tab' }), normalId);
    await setZoom80(normalId);
    await setZoom80(settingsId);
    await expectZoom(worker, settingsId, 1, 'per-tab');

    await settings.reload();
    await expectZoom(worker, settingsId, 1);
    await setZoom80(settingsId);
    await expectZoom(worker, settingsId, 1);
    await expectZoom(worker, normalId, 0.8, 'per-tab');
  });
});

browserTest('the open panel returns to 100% after successive zoom changes without reloading', async () => {
  await withExtension(async ({ panel, worker }) => {
    await panel.locator('#new-tree:enabled').waitFor();
    const panelId = await panel.evaluate(async () => {
      document.documentElement.dataset.zoomTest = 'same-document';
      return (await chrome.tabs.getCurrent()).id;
    });
    await expectZoom(worker, panelId, 1);

    for (const factor of [0.8, 1.25, 0.8]) {
      await worker.evaluate(({ id, zoom }) => chrome.tabs.setZoom(id, zoom), { id: panelId, zoom: factor });
      await expectZoom(worker, panelId, 1, 'per-tab');
      assert.equal(await panel.locator('html').getAttribute('data-zoom-test'), 'same-document');
    }
  });
});
