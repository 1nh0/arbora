'use strict';

const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { promisify } = require('node:util');

const exec = promisify(execFile);
const commandTimeout = 10_000;
const profilePrefix = 'arbora-e2e-';
const syncProfilePrefixes = ['arbora-sync-a-', 'arbora-sync-b-'];
const syncFolderPrefix = 'arbora-sync-folder-';
const profilePrefixes = [profilePrefix, ...syncProfilePrefixes];
const isProfile = (name) => profilePrefixes.some((prefix) => name.startsWith(prefix));
const suitePrefix = 'arbora-suite-';

async function profileRoot() {
  const defaultRoot = process.platform === 'win32' ? 'C:/Common/repository/profiles' : os.tmpdir();
  const root = path.resolve(process.env.ARBORA_E2E_PROFILE_ROOT || defaultRoot);
  await fs.mkdir(root, { recursive: true });
  return fs.realpath(root);
}

async function withDeadline(work, ms, message) {
  let timer;
  try {
    return await Promise.race([work, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(message)), ms);
    })]);
  } finally {
    clearTimeout(timer);
  }
}

async function removeProfile(profile, root) {
  assert.equal(path.dirname(profile), root);
  assert.ok(isProfile(path.basename(profile)) || path.basename(profile).startsWith(syncFolderPrefix));
  const resolved = await fs.realpath(profile).catch((error) => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (!resolved) return;
  assert.equal(resolved, profile);
  await fs.rm(resolved, { recursive: true, force: true, maxRetries: 5 });
}

// Playwright starts Chromium in its own process group on Unix. On Windows,
// target the process tree using the exact disposable profile in its arguments.
// Returns how many process trees were stopped and which processes are only exiting: on Windows
// (seen on ARM64) a Chromium process whose exit code is already set can stay listed for a long
// time, still holding profile files. No kill ends it sooner, so it is reported, not waited for.
async function killProfileBrowser(profile) {
  assert.ok(path.isAbsolute(profile) && isProfile(path.basename(profile)));
  return stopBrowsers([profile]);
}

// The supervisor keeps the scope names even after their directories are gone.
async function killSuiteBrowsers(scopes) {
  assert.ok(scopes.every((scope) => path.isAbsolute(scope) && path.basename(scope).startsWith(suitePrefix)));
  return scopes.length ? stopBrowsers(scopes, true) : { stopped: 0, exiting: [] };
}

function profileArgument(paths, useScopes, separator = path.sep) {
  const escape = (value) => value.replace(/[.*+?^$(){}|[\]\\]/g, '\\$&');
  const alternatives = paths.map(escape).join('|');
  const child = useScopes ? escape(separator) + '(?:' + profilePrefixes.map(escape).join('|') + ')[a-zA-Z0-9]+' : '';
  const crashpad = '(?:' + escape(separator + 'Crashpad') + ')?';
  return new RegExp('(?:^|\\s)"?--(?:user-data-dir|database)="?(?:' + alternatives + ')' + child + crashpad + '"?(?:\\s|$)');
}

async function stopBrowsers(paths, useScopes = false) {
  const argument = profileArgument(paths, useScopes);
  if (process.platform === 'win32') {
    const script = String.raw`
      $ErrorActionPreference = 'Stop'
      function Get-ProfileProcess {
        Get-CimInstance Win32_Process -Filter "Name = 'chrome.exe' OR Name = 'vivaldi.exe'" |
          Where-Object { $_.CommandLine -match $env:ARBORA_E2E_PROFILE_ARGUMENT }
      }
      function Get-ProfileBrowser {
        Get-ProfileProcess |
          Where-Object {
            # CIM can still list exited Chromium processes on Windows ARM64.
            $native = Get-Process -Id $_.ProcessId -ErrorAction SilentlyContinue
            if ($native) {
              try { -not $native.HasExited } finally { $native.Dispose() }
            }
          }
      }
      function Stop-BrowserTree($browser) {
        # taskkill can report that a descendant already exited with the browser.
        $ErrorActionPreference = 'SilentlyContinue'
        if (Get-Process -Id $browser.ProcessId) {
          & "$env:SystemRoot\System32\taskkill.exe" /PID $browser.ProcessId /T /F 2>&1 | Out-Null
        }
      }
      $owned = @(Get-ProfileBrowser)
      $stopped = 0
      # Roots first: the browser, or a renderer left behind after its browser exited.
      foreach ($browser in $owned) {
        if ($browser.ParentProcessId -notin $owned.ProcessId) { Stop-BrowserTree $browser; $stopped++ }
      }
      $remaining = if ($owned.Count) { @(Get-ProfileBrowser) } else { @() }
      if ($remaining.Count) {
        foreach ($browser in $remaining) { Stop-BrowserTree $browser; $stopped++ }
        $remaining = @(Get-ProfileBrowser)
      }
      if ($remaining.Count) {
        throw "Could not stop disposable browser processes $($remaining.ProcessId -join ', ')"
      }
      $exiting = @(Get-ProfileProcess | ForEach-Object { $_.ProcessId })
      Write-Output ('stopped=' + $stopped + ' exiting=' + ($exiting -join ','))
    `;
    const { stdout } = await exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
      env: { ...process.env, ARBORA_E2E_PROFILE_ARGUMENT: argument.source }, timeout: commandTimeout, windowsHide: true,
    });
    const result = /stopped=(\d+) exiting=([\d,]*)/.exec(stdout);
    assert.ok(result, 'Windows browser cleanup did not report verification');
    return { stopped: Number(result[1]), exiting: result[2] ? result[2].split(',').map(Number) : [] };
  }

  const inspect = process.platform === 'linux' ? linuxBrowserGroups : psBrowserGroups;
  const stopped = new Set();
  const deadline = Date.now() + 3_000;
  for (;;) {
    const groups = await inspect(argument);
    if (!groups.size) return { stopped: stopped.size, exiting: [] };
    if (Date.now() >= deadline) throw new Error('Could not stop disposable browser groups: ' + [...groups].join(', '));
    for (const group of groups) {
      try {
        process.kill(-group, 'SIGKILL');
        stopped.add(group);
      } catch (error) {
        if (error.code !== 'ESRCH') throw error;
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

// Only processes that already exited (see killProfileBrowser) still hold this profile's files.
function lockedByExitingBrowser(error, stopped) {
  return ['EBUSY', 'EPERM'].includes(error?.code) && stopped?.exiting.length > 0;
}

// Windows only (undefined elsewhere): this profile's Chromium processes as { pid, type, exited }.
// `exited` means the exit code is set but Windows still lists the process (see killProfileBrowser).
async function profileProcesses(profile) {
  assert.ok(path.isAbsolute(profile) && isProfile(path.basename(profile)));
  if (process.platform !== 'win32') return undefined;
  const script = String.raw`
    $ErrorActionPreference = 'Stop'
    Get-CimInstance Win32_Process -Filter "Name = 'chrome.exe' OR Name = 'vivaldi.exe'" |
      Where-Object { $_.CommandLine -match $env:ARBORA_E2E_PROFILE_ARGUMENT } | ForEach-Object {
        $type = [regex]::Match($_.CommandLine, '--type=([\w-]+)').Groups[1].Value
        $native = Get-Process -Id $_.ProcessId -ErrorAction SilentlyContinue
        $exited = if ($native) { try { $native.HasExited } finally { $native.Dispose() } } else { $true }
        Write-Output ('process ' + $_.ProcessId + ' ' + $(if ($type) { $type } else { 'browser' }) + ' ' + $exited)
      }
  `;
  const { stdout } = await exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    env: { ...process.env, ARBORA_E2E_PROFILE_ARGUMENT: profileArgument([profile], false).source },
    timeout: commandTimeout, windowsHide: true,
  });
  return [...stdout.matchAll(/^process (\d+) (\S+) (True|False)\s*$/gm)]
    .map(([, pid, type, exited]) => ({ pid: Number(pid), type, exited: exited === 'True' }));
}

// The browser process itself has quit (gone, or exited and not yet released by Windows).
function browserQuit(processes) {
  return !processes.some(({ type, exited }) => type === 'browser' && !exited);
}

// The browser still runs, but every child it could be waiting for has already exited: Chromium
// is waiting for Windows to release those processes, not doing shutdown work of its own.
function waitingOnExitedChildren(processes) {
  const browser = processes.filter(({ type }) => type === 'browser');
  const children = processes.filter(({ type }) => type !== 'browser' && type !== 'crashpad-handler');
  return browser.length > 0 && browser.every(({ exited }) => !exited) &&
    children.length > 0 && children.every(({ exited }) => exited);
}

async function linuxBrowserGroups(argument) {
  // The Playwright CI container can lack procps. Read exact argv entries from procfs.
  const pids = (await fs.readdir('/proc')).filter((entry) => /^\d+$/.test(entry));
  const groups = await Promise.all(pids.map(async (pid) => {
    try {
      const args = await fs.readFile(`/proc/${pid}/cmdline`, 'utf8');
      if (!args.split('\0').some((arg) => argument.test(arg))) return;
      const stat = await fs.readFile(`/proc/${pid}/stat`, 'utf8');
      // After the parenthesized executable name: state, parent PID, process group ID.
      return Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[2]);
    } catch (error) {
      if (!['ENOENT', 'ESRCH', 'EACCES', 'EPERM'].includes(error.code)) throw error;
    }
  }));
  return new Set(groups.filter((group) => Number.isInteger(group) && group > 1));
}

async function psBrowserGroups(argument) {
  const { stdout } = await exec('ps', ['-A', '-o', 'pgid=,args='], { timeout: commandTimeout });
  const groups = new Set();
  for (const line of stdout.split('\n')) {
    const row = /^\s*(\d+)\s+(.+)$/.exec(line);
    if (row && argument.test(row[2])) groups.add(Number(row[1]));
  }
  return groups;
}

module.exports = {
  killProfileBrowser, killSuiteBrowsers, lockedByExitingBrowser, profileArgument, profilePrefix, profileProcesses,
  profileRoot, removeProfile, suitePrefix,
  browserQuit, waitingOnExitedChildren, withDeadline,
  isProfile, syncProfilePrefixes, syncFolderPrefix,
};
