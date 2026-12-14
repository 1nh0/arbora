export const settleTime = 10_000;
export const uploadInterval = 60_000;
export const uploadAlarm = 'sync-upload';
export const checkAlarm = 'sync-check';

export function nextUpload(connection) {
  if (!connection?.uploadDue || connection.requiredKey) return null;
  return Math.max(connection.uploadDue, (connection.lastUpload ?? 0) + uploadInterval,
    connection.failure?.retryAt ?? 0);
}

export function checkPeriod(panels) {
  if (!panels.size) return null;
  return [...panels.values()].some(Boolean) ? 1 : 5;
}

export function uploadFailure(previous, now, error) {
  const attempts = (previous?.attempts ?? 0) + 1;
  const gap = Math.min(60, 2 ** Math.min(attempts - 1, 6)) * uploadInterval;
  return { attempts, since: previous?.since ?? now, time: now, retryAt: now + gap, reason: error.message };
}
