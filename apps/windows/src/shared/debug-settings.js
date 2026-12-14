// Session change 4: Settings > Debug. How a full session opens with Replace.
//   'as-is' – match what's open, keep matching tabs, close the rest (the normal Replace).
//   'fresh' – Fresh restore: create every saved window first, then close every old normal window whole,
//             without matching or checking its tabs. Tree, folder and window sessions always open as-is.
export const restoreModeKey = 'arboraRestoreMode';
export const restoreModes = ['as-is', 'fresh', 'demand', 'bulk'];

export async function readRestoreMode() {
  const value = (await chrome.storage.local.get(restoreModeKey))[restoreModeKey];
  return restoreModes.includes(value) ? value : 'as-is';
}
