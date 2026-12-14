'use strict';

const assert = require('node:assert/strict');
const { browserTest, withExtension } = require('./harness.cjs');

browserTest('SV3, FB3, CM6: Views submenu placement and highlight', async (t) => {
  await withExtension(async ({ panel }) => {
    const height = 900;
    const source = panel.locator('.section-header', { hasText: 'Closed' });
    const parent = panel.locator('.context-menu:not(.submenu):popover-open');
    const owner = parent.getByRole('button', { name: 'Views', exact: true });
    const submenu = panel.locator('.context-menu.submenu:popover-open');
    await panel.locator('#new-tree:enabled').waitFor();

    for (const { width, x, side, overlaps } of [
      { width: 250, x: 220, side: 'left', overlaps: true },
      { width: 359, x: 20, side: 'right', overlaps: true },
      { width: 359, x: 330, side: 'left', overlaps: true },
      { width: 600, x: 20, side: 'right', overlaps: false },
      { width: 600, x: 570, side: 'left', overlaps: false },
      { width: 600, x: 170, side: 'right', overlaps: true },
    ]) {
      await t.test(`${width} px at x=${x}: ${side}, ${overlaps ? 'overlapping' : 'beside'}`, async () => {
        await panel.setViewportSize({ width, height });
        await source.waitFor();
        const header = await source.boundingBox();
        await source.click({ button: 'right', position: { x: x - header.x, y: header.height / 2 } });
        await owner.waitFor();
        const before = await parent.boundingBox();
        try {
          await panel.keyboard.press('v');
          await submenu.waitFor();
          const [card, child, item] = await Promise.all(
            [parent, submenu, owner].map((locator) => locator.boundingBox()));
          assert.deepEqual(card, before, 'opening Views preserves the parent position');
          const parentRight = card.x + card.width;
          const childRight = child.x + child.width;
          assert.ok(child.x >= 0 && childRight <= width);
          assert.ok(child.y >= 0 && child.y + child.height <= height);
          assert.ok(child.width >= 220);
          assert.equal(child.y, item.y);
          assert.equal(await parent.locator('.submenu').count(), 0);
          assert.equal(await submenu.getByRole('menuitemcheckbox', { name: 'Other Windows' })
            .evaluate((button) => button === document.activeElement), true);
          assert.equal(await owner.getAttribute('aria-expanded'), 'true');
          assert.equal(await owner.evaluate((button) => getComputedStyle(button).backgroundColor), 'rgb(223, 246, 249)');
          assert.notEqual(await submenu.evaluate((menu) => getComputedStyle(menu).boxShadow), 'none');

          const margin = 4;
          const leftSpace = card.x - margin;
          const rightSpace = width - margin - parentRight;
          if (overlaps) {
            assert.ok(leftSpace < child.width && rightSpace < child.width);
            assert.ok(Math.min(parentRight, childRight) > Math.max(card.x, child.x));
            assert.equal(side, rightSpace > leftSpace ? 'right' : 'left');
            assert.equal(side === 'right' ? childRight : child.x, side === 'right' ? width - margin : margin);
          } else if (side === 'right') {
            assert.equal(child.x, parentRight);
          } else {
            assert.equal(childRight, card.x);
          }
        } finally {
          await panel.keyboard.press('Escape');
          await parent.waitFor({ state: 'hidden' });
        }
      });
    }
  });
});
