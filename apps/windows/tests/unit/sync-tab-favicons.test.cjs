'use strict';

const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const test = require('node:test');

const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAYAAABzenr0AAAAL0lEQVR4nO3OIQEAAAgDMMIRjnB0ghg3E/Ornr2kEhAQEBAQEBAQEBAQEBAQSAceyutcl27q+AMAAAAASUVORK5CYII=',
  'base64',
);
const page = 'https://synthetic.example.test/';
const device = { deviceId: '1234', deviceName: 'Synthetic Icons', installKey: btoa('x'.repeat(16)), appVersion: '0.9.9' };

async function fixture() {
  const { createLiveState, createWindow, createTab } = await import('../../src/shared/live-model.js');
  const { buildSessionDocument } = await import('../../src/shared/session-document.js');
  const state = createLiveState();
  const window = createWindow();
  window.trees[0].children.push(
    createTab({ url: page, title: 'One' }),
    createTab({ url: page, title: 'Two' }),
    createTab({ url: page + 'other', title: 'Three' }),
    createTab({ url: 'about:blank', title: 'Internal' }),
  );
  const privateTab = createTab({ url: 'https://private.example.test/', title: 'Synthetic private tab' });
  privateTab.incognito = true;
  window.trees[0].children.push(privateTab);
  state.windows.push(window);
  return buildSessionDocument(state, { fileType: 'current', platform: 'windows' }, device,
    async () => new Map(), { sync: true });
}

const rows = (doc) => doc.trees.windows[0].trees[0].children;

test('capture looks up each web page once and stores one image for identical PNG bytes', async () => {
  const { captureTabFavicons } = await import('../../src/sync/tab-favicons.js');
  const doc = await fixture();
  const requests = [];
  await captureTabFavicons(doc, async (url) => { requests.push(url); return png; });
  assert.deepEqual(requests, [page, page + 'other'], 'private and internal pages were not queried');
  const id = createHash('sha256').update(png).digest('hex');
  assert.deepEqual(doc.tabFavicons, { [id]: png.toString('base64') });
  assert.deepEqual(rows(doc).map((tab) => tab.faviconId), [id, id, id, undefined]);

  const local = await fixture();
  local.closed = { groups: [] };
  await captureTabFavicons(local, async () => assert.fail('Local session should not use the cache'));
  assert.equal(local.tabFavicons, undefined);
});

test('encrypted sync keeps valid icons and drops malformed or unreferenced optional entries', async () => {
  const { captureTabFavicons } = await import('../../src/sync/tab-favicons.js');
  const { readDeviceFile } = await import('../../src/sync/sync-files.js');
  const { readSessionDocument } = await import('../../src/shared/session-document.js');
  const { encryptSession, newPassphraseKey, createMasterCredential } = await import('../../src/shared/session-crypto.js');
  const passphrase = 'Synthetic favicon passphrase';
  const credential = await createMasterCredential(await newPassphraseKey(passphrase, passphrase));
  const doc = await fixture();
  await captureTabFavicons(doc, async () => png);
  const [first, second, third, internal] = rows(doc);
  const id = first.faviconId;
  const invalid = 'f'.repeat(64);
  const oversized = 'e'.repeat(64);
  second.faviconId = invalid;
  third.faviconId = oversized;
  internal.faviconId = id;
  doc.tabFavicons[invalid] = btoa('Synthetic invalid PNG');
  doc.tabFavicons[oversized] = Buffer.alloc(8193).toString('base64');
  doc.tabFavicons['a'.repeat(64)] = png.toString('base64');

  const serialized = await encryptSession(doc, credential);
  const result = await readDeviceFile(serialized, credential);
  assert.deepEqual(rows(result).map((tab) => tab.faviconId), [id, undefined, undefined, undefined]);
  assert.deepEqual(result.tabFavicons, { [id]: png.toString('base64') });
  assert.equal(rows(result).length, 4);
  const base = readSessionDocument(doc, { sync: true });
  assert.equal(rows(base).length, 4);
  assert.equal(base.tabFavicons, undefined, 'the base session reader ignores the optional sync data');
  assert.ok(rows(base).every((tab) => tab.faviconId === undefined));
});

test('browser capture uses the extension cache only and omits the generic globe', async (t) => {
  const { captureTabFavicons } = await import('../../src/sync/tab-favicons.js');
  const names = ['chrome', 'fetch', 'createImageBitmap', 'OffscreenCanvas'];
  const globals = Object.fromEntries(names.map((key) => [key, globalThis[key]]));
  t.after(() => {
    for (const key of names) {
      if (globals[key] === undefined) delete globalThis[key];
      else globalThis[key] = globals[key];
    }
  });

  const calls = [];
  globalThis.chrome = { runtime: { getURL: (path) => 'chrome-extension://synthetic' + path } };
  globalThis.fetch = async (endpoint) => {
    calls.push(endpoint);
    const url = endpoint.searchParams.get('pageUrl');
    return new Response(url === page ? png : Buffer.alloc(80));
  };
  let rasters = 0;
  globalThis.createImageBitmap = async () => ({ width: 32, height: 32, close() {} });
  globalThis.OffscreenCanvas = class {
    getContext() { return { drawImage() { rasters++; } }; }
    async convertToBlob() { return new Blob([png], { type: 'image/png' }); }
  };

  const doc = await fixture();
  await captureTabFavicons(doc);
  assert.equal(rasters, 1);
  assert.equal(Object.keys(doc.tabFavicons).length, 1);
  assert.ok(rows(doc)[0].faviconId);
  assert.equal(rows(doc)[2].faviconId, undefined, 'generic image was omitted');
  assert.deepEqual(calls.map((url) => url.searchParams.get('pageUrl')), [
    'https://arbora-no-icon.invalid/', page, page + 'other',
  ]);
  assert.ok(calls.every((url) => url.protocol === 'chrome-extension:' && url.pathname === '/_favicon/'));
});
