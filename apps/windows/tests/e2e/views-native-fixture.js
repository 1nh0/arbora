// Only the disposable fixture loads this before the real worker. Pinned Windows
// Chromium can exit during native discard, so replay its onUpdated signal here.
const addListener = chrome.tabs.onUpdated.addListener.bind(chrome.tabs.onUpdated);
const listeners = [];
chrome.tabs.onUpdated.addListener = (listener) => {
  listeners.push(listener);
  addListener(listener);
};

globalThis.viewsFixture = {
  changes: [],
  setDiscarded(id, discarded) {
    for (const listener of listeners) listener(id, { discarded });
  },
};
chrome.tabs.discard = async (id) => {
  viewsFixture.changes.push(['discard', id]);
  viewsFixture.setDiscarded(id, true);
};
chrome.tabs.reload = async (id) => {
  viewsFixture.changes.push(['reload', id]);
  viewsFixture.setDiscarded(id, false);
};
