'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const feedback = import('../../src/panel/feedback.js');

async function setup(t, button = false) {
  const { bindMenuDismissal } = await feedback;
  const panel = new EventTarget();
  const window = new EventTarget();
  globalThis.document = panel;
  globalThis.window = window;
  const listeners = new AbortController();
  t.after(() => {
    listeners.abort();
    delete globalThis.document;
    delete globalThis.window;
  });

  const dismissals = [];
  const popup = { contains: (target) => target === 'menu' };
  const trigger = button ? { contains: (target) => target === 'trigger' } : undefined;
  bindMenuDismissal(popup, trigger, (restoreFocus = false) => dismissals.push(restoreFocus), listeners.signal);

  function dispatch(type, properties) {
    const event = Object.assign(new Event(type, { cancelable: true }), properties);
    panel.dispatchEvent(event);
    return event;
  }
  function click(type, target) {
    const event = new Event(type);
    Object.defineProperty(event, 'target', { value: target });
    panel.dispatchEvent(event);
  }
  return { panel, window, listeners, dismissals, dispatch, click };
}

test('CM3: outside click and contextmenu dismiss, with a click exception for the menu toggle', async (t) => {
  const { dismissals, click } = await setup(t, true);
  click('click', 'menu');
  click('contextmenu', 'menu');
  click('click', 'trigger');
  assert.deepEqual(dismissals, []);

  click('click', 'outside');
  click('contextmenu', 'outside');
  click('contextmenu', 'trigger');
  assert.deepEqual(dismissals, [false, false, false]);
});

test('CM3: Esc restores focus, hidden panels and blur dismiss, and abort detaches listeners', async (t) => {
  const { panel, window, listeners, dismissals, dispatch, click } = await setup(t);
  dispatch('keydown', { key: 'Escape', isComposing: true });
  dispatch('keydown', { key: 'Enter' });
  panel.hidden = false;
  dispatch('visibilitychange');
  assert.deepEqual(dismissals, []);

  assert.equal(dispatch('keydown', { key: 'Escape' }).defaultPrevented, true);
  panel.hidden = true;
  dispatch('visibilitychange');
  window.dispatchEvent(new Event('blur'));
  click('click', 'outside');
  assert.deepEqual(dismissals, [true, false, false, false]);

  listeners.abort();
  assert.equal(dispatch('keydown', { key: 'Escape' }).defaultPrevented, false);
  dispatch('visibilitychange');
  window.dispatchEvent(new Event('blur'));
  click('contextmenu', 'outside');
  assert.equal(dismissals.length, 4);
});
