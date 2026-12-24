'use strict';
// #75: builds a synthetic Vivaldi session file (Chromium's SNSS log with Vivaldi's command 21), so tests never
// need a real user's session. Only the records Arbora reads are written.

function pickle(parts) {
  const chunks = [];
  for (const part of parts) {
    if (typeof part === 'number') {
      const b = Buffer.alloc(4);
      b.writeInt32LE(part);
      chunks.push(b);
    } else {
      const { text, wide } = part;
      const bytes = Buffer.from(text, wide ? 'utf16le' : 'utf8');
      const length = Buffer.alloc(4);
      length.writeInt32LE(wide ? text.length : bytes.length);
      chunks.push(length, bytes, Buffer.alloc((4 - (bytes.length % 4)) % 4));
    }
  }
  const payload = Buffer.concat(chunks);
  const size = Buffer.alloc(4);
  size.writeInt32LE(payload.length);
  return Buffer.concat([size, payload]);
}

const ints = (...values) => Buffer.concat(values.map((value) => { const b = Buffer.alloc(4); b.writeInt32LE(value); return b; }));

/**
 * `windows`: [{ id, tabs: [{ id, url, title, workspace, group, groupTitle, customName, panel }] }].
 * Returns the file's bytes.
 */
function vivaldiSessionFile(windows) {
  const records = [];
  const record = (command, body) => {
    const head = Buffer.alloc(3);
    head.writeUInt16LE(body.length + 1);
    head[2] = command;
    records.push(head, body);
  };
  for (const window of windows) {
    window.tabs.forEach((tab, index) => {
      record(0, ints(window.id, tab.id));
      record(2, ints(tab.id, index));
      record(6, pickle([tab.id, 0, { text: tab.url }, { text: tab.title ?? '', wide: true }]));
      record(7, ints(tab.id, 0));
      const ext = { workspaceId: tab.workspace, group: tab.group, fixedGroupTitle: tab.groupTitle, fixedTitle: tab.customName, panelId: tab.panel };
      record(21, pickle([tab.id, { text: JSON.stringify(ext) }]));
    });
  }
  const header = Buffer.alloc(8);
  header.write('SNSS', 0, 'latin1');
  header.writeInt32LE(3, 4);
  return Buffer.concat([header, ...records]);
}

module.exports = { vivaldiSessionFile };
