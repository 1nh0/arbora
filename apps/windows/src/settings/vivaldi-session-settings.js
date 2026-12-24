// #75 Settings → Sessions: Import Vivaldi session. Reads a session that Vivaldi saved, from its Sessions folder
// (chosen once, read-only), and rebuilds what's open: one Tree per Workspace, each stack as a folder.
import { parseVivaldiSession, savedSessions } from '../shared/vivaldi-session.js';
import {
  chooseNativeSessionsFolder, forgetNativeSessionsFolder, nativeSessionsPermission, readNativeSessionsFolder,
  requestNativeSessionsAccess,
} from '../shared/native-sessions-folder.js';

const count = (n, one, many = one + 's') => `${n} ${n === 1 ? one : many}`;

function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text != null) node.textContent = text;
  if (className) node.className = className;
  return node;
}

const FOLDER_HINT = String.raw`C:\Users\<you>\AppData\Local\Vivaldi\User Data\Default\Sessions`;

async function request(message) {
  const reply = await chrome.runtime.sendMessage({ type: 'vivaldi-session-import', ...message });
  if (!reply?.ok) throw new Error(reply?.error || "Arbora couldn't read the tabs open in Vivaldi.");
  return reply.value;
}

const cancelled = (error) => error?.name === 'AbortError';

// The remembered folder, with read access asked again if needed (this needs the click that started it).
async function sessionsFolder({ choose = false } = {}) {
  let directory = choose ? null : await readNativeSessionsFolder().catch(() => null);
  if (directory && await nativeSessionsPermission(directory) !== 'granted' &&
    await requestNativeSessionsAccess(directory) !== 'granted') directory = null;
  return directory ?? chooseNativeSessionsFolder();
}

// Vivaldi's saved sessions whose files are in the folder, newest first.
async function listSessions(directory) {
  let json;
  try {
    json = JSON.parse(await (await (await directory.getFileHandle('sessions.json')).getFile()).text());
  } catch {
    throw new Error(`This folder isn't Vivaldi's Sessions folder. Choose ${FOLDER_HINT}.`);
  }
  const found = [];
  for (const entry of savedSessions(json)) {
    try {
      const file = await (await directory.getFileHandle(entry.filename)).getFile();
      found.push({ ...entry, file, modified: file.lastModified });
    } catch { /* listed by Vivaldi, but the file is gone */ }
  }
  return found.sort((a, b) => b.modified - a.modified);
}

function dialogShell(title, className) {
  const dialog = element('dialog', null, `confirmation ${className}`);
  dialog.setAttribute('aria-label', title);
  const form = element('form');
  dialog.append(element('h2', title), form);
  return { dialog, form };
}

function actions(form, cancelText, acceptText, acceptClass = 'action') {
  const row = element('div', null, 'confirmation-actions');
  const cancel = element('button', cancelText);
  cancel.type = 'button';
  const accept = element('button', acceptText, acceptClass);
  accept.type = 'submit';
  row.append(cancel, accept);
  form.append(row);
  return { cancel, accept };
}

function show(dialog, form, cancel, onSubmit) {
  document.body.append(dialog);
  return new Promise((resolve) => {
    let result = null;
    cancel.addEventListener('click', () => dialog.close());
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      result = onSubmit();
      dialog.close();
    });
    dialog.addEventListener('close', () => { dialog.remove(); resolve(result); }, { once: true });
    dialog.showModal();
  });
}

const when = (ms) => new Date(ms).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });

// Pick one of the saved sessions. Resolves with it, or null.
function pickDialog(list) {
  const { dialog, form } = dialogShell('Choose a Vivaldi session', 'vivaldi-session-pick');
  form.append(element('p', 'Sessions saved in Vivaldi, newest first. For the best match, save your open tabs as a session in Vivaldi just before importing.'));
  const options = element('ul');
  list.forEach((entry, index) => {
    const item = element('li');
    const label = element('label');
    const radio = element('input');
    radio.type = 'radio';
    radio.name = 'vivaldi-session';
    radio.value = String(index);
    radio.checked = index === 0;
    label.append(radio, element('span', entry.title),
      element('span', ` · ${when(entry.modified)} · ${count(entry.workspaces.length, 'Workspace')}`, 'muted'));
    item.append(label);
    options.append(item);
  });
  form.append(options);
  const { cancel } = actions(form, 'Cancel', 'Next');
  return show(dialog, form, cancel, () => list[Number(form.elements['vivaldi-session'].value)] ?? null);
}

const stacksText = (stacks) => stacks.map((stack) => `${stack.name} (${stack.count})`).join(', ');

// The preview: each window, its Trees with a name field each and their stacks. Resolves with the names, or null.
function previewDialog(plan) {
  const { dialog, form } = dialogShell(`Import “${plan.title}”?`, 'vivaldi-session-import');
  form.append(element('p', `Arbora saves what's open, then rebuilds each window from this Vivaldi session: one Tree per Workspace, each stack as a folder. ${plan.matched} of your ${count(plan.tabs, 'open tab')} ${plan.matched === 1 ? 'is' : 'are'} in it.`));
  if (plan.matched < plan.tabs / 2) {
    form.append(element('p', 'Most of your open tabs are not in this session. In Vivaldi, save your open tabs as a session, then import that one.', 'warning'));
  }
  const fields = [];
  for (const window of plan.windows) {
    const section = element('section', null, 'vivaldi-session-window');
    section.append(element('h3', `${window.title}: ${count(window.tabs, 'tab')}`));
    const list = element('ul');
    for (const tree of window.trees) {
      const item = element('li');
      const label = element('label');
      const input = element('input');
      input.type = 'text';
      input.value = tree.name;
      input.maxLength = 128;
      input.dataset.tree = tree.key;
      input.setAttribute('aria-label', `Tree name for the Workspace with ${count(tree.tabs, 'tab')}`);
      fields.push([tree, input]);
      label.append(input, element('span', ` ${count(tree.tabs, 'tab')}`));
      item.append(label);
      if (tree.stacks.length) item.append(element('p', `Folders: ${stacksText(tree.stacks)}`, 'muted'));
      list.append(item);
    }
    if (!window.trees.length) list.append(element('li', 'No Workspaces.'));
    section.append(list);
    const rest = window.dynamic;
    section.append(element('p', rest.tabs
      ? `Dynamic: ${count(rest.tabs, 'tab')} in no Workspace or not in this session${rest.stacks.length ? `; folders: ${stacksText(rest.stacks)}` : ''}.`
      : 'Dynamic ends empty.'));
    form.append(section);
  }
  const custom = plan.windows.reduce((total, window) => total + window.customNames, 0);
  form.append(element('p', [
    plan.removedTrees ? `${count(plan.removedTrees, 'Tree')} will be removed; ${plan.removedTrees === 1 ? 'its' : 'their'} tabs move into the new Trees.` : '',
    custom ? `${count(custom, 'tab')} ${custom === 1 ? 'gets its' : 'get their'} custom name from Vivaldi.` : '',
    'Closed tabs are kept. Nothing is opened, closed or moved in Vivaldi.',
  ].filter(Boolean).join(' ')));
  const { cancel } = actions(form, 'Cancel', 'Import', 'action destructive');
  return show(dialog, form, cancel, () => Object.fromEntries(fields.map(([tree, input]) => [tree.key, input.value.trim() || tree.name])));
}

export function mountVivaldiSessionImport(container, showError) {
  const section = element('section', null, 'setting');
  section.innerHTML = `<h2>Import Vivaldi session</h2>
    <div class="control">
      <button type="button" class="action destructive" data-vivaldi-session>Import Vivaldi session</button>
      <button type="button" class="action" data-vivaldi-folder>Choose Sessions folder</button>
    </div>
    <p>Rebuilds your Trees from a session saved in Vivaldi: one Tree per Workspace, each stack as a folder. First, in Vivaldi, save your open tabs as a session (File › Save Open Tabs as a Session). Arbora asks once for Vivaldi's Sessions folder, <code></code>, and only reads it.</p>
    <p data-vivaldi-session-status role="status" hidden></p>`;
  section.querySelector('code').textContent = FOLDER_HINT;
  container.append(section);
  const buttons = section.querySelectorAll('button');
  const status = section.querySelector('[data-vivaldi-session-status]');
  const say = (text) => { status.textContent = text; status.hidden = !text; };
  let busy = false;
  const exclusive = async (task) => {
    if (busy) return;
    busy = true;
    buttons.forEach((button) => { button.disabled = true; });
    showError('');
    say('');
    try { await task(); } catch (error) { if (!cancelled(error)) showError(error.message); } finally {
      busy = false;
      buttons.forEach((button) => { button.disabled = false; });
    }
  };
  const importFrom = async (directory) => {
    let list;
    try {
      list = await listSessions(directory);
    } catch (error) {
      await forgetNativeSessionsFolder().catch(() => {});
      throw error;
    }
    if (!list.length) { say('No saved sessions in this folder. In Vivaldi, save your open tabs as a session first.'); return; }
    const entry = await pickDialog(list);
    if (!entry) return;
    const parsed = parseVivaldiSession(new Uint8Array(await entry.file.arrayBuffer()));
    const session = { title: entry.title, workspaces: entry.workspaces, tabs: parsed.windows.flatMap((window) => window.tabs) };
    const plan = await request({ apply: false, session });
    if (plan.blocked) { say(plan.blocked); return; }
    const names = await previewDialog(plan);
    if (!names) return;
    const result = await request({ apply: true, token: plan.token, names, session });
    say(`Imported ${count(result.tabs, 'tab')} into ${count(result.trees, 'Tree')} from “${plan.title}”. Open the Arbora panel to see them.`);
  };
  section.querySelector('[data-vivaldi-session]').addEventListener('click', () => void exclusive(async () => importFrom(await sessionsFolder())));
  section.querySelector('[data-vivaldi-folder]').addEventListener('click', () => void exclusive(async () => importFrom(await sessionsFolder({ choose: true }))));
}
