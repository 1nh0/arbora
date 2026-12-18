/* Android Manager canonical-session persistence (issue #34).
 * One record in chrome.storage.local["arboraAndroidSessionV1"], written with a
 * single set() per commit so a session change and its device-local bindings
 * are atomic. Commit = validate -> set -> only then replace in-memory state.
 * Failures keep the last-good revision; an unreadable store is never reset or
 * overwritten. Named copies use a separate Arbora-owned key. */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.AndroidSessionStore = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, () => {
  'use strict';
  const KEY = 'arboraAndroidSessionV1';
  const LIBRARY_KEY = 'arboraAndroidSessionLibraryV1';
  const MAX_NAMED = 30;
  const MAX_AUTOMATIC = 5; // saved by Arbora before a replace; only these are ever removed by Arbora
  const KIND = 'arbora-android-session-store';
  const STORE_VERSION = 1;
  const MESSAGES = {
    STORAGE_FULL: 'Browser storage is full. The change was not saved; your previous Tree was kept.',
    STORAGE_WRITE_FAILED: 'The change could not be saved. Your previous Tree was kept.',
    STORE_UNREADABLE: 'The saved Tree could not be read, so it is protected from changes. Nothing was overwritten.',
    STORE_UNAVAILABLE: 'The Tree is not available yet. Nothing was changed.',
    REVISION_NOT_MONOTONIC: 'Internal revision conflict. Nothing was changed.',
    RUNTIME_INVALID: 'Internal binding state was invalid. Nothing was changed.'
  };

  function storeError(code) {
    const error = Error('Manager: ' + MESSAGES[code]);
    error.code = code;
    return error;
  }
  /** Never exposes the underlying message, which could carry browser-provided text. */
  const writeErrorCode = error => (/quota/i.test(String(error?.message || '')) ? 'STORAGE_FULL' : 'STORAGE_WRITE_FAILED');

  function create({storage, core, model, runtime: Runtime, newId, now}) {
    let status = 'new', code = null, state = null, rollback = null, rollbackOrder = {}, queue = Promise.resolve();

    function record(next, keep = rollback, order = rollbackOrder) {
      const document = {kind: KIND, storeVersion: STORE_VERSION, session: next.session, runtime: next.runtime};
      if (keep !== null) {
        document.rollback = keep;
        document.rollbackOrder = order;
      }
      return document;
    }
    async function createFresh() {
      const session = model.newSession({sessionId: newId(), inboxId: newId(), createdAt: now()});
      const next = {session, runtime: Runtime.empty()};
      try { await storage.set({[KEY]: record(next)}); }
      catch (error) { status = 'unavailable'; code = writeErrorCode(error); return {status, code}; }
      state = next; status = 'ready'; code = null;
      return {status: 'created', notices: []};
    }
    function readExisting(raw) {
      if (!raw || typeof raw !== 'object' || raw.kind !== KIND || raw.storeVersion !== STORE_VERSION) {
        status = 'unreadable'; code = 'UNSUPPORTED_STORE'; return {status, code};
      }
      let session;
      try { session = core.validateSession(raw.session); }
      catch (_) { status = 'unreadable'; code = 'SESSION_INVALID'; return {status, code}; }
      const notices = [];
      let runtime = raw.runtime;
      if (!Runtime.isRuntime(runtime)) { runtime = Runtime.empty(); notices.push('RUNTIME_RESET'); }
      rollbackOrder = raw.rollbackOrder || {};
      rollback = typeof raw.rollback === 'string' ? raw.rollback : null;
      state = {session, runtime}; status = 'ready'; code = null;
      return {status: 'ready', notices};
    }
    /** Idempotent once ready/unreadable; a failed initial creation can be retried. */
    function load({createIfMissing = true} = {}) {
      const run = queue.then(async () => {
        if (status === 'ready') return {status: 'ready', notices: []};
        if (status === 'unreadable') return {status, code};
        const raw = (await storage.get(KEY))[KEY];
        if (raw !== undefined && raw !== null) return readExisting(raw);
        return createIfMissing ? createFresh() : {status, code};
      });
      queue = run.catch(() => {});
      return run;
    }
    async function apply(mutate) {
      if (status === 'unreadable') throw storeError('STORE_UNREADABLE');
      if (status !== 'ready') throw storeError('STORE_UNAVAILABLE');
      const current = state;
      const out = mutate(current);
      if (!out) return {changed: false};
      const nextRuntime = out.runtime ?? current.runtime;
      let nextSession = out.session ?? current.session;
      if (nextSession !== current.session) {
        if (!(nextSession.revision > current.session.revision)) throw storeError('REVISION_NOT_MONOTONIC');
        nextSession = core.validateSession(nextSession);
      }
      if (!Runtime.isRuntime(nextRuntime)) throw storeError('RUNTIME_INVALID');
      if (nextSession === current.session && nextRuntime === current.runtime) return {changed: false};
      const next = {session: nextSession, runtime: nextRuntime};
      const nextRollback = out.keepRollback ? core.serializeSession(current.session) : rollback;
      const nextOrder = out.keepRollback ? current.runtime.syncedOrder || {} : rollbackOrder;
      try { await storage.set({[KEY]: record(next, nextRollback, nextOrder)}); }
      catch (error) { throw storeError(writeErrorCode(error)); }
      state = next; // only after the durable write resolved
      rollback = nextRollback;
      rollbackOrder = nextOrder;
      return {changed: true, revision: nextSession.revision, result: out.result};
    }
    /** Serialised: concurrent commits run one at a time against the latest committed state. */
    function commit(mutate) {
      const run = queue.then(() => apply(mutate));
      queue = run.catch(() => {});
      return run;
    }
    async function namedEntries() {
      const raw = (await storage.get(LIBRARY_KEY))[LIBRARY_KEY];
      if (raw === undefined) return [];
      if (!Array.isArray(raw) || raw.length > MAX_NAMED + MAX_AUTOMATIC ||
          raw.some(entry => typeof entry?.id !== 'string' || typeof entry.name !== 'string' ||
            typeof entry.savedAt !== 'string' || typeof entry.canonical !== 'string')) {
        throw Error('Manager: The named session library could not be read. It was kept unchanged.');
      }
      return raw;
    }
    async function writeNamed(entries) {
      try { await storage.set({[LIBRARY_KEY]: entries}); }
      catch (error) { throw storeError(writeErrorCode(error)); }
    }
    async function saveNamed(entry) {
      const entries = await namedEntries();
      if (entries.filter(saved => saved.automatic !== true).length >= MAX_NAMED) {
        throw Error('Manager: Export or remove a saved session before saving another.');
      }
      await writeNamed([entry, ...entries]);
    }
    async function saveAutomatic(entry) {
      const entries = await namedEntries();
      let kept = 1;
      await writeNamed([{...entry, automatic: true},
        ...entries.filter(saved => saved.automatic !== true || ++kept <= MAX_AUTOMATIC)]);
    }
    async function removeNamed(id) {
      const entries = await namedEntries();
      if (!entries.some(entry => entry.id === id)) throw Error('Manager: That saved session is no longer available.');
      await writeNamed(entries.filter(entry => entry.id !== id));
    }
    return Object.freeze({KEY, load, commit, namedEntries, saveNamed, saveAutomatic, removeNamed,
      rollbackSource: () => rollback, rollbackOrder: () => rollbackOrder, status: () => ({status, code}), snapshot: () => state});
  }
  return Object.freeze({KEY, KIND, STORE_VERSION, create});
});
