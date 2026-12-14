// Vivaldi panel WebContents are not native tab-strip entries.
export function isPanelTab(tab) {
  if (tab.index < 0) return true;
  if (!tab.vivExtData) return false;
  try {
    const { panelId } = JSON.parse(tab.vivExtData) ?? {};
    return typeof panelId === 'string' && panelId.length > 0;
  } catch {
    return false;
  }
}
