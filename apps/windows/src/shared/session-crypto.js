const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });
const magic = 'ARBORA';
const format = 1;
const kdfAlgorithm = 'PBKDF2-SHA256';
const cipher = 'AES-GCM-256';
const iterations = 600_000;
const aes = { name: 'AES-GCM', length: 256 };
const keyWrapping = ['wrapKey', 'unwrapKey'];
const localKeys = new WeakMap();

export const wrongPassphrase = 'Wrong passphrase. Try again.';
export const invalidSessionFile = "This isn't an Arbora session file.";
export const newerSessionFile = 'This session was saved by a newer version of Arbora.';
export const unsupportedEncryptionSettings = "This session file uses encryption settings Arbora can't open.";
export const passphraseWarning = "If you forget this passphrase, your session files can't be opened on another computer or after reinstalling Arbora. Nobody can recover them.";
export const passwordManagerNote = "It's recommended to use a password manager to save this passphrase.";
export const oldCopiesNote = 'Copies saved elsewhere before the change still open with the old passphrase.';

export function encodeBase64(bytes) {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 8192) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
  }
  return btoa(binary);
}

export function decodeBase64(value, length) {
  if (typeof value !== 'string' || value.length % 4 || !/^[A-Za-z0-9+/]*={0,2}$/.test(value)) {
    throw new TypeError('Invalid base64.');
  }
  const bytes = Uint8Array.from(atob(value), (char) => char.charCodeAt(0));
  if (length !== undefined && bytes.length !== length) throw new TypeError('Invalid byte length.');
  return bytes;
}

export function randomBytes(length) {
  return crypto.getRandomValues(new Uint8Array(length));
}

export function validatePassphrase(passphrase, repeat) {
  const length = typeof passphrase === 'string' ? Array.from(passphrase).length : 0;
  if (length < 16 || length > 60) throw new Error('Use 16 to 60 characters for the passphrase.');
  if (passphrase !== repeat) throw new Error('The two passphrases must match.');
}

export async function derivePassphraseKey(passphrase, kdf) {
  const material = await crypto.subtle.importKey('raw', encoder.encode(passphrase), 'PBKDF2', false, ['deriveKey']);
  const key = await crypto.subtle.deriveKey({
    name: 'PBKDF2', hash: 'SHA-256', salt: decodeBase64(kdf.salt, 16), iterations: kdf.iterations,
  }, material, aes, false, keyWrapping);
  return { key, kdf };
}

export function newPassphraseKey(passphrase, repeat) {
  validatePassphrase(passphrase, repeat);
  return derivePassphraseKey(passphrase, {
    alg: kdfAlgorithm, iterations, salt: encodeBase64(randomBytes(16)),
  });
}

export function validatePassphraseKdf(kdf) {
  if (kdf.alg !== kdfAlgorithm) throw new TypeError('Invalid passphrase algorithm.');
  if (!Number.isInteger(kdf.iterations) || kdf.iterations < 100_000 || kdf.iterations > 10_000_000) {
    throw new Error(unsupportedEncryptionSettings);
  }
  decodeBase64(kdf.salt, 16);
}

export function parseSessionFile(text) {
  try {
    const split = text.indexOf('\n');
    const header = JSON.parse(text.slice(0, split));
    if (header?.magic !== magic) throw new Error();
    if (Number.isInteger(header.format) && header.format > format) throw new Error(newerSessionFile);
    const { kdf, master, wrap, body } = header;
    if (header.format !== format || split < 0 || kdf.alg !== kdfAlgorithm ||
        wrap.alg !== cipher || body.alg !== cipher) throw new Error();
    validatePassphraseKdf(kdf);
    decodeBase64(wrap.iv, 12);
    decodeBase64(wrap.key, 48);
    if (master !== undefined) {
      if (master.alg !== cipher || master.keyId !== wrap.keyId) throw new Error();
      decodeBase64(master.keyId, 16);
      decodeBase64(master.iv, 12);
      decodeBase64(master.key, 48);
    } else if (wrap.keyId !== undefined) throw new Error();
    decodeBase64(body.iv, 12);
    const ciphertext = text.slice(split + 1);
    if (ciphertext.length < 24 || ciphertext.length % 4 || !/^[A-Za-z0-9+/]+={0,2}$/.test(ciphertext)) throw new Error();
    return { header, ciphertext };
  } catch (error) {
    if (error.message === newerSessionFile || error.message === unsupportedEncryptionSettings) throw error;
    throw new Error(invalidSessionFile);
  }
}

function parameters(iv, version) {
  return {
    name: 'AES-GCM', iv,
    ...(version !== undefined && { additionalData: encoder.encode(`${magic}:${version}`) }),
  };
}

async function wrapKey(key, wrappingKey, previousIv) {
  let iv;
  do { iv = randomBytes(12); } while (encodeBase64(iv) === previousIv);
  const encoded = encodeBase64(iv);
  const wrapped = await crypto.subtle.wrapKey('raw', key, wrappingKey, parameters(iv));
  return { alg: cipher, iv: encoded, key: encodeBase64(new Uint8Array(wrapped)) };
}

async function unwrapKey({ iv, key }, wrappingKey, extractable, usages) {
  try {
    return await crypto.subtle.unwrapKey('raw', decodeBase64(key, 48), wrappingKey,
      parameters(decodeBase64(iv, 12)), aes, extractable, usages);
  } catch (error) {
    if (error.name !== 'OperationError') throw error;
    throw new Error(wrongPassphrase);
  }
}

// --D-- EN3, EN4, EN6 / LT18: only the wrapped master and non-exportable
// device key go into IndexedDB. The exportable master exists only in these locks.
export async function createMasterCredential(passphraseKey, { retainLegacyKey = false, deviceKey } = {}) {
  deviceKey ??= await crypto.subtle.generateKey(aes, false, keyWrapping);
  const keyId = encodeBase64(randomBytes(16));
  const masterKey = await crypto.subtle.generateKey(aes, true, keyWrapping);
  const deviceLock = await wrapKey(masterKey, deviceKey);
  const master = { keyId, ...await wrapKey(masterKey, passphraseKey.key) };
  return { deviceKey, deviceLock, kdf: passphraseKey.kdf, master,
    ...(retainLegacyKey && { legacy: { ...passphraseKey, master } }) };
}

export async function importMasterCredential({ kdf, master }, passphrase, deviceKey) {
  const entered = await derivePassphraseKey(passphrase, kdf);
  const key = await unwrapKey(master, entered.key, true, keyWrapping);
  deviceKey ??= await crypto.subtle.generateKey(aes, false, keyWrapping);
  return { kdf, master, deviceKey, deviceLock: await wrapKey(key, deviceKey) };
}

export function localMasterKey(credential) {
  if (!localKeys.has(credential)) {
    localKeys.set(credential, unwrapKey(credential.deviceLock, credential.deviceKey, false, keyWrapping));
  }
  return localKeys.get(credential);
}

export async function relockMaster(credential, passphraseKey) {
  const { deviceKey, deviceLock, master } = credential;
  const key = await unwrapKey(deviceLock, deviceKey, true, keyWrapping);
  const lock = await wrapKey(key, passphraseKey.key, master.iv);
  return { ...credential, kdf: passphraseKey.kdf, master: { keyId: master.keyId, ...lock } };
}

export async function verifyMasterPassphrase(credential, passphrase) {
  const entered = await derivePassphraseKey(passphrase, credential.kdf);
  await unwrapKey(credential.master, entered.key, false, keyWrapping);
}

function matchesKdf(kdf, credential) {
  return kdf.salt === credential?.kdf.salt && kdf.iterations === credential.kdf.iterations;
}

export function matchesSessionKey(header, credential) {
  if (credential?.master && header.master) return header.wrap.keyId === credential.master.keyId;
  const passphraseKey = credential?.master ? credential.legacy : credential;
  return matchesKdf(header.kdf, passphraseKey);
}

async function unwrapFileKey(header, credential, extractable = false) {
  if (!matchesSessionKey(header, credential)) throw new Error(wrongPassphrase);
  let wrappingKey;
  if (header.master) {
    wrappingKey = credential.master ? await localMasterKey(credential) :
      await unwrapKey(header.master, credential.key, false, keyWrapping);
  } else {
    wrappingKey = (credential.legacy ?? credential).key;
  }
  return unwrapKey(header.wrap, wrappingKey, extractable, ['decrypt']);
}

export async function encryptSession(document, credential) {
  const fileKey = await crypto.subtle.generateKey(aes, true, ['encrypt', 'decrypt']);
  const iv = randomBytes(12);
  const encrypted = await crypto.subtle.encrypt(parameters(iv, format), fileKey, encoder.encode(JSON.stringify(document)));
  const header = {
    magic, format, kdf: credential.kdf, master: credential.master,
    wrap: { keyId: credential.master.keyId, ...await wrapKey(fileKey, await localMasterKey(credential)) },
    body: { alg: cipher, iv: encodeBase64(iv) },
  };
  return JSON.stringify(header) + '\n' + encodeBase64(new Uint8Array(encrypted));
}

export async function decryptSession(file, credential) {
  const { header, ciphertext } = file;
  const key = await unwrapFileKey(header, credential);
  try {
    const plaintext = await crypto.subtle.decrypt(parameters(decodeBase64(header.body.iv, 12), header.format),
      key, decodeBase64(ciphertext));
    return JSON.parse(decoder.decode(plaintext));
  } catch {
    throw new Error("Arbora couldn't read the encrypted session data.");
  }
}

export function usesPassphraseLock(header, credential) {
  return header.master?.keyId === credential.master.keyId && header.master.iv === credential.master.iv &&
    header.master.key === credential.master.key && matchesKdf(header.kdf, credential);
}

export async function rewrapSession({ header, ciphertext }, current, next, { kdf, master } = next) {
  let wrap = header.wrap;
  if (wrap.keyId !== next.master.keyId) {
    const fileKey = await unwrapFileKey(header, current, true);
    wrap = { keyId: next.master.keyId, ...await wrapKey(fileKey, await localMasterKey(next), wrap.iv) };
  }
  return JSON.stringify({ ...header, kdf, master, wrap }) + '\n' + ciphertext;
}
