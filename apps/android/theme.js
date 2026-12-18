/* Runs first on every Arbora page, before anything is drawn: Settings › Appearance › Theme.
 * System follows the phone's light or dark setting; Light and Dark keep that look whatever the phone says.
 * Kept in this extension's localStorage so it is read at once; other open Arbora pages follow at once too. */
'use strict';
(() => {
  const KEY = 'arboraThemeV1', THEMES = ['system', 'light', 'dark'];
  const root = document.documentElement;
  const read = () => { try { const value = localStorage.getItem(KEY); return THEMES.includes(value) ? value : 'system'; } catch (_) { return 'system'; } };
  const apply = () => { const theme = read(); if (theme === 'system') delete root.dataset.theme; else root.dataset.theme = theme; };
  const set = value => { if (!THEMES.includes(value)) return; try { localStorage.setItem(KEY, value); } catch (_) { /* this page only */ } apply(); };
  apply();
  addEventListener('storage', event => { if (event.key === KEY) apply(); });
  globalThis.ArboraTheme = {get: read, set};
})();
