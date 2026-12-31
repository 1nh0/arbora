'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const manifest = require('../../manifest.json');
const searchChecks = require('./search-checks.cjs');
const { browserTest, extension, extensionHost, extensionOrigin, withProfile } = require('./harness.cjs');

browserTest('Search filters Trees, Closed items and lists results in Chromium', async (t) => {
  const fixtureWorkerPath = 'src/background/search-worker-fixture.js';
  await withProfile(async (context) => {
    const isFixtureWorker = (worker) => new URL(worker.url()).pathname === '/' + fixtureWorkerPath;
    const origin = await extensionHost(context, isFixtureWorker);
    const requests = new Set();
    context.on('request', (request) => requests.add(request.url()));
    await context.route('**/*', (route) => extensionOrigin(route.request().url()) === origin
      ? route.continue() : route.abort());
    await searchChecks(t, context, origin, manifest.side_panel.default_path);
    assert.equal([...requests].filter((url) => extensionOrigin(url) !== origin).length, 0);
  }, async (profile) => {
    // Only the disposable copy has a worker entry point for loading synthetic model fixtures.
    const copy = path.join(profile, 'extension');
    await fs.mkdir(copy);
    for (const entry of ['src', 'icons', 'resources.js']) {
      await fs.cp(path.join(extension, entry), path.join(copy, entry), { recursive: true });
    }
    await fs.copyFile(path.join(__dirname, 'search-worker-fixture.js'), path.join(copy, fixtureWorkerPath));
    const fixtureManifest = { ...manifest, background: { ...manifest.background, service_worker: fixtureWorkerPath } };
    await fs.writeFile(path.join(copy, 'manifest.json'), JSON.stringify(fixtureManifest));
    return copy;
  });
});
