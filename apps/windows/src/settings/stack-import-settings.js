// #72 Settings → Sessions: Import native stacks, and its one-time offer after a new installation.
const OFFER = 'stackImportOffer';
const TREE = 'Imported from Vivaldi';
export const count = (n, one, many = one + 's') => `${n} ${n === 1 ? one : many}`;

async function request(message) {
  const reply = await chrome.runtime.sendMessage({ type: 'stack-import', ...message });
  if (!reply?.ok) throw new Error(reply?.error || "Arbora couldn't read the tabs open in Vivaldi.");
  return reply.value;
}

export function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text != null) node.textContent = text;
  if (className) node.className = className;
  return node;
}

// The preview: each window, its new Tree, its stacks with a name field each. Resolves with the names, or null.
function previewDialog(plan, { offer = false } = {}) {
  const title = offer ? `Import your ${count(plan.stacks, 'stack')}?` : 'Import native stacks?';
  const dialog = element('dialog', null, 'confirmation stack-import');
  dialog.setAttribute('aria-label', title);
  const form = element('form');
  const fields = [];
  const intro = offer
    ? `Vivaldi has native stacks. Arbora can put your ${count(plan.tabs, 'open tab')} in one Tree per window, “${TREE}”, with each stack as a folder.`
    : `Arbora saves what's open, then replaces your Trees with one Tree per window, “${TREE}”, holding the ${count(plan.tabs, 'open tab')}, with each stack as a folder.`;
  form.append(element('p', intro));
  for (const window of plan.windows) {
    const section = element('section', null, 'stack-import-window');
    section.append(element('h3', `${window.title}: ${count(window.tabs, 'tab')}`));
    const list = element('ul');
    for (const stack of window.stacks) {
      const item = element('li');
      const label = element('label');
      const input = element('input');
      input.type = 'text';
      input.value = stack.name;
      input.maxLength = 128;
      input.dataset.stack = stack.key;
      input.setAttribute('aria-label', `Folder name for the stack of ${count(stack.count, 'tab')}`);
      fields.push([stack, input]);
      label.append(input, element('span', ` ${count(stack.count, 'tab')}${stack.named ? '' : ' · unnamed in Vivaldi'}`));
      item.append(label);
      list.append(item);
    }
    if (!window.stacks.length) list.append(element('li', 'No native stacks.'));
    section.append(list, element('p', `${count(window.loose, 'tab')} not in a stack ${window.loose === 1 ? 'goes' : 'go'} directly in the Tree.`));
    form.append(section);
  }
  form.append(element('p', offer
    ? 'Nothing is opened, closed or moved in Vivaldi. You can do this later in Settings › Sessions › Import native stacks.'
    : (plan.removedTrees ? `${count(plan.removedTrees, 'Tree')} will be removed; ${plan.removedTrees === 1 ? 'its' : 'their'} tabs move into the new Trees. ` : '') +
      'Dynamic ends empty. Closed tabs are kept. Nothing is opened, closed or moved in Vivaldi.'));
  const actions = element('div', null, 'confirmation-actions');
  const cancel = element('button', offer ? 'Not now' : 'Cancel');
  cancel.type = 'button';
  cancel.value = 'cancel';
  const accept = element('button', 'Import', offer ? 'action' : 'action destructive');
  accept.type = 'submit';
  accept.value = 'import';
  actions.append(cancel, accept);
  form.append(actions);
  dialog.append(element('h2', title), form);
  document.body.append(dialog);
  return new Promise((resolve) => {
    let names = null;
    cancel.addEventListener('click', () => dialog.close());
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      names = Object.fromEntries(fields.map(([stack, input]) => [stack.key, input.value.trim() || stack.name]));
      dialog.close();
    });
    dialog.addEventListener('close', () => { dialog.remove(); resolve(names); }, { once: true });
    dialog.showModal();
  });
}

async function importStacks(plan, names) {
  const result = await request({ apply: true, token: plan.token, names });
  return `Imported ${count(result.tabs, 'tab')} and ${count(result.stacks, 'stack')} into “${TREE}”. Open the Arbora panel to see them.`;
}

export function mountStackImport(container, showError, { retryMs = 3000, attempts = 60 } = {}) {
  const section = element('section', null, 'setting');
  section.innerHTML = `<h2>Import native stacks</h2>
    <button type="button" class="action destructive" data-stack-import>Import native stacks</button>
    <p>Replaces your Trees with the tabs open in Vivaldi: one Tree per window, its stacks as folders. Vivaldi doesn't tell extensions about Workspaces: to get one Tree per Workspace, use Import Vivaldi session.</p>
    <p data-stack-import-status role="status" hidden></p>`;
  container.append(section);
  const button = section.querySelector('[data-stack-import]');
  const status = section.querySelector('[data-stack-import-status]');
  const say = (text) => { status.textContent = text; status.hidden = !text; };
  let busy = false;
  const exclusive = async (task) => {
    if (busy) return;
    busy = true;
    button.disabled = true;
    try { await task(); } catch (error) { showError(error.message); } finally { busy = false; button.disabled = false; }
  };
  button.addEventListener('click', () => void exclusive(async () => {
    showError('');
    say('');
    const plan = await request({ apply: false });
    if (plan.blocked) { say(plan.blocked); return; }
    const names = await previewDialog(plan);
    if (names) say(await importStacks(plan, names));
  }));

  // First run: ask once, when Vivaldi has stacks and there is nothing of the user's to lose. While the read isn't
  // settled (tabs still arriving after the installation; many tabs take a while), keep trying for a few minutes,
  // again whenever this page is shown, and at the next opening.
  let retry;
  async function offer(left) {
    clearTimeout(retry);
    if (!(await chrome.storage.local.get(OFFER))[OFFER]?.pending) return;
    const plan = await request({ apply: false });
    if (plan.blocked) {
      if (left > 1) retry = setTimeout(() => void exclusive(() => offer(left - 1)), retryMs);
      return;
    }
    await chrome.storage.local.remove(OFFER);
    if (!plan.fresh || !plan.stacks) return;
    const names = await previewDialog(plan, { offer: true });
    if (names) say(await importStacks(plan, names));
  }
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') void exclusive(() => offer(attempts));
  });
  return exclusive(() => offer(attempts));
}
