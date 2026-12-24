'use strict';

const assert = require('node:assert/strict');
const { browserTest, withExtension } = require('./harness.cjs');
const { vivaldiSessionFile } = require('../vivaldi-session-fixture.cjs');

const page = (title) => `data:text/html,<title>${title}</title>${title}`;

// A fake Sessions folder, as showDirectoryPicker would give it: sessions.json and two saved sessions.
function folderScript(files) {
  window.showDirectoryPicker = async () => ({
    kind: 'directory', name: 'Sessions',
    queryPermission: async () => 'granted', requestPermission: async () => 'granted',
    async getFileHandle(name) {
      if (!Object.hasOwn(files, name)) throw new DOMException('Not found', 'NotFoundError');
      const { base64, modified } = files[name];
      const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
      return { kind: 'file', name, getFile: async () => new File([bytes], name, { lastModified: modified }) };
    },
  });
}

browserTest('#75 Import Vivaldi session: pick a saved session, preview, one Tree per Workspace', async () => {
  await withExtension(async ({ context, installSettings, panel, origin }) => {
    await installSettings.close();
    await panel.locator('#new-tree:enabled').waitFor();
    const titles = ['Synthetic WS Alpha 1', 'Synthetic WS Alpha 2', 'Synthetic WS Beta', 'Synthetic Not Saved'];
    for (const title of titles) await panel.evaluate((url) => chrome.tabs.create({ url, active: false }), page(title));
    await panel.locator('.row-title', { hasText: /^Synthetic Not Saved$/ }).first().waitFor();

    const tab = (id, title, extra) => ({ id, url: page(title), title, ...extra });
    const saved = vivaldiSessionFile([{ id: 1, tabs: [
      tab(11, 'Synthetic WS Alpha 1', { workspace: 111, group: 'g1', groupTitle: 'Synthetic Alpha stack' }),
      tab(12, 'Synthetic WS Alpha 2', { workspace: 111, group: 'g1', groupTitle: 'Synthetic Alpha stack' }),
      tab(13, 'Synthetic WS Beta', { workspace: 222, customName: 'Synthetic custom Beta' }),
      tab(14, 'Synthetic Closed Since', { workspace: 222 }),
    ] }]);
    const older = vivaldiSessionFile([{ id: 1, tabs: [tab(11, 'Synthetic Elsewhere', { workspace: 111 })] }]);
    const sessionsJson = { type: 0, children: [
      { title: 'Synthetic older', filename: 'older.bin', createtime: 1, workspaces: [{ id: 111, name: 'Alpha' }] },
      { title: 'Synthetic saved', filename: 'saved.bin', createtime: 2, workspaces: [{ id: 222.0, name: 'Beta' }, { id: 111.0, name: 'Alpha' }] },
      { title: 'Synthetic missing', filename: 'missing.bin', createtime: 3 },
    ] };
    const files = {
      'sessions.json': { base64: Buffer.from(JSON.stringify(sessionsJson)).toString('base64'), modified: 3 },
      'saved.bin': { base64: saved.toString('base64'), modified: Date.UTC(2026, 11, 24, 12) },
      'older.bin': { base64: older.toString('base64'), modified: Date.UTC(2026, 11, 1, 12) },
    };
    const settings = await context.newPage();
    await settings.addInitScript(folderScript, files);
    await settings.goto(origin + '/src/settings/settings.html#sessions');

    await settings.getByRole('button', { name: 'Import Vivaldi session', exact: true }).click();
    const pick = settings.getByRole('dialog', { name: 'Choose a Vivaldi session' });
    await pick.waitFor();
    const options = await pick.getByRole('radio').evaluateAll((radios) => radios.map((radio) => [radio.checked, radio.parentElement.textContent]));
    assert.equal(options.length, 2, 'a session whose file is gone is not listed');
    assert.match(options[0][1], /^Synthetic saved · .* · 2 Workspaces$/);
    assert.deepEqual([options[0][0], /^Synthetic older/.test(options[1][1])], [true, true], 'newest first, and chosen');
    await pick.getByRole('button', { name: 'Next', exact: true }).click();

    const preview = settings.getByRole('dialog', { name: 'Import “Synthetic saved”?' });
    await preview.waitFor();
    const text = await preview.textContent();
    assert.match(text, /3 of your \d+ open tabs are in it\./);
    assert.match(text, /Folders: Synthetic Alpha stack \(2\)/);
    assert.match(text, /Dynamic: \d+ tabs in no Workspace or not in this session\./);
    assert.match(text, /1 tab gets its custom name from Vivaldi\./);
    assert.deepEqual(await preview.getByRole('textbox').evaluateAll((inputs) => inputs.map((input) => input.value)), ['Beta', 'Alpha']);
    if (process.env.ARBORA_SHOTS) await settings.screenshot({ path: require('node:path').join(process.env.ARBORA_SHOTS, 'windows-vivaldi-session-preview.png') });
    await preview.getByRole('textbox').nth(1).fill('Synthetic renamed Alpha');
    await preview.getByRole('button', { name: 'Import', exact: true }).click();
    await settings.getByText(/^Imported \d+ tabs into 2 Trees from “Synthetic saved”/).waitFor();

    await panel.locator('.row-tree .row-title', { hasText: /^Synthetic renamed Alpha$/ }).first().waitFor();
    const state = (await settings.evaluate(() => chrome.runtime.sendMessage({ type: 'panel-state' }))).value;
    const [dynamic, beta, alpha] = state.windows[0].trees;
    assert.equal(state.windows[0].trees.length, 3);
    assert.ok(dynamic.isDefault && dynamic.children.some((node) => node.title === 'Synthetic Not Saved'));
    assert.deepEqual([beta.name, beta.children.map((node) => [node.title, node.customName])],
      ['Beta', [['Synthetic WS Beta', 'Synthetic custom Beta']]]);
    assert.deepEqual([alpha.name, alpha.children.map((node) => [node.kind, node.name, node.children?.map((child) => child.title)])],
      ['Synthetic renamed Alpha', [['folder', 'Synthetic Alpha stack', ['Synthetic WS Alpha 1', 'Synthetic WS Alpha 2']]]]);
  });
});
