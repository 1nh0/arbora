'use strict';
// Sync tab favicon wire rules. Keep in step with Windows's tab-favicons.js.
(() => {
  const size = 32;
  const maxPngBytes = 8 * 1024;
  const maxTotalBytes = 256 * 1024;
  const maxEntries = 512;
  const maxCacheBytes = 32 * 1024;
  const iconId = /^[a-f0-9]{64}$/;
  const pngSignature = [137, 80, 78, 71, 13, 10, 26, 10];

  function* tabsIn(nodes) {
    for (const node of nodes) {
      if (node.kind === 'tab') yield node;
      else yield* tabsIn(node.children);
    }
  }

  function* windowTabs(windows) {
    for (const window of windows) yield* tabsIn(window.trees);
  }

  function webPage(url) {
    if (typeof url !== 'string' || !/^https?:\/\//i.test(url)) return false;
    try { new URL(url); return true; } catch { return false; }
  }

  function pngDimensions(bytes) {
    if (bytes.length < 45 || !pngSignature.every((value, i) => bytes[i] === value)) return;
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if (view.getUint32(8) !== 13 || view.getUint32(12) !== 0x49484452) return; // IHDR
    if (view.getUint32(bytes.length - 8) !== 0x49454e44) return; // IEND
    return [view.getUint32(16), view.getUint32(20)];
  }

  function normalizedPng(bytes) {
    if (bytes.length > maxPngBytes) return false;
    const dimensions = pngDimensions(bytes);
    return dimensions?.[0] === size && dimensions[1] === size;
  }

  function decodePng(data) {
    if (typeof data !== 'string' || data.length > 4 * Math.ceil(maxPngBytes / 3) ||
        data.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) return;
    const bytes = Uint8Array.from(atob(data), (value) => value.charCodeAt(0));
    if (normalizedPng(bytes)) return bytes;
  }

  async function fetchCachedPng(pageUrl, signal) {
    const endpoint = new URL(chrome.runtime.getURL('/_favicon/'));
    endpoint.searchParams.set('pageUrl', pageUrl);
    endpoint.searchParams.set('size', String(size));
    const response = await fetch(endpoint, { signal });
    if (!response.ok) return;
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.length <= maxCacheBytes) return bytes;
  }

  async function normalizePng(bytes) {
    const dimensions = pngDimensions(bytes);
    if (!dimensions?.every((value) => value > 0 && value <= 128)) return;
    const image = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
    try {
      const canvas = new OffscreenCanvas(size, size);
      const scale = Math.min(size / image.width, size / image.height);
      const width = image.width * scale, height = image.height * scale;
      canvas.getContext('2d').drawImage(image, (size - width) / 2, (size - height) / 2, width, height);
      const png = await canvas.convertToBlob({ type: 'image/png' });
      return new Uint8Array(await png.arrayBuffer());
    } finally {
      image.close();
    }
  }

  function cachedIconReader() {
    if (typeof globalThis.chrome?.runtime?.getURL !== 'function' || typeof createImageBitmap !== 'function' ||
        typeof OffscreenCanvas !== 'function') return async () => undefined;
    const signal = AbortSignal.timeout(1500);
    // Use this profile's default image at the same size and theme. Skip capture if it cannot be identified.
    const generic = fetchCachedPng('https://arbora-no-icon.invalid/', signal).catch(() => undefined);
    return async (pageUrl) => {
      const fallback = await generic;
      if (!fallback || signal.aborted) return;
      const bytes = await fetchCachedPng(pageUrl, signal);
      if (!bytes || (bytes.length === fallback.length && bytes.every((value, i) => value === fallback[i]))) return;
      return normalizePng(bytes);
    };
  }

  // Enrich only a fresh, private-free sync projection immediately before its existing encrypted write.
  async function captureTabFavicons(document, readIcon) {
    if (document.info.fileType !== 'current' || document.info.scope !== 'full' || Object.hasOwn(document, 'closed')) return document;
    const pages = new Map();
    for (const tab of windowTabs(document.trees.windows)) {
      if (!webPage(tab.url)) continue;
      if (!pages.has(tab.url) && pages.size < maxEntries) pages.set(tab.url, []);
      pages.get(tab.url)?.push(tab);
    }
    if (!pages.size) return document;
    readIcon ??= cachedIconReader();
    const icons = new Map();
    let total = 0;
    const entries = [...pages];
    for (let i = 0; i < entries.length && total < maxTotalBytes; i += 8) {
      const batch = entries.slice(i, i + 8);
      const images = await Promise.all(batch.map(async ([url]) => {
        try { return await readIcon(url); } catch { return undefined; }
      }));
      for (const [index, bytes] of images.entries()) {
        if (!bytes || !normalizedPng(bytes)) continue;
        const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
        const id = Array.from(hash, (value) => value.toString(16).padStart(2, '0')).join('');
        if (!icons.has(id)) {
          if (total + bytes.length > maxTotalBytes) continue;
          icons.set(id, btoa(String.fromCharCode(...bytes)));
          total += bytes.length;
        }
        for (const tab of batch[index][1]) tab.faviconId = id;
      }
    }
    if (icons.size) document.tabFavicons = Object.fromEntries([...icons].sort(([a], [b]) => a.localeCompare(b)));
    return document;
  }

  // Read optional data only after the normal sync document and its tab IDs have been validated.
  function readTabFavicons(source, windows) {
    const input = source.tabFavicons;
    if (!input || typeof input !== 'object' || Array.isArray(input)) return;
    const references = new Map();
    for (const tab of windowTabs(source.trees.windows)) {
      if (typeof tab.faviconId === 'string' && iconId.test(tab.faviconId)) references.set(tab.id, tab.faviconId);
    }
    const images = new Map();
    const checked = new Set();
    let total = 0;
    for (const tab of windowTabs(windows)) {
      const id = references.get(tab.id);
      if (!id || !webPage(tab.url)) continue;
      if (!checked.has(id) && checked.size < maxEntries && Object.hasOwn(input, id)) {
        checked.add(id);
        const bytes = decodePng(input[id]);
        if (bytes && total + bytes.length <= maxTotalBytes) {
          images.set(id, input[id]);
          total += bytes.length;
        }
      }
      if (images.has(id)) tab.faviconId = id;
    }
    if (images.size) return Object.fromEntries(images);
  }

  globalThis.ArboraTabFavicons = {captureTabFavicons, readTabFavicons};
})();
