export const rowColours = Object.freeze({
  'hover': 'Hover background',
  'hover-text': 'Hover text',
  'active': 'Active background',
  'active-text': 'Active text',
  'selected': 'Selected background',
  'active-dot': 'Blue-dot colour',
  'section-header': 'Section header background',
});

export const paletteDefaults = Object.freeze({
  light: Object.freeze({
    hover: '#dff6f9', 'hover-text': '#0037ff', active: '#a200ff25',
    'active-text': '#ff00cc', selected: '#cce0fa', 'active-dot': '#2f7beb', 'section-header': '#ececee',
  }),
  dark: Object.freeze({
    hover: '#173a40', 'hover-text': '#8ab4ff', active: '#a200ff40',
    'active-text': '#ff6bdf', selected: '#23406a', 'active-dot': '#4c8df0', 'section-header': '#26262a',
  }),
});

const oneOf = (...options) => (value) => options.includes(value);
const integer = (min, max = Number.MAX_SAFE_INTEGER) =>
  (value) => Number.isSafeInteger(value) && value >= min && value <= max;

const definitions = {
  duplicateTree: [false, oneOf(true, false)],
  hibernatedTree: [false, oneOf(true, false)],
  arboraFolderFavicons: [false, oneOf(true, false)],
  arboraCustomFolderIcons: [false, oneOf(true, false)],
  activeDot: ['always', oneOf('always', 'collapsed')],
  middleClick: ['close', oneOf('close', 'hibernate', 'duplicate', 'reload', 'nothing')],
  confirmTabActions: [true, oneOf(true, false)],
  closeThreshold: [8, integer(1)],
  duplicateThreshold: [10, integer(0)],
  inactiveDays: [7, integer(1, 365)],
  unreadInTrees: [true, (value) => typeof value === 'boolean'],
  searchMode: ['filter', oneOf('filter', 'list')],
  closedDays: [null, (value) => value === null || integer(1)(value)],
};

export const viewVisibilityDefaults = Object.freeze({
  otherWindows: true, unread: true, duplicate: true, inactive: true, hibernated: true, syncedTabs: true,
});

export function normalizeViewVisibility(values) {
  return Object.fromEntries(Object.entries(viewVisibilityDefaults).map(([key, fallback]) =>
    [key, typeof values?.[key] === 'boolean' ? values[key] : fallback]));
}

export const paletteKeys = Object.entries(paletteDefaults).flatMap(([theme, colours]) =>
  Object.entries(colours).map(([name, fallback]) => {
    const key = theme + '.' + name;
    definitions[key] = [fallback, (value) => typeof value === 'string' &&
      (name === 'active' ? /^#[\da-f]{6}([\da-f]{2})?$/i : /^#[\da-f]{6}$/i).test(value)];
    return key;
  }));

export function normalizePreferences(values = {}) {
  return Object.fromEntries(Object.entries(definitions).map(([key, [fallback, valid]]) =>
    [key, valid(values[key]) ? values[key] : fallback]));
}

export function settingsStorageKeys() {
  return Object.keys(definitions);
}

export function readPreferences() {
  return chrome.storage.local.get(Object.keys(definitions)).then(normalizePreferences);
}

export function savePreference(key, value) {
  if (!Object.hasOwn(definitions, key) || !definitions[key][1](value)) {
    throw new TypeError('Invalid Settings value.');
  }
  return chrome.storage.local.set({ [key]: value });
}

export function resetPalette() {
  return chrome.storage.local.remove(paletteKeys);
}

export function watchPreferences(onChange) {
  const values = {};
  const changed = new Set();
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local') return;
    const keys = Object.keys(changes).filter((key) => Object.hasOwn(definitions, key));
    if (!keys.length) return;
    for (const key of keys) {
      changed.add(key);
      values[key] = changes[key].newValue;
    }
    onChange(normalizePreferences(values), keys);
  });
  return readPreferences().then((initial) => {
    const keys = Object.keys(initial).filter((key) => !changed.has(key));
    for (const key of keys) values[key] = initial[key];
    return onChange(normalizePreferences(values), keys);
  });
}

export function applyLookPreferences(root, values) {
  for (const key of paletteKeys) {
    const [theme, name] = key.split('.');
    root.style.setProperty('--' + theme + '-' + name, values[key]);
  }
  root.dataset.activeDot = values.activeDot;
  root.dataset.unreadInTrees = values.unreadInTrees;
}

const sharedThresholdActions = new Set([
  'close-folder', 'close-tabs', 'delete-closed', 'wake-all', 'wake-tabs', 'close-other-duplicates',
  'activate', 'open', 'restore-closed', 'restore',
]);

export function needsConfirmation(action, count, preferences) {
  if (action === 'duplicate') return count > preferences.duplicateThreshold;
  if (sharedThresholdActions.has(action)) {
    return preferences.confirmTabActions !== false && count >= preferences.closeThreshold;
  }
  throw new TypeError('Unknown confirmation action.');
}
