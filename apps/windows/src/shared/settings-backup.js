import { appearanceStorageKey, normalizeAppearance } from './appearance.js';
import {
  normalizePreferences, normalizeViewVisibility, settingsStorageKeys,
} from './settings-preferences.js';
import { validDeviceName } from './session-document.js';

const magic = 'ARBORA-SETTINGS';
const format = 1;
const viewsKey = 'views';

function settingsValues(values) {
  return {
    [appearanceStorageKey]: normalizeAppearance(values[appearanceStorageKey]),
    ...normalizePreferences(values),
    [viewsKey]: normalizeViewVisibility(values[viewsKey]),
  };
}

export async function createSettingsBackup(sessions) {
  const [values, { deviceName }] = await Promise.all([
    chrome.storage.local.get([appearanceStorageKey, ...settingsStorageKeys(), viewsKey]),
    sessions.configuration(),
  ]);
  return JSON.stringify({
    magic, format, saved: new Date().toISOString(), settings: { ...settingsValues(values), deviceName },
  }, null, 2) + '\n';
}

export function readSettingsBackup(text) {
  try {
    const backup = JSON.parse(text);
    if (backup.magic !== magic || backup.format !== format || typeof backup.saved !== 'string' ||
        !Number.isFinite(Date.parse(backup.saved)) || !backup.settings || Array.isArray(backup.settings) ||
        !validDeviceName(backup.settings.deviceName)) throw new Error();
    return { ...settingsValues(backup.settings), deviceName: backup.settings.deviceName };
  } catch {
    throw new Error("This isn't an Arbora settings backup.");
  }
}

export async function restoreSettingsBackup(text, sessions, confirm) {
  const { deviceName, ...values } = readSettingsBackup(text);
  if (!await confirm()) return false;
  await navigator.locks.request('arbora-appearance', async () => {
    await sessions.setDeviceName(deviceName);
    await chrome.storage.local.set(values);
  });
  return true;
}
