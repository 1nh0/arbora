/* Arbora for Android: one definition of "the same page" (Decision Log v49, AD1, AD5), used by
 * Restore › Add (skip a page already in My Trees) and the Duplicate Tabs section. Same as Windows DU1:
 * the same address (the ?query counts; the #part and the host's letter case don't) and the same page
 * title (the tab's own title, not a custom name). A tab with no address is never the same page. */
'use strict';
(() => {
  function address(url) {
    return String(url ?? '').split('#', 1)[0].replace(
      /^([a-z][a-z0-9+.-]*:\/\/(?:[^/]*@)?)(\[[^\]]+\]|[^/:]+)/i,
      (_, prefix, host) => prefix + host.toLowerCase());
  }
  function key(url, title) {
    const a = address(url);
    return a ? JSON.stringify([a, String(title ?? '')]) : '';
  }
  const api = {address, key};
  if (typeof module === 'object' && module.exports) module.exports = api;
  else globalThis.ArboraSamePage = api;
})();
