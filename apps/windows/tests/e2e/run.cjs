'use strict';

const { spawn } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs/promises');
const path = require('node:path');
const {
  isProfile, killProfileBrowser, killSuiteBrowsers, lockedByExitingBrowser, profileRoot, removeProfile, suitePrefix,
  syncFolderPrefix,
  withDeadline,
} = require('./browser-cleanup.cjs');

const fileTimeout = 135_000;
const fileTimeouts = { 'sync-folder.test.cjs': 260_000 };

// Removes the file's profiles. A profile still held only by exited Chromium processes (which
// Windows has not released yet) is kept for a last attempt at the end of the suite.
async function cleanScope(scope, reported, deferred) {
  const profiles = await fs.readdir(scope);
  let unexpected = 0;
  for (const name of profiles) {
    if (name.startsWith(syncFolderPrefix)) {
      await removeProfile(path.join(scope, name), scope);
      unexpected++;
      continue;
    }
    if (!isProfile(name)) continue;
    const profile = path.join(scope, name);
    if (!reported.has(profile)) unexpected++;
    const stopped = await killProfileBrowser(profile);
    try {
      await removeProfile(profile, scope);
    } catch (error) {
      if (!lockedByExitingBrowser(error, stopped)) throw error;
      deferred.push({ scope, profile });
    }
  }
  if (!deferred.some((entry) => entry.scope === scope)) await fs.rmdir(scope);
  return unexpected;
}

async function runFile(file, root, counts, deferred, scopes) {
  // A worker that exits before its finally block can only leave profiles in this directory.
  const scope = await fs.mkdtemp(path.join(root, suitePrefix));
  scopes.push(scope);
  const reported = new Set();
  let failure;
  try {
    // Run node:test in this child so the watchdog owns the worker PID directly.
    const child = spawn(process.execPath, ['--test-reporter=tap', file], {
      env: { ...process.env, ARBORA_E2E_PROFILE_ROOT: scope },
      stdio: ['inherit', 'inherit', 'inherit', 'ipc'],
    });
    child.on('message', (message) => {
      if (message === 'worker-startup-retry') counts.startupRetries++;
      else if (message === 'teardown-kill') counts.teardownKills++;
      else if (message?.type === 'profile-locked') reported.add(path.resolve(message.profile));
    });
    const done = once(child, 'close');
    let exit;
    try {
      const timeout = fileTimeouts[path.basename(file)] ?? fileTimeout;
      exit = await withDeadline(done, timeout, `${file} timed out after ${timeout / 1000} seconds`);
    } catch (error) {
      child.kill('SIGKILL');
      await withDeadline(done.catch(() => {}), 5_000, `Could not stop the test worker for ${file}`);
      throw error;
    }
    const [code, signal] = exit;
    if (code !== 0) throw new Error(`${file} failed (${signal ?? `exit ${code}`})`);
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    try {
      if (await cleanScope(scope, reported, deferred)) throw new Error(`${file} left profiles that required supervisor cleanup`);
    } catch (error) {
      if (failure) throw new AggregateError([failure, error], `${file} and its cleanup failed`);
      throw error;
    }
  }
}

async function main(files) {
  const counts = { startupRetries: 0, teardownKills: 0 };
  const deferred = [];
  const scopes = [];
  try {
    const root = await profileRoot();
    for (const file of files) {
      try {
        await runFile(file, root, counts, deferred, scopes);
      } catch (error) {
        console.error(error);
        process.exitCode = 1;
      }
    }
  } finally {
    try {
      const { stopped } = await killSuiteBrowsers(scopes);
      if (stopped) throw new Error(`Suite teardown found live disposable browser processes (stopped ${stopped} process trees)`);
      console.log('suite teardown: 0 live disposable browser processes');
    } catch (error) {
      console.error(error);
      process.exitCode = 1;
    }
    const left = [];
    for (const { scope, profile } of deferred) {
      try {
        await removeProfile(profile, scope);
        await fs.rmdir(scope);
      } catch {
        left.push(profile);
      }
    }
    if (left.length) {
      console.warn(`teardown: ${left.length} profile(s) are still held by exited Chromium processes that Windows ` +
        `has not released; they are left on disk: ${left.join(', ')}`);
    }
    console.log(`worker-startup retries: ${counts.startupRetries}`);
    console.log(`teardown kills: ${counts.teardownKills}`);
  }
}

main(process.argv.slice(2)).catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
