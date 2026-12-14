'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

test('RW4: a tab reserves the first slot with an empty, aria-hidden span', async (t) => {
  const { createRow } = await import('../../src/panel/tree-layout.js');
  globalThis.document = {
    createElement(tag) {
      const attributes = new Map();
      return {
        tag, attributes, children: [], textContent: '',
        classList: { toggle() {} },
        style: { setProperty() {} },
        setAttribute(name, value) { attributes.set(name, value); },
        hasAttribute(name) { return attributes.has(name) || Object.hasOwn(this, name); },
        append(...children) { this.children.push(...children); },
        addEventListener() {},
      };
    },
  };
  t.after(() => { delete globalThis.document; });

  const tab = createRow({ kind: 'tab', title: 'Sample tab', favIconUrl: 'data:image/png;base64,' });
  const [spacer, icon] = tab.row.children[0].children;
  assert.equal(tab.triangle, null);
  assert.equal(spacer.className, 'triangle-spacer');
  assert.equal(spacer.tag, 'span');
  assert.equal(spacer.textContent, '');
  assert.equal(spacer.children.length, 0);
  assert.deepEqual([...spacer.attributes], [['aria-hidden', 'true']]);
  assert.equal(spacer.tabIndex, undefined);
  assert.equal(icon.className, 'row-icon');

  const folder = createRow({ kind: 'folder', title: 'Sample folder' });
  assert.equal(folder.row.children[0].children[0], folder.triangle);
  assert.equal(folder.triangle.tag, 'button');
  assert.equal(folder.triangle.attributes.get('aria-label'), 'Toggle Sample folder');
});
