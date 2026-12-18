/* Runs first on the page, before anything is drawn. The same page is used for the pop-up (dashboard.html?popup)
 * and the tab view: this marks which one it is, whether the phone is sideways, and gives the pop-up its size.
 * The size is a percentage of the area where the web page shows (the active tab), never of the whole screen. */
'use strict';
(() => {
  const KEY = 'arboraPopupSizeV1'; // this phone only; read here at once, so it is kept in localStorage
  const SIZES = {standard: [1, .85], full: [1, 1], narrow: [.9, .85], short: [1, .7]};
  const MAX_W = 800, MAX_H = 600; // the browser's own pop-up limit
  // Sideways, a pop-up as high as the page area doesn't scroll on Vivaldi Android; 95% does.
  const MAX_SIDEWAYS = .95;
  const root = document.documentElement;
  const popup = new URLSearchParams(location.search).has('popup');
  const read = key => { try { return localStorage.getItem(key); } catch (_) { return null; } };
  const write = (key, value) => { try { localStorage.setItem(key, value); } catch (_) { /* this page only */ } };
  const sideways = () => screen.width > screen.height;
  const get = () => Object.hasOwn(SIZES, read(KEY) || '') ? read(KEY) : 'standard';
  const set = value => { if (Object.hasOwn(SIZES, value)) write(KEY, value); };

  function apply(live) {
    const side = sideways();
    root.classList.toggle('side', side);
    if (!popup) return;
    const areaKey = 'arboraPageArea:' + (side ? 'sideways' : 'upright');
    if (live) write(areaKey, JSON.stringify(live));
    let saved = null;
    try { saved = JSON.parse(read(areaKey) || 'null'); } catch (_) { /* measured again below */ }
    // Before the browser answers for the first time: the screen minus the bars measured on a phone.
    const area = live || (Array.isArray(saved) ? saved : null) ||
      (side ? [screen.width - 77, Math.max(200, screen.height - 130)] : [screen.width, Math.max(200, screen.height - 231)]);
    const [w, h] = SIZES[get()];
    root.style.setProperty('--popup-w', Math.floor(Math.min(area[0] * w, MAX_W)) + 'px');
    root.style.setProperty('--popup-h', Math.floor(Math.min(area[1] * (side ? Math.min(h, MAX_SIDEWAYS) : h), MAX_H)) + 'px');
  }
  // After turning the phone the browser can still report the old size for a moment, so ask again.
  let asking = 0;
  async function measure() {
    const turn = ++asking;
    for (let i = 0; i < 6 && turn === asking; i++) {
      let tab;
      try { [tab] = await chrome.tabs.query({active: true, currentWindow: true}); } catch (_) { /* try again */ }
      if (turn !== asking) return;
      if (tab?.width > 0 && tab.height > 0 && (tab.width > tab.height) === sideways()) { apply([tab.width, tab.height]); return; }
      await new Promise(done => setTimeout(done, 200));
    }
  }
  root.classList.toggle('popup', popup);
  apply();
  if (popup) void measure();
  const turned = () => { apply(); if (popup) void measure(); };
  screen.orientation?.addEventListener?.('change', turned);
  matchMedia('(orientation: landscape)').addEventListener?.('change', turned);
  // Vivaldi cuts the pop-up to the space above the keyboard and leaves it cut when the keyboard closes. It measures
  // the page again only when the size changes, so the height goes one pixel down and back, a few times.
  const typing = node => Boolean(node?.matches?.('input:not([type=checkbox]),textarea'));
  let turn = 0;
  function resize() {
    if (!popup) return;
    const mine = ++turn;
    for (const ms of [100, 350, 700, 1200]) setTimeout(() => {
      if (mine !== turn || typing(document.activeElement)) return;
      const height = parseFloat(root.style.getPropertyValue('--popup-h'));
      if (!height) return;
      root.style.setProperty('--popup-h', (height - 1) + 'px');
      requestAnimationFrame(() => requestAnimationFrame(() => apply()));
    }, ms);
  }
  if (popup) document.addEventListener('focusout', event => { if (typing(event.target)) resize(); });
  globalThis.ArboraPopup = {popup, get, set, sideways, resize};
})();
