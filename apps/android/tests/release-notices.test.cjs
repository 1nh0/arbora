'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const {EXT, ROOT, loadBrowserScript} = require('./session-helpers.cjs');

const feed = 'https://github.com/example/releases/releases/download/update-feed/android-updates.xml';
const asset = 'https://github.com/example/releases/releases/download/v0.9.0/arbora-android-0.9.0.crx';
const ns = 'http://www.google.com/update2/response';
const id = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const tick = () => new Promise(resolve => setImmediate(resolve));

function launch({manifest = {version: '0.8.9', update_url: feed}, saved = {}, installType = 'normal'} = {}) {
  const fields = Object.fromEntries(['[role="status"]', 'a', 'button', 'input'].map(key => [key, {
    addEventListener(type, action) { this[type] = action; },
    reportValidity() { return true; },
  }]));
  const element = () => ({hidden: true, querySelector: key => fields[key]});
  const settings = element(), notice = element(), changes = [];
  let requests = 0, opened;
  const node = (localName, attributes, children = []) => ({localName, namespaceURI: ns, children,
    getAttribute: key => attributes[key]});
  const root = node('gupdate', {}, [node('app', {appid: id}, [node('updatecheck', {version: '0.9.0', codebase: asset})])]);
  loadBrowserScript('release-notices.js', {
    chrome: {
      runtime: {id, getManifest: () => manifest},
      management: {getSelf: async () => ({installType})},
      permissions: {contains: async () => true, request: async () => true},
      storage: {
        onChanged: {addListener(action) { changes.push(action); }},
        local: {
          get: async keys => Object.fromEntries([].concat(keys).map(key => [key, saved[key]])),
          set: async values => {
            Object.assign(saved, values);
            for (const listener of changes) listener(values, 'local');
          },
        },
      },
    },
    document: {querySelector: key => key === '[data-release-notice]' ? notice : settings,
      addEventListener(type, action) { opened = action; }},
    navigator: {locks: {request: async (_name, action) => action()}},
    AbortSignal,
    DOMParser: class { parseFromString() { return {documentElement: root}; } },
    fetch: async url => {
      requests++;
      assert.equal(url.href, feed);
      return {ok: true, text: async () => '<synthetic-feed/>'};
    },
  });
  return {fields, settings, notice, saved, requests: () => requests, open: () => opened()};
}

test('RN1 and RN2: off by default, manual notice persists until dismissed and elapsed hours gate automatic checks', async () => {
  const run = launch();
  await tick();
  assert.equal(run.fields.input.value, '0');
  assert.equal(run.requests(), 0);
  await run.fields.button.click();
  await tick();
  assert.equal(run.requests(), 1);
  assert.equal(run.notice.hidden, false);
  assert.match(run.fields.a.href, /\/releases\/tag\/v0\.9\.0$/);
  run.fields.button.onclick();
  await tick();
  assert.equal(run.notice.hidden, true);
  const recent = {...run.saved, arboraReleaseCheckHours: 6};
  const reopen = launch({saved: recent});
  await tick();
  assert.equal(reopen.requests(), 0);
  recent.arboraReleaseCheckResult.checkedAt -= 7 * 60 * 60 * 1000;
  reopen.open();
  await tick();
  assert.equal(reopen.requests(), 1);
  assert.equal(reopen.notice.hidden, true);
});

test('RN1: unpacked development builds stay idle and both packages ship the same implementation', async () => {
  const run = launch({installType: 'development'});
  await tick();
  assert.equal(run.requests(), 0);
  assert.equal(run.settings.hidden, true);
  assert.equal(fs.readFileSync(path.join(EXT, 'release-notices.js'), 'utf8'),
    fs.readFileSync(path.join(ROOT, 'apps/windows/src/shared/release-notices.js'), 'utf8'));
});
