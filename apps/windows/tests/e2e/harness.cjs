'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { test } = require('node:test');
const manifest = require('../../manifest.json');
const {
  killProfileBrowser, lockedByExitingBrowser, profilePrefix, profileProcesses, profileRoot, removeProfile,
  browserQuit, waitingOnExitedChildren, withDeadline,
  syncProfilePrefixes,
} = require('./browser-cleanup.cjs');

const extension = path.resolve(__dirname, '../..');
const launchTimeout = 15_000;
const closeTimeout = 10_000;

class WorkerStartupError extends Error {}

function browserTest(name, run, { timeout = 120_000 } = {}) {
  return test(name, { timeout }, run);
}

async function rowBox(row, { scroll = false } = {}) {
  const deadline = Date.now() + 4000;
  do {
    const timeout = Math.max(1, deadline - Date.now());
    try {
      // A tree render can replace the row while Playwright is waiting for it
      // to stop moving. Resolve the locator again if that happens.
      if (scroll) await row.scrollIntoViewIfNeeded({ timeout });
      const box = await row.boundingBox({ timeout: Math.max(1, deadline - Date.now()) });
      if (box) return box;
      await row.waitFor({ state: 'visible', timeout: Math.max(1, deadline - Date.now()) });
    } catch (error) {
      if (!error.message.includes('Element is not attached to the DOM')) throw error;
    }
  } while (Date.now() < deadline);
  throw new Error(`Could not measure rendered row: ${row}`);
}

async function launchOptions(extensionPath, { restoreLastSession, loadExtension, useStartupPreference }) {
  let chromium;
  try {
    ({ chromium } = require('playwright'));
  } catch (error) {
    throw new Error('Playwright is required for Windows e2e tests. Install the pinned dependency with npm ci.', { cause: error });
  }

  const browser = process.env.ARBORA_E2E_BROWSER ?? 'chromium';
  assert.ok(['chromium', 'vivaldi'].includes(browser), 'ARBORA_E2E_BROWSER must be chromium or vivaldi');
  const vivaldi = browser === 'vivaldi';
  const executablePath = vivaldi
    ? process.env.ARBORA_VIVALDI_PATH ||
      (process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Vivaldi', 'Application', 'vivaldi.exe'))
    : chromium.executablePath();
  if (!executablePath || !(await fs.stat(executablePath).catch(() => null))?.isFile()) {
    const setting = vivaldi ? 'Set ARBORA_VIVALDI_PATH to the installed executable.' : 'Provision Playwright Chromium for the pinned Playwright version.';
    throw new Error(`${browser} executable is missing (${executablePath ?? 'no path configured'}). ${setting}`);
  }

  return {
    chromium,
    options: {
      executablePath,
      channel: 'chromium',
      headless: true,
      timeout: launchTimeout,
      offline: true,
      ignoreDefaultArgs: [
        ...(loadExtension ? ['--disable-extensions'] : []),
        ...(useStartupPreference ? ['about:blank'] : []),
      ],
      args: [
        // Vivaldi's native UI can prevent the Playwright pipe from connecting.
        ...(vivaldi ? ['--disable-vivaldi'] : []),
        ...(restoreLastSession ? ['--restore-last-session'] : []),
        ...(loadExtension ? [`--disable-extensions-except=${extensionPath}`, `--load-extension=${extensionPath}`] : []),
        '--host-resolver-rules=MAP * ~NOTFOUND',
        '--no-proxy-server',
        '--disable-quic',
      ],
    },
  };
}

function extensionOrigin(url) {
  // Node's URL.origin is "null" for chrome-extension URLs.
  const parsed = new URL(url);
  return parsed.protocol === 'chrome-extension:' ? `${parsed.protocol}//${parsed.host}` : null;
}

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Tells the suite supervisor (run.cjs) about a recovered harness problem, so its summary can count it.
async function notifySupervisor(message) {
  if (!process.send) return;
  await new Promise((resolve, reject) => {
    process.send(message, (error) => error ? reject(error) : resolve());
  });
}

async function exposedWorker(context, matches, timeout) {
  return context.serviceWorkers().find(matches) ??
    await context.waitForEvent('serviceworker', { predicate: matches, timeout }).catch((error) => {
      if (error.name !== 'TimeoutError') throw error;
      return undefined;
    });
}

// The browser's own list of service worker targets, read over CDP through a tab that is already open.
// It opens no tab, so Arbora records nothing (#145: a chrome://extensions tab used to land in Closed).
async function workerTargets(context, matches) {
  const page = workerAnchor(context);
  if (!page) return [];
  const cdp = await context.newCDPSession(page);
  try {
    const { targetInfos } = await cdp.send('Target.getTargets');
    return targetInfos.filter((target) => target.type === 'service_worker' && matches({ url: () => target.url }));
  } finally {
    await cdp.detach().catch(() => {});
  }
}

function workerAnchor(context) {
  const pages = context.pages();
  return pages.find((page) => new URL(page.url()).pathname === '/' + manifest.side_panel.default_path) ?? pages[0];
}

// Chromium sometimes starts the extension worker during browser startup without auto-attaching
// Playwright to it (CDP lists the target with attached: false). Playwright then never reports
// that worker, however long a test waits; only a later worker start is attached again.
function workerState(targets) {
  if (!targets.length) return 'the browser lists no Arbora worker';
  return targets.some(({ attached }) => !attached)
    ? 'the worker runs, but Chromium did not attach Playwright to it'
    : 'the worker is attached but Playwright did not report it';
}

async function extensionHost(context, matches = isArboraWorker) {
  // ARBORA_E2E_FORCE_WORKER_FALLBACK=1 always uses the fallback below, to check it (#145).
  const worker = !process.env.ARBORA_E2E_FORCE_WORKER_FALLBACK && await exposedWorker(context, matches, 3000);
  if (worker) return extensionOrigin(worker.url());
  // Headless Chromium can start the unpacked extension before Playwright sees its worker.
  // Read the ID from the browser's target list instead, then use the panel to wake the worker.
  const deadline = Date.now() + 12_000;
  for (;;) {
    const targets = await workerTargets(context, matches);
    if (targets.length) {
      console.warn(`worker-discovery: extension ID read from the browser's targets (${workerState(targets)}).`);
      return extensionOrigin(targets[0].url);
    }
    if (Date.now() > deadline) throw new WorkerStartupError(`Could not find the Arbora extension: ${workerState(targets)}`);
    await delay(250);
  }
}

// Use the same worker over the existing CDP pipe if Playwright missed the auto-attach.
// Attaching through an existing page also keeps a worker with test instrumentation alive.
async function attachWorker(context, target) {
  const cdp = await context.newCDPSession(workerAnchor(context));
  let sessionId;
  try {
    ({ sessionId } = await cdp.send('Target.attachToTarget', { targetId: target.targetId, flatten: false }));
  } catch (error) {
    await cdp.detach().catch(() => {});
    if (error.message.includes('No target with given id')) return undefined;
    throw error;
  }
  let nextId = 0;
  return {
    url: () => target.url,
    async evaluate(fn, arg) {
      const id = ++nextId;
      const reply = Promise.withResolvers();
      function onMessage(event) {
        if (event.sessionId !== sessionId) return;
        const message = JSON.parse(event.message);
        if (message.id === id) reply.resolve(message);
      }
      function onDetach(event) {
        if (event.sessionId === sessionId) reply.reject(new Error('The Arbora worker target closed during evaluation'));
      }
      cdp.on('Target.receivedMessageFromTarget', onMessage);
      cdp.on('Target.detachedFromTarget', onDetach);
      try {
        const message = JSON.stringify({
          id, method: 'Runtime.evaluate', params: {
            expression: '(' + fn + ')(' + JSON.stringify(arg) + ')',
            awaitPromise: true, returnByValue: true,
          },
        });
        const response = await withDeadline(
          Promise.all([cdp.send('Target.sendMessageToTarget', { sessionId, message }), reply.promise]),
          launchTimeout, 'The Arbora worker did not finish evaluating the test command',
        );
        const { error, result } = response[1];
        if (error || result.exceptionDetails) {
          throw new Error(error?.message ?? result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
        }
        return result.result.value;
      } finally {
        cdp.off('Target.receivedMessageFromTarget', onMessage);
        cdp.off('Target.detachedFromTarget', onDetach);
      }
    },
  };
}

// Discovery is part of setup. Only a worker absent from both sources needs a fresh browser.
async function arboraWorker(context, matches = isArboraWorker, timeout = 8000) {
  const deadline = Date.now() + timeout;
  let targets;
  do {
    const worker = !process.env.ARBORA_E2E_FORCE_WORKER_FALLBACK && context.serviceWorkers().find(matches);
    if (worker) return worker;
    targets = await workerTargets(context, matches);
    if (targets.length) {
      const attached = await attachWorker(context, targets[0]);
      if (attached) return attached;
    }
    await delay(100);
  } while (Date.now() < deadline);
  throw new WorkerStartupError(`Could not attach to the Arbora worker within ${timeout / 1000} s: ${workerState(targets)}`);
}

const isArboraWorker = (worker) => {
  const url = worker.url();
  return url.startsWith('chrome-extension://') && new URL(url).pathname === `/${manifest.background.service_worker}`;
};

// A disposable browser profile (never the real one). `prepareExtension(profile)` can return another
// extension folder to load, such as a copy with a test fixture.
// If setup fails because Playwright never saw the Arbora worker (WorkerStartupError) before the
// scenario restarted the browser, the scenario runs once more in a fresh browser and profile.
async function withProfile(run, prepareExtension = async () => extension, options = {}) {
  const attempt = { restarted: false };
  try {
    return await profileScenario(run, prepareExtension, options, attempt);
  } catch (error) {
    if (!(error instanceof WorkerStartupError) || attempt.restarted) throw error;
    // The first browser is closed and its profile removed. Only setup had used it.
    console.warn(`worker-startup retry: ${error.message}. Opening a fresh disposable browser.`);
    await notifySupervisor('worker-startup-retry');
    return profileScenario(run, prepareExtension, options, { restarted: false });
  }
}

async function profileScenario(run, prepareExtension, {
  headless = true, restoreLastSession = false, runTimeout = 65_000, restartCloseTimeout = closeTimeout,
  prefix = profilePrefix,
} = {}, attempt) {
  assert.ok(prefix === profilePrefix || syncProfilePrefixes.includes(prefix));
  const browser = process.env.ARBORA_E2E_BROWSER ?? 'chromium';
  const root = await profileRoot();
  const profile = await fs.mkdtemp(path.join(root, prefix));
  let opening;
  let closing;
  let stopped = false;
  let browserStopped = true;
  let lastStop;
  let failure;

  async function forceStop() {
    lastStop = await killProfileBrowser(profile);
    browserStopped = true;
  }

  // Returns the close error when the browser had to be stopped by force.
  function close(timeout = closeTimeout) {
    if (!opening) return;
    return closing ??= (async () => {
      const context = await opening.catch(() => undefined);
      if (!context) {
        await forceStop();
        return;
      }
      const started = Date.now();
      let watching = true;
      let quitEarly;
      try {
        // See below: from 3 s on, also notice a browser that has quit while Playwright still waits.
        const quit = (async () => {
          if (process.platform !== 'win32') return new Promise(() => {});
          await delay(3000);
          while (watching) {
            const processes = await profileProcesses(profile).catch(() => undefined);
            if (watching && processes && browserQuit(processes)) return processes;
            await delay(1000);
          }
          return new Promise(() => {});
        })();
        quitEarly = await withDeadline(Promise.race([context.close().then(() => undefined), quit]), timeout,
          `Disposable browser did not close within ${timeout / 1000} seconds`);
      } catch (error) {
        watching = false;
        // Playwright's close waits until the browser's stdout/stderr pipes close, and Chromium's child
        // processes inherit them. On this machine Windows can take a long time to release a renderer
        // that has already exited, so the pipes stay open after the browser itself has quit (and
        // Chromium, if it is still running, waits up to a minute for each such child). Look at what
        // is still there before deciding whether the close failed.
        const processes = await profileProcesses(profile).catch(() => undefined);
        const shutdownDone = !!processes && (browserQuit(processes) || waitingOnExitedChildren(processes));
        try {
          await forceStop();
        } catch (cleanupError) {
          throw new AggregateError([error, cleanupError], 'Could not stop the disposable browser');
        }
        const states = processes?.map(({ pid, type, exited }) => `${type} ${pid}${exited ? ' (exited)' : ''}`).join(', ');
        console.warn(`teardown-kill: ${error.message}; stopped ${lastStop.stopped} process tree(s) after ` +
          `${Date.now() - started} ms. Processes at the limit: ${states || 'none listed'}.` +
          (shutdownDone ? ' The browser had quit, or was only waiting for exited child processes to be released.' : '') +
          (lastStop.exiting.length ? ` ${lastStop.exiting.length} exited process(es) are not released yet.` : ''));
        await notifySupervisor('teardown-kill');
        // The browser finished its own shutdown (it quit, or only waits for exited children), so
        // its session state is written: this close counts as complete, also before a restart.
        if (shutdownDone) return;
        return error;
      } finally {
        watching = false;
      }
      // A closed Playwright context can still leave live Chromium children behind.
      // Verify their exit before deleting the profile or opening it again.
      await forceStop();
      if (quitEarly || lastStop.stopped) {
        console.warn(`teardown-kill: the browser closed after about ${Date.now() - started} ms. ` +
          `Stopped ${lastStop.stopped} remaining process tree(s).`);
        await notifySupervisor('teardown-kill');
      }
    })();
  }

  try {
    const extensionPath = await prepareExtension(profile);
    async function launch({
      restoreLastSession: restore = restoreLastSession, loadExtension = true, useStartupPreference = false,
    } = {}) {
      assert.ok(!stopped, 'The disposable profile is already tearing down');
      closing = undefined;
      const { chromium, options } = await launchOptions(extensionPath, {
        restoreLastSession: restore, loadExtension, useStartupPreference,
      });
      if (prefix !== profilePrefix) options.args.push('--arbora-e2e-sync');
      browserStopped = false;
      opening = withDeadline(chromium.launchPersistentContext(profile, { ...options, headless }),
        launchTimeout + 5_000, 'Browser launch and cleanup did not finish').then((context) => {
        context.setDefaultTimeout(launchTimeout);
        return context;
      }, (cause) => {
        throw new Error(`Could not launch ${browser} with a disposable profile.`, { cause });
      });
      return opening;
    }
    const context = await launch();
    await withDeadline(run(context, browser, {
      profile,
      async restart({ beforeLaunch, ...options } = {}) {
        attempt.restarted = true;
        // A restart needs Chromium to flush session state before it opens the same profile again,
        // so a forced close here fails the scenario.
        const forced = await close(restartCloseTimeout);
        if (forced) throw forced;
        await beforeLaunch?.(profile);
        return launch(options);
      },
    }), runTimeout, `Disposable browser scenario timed out after ${runTimeout / 1000} seconds`);
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    stopped = true;
    const errors = [];
    try {
      // A forced final close does not fail a scenario that passed; close() reports it.
      await close();
    } catch (error) {
      errors.push(error);
    }
    try {
      if (browserStopped) await removeProfile(profile, root);
    } catch (error) {
      if (lockedByExitingBrowser(error, lastStop)) {
        // Only processes that already exited hold it. The suite supervisor removes it later.
        console.warn(`teardown: ${path.basename(profile)} is still held by exited Chromium processes ` +
          `${lastStop.exiting.join(', ')}; left for the suite cleanup.`);
        await notifySupervisor({ type: 'profile-locked', profile });
      } else {
        errors.push(error);
      }
    }
    if (errors.length && failure) {
      const cause = [...new Set([failure, ...errors])];
      if (cause.length > 1) throw new AggregateError(cause, 'Browser scenario and cleanup failed');
    } else if (errors.length === 1) {
      throw errors[0];
    } else if (errors.length) {
      throw new AggregateError(errors, 'Disposable browser cleanup failed');
    }
  }
}

// The unpacked extension in a disposable profile, with every request outside its own origin blocked.
async function withBrowser(run) {
  await withProfile(async (context, browser) => {
    const origin = await extensionHost(context, isArboraWorker);
    const requests = new Set();
    context.on('request', (request) => requests.add(request.url()));
    await context.route('**/*', (route) => {
      return extensionOrigin(route.request().url()) === origin ? route.continue() : route.abort();
    });
    await run({ browser, context, origin, requests });
  });
}

// Also opens the panel page in a tab (which wakes the worker) and finds the worker.
async function withExtension(run) {
  await withBrowser(async ({ context, origin, ...rest }) => {
    const panel = await context.newPage();
    await panel.goto(`${origin}/${manifest.side_panel.default_path}`);
    const worker = await arboraWorker(context, isArboraWorker, 5_000);
    assert.equal(await worker.evaluate(() => chrome.runtime.getManifest().short_name), 'Arbora');
    const settingsUrl = origin + '/src/settings/settings.html#sessions';
    async function waitForSettings(page) {
      await page.waitForURL(settingsUrl, { timeout: 5000 });
      return page;
    }
    const installSettings = await Promise.any([
      ...context.pages().filter((page) => page !== panel).map(waitForSettings),
      context.waitForEvent('page', { timeout: 5000 }).then(waitForSettings),
    ]);
    await installSettings.getByRole('dialog', { name: 'Name this device' }).waitFor();
    // The install prompt opens an active tab. Panel interactions need the panel in front.
    await panel.bringToFront();
    await run({ context, installSettings, panel, worker, origin, ...rest });
  });
}

module.exports = {
  arboraWorker, browserTest, extension, extensionHost, extensionOrigin, isArboraWorker, rowBox,
  WorkerStartupError, withBrowser, withExtension, withProfile,
};
