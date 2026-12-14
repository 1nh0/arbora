'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const test = require('node:test');
const { profilePrefix, profileRoot, removeProfile, withDeadline } = require('../e2e/browser-cleanup.cjs');

test('a browser operation deadline preserves completion and rejects a stalled operation', async () => {
  assert.equal(await withDeadline(Promise.resolve('done'), 1_000, 'timed out'), 'done');
  const failure = new Error('operation failed');
  await assert.rejects(withDeadline(Promise.reject(failure), 1_000, 'timed out'), failure);
  await assert.rejects(withDeadline(new Promise(() => {}), 20, 'timed out'), /timed out/);
});

test('profile cleanup only removes the expected disposable child and is safe to repeat', async () => {
  const root = await profileRoot();
  const profile = await fs.mkdtemp(path.join(root, profilePrefix));
  try {
    await assert.rejects(removeProfile(profile, path.join(root, 'different-owner')), { code: 'ERR_ASSERTION' });
    await assert.rejects(removeProfile(path.join(root, 'other-profile'), root), { code: 'ERR_ASSERTION' });
    assert.ok((await fs.stat(profile)).isDirectory());
  } finally {
    await removeProfile(profile, root);
  }
  await assert.rejects(fs.access(profile), { code: 'ENOENT' });
  await removeProfile(profile, root);
});

test('a locked profile is tolerated only when exited browser processes still hold it', () => {
  const { lockedByExitingBrowser } = require('../e2e/browser-cleanup.cjs');
  const busy = Object.assign(new Error('busy'), { code: 'EBUSY' });
  const denied = Object.assign(new Error('denied'), { code: 'EPERM' });
  assert.equal(lockedByExitingBrowser(busy, { stopped: 1, exiting: [101] }), true);
  assert.equal(lockedByExitingBrowser(denied, { stopped: 0, exiting: [101, 102] }), true);
  // Nothing is exiting, so something else holds the profile: that stays a cleanup failure.
  assert.equal(lockedByExitingBrowser(busy, { stopped: 1, exiting: [] }), false);
  assert.equal(lockedByExitingBrowser(busy, undefined), false);
  assert.equal(lockedByExitingBrowser(Object.assign(new Error('gone'), { code: 'ENOENT' }), { stopped: 0, exiting: [101] }), false);
});

test('a browser counts as only waiting when every child it could wait for has already exited', () => {
  const { waitingOnExitedChildren } = require('../e2e/browser-cleanup.cjs');
  const browser = { pid: 1, type: 'browser', exited: false };
  const crashpad = { pid: 2, type: 'crashpad-handler', exited: false };
  const exitedRenderer = { pid: 3, type: 'renderer', exited: true };
  const liveRenderer = { pid: 4, type: 'renderer', exited: false };
  assert.equal(waitingOnExitedChildren([browser, crashpad, exitedRenderer]), true);
  // A live child means the browser may still be shutting down: that remains a failed close.
  assert.equal(waitingOnExitedChildren([browser, crashpad, exitedRenderer, liveRenderer]), false);
  assert.equal(waitingOnExitedChildren([browser, crashpad]), false);
  assert.equal(waitingOnExitedChildren([{ ...browser, exited: true }, exitedRenderer]), false);
  assert.equal(waitingOnExitedChildren([]), false);
});

test('a browser has quit when no running browser process is listed for its profile', () => {
  const { browserQuit } = require('../e2e/browser-cleanup.cjs');
  assert.equal(browserQuit([{ pid: 3, type: 'renderer', exited: true }, { pid: 2, type: 'crashpad-handler', exited: false }]), true);
  assert.equal(browserQuit([{ pid: 1, type: 'browser', exited: true }]), true);
  assert.equal(browserQuit([{ pid: 1, type: 'browser', exited: false }, { pid: 3, type: 'renderer', exited: true }]), false);
});

test('the cleanup process filter selects only the exact disposable profile or owned suite scopes', () => {
  const { profileArgument } = require('../e2e/browser-cleanup.cjs');
  const scope = 'C:\\Synthetic [profiles]\\arbora-suite-ABC123';
  const profile = scope + '\\arbora-e2e-ZYX987';
  const command = (arg) => 'chrome.exe --type=renderer ' + arg + ' --no-sandbox';
  const exact = profileArgument([profile], false, '\\');
  const suite = profileArgument([scope, 'C:\\Synthetic [profiles]\\arbora-suite-SECOND'], true, '\\');
  for (const filter of [exact, suite]) {
    assert.match(command('--user-data-dir="' + profile + '"'), filter);
    assert.match(command('"--user-data-dir=' + profile + '"'), filter);
    assert.match(command('--database="' + profile + '\\Crashpad"'), filter);
    assert.doesNotMatch(command('--user-data-dir="' + profile.replace('ABC123', 'ABC124') + '"'), filter);
    assert.doesNotMatch(command('--user-data-dir="' + scope + '-foreign\\arbora-e2e-ZYX987"'), filter);
    assert.doesNotMatch(command('--user-data-dir="' + profile + '\\unrelated"'), filter);
    assert.doesNotMatch(command('--unrelated="' + profile + '"'), filter);
  }
  assert.doesNotMatch(command('--user-data-dir="' + profile + '0"'), exact);
  assert.match(command('--user-data-dir="' + profile.replace('ABC123', 'SECOND') + '"'), suite);
});
