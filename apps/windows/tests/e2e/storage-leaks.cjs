'use strict';

const { webcrypto: { subtle } } = require('node:crypto');

// Use the KDF and authenticated lock from a file produced by the fixture.
// Keep the exported reference bytes in test memory only.
async function encryptionSecrets(passphrase, { kdf, master }) {
  const material = await subtle.importKey('raw', Buffer.from(passphrase), 'PBKDF2', false, ['deriveKey']);
  const aes = { name: 'AES-GCM', length: 256 };
  const passphraseKey = await subtle.deriveKey({
    name: 'PBKDF2', hash: 'SHA-256', salt: Buffer.from(kdf.salt, 'base64'), iterations: kdf.iterations,
  }, material, aes, true, ['unwrapKey']);
  const masterKey = await subtle.unwrapKey('raw', Buffer.from(master.key, 'base64'), passphraseKey,
    { name: 'AES-GCM', iv: Buffer.from(master.iv, 'base64') }, aes, true, ['wrapKey']);

  return [
    { kind: 'passphrase', text: passphrase },
    { kind: 'master key', bytes: [...new Uint8Array(await subtle.exportKey('raw', masterKey))] },
    { kind: 'passphrase key', bytes: [...new Uint8Array(await subtle.exportKey('raw', passphraseKey))] },
  ];
}

// Runs in the extension page so IndexedDB values retain their structured-clone types.
async function scanStorage(secrets) {
  const probes = secrets.map(({ kind, text, bytes }) => {
    if (text !== undefined) return { kind, texts: [text], bytes: new TextEncoder().encode(text) };
    const binary = String.fromCharCode(...bytes);
    const base64 = btoa(binary);
    const unpadded = base64.replace(/=+$/, '');
    const base64url = unpadded.replace(/\+/g, '-').replace(/\//g, '_');
    const hex = bytes.map((byte) => byte.toString(16).padStart(2, '0')).join('');
    return { kind, bytes, texts: [binary, unpadded, base64url], hex };
  });
  const hits = [];

  function inspectBytes(value, found) {
    for (const { kind, bytes } of probes) {
      if (!bytes) continue;
      for (let i = value.indexOf(bytes[0]); i >= 0 && i <= value.length - bytes.length;
        i = value.indexOf(bytes[0], i + 1)) {
        if (bytes.every((byte, offset) => byte === value[i + offset])) {
          found.add(kind);
          break;
        }
      }
    }
  }

  async function inspect(location, root) {
    const found = new Set();
    const seen = new WeakSet();

    async function visit(value) {
      if (typeof value === 'string') {
        for (const { kind, texts, hex } of probes) {
          if (texts.some((text) => value.includes(text)) || (hex && value.toLowerCase().includes(hex))) {
            found.add(kind);
          }
        }
        if (/^\s*["[{]/.test(value)) {
          let decoded;
          try { decoded = JSON.parse(value); } catch { /* Ordinary text can look like JSON. */ }
          await visit(decoded);
        }
        return;
      }
      if (value === null || typeof value !== 'object' || seen.has(value)) return;
      seen.add(value);

      if (value instanceof ArrayBuffer) {
        inspectBytes(new Uint8Array(value), found);
      } else if (ArrayBuffer.isView(value)) {
        inspectBytes(new Uint8Array(value.buffer, value.byteOffset, value.byteLength), found);
      } else if (value instanceof Blob) {
        inspectBytes(new Uint8Array(await value.arrayBuffer()), found);
      } else if (value instanceof CryptoKey) {
        if (value.extractable && value.type === 'secret') {
          inspectBytes(new Uint8Array(await crypto.subtle.exportKey('raw', value)), found);
        }
      } else if (value instanceof Map || value instanceof Set) {
        for (const entry of value) await visit(entry);
      } else {
        const entries = Object.entries(value);
        // JSON can represent bytes as an array, a Buffer's data array, or a
        // typed array's numbered own properties.
        if (entries.every(([key, byte], i) => key === String(i) &&
            Number.isInteger(byte) && byte >= -128 && byte <= 255)) {
          inspectBytes(Uint8Array.from(entries, ([, byte]) => byte), found);
        }
        for (const [key, item] of entries) {
          await visit(key);
          await visit(item);
        }
      }
    }

    await visit(root);
    for (const kind of found) hits.push({ location, kind });
  }

  for (const area of ['local', 'session']) {
    await inspect(`chrome.storage.${area}`, await chrome.storage[area].get(null));
  }
  for (const { name, version } of await indexedDB.databases()) {
    const { openDatabase, runTransaction } = await import('/src/shared/indexed-db.js');
    const database = await openDatabase(name, version);
    try {
      for (const store of database.objectStoreNames) {
        const [keys, values] = await Promise.all(['getAllKeys', 'getAll'].map((method) =>
          runTransaction(database, store, 'readonly', (tx) => tx.objectStore(store)[method]())));
        await inspect(`IndexedDB ${name}/${store}`, [keys, values]);
      }
    } finally { database.close(); }
  }
  return hits;
}

module.exports = { encryptionSecrets, scanStorage };
