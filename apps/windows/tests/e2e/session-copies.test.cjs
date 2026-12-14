'use strict';

const assert = require('node:assert/strict');
const { browserTest, withExtension } = require('./harness.cjs');

const passphrase = 'Synthetic copies passphrase';

// #155 (owner decision (c)): opening a safety copy writes a new one (NS5). Rotation (SS4) must not remove
// the copy being opened, so the list holds 6 for that moment; the next automatic copy brings it back to 5.
async function exercise(panel, folder) {
  return panel.evaluate(async ({ passphrase, folder }) => {
    const { openSessionStore } = await import('/src/shared/session-store.js');
    const { createLiveState, createWindow, createTab } = await import('/src/shared/live-model.js');
    const store = await openSessionStore();
    try {
      if (folder) {
        const directory = await (await navigator.storage.getDirectory()).getDirectoryHandle('synthetic-copies', { create: true });
        await store.setup(directory, { passphrase, repeat: passphrase, acknowledged: true });
      }
      const snapshot = (marker) => {
        const state = createLiveState();
        const window = createWindow();
        window.trees[0].children.push(createTab({ url: 'about:blank#' + marker, title: 'Synthetic ' + marker }));
        state.windows.push(window);
        return state;
      };
      const autos = async () => (await store.checkFolder()).sessions.filter(({ info }) => info.fileType === 'auto')
        .sort((a, b) => a.info.created.localeCompare(b.info.created) || a.filename.localeCompare(b.filename))
        .map(({ filename }) => filename);
      // Copies are ordered by their creation second.
      const wait = () => new Promise((resolve) => setTimeout(resolve, 1100));
      for (let index = (await autos()).length; index < 5; index++) {
        await wait();
        await store.saveReplacementCopy(snapshot('copy-' + index));
      }
      const five = await autos();
      const oldest = five[0];
      await wait();
      await store.saveReplacementCopy(snapshot('opening'), oldest);
      const six = await autos();
      await wait();
      await store.keepAutomatic(snapshot('automatic'), { fileType: 'auto' });
      const afterAutomatic = await autos();
      return { five, oldest, six, afterAutomatic };
    } finally {
      store.close();
    }
  }, { passphrase, folder });
}

browserTest('#155, NS5 and SS4: with a session folder, opening the oldest safety copy keeps it listed until the next automatic copy', async () => {
  await withExtension(async ({ panel, installSettings }) => {
    await installSettings.close();
    const { five, oldest, six, afterAutomatic } = await exercise(panel, true);
    assert.equal(five.length, 5);
    assert.equal(six.length, 6);
    assert.ok(six.includes(oldest), 'the opened (oldest) safety copy stays in the list');
    assert.equal(afterAutomatic.length, 5);
    assert.ok(!afterAutomatic.includes(oldest), 'the next automatic copy rotates back to the newest 5');
  });
});

browserTest('#155, NS5 and SS4: without a session folder, the opened internal copy stays listed too', async () => {
  await withExtension(async ({ panel, installSettings }) => {
    await installSettings.close();
    const { five, oldest, six, afterAutomatic } = await exercise(panel, false);
    assert.equal(five.length, 5);
    assert.equal(six.length, 6);
    assert.ok(six.includes(oldest));
    assert.equal(afterAutomatic.length, 5);
    assert.ok(!afterAutomatic.includes(oldest));
  });
});
