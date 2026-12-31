'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const tab = { id: 1, index: 0, windowId: 10 };
const second = { id: 2, index: 1, windowId: 10 };
const windows = { getAll: async () => [{ id: 10, tabs: [tab, second] }] };

test('#74: native adoption ignores a panel omitted from both tab listings', async t => {
  const { inventory } = await import('../../src/background/native-adoption.js');
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'chrome');
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, 'chrome', previous);
    else delete globalThis.chrome;
  });
  globalThis.chrome = { windows, tabs: { query: async () => [tab] } };
  assert.deepEqual((await inventory())[0].tabs, [tab]);
});

test('#74: preserve tabs opened between reads and respect negative indices in query results', async () => {
  const { readNativeWindows, isPanelTab } = await import('../../src/background/native-tab-filter.js');
  const tabs = { query: async ({ windowId }) => windowId === 10 ? [second] : [{ ...tab, index: -1 }] };
  const [snapshot] = await readNativeWindows({ windows, tabs });
  assert.deepEqual(snapshot.tabs.filter(t => !isPanelTab(t)), [second]);
  assert.equal(isPanelTab(tab), false);
});

test('#74: a failed global or window query leaves unmarked tabs intact', async () => {
  const { readNativeWindows, isPanelTab } = await import('../../src/background/native-tab-filter.js');
  for (const failFirst of [true, false]) {
    const tabs = { query: async ({ windowId }) => {
      if (failFirst || windowId === 10) throw Error('Synthetic query failure');
      return [tab];
    } };
    const [snapshot] = await readNativeWindows({ windows, tabs });
    assert.deepEqual(snapshot.tabs.filter(t => !isPanelTab(t)), [tab, second]);
  }
});
