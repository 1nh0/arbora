'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const feedback = import('../../src/panel/feedback.js');

test('FB3: submenu tries the right side first, then the left', async () => {
  const { submenuLeft } = await feedback;
  assert.equal(submenuLeft({ left: 250, right: 470 }, 220, 850), 470);
  assert.equal(submenuLeft({ left: 260, right: 480 }, 220, 600), 40);
  assert.equal(submenuLeft({ left: 156, right: 376 }, 220, 600), 376);
  assert.equal(submenuLeft({ left: 224, right: 444 }, 220, 600), 4);
});

test('FB3: submenu uses the roomier panel edge when neither side fits at the anchor', async () => {
  const { submenuLeft } = await feedback;
  assert.equal(submenuLeft({ left: 4, right: 224 }, 220, 250), 26);
  assert.equal(submenuLeft({ left: 114, right: 354.5 }, 220, 359), 4);
  assert.equal(submenuLeft({ left: 170, right: 390 }, 220, 600), 376);
  assert.equal(submenuLeft({ left: 190, right: 410 }, 220, 600), 376);
  assert.equal(submenuLeft({ left: 156, right: 376.25 }, 220, 600), 376);
});
