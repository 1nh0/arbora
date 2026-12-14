'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

test('TH2 / LS1 / ST-04: section header colours have separate hex defaults and reject non-hex values', async () => {
  const { normalizePreferences, paletteDefaults } = await import('../../src/shared/settings-preferences.js');
  assert.equal(paletteDefaults.light['section-header'], '#ececee');
  assert.equal(paletteDefaults.dark['section-header'], '#26262a');
  const values = normalizePreferences({ 'light.section-header': 'red', 'dark.section-header': '#123456' });
  assert.equal(values['light.section-header'], '#ececee');
  assert.equal(values['dark.section-header'], '#123456');
  assert.equal(normalizePreferences({ 'dark.section-header': 'blue' })['dark.section-header'], '#26262a');
});

test('Settings preferences preserve separate theme colours and normalize invalid or missing values', async () => {
  const { normalizePreferences, paletteDefaults } = await import('../../src/shared/settings-preferences.js');
  const values = normalizePreferences({
    'light.hover': '#345678', 'light.active': '#45678925', 'dark.hover': 'red',
    closeThreshold: -1, duplicateThreshold: 1.5, inactiveDays: 366, closedDays: 0,
    middleClick: 'reload', searchMode: 'list', unreadInTrees: false, activeDot: 'collapsed',
  });
  assert.equal(values['light.hover'], '#345678');
  assert.equal(values['light.active'], '#45678925');
  assert.equal(values['dark.hover'], paletteDefaults.dark.hover);
  assert.equal(values['dark.active'], '#a200ff40');
  assert.equal(values.closeThreshold, 8);
  assert.equal(values.duplicateThreshold, 10);
  assert.equal(values.inactiveDays, 7);
  assert.equal(values.closedDays, null);
  assert.equal(values.middleClick, 'reload');
  assert.equal(values.searchMode, 'list');
  assert.equal(values.unreadInTrees, false);
  assert.equal(values.activeDot, 'collapsed');
});

test('ST-06 policy: the shared threshold covers closing, deleting, waking and closing other duplicates', async () => {
  const { normalizePreferences, needsConfirmation } = await import('../../src/shared/settings-preferences.js');
  const values = normalizePreferences({ closeThreshold: 3, duplicateThreshold: 10 });
  for (const action of ['close-folder', 'close-tabs', 'delete-closed', 'wake-all', 'wake-tabs', 'close-other-duplicates']) {
    assert.equal(needsConfirmation(action, 3, values), false, action);
    assert.equal(needsConfirmation(action, 4, values), true, action);
  }
  assert.equal(needsConfirmation('duplicate', 4, values), false);
  assert.equal(needsConfirmation('duplicate', 11, values), true);
});

test('Tree icon uploads accept PNG, SVG and ICO up to 256 KiB', async () => {
  const { iconFileType, maxIconSize } = await import('../../src/shared/tree-icons.js');
  assert.equal(iconFileType({ name: 'Synthetic.PNG', size: maxIconSize }), 'image/png');
  assert.equal(iconFileType({ name: 'Synthetic.svg', size: 20 * 1024 }), 'image/svg+xml');
  assert.equal(iconFileType({ name: 'Synthetic.ico', size: 32 }), 'image/x-icon');
  assert.throws(() => iconFileType({ name: 'Synthetic.png', size: maxIconSize + 1 }), RangeError);
  assert.throws(() => iconFileType({ name: 'Synthetic.txt', size: 24 }), TypeError);
  assert.throws(() => iconFileType({ name: 'Synthetic.ico', size: 0 }), TypeError);
});

test('CL9 expires nested closed entries and window groups by age, preserving fresh entries and their order', async () => {
  const { expireClosedGroups, countClosedTabs } = await import('../../src/shared/closed-history.js');
  const now = Date.parse('2026-11-25T18:00:00Z');
  const old = '2026-11-21T18:00:00Z';
  const cutoff = '2026-11-22T18:00:00Z';
  const recent = '2026-11-25T17:00:00Z';
  const tab = (closedAt) => ({ kind: 'tab', closedAt });
  const folder = (children, closedAt) => ({ kind: 'folder', closedAt, children });
  const fresh = tab(recent);
  const atCutoff = tab(cutoff);
  const groups = [
    { windowRef: 'open', items: [tab(old), folder([tab(old), atCutoff]), fresh] },
    { closedWindow: { closedAt: old }, items: [tab(undefined)] },
    { closedWindow: { closedAt: recent }, items: [folder([tab(undefined)])] },
    { windowRef: 'another', items: [folder([tab(old)], old)] },
  ];

  assert.equal(expireClosedGroups(groups, null, now), groups);
  assert.equal(countClosedTabs(groups), 7);
  const kept = expireClosedGroups(groups, 3, now);
  assert.deepEqual(kept, [
    { windowRef: 'open', items: [folder([atCutoff]), fresh] },
    groups[2],
  ]);
  assert.equal(countClosedTabs(kept), 3);
  assert.equal(countClosedTabs(groups), 7);
  assert.equal(expireClosedGroups(kept, 3, now), kept);
});
