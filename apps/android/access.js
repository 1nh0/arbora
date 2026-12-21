/* The small page that asks for the sync folder for the pop-up. Vivaldi closes the pop-up when it shows its Allow
 * message or the folder picker, and then doesn't keep the answer, so the page that asks must be one that stays open.
 *   access.html?do=fix&back=<tab>     gives the stored folder back (Allow access)
 *   access.html?do=choose&back=<tab>  chooses a folder and connects, with the passphrase when needed
 *   access.html?do=keep               nothing to ask: the page only has to stay open
 * Vivaldi takes the access away about 5 s after the last Arbora tab closes, and the pop-up isn't a tab. So when it
 * is done the page goes back to the tab that was showing, and stays open in the background. */
'use strict';
(() => {
  const $ = id => document.getElementById(id);
  const Location = globalThis.ArboraSyncLocation;
  const params = new URLSearchParams(location.search);
  const log = (event, data) => globalThis.ArboraDebug?.log(event, data);
  const store = () => globalThis.ArboraSyncStore.indexedDbStore();
  const show = (id, on) => $(id).classList.toggle('hidden', !on);
  let mode = params.get('do');
  let directory = null, busy = false, waiting = null; // waiting: {id, needs}, a chosen folder that needs a passphrase

  const send = (action, extra = {}) => new Promise((resolve, reject) => {
    chrome.runtime.sendMessage({channel: 'ArboraSyncV1', action, ...extra}, reply => {
      const failure = chrome.runtime.lastError;
      if (failure || !reply?.ok) reject(new Error(reply?.error || 'Sync is not ready. Try again in a moment.'));
      else resolve(reply.value);
    });
  });
  /** go: the label of the main button, or null for none. */
  globalThis.ArboraUI?.wirePassphrases();
  function say(text, {go = null, choose = false, form = false, title} = {}) {
    if (title) $('accessTitle').textContent = title;
    log('access-message', {go, choose, form});
    $('accessText').textContent = text;
    $('accessGo').textContent = go || '';
    globalThis.ArboraUI?.maskPassphrases();
    show('accessGo', Boolean(go)); show('accessChoose', choose); show('accessForm', form);
  }

  async function goBack() {
    const back = Number(params.get('back'));
    try { if (params.get('back') && Number.isInteger(back)) await chrome.tabs.update(back, {active: true}); } catch (_) { /* that tab is closed */ }
  }
  async function leave() {
    await goBack();
    try { const own = await chrome.tabs.getCurrent(); await chrome.tabs.remove(own.id); } catch (_) { window.close(); }
  }
  async function keep() {
    mode = 'keep'; waiting = null;
    // After a Vivaldi restart the tab comes back with this address, and then asks only if it has to.
    try { history.replaceState(null, '', 'access.html?do=keep'); } catch (_) { /* only the address */ }
    say('Keep this tab open so Arbora can sync. If you close it, Arbora may ask for the folder again.', {title: 'Arbora sync is on'});
    show('accessCancel', false);
    await goFirst('done');
    setTimeout(() => void goFirst('later').then(() => { placing = false; }), 2000);
  }
  // Tell the next Arbora page that the loss is over, so it doesn't show the message again.
  async function forgetLoss() {
    const {ACCESS_LOSS, ACCESS_RECOVERED} = globalThis.ArboraLogStore || {};
    if (!ACCESS_LOSS) return;
    try {
      const loss = (await chrome.storage.local.get(ACCESS_LOSS))[ACCESS_LOSS];
      if (Number.isFinite(loss?.time)) await chrome.storage.local.set({[ACCESS_RECOVERED]: loss.time});
      globalThis.ArboraLogStore.resetAccessLoss();
    } catch (_) { /* the next page checks the folder itself */ }
  }
  // Done only when the worker, which does the syncing, really reached the folder.
  async function finish(trigger) {
    const {permission} = await send('PROBE', {reason: 'access-page-' + trigger});
    const view = permission === 'granted' ? await send('CHECK', {recovery: true}) : null;
    const ok = Boolean(view?.connected && !view.unavailable);
    log('access-page-result', {trigger, worker: permission, reachable: ok});
    if (!ok) return false;
    await forgetLoss();
    say('Done. Arbora can sync again.', {title: 'Sync folder connected'});
    show('accessCancel', false);
    setTimeout(() => void keep().then(goBack), 900);
    return true;
  }
  const notBack = () => say('Vivaldi didn’t give the folder back. Try again, or choose the same sync folder again.', {go: 'Try again', choose: true});

  async function allow() {
    say('Tap Allow in Vivaldi’s message.');
    const result = await Location.regrant(directory, {knownLoss: true});
    log('folder-regrant-result', {trigger: 'access-page', ok: result.ok, before: result.before, after: result.after, ms: result.ms, error: result.error});
    if (!result.ok) return notBack();
    say('Checking the folder…');
    if (!await finish('fix')) notBack();
  }
  async function connected(id, values) {
    say('Connecting…');
    const result = await send('CONNECT', {id, values});
    if (result?.needs) {
      waiting = {id, needs: result.needs};
      const create = result.needs === 'setup';
      show('accessRepeatLabel', create); show('accessNote', create);
      say(create ? 'Create a passphrase for your sync files.' : 'Enter your Arbora passphrase.', {form: true, title: 'Passphrase'});
      $('accessPassphrase').focus();
      return;
    }
    waiting = null;
    $('accessPassphrase').value = $('accessRepeat').value = '';
    if (!await finish('choose')) say('The folder is connected, but Arbora can’t reach it. Choose it again.', {go: 'Choose sync folder'});
  }
  async function choose() {
    let picked;
    try { picked = await Location.chooseDirectory(); } // needs the tap, so it comes first
    catch (error) { if (error?.name === 'AbortError') return; throw error; }
    const id = crypto.randomUUID();
    await store().stage(id, {directory: picked});
    await connected(id, {});
  }
  const choosing = () => mode === 'choose' || !directory;
  const askChoose = text => say(text || 'Choose the folder Arbora uses to sync.', {go: 'Choose sync folder', title: 'Sync folder'});
  // First in the tab bar. Only while the page is new: a page that the user moves later stays where it is. Checked
  // again after Allow and after going back, because Vivaldi was seen putting the new tab last.
  let placing = Boolean(params.get('new'));
  async function goFirst(when) {
    if (!placing) return;
    try {
      const {id, index} = await chrome.tabs.getCurrent();
      if (index > 0) await chrome.tabs.move(id, {index: 0});
      log('access-page-first-place', {when, from: index, to: (await chrome.tabs.get(id)).index});
    } catch (error) { log('access-page-first-place-failed', {error}); }
  }
  const askAllow = () => {
    say('Arbora lost access to the sync folder, so syncing is paused. Allow it once, and keep this tab open.', {go: 'Allow access', title: 'Access to the sync folder'});
    show('accessCancel', true);
  };
  // The page that stays open: it asks only after a restart of Vivaldi, and closes when this phone was disconnected.
  async function rest() {
    const connection = await store().connection();
    if (!connection) { await leave(); return; }
    directory = connection.location?.directory ?? null;
    const permission = await Location.pagePermission(directory);
    log('access-page-keep', {permission});
    if (permission === 'granted') await keep();
    else askAllow();
  }
  async function run(task) {
    if (busy) return;
    busy = true;
    try { await task(); }
    catch (error) {
      log('access-page-failed', {error});
      const text = globalThis.ArboraUI.userMessage(error, 'Couldn’t access the sync folder. Choose the folder again.');
      if (waiting) say(text, {form: true});
      else if (choosing()) askChoose(text);
      else say(text, {go: 'Try again', choose: true});
    } finally { busy = false; }
  }

  $('accessGo').addEventListener('click', () => void run(choosing() ? choose : allow));
  $('accessChoose').addEventListener('click', () => void run(choose));
  $('accessCancel').addEventListener('click', () => void leave());
  $('accessForm').addEventListener('submit', event => {
    event.preventDefault();
    if (!waiting) return;
    const {id, needs} = waiting;
    void run(() => connected(id, {mode: needs, passphrase: $('accessPassphrase').value, repeat: $('accessRepeat').value}));
  });

  void run(async () => {
    try {
      const size = Number((await chrome.storage.local.get('arboraAndroidFontSizeV1')).arboraAndroidFontSizeV1);
      if (size >= 6 && size <= 24) document.documentElement.style.setProperty('--tree-font-size', size + 'px');
    } catch (_) { /* normal size */ }
    if (!Location.supported()) { say(Location.noFolderSupport); return; }
    await goFirst('open');
    // Ask the phone not to unload this tab. Not every browser has this.
    try { await chrome.tabs.update((await chrome.tabs.getCurrent()).id, {autoDiscardable: false}); } catch (_) { /* the phone decides */ }
    if (mode === 'keep') { await rest(); return; }
    directory = (await store().connection())?.location?.directory ?? null;
    if (choosing()) { askChoose(); return; }
    if (await Location.pagePermission(directory) === 'granted' && await finish('already')) return;
    askAllow();
  });
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && mode === 'keep') void run(rest); });
})();
