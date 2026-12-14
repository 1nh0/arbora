'use strict';
/* Shared helpers for the Android canonical-session tests. Synthetic data only. */
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '..', '..', '..');
const EXT = path.join(ROOT, 'apps', 'android');
const core = require(path.join(ROOT, 'packages', 'session-core'));

/** Deterministic canonical UUIDs: uuid(1) -> 00000000-0000-4000-8000-000000000001. */
const uuid = n => `00000000-0000-4000-8000-${n.toString(16).padStart(12, '0')}`;
const at = s => new Date(Date.UTC(2026, 10, 13, 0, 0, s)).toISOString();

/** Sequential canonical ID source for tests (never Math.random). */
function idSource(start = 0x1000) {
  let next = start;
  return () => uuid(next++);
}

/** Loads an Android UMD script into an isolated context, as importScripts would. */
function loadBrowserScript(file, globals = {}) {
  const context = vm.createContext({URL, TextEncoder, atob, btoa, ...globals});
  context.globalThis = context;
  vm.runInContext(fs.readFileSync(path.join(EXT, file), 'utf8'), context, {filename: file});
  return context;
}

module.exports = {ROOT, EXT, core, uuid, at, idSource, loadBrowserScript};
