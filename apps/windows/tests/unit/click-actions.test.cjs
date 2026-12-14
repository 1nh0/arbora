'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const modules = import('../../src/shared/click-actions.js');
const tab = { id: 't1', kind: 'tab' };
const other = { id: 't2', kind: 'tab' };
const folder = { id: 'f1', kind: 'folder' };

test('CA-06: double-click on one of several selected items does nothing; on a single item it renames', async () => {
  const { canRenameOnDoubleClick } = await modules;
  assert.equal(canRenameOnDoubleClick(tab, new Set([tab.id, other.id])), false);
  assert.equal(canRenameOnDoubleClick(folder, new Set([folder.id, tab.id])), false);
  assert.equal(canRenameOnDoubleClick(tab, new Set([tab.id])), true);
  assert.equal(canRenameOnDoubleClick(tab, new Set([other.id, 'x'])), true, 'an unselected item is single');
  assert.equal(canRenameOnDoubleClick(folder, new Set()), true);
  assert.equal(canRenameOnDoubleClick({ id: 'd', kind: 'tree', isDefault: true }, new Set()), false, 'DT4');
  assert.equal(canRenameOnDoubleClick({ id: 'w', kind: 'tree' }, new Set()), true);
});

test('CA-04: middle-click runs the Settings action on a single tab only', async () => {
  const { middleClickAction } = await modules;
  const none = new Set();
  assert.deepEqual(middleClickAction(tab, none, 'close'), { type: 'close-tab' });
  for (const setting of ['hibernate', 'duplicate', 'reload']) {
    assert.deepEqual(middleClickAction(tab, none, setting), { type: 'tab-command', command: { type: setting, tabId: 't1' } });
  }
  assert.equal(middleClickAction(tab, none, 'nothing'), undefined);
  assert.equal(middleClickAction(folder, none, 'close'), undefined, 'folder');
  assert.equal(middleClickAction(tab, new Set([tab.id, other.id]), 'close'), undefined, 'multi-selection');
  assert.deepEqual(middleClickAction(tab, new Set([other.id]), 'close'), { type: 'close-tab' });
});
