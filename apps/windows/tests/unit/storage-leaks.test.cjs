'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { scanStorage } = require('../e2e/storage-leaks.cjs');

test('H5 storage scan detects raw and encoded keys, and reports only the location and secret kind', async (t) => {
  const bytes = Uint8Array.from({ length: 32 }, (_, index) => 255 - index);
  bytes.set([0, 34, 92]);
  const buffer = Buffer.from(bytes);
  const passphrase = 'Synthetic storage scan passphrase';
  const secrets = [
    { kind: 'passphrase', text: passphrase },
    { kind: 'master key', bytes: [...bytes] },
  ];
  let local;
  let session;
  globalThis.indexedDB = { databases: async () => [] };
  globalThis.chrome = { storage: {
    local: { get: async (keys) => { assert.equal(keys, null); return local; } },
    session: { get: async (keys) => { assert.equal(keys, null); return session; } },
  } };
  t.after(() => {
    delete globalThis.indexedDB;
    delete globalThis.chrome;
  });

  const cases = [
    ['base64 within a string', `prefix:${buffer.toString('base64')}:suffix`],
    ['unpadded base64url', buffer.toString('base64url')],
    ['uppercase hex', buffer.toString('hex').toUpperCase()],
    ['ArrayBuffer', bytes.buffer],
    ['typed array with an offset', Uint8Array.of(1, ...bytes, 2).subarray(1)],
    ['DataView', new DataView(bytes.buffer)],
    ['JSON byte array', JSON.stringify([1, ...bytes, 2])],
    ['JSON Buffer', JSON.stringify(buffer)],
    ['JSON typed array', JSON.stringify(bytes)],
    ['JSON binary string', JSON.stringify(buffer.toString('latin1'))],
    ['map key', new Map([[bytes, true]])],
    ['set entry', new Set([bytes])],
    ['extractable CryptoKey', await crypto.subtle.importKey('raw', bytes, 'AES-GCM', true, ['wrapKey'])],
  ];
  for (const [name, value] of cases) {
    await t.test(name, async () => {
      local = { [passphrase]: true };
      session = { nested: { value } };
      assert.deepEqual(await scanStorage(secrets), [
        { location: 'chrome.storage.local', kind: 'passphrase' },
        { location: 'chrome.storage.session', kind: 'master key' },
      ]);
    });
  }

  await t.test('partial bytes, opaque keys, and cycles', async () => {
    local = { partial: bytes.slice(1), view: bytes.subarray(0, 31) };
    local.self = local;
    session = { key: await crypto.subtle.importKey('raw', bytes, 'AES-GCM', false, ['wrapKey']) };
    assert.deepEqual(await scanStorage(secrets), []);
  });
});
