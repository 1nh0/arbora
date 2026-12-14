'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const app = path.resolve(__dirname, '..', '..');
const manifest = JSON.parse(fs.readFileSync(path.join(app, 'manifest.json'), 'utf8'));

test('manifest is MV3 and runs in spanning incognito mode (PW, developer notes)', () => {
  assert.equal(manifest.manifest_version, 3);
  assert.equal(manifest.incognito, 'spanning');
});

test('every file the manifest points to exists', () => {
  const files = [manifest.side_panel.default_path, manifest.background.service_worker, ...Object.values(manifest.icons)];
  for (const file of files) assert.ok(fs.existsSync(path.join(app, file)), `missing ${file}`);
});

test('nothing is loaded from the internet (IC2)', () => {
  const html = fs.readFileSync(path.join(app, manifest.side_panel.default_path), 'utf8');
  assert.doesNotMatch(html, /\b(src|href)=["']https?:/i);
});
