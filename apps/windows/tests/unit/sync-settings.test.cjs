'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

test('SYNC-S09: upload failures appear only after an hour and report the latest attempt', async () => {
  const { createSyncEngine } = await import('../../src/sync/sync-engine.js');
  let now = 100_000;
  let connection = { location: {}, filename: '1234.arbora', uploadDue: now };
  let error = 'Synthetic initial failure';
  const engine = createSyncEngine({
    openStorage: () => ({
      connection: () => structuredClone(connection),
      saveConnection: (value) => { connection = structuredClone(value); },
      downloads: () => new Map(),
      close() {},
    }),
    openSessions: () => ({ syncContext: () => ({}), close() {} }),
    openLocation: () => ({ list() { throw new Error(error); } }),
    unavailable: () => false,
    now: () => now,
  });

  await engine.upload();
  assert.equal((await engine.view({ devices: 'summary' })).failure, undefined);
  now += 60 * 60_000;
  error = 'Synthetic latest failure';
  await engine.upload();
  assert.equal((await engine.view({ devices: 'summary' })).failure, undefined);
  now++;
  assert.deepEqual((await engine.view({ devices: 'summary' })).failure, { time: now - 1, reason: error });
});

test('SYNC-S05: removal requires a current connection and a cached other device', async () => {
  const { createSyncEngine } = await import('../../src/sync/sync-engine.js');
  const own = '1234.arbora';
  const other = '1234_2.arbora';
  const unknown = '4321.arbora';
  const key = 'key.arbora-key';
  const entries = new Map([own, other, unknown, key].map((name) => [name, { revision: 'listed', kind: 'file' }]));
  let downloads = new Map([own, other].map((name) => [name, { revision: 'listed' }]));
  let notified = 0;
  const engine = createSyncEngine({
    openStorage: () => ({
      connection: () => ({ id: 'synthetic-connection', filename: own, location: {} }),
      downloads: () => new Map(downloads),
      saveDownloads: (value) => { downloads = value; },
      close() {},
    }),
    openSessions: () => ({ close() {} }),
    openLocation: () => ({
      list: () => new Map(entries),
      delete: (name, entry) => entry === entries.get(name) && entries.delete(name),
    }),
    notify: () => { notified++; },
  });
  await assert.rejects(engine.removeDevice(other, 'stale-connection'), /no longer available/);
  for (const filename of [own, own.toUpperCase(), unknown, key, '../' + other]) {
    await assert.rejects(engine.removeDevice(filename, 'synthetic-connection'), /no longer available/);
  }
  await engine.removeDevice(other, 'synthetic-connection');
  assert.deepEqual([...entries.keys()], [own, unknown, key]);
  assert.deepEqual([...downloads.keys()], [own]);
  assert.equal(notified, 1);
});

test('SYNC-S03: timestamps show local time and mark missing and same-day values', async () => {
  const { syncTimestamp } = await import('../../src/sync/sync-presentation.js');
  const today = new Date(2026, 11, 1, 15);
  assert.equal(syncTimestamp(undefined, today), '—');
  assert.equal(syncTimestamp(new Date(2026, 11, 1, 14, 2).valueOf(), today), 'today 14:02');
  const yesterday = new Date(2026, 10, 30, 14, 5);
  assert.equal(syncTimestamp(yesterday.valueOf(), today), yesterday.toLocaleDateString() + ' 14:05');
});
