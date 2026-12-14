export const themes = ['system', 'light', 'dark'];
export const dividerStyles = ['none', 'solid', 'dashed', 'dotted', 'spacing'];
export const dividerAligns = ['left', 'center', 'right'];

export const appearanceDefaults = Object.freeze({
  fontSize: 13,
  theme: 'system',
  hoverClose: true,
  dividerStyle: 'none',
  dividerColor: '#b7b9bf',
  dividerWidth: 1,
  dividerLength: 100,
  dividerAlign: 'center',
});

function integerInRange(value, min, max, fallback) {
  return Number.isInteger(value) && value >= min && value <= max ? value : fallback;
}

export function normalizeAppearance(values = {}) {
  values ??= {};
  return {
    fontSize: integerInRange(values.fontSize, 10, 20, appearanceDefaults.fontSize),
    theme: themes.includes(values.theme) ? values.theme : appearanceDefaults.theme,
    hoverClose: typeof values.hoverClose === 'boolean' ? values.hoverClose : appearanceDefaults.hoverClose,
    dividerStyle: dividerStyles.includes(values.dividerStyle) ? values.dividerStyle : appearanceDefaults.dividerStyle,
    dividerColor: /^#[0-9a-f]{6}$/i.test(values.dividerColor) ? values.dividerColor : appearanceDefaults.dividerColor,
    dividerWidth: integerInRange(values.dividerWidth, 1, 6, appearanceDefaults.dividerWidth),
    dividerLength: integerInRange(values.dividerLength, 10, 100, appearanceDefaults.dividerLength),
    dividerAlign: dividerAligns.includes(values.dividerAlign) ? values.dividerAlign : appearanceDefaults.dividerAlign,
  };
}

export function resolveTheme(theme, systemDark) {
  return theme === 'system' ? (systemDark ? 'dark' : 'light') : theme;
}

const key = 'appearance';
export const appearanceStorageKey = key;

export function watchAppearance(onChange = () => {}) {
  const root = document.documentElement;
  const system = matchMedia('(prefers-color-scheme: dark)');
  let appearance = appearanceDefaults;
  let storageChanged = false;

  const applyTheme = () => { root.dataset.theme = resolveTheme(appearance.theme, system.matches); };
  function apply(values) {
    appearance = normalizeAppearance(values);
    applyTheme();
    root.style.fontSize = appearance.fontSize + 'px';
    root.dataset.hoverClose = appearance.hoverClose;
    root.dataset.treeDivider = appearance.dividerStyle;
    root.style.setProperty('--tree-divider-color', appearance.dividerColor);
    root.style.setProperty('--tree-divider-width', appearance.dividerWidth + 'px');
    root.style.setProperty('--tree-divider-length', appearance.dividerLength + '%');
    root.dataset.treeDividerAlign = appearance.dividerAlign;
    onChange(appearance);
  }

  applyTheme();
  system.addEventListener('change', applyTheme);
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local' || !changes[key]) return;
    storageChanged = true;
    apply(changes[key].newValue);
  });
  return chrome.storage.local.get(key).then((values) => {
    if (!storageChanged) apply(values[key]);
  });
}

export function saveAppearance(values) {
  return navigator.locks.request('arbora-appearance', async () => {
    const saved = await chrome.storage.local.get(key);
    return chrome.storage.local.set({ [key]: normalizeAppearance({ ...saved[key], ...values }) });
  });
}
