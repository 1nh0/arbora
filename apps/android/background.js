/* Arbora for Android worker. The Manager keeps one canonical session and never closes, moves or
 * groups native tabs on its own. Sync (sync-*.js) only reads the open tabs and writes its own file. */
'use strict';
importScripts('resources.js', 'debug-log.js', 'tab-journal.js');
try {
  importScripts('arbora-session-core.global.js','same-page.js','manager-session-model.js','manager-session-runtime.js',
  'sync-restore.js','open-parts.js','manager-session-store.js','manager-session-service.js','manager-background.js',
  'sync-crypto.js','sync-files.js','tab-favicons.js','sync-document.js','sync-location.js','sync-store.js','sync-engine.js','sync-worker.js');
} catch (error) {
  // A script that fails to load leaves Sync and the Manager without listeners; record why.
  globalThis.ArboraDebug?.log('worker-load-failed', error);
  throw error;
}
