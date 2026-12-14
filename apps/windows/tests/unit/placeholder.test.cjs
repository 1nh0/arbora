'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const app = path.resolve(__dirname, '..', '..');
const shared = import('../../src/shared/placeholder.js');
const page = import('../../src/placeholder/placeholder.js');
const base = 'chrome-extension://cccccccccccccccccccccccccccccccc/src/placeholder/placeholder.html';

const crafted = [
  '<img src=x onerror=alert(1)>', 'javascript:alert(1)', '"><script>alert(1)</script>', "'><svg onload=alert(1)>",
  '&lt;b&gt;&amp;', '%3Cscript%3E', 'x'.repeat(150_000), '', ' ', '\u0000‮', 'a&title=b#frag',
];

// A document that only offers textContent / title / addEventListener: any markup or navigation API throws.
function fakeDocument() {
  const elements = {};
  const make = (id) => {
    const listeners = [];
    const element = { id, listeners, addEventListener: (type, fn) => listeners.push([type, fn]) };
    for (const name of ['innerHTML', 'outerHTML', 'href', 'src']) {
      Object.defineProperty(element, name, { set() { throw new Error(`${name} must not be set`); } });
    }
    return element;
  };
  const doc = {
    title: '',
    getElementById: (id) => (elements[id] ??= make(id)),
    write() { throw new Error('document.write must not be used'); },
    writeln() { throw new Error('document.writeln must not be used'); },
    createElement() { throw new Error('no elements are created from the query'); },
  };
  return { doc, elements };
}

test('YO8: the placeholder URL round-trips any title and address, and only this install\'s page is read', async () => {
  const { placeholderUrl, readPlaceholderUrl, MAX_ADDRESS_LENGTH, MAX_TITLE_LENGTH } = await shared;
  for (const value of crafted.filter((v) => v.length < 1000)) {
    const url = placeholderUrl(base, value, value);
    assert.deepEqual(readPlaceholderUrl(url, base), { title: value, address: value });
    const parsed = new URL(url);
    assert.equal(parsed.protocol + '//' + parsed.host + parsed.pathname, base);
  }
  const long = readPlaceholderUrl(placeholderUrl(base, 'x'.repeat(5000), 'y'.repeat(200_000)), base);
  assert.equal(long.title.length, MAX_TITLE_LENGTH);
  assert.equal(long.address.length, MAX_ADDRESS_LENGTH);
  assert.equal(readPlaceholderUrl('chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/src/placeholder/placeholder.html?title=x&url=y', base), null);
  assert.equal(readPlaceholderUrl('https://example.org/', base), null);
  assert.equal(readPlaceholderUrl(undefined, base), null);
});

test('YO8: the page shows title and address only as text, for crafted values', async () => {
  const { placeholderUrl } = await shared;
  const { showPlaceholder } = await page;
  for (const value of crafted) {
    const { doc, elements } = fakeDocument();
    const written = [];
    showPlaceholder(doc, new URL(placeholderUrl(base, value, value)).search, { writeText: async (text) => written.push(text) });
    const expected = value.slice(0, 1000);
    assert.equal(elements['original-title'].textContent, expected);
    assert.equal(elements.address.textContent, value.slice(0, 100_000));
    assert.equal(doc.title, expected || value.slice(0, 100_000) || 'Arbora');
    assert.equal(elements.address.href, undefined);
    // Copy address copies the original address as text.
    const [[type, click]] = elements['copy-address'].listeners;
    assert.equal(type, 'click');
    await click();
    assert.deepEqual(written, [value.slice(0, 100_000)]);
    assert.equal(elements['copy-status'].textContent, 'Address copied.');
  }
});

test('YO8: empty or missing values and a failing clipboard are handled', async () => {
  const { showPlaceholder } = await page;
  const { doc, elements } = fakeDocument();
  showPlaceholder(doc, '', { writeText: async () => { throw new Error('denied'); } });
  assert.equal(doc.title, 'Arbora');
  assert.equal(elements.address.textContent, '');
  await elements['copy-address'].listeners[0][1]();
  assert.equal(elements['copy-status'].textContent, "Arbora couldn't copy the address.");
});

test('YO8: the page files are inline-script free, local only and use no markup APIs', async () => {
  const html = fs.readFileSync(path.join(app, 'src/placeholder/placeholder.html'), 'utf8');
  assert.doesNotMatch(html, /<script(?![^>]*\bsrc=)[^>]*>/i, 'no inline script');
  assert.doesNotMatch(html, /\bon[a-z]+\s*=/i, 'no inline event handlers');
  assert.doesNotMatch(html, /(?:src|href)=["'](?:[a-z][a-z0-9+.-]*:|\/\/)/i, 'nothing remote');
  assert.match(html, /This tab can't be opened here/);
  assert.match(html, /Copy address/);
  // Session change 5 (section B): a pending tab opens its saved http/https page at once. These two
  // statements are the only allowed href assignment and location.replace in the page script.
  const pendingStatements = [
    'icon.href = `/_favicon/?pageUrl=${encodeURIComponent(address)}&size=32`;',
    'location.replace(address);',
  ];
  for (const file of ['src/placeholder/placeholder.js', 'src/shared/placeholder.js']) {
    let code = fs.readFileSync(path.join(app, file), 'utf8').replace(/\/\/.*$/gm, '');
    if (file === 'src/placeholder/placeholder.js') {
      for (const statement of pendingStatements) {
        assert.equal(code.split(statement).length - 1, 1, `pending statement present once: ${statement}`);
        code = code.replace(statement, '');
      }
    }
    assert.doesNotMatch(code, /innerHTML|outerHTML|insertAdjacentHTML|document\.write|\beval\b|new Function|\.href\s*=|\.src\s*=|location\.(?:assign|replace)|window\.open|chrome\.tabs/);
  }
  // Positive: the pending address is limited to http and https; other schemes are never opened.
  const { canWaitAsPending, pendingUrl, readPendingUrl } = await shared;
  assert.equal(canWaitAsPending('https://example.test/synthetic'), true);
  assert.equal(canWaitAsPending('http://example.test/synthetic'), true);
  for (const address of ['javascript:alert(1)', 'vivaldi://settings', 'file:///synthetic.txt', 'data:text/html,synthetic']) {
    assert.equal(canWaitAsPending(address), false, address);
    assert.equal(readPendingUrl(pendingUrl(base, 'Synthetic', address)), null, address);
  }
  assert.notEqual(readPendingUrl(pendingUrl(base, 'Synthetic', 'https://example.test/synthetic')), null);
  const css = fs.readFileSync(path.join(app, 'src/placeholder/placeholder.css'), 'utf8');
  assert.doesNotMatch(css, /url\(|@import/i);
});
