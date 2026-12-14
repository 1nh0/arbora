/* Arbora for Android sync: names and the key file (Session File Format v0.11 §8). */
'use strict';
(() => {
  const crypto = globalThis.ArboraSyncCrypto;
  const keyFilename = 'key.arbora-key';
  // <device ID>.arbora, or <device ID>_2.arbora when the name belongs to another install (YF1).
  const isDeviceFile = name => /^[a-f0-9]{4}(?:_(?:[2-9]|[1-9]\d+))?\.arbora$/i.test(name);

  function readKeyFile(text) {
    const {magic, format, keyId, kdf, master, changed, changedBy} = JSON.parse(text);
    if (magic !== 'ARBORA-KEY' || format !== 1 || master?.alg !== 'AES-GCM-256' ||
        keyId?.length !== 24 || kdf?.salt?.length !== 24 ||
        master.iv?.length !== 16 || master.key?.length !== 64 ||
        typeof changed !== 'string' || typeof changedBy !== 'string' ||
        !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/.test(changed) ||
        !Number.isFinite(Date.parse(changed)) || !isDeviceFile(changedBy)) {
      throw new Error("Arbora couldn't read the sync key file.");
    }
    crypto.validatePassphraseKdf(kdf);
    crypto.decodeBase64(keyId, 16);
    crypto.decodeBase64(master.iv, 12);
    crypto.decodeBase64(master.key, 48);
    return keyFile({kdf, master: {...master, keyId}}, changedBy, changed);
  }

  function keyFile({kdf, master}, changedBy, changed) {
    return {magic: 'ARBORA-KEY', format: 1, keyId: master.keyId,
      kdf: {alg: kdf.alg, salt: kdf.salt, iterations: kdf.iterations},
      master: {alg: master.alg, iv: master.iv, key: master.key}, changed, changedBy};
  }

  const keyLock = ({kdf, master, keyId}) => ({kdf, master: {keyId, ...master}});

  // Two passphrase locks are the same when salt, rounds, IV and wrapped key all match.
  function sameLock(a, b) {
    if (!a || !b) return false;
    const keyIdOf = value => value.keyId ?? value.master.keyId;
    return keyIdOf(a) === keyIdOf(b) && a.kdf.salt === b.kdf.salt && a.kdf.iterations === b.kdf.iterations &&
      a.master.iv === b.master.iv && a.master.key === b.master.key;
  }

  async function sha256Hex(text) {
    const hash = new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)));
    return Array.from(hash, byte => byte.toString(16).padStart(2, '0')).join('');
  }

  globalThis.ArboraSyncFiles = {keyFilename, isDeviceFile, readKeyFile, keyFile, keyLock, sameLock, sha256Hex};
})();
