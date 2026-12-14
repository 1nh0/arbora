'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const feedback = import('../../src/panel/feedback.js');

test('SB2: the menu aligns to the button in a 250 px panel', async () => {
  const { anchoredMenuPosition } = await feedback;
  assert.deepEqual(anchoredMenuPosition({ right: 242, bottom: 78 }, { width: 220, height: 150 },
    { width: 250, height: 700 }), { left: 22, top: 82 });
});

test('SB2: the menu clamps against each viewport edge when the anchor has insufficient space', async () => {
  const { anchoredMenuPosition } = await feedback;
  const menu = { width: 220, height: 150 };
  const viewport = { width: 250, height: 170 };
  assert.deepEqual(anchoredMenuPosition({ right: 200, bottom: -8 }, menu, viewport), { left: 4, top: 4 });
  assert.deepEqual(anchoredMenuPosition({ right: 255, bottom: 80 }, menu, viewport), { left: 26, top: 16 });
});
