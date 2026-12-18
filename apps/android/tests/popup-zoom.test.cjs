'use strict';
// Vivaldi's default page zoom also applies to Arbora's pages; popup-size.js undoes it (https://forum.vivaldi.net/post/934730).

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const {EXT, loadBrowserScript} = require('./session-helpers.cjs');

const tick = () => new Promise(resolve => setTimeout(resolve, 0));

function open({search = '?popup', zoom = 1, saved = {}, tab = {width: 360, height: 640}} = {}) {
  const vars = {}, store = {...saved};
  const root = {style: {setProperty: (key, value) => { vars[key] = value; }, getPropertyValue: key => vars[key] || ''},
    classList: {toggle() {}}};
  const context = loadBrowserScript('popup-size.js', {
    document: {documentElement: root, addEventListener() {}},
    location: {search}, URLSearchParams,
    localStorage: {getItem: key => store[key] ?? null, setItem: (key, value) => { store[key] = String(value); }},
    screen: {width: 360, height: 800},
    matchMedia: () => ({addEventListener() {}}),
    setTimeout, requestAnimationFrame: done => setTimeout(done, 0),
    chrome: {tabs: {
      getZoomSettings: async () => { if (zoom instanceof Error) throw zoom; return {defaultZoomFactor: zoom}; },
      query: async () => [tab],
    }},
  });
  return {vars, store, popup: context.ArboraPopup};
}

test('no default zoom: the pop-up keeps its size', async () => {
  const {vars, popup} = open();
  await tick(); await tick();
  assert.equal(popup.zoom(), 1);
  assert.equal(vars['--arbora-zoom'], '1');
  assert.deepEqual([vars['--popup-w'], vars['--popup-h'], vars['--popup-bw'], vars['--popup-bh']], ['360px', '544px', '360px', '544px']);
});

test('50% default zoom: the window is twice as many page pixels, the content is zoomed back', async () => {
  const {vars, store, popup} = open({zoom: .5001626588236151}); // far4's phone
  await tick(); await tick();
  assert.equal(popup.zoom(), 1.9993);
  assert.equal(vars['--arbora-zoom'], '1.9993');
  assert.equal(vars['--popup-w'], Math.floor(360 * 1.9993) + 'px');
  assert.equal(parseFloat(vars['--popup-bw']), Math.floor(360 * 1.9993) / 1.9993);
  assert.equal(store.arboraZoomV1, '1.9993', 'kept for the next opening, before the browser answers');
});

test('the 800 × 600 limit is in the browser\'s pixels, so it is applied before the zoom is undone', async () => {
  const {vars} = open({zoom: .5, tab: {width: 1000, height: 1000}});
  await tick(); await tick();
  assert.deepEqual([vars['--popup-w'], vars['--popup-h'], vars['--popup-bw'], vars['--popup-bh']], ['1600px', '1200px', '800px', '600px']);
});

test('the last zoom is used at once; if the browser does not answer it stays', async () => {
  const {vars, popup} = open({zoom: new Error('no tab'), saved: {arboraZoomV1: '2'}});
  assert.equal(vars['--arbora-zoom'], '2');
  await tick(); await tick();
  assert.equal(popup.zoom(), 2);
});

test('which zooms are undone', () => {
  const {popup} = open();
  assert.equal(popup.undo(1), 1);
  assert.equal(popup.undo(1.02), 1, 'nearly none');
  assert.equal(popup.undo(.8), 1.25);
  assert.equal(popup.undo(1.5), .6667);
  assert.equal(popup.undo(.1), 1, 'out of range');
  assert.equal(popup.undo(undefined), 1);
});

test('the tab view and the sync tab undo the zoom too', async () => {
  const {vars, popup} = open({search: '', zoom: .5});
  await tick(); await tick();
  assert.equal(popup.zoom(), 2);
  assert.equal(vars['--arbora-zoom'], '2');
  assert.equal(vars['--popup-w'], undefined, 'no pop-up size in a tab');
  assert.match(fs.readFileSync(path.join(EXT, 'access.html'), 'utf8'), /<head>[\s\S]*popup-size\.js[\s\S]*<\/head>/);
  const css = fs.readFileSync(path.join(EXT, 'dashboard.css'), 'utf8');
  assert.match(css, /body\{[^}]*zoom:var\(--arbora-zoom,1\)/);
  assert.doesNotMatch(css.replace(/calc\(\d+d?vh \/ var\(--arbora-zoom,1\)\)/g, ''), /\d+d?vh/, 'viewport units are divided by the zoom');
});
