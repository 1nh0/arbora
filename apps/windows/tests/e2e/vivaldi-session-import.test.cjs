'use strict';

const assert = require('node:assert/strict');
const { browserTest, withExtension } = require('./harness.cjs');
const { vivaldiSessionFile } = require('../vivaldi-session-fixture.cjs');

const page = (title) => `data:text/html,<title>${title}</title>${title}`;

browserTest('#75 Import Vivaldi session: pick the session and sessions.json, preview, one Tree per Workspace', async () => {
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
    const sessionsJson = { type: 0, children: [
      { title: 'Synthetic older', filename: '2026-12-01_10_00_00.bin', createtime: 1, workspaces: [{ id: 111, name: 'Old' }] },
      { title: 'Synthetic saved', filename: '2026-12-24_12_00_00.bin', createtime: 2, workspaces: [
        { id: 222.0, name: 'Beta', emoji: '⭐', icon: '' },
        { id: 111.0, name: 'Alpha', emoji: '', icon: '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" xmlns="http://www.w3.org/2000/svg"><circle cx="8" cy="8" r="6"/></svg>' },
      ] },
    ] };
    const sessionFile = { name: '2026-12-24_12_00_00.bin', mimeType: 'application/octet-stream', buffer: saved };
    const listFile = { name: 'sessions.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(sessionsJson)) };
    const settings = await context.newPage();
    await settings.goto(origin + '/src/settings/settings.html#sessions');

    const section = settings.locator('.vivaldi-session-setting');
    assert.match(await section.textContent(), /%LOCALAPPDATA%\\Vivaldi\\User Data\\Default\\Sessions.*2 files/s);
    if (process.env.ARBORA_SHOTS) await section.screenshot({ path: require('node:path').join(process.env.ARBORA_SHOTS, 'windows-vivaldi-session-section.png') });
    const pick = async (files) => {
      const [chooser] = await Promise.all([settings.waitForEvent('filechooser'),
        settings.getByRole('button', { name: 'Import Vivaldi session', exact: true }).click()]);
      assert.ok(chooser.isMultiple(), 'the dialog takes 2 files at once');
      await chooser.setFiles(files);
    };
    await pick([sessionFile]);
    await settings.getByText(/^Select 2 files at once \(Ctrl\+click\)/).waitFor();
    await pick([sessionFile, listFile]);

    const preview = settings.getByRole('dialog', { name: 'Import “Synthetic saved”?' });
    await preview.waitFor();
    const text = await preview.textContent();
    assert.match(text, /3 of your \d+ open tabs are in it\./);
    assert.match(text, /Folders: Synthetic Alpha stack \(2\)/);
    assert.match(text, /Dynamic: \d+ tabs in no Workspace or not in this session\./);
    assert.match(text, /1 tab gets its custom name from Vivaldi\./);
    assert.deepEqual(await preview.getByRole('textbox').evaluateAll((inputs) => inputs.map((input) => [input.previousElementSibling.textContent, input.previousElementSibling.tagName, input.value])),
      [['⭐', 'SPAN', 'Beta'], ['', 'IMG', 'Alpha']], 'each Tree shows its Workspace icon');
    if (process.env.ARBORA_SHOTS) await settings.screenshot({ path: require('node:path').join(process.env.ARBORA_SHOTS, 'windows-vivaldi-session-preview.png') });
    await preview.getByRole('textbox').nth(1).fill('Synthetic renamed Alpha');
    await preview.getByRole('button', { name: 'Import', exact: true }).click();
    await settings.getByText(/^Imported \d+ tabs into 2 Trees from “Synthetic saved”/).waitFor();

    await panel.locator('.row-tree .row-title', { hasText: /^Synthetic renamed Alpha$/ }).first().waitFor();
    const state = (await settings.evaluate(() => chrome.runtime.sendMessage({ type: 'panel-state' }))).value;
    const [dynamic, beta, alpha] = state.windows[0].trees;
    assert.equal(state.windows[0].trees.length, 3);
    assert.ok(dynamic.isDefault && dynamic.children.some((node) => node.title === 'Synthetic Not Saved'));
    assert.equal(beta.iconId, 'emoji-⭐');
    assert.match(alpha.iconId, /^tree-icon:/);
    const stored = await settings.evaluate(async (id) => (await chrome.storage.local.get(id))[id], alpha.iconId);
    assert.deepEqual([stored.type, stored.mime, stored.label], ['image', 'image/svg+xml', 'Alpha (Vivaldi)']);
    assert.match(Buffer.from(stored.data, 'base64').toString(), /stroke="#5A5A5A"/);
    assert.deepEqual([beta.name, beta.children.map((node) => [node.title, node.customName])],
      ['Beta', [['Synthetic WS Beta', 'Synthetic custom Beta']]]);
    assert.deepEqual([alpha.name, alpha.children.map((node) => [node.kind, node.name, node.children?.map((child) => child.title)])],
      ['Synthetic renamed Alpha', [['folder', 'Synthetic Alpha stack', ['Synthetic WS Alpha 1', 'Synthetic WS Alpha 2']]]]);
  });
});
