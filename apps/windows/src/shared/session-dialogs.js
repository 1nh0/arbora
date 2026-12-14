import { oldCopiesNote, passphraseWarning, passwordManagerNote, wrongPassphrase } from './session-crypto.js';

function dialogForm(title) {
  const dialog = document.createElement('dialog');
  dialog.className = 'confirmation';
  dialog.setAttribute('aria-label', title);
  const heading = document.createElement('h2');
  heading.textContent = title;
  const form = document.createElement('form');
  const error = document.createElement('p');
  error.className = 'session-error';
  error.setAttribute('role', 'alert');
  error.hidden = true;
  const actions = document.createElement('div');
  actions.className = 'confirmation-actions';
  dialog.append(heading, form);
  return { dialog, form, error, actions };
}

// Rev.10: an eye icon on every passphrase field; press it to show or hide what is typed.
function eyeIcon(crossed) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  for (const [name, value] of [['viewBox', '0 0 24 24'], ['width', '18'], ['height', '18'], ['fill', 'none'],
    ['stroke', 'currentColor'], ['stroke-width', '2'], ['stroke-linecap', 'round'], ['stroke-linejoin', 'round'],
    ['aria-hidden', 'true']]) svg.setAttribute(name, value);
  const shapes = [['path', { d: 'M1 12s4-7 11-7 11 7 11 7-4 7-11 7S1 12 1 12z' }], ['circle', { cx: '12', cy: '12', r: '3' }]];
  if (crossed) shapes.push(['path', { d: 'M3 3l18 18' }]);
  for (const [tag, attributes] of shapes) {
    const shape = document.createElementNS(ns, tag);
    for (const [name, value] of Object.entries(attributes)) shape.setAttribute(name, value);
    svg.append(shape);
  }
  return svg;
}

function passwordField(label, autocomplete) {
  const row = document.createElement('div');
  row.className = 'session-password';
  const field = document.createElement('label');
  const input = document.createElement('input');
  input.type = 'password';
  input.required = true;
  input.autocomplete = autocomplete;
  input.spellcheck = false;
  field.append(label, input);
  row.append(field);
  const toggle = document.createElement('button');
  toggle.type = 'button';
  toggle.className = 'show-passphrase';
  const paint = () => {
    const shown = input.type === 'text';
    const text = shown ? 'Hide passphrase' : 'Show passphrase';
    toggle.setAttribute('aria-label', text);
    toggle.setAttribute('aria-pressed', String(shown));
    toggle.title = text;
    toggle.replaceChildren(eyeIcon(shown));
  };
  toggle.addEventListener('click', () => {
    input.type = input.type === 'password' ? 'text' : 'password';
    paint();
    input.focus();
  });
  paint();
  row.append(toggle);
  return { row, input };
}

function paragraph(text, className) {
  const element = document.createElement('p');
  element.textContent = text;
  if (className) element.className = className;
  return element;
}

function showForm({ dialog, form, error, actions }, action, submit, recover) {
  const cancel = document.createElement('button');
  cancel.type = 'button';
  cancel.textContent = 'Cancel';
  cancel.addEventListener('click', () => dialog.close());
  const save = document.createElement('button');
  save.className = 'action';
  save.textContent = action;
  actions.append(cancel, save);
  form.append(error, actions);
  document.body.append(dialog);
  return new Promise((resolve) => {
    let result = null;
    let saving = false;
    dialog.addEventListener('cancel', (event) => { if (saving) event.preventDefault(); });
    dialog.addEventListener('close', () => {
      dialog.remove();
      resolve(result);
    }, { once: true });
    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      if (saving) return;
      saving = true;
      cancel.disabled = save.disabled = true;
      error.hidden = true;
      try {
        result = await submit();
        dialog.close();
      } catch (failure) {
        error.textContent = failure.message;
        error.hidden = false;
        recover?.(failure);
      } finally {
        saving = false;
        cancel.disabled = save.disabled = false;
      }
    });
    dialog.showModal();
  });
}

export async function importSessionWithPrompt(sessions, file) {
  const text = await file.text();
  const result = await sessions.importFile(text);
  if (result !== null) return result;
  const view = dialogForm('Enter passphrase');
  const { row, input } = passwordField('Passphrase', 'off');
  view.form.append(
    paragraph(`This session was saved with a different passphrase. Enter it to open "${file.name}".`), row,
  );
  return showForm(view, 'Open', () => sessions.importFile(text, input.value), (error) => {
    if (error.message === wrongPassphrase) input.value = '';
    input.focus();
  });
}

export function syncPassphraseDialog(text, submit) {
  const view = dialogForm('Enter your Arbora passphrase');
  const { row, input } = passwordField('Passphrase', 'off');
  view.form.append(paragraph(text), row);
  return showForm(view, 'Open', () => submit(input.value), (error) => {
    if (error.message === wrongPassphrase) input.value = '';
    input.focus();
  });
}

export function deviceNameDialog(sessions, device) {
  const view = dialogForm('Name this device');
  const name = document.createElement('input');
  const label = document.createElement('label');
  label.className = 'session-password';
  name.value = device.deviceName;
  name.required = true;
  label.append('Device name', name);
  view.form.append(paragraph('Device ID ' + device.deviceId), label);
  return showForm(view, 'Save', async () => {
    await sessions.setDeviceName(name.value);
    return true;
  });
}

export function sessionPassphraseDialog(sessions, directory, mode, deviceName) {
  const setup = mode === 'setup';
  const reset = mode === 'reset';
  const action = reset ? 'Reset encryption' : 'Change passphrase';
  const view = dialogForm(setup ? 'Set up passphrase' : action);
  const current = passwordField('Current passphrase', 'current-password');
  const next = passwordField(setup ? 'Passphrase' : 'New passphrase', 'new-password');
  const repeat = passwordField('Repeat passphrase', 'new-password');
  const warning = document.createElement('label');
  warning.className = 'passphrase-warning';
  const acknowledged = document.createElement('input');
  acknowledged.type = 'checkbox';
  acknowledged.required = true;
  warning.append(acknowledged, passphraseWarning);
  if (mode === 'change') view.form.append(current.row);
  view.form.append(next.row, repeat.row, setup ? warning : paragraph(passphraseWarning),
    paragraph(passwordManagerNote, 'password-manager-note'));
  if (!setup) view.form.append(paragraph(oldCopiesNote));
  return showForm(view, setup ? 'Set up' : action, async () => {
    const values = { passphrase: next.input.value, repeat: repeat.input.value };
    if (setup) await sessions.setup(directory, { ...values, acknowledged: acknowledged.checked, deviceName });
    else if (reset) await sessions.resetEncryption(values);
    else await sessions.changePassphrase({ ...values, current: current.input.value, forgotten: mode === 'forgotten' });
    return true;
  });
}
