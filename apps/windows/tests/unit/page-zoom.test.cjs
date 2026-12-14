'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

test('Settings zoom is configured per-tab, restored for that tab only, and errors are swallowed', async () => {
  const { createPageZoom } = await import('../../src/background/page-zoom.js');
  const { ensure100PercentZoom } = await import('../../src/shared/page-zoom.js');
  const listeners = {};
  const calls = [];
  const url = 'chrome-extension://test-extension/src/settings/settings.html';
  const perTab = { mode: 'automatic', scope: 'per-tab' };
  let settings = { mode: 'automatic', scope: 'per-origin' };
  let factor = 0.8;
  let inspections = 0;
  function emitZoom(tabId, newZoomFactor) {
    // Cap feedback even if a regression makes the listener reapply on every event.
    if (calls.length < 10) void listeners.zoom({ tabId, newZoomFactor });
  }
  const chrome = {
    runtime: { id: 'test-extension' },
    tabs: {
      get: async (id) => {
        inspections++;
        return { id, url };
      },
      query: async () => [],
      getZoomSettings: async () => settings,
      getZoom: async () => factor,
      setZoomSettings: async (tabId, value) => {
        calls.push(['settings', tabId, value]);
        settings = value;
        emitZoom(tabId, factor);
      },
      setZoom: async (tabId, value) => {
        calls.push(['zoom', tabId, value]);
        factor = value;
        emitZoom(tabId, value);
      },
      onCreated: { addListener: (fn) => { listeners.created = fn; } },
      onUpdated: { addListener: (fn) => { listeners.updated = fn; } },
      onRemoved: { addListener: (fn) => { listeners.removed = fn; } },
      onZoomChange: { addListener: (fn) => { listeners.zoom = fn; } },
    },
  };
  const zoom = createPageZoom(chrome);
  await zoom.inspect(8);
  assert.equal(await ensure100PercentZoom(chrome.tabs, 8), true);
  const initialCalls = [['settings', 8, perTab], ['zoom', 8, 1]];
  assert.deepEqual(calls, initialCalls);

  listeners.updated(8, { title: 'Synthetic title' }, { id: 8, url });
  assert.equal(inspections, 1);
  listeners.updated(8, { status: 'complete' }, { id: 8, url });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(inspections, 2);
  await listeners.zoom({ tabId: 9, newZoomFactor: 0.8 });
  await listeners.zoom({ tabId: 8, newZoomFactor: 1 });
  assert.deepEqual(calls, initialCalls);

  factor = 0.8;
  await listeners.zoom({ tabId: 8, newZoomFactor: factor });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(calls, [...initialCalls, ['zoom', 8, 1]]);

  chrome.tabs.setZoom = async () => { throw new Error('tab closed'); };
  await assert.doesNotReject(listeners.zoom({ tabId: 8, newZoomFactor: 0.8 }));
  settings = { mode: 'automatic', scope: 'per-origin' };
  chrome.tabs.setZoomSettings = async () => { throw new Error('tab closed'); };
  assert.equal(await ensure100PercentZoom(chrome.tabs, 8), false);
});

test('panel zoom skips writes when already configured and handles a missing tab ID', async () => {
  const { setPanelZoom } = await import('../../src/panel/page-zoom.js');
  const calls = [];
  let factor = 1;
  let tab = { id: 5 };
  let scope = 'per-origin';
  const chrome = {
    tabs: {
      getCurrent: async () => tab,
      getZoomSettings: async () => ({ mode: 'automatic', scope }),
      getZoom: async () => factor,
      setZoomSettings: async (...args) => calls.push(['settings', ...args]),
      setZoom: async (...args) => calls.push(['zoom', ...args]),
    },
  };
  assert.equal(await setPanelZoom(chrome), true);
  assert.deepEqual(calls, []);

  factor = 0.8;
  scope = 'per-tab';
  assert.equal(await setPanelZoom(chrome), true);
  assert.deepEqual(calls, [['zoom', 5, 1]]);

  tab = undefined;
  assert.equal(await setPanelZoom(chrome), false);
  assert.deepEqual(calls, [['zoom', 5, 1]]);
});

function mockEvent() {
  let listener;
  return {
    addListener(fn) { listener = fn; },
    emit(...args) { return listener?.(...args); },
  };
}

test('the panel zoom guard coalesces repeated events and ignores its own reset', async () => {
  const { createPageZoom } = await import('../../src/background/page-zoom.js');
  const tabId = 5;
  const calls = [];
  const onZoomChange = mockEvent();
  const onConnect = mockEvent();
  let factor = 1;
  let scope = 'per-origin';
  let rejectWrite = false;
  const emitZoom = (newZoomFactor, id = tabId) => onZoomChange.emit({ tabId: id, newZoomFactor });
  createPageZoom({
    runtime: { id: 'test-extension', onConnect },
    tabs: {
      onZoomChange,
      getZoom: async () => factor,
      getZoomSettings: async () => ({ mode: 'automatic', scope }),
      async setZoomSettings(id, value) {
        assert.equal(id, tabId);
        assert.deepEqual(value, { mode: 'automatic', scope: 'per-tab' });
        scope = value.scope;
        void emitZoom(factor);
      },
      async setZoom(id, value) {
        calls.push([id, value]);
        if (rejectWrite) throw new Error('Temporary zoom API failure');
        factor = value;
        // Bound the simulated feedback even if the guard regresses.
        if (calls.length < 10) void emitZoom(value);
      },
    },
  });

  function connect(path) {
    const port = {
      name: 'tree-panel',
      sender: { id: 'test-extension', url: `chrome-extension://test-extension/${path}` },
      onMessage: mockEvent(),
      onDisconnect: mockEvent(),
    };
    onConnect.emit(port);
    port.onMessage.emit({ action: { type: 'connect', panelTabId: tabId } });
    return port;
  }

  factor = 0.8;
  connect('src/panel/panel.html-other');
  await emitZoom(factor);
  assert.deepEqual(calls, []);

  factor = 1;
  const panel = connect('src/panel/panel.html');
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(calls, []);

  factor = 0.8;
  await emitZoom(factor, tabId + 1);
  assert.deepEqual(calls, []);
  await Promise.all([emitZoom(factor), emitZoom(factor), emitZoom(factor)]);
  await emitZoom(0.8);
  assert.equal(factor, 1);
  assert.equal(scope, 'per-tab');
  assert.deepEqual(calls, [[tabId, 1]]);

  rejectWrite = true;
  factor = 0.9;
  await assert.doesNotReject(emitZoom(factor));
  assert.equal(factor, 0.9);
  rejectWrite = false;
  await emitZoom(factor);
  assert.equal(factor, 1);
  assert.deepEqual(calls, [[tabId, 1], [tabId, 1], [tabId, 1]]);

  panel.onDisconnect.emit();
  factor = 0.8;
  await emitZoom(factor);
  assert.equal(factor, 0.8);
  connect('src/panel/panel.html');
  await emitZoom(factor);
  assert.equal(factor, 1);
  assert.deepEqual(calls, Array.from({ length: 4 }, () => [tabId, 1]));
});
