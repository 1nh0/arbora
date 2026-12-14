// Settings > Behaviour. How a full session opens with Replace.
// The normal Replace route still applies to saved Trees, folders and windows.
//   'fresh' – Fresh restore: create every saved window first, then close every old normal window whole,
//             without matching or checking its tabs. Tree, folder and window sessions always open as-is.
export const restoreModeKey = 'arboraRestoreMode';
export const restoreModes = ['fresh', 'demand', 'bulk'];

export async function readRestoreMode() {
  const value = (await chrome.storage.local.get(restoreModeKey))[restoreModeKey];
  return restoreModes.includes(value) ? value : 'fresh';
}
