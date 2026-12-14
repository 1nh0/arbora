import { treeIconSource } from '../panel/icons.js';
import { requestLiveState } from '../shared/live-client.js';
import { createIconPicker } from '../shared/icon-picker.js';
import {
  iconFileType, readRecentEmoji, readTreeIcons, rememberEmoji, saveTreeIcon, watchTreeIcons,
} from '../shared/tree-icons.js';

function readIcon(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.addEventListener('load', () => resolve(reader.result.split(',')[1]), { once: true });
    reader.addEventListener('error', () => reject(reader.error), { once: true });
    reader.readAsDataURL(file);
  });
}

export function setupTreeAppearance(showError) {
  const form = document.querySelector('#tree-style');
  const { tree, useColor, treeColor } = form.elements;
  const iconsField = document.querySelector('#tree-icons');
  // Session change 6: the picker shows the standard emoji by category (like a phone's emoji keyboard),
  // plus the built-in icons and uploads on its first tab. Saving still uses the Save Tree icon button.
  const picker = createIconPicker();
  document.querySelector('#icon-picker').replaceChildren(picker.element);
  const save = form.querySelector('button[type="submit"]');
  const upload = document.querySelector('#upload-icon');
  const status = document.querySelector('#upload-status');
  let trees = new Map();
  let icons = new Map();
  let refreshVersion = 0;
  let uploadedSelection;
  let saving = false;

  let pickerReady = false;

  function chosenIcon() {
    return picker.value() ?? '';
  }

  function renderIcons(selection) {
    picker.setIcons(icons, icons.has(selection) ? selection : '');
    pickerReady = true;
  }

  async function refreshRecent() {
    picker.setRecent(await readRecentEmoji().catch(() => []));
  }

  async function refreshIcons(selection) {
    if (selection !== undefined) uploadedSelection = selection;
    const version = ++refreshVersion;
    try {
      const updated = await readTreeIcons();
      if (version !== refreshVersion) return;
      const selected = uploadedSelection ?? (pickerReady ? chosenIcon() : trees.get(tree.value)?.iconId);
      icons = updated;
      renderIcons(selected);
      uploadedSelection = undefined;
    } catch {
      showError("Arbora couldn't read Tree icons.");
    }
  }

  function updateControls() {
    tree.disabled = !trees.size || saving;
    iconsField.disabled = !tree.value || saving;
    useColor.disabled = !tree.value || saving;
    treeColor.disabled = useColor.disabled || !useColor.checked;
    save.disabled = !tree.value || saving;
  }

  function selectTree() {
    const selected = trees.get(tree.value);
    if (icons.size) renderIcons(selected?.iconId);
    useColor.checked = Boolean(selected?.color);
    treeColor.value = selected?.color ?? '#1a1a1a';
    updateControls();
  }

  tree.addEventListener('change', selectTree);
  useColor.addEventListener('change', updateControls);
  watchTreeIcons(() => refreshIcons());
  refreshIcons();
  void refreshRecent();
  updateControls();

  upload.addEventListener('change', async () => {
    const [file] = upload.files;
    if (!file) return;
    upload.disabled = true;
    status.textContent = '';
    try {
      const mime = iconFileType(file);
      const data = await readIcon(file);
      const image = new Image();
      image.src = treeIconSource({ type: 'image', mime, data });
      await image.decode();
      const label = file.name;
      const id = await saveTreeIcon(label, mime, data);
      await refreshIcons(id);
      status.textContent = 'Icon added to the picker.';
    } catch (error) {
      status.textContent = error instanceof RangeError || error instanceof TypeError
        ? error.message : "Arbora couldn't upload this icon. Choose a valid PNG, SVG or ICO image.";
    } finally {
      upload.value = '';
      upload.disabled = false;
    }
  });

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (saving || !tree.value) return;
    const fields = { id: tree.value, iconId: chosenIcon() || null, color: useColor.checked ? treeColor.value : null };
    saving = true;
    updateControls();
    showError('');
    try {
      await requestLiveState('set-tree-appearance', fields);
      const icon = fields.iconId ? icons.get(fields.iconId) : undefined;
      if (icon?.type === 'emoji' && fields.iconId.startsWith('emoji-')) {
        await rememberEmoji(icon.text).catch(() => {});
        void refreshRecent();
      }
    } catch {
      showError("Arbora couldn't save the Tree icon or colour.");
    } finally {
      saving = false;
      updateControls();
    }
  });

  return function updateTrees(windows) {
    const previous = trees.get(tree.value);
    trees = new Map(windows.flatMap(({ trees }) => trees).map((entry) => [entry.id, entry]));
    const options = windows.map(({ title, trees: entries }) => {
      const group = document.createElement('optgroup');
      group.label = title;
      group.append(...entries.map((entry) => new Option(entry.name, entry.id)));
      return group;
    });
    tree.replaceChildren(...options);
    if (trees.has(previous?.id)) tree.value = previous.id;
    const selected = trees.get(tree.value);
    if (selected?.id !== previous?.id || selected?.color !== previous?.color ||
        selected?.iconId !== previous?.iconId) selectTree();
    else updateControls();
  };
}
