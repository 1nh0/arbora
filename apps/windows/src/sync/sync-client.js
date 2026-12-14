export async function syncRequest(type, fields) {
  const reply = await chrome.runtime.sendMessage({ type, ...fields });
  if (!reply?.ok) throw new Error(reply?.error ?? "Arbora couldn't reach Sync.");
  return reply.value;
}

export function watchSyncStatus(refresh) {
  chrome.runtime.onMessage.addListener((message) => {
    if (message?.type === 'sync-status-changed') refresh();
  });
}
