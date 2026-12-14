'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const menusModule = import('../../src/panel/context-menus.js');
const labels = (items) => items.map((item) => item ? item.label : '|');
const actions = new Proxy({}, { get: (_target, key) => () => key });

test('SY3: synced-item menu labels and ordering', async () => {
  const menus = await menusModule;
  assert.deepEqual(labels(menus.syncedItemMenu('tab', actions)), ['Open', '|', 'Copy']);
  assert.deepEqual(labels(menus.syncedItemMenu('folder', { ...actions, views: [] })),
    ['Open', 'Restore…', '|', 'Copy', '|', 'Expand All Folders', 'Collapse All Folders', '|', 'Views']);
  assert.deepEqual(labels(menus.syncedItemMenu('window', { ...actions, views: [] }, { windowHasMultiple: true })),
    ['Open', 'Restore…', 'Save as Session', '|', 'Copy', '|', 'Expand All Folders', 'Collapse All Folders', '|', 'Views']);
});

test('YT7: device menu labels, order and callback routing', async () => {
  const menus = await menusModule;
  assert.deepEqual(labels(menus.syncedDeviceMenu(actions)),
    ['Open All in New Window', 'Restore…', '|', 'Save as Session', '|', 'Expand All Folders', 'Collapse All Folders']);
  assert.equal(menus.syncedDeviceMenu(actions)[0].run(), 'openAll');
  assert.equal(menus.syncedDeviceMenu(actions)[1].run(), 'restore');
  assert.equal(menus.syncedDeviceMenu(actions)[3].run(), 'save');
});

test('YO1: synced selection menu label and callback routing', async () => {
  const menus = await menusModule;
  assert.deepEqual(labels(menus.syncedSelectionMenu(3, actions)), ['Open 3 Tabs']);
  assert.equal(menus.syncedSelectionMenu(3, actions)[0].run(), 'open');
});
