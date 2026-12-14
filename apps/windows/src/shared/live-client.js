export async function requestLiveState(type, fields) {
  const response = await chrome.runtime.sendMessage({ ...fields, type });
  if (!response?.ok) throw new Error('Arbora could not access its live state.');
  return response.value;
}

export function watchLiveState(onChange) {
  chrome.runtime.onMessage.addListener((message) => {
    if (message?.type === 'live-state-saved') onChange();
  });
}
