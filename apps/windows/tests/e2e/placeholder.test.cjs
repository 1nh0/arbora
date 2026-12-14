'use strict';

const assert = require('node:assert/strict');
const { browserTest, withBrowser } = require('./harness.cjs');

// YO8 / SYNC-O10: the placeholder page itself, in a real browser, with crafted query values.
const crafted = [
  '<img src=x onerror="window.__executed=1">', 'javascript:window.__executed=1', '"><script>window.__executed=1</script>',
  "'><svg onload=window.__executed=1>", '<b>bold</b> &amp; %3Cb%3E', 'x'.repeat(5000), '', 'vivaldi://settings/',
];

browserTest('SYNC-O10: the placeholder page shows crafted titles and addresses as literal text and copies the address', async () => {
  await withBrowser(async ({ context, origin }) => {
    const page = await context.newPage();
    const dialogs = [];
    page.on('dialog', (dialog) => { dialogs.push(dialog.message()); void dialog.dismiss(); });
    const popups = [];
    context.on('page', (opened) => { if (opened !== page && !opened.url().includes('/src/settings/settings.html')) popups.push(opened.url()); });
    const base = `${origin}/src/placeholder/placeholder.html`;
    for (const [index, value] of crafted.entries()) {
      const title = index % 2 ? 'Synthetic original title' : value;
      const url = new URL(base);
      url.searchParams.set('title', title);
      url.searchParams.set('url', value);
      await page.goto(url.href);
      await page.locator('#address').waitFor();
      assert.equal(await page.locator('h1').textContent(), "This tab can't be opened here");
      assert.equal(await page.locator('#address').textContent(), value);
      assert.equal(await page.locator('#original-title').textContent(), title);
      assert.equal(await page.title(), title || value || 'Arbora');
      // Nothing from the query became markup, a link or a script.
      assert.equal(await page.locator('main img, main svg, main a, main script, main b').count(), 0);
      assert.equal(await page.locator('body script').count(), 0);
      assert.equal(await page.evaluate(() => window.__executed), undefined);
      assert.equal(page.url(), url.href, 'the page did not navigate');
      // Copy address copies the original address as text.
      await page.evaluate(() => {
        window.__copied = [];
        Object.defineProperty(navigator.clipboard, 'writeText', { configurable: true, value: async (text) => window.__copied.push(text) });
      });
      await page.getByRole('button', { name: 'Copy address', exact: true }).click();
      await page.getByText('Address copied.', { exact: true }).waitFor();
      assert.deepEqual(await page.evaluate(() => window.__copied), [value]);
    }
    // No parameters at all.
    await page.goto(base);
    assert.equal(await page.locator('#address').textContent(), '');
    assert.equal(await page.title(), 'Arbora');
    assert.deepEqual(dialogs, []);
    assert.deepEqual(popups, []);
  });
});
