// #75 Settings → Sessions: Import Vivaldi session. Reads a session that Vivaldi saved and its sessions.json, both
// picked in an ordinary file dialog, and rebuilds what's open: one Tree per Workspace, each stack as a folder.
// Not the folder picker: browsers refuse it for their own profile folder ("contains system files"), and the
// ordinary dialog can't be told where to open, so Settings gives the folder's path to paste.
import { parseVivaldiSession, savedSessions } from '../shared/vivaldi-session.js';
const count = (n, one, many = one + 's') => `${n} ${n === 1 ? one : many}`;

function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text != null) node.textContent = text;
  if (className) node.className = className;
  return node;
}

// Windows expands %LOCALAPPDATA% when this is pasted in a file dialog's address bar.
export const SESSIONS_FOLDER = String.raw`%LOCALAPPDATA%\Vivaldi\User Data\Default\Sessions`;

async function request(message) {
  const reply = await chrome.runtime.sendMessage({ type: 'vivaldi-session-import', ...message });
  if (!reply?.ok) throw new Error(reply?.error || "Arbora couldn't read the tabs open in Vivaldi.");
  return reply.value;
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

// The Workspace's icon as the Tree will show it; an empty box keeps the names in line.
function treeIcon(icon) {
  if (icon?.svg) {
    const image = element('img', null, 'tree-icon');
    image.alt = '';
    image.src = 'data:image/svg+xml,' + encodeURIComponent(icon.svg);
    return image;
  }
  const box = element('span', icon?.emoji ?? '', 'tree-icon');
  box.setAttribute('aria-hidden', 'true');
  return box;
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
      label.append(treeIcon(tree.icon), input, element('span', ` ${count(tree.tabs, 'tab')}`));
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

// The two files picked together: the session (.bin) and sessions.json, which holds its title and Workspace names.
async function readPicked(files) {
  const sessions = files.filter((file) => /\.bin$/i.test(file.name));
  const list = files.find((file) => file.name.toLowerCase() === 'sessions.json');
  if (sessions.length !== 1 || !list || files.length !== 2) {
    throw new Error(sessions.length > 1
      ? 'Select only one session (.bin), together with sessions.json.'
      : 'Select 2 files at once (Ctrl+click): the session you saved (.bin) and sessions.json, both in Vivaldi\'s Sessions folder.');
  }
  const [file] = sessions;
  let saved;
  try {
    saved = savedSessions(JSON.parse(await list.text()));
  } catch {
    throw new Error("Arbora couldn't read sessions.json. Pick the one in Vivaldi's Sessions folder.");
  }
  const entry = saved.find((item) => item.filename.toLowerCase() === file.name.toLowerCase());
  const parsed = parseVivaldiSession(new Uint8Array(await file.arrayBuffer()));
  return {
    title: entry?.title ?? file.name.replace(/\.bin$/i, ''),
    workspaces: entry?.workspaces ?? [],
    tabs: parsed.windows.flatMap((window) => window.tabs),
  };
}

export function mountVivaldiSessionImport(container, showError) {
  const section = element('section', null, 'setting vivaldi-session-setting');
  section.innerHTML = `<h2>Import Vivaldi session</h2>
    <p>Rebuilds your Trees from a session saved in Vivaldi: one Tree per Workspace, each stack as a folder. Nothing changes in Vivaldi.</p>
    <ol>
      <li>In Vivaldi, save your open tabs as a session: File › Save Open Tabs as a Session.</li>
      <li>Click <b>Import Vivaldi session</b>. In the file dialog, paste this folder in the address bar: <code data-vivaldi-folder-path></code> <button type="button" class="action" data-vivaldi-copy>Copy path</button></li>
      <li>Select <b>2 files</b> at once with Ctrl+click: the session you saved (a <code>.bin</code> named with the date and time you saved it) and <code>sessions.json</code>. Then choose Open.</li>
    </ol>
    <div class="control">
      <button type="button" class="action destructive" data-vivaldi-session>Import Vivaldi session</button>
    </div>
    <input type="file" accept=".bin,.json" multiple hidden data-vivaldi-files>
    <p data-vivaldi-session-status role="status" hidden></p>`;
  section.querySelector('[data-vivaldi-folder-path]').textContent = SESSIONS_FOLDER;
  container.append(section);
  const button = section.querySelector('[data-vivaldi-session]');
  const input = section.querySelector('[data-vivaldi-files]');
  const status = section.querySelector('[data-vivaldi-session-status]');
  const say = (text) => { status.textContent = text; status.hidden = !text; };
  let busy = false;
  section.querySelector('[data-vivaldi-copy]').addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(SESSIONS_FOLDER);
      say('Path copied. Paste it in the file dialog\'s address bar.');
    } catch {
      say(`Copy this path: ${SESSIONS_FOLDER}`);
    }
  });
  button.addEventListener('click', () => {
    if (busy) return;
    showError('');
    say('');
    input.value = '';
    input.click();
  });
  input.addEventListener('change', async () => {
    const files = [...input.files];
    input.value = '';
    if (!files.length || busy) return;
    busy = true;
    button.disabled = true;
    try {
      const session = await readPicked(files);
      const plan = await request({ apply: false, session });
      if (plan.blocked) { say(plan.blocked); return; }
      const names = await previewDialog(plan);
      if (!names) return;
      const result = await request({ apply: true, token: plan.token, names, session });
      say(`Imported ${count(result.tabs, 'tab')} into ${count(result.trees, 'Tree')} from “${plan.title}”. Open the Arbora panel to see them.`);
    } catch (error) {
      showError(error.message);
    } finally {
      busy = false;
      button.disabled = false;
    }
  });
}
