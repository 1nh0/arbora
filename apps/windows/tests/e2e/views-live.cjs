'use strict';

const assert = require('node:assert/strict');
const { withProfile, extensionHost, isArboraWorker } = require('./harness.cjs');

const anchor = 'about:blank#views-live-anchor';
const cold = 'about:blank#views-live-cold';
const fresh = 'about:blank#views-live-fresh';
const discardedPage = 'data:text/html,%3Ctitle%3ESynthetic%20Cold%20Restore%3C%2Ftitle%3E';

async function openPanel(context) {
  const origin = await extensionHost(context, isArboraWorker);
  const panel = await context.newPage();
  await panel.goto(origin + '/src/panel/panel.html');
  return panel;
}

async function readTabs(panel, urls) {
  return panel.evaluate(async (addresses) => (await chrome.tabs.query({}))
    .filter(({ url, pendingUrl }) => addresses.includes(pendingUrl || url))
    .map(({ id, url, pendingUrl, active, discarded, status, lastAccessed }) =>
      ({ id, url: pendingUrl || url, active, discarded, status, lastAccessed })), urls);
}

async function until(read) {
  const end = Date.now() + 12_000;
  do {
    const result = await read();
    if (result) return result;
    await new Promise((resolve) => setTimeout(resolve, 50));
  } while (Date.now() < end);
  assert.fail('Timed out waiting for the synthetic browser tab.');
}

function modelTabId(panel, nativeId) {
  return until(() => panel.evaluate(async (id) => {
    const { reciprocityBindings } = await chrome.storage.session.get('reciprocityBindings');
    return new Map(reciprocityBindings?.tabs).get(id)?.id;
  }, nativeId));
}

withProfile(async (context, browser, { restart }) => {
  assert.equal(browser, 'vivaldi', 'Use ARBORA_E2E_BROWSER=vivaldi for LT14 and LT15.');
  let panel = await openPanel(context);
  const coldId = await panel.evaluate(async ({ cold, anchor }) => {
    const { id } = await chrome.tabs.create({ url: cold, active: true });
    await chrome.tabs.create({ url: anchor, active: true });
    return id;
  }, { cold, anchor });
  await until(() => panel.evaluate(async ({ id, cold }) => {
    const { url, status, active } = await chrome.tabs.get(id);
    return url === cold && status === 'complete' && !active;
  }, { id: coldId, cold }));
  const [before] = await readTabs(panel, [cold]);
  assert.ok(before && !before.active);
  const discardedId = await panel.evaluate(async (url) => (await chrome.tabs.create({ url, active: false })).id, discardedPage);
  await until(() => panel.evaluate(async ({ id, discardedPage }) => {
    const { url, status } = await chrome.tabs.get(id);
    return url === discardedPage && status === 'complete';
  }, { id: discardedId, discardedPage }));
  const modelId = await modelTabId(panel, discardedId);
  assert.equal(await panel.evaluate(async (id) => (await chrome.tabs.discard(id))?.discarded, discardedId), true);
  const hibernated = panel.locator(`[data-tab-view="hibernated"] [data-item-id="${modelId}"] .row-title`);
  await hibernated.waitFor();
  await hibernated.click({ button: 'right' });
  await panel.locator('.context-menu').getByRole('button', { name: 'Wake', exact: true }).click();
  const woke = await until(async () => {
    const [tab] = await readTabs(panel, [discardedPage]);
    return tab && !tab.active && !tab.discarded && tab.status === 'complete' && tab;
  });
  console.log('HI3: native Wake loaded a discarded tab and kept it in the background.');
  await hibernated.waitFor({ state: 'detached' });
  await panel.locator(`.cards [data-item-id="${modelId}"]`).waitFor();
  assert.equal(await panel.evaluate(async (id) => (await chrome.tabs.discard(id))?.discarded, woke.id), true);
  context = await restart();
  panel = await openPanel(context);
  const tabs = await until(async () => {
    const restored = await readTabs(panel, [cold, discardedPage]);
    return restored.length === 2 && restored;
  });
  const restored = tabs.find(({ url }) => url === cold);
  const preDiscarded = tabs.find(({ url }) => url === discardedPage);
  const created = await panel.evaluate(async (url) => {
    const { id } = await chrome.tabs.create({ url, active: false });
    const { active, discarded, status } = await chrome.tabs.get(id);
    return { id, active, discarded, status };
  }, fresh);
  assert.ok(created && !created.active);
  console.log(`LT14: before restart lastAccessed was ${before.lastAccessed === undefined ? 'absent' : 'present'}; restored value was ${restored.lastAccessed === undefined ? 'absent' : restored.lastAccessed === before.lastAccessed ? 'unchanged' : 'different'}.`);
  console.log(`LT15: restored background tab discarded=${restored.discarded}, status=${restored.status}; newly opened background tab discarded=${created.discarded}, status=${created.status}.`);
  console.log(`LT15: tab discarded before quit restored with discarded=${preDiscarded.discarded}, status=${preDiscarded.status}.`);
  const unread = (id) => panel.locator(`[data-tab-view="unread"] [data-item-id="${id}"]`);
  await unread(await modelTabId(panel, created.id)).waitFor();
  assert.equal(await unread(await modelTabId(panel, restored.id)).count(), 0);
  console.log('LT15: Arbora kept the restored read tab out of Unread and added the new background tab.');
}, undefined, { restoreLastSession: true }).catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
