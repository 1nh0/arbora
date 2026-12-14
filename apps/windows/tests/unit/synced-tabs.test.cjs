'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

test('YT3 / SL3: synced update wording', async () => {
  const { updatedText } = await import('../../src/panel/tree-controller.js');
  const now = Date.parse('2026-12-01T12:00:00.000Z');
  const text = (age) => updatedText(new Date(now - age).toISOString(), now);
  assert.equal(text(0), '· updated just now');
  assert.equal(text(2 * 60_000), '· updated 2 min ago');
  assert.equal(text(3 * 60 * 60_000), '· updated 3 h ago');
  assert.equal(text(2 * 24 * 60 * 60_000), '· updated 2 days ago');
});
