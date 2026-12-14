'use strict';

// #331: windows, Trees, folders, the Trees heading, Closed (its groups and folders) and the Views
// start collapsed, and a new folder or Tree is collapsed too. That default is checked on its own
// (unit tests and the checks that assert `aria-expanded`). Scenarios about other behaviour open
// what they use first, through the same actions as the panel's triangles and Expand All, so they
// still see the rows they act on. Nothing here changes the extension under test.

// Opens every window, Tree, folder, the Closed section with its groups, paths and folders, the
// Views with their groups and the Trees heading, as they are now. Call it again after creating a
// folder or Tree. `page` is a panel page.
async function expandAll(page) {
  const error = await page.evaluate(() => new Promise((resolve) => {
    const port = chrome.runtime.connect({ name: 'tree-panel' });
    let ack = 0;
    let pending = 0;
    let sent = false;
    let failure = null;
    const finish = () => {
      port.disconnect();
      resolve(failure);
    };
    const timer = setTimeout(() => {
      failure = 'expandAll: no Trees data from the worker';
      finish();
    }, 10_000);
    const post = (action) => {
      pending += 1;
      port.postMessage({ action, ack: ++ack });
    };
    port.onMessage.addListener((message) => {
      if (message.done !== undefined) {
        if (message.error) failure ??= message.error;
        pending -= 1;
        if (sent && pending === 0) {
          clearTimeout(timer);
          finish();
        }
        return;
      }
      if (sent || !message.state || message.restoring) return;
      sent = true;
      const { windows, closed, viewExpanded = {} } = message.state;
      for (const window of windows) {
        post({ type: 'expand', id: window.id, expanded: true });
        post({ type: 'expand-all', id: window.id, expanded: true });
      }
      // A private panel has no Closed section; the worker refuses its actions there.
      if (!chrome.extension.inIncognitoContext) {
        if (closed?.groups?.length) post({ type: 'expand-all-closed', expanded: true });
        post({ type: 'expand-closed', expanded: true });
      }
      for (const key of Object.keys(viewExpanded)) post({ type: 'expand-view', key, expanded: true });
      if (pending === 0) {
        clearTimeout(timer);
        finish();
      }
    });
    (chrome.extension.inIncognitoContext ? Promise.resolve() : chrome.storage.local.set({ treesExpanded: true }))
      .then(() => chrome.windows.getCurrent())
      .then(({ id }) => port.postMessage({ action: { type: 'connect', windowId: id } }));
  }));
  if (error) throw new Error(error);
  // Duplicate view groups keep their state in the panel page (arboraDuplicateExpandedV1), not in the
  // worker: open them as a click on their header does.
  await page.evaluate(() => {
    for (const header of document.querySelectorAll('[data-tab-view] .section-subheader[aria-expanded="false"]')) header.click();
  });
}

// Waits until `locator` is visible, opening what is collapsed meanwhile: for rows that a worker
// change adds after the call (a close, a restore, a closed window), inside a collapsed parent.
async function reveal(page, locator, timeout = 15_000) {
  const deadline = Date.now() + timeout;
  for (;;) {
    if (await locator.first().isVisible().catch(() => false)) return;
    if (Date.now() > deadline) return locator.first().waitFor({ timeout: 1 });
    await expandAll(page);
    await locator.first().waitFor({ timeout: 250 }).catch(() => {});
  }
}

module.exports = { expandAll, reveal };
