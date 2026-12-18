'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const dir = path.join(__dirname, '..');
function loadWorker() {
  const listeners = {};
  const hook = name => ({addListener: fn => { listeners[name] = fn; }});
  const chrome = {
    runtime: {id: 'x', getManifest: () => ({version: '0.5.0'}), getURL: p => 'chrome-extension://x/' + p,
      onMessage: hook('message'), onStartup: hook('startup'), onInstalled: hook('installed'), sendMessage: () => Promise.resolve()},
    tabs: {onCreated: hook('tabs'), onUpdated: hook('tabs2')}, tabGroups: {}, alarms: {onAlarm: hook('alarm'), create: async () => {}, clear: async () => {}},
  };
  globalThis.chrome = chrome;
  globalThis.indexedDB = undefined;
  for (const file of ['sync-crypto.js', 'sync-files.js', 'tab-favicons.js', 'sync-document.js', 'sync-location.js', 'sync-store.js', 'sync-engine.js', 'sync-worker.js']) {
    vm.runInThisContext(fs.readFileSync(path.join(dir, file), 'utf8'), {filename: file});
  }
  return {listeners};
}

test('worker: only Arbora’s page, as tab view or pop-up, may talk to sync, and unknown messages are ignored', async () => {
  const {listeners} = loadWorker();
  assert.equal(globalThis.ArboraSyncWorker.CHANNEL, 'ArboraSyncV1');
  assert.equal(listeners.message({channel: 'other', action: 'STATUS'}, {}, () => {}), false);
  let reply;
  assert.equal(listeners.message({channel: 'ArboraSyncV1', action: 'STATUS'}, {id: 'x', url: 'chrome-extension://x/other.html'}, r => { reply = r; }), false);
  assert.equal(reply.ok, false);
  for (const page of ['dashboard.html', 'dashboard.html?popup'])
    assert.equal(listeners.message({channel: 'ArboraSyncV1', action: 'STATUS'}, {id: 'x', url: 'chrome-extension://x/' + page}, () => {}), true, page);
  assert.equal(listeners.message({channel: 'ArboraSyncV1', action: 'constructor'}, {id: 'x'}, () => {}), false);
});
