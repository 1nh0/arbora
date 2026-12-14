export function sessionSaveDialog({ title, name = '', chooseScope = false, save, showMessage }) {
  const dialog = document.createElement('dialog');
  dialog.className = 'confirmation session-save';
  dialog.setAttribute('aria-label', title);
  const heading = document.createElement('h2');
  heading.textContent = title;
  const form = document.createElement('form');
  const label = document.createElement('label');
  label.textContent = 'Session Name';
  const input = document.createElement('input');
  input.type = 'text';
  input.value = name;
  input.autofocus = true;
  label.append(input);
  form.append(label);
  let scope;
  if (chooseScope) {
    const options = document.createElement('fieldset');
    options.setAttribute('aria-label', 'Windows to save');
    for (const [value, text] of [['full', 'All Windows'], ['window', 'Only This Window']]) {
      const label = document.createElement('label');
      const radio = document.createElement('input');
      radio.type = 'radio';
      radio.name = 'scope';
      radio.value = value;
      radio.checked = value === 'full';
      if (radio.checked) scope = radio;
      label.append(radio, text);
      options.append(label);
    }
    form.append(options);
  }
  const error = document.createElement('p');
  error.className = 'session-error';
  error.setAttribute('role', 'alert');
  error.hidden = true;
  const actions = document.createElement('div');
  actions.className = 'confirmation-actions';
  const cancel = document.createElement('button');
  cancel.type = 'button';
  cancel.textContent = 'Cancel';
  cancel.addEventListener('click', () => dialog.close());
  const submit = document.createElement('button');
  submit.className = 'action';
  submit.textContent = 'Save';
  const update = () => { submit.disabled = !input.value.trim(); };
  input.addEventListener('input', update);
  update();
  let saving = false;
  dialog.addEventListener('cancel', (event) => { if (saving) event.preventDefault(); });
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (saving || !input.value.trim()) return;
    saving = true;
    cancel.disabled = submit.disabled = true;
    try {
      await save(input.value, scope ? new FormData(form).get('scope') : undefined);
      dialog.close();
    } catch (failure) {
      error.hidden = false;
      error.textContent = failure.message;
      showMessage(failure.message);
    } finally {
      saving = cancel.disabled = false;
      update();
    }
  });
  actions.append(cancel, submit);
  form.append(error, actions);
  dialog.append(heading, form);
  dialog.addEventListener('close', () => dialog.remove(), { once: true });
  document.body.append(dialog);
  dialog.showModal();
  input.select();
}
