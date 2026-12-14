'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const module_ = import('../../src/shared/synced-restore.js');
const tab = { id: 't1', kind: 'tab', url: 'https://example.test/a', title: 'A' };

test('Restore: the three modes are Add, Replace and New window', async () => {
  const { restoreModes } = await module_;
  assert.deepEqual(restoreModes, ['add', 'replace', 'window']);
});

test('Restore: a synced Tree replaces into one new window, the default Tree taking the device name', async () => {
  const { syncedReplaceWindows } = await module_;
  const tree = { id: 'd', kind: 'tree', name: 'Default', isDefault: true, children: [tab] };
  const windows = syncedReplaceWindows('tree', { item: tree, deviceName: 'Laptop' });
  assert.equal(windows.length, 1);
  const [empty, restored] = windows[0].trees;
  assert.equal(empty.isDefault, true);
  assert.equal(restored.name, 'Laptop');
  assert.equal(restored.isDefault, false);
  assert.deepEqual(restored.children, [tab]);
});

test('Restore: a synced folder comes in inside a Tree named after it', async () => {
  const { syncedReplaceWindows } = await module_;
  const folder = { id: 'f', kind: 'folder', name: 'Reading', expanded: true, children: [tab] };
  const [window] = syncedReplaceWindows('folder', { item: folder, deviceName: 'Laptop' });
  assert.equal(window.trees[1].name, 'Reading');
  assert.deepEqual(window.trees[1].children, [folder]);
});

test('Restore: a device keeps one window each; a window is one window; bad input is refused', async () => {
  const { syncedReplaceWindows } = await module_;
  const one = { id: 'w1', trees: [] };
  const two = { id: 'w2', trees: [] };
  assert.deepEqual(syncedReplaceWindows('device', { windows: [one, two] }), [one, two]);
  assert.deepEqual(syncedReplaceWindows('window', { windows: [one] }), [one]);
  assert.throws(() => syncedReplaceWindows('device', { windows: [] }), /no longer available/);
  assert.throws(() => syncedReplaceWindows('tree', { item: { kind: 'folder' } }), /no longer available/);
});

test('Restore: each scope has wording for all three modes', async () => {
  const { restoreWords } = await module_;
  for (const scope of ['device', 'window', 'tree', 'folder']) {
    const words = restoreWords(scope);
    for (const mode of ['add', 'replace', 'window']) assert.ok(words[mode].length > 10);
  }
});
