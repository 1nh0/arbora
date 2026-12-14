'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

test('NS5: session documents save and read the native browser tab order', async () => {
  const { buildSessionDocument, readSessionDocument } = await import('../../src/shared/session-document.js');
  const { createLiveState, createWindow, createTab } = await import('../../src/shared/live-model.js');
  const state = createLiveState();
  const window = createWindow();
  const first = createTab({ url: 'https://one.invalid/', title: 'Synthetic One' });
  const second = createTab({ url: 'https://two.invalid/', title: 'Synthetic Two' });
  window.trees[0].children.push(first, second);
  window.active = first.id;
  window.browserOrder = [second.id, first.id];
  state.windows.push(window);
  const device = {
    deviceId: 'abcd', deviceName: 'Synthetic Device', installKey: 'AAAAAAAAAAAAAAAAAAAAAA==', appVersion: '0.7.5',
  };
  const document = await buildSessionDocument(state, { fileType: 'current', scope: 'full' }, device, async () => new Map());
  assert.deepEqual(document.trees.windows[0].browserOrder, [second.id, first.id]);
  assert.deepEqual(readSessionDocument(document).trees.windows[0].browserOrder, [second.id, first.id]);
});

test('NS5: a saved session without browserOrder remains readable', async () => {
  const { buildSessionDocument, readSessionDocument } = await import('../../src/shared/session-document.js');
  const { createLiveState, createWindow, createTab } = await import('../../src/shared/live-model.js');
  const state = createLiveState();
  const window = createWindow();
  window.trees[0].children.push(createTab({ url: 'https://one.invalid/', title: 'Synthetic One' }));
  state.windows.push(window);
  const document = await buildSessionDocument(state, { fileType: 'current', scope: 'full' }, {
    deviceId: 'abcd', deviceName: 'Synthetic Device', installKey: 'AAAAAAAAAAAAAAAAAAAAAA==', appVersion: '0.7.5',
  }, async () => new Map());
  delete document.trees.windows[0].browserOrder;
  assert.equal(Object.hasOwn(readSessionDocument(document).trees.windows[0], 'browserOrder'), false);
});

test('Restore experiments: restore mode defaults to “As is”', async () => {
  const { readRestoreMode } = await import('../../src/shared/debug-settings.js');
  const previous = globalThis.chrome;
  globalThis.chrome = { storage: { local: { get: async () => ({}) } } };
  try {
    assert.equal(await readRestoreMode(), 'as-is');
  } finally {
    if (previous === undefined) delete globalThis.chrome;
    else globalThis.chrome = previous;
  }
});
