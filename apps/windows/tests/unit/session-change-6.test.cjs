'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const handlers = new Proxy({}, { get: (_, name) => () => name });

test('Session change 6: Closed menus use Clear labels and optional Clear All', async () => {
  const { closedItemMenu, closedWindowMenu, closedMenu, treeMenu, treesMenu } =
    await import('../../src/panel/context-menus.js');
  const closedHandlers = { restore() {}, copyUrl() {}, remove() {} };
  assert.deepEqual(closedItemMenu('tab', 1, closedHandlers).map((entry) => entry?.label),
    ['Restore', 'Copy URL', undefined, 'Clear']);
  assert.deepEqual(closedItemMenu('folder', 4, closedHandlers).map((entry) => entry?.label),
    ['Restore 4 Folders', undefined, 'Clear 4 Folders']);
  assert.deepEqual(closedWindowMenu(closedHandlers).map((entry) => entry?.label), ['Restore Window', undefined, 'Clear']);
  assert.ok(closedMenu(handlers, { views: {}, toggleView() {} }).some((entry) => entry?.label === 'Clear All'));
  assert.ok(!closedMenu({}, { views: {}, toggleView() {} })
    .some((entry) => entry?.label === 'Clear All'));
  assert.ok(treeMenu(handlers, { views: {}, toggleView() {} }).some((entry) => entry?.label === 'Change Icon…'));
  assert.ok(!treeMenu(handlers, { views: {}, toggleView() {}, incognito: true }).some((entry) => entry?.label === 'Change Icon…'));
  assert.ok(treesMenu(handlers, { views: {}, toggleView() {} }).some((entry) => entry?.label === 'Rename Window'));
  assert.ok(!treesMenu({}, { views: {}, toggleView() {} })
    .some((entry) => entry?.label === 'Rename Window'));
});

test('Session change 6: any standard emoji resolves and Recently used is unique, newest first, and capped', async (t) => {
  const store = {};
  const previous = globalThis.chrome;
  globalThis.chrome = { storage: { local: {
    get: async (key) => key === null ? {} : { [key]: store[key] },
    set: async (values) => Object.assign(store, values),
  } } };
  t.after(() => { if (previous === undefined) delete globalThis.chrome; else globalThis.chrome = previous; });
  const icons = await import('../../src/shared/tree-icons.js');
  const all = await icons.readTreeIcons();
  assert.equal(all.get('emoji-🦄')?.text, '🦄');
  assert.equal(all.has('emoji-not-an-emoji'), false);
  for (const emoji of ['😀', ...Array.from({ length: 33 }, (_, index) => String.fromCodePoint(0x1f600 + index))]) {
    await icons.rememberEmoji(emoji);
  }
  await icons.rememberEmoji('😀');
  const recent = await icons.readRecentEmoji();
  assert.equal(recent.length, 32);
  assert.equal(recent[0], '😀');
  assert.equal(new Set(recent).size, recent.length);
});

test('Session change 6: invalid browserOrder is dropped while the session opens', async () => {
  const { buildSessionDocument, readSessionDocument } = await import('../../src/shared/session-document.js');
  const { createLiveState, createWindow, createTab } = await import('../../src/shared/live-model.js');
  const state = createLiveState();
  const window = createWindow();
  window.trees[0].children.push(createTab({ url: 'about:blank', title: 'Synthetic' }));
  state.windows.push(window);
  const source = await buildSessionDocument(state, { fileType: 'current', scope: 'full' }, {
    deviceId: 'abcd', deviceName: 'Synthetic Device', installKey: 'AAAAAAAAAAAAAAAAAAAAAA==', appVersion: '0.7.6',
  }, async () => new Map());
  source.trees.windows[0].browserOrder = ['not-a-tab'];
  const result = readSessionDocument(source);
  assert.equal(Object.hasOwn(result.trees.windows[0], 'browserOrder'), false);
  assert.equal(result.trees.windows.length, 1);
});
