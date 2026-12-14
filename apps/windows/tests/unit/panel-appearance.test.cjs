'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

test('font size defaults to 13 px and preserves every supported stored value', async () => {
  const { normalizeAppearance, appearanceDefaults } = await import('../../src/shared/appearance.js');
  assert.equal(appearanceDefaults.fontSize, 13);
  assert.equal(normalizeAppearance({}).fontSize, 13);
  for (let fontSize = 10; fontSize <= 20; fontSize++) {
    assert.equal(normalizeAppearance({ fontSize }).fontSize, fontSize);
  }
});

test('Appearance defaults are used for missing or unsupported preferences', async () => {
  const { normalizeAppearance, appearanceDefaults } = await import('../../src/shared/appearance.js');
  assert.deepEqual(normalizeAppearance({
    fontSize: 21, theme: 'purple', hoverClose: 'false', dividerStyle: 'double',
    dividerColor: 'red', dividerWidth: 0, dividerLength: 5, dividerAlign: 'middle',
  }), appearanceDefaults);
  assert.deepEqual(normalizeAppearance(), appearanceDefaults);
  assert.deepEqual(normalizeAppearance({
    fontSize: 20, theme: 'dark', hoverClose: false, dividerStyle: 'dashed',
    dividerColor: '#123456', dividerWidth: 6,
  }), {
    fontSize: 20, theme: 'dark', hoverClose: false, dividerStyle: 'dashed',
    dividerColor: '#123456', dividerWidth: 6, dividerLength: 100, dividerAlign: 'center',
  });
});

test('CS2 / LS1: divider length accepts 10–100 and alignment accepts left, center and right', async () => {
  const { normalizeAppearance } = await import('../../src/shared/appearance.js');
  for (const [dividerLength, dividerAlign] of [[10, 'left'], [50, 'center'], [100, 'right']]) {
    const normalized = normalizeAppearance({ dividerLength, dividerAlign });
    assert.equal(normalized.dividerLength, dividerLength);
    assert.equal(normalized.dividerAlign, dividerAlign);
  }
  for (const dividerLength of [undefined, 9, 101, 50.5]) {
    const normalized = normalizeAppearance({ dividerLength, dividerAlign: 'middle' });
    assert.equal(normalized.dividerLength, 100);
    assert.equal(normalized.dividerAlign, 'center');
  }
});

test('theme resolution follows the system only in Follow Windows mode', async () => {
  const { resolveTheme } = await import('../../src/shared/appearance.js');
  assert.equal(resolveTheme('system', false), 'light');
  assert.equal(resolveTheme('system', true), 'dark');
  assert.equal(resolveTheme('light', true), 'light');
  assert.equal(resolveTheme('dark', false), 'dark');
});

test('Tree icons resolve to bundled or supported image sources with a 256 KiB limit', async () => {
  const { treeIconSource } = await import('../../src/panel/icons.js');
  assert.equal(treeIconSource(), '/icons/folder.svg');
  assert.equal(treeIconSource({ type: 'builtin', file: 'star.svg' }), '/icons/trees/star.svg');
  assert.equal(treeIconSource({ type: 'builtin', file: '../star.svg' }), '/icons/folder.svg');
  assert.equal(treeIconSource({ type: 'image', mime: 'image/svg+xml', data: 'PHN2Zy8+' }),
    'data:image/svg+xml;base64,PHN2Zy8+');
  assert.match(treeIconSource({ type: 'image', mime: 'image/png', data: Buffer.alloc(256 * 1024).toString('base64') }),
    /^data:image\/png;base64,/);
  assert.equal(treeIconSource({ type: 'image', mime: 'image/png', data: Buffer.alloc(256 * 1024 + 1).toString('base64') }),
    '/icons/folder.svg');
  assert.equal(treeIconSource({ type: 'image', mime: 'text/html', data: 'PHN2Zy8+' }), '/icons/folder.svg');
});
